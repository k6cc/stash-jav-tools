// 设置页开关逐项：每个开关都要能写进存储，再点一次要能完全还原
// 跑法：python page_eval.py tests/stashDiscover/scripts/probe_settings_switches.js \
//         --path "/plugins/stashDiscover?view=settings" --settle 14 --timeout 280
// 断言：逐个开→关都生效；关回后语义上回到原样；重建设置页后勾选与存储一致；390 宽不横向溢出
// 会写数据：临时改 SSD:dp:prefs / SSD:dp:notify，原地还原（「并排」开关见下）
//
// 两个必须知道的点：
// 1) 任一开关的 onChange 里有 render()，旧行节点当场游离 —— 每次点之前必须按名字重新查节点，
//    否则后半截点击打在空气里，表现为 wrote none（第一版踩过）。
// 2) 「热门与即将发布并排一行」按设计只在一侧生效：开启时把 order/rows 对齐成成对相邻，
//    关闭时**不回滚**这两项。判定时要把这两个键排除，不然永远误报没还原。
// 3) 开关名的匹配按中文文案写；英文界面下只做翻转/还原判定，跳过「重建设置页后勾选一致」的名字核对。
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const errs = [];
  window.addEventListener("error", e => errs.push(String(e.message).slice(0, 80)));
  const out = { errs };
  const notifyNorm = () => (localStorage.getItem("SSD:dp:notify") || "1") !== "0";
  const prefsObj = () => { try { return JSON.parse(localStorage.getItem("SSD:dp:prefs") || "{}"); } catch (_) { return {}; } };
  const snaps = () => ({ prefs: JSON.stringify(prefsObj()), notify: notifyNorm() });
  const base = snaps();

  const settingsTab = Array.from(document.querySelectorAll(".ssd-dp-tab, .ssd-dp-tabs button")).find(b => /设置|Settings/i.test(b.textContent || ""));
  if (settingsTab && !settingsTab.classList.contains("on")) { settingsTab.click(); await wait(1500); }

  const rowsNow = () => Array.from(document.querySelectorAll(".ssd-dp-setrow")).filter(r => r.querySelector(".ssd-dp-switch input"));
  const nameOf = r => ((r.querySelector(".ssd-dp-setname") || {}).textContent || "").trim();
  const rowByName = n => rowsNow().find(r => nameOf(r) === n);
  const stateNow = n => { const r = rowByName(n); return r ? r.querySelector(".ssd-dp-switch input").checked : null; };

  const names = rowsNow().map(nameOf);
  out.switchCount = names.length;
  if (!names.length) return { ok: false, hint: "设置页没找到开关" };

  const perSwitch = [];
  for (const name of names) {
    const isMerge = /并排|side by side/i.test(name);
    const before = stateNow(name);
    rowByName(name).querySelector(".ssd-dp-switch input").click();
    await wait(700);
    const mid = stateNow(name);
    const midDiff = JSON.stringify(snaps()) !== JSON.stringify(base) || mid !== before;
    rowByName(name).querySelector(".ssd-dp-switch input").click();
    await wait(700);
    const back = stateNow(name);
    let restored;
    if (isMerge) {
      const p0 = JSON.parse(JSON.stringify(base.prefs ? JSON.parse(base.prefs) : {}));
      const p1 = prefsObj();
      delete p0.order; delete p0.rows; delete p1.order; delete p1.rows;
      restored = back === before && JSON.stringify(p0) === JSON.stringify(p1);
    } else {
      restored = JSON.stringify(snaps()) === JSON.stringify(base);
    }
    perSwitch.push({ name: name.slice(0, 26), flipped: mid === !before && midDiff, backToOriginal: back === before && restored });
  }
  out.perSwitch = perSwitch;
  out.allFlipped = perSwitch.every(p => p.flipped);
  out.allRestored = perSwitch.every(p => p.backToOriginal);

  // 重建设置页：勾选状态应与存储一致（只核这几条有明确 prefs 对应的）
  const other = Array.from(document.querySelectorAll(".ssd-dp-tabs button")).find(b => !/设置|Settings/i.test(b.textContent || ""));
  if (other) { other.click(); await wait(1200); settingsTab.click(); await wait(1500); }
  const p = prefsObj(), notifyOn = notifyNorm();
  let mismatch = 0, checkedCount = 0;
  names.forEach(n => {
    const r = rowByName(n);
    if (!r) { mismatch++; return; }
    const checked = r.querySelector(".ssd-dp-switch input").checked;
    let expect = null;
    if (/预告/.test(n)) expect = p.notifyPreviewScenes === true;
    else if (/筛选按钮/.test(n)) expect = p.tagButton !== false;
    else if (/源站筛选/.test(n)) expect = p.askTags === true;
    else if (/新发布提醒/.test(n)) expect = notifyOn;
    if (expect === null) return;
    checkedCount++;
    if (checked !== expect) mismatch++;
  });
  out.checkedCount = checkedCount;
  out.rerenderMismatch = mismatch;

  const strip = s => { try { const o = JSON.parse(s); delete o.order; delete o.rows; return JSON.stringify(o); } catch (_) { return s; } };
  out.noHOverflow = document.documentElement.scrollWidth <= innerWidth + 1;
  out.storageBackToBase = strip(snaps().prefs) === strip(base.prefs) && snaps().notify === base.notify;
  out.ok = !!(out.allFlipped && out.allRestored && mismatch === 0 && out.noHOverflow && out.storageBackToBase && !errs.length);
  return out;
})()
