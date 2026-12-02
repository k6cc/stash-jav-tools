#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""measure_home_timeline.py —— 首页查询链路实测：请求时间线 + 每批参数 + 页头状态变化

为什么是 Python 而不是 page_eval.js：page_eval.py 写死了 127.0.0.1:9999，且不能在导航前
注入脚本。本脚本直接走 CDP：先把 fetch 钩子注册成「新文档初始化脚本」，再导航，
这样首屏第一发请求就能被记下来（含 variables 里的批大小 / per_page / page / sort）。

用法（先确保 9222 调试浏览器在线并已登录目标库）：
    python stash-testkit/tests/stashDiscover/scripts/measure_home_timeline.py cold \
        --base http://192.168.3.190:9999 --settle 60
    python .../measure_home_timeline.py reload --base ... --settle 25
    python .../measure_home_timeline.py tab --base ... --tab trending --settle 12
    python .../measure_home_timeline.py click --base ... --text "累计热门" --settle 10

输出：一条 JSON，含
    samples   每 0.5s 的页头状态文字 + 已发请求数 + 卡片数
    reqs      每个 /graphql 请求：name / 发起与结束相对毫秒 / status / 批参数 / 耗时
    sig       按查询名聚合的次数
只读页面状态，不改库数据；cold 模式会清插件缓存（IndexedDB ssdDiscoverCache + 场景缓存键）。
"""
import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient  # noqa: E402

HOOK = r"""
(() => {
  if (window.__ssdNet) return;
  const recs = window.__ssdNet = [];
  window.__ssdT0 = performance.now();
  const orig = window.fetch;
  window.fetch = function (u, o) {
    const url = (typeof u === "string") ? u : ((u && u.url) || "");
    let q = "", vars = null;
    try { const j = JSON.parse((o && o.body) || "{}"); q = j.query || ""; vars = j.variables || null; } catch (e) {}
    const m = /(?:query|mutation)\s+(\w+)/.exec(q);
    const inp = (vars && vars.input) || vars || {};
    const rec = {
      url: url, name: m ? m[1] : (q ? q.slice(0, 24) : ""),
      t0: performance.now(), t1: 0, status: 0, err: "",
      perf: inp && inp.performers && inp.performers.value ? inp.performers.value.length : null,
      perPage: inp ? inp.per_page : null,
      page: inp ? inp.page : null,
      sort: inp ? inp.sort : null,
      date: inp && inp.date ? inp.date.value : null,
      ids: inp && inp.performers && inp.performers.value ? inp.performers.value.slice(0, 2).join(",") : null,
    };
    recs.push(rec);
    return orig.apply(this, arguments).then(
      r => { rec.t1 = performance.now(); rec.status = r.status; return r; },
      e => { rec.t1 = performance.now(); rec.err = String(e); throw e; }
    );
  };
})();
"""

CLEAR_CACHE = r"""
(async () => {
  const out = { ls: 0, idb: "" };
  Object.keys(localStorage).forEach(k => {
    if (/^SSD:dp:.*\.(v5|v6)$/.test(k) || /^binge\.source\./.test(k)) { localStorage.removeItem(k); out.ls++; }
  });
  out.idb = await new Promise(res => {
    const req = indexedDB.open("ssdDiscoverCache");
    req.onerror = () => res("open-error");
    req.onsuccess = () => {
      const db = req.result;
      const stores = Array.from(db.objectStoreNames);
      if (!stores.length) { db.close(); return res("no-stores"); }
      const tx = db.transaction(stores, "readwrite");
      stores.forEach(s => tx.objectStore(s).clear());
      tx.oncomplete = () => { db.close(); res("cleared:" + stores.join(",")); };
      tx.onerror = () => { db.close(); res("tx-error"); };
    };
  });
  return JSON.stringify(out);
})()
"""

SAMPLE = r"""
JSON.stringify({
  at: Math.round(performance.now()),
  status: (document.querySelector(".ssd-dp-updated") || {}).textContent || "",
  reqs: (window.__ssdNet || []).length,
  cards: document.querySelectorAll(".ssd-scene-card").length,
})
"""


def dump_reqs(cli):
    expr = r"""
JSON.stringify((window.__ssdNet || []).map(r => ({
  url: r.url, name: r.name, t0: Math.round(r.t0), t1: Math.round(r.t1),
  ms: r.t1 ? Math.round(r.t1 - r.t0) : null,
  status: r.status, err: r.err,
  perf: r.perf, perPage: r.perPage, page: r.page, sort: r.sort, date: r.date,
})))
"""
    raw = cli.evaluate(expr).get("value") or "[]"
    return json.loads(raw)


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["cold", "reload", "tab", "click"])
    ap.add_argument("--base", default="http://192.168.3.190:9999")
    ap.add_argument("--path", default="/plugins/stashDiscover?view=overview")
    ap.add_argument("--settle", type=float, default=40.0)
    ap.add_argument("--tab", default="")
    ap.add_argument("--text", default="")
    ap.add_argument("--port", type=int, default=9222)
    a = ap.parse_args()

    cli = CDPClient(port=a.port, timeout=10)
    if not cli.is_alive():
        raise SystemExit("CDP %d 不可用：先跑 start_chrome.py --port %d" % (a.port, a.port))
    host = a.base.split("//", 1)[-1]
    try:
        cli.ensure_page(url_contains=host)
    except Exception:
        cli.ensure_page()

    url = a.base.rstrip("/") + a.path
    if a.mode == "cold":
        cli.navigate(a.base + "/", timeout=30)
        time.sleep(1.0)
        print("CLEAR:", cli.evaluate(CLEAR_CACHE).get("value"), file=sys.stderr)
        cli.send("Page.addScriptToEvaluateOnNewDocument", {"source": HOOK})
        cli.navigate(url, timeout=30)
    elif a.mode == "reload":
        cli.send("Page.addScriptToEvaluateOnNewDocument", {"source": HOOK})
        cli.navigate(url, timeout=30)
    elif a.mode == "tab":
        # 已在页面上：直接点 tab（data-view）
        r = cli.evaluate(
            "(function(v){var b=document.querySelector('.ssd-dp-tab[data-view=\"%s\"]');"
            "if(!b)return 'NOT_FOUND';b.click();return 'OK';})(%s)" % (a.tab, json.dumps(a.tab))
        ).get("value")
        print("TAB:", r, file=sys.stderr)
    else:
        r = cli.evaluate(
            "(function(t){var els=[].slice.call(document.querySelectorAll('button,a,span,div'));"
            "var el=els.filter(function(e){return e.textContent.trim()===t && e.offsetParent!==null;})[0];"
            "if(!el)return 'NOT_FOUND';el.click();return 'OK:'+el.tagName;})(%s)" % json.dumps(a.text)
        ).get("value")
        print("CLICK:", r, file=sys.stderr)

    t0 = time.time()
    samples = []
    while time.time() - t0 < a.settle:
        try:
            s = json.loads(cli.evaluate(SAMPLE).get("value") or "{}")
            samples.append(s)
        except Exception as e:
            samples.append({"err": str(e)})
        time.sleep(0.5)

    reqs = dump_reqs(cli)
    sig = {}
    for r in reqs:
        sig[r["name"]] = sig.get(r["name"], 0) + 1
    out = {
        "mode": a.mode, "url": url, "settle": a.settle,
        "samples": samples, "sig": sig, "reqs": reqs,
    }
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()

