#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""theme_tokens.py —— 主题令牌契约检查（静态兜底 + 运行时层级）。

为什么有它：`theme_snapshot.py` 只负责「同一套主题前后有没有漂」，不判断
令牌本身是否齐全、壳/框/卡是否还保持层级。这个脚本补前者：
    1) 静态：CSS 里被 `var()` 消费的前缀令牌，是否都有 `:root` 静态兜底；
       是否出现 `var(--sx-x, fallback)` 二次回退；`:root` 是否用了
       `light-dark()`（它在自定义属性里按「消费元素」求值，跨子树会取错）。
    2) 运行时：当前页面 `:root` 上必需令牌是否非空；stashDiscover 另查
       `bg / sheet / panel / ui / bar / acc / acc-tx` 的层级与可读性。

只检查当前主题。换主题仍要在 Stash 设置里手动切；切完重新跑一次。
全量五主题用 `page_theme.py` 确认身份 + 本脚本查契约 + `theme_snapshot.py`
存基线，三个一起才叫一轮。

用法：
    python stash-testkit/theme_tokens.py
    python stash-testkit/theme_tokens.py --static-only
    python stash-testkit/theme_tokens.py --plugin SceneBackfill
    python stash-testkit/theme_tokens.py --plugin SceneBackfill --strict
    python stash-testkit/theme_tokens.py --json

前置（运行时模式）：
    python C:\\Users\\k6cc\\.workbuddy\\skills\\browser-automation-cdp\\scripts\\start_chrome.py --port 9222
"""

import argparse
import json
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STASH = "http://127.0.0.1:9999"

SX_REQUIRED = [
    "bg", "bg2", "sheet", "panel", "panel-strong", "panel2", "bar",
    "ui", "ui2", "ui3", "edge", "line", "line2", "deep",
    "tx", "tx1b", "tx2", "tx3", "hi",
    "acc", "acc-d", "acc-l", "acc-tx",
    "or", "or-tx", "ye", "ye-tx", "bl", "bl-tx", "ma",
    "re", "re-d", "re-tx", "gr", "gr-tx",
    "k", "sh", "float", "scheme",
]

PLUGINS = {
    "stashDiscover": {
        "prefix": "--sx-",
        "css": "stashDiscover/stashDiscover.css",
        "page": "/plugins/stashDiscover",
        "required": SX_REQUIRED,
        "layers": True,
    },
    "SceneBackfill": {
        "prefix": "--sb-",
        "css": "SceneBackfill/scenebackfill.css",
        "page": "/plugins/SceneBackfill",
        "required": None,  # 从 CSS 的 :root 兜底自动取；它的令牌模型与 --sx-* 不同
        "layers": False,
    },
}

ROOT_BLOCK_RE = re.compile(r":root(?:\[[^\]]*\])?\s*\{([^{}]*)\}", re.S)
DECL_RE = re.compile(r"(--[\w-]+)\s*:\s*([^;]+);")
VAR_RE = re.compile(r"var\(\s*(--[\w-]+)")
VAR_FALLBACK_RE = re.compile(r"var\(\s*(--[\w-]+)\s*,")


def strip_comments(css):
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def root_tokens(css, prefix):
    out = {}
    for block in ROOT_BLOCK_RE.findall(strip_comments(css)):
        for name, value in DECL_RE.findall(block):
            if name.startswith(prefix):
                out[name] = value.strip()
    return out


def css_refs(css, prefix):
    clean = strip_comments(css)
    used = {n for n in VAR_RE.findall(clean) if n.startswith(prefix)}
    fallback = {n for n in VAR_FALLBACK_RE.findall(clean) if n.startswith(prefix)}
    declared = {n for n, _ in DECL_RE.findall(clean) if n.startswith(prefix)}
    return used, fallback, declared


def parse_color(value):
    if not value:
        return None
    s = value.strip().lower()
    m = re.fullmatch(r"#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})", s)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = "".join(c * 2 for c in h[:3])
        try:
            return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            return None
    m = re.match(r"rgba?\(([^)]+)\)", s)
    if m:
        parts = [p.strip() for p in re.split(r"[,\s/]+", m.group(1)) if p.strip()]
        if len(parts) >= 3:
            try:
                vals = []
                for p in parts[:3]:
                    vals.append(round(float(p[:-1]) * 2.55) if p.endswith("%") else round(float(p)))
                return tuple(int(v) for v in vals)
            except ValueError:
                return None
    return None


def luminance(rgb):
    vals = []
    for c in rgb:
        c = c / 255.0
        vals.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * vals[0] + 0.7152 * vals[1] + 0.0722 * vals[2]


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def brief(items, limit=8):
    items = sorted(items)
    if len(items) <= limit:
        return ", ".join(items)
    return ", ".join(items[:limit]) + " 等 %d 个" % len(items)


def check_layers(tokens):
    names = ["bg", "sheet", "panel", "ui", "bar", "acc", "acc-tx"]
    missing = [n for n in names if not tokens.get("--sx-" + n)]
    if missing:
        return ["层级令牌为空：" + ", ".join("--sx-" + n for n in missing)], []
    colors = {}
    bad = []
    warns = []
    for n in names:
        c = parse_color(tokens.get("--sx-" + n))
        if c is None:
            bad.append("--sx-%s 无法解析颜色：%s" % (n, tokens.get("--sx-" + n)))
        else:
            colors[n] = c
    if bad:
        return bad, warns
    scheme = (tokens.get("--sx-scheme") or "").strip()
    if scheme not in ("dark", "light"):
        bad.append("--sx-scheme 不是 dark/light：%r" % scheme)

    # 壳不能比页底更亮；若略亮，对比度必须 <= 1.1（抬升玻璃退回页底）
    if luminance(colors["sheet"]) > luminance(colors["bg"]):
        if contrast(colors["sheet"], colors["bg"]) > 1.1:
            bad.append("sheet 比 bg 亮且对比 %.2f > 1.1" % contrast(colors["sheet"], colors["bg"]))
    # 框在壳与卡片面之间（大小关系不假设明暗方向）
    p, s, u = luminance(colors["panel"]), luminance(colors["sheet"]), luminance(colors["ui"])
    if not (min(s, u) - 0.005 <= p <= max(s, u) + 0.005):
        bad.append("panel 不在 sheet 与 ui 之间：sheet %.3f / panel %.3f / ui %.3f" % (s, p, u))
    if contrast(colors["bar"], colors["bg"]) < 1.05:
        bad.append("bar 对 bg 对比 %.2f < 1.05（工具栏没有铺底）" % contrast(colors["bar"], colors["bg"]))
    ui_contrast = contrast(colors["ui"], colors["bg"])
    if not (1.03 <= ui_contrast <= 3.1):
        bad.append("ui 对 bg 对比 %.2f 不在 1.03–3.1（表面色采错或派生越界）" % ui_contrast)
    if luminance(colors["acc"]) < 0.09:
        bad.append("acc 亮度 %.3f < 0.09（黑色系主色会变黑块）" % luminance(colors["acc"]))
    if contrast(colors["acc-tx"], colors["acc"]) < 3.0:
        bad.append("acc-tx 对 acc 对比 %.2f < 3.0" % contrast(colors["acc-tx"], colors["acc"]))
    return bad, warns


def read_runtime(conf, args):
    try:
        sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
        from cdp import CDPClient  # noqa: E402
    except Exception as e:
        return None, "无法导入 CDPClient：%s" % e

    prefix = conf["prefix"]
    path = args.path or conf["page"]
    required = conf["required"]
    names = list(required) if required else sorted(root_tokens(
        (ROOT / conf["css"]).read_text(encoding="utf-8"), prefix).keys())
    token_names = ["%s%s" % (prefix, n) if not n.startswith(prefix) else n for n in names]

    expr = r"""(() => {
      const names = %s;
      const cs = getComputedStyle(document.documentElement);
      const tokens = {};
      names.forEach(k => { tokens[k] = (cs.getPropertyValue(k) || '').trim(); });
      const htmlCls = document.documentElement.className || '';
      const bodyCls = document.body ? (document.body.className || '') : '';
      const cls = (htmlCls + ' ' + bodyCls).toLowerCase();
      let theme = '默认';
      if (cs.getPropertyValue('--fx-bg').trim()) theme = 'Flexoki';
      else if (cls.indexOf('sticky') >= 0 || cs.getPropertyValue('--card-bg').trim()) theme = 'Sticky';
      else if (cls.indexOf('stash-liquid-glass') >= 0 ||
        [...document.querySelectorAll('link[rel=stylesheet]')].some(l => /refract/i.test(l.getAttribute('href') || ''))) theme = 'Refract';
      else if (cls.indexOf('stashui') >= 0 || cls.indexOf('stash-ui') >= 0) theme = 'StashUI';
      return {
        theme: theme,
        classes: htmlCls + ' / ' + bodyCls,
        tokens: tokens,
        pageBg: cs.backgroundColor,
        bodyBg: document.body ? getComputedStyle(document.body).backgroundColor : ''
      };
    })()""" % json.dumps(token_names)

    cli = CDPClient(port=args.port, timeout=10)
    if not cli.is_alive():
        return None, "CDP %d 不可用：先跑 start_chrome.py --port %d" % (args.port, args.port)
    try:
        try:
            cli.ensure_page(url_contains="127.0.0.1:9999")
        except Exception:
            cli.ensure_page()
        w, h = args.vsize.lower().split("x")
        cli.send("Emulation.setDeviceMetricsOverride", {
            "width": int(w), "height": int(h), "deviceScaleFactor": 1, "mobile": False,
        })
        cli.send("Page.navigate", {"url": STASH + (path if path.startswith("/") else "/" + path)})
        time.sleep(args.settle)
        res = cli.send("Runtime.evaluate", {
            "expression": expr, "returnByValue": True, "awaitPromise": True,
            "userGesture": True,
        }, timeout=60)
        if res.get("exceptionDetails"):
            return None, "JS_EXC: " + json.dumps(res["exceptionDetails"], ensure_ascii=False)[:800]
        return res.get("result", {}).get("value") or {}, ""
    finally:
        cli.close()


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", default="stashDiscover", choices=sorted(PLUGINS))
    ap.add_argument("--path", default=None)
    ap.add_argument("--vsize", default="1801x1007")
    ap.add_argument("--settle", type=float, default=6.0)
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--static-only", action="store_true")
    ap.add_argument("--strict", action="store_true", help="把 warning 也当失败")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    conf = PLUGINS[args.plugin]
    prefix = conf["prefix"]
    css_path = ROOT / conf["css"]
    if not css_path.exists():
        print("CSS 不存在：%s" % css_path)
        return 2
    css = css_path.read_text(encoding="utf-8")
    root = root_tokens(css, prefix)
    used, fallback, declared = css_refs(css, prefix)
    required = [prefix + n for n in conf["required"]] if conf["required"] else sorted(root)

    errors = []
    warnings = []
    missing_static = sorted(n for n in used if n not in declared and n not in fallback)
    local_only = sorted((used & declared) - set(root))
    if missing_static:
        errors.append("CSS 引用但无任何声明：" + brief(missing_static))
    if local_only and prefix == "--sx-":
        errors.append("只在局部选择器声明、未进 :root：" + brief(local_only))
    if fallback:
        msg = "用了 var(令牌, fallback) 二次回退：" + brief(fallback)
        if prefix == "--sx-":
            errors.append(msg)
        else:
            warnings.append(msg + "（布局量允许；主题色不允许）")
    light_dark = sorted(n for n, v in root.items() if "light-dark(" in v)
    if light_dark:
        msg = ":root 兜底含 %d 个 light-dark()：%s" % (len(light_dark), brief(light_dark, 6))
        if args.strict:
            errors.append(msg)
        else:
            warnings.append(msg + "（跨子树按消费元素求值，首帧/body 弹窗可能取错）")

    runtime = {}
    if not args.static_only:
        runtime, err = read_runtime(conf, args)
        if err:
            print(err)
            return 2
        tokens = runtime.get("tokens") or {}
        empty = [n for n in required if not tokens.get(n)]
        if empty:
            errors.append("运行时令牌为空：" + ", ".join(empty))
        if conf["layers"]:
            bad, layer_warn = check_layers(tokens)
            errors.extend(bad)
            warnings.extend(layer_warn)

    report = {
        "plugin": args.plugin,
        "prefix": prefix,
        "css": str(css_path),
        "static": {
            "rootTokens": len(root),
            "usedTokens": len(used),
            "requiredTokens": len(required),
            "missingStatic": missing_static,
            "localOnly": local_only,
            "secondArgFallback": sorted(fallback),
            "lightDark": light_dark,
        },
        "runtime": runtime,
        "errors": errors,
        "warnings": warnings,
        "ok": not errors and not (args.strict and warnings),
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=1))
        return 0 if report["ok"] else 1

    print("插件：%s    前缀：%s" % (args.plugin, prefix))
    print("静态：:root %d 个 / 引用 %d 个 / 必需 %d 个" % (
        len(root), len(used), len(required)))
    if runtime:
        t = runtime.get("tokens") or {}
        print("运行时：%s" % (runtime.get("theme") or "?"))
        if runtime.get("classes"):
            print("        classes %s" % runtime["classes"])
        print("        页面底 %s / body 底 %s" % (
            runtime.get("pageBg") or "?", runtime.get("bodyBg") or "?"))
        for n in required[:6]:
            print("        %-18s %s" % (n, t.get(n) or "（空）"))
        if len(required) > 6:
            print("        … 其余 %d 个见 --json" % (len(required) - 6))
    for w in warnings:
        print("WARN  " + w)
    for e in errors:
        print("FAIL  " + e)
    print("结论：%s" % ("PASS" if report["ok"] else "FAIL"))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
