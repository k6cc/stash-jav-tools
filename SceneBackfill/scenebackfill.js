/**
 * SceneBackfill frontend.
 *
 * Registers /plugins/SceneBackfill and a nav entry. Everything goes through
 * runPluginOperation: the backend prints one JSON line, Stash returns it
 * verbatim. No file cache, no log scraping.
 *
 * Rules are evaluated only in Python. The dry-run panel calls the same
 * eval_rule the push path uses, so a rule can never "pass the preview and
 * fail the push".
 */
(function () {
  "use strict";

  if (window.__sbLoaded) return;
  window.__sbLoaded = true;

  var PLUGIN_ID = "SceneBackfill";
  var PLUGIN_VERSION = "1.3.2";
  var Api = window.PluginApi;

  // The nav entry and the page logo are the same magnet. Resolved lazily so a
  // Stash build without FontAwesome just falls back to text.
  function faIcon(name, cls) {
    try {
      var libs = Api.libraries || {};
      var solid = libs.FontAwesomeSolid || {};
      var RAF = libs.ReactFontAwesome || {};
      if (!solid[name] || !RAF.FontAwesomeIcon) return null;
      return Api.React.createElement(RAF.FontAwesomeIcon, {
        icon: solid[name], className: cls || "", fixedWidth: true,
      });
    } catch (e) { return null; }
  }

  var _locale = "";
  var _localeSubs = [];
  function setLocale(loc) {
    var next = String(loc || "");
    if (next === _locale) return;
    _locale = next;
    _localeSubs.slice().forEach(function (fn) { fn(); });
  }
  // Until the bridge reports a locale, assume Chinese: the page paints long
  // before the bridge's effect runs, and defaulting to English made every
  // reload flash a screen of English first.
  function isZh() {
    var l = (_locale || "").toLowerCase();
    return l ? l.indexOf("zh") === 0 : true;
  }
  function tc(zh, en) { return isZh() ? zh : en; }

  // ─── 偏好词表（后缀 / 地址关键词）─────────────────────────────────────────
  // 这两份列表是用户可编辑的，所以按「字面词」处理，不按正则：逗号、顿号、
  // 分号、空格、竖线、斜杠都算分隔符，长度与条数设上限，跟后端 pref_tokens 同一口径。
  var PREF_SPLIT = /[,，、;；|\s/]+/;
  var PREF_MAX = 20;
  var PREF_LEN = 40;
  // 同 wordsOf：粘进来的带空格短语不拆成单字（后端 pref_tokens 同一口径）。
  var PREF_CJK1 = /^[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]$/;
  function prefMergeCjk(tokens) {
    var out = [], run = "";
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (PREF_CJK1.test(t)) { run += t; continue; }
      if (run) { out.push(run); run = ""; }
      out.push(t);
    }
    if (run) out.push(run);
    return out;
  }
  function prefTokens(v) {
    var raw = (v && typeof v.join === "function") ? v : String(v == null ? "" : v).split(PREF_SPLIT);
    raw = prefMergeCjk(raw.map(function (x) { return String(x == null ? "" : x).trim(); }));
    var out = [], seen = {};
    for (var i = 0; i < raw.length; i++) {
      var s = String(raw[i] == null ? "" : raw[i]).trim().slice(0, PREF_LEN);
      if (!s) continue;
      var k = s.toLowerCase();
      if (seen[k]) continue;
      seen[k] = 1;
      out.push(s);
      if (out.length >= PREF_MAX) break;
    }
    return out;
  }
  // 数组 → 输入框文本。已存的是数组，编辑中是字符串，两边都能过这一道。
  function prefText(r) {
    r = r || {};
    return {
      suffix: prefTokens(r.suffixList || []).join(", "),
      adFile: prefTokens(r.adFileList || []).join(", "),
    };
  }
  // 脏态比较用：顺序无关、大小写无关。
  function prefKey(v) {
    return prefTokens(v).map(function (x) { return x.toLowerCase(); }).sort().join(",");
  }
  // 徽章是给一眼看的，标签列太长就截断；空列表退到一句泛称。
  function prefLabel(tokens, dash) {
    var t = (tokens || []).filter(Boolean);
    if (!t.length) return "";
    var head = t.slice(0, 3).map(function (x) { return (dash ? "-" : "") + x; }).join(" / ");
    return t.length > 3 ? head + " …" : head;
  }

  // ─── i18n bridge ────────────────────────────────────────────────────────
  (function initIntl() {
    try {
      if (!Api || !Api.React || !Api.patch || !Api.libraries || !Api.libraries.Intl) return;
      var React = Api.React;
      var layoutEffect = React.useLayoutEffect || React.useEffect;
      function Bridge() {
        var intl = Api.libraries.Intl.useIntl();
        // Layout effect, not effect: it fires before the browser paints, so a
        // locale other than the default never shows up as a flash.
        layoutEffect(function () { setLocale(intl && intl.locale); },
          [intl && intl.locale]);
        // Stash 一重启守护进程就连不上、几轮后自己退出。这里每次打开 Stash
        // 问一次后端：上次是开着的就拉起来；用户手动停过、空闲自退的不会。
        React.useEffect(function () {
          var t = window.setTimeout(function () {
            op({ mode: "worker", action: "auto" }).catch(function () { /* 下次打开再说 */ });
          }, 3000);
          return function () { window.clearTimeout(t); };
        }, []);
        return null;
      }
      Api.patch.before("App", function (props) {
        return [{
          children: React.createElement(React.Fragment, null,
            React.createElement(Bridge), props.children),
        }];
      });
    } catch (e) { /* stay on the default */ }
  })();

  // Re-render whatever is mounted the moment the locale lands.
  function useLocale() {
    var React = Api.React;
    var layoutEffect = React.useLayoutEffect || React.useEffect;
    var bumpState = React.useState(0);
    var seen = React.useRef(_locale);
    layoutEffect(function () {
      function bump() { bumpState[1](function (n) { return n + 1; }); }
      _localeSubs.push(bump);
      if (seen.current !== _locale) { seen.current = _locale; bump(); }
      return function () {
        var i = _localeSubs.indexOf(bump);
        if (i >= 0) _localeSubs.splice(i, 1);
      };
    }, []);
    return _locale;
  }

  // ─── GraphQL ────────────────────────────────────────────────────────────
  // Stash 挂在反代子路径（如 https://host/stash/）时，页面会被改写 <base href>；
  // 根绝对路径会绕过它打到域名根，所以内部 URL 一律经这里解析。
  function appUrl(path) {
    var p = String(path == null ? "" : path);
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(p) ||
      p.indexOf("data:") === 0 || p.indexOf("blob:") === 0) return p;
    try {
      var base = new URL(document.baseURI || (location.origin + "/"));
      var prefix = base.pathname;                 // "/" 或 "/stash/"
      // Stash 自己返回的媒体路径已经带上反代前缀（BaseURL 中间件加的），别再套一次
      if (prefix.length > 1 && p.charAt(0) === "/" &&
        (p + "/").indexOf(prefix) === 0) return p;
      return new URL(p.replace(/^\/+/, ""), base).toString();
    } catch (e) { return p; }
  }

  function callGQL(query, variables) {
    return fetch(appUrl("/graphql"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query, variables: variables || {} }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.errors && d.errors.length) throw new Error(d.errors[0].message || "GraphQL error");
      return d.data;
    });
  }

  function op(args) {
    var a = Object.assign({}, args, { lang: isZh() ? "zh" : "en" });
    return callGQL("mutation($id:ID!,$a:Map!){runPluginOperation(plugin_id:$id,args:$a)}",
      { id: PLUGIN_ID, a: a })
      .then(function (d) { return d.runPluginOperation; });
  }

  // Every visit to another Stash page unmounts this component, so a fresh
  // fetch made the plugin look like it reloads from zero every time. The last
  // answer is kept here and painted immediately on the way back, then
  // refreshed in the background.
  // 光放内存还不够：F5 / 直接从别的页面进来时内存是空的，而每次 op 都要 Stash
  // 新起一个 Python 子进程（实测 0.4~1.1 秒），所以首屏必然先看到「加载中」。
  // 这里顺手把答案落一份到 localStorage，下次开机先用旧值画，再后台刷新。
  var CACHE_KEY = "sb.cache.v1";
  var CACHE_MAX = 380 * 1024;
  var CACHE = { self: null, cap: null, prog: [], conn: null, ctrl: null, rules: null, at: 0 };
  (function hydrateCache() {
    try {
      var raw = window.localStorage.getItem(CACHE_KEY);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (!o || typeof o !== "object") return;
      ["self", "cap", "prog", "conn", "ctrl", "rules"].forEach(function (k) {
        if (o[k] !== undefined && o[k] !== null) CACHE[k] = o[k];
      });
      CACHE.at = Number(o.at) || 0;
    } catch (e) { /* 坏数据 / 隐私模式：当没缓存 */ }
  })();
  function remember(key, value) {
    CACHE[key] = value;
    CACHE.at = Date.now();
    try {
      var raw = JSON.stringify({
        self: CACHE.self, cap: CACHE.cap, prog: CACHE.prog,
        conn: CACHE.conn, ctrl: CACHE.ctrl, rules: CACHE.rules, at: CACHE.at,
      });
      if (raw && raw.length <= CACHE_MAX) window.localStorage.setItem(CACHE_KEY, raw);
    } catch (e) { /* 超配额或隐私模式：静默放弃，下一次还是走网络 */ }
  }

  // 导航角标：优先级 有结果 → 下载中 → 已完成(增量) → 待处理，颜色跟着选中
  // 的那一组走。导航在任何页面都渲染，所以先画上一次的答案，再由页面（数据
  // 到手时）或一次只读 state 的请求更新。
  var NAV_C_KEY = "sb.navCnt.v1";
  var NAV = {
    c: (function () {
      var zero = { found: 0, active: 0, done: 0, pending: 0 };
      try {
        var o = JSON.parse(window.localStorage.getItem(NAV_C_KEY) || "null");
        if (!o || typeof o !== "object") return zero;
        var c = {};
        ["found", "ready", "active", "done", "pending"].forEach(function (k) {
          c[k] = Math.max(0, Number(o[k]) || 0);
        });
        return c;
      } catch (e) { return zero; }
    })(),
    evt: "sb:nav-count", badgeEvt: "sb:nav-badge", asked: false,
  };
  function navCount(c) {
    if (typeof c === "number") c = { found: c };
    NAV.c = {
      found: Math.max(0, Number(c && c.found) || 0),
      ready: Math.max(0, Number(c && c.ready) || 0),
      active: Math.max(0, Number(c && c.active) || 0),
      done: Math.max(0, Number(c && c.done) || 0),
      pending: Math.max(0, Number(c && c.pending) || 0),
    };
    // 落一份旧值：整页重开时导航条首帧就能画出数字，不用等 badge 那个子进程
    try {
      window.localStorage.setItem(NAV_C_KEY, JSON.stringify(NAV.c));
    } catch (e) { /* 隐私模式 */ }
    try {
      window.dispatchEvent(new CustomEvent(NAV.evt, { detail: NAV.c }));
    } catch (e) { /* 老浏览器没有 CustomEvent，下一次渲染照样能拿到 NAV.c */ }
  }

  // ── 浏览器侧偏好：导航角标、版本号、统计栏、已完成增量 ─────────────
  // 全是展示偏好，存 localStorage 而不是插件配置；导航条在任何页面都渲染，
  // 同步读取才能避免首屏闪一下再消失。
  var UI_EVT = "sb:ui-pref";
  var NAV_BADGE_KEY = "sb.navBadge";
  var DONE_SEEN_KEY = "sb.doneSeen";
  var PARK_SEEN_KEY = "sb.parkSeen";
  function prefOn(key, def) {
    try {
      var v = window.localStorage.getItem(key);
      return v === null ? def : v !== "0";
    } catch (e) { return def; }
  }
  function prefSet(key, on) { prefPut(key, on ? "1" : "0"); }
  function prefPut(key, val) {
    try { window.localStorage.setItem(key, val); } catch (e) { /* 隐私模式 */ }
    try { window.dispatchEvent(new CustomEvent(UI_EVT)); } catch (e) { /* 同上 */ }
  }
  // 多选一的偏好：存储里可能是老值或被手改坏的值，读出来先对一遍白名单
  function prefPick(key, def, allowed) {
    try {
      var v = window.localStorage.getItem(key);
      return allowed.indexOf(v) >= 0 ? v : def;
    } catch (e) { return def; }
  }
  function navBadgeOn() { return prefOn(NAV_BADGE_KEY, true); }
  function showVerOn() { return prefOn("sb.showVer", true); }
  function showStatsOn() { return prefOn("sb.showStats", true); }
  // 封面动画：dim = 变暗（老行为），none = 禁用，zoom = 画面在框内放大
  function coverFx() { return prefPick("sb.coverFx", "dim", ["dim", "none", "zoom"]); }
  // 封面比例：16:9 是插件原来的固定值，也是截图的比例
  function coverRatio() { return prefPick("sb.coverRatio", "16x9", ["16x9", "3x2", "4x3"]); }
  function setNavBadge(on) {
    prefSet(NAV_BADGE_KEY, on);
    // 导航项不在页面组件树里，单独发事件让它重渲染。不能复用 nav-count：
    // 数字没变时 setState 同一个值会被 React 跳过。
    try { window.dispatchEvent(new CustomEvent(NAV.badgeEvt)); } catch (e) { /* 同上 */ }
  }

  // 增量计数（已完成 / 搁置共用）：上次看过这个 tab 之后又多了几条。
  // 第一次读取时把当前数量记为基线，升级上来的老用户不会一次看到一大串「+N」。
  function seenOf(key) {
    try {
      var v = window.localStorage.getItem(key);
      return v === null ? null : Math.max(0, Number(v) || 0);
    } catch (e) { return null; }
  }
  function markSeen(key, n) {
    var v = Math.max(0, Number(n) || 0);
    try { window.localStorage.setItem(key, String(v)); } catch (e) { /* 隐私模式 */ }
    try { window.dispatchEvent(new CustomEvent(NAV.badgeEvt)); } catch (e) { /* 同上 */ }
  }
  function incSince(key, n) {
    var seen = seenOf(key);
    if (seen === null) { markSeen(key, n); return 0; }
    return Math.max(0, (Number(n) || 0) - seen);
  }
  function doneInc(n) { return incSince(DONE_SEEN_KEY, n); }
  function parkInc(n) { return incSince(PARK_SEEN_KEY, n); }
  function markDoneSeen(n) { markSeen(DONE_SEEN_KEY, n); }
  function markParkSeen(n) { markSeen(PARK_SEEN_KEY, n); }

  // 导航角标：先看有结果，再看下载中，再看已完成增量，最后是待处理。
  // 数字对应的底色由调用方按 tone 上色（gr/cy/bl/ye）。
  function pickBadge(c) {
    if (!c) return null;
    if (c.found > 0) return { n: c.found, tone: "gr" };
    // 下完待入库的排在还在下的前面：卡在那里的才是要人动手的
    if (c.ready > 0) return { n: c.ready, tone: "bl" };
    if (c.active > 0) return { n: c.active, tone: "cy" };
    var inc = doneInc(c.done || 0);
    if (inc > 0) return { n: inc, tone: "bl", plus: true };
    if (c.pending > 0) return { n: c.pending, tone: "ye" };
    return null;
  }

  // 设置页里的开关行。用组件自己的 state 兜住勾选状态，localStorage 只是持久层。
  function NavBadgeToggle() {
    var React = Api.React;
    var on = React.useState(navBadgeOn());
    return React.createElement("label", { className: "sb-toggle sb-toggle--switch" },
      React.createElement("span", { className: "sb-toggle-text" },
        React.createElement("b", null, tc("导航栏数字角标", "Navigation count badge")),
        React.createElement("span", { className: "sb-meta" },
          tc("关闭后不再显示导航栏数字", "Hides the number in the navigation when off"))),
      React.createElement("span", { className: "sb-switch" },
        React.createElement("input", {
          type: "checkbox", checked: on[0],
          onChange: function (e) { setNavBadge(e.target.checked); on[1](e.target.checked); },
        }),
        React.createElement("i", { "aria-hidden": "true" })));
  }

  function PrefSwitch(props) {
    var React = Api.React;
    var on = React.useState(props.get());
    return React.createElement("label", { className: "sb-toggle sb-toggle--switch" },
      React.createElement("span", { className: "sb-toggle-text" },
        React.createElement("b", null, props.title),
        React.createElement("span", { className: "sb-meta" }, props.hint)),
      React.createElement("span", { className: "sb-switch" },
        React.createElement("input", {
          type: "checkbox", checked: on[0],
          onChange: function (e) { props.set(e.target.checked); on[1](e.target.checked); },
        }),
        React.createElement("i", { "aria-hidden": "true" })));
  }

  // qB takes a few seconds to report a new run state, so a progress read that
  // lands in between used to repaint the old label -- a click on pause looked
  // ignored until the page was refreshed. Hold the intended state per scene
  // until qB agrees, or until this window runs out.
  var PENDING = {};

  // 主题跟随：强调色、确定绿、六个语义色、弹窗实底、角标投影，全部采样后
  // 写到 :root；中性面（描边 / 叠层 / 文字）是半透明量与两套中性色，留在 CSS。
  //
  // 不能读主题变量：Sticky 的 --accent: #f97316 自己标着 "not used yet"，
  // 页面上真正的强调色是它那颗「白底深字」的主按钮（components.css）。
  // 所以塞一颗探针照原生结构画一遍，读回来的是页面此刻真实生效的颜色；
  // 换主题、换配色，采样值跟着变，插件里没有「默认 / Refract / Sticky 分支」。
  // 同 stashDiscover 的 suiteTheme()，只是产出的令牌少得多。
  var sbTheme = (function () {
    var DARK_BG = "#202b33";       // 没主题时的 Stash 默认底

    function parse(s) {
      if (!s) return null;
      s = String(s).trim();
      var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
      if (m) {
        var hx = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
        return {
          r: parseInt(hx.slice(0, 2), 16), g: parseInt(hx.slice(2, 4), 16),
          b: parseInt(hx.slice(4, 6), 16), a: 1,
        };
      }
      m = /^rgba?\(([^)]+)\)$/i.exec(s);
      if (!m) return null;
      var p = m[1].split(",").map(function (x) { return parseFloat(x); });
      if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return null;
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 && !isNaN(p[3]) ? p[3] : 1 };
    }
    // 半透明色叠到不透明底上。主题的卡片底常是 rgba(255,255,255,.04)，
    // 不叠就当成纯白算，对比度与反相判定全错
    function over(fg, bg) {
      if (!fg) return bg || parse(DARK_BG);
      if (!bg) bg = parse(DARK_BG);
      var a = fg.a == null ? 1 : fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a), a: 1,
      };
    }
    function chan(v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
    function lum(c) { return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b); }
    // 彩度：灰阶主题与「带色」主题的判别用，0 是纯灰
    function chroma(c) {
      var mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b);
      return (mx - mn) / 255;
    }
    // 饱和度（0–1，相对最大值）：判「白纸片」用，和 chroma 不是一回事——
    // 淡粉 #f4c2c2 饱和度不低但彩度也低，只看彩度会把纸片当成带色块
    function sat(c) {
      var mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b);
      return mx ? (mx - mn) / mx : 0;
    }
    function contrast(x, y) {
      var a = lum(x), b = lum(y);
      if (b > a) { var t = a; a = b; b = t; }
      return (a + 0.05) / (b + 0.05);
    }
    function mix(x, y, t) {
      return { r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t, a: 1 };
    }
    function hex(c) {
      function q(v) {
        v = Math.max(0, Math.min(255, Math.round(v)));
        return (v < 16 ? "0" : "") + v.toString(16);
      }
      return "#" + q(c.r) + q(c.g) + q(c.b);
    }
    function triple(c) { return Math.round(c.r) + ", " + Math.round(c.g) + ", " + Math.round(c.b); }
    // 朝白（暗页面）/ 朝黑（亮页面）挪，直到对每个底都够对比度
    function fit(c, against, ratio, dark) {
      var target = parse(dark ? "#ffffff" : "#000000"), out = c, i = 0;
      while (i++ < 25 && against.some(function (x) { return contrast(out, x) < ratio; })) {
        out = mix(out, target, 0.04);
      }
      return out;
    }
    // 实底上的字：白/深二者取对比高的那个
    function onColour(fill) {
      var white = parse("#ffffff"), ink = parse("#16150f");
      return contrast(white, fill) >= contrast(ink, fill) ? white : ink;
    }

    // 六个语义色：Flexoki 双值（暗 / 亮各一套）。刻意不跟主题的 --accent 走——
    // 红黄青蓝紫品红表达的是状态，不是品牌色；但亮度要按页面底色 fit，
    // 否则主题换了底色（近黑 / 亮玻璃）这些色会糊掉。fit 只往上抬，五个
    // 主流主题的下沉量都是 0，所以默认观感不变。
    var HUES = {
      re: ["#e8705f", "#af3029"],
      ye: ["#dfb431", "#ad8301"],
      cy: ["#5abdac", "#24837b"],
      bl: ["#66a0c8", "#205ea6"],
      pu: ["#a699d0", "#5e409d"],
      ma: ["#e47da8", "#a02f6f"],
    };
    // 三种形态都要：本色、rgb 三元组（rgba(var(--sb-re-rgb), .16) 这类半透明底）、
    // 铺在实底上的字（角标里的白或墨）。against 为空时不做 fit（首帧兜底）。
    // 只给真铺实底的四档（青 / 蓝 / 黄，绿在主表里单独出；角标在用）出 `-on`：
    // 红紫品红没有实底用法，多产一个就是没人消费的死令牌（theme-follow.md 的
    // EMIT 纪律）。
    var ON_TONES = { ye: 1, cy: 1, bl: 1 };
    function hueTokens(dark, against) {
      var out = {};
      Object.keys(HUES).forEach(function (k) {
        var c = parse(HUES[k][dark ? 0 : 1]);
        if (against && against.length) c = fit(c, against, 3, dark);
        out["--sb-" + k] = hex(c);
        out["--sb-" + k + "-rgb"] = triple(c);
        if (ON_TONES[k]) out["--sb-" + k + "-on"] = hex(onColour(c));
      });
      return out;
    }
    // 阴影强度：与 stashDiscover 的 --sx-k 同口径（暗 1 / 亮 .3）。CSS 里拿它
    // 去乘 alpha：`rgba(0,0,0,calc(.5 * var(--sb-k)))`。亮底上 55% 的黑会把
    // 15px 的小圆压成一圈脏边。
    function shadowK(dark) {
      return dark ? "1" : "0.3";
    }

    // 明暗两套中性面。CSS 里的 :root 兜底写的是 light-dark()，但 light-dark()
    // 在自定义属性里是按**取用元素**的 color-scheme 求值的：挂着 body 的弹窗、
    // 导航栏角标不在 .sb-page 里，会取到另一套值。所以这里按采样出的 dark
    // 直接给出字面值，写完就是全页唯一口径。
    function neutrals(dark) {
      return {
        "--sb-line": dark ? "rgba(255, 255, 255, .13)" : "rgba(0, 0, 0, .15)",
        "--sb-line-soft": dark ? "rgba(255, 255, 255, .07)" : "rgba(0, 0, 0, .08)",
        "--sb-raise": dark ? "rgba(255, 255, 255, .05)" : "rgba(255, 255, 255, .68)",
        "--sb-sink": dark ? "rgba(0, 0, 0, .26)" : "rgba(0, 0, 0, .055)",
        "--sb-hover": dark ? "rgba(255, 255, 255, .08)" : "rgba(0, 0, 0, .05)",
        "--sb-tx": dark ? "#c9c7c0" : "#45433e",
        "--sb-hi": dark ? "#eceae1" : "#100f0f",
        "--sb-tx2": dark ? "#97958d" : "#78766f",
        "--sb-tx3": dark ? "#6d6b63" : "#a3a199",
      };
    }

    // 采样：探针照原生结构（卡片 / 主按钮 / 成功按钮 / 成功文字）画一遍，
    // 主题的规则只认这些类名，探针不进布局、不抢焦点，读完即拆
    function sample() {
      var doc = document.documentElement;
      var cs = getComputedStyle(doc);
      var bg = parse(cs.backgroundColor);
      if (!bg || bg.a < 0.999) bg = over(bg, parse(getComputedStyle(document.body).backgroundColor));
      bg = over(bg, parse(DARK_BG));
      var dark = lum(bg) < 0.22;

      var host = document.createElement("div");
      host.setAttribute("aria-hidden", "true");
      host.style.cssText = "position:fixed;left:-9999px;top:0;width:20px;height:20px;" +
        "opacity:0;pointer-events:none;z-index:-1;overflow:hidden";
      host.innerHTML =
        '<div class="scene-card card"><div class="card"><span class="text-muted">x</span>' +
        '<span class="text-success">x</span></div></div>' +
        '<button type="button" class="btn btn-primary">x</button>' +
        '<button type="button" class="btn btn-success">x</button>';
      document.body.appendChild(host);

      var out = {
        "--sb-or": dark ? "#ec8b49" : "#bc5215",
        "--sb-or-rgb": dark ? "236, 139, 73" : "188, 82, 21",
        "--sb-or-d": dark ? "#bd6f3a" : "#a04010",
        "--sb-on": dark ? "#16150f" : "#fffcf0",
        "--sb-gr": dark ? "#a9ba5a" : "#66800b",
        "--sb-gr-rgb": dark ? "169, 186, 90" : "102, 128, 11",
        "--sb-gr-on": dark ? "#16150f" : "#fffcf0",
        "--sb-opt-bg": dark ? "#1e1d1b" : "#fffdf7",
        "--sb-opt-fg": dark ? "#e6e4d9" : "#100f0f",
        "--sb-well": dark ? "#100809" : "#f4f2ea",
        // 采样失败时保留的字面值：暗页面几乎白、亮页面几乎黑，与兜底的
        // light-dark() 同值，首帧观感一致
        "--sb-tx-strong": dark ? "#f6f4ed" : "#131110",
        "--sb-k": shadowK(dark),
      };
      var n0 = neutrals(dark);
      Object.keys(n0).forEach(function (k) { out[k] = n0[k]; });
      var hues = hueTokens(dark, null);
      Object.keys(hues).forEach(function (k) { out[k] = hues[k]; });
      try {
        var sceneBg = parse(getComputedStyle(host.querySelector(".scene-card")).backgroundColor);
        var cardBg = parse(getComputedStyle(host.querySelector(".card")).backgroundColor);
        var pBgRaw = parse(getComputedStyle(host.querySelector(".btn-primary")).backgroundColor);
        var pBd = parse(getComputedStyle(host.querySelector(".btn-primary")).borderTopColor);
        var pBg = over(pBgRaw, bg);
        var pFg = parse(getComputedStyle(host.querySelector(".btn-primary")).color);
        var sBg = parse(getComputedStyle(host.querySelector(".btn-success")).backgroundColor);
        var sFg = parse(getComputedStyle(host.querySelector(".text-success")).color);
        // 自定义属性从探针上读：继承链会一路上溯到 body 与 html，主题把 --accent
        // 这类令牌挂在 body 上（Refract）也是读得到的，直接读 html 会读空
        var tcs = getComputedStyle(host);
        function tok(name) { var v = tcs.getPropertyValue(name); return v && v.trim() ? parse(v) : null; }
        var solid = tok("--surface-solid");
        var txt = tok("--text") || parse(getComputedStyle(document.body).color) || null;

        // 面：主题的卡片是「半透明白铺在页面上」，先叠到底色；没有主题时
        // .scene-card 透明，退回 .card 的实色
        var surface = sceneBg && sceneBg.a > 0.001 ? over(sceneBg, bg) : over(cardBg, bg);

        // 强调色：三条取法，按「这条主题到底画出了什么」排优先级。
        //  1) 反相按钮：暗页面上的白纸片（lum ≥ .62、饱和度 < .3）——底色本身就是
        //     强调色，字是页面色。判据与 stashDiscover 一致：只看纸片，彩色实心按钮
        //     不算反相（否则一只浅黄按钮会被当成「白纸」，字色跟着错）。
        //  2) 玻璃主题：主按钮是「淡色块 + 亮色字」（Refract 的 rgba(accent,.12)），
        //     底叠到页面上只剩灰，改从令牌 / 描边 / 字色里取第一个带彩的。
        //  3) 其余实心按钮：--accent 若带彩且读得清就用它，否则就是按钮底色。
        var acc, on = null;
        var tinted = !!(pBgRaw && pBgRaw.a < 0.6);
        if (lum(bg) < 0.4 && lum(pBg) >= 0.62 && sat(pBg) < 0.3) {
          acc = pBg; on = pFg;
        } else if (tinted) {
          var cands = [tok("--accent"), tok("--accent-bright"), tok("--accent-ink"), pBd, pFg];
          for (var ci = 0; ci < cands.length; ci++) {
            var cand = cands[ci];
            if (cand && cand.a > 0.5 && chroma(cand) >= 0.15 && contrast(cand, bg) >= 1.8) {
              acc = cand; break;
            }
          }
          if (!acc) acc = pBg;
        } else {
          var v = tok("--accent");
          acc = v && v.a > 0.5 && chroma(v) >= 0.15 && contrast(v, bg) >= 1.6 ? v : pBg;
        }
        acc = fit(acc, [surface, bg], 3, dark);
        // 黑色系主题会把主按钮做成黑块，亮度太低就保留原来的橙
        if (lum(acc) < 0.09) acc = parse(dark ? "#ec8b49" : "#bc5215");
        if (!on || contrast(on, acc) < 3) {
          // 原生 .btn-primary 就是白字；白字掉到 3:1 以下（浅黄 / 浅青这类强调色）
          // 才换深墨，且要真比白字更清楚才换（stashDiscover 的 acc-tx 口径）
          var white = parse("#ffffff"), inkC = onColour(acc);
          on = contrast(white, acc) >= 3 ? white
            : (contrast(inkC, acc) >= contrast(white, acc) ? inkC : white);
        }
        var accD = mix(acc, parse("#000000"), dark ? 0.2 : 0.14);

        // 确定绿：主题若定义了成功色就跟它（Sticky 没定义，取到的是页面
        // 自己用的 Bootstrap 绿），没得取才用原来的橄榄绿
        var gr = sBg && sBg.a > 0.5 ? sBg : (sFg || parse(dark ? "#a9ba5a" : "#66800b"));
        gr = fit(gr, [surface, bg], 3, dark);

        // 弹窗 / 多选条的实底：按 stashDiscover 的取值位置——就用采到的卡片面
        // （`.scene-card.card` 的半透明底先叠到页面底上，拿不到再退回 `.card`）。
        // 但面比页面亮一档就不用了，直接吃页面底色：Stash 默认主题的面是
        // #30404d、页面底 #202b33，拿面当弹窗底会明显发亮，用底更干净。
        // 阈值取 1.1 而不是 1.35：抬升玻璃主题（Refract / StashUI / Sticky）的
        // 卡片面就是对页底做了一层提亮，弹窗壳不该跟着这一层走。
        var optBg = surface;
        var optRatio = contrast(optBg, bg);
        if (optRatio > 1.1) optBg = bg;
        else if (optRatio < 1.04 || optRatio > 3) optBg = mix(bg, txt || onColour(bg), 0.07);
        // 「种子块」这类凹进去的块：同一个面再压深一档（暗色混 30% 黑，亮色 5%）
        var well = mix(surface, parse("#000000"), dark ? 0.3 : 0.05);
        var optFg = txt || onColour(optBg);
        if (contrast(optFg, optBg) < 4.5) optFg = onColour(optBg);

        var h2 = hueTokens(dark, [surface, bg]);
        var n2 = neutrals(dark);
        // 标题级文字（卡片标题 / 列表标题 / 最佳种子 / 弹窗里的最佳选择）：
        // 在**采到的主题正文色**上再提一档。原来这四处用的是 neutrals() 里写死的
        // #c9c7c0，遇到正文接近纯白的主题（Stash 默认就是 #f5f8fa）就明显发灰，
        // 也就是「卡片标题雾蒙蒙」。取不到主题正文才退回中性 tx；提一档后再对
        // [卡片面, 种子块] 拉够 7:1（标题档，比正文的 4.5 高一档）。fit 只朝白
        // （暗）/ 朝黑（亮）单向抬，够对比就一步不动。
        var strong = fit(
          mix(txt || parse(n2["--sb-tx"]), parse(dark ? "#ffffff" : "#000000"), 0.18),
          [surface, well], 7, dark);
        out = {
          "--sb-or": hex(acc), "--sb-or-rgb": triple(acc), "--sb-or-d": hex(accD),
          "--sb-on": hex(on),
          "--sb-gr": hex(gr), "--sb-gr-rgb": triple(gr), "--sb-gr-on": hex(onColour(gr)),
          "--sb-opt-bg": hex(optBg), "--sb-opt-fg": hex(optFg),
          "--sb-well": hex(well),
          "--sb-tx-strong": hex(strong),
          "--sb-k": shadowK(dark),
        };
        Object.keys(h2).forEach(function (k) { out[k] = h2[k]; });
        Object.keys(n2).forEach(function (k) { out[k] = n2[k]; });
      } catch (e) {
        // 采样失败就保留上面那套静态值：没主题的页面上观感与改造前一致
      } finally {
        host.remove();
      }
      return { tokens: out, dark: dark };
    }

    var last = "", started = false, timer = 0;
    function apply() {
      if (!document.body) return;
      var r = sample();
      var t = r.tokens;
      // 明暗属性给 CSS 用（color-scheme、X 按钮反色）；换主题时不用等 React
      // 重渲染，属性一变样式立刻跟。
      try {
        document.documentElement.setAttribute("data-sb-mode", r.dark ? "dark" : "light");
      } catch (e) { /* 极老的引擎 */ }
      var key = JSON.stringify(t);
      if (key === last) return;
      last = key;
      var st = document.documentElement.style;
      Object.keys(t).forEach(function (k) { st.setProperty(k, t[k]); });
    }
    function soon() { clearTimeout(timer); timer = setTimeout(apply, 120); }
    function start() {
      if (started || !document.body) return;
      started = true;
      apply();
      var mo = new MutationObserver(soon);
      // 主题靠 class 切配色，靠后塞 <style> 生效：两头都要看
      mo.observe(document.documentElement, {
        attributes: true, attributeFilter: ["class", "style", "data-theme", "data-bs-theme"],
      });
      mo.observe(document.body, {
        attributes: true, attributeFilter: ["class", "style", "data-theme", "data-bs-theme"],
      });
      if (document.head) {
        mo.observe(document.head, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ["href", "media", "disabled"],
        });
      }
      try {
        var mq = window.matchMedia("(prefers-color-scheme: dark)");
        if (mq.addEventListener) mq.addEventListener("change", soon);
        else if (mq.addListener) mq.addListener(soon);
      } catch (e) { /* 老引擎没有 matchMedia */ }
      // 主题常在页面挂载后才把样式塞进 head，补两次采样
      setTimeout(apply, 800);
      setTimeout(apply, 2000);
    }
    return { start: start };
  })();

  // ─── helpers ────────────────────────────────────────────────────────────
  function humanSize(n) {
    var v = Number(n) || 0, u = ["B", "KB", "MB", "GB", "TB"], i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? Math.round(v) : v.toFixed(1)) + u[i];
  }
  function pct(v) { return Math.round((Number(v) || 0) * 100); }
  function etaText(s) {
    var v = Number(s) || 0;
    if (!v || v >= 8640000) return "—";
    if (v < 60) return v + "s";
    if (v < 3600) return Math.round(v / 60) + "m";
    return Math.round(v / 3600) + "h";
  }
    function agoText(s) {
      var v = Number(s) || 0;
      if (v < 0) return "—";
      if (v < 90) return v + "s";
      if (v < 3600) return Math.round(v / 60) + "m";
      return Math.round(v / 3600) + "h";
    }
  // qB reports pausedDL/stoppedDL on 5.x and pausedDL on 4.x.
  function isPaused(state) { return /paused|stopped/i.test(state || ""); }

  // ─── icons ──────────────────────────────────────────────────────────────
  // 内联 SVG（16×16，stroke 1.6，currentColor）而不是 FontAwesome：这套构建里
  // 图标不保证齐，缺一个就是一块空白。所有图标共用一套线宽，视觉才对得齐。
  var ICONS = {
    search: '<circle cx="7" cy="7" r="4.2"/><path d="M10.3 10.3 13.6 13.6"/>',
    download: '<path d="M8 2.6v7.2M4.9 6.9 8 10l3.1-3.1M2.8 13h10.4"/>',
    clock: '<circle cx="8" cy="8" r="5.4"/><path d="M8 4.9V8l2.2 1.5"/>',
    check: '<path d="M3 8.6l3.2 3.1L13 4.9"/>',
    alert: '<path d="M8 2.8 14 13H2z"/><path d="M8 6.6v3.1M8 11.5v.1"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
    ban: '<circle cx="8" cy="8" r="5.4"/><path d="M4.4 11.6 11.6 4.4"/>',
    // 锁：手动移除过下载、恢复后也不会被自动推送
    lock: '<rect x="3.4" y="6.9" width="9.2" height="6.2" rx="1.4"/><path d="M5.5 6.9V5.1a2.5 2.5 0 0 1 5 0v1.8"/>',
    pause: '<path d="M5.8 3.6v8.8M10.2 3.6v8.8"/>',
    play: '<path d="M5.4 3.4 12.4 8l-7 4.6z"/>',
    trash: '<path d="M3.2 4.6h9.6M6.3 4.6V3.1h3.4v1.5M4.8 4.6l.6 8.4h5.2l.6-8.4"/>',
    // 扫帚：插件层面的「删掉这条记录」（场景文件已经存在，插件不再管它）。
    // 自绘实心图，16 网格：短柄 + 宽扁刷头，刷头用 evenodd 开了三道缝当刷毛，
    // 这样 14px 下不会看成一枝笔
    broom: { vb: "0 0 16 16", d: "M7.0 1.2H9.0V6.9H7.0Z M4.5 6.9H11.5V8.3H4.5Z M4.2 8.3H11.8L12.9 14.2H3.1Z M5.8 8.9H6.8L6.7 13.3H5.9Z M9.2 8.9H10.2L10.1 13.3H9.3Z" },
    refresh: '<path d="M13.2 8a5.2 5.2 0 1 1-1.7-3.9M13.4 2.6v3h-3"/>',
    // 历史记录：一圈回拨 + 表针，用在「这条搁置是删掉哪个种子来的」
    history: '<path d="M3.2 8a4.9 4.9 0 1 0 1.5-3.5"/><path d="M3.4 2.6v2.4h2.4"/><path d="M8 5.6V8l2 1.3"/>',
    grid: '<rect x="2.6" y="2.6" width="4.6" height="4.6" rx="1"/><rect x="8.8" y="2.6" width="4.6" height="4.6" rx="1"/><rect x="2.6" y="8.8" width="4.6" height="4.6" rx="1"/><rect x="8.8" y="8.8" width="4.6" height="4.6" rx="1"/>',
    list: '<circle cx="3.4" cy="4.4" r=".9" fill="currentColor" stroke="none"/><circle cx="3.4" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="3.4" cy="11.6" r=".9" fill="currentColor" stroke="none"/><path d="M6.2 4.4h7.2M6.2 8h7.2M6.2 11.6h7.2"/>',
    // 三个点：这枚按钮后面是「更多工具」，不再只是筛选
    more: '<circle cx="3.7" cy="8" r="1.3" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none"/><circle cx="12.3" cy="8" r="1.3" fill="currentColor" stroke="none"/>',
    external: '<path d="M9.6 2.8h3.6v3.6M13.2 2.8 7.8 8.2M6 4.2H3v8.8h8.8V10"/>',
    chevron: '<path d="M4.6 6.2 8 9.6l3.4-3.4"/>',
    folder: '<path d="M2.6 4.2h4l1.2 1.6h5.6v6.4H2.6z"/>',
    magnet: '<path d="M4.2 3v4.4a3.8 3.8 0 0 0 7.6 0V3"/><path d="M4.2 6.6h2.6M9.2 6.6h2.6"/>',
    seed: '<circle cx="8" cy="8" r="5.4"/><path d="M8 11.2V5.4M5.5 7.9 8 5.4l2.5 2.5"/>',
    // 下载页专用两枚：剩余时间（沙漏）、日期（日历）。速度用现成的 download 箭头——
    // 自绘的表盘在 11px 下会被看成一个小拱形，不如箭头一眼就懂
    hourglass: '<path d="M4.3 2.6h7.4M4.3 13.4h7.4M5 2.6c0 3 3 3.5 3 5.4s-3 2.4-3 5.4M11 2.6c0 3-3 3.5-3 5.4s3 2.4 3 5.4"/>',
    calendar: '<rect x="2.7" y="3.7" width="10.6" height="9.6" rx="1.6"/><path d="M2.7 6.9h10.6M5.6 2.4v2.3M10.4 2.4v2.3"/>',
    // 心跳：一平一峰一平。11px 下比乌龟 / 插头都少好几笔，剪影才认得出来，
    // 语义是「这个任务没动静了」（无进度）
    heartbeat: '<path d="M1.6 8.4h3l2-5.2 3.1 10.4 2-5.2h2.7"/>',
    plus: '<path d="M8 4v8M4 8h8"/>',
    info: '<circle cx="8" cy="8" r="5.4"/><path d="M8 7.4v3.4M8 5.2v.1"/>',
    // 框里一支笔（stashDiscover 同款）：进多选，不是「已全选」
    edit: '<path d="M8.3 2H3.7a1.3 1.3 0 0 0-1.3 1.3v9.4a1.3 1.3 0 0 0 1.3 1.3h8.6a1.3 1.3 0 0 0 1.3-1.3V8.3"/><path d="M11.7 2.4l1.9 1.9-5.9 5.9-2.5.6.6-2.5z"/>',
    // 多选条上的「全选 / 取消全选」：空盒 ↔ 盒里打勾（stashDiscover 同语言）
    box: '<rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2"/>',
    boxcheck: '<rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9"/>',
    // 设置：文字按钮的替代，窄屏省一行宽度（外圈 + 芯 + 八枚齿，13px 下才像齿轮）
    gear: '<circle cx="8" cy="8" r="4.9"/><circle cx="8" cy="8" r="1.9"/><path d="M8 1.4v1.7M8 12.9v1.7M1.4 8h1.7M12.9 8h1.7M3.3 3.3l1.2 1.2M11.5 11.5l1.2 1.2M12.7 3.3l-1.2 1.2M4.5 11.5l-1.2 1.2"/>',
  };
  function ico(name, cls) {
    // 大部分是 16×16 的描边图；个别是外来的实心图形（自带 viewBox），
    // 声明成 { vb, d } 即可，描边属性只加在描边图上
    var def = ICONS[name];
    var wide = def && typeof def === "object";
    return Api.React.createElement("svg", {
      className: "sb-ico" + (wide ? " sb-ico--solid" : "") + (cls ? " " + cls : ""),
      viewBox: wide ? def.vb : "0 0 16 16", fill: wide ? "currentColor" : "none",
      stroke: wide ? "none" : "currentColor",
      strokeWidth: wide ? 0 : 1.6, strokeLinecap: "round", strokeLinejoin: "round",
      "aria-hidden": "true",
      dangerouslySetInnerHTML: {
        __html: wide ? '<path fill-rule="evenodd" d="' + def.d + '"/>' : (def || ""),
      },
    });
  }

  // 点遮罩关闭的防误触：click 的 target 是按下与松开的最近公共祖先，从弹窗内
  // 按住拖到遮罩上松手时 target 就是遮罩，只判 e.target === 遮罩会误关。要求：
  // 按下时就在遮罩本身、位移 < 8px、且不是长按（> 700ms）才关。
  function ModalBack(props) {
    var React = Api.React;
    var down = React.useRef(null);
    return React.createElement("div", {
      className: "sb-modal-back",
      onPointerDown: function (e) {
        down.current = {
          on: e.target === e.currentTarget,
          x: e.clientX, y: e.clientY, t: Date.now(),
        };
      },
      onClick: function (e) {
        var d = down.current;
        down.current = null;
        if (e.detail === 0 || !d || !d.on) return;          // 键盘 / 脚本触发
        if (e.target !== e.currentTarget) return;
        if (Math.abs(e.clientX - d.x) > 8 || Math.abs(e.clientY - d.y) > 8) return;
        if (Date.now() - d.t > 700) return;                 // 长按选词后松手
        if (props.onClose) props.onClose();
      },
    }, props.children);
  }

  // ─── 状态 → 图标 / 语义色 / 文案（唯一来源）───────────────────────────────
  // 页面里任何“这东西现在什么状态”都从这里取，别处不再各写一套配色。
  var SMETA = {
    captured: { hue: "tx3", icon: "clock", zh: "待搜索", en: "New" },
    searching: { hue: "bl", icon: "search", zh: "搜索中", en: "Searching" },
    matched: { hue: "gr", icon: "check", zh: "有结果", en: "Found" },
    low_confidence: { hue: "ye", icon: "alert", zh: "需确认", en: "Check" },
    no_result: { hue: "tx3", icon: "search", zh: "无结果", en: "No result" },
    pushed: { hue: "cy", icon: "download", zh: "下载中", en: "Downloading" },
    downloaded: { hue: "bl", icon: "download", zh: "待入库", en: "Ready" },
    importing: { hue: "cy", icon: "refresh", zh: "入库中", en: "Importing" },
    imported: { hue: "gr", icon: "check", zh: "已入库", en: "In library" },
    missing: { hue: "re", icon: "x", zh: "任务丢失", en: "Lost" },
    ignored: { hue: "tx3", icon: "ban", zh: "搁置", en: "Parked" },
  };
  function metaOf(st) { return SMETA[st] || SMETA.captured; }
  function statusLabel(s) { var m = metaOf(s); return isZh() ? m.zh : m.en; }
  function statusPill(st) {
    var m = metaOf(st);
    return Api.React.createElement("span", { className: "sb-pill is-h-" + m.hue },
      ico(m.icon), statusLabel(st));
  }

  // 下载器自己的细分状态。这些**不开新分组**：它们都会自己往下走，多一个分组
  // 只会多一次「我的东西去哪了」的寻找；但它们是「为什么 0 B/s」的唯一线索，
  // 所以必须在卡片上说出来。分组仍然是 下载中 / 暂停 / 任务丢失。
  var DL_STATE = {
    queuedDL: ["cy", "clock", "排队中", "Queued"],
    forcedMetaDL: ["cy", "magnet", "取元数据", "Metadata"],
    metaDL: ["cy", "magnet", "取元数据", "Metadata"],
    checkingDL: ["tx2", "refresh", "校验中", "Checking"],
    checkingResumeData: ["tx2", "refresh", "校验中", "Checking"],
    allocating: ["tx2", "refresh", "准备中", "Allocating"],
    moving: ["tx2", "refresh", "移动中", "Moving"],
    stalledDL: ["or", "heartbeat", "无进度", "No progress"],
    error: ["re", "alert", "失败", "Failed"],
    missingFiles: ["re", "folder", "文件缺失", "Files missing"],
  };
  // 只有「失败」能一键重试：元数据超时靠 force start 重新抓，
  // 文件缺失重试没有意义（得重新下载）。
  function dlRetryable(p) { return p && p.state === "error"; }
  function pausedPill() {
    return Api.React.createElement("span", { className: "sb-pill is-h-ye" },
      ico("pause"), tc("已暂停", "Paused"));
  }
  // 下完但入库没成：这不是「下载」的问题，必须在卡片上说得比「已下载」更响
  function failPill() {
    return Api.React.createElement("span", { className: "sb-pill is-h-re" },
      ico("alert"), tc("入库失败", "Import failed"));
  }
  function dlStatePill(p) {
    // 磁力刚推、清单还没到：这时说「取元数据」不够，用户要知道判完才算数
    if (p && p.verify === "pending") {
      return Api.React.createElement("span", { className: "sb-pill is-h-cy" },
        ico("magnet"), tc("复核中", "Verifying"));
    }
    var m = DL_STATE[(p || {}).state];
    return m ? Api.React.createElement("span", { className: "sb-pill is-h-" + m[0] },
      ico(m[1]), tc(m[2], m[3])) : null;
  }

  var UNKNOWN_POLICY = {
    ask: function () { return tc("需人工确认", "Ask me"); },
    allow: function () { return tc("放行", "Allow"); },
    reject: function () { return tc("淘汰", "Reject"); },
  };

  // ─── page ───────────────────────────────────────────────────────────────
  function Page() {
    var React = Api.React;
    var h = React.createElement;
    var useState = React.useState, useEffect = React.useEffect, useCallback = React.useCallback;
    useLocale();

    var tabState = useState(function () {
      try {
        var t = window.localStorage.getItem("sb.tab") || "pending";
        // 「有结果」并进「待处理」之后，老浏览器里还存着 results
        return t === "results" ? "pending" : t;
      } catch (e) { return "pending"; }
    });
    var tab = tabState[0];
    // 入库页有三个视图：三组全显示 / 待入库+失败 / 只已关联。统计卡被关掉时
    // 没有切换入口，一律按「三组全显示」渲染，保证 tab 自己能承担全部操作。
    var dvState = useState("ready");
    var doneViewRaw = dvState[0], setDoneView = dvState[1];
    function doneView() { return showStatsOn() ? doneViewRaw : "ready"; }
    function switchDoneView(v) {
      if (tab !== "done") { switchTab("done"); setDoneView(v); }
      else { setDoneView(v); selOnState[1](false); selState[1]({}); }
      // 换视图等于换了一屏内容：窄屏「更多」面板跟着收起，不留上一屏的展开态
      toolsOpenState[1](false);
    }
    function switchTab(id) {
      // 进「搁置」就把增量基线推平：+N 在点开的这一下消失，不用等下一次重画
      if (id === "ignored" && ignored) markParkSeen(ignored.length);
      tabState[1](id);
      dvState[1]("ready");
      selOnState[1](false);
      selState[1]({});
      idxState[1]("");
      resState[1]("");
      toolsOpenState[1](false);
      try { window.localStorage.setItem("sb.tab", id); } catch (e) { /* private mode */ }
    }

    var selfState = useState(CACHE.self);
    var self = selfState[0], setSelf = selfState[1];
    // 补档方式：whisparr 时整条搜索/挑选链路交给 Whisparr，界面不出现候选与规则
    function isWsp() { return !!(self && self.pipeline === "whisparr"); }
    // 「qBittorrent / Motrix / Whisparr」会出现在连接行、确认框和头部版本号里
    function dlName() {
      if (isWsp()) return "Whisparr";
      return (self && self.downloader === "motrix") ? "Motrix" : "qBittorrent";
    }
    var capState = useState(CACHE.cap);
    var cap = capState[0], setCap = capState[1];
    var progState = useState(CACHE.prog || []);
    var prog = progState[0], setProg = progState[1];
    var connState = useState(CACHE.conn);
    var conn = connState[0], setConn = connState[1];
    var busyState = useState("");
    var busy = busyState[0], setBusy = busyState[1];
    // 批量入库是单个长请求，进度由后端写进 import_job.json，这里轮询显示。
    var ijobState = useState(null);
    var ijob = ijobState[0], setIjob = ijobState[1];
    var msgState = useState(null);
    var msg = msgState[0], setMsg = msgState[1];
    var detailState = useState("");
    var detailId = detailState[0], setDetailId = detailState[1];
    // 下载中的弹窗和场景详情弹窗是两件事：前者只有进度与下载操作。
    var dlState = useState("");
    var dlId = dlState[0], setDlId = dlState[1];
    // 窄屏的「更多」只留一个，就在工具条里：各 tab 自己的批量按钮、自动开关
    // 在正文里构建时顺手塞进这里，桌面端照旧留在原位。
    var MEXTRA = [];
    // 弹窗打开时锁住背后页面：滚轮与触摸会穿到下层，滚的是列表不是弹窗
    var modalOpen = !!detailId || !!dlId;
    useEffect(function () {
      if (!modalOpen) return;
      var de = document.documentElement, b = document.body;
      var o1 = de.style.overflow, o2 = b.style.overflow;
      de.style.overflow = "hidden";
      b.style.overflow = "hidden";
      return function () { de.style.overflow = o1; b.style.overflow = o2; };
    }, [modalOpen]);
    var viewState = useState(function () {
      try { return window.localStorage.getItem("sb.view") || "grid"; }
      catch (e) { return "grid"; }
    });
    var view = viewState[0], setView = viewState[1];
    function switchView(v) {
      viewState[1](v);
      try { window.localStorage.setItem("sb.view", v); } catch (e) { /* private mode */ }
    }
    var qState = useState("");
    var q = qState[0], setQ = qState[1];
    // 索引器 / 分辨率只作用于「有结果」：一张卡片就是一个场景，它值不值得留
    // 取决于它挑中的那条（最佳）资源，所以按最佳候选的物理属性筛。
    var idxState = useState("");
    var idx = idxState[0], setIdx = idxState[1];
    var resState = useState("");
    var res = resState[0], setRes = resState[1];
    // 多选：选中态只活在当前 tab 里，换 tab / 退出即清空
    var selOnState = useState(false);
    var selOn = selOnState[0], setSelOn = selOnState[1];
    var selState = useState({});
    var sel = selState[0], setSel = selState[1];
    var toolsOpenState = useState(false);
    var toolsOpen = toolsOpenState[0], setToolsOpen = toolsOpenState[1];
    // 当前这一屏能被选中的 id，由正文渲染时填入；全选只认它
    var VIS = [];
    // 全选的目标：**第一个未折叠、有卡片**的组。跨组全选会把「动作按钮」打成
    // 混选（混选时按设计一个按钮都不给），等于全选完什么也做不了，所以退一步
    // 只选一组：选完就能直接推送 / 入库 / 恢复。
    var SEL_ALL = [];

    function toggleSel(sid) {
      var k = String(sid);
      setSel(function (cur) {
        var next = Object.assign({}, cur);
        if (next[k]) delete next[k]; else next[k] = true;
        return next;
      });
    }
    function selIds() { return Object.keys(sel); }
    function exitSel() { setSelOn(false); setSel({}); }
    // 卡片与标题点了是进详情，多选时改成勾选 —— 一处判断，两个入口都走它
    function openOf(sid, opener) {
      return function () {
        if (selOn) { toggleSel(sid); return; }
        (opener || openDetail)(sid);
      };
    }
    var foldState = useState(function () {
      // 搁置页：两个组都默认展开
      return {};
    });
    var fold = foldState[0], setFold = foldState[1];
    // 详情弹窗里「已淘汰」是废条目，默认收起；换一个场景重新折回去
    var rejFoldState = useState(true);
    var rejFolded = rejFoldState[0], setRejFolded = rejFoldState[1];
    var brokenState = useState({});
    var shotBroken = brokenState[0], setShotBroken = brokenState[1];

    var draftState = useState(CACHE.rules ? CACHE.rules.rules : null);
    var draft = draftState[0], setDraft = draftState[1];
    var formState = useState(CACHE.rules ? parseForm(CACHE.rules.rules && CACHE.rules.rules.text) : null);
    var ruleForm = formState[0], setRuleForm = formState[1];
    var defaultsState = useState(CACHE.rules ? CACHE.rules.defaults : null);
    var defaults = defaultsState[0], setDefaults = defaultsState[1];
    var errState = useState(CACHE.rules ? (CACHE.rules.errors || []) : []);
    var ruleErrors = errState[0], setRuleErrors = errState[1];
    // 「保存规则」按不按得动看有没有改动：留一份后端原值来比（draft 会被就地改）
    var rulesSavedState = useState(CACHE.rules ? CACHE.rules.rules : null);
    var rulesSaved = rulesSavedState[0], setRulesSaved = rulesSavedState[1];
    // 两个偏好词表的输入框文本单独存：用户正打到一半的半截逗号不该被
    // 「数组 → 字符串」的重新格式化吃掉。落盘时统一转回数组。
    var sufTextState = useState(prefText((CACHE.rules && CACHE.rules.rules) || {}).suffix);
    var suffixText = sufTextState[0], setSuffixText = sufTextState[1];
    var adTextState = useState(prefText((CACHE.rules && CACHE.rules.rules) || {}).adFile);
    var adText = adTextState[0], setAdText = adTextState[1];
    // 规则整包换掉时（bootstrap / 重新拉取 / 保存回来）输入框文本跟着走。
    function applyRuleTexts(r) {
      var t = prefText(r || {});
      setSuffixText(t.suffix);
      setAdText(t.adFile);
    }
    var evalState = useState(null);
    var evalResult = evalState[0], setEvalResult = evalState[1];
    var evalBusyState = useState("");
    var evalBusy = evalBusyState[0], setEvalBusy = evalBusyState[1];
    var evalPickState = useState("");
    var evalPick = evalPickState[0], setEvalPick = evalPickState[1];

    // 取清单队列（K48）：搜索返回后清单由后台任务取，这里只存进度。
    // 键是 sceneId，值形如 {done, total, status}；状态是 "running" 时详情里
    // 显示进度条、并且不亮「最佳选择」（半份清单选出来的不算）。
    var pjState = useState({});
    var pj = pjState[0], setPj = pjState[1];
    var jobOnState = useState(false);
    var jobOn = jobOnState[0], setJobOn = jobOnState[1];

    var ctrlState = useState(CACHE.ctrl);
    var ctrl = ctrlState[0], setCtrl = ctrlState[1];
    // 草稿也要用旧值起手：否则设置页一进来自动化就是「加载中」，等 control 回来才画
    var ctrlDraftState = useState(CACHE.ctrl ? CACHE.ctrl.control : null);
    var ctrlDraft = ctrlDraftState[0], setCtrlDraft = ctrlDraftState[1];
    // 设置页的推送配置：yml 里那两项（Whisparr 质量档案 / 推送标签）从后端读，
    // 不走本机 localStorage —— Whisparr 是在后端加的片，档案必须后端也看得到
    var pushCfgState = useState(null);
    var pushCfg = pushCfgState[0], setPushCfg = pushCfgState[1];
    // bootstrap 只带本地那份设置（Whisparr 档案、qB 标签要连网）：这个标记
    // 记住「进设置页时还要补哪一口」，补完置 true，避免每次渲染重复请求
    var pushWarmState = useState(false);
    var pushWarm = pushWarmState[0], setPushWarm = pushWarmState[1];
    // bootstrap 还没回来时不要抢跑 settings / rules，否则挂载时会多发一次同样的读
    var bootState = useState(false);
    var booted = bootState[0], setBooted = bootState[1];
    // 「推送」面板和「自动化」一样走草稿 + 保存按钮：改分类、拨开关、点标签都只动草稿，
    // 不逐项落盘（原来 blur / 点一下就存，误点一次就已经写进 settings.json 了）
    var pushDraftState = useState(null);
    var pushDraft = pushDraftState[0], setPushDraft = pushDraftState[1];
    var pushBusyState = useState(false);
    var pushBusy = pushBusyState[0], setPushBusy = pushBusyState[1];
    // 推送标签的下拉数据来自 qB 自己（/api/v2/torrents/tags），不本机缓存：
    // 别处（autobrr / qbit_manage）可能随时加标签，读一次缓存只会让人以为少标签
    var tagPoolState = useState(null);
    var tagPool = tagPoolState[0], setTagPool = tagPoolState[1];
    var tagPoolErrState = useState("");
    var tagPoolErr = tagPoolErrState[0], setTagPoolErr = tagPoolErrState[1];
    var tagQState = useState("");
    var tagQ = tagQState[0], setTagQ = tagQState[1];
    // 标签下拉是悬浮层：开关状态、量出来的落点、键盘高亮行
    var tagOpenState = useState(false);
    var tagOpen = tagOpenState[0], setTagOpen = tagOpenState[1];
    var tagRectState = useState(null);
    var tagRect = tagRectState[0], setTagRect = tagRectState[1];
    var tagActState = useState(null);
    var tagAct = tagActState[0], setTagAct = tagActState[1];

    var toast = useCallback(function (text, bad) {
      setMsg({ text: text, bad: !!bad });
      window.setTimeout(function () { setMsg(null); }, 4200);
    }, []);

    var loadSelf = useCallback(function () {
      return op({ mode: "selftest" }).then(function (d) { remember("self", d); setSelf(d); })
        .catch(function (e) {
          var bad = { ok: false, checks: [], error: String(e.message || e) };
          remember("self", bad);
          setSelf(bad);
        });
    }, []);

    var loadCapture = useCallback(function () {
      return op({ mode: "capture" }).then(function (d) {
        (d.scenes || []).forEach(function (s) {
          if (s && s.shot) s.shot = appUrl(s.shot);
        });
        remember("cap", d);
        setCap(d);
      }).catch(function (e) {
        toast(String(e.message || e), true);
      });
    }, []);

    var loadProgress = useCallback(function () {
      return op({ mode: "progress" }).then(function (d) {
        var rows = settle((d && d.torrents) || []);
        rows.forEach(function (r) { if (r && r.shot) r.shot = appUrl(r.shot); });
        remember("prog", rows);
        if (d && d.conn) { remember("conn", d.conn); setConn(d.conn); }
        setProg(rows);
        if (d && d.daemon) {
          setCtrl(function (c) { return c ? Object.assign({}, c, { daemon: d.daemon }) : c; });
        }
        if (d && d.control) {
          // Switches are owned by do_control; this only keeps the panel honest
          // when another window changed them.
          setCtrl(function (c) {
            return c ? Object.assign({}, c, { control: d.control }) : c;
          });
        }
        if (d && d.daemon && CACHE.ctrl) CACHE.ctrl.daemon = d.daemon;
        if (d && d.pipeline) {
          if (CACHE.self && CACHE.self.pipeline !== d.pipeline) CACHE.self.pipeline = d.pipeline;
          setSelf(function (prev) {
            return prev && prev.pipeline === d.pipeline ? prev
              : Object.assign({}, prev || {}, { pipeline: d.pipeline });
          });
        }
      }).catch(function () { /* progress is best-effort */ });
    }, []);

    var loadControl = useCallback(function (syncDraft) {
      return op({ mode: "control" }).then(function (d) {
        remember("ctrl", d);
        setCtrl(d);
        if (syncDraft) setCtrlDraft(d.control);
      }).catch(function (e) { toast(String(e.message || e), true); });
    }, []);

    // 悬浮层落点（照 stashDiscover 标签浮层的避让口径）：
    //   1) 宽度取输入框宽但不超过 420，横向夹进可视区两侧各留 8；
    //   2) 先量下方剩余高度，装不下 200 且上方更宽裕就翻到上面，
    //      高度上限按最终那一侧的空间算（列表内部滚，面板不越界）。
    var placeTags = useCallback(function () {
      var inp = document.querySelector(".sb-tagpick-qwrap .sb-input");
      if (!inp) return;
      var r = inp.getBoundingClientRect();
      var vv = window.visualViewport;
      var vw = Math.round((vv && vv.width) || document.documentElement.clientWidth || window.innerWidth);
      var vh = Math.round((vv && vv.height) || window.innerHeight || document.documentElement.clientHeight);
      var vt = Math.round((vv && vv.offsetTop) || 0);
      var vleft = Math.round((vv && vv.offsetLeft) || 0);
      var gutter = 8;
      var width = Math.max(240, Math.min(560, r.width, vw - gutter * 2));
      var left = Math.min(Math.max(vleft + gutter, r.left), vleft + vw - gutter - width);
      var below = vt + vh - gutter - (r.bottom + 6);
      var above = r.top - 6 - (vt + gutter);
      // 输入框整个滚出可视区（页面很长时很常见）：浮层跟着跑到屏幕外没意义，直接收
      if (r.bottom < vt + 4 || r.top > vt + vh - 4) { setTagOpen(false); return; }
      var flip = below < 200 && above > below;
      setTagRect({
        left: left, width: width, above: flip,
        top: Math.round(r.bottom + 6),
        bottom: Math.round(window.innerHeight - r.top + 6),
        maxH: Math.round(Math.max(120, Math.min(300, flip ? above : below))),
      });
    }, []);

    useEffect(function () {
      if (!tagOpen) return undefined;
      var onDoc = function (e) {
        var t = e.target;
        if (!t || !t.closest) { setTagOpen(false); return; }
        if (t.closest(".sb-tagpop") || t.closest(".sb-tagpick-qwrap")) return;
        setTagOpen(false);
      };
      var onKey = function (e) {
        if (e.key !== "Escape" && e.key !== "Esc") return;
        e.stopPropagation();
        setTagOpen(false);
      };
      var place = function () { placeTags(); };
      document.addEventListener("pointerdown", onDoc, true);
      document.addEventListener("keydown", onKey, true);
      window.addEventListener("resize", place);
      window.addEventListener("scroll", place, true);
      var vv = window.visualViewport;
      if (vv) { vv.addEventListener("resize", place); vv.addEventListener("scroll", place); }
      return function () {
        document.removeEventListener("pointerdown", onDoc, true);
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("resize", place);
        window.removeEventListener("scroll", place, true);
        if (vv) { vv.removeEventListener("resize", place); vv.removeEventListener("scroll", place); }
      };
    }, [tagOpen, placeTags]);

    var loadQbTags = useCallback(function () {
      return op({ mode: "qb_tags" }).then(function (d) {
        if (!d || d.supported === false) { setTagPool([]); setTagPoolErr(""); return; }
        setTagPool(d.tags || []);
        setTagPoolErr(d.error || "");
      }).catch(function (e) {
        setTagPool([]);
        setTagPoolErr(String(e.message || e));
      });
    }, []);

    var loadPushCfg = useCallback(function () {
      return op({ mode: "settings" }).then(function (d) {
        setPushCfg(d || null);
        setPushDraft(pushDraftFrom(d));
        setPushWarm(true);
        if (d && d.downloader === "qb") loadQbTags();
      }).catch(function (e) {
        setPushCfg({ error: String(e.message || e) });
        setPushDraft(null);
        setPushWarm(true);
      });
    }, [loadQbTags]);

    // 挂载时一次拿回控制项 + 规则 + 推送设置（后端 bootstrap：三份纯本地读）。
    // Whisparr 档案、qB 标签都要连网，仍留到进设置页时再取，避免首屏被网络拖住。
    var loadBootstrap = useCallback(function () {
      return op({ mode: "bootstrap" }).then(function (d) {
        if (!d) return null;
        if (d.control) {
          remember("ctrl", d.control);
          setCtrl(d.control);
          setCtrlDraft(d.control.control);
        }
        if (d.rules) {
          remember("rules", d.rules);
          setDraft(d.rules.rules);
          setRulesSaved(d.rules.rules);
          setRuleForm(parseForm(d.rules.rules && d.rules.rules.text));
          applyRuleTexts(d.rules.rules);
          setDefaults(d.rules.defaults);
          setRuleErrors(d.rules.errors || []);
        }
        if (d.settings) {
          setPushCfg(d.settings);
          setPushDraft(pushDraftFrom(d.settings));
          setPushWarm(!!d.settingsProfiles && d.settings.downloader !== "qb");
        }
        setBooted(true);
        return d;
      }).catch(function () {
        // 后端还没这个 op（旧版本）或整包失败：退回三次单独取数
        setBooted(true);
        return Promise.all([loadControl(true), loadRules(), loadPushCfg()]);
      });
    }, [loadControl, loadRules, loadPushCfg]);

    // 服务端的推送设置 → 草稿。pushTags 落盘是逗号串，草稿里用数组（qB 视 4K/4k 为两个标签，
    // 全程按原样比较，不做大小写折叠）
    function pushDraftFrom(st) {
      if (!st || st.error) return null;
      return {
        whisparrProfile: String(st.whisparrProfile || ""),
        pushCategory: String(st.pushCategory || ""),
        pushTagsOn: !!st.pushTagsOn,
        pushTags: String(st.pushTags || "").split(",")
          .map(function (x) { return x.trim(); }).filter(function (x) { return !!x; }),
      };
    }

    function pushIsDirty() {
      var d = pushDraft, s = pushDraftFrom(pushCfg);
      if (!d || !s) return false;
      return d.whisparrProfile !== s.whisparrProfile
        || d.pushCategory !== s.pushCategory
        || !!d.pushTagsOn !== !!s.pushTagsOn
        || d.pushTags.join("\u0000") !== s.pushTags.join("\u0000");
    }

    // 三项一次写盘（settings_update 批量入参）：要么都生效，要么都不动。
    // 也顺带保住「分类留空 = 回默认」——后端对空串回落 SceneBackfill
    function savePushDraft() {
      var d = pushDraft;
      if (!d || pushBusy) return;
      var beforeProfile = String((pushCfg && pushCfg.whisparrProfile) || "");
      setPushBusy(true);
      op({ mode: "settings_update", values: {
        pushCategory: d.pushCategory,
        pushTags: d.pushTags.join(", "),
        pushTagsOn: !!d.pushTagsOn,
        whisparrProfile: d.whisparrProfile,
      } }).then(function (r) {
        var st = (r && r.settings) || {};
        setPushCfg(function (prev) {
          var next = Object.assign({}, prev || {});
          next.whisparrProfile = st.whisparrProfile || "";
          next.pushTags = st.pushTags || "";
          next.pushCategory = st.pushCategory || "";
          next.pushTagsOn = !!st.pushTagsOn;
          return next;
        });
        setPushDraft(pushDraftFrom(st));
        toast(tc("推送设置已保存", "Push settings saved"));
        // 档案变了才重取自检：Whisparr 档案缺失是自检里的一项
        if (beforeProfile !== (st.whisparrProfile || "")) loadSelf();
      }).catch(function (e) {
        toast(String(e.message || e), true);
      }).then(function () { setPushBusy(false); });
    }

    var loadRules = useCallback(function () {
      return op({ mode: "rules" }).then(function (d) {
        remember("rules", d);
        setDraft(d.rules);
        setRulesSaved(d.rules);
        setRuleForm(parseForm(d.rules && d.rules.text));
        applyRuleTexts(d.rules);
        setDefaults(d.defaults);
        setRuleErrors(d.errors || []);
      }).catch(function (e) { toast(String(e.message || e), true); });
    }, []);

    var reload = useCallback(function () {
      return Promise.all([loadSelf(), loadCapture(), loadProgress(), loadBootstrap()]);
    }, [loadBootstrap]);

    var refreshingState = useState(false);
    var refreshing = refreshingState[0], setRefreshing = refreshingState[1];
    function doRefresh() {
      if (refreshing) return;
      setRefreshing(true);
      reload().then(function () {
        toast(tc("已刷新", "Refreshed"));
      }).catch(function (e) {
        toast(String(e.message || e), true);
      }).then(function () { setRefreshing(false); });
    }

    useEffect(function () { reload(); }, []);
    // 规则要在页面一打开就取回来：有结果页的分辨率徽章按规则里勾选的档位判定，
    // 等进设置页才加载的话，首屏徽章会先渲染成灰色，来回切一次才变绿。
    useEffect(function () { if (booted && !draft) loadRules(); }, [booted, draft, loadRules]);
    // 设置页打开时补齐要连网的那一份：qB 标签 / Whisparr 档案。bootstrap 已经把
    // 本地设置带回来了，这里不重复读盘，只在还没补过时补一次。
    useEffect(function () {
      if (tab !== "settings" || !booted) return;
      if (!pushCfg) { loadPushCfg(); return; }
      if (pushWarm) return;
      if (pushCfg.downloader === "qb") { setPushWarm(true); loadQbTags(); return; }
      loadPushCfg();
    }, [tab, booted, pushCfg, pushWarm, loadPushCfg, loadQbTags]);

    useEffect(function () {
      if (busy !== "bulk:import") { setIjob(null); return undefined; }
      var stop = false;
      function pull() {
        if (stop) return;
        op({ mode: "import_status" }).then(function (r) {
          if (!stop && r && r.job) setIjob(r.job);
        }).catch(function () {});
      }
      pull();
      var t = window.setInterval(pull, 1200);
      return function () { stop = true; window.clearInterval(t); };
    }, [busy]);

    // Esc 由内到外退一层：弹窗 → 「更多」面板 → 多选。多选里 Esc 是手机上
    // 唯一的出口，所以放在最后一层。
    useEffect(function () {
      if (!detailId && !dlId && !selOn && !toolsOpen) return undefined;
      function onKey(e) {
        if (e.key !== "Escape") return;
        if (detailId || dlId) { setDetailId(""); setDlId(""); return; }
        if (toolsOpen) { setToolsOpen(false); return; }
        setSelOn(false); setSel({});
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, [detailId, dlId, selOn, toolsOpen]);

    useEffect(function () {
      var t = window.setInterval(loadProgress, 8000);
      return function () { window.clearInterval(t); };
    }, []);

    // Page clock. Only does something when an automation switch is on and no
    // worker is alive; the backend returns early otherwise.
    useEffect(function () {
      var inflight = false;
      var t = window.setInterval(function () {
        if (inflight) return;
        inflight = true;
        op({ mode: "tick", source: "page" }).then(function (d) {
          if (!d) return;
          if (d.daemon) {
            setCtrl(function (c) { return c ? Object.assign({}, c, { daemon: d.daemon }) : c; });
          }
          if (d.actions && d.actions.length) {
            loadCapture();
            loadProgress();
          }
        }).catch(function () { /* next tick retries */ })
          .then(function () { inflight = false; });
      }, 30000);
      return function () { window.clearInterval(t); };
    }, []);

    // 「有结果」已经不是单独的 tab，老状态里的 results 一律落到「待处理」
    useEffect(function () {
      if (tab === "results") switchTab("pending");
    }, [tab, self]);

    function act(args, doneMsg) {
      setBusy(args.mode + ":" + (args.sceneId || ""));
      op(args).then(function () {
        if (doneMsg) toast(doneMsg);
        return Promise.all([loadCapture(), loadProgress(), loadSelf()]);
      }).catch(function (e) {
        toast(String(e.message || e), true);
      }).then(function () { setBusy(""); });
    }

    // 清单由后台取（K48）：页面只轮询进度。搜索那一步是即时的，返回时清单
    // 还没到，所以这段空窗期要让人看到「在取」，而不是对着满屏「强推」猜。
    // 页面关掉也不影响后台把清单取完。
    useEffect(function () {
      op({ mode: "prefetch_status" }).then(function (r) {
        if (!r) return;
        setPj(r.jobs || {});
        if (r.pending) setJobOn(true);
      }).catch(function () { /* 队列文件读不到就当没有任务 */ });
    }, []);

    useEffect(function () {
      if (!jobOn) return undefined;
      var stop = false;
      function pull() {
        if (stop) return;
        op({ mode: "prefetch_status" }).then(function (r) {
          if (stop || !r) return;
          setPj(r.jobs || {});
          if (!r.pending) {
            setJobOn(false);
            return Promise.all([loadCapture(), loadProgress()]);
          }
          return null;
        }).catch(function () { /* progress is best-effort */ });
      }
      pull();
      var t = window.setInterval(pull, 2000);
      return function () { stop = true; window.clearInterval(t); };
    }, [jobOn]);

    function doSearch(sid) {
      setBusy("search:" + sid);
      op({ mode: "search", sceneId: sid }).then(function (r) {
        var scr = (r && r.screen) || {};
        var want = Number((r && r.prefetch && r.prefetch.total) || 0);
        if (want) setJobOn(true);
        if (r && r.status === "matched") {
          toast(tc("通过筛选 " + scr.pass + " 个，淘汰 " + scr.fail,
            scr.pass + " passed, " + scr.fail + " rejected"));
          switchTab("pending");
        } else if (r && r.status === "low_confidence") {
          toast(tc(want ? want + " 个候选缺清单，后台正在取"
            : scr.unknown + " 个候选缺清单，正在补",
            want ? want + " need a file list, fetching in the background"
              : scr.unknown + " need a file list, fetching"));
        } else {
          toast(tc(r && r.candidates && r.candidates.length
            ? "规则淘汰了全部 " + r.candidates.length + " 个"
            : "没有搜到结果", "no candidate passed the rules"), true);
        }
        return Promise.all([loadCapture(), loadProgress()]);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function doPush(sid, index) {
      setBusy("push:" + sid);
      op({ mode: "push", sceneId: sid, index: index }).then(function (r) {
        if (r && r.ok === false && r.verify === "fail") {
          // 磁力推完复核没通过：任务已经删了、场景已退回待推送并锁住，
          // 所以这里不切到下载页，把命中的规则原样告诉用户
          var why = ((r.rejected || {}).rules || []).join(" / ");
          toast(tc("已否决并撤回：" + why, "Vetoed and withdrawn: " + why), true);
          return Promise.all([loadCapture(), loadProgress()]);
        }
        if (r && r.verify === "pass") {
          toast(tc("已推送（清单已核过）：" + ((r && r.picked) || ""),
            "Pushed, list verified: " + ((r && r.picked) || "")));
        } else if (r && r.verify === "pending") {
          toast(tc("已推送，清单到齐后再核一遍", "Pushed, will verify once the list arrives"));
        } else {
          toast(isWsp() ? tc("已交给 Whisparr", "Sent to Whisparr")
            : tc("已推送：" + ((r && r.picked) || ""), "Pushed: " + ((r && r.picked) || "")));
        }
        setDetailId("");
        switchTab("downloading");
        return Promise.all([loadCapture(), loadProgress()]);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function doImport(sid) {
      setBusy("import:" + sid);
      op({ mode: "import", sceneId: sid }).then(function (r) {
        if (r && r.ok) toast(tc("已入库", "Imported"));
        else toast((r && r.error) || tc("入库失败", "Import failed"), true);
        return Promise.all([loadCapture(), loadProgress()]);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function doIgnore(sid, restore) {
      act({ mode: "ignore", sceneId: sid, restore: restore ? "true" : "" },
        restore ? tc("已恢复，需手动推送", "Restored, push it yourself") : tc("已搁置", "Parked"));
    }

    // qB reports the new state a beat after the call returns, so the button
    // label is repainted from the action itself and the refresh confirms it.
    function paintState(sid, action) {
      if (action !== "pause" && action !== "resume" && action !== "retry") return;
      var paused = action === "pause";
      PENDING[sid] = { paused: paused, until: Date.now() + 12000 };
      setProg(function (rows) {
        return (rows || []).map(function (r) {
          return r.sceneId === sid
            ? Object.assign({}, r, { state: paused ? "stoppedDL" : "downloading" })
            : r;
        });
      });
    }

    // A read that still carries the pre-click state is overridden, not shown.
    function settle(rows) {
      var now = Date.now();
      return (rows || []).map(function (r) {
        var p = PENDING[r.sceneId];
        if (!p) return r;
        if (now > p.until || isPaused(r.state) === p.paused) {
          delete PENDING[r.sceneId];
          return r;
        }
        return Object.assign({}, r, { state: p.paused ? "stoppedDL" : "downloading" });
      });
    }

    function doTorrent(p, action) {
      if (action === "remove" && !window.confirm(tc(
        "从 " + dlName() + " 移除这个任务？已下载的文件会保留。",
        "Remove this torrent from " + dlName() + "? Downloaded files stay on disk."))) return;
      setBusy("torrent:" + p.sceneId);
      paintState(p.sceneId, action);
      op({ mode: "torrent", sceneId: p.sceneId, action: action }).then(function () {
        toast(action === "pause" ? tc("已暂停", "Paused")
          : action === "resume" ? tc("已继续", "Resumed")
            : action === "retry" ? tc("已重试", "Retried")
              : tc("已移除任务", "Torrent removed"));
        // Only a removal changes the scene record; pause/resume just needs the
        // progress read, and the capture pass is the slowest call here.
        return action === "remove"
          ? Promise.all([loadProgress(), loadCapture()])
          : loadProgress();
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function importLabel() {
      if (busy !== "bulk:import") return tc("全部入库", "Import all");
      if (!ijob) return tc("入库中…", "Importing…");
      if (ijob.phase === "scan") return tc("扫描中 · " + ijob.total, "Scanning " + ijob.total);
      if (ijob.phase === "prepare") return tc("准备中 · " + ijob.total, "Preparing " + ijob.total);
      return tc("入库中 " + (ijob.done || 0) + "/" + (ijob.total || 0),
        "Importing " + (ijob.done || 0) + "/" + (ijob.total || 0));
    }

    function doBulk(action) {
      if (action === "import") {
        var rids = (prog || []).filter(function (p) { return p.ready; })
          .map(function (p) { return String(p.sceneId); });
        if (!rids.length) return;
        setBusy("bulk:import");
        op({ mode: "import", ids: rids })
          .then(function (r) {
            var n = (r && r.count) || 0;
            var bad = (r && r.failed) || [];
            toast(bad.length
              ? tc("已入库 " + n + " 个，失败 " + bad.length + " 个",
                n + " imported, " + bad.length + " failed")
              : tc("已入库 " + n + " 个", n + " imported"), bad.length > 0);
            return Promise.all([loadCapture(), loadProgress()]);
          }).catch(function (e) { toast(String(e.message || e), true); })
          .then(function () { setBusy(""); });
        return;
      }
      if (action === "clearfail") {
        if (!window.confirm(tc(
          "移除此批失败标记？记录和下载器里的种子都不动，卡回到待入库。",
          "Remove these failure marks? Records and torrents stay; rows go back to Ready."))) return;
        setBusy("bulk:clearfail");
        op({ mode: "import", action: "clearfail" }).then(function (r) {
          toast(tc("已移除 " + ((r && r.cleared) || 0) + " 条失败标记",
            ((r && r.cleared) || 0) + " failure marks removed"));
          return Promise.all([loadProgress(), loadCapture()]);
        }).catch(function (e) { toast(String(e.message || e), true); })
          .then(function () { setBusy(""); });
        return;
      }
      if (action === "remove_missing" && !window.confirm(isWsp()
        ? tc("清掉记录里 Whisparr 已经没有的场景？它们会退回重新加片。",
             "Forget scenes Whisparr no longer has? They go back to being sent.")
        : tc("清掉记录里 " + dlName() + " 已经没有的任务？这些场景会退回重新挑选资源。",
             "Forget torrents " + dlName() + " no longer has? Those scenes go back to picking a release."))) return;
      setBusy("bulk:" + action);
      // pause/resume only make sense for tasks still transferring; ready tasks
      // are done and must not be counted or touched by "all".
      var ids = [];
      if (action === "pause" || action === "resume") {
        ids = (prog || []).filter(function (p) {
          return p.status !== "imported" && !p.ready && p.state !== "missing";
        }).map(function (p) { return String(p.sceneId); });
        if (!ids.length) { setBusy(""); return; }
      }
      if (action !== "remove_missing") {
        (prog || []).forEach(function (p) {
          if (ids.indexOf(String(p.sceneId)) >= 0) paintState(p.sceneId, action);
        });
      }
      op({ mode: "torrent", bulk: "true", action: action, ids: ids }).then(function (r) {
        var n = (r && r.count) || 0;
        toast((action === "pause" ? tc("已全部暂停", "All paused")
          : action === "resume" ? tc("已全部继续", "All resumed")
            : tc("已移除缺失任务", "Missing removed")) + " · " + n);
        return action === "remove_missing"
          ? Promise.all([loadProgress(), loadCapture()])
          : loadProgress();
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function bulkRestore() {
      if (!window.confirm(tc(
        "把搁置的场景全部恢复？它们会回到有结果或待处理，且不会被自动推送。",
        "Restore every parked scene? They go back to Results or Pending and are never auto-pushed."))) return;
      setBusy("ignore:all");
      op({ mode: "ignore", action: "restore_all" }).then(function (r) {
        var n = (r && r.count) || 0;
        toast(tc("已恢复 " + n + " 个，需手动推送", n + " restored, push them yourself"));
        return loadCapture();
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function clearDone() {
      if (!window.confirm(tc("删除全部已关联记录？场景本身已经入库，不会受影响。",
        "Delete all linked records? The scenes themselves are already imported."))) return;
      setBusy("done:clear");
      op({ mode: "done", action: "clear" }).then(function (r) {
        var n = (r && r.count) || 0;
        toast(tc("已删除 " + n + " 条", n + " deleted"));
        return Promise.all([loadProgress(), loadCapture()]);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    // 多选：能一次交代的（忽略 / 暂停 / 移除 / 清记录）走一个 ids，
    // 需要逐个跑的（搜索 / 推送）按顺序来，一个失败不拖住其余。
    function eachSel(ids, fn) {
      var i = 0, n = 0;
      function step() {
        if (i >= ids.length) return Promise.resolve({ count: n });
        var sid = ids[i++];
        return fn(sid).then(function () { n++; return step(); })
          .catch(function () { return step(); });
      }
      return step();
    }

    function runSel(kind) {
      var ids = selIds();
      if (!ids.length) return;
      var n0 = ids.length;
      if (kind === "remove" && !window.confirm(isWsp()
        ? tc("从 Whisparr 移除这 " + n0 + " 个场景？已下载的文件会保留。",
             "Remove these " + n0 + " scenes from Whisparr? Downloaded files stay on disk.")
        : tc("从 " + dlName() + " 移除这 " + n0 + " 个任务？已下载的文件会保留。",
             "Remove these " + n0 + " torrents? Downloaded files stay on disk."))) return;
      if (kind === "forget" && !window.confirm(tc(
        "删除这 " + n0 + " 条已关联记录？场景本身已经入库，不受影响。",
        "Delete these " + n0 + " linked records? The scenes stay imported."))) return;
      if (kind === "ignore" && !window.confirm(tc(
        "搁置这 " + n0 + " 个场景？它们不会被自动推送。",
        "Park these " + n0 + " scenes? They will not be auto-pushed."))) return;

      setBusy("sel:" + kind);
      var job = null;
      if (kind === "ignore" || kind === "restore") {
        job = op({ mode: "ignore", ids: ids, restore: kind === "restore" ? "true" : "" });
      } else if (kind === "forget") {
        job = op({ mode: "done", action: "clear", ids: ids });
      } else if (kind === "clearfail") {
        job = op({ mode: "import", action: "clearfail", ids: ids });
      } else if (kind === "pause" || kind === "resume" || kind === "remove") {
        if (kind !== "remove") {
          ids.forEach(function (sid) { paintState(sid, kind); });
        }
        job = op({ mode: "torrent", ids: ids, action: kind });
      } else if (kind === "search") {
        job = eachSel(ids, function (sid) { return op({ mode: "search", sceneId: sid }); });
      } else if (kind === "import") {
        // 只有下载完成、且没有失败标记的行能入库；隐藏的其它组即便还留在 sel 里也跳过
        var readySet = {};
        (prog || []).forEach(function (p) {
          if (p.ready && !p.error) readySet[String(p.sceneId)] = true;
        });
        ids = ids.filter(function (sid) { return readySet[String(sid)]; });
        if (!ids.length) { setBusy(""); return; }
        // 与「全部入库」同一个长请求：借同一个进度轮询显示 i/N
        setBusy("bulk:import");
        job = op({ mode: "import", ids: ids });
      } else if (kind === "push") {
        // 清单还在取的那几个先跳过：半份清单选出来的「最佳」不能推
        job = eachSel(ids.filter(function (sid) {
          var j = pj[String(sid)];
          return !(j && j.status === "running");
        }), function (sid) {
          if (isWsp()) return op({ mode: "push", sceneId: sid });
          var s = byId[sid] || {};
          var all = s.candidates || [];
          var best = topCandidate(s);
          if (!best) return Promise.resolve();
          return op({ mode: "push", sceneId: sid, index: all.indexOf(best) });
        });
      }
      (job || Promise.resolve({ count: 0 })).then(function (r) {
        var n = r && r.count != null ? r.count : n0;
        var bad = (r && r.failed) || [];
        var msg;
        if (kind === "import") {
          msg = bad.length
            ? tc("已入库 " + n + " 个，失败 " + bad.length + " 个",
              n + " imported, " + bad.length + " failed")
            : tc("已入库 " + n + " 个", n + " imported");
        } else {
          msg = kind === "search" ? tc("已搜索 " + n + " 个", n + " searched")
            : kind === "push" ? tc("已推送 " + n + " 个", n + " pushed")
              : kind === "clearfail" ? tc("已移除 " + n + " 条失败标记", n + " failure marks removed")
                : kind === "ignore" ? tc("已搁置 " + n + " 个", n + " parked")
                : kind === "restore" ? tc("已恢复 " + n + " 个", n + " restored")
                  : kind === "forget" ? tc("已删除 " + n + " 条记录", n + " records deleted")
                    : kind === "resume" ? tc("已继续 " + n + " 个", n + " resumed")
                      : kind === "pause" ? tc("已暂停 " + n + " 个", n + " paused")
                        : tc("已移除 " + n + " 个任务", n + " removed");
        }
        toast(msg, kind === "import" && bad.length > 0);
        exitSel();
        if (kind === "push") switchTab("downloading");
        return Promise.all([loadCapture(), loadProgress()]);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    function saveControl(next, msg) {
      var payload = Object.assign({ mode: "control", save: "true" }, next);
      setBusy("control");
      // Paint the new switches before the round trip: waiting for the server
      // made a click look like it only raised a toast.
      setCtrl(function (c) { return c ? Object.assign({}, c, { control: next }) : c; });
      setCtrlDraft(next);
      op(payload).then(function (d) {
        remember("ctrl", d);
        setCtrl(d);
        setCtrlDraft(d.control);
        toast(msg || tc("自动化设置已保存", "Automation saved"));
      }).catch(function (e) {
        toast(String(e.message || e), true);
        loadControl(true);
      }).then(function () { setBusy(""); });
    }

    function toggleDaemon() {
      var alive = !!(ctrl && ctrl.daemon && ctrl.daemon.alive);
      setBusy("daemon");
      op({ mode: "worker", action: alive ? "stop" : "start" }).then(function (d) {
        setCtrl(function (c) { return c ? Object.assign({}, c, { daemon: d.daemon }) : c; });
        if (d.note === "already running") toast(tc("守护已在运行", "Worker is already running"));
        else if (d.note === "not running") toast(tc("守护已经停了", "Worker was already stopped"));
        else toast(alive ? tc("守护正在停止", "Stopping worker") : tc("守护已启动", "Worker started"));
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    // 规则预检要立刻有清单，所以走同步的补清单（sync=true），并且一轮取不完
    // 就接着再来一轮：预算在后端，页面只管循环到 pending 归零。
    function runEval(sid) {
      if (!sid) return;
      setEvalPick(sid);
      setEvalBusy(sid);
      setEvalResult(null);
      var round = 0;
      function step() {
        round++;
        return op({ mode: "prefetch", sceneId: sid, sync: "true", budget: 18,
          force: round === 1 ? "true" : "" }).then(function (r) {
          var pend = Number((r && r.pending) || 0);
          if (pend > 0 && Number((r && r.fetched) || 0) > 0 && round < 4) return step();
          return null;
        });
      }
      step().then(function () {
        return op({ mode: "eval_rules", sceneId: sid });
      }).then(function (r) {
        setEvalResult(r);
        var rejected = (r.candidates || []).filter(function (c) { return c.outcome === "reject"; }).length;
        toast(tc("试运行完成，淘汰 " + rejected + " 个", rejected + " rejected"));
        return loadCapture();
      }).catch(function (e) {
        toast(String(e.message || e), true);
      }).then(function () { setEvalBusy(""); });
    }

    function saveRules(next, doneText) {
      var payload = Object.assign({ mode: "rules", save: "true" }, next);
      setBusy("rules");
      op(payload).then(function (d) {
        remember("rules", d);
        setDraft(d.rules);
        setRulesSaved(d.rules);
        setRuleForm(parseForm(d.rules && d.rules.text));
        applyRuleTexts(d.rules);
        setRuleErrors(d.errors || []);
        var bad = (d.errors || []).length;
        toast(bad ? tc("已保存，" + bad + " 行有误", "Saved, " + bad + " bad lines")
          : (doneText || tc("规则已保存", "Rules saved")), bad > 0);
      }).catch(function (e) { toast(String(e.message || e), true); })
        .then(function () { setBusy(""); });
    }

    if (!Api || !Api.React) {
      return h("div", { className: "sb-page" }, "PluginApi unavailable");
    }

    var scenes = (cap && cap.scenes) || [];
    var pending = scenes.filter(function (s) {
      return s.status === "captured" || s.status === "no_result" || s.status === "low_confidence";
    });
    var found = scenes.filter(function (s) { return s.status === "matched"; });
    var ignored = scenes.filter(function (s) { return s.status === "ignored"; });
    var done = (prog || []).filter(function (p) { return p.status === "imported"; });
    // 试运行下拉只列最近搜索过的 20 个（忽略的不列）；当前选中项始终保留。
    var withCands = scenes.filter(function (s) {
      return s.status !== "ignored" && (s.candidates || []).length > 0;
    }).sort(function (a, b) {
      return (b.searchedAt || 0) - (a.searchedAt || 0);
    }).slice(0, 20);
    if (evalPick) {
      var kept = scenes.filter(function (s) {
        return s.id === evalPick && s.status !== "ignored" && (s.candidates || []).length > 0;
      })[0];
      if (kept && withCands.indexOf(kept) < 0) withCands = [kept].concat(withCands);
    }

    // 下载页与入库页共用这一份拆分：一张卡只落在一组里，组与组不重叠。
    //   busy   还在下载器里（含暂停，暂停在页面上单独成组）
    //   lost   下载器里已经没有这个任务
    //   wait   下载完成、等入库（「待入库」）
    //   fail   下载完成但入库失败（带 error 原文）
    var live = (prog || []).filter(function (p) { return p.status !== "imported"; });
    var readyRows = live.filter(function (p) { return p.ready; });
    var failRows = readyRows.filter(function (p) { return !!p.error; });
    var waitRows = readyRows.filter(function (p) { return !p.error; });
    var lostRows = live.filter(function (p) { return !p.ready && p.state === "missing"; });
    var downRows = live.filter(function (p) { return !p.ready && p.state !== "missing"; });
    var pausedRows = downRows.filter(function (p) { return isPaused(p.state); });
    var busyRows = downRows.filter(function (p) { return !isPaused(p.state); });
    // 下载本身的失败（下载器报 error / 文件缺失）与「无进度」：都留在「下载中」组里，
    // 只靠统计卡角标和 tab 上的红三角说话，不另开分组
    var dlErrRows = busyRows.filter(function (p) {
      return p.state === "error" || p.state === "missingFiles";
    });
    var stalledRows = busyRows.filter(function (p) { return p.state === "stalledDL"; });
    // 下载 tab 上的红三角：任务丢失 + 下载器报错，条数只进 tooltip
    var dlBadCount = lostRows.length + dlErrRows.length;

    // 页面在场时不用再问后端：把四组数一起交给导航
    useEffect(function () {
      navCount({
        found: isWsp() ? 0 : found.length,
        // 「待入库」排在「下载中」前面：下完的比在下更该被处理
        ready: waitRows.length,
        active: downRows.length + lostRows.length,
        done: done.length,
        pending: pending.length,
      });
    }, [found.length, waitRows.length, downRows.length, lostRows.length,
      done.length, pending.length, self]);

    // 停在「入库」上时随时把基线推平：新入库的当场消化掉，不在离开页面后
    // 又补出一个「+N」。「搁置」同理。
    useEffect(function () {
      if (tab === "done" && cap) markDoneSeen(done.length);
    }, [tab, done.length, cap]);
    // 窄屏 tab 行是横向滚动的：切到第 4 个以后，数字徽章会被滚出可视区，
    // 看起来就像「入库没有待办」。把当前 tab 连徽章一起滚进来。
    // 首屏那次 effect 跑在布局之前（clientWidth 还是 0），所以放到下一帧量；
    // 数据回来时徽章宽度会变，跟着 cap 再量一次。
    useEffect(function () {
      var raf = window.requestAnimationFrame(function () {
        var nav = document.querySelector(".sb-page .sb-tabs");
        var on = nav && nav.querySelector(".sb-tab.is-on");
        if (!nav || !on || !nav.clientWidth) return;
        // 用视口坐标算相对量。offsetLeft 是相对 offsetParent 的（这里不是
        // 滚动容器），带上了页面/行的左边距，照它滚会把图标顶出可视区。
        var pad = 6;
        var nr = nav.getBoundingClientRect();
        var or = on.getBoundingClientRect();
        if (or.left < nr.left) {
          nav.scrollLeft = Math.max(0, nav.scrollLeft - (nr.left - or.left) - pad);
        } else if (or.right > nr.right) {
          // 只能滚到「左边缘刚好贴住」为止：宁可徽章右半被裁，也不能把图标裁掉
          var room = or.left - nr.left;
          nav.scrollLeft = nav.scrollLeft
            + Math.min((or.right - nr.right) + pad, Math.max(0, room));
        }
      });
      return function () { window.cancelAnimationFrame(raf); };
    }, [tab, cap]);
    useEffect(function () {
      if (tab === "ignored" && cap) markParkSeen(ignored.length);
    }, [tab, ignored.length, cap]);
    // 窄屏「更多」展开后，在工具条以外点一下就收起来（与 stashDiscover 同一套：
    // document 上的 pointerdown 捕获阶段）。触摸滑动之前必先 pointerdown，
    // 所以「划动」也一并覆盖，不需要另挂 touchmove。
    useEffect(function () {
      if (!toolsOpen) return undefined;
      function onDown(e) {
        var el = e.target;
        if (el && el.closest && el.closest(".sb-tools")) return;
        setToolsOpen(false);
      }
      document.addEventListener("pointerdown", onDown, true);
      return function () { document.removeEventListener("pointerdown", onDown, true); };
    }, [toolsOpen]);

    // 设置页里的浏览器偏好改动后重画整页（版本号、统计栏都直接读 localStorage）
    var uiTick = useState(0);
    useEffect(function () {
      function bump() { uiTick[1](function (v) { return v + 1; }); }
      window.addEventListener(UI_EVT, bump);
      return function () { window.removeEventListener(UI_EVT, bump); };
    }, []);

    var tabs = [
      // 「有结果」并进来了：待推送 / 待判断 / 待搜索 三组同页，数字是三者之和
      {
        id: "pending", label: tc("待处理", "Pending"),
        n: pending.length + (isWsp() ? 0 : found.length), hue: "ye", icon: "clock",
      },
      // 「下载」= 这一页里的活动任务（下载中 + 暂停），丢失的不算在这里，
      // 它只通过红三角说话——叫「下载中」会让下完的任务看起来放错了地方。
      // 下完的去「入库」。
      {
        id: "downloading",
        label: isWsp() ? tc("Whisparr", "Whisparr") : tc("下载", "Downloads"),
        n: busyRows.length + pausedRows.length, hue: "cy", icon: "download",
      },
      // 「入库」= 下载完之后的落点：待入库 / 入库失败 / 已关联
      { id: "done", label: tc("入库", "Import"), n: waitRows.length, hue: "bl", icon: "folder" },
      { id: "ignored", label: tc("搁置", "Parked"), n: ignored.length, hue: "tx3", icon: "ban" },
      { id: "settings", label: tc("设置", "Settings"), n: 0, hue: "tx3", icon: "info" },
    ].filter(Boolean);
    // 「入库」「搁置」只显示上次看过之后的增量；点开一次就清零
    var dinc = doneInc(done.length);
    var pinc = parkInc(ignored.length);

    // 搜索只按「用户记得住的东西」匹配：番号、标题、演员。
    var needle = String(q || "").trim().toLowerCase();
    function hit(s) {
      if (!needle) return true;
      return [s.code, s.title, (s.performers || []).join(" ")]
        .join(" ").toLowerCase().indexOf(needle) >= 0;
    }
    function hitProg(p) {
      if (!needle) return true;
      var s = byId[p.sceneId] || {};
      return [p.code, p.name, s.title].join(" ").toLowerCase().indexOf(needle) >= 0;
    }

    // ─── 统计卡 / 工具条 ───────────────────────────────────────────────────
    // 这排卡同时是筛选器：点一下就只看这一组，再点回到全部。
    // warn = 有失败 / 丢失（红三角）；slow = 有无进度（心跳，橙）。两枚并排，心跳在左。
    function statCard(n, hue, label, on, onClick, warn, slow) {
      return h("button", {
        className: "sb-stat is-h-" + hue + (n ? "" : " is-zero") + (on ? " is-on" : ""),
        onClick: onClick,
      },
        (warn || slow) ? h("span", { className: "sb-stat-warns" },
          slow ? h("span", {
            className: "sb-stat-warn is-slow",
            title: tc("有任务没有进度", "Some tasks are not moving"),
          }, ico("heartbeat")) : null,
          warn ? h("span", {
            className: "sb-stat-warn",
            title: tc("有下载失败或任务丢失", "Some downloads failed or went missing"),
          }, ico("alert")) : null) : null,
        h("span", { className: "sb-stat-n" }, n),
        h("span", { className: "sb-stat-l" }, label));
    }

    function statsRow() {
      var g = (ctrl && ctrl.gate) || {};
      var used = Number(g.used) || 0;
      var limit = Number(g.limit) || 0;
      var over = limit > 0 && used >= limit;
      // 进度条画的是「这批没入库的下载 / 还能用的空间」（= 在飞 / (在飞 + 剩余)），
      // 不是整盘占用——整盘里绝大部分是库里已有的片子，跟这个插件无关。
      var dk = (self && self.disk) || {};
      var total = Number(dk.total) || 0;
      var avail = Number(dk.free) || 0;
      var room = used + avail;
      var pct = avail > 0 && total > 0 && room > 0 ? Math.min(100, used / room * 100) : 0;
      var tone = pct >= 90 ? "re" : pct >= 70 ? "or" : "cy";
      var free = "";
      var sp = ((self && self.checks) || []).filter(function (c) { return c.key === "space"; })[0];
      if (sp && sp.detail && sp.detail !== "-") free = sp.detail;
      // 待处理那张卡跟着「当前最靠前的一组」改名和改数：待推送 > 待判断 > 待搜索，
      // 与导航角标同序；三者都空才回到「待处理」
      var pendPass = isWsp() ? 0 : found.length;
      var pendAsk = pending.filter(function (s) { return s.status === "low_confidence"; }).length;
      var pendSeek = pending.length - pendAsk;
      var pendN = pendPass || pendAsk || pendSeek;
      var pendLabel = pendPass ? tc("待推送", "To push")
        : pendAsk ? tc("待判断", "Needs you")
          : pendSeek ? tc("待搜索", "To search")
            : tc("待处理", "Pending");
      var dlBad = dlBadCount;
      return h("div", { className: "sb-stats" }, [
        // 待处理 = 三组之和（待推送 / 待判断 / 待搜索），名字取第一组有数字的
        statCard(pendN, "ye", pendLabel,
          tab === "pending", function () { switchTab("pending"); }),
        statCard(busyRows.length, "cy",
          isWsp() ? tc("Whisparr 中", "In Whisparr") : tc("下载中", "Downloading"),
          tab === "downloading", function () { switchTab("downloading"); exitSel(); },
          dlBad > 0, stalledRows.length > 0),
        // 待入库落在「入库」页的第一组；失败数不单开一张卡，靠那一组的红框、
        // 这枚角标和 tab 上的红三角说话
        statCard(waitRows.length, "bl", tc("待入库", "Ready"),
          tab === "done" && doneView() === "wait",
          function () {
            switchDoneView(doneView() === "wait" && tab === "done" ? "ready" : "wait");
          }, failRows.length > 0),
        statCard(done.length, "gr", tc("已关联", "Linked"),
          tab === "done" && doneView() === "linked",
          function () {
            switchDoneView(doneView() === "linked" && tab === "done" ? "ready" : "linked");
          }),
        h("button", {
          className: "sb-stat sb-stat--wide" + (over ? " is-h-re" : ""),
          onClick: function () { switchTab("settings"); },
          title: tc("推送上限，点开设置", "Push cap, opens settings"),
        },
          h("div", { className: "sb-stat-n" }, humanSize(used),
            total ? h("span", { className: "sb-stat-pct" }, Math.round(pct) + "%") : null),
          h("div", { className: "sb-stat-wrow" },
            h("span", { className: "sb-stat-l" },
              limit ? tc("占用 · 上限 " + humanSize(limit), "used · cap " + humanSize(limit))
                : tc("占用 · 无上限", "used · no cap")),
            free ? h("span", { className: "sb-stat-l sb-stat-free" },
              tc("剩 " + free, free + " free")) : null),
          // 贴在卡片底边、脱离布局流，不参与撑高
          total ? h("div", {
            className: "sb-stat-bar is-h-" + tone,
            title: tc("这批下载占可用空间 " + Math.round(pct) + "%",
              Math.round(pct) + "% of free space in use"),
          }, h("i", { style: { width: pct + "%" } })) : null),
      ].filter(Boolean));
    }

    function viewSeg() {
      return h("div", { className: "sb-seg" },
        [{ id: "grid", icon: "grid", zh: "网格", en: "Grid" },
        { id: "list", icon: "list", zh: "列表", en: "List" }].map(function (v, i) {
          return h("button", {
            key: i,
            className: "sb-segb" + (view === v.id ? " is-on" : ""),
            title: tc(v.zh, v.en),
            onClick: function () { switchView(v.id); },
          }, ico(v.icon));
        }));
    }

    // 下拉筛选的候选值：只列当前这一屏真实出现过的，避免空选项
    function optionsOf(items, pick) {
      var seen = {}, out = [];
      (items || []).forEach(function (s) {
        var v = pick(s);
        if (!v || seen[v]) return;
        seen[v] = true;
        out.push(v);
      });
      out.sort();
      return out;
    }

    function filterSelect(value, opts, onChange, allLabel) {
      // 只剩一项时也留着：这枚下拉本身就是「这里能筛」的提示
      if (!opts.length) return null;
      return h("select", {
        className: "sb-input sb-select sb-select--mini" + (value ? " is-on" : ""),
        value: value, onChange: function (e) { onChange(e.target.value); },
        title: allLabel,
      },
        h("option", { value: "" }, allLabel),
        opts.map(function (o) { return h("option", { key: o, value: o }, o); }));
    }

    function selToggle() {
      return h("button", {
        className: "sb-icb" + (selOn ? " is-acc" : " hv-acc"),
        title: selOn ? tc("退出多选（Esc）", "Exit selection (Esc)") : tc("多选", "Select"),
        "aria-label": tc("多选", "Select"), "aria-pressed": selOn,
        onClick: function () {
          if (selOn) { exitSel(); return; }
          setSelOn(true);
          // 进多选把「更多」面板收起：按钮留着（它是批量动作的入口），
          // 但面板不占地方，多选条紧贴工具条
          setToolsOpen(false);
        },
      }, ico(selOn ? "x" : "edit"));
    }

    function refreshBtn() {
      return h("button", {
        className: "sb-icb" + (refreshing ? " is-busy" : "") + " hv-acc", disabled: refreshing,
        title: tc("刷新", "Refresh"), "aria-label": tc("刷新", "Refresh"),
        onClick: doRefresh,
      }, ico("refresh"));
    }

    // 工具条居中成一组，不铺满整行；窄屏时收进「更多」，展开后落在下面一行。
    function toolsBar() {
      if (tab === "settings") return null;
      var candFilters = tab === "pending"
        ? [
          filterSelect(idx, optionsOf(found, function (s) {
            var b = topCandidate(s); return b && b.indexer;
          }), setIdx, tc("全部索引器", "All indexers")),
          filterSelect(res, optionsOf(found, function (s) {
            var b = topCandidate(s); return b && b.resolution;
          }), setRes, tc("全部分辨率", "All resolutions")),
        ].filter(Boolean)
        : [];
      return h("div", { className: "sb-tools" + (toolsOpen ? " is-open" : "") },
        h("label", { className: "sb-search" },
          ico("search"),
          h("input", {
            type: "search", value: q,
            placeholder: tc("搜番号 / 标题 / 演员", "Search code / title / performer"),
            onChange: function (e) { setQ(e.target.value); },
          })),
        // 窄屏唯一的一枚「更多」：筛选项、视图、多选、刷新，加上当前 tab 的批量动作
        h("button", {
          className: "sb-icb sb-tools-more" + (toolsOpen ? " is-acc" : " hv-acc"),
          title: tc("更多工具", "More tools"), "aria-label": tc("更多工具", "More tools"),
          "aria-expanded": toolsOpen,
          onClick: function () { setToolsOpen(!toolsOpen); },
        }, ico("more")),
        h("div", { className: "sb-tools-extra" },
          MEXTRA.length ? h("div", { className: "sb-tools-mob" }, MEXTRA) : null,
          candFilters,
          // 这一组图标在窄屏单独占一行，不至于把刷新孤零零地甩到第三行
          h("div", { className: "sb-tools-icons" },
            selToggle(),
            viewSeg(),
            refreshBtn())));
    }

    // 多选时的操作条：退出 / 计数 / 清空 / 全选 + 这一 tab 能做的批量动作
    function selActions() {
      var n = selIds().length;
      var dis = function (extra) { return n ? (extra || "") : " is-off"; };
      if (tab === "pending") {
        // 三组混在一起选：全是有候选的给「推送」，全没候选的给「搜索」，
        // 掺着选就只留「搁置」这一条两边都成立的动作。
        var prow = selIds().map(function (sid) { return byId[sid]; }).filter(Boolean);
        var allFound = prow.length > 0 && prow.every(function (s) {
          return s.status === "matched";
        });
        var nonFound = prow.length > 0 && prow.every(function (s) {
          return s.status !== "matched";
        });
        if (!allFound && !nonFound) {
          return [h("button", {
            className: "sb-btn sb-btn-sm sb-btn-ghost hv-warn" + dis(),
            onClick: function () { runSel("ignore"); },
          }, ico("ban"), tc("搁置", "Park"))];
        }
        return [
          allFound ? h("button", {
            className: "sb-btn sb-btn-sm" + dis(),
            onClick: function () { runSel("push"); },
          }, ico("download"), isWsp() ? tc("交给 Whisparr", "Send to Whisparr")
            : tc("推送最佳", "Push best"))
            : h("button", {
            className: "sb-btn sb-btn-sm" + dis(),
            onClick: function () { runSel("search"); },
          }, ico("search"), tc("立即搜索", "Search")),
          h("button", {
            className: "sb-btn sb-btn-sm sb-btn-ghost hv-warn" + dis(),
            onClick: function () { runSel("ignore"); },
          }, ico("ban"), tc("搁置", "Park")),
        ];
      }
      if (tab === "downloading") {
        return [
          isWsp() ? null : h("button", {
            className: "sb-btn sb-btn-sm" + dis(),
            onClick: function () { runSel("resume"); },
          }, ico("play"), tc("继续", "Resume")),
          isWsp() ? null : h("button", {
            // 暂停 = 危险（黄）
            className: "sb-btn sb-btn-sm sb-btn-ghost hv-risk" + dis(),
            onClick: function () { runSel("pause"); },
          }, ico("pause"), tc("暂停", "Pause")),
          h("button", {
            // 移除 = 种子从下载器删掉、记录留在插件里（卡落到「搁置」）。
            // 卡片上那颗一直是红悬停（警告档），这里跟卡片统一：旧口径「中性」
            // 是两处打架留下的，K53 第二轮改成红（2026-12-10 用户定）。
            className: "sb-btn sb-btn-sm sb-btn-ghost hv-warn" + dis(),
            onClick: function () { runSel("remove"); },
          }, ico("trash"), tc("移除", "Remove")),
        ].filter(Boolean);
      }
      if (tab === "done") {
        // 一组一个动作；混选时只留清空选择，不给一个会作用错对象的按钮
        var rows = selIds().map(function (sid) {
          return (prog || []).filter(function (p) { return String(p.sceneId) === sid; })[0];
        }).filter(Boolean);
        // 刚进多选（一条没选）时按当前视图给默认动作：已关联页连着三个组
        // 都看不到待入库，默认摆「入库」会误导，那里只有「删除记录」一件事
        if (!rows.length) {
          return doneView() === "linked" ? [h("button", {
            className: "sb-btn sb-btn-sm sb-btn-ghost is-warn" + dis(),
            onClick: function () { runSel("forget"); },
          }, ico("broom"), tc("删除记录", "Delete"))] : [h("button", {
            className: "sb-btn sb-btn-sm" + dis(),
            onClick: function () { runSel("import"); },
          }, ico("download"), tc("入库", "Import"))];
        }
        var allImp = rows.length && rows.every(function (p) { return p.status === "imported"; });
        var allFail = rows.length && rows.every(function (p) { return p.ready && p.error; });
        var allWait = rows.length && rows.every(function (p) { return p.ready && !p.error; });
        var mixed = rows.length && !allImp && !allFail && !allWait;
        if (mixed) return [];
        return [
          !allImp ? h("button", {
            className: "sb-btn sb-btn-sm" + dis(),
            onClick: function () { runSel("import"); },
          }, ico("download"), tc("入库", "Import")) : null,
          allFail ? h("button", {
            className: "sb-btn sb-btn-sm sb-btn-ghost" + dis(),
            onClick: function () { runSel("clearfail"); },
          }, ico("trash"), tc("移除失败", "Remove failures")) : null,
          allImp ? h("button", {
            className: "sb-btn sb-btn-sm sb-btn-ghost is-warn" + dis(),
            onClick: function () { runSel("forget"); },
          }, ico("broom"), tc("删除记录", "Delete")) : null,
        ].filter(Boolean);
      }
      return [h("button", {
        className: "sb-btn sb-btn-sm" + dis(),
        onClick: function () { runSel("restore"); },
      }, ico("plus"), tc("恢复", "Restore"))];
    }

    // 贴顶：Stash 顶栏在桌面是 fixed 顶在屏幕上方（实测 48.75px），移动端贴
    // 在屏幕**底部**。写死 top:0 会被它盖住，写死 48.75 又会在手机上凭空空
    // 一截，所以量一次写进变量（判据同 stashDiscover syncStickyEnv）。
    function syncStickTop() {
      var nav = document.querySelector("nav.top-nav");
      if (!nav) return;
      var r = nav.getBoundingClientRect();
      if (!r.height) return;
      var pinned = getComputedStyle(nav).position !== "static" && r.top <= 8;
      document.documentElement.style.setProperty(
        "--sb-stick-top", (pinned ? Math.round(r.height) : 0) + "px");
    }
    useEffect(function () {
      syncStickTop();
      var t1 = setTimeout(syncStickTop, 600);
      window.addEventListener("resize", syncStickTop);
      return function () {
        clearTimeout(t1);
        window.removeEventListener("resize", syncStickTop);
      };
    }, []);
    // 吸顶态只用来换底色与主色边框：哨兵滚出视口顶部就是吸住了
    useEffect(function () {
      var bar = document.querySelector(".sb-selbar");
      var sentinel = document.querySelector(".sb-selbar-sentinel");
      if (!bar || !sentinel || !window.IntersectionObserver) return;
      var top = parseFloat(getComputedStyle(document.documentElement)
        .getPropertyValue("--sb-stick-top")) || 0;
      var io = new IntersectionObserver(function (es) {
        bar.classList.toggle("is-stuck", !es[0].isIntersecting);
      }, { threshold: 0, rootMargin: "-" + Math.round(top) + "px 0px 0px 0px" });
      io.observe(sentinel);
      return function () { io.disconnect(); };
    }, [selOn]);

    function selBar() {
      if (!selOn) return null;
      var n = selIds().length;
      var allSel = !!SEL_ALL.length && SEL_ALL.every(function (id) { return !!sel[id]; });
      return h(React.Fragment, null,
        h("div", { className: "sb-selbar-sentinel", key: "sen" }),
        h("div", { className: "sb-selbar", key: "bar" },
          h("button", {
            className: "sb-icb", title: tc("退出多选（Esc）", "Exit selection (Esc)"),
            onClick: exitSel,
          }, ico("x")),
          h("span", { className: "sb-selbar-n" }, tc("已选 " + n, n + " selected")),
          // 全选 / 取消全选合成一枚：图标自己就是状态（空盒 ↔ 勾选盒）。
          // 只选第一个未折叠的组——跨组全选会把动作打成混选，等于选完没得做。
          h("button", {
            className: "sb-icb" + (allSel ? " is-acc" : " hv-acc"), disabled: !SEL_ALL.length,
            "aria-pressed": allSel,
            title: allSel ? tc("取消全选", "Deselect all")
              : tc("全选本组", "Select this group"),
            "aria-label": allSel ? tc("取消全选", "Deselect all")
              : tc("全选本组", "Select this group"),
            onClick: function () {
              if (!SEL_ALL.length) return;
              if (allSel) { setSel({}); return; }
              var next = {};
              SEL_ALL.forEach(function (id) { next[id] = true; });
              setSel(next);
            },
          }, ico(allSel ? "boxcheck" : "box")),
          h("div", { className: "sb-selbar-act" }, selActions())));
    }

    function pill(hue, text, iconName) {
      return h("span", { className: "sb-pill is-h-" + hue },
        iconName ? ico(iconName) : null, text);
    }

    // verdict (pass/unknown/fail) on result cards, outcome (pass/ask/reject)
    // in the dry run -- both must render, otherwise unknowns look like passes.
    function verdictPill(v) {
      if (v === "pass") return pill("gr", tc("通过", "Pass"));
      if (v === "fail" || v === "reject") return pill("re", tc("淘汰", "Rejected"));
      if (v === "unknown" || v === "ask") return pill("ye", tc("待确认", "Check"));
      return null;
    }

    // ─── cards ───────────────────────────────────────────────────────────
    var shotOf = {};
    var byId = {};
    scenes.forEach(function (s) { if (s.shot) shotOf[s.id] = s.shot; byId[s.id] = s; });

    function clockText(ts) {
      var v = Number(ts) || 0;
      if (!v) return "";
      var d = new Date(v * 1000);
      var hm = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
      var now = new Date();
      if (d.toDateString() === now.toDateString()) return hm;
      return (d.getMonth() + 1) + "/" + d.getDate() + " " + hm;
    }

    // 「进入这个 tab 的日子」：同年只写 11-18，跨年带上年份
    function dayText(ts) {
      var v = Number(ts) || 0;
      if (!v) return "";
      var d = new Date(v * 1000);
      var now = new Date();
      var md = ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
      return d.getFullYear() === now.getFullYear() ? md : d.getFullYear() + "/" + md;
    }

    function fullTime(ts) {
      var v = Number(ts) || 0;
      if (!v) return "";
      var d = new Date(v * 1000);
      return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" +
        ("0" + d.getDate()).slice(-2) + " " +
        ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
    }

    // 日期徽章：日历 + M-D，title 里给完整时间
    function timeBadge(ts, zhLabel, enLabel) {
      if (!ts) return null;
      return badgeIco("", "clock", dayText(ts), tc(zhLabel + fullTime(ts), enLabel + " " + fullTime(ts)));
    }
    // 同上，但用日历图标：日期与「什么时候动的手」共用一套读法，图标区分性质
    function dateBadge(ts, zhLabel, enLabel) {
      if (!ts) return null;
      return badgeIco("", "calendar", dayText(ts), tc(zhLabel + fullTime(ts), enLabel + " " + fullTime(ts)));
    }

    // ─── 通用渲染件 ───────────────────────────────────────────────────────
    function badge(hue, content, title) {
      return h("span", { className: "sb-badge " + (hue ? "is-h-" + hue : "is-mute"), title: title || "" },
        content);
    }
    // 带图标的徽章：图标与文字要作为两个子节点，不能字符串拼（会渲染成 [object Object]）
    function badgeIco(hue, iconName, text, title) {
      return h("span", { className: "sb-badge " + (hue ? "is-h-" + hue : "is-mute"), title: title || "" },
        ico(iconName), h("span", { className: "sb-badge-t" }, text));
    }

    // 锁：不加框、不加文字，只在桌面端用 title 说明
    function lockMark() {
      return h("span", {
        className: "sb-lock",
        title: tc("锁：不会被自动推送", "Hold: auto push off"),
      }, ico("lock"));
    }

    function countBadge(hue, iconName, n, zh, en) {
      return badgeIco(hue, iconName, String(n), tc(zh, en));
    }

    // 补取两轮还是没清单：角标只放三个字（封面上的字要短），原因进 tooltip
    var TOPUP_WHY = {
      no_peers: ["死种无元数据", "no peers"],
      export_failed: ["导出种子失败", "export failed"],
      indexer: ["索引器没给种子", "indexer error"],
      error: ["取清单报错", "fetch error"],
      no_meta: ["拿不到元数据", "no metadata"],
      no_candidates: ["没有可补的候选", "nothing to retry"],
    };
    function topupWhy(code) {
      var r = TOPUP_WHY[code];
      return r ? tc(r[0], r[1]) : tc("未取到清单", "no list");
    }

    // 判定计数：数字前置、语言中立，四枚并排也放得下
    function verdictBadges(s) {
      var all = s.candidates || [];
      var pass = all.filter(function (c) { return c.verdict === "pass"; });
      // 磁力：文件类规则要推完才判得了，既不算通过也不算未知
      var wait = all.filter(function (c) { return c.verdict === "pending"; });
      var unk = all.filter(function (c) { return c.verdict === "unknown"; });
      var bad = all.filter(function (c) { return c.verdict === "fail"; });
      var out = [countBadge("gr", "check", pass.length,
        "通过筛选 " + pass.length + " 个", pass.length + " passed")];
      if (wait.length) out.push(countBadge("cy", "magnet", wait.length,
        wait.length + " 个缺清单", wait.length + " without list"));
      if (unk.length) out.push(countBadge("ye", "alert", unk.length,
        unk.length + " 个待确认", unk.length + " to check"));
      if (bad.length) out.push(countBadge("", "x", bad.length,
        "规则淘汰 " + bad.length + " 个", bad.length + " rejected"));
      // 补不到清单：三个字，原因只在 tooltip 里说（弹窗不新增行）
      var tp = s.topup || {};
      if (tp.reason === "no_content") {
        out.push(badgeIco("ye", "alert", tc("无清单", "No list"),
          tc("补两轮仍无清单：" + topupWhy(tp.why), "No list after top-up: " + (tp.why || ""))));
      }
      if (s.reject) out.push(rejectBadge(s));
      if (s.hold) out.push(lockMark());
      return out;
    }

    // 已否决：磁力推完拿到清单，命中落选规则又被撤回的那一条。语义和锁一样
    // （不自动推送），所以紧挨着锁出现，理由是「为什么撤回来」。
    function rejectBadge(s) {
      var r = s.reject || {};
      var why = (r.rules || []).join(" / ");
      return badgeIco("re", "ban", tc("已否决", "Vetoed"),
        tc("推送后复核命中：" + (why || "落选规则"), "Vetoed after push: " + (why || "rule failed")));
    }

    // 待处理卡不再写成句子：数量进徽章，次数与下次时间各占一枚
    function pendingBadges(s) {
      var scr = s.screen || {};
      var cands = (s.candidates || []).length;
      var autoOn = !!((ctrl && ctrl.control && ctrl.control.autoSearch));
      var out = [];
      if (cands) out.push(countBadge("", "search", cands,
        "搜到 " + cands + " 个候选", cands + " candidates"));
      if (scr.pass) out.push(countBadge("gr", "check", scr.pass,
        "通过筛选 " + scr.pass + " 个", scr.pass + " passed"));
      if (scr.pending) out.push(countBadge("cy", "magnet", scr.pending,
        scr.pending + " 个缺清单", scr.pending + " without list"));
      if (scr.unknown) out.push(countBadge("ye", "alert", scr.unknown,
        scr.unknown + " 个待确认", scr.unknown + " to check"));
      if (scr.fail) out.push(countBadge("", "x", scr.fail,
        "规则淘汰 " + scr.fail + " 个", scr.fail + " rejected"));
      if (s.status === "captured" && !isWsp()) {
        out.push(badgeIco("", "search",
          autoOn ? tc("待自动搜索", "Auto search") : tc("待手动搜索", "Search by hand"),
          autoOn ? tc("轮到时自动搜索", "searched when its turn comes")
            : tc("自动搜索已关，需要手动点搜索", "auto search is off, click Search")));
      }
      if (s.attempts) out.push(badgeIco("", "refresh",
        tc("第" + s.attempts + "次", "#" + s.attempts),
        tc("已试 " + s.attempts + " 次", "tried " + s.attempts + " times")));
      // 「下次 …」是排给自动搜索的计划时间，不是历史记录。自动搜索关着时没人会
      // 执行它，时间过了也还留在那儿——这两种情况都不显示，免得看着像待办
      if (autoOn && s.nextSearchAt && s.nextSearchAt * 1000 > Date.now()) {
        out.push(badgeIco("", "clock",
          tc("下次 " + clockText(s.nextSearchAt), "next " + clockText(s.nextSearchAt)),
          tc("下次自动搜索时间", "next search time")));
      }
      if (isWsp() && s.status === "captured") out.push(badgeIco("", "download",
        tc("待加片", "To add"), tc("等下一次自动加片", "waits for the next auto add")));
      if (s.reject) out.push(rejectBadge(s));
      if (s.hold) out.push(lockMark());
      return out;
    }

    // 标题里的 VR 标记：VR / VR180 / VR360 / KMPVR / SIVR 这些站内标签
    function isVrText(t) {
      return /(^|[^a-z0-9])(8kvr|4kvr|vr180|vr360|kmpvr|sivr|vr)([^a-z0-9]|$)/i.test(String(t || ""));
    }
    // 分辨率是挑片的主要依据：和其他徽章同亮度、再压一档粗体；
    // 命中「设置 → 筛选规则 → 分辨率」里勾选的那几档时，翻成绿色并加一枚 √。
    // 只看规则，不看工具条那个「全部分辨率」视图筛选——否则整屏都会绿。
    function resBadge(c) {
      var picked = (ruleForm && ruleForm.res) || [];
      var hit = (!!c.resolution && picked.indexOf(c.resolution) >= 0) ||
        (picked.indexOf("vr") >= 0 && isVrText(c.title));
      return h("span", {
        className: "sb-badge sb-badge--res" + (hit ? " is-h-gr" : " is-h-tx2"),
        title: hit ? tc("命中分辨率筛选", "matches the resolution filter")
          : tc("分辨率", "Resolution"),
      }, hit ? ico("check") : null, c.resolution);
    }
    // 已完成卡的分辨率：优先用推种时记下的，旧记录按种子标题去候选里找
    function doneRes(p, s) {
      if (p.resolution) return p.resolution;
      var cs = (s && s.candidates) || [];
      for (var i = 0; i < cs.length; i++) {
        if (p.name && cs[i].title === p.name && cs[i].resolution) return cs[i].resolution;
      }
      return "";
    }
    function iconBtn(name, title, onClick, cls) {
      return h("button", {
        className: "sb-icb" + (cls ? " " + cls : ""), title: title,
        onClick: onClick, "aria-label": title,
      }, ico(name));
    }

    function tile(key, coverNode, body, foot, canPick) {
      var k = String(key);
      var picking = selOn && canPick !== false;
      var picked = picking && !!sel[k];
      return h("article", {
        className: "sb-tile" + (picking ? " is-pick" : "") + (picked ? " is-sel" : ""),
        key: key,
        onClick: picking ? function (e) {
          var t = e.target;
          if (t && t.closest && t.closest("button, a, .sb-shot--btn, .sb-title--btn")) return;
          toggleSel(k);
        } : null,
      },
        coverNode,
        h("div", { className: "sb-tile-body" }, body.filter(Boolean)),
        foot && foot.length ? h("div", { className: "sb-tile-foot" }, foot.filter(Boolean)) : null);
    }

    // 列表上方的一条：左边一句话（连接状态 / 条数），右边这一屏的批量动作。
    // 窄屏只留左边那句话，按钮搬进工具条的「更多」。
    function listBar(meta, buttons, wide, cls) {
      var shown = (buttons || []).filter(Boolean);
      return h("div", { className: "sb-listbar" + (wide ? " sb-listbar--wide" : "") + (cls ? " " + cls : "") },
        h("div", { className: "sb-listbar-meta" }, meta),
        shown.length ? h("div", { className: "sb-listbar-btns" }, shown) : null);
    }

    // 分组头：图标 + 名字 + 计数 pill + 右侧折叠箭头。整行可点收起。
    function groupHead(key, hue, iconName, label, n, extra) {
      var folded = !!fold[key];
      return h("button", {
        className: "sb-gh is-h-" + hue + (folded ? " is-fold" : ""),
        onClick: function () {
          var next = Object.assign({}, fold);
          next[key] = !next[key];
          setFold(next);
        },
      },
        ico(iconName),
        h("span", { className: "sb-gh-name" }, label),
        h("span", { className: "sb-gn" }, n),
        h("span", { className: "sb-gh-tail" }, extra || null),
        ico("chevron", "sb-gh-caret"));
    }

    // 封面 + 标题是进详情的入口；卡片本身不响应点击，里面的按钮才不会被吃掉。
    function openDetail(sid) { setDetailId(String(sid)); setDlId(""); setRejFolded(true); }
    function openDl(sid) { setDlId(String(sid)); setDetailId(""); }

    // 封面左下角只说明这个场景是按什么搜的，不重复正文里的标题：
    // 番号命中显示番号，标题 / 演员 / 工作室命中显示对应短标签。
    // 旧记录没存类型，退回显示搜索词原文。
    function searchBadge(s) {
      var q = String(s.query || "");
      var kind = s.queryKind || "";
      var code = String(s.code || "");
      if (kind === "code" || (q && q === code)) return code || q;
      if (kind === "title") return tc("标题", "Title");
      if (kind === "studio_perf") return tc("片商+演员", "Studio + performer");
      if (kind === "date_perf") return tc("日期+演员", "Date + performer");
      // 旧记录（搜索词带日期后缀）
      if (kind === "performer") return tc("演员+日期", "Performer + date");
      if (kind === "studio") return tc("工作室+日期", "Studio + date");
      if (q) {
        // 旧记录没存类型：按后端当时的拼法反推
        var date = String(s.date || "");
        var names = (s.performers || []).slice(0, 2).filter(Boolean);
        var perf = (names.join(" ") + (date ? " " + date : "")).trim();
        var title = String(s.title || "").split(/\s+/).filter(Boolean).slice(0, 8).join(" ");
        if (title && q === title) return tc("标题", "Title");
        if (perf && q === perf) return tc("演员+日期", "Performer + date");
        if (s.studio && q === String(s.studio) + (date ? " " + date : "")) {
          return tc("工作室+日期", "Studio + date");
        }
        return q;
      }
      if (code) return code;
      return s.title ? tc("标题", "Title") : "";
    }

    // 封面：左下搜索方式（没有就不占位），右下日期（下载中让位给百分比）。
    // 日期是场景自己的发行日：补档场景最常问的就是「这是哪一年的片」。
    function coverOf(s, badgeNode, prog, onOpen, canPick) {
      var shot = shotOf[s.id] || s.shot || "";
      var broken = shotBroken[s.id];
      var day = s.dateOnCover ? String(s.date || "") : "";
      var picking = selOn && canPick !== false;
      var picked = picking && !!sel[String(s.id)];
      var term = searchBadge(s);
      return h("div", {
        className: "sb-shot sb-shot--btn" + (prog != null ? " has-prog" : ""),
        onClick: picking ? function () { toggleSel(s.id); } : (onOpen || function () { openDetail(s.id); }),
        title: picking ? tc("勾选", "Select") : tc("查看详情", "Open details"),
      },
        shot && !broken
          ? h("img", {
            src: shot, alt: "", loading: "lazy",
            onError: function () {
              var o = {}; o[s.id] = true; setShotBroken(Object.assign({}, shotBroken, o));
            },
          })
          : h("span", { className: "sb-shot-ph sb-lib" }, s.code || "—"),
        selOn && canPick !== false
          ? h("span", { className: "sb-shot-check" + (picked ? " is-on" : "") },
            picked ? ico("check") : null)
          : null,
        term ? h("span", { className: "sb-shot-code sb-lib", title: s.query || term }, term) : null,
        badgeNode || null,
        prog == null ? null : h("div", { className: "sb-shot-prog" },
          h("i", { style: { width: prog + "%" } })),
        prog != null
          ? h("span", { className: "sb-shot-pct" }, prog + "%")
          : day ? h("span", { className: "sb-shot-date sb-lib", title: tc("发行日期", "Release date") },
            day) : null);
    }

    // noDate：日期已经挪到封面右下角了，这行就不再重复一遍
    function sceneLine(s, noDate) {
      var bits = [(s.performers || []).join(" / "), noDate ? "" : s.date, s.studio].filter(Boolean);
      return h("div", { className: "sb-meta" + (bits.length ? " sb-lib" : "") },
        bits.join(" · ") || "—");
    }

    // 库内容标记：sb-lib 只说明「这串来自 Stash 库」，插件自己的统计、种子名不加，
    // 外部遮蔽插件据此只遮库内容。类名本身不参与任何样式。
    // 一行里混了库内容与插件统计时（「演员 · 大小 · 3 小时前」），库那截单独包一层。
    function libLine(main, rest) {
      var out = [];
      if (main) out.push(main === "—" ? "—" : h("span", { className: "sb-lib" }, main));
      (rest || []).forEach(function (x) { if (x) out.push(" · ", x); });
      return out.length ? out : "—";
    }

    // 一行灰字的副标题，按顺序取第一个有的字段组合
    function sceneSub(s) {
      // 顺序与详情弹窗一致：演员 · 日期 · 工作室（日期在前、工作室在后）
      return [(s.performers || []).join(" / "), s.date, s.studio].filter(Boolean).join(" · ") || "—";
    }

    // Two rows at most: whatever does not fit collapses into a "+3" chip, so a
    // scene with fifteen tags cannot push the cover out of proportion.
    function chipRow(items, max, cls) {
      var list = (items || []).filter(Boolean);
      if (!list.length) return null;
      var shown = list.slice(0, max);
      var rest = list.length - shown.length;
      return h("div", { className: "sb-tags " + (cls || "") },
        shown.map(function (t) { return h("span", { className: "sb-tag sb-lib", key: t }, t); }),
        rest > 0 ? h("span", {
          className: "sb-tag sb-tag-more", title: list.slice(max).join("、"),
        }, "+" + rest) : null);
    }

    // 全部候选都免费时，「免费」是常态而不是信息；只有混合时才值得提示。
    function allFree(s) {
      var cs = s.candidates || [];
      return cs.length > 0 && cs.every(function (c) { return !!c.freeleech; });
    }

    // 候选的物理属性：分辨率 / 体积 / 做种 / 来源站 / 免比率 / 补档后缀
    // compact = 卡片与列表行：来源站名太长，会把一行徽章挤到裁切，省略它。
    function releaseBadges(c, compact, hideFree) {
      var out = [];
      if (c.resolution) out.push(resBadge(c));
      if (c.size) out.push(badge("", humanSize(c.size)));
      if (c.seeders != null) out.push(badgeIco("", "seed", c.seeders, tc("做种数", "seeders")));
      if (c.indexer && !compact) {
        out.push(badgeIco("", "folder", c.indexer, tc("来源站", "indexer")));
      }
      if (c.freeleech && !hideFree) out.push(badge("gr", tc("免比率", "Freeleech"),
        tc("站点把这条标为免费：下载量不计入分享率",
          "The tracker marks this freeleech: the download does not count against your ratio")));
      if (c.tag) out.push(badge("or", c.tag, tc("标题里带着这个词", "This word appears in the release name")));
      return out;
    }

    // 弹窗番号行：番号 ・ 日期 ・ 工作室，三段共用同一枚分隔点与同一档间距。
    // 曾经把日期与工作室拼成一个串（内部用「 · 」），结果两处间距一宽一窄。
    function modalIdRow(code, bits) {
      var out = [h("span", { className: "sb-modal-code sb-lib", key: "code" }, code || "—")];
      (bits || []).filter(Boolean).forEach(function (t, i) {
        out.push(h("span", { className: "sb-modal-dot", key: "d" + i }, "・"));
        out.push(h("span", { className: "sb-modal-sub sb-lib", key: "t" + i, title: t }, t));
      });
      return h("div", { className: "sb-modal-code-row" }, out);
    }

    // 下载页的数值拆成两块：
    //   line —— 状态徽章右边那一行（进度、做种）
    //   nums —— 进度条下面那一行（大小、速度、剩余、入组日期）
    // 卡片与弹窗没有进度条，两块直接拼成一条。
    // metOut：速度与剩余交给列表行的主徽章下面，不进徽章区。
    function dlPieces(p, sc, opts) {
      var o = opts || {};
      var line = [], nums = [];
      if (o.pct && !p.ready) {
        line.push(badge("cy", pct(p.progress) + "%",
          tc("已下载 " + pct(p.progress) + "%", pct(p.progress) + "% downloaded")));
      }
      if (p.seeders) {
        line.push(badgeIco("", "seed", String(p.seeders),
          tc("做种 " + p.seeders + " 个", p.seeders + " seeds")));
      }
      if (p.size) {
        nums.push(badge("", o.both && !p.ready
          ? humanSize(p.downloaded) + " / " + humanSize(p.size)
          : humanSize(p.size),
          o.both && !p.ready
            ? tc("已下载 / 总大小", "Downloaded / total")
            : tc("文件大小", "Size")));
      }
      if (!o.metOut) nums.push.apply(nums, metBadges(p));
      // 日期 = 进入这个分组的时间：下载中看 pushedAt，待入库看 readyAt（老记录退回 pushedAt）
      var at = p.ready ? Number(p.readyAt || p.pushedAt || 0) : Number(p.pushedAt || 0);
      if (at) {
        nums.push(dateBadge(at, p.ready ? "进入待入库：" : "进入下载：",
          p.ready ? "Ready: " : "Added: "));
      }
      return { line: line.filter(Boolean), nums: nums.filter(Boolean) };
    }

    // 速度与预计剩余：都是「正在跑」的属性。列表行里速度挂在主徽章下面
    // （≥641 时），手机上主徽章整列隐藏，速度回到徽章区跟在百分比后面；
    // 卡片与弹窗里两项照旧排在大小之后。
    function speedBadge(p) {
      if (p.ready || !p.dlspeed) return null;
      return badgeIco("", "download", humanSize(p.dlspeed) + "/s", tc("下载速度", "Speed"));
    }
    function etaBadge(p) {
      if (p.ready || !p.eta || etaText(p.eta) === "—") return null;
      return badgeIco("", "hourglass", etaText(p.eta), tc("预计剩余", "Time left"));
    }
    function metBadges(p) {
      return [speedBadge(p), etaBadge(p)].filter(Boolean);
    }

    // 卡片 / 下载弹窗用：合成一条（大小在前，其余跟在后面）
    function dlBadges(p, sc, opts) {
      var x = dlPieces(p, sc, opts);
      return x.nums.concat(x.line);
    }

    // 为什么是这条：三态理由 chip。ok=支持，no=缺失（红字），na=只是无法判断。
    function reasonChip(kind, text) {
      return h("span", { className: "sb-rc is-" + kind }, text);
    }
    function reasonChips(s, c) {
      var out = [];
      var title = String(c.title || "").toLowerCase();
      var flat = title.replace(/[^a-z0-9]/g, "");
      if (s.code) {
        // 番号比对前两边都去掉连字符与空格：同一条资源在站点上的写法并不统一
        var code = String(s.code).toLowerCase().replace(/[^a-z0-9]/g, "");
        out.push(flat.indexOf(code) >= 0
          ? reasonChip("ok", tc("番号命中", "code matched"))
          : reasonChip("no", tc("标题无番号", "no code in name")));
      }
      if (s.date) {
        var d = String(s.date).replace(/[^0-9]/g, "");
        out.push(flat.indexOf(d) >= 0 || title.indexOf(String(s.date)) >= 0
          ? reasonChip("ok", tc("日期命中", "date matched"))
          : reasonChip("na", tc("标题无日期", "no date in name")));
      }
      // 短词只占一枚 chip：有清单就标已预取；名额之外没排队的单独标出来
      if (c.prefetched) out.push(reasonChip("ok", tc("已预取", "prefetched")));
      else if (c.overQuota) out.push(reasonChip("na", tc("未筛选", "not queued")));
      else if (c.isMagnet) out.push(reasonChip("na", tc("缺清单", "no list")));
      else if (c.hasContent === false) out.push(reasonChip("na", tc("未取到清单", "list not fetched")));
      return out;
    }
    function reasonRow(s, c) {
      var chips = reasonChips(s, c);
      return chips.length ? h("div", { className: "sb-rcs" }, chips) : null;
    }

    // Every card here is already in the tab it belongs to, so "Found" or
    // "Imported" says nothing. A badge is only worth the space when it marks
    // something a glance cannot tell: a freeleech release, or a -C/-U/-UC
    // re-upload.
    function topCandidate(s) {
      var pass = (s.candidates || []).filter(function (c) {
        return c.verdict === "pass" || c.verdict === "pending";
      });
      return pass.slice().sort(function (a, b) {
        return (b.score || 0) - (a.score || 0) || (b.seeders || 0) - (a.seeders || 0);
      })[0];
    }

    function badgeOf(s) {
      var best = topCandidate(s);
      if (!best) return null;
      if (best.freeleech && !allFree(s)) {
        return h("span", {
          className: "sb-pill is-h-gr",
          title: tc("站点把这条标为免费：下载量不计入分享率",
            "The tracker marks this freeleech: the download does not count against your ratio"),
        }, tc("免比率", "Freeleech"));
      }
      if (best.tag) return h("span", { className: "sb-pill is-h-or" }, best.tag);
      return null;
    }

    function candRow(s, c, opts) {
      var o = opts || {};
      var i = (s.candidates || []).indexOf(c);
      var pushing = busy === "push:" + s.id;
      // pending（磁力待复核）也能推：文件类规则要推完才判得了，推完立刻判一次
      var pass = c.verdict === "pass" || c.verdict === "pending";
      return h("div", {
        className: "sb-cand" + (c.verdict === "fail" ? " is-off" : "") + (o.best ? " is-best" : ""),
        key: (c.infohash || c.title || i) + "",
      },
        h("div", { className: "sb-cand-main" },
          h("div", { className: "sb-cand-title sb-lib", title: c.title }, c.title),
          h("div", { className: "sb-row-badges", style: { marginTop: "5px" } },
            releaseBadges(c, false, allFree(s))),
          c.failed && c.failed.length
            ? h("div", { className: "sb-rcs" },
              h("span", { className: "sb-rc is-no" }, tc("卡在 ", "failed ") + c.failed.join(" / ")))
            : reasonRow(s, c)),
        h("div", { className: "sb-cand-side" },
          h("button", {
            className: "sb-btn sb-btn-sm" + (pass ? "" : " sb-btn-ghost"),
            disabled: pushing,
            onClick: function () { doPush(s.id, i); },
          }, pass ? tc("推送", "Push") : tc("强推", "Push anyway"))));
    }

    // 列表行：封面+进度条 | 详情 | 主徽章（状态） | 其他徽章 | 动作按钮。
    // 桌面五栏（状态 10%、其他徽章 25%、按钮按内容宽，其他徽章区一直铺到按钮前）；
    // ≤759 收成两行：状态留在标题右端，其他徽章落到详情下面、不越过按钮区；
    // ≤640 主徽章整列隐藏（状态由分组头与封面说话）
    function rowOf(o) {
      var k = String(o.key);
      var picking = selOn && o.pick !== false;
      var picked = picking && !!sel[k];
      var onHit = picking ? function () { toggleSel(k); } : o.onOpen;
      var marks = (o.badges || []).filter(Boolean);
      return h("div", {
        className: "sb-row" + (picking ? " is-pick" : "") + (picked ? " is-sel" : ""),
        key: o.key,
        onClick: picking ? function (e) {
          var t = e.target;
          if (t && t.closest && t.closest("button, a, .sb-row-shot, .sb-row-title")) return;
          toggleSel(k);
        } : null,
      },
        h("div", { className: "sb-row-shotwrap" },
          h("div", {
            className: "sb-row-shot",
            onClick: onHit,
            title: picking ? tc("勾选", "Select") : tc("查看详情", "Open details"),
          },
            o.shot ? h("img", { src: o.shot, alt: "", loading: "lazy" })
              : h("span", { className: "sb-shot-ph sb-lib" }, o.code || "—"),
            picking
              ? h("span", { className: "sb-shot-check" + (picked ? " is-on" : "") },
                picked ? ico("check") : null)
              : null),
          // 进度条搬到封面外面（封面里那条会被裁切、也和封面本身的边框打架）
          o.prog == null ? null : h("div", { className: "sb-row-bar" },
            h("i", { style: { width: o.prog + "%" } }))),
        h("div", { className: "sb-row-main" },
          h("div", { className: "sb-row-title" + (o.lib ? " sb-lib" : ""), title: o.title, onClick: onHit },
            o.title || tc("（无标题）", "(no title)")),
          o.sub ? h("div", { className: "sb-row-sub" }, o.sub) : null,
          o.release ? h("div", {
            className: "sb-row-release sb-lib" + (o.releaseIcon ? " sb-row-release--ico" : ""),
            title: o.release,
          }, o.releaseIcon ? ico("history") : null,
            o.releaseIcon ? h("span", { className: "sb-row-release-t" }, o.release) : o.release) : null),
        o.state ? h("div", { className: "sb-row-state" }, o.state) : null,
        marks.length ? h("div", { className: "sb-row-others" }, marks) : null,
        h("div", { className: "sb-row-act" }, (o.actions || []).filter(Boolean)));
    }

    function pendingCard(s) {
      var isBusy = busy === "search:" + s.id;
      var marks = pendingBadges(s);
      var body = [
        h("div", {
          className: "sb-tile-title sb-title--btn sb-lib", title: s.title,
          onClick: openOf(s.id),
        }, s.title || tc("（无标题）", "(no title)")),
        sceneLine(s, true),
        marks.length ? h("div", { className: "sb-score" }, marks) : null,
      ];
      if (s.error) body.push(h("div", { className: "sb-meta sb-err" }, s.error));
      // 发行日期搬到封面右下角，正文那行只留「演员 · 工作室」
      return tile(s.id, coverOf(Object.assign({}, s, { dateOnCover: true }),
        statusPill(s.status)),
        body,
        [
          isWsp()
            ? h("button", {
              className: "sb-btn sb-btn-md", disabled: busy === "push:" + s.id,
              onClick: function () { doPush(s.id, 0); },
            }, ico("download"), tc("交给 Whisparr", "Send to Whisparr"))
            : h("button", {
              className: "sb-btn sb-btn-md", disabled: isBusy,
              onClick: function () { doSearch(s.id); },
            }, isBusy ? tc("搜索中…", "Searching…") : tc("立即搜索", "Search")),
          iconBtn("ban", tc("搁置", "Park"), function () { doIgnore(s.id, false); },
            "hv-warn"),
        ]);
    }

    function pendingRow(s) {
      var isBusy = busy === "search:" + s.id;
      return rowOf({
        key: s.id, code: s.code, title: s.title, lib: true,
        shot: shotOf[s.id] || s.shot || "",
        sub: libLine(sceneSub(s)),
        onOpen: function () { openDetail(s.id); },
        state: statusPill(s.status),
        badges: pendingBadges(s),
        actions: [
          isWsp()
            ? iconBtn("download", tc("交给 Whisparr", "Send to Whisparr"),
              function () { doPush(s.id, 0); }, "is-acc")
            : iconBtn("search", tc("立即搜索", "Search"), function () { doSearch(s.id); },
              isBusy ? "is-busy" : ""),
          iconBtn("ban", tc("搁置", "Park"), function () { doIgnore(s.id, false); }, "hv-warn"),
        ],
      });
    }

    function resultCard(s) {
      var all = s.candidates || [];
      var pass = all.filter(function (c) { return c.verdict === "pass"; });
      // 磁力候选（pending）也能当最佳：文件类规则推完就判，不该把它挡在门外
      var best = pass.concat(all.filter(function (c) { return c.verdict === "pending"; })).sort(function (a, b) {
        return (b.score || 0) - (a.score || 0) || (b.seeders || 0) - (a.seeders || 0);
      })[0];
      var bestIdx = best ? all.indexOf(best) : -1;
      var pushing = busy === "push:" + s.id;
      var body = [
        h("div", {
          className: "sb-tile-title sb-title--btn sb-lib", title: s.title,
          onClick: openOf(s.id),
        }, s.title || tc("（无标题）", "(no title)")),
        sceneLine(s, true),
        h("div", { className: "sb-score" }, verdictBadges(s)),
      ];
      if (best) {
        // 绿块本身就是「最佳」的那个：不再挂文字标签，窄屏标题没地方被它挤
        body.push(h("div", { className: "sb-best" },
          h("div", { className: "sb-cand-title sb-lib", title: best.title }, best.title),
          h("div", { className: "sb-row-badges", style: { marginTop: "4px" } },
            releaseBadges(best, true, allFree(s)))));
      }
      // 同样是待处理这一屏：发行日期在封面右下角，正文只留「演员 · 工作室」
      return tile(s.id, coverOf(Object.assign({}, s, { dateOnCover: true }), badgeOf(s)), body, [
        best ? h("button", {
          className: "sb-btn sb-btn-md", disabled: pushing,
          onClick: function () { doPush(s.id, bestIdx); },
        }, ico("download"), pushing ? tc("推送中…", "Pushing…") : tc("推送最佳", "Push best")) : null,
        iconBtn("list", tc("详情", "Details"), function () { openDetail(s.id); }),
      ]);
    }

    function resultRow(s) {
      var all = s.candidates || [];
      var pass = all.filter(function (c) { return c.verdict === "pass"; });
      // 磁力候选（pending）也能当最佳：文件类规则推完就判，不该把它挡在门外
      var best = pass.concat(all.filter(function (c) { return c.verdict === "pending"; })).sort(function (a, b) {
        return (b.score || 0) - (a.score || 0) || (b.seeders || 0) - (a.seeders || 0);
      })[0];
      var bestIdx = best ? all.indexOf(best) : -1;
      var pushing = busy === "push:" + s.id;
      return rowOf({
        key: s.id, code: s.code, title: s.title, lib: true,
        shot: shotOf[s.id] || s.shot || "",
        sub: libLine(sceneSub(s)),
        release: best ? best.title : "",
        onOpen: function () { openDetail(s.id); },
        state: h("div", { className: "sb-score sb-score--row" }, verdictBadges(s)),
        badges: best ? releaseBadges(best, true, allFree(s)) : [],
        actions: [
          best ? iconBtn("download", tc("推送最佳", "Push best"),
            function () { doPush(s.id, bestIdx); }, "is-acc" + (pushing ? " is-busy" : "")) : null,
          iconBtn("list", tc("详情", "Details"), function () { openDetail(s.id); }),
        ],
      });
    }

    // 任务状态：ready 优先（可入库），其余走 SMETA；missing 单独一个
    function progStateOf(p) {
      if (p.ready) return "downloaded";
      if (p.state === "missing") return "missing";
      return "pushed";
    }

    // 多选只开放给这一屏能执行的动作：下载页只能选还在下载器里、没丢的行，
    // 入库页三组都能选（待入库→入库 / 失败→移除失败 / 已关联→删除记录）。
    function pickableOf(p) {
      if (p.status === "imported") return tab === "done";
      if (p.ready) return tab === "done";
      return tab === "downloading" && p.state !== "missing";
    }

    function progressCard(p) {
      var importing = busy === "import:" + p.sceneId;
      var acting = busy === "torrent:" + p.sceneId;
      var paused = isPaused(p.state);
      var done = pct(p.progress);
      var sc = byId[p.sceneId] || {};
      var head = sc.title || p.code || p.name || "";
      var body = [
        h("div", { className: "sb-tile-title sb-lib", title: head },
          head || tc("（无标题）", "(no title)")),
        h("div", { className: "sb-meta sb-lib", title: p.name }, p.name || ""),
        // 大小只报总大小（50.5MB / 13.1GB 太长，卡片上只看总大小）；
        // 速度 / 剩余 / 做种 / 日期照旧，卡片信息区最多两行由 CSS 裁
        h("div", { className: "sb-score" }, dlBadges(p, sc, { pct: false })),
      ];
      if (p.error) body.push(h("div", {
        className: "sb-fail", title: p.error,
      }, p.error));
      var foot = [];
      if (p.ready) foot.push(h("button", {
        className: "sb-btn sb-btn-md", disabled: importing,
        onClick: function () { doImport(p.sceneId); },
      }, ico(p.error ? "refresh" : "download"),
        importing ? tc("入库中…", "Importing…")
          : p.error ? tc("重试入库", "Retry import") : tc("入库", "Import")));
      if (!isWsp() && !p.ready && p.state !== "missing") foot.push(iconBtn(
        paused ? "play" : "pause",
        paused ? tc("继续", "Resume") : tc("暂停", "Pause"),
        function () { doTorrent(p, paused ? "resume" : "pause"); },
        // 继续 = 动作（橙）；暂停 = 危险（黄）。语义表见 CSS「按钮颜色语义」
        (paused ? "hv-acc" : "hv-risk") + (acting ? " is-busy" : "")));
      if (!isWsp() && dlRetryable(p)) foot.push(iconBtn("refresh",
        tc("重试", "Retry"), function () { doTorrent(p, "retry"); },
        acting ? "is-busy" : ""));
      foot.push(iconBtn("trash", tc("移除", "Remove"),
        function () { doTorrent(p, "remove"); }, "hv-warn"));
      return tile(p.sceneId, coverOf({
        id: p.sceneId, code: p.code || "", query: sc.query || "",
        queryKind: sc.queryKind || "", title: sc.title || "",
        date: sc.date || "", studio: sc.studio || "", performers: sc.performers || [],
        shot: p.shot || sc.shot || "",
      }, p.error ? failPill()
        : p.ready ? statusPill("downloaded")
          : paused ? pausedPill()
            : (dlStatePill(p) || statusPill(progStateOf(p))), p.ready ? null : done,
        function () { openDl(p.sceneId); }, pickableOf(p)), body, foot, pickableOf(p));
    }

    function progressRow(p) {
      var importing = busy === "import:" + p.sceneId;
      var acting = busy === "torrent:" + p.sceneId;
      var paused = isPaused(p.state);
      var done = pct(p.progress);
      var sc = byId[p.sceneId] || {};
      // 列表行：大小只报总大小（「已下载 / 总大小」留给弹窗）。
      // ≥641：速度挂在「下载中」主徽章下面，徽章区是 百分比 / 剩余 / 大小 / 做种 / 日期；
      // ≤640：主徽章整列隐藏，速度这份换到徽章区里、紧跟百分比（两份由 CSS 二选一）
      var pc = dlPieces(p, sc, { both: false, metOut: true });
      var spd = speedBadge(p);
      var dres = doneRes(p, sc);
      var marks = [(p.ready ? null : badge("cy", done + "%",
        tc("已下载 " + done + "%", done + "% downloaded"))),
      spd ? h("span", { className: "sb-row-met-inline", key: "spd" }, spd) : null,
      // 分辨率：跟待处理行的位置一致，紧跟在百分比后面；已选定的种子不判命中，不上绿
      dres ? h("span", {
        className: "sb-badge sb-badge--res is-h-tx2", key: "res",
        title: tc("分辨率", "Resolution"),
      }, dres) : null,
      etaBadge(p)].concat(pc.nums).concat(pc.line)
        .filter(Boolean);
      var pill = p.error ? failPill()
        : p.ready ? statusPill("downloaded")
          : paused ? pausedPill()
            : (dlStatePill(p) || statusPill(progStateOf(p)));
      return rowOf({
        key: p.sceneId, code: p.code,
        pick: pickableOf(p),
        title: sc.title || p.code || p.name, lib: true,
        shot: p.shot || sc.shot || "",
        // 进度、大小、速度都在状态列里了，副标题那行就不重复——列表行少一行才不臃肿
        sub: "",
        release: p.error ? p.error : (p.name || ""),
        prog: p.ready ? null : done,
        onOpen: function () { openDl(p.sceneId); },
        state: spd
          ? h("div", { className: "sb-row-statecol" }, pill,
            h("span", { className: "sb-row-met" }, spd))
          : pill,
        // 其他徽章单占一列：百分比 / 剩余 / 大小 / 做种 / 日期（手机上百分比 / 速率 / 剩余 …）
        badges: marks,
        actions: [
          p.ready ? iconBtn(p.error ? "refresh" : "download",
            p.error ? tc("重试入库", "Retry import") : tc("入库", "Import"),
            function () { doImport(p.sceneId); }, "is-acc" + (importing ? " is-busy" : "")) : null,
          !isWsp() && !p.ready && p.state !== "missing" ? iconBtn(paused ? "play" : "pause",
            paused ? tc("继续", "Resume") : tc("暂停", "Pause"),
            function () { doTorrent(p, paused ? "resume" : "pause"); },
            (paused ? "hv-acc" : "hv-risk") + (acting ? " is-busy" : "")) : null,
          !isWsp() && dlRetryable(p) ? iconBtn("refresh", tc("重试", "Retry"),
            function () { doTorrent(p, "retry"); }, acting ? "is-busy" : "") : null,
          !p.ready ? iconBtn("trash", tc("移除", "Remove"),
            function () { doTorrent(p, "remove"); }, "hv-warn") : null,
          iconBtn("list", tc("详情", "Details"), function () { openDl(p.sceneId); }, "sb-act-detail"),
        ],
      });
    }

    // 连接状态一行：下载器通不通 + 守护心跳。并入列表条左侧，不再单占一行。
    function connLine() {
      var d = (ctrl && ctrl.daemon) || {};
      var ok = conn ? conn.ok : true;
      var dn = dlName();
      return h("span", { className: "sb-conn" + (ok ? " is-ok" : " is-bad") },
        h("span", { className: "sb-dot" }),
        h("span", { className: "sb-conn-text" },
          ok ? tc(dn + " 已连接", dn + " connected")
            : tc(dn + " 连接失败：", dn + " failed: ") + ((conn && conn.error) || "")),
        h("span", { className: "sb-meta" },
          d.alive
            ? tc("守护中 · " + agoText(d.ago) + "前心跳", "worker alive · " + agoText(d.ago) + " ago")
            : tc("页面驱动，关页即停", "Page-only · stops on close")));
    }

    function autoFlags(c) {
      var flags = [
        isWsp() ? null : ["autoSearch", tc("自动搜索", "Search")],
        ["autoPush", isWsp() ? tc("自动加片", "Add") : tc("自动推送", "Push")],
        ["autoImport", tc("自动入库", "Import")],
      ].filter(Boolean);
      return flags.map(function (f, i) {
        var isOn = !!c[f[0]];
        return h("button", {
          className: "sb-auto-flag" + (isOn ? " is-on" : ""),
          key: i,
          title: isOn ? tc("点击关闭", "Click to turn off") : tc("点击开启", "Click to turn on"),
          onClick: function () { flipFlag(f[0]); },
        },
          h("i", { className: "sb-auto-dot" }),
          f[1]);
      });
    }

    function flipFlag(key) {
      var c = (ctrl && ctrl.control) || {};
      if (!ctrl) return;
      var next = Object.assign({}, c);
      next[key] = !next[key];
      var label = { autoSearch: tc("自动搜索", "Search"),
        autoPush: isWsp() ? tc("自动加片", "Add") : tc("自动推送", "Push"),
        autoImport: tc("自动入库", "Import") }[key] || key;
      saveControl(next, label + (next[key] ? tc(" 已开", " on") : tc(" 已关", " off")));
    }

    function autoBar() {
      var c = (ctrl && ctrl.control) || {};
      var d = (ctrl && ctrl.daemon) || {};
      var keys = isWsp() ? ["autoPush", "autoImport"] : ["autoSearch", "autoPush", "autoImport"];
      var on = keys.filter(function (k) { return c[k]; }).length;
      var flags = autoFlags(c);
      // 窄屏三个开关藏起来，改从工具条的「更多」里点（同一组按钮，换了个位置）
      MEXTRA.push(h("div", { className: "sb-auto-flags", key: "auto-mob" }, autoFlags(c)));
      return h("div", { className: "sb-autobar" + (on === 0 ? " is-idle" : "") },
        h("div", { className: "sb-auto-flags" }, flags),
        h("span", { className: "sb-meta" },
          on === 0 ? tc("自动化全部关闭，不会自己动", "all automation off")
            : d.stopping ? tc("正在停止，等这一轮跑完", "stopping")
              : d.alive ? tc("守护中 · " + agoText(d.ago) + "前心跳", "worker alive · " + agoText(d.ago) + " ago")
                : tc("页面驱动，关页即停", "Page-only · stops on close")),
        d.alive ? null : h("button", {
          className: "sb-btn sb-btn-sm", disabled: busy === "daemon",
          onClick: toggleDaemon,
        }, tc("后台运行", "Keep running")),
        // 设置改成图标按钮：英文 Settings 是这行最后一个撑宽的词，窄屏上会换行
        h("button", {
          className: "sb-icb", title: tc("设置", "Settings"),
          "aria-label": tc("设置", "Settings"),
          onClick: function () { switchTab("settings"); },
        }, ico("gear")));
    }

    function doneCard(p) {
      var s = byId[p.sceneId] || {};
      var res = doneRes(p, s);
      var marks = [];
      // 已完成只看「这片是多少分辨率」，不判命中，所以不上绿、不加 √
      if (res) marks.push(h("span", {
        className: "sb-badge sb-badge--res is-h-tx2",
        title: tc("分辨率", "Resolution"),
      }, res));
      if (p.size) marks.push(badge("", humanSize(p.size), tc("文件大小", "Size")));
      if (p.at) marks.push(dateBadge(p.at, "进入已关联：", "Linked: "));
      var body = [
        h("div", {
          className: "sb-tile-title sb-title--btn sb-lib", title: s.title || p.name,
          onClick: openOf(p.sceneId, openDl),
        }, s.title || p.code || p.name || "—"),
        sceneLine(s),
      ];
      if (marks.length) body.push(h("div", { className: "sb-score" }, marks));
      return tile(p.sceneId, coverOf({
        id: p.sceneId, code: p.code || s.code || "",
        shot: p.shot || s.shot || "",
      }, statusPill("imported"), null, function () { openDl(p.sceneId); }), body, [
        h("a", { className: "sb-btn sb-btn-md sb-btn-link", href: appUrl("/scenes/" + p.sceneId) },
          tc("打开", "Open")),
      ]);
    }

    function doneRow(p) {
      var s = byId[p.sceneId] || {};
      return rowOf({
        key: p.sceneId, code: p.code || s.code, title: s.title || p.code || p.name, lib: true,
        shot: p.shot || s.shot || "",
        sub: libLine(sceneSub(s), [humanSize(p.size)]),
        release: p.name || "",
        onOpen: function () { openDl(p.sceneId); },
        state: statusPill("imported"),
        badges: [p.at ? dateBadge(p.at, "进入已关联：", "Linked: ") : null,
          s.hold ? lockMark() : null],
        actions: [h("a", {
          className: "sb-icb", href: appUrl("/scenes/" + p.sceneId), target: "_blank",
          rel: "noreferrer", title: tc("打开场景", "Open scene"),
        }, ico("external"))],
      });
    }

    function ignoredCard(s) {
      var last = s.lastChosen || {};
      var cands = (s.candidates || []).length;
      // 来源已经不在这张卡上重复：分组标题（已删除下载 / 手动搁置）就是来源
      var body = [
        h("div", {
          className: "sb-tile-title sb-title--btn sb-lib", title: s.title,
          onClick: openOf(s.id),
        }, s.title || s.code || "—"),
        sceneLine(s),
      ];
      var marks = [];
      if (cands) {
        marks.push(countBadge("", "search", cands,
          cands + " 个候选", cands + " candidates"));
      }
      var parkedAt = s.parkedAt || s.holdAt || 0;
      if (parkedAt) marks.push(timeBadge(parkedAt, "进入搁置：", "Parked: "));
      // 搁置 = 不会自己动，和别的 tab 一样用锁图标说明
      marks.push(lockMark());
      if (marks.length) body.push(h("div", { className: "sb-score" }, marks));
      // 删掉的是哪个种子：历史图标 + 完整标题，桌面/手机都留着这一行，不截断
      if (last.title) {
        body.push(h("div", {
          className: "sb-hist",
          title: tc("上次删掉：" + last.title, "Last removed: " + last.title),
        }, ico("history"),
          h("span", { className: "sb-hist-t" }, last.title)));
      }
      return tile(s.id, coverOf(s, statusPill("ignored")), body, [
        h("button", {
          className: "sb-btn sb-btn-md sb-btn-ghost",
          onClick: function () { doIgnore(s.id, true); },
        }, ico("plus"), tc("恢复", "Restore")),
      ]);
    }

    function ignoredRow(s) {
      var last = s.lastChosen || {};
      var cands = (s.candidates || []).length;
      return rowOf({
        key: s.id, code: s.code, title: s.title, lib: true,
        shot: shotOf[s.id] || s.shot || "",
        sub: libLine(sceneSub(s)),
        release: last.title || "",
        releaseIcon: true,
        onOpen: function () { openDetail(s.id); },
        state: statusPill("ignored"),
        badges: [cands ? countBadge("", "search", cands,
            cands + " 个候选", cands + " candidates") : null,
          timeBadge(s.parkedAt || s.holdAt || 0, "进入搁置：", "Parked: "),
          lockMark()].filter(Boolean),
        actions: [iconBtn("plus", tc("恢复", "Restore"), function () { doIgnore(s.id, true); },
          "hv-acc")],
      });
    }

    // ─── rule form ────────────────────────────────────────────────────────
    // The DSL stays the storage format; this form only writes the lines it
    // owns and keeps everything else verbatim, so nothing the user typed can
    // be lost by touching a dropdown.
    var RES_CHOICES = ["4320p", "2160p", "1080p", "720p", "vr"];
    var FORMAT_CHOICES = ["mp4", "mkv", "wmv", "avi", "ts", "m2ts", "mov", "m4v", "iso"];
    var FILE_SCOPE = [
      { id: "video", re: "\\.(mp4|mkv|wmv|ts|m2ts|avi|mov|m4v)$" },
      { id: "videoSub", re: "\\.(mp4|mkv|wmv|ts|m2ts|avi|mov|m4v|srt|ass|ssa|sub|idx)$" },
      { id: "all", re: "" },
    ];
    var EXCLUDE_SCOPE = [
      { id: "samples", re: "(^|/)samples?/" },
      { id: "none", re: "" },
    ];
    var SHARE_CHOICES = [
      { v: 0, zh: "不过滤", en: "Off" },
      { v: 0.1, zh: "≥ 10%", en: "≥ 10%" },
      { v: 0.3, zh: "≥ 30%（默认）", en: "≥ 30% (default)" },
      { v: 0.6, zh: "≥ 60%", en: "≥ 60%" },
    ];
    // 取清单强度：三档预设，数字与后端 PREFETCH_PRESETS 一一对应。
    // 深档写明代价的代价：磁力多时下载器加删更频繁、整体更慢，别让人以为白拿。
    var PREFETCH_LEVELS = [
      { id: "light", zh: "轻 · 12 颗 / 90 秒", en: "Light · 12 / 90s" },
      { id: "normal", zh: "标准 · 24 颗 / 3 分钟", en: "Standard · 24 / 3min" },
      { id: "deep", zh: "深 · 40 颗 / 4 分钟（更慢）", en: "Deep · 40 / 4min (slower)" },
    ];

    function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\|/]/g, "\\$&"); }
    // 空格是分隔符，也是别人文件名里的排版（「最 新 位 址 獲 取」）。粘带空格的短语
    // 进来时会碎成一堆单字，`新` 这种词几乎命中一切；连着的单个汉字拼回一个词。
    // 后端 plain_words / pref_tokens 走同一口径。
    var CJK1 = /^[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]$/;
    function mergeCjk(tokens) {
      var out = [], run = "";
      for (var i = 0; i < tokens.length; i++) {
        var t = tokens[i];
        if (CJK1.test(t)) { run += t; continue; }
        if (run) { out.push(run); run = ""; }
        out.push(t);
      }
      if (run) out.push(run);
      return out;
    }
    function wordsOf(s) {
      return mergeCjk(String(s || "").split(/[\s,，、]+/).filter(function (w) { return !!w; }));
    }
    function mbLine(mb) {
      var n = Number(mb) || 0;
      if (n >= 1024) return "video_bytes >= " + (Math.round(n / 102.4) / 10) + "G";
      return "video_bytes >= " + Math.round(n) + "M";
    }
    function mbFromRaw(raw) {
      var m = /^([\d.]+)\s*([KMGTPkmgtp])?/.exec(String(raw).trim());
      if (!m) return "";
      var n = parseFloat(m[1]);
      var u = (m[2] || "").toUpperCase();
      var f = { K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024, P: 1024 * 1024 * 1024 }[u];
      if (!f) return String(Math.round(n / 1024 / 1024));   // bare bytes
      return String(Math.round(n * f));
    }
    function emptyForm() {
      return { minSeed: "", res: [], minMB: "", maxFiles: "", must: "", ban: "", banPack: "", fmt: [], extra: "" };
    }
    function parseForm(text) {
      var f = emptyForm();
      var extra = [];
      String(text || "").split("\n").forEach(function (line) {
        var s = line.trim();
        if (!s) return;
        var m = /^([a-z_]+)\s*(!?in|!?has|>=|<=|==|>|<)\s*(.+)$/i.exec(s);
        var field = m ? m[1].toLowerCase() : "";
        var op = m ? m[2].toLowerCase() : "";
        var raw = m ? m[3].trim() : "";
        if (field === "seeders" && op === ">=") { f.minSeed = String(parseFloat(raw) || ""); return; }
        if (field === "filecount" && op === "<=") { f.maxFiles = String(parseFloat(raw) || ""); return; }
        if (field === "video_bytes" && op === ">=") { f.minMB = mbFromRaw(raw); return; }
        if (field === "resolution" && op === "in") {
          f.res = raw.replace(/^\[|\]$/g, "").split(",")
            .map(function (x) { return x.trim().replace(/^["']|["']$/g, "").toLowerCase(); })
            .filter(Boolean);
          return;
        }
        if (field === "format" && op === "in") {
          f.fmt = raw.replace(/^\[|\]$/g, "").split(",")
            .map(function (x) { return x.trim().replace(/^["']|["']$/g, "").toLowerCase(); })
            .filter(Boolean);
          return;
        }
        if (field === "title" && (op === "has" || op === "!has")) {
          var body = raw.replace(/^\/|\/[a-z]*$/gi, "");
          if (body === raw) body = raw;
          var words = body.split("|").map(function (w) {
            return w.replace(/\\(.)/g, "$1").trim();
          }).filter(Boolean);
          if (op === "has") f.must = words.join(" ");
          else f.ban = words.join(" ");
          return;
        }
        if (field === "anytext" && op === "!has") {
          var body2 = raw.replace(/^\/|\/[a-z]*$/gi, "");
          f.banPack = body2.split("|").map(function (w) {
            return w.replace(/\\(.)/g, "$1").trim();
          }).filter(Boolean).join(" ");
          return;
        }
        extra.push(s);
      });
      f.extra = extra.join("\n");
      return f;
    }
    function buildText(f) {
      var lines = [];
      if (Number(f.minSeed) > 0) lines.push("seeders >= " + Math.round(Number(f.minSeed)));
      if ((f.res || []).length) lines.push("resolution in [" + f.res.join(", ") + "]");
      if ((f.fmt || []).length) lines.push("format in [" + f.fmt.join(", ") + "]");
      if (Number(f.minMB) > 0) lines.push(mbLine(Number(f.minMB)));
      if (Number(f.maxFiles) > 0) lines.push("filecount <= " + Math.round(Number(f.maxFiles)));
      var must = wordsOf(f.must);
      if (must.length) lines.push("title has /" + must.map(escRe).join("|") + "/i");
      var ban = wordsOf(f.ban);
      if (ban.length) lines.push("title !has /" + ban.map(escRe).join("|") + "/i");
      var pack = wordsOf(f.banPack);
      if (pack.length) lines.push("anytext !has /" + pack.map(escRe).join("|") + "/i");
      if (String(f.extra || "").trim()) lines.push(String(f.extra).trim());
      return lines.join("\n");
    }
    function matchPreset(list, re) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].re === (re || "")) return list[i].id;
      }
      return "";
    }

    // ─── settings ─────────────────────────────────────────────────────────
    function field(label, control, hint) {
      return h("label", { className: "sb-field" },
        h("span", { className: "sb-field-label" }, label),
        control,
        hint ? h("span", { className: "sb-field-hint" }, hint) : null);
    }

    function patch(key, value) {
      var o = Object.assign({}, draft);
      o[key] = value;
      setDraft(o);
    }

    // 两个面板的「保存」都要跟「推送」一样：没改动就置灰。
    // 自动化：草稿 vs 后端那份（数字输入框给的是字符串，按数值比）。
    function ctrlIsDirty() {
      if (!ctrlDraft || !ctrl) return false;
      var base = ctrl.control || {};
      var flags = ["autoSearch", "autoPush", "autoImport"];
      for (var i = 0; i < flags.length; i++) {
        if (!!ctrlDraft[flags[i]] !== !!base[flags[i]]) return true;
      }
      var nums = ["maxTotalGB", "maxPerDay", "searchGap", "searchPerHour"];
      for (var j = 0; j < nums.length; j++) {
        if ((Number(ctrlDraft[nums[j]]) || 0) !== (Number(base[nums[j]]) || 0)) return true;
      }
      return false;
    }

    // 筛选规则：表单里改的、以及直接改 draft 的那几个选择项，都要算进去
    function sameForm(a, b) {
      a = a || emptyForm(); b = b || emptyForm();
      function num(v) { return Number(v) || 0; }
      function list(v) {
        return (v || []).map(function (x) { return String(x).toLowerCase(); }).sort().join(",");
      }
      function words(v) { return String(v || "").trim().replace(/\s+/g, " "); }
      return num(a.minSeed) === num(b.minSeed) && num(a.maxFiles) === num(b.maxFiles)
        && num(a.minMB) === num(b.minMB)
        && list(a.res) === list(b.res) && list(a.fmt) === list(b.fmt)
        && words(a.must) === words(b.must) && words(a.ban) === words(b.ban)
        && words(a.banPack) === words(b.banPack) && words(a.extra) === words(b.extra);
    }
    function rulesIsDirty() {
      if (!draft || !rulesSaved) return false;
      if (!sameForm(ruleForm || emptyForm(), parseForm(rulesSaved.text))) return true;
      if (String(draft.fileSelect || "") !== String(rulesSaved.fileSelect || "")) return true;
      if (String(draft.fileExclude || "") !== String(rulesSaved.fileExclude || "")) return true;
      if (String(draft.unknown || "ask") !== String(rulesSaved.unknown || "ask")) return true;
      if (!!draft.preferSuffix !== !!rulesSaved.preferSuffix) return true;
      if (!!draft.preferAdFile !== !!rulesSaved.preferAdFile) return true;
      // 词表按集合比：换顺序不算改动，改大小写也不算（大小写不影响匹配）。
      if (prefKey(draft.suffixList) !== prefKey(rulesSaved.suffixList)) return true;
      if (prefKey(draft.adFileList) !== prefKey(rulesSaved.adFileList)) return true;
      if (String(draft.prefetchLevel || "normal") !== String(rulesSaved.prefetchLevel || "normal")) return true;
      if (!!draft.fallbackVerify !== !!rulesSaved.fallbackVerify) return true;
      if (Number(draft.fallbackCount || 2) !== Number(rulesSaved.fallbackCount || 2)) return true;
      if (Math.abs(Number(draft.fileMinShare) - Number(rulesSaved.fileMinShare)) > 1e-6) return true;
      return false;
    }

    // 守护的 lastAction 是紧凑代码（search:166:captured、gate:4.3GB + … > 10GB），
    // 状态行只有一行宽，这里翻成人话：{ 正常, 失败 } 两套说法。
    var ACTION_TEXT = {
      starting: ["未运行", "not running", "", ""],
      capture: ["捕获到新场景", "captured", "捕获失败", "capture failed"],
      import: ["入库", "import", "入库失败", "import failed"],
      screen: ["快照", "screen", "快照失败", "screen failed"],
      push: ["推送", "push", "推送失败", "push failed"],
      search: ["搜索", "search", "搜索失败", "search failed"],
      skip: ["跳过", "skip", "", ""],
      gate: ["推送受限", "push gated", "", ""],
      qb: ["", "", "下载器报错", "downloader error"],
      whisparr: ["", "", "Whisparr 报错", "Whisparr error"],
      // 补取（K51）：补到 / 补不到 / 搁置，日志里别露原始码
      "topup:ok": ["补到清单", "list fetched", "", ""],
      "topup:miss": ["补不到清单", "no list", "", ""],
      "topup:hold": ["无清单搁置", "held: no list", "", ""],
      topup: ["", "", "补取清单失败", "top-up failed"],
    };

    function actionText(code) {
      var s = String(code || "");
      var i = s.indexOf(":");
      var head = i < 0 ? s : s.slice(0, i);
      var rest = i < 0 ? "" : s.slice(i + 1);
      var bad = head.slice(-1) === "!";
      if (bad) head = head.slice(0, -1);
      var def = ACTION_TEXT[head];
      if (!def) return s;
      var label = bad ? tc(def[2], def[3]) : tc(def[0], def[1]);
      if (!label) return s;
      if (head === "gate") return rest ? label + "（" + rest + "）" : label;
      if (head === "search" && rest === "cap") return tc("已达每小时上限", "hourly cap");
      var arg = rest.split(":")[0];
      return /^\d+$/.test(arg) ? label + " #" + arg : label;
    }

    function automationPanel() {
      if (!ctrlDraft) return h("div", { className: "sb-empty" }, tc("加载中…", "Loading…"));
      var d = (ctrl && ctrl.daemon) || {};
      var alive = !!d.alive;
      var gi = (ctrl && ctrl.gate) || { used: 0, limit: 0, open: true };
      var sh = (ctrl && ctrl.search) || { hour: 0 };
      var hourN = sh.hour || 0;
      var perH = Number(ctrlDraft.searchPerHour);
      var searchLine = !isWsp() ? " · " + (perH > 0
        ? tc("本小时搜索 " + hourN + "/" + perH, hourN + "/" + perH + " this hour")
        : tc("本小时搜索 " + hourN, hourN + " this hour")) : "";
      var switches = [
        isWsp() ? null : { key: "autoSearch", label: tc("捕获 → 搜索", "Capture → search"),
          hint: tc("新空场景自动搜，搜不到逐级退避", "Searches new empty scenes; misses back off") },
        { key: "autoPush", label: isWsp() ? tc("捕获 → 加片", "Capture → add")
            : tc("筛选 → 推送", "Filter → push"),
          hint: isWsp() ? tc("新空场景自动交给 Whisparr", "Hands new empty scenes to Whisparr")
            : tc("规则全过才推，无法判定按规则区处置", "Only what passes every rule") },
        { key: "autoImport", label: tc("下载 → 入库", "Download → import"),
          hint: isWsp() ? tc("Whisparr 导入后自动扫描、合并，不搬文件", "Scans and merges after Whisparr imports; files stay put")
            : tc("下载完自动扫描、关联，不搬文件", "Scans and links on finish; files stay put") },
      ].filter(Boolean);
      function toggle(key, checked) {
        var o = Object.assign({}, ctrlDraft);
        o[key] = checked;
        setCtrlDraft(o);
      }
      function num(key, value) {
        var o = Object.assign({}, ctrlDraft);
        o[key] = value;
        setCtrlDraft(o);
      }
      return h("section", { className: "sb-panel sb-panel--auto" },
        panelHead("clock", "自动化", "Automation",
          h("span", { className: "sb-panel-tag" },
            alive ? tc("守护中 · " + agoText(d.ago) + "前", "worker alive · " + agoText(d.ago) + " ago")
              : d.stopping ? tc("正在停止", "stopping")
                : tc("守护未运行", "worker stopped"))),
        h("div", { className: "sb-toggles" }, switches.map(function (sw) {
          return h("label", { className: "sb-toggle sb-toggle--row", key: sw.key },
            h("span", { className: "sb-toggle-text" },
              h("b", null, sw.label),
              h("span", { className: "sb-meta" }, sw.hint)),
            h("input", {
              type: "checkbox", checked: !!ctrlDraft[sw.key],
              onChange: function (e) { toggle(sw.key, e.target.checked); },
            }));
        })),
        h("div", { className: "sb-grid2 sb-grid2--cards" },
          field(tc("总量上限 GB", "Total limit GB"),
            h("input", {
              className: "sb-input", type: "number", min: "0", step: "1",
              value: ctrlDraft.maxTotalGB,
              onChange: function (e) { num("maxTotalGB", e.target.value); },
            }), tc("未入库的下载总量，0 = 不限", "In-flight bytes, 0 = no limit")),
          field(tc("每日条数", "Per day"),
            h("input", {
              className: "sb-input", type: "number", min: "0", step: "1",
              value: ctrlDraft.maxPerDay,
              onChange: function (e) { num("maxPerDay", e.target.value); },
            }), tc("24 小时内最多推几条，0 = 不限", "Pushes per 24 h, 0 = no limit"))),
        isWsp() ? null : h("div", { className: "sb-grid2 sb-grid2--cards" },
          field(tc("搜索间隔 秒", "Search gap s"),
            h("input", {
              className: "sb-input", type: "number", min: "0", step: "1",
              value: ctrlDraft.searchGap,
              onChange: function (e) { num("searchGap", e.target.value); },
            }), tc("查完一次要等这么久才查下一次，0 = 不限", "Min seconds after one query before the next, 0 = off")),
          field(tc("每小时搜索", "Searches / hour"),
            h("input", {
              className: "sb-input", type: "number", min: "0", step: "1",
              value: ctrlDraft.searchPerHour,
              onChange: function (e) { num("searchPerHour", e.target.value); },
            }), tc("每小时最多查几次，0 = 不限", "Indexer queries per hour, 0 = no cap"))),
        h("div", { className: "sb-actions sb-actions--foot" },
          h("span", { className: "sb-meta" },
            gi.limit > 0
              ? tc("占用 " + humanSize(gi.used) + " / " + humanSize(gi.limit) + (gi.open ? "" : " · 已触顶"),
                humanSize(gi.used) + " / " + humanSize(gi.limit) + (gi.open ? "" : " · at limit"))
              : tc("占用 " + humanSize(gi.used), humanSize(gi.used) + " in flight"),
            searchLine,
            d.lastAction ? " · " + tc("最近：", "last: ") + actionText(d.lastAction) : ""),
          // 两个按钮绑成一组：换行时一起下去，不要一个在上一行、一个在下一行
          h("div", { className: "sb-btn-row" },
            h("button", {
              className: "sb-btn sb-btn-md", disabled: busy === "control" || !ctrlIsDirty(),
              onClick: function () { saveControl(ctrlDraft); },
            }, tc("保存", "Save")),
            h("button", {
              className: "sb-btn sb-btn-md sb-btn-ghost", disabled: busy === "daemon",
              onClick: toggleDaemon,
            }, alive ? tc("停止守护", "Stop worker") : tc("启动守护", "Start worker")))));
    }

    function rulesPanel() {
      if (!draft) return h("div", { className: "sb-empty" }, tc("加载中…", "Loading…"));
      var f = ruleForm || emptyForm();
      function setF(key, value) {
        var o = {};
        Object.keys(f).forEach(function (k) { o[k] = f[k]; });
        o[key] = value;
        setRuleForm(o);
      }
      function toggleRes(r) {
        var list = (f.res || []).slice();
        var i = list.indexOf(r);
        if (i >= 0) list.splice(i, 1); else list.push(r);
        setF("res", list);
      }
      function toggleFmt(x) {
        var list = (f.fmt || []).slice();
        var i = list.indexOf(x);
        if (i >= 0) list.splice(i, 1); else list.push(x);
        setF("fmt", list);
      }
      function pickPreset(key, list, id) {
        var hit = list.filter(function (x) { return x.id === id; })[0];
        patch(key, hit ? hit.re : (draft[key] || ""));
      }
      // 一次改多个键：patch() 只带一个键，连着调两次第二次会从旧 draft 起手。
      function patchMany(obj) {
        var o = Object.assign({}, draft);
        Object.keys(obj).forEach(function (k) { o[k] = obj[k]; });
        setDraft(o);
      }
      // 勾选是开关，词表是「匹配什么」。勾上但词表空 = 用内置默认填好，
      // 免得出现「勾着却不生效」；词表清空（失焦时）才自动取消勾选。
      function prefToggle(onKey, listKey, on, text, setText) {
        if (!on) { patch(onKey, false); return; }
        var list = prefTokens(text);
        if (!list.length) {
          list = prefTokens((defaults || {})[listKey] || []);
          setText(list.join(", "));
        }
        var o = {};
        o[onKey] = true;
        o[listKey] = list;
        patchMany(o);
      }
      function prefEdit(listKey, text) {
        var o = {};
        o[listKey] = prefTokens(text);
        patchMany(o);
      }
      function prefBlur(onKey, text) {
        if (prefTokens(text).length) return;
        var o = {};
        o[onKey] = false;
        patchMany(o);
      }
      // 表里的两行和勾选项的文案都跟着词表走，改了值就不再写着 -C/-U/-UC。
      var sufLabel = prefLabel(prefTokens(draft.suffixList), true);
      var adLabel = prefLabel(prefTokens(draft.adFileList), false);
      var selId = matchPreset(FILE_SCOPE, draft.fileSelect);
      var excId = matchPreset(EXCLUDE_SCOPE, draft.fileExclude);
      var prefetchLevelId = PREFETCH_LEVELS.some(function (o) { return o.id === draft.prefetchLevel; })
        ? draft.prefetchLevel : "normal";
      var shareId = "";
      SHARE_CHOICES.forEach(function (s) {
        if (Math.abs(Number(draft.fileMinShare) - s.v) < 0.001) shareId = String(s.v);
      });
      var numInput = function (key, hint, step) {
        return h("input", {
          className: "sb-input", type: "number", min: "0", step: step || "1",
          value: f[key], placeholder: tc("不限", "any"),
          onChange: function (e) { setF(key, e.target.value); },
        });
      };
      return h("section", { className: "sb-panel sb-panel--rules sb-panel--wide" },
        panelHead("check", "筛选规则", "Rules",
          h("span", { className: "sb-meta" },
            tc("全部满足才通过", "Every rule must pass"))),
        h("div", { className: "sb-form" },
          h("div", { className: "sb-form-row" },
            field(tc("最低做种", "Min seeders"), numInput("minSeed"),
              tc("低于这个数的不要", "Releases below this are dropped")),
            field(tc("最多文件数", "Max files"), numInput("maxFiles"),
              tc("整包塞太多零碎文件的不要", "Keeps out packs of many small files")),
            field(tc("视频最少体积 MB", "Min video size MB"),
              numInput("minMB", "", "10"),
              tc("整包视频总量，1000 = 1GB；磁力按整包体积算", "Total video bytes; 1000 = 1GB. Magnets use the release size"))),
          h("div", { className: "sb-form-row" },
            h("div", { className: "sb-field sb-field-wide" },
              h("span", { className: "sb-field-label" }, tc("分辨率", "Resolution")),
              h("div", { className: "sb-chips" },
                (function () {
                  // 规则里已经写了但不在预设里的档（如 480p）也画出来，否则点别的
                  // 档位重写这一行时会被悄悄丢掉
                  var chips = RES_CHOICES.slice();
                  (f.res || []).forEach(function (r) {
                    if (chips.indexOf(r) < 0) chips.push(r);
                  });
                  return chips.map(function (r) {
                    var on = (f.res || []).indexOf(r) >= 0;
                    return h("button", {
                      key: r, type: "button",
                      className: "sb-chip" + (on ? " is-on" : ""),
                      onClick: function () { toggleRes(r); },
                    }, r === "vr" ? "VR" : r);
                  });
                })(),
                h("span", { className: "sb-field-hint" },
                  (f.res || []).length ? tc("只留选中的", "Only these")
                    : tc("不选 = 不限", "None selected = any"))))),
          h("div", { className: "sb-form-row" },
            h("div", { className: "sb-field sb-field-wide" },
              h("span", { className: "sb-field-label" }, tc("视频格式", "Video format")),
              h("div", { className: "sb-chips" },
                FORMAT_CHOICES.map(function (x) {
                  var on = (f.fmt || []).indexOf(x) >= 0;
                  return h("button", {
                    key: x, type: "button",
                    className: "sb-chip" + (on ? " is-on" : ""),
                    onClick: function () { toggleFmt(x); },
                  }, x.toUpperCase());
                }),
                h("span", { className: "sb-field-hint" },
                  (f.fmt || []).length
                    ? tc("只留选中的；取消 ISO 即忽略 ISO 资源", "Only these; untick ISO to ignore ISO releases")
                    : tc("不选 = 不限", "None selected = any"))))),
          h("div", { className: "sb-form-row" },
            field(tc("标题必须包含", "Title must contain"),
              h("input", {
                className: "sb-input", value: f.must, spellCheck: false,
                placeholder: tc("空格分隔，可不填", "Space separated"),
                onChange: function (e) { setF("must", e.target.value); },
              })),
            field(tc("标题排除", "Title must not contain"),
              h("input", {
                className: "sb-input", value: f.ban, spellCheck: false,
                placeholder: tc("空格分隔，可不填", "Space separated"),
                onChange: function (e) { setF("ban", e.target.value); },
              }))),
          h("div", { className: "sb-form-row" },
            h("div", { className: "sb-field sb-field-wide" },
              h("span", { className: "sb-field-label" },
                tc("整包拉黑关键词", "Reject the whole release")),
              h("input", {
                className: "sb-input", value: f.banPack, spellCheck: false,
                placeholder: tc("例如：乐鱼 第一会所", "e.g. a watermark or a spam site"),
                onChange: function (e) { setF("banPack", e.target.value); },
              }),
              h("span", { className: "sb-field-hint" },
                tc("标题或任一文件名命中就不要；空格分隔",
                  "Hit in the title or any file name drops it; space separated")))),
          h("div", { className: "sb-form-row" },
            field(tc("下载哪些文件", "Which files"),
              h("select", {
                className: "sb-input", value: selId || "custom",
                onChange: function (e) { pickPreset("fileSelect", FILE_SCOPE, e.target.value); },
              }, FILE_SCOPE.map(function (o) {
                var zh = o.id === "video" ? "只要视频" : o.id === "videoSub" ? "视频 + 字幕" : "全部文件";
                var en = o.id === "video" ? "Videos only" : o.id === "videoSub" ? "Videos + subtitles" : "Everything";
                return h("option", { value: o.id, key: o.id }, tc(zh, en));
              }).concat(selId ? [] : [h("option", { value: "custom", key: "custom" },
                tc("自定义", "Custom"))]))),
            field(tc("样片目录", "Sample clips"),
              h("select", {
                className: "sb-input", value: excId || "custom",
                onChange: function (e) { pickPreset("fileExclude", EXCLUDE_SCOPE, e.target.value); },
              }, EXCLUDE_SCOPE.map(function (o) {
                return h("option", { value: o.id, key: o.id },
                  o.id === "samples" ? tc("跳过", "Skip") : tc("一起下", "Download"));
              }).concat(excId ? [] : [h("option", { value: "custom", key: "custom" },
                tc("自定义", "Custom"))])),
              tc("种子里的 Sample 短片", "The Sample clip some releases carry")),
            field(tc("小文件门槛", "Small files"),
              h("select", {
                className: "sb-input", value: shareId || "custom",
                onChange: function (e) {
                  if (e.target.value !== "custom") patch("fileMinShare", e.target.value);
                },
              }, SHARE_CHOICES.map(function (s) {
                return h("option", { value: String(s.v), key: s.v }, tc(s.zh, s.en));
              }).concat(shareId ? [] : [h("option", { value: "custom", key: "custom" },
                tc("自定义", "Custom"))])),
              tc("低于正片这个体积比例的附带文件不下", "Attached files below this share of the main video")),
            field(tc("规则无法判定时", "When undecidable"),
              h("select", {
                className: "sb-input", value: draft.unknown || "ask",
                onChange: function (e) { patch("unknown", e.target.value); },
              }, ["ask", "allow", "reject"].map(function (k) {
                return h("option", { value: k, key: k }, UNKNOWN_POLICY[k]());
              })), tc("只对非文件类的未知字段生效；磁力缺清单时先补取",
                "Only for non-file unknowns; magnets are checked after push"))),
          h("details", { className: "sb-adv" },
            h("summary", null, tc("其他规则（高级）", "Other rules (advanced)")),
            h("div", { className: "sb-rank" },
              h("div", { className: "sb-rank-head" },
                tc("怎么选出「最佳」", "How the best release is picked")),
              h("div", { className: "sb-rank-row" },
                h("span", null, tc("番号出现在标题里", "Code in the release name")),
                h("code", null, "+0.6")),
              h("div", { className: "sb-rank-row" },
                h("span", null, tc("发布日期出现在标题里", "Release date in the name")),
                h("code", null, "+0.2")),
              h("div", { className: "sb-rank-row" },
                h("span", null, tc("搜索词其余部分的重合度", "Rest of the query, by overlap")),
                h("code", null, "≤ +0.2")),
              h("div", { className: "sb-rank-row" },
                h("span", null, sufLabel
                  ? tc("带 " + sufLabel + " 后缀（需勾选，靠前加分多）", "Tagged " + sufLabel + " (if ticked, earlier scores higher)")
                  : tc("补档后缀（需勾选）", "Re-upload suffix (if ticked)")),
                h("code", null, "≤ +0.25")),
              h("div", { className: "sb-rank-row" },
                h("span", null, adLabel
                  ? tc("包内有 " + adLabel + " 文件（需勾选）", "Ships a " + adLabel + " note (if ticked)")
                  : tc("含站址文件（需勾选）", "Ships an address note (if ticked)")),
                h("code", null, "+0.30")),
              h("span", { className: "sb-field-hint" },
                tc("只在推送前算一次、只在已通过的候选里比，同分取做种多的；分数不参与淘汰，也不参与推后复核",
                  "Scored once, before push, only among candidates that already passed; ties go to more seeders. The score never rejects anything and is not recalculated after push"))),
            h("div", { className: "sb-prefs" },
              h("div", { className: "sb-pref" },
                h("label", { className: "sb-check-inline" },
                  h("input", {
                    type: "checkbox", checked: !!draft.preferSuffix,
                    onChange: function (e) {
                      prefToggle("preferSuffix", "suffixList", e.target.checked, suffixText, setSuffixText);
                    },
                  }),
                  h("span", null, sufLabel
                    ? tc("带 " + sufLabel + " 后缀的优先", "Prefer " + sufLabel + " re-uploads")
                    : tc("带补档后缀的优先", "Prefer re-upload suffixes"))),
                h("input", {
                  className: "sb-input sb-pref-input", value: suffixText, spellCheck: false,
                  disabled: !draft.preferSuffix,
                  placeholder: tc("例如 UC, LTX, U, C", "e.g. UC, LTX, U, C"),
                  onChange: function (e) {
                    setSuffixText(e.target.value);
                    prefEdit("suffixList", e.target.value);
                  },
                  onBlur: function () { prefBlur("preferSuffix", suffixText); },
                }),
                h("span", { className: "sb-field-hint" },
                  tc("靠前的加分多；只认番号后的 - / _ / 空格",
                    "Earlier scores higher; only after the code, behind - / _ / space"))),
              h("div", { className: "sb-pref" },
                h("label", { className: "sb-check-inline" },
                  h("input", {
                    type: "checkbox", checked: !!draft.preferAdFile,
                    onChange: function (e) {
                      prefToggle("preferAdFile", "adFileList", e.target.checked, adText, setAdText);
                    },
                  }),
                  h("span", null, adLabel
                    ? tc("含 " + adLabel + " 文件的优先", "Prefer releases with a " + adLabel + " note")
                    : tc("含站址文件的优先", "Prefer releases with an address note"))),
                h("input", {
                  className: "sb-input sb-pref-input", value: adText, spellCheck: false,
                  disabled: !draft.preferAdFile,
                  placeholder: tc("例如 最新位址獲取, 社區最新情報",
                    "e.g. 最新位址獲取, 社區最新情報"),
                  onChange: function (e) {
                    setAdText(e.target.value);
                    prefEdit("adFileList", e.target.value);
                  },
                  onBlur: function () { prefBlur("preferAdFile", adText); },
                }),
                h("span", { className: "sb-field-hint" },
                  tc("按文件名包含匹配；只在推送前加分，磁力的清单要到预取/补取后才有，排序不等它（复核不改排序）",
                    "Substring match on file names; pre-push only -- a magnet's file list arrives later, and the post-push check never re-ranks")))),
            // 自动化复核：两项都影响后台行为、改动频率低，放在规则块最下面。
            // 一左一右，和上面「两条排序偏好」同一套网格，窄屏各自整行。
            h("div", { className: "sb-prefs sb-prefs--even" },
              h("div", { className: "sb-pref" },
                h("label", { className: "sb-field-label" }, tc("取清单强度", "File-list effort")),
                h("select", {
                  className: "sb-input", value: prefetchLevelId,
                  onChange: function (e) { patch("prefetchLevel", e.target.value); },
                }, PREFETCH_LEVELS.map(function (o) {
                  return h("option", { value: o.id, key: o.id }, tc(o.zh, o.en));
                })),
                h("span", { className: "sb-field-hint" },
                  tc("搜索后后台补清单的数量与时长；改动从下一次搜索起生效",
                    "How many file lists are fetched in the background; applies from the next search"))),
              h("div", { className: "sb-pref" },
                h("div", { className: "sb-fb-head" },
                  h("label", { className: "sb-check-inline" },
                    h("input", {
                      type: "checkbox", checked: !!draft.fallbackVerify,
                      onChange: function (e) { patch("fallbackVerify", e.target.checked); },
                    }),
                    h("span", null, tc("磁力补取", "Top-up lists"))),
                  h("span", { className: "sb-fb-count" + (draft.fallbackVerify ? "" : " is-off") },
                    tc("每轮", "per round"),
                    h("input", {
                      className: "sb-input sb-fb-num", type: "number", min: 1, max: 5,
                      value: String(draft.fallbackCount == null ? 2 : draft.fallbackCount),
                      disabled: !draft.fallbackVerify,
                      onChange: function (e) { patch("fallbackCount", e.target.value); },
                    }),
                    tc("颗", "lists"))),
                h("span", { className: "sb-field-hint" },
                  tc("推前再取一轮；两轮都没有就留手动",
                    "One more round before pushing; left to you after two empty rounds")))),
            h("div", { className: "sb-extra" },
              h("span", { className: "sb-field-label" }, tc("规则原文（逐行）", "Rule text, one per line")),
              h("textarea", {
                className: "sb-textarea", rows: 4, spellCheck: false,
                value: f.extra || "",
                placeholder: "largest_video_share >= 0.2",
                onChange: function (e) { setF("extra", e.target.value); },
              }),
              h("span", { className: "sb-field-hint" },
                tc("一行一条条件，原样生效。上面选的分辨率 / 格式 / 标题会拼成这些行；两条排序偏好只存进规则，不写这里",
                  "One condition per line, applied verbatim. The resolution / format / title picked above become these lines; the two ranking preferences are stored separately"))))),
        ruleErrors.length
          ? h("div", { className: "sb-errors" }, ruleErrors.map(function (e) {
            return h("div", { className: "sb-err", key: e.line },
              tc("第 " + e.line + " 行", "Line " + e.line) + " · " + e.text + " — " + e.error);
          }))
          : null,
        h("div", { className: "sb-actions" },
          h("button", {
            className: "sb-btn sb-btn-md", disabled: busy === "rules" || !rulesIsDirty(),
            onClick: function () {
              saveRules(Object.assign({}, draft, { text: buildText(ruleForm || emptyForm()) }));
            },
          }, tc("保存规则", "Save rules")),
          h("button", {
            className: "sb-btn sb-btn-md sb-btn-ghost", disabled: busy === "rules" || !defaults,
            // 只把整块表单填回默认，不落盘：保存留给「保存规则」，
            // 用户点完这里看到的是保存按钮亮起来，而不是已经写进去了。
            onClick: function () {
              if (!defaults) return;
              setRuleForm(parseForm(defaults.text));
              setDraft(Object.assign({}, defaults));
              applyRuleTexts(defaults);
            },
          }, tc("恢复默认", "Defaults"))));
    }

    function ruleLine(r, total) {
      var killed = r.fail + ((evalResult && evalResult.unknown === "reject") ? r.unknown : 0);
      return h("div", { className: "sb-rule" + (killed ? " is-hit" : ""), key: r.line },
        h("code", { className: "sb-rule-text" }, r.text),
        h("span", { className: "sb-meta" },
          killed + "/" + total + " " + tc("淘汰", "rejected")),
        r.unknown ? h("span", { className: "sb-meta sb-unknown" },
          r.unknown + " " + tc("未知", "unknown")) : null);
    }

    function evalRows() {
      return (evalResult.candidates || []).map(function (r, i) {
        var bits = [(r.seeders || 0) + tc(" 做种", " seeds"), humanSize(r.size)];
        if (r.resolution) bits.push(r.resolution);
        if (r.indexer) bits.push(r.indexer);
        if (r.select) {
          bits.push(tc("选集 " + r.select.kept + "/" + r.select.total + " · " + humanSize(r.select.bytes),
            "picks " + r.select.kept + "/" + r.select.total + " · " + humanSize(r.select.bytes)));
          if (r.select.note) bits.push(tc("回退：最大视频", "fallback: largest"));
        }
        if (r.isMagnet) bits.push(tc("磁力", "magnet"));
        if (r.error) bits.push(r.error);
        return h("div", {
          className: "sb-cand sb-cand-eval" + (r.outcome === "reject" ? " is-off" : ""),
          key: "e" + i,
        },
          h("div", { className: "sb-cand-main" },
            h("div", { className: "sb-cand-title sb-lib", title: r.title }, r.title),
            h("div", { className: "sb-meta" }, bits.join(" · ")),
            r.select && r.select.names && r.select.names.length && r.select.kept < r.select.total
              ? h("div", { className: "sb-meta sb-picked sb-lib" }, r.select.names.join("  "))
              : null,
            r.failed && r.failed.length
              ? h("div", { className: "sb-meta sb-err" }, tc("卡在：", "failed: ") + r.failed.join(" / "))
              : null),
          verdictPill(r.outcome));
      });
    }

    function evalPanel() {
      var total = (evalResult && evalResult.candidates) ? evalResult.candidates.length : 0;
      return h("section", { className: "sb-panel sb-panel--eval sb-panel--wide" },
        panelHead("play", "试运行", "Dry run",
          h("div", { className: "sb-head-right" },
            h("select", {
              className: "sb-input sb-select", value: evalPick || (withCands[0] && withCands[0].id) || "",
              onChange: function (e) { setEvalPick(e.target.value); },
            }, withCands.length ? withCands.map(function (s) {
              return h("option", { value: s.id, key: s.id },
                (s.code || s.title || s.id) + " · " + (s.candidates || []).length);
            }) : h("option", { value: "" }, tc("没有已搜索的场景", "nothing searched yet"))),
            h("button", {
              className: "sb-btn sb-btn-md",
              disabled: !withCands.length || !!evalBusy,
              onClick: function () { runEval(evalPick || (withCands[0] && withCands[0].id)); },
            }, evalBusy ? tc("预检中…", "Fetching…") : tc("运行", "Run")))),
        evalResult
          ? h("div", null,
            evalResult.errors && evalResult.errors.length
              ? h("div", { className: "sb-errors" }, evalResult.errors.map(function (e) {
                return h("div", { className: "sb-err", key: "x" + e.line },
                  tc("第 " + e.line + " 行", "Line " + e.line) + " · " + e.error);
              }))
              : null,
            h("div", { className: "sb-rules" },
              (evalResult.rules || []).map(function (r) { return ruleLine(r, total); })),
            h("div", { className: "sb-meta sb-eval-sum" },
              tc("未预检 " + (evalResult.pending || 0) + " 个 · 无法判定的按「" +
                UNKNOWN_POLICY[evalResult.unknown || "ask"]() + "」处理",
                (evalResult.pending || 0) + " not prefetched · unknown treated as \"" +
                UNKNOWN_POLICY[evalResult.unknown || "ask"]() + "\"")),
            h("div", { className: "sb-cands" }, evalRows()))
          : h("div", { className: "sb-empty" },
            withCands.length
              ? tc("选一个场景点运行：先抓种子清单，再逐条统计淘汰数",
                "Pick a scene and run: fetch torrents, then count what each rule kills")
              : tc("先去搜一次，才有候选可试运行", "Search something first")));
    }

    // ─── 详情弹窗（挑资源的地方）───────────────────────────────────────────
    // 只负责「这个场景有哪些资源、该推哪条」；已经在下载的场景走 dlModal。
    function detailModal() {
      if (!detailId) return null;
      var s = byId[detailId];
      if (!s) {
        // 已入库的场景退出了抓取列表，退回它自己的进度行，至少还有封面和标题
        var row = (prog || []).filter(function (p) { return p.sceneId === detailId; })[0];
        s = row ? {
          id: detailId, code: row.code, title: row.name,
          shot: row.shot, status: row.status,
        } : { id: detailId };
      }
      var cands = (s.candidates || []).slice();
      var pass = cands.filter(function (c) { return c.verdict === "pass"; });
      var wait = cands.filter(function (c) { return c.verdict === "pending"; });
      var unk = cands.filter(function (c) { return c.verdict === "unknown"; });
      var bad = cands.filter(function (c) { return c.verdict === "fail"; });
      var best = pass.concat(wait).sort(function (a, b) {
        return (b.score || 0) - (a.score || 0) || (b.seeders || 0) - (a.seeders || 0);
      })[0];
      var searching = busy === "search:" + s.id;
      var pushing = busy === "push:" + s.id;
      var shot = s.shot || shotOf[s.id] || "";
      var close = function () { setDetailId(""); };
      var actions = [
        isWsp() ? h("button", {
          className: "sb-btn sb-btn-md", disabled: pushing,
          onClick: function () { doPush(s.id, 0); },
        }, ico("download"), tc("交给 Whisparr", "Send to Whisparr"))
          : h("button", {
          className: "sb-btn sb-btn-md", disabled: searching,
          onClick: function () { doSearch(s.id); },
        }, ico("search"), searching ? tc("搜索中…", "Searching…") : tc("重新搜索", "Search again")),
        h("a", {
          className: "sb-btn sb-btn-md sb-btn-ghost sb-btn-link",
          href: appUrl("/scenes/" + s.id), target: "_blank", rel: "noreferrer",
        }, ico("external"), tc("打开场景", "Open scene")),
        s.status === "ignored" ? h("button", {
          className: "sb-btn sb-btn-md sb-btn-ghost hv-acc",
          onClick: function () { doIgnore(s.id, true); },
        }, ico("plus"), tc("恢复", "Restore")) : h("button", {
          className: "sb-btn sb-btn-md sb-btn-ghost hv-warn",
          onClick: function () { close(); doIgnore(s.id, false); },
        }, ico("ban"), tc("搁置", "Park")),
      ];

      // 补清单时这里原本是空的（没有 pass 就没有 BEST PICK），正好把进度摆上去：
      // 下面每一条都写着「强推」，不解释一句会被当成规则坏了。
      var pjCur = pj[String(s.id)];
      var pfCur = pjCur && pjCur.status === "running"
        ? { done: Number(pjCur.done || 0), total: Math.max(1, Number(pjCur.total || 1)) }
        : null;
      var pfBox = pfCur ? h("div", { className: "sb-pick sb-pick--pf" },
        h("div", { className: "sb-pick-head" },
          h("span", { className: "sb-pick-tag" }, tc("取清单中…", "Fetching lists…")),
          // 数字是「已取回几份清单 / 一共几份」，不是轮次
          h("span", { className: "sb-pick-n" },
            tc(pfCur.done + "/" + pfCur.total + " 份",
              pfCur.done + "/" + pfCur.total + " lists"))),
        h("div", { className: "sb-pick-note" },
          tc("规则要判大小和文件数，得先拿到每个种子的清单。取完这里会给出最佳候选。",
            "Size and file-count rules need each torrent's file list. The best pick lands here once they are in.")),
        h("div", { className: "sb-pf-bar" },
          h("i", { style: {
            width: Math.round((pfCur.done / pfCur.total) * 100) + "%",
          } }))) : null;

      // BEST PICK 条：一条最该推送的，理由写全，先给按钮再给列表
      var rejectBox = s.reject ? h("div", { className: "sb-pick sb-pick--rej" },
        h("div", { className: "sb-pick-head" },
          h("span", { className: "sb-pick-tag" }, tc("已否决", "VETOED")),
          pill("re", tc("推送后复核不通过", "failed the post-push check"))),
        h("div", { className: "sb-pick-name sb-lib", title: s.reject.title },
          s.reject.title || ""),
        h("div", { className: "sb-meta sb-err" },
          tc("命中：", "hit: ") + ((s.reject.rules || []).join(" / ") || "—")),
        h("div", { className: "sb-meta" },
          tc("任务已从下载器删除，场景退回待推送并锁住；要哪一条请你手动重选。",
            "Removed from the downloader. The scene is back in Results and locked; pick another one yourself."))) : null;

      var pick = (best && !pfCur) ? h("div", { className: "sb-pick" },
        h("div", { className: "sb-pick-head" },
          h("span", { className: "sb-pick-tag" }, tc("最佳选择", "BEST PICK")),
          pill("gr", tc("通过全部规则", "passed every rule"))),
        h("div", { className: "sb-pick-name sb-lib", title: best.title }, best.title || ""),
        h("div", { className: "sb-row-badges", style: { marginTop: "6px" } }, releaseBadges(best, false, allFree(s))),
        reasonRow(s, best),
        h("div", { className: "sb-pick-foot" },
          h("button", {
            className: "sb-btn sb-btn-md", disabled: pushing,
            onClick: function () { doPush(s.id, cands.indexOf(best)); },
          }, ico("download"), pushing ? tc("推送中…", "Pushing…") : tc("推送这条", "Push this one")),
          h("span", { className: "sb-meta" },
            tc("同组内按番号 / 日期 / 标题重合度排序", "Ranked by code, date and title overlap")))) : pfBox;

      // 分组头：给了 foldOpt 就是可折叠的（「已淘汰」默认收起，省得占版面）
      function group(label, hue, iconName, items, foldOpt) {
        if (!items.length) return null;
        var folded = !!(foldOpt && foldOpt.folded);
        return h("div", { className: "sb-group", key: label },
          foldOpt
            ? h("button", {
              className: "sb-gh is-h-" + hue + (folded ? " is-fold" : ""),
              onClick: foldOpt.onToggle, "aria-expanded": !folded,
            },
              ico(iconName),
              h("span", { className: "sb-gh-name" }, label),
              h("span", { className: "sb-gn" }, items.length),
              h("span", { className: "sb-gh-tail" }),
              ico("chevron", "sb-gh-caret"))
            : h("div", { className: "sb-gh is-h-" + hue, style: { cursor: "default" } },
              ico(iconName),
              h("span", { className: "sb-gh-name" }, label),
              h("span", { className: "sb-gn" }, items.length)),
          folded ? null : h("div", { className: "sb-cands" }, items.map(function (c) {
            // 取清单期间不标最佳：那只代表「已知清单里的第一」，会随进度跳动
            return candRow(s, c, { best: c === best && !pfCur, showVerdict: c !== best });
          })));
      }

      return h(ModalBack, { onClose: close },
        h("div", { className: "sb-modal" },
          h("button", { className: "sb-modal-x", onClick: close, title: tc("关闭", "Close") },
            ico("x")),
          h("div", { className: "sb-modal-head" },
            h("div", { className: "sb-modal-shot" },
              shot ? h("img", { src: shot, alt: "", loading: "lazy" })
                : h("span", { className: "sb-shot-ph sb-lib" }, s.code || "—")),
            h("div", { className: "sb-modal-info" },
              modalIdRow(s.code, [s.date, s.studio]),
              h("h2", { className: "sb-modal-title sb-lib", title: s.title },
                s.title || tc("（无标题）", "(no title)")),
              chipRow(s.performers, 7, "sb-tags--perf"),
              h("div", { className: "sb-score" },
                s.status ? statusPill(s.status) : null,
                cands.length ? badgeIco("", "search", String(cands.length),
                  tc("搜到 " + cands.length + " 个候选", cands.length + " candidates")) : null,
                cands.length ? countBadge("gr", "check", pass.length,
                  "通过筛选 " + pass.length + " 个", pass.length + " passed") : null,
                wait.length ? countBadge("cy", "magnet", wait.length,
                  wait.length + " 个缺清单", wait.length + " without list") : null,
                s.reject ? rejectBadge(s) : null,
                s.hold ? lockMark() : null,
                s.rating ? h("span", { className: "sb-meta" },
                  "★ " + (s.rating / 20).toFixed(1)) : null),
              chipRow(s.tags, 7),
              s.details ? h("p", { className: "sb-modal-details sb-lib-desc" }, s.details) : null,
              h("div", { className: "sb-modal-actions" }, actions))),
          h("div", { className: "sb-modal-body" },
            cands.length
              ? h("div", null,
                rejectBox,
                pick,
                group(tc("通过", "Passed"), "gr", "check", pass),
                group(tc("缺清单（磁力）", "No list (magnet)"), "cy", "magnet", wait),
                group(tc("待确认", "Needs a call"), "ye", "alert", unk),
                group(tc("已淘汰", "Rejected"), "tx3", "x", bad, {
                  folded: rejFolded,
                  onToggle: function () { setRejFolded(!rejFolded); },
                }))
              : h("div", { className: "sb-empty" },
                tc("这个场景还没有搜到资源。点「重新搜索」或等后台自动跑。",
                  "No releases yet. Search now, or wait for the background pass.")))));
    }

    // ─── 下载弹窗（已经在下的东西）─────────────────────────────────────────
    // 和详情弹窗分成两个：这里没有“推送 / 重新搜索”，只有进度和下载操作。
    function dlModal() {
      if (!dlId) return null;
      var p = (prog || []).filter(function (x) { return x.sceneId === dlId; })[0];
      if (!p) return null;
      var s = byId[dlId] || {};
      var done = pct(p.progress);
      // 已关联的行后端给的是 state="done" + status="imported"（ready 是 False），
      // 不能按下载行去推：state 不在 DL_STATE 表里会一路落到 progStateOf 的
      // "pushed"，徽章就一直写着「下载中」（K56 用户报的那条）。
      var imported = p.status === "imported";
      var paused = isPaused(p.state);
      var importing = busy === "import:" + dlId;
      var acting = busy === "torrent:" + dlId;
      var shot = p.shot || s.shot || shotOf[dlId] || "";
      var close = function () { setDlId(""); };

      // 数值行和卡片、列表行同源：同一套徽章、同一个顺序；弹窗里大小给「已下载 / 总大小」
      var nums = dlBadges(p, s, { pct: false, both: true });

      var actions = [];
      var live2 = p.status !== "imported";
      if (p.ready) {
        actions.push(h("button", {
          className: "sb-btn sb-btn-md", disabled: importing,
          onClick: function () { doImport(dlId); },
        }, ico("download"), importing ? tc("入库中…", "Importing…") : tc("入库", "Import")));
      } else if (!isWsp() && live2 && p.state !== "missing") {
        // 暂停 = 危险（实底黄）；继续 = 动作（实底强调色）
        actions.push(h("button", {
          className: "sb-btn sb-btn-md" + (paused ? "" : " is-risk"), disabled: acting,
          onClick: function () { doTorrent(p, paused ? "resume" : "pause"); },
        }, ico(paused ? "play" : "pause"), paused ? tc("继续", "Resume") : tc("暂停", "Pause")));
      }
      if (live2) {
        if (dlRetryable(p)) actions.push(h("button", {
          className: "sb-btn sb-btn-md sb-btn-ghost", disabled: acting,
          onClick: function () { doTorrent(p, "retry"); },
        }, ico("refresh"), tc("重试", "Retry")));
        actions.push(h("button", {
          className: "sb-btn sb-btn-md sb-btn-ghost hv-warn", disabled: acting,
          onClick: function () { doTorrent(p, "remove"); },
        }, ico("trash"), tc("移除任务", "Remove")));
      }
      actions.push(h("a", {
        className: "sb-btn sb-btn-md sb-btn-ghost sb-btn-link",
        href: appUrl("/scenes/" + dlId), target: "_blank", rel: "noreferrer",
      }, ico("external"), tc("打开场景", "Open scene")));

      return h(ModalBack, { onClose: close },
        h("div", {
          className: "sb-modal sb-modal--dl",
        },
          h("button", { className: "sb-modal-x", onClick: close, title: tc("关闭", "Close") },
            ico("x")),
          h("div", { className: "sb-modal-head" },
            h("div", { className: "sb-modal-shot" },
              shot ? h("img", { src: shot, alt: "", loading: "lazy" })
                : h("span", { className: "sb-shot-ph sb-lib" }, p.code || "—")),
            h("div", { className: "sb-modal-info" },
              modalIdRow(p.code || s.code, [s.date, s.studio]),
              h("h2", { className: "sb-modal-title sb-lib", title: s.title || p.name },
                s.title || p.name || tc("（无标题）", "(no title)")),
              // 演员改成和详情弹窗同一套 chip；日期 + 工作室已经在番号那一行了
              chipRow(s.performers, 7, "sb-tags--perf"),
              // 索引器发布的那条标题（+++ [FHD] START-608 …），与正文底部的种子名不是一回事
              p.release ? h("div", { className: "sb-release-line sb-lib", title: p.release },
                p.release) : null,
              h("div", { className: "sb-score" },
                imported ? statusPill("imported")
                  : p.ready ? statusPill("downloaded")
                    : paused ? pausedPill()
                      : (dlStatePill(p) || statusPill(progStateOf(p)))))),
          h("div", { className: "sb-dl-body" },
            h("div", { className: "sb-dl-state" },
              h("span", { className: "sb-dl-pct" }, (imported || p.ready) ? "100%" : done + "%"),
              (imported || paused) ? null : dlStatePill(p),
              p.state === "missing" ? pill("re", isWsp()
                ? tc("Whisparr 里没有这个场景", "not in Whisparr")
                : tc("下载器里没有这个任务", "not in the downloader")) : null),
            h("div", { className: "sb-bar sb-bar--lg" },
              h("i", { style: { width: ((imported || p.ready) ? 100 : done) + "%" } })),
            h("div", { className: "sb-dl-nums" }, nums),
            h("div", { className: "sb-dl-name sb-lib" }, p.name || "—")),
          h("div", { className: "sb-dl-foot" }, actions)));
    }

    // 括号说明整体不拆行：窄屏上「(Stash side)」不能一半在上一行、一半在下一行
    function nbLabel(label) {
      var s = String(label || "");
      var i = s.indexOf(" (");
      if (i < 0) i = s.indexOf("（");
      if (i < 0) return s;
      return [
        h("span", { key: "p" }, s.slice(0, i)),
        " ",
        h("span", { className: "sb-nb", key: "nb" }, s.slice(i).trim()),
      ];
    }

    // 面板统一标题：彩色图标块 + 标题 + 右侧状态胶囊，设置页各卡片因此长一样的头
    function panelHead(iconName, zh, en, right) {
      return h("div", { className: "sb-panel-head" },
        h("div", { className: "sb-panel-title" },
          h("span", { className: "sb-panel-ico" }, ico(iconName)),
          h("h3", null, tc(zh, en))),
        right || null);
    }

    // 设置页的「多选一」行：左边标题+说明，右边一排分段按钮，改动立即生效并记住
    function segRow(title, hint, opts, cur, pick) {
      return h("div", { className: "sb-toggle sb-toggle--row" },
        h("span", { className: "sb-toggle-text" },
          h("b", null, title),
          h("span", { className: "sb-meta" }, hint)),
        h("div", { className: "sb-seg" }, opts.map(function (o) {
          return h("button", {
            key: o.id, type: "button", title: o.title || "",
            className: "sb-segb" + (cur === o.id ? " is-on" : ""),
            onClick: function () { pick(o.id); },
          }, o.label);
        })));
    }

    function viewChoice() {
      return segRow(tc("默认视图", "Default view"),
        tc("打开页面时默认用网格还是列表", "Grid or list when the page opens"),
        [{ id: "grid", label: ico("grid"), title: tc("网格", "Grid") },
        { id: "list", label: ico("list"), title: tc("列表", "List") }],
        view, switchView);
    }

    function coverFxChoice() {
      return segRow(tc("封面动画", "Cover hover"),
        tc("鼠标指向封面时的效果", "What the cover does on hover"),
        [{ id: "none", label: tc("禁用", "Off") },
        { id: "dim", label: tc("变暗", "Dim") },
        { id: "zoom", label: tc("放大", "Zoom") }],
        coverFx(), function (v) { prefPut("sb.coverFx", v); });
    }

    function coverRatioChoice() {
      return segRow(tc("封面比例", "Cover ratio"),
        tc("卡片、列表与详情的封面", "Tiles, rows and the detail cover"),
        [{ id: "16x9", label: "16:9", title: tc("16:9", "16:9") },
        { id: "3x2", label: "3:2", title: tc("3:2", "3:2") },
        { id: "4x3", label: "4:3", title: tc("4:3", "4:3") }],
        coverRatio(), function (v) { prefPut("sb.coverRatio", v); });
    }

    // ─── 推送配置（质量档案 / 下载器分类 / 推送标签）──────────────────────
    // 档案列表问 Whisparr 自己要，不硬编码 720p/1080p：Whisparr 的清晰度是档案
    // 内容的一部分，写死档位就得猜「1080p 对应哪个档案」，猜不中只能静默回退；
    // 列真档案则改啥名跟啥名（对齐 stashDiscover 的做法，用户 2026-11-30）。
    function pushTagsField(d) {
      var on = !!d.pushTagsOn;
      var sel = (d.pushTags || []).slice();
      var pool = tagPool || [];
      var q = String(tagQ || "").trim();
      var lower = q.toLowerCase();
      var shown = q
        ? pool.filter(function (t) { return t.toLowerCase().indexOf(lower) >= 0; })
        : pool;
      // qB 视 4K 与 4k 为两个标签，所以这里按原样比较，不做大小写折叠
      var exact = pool.some(function (t) { return t === q; });

      function isSel(name) { return sel.indexOf(name) >= 0; }
      function putTags(list) {
        setPushDraft(function (prev) {
          var next = Object.assign({}, prev || {});
          next.pushTags = list;
          return next;
        });
      }
      function toggleTag(name) {
        var next = sel.slice();
        var i = next.indexOf(name);
        if (i >= 0) next.splice(i, 1); else next.push(name);
        putTags(next);
      }
      function createTag() {
        if (!q) return;
        var name = q;
        setTagQ("");
        // 建标签是 qB 那边的对象，得当场建；选中与否仍留在草稿里等保存
        op({ mode: "qb_tag_create", name: name }).then(function (r) {
          if (r && r.tags) setTagPool(r.tags);
          setTagPoolErr("");
          if (!isSel(name)) putTags(sel.concat([name]));
        }).catch(function (e) { toast(String(e.message || e), true); });
      }
      function openTags() {
        if (!on) return;
        setTagOpen(true);
        placeTags();
      }

      var rows = [];
      if (q && !exact) {
        rows.push({ key: "__new", isNew: true, label: tc("＋ 新建 “" + q + "”", "+ Create “" + q + "”"), run: createTag });
      }
      shown.forEach(function (t) {
        rows.push({ key: t, on: isSel(t), label: t, run: function () { toggleTag(t); } });
      });
      if (!rows.length) {
        rows.push({ key: "__empty", empty: true, label: tagPool === null
          ? tc("读取 qBittorrent 标签…", "Loading qBittorrent tags…")
          : tc("这里还没有标签，输入名称回车即可新建。", "No tags yet — type a name and press Enter.") });
      }

      function onTagKey(e) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (!tagOpen) { openTags(); return; }
          var n = rows.length;
          if (!n) return;
          var step = e.key === "ArrowDown" ? 1 : -1;
          var i = tagAct == null ? (step > 0 ? 0 : n - 1) : (tagAct + step + n) % n;
          setTagAct(i);
          return;
        }
        if (e.key === "Escape" || e.key === "Esc") {
          e.stopPropagation();
          setTagOpen(false);
          return;
        }
        if (e.key !== "Enter") return;
        e.preventDefault();
        var hit = tagAct != null ? rows[tagAct] : null;
        if (hit && !hit.empty) { hit.run(); setTagAct(null); return; }
        if (!q) return;
        if (exact) { toggleTag(q); setTagQ(""); } else { createTag(); }
      }

      var picked = sel.length
        ? h("div", { className: "sb-chips sb-tagpick-picked" + (on ? "" : " is-off") }, sel.map(function (t) {
            return h("button", {
              className: "sb-chip is-on", type: "button", key: t,
              title: tc("点击取消", "Click to remove"),
              onClick: function () { toggleTag(t); },
            }, t + " ×");
          }))
        : null;

      // 列表渲染在悬浮层里：卡片只留输入框与已选胶囊，高度不随标签条数变
      var pop = null;
      if (on && tagOpen && tagRect) {
        pop = h("div", {
          className: "sb-tagpop" + (tagRect.above ? " is-above" : ""),
          style: {
            left: tagRect.left + "px", width: tagRect.width + "px",
            top: tagRect.above ? "auto" : tagRect.top + "px",
            bottom: tagRect.above ? tagRect.bottom + "px" : "auto",
            maxHeight: tagRect.maxH + "px",
          },
          onMouseDown: function (e) { e.preventDefault(); },
        }, h("div", { className: "sb-tagpop-list" }, rows.map(function (r, i) {
          if (r.empty) {
            return h("div", { className: "sb-tagpick-empty", key: r.key }, r.label);
          }
          return h("button", {
            type: "button", key: r.key,
            className: "sb-tagpick-row" + (r.on ? " is-on" : "") + (r.isNew ? " sb-tagpick-new" : "")
              + (i === tagAct ? " is-act" : ""),
            onMouseEnter: function () { setTagAct(i); },
            onClick: r.run,
          }, h("span", { className: "sb-tagpick-tick", "aria-hidden": "true" }, r.on ? "✓" : ""),
             h("span", { className: "sb-tagpick-name" }, r.label));
        })));
      }

      var hint = tagPoolErr
        ? tc("读不到 qBittorrent 的标签列表：" + tagPoolErr + "（不影响已经保存的选择）",
             "Could not read tags from qBittorrent: " + tagPoolErr)
        : (on
          ? (sel.length
            ? tc("选中的标签每次推送都会带上；没有的名字回车新建，区分大小写。",
                 "Picked tags ride along on every push; a missing name is created on Enter. Case sensitive.")
            : tc("勾着但还没选标签，推送时不会额外打标签。",
                 "Tick is on but nothing is picked — pushes get no extra tags."))
          : tc("选好的标签会留着，勾上后才随推送打上。",
               "Picks are kept; they apply once the box is ticked."));

      return h("div", { className: "sb-field sb-push-tags" },
        // 标题行整行是一个 label：点勾选框或点文字都切开关；宽度只包住内容，
        // 免得点到右边空白也触发。输入框独占一行、左右都对齐卡片内边距。
        h("label", {
          className: "sb-tagpick-head",
          title: tc("勾上后每次推送都带上选中的标签", "Tags ride along on every push"),
        },
          h("input", {
            className: "sb-box",
            type: "checkbox", checked: on, disabled: pushBusy,
            "aria-label": tc("推送时带上选中的标签", "Apply picked tags on push"),
            onChange: function (e) {
              var v = e.target.checked;
              if (!v) setTagOpen(false);
              setPushDraft(function (prev) {
                var next = Object.assign({}, prev || {});
                next.pushTagsOn = v;
                return next;
              });
            },
          }),
          h("span", { className: "sb-field-label" }, tc("推送标签", "Tags on pushes"))),
        h("div", { className: "sb-tagpick-bar" },
          h("div", { className: "sb-tagpick-qwrap" + (on ? "" : " is-off") },
            h("input", {
              className: "sb-input",
              type: "text",
              value: String(tagQ || ""),
              placeholder: on
                ? tc("点这里选标签，或输入名称新建", "Click to pick a tag, or type a new name")
                : tc("勾上左边的勾选框才能选标签", "Tick the box to pick tags"),
              disabled: pushBusy || !on,
              onFocus: openTags,
              onClick: openTags,
              onChange: function (e) {
                if (!on) return;
                setTagQ(e.target.value);
                if (!tagOpen) openTags();
              },
              onKeyDown: onTagKey,
            }),
            q && on ? h("button", {
              type: "button", className: "sb-tagpick-clear", tabIndex: -1,
              title: tc("清空", "Clear"), "aria-label": tc("清空", "Clear"),
              onClick: function () {
                setTagQ("");
                var inp = document.querySelector(".sb-tagpick-qwrap .sb-input");
                if (inp) inp.focus();
              },
            }, "×") : null)),
        picked,
        pop,
        h("span", { className: "sb-field-hint" }, hint));
    }

    function pushPanel() {
      if (!pushCfg) return null;
      if (pushCfg.error) {
        return h("section", { className: "sb-panel sb-panel--checks" },
          panelHead("download", "推送", "Pushes"),
          h("div", { className: "sb-field" },
            h("span", { className: "sb-field-label" }, tc("读不到设置", "Could not read the settings")),
            h("span", { className: "sb-field-hint" }, pushCfg.error)));
      }
      var st = pushCfg;
      var d = pushDraft || pushDraftFrom(st)
        || { whisparrProfile: "", pushCategory: "", pushTagsOn: false, pushTags: [] };
      var setD = function (key, value) {
        setPushDraft(function (prev) {
          var next = Object.assign({}, prev || {});
          next[key] = value;
          return next;
        });
      };
      var motrix = !isWsp() && String(st.downloader || "") === "motrix";
      var rows = [];

      // 按模式只给用得上的项：Whisparr 自己管下载器（分类/标签打不上）；
      // Motrix 既无分类也无标签，只留标题说明不支持；self + qB 才是全量。
      if (isWsp()) {
        var profiles = st.profiles || [];
        var cur = String(d.whisparrProfile || "");
        var known = profiles.some(function (p) { return String(p.id) === cur; });
        var opts = [h("option", { value: "", key: "" }, tc("自动（Any）", "Automatic (Any)"))]
          .concat(profiles.map(function (p) {
            return h("option", { value: String(p.id), key: String(p.id) },
              p.name || ("#" + p.id));
          }));
        if (cur && !known) {
          opts.push(h("option", { value: cur, key: "__cur" },
            tc("已保存的档案 #" + cur, "Saved profile #" + cur)));
        }
        rows.push(field(tc("推送质量档案", "Quality profile for pushes"),
          h("select", {
            className: "sb-input sb-select",
            value: cur,
            disabled: pushBusy,
            onChange: function (e) { setD("whisparrProfile", e.target.value); },
          }, opts),
          st.profilesError
            ? tc("档案列表读不到：" + st.profilesError, "Could not read Whisparr profiles: " + st.profilesError)
            : tc("仅对 stashdb.org 源的场景生效，清晰度由 Whisparr 的档案决定。列表里没有想要的，先去 Whisparr 建。",
                 "Only for stashdb.org scenes; quality comes from the Whisparr profile. Create a missing one in Whisparr first.")));
      } else if (motrix) {
        rows.push(field(tc("下载器分类", "Downloader category"),
          h("div", { className: "sb-unsupported" }, tc("下载器不支持", "Not supported by this downloader")),
          tc("Motrix（aria2）只有「写入路径」，任务不分组。换回 qBittorrent 后分类和标签照旧可用。",
             "Motrix (aria2) only has Write Path and does not group torrents. Categories and tags come back with qBittorrent.")));
      } else {
        rows.push(field(tc("下载器分类", "Downloader category"),
          h("input", {
            className: "sb-input",
            type: "text",
            value: d.pushCategory || "",
            placeholder: tc("SceneBackfill", "SceneBackfill"),
            disabled: pushBusy,
            onChange: function (e) { setD("pushCategory", e.target.value); },
            onKeyDown: function (e) {
              if (e.key === "Enter") { e.preventDefault(); savePushDraft(); }
            },
          }),
          tc("留空 = SceneBackfill，不存在会自动建。分类里若绑了保存路径，以分类的为准。",
             "Empty = SceneBackfill, created if missing. A category save path wins if set.")));
        rows.push(pushTagsField(d));
      }

      var dirty = pushIsDirty();
      var foot = motrix ? null : h("div", { className: "sb-actions sb-actions--foot" },
        h("span", { className: "sb-meta" },
          pushBusy ? tc("保存中…", "Saving…")
            : dirty ? tc("有改动未保存", "Unsaved changes")
              : tc("随插件设置保存", "Saved with the plugin settings")),
        h("button", {
          className: "sb-btn sb-btn-md", disabled: pushBusy || !dirty,
          onClick: savePushDraft,
        }, tc("保存", "Save")));

      return h("section", { className: "sb-panel sb-panel--checks sb-panel--wide" },
        // 保存状态与按钮统一放底部（同「自动化」），标题行不再重复一遍
        panelHead("download", "推送", "Pushes"),
        // 通栏一行，里面两个选项左右并排；容器不够宽（窄屏）自动上下换行；
        // 只有一个选项时（Whisparr / Motrix）横向排满整行
        h("div", { className: "sb-push-grid" }, rows),
        foot);
    }

    function settingsPanel() {
      return h("div", { className: "sb-settings" },
        // 顺序即版面：自动化 / 界面并排占第一行，推送起单独通栏一行
        automationPanel(),
        h("section", { className: "sb-panel sb-panel--ui" },
          panelHead("grid", "界面", "Interface",
            h("span", { className: "sb-panel-tag" },
              tc("仅当前浏览器", "This browser"))),
          h("div", { className: "sb-toggles" }, h(NavBadgeToggle),
            h(PrefSwitch, {
              get: showVerOn,
              set: function (v) { prefSet("sb.showVer", v); },
              title: tc("显示版本号", "Show version"),
              hint: tc("标题旁显示插件版本号", "Shows the plugin version beside the title"),
            }),
            h(PrefSwitch, {
              get: showStatsOn,
              set: function (v) { prefSet("sb.showStats", v); },
              title: tc("显示统计栏", "Show stats"),
              hint: tc("顶部那排统计卡", "The stat cards on top"),
            }),
            viewChoice(),
            coverFxChoice(),
            coverRatioChoice())),
        isWsp() ? null : rulesPanel(),
        pushPanel(),
        isWsp() ? null : evalPanel(),
        h("section", { className: "sb-panel sb-panel--checks sb-panel--wide" },
          panelHead("info", "自检", "Checks",
            h("span", { className: "sb-meta" },
              tc("连接与路径在插件设置页配置", "Connection and paths live in the plugin settings"))),
          self ? h("div", { className: "sb-checks" }, (self.checks || []).map(function (c) {
            // 三态：ok / bad / unknown（unknown = 这台机器判断不了，别画成通过）
            var st = c.state || (c.ok ? "ok" : "bad");
            return h("div", { className: "sb-check" + (st === "unknown" ? " is-unk" : (st === "ok" ? " is-ok" : " is-bad")), key: c.key },
              pill(st === "unknown" ? "ye" : (st === "ok" ? "gr" : "re"),
                st === "unknown" ? "?" : (st === "ok" ? "OK" : "!")),
              h("span", { className: "sb-check-name" }, nbLabel(c.label || c.key)),
              // 说明与建议拼成一段话：触边一起换行、整体从值那一列左对齐。
              // 分成两个块时 hint 会另起一行、把 detail 挤成两行（长英文更明显）
              h("span", { className: "sb-check-val" },
                h("span", { className: "sb-meta" }, c.detail || ""),
                c.hint && st !== "ok" ? h("span", { className: "sb-hint" }, " — " + c.hint) : null));
          })) : h("div", { className: "sb-empty" }, tc("加载中…", "Loading…"))));
    }

    // 一组 = 折叠头 + 卡片墙或列表行；空组不出现。
    function section(key, hue, iconName, label, items, cardFn, rowFn, extra) {
      if (!items.length) return null;
      var gk = tab + ":" + key;
      var folded = !!fold[gk];
      // 渲染顺序里的第一组就是全选的目标（未折叠、有卡片）
      if (!folded && !SEL_ALL.length) {
        SEL_ALL = items.map(function (it) { return String(it.sceneId || it.id); });
      }
      return h("section", { className: "sb-group", key: gk },
        groupHead(gk, hue, iconName, label, items.length, extra),
        folded ? null : (view === "grid"
          ? h("div", { className: "sb-cards" }, items.map(cardFn))
          : h("div", { className: "sb-rows" }, items.map(rowFn))));
    }

    function emptyBox(text) { return h("div", { className: "sb-empty" }, text); }

    var body = null;
    if (tab === "pending") {
      var pend = pending.filter(hit);
      // 有候选且过了规则：这一组原来叫「有结果」，现在并进待处理当第一组
      var passL = isWsp() ? [] : found.filter(hit).filter(function (s) {
        if (!idx && !res) return true;
        var b = topCandidate(s);
        if (!b) return false;
        return (!idx || (b.indexer || "") === idx) && (!res || (b.resolution || "") === res);
      });
      var ask = pend.filter(function (s) { return s.status === "low_confidence"; });
      var miss = pend.filter(function (s) { return s.status === "no_result"; });
      var fresh = pend.filter(function (s) { return s.status === "captured"; });
      // 「待搜索」= 搜过没搜到 + 刚抓到还没搜；两者在卡片上靠「第 N 次 / 待自动搜索」区分
      var seekL = miss.concat(fresh);
      VIS = passL.concat(pend).map(function (s) { return String(s.id); });
      body = h("div", { className: "sb-stack" },
        autoBar(),
        q && !VIS.length
          ? emptyBox(tc("没有匹配「" + q + "」的场景", "Nothing matches \"" + q + "\""))
          : null,
        section("pass", "gr", "check", tc("待推送", "To push"), passL, resultCard, resultRow),
        section("ask", "ye", "alert", tc("待判断", "Needs you"), ask, pendingCard, pendingRow),
        section("seek", "tx3", "search", tc("待搜索", "To search"), seekL,
          pendingCard, pendingRow),
        !VIS.length ? emptyBox(isWsp()
          ? tc("没有待处理的场景。新抓到的会自动交给 Whisparr",
               "Nothing pending. New scenes are sent to Whisparr automatically")
          : tc("没有待处理的场景。新抓到会自动搜，搜不到按 15 分钟 / 1 小时 / 6 小时 / 1 天退避重试",
               "Nothing pending. New scenes are searched automatically; misses back off 15m / 1h / 6h / 1d")) : null);
    } else if (tab === "downloading") {
      var anyMissing = lostRows.length > 0;
      var downL = busyRows.filter(hitProg);
      var pausedL = pausedRows.filter(hitProg);
      var lostL = lostRows.filter(hitProg);
      // 暂停的也能一起选中（继续 / 暂停 / 移除都适用）；任务丢失的只给「详情/移除」
      VIS = downL.concat(pausedL).map(function (p) { return String(p.sceneId); });
      var hasBusy = downRows.length > 0;
      // 没有任务时按钮照常占位（置灰），否则这行只剩连接状态，高度会比有卡片时矮一截
      var noLive = !live.length;
      var removeLost = h("button", {
        className: "sb-btn sb-btn-sm sb-btn-ghost hv-warn", key: "b3",
        disabled: noLive || busy === "bulk:remove_missing" || !anyMissing,
        title: anyMissing ? "" : (isWsp()
          ? tc("Whisparr 里都还在", "Nothing is missing")
          : tc("下载器里都还在", "Nothing is missing")),
        onClick: function () { doBulk("remove_missing"); },
      }, ico("trash"), tc("移除任务丢失", "Remove lost"));
      var bulk = [
        isWsp() ? null : h("button", {
          className: "sb-btn sb-btn-sm", key: "b1",
          disabled: !hasBusy || busy === "bulk:resume",
          onClick: function () { doBulk("resume"); },
        }, ico("play"), tc("全部继续", "Resume all")),
        isWsp() ? null : h("button", {
          className: "sb-btn sb-btn-sm sb-btn-ghost hv-risk", key: "b2",
          disabled: !hasBusy || busy === "bulk:pause",
          onClick: function () { doBulk("pause"); },
        }, ico("pause"), tc("全部暂停", "Pause all")),
        removeLost,
      ].filter(Boolean);
      // 窄屏这几个按钮跟着工具条的「更多」走
      MEXTRA.push(h("div", { className: "sb-listbar-btns", key: "bulk-mob" }, bulk));
      body = h("div", { className: "sb-stack" },
        listBar(connLine(), bulk, true),
        section("busy", "cy", "download",
          isWsp() ? tc("Whisparr 处理中", "In Whisparr") : tc("下载中", "Downloading"),
          downL, progressCard, progressRow),
        section("paused", "or", "pause", tc("暂停", "Paused"), pausedL, progressCard, progressRow),
        section("lost", "re", "x", tc("任务丢失", "Lost"), lostL, progressCard, progressRow),
        !live.length ? emptyBox(isWsp()
          ? tc("Whisparr 里没有进行中的场景", "Nothing in Whisparr")
          : tc("没有进行中的下载", "Nothing downloading")) : null);
    } else if (tab === "done") {
      // 三视图：ready = 三组；wait = 待入库 + 入库失败；linked = 只已关联
      var dv = doneView();
      var showWait = dv !== "linked";
      var showLinked = dv !== "wait";
      var doneList = (prog || []).filter(function (p) {
        return p.status === "imported" && hitProg(p);
      });
      var waitL = waitRows.filter(hitProg);
      var failL = failRows.filter(hitProg);
      // 全选只作用于当前视图：否则「已关联」页全选会把看不见的待入库也选上，
      // 「删除记录」就会落到还没入库的场景上
      VIS = (showWait ? waitL.concat(failL) : []).concat(showLinked ? doneList : [])
        .map(function (p) { return String(p.sceneId); });
      var autoImp = !!(ctrl && ctrl.control && ctrl.control.autoImport);
      var importBtn = h("button", {
        className: "sb-btn sb-btn-sm", key: "imp",
        disabled: !waitRows.length || busy === "bulk:import",
        onClick: function () { doBulk("import"); },
      }, ico("download"), importLabel());
      var clearFailBtn = h("button", {
        className: "sb-btn sb-btn-sm sb-btn-ghost", key: "cf",
        disabled: !failRows.length || busy === "bulk:clearfail",
        // 「移除」= 记录留着，只是让卡离开这一屏回到待入库
        title: tc("撤掉失败标记，记录和种子都留着，卡回到待入库",
          "Drops the failure marks; records and torrents stay, rows go back to Ready"),
        onClick: function () { doBulk("clearfail"); },
      }, ico("trash"), tc("移除入库失败", "Remove failures"));
      var clearBtn = h("button", {
        className: "sb-btn sb-btn-sm sb-btn-ghost is-warn", key: "clr",
        // 没有已关联记录时没什么可删：置灰，别点出一句「已删 0 条」
        disabled: !doneList.length || busy === "done:clear",
        // 「删除」= 记录从插件里抹掉，场景文件已经在了
        title: tc("删掉「已关联」里的记录，库里的文件与种子都不动",
          "Deletes the linked records; files and torrents stay"),
        onClick: clearDone,
      }, ico("broom"), tc("删除已关联", "Delete linked"));
      // 按钮分配：条上只留「全部入库」，另两颗在窄屏挪进「更多」；
      // 宽屏还在条上，靠 .sb-listbar-wide 显隐。
      // 「删除已关联」只在这一屏真能看到已关联卡时出现（ready / linked）；
      // 待入库视图里既没有已关联卡，就不摆这颗按钮
      var wideKids = dv === "wait" ? [clearFailBtn] : [clearFailBtn, clearBtn];
      var barKids = dv === "linked"
        ? [clearBtn]
        : [importBtn, h("div", { className: "sb-listbar-wide", key: "wide" }, wideKids)];
      if (showWait && (live.length || done.length)) {
        // 窄屏「更多」里补上从条上挪走的那几颗。已关联视图不重复放「删除已关联」
        MEXTRA.push(h("div", { className: "sb-listbar-btns", key: "done-mob" }, wideKids));
      }
      var metaText = dv === "wait"
        ? tc(waitRows.length + " 待入库", waitRows.length + " ready")
        : dv === "linked"
          ? tc(done.length + " 已关联", done.length + " linked")
          : tc(waitRows.length + " 待入库 · " + done.length + " 已关联",
            waitRows.length + " ready · " + done.length + " linked");
      body = h("div", { className: "sb-stack" },
        (live.length || done.length) ? listBar(
          h("span", { className: "sb-meta" }, metaText),
          barKids, false, "sb-listbar--keep") : null,
        // 自动入库开着时，空的「待入库」组没有意义：它下一秒就会自己消失
        showWait && (waitL.length || !autoImp)
          ? section("wait", "bl", "download", tc("待入库", "Ready"),
            waitL, progressCard, progressRow) : null,
        showWait ? section("fail", "re", "alert", tc("入库失败", "Import failed"),
          failL, progressCard, progressRow) : null,
        showLinked ? section("linked", "gr", "check", tc("已关联", "Linked"),
          doneList, doneCard, doneRow) : null,
        dv === "linked" && !doneList.length
          ? emptyBox(tc("还没有已关联的场景", "Nothing linked yet")) : null,
        dv !== "linked" && !live.length && !done.length
          ? emptyBox(tc("还没有下载完成的场景", "Nothing downloaded yet")) : null,
        dv !== "linked" && live.length && !waitL.length && !failL.length
          ? emptyBox(tc("没有等待入库的场景，下载中的在「下载」里",
            "Nothing waiting to import; in-flight downloads live under Downloads")) : null,
        q && !VIS.length ? emptyBox(tc("没有匹配「" + q + "」的记录",
          "Nothing matches \"" + q + "\"")) : null);
    } else if (tab === "ignored") {
      var ign = ignored.filter(hit);
      var removed = ign.filter(function (s) { return s.src === "removed"; });
      var manual = ign.filter(function (s) { return s.src !== "removed"; });
      // 全选只覆盖展开的组，「全部恢复」才是全量入口
      VIS = (fold["ignored:removed"] ? [] : removed)
        .concat(fold["ignored:manual"] ? [] : manual)
        .map(function (s) { return String(s.id); });
      var restoreBtn = h("button", {
        className: "sb-btn sb-btn-sm sb-btn-ghost", key: "rst", disabled: busy === "ignore:all",
        onClick: bulkRestore,
      }, ico("plus"), tc("全部恢复", "Restore all"));
      // 这一页唯一的主操作，窄屏也留在列表条上，不塞进「更多」
      body = h("div", { className: "sb-stack" },
        ignored.length ? listBar(
          h("span", { className: "sb-meta" },
            tc(ignored.length + " 个搁置", ignored.length + " parked")),
          [restoreBtn], false, "sb-listbar--keep") : null,
        section("removed", "tx3", "trash",
          tc("已删除下载", "Removed downloads"), removed, ignoredCard, ignoredRow),
        section("manual", "tx3", "ban",
          tc("手动搁置", "Parked by hand"), manual, ignoredCard, ignoredRow),
        !ignored.length ? emptyBox(tc("没有搁置的场景", "Nothing parked")) : null);
    } else {
      body = settingsPanel();
    }

    var healthy = self && self.ok;
    var fails = ((self && self.checks) || []).filter(function (c) { return !c.ok; });
    var daemonAlive = !!(ctrl && ctrl.daemon && ctrl.daemon.alive);
    // K54：点过停止但 worker 还在跑完这一轮 tick —— 必须看得见「在停」，
    // 否则那二三十秒里按钮跟运行中一模一样，用户以为点击没生效。
    var daemonStopping = daemonAlive && !!ctrl.daemon.stopping;
    return h("div", { className: "sb-page sb-fx-" + coverFx() +
        " sb-r-" + coverRatio() + (selOn ? " is-selecting" : "") },
      h("header", { className: "sb-head" },
        h("div", { className: "sb-brand" },
          h("span", { className: "sb-logo" }, faIcon("faMagnet", "sb-logo-ico") || "SF"),
          h("div", { className: "sb-brand-text" },
            h("div", { className: "sb-name" }, tc("补档", "Scene Backfill")),
            h("div", {
              className: "sb-meta",
              title: showVerOn()
                ? "v" + PLUGIN_VERSION + (self && self.qbVersion ? " · " + self.qbVersion : "")
                : (self && self.qbVersion ? self.qbVersion : ""),
            },
              tc("缺文件的场景自动补种", "Fills scenes that have no file") +
              (showVerOn() ? " · v" + PLUGIN_VERSION : "")))),
        h("div", { className: "sb-head-right" },
          // 自检状态：桌面端是「√ 自检通过」，窄屏只留一个 √（文字藏起来，宽度收成方块）
          self ? h("button", {
            className: "sb-pill sb-pill--mini" + (healthy ? " is-icon-only" : "") +
              " is-h-" + (healthy ? "gr" : "re"),
            title: fails.length
              ? fails.map(function (c) { return (c.label || c.key) + "：" + (c.detail || ""); }).join("\n")
              : tc("自检通过", "All checks passed"),
            "aria-label": healthy ? tc("自检通过", "Checks OK")
              : tc(fails.length + " 项未通过", fails.length + " failed"),
            onClick: function () { switchTab("settings"); },
          }, ico(healthy ? "check" : "alert"),
            healthy ? h("span", { className: "sb-pill-txt" }, tc("自检通过", "Checks OK"))
              : String(fails.length)) : null,
          h("button", {
            className: "sb-icb" + (daemonStopping ? " sb-icb--stopping"
              : (daemonAlive ? " is-ok" : " hv-acc")),
            disabled: busy === "daemon" || daemonStopping,
            title: daemonStopping
              ? tc("正在停止，等这一轮跑完", "Stopping, waiting for this round")
              : (daemonAlive ? tc("后台守护中，点击停止", "Worker running, click to stop")
                : tc("后台运行（关页也能继续）", "Run in background")),
            "aria-label": tc("后台运行", "Run in background"),
            onClick: toggleDaemon,
          }, ico(daemonStopping ? "clock" : (daemonAlive ? "pause" : "play"))))),

      h("div", { className: "sb-tabrow" },
        h("nav", { className: "sb-tabs" }, tabs.map(function (t) {
          return h("button", {
            key: t.id,
            className: "sb-tab is-h-" + t.hue + (tab === t.id ? " is-on" : ""),
            onClick: function () { switchTab(t.id); },
          }, ico(t.icon), t.label,
            t.id === "done"
              // 一个位置三层语义：失败（红三角，最需要人动手）> 待入库（蓝，常驻）
              // > 已关联增量（绿 +N，点开一次就消失）。失败时数字让位给三角，
              // 数量在「待入库」卡和 wait 视图的组头看。
              ? (failRows.length
                ? h("span", {
                  className: "sb-count is-bad",
                  title: tc(failRows.length + " 条入库失败", failRows.length + " import failed"),
                  "aria-label": tc(failRows.length + " 条入库失败", failRows.length + " import failed"),
                }, ico("alert"))
                : t.n
                  ? h("span", { className: "sb-count" }, t.n > 99 ? "99" : t.n)
                  : dinc > 0
                    ? h("span", { className: "sb-count is-new" },
                      "+" + (dinc > 99 ? "99" : dinc))
                    : null)
              : t.id === "ignored"
                ? (pinc > 0 ? h("span", { className: "sb-count is-new is-plain" },
                  "+" + (pinc > 99 ? "99" : pinc)) : null)
                // 下载 tab：有失败 / 丢失时数字让位给红三角，条数进 tooltip
                : t.id === "downloading"
                  ? (dlBadCount > 0
                    ? h("span", {
                      className: "sb-count is-bad",
                      title: tc(dlBadCount + " 条下载失败或任务丢失", dlBadCount + " failed or missing"),
                      "aria-label": tc(dlBadCount + " 条下载失败或任务丢失", dlBadCount + " failed or missing"),
                    }, ico("alert"))
                    : t.n ? h("span", { className: "sb-count" }, t.n > 99 ? "99" : t.n) : null)
                  : t.n && !t.hideCount
                    ? h("span", { className: "sb-count" + (t.id === "pending" ? " is-hot" : "") }, t.n)
                    : null);
        }))),

      showStatsOn() ? statsRow() : null,
      toolsBar(),
      selBar(),
      h("main", { className: "sb-body" }, body),
      detailModal(),
      dlModal(),
      msg ? h("div", { className: "sb-toast" + (msg.bad ? " is-bad" : "") }, msg.text) : null);
  }

  // ─── register ───────────────────────────────────────────────────────────
  (function boot() {
    if (!Api || !Api.register || !Api.React) {
      console.warn("[SF] PluginApi missing, page not registered");
      return;
    }
    var React = Api.React;
    // 主题令牌必须尽早挂上 :root：导航栏角标在页面容器之外，设置页的自检
    // 弹窗挂在 body 下，两者都取不到 .sb-page 子树里的值；而且它们在任何
    // 一页都可能出现，不能等用户打开插件页才开始采样。
    try {
      if (document.body) sbTheme.start();
      else document.addEventListener("DOMContentLoaded", function () { sbTheme.start(); });
    } catch (e) {
      console.warn("[SF] theme probe failed:", e);
    }
    try {
      Api.register.route("/plugins/SceneBackfill", Page);
    } catch (e) {
      console.warn("[SF] route registration failed:", e);
    }
    try {
      var Nav = Api.libraries.Bootstrap.Nav;
      var NavLink = Api.libraries.ReactRouterDOM.NavLink;
      var FAS = Api.libraries.FontAwesomeSolid || {};
      var FAIcon = Api.libraries.ReactFontAwesome.FontAwesomeIcon;
      var IntlLib = Api.libraries.Intl || {};
      var useIntl = IntlLib.useIntl || function () { return null; };
      // The nav renders before the locale bridge has fired, so a plain tc()
      // here would stick on the English label forever -- read the locale
      // inside the component and re-render when it changes.
      function NavItem() {
        var intl = useIntl();
        var loc = String((intl && intl.locale) || _locale || "").toLowerCase();
        var zh = loc.indexOf("zh") === 0;
        var cnt = React.useState(NAV.c);
        var tick = React.useState(0);
        var host = React.useState("");
        React.useEffect(function () {
          var alive = true;
          function apply(c) { if (alive) cnt[1](c || NAV.c); }
          function on(e) { apply(e && e.detail); }
          // 开关变了必须重渲染，哪怕数字没动。
          function bump() { if (alive) tick[1](function (v) { return v + 1; }); }
          window.addEventListener(NAV.evt, on);
          window.addEventListener(NAV.badgeEvt, bump);
          // 别的页面也有导航条，而页面组件不在场，只能问一次后端；
          // 同一次加载里只问一次，之后的更新走事件。关了角标就不问。
          if (!NAV.asked && navBadgeOn()) {
            NAV.asked = true;
            op({ mode: "badge" }).then(function (r) {
              if (!r || typeof r !== "object") return;
              navCount({
                found: r.found, active: r.active,
                done: r.done, pending: r.pending,
              });
            }).catch(function () { NAV.asked = false; });
          }
          return function () {
            alive = false;
            window.removeEventListener(NAV.evt, on);
            window.removeEventListener(NAV.badgeEvt, bump);
          };
        }, []);
        // 主题会把导航项搬进自己的容器（Sticky 底栏 / More 面板），那里自带角标
        // 位置与字号。判据用结构而不是计算样式：读样式会被自身布局反推污染。
        // 结果写进 data-nav，CSS 只做一件事——三个方向全放行交给主题。
        React.useEffect(function () {
          function detect() {
            var el = document.querySelector(".sb-nav-item .sb-nav-n");
            var h = !el ? ""
              : el.closest(".sticky-tab") ? "tab"
                : el.closest(".sticky-more") ? "more" : "";
            host[1](function (v) { return v === h ? v : h; });
          }
          detect();
          var nav = document.querySelector("nav.top-nav");
          var mo = null;
          if (nav && window.MutationObserver) {
            mo = new window.MutationObserver(detect);
            mo.observe(nav, {
              childList: true, subtree: true,
              attributes: true, attributeFilter: ["class"],
            });
          }
          window.addEventListener("resize", detect);
          // 主题常在首帧之后才重排导航，挂载后再补一次
          var t = window.setTimeout(detect, 800);
          return function () {
            if (mo) mo.disconnect();
            window.removeEventListener("resize", detect);
            window.clearTimeout(t);
          };
        }, []);
        var b = navBadgeOn() ? pickBadge(cnt[0]) : null;
        return React.createElement(Nav.Link,
          { as: "div", eventKey: "/plugins/SceneBackfill", className: "col-4 col-sm-3 col-md-2 col-lg-auto" },
          React.createElement(NavLink, {
            exact: true,
            to: "/plugins/SceneBackfill",
            activeClassName: "active",
            className: "btn minimal p-4 p-xl-2 d-flex d-xl-inline-block " +
              "flex-column justify-content-between align-items-center sb-nav-item",
          },
            React.createElement(FAIcon, {
              icon: FAS.faMagnet || FAS.faDownload,
              className: "fa-icon nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0",
              fixedWidth: true,
            }),
            React.createElement("span", null, zh ? "补档" : "Backfill"),
            // 数字放 data-n、由 ::after 画出来：元素本身没有文本节点，主题算
            // 导航页名时不会把数字混进去；用 <b> 而非 span，Sticky 的手机底栏
            // 会把 .btn span 整段 clip 成 1px，角标会整个消失。
            b ? React.createElement("b", {
              className: "sb-nav-n is-" + b.tone,
              "data-n": b.plus ? (b.n > 99 ? "+99" : "+" + b.n)
                : (b.n > 99 ? "99+" : String(b.n)),
              "data-nav": host[0] || undefined,
              "aria-label": String(b.n),
              key: "n",
            }) : null));
      }
      // ─── 原生导航开关 ─────────────────────────────────────────────────
      // Stash 的导航只渲染 interface.menuItems 里列出的条目。要让插件入口和
      // 内置项一样能在设置里勾选，需要两件事：把插件 id 塞进「菜单项目」的
      // 多选框，以及渲染前读 menuItems 决定是否显示。直链
      // /plugins/SceneBackfill 不受影响，路由始终注册。
      var NAV_ID = PLUGIN_ID;
      var forceNav = false;

      try {
        Api.patch.before("CheckboxGroup", function (props) {
          // 这段在 Stash 自己的 render 里跑，抛异常会把整站换成错误页 →
          // 出什么事都原样返回。
          try {
            if (!props || props.groupId !== "menu-items" || !Array.isArray(props.items)) return [props];
            if (props.items.some(function (it) { return it && it.id === NAV_ID; })) return [props];
            return [Object.assign({}, props, {
              items: props.items.concat([{ id: NAV_ID, headingID: tc("补档", "Backfill") }]),
            })];
          } catch (e) {
            console.warn("[SF] menu-items patch failed:", e);
            return [props];
          }
        });
      } catch (e) {
        console.warn("[SF] CheckboxGroup patch unavailable:", e);
      }

      // 首次安装 seed 一次：新装的 Stash 不会自动把未知 id 放进 menuItems，
      // 不 seed 的话入口一开始就是不显示的。用插件配置里的 navSeeded 记住
      // 「已经 seed 过」——之后没勾上就是用户主动取消的，尊重它。
      // configurePlugin 是整体替换而不是合并，必须把读回来的配置整体带上。
      callGQL("query{configuration{interface{menuItems}plugins}}").then(function (data) {
        var cfg = (data && data.configuration) || {};
        var items = ((cfg.interface || {}).menuItems) || [];
        if (items.indexOf(NAV_ID) !== -1) return null;
        var mine = ((cfg.plugins || {})[NAV_ID]) || {};
        if (mine.navSeeded) return null;
        return callGQL(
          "mutation($items:[String!]){configureInterface(input:{menuItems:$items}){menuItems}}",
          { items: items.concat([NAV_ID]) }
        ).then(function () {
          return callGQL(
            "mutation($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}",
            { id: NAV_ID, input: Object.assign({}, mine, { navSeeded: true }) }
          );
        }).then(function () { forceNav = true; });
      }).catch(function (e) {
        // 非致命：最坏情况入口不显示，用户还能在设置里手动勾上
        console.warn("[SF] nav seed failed:", e);
      });

      // 读不到配置时一律当「显示」——绝不让入口因为一次读取失败而消失。
      function navEnabled() {
        var hook = Api.GQL && Api.GQL.useConfigurationQuery;
        if (typeof hook !== "function") return true;
        var data;
        try { data = hook().data; } catch (e) { return true; }
        var items = data && data.configuration && data.configuration.interface &&
          data.configuration.interface.menuItems;
        if (!items) return true;
        return items.indexOf(NAV_ID) !== -1 || forceNav;
      }

      Api.patch.before("MainNavBar.MenuItems", function (props) {
        try {
          if (!props) return [props];
          if (!navEnabled()) return [props];
          var kids = React.Children.toArray(props.children);
          if (kids.some(function (c) { return c && c.type === NavItem; })) return [props];
          kids.push(React.createElement(NavItem, { key: "sb-nav" }));
          return [Object.assign({}, props, { children: kids })];
        } catch (e) {
          return [props];
        }
      });
    } catch (e) {
      console.warn("[SF] nav registration failed:", e);
    }

    // ─── 插件设置页「测试」按钮 ───────────────────────────────────────────
    // The yml settings can only render input fields, so the button goes into
    // Stash's own plugin card: patch SettingGroup and touch only our card.
    try {
      mountSettingsTest(React);
    } catch (e) {
      console.warn("[SF] settings test button failed:", e);
    }
  })();

  function mountSettingsTest(React) {
    var h = React.createElement;
    var libs = Api.libraries || {};
    var Bootstrap = libs.Bootstrap || {};
    var Button = Bootstrap.Button;
    var Modal = Bootstrap.Modal;
    if (!Api.patch || !Button || !Modal || !Modal.Header) return;
    var FAS = libs.FontAwesomeSolid || {};
    var RAF = libs.ReactFontAwesome || {};

    // Modal content sits in a portal, but React events still bubble through
    // the React tree to the plugin card header, which is a collapse toggle.
    function stopBubble(e) { e.stopPropagation(); }

    function Rows(props) {
      var items = props.items || [];
      return h("div", { className: "sb-test-list" }, items.map(function (it, i) {
        // Three states: ok ✓ / bad ✗ / skip – (an optional check that neither
        // passed nor failed should not carry a green tick).
        var st = it.state || (it.ok ? "ok" : "bad");
        return h("div", { className: "sb-test-row is-" + st, key: i },
          h("span", { className: "sb-test-mark" },
            st === "skip" ? "–" : (st === "ok" ? "✓" : "✗")),
          h("div", { className: "sb-test-body" },
            h("div", { className: "sb-test-name" }, it.label || it.key || ""),
            h("div", { className: "sb-test-detail" }, String(it.detail || "")),
            it.hint ? h("div", { className: "sb-test-hint" }, it.hint) : null));
      }));
    }

    function TestDialog(props) {
      var st = props.state;
      // Backdrop and drag both need to be handled here (backdrop:"static"
      // turns off the built-in onHide):
      // 1) a light click on the backdrop closes the dialog;
      // 2) pressing inside the panel and releasing outside must not close it —
      //    this react-bootstrap version only checks click.target === .modal, and
      //    a drag from the panel to the backdrop lands exactly there;
      // 3) the click a drag leaves behind targets the nearest common ancestor,
      //    which can be the plugin card header itself and would collapse it.
      //    That click has already left the dialog subtree, so Header/Body/Footer
      //    handlers never see it; it has to be caught in the document capture
      //    phase, before React's bubble handlers run.
      React.useEffect(function () {
        if (!props.show) return undefined;
        var content = document.querySelector(".sb-test-content");
        var root = content && content.closest(".modal");
        if (!root) return undefined;
        var pressed = false, dragged = false, sx = 0, sy = 0;

        function onDown(e) {
          pressed = true; dragged = false;
          sx = e.clientX; sy = e.clientY;
        }
        function onMove(e) {
          if (!pressed) return;
          if (Math.abs(e.clientX - sx) > 8 || Math.abs(e.clientY - sy) > 8) dragged = true;
        }
        function onClick(e) {
          var inside = content.contains(e.target);
          // Inside the panel and not a drag release: a real click, let the
          // button's own React handler have it.
          if (inside && !dragged) { pressed = false; return; }
          e.stopPropagation();
          e.preventDefault();
          if (!dragged && e.target === root) props.onClose();
          pressed = false; dragged = false;
        }
        function reset() { pressed = false; dragged = false; }

        root.addEventListener("pointerdown", onDown, true);
        document.addEventListener("pointermove", onMove, true);
        document.addEventListener("click", onClick, true);
        document.addEventListener("pointercancel", reset, true);
        window.addEventListener("blur", reset);
        return function () {
          root.removeEventListener("pointerdown", onDown, true);
          document.removeEventListener("pointermove", onMove, true);
          document.removeEventListener("click", onClick, true);
          document.removeEventListener("pointercancel", reset, true);
          window.removeEventListener("blur", reset);
        };
      }, [props.show]);

      var body;
      if (st.loading) {
        body = h("div", { className: "sb-test-wait" },
          h("span", { className: "sb-test-dots" }, h("i"), h("i"), h("i")),
          h("span", null, tc("测试中…", "Testing…")));
      } else if (st.error) {
        body = h("div", { className: "sb-test-err" }, st.error);
      } else {
        body = h(Rows, { items: st.items || [] });
      }
      return h(Modal, {
        show: !!props.show, onHide: props.onClose, backdrop: "static",
        centered: true, dialogClassName: "sb-test-dialog",
        contentClassName: "sb-test-content",
      },
        h(Modal.Header, { closeButton: true, onClick: stopBubble, onMouseDown: stopBubble },
          h(Modal.Title, null, tc("插件自检", "Plugin checks"))),
        h(Modal.Body, { onClick: stopBubble, onMouseDown: stopBubble }, body),
        h(Modal.Footer, { onClick: stopBubble, onMouseDown: stopBubble },
          h(Button, { variant: "secondary", onClick: props.onRun, disabled: st.loading },
            tc("重新测试", "Test again")),
          h(Button, { variant: "primary", onClick: props.onClose }, tc("关闭", "Close"))));
    }

    function TestButton() {
      var openPair = React.useState(false);
      var open = openPair[0], setOpen = openPair[1];
      var stPair = React.useState({ loading: false, items: null, error: null });
      var st = stPair[0], setSt = stPair[1];
      // 后端偶尔会卡在不通的地址上，弹窗不能永远停在「测试中」
      var seqRef = React.useRef(0);
      var timerRef = React.useRef(0);
      React.useEffect(function () {
        return function () { window.clearTimeout(timerRef.current); };
      }, []);

      function run() {
        var my = ++seqRef.current;
        window.clearTimeout(timerRef.current);
        setSt({ loading: true, items: null, error: null });
        timerRef.current = window.setTimeout(function () {
          if (my !== seqRef.current) return;
          setSt({ loading: false, items: null,
            error: tc("测试超时：1 分钟没有结果，检查下载器/索引器地址与网络后重试",
                      "Test timed out after 1 minute — check the downloader and indexer URLs, then retry") });
        }, 60000);
        op({ mode: "selftest" }).then(function (r) {
          if (my !== seqRef.current) return;
          window.clearTimeout(timerRef.current);
          setSt({ loading: false, items: (r && r.checks) || [], error: null });
        }).catch(function (e) {
          if (my !== seqRef.current) return;
          window.clearTimeout(timerRef.current);
          setSt({ loading: false, items: null, error: String((e && e.message) || e) });
        });
      }
      function openIt() {
        setOpen(true);
        if (!st.items && !st.loading) run();
      }
      // An anchor, not a button: Collapsable Plugin Settings treats the last
      // button in the card header as the enable switch and would restyle it.
      var trigger = h("a", {
        className: "btn btn-primary sb-test-btn", role: "button", tabIndex: 0,
        onClick: function (e) { e.preventDefault(); openIt(); },
        onKeyDown: function (e) {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openIt(); }
        },
      },
        (RAF.FontAwesomeIcon && FAS.faFlask)
          ? h(RAF.FontAwesomeIcon, { icon: FAS.faFlask, className: "sb-test-ico" }) : null,
        tc("测试", "Test"));

      return h(React.Fragment, null, trigger,
        h(TestDialog, { show: open, state: st, onClose: function () { setOpen(false); }, onRun: run }));
    }

    // Insert before the forum-link button in the card header; append if that
    // button is ever removed from Stash.
    function inject(node, el) {
      if (!node || !node.props) return false;
      var kids = node.props.children;
      if (!Array.isArray(kids)) kids = kids ? [kids] : [];
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        if (k && k.type && k.type.displayName === "Button" && k.props && k.props.href) {
          kids.splice(i, 0, el);
          node.props.children = kids;
          return true;
        }
      }
      for (var j = 0; j < kids.length; j++) {
        if (kids[j] && inject(kids[j], el)) return true;
      }
      return false;
    }

    Api.patch.after("SettingGroup", function (props, _ctx, original) {
      try {
        var kids = props && props.children;
        var owner = Array.isArray(kids) ? kids[1] : null;
        var pid = owner && owner.props && owner.props.pluginID;
        if (pid !== PLUGIN_ID) return original;
        var el = h(TestButton, null);
        if (!inject(props.topLevel, el) && props.topLevel && props.topLevel.props) {
          var c = props.topLevel.props.children;
          props.topLevel.props.children = (Array.isArray(c) ? c : [c]).concat([el]);
        }
      } catch (e) {
        console.warn("[SF] test button injection failed:", e);
      }
      return original;
    });
  }
})();

