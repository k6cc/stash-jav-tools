// 关注页顺序快照：页内读完一组不重排，重进关注页（点 tab / 重载）才按读状态重排
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_order_freeze.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --timeout 260
// 判据：ok=true —— ①挑中的组读完会「按名称换位」（否则冻结住了也证明不了什么）
//       ②读完后强行重渲染，组序逐位不变 ③点「关注」tab 后该组落到算出来的已读档位次
// 会写数据：把选中那一组的未读全部标已读（reset_read_marks.py 可还原）
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const grpEl = id => document.querySelector('.ssd-dp-fgrp[data-stash-id="' + id + '"]');
  const ids = () => Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(g => g.getAttribute("data-stash-id"));
  const nameOf = id => ((grpEl(id).querySelector(".ssd-dp-fgrp-name") || grpEl(id).querySelector(".ssd-dp-fgrp-info") || {}).textContent || "").trim().slice(0, 10);
  const subOf = id => ((grpEl(id).querySelector(".ssd-dp-mini-sub") || {}).textContent || "").trim();
  const num = (s, re) => { const m = (s || "").match(re); return m ? +m[1] : null; };
  const openGrp = async id => {
    if (!grpEl(id).querySelector(".ssd-dp-fgrp-body")) {
      grpEl(id).querySelector(".ssd-dp-fgrp-head").click();
      await wait(1300);
    }
  };
  const cardsIn = id => Array.from(grpEl(id).querySelectorAll(".ssd-scene-card"));

  const btns = document.querySelectorAll(".ssd-dp-viewtoggle button");
  if (!btns[0].classList.contains("on")) { btns[0].click(); await wait(1300); }

  const before = ids();
  out.groups = before.length;
  if (!before.length) return { ok: false, hint: "关注页没有分组" };

  const info = {};
  before.forEach(id => {
    const s = subOf(id);
    info[id] = { unread: num(s, /(\d+) 部未读/) || 0, empty: /暂无新作品/.test(s), name: nameOf(id) };
  });
  const byName = (a, b) => info[a].name.localeCompare(info[b].name, "ja", { numeric: true });
  // 目标组读完后应有的顺序：还有未读的在前，已读的在后，无新作品的垫底
  const orderAfterTargetRead = removed => {
    const tier0 = before.filter(id => id !== removed && !info[id].empty && info[id].unread > 0).sort(byName);
    const tier1 = before.filter(id => !info[id].empty && (info[id].unread === 0 || id === removed)).sort(byName);
    const tier2 = before.filter(id => info[id].empty).sort(byName);
    return tier0.concat(tier1, tier2);
  };

  // 候选：未读全部落在首屏（读得空），且读完会换位
  let target = null, fallback = null, expectedIndex = null;
  for (const id of before) {
    await openGrp(id);
    const cards = cardsIn(id);
    const red = cards.filter(c => c.classList.contains("ssd-card-new"));
    if (!red.length || info[id].unread !== red.length) continue;
    const exp = orderAfterTargetRead(id).indexOf(id);
    if (!fallback) fallback = { id, cards: red, exp };
    if (exp !== before.indexOf(id)) { target = { id, cards: red, exp }; break; }
  }
  if (!target) {
    if (!fallback) return { ok: false, hint: "没有「未读全部落在首屏」的分组：可调大每页条数或减少关注" };
    target = fallback;
    out.hint = "所有候选读完都不会换位，冻结断言不具区分度（仅作冒烟）";
  }
  expectedIndex = target.exp;
  await openGrp(target.id);

  out.target = info[target.id].name;
  out.unreadRead = target.cards.length;
  out.subBefore = subOf(target.id);
  out.indexBefore = before.indexOf(target.id);
  out.orderBefore = before.map(nameOf);
  out.expectedIndexAfterRead = expectedIndex;

  target.cards.forEach(c => {
    const it = c.__ssdItem;
    window.SSD.dp.readMark(it.endpoint, it.scene.id);
  });

  // 强行两次重渲染（同一布局按钮点两下）——读状态变化本身不该改动顺序
  btns[0].click(); await wait(800); btns[0].click(); await wait(1600);

  const afterRead = ids();
  out.indexAfterRead = afterRead.indexOf(target.id);
  out.orderAfterRead = afterRead.map(nameOf);
  out.sameOrderAfterRead = out.indexAfterRead === out.indexBefore;
  out.subAfter = subOf(target.id);

  // 点「关注」tab = switchView("follow")，此时应重排
  const tab = Array.from(document.querySelectorAll(".ssd-dp-tabs .ssd-dp-tab")).find(t => t.textContent.trim() === "关注");
  tab.click();
  await wait(2000);
  const afterTab = ids();
  out.orderAfterTab = afterTab.map(nameOf);
  out.indexAfterTab = afterTab.indexOf(target.id);
  out.reSortedOnReentry = out.indexAfterTab !== out.indexAfterRead;
  out.landedAsExpected = out.indexAfterTab === expectedIndex;

  out.ok = out.sameOrderAfterRead && out.reSortedOnReentry && out.landedAsExpected;
  return out;
})()
