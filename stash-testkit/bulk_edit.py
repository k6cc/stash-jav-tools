# -*- coding: utf-8 -*-
"""JSON 驱动的精确批量替换：每处断言命中次数，命不中整文件不写。

为什么需要它：改文案 / 改口径一次常涉及十几个位置，PowerShell 命令行与
here-string 里的中文、引号、`$` 会被解析坏，`Edit` 工具偶发
「File has not been read yet」卡住。把「文件 + 旧串 + 新串」写进 JSON，
脚本按「每处恰好命中 N 次」校验后一次落盘；没命中的那一条会带行号报出来，
不会出现「改了一半」。

用法（仓库根目录下）：
  python stash-testkit/bulk_edit.py edits.json --dry-run
  python stash-testkit/bulk_edit.py edits.json
  python stash-testkit/bulk_edit.py edits.json --root E:/Temp/stash-jav-tools

edits.json：
  [
    {"file": "SceneBackfill/SceneBackfill.py", "old": "旧串", "new": "新串"},
    {"file": "SceneBackfill/README.md", "old": "……", "new": "……", "count": 2}
  ]

约定：
  - `count` 默认 1，命中数不等于它即失败，该文件整体不写（不会半改）
  - 写回 UTF-8 无 BOM，保留原换行（CRLF / LF 不互相改写）
  - 同一文件的多条编辑按顺序串行应用，前一条的 `new` 参与后一条匹配
  - 退出码：0 全部成功；1 有失败（`--dry-run` 也按结果给码）
"""
import codecs
import json
import os
import sys
from collections import OrderedDict


def read_text(path):
    raw = open(path, "rb").read()
    return raw.decode("utf-8-sig"), raw.startswith(codecs.BOM_UTF8)


def line_of(text, idx):
    return text.count("\n", 0, idx) + 1


def main(argv):
    argv = argv[1:]
    if not argv:
        print(__doc__)
        return 1
    root = os.getcwd()
    if "--root" in argv:
        i = argv.index("--root")
        root = argv[i + 1]
        del argv[i:i + 2]
    dry = "--dry-run" in argv
    argv = [a for a in argv if a != "--dry-run"]
    if not argv:
        print(__doc__)
        return 1

    edits_path = argv[0]
    edits = json.load(open(edits_path, encoding="utf-8-sig"))
    if not isinstance(edits, list) or not edits:
        print("[x] edits.json 必须是非空数组")
        return 1

    groups = OrderedDict()
    for e in edits:
        groups.setdefault(e.get("file") or "", []).append(e)

    bad = 0
    changed = 0
    for rel, items in groups.items():
        if not rel:
            print("[x] 有一条编辑缺少 file")
            bad += 1
            continue
        path = rel if os.path.isabs(rel) else os.path.join(root, rel)
        if not os.path.isfile(path):
            print(f"[x] 文件不存在：{rel}")
            bad += 1
            continue

        text, had_bom = read_text(path)
        buf = text
        fails = []
        for e in items:
            old, new = e.get("old") or "", e.get("new") or ""
            want = int(e.get("count", 1) or 1)
            if not old:
                fails.append((e, -1, "old 为空"))
                continue
            if old == new:
                fails.append((e, -2, "old 与 new 相同"))
                continue
            n = buf.count(old)
            if n != want:
                fails.append((e, n, f"命中 {n} 次，期望 {want}"))
                continue
            ln = line_of(buf, buf.index(old))
            buf = buf.replace(old, new)
            print(f"  ok   {rel}:{ln}  {old.splitlines()[0][:48]}")

        if fails:
            for e, n, why in fails:
                print(f"  FAIL {rel}  {why}  :: {e.get('old', '').splitlines()[0][:48]}")
            bad += 1
            print(f"[!] 跳过写入（整文件未改）：{rel}")
            continue

        if buf == text:
            print(f"[=] 无变化：{rel}")
            continue
        changed += 1
        if dry:
            print(f"[dry] 待写：{rel}（{len(items)} 处）")
            continue
        data = buf.encode("utf-8")
        if had_bom:
            data = codecs.BOM_UTF8 + data
        with open(path, "wb") as f:
            f.write(data)
        print(f"[ok] 已写：{rel}")

    print(f"\n文件 {len(groups)} 个，写入 {changed}，失败 {bad}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
