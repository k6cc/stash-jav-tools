# -*- coding: utf-8 -*-
"""弱网 / 服务端不可达一组探针（2026-12-12，2.10.1 那轮用）。

比 probe_slow_network.py 更细，且**不绕过缓存**（那次用 `Page.reload(ignoreCache=True)`，
正好把「每次打开都重下 JS」这个真问题掩盖掉）。

    python probe_weak_net.py assets   # 连开两次：sync/discover.js 的 transferSize 应回 300（304）
    python probe_weak_net.py slow     # 2s 延迟 / 1.6Mbps：分钟级看首屏何时出卡
    python probe_weak_net.py opfail   # 只让 runPluginOperation 失败：有镜像时应先出本机缓存
    python probe_weak_net.py offline  # 置离线后点刷新：应拒刷 + toast，本机镜像不丢
    python probe_weak_net.py narrow   # 1440/520/400 三档量页头状态文案：是否被截、是否还同一行
    python probe_weak_net.py narrow fail  # 同上，但先注入「插件通道必失败」量失败文案宽度
    python probe_weak_net.py narrow refresh  # 真点一次刷新，量「X 分钟前 · 无新增」这类组合

要求：Chrome 已开在 9222（`start_chrome.py`），测试站 9999 可用、插件里已有镜像
（没镜像时 opfail/offline 两档测的就是空态，先跑一次正常刷新把镜像建起来）。
"""
import json
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402

PAGE = "http://127.0.0.1:9999/plugins/stashDiscover?view=latest"

# 只掐「插件通道」：插件每次 op 都是 POST /graphql 且 body 含 runPluginOperation，
# 而页面自身其它 GraphQL（演员头像、源站查询）照常走，才能复现「服务端只管不到」。
PATCH_SRC = r"""
;(function(){
  var of = window.fetch;
  window.fetch = function(u, o){
    try {
      if (String(u).indexOf('/graphql') >= 0 && o && o.body &&
          String(o.body).indexOf('runPluginOperation') >= 0) {
        window.__opFail = (window.__opFail || 0) + 1;
        return Promise.reject(new TypeError('Failed to fetch'));
      }
    } catch(_){}
    return of.apply(this, arguments);
  };
})();
"""

SAMPLE = r"""
(function(){
  var c = document.querySelector('.ssd-dp-content');
  var h = document.querySelector('.ssd-dp-updated');
  var t = document.querySelector('.ssd-toast');
  var a = document.querySelector('.ssd-dp-state.error');
  return JSON.stringify({
    cards: document.querySelectorAll('.ssd-scene-card').length,
    head: h ? h.textContent.replace(/\s+/g,' ').trim().slice(0,70) : null,
    err: a ? a.textContent.replace(/\s+/g,' ').trim().slice(0,90) : null,
    toast: t ? t.textContent.replace(/\s+/g,' ').trim().slice(0,80) : null,
    loading: (c ? c.innerText : '').replace(/\s+/g,' ').indexOf('加载中') >= 0,
    opFail: window.__opFail || 0,
    res: performance.getEntriesByType('resource')
      .filter(function(e){ return /assets\/(sync|discover)\.js/.test(e.name); })
      .map(function(e){ return e.name.split('/assets/')[1] + ' ' +
        Math.round(e.duration) + 'ms ts:' + e.transferSize; })
  });
})();
"""


HEAD = r"""
(function(){
  var u = document.querySelector('.ssd-dp-updated');
  if (!u) return JSON.stringify({no: 1});
  var b = document.querySelector('.ssd-dp-refresh');
  var r = u.getBoundingClientRect(), rb = b ? b.getBoundingClientRect() : null;
  return JSON.stringify({
    text: u.textContent,
    tip: (u.title || '').split('\n')[0],
    cw: u.clientWidth, sw: u.scrollWidth,
    cut: u.scrollWidth > u.clientWidth + 1,
    w: Math.round(r.width),
    sameRow: rb ? Math.abs(r.top - rb.top) < 8 : null
  });
})();
"""


def cli():
    c = CDPClient(port=9222, timeout=30)
    if not c.is_alive():
        raise SystemExit("CDP 不可用：先跑 start_chrome.py")
    try:
        c.ensure_page(url_contains="127.0.0.1:9999")
    except Exception:
        c.ensure_page()
    c.send("Page.enable")
    c.send("Network.enable")
    return c


def ev(c, js, await_=False, timeout=120):
    r = c.send("Runtime.evaluate", {"expression": js, "returnByValue": True,
                                    "awaitPromise": await_, "userGesture": True},
               timeout=timeout)
    if r.get("exceptionDetails"):
        return "JS_EXC " + json.dumps(r["exceptionDetails"], ensure_ascii=False)[:300]
    v = r.get("result", {}).get("value")
    return v if v is not None else "?"


def go(c, wait=6):
    c.send("Page.navigate", {"url": PAGE})
    time.sleep(wait)
    print("  ", ev(c, SAMPLE))


def net(c, offline=False, latency=0, kbps=-1):
    c.send("Network.emulateNetworkConditions", {
        "offline": offline, "latency": latency,
        "downloadThroughput": -1 if kbps < 0 else kbps * 1024 // 8,
        "uploadThroughput": -1 if kbps < 0 else kbps * 1024 // 8,
    })


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    cmd = (sys.argv[1] if len(sys.argv) > 1 else "").strip()
    c = cli()
    try:
        if cmd == "assets":
            print("第一次打开")
            go(c)
            print("第二次打开（同版本应 304 / ts:300；若仍是整份 KB 级，说明参数里带了时间戳）")
            go(c)
        elif cmd == "slow":
            net(c, latency=2000, kbps=1600)
            print("2s 延迟 / 1.6Mbps 下重载，每 3s 采一次（首卡出现时间 = 首屏体验）")
            c.send("Page.navigate", {"url": PAGE})
            for i in range(12):
                time.sleep(3)
                print("t+%02ds" % ((i + 1) * 3), ev(c, SAMPLE))
            net(c)
        elif cmd == "opfail":
            c.send("Page.addScriptToEvaluateOnNewDocument", {"source": PATCH_SRC})
            print("注入「只让插件通道失败」后打开（有镜像时应先出缓存 + 失败文案，而不是错误框）")
            go(c)
            print("再看 opFail 计数是否真的涨了（没涨 = 补丁没挂上，别急着解读）")
            print("  ", ev(c, "window.__opFail||0"))
        elif cmd == "narrow":
            # 页头状态文案在 481–560 这一段最容易把刷新按钮挤走：量文字宽度、
            # 是否被 ellipsis 截断、以及和刷新按钮是否还同一行。
            mode = sys.argv[2] if len(sys.argv) > 2 else ""
            if mode == "fail":
                c.send("Page.addScriptToEvaluateOnNewDocument", {"source": PATCH_SRC})
            for w in (1440, 520, 400):
                c.send("Emulation.setDeviceMetricsOverride", {
                    "width": w, "height": 900, "deviceScaleFactor": 1, "mobile": False})
                c.send("Page.navigate", {"url": PAGE})
                if mode in ("fail", "refresh"):
                    # 失败文案 / 「· 无新增」都只在「点刷新之后」才挂上页头；
                    # 打开页面走的是缓存的无声兜底
                    time.sleep(6)
                    ev(c, "(function(){var b=document.querySelector('.ssd-dp-refresh');"
                           "if(!b)return 'NO';b.click();return 'ok';})()")
                    # 失败是秒级返回；无新增要等刷新整轮跑完
                    time.sleep(9 if mode == "fail" else 14)
                else:
                    time.sleep(4)
                print("  %4dpx" % w, ev(c, HEAD))
            c.send("Emulation.clearDeviceMetricsOverride")
        elif cmd == "offline":
            net(c, offline=True)
            print("置离线后点主刷新")
            print("click:", ev(c, "(function(){var b=document.querySelector('.ssd-dp-refresh');"
                                   "if(!b)return 'NO';b.click();return 'ok';})()"))
            for i in range(3):
                time.sleep(1.5)
                print("t+%.1fs" % ((i + 1) * 1.5), ev(c, SAMPLE))
            net(c)
        else:
            print(__doc__)
            return 2
        return 0
    finally:
        try:
            net(c)
        except Exception:
            pass
        c.close()


if __name__ == "__main__":
    sys.exit(main())
