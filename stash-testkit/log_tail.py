# -*- coding: utf-8 -*-
"""log_tail.py —— 读 Stash 服务器日志页里的行（GraphQL `logs` 查询，不用登录 UI）。

5 行上手：
    python stash-testkit/log_tail.py --grep JavShotsAuto --limit 10
    python stash-testkit/log_tail.py --grep JavShotsAuto --wait "scene\\(s\\) queued" --timeout 60
    python stash-testkit/log_tail.py --grep "Plugin / " --since 19:30

干什么：用 API Key 查 `{ logs { time level message } }`，按插件名/关键词过滤后按时间正序打印。
`--wait` 会轮询到出现匹配行为止（验证「纯后台插件把结果写进日志页」时用），期间新出现的匹配行逐条打印。

输出格式：`HH:MM:SS  LEVEL  message`（--json 时输出原始条目数组）。
退出码：0 正常；2 --wait 超时；1 连接/查询失败。

注意：
- 日志只在 Stash 内存里（环形缓冲），重启容器即清空；要留档请重定向到文件。
- 行首的 `[Plugin / <插件>]` 前缀由 Stash 自己加，插件正文里不要再重复时间戳和插件名。
- 日志页里能看到插件 stderr 的前提是该插件 yml 有 `errLog: info`；detached 进程看不到，
  它得反过来调 `runPluginOperation(mode=report)`（见 docs/reference/background-plugin-logging-and-preview.md）。
"""
import argparse
import datetime as dt
import json
import re
import sys
import time

sys.path.insert(0, __file__.rsplit("\\", 1)[0] if "\\" in __file__ else __file__.rsplit("/", 1)[0])
from stash_client import Stash  # noqa: E402

QUERY = "{ logs { time level message } }"


def parse_since(text):
    """`19:30` / `19:30:05` 视为今天的本地时间；也接受完整 ISO 前缀"""
    if not text:
        return None
    if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2})?", text):
        today = dt.date.today().isoformat()
        text = "%sT%s" % (today, text if text.count(":") == 2 else text + ":00")
    return text


def rows(s):
    got = s.call(QUERY)["logs"]
    out = []
    for r in got:
        t = (r.get("time") or "")[:19]
        if len(t) == 19 and t[10] == "T":
            t = t.replace("T", " ")
        out.append({"time": t, "level": r.get("level") or "", "message": r.get("message") or ""})
    out.sort(key=lambda r: r["time"])
    return out


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="读 Stash 服务器日志页（GraphQL logs）")
    ap.add_argument("--grep", default="", help="按子串过滤 message（大小写敏感）")
    ap.add_argument("--level", default="", help="只看某个级别（Info / Warning / Error / Debug）")
    ap.add_argument("--since", default="", help="起点：19:30 / 19:30:05 或 ISO 前缀")
    ap.add_argument("--limit", type=int, default=20, help="最多打印多少行（默认 20，0 = 不限）")
    ap.add_argument("--wait", default="", help="正则：轮询到出现匹配行为止，并打印期间的新行")
    ap.add_argument("--timeout", type=int, default=60, help="--wait 的最长等待秒数（默认 60）")
    ap.add_argument("--interval", type=float, default=2.0, help="--wait 轮询间隔秒数")
    ap.add_argument("--json", action="store_true", help="输出原始条目 JSON")
    args = ap.parse_args()

    s = Stash()
    since = parse_since(args.since)
    seen = set()

    def pick(all_rows):
        out = []
        for r in all_rows:
            if args.grep and args.grep not in r["message"]:
                continue
            if args.level and r["level"].lower() != args.level.lower():
                continue
            if since and r["time"].replace(" ", "T") < since:
                continue
            key = (r["time"], r["message"])
            if key in seen:
                continue
            seen.add(key)
            out.append(r)
        return out

    def dump(items, tail=None):
        if args.json:
            print(json.dumps(items, ensure_ascii=False, indent=2))
            return
        items = items[-tail:] if tail else items
        for r in items:
            print("%s  %-7s %s" % (r["time"][11:], r["level"], r["message"]))

    baseline = rows(s)
    if not args.wait:
        dump(pick(baseline), tail=args.limit or None)
        return 0

    pick(baseline)  # 先登记历史行，--wait 时只打新出现的
    rx = re.compile(args.wait)
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        fresh = pick(rows(s))
        if fresh:
            dump(fresh)
            if any(rx.search(r["message"]) for r in fresh):
                return 0
        time.sleep(args.interval)
    print("TIMEOUT: %ds 内没有等到 /%s/" % (args.timeout, args.wait), file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("ERROR: %r" % (e,), file=sys.stderr)
        sys.exit(1)
