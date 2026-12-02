#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""measure_home_timeline.py —— 首页查询链路实测：请求时间线 + 每批参数 + 页头状态变化

为什么是 Python 而不是 page_eval.js：page_eval.py 写死了 127.0.0.1:9999，且不能在导航前
注入脚本。本脚本直接走 CDP：先把 fetch 钩子注册成「新文档初始化脚本」，再导航，
这样首屏第一发请求就能被记下来（含 variables 里的批大小 / per_page / page / sort）。

用法（9222 不在线时会自己起调试浏览器；落到 /login 会自动登录）：

    # 四种观察模式：各输出一条 JSON
    python stash-testkit/tests/stashDiscover/scripts/measure_home_timeline.py cold \
        --base http://192.168.3.190:9999 --settle 60
    python .../measure_home_timeline.py reload --base ... --settle 25
    python .../measure_home_timeline.py tab --base ... --tab trending --settle 12
    python .../measure_home_timeline.py click --base ... --text "累计热门" --settle 10

    # chain：一轮跑多个阶段，每个阶段清缓存后冷启动总览；逐阶段打印可读报告，
    # 全部阶段另存一份 JSON（--out）
    python .../measure_home_timeline.py chain --base http://192.168.3.190:9999 \
        --phases baseline,hold40,hold20,net2000 --out E:/Temp/chain.json

阶段名（--phases，逗号分隔）：
    baseline   不限速、不扣请求
    holdN      把发往源站的 queryScenes 请求扣住 N 秒再放行 —— 实测「超时 → 重试 → 判失败」
    netN       下载限速 N kbps —— 实测慢链路下一批要下多久

输出：
    samples   每 0.5s 的页头状态文字 + 卡片数
    reqs      每个 /graphql 请求：name / 发起与结束相对毫秒 / status / 批参数 / 耗时 /
              响应体字节数；queryScenes 另带 count、条数、单场景字段构成（fields）
    sig       按查询名聚合的次数
    chain 另有：console（[ssd] 警告）、held（被扣住的请求：扣住 → 放行的相对毫秒）
只读页面状态，不改库数据；cold / chain 会清插件缓存（IndexedDB ssdDiscoverCache + 场景缓存键）。
只打印主机名与计数，不打印任何密钥。
"""
import argparse
import json
import socket
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient, CDPError  # noqa: E402

HOOK = r"""
(() => {
  if (window.__ssdNet) return;
  const NB = s => new TextEncoder().encode(s).length;   // UTF-8 字节，不是字符数
  const recs = window.__ssdNet = [];
  window.__ssdT0 = performance.now();
  const orig = window.fetch;
  window.fetch = function (u, o) {
    const url = (typeof u === "string") ? u : ((u && u.url) || "");
    let q = "", vars = null;
    try { const j = JSON.parse((o && o.body) || "{}"); q = j.query || ""; vars = j.variables || null; } catch (e) {}
    // 带 variables 的写法是 query($input:…){queryScenes(…)}，老的 \s+(\w+) 抓不到名字
    let m = /query\s*\([^)]*\)\s*\{\s*(\w+)/.exec(q) || /(?:query|mutation)\s*\{\s*(\w+)/.exec(q)
         || /(?:query|mutation)\s+(\w+)/.exec(q);
    const inp = (vars && vars.input) || vars || {};
    let host = "";
    try { host = new URL(url, location.href).host; } catch (e) {}
    const rec = {
      url: url, host: host, name: m ? m[1] : (q ? q.slice(0, 24) : "(non-graphql) " + url.split("/").pop().slice(0, 20)),
      t0: performance.now(), t1: 0, status: 0, err: "", bytes: null, count: null, n: null,
      perf: inp && inp.performers && inp.performers.value ? inp.performers.value.length : null,
      studios: inp && inp.studios && inp.studios.value ? inp.studios.value.length : null,
      perPage: inp ? inp.per_page : null, page: inp ? inp.page : null, sort: inp ? inp.sort : null,
      date: inp && inp.date ? inp.date.value : null,
    };
    recs.push(rec);
    return orig.apply(this, arguments).then(
      r => {
        rec.t1 = performance.now(); rec.status = r.status;
        try { r.clone().text().then(t => {
          rec.bytes = NB(t);
          let d = null; try { d = JSON.parse(t); } catch (e) {}
          const q2 = d && d.data && d.data.queryScenes;
          if (!q2) return;
          const scenes = q2.scenes || [];
          rec.count = q2.count; rec.n = scenes.length;
          // 单场景字段构成（取前 80 条）+ 演员字段里 名字/性别/头像 各占多少
          const sc = scenes.slice(0, 80), keys = {};
          let tot = 0, perfTot = 0;
          const pf = { name: 0, gender: 0, images: 0, performers: 0, maxImgs: 0 };
          sc.forEach(s => {
            tot += NB(JSON.stringify(s));
            Object.keys(s).forEach(k => { keys[k] = (keys[k] || 0) + NB(JSON.stringify(s[k])); });
            (s.performers || []).forEach(x => {
              const p = x && x.performer; if (!p) return;
              const imgs = p.images || [];
              pf.performers++; perfTot++;
              pf.name += NB(p.name || ""); pf.gender += NB(p.gender || "");
              imgs.forEach(i => { pf.images += NB((i && i.url) || ""); });
              if (imgs.length > pf.maxImgs) pf.maxImgs = imgs.length;
            });
          });
          rec.fields = {
            perScene: Math.round(tot / sc.length), perfPerScene: Math.round(perfTot / sc.length),
            top: Object.keys(keys).map(k => [k, Math.round(keys[k] / sc.length)])
                    .sort((a, b) => b[1] - a[1]).slice(0, 6),
          };
          rec.pf = pf;
        }); } catch (e) {}
        return r;
      },
      e => { rec.t1 = performance.now(); rec.err = String(e); throw e; }
    );
  };
})();
"""

CLEAR_CACHE = r"""
(async () => {
  const out = { ls: 0, idb: "" };
  Object.keys(localStorage).forEach(k => {
    if (/^SSD:dp:.*\.(v5|v6|v7)$/.test(k) || /^binge\.source\./.test(k)) { localStorage.removeItem(k); out.ls++; }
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

DUMP = r"""
JSON.stringify((window.__ssdNet || []).map(r => ({
  url: r.url, host: r.host, name: r.name, t0: Math.round(r.t0), t1: Math.round(r.t1),
  ms: r.t1 ? Math.round(r.t1 - r.t0) : null,
  status: r.status, err: r.err, bytes: r.bytes, count: r.count, n: r.n,
  fields: r.fields, pf: r.pf,
  perf: r.perf, studios: r.studios, perPage: r.perPage, page: r.page, sort: r.sort, date: r.date,
})))
"""

PAGE_TEXT = r"""
(function(){var p=document.querySelector('.ssd-dp-page');return p?(p.innerText||'').replace(/\s+/g,' ').slice(0,260):'(no page)';})()
"""


class Pump(object):
    """带事件分发的 CDP 调用。cdp.py 的 send() 会把事件直接丢掉，拦截阶段不能用它。"""

    def __init__(self, cli, box_host):
        self.cli = cli
        self.handlers = {}
        self.held = []        # [release_at, requestId, info]
        self.held_log = []    # 只记被扣住的那些
        self.console = []
        self.box_host = box_host

    def on(self, method, fn):
        self.handlers.setdefault(method, []).append(fn)

    def dispatch(self, msg):
        method = msg.get("method")
        if not method:
            return
        for fn in self.handlers.get(method, ()):
            try:
                fn(msg.get("params") or {})
            except Exception as e:  # 处理器出错不能打断测量
                self.console.append((time.time(), "HANDLER-ERR %s" % str(e)[:120]))

    def tick(self):
        if not self.held:
            return
        now = time.time()
        for h in list(self.held):
            if h[0] <= now:
                try:
                    self.held.remove(h)  # 先摘掉再放行：放行会递归进 tick，避免重复 remove
                except ValueError:
                    continue
                info = h[2]
                info["releasedAt"] = round(now, 3)
                try:
                    self.call("Fetch.continueRequest", {"requestId": h[1]})
                except Exception as e:  # 页面已 abort：InterceptionId 失效
                    info["release_err"] = str(e)[:100]

    def call(self, method, params=None, timeout=10.0):
        self.cli._msg_id += 1
        cid = self.cli._msg_id
        self.cli.ws.send_text(json.dumps({"id": cid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while True:
            remain = deadline - time.time()
            if remain <= 0:
                raise CDPError("CDP 命令超时：%s" % method)
            try:
                raw = self.cli.ws.recv_text(timeout=min(remain, 0.25))
            except (socket.timeout, TimeoutError):
                self.tick()
                continue
            msg = json.loads(raw)
            self.tick()
            if msg.get("id") == cid:
                if "error" in msg:
                    raise CDPError("CDP %s 失败：%s" % (method, msg["error"]))
                return msg.get("result", {})
            self.dispatch(msg)

    def run(self, seconds, sample_every=0.5):
        """只收事件 + 定时采样，不发别的命令。"""
        end = time.time() + seconds
        samples = []
        next_sample = 0.0
        while time.time() < end:
            remain = end - time.time()
            try:
                raw = self.cli.ws.recv_text(timeout=min(0.2, max(remain, 0.01)))
            except (socket.timeout, TimeoutError):
                raw = None
            if raw:
                self.dispatch(json.loads(raw))
            self.tick()
            if time.time() >= next_sample:
                samples.append(self.sample())
                next_sample = time.time() + sample_every
        return samples

    def evaluate(self, expr, await_promise=False, timeout=10):
        res = self.call("Runtime.evaluate", {
            "expression": expr, "returnByValue": True,
            "awaitPromise": await_promise, "userGesture": True,
        }, timeout=timeout)
        if res.get("exceptionDetails"):
            raise CDPError(str(res["exceptionDetails"])[:200])
        return res["result"].get("value")

    def sample(self):
        try:
            return json.loads(self.evaluate(SAMPLE) or "{}")
        except Exception as e:
            return {"err": str(e)[:100]}

    # ---- 扣请求（holdN）----
    def start_intercept(self, hold_s):
        self.hold_s = hold_s
        self.call("Runtime.enable")
        # 只拦源站的 /graphql。写成 *host* 会把卡片里的源站图片也扣住，采样跟着被拖慢，
        # 看起来像页面卡了几秒
        self.call("Fetch.enable", {"patterns": [
            {"urlPattern": "*%s/graphql*" % self.box_host, "requestStage": "Request"}]})
        self.on("Fetch.requestPaused", self._on_paused)
        self.on("Runtime.consoleAPICalled", self._on_console)

    def _on_paused(self, p):
        req = p.get("request") or {}
        body = req.get("postData")
        hit = (body is not None and "queryScenes" in body)
        now = time.time()
        info = {"host": (req.get("url") or "").split("//", 1)[-1].split("/", 1)[0],
                "pausedAt": round(now, 3), "body": (body or "").replace("\n", " ")[:200]}
        if hit:
            self.held.append((now + self.hold_s, p["requestId"], info))
            self.held_log.append(info)
        else:
            self.held.append((now, p["requestId"], info))

    def _on_console(self, p):
        if p.get("type") not in ("warning", "error", "warn"):
            return
        txt = " ".join(str(a.get("value", a.get("description", ""))) for a in p.get("args", []))
        if "[ssd]" in txt or "[SSD]" in txt:
            self.console.append((round(time.time(), 3), txt[:160]))


def connect(port):
    """9222 不在线就用 stash_dev.py 起一个（登录凭据、启动参数都在那边，不在这里重复）。"""
    cli = CDPClient(port=port, timeout=10)
    if cli.is_alive():
        return cli
    cli.close()
    sys.path.insert(0, r"E:\stashAPP\devtools")
    import stash_dev as sd  # noqa: E402
    sd.ensure_browser(port)
    return CDPClient(port=port, timeout=10)


def login_if_needed(cli, base):
    if "/login" not in (cli.page_url() or ""):
        return
    sys.path.insert(0, r"E:\stashAPP\devtools")
    import stash_dev as sd  # noqa: E402
    value = sd.auto_login(base)
    if value:
        sd.inject_session(cli, base, value)


def dump_reqs(cli):
    return json.loads(cli.evaluate(DUMP).get("value") or "[]")


# ─── chain：多阶段冷启动 ────────────────────────────────────────────────────

def run_phase(cli, base, path, name, hold_s, net_kbps, settle, box_host):
    p = Pump(cli, box_host)
    p.call("Network.enable")
    p.call("Network.setCacheDisabled", {"cacheDisabled": True})
    p.call("Page.enable")   # 不先 enable，下面的初始化脚本不会注入
    p.call("Page.navigate", {"url": base + "/"})
    time.sleep(1.5)
    login_if_needed(cli, base)
    cleared = p.evaluate(CLEAR_CACHE, await_promise=True)
    time.sleep(0.5)
    p.call("Page.addScriptToEvaluateOnNewDocument", {"source": HOOK})
    if hold_s > 0:
        p.start_intercept(hold_s)
    if net_kbps > 0:
        p.call("Network.emulateNetworkConditions", {
            "offline": False, "latency": 40,
            "downloadThroughput": net_kbps * 1000 / 8, "uploadThroughput": 2000 * 1000 / 8})
    t_nav = time.time()
    p.call("Page.navigate", {"url": base + path})
    samples = p.run(settle)
    reqs = json.loads(p.evaluate(DUMP) or "[]")
    text = p.evaluate(PAGE_TEXT)
    if net_kbps > 0:
        try:
            p.call("Network.emulateNetworkConditions", {
                "offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
        except Exception:
            pass
    if hold_s > 0:
        try:
            p.call("Fetch.disable")
        except Exception:
            pass
    rel = lambda t: round((t - t_nav) * 1000)  # noqa: E731
    return {
        "phase": name, "hold_s": hold_s, "net_kbps": net_kbps, "settle": settle,
        "cleared": cleared, "page_text": text, "samples": samples, "reqs": reqs,
        "console": [[rel(t), txt] for t, txt in p.console],
        "held": [[rel(h["pausedAt"]), rel(h["releasedAt"]) if h.get("releasedAt") else None,
                  h["host"], h.get("release_err", "")[:40]] for h in p.held_log],
    }


def report(ph):
    print("=" * 90)
    if ph.get("error"):
        print("phase=%s ERROR %s" % (ph["phase"], ph["error"]))
        return
    print("phase=%s hold=%ss net=%skbps settle=%ss cleared=%s" % (
        ph["phase"], ph["hold_s"], ph["net_kbps"], ph["settle"], ph["cleared"]))
    qs = [r for r in ph["reqs"] if r["name"] == "queryScenes"]
    others = [r for r in ph["reqs"] if r["name"] != "queryScenes"]
    done = [r for r in qs if r["ms"] is not None]
    if done:
        ms = sorted(r["ms"] for r in done)
        by = sorted(r["bytes"] for r in done if r["bytes"] is not None)
        print("queryScenes: n=%d finished=%d  ms min/p50/max=%d/%d/%d  bytes min/p50/max=%s" % (
            len(qs), len(done), ms[0], ms[len(ms) // 2], ms[-1],
            ("%d/%d/%d" % (by[0], by[len(by) // 2], by[-1])) if by else "n/a"))
    print("%-6s %-6s %-6s %5s %-9s %-6s %-5s %-9s %-4s %-7s %s" % (
        "start", "end", "ms", "st", "bytes", "count", "n", "sort", "pg", "err", "host"))
    for r in sorted(qs, key=lambda r: r["t0"]):
        print("%-6d %-6d %-6s %5s %-9s %-6s %-5s %-9s %-4s %-7s %s" % (
            r["t0"], r["t1"], r["ms"], r["status"], r["bytes"],
            r.get("count"), r.get("n"), r["sort"], r["page"], (r["err"] or "")[:7], r["host"]))
        f, pf = r.get("fields"), r.get("pf")
        if f:
            print("       per-scene %dB, performers/scene %s, top fields %s" % (
                f["perScene"], f["perfPerScene"], ", ".join("%s %d" % (k, v) for k, v in f["top"])))
        if pf and pf["performers"]:
            print("       performers: name %dB, gender %dB, image urls %dB (max %s imgs each)" % (
                pf["name"], pf["gender"], pf["images"], pf["maxImgs"]))
    sg = {}
    for r in others:
        sg.setdefault("%s:%s" % (r["host"], r["name"][:28]), []).append(r["ms"])
    print("other requests by name:")
    for k, v in sorted(sg.items()):
        vv = [x for x in v if x is not None]
        print("   %-50s n=%d max=%s" % (k, len(v), max(vv) if vv else None))
    if ph["console"]:
        print("console [ssd]:")
        for t, txt in ph["console"]:
            print("   %7dms  %s" % (t, txt))
    if ph["held"]:
        print("held (paused → released, ms since nav):")
        for h in ph["held"]:
            print("   %7d → %-7s %-14s %s" % (h[0], h[1], h[2], h[3]))
    last = None
    print("status/cards changes:")
    for s in ph["samples"]:
        key = (s.get("status"), s.get("cards"))
        if key != last:
            print("   %6sms status=%r cards=%s" % (s.get("at"), s.get("status"), s.get("cards")))
            last = key
    print("page text @end: %s" % ph["page_text"])


def run_chain(a, cli):
    host = a.base.split("//", 1)[-1]
    try:
        cli.ensure_page(url_contains=host)
    except CDPError:  # 刚启动的浏览器还没有 Stash 标签页
        cli.ensure_page()
    out = []
    try:
        for name in [x.strip() for x in a.phases.split(",") if x.strip()]:
            kind, num = name.rstrip("0123456789."), name[len(name.rstrip("0123456789.")):]
            if kind not in ("baseline", "hold", "net") or (kind != "baseline" and not num):
                raise SystemExit("阶段名不认识：%s（baseline | holdN | netN）" % name)
            hold = float(num) if kind == "hold" else 0.0
            net = float(num) if kind == "net" else 0.0
            settle = a.settle or max(30.0, hold + 50.0)
            try:
                ph = run_phase(cli, a.base.rstrip("/"), a.path, name, hold, net, settle, a.box_host)
            except Exception as e:
                ph = {"phase": name, "hold_s": hold, "net_kbps": net,
                      "error": "EXC %s: %s" % (type(e).__name__, str(e)[:300])}
            out.append(ph)
            report(ph)
            sys.stdout.flush()
    finally:
        if a.out:
            with open(a.out, "w", encoding="utf-8") as f:
                json.dump(out, f, ensure_ascii=False, indent=1)
            print("saved: %s" % a.out)
        cli.close()


def run_observe(a, cli):
    host = a.base.split("//", 1)[-1]
    try:
        cli.ensure_page(url_contains=host)
    except Exception:
        cli.ensure_page()
    login_if_needed(cli, a.base)

    url = a.base.rstrip("/") + a.path
    if a.mode == "cold":
        cli.navigate(a.base + "/", timeout=30)
        time.sleep(1.0)
        print("CLEAR:", cli.evaluate(CLEAR_CACHE).get("value"), file=sys.stderr)
        cli.send("Page.enable", {})
        cli.send("Page.addScriptToEvaluateOnNewDocument", {"source": HOOK})
        cli.navigate(url, timeout=30)
    elif a.mode == "reload":
        cli.send("Page.enable", {})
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
    cli.close()


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["cold", "reload", "tab", "click", "chain"])
    ap.add_argument("--base", default="http://192.168.3.190:9999")
    ap.add_argument("--path", default="/plugins/stashDiscover?view=overview")
    ap.add_argument("--settle", type=float, default=0, help="观察模式默认 40；chain 0 = 自动 max(30, hold+50)")
    ap.add_argument("--tab", default="")
    ap.add_argument("--text", default="")
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--phases", default="baseline", help="chain：baseline | holdN | netN，逗号分隔")
    ap.add_argument("--box-host", default="javstash.org", help="chain：holdN 只扣这个源站主机的请求")
    ap.add_argument("--out", default="", help="chain：全部阶段的 JSON 落盘路径")
    a = ap.parse_args()
    if a.mode != "chain" and not a.settle:
        a.settle = 40.0

    try:
        cli = connect(a.port)
    except Exception as e:
        raise SystemExit("CDP %d 不可用：%s" % (a.port, str(e)[:200]))
    if a.mode == "chain":
        run_chain(a, cli)
    else:
        run_observe(a, cli)


if __name__ == "__main__":
    main()
