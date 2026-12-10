# -*- coding: utf-8 -*-
"""验 `meta_query limit=0` 的 rev 只读文件头：与整份一致、跟得上改文件、缺文件/坏文件回退。

为什么需要：这条路径是开页唯一一次服务端请求，靠「`rev` 是 `meta_save` 写的第一个键」
只读 96 字节。它一旦读错，前端会拿错的 rev 去 merge —— 表现是偶发 stale、丢一次操作，
而且不报错。四个场景里缺文件与半截文件最容易漏：半截文件必须回退到整份 `meta_load`，
否则会返回一个可疑的 rev，把「坏文件当空、从空重建」的保护绕过去。

跑法：
  python probe_meta_peek_rev.py                # 全跑（会临时改写 meta-ignore.json，结束还原）
  python probe_meta_peek_rev.py --plugin-data E:/stashAPP/plugin-data/stashDiscover

判据：全绿 = 8 项通过。半截文件那项失败时先看插件里的 `meta_peek_rev` 有没有校验文件尾 `}`。
前置：服务端得有 meta-ignore.json 才测得出一致性（没有的话前两项会退化成「都是 0」，仍算通过）。
"""
import argparse
import io
import json
import os
import re
import shutil
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
from stash_client import load_config  # noqa: E402
from bench_meta_query import args_lit  # noqa: E402


class Ops:
    def __init__(self, cfg):
        self.url = cfg["api_url"]
        self.key = cfg["api_key"]

    def op(self, args):
        import urllib.request
        q = 'mutation { runPluginOperation(plugin_id:"stashDiscover", args:%s) }' % args_lit(args)
        req = urllib.request.Request(self.url, data=json.dumps({"query": q}).encode("utf-8"),
                                     headers={"Content-Type": "application/json",
                                              "ApiKey": self.key,
                                              "Authorization": "Bearer " + self.key})
        with urllib.request.urlopen(req, timeout=180) as r:
            raw = r.read().decode("utf-8", "replace")
        try:
            return json.loads(raw)["data"]["runPluginOperation"]
        except Exception:
            return {"_raw": raw[:300]}

    def peek(self):
        return self.op({"mode": "meta_query", "name": "ignore", "kind": "scenes", "limit": 0})

    def full(self):
        return self.op({"mode": "meta_query", "name": "ignore", "kind": "scenes", "limit": 1})


def check(label, got, want, fails):
    ok = got == want
    print("%s %-40s got=%r want=%r" % ("OK  " if ok else "FAIL", label, got, want))
    return fails + (0 if ok else 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin-data", default="")
    args = ap.parse_args()

    cfg = load_config()
    pdata = args.plugin_data or os.path.join(
        os.path.dirname(os.path.abspath(cfg.get("db_path") or "")), "plugin-data", "stashDiscover")
    target = os.path.join(pdata, "meta-ignore.json")
    if not os.path.isdir(pdata):
        print("插件数据目录不存在：%s" % pdata)
        return 2
    backup = target + ".peekprobe-bak"
    had_file = os.path.exists(target)
    if had_file:
        shutil.copyfile(target, backup)

    ops = Ops(cfg)
    fails = 0
    try:
        p0, f0 = ops.peek(), ops.full()
        print("起始 peek: rev=%s peek=%s；整份: rev=%s" % (p0.get("rev"), p0.get("peek"), f0.get("rev")))
        fails = check("peek 与整份 rev 一致", p0.get("rev"), f0.get("rev"), fails)
        fails = check("有 peek 标记", p0.get("peek"), True, fails)

        raw = io.open(target, encoding="utf-8").read()
        m = re.search(r'^\{"rev":(\d+),', raw)
        if not m:
            print("文件头不是 {\"rev\":N, 形式，跳过「改 rev」两项")
        else:
            old = int(m.group(1))
            io.open(target, "w", encoding="utf-8").write(re.sub(r'^\{"rev":\d+,', '{"rev":901,', raw))
            p1, f1 = ops.peek(), ops.full()
            fails = check("改文件 rev→901 后 peek 跟到", p1.get("rev"), 901, fails)
            fails = check("改文件 rev→901 后整份一致", f1.get("rev"), 901, fails)
            io.open(target, "w", encoding="utf-8").write(re.sub(r'^\{"rev":\d+,', '{"rev":%d,' % old, raw))

        # 缺文件：回退整份 load → rev 0，且不该有 peek 标记
        os.remove(target)
        p2 = ops.peek()
        fails = check("缺文件 rev 0", p2.get("rev"), 0, fails)
        fails = check("缺文件走回退（无 peek 标记）", "peek" in p2, False, fails)
        if had_file:
            shutil.copyfile(backup, target)

        # 半截文件：头部完整、后面截断 → 必须回退并留 .bad
        io.open(target, "w", encoding="utf-8").write('{"rev": 500, "data": {"scenes": {"a": {"tit')
        p3 = ops.peek()
        fails = check("半截文件 rev 0", p3.get("rev"), 0, fails)
        bads = [n for n in os.listdir(pdata) if n.startswith("meta-ignore.json.bad-")]
        fails = check("半截文件留 .bad 现场", len(bads) >= 1, True, fails)
        for n in bads:
            os.remove(os.path.join(pdata, n))
    finally:
        if had_file:
            shutil.copyfile(backup, target)
            os.remove(backup)
        elif os.path.exists(target):
            os.remove(target)

    print("\n结果：%s" % ("全部通过" if not fails else "%d 项失败" % fails))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
