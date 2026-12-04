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
  5. K51 磁力补取：推前补清单、补不到搁置、名额标未筛选、同 hash 只读导出、复核只删自己建的任务
  6. collect_progress 的 ready / error 映射：error 只认 importError，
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
import re as _re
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

    def __init__(self, live=None, version="v5.0.0-fake", files_list=None,
                 exports=None):
        self.live = {h.lower(): t for h, t in (live or {}).items()}
        self.files_list = {h.lower(): f for h, f in (files_list or {}).items()}
        self.exports = {h.lower(): raw for h, raw in (exports or {}).items()}
        self.version = version
        self.calls = []

    def ensure_category(self, category):
        self.calls.append(("category", category))

    def add_magnet(self, magnet, savepath, tags, stopped=True, category=""):
        m = _re.search(r"btih:([0-9a-fA-F]{40})", magnet or "")
        h = m.group(1).lower() if m else ""
        self.calls.append(("add_magnet", h, savepath, category))
        return h

    def export_torrent(self, h, timeout=20):
        h = str(h).lower()
        self.calls.append(("export", h))
        raw = self.exports.get(h)
        if not raw:
            raise RuntimeError("no export")
        return raw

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

    def files(self, h):
        fs = self.files_list.get(str(h).lower()) or []
        self.calls.append(("files", str(h).lower(), len(fs)))
        return fs

    def set_prio(self, h, indexes, priority):
        self.calls.append(("set_prio", str(h).lower(), list(indexes), priority))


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


def case_push_settings(sf):
    """推送标签解析 + 设置落 data 目录 + Whisparr 质量档案选择"""
    real_ws = sf.Whisparr
    root = tempfile.mkdtemp()
    try:
        got = sf.push_tags(" a, b ,, A，c ")
        # qB 视 4K / 4k 为两个标签：折叠大小写会把用户挑的标签吃掉一个
        check("pushTags 逗号/全角/原样去重", got == ["a", "b", "A", "c"], repr(got))
        check("pushTags 数组直通", sf.push_tags(["x", " X ", " y "]) == ["x", "X", "y"], "")
        check("pushTags 空值", sf.push_tags([]) == [] and sf.push_tags("") == [], "")

        ctx = FakeCtx(root)
        check("设置默认值", sf.load_settings(ctx) == {"whisparrProfile": "", "pushTags": [],
                                                    "pushCategory": "SceneBackfill",
                                                    "pushTagsOn": False},
              json.dumps(sf.load_settings(ctx)))
        sf.save_settings(ctx, {"pushTags": " a, b,a ", "whisparrProfile": " 4 "})
        got = sf.load_settings(ctx)
        check("设置落盘并读回", got["whisparrProfile"] == "4" and got["pushTags"] == ["a", "b"],
              json.dumps(got))
        path = sf.settings_path(ctx)
        check("落在 data 目录 settings.json",
              path.replace("\\", "/").endswith("/plugin-data/SceneBackfill/settings.json")
              and os.path.isfile(path), path)
        check("不往 config.yml 写", not os.path.isfile(os.path.join(root, "config.yml")), "")

        ctx2 = FakeCtx(root, args={"key": "whisparrProfile", "value": "7"})
        out = sf.do_settings_update(ctx2)
        check("settings_update 单键保存",
              out["settings"]["whisparrProfile"] == "7" and out["settings"]["pushTags"] == "a, b",
              json.dumps(out["settings"]))
        bad = FakeCtx(root, args={"key": "savePath", "value": "/x"})
        try:
            sf.do_settings_update(bad)
            check("settings_update 拒未知键", False, "")
        except RuntimeError:
            check("settings_update 拒未知键", True, "")

        class Fake(real_ws):
            def profiles(self):
                return [{"id": 1, "name": "Any"}, {"id": 4, "name": "1080p WEB"}]

            def find(self, sid):
                return None

            def roots(self):
                return ["/media"]

            def _call(self, method, path, params=None, body=None, timeout=25):
                self.sent = body
                return {"id": 9}

        sf.Whisparr = Fake
        picks = {}
        for want in ("4", "1080p web", "", "gone"):
            w = Fake({"whisparrUrl": "http://x", "whisparrApiKey": "k"}, want)
            w.add_scene("s")
            picks[want or "-"] = w.sent["qualityProfileId"]
        check("质量档案按 id / 名字 / 回退 Any",
              picks["4"] == 4 and picks["1080p web"] == 4 and picks["-"] == 1 and picks["gone"] == 1,
              json.dumps(picks))

        view = sf.settings_view({"pipeline": "self"},
                                {"whisparrProfile": "4", "pushTags": ["x", "y"]})
        check("settings_view 带两项设置",
              view.get("pushTags") == "x, y" and view.get("whisparrProfile") == "4",
              json.dumps({k: view.get(k) for k in ("pushTags", "whisparrProfile")}))

        # 分类：可改、可清空回默认
        sf.save_settings(ctx, {"pushCategory": " adult/stash "})
        check("分类落盘", sf.load_settings(ctx)["pushCategory"] == "adult/stash", "")
        sf.save_settings(ctx, {"pushCategory": "   "})
        check("分类清空回默认", sf.load_settings(ctx)["pushCategory"] == "SceneBackfill", "")
        check("settings_view 带分类",
              sf.settings_view({}, sf.load_settings(ctx)).get("pushCategory") == "SceneBackfill", "")

        class FakeQB:
            version = "v5.0.0"

            def __init__(self):
                self.calls = []

            def login(self):
                return self.version

            def ensure_category(self, cat):
                self.calls.append(("cat", cat))

            def add_magnet(self, magnet, savepath, tags, stopped=True, category=""):
                self.calls.append(("add", category, tags))
                return "deadbeef"

        qb = FakeQB()
        qb.ensure_category("adult/stash")
        qb.add_magnet("magnet:?xt=urn:btih:deadbeef", "/dl", "a,b", category="adult/stash")
        check("分类传给下载器", qb.calls == [("cat", "adult/stash"),
                                            ("add", "adult/stash", "a,b")], json.dumps(qb.calls))

        # ── 推送标签：开关决定带不带；标签列表只对 qB 有意义 ──
        sf.save_settings(ctx, {"pushTags": "4K, 中字", "pushTagsOn": True})
        st = sf.load_settings(ctx)
        check("开关落盘为 True", st["pushTagsOn"] is True, json.dumps(st))
        check("标签原样保留（区分大小写）", st["pushTags"] == ["4K", "中字"],
              json.dumps(st["pushTags"]))
        sf.save_settings(ctx, {"pushTagsOn": "off"})
        check("开关接受字符串 false", sf.load_settings(ctx)["pushTagsOn"] is False, "")
        check("_as_bool 认得 true/1/on",
              sf._as_bool("TRUE") and sf._as_bool(1) and sf._as_bool("on")
              and not sf._as_bool("no") and not sf._as_bool(None), "")

        ctx3 = FakeCtx(root, args={"key": "pushTagsOn", "value": True})
        out3 = sf.do_settings_update(ctx3)
        check("settings_update 存开关", out3["settings"]["pushTagsOn"] is True,
              json.dumps(out3["settings"]))

        # 关着的时候即便有标签也不传
        def shipped_tags():
            v = sf.settings_view({}, sf.load_settings(ctx))
            return ",".join(sf.push_tags(v["pushTags"])) if v.get("pushTagsOn") else ""

        sf.save_settings(ctx, {"pushTags": "4K", "pushTagsOn": False})
        check("开关关闭则不传标签", shipped_tags() == "", repr(shipped_tags()))
        sf.save_settings(ctx, {"pushTagsOn": True})
        check("开关开启则传标签", shipped_tags() == "4K", repr(shipped_tags()))
        # 勾了开关但一个标签都没选：走通，等价于不打标签（不能拼出空 comtag 或报错）
        sf.save_settings(ctx, {"pushTags": [], "pushTagsOn": True})
        check("勾着但没标签 → 不传标签", shipped_tags() == "", repr(shipped_tags()))

        # 插件页「推送」改成一个保存按钮：三项一次批量写（values: {...}）
        ctxb = FakeCtx(root, args={"values": {"pushCategory": "SB2", "pushTags": "4K, VR",
                                             "pushTagsOn": True}})
        outb = sf.do_settings_update(ctxb)
        check("settings_update 批量保存三项",
              outb["settings"]["pushCategory"] == "SB2" and outb["settings"]["pushTags"] == "4K, VR"
              and outb["settings"]["pushTagsOn"] is True, json.dumps(outb["settings"]))
        ctxc = FakeCtx(root, args={"values": {"pushCategory": ""}})
        check("批量里分类留空仍回默认",
              sf.do_settings_update(ctxc)["settings"]["pushCategory"] == "SceneBackfill", "")
        try:
            sf.do_settings_update(FakeCtx(root, args={"values": {"savePath": "/x"}}))
            check("批量入参也拒未知键", False, "")
        except RuntimeError:
            check("批量入参也拒未知键", True, "")

        # Motrix 没有标签接口：qb_tags 回 supported=False，不抛错
        mot = {"downloader": "motrix"}
        got = sf.do_qb_tags(type("C", (), {"config": lambda self: mot, "args": {}})())
        check("qb_tags 对 Motrix 不支持", got == {"supported": False, "tags": []}, json.dumps(got))

        # 瘦 bootstrap：一个 op 回三份纯本地读，且不掺要连网的 Whisparr 档案
        gotb = sf.do_bootstrap(FakeCtx(root, args={}))
        check("bootstrap 回三份本地读",
              sorted(k for k in gotb if k != "settingsProfiles")
              == ["control", "rules", "settings"],
              json.dumps(sorted(gotb.keys())))
        check("bootstrap 不拉 Whisparr 档案",
              gotb["settings"].get("profiles") == [] and gotb.get("settingsProfiles") is False,
              repr(gotb.get("settingsProfiles")))
    finally:
        sf.Whisparr = real_ws
        shutil.rmtree(root, ignore_errors=True)


def case_checks_state(sf):
    """自检的「判断不了」必须是中间态（state=unknown），不能画成通过。"""
    root = tempfile.mkdtemp(prefix="sf-checks-")
    real_mk = sf.make_downloader
    qb = FakeQB()
    qb.base = "http://127.0.0.1:8090"
    sf.make_downloader = lambda cfg: qb
    try:
        cfg = {"downloader": "qb", "downloaderUrl": "http://127.0.0.1:8090",
               "savePath": "/downloads", "stashPath": os.path.join(root, "nope")}
        out = sf.do_selftest(FakeCtx(root, args={}, cfg=cfg))
        space = [c for c in out["checks"] if c["key"] == "space"][0]
        check("看不到下载目录 → 可用空间是中间态",
              space.get("state") == "unknown" and space["ok"] is True
              and space.get("hint"), json.dumps(space, ensure_ascii=False)[:120])
        check("中间态不把总览打成失败",
              all(c["ok"] for c in out["checks"] if c["key"] in ("qb", "savePath", "space")),
              json.dumps([(c["key"], c["ok"]) for c in out["checks"]]))

        cfg2 = dict(cfg, stashPath=root)
        out2 = sf.do_selftest(FakeCtx(root, args={}, cfg=cfg2))
        space2 = [c for c in out2["checks"] if c["key"] == "space"][0]
        check("目录可测 → 可用空间是 ok 且无 hint",
              space2.get("state") == "ok" and space2["ok"] is True and not space2.get("hint"),
              json.dumps(space2, ensure_ascii=False)[:120])

        bad = [c for c in out["checks"] if c["key"] == "downloadPath"][0]
        check("真失败仍是 bad", bad.get("state") == "bad" and bad["ok"] is False, "")
    finally:
        sf.make_downloader = real_mk
        shutil.rmtree(root, ignore_errors=True)


def case_pref_lists(sf):
    """两个偏好词表可编辑：字面词切分、缺键走默认、空表即关、徽章与加分分开。"""
    # 缺键 = 从未编辑过，回内置默认（不是「零匹配」）
    r = sf.get_rules({})
    check("词表缺键走内置默认",
          r["suffixList"] == ["UC", "LTX", "U", "C"]
          and r["adFileList"] == ["最新位址獲取", "社區最新情報"],
          json.dumps([r["suffixList"], r["adFileList"]], ensure_ascii=False))
    check("默认规则自带整包拉黑",
          "anytext !has /乐鱼体育|第一会所/i" in r["text"], r["text"].replace("\n", " | "))
    old = {"text": sf._OLD_DEFAULT_RULE_TEXT,
           "adFileList": ["489155.com", "最新位址獲取", "社區最新情報"]}
    r_old = sf.get_rules({"rules": old})
    check("存量默认值跟到新版",
          "第一会所" in r_old["text"] and r_old["adFileList"] == ["最新位址獲取", "社區最新情報"],
          json.dumps([r_old["text"].splitlines()[-1], r_old["adFileList"]], ensure_ascii=False))
    r_own = sf.get_rules({"rules": {"text": "anytext !has /乐鱼|某某站/i"}})
    check("自己加的拉黑词不动",
          "anytext !has /乐鱼|某某站/i" in r_own["text"], r_own["text"])

    got = sf.pref_tokens("C、U, uc; UC  4K")
    check("词表输入按分隔符切、去重保序", got == ["C", "U", "uc", "4K"], repr(got))

    r2 = sf.get_rules({"rules": {"preferSuffix": True, "suffixList": [],
                                 "preferAdFile": True, "adFileList": []}})
    check("勾着但词表空 → 两项都按关",
          r2["preferSuffix"] is False and r2["preferAdFile"] is False,
          json.dumps([r2["preferSuffix"], r2["preferAdFile"]]))

    # 徽章认用户列表；长词优先；右侧边界不被吃进去
    rules = {"suffixList": ["U", "UC", "CH"]}
    check("徽章认用户列表", sf.suffix_tag("ABC-123-CH", rules) == "CH", sf.suffix_tag("ABC-123-CH", rules))
    check("长词优先（UC 不被 U 抢）", sf.suffix_tag("ABC-123-UC", rules) == "UC", sf.suffix_tag("ABC-123-UC", rules))
    check("右侧边界：UHD 不算 U", sf.suffix_tag("ABC-123-UHD", rules) == "", sf.suffix_tag("ABC-123-UHD", rules))

    # 徽章是信息，加分是偏好：不勾时 tag 仍在，分数不加；勾上按词表名次递减，
    # 同一个后缀在不同次序的列表里分值不同（3 个词时 末位 = 0.25 × 1/3）
    cand = {"title": "ABC-123-CH"}
    off = dict(rules, preferSuffix=False, preferAdFile=False)
    on = dict(rules, preferSuffix=True, preferAdFile=False)
    s_off = sf.rank_score("ABC-123", "", cand, None, off)
    s_on = sf.rank_score("ABC-123", "", cand, None, on)
    check("勾上按名次加分（末位 0.083）", round(s_on - s_off, 3) == 0.083,
          "%s → %s" % (s_off, s_on))
    first = dict(rules, preferSuffix=True, suffixList=["CH", "UC", "U"])
    s_first = sf.rank_score("ABC-123", "", cand, None, first)
    check("首位拿满 0.25", round(s_first - s_off, 3) == 0.25, "%s → %s" % (s_off, s_first))

    # 地址关键词同样吃用户列表。磁力推前没有清单，这一档先不加；
    # `_verify_magnet` 拿到真清单后会重算 score，那时候才可能加上。
    content = {"files": [["最新地址.txt", 10], ["ABC-123.mp4", 10 ** 9]]}
    ad_on = dict(rules, preferSuffix=False, preferAdFile=True, adFileList=["最新地址"])
    a0 = sf.rank_score("ABC-123", "", {"title": "ABC-123"}, content, dict(ad_on, preferAdFile=False))
    a1 = sf.rank_score("ABC-123", "", {"title": "ABC-123"}, content, ad_on)
    check("地址关键词命中 +0.30", round(a1 - a0, 3) == 0.3, "%s → %s" % (a0, a1))
    a2 = sf.rank_score("ABC-123", "", {"title": "ABC-123"}, content,
                       dict(ad_on, adFileList=["地址发布"]))
    check("地址关键词不在表里 → 不加分", round(a2 - a0, 3) == 0, json.dumps([a0, a2]))
    a3 = sf.rank_score("ABC-123", "", {"title": "ABC-123"}, {"magnet": "magnet:?xt=1"}, ad_on)
    check("磁力看不清单 → 地址加分不生效", a3 == a0, json.dumps(a3))

    # 保存规则把两个词表原样落盘并能读回
    sb = Sandbox(sf, {})
    try:
        sf.do_rules(FakeCtx(sb.root, args={
            "save": "true", "text": "seeders >= 1",
            "preferSuffix": True, "suffixList": "C, U, CH",
            "preferAdFile": True, "adFileList": "最新地址",
        }))
        r3 = sf.get_rules(sf.load_state(FakeCtx(sb.root, args={})))
        check("保存规则透传两个词表",
              r3["suffixList"] == ["C", "U", "CH"] and r3["adFileList"] == ["最新地址"]
              and r3["preferSuffix"] and r3["preferAdFile"],
              json.dumps([r3["suffixList"], r3["adFileList"]], ensure_ascii=False))
    finally:
        shutil.rmtree(sb.root, ignore_errors=True)

    # 保存规则会重判在途场景，徽章跟着当前词表重写（不是只算一次的快照）
    sb2 = Sandbox(sf, {
        "1": scene("1", "matched", candidates=[
            {"title": "ABC-123-CH", "seeders": 3, "size": 10 ** 9, "verdict": "pass", "score": 0.6},
            {"title": "ABC-123", "seeders": 2, "size": 10 ** 9, "verdict": "pass", "score": 0.6},
        ], screen={"pass": 2, "unknown": 0, "fail": 0}),
    })
    try:
        sf.do_rules(FakeCtx(sb2.root, args={"save": "true", "text": "seeders >= 1",
                                            "preferSuffix": True, "suffixList": "CH",
                                            "adFileList": "最新地址"}))
        tags = [c.get("tag") for c in sf.load_state(FakeCtx(sb2.root))["scenes"]["1"]["candidates"]]
        check("保存规则时徽章按当前词表重算", tags == ["CH", ""], json.dumps(tags, ensure_ascii=False))

        sf.do_rules(FakeCtx(sb2.root, args={"save": "true", "text": "seeders >= 1",
                                            "preferSuffix": True, "suffixList": "ZZZ",
                                            "adFileList": "最新地址"}))
        tags2 = [c.get("tag") for c in sf.load_state(FakeCtx(sb2.root))["scenes"]["1"]["candidates"]]
        check("词表换掉后旧徽章跟着清空", tags2 == ["", ""], json.dumps(tags2, ensure_ascii=False))
    finally:
        shutil.rmtree(sb2.root, ignore_errors=True)


def case_fold_match(sf):
    """拉黑/站址词的折叠匹配：字间空格认，繁简不转换（同一行写两遍才两种都认）。"""
    check("折叠只去空白标点",
          sf.fold_text("最 新 位 址 獲 取：489155.com") == "最新位址獲取489155com",
          sf.fold_text("最 新 位 址 獲 取：489155.com"))
    check("折叠不动繁简", sf.fold_text("樂魚") == "樂魚", sf.fold_text("樂魚"))

    rules, errs = sf.parse_rules("anytext !has /乐鱼/i")
    content = {"files": [["乐 鱼 传媒.mp4", 1]]}
    check("字间空格命中拉黑", not errs and sf.eval_rule(rules[0], {"title": "ABC-123"}, content) == "fail",
          json.dumps(errs, ensure_ascii=False))
    trad = {"files": [["樂魚.mp4", 1]]}
    check("繁体不命中（不做转换）", sf.eval_rule(rules[0], {"title": "ABC-123"}, trad) == "pass", "")
    both, _ = sf.parse_rules("anytext !has /乐鱼|樂魚/i")
    check("两种写法都填就都命中", sf.eval_rule(both[0], {"title": "ABC-123"}, trad) == "fail", "")

    check("站址标记带空格也命中", sf.adfile_hit("最 新 位 址 獲 取：489155.com 收藏不迷路.txt"), True)
    check("站址词不误伤别家", sf.adfile_hit("#第一会所sis001.com最新地址.jpg") is False, "")

    # 词表里混一个域名词（设置页生成的是转义过的）不能把整行的折叠关掉。
    esc, _ = sf.parse_rules(r"anytext !has /乐鱼体育|sis001\.com/i")
    check("转义点不关折叠",
          esc[0].get("fold") is True and esc[0]["value"].pattern == "乐鱼体育|sis001com",
          esc[0]["value"].pattern)
    hit = {"files": [["乐 鱼 体 育.mp4", 1]]}
    check("混域名词后仍认字间空格", sf.eval_rule(esc[0], {"title": "ABC-123"}, hit) == "fail", "")
    dot, _ = sf.parse_rules(r"anytext !has /logs?/i")
    check("真正则仍按正则走", dot[0].get("fold") is None, repr(dot[0].get("fold")))

    # 带空格的短语粘进词表：不能碎成单字（`新` 会命中一切）。
    spaced, _ = sf.parse_rules("anytext !has /社 區 最 新 情 報/i")
    check("空格短语不拆单字",
          spaced[0]["value"].pattern == "社區最新情報", spaced[0]["value"].pattern)
    near = {"files": [["最新地址.jpg", 1]]}
    check("单字不再误伤", sf.eval_rule(spaced[0], {"title": "ABC-123"}, near) == "pass", "")
    check("偏好词表也合并单字",
          sf.pref_tokens("最 新 位 址 獲 取 / 社區最新情報") == ["最新位址獲取", "社區最新情報"],
          json.dumps(sf.pref_tokens("最 新 位 址 獲 取 / 社區最新情報"), ensure_ascii=False))
    check("纯标点词不白送加分", sf.adfile_hit("毫无相关的文件名.mp4", {"adFileList": ["/"]}) is False,
          "")


def case_magnet_verify(sf):
    """磁力：判「待复核」而不是「未知」；推后取清单再判，命中就撤回并锁场景。"""
    rules = sf.get_rules({})
    parsed, _ = sf.parse_rules(rules["text"])

    def mag(title, h="a" * 40):
        return {"title": title, "seeders": 20, "size": 5_000_000_000,
                "link": "", "magnet": "magnet:?xt=urn:btih:" + h,
                "infohash": h.upper()}

    c1 = mag("FAKE-123 逆NTR全裸シルエットゲーム")
    verdict, failed, unknown = sf.candidate_verdict(c1, {"magnet": True}, parsed)
    check("磁力判待复核而非未知", verdict == "pending" and not failed,
          "%s unknown=%s" % (verdict, unknown))
    idx = sf.auto_push_pick([c1], {sf.content_key(c1): {"magnet": True}}, parsed, "ask")
    # K51 起：没清单的一律不自动推，交给补取；这里能选出来的只能是 pass
    check("策略 ask 也不再自动推磁力", idx is None, repr(idx))

    # 只有文件类规则判不了才算待复核：别的字段未知仍然是未知
    # （format 在名字里看不出容器、也没有清单时就是未知，但它不是文件类判据）
    p2, _ = sf.parse_rules("format in [mp4]")
    c2 = mag("FAKE-124 x", "d" * 40)
    v2 = sf.candidate_verdict(c2, {"magnet": True}, p2)[0]
    check("非文件类未知仍是未知", v2 == "unknown", v2)

    # ① 复核不通过：删任务（只删下载目录）、退回待推送、锁场景、候选标淘汰
    h_bad = "b" * 40
    rec = {"status": "pushed", "code": "FAKE-123",
           "chosen": {"hash": h_bad, "title": c1["title"], "magnet": True},
           "candidates": [c1]}
    st = {"scenes": {"s1": rec}, "content": {}}
    qb = FakeQB(files_list={h_bad: [
        {"index": 0, "name": "FAKE-123.mp4", "size": 4_000_000_000},
        {"index": 1, "name": "乐 鱼 体 育 最新网址.txt", "size": 120},
    ]})
    out = sf._verify_magnet(None, st, "s1", rec, c1, qb, rules, parsed, timeout=0.1)
    check("复核命中即撤回", out == "fail" and rec["status"] == "matched" and not rec.get("chosen"),
          "%s %s" % (out, rec["status"]))
    check("撤回时锁住场景", bool(rec.get("holdAt")), str(rec.get("holdAt")))
    check("撤回只删这一颗并连文件",
          ("delete", [h_bad], True) in qb.calls, json.dumps(qb.calls, ensure_ascii=False))
    check("候选被标成淘汰", c1["verdict"] == "fail" and bool(c1.get("failed")),
          json.dumps(c1.get("failed"), ensure_ascii=False))
    check("已否决留档", bool((rec.get("rejected") or {}).get("rules")),
          json.dumps(rec.get("rejected"), ensure_ascii=False))

    # ② 复核通过：把「只下正片」的优先级下发、徽章与清单都补上
    h_ok = "c" * 40
    c3 = mag("FAKE-125 某作", "e" * 40)
    rec3 = {"status": "pushed", "code": "FAKE-125",
            "chosen": {"hash": h_ok, "title": c3["title"], "magnet": True},
            "candidates": [c3]}
    st3 = {"scenes": {"s3": rec3}, "content": {}}
    qb3 = FakeQB(files_list={h_ok: [
        {"index": 0, "name": "FAKE-125-LTX.mp4", "size": 4_000_000_000},
        {"index": 1, "name": "最 新 位 址 獲 取.txt", "size": 120},
    ]})
    # 排序不参与复核：推前算多少就是多少。清单里有站址文件、文件名带 -LTX，
    # 复核也不补这两档加分（用户口径：偏好只服务「推哪一条」）。
    c3["score"] = 1.234
    rank_rules = dict(rules, preferAdFile=True, preferSuffix=True)
    out3 = sf._verify_magnet(None, st3, "s3", rec3, c3, qb3, rank_rules, parsed, timeout=0.1)
    check("复核不改排序分", c3.get("score") == 1.234, str(c3.get("score")))
    check("复核通过标记 pass", out3 == "pass" and rec3["chosen"].get("verify") == "pass",
          json.dumps(rec3.get("chosen"), ensure_ascii=False))
    check("通过后只留正片优先级",
          ("set_prio", h_ok, [1], 0) in qb3.calls, json.dumps(qb3.calls, ensure_ascii=False))
    check("通过后徽章亮起（-LTX）", c3.get("tag") == "LTX", str(c3.get("tag")))
    check("清单进了缓存", sf.content_key(c3) in (st3.get("content") or {}), "")
    check("通过不锁场景", not rec3.get("holdAt"), "")

    # ③ 元数据还没到：留着待复核，不动任务
    h_wait = "f" * 40
    rec4 = {"status": "pushed", "code": "FAKE-126",
            "chosen": {"hash": h_wait, "title": c3["title"], "magnet": True},
            "candidates": [c3]}
    st4 = {"scenes": {"s4": rec4}, "content": {}}
    qb4 = FakeQB()
    out4 = sf._verify_magnet(None, st4, "s4", rec4, c3, qb4, rules, parsed, timeout=0.1)
    check("清单没到就挂着待复核",
          out4 == "pending" and rec4["chosen"].get("verify") == "pending"
          and not any(c[0] in ("delete", "set_prio") for c in qb4.calls),
          json.dumps(qb4.calls, ensure_ascii=False))


def case_progress_verify(sf):
    """进度轮询里的补判：清单到了就收尾，且 pass 也要落盘（否则每轮重判）。

    这条分支以前只在实机里跑过：磁力冷种推完是 pending，清单靠前端刷新时的
    `progress` 慢慢补上。pass 忘记写盘的话，页面会一直显示「复核中」。
    """
    c = {"title": "FAKE-200 某作", "seeders": 10, "size": 5_000_000_000,
         "link": "", "magnet": "magnet:?xt=urn:btih:" + "9" * 40,
         "infohash": "9" * 40}
    rules = {"text": "filecount <= 0",
             "fileExclude": "", "fileSelect": "", "unknown": "ask"}
    scenes = {"9801": scene(9801, "pushed", chosen={
        "hash": "9" * 40, "title": c["title"], "magnet": True, "verify": "pending",
    }, candidates=[c], pushedAt=1)}
    qb = FakeQB(live={"9" * 40: torrent("9" * 40, progress=0.2, state="downloading")},
                files_list={"9" * 40: [{"index": 0, "name": "FAKE-200.mp4",
                                        "size": 4_000_000_000}]})
    sf.make_downloader = lambda cfg: qb
    box = Sandbox(sf, {}, cfg={})
    box.write(copy.deepcopy(scenes), extra={"rules": rules})
    try:
        st = sf.load_state(box.ctx)
        rows, err, _ = sf.collect_progress(box.ctx, st)
        after = box.read()["scenes"]["9801"]
        check("轮询补判命中即撤回且不进行",
              after.get("status") == "matched" and not rows,
              "%s rows=%d" % (after.get("status"), len(rows)))
        check("轮询撤回也写盘（holdAt 落盘）", bool(after.get("holdAt")), str(after.get("holdAt")))
        check("轮询撤回留档", (after.get("rejected") or {}).get("rules") == ["filecount <= 0"],
              json.dumps(after.get("rejected"), ensure_ascii=False))

        # pass 分支：必须落盘，否则前端永远看到 pending，每轮重判一次
        rules_ok = dict(rules, text="filecount >= 1")
        scenes2 = {"9802": scene(9802, "pushed", chosen={
            "hash": "8" * 40, "title": c["title"], "magnet": True, "verify": "pending",
        }, candidates=[c], pushedAt=1)}
        qb2 = FakeQB(live={"8" * 40: torrent("8" * 40, progress=0.2, state="downloading")},
                     files_list={"8" * 40: [{"index": 0, "name": "FAKE-200-LTX.mp4",
                                             "size": 4_000_000_000}]})
        sf.make_downloader = lambda cfg: qb2
        box2 = Sandbox(sf, copy.deepcopy(scenes2))
        box2.write(copy.deepcopy(scenes2), extra={"rules": rules_ok})
        try:
            st2 = sf.load_state(box2.ctx)
            rows2, _, _ = sf.collect_progress(box2.ctx, st2)
            after2 = box2.read()["scenes"]["9802"]
            check("轮询补判通过后 verify 落盘",
                  (after2.get("chosen") or {}).get("verify") == "pass",
                  json.dumps(after2.get("chosen"), ensure_ascii=False)[:160])
            check("通过后该行留在下载列表并带 verify",
                  len(rows2) == 1 and rows2[0].get("verify") == "pass",
                  json.dumps(rows2, ensure_ascii=False)[:160])
            check("通过后仍照常推进状态", after2.get("status") == "pushed", after2.get("status"))
        finally:
            box2.close()
    finally:
        box.close()


def _bencode(v):
    if isinstance(v, int):
        return b"i%de" % v
    if isinstance(v, str):
        v = v.encode("utf-8")
    if isinstance(v, bytes):
        return b"%d:%s" % (len(v), v)
    if isinstance(v, list):
        return b"l" + b"".join(_bencode(x) for x in v) + b"e"
    if isinstance(v, dict):
        out = b"d"
        for k in sorted(v):
            out += _bencode(k) + _bencode(v[k])
        return out + b"e"
    raise TypeError(type(v))


def fake_torrent(files):
    """files: [(path, size)] -> 多文件种子的最小合法 bencode。"""
    info = {
        b"name": b"FAKE-PREFETCH",
        b"piece length": 16384,
        b"pieces": b"0" * 20,
        b"files": [{b"length": n, b"path": [p.encode("utf-8")]} for p, n in files],
    }
    return _bencode({b"info": info})


def case_prefetch_magnet(sf):
    """预取：搜索完就把磁力解析成「有清单」的候选，推送时直接上传种子。

    qB 是唯一的磁力解析器：加任务 → 等清单 → export → 删任务。这条链路
    决定磁力能不能在推送前被判掉、能不能吃到两条排序偏好。
    """
    h = "7" * 40
    cand = {"title": "FAKE-300 某作 -LTX", "seeders": 20, "size": 5_000_000_000,
            "link": "", "magnet": "magnet:?xt=urn:btih:" + h,
            "infohash": h.upper(), "score": 2.0}
    files = [("FAKE-300-LTX.mp4", 4_000_000_000),
             ("最 新 位 址 獲 取.txt", 120)]
    raw = fake_torrent(files)
    qb = FakeQB(files_list={h: [{"index": i, "name": p, "size": n}
                                for i, (p, n) in enumerate(files)]},
                exports={h: raw})
    sf.make_downloader = lambda cfg: qb
    rules = {"text": "filecount >= 1", "fileExclude": "", "fileSelect": "",
             "unknown": "ask", "preferSuffix": True, "preferAdFile": True}
    box = Sandbox(sf, {"7001": scene(7001, "matched", candidates=[cand])})
    box.write({"7001": scene(7001, "matched", candidates=[copy.deepcopy(cand)])},
              extra={"rules": rules})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        out = sf.prefetch_scene(ctx, st, "7001", budget=5, magnets=2)
        c = st["scenes"]["7001"]["candidates"][0]
        check("预取成功：拿到清单", out["fetched"] == 1
              and sf.content_key(c) in (st.get("content") or {}),
              json.dumps(out, ensure_ascii=False))
        check("预取后候选标已预取", c.get("prefetched") is True, repr(c.get("prefetched")))
        check("预取任务用完即删（连文件）",
              ("delete", [h], True) in qb.calls, json.dumps(qb.calls, ensure_ascii=False))
        check("种子落盘复用", sf.load_torrent(ctx, h) is not None, "")
        sf.save_state(ctx, st)
        st2 = sf.load_state(ctx)
        n_before = len([x for x in qb.calls if x[0] == "add_magnet"])
        sf.prefetch_scene(ctx, st2, "7001", budget=5, magnets=2)
        check("有缓存不再重复解析",
              len([x for x in qb.calls if x[0] == "add_magnet"]) == n_before,
              json.dumps(qb.calls, ensure_ascii=False))
        sf.screen_scene(st2, "7001")
        c2 = st2["scenes"]["7001"]["candidates"][0]
        check("预取后能按清单判过", c2.get("verdict") == "pass"
              and c2.get("prefetched") is True,
              "%s %s" % (c2.get("verdict"), c2.get("prefetched")))
        check("预取后后缀徽章亮起", c2.get("tag") == "LTX", str(c2.get("tag")))
        sf.drop_scene_torrents(ctx, st2["scenes"]["7001"])
        check("卡片消失时种子一起删", sf.load_torrent(ctx, h) is None, "")
    finally:
        box.close()


def case_prefetch_job(sf):
    """取清单队列（K48）：搜索后只排队，清单由后台逐颗取，合并时才写 state。

    这条链路的意义：搜索保持即时，清单不占 GraphQL 的几十秒预算，也不会和
    页面上的手动操作抢 state.json。
    """
    h = "8" * 40
    mag = {"title": "FAKE-301 -UC", "seeders": 5, "size": 6_000_000_000,
           "link": "", "magnet": "magnet:?xt=urn:btih:" + h,
           "infohash": h, "score": 4.0}
    good = {"title": "FAKE-301 1080p", "seeders": 30, "size": 6_000_000_000,
            "link": "http://idx/1.torrent", "score": 3.0}
    broken = {"title": "FAKE-301 4K", "seeders": 10, "size": 12_000_000_000,
              "link": "http://idx/2.torrent", "score": 2.0}
    files = [("FAKE-301.mp4", 5_000_000_000)]
    raw = fake_torrent(files)
    qb = FakeQB(files_list={h: [{"index": i, "name": p, "size": n}
                                for i, (p, n) in enumerate(files)]},
                exports={h: raw})
    sf.make_downloader = lambda cfg: qb
    calls = {"n": 0}

    def fake_fetch(link, timeout=60):
        calls["n"] += 1
        if link.endswith("2.torrent"):
            raise RuntimeError("indexer timeout")
        return raw, None

    sf.fetch_torrent = fake_fetch
    rules = {"text": "filecount >= 1", "fileExclude": "", "fileSelect": "",
             "unknown": "ask", "preferSuffix": True, "preferAdFile": True}
    box = Sandbox(sf, {"7101": scene(7101, "low_confidence",
                                     candidates=[copy.deepcopy(good),
                                                 copy.deepcopy(broken),
                                                 copy.deepcopy(mag)])})
    box.write({"7101": scene(7101, "low_confidence",
                             candidates=[copy.deepcopy(good),
                                         copy.deepcopy(broken),
                                         copy.deepcopy(mag)])},
              extra={"rules": rules})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        job = sf.enqueue_prefetch(ctx, st, "7101")
        check("入队：只排缺清单的三颗", job.get("total") == 3,
              json.dumps(job, ensure_ascii=False))
        check("入队不写 state 清单", not (st.get("content") or {}),
              json.dumps(st.get("content") or {}, ensure_ascii=False))
        check("队列文件落盘", (sf.load_jobs(ctx).get("7101") or {}).get("status") == "running",
              json.dumps(sf.load_jobs(ctx), ensure_ascii=False))
        check("有待跑任务时不算空闲", sf.prefetch_pending(ctx) is True, "")

        acts = sf.run_prefetch_jobs(ctx, st, lambda: 60)
        job2 = sf.load_jobs(ctx).get("7101") or {}
        check("队列跑完：2 成功 / 1 失败",
              job2.get("done") == 2 and job2.get("failed") == 1,
              json.dumps(job2, ensure_ascii=False))
        check("合并后写进 state 清单", len(st.get("content") or {}) == 3,
              str(len(st.get("content") or {})))
        check("死种记失败不阻塞其余",
              any(v.get("prefetch") == "failed" for v in (st.get("content") or {}).values()),
              json.dumps(sorted((st.get("content") or {}).keys()), ensure_ascii=False))
        check("失败也要有动作记录", any(a.startswith("lists:7101") for a in acts),
              json.dumps(acts, ensure_ascii=False))
        check("跑完状态置 done", job2.get("status") == "done", str(job2.get("status")))
        check("跑完不再算待跑", sf.prefetch_pending(ctx) is False, "")

        n1 = calls["n"]
        sf.run_prefetch_jobs(ctx, st, lambda: 60)
        check("合并幂等：不重复取清单", calls["n"] == n1, str(calls["n"]))

        st2 = sf.load_state(ctx)
        c = st2["scenes"]["7101"]["candidates"][0]
        check("合并后按清单判过", c.get("verdict") == "pass", str(c.get("verdict")))
        check("合并后标已预取", c.get("prefetched") is True, repr(c.get("prefetched")))
        check("磁力也吃到清单",
              bool((st2.get("content") or {}).get(sf.content_key(
                  st2["scenes"]["7101"]["candidates"][2]))), "")

        st3 = sf.load_state(ctx)
        job3 = sf.enqueue_prefetch(ctx, st3, "7101")
        check("已有清单不再排队", job3.get("total") == 0, json.dumps(job3, ensure_ascii=False))
        sf.save_jobs(ctx, {})
    finally:
        box.close()


def case_hash_lock(sf):
    """同一 info-hash 的互斥（K49）：预取的 add→export→delete 和手动推送不交叉。

    预取会在 qB 上短暂放一颗「临时任务」，这期间推同一颗，delete 那一步就会
    把用户刚建的任务删掉；反过来推送在跑时预取也不该插进去。
    """
    h = "9" * 40
    mag = {"title": "FAKE-302 -UC", "seeders": 5, "size": 6_000_000_000,
           "link": "", "magnet": "magnet:?xt=urn:btih:" + h,
           "infohash": h, "score": 4.0}
    files = [("FAKE-302.mp4", 5_000_000_000)]
    raw = fake_torrent(files)
    qb = FakeQB(files_list={h: [{"index": i, "name": p, "size": n}
                                for i, (p, n) in enumerate(files)]},
                exports={h: raw})
    sf.make_downloader = lambda cfg: qb
    rules = {"text": "filecount >= 1", "fileExclude": "", "fileSelect": "",
             "unknown": "ask", "preferSuffix": True, "preferAdFile": True}
    box = Sandbox(sf, {"7102": scene(7102, "low_confidence",
                                     candidates=[copy.deepcopy(mag)]),
                       "7103": scene(7103, "low_confidence", candidates=[])})
    box.write({"7102": scene(7102, "low_confidence", candidates=[copy.deepcopy(mag)]),
               "7103": scene(7103, "low_confidence", candidates=[])},
              extra={"rules": rules})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        lk = sf.acquire_hash_lock(ctx, h)
        check("同 hash 能拿到锁", lk is not None, "")
        check("同 hash 第二次拿不到", sf.acquire_hash_lock(ctx, h, wait=0) is None, "")
        other = sf.acquire_hash_lock(ctx, "a" * 40, wait=0)
        check("别的 hash 不受影响", other is not None, "")
        sf.release_hash_lock(other)

        busy = ""
        try:
            sf.fetch_magnet_content(ctx, mag, lock_wait=0)
        except sf.HashBusy:
            busy = "busy"
        check("预取遇锁抛 HashBusy", busy == "busy", busy)
        check("遇锁不往 qB 加任务",
              not any(c[0] == "add_magnet" for c in qb.calls),
              json.dumps(qb.calls, ensure_ascii=False))

        sf.enqueue_prefetch(ctx, st, "7102")
        sf.run_prefetch_jobs(ctx, st, lambda: 60)
        j = sf.load_jobs(ctx).get("7102") or {}
        it = (j.get("items") or [{}])[0]
        check("遇锁这颗留 pending", it.get("status") == "pending", json.dumps(j, ensure_ascii=False))
        check("遇锁不算失败", int(j.get("failed") or 0) == 0, json.dumps(j, ensure_ascii=False))
        check("遇锁记 waiting", bool(j.get("waiting")), json.dumps(j, ensure_ascii=False))
        check("遇锁 job 还没收尾", j.get("status") == "running", str(j.get("status")))

        err = ""
        try:
            sf.push_scene(ctx, st, "7102", 0, lock_wait=0)
        except RuntimeError as e:
            err = str(e)
        check("推送遇锁给出可读提示", ("取清单" in err or "prefetch" in err) and err != "",
              err)
        check("推送遇锁不建任务",
              not any(c[0] == "add_magnet" for c in qb.calls),
              json.dumps(qb.calls, ensure_ascii=False))

        sf.release_hash_lock(lk)
        sf.run_prefetch_jobs(ctx, st, lambda: 60)
        j2 = sf.load_jobs(ctx).get("7102") or {}
        check("释放后清单取到", int(j2.get("done") or 0) == 1, json.dumps(j2, ensure_ascii=False))
        check("释放后 job 收尾", j2.get("status") == "done", str(j2.get("status")))
        check("释放后清掉 waiting", not j2.get("waiting"), json.dumps(j2, ensure_ascii=False))
        check("释放后清单合并进 state", len(st.get("content") or {}) == 1,
              json.dumps(sorted((st.get("content") or {}).keys()), ensure_ascii=False))

        # 预算用完：剩下的 pending 收尾成 defer，不能留下永远 running 的僵尸 job
        st3 = sf.load_state(ctx)
        sf.save_jobs(ctx, {"7103": {
            "sid": "7103", "createdAt": int(time.time()) - 999,
            "startedAt": int(time.time()) - 999, "total": 1, "done": 0, "failed": 0,
            "status": "running", "mergedAt": 0,
            "items": [{"key": "b" * 8, "kind": "magnet",
                       "magnet": "magnet:?xt=urn:btih:" + "b" * 40,
                       "infohash": "b" * 40, "title": "X", "status": "pending"}]}})
        sf.run_prefetch_jobs(ctx, st3, lambda: 60)
        j3 = sf.load_jobs(ctx).get("7103") or {}
        check("超预算不留僵尸 job",
              j3.get("status") == "done"
              and (j3.get("items") or [{}])[0].get("status") == "defer",
              json.dumps(j3, ensure_ascii=False))
        check("超预算不算失败", int(j3.get("failed") or 0) == 0,
              json.dumps(j3, ensure_ascii=False))
        sf.save_jobs(ctx, {})
    finally:
        box.close()


def case_prefetch_level(sf):
    """取清单强度（K50）：三档预设、非法值回标准、入队按档位裁剪。"""
    def lim(level):
        return sf.prefetch_limits(sf.get_rules({"rules": {"prefetchLevel": level}}))

    l, n, d = lim("light"), lim("normal"), lim("deep")
    check("轻档 12 颗 / 磁力 4 / 90 秒",
          (l["items"], l["magnets"], l["budget"]) == (12, 4, 90),
          json.dumps(l, ensure_ascii=False))
    check("标准档与旧常量一致 24/8/180",
          (n["items"], n["magnets"], n["budget"], n["itemTimeout"]) == (24, 8, 180, 8.0),
          json.dumps(n, ensure_ascii=False))
    check("深档 40 颗 / 磁力 10 / 4 分钟",
          (d["items"], d["magnets"], d["budget"]) == (40, 10, 240),
          json.dumps(d, ensure_ascii=False))
    check("缺键按标准", sf.get_rules({})["prefetchLevel"] == "normal",
          sf.get_rules({})["prefetchLevel"])
    check("非法档位回标准", sf.get_rules({"rules": {"prefetchLevel": "huge"}})["prefetchLevel"] == "normal",
          sf.get_rules({"rules": {"prefetchLevel": "huge"}})["prefetchLevel"])

    def http(i):
        return {"title": "FAKE-9%02d 1080p" % i, "seeders": 1, "size": 3_000_000_000,
                "link": "http://idx/%d.torrent" % i, "magnet": "", "score": 0.0}

    def mag(i):
        h = ("%040x" % (i + 1))
        return {"title": "FAKE-8%02d -UC" % i, "seeders": 100, "size": 3_000_000_000,
                "link": "", "magnet": "magnet:?xt=urn:btih:" + h,
                "infohash": h, "score": 0.0}

    cands = [copy.deepcopy(mag(i)) for i in range(10)] + [http(i) for i in range(20)]
    box = Sandbox(sf, {"7200": scene(7200, "matched", candidates=cands)})
    box.write({"7200": scene(7200, "matched", candidates=cands)},
              extra={"rules": {"prefetchLevel": "light"}})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        job = sf.enqueue_prefetch(ctx, st, "7200")
        items = (sf.load_jobs(ctx).get("7200") or {}).get("items") or []
        kinds = [i.get("kind") for i in items]
        check("轻档只排 12 颗", job.get("total") == 12 and len(items) == 12,
              json.dumps(job, ensure_ascii=False))
        check("轻档磁力最多 4 颗", kinds.count("magnet") == 4, json.dumps(kinds))
        sf.save_jobs(ctx, {})
    finally:
        box.close()


def case_topup(sf):
    """磁力补取（K51）：推前把没判清的补齐，补不到就搁置留手动。

    以前兜底是「推一颗、复核失败再删」——用一个破坏性动作去补信息缺口。
    现在改成推前只读取清单：补到就重判并当场推送，补两轮都没有就搁置。
    """
    now = int(time.time())
    h_dead, h_ok = "4" * 40, "5" * 40
    rules_raw = {"fallbackVerify": True, "fallbackCount": 2,
                 "prefetchLevel": "normal", "unknown": "ask",
                 "text": "filecount >= 1\nfiles !has /乐鱼体育/i"}

    def mag(h, score):
        return {"title": "FAKE-777 %s" % h[:4], "seeders": 20,
                "size": 5_000_000_000, "link": "",
                "magnet": "magnet:?xt=urn:btih:" + h, "infohash": h, "score": score}

    dead, good = mag(h_dead, 2.0), mag(h_ok, 1.0)
    calls = []

    def fake_fetch(ctx, cand, budget=8.0, lock_wait=None, meta=None):
        h = (cand.get("infohash") or "").lower()
        calls.append((h, round(float(budget), 1)))
        if h == h_dead:
            if meta is not None:
                meta["reason"] = "no_peers"
            return None
        return {"files": [["FAKE-777.mp4", 4_000_000_000]], "count": 1,
                "total": 4_000_000_000, "video_bytes": 4_000_000_000,
                "largest_video": "FAKE-777.mp4", "at": int(time.time()),
                "src": "prefetch"}

    orig_fetch = sf.fetch_magnet_content
    sf.fetch_magnet_content = fake_fetch
    box = Sandbox(sf, {"7301": scene(7301, "matched", searchedAt=now,
                                     candidates=[copy.deepcopy(dead),
                                                 copy.deepcopy(good)])})
    box.write({"7301": scene(7301, "matched", searchedAt=now,
                             candidates=[copy.deepcopy(dead),
                                         copy.deepcopy(good)])},
              extra={"rules": rules_raw})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        rules = sf.get_rules(st)
        parsed = sf.parse_rules(rules["text"])[0]
        rec = st["scenes"]["7301"]
        check("补取开关读到", sf.topup_on(rules) is True, "")
        check("没清单就不自动推",
              sf.auto_push_pick(rec["candidates"], {}, parsed, "allow") is None,
              "pending 被排除在自动推送之外")

        act = sf.topup_step(ctx, st, "7301", rules)
        rec = st["scenes"]["7301"]
        cache = st.get("content") or {}
        check("一轮按个数补两颗", len(calls) == 2, json.dumps(calls))
        check("单颗秒数跟档位走", bool(calls) and calls[0][1] == 8.0, json.dumps(calls))
        check("补到清单算一轮成功", act == "topup:ok:7301:1", act)
        check("死种不进缓存、不挡别人",
              sf.content_key(dead) not in cache, json.dumps(sorted(cache.keys())))
        check("补到的候选当场判过",
              rec["candidates"][1].get("verdict") == "pass",
              str(rec["candidates"][1].get("verdict")))
        check("补到就能选来推",
              sf.auto_push_pick(rec["candidates"], cache, parsed, "ask") == 1,
              str(sf.auto_push_pick(rec["candidates"], cache, parsed, "ask")))
        check("补取不改场景状态、不锁",
              rec.get("status") == "matched" and not rec.get("holdAt"),
              str(rec.get("status")))

        # 只有死种：同一颗补两轮，仍拿不到就搁置等手动
        st2 = sf.load_state(ctx)
        st2["scenes"]["7302"] = scene(7302, "matched", searchedAt=now,
                                      candidates=[copy.deepcopy(dead)])
        sf.save_state(ctx, st2)
        act1 = sf.topup_step(ctx, st2, "7302", rules)
        act2 = sf.topup_step(ctx, st2, "7302", rules)
        rec2 = st2["scenes"]["7302"]
        check("第一轮补不到先记一次", act1 == "topup:miss:7302", act1)
        check("同一颗补两轮就收手", act2 == "topup:hold:7302", act2)
        check("搁置落 matched + 原因",
              rec2.get("status") == "matched" and rec2.get("holdAt")
              and rec2.get("holdReason") == "no_content",
              json.dumps({k: rec2.get(k) for k in ("status", "holdAt", "holdReason")},
                         ensure_ascii=False))
        check("摘要带失败原因码",
              (sf._topup_view(rec2) or {}).get("why") == "no_peers",
              json.dumps(sf._topup_view(rec2), ensure_ascii=False))

        rec2["searchedAt"] = now + 5
        tp = sf.topup_round(rec2, rules)
        check("换搜索轮次计数清零", not tp.get("fails"),
              json.dumps(tp, ensure_ascii=False))

        off = dict(sf.get_rules(st2), fallbackVerify=False)
        check("关掉后不补取", sf.topup_on(off) is False, "")
    finally:
        sf.fetch_magnet_content = orig_fetch
        box.close()


def case_topup_cap(sf):
    """名额之外标「未筛选」；同 hash 已在下载器时只读导出，不建也不删。"""
    rules = {"prefetchLevel": "light", "unknown": "ask",
             "text": "filecount >= 1", "fileSelect": "", "fileExclude": "",
             "fallbackVerify": True, "fallbackCount": 2}
    # 轻档：候选 12 颗 / 磁力 4 颗
    cands = [{"title": "FAKE-CAP-%d" % i, "seeders": 5,
              "size": 1_000_000_000, "link": "",
              "magnet": "magnet:?xt=urn:btih:" + ("%040x" % (i + 1)),
              "infohash": "%040x" % (i + 1), "score": 10.0 - i}
             for i in range(6)]
    qb = FakeQB()
    sf.make_downloader = lambda cfg: qb
    box = Sandbox(sf, {"7401": scene(7401, "matched", searchedAt=int(time.time()),
                                     candidates=cands)})
    box.write({"7401": scene(7401, "matched", searchedAt=int(time.time()),
                             candidates=copy.deepcopy(cands))},
              extra={"rules": rules})
    try:
        ctx = box.ctx
        st = sf.load_state(ctx)
        job = sf.enqueue_prefetch(ctx, st, "7401")
        rec = st["scenes"]["7401"]
        marks = [bool(c.get("overQuota")) for c in rec["candidates"]]
        check("名额内照常排队", job.get("total") == 4, json.dumps(job, ensure_ascii=False))
        check("名额之外标未筛选", marks == [False] * 4 + [True] * 2, json.dumps(marks))
        sf.save_state(ctx, st)
        st3 = sf.load_state(ctx)
        check("未筛选标记落了盘",
              [bool(c.get("overQuota")) for c in st3["scenes"]["7401"]["candidates"]]
              == [False] * 4 + [True] * 2, "reload")

        # 同 hash 已在 qB：只读导出拿清单，不 add、不 delete
        h2 = "a" * 40
        files = [("FAKE-A.mp4", 4_000_000_000)]
        raw = fake_torrent(files)
        qb2 = FakeQB(live={h2: torrent(h2, progress=0.4, state="downloading")},
                     exports={h2: raw})
        sf.make_downloader = lambda cfg: qb2
        cand = {"title": "FAKE-QB", "infohash": h2,
                "magnet": "magnet:?xt=urn:btih:" + h2}
        meta = {}
        content = sf.fetch_magnet_content(ctx, cand, budget=3, meta=meta)
        kinds = [c[0] for c in qb2.calls]
        check("已在下载器也能拿到清单",
              bool(content and content.get("files")),
              json.dumps(meta, ensure_ascii=False))
        check("只读不建任务", "add_magnet" not in kinds, json.dumps(kinds))
        check("只读不删任务", "delete" not in kinds, json.dumps(kinds))
    finally:
        box.close()


def case_verify_owned(sf):
    """复核失败只删自己建的任务：同 hash 本来就在下载器里的，只撤回不删。"""
    h = "b" * 40
    files = [{"index": 0, "name": "FAKE-999.mp4", "size": 4_000_000_000},
             {"index": 1, "name": "乐鱼体育最新地址.txt", "size": 100}]
    rules_raw = {"text": "files !has /乐鱼体育/i", "unknown": "ask"}
    cand = {"title": "FAKE-999", "seeders": 9, "size": 4_000_000_000,
            "link": "", "magnet": "magnet:?xt=urn:btih:" + h, "infohash": h}

    def run(owned):
        qb = FakeQB(live={h: torrent(h, progress=0.3, state="downloading")},
                    files_list={h: files})
        sf.make_downloader = lambda cfg: qb
        rec = {"status": "pushed", "code": "FAKE-999",
               "searchedAt": int(time.time()),
               "chosen": {"hash": h, "title": "FAKE-999", "magnet": True,
                          "verify": "pending", "owned": owned},
               "candidates": [copy.deepcopy(cand)]}
        box = Sandbox(sf, {"7501": rec})
        box.write({"7501": rec}, extra={"rules": rules_raw})
        try:
            ctx = box.ctx
            st = sf.load_state(ctx)
            r2 = st["scenes"]["7501"]
            verdict = sf._verify_magnet(ctx, st, "7501", r2, r2["candidates"][0], qb,
                                        sf.get_rules(st),
                                        sf.parse_rules(rules_raw["text"])[0], timeout=2)
            return verdict, r2, [c for c in qb.calls if c[0] == "delete"]
        finally:
            box.close()

    v, rec, dels = run(True)
    check("自己建的任务命中照删", v == "fail" and bool(dels), json.dumps(dels))
    v2, rec2, dels2 = run(False)
    check("别人的任务只撤回不删", v2 == "fail" and not dels2, json.dumps(dels2))
    check("撤回记录标了 kept",
          (rec2.get("rejected") or {}).get("kept") is True,
          json.dumps(rec2.get("rejected"), ensure_ascii=False))
    check("撤回后回待推送并锁",
          rec2.get("status") == "matched" and bool(rec2.get("holdAt")),
          json.dumps({k: rec2.get(k) for k in ("status", "holdAt")},
                     ensure_ascii=False))


CASES = [
    ("clearfail", case_clearfail),
    ("clearfail-ids", case_clearfail_ids),
    ("clearfail-empty", case_clearfail_empty),
    ("done-clear", case_done_clear),
    ("bad-action", case_bad_action),
    ("remove-missing", case_remove_missing),
    ("remove-multi", case_remove_multi),
    ("progress", case_progress),
    ("push-settings", case_push_settings),
    ("checks-state", case_checks_state),
    ("pref-lists", case_pref_lists),
    ("fold-match", case_fold_match),
    ("magnet-verify", case_magnet_verify),
    ("progress-verify", case_progress_verify),
    ("prefetch-magnet", case_prefetch_magnet),
    ("prefetch-job", case_prefetch_job),
    ("hash-lock", case_hash_lock),
    ("prefetch-level", case_prefetch_level),
    ("topup", case_topup),
    ("topup-cap", case_topup_cap),
    ("verify-owned", case_verify_owned),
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
