#!/usr/bin/env python
"""下载器状态映射兼容验证：qB 4.x / qB 5.x / aria2（Motrix 桌面版）/ Motrix Server。

为什么要有这个脚本：前端只认一套状态词（`DL_STATE` 里的
queuedDL / metaDL / checkingDL / stalledDL / error / missingFiles…），
四个后端各说各话。真实装四套下载器不现实，所以这里在本地起三个**假端点**，
让插件里真实的 `QB` / `Aria2` / `MotrixWeb` 类连上来，断言：

1. `info()` 归一化后的 state 全部落在前端 `DL_STATE` 的键里（否则徽章是空的）；
2. `force_start()` 打到各自该打的那条命令（qB 是先 setForceStart 再 start）。

跑法：
    python dl_compat.py                # 默认找同仓库的 ../SceneBackfill
    python dl_compat.py --plugin <dir> # 指定插件目录

只读、只在本机起临时端口，不碰实例数据。
"""

import argparse
import importlib.util
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    print(("  PASS " if ok else "  FAIL ") + name + ("  " + detail if detail else ""))


def load_plugin(plugin_dir):
    path = os.path.join(plugin_dir, "SceneBackfill.py")
    spec = importlib.util.spec_from_file_location("sf_compat", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def front_state_keys(plugin_dir):
    """徽章认得的状态 = 前端 DL_STATE 键 ∪ SMETA 键 ∪ 暂停两态。

    DL_STATE 只收「下载中」这一族的细分态；暂停有自己的 pill（pausedPill），
    下载中/已入库走 SMETA，所以三者合起来才是「不会渲染成空白」的全集。
    """
    js = open(os.path.join(plugin_dir, "scenebackfill.js"), encoding="utf-8").read()

    def keys_of(var):
        block = re.search(r"var %s = \{(.*?)\n  \};" % var, js, re.S)
        return set(re.findall(r"^\s*([A-Za-z0-9_]+):", block.group(1), re.M)) if block else set()

    return keys_of("DL_STATE") | keys_of("SMETA") | {
        "pausedDL", "stoppedDL",     # pausedPill()
        # 这两个不配徽章：进度 0~1 的 downloading 由 progStateOf() 归到「下载中」，
        # 进度满的 uploading 直接按 ready 显示「已下载」，都属于「认得且不会空白」
        "downloading", "uploading",
    }


class Server:
    """一个线程里的假端点，`routes` 是 {path: fn(handler, query) -> (code, obj)}。"""

    def __init__(self, routes, post_routes=None):
        self.routes = routes
        self.post_routes = post_routes or {}
        self.calls = []          # [(kind, name, payload)]
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _norm(self, path):
                """插件写的是 f"/rpc/{kind}/{name}"，name 本身带 "query:" 前缀，
                所以真实请求是 /rpc/query/query:getSettings。Server 对这种重复前缀
                是容忍的（服务器按最后一段的方法名派发），这里照样容忍。
                """
                head, _, tail = path.rpartition("/")
                if ":" in tail:
                    tail = tail.split(":", 1)[1]
                    return head + "/" + tail
                return path

            def _reply(self, code, obj, headers=None):
                body = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                u = urlparse(self.path)
                fn = outer.routes.get(self._norm(u.path))
                if not fn:
                    return self._reply(404, {"error": "no route " + u.path})
                code, obj, headers = fn(parse_qs(u.query))
                outer.calls.append(("GET", u.path, ""))
                self._reply(code, obj, headers)

            def do_POST(self):
                u = urlparse(self.path)
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n).decode("utf-8", "replace") if n else ""
                outer.calls.append(("POST", u.path, raw))
                path = self._norm(u.path)
                fn = outer.post_routes.get(path) or outer.routes.get(path)
                if not fn:
                    return self._reply(404, {"error": "no route " + u.path})
                code, obj, headers = fn(parse_qs(raw), raw)
                self._reply(code, obj, headers)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = "http://127.0.0.1:%d" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def stop(self):
        self.httpd.shutdown()

    def called(self, path_part):
        return [c for c in self.calls if path_part in c[1]]


# ─── 假 qBittorrent Web API v2 ───────────────────────────────────────────
QB_ROWS = []
QB_FILES = {}


def qb_server(version, rows, files):
    def info(q):
        want = (q.get("hashes") or [""])[0].split("|")
        out = [r for r in rows if not want or want == [""] or r["hash"] in want]
        return 200, out, {}

    def files_of(q):
        return 200, files.get((q.get("hash") or [""])[0], []), {}

    def ok(_q=None, _raw=""):
        return 200, "", {}

    def login(_q, _raw):
        return 200, b"Ok.", {"Set-Cookie": "SID=compat; path=/"}

    # 版本号必须是纯文本（qB 就是纯文本）；用 JSON 会带上引号，
    # 插件的 _new_api() 正则匹配不到，5.x/4.x 分支会判错。
    return Server(
        {"/api/v2/app/version": lambda q: (200, version.encode(), {}),
         "/api/v2/app/preferences": lambda q: (200, {}, {}),
         "/api/v2/torrents/info": info,
         "/api/v2/torrents/files": files_of,
         "/api/v2/torrents/properties": lambda q: (200, {"save_path": "/downloads"}, {})},
        {"/api/v2/auth/login": login,
         "/api/v2/torrents/start": ok, "/api/v2/torrents/stop": ok,
         "/api/v2/torrents/resume": ok, "/api/v2/torrents/pause": ok,
         "/api/v2/torrents/setForceStart": ok,
         "/api/v2/torrents/delete": ok,
         "/api/v2/torrents/filePrio": ok,
         "/api/v2/torrents/add": lambda q, r: (200, b"Ok.", {})},
    )


# ─── 假 aria2 JSON-RPC（Motrix 桌面版的内核） ───────────────────────────
ARIA_TASKS = {}


def aria_server(tasks):
    def rpc(_q, raw):
        req = json.loads(raw or "{}")
        method = req.get("method") or ""
        params = req.get("params") or []
        if params and isinstance(params[0], str) and params[0].startswith("token:"):
            params = params[1:]
        if method == "aria2.getVersion":
            res = {"version": "1.36.0", "enabledFeatures": ["BitTorrent"]}
        elif method == "aria2.tellStatus":
            gid = params[0] if params else ""
            res = tasks.get(gid) or {}
        elif method in ("aria2.unpause", "aria2.pause", "aria2.forcePause",
                        "aria2.remove", "aria2.removeDownloadResult"):
            res = params[0] if params else ""
            if method == "aria2.unpause":
                tasks[res]["status"] = "active"
            elif method in ("aria2.pause", "aria2.forcePause"):
                tasks[res]["status"] = "paused"
        elif method in ("aria2.tellActive", "aria2.tellWaiting", "aria2.tellStopped"):
            res = list(tasks.values())
        else:
            res = "ok"
        return 200, {"jsonrpc": "2.0", "id": req.get("id"), "result": res}, {}

    return Server({}, {"/jsonrpc": rpc})


# ─── 假 Motrix Server（2.4 的 /rpc/<kind>/<name>） ───────────────────────
def motrix_server(tasks):
    def auth(_q):
        return 200, {"authed": True}, {}

    def settings(_q, _raw):
        return 200, {"app": {"defaultSaveDir": "/downloads"}}, {}

    def list_tasks(_q, _raw):
        return 200, list(tasks.values()), {}

    def task_files(_q, raw):
        args = (json.loads(raw or "{}").get("args") or [""])[0]
        t = tasks.get(args) or {}
        return 200, [{"index": 0, "path": (t.get("saveDir") or "/downloads") + "/a.mkv",
                      "size": 100, "selected": True}], {}

    def mutate(status):
        def fn(_q, raw):
            args = (json.loads(raw or "{}").get("args") or [""])[0]
            if args in tasks:
                tasks[args]["status"] = status
            return 200, {}, {}
        return fn

    return Server({"/rpc/auth/status": auth},
                  {"/rpc/query/getSettings": settings,
                   "/rpc/query/listTasks": list_tasks,
                   "/rpc/query/getTaskFiles": task_files,
                   "/rpc/command/resumeTask": mutate("downloading"),
                   "/rpc/command/pauseTask": mutate("paused"),
                   "/rpc/command/createTask": lambda q, r: (200, {"outcome": "created", "taskId": "t1"}, {}),
                   "/rpc/command/removeTask": lambda q, r: (200, {}, {})})


def cfg_for(base, key="compat"):
    return {"downloaderUrl": base, "downloaderKey": key, "downloaderUsername": "u",
            "downloader": "qbittorrent"}


# ─── 用例 ────────────────────────────────────────────────────────────────
QB_STATES_4 = ["pausedDL", "queuedDL", "metaDL", "checkingDL", "stalledDL",
               "error", "missingFiles", "downloading", "uploading"]
QB_STATES_5 = ["stoppedDL", "queuedDL", "metaDL", "checkingDL", "stalledDL",
               "error", "missingFiles", "downloading", "uploading"]


def run_qb(sf, keys, version, states):
    rows = [{"hash": "h%d" % i, "name": "T%d" % i, "state": s, "progress": 0.5,
             "size": 100, "downloaded": 50, "dlspeed": 1, "eta": 10, "num_complete": 3}
            for i, s in enumerate(states)]
    srv = qb_server(version, rows, {"h0": [{"index": 0, "name": "a.mkv", "size": 100, "priority": 1}]})
    try:
        qb = sf.QB(cfg_for(srv.base))
        ver = qb.login()
        got = [t["state"] for t in qb.info([r["hash"] for r in rows])]
        check("qB %s 状态原样透传" % ver, got == states, str(got[:4]))
        unknown = [s for s in got if s not in keys]
        check("qB %s 状态都被 DL_STATE 认识" % ver, not unknown, "未识别 " + ",".join(unknown))
        # 失败重试：先 setForceStart(true) 再 start（5.x）/ resume（4.x）
        qb.force_start("h0")
        fs = srv.called("/torrents/setForceStart")
        check("qB %s 重试先 setForceStart" % ver, bool(fs) and "value=true" in fs[0][2])
        want = "/torrents/start" if ver.startswith("v5") else "/torrents/resume"
        other = "/torrents/resume" if ver.startswith("v5") else "/torrents/start"
        check("qB %s 重试走 %s" % (ver, want.split("/")[-1]),
              bool(srv.called(want)) and not srv.called(other))
        qb.stop("h0")
        check("qB %s 暂停走 %s" % (ver, "stop" if ver.startswith("v5") else "pause"),
              bool(srv.called("/torrents/" + ("stop" if ver.startswith("v5") else "pause"))))
    finally:
        srv.stop()


def run_aria(sf, keys):
    tasks = {
        "g1": {"gid": "g1", "status": "active", "totalLength": "100", "completedLength": "40",
               "downloadSpeed": "10", "numSeeders": "2", "dir": "/downloads",
               "files": [{"path": "/downloads/a.mkv", "length": "100"}],
               "bittorrent": {"info": {"name": "A"}}},
        "g2": {"gid": "g2", "status": "waiting", "totalLength": "100", "completedLength": "0"},
        "g3": {"gid": "g3", "status": "paused", "totalLength": "100", "completedLength": "0"},
        "g4": {"gid": "g4", "status": "error", "totalLength": "100", "completedLength": "0"},
        "g5": {"gid": "g5", "status": "complete", "totalLength": "100", "completedLength": "100"},
    }
    srv = aria_server(tasks)
    try:
        ar = sf.Aria2(cfg_for(srv.base))
        ver = ar.login()
        rows = {t["hash"]: t for t in ar.info(list(tasks))}
        mapping = {"g1": "downloading", "g2": "queuedDL", "g3": "pausedDL",
                   "g4": "error", "g5": "uploading"}
        got = {g: rows.get(g, {}).get("state") for g in mapping}
        check("%s 状态映射" % ver, got == mapping, json.dumps(got, ensure_ascii=False))
        unknown = [v for v in got.values() if v not in keys]
        check("%s 状态都被 DL_STATE 认识" % ver, not unknown, ",".join(unknown))
        ar.force_start("g4")
        check("aria2 重试走 unpause", bool(srv.called("/jsonrpc")) and
              any("unpause" in c[2] for c in srv.called("/jsonrpc")))
        ar.stop("g1")
        check("aria2 暂停走 pause", any('"aria2.pause"' in c[2] for c in srv.called("/jsonrpc")))
    finally:
        srv.stop()


def run_motrix(sf, keys):
    tasks = {
        "t1": {"id": "t1", "status": "fetching_metadata", "totalBytes": 0, "downloadedBytes": 0},
        "t2": {"id": "t2", "status": "queued", "totalBytes": 100, "downloadedBytes": 0},
        "t3": {"id": "t3", "status": "downloading", "totalBytes": 100, "downloadedBytes": 40},
        "t4": {"id": "t4", "status": "paused", "totalBytes": 100, "downloadedBytes": 10},
        "t5": {"id": "t5", "status": "finalizing", "totalBytes": 100, "downloadedBytes": 100},
        "t6": {"id": "t6", "status": "seeding", "totalBytes": 100, "downloadedBytes": 100},
    }
    srv = motrix_server(tasks)
    try:
        mw = sf.MotrixWeb(cfg_for(srv.base))
        ver = mw.login()
        rows = {t["hash"]: t for t in mw.info(list(tasks))}
        mapping = {"t1": "metaDL", "t2": "queuedDL", "t3": "downloading",
                   "t4": "pausedDL", "t5": "moving", "t6": "uploading"}
        got = {t: rows.get(t, {}).get("state") for t in mapping}
        check("Motrix Server(%s) 状态映射" % ver, got == mapping, json.dumps(got, ensure_ascii=False))
        unknown = [v for v in got.values() if v not in keys]
        check("Motrix Server 状态都被 DL_STATE 认识", not unknown, ",".join(unknown))
        check("Motrix Server 元数据阶段名字去掉 [METADATA]",
              (mw.info(["t1"])[0]["name"] or "") == "", repr(mw.info(["t1"])[0]["name"]))
        mw.force_start("t4")
        check("Motrix Server 重试走 resumeTask", bool(srv.called("resumeTask")))
    finally:
        srv.stop()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", default=os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", "SceneBackfill")))
    args = ap.parse_args()
    plugin_dir = args.plugin
    if not os.path.isfile(os.path.join(plugin_dir, "SceneBackfill.py")):
        print("找不到插件目录：%s" % plugin_dir)
        return 2
    sf = load_plugin(plugin_dir)
    keys = front_state_keys(plugin_dir)
    print("前端 DL_STATE 认识的状态：%s" % ", ".join(sorted(keys)))
    run_qb(sf, keys, "v4.6.2", QB_STATES_4)
    run_qb(sf, keys, "v5.3.0", QB_STATES_5)
    run_aria(sf, keys)
    run_motrix(sf, keys)
    bad = [r for r in RESULTS if not r[1]]
    print("\n%d 项检查，%d 项失败" % (len(RESULTS), len(bad)))
    for name, _, detail in bad:
        print("  FAIL " + name + ("  " + detail if detail else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
