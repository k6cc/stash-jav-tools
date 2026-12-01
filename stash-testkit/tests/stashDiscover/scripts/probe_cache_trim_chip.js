// 「缓存不完整」标记：把热门缓存裁到 10 条 → 切热门 → chip 出现 → 点它 → 重拉后消失
// 自包含（2026-12-01 合并了原 probe_cache_trim_setup.js）：裁剪和断言在同一页面会话里做，
// 免得两次运行之间页面把缓存又写回满量，chip 还没机会出现就被覆盖。
// 2.9.3 起缓存在 IndexedDB（ssdDiscoverCache / cache），payload 可能是 gzip 的 ArrayBuffer。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const out = {};

  const idb = {
    open: () => new Promise((res, rej) => {
      const r = indexedDB.open("ssdDiscoverCache", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }),
    async all() {
      const db = await this.open();
      const recs = await new Promise((res, rej) => {
        const q2 = db.transaction("cache").objectStore("cache").getAll();
        q2.onsuccess = () => res(q2.result || []);
        q2.onerror = () => rej(q2.error);
      });
      db.close();
      return recs;
    },
    async put(rec) {
      const db = await this.open();
      await new Promise((res, rej) => {
        const t = db.transaction("cache", "readwrite");
        t.objectStore("cache").put(rec);
        t.oncomplete = () => res(true);
        t.onerror = () => rej(t.error);
      });
      db.close();
    },
    async text(rec) {
      const p = rec.payload;
      if (typeof p === "string") return p;
      return await new Response(new Blob([p]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    },
  };

  try {
    for (let i = 0; i < 24; i++) { if (q(".ssd-dp-tab")) break; await sleep(500); }

    // ── 1. 裁缓存：trending 只留 10 条，totalSeen 保持原值 ──
    out.stage = "trim";
    const rec = (await idb.all()).find((r) => /:trending\.v\d+$/.test(r.key));
    if (!rec) return JSON.stringify({ err: "no trending cache key (IDB)" });
    const e = JSON.parse(await idb.text(rec));
    const fullN = (e.scenes || []).length;
    e.scenes = (e.scenes || []).slice(0, Math.min(10, fullN));
    e.totalSeen = Math.max(e.totalSeen || 0, 30);
    e.fetchedAt = Date.now();
    const trimmedStr = JSON.stringify(e);
    await idb.put({ key: rec.key, host: rec.host, family: rec.family, at: Date.now(),
                    bytes: trimmedStr.length, gz: false, payload: trimmedStr });
    out.trim = { key: rec.key, full: fullN, kept: e.scenes.length, totalSeen: e.totalSeen };

    // ── 2. 切到热门，等 chip ──
    out.stage = "chip";
    const tabBy = (re) => Array.from(document.querySelectorAll(".ssd-dp-tab"))
      .find((t) => re.test(t.textContent.trim()));
    const hot = tabBy(/^(热门|Trending)$/);
    if (!hot) return JSON.stringify(Object.assign(out, { err: "no trending tab" }));
    // 先切回总览再进热门，逼它重新取一次数（同一会话里 tab 数据会留在内存）
    const ov = tabBy(/^(总览|Overview)$/);
    if (ov) { ov.click(); await sleep(1200); }
    hot.click();
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (q(".ssd-dp-cachetrim") || q(".ssd-scene-card")) break;
    }
    await sleep(600);
    const chip = q(".ssd-dp-cachetrim");
    // 数据层兜底：chip 是 cacheTrim 的渲染结果，拿不到 DOM 时看接口返回值
    let trimInfo = null;
    try {
      const t = await SSD.dp.getTrendingData({});
      trimInfo = { fromCache: t.fromCache, cacheTrim: t.cacheTrim, items: (t.items || []).length };
    } catch (_) {}
    out.before = {
      chipFound: !!chip,
      text: chip ? chip.textContent.trim() : null,
      title: chip ? chip.title : null,
      cards: document.querySelectorAll(".ssd-scene-card").length,
      count: (q(".ssd-dp-pcount") || {}).textContent || null,
      data: trimInfo,
    };
    if (!chip && !(trimInfo && trimInfo.cacheTrim)) return JSON.stringify(out, null, 1);

    // ── 3. 点 chip（没有 DOM chip 就走强制重拉）→ chip 条件消失、条数回满 ──
    out.stage = "click";
    if (chip) chip.click();
    else await SSD.dp.getTrendingData({ force: true });
    for (let i = 0; i < 45; i++) {
      await sleep(1000);
      if (!q(".ssd-dp-cachetrim") && document.querySelectorAll(".ssd-scene-card").length) break;
    }
    out.after = {
      chipGone: !q(".ssd-dp-cachetrim"),
      cards: document.querySelectorAll(".ssd-scene-card").length,
      count: (q(".ssd-dp-pcount") || {}).textContent || null,
    };

    const back = (await idb.all()).find((r) => /:trending\.v\d+$/.test(r.key));
    if (back) {
      const raw = await idb.text(back);
      const b = JSON.parse(raw);
      out.store = {
        n: (b.scenes || []).length,
        seen: b.totalSeen,
        trimmed: typeof b.totalSeen === "number" && b.totalSeen > (b.scenes || []).length,
        tagDictIsArray: Array.isArray(b.tagDict),
        gz: back.gz === true,
        bytes: raw.length,
      };
    }
    out.ok = (out.before.chipFound || !!(trimInfo && trimInfo.cacheTrim)) &&
      out.after.chipGone && !!out.store && out.store.trimmed === false;
  } catch (err) {
    out.error = String((err && err.message) || err) + " @" + (out.stage || "pre");
  }
  return JSON.stringify(out, null, 1);
})()
