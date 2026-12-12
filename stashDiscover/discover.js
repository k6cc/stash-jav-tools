/* ──────────────────────────────────────────────────────────────────────────
 * stashDiscover — discover.js（"发现"导航页内容模块）
 * 加载条件：主 JS 的 maybeLoadDiscover() 按 enableDiscoverPage 设置 +
 * localStorage 缓存注入本文件；开关关闭时本文件完全不进浏览器（§1）。
 * 职责边界：导航按钮与 /plugins/stashDiscover 路由壳由主 JS 顶层同步注册
 * （可靠时序波次）；本文件只提供页面组件（window.SSD.discoverMount +
 * "ssd:discover-ready" 事件）与页内全部内容渲染。
 * 依赖：window.SSD（主 JS 导出的共享命名空间，见 stashDiscover.js 尾部）。
 * 设计规范：docs/archive/stashdiscover/design.md（历史定稿）；当前开发上下文见
 * docs/dev/stashdiscover/handoff.md。
 * 主题跟随：--sx-* token 由主模块 stashDiscover.js 采样派生并挂在 :root
 * （2026-11-30 从本文件搬出），本页只消费不生产。
 * ────────────────────────────────────────────────────────────────────────── */
(function () {
  "use strict";

  var SSD = window.SSD;
  if (!SSD) {
    console.warn("[SSD] discover.js: window.SSD missing — main plugin JS must load first");
    return;
  }
  if (!window.PluginApi || !window.PluginApi.React) {
    console.warn("[SSD] discover.js: PluginApi/React unavailable on this Stash — page module skipped");
    return;
  }
  var tc = SSD.tc;
  // 标签筛选（K1）：规则/面板与演员 tab 共用同一套实现，筛选函数由本页自己写
  // （本页的卡片是 item 包装，tab 是 item.scene，两边的数据形状不一样）
  var TF = SSD.tagFilter || null;


  // ═══ P2: 数据管线（设计文档 §4/§5，binge 已验证模式）═════════════════════
  // 总览一进来就同时发 4 个数据集，全站榜/演员榜会跟整屏扫描的那两条大请求
  // 抢同一条 3 并发通道和带宽：轻查询平时 1.5–6s，被压着时实测破 15s。
  // 慢主要是源与节点链路，不是体积（用户实测同一批数据 4–13s 波动），所以给
  // 一到两倍余量即可；再宽只是把「慢」变成「等更久才失败」。
  var BOX_TIMEOUT = 20000;
  // 整屏扫描（200 位演员一批 / 工作室分页）单次回几百条场景。旧注释记「100 位
  // 12–30s」，2026-12-02 实测那是慢链路在下载响应体：全速单批 1.7–4.4s、2 Mbps
  // 约 25s，耗时大头是体积不是源端计算（去演员头像后一批 2.83MB → 0.80MB）。
  // 35s 覆盖实测上沿，体积下来后也不收紧 —— 15s 在 2 / 1 Mbps 下两次尝试都被掐断。
  // 超时即判失败、不再重试：剩余预算放不下完整一次，重试只是把失败推迟 10 秒
  // （实测 46.2s → 35.0s，判定见 stashDiscover.js 的 retryWaitFor）。
  var BOX_TIMEOUT_HEAVY = 35000;
  // 200（2026-12-11，试运行值）：线上库真实 200 个 stash_id 连发十次全部 HTTP 200、
  // 无 errors，单页 1.0–3.8s。id 列表长度近固定成本（100 个 uuid 1.38s / 800 个 1.63s），
  // 所以放大只降批次数（4000 演员 40 → 20 批），不抬单请求耗时；代价是失败重跑粒度变大。
  var PERFORMER_BATCH = 200;      // §4.1 演员分批
  var BATCH_CONCURRENCY = 3;      // binge 实测：3 宽并发对源友好且冷加载快
  // 批数 > 20 的库把并发压到 2（突发更平）；按「批数」判，不按演员数，批大小再变不用改公式。
  function batchConcurrency(total) { return total > 20 ? 2 : 3; }
  // 500（2026-12-11）：源不封顶 per_page，但单响应 ≈ 条数 × 2.3–3.1KB，500 条 ≈ 1.1–1.55MB
  // 是慢网/反代的安全区间（1000 条 2.2–3MB 会逼近 35s 档）；count 制终止兼容偷降源的盒
  var BOX_PAGE_SIZE = 500;
  var BOX_MAX_PAGES = 20;         // ×500 = 1 万条/批，只兜「源忽略 page」的死循环
  // §5 热门榜取头部 100 条（源端单页上限），仍只发 page:1、不翻页 —— 提升只加
  // 单次 payload，请求次数不变。实测 30→100：javstash 2.91s→2.93s / 58→195KB，
  // stashdb 1.86s→2.47s / 130→411KB；slim 后缓存约 117K 字符，占单键预算 3.2%。
  var TRENDING_PER_PAGE = 100;
  // 累计热度榜（K3）：POPULARITY 是「在 stash-box 上匹配过该场景的用户数」，
  // 也是源端单页 100 的上限 —— 取前 100 就够做榜，不再翻页
  var POPULAR_PER_PAGE = 100;
  var STUDIO_PAGE_SIZE = 500;     // §4.6 工作室管线（与发现页同一档；每页都要重发整份 studios 列表）
  // 显示上限（设置页可改；分组/详情内不受限 — 用户 2026-10-25 第七轮）
  // 2026-12-03 拆成五个口径：总览演员/共演/工作室、最新列表、工作室列表。
  // 旧 capPerActor/capPerStudio 没有迁移写入，读取时按旧键兜底即可 —— 用户
  // 改过任一新键就以新键为准；没改过的老用户继续得到原来的观感。
  function prefCap(key, legacyKey, dflt) {
    var p = dpPrefs();
    var v = p[key];
    if (v === undefined || v === null || v === "") v = legacyKey ? p[legacyKey] : undefined;
    return Math.max(1, toNum(v, dflt));
  }
  function overviewCapPerActor() { return prefCap("overviewCapPerActor", "capPerActor", 2); }
  function latestCapPerActor() { return prefCap("latestCapPerActor", "capPerActor", 6); }
  function overviewCapPerStudio() { return prefCap("overviewCapPerStudio", "capPerStudio", 2); }
  function studioListCapPerStudio() { return prefCap("studioListCapPerStudio", null, 6); }
  function overviewCoStarPerSource() { return prefCap("overviewCoStarPerSource", null, 2); }
  var CACHE_TTL_MS = 12 * 3600 * 1000;        // §4.4 12h 新鲜期
  var CACHE_STALE_MAX_MS = 7 * 24 * 3600 * 1000; // SWR 陈旧兜底 7d
  var TRENDING_PERF_CACHE_TTL_MS = 6 * 3600 * 1000;
  // 条数护栏只防内存/序列化失控；真正的体积由 cacheWrite 的字符预算决定。
  // 4000 演员 / 30 天窗口外推约 3200 条（实测每 100 位高出片演员 30 天约 80 条），
  // 8000 条留一倍余量（2026-12-09）。
  var CACHE_SCENES_CAP = 8000;
  var LS_PREFIX = "SSD:dp:";

  // 读不出来的键要删掉（用户 2026-11-27 回归 F6/F7）：留着只会永久占配额、
  // 每次进入都白 parse 一次，而且偏好坏了会静默失效且无法自愈。
  function purgeBadKey(key, raw, tag) {
    try { localStorage.removeItem(key); } catch (_) {}
    console.warn("[SSD] dropped unreadable key " + key + " (" + tag + ", " + String(raw || "").length + " chars)");
  }

  // 启动时整片扫一遍：主 JS 和本文件都会往 SSD:dp:* 里写，逐个 reader 打补丁容易漏，
  // 这里一次性把解析不了的键清掉（F6 的兜底）。
  function sweepBadDpKeys() {
    var n = 0;
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(LS_PREFIX) !== 0) continue;
        var raw = localStorage.getItem(k);
        if (!raw) continue;
        try { JSON.parse(raw); } catch (e) { localStorage.removeItem(k); n++; }
      }
    } catch (_) {}
    if (n) console.warn("[SSD] dropped " + n + " unreadable SSD:dp key" + (n === 1 ? "" : "s") + " on boot");
  }

  // ── 2.0 设置与数据源（§3.6/§4.5）──────────────────────────────────────────
  // yml 设置（服务端）负责低频项；这份 prefs 是发现页弹窗写的，经主 JS 的
  // SSD.dpSharedPrefs 同步到 plugin-data（2026-12-02），本地只当镜像。
  function dpPrefs() {
    var key = LS_PREFIX + "prefs";
    var raw;
    try { raw = localStorage.getItem(key); } catch (_) { return {}; }
    if (!raw) return {};
    try {
      var p = JSON.parse(raw);
      return (p && typeof p === "object") ? p : {};
    } catch (err) {
      // 坏了一份偏好就永远读不回用户自己的设置，删掉让它回默认（F7）
      purgeBadKey(key, raw, "prefs json");
      return {};
    }
  }

  function toNum(v, dflt) {
    var n = parseInt(v, 10);
    return isNaN(n) ? dflt : n;
  }

  // ── 性别偏好（2026-11-28）────────────────────────────────────────────────
  // 一份偏好管六处：近期热门 / 累计热门 / 共同出演 / 热门演员榜 / 工作室场景
  // 的可见性，以及入库时写入哪些演员。默认「女 + 跨女」—— 必须和 v2.9.0 之前
  // 热门演员榜里硬编码的那两个值一致，否则老用户升级后榜单会突然换一批人。
  var GENDERS_DEFAULT = ["FEMALE", "TRANSGENDER_FEMALE"];
  // 图标参考 binge 的 GenderIcon：手绘 24×24、1.8 描边、currentColor —— 字符版
  // 「⚧♀」在设置页会挤成两个字形（用户 2026-11-28：「不好看」），所以换 SVG。
  var GENDER_SVG = {
    FEMALE: '<g><circle cx="12" cy="9" r="4.5"/><path d="M12 13.5v7"/><path d="M9 17.5h6"/></g>',
    MALE: '<g><circle cx="10" cy="14" r="4.5"/><path d="M13.2 10.8L20 4"/><path d="M14 4h6v6"/></g>',
    TRANSGENDER_FEMALE: '<g><circle cx="12" cy="11" r="4"/><path d="M12 15v6"/><path d="M9.5 18.5h5"/>' +
      '<path d="M9.1 8.1L5 4"/><path d="M5 4h3.5M5 4v3.5"/></g>',
    TRANSGENDER_MALE: '<g><circle cx="10" cy="14" r="4"/><path d="M12.8 11.2L20 4"/><path d="M14 4h6v6"/>' +
      '<path d="M14.5 9.5l3 3"/></g>',
    NON_BINARY: '<g><circle cx="12" cy="12" r="4"/><path d="M12 3v5"/><path d="M12 16v5"/></g>',
  };
  function genderIconSvg(g, size) {
    var body = GENDER_SVG[g];
    if (!body) return "";
    var px = size || 18;
    return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      body + "</svg>";
  }
  var GENDER_OPTS = [
    { value: "FEMALE", zh: "女性", en: "Female" },
    { value: "MALE", zh: "男性", en: "Male" },
    { value: "TRANSGENDER_FEMALE", zh: "跨性别女性", en: "Trans female" },
    { value: "TRANSGENDER_MALE", zh: "跨性别男性", en: "Trans male" },
    { value: "NON_BINARY", zh: "非二元", en: "Non-binary" },
  ];
  function isValidGender(g) {
    for (var i = 0; i < GENDER_OPTS.length; i++) if (GENDER_OPTS[i].value === g) return true;
    return false;
  }
  // 解析顺序：缺省 / 空数组 / 全是脏值 → 回默认（不能让一次坏写入把功能永久关死）
  function genderFilterPrefs(p) {
    var a = (p || dpPrefs()).genderFilter;
    if (!Array.isArray(a)) return GENDERS_DEFAULT.slice();
    var ok = a.filter(isValidGender);
    return ok.length ? ok : GENDERS_DEFAULT.slice();
  }

  // 发现页回看窗口（用户 2026-10-26）：总览短窗、演员 tab 长窗，两者独立。
  // 发现页窗口是 prefs 里的 key（镜像在 localStorage，随设置同步到服务器）；
  // 演员 tab 仍用插件设置。
  var DP_LOOKBACK_DEFAULT = 30;
  function dpRecentDays() {
    var v = toNum(dpPrefs().recentDays, DP_LOOKBACK_DEFAULT);
    return v < 0 ? DP_LOOKBACK_DEFAULT : v;
  }

  function lookbackText(days, zh) {
    if (days > 0) return zh ? "回看 " + days + " 天" : "lookback " + days + "d";
    return zh ? "回看：不限" : "lookback: unlimited";
  }

  // 「预告（未上映）也计入统计」（用户 2026-12-03 定，2026-12-08 补定语义）：
  // 关闭 = 预告不参与统计、未读、红框、计数，关注页把它排到组内末尾；
  // 开启 = 把预告当已发布处理（参与未读与排序，点开即记为已读）；
  // 无论开关如何，列表与详情都照常显示预告。
  // 与「关注演员新发布提醒」是两个独立维度，不互为父子：后者是强提醒总闸（导航
  // 数字角标），本开关只决定预告算不算进由场景数据派生的统计口径。
  function notifyPreviewScenes() { return dpPrefs().notifyPreviewScenes === true; }
  function isPreviewScene(sc) {
    return !!(sc && sc.release_date && sc.release_date > SSD.localDateStr(new Date()));
  }
  // 分组的「统计口径」场景：关闭时剔除预告，开启后等于全量。
  // 页头 / 总览计数 / 未读 / 排序 / 过滤页 meta 统一走这里，保证口径一致。
  // 演员组只有 items（全量）；工作室组额外提供 allItems，items 始终是已发布那份。
  function statItems(g) {
    if (!g) return [];
    var all = g.allItems || g.items || [];
    if (notifyPreviewScenes()) return all;
    if (g.allItems) return g.items || [];
    return all.filter(function (it) { return !isPreviewScene(it.scene); });
  }
  function previewItems(g) {
    var all = (g && (g.allItems || g.items)) || [];
    return all.filter(function (it) { return isPreviewScene(it.scene); });
  }
  // 关注分组体的组内顺序：已发布在前、预告沉底（用户 2026-12-08）。
  // 只在「预告不计入统计」时调用 —— 开关开启时预告等同已发布，关注组纯按
  // sortItems 的排序走。只服务关注组，其它列表（最新 / 热门 / 两类详情）保持
  // sortItems 的全局排序，所以这里不改 sortItems。稳定分区（不用比较器）：已发布
  // 进入时的顺序（日期倒序，或选「未读场景」时的未读优先）；预告块内部按档期
  // 升序（近的在前），与「最新-预告」子 tab 的默认顺序一致。
  // 开销：单次 O(n) 分区 + 预告块排序，40 条约 7µs（本机实测），不必做缓存。
  function previewLastList(list) {
    var pub = [], prev = [];
    (list || []).forEach(function (it) {
      (isPreviewScene(it.scene) ? prev : pub).push(it);
    });
    prev.sort(function (a, b) {
      return String(a.scene.release_date || "").localeCompare(String(b.scene.release_date || ""));
    });
    return pub.concat(prev);
  }
  function statNewest(g) {
    if (!g) return "";
    if (notifyPreviewScenes()) return g.allNewest || g.newest || "";
    if (g.publishedNewest != null) return g.publishedNewest || "";
    // 工作室组的 items 本来就是已发布那份；演员旧数据没有 publishedNewest，
    // 现算一遍保证「最新」不会取到预告日期。
    if (g.allItems) return g.newest || "";
    var best = "";
    statItems(g).forEach(function (it) {
      var d = (it.scene && it.scene.release_date) || "";
      if (d > best) best = d;
    });
    return best;
  }
  // 演员 / 工作室过滤页 meta：关闭时有预告才多一段「M 部预告」。
  // N 关闭只算已发布，开启为全量；只有预告时 N=0、最新自然为空 → 「—」。
  function statMetaText(g) {
    var n = statItems(g).length;
    var newest = statNewest(g) || "—";
    if (notifyPreviewScenes()) {
      return tc(n + " 部新作品 · 最新 " + newest, n + " new · newest " + newest);
    }
    var m = previewItems(g).length;
    return m
      ? tc(n + " 部新作品 · " + m + " 部预告 · 最新 " + newest,
           n + " new · " + m + " preview · newest " + newest)
      : tc(n + " 部新作品 · 最新 " + newest, n + " new · newest " + newest);
  }
  // 演员卡排序跟卡片展示同口径：先按当前统计口径的场景数降序，再按该口径
  // 的最新日期降序。不能再直接拿 g.items.length / g.newest，否则关闭「预告
  // 也计入统计」时，卡片上的「新作 N / 最新」和背后的排序键会各算一套。
  function sortActorGroupsByStats(list) {
    if (!list || list.length < 2) return list;
    var dec = list.map(function (g, i) {
      return { g: g, i: i, n: statItems(g).length, newest: statNewest(g) };
    });
    dec.sort(function (a, b) {
      if (b.n !== a.n) return b.n - a.n;
      var byDate = String(b.newest).localeCompare(String(a.newest));
      return byDate || (a.i - b.i);
    });
    for (var i = 0; i < dec.length; i++) list[i] = dec[i].g;
    return list;
  }
  // 兼容旧调用点：语义已从「提醒」升级为「统计」，实现保持同一份
  function notifyItems(g) { return statItems(g); }
  function notifyNewest(g) { return statNewest(g); }
  // 单个演员/工作室分组里还没读的场景数。关注页计数、演员卡角标、
  // 工作室 chip 圆点都走这一份口径，避免三处各算一遍。
  function groupUnreadCount(g) {
    if (!g) return 0;
    var n = 0;
    notifyItems(g).forEach(function (it) {
      if (!readIs(it.endpoint, it.scene.id)) n++;
    });
    return n;
  }

  // 关注页行文案（2026-12-03 定稿矩阵）：关闭时预告单独成段，只有预告时
  // 不写「0 部新作品」；开启时全量合并成一条，不再单列预告。
  function followSubText(g, unread) {
    if (!g) return tc("回看期内暂无新作品", "No new releases in the lookback window");
    var pubN = statItems(g).length;
    var prevN = previewItems(g).length;
    var readText = unread ? unread + " 部未读" : "已读";
    if (notifyPreviewScenes()) {
      var allN = (g.items || []).length;
      return tc(allN + " 部新作品 · " + readText,
        allN + " new · " + (unread ? unread + " unread" : "all read"));
    }
    if (!pubN && prevN) return tc(prevN + " 部预告", prevN + " preview");
    return tc(pubN + " 部新作品 · " + (prevN ? prevN + " 部预告 · " : "") + readText,
      pubN + " new · " + (prevN ? prevN + " preview · " : "") +
      (unread ? unread + " unread" : "all read"));
  }


  // 活动数据源：prefs.source（下拉存的 endpoint）→ yml preferredBox（域名片段，
  // 和演员/工作室 tab 同一套 endpoint 子串）→ 第一个源。
  // 一律按 endpoint（域名）比，**不看 box 名** —— 名字只用于下拉展示
  // （brandNameForEndpoint，没有映射就显示 box 名）。
  function resolveSource(boxes, ymlSettings) {
    var prefs = dpPrefs();
    var wanted = String(prefs.source || "").trim().toLowerCase();
    var pick = null;
    if (wanted) {
      for (var i = 0; i < boxes.length; i++) {
        if (String(boxes[i].endpoint).toLowerCase() === wanted) { pick = boxes[i]; break; }
      }
    }
    if (!pick) {
      var frag = String((ymlSettings && ymlSettings.preferredBox) || "").trim().toLowerCase();
      if (frag) {
        for (var j = 0; j < boxes.length; j++) {
          if (String(boxes[j].endpoint).toLowerCase().indexOf(frag) !== -1) { pick = boxes[j]; break; }
        }
      }
    }
    if (!pick) pick = boxes[0] || null;
    return pick ? { name: pick.name, endpoint: pick.endpoint, apiKey: pick.api_key || "", host: hostOf(pick.endpoint) } : null;
  }

  function hostOf(endpoint) {
    try { return new URL(endpoint).host; } catch (_) { return String(endpoint || ""); }
  }

  // ── 失败原因回填（2026-12-09）─────────────────────────────────────────────
  // 取数层把 kind/status 记进 SSD 的失败槽位；这里在「本来要抛 null」的位置换成
  // 带原因的错误，页面上就能显示「鉴权失败（stashdb.org · HTTP 401）」而不是
  // 统一一句 Unknown error (partial fetch failure)。since = 本轮请求开始时间，
  // 早于它的旧原因不认。
  function failOf(host, since, extra) {
    var hit = SSD.boxFailOf ? SSD.boxFailOf(host, since) : null;
    var e = new Error("");
    e.ssdKind = (hit && hit.kind) || "blocked";
    var bits = [];
    if (host) bits.push(host);
    if (hit && hit.status) bits.push("HTTP " + hit.status);
    else if (hit && hit.message) bits.push(String(hit.message));
    if (extra) bits.push(extra);
    e.message = bits.join(" · ");
    e.boxFail = hit || null;
    return e;
  }
  // 批量批次进度：只给文案用（哪些批已在暂存里，重试只补失败批）
  var _batchStat = null;   // { ok, total, at }
  function batchNote(since) {
    if (!_batchStat || _batchStat.at < since) return "";
    return tc("已就位 " + _batchStat.ok + "/" + _batchStat.total + " 批",
      _batchStat.ok + "/" + _batchStat.total + " batches ready");
  }

  // ── 2.6 会话级本地查询 memo（refresh / SCENE_SAVED_EVENT 时失效）─────────
  var _memo = { linked: {}, owned: null, studios: null };
  // 入库后 ownedKeys 变了：光清内存不够，owned.v1 里那份旧快照会被 loadLinkedOwned
  // 直接读回来 —— 表现就是「已经入库的片还在最新里挂着」。置脏即跳过磁盘快照。
  var _localDirty = false;

  function invalidateLocalMemos() {
    _memo = { linked: {}, owned: null, studios: null };
    _localDirty = true;
  }

  // 库内演员（当前源有 stash_id 关联）→ [{localId, stashId, name, image, favorite}]
  function loadLinkedPerformers(endpoint) {
    if (_memo.linked[endpoint]) return _memo.linked[endpoint];
    var p = SSD.callGQL(
      // gender（2026-11-28）：性别偏好要「不符的演员干脆不查」，得先知道本地演员的性别
      "query{findPerformers(filter:{per_page:-1}){performers{id name favorite image_path gender stash_ids{endpoint stash_id}}}}"
    ).then(function (data) {
      var out = [];
      var perfs = (((data || {}).findPerformers || {}).performers) || [];
      perfs.forEach(function (p2) {
        var ids = p2.stash_ids || [];
        for (var i = 0; i < ids.length; i++) {
          if (ids[i].endpoint === endpoint && ids[i].stash_id) {
            out.push({
              localId: String(p2.id), stashId: String(ids[i].stash_id),
              name: p2.name || "", image: p2.image_path || null, favorite: !!p2.favorite,
              gender: p2.gender || "",
            });
            break;
          }
        }
      });
      return out;
    });
    _memo.linked[endpoint] = p;
    p.catch(function () { if (_memo.linked[endpoint] === p) _memo.linked[endpoint] = null; });
    return p;
  }

  // 番号判重开关（yml codeDedupe，默认关）：关着时「库里同番号」不算已拥有。
  // 主 JS 负责解析设置并缓存，这里只读同步判定值 —— 每轮管线取一次即可。
  function codeDedupeOn() {
    try { return !!(SSD && SSD.codeDedupeOn && SSD.codeDedupeOn()); } catch (_) { return false; }
  }

  // 全库已拥有键（§4.3 双键）：stash_id_endpoint NOT_NULL 一次性扫（binge 实测：
  // 131k 场景库 2.64MB/1.19s，不加过滤反而 4.47MB/12s）
  // code 键照建不误，用不用由 codeDedupeOn() 在比较处决定（开关切换不必重扫）。
  function loadOwnedKeys() {
    if (_memo.owned) return _memo.owned;
    var p = SSD.callGQL(
      "query{findScenes(scene_filter:{stash_id_endpoint:{modifier:NOT_NULL}},filter:{per_page:-1}){scenes{code stash_ids{endpoint stash_id}}}}"
    ).then(function (data) {
      var keys = {};
      var scenes = (((data || {}).findScenes || {}).scenes) || [];
      scenes.forEach(function (s) {
        (s.stash_ids || []).forEach(function (sid) {
          if (sid.endpoint && sid.stash_id) {
            keys[String(sid.endpoint).toLowerCase() + ":" + String(sid.stash_id).toLowerCase()] = true;
          }
        });
        if (s.code) keys["code:" + String(s.code).trim().toLowerCase()] = true;
      });
      return keys;
    });
    _memo.owned = p;
    p.catch(function () { if (_memo.owned === p) _memo.owned = null; });
    return p;
  }

  // 收藏(❤)工作室（§4.6）→ [{localId, name, image, stashId}]（仅当前源有关联的）
  // 2026-12-12：memo 必须按 endpoint 分桶。以前只存一份，切源后复用旧源那份，
  // 收藏 id 全对不上 → 分组名回退成场景里的子站点名（TPDB 实测：ManyVids 显示
  // 成 "Manyvids: lalunalewd"），localId/image 也一起丢。
  function loadFavoriteStudios(endpoint) {
    var memoKey = String(endpoint || "").toLowerCase();
    _memo.studios = _memo.studios || {};
    if (_memo.studios[memoKey]) return _memo.studios[memoKey];
    var p = SSD.callGQL(
      "query{findStudios(studio_filter:{favorite:true},filter:{per_page:-1}){studios{id name image_path stash_ids{endpoint stash_id}}}}"
    ).then(function (data) {
      var out = [];
      var studs = (((data || {}).findStudios || {}).studios) || [];
      studs.forEach(function (st) {
        var ids = st.stash_ids || [];
        for (var i = 0; i < ids.length; i++) {
          if (ids[i].endpoint === endpoint && ids[i].stash_id) {
            out.push({
              localId: String(st.id), stashId: String(ids[i].stash_id),
              name: st.name || "", image: st.image_path || null,
            });
            break;
          }
        }
      });
      return out;
    });
    _memo.studios[memoKey] = p;
    p.catch(function () { if (_memo.studios[memoKey] === p) delete _memo.studios[memoKey]; });
    return p;
  }

  // ── 2.1/2.4/2.5 stash-box 查询（经 SSD 限流器，3 并发 300ms 间隔）────────
  // box 场景条目：{endpoint, boxName, scene, images}（buildSceneCard 同构）
  function shapeBoxItem(box, rawScene) {
    return {
      endpoint: box.endpoint,
      boxName: box.name,
      // 主 JS openModal/handleSaveScene/handleSearchResources 需要 box
      // （api_key 供演员年龄查询等按需请求），_dp 标记让
      // handleSaveScene 走"发现页条目"分支（不回退到当前演员页上下文）。
      box: { name: box.name, endpoint: box.endpoint, api_key: box.apiKey || "" },
      _dp: true,
      scene: rawScene,
      images: rawScene && rawScene.images ? rawScene.images : [],
    };
  }

  // 源站页数上限导致的「这一屏被截断」（2026-12-09）：只做提示，不动数据。
  // 键是数据集名（latest / studios…）：页头按当前视图依赖的数据集判断，
  // 切到没被截的那份就自动不显示。每次重新取该数据集时先清，避免旧标记残留。
  var _dpTrunc = Object.create(null);
  function noteTruncated(k, qs) {
    if (!qs || !qs.truncated) return;
    _dpTrunc[k] = Date.now();
  }

  // 一批演员（≤PERFORMER_BATCH）的新场景：date GREATER_THAN + performers INCLUDES，懒分页。
  // null = 该批失败（调用方不得把部分结果当全量缓存）；[] = 确实没有。
  function fetchScenesBatch(box, performerStashIds, sinceIsoDate, prio) {
    var out = [];
    var page = 1;
    function one() {
      return SSD.boxRateLimiter.submit(function () {
        var input = {
          performers: { value: performerStashIds, modifier: "INCLUDES" },
          sort: "DATE", direction: "DESC",
          page: page, per_page: BOX_PAGE_SIZE,
        };
        // 0 = 不限：不带日期过滤（GraphQL 的 date.value 不允许 null）
        if (sinceIsoDate) input.date = { value: sinceIsoDate, modifier: "GREATER_THAN" };
        // TPDB 的 queryScenes 恒返回空 → 内部自动切 REST：整批演员写成
        // performers[整数] 多个键（值被忽略、只认键）一次取回，再本地筛日期
        return SSD.callBoxSceneList(box, input, BOX_TIMEOUT_HEAVY);
      }, prio);
    }
    function next(qs) {
      if (!qs || !qs.scenes) return null; // 无应答 ≠ 空结果（binge 教训）
      // 源端页数上限（TPDB 6 页）→ 页头提示，见 noteTruncated
      noteTruncated("latest", qs);
      qs.scenes.forEach(function (s) { out.push(s); });
      // count 制终止（防源把 per_page 偷降到 100 时截断）
      if (qs.count != null && out.length >= qs.count) return out;
      if (qs.scenes.length === 0 || qs.hasMore === false) return out;
      // 硬上限：防源偷降 per_page 时无限翻页（用户 2026-10-26）
      if (page >= BOX_MAX_PAGES) return out;
      page++;
      return one().then(next);
    }
    return one().then(next);
  }

  // 全量演员新场景：PERFORMER_BATCH/批 × 3 宽并发（大库降到 2）；任一批失败 → 整体 null（不缓存部分）。
  // 会话内 in-flight 去重（binge 模式）。
  var _newScenesFlight = null;

  // 批级暂存（2026-12-02）：批次中间失败时，已成功的批留在内存，重试只补失败批。
  // 整体仍是 all-or-nothing（有失败 → 返回 null，不渲染部分结果、不写 IndexedDB），
  // 这份只是「重试时的起跑线」：10 分钟过期、页面重载即清空。
  var _batchStore = Object.create(null);   // batchKey → { at, scenes }
  var BATCH_STORE_TTL_MS = 10 * 60 * 1000;
  var BATCH_STORE_MAX = 60;                // 9 批 × 几个源/窗口，兜住内存

  function batchStoreKey(host, since, batch) {
    // 含具体 ID 而不是只记个数：忽略 A、取消忽略 B 后数量不变，旧结果不能顶新请求
    return host + "|" + since + "|" + batch.slice().sort().join(",");
  }
  function batchStoreGet(host, since, batch) {
    var k = batchStoreKey(host, since, batch), hit = _batchStore[k];
    if (!hit) return null;
    if (Date.now() - hit.at > BATCH_STORE_TTL_MS) { delete _batchStore[k]; return null; }
    return hit;
  }
  function batchStorePut(host, since, batch, scenes) {
    _batchStore[batchStoreKey(host, since, batch)] = { at: Date.now(), scenes: scenes };
    var keys = Object.keys(_batchStore);
    if (keys.length > BATCH_STORE_MAX) {
      keys.sort(function (a, b) { return _batchStore[a].at - _batchStore[b].at; });
      keys.slice(0, keys.length - BATCH_STORE_MAX).forEach(function (k) { delete _batchStore[k]; });
    }
  }
  // 点刷新要的是新数据：这批暂存是从旧场景派生的，整源作废（重试不清）
  function batchStoreClear(host) {
    Object.keys(_batchStore).forEach(function (k) {
      if (!host || k.indexOf(host + "|") === 0) delete _batchStore[k];
    });
  }

  function fetchNewScenesForPerformers(box, performerStashIds, sinceIsoDate, onProgress, prio) {
    if (!performerStashIds.length) return Promise.resolve([]);
    // 键要含「具体是哪些演员」，不能只数个数：忽略 A、取消忽略 B 之后数量不变，
    // 会命中上一次还在飞的请求，拿回旧结果（缺 B、多 A 的片）。
    var key = box.host + "|" + sinceIsoDate + "|" + performerStashIds.join(",");
    if (_newScenesFlight && _newScenesFlight.key === key) return _newScenesFlight.value;
    var p = (function () {
      var batches = [];
      // 单批演员数按源取：TPDB 走 REST 多键 OR，一批能塞 400 个 id（URL ~8KB，
      // 实测 900 也能 200，卡的是 24KB 上限）；GQL 源用 PERFORMER_BATCH（200）。
      var batchSize = (SSD.isTPDBBox && SSD.isTPDBBox(box))
        ? (SSD.TPDB_PERF_BATCH || PERFORMER_BATCH)
        : PERFORMER_BATCH;
      for (var i = 0; i < performerStashIds.length; i += batchSize) {
        batches.push(performerStashIds.slice(i, i + batchSize));
      }
      var merged = [];
      var idx = 0;
      var done = 0;
      var total = batches.length;
      // 进度从「已暂存的批数」起跳：重试时看到 7/9 而不是 0/9
      batches.forEach(function (b) { if (batchStoreGet(box.host, sinceIsoDate, b)) done++; });
      if (done && onProgress) onProgress(done, total);
      // 一批：命中暂存直接用，否则取回来整批写入（失败不写，留给下一次重试）
      function runBatch(b) {
        var hit = batchStoreGet(box.host, sinceIsoDate, b);
        if (hit) return Promise.resolve({ cached: true, scenes: hit.scenes });
        return fetchScenesBatch(box, b, sinceIsoDate, prio).then(function (scenes) {
          if (scenes != null) batchStorePut(box.host, sinceIsoDate, b, scenes);
          return { cached: false, scenes: scenes };
        });
      }
      function runWave() {
        if (idx >= batches.length) return merged;
        var wave = [];
        for (var w = 0; w < batchConcurrency(batches.length) && idx < batches.length; w++) wave.push(batches[idx++]);
        return Promise.all(wave.map(runBatch)).then(function (results) {
          var fresh = 0, okB = done;
          for (var r = 0; r < results.length; r++) {
            // 部分失败 → 整体 null。已成功的批留在暂存里，重试只补失败的那几批
            // （batchStorePut 只写成功的批；见 batchStoreGet/Put）。这里把「已就位几批」
            // 记下来，失败文案里能说清重试要补的只是剩下那几批（2026-12-09）
            if (results[r].scenes == null) {
              _batchStat = { ok: okB, total: total, at: Date.now() };
              return null;
            }
            merged = merged.concat(results[r].scenes);
            if (!results[r].cached) fresh++;
            okB++;
          }
          done = Math.min(total, done + fresh);
          // 4a：批量进度（用户 2026-10-26），仅用于加载态文案，不影响数据
          if (onProgress) onProgress(done, total);
          return runWave();
        });
      }
      return runWave().then(function (all) {
        if (all == null) return null;
        // 按 id 去重（一个场景含两名库内演员会出现在两批里）
        var seen = {}, dedup = [];
        all.forEach(function (s) {
          if (!s || seen[s.id]) return;
          seen[s.id] = true; dedup.push(s);
        });
        return dedup;
      });
    })();
    _newScenesFlight = { key: key, value: p };
    p["finally"](function () { if (_newScenesFlight && _newScenesFlight.value === p) _newScenesFlight = null; });
    return p;
  }

  // §5 热门榜：TRENDING 全站原样（不过滤库内演员、无日期窗），取头部 100 条
  function fetchTrendingScenes(box, prio) {
    return SSD.boxRateLimiter.submit(function () {
      return SSD.callBoxSceneList(box, {
        sort: "TRENDING", direction: "DESC", page: 1, per_page: TRENDING_PER_PAGE,
      }, BOX_TIMEOUT);
    }, prio).then(function (qs) {
      return (qs && qs.scenes) || null; // null = 失败
    });
  }

  // §5 累计热度榜（K3）：POPULARITY 排序，前 100 条。sinceIsoDate 有值时只看
  // 那天（含）之后发行的场景 —— source 的 date 条件是严格大于，所以传前一天
  // （与演员/工作室 tab 同一套 drDayBefore，别各写一份）
  function fetchPopularScenes(box, sinceIsoDate, prio) {
    return SSD.boxRateLimiter.submit(function () {
      var input = { sort: "POPULARITY", direction: "DESC", page: 1, per_page: POPULAR_PER_PAGE };
      if (sinceIsoDate && SSD.range) input.date = { value: SSD.range.dayBefore(sinceIsoDate), modifier: "GREATER_THAN" };
      return SSD.callBoxSceneList(box, input, BOX_TIMEOUT);
    }, prio).then(function (qs) {
      return (qs && qs.scenes) || null; // null = 失败
    });
  }

  // §4.6 工作室新发布：studios INCLUDES + date 窗，懒分页
  // 一批工作室（≤PERFORMER_BATCH）的新场景：studios INCLUDES + date 窗，懒分页。
  // studios 是过滤条件，每页请求都会重发整份列表，所以必须分批（2026-12-11）。
  function fetchStudioScenesBatch(box, studioStashIds, sinceIsoDate, prio) {
    var out = [];
    var page = 1;
    function one() {
      return SSD.boxRateLimiter.submit(function () {
        return SSD.callBoxSceneList(box, {
          date: { value: sinceIsoDate, modifier: "GREATER_THAN" },
          studios: { value: studioStashIds, modifier: "INCLUDES" },
          sort: "DATE", direction: "DESC",
          page: page, per_page: STUDIO_PAGE_SIZE,
        }, BOX_TIMEOUT_HEAVY);
      }, prio);
    }
    function next(qs) {
      if (!qs || !qs.scenes) return null;
      noteTruncated("studios", qs);
      qs.scenes.forEach(function (s) { out.push(s); });
      if (qs.count != null && out.length >= qs.count) return out;
      if (qs.scenes.length === 0 || qs.hasMore === false) return out;
      // 与 fetchScenesBatch 同一个硬上限：源忽略 page 参数（每页都回同样的
      // 满页）时，光靠 count 终止会一直翻下去 —— 界面就是无限转圈
      if (page >= BOX_MAX_PAGES) return out;
      page++;
      return one().then(next);
    }
    return one().then(next);
  }

  // 全部收藏工作室：按 PERFORMER_BATCH 切批 + 并发取回（与演员侧同一套波次）。
  // 任一批失败 → 整体 null（不缓存部分）；合并后按场景 id 去重（一个场景可含两个
  // 收藏工作室）。页头截断提示由批内的 noteTruncated 触发，不重算总 count。
  function fetchStudioScenes(box, studioStashIds, sinceIsoDate, prio) {
    if (!studioStashIds.length) return Promise.resolve([]);
    var batches = [];
    for (var i = 0; i < studioStashIds.length; i += PERFORMER_BATCH) {
      batches.push(studioStashIds.slice(i, i + PERFORMER_BATCH));
    }
    var merged = [];
    var idx = 0;
    function runWave() {
      if (idx >= batches.length) return merged;
      var wave = [];
      for (var w = 0; w < batchConcurrency(batches.length) && idx < batches.length; w++) wave.push(batches[idx++]);
      return Promise.all(wave.map(function (b) {
        return fetchStudioScenesBatch(box, b, sinceIsoDate, prio);
      })).then(function (results) {
        for (var r = 0; r < results.length; r++) {
          if (results[r] == null) return null;
          merged = merged.concat(results[r]);
        }
        return runWave();
      });
    }
    return runWave().then(function (all) {
      if (all == null) return null;
      var seen = {}, dedup = [];
      all.forEach(function (s) {
        if (!s || seen[s.id]) return;
        seen[s.id] = true; dedup.push(s);
      });
      return dedup;
    });
  }

  // §3.5 发现演员·热门演员榜（复用 binge getTrendingStashDBPerformers）：
  // 宽页不带 gender（实测 1.5s vs 6-19s）→ 本地过滤 → 不足 12 才按性别逐查（20s）
  function fetchTrendingPerformers(box, perPage, genders, prio) {
    perPage = perPage || 24;
    var allowed = {};
    (genders && genders.length ? genders : GENDERS_DEFAULT).forEach(function (g) { allowed[g] = true; });
    function shape(rows) {
      return rows.map(function (r) {
        return {
          stashId: r.id, name: r.name, gender: r.gender || null,
          birthDate: r.birth_date || null, sceneCount: r.scene_count || 0,
          image: (r.images && r.images[0] && r.images[0].url) || null,
        };
      });
    }
    function interleave(buckets) {
      var seen = {}, merged = [], maxLen = 0;
      buckets.forEach(function (b) { maxLen = Math.max(maxLen, b.length); });
      for (var i = 0; i < maxLen && merged.length < perPage; i++) {
        for (var j = 0; j < buckets.length && merged.length < perPage; j++) {
          var row = buckets[j][i];
          if (!row || seen[row.id]) continue;
          seen[row.id] = true; merged.push(row);
        }
      }
      return shape(merged);
    }
    // TPDB 没有热度排序（queryPerformers 的 gender/images 也全空），
    // 不做伪热门榜单 —— 返回空让 UI 走空状态，而不是报 API error。
    if (SSD.isTPDBBox(box)) {
      return Promise.resolve({ performers: [], degraded: true });
    }
    return SSD.boxRateLimiter.submit(function () {
      return SSD.callBoxPerformerList(box,
        { sort: "LAST_SCENE", direction: "DESC", page: 1, per_page: Math.max(perPage * 3, 90) },
        BOX_TIMEOUT);
    }, prio).then(function (data) {
      var rows = ((data || {}).performers) || [];
      var kept = rows.filter(function (r) { return r.gender && allowed[r.gender]; });
      if (kept.length >= Math.min(perPage, 12)) {
        // 按 gender 分桶轮转交错（binge：避免排头全是多数性别）
        var buckets = [];
        Object.keys(allowed).forEach(function (g) { buckets.push(kept.filter(function (r) { return r.gender === g; })); });
        return { performers: interleave(buckets), degraded: false };
      }
      // 降级：按性别逐查（20s 超时兜底）
      return Promise.all(Object.keys(allowed).map(function (g) {
        return SSD.boxRateLimiter.submit(function () {
          return SSD.callBoxPerformerList(box,
            { gender: g, sort: "LAST_SCENE", direction: "DESC", page: 1, per_page: perPage },
            20000);
        }, prio).then(function (d) {
          return ((d || {}).performers) || [];
        }).catch(function () { return []; });
      })).then(function (perGender) { return { performers: interleave(perGender), degraded: true }; });
    });
  }

  // ── 2.3 SWR 缓存（localStorage，按源 host + 窗口参数分键）────────────────
  // 键版本与 payload 版本是两件事，别混用（2026-11-28 踩过）：
  // 键版本决定「这份缓存还算不算数」，payload 版本决定「存进去的结构怎么还原」。
  // sweepOrphanCaches 一度拿 CACHE_FMT(3) 去比对键尾 .vN，升到 .v4 后每次启动都
  // 把刚落盘的 v4 当孤儿删掉 —— 表现是刷新一次全量重拉、缓存永远写不进。
  var CACHE_KEY_VER = 8;
  // .v8（2026-12-10）：TPDB 场景性别改读 parent.extras.gender（旧缓存里这类演员 gender 为空，
  // 会让共演把男演员放进女性偏好里、场景弹窗不着色）—— 不升版要等 12h TTL 才自愈
  // .v7（2026-12-02）：批量场景查询不再带演员头像，perfIndex.i 只剩 TPDB / 旧缓存
  // 才有 —— 不升版会读到「先有图后没图」的过渡数据（同一份缓存里一半条目带头像）。
  // .v6（2026-11-28）：perfIndex 增 gender、场景增 production_date、条目记 genderFilter
  // —— 缺 gender 的旧缓存会让性别偏好把整屏当「未知」剪空（见 cacheGenderCovers）
  // .v5（2026-11-28）：perfIndex 增 gender（演员按 stashId 去重只存一次，见 slimSceneForCache）
  // —— v4 的索引只有名字和首图，还原出来的演员没有性别，性别偏好会把整屏场景当「未知」剪掉
  // .v4（2026-11-28）：场景增 gender（在 performers 上）/ director / production_date
  // （弹窗不再单独打 findScene，全靠列表字段；旧缓存缺这些值）
  // .v3（2026-10-29）：工作室查询场景的 studio 归位到被查工作室，旧缓存里是子站点 id
  // .v2（2026-10-25）：场景数据 performers 增 images 字段，旧缓存无共同出演头像
  // 退役家族清扫（2026-12-11，§5 迁移）：`newScenes` 这一族已经没人写了 ——
  // 最新页改读服务端镜像后，前端不再缓存「按关注演员查到的场景」。它们不在
  // sweepOrphanCaches 的判据里（那套只删「旧版本号」），不主动删就一直占配额；
  // 升 CACHE_KEY_VER 能删掉，但会连带清掉 coAvatar（头像要整份重拉）。
  // 所以只点名这一族，键名照旧是 <host>:newScenes.v<N>。
  var RETIRED_FAMILIES = { newScenes: 1 };
  function sweepRetiredCaches() {
    var n = 0;
    try {
      var stale = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(LS_PREFIX) !== 0) continue;
        var m = CACHE_KEY_TAIL_RE.exec(k.slice(LS_PREFIX.length));
        if (!m || !RETIRED_FAMILIES[m[2]]) continue;
        stale.push(k);
      }
      stale.forEach(function (k) { try { localStorage.removeItem(k); n++; } catch (_) {} });
    } catch (_) {}
    idbAll().then(function (recs) {
      var d = 0;
      (recs || []).forEach(function (r) {
        if (!r || !r.key || r.key.indexOf(LS_PREFIX) !== 0) return;
        var m = CACHE_KEY_TAIL_RE.exec(r.key.slice(LS_PREFIX.length));
        if (!m || !RETIRED_FAMILIES[m[2]]) return;
        idbDelete(r.key); d++;
      });
      if (d) console.info("[SSD] swept " + d + " retired cache entr" + (d === 1 ? "y" : "ies") + " (newScenes)");
    }).catch(function () {});
    if (n) console.info("[SSD] swept " + n + " retired localStorage cache key(s) (newScenes)");
    return n;
  }

  function cacheKey(host, family) { return LS_PREFIX + host + ":" + family + ".v" + CACHE_KEY_VER; }

  // 升版后旧 key 不会再被读，但会一直占着 localStorage（实测 12 个 .v3，几百 KB）。
  // 配额被它们吃满时，用户的设置就存不进去（§F7 那个「本地存储已满」提示）。
  // 判据直接复用 sweepOrphanCaches（只认 <host>:<family>.vN 五个家族 —— 场景四族
  // 加 coAvatar，且只保留当前键版本）—— 早先这里用 /\.v[123]$/ 图省事，会把
  // owned.v1 / linked.v1 / follow.v1 / unread.v1 / poll.v1 这些是用户数据与页面
  // 状态（后两条还要同步读），不在这套版本清扫的范围内（2026-12-02 起 owned /
  // linked / trendingPerf / coAvatar 都在 IDB，但键名不变，清扫逻辑照旧只认家族名）。
  function purgeOldCacheVersions() {
    var r = sweepOrphanCaches();
    if (r.removed) console.info("[SSD] cache: dropped " + r.removed + " pre-v" + CACHE_KEY_VER + " key(s)");
    sweepRetiredCaches();   // newScenes 这一族已无人写（最新页改读镜像），单独清
  }

  // 小对象缓存搬到 IDB 之后的一次性清扫：还留在 localStorage 里的
  // owned.v1 / linked.v1 / trendingPerf.* / coAvatar.vN 全部搬进 IDB 再删旧键。
  // 只在启动跑一次；搬不进的（坏 JSON）原样留着，由各自的读取路径兜底。
  function migrateSmallCaches() {
    var list = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(LS_PREFIX) !== 0) continue;
        var m = /^(.+):(owned\.v1|linked\.v1|trendingPerf\..+|coAvatar\.v\d+)$/
          .exec(k.slice(LS_PREFIX.length));
        if (!m) continue;
        var raw = localStorage.getItem(k);
        if (!raw) continue;
        var obj = null;
        try { obj = JSON.parse(raw); } catch (_) { continue; }
        if (!obj || typeof obj !== "object") continue;
        list.push({ key: k, host: m[1], family: m[2].split(".")[0], obj: obj });
      }
    } catch (_) { return; }
    if (!list.length) return;
    Promise.all(list.map(function (it) {
      return idbJsonPut(it.key, it.host, it.family, it.obj);
    })).then(function (rs) {
      var n = rs.filter(Boolean).length;
      if (n) console.info("[SSD] cache: migrated " + n + " small localStorage entr" + (n === 1 ? "y" : "ies") + " into IndexedDB");
    }).catch(function () {});
  }

  // 读时 shape 校验（§14.1 学 binge）：坏数据当缓存未命中，比抛异常炸整页好。
  // 逐条筛掉形状不对的场景（id 必须是能当键用的字符串），整份都坏才当 miss ——
  // 一条坏条目不该赔掉整份 1844 条的缓存。id 缺失尤其危险：后面 readIs /
  // filterPipeline 按 "endpoint:sceneId" 拼键，undefined 会拼成永久"已读"。
  function saneCacheEntry(e) {
    if (!e || typeof e !== "object" || !Array.isArray(e.scenes)) return null;
    var bad = 0, list = [];
    for (var i = 0; i < e.scenes.length; i++) {
      var sc = e.scenes[i];
      if (!sc || typeof sc !== "object") { bad++; continue; }
      var id = typeof sc.id === "number" ? String(sc.id) : sc.id;
      if (typeof id !== "string" || !id) { bad++; continue; }
      sc.id = id;
      list.push(sc);
    }
    if (bad) console.warn("[SSD] cache: dropped " + bad + " malformed scene entr" + (bad === 1 ? "y" : "ies"));
    if (e.scenes.length && !list.length) return null;
    e.scenes = list;
    return e;
  }

  // 性别偏好只在「按演员查」的 newScenes 上改变查询输入（不符的演员直接不查），
  // 于是那份缓存天生只覆盖「当时勾的那几档」。放宽偏好时旧缓存里根本没有新档的片，
  // 剪枝管线也变不出来 —— 必须当未命中重拉；收紧则旧缓存是超集，命中后照常再剪。
  function cacheGenderCovers(entry, wantGenders) {
    if (!wantGenders || !wantGenders.length) return true;
    var had = entry && entry.genderFilter;
    if (!Array.isArray(had)) return true;   // 没记来源偏好的老条目：当可用（顶层会再剪一遍）
    for (var i = 0; i < wantGenders.length; i++) {
      if (had.indexOf(wantGenders[i]) < 0) return false;
    }
    return true;
  }

  function cacheRead(host, family, wantSince, wantGenders) {
    var key = cacheKey(host, family), raw;
    try { raw = localStorage.getItem(key); } catch (_) { return null; }
    if (!raw) return null;
    try {
      var e = saneCacheEntry(JSON.parse(raw));
      if (!e) { purgeBadKey(key, raw, "cache shape"); return null; }
      if (wantSince && e.sinceIsoDate !== wantSince) return null;
      var age = Date.now() - (e.fetchedAt || 0);
      if (age < 0 || age > CACHE_TTL_MS) return null;
      if (!cacheGenderCovers(e, wantGenders)) return null;
      var h = hydrateCacheEntry(e);
      if (!h) { purgeBadKey(key, raw, "cache fmt"); return null; }
      return h;
    } catch (err) {
      purgeBadKey(key, raw, "cache json");
      return null;
    }
  }

  // SWR 陈旧读：忽略 since/TTL，只卡 7d 上限——给"先进缓存立刻可看"路径
  function cacheReadStale(host, family, wantGenders) {
    var key = cacheKey(host, family), raw;
    try { raw = localStorage.getItem(key); } catch (_) { return null; }
    if (!raw) return null;
    try {
      var e = saneCacheEntry(JSON.parse(raw));
      if (!e) { purgeBadKey(key, raw, "cache shape"); return null; }
      var age = Date.now() - (e.fetchedAt || 0);
      if (age < 0 || age > CACHE_STALE_MAX_MS) return null;
      if (!cacheGenderCovers(e, wantGenders)) return null;
      var h = hydrateCacheEntry(e);
      if (!h) { purgeBadKey(key, raw, "cache fmt"); return null; }
      return h;
    } catch (err) {
      purgeBadKey(key, raw, "cache json");
      return null;
    }
  }

  // 缓存投影：写入前裁掉卡片/统计用不到的字段。
  // 线上实测（2026-10-27，javstash/30d，1844 条）：原始场景单条 12.5KB，其中
  // performers 占 11.2KB（13 人/条，每人带全量 images）。当时 1500 条的上限 ≈ 7.6MB 远超
  // localStorage 配额 → setItem 抛 QuotaExceededError → 缓存永远写不进 →
  // 每次刷新都全量重拉。
  // 对策：演员信息拆成去重索引（perfIndex，按 stashId 只存一次 name + 首图），
  // 场景里只留 id 列表；读取时 hydrate 还原成原结构，上层无感。
  // 实测单条降到约 1.2KB，1844 条 ≈ 2.2MB，可稳定写入。
  // 3 张：卡片封面 + TPDB 的竖版/外站兜底（它的首图常是外链、更容易 403）。
  // 第 4 张起没有任何读取点 —— 弹窗 detail 一到就整份换掉，存了也是白存。
  var CACHE_IMAGES_PER_SCENE = 3;
  // 单份缓存 payload 的字符预算（IDB 路径）。口径是「单源 8000 条」（2026-12-10）：
  // 实测单条 newScenes：javstash 1,364 / TPDB 1,414 / stashdb 866 字符；trending 最肥的
  // TPDB 1,653。按最肥的 1,653 × 8000 ≈ 13.2M 定 14M —— 任何家族装 8000 条都不撞预算。
  // 早先 8M 只有 stashdb 装得下 8000，TPDB 会先撞预算、约削到 6,700 条
  // （`totalSeen` 记裁剪前条数，所以这种裁剪在 UI 上看得见）。
  // gzip 后单源 3–6MB，三源合计仍在 32MB 总容量线下（IDB_CAP_BYTES）。
  var CACHE_BUDGET_CHARS = 14000000;
  var CACHE_BUDGET_CHARS_LS = 3200000; // localStorage 回退路径：配额 5.24M 字符，留余量
  // 参与容量淘汰的家族；owned / linked / coAvatar / trendingPerf 不在其列（用户数据 + 小缓存）
  var CACHE_FAMILIES = ["newScenes", "trending", "popular", "studios"];
  // 不升 fmt：老条目的 tags 是 [{name}]、新条目是 tagDict 下标，读取端靠
  // 「有没有 tagDict」区分，两代 payload 在同一 fmt 下共存（老条目 12h 内被覆盖）。
  var CACHE_FMT = 3;                // 3 = 演员走 perfIndex 去重、标签走 tagDict 下标

  // 读取时把 perfIndex / tagDict 还原成上层熟悉的结构，与旧格式一致。
  // fmt 不认识时返回 null（上层当 miss 重拉）：这时 scenes[].performers 还是
  // stashId 字符串数组、tags 还是数字下标，硬交给上层会读成「未命名演员 +
  // 无标签」，比一次重拉糟得多。
  function hydrateCacheEntry(e) {
    if (!e) return null;
    if (e.fmt !== CACHE_FMT) {
      console.warn("[SSD] cache: fmt " + e.fmt + " != " + CACHE_FMT + ", treating as miss");
      return null;
    }
    var idx = e.perfIndex || {};
    (e.scenes || []).forEach(function (sc) {
      if (!sc || !sc.performers) return;
      sc.performers = sc.performers.map(function (pid) {
        var p = idx[String(pid)] || {};
        var o = { performer: { id: pid, name: p.n || "" } };
        if (p.g) o.performer.gender = p.g;
        if (p.i) o.performer.images = [{ url: p.i }];
        return o;
      });
    });
    // 链接：新条目把站点名压成 sn，还原回 {url, site:{name}}；老条目没有 sn → 原样，
    // 弹窗那边退回域名显示。
    (e.scenes || []).forEach(function (sc) {
      if (!sc || !Array.isArray(sc.urls)) return;
      sc.urls = sc.urls.map(function (u) {
        if (!u || typeof u !== "object" || !u.sn) return u;
        return { url: u.url, site: { name: u.sn } };
      });
    });
    // 标签：新条目存的是词典下标，老条目本来就是 [{name}]（没有 tagDict → 原样返回）
    var dict = Array.isArray(e.tagDict) ? e.tagDict : null;
    if (dict) {
      (e.scenes || []).forEach(function (sc) {
        if (!sc || !Array.isArray(sc.tags)) return;
        sc.tags = sc.tags.map(function (i) {
          return { name: typeof dict[i] === "string" ? dict[i] : "" };
        }).filter(function (t) { return t.name; });
      });
      delete e.tagDict;   // 词典只服务于还原，别让上层看到
    }
    return e;
  }

  // tags 存词典下标：24 个 tag 的 [{name:"…"}] 要 528 字符，其中名字只占 239，
  // 剩下 289 全是每个元素 12 字符的 JSON 壳。改成「全源去重词典 + 下标」后
  // 同一条降到 97 字符，hydrate 时还原，上层（卡片/搜索/加库规划）无感。
  function slimSceneForCache(sc, perfIndex, tagDict, tagIdx) {
    if (!sc || typeof sc !== "object") return sc;
    var perf = [], tags = [], imgs = [];
    (sc.performers || []).forEach(function (p) {
      var pf = (p && p.performer) || null;
      if (!pf || !pf.id) return;
      var id = String(pf.id);
      if (!perfIndex[id]) {
        perfIndex[id] = { n: pf.name || "" };
        if (pf.gender) perfIndex[id].g = pf.gender;
        if (pf.images && pf.images[0] && pf.images[0].url) perfIndex[id].i = pf.images[0].url;
      }
      perf.push(id);
    });
    (sc.tags || []).forEach(function (t) {
      var nm = t && t.name;
      if (!nm) return;
      var ti = tagIdx[nm];
      if (ti === undefined) { ti = tagDict.length; tagDict.push(nm); tagIdx[nm] = ti; }
      tags.push(ti);
    });
    (sc.images || []).slice(0, CACHE_IMAGES_PER_SCENE).forEach(function (im) {
      if (im && typeof im.url === "string" && im.url) imgs.push({ url: im.url });
    });
    return {
      id: sc.id, title: sc.title, code: sc.code,
      release_date: sc.release_date, production_date: sc.production_date,
      duration: sc.duration, director: sc.director,
      // 2026-12-11：details 存完整（取消 400 字截断）。弹窗没有二次取数，
      // 截断后缓存命中的简介永远是半截；体积代价已被分块镜像 + gzip 吃掉。
      details: sc.details ? String(sc.details) : sc.details,
      studio: sc.studio ? { id: sc.studio.id, name: sc.studio.name } : sc.studio,
      performers: perf, tags: tags, images: imgs,
      // 站点名一并留着：弹窗的链接标签优先用它（「DMM」），丢了就只能退回域名，
      // 于是同一个弹窗「网络命中显示品牌、缓存命中显示网址」。老条目没有 sn，
      // 读取端容忍缺省（退回域名），不必升 fmt。
      urls: (sc.urls || []).map(function (u) {
        var o = { url: u && u.url };
        var sn = u && u.site && u.site.name;
        if (sn) o.sn = String(sn);
        return o;
      }),
    };
  }

  // ── 2.3b 缓存落盘：IndexedDB + gzip（2026-12-01）───────────────────────
  // localStorage 给一个源只剩 5MB 量级配额，1844 条就要 3MB（实测），换个源或
  // 多存一档就写不进；而且 setItem 是同步的，每次写都在主线程上做一遍 3MB 的
  // 字符串序列化 + 拷贝。改成 IndexedDB：容量按磁盘算（本层给 32MB 上限 + 最旧
  // 淘汰），写入异步不卡渲染；有 CompressionStream 就先 gzip（3MB JSON 压到
  // 约 0.3MB），没有就存原文。旧 localStorage 键首次启动整批迁移、迁完删除。
  // 读写接口对外仍是 Promise；DOM 里没有任何一处直接碰 localStorage 缓存键。
  var IDB_NAME = "ssdDiscoverCache", IDB_STORE = "cache", IDB_VER = 1;
  var IDB_CAP_BYTES = 32 * 1024 * 1024;
  var _idbP = null;

  function idbOpen() {
    if (_idbP) return _idbP;
    _idbP = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined" || !indexedDB) { resolve(null); return; }
      var req;
      try { req = indexedDB.open(IDB_NAME, IDB_VER); } catch (_) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          var os = db.createObjectStore(IDB_STORE, { keyPath: "key" });
          os.createIndex("host", "host", { unique: false });
          os.createIndex("at", "at", { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      // 隐私模式 / 配额策略禁用 IDB：当不可用，调用方回退 localStorage
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return _idbP;
  }

  function idbTx(mode, fn) {
    return idbOpen().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, mode), req;
        try { req = fn(tx.objectStore(IDB_STORE), tx); } catch (e) { reject(e); return; }
        tx.onerror = function () { reject(tx.error || new Error("idb tx error")); };
        tx.onabort = function () { reject(tx.error || new Error("idb tx abort")); };
        // 用 {value} 包一层：db 为 null 时 resolve(null)，才能跟「真的写成功了、
        // 但 request 没有 result」区分开 —— 早先直接把 req.result 当成功信号，
        // IDB 被禁用时 idbPut 也报 true，写入被静默丢掉（实测过）。
        tx.oncomplete = function () { resolve({ value: req ? req.result : null }); };
      });
    });
  }

  function idbGet(key) {
    return idbTx("readonly", function (os) { return os.get(key); })
      .then(function (r) { return r ? (r.value || null) : null; })
      .catch(function () { return null; });
  }
  function idbPut(rec) {
    return idbTx("readwrite", function (os) { return os.put(rec); })
      .then(function (r) { return !!r; }).catch(function () { return false; });
  }
  function idbDelete(key) {
    return idbTx("readwrite", function (os) { return os.delete(key); }).catch(function () { return null; });
  }
  function idbAll() {
    return idbTx("readonly", function (os) { return os.getAll(); })
      .then(function (r) { return (r && Array.isArray(r.value)) ? r.value : []; })
      .catch(function () { return []; });
  }

  // ── 通用「小对象缓存」读写（2026-12-02）──────────────────────────────────
  // 场景/热门/工作室那几族走 buildCachePayload 的投影结构；共演头像、入库键集合、
  // 库内演员快照、热门演员榜只是「一份带 fetchedAt 的 JSON」。它们原先散在
  // localStorage（占配额、写的时候同步序列化大对象），现在统一进同一个 IDB store：
  // 键沿用旧键名，第一次读到旧 localStorage 键就顺手搬进来并删掉，读不到就照常重取。
  // 过期判据仍是各自的 TTL；坏 JSON 当未命中并把那条记录删掉。
  function idbJsonGet(key, maxAge, host, family) {
    var legacy = function () {
      var raw;
      try { raw = localStorage.getItem(key); } catch (_) { return null; }
      if (!raw) return null;
      var e;
      try { e = JSON.parse(raw); } catch (err) { purgeBadKey(key, raw, "json"); return null; }
      return (e && e.fetchedAt && Date.now() - e.fetchedAt < maxAge) ? e : null;
    };
    return idbOpen().then(function (db) {
      if (!db) return legacy();          // IDB 被禁用：退回迁移前的行为
      return idbGet(key).then(function (rec) {
        if (rec && rec.payload) {
          var textP = rec.gz ? gzInflate(rec.payload) : Promise.resolve(String(rec.payload));
          return textP.then(function (text) {
            var e = JSON.parse(text);
            return (e && e.fetchedAt && Date.now() - e.fetchedAt < maxAge) ? e : null;
          }).catch(function () { idbDelete(key); return null; });
        }
        var e = legacy();
        if (e) idbJsonPut(key, host, family, e);
        return e;
      });
    }).catch(legacy);
  }

  function idbJsonPut(key, host, family, obj) {
    var text = JSON.stringify(obj);
    return gzDeflate(text).then(function (buf) {
      return idbPut({ key: key, host: host || "", family: family || "",
                      at: (obj && obj.fetchedAt) || Date.now(),
                      bytes: buf ? buf.byteLength : text.length, gz: !!buf,
                      payload: buf || text });
    }).then(function (ok) {
      // 搬完就把 localStorage 那份删掉，免得下次启动又搬一遍
      if (ok) { try { localStorage.removeItem(key); } catch (_) {} }
      return ok;
    }).catch(function () { return false; });
  }

  // gzip：不支持就返回 null，由调用方存原文（不是失败，只是不压）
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

  // 容量：按落盘字节算总量（所有条目合计），超 32MB 从最旧（at）删到 80% 线下。
  // 只淘汰本层自己的家族（CACHE_FAMILIES），不碰 owned.v1 / linked.v1 这些用户数据。
  // 2026-12-09 修正：注释一直这么写，但代码早先对全部记录排序直删，真 bug。
  function enforceCacheCap() {
    return idbAll().then(function (recs) {
      if (!Array.isArray(recs) || !recs.length) return;
      var total = 0;
      recs.forEach(function (r) { total += (r && r.bytes) || 0; });
      if (total <= IDB_CAP_BYTES) return;
      var own = recs.filter(function (r) { return r && CACHE_FAMILIES.indexOf(r.family) >= 0; });
      if (!own.length) return;
      own.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
      var i = 0;
      while (total > IDB_CAP_BYTES * 0.8 && i < own.length) {
        total -= (own[i].bytes || 0);
        idbDelete(own[i].key);
        i++;
      }
      console.info("[SSD] cache: evicted " + i + " oldest scene entr" + (i === 1 ? "y" : "ies") + " to stay under 32MB");
    }).catch(function () {});
  }

  // 旧 localStorage 缓存也是用户等过的数据（换个源重拉要几十秒），第一次用新版
  // 时整批搬进 IDB 再删旧键；只搬当前键版本的五个家族（场景四族 + coAvatar），别碰用户数据。
  // 只跑一次，且并发调用必须等同一次「同一个 Promise」：早先只用一个布尔护栏，
  // 第二个读进来看到已置位就直接去 idbGet，迁移还没写完 → 命中失败 → 白拉全量。
  var _cacheMigrateP = null;
  function migrateLocalCaches() {
    if (_cacheMigrateP) return _cacheMigrateP;
    _cacheMigrateP = idbOpen().then(function (db) {
      if (!db) return 0;
      var moved = [];
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k || k.indexOf(LS_PREFIX) !== 0) continue;
          var m = CACHE_KEY_TAIL_RE.exec(k.slice(LS_PREFIX.length));
          if (!m || Number(m[3]) !== CACHE_KEY_VER) continue;
          var raw = localStorage.getItem(k);
          if (!raw) continue;
          var e = null;
          try { e = JSON.parse(raw); } catch (_) { e = null; }
          moved.push({ key: k, host: m[1], family: m[2], at: (e && e.fetchedAt) || 0,
                       bytes: raw.length, gz: false, payload: raw });
        }
      } catch (_) {}
      if (!moved.length) return 0;
      return Promise.all(moved.map(function (rec) {
        return idbPut(rec).then(function (ok) {
          if (ok) { try { localStorage.removeItem(rec.key); } catch (_) {} }
        });
      })).then(function () { return moved.length; });
    }).then(function (n) {
      if (n) console.info("[SSD] cache: migrated " + n + " localStorage entr" + (n === 1 ? "y" : "ies") + " into IndexedDB");
      return n;
    }).catch(function () { return 0; });
    // 必须回传：首次调用若返回 undefined，调用方的 .then 直接 TypeError → 走
    // localStorage 回退（新版已清空）→ 当未命中 → 第一个数据集白拉一遍全量。
    return _cacheMigrateP;
  }

  // 把上层场景列表投影成可落盘 payload（演员 perfIndex 去重、标签 tagDict 下标、
  // 条数/字符预算递减）。返回 null 表示这次写不进去，调用方只管留痕。
  // budget 由调用方给：IDB 用 CACHE_BUDGET_CHARS，localStorage 回退用更小的那份。
  function buildCachePayload(host, family, sinceIsoDate, scenes, genders, budget) {
    var key = cacheKey(host, family);
    try {
      var perfIndex = {}, tagDict = [], tagIdx = Object.create(null), store = [];
      var seen = 0;
      (scenes || []).forEach(function (sc) {
        if (!sc) return;
        seen++;
        store.push(slimSceneForCache(sc, perfIndex, tagDict, tagIdx));
      });
      if (store.length > CACHE_SCENES_CAP) {
        store = store.slice().sort(function (a, b) {
          return String(b.release_date || "").localeCompare(String(a.release_date || ""));
        }).slice(0, CACHE_SCENES_CAP);
      }
      var build = function () {
        // 只保留仍在场景里出现的演员，避免索引随裁剪残留
        var used = {}, idx = {};
        store.forEach(function (sc) {
          (sc.performers || []).forEach(function (id) { used[String(id)] = 1; });
        });
        Object.keys(perfIndex).forEach(function (id) { if (used[id]) idx[id] = perfIndex[id]; });
        // tagDict 不做同样的收窄：词典本体才几十 KB，重建要 remap 每条的下标，
        // 而 build() 会被预算循环调用多次，改 store 得多存一份快照才不出错 —— 不值。
        return JSON.stringify({
          fmt: CACHE_FMT, sinceIsoDate: sinceIsoDate || null, fetchedAt: Date.now(),
          // 这份数据是按哪几档性别偏好查出来的（只有 newScenes 传；其余家族是源站
          // 原榜，不受偏好影响）。读取端用它判断「放宽偏好后还够不够用」。
          genderFilter: Array.isArray(genders) ? genders.slice().sort() : undefined,
          // 裁剪前条数：读的时候跟 scenes.length 比一下就知道被裁了多少（UI 要标）
          totalSeen: seen,
          perfIndex: idx, tagDict: tagDict, scenes: store,
        });
      };
      var room = budget || CACHE_BUDGET_CHARS;
      var payload = build();
      // 体积护栏：按「预算 ÷ 实测单条长度」一次削到目标条数（仍保留最新的那部分）。
      // 逐次退让（每次都乘 0.7 再试）会白丢一半条数 —— 3200 条要退到 1568 才够，这里不退让。
      for (var k = 0; k < 3 && payload.length > room && store.length > 1; k++) {
        var per = payload.length / store.length;
        var target = Math.max(1, Math.floor((room * 0.98) / per));
        if (target >= store.length) target = store.length - 1;
        store = store.slice(0, target);
        payload = build();
      }
      return { key: key, payload: payload, kept: store.length, seen: seen };
    } catch (e) {
      // 不再静默吞掉：写失败 = 下次必定全量重拉，必须留痕（用户 2026-10-27）
      console.warn("[SSD] discover cache build failed:", family, (e && e.name) || e);
      return null;
    }
  }

  // 回退路径：IDB 不可用（隐私模式/配额禁用）时仍写 localStorage，行为同旧版
  function cacheWriteLocal(key, host, family, payload) {
    try {
      localStorage.setItem(key, payload);
      var stale = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k2 = localStorage.key(i);
        if (k2 && k2.indexOf(LS_PREFIX + host + ":" + family + ".") === 0 && k2 !== key) stale.push(k2);
      }
      stale.forEach(function (k3) { localStorage.removeItem(k3); });
      return true;
    } catch (e) {
      console.warn("[SSD] discover cache write failed:", family, (e && e.name) || e);
      return false;
    }
  }

  // IDB 写不进时的回退：8M 的 payload 塞不进 localStorage 的 5.24M 配额，
  // 必须按 LS 自己的小预算重建一份（条数会少一些，但至少留得下）2026-12-09
  function cacheWriteFallback(host, family, sinceIsoDate, scenes, genders, seen) {
    var small = buildCachePayload(host, family, sinceIsoDate, scenes, genders, CACHE_BUDGET_CHARS_LS);
    if (!small) return false;
    var ok = cacheWriteLocal(small.key, host, family, small.payload);
    if (ok && small.kept < seen) {
      console.warn("[SSD] discover cache fell back to localStorage:", family,
        small.kept + "/" + seen, "scenes");
    }
    return ok;
  }

  // 对外写入（异步，调用点不等待）：IDB 写成功即算完成；IDB 写不进才回落
  // localStorage。落盘后立刻清掉同 host+family 的旧版本 localStorage 键。
  function cacheWrite(host, family, sinceIsoDate, scenes, genders) {
    // 共演头像是从这份场景数据派生出来的：场景换了就整份作废，下次渲染按新数据
    // 重查一次（用户 2026-12-02 定的口径）。必须**在写之前**作废 —— 写盘是异步的
    // （gzip + IDB），放后面会把刚补好的头像又删掉。
    if (family === "newScenes") coAvatarInvalidate(host);
    var built = buildCachePayload(host, family, sinceIsoDate, scenes, genders, CACHE_BUDGET_CHARS);
    if (!built) return Promise.resolve(false);
    var key = built.key, payload = built.payload;
    if (payload.length > CACHE_BUDGET_CHARS * 0.9) {
      console.warn("[SSD] discover cache near budget:", family, payload.length, "chars,", built.kept, "scenes");
    }
    return gzDeflate(payload).then(function (buf) {
      return idbPut({ key: key, host: host, family: family, at: Date.now(),
                      bytes: buf ? buf.byteLength : payload.length, gz: !!buf,
                      payload: buf || payload });
    }).then(function (ok) {
      if (!ok) {
        return cacheWriteFallback(host, family, sinceIsoDate, scenes, genders, built.seen);
      }
      // 迁移后残留的 localStorage 副本删掉，免得下次启动又搬一遍
      try { localStorage.removeItem(key); } catch (_) {}
      enforceCacheCap();
      return true;
    }).catch(function () {
      return cacheWriteFallback(host, family, sinceIsoDate, scenes, genders, built.seen);
    });
  }

  // 把 IDB 记录还原成上层熟悉的结构（TTL / since / 性别覆盖判据与旧版一致）
  function entryFromRecord(rec, opts) {
    var textP = rec.gz ? gzInflate(rec.payload) : Promise.resolve(String(rec.payload || ""));
    return textP.then(function (text) {
      var e = saneCacheEntry(JSON.parse(text));
      if (!e) { idbDelete(opts.key); return null; }
      if (opts.since && e.sinceIsoDate !== opts.since) return null;
      var age = Date.now() - (e.fetchedAt || 0);
      if (age < 0 || age > opts.maxAge) return null;
      if (!cacheGenderCovers(e, opts.genders)) return null;
      var h = hydrateCacheEntry(e);
      if (!h) { idbDelete(opts.key); return null; }
      return h;
    }).catch(function (err) {
      // 解压失败/坏 JSON：当未命中并删掉这条，别每刷新一次报一次
      console.warn("[SSD] cache read failed:", opts.key, (err && err.name) || err);
      idbDelete(opts.key);
      return null;
    });
  }

  function cacheReadAny(host, family, opts) {
    var key = cacheKey(host, family);
    var legacy = function () {
      return opts.since ? cacheRead(host, family, opts.since, opts.genders)
                        : cacheReadStale(host, family, opts.genders);
    };
    return idbOpen().then(function (db) {
      // IDB 整个不可用（隐私模式/被禁用）：退回老的 localStorage 读法
      if (!db) return legacy();
      return migrateLocalCaches().then(function () { return idbGet(key); }).then(function (rec) {
        if (!rec || !rec.payload) return null;
        return entryFromRecord(rec, { key: key, since: opts.since, genders: opts.genders, maxAge: opts.maxAge });
      });
    }).catch(legacy);
  }

  function cacheReadAsync(host, family, wantSince, wantGenders) {
    return cacheReadAny(host, family, { since: wantSince, genders: wantGenders, maxAge: CACHE_TTL_MS });
  }
  function cacheReadStaleAsync(host, family, wantGenders) {
    return cacheReadAny(host, family, { genders: wantGenders, maxAge: CACHE_STALE_MAX_MS });
  }

  // 刷新按钮/切源后强制拉新：IDB 里该源全部家族 + localStorage 残留一起清
  function cacheInvalidate(host) {
    var p = idbAll().then(function (recs) {
      (recs || []).forEach(function (r) { if (r && r.host === host) idbDelete(r.key); });
    }).catch(function () {});
    try {
      var stale = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(LS_PREFIX + host + ":") === 0) stale.push(k);
      }
      stale.forEach(function (k) { localStorage.removeItem(k); });
    } catch (_) {}
    // 批级暂存 / 共演头像都是从这份场景数据派生的：刷新即作废，下次重拉
    batchStoreClear(host);
    coAvatarInvalidate(host);
    invalidateLocalMemos();
    return p;
  }

  // ── 版本孤儿清扫（§3.3）─────────────────────────────────────────────────
  // cacheWrite 只清「同 host + 同 family」的旧版本键；某个源升级后再没被访问过，
  // 它的旧版本条目就永远留着且不会自己消失 —— 实测 javstash 的 .v2 一项 410 KB，
  // 全部孤儿 580,525 字符 = 插件存储的 83%。
  // 只认 cacheKey() 产出的 <host>:<family>.v<N>：controlled by cacheKey；owned.v1 /
  // linked.v1 / follow.v1 … 的版本号是各存储自己的，按「以 .v1 结尾」删会丢用户数据
  // （已读、关注、入库快照都在里面）。coAvatar 也走同一套键，升版时一并清掉。
  // host 可能带端口（URL.host 含 ":9999"），所以不能假设 host 里没有冒号，
  // 用贪婪前缀 + 固定家族名兜住。
  var CACHE_KEY_TAIL_RE = /^(.*):(newScenes|trending|popular|studios|coAvatar)\.v(\d+)$/;
  function sweepOrphanCaches() {
    var removed = 0, chars = 0;
    try {
      var stale = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(LS_PREFIX) !== 0) continue;
        var m = CACHE_KEY_TAIL_RE.exec(k.slice(LS_PREFIX.length));
        if (!m || Number(m[3]) === CACHE_KEY_VER) continue;
        stale.push(k);
      }
      stale.forEach(function (k) {
        var n = k.length;
        try { n += (localStorage.getItem(k) || "").length; } catch (_) {}
        try { localStorage.removeItem(k); removed++; chars += n; } catch (_) {}
      });
    } catch (_) {}
    if (removed) {
      console.info("[SSD] swept " + removed + " orphan cache key(s), freed ~" + chars + " chars");
    }
    // IndexedDB 里的同款孤儿（键里带 .vN）：升键版本后旧记录不会自己被读走，
    // 占着 32MB 上限还把新写入挤出去。异步清，不影响启动。
    idbAll().then(function (recs) {
      var n = 0;
      (recs || []).forEach(function (r) {
        if (!r || !r.key || r.key.indexOf(LS_PREFIX) !== 0) return;
        var m = CACHE_KEY_TAIL_RE.exec(r.key.slice(LS_PREFIX.length));
        if (!m || Number(m[3]) === CACHE_KEY_VER) return;
        idbDelete(r.key); n++;
      });
      if (n) console.info("[SSD] swept " + n + " orphan cache entr" + (n === 1 ? "y" : "ies") + " from IndexedDB");
    }).catch(function () {});
    return { removed: removed, chars: chars };
  }

  // ── 2.2 筛选管线（§4.3 双键排除 + code 跨源去重 + 每人上限）─────────────
  function filterPipeline(rawScenes, box, ownedKeys, linked) {
    var linkedByStashId = {};
    linked.forEach(function (p) { linkedByStashId[p.stashId] = p; });
    var today = SSD.localDateStr(new Date());
    var seenCode = {}, latest = [], preview = [];
    var hiddenG = 0;   // 性别偏好剪掉的条数（口径提示条用）
    var byActor = {}; // localId → {performer, items, newest}
    var codeDedupe = codeDedupeOn();   // 番号算不算「已拥有」，见 yml codeDedupe

    // 忽略记录（§5.1 第 1 处）：在管线入口剪一次，最新 / 关注 / 工作室 /
    // 总览计数 / 未读角标全部一次生效。读的是 SSD.dpIgnore 的内存副本，
    // 不做每场景一次 getItem（原 T2）
    var igScenes = {}, igPerfs = {};
    try {
      if (SSD.dpIgnore) { igScenes = SSD.dpIgnore.scenes(); igPerfs = SSD.dpIgnore.performers(); }
    } catch (_) {}
    var epPrefix = String(box.endpoint).toLowerCase() + ":";

    rawScenes.forEach(function (sc) {
      if (!sc) return;
      var epKey = epPrefix + String(sc.id).toLowerCase();
      if (igScenes[epKey]) return;                         // 场景被忽略
      if (ownedKeys[epKey]) return;                       // 已拥有：stash_id 键
      if (sc.code) {
        var ck = "code:" + String(sc.code).trim().toLowerCase();
        if (codeDedupe && ownedKeys[ck]) return;          // 已拥有：code 键
        if (seenCode[ck]) return;                         // code 跨源去重
        seenCode[ck] = true;
      }
      // 演员被忽略（§6.2 缓存穿透双保险）：「库内演员全部被忽略」才跳过。
      // 与「摘查询」口径等价 —— A 被忽略、B 正常共同出演时 B 的查询仍能返回，
      // 场景保留（其他演员兜底）。
      var libN = 0, ignN = 0;
      var perfs = (sc.performers || []);
      for (var i = 0; i < perfs.length; i++) {
        var pf0 = perfs[i] && perfs[i].performer;
        if (!pf0) continue;
        if (!linkedByStashId[String(pf0.id)]) continue;
        libN++;
        if (igPerfs[epPrefix + String(pf0.id).toLowerCase()]) ignN++;
      }
      if (libN && ignN === libN) return;

      // 性别偏好（2026-11-28）：至少一个演员符合才进管线 —— 放在这里，最新 /
      // 关注 / 总览计数 / 未读角标 / 演员分组全部一次生效（口径统一）。它在
      // shapeBoxItem 之前，所以 byActor 的「匹配 N 个」也是过滤后的数。
      if (SSD.scenePassesGender && !SSD.scenePassesGender(sc, box.endpoint)) { hiddenG++; return; }

      var item = shapeBoxItem(box, sc);
      var isFuture = sc.release_date && sc.release_date > today;
      if (isFuture) preview.push(item); else latest.push(item);
      // 演员分组统计（cap 前的真实计数，即模块 1 副标题「N 人次」的来源）
      for (var j = 0; j < perfs.length; j++) {
        var pf = perfs[j] && perfs[j].performer;
        if (!pf) continue;
        var lp = linkedByStashId[String(pf.id)];
        if (!lp) continue;
        var g = byActor[lp.localId];
        if (!g) g = byActor[lp.localId] = { performer: lp, items: [], newest: "", publishedNewest: "" };
        g.items.push(item);
        if (sc.release_date && sc.release_date > g.newest) g.newest = sc.release_date;
        if (!isFuture && sc.release_date && sc.release_date > g.publishedNewest) g.publishedNewest = sc.release_date;
      }
    });

    latest.sort(function (a, b) { return String(b.scene.release_date || "").localeCompare(String(a.scene.release_date || "")); });
    preview.sort(function (a, b) { return String(a.scene.release_date || "").localeCompare(String(b.scene.release_date || "")); });

    // 每人 cap（§4.3）：总览用 overviewCapPerActor()，最新/预告钻取用
    // latestCapPerActor()；热门与过滤页不受限。
    // 软上限（用户 2026-11-08 定）：要压的是同一演员的露出频次，不是硬配额 ——
    // 只要「任一库内演员还有名额」就保留整条、全员 +1，所以单人会超过 N（cap=2 实测 8 条）。
    // 别改成严格 every：大库无感，小库会把多人共演场景成片砍掉（71 人共演满 1 人就整条丢）。
    function capByActor(list, cap) {
      var n = {};
      return list.filter(function (it) {
        var keep = false;
        var perfs = (it.scene.performers || []);
        var matched = false;
        for (var i = 0; i < perfs.length; i++) {
          var pf = perfs[i] && perfs[i].performer;
          if (!pf) continue;
          var lp = linkedByStashId[String(pf.id)];
          if (!lp) continue;
          matched = true;
          if ((n[lp.localId] || 0) < cap) keep = true;
        }
        if (!matched) return true; // 无库内演员匹配（理论少见）不丢
        if (keep) {
          for (var j = 0; j < perfs.length; j++) {
            var pf2 = perfs[j] && perfs[j].performer;
            if (!pf2) continue;
            var lp2 = linkedByStashId[String(pf2.id)];
            if (lp2) n[lp2.localId] = (n[lp2.localId] || 0) + 1;
          }
        }
        return keep;
      });
    }

    var actorsWithNew = [];
    Object.keys(byActor).forEach(function (lid) {
      var g = byActor[lid];
      g.items.sort(function (a, b) { return String(b.scene.release_date || "").localeCompare(String(a.scene.release_date || "")); });
      actorsWithNew.push(g);
    });
    sortActorGroupsByStats(actorsWithNew);

    // full = 过滤管线后的全量（页头并集、缓存口径用）；overview = 总览模块派生的
    // 2 部视图；list = 最新/预告钻取按 latestCapPerActor() 的软上限视图。
    // 三者都从同一份内存数组派生，拆上限不触发任何额外请求。
    var overviewActorCap = overviewCapPerActor(), listActorCap = latestCapPerActor();
    return {
      latestFull: latest, previewFull: preview,
      latest: capByActor(latest, overviewActorCap), preview: capByActor(preview, overviewActorCap),
      latestList: capByActor(latest, listActorCap), previewList: capByActor(preview, listActorCap),
      actorsWithNew: actorsWithNew, hiddenByGender: hiddenG,
    };
  }

  // ── 聚合入口（P3/P4 消费；暴露到 SSD.dp 供控制台验证）────────────────────
  // resolveBase(): 源 + 窗口参数（yml recentDays/previewDays）
  function resolveBase() {
    return Promise.all([SSD.getStashBoxes(), SSD.getPluginSettings()]).then(function (r) {
      var boxes = (r[0] || []).filter(function (b) { return b && b.endpoint; });
      var yml = r[1] || {};
      // 设置面板在数据未就绪时要按 yml 回显，缓存一份
      _dp.yml = yml;
      var src = resolveSource(boxes, yml);
      if (!src) throw { ssdKind: "no-box", message: "no stash-box configured" };
      // 存着的源解析不出来（源已被删 / 老版本写进去的 box 名）→ 按 resolveSource
      // 既有的顺序回退（yml preferredBox，其次第一个还存在的源），并把**实际使用
      // 的这个源**记回去：后台轮询才不会一直按「源不存在」整轮跳过、角标永久冻住。
      // prefs.source 为空（从没选过）时不动，仍交给 yml / 第一个源决定。
      // 不读名字、不做猜测；写回走 dpSetPrefs，本地 + meta-prefs.json 一起落。
      var storedSrc = String(dpPrefs().source || "").trim();
      if (storedSrc && storedSrc.toLowerCase() !== String(src.endpoint).toLowerCase()) {
        dpSetPrefs({ source: src.endpoint });
      }
      var recentDays = dpRecentDays();
      var since = recentDays > 0 ? SSD.recentCutoffDate(recentDays) : null;
      // previewDays/previewCutoff 只透出给数据面（控制台核对、测试脚本），
      // 发现页刻意不做未来窗口过滤：预告 = release_date 晚于今天，多远都算。
      var previewDays = toNum(yml.previewDays, 7);
      var previewCutoff = SSD.previewCutoffDate(previewDays);
      return { boxes: boxes, yml: yml, source: src, since: since, previewCutoff: previewCutoff, recentDays: recentDays, previewDays: previewDays };
    });
  }

  // 本地快照拆两条键：owned（入库键集合）随库规模线性长，是「写不下」的那一份；
  // linked（库内演员）小且变化慢。拆开后大的写失败不连累小的，也能各自设 TTL。
  // 2026-12-02 起两条都进 IndexedDB（同一 store、键名不变）：owned 那种百万字符级
  // 的 JSON 再走 localStorage 会占配额、每次写还在主线程上同步序列化一遍。
  // 预算常量保留给日志口径（超过就说明这份快照异常大），不再拒写。
  var LOCAL_OWNED_TTL_MS = 10 * 60 * 1000;
  var LOCAL_LINKED_TTL_MS = 60 * 60 * 1000;
  var LOCAL_OWNED_BUDGET = 1200000;
  var LOCAL_LINKED_BUDGET = 1200000;
  var _localWarned = {};

  function lsRead(key) {
    var raw;
    try { raw = localStorage.getItem(key); } catch (_) { return null; }
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (err) { purgeBadKey(key, raw, "local snapshot"); return null; }
  }

  function localKey(host, name) { return LS_PREFIX + host + ":" + name; }

  // 写失败必须出声：症状是「每次打开都重跑全量本地查询」，没有提示只能靠猜。
  // 同一条键一个会话只报一次，别刷屏。
  function warnOnce(label, msg, extra) {
    if (_localWarned[label]) return;
    _localWarned[label] = true;
    console.warn("[SSD] " + label + " " + msg, extra);
  }

  function cacheWriteOwned(host, ownedKeys, at) {
    var body = { fetchedAt: at || Date.now(), keys: ownedKeys };
    var chars = 0;
    try { chars = JSON.stringify(body).length; } catch (_) {}
    if (chars > LOCAL_OWNED_BUDGET) warnOnce("owned.v1", "oversized:", chars + " chars");
    return idbJsonPut(localKey(host, "owned.v1"), host, "owned", body);
  }

  function cacheWriteLinked(host, linked, at) {
    var body = { fetchedAt: at || Date.now(), performers: linked };
    var chars = 0;
    try { chars = JSON.stringify(body).length; } catch (_) {}
    if (chars > LOCAL_LINKED_BUDGET) warnOnce("linked.v1", "oversized:", chars + " chars");
    return idbJsonPut(localKey(host, "linked.v1"), host, "linked", body);
  }

  // 旧版单键 local.v1（linked + ownedKeys 合在一起）→ 拆成两条，然后删掉旧键。
  // 读的时候顺手迁：两份都进 IDB，旧键删掉（它既占配额，也不在缓存键白名单里）。
  function migrateLocalV1(host) {
    var old = lsRead(localKey(host, "local.v1"));
    if (!old) return Promise.resolve(0);
    var puts = [];
    if (Array.isArray(old.linked) && old.linked.length) {
      puts.push(cacheWriteLinked(host, old.linked, old.fetchedAt));
    }
    if (old.ownedKeys && typeof old.ownedKeys === "object") {
      puts.push(cacheWriteOwned(host, old.ownedKeys, old.fetchedAt));
    }
    return Promise.all(puts).then(function (rs) {
      // 只有真的落盘了才删：IDB 被禁用时这份还要留着给下次读
      if (rs.every(function (x) { return x; })) {
        try { localStorage.removeItem(localKey(host, "local.v1")); } catch (_) {}
      }
      return rs.length;
    });
  }

  // 读路径：owned / linked 各自独立命中，缺哪份查哪份（linked 变慢，1h）。
  // 两条都在 IDB（键名不变），旧 local.v1 / localStorage 版本读到就顺手迁走。
  function loadLinkedOwned(host, endpoint) {
    var oeP = _localDirty ? Promise.resolve(null)
      : idbJsonGet(localKey(host, "owned.v1"), LOCAL_OWNED_TTL_MS, host, "owned");
    var leP = idbJsonGet(localKey(host, "linked.v1"), LOCAL_LINKED_TTL_MS, host, "linked");
    return Promise.all([migrateLocalV1(host), oeP, leP]).then(function (r) {
      var oe = r[1], le = r[2];
      var ownedKeys = oe && oe.keys && typeof oe.keys === "object" ? oe.keys : null;
      var linked = le && Array.isArray(le.performers) ? le.performers : null;
      // 旧快照（1h TTL）里没有 gender 字段：留着会让「共同出演」和性别剪枝把库内
      // 演员当未知。缺这个字段就当作过期，重新查一次。
      if (linked && linked.length && !("gender" in linked[0])) linked = null;
      if (ownedKeys && linked) return { linked: linked, ownedKeys: ownedKeys };
      return Promise.all([
        linked ? Promise.resolve(linked) : loadLinkedPerformers(endpoint),
        ownedKeys ? Promise.resolve(ownedKeys) : loadOwnedKeys(),
      ]).then(function (rr) {
        if (!linked) cacheWriteLinked(host, rr[0]);
        if (!ownedKeys) {
          cacheWriteOwned(host, rr[1]);
          _localDirty = false;
        }
        return { linked: rr[0], ownedKeys: rr[1] };
      });
    });
  }

  // SWR 后台刷新：陈旧数据已经在渲染了，这次失败不该弹错、也不该变成
  // unhandled rejection（控制台一条红字且没有上下文）→ 只留痕，resolve 成 null。
  function bgRefresh(fn) {
    return fn().catch(function (e) {
      console.warn("[SSD] background refresh failed:", (e && e.ssdKind) || e);
      return null;
    });
  }

  // 演员侧全量：SWR（stale 先出 + 后台刷新）→ 12h fresh 命中直接用
  function getDiscoverData(opts) {
    opts = opts || {};
    return resolveBase().then(function (base) {
      var host = base.source.host;
      // 缓存是按「某几档性别偏好」查出来的，读的时候得带上当前偏好做覆盖判断
      var wantG = null;
      try { if (SSD.dpGenderFilter) wantG = SSD.dpGenderFilter(); } catch (_) {}
      if (!opts.force) {
        // 镜像即权威：先出块拼出来的那份（本机读，毫秒级），后台再去补增量。
        // 旧路径（cacheReadAsync + SWR）对最新页不再使用，只在 TPDB 与
        // 「源不适用 / 取数失败」的工作室回落里沿用（2026-12-12）。
        return readSyncScenes(base, wantG).then(function (r) {
          return loadLinkedOwned(host, base.source.endpoint).then(function (lo) {
            var res = buildResult(base, { scenes: r.scenes, fetchedAt: Date.now(),
                                          mirrorAt: (r.info && r.info.generatedAt) || 0,
                                          linked: lo.linked, ownedKeys: lo.ownedKeys },
                                  // 服务端没连上、本机镜像顶上：状态行要照实说
                                  // 「显示的是上次缓存」（2026-12-12）
                                  r.stale ? "stale" : "fresh");
            // 打开页面不查询（用户 2026-12-12）：镜像刚写过就到此为止，只读缓存渲染；
            // 只有 catalog.generatedAt 超过 12 小时（或压根没有）才让 py 回源站补一轮。
            var genAt = (r.info && r.info.generatedAt) || 0;
            if (!genAt || (Date.now() - genAt) > SYNC_UPDATE_MS) {
              // 不传 opts：后台刷新不占限流队头，也不驱动批量进度文案
              res.refresh = bgRefresh(function () { return refreshDiscover(base, { allowSync: true }); });
            }
            return res;
          });
        });
      }
      return refreshDiscover(base, opts);
    });
  }

  // 缓存被裁（预算递减 / 4000 上限）时，读到的条数少于写入时的条数。
  // 用户看到的会是「最新只到某天」而毫无提示 —— 所以计数旁要挂一句。
  // 老条目没有 totalSeen → 当作完整（不升 fmt 的代价，只需接受这一种模糊）。
  function cacheTrimOf(entry) {
    var seen = entry && entry.totalSeen;
    var kept = entry && Array.isArray(entry.scenes) ? entry.scenes.length : 0;
    if (typeof seen !== "number" || seen <= kept) return null;
    return { kept: kept, seen: seen };
  }

  function buildResult(base, entry, fromCache) {
    var linked = entry.linked || [];
    var filtered = filterPipeline(entry.scenes || [], base.source, entry.ownedKeys || {}, linked);
    return {
      source: base.source,
      since: base.since, previewCutoff: base.previewCutoff,
      recentDays: base.recentDays, previewDays: base.previewDays,
      fetchedAt: entry.fetchedAt, fromCache: fromCache,
      // 镜像真正生成的时间（catalog.generatedAt，毫秒）。页头显示它 —— 会话里
      // 「拿到数据」和「数据是刚生成的」是两回事（2026-12-12 用户）。
      mirrorAt: entry.mirrorAt || 0,
      // 忽略名单变化时用它在本地重跑管线（零请求、不出「加载中」帧）
      raw: { scenes: entry.scenes || [], ownedKeys: entry.ownedKeys || {} },
      linkedCount: linked.length,
      cacheTrim: fromCache === "network" ? null : cacheTrimOf(entry),
      // linked 一并暴露：发现演员"共同出演"排除在库演员（§3.5）、关注视图
      // 头像渲染、场景卡 popover 的本地演员映射（§8.1）都依赖完整列表。
      linked: linked,
      latest: filtered.latest, preview: filtered.preview,
      latestFull: filtered.latestFull, previewFull: filtered.previewFull,
      latestList: filtered.latestList, previewList: filtered.previewList,
      actorsWithNew: filtered.actorsWithNew,
    };
  }

  // ── 增量镜像（2026-12-11）────────────────────────────────────────────────
  // 最新页的数据来源换成「服务端分块 + 本端镜像」：py 的 sync_fetch 按 ISO 周把
  // 场景分块落盘，sync.js 只拉变化块。清浏览器缓存后也不必整窗拉源站。
  // TPDB 例外：queryScenes 恒 null、date 只收 String，取数仍走前端 REST，
  // 取完交给 py 的 sync_put 分块（同一套落盘，前端只多一个交接动作）。
  // 服务端镜像多久算旧、值得让 py 回源站补一轮（用户 2026-12-12 定稿）：
  // 打开页面**一次源站查询都不发**，只有 catalog.generatedAt 超过 12 小时才补；
  // 6 小时的角标轮询节流由主模块自己管，这里不掺和。
  var SYNC_UPDATE_MS = 12 * 60 * 60 * 1000;

  function syncWindowDays() {
    try { var d = dpRecentDays(); if (d > 0) return d; } catch (_) {}
    return 30;
  }

  function isTpdbHost(host) { return String(host || "").indexOf("theporndb") >= 0; }

  // 浏览器离线（navigator.onLine=false）：一律不发外部查询，只读本机块。
  // 用户可能只是想翻已经同步下来的镜像；弱网下等 35s 超时再报错更糟。
  function isOffline() {
    try { return typeof navigator !== "undefined" && navigator.onLine === false; } catch (_) { return false; }
  }

  // 纯本机拼装：不发 chunk_get、不碰源站。def 是给「一片块都没有」时的默认返回
  function readMirrorLocal(host, scope, allowedG, since) {
    return SSD.sync.assemble(SSD.sync.nsKey(host, scope)).then(function (data) {
      if (!data || !data.scenes || !data.scenes.length) return null;
      return hydrateSyncScenes(data, allowedG, since);
    }, function () { return null; });
  }

  // 服务端不可达时用本机块顶上：拼装 + 带上本机 meta 的镜像生成时间
  // （页头要显示「这份镜像什么时候生成的」，不能退化成「刚刚更新」）
  function staleFromMirror(host, allowedG, since) {
    return readMirrorLocal(host, null, allowedG, since).then(function (scenes) {
      if (!scenes || !scenes.length) return null;
      var infoP = (SSD.sync && SSD.sync.localInfo)
        ? SSD.sync.localInfo(host).catch(function () { return {}; })
        : Promise.resolve({});
      return infoP.then(function (info) {
        return { scenes: scenes, info: info || {}, cold: false, stale: true };
      });
    });
  }

  // 让服务端把这一轮增量取回来（没有镜像时的首跑也走这里）
  // 窗口口径（2026-12-11 §6#7）：窗口**变大**（或还没有镜像）必须走 full ——
  // incr 只从水位往前退一天，30→90 天那段历史永远不会被补上；窗口变小走 incr，
  // py 的 `_ingest` 会按新窗口把越界的块裁掉。
  // TPDB（2026-12-12 §13）：py 现在也能走它家 REST 取数，所以先让服务端取；
  // 服务端说不可用（没 key / 鉴权失败 / 网络挂）才回落到「前端 REST 取 + sync_put」。
  function frontendPutTpdb(base, days) {
    return loadLinkedPerformers(base.source.endpoint).then(function (linked) {
      var box = { name: base.source.name, endpoint: base.source.endpoint,
                  apiKey: base.source.apiKey, host: base.source.host };
      var ids = (linked || []).map(function (p) { return p.stashId; })
        .filter(function (id) { return !!id; });
      var t0 = Date.now();
      return fetchNewScenesForPerformers(box, ids, base.since, null, null).then(function (scenes) {
        if (scenes == null) throw failOf(base.source.host, t0, batchNote(t0));
        return SSD.runPluginOp({ mode: "sync_put", host: base.source.host, syncMode: "full",
                                 windowDays: days, scenes: scenes });
      });
    });
  }

  function ensureServerScenes(base) {
    var host = base.source.host;
    var days = syncWindowDays();
    var modeP = SSD.runPluginOp({ mode: "chunk_get", host: host }).then(function (r) {
      var cat = (r && r.catalog) || null;
      var catDays = cat ? Number(cat.windowDays) : 0;
      return (!cat || !catDays || days > catDays) ? "full" : "incr";
    }, function () { return "full"; });
    var tpdb = isTpdbHost(host);
    return modeP.then(function (mode) {
      return SSD.runPluginOp({ mode: "sync_fetch", host: host, syncMode: mode, windowDays: days });
    })
      .then(function (r) {
        var src = (r && r.sources && r.sources[0]) || null;
        if (!src) {
          // 该源不在本轮（未配置 / 无链接演员）；TPDB 另有前端取数兜底
          return tpdb ? frontendPutTpdb(base, days) : r;
        }
        if (!src.ok) {
          if (tpdb) return frontendPutTpdb(base, days);
          throw failOf(host, Date.now(), String(src.error || ""));
        }
        return r;
      }, function (e) {
        if (tpdb) return frontendPutTpdb(base, days);
        throw e;
      });
  }

  // 块里的 performers 是 id 列表、tags 是全局词典下标：交给 hydrateCacheEntry 还原，
  // 上层（卡片/弹窗/筛选）就不用知道镜像长什么样。
  function hydrateSyncScenes(data, allowedG, since) {
    if (!data || !data.scenes) return [];
    var e = hydrateCacheEntry({ fmt: CACHE_FMT, scenes: data.scenes,
                                perfIndex: data.perfIndex, tagDict: data.tagDict });
    if (!e) return [];
    var list = e.scenes || [];
    // 窗口下界（2026-12-11 §6#7）：镜像里的块是按服务端窗口切的，用户把窗口调小
    // 之后块还在（服务端要到下一轮 incr 才裁），这里按 since 直接不显示 —— 调小
    // 窗口是纯本地动作，0 请求。预告是未来日期，不受下界影响。
    if (since) {
      list = list.filter(function (sc) { return !sc.release_date || sc.release_date >= since; });
    }
    // 性别偏好原先是在查询输入里摘演员（省请求）；改成镜像后取数不在前端，
    // 这里补一道等价过滤：全片的演员都不在允许档位就整条不收。
    if (allowedG && allowedG.length) {
      list = list.filter(function (sc) {
        var ps = sc.performers || [];
        if (!ps.length) return true;
        return ps.some(function (p) {
          var g = String((p.performer && p.performer.gender) || "").toUpperCase();
          return !g || allowedG.indexOf(g) >= 0;
        });
      });
    }
    return list;
  }

  // opts.full：整份重下本机块。只有两种来源 —— 首建（本机一块没有）与设置页
  // 「重建本源镜像」。日常打开与主刷新都不要传：服务端 sync_fetch 已更新 catalog 的
  // 块哈希，pull 按哈希比对只取变了的块（2026-12-12 实测，主刷新曾因 force 整份重下）。
  function readSyncScenes(base, allowedG, opts) {
    var host = base.source.host;
    var full = !!(opts && opts.full);
    // 离线：只读本机块，一次请求都不发（用户可能只是翻镜像）
    if (isOffline()) {
      return staleFromMirror(host, allowedG, base.since).then(function (r) {
        if (r) return { scenes: r.scenes, info: r.info, cold: false, offline: true, stale: true };
        return { scenes: [], info: {}, cold: true, offline: true, stale: false };
      });
    }
    // 服务端还没有这个源（首跑/换了源/被清过）时 pull 会抛，当作 cold 处理
    return SSD.sync.refresh(host, { full: full }).catch(function () {
      return { info: {}, data: null };
    }).then(function (out) {
      if (out.data && out.data.scenes.length) {
        return { scenes: hydrateSyncScenes(out.data, allowedG, base.since), info: out.info, cold: false };
      }
      return ensureServerScenes(base)
        .then(function () { return SSD.sync.refresh(host, { full: true }); })
        .then(function (out2) {
          return { scenes: hydrateSyncScenes(out2.data, allowedG, base.since), info: out2.info, cold: true };
        })
        .catch(function (e) {
          // 服务端连不上：有本机镜像就先出镜像（纯本机拼装，不再补发取数）；
          // 一条都没有才把原错误抛给上层（首屏落错误框 + 重试）
          return staleFromMirror(host, allowedG, base.since).then(function (r) {
            if (r) return r;
            throw e;
          });
        });
    });
  }

  // ── 工作室维度镜像（2026-12-12）────────────────────────────────────────────
  // 工作室 tab 的口径是「这个工作室在窗口期内有哪些片」，不是「库内演员的片」的子集：
  // 收藏工作室发了片、但演员没入库的条目，演员镜像里天然没有。所以另立一份目录
  // （sync/<host>/studios/），由 py 用 `studios INCLUDES + date 窗` 从源站取。
  // 语义与老路径完全一致，只是结果落盘、下面按块同步。
  var STUDIO_SYNC_REFRESH_MS = 6 * 60 * 60 * 1000;

  // 与 py 的 _fav_sig 同算法（FNV-1a 32 位，8 位 hex）：收藏一变，catalog 里的指纹就对不上
  function favSigOf(studios) {
    var ids = (studios || []).map(function (s) {
      return String((s && s.stashId) || "").trim().toLowerCase();
    }).filter(function (x) { return !!x; }).sort();
    var str = ids.join("|"), h = 2166136261;   // 拼串用 "|"，必须与 py 的 _fav_sig 一致
    for (var i = 0; i < str.length; i++) {
      h = (h ^ str.charCodeAt(i)) >>> 0;
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  // 服务端这份工作室镜像还新不新；不新就让 py 补一轮（收藏/窗口变了必须 full）
  function ensureStudioMirror(base, studios, force) {
    var host = base.source.host;
    var days = syncWindowDays();
    var sig = favSigOf(studios);
    return SSD.runPluginOp({ mode: "chunk_get", host: host, scope: "studios" })
      .then(function (r) {
        var cat = (r && r.catalog) || null;
        var gen = cat ? Number(cat.generatedAt || 0) : 0;
        if (gen && gen < 1e12) gen *= 1000;                 // py 写的是秒
        var catDays = cat ? Number(cat.windowDays || 0) : 0;
        var catSig = cat ? String(cat.favSig || "") : "";
        var hasChunks = !!(cat && cat.chunks && cat.chunks.length);
        // 源侧的硬上限（工作室一次最多 400 条）：catalog 里由 py 打的痕，
        // 工作室详情底部据此加一行「已达上限 400」
        var capped = !!(cat && cat.truncated);
        // 窗口标记记的是「已取到多少天」：覆盖当前窗口就算够（>=），只有变**大**才需要
        // full 去补更早的历史。原来是 `!==`，改小也会整份重取（用户 2026-12-12 纠正）。
        var fresh = hasChunks && (Date.now() - gen) < STUDIO_SYNC_REFRESH_MS &&
                    catDays >= days && catSig === sig;
        if (fresh && !force) return { usable: true, reused: true, truncated: capped };
        // 没有镜像 / 窗口变大 / 收藏指纹变了 → full：incr 只从水位退一天，
        // 窗口变大补不上历史，收藏变多同理；收藏变少也要整份扫一遍把旧工作室清掉。
        // 改小走 incr 时把 windowDays 传成 max(days, catDays)，免得 py 的 min() 把
        // 已覆盖天数改写小、下次再改大又白跑一次 full。
        var needFull = !hasChunks || days > catDays || catSig !== sig;
        return SSD.runPluginOp({ mode: "sync_fetch", host: host, scope: "studios",
                                 syncMode: needFull ? "full" : "incr",
                                 windowDays: needFull ? days : Math.max(days, catDays) })
          .then(function (res) {
            var src = (res && res.sources && res.sources[0]) || null;
            if (src && src.ok) {
              return { usable: true, mode: src.scope || "", rows: src.rows,
                       truncated: capped || !!src.truncated };
            }
            if (src && !src.ok) throw failOf(host, Date.now(), String(src.error || ""));
            // 源不在本轮（TPDB 前台取数 / 没配 key / 没有带该源 id 的收藏工作室）
            return { usable: false, reason: String(((res && res.skipped && res.skipped[0]) || {}).reason || "") };
          });
      }, function () { return { usable: false, reason: "op-failed" }; });
  }

  // 从本端镜像拼场景（首屏纯本地；只有 catalog 里变化的块才会走一次 chunk_get）
  // opts.full 同 readSyncScenes：只给首建与重建本源镜像用
  function readStudioMirror(base, opts) {
    return SSD.sync.refresh(base.source.host, { scope: "studios", full: !!(opts && opts.full) })
      .then(function (out) {
        if (!out.data || !out.data.scenes.length) return null;
        // 性别偏好在 buildStudio 里按 scenePassesGender 剪（与老路径同一处），这里不再过滤
        return { scenes: hydrateSyncScenes(out.data, null, base.since), info: out.info };
      })
      .catch(function () { return null; });
  }

  // §5 迁移：本地还没有镜像、这一轮是整份建起来的 → 每个源只提示一次。
  // 之后打开都是「读镜像 + 只补变化块」，用户不需要知道细节，但要明白第一次为什么慢。
  function mirrorHintOnce(host, rows) {
    var key = "SSD:dp:mirrorHint.v1";
    var seen = {};
    try { seen = JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (_) {}
    if (seen[host]) return;
    seen[host] = Date.now();
    try { localStorage.setItem(key, JSON.stringify(seen)); } catch (_) {}
    SSD.toast(tc("本地镜像已建立：" + rows + " 个场景 · 之后打开只补变化的部分",
                 "Local mirror built: " + rows + " scenes — later visits only fetch what changed"),
      { duration: 7000 });
  }

  function refreshDiscover(base, opts) {    var host = base.source.host;
    // 先取库内演员（分批查询的输入依赖它），再并行取 owned keys + 镜像场景
    return loadLinkedPerformers(base.source.endpoint).then(function (linked) {
      // 性别偏好：镜像取数不在前端，改用渲染前过滤（见 hydrateSyncScenes）
      var usedGenders = null;
      try {
        if (SSD.dpGenderFilter) {
          var allowedG = SSD.dpGenderFilter();
          if (allowedG && allowedG.length) usedGenders = allowedG;
        }
      } catch (_) {}
      var t0 = Date.now();
      // 离线：不发 chunk_get、更不发 sync_fetch，直接拼本机块（"offline" 是个哨兵值）
      var offlineNow = isOffline();
      var gated = offlineNow ? Promise.resolve("offline")
                             : Promise.resolve(!(opts && (opts.force || opts.allowSync)));
      var coldBuild = false;
      var staleFallback = false;
      // 镜像真正生成的时间（catalog.generatedAt）：页头显示它，见 buildResult 的 mirrorAt
      var mirrorAt = 0;
      return Promise.all([
        loadOwnedKeys(),
        gated.then(function (fresh) {
          if (fresh === "offline") {
            return readMirrorLocal(host, null, usedGenders, base.since).then(function (scenes) {
              if (!scenes || !scenes.length) throw failOf(host, t0, "离线且本机没有镜像");
              staleFallback = true;
              return scenes;
            });
          }
          if (fresh) return readSyncScenes(base, usedGenders).then(function (r) {
            mirrorAt = (r.info && r.info.generatedAt) || 0;
            // 服务端连不上、readSyncScenes 用本机镜像顶上时也标 stale
            if (r.stale) staleFallback = true;
            return r.scenes;
          });
          return ensureServerScenes(base).then(function () {
            // sync_fetch 补完新增后必须真去拼一次（点了刷新要看到新场景）；
            // 但不传 full：catalog 里变了的那几块按哈希拉，整份重下只留给重建。
            return readSyncScenes(base, usedGenders);
          })
            .then(function (r) {
              coldBuild = !!r.cold;
              mirrorAt = (r.info && r.info.generatedAt) || 0;
              return r.scenes;
            })
            .catch(function (e) {
              // 源站连不上：不清缓存、不把首屏顶成错误页 —— 有本机镜像就先出镜像
              // （fromCache="stale"，状态行照旧显示「（显示的是上次缓存）」）。
              // 这里走纯本机拼装，不再补发一次取数（失败重试只会又等一轮超时）。
              return readMirrorLocal(host, null, usedGenders, base.since).then(function (scenes) {
                if (scenes && scenes.length) {
                  staleFallback = true;
                  return scenes;
                }
                throw e;
              });
            });
        }),
      ]).then(function (r) {
        var ownedKeys = r[0], scenes = r[1];
        if (scenes == null) throw failOf(host, t0, batchNote(t0));
        // 这一幕是「本地没有镜像，刚从服务端整份建起来」→ 提示一次（§5 迁移）
        if (coldBuild) mirrorHintOnce(host, scenes.length);
        // 场景换了，共演头像整份作废（与旧写入路径同一口径）
        coAvatarInvalidate(host);
        cacheWriteLinked(host, linked);
        cacheWriteOwned(host, ownedKeys);
        return buildResult(base, { sinceIsoDate: base.since, fetchedAt: Date.now(),
                                   mirrorAt: mirrorAt,
                                   scenes: scenes, linked: linked, ownedKeys: ownedKeys },
                           staleFallback ? "stale" : "network");
      });
    });
  }

  // §5 热门榜（TRENDING 原样 + 库内演员角标标记）
  function getTrendingData(opts) {
    opts = opts || {};
    return resolveBase().then(function (base) {
      var host = base.source.host;
      var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: host };
      function fetchFresh() {
        var t0 = Date.now();
        return fetchTrendingScenes(box, opts.prio).then(function (scenes) {
          if (scenes == null) throw failOf(host, t0);
          cacheWrite(host, "trending", null, scenes);
          return buildTrending(base, { fetchedAt: Date.now(), scenes: scenes }, "network");
        });
      }
      if (!opts.force) {
        return cacheReadAsync(host, "trending", null).then(function (fresh) {
          if (fresh) return buildTrending(base, fresh, "fresh");
          // 与 latest 同款 SWR：先出 7d 内的旧榜，别再空等一次整榜拉取
          return cacheReadStaleAsync(host, "trending").then(function (stale) {
            if (stale) {
              return buildTrending(base, stale, "stale").then(function (res) {
                res.refresh = bgRefresh(function () { return fetchFresh(); });
                return res;
              });
            }
            return fetchFresh();
          });
        });
      }
      return fetchFresh();
    });
  }

  function buildTrending(base, entry, fromCache) {
    var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: base.source.host };
    var linkedSet = {};
    // 热门榜不过滤已拥有（用户 2026-11-06 第二次反馈）：榜单位次本身有参考价值，
    // 按「未拥有」剔掉会让后面的片顶上来，热度顺序就失真了。这里改成给已入库的
    // 打 owned 标记，卡片上画「在库中」徽章，位置与名次都不动。
    var linkedPromise = loadLinkedPerformers(base.source.endpoint);
    return Promise.all([linkedPromise, loadOwnedKeys()]).then(function (res) {
      var linked = res[0] || [], ownedKeys = res[1] || {};
      var codeDedupe = codeDedupeOn();
      linked.forEach(function (p) { linkedSet[p.stashId] = true; });
      var epPrefix = String(base.source.endpoint).toLowerCase() + ":", seenCode = {};
      var items = [], hiddenG = 0;
      (entry.scenes || []).forEach(function (sc, si) {
        if (!sc) return;
        // 位次取源站列表里的原始下标（1 起），在性别偏好与番号去重之前 ——
        // 被本地规则剔掉的条目会让卡片编号跳号，这正是「有内容被藏了」的证据。
        var rankNo = si + 1;
        // 性别偏好（2026-11-28）：至少一个演员符合才留。缓存里存的是原始榜单，
        // 换偏好只重算这里，不重查源站；一页变稀是预期结果（用户已确认）。
        if (SSD.scenePassesGender && !SSD.scenePassesGender(sc, base.source.endpoint)) { hiddenG++; return; }
        // 同一番号在榜上重复出现只留前一条（保留去重，但不看是否已拥有）
        var ck = sc.code ? "code:" + String(sc.code).trim().toLowerCase() : "";
        if (ck) {
          if (seenCode[ck]) return;
          seenCode[ck] = true;
        }
        var item = shapeBoxItem(box, sc);
        item.rank = rankNo;
        item.owned = !!(ownedKeys[epPrefix + String(sc.id).toLowerCase()] ||
                        (codeDedupe && ck && ownedKeys[ck]));
        var hasLocal = false;
        var perfs = sc.performers || [];
        for (var i = 0; i < perfs.length; i++) {
          var pf = perfs[i] && perfs[i].performer;
          if (pf && linkedSet[String(pf.id)]) { hasLocal = true; break; }
        }
        item.hasLocalPerformer = hasLocal; // §5 角标标记
        items.push(item);
      });
      return { source: base.source, fetchedAt: entry.fetchedAt, fromCache: fromCache, items: items,
               hiddenByGender: hiddenG,
               cacheTrim: fromCache === "network" ? null : cacheTrimOf(entry) };
    });
  }

  // 累计热度榜的发行时间范围（K3）：发现页偏好，跨会话保留，默认近一个月（2026-12-10）。
  // tag 标识「这是哪一份数据」：只认起始日。相对范围（近一周/月/年）每天都会算出
  // 新的起始日，所以必须把算出来的日期算进 tag；而「自某日起…」只要日期相同，
  // 拿到的就是同一份数据 —— 两者共用一个 tag，切过去才不会平白重查一次源站。
  var POP_RANGE_KEYS = ["7", "30", "365", "all", "since"];
  var POP_DEFAULT_RANGE = "30";   // 未设/非法值 → 近一个月（用户 2026-12-10 定）
  function popularRange() {
    var p = dpPrefs();
    var key = POP_RANGE_KEYS.indexOf(p.popRange) >= 0 ? (p.popRange || "") : POP_DEFAULT_RANGE;
    var since = key === "since" && SSD.range && SSD.range.validDate(p.popSince) ? p.popSince : "";
    if (key === "since" && !since) key = "all";
    var cutoff = key === "all" ? null : (SSD.range ? SSD.range.cutoff(key, since) : null) || null;
    if (key !== "all" && !cutoff) key = POP_DEFAULT_RANGE;   // 起始日非法 → 退回默认范围
    return { key: key, since: since, cutoff: cutoff, tag: cutoff || "all" };
  }

  // 累计热度榜：与热门榜同形（原榜顺序 + 库内演员标记 + 在库中角标）。
  // TPDB 没有热度数据，它的 REST 适配层还会把这个查询变成「全站最新」→ 直接不查，
  // 回一个 noPopularity 标记让视图说清楚
  function getPopularData(opts) {
    opts = opts || {};
    var r = popularRange();
    return resolveBase().then(function (base) {
      var host = base.source.host;
      var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: host };
      var done = function (res) { res.rangeTag = r.tag; return res; };
      if (SSD.isTPDBBox(box)) {
        return done({ source: base.source, fetchedAt: 0, fromCache: "network", items: [], noPopularity: true });
      }
      function fetchFresh() {
        var t0 = Date.now();
        return fetchPopularScenes(box, r.cutoff, opts.prio).then(function (scenes) {
          if (scenes == null) throw failOf(host, t0);
          cacheWrite(host, "popular", r.tag, scenes);
          return buildTrending(base, { fetchedAt: Date.now(), scenes: scenes }, "network").then(done);
        });
      }
      if (!opts.force) {
        return cacheReadAsync(host, "popular", r.tag).then(function (fresh) {
          if (fresh) return buildTrending(base, fresh, "fresh").then(done);
          // 与 latest / trending 同款 SWR：7 天内的旧榜先出，别空等一次整榜拉取。
          // 只认同一个范围的旧榜 —— 换了范围先出旧范围的榜会张冠李戴
          return cacheReadStaleAsync(host, "popular").then(function (stale) {
            if (stale && stale.sinceIsoDate === r.tag) {
              return buildTrending(base, stale, "stale").then(function (res) {
                res.refresh = bgRefresh(fetchFresh);
                return done(res);
              });
            }
            return fetchFresh();
          });
        });
      }
      return fetchFresh();
    }).catch(function (e) {
      // 错误也记下是哪个范围的：用户换了范围，旧错误不该挡着新范围
      if (e && typeof e === "object") e.rangeTag = r.tag;
      throw e;
    });
  }

  // 热门视图的子 tab：近期热门（TRENDING，近 7 天）| 累计热度（POPULARITY，全时段）。
  // TPDB 下热门本就是「网站上新」，也没有热度数据，只剩前者
  function trendSub() {
    if (dpPrefs().trendSub !== "popular") return "trending";
    return popSourceIsTPDB() ? "trending" : "popular";
  }
  // 当前源是不是 TPDB：先看已到手的数据集（累计热度 / 热门 / 最新）。热门视图不拉
  // 「最新」，_dp.boxes 可能还是空的，单靠 sourceIsTPDB() 会误判成不是
  function popSourceIsTPDB() {
    var s = (_dp.d.popular && _dp.d.popular.source) || (_dp.d.trending && _dp.d.trending.source) ||
      (_dp.d.latest && _dp.d.latest.source) || null;
    if (s && s.endpoint) return !!SSD.isTPDBBox({ endpoint: s.endpoint });
    if (sourceIsTPDB()) return true;
    // 连数据集和 _dp.boxes 都还没就绪（首屏第一帧就是这种情况，热门视图又不拉
    // 「最新」）：偏好里存的就是 endpoint，直接认这个。
    var pref = dpPrefs().source || "";
    if (!pref) return false;
    return !!SSD.isTPDBBox({ endpoint: pref }) || /theporndb/i.test(pref);
  }
  // 切热门子 tab（用户 2026-11-26：进「累计热度」强制原榜顺序，离开时还原）
  function setTrendSub(sub) {
    dpSetPrefs({ trendSub: sub === "popular" ? "popular" : "trending" });
    _dp.page = 1;
  }
  // 榜单视图（近期热门 / 累计热度）：默认「原榜顺序」—— 榜单位次就是语义。
  // 但允许用户改排序（找片时按日期 / 演员数筛更顺手），口径照抄「最新 · 预告」的
  // previewSort：只活在本次页面会话，不写偏好，重开页面回到原榜顺序。
  function popSortActive() {
    return _dp.view === "trending";
  }
  // 预告默认「发布日期升序」（用户 2026-12-02）：只在本次页面会话内生效，
  // 用户切排序后保留到重开页面 —— 不写偏好（prefs.sort 仍只代表其他视图）。
  function previewActive() {
    return _dp.view === "latest" && latestSub() === "preview";
  }
  // 「未读场景」排序只在这些页面生效：它们既用全局排序，又能画出未读红框。
  // 关注页是分组手风琴：组顺序仍按「有未读的演员组优先」，选中此排序时
  // 只在展开的组内再按未读优先排场景。
  function unreadSortAvailable(view) {
    view = view || _dp.view;
    // 最新-预告：开关开启（预告当已发布处理）时才有未读可排，排序键换成
    // unread-asc（未读优先 + 档期升序）；关闭时预告根本没有未读，禁用。
    if (view === "latest" && latestSub() === "preview") return !!notifyPreviewScenes();
    return view === "overview" || view === "latest" || view === "studios" ||
      view === "follow" || view === "perfFilter" || view === "studioFilter";
  }
  function effectiveSort() {
    if (popSortActive()) {
      var hs = _dp.popSort || "hot";
      return hs === "unread" && !unreadSortAvailable(_dp.view) ? "hot" : hs;
    }
    if (previewActive()) {
      var ps = _dp.previewSort || "date-asc";
      return ps === "unread" && !unreadSortAvailable(_dp.view) ? "date-asc" : ps;
    }
    var s = _dp.sort || "date-desc";
    if (s === "unread" && !unreadSortAvailable(_dp.view)) return "date-desc";
    return s;
  }
  // 排序下拉只反映当前生效值：榜单视图可自由改排序（会话内），不再禁用
  function syncSortControl() {
    var sel = _dp.refs.sort;
    if (!sel) return;
    var refs = _dp.refs;
    var want = effectiveSort();
    if (sel.value !== want) sel.value = want;
    sel.disabled = false;
    if (refs.sortUnread) {
      var unreadOk = unreadSortAvailable();
      refs.sortUnread.disabled = !unreadOk;
      refs.sortUnread.title = unreadOk
        ? tc("未读场景优先", "Unread scenes first")
        : (previewActive()
          ? tc("开启「预告也计入统计」后可用", "Turn on preview stats to use this")
          : tc("只在有未读场景的列表页可用", "Only on list pages with unread scenes"));
    }
    sel.title = tc("排序方式", "Sort by");
  }


  // 子 tab 行（累计热度时后面跟发行时间下拉）。加载中 / 出错时也画，
  // 否则用户既切不回去、也换不了范围
  function trendHead() {
    if (popSourceIsTPDB()) return null;
    var sub = trendSub();
    var row = el("div", "ssd-dp-tabs ssd-dp-subtabs");
    [["trending", tc("近期热门", "Trending"),
      tc("最近 7 天在 stash-box 上被匹配最多的场景", "Matched most on the stash-box in the last 7 days")],
     ["popular", tc("累计热度", "Popular"),
      tc("在 stash-box 上被最多用户匹配过的场景（热度按全时段匹配人数，列表默认近一个月）",
         "Matched by the most users on the stash-box (popularity is all-time; list defaults to the past month)")]].forEach(function (t) {
      var b = el("button", "ssd-dp-tab" + (sub === t[0] ? " on" : ""), t[1]);
      b.type = "button";
      b.title = t[2];
      b.addEventListener("click", function () {
        if (sub === t[0]) return;
        setTrendSub(t[0]);
        render();
      });
      row.appendChild(b);
    });
    if (sub !== "popular") return [row];
    var r = popularRange();
    var range = SSD.range.mount({
      variant: "dp",
      value: r.key || "all",
      since: r.since,
      // 切到「自某日起…」时预填当前窗口的起始日：窗口没变，卡片就该原样留着
      defaultSince: r.cutoff || "",
      onChange: function (key, since) {
        var before = popularRange();
        dpSetPrefs({ popRange: key, popSince: key === "since" ? since : "" });
        var after = popularRange();
        // 只是换了个写法（近一周 → 同一日的「自某日起…」）：同一份数据，不重查不重画
        if (after.tag === before.tag) {
          render();
          return;
        }
        _dp.page = 1;
        // 范围变了，手里的这份（以及这个范围的错误）作废；新数据落地前先画骨架
        _dp.d.popular = null;
        _dp.err.popular = null;
        ensureData(["popular"]);
        render();
      },
    });
    var rangeSel = range.querySelector("select");
    if (rangeSel) {
      rangeSel.title = tc("发行时间（热度仍按全时段的匹配人数排）",
        "Released (popularity still counts all-time matches)");
    }
    var out = [row, range];
    // 累计热度自己的更新时间：跟它自己的数据走，不进页头（用户 2026-12-02）。
    // 每分钟由 syncSubTime() 按 data-at 重算，不需要重画整页。
    var pop = _dp.d.popular;
    if (pop && pop.fetchedAt) {
      var tm = el("span", "ssd-dp-subtime", relTime(pop.fetchedAt));
      tm.setAttribute("data-at", String(pop.fetchedAt));
      out.push(tm);
    }
    return out;
  }

  // §4.6 工作室管线
  // 2026-12-12：数据源换成「服务端工作室镜像」（scope=studios）。TPDB 仍在
  // 前端取（queryScenes 恒 null），源不适用/镜像不可用/取数失败时回落老路径，
  // 老路径继续写 12h 缓存族（studios），镜像路径不写 —— 两套数据不混用。
  function getStudioData(opts) {
    opts = opts || {};
    return resolveBase().then(function (base) {
      var host = base.source.host;
      var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: host };
      function fetchFresh() {
        return Promise.all([loadFavoriteStudios(base.source.endpoint), loadOwnedKeys()]).then(function (r) {
          var studios = r[0], ownedKeys = r[1];
          if (!studios.length) {
            var emptyEntry = { sinceIsoDate: base.since, fetchedAt: Date.now(), scenes: [] };
            cacheWrite(host, "studios", base.since, []);
            return buildStudio(base, emptyEntry, "network");
          }
          var ids = studios.map(function (s) { return s.stashId; });
          var t0 = Date.now();
          return fetchStudioScenes(box, ids, base.since, opts.prio).then(function (scenes) {
            if (scenes == null) throw failOf(host, t0);
            cacheWrite(host, "studios", base.since, scenes);
            return buildStudio(base, { sinceIsoDate: base.since, fetchedAt: Date.now(), scenes: scenes, ownedKeys: ownedKeys, studios: studios }, "network");
          });
        });
      }
      function legacy() {
        if (opts.force) return fetchFresh();
        return cacheReadAsync(host, "studios", base.since).then(function (fresh) {
          if (fresh) return buildStudio(base, fresh, "fresh");
          // 这一条以前没有 SWR：缓存一旦不命中就直接空等网络（实测 6s 空白）。
          // 陈旧读忽略 since —— 换了回看窗口时先出旧窗口的数据，后台刷新回来再纠正。
          return cacheReadStaleAsync(host, "studios").then(function (stale) {
            if (stale) {
              return buildStudio(base, stale, "stale").then(function (res) {
                res.refresh = bgRefresh(function () { return fetchFresh(); });
                return res;
              });
            }
            return fetchFresh();
          });
        });
      }
      // TPDB 也走服务端镜像（2026-12-12 §13：py 侧已改成 REST 取数）；
      // 镜像不可用/取数失败时 ensureStudioMirror 会报 usable=false，下面先回读本机镜像，
      // 一份都没有才回落老路径（离线时同理，一次请求都不发）。
      return loadFavoriteStudios(base.source.endpoint).then(function (studios) {
        if (!studios.length) return legacy();
        // 本机工作室镜像：一份都没有才回落老路径（老路径才发源站查询）
        function mirror() {
          return readMirrorLocal(host, "studios", null, base.since).then(function (scenes) {
            if (!scenes || !scenes.length) return legacy();
            return buildStudio(base, { sinceIsoDate: base.since, fetchedAt: Date.now(),
                                       scenes: scenes }, "stale");
          });
        }
        if (isOffline()) return mirror();
        // ensureStudioMirror 报 usable=false 或直接抛（源站连不上 / 任务失败）都走本机镜像
        return ensureStudioMirror(base, studios, !!opts.force).then(function (st) {
          if (!st.usable) return mirror();
          return readStudioMirror(base).then(function (mir) {
            if (!mir) return mirror();
            return buildStudio(base, { sinceIsoDate: base.since, fetchedAt: Date.now(),
                                       mirrorAt: (mir.info && mir.info.generatedAt) || 0,
                                       scenes: mir.scenes, truncated: !!st.truncated }, "mirror");
          });
        }, mirror);
      }, function () { return legacy(); });
    });
  }

  function buildStudio(base, entry, fromCache) {
    var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: base.source.host };
    var studioByStashId = {};
    return Promise.all([loadFavoriteStudios(base.source.endpoint), loadOwnedKeys()]).then(function (r) {
      var studios = r[0], ownedKeys = r[1] || entry.ownedKeys || {};
      // stash_id 大小写两端不保证一致（stash_ids 端点数据 vs 场景 studio.id），
      // 键统一小写防止 localId/image 丢失
      studios.forEach(function (s) { studioByStashId[String(s.stashId).toLowerCase()] = s; });
      var today = SSD.localDateStr(new Date());
      var seenCode = {}, items = [], publishedItems = [], byStudio = {};
      var hiddenG = 0;   // 性别偏好剪掉的条数（口径提示条用）
      var codeDedupe = codeDedupeOn();
      (entry.scenes || []).forEach(function (sc) {
        if (!sc || !sc.studio) return;
        // 性别偏好（2026-11-28）：勾掉的性别先剪，再算「已拥有 / 番号去重」——
        // 否则被剪的场景会占住 seenCode，把同番号里符合偏好那条也一起吃掉。
        if (SSD.scenePassesGender && !SSD.scenePassesGender(sc, box.endpoint)) { hiddenG++; return; }
        var epKey = box.endpoint.toLowerCase() + ":" + String(sc.id).toLowerCase();
        if (ownedKeys[epKey]) return;
        if (sc.code) {
          var ck = "code:" + String(sc.code).trim().toLowerCase();
          if ((codeDedupe && ownedKeys[ck]) || seenCode[ck]) return;
          seenCode[ck] = true;
        }
        var item = shapeBoxItem(box, sc);
        var preview = isPreviewScene(sc);
        items.push(item);
        if (!preview) publishedItems.push(item);
        var stId = String(sc.studio.id);
        var g = byStudio[stId];
        if (!g) g = byStudio[stId] = {
          studio: studioByStashId[stId.toLowerCase()] || { name: sc.studio.name, stashId: stId },
          items: [], allItems: [], newest: "", allNewest: "",
        };
        g.allItems.push(item);
        if (!preview) g.items.push(item);
        if (sc.release_date && sc.release_date > g.allNewest) g.allNewest = sc.release_date;
        if (!preview && sc.release_date && sc.release_date > g.newest) g.newest = sc.release_date;
      });
      function byReleaseDesc(a, b) {
        return String((b.scene && b.scene.release_date) || "").localeCompare(String((a.scene && a.scene.release_date) || ""));
      }
      items.sort(byReleaseDesc);
      publishedItems.sort(byReleaseDesc);
      var groups = [];
      Object.keys(byStudio).forEach(function (k) {
        var g = byStudio[k];
        g.items.sort(byReleaseDesc);
        g.allItems.sort(byReleaseDesc);
        groups.push(g);
      });
      // 初始顺序按当前统计口径；开关切回来后 renderDrill 会再按当下口径排一次
      groups.sort(function (a, b) {
        var an = statItems(a).length, bn = statItems(b).length;
        if (bn !== an) return bn - an;
        return String(statNewest(b)).localeCompare(String(statNewest(a)));
      });
      // 总览模块用 overviewCapPerStudio()；工作室合并列表用
      // studioListCapPerStudio()（新增的 6 部硬限制）。全量与已发布各 cap 一次
      // —— 否则关闭统计时预告会占掉名额，已发布卡片反而变少。
      function capStudio(list, cap) {
        var n = {};
        return list.filter(function (it) {
          var stId2 = it.scene.studio ? String(it.scene.studio.id) : "";
          if (!stId2) return true;
          if ((n[stId2] || 0) >= cap) return false;
          n[stId2] = (n[stId2] || 0) + 1;
          return true;
        });
      }
      return {
        source: base.source, fetchedAt: entry.fetchedAt, fromCache: fromCache,
        mirrorAt: entry.mirrorAt || 0,
        studioCount: studios.length,
        items: capStudio(items, overviewCapPerStudio()),
        publishedItems: capStudio(publishedItems, overviewCapPerStudio()),
        // 合并列表的 6 部视图：按工作室硬截断，chips 仍用 groups 的全量新作品数
        listItems: capStudio(items, studioListCapPerStudio()),
        listPublishedItems: capStudio(publishedItems, studioListCapPerStudio()),
        // 钻取/详情与页头并集始终全量，不受列表/总览上限截断
        allItems: items, allPublishedItems: publishedItems,
        groups: groups,
        hiddenByGender: hiddenG,
        // 源侧触顶（工作室查询 400 条上限）：详情底部加一行说明
        studioTruncated: !!entry.truncated,
        cacheTrim: fromCache === "network" ? null : cacheTrimOf(entry),
      };
    });
  }

  // 发现演员·热门演员榜（§3.5 子源 2；共同出演子源在 P4 由 latest 数据派生）
  function getTrendingPerformers(opts) {
    opts = opts || {};
    return resolveBase().then(function (base) {
      var host = base.source.host;
      var prefs = dpPrefs();
      var genders = genderFilterPrefs(prefs);
      // 缓存存的是「已按偏好筛过」的榜单，所以性别集合必须进 key（用户 2026-11-28）：
      // 换偏好 → 换 key → 自然 miss 重取，切回来还能命中各自那份。
      var gSig = genders.slice().sort().join(",");
      var tpKey = LS_PREFIX + host + ":trendingPerf.g:" + gSig;
      var box = { name: base.source.name, endpoint: base.source.endpoint, apiKey: base.source.apiKey, host: host };
      // 缓存进 IDB（2026-12-02 统一口径）；旧版固定 key（没有性别集合）顺手删掉
      if (!opts.force) {
        try { localStorage.removeItem(LS_PREFIX + host + ":trendingPerf.v1"); } catch (_) {}
        return idbJsonGet(tpKey, TRENDING_PERF_CACHE_TTL_MS, host, "trendingPerf").then(function (e) {
          // v2：缓存条数 24 → 30（补位窗口）。旧缓存只有 24 条，判 miss 重取一次
          if (e && e.v === 2 && Array.isArray(e.performers)) {
            // 旧缓存可能没有 degraded 字段：TPDB 一律归一为 degraded
            var deg = SSD.isTPDBBox({ endpoint: base.source.endpoint }) ? true : e.degraded;
            // fetchedAt 必须带出来（2026-12-10）：刷新收尾按 _dp.dsAt[k] >= lastRefreshAt
            // 判「这一集落地没有」，缺了它 trendingPerf 永远算没落地 → 每轮刷新都报「刷新失败」
            return { source: base.source, fetchedAt: e.fetchedAt || 0, fromCache: "fresh", performers: e.performers, degraded: deg };
          }
          return fetchAndCache();
        });
      }
      return fetchAndCache();
      function fetchAndCache() {
        return fetchTrendingPerformers(box, opts.perPage || 30, genders, opts.prio).then(function (r) {
          idbJsonPut(tpKey, host, "trendingPerf",
            { v: 2, fetchedAt: Date.now(), performers: r.performers, degraded: r.degraded });
          return { source: base.source, fetchedAt: Date.now(), fromCache: "network", performers: r.performers, degraded: r.degraded };
        });
      }
    });
  }

  // 刷新入口（刷新按钮）：清缓存 + 重拉（P4 接线）。
  // 本地 memo（linked/owned/收藏工作室）一并失效——会话内收藏了新工作室、
  // 或库变动后点刷新，工作室模块才不会继续读到旧 memo（空收藏）。
  function refreshAll() {
    // 新一轮 = 新的 TPDB 请求备忘：上一轮的 URL 结果不能带过来（窗口/关注可能已变）
    try { if (SSD.tpdbMemoReset) SSD.tpdbMemoReset(); } catch (_) {}
    // 先丢配置缓存：用户点了刷新就是要按当前插件设置重来（改了回看窗口 /
    // 默认源 / 加了新 box 之后，不该读到 30s 内的旧配置）。
    try { if (SSD.clearConfigCache) SSD.clearConfigCache(); } catch (_) {}
    // 源列表也属于「配置」：刷新按当前配置重读一次（Stash 里加了/删了 box 之后
    // 不必重载页面）。与 resolveBase 共用 getStashBoxes 的缓存与在途请求，不多发
    // 一枪；只填 `_dp.boxes` 再同步下拉，不整页重建 —— 刷新中途重建会把滚动拽走。
    // 计数一起重置：启动时源列表读失败两次后，刷新必须能重新尝试（2026-12-10）。
    _srcListTries = 0;
    try {
      SSD.getStashBoxes().then(function (list) {
        if (list && list.length) { _dp.boxes = list; syncSourceSelect(); }
      }).catch(function () {});
    } catch (_) {}
    return resolveBase().then(function (base) {
      // 主刷新 = 「现在补一次新增」，不是「重建镜像」（2026-12-12 用户口径）：
      // 以前这里会把本机块全删，下一次 pull 就得整窗重新下载，
      // 跟设置页的「重建本源镜像」功能上趋同了，还白付几十 MB 流量。
      // 现在只清 12h 场景缓存（热门/累计热度这类不进镜像的数据集必须重取），
      // 镜像块一块不动：sync_fetch 走 incr，pull 按 catalog 只拉变化的块。
      return cacheInvalidate(base.source.host).then(function () {
        invalidateLocalMemos();
        // 图片失败负缓存也要清：网络波动时的失败记录会让重建的卡片直接跳过封面，
        // 只清数据缓存的话刷新后封面照样空着（用户 2026-10-31）
        try { if (SSD.clearAllImgFail) SSD.clearAllImgFail(); } catch (_) {}
        return base;
      });
    });
  }

  // 控制台 / 探针入口（2026-12-12 收口）：只留仍在用的五个 ——
  // getDiscoverData / getTrendingData 是 stash-testkit 里 probe_*.js 的数据层兜底断言要用的，
  // 其余早前 P2 阶段挂出来的 getStudioData / getTrendingPerformers / refreshAll /
  // invalidateLocalMemos / sweepOrphanCaches / prefs 全仓零引用，已删除；
  // 要临时看别的东西，用 SSD.runPluginOp 直接打 py。
  SSD.dp = {
    getDiscoverData: getDiscoverData,
    getTrendingData: getTrendingData,
    openLocalPerformer: openLocalPerformer,
    // 增量镜像的两个手操入口（控制台可调，设置页「重建本源镜像」也走这里）
    syncInfo: function () { return (SSD.sync && SSD.sync.stats) ? SSD.sync.stats() : Promise.resolve(null); },
    syncRebuild: function () {
      // 离线不做：断网时重建必然失败，别让用户白等（同 doRefresh 的闸）
      if (isOffline()) {
        return Promise.reject(new Error(tc("已离线：无法重建镜像",
                                           "Offline: cannot rebuild the mirror")));
      }
      return resolveBase().then(function (base) {
        var host = base.source.host;
        var days = syncWindowDays();
        // 顺序（2026-12-12 弱网实测）：先让服务端整份重建，两步都成功后才按新
        // catalog 重拉本机块；任一步失败本机镜像一块不动（先清后拉会在失败时把
        // 镜像清空且补不回来，实测 11 块 → 0）。
        return SSD.runPluginOp({ mode: "sync_fetch", host: host, syncMode: "full",
                                 windowDays: days })
          .then(function (r) {
            var src = (r && r.sources && r.sources[0]) || null;
            // 源站这一轮没取成（ok:false）：服务端镜像没变，别动本机那份
            if (src && src.ok === false) {
              throw new Error(tc("源站取数失败：" + String(src.error || ""),
                                 "Source fetch failed: " + String(src.error || "")));
            }
            return r;
          })
          .then(function () {
            // 工作室那份也一起重建：没有收藏工作室时 py 侧回 skipped，不会白跑查询
            return SSD.runPluginOp({ mode: "sync_fetch", host: host, scope: "studios",
                                     syncMode: "full", windowDays: days })
              .catch(function () { return null; });
          })
          .then(function () {
            // 服务端已整份重建，本机只需按 catalog 的块哈希整份重拉（full）；
            // 这里不清本机块 —— 清完到拉回之间是空窗，且 studios 那份会一起被删掉。
            return readSyncScenes(base, null, { full: true });
          });
      });
    },
  };

  // 加入库事件 → 本地 memo 失效（缓存里场景仍含已拥有项，但 filterPipeline
  // 用的是新鲜 ownedKeys，下次 buildResult 会正确排除；场景缓存 12h 自然轮转）
  window.addEventListener(SSD.SCENE_SAVED_EVENT, invalidateLocalMemos);

  // 忽略记录变化（本页弹窗忽略 / 撤销 / 管理页恢复）→ 用缓存重跑 filterPipeline。
  // 不重新请求 box：被忽略的场景本来就还在缓存里，剪枝发生在管线里。
  window.addEventListener("ssd:ignore-changed", function () {
    try { if (SSD.dpIgnore) SSD.dpIgnore.reload(); } catch (_) {}
    try { ignViewInvalidate(); } catch (_) {}   // 名单变了，管理页那块要重取
    // 手里有上次的原始场景（buildResult 的 raw）就在本地重跑管线：零请求、同步完成、
    // 不会把模块打回骨架。以前是无条件 `_dp.d = {}` + ensureData，等于整页重画一次，
    // 启动时 adopt 忽略名单会派发这个事件 → 用户看到「有 → 空(加载中…) → 有」（2026-12-12）。
    var keys = viewDataKeysWithHeader(_dp.view);
    if (rebuildFromRaw(keys)) { render(); return; }
    // 实在没有原始数据：只清没有 raw 的那几集，不要连累已经画好的模块
    var rest = keys.filter(function (k) { return !(_dp.d[k] && _dp.d[k].raw); });
    rest.forEach(function (k) { delete _dp.d[k]; delete _dp.err[k]; });
    if (rest.length) ensureData(rest);
    render();
  });

  // 忽略名单变化时用上次的原始场景在本地重跑一遍管线。raw 是 filterPipeline 之前的
  // 全量场景，所以剪枝结果跟重新取数一致（被忽略的场景本来就还在缓存里）。
  // 返回 true 表示本屏有数据在本地重跑过了，调用方不必再发请求。
  function rebuildFromRaw(keys) {
    var done = false;
    (keys || []).forEach(function (k) {
      var d = _dp.d[k], raw = d && d.raw;
      if (!d || !raw) return;
      var base = { source: d.source, since: d.since, previewCutoff: d.previewCutoff,
                   recentDays: d.recentDays, previewDays: d.previewDays };
      _dp.d[k] = buildResult(base, { scenes: raw.scenes, linked: d.linked,
                                     ownedKeys: raw.ownedKeys, fetchedAt: d.fetchedAt,
                                     mirrorAt: d.mirrorAt }, d.fromCache);
      if (k === "latest") _dp.followSeq = null;   // 关注序列的信号要重算
      done = true;
    });
    return done;
  }


  // ═══ 页面状态 + 关注/已读 store + 视图机（设计文档 §3/§6/§8）════════════
  var _dp = {
    view: "overview", // overview|follow|latest|trending|preview|performers|studios|settings|perfFilter|studioFilter
    d: {},            // 数据集缓存: latest(=getDiscoverData) trending studios trendingPerf
    err: {},          // 数据集错误（重试可清）
    // 手动/静默刷新失败、手里还有旧数据的数据集（2026-12-02）：数据保留、模块常驻
    // 降暗 + 页头「刷新失败」，直到这一集成功或重开页面（缓存已在开刷时清掉）。
    // 以前是失败即 delete _dp.d[k]，但 DOM 不会当场重绘 —— 结果是「数据没了、卡片
    // 还亮着可点」，看着像刚刷新过，切个视图又突然全空。
    stale: {},
    loading: {},      // 数据集加载中标记
    progress: null,   // latest 拉取进度 {done,total}（4a，仅加载态文案）
    // 镜像真正生成的时间（catalog.generatedAt，毫秒）：页头显示的是这个 ——
    // 「刚拿到」和「数据刚生成」是两回事，重载页面不该显示「刚刚更新」（2026-12-12）
    dataAt: {},
    displayAt: 0,
    search: "", page: 1,
    previewSort: "date-asc", // 预告的会话内排序（重开页面回到发布日期升序）
    popSort: "hot", // 热门 / 累计热度的会话内排序（重开页面回到原榜顺序）
    // 标签筛选（K1）：与搜索框同口径，只筛本地已拉到的数据；tagBase 是
    // 「搜索排序之后、标签之前」的那批，标签面板拿它算每个标签的条数
    tags: null,       // TF.newRules()：inc/exc/all
    tagUi: null,      // TF.newUi()：面板开合/搜索词/焦点/滚动
    tagBase: [],      // 本帧的 [{sc, ...}]，只在 render 里填
    boxes: [],        // 已配置 stash-box（数据源下拉）
    // 最近一次读到的 yml 插件设置（resolveBase 落一份）：设置面板在数据集还没
    // 就绪时靠它按 preferredBox 回显，避免闪成「第一个源」
    yml: null,
    refreshing: false,
    // 本轮刷新的进度与结果（页头文案 + 模块降暗都读这三个）
    refreshKeys: [],     // 本轮要重取的数据集：四族主数据集 + 当前视图的次级榜单
    refreshPending: null, // 还没落地的数据集标记；null = 不在刷新中
    refreshNote: null,   // 页头后缀 { text, until, fail }
    // 首屏/切视图的加载态（用户 2026-12-02）：刷新那套 refreshing 只在点按钮时才置，
    // 首次安装或旧版本升上来缓存全冷时页头是空白的。这里按「当前视图依赖」单独记账：
    // booting 里是还没落地的数据集，bootTotal 是本轮依赖数（页头写「加载中 n/N」）
    booting: {},
    bootTotal: 0,
    dsAt: {},          // 各数据集自己的 fetchedAt；整视图就绪才并进 fetchedAt
    followOpenKey: null, // 关注分组展开态（会话级；单一 key = 手风琴，最多展开一位）
    // 关注页分组顺序快照（用户 2026-12-02）：读完一组不该当场沉底 —— 那会把正在
    // 看的分组从视窗里换走。快照在「重新取数 / 重进关注页 / 全部已读 / 关注变动」
    // 时清空重排，读状态变化只就地改数字（paintFollowCounts）
    followSeq: null,
    perfGroup: null,  // 演员过滤视图：actorsWithNew 分组引用
    perfFrom: null,   // 进入演员过滤视图前的来源视图（返回按钮回到这里）
    studioGroup: null, // 工作室过滤视图：studio 分组引用
    csize: 1,         // 场景卡档位 0 紧凑 / 1 标准 / 2 大（只作用于场景网格）
    // 多选（§8）：items 保存选中条目（保持点选顺序），keys 是 "endpoint:id" 映射。
    // 只放当前页 —— 翻页控件在多选态是隐藏的，跨页选择无从发生。
    sel: { on: false, keys: {}, items: [], busy: false },
    refs: {},         // chrome 元素引用（head/tabs/toolbar/content）
  };

  // 回归 O1：写失败至少要看见一次，否则「改完刷新又变回旧的」永远查不到原因
  var _prefsWarned = false;

  function dpSetPrefs(patch) {
    try {
      var p = dpPrefs();
      var changed = {};
      Object.keys(patch || {}).forEach(function (k) {
        // 值没变就不上传：进页面时会把服务端那份回写镜像，逐键比过后只传真正
        // 变的字段；否则每次开页都白写一次 meta-prefs.json（rev 还会乱跳）
        if (JSON.stringify(p[k]) !== JSON.stringify(patch[k])) changed[k] = patch[k];
        p[k] = patch[k];
      });
      localStorage.setItem(LS_PREFIX + "prefs", JSON.stringify(p));
      // 跨设备（2026-12-02）：本机先落（即时生效）+ 服务器整份写，失败会 toast。
      // 不能等服务器回来再改 UI —— 列表过滤/取数是同步读这份的。
      try {
        if (SSD.dpSharedPrefs && Object.keys(changed).length) {
          SSD.dpSharedPrefs.patch({ prefs: changed });
        }
      } catch (_) {}
      return true;
    } catch (err) {
      // 配额满时 setItem 抛 QuotaExceededError：以前静默吞掉，用户以为改了，
      // 一刷新就回到旧值（论坛反馈「选完 TPDB 切不回来」的候选原因）
      console.warn("[SSD] prefs write failed:", err);
      if (!_prefsWarned) {
        _prefsWarned = true;
        try {
          SSD.toast(tc("设置未能保存：浏览器存储写不进去（可能已满），这次修改刷新后会丢失",
            "Setting not saved — browser storage rejected the write (it may be full). This change is lost on reload."),
            { duration: 8000 });
        } catch (_) {}
      }
      return false;
    }
  }

  // ── 关注 store（§6.1 轻量订阅，localStorage；P5 补轮询/收藏导入）────────
  var FOLLOW_KEY = "SSD:dp:follow.v1";
  var READ_KEY = "SSD:dp:read.v1";
  // 已读过期必须晚于回看窗口：窗口内读过的场景若按 7 天清掉，会重新变未读
  // （用户 2026-11-06）。取「窗口 + 7 天」作缓冲；窗口设为不限（0）时给 10 年
  // —— 等于不过期（场景始终在数据集里），但留个上限防 marks 无限增长。
  var READ_TTL_MIN_MS = 7 * 24 * 3600 * 1000;
  function readTtlMs() {
    var days = dpRecentDays();
    if (!days) return 3650 * 24 * 3600 * 1000;
    return Math.max(READ_TTL_MIN_MS, (days + 7) * 24 * 3600 * 1000);
  }

  function followStore() {
    var raw;
    try { raw = localStorage.getItem(FOLLOW_KEY); } catch (_) { return { performers: {} }; }
    if (!raw) return { performers: {} };
    try {
      var o = JSON.parse(raw);
      return (o && typeof o === "object" && o.performers) ? o : { performers: {} };
    } catch (err) {
      purgeBadKey(FOLLOW_KEY, raw, "follow json");
      return { performers: {} };
    }
  }

  // ── 共享元数据通道（plugin-data/stashDiscover/meta-*.json）───────────────
  // 关注名单以前只在本机 localStorage：换设备、换浏览器就没了（论坛 #63）。
  // 四份分开存、各自带 rev。写一律「先服务器、成功后再落本地」，失败当场报错；
  // 不做离线队列、不做后台重试 —— 「看着成功其实没写」比慢一点糟得多。
  // 客户端本体在主 JS（SSD.dpMeta）：忽略按钮在原生场景页也会用，那边没加载
  // 本模块也得能写。这里只做转发，rev 表是同一张。
  // 只存两种语言的原文，用到时再 tc —— 这里写成 tc(...) 会在模块加载那一刻就把语言
  // 定死，结果中文提示里嵌进英文名（「另一台设备刚改过Follow」，用户 2026-12-02 撞到）
  var META_LABEL = {
    follow: ["关注", "Follow"], ignore: ["忽略", "Ignore"],
    gender: ["性别偏好", "Gender filter"], read: ["已读记录", "Read marks"],
  };
  function metaLabel(name) {
    var pair = META_LABEL[name];
    return pair ? tc(pair[0], pair[1]) : name;
  }

  function metaGet(name) { return SSD.dpMeta.get(name); }
  // 已读/设置这类小请求 15 秒就够；关注与说明类写入仍沿用主模块默认的 30 秒。
  var META_SHORT_TIMEOUT = 15000;
  function metaPut(name, data, timeoutMs) { return SSD.dpMeta.put(name, data, timeoutMs); }
  function metaPatch(name, patch, timeoutMs) { return SSD.dpMeta.patch(name, patch, timeoutMs); }
  function metaReload(name) { return SSD.dpMeta.reload(name); }
  function metaSetRev(name, rev) { SSD.dpMeta.setRev(name, rev); }
  function metaFailToast(name, r) {
    SSD.toast(tc(metaLabel(name) + "没能保存：" + ((r && r.error) || "未知原因") + "（这次修改没有生效）",
      metaLabel(name) + " was not saved: " + ((r && r.error) || "unknown") + " — the change did not apply"),
      { duration: 8000 });
  }
  function metaStaleToast(name) {
    SSD.toast(tc("另一台设备刚改过" + metaLabel(name) + "，已同步最新版本，请再操作一次",
      "Another device just changed " + metaLabel(name) + " — synced the latest, please try again"),
      { duration: 7000 });
  }

  // 性别偏好同样走共享通道：服务端有就用服务端的，没有才把本机这份传上去。
  function genderBootstrap() {
    return metaGet("gender").then(function (r) {
      if (!r) return;
      metaSetRev("gender", r.rev);
      var arr = r.data && r.data.filter;
      if (Array.isArray(arr) && arr.length) {
        var ok = arr.filter(isValidGender);
        if (ok.length) {
          try { dpSetPrefs({ genderFilter: ok }); } catch (_) {}
          if (_dp.refs.page) { try { render(); } catch (_) {} }
        }
        return;
      }
      return metaPut("gender", { filter: genderFilterPrefs(dpPrefs()) }, META_SHORT_TIMEOUT)
        .then(function (w) { if (!w.ok) metaFailToast("gender", w); });
    }).catch(function (e) {
      SSD.toast(tc("性别偏好读取失败：" + ((e && e.message) || e), "Could not read the gender preference: " + ((e && e.message) || e)),
        { duration: 8000 });
    });
  }

  // 首次进页面：服务端有就以服务端为准；服务端为空才把本机这份传上去（一次性迁移）。
  function followBootstrap() {
    return metaGet("follow").then(function (r) {
      if (!r) return;
      metaSetRev("follow", r.rev);
      if (r.data && r.data.performers && Object.keys(r.data.performers).length) {
        try { localStorage.setItem(FOLLOW_KEY, JSON.stringify({ performers: r.data.performers })); } catch (_) {}
        if (_dp.refs.page) { try { render(); } catch (_) {} }
        return;
      }
      var local = followStore();
      if (!Object.keys(local.performers).length) return;
      return metaPut("follow", local).then(function (w) { if (!w.ok) metaFailToast("follow", w); });
    }).catch(function (e) {
      SSD.toast(tc("关注名单读取失败：" + ((e && e.message) || e), "Could not read the follow list: " + ((e && e.message) || e)),
        { duration: 8000 });
    });
  }
  // 忽略记录同理（论坛 #63 的同一套口径）：服务端有就以服务端为准，为空才把
  // 本机这份传上去（一次性迁移）。实现在主 JS（SSD.ignoreSync）—— 发现页关掉
  // 时演员页的发现 tab 也要用它，两处共用一份节流（5 分钟）。
  function ignoreBootstrap() {
    if (SSD.ignoreSync) return SSD.ignoreSync();
    return Promise.resolve();
  }

  function followList() {
    var out = [], m = followStore().performers;
    Object.keys(m).forEach(function (k) { out.push(m[k]); });
    out.sort(function (a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
    return out;
  }
  function followHas(stashId) { return !!followStore().performers[String(stashId)]; }
  // 关注/取消关注：先写服务器，成功才落本地并返回新状态（Promise<boolean>）。
  // 失败时不改本地、弹错误；stale 说明别的设备先改过 → 拉最新覆盖本地并让用户重来。
  function followToggle(meta) {
    var st = followStore(), k = String(meta.stashId);
    var next = { performers: {} };
    Object.keys(st.performers).forEach(function (kk) { next.performers[kk] = st.performers[kk]; });
    var on;
    if (next.performers[k]) { delete next.performers[k]; on = false; }
    else {
      next.performers[k] = {
        stashId: k, endpoint: meta.endpoint || "", name: meta.name || "",
        image: meta.image || null, localId: meta.localId || null, addedAt: Date.now(),
      };
      on = true;
    }
    return metaPut("follow", next).then(function (r) {
      if (r.ok) {
        try { localStorage.setItem(FOLLOW_KEY, JSON.stringify(next)); } catch (_) {}
        // 关注集合变了 = 分组集合变了，顺序快照作废（用户 2026-12-02）
        _dp.followSeq = null;
        return on;
      }
      if (r.stale) {
        return metaReload("follow").then(function (srv) {
          if (srv && srv.data && srv.data.performers) {
            try { localStorage.setItem(FOLLOW_KEY, JSON.stringify({ performers: srv.data.performers })); } catch (_) {}
          }
          metaStaleToast("follow");
          return followHas(k);
        });
      }
      metaFailToast("follow", r);
      return !on;          // 写失败 = 状态没变：把原状态还回去
    });
  }

  // ── 已读 store（§6.4 场景级：点开/加入库即消）────────────────────────────
  // 会话内缓存：readIs 会被列表渲染和未读计数按条调用，每次都 getItem + parse
  // 几百次纯属白费（就地刷新计数后调用量还会涨）。写入一律走 readMark，改的是
  // 同一个对象，不会读到旧值。
  var _readCache = null;
  // 过期清理必须挂在**读**路径上。以前只在 readMark 里清 —— 于是一批「7 天前
  // 读过的」记录会一直算已读，角标和关注页都少报，直到用户又点开任意一条（触发
  // readMark）才一次性删掉过期项、计数突然跳回真实值（用户 2026-11-06 线上：
  // 打开 Stash 只显示 1 个未读，点开一条场景再关掉弹窗才变成 33）。
  function pruneRead(st) {
    var now = Date.now(), ttl = readTtlMs(), dirty = false;
    Object.keys(st.marks).forEach(function (k) {
      if (now - st.marks[k] > ttl) { delete st.marks[k]; dirty = true; }
    });
    return dirty;
  }
  function readStore() {
    if (_readCache) return _readCache;
    var raw = null;
    try { raw = localStorage.getItem(READ_KEY); } catch (_) { raw = null; }
    if (!raw) { _readCache = { marks: {} }; return _readCache; }
    try {
      var o = JSON.parse(raw);
      _readCache = (o && typeof o === "object" && o.marks) ? o : { marks: {} };
    } catch (err) {
      purgeBadKey(READ_KEY, raw, "read marks json");
      _readCache = { marks: {} };
    }
    if (pruneRead(_readCache)) {
      try { localStorage.setItem(READ_KEY, JSON.stringify(_readCache)); } catch (_) {}
    }
    return _readCache;
  }
  function sceneKey(endpoint, sceneId) { return String(endpoint).toLowerCase() + ":" + String(sceneId).toLowerCase(); }
  function readIs(endpoint, sceneId) { return !!readStore().marks[sceneKey(endpoint, sceneId)]; }

  // ── 已读记录：批量提交（2026-12-01）──────────────────────────────────────
  // 这是全插件最热的一条写路径：快速翻场景时一秒能标十几条，逐条写服务器
  // 既慢又会自己撞 rev。所以内存先记、攒起来提交：
  //   · 触发点 —— 弹窗关闭、切视图、pagehide，外加 1.5 秒静默兜底
  //   · 传输 —— 只发这一批新增（meta_patch），服务端与旧 marks 合并；不再每次
  //     重传整份已读表（2026-12-04）
  //   · 失败 —— 整批当场作废（内存与本地镜像都撤掉），只弹一次提示带「重试」；
  //     除此之外任何触发点都不会再发这一批，页面重开也不补传（用户 2026-12-01 定：
  //     失败就是失败，让用户自己判断要不要点重试，不做「过一会儿偷偷写进去」）
  //   · stale —— 别的设备先写过：并集后在同一批里再提交一次（这是并发冲突，
  //     不是失败重试；只重来一次，再失败就走失败路径）
  var READ_FLUSH_MS = 1500;
  var _readDirty = false, _readBatch = {}, _readTimer = 0, _readFailed = null;
  var _readChain = Promise.resolve();

  function readFlushSoon() {
    if (_readTimer) return;
    _readTimer = setTimeout(function () { _readTimer = 0; readFlush(); }, READ_FLUSH_MS);
  }

  // 失败原因说人话：用户要看见「超时 / 文件占用」这种能自己判断的原因
  function readFailReason(w) {
    var e = String((w && w.error) || "");
    if (/timeout|timed out|超时|aborted|AbortError/i.test(e)) {
      return tc("请求超时，服务器没有响应", "the request timed out");
    }
    if (/winerror 32|winerror 33|EBUSY|ETXTBSY|占用|busy|locked/i.test(e)) {
      return tc("服务器上的文件被占用，写入被拒绝", "the file on the server is locked");
    }
    if (/winerror 5\b|EACCES|EPERM|permission|denied|写权限/i.test(e)) {
      return tc("服务器上的文件没有写权限", "the server refused the write (permission)");
    }
    return e || tc("服务器没有响应", "no response from the server");
  }

  // 撤掉这批标记（服务端没写上，本机也不该留着 —— 留着就等于下次悄悄补传）
  function dropReadBatch(batch) {
    var st = readStore();
    Object.keys(batch).forEach(function (k) {
      if (st.marks[k] === batch[k]) delete st.marks[k];
    });
    _readCache = st;
    try { localStorage.setItem(READ_KEY, JSON.stringify(st)); } catch (_) {}
  }

  function retryReadBatch() {
    var batch = _readFailed;
    if (!batch) return;
    _readFailed = null;
    var st = readStore();
    Object.keys(batch).forEach(function (k) { st.marks[k] = batch[k]; _readBatch[k] = batch[k]; });
    _readCache = st;
    _readDirty = true;
    readFlush();
  }

  // allowStale：stale 只重来一次，避免服务端一直被别人抢先时死循环
  function submitRead(batch, allowStale) {
    var st = readStore();
    return metaPatch("read", {
      add: batch,
      cut: Date.now() - readTtlMs(),
    }, META_SHORT_TIMEOUT).then(function (w) {
      if (w && w.ok) {
        _readFailed = null;
        _readDirty = Object.keys(_readBatch).length > 0;   // 提交期间又标了新的
        try { localStorage.setItem(READ_KEY, JSON.stringify(st)); } catch (_) {}
        if (_readDirty) readFlushSoon();
        return true;
      }
      if (w && w.stale && allowStale) {
        // 别的设备先写过：把它那份并进来，再带新 rev 重发本批（只重来一次）
        var sm = (w.data && w.data.marks) || {};
        var merged = Object.assign({}, sm);
        Object.keys(st.marks).forEach(function (k) {
          if (!merged[k] || st.marks[k] > merged[k]) merged[k] = st.marks[k];
        });
        st.marks = merged;
        _readCache = st;
        return submitRead(batch, false);
      }
      dropReadBatch(batch);
      _readFailed = batch;
      _readDirty = Object.keys(_readBatch).length > 0;
      if (_readDirty) readFlushSoon();
      SSD.toast(tc("已读记录没能保存：" + readFailReason(w),
                   "Read marks were not saved: " + readFailReason(w)),
        { duration: 8000, actionText: tc("重试", "Retry"), onAction: retryReadBatch });
      return false;
    });
  }

  function readFlush() {
    if (_readTimer) { clearTimeout(_readTimer); _readTimer = 0; }
    if (!_readDirty) return _readChain;
    _readChain = _readChain.then(function () {
      if (!_readDirty) return;
      // 快照当前这批：提交期间新标的进 _readBatch，成功后按它判要不要再来一次
      var batch = _readBatch;
      _readBatch = {};
      _readDirty = false;
      if (!Object.keys(batch).length) return;
      return submitRead(batch, true);
    }).catch(function (e) {
      // 走到这里是提交前的同步异常（metaPatch 自己的失败已经在 submitRead 里处理）
      _readFailed = null;
      var m = String((e && e.message) || e);
      SSD.toast(tc("已读记录没能保存：" + (isNetErr(m) ? "连不上服务端" : m),
                   "Read marks were not saved: " +
                   (isNetErr(m) ? "server unreachable" : m)),
        { duration: 8000 });
    });
    return _readChain;
  }

  function readMark(endpoint, sceneId) {
    var st = readStore(), now = Date.now();
    var k = sceneKey(endpoint, sceneId);
    st.marks[k] = now;
    _readBatch[k] = now;
    _readDirty = true;
    pruneRead(st);   // 顺手清过期项（§6.4 兜底）
    readFlushSoon();
  }
  function readMarkAll(pairs) {
    pairs.forEach(function (p) { readMark(p[0], p[1]); });
    readFlush();     // 批量标记（一键已读/整组翻完）一次提交，不等 1.5 秒
  }

  // 场景弹窗在主 JS 里，关闭时用这个入口把攒着的已读记录提交掉
  SSD.dpReadFlush = readFlush;
  // 离开页面/切到后台也别把攒着的丢掉（异步请求发不完，但能发一条是一条）
  window.addEventListener("pagehide", function () { try { readFlush(); } catch (_) {} });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") { try { readFlush(); } catch (_) {} }
  });

  // 首次进页面：**服务端是唯一真相**（用户 2026-12-01 定：失败就丢、不补传）。
  // 服务端有数据就整份接管，本机多出来的那些不合并、不上传 —— 否则「失败了
  // 但下次打开页面又悄悄写进去」，那条错误提示就成了谎话。
  // 唯一例外是**升级迁移**：服务端文件从没写过（rev 0 且空），本机却有旧版
  // localStorage 的已读，说明这是这批数据第一次上服务器，上传一次并落一个
  // 一次性标记；此后无论成败都不再走这条路。
  var READ_SEEDED_KEY = "SSD:dp:read.seeded.v1";
  function readBootstrap() {
    return metaGet("read").then(function (r) {
      if (!r) return;
      metaSetRev("read", r.rev);
      var sm = (r.data && r.data.marks) || {};
      var local = readStore();
      var localKeys = Object.keys(local.marks || {});
      if (!Object.keys(sm).length && localKeys.length && !readSeeded()) {
        markReadSeeded();
        _readBatch = {};
        _readDirty = false;
        // 一次性迁移仍走整份 meta_put：老 localStorage 可能超过 patch 单批上限，
        // 而且这是唯一一次上传，不必为省流量拆批。
        metaPut("read", { marks: local.marks }, META_SHORT_TIMEOUT).then(function (w) {
          if (!w || !w.ok) {
            SSD.toast(tc("已读记录没能保存：" + readFailReason(w),
                         "Read marks were not saved: " + readFailReason(w)),
              { duration: 8000 });
          }
        });
        return;
      }
      if (localKeys.length && Object.keys(sm).length) {
        console.info("[SSD] read: server wins, dropped " + localKeys.length + " local mark(s)");
      }
      _readCache = { marks: Object.assign({}, sm) };
      _readBatch = {};
      _readDirty = false;
      try { localStorage.setItem(READ_KEY, JSON.stringify(_readCache)); } catch (_) {}
      if (_dp.refs.page) { try { render(); } catch (_) {} }
    }).catch(function (e) {
      // 通道连不上时 fetch 只给 "Failed to fetch"，别把原文抛给人看（2026-12-12）
      var m = String((e && e.message) || e);
      SSD.toast(tc("已读记录读取失败：" + (isNetErr(m) ? "连不上服务端" : m),
                   "Could not read the read marks: " +
                   (isNetErr(m) ? "server unreachable" : m)),
        { duration: 8000 });
    });
  }
  function readSeeded() {
    try { return localStorage.getItem(READ_SEEDED_KEY) === "1"; } catch (_) { return true; }
  }
  function markReadSeeded() {
    try { localStorage.setItem(READ_SEEDED_KEY, "1"); } catch (_) {}
  }

  // 关注侧未读场景的 key 集合（2026-12-03）：关注页 / 最新-预告 / 总览默认视图
  // 用它画「关注演员未读」红框；总览最新与最新-已发布切到「未读场景」排序时，
  // 改用场景级未读口径把未关注演员的未读也标出来。按关注演员的 notifyItems
  // 建集合，判定口径与 computeUnread() 完全一致；视图重绘时只建一次，卡片逐张查。
  function followUnreadKeys() {
    var out = Object.create(null), d = _dp.d.latest;
    if (!d) return out;
    var m = followStore().performers;
    if (!Object.keys(m).length) return out;
    (d.actorsWithNew || []).forEach(function (g) {
      if (!m[String(g.performer.stashId)]) return;
      notifyItems(g).forEach(function (it) {
        if (!readIs(it.endpoint, it.scene.id)) out[sceneKey(it.endpoint, it.scene.id)] = 1;
      });
    });
    return out;
  }
  // 未读数（关注演员的新场景 − 已读）→ "ssd:unread-changed"（§10：导航角标
  // 与本页 follow tab 红点都监听该事件；P5 轮询复用同一事件流）
  // 注意这里保留「按演员分组逐条累加」的旧口径：同一部片有两位关注演员时，
  // 两个分组都会各算一次；followUnreadKeys() 是去重集合，只用于卡片红框。
  function computeUnread() {
    var d = _dp.d.latest;
    if (!d) return 0;
    var m = followStore().performers;
    if (!Object.keys(m).length) return 0;
    var n = 0;
    (d.actorsWithNew || []).forEach(function (g) {
      if (!m[String(g.performer.stashId)]) return;
      n += groupUnreadCount(g);
    });
    return n;
  }
  function emitUnread() {
    var n = computeUnread();
    // 持久化轮询同款缓存（unread.v1）：主 JS 导航角标硬刷新后用它恢复初值。
    // v = 计数口径版本，主 JS 的 DP_UNREAD_V 必须同步 —— 口径改过而缓存还是旧
    // 数字时，靠版本号让启动轮询跳过 6h 节流、立刻重算一次。
    try { localStorage.setItem("SSD:dp:unread.v1", JSON.stringify({ n: n, at: Date.now(), v: 3 })); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent("ssd:unread-changed", { detail: n })); } catch (_) {}
    try { paintUnreadMarks(); } catch (_) {}
  }

  // 关注页两处未读数字就地刷新（用户 2026-11-01）：顶部「N 位关注 · N 部未读」和
  // 每个分组头的「N 部新作品 · N 部未读」。点卡与弹窗翻条都不 render()（用户
  // 2026-12-02）：重建会把弹窗箭头手里握着的卡片节点换掉，红框就摘在游离节点上。
  // 只改文本、不重排分组：顺序由 _dp.followSeq 快照冻住，等下次显式动作（重进页 /
  // 刷新 / 全部已读）才重排。未读归零时「全部已读」按钮也在这里收起。
  function paintFollowCounts() {
    var host = _dp.refs.content;
    if (!host || _dp.view !== "follow") return;
    var d = _dp.d.latest;
    if (!d) return;
    var byStash = {};
    (d.actorsWithNew || []).forEach(function (g) { byStash[String(g.performer.stashId)] = g; });
    var grps = host.querySelectorAll(".ssd-dp-fgrp");
    if (!grps.length) return;
    var unreadTotal = 0;
    for (var i = 0; i < grps.length; i++) {
      var g = byStash[grps[i].getAttribute("data-stash-id")];
      if (!g) continue;
      var unread = groupUnreadCount(g);
      unreadTotal += unread;
      var sub = grps[i].querySelector(".ssd-dp-mini-sub");
      if (!sub) continue;
      sub.textContent = followSubText(g, unread);
      if (unread) sub.classList.add("has-unread"); else sub.classList.remove("has-unread");
    }
    // 每个关注演员都有一个分组（没有新作品也会建），所以分组数就是顶部的「位关注」
    var pcount = host.querySelector(".ssd-dp-pcount");
    if (pcount) {
      pcount.textContent = tc(grps.length + " 位关注 · " + unreadTotal + " 部未读",
        grps.length + " followed · " + unreadTotal + " unread");
    }
    // 「全部已读」常驻 DOM，未读归零就收起（不重渲染也得当场变）
    var allBtn = host.querySelector(".ssd-dp-followbar .ssd-dp-btn.primary");
    if (allBtn) allBtn.style.display = unreadTotal > 0 ? "" : "none";
  }

  // 点开场景即已读，但不重建当前视图（保弹窗/横滑的卡片节点）。演员角标
  // 和工作室 chip 的未读态在这里就地刷；数据还没到时直接跳过，等 render()。
  function paintUnreadMarks() {
    var host = _dp.refs.content;
    if (!host) return;
    var d = _dp.d.latest;
    if (d) {
      var byStash = {};
      (d.actorsWithNew || []).forEach(function (g) {
        byStash[String(g.performer.stashId)] = g;
      });
      var cards = host.querySelectorAll(".ssd-dp-mini[data-new-badge]");
      for (var i = 0; i < cards.length; i++) {
        var g = byStash[cards[i].getAttribute("data-stash-id")];
        if (!g) continue;
        var b = cards[i].querySelector(".ssd-dp-mini-badge[data-new-badge]");
        if (b) b.classList.toggle("is-read", groupUnreadCount(g) === 0);
      }
    }
    var ds = _dp.d.studios;
    if (!ds || !ds.groups) return;
    var byStudio = {};
    ds.groups.forEach(function (g) {
      var sid = g.studio && g.studio.stashId;
      if (sid != null && sid !== "") byStudio[String(sid)] = g;
    });
    var chips = host.querySelectorAll(".ssd-dp-grpchip[data-studio-id]");
    for (var j = 0; j < chips.length; j++) {
      var gg = byStudio[chips[j].getAttribute("data-studio-id")];
      if (!gg) continue;
      chips[j].classList.toggle("has-unread", groupUnreadCount(gg) > 0);
    }
  }

  // §6.2 收藏(❤)一键导入：库内 favorite 演员 → 关注列表。
  // 关注页是单源口径（只显示当前数据源的新作），导入同样只取**当前数据源**的
  // stash_id 关联，避免导入别源演员后关注页永远「回看期内暂无新作品」
  // （用户 2026-10-25 第七轮确认）。
  // 已关注的跳过（保留原 addedAt）。返回 {imported, skipped, noId, failed?}。
  // **写入必须走 metaPut（服务端权威）**：本机 localStorage 只是镜像，只写本地会被
  // 轮询前置的 dpFollowSyncOnce 用服务器旧名单盖回去 —— 表现就是「提示导入了 N 位，
  // 页面毫无变化」（论坛 #63 改服务端权威时漏掉的路径，2026-12-09 修）。
  function importFavoritesFromLibrary() {
    return resolveBase().then(function (base) {
      var srcEp = String(base.source.endpoint).toLowerCase();
      return SSD.callGQL(
        "query{findPerformers(performer_filter:{filter_favorites:true},filter:{per_page:-1}){performers{id name image_path stash_ids{endpoint stash_id}}}}"
      ).then(function (data) {
        var perfs = (((data || {}).findPerformers || {}).performers) || [];
        // 以传入名单为基线做增量合并（服务器 stale 后会拿最新名单再跑一遍）
        function plan(baseStore) {
          var next = { performers: {} };
          var src = (baseStore && baseStore.performers) || {};
          Object.keys(src).forEach(function (kk) { next.performers[kk] = src[kk]; });
          var imported = 0, skipped = 0, noId = 0;
          perfs.forEach(function (pf) {
            var ids = pf.stash_ids || [];
            var hit = null;
            for (var i = 0; i < ids.length; i++) {
              if (ids[i].stash_id && String(ids[i].endpoint).toLowerCase() === srcEp) { hit = ids[i]; break; }
            }
            if (!hit) { noId++; return; }
            var k = String(hit.stash_id);
            if (next.performers[k]) { skipped++; return; }
            next.performers[k] = {
              stashId: k, endpoint: hit.endpoint, name: pf.name || "",
              image: pf.image_path || null, localId: String(pf.id), addedAt: Date.now(),
            };
            imported++;
          });
          return { next: next, imported: imported, skipped: skipped, noId: noId };
        }
        // 先写服务器，成功才落本地；失败不谎报（本次修改没生效）
        function commit(p) {
          return metaPut("follow", p.next).then(function (r) {
            if (r.ok) {
              try { localStorage.setItem(FOLLOW_KEY, JSON.stringify(p.next)); } catch (_) {}
              _dp.followSeq = null;   // 关注集合变了 = 分组集合变了
              return { imported: p.imported, skipped: p.skipped, noId: p.noId };
            }
            if (r.stale) return null;  // 别的设备先改过 → 拉最新再合并一次
            metaFailToast("follow", r);
            return { imported: 0, skipped: p.skipped, noId: p.noId, failed: true };
          });
        }
        var first = plan(followStore());
        if (!first.imported) return { imported: 0, skipped: first.skipped, noId: first.noId };
        return commit(first).then(function (res) {
          if (res) return res;
          return metaReload("follow").then(function (srv) {
            var fresh = (srv && srv.data && srv.data.performers)
              ? { performers: srv.data.performers } : { performers: {} };
            try { localStorage.setItem(FOLLOW_KEY, JSON.stringify(fresh)); } catch (_) {}
            var again = plan(fresh);
            if (!again.imported) return { imported: 0, skipped: again.skipped, noId: again.noId };
            return commit(again).then(function (r2) {
              return r2 || { imported: 0, skipped: again.skipped, noId: again.noId, failed: true };
            });
          });
        });
      });
    });
  }

  // 导入按钮（关注视图 followbar 与空状态共用工厂）
  // 反馈（用户 2026-10-27）：点击立即变色 + 文案「导入中…」+ 图标旋转；
  // 结束按结果给「已导入 N 位 / 均已关注 / 导入失败」并停留 ~2s，可被打断。
  // compact = 关注页工具栏 / 空态用「从收藏导入」（页面本身就是关注列表，不必重复
  // 「关注」二字，窄屏也省 2 个字）；设置页那行没有左侧标题，用「从收藏导入关注」
  // 才说得清按钮做什么（用户 2026-11-07）。
  function makeImportButton(compact) {
    var label = compact ? tc("从收藏导入", "Import favorites") : tc("从收藏导入关注", "Follow favorites");
    var btn = el("button", "ssd-dp-btn ghost", I.heartFill + "<span>" + label + "</span>");
    btn.type = "button";
    var busy = false;
    var resetT = 0;
    function setFace(cls, text) {
      btn.classList.remove("ok", "err", "busy");
      if (cls) btn.classList.add(cls);
      var span = btn.querySelector("span");
      if (span) span.textContent = text;
    }
    var idle = function () { setFace(null, label); btn.title = ""; };
    btn.addEventListener("click", function () {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      clearTimeout(resetT);
      setFace("busy", tc("导入中…", "Importing…"));
      importFavoritesFromLibrary().then(function (r) {
        busy = false;
        btn.disabled = false;
        if (r.imported > 0) {
          // 导入的演员立即进入轮询：强制检查一次，绕过 6h 节流
          // （否则刚导入后角标/未读要等下一个 6h 窗口 — 用户 2026-10-25 第七轮）
          if (SSD.pollFollowed) SSD.pollFollowed(true);
          setFace("ok", tc("已导入 " + r.imported + " 位", "Imported " + r.imported));
          emitUnread();
          resetT = setTimeout(function () { idle(); render(); }, 1400);
          return;
        }
        if (r.failed) {
          // 写服务器失败 = 这次导入没生效，别落到「均已关注」上误导用户
          setFace("err", tc("导入失败", "Import failed"));
          btn.title = tc("关注名单没能保存到服务器，这次修改没有生效", "The follow list could not be saved to the server — the change did not apply");
          resetT = setTimeout(idle, 2600);
          return;
        }
        setFace("ok", tc("均已关注", "Already followed"));
        btn.title = tc("库内收藏均已关注，或未关联当前数据源", "Favorites already followed, or not linked to the current source");
        resetT = setTimeout(idle, 2000);
      }).catch(function () {
        busy = false;
        btn.disabled = false;
        setFace("err", tc("导入失败", "Import failed"));
        resetT = setTimeout(idle, 2200);
      });
    });
    return btn;
  }

  // ── 图标（设计原型同款 SVG）──────────────────────────────────────────────
  function sv(p, fill) {
    return '<svg viewBox="0 0 24 24" fill="' + (fill || "none") + '" stroke="currentColor" stroke-width="' +
      (fill === "currentColor" ? "0" : "2") + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + "</svg>";
  }
  var I = {
    overview: sv('<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>'),
    follow: sv('<path d="M12 20s-7-4.5-9-9c-1.5-3.5 1-7 4.5-7 2 0 3.5 1 4.5 2.5C13 5 14.5 4 16.5 4 20 4 22.5 7.5 21 11c-2 4.5-9 9-9 9z"/>'),
    latest: sv('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>'),
    trending: sv('<path d="M12 3s5 4 5 9a5 5 0 0 1-10 0c0-2 1-3.5 2-5 .5 1.5 1.5 2 2.5 2C11 7 11 5 12 3z"/>'),
    preview: sv('<path d="M8 5v14l11-7z"/>'),
    performers: sv('<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c.8 1.2 2 2 3.5 2s2.7-.8 3.5-2"/><path d="M9 9.5h.01M15 9.5h.01"/>'),
    studios: sv('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
    settings: sv('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"/>'),
    star: sv('<path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.2l-6.1 3.4 1.4-6.8L2.2 9.1l6.9-.8z"/>', "currentColor"),
    ext: sv('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'),
    back: sv('<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>'),
    refresh: sv('<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4h-4"/>'),
    grid: sv('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
    list: sv('<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>'),
    heartFill: sv('<path d="M12 20s-7-4.5-9-9c-1.5-3.5 1-7 4.5-7 2 0 3.5 1 4.5 2.5C13 5 14.5 4 16.5 4 20 4 22.5 7.5 21 11c-2 4.5-9 9-9 9z"/>', "currentColor"),
    // 取关（取消关注）：爱心 + 斜杠。和列表里的爱心同源，一眼看出是「去掉关注」；
    // 纯图标按钮省掉英文 "Unfollow" 撑出的宽度（用户 2026-10-27）
    heartOff: sv('<path d="M12 20s-7-4.5-9-9c-1.5-3.5 1-7 4.5-7 2 0 3.5 1 4.5 2.5C13 5 14.5 4 16.5 4 20 4 22.5 7.5 21 11c-2 4.5-9 9-9 9z"/><path d="M4 4l16 16" stroke-width="2.6"/>'),
    // 筛选行收起后的「更多筛选」：两条滑杆，比漏斗更贴合「多个可调选项」的语义
    filter: sv('<circle cx="9" cy="7" r="2.5"/><path d="M3 7h3.5M11.5 7H21"/><circle cx="15" cy="17" r="2.5"/><path d="M3 17h9.5M17.5 17H21"/>'),
    check: sv('<path d="M20 6L9 17l-5-5"/>'),
    // 双勾：消息类产品里「全部已读」的通用符号（用户 2026-12-06）
    checks: sv('<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>'),
    // 多选两套图案（用户 2026-10-30）：入口 =「框里一支笔」的编辑图标，指的是
    // 批量操作这个能力；全选 = 空盒 / 盒+勾，指的是开没开。入口不能画成勾选框
    // —— 那会把「进多选」读成「已经全选」，而「三行带勾」又和右边的列表视图撞脸。
    // 和演员页「发现」tab 同一套图案。
    select: sv('<rect x="3" y="3" width="18" height="18" rx="3.5"/>'),
    selectOn: sv('<rect x="3" y="3" width="18" height="18" rx="3.5"/><path d="M7.5 12.3l3.2 3.2 5.8-6.4"/>'),
    // 「笔 + 框」：框是「要操作的一屏卡片」，笔是「在上面做编辑」，两笔就够，
    // 15px 下仍认得出（细部太多会糊成一团）
    selToggle: sv('<path d="M12.5 3H5.5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6.5"/>' +
      '<path d="M17.6 3.6l2.8 2.8L11.6 15l-3.7.9.9-3.7z"/>'),
    // ← / × 这类纯图标按钮用 svg 而不是文字 &times;：文字字号撑不满 15px，
    // 和旁边的 svg 图标并排时明显小一圈（用户 2026-10-30）
    close: sv('<path d="M4.5 4.5l15 15M19.5 4.5l-15 15"/>'),
    // 设置页用的一组（2026-12-12）：日历给「回看窗口」、film 给入库的「场景」、
    // person 给入库的「演员」（头肩，和导航里圆脸笑脸的 performers 不是一回事）
    calendar: sv('<rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18"/><path d="M8 2.5v4M16 2.5v4"/>'),
    // 重建镜像：双头循环箭头。与页头那颗单向 refresh 刻意画得不一样 ——
    // 那颗是「只补新增」，这颗是「整份重来」
    rebuild: sv('<path d="M20.5 9.5A8.5 8.5 0 0 0 5.6 7.4"/><path d="M20.5 4.5v5h-5"/>' +
      '<path d="M3.5 14.5a8.5 8.5 0 0 0 14.9 2.1"/><path d="M3.5 19.5v-5h5"/>'),
    film: sv('<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M7.5 5v14M16.5 5v14"/><path d="M2.5 9.5h5M16.5 9.5h5M2.5 14.5h5M16.5 14.5h5"/>'),
    person: sv('<circle cx="12" cy="8" r="3.6"/><path d="M4.6 20c1-3.6 3.9-5.6 7.4-5.6s6.4 2 7.4 5.6"/>'),
    // 忽略：与 stashDiscover.js 里 SSD.banButton 的 BAN_SVG 同一路径（实心禁止符）。
    // 那份是主 JS 的私有变量，发现页脚本取不到，按 MODAL_X 的既有做法复制一份。
    ban: '<svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true">' +
      '<path d="M367.2 412.5L99.5 144.8C77.1 176.1 64 214.5 64 256c0 106 86 192 192 192c41.5 0 79.9-13.1 111.2-35.5zm45.3-45.3C434.9 335.9 448 297.5 448 256c0-106-86-192-192-192c-41.5 0-79.9 13.1-111.2 35.5L412.5 367.2zM0 256a256 256 0 1 1 512 0A256 256 0 1 1 0 256z"/>' +
      "</svg>",
  };
  // 弹窗右上角关闭钮的叉：与场景详情弹窗（stashDiscover.js 的 MODAL_X_SVG）同一份
  // 路径与线宽。原来这里是文字 &times; 配 font-size:22/line-height:1，墨迹中心比
  // 30px 按钮中心高 1~2px，看着就是不居中（用户 2026-11-30）。
  var MODAL_X = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.9" ' +
    'stroke-linecap="round" aria-hidden="true">' +
    '<path d="M3.2 3.2l7.6 7.6M10.8 3.2l-7.6 7.6"/></svg>';

  // ── 通用小件 ─────────────────────────────────────────────────────────────
  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  // 输入框自带的清空按钮（用户 2026-11-29）：原生 ::-webkit-search-cancel-button
  // 只在聚焦/悬停时出现，点别处就没了 —— 想清空还得先点回框里。改成自己的按钮：
  // 只要框里有字就一直挂着，带底色、22px 圆底，比原生那个小灰叉好点。
  // host 必须是 position:relative 的容器（按钮绝对定位到框内右侧）。
  function attachClearX(input, host, onClear) {
    var b = el("button", "ssd-clear-x", I.close);
    b.type = "button";
    b.tabIndex = -1;
    b.title = tc("清空", "Clear");
    b.setAttribute("aria-label", tc("清空", "Clear"));
    var sync = function () { b.classList.toggle("on", !!input.value); };
    input.addEventListener("input", sync);
    input.addEventListener("compositionend", sync);
    b.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      input.value = "";
      sync();
      if (onClear) onClear();
    });
    host.appendChild(b);
    sync();
    return b;
  }
  // terse = 后面还要接「· +3 / · 无新增」，省掉「更新」两字（窄屏 481–560 一行
  // 要同时放状态、失败/结果和刷新按钮，用户 2026-12-12：能省则省）。
  function relTime(ts, terse) {
    if (!ts) return "";
    var s = Math.floor((Date.now() - ts) / 1000);
    // 英文比中文天然长 80px 左右，页头又必须和刷新按钮同一行（481–560px）。
    // 英文改用界面惯用的紧凑写法：just now / 59m ago / 2h ago / 2d ago，
    // 不再重复 "updated"（位置和刷新图标已经说明这是更新时间）。
    if (s < 60) return tc("刚刚更新", "just now");
    var m = Math.floor(s / 60);
    if (m < 60) return tc(m + (terse ? " 分钟前" : " 分钟前更新"), m + "m ago");
    var h = Math.floor(m / 60);
    if (h < 24) return tc(h + (terse ? " 小时前" : " 小时前更新"), h + "h ago");
    return tc(Math.floor(h / 24) + (terse ? " 天前" : " 天前更新"), Math.floor(h / 24) + "d ago");
  }
  // 关注记录里的 image 是关注当时的绝对地址（Stash GraphQL 的 image_path 会带
  // 当时访问的 host，可能是 127.0.0.1、局域网 IP 或 Tailscale 地址）。换网络后
  // 旧 host 往往不可达，头像就会一直挂到 onerror 才落到字母头像。有 localId 时
  // 一律走当前页面的 Stash 图片端点，跨主机/跨协议都能命中（用户 2026-12-03）。
  function localPerformerImage(localId, fallback) {
    if (localId != null && localId !== "") {
      return SSD.appUrl("/performer/" + encodeURIComponent(String(localId)) + "/image");
    }
    var u = fallback || "";
    // 没有 localId 的旧记录也尽量救：只要还是 /performer/*/image，就把 host
    // 换回当前页面（保留 ?t= 缓存戳）；外站头像原样返回，不能误改。
    try {
      var x = new URL(u, location.href);
      if (/^\/performer\/[^/]+\/image$/.test(x.pathname)) {
        return SSD.appUrl(x.pathname + x.search);
      }
    } catch (_) {}
    return u;
  }
  // 字母头像（stash-box 场景数据不带演员头像时的兜底；原型 avatar() 同款）
  function letterAvatar(name) {
    var P = [["#1a2a3a", "#2d4a66"], ["#2a1a2e", "#533558"], ["#122a24", "#2c5546"],
             ["#301a1a", "#663535"], ["#1f1a2e", "#3f3566"], ["#2e2a14", "#5c5330"]];
    var h = 0, s = String(name || "?");
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    var p = P[h % P.length], ch = s.trim().charAt(0) || "?";
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">' +
      '<defs><linearGradient id="a" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="' + p[1] + '"/><stop offset="1" stop-color="' + p[0] + '"/></linearGradient></defs>' +
      '<rect width="96" height="96" fill="url(#a)"/>' +
      '<circle cx="48" cy="38" r="17" fill="#fff" fill-opacity=".55"/>' +
      '<path d="M18 88c4-19 14-28 30-28s26 9 30 28z" fill="#fff" fill-opacity=".55"/>' +
      '<text x="48" y="58" font-family="Segoe UI,sans-serif" font-size="28" font-weight="700" fill="#fff" fill-opacity=".9" text-anchor="middle">' +
      ch.replace(/[<>&]/g, "") + "</text></svg>";
    return "data:image/svg+xml," + encodeURIComponent(svg);
  }
  // 角标要短：英文原本 "in 3 days"（9 字符）在 217px 的卡上占去四分之一封面，
  // 压成 "in 3d"；中文同理只留「N 天后」（用户 2026-10-28）。
  // 调用点（sceneGrid 的 days 分支）只在 release_date 晚于今天时才调，n 恒 >= 1。
  function daysUntilText(dstr) {
    var d1 = new Date(dstr + "T00:00:00"), d0 = new Date(SSD.localDateStr(new Date()) + "T00:00:00");
    var n = Math.round((d1 - d0) / 86400000);
    return tc(n + " 天后", "in " + n + "d");
  }
  // 搜索口径（用户 2026-11-05，论坛建议）：主发现页原先漏了 tags，而演员页/工作室页
  // 的「发现」tab（stashDiscover.js getFilteredMissing）一直搜 tags —— 同一个词在两处
  // 结果不一致。tags 早就在缓存里（BOX_SCENE_FIELDS 查了 tags { id name }，
  // 落盘压成 tagDict 下标，hydrate 还原成 [{name}]），拼进来是纯本地计算，不多一次请求。
  function itemHaystack(it) {
    var sc = it.scene || {};
    return [sc.title, sc.code, sc.details, sc.studio && sc.studio.name,
      (sc.performers || []).map(function (p) { return p.performer && p.performer.name; }).join(" "),
      (sc.tags || []).map(function (t) { return t && t.name; }).join(" "),
      it.boxName].filter(Boolean).join(" ").toLowerCase();
  }
  function filterItems(list) {
    var q = _dp.search.trim().toLowerCase();
    var out = q ? list.filter(function (it) { return itemHaystack(it).indexOf(q) !== -1; }) : list;
    if (!TF) return out;
    // 标签面板的计数以「搜索之后、标签之前」为准：一个标签被选中后，别的
    // 标签的数字不该跟着变成 0（否则只能一个个试）
    if (!_dp.tagBase) _dp.tagBase = [];
    for (var i = 0; i < out.length; i++) _dp.tagBase.push(out[i]);
    if (!tagFiltering()) return out;
    return out.filter(function (it) { return TF.matches(it.scene, _dp.tags); });
  }
  // 规则对象按需建（模块先于本文件加载，但 _dp.tags 在插件脚本加载时还是 null）
  function tagRules() {
    if (!_dp.tags && TF) _dp.tags = TF.newRules();
    return _dp.tags;
  }
  function tagUi() {
    if (!_dp.tagUi && TF) _dp.tagUi = TF.newUi();
    return _dp.tagUi;
  }
  function tagFiltering() {
    return !!(TF && TF.isActive(tagRules()));
  }
  // 面板计数用的场景：tagBase 去重（同一部可能同时出现在几处）
  function tagBaseScenes() {
    var seen = Object.create(null), out = [];
    (_dp.tagBase || []).forEach(function (it) {
      var sc = it && it.scene;
      if (!sc) return;
      var k = (it.endpoint || "") + ":" + sc.id;
      if (seen[k]) return;
      seen[k] = true;
      out.push(sc);
    });
    return out;
  }
  // 规则变了：回到第 1 页重画。K4 的「带标签问源站」打开时还要重查源站，
  // 那部分逻辑在 tagCriterion 那一段里接管（这里只做本地筛选的重画）
  function tagRulesChanged() {
    _dp.page = 1;
    render();
  }
  // 工具栏里的标签按钮（发现页 variant：紫色主题走 --sx-*）
  function mountTagFilter() {
    if (!TF) return null;
    return TF.mount({
      rules: tagRules(),
      ui: tagUi(),
      variant: "dp",
      scenes: tagBaseScenes,
      onChange: tagRulesChanged,
    });
  }
  // 标签只在列表类视图里生效，总览 / 设置页把按钮藏起来。规则还生效时不藏 ——
  // 否则用户在总览页找不到取消入口，只能切回列表才看见「标签 1」
  var TAG_VIEWS = { follow: 1, latest: 1, preview: 1, trending: 1, studios: 1, perfFilter: 1, studioFilter: 1 };
  function syncTagFilter() {
    var w = _dp.refs.tagf;
    if (!w) return;
    var hide = !TAG_VIEWS[_dp.view] && !tagFiltering();
    if (w.hidden !== hide) {
      w.hidden = hide;
      syncToolbar();       // 可见性变了，单行装不装得下的判定也要重算
    }
    if (w.ssdRefresh) w.ssdRefresh();
  }
  // 设置页的开关：开 → 挂回按钮；关 → 摘掉并把规则清空（否则列表还在被筛着，
  // 却找不到取消的地方）
  function syncTagButtonMount() {
    var refs = _dp.refs;
    if (!TF || !refs.bar) return;
    var want = dpPrefs().tagButton !== false;
    if (want && !refs.tagf) {
      refs.tagf = mountTagFilter();
      if (refs.tagf) refs.bar.insertBefore(refs.tagf, refs.selbar || null);
    } else if (!want && refs.tagf) {
      refs.tagf.remove();
      refs.tagf = null;
      TF.clear(tagRules());
    }
    syncToolbar();
  }
  // 场景内演员数（找单人场景用）。performers 元素有两种形态：stash-box 的
  // {as, performer} 与本地场景的 {performer}，都按「有 performer 主体」计数，
  // 别用数组长度——空占位元素也算进去会让 0 人场景不沉底。
  function perfCountOf(sc) {
    var list = (sc && sc.performers) || [];
    var n = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && (p.performer || p.name)) n++;
    }
    return n;
  }
  function sceneUnreadNow(it) {
    var sc = it && it.scene;
    if (!sc) return false;
    if (!notifyPreviewScenes() && isPreviewScene(sc)) return false;
    return !readIs(it.endpoint, sc.id);
  }
  function sortItems(list, sort, unreadMode) {
    var out = list.slice();
    if (sort === "perf-asc" || sort === "perf-desc") {
      var sign = sort === "perf-asc" ? 1 : -1;
      out.sort(function (a, b) {
        var na = perfCountOf(a.scene), nb = perfCountOf(b.scene);
        // 没有演员主体的场景恒沉底，与方向无关
        if (!na && !nb) return 0;
        if (!na) return 1;
        if (!nb) return -1;
        return (na - nb) * sign;
      });
    } else if (sort === "date-asc") {
      out.sort(function (a, b) { return String(a.scene.release_date || "").localeCompare(String(b.scene.release_date || "")); });
    } else if (sort === "title") {
      out.sort(function (a, b) {
        var ta = a.scene.title || a.scene.code || "", tb = b.scene.title || b.scene.code || "";
        return ta.localeCompare(tb);
      });
    } else if (sort === "unread" || sort === "unread-asc") {
      // 未读优先；同一档内 unread 按发布日期倒序，避免选择「未读场景」后其余卡片乱序。
      // unread-asc 只有方向不同（档内升序），只给「最新-预告」子 tab 和总览「即将
      // 发布」模块用：预告都是未来档期，倒序会把档期最远的顶到最前。
      // follow3：总览「最新发布」/ 最新-已发布用三档（关注未读 → 未关注未读 → 已读）；
      // follow：关注页、预告等仍按旧的「关注未读 → 其他」两档，避免改变既有口径；
      // all：工作室列表等按场景是否未读两档。
      var followSet = (unreadMode === "follow" || unreadMode === "follow3") ? followUnreadKeys() : null;
      out.sort(function (a, b) {
        var ka = sceneKey(a.endpoint, a.scene.id), kb = sceneKey(b.endpoint, b.scene.id);
        var ra, rb;
        if (unreadMode === "follow3") {
          ra = !sceneUnreadNow(a) ? 2 : (followSet[ka] ? 0 : 1);
          rb = !sceneUnreadNow(b) ? 2 : (followSet[kb] ? 0 : 1);
        } else {
          var ua = followSet ? !!followSet[ka] : sceneUnreadNow(a);
          var ub = followSet ? !!followSet[kb] : sceneUnreadNow(b);
          ra = ua ? 0 : 1;
          rb = ub ? 0 : 1;
        }
        if (ra !== rb) return ra - rb;
        var cmp = String(a.scene.release_date || "").localeCompare(String(b.scene.release_date || ""));
        return sort === "unread-asc" ? cmp : -cmp;
      });
    } else if (sort === "hot") {
      // 原榜顺序（热门钻取的默认）：保持传入顺序
    } else {
      out.sort(function (a, b) { return String(b.scene.release_date || "").localeCompare(String(a.scene.release_date || "")); });
    }
    return out;
  }
  // 预取上限（保守估算，宁多勿少）：按 180px 这个"最小可能卡宽"算列数，真实列数
  // 由 trimRows 渲染后按布局裁。
  //
  // 原先用 colsOf(240, true) 精确估，两个坑（用户 2026-10-27 iPad 实测）：
  //   1) half=true 假设 duo 恒为半宽，但 ≤900px 时 .ssd-dp-duo 已降为单列，
  //      按半宽算只出 2 张卡 → 834px 下 CSS 明明能排 3 列，第 3 张根本没生成；
  //   2) 240 比 CSS 的 minmax 大一截，临界宽度会少算一列。
  // 预取多个 3~5 张的代价只是多建几个 DOM（图片是 loading=lazy），换掉整类漏列 bug。
  function prefetchLimit(rows) {
    var w = _dp.refs.content ? _dp.refs.content.clientWidth : 1200;
    var cols = Math.max(1, Math.ceil(w / 180));
    return rows * cols + 2;
  }
  // 渲染后按真实列数截断：数第一行卡数 C，只保留 n 行（对窗口宽度/缩放/卡宽
  // 变化免疫——prefetchLimit 只是上限，行数最终以实际布局为准）
  function trimRows(grid, n) {
    if (!grid || !grid.children.length) return;
    var kids = Array.prototype.slice.call(grid.children);
    var top0 = kids[0].offsetTop;
    var cols = 0;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].offsetTop === top0) cols++; else break;
    }
    if (cols < 1) cols = 1;
    var keep = cols * n;
    if (kids.length > keep) kids.slice(keep).forEach(function (k) { k.remove(); });
  }
  // 骨架占位（总览加载态）：盒模型与真实卡一致，数据落地时模块高度不变。
  // 场景卡容器必须直接用真实的 .ssd-card-grid —— 列宽/间距由
  // repeat(auto-fill, minmax(--ssd-card-min,1fr)) 决定，自己另起一个类会拿到
  // display:block，卡片变成整宽竖排（trimRows 只数到 1 列，骨架高达 2099）。
  // 缩略图 238:138 + 固定 173px 文案区（实测 312-138-1）；迷你卡 = 10px 内边距
  // + 44px 头像（实测 65）。行数由 trimRows 按实际列数裁。
  function skelGrid(kind, nRows) {
    var mini = kind === "mini";
    var g = el("div", (mini ? "ssd-dp-grid mini" : "ssd-card-grid ssd-dp-grid") + " is-skel");
    var n = Math.max(1, nRows) * 12;
    for (var i = 0; i < n; i++) {
      if (mini) {
        var m = el("div", "ssd-dp-mini is-skel");
        m.appendChild(el("span", "ssd-skel-ava"));
        var t = el("div", "ssd-skel-l");
        t.appendChild(el("i")); t.appendChild(el("i"));
        m.appendChild(t);
        g.appendChild(m);
      } else {
        var c = el("div", "ssd-skel-card");
        c.appendChild(el("div", "ssd-skel-thumb"));
        c.appendChild(el("div", "ssd-skel-text"));
        g.appendChild(c);
      }
    }
    return g;
  }

  // 模块占位：有错给三态框（带重试），否则给等高骨架
  // 一份模块依赖多份数据时，失败原因可能不一样（一份 Unreachable、一份 Auth）：
  // 取最严重的一条当正文，其余塞进 title（2026-12-09）
  function mergeErr(keys) {
    var list = [];
    (keys || []).forEach(function (k) {
      var e = _dp.err && _dp.err[k];
      if (e) list.push({ k: k, e: e });
    });
    if (!list.length) return null;
    var rank = { auth: 6, ratelimit: 5, blocked: 4, graphql: 3, parse: 2, timeout: 2, network: 1 };
    list.sort(function (a, b) { return (rank[b.e.ssdKind] || 0) - (rank[a.e.ssdKind] || 0); });
    var top = new Error(list[0].e.message || "");
    top.ssdKind = list[0].e.ssdKind;
    top.boxFail = list[0].e.boxFail || null;
    if (list.length > 1) {
      top.more = list.map(function (x) { return x.k + ": " + errText(x.e); }).join("\n");
    }
    return top;
  }

  function modPlaceholder(s, kind, nRows, err, retryFn) {
    if (err) { secBody(s, "error", errText(err), retryFn, err.more || ""); return; }
    var g = skelGrid(kind, nRows);
    s.appendChild(g);
    trimRows(g, nRows);
  }

  function stateBox(kind, msg, retryFn, title) {
    var b = el("div", "ssd-dp-state");
    if (title) b.title = title;
    if (kind === "loading") {
      b.innerHTML = '<span class="ssd-dp-loading-dots"><i></i><i></i><i></i></span><div>' +
        (msg || tc("加载中…", "Loading…")) + "</div>";
    } else if (kind === "error") {
      b.innerHTML = (msg || tc("加载失败", "Load failed")) + "";
      var r = el("button", "ssd-dp-retry", tc("重试", "Retry"));
      r.type = "button";
      r.onclick = function () { if (retryFn) retryFn(); };
      b.appendChild(r);
    } else {
      b.innerHTML = msg || tc("暂无内容", "Nothing here yet");
    }
    return b;
  }

  // 回归 F3：这一轮到底有没有拿到内容。三种都算「不知道」，不能写成「0 条」：
  //   · 源全挂（_dp.err.latest）
  //   · 这个源上没有关联演员（linkedCount=0，断源/换源后最典型）
  //   · 只剩一份空洞缓存（fromCache=stale 且条数 0）
  function dataBlind(d, count) {
    if (!d) return false;
    if (_dp.err && _dp.err.latest) return true;
    if (!d.linkedCount) return true;
    return !count && d.fromCache === "stale";
  }

  // ── 刷新反馈：页头文案 + 模块降暗（用户 2026-11-15）─────────────────────
  // 主动刷新不清卡：卡片降到半透明 + 图标转圈，数据集落地就整块亮回来。
  // 页头同时给出进度（2/4）和本轮结果（+3 / 无新增 / 2/4 失败）。
  var REFRESH_NOTE_MS = 10000;
  var _noteTimer = 0;

  // 场景 id 集合：三个场景数据集内容结构不同，统一摊成 { id: 1 } 才能做差集
  // （trendingPerf 是演员榜，不是场景，不参与新增计数）
  function sceneIdsOf(list) {
    var out = {};
    (list || []).forEach(function (it) {
      var id = it && it.scene && it.scene.id;
      if (id != null) out[String(id)] = 1;
    });
    return out;
  }
  function datasetSceneIds(k, d) {
    if (!d) return null;
    if (k === "latest") {
      var out = sceneIdsOf(d.latest);
      if (notifyPreviewScenes()) {
        var pv = sceneIdsOf(d.preview);
        Object.keys(pv).forEach(function (id) { out[id] = 1; });
      }
      (d.actorsWithNew || []).forEach(function (g) {
        var s = sceneIdsOf(statItems(g));
        Object.keys(s).forEach(function (id) { out[id] = 1; });
      });
      return out;
    }
    if (k === "trending") return sceneIdsOf(d.items);
    if (k === "studios") return sceneIdsOf(notifyPreviewScenes() ? d.items : d.publishedItems);
    return null;
  }

  function fmtClock(ts) {
    if (!ts) return "";
    var d = new Date(ts);
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function refreshDoneCount() {
    var keys = _dp.refreshKeys || [], pend = _dp.refreshPending, n = 0;
    keys.forEach(function (k) { if (!pend || !pend[k]) n++; });
    return n;
  }

  // 次级数据集：只在它自己的位置报更新时间，不进页头「更新时间」窗口
  // （用户 2026-12-02：累计热度独立查询、独立更新，别把整页伪装成刚更新）
  var SECONDARY_DATASETS = { popular: 1 };
  // 首屏加载态（用户 2026-12-02）：刷新那套只对手动刷新生效，首屏/切视图必须另记一笔，
  // 否则冷启动十几秒页头什么也不写（relTime(0) 是空串）。这里只数「当前视图依赖」。
  // 首屏看门狗（2026-12-09，论坛 #73）：某条数据集既不成功也不失败时，bootPendingCount
  // 永远 > 0 —— 页头就永远停在「加载中 n/N」，finishBoot 也永远不写失败口径，屏幕上
  // 只剩「在跑、不报错、没结果」。到点强制判超时，让失败口径有机会落地。
  var BOOT_WATCH_MS = 60000;
  // TPDB 的「先把库内演员的 uuid 解析成整数 id」是本地排队代价：gate 900ms/请求且
  // 串行预约，每位演员约 +0.9s，60s 只够约 67 位（2026-12-11 基准：100 位 ≈ 89s，
  // 300 位 ≈ 269s）。不分开档，超过 67 位的库必然被误报成「源没响应」。
  var BOOT_WATCH_TPDB_MS = 180000;
  function bootWatchMs() {
    var tpdb = false;
    // popSourceIsTPDB 专治「首屏第一帧 _dp.boxes / 数据集都还没到」，这里就用它
    try { tpdb = popSourceIsTPDB(); } catch (_) {}
    return tpdb ? BOOT_WATCH_TPDB_MS : BOOT_WATCH_MS;
  }
  var _bootWatch = {}, _bootAt = {};
  function disarmBootWatch(k) {
    if (_bootWatch[k]) { clearTimeout(_bootWatch[k]); delete _bootWatch[k]; }
  }
  function armBootWatch(k, seq) {
    disarmBootWatch(k);
    // 分档必须在「装表」时算一次：TPDB 下真实等待要像文案说的那么长，
    // 否则会出现「第 60 秒报：用了 180 秒还没完成」这种自相矛盾的提示
    var wms = bootWatchMs();
    _bootWatch[k] = setTimeout(function () {
      delete _bootWatch[k];
      // 期间已经重开一轮 / 已经落地：这条看门狗不作数
      if (_dataSeq[k] !== seq || !_dp.loading[k]) return;
      var ms = Date.now() - (_bootAt[k] || Date.now());
      // 诊断用（G5）：哪条数据集挂住了，从控制台一眼能看见
      console.warn("[SSD] dataset stalled:", k, ms + "ms", "view=" + _dp.view);
      _dp.loading[k] = false;
      if (k === "latest") _dp.progress = null;
      // 本文件没有 ssdError（那是主 JS 里的闭包），这里只能按 discover.js 的老写法
      // 直接造 {ssdKind, message}。写 ssdError 会抛 ReferenceError，看门狗当场中断：
      // loading/booting 都不清，页头就永远停在「加载中 n/N」，失败口径也永远不写
      // （2026-12-09 实测：单条 datasets 永不 resolve → 停在 3/4）
      var wsecs = Math.round(wms / 1000);
      var prog = (SSD.tpdbProgress && SSD.tpdbProgress()) || null;
      _dp.err[k] = {
        ssdKind: "timeout",
        // 还在解析演员 = 本地在排队，不是源站没响应（2026-12-11）：两种口径分开说，
        // 否则用户按「源挂了」的方向去查网络，实际上源一直有回。
        message: (prog && prog.busy > 0)
          ? tc("解析演员 " + prog.done + " 位用了 " + wsecs + " 秒还没完成（" + k + "）",
               "Still resolving cast after " + wsecs + "s — " + prog.done + " done (" + k + ")")
          : tc("数据源 " + wsecs + " 秒内没有响应（" + k + "）",
               "Source did not answer within " + wsecs + "s (" + k + ")"),
      };
      if (_dp.refreshPending) delete _dp.refreshPending[k];
      bootDone(k);
      // 刷新途中的超时也要立刻在页头出声：别指望收尾回调 —— 那条路在「有旧数据」
      // 时会把 err 折成「降暗 + 刷新失败」，跟这条看门狗的结论不一定同时到
      if (_dp.refreshing) {
        setRefreshNote({ text: tc("刷新超时：数据源没有响应",
          "Refresh timed out — the source did not answer"), fail: true });
      }
      finishBoot();
      afterDataset(k);
    }, wms);
  }

  // 刷新级的同一道闸：doRefresh 先等 refreshAll()（内部先 resolveBase 取源列表），
  // 这一步挂住时数据集层的看门狗根本轮不到 —— 页头会永远停在「更新中 0/4」，
  // 连一个失败都没有。这里给整轮刷新一个上限。
  var REFRESH_WATCH_MS = 75000;
  var _refreshWatch = 0;
  // TPDB 下整轮刷新同样要扛「常驻间隔 + 串行解析演员」，75s 会在数据到达之前
  // 先把页头判死（2026-12-11）：跟首屏共用一档长上限。
  function refreshWatchMs() {
    var tpdb = false;
    try { tpdb = popSourceIsTPDB(); } catch (_) {}
    return tpdb ? BOOT_WATCH_TPDB_MS : REFRESH_WATCH_MS;
  }
  function disarmRefreshWatch() {
    if (_refreshWatch) { clearTimeout(_refreshWatch); _refreshWatch = 0; }
  }
  function armRefreshWatch() {
    disarmRefreshWatch();
    var rms = refreshWatchMs();
    _refreshWatch = setTimeout(function () {
      _refreshWatch = 0;
      if (!_dp.refreshing) return;
      console.warn("[SSD] refresh stalled:", rms + "ms", "view=" + _dp.view);
      _dp.refreshing = false;
      _dp.refreshPending = null;
      setRefreshNote({ text: tc("刷新超时：数据源没有响应",
        "Refresh timed out — the source did not answer"), fail: true });
      syncChrome();
      if (_dp.view !== "overview") render();
    }, rms);
  }

  function bootMark(k) {    if (_dp.refreshing) return;                 // 手动刷新有自己的 n/N，别两套叠着写
    // 新一轮（上一批已经全部落地）从零开始数：否则单条重试会显示成「3/4」
    if (!bootPendingCount()) _dp.bootTotal = 0;
    if (!_dp.booting[k]) _dp.booting[k] = true;
    _dp.bootTotal = Math.max(_dp.bootTotal || 0, bootPendingCount());
  }
  function bootDone(k) {
    if (_dp.booting[k]) delete _dp.booting[k];
  }
  // 次级数据集（累计热度）不计入页头「加载中 n/N」：它在内容区有自己的骨架，
  // 拉它不该让整页状态跳动（用户 2026-12-02：独立查询、独立更新）
  function bootPendingCount() {
    return Object.keys(_dp.booting || {}).filter(function (k) { return !SECONDARY_DATASETS[k]; }).length;
  }
  // 清数据重取（换源 / 改窗口 / 重置设置）：时间戳和首屏记账一起清，
  // 否则页头会挂着上一轮的时间，新请求也不计入「加载中 n/N」
  function resetDataState() {
    _dp.d = {}; _dp.err = {}; _dp.stale = {};
    _dp.dataAt = {}; _dp.displayAt = 0;
    _dp.dsAt = {}; _dp.booting = {}; _dp.bootTotal = 0;
    _dp.page = 1;
    setRefreshNote(null);
  }

  // ── 初始化插件（2026-12-03）──────────────────────────────────────────────
  // 清空插件自己的全部内容：设置、关注、已读、忽略、性别偏好、所有源缓存。
  // stashDiscover.yml 是插件配置，永远只读，不在这套清理范围内。
  // 顺序：先停排队写 → 服务器删五份共享 meta → 清本地/IDB → reload。
  // 服务器失败就中止：否则本地清了、服务器还在，reload 后 bootstrap 会把旧数据灌回来。
  function stopDiscoverWrites() {
    if (_readTimer) { clearTimeout(_readTimer); _readTimer = 0; }
    _readBatch = {};
    _readDirty = false;
    _readFailed = null;
    _readCache = null;
    try {
      if (SSD.dpSharedPrefs && SSD.dpSharedPrefs.cancel) SSD.dpSharedPrefs.cancel();
    } catch (_) {}
  }

  function clearDiscoverStorage() {
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (!k) continue;
        // SSD: 是插件自己的命名空间（dp / ign / codeDedupe / discoverOn / cfgMigrated）
        if (k.indexOf("SSD:") === 0) localStorage.removeItem(k);
      }
      // 三个没带 SSD: 前缀的老键（2026-12-12 补）：TPDB uuid→int id 映射、box 端点记忆、
      // 网格/列表偏好。初始化要清成「初次安装」，这三样也是插件自己的痕迹。
      ["ssd.tpdb.intIds", "ssd.box.epAlt", "ssdDisplayMode"].forEach(function (kk) {
        try { localStorage.removeItem(kk); } catch (_) {}
      });
    } catch (_) {}
    try {
      for (var j = sessionStorage.length - 1; j >= 0; j--) {
        var sk = sessionStorage.key(j);
        if (sk && sk.indexOf("SSD:") === 0) sessionStorage.removeItem(sk);
      }
    } catch (_) {}
  }

  function wipeDiscoverIdb() {
    return idbOpen().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).clear();
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = tx.onabort = function () { resolve(false); };
        } catch (_) { resolve(false); }
      });
    }).catch(function () { return false; });
  }

  function runPluginInit() {
    stopDiscoverWrites();
    var reset = SSD.dpMeta && SSD.dpMeta.resetAll;
    if (!reset) {
      SSD.toast(tc("初始化失败：当前插件版本没有提供清理接口", "Reset failed: this build has no reset endpoint"),
        { duration: 8000 });
      return Promise.resolve(false);
    }
    return reset().then(function (r) {
      if (!r || !r.ok) {
        SSD.toast(tc("初始化失败：服务器上的共享数据没能删除" +
          (r && r.error ? "（" + r.error + "）" : ""), "Reset failed: the shared data on the server was not removed" +
          (r && r.error ? " (" + r.error + ")" : "")), { duration: 8000 });
        return false;
      }
      clearDiscoverStorage();
      // 增量镜像也要一起清：只清旧缓存的话，reload 后镜像还在，等于没初始化。
      // 服务端那份（plugin-data）由「初始化」重置 meta 时不动，需要时用设置页的重建入口。
      var wipeSync = (SSD.sync && SSD.sync.clearAll) ? SSD.sync.clearAll().catch(function () { return false; })
                                                     : Promise.resolve(false);
      return wipeSync.then(function () { return wipeDiscoverIdb(); }).then(function () {
        try { window.location.reload(); } catch (_) {}
        return true;
      });
    }, function (e) {
      SSD.toast(tc("初始化失败：" + ((e && e.message) || e),
        "Reset failed: " + ((e && e.message) || e)), { duration: 8000 });
      return false;
    });
  }

  // 本轮首屏收尾：依赖全部 settle 且确实有失败时，把失败口径写进页头。
  // 以前只有 doRefresh 的收尾会 setRefreshNote({fail})，首屏失败就变成「刚更新 + 全错误框」。
  function finishBoot() {
    if (_dp.refreshing || bootPendingCount()) return;
    var keys = viewDataKeysWithHeader(_dp.view);
    if (!keys.length) return;
    var failedKeys = keys.filter(function (k) { return !!_dp.err[k]; });
    if (!failedKeys.length) return;
    var blank = 0;
    failedKeys.forEach(function (k) {
      if (!_dp.d[k]) { blank++; return; }
      // 有旧数据、只是这一轮没拉到：按「刷新失败」弱提示，卡片照常亮着，
      // 别用「N/M 失败」这种加载失败口径（用户 2026-12-02）
      _dp.err[k] = null;
      markStale(k, true);
    });
    if (blank) {
      setRefreshNote({ text: tc(blank + "/" + keys.length + " 失败", blank + "/" + keys.length + " failed"), fail: true });
    } else if (!_dp.refreshNote || !_dp.refreshNote.fail) {
      markStale(failedKeys[0], true);
    }
  }
  // 页头时间只在「这页依赖全部成功落地」时才前进：以前 Math.max 任一数据集落地就盖章，
  // 会出现「刚刚更新」挂着、主场景卡还在骨架（用户 2026-12-02 实测 2s 盖章 / 6.1s 才有卡）。
  // 现在它不再记「本页何时落地」，只决定页头显示哪个元数据时间（2026-12-12）。
  function stampHeaderTime() {
    var all = viewDataKeysWithHeader(_dp.view);
    var keys = all.filter(function (k) { return !SECONDARY_DATASETS[k]; });
    // 这一页只有次级榜单（热门 › 累计热度）：页头保持主数据时间，不动
    if (!keys.length) return;
    var pending = keys.some(function (k) { return !!_dp.loading[k]; });
    var anyErr = keys.some(function (k) { return !!_dp.err[k]; });
    if (pending || anyErr) return;
    // 页头显示「元数据最后一次写回」的时间：latest 镜像时间与角标轮询观察到的
    // catalog 时间取较新，两者都没有就留空（不再回退「本页落地时间」——
    // 那会把「刚打开页面」显示成「刚刚更新」，用户 2026-12-12）。
    // 热门榜、累计热度随浏览器变，不进这个口径。
    var shown = Math.max(_dp.dataAt["latest"] || 0, pollMetaAt());
    if (shown) _dp.displayAt = shown;
  }

  // 角标轮询成功那一次看到的 catalog 时间（主模块写在 poll.v1.genAt，毫秒）。
  // 轮询也是一次「查询后更新元数据」，6–12 小时区间页头显示的就是它那次。
  function pollMetaAt() {
    try {
      var o = JSON.parse(localStorage.getItem("SSD:dp:poll.v1") || "null") || {};
      return Number(o.genAt) || 0;
    } catch (_) { return 0; }
  }

  // 累计热度自己的更新时间：节点上是 data-at，按它重算「刚刚 / N 分钟前」。
  // 页头时间不参与（见 SECONDARY_DATASETS），这里只更新「发行时间」下拉右侧那一个节点。
  function syncSubTime() {
    var n = document.querySelector(".ssd-dp-subtime");
    if (!n) return;
    var at = Number(n.getAttribute("data-at") || 0);
    if (at) n.textContent = relTime(at);
  }

  // 页头状态文字的唯一出口：syncChrome 与每分钟的相对时间定时器都走它，
  // 两处各写一份必然互相覆盖。
  function statusText() {
    if (_dp.refreshing) {
      var keys = _dp.refreshKeys || [];
      return tc("更新中 " + refreshDoneCount() + "/" + keys.length,
        "Updating " + refreshDoneCount() + "/" + keys.length);
    }
    // 首屏/切视图：优先报加载进度，别让页头空着（冷启动实测空白 20s+）
    var bp = bootPendingCount();
    if (bp) {
      var total = Math.max(_dp.bootTotal || 0, bp);
      return tc("加载中 " + Math.max(0, total - bp) + "/" + total,
        "Loading " + Math.max(0, total - bp) + "/" + total);
    }
    var at = Math.max(_dp.displayAt || 0, pollMetaAt());
    var note = _dp.refreshNote;
    // 失败类不带 until（常驻到下次成功），结果类 10 秒后自动退回纯时间
    var live = !!note && (!note.until || Date.now() <= note.until);
    if (!live) return relTime(at);
    if (note.fail) {
      // 失败文案保持极短：页头一行不换行，窄屏也别把刷新按钮挤走（用户 2026-12-02）。
      // 手动刷新失败 = 「刷新失败」；服务端连不上、数据是本机镜像 = 「连不上服务端 ·
      // 本机镜像」（完整句进 title，见 syncChrome）；静默失败 = 「2 天前快照 · 更新失败」。
      return note.text;
    }
    // 还没有元数据时间时别输出「· +3」这种开头空一截的文案；有结果要接在后面时
    // 时间用短写（「4 分钟前」），省下「更新」两个字（用户 2026-12-12）。
    var shortBase = relTime(at, true);
    return shortBase ? shortBase + " · " + note.text : note.text;
  }

  // 静默刷新失败时「缓存有多旧」：页头只用最短写法（2 天 / 3 小时），越长越挤。
  // 口径与页头一致 —— 优先镜像/元数据时间，没有镜像的集（热门榜）才退回本页落地时间。
  function staleAgeLabel() {
    var at = 0;
    Object.keys(_dp.stale || {}).forEach(function (k) {
      if (!_dp.stale[k]) return;
      var t = _dp.dataAt[k] || _dp.dsAt[k] || 0;
      if (t && (!at || t < at)) at = t;
    });
    if (!at) return "";
    var ms = Date.now() - at;
    if (ms < 0) return "";
    var h = Math.floor(ms / 3600000);
    if (h < 1) h = 1; // 不到 1 小时按 1 小时报：页头只放得下「N 小时前快照」，不写“刚刚”
    if (h < 24) return tc(h + " 小时", h + "h");
    return tc(Math.floor(h / 24) + " 天", Math.floor(h / 24) + "d");
  }

  function clearNoteTimer() {
    if (_noteTimer) { clearTimeout(_noteTimer); _noteTimer = 0; }
  }
  function setRefreshNote(note) {
    clearNoteTimer();
    _dp.refreshNote = note;
    if (note && note.until) {
      _noteTimer = setTimeout(function () {
        _noteTimer = 0;
        _dp.refreshNote = null;
        syncChrome();
      }, REFRESH_NOTE_MS);
    }
  }
  // 刷新失败但手里有旧数据：保留 _dp.d、记一条 stale，模块常驻降暗 + 页头常驻
  // 「刷新失败 / X 前快照 · 更新失败」。下一次这一集成功才清（clearStale）。
  function markStale(k, soft) {
    // true = 手动刷新失败（降暗 + 红字）；"soft" = 静默刷新失败（只给灰字，
    // 不打扰：用户没点刷新，弱网下每次冷开都整页变灰太吵）
    _dp.stale[k] = soft ? "soft" : true;
    // 手动刷新失败的文案由调用方统一写一次（「刷新失败」），这里只补静默那份
    if (soft && (!_dp.refreshNote || !_dp.refreshNote.fail)) {
      var age = staleAgeLabel();
      setRefreshNote({
        text: age
          ? tc(age + "前快照 · 更新失败", age + "-old snapshot · update failed")
          : tc("更新失败", "Update failed"),
        fail: true, soft: true,
      });
    }
  }
  function clearStale(k) {
    if (_dp.stale[k]) delete _dp.stale[k];
  }
  // 失败后缀要留到恢复为止：模块内错误框被重试掉了，页头就不该还挂着「2/4 失败」
  function clearFailNoteIfRecovered() {
    if (!_dp.refreshNote || !_dp.refreshNote.fail) return;
    var anyErr = Object.keys(_dp.err || {}).some(function (k) { return !!_dp.err[k]; });
    var anyStale = Object.keys(_dp.stale || {}).some(function (k) { return !!_dp.stale[k]; });
    if (!anyErr && !anyStale) setRefreshNote(null);
  }

  // ── 数据编排（渐进加载：每个数据集到达即重渲染）──────────────────────────
  var DATASETS = {
    latest: function (o) { return getDiscoverData(o); },
    trending: function (o) { return getTrendingData(o); },
    popular: function (o) { return getPopularData(o); },
    studios: function (o) { return getStudioData(o); },
    trendingPerf: function (o) { return getTrendingPerformers(o); },
  };
  function viewDataKeys(view) {
    switch (view) {
      // 轻的排前面：先占通道先跑完，整屏扫描那两条大请求随后才吃满带宽 ——
      // 反过来的话轻查询会在重下载中途超时（实测「热门」15s 扑空）
      case "overview": return ["trendingPerf", "trending", "studios", "latest"];
      case "latest": case "preview": case "follow": return ["latest"];
      // 热门视图按子 tab 只取当前那份：近期热门 或 累计热度
      case "trending": return [trendSub() === "popular" ? "popular" : "trending"];
      case "studios": return ["studios"];
      case "performers": return ["trendingPerf", "latest"];
      case "perfFilter": return ["latest"];
      case "studioFilter": return ["studios"];
      default: return [];
    }
  }
  // 页头「N 个场景」是演员侧 + 工作室侧的并集（2026-12-03）。任意 tab 都要能
  // 算出同一个数，所以进入视图时把当前视图依赖与 latest / studios 合并取数；
  // 当前视图排前面，会话内已加载的由 ensureData 直接复用，不会重复请求。
  function viewDataKeysWithHeader(view) {
    var keys = viewDataKeys(view);
    if (!keys.length) return keys;
    ["latest", "studios"].forEach(function (k) {
      if (keys.indexOf(k) < 0) keys.push(k);
    });
    return keys;
  }
  // 每次发起领一个号：新的接管后，旧请求回来只丢弃、不覆盖状态。
  // 否则"重试 → 旧请求超时回来 → 界面又跳回错误"。
  var _dataSeq = {};
  // quiet：force 重取时不立刻把模块换成骨架。刷新要用它 —— 换成骨架会让文档
  // 变矮，滚在底部的人被浏览器钳回顶部（骨架比真实卡片矮），而重试必须立刻有
  // 反馈（错误框原地停着看起来就像点了没反应）。
  function ensureData(keys, force, prio, quiet) {
    var started = false;
    keys.forEach(function (k) {
      if (!DATASETS[k]) return;
      if (_dp.d[k] && !force) return;
      // force（点重试 / 刷新）必须能压过上一次还挂着的请求：无条件
      // `if (_dp.loading[k]) return` 会让"上一次没回来时的重试"变成空操作。
      // 上一次还挂着的请求：不再发，但要把这一条算进首屏加载态 ——
      // 否则切视图时（例如总览正在拉 latest，切到关注）页头会空白到请求回来为止
      if (_dp.loading[k] && !force) { bootMark(k); return; }
      if (_dp.err[k] && !force) return; // 出错后等用户重试，不自动循环
      var seq = _dataSeq[k] = (_dataSeq[k] || 0) + 1;
      _dp.loading[k] = true; _dp.err[k] = null;
      // 这一份重新取了：上一次的截断标记不能留着（新结果没截就是没截）
      delete _dpTrunc[k];
      if (k === "latest") _dp.progress = null;
      bootMark(k);
      _bootAt[k] = Date.now();
      armBootWatch(k, seq);
      started = true;
      DATASETS[k]({ force: !!force, prio: !!prio, onProgress: k === "latest" ? updateFetchProgress : null }).then(function (r) {
        // 被更新的一轮接管时也要摘掉自己的首屏标记，否则页面会永远停在「加载中 n/N」
        disarmBootWatch(k);
        if (_dataSeq[k] !== seq) { bootDone(k); finishBoot(); return; }
        _dp.d[k] = r; _dp.loading[k] = false;
        if (k === "latest") { _dp.progress = null; _dp.followSeq = null; }
        _dp.dsAt[k] = r.fetchedAt || 0;
        _dp.dataAt[k] = r.mirrorAt || 0;
        // 这一集拿到新的了：撤掉降暗标记，全部撤完页头失败字样自然消失
        clearStale(k);
        stampHeaderTime();
        // 源列表不再由取数结果回吐（2026-12-10）：它是配置面，只由 ensureSourceList
        // 与 refreshAll 从 getStashBoxes 写；这里只把下拉的选中项同步一次。
        if (k === "latest") syncSourceSelect();
        // 本轮刷新记账要在 syncChrome 之前（afterDataset 里就会读进度和文案）
        if (_dp.refreshPending) delete _dp.refreshPending[k];
        bootDone(k);
        finishBoot();
        clearFailNoteIfRecovered();
        emitUnread();
        afterDataset(k);
        // SWR：陈旧缓存先出，后台那次拉取的结果挂在这里回填。不回填的话界面
        // 一直停在旧数据 —— 后台确实写进了缓存，但当前页要重进才看得到。
        if (r.refresh) r.refresh.then(function (fresh) {
          // 期间点了刷新 / 重试就作废：那一轮有自己的 seq，别用旧的盖新的
          if (_dataSeq[k] !== seq) return;
          if (!fresh) {
            // bgRefresh 失败会 resolve 成 null（不是异常）：缓存和数据都留着，这一块
            // 压暗 + 页头「2 天前快照 · 更新失败」，下一次成功自动撤（用户 2026-12-02）
            markStale(k, true);
            clearFailNoteIfRecovered();
            syncChrome();
            return;
          }
          _dp.d[k] = fresh;
          // SWR 回填也是一次换数据：分组顺序跟着新数据重排
          if (k === "latest") _dp.followSeq = null;
          _dp.dsAt[k] = fresh.fetchedAt || _dp.dsAt[k] || 0;
          _dp.dataAt[k] = fresh.mirrorAt || _dp.dataAt[k] || 0;
          clearStale(k);
          clearFailNoteIfRecovered();
          stampHeaderTime();
          if (k === "latest") syncSourceSelect();
          afterDataset(k);
        });
      }).catch(function (e) {
        disarmBootWatch(k);
        if (_dataSeq[k] !== seq) { bootDone(k); finishBoot(); return; }
        _dp.loading[k] = false;
        if (k === "latest") _dp.progress = null;
        _dp.err[k] = e;
        if (_dp.refreshPending) delete _dp.refreshPending[k];
        bootDone(k);
        finishBoot();
        afterDataset(k);
      });
    });
    // 重试要立刻有反馈：以前只清 err 不重绘，错误框会原地停到下次超时，
    // 看起来就是"点了重试毫无反应"（用户 2026-11-12）
    if (started && force && !quiet) {
      var patched = false;
      keys.forEach(function (k) { if (refreshModules([k])) patched = true; });
      if (!patched) render();
    }
  }
  // 数据集 → 依赖它的总览模块。落地时只重画这几块，别整页 innerHTML="" 重建：
  // 一重建就 6 块一起拆、封面重新解码、模块高度抖一次（实测文档高度 1523→1917）。
  var MODULES_OF_DATASET = {
    latest: ["actors", "latest", "preview", "performers"],
    trending: ["trending"],
    popular: ["trending"],     // 累计热度与热门共用「热门」模块
    studios: ["studios"],
    trendingPerf: ["performers"],
  };
  // 反查：一个模块要等它依赖的数据集全部落地才亮。「发现演员」同时吃 latest 和
  // trendingPerf —— 只按 MODULES_OF_DATASET 的话，latest 一到它就跟着亮了，但榜还
  // 没回来（实测 latest 1s、trendingPerf 4.6s，会亮 3 秒多才回填）。
  var MODULE_DEPS = {
    actors: ["latest"], latest: ["latest"], preview: ["latest"],
    performers: ["latest", "trendingPerf"],
    trending: ["trending"], studios: ["studios"],
  };
  // 「热门」模块的依赖随子 tab 换：累计热度时等 popular 落地才算亮
  function moduleDeps(mod) {
    if (mod === "trending") return [trendSub() === "popular" ? "popular" : "trending"];
    return MODULE_DEPS[mod] || [];
  }
  function moduleWaiting(mod) {
    var pend = _dp.refreshPending;
    if (!pend) return false;
    var deps = moduleDeps(mod);
    for (var i = 0; i < deps.length; i++) if (pend[deps[i]]) return true;
    return false;
  }
  // 刷新中：总览按模块降暗（各模块等自己的数据集），钻取/列表视图没有模块头，
  // 整片降暗。设置与已忽略管理不是数据视图，别把它们糊成半透明。
  var DATA_VIEWS = {
    latest: 1, preview: 1, trending: 1, studios: 1, follow: 1,
    performers: 1, perfFilter: 1, studioFilter: 1,
  };
  // 这一块里有数据集是「刷新失败、正在显示旧数据」：模块常驻降暗，直到成功
  function moduleStale(mod) {
    // 「热门」模块两套数据（近期 / 累计热度）共用一块：任一份是旧的就压暗，
    // 不跟当前子 tab 走 —— 刷新失败时切子 tab 也不该有一半亮着
    var deps = mod === "trending" ? ["trending", "popular"] : moduleDeps(mod);
    for (var i = 0; i < deps.length; i++) if (_dp.stale[deps[i]] === true) return true;
    return false;
  }
  function viewHasStale() {
    var keys = viewDataKeysWithHeader(_dp.view);
    for (var i = 0; i < keys.length; i++) if (_dp.stale[keys[i]] === true) return true;
    return false;
  }
  function syncBusyMarks() {
    var c = _dp.refs.content;
    if (!c) return;
    var on = !!(_dp.refreshing && _dp.refreshPending);
    var stale = viewHasStale();
    if (_dp.view !== "overview") {
      c.classList.toggle("is-refreshing", on && !!DATA_VIEWS[_dp.view]);
      c.classList.toggle("is-stale", stale && !!DATA_VIEWS[_dp.view]);
      return;
    }
    c.classList.remove("is-refreshing");
    c.classList.remove("is-stale");
    c.querySelectorAll(".ssd-dp-sec[data-mod]").forEach(function (s) {
      var mod = s.getAttribute("data-mod");
      // is-busy 会带转圈图标，只能表示「加载中」；旧数据压暗单独用 is-stale，
      // 否则失败后模块标题还在转，看着像永远没加载完
      s.classList.toggle("is-busy", !!(on && moduleWaiting(mod)));
      s.classList.toggle("is-stale", !!(stale && moduleStale(mod)));
    });
  }

  function afterDataset(k) {
    syncChrome();
    // 当前视图用不到这条数据（刷新会顺带拉另外几个数据集）：只更新页头，
    // 别整页重建 —— 重建会把当前视图的卡片全部重做，封面重新解码
    if (viewDataKeysWithHeader(_dp.view).indexOf(k) < 0) return;
    if (refreshModules([k])) return;
    render();
  }

  // 就地把这些数据集对应的模块换掉；返回 false = 当前视图不能局部刷新（调用方 render）
  function refreshModules(datasetKeys) {
    if (_dp.view !== "overview") return false;
    var c = _dp.refs.content;
    if (!c) return false;
    var rows = overviewRows();
    var ids = [];
    (datasetKeys || []).forEach(function (k) {
      (MODULES_OF_DATASET[k] || []).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
    });
    var done = 0;
    // 换模块会把卡片重建一遍：新 img 解码前卡高是矮的，文档瞬时变短，浏览器就把
    // 滚到底的人钳回顶部（实测 scrollTop 765→390→0，而 JS 一次都没写过它）。
    // 建完把位置写回去，下一帧再兜一次 —— 封面解码是在本任务之后才完成的。
    var keepY = pageScrollTop();
    ids.forEach(function (id) {
      if (!moduleShown(id)) return;
      var old = c.querySelector('.ssd-dp-sec[data-mod="' + id + '"]');
      if (!old || !old.parentNode) return;
      // 占位容器先插进原位置再建：trimRows 靠真实布局数每行列数，脱离文档会全塌成 1 列
      var holder = el("div", "ssd-dp-swap");
      old.parentNode.insertBefore(holder, old);
      old.parentNode.removeChild(old);
      renderModule(id, holder, rows);
      // 本轮刷新里「要等的东西已经到齐」的模块淡入回全亮；还要继续等的（发现演员
      // 等 trendingPerf）不加 —— 动画会盖掉 is-busy 的半透明，让它提前亮起来
      if (_dp.refreshPending && !moduleWaiting(id)) {
        var made = holder.querySelector(".ssd-dp-sec");
        if (made) made.classList.add("ssd-sec-brighten");
      }
      var p = holder.parentNode;
      while (holder.firstChild) p.insertBefore(holder.firstChild, holder);
      p.removeChild(holder);
      done++;
    });
    if (!done) return false;
    SSD.layoutCardGrid();
    applySelMarks();
    if (_dp.sel.on) syncSelBar();
    setPageScrollTop(keepY);
    // 刚重建的模块是新元素、没有 is-busy：「发现演员」要等 trendingPerf 时得把它
    // 重新标回降暗态，否则会在数据没到之前先亮一下
    syncBusyMarks();
    requestAnimationFrame(function () { setPageScrollTop(keepY); });
    return true;
  }


  // 4a：批量进度只刷新加载态文案；节流避免整页高频重绘（用户 2026-10-26）
  var _progressTimer = 0;
  function updateFetchProgress(done, total) {
    _dp.progress = { done: done, total: total };
    if (_progressTimer) return;
    _progressTimer = setTimeout(function () {
      _progressTimer = 0;
      // 总览的占位是骨架、不显示批次数 → 别为进度每 400ms 重画整页
      if (_dp.loading.latest && _dp.view !== "overview" && _dp.progress &&
          viewDataKeysWithHeader(_dp.view).indexOf("latest") >= 0) render();
    }, 400);
  }
  function loadingText() {
    var p = _dp.progress;
    if (!p || !(p.total > 1) || p.done >= p.total) return null;
    return tc("加载中… 已拉取 " + p.done + "/" + p.total + " 批",
      "Loading… " + p.done + "/" + p.total + " batches");
  }
  // 等这些数据集全部落地再回调。两条出口（都落地 / 60s 兜底）只能走一次，且都要
  // 把另一条清掉：兜底定时器不清的话，一分钟后又把 cb 跑一遍 —— 那次整页重绘就是
  // 「刷新完一直没动，过 1 分钟页面自己跳回顶部」的来源（实测：加载完 30s 后滚到底，
  // 61s 时 scrollTop 2043→0，而此时文档高度没变）。
  function pollSettled(keys, cb) {
    var done = false;
    var t = setInterval(function () {
      var busy = keys.some(function (k) { return _dp.loading[k]; });
      if (!busy) finish();
    }, 150);
    var bail = setTimeout(finish, 60000);
    function finish() {
      if (done) return;
      done = true;
      clearInterval(t);
      clearTimeout(bail);
      cb();
    }
  }
  // 源错误 → 具体原因（用户 2026-10-26：不再只显示 Unknown error）
  var ERR_KIND_TEXT = {
    timeout: ["请求超时：源响应太慢或被中断", "Timed out — the source did not respond in time"],
    network: ["无法连接：网络错误或源不可达", "Unreachable — network error"],
    auth: ["鉴权失败：检查该源 API Key，或账号是否已被源站禁用", "Auth failed — check this source's API key, or whether the account was disabled by the source"],
    ratelimit: ["源正在限流：已自动重试仍被拒绝，请稍后再试", "Rate limited — retried, try again shortly"],
    blocked: ["请求被源拒绝", "Rejected by the source"],
    graphql: ["源接口返回错误", "The source API returned an error"],
    parse: ["源返回了无法解析的响应", "Bad response from the source"],
    fatal: ["数据加载失败", "Failed to load data"],
    "no-ids": ["缺少 stash-box 编号", "No stash-box ID"],
    // 历史路径可能还留着这个 kind（以前四处 throw 写死 "box"）：给个兜底，别落 unknown
    box: ["请求被源拒绝", "Rejected by the source"],
    unknown: ["未知错误", "Unknown error"],
  };
  // 浏览器 / 反代层直接连不上服务端时，fetch 只给一句 "Failed to fetch"：
  // 插件通道（runPluginOperation）的失败没有 ssdKind，落到 unknown 就成了
  // 「未知错误（Failed to fetch）」（2026-12-12 弱网实测）。统一认成网络层。
  function isNetErr(msg) {
    return /failed to fetch|networkerror|load failed|network request failed/i
      .test(String(msg || ""));
  }
  function errText(e) {
    if (!e) return tc("未知错误", "Unknown error");
    if (e.ssdKind === "no-box") return tc(
      "未配置 stash-box — 请在 设置 → 元数据提供者 中添加一个实例",
      "No stash-box configured — add one under Settings → Metadata Providers");
    if (!e.ssdKind && isNetErr(e.message)) return tc(
      "连不上 Stash 服务端（网络中断、反向代理不可用或被拦截）",
      "Cannot reach the Stash server (offline, proxy down or blocked)");
    var pair = ERR_KIND_TEXT[e.ssdKind] || ERR_KIND_TEXT.unknown;
    var zh = pair[0], en = pair[1];
    // 明细一律附上：以前只有 "HTTP xxx" 才拼进去，于是 TPDB 在发现页的任何
    // 异常都只剩一句 "Unknown error"，用户和作者都拿不到线索（论坛反馈）
    var detail = String(e.message || "").trim();
    if (detail && detail !== "unknown") {
      if (detail.length > 160) detail = detail.slice(0, 160) + "…";
      zh += "（" + detail + "）";
      en += " (" + detail + ")";
    }
    return tc(zh, en);
  }

  // ── 场景卡（SSD.buildSceneCard 原生结构 1:1 + 发现页徽标装饰）────────────
  function localPerfMaps() {
    var d = _dp.d.latest, m = {};
    if (d && d.linked && d.source) {
      var map = {};
      d.linked.forEach(function (p) { map[String(p.stashId).toLowerCase()] = { id: p.localId, name: p.name, image_path: p.image }; });
      m[String(d.source.endpoint).toLowerCase()] = map;
    }
    return m;
  }
  function cardCtx() {
    // queryBoxes 传空：发现页按源查询（单源目标），封面左下角不显示源名徽标
    // （buildSceneCard 仅在多源上下文渲染该徽标）— 用户 2026-10-25
    var maps = localPerfMaps();
    // 场景弹窗的头像卡读的是主模块的 _state.localPerformerMaps（只有演员页会填）。
    // 发现页算好的库内演员映射在这儿交过去，否则点开弹窗时库内演员也只能走源站头像。
    if (SSD.setLocalPerformerMaps) SSD.setLocalPerformerMaps(maps);
    return { zoom: 0, queryBoxes: [], localPerformerMaps: maps };
  }
  // decorateCard：预告"X 天后"绿标（替换 buildSceneCard 的黄色彩点）、
  // 热门榜"库内"小角标（§5）、关注未读红框（§3.4）
  function decorateCard(card, item, opts) {
    opts = opts || {};
    var sc = item.scene || {};
    // 角标挂在 .thumbnail-section（与原生 .studio-overlay 同级）而不是
    // .scene-card-preview：sfwswitch（社区「NSFW 模糊」插件）给 preview 整体上
    // blur(30px)，filter 作用于整个子树，角标会被一起糊掉（用户 2026-10-28）。
    var badgeHost = card.querySelector(".thumbnail-section") || card.querySelector(".scene-card-preview");
    if (badgeHost) {
      // 角标归拢进一个竖向堆叠的容器：① 多个角标同时出现时（预告 + 库内演员）
      // 不再互相压在同一坐标上；② 位置由容器一处控制，「默认角标位置」才能只切
      // 一个属性（用户 2026-10-28）。发现页的源徽章恒不渲染（cardCtx 传空
      // queryBoxes），容器里实际是 预告 / 距今天数 / 库内演员。
      var badgeBox = badgeHost.querySelector(".ssd-badges");
      if (!badgeBox) {
        badgeBox = el("div", "ssd-badges");
        var moved = badgeHost.querySelectorAll(".ssd-overlay-box, .ssd-overlay-preview");
        for (var bi = 0; bi < moved.length; bi++) badgeBox.appendChild(moved[bi]);
        badgeHost.appendChild(badgeBox);
      }
      // 榜单名次（热门 / 累计热度）：位次是源站给的原始顺序，本地按性别偏好或
      // 番号去重剔掉的条目会让编号跳号 —— 那正是要让人看见的（用户 2026-12-09）。
      if (opts.rank && item.rank) {
        var rankBadge = el("span", "ssd-overlay-rank", "#" + item.rank);
        rankBadge.title = tc("榜单第 " + item.rank + " 位（源站顺序）",
          "Rank " + item.rank + " (source order)");
        badgeBox.appendChild(rankBadge);
      }
      // 「在库中」：热门榜保留完整榜单后，已入库的片靠这个徽章标出来
      // （用户 2026-11-06）。与「库内演员」不是一回事 —— 那条指的是这部片里有你
      // 库内的演员，两者可以同时出现，所以插到堆叠容器最上面单独一个。
      if (opts.owned && item.owned && !card.querySelector(".ssd-overlay-owned")) {
        var ownBadge = el("span", "ssd-overlay-owned", tc("在库中", "In library"));
        ownBadge.title = tc("这部片已在你的本地库中。点开它", "This scene is already in your library. Click to open it");
        // K7：「在库中」可点，打开库里那条（已知编号的按编号查，再退到番号）
        if (SSD.ownedLabelClick) SSD.ownedLabelClick(ownBadge, item);
        badgeBox.insertBefore(ownBadge, badgeBox.firstChild);
      }
      if (opts.days) {
        var old = badgeBox.querySelector(".ssd-overlay-preview");
        if (old) old.remove();
        if (sc.release_date && sc.release_date > SSD.localDateStr(new Date())) {
          badgeBox.appendChild(el("span", "ssd-overlay-days", daysUntilText(sc.release_date)));
        }
      }
      // 徽章语义是「这部片里有你库内的演员」，不是「这部片已入库」——
      // 原本文案只写「库内」被读成后者（用户 2026-10-28 反馈）。
      // hasLocalPerformer 只在热门榜赋值，opts.inlib 再兜一层，防止将来别的
      // 数据集带上该字段时误显示。
      if (opts.inlib && item.hasLocalPerformer) {
        // 英文角标要短到与中文「库内演员」等宽（"Known performer" 在窄卡上压
        // 掉半张封面），缩写取 "Known"，完整解释放 title（用户 2026-10-28）
        var libBadge = el("span", "ssd-overlay-inlib", tc("库内演员", "Known"));
        libBadge.title = tc("这部片里有你库内的演员", "Features a performer in your library");
        badgeBox.appendChild(libBadge);
      }
    }
    if (opts.unread) {
      // opts.unread 既可以是 true（所有未读都画），也可以是函数
      //（总览默认视图 / 最新-预告按关注侧未读集合逐条判定，别把未关注演员的新片标红）。
      var markUnread = typeof opts.unread === "function" ? !!opts.unread(item) : true;
      // 红框只在"计入统计"时才画：默认预告不进未读（用户 2026-10-27）。
      // 关闭统计时点预告也不写已读 —— 发布后应该按已发布未读重新出现。
      if (markUnread && !readIs(item.endpoint, sc.id) && (notifyPreviewScenes() || !isPreviewScene(sc))) {
        card.classList.add("ssd-card-new");
      }
      // 点开即已读：不再只限「画了红框」的卡。总览 / 最新里按关注口径没标红的
      // 未关注演员卡，用户查看后仍要写入同一份已读记录，切到关注 / 演员详情 /
      // 工作室时才会同步消失（用户 2026-12-03）。
      card.addEventListener("click", function () {
        if (!notifyPreviewScenes() && isPreviewScene(sc)) return;
        if (readIs(item.endpoint, sc.id)) return;
        readMark(item.endpoint, sc.id);
        card.classList.remove("ssd-card-new");
        emitUnread();
        // 点开一条不重建（用户 2026-12-02）：整页 render 会把弹窗箭头/横滑手里
        // 握着的卡片节点换掉，之后在游离节点上摘红框，屏幕上的那张永远留着。
        // 计数与「全部已读」按钮由 paintFollowCounts 就地改，顺序由快照冻住。
        paintFollowCounts();
      });
    }
    return card;
  }
  // 列表模式（一个场景一行）下的未读标记：表格行画不出卡片那圈红框，改给 <tr>
  // 打 ssd-row-new（判定口径与卡片完全一致），封面描红 + 整行淡红底（背景层），见 CSS。
  // 「记已读」只挂在封面链接上 —— 那才是打开场景弹窗的入口（用户 2026-10-28：
  // 光点行不该算看过）。标题列是跳 stash-box 的新标签页，也不算。
  // 不重排整表：此刻正在冒泡的可能是一个 target=_blank 的 <a>，重建表格有打断
  // 跳转的风险，所以只摘本行的标记，计数交给 emitUnread()。
  function decorateUnreadRows(tbl, items, unread) {
    var rows = tbl.querySelectorAll("tbody tr");
    for (var i = 0; i < items.length && i < rows.length; i++) {
      (function (row, it) {
        var sc = it && it.scene;
        if (!sc) return;
        var markUnread = typeof unread === "function" ? !!unread(it) : !!unread;
        var coverLink = row.querySelector("td.cover_image-data a");
        if (!coverLink) return;
        // 列表模式也只把「点封面」当查看：即使这一行没画红框（未关注演员），
        // 打开弹窗后也要记已读，供关注 / 演员详情 / 工作室同步。
        coverLink.addEventListener("click", function () {
          if (!notifyPreviewScenes() && isPreviewScene(sc)) return;
          if (readIs(it.endpoint, sc.id)) return;
          readMark(it.endpoint, sc.id);
          row.classList.remove("ssd-row-new");
          emitUnread();
          // 列表模式点开一条也不 render，顶部数字得就地改（用户 2026-11-01）
          paintFollowCounts();
        });
        if (!markUnread) return;
        if (readIs(it.endpoint, sc.id)) return;
        if (!notifyPreviewScenes() && isPreviewScene(sc)) return;
        row.classList.add("ssd-row-new");
      })(rows[i], items[i]);
    }
  }
  function sceneGrid(items, opts) {
    opts = opts || {};
    // unread: "follow" —— 只标关注演员名下的未读场景（关注页、最新-预告，
    // 以及开关开启时的总览「即将发布」模块）。
    // true —— 标出所有未读场景（总览「最新发布」与最新-已发布选「未读场景」时）。
    // 不传 —— 热门模块只做展示，不标红；readable:false 同时拦住弹窗内翻页触发的
    // ssd:scene-viewed 写已读（榜单里的卡不该被翻页顺手读掉）。
    var unread = opts.unread;
    if (unread === "follow") {
      var unreadKeys = followUnreadKeys();
      unread = function (it) { return !!unreadKeys[sceneKey(it.endpoint, it.scene.id)]; };
    }
    if (_dp.mode === "list" && opts.allowList) {
      var tbl = SSD.buildSceneTable(items, opts);
      // 多选态靠 host.__ssdItem 找回条目：卡片与表格行都挂一份，选择逻辑
      // 就不用再猜「这一行对应哪个 item」（表格行没有 dataset 可依赖）
      var rows = tbl.querySelectorAll("tbody tr");
      for (var ri = 0; ri < rows.length && ri < items.length; ri++) {
        rows[ri].__ssdItem = items[ri];
        if (opts.readable === false) rows[ri].setAttribute("data-no-read", "1");
      }
      if (unread) decorateUnreadRows(tbl, items, unread);
      return tbl;
    }
    var grid = el("div", "ssd-card-grid");
    grid.setAttribute("data-zoom", "0");
    var ctx = cardCtx();
    items.forEach(function (it, i) {
      var card = decorateCard(SSD.buildSceneCard(it, i, ctx), it, Object.assign({}, opts, { unread: unread }));
      if (opts.readable === false) card.setAttribute("data-no-read", "1");
      card.__ssdItem = it;
      grid.appendChild(card);
    });
    return grid;
  }

  // ── 多选（§8 / §13.3）────────────────────────────────────────────────────
  // 形态照用户实测的 Stash 原生：原筛选栏原地变身，不新增浮层；进入后只能选
  // 当前页（搜索/排序/数据源/每页/翻页全部隐藏 —— 它们都会改「当前页装的是哪些
  // 片」，留着会让已选卡片错位甚至整批跑到别的页去）。
  //
  // 选择集只有一份（用户 2026-10-29：总览同时有场景和演员，不能两套逻辑）：
  // 场景 item 保持 stash-box 原样（.scene.id），演员包成
  // {__kind:"performer", endpoint, performer:{stashId,name,image}}。
  // key 前缀 s: / p: 把两类隔开，同一位演员在多个模块出现也只算一次。
  var _selProg = "";
  // 多选上限（用户 2026-11-29）：一页最多 96 项，再容纳搜索找到的条目，取 192。
  // 超出时点选/全选整次失败并给一句提示 —— 不做「选一半」，半选状态比失败更难解释。
  var SEL_MAX = 192;
  function selToastOverflow(keepN, addN) {
    var msg = keepN
      ? tc("已选 " + keepN + " 项，再加 " + addN + " 项会超过上限 " + SEL_MAX + "，请先取消一些",
           "Selected " + keepN + ", adding " + addN + " would exceed the limit of " + SEL_MAX)
      : tc("最多选 " + SEL_MAX + " 项，请先取消一些再继续",
           "At most " + SEL_MAX + " items — deselect some first");
    try { SSD.toast(msg, { duration: 5000 }); } catch (_) {}
  }
  function selKey(it) {
    var ep = String((it && it.endpoint) || "").toLowerCase();
    if (it && it.__kind === "performer") {
      return "p:" + ep + ":" + String((it.performer && it.performer.stashId) || "").toLowerCase();
    }
    return "s:" + ep + ":" + String((it && it.scene && it.scene.id) || "").toLowerCase();
  }
  function selKind(it) { return (it && it.__kind === "performer") ? "performer" : "scene"; }
  function selHas(it) { return !!_dp.sel.keys[selKey(it)]; }
  function selToggle(it) {
    if (!it) return;
    var k = selKey(it);
    if (_dp.sel.keys[k]) {
      delete _dp.sel.keys[k];
      _dp.sel.items = _dp.sel.items.filter(function (x) { return selKey(x) !== k; });
    } else {
      if (_dp.sel.items.length >= SEL_MAX) { selToastOverflow(0, 1); return; }
      _dp.sel.keys[k] = 1;
      _dp.sel.items.push(it);
    }
    syncSelBar();
    applySelMarks();
  }
  // 当前页可选项：直接从 DOM 取（卡片与表格行都挂了 __ssdItem），这样「本页」
  // 的口径永远等于用户眼前看到的那些，不用另存一份列表跟着各视图同步
  function pageSelItems() {
    var c = _dp.refs.content, out = [];
    if (!c) return out;
    c.querySelectorAll(".scene-card, .ssd-scene-table tbody tr, .ssd-dp-mini").forEach(function (n) {
      if (n.__ssdItem) out.push(n.__ssdItem);
    });
    return out;
  }
  // 多选动作按页面类型分工（用户 2026-12-04）：
  //   · 场景页只给「已读」，不再出现「关注」；演员页只给「关注」，不出现「已读」
  //   · 最新-预告只在「预告也计入统计」开启时给「已读」（此时预告等同已发布）；
  //     热门始终两个都不显示
  //   · 「入库」只处理当前页真正能入库的那一类：总览只入库场景，演员页只入库演员
  // 同一份按钮在桌面与窄屏（多选栏落第二行）共用，显隐只由这里决定，不另做移动端分支。
  function selProfile() {
    var view = _dp.view;
    if (view === "overview") {
      return { follow: true, read: false, import: true, importKind: "scene" };
    }
    if (view === "follow") {
      return { follow: false, read: true, import: true, importKind: "scene" };
    }
    if (view === "latest") {
      // 预告：开关关闭时预告不写已读（开映后要按已发布未读重新出现）；
      // 开启时它就是已发布，批量「已读」也照给。
      if (latestSub() === "preview") {
        return { follow: false, read: !!notifyPreviewScenes(), import: true, importKind: "scene" };
      }
      return { follow: false, read: true, import: true, importKind: "scene" };
    }
    if (view === "trending") {
      return { follow: false, read: false, import: true, importKind: "scene" };
    }
    if (view === "performers") {
      var src = dpPrefs().perfSrc || "co";
      // 本地有更新里的演员已经在库，入库只会全部跳过；这里只留关注/忽略
      if (src === "local") {
        return { follow: true, read: false, import: false, importKind: "performer" };
      }
      // 共同出演 / 热门演员榜：这些演员通常还没入库，保留入库、去掉关注
      return { follow: false, read: false, import: true, importKind: "performer" };
    }
    if (view === "perfFilter" || view === "studios" || view === "studioFilter") {
      return { follow: false, read: true, import: true, importKind: "scene" };
    }
    return { follow: true, read: false, import: true, importKind: "scene" };
  }
  function syncSelBar() {
    var refs = _dp.refs;
    if (!refs.selCount) return;
    var n = _dp.sel.items.length;
    var pageList = pageSelItems();
    var pageN = pageList.length;
    // 已选里有多少在当前列表上（用户 2026-11-29）：搜索能换掉眼前这批卡，
    // 先选后搜时已于列表外仍算已选，必须让用户看得出来
    var onList = 0;
    for (var pi = 0; pi < pageList.length; pi++) if (selHas(pageList[pi])) onList++;
    var offList = Math.max(0, n - onList);
    var scN = 0, pfN = 0;
    _dp.sel.items.forEach(function (it) { if (selKind(it) === "performer") pfN++; else scN++; });
    if (_dp.sel.busy) {
      refs.selCount.innerHTML = '<b class="ssd-dp-selprog">' + (_selProg || "…") + "</b>";
    } else {
      // 「本页 N」是弱化说明：不进多选的人不会误解成跨页全选。
      // 总览里场景/演员混在一页，再拆一句「场景 2 · 演员 1」，否则「已选 3」
      // 对不上眼前任何一类卡（用户 2026-10-29）。
      // 「已选」两个字单独包一层（2026-10-30）：窄屏多选栏放不下整句，CSS
      // 直接隐藏这个 span 与后面的说明，只留数字，和演员页 tab 同款。
      var lab = '<span class="ssd-dp-selcount-lb">' + tc("已选", "Selected") + "</span>";
      var mix = scN && pfN
        ? "<i>· " + tc("场景 " + scN + " · 演员 " + pfN, scN + " scenes · " + pfN + " performers") + "</i>"
        : offList
          ? "<i>· " + tc("其中 " + offList + " 项不在列表里", offList + " not in this list") + "</i>"
          : "<i>· " + tc("本页 " + pageN + " 项", pageN + " on page") + "</i>";
      refs.selCount.innerHTML = SSD.isZh()
        ? lab + "<b>" + n + "</b>" + mix
        : "<b>" + n + "</b>" + lab + mix;
    }
    if (refs.selIgnore) refs.selIgnore.disabled = !n || _dp.sel.busy;
    // 动作按钮按页面类型显隐：桌面与窄屏「更多」共用同一份 DOM
    var prof = selProfile();
    function showSelAct(btn, on) {
      if (!btn) return;
      btn.style.display = on ? "" : "none";
      btn.setAttribute("aria-hidden", on ? "false" : "true");
    }
    showSelAct(refs.selFollow, prof.follow);
    showSelAct(refs.selRead, prof.read);
    showSelAct(refs.selImport, prof.import);
    if (refs.selFollow) refs.selFollow.disabled = !pfN || _dp.sel.busy;
    if (refs.selRead) refs.selRead.disabled = !scN || _dp.sel.busy;
    if (refs.selImport) {
      // 总览只入库场景、演员页只入库演员：所选里没有对应类型时置灰
      var importN = prof.importKind === "performer" ? pfN : scN;
      refs.selImport.disabled = !importN || _dp.sel.busy;
    }
    if (refs.selAll) {
      // 复选框图案自己就是状态显示：本页全选后填成「已勾选」，否则空盒
      var allOn = pageN > 0 && n >= pageN;
      refs.selAll.classList.toggle("on", allOn);
      refs.selAll.innerHTML = allOn ? I.selectOn : I.select;
      refs.selAll.title = allOn ? tc("取消全选", "Deselect this page") : tc("全选本页", "Select this page");
    }
  }
  function setSelProgress(t) { _selProg = t; syncSelBar(); }
  function applySelMarks() {
    var c = _dp.refs.content, page = _dp.refs.page;
    if (!c) return;
    if (page) page.classList.toggle("is-selecting", _dp.sel.on);
    if (!_dp.sel.on) return;
    c.querySelectorAll(".scene-card").forEach(function (card) {
      var it = card.__ssdItem;
      if (!it) return;
      var on = selHas(it);
      card.classList.toggle("is-sel", on);
      var box = card.querySelector(".ssd-dp-selbox");
      if (!box) { box = el("span", "ssd-dp-selbox"); card.appendChild(box); }
      box.innerHTML = on ? I.check : "";
    });
    // 列表模式画不了卡片那圈勾选，改成封面格上的勾选圈 + 整行淡底
    c.querySelectorAll(".ssd-scene-table tbody tr").forEach(function (row) {
      var it = row.__ssdItem;
      if (!it) return;
      var on = selHas(it);
      row.classList.toggle("is-sel", on);
      var cell = row.querySelector("td");
      if (!cell) return;
      var box = cell.querySelector(".ssd-dp-selbox");
      if (!box) { box = el("span", "ssd-dp-selbox"); cell.appendChild(box); }
      box.innerHTML = on ? I.check : "";
    });
    // 演员小卡（总览「有新发布的演员」/ 本地有更新 / 共同出演）：勾选圈贴卡片
    // 左上角，正好压在头像边缘上；卡片本身是行式，不需要动布局
    c.querySelectorAll(".ssd-dp-mini").forEach(function (card) {
      var it = card.__ssdItem;
      if (!it) return;
      var on = selHas(it);
      card.classList.toggle("is-sel", on);
      var box = card.querySelector(".ssd-dp-selbox");
      if (!box) { box = el("span", "ssd-dp-selbox"); card.appendChild(box); }
      box.innerHTML = on ? I.check : "";
    });
  }
  function enterSel() {
    if (_dp.sel.on || _dp.sel.busy) return;
    _dp.sel.on = true;
    _dp.sel.keys = {};
    _dp.sel.items = [];
    syncChrome();
    applySelMarks();
  }
  // 退出不重渲染：多选前后是同一批数据，重建 DOM 只会丢滚动位置
  function exitSel() {
    if (!_dp.sel.on) return;
    _dp.sel.on = false;
    _dp.sel.keys = {};
    _dp.sel.items = [];
    _selProg = "";
    var page = _dp.refs.page;
    if (page) page.classList.remove("is-selecting");
    var c = _dp.refs.content;
    if (c) {
      c.querySelectorAll(".ssd-dp-selbox").forEach(function (n) { n.remove(); });
      c.querySelectorAll(".is-sel").forEach(function (n) { n.classList.remove("is-sel"); });
    }
    syncChrome();
    // 计数栏文本只有 syncSelBar 会写。批量入库时它被换成「演员 1/3…」这类进度，
    // 退出多选若不回写，下次进多选会在勾选任何东西之前先显示上一次的进度文案
    syncSelBar();
  }
  function selAllPage() {
    var page = pageSelItems();
    if (!page.length) return;
    var allOn = page.every(selHas);
    // 别的页/别的视图残留的选中项原样保留（搜索后不清空，见 selToggle 的持久 keys）
    var keep = _dp.sel.items.filter(function (it) { return page.indexOf(it) === -1; });
    // 超出上限整次失败（用户 2026-11-29）：不做部分全选
    if (!allOn && keep.length + page.length > SEL_MAX) {
      selToastOverflow(keep.length, page.length);
      return;
    }
    _dp.sel.items = keep.slice();
    _dp.sel.keys = {};
    keep.forEach(function (it) { _dp.sel.keys[selKey(it)] = 1; });
    if (!allOn) {
      page.forEach(function (it) {
        _dp.sel.keys[selKey(it)] = 1;
        _dp.sel.items.push(it);
      });
    }
    syncSelBar();
    applySelMarks();
  }

  // ── 批量忽略（§8）：场景与演员混选时分流，两类各有自己的存储结构 ─────────
  function batchIgnoreSelected() {
    var items = _dp.sel.items.slice();
    if (!items.length || !SSD.dpIgnore) return;
    var sceneKeys = [], perfKeys = [], dropped = 0, failed = 0, already = 0, firstErr = "", stale = false;
    // 串行提交（2026-12-01 起忽略也写服务器）：并发会各带旧 rev 互相撞 stale
    var chain = Promise.resolve();
    items.forEach(function (it) {
      chain = chain.then(function () {
        if (selKind(it) === "performer") {
          var p = it.performer || {};
          if (SSD.dpIgnore.isPerformerIgnored(it.endpoint, p.stashId)) { already++; return; }
          return SSD.dpIgnore.ignorePerformer({
            endpoint: it.endpoint, stashId: p.stashId, name: p.name, image: p.image,
            aliases: p.aliases, country: p.country, birthdate: p.birthdate, gender: p.gender,
          }).then(function (rp) {
            if (rp && rp.ok) perfKeys.push(rp.key);
            else { failed++; if (!firstErr) { firstErr = (rp && rp.error) || ""; stale = !!(rp && rp.stale); } }
          });
        }
        if (SSD.dpIgnore.isSceneIgnored(it.endpoint, it.scene && it.scene.id)) { already++; return; }
        return SSD.dpIgnore.ignoreScene(it).then(function (r) {
          if (r && r.ok) { sceneKeys.push(r.key); dropped += r.dropped || 0; }
          else { failed++; if (!firstErr) { firstErr = (r && r.error) || ""; stale = !!(r && r.stale); } }
        });
      });
    });
    chain.then(function () {
    exitSel();
    try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
    if (!sceneKeys.length && !perfKeys.length) {
      // 选中的全是已忽略项：不是写失败，别报「存储写不进去」（用户 2026-10-30）
      SSD.toast(already
        ? tc("选中的 " + already + " 项都已在忽略列表里，无需重复忽略",
             "Selected " + already + " items are already ignored")
        : SSD.dpIgnore.failText({ error: firstErr, stale: stale }), { duration: 8000 });
      return;
    }
    var parts = [];
    if (sceneKeys.length) parts.push(tc(sceneKeys.length + " 部场景", sceneKeys.length + " scenes"));
    if (perfKeys.length) parts.push(tc(perfKeys.length + " 位演员", perfKeys.length + " performers"));
    var msg = tc("已忽略 ", "Ignored ") + parts.join(tc("、", " / ")) +
      (failed ? tc(" · " + failed + " 项没存上", " · " + failed + " failed to save") : "");
    if (dropped) msg += tc(" · 超出上限，淘汰最旧 " + dropped + " 条",
                           " · cap reached, dropped " + dropped + " oldest");
    SSD.toast(msg, {
      actionText: tc("撤销", "Undo"),
      duration: 6000,
      onAction: function () {
        var undo = Promise.resolve(), bad = 0;
        sceneKeys.forEach(function (k) {
          undo = undo.then(function () { return SSD.dpIgnore.remove("scenes", k).then(function (r) { if (!r.ok) bad++; }); });
        });
        perfKeys.forEach(function (k) {
          undo = undo.then(function () { return SSD.dpIgnore.remove("performers", k).then(function (r) { if (!r.ok) bad++; }); });
        });
        undo.then(function () {
          if (bad) SSD.toast(SSD.dpIgnore.failText({ error: tc(bad + " 条没恢复", bad + " could not be restored") }), { duration: 8000 });
        });
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
      },
    });
    });
  }

  // ── 批量已读（用户 2026-12-04）：场景页的多选动作 ─────────────────────
  // 只处理选中的场景；同一部片在关注分组里出现多次时按 endpoint:id 去重。
  // 写本地后立刻重绘，把红框和未读计数一起收掉，再交给 readFlush 批量提交。
  function batchReadSelected() {
    var items = _dp.sel.items.filter(function (it) {
      return selKind(it) === "scene" && it.scene && it.scene.id;
    });
    if (!items.length) return;
    var seen = {}, pairs = [];
    items.forEach(function (it) {
      var k = sceneKey(it.endpoint, it.scene.id);
      if (seen[k]) return;
      seen[k] = 1;
      pairs.push([it.endpoint, it.scene.id]);
    });
    if (!pairs.length) return;
    readMarkAll(pairs);
    exitSel();
    emitUnread();
    render();
    SSD.toast(tc("已标记 " + pairs.length + " 部为已读",
                 "Marked " + pairs.length + " scene(s) as read"));
  }

  // ── 批量关注（用户 2026-10-29）：只对选中的演员生效 ─────────────────────
  // 关注要写服务器，改成串行：并发写会让后一条带旧 rev 撞 stale。
  function batchFollowSelected() {
    var items = _dp.sel.items.filter(function (it) { return selKind(it) === "performer"; });
    if (!items.length) return;
    var todo = items.filter(function (it) {
      var p = it.performer || {};
      return p.stashId && !followHas(p.stashId);
    });
    if (!todo.length) {
      exitSel();
      emitUnread();
      SSD.toast(tc("这些演员都已关注", "Already following"));
      return;
    }
    var n = 0, failed = 0, chain = Promise.resolve();
    todo.forEach(function (it) {
      var p = it.performer || {};
      chain = chain.then(function () {
        return followToggle({
          stashId: p.stashId, endpoint: it.endpoint || "", name: p.name || "",
          image: p.image || null, localId: p.localId || null,
        }).then(function (on) { if (on) n++; else failed++; });
      });
    });
    chain.then(function () {
      exitSel();
      emitUnread();
      var msg = n ? tc("已关注 " + n + " 位演员", "Following " + n + " performer(s)")
                  : tc("没有关注成功", "Nothing was followed");
      if (failed) msg += tc("，" + failed + " 位保存失败", ", " + failed + " failed to save");
      SSD.toast(msg);
    });
  }

  // ── 批量入库（§9）───────────────────────────────────────────────────────
  // 串行 + 150ms 间隔：演员建档与 sceneCreate 都是本地 GQL，_boxRateLimiter 管
  // 不到；并发几条就会把 Stash 的 SQLite 锁到写超时。个别演员建档失败由
  // executePerformerPlan 内部跳过，不中止整条。
  function batchImportSelected() {
    if (_dp.sel.busy) return;
    var all = _dp.sel.items.slice();
    if (!all.length) return;
    if (!SSD.planSceneImport || !SSD.submitSceneImport) {
      SSD.toast(tc("入库组件未就绪，刷新页面再试", "Import is not ready — reload the page"));
      return;
    }
    var prof = selProfile();
    var perfItems = [], sceneItems = [];
    all.forEach(function (it) {
      var kind = selKind(it);
      // 总览可能同时选中演员与场景：按当前页的动作分工只取一类
      if (kind === "performer") {
        if (prof.importKind === "performer") perfItems.push(it);
      } else if (prof.importKind === "scene") {
        sceneItems.push(it);
      }
    });
    if (!perfItems.length && !sceneItems.length) {
      SSD.toast(tc("当前页的「入库」只处理" + (prof.importKind === "performer" ? "演员" : "场景"),
                   "Add on this page only handles " + (prof.importKind === "performer" ? "performers" : "scenes")));
      return;
    }
    _dp.sel.busy = true;
    _selProg = tc("准备中…", "Preparing…");
    syncSelBar();
    var total = sceneItems.length, at = 0, ok = 0, skip = 0, lastErr = "";
    var failed = [];
    var codeSet = {};

    // ① 演员：一次本地索引 + 串行建档（已有同源 id 的算「跳过」，不重复建）
    var perfStep = Promise.resolve();
    if (perfItems.length) {
      if (!SSD.batchAddPerformers) {
        failed = failed.concat(perfItems);
      } else {
        perfStep = SSD.batchAddPerformers(
          perfItems.map(function (it) {
            var p = it.performer || {};
            return { endpoint: it.endpoint, stashId: p.stashId, name: p.name, image: p.image };
          }),
          function (done, tot) {
            setSelProgress(tc("演员 " + done + "/" + tot + "…", "performers " + done + "/" + tot + "…"));
          }
        ).then(function (r) {
          ok += (r && r.ok) || 0;
          skip += (r && r.exist) || 0;
          if (r && r.failedIdx && r.failedIdx.length) {
            r.failedIdx.forEach(function (i) { if (perfItems[i]) failed.push(perfItems[i]); });
            lastErr = r.lastErr || lastErr;
          }
        }).catch(function (e) {
          lastErr = (e && e.message) || String(e);
          failed = failed.concat(perfItems);
        });
      }
    }

    perfStep.then(function () {
      if (!total) return finish();
      // ② 场景：重复 code 跳过（§9）。一次拉全量 code 建集合 —— 逐条 q= 查会变成
      // N 次往返，且大库里 q= 是模糊匹配，"ABC-123" 会撞上 "ABC-1234"
      SSD.callGQL("query{findScenes(filter:{per_page:-1}){scenes{code}}}").then(function (d) {
        (((d || {}).findScenes || {}).scenes || []).forEach(function (s) {
          if (s.code) codeSet[String(s.code).trim().toLowerCase()] = 1;
        });
      }).catch(function () { /* 拉不到就只按 stash_id 判重，不挡入库 */ }).then(next);
    });

    function next() {
      if (at >= total) return finish();
      var it = sceneItems[at++];
      var sc = it.scene || {};
      setSelProgress(tc(at + "/" + total + " 入库中…", at + "/" + total + " importing…"));
      var ck = sc.code ? String(sc.code).trim().toLowerCase() : "";
      if (ck && codeSet[ck]) { skip++; return tick(); }
      SSD.planSceneImport(it, sc).then(function (draft) {
        return SSD.submitSceneImport(draft, SSD.pickFromPrefs(draft));
      }).then(function (created) {
        // 判重命中（本地已有同 stash_id / 同番号）算「跳过」，不是新建
        if (created && created.existed) skip++; else ok++;
        try { readMark(it.endpoint, sc.id); } catch (_) {}
        var k = selKey(it);
        delete _dp.sel.keys[k];
        _dp.sel.items = _dp.sel.items.filter(function (x) { return selKey(x) !== k; });
        // 交给页面：已入库的卡片从「最新」里消失（监听侧 debounce 400ms，
        // 批量期间连续派发只会一路推迟到结束，正合适）
        document.dispatchEvent(new CustomEvent(SSD.SCENE_SAVED_EVENT, { detail: { item: it }, bubbles: true }));
        tick();
      }).catch(function (e) {
        lastErr = (e && e.message) || String(e);
        console.warn("[SSD] batch import failed:", sc.id, e);
        failed.push(it);
        tick();
      });
    }
    function tick() { setTimeout(next, 150); }
    function finish() {
      _dp.sel.busy = false;
      _selProg = "";
      // 失败项留在选择集里：原地重试比让用户重新翻页找片现实
      _dp.sel.items = failed.slice();
      _dp.sel.keys = {};
      failed.forEach(function (it) { _dp.sel.keys[selKey(it)] = 1; });
      if (!failed.length) exitSel(); else { syncSelBar(); applySelMarks(); }
      // 汇总只给三个符号：✓ 成功 / ! 跳过 / ✕ 失败。失败原因塞进 title，
      // 不再拼进正文（一句话四个数字会把提示条拉得很长）
      SSD.toast("", {
        html: SSD.importSummary(ok, skip, failed.length),
        title: failed.length && lastErr ? lastErr : "",
        duration: 6000,
      });
      _dp.d.latest = null;
      _dp.d.studios = null;
      ensureData(viewDataKeysWithHeader(_dp.view));
    }
  }


  // 迷你卡副标题「最新 <日期>」：日期整体不可断行，窄卡上只会折在「最新 」之后，
  // 不会出现「2026-10-」/「08」这种把日期劈成两半的断法（用户 2026-10-27 极窄屏）。
  // 英文用 last 而不是 newest：768 四列时文字列约 95px，newest 需 98px 会截断；
  // last 约 79px，能留出余量（用户 2026-12-04 iPad mini 实测）。
  function subLatest(day) {
    return tc("最新 ", "last ") + '<span class="ssd-dp-nw">' + (day || "—") + "</span>";
  }

  function miniPerfCard(o) {
    // 已关注 → 卡片底色轻染（CSS 里 color-mix 在主色上算，跟主题走）。
    // 关注页用的是行式卡片，不走这里，所以「已关注模块」不会被整片上色。
    var c = el("div", "ssd-dp-mini" + (o.heart ? " is-followed" : ""));
    // 头像单独包一层：已关注爱心要骑在圆形头像边框上，得有个定位基准
    var ava = el("div", "ssd-dp-mini-ava");
    var img = document.createElement("img");
    img.loading = "lazy";
    img.alt = o.name || "";
    img.src = o.image || letterAvatar(o.name);
    img.onerror = function () { this.src = letterAvatar(o.name); };
    ava.appendChild(img);
    // 头像可能是后补的（共同出演批量补图 / 场景弹窗回填）：把图元和「换图」
    // 句柄交给调用方，后者顺手把多选快照里的 image 也换掉，避免选中后仍带空图。
    if (o.onImg) {
      o.onImg(img, function (url) {
        if (!url || img.src === url) return;
        img.src = url;
        if (c.__ssdItem && c.__ssdItem.performer) c.__ssdItem.performer.image = url;
      });
    }
    // 已关注标记改到头像边框左下角（原来挂在卡片右下角，离头像太远、看着像卡片角标）
    if (o.heart) ava.appendChild(el("span", "ssd-mini-heart", I.heartFill));
    c.appendChild(ava);
    var tx = el("div", null);
    tx.style.minWidth = "0";
    tx.appendChild(el("div", "ssd-dp-mini-name", o.name || tc("未知演员", "Unknown")));
    if (o.sub) tx.appendChild(el("div", "ssd-dp-mini-sub", o.sub));
    c.appendChild(tx);
    if (o.badge) {
      var bcls = "ssd-dp-mini-badge" + (o.badgeKind ? " " + o.badgeKind : "");
      // badgeRead 只给「新作 N」用：true = 已无未读（中性底），false = 还有未读（橙底）
      if (o.badgeRead) bcls += " is-read";
      var b = el("span", bcls, o.badge);
      if (o.badgeRead !== undefined) {
        b.setAttribute("data-new-badge", "1");
        c.setAttribute("data-new-badge", "1");
        c.setAttribute("data-stash-id", String(o.stashId || ""));
      }
      // 角标为省宽度用简写（「新作 3」），完整说法留在 title 里
      if (o.badgeTitle) b.title = o.badgeTitle;
      c.appendChild(b);
    }
    if (o.onClick) c.addEventListener("click", function (e) { o.onClick(e, c); });
    // 多选（用户 2026-10-29）：演员卡也是可选项。包成统一的 performer 条目，
    // 与场景 item 共用一份选择集（__kind 区分），总览里混选不会打架。
    if (o.stashId) {
      var dsrc = _dp.d.latest;
      c.__ssdItem = {
        __kind: "performer",
        endpoint: o.endpoint || (dsrc && dsrc.source && dsrc.source.endpoint) || "",
        performer: {
          stashId: o.stashId, name: o.name || "", image: o.image || "",
          aliases: o.aliases || [], localId: o.localId || null,
        },
      };
    }
    return c;
  }

  // ── 模块段（§3.2）────────────────────────────────────────────────────────
  function sec(parent, o) {
    var s = el("section", "ssd-dp-sec");
    // 模块标识：供 CSS 给标题图标上色（与主 tab 图标同一套色相 — 用户 2026-10-27）
    if (o.mod) s.setAttribute("data-mod", o.mod);
    var h = el("div", "ssd-dp-sec-head");
    h.appendChild(el("h2", "ssd-dp-sec-title", (o.icon || "") + "<span>" + o.title + "</span>"));
    // o.x: 副标题是纯口径说明（没有数字）→ 窄屏整条隐藏，别为它折行
    if (o.count) h.appendChild(el("span", "ssd-dp-sec-count" + (o.x ? " ssd-dp-sec-x" : ""), o.count));
    if (o.more) {
      var m = el("button", "ssd-dp-sec-more", tc("查看更多 →", "More →"));
      m.type = "button";
      m.addEventListener("click", o.more);
      h.appendChild(m);
    }
    s.appendChild(h);
    parent.appendChild(s);
    return s;
  }
  function secBody(s, kind, msg, retry, title) {
    if (kind) { s.appendChild(stateBox(kind, msg, retry, title)); return null; }
    var b = el("div");
    s.appendChild(b);
    return b;
  }

  // ── 总览 6 模块（§3.2 默认顺序；§3.7 排序/开关/行数由 prefs 驱动）─────────
  var MODULE_DEFS = [
    { id: "actors", zh: "有新发布的演员", en: "Performers with releases" },
    { id: "latest", zh: "最新发布", en: "Latest" },
    { id: "trending", zh: "热门", en: "Trending" },
    { id: "preview", zh: "即将发布", en: "Upcoming" },
    { id: "studios", zh: "工作室新发布", en: "Studio releases" },
    { id: "performers", zh: "发现演员", en: "Discover performers" },
  ];
  var DEFAULT_ROWS = { actors: 1, latest: 2, trending: 1, preview: 1, studios: 1, performers: 1 };
  // 总览模块设置行的图标（2026-12-12）：勾选框和文字之间那格，让六行一眼可辨
  var MODULE_ICONS = {
    actors: I.follow, latest: I.latest, trending: I.trending,
    preview: I.preview, studios: I.studios, performers: I.performers,
  };

  // prefs.order 防御性归一：补缺失模块、滤未知 id（§3.7 上移/下移写入）
  function moduleOrder() {
    var prefs = dpPrefs();
    var order = (prefs.order && Array.isArray(prefs.order)) ? prefs.order.slice() : [];
    MODULE_DEFS.forEach(function (m) { if (order.indexOf(m.id) < 0) order.push(m.id); });
    var known = {};
    MODULE_DEFS.forEach(function (m) { known[m.id] = true; });
    return order.filter(function (id) { return known[id]; });
  }
  function moduleShown(id) {
    var mods = dpPrefs().modules;
    return !(mods && mods[id] === false);
  }
  function overviewRows() {
    var prefs = dpPrefs();
    var rows = {};
    Object.keys(DEFAULT_ROWS).forEach(function (k) { rows[k] = DEFAULT_ROWS[k]; });
    if (prefs.rows && typeof prefs.rows === "object") {
      Object.keys(rows).forEach(function (k) {
        var n = parseInt(prefs.rows[k], 10);
        if (n >= 1 && n <= 3) rows[k] = n;
      });
    }
    // 合并为一个设置项时行数共享（用户 2026-10-26）：两个模块同一行数
    if (mergeTrendPreview()) rows.preview = rows.trending;
    return rows;
  }
  function moveModule(id, dir) {
    var order = moduleOrder();
    var i = order.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    var t = order[i]; order[i] = order[j]; order[j] = t;
    dpSetPrefs({ order: order });
    render();
  }

  // 热门 ∥ 即将发布合并成一个设置项（用户 2026-10-26）：
  // 排序与行数共享，两者在 order 中保持相邻并视作整体移动
  function pairAdjacentOrder(a, b) {
    var order = moduleOrder();
    var ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia < 0 || ib < 0 || Math.abs(ia - ib) === 1) return order;
    var first = ia < ib ? a : b, second = first === a ? b : a;
    var rest = order.filter(function (id) { return id !== second; });
    rest.splice(rest.indexOf(first) + 1, 0, second);
    return rest;
  }
  function moveModulePair(a, b, dir) {
    var order = pairAdjacentOrder(a, b);
    var ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia < 0 || ib < 0) return;
    var start = Math.min(ia, ib), end = Math.max(ia, ib);
    if (dir < 0) {
      if (start <= 0) return;
      var prev = order.splice(start - 1, 1)[0];
      order.splice(end, 0, prev);
    } else {
      if (end >= order.length - 1) return;
      var nxt = order.splice(end + 1, 1)[0];
      order.splice(start, 0, nxt);
    }
    dpSetPrefs({ order: order });
    render();
  }

  // 热门 ∥ 即将发布是否并排成一行（用户 2026-10-26 可设置；默认开启）
  function mergeTrendPreview() {
    return dpPrefs().mergeTrendPreview !== false;
  }

  // TPDB 没有热度排序（2026-10-26 实证：REST/GraphQL 的 sort 全被忽略，
  // 也没有本周热门接口）→ 该源下「热门」实为全站最新入库。按 A 方案把模块
  // 与 tab 都改名「网站上新」，不伪造热度榜。
  function currentSourceData() {
    return (_dp.d.trending && _dp.d.trending.source) ||
      (_dp.d.latest && _dp.d.latest.source) || null;
  }
  function trendingOnTPDB() {
    var s = currentSourceData();
    return !!(s && s.endpoint && SSD.isTPDBBox({ endpoint: s.endpoint }));
  }
  function trendingTitle() {
    return trendingOnTPDB() ? tc("网站上新", "New on site") : tc("热门", "Trending");
  }
  // 设置页提示用：当前选中的源是否 TPDB（数据尚未就绪时也能判断）
  function sourceIsTPDB() {
    var boxes = _dp.boxes || [];
    var src = _dp.d.latest && _dp.d.latest.source;
    var key = (src && (src.endpoint || src.name)) || dpPrefs().source || "";
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].name === key || boxes[i].endpoint === key) return SSD.isTPDBBox(boxes[i]);
    }
    return boxes.length === 1 && SSD.isTPDBBox(boxes[0]);
  }
  // TPDB 空状态兜底：旧缓存（2.2.4 前）可能没有 degraded 标志，
  // 或缓存里的 performers 为空但未标记；该源一律视为「无热度榜」。
  function trendingDegraded(tp) {
    return !!(tp && (tp.degraded || trendingOnTPDB()));
  }

  function renderOverview(c) {
    var rows = overviewRows();
    var order = moduleOrder().filter(moduleShown);
    var i = 0;
    while (i < order.length) {
      var id = order[i], nxt = order[i + 1];
      // 热门∥即将发布相邻时并排（duo），被排序拆开或关闭「并排」时各自全宽。
      // duo 先入文档再渲染模块——trimRows 需要真实布局才能数列数
      if (mergeTrendPreview() && ((id === "trending" && nxt === "preview") || (id === "preview" && nxt === "trending"))) {
        var duo = el("div", "ssd-dp-duo");
        c.appendChild(duo);
        renderModule(id, duo, rows);
        renderModule(nxt, duo, rows);
        i += 2;
      } else {
        renderModule(id, c, rows);
        i++;
      }
    }
    if (!order.length) c.appendChild(stateBox("empty",
      tc("所有模块已隐藏，可在设置中重新开启。", "All modules are hidden — re-enable them in Settings.")));
  }

  // 全局排序下拉对总览模块的生效规则（用户 2026-11-15 选 B：按模块决定）：
  //   最新发布 / 工作室新发布 —— 跟随所选排序
  //   即将发布 —— 日期方向恒为「档期近的在前」（预告按日期倒序毫无意义），
  //               标题 / 演员数照选；选「未读场景」时未读的顶上来、档内仍按档期升序
  //               （与「最新-预告」子 tab 同一口径）
  //   热门 —— 不跟随：按日期重排就不再是「全站榜」，榜单序是该模块的语义
  //   有新发布的演员 / 发现演员 —— 不跟随：演员维度的迷你卡，没有场景字段可排
  function orderModuleItems(mod, list) {
    list = list || [];
    var sort = _dp.sort;
    if (!sort || sort === "hot") return list;
    if (mod === "latest") return sortItems(list, sort, sort === "unread" ? "follow3" : "follow");
    if (mod === "studios") return sortItems(list, sort, "all");
    if (mod === "preview") {
      // 未读场景：未读优先 + 档内档期升序。开关关闭时预告不在未读集合里，
      // 该排序自然退化成纯档期升序，不需要额外分支。
      if (sort === "unread") return sortItems(list, "unread-asc", "follow");
      return sortItems(list, sort === "date-desc" || sort === "date-asc" ? "date-asc" : sort, "follow");
    }
    return list;
  }

  // 总览「工作室新发布」按工作室硬截断。选「未读场景」时先把全量场景按未读
  // 排序，再截断，否则数据管线预截的最新的 2 部会把更早的未读场景挡在门外。
  function capStudioOverview(list, cap) {
    var n = {};
    return (list || []).filter(function (it) {
      var stId = it.scene && it.scene.studio ? String(it.scene.studio.id) : "";
      if (!stId) return true;
      if ((n[stId] || 0) >= cap) return false;
      n[stId] = (n[stId] || 0) + 1;
      return true;
    });
  }

  function renderModule(id, parent, rows) {
    var d = _dp.d.latest, t = _dp.d.trending, st = _dp.d.studios, tp = _dp.d.trendingPerf;

    if (id === "actors") {
      // 模块：有新发布的演员（迷你卡，点击 → 演员过滤视图 §8.1）
      // 关闭统计时，只有预告没有正式新作的演员直接剔除；开启后恢复出现（用户 2026-12-03 定稿）
      var aw = (d ? (d.actorsWithNew || []) : []).filter(function (g) { return notifyItems(g).length > 0; });
      var awScenes = aw.reduce(function (n, g) { return n + notifyItems(g).length; }, 0);
      var actorsBlind = dataBlind(d, aw.length);
      var s1 = sec(parent, {
        icon: I.star, title: tc("有新发布的演员", "Performers with releases"), mod: "actors",
        // 副标题长度按窄屏算过（用户 2026-11-08）：口径说明（回看窗口）包进
        // .ssd-dp-sec-x，本模块副标题独占一行、放得下，所以只在 ≤340 藏
        count: (d && !actorsBlind) ? tc(aw.length + " 位演员 · " + awScenes + " 人次",
          aw.length + " performers · " + awScenes + " appearances") +
          ' <span class="ssd-dp-sec-x">· ' + lookbackText(d.recentDays, SSD.isZh()) + "</span>" : "",
        // 查看更多 → 发现演员页「本地有更新」tab（用户 2026-10-25）
        more: function () { dpSetPrefs({ perfSrc: "local" }); switchView("performers"); },
      });
      if (!d) modPlaceholder(s1, "mini", rows.actors, _dp.err.latest, retryLatest);
      else if (!aw.length) {
        // 回归 F3：这轮没取到就别写「没有可匹配的演员 / 回看期内没有新作品」
        // 回归 F3：真·拉取失败时给错误框；「这个源没有关联演员」交给下面原有的
        // noLinked 文案，它比一句报错更准确
        if (actorsBlind && _dp.err.latest) { secBody(s1, "error", errText(_dp.err.latest), retryLatest); return; }
        // 区分「没有可匹配的演员」与「窗口内确实没有新作品」（用户 2026-10-26）
        var noLinked = !(d.linked || []).length;
        secBody(s1, null).appendChild(stateBox("empty", noLinked
          ? tc("本地演员还没有关联 stash-box 编号，无法匹配源数据", "No local performers are linked to stash-box IDs yet")
          : (d.actorsWithNew || []).length
            ? tc("仅有预告内容（未计入统计）", "Preview-only releases (not counted in stats)")
            : tc("回看期内没有新作品", "No new releases in the lookback window")));
      }
      else {
        var g1 = el("div", "ssd-dp-grid mini");
        aw.slice(0, rows.actors * 12).forEach(function (grp) {
          var cnt = notifyItems(grp).length;
          g1.appendChild(miniPerfCard({
            name: grp.performer.name,
            image: grp.performer.image,
            stashId: grp.performer.stashId,
            sub: subLatest(notifyNewest(grp)),
            // 角标用「新作 3」：与英文 "3 new" 等宽，完整说法进 title
            badge: tc("新作 " + cnt, cnt + " new"),
            badgeTitle: tc(cnt + " 部新作品", cnt + " new"),
            badgeRead: groupUnreadCount(grp) === 0,
            heart: followHas(grp.performer.stashId),
            onClick: function () { openPerfFilter(grp); },
          }));
        });
        s1.appendChild(g1);
        trimRows(g1, rows.actors);
      }
      return;
    }
    if (id === "latest") {
      // 模块：最新发布（原生场景卡，按 overviewCapPerActor() 截断）
      // 回归 F3/F5：这轮没取到时，副标题的「0 部未拥有」和正文的「暂无未拥有新场景」
      // 都会被读成「源上真没有新片」，所以按失败/空洞缓存换成无数字 + 错误框
      var latestBlind = dataBlind(d, d ? (d.latest || []).length : 0);
      var s2 = sec(parent, {
        icon: I.latest, title: tc("最新发布", "Latest"), mod: "latest",
        // 副标题不写「每人最多 N 部」：那是设置页的回显，塞进副标题会撑爆窄屏；
        // 而且 capByActor 是软上限，单人实际可超过 N（用户 2026-11-08）
        count: (d && !latestBlind) ? tc((d.latest || []).length + " 部未拥有", (d.latest || []).length + " unowned") : "",
        more: function () { switchView("latest"); },
      });
      if (!d) modPlaceholder(s2, "scene", rows.latest, _dp.err.latest, retryLatest);
      else if (latestBlind && !(d.latest || []).length) {
        // 失败给错误框 + 重试；「这个源上没有关联演员」不是错误，给说明 + 重试入口
        // （重试仍可能有用：刚加完编号就点了刷新）
        if (_dp.err.latest) secBody(s2, "error", errText(_dp.err.latest), retryLatest);
        else secBody(s2, "error", tc("这个源上还没有关联演员，匹配不出新发布", "No linked performers on this source, so nothing can be matched") +
          (d.fromCache === "stale" ? tc("（显示的是上次缓存）", " (showing the last cached run)") : ""), retryLatest);
      }
      else if (!(d.latest || []).length) secBody(s2, null).appendChild(stateBox("empty", tc("暂无未拥有新场景", "No unowned new scenes")));
      else {
        var g2 = sceneGrid(orderModuleItems("latest", d.latest).slice(0, prefetchLimit(rows.latest)), {
          unread: _dp.sort === "unread" ? true : "follow",
        });
        g2.classList.add("ssd-dp-grid");
        s2.appendChild(g2);
        trimRows(g2, rows.latest);
      }
      return;
    }
    if (id === "trending") {
      var s3 = sec(parent, {
        icon: I.trending, title: trendingTitle(), mod: "trending",
        // 口径说明（· 不限库内 / · 按入库时间）窄屏隐藏，主句保留数据源与榜单类型
        count: t ? (trendingOnTPDB()
          ? tc(SSD.brandNameForEndpoint(t.source.endpoint, t.source.name) + " 无热度榜", "No popularity ranking") +
            ' <span class="ssd-dp-sec-x">· ' + tc("按入库时间", "newest first") + "</span>"
          : tc(SSD.brandNameForEndpoint(t.source.endpoint, t.source.name) + " 全站榜", "Site-wide ranking") +
            ' <span class="ssd-dp-sec-x">· ' + tc("不限库内", "not library-filtered") + "</span>") : "",
        more: function () { switchView("trending"); },
      });
      if (!t) modPlaceholder(s3, "scene", rows.trending, _dp.err.trending, function () { retryDataset("trending"); });
      else if (!(t.items || []).length) secBody(s3, null).appendChild(stateBox("empty", tc("榜单暂无内容", "Empty list")));
      else {
        // 热门模块是榜单，不参与关注未读：不标红、点开也不写已读。
        var g3 = sceneGrid(t.items.slice(0, prefetchLimit(rows.trending)), { inlib: true, owned: true, readable: false, rank: true });
        g3.classList.add("ssd-dp-grid");
        s3.appendChild(g3);
        trimRows(g3, rows.trending);
      }
      return;
    }
    if (id === "preview") {
      var prevBlind = dataBlind(d, d ? (d.preview || []).length : 0);
      var s4 = sec(parent, {
        icon: I.preview, title: tc("即将发布", "Upcoming"), mod: "preview",
        // 发现页不做未来窗口过滤（用户 2026-11-08）：预告模块列全部未来场景，
        // 由卡片「预告」角标标注档期。previewDays 只作用于演员/工作室 tab 的列表，
        // 不要为了「对齐设置」再把这里收窄 —— 那是刻意不做的。
        count: (d && !prevBlind) ? tc((d.preview || []).length + " 部", (d.preview || []).length + " scenes") : "",
        // 查看更多 → 最新视图「预告」子 tab（预告分页并入最新 — 用户 2026-10-25）
        more: function () { dpSetPrefs({ latestSub: "preview" }); switchView("latest"); },
      });
      if (!d) modPlaceholder(s4, "scene", rows.preview, _dp.err.latest, retryLatest);
      else if (prevBlind && !(d.preview || []).length) {
        // 与最新发布同一口径（回归 F3/F5）：拿不到就说拿不到，别写「近期没有待发布」
        if (_dp.err.latest) secBody(s4, "error", errText(_dp.err.latest), retryLatest);
        else secBody(s4, "error", tc("这个源上还没有关联演员，匹配不出预告", "No linked performers on this source, so nothing can be matched") +
          (d.fromCache === "stale" ? tc("（显示的是上次缓存）", " (showing the last cached run)") : ""), retryLatest);
      }
      else if (!(d.preview || []).length) secBody(s4, null).appendChild(stateBox("empty", tc("近期没有待发布场景", "No upcoming scenes")));
      else {
        // 预告模块：开关开启时预告等同已发布 —— 关注演员的未读预告也标红、
        // 点开也写已读（关闭时 unread 传 false，写已读另有开关守卫）。
        // 排序规则见 orderModuleItems：未读场景时未读优先、档内档期升序。
        var g4 = sceneGrid(orderModuleItems("preview", d.preview).slice(0, prefetchLimit(rows.preview)),
          { days: true, unread: notifyPreviewScenes() ? "follow" : false });
        g4.classList.add("ssd-dp-grid");
        s4.appendChild(g4);
        trimRows(g4, rows.preview);
      }
      return;
    }
    if (id === "studios") {
      // 模块：工作室新发布（收藏工作室，按 overviewCapPerStudio() 截断）
      // 跟随统计开关：关闭时只算已发布，开启用全量
      var stItems = st ? (notifyPreviewScenes() ? (st.items || []) :
        (st.publishedItems || (st.items || []).filter(function (it) { return !isPreviewScene(it.scene); }))) : [];
      var stModuleItems = orderModuleItems("studios", stItems);
      // 「未读场景」：只显示未读场景，先从未截断的全量里筛未读并排序，再按
      // 工作室截断；每个工作室的显示数仍由 overviewCapPerStudio 控制，未读不足
      // 上限就显示实际数量，不用已读补位。
      if (st && _dp.sort === "unread") {
        var fullStudioItems = notifyPreviewScenes()
          ? (st.allItems || st.items || [])
          : (st.allPublishedItems || st.publishedItems || []);
        stModuleItems = capStudioOverview(orderModuleItems("studios",
          (fullStudioItems || []).filter(function (it) { return sceneUnreadNow(it); })), overviewCapPerStudio());
      }
      var s5 = sec(parent, {
        icon: I.studios, title: tc("工作室新发布", "Studio releases"), mod: "studios",
        count: st ? tc((st.studioCount || 0) + " 个工作室", (st.studioCount || 0) + " studios") : "",
        more: function () { switchView("studios"); },
      });
      if (!st) modPlaceholder(s5, "scene", rows.studios, _dp.err.studios, function () { retryDataset("studios"); });
      else if (!(stModuleItems || []).length) {
        // 区分「还没有收藏工作室」与「收藏的工作室窗口内无新片」（用户 2026-10-26）
        secBody(s5, null).appendChild(stateBox("empty", !st.studioCount
          ? tc("还没有收藏工作室，先在本地库里收藏工作室", "No favorite studios yet — favorite some in your library")
          : (_dp.sort === "unread"
            ? tc("收藏的工作室暂无未读新作品", "No unread new releases from favorite studios")
            : tc("收藏的工作室暂无新作品", "No new releases from favorite studios"))));
      }
      else {
        var g5 = sceneGrid(stModuleItems.slice(0, prefetchLimit(rows.studios)), { unread: true });
        g5.classList.add("ssd-dp-grid");
        s5.appendChild(g5);
        trimRows(g5, rows.studios);
      }
      return;
    }
    if (id === "performers") {
      // 模块：发现演员（共同出演 ∥ 热门榜）
      var s6 = sec(parent, {
        icon: I.performers, title: tc("发现演员", "Discover performers"), mod: "performers",
        // 英文标题就有 144px，再加副标题 360 屏必折行 → 窄屏整条隐藏
        count: tc("不在库", "Not in library"), x: true,
        more: function () { switchView("performers"); },
      });
      // 依赖两份数据：缺任何一份都要么转圈要么报错。以前不看 err 一律转圈，
      // 上一次加载失败就永远转下去、连重试入口都没有（用户 2026-11-12）
      if (!d || !tp) {
        var miss = [];
        if (!d) miss.push("latest");
        if (!tp) miss.push("trendingPerf");
        var e6 = mergeErr(miss);
        modPlaceholder(s6, "mini", rows.performers, e6, function () { retryDatasets(miss); });
      }
      else {
        var g6 = el("div", "ssd-dp-grid mini");
        // 总览只给同一个第一共演源头 N 个名额（默认 2）：一行 12 格要覆盖更多人，
        // 否则一位高产共演者的同场者会把整行占满（用户 2026-11-07）
        var coBind6 = coAvatarBinder(d && d.source);
        buildCoStars({ perSource: overviewCoStarPerSource() }).slice(0, rows.performers * 12).forEach(function (cs) {
          g6.appendChild(miniPerfCard({
            name: cs.meta.name,
            image: cs.meta.image,
            stashId: cs.meta.stashId,
            sub: coSub(cs),
            badge: coBadge(cs), badgeKind: "co",
            onImg: function (img, set) { coBind6.reg(cs.meta.stashId, cs, set); },
            onClick: function () { openPerfModal({ src: "co", stashId: cs.meta.stashId, name: cs.meta.name, image: cs.meta.image, scenes: cs.scenes, items: cs.items, coWith: cs.coWith }); },
          }));
        });
        coBind6.run();
        trendingPerfMinis({ limit: Math.max(0, rows.performers * 12 - g6.children.length) }).forEach(function (pm) { g6.appendChild(pm); });
        if (!g6.children.length) s6.appendChild(stateBox("empty", trendingDegraded(tp)
          ? tc("该源不提供热门演员榜；共同出演暂无可发现演员", "No trending list on this source; no co-starred performers to discover")
          : tc("暂无可发现的演员", "No performers to discover")));
        else { s6.appendChild(g6); trimRows(g6, rows.performers); }
      }
      return;
    }
  }

  function retryLatest() { retryDataset("latest"); }
  function retryDataset(k) { retryDatasets([k]); }
  // 一次重试多个数据集（总览"发现演员"同时依赖 latest 与 trendingPerf，
  // 缺哪个就重试哪个，别只重试一个）
  function retryDatasets(keys) {
    keys.forEach(function (k) { _dp.err[k] = null; });
    // 重试是用户当场点的，必须插到限流队头：整屏扫描会把 3 个槽位占十几秒，
    // 排在队尾的重试要等半分钟才动，看着就是"点了没反应"。
    ensureData(keys, true, true);
  }

  // 共同出演上限：数据全部来自已在内存的 actorsWithNew（场景缓存），纯本地
  // 派生、零额外请求，只受屏幕与头像图片约束。96 = 筛选栏每页上限 96 一页
  // 装得满（用户 2026-11-07：原来硬编码 12，线上大库明显不够看）。
  var CO_STAR_CAP = 96;
  // 主口径不足时补「只与 1 位库内演员同场」的弱候选：只补到 24 张，
  // 同一位源头演员最多 4 张（用户 2026-12-06）。
  var CO_STAR_MAIN_MIN = 12;
  var CO_STAR_FALLBACK_MAX = 24;
  var CO_STAR_FALLBACK_PER_SOURCE = 4;

  // ── 共演头像：一条别名查询补齐（2026-12-02）──────────────────────────────
  // 源站没有「按一批 ID 查演员」的入口：PerformerQueryInput 没有 ids，按 ID 只有
  // 单条 findPerformer。逐条补 96 位 = 96 个请求、实测 29s，而且连续约 250 条后
  // 源站会整体拒绝几分钟。GraphQL 允许把同名字段写成别名塞进一条查询：
  //   query{ p0:findPerformer(id:"…"){id images{url}} … }
  // 实测 96 位 = 1 条请求、1.7–2.0s、8.7KB；混一个坏 ID 只让那一位变 null。
  // p0/p1… 只是响应键（GraphQL alias），不是演员别名，换成 a0/f0 也一样。
  var CO_AVATAR_CHUNK = 96;          // 与 CO_STAR_CAP 同量级：一条查询装得下
  var CO_AVATAR_CAP = 200;           // 按源累计（换窗口会换一批人），约 25KB
  var CO_AVATAR_TTL_MS = CACHE_TTL_MS;   // 跟场景缓存同代：场景刷新即一起换
  var _coAvatar = Object.create(null);      // host → { at, map:{ stashId: url } }
  var _coAvatarAsked = Object.create(null); // "host|stashId" → 本会话问过（在途也算）
  var _coAvatarChain = Object.create(null); // host → 串行链尾（同一 host 的补图请求不并发）
  var _coAvatarLoadP = Object.create(null); // host → 读盘中的 Promise（并发渲染只读一次）
  var _coAvatarSaveTimer = Object.create(null); // host → 写盘去抖定时器

  function coAvatarKey(host) { return cacheKey(host, "coAvatar"); }

  // 同步取值：渲染首帧先用内存里的；读盘是异步的，读到后经 onFill 回填
  function coAvatarUrl(host, stashId) {
    var rec = _coAvatar[host];
    return (rec && rec.map[stashId]) || "";
  }

  // 读盘（IDB，键名走同一套 cacheKey；旧 localStorage 版本首次读到自动迁走）。
  // 过期就当没有：这份是从场景数据派生的，场景那边已经换了一代。
  // 并发渲染会同时要这份，用一个 per-host Promise 兜住，只读一次。
  function coAvatarLoad(host) {
    if (_coAvatar[host]) return Promise.resolve(_coAvatar[host].map);
    if (_coAvatarLoadP[host]) return _coAvatarLoadP[host];
    var p = idbJsonGet(coAvatarKey(host), CO_AVATAR_TTL_MS, host, "coAvatar").then(function (e) {
      if (_coAvatar[host]) return _coAvatar[host].map;   // 期间被别的调用建好了
      var hit = e && e.map ? e : null;
      _coAvatar[host] = hit
        ? { at: hit.fetchedAt || Date.now(), map: hit.map }  // 沿用取数时刻，别让重开页面续 TTL
        : { at: Date.now(), map: {} };
      delete _coAvatarLoadP[host];
      return _coAvatar[host].map;
    }).catch(function () {
      delete _coAvatarLoadP[host];
      _coAvatar[host] = _coAvatar[host] || { at: Date.now(), map: {} };
      return _coAvatar[host].map;
    });
    _coAvatarLoadP[host] = p;
    return p;
  }

  // 写盘去抖：一条 96 位的查询只对应一次写；按 host 各自计时，两个源不会互相吞
  function coAvatarSave(host) {
    if (_coAvatarSaveTimer[host]) return;
    _coAvatarSaveTimer[host] = setTimeout(function () {
      delete _coAvatarSaveTimer[host];
      var rec = _coAvatar[host];
      if (!rec) return;
      var keys = Object.keys(rec.map);
      if (keys.length > CO_AVATAR_CAP) {
        // 淘汰最旧：对象键序就是写入序
        keys.slice(0, keys.length - CO_AVATAR_CAP).forEach(function (k) { delete rec.map[k]; });
      }
      idbJsonPut(coAvatarKey(host), host, "coAvatar",
        { fmt: 1, fetchedAt: rec.at, map: rec.map });
    }, 400);
  }

  // 场景缓存换了 → 共演头像跟着换（用户 2026-12-02 定的口径）
  function coAvatarInvalidate(host) {
    delete _coAvatar[host];
    delete _coAvatarLoadP[host];
    Object.keys(_coAvatarAsked).forEach(function (k) {
      if (k.indexOf(host + "|") === 0) delete _coAvatarAsked[k];
    });
    idbDelete(coAvatarKey(host));
  }

  function coAvatarQuery(ids) {
    var parts = [];
    ids.forEach(function (id, i) {
      parts.push("p" + i + ':findPerformer(id:"' +
        String(id).replace(/["\\]/g, "") + '"){id images{url}}');
    });
    return "query{" + parts.join(" ") + "}";
  }

  // 补图请求按 host 串成一条链：页面一次加载会渲染好几遍（缓存先出、数据到
  // 了再出），后一遍渲染要是看到「本会话问过」就跳过，第一遍那条请求的结果
  // 只会打到已经被替换掉的旧卡片上——表现就是重进页面共演卡一直字母占位。
  // 串行链保证每一遍渲染都等前一条请求落地，再从 map 里各自回填自己的卡片。
  function coAvatarFetchChunks(box, host, rec, list) {
    if (!list.length) return Promise.resolve(0);
    var chunk = list.slice(0, CO_AVATAR_CHUNK), rest = list.slice(CO_AVATAR_CHUNK);
    return SSD.boxRateLimiter.submit(function () {
      return SSD.callBoxGQL(box.endpoint, box.apiKey, coAvatarQuery(chunk), null, BOX_TIMEOUT);
    }).then(function (d) {
      chunk.forEach(function (id, i) {
        var pf = d && d["p" + i];
        var url = (pf && pf.images && pf.images[0] && pf.images[0].url) || "";
        if (!url) return;                    // 源上本就没头像 / 坏 ID：不记负缓存
        rec.map[id] = url;
      });
      coAvatarSave(host);
      return coAvatarFetchChunks(box, host, rec, rest);
    }).catch(function (e) {
      // 整条失败：这一批没补上，把「问过」标记放回去，下次渲染还能再试
      chunk.forEach(function (id) { delete _coAvatarAsked[host + "|" + id]; });
      console.warn("[SSD] co-star avatars failed:", (e && e.message) || e);
      return 0;
    });
  }

  // 只补「没图、缓存未命中、本会话没问过」的 ID；返回本屏实际补到的位数
  function fillCoStarAvatars(box, ids, onFill) {
    if (!ids || !ids.length || !box || !box.host) return Promise.resolve(0);
    var host = box.host;
    var prev = _coAvatarChain[host] || Promise.resolve();
    var cur = prev.then(function () {
      return coAvatarLoad(host).then(function () {
        var rec = _coAvatar[host], want = [];
        ids.forEach(function (id) {
          if (!id || rec.map[id]) return;
          var k = host + "|" + id;
          if (_coAvatarAsked[k]) return;     // 前面的渲染已经问过
          _coAvatarAsked[k] = 1;
          want.push(id);
        });
        return want.length ? coAvatarFetchChunks(box, host, rec, want) : 0;
      }).then(function () {
        // 不管这条请求是本遍发的还是上一遍发的，都把当前卡片自己的图补上
        var rec = _coAvatar[host], n = 0;
        ids.forEach(function (id) {
          var url = rec && rec.map[id];
          if (!url) return;
          n++;
          if (onFill) onFill(id, url);
        });
        return n;
      });
    });
    _coAvatarChain[host] = cur.catch(function () {});
    return cur;
  }

  // 把一屏共演卡登记进来，grid 建好后一次性补图（零缺图时立刻结束）。
  // reg(pid, cs, setSrc)：setSrc 是 miniPerfCard 给的换图句柄。
  function coAvatarBinder(box) {
    var off = !box || !box.host ||
      !!(SSD.isTPDBBox && SSD.isTPDBBox({ endpoint: box.endpoint }));
    var byId = Object.create(null), order = [];
    return {
      reg: function (pid, cs, setSrc) {
        if (off) return;
        pid = String(pid || "");
        if (!pid) return;
        var e = byId[pid];
        if (!e) { e = byId[pid] = { cs: cs, sets: [] }; order.push(pid); }
        else if (cs && !e.cs) e.cs = cs;
        if (setSrc) e.sets.push(setSrc);
      },
      run: function () {
        if (off || !order.length) return Promise.resolve(0);
        return fillCoStarAvatars(box, order, function (pid, url) {
          var e = byId[pid];
          if (!e) return;
          // 弹窗打开时用的是 cs.meta.image，跟着换才不会先空一下
          if (e.cs && e.cs.meta) e.cs.meta.image = url;
          e.sets.forEach(function (set) { set(url); });
        });
      },
    };
  }

  // 共同出演派生（§3.5 子源 1：actorsWithNew 全量分组提取不在库 co-star）
  // 入围：关注源头 ∪ 同场 ≥2 位库内演员；主候选不足 12 时补弱候选。
  // opts.perSource：同一位第一共演源头最多贡献几位共演者 —— 总览传 2，避免一位
  //   高产共演者的同场者占满整行（用户 2026-11-07）；视图页不传 = 不限
  // opts.cap：条数上限，默认 CO_STAR_CAP
  function buildCoStars(opts) {
    opts = opts || {};
    var perSource = parseInt(opts.perSource, 10) || 0;
    var cap = parseInt(opts.cap, 10) || CO_STAR_CAP;
    var d = _dp.d.latest;
    if (!d || !d.linked) return [];
    var coHost = (d.source && d.source.host) || "";
    var lib = {};
    d.linked.forEach(function (p) { lib[String(p.stashId)] = true; });
    var epPrefix = String((d.source && d.source.endpoint) || "").toLowerCase() + ":";
    var igPerfs = {};
    try { if (SSD.dpIgnore) igPerfs = SSD.dpIgnore.performers(); } catch (_) {}
    // 关注名单里的演员必然已在库（外部演员先入库后才能关注），所以关注分支
    // 不再单独查远端场景，只标记源头是否关注即可。
    var follow = {};
    try {
      followList().forEach(function (p) {
        if (p && p.stashId && !igPerfs[epPrefix + String(p.stashId).toLowerCase()]) {
          follow[String(p.stashId)] = true;
        }
      });
    } catch (_) {}
    // 共演是「演员维度推荐」，不套场景级判据（2026-12-10）：场景只要有一个演员符合偏好
    // 就会进列表，同场的男演员曾因此被推荐出来。这里按演员逐个判：
    // 已知性别不符 → 不推荐；未知 → 保留（证明不了不符，宁可多给；TPDB gender
    // 覆盖率仅 10.7%，按「未知隐藏」会把整个模块筛空）。
    var coAllowedG = {};
    (genderFilterPrefs(dpPrefs()) || []).forEach(function (g) { coAllowedG[String(g).toUpperCase()] = true; });
    var groups = d.actorsWithNew || [];
    // 场景 → 同场库内演员集合。先扫一遍，后面才能判断「≥2 位」和「2～3 位」。
    var sceneInfo = {};
    groups.forEach(function (g) {
      var srcId = String((g.performer && g.performer.stashId) || "");
      statItems(g).forEach(function (it) {
        var sc = it.scene || {};
        if (!sc.id) return;
        var key = String(sc.id);
        var info = sceneInfo[key];
        if (!info) info = sceneInfo[key] = { lib: {}, perfN: (sc.performers || []).length };
        if (srcId && !igPerfs[epPrefix + srcId.toLowerCase()]) info.lib[srcId] = true;
      });
    });
    var counts = {}, meta = {}, coWith = {};
    var seenPair = {}, seenWith = {}, seenFollow = {};
    var anonSeq = 0;
    groups.forEach(function (g) {
      var srcId = String((g.performer && g.performer.stashId) || "");
      var srcName = (g.performer && g.performer.name) || "";
      var srcFollow = !!follow[srcId];
      statItems(g).forEach(function (it) {
        var sc = it.scene || {};
        var sceneKey = sc.id ? String(sc.id) : "anon:" + (anonSeq++);
        var info = sceneInfo[String(sc.id || "")] || { lib: {}, perfN: (sc.performers || []).length };
        var libN = Object.keys(info.lib).length;
        ((sc.performers) || []).forEach(function (pp) {
          var pf = pp && pp.performer;
          if (!pf || lib[String(pf.id)]) return;
          var pfG = String(pf.gender || "").toUpperCase();
          if (pfG && !coAllowedG[pfG]) return;
          var pid = String(pf.id);
          if (!meta[pid]) meta[pid] = { stashId: pid, name: pf.name || "", image: coAvatarUrl(coHost, pid) || ((pf.images && pf.images[0] && pf.images[0].url) || "") };
          var pairKey = pid + "|" + sceneKey;
          if (!seenPair[pairKey]) {
            seenPair[pairKey] = 1;
            if (!counts[pid]) counts[pid] = { n: 0, items: [], multi: 0, strong: 0, weak: 0, weakSmall: 0, follow: 0, newest: "" };
            var c = counts[pid];
            c.n++;
            if (sc.release_date && sc.release_date > c.newest) c.newest = sc.release_date;
            if (c.items.length < 12) c.items.push(it);
            if (libN >= 2) {
              c.multi++;
              if (libN <= 3) c.strong++;
            } else if (libN === 1) {
              c.weak++;
              if ((info.perfN || 0) <= 3) c.weakSmall++;
            }
          }
          // 关注计数不跟「第一次遇到该候选/场景」绑定：同一场里先遍历到非关注
          // 源头时，后面的关注源头仍要算进 followScenes。
          if (srcFollow) {
            var fk = pid + "|" + sceneKey + "|f";
            if (!seenFollow[fk]) { seenFollow[fk] = 1; counts[pid].follow++; }
          }
          var withKey = pairKey + "|" + srcId;
          if (seenWith[withKey]) return;
          seenWith[withKey] = 1;
          if (!coWith[pid]) coWith[pid] = {};
          var w = coWith[pid][srcId] || (coWith[pid][srcId] = { srcId: srcId, name: srcName, n: 0, follow: srcFollow });
          w.n++;
        });
      });
    });
    var all = Object.keys(counts).map(function (k) {
      var c = counts[k];
      var list = Object.keys(coWith[k] || {}).map(function (x) { return coWith[k][x]; })
        .sort(function (a, b) {
          // 副标题/限额都取第一位：先按同场部数，再让关注演员优先。
          // 以前关注优先在前，会导致关注了谁，所有卡都写成「与 那位」。
          if (b.n !== a.n) return b.n - a.n;
          if (!!b.follow !== !!a.follow) return b.follow ? 1 : -1;
          return String(a.name).localeCompare(String(b.name));
        });
      return {
        meta: meta[k], scenes: c.n, items: c.items, coWith: list,
        followScenes: c.follow, strongScenes: c.strong,
        weakScenes: c.weak, weakSmallScenes: c.weakSmall, newest: c.newest,
        fallback: !(c.follow > 0 || c.multi > 0),
      };
    });
    var q = String(opts.q || "").toLowerCase();
    var main = all.filter(function (cs) { return !cs.fallback; }).sort(function (a, b) {
      if (b.followScenes !== a.followScenes) return b.followScenes - a.followScenes;
      if (b.strongScenes !== a.strongScenes) return b.strongScenes - a.strongScenes;
      if (b.scenes !== a.scenes) return b.scenes - a.scenes;
      var byDate = String(b.newest).localeCompare(String(a.newest));
      if (byDate) return byDate;
      return String(a.meta.name).localeCompare(String(b.meta.name));
    });
    // 主候选沿用原来的 perSource 限额；兜底是低数据量补位，单独用更宽的上限。
    if (perSource > 0) {
      var usedMain = {};
      main = main.filter(function (cs) {
        var sid = (cs.coWith[0] && cs.coWith[0].srcId) || "";
        if (!sid) return true;
        if ((usedMain[sid] || 0) >= perSource) return false;
        usedMain[sid] = (usedMain[sid] || 0) + 1;
        return true;
      });
    }
    var out = main;
    if (out.length < CO_STAR_MAIN_MIN) {
      var fallback = all.filter(function (cs) { return cs.fallback; }).sort(function (a, b) {
        if (b.weakSmallScenes !== a.weakSmallScenes) return b.weakSmallScenes - a.weakSmallScenes;
        if (b.weakScenes !== a.weakScenes) return b.weakScenes - a.weakScenes;
        if (b.scenes !== a.scenes) return b.scenes - a.scenes;
        var byDate = String(b.newest).localeCompare(String(a.newest));
        if (byDate) return byDate;
        return String(a.meta.name).localeCompare(String(b.meta.name));
      });
      var usedFb = {}, room = CO_STAR_FALLBACK_MAX - out.length;
      for (var i = 0; i < fallback.length && room > 0; i++) {
        var cs = fallback[i];
        var sid = (cs.coWith[0] && cs.coWith[0].srcId) || "";
        if (sid && (usedFb[sid] || 0) >= CO_STAR_FALLBACK_PER_SOURCE) continue;
        if (sid) usedFb[sid] = (usedFb[sid] || 0) + 1;
        out.push(cs);
        room--;
      }
    }
    if (q) out = out.filter(function (cs) { return (cs.meta.name || "").toLowerCase().indexOf(q) !== -1; });
    return out.slice(0, cap);
  }

  // 共演卡副标题：说清「跟谁一起演」，而不是只给一个没有指向的场景数
  // （用户 2026-10-27）
  function coSub(cs) {
    var list = cs.coWith || [];
    if (!list.length) return tc("共同出演", "Co-star");
    var more = list.length - 1;
    // 副标题只负责「和谁」；类型由角标「共同出演」交代，不必重复说「共演」
    return tc("与 " + list[0].name + (more ? " +" + more : ""),
              "with " + list[0].name + (more ? " +" + more : ""));
  }

  // 主口径卡用「共同出演」；低数据量补位卡用「补充共演」，英文压成 Co-star+。
  function coBadge(cs) {
    return cs && cs.fallback
      ? tc("补充共演", "Co-star+")
      : tc("共同出演", "Co-star");
  }

  // 弹窗里有整行宽度，把「和谁 + 几场」写全。主口径取前两位来源名；
  // 小卡仍只显示一位（coSub），避免窄卡被名字撑爆。
  function coStat(p) {
    var list = p.coWith || [];
    var n = p.scenes || 0;
    if (!list.length) return tc("共演 " + n + " 部", n + " scenes");
    var names = list.slice(0, 2).map(function (x) { return x.name || ""; })
      .filter(function (x) { return !!x; }).join("/");
    if (list.length > 2) {
      return tc("与 " + names + " 等 " + list.length + " 位演员 · 共演 " + n + " 部",
                "with " + names + " and " + (list.length - 2) + " more actors · " + n + " scenes");
    }
    return tc("与 " + names + " 共演 " + n + " 部",
              "with " + names + " · " + n + " scenes");
  }
  // 热门演员榜迷你卡（§3.5 子源 2；过滤已在库 §3.5）
  // 补位口径（用户 2026-11-07）：已忽略 / 已在库的从榜上摘掉，后面的演员顶上
  // 来，但徽章用**原始名次**、不重新编号（#27 出现在第 3 张是正常的）；
  // 补位只在缓存的 30 名里找，不再额外请求。
  var TRENDING_SHOW = 24;   // 每屏展示位
  var TRENDING_POOL = 30;   // 缓存与补位窗口（请求 per_page 已是 90，零额外流量）
  function trendingPerfMinis(o) {
    var d = _dp.d.latest, tp = _dp.d.trendingPerf;
    if (!tp || !d) return [];
    var lib = {};
    (d.linked || []).forEach(function (p) { lib[String(p.stashId)] = true; });
    var endpoint = (tp.source && tp.source.endpoint) || (d.source && d.source.endpoint) || "";
    var want = (o && o.limit != null) ? o.limit : TRENDING_SHOW;
    var list = tp.performers || [], out = [];
    for (var i = 0; i < list.length && out.length < want; i++) {
      var pos = i + 1;
      if (pos > TRENDING_POOL) break;
      var pf = list[i];
      if (!pf) continue;
      if (lib[String(pf.stashId)]) continue;
      if (SSD.dpIgnore && endpoint && SSD.dpIgnore.isPerformerIgnored(endpoint, pf.stashId)) continue;
      out.push(trendingPerfMini(pf, pos));
    }
    return out;
  }

  // 每张卡在独立作用域里建回调：直接在 for 里写闭包会共享循环结束后的
  // pf/pos（表现是点谁都弹同一个演员，还是榜尾那位）
  function trendingPerfMini(pf, pos) {
    return miniPerfCard({
      name: pf.name,
      image: pf.image,
      stashId: pf.stashId,
      // 只留作品数：「· 最近有新作」在窄卡里必然被省略号吃掉
      // （实测 1280 下文字需 125px、可用只有 113px — 用户 2026-10-27）
      sub: tc((pf.sceneCount || 0) + " 部作品", (pf.sceneCount || 0) + " scenes"),
      // 角标只留序号：英文 "Trending #12" 有 12 字符，迷你卡只有 168px 宽，
      // 会被撑到半张卡；中文「热门榜 #12」已经够短，保持（用户 2026-10-28）
      badge: tc("热门榜 #" + pos, "#" + pos), badgeKind: "hot",
      badgeTitle: tc("热门榜第 " + pos + " 位", "Trending #" + pos),
      onClick: function () { openPerfModal({ src: "hot", stashId: pf.stashId, name: pf.name, image: pf.image, sceneCount: pf.sceneCount, rank: pos }); },
    });
  }

  // ── 钻取视图（§3.3：面包屑 + 分页 + 筛选）───────────────────────────────
  // preview 不再是独立页 tab，并入 latest 视图的「预告」子 tab（用户 2026-10-25）；
  // DRILL.preview 保留为 latest+previewSub 时的配置。
  // 这里不要放 tc(…) 常量：模块加载时语言可能还没定，会把语言定死（同 META_LABEL 那个坑）。
  // 视图名的中英对照走 VIEWS 的 zh/en，用到时才 tc。
  var DRILL = {
    latest: { key: "latest", items: function (d) { return d.latestList || d.latestFull || d.latest || []; }, sort: "date-desc" },
    preview: { key: "latest", items: function (d) { return d.previewList || d.previewFull || d.preview || []; }, sort: "date-asc", days: true },
    trending: { key: "trending", items: function (t) { return t.items || []; }, sort: "hot", inlib: true, owned: true, rank: true },
    // 累计热度（K3）：与热门榜同形 —— 同样是「源给的榜单位次」，卡片同样标
    // 库内演员 / 在库中，不按日期过滤也不重排
    popular: { key: "popular", items: function (t) { return t.items || []; }, sort: "hot", inlib: true, owned: true, rank: true },
    studios: {
      key: "studios",
      items: function (st) {
        if (notifyPreviewScenes()) return st.listItems || st.allItems || st.items || [];
        return st.listPublishedItems || st.allPublishedItems || st.publishedItems ||
          (st.items || []).filter(function (it) { return !isPreviewScene(it.scene); });
      },
      sort: "date-desc",
    },
  };
  function latestSub() {
    return dpPrefs().latestSub === "preview" ? "preview" : "new";
  }
  function renderDrill(c, view) {
    var cfg = DRILL[view];
    // latest 视图内嵌「已发布 | 预告」子 tab
    var sub = view === "latest" ? latestSub() : "";
    if (view === "latest" && sub === "preview") cfg = DRILL.preview;
    // 热门视图内嵌「近期热门 | 累计热度」子 tab（K3）
    var tsub = view === "trending" ? trendSub() : "";
    if (tsub === "popular") cfg = DRILL.popular;
    var thead = view === "trending" ? trendHead() : null;
    var ds = _dp.d[cfg.key];
    // 累计热度换了时间范围：手里这份（或这个错误）属于旧范围，作废重取。
    // 旧请求还在途时 ensureData 会跳过，它回来后的那次重绘再走到这里重取
    if (tsub === "popular") {
      var wantTag = popularRange().tag;
      var oldErr = _dp.err.popular;
      if ((ds && ds.rangeTag !== wantTag) || (!ds && oldErr && oldErr.rangeTag && oldErr.rangeTag !== wantTag)) {
        _dp.d.popular = null;
        _dp.err.popular = null;
        ds = null;
        ensureData(["popular"]);
      }
    }
    // 加载中 / 出错时也先画子 tab 行：否则用户既切不回「近期热门」，也换不了范围
    function headNode() {
      if (!thead) return null;
      var h = el("div", "ssd-dp-headrow");
      thead.forEach(function (n) { h.appendChild(n); });
      return h;
    }
    if (!ds) {
      if (_dp.err[cfg.key]) {
        // 老版 stash-box 没有 POPULARITY：重试没用，按钮改成切回「近期热门」
        var err0 = _dp.err[cfg.key];
        if (tsub === "popular" && SSD.isNoPopularityError && SSD.isNoPopularityError(err0)) {
          var h0 = headNode();
          if (h0) c.appendChild(h0);
          var npBox = stateBox("error", tc("这个源的 stash-box 版本较旧，没有热度数据。「近期热门」仍可用。",
            "This source runs an older stash-box without popularity data. Trending still works."), function () {
            setTrendSub("trending");
            render();
          });
          var npBtn = npBox.querySelector(".ssd-dp-retry");
          if (npBtn) npBtn.textContent = tc("看近期热门", "Show Trending");
          c.appendChild(npBox);
          return;
        }
        if (thead) { var h1 = headNode(); if (h1) c.appendChild(h1); }
        c.appendChild(stateBox("error", errText(err0), function () { retryDataset(cfg.key); }));
        return;
      }
      if (thead) { var h2 = headNode(); if (h2) c.appendChild(h2); }
      c.appendChild(stateBox("loading", loadingText()));
      return;
    }
    // 子 tab + 顶部翻页并成一行（§13.5）：原先「子 tab / 顶部翻页 / 网格 /
    // 底部翻页」各占一行，iPad 上白扔约 58px。窄了就由 flex-wrap 把右侧翻页
    // 掉到第二行 —— 正是「不够才换行」。
    var prefs = dpPrefs();
    // 榜单视图默认「原榜顺序」（_dp.popSort 会话内可改，不写偏好）
    var sort = effectiveSort();
    var perPage = toNum(prefs.perPage, 24);
    // 三档「未读场景」只用于最新-已发布；最新-预告保留原有 follow 口径，
    // 由「预告也计入统计」开关决定是否标红/写已读。
    var unreadMode = view === "studios" ? "all"
      : (view === "latest" && latestSub() === "new" && sort === "unread" ? "follow3" : "follow");
    // 预告子 tab 的「未读场景」要「未读优先 + 档期升序」，只换引擎键；下拉里
    // 仍是同一个 "unread" 选项（effectiveSort 的返回值直接赋给 sel.value，
    // 不能出现 option 里没有的键，否则下拉会空白）。
    var engineSort = sort === "unread" && previewActive() ? "unread-asc" : sort;
    var all = sortItems(filterItems(cfg.items(ds)), engineSort, unreadMode);
    // 搜索时不分页（用户 2026-11-29）：命中散落在各页，翻页只会让人以为
    // 「只有这一屏」；一次铺完，上限与多选一致，超出时在末尾说明。
    var searching = !!_dp.search.trim();
    var searchCapped = 0;
    if (searching && all.length > SEL_MAX) {
      searchCapped = all.length;
      all = all.slice(0, SEL_MAX);
    }
    var totalPages = searching ? 1 : Math.max(1, Math.ceil(all.length / perPage));
    if (_dp.page > totalPages) _dp.page = 1;
    var start = searching ? 0 : (_dp.page - 1) * perPage;
    var pageItems = searching ? all : all.slice(start, start + perPage);

    var headrow = el("div", "ssd-dp-headrow");
    // 子 tab：已发布 | 预告（预告分页并入最新 — 用户 2026-10-25）
    // 「返回总览」已移除（用户 2026-10-25 第七轮）
    if (view === "latest") {
      var subRow = el("div", "ssd-dp-tabs ssd-dp-subtabs");
      [["new", tc("已发布 · " + ((ds.latestList || ds.latest || []).length), "Released · " + ((ds.latestList || ds.latest || []).length))],
       ["preview", tc("预告 · " + ((ds.previewList || ds.preview || []).length), "Upcoming · " + ((ds.previewList || ds.preview || []).length))]].forEach(function (pair) {
        var b = el("button", "ssd-dp-tab" + (sub === pair[0] ? " on" : ""), pair[1]);
        b.type = "button";
        b.addEventListener("click", function () {
          dpSetPrefs({ latestSub: pair[0] });
          _dp.page = 1;
          render();
        });
        subRow.appendChild(b);
      });
      headrow.appendChild(subRow);
    }
    if (thead) thead.forEach(function (n) { headrow.appendChild(n); });
    // 工作室钻取：chips 放在分页左侧、同一行。chips 容器可收缩并在内部换行，
    // 分页 flex:none 留在右上角；名字多时先让 chips 换行，不把分页挤走。
    if (view === "studios" && ds.groups && ds.groups.length) {
      var strip = el("div", "ssd-dp-grpstrip");
      // chip 跟当前统计口径排序：关闭时按已发布计数，只有预告的组自然落到 0。
      // 组本身保留 → 0 的 chip 仍可点进详情看全量（用户 2026-12-03 的 A 方案）。
      ds.groups.slice().sort(function (a, b) {
        var an = statItems(a).length, bn = statItems(b).length;
        if (bn !== an) return bn - an;
        return String(statNewest(b)).localeCompare(String(statNewest(a)));
      }).forEach(function (gg) {
        var cnt = statItems(gg).length;
        var name = (gg.studio && gg.studio.name) || "?";
        var label = name + " · " + cnt;
        var ch = el("button", "ssd-dp-grpchip" + (groupUnreadCount(gg) ? " has-unread" : ""));
        ch.type = "button";
        if (gg.studio && gg.studio.stashId != null) {
          ch.setAttribute("data-studio-id", String(gg.studio.stashId));
        }
        var nmWrap = el("span", "ssd-dp-grpchip-namewrap");
        var nm = el("span", "ssd-dp-grpchip-name");
        nm.textContent = name;
        nmWrap.appendChild(nm);
        ch.appendChild(nmWrap);
        ch.appendChild(el("span", "ssd-dp-grpchip-count", " · " + cnt));
        ch.appendChild(el("span", "ssd-dp-grpchip-dot"));
        ch.title = label; // 窄屏单行省略时仍可悬停看全名
        ch.addEventListener("click", function () { _dp.studioGroup = gg; switchView("studioFilter"); });
        strip.appendChild(ch);
      });
      headrow.appendChild(strip);
    }
    var topPager = pagerBar(view, all.length, totalPages, perPage, { top: true, trim: ds.cacheTrim });
    if (topPager) headrow.appendChild(topPager);
    if (headrow.firstChild) c.appendChild(headrow);

    if (!all.length) {
      // 工作室钻取无任何收藏工作室 → 提示 + 跳转 Stash 原生工作室列表
      // （用户 2026-10-25 第四轮；有关注但无新发布仍走通用空态）
      if (view === "studios" && !ds.studioCount) {
        var noFav = stateBox("empty",
          tc("还没有收藏工作室：在 Stash 里点 ♥ 收藏后，新作品会出现在这里。",
             "No favorited studios yet — favorite (♥) one in Stash and its new releases show up here."));
        var goStash = el("button", "ssd-dp-btn primary", tc("去 Stash 查看", "Open Stash studios"));
        goStash.type = "button";
        goStash.addEventListener("click", function () { window.location.assign(SSD.appUrl("/studios")); });
        noFav.appendChild(goStash);
        c.appendChild(noFav);
      } else if (ds.noPopularity) {
        // 这个源没有热度数据（TPDB）：说清楚并给出换源入口，别显示成「暂无内容」
        c.appendChild(stateBox("empty",
          tc("这个源没有热度数据。在筛选行把数据源换成 StashDB 等 stash-box 即可。",
             "This source has no popularity data. Switch the source in the toolbar to a stash-box such as StashDB.")));
      } else if (ds.hiddenByGender) {
        // 全被性别偏好剪掉：和「源里本来就没有」区分开（用户 2026-11-28）
        c.appendChild(stateBox("empty",
          tc("已按性别偏好隐藏全部 " + ds.hiddenByGender + " 部场景。可在「设置 › 性别偏好」里放宽。",
             "All " + ds.hiddenByGender + " scenes are hidden by your gender preference. Widen it in Settings › Gender preference.")));
      } else {
        c.appendChild(stateBox("empty", (_dp.search || tagFiltering()) ? tc("没有匹配的场景", "No matching scenes") : tc("暂无内容", "Nothing here yet")));
      }
    } else {
      // 只剩一部分：说明「变稀」是过滤造成的（用户 2026-11-28 要求加这条）
      if (ds.hiddenByGender) {
        c.appendChild(el("div", "ssd-dp-genderhint",
          tc("已按性别偏好隐藏 " + ds.hiddenByGender + " 部",
             ds.hiddenByGender + " hidden by gender preference")));
      }
      c.appendChild(sceneGrid(pageItems, {
        days: cfg.days, allowList: true, inlib: cfg.inlib, owned: cfg.owned, rank: cfg.rank,
        unread: view === "studios" ? true
          : (view === "latest" ? (latestSub() === "new" && sort === "unread" ? true : "follow") : false),
      }));
      // 命中超过上限：说清「不是只有这些」，让用户细化关键词（用户 2026-11-29）
      if (searchCapped) {
        c.appendChild(el("div", "ssd-dp-genderhint",
          tc("命中 " + searchCapped + " 部，此处只列前 " + SEL_MAX + " 部，请细化关键词",
             searchCapped + " matches — showing the first " + SEL_MAX + "; narrow the keyword")));
      }
    }
    var bottomPager = pagerBar(view, all.length, totalPages, perPage, { plain: true });
    if (bottomPager) c.appendChild(bottomPager);
    SSD.layoutCardGrid();
  }
  // 纯按钮组（≥2 页才返回节点）
  // 2026-12-03 改版：去掉单步 ‹ ›，最左固定「«」回第一页，最右固定总页数
  // （当前页窗口没包含末页时追加），点击直接翻到最后一页。
  function pagerNav(totalPages) {
    if (totalPages <= 1) return null;
    var pg = el("div", "ssd-dp-pager");
    var first = el("button", "ssd-dp-pg", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 17l-5-5 5-5"></path><path d="M18 17l-5-5 5-5"></path></svg>');
    first.type = "button";
    first.title = tc("第一页", "First page");
    first.setAttribute("aria-label", tc("第一页", "First page"));
    first.disabled = _dp.page <= 1;
    first.addEventListener("click", function () { _dp.page = 1; render({ top: true }); });
    pg.appendChild(first);
    var s = Math.max(1, _dp.page - 2), e = Math.min(totalPages - 1, s + 4);
    if (e - s < 4) s = Math.max(1, e - 4);
    for (var p = s; p <= e; p++) {
      (function (pn) {
        var b = el("button", "ssd-dp-pg" + (pn === _dp.page ? " on" : ""), String(pn));
        b.type = "button";
        b.addEventListener("click", function () { _dp.page = pn; render({ top: true }); });
        pg.appendChild(b);
      })(p);
    }
    // 末页是「跳到最后」的快捷入口，和顺序页码不是一组：竖线必须是真实
    // flex 项，占 1px 宽度，不能再用绝对定位的伪元素只画在间隙里。
    pg.appendChild(el("span", "ssd-dp-pg-sep"));
    var last = el("button", "ssd-dp-pg ssd-dp-pg-last" + (_dp.page === totalPages ? " on" : ""), String(totalPages));
    last.type = "button";
    last.title = tc("最后一页", "Last page");
    last.setAttribute("aria-label", tc("最后一页", "Last page"));
    last.addEventListener("click", function () { _dp.page = totalPages; render({ top: true }); });
    pg.appendChild(last);
    return pg;
  }
  // 分页条（§13.5 三档）
  //   {top:true}   嵌进 .ssd-dp-headrow 的紧凑版：左侧「共 N 部」+ 右侧按钮；
  //                只有 1 页时整块返回 null（调用方跳过，保持一行干净）
  //   {plain:true} 底部行：只有按钮，不再重复计数；1 页返回 null
  //   默认         独立一行：页号 / 总数 / 每页 + 按钮；opts.noInfo 去掉左侧计数
  //                （演员 / 工作室详情底部用 noInfo，用户 2026-12-03）
  //   {trim:true}  缓存被裁过 → 在计数后挂「缓存不完整」，点了重拉
  function pagerBar(view, total, totalPages, perPage, opts) {
    opts = opts || {};
    var pg = pagerNav(totalPages);
    if (opts.plain) {
      if (!pg) return null;
      // 底部只留按钮、不再重复计数；靠右收尾，视觉上不贴着首张卡片
      var end = el("div", "ssd-dp-pagerow is-end");
      end.appendChild(pg);
      return end;
    }
    if (opts.top && !pg && !opts.trim) return null;
    var bar = el("div", opts.top ? "ssd-dp-headrow-pager" : "ssd-dp-pagerow");
    // 页号由按钮高亮表达、每页数筛选栏已有 → 紧凑版只留总数。
    // 演员 / 工作室详情底部不要这行「第 N / M 页 · 共 N 部 · 每页 N」（用户 2026-12-03）。
    if (!opts.noInfo) bar.appendChild(el("span", "ssd-dp-pcount", opts.top
      ? tc("共 " + total + " 部", total + " scenes")
      : tc("第 " + _dp.page + " / " + totalPages + " 页 · 共 " + total + " 部 · 每页 " + perPage,
           "Page " + _dp.page + " / " + totalPages + " · " + total + " items")));
    // 缓存被裁时的唯一可见信号。不写条数（左边「共 N 部」是过滤后的数，
    // 两个数并排会互相打架），细节放 title。
    if (opts.top && opts.trim) {
      var chip = el("button", "ssd-dp-cachetrim", tc("缓存不完整", "Cache incomplete"));
      chip.type = "button";
      chip.title = tc(
        "浏览器缓存只存下最新 " + opts.trim.kept + " 部（本次共拉到 " + opts.trim.seen +
          " 部），更早的没写进存储。点一下重新拉取。",
        "Only the newest " + opts.trim.kept + " of " + opts.trim.seen +
          " scenes fit in the browser cache. Click to refetch.");
      chip.setAttribute("aria-label", chip.title);
      chip.addEventListener("click", doRefresh);
      bar.appendChild(chip);
    }
    if (pg) bar.appendChild(pg);
    return bar;
  }

  // ── 发现演员视图（§3.5 双源 + 本地有更新 — 用户 2026-10-25）───────────────
  function renderPerformers(c) {
    var d = _dp.d.latest, tp = _dp.d.trendingPerf;
    var prefs = dpPrefs();
    var src = ["local", "co", "hot"].indexOf(prefs.perfSrc) >= 0 ? prefs.perfSrc : "co";

    // 子切换（本地有更新 | 共同出演 | 热门榜）
    // 英文标签缩短 + tab 允许换行，避免长词溢出按钮（用户 2026-10-27）
    // 与顶部翻页同处一行（右侧），和其它视图的 headrow 一致 —— 移动端也省一行
    var headrow = el("div", "ssd-dp-headrow");
    var sub = el("div", "ssd-dp-tabs ssd-dp-subtabs");
    [["local", tc("本地有更新", "Local")], ["co", tc("共同出演", "Co-starred")], ["hot", tc("热门演员榜", "Trending")]].forEach(function (pair) {
      var b = el("button", "ssd-dp-tab" + (src === pair[0] ? " on" : ""), pair[1]);
      b.type = "button";
      b.addEventListener("click", function () {
        dpSetPrefs({ perfSrc: pair[0] });
        _dp.page = 1;   // 换子源 = 换列表，页码从头
        render();
      });
      sub.appendChild(b);
    });
    headrow.appendChild(sub);
    c.appendChild(headrow);

    if (!d) {
      if (_dp.err.latest) { c.appendChild(stateBox("error", errText(_dp.err.latest), retryLatest)); return; }
      c.appendChild(stateBox("loading", loadingText()));
      return;
    }
    if (src === "hot" && !tp) {
      if (_dp.err.trendingPerf) { c.appendChild(stateBox("error", errText(_dp.err.trendingPerf), function () { retryDataset("trendingPerf"); })); return; }
      c.appendChild(stateBox("loading"));
      return;
    }
    var q = _dp.search.trim().toLowerCase();
    var grid = el("div", "ssd-dp-grid mini");
    var emptyMsg = tc("暂无可发现的演员", "No performers to discover");
    // 本地有更新 / 共同出演跟筛选栏「每页」分页（用户 2026-11-07）；
    // 热门榜是固定 24 条整榜（名次有意义），不分页。
    // 搜索时同样不分页（用户 2026-11-29）：命中可能落在别的页，翻页看不到；
    // 一次铺完但不超过多选上限。
    var paged = src !== "hot" && !q;
    var perPage = toNum(prefs.perPage, 24);
    var all = [];
    if (src === "local") {
      emptyMsg = tc("回看期内没有新作品", "No new releases in the lookback window");
      all = (d.actorsWithNew || []).filter(function (grp) {
        // 关闭统计时预告-only 演员整行隐藏；开启后照常出现
        if (!notifyPreviewScenes() && !statItems(grp).length) return false;
        return !q || (grp.performer.name || "").toLowerCase().indexOf(q) !== -1;
      });
      if (!all.length && !q && !notifyPreviewScenes() && (d.actorsWithNew || []).length) {
        emptyMsg = tc("仅有预告内容（未计入统计）", "Preview-only releases (not counted in stats)");
      }
    } else if (src === "co") {
      all = buildCoStars({ q: q });
    }
    var perfCapped = 0;
    if (q && all.length > SEL_MAX) { perfCapped = all.length; all = all.slice(0, SEL_MAX); }
    var totalPages = Math.max(1, Math.ceil(all.length / perPage));
    if (paged && _dp.page > totalPages) _dp.page = 1;
    var start = paged ? (_dp.page - 1) * perPage : 0;
    var shown = paged ? all.slice(start, start + perPage) : all;
    // 顶部翻页贴右侧（与其它视图的 headrow 同款）。用 pagerNav 而不是 pagerBar：
    // 后者的计数文案写「共 N 部」，对演员是错的
    var topNav = paged ? pagerNav(totalPages) : null;
    if (topNav) {
      // 宽屏隐藏、窄屏才显示（用户 2026-12-03）：发现演员的列表在桌面有底部
      // 翻页，右上角再放一套会重复；窄屏底部翻页要滚到底，顶部的更方便。
      var tw = el("div", "ssd-dp-headrow-pager is-narrow-only");
      tw.appendChild(topNav);
      headrow.appendChild(tw);
    }
    if (src === "local") {
      // 本地所有有更新的演员（点击 → 演员过滤视图）
      shown.forEach(function (grp) {
        var cnt = statItems(grp).length;
        grid.appendChild(miniPerfCard({
          name: grp.performer.name || "",
          image: grp.performer.image,
          stashId: grp.performer.stashId,
          sub: subLatest(statNewest(grp)),
          badge: tc("新作 " + cnt, cnt + " new"),
          badgeTitle: tc(cnt + " 部新作品", cnt + " new"),
          badgeRead: groupUnreadCount(grp) === 0,
          heart: followHas(grp.performer.stashId),
          onClick: function () { openPerfFilter(grp); },
        }));
      });
    } else if (src === "co") {
      var coBind = coAvatarBinder(d && d.source);
      shown.forEach(function (cs) {
        grid.appendChild(miniPerfCard({
          name: cs.meta.name,
          image: cs.meta.image,
          stashId: cs.meta.stashId,
          sub: coSub(cs),
          badge: coBadge(cs), badgeKind: "co",
          onImg: function (img, set) { coBind.reg(cs.meta.stashId, cs, set); },
          onClick: function () { openPerfModal({ src: "co", stashId: cs.meta.stashId, name: cs.meta.name, image: cs.meta.image, scenes: cs.scenes, items: cs.items, coWith: cs.coWith }); },
        }));
      });
      // 一页的共演卡一起补：96 位以内就是一条请求，翻页/重进都先吃缓存
      coBind.run();
    } else {
      trendingPerfMinis().forEach(function (pm) { grid.appendChild(pm); });
      if (!grid.children.length && trendingDegraded(_dp.d.trendingPerf)) {
        emptyMsg = tc("该源不提供热门演员榜（TPDB 没有热度排序）", "This source has no trending performers list (TPDB has no popularity sort)");
      }
    }
    if (!grid.children.length) { c.appendChild(stateBox("empty", emptyMsg)); return; }
    c.appendChild(grid);
    if (perfCapped) {
      c.appendChild(el("div", "ssd-dp-genderhint",
        tc("命中 " + perfCapped + " 位，此处只列前 " + SEL_MAX + " 位，请细化关键词",
           perfCapped + " matches — showing the first " + SEL_MAX + "; narrow the keyword")));
    }
    // 底部翻页：只有按钮、不重复计数（pagerBar 的计数文案是「部」，对演员是错的）
    var pb = paged && all.length ? pagerBar("performers", all.length, totalPages, perPage, { plain: true }) : null;
    if (pb) c.appendChild(pb);
  }

  // 弹层滚到边界别把背后的发现页带走（手机在顶部继续下拉还会触发下拉刷新）。
  // 滚动容器由 stashDiscover.js 在事件时自己查，所以每个弹层只需把 overlay 交过去。
  function guardDpScroll(overlay) {
    if (SSD.guardScrollChain) SSD.guardScrollChain(overlay);
  }

  // ── 演员详情弹层（§3.5 详情 + 入库 + 在源打开 + 相关场景）───────────────
  var _dpModal = null;
  var _dpModalBackId = 0;
  function closePerfModal() {
    if (_dpModal) { _dpModal.remove(); _dpModal = null; }
    if (_dpModalBackId) { SSD.modalBack.release(_dpModalBackId); _dpModalBackId = 0; }
  }
  // 忽略演员（§C3 / §6.1）：二次点击确认。忽略 = 从 stash-box 查询输入里摘掉
  // 这位演员（真不查，省流量）；记录进全局 ignore.v1，管理页可恢复。
  // 外观由 stashDiscover.js 的 SSD.banButton() 生成（与场景详情弹窗同源）；
  // 这里只留下二次点击之后要做的业务：入库/忽略/撤销/toast。
  function perfIgnoreButton(endpoint, p, after) {
    return SSD.banButton({
      label: tc("忽略", "Ignore"),
      title: tc("忽略这位演员（可在忽略记录里恢复）",
                "Ignore this performer (restore from the ignore records)"),
      aria: tc("忽略这位演员", "Ignore this performer"),
      onConfirm: function () {
      SSD.dpIgnore.ignorePerformer({
        endpoint: endpoint, stashId: p.stashId, name: p.name, image: p.image, aliases: p.aliases,
        country: p.country, birthdate: p.birthdate, gender: p.gender,
      }).then(function (r) {
      if (!r.ok) {
        SSD.toast(SSD.dpIgnore.failText(r), { duration: 8000 });
        return;
      }
      try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
      SSD.toast(tc("已忽略「" + (p.name || "") + "」", "Ignored: " + (p.name || "")), {
        actionText: tc("撤销", "Undo"),
        onAction: function () {
          SSD.dpIgnore.remove("performers", r.key).then(function (u) {
            if (!u.ok) SSD.toast(SSD.dpIgnore.failText(u), { duration: 8000 });
          });
          try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        },
      });
      if (typeof after === "function") after();
      });
      },
    });
  }

  // 热门榜弹窗的「他最近的场景」：源上每次都能查，但同一演员的近期场景
  // 10 分钟内不会变。与 boxPerfDetail 同款（TTL + 在途合并 + 条目上限）——
  // 重开同一张卡、或入库后再打开，直接出图不再转圈。
  var HOT_SCENE_TTL_MS = 10 * 60 * 1000;
  var HOT_SCENE_MAX = 48;                    // 一屏 24 张，留两轮余量
  var _hotScenes = Object.create(null);      // "endpoint|stashId" → {at, scenes}
  var _hotScenesInflight = Object.create(null);

  function hotScenesTrim() {
    var keys = Object.keys(_hotScenes);
    if (keys.length <= HOT_SCENE_MAX) return;
    keys.sort(function (a, b) { return (_hotScenes[a].at || 0) - (_hotScenes[b].at || 0); });
    keys.slice(0, keys.length - HOT_SCENE_MAX).forEach(function (k) { delete _hotScenes[k]; });
  }

  // 失败不写缓存（调用方显示「场景加载失败」，下次重开还能重试）
  function hotPerfScenes(box, stashId, perPage) {
    var key = String(box.endpoint || "") + "|" + String(stashId || "");
    var hit = _hotScenes[key];
    if (hit && Date.now() - hit.at < HOT_SCENE_TTL_MS) return Promise.resolve(hit.scenes);
    if (_hotScenesInflight[key]) return _hotScenesInflight[key];
    var input = { performers: { value: [stashId], modifier: "INCLUDES" }, sort: "DATE", direction: "DESC", per_page: perPage };
    var p = SSD.callBoxSceneList(box, input, BOX_TIMEOUT).then(function (qs) {
      var scenes = (qs && qs.scenes) || [];
      _hotScenes[key] = { at: Date.now(), scenes: scenes };   // 空结果也存：省掉重复查空
      hotScenesTrim();
      return scenes;
    });
    _hotScenesInflight[key] = p.then(function (scenes) {
      delete _hotScenesInflight[key];
      return scenes;
    }, function (e) {
      delete _hotScenesInflight[key];
      throw e;
    });
    return _hotScenesInflight[key];
  }

  function openPerfModal(p) {
    closePerfModal();
    var d = _dp.d.latest;
    if (!d) return;
    var endpoint = d.source.endpoint;
    var apiKey = d.source.apiKey;

    var overlay = el("div", "ssd-dp-modal-overlay");
    SSD.bindOverlayClose(overlay, closePerfModal);
    var m = el("div", "ssd-dp-modal");
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", tc("演员详情", "Performer details"));
    var close = el("button", "ssd-dp-modal-close", MODAL_X);
    close.type = "button";
    close.setAttribute("aria-label", tc("关闭", "Close"));
    close.addEventListener("click", closePerfModal);
    m.appendChild(close);
    // 内容装进内层滚动容器：close 悬浮在 modal 右上角不随内容滚动
    // （用户 2026-10-25 第五轮：弹窗内容一滚关闭按钮就消失）
    var body = el("div", "ssd-dp-modal-body");
    m.appendChild(body);
    guardDpScroll(overlay);

    // 头部：共享演员详情模块（与演员过滤视图同构 — 用户 2026-10-25）
    // 统计行走详情区 info 列（第四轮：不放按钮区下面）
    var statText = p.src === "co"
      ? coStat(p)
      : tc("热门榜 #" + (p.rank || "?") + " · " + (p.sceneCount || 0) + " 部作品", "Trending #" + (p.rank || "?") + " · " + (p.sceneCount || 0) + " scenes");
    var h = buildPerfHead({ name: p.name, image: p.image, stashId: p.stashId, endpoint: endpoint, modal: true, stat: statText });
    body.appendChild(h.head);

    // 按钮区：加入库（弹窗预览 → performerCreate/performerUpdate）
    var acts = el("div", "ssd-dp-pfactions");
    var addBtn = el("button", "ssd-dp-btn primary", tc("＋ 加入库", "＋ Add to library"));
    addBtn.type = "button";
    function markAdded() {
      addBtn.disabled = true;
      // 文案统一成「在库中」（用户 2026-11-06）：入库后这颗按钮既不该再点，
      // 也不该读起来像「刚刚加入」—— 有的演员是几个月前进的库
      addBtn.textContent = tc("在库中", "In Library");
      addBtn.classList.remove("err");
      addBtn.classList.add("ok");
    }
    // 头像翻页状态（详情加载后填充）：加入库用当前查看的这张头像
    var avatarPager = { urls: [], idx: 0 };
    addBtn.addEventListener("click", function () {
      if (addBtn.disabled || !SSD.openImportPerformer) return;
      // 字段预览、同源/同名判定、建档与补全都在弹窗里做（§4.1 第二条路径，
      // 实现在 stashDiscover.js）；这里只负责把结果反映到按钮上
      var avatarUrl = avatarPager.urls[avatarPager.idx] || p.image || "";
      SSD.openImportPerformer({
        endpoint: endpoint, apiKey: apiKey, stashId: p.stashId,
        name: p.name, image: avatarUrl,
        onDone: function (id, mode) {
          markAdded();
          invalidateLocalMemos();
          _dp.d.latest = null; _dp.d.studios = null;
          setTimeout(function () { ensureData(["latest", "studios"]); }, 400);
          if (mode === "link") SSD.toast(tc("已关联到本地已有档案", "Linked to the existing record"));
        },
      });
    });
    // 预检：该 stash_id 已在本地库 → 直接显示已加入，避免重复创建报错
    // （用户 2026-10-25 第五轮：加入后重开弹窗仍显示"加入库"）
    loadLinkedPerformers(endpoint).then(function (linked) {
      if (!addBtn.isConnected || addBtn.disabled) return;
      var already = linked.some(function (lp) { return String(lp.stashId) === String(p.stashId); });
      if (already) markAdded();
    }).catch(function () {});
    acts.appendChild(addBtn);
    // 源按钮：品牌名 + 外链图标（弃 ↗ 文字箭头 — 用户 2026-10-25 第五轮；
    // 详情区右上角那颗在 2026-10-27 已换成返回按钮，这里不再与之对应）
    var boxBtn = el("a", "ssd-dp-btn", SSD.brandNameForEndpoint(endpoint) + I.ext);
    boxBtn.href = SSD.boxWebBase(endpoint) + "/performers/" + p.stashId;
    boxBtn.target = "_blank";
    boxBtn.rel = "noopener noreferrer";
    acts.appendChild(boxBtn);
    // 忽略（§C3 / §6）：摘掉该演员的 stash-box 查询；两次点击确认，记录可撤销/可恢复。
    // 排在按钮区最后（用户 2026-10-29）：它是这排里唯一的破坏性动作，夹在
    // 「加入库」和「在源打开」中间容易被误点。
    acts.appendChild(perfIgnoreButton(endpoint, p, function () { closePerfModal(); }));
    body.appendChild(acts);

    // 相关场景
    var sc = el("div", "ssd-dp-modal-scenes");
    // 档位随发现页滑块（用户 2026-10-28）：弹层不在 .ssd-dp-page 内，
    // 必须自己带一份 data-csize，CSS 才能算出 --ssd-card-min
    sc.setAttribute("data-csize", String(_dp.csize));
    // 角标三件套同理：弹层此时还没挂进 DOM，显式传节点写一次
    applyBadgePrefs([sc]);
    sc.appendChild(el("h4", "ssd-dp-pfsect", tc("相关场景", "Related scenes")));
    var scBody = el("div");
    sc.appendChild(scBody);
    body.appendChild(sc);

    overlay.appendChild(m);
    document.body.appendChild(overlay);
    _dpModal = overlay;
    _dpModalBackId = SSD.modalBack.hold(closePerfModal);   // 返回键＝关闭（移动端）
    document.addEventListener("keydown", function onEsc(e) {
      if (e.key === "Escape") { closePerfModal(); document.removeEventListener("keydown", onEsc); }
    });

    // 演员详情补全（性别/年龄/别名/国籍/头像）：走共享的 box 详情查询，
    // 结果顺带被「加入库」复用 —— 点入库时不再二次请求（用户 2026-10-30）
    SSD.boxPerfDetail(endpoint, apiKey, p.stashId, BOX_TIMEOUT).then(function (pf) {
        if (!_dpModal) return;
        fillPerfDetail(h, pf);
        // 头像翻页：stash-box 头像常有多张，箭头贴在头像左右外侧
        if (pf && pf.images && pf.images.length) avatarPager = buildAvatarPager(h, pf.images);
      }).catch(function () {});

    // 场景区填充：共同出演源 = 共演场景；热门源 = 懒加载近期场景（§3.5）
    // allowList：列表模式下弹层里也是表格（用户 2026-10-28）
    if (p.src === "co" && p.items && p.items.length) {
      scBody.appendChild(sceneGrid(p.items.slice(0, 6), { allowList: true }));
      SSD.layoutCardGrid();
    } else {
      scBody.appendChild(stateBox("loading"));
      hotPerfScenes({ endpoint: endpoint, api_key: apiKey }, p.stashId, 6).then(function (scenes) {
        if (!_dpModal) return;
        scBody.innerHTML = "";
        if (!scenes.length) { scBody.appendChild(stateBox("empty", tc("暂无场景", "No scenes"))); return; }
        var box2 = { name: d.source.name, endpoint: endpoint, apiKey: apiKey };
        scBody.appendChild(sceneGrid(scenes.map(function (s2) { return shapeBoxItem(box2, s2); }), { allowList: true }));
        SSD.layoutCardGrid();
      }).catch(function () {
          if (!_dpModal) return;
          scBody.innerHTML = "";
          scBody.appendChild(stateBox("empty", tc("场景加载失败", "Failed to load scenes")));
        });
    }
  }
  function genderLabel(g) {
    var M = {
      FEMALE: tc("女", "Female"), MALE: tc("男", "Male"),
      TRANSGENDER_FEMALE: tc("跨性别女性", "Trans female"),
      TRANSGENDER_MALE: tc("跨性别男性", "Trans male"),
      INTERSEX: tc("间性", "Intersex"), NON_BINARY: tc("非二元", "Non-binary"),
    };
    return M[g] || g;
  }
  function ageFromBirth(birthDate) {
    var b = new Date(birthDate);
    if (isNaN(b.getTime())) return null;
    var now = new Date(), age = now.getFullYear() - b.getFullYear();
    var m = now.getMonth() - b.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < b.getDate())) age--;
    return age >= 0 && age < 130 ? age : null;
  }

  // ── 共享演员详情模块（演员过滤视图 + 发现演员弹层同构 — 用户 2026-10-25）──
  // 结构：头像（左下角国旗徽标）｜名称 / 别名（名称正下方）/ 性别·年龄 / 统计行。
  // 统计行（p.stat）放 info 列最后一行 = 详情区内部最下面（用户 2026-10-25 第四轮）。
  // 演员 / 工作室详情统计行：按「 · 」分段并在段内禁换行，窄屏折行时
  // 日期不会被拆成「2026-」/「12-03」两截，分隔点也不会单独留在行尾。
  function fillStatLine(node, text) {
    if (!node) return;
    node.textContent = "";
    String(text || "").split(" · ").forEach(function (seg, i) {
      if (i) node.appendChild(document.createTextNode(" "));
      var sp = document.createElement("span");
      sp.className = "ssd-dp-statseg";
      sp.textContent = (i ? "· " : "") + seg;
      node.appendChild(sp);
    });
  }

  function buildPerfHead(p) {
    var head = el("div", "ssd-dp-pfhead" + (p.modal ? " ssd-dp-modal-head" : ""));
    var av = el("div", "ssd-dp-pfav");
    // 内层包住头像+国旗：外层的左右留白留给头像翻页箭头（外部演员弹窗）
    var pic = el("div", "ssd-dp-pfpic");
    var img = document.createElement("img");
    img.className = "ssd-dp-pfavatar";
    img.alt = p.name || "";
    img.src = p.image || letterAvatar(p.name);
    img.onerror = function () { this.src = letterAvatar(p.name); };
    pic.appendChild(img);
    var flag = el("span", "ssd-dp-pfflag");
    flag.style.display = "none";
    pic.appendChild(flag);
    av.appendChild(pic);
    head.appendChild(av);
    var info = el("div", "ssd-dp-pfinfo");
    info.appendChild(el("div", "ssd-dp-pfname", p.name || tc("未知演员", "Unknown")));
    var aliasLine = el("div", "ssd-dp-pfmeta ssd-dp-pfalias");
    info.appendChild(aliasLine);
    var genderLine = el("div", "ssd-dp-pfmeta ssd-dp-pfgender");
    info.appendChild(genderLine);
    var statLine = el("div", "ssd-dp-pfmeta ssd-dp-pfstat");
    if (p.stat) fillStatLine(statLine, p.stat);
    info.appendChild(statLine);
    head.appendChild(info);
    // 详情区右上角外链图标已移除：外部演员弹窗由按钮区「品牌名 + ↗」承担，
    // 本地演员详情该位置改为返回按钮（用户 2026-10-27）
    return { head: head, av: av, avatar: img, flag: flag, aliasLine: aliasLine, genderLine: genderLine, statLine: statLine, info: info };
  }

  // 头像翻页（外部演员弹窗）：stash-box 的演员可有多张头像，箭头落在头像
  // 左右外侧；返回 {urls, idx}，加入库时按 idx 取「最后查看」的那张
  // （用户 2026-10-27）
  function buildAvatarPager(h, images) {
    var urls = [];
    (images || []).forEach(function (im) {
      var u = im && im.url;
      if (u && urls.indexOf(u) < 0) urls.push(u);
    });
    var state = { urls: urls, idx: 0 };
    if (!urls.length) return state;
    h.avatar.src = urls[0];
    if (urls.length < 2) return state;

    var av = h.av;
    var prev = el("button", "ssd-dp-avnav prev", "❮");
    var next = el("button", "ssd-dp-avnav next", "❯");
    prev.type = next.type = "button";
    prev.title = tc("上一张头像", "Previous avatar");
    next.title = tc("下一张头像", "Next avatar");
    prev.setAttribute("aria-label", prev.title);
    next.setAttribute("aria-label", next.title);

    // 张数徽标（右下角，样式对齐场景演员浮窗的年龄徽标）
    var count = el("span", "ssd-perf-badge ssd-dp-avcount");
    // 翻页加载条（头像下边缘内侧），图片 load/error 后隐藏
    var load = el("span", "ssd-dp-avload");
    load.appendChild(document.createElement("i"));
    function hideLoad() { load.classList.remove("on"); }
    h.avatar.addEventListener("load", hideLoad);
    h.avatar.addEventListener("error", hideLoad);

    function show(i) {
      var idx = Math.max(0, Math.min(urls.length - 1, i));
      // 真正换图才亮加载条（首图可能已是当前图）
      if (idx !== state.idx || !h.avatar.getAttribute("src")) load.classList.add("on");
      state.idx = idx;
      h.avatar.src = urls[idx];
      prev.disabled = idx === 0;
      next.disabled = idx === urls.length - 1;
      count.textContent = (idx + 1) + "/" + urls.length;
    }
    prev.addEventListener("click", function () { show(state.idx - 1); });
    next.addEventListener("click", function () { show(state.idx + 1); });
    av.appendChild(prev);
    av.appendChild(next);
    av.appendChild(count);
    av.appendChild(load);
    show(0);
    return state;
  }

  // 详情补全：性别/年龄 → genderLine，别名 → 名称下方，国籍 → 头像国旗徽标，
  // box 头像 URL → 头像。pf 兼容本地（birthdate/alias_list）与 box（birth_date/aliases）。
  function fillPerfDetail(h, pf) {
    if (!pf) return;
    // 性别符号 + 年龄 + 生日（用户 2026-10-30 第八轮）：符号要上色，所以这一行
    // 不能再 join 成字符串 —— 按节点拼，分隔符仍是「 · 」保持原来的一行外观。
    // 生日缺字段（老 Box 记录常见）时整段不出，不留空尾巴。
    var line = h.genderLine;
    line.textContent = "";
    var parts = [];
    if (pf.gender) {
      var sex = document.createElement("span");
      sex.className = "ssd-dp-pfsex";
      var gmNode = genderNode(pf.gender);
      if (gmNode) sex.appendChild(gmNode);
      sex.appendChild(document.createTextNode(genderLabel(pf.gender)));
      parts.push(sex);
    }
    var bd = pf.birth_date || pf.birthdate;
    var age = bd ? ageFromBirth(bd) : null;
    if (age) parts.push(document.createTextNode(tc(age + " 岁", age + " y/o")));
    if (bd) {
      var born = String(bd).slice(0, 10);
      parts.push(document.createTextNode(tc("生日 " + born, "Born " + born)));
    }
    parts.forEach(function (node, i) {
      if (i) line.appendChild(document.createTextNode(" · "));
      line.appendChild(node);
    });
    var al = pf.alias_list || pf.aliases;
    if (al && al.length) {
      // 与演员详情「搜索关联演员」的别名结构一致：只列 3 个，其余用 +N 徽标
      h.aliasLine.textContent = tc("别名：", "Aliases: ") + al.slice(0, 3).join(" / ");
      if (al.length > 3) {
        h.aliasLine.appendChild(document.createTextNode(" "));
        var more = document.createElement("span");
        more.className = "ssd-find-badge";
        more.textContent = "+" + (al.length - 3);
        h.aliasLine.appendChild(more);
      }
    }
    if (pf.images && pf.images[0] && pf.images[0].url) h.avatar.src = pf.images[0].url;
    var iso = countryIso(pf.country);
    if (iso) {
      // 国旗缩小为 flagcdn 图，与场景二级弹窗演员 popup 同一实现
      // （w40 图片 + onerror 文本兜底 — 用户 2026-10-25 第四轮）
      h.flag.title = String(pf.country);
      h.flag.textContent = "";
      var flagImg = document.createElement("img");
      flagImg.src = "https://flagcdn.com/w40/" + iso.toLowerCase() + ".png";
      flagImg.alt = iso;
      flagImg.onerror = function () {
        h.flag.textContent = iso;
        flagImg.remove();
      };
      h.flag.appendChild(flagImg);
      h.flag.style.display = "";
    }
  }

  // 国籍 → ISO 3166-1 alpha-2（本地库存 ISO 码；部分源存全名 → 兜底表）
  function countryIso(c) {
    if (!c) return "";
    var s = String(c).trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(s)) return s;
    var NAMES = {
      JAPAN: "JP", "SOUTH KOREA": "KR", KOREA: "KR", CHINA: "CN", TAIWAN: "TW", "HONG KONG": "HK",
      "UNITED STATES": "US", USA: "US", "UNITED KINGDOM": "GB", UK: "GB", ENGLAND: "GB",
      FRANCE: "FR", GERMANY: "DE", ITALY: "IT", SPAIN: "ES", RUSSIA: "RU", "CZECH REPUBLIC": "CZ",
      THAILAND: "TH", VIETNAM: "VN", INDONESIA: "ID", INDIA: "IN", PHILIPPINES: "PH",
      MALAYSIA: "MY", SINGAPORE: "SG", CANADA: "CA", AUSTRALIA: "AU", BRAZIL: "BR", MEXICO: "MX",
      NETHERLANDS: "NL", POLAND: "PL", SWEDEN: "SE", UKRAINE: "UA", "NEW ZEALAND": "NZ",
    };
    return NAMES[s] || "";
  }

  // 场景卡浮窗里的本地演员头像（2026-12-03）：回到发现页「本地有更新」的
  // 演员详情。优先用 actorsWithNew 里已有的分组（场景/统计都是现成的）；
  // 没有分组时用 linked + 当前 latest 数据拼一个，保证仍落在同一个详情页，
  // 而不是跳到 Stash 原生演员页。
  function openLocalPerformer(localId, stashId) {
    var lid = String(localId == null ? "" : localId);
    var sid = String(stashId == null ? "" : stashId).toLowerCase();
    var d = _dp.d.latest;
    var g = null;
    if (d) {
      (d.actorsWithNew || []).some(function (x) {
        var p = (x && x.performer) || {};
        if ((lid && String(p.localId) === lid) ||
            (sid && String(p.stashId || "").toLowerCase() === sid)) { g = x; return true; }
        return false;
      });
      if (!g) {
        var lp = null;
        (d.linked || []).some(function (p) {
          if ((lid && String(p.localId) === lid) ||
              (sid && String(p.stashId || "").toLowerCase() === sid)) { lp = p; return true; }
          return false;
        });
        if (lp) {
          var key = String(lp.stashId || "").toLowerCase();
          var all = (d.latestFull || d.latest || []).slice();
          if (notifyPreviewScenes()) all = all.concat(d.previewFull || d.preview || []);
          var seen = {}, items = [];
          all.forEach(function (it) {
            var sc = it && it.scene;
            if (!sc) return;
            var hit = (sc.performers || []).some(function (pe) {
              var p = pe && pe.performer;
              return p && key && String(p.id || "").toLowerCase() === key;
            });
            if (!hit) return;
            var k = sceneKey(it.endpoint, sc.id);
            if (seen[k]) return;
            seen[k] = 1;
            items.push(it);
          });
          items.sort(function (a, b) {
            return String(b.scene.release_date || "").localeCompare(String(a.scene.release_date || ""));
          });
          var newest = "", publishedNewest = "";
          items.forEach(function (it) {
            var rd = (it.scene && it.scene.release_date) || "";
            if (rd > newest) newest = rd;
            if (rd && !isPreviewScene(it.scene) && rd > publishedNewest) publishedNewest = rd;
          });
          g = {
            performer: {
              localId: lp.localId || lid,
              stashId: lp.stashId || stashId,
              name: lp.name || "",
              image: localPerformerImage(lp.localId || lid, lp.image || letterAvatar(lp.name || "")),
              favorite: !!followHas(lp.stashId || stashId),
            },
            items: items,
            newest: newest,
            publishedNewest: publishedNewest,
          };
        }
      }
    }
    if (g) { openPerfFilter(g); return; }
    // 数据还没就绪（例如只从热门进来）：退到本地演员页，至少不是死点击。
    if (lid) window.location.assign(SSD.appUrl("/performers/" + encodeURIComponent(lid)));
  }

  // 进入演员过滤视图：记录来源视图，详情页右上角返回时回到列表
  // （总览卡片 / 本地有更新 / 关注「详情」— 用户 2026-10-27）
  function openPerfFilter(grp) {
    _dp.perfGroup = grp;
    _dp.perfFrom = _dp.view || "performers";
    // 返回不仅要回原视图，还要回原页码 / 滚动位置。场景卡浮窗从列表中部点进来时
    // 直接 switchView 会把 page 重置成 1 并滚到顶部，用户回来找不到刚才那张卡。
    _dp.perfBack = {
      view: _dp.perfFrom,
      page: _dp.page || 1,
      scrollY: pageScrollTop(),
      followSeq: _dp.followSeq ? _dp.followSeq.slice() : null,
      followOpenKey: _dp.followOpenKey || null,
    };
    switchView("perfFilter");
  }

  // ── 演员过滤视图（§8.1：上半演员详情 + 下半场景卡）───────────────────────
  function renderPerfFilter(c) {
    var g = _dp.perfGroup;
    var d = _dp.d.latest;
    if (!g || !d) { c.appendChild(stateBox("empty", tc("请从「有新发布的演员」或「关注」进入", "Open from a performer card"))); return; }
    var pf = g.performer;
    var endpoint = d.source.endpoint;

    // 头部：共享演员详情模块（与发现演员弹层同构 — 用户 2026-10-25）
    // 统计行走详情区 info 列（第四轮：不放按钮区下面）
    var h = buildPerfHead({ name: pf.name, image: pf.image, stashId: pf.stashId, endpoint: endpoint,
      stat: statMetaText(g) });
    // 右上角返回：回到进入本视图前的列表（总览 / 本地有更新 / 关注）
    // — 取代原 stash-box 外链图标（用户 2026-10-27）
    var backBtn = el("button", "ssd-dp-extbtn", I.back);
    backBtn.type = "button";
    backBtn.title = tc("返回列表", "Back to list");
    backBtn.setAttribute("aria-label", tc("返回列表", "Back to list"));
    backBtn.addEventListener("click", function () {
      var b = _dp.perfBack;
      if (!b) { switchView(_dp.perfFrom || "performers"); return; }
      switchView(b.view, {
        page: b.page,
        scrollY: b.scrollY,
        followSeq: b.followSeq,
        followOpenKey: b.followOpenKey,
      });
    });
    h.head.appendChild(backBtn);
    h.head.classList.add("has-back");
    c.appendChild(h.head);

    // 按钮区（§8.1：关注 ♥ / 发现 tab / 主页 / stash-box）
    var acts = el("div", "ssd-dp-pfactions");
    // 爱心单独包一层（用户 2026-10-29）：要比正文放大一号，并做成「白里透粉」
    function heartHTML(on) {
      return '<span class="ssd-dp-heart">' + (on ? I.heartFill : I.follow) + "</span>" +
             "<span>" + (on ? tc("已关注", "Following") : tc("关注", "Follow")) + "</span>";
    }
    var heartBtn = el("button", "ssd-dp-btn" + (followHas(pf.stashId) ? " loved" : ""),
      heartHTML(followHas(pf.stashId)));
    heartBtn.type = "button";
    heartBtn.addEventListener("click", function () {
      if (heartBtn.disabled) return;
      heartBtn.disabled = true;
      followToggle({ stashId: pf.stashId, endpoint: endpoint, name: pf.name, image: pf.image, localId: pf.localId })
        .then(function (on) {
          heartBtn.disabled = false;
          heartBtn.className = "ssd-dp-btn" + (on ? " loved" : "");
          heartBtn.innerHTML = heartHTML(on);
          emitUnread();
        });
    });
    acts.appendChild(heartBtn);
    var tabBtn = el("button", "ssd-dp-btn", tc("发现 Tab", "Discover tab"));
    tabBtn.type = "button";
    tabBtn.title = tc("去该演员页的「发现」标签", "Open this performer's Discover tab");
    tabBtn.addEventListener("click", function () {
      try { sessionStorage.setItem("SSD:dp:openTab", String(pf.localId)); } catch (_) {}
      window.location.assign(SSD.appUrl("/performers/" + pf.localId));
    });
    acts.appendChild(tabBtn);
    // 原「主页」按钮 → 源站演员页（品牌名 + 外链图标）；详情区右上角外链
    // 图标已改为返回按钮（用户 2026-10-27）
    var boxBtn = el("a", "ssd-dp-btn", SSD.brandNameForEndpoint(endpoint) + I.ext);
    boxBtn.href = SSD.boxWebBase(endpoint) + "/performers/" + pf.stashId;
    boxBtn.target = "_blank";
    boxBtn.rel = "noopener noreferrer";
    boxBtn.title = tc("在 stash-box 打开", "Open on stash-box");
    acts.appendChild(boxBtn);
    // 忽略演员（§6.3）
    acts.appendChild(perfIgnoreButton(endpoint, pf, function () { render(); }));
    c.appendChild(acts);

    // 已被忽略的演员：从关注页「详情」跳进来时会是空列表，改成占位 + 恢复
    if (SSD.dpIgnore && SSD.dpIgnore.isPerformerIgnored(endpoint, pf.stashId)) {
      var igbox = stateBox("empty", tc("这位演员已在发现页被忽略", "This performer is ignored on Discover"));
      var igRestore = el("button", "ssd-dp-btn primary", tc("恢复显示", "Restore"));
      igRestore.type = "button";
      igRestore.addEventListener("click", function () {
        igRestore.disabled = true;
        SSD.dpIgnore.remove("performers", SSD.dpIgnore.key(endpoint, pf.stashId)).then(function (rr) {
          igRestore.disabled = false;
          if (!rr.ok) {
            SSD.toast(SSD.dpIgnore.failText(rr), { duration: 8000 });
            return;
          }
          try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        });
      });
      igbox.appendChild(igRestore);
      c.appendChild(igbox);
      SSD.layoutCardGrid();
      return;
    }

    // 本地演员详情补全（性别/年龄/别名/国籍国旗）
    SSD.callGQL("query($id:ID!){findPerformer(id:$id){id gender birthdate country alias_list}}", { id: pf.localId }).then(function (r) {
      fillPerfDetail(h, r && r.findPerformer);
    }).catch(function () {});

    // 下半：场景卡（分组内不受 cap 限制）+ 分页（§13.2：高产演员可达数百条）
    // allowList：列表模式下同样落成表格（用户 2026-10-28：原先这里固定网格）
    // unread/§13.6：从关注页点「详情」进钻取后仍要能记已读、仍要画红框，
    // 否则「点详情一部部看完、回关注页还是全红」
    var all = sortItems(filterItems(g.items), _dp.sort || "date-desc");
    var perPage = toNum(dpPrefs().perPage, 24);
    var totalPages = Math.max(1, Math.ceil(all.length / perPage));
    if (_dp.page > totalPages) _dp.page = 1;
    // 顶部右侧翻页：与底部共用同一份 all / totalPages，始终跟列表结果。
    // 同一行优先（操作按钮在左、分页在右），窄屏才整行落到下方靠右。
    var topPager = pagerBar("perfFilter", all.length, totalPages, perPage, { top: true, trim: d.cacheTrim });
    if (topPager) acts.appendChild(topPager);
    var start = (_dp.page - 1) * perPage;
    c.appendChild(sceneGrid(all.slice(start, start + perPage), { unread: true, allowList: true }));
    if (all.length && totalPages > 1) c.appendChild(pagerBar("perfFilter", all.length, totalPages, perPage, { plain: true }));
    SSD.layoutCardGrid();
  }

  // ── 工作室过滤视图（§8.2：与演员过滤视图同构）────────────────────────────
  function renderStudioFilter(c) {
    var g = _dp.studioGroup;
    var st = _dp.d.studios;
    if (!g || !st) { c.appendChild(stateBox("empty", tc("请从「工作室」视图进入", "Open from a studio card"))); return; }
    var endpoint = st.source.endpoint;
    var studio = g.studio || {};

    var head = el("div", "ssd-dp-pfhead has-back");
    // 1:1 小方框（用户 2026-10-27）：图片 contain 保证不裁切，横版 logo 的留白
    // 用同一张图放大模糊后铺底，观感上框是满的。图片和铺底由同一 src 驱动，
    // 加载失败时一起退回字母头像。
    var pic = el("div", "ssd-dp-studiopic");
    var img = document.createElement("img");
    img.className = "ssd-dp-pfavatar ssd-dp-pfavatar--studio";
    img.alt = studio.name || "";
    function setPic(src) {
      img.src = src;
      // 铺底走 CSS 变量：模糊层是伪元素，容器本身不能自带 background-image，
      // 否则图片 contain 区域之外会露出一份未模糊的原图
      pic.style.setProperty("--ssd-studio-bg", 'url("' + String(src).replace(/"/g, "%22") + '")');
    }
    setPic(studio.image || letterAvatar(studio.name));
    img.onerror = function () { setPic(letterAvatar(studio.name)); };
    pic.appendChild(img);
    head.appendChild(pic);
    var info = el("div", "ssd-dp-pfinfo");
    info.appendChild(el("div", "ssd-dp-pfname", studio.name || ""));
    var meta = el("div", "ssd-dp-pfmeta ssd-dp-pfstat");
    fillStatLine(meta, statMetaText(g));
    info.appendChild(meta);
    head.appendChild(info);
    // 右上角返回（用户 2026-10-27）：进到工作室详情后比「去 stash-box」更常用的是
    // 回列表；外链在下方 acts 里已有同名按钮，不重复。
    var back = el("button", "ssd-dp-extbtn", I.back);
    back.type = "button";
    back.title = tc("返回工作室列表", "Back to studios");
    back.setAttribute("aria-label", tc("返回工作室列表", "Back to studios"));
    back.addEventListener("click", function () { switchView("studios"); });
    head.appendChild(back);
    c.appendChild(head);

    var acts = el("div", "ssd-dp-pfactions");
    if (studio.localId) {
      var homeBtn = el("button", "ssd-dp-btn", tc("工作室主页", "Studio page"));
      homeBtn.type = "button";
      homeBtn.addEventListener("click", function () { window.location.assign(SSD.appUrl("/studios/" + studio.localId)); });
      acts.appendChild(homeBtn);
    }
    var boxBtn = el("a", "ssd-dp-btn", SSD.brandNameForEndpoint(endpoint) + I.ext);
    boxBtn.href = SSD.boxWebBase(endpoint) + "/studios/" + studio.stashId;
    boxBtn.target = "_blank";
    boxBtn.rel = "noopener noreferrer";
    acts.appendChild(boxBtn);
    c.appendChild(acts);

    // 场景卡 + 分页（父工作室聚合实测可达 500 条 — §13.1）；unread 见 §13.6
    // 详情始终显示全量（已发布 + 预告），分页、标签面板都跟这份列表走
    var all = sortItems(filterItems(g.allItems || g.items), _dp.sort || "date-desc");
    var perPage = toNum(dpPrefs().perPage, 24);
    var totalPages = Math.max(1, Math.ceil(all.length / perPage));
    if (_dp.page > totalPages) _dp.page = 1;
    // 顶部右侧翻页：与「工作室主页 / 源打开」同一行，窄屏才整行落到下方靠右。
    var topPager = pagerBar("studioFilter", all.length, totalPages, perPage, { top: true, trim: st.cacheTrim });
    if (topPager) acts.appendChild(topPager);
    var start = (_dp.page - 1) * perPage;
    c.appendChild(sceneGrid(all.slice(start, start + perPage), { unread: true, allowList: true }));
    if (all.length && totalPages > 1) c.appendChild(pagerBar("studioFilter", all.length, totalPages, perPage, { plain: true }));
    // 源侧触顶（2026-12-12 用户口径）：工作室查询有 400 条硬上限，只保留最新的那部分；
    // 不打断浏览，只在详情最后留一行说明，省得用户以为「这个工作室就这么多片」。
    if (st.studioTruncated) {
      var capNote = el("div", "ssd-dp-capnote",
                       tc("已达上限 400（只显示该工作室最近的 400 部）",
                          "Capped at 400 — only the studio's 400 most recent scenes are shown"));
      c.appendChild(capNote);
    }
    SSD.layoutCardGrid();
  }

  // ── 关注视图（§3.4：分组 + 未读标记 + 全部已读 + 空状态；P5 补数据层）──
  // 展开某位演员后，把他的分组头顶到视口最上面（用户 2026-11-06）。
  // 手风琴是单开：展开 B 会同时折叠上面的 A，页面高度骤减而浏览器仍保持原
  // scrollTop → B 的整块内容跑到屏幕上方之外，翻得越多偏得越离谱（移动端一屏
  // 只放得下两三个分组，最明显）。render() 重建 DOM 之后按 data-stash-id 找回
  // 新节点，把头的 top 对到吸顶偏移下面。
  function stickGroupTop(stashId) {
    var host = _dp.refs.content;
    if (!host) return;
    var node = null;
    var list = host.querySelectorAll(".ssd-dp-fgrp");
    for (var i = 0; i < list.length; i++) {
      if (list[i].getAttribute("data-stash-id") === stashId) { node = list[i]; break; }
    }
    if (!node) return;
    var head = node.querySelector(".ssd-dp-fgrp-head") || node;
    var rect = head.getBoundingClientRect();
    // 顶栏是 fixed；多选态下工具栏也吸顶，两者都不能把分组头压在下面
    var off = 0;
    try {
      off = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ssd-stick-top")) || 0;
    } catch (_) {}
    var bars = document.querySelectorAll(".ssd-dp-toolbar, .ssd-tab-pane .filtered-list-toolbar");
    for (var j = 0; j < bars.length; j++) {
      var cs = getComputedStyle(bars[j]);
      if (cs.position !== "sticky" && cs.position !== "fixed") continue;
      var br = bars[j].getBoundingClientRect();
      if (br.height && br.top <= off + 4) off = Math.max(off, br.bottom);
    }
    var delta = rect.top - off - 8;
    if (Math.abs(delta) < 8) return;          // 已经贴顶，别为几像素抖一下
    var y = Math.max(0, window.scrollY + delta);
    try { window.scrollTo({ top: y, behavior: "auto" }); }
    catch (_) { window.scrollTo(0, y); }
  }

  function renderFollow(c) {
    var d = _dp.d.latest;
    var allFollow = followList();
    if (!d) {
      if (_dp.err.latest) { c.appendChild(stateBox("error", errText(_dp.err.latest), retryLatest)); return; }
      c.appendChild(stateBox("loading"));
      return;
    }
    // 单源口径（用户 2026-10-25 第七轮）：只列当前数据源的关注演员，
    // 别源演员不在此页显示「回看期内暂无新作品」，切源后自然出现。
    var srcEp = String(d.source.endpoint).toLowerCase();
    var fl = allFollow.filter(function (f) { return String(f.endpoint || "").toLowerCase() === srcEp; });

    // §6.3：关注了 A 又忽略 A → 该分组会静默消失，用户不知道人去哪了。
    // 先拆出来单独计数，在顶部给一条灰条 + 管理入口，不做静默。
    var igPerfs = {};
    try { if (SSD.dpIgnore) igPerfs = SSD.dpIgnore.performers(); } catch (_) {}
    var ignoredFollow = [];
    if (Object.keys(igPerfs).length) {
      var igPrefix = srcEp + ":";
      fl = fl.filter(function (f) {
        if (igPerfs[igPrefix + String(f.stashId).toLowerCase()]) { ignoredFollow.push(f); return false; }
        return true;
      });
    }
    if (ignoredFollow.length) {
      var igbar = el("div", "ssd-dp-ignbar");
      igbar.appendChild(el("span", "ssd-dp-ignbar-text",
        tc("已忽略 " + ignoredFollow.length + " 位关注中的演员",
           ignoredFollow.length + " followed performer" + (ignoredFollow.length > 1 ? "s" : "") + " ignored")));
      var igbtn = el("button", "ssd-dp-btn ghost sm", tc("管理", "Manage"));
      igbtn.type = "button";
      igbtn.addEventListener("click", function () { switchView("ignored"); });
      igbar.appendChild(igbtn);
      c.appendChild(igbar);
    }

    if (!fl.length) {
      var empty = stateBox("empty",
        ignoredFollow.length
          ? tc("关注的演员都在已忽略列表里，点「管理」可恢复。",
               "All followed performers on this source are ignored — use Manage to restore them.")
          : allFollow.length
            ? tc("当前源下还没有关注的演员：换个源，或从收藏导入。",
                 "No followed performers on this source — switch source, or import its favorites.")
            : tc("还没有关注的演员：在演员卡上点 ♥，或从库内收藏导入。",
                 "Not following anyone yet — tap ♥ on a performer card, or import your favorites."));
      empty.appendChild(makeImportButton(true));
      c.appendChild(empty);
      return;
    }

    // 共演是「演员维度推荐」，不套场景级判据（2026-12-10）：场景只要有一个演员符合偏好
    // 就会进列表，同场的男演员曾因此被推荐出来。这里按演员逐个判：
    // 已知性别不符 → 不推荐；未知 → 保留（证明不了不符，宁可多给；TPDB gender
    // 覆盖率仅 10.7%，按「未知隐藏」会把整个模块筛空）。
    var coAllowedG = {};
    (genderFilterPrefs(dpPrefs()) || []).forEach(function (g) { coAllowedG[String(g).toUpperCase()] = true; });
    var groups = d.actorsWithNew || [];
    var byStash = {};
    groups.forEach(function (g) { byStash[String(g.performer.stashId)] = g; });

    // 搜索（用户 2026-10-27）：关注视图原先完全不读 _dp.search，搜索框在此页无反应。
    // 命中规则：演员名命中 → 保留该分组（显示其全部场景）；否则看组内场景是否命中。
    var q = _dp.search.trim().toLowerCase();
    if (q) {
      fl = fl.filter(function (f) {
        if (String(f.name || "").toLowerCase().indexOf(q) !== -1) return true;
        var g = byStash[String(f.stashId)];
        return !!g && g.items.some(function (it) { return itemHaystack(it).indexOf(q) !== -1; });
      });
      if (!fl.length) {
        c.appendChild(stateBox("empty", tc("没有匹配的演员或场景", "No matching performers or scenes")));
        return;
      }
    }

    // 标签筛选（与搜索叠加）：先把「搜索之后、标签之前」的组内场景记进 tagBase
    // 供面板计数，再收掉组内一部都不满足的演员。演员名命中搜索时整组都算
    if (TF) {
      var followSearchItems = function (f) {
        var g = byStash[String(f.stashId)];
        if (!g) return [];
        if (!q || String(f.name || "").toLowerCase().indexOf(q) !== -1) return g.items;
        return g.items.filter(function (it) { return itemHaystack(it).indexOf(q) !== -1; });
      };
      fl.forEach(function (f) {
        followSearchItems(f).forEach(function (it) { _dp.tagBase.push(it); });
      });
      if (tagFiltering()) {
        fl = fl.filter(function (f) {
          return followSearchItems(f).some(function (it) { return TF.matches(it.scene, _dp.tags); });
        });
        if (!fl.length) {
          c.appendChild(stateBox("empty", tc("没有符合标签筛选的新作品", "No new scenes match the tag filter")));
          return;
        }
      }
    }

    // 默认排序（用户 2026-10-27）：有新作品未读 → 有新作品已读 → 无新作品，
    // 同层内按名称（日文片假名/汉字混排用 ja + numeric 更稳）。
    function groupTier(g) {
      var items = notifyItems(g);
      if (!items.length) return 2;
      for (var i = 0; i < items.length; i++) {
        if (!readIs(items[i].endpoint, items[i].scene.id)) return 0;
      }
      return 1;
    }
    function cmpGroups(a, b) {
      var ta = groupTier(byStash[String(a.stashId)]), tb = groupTier(byStash[String(b.stashId)]);
      if (ta !== tb) return ta - tb;
      return String(a.name || "").localeCompare(String(b.name || ""), "ja", { numeric: true });
    }
    // 顺序只在上面的显式动作后重算一次，存成 stashId 快照（用户 2026-12-02）。
    // 之后再怎么读，都不重新分档 —— 否则刚读完的那位立刻沉底，正在看的分组被
    // 换出视窗。快照里没有的（页内新关注）排在末尾、同档按名称。
    if (!_dp.followSeq) {
      _dp.followSeq = fl.slice().sort(cmpGroups).map(function (f) { return String(f.stashId); });
    }
    var _frank = {};
    _dp.followSeq.forEach(function (id, i) { _frank[id] = i; });
    fl = fl.slice().sort(function (a, b) {
      var ra = _frank[String(a.stashId)], rb = _frank[String(b.stashId)];
      if (ra == null && rb == null) return cmpGroups(a, b);
      if (ra == null) return 1;
      if (rb == null) return -1;
      return ra - rb;
    });

    // 顶部：全部已读（§3.4）
    var allPairs = [], unreadTotal = 0;
    fl.forEach(function (f) {
      var g = byStash[String(f.stashId)];
      if (!g) return;
      notifyItems(g).forEach(function (it) {
        allPairs.push([it.endpoint, it.scene.id]);
        if (!readIs(it.endpoint, it.scene.id)) unreadTotal++;
      });
    });
    var bar = el("div", "ssd-dp-followbar");
    bar.appendChild(el("span", "ssd-dp-pcount",
      tc(fl.length + " 位关注 · " + unreadTotal + " 部未读", fl.length + " followed · " + unreadTotal + " unread")));
    // 按钮组靠右（用户 2026-10-27）：导入按钮常驻最右，「全部已读」出现时贴其左侧，
    // 不再出现"三个子元素被 space-between 顶到居中"的跳位。
    // 「全部已读」现在常驻 DOM、只切 display（用户 2026-12-02）：点卡不再重渲染，
    // 显隐得由 paintFollowCounts 就地改，常驻节点才有东西可改。
    var barActs = el("div", "ssd-dp-followbar-acts");
    var allBtn = el("button", "ssd-dp-btn primary icon-only ssd-dp-allread", I.checks);
    allBtn.type = "button";
    allBtn.title = tc("全部标记为已读", "Mark all as read");
    allBtn.setAttribute("aria-label", allBtn.title);
    allBtn.style.display = unreadTotal > 0 ? "" : "none";
    allBtn.addEventListener("click", function () {
      readMarkAll(allPairs);
      emitUnread();
      // 显式动作 = 立即重排（用户 2026-12-02）：清快照，让分组按新的读状态归位
      _dp.followSeq = null;
      render();
    });
    barActs.appendChild(allBtn);
    barActs.appendChild(makeImportButton(true)); // §6.2 增量导入（已关注的自动跳过）
    bar.appendChild(barActs);
    c.appendChild(bar);

    fl.forEach(function (f) {
      var g = byStash[String(f.stashId)];
      var grp = el("div", "ssd-dp-fgrp");
      // 就地刷未读数时靠它把 DOM 分组对回数据（paintFollowCounts）
      grp.setAttribute("data-stash-id", String(f.stashId));
      var head = el("div", "ssd-dp-fgrp-head");
      var img = document.createElement("img");
      img.loading = "lazy";
      img.alt = f.name || "";
      img.src = localPerformerImage(f.localId,
        f.image || g && g.performer.image || letterAvatar(f.name));
      img.onerror = function () { this.src = letterAvatar(f.name); };
      head.appendChild(img);
      var info = el("div", "ssd-dp-fgrp-info");
      info.appendChild(el("div", "ssd-dp-mini-name", f.name || tc("未知演员", "Unknown")));
      var unread = groupUnreadCount(g);
      var sub = el("div", "ssd-dp-mini-sub");
      sub.textContent = followSubText(g, unread);
      if (g && unread) sub.classList.add("has-unread");
      info.appendChild(sub);
      head.appendChild(info);

      var rightBox = el("div", "ssd-dp-fgrp-acts");
      var isOpen = !!g && _dp.followOpenKey === String(f.stashId);
      var toggleRow = function () {
        if (!g) return;
        var open = !isOpen;
        _dp.followOpenKey = open ? String(f.stashId) : null;
        render();
        // 只在展开时定位：折叠时这一组的头本来就在原处，强行滚会白跳一下
        if (open) stickGroupTop(String(f.stashId));
      };
      // 展开箭头：SVG chevron（字符 ▸ 在 13px 下笔画太细，各平台渲染还不一致），
      // 收起朝右 / 展开朝下，靠旋转过渡
      if (g) {
        var caret = el("button", "ssd-dp-fgrp-caret" + (isOpen ? " open" : ""), "");
        caret.type = "button";
        caret.title = tc("展开 / 收起", "Expand / collapse");
        caret.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
          'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M4 6l4 4 4-4"/></svg>';
        caret.addEventListener("click", function (e) {
          e.stopPropagation();
          toggleRow();
        });
        rightBox.appendChild(caret);
      }
      // 详情 = 主色 tonal（半实心）：比 ghost 明显，又不像 primary 那样一屏变成色带
      var goBtn = el("button", "ssd-dp-btn tonal", tc("详情", "Details"));
      goBtn.type = "button";
      goBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (g) openPerfFilter(g);
        else if (f.localId) window.location.assign(SSD.appUrl("/performers/" + f.localId));
      });
      rightBox.appendChild(goBtn);
      // 取关 = 红色 tonal + 爱心斜杠图标（原来的 ♥ 看着像"收藏"，加文字又让英文
      // 版按钮过宽；改成图标后中英两版宽度一致 — 用户 2026-10-27）
      var unfBtn = el("button", "ssd-dp-btn tonal danger icon-only", I.heartOff);
      unfBtn.type = "button";
      unfBtn.title = tc("取消关注", "Unfollow");
      unfBtn.setAttribute("aria-label", unfBtn.title);
      unfBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (unfBtn.disabled) return;
        unfBtn.disabled = true;
        followToggle(f).then(function () {
          unfBtn.disabled = false;
          emitUnread();
          render();
        });
      });
      rightBox.appendChild(unfBtn);
      head.appendChild(rightBox);
      // 整行点击 = 展开/收起（详情、取消关注按钮已 stopPropagation）
      if (g) {
        head.classList.add("is-toggle");
        head.addEventListener("click", toggleRow);
      }
      grp.appendChild(head);

      // 分组体：手风琴，最多展开一位（默认全部收起 — 用户 2026-10-25 第七轮）
      var expanded = isOpen;
      if (g && expanded) {
        var body = el("div", "ssd-dp-fgrp-body");
        // 组内永远是全量场景（含预告）：2026-12-03 定的是「开关只管统计口径 ——
        // 页头、组头计数、未读、红框」，列表与详情一律露出预告，所以这里不能走
        // statItems。组头因此会写「N 部新作品 · M 部预告」，组内也真能看到那 M 部。
        // 搜索与标签筛选都在 filterItems 里一并算；先 filter 再截断。
        var list = filterItems(g.allItems || g.items);
        // 组顺序由 followSeq 冻住（有未读的演员组优先）；选「未读场景」时只叠加
        // 组内排序，不动分组顺序，避免正在看的分组被整页重排。开关开启时预告
        // 也在未读集合里，这里排的就是「已发布 + 预告的并集」。
        if (effectiveSort() === "unread") list = sortItems(list, "unread", "follow");
        // 已发布在前、预告沉底（previewLastList）：预告的日期会天然占满名额，
        // 把已发布（尤其未读那几张）挤出去。只在不把预告当已发布时沉底 ——
        // 开关开启时预告等同已发布，整组纯按上面的排序走，不再分块。
        if (!notifyPreviewScenes()) list = previewLastList(list);
        // 组内不嵌翻页条：关注页是多组纵向堆叠，多套分页会重复，也共用 _dp.page
        // 会串号 → 只铺前「每页」条（名额跟工具栏设置走），看全部走组头「详情」。
        var lim = toNum(dpPrefs().perPage, 24);
        if (!list.length) {
          body.appendChild(el("div", "ssd-dp-mini-sub", tc("这个分组里的新作品都不符合标签筛选", "No new scenes in this group match the tag filter")));
        } else {
          body.appendChild(sceneGrid(list.slice(0, lim), { unread: true, allowList: true }));
          // 组内只截断、不翻页：明确告知还有多少部，并给一个去详情看全量的入口。
          if (list.length > lim) {
            var rest = list.length - lim;
            var more = el("button", "ssd-dp-fgrp-more");
            more.type = "button";
            more.title = tc("查看全部 " + list.length + " 部", "View all " + list.length);
            var moreLine = el("span", "ssd-dp-fgrp-more-text");
            moreLine.appendChild(document.createTextNode(
              tc("仅显示前 " + lim + " 部，还有 " + rest + " 部・", "Showing " + lim + " of " + list.length + " · ")));
            moreLine.appendChild(el("span", "ssd-dp-fgrp-more-link", tc("查看全部 →", "View all →")));
            more.appendChild(moreLine);
            more.addEventListener("click", function (e) {
              e.stopPropagation();
              openPerfFilter(g);
            });
            body.appendChild(more);
          }
        }
        grp.appendChild(body);
      }
      c.appendChild(grp);
    });
    SSD.layoutCardGrid();
  }

  // ═══ 已忽略管理（§7 / §7.1）══════════════════════════════════════════════
  // 无入口 tab（不进 VIEWS），从设置页首行卡片 / 关注页灰条 / toast 进来。
  // 数据全部来自本地快照：已忽略的片可能早从源站下架，反查必然失败 —— 管理页
  // 的搜索、列表、详情一律零 box 请求。
  var _ignTab = "scenes";   // "scenes" | "performers"
  var _ignQ = "";


  // 国旗用图片，不用 emoji（用户 2026-10-30 第 3 条「为什么还是代码」）：Windows
  // 的 Segoe UI Emoji 根本没有国旗字形，区域指示符会退化成两个字母「JP」。插件里
  // 演员卡角标早就走 flagcdn w40（stashDiscover.js 的 ssd-find-flag），这里沿用同一
  // 个源、同一档尺寸；加载失败才退回字母，离线时不至于空白。
  function flagNode(cc) {
    var c = String(cc || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) return null;
    var img = document.createElement("img");
    img.className = "ssd-dp-flag";
    img.src = "https://flagcdn.com/w40/" + c.toLowerCase() + ".png";
    img.alt = c;
    img.title = c;
    img.loading = "lazy";
    img.onerror = function () {
      var s = document.createElement("span");
      s.className = "ssd-dp-flag-cc";
      s.textContent = c;
      if (img.parentNode) img.parentNode.replaceChild(s, img);
    };
    return img;
  }
  // 性别符号上色（用户 2026-10-30）：♀ 粉、♂ 蓝、跨性别/其他 紫。用固定色相而不是
  // 主题强调色 —— 强调色在部分主题里男女会撞成同一个蓝。
  function genderNode(g) {
    var m = genderMark(g);
    if (!m) return null;
    var t = String(g || "").toUpperCase();
    var s = document.createElement("span");
    s.className = "ssd-dp-gm" +
      (t.indexOf("TRANS") !== -1 || t === "NON_BINARY" || t === "INTERSEX" ? " gm-x"
        : (t === "MALE" ? " gm-m" : " gm-f"));
    var svg = genderIconSvg(t, 13);
    if (svg) s.innerHTML = svg;
    else s.textContent = m;   // INTERSEX 等暂无 SVG 的枚举保留原字符
    s.title = t;
    return s;
  }
  function ageFromBirth(s) {
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(s || ""));
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3], now = new Date();
    var age = now.getFullYear() - y;
    if (now.getMonth() + 1 < mo || (now.getMonth() + 1 === mo && now.getDate() < d)) age--;
    return age > 0 && age < 130 ? age : null;
  }
  // 忽略记录的键是 "endpoint:stashId"，endpoint 可能是完整 URL 也可能是短名。
  // 纯字符串判断，零请求 —— 只用来给「什么数据都没有」的卡片兜一行来源。
  function ignKeyParts(key) {
    var k = String(key || "");
    var cut = k.lastIndexOf(":");   // endpoint 里的 "https://" 自带冒号，从右切
    if (cut <= 0) return { ep: k, id: "" };
    return { ep: k.slice(0, cut), id: k.slice(cut + 1) };
  }
  function ignSourceName(key) {
    var e = String(ignKeyParts(key).ep || "").toLowerCase();
    if (e.indexOf("stashdb") !== -1) return "StashDB";
    if (e.indexOf("javstash") !== -1) return "JAVStash";
    if (e.indexOf("theporndb") !== -1) return "TPDB";
    if (e.indexOf("pmvstash") !== -1) return "PMVStash";
    if (e.indexOf("fansdb") !== -1) return "FansDB";
    return e.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
  // 性别：stash-box 给的是枚举名（FEMALE / MALE / TRANSGENDER_FEMALE …）
  function genderMark(g) {
    var s = String(g || "").toUpperCase();
    if (!s) return "";
    if (s.indexOf("FEMALE") !== -1 && s.indexOf("TRANS") === -1) return "♀";
    if (s === "MALE") return "♂";
    if (s.indexOf("TRANSGENDER_FEMALE") !== -1) return "⚧♀";
    if (s.indexOf("TRANSGENDER_MALE") !== -1) return "⚧♂";
    if (s === "NON_BINARY") return "⚧";
    if (s === "INTERSEX") return "⚥";
    return "";
  }

  // 快照截断后的「还有 N 个」徽章（用户 2026-11-07）：存储只留前 4 位演员 /
  // 前 12 个别名，不标出来的话用户会以为这个片子就这么多演员
  function ignMoreBadge(rest) {
    if (!(rest > 0)) return null;
    var b = el("span", "ssd-dp-igmore", "+" + rest);
    b.title = tc("还有 " + rest + " 个未存进快照", rest + " more not in the snapshot");
    return b;
  }

  // ─── 管理页取数（2026-12-10）─────────────────────────────────────────
  // 本地只存 id 集之后，这一页没有 title / 封面可渲染，字段只能回服务端拿。
  // 一次请求取一块 96 行（= 最大页大小，对 24 / 48 / 96 都整除）：
  // 块内翻页纯本地 slice，跨块才再请求一次，搜索也由服务端算（口径见后端 ign_hay）。
  var IGN_CHUNK = 96;
  var _ignView = { kind: "", q: "", chunk: -1, rows: [], total: 0, loading: false, error: "" };
  var _ignReconciled = false;   // 本页面会话是否已对过账（本地 id 集 → 服务端补推）

  function ignViewInvalidate() {
    _ignView.kind = ""; _ignView.q = ""; _ignView.chunk = -1;
    _ignView.rows = []; _ignView.total = 0; _ignView.error = "";
  }

  function ignEnsureChunk(kind, q, chunk, done) {
    if (_ignView.loading) return false;
    _ignView.loading = true;
    _ignView.kind = kind; _ignView.q = q; _ignView.chunk = chunk;
    _ignView.rows = []; _ignView.total = 0; _ignView.error = "";
    var finish = function (err) {
      if (err) _ignView.error = err;
      _ignView.loading = false;
      try { done && done(); } catch (_) {}
    };
    SSD.dpIgnore.query({ kind: kind, q: q, offset: chunk * IGN_CHUNK, limit: IGN_CHUNK })
      .then(function (r) {
        if (!r || r.ok === false) return finish((r && r.error) || tc("读取失败", "could not load"));
        _ignView.rows = r.rows || [];
        _ignView.total = Number(r.total) || 0;
        finish("");
      }, function (e) { finish((e && e.message) || String(e)); });
    return false;
  }

  function restoreIgn(kind, key) {
    return SSD.dpIgnore.remove(kind, key).then(function (r) {
      if (!r.ok) {
        SSD.toast(SSD.dpIgnore.failText(r), { duration: 8000 });
        return false;
      }
      ignViewInvalidate();
      try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
      render();
      return true;
    });
  }

  // 卡片点开：快照详情（不请求 box —— 已下架的片反查必然失败）
  function openIgnDetail(kind, row) {
    var overlay = el("div", "ssd-dp-modal-overlay");
    var backId = 0;
    // 所有关闭路径（× / 点遮罩 / 恢复 / 关闭按钮）都走这里，才能把返回键垫层
    // 一起退掉；否则用户以后要多按一次返回键才离开页面（移动端）
    function shutdown() {
      overlay.remove();
      if (backId) { SSD.modalBack.release(backId); backId = 0; }
    }
    SSD.bindOverlayClose(overlay, shutdown);
    var m = el("div", "ssd-dp-modal ssd-dp-igmodal");
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", tc("忽略记录详情", "Ignored record details"));
    var close = el("button", "ssd-dp-modal-close", MODAL_X);
    close.type = "button";
    close.setAttribute("aria-label", tc("关闭", "Close"));
    close.addEventListener("click", shutdown);
    m.appendChild(close);
    var body = el("div", "ssd-dp-modal-body");

    if (kind === "scenes") {
      if (row.cover) {
        var im = document.createElement("img");
        im.className = "ssd-dp-igcover"; im.loading = "lazy"; im.alt = row.title || "";
        im.src = row.cover;
        im.onerror = function () { this.remove(); };
        body.appendChild(im);
      }
      body.appendChild(el("div", "ssd-dp-igmodaltitle", row.title || row.code || row.key));
      var meta = [row.code, row.studio, row.date].filter(Boolean).join(" · ");
      if (meta) body.appendChild(el("div", "ssd-dp-igmodalmeta", meta));
      // 演员名逐个加边框（用户 2026-10-29）：一串用「·」连起来的名字读不清边界，
      // 尤其日文名里空格很多。chip 也让长名单自然换行。
      if ((row.p || []).length) {
        var pwrap = el("div", "ssd-dp-igchips");
        (row.p || []).forEach(function (nm) {
          pwrap.appendChild(el("span", "ssd-dp-igchip", nm));
        });
        var pMore = ignMoreBadge(Math.max(row.pn || 0, (row.p || []).length) - (row.p || []).length);
        if (pMore) pwrap.appendChild(pMore);
        body.appendChild(pwrap);
      }
      body.appendChild(el("div", "ssd-dp-igmodalmeta", tc("忽略于 " + new Date(row.at || 0).toLocaleString(),
        "Ignored " + new Date(row.at || 0).toLocaleString())));
    } else {
      // 头像改成竖版 132×198（与「发现演员」弹窗的 .ssd-find-photo-frame 同尺寸，
      // 用户 2026-10-30 第 3 条）。竖版之后若仍上下堆叠，右侧会空出 200 多像素的
      // 死区 —— 于是照「发现演员」的分栏：头像在左，信息在右。
      var pbody = el("div", "ssd-dp-igbody");
      var pmain = el("div", "ssd-dp-igmain");
      if (row.image) {
        var av = document.createElement("img");
        av.className = "ssd-dp-igavatar"; av.alt = row.name || "";
        av.src = row.image;
        av.onerror = function () { this.remove(); };
        pbody.appendChild(av);
      }
      pbody.appendChild(pmain);
      body.appendChild(pbody);
      pmain.appendChild(el("div", "ssd-dp-igmodaltitle", row.name || row.key));
      // 快照里已有的都摆出来（零网络开销）：国旗 / 性别 / 年龄 / 生日 / 来源编号。
      // 混排了 <img>（国旗）和带色符号，所以按节点拼，不再 join 字符串。
      var ag = ageFromBirth(row.birthdate);
      var meta = el("div", "ssd-dp-igmodalmeta ssd-dp-igfacts");
      var fl = flagNode(row.country);
      if (fl) meta.appendChild(fl);
      else if (row.country) meta.appendChild(el("span", null, String(row.country).toUpperCase()));
      var gm = genderNode(row.gender);
      if (gm) meta.appendChild(gm);
      if (ag != null) meta.appendChild(el("span", null, ag + tc(" 岁", " yrs")));
      if (row.birthdate) meta.appendChild(el("span", null, tc("生日 ", "Born ") + row.birthdate));
      if (meta.childNodes.length) pmain.appendChild(meta);
      if ((row.alias_list || []).length) {
        var awrap = el("div", "ssd-dp-igchips");
        (row.alias_list || []).forEach(function (nm) { awrap.appendChild(el("span", "ssd-dp-igchip", nm)); });
        var aMore = ignMoreBadge(Math.max(row.an || 0, (row.alias_list || []).length) - (row.alias_list || []).length);
        if (aMore) awrap.appendChild(aMore);
        pmain.appendChild(awrap);
      }
      // 键是 "endpoint:stashId"，endpoint 可能是 URL（自带冒号）→ 从右切，
      // 显示成「来源 StashDB · #id」而不是「来源 https · //stashdb.org/graphql」
      var kp = ignKeyParts(row.key);
      if (kp.id) {
        pmain.appendChild(el("div", "ssd-dp-igmodalmeta dim",
          tc("来源 ", "Source ") + ignSourceName(row.key) + " · #" + kp.id));
      }
      // 「忽略于」跟着信息栏走（原来贴在弹窗底部，分栏后放在右栏末尾更连贯）
      pmain.appendChild(el("div", "ssd-dp-igmodalmeta dim", tc("忽略于 " + new Date(row.at || 0).toLocaleString(),
        "Ignored " + new Date(row.at || 0).toLocaleString())));
    }

    var acts = el("div", "ssd-dp-pfactions");
    var ok = el("button", "ssd-dp-btn primary", tc("恢复显示", "Restore"));
    ok.type = "button";
    ok.addEventListener("click", function () {
      ok.disabled = true;
      restoreIgn(kind, row.key).then(function (done) {
        ok.disabled = false;
        if (done) shutdown();
      });
    });
    acts.appendChild(ok);
    var no = el("button", "ssd-dp-btn ghost", tc("关闭", "Close"));
    no.type = "button";
    no.addEventListener("click", shutdown);
    acts.appendChild(no);
    body.appendChild(acts);

    m.appendChild(body);
    guardDpScroll(overlay);
    overlay.appendChild(m);
    document.body.appendChild(overlay);
    backId = SSD.modalBack.hold(shutdown);   // 返回键＝关闭（移动端）
  }  // 回看窗口：值按钮 + 弹窗（用户 2026-12-12 定稿）。窗口变大 = 让服务端回源站
  // 取更早的历史（整份），窗口变小只收窄显示 —— 代价不对等，所以先把「最远查询到哪天」
  // 摆在输入框下面，没点确认什么都不写（刷新、切 tab 自然还原）。
  // 确认后：变大 → 按当前视图强刷一次（走 ensureServerScenes 的 full 分支，
  // days > catDays 才会 full）；变小 → 只重渲染，一次查询都不发。
  function commitLookback(v) {
    var grew = v > dpRecentDays();
    dpSetPrefs({ recentDays: v });
    resetDataState();
    if (SSD.pollFollowed) SSD.pollFollowed(true);
    var keys = viewDataKeysWithHeader(_dp.view).filter(function (k) { return !SECONDARY_DATASETS[k]; });
    if (keys.length) {
      ensureData(keys, !!grew);
    } else if (grew) {
      // 在设置页确认的：没有数据键可刷，就直接按最新口径补一次全量，
      // 免得用户切回列表时看到「窗口写着 60 天、数据只有 30 天」。
      resolveBase().then(function (base) {
        return refreshDiscover(base, { force: true });
      }).catch(function () {});
    }
    render();
  }

  function openLookbackModal() {
    var cur = dpRecentDays();
    var overlay = el("div", "ssd-dp-modal-overlay");
    var backId = 0;
    function shutdown() {
      document.removeEventListener("keydown", onEsc);
      overlay.remove();
      if (backId) { SSD.modalBack.release(backId); backId = 0; }
    }
    SSD.bindOverlayClose(overlay, shutdown);
    var m = el("div", "ssd-dp-modal ssd-dp-igmodal ssd-dp-initmodal");
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", tc("回看窗口", "Lookback window"));
    var body = el("div", "ssd-dp-modal-body");
    body.appendChild(el("div", "ssd-dp-igmodaltitle", tc("回看窗口", "Lookback window")));

    // text + inputmode=numeric：数字型 input 的 select() 在 Chrome 上不生效（全选不了），
    // 所以 type 仍是 text；原生那对上下箭头与滚轮改由下面自建的 spinner 补回来
    // （2026-12-12 用户要求「保留滚轮增减 + 上下箭头」）。
    var inp = document.createElement("input");
    inp.type = "text";
    inp.inputMode = "numeric";
    inp.autocomplete = "off";
    inp.className = "ssd-dp-setsel ssd-dp-dlgnum";
    inp.value = String(cur);
    inp.setAttribute("aria-label", tc("回看窗口（天）", "Lookback window (days)"));

    // 输入框与「最远查询到 …」同一行（2026-12-12）：日期是输入值的直接后果，
    // 放右边比压在下面少占两行高度，视线也不用上下跳。
    var dlgRow = el("div", "ssd-dp-dlgrow");
    var numWrap = el("div", "ssd-dp-numwrap");
    numWrap.appendChild(inp);

    // 只读展示，不夹值：输入框里打什么就照实算日期（真正落盘时再夹一次）
    function shownVal() {
      var v = parseInt(inp.value, 10);
      if (isNaN(v) || v < 0) v = 0;
      if (v > 3650) v = 3650;
      return v;
    }
    var far = el("div", "ssd-dp-igmodalmeta ssd-dp-dlgfar");
    function syncFar() {
      var v = shownVal();
      far.textContent = v > 0
        ? tc("最远查询到 " + SSD.recentCutoffDate(v), "Oldest date fetched: " + SSD.recentCutoffDate(v))
        : tc("最远查询到 全部历史", "Oldest date fetched: full history");
    }
    inp.addEventListener("input", function () {
      var t = inp.value.replace(/[^\d]/g, "");
      if (t !== inp.value) inp.value = t;
      syncFar();
    });

    // 自建 spinner：上下两颗箭头 + 滚轮 + ↑↓ 键，步长 1 天，夹在 0–3650（0 = 不限）。
    // 输入框留空时按 0 起算，减到 0 就停，不会跳成负数。
    var STEP = 1;
    function step(delta) {
      var v = shownVal() + delta * STEP;
      if (v < 0) v = 0;
      if (v > 3650) v = 3650;
      inp.value = String(v);
      // 写 value 会把选区收成一点（原来全选的 30 变成光标停在末尾），
      // 这里补一次全选：焦点和选区都留在数字上，接着打字就是整段替换（实测 2026-12-12）
      try { inp.focus(); inp.select(); } catch (_) {}
      syncFar();
    }
    var stepCol = el("div", "ssd-dp-numstep");
    [["up", 1], ["down", -1]].forEach(function (d) {
      var b = el("button", null,
        '<svg viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.6" ' +
        'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        (d[1] > 0 ? '<path d="M1.2 4.6L5 1l3.8 3.6"/>' : '<path d="M1.2 1.4L5 5l3.8-3.6"/>') +
        "</svg>");
      b.type = "button";
      b.tabIndex = -1;                    // 焦点留在输入框里，Enter/Esc 才照常生效
      b.setAttribute("aria-label", tc(d[1] > 0 ? "加一天" : "减一天", d[1] > 0 ? "Increase by one day" : "Decrease by one day"));
      // mousedown 拦一下：不拦的话按下箭头会把焦点从输入框挪到按钮上（Enter 就去点
      // 箭头了）。选区另有 step() 里的 select() 负责 —— 光靠这条挡不住选区塌掉。
      b.addEventListener("mousedown", function (e) { e.preventDefault(); });
      b.addEventListener("click", function () { step(d[1]); });
      stepCol.appendChild(b);
    });
    numWrap.appendChild(stepCol);
    // 滚轮：阻止默认，否则会把弹窗背后的页面一起滚走
    numWrap.addEventListener("wheel", function (e) {
      e.preventDefault();
      step(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    inp.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      step(e.key === "ArrowUp" ? 1 : -1);
    });
    syncFar();
    dlgRow.appendChild(numWrap);
    dlgRow.appendChild(far);
    body.appendChild(dlgRow);
    body.appendChild(el("div", "ssd-dp-sethint ssd-dp-dlghint", tc(
      "改大要向源站重取更早的历史，耗时随天数增长；改小只收窄显示，不重取。",
      "Raising it makes the server refetch older history from the source, so it takes longer; lowering it only narrows what is shown and refetches nothing.")));

    var acts = el("div", "ssd-dp-pfactions");
    function apply() {
      var v = shownVal();
      shutdown();
      if (v !== cur) commitLookback(v);
    }
    var yes = el("button", "ssd-dp-btn primary", tc("确认", "Apply"));
    yes.type = "button";
    yes.addEventListener("click", apply);
    acts.appendChild(yes);
    var no = el("button", "ssd-dp-btn ghost", tc("取消", "Cancel"));
    no.type = "button";
    no.addEventListener("click", shutdown);
    acts.appendChild(no);
    body.appendChild(acts);

    inp.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); apply(); }
    });
    // Esc 挂在 document 上：焦点可能已被 Tab 移到「取消」等按钮，输入框收不到键
    function onEsc(e) { if (e.key === "Escape") { e.preventDefault(); shutdown(); } }
    document.addEventListener("keydown", onEsc);

    m.appendChild(body);
    guardDpScroll(overlay);
    overlay.appendChild(m);
    document.body.appendChild(overlay);
    backId = SSD.modalBack.hold(shutdown);
    try { inp.focus(); inp.select(); } catch (_) {}
  }

  // 还原全部：弹窗确认（不可撤销的大批量操作，不用 4 秒两步确认）
  function confirmPluginInit() {
    var overlay = el("div", "ssd-dp-modal-overlay");
    var backId = 0;
    function shutdown() {
      overlay.remove();
      if (backId) { SSD.modalBack.release(backId); backId = 0; }
    }
    SSD.bindOverlayClose(overlay, shutdown);
    var m = el("div", "ssd-dp-modal ssd-dp-igmodal ssd-dp-initmodal");
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", tc("初始化插件", "Reset plugin"));
    var body = el("div", "ssd-dp-modal-body");
    body.appendChild(el("div", "ssd-dp-igmodaltitle", tc("初始化插件", "Reset plugin")));
    body.appendChild(el("div", "ssd-dp-igmodalmeta", tc(
      "将清除设置、关注、已读、忽略名单、性别偏好，以及本地与服务端的全部镜像缓存。此操作不可撤销。",
      "This clears settings, follows, read marks, ignored items, gender preference, plus the local and server-side mirrors. This cannot be undone.")));
    var acts = el("div", "ssd-dp-pfactions");
    var yes = el("button", "ssd-dp-btn solid danger", tc("初始化并重载", "Reset and reload"));
    yes.type = "button";
    yes.addEventListener("click", function () {
      yes.disabled = true;
      runPluginInit().then(function (ok) {
        if (!ok) { yes.disabled = false; shutdown(); }
      });
    });
    acts.appendChild(yes);
    var no = el("button", "ssd-dp-btn ghost", tc("取消", "Cancel"));
    no.type = "button";
    no.addEventListener("click", shutdown);
    acts.appendChild(no);
    body.appendChild(acts);
    m.appendChild(body);
    guardDpScroll(overlay);
    overlay.appendChild(m);
    document.body.appendChild(overlay);
    backId = SSD.modalBack.hold(shutdown);
  }

  function confirmRestoreAll(kind) {
    var cnt = SSD.dpIgnore.count();
    var n = kind === "performers" ? cnt.performers : cnt.scenes;
    if (!n) return;
    var isScene = kind === "scenes";
    var overlay = el("div", "ssd-dp-modal-overlay");
    var backId = 0;
    function shutdown() {
      overlay.remove();
      if (backId) { SSD.modalBack.release(backId); backId = 0; }
    }
    SSD.bindOverlayClose(overlay, shutdown);
    var m = el("div", "ssd-dp-modal ssd-dp-igmodal");
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", tc("恢复全部", "Restore all"));
    var body = el("div", "ssd-dp-modal-body");
    body.appendChild(el("div", "ssd-dp-igmodaltitle", tc("恢复全部", "Restore all")));
    body.appendChild(el("div", "ssd-dp-igmodalmeta",
      isScene ? tc("将恢复 " + n + " 部场景，此操作不可撤销。", n + " scene(s) will be restored. This cannot be undone.")
              : tc("将恢复 " + n + " 位演员，此操作不可撤销。", n + " performer(s) will be restored. This cannot be undone.")));
    var acts = el("div", "ssd-dp-pfactions");
    var yes = el("button", "ssd-dp-btn primary", tc("恢复 " + n + (isScene ? " 部" : " 位"), "Restore " + n));
    yes.type = "button";
    yes.addEventListener("click", function () {
      yes.disabled = true;
      SSD.dpIgnore.restoreAll(kind).then(function (r) {
        shutdown();
        if (!r.ok) {
          SSD.toast(SSD.dpIgnore.failText(r), { duration: 8000 });
          return;
        }
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        _dp.page = 1;
        render();
      });
    });
    acts.appendChild(yes);
    var no = el("button", "ssd-dp-btn ghost", tc("取消", "Cancel"));
    no.type = "button";
    no.addEventListener("click", shutdown);
    acts.appendChild(no);
    body.appendChild(acts);
    m.appendChild(body);
    guardDpScroll(overlay);
    overlay.appendChild(m);
    document.body.appendChild(overlay);
    backId = SSD.modalBack.hold(shutdown);   // 返回键＝取消（移动端）
  }

  // 导出：本地只剩 id，记录回服务端拿（一次 meta_get，满额约 4.7MB，机械盘要等一下）
  function exportIgnored() {
    SSD.toast(tc("正在生成导出文件…", "Preparing the export…"));
    SSD.dpIgnore.exportJSON().then(function (r) {
      if (!r || !r.ok) {
        SSD.toast(tc("导出失败：", "Export failed: ") + ((r && r.error) || ""), { duration: 6000 });
        return;
      }
      try {
        var blob = new Blob([r.text], { type: "application/json" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "stashDiscover-ignored-" + SSD.localDateStr(new Date()) + ".json";
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        SSD.toast(tc("已导出忽略记录", "Ignored records exported"));
      } catch (e) {
        SSD.toast(tc("导出失败：", "Export failed: ") + ((e && e.message) || e), { duration: 6000 });
      }
    });
  }

  // 导入：读导出的 JSON，只补本地没有的记录（不覆盖已有决策）。用隐藏的
  // file input 走系统文件选择，不引第三方依赖。
  function importIgnored() {
    var inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "application/json,.json";
    inp.style.display = "none";
    inp.addEventListener("change", function () {
      var f = inp.files && inp.files[0];
      inp.remove();
      if (!f) return;
      var rd = new FileReader();
      rd.onload = function () {
        var res;
        try { res = SSD.dpIgnore.importJSON(String(rd.result || "")); }
        catch (e) { res = { ok: false, error: (e && e.message) || String(e), added: 0, skipped: 0 }; }
        Promise.resolve(res).then(function (res) {
        // 分批导入可能「前面成功、后面失败」：已写进去的部分照实报，不吞掉
        if (!res.ok && !(res.added > 0)) {
          SSD.toast(tc("导入失败：", "Import failed: ") + (res.error || ""), { duration: 6000 });
          return;
        }
        ignViewInvalidate();
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        _dp.page = 1;
        render();
        // 审计定稿（用户 2026-10-30）：无效条目要报出来，不能静默丢；
        // 文件版本比插件新时提示一句（字段不认识的只会少显示，不会写坏）。
        var note = "";
        if (res.invalid) {
          note += tc(" · " + res.invalid + " 条格式无效已跳过",
                     " · " + res.invalid + " malformed skipped");
        }
        if (res.fileVersion > 1) {
          note += tc(" · 文件版本 " + res.fileVersion + " 比插件新，未识别字段已忽略",
                     " · file v" + res.fileVersion + " is newer, unknown fields ignored");
        }
        if (!res.ok) {
          note += tc(" · 已写入 " + res.added + " 条后中断：" + (res.error || ""),
                     " · stopped after " + res.added + ": " + (res.error || ""));
        }
        SSD.toast(tc("导入 " + res.added + " 条 · 已有 " + res.skipped + " 条",
                     res.added + " imported · " + res.skipped + " already present") + note,
          { duration: note ? 8000 : 5000 });
        });
      };
      rd.onerror = function () { SSD.toast(tc("读取文件失败", "Could not read the file")); };
      rd.readAsText(f);
    });
    document.body.appendChild(inp);
    inp.click();
  }

  function renderIgnored(c) {
    // 进页先对一次账（每次页面会话一次）：本地 id 集里有、服务端没有的记录补推上去。
    // 否则「tab 计数按本地、列表按服务端」会错位成「场景 · 1 / 还没有忽略任何场景」
    //（2026-12-11 实测踩到：服务端 meta-ignore.json 不存在，本地却有 1 条）。
    if (!_ignReconciled && SSD.dpIgnore.reconcile) {
      _ignReconciled = true;
      SSD.dpIgnore.reconcile().then(function (r) {
        if (r && r.ok && (r.added || r.missing)) {
          ignViewInvalidate();
          render();
        }
      }, function () {});
    }
    var count = SSD.dpIgnore.count();
    var trimmed = SSD.dpIgnore.trimmed();
    var prefs = dpPrefs();
    var perPage = toNum(prefs.perPage, 24);
    // 这一页要的是第几块（96 条一块）：page 3 × 24 = 第 0 块，page 5 × 24 = 第 1 块
    var chunkNo = Math.floor(((_dp.page - 1) * perPage) / IGN_CHUNK);
    var sameReq = _ignView.kind === _ignTab && _ignView.q === _ignQ && _ignView.chunk === chunkNo;
    var ready = sameReq && !_ignView.loading && !_ignView.error;
    var err = sameReq ? _ignView.error : "";
    var loading = !ready && !err;
    var total = sameReq ? _ignView.total : 0;
    // 只有「换源 / 换搜索词 / 跨块 / 空缓存」才真发请求；同块内翻页与换页大小零请求
    if (!ready && !err && !_ignView.loading) ignEnsureChunk(_ignTab, _ignQ, chunkNo, function () { render(); });

    // 顶部一行：搜索框 + 场景/演员 切换 + 计数（§7.1 一行放完）
    var head = el("div", "ssd-dp-ignhead");
    var wrap = el("label", "ssd-dp-ignsearch");
    var input = document.createElement("input");
    input.type = "search";
    input.value = _ignQ;
    input.placeholder = tc("搜索标题 / 番号 / 工作室 / 演员…", "Search title / code / studio / performer…");
    input.setAttribute("aria-label", tc("搜索已忽略记录", "Search ignored records"));
    var t = 0;
    input.addEventListener("input", function () {
      clearTimeout(t);
      t = setTimeout(function () {
        _ignQ = input.value;
        _dp.page = 1;          // 搜索词变化重置到第 1 页
        render();
      }, 150);
    });
    wrap.appendChild(input);
    head.appendChild(wrap);

    var isScene = _ignTab === "scenes";

    var tabs = el("div", "ssd-dp-tabs ssd-dp-subtabs ssd-dp-igntabs");
    [["scenes", tc("场景 · " + count.scenes, "Scenes · " + count.scenes)],
     ["performers", tc("演员 · " + count.performers, "Performers · " + count.performers)]].forEach(function (pair) {
      var b = el("button", "ssd-dp-tab" + (_ignTab === pair[0] ? " on" : ""), pair[1]);
      b.type = "button";
      // 搜索结果数挂 title：去掉行内「共 N 部」之后，这里仍能查到命中多少
      if (_ignQ && _ignTab === pair[0]) {
        b.title = tc("匹配 " + total + " 条", total + " matched");
        b.textContent = pair[1] + " · " + (ready ? total : "…");
      }
      b.addEventListener("click", function () {
        if (_ignTab === pair[0]) return;
        _ignTab = pair[0];
        _dp.page = 1;          // 切 tab 保留搜索词、重置页码
        render();
      });
      tabs.appendChild(b);
    });
    head.appendChild(tabs);

    // 计数不再单列一段文字（用户 2026-10-29）：tab 上已经写着「场景 · 3」，
    // 「共 3 部」是同一个数的第二遍，还把这一行撑长。

    var tools = el("div", "ssd-dp-igntools");
    // 每页数量（用户 2026-10-30）：挪到三个动作按钮**前面**。它只影响这一屏
    // 装多少条，属于「怎么展示」；还原/导出/导入是动作，动作排在最后。
    var sizes = [24, 48, 96];
    if (sizes.indexOf(perPage) === -1) sizes.unshift(perPage);
    var ppSel = document.createElement("select");
    ppSel.className = "ssd-dp-ignpp";
    ppSel.title = tc("每页数量", "Per page");
    ppSel.setAttribute("aria-label", tc("每页数量", "Per page"));
    sizes.forEach(function (n) {
      var o = document.createElement("option");
      o.value = String(n);
      o.textContent = n + tc(" / 页", " / page");
      if (perPage === n) o.selected = true;
      ppSel.appendChild(o);
    });
    ppSel.addEventListener("change", function () {
      dpSetPrefs({ perPage: parseInt(this.value, 10) || 24 });
      _dp.page = 1;
      render();
    });
    tools.appendChild(ppSel);

    // 三个动作都改实心（用户 2026-10-29），用颜色分主次：
    //   还原全部 = 主色（唯一会改数据的破坏性操作，最显眼）
    //   导出 = 中性灰   导入 = 绿色（往库里补数据）
    var allBtn = el("button", "ssd-dp-btn primary sm", tc("还原全部", "Restore all"));
    allBtn.type = "button";
    allBtn.disabled = !total;
    allBtn.addEventListener("click", function () { confirmRestoreAll(_ignTab); });
    tools.appendChild(allBtn);
    var expBtn = el("button", "ssd-dp-btn solid sm", tc("导出", "Export"));
    expBtn.type = "button";
    expBtn.addEventListener("click", exportIgnored);
    tools.appendChild(expBtn);
    var impBtn = el("button", "ssd-dp-btn solid gr sm", tc("导入", "Import"));
    impBtn.type = "button";
    impBtn.title = tc("从导出的 JSON 恢复忽略记录", "Restore ignored records from an exported JSON");
    impBtn.addEventListener("click", importIgnored);
    tools.appendChild(impBtn);
    head.appendChild(tools);
    c.appendChild(head);

    // 超上限淘汰过 → 显性提示，不做静默（§3.2）
    if (trimmed > 0) {
      c.appendChild(el("div", "ssd-dp-igntrim",
        tc("已自动淘汰 " + trimmed + " 条最旧记录（场景 / 演员各 10000 条上限）",
           trimmed + " oldest record(s) were dropped automatically (over the per-kind cap of 10000)")));
    }

    if (err) {
      var ebox = el("div", "ssd-dp-state");
      ebox.textContent = tc("读取忽略记录失败：" + err, "Could not load ignored records: " + err);
      c.appendChild(ebox);
      var eacts = el("div", "ssd-dp-state-acts");
      var retry = el("button", "ssd-dp-retry", tc("重试", "Retry"));
      retry.type = "button";
      retry.addEventListener("click", function () { ignViewInvalidate(); render(); });
      eacts.appendChild(retry);
      c.appendChild(eacts);
      return;
    }
    if (loading) {
      var lbox = el("div", "ssd-dp-state");
      lbox.textContent = tc("读取中…", "Loading…");
      c.appendChild(lbox);
      return;
    }
    if (!total) {
      var box = el("div", "ssd-dp-state");
      // 本地 id 集有记录、服务端一条都没有：这不是「没忽略过」，是没同步上去。
      // 正常会在进页时自动补推（ignoreReconcile），这里兜住「补推也失败」的情况
      //（2026-12-11 实测踩到：tab 显示「场景 · 1」、列表却说「还没有忽略任何场景」）。
      var lostN = _ignQ ? 0 : toNum(count[isScene ? "scenes" : "performers"], 0);
      box.textContent = _ignQ
        ? tc("没有匹配「" + _ignQ + "」的记录", "No records match “" + _ignQ + "”")
        : (lostN > 0
          ? tc("本机有 " + lostN + " 条记录还没同步到服务器", lostN + " record(s) here are not on the server yet")
          : (isScene ? tc("还没有忽略任何场景", "No ignored scenes yet")
                     : tc("还没有忽略任何演员", "No ignored performers yet")));
      c.appendChild(box);
      if (!_ignQ && lostN > 0) {
        var sacts = el("div", "ssd-dp-state-acts");
        var push = el("button", "ssd-dp-retry", tc("补推", "Push"));
        push.type = "button";
        push.addEventListener("click", function () {
          push.disabled = true;
          SSD.dpIgnore.reconcile().then(function (r) {
            push.disabled = false;
            if (!r || !r.ok) {
              SSD.toast(tc("补推失败：" + ((r && r.error) || "未知原因"),
                          "Push failed: " + ((r && r.error) || "unknown")));
              return;
            }
            ignViewInvalidate();
            render();
            SSD.toast(tc("已补推 " + (r.added || 0) + " 条", (r.added || 0) + " record(s) pushed"));
          });
        });
        sacts.appendChild(push);
        c.appendChild(sacts);
      }
      if (_ignQ) {
        var acts = el("div", "ssd-dp-state-acts");
        var clr = el("button", "ssd-dp-retry", tc("清空搜索", "Clear search"));
        clr.type = "button";
        clr.addEventListener("click", function () { _ignQ = ""; _dp.page = 1; render(); });
        acts.appendChild(clr);
        c.appendChild(acts);
      }
      return;
    }

    var totalPages = Math.max(1, Math.ceil(total / perPage));
    if (_dp.page > totalPages) { _dp.page = 1; render(); return; }   // 页数变小（换搜索词/恢复）：回到第 1 页重绘
    // 块内偏移：page 5 × 24 落在第 1 块的第 0 条（96 起步）
    var from = (_dp.page - 1) * perPage - chunkNo * IGN_CHUNK;
    if (from < 0) from = 0;
    var slice = (_ignView.rows || []).slice(from, from + perPage);

    var grid = el("div", isScene ? "ssd-card-grid ssd-dp-iggrid" : "ssd-dp-grid mini ssd-dp-iggrid");
    slice.forEach(function (row) {
      if (isScene) {
        var card = el("div", "ssd-dp-igcard");
        var thumb = el("div", "ssd-dp-igthumb");
        if (row.cover) {
          var im = document.createElement("img");
          im.loading = "lazy"; im.alt = row.title || ""; im.src = row.cover;
          im.onerror = function () { this.style.visibility = "hidden"; };
          thumb.appendChild(im);
        } else {
          thumb.appendChild(el("span", "ssd-dp-igph", "?"));
        }
        card.appendChild(thumb);
        card.appendChild(el("div", "ssd-dp-igtitle", row.title || row.code || row.key));
        // 小卡不再显示番号（用户 2026-10-30 第 2 条）：卡片高度有限，番号在
        // 「标题已经重复了一次片名」的情况下价值最低；搜索仍然匹配 code
        // （见后端 ign_hay），弹窗里的 meta 行也照旧保留。
        var metaTxt = [row.studio, row.date].filter(Boolean).join(" · ");
        if (metaTxt) card.appendChild(el("div", "ssd-dp-igmeta", metaTxt));
        if ((row.p || []).length) {
          var sh = (row.p || []).slice(0, 4);
          var pLine = el("div", "ssd-dp-igmeta dim", sh.join(" · "));
          var pRest = ignMoreBadge(Math.max(row.pn || 0, (row.p || []).length) - sh.length);
          if (pRest) pLine.appendChild(pRest);
          card.appendChild(pLine);
        }
        var btn = el("button", "ssd-dp-btn ghost sm ssd-dp-igrestore", tc("恢复显示", "Restore"));
        btn.type = "button";
        btn.addEventListener("click", function (e) { e.stopPropagation(); restoreIgn("scenes", row.key); });
        card.appendChild(btn);
        card.addEventListener("click", function () { openIgnDetail("scenes", row); });
        grid.appendChild(card);
      } else {
        var pcard = el("div", "ssd-dp-igperf");
        var ava = el("div", "ssd-dp-igperfava");
        var pim = document.createElement("img");
        pim.loading = "lazy"; pim.alt = row.name || "";
        pim.src = row.image || letterAvatar(row.name);
        pim.onerror = function () { this.src = letterAvatar(row.name); };
        ava.appendChild(pim);
        pcard.appendChild(ava);
        var info = el("div", "ssd-dp-igperfinfo");
        info.appendChild(el("div", "ssd-dp-mini-name", row.name || row.key));
        // 名字下方标签（用户 2026-10-30）：国旗（图片）、性别（彩色符号）、年龄
        // （birthdate 本地算），都直接来自忽略时的快照。旧记录没有这些字段 →
        // 退回显示别名，再不济显示数据源品牌，不留空卡。
        var pag = ageFromBirth(row.birthdate);
        var aliasTxt = (row.alias_list || []).slice(0, 2).join(" · ");
        var sub = el("div", "ssd-dp-mini-sub");
        var pfl = flagNode(row.country);
        if (pfl) sub.appendChild(pfl);
        var pgm = genderNode(row.gender);
        if (pgm) sub.appendChild(pgm);
        if (pag != null) sub.appendChild(el("span", "ssd-dp-igage", pag + tc(" 岁", " yrs")));
        if (!sub.childNodes.length) {
          sub.textContent = aliasTxt || ignSourceName(row.key);
          // 别名快照最多存 12 个、卡片只摆 2 个 → 多出来的用「+N」交代
          if (aliasTxt) {
            var aRest = ignMoreBadge(Math.max(row.an || 0, (row.alias_list || []).length) - 2);
            if (aRest) sub.appendChild(aRest);
          }
        }
        if (sub.childNodes.length) info.appendChild(sub);
        info.title = [row.name, row.country, genderMark(row.gender),
          (pag != null ? pag + "y" : ""), aliasTxt].filter(Boolean).join(" · ");
        pcard.appendChild(info);
        // 窄屏换行用：0 高度的整行占位，把「恢复」压到下一行并靠左（见 CSS）
        pcard.appendChild(el("div", "ssd-dp-igperf-br"));
        var pbtn = el("button", "ssd-dp-btn ghost sm", tc("恢复", "Restore"));
        pbtn.type = "button";
        pbtn.addEventListener("click", function (e) { e.stopPropagation(); restoreIgn("performers", row.key); });
        pcard.appendChild(pbtn);
        pcard.addEventListener("click", function () { openIgnDetail("performers", row); });
        grid.appendChild(pcard);
      }
    });
    c.appendChild(grid);
    var pb = pagerBar("ignored", total, totalPages, perPage, { plain: true });
    if (pb) c.appendChild(pb);
    SSD.layoutCardGrid();
  }

  // ── 设置视图（§3.7：全部即时生效，localStorage 持久化）────────────────────
  // 右侧滑块开关（用户 2026-10-26：勾选框不好看）
  function switchToggle(checked, onChange, ariaLabel) {
    var lab = el("label", "ssd-dp-switch");
    var inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = !!checked;
    if (ariaLabel) inp.setAttribute("aria-label", ariaLabel);
    inp.addEventListener("change", function () { onChange(inp.checked); });
    lab.appendChild(inp);
    lab.appendChild(el("span", "ssd-dp-switch-track"));
    return lab;
  }

  // 设置写入失败时的就地提示（配额满 → 改动刷新即丢）
  function settingsWarn(wrap, text) {
    if (!wrap) return;
    var old = wrap.querySelector(".ssd-dp-setwarn");
    if (old) old.remove();
    var box = document.createElement("div");
    box.className = "ssd-dp-setwarn";
    box.textContent = text;
    wrap.insertBefore(box, wrap.firstChild);
  }

  // ─── 入库字段开关（§C6）────────────────────────────────────────────────
  var IMP_SCENE_LABELS = {
    title: ["标题", "Title"], date: ["日期", "Date"], details: ["简介", "Details"],
    director: ["导演", "Director"], cover: ["封面", "Cover"],
    urlsWeb: ["网页链接", "Web link"], urlsSrc: ["源站链接", "Source links"],
    performers: ["演员（本地没有就新建）", "Performers (create if missing)"],
  };
  var IMP_PERF_LABELS = {
    gender: ["性别", "Gender"], birthdate: ["生日", "Birthdate"],
    death_date: ["逝世", "Death date"], country: ["国籍", "Country"],
    ethnicity: ["族裔", "Ethnicity"], hair_color: ["发色", "Hair"],
    eye_color: ["瞳色", "Eyes"], height_cm: ["身高", "Height"],
    measurements: ["三围", "Measurements"], career_length: ["从业期", "Career"],
    tattoos: ["纹身", "Tattoos"], piercings: ["穿孔", "Piercings"],
    aliases: ["别名", "Aliases"], urls: ["链接", "Links"], image: ["头像", "Image"],
  };

  function openImportFieldsDialog(kind, reuseBackId) {
    if (!SSD.dpImport) return;
    var isScene = kind !== "performer";
    var store = SSD.dpImport;
    var bag = isScene ? store.get().scene : store.get().performer;
    var keys = isScene ? store.sceneKeys : store.perfKeys;
    var labels = isScene ? IMP_SCENE_LABELS : IMP_PERF_LABELS;

    var overlay = el("div", "ssd-dp-modal-overlay");
    var backId = reuseBackId || 0;
    function onKey(e) { if (e.key === "Escape") close(); }
    function teardown() {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    }
    function close() {
      teardown();
      if (backId) { SSD.modalBack.release(backId); backId = 0; }
    }
    // 「全选 / 全不选」要按新的勾选状态整窗重画：复用同一个 history 垫层，
    // 不 close + 重新 hold —— 那样会一次压两条记录，返回键就得按两下。
    function rebuild() {
      var keep = backId;
      backId = 0;
      teardown();
      setTimeout(function () { openImportFieldsDialog(kind, keep); }, 0);
    }
    document.addEventListener("keydown", onKey);
    SSD.bindOverlayClose(overlay, close);

    var m = el("div", "ssd-dp-modal ssd-dp-fields-modal");
    var closeBtn = el("button", "ssd-dp-modal-close", MODAL_X);
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", tc("关闭", "Close"));
    closeBtn.addEventListener("click", close);
    m.appendChild(closeBtn);
    var body = el("div", "ssd-dp-modal-body");
    m.appendChild(body);
    guardDpScroll(overlay);

    body.appendChild(el("h3", "ssd-dp-set-h", isScene
      ? tc("场景入库字段", "Scene import fields")
      : tc("演员入库字段", "Performer import fields")));
    // 副标题（2026-11-28 重排版）：先一句话说清这张表是干嘛的，下面再分三块
    body.appendChild(el("div", "ssd-dp-fields-sub", tc(
      "勾选要写进库里的字段。灰色的是必填项，入库时总会带上。",
      "Tick the fields to write. Greyed ones are required and always included.")));

    var warn = el("div", "ssd-dp-setwarn");
    warn.style.display = "none";
    body.appendChild(warn);

    function setPatch(patch) {
      var r = store.set(isScene ? "scene" : "performer", patch);
      // 写失败不能静默：localStorage 满时改动一刷新就没了
      if (!r.ok) {
        warn.textContent = tc("保存失败：本地存储已满，刷新后改动会丢。",
          "Could not save: local storage is full — changes are lost on refresh.");
        warn.style.display = "";
      }
    }

    // 置顶组（§C6）：源编号（演员还有名字）永远必需；场景的番号只在
    // codeDedupe 打开时必需 —— 判重按它比对。关着时它就是个普通字段，
    // 勾选状态与其余字段一样存在 bag 里。
    var codeNeeded = isScene && codeDedupeOn();
    var reqWrap = el("div", "ssd-dp-fieldgroup");
    reqWrap.appendChild(el("div", "ssd-dp-fieldgroup-h", tc("必填", "Required")));
    var req = el("div", "ssd-dp-fields ssd-dp-fields-req");
    function reqRow(name, locked) {
      var row = el("label", "ssd-dp-field" + (locked ? " is-req" : ""));
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = locked ? true : bag.code !== false;
      if (locked) {
        // 同入库预览：不用 disabled（会被画成灰框、丢掉主题勾色），改成挡交互；
        // 而且原生勾选框在 hover/按下时会被 Chrome 自己刷亮一层，CSS 压不住，
        // 所以锁定这一格走自绘外壳 .ssd-cbx（用户 2026-11-30）
        cb.setAttribute("aria-disabled", "true");
        cb.tabIndex = -1;
        cb.addEventListener("click", function (e) { e.preventDefault(); });
        var cbox = el("span", "ssd-cbx");
        cbox.appendChild(cb);
        row.appendChild(cbox);
      } else {
        cb.addEventListener("change", function () { setPatch({ code: cb.checked }); });
        row.appendChild(cb);
      }
      row.appendChild(el("span", "ssd-dp-fieldname", name));
      if (locked) row.appendChild(el("span", "ssd-dp-fieldtag", tc("必需", "required")));
      req.appendChild(row);
    }
    if (!isScene) reqRow(tc("名字", "Name"), true);
    if (isScene) reqRow(tc("番号", "Code"), codeNeeded);
    reqRow(tc("源编号", "Source ID"), true);
    reqWrap.appendChild(req);
    body.appendChild(reqWrap);

    // 其他字段：右上角实时显示「已选 8 / 12」，一眼看出这次会带多少东西过去
    var optWrap = el("div", "ssd-dp-fieldgroup");
    var optHead = el("div", "ssd-dp-fieldgroup-h");
    optHead.appendChild(el("span", "", tc("其他字段", "Other fields")));
    var cnt = el("span", "ssd-dp-fieldcount", "");
    optHead.appendChild(cnt);
    optWrap.appendChild(optHead);
    var list = el("div", "ssd-dp-fields");
    function refreshCount() {
      var boxes = list.querySelectorAll('input[type="checkbox"]');
      var on = 0;
      for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) on++;
      cnt.textContent = on + " / " + boxes.length;
    }
    keys.forEach(function (k) {
      if (isScene && k === "code") return;   // 已在置顶组渲染
      var row = el("label", "ssd-dp-field");
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = bag[k] !== false;
      cb.addEventListener("change", function () {
        var p = {};
        p[k] = cb.checked;
        setPatch(p);
        refreshCount();
      });
      row.appendChild(cb);
      row.appendChild(el("span", "ssd-dp-fieldname", tc(labels[k][0], labels[k][1])));
      list.appendChild(row);
    });
    optWrap.appendChild(list);
    body.appendChild(optWrap);
    refreshCount();

    // 演员 / 标签 / 工作室三态（C7，默认全写）。演员这一项原来是勾选框，
    // 「只关联库里已有的、别新建」没法表达 —— 而重名误建恰恰是最常被抱怨的
    // 那点（用户 2026-10-29）。
    if (isScene) {
      var relWrap = el("div", "ssd-dp-fieldgroup");
      relWrap.appendChild(el("div", "ssd-dp-fieldgroup-h", tc("关联处理", "Relations")));
      [["performers", tc("演员", "Performers")], ["tags", tc("标签", "Tags")], ["studio", tc("工作室", "Studio")]].forEach(function (p) {
        var row = el("div", "ssd-dp-setrow");
        row.appendChild(el("span", "ssd-dp-setname", p[1]));
        var sel = document.createElement("select");
        sel.className = "ssd-dp-setsel";
        [["all", tc("全写（含新建）", "Write all (create new)")],
         ["existing", tc("只关联已有", "Link existing only")],
         ["none", tc("不写", "Skip")]].forEach(function (o) {
          var op = document.createElement("option");
          op.value = o[0];
          op.textContent = o[1];
          sel.appendChild(op);
        });
        sel.value = bag[p[0]] || "all";
        sel.addEventListener("change", function () {
          var patch = {};
          patch[p[0]] = sel.value;
          setPatch(patch);
        });
        row.appendChild(sel);
        relWrap.appendChild(row);
      });
      // 一张卡里三行下拉，不写一句就只剩三个看不懂的「全写」
      // → 与上面三行隔一条淡线、行高压一档，跟「只影响发现页和演员弹层…」同一种处理（用户 2026-11-29）
      relWrap.appendChild(el("div", "ssd-dp-sethint sep", tc(
        "「只关联已有」不会新建档案；「不写」这一整块都不带。",
        "Link existing only never creates records; Skip drops the whole group.")));
      body.appendChild(relWrap);
    }

    // 底部：左侧三个辅助动作、右侧「完成」（2026-11-28 重排版）——
    // 原来四个按钮全挤在右边，「完成」和「恢复默认」只差一个字重，容易误点
    var foot = el("div", "ssd-dp-fieldsfoot");
    var footL = el("div", "ssd-dp-fieldsfoot-l");
    [["all", tc("全选", "Select all")], ["none", tc("全不选", "Select none")],
     ["reset", tc("恢复默认", "Reset")]].forEach(function (b) {
      var btn = el("button", "ssd-dp-btn ghost sm", b[1]);
      btn.type = "button";
      btn.addEventListener("click", function () {
        if (b[0] === "reset") store.reset(isScene ? "scene" : "performer");
        else {
          var patch = {};
          keys.forEach(function (k) { patch[k] = b[0] === "all"; });
          if (isScene) {
            // 番号在 codeDedupe 打开时是强制项，不跟随「全不选」
            if (codeNeeded) patch.code = true;
            patch.tags = b[0] === "all" ? "all" : "none";
            patch.studio = patch.tags;
            patch.performers = patch.tags;   // 演员也是三态了，跟着一起全开/全关
          }
          setPatch(patch);
        }
        // 重建弹窗内容：勾选状态散在各 checkbox 上，就地改要全走一遍
        rebuild();
      });
      footL.appendChild(btn);
    });
    foot.appendChild(footL);
    var doneBtn = el("button", "ssd-dp-btn primary sm", tc("完成", "Done"));
    doneBtn.type = "button";
    doneBtn.addEventListener("click", close);
    foot.appendChild(doneBtn);
    body.appendChild(foot);

    overlay.appendChild(m);
    document.body.appendChild(overlay);
    // 返回键＝关闭（移动端）。rebuild 复用旧垫层时要 rebind，否则 layer 里存的还是
    // 上一个（已 remove）overlay 的 close，返回键会「吃掉记录但关不掉窗」。
    if (backId) SSD.modalBack.rebind(backId, close);
    else backId = SSD.modalBack.hold(close);
  }

  // ── 设置页下拉增强（用户 2026-11-07 截图反馈）──────────────────────────
  // 原生 <select> 的弹层不受页面控制：控件靠近视口底部时，列表整块跑到屏幕外，
  // 既不会自动向上翻、也不会被裁进可视区，最后几项点不到。
  // 做法：包成「按钮 + fixed 浮层」，下方空间不够就向上展开，并且高度限制在
  // 可用空间内、内部滚动。原生 select 仍留在 DOM 当值与事件的唯一来源
  // （sel.value 读写、dispatchEvent("change") 照旧），只是 display:none。
  var _nsel = null;   // 打开中的面板 { panel, btn, sel, onDoc, onKey }

  function nselClose() {
    var o = _nsel;
    if (!o) return;
    _nsel = null;
    if (o.panel.parentNode) o.panel.parentNode.removeChild(o.panel);
    o.btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", o.onDoc, true);
    window.removeEventListener("resize", o.onDoc, true);
    window.removeEventListener("scroll", o.onDoc, true);
    document.removeEventListener("keydown", o.onKey, true);
  }

  // 按钮宽度按「最长选项文本」算。原先照抄原生 select 的宽度 +20，纯数字
  // （1～10 / 行数 1～3）那种下拉会继承 select 自带的箭头留白，框比文字宽一倍；
  // 换成隐藏原生节点后反而没有可参考的宽度了，所以直接量文本。
  var _nselCv = null;
  function nselFit(sel, btn) {
    var cs = getComputedStyle(btn);
    var max = 0;
    _nselCv = _nselCv || document.createElement("canvas");
    var ctx = _nselCv.getContext ? _nselCv.getContext("2d") : null;
    if (ctx) {
      ctx.font = (cs.fontWeight || "400") + " " + (cs.fontSize || "12.5px") + " " +
        (cs.fontFamily || "sans-serif");
    }
    Array.prototype.forEach.call(sel.options, function (op) {
      var t = op.textContent || "";
      var w = ctx ? ctx.measureText(t).width : t.length * 7;
      if (w > max) max = w;
    });
    // 文字 + 左右 padding(8×2) + 三角(7) + gap(6) + 边框(2)
    btn.style.minWidth = Math.max(44, Math.ceil(max) + 31) + "px";
  }

  function enhanceSettingSelects(root) {
    nselClose();   // 页面重建 → 旧面板指向已移除的节点
    Array.prototype.forEach.call(root.querySelectorAll("select"), function (sel) {
      if (sel._nselSync) return;
      var btn = el("button", "ssd-dp-setsel ssd-dp-nsel-btn");
      btn.type = "button";
      var aria = sel.getAttribute("aria-label");
      if (aria) btn.setAttribute("aria-label", aria);
      btn.setAttribute("aria-haspopup", "listbox");
      btn.setAttribute("aria-expanded", "false");

      var sync = function () {
        var op = sel.options[sel.selectedIndex];
        btn.textContent = op ? op.textContent : "";
      };
      sel._nselSync = sync;
      sync();

      function open() {
        nselClose();
        sync();
        var rect = btn.getBoundingClientRect();
        var panel = el("div", "ssd-dp-nsel-panel");
        panel.setAttribute("role", "listbox");
        if (aria) panel.setAttribute("aria-label", aria);
        var opts = [];
        Array.prototype.forEach.call(sel.options, function (op) {
          var it = el("button", "ssd-dp-nsel-opt" + (op.value === sel.value ? " on" : ""));
          it.type = "button";
          it.textContent = op.textContent;
          it.setAttribute("role", "option");
          it.setAttribute("aria-selected", op.value === sel.value ? "true" : "false");
          it.addEventListener("click", function () {
            var changed = sel.value !== op.value;
            nselClose();
            if (changed) {
              sel.value = op.value;
              sel.dispatchEvent(new Event("change"));
            }
            sync();
          });
          opts.push(it);
          panel.appendChild(it);
        });
        // 面板挂在 body 上，不在 .ssd-dp-page 里 → 那套 --sx-* 主题变量取不到
        // （弹窗也是这么挂的，所以 .ssd-modal 里单独补了一份）。这里从页面根
        // 读实际值再内联到面板，深浅主题都不用再复制一份变量表。
        // 只带面板样式中真正用到的那几个（底色/边框、正文色、强调色）。
        // 下拉本身就在页面里，.ssd-dp-page 必然存在。变量只定义在这个页面上，
        // 取不到就跳过 —— 拿 body 顶替只会读到空值、把面板画成透明。
        var themeRoot = document.querySelector(".ssd-dp-page");
        if (themeRoot) {
          var trs = getComputedStyle(themeRoot);
          ["--sx-ui2", "--sx-ui3", "--sx-tx", "--sx-acc"].forEach(function (k) {
            var v = trs.getPropertyValue(k);
            if (v && v.trim()) panel.style.setProperty(k, v.trim());
          });
        }
        document.body.appendChild(panel);

        // 定位：默认向下；下方不足 140px 且上方更宽裕时向上翻
        var gap = 6, edge = 8;
        var below = window.innerHeight - rect.bottom - gap - edge;
        var above = rect.top - gap - edge;
        var up = below < 140 && above > below;
        // 高度上限 340：设置页最长的是 1～10 的数值列表（10×31+8≈318），
        // 一屏放得下就不用滚；放不下时由 maxHeight + overflow 兜住
        var maxH = Math.min(340, Math.max(90, up ? above : below));
        panel.style.maxHeight = maxH + "px";
        var pw = Math.min(Math.round(rect.width), window.innerWidth - edge * 2);
        panel.style.width = pw + "px";
        var ph = Math.min(panel.scrollHeight, maxH);
        // 横向贴按钮左缘：面板宽度恒等于按钮宽度（见 nselFit），贴着左缘就等于
        // 桌面那种「右缘对齐」；窄屏控件整行左排，这个方向也正好是想要的方向。
        // 只有按钮本身宽过视口（理论上的超长选项文案）才会被 clamp 挪进来。
        var left = Math.max(edge, Math.min(rect.left, window.innerWidth - pw - edge));
        var top = up ? rect.top - ph - 4 : rect.bottom + 4;
        top = Math.max(edge, Math.min(top, window.innerHeight - ph - edge));
        panel.style.left = Math.round(left) + "px";
        panel.style.top = Math.round(top) + "px";

        var idx = -1;
        opts.forEach(function (o, i) { if (o.classList.contains("on")) idx = i; });
        var act = function (n) {
          if (!opts.length) return;
          idx = (n + opts.length) % opts.length;
          opts.forEach(function (o, i) { o.classList.toggle("act", i === idx); });
          opts[idx].scrollIntoView({ block: "nearest" });
        };
        if (idx >= 0) opts[idx].scrollIntoView({ block: "nearest" });

        // 点外部 / 滚动 / 改窗口大小 → 关。面板自身滚动不算（里面的列表要能滚）
        var onDoc = function (ev) {
          if (ev.type === "scroll") {
            if (!panel.contains(ev.target)) nselClose();
            return;
          }
          if (panel.contains(ev.target) || btn.contains(ev.target)) return;
          nselClose();
        };
        var onKey = function (ev) {
          if (ev.key === "Escape") { nselClose(); btn.focus(); return; }
          if (ev.key === "ArrowDown") { ev.preventDefault(); act(idx + 1); return; }
          if (ev.key === "ArrowUp") { ev.preventDefault(); act(idx - 1); return; }
          if ((ev.key === "Enter" || ev.key === " ") && idx >= 0 && opts[idx]) {
            ev.preventDefault();
            opts[idx].click();
          }
        };
        document.addEventListener("mousedown", onDoc, true);
        window.addEventListener("resize", onDoc, true);
        window.addEventListener("scroll", onDoc, true);
        document.addEventListener("keydown", onKey, true);
        _nsel = { panel: panel, btn: btn, sel: sel, onDoc: onDoc, onKey: onKey };
        btn.setAttribute("aria-expanded", "true");
      }

      btn.addEventListener("click", function () {
        if (_nsel && _nsel.sel === sel) { nselClose(); return; }
        open();
      });

      sel.parentNode.insertBefore(btn, sel.nextSibling);
      sel.classList.add("ssd-dp-nsel-off");
      nselFit(sel, btn);
    });
  }

  // ─── Whisparr 推送质量档案（用户 2026-11-09）──────────────────────────────
  // 选项来自 Whisparr 自己的档案列表，不硬编码 720p/1080p：Whisparr 的清晰度
  // 是档案内容的一部分，写死档位就得猜「1080p 对应哪个档案名」，猜不中只能
  // 静默回退；列真档案则改啥名跟啥名。值（档案 id）存 prefs.whisparrProfile，
  // 场景弹窗（主 JS）同源读同一份，发现页关掉也照旧生效。
  var _wsp = { loading: false, fetched: false, configured: false, profiles: [], error: "" };

  function whisparrProfileId() {
    var p = dpPrefs();
    return p.whisparrProfile ? String(p.whisparrProfile) : "";
  }

  function loadWhisparrProfiles(cb) {
    if (_wsp.loading) return;
    _wsp.loading = true;
    function done(out, err) {
      _wsp.loading = false;
      _wsp.fetched = true;
      if (err) {
        // 调用失败 ≠ 没配置：显示出来并报错，别整组消失让人以为功能没了
        _wsp.configured = true;
        _wsp.profiles = [];
        _wsp.error = err;
      } else {
        _wsp.configured = !!(out && out.configured);
        _wsp.profiles = (out && out.profiles) || [];
        _wsp.error = (out && out.error) || "";
      }
      if (cb) cb();
    }
    if (!SSD.runPluginOp) { done(null, tc("插件未就绪，刷新页面再试", "Plugin not ready — reload the page")); return; }
    SSD.runPluginOp({ mode: "whisparr_profiles" }).then(function (r) {
      var out = r;
      if (typeof out === "string") { try { out = JSON.parse(out); } catch (_) { out = null; } }
      done(out || {}, "");
    }).catch(function (e) {
      done(null, (e && e.message) || String(e));
    });
  }

  function fillWhisparrSettings(host) {
    if (!host) return;
    // showLoading：只有用户点「重试」才画「读取中…」。首次打开设置页还不知
    // 有没有配置 Whisparr，整组先留空 —— 否则未配置它的人会先看到标题再被
    // 撤走（用户 2026-11-15）。代价是配置了 Whisparr 的人要等一次请求才看到
    // 这一组，插入而非闪烁。
    function paint(showLoading) {
      host.innerHTML = "";
      if (_wsp.fetched && !_wsp.configured) { host.style.display = "none"; return; }
      if (!_wsp.fetched && !showLoading) { host.style.display = "none"; return; }
      host.style.display = "";
      host.appendChild(el("h3", "ssd-dp-set-h", "Whisparr"));
      var box = el("div", "ssd-dp-set-box");
      var row = el("div", "ssd-dp-setrow");
      row.appendChild(el("span", "ssd-dp-setname", tc("推送质量档案", "Quality profile for pushes")));

      if (!_wsp.fetched) {
        row.appendChild(el("span", "ssd-dp-sethint", tc("读取中…", "Loading…")));
        box.appendChild(row);
        host.appendChild(box);
        return;
      }
      if (_wsp.error) {
        var retry = el("button", "ssd-dp-btn solid ssd-dp-setbtn", tc("重试", "Retry"));
        retry.type = "button";
        retry.addEventListener("click", function () {
          _wsp.fetched = false;
          paint(true);
          loadWhisparrProfiles(paint);
        });
        row.appendChild(retry);
        box.appendChild(row);
        box.appendChild(el("div", "ssd-dp-sethint",
          tc("读不到档案列表：", "Could not read the profile list: ") + _wsp.error));
        host.appendChild(box);
        return;
      }

      var sel = document.createElement("select");
      sel.className = "ssd-dp-setsel";
      var auto = document.createElement("option");
      auto.value = "";
      // 「自动」= 后端回退链：先找名字叫 Any 的档案，再退到 id 最小的那个
      auto.textContent = tc("自动（Any）", "Automatic (Any)");
      sel.appendChild(auto);
      _wsp.profiles.forEach(function (p) {
        var op = document.createElement("option");
        op.value = String(p.id);
        op.textContent = p.name || ("#" + p.id);
        sel.appendChild(op);
      });
      var cur = whisparrProfileId();
      sel.value = cur && _wsp.profiles.some(function (p) { return String(p.id) === cur; }) ? cur : "";
      sel.addEventListener("change", function () {
        if (!dpSetPrefs({ whisparrProfile: sel.value })) {
          settingsWarn(host.parentNode || host, tc(
            "保存失败：本地存储已满，请先在设置里「重置」清出空间。",
            "Could not save: local storage is full — reset the settings to free space first."));
        }
      });
      row.appendChild(sel);
      box.appendChild(row);
      box.appendChild(el("div", "ssd-dp-sethint", tc(
        "仅对 stashdb.org 源的场景生效。清晰度由 Whisparr 的档案决定；列表里没有想要的档案，先去 Whisparr 里建。",
        "Only for scenes from stashdb.org. Quality comes from the Whisparr profile — add the profile in Whisparr first if it's missing here.")));
      host.appendChild(box);
    }
    paint();
    if (!_wsp.fetched && !_wsp.loading) loadWhisparrProfiles(paint);
  }

  // 源列表的独立取数入口（2026-12-09 起，原名「设置页自救」）：`_dp.boxes` 只在这里
  // 和 refreshAll 写，两处都直接读 getStashBoxes()（配置面），不再由取数结果回吐 ——
  // 源列表属于配置，不该跟着 latest 走，latest 失败也不该让下拉变空。
  // 调用方只有 syncSourceSelect()（渲染时按需补，失败 800ms 后重试一次）；
  // `_srcListTries` 在 refreshAll 里重置：用户点刷新就是明确的「再试一次」。
  var _srcListTrying = false, _srcListTries = 0;
  function ensureSourceList() {
    if ((_dp.boxes || []).length) return;
    if (_srcListTrying || _srcListTries >= 2) return;
    _srcListTrying = true; _srcListTries++;
    SSD.getStashBoxes().then(function (list) {
      _srcListTrying = false;
      if (list && list.length) {
        _dp.boxes = list;
        render();
      } else if (_srcListTries < 2) {
        setTimeout(ensureSourceList, 800);
      }
    }).catch(function (e) {
      _srcListTrying = false;
      console.warn("[SSD] box list for settings failed:", (e && e.message) || e);
      if (_srcListTries < 2) setTimeout(ensureSourceList, 800);
    });
  }

  function renderSettings(c) {
    var prefs = dpPrefs();
    var wrap = el("div", "ssd-dp-settings");

    // 已忽略首行卡片（§7）：左边计数、右边管理入口。放在最前，是这次最想让
    // 用户找得到的东西（论坛要的"忽略"必须有反悔的地方）
    var ignCnt = SSD.dpIgnore.count();
    var ignBox = el("div", "ssd-dp-set-box ssd-dp-set-ign");
    var ignRow = el("div", "ssd-dp-setrow");
    ignRow.appendChild(el("span", "ssd-dp-setname",
      tc("已忽略：" + ignCnt.scenes + " 部场景 · " + ignCnt.performers + " 位演员",
         "Ignored: " + ignCnt.scenes + " scenes · " + ignCnt.performers + " performers")));
    // 三个入口按钮统一实心（用户 2026-10-30）：设置页整屏都是「带边框的卡片里
    // 放一行控件」，幽灵按钮（透明底 + 细边）看着像没加载完的占位；下拉框是实底
    // 的，并排时更明显。
    var ignBtn = el("button", "ssd-dp-btn solid ssd-dp-setbtn ssd-dp-ignbtn",
      '<span class="ssd-dp-btnico">' + I.ban + "</span><span>" + tc("已忽略管理", "Manage ignored") + "</span>");
    ignBtn.type = "button";
    ignBtn.addEventListener("click", function () { switchView("ignored"); });
    ignRow.appendChild(ignBtn);
    ignBox.appendChild(ignRow);
    wrap.appendChild(ignBox);

    // 性别偏好（2026-11-28）：单独一行、单独一张卡。它不只管入库，还管五个
    // 列表的可见性，塞进「入库默认字段」里会被读成只管落库（用户要求单独成行）。
    var gBox = el("div", "ssd-dp-set-box");
    var gRow = el("div", "ssd-dp-setrow ssd-dp-grow");
    gRow.appendChild(el("span", "ssd-dp-setname", tc("性别偏好", "Gender preference")));
    var gCtl = el("div", "ssd-dp-setctl ssd-dp-gset");
    var gBtns = {};
    function curGenders() { return genderFilterPrefs(dpPrefs()); }
    function syncGBtns() {
      var cur = curGenders();
      GENDER_OPTS.forEach(function (o) {
        var b = gBtns[o.value];
        if (!b) return;
        var on = cur.indexOf(o.value) >= 0;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
        // 只剩这一项时不能取消：按钮 disabled 点不动，title 说清为什么
        var last = on && cur.length === 1;
        b.disabled = last;
        b.title = last
          ? tc(o.zh + "：至少保留一项", o.en + ": keep at least one")
          : tc(o.zh, o.en);
      });
    }
    GENDER_OPTS.forEach(function (o) {
      var b = el("button", "ssd-dp-gbtn");
      b.type = "button";
      b.dataset.g = o.value;
      b.innerHTML = genderIconSvg(o.value);
      b.setAttribute("aria-label", tc(o.zh, o.en));
      b.addEventListener("click", function () {
        if (b.disabled) return;
        var cur = curGenders();
        var next = cur.indexOf(o.value) >= 0
          ? cur.filter(function (x) { return x !== o.value; })
          : cur.concat([o.value]);
        if (!next.length) return;                 // 兜一层，正常由 disabled 挡住
        b.disabled = true;
        metaPut("gender", { filter: next }, META_SHORT_TIMEOUT).then(function (r) {
          b.disabled = false;
          if (!r.ok) {
            if (r.stale) { metaReload("gender"); metaStaleToast("gender"); }
            else metaFailToast("gender", r);
            return;
          }
          if (!dpSetPrefs({ genderFilter: next })) return;
          syncGBtns();
          // 纯本地重算：场景数据还在 SWR 缓存里（只重跑过滤管线，不重查源站）。
          // 热门演员榜的缓存 key 里带性别集合，会按新偏好自己取一份。
          resetDataState();
          if (SSD.pollFollowed) SSD.pollFollowed(true);
          ensureData(viewDataKeysWithHeader(_dp.view));
          render();
        });
      });
      gCtl.appendChild(b);
      gBtns[o.value] = b;
    });
    syncGBtns();
    gRow.appendChild(gCtl);
    gBox.appendChild(gRow);
    gBox.appendChild(el("div", "ssd-dp-sethint",
      tc("同时控制近期热门、累计热门、共同出演、热门演员榜、工作室场景，以及场景入库时写入哪些演员。",
         "Also controls Trending, All-time, Co-starred, Trending performers and Studio scenes, plus which performers get written when adding a scene.")));
    wrap.appendChild(gBox);

    // 入库字段卡片（§C6）：左边说明、右边 场景/演员 两个按钮 → 弹窗。
    // 与已忽略卡片并排在前，因为入库和忽略是同一件事的两面 —— 都是"点一下就
    // 落进库里"的操作，用户需要知道落进去的到底是什么。
    if (SSD.dpImport) {
      var impBox = el("div", "ssd-dp-set-box");
      var impRow = el("div", "ssd-dp-setrow");
      // 标题固定为「入库默认字段」（用户 2026-10-29）：原来的「入库字段：场景 8 ·
      // 演员 15」是第二个统计口径，和下面的说明段落一起把这一格撑得很高。
      // 演员那项已改成三态，也不再算得准「勾了几项」。
      impRow.appendChild(el("span", "ssd-dp-setname", tc("入库默认字段", "Default import fields")));
      var impCtl = el("div", "ssd-dp-setctl");
      // 文字前加图标（2026-12-12）：场景=film（片格），演员=person（头肩头像），
      // 两者都在同一行并排，纯文字要读两遍才分得清哪个管什么。
      [["scene", tc("场景", "Scenes"), I.film], ["performer", tc("演员", "Performers"), I.person]].forEach(function (p) {
        var b = el("button", "ssd-dp-btn solid ssd-dp-setbtn",
          '<span class="ssd-dp-btnico">' + p[2] + "</span><span>" + p[1] + "</span>");
        b.type = "button";
        b.addEventListener("click", function () { openImportFieldsDialog(p[0]); });
        impCtl.appendChild(b);
      });
      impRow.appendChild(impCtl);
      impBox.appendChild(impRow);
      wrap.appendChild(impBox);
    }

    // ── 通用 ──
    wrap.appendChild(el("h3", "ssd-dp-set-h", tc("通用", "General")));
    var secG = el("div", "ssd-dp-set-box");

    // 查询源（§4.5：与工具栏下拉同一持久化值；单源时也展示当前值）
    var rowS = el("div", "ssd-dp-setrow");
    rowS.appendChild(el("span", "ssd-dp-setname", tc("查询源", "Data source")));
    var srcSel = document.createElement("select");
    srcSel.className = "ssd-dp-setsel";
    (_dp.boxes || []).forEach(function (b) {
      var op = document.createElement("option");
      // value 用 endpoint：box 的 name 由用户填写、可以重复（Stash 新增
      // stash-box 时默认名就是 "StashDB"），同名时 select 会恒定命中第一项，
      // 表现就是「选了 TPDB 之后切不回 StashDB」（论坛反馈）
      op.value = b.endpoint;
      op.textContent = SSD.brandNameForEndpoint(b.endpoint, b.name);
      srcSel.appendChild(op);
    });
    // 回显只用一套解析：prefs.source → yml preferredBox → 第一个源（resolveSource，
    // 与 resolveBase 同一条规则），所以显示的就是下一轮查询会用的那个源。
    // 不再先看 latest（2026-12-10 定）：源下拉只要 boxes 到了就该显示对的那一项，
    // 不该跟着取数走 —— latest 未回/失败时下拉不能空、也不能落到第一项；缓存里旧
    // 快照的 source 更不该盖掉用户刚选的源。页头统计栏的「源」chip 另有一条口径，
    // 取数失败时自己退到 prefs（9636 行），"这轮实际用哪个源"由它承担，不靠这里兜。
    var srcPick = resolveSource(_dp.boxes || [], _dp.yml || null);
    if (srcPick && srcPick.endpoint) srcSel.value = srcPick.endpoint;
    srcSel.addEventListener("change", function () {
      if (!dpSetPrefs({ source: srcSel.value })) {
        settingsWarn(wrap, tc(
          "保存失败：本地存储已满，请先在设置里「重置」清出空间。",
          "Could not save: local storage is full — reset the settings to free space first."));
      }
      resetDataState();
      // 角标按当前数据源统计（单源口径），切源后立即重算一次
      if (SSD.pollFollowed) SSD.pollFollowed(true);
      // 切源必须压过上一轮还在飞的请求（2026-12-10 实测：不带 force 时 ensureData
      // 见 loading 直接 return，旧源那一轮照旧按 seq 落地，下拉被弹回旧源、prefs
      // 却已是新源）。force 换 seq，旧轮回来即被丢弃。
      ensureData(viewDataKeysWithHeader(_dp.view), true);
      render();
    });
    rowS.appendChild(srcSel);
    secG.appendChild(rowS);

    // ── 本地镜像（2026-12-11；2026-12-12 并入「通用」，紧随查询源）──────────
    // 最新页的数据来自「服务端权威镜像 + 本浏览器镜像」，这一格只说两件事：
    // 现在镜像多大，以及一个「重建本源镜像」（清本地镜像 → 服务端回源站整份重取）。
    // 平时根本不需要点：块指纹一致就只补变化的块；清过浏览器数据 / 换设备是
    // 「把服务端那份整份读回本地」，不发源站查询，与这里的重建不是一回事。
    var mRow = el("div", "ssd-dp-setrow");
    mRow.appendChild(el("span", "ssd-dp-setname", tc("本地镜像", "Local mirror")));
    var mCtl = el("div", "ssd-dp-setctl");
    var mInfo = el("span", "ssd-dp-mirrorinfo", tc("读取中…", "Loading…"));
    mCtl.appendChild(mInfo);
    // 图标用「双向循环箭头」（不是页头那颗单向刷新）：这颗按钮是整份重来，
    // 和「只补新增」的主刷新不是一件事，图案得能分开。
    // 确认态与场景详情弹窗的「忽略」同一套（用户 2026-12-12 要求「同款」）：
    // 第一次点击整颗转红、文字变「确认重建？」，4 秒无操作自动复位，第二次点击
    // 才真的重取 —— 不再弹模态框，页面不跳、判断成本只有一次点击。
    var mBtn = SSD.banButton({
      icon: I.rebuild,
      cls: "ssd-dp-setbtn",
      label: tc("重建本源镜像", "Rebuild mirror"),
      armLabel: tc("确认重建？", "Confirm?"),
      title: tc("清掉本浏览器的镜像，再让服务端回源站整份重取（网络慢时可能要几十秒）",
               "Drop this browser's mirror and have the server refetch everything from the source (can take a while)"),
      aria: tc("重建本源镜像", "Rebuild mirror"),
      onConfirm: function () {
        mBtn.disabled = true;
        var labBusy = mBtn.querySelector("span:last-child");
        var old = labBusy ? labBusy.textContent : "";
        if (labBusy) labBusy.textContent = tc("重建中…", "Rebuilding…");
        return SSD.dp.syncRebuild().then(function () {
          SSD.toast(tc("镜像已重建", "Mirror rebuilt"));
          resetDataState();
          ensureData(viewDataKeysWithHeader(_dp.view));
          render();
        }).catch(function (e) {
          // 失败文案：连不上服务端和「源站取数失败」要分开说，别把 fetch 的
          // 原始英文（Failed to fetch）直接抛给用户（2026-12-12）
          var m = String((e && e.message) || e || "");
          var txt = isNetErr(m)
            ? tc("连不上 Stash 服务端（网络中断或被拦截）", "Cannot reach the Stash server")
            : m;
          SSD.toast(tc("重建失败：" + txt, "Rebuild failed: " + txt),
            { duration: 8000 });
        }).then(function () {
          mBtn.disabled = false;
          if (labBusy) labBusy.textContent = old;
        });
      }
    });
    mCtl.appendChild(mBtn);
    mRow.appendChild(mCtl);
    secG.appendChild(mRow);
    // 副标题（用户 2026-12-12 纠正口径）：清浏览器 / 换设备 ≠ 重建 —— 前者是把服务端
    // 那份整份读回本地（不发源站查询），后者（让服务端回源站重取）由弹窗说明，不在这里铺陈。
    secG.appendChild(el("div", "ssd-dp-sethint", tc(
      "平时只补变化的块。清过浏览器数据或换了设备，是把服务端那份整份读回本地（不查源站）。",
      "Only changed blocks are fetched normally. Clearing site data or switching devices pulls the server copy in full (no source queries).")));
    // 数字后填（stats 要读 IDB，异步）：块数 / 行数 / 占用 / 上次同步
    (function fillMirrorInfo() {
      if (!SSD.dp.syncInfo) { mInfo.textContent = ""; return; }
      SSD.dp.syncInfo().then(function (st) {
        if (!st || !st.hosts) return;
        var host = "";
        try { host = new URL(String(dpPrefs().source || "")).host; } catch (_) {}
        // 演员维度与工作室维度各存一份，卡片按本源合计（2026-12-12）
        var a = st.hosts[host], b2 = st.hosts[host + "#studios"];
        var h = null;
        if (a || b2) {
          h = { chunks: (a ? a.chunks : 0) + (b2 ? b2.chunks : 0),
                rows: (a ? a.rows : 0) + (b2 ? b2.rows : 0),
                bytes: (a ? a.bytes : 0) + (b2 ? b2.bytes : 0) };
        }
        if (!h) { mInfo.textContent = tc("尚未建立（下次打开最新页会自动建）", "Not built yet (opens with the Latest tab)"); return; }
        var mb = Math.round((h.bytes || 0) / 1048576 * 10) / 10;
        mInfo.textContent = tc(h.chunks + " 块 · " + h.rows + " 条 · " + mb + " MB",
                               h.chunks + " chunks · " + h.rows + " rows · " + mb + " MB");
      }).catch(function () {});
    })();

    // 回看窗口（发现页口径；用户 2026-10-26：总览短窗、演员 tab 长窗）
    // 2026-12-12：这是「重取」级动作（窗口变大要整份回源站取更早的历史），
    // 行内数字框一改就生效太容易误触 —— 改成只读值按钮 + 弹窗确认，没确认什么都不写。
    var rowW = el("div", "ssd-dp-setrow");
    rowW.appendChild(el("span", "ssd-dp-setname", tc("回看窗口（天）", "Lookback window (days)")));
    var btnW = el("button", "ssd-dp-setsel num ssd-dp-setvalbtn");
    btnW.type = "button";
    btnW.setAttribute("aria-haspopup", "dialog");
    var lbW = dpRecentDays();
    // 右箭头换成日历图标（2026-12-12）：值按钮读起来是「天数 + 日期范围」，
    // 箭头只是「能点开」的旧暗示，日历直接说明点开调的是时间窗口。
    btnW.innerHTML = "<span>" +
      (lbW > 0 ? tc(lbW + " 天", lbW + "d") : tc("不限", "Unlimited")) +
      '</span><span class="ssd-dp-setvalico">' + I.calendar + "</span>";
    btnW.addEventListener("click", function () { openLookbackModal(); });
    rowW.appendChild(btnW);
    secG.appendChild(rowW);
    secG.appendChild(el("div", "ssd-dp-sethint", tc(
      "0 = 不限。只影响发现页；演员详情「发现」标签的窗口在设置的 Recent Window 调整。",
      "0 = unlimited. Discover page only; the performer-page Discover tab uses Recent Window in settings.")));
    // TPDB 走批量查询，整体最多 TPDB_MAX_PAGES_BATCH 页（用户 2026-10-26）
    // 每页条数跟着学到的 per_page 走：源站 2026-12 起是 25，不能还按 100 算（2026-12-09）
    if (dpRecentDays() === 0 && sourceIsTPDB()) {
      var tpdbPages = SSD.TPDB_MAX_PAGES_BATCH || 6;
      var tpdbPerPage = (SSD.tpdbPerPage && SSD.tpdbPerPage()) || 25;
      secG.appendChild(el("div", "ssd-dp-sethint", tc(
        "当前源一次性批量取片：最多回溯 " + tpdbPages * tpdbPerPage + " 部（" + tpdbPages + " 页 × " + tpdbPerPage + " 条），并非全部历史。",
        "This source fetches in one batch: at most " + tpdbPages * tpdbPerPage + " scenes (" + tpdbPages + " pages × " + tpdbPerPage + "), not full history.")));
    }

    // 通知开关（独立 key SSD:dp:notify，主 JS 轮询与导航角标读取；§6.4）
    // 右侧滑块（用户 2026-10-26：勾选框不好看）
    var notifyLabel = tc("关注的演员新发布提醒（导航角标）", "New-release alerts for followed performers (nav badge)");
    var rowN = el("div", "ssd-dp-setrow");
    rowN.appendChild(el("span", "ssd-dp-setname", notifyLabel));
    var notifyOn = true;
    try { notifyOn = localStorage.getItem("SSD:dp:notify") !== "0"; } catch (_) {}
    var swN = switchToggle(notifyOn, function (on) {
      try { localStorage.setItem("SSD:dp:notify", on ? "1" : "0"); } catch (_) {}
      try { if (SSD.dpSharedPrefs) SSD.dpSharedPrefs.patch({ notify: !!on }); } catch (_) {}
      try { window.dispatchEvent(new CustomEvent("ssd:notify-changed")); } catch (_) {}
    }, notifyLabel);
    rowN.appendChild(swN);
    secG.appendChild(rowN);

    // 预告是否参与统计（用户 2026-12-03 语义定稿，默认关闭；2026-12-08 补定
    // 「开启 = 把预告当已发布处理」）：关闭时预告不计未读、不进角标、不标红框、
    // 不计各类计数，关注页把它排到组内末尾；开启后参与未读与排序、点开即记为已读。
    // 无论开关如何，列表与详情都照常显示预告。与上面的强提醒总闸是两个独立维度。
    var prevLabel = tc("预告（未上映）也计入统计", "Count preview (upcoming) in stats");
    var rowP = el("div", "ssd-dp-setrow");
    rowP.appendChild(el("span", "ssd-dp-setname", prevLabel));
    rowP.appendChild(switchToggle(notifyPreviewScenes(), function (on) {
      dpSetPrefs({ notifyPreviewScenes: !!on });
      _dp.page = 1;
      // 排序口径跟着开关变：不重排的话，卡片数字已切换、顺序还是旧口径。
      var latestD = _dp.d && _dp.d.latest;
      if (latestD && latestD.actorsWithNew) sortActorGroupsByStats(latestD.actorsWithNew);
      emitUnread();
      if (SSD.pollFollowed) SSD.pollFollowed(true); // 角标立即按新口径重算
      render();
    }, prevLabel));
    secG.appendChild(rowP);
    secG.appendChild(el("div", "ssd-dp-sethint", tc(
      "关闭：预告不计未读与各类计数，列表照常显示（关注页排末尾）。开启：预告当已发布处理，点开即记为已读。",
      "Off: upcoming scenes are excluded from unread marks and all counts; lists still show them (follow groups list them last). On: they are treated as released — opening one marks it read.")));

    // 从收藏导入（§6.2；P5 工厂复用）
    // 这行只有按钮、没有左侧标题，is-end 让它贴右，与其他行的下拉/开关对齐
    // （用户 2026-11-07）
    var rowI = el("div", "ssd-dp-setrow is-end");
    rowI.appendChild(makeImportButton());
    secG.appendChild(rowI);
    wrap.appendChild(secG);

    // ── 筛选（K1 / K4）──────────────────────────────────────────────────────
    // 两个开关都放这里（用户 2026-11-26）。标签按钮开关只管「显示不显示」——
    // 关掉时连同已选规则一起清掉，否则列表还被筛着却找不到取消的地方
    wrap.appendChild(el("h3", "ssd-dp-set-h", tc("筛选", "Filters")));
    var secF = el("div", "ssd-dp-set-box");
    var tagBtnLabel = tc("演员 / 工作室「发现」标签显示「标签」筛选按钮",
      "Show the tag-filter button on the performer/studio Discover tab");
    var rowTB = el("div", "ssd-dp-setrow");
    rowTB.appendChild(el("span", "ssd-dp-setname", tagBtnLabel));
    rowTB.appendChild(switchToggle(prefs.tagButton !== false, function (on) {
      if (!dpSetPrefs({ tagButton: !!on })) {
        settingsWarn(wrap, tc("保存失败：本地存储已满，请先在设置里「重置」清出空间。",
          "Could not save: local storage is full — reset the settings to free space first."));
        return;
      }
      syncTagButtonMount();
      _dp.page = 1;
      render();
      // 演员 tab 是另一套常驻 DOM：通知它重画工具栏（关掉后按钮立即消失）
      try { window.dispatchEvent(new CustomEvent("ssd:tagpref-changed")); } catch (_) {}
    }, tagBtnLabel));
    secF.appendChild(rowTB);
    secF.appendChild(el("div", "ssd-dp-sethint", tc(
      "只筛本地已经拉到的场景，不额外请求源站。关掉后按钮与已选标签一起收起。",
      "Filters already-fetched scenes only — no extra source requests. Turning it off also clears the active tag rules.")));

    // K4：带标签问源站（默认关）。开着时演员/工作室「发现」tab 会把「必须有」
    // 的标签交给 stash-box 去筛，列表语义从「窗口内全部」变成「源上带这些标签的全部」
    var askLabel = tc("「发现」标签把「必须有」的标签交给源站筛选",
      "Ask the stash-box for the must-have tags on the Discover tab");
    var rowAK = el("div", "ssd-dp-setrow");
    rowAK.appendChild(el("span", "ssd-dp-setname", askLabel));
    rowAK.appendChild(switchToggle(prefs.askTags === true, function (on) {
      if (!dpSetPrefs({ askTags: !!on })) {
        settingsWarn(wrap, tc("保存失败：本地存储已满，请先在设置里「重置」清出空间。",
          "Could not save: local storage is full — reset the settings to free space first."));
        return;
      }
      _dp.page = 1;
      // 演员 tab 那一侧要带新规则重查源站，通知它（重画工具栏不够）
      try { window.dispatchEvent(new CustomEvent("ssd:asktags-changed")); } catch (_) {}
      render();
    }, askLabel));
    secF.appendChild(rowAK);
    secF.appendChild(el("div", "ssd-dp-sethint", tc(
      "开着时：还没拉全窗口的一页页结果会带标签重问源站（「必须有」→ 源端筛，「排除」→ 本地筛）；" +
      "源上没有这个标签就跳过它并写清原因。ThePornDB 不认这套，仍旧本地筛。",
      "When on, a tab that hasn't loaded the whole range asks the stash-box again with the tags " +
      "(must-have → source-side, excluded → filtered here). A source without the tag is skipped and said so. " +
      "ThePornDB keeps filtering locally.")));
    wrap.appendChild(secF);

    // ── Whisparr（用户 2026-11-09）──────────────────────────────────────────
    // 只对 stashdb.org 源的场景生效。Whisparr 加片必须带 qualityProfileId ——
    // 它的「清晰度」是档案的一部分，插件没法单独指定 720p/1080p，所以这一项的
    // 实质是「挑哪个档案」。没配置 Whisparr 时整组不显示，判据与场景弹窗里那颗
    // 发送按钮一致（都看 URL/Key 有没有填）。
    var wspHost = el("div", "ssd-dp-set-wrap");
    wrap.appendChild(wspHost);
    fillWhisparrSettings(wspHost);

    // ── 场景卡角标（用户 2026-10-28）─────────────────────────────────────
    // 三项都只切 CSS 属性，改完立即生效，不必重建卡片（重建会打断弹层与滚动位置）
    wrap.appendChild(el("h3", "ssd-dp-set-h", tc("场景卡角标", "Scene card badges")));
    var secB = el("div", "ssd-dp-set-box");

    // 自定义角标（预告 / 距今天数 / 库内演员）贴哪一侧。
    // 排在最前（用户 2026-11-07）：与下一行「显示工作室角标」挨着，两者都有
    // 「左上」档且互斥，放一起才看得出是一组、选一个另一个会让位。
    var posLabel = tc("默认角标位置", "Default badge position");
    var rowB3 = el("div", "ssd-dp-setrow");
    rowB3.appendChild(el("span", "ssd-dp-setname", posLabel));
    var selPos = document.createElement("select");
    selPos.className = "ssd-dp-setsel";
    [["tl", tc("左上", "Top left")], ["bl", tc("左下", "Bottom left")]]
      .forEach(function (o) {
        var op = document.createElement("option");
        op.value = o[0];
        op.textContent = o[1];
        selPos.appendChild(op);
      });
    selPos.value = dpBadgePos();
    selPos.addEventListener("change", function () {
      dpSetPrefs({ badgePos: selPos.value });
      // 自定义角标要占的角若有工作室角标 → 工作室让到右上（它的默认位，
      // 永远不会被另两组占用），见下方 setStudio 的对称规则
      if (selPos.value === dpStudioBadge()) dpSetPrefs({ studioBadge: "tr" });
      syncBadgeSelects();
      applyBadgePrefs();
    });
    rowB3.appendChild(selPos);
    secB.appendChild(rowB3);

    // 工作室名（原生 .studio-overlay）：隐藏 / 右上（默认）/ 左上 / 左下
    // 左半边两条（左上、左下）与「默认角标位置」互斥 —— 同一个角只放一组，选了
    // 这边另一组自动让到另一边（见下方 setStudio 的联动）
    var rowB1 = el("div", "ssd-dp-setrow");
    rowB1.appendChild(el("span", "ssd-dp-setname", tc("显示工作室角标", "Show studio badge")));
    var selStudio = document.createElement("select");
    selStudio.className = "ssd-dp-setsel";
    [["none", tc("隐藏", "Hidden")], ["tr", tc("右上", "Top right")], ["tl", tc("左上", "Top left")],
     ["bl", tc("左下", "Bottom left")]]
      .forEach(function (o) {
        var op = document.createElement("option");
        op.value = o[0];
        op.textContent = o[1];
        selStudio.appendChild(op);
      });
    selStudio.value = dpStudioBadge();
    var setStudio = function (v) {
      dpSetPrefs({ studioBadge: v });
      // 工作室占住左侧某角 → 自定义角标让到另一角（左上 ⇄ 左下）
      if (v === "tl") dpSetPrefs({ badgePos: "bl" });
      if (v === "bl") dpSetPrefs({ badgePos: "tl" });
      syncBadgeSelects();
      applyBadgePrefs();
    };
    selStudio.addEventListener("change", function () { setStudio(selStudio.value); });
    rowB1.appendChild(selStudio);
    secB.appendChild(rowB1);

    // 右下角时长（原生 .scene-specs-overlay）：文字 = 现在的白字 + 阴影
    var durLabel = tc("显示时长角标", "Show duration badge");
    var rowB2 = el("div", "ssd-dp-setrow");
    rowB2.appendChild(el("span", "ssd-dp-setname", durLabel));
    var selDur = document.createElement("select");
    selDur.className = "ssd-dp-setsel";
    [["none", tc("隐藏", "Hidden")], ["text", tc("文字", "Text")], ["badge", tc("徽章", "Pill")]]
      .forEach(function (o) {
        var op = document.createElement("option");
        op.value = o[0];
        op.textContent = o[1];
        selDur.appendChild(op);
      });
    selDur.value = dpDurBadge();
    selDur.addEventListener("change", function () {
      dpSetPrefs({ durBadge: selDur.value });
      applyBadgePrefs();
    });
    rowB2.appendChild(selDur);
    secB.appendChild(rowB2);

    // 联动会改到另一个下拉的值，这里把两个 select 拉回实际偏好（静默，不提示）
    function syncBadgeSelects() {
      selStudio.value = dpStudioBadge();
      selPos.value = dpBadgePos();
      // 自定义下拉的按钮文字要跟着走：直接改 value 不会触发 change
      [selStudio, selPos].forEach(function (s) { if (s._nselSync) s._nselSync(); });
    }

    // 段末范围说明：这条讲的是上面三项的生效范围，不是「显示时长角标」的注释
    // → 加 sep 补一条淡分隔线并压低行高（用户 2026-11-07）
    secB.appendChild(el("div", "ssd-dp-sethint sep", tc(
      "只影响发现页和演员弹层的场景卡，演员详情「发现」标签不变。",
      "Scene cards on the Discover page and in performer dialogs only; the performer-page Discover tab is unchanged.")));
    wrap.appendChild(secB);

    // ── 总览与列表上限（五口径）— 2026-12-03 拆分 ──────────────────────────
    // 作用范围：
    //   总览三项 —— 总览页的「最新发布 / 即将发布 / 工作室新发布」与共演网格；
    //   最新列表 —— 最新钻取（已发布 + 预告两个子 tab），分页前按演员软上限；
    //   工作室列表 —— 工作室合并列表，按工作室硬上限。
    // 点开某位演员 / 某个工作室的过滤页仍显示全部；热门榜、发现演员不受限。
    // 命名带「总览页 / 最新列表 / 工作室列表」，避免再把两个不同口径混成一个。
    wrap.appendChild(el("h3", "ssd-dp-set-h", tc("总览与列表上限", "Overview and list limits")));
    var secC = el("div", "ssd-dp-set-box");
    [
      ["overviewCapPerActor", tc("总览页单个演员场景数", "Overview scenes per performer"), overviewCapPerActor()],
      ["overviewCoStarPerSource", tc("总览页共同出演重合数", "Overview co-stars per performer"), overviewCoStarPerSource()],
      ["overviewCapPerStudio", tc("总览页单个工作室场景数", "Overview scenes per studio"), overviewCapPerStudio()],
      ["latestCapPerActor", tc("最新列表单个演员场景数", "Latest scenes per performer"), latestCapPerActor()],
      ["studioListCapPerStudio", tc("工作室列表工作室场景数", "Studio-list scenes per studio"), studioListCapPerStudio()],
    ].forEach(function (def) {
      var row = el("div", "ssd-dp-setrow");
      row.appendChild(el("span", "ssd-dp-setname", def[1]));
      var sel = document.createElement("select");
      sel.className = "ssd-dp-setsel";
      for (var i = 1; i <= 10; i++) {
        var op = document.createElement("option");
        op.value = String(i);
        op.textContent = String(i);
        sel.appendChild(op);
      }
      sel.value = String(def[2]);
      sel.addEventListener("change", function () {
        var patch = {};
        patch[def[0]] = parseInt(sel.value, 10);
        dpSetPrefs(patch);
        // 上限在管线计算期生效 → 清结果、用现有场景缓存重算
        _dp.d.latest = null; _dp.d.studios = null;
        _dp.err.latest = null; _dp.err.studios = null;
        ensureData(["latest", "studios"]);
        render();
      });
      row.appendChild(sel);
      secC.appendChild(row);
    });
    wrap.appendChild(secC);

    // ── 总览模块（开关 / 行数 1-3 / 上移下移）──
    wrap.appendChild(el("h3", "ssd-dp-set-h", tc("总览模块", "Overview modules")));
    var secM = el("div", "ssd-dp-set-box");
    var order = moduleOrder();
    var curRows = overviewRows();
    // 并排开关（用户 2026-10-26）：默认开启，仅影响总览里热门+即将发布相邻时
    // 右侧滑块（用户 2026-10-26：勾选框不好看）
    var mergeLabel = tc("热门与即将发布并排一行", "Trending and Upcoming side by side");
    var rowJ = el("div", "ssd-dp-setrow");
    rowJ.appendChild(el("span", "ssd-dp-setname", mergeLabel));
    var swJ = switchToggle(mergeTrendPreview(), function (on) {
      var patch = { mergeTrendPreview: on };
      if (on) {
        // 合并后共享排序与行数：两者相邻，行数对齐到热门（用户 2026-10-26）
        patch.order = pairAdjacentOrder("trending", "preview");
        var rw = dpPrefs().rows || {};
        rw.trending = curRows.trending;
        rw.preview = curRows.trending;
        patch.rows = rw;
      }
      dpSetPrefs(patch);
      render();
    }, mergeLabel);
    rowJ.appendChild(swJ);
    secM.appendChild(rowJ);
    var merged = mergeTrendPreview();
    MODULE_DEFS.forEach(function (m) {
      // 合并开启时「即将发布」并入「热门」一行，共享开关/行数/排序
      if (merged && m.id === "preview") return;
      var isPair = merged && m.id === "trending";
      var row = el("div", "ssd-dp-setrow");
      var lab = el("label", "ssd-dp-settoggle");
      // data-mod 让图标取到总览页该模块的颜色（--ssd-mod-c 由模块名定义）
      lab.dataset.mod = m.id;
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isPair
        ? (moduleShown("trending") && moduleShown("preview"))
        : moduleShown(m.id);
      cb.addEventListener("change", function () {
        var mods = dpPrefs().modules || {};
        if (isPair) {
          mods.trending = cb.checked;
          mods.preview = cb.checked;
        } else {
          mods[m.id] = cb.checked;
        }
        dpSetPrefs({ modules: mods });
        render();
      });
      lab.appendChild(cb);
      // 图标跟着勾选态变色：勾上 = 强调色，勾掉 = 次要文字色（只做视觉，不带交互）
      lab.appendChild(el("span", "ssd-dp-modico", MODULE_ICONS[m.id] || ""));
      lab.appendChild(el("span", null, isPair
        ? (trendingOnTPDB()
          ? tc(trendingTitle() + "与即将发布", "New on site & Upcoming")
          : tc("热门与即将发布", "Trending & Upcoming"))
        : (m.id === "trending" ? trendingTitle() : tc(m.zh, m.en))));
      row.appendChild(lab);

      var ctl = el("div", "ssd-dp-setctl");
      ctl.appendChild(el("span", "ssd-dp-tool-label", tc("行数", "Rows")));
      var rs = document.createElement("select");
      rs.className = "ssd-dp-setsel";
      [1, 2, 3].forEach(function (n) {
        var op = document.createElement("option");
        op.value = String(n);
        op.textContent = String(n);
        rs.appendChild(op);
      });
      rs.value = String(isPair ? curRows.trending : (curRows[m.id] || 1));
      rs.addEventListener("change", function () {
        var rw = dpPrefs().rows || {};
        var n = parseInt(rs.value, 10);
        if (isPair) {
          rw.trending = n;
          rw.preview = n;
        } else {
          rw[m.id] = n;
        }
        dpSetPrefs({ rows: rw });
        render();
      });
      ctl.appendChild(rs);

      var up = el("button", "ssd-dp-btn ghost sm", "↑");
      var dn = el("button", "ssd-dp-btn ghost sm", "↓");
      up.type = "button"; dn.type = "button";
      up.title = tc("上移", "Move up"); dn.title = tc("下移", "Move down");
      if (isPair) {
        var lo = Math.min(order.indexOf("trending"), order.indexOf("preview"));
        var hi = Math.max(order.indexOf("trending"), order.indexOf("preview"));
        up.disabled = lo <= 0;
        dn.disabled = hi < 0 || hi >= order.length - 1;
        up.addEventListener("click", function () { moveModulePair("trending", "preview", -1); });
        dn.addEventListener("click", function () { moveModulePair("trending", "preview", 1); });
      } else {
        var idx = order.indexOf(m.id);
        up.disabled = idx <= 0;
        dn.disabled = idx < 0 || idx >= order.length - 1;
        up.addEventListener("click", function () { moveModule(m.id, -1); });
        dn.addEventListener("click", function () { moveModule(m.id, 1); });
      }
      ctl.appendChild(up);
      ctl.appendChild(dn);
      row.appendChild(ctl);
      secM.appendChild(row);
    });
    wrap.appendChild(secM);

    // 恢复默认布局（用户 2026-12-04）：只回滚这三个模块，其他选择保留 ——
    //   场景卡角标 / 总览与列表上限 / 总览模块（顺序、开关、行数、并排）
    // 排序、每页条数、数据源、筛选、通知等都不动；旧版 capPerActor/capPerStudio
    // 也一并删掉，否则新键删了仍会从这个兜底键读出旧值。
    var reset = el("button", "ssd-dp-btn ghost sm", tc("恢复默认布局", "Reset to defaults"));
    reset.type = "button";
    reset.addEventListener("click", function () {
      var p = dpPrefs();
      [
        "studioBadge", "durBadge", "badgePos",
        "overviewCapPerActor", "overviewCoStarPerSource", "overviewCapPerStudio",
        "latestCapPerActor", "studioListCapPerStudio",
        "capPerActor", "capPerStudio",
        "order", "modules", "rows", "mergeTrendPreview"
      ].forEach(function (k) { delete p[k]; });
      try { localStorage.setItem(LS_PREFIX + "prefs", JSON.stringify(p)); } catch (_) {}
      resetDataState();
      applyBadgePrefs();
      ensureData(viewDataKeysWithHeader(_dp.view));
      render();
    });

    // 初始化插件（2026-12-03）：清全部插件数据，stashDiscover.yml 只读不碰。
    // 危险说明只放确认弹窗，设置页不留常驻文案；两个按钮同排，初始化在左。
    var initBtn = el("button", "ssd-dp-btn ghost sm danger",
      tc("初始化插件", "Reset plugin"));
    initBtn.type = "button";
    initBtn.addEventListener("click", confirmPluginInit);
    var setFoot = el("div", "ssd-dp-setfoot");
    setFoot.appendChild(initBtn);
    setFoot.appendChild(reset);
    wrap.appendChild(setFoot);

    // 无障碍：设置页下拉统一补 aria-label —— 屏幕阅读器只念 value（「2」「左上」），
    // 听不出是哪个设置。名称取同行标题（设置项 .ssd-dp-setname / 模块行 .ssd-dp-settoggle
    // 的文字），同一行有多列控件时再拼该列的 .ssd-dp-tool-label（如「行数」）。
    // 一次性遍历覆盖全部下拉，新增设置项不必再单独加（用户 2026-11-07）。
    Array.prototype.forEach.call(wrap.querySelectorAll("select"), function (sel) {
      if (sel.getAttribute("aria-label")) return;
      var row = sel.closest(".ssd-dp-setrow");
      if (!row) return;
      var nameEl = row.querySelector(".ssd-dp-setname") || row.querySelector(".ssd-dp-settoggle span");
      var ctl = sel.closest(".ssd-dp-setctl");
      var ctlLabel = ctl && ctl.querySelector(".ssd-dp-tool-label");
      var nm = [
        nameEl ? nameEl.textContent.replace(/\s+/g, " ").trim() : "",
        ctlLabel ? ctlLabel.textContent.replace(/\s+/g, " ").trim() : "",
      ].filter(Boolean).join(" ");
      if (nm) sel.setAttribute("aria-label", nm);
    });
    // 下拉增强放在 aria 之后：enhance 会把 aria-label 复制到按钮上
    enhanceSettingSelects(wrap);

    c.appendChild(wrap);
  }

  // ═══ P1: 页面组件（导航 patch 与路由注册由主 JS 顶层同步完成）═════════════
  var React = window.PluginApi.React;

  var VIEWS = [
    { id: "overview", icon: I.overview, zh: "总览", en: "Overview" },
    { id: "follow", icon: I.follow, zh: "关注", en: "Following" },
    { id: "latest", icon: I.latest, zh: "最新", en: "Latest" },
    { id: "trending", icon: I.trending, zh: "热门", en: "Trending" },
    // preview 不再是独立页 tab：并入「最新」视图的预告子 tab（用户 2026-10-25）
    { id: "performers", icon: I.performers, zh: "发现演员", en: "Performers" },
    { id: "studios", icon: I.studios, zh: "工作室", en: "Studios" },
  ];

  // 无入口 tab 的视图（§7：已忽略管理只能从设置卡片 / 灰条进来，不做导航 tab）
  var EXTRA_VIEWS = { settings: 1, ignored: 1 };

  // ── 角标状态（§10：P5 轮询发 "ssd:unread-changed" 事件驱动）──
  var _unread = 0;
  var _unreadDataRef = null; // 触发过一次未读重算的数据引用（防重复刷事件）

  // ── 页面组件（React 壳 + ref 挂载 vanilla 渲染，curator 同款模式）────────
  function DiscoverPage() {
    var ref = React.useRef(null);
    React.useEffect(function () {
      var alive = true;
      // 先等共享设置到齐再挂：否则会先按本机旧值查一轮（换源/窗口直接白跑），
      // 挂上去以后再改又要重查。最多等 4s，服务器卡住也不至于白屏。
      var ready = SSD.dpPrefsReady || Promise.resolve();
      ready.then(function () {
        if (alive && ref.current) mountPage(ref.current);
      });
      return function () {
        alive = false;
        if (ref.current) ref.current.innerHTML = "";
      };
    }, []);
    return React.createElement("div", { ref: ref, className: "ssd-dp-page" });
  }

  // 交给主 JS 路由壳渲染 + 通知（壳在等待本组件时显示加载点）
  SSD.discoverMount = DiscoverPage;
  try { window.dispatchEvent(new CustomEvent("ssd:discover-ready")); } catch (_) {}

  // ═══ 页面挂载 + 渲染机（chrome 一次构建；内容区按状态重建）════════════════
  function mountPage(root) {
    root.innerHTML = "";
    var refs = _dp.refs;
    // 贴顶 offset 每次挂载重算：--ssd-stick-top 若在插件脚本早期量到 0，
    // 多选态 sticky 会被 Stash 顶栏整个盖住（用户 2026-10-29 反馈）
    try { if (SSD.syncStickyEnv) SSD.syncStickyEnv(); } catch (_) {}

    // 缓存维护（§3.3）：先扫掉升级遗留的旧版本缓存键，再决定要不要读缓存
    sweepOrphanCaches();

    // URL ?view=xxx 只认首次（导航角标→关注视图）；后续变化交给 init 的巡检
    try {
      var m0 = /[?&]view=([a-z]+)/i.exec(String(window.location.search || ""));
      var v0 = m0 && String(m0[1]).toLowerCase();
      if (v0 && (EXTRA_VIEWS[v0] || VIEWS.some(function (x) { return x.id === v0; }))) _dp.view = v0;
      _locSearchSeen = String(window.location.search || "");
    } catch (_) {}

    // 初始状态：持久化偏好回填（先于工具栏构建，保证 select 初值正确）
    var prefs = dpPrefs();
    if (prefs.sort) _dp.sort = prefs.sort;
    if (prefs.mode === "list" || prefs.mode === "grid") _dp.mode = prefs.mode;
    var cs = toNum(prefs.csize, 1);
    _dp.csize = cs >= 0 && cs <= 2 ? cs : 1;
    refs.page = root;

    // ── 页头行（§3.1.1）：标题 + meta chips + 刷新 + 相对时间 ──
    var head = el("div", "ssd-dp-head");
    var title = el("h2", "ssd-dp-title",
      '<svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true"><path d="M192 32c0-17.7 14.3-32 32-32C383.1 0 512 128.9 512 288c0 17.7-14.3 32-32 32s-32-14.3-32-32C448 164.3 347.7 64 224 64c-17.7 0-32-14.3-32-32zM60.6 220.6L164.7 324.7l28.4-28.4c-.7-2.6-1.1-5.4-1.1-8.3c0-17.7 14.3-32 32-32s32 14.3 32 32s-14.3 32-32 32c-2.9 0-5.6-.4-8.3-1.1l-28.4 28.4L291.4 451.4c14.5 14.5 11.8 38.8-7.3 46.3C260.5 506.9 234.9 512 208 512C93.1 512 0 418.9 0 304c0-26.9 5.1-52.5 14.4-76.1c7.5-19 31.8-21.8 46.3-7.3zM224 96c106 0 192 86 192 192c0 17.7-14.3 32-32 32s-32-14.3-32-32c0-70.7-57.3-128-128-128c-17.7 0-32-14.3-32-32s14.3-32 32-32z"/></svg>' +
      "<span>" + tc("发现", "Discover") + "</span>");
    refs.title = title;
    head.appendChild(title);
    refs.chips = el("span", "ssd-dp-chips");
    head.appendChild(refs.chips);
    // 顺序：状态文字在前、刷新按钮在后。刷新按钮固定贴最右，状态文字靠
    // margin-left:auto 吸在按钮左侧 —— 文字从「刚刚更新」变成「12 分钟前」
    // 只向左生长，按钮不会被推着跑（用户 2026-10-27）
    refs.updated = el("span", "ssd-dp-updated");
    head.appendChild(refs.updated);
    refs.refresh = el("button", "ssd-dp-refresh",
      I.refresh + "<span>" + tc("刷新", "Refresh") + "</span>");
    refs.refresh.type = "button";
    refs.refresh.setAttribute("aria-label", tc("刷新发现页", "Refresh discover page"));
    refs.refresh.addEventListener("click", doRefresh);
    head.appendChild(refs.refresh);
    root.appendChild(head);

    // 窄屏（≤480）：隐藏刷新按钮，「logo + 发现 + 状态文字」整块可点刷新；
    // 右侧空白不绑定点击（既不误触，也保住 ← 的指向意义 — 用户 2026-10-27）
    function narrowRefresh() {
      if (window.innerWidth > 480) return;
      doRefresh();
    }
    title.addEventListener("click", narrowRefresh);
    refs.updated.addEventListener("click", narrowRefresh);
    title.addEventListener("keydown", function (e) {
      if (window.innerWidth > 480) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); doRefresh(); }
    });
    var mqNarrow = window.matchMedia ? window.matchMedia("(max-width: 480px)") : null;
    function syncHeadA11y() {
      if (!mqNarrow || mqNarrow.matches) {
        title.setAttribute("role", "button");
        title.setAttribute("tabindex", "0");
        title.setAttribute("aria-label", tc("刷新发现页", "Refresh discover page"));
      } else {
        title.removeAttribute("role");
        title.removeAttribute("tabindex");
        title.removeAttribute("aria-label");
      }
    }
    syncHeadA11y();
    if (mqNarrow && mqNarrow.addEventListener) mqNarrow.addEventListener("change", syncHeadA11y);

    // ── 滑动开关组（§3.1.2）：7 模块 + 右侧独立设置 ──
    refs.tabs = el("div", "ssd-dp-tabs");
    VIEWS.forEach(function (v) {
      var b = el("button", "ssd-dp-tab" + (_dp.view === v.id ? " on" : ""), v.icon + "<span>" + tc(v.zh, v.en) + "</span>");
      b.type = "button";
      b.dataset.view = v.id;
      b.addEventListener("click", function () { switchView(v.id); });
      refs.tabs.appendChild(b);
    });
    var setBtn = el("button", "ssd-dp-tab set", I.settings + "<span>" + tc("设置", "Settings") + "</span>");
    setBtn.type = "button";
    setBtn.dataset.view = "settings";
    setBtn.addEventListener("click", function () { switchView("settings"); });
    refs.tabs.appendChild(setBtn);
    root.appendChild(refs.tabs);

    // ── 筛选行（§3.1.3 贯穿所有视图；搜索框限宽 + 居中 — 用户 2026-10-23 确认）──
    // 布局见 stashDiscover.css：单行优先（nowrap，搜索框先缩），真放不下时由
    // syncToolbar 打 .is-collapsed，收成「搜索框 + 更多按钮」（用户 2026-10-28）
    var bar = el("div", "ssd-dp-toolbar");
    refs.bar = bar;
    refs.search = document.createElement("input");
    refs.search.type = "search";
    refs.search.className = "grow";
    refs.search.placeholder = tc("搜索场景 / 演员 / 工作室…", "Search scenes / performers / studios…");
    refs.search.value = _dp.search;
    var debounceT = 0;
    refs.search.addEventListener("input", function () {
      clearTimeout(debounceT);
      debounceT = setTimeout(function () {
        _dp.search = refs.search.value;
        _dp.page = 1;
        render();
      }, 250);
    });
    // 框 + 清空按钮同一层（按钮绝对定位在框内右侧）：flex 宽度规则挂在
    // .ssd-dp-searchwrap 上，input 自己撑满这一层
    var searchWrap = el("span", "ssd-dp-searchwrap");
    searchWrap.appendChild(refs.search);
    refs.searchWrap = searchWrap;
    attachClearX(refs.search, searchWrap, function () {
      // 防抖还挂着的话，点完清空 250ms 后旧值会被写回去，这里先掐掉
      clearTimeout(debounceT);
      _dp.search = "";
      _dp.page = 1;
      render();
      refs.search.focus();
    });
    bar.appendChild(searchWrap);

    // 标签筛选（K1）：排在控件组最前，紧挨搜索框（两者都决定「看哪些片」）。
    // 工具栏常驻不重建：计数由 render() 末尾的 ssdRefresh 刷、可见性由
    // syncTagFilter 按当前视图刷。开关在「发现页 › 设置」，默认开
    if (dpPrefs().tagButton !== false) {
      refs.tagf = mountTagFilter();
      if (refs.tagf) bar.appendChild(refs.tagf);
    }

    // ── 多选工具栏（§13.3）：同一个 .ssd-dp-toolbar 原地变身 ──
    // 不新增固定条：进入多选后搜索框 / 排序 / 数据源 / 每页 / 卡片大小全部收掉
    // （它们都会换掉当前页的数据集合或顺序），只剩这组按钮 + 视图切换。
    var selbar = el("div", "ssd-dp-selbar");
    refs.selbar = selbar;
    var selExit = el("button", "ssd-dp-selicon", I.close);
    selExit.type = "button";
    selExit.title = tc("退出多选（Esc）", "Exit selection (Esc)");
    selExit.setAttribute("aria-label", selExit.title);
    selExit.addEventListener("click", function () { exitSel(); });
    selbar.appendChild(selExit);
    refs.selCount = el("span", "ssd-dp-selcount");
    selbar.appendChild(refs.selCount);
    refs.selAll = el("button", "ssd-dp-selicon", I.select);
    refs.selAll.type = "button";
    refs.selAll.title = tc("全选本页", "Select this page");
    refs.selAll.setAttribute("aria-label", refs.selAll.title);
    refs.selAll.addEventListener("click", function () { selAllPage(); });
    selbar.appendChild(refs.selAll);
    // 关注（用户 2026-10-29）：只对选中的演员生效，全是场景时置灰
    refs.selFollow = el("button", "ssd-dp-selact", tc("关注", "Follow"));
    refs.selFollow.type = "button";
    refs.selFollow.title = tc("关注选中的演员", "Follow the selected performers");
    refs.selFollow.addEventListener("click", function () { batchFollowSelected(); });
    selbar.appendChild(refs.selFollow);
    // 已读（用户 2026-12-04）：场景页替换「关注」；关注/最新/工作室/详情共用
    refs.selRead = el("button", "ssd-dp-selact", tc("已读", "Read"));
    refs.selRead.type = "button";
    refs.selRead.title = tc("标记选中的场景为已读", "Mark the selected scenes as read");
    refs.selRead.addEventListener("click", function () { batchReadSelected(); });
    selbar.appendChild(refs.selRead);
    refs.selIgnore = el("button", "ssd-dp-selact", tc("忽略", "Ignore"));
    refs.selIgnore.type = "button";
    refs.selIgnore.addEventListener("click", function () { batchIgnoreSelected(); });
    selbar.appendChild(refs.selIgnore);
    refs.selImport = el("button", "ssd-dp-selact primary", tc("入库", "Add"));
    refs.selImport.type = "button";
    refs.selImport.addEventListener("click", function () { batchImportSelected(); });
    selbar.appendChild(refs.selImport);
    bar.appendChild(selbar);

    var tools = el("div", "ssd-dp-tools");
    refs.tools = tools;
    // 删掉三个下拉前的文字标签（§13.4）：768 竖屏下「标签 470px + 搜索框 180px」
    // 再加多选按钮就会掉进收起态，删文字后余量 125px+。配套不能省：下拉的
    // 当前值本身就是标签（「发布日期 ↓」= 排序，「StashDB」= 数据源），但要补
    // aria-label/title 给读屏与 hover —— 否则删了就是信息空洞。
    refs.sort = document.createElement("select");
    refs.sort.title = tc("排序方式", "Sort by");
    refs.sort.setAttribute("aria-label", tc("排序方式", "Sort by"));
    [["date-desc", tc("发布日期 ↓", "Date ↓")], ["date-asc", tc("发布日期 ↑", "Date ↑")],
     ["title", tc("标题 A-Z", "Title A-Z")],
     // 演员数：↑ 少→多（找单人场景），↓ 多→少
     ["perf-asc", tc("演员数 ↑", "Performers ↑")], ["perf-desc", tc("演员数 ↓", "Performers ↓")],
     ["hot", tc("原榜顺序", "List order")],
     // 「未读场景」放最后：它是特殊排序，不打断日期 / 标题 / 演员数这组常规选项
     ["unread", tc("未读场景", "Unread")]].forEach(function (o) {
      var op = document.createElement("option");
      op.value = o[0];
      op.textContent = o[1];
      if (o[0] === "unread") refs.sortUnread = op;
      refs.sort.appendChild(op);
    });
    refs.sort.value = effectiveSort();
    refs.sort.addEventListener("change", function () {
      var v = refs.sort.value;
      // 预告 / 榜单的排序只活在本次会话：不写偏好，重开页面回到各自的默认
      // （预告回到发布日期升序，榜单回到原榜顺序）
      if (previewActive()) _dp.previewSort = v;
      else if (popSortActive()) _dp.popSort = v;
      else { _dp.sort = v; dpSetPrefs({ sort: v }); }
      _dp.page = 1;
      render();
    });
    tools.appendChild(refs.sort);

    refs.perPage = document.createElement("select");
    refs.perPage.title = tc("每页数量", "Per page");
    refs.perPage.setAttribute("aria-label", tc("每页数量", "Per page"));
    [24, 48, 96].forEach(function (n) {
      var op = document.createElement("option");
      op.value = String(n);
      // 带单位：这个 select 实测只有 31px 宽，孤零零一个「24」看不出是什么
      op.textContent = n + tc(" / 页", " / page");
      refs.perPage.appendChild(op);
    });
    refs.perPage.value = String(toNum(dpPrefs().perPage, 24));
    refs.perPage.addEventListener("change", function () {
      dpSetPrefs({ perPage: parseInt(refs.perPage.value, 10) });
      _dp.page = 1;
      render();
    });
    tools.appendChild(refs.perPage);

    // 多选入口（§13.4 删掉文字标签后余 145px，这个 34px 图标按钮放得下）。
    // 位置用户 2026-10-30 定：紧跟「24 / 页」右侧 —— 两者都是「这一屏怎么展示」，
    // 而右边那颗视图切换是同一语义的延续。原先排在排序下拉之前，离得远且和
    // 排序/分页两种语义混在一起。进多选后它自己也被隐藏 —— 退出走工具栏里的 ×
    // 多选入口兼开关（用户 2026-11-29）：窄屏多选态下点开「更多」还能再点它
    // 退出 —— 桌面多选态这颗按钮不显示，退出走多选栏里的 ×
    refs.selBtn = el("button", "ssd-dp-selbtn", I.selToggle);
    refs.selBtn.type = "button";
    refs.selBtn.title = tc("多选", "Select");
    refs.selBtn.setAttribute("aria-label", tc("多选", "Select"));
    refs.selBtn.setAttribute("aria-pressed", "false");
    refs.selBtn.addEventListener("click", function () {
      if (_dp.sel.on) exitSel(); else enterSel();
    });
    tools.appendChild(refs.selBtn);

    var vt = el("div", "ssd-dp-viewtoggle");
    var gBtn = el("button", null, I.grid), lBtn = el("button", null, I.list);
    gBtn.type = "button"; lBtn.type = "button";
    gBtn.title = tc("网格", "Grid"); lBtn.title = tc("列表", "List");
    refs.gridBtn = gBtn; refs.listBtn = lBtn;
    gBtn.addEventListener("click", function () { _dp.mode = "grid"; dpSetPrefs({ mode: "grid" }); render(); });
    lBtn.addEventListener("click", function () { _dp.mode = "list"; dpSetPrefs({ mode: "list" }); render(); });
    vt.appendChild(gBtn); vt.appendChild(lBtn);
    tools.appendChild(vt);

    refs.srcWrap = el("span", "ssd-dp-srcwrap");
    tools.appendChild(refs.srcWrap);

    // ── 场景卡档位滑块（用户 2026-10-28）：位于筛选行最右，只控制场景卡；
    //    演员迷你卡是另一套网格（.ssd-dp-grid.mini），不读这个变量 ──
    refs.csizeWrap = el("div", "ssd-dp-csize");
    refs.csize = document.createElement("input");
    refs.csize.type = "range";
    refs.csize.min = "0";
    refs.csize.max = "2";
    refs.csize.step = "1";
    refs.csize.className = "ssd-dp-range";
    refs.csize.value = String(_dp.csize);
    refs.csize.title = tc("场景卡大小", "Scene card size");
    refs.csize.setAttribute("aria-label", tc("场景卡大小", "Scene card size"));
    refs.csize.addEventListener("input", function () {
      // 拖动中只改 CSS 变量：auto-fill 自行调列数，零重排、即时可见
      _dp.csize = toNum(this.value, 1);
      applyCardSize();
    });
    refs.csize.addEventListener("change", function () {
      // 模块卡片数是按「首行列数 × 行数」裁剪的（trimRows），列数变了不重渲染
      // 会有模块只剩半行；松手后补一次（用户 2026-10-28）
      dpSetPrefs({ csize: _dp.csize });
      clearTimeout(_csizeT);
      _csizeT = setTimeout(function () { render(); }, 180);
    });
    refs.csizeWrap.appendChild(refs.csize);
    tools.appendChild(refs.csizeWrap);

    bar.appendChild(tools);

    // 「更多筛选」按钮：仅在 .is-collapsed 下显示（点开/收起的逻辑见下方
    // syncToolbar / setToolsOpen）。放在 tools 之后，展开时 tools 用 order:3
    // 落回第二行，DOM 顺序与视觉顺序一致，键盘 Tab 不会跳序。
    refs.more = el("button", "ssd-dp-more", I.filter);
    refs.more.type = "button";
    refs.more.title = tc("更多筛选", "More filters");
    refs.more.setAttribute("aria-label", tc("更多筛选", "More filters"));
    refs.more.setAttribute("aria-expanded", "false");
    refs.more.addEventListener("click", function () {
      setToolsOpen(!bar.classList.contains("is-open"));
    });
    bar.appendChild(refs.more);

    root.appendChild(bar);
    bindToolbarDismiss();
    syncSourceSelect();
    applyCardSize();
    applyBadgePrefs();
    syncToolbar();

    // ── 内容区 ──
    refs.content = el("div", "ssd-dp-content");
    bindSelInteractions(refs.content);
    root.appendChild(refs.content);

    bindResize();
    ensureData(viewDataKeysWithHeader(_dp.view));
    render();
  }

  // 窗口宽度变化 → 总览模块行数重算（trimRows 依赖实际布局宽度）。
  // 只绑一次；页面卸载后（content 脱离文档）监听自动变空操作。
  // 高度变化一律忽略：移动端浏览器地址栏的隐藏/显示只改视口高度，列数不会变，
  // 但重渲染会把内容清空、滚动位置归零 —— 表现就是「上划时页面突然跳回顶部」
  // （用户 2026-11-01 手机 Chrome 实测，触发条件正是地址栏收起/展开）。
  var _resizeBound = false;
  function bindResize() {
    if (_resizeBound) return;
    _resizeBound = true;
    var t = 0;
    var lastW = window.innerWidth;
    window.addEventListener("resize", function () {
      var c = _dp.refs.content;
      if (!c || !c.isConnected) return;
      var w = window.innerWidth;
      if (Math.abs(w - lastW) < 2) return;   // 纯高度变化（地址栏）→ 不动
      lastW = w;
      clearTimeout(t);
      t = setTimeout(function () {
        // 先定筛选行状态（可能改变工具栏高度），再按新布局重排模块
        syncToolbar();
        if (_dp.refs.content && _dp.refs.content.isConnected && _dp.view === "overview") render();
      }, 200);
    });
  }

  // 导航角标跳转带 ?view=follow（stashDiscover.js NavLink to），但原先从不解析
  // → 有角标时也落在总览（用户 2026-10-27 修）。React Router 改 search 不重挂载
  // 本页，故除首次挂载外，再靠 location 巡检兜住"已在页内点击导航"的情况。
  var _locSearchSeen = null;
  function syncViewFromLocation() {
    var s = "";
    try { s = String(window.location.search || ""); } catch (_) { return; }
    if (s === _locSearchSeen) return;
    _locSearchSeen = s;
    var m = /[?&]view=([a-z]+)/i.exec(s);
    var v = m && String(m[1]).toLowerCase();
    if (!v) return;
    var ok = !!EXTRA_VIEWS[v] || VIEWS.some(function (x) { return x.id === v; });
    if (!ok || _dp.view === v) return;
    _dp.view = v;
    _dp.page = 1;
    ensureData(viewDataKeysWithHeader(v));
    render();
  }

  // 多选态拦截卡片点击：捕获阶段拦下来，卡片自身「打开弹窗 / 跳详情」的监听
  // 在冒泡阶段，这里 stopPropagation 后一个都不会触发。链接的默认跳转用
  // preventDefault 一并掐掉（否则点中 <a> 会开新标签页）。
  function bindSelInteractions(content) {
    content.addEventListener("click", function (e) {
      if (!_dp.sel.on) return;
      var t = e.target;
      if (!t || !t.closest) return;
      var host = t.closest(".scene-card") || t.closest(".ssd-scene-table tbody tr") || t.closest(".ssd-dp-mini");
      if (!host || !host.__ssdItem) return;
      e.preventDefault();
      e.stopPropagation();
      selToggle(host.__ssdItem);
    }, true);
  }

  function switchView(view, opts) {
    opts = opts || {};
    if (_dp.sel.busy) {
      SSD.toast(tc("入库进行中，等它跑完再切换", "Import in progress — wait for it to finish"));
      return;
    }
    // 换视图 = 换数据集，选择集必须清掉（§13.3 控件去留的同一判据）
    if (_dp.sel.on) exitSel();
    _dp.view = view;
    _dp.page = opts.page != null ? opts.page : 1;
    // 重进关注页 = 一次显式进入：重新按读状态分档排序（用户 2026-12-02）。
    // 页内的读状态变化不再重排，靠 _dp.followSeq 冻住顺序。
    // 从演员详情返回时传回原快照，保持原来的分组顺序和展开组。
    if (view === "follow") {
      if (opts.followSeq) _dp.followSeq = opts.followSeq;
      else _dp.followSeq = null;
    }
    if (opts.followOpenKey !== undefined) _dp.followOpenKey = opts.followOpenKey;
    // 换视图 = 换依赖集合：上一屏没落地的集合别算进新视图的「加载中 n/N」
    _dp.booting = {}; _dp.bootTotal = 0;
    ensureData(viewDataKeysWithHeader(view));
    render();
    if (opts.scrollY != null) {
      // 内容重建后浏览器会先把 scrollTop 钳到 0；连续两帧写回，避开布局/图片
      // 高度刚结算的那一帧。返回详情时用户还在同一位置，不做平滑滚动。
      var restoreY = opts.scrollY;
      requestAnimationFrame(function () {
        setPageScrollTop(restoreY);
        requestAnimationFrame(function () { setPageScrollTop(restoreY); });
      });
    } else {
      try { var root = _dp.refs.content; if (root && root.closest(".ssd-dp-page")) window.scrollTo({ top: 0, behavior: "smooth" }); } catch (_) {}
    }
  }

  function syncSourceSelect() {
    var refs = _dp.refs;
    if (!refs || !refs.srcWrap) return;
    // 数据源下拉（§4.5：仅多源时显示；与设置弹窗同一持久化值）
    // 源列表为空先单独补一次：这是用户切源的主入口，不能等取数结果（源列表
    // 归配置面，见 ensureSourceList 注释）。复用 getStashBoxes 的缓存与在途
    // 请求，正常不多发一枪。
    if (!(_dp.boxes || []).length) { ensureSourceList(); refs.srcWrap.innerHTML = ""; return; }
    if (_dp.boxes.length < 2) { refs.srcWrap.innerHTML = ""; return; }
    // value 一律用 endpoint（和设置面板同一口径）：显示的是品牌名，存的是域名，
    // 用户怎么改 box 名都不影响选源与查询。
    // 回显只读配置（2026-12-10 定）：与设置面板同一条链 resolveSource（prefs →
    // preferredBox → boxes[0]），不再先看 latest —— 下拉回答的是「下一轮会查哪个源」，
    // 那是配置；「这轮数据出自哪个源」由页头 chip 用 d.source 承担。两个问题分开问。
    var pick = resolveSource(_dp.boxes || [], _dp.yml || null);
    var curEp = pick && pick.endpoint ? String(pick.endpoint) : String(dpPrefs().source || "");
    if (!refs.srcWrap.firstChild) {
      var sel = document.createElement("select");
      // 同 §13.4：不占文字标签，当前源名自己就是标签，补无障碍文案
      sel.title = tc("数据源", "Source");
      sel.setAttribute("aria-label", tc("数据源", "Source"));
      sel.addEventListener("change", function () {
        dpSetPrefs({ source: sel.value });
        resetDataState();
        // 角标按当前数据源统计（单源口径），切源后立即重算一次
        if (SSD.pollFollowed) SSD.pollFollowed(true);
        // 同设置页：force 压过在飞请求，否则下拉会被旧源的这一轮弹回去
        ensureData(viewDataKeysWithHeader(_dp.view), true);
        render();
      });
      refs.srcWrap.appendChild(sel);
      refs.srcSel = sel;
    }
    var sel = refs.srcSel;
    if (sel && sel.options.length !== _dp.boxes.length) {
      sel.innerHTML = "";
      _dp.boxes.forEach(function (b) {
        var op = document.createElement("option");
        op.value = b.endpoint;
        op.textContent = SSD.brandNameForEndpoint(b.endpoint, b.name);
        sel.appendChild(op);
      });
    }
    if (sel && curEp && sel.value !== curEp) sel.value = curEp;
  }

  function doRefresh() {
    if (_dp.refreshing) return;
    // 离线：这一轮必然全失败（还会白等 60–75 秒），不如直接拒绝、卡片留在原地
    if (isOffline()) {
      SSD.toast(tc("已离线：暂不刷新，继续显示本机镜像",
                   "Offline: refresh skipped, showing the local mirror"),
        { duration: 4000 });
      return;
    }
    // 窄屏标题整块可点：2 秒内重复点击忽略（用户 2026-10-27）
    var now = Date.now();
    if (now - (_dp.lastRefreshAt || 0) < 2000) return;
    _dp.lastRefreshAt = now;
    // 不再在刷新时清 TPDB 的 per_page（2026-12-11 实测）：每清一次，本轮第一批请求
    // 就得用 100 白打一发 422 再学回 25 —— 一次刷新白付 4 个站点的往返（约 3.6s）。
    // 上限变化的覆盖靠两条：`tpdbPerPage()` 自带 6h TTL 会自然重探（源放宽）；
    // 源再收紧时第一条 100 照样 422，`tpdbGetPageRetry` 学到新值并当场重发（自愈）。
    // 刷新按钮在页头、每个视图都在，语义是「重拉整页」：四族主数据集一起重取
    // （refreshAll 会清掉这个源的全部缓存，只重取当前视图会让切过去时全变冷），
    // 但只重画当前视图；当前视图自己的次级榜单（累计热度）附在四族后面一起取。
    var keys = viewDataKeys("overview");
    // 当前视图的次级榜单（累计热度）也要一起重拉：refreshAll 会清掉这个源的全部缓存，
    // 只重取四族的话会出现「缓存已清、卡片和时间都不动，只有重进才重拉」——
    // 用户 2026-12-02：卡片消失或卡片不变都像故障，点了刷新就得真重拉。
    viewDataKeysWithHeader(_dp.view).forEach(function (k) {
      if (keys.indexOf(k) < 0) keys.push(k);
    });
    // 新增计数要拿刷新前的快照比。内存里没有旧数据（首次进入直接点刷新）就没法
    // 算差值 —— 那时候按空集合比会得到「+187」这种荒谬数字，所以只显示时间。
    var oldIds = {}, hasOld = false;
    ["latest", "trending", "studios"].forEach(function (k) {
      var ids = datasetSceneIds(k, _dp.d[k]);
      if (ids) { oldIds[k] = ids; hasOld = true; }
    });
    _dp.refreshing = true;
    _dp.refreshKeys = keys;
    _dp.refreshPending = {};
    keys.forEach(function (k) { _dp.refreshPending[k] = true; });
    setRefreshNote(null);
    armRefreshWatch();
    // 不清卡、不重建：卡片降到半透明 + 模块图标转圈，数据集一到就整块亮回来。
    // 重建会把 content 清空，用户正看到一半就被拽回顶部（主动点刷新时人都在页头，
    // 但滚下去看进度时被拽回来一样难受）。
    syncChrome();
    refreshAll().then(function () {
      ensureData(keys, true, false, true);
      pollSettled(keys, function () {
        disarmRefreshWatch();
        _dp.refreshing = false;
        _dp.refreshPending = null;
        // 没拿到的：有旧数据就留着、模块常驻降暗（用户 2026-12-02：失败后卡片应
        // 一直是灰的，直到重开页面才清空）；没有旧数据才留错误框给重试。
        // 以前直接 delete _dp.d[k]，但 DOM 不会当场重绘 —— 卡片还亮着能点，看着像
        // 刚刷新过，切个视图又突然全空，两种错都在。
        // 判「这一轮这一集拿到新的没有」只看落地时间戳（_dp.dsAt ≥ 本轮开始），
        // 不看 _dp.err：看门狗判超时后、收尾之前，收尾前的重建会把 err 折成降暗并清零，
        // 收尾就数到 failed=0，页头写成「无新增」—— 明明一集都没拉到（2026-12-09 实测）
        var failed = 0, restore = [], fromMirror = 0;
        keys.forEach(function (k) {
          var landed = (_dp.dsAt[k] || 0) >= _dp.lastRefreshAt;
          // 落地了但数据是「本机镜像兜底」来的（服务端没连上）：不算刷新成功 ——
          // 否则整轮失败也数成 0，页头就写「无新增」，等于谎报刷新成功
          var mirrored = !!(landed && _dp.d[k] && _dp.d[k].fromCache === "stale");
          if (landed && !_dp.err[k] && !mirrored) { clearStale(k); return; }
          failed++;
          if (mirrored) fromMirror++;
          if (_dp.d[k]) {
            // 保留数据 + 清掉 err，任何后续重绘（搜索/切视图/翻页）都还画旧卡
            markStale(k, false);
            _dp.err[k] = null;
            restore.push(k);
          }
        });
        // 失败时模块已被换成错误框（afterDataset）：把保留数据的这几块重建成旧卡，
        // 再统一由 syncBusyMarks 压成降暗态
        if (restore.length && _dp.view === "overview") refreshModules(restore);
        if (failed) {
          // 异常优先于新增数，且常驻到下一次全部成功（各集成功落地时 clearStale）
          var onlyMirror = fromMirror > 0 && fromMirror === failed;
          // 页头一行要同时放状态和刷新按钮（481–560px），文案只留「连不上服务端 ·
          // 本机镜像」；完整解释进 title（用户 2026-12-12：窄屏能省则省）。
          setRefreshNote(onlyMirror ? {
            fail: true,
            text: tc("连不上服务端 · 本机镜像", "Server unreachable · local mirror"),
            tip: tc("刷新失败：连不上 Stash 服务端（网络中断、反向代理不可用或被拦截）· 现在显示的是本机镜像",
              "Refresh failed: cannot reach the Stash server — showing the local mirror"),
          } : { fail: true, text: tc("刷新失败", "Refresh failed") });
        } else if (hasOld && !(_dp.refreshNote && _dp.refreshNote.fail)) {
          // 页头已经挂着失败（看门狗判超时）就别降级成「无新增」——
          // 那等于告诉用户这次刷新成功了（2026-12-09 实测：4 条全超时，页头写 no new）
          var added = 0;
          ["latest", "trending", "studios"].forEach(function (k) {
            var nowIds = datasetSceneIds(k, _dp.d[k]), before = oldIds[k];
            if (!nowIds || !before) return;
            Object.keys(nowIds).forEach(function (id) { if (!before[id]) added++; });
          });
          setRefreshNote({ text: added ? "+" + added : tc("无新增", "no new"), until: Date.now() + REFRESH_NOTE_MS });
        }
        // 各模块在数据集落地时就地换过了（afterDataset → refreshModules），收尾
        // 再整页重建只会让最后一批卡片多闪一次；总览只补页头状态。
        if (_dp.view === "overview") syncChrome();
        else render();
      });
    }).catch(function (e) {
      // 配置都取不到（没配源 / 配置查询失败）时，旧内容还能看：别清屏，抛 toast
      disarmRefreshWatch();
      _dp.refreshing = false;
      _dp.refreshPending = null;
      syncChrome();
      SSD.toast(errText(e), { duration: 6000 });
    });
  }

  // ── 渲染机：syncChrome（页头/开关/工具栏状态）+ renderContent（按视图）──
  // 场景卡档位：滑块只切 .ssd-dp-page 的 data-csize，列宽由 CSS 变量
  // --ssd-card-min 接管（160/210/300；≤480 重映射 100/155/265）。
  var _csizeT = 0;
  // 有场景网格（sceneGrid → .ssd-card-grid）的视图；演员迷你卡视图（performers）
  // 与设置页不显示滑块。perfFilter / studioFilter 里也是 sceneGrid。
  var SCENE_GRID_VIEWS = {
    overview: 1, follow: 1, latest: 1, trending: 1, preview: 1, studios: 1,
    perfFilter: 1, studioFilter: 1
  };
  function applyCardSize() {
    var p = _dp.refs.page;
    if (p) p.setAttribute("data-csize", String(_dp.csize));
    // 演员弹层挂在 document.body 上（不在 .ssd-dp-page 作用域内），拿不到页面
    // 上的档位变量，要单独写一份；弹层开着时若档位变化也同步一次（用户 2026-10-28）
    var modalScenes = document.querySelectorAll(".ssd-dp-modal-scenes");
    for (var i = 0; i < modalScenes.length; i++) {
      modalScenes[i].setAttribute("data-csize", String(_dp.csize));
    }
  }

  // ── 场景卡角标（用户 2026-10-28）─────────────────────────────────────────
  // 三项都是纯 CSS 开关：只切 .ssd-dp-page / 弹层上的 data-* 属性，不重建卡片
  // （重建会打断弹层、丢滚动位置）。作用范围仅限发现页与演员弹层，演员详情
  // 「发现」tab 不经过这些选择器，保持原样。
  // "tr" 右上（默认）/ "tl" 左上 / "bl" 左下 / "none" 隐藏。布尔值是上一版未发版
  // 实现的残留，顺手归一以免旧 localStorage 让下拉落到空值。
  function dpStudioBadge() {
    var v = dpPrefs().studioBadge;
    if (v === "tl" || v === "bl") return v;
    if (v === "none" || v === 0 || v === false) return "none";
    return "tr";
  }
  function dpDurBadge() {
    var v = dpPrefs().durBadge;
    return (v === "none" || v === "badge") ? v : "text"; // 文字为默认
  }
  function dpBadgePos() { return dpPrefs().badgePos === "bl" ? "bl" : "tl"; }
  // nodes 省略 = 页面 + 当前所有弹层；传入 = 只写指定的（弹层刚创建、还没入 DOM 时用）
  function applyBadgePrefs(nodes) {
    var list = nodes || [];
    if (!nodes) {
      if (_dp.refs.page) list.push(_dp.refs.page);
      var ms = document.querySelectorAll(".ssd-dp-modal-scenes");
      for (var i = 0; i < ms.length; i++) list.push(ms[i]);
    }
    for (var k = 0; k < list.length; k++) {
      list[k].setAttribute("data-studio-badge", dpStudioBadge());
      list[k].setAttribute("data-dur-badge", dpDurBadge());
      list[k].setAttribute("data-badge-pos", dpBadgePos());
    }
  }

  // ── 筛选行收起 / 展开（用户 2026-10-28）───────────────────────────────
  // 判定不用媒体查询：控件组宽度随「数据源下拉」是否出现（多源才显示）变化，
  // 写死断点会让单源用户提前收起。改用量实际内容宽：
  //   单行需要 = 搜索框最小宽(180) + gap + 控件组自然宽
  // 收起的 tools 是 display:none，量不到宽，故临时改成 absolute + max-content
  // 量一次再还原——读写都在同一个 task 内完成，浏览器不会绘制中间态。
  var TB_SEARCH_MIN = 180;
  function toolsNaturalWidth() {
    var t = _dp.refs.tools;
    if (!t) return 0;
    var s = t.style;
    var old = [s.display, s.position, s.width, s.visibility, s.pointerEvents];
    s.display = "flex";
    s.position = "absolute";
    s.width = "max-content";
    s.visibility = "hidden";
    s.pointerEvents = "none";
    var w = t.getBoundingClientRect().width;
    s.display = old[0];
    s.position = old[1];
    s.width = old[2];
    s.visibility = old[3];
    s.pointerEvents = old[4];
    return w;
  }
  function setToolsOpen(on) {
    var bar = _dp.refs.bar;
    if (!bar) return;
    bar.classList.toggle("is-open", !!on);
    if (_dp.refs.more) _dp.refs.more.setAttribute("aria-expanded", on ? "true" : "false");
  }
  function syncToolbar() {
    var bar = _dp.refs.bar, t = _dp.refs.tools;
    if (!bar || !t || !bar.isConnected) return;
    // 多选态不算宽度：那是另一套内容（宽度更小），按常态判定会把
    // is-collapsed 留在行上，退出多选后还挂着「更多」面板
    if (_dp.sel.on) return;
    // 还没进布局（宽 0）时别判定：会把可用宽算成负数、误收起
    if (bar.clientWidth < 1) return;
    var cs = getComputedStyle(bar);
    var padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    var gap = parseFloat(cs.columnGap);
    if (isNaN(gap)) gap = 0;
    var avail = bar.clientWidth - padX;
    // 标签按钮常驻在搜索框右侧，也必须算进「单行装不装得下」——
    // 漏掉它时 768 竖屏会刚好差一个按钮宽，右侧控件被挤出可视区
    var tagW = _dp.refs.tagf && _dp.refs.tagf.offsetWidth ? _dp.refs.tagf.offsetWidth + gap : 0;
    var need = TB_SEARCH_MIN + gap + tagW + toolsNaturalWidth();
    var collapse = need > avail + 0.5;
    if (collapse === bar.classList.contains("is-collapsed")) {
      // 展开态只在收起态下有意义：万一状态残留（宽度刚变过），这里兜一下
      if (!collapse) setToolsOpen(false);
      return;
    }
    bar.classList.toggle("is-collapsed", collapse);
    // 变宽到能放下了：顺手把面板收回，避免「已经全在行内了还挂着一个空面板」
    if (!collapse) setToolsOpen(false);
  }
  // 点筛选区以外任意位置收回（用户 2026-10-28）。document 上只绑一次，
  // 监听里按 isConnected 取当前 bar —— 页面重挂载后不会累积监听。
  var _tbDismissBound = false;
  function bindToolbarDismiss() {
    if (_tbDismissBound) return;
    _tbDismissBound = true;
    document.addEventListener("pointerdown", function (e) {
      var bar = _dp.refs.bar;
      if (!bar || !bar.isConnected || !bar.classList.contains("is-open")) return;
      if (bar.contains(e.target)) return;
      setToolsOpen(false);
    }, true);
    document.addEventListener("keydown", function (e) {
      var bar = _dp.refs.bar;
      if (e.key !== "Escape" || !bar || !bar.isConnected) return;
      if (!bar.classList.contains("is-open")) return;
      setToolsOpen(false);
    });
    // Esc 退出多选（§8）；入库进行中不响应，否则用户会以为任务被取消了
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !_dp.sel.on || _dp.sel.busy) return;
      exitSel();
    });
    // 关页面 / 刷新时提示（§9）—— 批量入库是串行长任务，中途走掉会留下半截
    window.addEventListener("beforeunload", function (e) {
      if (!_dp.sel.busy) return;
      e.preventDefault();
      e.returnValue = "";
    });
  }

  // 整页重建的第一句是 c.innerHTML=""，文档在那瞬间塌到只剩页头，浏览器立刻把
  // scrollTop 钳到 0 —— 之后内容补回来也不会自己恢复。所以同视图重建前记一次、
  // 建完写回去；换视图本就该回顶部（switchView / ?view= 会显式滚），不记。
  var _renderedView = "";
  function pageScrollTop() {
    var s = document.scrollingElement || document.documentElement;
    return (s && s.scrollTop) || 0;
  }
  function setPageScrollTop(y) {
    var s = document.scrollingElement || document.documentElement;
    if (s && s.scrollTop !== y) s.scrollTop = y;
  }

  function render(opts) {
    var refs = _dp.refs;
    if (!refs.content) return;
    // 这一帧重新收集标签面板的计数基础（filterItems / 关注视图逐笔 push 进来）
    _dp.tagBase = [];
    syncChrome();
    // 工具栏源下拉跟着一起刷（2026-12-10）：它以前只在页面初建和 latest 结果到达时
    // 更新，切视图/切源后那颗下拉会停在旧值，直到下一次取数回来才纠正。
    syncSourceSelect();
    syncSortControl();
    renderContent(opts);
    // 面板挂在常驻工具栏上、不会随内容重建：每帧按最新数据刷一次条数/角标
    syncTagFilter();
    // 刚建出来的模块要补刷新态：syncChrome 跑在 renderContent 之前，那时还没有
    // 这些节点（刷新中切回总览，会看到模块全亮着却写着「更新中」）
    syncBusyMarks();
    // 子 tab 行里的「累计热度更新时间」跟内容一起重建，这里补一次
    syncSubTime();
  }

  // follow tab 红点：原实现只在「有事件到达」时挂/摘，页面重建 tabs 或事件
  // 早于挂载时状态就丢了（用户 2026-10-27 修）。改为渲染态驱动，事件只更新数字。
  function syncTabDot() {
    var tabs = _dp.refs.tabs;
    if (!tabs) return;
    var tab = tabs.querySelector('.ssd-dp-tab[data-view="follow"]');
    if (!tab) return;
    var dot = tab.querySelector(".ssd-dp-tab-dot");
    if (_unread > 0) {
      if (!dot) {
        dot = document.createElement("i");
        dot.className = "ssd-dp-tab-dot";
        tab.appendChild(dot);
      }
      dot.title = tc(_unread + " 部未读", _unread + " unread");
    } else if (dot) {
      dot.remove();
    }
  }

  // 页头「N 个场景」= 演员侧全量 + 工作室侧全量的并集（2026-12-03）。
  // 不用总览派生的 latest/preview（那是 cap 后的 2 部视图），也不把两边直接相加：
  // 同一部场景常同时出现在演员侧和收藏工作室侧，必须按 endpoint + scene.id 去重。
  // 返回 { blind, reason, n, actorOnly, studioOnly }：单边失败时只显示另一边的数，
  // 查询中 / 两边都失败时 blind=true 显示「—」。
  function headerSceneCount() {
    var d = _dp.d.latest, st = _dp.d.studios;
    var lErr = !!(_dp.err && _dp.err.latest), sErr = !!(_dp.err && _dp.err.studios);
    var lPending = !!(_dp.loading && _dp.loading.latest) || !!(_dp.booting && _dp.booting.latest);
    var sPending = !!(_dp.loading && _dp.loading.studios) || !!(_dp.booting && _dp.booting.studios);
    if (lPending || sPending) return { blind: true, reason: "loading" };
    // 首次加载全失败也是「没有对象」：这时候要算 fail（chip 才有 title 说明），
    // 否则首屏错误态和「还在查」共用 reason:none，页面读起来像没加载完。
    if (!d && !st) return { blind: true, reason: (lErr || sErr) ? "fail" : "none" };
    if ((!d && !lErr) || (!st && !sErr)) return { blind: true, reason: "loading" };
    if (lErr && sErr) return { blind: true, reason: "fail" };
    var ep = String((d && d.source && d.source.endpoint) || (st && st.source && st.source.endpoint) || "");
    var seen = {}, n = 0;
    function add(list) {
      (list || []).forEach(function (it) {
        var id = it && it.scene && it.scene.id;
        if (id == null) return;
        var k = ep + ":" + String(id);
        if (seen[k]) return;
        seen[k] = 1; n++;
      });
    }
    if (d && !lErr) {
      add(d.latestFull || d.latest);
      if (notifyPreviewScenes()) add(d.previewFull || d.preview);
    }
    if (st && !sErr) {
      var stList;
      if (notifyPreviewScenes()) stList = st.allItems || st.items;
      else stList = st.allPublishedItems || (st.allItems || st.items || []).filter(function (it) { return !isPreviewScene(it.scene); });
      add(stList);
    }
    return { blind: false, n: n, actorOnly: !!d && !lErr && sErr, studioOnly: !!st && !sErr && lErr };
  }

  function syncChrome() {
    var refs = _dp.refs, d = _dp.d.latest;
    // 数据换了一批 → 主动按当前关注口径重算一次未读，避免"页内显示 5 部未读、
    // tab 红点却是 0"（红点原仅由事件驱动，页面刚加载时没有事件 — 用户 2026-10-27）
    if (d && d !== _unreadDataRef) {
      _unreadDataRef = d;
      setTimeout(emitUnread, 0);
    }
    // meta chips（§3.1.1）
    if (refs.chips) {
      // 骨架期也照常写「— + 源名」（2026-12-09，论坛 #73）：以前「两边都还没对象且
      // 没有错误」就把整栏清空，结果「一直在查」和「一条数据都没回来」在页头上
      // 长得一模一样 —— 用户看到的是一张没有任何统计、只剩骨架的页。现在两种状态
      // 都写「—」，源名退到本地下拉记住的 endpoint（它不依赖取数），至少能看出在查谁。
      {
        // 页头并集跟随统计开关：关闭只算已发布，开启已发布 + 预告
        var hc = headerSceneCount();
        // 单边失败只显示另一边的数字、不加说明；查询中 / 两边都失败才写 —。
        // 回归 F3：源全挂时写「0 scenes」等于宣布库被清空，拿不到就写 —。
        var blind = hc.blind;
        var blindTip = hc.reason === "fail"
          ? tc("这一轮没能从数据源取到内容", "This round could not load the source")
          : "";
        var nTxt = blind ? "—" : String(hc.n);
        var perfBlind = blind || !d || !!(_dp.err && _dp.err.latest);
        var perfTxt = perfBlind ? "—" : String(d.linkedCount || 0);
        // 文案按窄屏算过（用户 2026-11-08）：四位数时「个新场景 / 位关联演员 /
        // 数据源」会顶到 321px，360 屏（容器 299）直接换行；缩成「个场景 /
        // 位演员 / 源」后中文 273px。英文用 DS（data source，不是 DB）+ 4px 间距
        // = 293px，留 6px 余量。完整措辞放 title 里。
        // 两侧都失败时没有 srcObj：退到下拉存的那个 endpoint（它不依赖取数），
        // 再取不到就写 —。别去 resolveBase —— 源一个都没加载出来时它会抛。
        var srcObj = d || _dp.d.studios;
        var srcEp = (srcObj && srcObj.source && srcObj.source.endpoint) || String(dpPrefs().source || "");
        var srcRawName = (srcObj && srcObj.source && srcObj.source.name) || "";
        var srcName = srcEp ? SSD.brandNameForEndpoint(srcEp, srcRawName) : "—";
        var srcTip = tc("数据源：", "Source: ") + srcName;
        refs.chips.innerHTML =
          '<span class="ssd-dp-chip"' + (blindTip ? ' title="' + blindTip + '"' : "") + '><b>' + nTxt + "</b> " + tc("个场景", "scenes") + "</span>" +
          '<span class="ssd-dp-chip"' + (blindTip ? ' title="' + blindTip + '"' : "") + '><b>' + perfTxt + "</b> " + tc("位演员", "performers") + "</span>" +
          '<span class="ssd-dp-chip" title="' + srcTip + '">' +
            tc("源", "DS") + "<b>" + srcName + "</b></span>";
        // 源端页数上限把这一屏截断了（TPDB 6 页 × per_page，2026-12-09）：
        // 只在取数成功时提示 —— 失败时数字本来就不全，横幅已经说了原因，再叠一句
        // 会变成"两个问题"。数字放 title，页头不再宽一截。
        // 不可点：刷新补不回来（这点和「缓存不完整」那个 chip 正相反）。
        // 这句文案（N 页 × per_page）只对 TPDB 成立，所以按「这一屏实际用的源」再判一次：
        // 别的源将来若也置 truncated，不能套这段数字（目前只有 TPDB 路径会置）。
        var capOfView = null;
        if (!blind && srcObj && srcObj.source &&
            SSD.isTPDBBox({ endpoint: srcObj.source.endpoint })) {
          var vk = viewDataKeys(_dp.view);
          for (var vi = 0; vi < vk.length; vi++) {
            if (_dpTrunc[vk[vi]]) { capOfView = vk[vi]; break; }
          }
        }
        if (capOfView) {
          var capPages = SSD.TPDB_MAX_PAGES_BATCH || 6;
          var capPer = (SSD.tpdbPerPage && SSD.tpdbPerPage()) || 25;
          var capNum = capPages * capPer;
          var capTip = tc(
            "这个源一次最多回溯 " + capNum + " 部（" + capPages + " 页 × " + capPer + " 条），已到源站上限；刷新补不回来。",
            "This source is capped at " + capNum + " scenes (" + capPages + " pages × " + capPer + "); refreshing cannot go further.");
          refs.chips.innerHTML +=
            '<span class="ssd-dp-chip is-cap" title="' + capTip + '">' +
            srcName + " " + tc("已达上限", "capped") + "</span>";
        }
      }
    }
    // 窄屏刷新反馈：状态文字带本轮进度（更新中 2/4），刷新结束后短暂显示本轮
    // 结果（+3 / 无新增）或常驻失败数（用户 2026-11-15）
    if (refs.updated) {
      var st = statusText();
      refs.updated.textContent = st;
      refs.updated.setAttribute("aria-busy", _dp.refreshing ? "true" : "false");
      // 手动刷新失败染红（常驻到下次成功）；静默失败只留灰字，别在弱网下天天报警
      var rn = _dp.refreshNote;
      refs.updated.classList.toggle("is-fail", !!(rn && rn.fail && !rn.soft));
      refs.updated.classList.toggle("is-soft", !!(rn && rn.fail && rn.soft));
      // 悬停可核验：一是完整状态文案（页头为窄屏省字，失败那条只留短句，
      // 真正的解释在 note.tip 里），二是镜像真正生成的时间（页头相对时间显示的就是它）。
      var shownAt = Math.max(_dp.displayAt || 0, pollMetaAt());
      var absTip = shownAt
        ? tc("元数据更新 " + fmtClock(shownAt), "Metadata updated " + fmtClock(shownAt))
        : "";
      var fullTxt = rn && rn.tip && st === rn.text ? rn.tip : st;
      if (fullTxt || absTip) {
        refs.updated.title = absTip ? (fullTxt ? fullTxt + "\n" + absTip : absTip) : fullTxt;
      } else {
        refs.updated.removeAttribute("title");
      }
    }
    if (refs.title) {
      var tsvg = refs.title.querySelector("svg");
      if (tsvg) tsvg.classList.toggle("spinning", !!_dp.refreshing);
    }
    if (refs.refresh) {
      refs.refresh.disabled = _dp.refreshing;
      var svg = refs.refresh.querySelector("svg");
      if (svg) svg.classList.toggle("spinning", _dp.refreshing);
    }
    if (refs.tabs) {
      refs.tabs.querySelectorAll(".ssd-dp-tab").forEach(function (t) {
        t.classList.toggle("on", t.dataset.view === _dp.view);
      });
      // TPDB 下「热门」实为全站最新（A 方案）：tab 文案随当前源同步
      var tb = refs.tabs.querySelector('[data-view="trending"] span');
      if (tb) {
        tb.textContent = trendingTitle();
        // 回归 O3：TPDB 没有热度榜，这个 tab 列的是「全站最新」。只改名不解释，
        // 用户会以为热度榜坏了（或以为改名是 bug），所以补一句悬停说明
        var tTab = tb.parentNode;
        if (tTab) {
          if (trendingOnTPDB()) {
            tTab.title = tc("ThePornDB 不提供热度榜，这个 tab 按入库时间列全站最新",
              "ThePornDB has no popularity ranking — this tab lists the newest releases site-wide");
          } else {
            tTab.removeAttribute("title");
          }
        }
      }
      syncTabDot();
    }
    if (refs.gridBtn && refs.listBtn) {
      refs.gridBtn.classList.toggle("on", _dp.mode !== "list");
      refs.listBtn.classList.toggle("on", _dp.mode === "list");
    }
    // 档位滑块只对「有场景网格 + 网格模式」的视图可见（列表模式无卡片可缩放）
    if (refs.csizeWrap) {
      var showSize = _dp.mode !== "list" && !!SCENE_GRID_VIEWS[_dp.view];
      refs.csizeWrap.style.display = showSize ? "" : "none";
    }
    // 管理页有自己的搜索行（§7.1），全局筛选栏在这里只会误导 —— 它过滤的是
    // 发现页的 _dp.q，对已忽略记录无效。整行收掉，别让用户在里面白搜。
    // 设置页同理（用户 2026-11-09）：搜索/排序/数据源/每页/卡片大小没有一项
    // 作用于设置项，留着只是一排点了没反应的控件。多选态不用管 ——
    // switchView 进来前已 exitSel()，不存在「工具栏被藏起来退不出去」。
    if (refs.bar) {
      var hideBar = _dp.view === "ignored" || _dp.view === "settings";
      refs.bar.style.display = hideBar ? "none" : "";
      // 多选态：同一行原地变身（§13.3）。选择模式里没有「收进更多」的概念，
      // 一律摊平，否则窄屏会连多选按钮组一起收进面板
      refs.bar.classList.toggle("is-selecting", !!_dp.sel.on);
      // 多选态停用「会换掉这一屏装的是哪些片」的控件（用户 2026-11-29）：
      // 选中集跨页累积，这时改排序/每页/卡片大小会让「已选 N 项」指向另一批
      // 条目。窄屏点开「更多」看得见它们，所以除了 CSS 置灰还要真 disabled，
      // 免得键盘 Tab 进去把值改了。
      if (refs.sort) refs.sort.disabled = !!_dp.sel.on;
      if (refs.perPage) refs.perPage.disabled = !!_dp.sel.on;
      if (refs.csize) refs.csize.disabled = !!_dp.sel.on;
      if (refs.srcSel) refs.srcSel.disabled = !!_dp.sel.on;
      if (refs.selBtn) {
        refs.selBtn.classList.toggle("on", !!_dp.sel.on);
        refs.selBtn.setAttribute("aria-pressed", _dp.sel.on ? "true" : "false");
        refs.selBtn.title = _dp.sel.on ? tc("退出多选（Esc）", "Exit selection (Esc)") : tc("多选", "Select");
        refs.selBtn.setAttribute("aria-label", refs.selBtn.title);
      }
      if (_dp.sel.on) {
        // 多选态保留搜索行（用户 2026-11-29）：窄屏沿用收起态 —— 搜索框 + 标签 +
        // 更多按钮还是那一行，其它控件收在「更多」里，多选栏落到下一行（CSS order）；
        // 宽屏摊平，tools 只剩视图切换、绝对定位在右侧。
        var narrowTB = (refs.bar.clientWidth || window.innerWidth) <= 560;
        refs.bar.classList.toggle("is-collapsed", narrowTB);
        // 进多选一律把「更多」面板收起（用户 2026-11-29）：不收起的话一进来
        // 先看到半排被置灰的控件，还要手动关一次
        setToolsOpen(false);
        syncSelBar();
      }
    }
    // 控件组的显隐（滑块/数据源）会改宽度 → 重新判定筛选行要不要收起
    syncToolbar();
    // 刷新中的降暗/转圈跟着页头一起刷：总览按模块、其他视图整片
    syncBusyMarks();
  }

  // opts.top：换页这种「明确换一屏」的重建，建完回顶部（与以前被钳到 0 的观感一致）
  function renderContent(opts) {
    var c = _dp.refs.content;
    if (!c) return;
    var wantTop = !!(opts && opts.top);
    var keepY = wantTop || _dp.view !== _renderedView ? 0 : pageScrollTop();
    _renderedView = _dp.view;
    c.innerHTML = "";
    ensureData(viewDataKeysWithHeader(_dp.view));
    // 没配 stash-box 是全局状态：原先 6 个模块各挂一条「未配置」+ 重试，一屏
    // 重复 6 遍且没有去处提示。这里收敛成一条带「打开设置」的提示（用户 2026-10-28）。
    // 有旧数据时不挡（缓存还能看），仍走各模块内的行内提示。
    if (_dp.view !== "settings" && _dp.view !== "ignored" && !_dp.d.latest &&
        _dp.err.latest && _dp.err.latest.ssdKind === "no-box") {
      var nb = el("div", "ssd-dp-state");
      nb.innerHTML = errText(_dp.err.latest);
      var nbActs = el("div", "ssd-dp-state-acts");
      var nbRetry = el("button", "ssd-dp-retry", tc("重试", "Retry"));
      nbRetry.type = "button";
      nbRetry.addEventListener("click", function () {
        _dp.err.latest = null;
        ensureData(viewDataKeysWithHeader(_dp.view), true);
      });
      nbActs.appendChild(nbRetry);
      var nbSet = el("button", "ssd-dp-retry ghost", tc("打开设置", "Open settings"));
      nbSet.type = "button";
      nbSet.addEventListener("click", function () {
        window.open(SSD.appUrl("/settings"), "_blank", "noopener,noreferrer");
      });
      nbActs.appendChild(nbSet);
      nb.appendChild(nbActs);
      c.appendChild(nb);
      setPageScrollTop(keepY);
      return;
    }
    switch (_dp.view) {
      case "overview": renderOverview(c); break;
      case "follow": renderFollow(c); break;
      case "latest": case "preview": case "trending": case "studios": renderDrill(c, _dp.view); break;
      case "performers": renderPerformers(c); break;
      case "perfFilter": renderPerfFilter(c); break;
      case "studioFilter": renderStudioFilter(c); break;
      case "ignored": renderIgnored(c); break;
      case "settings": renderSettings(c); break;
      default: renderOverview(c);
    }
    SSD.layoutCardGrid();
    // 多选态跨渲染保持：切网格/列表、批量入库后列表刷新都要重新打标记
    applySelMarks();
    if (_dp.sel.on) syncSelBar();
    setPageScrollTop(keepY);
  }

  // 入库后：失效本地 memo（ownedKeys 变了）→ 重算当前视图的数据集。
  // 口径分两种：最新/关注/工作室是「未拥有」，重算后卡片自然消失；热门是
  // 「全榜 + 标记」，重算后卡片留在原位、只是多出「在库中」徽章（用户 2026-11-06）。
  // 所以这里不能只清 latest/studios —— 那样在热门下徽章永远不出来。
  var _savedDebounce = 0;
  window.addEventListener(SSD.SCENE_SAVED_EVENT, function (e) {
    var item = e && e.detail && e.detail.item;
    if (item && item.endpoint && item.scene) readMark(item.endpoint, item.scene.id);
    emitUnread();
    clearTimeout(_savedDebounce);
    _savedDebounce = setTimeout(function () {
      if (!_dp.refs.content) return;
      var keys = viewDataKeysWithHeader(_dp.view);
      if (!keys.length) return;          // 设置 / 已忽略管理页不挂数据集
      _dp.d = {}; _dp.err = {};
      ensureData(keys);
      render();
    }, 400);
  });

  // 弹窗里翻到某条场景（箭头 / 横滑 / 方向键，用户 2026-11-01）：标已读并摘红框。
  // 不 render()：翻页期间重建整组卡片会把手势/箭头脚下的节点换掉（主 JS 的
  // 序列指向旧节点），所以就地摘类。点卡那条路径同样不重建（用户 2026-12-02），
  // d.el 始终是活节点；计数与按钮显隐交给 paintFollowCounts。
  window.addEventListener("ssd:scene-viewed", function (e) {
    var d = (e && e.detail) || {};
    var item = d.item;
    if (!item || !item.endpoint || !item.scene) return;
    // 关闭统计时预告不写已读：从卡片点开也会走到这里，卡片那条 guard 不够
    if (!notifyPreviewScenes() && isPreviewScene(item.scene)) return;
    // 热门模块只是展示，不在未读链路里；弹窗里翻页也不要写已读
    // （总览「即将发布」模块在开关开启时已在未读链路里，所以它不带 data-no-read）。
    if (d.el && d.el.getAttribute && d.el.getAttribute("data-no-read") === "1") return;
    readMark(item.endpoint, item.scene.id);
    var el = d.el;
    if (el && el.classList) {
      el.classList.remove("ssd-card-new");
      el.classList.remove("ssd-row-new");
    }
    emitUnread();
    // 顶部与分组头的数字就地刷新；分组排序由快照冻住，留到下次显式动作
    paintFollowCounts();
  });

  // P4.7/P5 控制台验证出口
  SSD.dp.followList = followList;
  SSD.dp.followToggle = followToggle;
  SSD.dp.readIs = readIs;
  SSD.dp.readMark = readMark;
  SSD.dp.computeUnread = computeUnread;
  SSD.dp.importFavorites = importFavoritesFromLibrary;

  // ═══ init ════════════════════════════════════════════════════════════════
  function init() {
    console.log("[SSD] discover.js v" + (SSD.version || "?") + " loaded");
    // 共享设置（跨设备，2026-12-02）：入库字段 / 通用 / 筛选 / Whisparr / 通知开关。
    // 主 JS 在插件加载时已经拉起来了（筛选要服务发现 tab），这里等它，不重复请求。
    // 页面挂载等这一次（最多 4s）：先按本机旧值查一轮、再按服务器值重查纯属浪费。
    var prefsSync = SSD.dpPrefsSync || ((SSD.dpSharedPrefs && SSD.dpSharedPrefs.sync)
      ? SSD.dpSharedPrefs.sync() : Promise.resolve(false));
    SSD.dpPrefsReady = new Promise(function (res) {
      var done = false;
      function fin() { if (!done) { done = true; res(); } }
      prefsSync.then(fin, fin);
      setTimeout(fin, 4000);
    });
    // 服务器那份晚到（超过 4s 才回来）：页面已经在用本机旧值，按新设置重查一次
    window.addEventListener("ssd:prefs-changed", function () {
      if (!_dp.refs.page) return;
      resetDataState();
      ensureData(viewDataKeysWithHeader(_dp.view));
      render();
    });
    followBootstrap();    // 共享关注名单：服务端优先，空则上传本机这份（论坛 #63）
    genderBootstrap();    // 性别偏好同理（跨设备一致，不再跟着浏览器走）
    ignoreBootstrap();    // 忽略名单同理
    readBootstrap();      // 已读记录：服务端优先；服务器为空才把本机旧记录迁一次
    sweepBadDpKeys();     // 坏键兜底清理（用户 2026-11-27 回归 F6）
    purgeOldCacheVersions(); // 升 v4 后旧的 .v1/.v2/.v3 缓存（只占配额、不再被读）
    migrateSmallCaches();    // 小对象缓存（owned/linked/trendingPerf/coAvatar）统一进 IDB
    // follow tab 红点跟随导航角标同一事件流（§10；P5 轮询驱动）
    // 初值先取主 JS 写入的 unread.v1（硬刷新后事件可能早于本页挂载）
    try {
      var u0 = JSON.parse(localStorage.getItem("SSD:dp:unread.v1") || "null");
      if (u0 && typeof u0.n === "number") _unread = u0.n;
    } catch (_) {}
    window.addEventListener("ssd:unread-changed", function (e) {
      _unread = (e && e.detail) || 0;
      syncTabDot();
    });
    // 每秒巡检一次 location.search：导航角标带 ?view=follow 进入时切到关注视图
    setInterval(syncViewFromLocation, 1000);
    // 相对时间每分钟自刷新（走 statusText：刷新中/结果后缀也由它统一出口，
    // 直接写 relTime 会把「+3 / 2 个失败」抹掉）
    setInterval(function () {
      if (_dp.refs.updated) _dp.refs.updated.textContent = statusText();
      syncSubTime();
    }, 60000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

