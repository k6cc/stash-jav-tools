# -*- coding: utf-8 -*-
"""SceneBackfill 造假数据回归（离线逻辑层）。

改 state 做 UI 验证要靠真页真实例（见 sf_fake_ui.py），但「移除 / 删除 / 移除
任务丢失」这三类动作的状态迁移本身不需要实例：插件后端就是一个能 import 的
模块，把它的数据目录指到临时目录、下载器换成假对象，就能在内存里跑完整链路，
既不碰用户数据，也不碰 NAS 上的 qB。

覆盖：
  1. clearfail（移除失败）：只 pop importError / error / importFails / nextImportAt，
     记录、chosen、status 全留；忽略 ignored；无失败时 cleared=0
  2. done clear（删除已关联 / 删除记录）：只 pop imported 记录，其它状态不动
  3. torrent remove_missing（移除任务丢失）：记录留着，chosen 清空，回 matched/captured
  4. torrent remove（多选移除）：种子 delete(delete_files=False)，记录落搁置（ignored + holdAt）
  5. collect_progress 的 ready / error 映射：error 只认 importError，
     推送遗留的 error 不能把一行「待入库」误报成「入库失败」

用法：
  python tests/SceneBackfill/scripts/sf_fake_logic.py
  python tests/SceneBackfill/scripts/sf_fake_logic.py --plugin E:/Temp/stash-jav-tools/SceneBackfill/SceneBackfill.py -v

退出码：0 全部 PASS；1 有 FAIL。
"""
import argparse
import copy
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import time
import traceback

PLUGIN_PY = r"E:\Temp\stash-jav-tools\SceneBackfill\SceneBackfill.py"
RESULTS = []


# ─── 断言通道 ────────────────────────────────────────────────────────────

def record(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    width = sum(2 if ord(c) > 127 else 1 for c in name)
    print("[%s] %-7s %s" % (name, "PASS" if ok else "FAIL", detail))
    return ok


def check(name, cond, detail=""):
    return record(name, bool(cond), detail)


# ─── 被测模块与假上下文 ──────────────────────────────────────────────────

def load_plugin(path):
    spec = importlib.util.spec_from_file_location("scenebackfill_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeCtx:
    """插件 ctx 的最小实现：数据目录指向临时根，config 直接给字典。"""

    def __init__(self, root, args=None, cfg=None, lang="zh"):
        self.root = root
        self.args = dict(args or {})
        self._cfg = dict(cfg or {})
        self.lang = lang
        self.plugin_dir = root

    @property
    def zh(self):
        return not self.lang.startswith("en")

    def arg(self, key, default=""):
        v = self.args.get(key, default)
        if isinstance(v, dict):
            return v.get("str", v.get("int", v.get("bool", default)))
        return v

    def config(self):
        return self._cfg

    def config_dir(self):
        return self.root

    def gql(self, *a, **k):
        raise RuntimeError("离线测试不该访问 Stash")


class FakeQB:
    """假下载器：live 里的 hash 视为种子还在，其余视为任务丢失。"""

    def __init__(self, live=None, version="v5.0.0-fake"):
        self.live = {h.lower(): t for h, t in (live or {}).items()}
        self.version = version
        self.calls = []

    def login(self):
        self.calls.append(("login",))
        return self.version

    def info(self, hashes):
        hs = [h.lower() for h in hashes]
        self.calls.append(("info", hs))
        return [self.live[h] for h in hs if h in self.live]

    def delete(self, hashes, delete_files=True):
        hs = [hashes] if isinstance(hashes, str) else list(hashes)
        self.calls.append(("delete", hs, delete_files))
        return True

    def start(self, hashes):
        self.calls.append(("start", hashes))

    def stop(self, hashes):
        self.calls.append(("stop", hashes))

    def force_start(self, hashes):
        self.calls.append(("force_start", hashes))

    def drop_tag(self, tag):
        self.calls.append(("drop_tag", tag))


def torrent(h, progress=1.0, state="uploading", size=5_000_000_000):
    return {
        "hash": h, "name": "FAKE." + h[:8], "progress": progress,
        "state": state, "size": size, "downloaded": int(size * progress),
        "dlspeed": 0, "eta": 0, "num_complete": 12,
    }


# ─── 造记录 ──────────────────────────────────────────────────────────────

def scene(sid, status, **extra):
    rec = {"id": str(sid), "status": status,
           "code": "FAKE-%s" % sid, "title": "\u5047\u6570\u636e %s" % sid}
    rec.update(extra)
    return rec


def chosen(h, title="FAKE.Release.1080p", size=5_000_000_000):
    return {"hash": h, "title": title, "size": size,
            "indexer": "fake", "resolution": "1080p"}


class Sandbox:
    """一个临时 plugin-data 根 + 装好的假 ctx。"""

    def __init__(self, sf, scenes, cfg=None):
        self.sf = sf
        self.root = tempfile.mkdtemp(prefix="sf-fake-")
        self.ctx = FakeCtx(self.root, cfg=cfg or {})
        self.write(scenes)

    @property
    def path(self):
        return os.path.join(self.root, "plugin-data", "SceneBackfill", "state.json")

    def write(self, scenes, extra=None):
        d = os.path.dirname(self.path)
        os.makedirs(d, exist_ok=True)
        st = {"version": 1, "scenes": scenes, "content": {},
              "control": {"autoSearch": False, "autoPush": False, "autoImport": False},
              "daemon": {"pid": 0, "lastTick": 0}}
        st.update(extra or {})
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=1)

    def read(self):
        with open(self.path, encoding="utf-8") as f:
            return json.load(f)

    def run(self, args):
        self.ctx.args = dict(args)
        return self.sf.OPS[args["mode"]](self.ctx)

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


# ─── 用例 ────────────────────────────────────────────────────────────────

def case_clearfail(sf):
    fails = {
        "9001": scene(9001, "downloaded", chosen=chosen("a" * 40),
                      error="\u6587\u4ef6\u4e0d\u5728", importError="\u6587\u4ef6\u4e0d\u5728",
                      importFails=3, nextImportAt=int(time.time()) + 3600),
        "9002": scene(9002, "downloaded", chosen=chosen("b" * 40),
                      error="scan \u5931\u8d25", importError="scan \u5931\u8d25",
                      importFails=1, nextImportAt=int(time.time()) + 600),
        # 只有推送期 error、没有 importError：不是失败行，不许被清
        "9003": scene(9003, "matched", candidates=[{"title": "x"}], error="push boom"),
        "9004": scene(9004, "imported", chosen=chosen("c" * 40), importedAt=1),
        # 搁置的即便带 importError 也不该被批量清掉
        "9005": scene(9005, "ignored", importError="old"),
    }
    box = Sandbox(sf, copy.deepcopy(fails))
    try:
        before = box.read()["scenes"]
        out = box.run({"mode": "import", "action": "clearfail"})
        after = box.read()["scenes"]
        check("clearfail \u8ba1\u6570", out.get("cleared") == 2,
              "cleared=%r\uff08\u671f\u671b 2\uff09" % (out.get("cleared"),))
        for sid in ("9001", "9002"):
            rec = after.get(sid) or {}
            gone = [k for k in ("importError", "error", "importFails", "nextImportAt")
                    if k in rec]
            check("clearfail \u4fdd\u7559\u8bb0\u5f55 %s" % sid,
                  rec and not gone and rec.get("chosen") and rec.get("status") == "downloaded",
                  "gone=%r status=%r chosen=%r" % (gone, rec.get("status"), bool(rec.get("chosen"))))
        check("clearfail \u4e0d\u52a8 error-only \u884c", after.get("9003") == before.get("9003"),
              json.dumps(after.get("9003"), ensure_ascii=False)[:120])
        check("clearfail \u4e0d\u52a8 imported", after.get("9004") == before.get("9004"))
        check("clearfail \u4e0d\u52a8 ignored", after.get("9005") == before.get("9005"))
        check("clearfail \u4e0d\u9020\u65b0\u8bb0\u5f55", len(after) == len(before),
              "%d -> %d" % (len(before), len(after)))
    finally:
        box.close()


def case_clearfail_ids(sf):
    scenes = {
        "9001": scene(9001, "downloaded", chosen=chosen("a" * 40),
                      importError="e1", importFails=1),
        "9002": scene(9002, "downloaded", chosen=chosen("b" * 40),
                      importError="e2", importFails=1),
    }
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "import", "action": "clearfail", "ids": ["9002"]})
        after = box.read()["scenes"]
        check("clearfail ids \u8ba1\u6570", out.get("cleared") == 1, "cleared=%r" % (out.get("cleared"),))
        check("clearfail ids \u53ea\u6e05\u9009\u4e2d",
              "importError" in after["9001"] and "importError" not in after["9002"],
              "9001=%r 9002=%r" % ("importError" in after["9001"], "importError" in after["9002"]))
    finally:
        box.close()


def case_clearfail_empty(sf):
    scenes = {"9001": scene(9001, "downloaded", chosen=chosen("a" * 40))}
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "import", "action": "clearfail"})
        check("clearfail \u65e0\u5931\u8d25\u65f6 cleared=0", out.get("cleared") == 0, repr(out))
        check("clearfail \u65e0\u5931\u8d25\u65f6\u4e0d\u52a8 state",
              box.read()["scenes"] == scenes)
    finally:
        box.close()


def case_done_clear(sf):
    scenes = {
        "9101": scene(9101, "imported", importedAt=100),
        "9102": scene(9102, "imported", importedAt=200),
        "9103": scene(9103, "matched", candidates=[{"title": "x"}]),
        "9104": scene(9104, "ignored"),
    }
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "done", "action": "clear"})
        after = box.read()["scenes"]
        check("done clear \u8ba1\u6570", out.get("count") == 2, "count=%r" % (out.get("count"),))
        check("done clear \u53ea\u5220 imported",
              sorted(after) == ["9103", "9104"], "left=%r" % (sorted(after),))
    finally:
        box.close()

    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "done", "action": "clear", "ids": ["9101"]})
        after = box.read()["scenes"]
        check("done clear ids \u8ba1\u6570", out.get("count") == 1, "count=%r" % (out.get("count"),))
        check("done clear ids \u53ea\u5220\u9009\u4e2d",
              "9101" not in after and "9102" in after, "left=%r" % (sorted(after),))
    finally:
        box.close()


def case_bad_action(sf):
    box = Sandbox(sf, {})
    try:
        try:
            box.run({"mode": "done", "action": "nuke"})
            ok = False
        except RuntimeError:
            ok = True
        check("done \u62d2\u7edd\u672a\u77e5 action", ok)
    finally:
        box.close()


def case_remove_missing(sf):
    scenes = {
        "9201": scene(9201, "pushed", chosen=chosen("d" * 40), pushedAt=10),
        "9202": scene(9202, "pushed", chosen=chosen("e" * 40), pushedAt=11),
        "9203": scene(9203, "pushed", chosen=chosen("f" * 40), pushedAt=12,
                      candidates=[{"title": "keep me"}]),
    }
    qb = FakeQB(live={"d" * 40: torrent("d" * 40)})
    sf.make_downloader = lambda cfg: qb
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "torrent", "bulk": "true", "action": "remove_missing"})
        after = box.read()["scenes"]
        check("remove_missing \u8ba1\u6570", out.get("count") == 2, "count=%r" % (out.get("count"),))
        check("remove_missing \u4fdd\u7559\u8fd8\u5728\u7684\u79cd\u5b50",
              after["9201"] == scenes["9201"])
        check("remove_missing \u4e22\u4e86\u7684\u8bb0\u5f55\u8fd8\u5728",
              "9202" in after and after["9202"].get("id") == "9202")
        check("remove_missing \u6e05 chosen/pushedAt",
              not after["9202"].get("chosen") and not after["9202"].get("pushedAt"),
              json.dumps(after["9202"], ensure_ascii=False)[:160])
        check("remove_missing \u56de captured\uff08\u65e0\u5019\u9009\uff09",
              after["9202"].get("status") == "captured", after["9202"].get("status"))
        check("remove_missing \u56de matched\uff08\u6709\u5019\u9009\uff09",
              after["9203"].get("status") == "matched", after["9203"].get("status"))
        check("remove_missing \u5199 holdAt",
              int(after["9202"].get("holdAt") or 0) > 0 and int(after["9203"].get("holdAt") or 0) > 0,
              "9202=%r 9203=%r" % (after["9202"].get("holdAt"), after["9203"].get("holdAt")))
        check("remove_missing \u6ca1\u5220\u79cd\u5b50",
              not [c for c in qb.calls if c[0] == "delete"], repr(qb.calls))
    finally:
        box.close()


def case_remove_multi(sf):
    scenes = {"9301": scene(9301, "downloaded", chosen=chosen("g" * 40, "KEEP.THIS"), pushedAt=5),
              "9302": scene(9302, "downloaded", chosen=chosen("h" * 40), pushedAt=6)}
    qb = FakeQB(live={"g" * 40: torrent("g" * 40), "h" * 40: torrent("h" * 40)})
    sf.make_downloader = lambda cfg: qb
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        out = box.run({"mode": "torrent", "action": "remove", "ids": ["9301"]})
        after = box.read()["scenes"]
        dels = [c for c in qb.calls if c[0] == "delete"]
        check("remove \u591a\u9009\u8ba1\u6570", out.get("count") == 1, "count=%r" % (out.get("count"),))
        check("remove \u4e0d\u5220\u6587\u4ef6",
              dels and dels[0][2] is False, repr(dels))
        check("remove \u843d\u6401\u7f6e",
              after["9301"].get("status") == "ignored" and not after["9301"].get("chosen"),
              after["9301"].get("status"))
        check("remove \u7559 lastChosen \u4f9b\u6062\u590d",
              (after["9301"].get("lastChosen") or {}).get("title") == "KEEP.THIS",
              json.dumps(after["9301"].get("lastChosen"), ensure_ascii=False))
        check("remove \u4e0d\u52a8\u672a\u9009\u4e2d", after["9302"] == scenes["9302"])
    finally:
        box.close()


def case_progress(sf):
    scenes = {
        "9401": scene(9401, "pushed", chosen=chosen("i" * 40), pushedAt=1,
                      importFails=2, nextImportAt=999),
        "9402": scene(9402, "downloaded", chosen=chosen("j" * 40),
                      importError="\u76ee\u5f55\u4e0d\u5b58\u5728", error="\u76ee\u5f55\u4e0d\u5b58\u5728",
                      importFails=2),
        # 只有推送遗留 error：ready 行不许被当成入库失败
        "9403": scene(9403, "downloaded", chosen=chosen("k" * 40), error="push boom"),
        "9404": scene(9404, "imported", chosen=chosen("l" * 40), importedAt=1234),
        "9405": scene(9405, "pushed", chosen=chosen("m" * 40)),
    }
    qb = FakeQB(live={
        "i" * 40: torrent("i" * 40), "j" * 40: torrent("j" * 40),
        "k" * 40: torrent("k" * 40),
    })
    sf.make_downloader = lambda cfg: qb
    box = Sandbox(sf, copy.deepcopy(scenes))
    try:
        st = sf.load_state(box.ctx)
        rows, err, ver = sf.collect_progress(box.ctx, st)
        by = {r["sceneId"]: r for r in rows}
        check("progress \u8fde\u63a5\u6b63\u5e38", err == "" and ver.startswith("v5"), "%r %r" % (err, ver))
        check("progress ready \u884c\u6570", sum(1 for r in rows if r["ready"]) == 3,
              "ready=%d rows=%d" % (sum(1 for r in rows if r["ready"]), len(rows)))
        check("progress imported \u8fdb done \u884c",
              by["9404"]["state"] == "done" and by["9404"]["at"] == 1234,
              json.dumps(by["9404"], ensure_ascii=False)[:140])
        check("progress \u4e22\u5931\u884c state=missing",
              by["9405"]["state"] == "missing" and not by["9405"]["ready"], by["9405"]["state"])
        check("progress error \u53ea\u8ba4 importError",
              by["9403"]["error"] == "" and by["9402"]["error"].startswith("\u76ee\u5f55"),
              "9403=%r 9402=%r" % (by["9403"]["error"], by["9402"]["error"][:20]))
        after = box.read()["scenes"]
        check("progress pushed -> downloaded",
              after["9401"].get("status") == "downloaded", after["9401"].get("status"))
        check("progress \u5237\u65b0\u540e\u6e05\u9000\u907f",
              "importFails" not in after["9401"] and "nextImportAt" not in after["9401"],
              json.dumps(after["9401"], ensure_ascii=False)[:160])
        check("progress \u4e0d\u6539 imported/importedAt",
              after["9404"].get("status") == "imported" and after["9404"].get("importedAt") == 1234)
    finally:
        box.close()


CASES = [
    ("clearfail", case_clearfail),
    ("clearfail-ids", case_clearfail_ids),
    ("clearfail-empty", case_clearfail_empty),
    ("done-clear", case_done_clear),
    ("bad-action", case_bad_action),
    ("remove-missing", case_remove_missing),
    ("remove-multi", case_remove_multi),
    ("progress", case_progress),
]


def main(argv):
    argv = argv[1:]
    plugin = PLUGIN_PY
    if "--plugin" in argv:
        plugin = argv[argv.index("--plugin") + 1]
    verbose = "-v" in argv or "--verbose" in argv
    if not os.path.isfile(plugin):
        print("[x] \u627e\u4e0d\u5230\u63d2\u4ef6\u540e\u7aef\uff1a%s" % plugin)
        return 2
    sf = load_plugin(plugin)
    print("\u88ab\u6d4b\uff1a%s\uff08v%s\uff09" % (plugin, getattr(sf, "PLUGIN_VERSION", "?")))
    print("\u8fd0\u884c\u6a21\u5f0f\uff1a\u79bb\u7ebf\u5047\u6570\u636e\uff08\u4e34\u65f6\u76ee\u5f55 + \u5047\u4e0b\u8f7d\u5668\uff0c\u4e0d\u78b0\u7528\u6237\u6570\u636e\uff09\n")
    for label, fn in CASES:
        try:
            fn(sf)
        except Exception:
            record(label + " \u5f02\u5e38", False, traceback.format_exc().strip().splitlines()[-1])
            if verbose:
                traceback.print_exc()
    bad = [r for r in RESULTS if not r[1]]
    print("\n\u5171 %d \u9879\uff0c%d PASS\uff0c%d FAIL" % (len(RESULTS), len(RESULTS) - len(bad), len(bad)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
