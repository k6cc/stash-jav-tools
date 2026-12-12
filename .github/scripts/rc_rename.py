#!/usr/bin/env python3
"""rc 包身份整体改名：把插件目录改成 `<插件>-RC`（2026-12-12 口径）。

为什么必须改：Stash 按「索引条目 id == 包内 yml 的 name」认账。包内身份不改，
rc 包安装/升级时就会顶掉正式版；改名之后 rc 是**另一个插件**：设置独立
（`configuration.plugins["<插件>-RC"]`）、数据独立（`plugin-data/<插件>-RC/`）。

一起改四处，漏一处就装不起来或两个插件打架：

  1. yml 顶层 `name:`                —— 包 id（必改）
  2. 代码 `PLUGIN_ID = "<旧名>"`      —— runPluginOperation / configurePlugin /
                                        `/plugin/<id>/assets/` / plugin-data 目录（必改）
  3. 路由字符串 `/plugins/<旧名>`     —— 否则和正式版抢同一个路由（建议改）
  4. 导航 `NAV_ID = "<旧名>"`         —— 否则菜单项 id 撞车、勾选互相影响（建议改）

可选：导航标签 `tc("发现", "Discover")` → `tc("发现 RC", "Discover RC")`，
让测试包的菜单项能和正式版区分开（没有这个字面量的插件自动跳过）。

用法：
    python3 rc_rename.py <插件目录> [--old NAME] [--new NAME] [--check]
`--old` 省略时从目录里那个 yml 的 `name:` 读。`--check` 只报告不改写。
退出码：0 成功；2 有必改项没命中（此时目录可能已被部分改写，按提示修规则）。
"""

import argparse
import glob
import os
import re
import sys

# (规则名, 匹配模板, 替换模板, 适用文件, 是否必改)
RULES = [
    ("PLUGIN_ID", 'PLUGIN_ID = "{}"', 'PLUGIN_ID = "{}"', ("*.js", "*.py"), True),
    ("route", "/plugins/{}", "/plugins/{}", ("*.js",), False),
    ("assets-url", "/plugin/{}/", "/plugin/{}/", ("*.js",), False),
    ("NAV_ID", 'NAV_ID = "{}"', 'NAV_ID = "{}"', ("*.js",), False),
    ("nav-label", 'tc("发现", "Discover")', 'tc("发现 RC", "Discover RC")', ("*.js",), False),
]


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write_text(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def find_yml(plugin_dir):
    ymls = sorted(glob.glob(os.path.join(plugin_dir, "*.yml")))
    if not ymls:
        sys.exit("找不到插件的 *.yml")
    return ymls[0]


def read_package_name(yml_path, text=None):
    text = text if text is not None else read_text(yml_path)
    m = re.search(r"(?m)^name:\s*(\S+)\s*$", text)
    if not m:
        sys.exit("yml 里找不到顶层 `name:`")
    return m.group(1)


def rename_yml_name(text, new):
    """只改顶层第一个 name:（其他缩进的 name: 是配置项，不动）。"""
    def sub(m):
        return "name: " + new
    return re.subn(r"(?m)^name:[ \t]*\S+[ \t]*$", sub, text, count=1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("plugin_dir")
    ap.add_argument("--old")
    ap.add_argument("--new")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    plugin_dir = args.plugin_dir.rstrip("/\\")
    yml_path = find_yml(plugin_dir)
    old = args.old or read_package_name(yml_path)
    new = args.new or (old + "-RC")
    if old == new:
        sys.exit("新旧名字相同，没什么可改的")

    print("plugin dir : " + plugin_dir)
    print("package    : %s → %s" % (old, new))
    print("")

    if args.check:
        counts = {}
        text = read_text(yml_path)
        counts[("yml-name", os.path.basename(yml_path))] = len(re.findall(r"(?m)^name:[ \t]*%s[ \t]*$" % re.escape(old), text))
        for name, _f, _r, globs, _req in RULES:
            for pat in globs:
                for path in sorted(glob.glob(os.path.join(plugin_dir, pat))):
                    n = read_text(path).count(_f.format(old))
                    if n:
                        counts[(name, os.path.basename(path))] = n
        report(counts)
        return

    failures = []

    # 1) yml 顶层 name
    text = read_text(yml_path)
    new_text, n = rename_yml_name(text, new)
    if n != 1:
        failures.append("yml `name:` 没命中（期望 1 处）")
    else:
        write_text(yml_path, new_text)
    print("[yml-name ] %-24s %d 处" % (os.path.basename(yml_path), n))

    # 2-5) 代码里的字面量
    for name, find_t, repl_t, globs, required in RULES:
        old_s = find_t.format(old)
        new_s = repl_t.format(new)
        total = 0
        hit_files = []
        for pat in globs:
            for path in sorted(glob.glob(os.path.join(plugin_dir, pat))):
                text = read_text(path)
                n = text.count(old_s)
                if not n:
                    continue
                write_text(path, text.replace(old_s, new_s))
                total += n
                hit_files.append("%s×%d" % (os.path.basename(path), n))
        print("[%-9s] %-36s %d 处" % (name, ", ".join(hit_files) or "-", total))
        if required and total == 0:
            failures.append("`%s` 一处都没命中（rc 包会和正式版共用身份）" % name)
        elif not required and total == 0:
            print("            （可选规则，未命中就跳过）")

    print("")
    if failures:
        for f in failures:
            print("✗ " + f, file=sys.stderr)
        print("目录已被部分改写，修好规则后重跑（先重新 cp 一份干净副本）", file=sys.stderr)
        sys.exit(2)

    # 收尾自检：新的身份是否自洽（yml 与代码是否指向同一个名字）
    yml_name = read_package_name(yml_path)
    has_pid = any(
        read_text(p).count('PLUGIN_ID = "%s"' % new)
        for pat in ("*.js", "*.py")
        for p in glob.glob(os.path.join(plugin_dir, pat))
    )
    print("自检：yml name = %s，PLUGIN_ID = %s ⇒ %s" % (yml_name, new if has_pid else "(缺失)", "一致" if (yml_name == new and has_pid) else "不一致"))
    if yml_name != new or not has_pid:
        sys.exit(2)


def report(counts):
    print("check 模式：只统计将要替换的处数（不写文件）")
    for (name, fname), n in sorted(counts.items()):
        print("  %-9s %-24s %d 处" % (name, fname, n))
    if not counts:
        print("  未命中任何规则 ⇒ 这个插件本来就没有该字面量，或 --old 传错了")


if __name__ == "__main__":
    main()
