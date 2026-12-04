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
          and r["adFileList"] == ["489155.com", "最新位址獲取", "社區最新情報"],
          json.dumps([r["suffixList"], r["adFileList"]], ensure_ascii=False))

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

    # 地址关键词同样吃用户列表；磁力（无清单）永远不加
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
