// 关注元数据撞 stale：另一台设备先改过 follow 时，本地不该盲写
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_follow_meta_stale.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 14 --timeout 280
// 做法：页面载入后把客户端 follow rev 调成必定对不上的旧值（SSD.dpMeta.setRev），
//       再对一个已关注演员调 SSD.dp.followToggle → 服务端按 rev 判 stale。
// 断言：弹 stale toast、rev 重新对齐服务端、本地 store 被覆盖成服务端版本、
//       关注状态与分组数不变、本地与服务端关注集合一致
// 会写数据：只写 follow 的本地副本；服务端因为 stale 被拒，不会被这次操作改动
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  if (!window.SSD || !SSD.dp) return { ok: false, hint: "SSD.dp 不可用" };

  const btns = document.querySelectorAll(".ssd-dp-viewtoggle button");
  if (!btns[0].classList.contains("on")) { btns[0].click(); await wait(1400); }

  const groupsBefore = document.querySelectorAll(".ssd-dp-fgrp").length;
  const store = JSON.parse(localStorage.getItem("SSD:dp:follow.v1") || "{}") || {};
  const ids = Object.keys(store.performers || {});
  if (!ids.length) return { ok: false, hint: "本地没有关注对象" };
  const targetId = ids[0];
  const meta = Object.assign({}, store.performers[targetId]);
  out.targetId = targetId;
  out.groupsBefore = groupsBefore;

  const revBefore = SSD.dpMeta.rev.follow;
  out.revBefore = revBefore;

  const toasts = [];
  const mc = new MutationObserver(ms => {
    ms.forEach(m => (m.addedNodes || []).forEach(n => {
      if (n.nodeType === 1 && n.classList && n.classList.contains("ssd-toast")) {
        const t = n.querySelector(".ssd-toast-text");
        toasts.push((t ? t.textContent : n.textContent || "").trim().slice(0, 80));
      }
    }));
  });
  mc.observe(document.body, { childList: true, subtree: true });

  // 让本地 rev 落后一格：服务端 rev 恒 >= 1，任何真实值都对不上
  SSD.dpMeta.setRev("follow", Math.max(0, revBefore - 1));

  let ret;
  try { ret = await SSD.dp.followToggle(meta); } catch (e) { out.throwMsg = String((e && e.message) || e); }
  await wait(1200);
  mc.disconnect();

  out.ret = ret;
  out.toasts = toasts;
  out.staleToast = toasts.some(t => /另一台设备|Another device/.test(t));
  out.revAfter = SSD.dpMeta.rev.follow;
  out.revResynced = out.revAfter === revBefore;

  const store2 = JSON.parse(localStorage.getItem("SSD:dp:follow.v1") || "{}") || {};
  out.stillFollowed = !!(store2.performers || {})[targetId];
  out.groupsAfter = document.querySelectorAll(".ssd-dp-fgrp").length;
  out.groupsSame = out.groupsAfter === groupsBefore;

  // 与服务端对齐：stale 后本地应被覆盖成服务端版本，且两边都还包含该演员
  const srv = await SSD.dpMeta.get("follow");
  out.srvHasTarget = !!(srv && srv.data && srv.data.performers && srv.data.performers[targetId]);
  out.localEqualsSrv = JSON.stringify(Object.keys((srv && srv.data && srv.data.performers) || {}).sort())
    === JSON.stringify(Object.keys(store2.performers || {}).sort());

  out.ok = !!(out.throwMsg === undefined && out.staleToast && out.revResynced
    && out.stillFollowed && out.groupsSame && out.srvHasTarget && out.localEqualsSrv);
  return out;
})()
