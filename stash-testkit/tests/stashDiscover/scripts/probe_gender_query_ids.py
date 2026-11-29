#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_gender_query_ids.py —— D16「性别不符的演员不进查询输入」。

做法：把发现页数据源切到目标 box → 同页注入 fetch hook → 清掉该源的 newScenes / linked
缓存 → 点一次刷新 → 读发往 box 的 queryScenes 请求体，看 performers.value 里还剩哪些 id。

判定：剩下的 id 数应等于「本地挂该源的演员数 − 性别不符的演员数」；日志里同时打本地
演员的性别分布，便于对账。

用法：
  python C:/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts/start_chrome.py --port 9222
  python probe_gender_query_ids.py --host stashdb.org
  # JAVStash 源几乎没有 MALE 演员，剪枝看不出差别；要验就跑 stashdb

副作用：临时改 SSD:dp:prefs.source（默认跑完还原）、清掉目标源的 newScenes/linked 缓存
（页面刷新会重建）、真发一轮源站查询。stashdb 缓存在本机会被重建，不影响 javastash。
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402

HOOK = r"""
(function(){
  if (window.__ssdHook) return 'already';
  window.__ssdHook = 1;
  window.__ssdReqs = [];
  var of = window.fetch;
  window.fetch = function(input, init){
    try{
      var u = (input && input.url) || String(input);
      var b = init && init.body;
      if (typeof b === 'string' && b.indexOf('performers') >= 0) {
        window.__ssdReqs.push({u: String(u).slice(0,90), b: b});
      }
    }catch(e){}
    return of.apply(this, arguments);
  };
  return 'hooked';
})()
"""

JS_READ = r"""
(async function(){
  var p = {};
  try { p = JSON.parse(localStorage.getItem('SSD:dp:prefs') || '{}'); } catch(e){}
  var boxes = [];
  try { boxes = await SSD.getStashBoxes(); } catch(e){}
  return { prefs: p, boxes: (boxes||[]).map(function(b){ return {endpoint: b.endpoint, name: b.name}; }) };
})()
"""

JS_SET_SRC = r"""
(function(ep){
  var p = {};
  try { p = JSON.parse(localStorage.getItem('SSD:dp:prefs') || '{}'); } catch(e){}
  p.source = ep;
  localStorage.setItem('SSD:dp:prefs', JSON.stringify(p));
  return p.source;
})(%s)
"""

JS_KICK = r"""
(function(host){
  var n = 0;
  Object.keys(localStorage).forEach(function(k){
    if (k.indexOf('SSD:dp:' + host + ':newScenes') === 0 ||
        k.indexOf('SSD:dp:' + host + ':linked') === 0) { localStorage.removeItem(k); n++; }
  });
  var btn = document.querySelector('.ssd-dp-refresh');
  if (!btn) return {cleared: n, click: 'no refresh btn'};
  btn.click();
  return {cleared: n, click: 'clicked'};
})(%s)
"""

JS_STAT = r"""
(function(){
  var reqs = window.__ssdReqs || [];
  return {
    total: reqs.length,
    reqs: reqs.map(function(r){
      var ids = [];
      try {
        var j = JSON.parse(r.b);
        var inp = (j.variables || {}).input || {};
        ids = (inp.performers || {}).value || [];
      } catch(e){}
      return { u: r.u, idCount: ids.length, ids: ids };
    }),
    cards: document.querySelectorAll('.ssd-scene-card').length,
  };
})()
"""


def local_gender_dist(host):
    """本地挂该源的演员性别分布（对账用）。"""
    cfg = r"E:\stashAPP\config.yml"
    if not os.path.isfile(cfg):
        return None
    m = re.search(r"^api_key:\s*(\S+)", open(cfg, encoding="utf-8").read(), re.M)
    if not m:
        return None
    q = "{findPerformers(filter:{per_page:-1}){performers{name gender stash_ids{endpoint}}}}"
    req = urllib.request.Request(
        "http://127.0.0.1:9999/graphql",
        data=json.dumps({"query": q}).encode(),
        headers={"Content-Type": "application/json", "ApiKey": m.group(1).strip().strip('"')},
    )
    try:
        ps = json.load(urllib.request.urlopen(req, timeout=90))["data"]["findPerformers"]["performers"]
    except Exception as e:
        return {"err": str(e)[:120]}
    out = {}
    for p in ps:
        for x in p.get("stash_ids") or []:
            if host in (x.get("endpoint") or ""):
                g = (p.get("gender") or "?").upper()
                out[g] = out.get(g, 0) + 1
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="stashdb.org")
    ap.add_argument("--wait", type=int, default=240)
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--keep-source", action="store_true", help="跑完不还原数据源")
    a = ap.parse_args()
    url = "http://127.0.0.1:9999/plugins/stashDiscover"

    print("本地挂 %s 的演员性别分布: %s" % (a.host, local_gender_dist(a.host)))

    cli = CDPClient(port=a.port, timeout=15)
    orig_src = None
    try:
        try:
            cli.ensure_page(url_contains="127.0.0.1:9999")
        except Exception:
            cli.ensure_page()
        cli.send("Emulation.setDeviceMetricsOverride",
                 {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})

        def ev(js, timeout=180):
            r = cli.send("Runtime.evaluate",
                         {"expression": js, "returnByValue": True, "awaitPromise": True,
                          "userGesture": True}, timeout=timeout)
            if r.get("exceptionDetails"):
                return {"_exc": str(r["exceptionDetails"])[:300]}
            return r.get("result", {}).get("value")

        cli.send("Page.navigate", {"url": url})
        time.sleep(9)
        info = ev(JS_READ) or {}
        orig_src = (info.get("prefs") or {}).get("source")
        boxes = info.get("boxes") or []
        tgt = next((b for b in boxes if a.host in (b.get("endpoint") or "")), None)
        print("当前 source =", orig_src)
        print("box 列表 =", [b.get("endpoint") for b in boxes])
        if not tgt:
            print("!! 没有匹配 --host 的 box，先确认 config.yml 里的 stash-box 配置")
            return

        if orig_src != tgt["endpoint"]:
            ev(JS_SET_SRC % json.dumps(tgt["endpoint"]))
            print("切到", tgt["endpoint"], "并重新加载")
            cli.send("Page.navigate", {"url": url})
            time.sleep(9)

        print("hook:", ev(HOOK))
        print("kick:", ev(JS_KICK % json.dumps(a.host)))

        t0 = time.time()
        st = None
        while time.time() - t0 < a.wait:
            time.sleep(5)
            st = ev(JS_STAT) or {}
            print("  +%3ds reqs=%s cards=%s" % (time.time() - t0, st.get("total"), st.get("cards")))
            if st.get("total"):
                break
        print("FINAL:", json.dumps(st, ensure_ascii=False, indent=1)[:3000])
    finally:
        if orig_src is not None and not a.keep_source:
            try:
                # 当前页仍与插件同源，直接写回；写不进再导航一次
                r = cli.send("Runtime.evaluate", {"expression": JS_SET_SRC % json.dumps(orig_src),
                                                  "returnByValue": True})
                if r.get("exceptionDetails"):
                    cli.send("Page.navigate", {"url": url})
                    time.sleep(6)
                    cli.send("Runtime.evaluate", {"expression": JS_SET_SRC % json.dumps(orig_src),
                                                  "returnByValue": True})
                print("已还原 source =", orig_src, "（刷新一次页面生效）")
            except Exception as e:
                print("还原 source 失败，请手动把 SSD:dp:prefs.source 改回:", orig_src, e)
        cli.close()


if __name__ == "__main__":
    main()
