#!/usr/bin/env python3
"""清空 / 还原服务端已读标记（meta-read.json），造「未读」测试态。

服务端是唯一真相：只清服务端、浏览器镜像会在下次加载时被服务端覆盖；但如果本机
镜像有值且服务端为空，`readBootstrap` 存在「空服务端 + 本地种子」回传分支，所以
标准顺序是：

  1) python page_eval.py tests/stashDiscover/scripts/clear_read_mirror.js \
       --path "/plugins/stashDiscover?view=follow" --settle 12
  2) python tests/stashDiscover/scripts/reset_read_marks.py
  3) 重载关注页（page_eval 即可），未读应恢复

用法：
  python reset_read_marks.py                 # 备份并把 marks 清成 {}
  python reset_read_marks.py --dry-run       # 只看当前 rev / 条数
  python reset_read_marks.py --restore meta-read.bak-20261202-101500.json

脚本直接改 plugin-data 下的 JSON（与插件同格式：{rev, updatedAt, data:{marks:{}}}），
rev 会 +1，避免客户端拿着旧 rev 覆盖。Stash 每次请求都重新读文件，不用重启。
"""
import argparse
import json
import os
import shutil
import sys
import time

DEFAULT = r"E:\stashAPP\plugin-data\stashDiscover\meta-read.json"


def load(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save(path, doc):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False)
    os.replace(tmp, path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", default=DEFAULT, help="meta-read.json 路径")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--restore", metavar="BACKUP", help="把备份文件写回去")
    a = ap.parse_args()

    if not os.path.exists(a.file):
        sys.exit("找不到 %s" % a.file)

    if a.restore:
        src = a.restore if os.path.isabs(a.restore) else os.path.join(os.path.dirname(a.file), a.restore)
        if not os.path.exists(src):
            sys.exit("找不到备份 %s" % src)
        doc = load(src)
        save(a.file, doc)
        print("restored from %s  rev=%s marks=%d" % (os.path.basename(src), doc.get("rev"), len((doc.get("data") or {}).get("marks") or {})))
        return

    doc = load(a.file)
    marks = (doc.get("data") or {}).get("marks") or {}
    print("current rev=%s marks=%d" % (doc.get("rev"), len(marks)))
    if a.dry_run:
        return

    stamp = time.strftime("%Y%m%d-%H%M%S")
    bak = os.path.join(os.path.dirname(a.file), "meta-read.bak-%s.json" % stamp)
    shutil.copy2(a.file, bak)
    doc["rev"] = int(doc.get("rev") or 0) + 1
    doc["updatedAt"] = int(time.time() * 1000)
    doc["data"] = {"marks": {}}
    save(a.file, doc)
    print("cleared rev=%s  backup=%s" % (doc["rev"], os.path.basename(bak)))
    print("浏览器镜像若还在，先跑 clear_read_mirror.js 再重载页面")


if __name__ == "__main__":
    main()
