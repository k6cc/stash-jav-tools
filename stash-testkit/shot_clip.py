#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按选择器 clip 截图：导航 → 跑一段 JS（展开弹窗/切 tab）→ 等 → 截元素。

为什么不用整页截图：发现页/场景弹窗含成人封面，整页截图会被安全审核拦。
按选择器 clip 只截目标控件，安全且图小。

用法（先起调试浏览器，用完自己停）：
  python C:/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts/start_chrome.py --port 9222
  python shot_clip.py --js prep.js --sel ".ssd-dp-fields-modal" --out E:/Temp/x.png \
      --path /plugins/stashDiscover --vsize 1400x900 --wait 1.5
  python C:/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts/stop_chrome.py --port 9222

- `--js` 是一个 JS 文件，在页面里 await 执行（用来把界面摆到要截的状态），返回值只用于打印
- `--sel` 目标元素选择器；`--vsize` 视口（手机用 390x420 / 390x844，会同时开 mobile 模拟）
- 坐标：`position:fixed` 的元素按视口坐标，其余加 scroll 偏移 —— 面板被 place() 改成 fixed 时
  这一步不能省，否则截出来的框会整体偏移
- 找不到选择器会打印 selector not found 并退出码 1
"""
import argparse
import base64
import json
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True, help="在执行前跑的 JS 文件（摆状态用）")
    ap.add_argument("--sel", required=True, help="要截的元素选择器")
    ap.add_argument("--out", required=True, help="输出 png 路径")
    ap.add_argument("--path", default="/plugins/stashDiscover", help="Stash 内路由")
    ap.add_argument("--vsize", default="1400x900", help="WxH；宽 < 600 时开 mobile 模拟")
    ap.add_argument("--wait", type=float, default=1.2, help="跑完 JS 后等多久再截")
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--port", type=int, default=9222)
    a = ap.parse_args()

    W, H = [int(x) for x in a.vsize.lower().split("x")]
    with open(a.js, encoding="utf-8") as f:
        js = f.read()
    cli = CDPClient(port=a.port, timeout=15)
    try:
        try:
            cli.ensure_page(url_contains="127.0.0.1:9999")
        except Exception:
            cli.ensure_page()
        cli.send("Emulation.setDeviceMetricsOverride",
                 {"width": W, "height": H, "deviceScaleFactor": 2, "mobile": W < 600})
        cli.send("Page.navigate", {"url": "http://127.0.0.1:9999" + a.path})
        time.sleep(9)
        r = cli.send("Runtime.evaluate",
                     {"expression": js, "returnByValue": True, "awaitPromise": True,
                      "userGesture": True}, timeout=a.timeout)
        if r.get("exceptionDetails"):
            print("JS EXC:", str(r["exceptionDetails"])[:300])
        else:
            print("prep:", json.dumps((r.get("result") or {}).get("value"), ensure_ascii=False)[:300])
        time.sleep(a.wait)

        q = ("(function(){var e=document.querySelector(%s);if(!e)return null;"
             "var r=e.getBoundingClientRect();var fx=getComputedStyle(e).position==='fixed';"
             "return {x:r.left+(fx?0:window.scrollX),y:r.top+(fx?0:window.scrollY),"
             "w:r.width,h:r.height,pos:fx?'fixed':getComputedStyle(e).position};})()"
             % json.dumps(a.sel))
        rr = cli.send("Runtime.evaluate", {"expression": q, "returnByValue": True})
        rc = (rr.get("result") or {}).get("value")
        if not rc:
            print("selector not found:", a.sel)
            sys.exit(1)
        shot = cli.send("Page.captureScreenshot", {
            "format": "png",
            "captureBeyondViewport": True,
            "clip": {"x": rc["x"], "y": rc["y"], "width": rc["w"], "height": rc["h"], "scale": 1},
        }, timeout=60)
        data = shot.get("data") or ((shot.get("result") or {}).get("data"))
        if not data:
            print("capture failed, keys:", list(shot.keys()))
            sys.exit(1)
        with open(a.out, "wb") as f:
            f.write(base64.b64decode(data))
        print("saved", a.out, int(rc["w"]), "x", int(rc["h"]), "pos=", rc.get("pos"))
    finally:
        cli.close()


if __name__ == "__main__":
    main()
