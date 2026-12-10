# -*- coding: utf-8 -*-
"""量 `meta_query` 各路径的服务端耗时：直连 GraphQL 调 runPluginOperation，不经浏览器。

为什么直连：CDP 里量出来带浏览器与页面态抖动（同一份数据的对照项 `meta_get prefs`
两次能差 152 ms），而这里要判断的是「几十毫秒的解析成本」，必须有个稳定的对照。
每组的对照就是 `meta_get prefs` —— 它同样起一次插件进程，所以「某路径减去对照」
剩下的才是这条路径自己的成本。

跑法：
  python bench_meta_query.py                     # ignore 的四条路径 + 对照，各 5 次取中位数
  python bench_meta_query.py --repeat 9          # 机器忙时多跑几次
  python bench_meta_query.py --search aika       # 顺带量一次搜索分块
  python bench_meta_query.py --fill 10000        # 先造 1 万 + 1 万再看真实形态（覆盖 meta-ignore.json）

判据：`limit=0` 应≈对照（只读文件头）；`limit=96` / `idsOnly` 比对照高出的部分 = 整份解析 + 过滤。
`--fill` 写的是真实结构（含 title/cover/p 等字段），不是空壳，否则体积对不上。

只读库；`--fill` 会覆盖 plugin-data 下的 meta-ignore.json（先备份同目录，用 --restore 还原）。
"""
import argparse
import io
import json
import os
import random
import re
import sys
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
from stash_client import load_config  # noqa: E402


def plugin_data_dir(cfg):
    """从 db_path 推 <Stash 配置目录>/plugin-data/stashDiscover。"""
    db = cfg.get("db_path") or ""
    return os.path.join(os.path.dirname(os.path.abspath(db)), "plugin-data", "stashDiscover")


def args_lit(d):
    """GraphQL 对象字面量：键必须是裸 Name，值里的字符串才加引号。

    直接 json.dumps 整个对象会得到带引号的键，服务端回 422 GRAPHQL_PARSE_FAILED。
    """
    parts = []
    for k, v in d.items():
        if isinstance(v, bool):
            parts.append("%s:%s" % (k, "true" if v else "false"))
        elif isinstance(v, (int, float)):
            parts.append("%s:%s" % (k, v))
        else:
            parts.append("%s:%s" % (k, json.dumps(str(v))))
    return "{" + ",".join(parts) + "}"


class Bench:
    def __init__(self, cfg):
        self.url = cfg["api_url"]
        self.key = cfg["api_key"]

    def op(self, args, timeout=180):
        q = 'mutation { runPluginOperation(plugin_id:"stashDiscover", args:%s) }' % args_lit(args)
        req = urllib.request.Request(self.url, data=json.dumps({"query": q}).encode("utf-8"),
                                     headers={"Content-Type": "application/json",
                                              "ApiKey": self.key,
                                              "Authorization": "Bearer " + self.key})
        t = time.perf_counter()
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
        return json.loads(raw.decode("utf-8", "replace"))["data"]["runPluginOperation"], (time.perf_counter() - t) * 1000

    def measure(self, label, args, repeat):
        times, last = [], None
        for _ in range(repeat):
            out, ms = self.op(args)
            times.append(ms)
            last = out
        times.sort()
        med = times[len(times) // 2]
        if isinstance(last, dict):
            brief = "rev=%s total=%s peek=%s" % (last.get("rev"), last.get("total"), last.get("peek"))
        else:
            brief = str(last)[:120]
        print("  %-26s median %7.1f ms   [%s]   %s" % (
            label, med, " ".join("%.0f" % x for x in times), brief))
        return med


# ── 造数（真实结构，体积与线上一致）─────────────────────────────────────────
EP_SHORT = "https://stashdb.org/graphql"
EP_LONG = "https://stash-lab-abcd1234.trycloudflare.com/graphql"
STUDIOS = ["Madonna", "S1 No.1 Style", "Prestige", "Idea Pocket", "Moodyz", "FALENO"]
FIRST = ["Aika", "Yui", "Mio", "Rina", "Sora", "Hina", "Kana", "Ema", "Nao", "Ria"]
LAST = ["Honda", "Aizawa", "Kiritani", "Matsumoto", "Sakura", "Takahashi", "Yamada", "Nakamura"]


def fill(path, n):
    random.seed(20261210)
    now = int(time.time() * 1000)

    def uuid36():
        return "%08x-%04x-%04x-%04x-%012x" % (
            random.getrandbits(32), random.getrandbits(16), random.getrandbits(16),
            random.getrandbits(16), random.getrandbits(48))

    def pname():
        return "%s %s" % (random.choice(FIRST), random.choice(LAST))

    scenes, performers = {}, {}
    for _ in range(n):
        ep = EP_SHORT if random.random() < 0.7 else EP_LONG
        scenes[ep + ":" + uuid36()] = {
            "at": now - random.randint(0, 90 * 86400) * 1000,
            "title": "%s %s Vol.%d" % (random.choice(FIRST), random.choice(LAST), random.randint(1, 99)),
            "date": "2024-%02d-%02d" % (random.randint(1, 12), random.randint(1, 28)),
            "code": "%s-%03d" % (random.choice(["ABC", "SSIS", "MIDV", "IPX"]), random.randint(1, 999)),
            "cover": "https://file.stashdb.org/images/%s/cover_%s.jpg" % (uuid36()[:8], uuid36()[:16]),
            "studio": random.choice(STUDIOS),
            "p": [pname() for _ in range(random.randint(1, 4))],
        }
    for _ in range(n):
        ep = EP_SHORT if random.random() < 0.7 else EP_LONG
        rec = {"at": now - random.randint(0, 90 * 86400) * 1000,
               "name": pname(),
               "image": "https://file.stashdb.org/images/%s/avatar.jpg" % uuid36()[:12]}
        als = [pname() for _ in range(random.randint(0, 2))]
        if als:
            rec["alias_list"] = als
        if random.random() < 0.8:
            rec["country"] = random.choice(["JP", "US", "KR"])
        if random.random() < 0.9:
            rec["gender"] = "FEMALE"
        performers[ep + ":" + uuid36()] = rec
    doc = {"rev": 500, "updatedAt": now,
           "data": {"scenes": scenes, "performers": performers, "trimmed": 0}}
    if os.path.exists(path):
        os.replace(path, path + ".bench-bak")
        print("  已备份原文件 → %s.bench-bak" % path)
    with io.open(path, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    print("  造数完成：%s，%.2f MB，场景 %d / 演员 %d" % (
        path, os.path.getsize(path) / 1048576.0, len(scenes), len(performers)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repeat", type=int, default=5)
    ap.add_argument("--name", default="ignore")
    ap.add_argument("--search", default="", help="顺带量一次搜索分块（给关键词）")
    ap.add_argument("--fill", type=int, default=0, help="先造 N 条 + N 条再量（覆盖 meta-ignore.json）")
    ap.add_argument("--restore", action="store_true", help="把 .bench-bak 还原回去后退出")
    args = ap.parse_args()

    cfg = load_config()
    pdata = plugin_data_dir(cfg)
    target = os.path.join(pdata, "meta-%s.json" % args.name)

    if args.restore:
        bak = target + ".bench-bak"
        if os.path.exists(bak):
            os.replace(bak, target)
            print("已还原 %s" % target)
        else:
            print("没有备份可还原：%s" % bak)
        return 0

    if args.fill:
        if not os.path.isdir(pdata):
            print("插件数据目录不存在：%s" % pdata)
            return 2
        fill(target, args.fill)

    size = os.path.getsize(target) / 1048576.0 if os.path.exists(target) else 0.0
    print("目标 %s（%.2f MB），每组 %d 次取中位数\n" % (target, size, args.repeat))

    b = Bench(cfg)
    base = {"mode": "meta_query", "name": args.name}
    print("== 开页那次唯一请求 + 对照 ==")
    ref = b.measure("meta_get prefs（对照）", {"mode": "meta_get", "name": "prefs"}, args.repeat)
    rev = b.measure("limit=0（只读 rev）", dict(base, kind="scenes", limit=0), args.repeat)
    print("  → limit=0 减对照 = %.1f ms（≈0 说明只读了文件头，没解析整份）\n" % (rev - ref))

    print("== 其余路径（相对对照的增量 = 整份解析 + 过滤）==")
    for label, extra in (("limit=96 首块", dict(kind="scenes", limit=96)),
                         ("idsOnly 全量 id 集", dict(kind="scenes", limit=0, idsOnly=True)),
                         ("limit=96 演员", dict(kind="performers", limit=96))):
        ms = b.measure(label, dict(base, **extra), max(3, args.repeat // 2))
        print("  → 减对照 = %+.1f ms" % (ms - ref))
    if args.search:
        ms = b.measure("搜索 %s" % args.search, dict(base, kind="scenes", limit=96, q=args.search),
                       max(3, args.repeat // 2))
        print("  → 减对照 = %+.1f ms" % (ms - ref))
    return 0


if __name__ == "__main__":
    sys.exit(main())
