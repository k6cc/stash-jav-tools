/* 增量同步层 sync.js 的离线测试（Node，不需要浏览器）。
 *
 * 做法：用内存版 IndexedDB + 假 SSD.runPluginOp 把 sync.js 真跑起来，
 * 数据源直接用测试站已落盘的真实块（<Stash 配置目录>/plugin-data/stashDiscover/sync/<host>）。
 *
 * 覆盖：
 *   1. 首次 pull：全部 changed；assemble 条数 = catalog 行数
 *   2. 场景按日期倒序；标签下标落在全局词典内、同名标签只有一个下标（最容易错的一处）
 *   3. 再 pull：指纹一致 → reused，且不再请求块
 *   4. 服务端删块：removed 生效，镜像跟着减
 *   5. force：忽略指纹整份重拉
 *
 * 用法：node stash-testkit/tests/stashDiscover/scripts/test_sync_js.mjs [host]
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SYNC_DIR = "E:\\stashAPP\\plugin-data\\stashDiscover\\sync";
const SRC = "E:\\Temp\\stash-jav-tools\\stashDiscover\\sync.js";
const host = process.argv[2] || "javstash.org";
const dir = path.join(SYNC_DIR, host);

const fails = [];
function check(name, cond, detail) {
  console.log((cond ? "  PASS  " : "  FAIL  ") + name + (cond ? "" : "  → " + JSON.stringify(detail)));
  if (!cond) fails.push(name);
}

// ── 内存版 IndexedDB（sync.js 只用到这几个动作，且都是同步返回请求对象）──
function makeIDB() {
  const stores = new Map();
  return {
    open() {
      const req = {};
      setTimeout(() => {
        const db = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore(n) { stores.set(n, new Map()); return { createIndex() {} }; },
          transaction(name) {
            const s = stores.get(name);
            const os = {
              put(rec) { s.set(rec.key, rec); return { result: rec.key }; },
              get(k) { return { result: s.get(k) }; },
              delete(k) { s.delete(k); return { result: undefined }; },
              getAll() { return { result: [...s.values()] }; },
              clear() { s.clear(); return { result: undefined }; },
              index() {
                return { getAll(h) { return { result: [...s.values()].filter((r) => r.host === h) }; } };
              },
            };
            const tx = { objectStore: () => os, oncomplete: null, onerror: null, onabort: null };
            setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
            return tx;
          },
        };
        req.result = db;
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      }, 0);
      return req;
    },
  };
}

// ── 服务端（模拟 py 的 chunk_get）─────────────────────────────────────────
let catalogOverride = null;   // 用来模拟「服务端删了块」
function serverCatalog() {
  if (catalogOverride) return catalogOverride;
  return JSON.parse(fs.readFileSync(path.join(dir, "catalog.json"), "utf8"));
}
function serverChunk(ck) {
  return JSON.parse(fs.readFileSync(path.join(dir, `chunk-${ck}.json`), "utf8"));
}
const calls = [];
function runPluginOp(args) {
  calls.push({ ...args });
  return new Promise((res) => setTimeout(() => {
    if (args.mode !== "chunk_get") { res({ error: "unexpected mode" }); return; }
    const cat = serverCatalog();
    if (!args.keys) { res({ mode: "chunk_get", host, catalog: cat }); return; }
    const chunks = {}, missing = [];
    for (const k of args.keys) {
      if (!cat.chunks.some((c) => c.key === k)) { missing.push(k); continue; }
      try { chunks[k] = serverChunk(k); } catch { missing.push(k); }
    }
    res({ mode: "chunk_get", host, rev: cat.rev, chunks, missing });
  }, 0));
}

// ── 沙箱 ────────────────────────────────────────────────────────────────
const sandbox = {
  console, Promise, setTimeout, Response, Blob, JSON, Date, Math,
  Object, Array, String, Number, TypeError, Error,
  indexedDB: makeIDB(),
  navigator: { storage: { estimate: async () => ({ quota: 2 * 1024 * 1024 * 1024, usage: 0 }) } },
  window: {},
};
if (typeof CompressionStream === "function") sandbox.CompressionStream = CompressionStream;
if (typeof DecompressionStream === "function") sandbox.DecompressionStream = DecompressionStream;
sandbox.window.SSD = { runPluginOp };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SRC, "utf8"), sandbox, { filename: "sync.js" });

const sync = sandbox.window.SSD.sync;
check("sync.js 挂上 SSD.sync", !!sync && typeof sync.refresh === "function", Object.keys(sandbox.window.SSD));

const cat = serverCatalog();
const totalRows = cat.chunks.reduce((n, c) => n + c.rows, 0);

// ── 1. 首次 pull ────────────────────────────────────────────────────────
const out1 = await sync.refresh(host);
check("首次 pull 全部 changed", out1.info.changed.length === cat.chunks.length, out1.info);
check("首次 pull 不是 reused", out1.info.reused === false, out1.info);
check("assemble 条数 = catalog 行数", out1.data.scenes.length === totalRows,
  { got: out1.data.scenes.length, want: totalRows });

// ── 2. 排序与标签重映射 ──────────────────────────────────────────────────
const dates = out1.data.scenes.map((s) => String(s.release_date || ""));
check("场景按日期倒序", dates.every((d, i) => i === 0 || dates[i - 1] >= d), dates.slice(0, 5));

const dict = out1.data.tagDict;
check("全局 tagDict 无重复", new Set(dict).size === dict.length, { n: dict.length, uniq: new Set(dict).size });
let tagOk = true, tagSample = null;
for (const sc of out1.data.scenes) {
  for (const t of sc.tags || []) {
    if (typeof t !== "number" || t < 0 || t >= dict.length || typeof dict[t] !== "string") {
      tagOk = false; tagSample = { id: sc.id, t }; break;
    }
  }
  if (!tagOk) break;
}
check("标签下标都落在全局词典内", tagOk, tagSample);
check("perfIndex 都有名字", Object.values(out1.data.perfIndex).every((p) => p && typeof p.n === "string"),
  Object.entries(out1.data.perfIndex).slice(0, 2));

// ── 3. 再 pull：指纹一致 → reused ───────────────────────────────────────
const before = calls.length;
const out2 = await sync.refresh(host);
check("二次 pull reused", out2.info.reused === true, out2.info);
check("二次 pull 没有再取块", calls.slice(before).every((c) => !c.keys), calls.slice(before));

// ── 4. 服务端删块 → removed ────────────────────────────────────────────
const victim = cat.chunks.find((c) => c.key !== "preview").key;
catalogOverride = { ...cat, rev: (cat.rev || 0) + 1, chunks: cat.chunks.filter((c) => c.key !== victim) };
const out3 = await sync.refresh(host);
check("removed 命中删掉的块", out3.info.removed.length === 1 && out3.info.removed[0] === victim, out3.info);
check("镜像块数跟着减", !out3.data || out3.data.chunks === catalogOverride.chunks.length,
  out3.data && out3.data.chunks);

// ── 5. full：整份重下（只有首建 / 重建传）─────────────────────────────
catalogOverride = null;
const out4 = await sync.refresh(host, { full: true });
check("full 全部重拉", out4.info.changed.length === cat.chunks.length, out4.info);

// ── 6. 容量上限按配额算，不再写死 32MB ─────────────────────────────────
const st = await sync.stats();
const cap = st.capBytes;
check("cap = 配额一半（2G→1G，但不超过 512MB）", cap === 512 * 1024 * 1024, cap);

check("stats 记到块数与字节", st.hosts[host] && st.hosts[host].chunks === cat.chunks.length, st.hosts);

// ── 7. 本机 meta 记住镜像生成时间（服务端不可达时页头要用）──────────────
const li = await sync.localInfo(host);
check("localInfo 回镜像生成时间", li.generatedAt === cat.generatedAt * 1000, li);

console.log();
if (fails.length) {
  console.log("FAILED: " + fails.length);
  fails.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
console.log("ALL PASS");
