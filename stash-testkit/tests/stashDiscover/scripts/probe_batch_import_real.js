// 批量入库 · 真建库内场景（唯一会写 Stash 库的多选探针）
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_batch_import_real.js \
//         --path "/plugins/stashDiscover?view=latest" --settle 16 --timeout 280
// 流程：最新 tab + 网格 → 进多选 → 挑 2 条不带「在库中」徽章的片 → 点「入库」→ 等汇总 toast
//       → 按 stash_id 端点回查库（确认 title / 演员 / 工作室）→ sceneDestroy 删掉这两条
// 断言：汇总 toast 形如 ✓2!0✕0、库计数 +2、两条都能按 stash_id 命中且元数据挂上、删完计数回原值
// **会写库**：真建 2 条场景（含演员 / 工作室 / 标签 / 封面），结束时删场景。
// 注意：演员与工作室**不删**——同源已存在的会复用，新建的会留在库里（count 会涨）。
// 坑：findScenes 的第二组参数是 scene_filter（写进 filter 会报 stash_id_endpoint 未定义），
//     stash_id_endpoint 必须带 modifier:EQUALS，变量类型要 String!；
//     sceneDestroy 清封面 blob 偶尔失败，必须重试。
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const gql = (q, v) => SSD.callGQL(q, v);
  const cards = () => Array.from(document.querySelectorAll(".ssd-dp-content .scene-card"));
  const toastText = () => { const t = document.querySelector(".ssd-toast"); return t ? (t.textContent || "").trim().slice(0, 120) : ""; };
  const cnt = async () => (((await gql("query{findScenes(filter:{per_page:1}){count}}")) || {}).findScenes || {}).count || 0;
  const perfCnt = async () => (((await gql("query{findPerformers(filter:{per_page:1}){count}}")) || {}).findPerformers || {}).count || 0;

  out.countBefore = await cnt();
  out.perfBefore = await perfCnt();
  if (!window.SSD || !SSD.planSceneImport) return { ok: false, hint: "入库组件未加载" };

  const gridBtn = document.querySelectorAll(".ssd-dp-viewtoggle button")[0];
  if (gridBtn && !gridBtn.classList.contains("on")) { gridBtn.click(); await wait(1300); }
  const latestTab = Array.from(document.querySelectorAll(".ssd-dp-tab")).find(b => b.dataset.view === "latest");
  if (latestTab && !latestTab.classList.contains("on")) { latestTab.click(); await wait(3000); }

  const selBtn = document.querySelector(".ssd-dp-selbtn");
  if (!selBtn) return { ok: false, hint: "没有多选入口" };
  if (!document.querySelector(".ssd-dp-toolbar").classList.contains("is-selecting")) { selBtn.click(); await wait(500); }

  const pool = cards().filter(c => !c.querySelector(".ssd-overlay-owned") && c.__ssdItem && c.__ssdItem.scene);
  out.poolSize = pool.length;
  if (pool.length < 2) return { ok: false, hint: "不在库的片不足 2 条，换个 tab 或翻页" };
  const picks = pool.slice(0, 2);
  for (const c of picks) { c.click(); await wait(250); }
  const targets = picks.map(c => ({
    id: String(c.__ssdItem.scene.id),
    code: c.__ssdItem.scene.code || "",
    title: (c.__ssdItem.scene.title || "").slice(0, 40),
    endpoint: c.__ssdItem.endpoint || "",
  }));
  out.targets = targets;
  out.selCount = (document.querySelector(".ssd-dp-selcount") || {}).textContent || "";

  const importBtn = Array.from(document.querySelectorAll(".ssd-dp-selact")).find(b => /入库|Import/.test(b.textContent));
  out.importBtnFound = !!importBtn && !importBtn.disabled;
  if (!importBtn) return out;
  importBtn.click();

  // 串行入库（演员建档 + sceneCreate，实测 5–20s）：盯汇总 toast
  const t0 = Date.now();
  let lastProg = "";
  while (Date.now() - t0 < 120000) {
    await wait(1000);
    const bar = document.querySelector(".ssd-dp-selbar");
    const prog = bar ? (bar.textContent || "").trim().slice(0, 40) : "";
    if (prog) lastProg = prog;
    const tt = toastText();
    if (tt && /✓|✕|!/.test(tt)) { out.toast = tt; break; }
    if (!document.querySelector(".ssd-dp-toolbar").classList.contains("is-selecting") && tt) { out.toast = tt; break; }
  }
  out.elapsedMs = Date.now() - t0;
  out.lastProgress = lastProg;
  await wait(2500);

  out.countAfter = await cnt();
  out.perfAfter = await perfCnt();
  out.countDelta = out.countAfter - out.countBefore;
  out.perfDelta = out.perfAfter - out.perfBefore;

  const found = [];
  for (const t of targets) {
    let r = null;
    try {
      r = await gql("query($ep:String!,$sid:String!){findScenes(scene_filter:{stash_id_endpoint:{endpoint:$ep,stash_id:$sid,modifier:EQUALS}}){scenes{id title code performers{id name} studio{id name}}}}", { ep: t.endpoint, sid: t.id });
    } catch (e) { out.gqlErr = String((e && e.message) || e).slice(0, 120); }
    const sc = ((r || {}).findScenes || {}).scenes || [];
    found.push({
      code: t.code, hit: sc.length, libId: sc[0] ? sc[0].id : "",
      title: sc[0] ? String(sc[0].title || "").slice(0, 40) : "",
      performers: sc[0] ? (sc[0].performers || []).map(p => p.name) : [],
      studio: sc[0] ? ((sc[0].studio || {}).name || "") : "",
    });
  }
  out.found = found;
  out.allHit = found.every(f => f.hit === 1);

  // 清理：sceneDestroy 会顺手清封面 blob，偶尔报 "deleting from filesystem ... marking" 而失败，必须重试
  const destroyed = [];
  for (const f of found) {
    if (!f.libId) continue;
    let done = false;
    for (let i = 0; i < 5 && !done; i++) {
      try { await gql("mutation($id:ID!){sceneDestroy(input:{id:$id})}", { id: f.libId }); done = true; destroyed.push(f.libId); }
      catch (e) { out.destroyErr = String((e && e.message) || e).slice(-140); await wait(1500); }
    }
    if (!done) out.destroyFailed = (out.destroyFailed || []).concat(f.libId);
    await wait(400);
  }
  out.destroyed = destroyed;
  await wait(1500);
  out.countRestored = await cnt();
  out.restored = out.countRestored === out.countBefore;

  out.ok = !!(out.importBtnFound && out.allHit && out.countDelta >= 2 && out.restored && !errs.length);
  return out;
})()
