"""一次性探针：验证 meta_merge 能否从零创建 meta-ignore.json（探针键随后删掉）。

用途：排查「管理页计数 1、列表 0」——本地有忽略记录、服务端却没有文件。
"""

import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = os.path.join(HERE, "..", "..", "..", "config.json")
PLUGIN_ID = "stashDiscover"
META = r"E:\stashAPP\plugin-data\stashDiscover\meta-ignore.json"


def op(host, key, args):
    q = ("mutation($a:Map!){runPluginOperation(plugin_id:\"%s\",args:$a)}" % PLUGIN_ID)
    req = urllib.request.Request(
        "http://%s/graphql" % host,
        data=json.dumps({"query": q, "variables": {"a": args}}).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if body.get("errors"):
        raise RuntimeError(body["errors"])
    raw = body["data"]["runPluginOperation"]
    return json.loads(raw) if isinstance(raw, str) else raw


def main():
    cfg = json.load(open(CFG, encoding="utf-8"))
    host, key = cfg.get("server", "127.0.0.1:9999"), cfg["api_key"]
    k = "probe.example:PROBE1"

    print("1) 加一条探针")
    r = op(host, key, {"mode": "meta_merge", "name": "ignore", "rev": 0,
                       "add": {"scenes": {k: {"at": 1, "title": "probe"}}, "performers": {}}})
    print("   ->", r)
    print("   文件存在:", os.path.exists(META), os.path.getsize(META) if os.path.exists(META) else "")

    print("2) 查这一条")
    r = op(host, key, {"mode": "meta_query", "name": "ignore", "kind": "scenes",
                       "offset": 0, "limit": 5})
    print("   total:", r.get("total"), "rows:", len(r.get("rows") or []))

    print("3) 删探针")
    r = op(host, key, {"mode": "meta_merge", "name": "ignore", "rev": r.get("rev", 0),
                       "del": ["scenes:" + k]})
    print("   ->", r)
    r = op(host, key, {"mode": "meta_query", "name": "ignore", "kind": "scenes",
                       "offset": 0, "limit": 5})
    print("   total after:", r.get("total"))

    print("4) 本机 localStorage 之外还剩什么：直接看文件")
    if os.path.exists(META):
        d = json.load(open(META, encoding="utf-8"))
        data = d.get("data") or {}
        print("   rev", d.get("rev"), "scenes", len(data.get("scenes") or {}),
              "performers", len(data.get("performers") or {}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
