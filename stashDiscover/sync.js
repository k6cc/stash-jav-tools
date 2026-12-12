/*!
 * stashDiscover · 增量同步层（2026-12-11）
 *
 * 分工：服务端（py）是写者，负责按 ISO 周分块 + 算 hash + 写 catalog；
 *       本文件是读者，只负责「对指纹 → 拉变化块 → 写浏览器镜像 → 拼成渲染用结构」。
 * 取数不在这里：GraphQL 源由 py 的 sync_fetch 取，TPDB 由 discover.js 走 REST 取完交 sync_put。
 *
 * 为什么单独一个文件：discover.js 已 532KB、stashDiscover.js 723KB，同步层是纯数据逻辑、
 * 不碰 DOM，抽出来能把回归面收在一处（定稿 §15）。
 *
 * 依赖：window.SSD（runPluginOp / appUrl）。加载方式沿用 injectDiscoverScript()，不新增 yml 条目。
 *
 * 镜像结构（IndexedDB `ssdDiscoverSync`）：
 *   store `chunks`：{key:"<host>|<块key>", host, ck, hash, rows, at, bytes, gz, payload}
 *   store `meta`  ：{key:"<host>", fm, host, rev, windowDays, spillDays, at, chunks:{"<块key>":hash}}
 * 只存块，不存「拼好的全量」：块是同步单位，拼装是读的时候做的。
 */
(function () {
  "use strict";

  var SSD = window.SSD;
  if (!SSD || typeof SSD.runPluginOp !== "function") {
    console.warn("[SSD] sync.js: window.SSD 缺失 —— 主插件 JS 必须先加载");
    return;
  }

  var FM = 1;                       // 与 py 侧 SYNC_FMT 对齐，不一致就整源重拉
  var DB_NAME = "ssdDiscoverSync", DB_VER = 1;
  var ST_CHUNK = "chunks", ST_META = "meta";
  var CAP_FLOOR = 96 * 1024 * 1024; // 配额拿不到时的保守上限（gzip 后约等于 3 万条）
  var CAP_SHARE = 0.5;              // 拿到配额时只用到一半，剩下半个域留给 Stash 自己与别家缓存
  var CAP_MAX = 512 * 1024 * 1024;
  var PULL_BATCH_BYTES = 4 * 1024 * 1024;   // 单次 chunk_get 拉的块总字节上限

  var _dbP = null;
  var _capP = null;

  // ── IndexedDB ────────────────────────────────────────────────────────────
  function idbOpen() {
    if (_dbP) return _dbP;
    _dbP = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined" || !indexedDB) { resolve(null); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (_) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(ST_CHUNK)) {
          var os = db.createObjectStore(ST_CHUNK, { keyPath: "key" });
          os.createIndex("host", "host", { unique: false });
          os.createIndex("at", "at", { unique: false });
        }
        if (!db.objectStoreNames.contains(ST_META)) {
          db.createObjectStore(ST_META, { keyPath: "key" });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };     // 隐私模式：当不可用，调用方降级
      req.onblocked = function () { resolve(null); };
    });
    return _dbP;
  }

  function idbTx(store, mode, fn) {
    return idbOpen().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode), req;
        try { req = fn(tx.objectStore(store), tx); } catch (e) { reject(e); return; }
        tx.onerror = function () { reject(tx.error || new Error("idb tx error")); };
        tx.onabort = function () { reject(tx.error || new Error("idb tx abort")); };
        tx.oncomplete = function () { resolve({ value: req ? req.result : null }); };
      });
    });
  }

  function idbGet(store, key) {
    return idbTx(store, "readonly", function (os) { return os.get(key); })
      .then(function (r) { return r ? (r.value || null) : null; })
      .catch(function () { return null; });
  }
  function idbPut(store, rec) {
    return idbTx(store, "readwrite", function (os) { return os.put(rec); })
      .then(function (r) { return !!r; }).catch(function () { return false; });
  }
  function idbDelete(store, key) {
    return idbTx(store, "readwrite", function (os) { return os.delete(key); })
      .catch(function () { return null; });
  }
  function idbByHost(host) {
    return idbTx(ST_CHUNK, "readonly", function (os) {
      return os.index("host").getAll(host);
    }).then(function (r) { return (r && Array.isArray(r.value)) ? r.value : []; })
      .catch(function () { return []; });
  }
  function idbAllChunks() {
    return idbTx(ST_CHUNK, "readonly", function (os) { return os.getAll(); })
      .then(function (r) { return (r && Array.isArray(r.value)) ? r.value : []; })
      .catch(function () { return []; });
  }

  // ── gzip：不支持就存原文（不是失败，只是不压）─────────────────────────────
  function gzDeflate(text) {
    if (typeof CompressionStream !== "function" || typeof Blob !== "function") return Promise.resolve(null);
    try {
      var s = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
      return new Response(s).arrayBuffer().catch(function () { return null; });
    } catch (_) { return Promise.resolve(null); }
  }
  function gzInflate(buf) {
    try {
      var s = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Response(s).text();
    } catch (e) { return Promise.reject(e); }
  }

  // ── 容量：容量上限从浏览器配额推，不再写死 32MB ────────────────────────────
  // 32MB 是我们自己定的（见 discover.js §2.3b），不是浏览器限制：Chrome 按可用磁盘给
  // 单个域很大配额，移动端 Safari 也在 GB 级。写死 32MB 只有在「一条记录 = 一个源全部
  // 场景」时才合理——那种粒度一淘汰就是整源丢；改成按块存（平均 150KB）之后，可以放心
  // 把上限推到配额的一半，超了从最旧的块开始删，删的那块下次只补它。
  function capBytes() {
    if (_capP) return _capP;
    _capP = new Promise(function (resolve) {
      var est = (typeof navigator !== "undefined" && navigator.storage && navigator.storage.estimate)
        ? navigator.storage.estimate() : Promise.resolve(null);
      est.then(function (r) {
        var quota = (r && r.quota) || 0;
        if (!quota) { resolve(CAP_FLOOR); return; }
        resolve(Math.max(CAP_FLOOR, Math.min(Math.floor(quota * CAP_SHARE), CAP_MAX)));
      }, function () { resolve(CAP_FLOOR); });
    });
    return _capP;
  }

  // 只淘汰本层自己的块；从最旧（at）删到 85% 线下，删掉的那块下次 pull 会自动补。
  function enforceCap() {
    return Promise.all([idbAllChunks(), capBytes()]).then(function (a) {
      var recs = a[0], cap = a[1];
      if (!recs.length) return 0;
      var total = 0;
      recs.forEach(function (r) { total += (r && r.bytes) || 0; });
      if (total <= cap) return 0;
      recs.sort(function (x, y) { return (x.at || 0) - (y.at || 0); });
      var i = 0;
      while (total > cap * 0.85 && i < recs.length) {
        total -= (recs[i].bytes || 0);
        idbDelete(ST_CHUNK, recs[i].key);
        i++;
      }
      console.info("[SSD] sync: evicted " + i + " chunk(s) to stay under " + Math.round(cap / 1048576) + "MB");
      return i;
    });
  }

  // ── 元信息（每源每口径一份指纹表）──────────────────────────────────────────
  // 口径（scope）：perf = 演员维度（最新页/关注页）；studios = 工作室维度（工作室 tab）。
  // 两者场景集合不同（工作室含"演员没入库"的条目），存储键分开，互不覆盖。
  var SCOPE_PERF = "perf", SCOPE_STUDIOS = "studios";
  function normScope(scope) { return scope === SCOPE_STUDIOS ? SCOPE_STUDIOS : SCOPE_PERF; }
  function nsKey(host, scope) {
    var s = normScope(scope);
    return s === SCOPE_PERF ? String(host) : String(host) + "#" + s;
  }
  function metaKey(h) { return String(h); }
  function chunkKey(h, ck) { return String(h) + "|" + ck; }

  function metaGet(h) {
    return idbGet(ST_META, metaKey(h)).then(function (m) {
      if (!m || m.fm !== FM) return null;
      if (!m.chunks || typeof m.chunks !== "object") return null;
      return m;
    });
  }

  function metaPut(h, scope, cat, hashes) {
    return idbPut(ST_META, {
      key: metaKey(h),
      fm: FM,
      host: h,
      scope: normScope(scope),
      rev: cat.rev || 0,
      windowDays: cat.windowDays || 0,
      spillDays: cat.spillDays || 0,
      favSig: cat.favSig || "",
      // 镜像真实的生成时间（catalog.generatedAt，毫秒）：服务端不可达时首屏改读本机块，
      // 页头还要能说出「这份镜像是什么时候生成的」（2026-12-12）
      generatedAt: catAt(cat),
      at: Date.now(),
      chunks: hashes,
    });
  }

  // ── 拉取：对指纹 → 只取变化块 ────────────────────────────────────────────
  // 返回 {host, scope, rev, changed:[块key], removed:[块key], bytes, rows, reused:bool}
  // full=true 才整份重下（首建 / 设置页「重建本源镜像」）。主刷新不要传 full：
  // sync_fetch 已经把 catalog 的块哈希更新了，按哈希比对本就能认出变了的那几块。
  // catalog.generatedAt 是秒（py 用 int(time.time())）→ 统一换成毫秒给页头用；
  // 缺字段/异常值回 0，调用方据此退回「本页落地时间」。
  function catAt(cat) {
    var s = Number((cat && cat.generatedAt) || 0);
    if (!s) return 0;
    return s < 1e12 ? s * 1000 : s;
  }

  function pull(host, opts) {
    opts = opts || {};
    var full = !!opts.full;
    var scope = normScope(opts.scope);
    var h = nsKey(host, scope);
    // opts.catalog：调用方刚问过服务端 catalog（角标轮询就是这么做的），
    // 别为了同一份 1KB 再发一次
    var catP = opts.catalog ? Promise.resolve(opts.catalog)
                            : SSD.runPluginOp({ mode: "chunk_get", host: host, scope: scope })
                                .then(function (r) { return (r && r.catalog) || null; });
    return catP.then(function (cat) {
      if (!cat || !cat.chunks) throw new Error("服务端没有这个口径的缓存（先跑一次取数）");
      if (cat.fm !== FM) throw new Error("catalog 格式 " + cat.fm + " 与本端 " + FM + " 不一致");

      var remote = {};
      var rows = 0, bytes = 0;
      cat.chunks.forEach(function (c) {
        if (!c || !c.key) return;
        remote[c.key] = c.hash || "";
        rows += c.rows || 0;
        bytes += c.bytes || 0;
      });

      return metaGet(h).then(function (local) {
        var localHashes = (local && local.chunks) || {};
        var needFull = full || !local;
        var changed = [], removed = [];
        cat.chunks.forEach(function (c) {
          if (!c || !c.key) return;
          if (needFull || localHashes[c.key] !== c.hash) changed.push(c.key);
        });
        Object.keys(localHashes).forEach(function (k) {
          if (!(k in remote)) removed.push(k);
        });

        if (!changed.length && !removed.length) {
          // 没有变化也把 catalog 元信息写回：镜像生成时间（generatedAt）要能读到 ——
          // 服务端不可达时首屏只读本机块，页头还得说出镜像是什么时候生成的；
          // 只写这一个 1KB 记录，块一个都不动（2026-12-12）
          return metaPut(h, scope, cat, localHashes).then(function () {
            return { host: host, scope: scope, rev: cat.rev, changed: [], removed: [],
                     bytes: bytes, rows: rows, reused: true, generatedAt: catAt(cat) };
          });
        }

        // 丢掉已经不在服务端的块（full 替换后源站删条目、窗口滑出去的块）
        return Promise.all(removed.map(function (k) { return idbDelete(ST_CHUNK, chunkKey(h, k)); }))
          .then(function () { return fetchChunks(h, host, scope, cat, changed, localHashes); })
          .then(function (hashes) {
            return metaPut(h, scope, cat, hashes).then(function () {
              return { host: host, scope: scope, rev: cat.rev, changed: changed, removed: removed,
                       bytes: bytes, rows: rows, reused: false, generatedAt: catAt(cat) };
            });
          });
      });
    });
  }

  // 按体积分批请求，单次不超过 PULL_BATCH_BYTES（局域网无所谓，慢速网络下这一层是保险）
  function fetchChunks(h, host, scope, cat, keys, localHashes) {
    var byKey = {};
    cat.chunks.forEach(function (c) { if (c && c.key) byKey[c.key] = c; });
    var batches = [], cur = [], curBytes = 0;
    keys.forEach(function (k) {
      var b = (byKey[k] && byKey[k].bytes) || 0;
      if (cur.length && curBytes + b > PULL_BATCH_BYTES) { batches.push(cur); cur = []; curBytes = 0; }
      cur.push(k); curBytes += b;
    });
    if (cur.length) batches.push(cur);

    var hashes = {};
    Object.keys(localHashes).forEach(function (k) {
      if (!(k in byKey)) return;
      hashes[k] = localHashes[k];
    });
    cat.chunks.forEach(function (c) { if (c && c.key && keys.indexOf(c.key) === -1) hashes[c.key] = c.hash || ""; });

    var chain = Promise.resolve();
    batches.forEach(function (ks) {
      chain = chain.then(function () {
        return SSD.runPluginOp({ mode: "chunk_get", host: host, scope: scope, keys: ks }).then(function (r) {
          var got = (r && r.chunks) || {};
          var missing = (r && r.missing) || [];
          if (missing.length) console.warn("[SSD] sync: 块缺失", host, scope, missing);
          return Promise.all(ks.map(function (k) {
            var ch = got[k];
            if (!ch) return null;
            return saveChunk(h, ch).then(function () {
              hashes[k] = ch.hash || (byKey[k] && byKey[k].hash) || "";
            });
          }));
        });
      });
    });
    return chain.then(function () { return hashes; });
  }

  function saveChunk(h, ch) {
    var text = JSON.stringify(ch);
    return gzDeflate(text).then(function (buf) {
      return idbPut(ST_CHUNK, {
        key: chunkKey(h, ch.key),
        host: h,
        ck: ch.key,
        hash: ch.hash || "",
        rows: ch.rows || 0,
        fm: ch.fm || FM,
        at: Date.now(),
        bytes: buf ? buf.byteLength : text.length,
        gz: !!buf,
        payload: buf || text,
      });
    });
  }

  // ── 拼装：把块合成 discover.js 现在用的结构 ────────────────────────────────
  // 块里的 tags 是「块内下标」，拼装时必须重映射到全局 tagDict，否则筛选会指错词。
  function assemble(h) {
    h = String(h);
    return idbByHost(h).then(function (recs) {
      if (!recs.length) return null;
      recs.sort(function (x, y) { return String(x.ck || "").localeCompare(String(y.ck || "")); });
      var loads = recs.map(function (rec) {
        var p = rec.gz ? gzInflate(rec.payload) : Promise.resolve(String(rec.payload));
        return p.then(function (text) {
          try { return JSON.parse(text); } catch (_) { return null; }
        }).catch(function () { return null; });
      });
      return Promise.all(loads).then(function (chunks) {
        var tagDict = [], tagIdx = {};
        var perfIndex = {}, scenes = [], seen = {};
        chunks.forEach(function (ch) {
          if (!ch) return;
          var dict = ch.tagDict || [];
          var map = new Array(dict.length);
          for (var i = 0; i < dict.length; i++) {
            var nm = dict[i];
            var gi = tagIdx[nm];
            if (gi === undefined) { gi = tagDict.length; tagDict.push(nm); tagIdx[nm] = gi; }
            map[i] = gi;
          }
          var pi = ch.perfIndex || {};
          Object.keys(pi).forEach(function (id) {
            if (!perfIndex[id]) perfIndex[id] = pi[id];
          });
          (ch.scenes || []).forEach(function (sc) {
            if (!sc || !sc.id || seen[sc.id]) return;
            seen[sc.id] = 1;
            if (sc.tags && sc.tags.length) {
              var t = new Array(sc.tags.length);
              for (var j = 0; j < sc.tags.length; j++) {
                var x = sc.tags[j];
                t[j] = (map[x] === undefined) ? x : map[x];
              }
              sc.tags = t;
            }
            scenes.push(sc);
          });
        });
        scenes.sort(function (a, b) {
          var da = String(a.release_date || ""), db = String(b.release_date || "");
          if (da !== db) return da < db ? 1 : -1;
          return String(a.id || "") < String(b.id || "") ? 1 : -1;
        });
        return { host: h, scenes: scenes, perfIndex: perfIndex, tagDict: tagDict, chunks: recs.length };
      });
    });
  }

  // 上次同步（pull 完成）的本地时间戳：调用方用它判断"要不要再去源站补一轮增量"
  function lastSync(host, scope) {
    return idbGet(ST_META, metaKey(nsKey(host, scope))).then(function (m) { return (m && m.at) || 0; });
  }

  // ── 对外 ────────────────────────────────────────────────────────────────
  // 对外：refresh = 对指纹（必要时取块）+ 拼装。
  // 即使这一轮没有任何块变化（reused）也要拼一份出来 —— 调用方拿它直接渲染，
  // 拼装是纯本机操作，比让调用方自己判断"要不要读"简单。
  function refresh(host, opts) {
    opts = opts || {};
    var h = nsKey(host, opts.scope);
    return pull(host, opts).then(function (info) {
      return assemble(h).then(function (data) { return { info: info, data: data }; });
    }).then(function (out) {
      return enforceCap().then(function () { return out; });
    });
  }

  function stats() {
    return Promise.all([idbAllChunks(), capBytes()]).then(function (a) {
      var recs = a[0], byHost = {};
      recs.forEach(function (r) {
        var h = r.host || "?";
        if (!byHost[h]) byHost[h] = { chunks: 0, rows: 0, bytes: 0 };
        byHost[h].chunks++;
        byHost[h].rows += r.rows || 0;
        byHost[h].bytes += r.bytes || 0;
      });
      return { capBytes: a[1], hosts: byHost, total: recs.length };
    });
  }

  // 清掉整层（换源、初始化插件用）
  function clearAll() {
    return Promise.all([
      idbTx(ST_CHUNK, "readwrite", function (os) { return os.clear(); }).catch(function () { return null; }),
      idbTx(ST_META, "readwrite", function (os) { return os.clear(); }).catch(function () { return null; }),
    ]).then(function () { return true; });
  }

  // 本机 meta 记着上次 pull 时的版本（含镜像生成时间）：服务端不可达、只读本机块渲染时，
  // 页头要靠它说「这份镜像什么时候生成的」，不能退化成「刚刚更新」（2026-12-12）。
  function localInfo(h) {
    return metaGet(nsKey(h)).then(function (m) {
      return { generatedAt: (m && m.generatedAt) || 0, at: (m && m.at) || 0 };
    }, function () { return { generatedAt: 0, at: 0 }; });
  }

  // 对外只暴露调用方真正在用的成员（2026-12-12 收口）：fmt / pull / lastSync /
  // capBytes / enforceCap 五个全仓零引用，删掉；它们仍是本文件内部函数。
  SSD.sync = {
    nsKey: nsKey,
    assemble: assemble,
    refresh: refresh,
    stats: stats,
    clearAll: clearAll,
    localInfo: localInfo,
  };
})();
