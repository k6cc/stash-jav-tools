"""增量模式 · sync_fetch（py 直连 stash-box）的联网冒烟。

与 test_sync_chunks.py 的分工：那个用合成数据测分块逻辑（离线必跑）；
这个连真源，测网络与源差异，**允许因网络失败**，但结构必须对。

断言：
  1. TPDB 不再被标成 frontend-only（2026-12-12 起 py 走它自家 REST 取数）
  2. 每个源都带 since / batches / rows；成功的源要在 chunk_get 里看到 catalog
  3. 紧接着再跑一次增量：不该再有整块重写（内容没变 → written 为空）

用法：python stash-testkit/tests/stashDiscover/scripts/test_sync_fetch.py [--days 7]
"""

import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = os.path.join(HERE, "..", "..", "..", "config.json")
PLUGIN_ID = "stashDiscover"

fails = []


def run_op(host, key, args):
    q = ("mutation($a:Map!){runPluginOperation(plugin_id:\"%s\",args:$a)}" % PLUGIN_ID)
    req = urllib.request.Request(
        "http://%s/graphql" % host,
        data=json.dumps({"query": q, "variables": {"a": args}}).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=900) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if body.get("errors"):
        raise RuntimeError(body["errors"])
    raw = body["data"]["runPluginOperation"]
    return json.loads(raw) if isinstance(raw, str) else raw


def check(name, cond, detail=""):
    print(("  PASS  " if cond else "  FAIL  ") + name + (("  → " + str(detail)) if detail and not cond else ""))
    if not cond:
        fails.append(name)


def main():
    cfg = json.load(open(CFG, encoding="utf-8"))
    host = cfg.get("server", "127.0.0.1:9999")
    key = cfg["api_key"]
    days = 7
    if "--days" in sys.argv:
        days = int(sys.argv[sys.argv.index("--days") + 1])

    print("[1] 第一次取数")
    r = run_op(host, key, {"mode": "sync_fetch", "windowDays": days})
    skipped = {s.get("host"): s.get("reason") for s in r.get("skipped") or []}
    check("TPDB 不再 frontend-only", skipped.get("theporndb.net") != "frontend-only", skipped)
    sources = r.get("sources") or []
    check("至少一个源有结果", bool(sources), r)
    oks = []
    for s in sources:
        check("%s 带 since/batches" % s.get("host"),
              bool(s.get("since")) and isinstance(s.get("batches"), int), s)
        if s.get("ok"):
            oks.append(s)
            if s.get("host") == "theporndb.net":
                check("TPDB 走 REST（via=rest）", s.get("via") == "rest", s)
        else:
            print("        （%s 本轮失败：%s —— 网络抖动，允许）" % (s.get("host"), s.get("error")))
    check("至少一个源成功", bool(oks), [s.get("host") for s in sources])

    print("[2] 成功的源能读到 catalog")
    for s in oks:
        c = run_op(host, key, {"mode": "chunk_get", "host": s["host"]}).get("catalog") or {}
        keys = [x.get("key") for x in c.get("chunks") or []]
        check("%s catalog 非空" % s["host"], bool(keys), c)
        check("%s 不含窗口外的块" % s["host"],
              all(k == "preview" or len(str(k)) == 8 for k in keys), keys)

    print("[3] 紧接着再跑增量：内容没变就不写")
    r2 = run_op(host, key, {"mode": "sync_fetch", "windowDays": days})
    for s in r2.get("sources") or []:
        if s.get("ok"):
            check("%s 第二轮 written 为空" % s.get("host"), not (s.get("written") or []), s.get("written"))

    print()
    if fails:
        print("FAILED: %d" % len(fails))
        for f in fails:
            print("  - " + f)
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
