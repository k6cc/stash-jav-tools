"""增量模式 · §1 分块与 catalog 的实测脚本（不需要大型库，用合成数据）。

覆盖：
  1. sync_put full  → 按 ISO 周分块 + 预告单独成块 + catalog 落盘
  2. sync_put incr  → 同数据重放，全部 skipped（hash 不变就不重写）
  3. sync_put incr  → 只多一条，只有那一个块 written
  4. chunk_get      → 不带 keys 返回 catalog，带 keys 返回块内容
  5. 块内容         → details 完整、演员用 id+字典、标签用下标

用法：python stash-testkit/tests/stashDiscover/scripts/test_sync_chunks.py [--host 127.0.0.1:9999]
"""

import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = os.path.join(HERE, "..", "..", "..", "config.json")
PLUGIN_ID = "stashDiscover"
HOST_TAG = "test.local:9999"

fails = []


def api(host, key, query, variables=None):
    payload = {"query": query}
    if variables is not None:
        payload["variables"] = variables
    req = urllib.request.Request(
        "http://%s/graphql" % host,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if body.get("errors"):
        raise RuntimeError(body["errors"])
    return body.get("data") or {}


def run_op(host, key, args):
    q = ("mutation($a:Map!){runPluginOperation(plugin_id:\"%s\",args:$a)}" % PLUGIN_ID)
    out = api(host, key, q, {"a": args})["runPluginOperation"]
    return json.loads(out) if isinstance(out, str) else out


def scene(sid, date, who, tags, details=None):
    return {
        "id": sid,
        "title": "Scene %s" % sid,
        "code": "CODE-%s" % sid,
        "details": details if details is not None else ("细节" * 600 + "…尾巴"),
        "release_date": date,
        "production_date": date,
        "duration": 7200,
        "director": "Dir X",
        "urls": [{"url": "https://example.com/%s" % sid, "site": {"name": "Example"}}],
        "studio": {"id": "st1", "name": "Studio One"},
        "performers": [{"as": None, "performer": {"id": p, "name": "P%s" % p, "gender": "FEMALE"}}
                       for p in who],
        "tags": [{"id": "t%s" % t, "name": "T%s" % t} for t in tags],
        "images": [{"url": "https://img/%s-%d.jpg" % (sid, i)} for i in range(5)],
    }


def check(name, cond, detail=""):
    print(("  PASS  " if cond else "  FAIL  ") + name + (("  → " + detail) if detail and not cond else ""))
    if not cond:
        fails.append(name)


def main():
    host = "127.0.0.1:9999"
    if "--host" in sys.argv:
        host = sys.argv[sys.argv.index("--host") + 1]
    key = json.load(open(CFG, encoding="utf-8"))["api_key"]

    week = "2026-W50"
    older = "2026-W47"
    base = [
        scene("101", "2026-12-10", ["p1", "p2"], ["t1", "t2"]),
        scene("102", "2026-12-09", ["p2"], ["t2"]),
        scene("201", "2026-11-19", ["p3"], ["t1"]),
        scene("901", "2026-12-24", ["p4"], ["t3"]),  # 未来日期 → 预告块
    ]

    print("[1] full")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full", "scenes": base})
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("三个块：" + ",".join(keys), keys == sorted([week, older, "preview"]), str(keys))
    check("full 全部写出", sorted(r.get("written") or []) == keys, str(r.get("written")))
    rows = {c["key"]: c["rows"] for c in r.get("chunks") or []}
    check("行数 2/1/1", rows.get(week) == 2 and rows.get(older) == 1 and rows.get("preview") == 1, str(rows))
    check("没有超 2MB 的块", not (r.get("oversized") or []), str(r.get("oversized")))
    rev1 = r.get("rev")

    print("[2] incr 同数据重放")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "incr", "scenes": base})
    check("写入 0 个", not (r.get("written") or []), str(r.get("written")))
    check("跳过 3 个", len(r.get("skipped") or []) == 3, str(r.get("skipped")))
    check("rev 递增", r.get("rev") == rev1 + 1, "%s → %s" % (rev1, r.get("rev")))

    print("[3] incr 多一条")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "incr",
                           "scenes": [scene("103", "2026-12-11", ["p1"], ["t2"])]})
    check("只写本周块", (r.get("written") or []) == [week], str(r.get("written")))
    rows = {c["key"]: c["rows"] for c in r.get("chunks") or []}
    check("本周块变 3 行", rows.get(week) == 3, str(rows))

    print("[4] chunk_get catalog")
    r = run_op(host, key, {"mode": "chunk_get", "host": HOST_TAG})
    cat = r.get("catalog") or {}
    keys = sorted(c["key"] for c in cat.get("chunks") or [])
    check("catalog 三个块", keys == sorted([week, older, "preview"]), str(keys))
    check("catalog 有 host/rev", cat.get("host") == HOST_TAG and cat.get("rev"), str(cat.get("rev")))

    print("[5] chunk_get 取块")
    r = run_op(host, key, {"mode": "chunk_get", "host": HOST_TAG, "keys": [week, "preview"]})
    chunks = r.get("chunks") or {}
    check("取到两块", sorted(chunks) == sorted([week, "preview"]), str(sorted(chunks)))
    wk = chunks.get(week) or {}
    ids = [s["id"] for s in wk.get("scenes") or []]
    check("按日期倒序 103,101,102", ids == ["103", "101", "102"], str(ids))
    one = (wk.get("scenes") or [{}])[0]
    check("details 完整（>1000 字）", len(one.get("details") or "") > 1000, str(len(one.get("details") or "")))
    check("演员是 id 列表", one.get("performers") == ["p1"], str(one.get("performers")))
    check("演员字典有名字", (wk.get("perfIndex") or {}).get("p1", {}).get("n") == "Pp1", str(wk.get("perfIndex")))
    check("标签是下标", all(isinstance(t, int) for t in (one.get("tags") or [])), str(one.get("tags")))
    check("图片只留 3 张", len(one.get("images") or []) == 3, str(len(one.get("images") or [])))
    check("missing 为空", not (r.get("missing") or []), str(r.get("missing")))

    print("[6] 不存的块要报 missing")
    r = run_op(host, key, {"mode": "chunk_get", "host": HOST_TAG, "keys": ["1999-W01"]})
    check("missing 命中", (r.get("missing") or []) == ["1999-W01"], str(r.get("missing")))

    print("[7] full 是替换：没出现的块下线")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full",
                           "scenes": [scene("301", "2026-12-11", ["p5"], ["t9"])]})
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("只剩本周块", keys == [week], str(keys))
    check("dropped 含旧块", sorted(r.get("dropped") or []) == sorted([older, "preview"]), str(r.get("dropped")))
    r = run_op(host, key, {"mode": "chunk_get", "host": HOST_TAG, "keys": [older]})
    check("旧块文件已删", (r.get("missing") or []) == [older], str(r.get("missing")))

    print("[8] 窗口 + 余量外的块被清掉")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full", "windowDays": 1,
                           "scenes": [scene("401", "2026-10-01", ["p6"], ["t8"]),
                                      scene("402", "2026-12-11", ["p6"], ["t8"])]})
    check("W40 被 prune", "2026-W40" in (r.get("pruned") or []), str(r.get("pruned")))
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("catalog 只剩本周", keys == [week], str(keys))

    # ── 超 2MB 自动切分（§14）──────────────────────────────────────────────
    def bulk(prefix, day, n, details_pad=400):
        return [scene("%s%04d" % (prefix, i), day, ["p1"], ["t1"],
                      details="明细" * details_pad) for i in range(n)]

    print("[9] 整周超 2MB → 按天切")
    big = bulk("91", "2026-12-09", 480) + bulk("92", "2026-12-10", 480)
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full", "scenes": big})
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("切成两天分片", keys == [week + "#1209", week + "#1210"], str(keys))
    check("没有 oversized", not (r.get("oversized") or []), str(r.get("oversized")))
    rows = {c["key"]: c["rows"] for c in r.get("chunks") or []}
    check("每天 480 行", rows.get(week + "#1209") == 480 and rows.get(week + "#1210") == 480, str(rows))
    check("只有周块消失", week not in keys, str(keys))

    print("[10] incr 往已拆分的周里加一条")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "incr",
                           "scenes": [scene("9301", "2026-12-10", ["p2"], ["t2"], details="新来的一条")]})
    check("只写当天那一片", (r.get("written") or []) == [week + "#1210"], str(r.get("written")))
    check("另一天保持不动", (week + "#1209") in (r.get("skipped") or []), str(r.get("skipped")))
    rows = {c["key"]: c["rows"] for c in r.get("chunks") or []}
    check("当天变 481 行、另一天仍 480",
          rows.get(week + "#1210") == 481 and rows.get(week + "#1209") == 480, str(rows))
    check("没有多出分片", len(r.get("written") or []) == 1, str(r.get("written")))

    print("[11] 数据缩回整周 → 分片收回")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full",
                           "scenes": [scene("9401", "2026-12-09", ["p1"], ["t1"]),
                                      scene("9402", "2026-12-10", ["p1"], ["t1"])]})
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("又只剩整周块", keys == [week], str(keys))
    check("旧分片全下线",
          sorted(r.get("dropped") or []) == [week + "#1209", week + "#1210"], str(r.get("dropped")))
    r = run_op(host, key, {"mode": "chunk_get", "host": HOST_TAG, "keys": [week + "#1209"]})
    check("分片文件已删", (r.get("missing") or []) == [week + "#1209"], str(r.get("missing")))

    print("[12] 单天仍超 2MB → 固定 4 桶")
    big2 = bulk("81", "2026-12-10", 900)
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full", "scenes": big2})
    keys = sorted(c["key"] for c in r.get("chunks") or [])
    check("切成 4 个桶", len(keys) == 4 and all(k.startswith(week + "#1210-") for k in keys), str(keys))
    rows = {c["key"]: c["rows"] for c in r.get("chunks") or []}
    check("桶行数合计 900", sum(rows.values()) == 900, str(rows))
    check("桶号连续 0..3", [k[-1] for k in keys] == ["0", "1", "2", "3"], str(keys))

    print("[13] 分片各按自己的 maxDate 被 prune")
    r = run_op(host, key, {"mode": "sync_put", "host": HOST_TAG, "syncMode": "full",
                           "windowDays": 1, "spillDays": 0, "scenes": big2})
    check("4 个分片全被 prune", len(r.get("pruned") or []) == 4 and not (r.get("chunks") or []),
          str(r.get("pruned")) + " / " + str(r.get("chunks")))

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
