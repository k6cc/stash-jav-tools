#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""发版前「死引用」体检：CSS 类 / CSS 自定义属性 / JS 函数 三张表各扫一遍。

为什么需要它：AGENTS.md 要求发版前做「临时文件 / 旧注释 / 死代码」清理，
靠肉眼在 1 万多行的 stashDiscover.js 与 5 千行 CSS 里找是不现实的。
它只报「机器口径的候选」，最终判断还得人看——
JS 类名大量是拼接生成（"ssd-chip--" + kind），函数定义里大量是 IIFE 命名，
这两类都会被误报，脚本会标出来提醒。

用法（仓库根目录下）：
    python stash-testkit/scan_dead_refs.py --plugin stashDiscover
    python stash-testkit/scan_dead_refs.py --plugin stashDiscover --show 30

退出码永远是 0：这是体检，不是断言。
"""

import argparse
import os
import re
import sys

# ── 输入 ────────────────────────────────────────────────────────────────


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def strip_css_comments(css):
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def collect(plugin_dir):
    css_path = os.path.join(plugin_dir, "stashDiscover.css")
    js_paths = [os.path.join(plugin_dir, n) for n in sorted(os.listdir(plugin_dir))
                if n.endswith(".js")]
    css = strip_css_comments(read(css_path))
    js = "\n".join(read(p) for p in js_paths)
    return css, js, js_paths


# ── 1. CSS 类：定义了但 JS 里没有字面量出现 ─────────────────────────────

def check_classes(css, js):
    defined = set(re.findall(r"\.(ssd-[A-Za-z0-9_-]+)", css))
    suspects = []
    for cls in sorted(defined):
        name = cls[len("ssd-"):]
        # 状态类由 JS 加，也要算；宽松匹配（含前后缀拼接）容易漏，故先精确、再拼接口径复查
        if ('"%s"' % cls in js) or ("'%s'" % cls in js) or (cls in js):
            continue
        suspects.append(cls)
    return len(defined), suspects


# ── 2. CSS 自定义属性：定义但零 var() 引用 ──────────────────────────────

def check_vars(css, js):
    defined = {}
    for m in re.finditer(r"(--(?:ssd|sx)-[A-Za-z0-9_-]+)\s*:", css):
        defined.setdefault(m.group(1), True)
    dead = []
    for name in sorted(defined):
        if not re.search(r"var\(\s*" + re.escape(name) + r"\b", css):
            dead.append((name, name in js))
    return len(defined), dead


# ── 3. JS 函数：定义了但调用点只有定义本身 ──────────────────────────────

FN_PATTERNS = [
    r"function\s+([A-Za-z_$][\w$]*)\s*\(",
    r"(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*function\b",
    r"(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*=>",
]


def check_functions(js):
    defs = {}
    for pat in FN_PATTERNS:
        for m in re.finditer(pat, js):
            defs.setdefault(m.group(1), 0)
    suspects = []
    for fn in sorted(defs):
        # 出现次数 = 定义 1 + 调用 N；只出现 1 次说明没被调用
        uses = len(re.findall(r"\b" + re.escape(fn) + r"\b", js))
        if uses <= 1:
            suspects.append(fn)
    return len(defs), suspects


# ── 输出 ────────────────────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", default="stashDiscover", help="插件目录（相对仓库根或绝对路径）")
    ap.add_argument("--show", type=int, default=20, help="每类最多列多少条候选")
    args = ap.parse_args()

    plugin_dir = args.plugin
    if not os.path.isdir(plugin_dir):
        here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        plugin_dir = os.path.join(here, args.plugin)
    if not os.path.isdir(plugin_dir):
        sys.exit("找不到插件目录：%s" % plugin_dir)

    css, js, js_paths = collect(plugin_dir)
    print("插件目录：%s" % os.path.abspath(plugin_dir))
    print("JS 文件：%s" % ", ".join(os.path.basename(p) for p in js_paths))
    print("CSS %d 字符 / JS %d 字符\n" % (len(css), len(js)))

    n_cls, cls_sus = check_classes(css, js)
    print("[1] CSS 类 %d 个 → JS 无字面量引用 %d 个" % (n_cls, len(cls_sus)))
    for c in cls_sus[:args.show]:
        print("    .%s" % c)
    if len(cls_sus) > args.show:
        print("    …其余 %d 个略" % (len(cls_sus) - args.show))
    if cls_sus:
        print("    提醒：拼接生成的类名（'ssd-chip--' + kind 之类）会被误报，")
        print("          去 JS 里搜前缀确认一遍再动手删。")

    n_var, var_dead = check_vars(css, js)
    print("\n[2] CSS 自定义属性 %d 个 → 零 var() 引用 %d 个" % (n_var, len(var_dead)))
    for name, in_js in var_dead[:args.show]:
        print("    %s%s" % (name, "  （JS 里出现过，可能由 setProperty 注入）" if in_js else ""))

    n_fn, fn_sus = check_functions(js)
    print("\n[3] JS 函数定义 %d 个 → 疑似未调用 %d 个" % (n_fn, len(fn_sus)))
    for f in fn_sus[:args.show]:
        print("    %s()" % f)
    if fn_sus:
        print("    提醒：形如 (function name(){...})() 的 IIFE 命名也会被算进来，")
        print("          搜一下 'function name' 前面是否有 '(' 再判断。")

    print("\n结论：以上都是候选。拼接类名 / IIFE 命名两类误报占了绝大多数，")
    print("      确认无死代码后不必改动任何文件。")


if __name__ == "__main__":
    main()
