// 「全部已读」：常驻 DOM 只切 display，点了立刻按新读状态重排
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_mark_all.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --timeout 240
// 判据：ok=true —— 点击后 ①顶部 0 部未读 ②组头全部「已读/暂无新作品」③按钮 display:none（节点仍在）
//       ④组序 = 「有新作品按名称」+「暂无新作品」两组拼接
// 会写数据：把关注页所有未读标已读（reset_read_marks.py 可还原）
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const grps = () => Array.from(document.querySelectorAll(".ssd-dp-fgrp"));
  const nameOf = g => ((g.querySelector(".ssd-dp-fgrp-name") || g.querySelector(".ssd-dp-fgrp-info") || {}).textContent || "").trim().slice(0, 10);
  const subOf = g => ((g.querySelector(".ssd-dp-mini-sub") || {}).textContent || "").trim();

  const btn0 = document.querySelector(".ssd-dp-followbar .ssd-dp-btn.primary");
  if (!btn0) return { ok: false, hint: "关注页还没渲染出「全部已读」按钮" };
  out.btnPresentBefore = true;
  out.pcountBefore = (document.querySelector(".ssd-dp-pcount") || {}).textContent;
  if (/0 部未读/.test(out.pcountBefore)) {
    return { ok: false, hint: "当前没有未读，先跑 reset_read_marks.py 造未读再验" };
  }

  const before = grps();
  out.orderBefore = before.map(nameOf);
  btn0.click();
  await wait(1800);

  const after = grps();
  out.pcountAfter = (document.querySelector(".ssd-dp-pcount") || {}).textContent;
  out.orderAfter = after.map(nameOf);
  out.subsAfter = after.map(subOf);

  const btn = document.querySelector(".ssd-dp-followbar .ssd-dp-btn.primary");
  out.btnStillInDom = !!btn;
  out.btnDisplay = btn ? (btn.style.display || "visible") : "absent";
  out.allRead = after.every(g => !/部未读/.test(subOf(g)));

  // 期望顺序：有作品的按名称，无新作品的垫底
  const withItems = after.filter(g => !/暂无新作品/.test(subOf(g)));
  const noItems = after.filter(g => /暂无新作品/.test(subOf(g)));
  const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), "ja", { numeric: true });
  out.orderExpected = withItems.slice().sort(byName).concat(noItems.slice().sort(byName)).map(nameOf);
  out.orderOk = JSON.stringify(out.orderAfter) === JSON.stringify(out.orderExpected);

  out.ok = /0 部未读/.test(out.pcountAfter || "") && out.allRead
    && out.btnStillInDom && out.btnDisplay === "none" && out.orderOk;
  return out;
})()
