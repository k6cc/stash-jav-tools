#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_costar_avatar_batch.py —— 「共同出演」头像能不能一条请求补齐（源站能力实测）

背景：latest 批量查询已不带演员头像，共同出演模块（上限 96 位）的卡片头像要另外取。
源站没有「按一批 ID 查演员」的入口（PerformerQueryInput 无 ids），但 GraphQL 允许在
一条查询里用别名写 N 个 findPerformer —— 本脚本量的就是这条路：源站收不收、多大、多快，
对照「一张卡一条请求、300ms 派发一条、并发 3」（插件限速器的口径）。

每个规模 N 量三件事：
    single   N 条 findPerformer（与插件逐卡补头像同口径）→ 总墙钟、总字节
    alias    1 条查询、N 个别名 findPerformer → 状态码、耗时、字节、取到几位
    alias+坏  alias 里混 1 个不存在的 ID → 整条失败还是只坏一位（决定实现要不要兜底）

请求在调试浏览器的页面上下文里发（源站对脚本类 UA 直接回 403，只能走浏览器）；
页签停在 Stash 首页，不进插件页，免得插件自己的请求混进来。

用法（只读：查 Stash 配置拿源站地址与密钥、查源站演员 ID 与头像，不写任何数据）：
    python stash-testkit/tests/stashDiscover/scripts/probe_costar_avatar_batch.py
    python .../probe_costar_avatar_batch.py --base http://192.168.3.190:9999 --sizes 12,48,96,192
    python .../probe_costar_avatar_batch.py --ids-file ids.txt --repeat 5 --out E:/Temp/costar.json
    python .../probe_costar_avatar_batch.py --sizes 96 --skip-single     # 只量别名一条

注意：逐条对照会真的打 N×repeat 条请求。2026-12-02 实测连续打到约 250 条（约 75 秒）后源站整体拒绝
（之后几分钟内所有请求都 Failed to fetch，包括别名那条），约 10 分钟后恢复。量 96 以上加 --skip-single。

演员 ID 默认取源站 queryPerformers 的前 max(sizes) 位；--ids-file 一行一个 ID 可换成真实共演者。
只打印主机名、计数、字节与耗时，不打印密钥。
"""
import argparse
import json
import sys
import time

sys.path.insert(0, r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts")
from cdp import CDPClient, CDPError  # noqa: E402

JS = r"""
async function (cfg) {
  const NB = s => new TextEncoder().encode(s).length;   // UTF-8 字节，不是字符数
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function gql(query, variables) {
    const t0 = performance.now();
    try {
      const r = await fetch(cfg.endpoint, { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", ApiKey: cfg.apiKey },
        body: JSON.stringify({ query: query, variables: variables }) });
      const t = await r.text();
      let body = null; try { body = JSON.parse(t); } catch (e) {}
      return { status: r.status, ms: Math.round(performance.now() - t0), bytes: NB(t), body: body,
               err: body ? "" : "non-json " + t.slice(0, 60) };
    } catch (e) {
      return { status: 0, ms: Math.round(performance.now() - t0), bytes: 0, body: null, err: String(e).slice(0, 80) };
    }
  }
  // 与插件 createRateLimiter(3, 300) 同口径：每 300ms 派发一条、最多 3 条在途
  function limited(jobs) {
    return new Promise(resolve => {
      const out = new Array(jobs.length); let i = 0, active = 0, last = 0, done = 0;
      function dispatch() {
        if (i >= jobs.length && !active) return resolve(out);
        if (i >= jobs.length || active >= 3) return;
        const wait = Math.max(0, last + 300 - performance.now());
        if (wait > 0) return setTimeout(dispatch, wait);
        const k = i++; active++; last = performance.now();
        jobs[k]().then(r => { out[k] = r; }, e => { out[k] = { status: 0, err: String(e).slice(0, 60) }; })
          .then(() => { active--; done++; dispatch(); });
        setTimeout(dispatch, 300);
      }
      dispatch();
    });
  }
  const PF = "id images{url}";
  const stats = values => {
    const ok = values.filter(Boolean), imgs = ok.map(v => (v.images || []).length);
    return { found: ok.length, missing: values.length - ok.length,
             imgsPer: imgs.length ? Math.round(imgs.reduce((a, b) => a + b, 0) / imgs.length * 10) / 10 : 0,
             maxImgs: imgs.length ? Math.max(...imgs) : 0, withImage: imgs.filter(n => n).length };
  };
  // 每位演员的响应字节（取别名结果前 N 位算平均）
  const perPerfBytes = values => {
    const ok = values.filter(Boolean); if (!ok.length) return 0;
    return Math.round(ok.reduce((a, v) => a + NB(JSON.stringify(v)) + 6, 0) / ok.length);
  };

  const bad = "00000000-dead-beef-0000-000000000000";
  const res = { sizes: [] };
  for (const n of cfg.sizes) {
    const ids = cfg.ids.slice(0, n);
    // 逐条口径会真的打 N×repeat 条请求：源站对短时间内的几百条请求会整体拒绝（见脚本头），
    // 量大规模时加 --skip-single
    const singles = [];
    for (let k = 0; k < (cfg.skipSingle ? 0 : cfg.repeat); k++) {
      const t0 = performance.now();
      const rs = await limited(ids.map(id => () => gql("query($id:ID!){findPerformer(id:$id){" + PF + "}}", { id: id })));
      const ms = rs.map(r => r.ms).sort((a, b) => a - b);
      const ok = rs.filter(r => r.status === 200 && r.body && r.body.data);
      singles.push({ wallMs: Math.round(performance.now() - t0), n: rs.length, ok: ok.length,
        bytes: rs.reduce((a, r) => a + r.bytes, 0), reqMsMin: ms[0], reqMsP50: ms[ms.length >> 1], reqMsMax: ms[ms.length - 1],
        found: ok.filter(r => r.body.data.findPerformer).length,
        errs: [...new Set(rs.filter(r => r.err || r.status !== 200).map(r => (r.status + " " + (r.err || (r.body && r.body.errors || [{}])[0].message || "")).slice(0, 60)))] });
    }
    const q = "query{" + ids.map((id, i) => "p" + i + ':findPerformer(id:"' + id + '"){' + PF + "}").join(" ") + "}";
    const aliases = [];
    for (let k = 0; k < cfg.repeat; k++) {
      const r = await gql(q);
      const d = (r.body && r.body.data) || {};
      const values = ids.map((_, i) => d["p" + i]);
      aliases.push(Object.assign({ status: r.status, ms: r.ms, bytes: r.bytes, reqBodyBytes: NB(q),
        errors: ((r.body && r.body.errors) || []).map(e => String(e.message).slice(0, 160)),
        perPerfBytes: perPerfBytes(values) }, stats(values), { err: r.err }));
    }
    const idsBad = ids.slice(0, -1).concat([bad]);
    const qb = "query{" + idsBad.map((id, i) => "p" + i + ':findPerformer(id:"' + id + '"){' + PF + "}").join(" ") + "}";
    const rb = await gql(qb);
    const db = (rb.body && rb.body.data) || {};
    const aliasBad = Object.assign({ status: rb.status, ms: rb.ms, bytes: rb.bytes,
      errors: ((rb.body && rb.body.errors) || []).map(e => String(e.message).slice(0, 160)) },
      stats(idsBad.map((_, i) => db["p" + i])), { err: rb.err });
    res.sizes.push({ n: n, single: singles, alias: aliases, aliasBad: aliasBad });
  }
  return JSON.stringify(res);
}
"""


def ev(cli, expr, timeout=60):
    """awaitPromise 版的 evaluate（cdp.py 的 evaluate 不等 Promise）。"""
    res = cli.send("Runtime.evaluate", {
        "expression": expr, "returnByValue": True, "awaitPromise": True, "userGesture": True},
        timeout=timeout)
    if res.get("exceptionDetails"):
        exc = res["exceptionDetails"]
        raise CDPError("JS 执行异常：%s" % (exc.get("exception", {}).get("description") or exc.get("text")))
    return res.get("result", {}).get("value")


def ensure_stash_page(cli, base):
    """页签停在 Stash 首页（同源才能查配置；不进插件页，免得插件自己的请求混进来）。"""
    from measure_home_timeline import login_if_needed
    host = base.split("//", 1)[-1]
    try:
        cli.ensure_page(url_contains=host)
    except CDPError:  # 刚启动的浏览器还没有 Stash 标签页
        cli.ensure_page()
    login_if_needed(cli, base)
    if host not in (cli.page_url() or ""):
        cli.navigate(base + "/", timeout=30)
        time.sleep(1.5)
        login_if_needed(cli, base)


def stash_boxes(cli):
    """Stash 配置里的 stash-box（含密钥，只在内存里用，不打印）。"""
    return json.loads(ev(cli,
        "(async()=>{const r=await fetch('/graphql',{method:'POST',"
        "headers:{'Content-Type':'application/json'},"
        "body:JSON.stringify({query:'{configuration{general{stashBoxes{name endpoint api_key}}}}'})});"
        "return JSON.stringify((await r.json()).data.configuration.general.stashBoxes);})()") or "[]")


def box_cfg(box, repeat, sizes, skip_single=False):
    return {"endpoint": box["endpoint"], "apiKey": box.get("api_key") or "", "sizes": sizes, "repeat": repeat,
            "skipSingle": skip_single}


def report(res, repeat):
    for row in res["sizes"]:
        n = row["n"]
        print("=" * 88)
        print("N=%d" % n)
        for s in row["single"]:
            print("  single  wall=%dms ok=%d/%d found=%d bytes=%d reqMs min/p50/max=%d/%d/%d errs=%s" % (
                s["wallMs"], s["ok"], s["n"], s["found"], s["bytes"],
                s["reqMsMin"], s["reqMsP50"], s["reqMsMax"], s["errs"]))
        for s in row["alias"]:
            print("  alias   status=%s ms=%d bytes=%d (query %dB) found=%d missing=%d imgs/perf=%.1f max=%d "
                  "no-image=%d per-perf=%dB errors=%s" % (
                      s["status"], s["ms"], s["bytes"], s["reqBodyBytes"], s["found"], s["missing"],
                      s["imgsPer"], s["maxImgs"], s["found"] - s["withImage"], s["perPerfBytes"],
                      s["errors"] or s["err"]))
        b = row["aliasBad"]
        print("  alias+1 坏 ID: status=%s found=%d/%d errors=%s" % (
            b["status"], b["found"], n - 1, b["errors"] or b["err"]))
        if row["alias"] and row["single"]:
            s, al = row["single"][0], row["alias"][0]
            print("  对比: 逐条 %dms / %d 次  →  别名 %dms / 1 次（字节 %d → %d）" % (
                s["wallMs"], s["n"], al["ms"], s["bytes"], al["bytes"]))


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:9999")
    ap.add_argument("--host", default="javstash.org", help="匹配 stash-box endpoint 的主机名")
    ap.add_argument("--sizes", default="12,48,96", help="每轮的演员数，逗号分隔")
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--ids-file", default="", help="一行一个源站演员 ID；不给就取源站前 max(sizes) 位")
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--out", default="")
    ap.add_argument("--skip-single", action="store_true", help="不跑逐条对照（大规模逐条会被源站整体拒绝）")
    a = ap.parse_args()

    from measure_home_timeline import connect, login_if_needed
    try:
        cli = connect(a.port)
    except Exception as e:
        raise SystemExit("CDP %d 不可用：%s" % (a.port, str(e)[:200]))
    try:
        host = a.base.split("//", 1)[-1]
        ensure_stash_page(cli, a.base)

        box = next((b for b in stash_boxes(cli) if a.host in (b.get("endpoint") or "")), None)
        if not box:
            raise SystemExit("Stash 配置里没有主机名含 %s 的 stash-box" % a.host)
        sizes = sorted({int(x) for x in a.sizes.split(",") if x.strip()})
        cfg = box_cfg(box, a.repeat, sizes, a.skip_single)   # 含密钥：只作为页面调用的参数，不落盘、不打印
        print("stash=%s box=%s(%s) sizes=%s repeat=%d" % (
            host, box.get("name"), a.host, sizes, a.repeat))

        if a.ids_file:
            cfg["ids"] = [ln.strip() for ln in open(a.ids_file, encoding="utf-8") if ln.strip()]
        else:
            got = json.loads(ev(cli,
                "(async(c)=>{const r=await fetch(c.endpoint,{method:'POST',redirect:'error',"
                "headers:{'Content-Type':'application/json',ApiKey:c.apiKey},"
                "body:JSON.stringify({query:'{queryPerformers(input:{page:1,per_page:%d}){performers{id}}}'})});"
                "const j=await r.json();return JSON.stringify({status:r.status,"
                "ids:((((j.data||{}).queryPerformers||{}).performers)||[]).map(p=>p.id),errors:(j.errors||[])});})"
                "(%s)" % (max(sizes), json.dumps(cfg))) or "{}")
            cfg["ids"] = got.get("ids") or []
            print("queryPerformers: status=%s errors=%s" % (got.get("status"), str(got.get("errors"))[:200]))
        print("ids=%d (来源: %s)" % (len(cfg["ids"]), a.ids_file or "源站 queryPerformers 前几位"))
        if len(cfg["ids"]) < max(sizes):
            raise SystemExit("只拿到 %d 个演员 ID，不够 max(sizes)=%d" % (len(cfg["ids"]), max(sizes)))

        t0 = time.time()
        res = json.loads(ev(cli, "(%s)(%s)" % (JS, json.dumps(cfg)), timeout=900))
        report(res, a.repeat)
        print("total: %ds" % round(time.time() - t0))
        if a.out:
            with open(a.out, "w", encoding="utf-8") as f:
                json.dump(res, f, ensure_ascii=False, indent=1)
            print("saved: %s" % a.out)
    finally:
        cli.close()


if __name__ == "__main__":
    main()
