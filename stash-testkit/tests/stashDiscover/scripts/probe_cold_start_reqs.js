// 首屏冷启动请求账：40s 内 /graphql 与插件后端各打了几次、按查询名聚合
// 跑法：先 clear_plugin_cache.js，再
//       python page_eval.py tests/stashDiscover/scripts/probe_cold_start_reqs.js \
//         --path "/plugins/stashDiscover" --settle 1 --timeout 300
// 用途：区分「首屏慢」是链路慢还是请求重复 —— 冷启动正常是 6 次左右 /graphql
//（configuration、stats、runPluginOperation、queryScenes×每个 box 一次），
// 同名查询次数明显大于数据源数量才是重复请求。
// 只挂 fetch 计数，不改请求。
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const seen = [];
  const orig = window.fetch;
  window.fetch = function (u, o) {
    const url = typeof u === "string" ? u : (u && u.url) || "";
    let body = "";
    try { body = (o && o.body) ? String(o.body) : ""; } catch (_) {}
    const tag = /\/graphql$/.test(url.split("?")[0]) ? "gql" : (/\/plugin\/stashDiscover/.test(url) ? "plugin" : "");
    if (tag) seen.push({ tag, at: Date.now(), body: body.slice(0, 160) });
    return orig.apply(this, arguments);
  };
  const t0 = Date.now();
  await wait(40000);
  const gql = seen.filter(s => s.tag === "gql");
  const sig = {};
  gql.forEach(s => {
    const m = /"(query|mutation)[^"]*?(\w+)\s*\(/.exec(s.body) || /"(query|mutation)\s*\{?\s*(\w+)/.exec(s.body);
    const key = m ? m[2] : s.body.slice(0, 40);
    sig[key] = (sig[key] || 0) + 1;
  });
  return {
    total: seen.length, gql: gql.length, plugin: seen.length - gql.length,
    firstAtMs: gql.length ? gql[0].at - t0 : null,
    lastAtMs: gql.length ? gql[gql.length - 1].at - t0 : null,
    sig,
  };
})()
