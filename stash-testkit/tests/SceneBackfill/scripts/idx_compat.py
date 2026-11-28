#!/usr/bin/env python
"""索引器「必须带成人分类」的兼容验证：Jackett（torznab）与 Prowlarr。

两件事要证明：
1. 插件发出去的请求里确实带了 `cat=6000`（Jackett）/ `categories=6000`（Prowlarr）；
2. 带了以后还有结果（不是把整批过滤成 0）。

Jackett 走真实实例；Prowlarr 没装就在本地起一个假端点，记录收到的 query 参数。

跑法：
    python idx_compat.py --mode jackett --url http://192.168.3.190:9117 --key xxx --query ABF-397
    python idx_compat.py --mode prowlarr --fake          # 无实例时验请求体
"""

import argparse
import importlib.util
import json
import os
import re
import sys
import threading
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))

# 四种真实形态，Prowlarr 3 全都见过：
#  1) 常规：真磁力 + 自己的下载代理地址
#  2) 纯磁力索引器（Knaben/TorrentDownload）：downloadUrl 空，magnetUrl 却是
#     自己的 HTTP 代理地址，只有顶层 infoHash 是真信息
#  3) 有下载地址但 magnetUrl 是代理地址，没有 infoHash
#  4) 只有磁力、没有下载地址
FAKE_RESULTS = [
    {"title": "ABF-397 1080p x264", "size": 123456789, "seeders": 12, "leechers": 3,
     "indexer": "sukebei", "magnetUrl": "magnet:?xt=urn:btih:" + "a" * 40,
     "downloadUrl": "http://fake/dl/1", "publishDate": "2026-11-01T00:00:00Z"},
    {"title": "BrazzersExxtra 26 11 24 1080p", "size": 2083059138, "seeders": 125,
     "leechers": 25, "indexer": "TorrentDownload",
     "magnetUrl": "http://fake/6/download?apikey=k&link=Zm9v",
     "downloadUrl": "", "infoHash": "b" * 40,
     "publishDate": "2026-11-24T19:04:03Z"},
    {"title": "XXXClub release 2160p", "size": 6633872588, "seeders": 30, "leechers": 4,
     "indexer": "XXXClub", "magnetUrl": "http://fake/9/download?apikey=k&link=YmFy",
     "downloadUrl": "http://fake/9/download?apikey=k&link=YmFy",
     "publishDate": "2026-11-20T00:00:00Z"},
    {"title": "TorrentGalaxyClone magnet only", "size": 2040109465, "seeders": 67,
     "leechers": 8, "indexer": "TorrentGalaxyClone",
     "magnetUrl": "magnet:?xt=urn:btih:" + "C" * 40 + "&dn=x",
     "downloadUrl": "", "publishDate": "2026-11-25T00:00:00Z"},
]


def load_plugin(plugin_dir):
    spec = importlib.util.spec_from_file_location(
        "sf_idx", os.path.join(plugin_dir, "SceneBackfill.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def torznab_count(url, key, query, cat=None, timeout=45):
    full = (f"{url}?apikey={urllib.parse.quote(key)}&t=search"
            + (f"&cat={cat}" if cat else "") + f"&q={urllib.parse.quote(query)}")
    req = urllib.request.Request(full, headers={"User-Agent": "compat/1.0"})
    raw = urllib.request.urlopen(req, timeout=timeout).read()
    root = ET.fromstring(raw)
    return len(root.findall("./channel/item"))


class FakeProwlarr:
    def __init__(self):
        self.seen = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                u = urllib.parse.urlparse(self.path)
                outer.seen.append(urllib.parse.parse_qs(u.query))
                body = json.dumps(FAKE_RESULTS).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = "http://127.0.0.1:%d" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", default=os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", "SceneBackfill")))
    ap.add_argument("--mode", choices=["jackett", "prowlarr"], default="jackett")
    ap.add_argument("--url", default="")
    ap.add_argument("--key", default="")
    ap.add_argument("--query", default="ABF-397")
    ap.add_argument("--fake", action="store_true", help="Prowlarr 用本地假端点")
    args = ap.parse_args()

    sf = load_plugin(args.plugin)
    bad = 0

    if args.mode == "jackett":
        if not args.url:
            print("jackett 需要 --url / --key")
            return 2
        cfg = {"indexer": "jackett", "indexerUrl": args.url, "indexerApiKey": args.key}
        rows = sf.torznab_search(cfg, args.query)
        print("插件 torznab_search：%d 条" % len(rows))
        if not rows:
            bad += 1
            print("  FAIL 带 cat=6000 之后一条都没有")
        else:
            print("  PASS 带 cat=6000 仍有结果")
        base = sf.torznab_url(cfg)
        with_cat = torznab_count(base, args.key, args.query, cat=sf.ADULT_CATEGORY)
        without = torznab_count(base, args.key, args.query, cat=None)
        print("同一 URL：cat=6000 → %d 条，不带 cat → %d 条" % (with_cat, without))
        if with_cat > without:
            print("  FAIL 带分类反而更多，分类参数可能没生效")
            bad += 1
        else:
            print("  PASS 分类参数生效（带 cat 不多于不带 cat）")
        if without and not with_cat:
            print("  WARN 这个关键词被分类整体清空了，确认索引器是否真有 XXX 分类")

    else:
        if args.fake:
            fake = FakeProwlarr()
            url = fake.base
            key = "k"
        else:
            url, key = args.url, args.key
            fake = None
        cfg = {"indexer": "prowlarr", "indexerUrl": url, "indexerApiKey": key}
        rows = sf.prowlarr_search(cfg, args.query)
        print("插件 prowlarr_search：%d 条" % len(rows))
        if not rows:
            bad += 1
            print("  FAIL 解析不出结果")
        else:
            print("  PASS 解析出结果")
        if fake:
            qs = fake.seen[-1] if fake.seen else {}
            cats = (qs.get("categories") or [""])[0]
            print("假 Prowlarr 收到：%s" % json.dumps(
                {k: v[0] for k, v in qs.items() if k != "apikey"}, ensure_ascii=False))
            if cats == sf.ADULT_CATEGORY:
                print("  PASS 请求带 categories=%s" % cats)
            else:
                bad += 1
                print("  FAIL 请求里 categories=%r" % cats)
            if rows and rows[0].get("infohash") == "a" * 40:
                print("  PASS 磁力 infohash 解析正确")
            else:
                bad += 1
                print("  FAIL infohash 解析：%r" % (rows[0].get("infohash") if rows else None))

            # 形态分类：magnet 字段只准放真磁力链，http 一律进 link
            by_indexer = {r["indexer"]: r for r in rows}
            checks = [
                # 纯磁力索引器：代理地址当 link，infoHash 补 infohash
                ("TorrentDownload",
                 lambda r: r["link"].startswith("http") and r["magnet"] == ""
                 and r["infohash"] == "b" * 40),
                # 有下载地址 + 代理 magnetUrl：link 不变，magnet 不许留 http
                ("XXXClub",
                 lambda r: r["link"] == "http://fake/9/download?apikey=k&link=YmFy"
                 and r["magnet"] == ""),
                # 只有真磁力：magnet 保留，大小写不同的 hash 归一
                ("TorrentGalaxyClone",
                 lambda r: r["magnet"].startswith("magnet:") and r["link"] == ""
                 and r["infohash"] == "c" * 40),
            ]
            for name, ok in checks:
                row = by_indexer.get(name)
                if row and ok(row):
                    print("  PASS 链接分类：%s" % name)
                else:
                    bad += 1
                    print("  FAIL 链接分类：%s → %r" % (name, row))
            for r in rows:
                if r["magnet"] and not r["magnet"].lower().startswith("magnet:"):
                    bad += 1
                    print("  FAIL magnet 字段里混进了非磁力串：%r" % r["magnet"][:60])
                    break

    print("\n%s" % ("全部通过" if not bad else "%d 项失败" % bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
