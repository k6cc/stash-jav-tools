#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""page_theme.py —— 打印当前 Stash 实例正在生效的主题（名字 / 变体 / 关键底色变量）。

为什么单独有它：主题会在两次实测之间被换掉，而「取色不对」到底是插件 bug 还是
「当前根本不是那个主题」只能靠实例自己回答。2026-11-30 就因为把用户实际切到的
Flexoki 当成 sticky 误判，改错了一处判据。**任何主题适配的实测，先跑这个。**

判定顺序（命中即停）：
    1) `--fx-bg` 有值                         → Flexoki
    2) html/body 类含 `sticky-` 或 `--card-bg` → Sticky（变体取 `sticky-theme-*`）
    3) body 含 `stash-liquid-glass` / css 含 refract → Refract
    4) 都不是                                  → 默认（无主题）

前置：
    python C:\\Users\\k6cc\\.workbuddy\\skills\\browser-automation-cdp\\scripts\\start_chrome.py --port 9222

用法：
    python stash-testkit/page_theme.py
    python stash-testkit/page_theme.py --path /plugins/stashDiscover --vsize 390x844
    python stash-testkit/page_theme.py --json

输出：主题名、变体、页面底色、卡片底色、强调变量、html/body 类、主题与其它插件样式表。
只读，不写任何数据，不启停浏览器。
"""
import argparse
import json
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402

STASH = "http://127.0.0.1:9999"

VARS = ["--fx-bg", "--card-bg", "--bg-0", "--bg-1", "--accent", "--accent-rgb",
        "--primary", "--text", "--link", "--sx-acc", "--sx-bg", "--sx-bg2",
        "--sx-sheet", "--sx-panel", "--sx-panel-strong", "--sx-panel2", "--sx-bar",
        "--sx-ui", "--sx-ui2", "--sx-ui3"]

JS = r"""(() => {
  const cs = getComputedStyle(document.documentElement);
  const vars = {};
  %s.forEach(k => { vars[k] = cs.getPropertyValue(k).trim(); });
  const links = [...document.querySelectorAll('link[rel=stylesheet]')]
    .map(l => l.getAttribute('href') || '')
    .filter(h => /\/plugin\/[^/]+\/css/.test(h));
  return {
    htmlCls: document.documentElement.className || '',
    bodyCls: document.body ? (document.body.className || '') : '',
    htmlBg: cs.backgroundColor,
    bodyBg: document.body ? getComputedStyle(document.body).backgroundColor : null,
    vars: vars,
    css: links
  };
})()""" % json.dumps(VARS)


def classify(d):
    v = d["vars"]
    cls = (d["htmlCls"] + " " + d["bodyCls"]).lower()
    if v.get("--fx-bg"):
        return "Flexoki", ""
    if "sticky" in cls or v.get("--card-bg"):
        m = ""
        for tok in d["htmlCls"].split():
            if tok.startswith("sticky-theme-"):
                m = tok[len("sticky-theme-"):]
        return "Sticky", m or "default"
    if "stash-liquid-glass" in cls or any("refract" in c.lower() for c in d["css"]):
        return "Refract", ""
    if not cls.strip() and not any(k in v for k in ("--fx-bg", "--card-bg", "--accent")):
        return "默认（无主题）", ""
    return "未知（见原始字段）", ""


def pick_theme_css(d, name):
    """主题自己的样式表：Sticky 是 /plugin/sticky/css，Refract 的 href 含 refract。"""
    out = []
    for c in d["css"]:
        low = c.lower()
        if name == "Sticky" and "sticky" in low:
            out.append(c)
        elif name == "Refract" and "refract" in low:
            out.append(c)
    return out


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", default="/scenes")
    ap.add_argument("--vsize", default="1400x900")
    ap.add_argument("--settle", type=float, default=6.0)
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    cli = CDPClient(port=a.port, timeout=10)
    if not cli.is_alive():
        raise SystemExit("CDP %d 不可用：先跑 start_chrome.py --port %d" % (a.port, a.port))
    try:
        try:
            cli.ensure_page(url_contains="127.0.0.1:9999")
        except Exception:
            cli.ensure_page()
        if a.vsize:
            w, h = a.vsize.lower().split("x")
            cli.send("Emulation.setDeviceMetricsOverride", {
                "width": int(w), "height": int(h), "deviceScaleFactor": 1, "mobile": False,
            })
        cli.send("Page.navigate", {"url": STASH + (a.path if a.path.startswith("/") else "/" + a.path)})
        time.sleep(a.settle)
        res = cli.send("Runtime.evaluate", {
            "expression": JS, "returnByValue": True, "awaitPromise": True, "userGesture": True,
        }, timeout=60)
        if res.get("exceptionDetails"):
            print("JS_EXC: " + json.dumps(res["exceptionDetails"], ensure_ascii=False)[:800])
            return 1
        d = res.get("result", {}).get("value") or {}
    finally:
        cli.close()

    name, variant = classify(d)
    theme_css = pick_theme_css(d, name)
    v = d["vars"]

    if a.json:
        print(json.dumps({
            "theme": name, "variant": variant, "htmlBg": d["htmlBg"], "bodyBg": d["bodyBg"],
            "cardBg": v.get("--card-bg"), "accent": v.get("--accent"), "primary": v.get("--primary"),
            "sheet": v.get("--sx-sheet"),
            "tokens": {k: v.get(k) for k in (
                "--sx-bg", "--sx-bg2", "--sx-sheet", "--sx-panel", "--sx-panel-strong", "--sx-panel2",
                "--sx-bar", "--sx-ui", "--sx-ui2", "--sx-ui3")},
            "htmlCls": d["htmlCls"], "bodyCls": d["bodyCls"],
            "themeCss": theme_css, "allCss": d["css"],
        }, ensure_ascii=False))
        return 0

    title = name + ("（%s）" % variant if variant and variant != "default" else "")
    print("主题：%s" % title)
    print("页面底色：%s" % d["htmlBg"])
    if d.get("bodyBg") and d["bodyBg"] != d["htmlBg"]:
        print("body 底色：%s" % d["bodyBg"])
    for k in ("--card-bg", "--bg-0", "--accent", "--primary", "--fx-bg",
              "--sx-bg", "--sx-bg2", "--sx-sheet", "--sx-panel", "--sx-panel-strong",
              "--sx-panel2",
              "--sx-bar", "--sx-ui", "--sx-ui2", "--sx-ui3"):
        if v.get(k):
            print("%-10s %s" % (k + "：", v[k]))
    if d["htmlCls"]:
        print("html class：%s" % d["htmlCls"][:120])
    if d["bodyCls"]:
        print("body class：%s" % d["bodyCls"][:80])
    print("主题样式表：%s" % (", ".join(theme_css) if theme_css else "（未匹配到）"))
    others = [c for c in d["css"] if c not in theme_css]
    if others:
        print("其它插件样式：%s" % ", ".join(others[:8]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
