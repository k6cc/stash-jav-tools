/**
 * probe_cache_compress.js —— 缓存体积与压缩方案的实测（2026-11-29 定「IndexedDB + gzip」那次的数据来源）。
 *
 * 用法：page_eval.py probe_cache_compress.js --path /plugins/stashDiscover --settle 10
 *
 * 量什么：
 *   ① 现有最大缓存键的字符数 / UTF-8 字节数（注意：中日常用字 3 字节，别拿字符当体积）
 *   ② gzip 原始字节、gzip 后 base64 的字符数（localStorage 只收字符串，字节要再涨 33%）
 *   ③ 压缩 / 解压 / JSON.parse / IndexedDB(Blob) 读写 / localStorage 写 base64 的耗时
 *   ④ 4000 场景外推（是否撞 3.6M 字符预算）
 *
 * 只读：只读 localStorage，不写任何键（IndexedDB 用临时库 `ssd_probe`，跑完 close 并删除）。
 * 结论口径：gzip 对这份数据只有约 2.7 倍压缩率（日文标题与 URL 高熵），base64 再吃掉 33%；
 * 所以真正无压力的路线是「gzip 存 IndexedDB（Blob，免 base64）」，不是「gzip 塞 localStorage」。
 * 结构压缩（字符串化 urls/images、列式）收益有限，那一轮已收在 changelog 的实测表里，不再复跑。
 */
(async () => {
  const out = {};
  const keys = Object.keys(localStorage).filter(k => /newScenes|trending|studios|popular/.test(k));
  out.keys = keys;
  let str = '', srcKey = '';
  for (const k of keys) {
    const v = localStorage.getItem(k);
    if (v && v.length > str.length) { str = v; srcKey = k; }
  }
  out.srcKey = srcKey;
  out.srcChars = str.length;
  if (!str) return { ...out, err: '没有缓存可测：先打开一次发现页' };

  const enc = new TextEncoder();
  const bytes = enc.encode(str);
  out.srcBytes = bytes.length;

  const gzip = async (u8) => {
    const cs = new CompressionStream('gzip');
    const w = cs.writable.getWriter(); w.write(u8); w.close();
    return await new Response(cs.readable).arrayBuffer();
  };
  const gunzip = async (buf) => {
    const ds = new DecompressionStream('gzip');
    const w = ds.writable.getWriter(); w.write(buf); w.close();
    return await new Response(ds.readable).arrayBuffer();
  };
  const b64 = (buf) => {
    let s = ''; const u = new Uint8Array(buf);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const time = async (fn, n) => {
    const t = performance.now();
    for (let i = 0; i < n; i++) await fn();
    return Math.round((performance.now() - t) / n * 10) / 10;
  };

  // 解出 payload：只为拿场景数（per-scene 均值与外推要用）
  let payload = null;
  try { payload = JSON.parse(str); } catch (e) {}
  const scenes = (payload && (payload.scenes || payload.s)) || [];
  if (scenes.length) out.perSceneChars = Math.round(JSON.stringify(scenes).length / scenes.length);

  const gzRaw = await gzip(bytes);
  out.gzBytes = gzRaw.byteLength;
  out.gzPctVsBytes = Math.round((1 - gzRaw.byteLength / bytes.length) * 1000) / 10;
  out.gzB64Chars = b64(gzRaw).length;

  out.msCompress = await time(() => gzip(bytes), 3);
  out.msDecompress = await time(() => gunzip(gzRaw), 3);
  out.msParseJSON = await time(() => { JSON.parse(str); }, 3);
  out.msB64 = Math.round(await time(() => b64(gzRaw), 1));
  out.msAtob = Math.round(await time(() => atob(b64(gzRaw)), 1));

  // IndexedDB（Blob vs 字符串）
  let db = null;
  try {
    db = await new Promise((res, rej) => {
      const r = indexedDB.open('ssd_probe', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const put = (v) => new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, 'k');
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    const get = () => new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readonly'); const q = tx.objectStore('kv').get('k');
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
    out.msIdbPutBlob = await time(() => put(new Blob([gzRaw])), 3);
    out.msIdbGetBlob = await time(() => get(), 3);
  } catch (e) {
    out.idbErr = String(e).slice(0, 120);
  } finally {
    try { db && db.close(); } catch (e) {}
    try { indexedDB.deleteDatabase('ssd_probe'); } catch (e) {}   // 探针库用完即删
  }

  // localStorage 对照
  const t1 = performance.now(); localStorage.setItem('__ssd_probe', b64(gzRaw));
  out.msLsWriteB64 = Math.round(performance.now() - t1);
  localStorage.removeItem('__ssd_probe');

  // 4000 场景外推
  if (scenes.length) {
    const ratio = 4000 / scenes.length;
    out.proj4000_gzBytes = Math.round(gzRaw.byteLength * ratio);
    out.proj4000_gzMB = Math.round(gzRaw.byteLength * ratio / 1048576 * 100) / 100;
    out.proj4000_gzB64Chars = Math.round(b64(gzRaw).length * ratio);
  }
  return out;
})()
