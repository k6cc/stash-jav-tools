# -*- coding: utf-8 -*-
"""preview_dryrun — 纯后台插件「预检任务」的离线守卫

用途：改完某个插件的 Preview 任务后，不连实例就能确认它**真的只读**。
每个用例都用一个会记账的假 GraphQL：query 放行、mutation 记账；
预检跑完后断言「mutation 调用 0 次 + 汇总行齐全 + 样例行不超过 5 条」。
同时会回归同一插件的正式任务路径（默认 dry=False），确保写入行为没被改坏。

规范：docs/reference/background-plugin-logging-and-preview.md（第二部分 十一～十六节）

用法：
    python stash-testkit/preview_dryrun.py                 # 跑全部用例
    python stash-testkit/preview_dryrun.py --plugin ImageMetaSync
    python stash-testkit/preview_dryrun.py --list

退出码：0 全绿；1 有失败（会打印实际 mutation 调用，便于定位漏改的写操作）。

副作用：只在系统临时目录建/删自己的测试目录，不连 Stash、不写仓库。
"""

import argparse
import importlib.util
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SAMPLE_LIMIT = 5

CASES = {}


def case(name):
    def deco(fn):
        CASES[name] = fn
        return fn
    return deco


class Guard:
    """假 GraphQL：query 交给 responder，mutation 一律记账并返回空。"""

    def __init__(self, responder=None):
        self.writes = []
        self.queries = []
        self._responder = responder

    def __call__(self, q, variables=None, timeout=None):
        low = q.lower()
        if "mutation" in low:
            self.writes.append(" ".join(q.strip().split())[:60])
            return {}
        self.queries.append(" ".join(q.strip().split())[:40])
        if self._responder:
            return self._responder(q, variables, timeout)
        return {}

    def clear(self):
        self.writes.clear()
        self.queries.clear()


def load_module(plugin_dir, filename, alias):
    """按文件加载插件模块；顺手把同名兄弟模块（config/log/stashInterface）清掉，
    避免上一个用例的模块串味。"""
    for mod in ("config", "log", "stashInterface"):
        sys.modules.pop(mod, None)
    path = os.path.join(REPO, plugin_dir)
    sys.path.insert(0, path)
    try:
        spec = importlib.util.spec_from_file_location(alias, os.path.join(path, filename))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path.remove(path)


def capture_logs(mod):
    """接管日志，返回 (页面行, 文件行)。

    两种插件写法都要兼容：
    - `import log` + `log.LogInfo(...)`（ImageMetaSync / JavShotsAuto）：替换 log 模块上的函数；
    - 模块内自定义 `def log(...)`（tagMergeAuto / studioToolsAuto / javstashAutofill+）：
      各用例自己按该插件的语义接管（有的默认进页面，有的只进文件）。
    """
    page, filed = [], []
    logmod = getattr(mod, "log", None)
    if logmod is not None and hasattr(logmod, "LogInfo"):
        for n in ("LogInfo", "LogWarning", "LogError"):
            setattr(logmod, n, lambda s: page.append(str(s)))
        if hasattr(logmod, "LogProgress"):
            logmod.LogProgress = lambda p: None
    if hasattr(mod, "log_info"):
        mod.log_info = lambda s: page.append(str(s))
    if hasattr(mod, "log_progress"):
        mod.log_progress = lambda p: None
    return page, filed


def samples(page):
    return [l for l in page if l.lstrip().startswith(("Preview   ", "Preview  "))]


def show(prefix, lines, limit=12):
    for l in lines[:limit]:
        print("      %s %s" % (prefix, l))
    if len(lines) > limit:
        print("      %s ... (%d more)" % (prefix, len(lines) - limit))


# ───────────────────────── ImageMetaSync ─────────────────────────
@case("ImageMetaSync")
def case_imagemetasync():
    m = load_module("ImageMetaSync", "ImageMetaSync.py", "ims")
    page, _ = capture_logs(m)

    def scene(sid, title, code="", perfs=(("5", "P"),), tags=(), studio=True):
        return {"id": sid, "title": title, "code": code, "date": "2024-01-01",
                "studio": {"id": "9", "name": "Studio"} if studio else None,
                "performers": [{"id": p, "name": n} for p, n in perfs],
                "tags": [{"id": t} for t in tags], "urls": [], "details": ""}

    def image(iid, path, **kw):
        d = {"id": iid, "visual_files": [{"path": path}], "performers": [], "studio": {},
             "date": "", "code": "", "details": "", "urls": [], "tags": [], "title": ""}
        d.update(kw)
        return d

    galleries = [
        {"id": "10", "title": "G1", "image_count": 3, "cover": {"id": "101"},
         "scenes": [scene("1", "S1", "ABC-001", tags=("1",))]},
        {"id": "11", "title": "G2", "image_count": 1, "cover": {"id": "201"},
         "scenes": [scene("2", "S2", perfs=(("5", "P"), ("6", "Q")))]},   # 多演员 → ambiguous
        {"id": "12", "title": "G3", "image_count": 0, "cover": None, "scenes": []},
    ]
    images = {"10": [image("101", "/x/fanart.jpg"), image("102", "/x/shots1.jpg"),
                     image("103", "/x/shots2.jpg")],
              "11": [image("201", "/y/fanart.jpg")]}
    guard = Guard()

    class Stash:
        def gql_getPluginSettings(self, _pid):
            return {"fillTagsTitleCode": True, "fillManyPerformers": False}

        def gql_findAllGalleries(self):
            return galleries

        def gql_findGallery(self, gid):
            return next((g for g in galleries if g["id"] == gid), None)

        def gql_findImagesInGallery(self, gid):
            return images.get(gid, [])

        def gql_findAllTagIds(self):
            return {"1", "2"}

        def gql_findScenesWithoutGallery(self):
            return []

        def gql_imageUpdate(self, upd):
            guard.writes.append("imageUpdate")
            return upd

    obj = m.ImageMetaSync(Stash())
    out = obj._ImageMetaSync__batch_sync_all(dry=True)
    print("      preview:", json.dumps(out, ensure_ascii=False))
    show("page", page)
    ok = (not guard.writes
          and out["would_update_galleries"] == 1 and out["would_update_images"] == 3
          and out["counts"]["ambiguous"] == 1 and out["counts"]["no_scene"] == 1
          and len(samples(page)) <= SAMPLE_LIMIT)
    if not ok:
        return ok, "preview 写了库或计数不对：writes=%r out=%r" % (guard.writes, out)

    # 正式任务回归：同一批数据必须照写 3 张
    page.clear()
    obj._ImageMetaSync__batch_sync_all()
    writes = [w for w in guard.writes if w == "imageUpdate"]
    ok2 = len(writes) == 3
    print("      wet path imageUpdate x%d (expect 3)" % len(writes))
    return ok2, "" if ok2 else "正式任务没有照常写库（imageUpdate=%d）" % len(writes)


# ───────────────────────── tagMergeAuto ─────────────────────────
@case("tagMergeAuto")
def case_tagmergeauto():
    m = load_module("tagMergeAuto", "tagMergeAuto.py", "tgm")
    page, filed = capture_logs(m)
    m.log = lambda msg, to_stderr=True: (page if to_stderr else filed).append(str(msg))
    guard = Guard(lambda q, v, t: {"findTags": {"tags": [
        {"id": "1", "name": "巨乳"}, {"id": "2", "name": "大奶"}, {"id": "3", "name": "美乳"},
        {"id": "4", "name": "人妻"}, {"id": "5", "name": "未亡人"}, {"id": "6", "name": "単体作品"},
    ]}} if "findTags" in q else {})
    m.load_map = lambda lang=None: ([{"target": "巨乳", "sources": ["巨乳", "大奶", "美乳"]},
                                     {"target": "人妻", "sources": ["人妻", "未亡人"]},
                                     {"target": "不存在的目标", "sources": ["単体作品"]}], None, "stub")
    r = m.scan_all_preview(guard, "zh")
    print("      preview:", json.dumps(r, ensure_ascii=False))
    show("page", page)
    ok = (not guard.writes and r["groups"] == 3 and r["would_create_target"] == 1
          and r["sources_absorbed"] == 4 and len(samples(page)) <= SAMPLE_LIMIT)
    return ok, "" if ok else "tagMergeAuto 预检发了写操作或计数不对：writes=%r r=%r" % (guard.writes, r)


# ───────────────────────── studioToolsAuto ─────────────────────────
@case("studioToolsAuto")
def case_studiotoolsauto():
    m = load_module("studioToolsAuto", "studioToolsAuto.py", "sta")
    page, filed = capture_logs(m)
    m.log = lambda msg: page.append(str(msg))
    studios = [
        {"id": "1", "name": "Alpha", "aliases": [], "urls": [], "details": "", "image_path": "",
         "stash_ids": [{"endpoint": "https://javstash.org", "stash_id": "7"}]},
        {"id": "2", "name": "Beta", "aliases": [], "urls": [], "details": "", "image_path": "",
         "stash_ids": []},
        {"id": "3", "name": "Gamma", "aliases": [], "urls": [], "details": "", "image_path": "",
         "stash_ids": []},
    ]
    guard = Guard(lambda q, v, t: {"findStudios": {"studios": studios}} if "findStudios" in q else {})
    m.get_settings = lambda gql: {}
    m.resolve_sources = lambda gql, s: ([{"key": "javstash", "box": {"endpoint": "https://javstash.org"}}], False, 8)
    m.get_studio_index = lambda gql, st=None: {}
    # 命中源：走 dry 的 would_update 分支，且不得写库
    m.scrape = lambda gql, term, box, timeout: [{
        "name": term, "aliases": "Alt", "urls": ["https://javstash.org/x"], "details": "d",
        "image": "", "stash_ids": [{"endpoint": "https://javstash.org", "stash_id": "9"}]}]

    r0 = m.scan_all_preview(guard, {}, sample=0)
    page.clear()
    r1 = m.scan_all_preview(guard, {}, sample=2)
    print("      sample=0:", json.dumps({k: v for k, v in r0.items() if k != "sample"}, ensure_ascii=False))
    print("      sample=2:", json.dumps(r1["sample"], ensure_ascii=False))
    show("page", page)
    ok = (not guard.writes and r0["candidates"] == 2 and len(r1["sample"]) == 2
          and all(x.get("status", "").startswith("would") or x.get("status") in ("skip", "error")
                  for x in r1["sample"]))
    return ok, "" if ok else "studioToolsAuto 预检写了库或样本状态不对：writes=%r" % (guard.writes,)


# ───────────────────────── javstashAutofill+ ─────────────────────────
@case("javstashAutofill+")
def case_javstashautofill():
    m = load_module("javstashAutofill+", "javstash_autofill_plus.py", "jsa")
    page, filed = capture_logs(m)
    # 这个插件的 log() 是「写文件 + 打 stdout」，stdout 不进日志页，所以只进 filed
    m.log = lambda msg, *a, **k: filed.append(str(msg))
    src = "https://javstash.org"
    scenes = {
        "101": {"id": "101", "title": "", "code": "ABC-001", "details": "", "director": "",
                "date": "", "urls": ["https://local/101"], "studio": None, "performers": [],
                "tags": [], "stash_ids": [], "groups": [], "paths": {}, "created_at": "",
                "custom_fields": {}, "files": [{"path": "/media/ABC-001.mp4"}]},
        "102": {"id": "102", "title": "Existing", "code": "DEF-002", "details": "", "director": "",
                "date": "", "urls": [], "studio": {"id": "3", "name": "S"}, "performers": [],
                "tags": [], "stash_ids": [], "groups": [], "paths": {}, "created_at": "",
                "custom_fields": {}, "files": [{"path": "/media/DEF-002.mp4"}]},
    }

    def responder(q, v, t):
        if "findScenes" in q:
            if "page:1," not in q:
                return {"findScenes": {"scenes": []}}
            return {"findScenes": {"scenes": [
                {"id": "101", "files": [{"id": "1"}], "stash_ids": [], "custom_fields": {}},
                {"id": "102", "files": [{"id": "2"}], "stash_ids": [], "custom_fields": {}},
                {"id": "103", "files": [{"id": "3"}],
                 "stash_ids": [{"endpoint": src, "stash_id": "9"}], "custom_fields": {}},
            ]}}
        if "findScene" in q:
            return {"findScene": scenes.get(str((v or {}).get("id")))}
        if "scrapeSingleScene" in q:
            sid = ((v or {}).get("i") or {}).get("scene_id")
            if str(sid) == "102":
                return {"scrapeSingleScene": []}
            return {"scrapeSingleScene": [{
                "title": "Translated From Source", "code": "ABC-001", "details": "src details",
                "director": "Dir", "date": "2024-05-01", "urls": ["https://javstash.org/abc-001"],
                "studio": {"name": "New Studio"}, "performers": [{"name": "P1"}],
                "tags": [{"name": "t1"}], "remote_site_id": "777", "image": ""}]}
        return {}

    guard = Guard(responder)
    m.get_settings = lambda gql: {"scraper": src, "sceneCodeFallback": True}
    m.build_scene_ow = lambda s: {}
    m.handle_scene_backfill_preview(
        {"args": {"mode": "scene_backfill_preview", "sample": 2}, "server_connection": {}}, {}, guard)
    print("      preview:", json.dumps({"page": page, "file": filed}, ensure_ascii=False)[:600])
    show("page", page)
    ok = (not guard.writes
          and any("2 scene(s) without" in p for p in page)
          and any("matched=1 no_match=1" in p for p in page)
          and len(samples(page)) <= SAMPLE_LIMIT
          and any("ids not resolved" in f for f in filed))
    return ok, "" if ok else "javstashAutofill+ 预检写了库或输出缺项：writes=%r" % (guard.writes,)


# ───────────────────────── JavShotsAuto ─────────────────────────
@case("JavShotsAuto")
def case_javshotsauto():
    m = load_module("JavShotsAuto", "JavShotsAuto.py", "jsa_shots")
    page, _ = capture_logs(m)
    tmp = tempfile.mkdtemp(prefix="jsa_preview_")
    effects = []

    class Stash:
        def scenes_without_gallery(self):
            return [("1", os.path.join(tmp, "ready", "ABC-001.mp4"), True),
                    ("2", os.path.join(tmp, "plain", "DEF-002.mp4"), True),
                    ("3", os.path.join(tmp, "plain", "GHI-003.mp4"), False)]

    os.makedirs(os.path.join(tmp, "ready", "extrafanart"))
    os.makedirs(os.path.join(tmp, "plain"))
    try:
        obj = m.JavShotsAuto(Stash())
        obj.load_state = lambda: None
        # DEF-002 走 failed 分支：key 由 norm_path(dir)+basename 拼成，这里按文件名打桩
        obj.entry = lambda key: ({"status": "failed", "tries": 1} if "def-002" in key else {})
        obj.enqueue = lambda *a, **k: effects.append(("enqueue", a))
        m.JavShotsAuto.download_all = lambda self, *a, **k: effects.append(("download", a))
        r = obj.run_task_batch_preview()
        print("      preview:", json.dumps(r, ensure_ascii=False))
        show("page", page)
        ok = (not effects and r["scenes"] == 3 and r["eligible"] == 2 and r["folder_ready"] == 1
              and r["would_download"] == 1 and r.get("skipped", {}).get("failed") == 1)
        return ok, "" if ok else "JavShotsAuto 预检有副作用或计数不对：effects=%r r=%r" % (effects, r)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description="纯后台插件预检任务离线守卫")
    ap.add_argument("--plugin", help="只跑某个插件（见 --list）")
    ap.add_argument("--list", action="store_true", help="列出可用用例")
    args = ap.parse_args()
    if args.list:
        for name in CASES:
            print(name)
        return 0
    names = [args.plugin] if args.plugin else list(CASES)
    bad = []
    for name in names:
        fn = CASES.get(name)
        if not fn:
            print("[SKIP] %s 没有对应用例" % name)
            bad.append(name)
            continue
        print("[RUN ] %s" % name)
        try:
            ok, why = fn()
        except Exception as e:  # 用例自身炸了也算失败，别静默
            ok, why = False, "%s: %s" % (type(e).__name__, e)
        print("[%s] %s%s" % ("PASS" if ok else "FAIL", name, "" if ok else "  <- " + why))
        if not ok:
            bad.append(name)
    print("\n%d/%d PASS" % (len(names) - len(bad), len(names)))
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
