// 关注页点开一条：就地摘红框 / 不重建节点 / 分组不重排（2.9.4 起的行为）
// 覆盖：网格点卡 → 弹窗箭头 → 键盘 → 列表模式点封面，四段都在同一页面里跑。
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_read_inplace.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --timeout 260
// 判据：ok=true。每段都断言「节点仍在文档里」（旧版每点一张就整页 render，节点会变成游离的）
// 会写数据：会真的把点开的几条标成已读（可接受；要还原用 reset_read_marks.py）
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const grpEl = id => document.querySelector('.ssd-dp-fgrp[data-stash-id="' + id + '"]');
  const order = () => Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(g => g.getAttribute("data-stash-id")).join(",");
  const cards = () => Array.from(document.querySelectorAll(".ssd-scene-card"));
  const num = (s, re) => { const m = (s || "").match(re); return m ? +m[1] : null; };
  const subText = id => ((grpEl(id).querySelector(".ssd-dp-mini-sub") || {}).textContent || "").trim();
  const pcountText = () => (document.querySelector(".ssd-dp-pcount") || {}).textContent || "";
  const closeModal = async () => {
    const b = document.querySelector(".ssd-modal .ssd-modal-close");
    if (b) b.click();
    await wait(700);
  };
  const ensureMode = async (which) => {
    const btns = document.querySelectorAll(".ssd-dp-viewtoggle button");
    const btn = which === "list" ? btns[1] : btns[0];
    if (!btn.classList.contains("on")) { btn.click(); await wait(1400); }
  };

  await ensureMode("grid");
  const ids = Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(g => g.getAttribute("data-stash-id"));
  if (!ids.length) return { ok: false, hint: "关注页没有分组：先在设置里关注演员" };

  // 找未读最多的分组并展开（手风琴：点组头会整页重建，点完必须重新查节点）
  let best = null;
  for (const id of ids) {
    if (!grpEl(id).querySelector(".ssd-dp-fgrp-body")) {
      grpEl(id).querySelector(".ssd-dp-fgrp-head").click();
      await wait(1200);
    }
    const n = cards().filter(c => c.classList.contains("ssd-card-new")).length;
    if (!best || n > best.n) best = { id, n };
  }
  if (!best.n) return { ok: false, hint: "这条关注分组都没有未读：先跑 reset_read_marks.py 造未读" };
  if (!grpEl(best.id).querySelector(".ssd-dp-fgrp-body")) {
    grpEl(best.id).querySelector(".ssd-dp-fgrp-head").click();
    await wait(1500);
  }

  // ── 网格：点一张红卡 ──────────────────────────────────────────────
  const orderAtStart = order();
  const list = cards();
  let i = list.findIndex((c, k) => c.classList.contains("ssd-card-new") && list[k + 1] && list[k + 1].classList.contains("ssd-card-new"));
  if (i < 0) return { ok: false, hint: "首屏没有连续两张红卡，换个未读更多的组再跑" };
  const first = list[i], second = list[i + 1];
  const g = { redBefore: cards().filter(c => c.classList.contains("ssd-card-new")).length,
    subBefore: subText(best.id), pcountBefore: pcountText() };
  first.click();
  await wait(1300);
  g.modalOpen = !!document.querySelector(".ssd-modal");
  g.nodeAlive = document.contains(first);
  g.redAfter = cards().filter(c => c.classList.contains("ssd-card-new")).length;
  g.subAfter = subText(best.id);
  g.pcountAfter = pcountText();
  g.orderSame = order() === orderAtStart;
  g.ok = g.modalOpen && g.nodeAlive && g.redAfter === g.redBefore - 1
    && num(g.subAfter, /(\d+) 部未读/) === num(g.subBefore, /(\d+) 部未读/) - 1
    && g.orderSame;
  out.grid = g;

  // ── 弹窗箭头：翻到下一张，红框当场消失 ────────────────────────────
  const a = { redBefore: g.redAfter };
  const next = document.querySelector(".ssd-modal-nav-next");
  a.hasNext = !!(next && !next.disabled);
  if (a.hasNext) {
    next.click();
    await wait(1200);
    a.redAfter = cards().filter(c => c.classList.contains("ssd-card-new")).length;
    a.steppedNodeAlive = document.contains(second);
    a.steppedRed = second.classList.contains("ssd-card-new");
    a.subAfter = subText(best.id);
    a.ok = a.redAfter === a.redBefore - 1 && a.steppedNodeAlive && a.steppedRed === false;
  }
  out.arrow = a;
  await closeModal();

  // ── 键盘 →：同一套事件通道 ────────────────────────────────────────
  const k = { redBefore: cards().filter(c => c.classList.contains("ssd-card-new")).length };
  const cardForKeyboard = cards().find(c => c.classList.contains("ssd-card-new"));
  if (cardForKeyboard) {
    cardForKeyboard.click();
    await wait(1100);
    k.nodeAlive = document.contains(cardForKeyboard);
    k.redAfterOpen = cards().filter(c => c.classList.contains("ssd-card-new")).length;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", keyCode: 39, which: 39, bubbles: true }));
    await wait(1200);
    k.redAfterStep = cards().filter(c => c.classList.contains("ssd-card-new")).length;
    k.ok = k.nodeAlive && k.redAfterStep === k.redAfterOpen - 1;
    await closeModal();
  } else {
    k.ok = null;
  }
  out.keyboard = k;

  // ── 列表模式：点封面摘行标，也不重建 ──────────────────────────────
  await ensureMode("list");
  const lids = Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(x => x.getAttribute("data-stash-id"));
  let lbest = null;
  for (const id of lids) {
    if (!grpEl(id).querySelector(".ssd-dp-fgrp-body")) {
      grpEl(id).querySelector(".ssd-dp-fgrp-head").click();
      await wait(1100);
    }
    const n = grpEl(id).querySelectorAll("tr.ssd-row-new").length;
    if (!lbest || n > lbest.n) lbest = { id, n };
  }
  const l = { redBefore: lbest ? lbest.n : 0 };
  if (lbest && lbest.n) {
    if (!grpEl(lbest.id).querySelector(".ssd-dp-fgrp-body")) {
      grpEl(lbest.id).querySelector(".ssd-dp-fgrp-head").click();
      await wait(1400);
    }
    const row = grpEl(lbest.id).querySelector("tr.ssd-row-new");
    const cover = row.querySelector("td.cover_image-data a");
    l.subBefore = subText(lbest.id);
    l.coverFound = !!cover;
    if (cover) {
      cover.click();
      await wait(1300);
      l.nodeAlive = document.contains(row);
      l.rowRed = row.classList.contains("ssd-row-new");
      l.redAfter = grpEl(lbest.id).querySelectorAll("tr.ssd-row-new").length;
      l.subAfter = subText(lbest.id);
      l.ok = l.nodeAlive && l.rowRed === false && l.redAfter === l.redBefore - 1
        && num(l.subAfter, /(\d+) 部未读/) === num(l.subBefore, /(\d+) 部未读/) - 1;
      await closeModal();
    }
  } else {
    l.ok = null;
  }
  out.list = l;

  out.ok = !!(out.grid && out.grid.ok && out.arrow.ok && (out.keyboard.ok !== false) && (out.list.ok !== false));
  return out;
})()
