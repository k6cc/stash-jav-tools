#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""theme_snapshot.py —— 抓一份「当前主题下的令牌 + 导航角标」快照，并与基线比对。

为什么需要它：主题适配的回归靠「换一次主题、抓一次值、逐项 diff」，而切主题只能
在 Stash 设置里手动点，五套主题就是五轮手工。这个脚本把每轮缩成一条命令，值写成
JSON，可存档、可 diff，避免「凭印象说没漂」。

抓什么：
    1) 主题身份：名字（默认 / Refract / Flexoki / Sticky / StashUI）、变体、页面底色；
    2) 令牌：`:root` 上所有匹配前缀的自定义属性（`--sb-*` / `--sx-*`）；
    3) 越界可读性：在 `<body>` 下插一个探针，用 `--<p>tx` / `--<p>line` 上色 ——
       导航栏与 body 下的弹窗不在插件页面容器里，这一项能直接抓出「令牌只挂在
       子树、外面取空」这类问题（SceneBackfill K42 的原始 bug）；
    4) 导航角标：`data-nav`、display、行高、尺寸、底色、`::after` 的 transform。
       默认主题与主题接管是两条垂直对齐路径，两边都要在同一份快照里看得见。

用法（换主题是手动的，脚本只负责「每次换完抓一份」）：
    python stash-testkit/theme_snapshot.py --plugin SceneBackfill --out snap-default.json
    # 在 Stash 设置里换到下一个主题后再跑一次
    python stash-testkit/theme_snapshot.py --plugin SceneBackfill --baseline snap-default.json

    --plugin SceneBackfill → 前缀 --sb-，角标 .sb-nav-n
    --plugin stashDiscover → 前缀 --sx-，角标 .ssd-navdot（默认）

只读：不改任何插件数据，只做一次 Page.navigate 与 Runtime.evaluate。
退出码：0 = 无漂移（或只多了新令牌）；1 = 有令牌被删或值变了；2 = 环境问题。
"""

import argparse
import json
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402

STASH = "http://127.0.0.1:9999"

PLUGINS = {
    "SceneBackfill": {"prefix": "--sb-", "badge": ".sb-nav-n", "page": "/plugins/SceneBackfill"},
    "stashDiscover": {"prefix": "--sx-", "badge": ".ssd-navdot", "page": "/plugins/stashDiscover"},
}

JS_TMPL = r"""(() => {
  const PREFIX = %(prefix)s;
  const BADGE = %(badge)s;
  const root = document.documentElement;
  const cs = getComputedStyle(root);

  // 主题身份：只认页面算出来的东西，不认主题名
  const htmlCls = root.className || "";
  const bodyCls = document.body ? (document.body.className || "") : "";
  const cls = (htmlCls + " " + bodyCls).toLowerCase();
  let theme = "默认";
  if (cs.getPropertyValue("--fx-bg").trim()) theme = "Flexoki";
  else if (cls.indexOf("sticky") >= 0 || cs.getPropertyValue("--card-bg").trim()) theme = "Sticky";
  else if (cls.indexOf("stash-liquid-glass") >= 0 ||
    [...document.querySelectorAll("link[rel=stylesheet]")].some(l => /refract/i.test(l.getAttribute("href") || ""))) theme = "Refract";
  else if (cls.indexOf("stashui") >= 0 || cls.indexOf("stash-ui") >= 0) theme = "StashUI";

  const tokens = {};
  for (const k of cs) { if (k.indexOf(PREFIX) === 0) tokens[k] = cs.getPropertyValue(k).trim(); }

  // 越界可读性：body 下的探针（导航栏 / 弹窗都不在插件页面容器里）
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:fixed;left:-9999px;top:0;height:1px;width:1px;" +
    "border-top:3px solid var(" + PREFIX + "line);color:var(" + PREFIX + "tx);";
  document.body.appendChild(probe);
  const pcs = getComputedStyle(probe);
  const outside = { border: pcs.borderTopColor, text: pcs.color };
  probe.remove();

  const b = document.querySelector(BADGE);
  let badge = null;
  if (b) {
    const bs = getComputedStyle(b);
    const af = getComputedStyle(b, "::after");
    const r = b.getBoundingClientRect();
    badge = {
      dataNav: b.getAttribute("data-nav"),
      dataN: b.getAttribute("data-n"),
      host: b.closest(".sticky-tab") ? "tab" : b.closest(".sticky-more") ? "more" : "page",
      w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      display: bs.display, lineHeight: bs.lineHeight, fontSize: bs.fontSize,
      bg: bs.backgroundColor, color: bs.color,
      afterTransform: af.transform,
    };
  }
  return {
    theme: theme,
    variant: (htmlCls.match(/sticky-theme-([\w-]+)/) || [])[1] || "",
    // html 底色常是透明的（主题铺在 body 上），两个都记，读的人不用猜
    pageBg: cs.backgroundColor,
    bodyBg: document.body ? getComputedStyle(document.body).backgroundColor : null,
    mode: root.getAttribute("data-sb-mode"),
    outside: outside,
    badge: badge,
    tokens: tokens,
  };
})()"""


def grab(cli, path, vsize, settle, expr):
    w, h = vsize.lower().split("x")
    cli.send("Emulation.setDeviceMetricsOverride", {
        "width": int(w), "height": int(h), "deviceScaleFactor": 1, "mobile": False,
    })
    cli.send("Page.navigate", {"url": STASH + path})
    time.sleep(settle)
    res = cli.send("Runtime.evaluate", {
        "expression": expr, "returnByValue": True, "awaitPromise": True, "userGesture": True,
    }, timeout=60)
    if res.get("exceptionDetails"):
        raise SystemExit("JS_EXC: " + json.dumps(res["exceptionDetails"], ensure_ascii=False)[:800])
    return res.get("result", {}).get("value") or {}


def diff(base, cur):
    """只对两边都有的令牌判漂移；新令牌单独列出（允许新增插件私有令牌）。"""
    bt, ct = base.get("tokens") or {}, cur.get("tokens") or {}
    gone = sorted(set(bt) - set(ct))
    added = sorted(set(ct) - set(bt))
    changed = [(k, bt[k], ct[k]) for k in sorted(set(bt) & set(ct)) if bt[k] != ct[k]]
    lines = []
    if gone:
        lines.append("  删除 %d 个：%s" % (len(gone), ", ".join(gone)))
    if added:
        lines.append("  新增 %d 个（允许）：%s" % (len(added), ", ".join(added)))
    for k, a, b in changed:
        lines.append("  变更 %s：%s → %s" % (k, a, b))
    return lines, (bool(gone) or bool(changed))


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", default="stashDiscover", choices=sorted(PLUGINS))
    ap.add_argument("--path", default=None, help="默认取插件页")
    ap.add_argument("--vsize", default="1801x1007")
    ap.add_argument("--settle", type=float, default=6.0)
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--out", default=None, help="把这次快照写成 JSON")
    ap.add_argument("--baseline", default=None, help="与这份 JSON 比对")
    a = ap.parse_args()

    conf = PLUGINS[a.plugin]
    path = a.path or conf["page"]

    cli = CDPClient(port=a.port, timeout=10)
    if not cli.is_alive():
        print("CDP %d 不可用：先跑 start_chrome.py --port %d" % (a.port, a.port))
        return 2
    try:
        try:
            cli.ensure_page(url_contains="127.0.0.1:9999")
        except Exception:
            cli.ensure_page()
        expr = JS_TMPL % {"prefix": json.dumps(conf["prefix"]), "badge": json.dumps(conf["badge"])}
        snap = grab(cli, path, a.vsize, a.settle, expr)
    finally:
        cli.close()

    theme = snap.get("theme") or "?"
    if snap.get("variant"):
        theme += "（%s）" % snap["variant"]
    page_bg = snap.get("pageBg") or ""
    if page_bg in ("rgba(0, 0, 0, 0)", "transparent", ""):
        page_bg = "%s（body）" % (snap.get("bodyBg") or "?")
    print("主题：%s    页面底：%s" % (theme, page_bg))
    print("令牌 %d 个    越界探针：描边 %s / 文字 %s" % (
        len(snap.get("tokens") or {}), snap["outside"]["border"], snap["outside"]["text"]))
    b = snap.get("badge")
    if b:
        print("角标：data-nav=%s host=%s %s×%s display=%s 行高=%s 底色=%s ::after=%s" % (
            b["dataNav"], b["host"], b["w"], b["h"], b["display"], b["lineHeight"], b["bg"],
            b["afterTransform"]))
    else:
        print("角标：未渲染（角标开关关着，或当前页没有导航项）")

    code = 0
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(snap, f, ensure_ascii=False, indent=1)
        print("已写 %s" % a.out)
    if a.baseline:
        with open(a.baseline, encoding="utf-8") as f:
            base = json.load(f)
        print("对比基线：%s（基线主题 %s）" % (a.baseline, base.get("theme")))
        for key in ("outside", "badge"):
            if base.get(key) != snap.get(key):
                print("  %s 不同：%s → %s" % (key, base.get(key), snap.get(key)))
        lines, drift = diff(base, snap)
        if lines:
            print("\n".join(lines))
        else:
            print("  令牌无变化")
        code = 1 if drift else 0
        print("结论：%s" % ("有漂移" if drift else "无漂移"))
    return code


if __name__ == "__main__":
    sys.exit(main())
