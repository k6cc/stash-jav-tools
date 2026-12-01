// 首屏冷启动：页头状态文案 vs 总览各模块状态的时间线
// 跑法：先 clear_plugin_cache.js 清缓存，再
//       python page_eval.py tests/stashDiscover/scripts/probe_cold_start_status.js \
//         --path "/plugins/stashDiscover" --settle 1 --timeout 300
// 输出：每次变化一条 {t 秒, 状态文案 || 模块状态}；模块状态 okN=有 N 张卡 / skel=骨架 /
//       ERR(文案)=错误框 / empty=空。用来抓这两类问题：
//   · 冷启动头几秒页头空白（没有「加载中 n/N」）——只清了 `_dp.refreshing` 才会显示进度
//   · 页头已经「刚刚更新」而 latest / preview 还是骨架 —— `fetchedAt` 取 max，任一数据集
//     落地就盖章，不等整视图
// 会写数据：只挂一个 fetch 计数器（不拦截），另起 clear_plugin_cache.js 才是真清缓存
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const upd = () => { const e = document.querySelector(".ssd-dp-updated"); return e ? (e.textContent || "").trim() : "(no .ssd-dp-updated)"; };
  const modules = () => Array.from(document.querySelectorAll(".ssd-dp-sec[data-mod]")).map(s => {
    const mod = s.getAttribute("data-mod");
    const hasSkel = !!s.querySelector(".ssd-dp-skel, .ssd-skel, [class*=skel]");
    const errBox = s.querySelector(".ssd-dp-state");
    const errTxt = errBox ? (errBox.textContent || "").trim().slice(0, 20) : "";
    const cards = s.querySelectorAll(".ssd-scene-card, .ssd-dp-mini, .ssd-scene-table tbody tr").length;
    return mod + ":" + (errTxt ? "ERR(" + errTxt + ")" : cards ? "ok" + cards : hasSkel ? "skel" : "empty");
  });
  const samples = [];
  const t0 = Date.now();
  let last = "";
  while (Date.now() - t0 < 40000) {
    const line = upd() + " || " + modules().join(" ");
    if (line !== last) { samples.push({ t: Math.round((Date.now() - t0) / 100) / 10, s: line.slice(0, 220) }); last = line; }
    await wait(400);
  }
  return { samples };
})()
