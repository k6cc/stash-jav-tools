"""校验 chunk_get 的返回形状是否符合角标轮询的新假设（2026-12-11）。

假设：
  · chunk_get(host) 无 keys → {catalog:{rev, generatedAt, windowDays, chunks:[{key,hash,rows}]}}
  · generatedAt 是**秒**级时间戳（前端要 ×1000 再比）
  · chunk_get(host, keys) → {chunks:{key:{scenes:[{id, release_date, code, performers:[pid...]}]}}}
  · 块的 scenes 合并起来可以按 performer×scene 数未读

用法：python stash-testkit/probe_sync_chunks_shape.py [host]
"""

import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = os.path.join(HERE, "config.json")
PLUGIN_ID = "stashDiscover"


def call(args):
    cfg = json.load(open(CFG, encoding="utf-8"))
    host = cfg.get("server", "127.0.0.1:9999")
    q = ('mutation($a:Map!){runPluginOperation(plugin_id:"%s",args:$a)}' % PLUGIN_ID)
    req = urllib.request.Request(
        "http://%s/graphql" % host,
        data=json.dumps({"query": q, "variables": {"a": args}}).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": cfg["api_key"]},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=600) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if body.get("errors"):
        raise SystemExit("ERRORS: %s" % json.dumps(body["errors"], ensure_ascii=False))
    raw = body["data"]["runPluginOperation"]
    # Map scalar 有时直接给 dict，有时给 JSON 字符串 —— 两种都收
    if isinstance(raw, dict):
        return raw
    return json.loads(raw) if raw.strip().startswith("{") else raw


def main():
    host = sys.argv[1] if len(sys.argv) > 1 else "javstash.org"
    fails = []

    def ok(cond, msg):
        print(("  ok   " if cond else "  FAIL ") + msg)
        if not cond:
            fails.append(msg)

    cat = call({"mode": "chunk_get", "host": host}).get("catalog") or {}
    print("catalog: rev=%s windowDays=%s chunks=%d" % (
        cat.get("rev"), cat.get("windowDays"), len(cat.get("chunks") or [])))
    ok(isinstance(cat.get("rev"), int), "catalog.rev 是整数")
    ok(isinstance(cat.get("windowDays"), int), "catalog.windowDays 是整数")
    gen = cat.get("generatedAt")
    ok(isinstance(gen, (int, float)) and gen < 1e11, "generatedAt 是秒级时间戳（%r）" % (gen,))
    keys = [c.get("key") for c in (cat.get("chunks") or [])]
    ok(bool(keys), "chunks[].key 非空：%s" % keys)

    got = call({"mode": "chunk_get", "host": host, "keys": keys})
    chunks = got.get("chunks") or {}
    ok(not got.get("missing"), "全部块都能读到（missing=%r）" % (got.get("missing"),))
    ok(set(chunks) == set(keys), "返回的块与请求的一致")

    sc = None
    for k in chunks:
        rows = (chunks[k] or {}).get("scenes") or []
        if rows:
            sc = rows[0]
            break
    ok(sc is not None, "至少一个块有场景")
    if sc:
        ok("id" in sc and "release_date" in sc, "场景有 id / release_date")
        ok(isinstance(sc.get("performers"), list) and
           (not sc["performers"] or isinstance(sc["performers"][0], str)),
           "performers 是 id 字符串数组（%r）" % (sc.get("performers", [])[:2],))
        ok("code" in sc, "场景有 code")

    total = sum(len((chunks[k] or {}).get("scenes") or []) for k in chunks)
    print("rows=%d（catalog 声明 %s）" % (total, sum(c.get("rows") or 0 for c in cat.get("chunks") or [])))

    print("\n%s（%d 条断言失败）" % ("PASS" if not fails else "FAILED", len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
