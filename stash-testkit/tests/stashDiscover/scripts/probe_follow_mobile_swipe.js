// 关注页 · 移动端弹窗左右横滑切场景（2.9.4 起点卡不重建之后，横滑换片的节点也得还活着）
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_mobile_swipe.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --vsize 390x844 --timeout 280
// 前置：至少 2 张连续未读卡 —— clear_read_mirror.js → reset_read_marks.py → 重载
// 断言：左滑换到下一部（标题+封面签名变化）且红框 −1、弹窗不关、原卡节点仍在文档；
//       右滑回到原片（签名与开窗时一致）；纵向为主的斜滑不翻；起点在剧照轮播区不接管
// 会写数据：把点开的那条标已读
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs, vw: innerWidth };
  const cards = () => Array.from(document.querySelectorAll(".ssd-scene-card"));
  const red = () => cards().filter(c => c.classList.contains("ssd-card-new")).length;
  // 换片判定用「弹窗标题 + 全部封面图 src」：单看封面会在同片多图时误判
  const sig = () => {
    const t = (document.querySelector(".ssd-modal .ssd-modal-title") || {}).textContent || "";
    const imgs = Array.from(document.querySelectorAll(".ssd-modal img")).map(i => i.getAttribute("src") || "").join("|");
    return (t.trim().slice(0, 40) + "|" + imgs).slice(0, 400);
  };

  // 处理器读 e.touches[0].clientX / changedTouches[0].clientX —— 触点必须带这两个字段。
  // 只给 {x,y} 会让 dx 变 NaN：NaN 的比较全为 false，任何手势都落到「前进」分支，
  // 看起来每次都 −1 红框，是假通过（两个坑都踩过）。
  const pt = p => ({ clientX: p.x, clientY: p.y });
  const fire = (el, type, start, end) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    const list = type === "touchend" ? [] : [pt(start)];
    Object.defineProperty(e, "touches", { value: list });
    Object.defineProperty(e, "targetTouches", { value: list });
    Object.defineProperty(e, "changedTouches", { value: [pt(type === "touchend" ? end : start)] });
    el.dispatchEvent(e);
  };

  const btns = document.querySelectorAll(".ssd-dp-viewtoggle button");
  if (!btns[0].classList.contains("on")) { btns[0].click(); await wait(1300); }

  const ids = Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(g => g.getAttribute("data-stash-id"));
  const grpEl = id => document.querySelector('.ssd-dp-fgrp[data-stash-id="' + id + '"]');
  let best = null;
  for (const id of ids) {
    if (!grpEl(id).querySelector(".ssd-dp-fgrp-body")) { grpEl(id).querySelector(".ssd-dp-fgrp-head").click(); await wait(1100); }
    const n = cards().filter(c => c.classList.contains("ssd-card-new")).length;
    if (!best || n > best.n) best = { id, n };
  }
  if (!best || best.n < 2) return { ok: false, hint: "需要至少 2 张未读卡片，先用 reset_read_marks.py 造未读" };
  if (!grpEl(best.id).querySelector(".ssd-dp-fgrp-body")) { grpEl(best.id).querySelector(".ssd-dp-fgrp-head").click(); await wait(1400); }

  const list = cards();
  const i = list.findIndex((c, k) => c.classList.contains("ssd-card-new") && list[k + 1] && list[k + 1].classList.contains("ssd-card-new"));
  if (i < 0) return { ok: false, hint: "首屏没有连续两张红卡" };
  const first = list[i], second = list[i + 1];
  first.click();
  await wait(1500);

  const body = document.querySelector(".ssd-modal .ssd-modal-body");
  out.bodyFound = !!body;
  if (!body) return out;
  out.redAfterOpen = red();
  const sigOpen = sig();

  // 左滑 120px（起点在正文，不在剧照轮播里）
  fire(body, "touchstart", { x: 300, y: 500 });
  fire(body, "touchend", { x: 300, y: 500 }, { x: 180, y: 505 });
  await wait(1400);
  out.redAfterSwipeLeft = red();
  out.secondRedAfterSwipe = second.classList.contains("ssd-card-new");
  out.secondAlive = document.contains(second);
  out.modalOpen = !!document.querySelector(".ssd-modal");
  out.coverChanged = sig() !== sigOpen;

  // 右滑 120px 回到上一条
  fire(body, "touchstart", { x: 180, y: 500 });
  fire(body, "touchend", { x: 180, y: 500 }, { x: 300, y: 500 });
  await wait(1400);
  out.redAfterSwipeRight = red();
  out.backToSame = sig() === sigOpen;

  // 纵向为主的斜滑：不该翻
  const beforeDiag = red();
  const sigDiag = sig();
  fire(body, "touchstart", { x: 260, y: 500 });
  fire(body, "touchend", { x: 260, y: 500 }, { x: 200, y: 600 });
  await wait(1200);
  out.diagNoStep = red() === beforeDiag && sig() === sigDiag;

  // 起点在剧照轮播里：交给轮播，不接管翻页
  const hero = document.querySelector(".ssd-modal [data-ssd-carousel-hero]") || document.querySelector(".ssd-modal .ssd-carousel-hero");
  out.heroFound = !!hero;
  if (hero) {
    const beforeHero = red();
    const sigHero = sig();
    fire(hero, "touchstart", { x: 300, y: 300 });
    fire(hero, "touchend", { x: 300, y: 300 }, { x: 180, y: 300 });
    await wait(1200);
    out.heroNoStep = red() === beforeHero && sig() === sigHero;
  }

  out.ok = !!(out.bodyFound && out.modalOpen
    && out.redAfterSwipeLeft === out.redAfterOpen - 1
    && out.coverChanged
    && out.secondRedAfterSwipe === false && out.secondAlive
    && out.redAfterSwipeRight === out.redAfterSwipeLeft && out.backToSame
    && out.diagNoStep === true
    && (out.heroFound ? out.heroNoStep === true : true));
  return out;
})()
