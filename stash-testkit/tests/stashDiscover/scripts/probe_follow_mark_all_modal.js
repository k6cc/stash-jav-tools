// 关注页 · 弹窗开着时点「全部已读」（常驻按钮 × 弹窗共存的边界）
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_mark_all_modal.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --timeout 280
// 前置：至少 2 张未读卡（clear_read_mirror.js → reset_read_marks.py → 重载）
// 断言：点后红框全清、组头不再出现「部未读」、按钮 display:none 但节点仍在 DOM、
//       组序按快照不变、弹窗外层存活、关闭后无残留红框
// 会写数据：清空关注页未读
// 坑：这是显式动作 → 会重排重建列表，所以按钮/组头节点都是新的，点完必须重查，不能用旧引用判 display
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const cards = () => Array.from(document.querySelectorAll(".ssd-scene-card"));
  const red = () => cards().filter(c => c.classList.contains("ssd-card-new")).length;
  const heads = () => Array.from(document.querySelectorAll(".ssd-dp-fgrp")).map(g => ({
    id: g.getAttribute("data-stash-id"),
    text: ((g.querySelector(".ssd-dp-fgrp-head") || {}).textContent || "").trim().slice(0, 24),
  }));

  const btns = document.querySelectorAll(".ssd-dp-viewtoggle button");
  if (!btns[0].classList.contains("on")) { btns[0].click(); await wait(1400); }

  for (const g of Array.from(document.querySelectorAll(".ssd-dp-fgrp"))) {
    if (!g.querySelector(".ssd-dp-fgrp-body")) { g.querySelector(".ssd-dp-fgrp-head").click(); await wait(900); }
  }
  out.redBefore = red();
  if (out.redBefore < 2) return { ok: false, hint: "红框太少，先 reset_read_marks.py 造未读" };
  out.orderBefore = heads().map(h => h.id);

  const first = cards().find(c => c.classList.contains("ssd-card-new"));
  first.click();
  await wait(1500);
  out.modalOpenBefore = !!document.querySelector(".ssd-modal");

  const allBtn = Array.from(document.querySelectorAll("button")).find(b => /全部已读|Mark all/i.test(b.textContent || ""));
  out.btnFound = !!allBtn;
  out.btnVisible = !!(allBtn && allBtn.offsetParent !== null && getComputedStyle(allBtn).display !== "none");
  if (!allBtn) return out;
  allBtn.click();
  await wait(1600);

  out.redAfter = red();
  out.modalStillOpen = !!document.querySelector(".ssd-modal");
  out.headsAfter = heads().map(h => h.text);
  out.noUnreadHead = out.headsAfter.every(t => !/部未读|unread/i.test(t));
  const btn2 = Array.from(document.querySelectorAll("button")).find(b => /全部已读|Mark all/i.test(b.textContent || ""));
  out.btnDisplay = btn2 ? getComputedStyle(btn2).display : "missing";
  out.btnStillInDom = !!(btn2 && document.contains(btn2));
  out.orderAfter = heads().map(h => h.id);
  out.orderKept = JSON.stringify(out.orderAfter) === JSON.stringify(out.orderBefore);

  // 关掉弹窗：不应有残留红框
  const closeBtn = document.querySelector(".ssd-modal .ssd-modal-close");
  if (closeBtn) closeBtn.click(); else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(1200);
  out.modalClosed = !document.querySelector(".ssd-modal");
  out.redAfterClose = red();

  out.ok = !!(out.modalOpenBefore && out.btnFound && out.btnVisible && out.redAfter === 0
    && out.modalStillOpen && out.noUnreadHead && out.btnDisplay === "none" && out.btnStillInDom
    && out.modalClosed && out.redAfterClose === 0 && !errs.length);
  return out;
})()
