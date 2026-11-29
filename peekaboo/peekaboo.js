/* Peekaboo —— Stash 插件
 * 用生成的 SVG 占位图替换所有图片 / 视频画面，而不是高斯模糊。
 * 实现：<html> 上挂一个 class，CSS 把 img/video 的 filter 指向只输出 feImage 的
 * SVG 滤镜 —— 元素原始像素被整块丢弃，src 不动，关掉时无需还原任何东西。
 *
 * 另外三件事：悬停露原图、按住 Shift 整页临时全露（文字要不要跟着露由设置决定）；
 * 标题/人名/标签等文字按字段打码，大小写跟 Stash 原生一致（单词首字母大写，简介句首大写）；
 * title、alt、浏览器标题、复制内容一并不留原字。
 */
(function () {
  "use strict";

  if (window.__peekabooLoaded) return;
  window.__peekabooLoaded = true;

  var PLUGIN_ID = "peekaboo";
  var PLUGIN_VERSION = "1.1.2";
  var LS_KEY = "peekaboo.on";
  var BTN_ID = "plugin-peekaboo";
  var WRAP_ID = "plugin-peekaboo-wrap";
  var DEFS_ID = "peekaboo-defs";
  var ON = "peekaboo-on";
  var PEEK = "peekaboo-peek";
  var PRESS = "peekaboo-press";
  var REVEAL = "peekaboo-reveal";
  var ART_ATTR = "data-peekaboo-art";
  var TEXT_ATTR = "data-peekaboo-text";

  // ===== 其他插件支持 =====
  // 第三方插件的界面结构各自一段，表在 peekaboo.compat.js（该文件必须排在前面）。
  // 核心只认下面这些字段，加一个插件不用动这里；只有出现新的“形态”（例如预览视频）
  // 才需要在核心补一个字段的消费点。
  var COMPAT = (window.__peekabooCompat || []).filter(function (c) { return c && c.id; });

  function compatList(field) {
    var out = [];
    for (var i = 0; i < COMPAT.length; i++) {
      var v = COMPAT[i][field];
      if (v) out = out.concat(v);
    }
    return out;
  }

  // 追加到核心选择器后面：没有支持项时是空串，选择器保持原样
  function compatAdd(field) {
    var list = compatList(field);
    return list.length ? "," + list.join(",") : "";
  }

  var COMPAT_ATTR = compatList("attr").join(",");   // 控件 title/alt 里的库内容
  var COMPAT_BG = compatList("bg").join(",");       // 背景图画面，命中即遮
  var COMPAT_TAIL = compatList("tail").join(",");   // 「名字 · 计数」里只遮名字，计数留着
  var COMPAT_GREY = compatList("grey").join(",");   // 中性灰名单：只有登记过的才刷灰，默认保留原色
  var COMPAT_SCOPE = compatList("scope").join(",");   // 整块兜底容器：里面自己的文字都遮
  var COMPAT_IGNORE = compatList("ignore").join(","); // scope 里要放过的界面文字

  var SEL = "img, video";
  // 背景图形式的画面（播放器海报、进度条预览气泡、拖动预览的雪碧图）不经过 <img>
  var BG_SEL = '[style*="url("], .vjs-poster, .vjs-vtt-thumbnail-display, .wall-item-media, ' +
    '.scene-cover, .scrubber-item, .sprite-cell' + compatAdd("bg");
  var MEDIA_BG = /\/(scene|image|gallery|performer|studio|group)s?\//;

  // 悬停露原图按“卡片”整块生效：Stash 悬停后会插入预览视频盖住封面，只露 img 是看不见的
  var HOST_SEL = ".scene-card, .image-card, .gallery-card, .group-card, .studio-card, .performer-card, .tag-card, .wall-item" +
    compatAdd("host");
  // 卡片预览视频：遮挡时整块隐藏（见 peekaboo.css），只在露原图期间放出来并播放
  var PREVIEW_VID = ".scene-card-preview-video, .scene-marker-card-preview-video, .gallery-card-preview-video";

  // 文字打码只碰“字段”，页签 / 按钮 / 筛选器 / 表单里的字一律不动
  var TEXT_SEL = [
    ".TruncatedText",
    ".tag-item",
    ".detail-item",
    ".detail-item-value",
    ".scene-details h6",
    ".scene-details a",
    ".details-list h6",
    ".gallery-details h6",
    ".image-details h6",
    ".scene-description",
    ".gallery-description",
    ".expandable-text",
    ".pre",
    ".scene-subheader .date",
    ".card-section",
    ".studio-overlay",
    ".file-path",
    ".performer-card__age",
    ".scene-card__date",
    ".group-card__date",
    ".gallery-card__date",
    ".image-card__date",
    'a[href^="/studios/"]',
    'a[href^="/performers/"]',
    ".stash-id-pill",
    ".scene-header",
    ".performer-head",
    ".studio-head",
    ".gallery-head",
    ".image-head",
    ".group-head"
  ].join(",");

  // 描述是整句，遮罩文字按句首大写；其余（标题、人名、标签、字段值）按单词首字母大写
  var DESC_SEL = ".scene-description, .gallery-description, .expandable-text, .pre" + compatAdd("desc");

  // 这些元素各自算“一个单位”：整块只出一条替换结果，内部被拆成多个文本节点也不拆词
  var UNIT_SEL = ".detail-item-title, .detail-item-value, .performer-name, .performer-disambiguation, .alias-head, " +
    ".group-name, .tag-name, .studio-name" + compatAdd("unit");

  // 整块跳过：导航、表单、设置页，以及控件本身（按钮文字不是库里的数据）
  var SAFE_SEL = ".navbar, .nav, .nav-link, .nav-item, .dropdown-menu, .dropdown-toggle, .react-select, " +
    "form, input, textarea, select, button, .btn, .btn-link, " +
    ".settings-container, .modal-header, .vjs-control-bar, .vjs-menu, " +
    ".details-edit, .card-controls, .card-popovers, .filter-button, .tag-select";

  // 会打码的字段全集：判「字段包在控件里」时用（见 inSafeZone）
  var FIELD_SEL = TEXT_SEL + "," + UNIT_SEL + "," + DESC_SEL;

  // 平时藏起来、hover 才弹出来的浮层（标签弹层、演员弹层）。里面的字照遮，但不参与
  // 外层的「整块取样」：否则一个 6px 宽的计数「7」会被整串标签名替换成 360px 的长短语。
  // 只认类名不读布局 —— 每个文本节点都去 getClientRects() 会在写文字后触发强制重排，
  // 上一版就是这么把首页开盾拖成 15 秒的。
  var POP_SEL = ".stash-tag-popup, .stash-performer-popup, [role=\"tooltip\"], .popover";

  var ART_COUNT = 32;
  var PALETTES = [
    ["#1f2937", "#3b5372"],
    ["#241f33", "#4c3f6b"],
    ["#1c2a27", "#37604f"],
    ["#2c211c", "#5f4633"],
    ["#232326", "#45464e"],
    ["#2e1f26", "#5e3d4b"],
    ["#1d2a30", "#3d5b68"],
    ["#272318", "#4f4a2f"]
  ];
  var MOTIFS = 4;

  // 固定英文词，不跟随界面语言
  var SUNNY = ["sunflower", "lemon soda", "cloud", "cotton candy", "daisy", "sea breeze",
    "bubbles", "orange soda", "mint", "sunbeam", "strawberry milk", "marble soda",
    "cherry blossom", "clover", "caramel", "star candy", "peach tea", "rainbow",
    "honeydew", "sunshine"];

  // 六种文字样式：阳光词 / 灰块 / 纯黑块 / 纯白块 / 逐字符符号 / 逐字符字母
  var TEXT_STYLES = ["sunny", "symbol", "black", "white", "glyph", "letters"];
  var DEFAULT_TEXT_STYLE = "sunny";
  // 逐字符替换用的池子：只取单色文字符号。✳✽✻❉❋✤ 这类在 Unicode 里带 emoji 属性，
  // 会被彩色字体接管成绿/黄色小方块；✕ 同样会被接管，框、圆点、字母看着像「加载失败」
  var GLYPHS = "✦✧✶✷✸✹⋆❃❂✢✣※§¶†‡◈❖⁂‖♪♫♭♯∞≈≠∆∇⌘✚⚑";
  var LETTERS = "abcdefghijklmnopqrstuvwxyz";

  // 列表页标签页的名字，出现在浏览器标题里不算泄漏
  var UI_TITLE = ["短片", "图库", "演员", "工作室", "标签", "集合", "标记", "发现", "设置",
    "Scenes", "Galleries", "Performers", "Studios", "Tags", "Groups", "Markers",
    "Discover", "Settings", "Stash", "Stash UI"];

  var state = { on: false, reveal: false };
  var cfg = {
    enabled: false, hoverPeek: true, allowVideo: false, textReadable: false,
    textStyle: DEFAULT_TEXT_STYLE, hideNavButton: false, revealText: false
  };
  var cfgSig = "";

  // ===== i18n：跟随 Stash 界面语言 =====
  var _intlLocale = "";

  (function initIntlBridge() {
    try {
      var api = window.PluginApi;
      if (!api || !api.React || !api.patch || !api.libraries || !api.libraries.Intl) return;
      var React = api.React;
      function IntlBridge() {
        var intl = api.libraries.Intl.useIntl();
        React.useEffect(function () { _intlLocale = intl.locale || ""; });
        return null;
      }
      api.patch.before("App", function (props) {
        return [{ children: React.createElement(React.Fragment, null, React.createElement(IntlBridge), props.children) }];
      });
    } catch (e) {
      console.warn("[peekaboo] i18n bridge unavailable, falling back to Chinese:", e);
    }
  })();

  function tc(zh, en) {
    return (_intlLocale && !/^zh/i.test(_intlLocale)) ? en : zh;
  }

  // ===== 占位图生成 =====
  function rng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function artSvg(k) {
    var pal = PALETTES[k % PALETTES.length];
    var motif = Math.floor(k / PALETTES.length) % MOTIFS;
    var r = rng(k * 7919 + 31);
    var s = [];
    s.push("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 120' width='120' height='120' preserveAspectRatio='xMidYMid slice'>");
    s.push("<defs>");
    s.push("<linearGradient id='g' x1='0' y1='1' x2='1' y2='0'>");
    s.push("<stop offset='0' stop-color='" + pal[0] + "'/><stop offset='1' stop-color='" + pal[1] + "'/></linearGradient>");
    s.push("<radialGradient id='v' cx='0.5' cy='0.35' r='0.8'>");
    s.push("<stop offset='0' stop-color='#ffffff' stop-opacity='0.12'/>");
    s.push("<stop offset='1' stop-color='#000000' stop-opacity='0.18'/></radialGradient>");
    s.push("</defs>");
    s.push("<rect width='120' height='120' fill='url(#g)'/>");

    var i, x, y;
    if (motif === 0) {
      var cx = 40 + r() * 40, cy = 40 + r() * 40;
      for (i = 0; i < 4; i++) {
        s.push("<circle cx='" + cx.toFixed(1) + "' cy='" + cy.toFixed(1) + "' r='" + (15 + i * 16) +
          "' fill='none' stroke='#fff' stroke-opacity='" + (0.16 - i * 0.03).toFixed(2) + "' stroke-width='7'/>");
      }
      s.push("<circle cx='" + cx.toFixed(1) + "' cy='" + cy.toFixed(1) + "' r='9' fill='#fff' fill-opacity='0.16'/>");
    } else if (motif === 1) {
      var ox = r() * 12, oy = r() * 12;
      for (y = 0; y < 9; y++) {
        for (x = 0; x < 9; x++) {
          if (r() < 0.25) continue;
          s.push("<circle cx='" + (ox + x * 14 + 7).toFixed(1) + "' cy='" + (oy + y * 14 + 7).toFixed(1) +
            "' r='" + (2 + r() * 2).toFixed(1) + "' fill='#fff' fill-opacity='" + (0.12 + r() * 0.14).toFixed(2) + "'/>");
        }
      }
    } else if (motif === 2) {
      for (i = 0; i < 3; i++) {
        s.push("<rect x='" + (8 + r() * 50).toFixed(1) + "' y='" + (8 + r() * 50).toFixed(1) +
          "' width='" + (30 + r() * 40).toFixed(1) + "' height='" + (20 + r() * 30).toFixed(1) +
          "' rx='6' fill='#fff' fill-opacity='" + (0.07 + r() * 0.07).toFixed(2) +
          "' transform='rotate(" + (-30 + r() * 60).toFixed(1) + " 60 60)'/>");
      }
    } else {
      for (i = 0; i < 4; i++) {
        var yy = 28 + i * 20;
        s.push("<path d='M0 " + yy + " C 30 " + (yy - 14 + r() * 10).toFixed(1) + ", 60 " +
          (yy + 14 - r() * 10).toFixed(1) + ", 120 " + yy + "' fill='none' stroke='#fff' stroke-opacity='" +
          (0.17 - i * 0.03).toFixed(2) + "' stroke-width='5'/>");
      }
    }

    s.push("<rect width='120' height='120' fill='url(#v)'/>");
    s.push("</svg>");
    return s.join("");
  }

  var ART_HREF = [];                       // 图案 data URI，feImage 的 href
  var COVER_URL = "";                      // <html> 上的封面改用 blob，避免整段 data URI 占据 DOM

  function coverUrl() {
    if (COVER_URL) return COVER_URL;
    try {
      if (window.Blob && window.URL && URL.createObjectURL) {
        COVER_URL = URL.createObjectURL(new Blob([artSvg(0)], { type: "image/svg+xml" }));
        return COVER_URL;
      }
    } catch (e) { /* 回退到 data URI */ }
    return ART_HREF[0];
  }

  function artHref(k) {
    // encodeURIComponent 不转义单引号，而 SVG 属性用的就是单引号 —— 不替换会截断 href
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(artSvg(k)).replace(/'/g, "%27");
  }

  function injectDefs() {
    // 先备好 data URI：重载插件时旧 <defs> 还在，但这里是新的实例，href 表还是空的
    if (!ART_HREF.length) {
      for (var k = 0; k < ART_COUNT; k++) ART_HREF[k] = artHref(k);
      // 播放器那块用同一张图案当背景（见 peekaboo.css），视频本身不参与绘制
      document.documentElement.style.setProperty("--peekaboo-cover", "url(\"" + coverUrl() + "\")");
    }
    if (document.getElementById(DEFS_ID)) return;
    var parts = ["<defs>"];
    for (var i = 0; i < ART_COUNT; i++) {
      parts.push("<filter id='peekaboo-art-" + i + "' x='0' y='0' width='100%' height='100%' color-interpolation-filters='sRGB'>");
      // x/y 必须显式写 0：省略时 Chrome 的 feImage 定位不按 region 原点算，遮罩图案
      // 会整体偏到元素左上角外侧半个尺寸（32px 的头像看起来往左上跑、还比元素大一圈，
      // 贴到卡片边距上）。写死 0/0 后图案严格落在元素盒内，位置和关盾时一致。
      parts.push("<feImage href='" + ART_HREF[i] + "' x='0' y='0' preserveAspectRatio='xMidYMid slice' width='100%' height='100%'/>");
      parts.push("</filter>");
    }
    parts.push("</defs>");

    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("id", DEFS_ID);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    svg.innerHTML = parts.join("");
    document.body.appendChild(svg);
  }

  // ===== 画面打标 =====
  function hash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h;
  }

  function artIndexOf(el) {
    var key = el.getAttribute("src") || el.getAttribute("poster") || "";
    if (!key && el.tagName === "VIDEO") key = el.currentSrc || "";
    // 雪碧图格子没有 src，用 background-position 之类的内联样式区分，否则整片格子同一张
    if (!key) key = (el.getAttribute("style") || "").slice(0, 140);
    if (!key || key.length < 8) key = (el.getAttribute("class") || "") + "|" + el.outerHTML.slice(0, 160);
    return hash(key) % ART_COUNT;
  }

  // filter 的绘制结果不受 border-radius 裁剪（Chrome 一直如此）：圆形头像这类元素
  // 遮上图案后四角会方出来、糊到旁边的文字和边距上。CSS 那边用 clip-path: border-box
  // 补裁一刀，形状与关盾时一致，不需要在这里读每个元素的圆角。
  //
  // 元素自带的 border 也会被 filter 一起替换掉（Refract 给头像的 1.33px 淡蓝描边），
  // 试过在父级补一圈 box-shadow 把它画回来：能画对，但只能放在空闲时段补 —— 读样式
  // 和读布局都不能在开盾那一下同步做，否则每次新增节点都要重算一遍。
  // 结果是描边要晚一两秒才出现，比"没有描边"更难解释，所以不做。
  function mark(el) {
    if (!el || el.__peekabooMarked) return;
    el.__peekabooMarked = true;
    el.setAttribute(ART_ATTR, String(artIndexOf(el)));
  }

  function isMediaBackground(el, bg) {
    if (bg.indexOf("data:image/svg") !== -1) return false;              // 国旗等内联 SVG，不是画面
    if (MEDIA_BG.test(bg) || /sprite|screenshot|preview|thumb/i.test(bg)) return true;
    if (/data:image\//.test(bg)) {                                      // 内联位图（精灵图插件等）
      var r = el.getBoundingClientRect();
      return Math.max(r.width, r.height) >= 80;
    }
    return false;
  }

  function markBgEl(el) {
    if (!el || el.__peekabooMarked || el.tagName === "IMG" || el.tagName === "VIDEO") return;
    // 插件把画面挂在自定义属性上、由伪元素铺出来（工作室头像的模糊铺底）：计算样式的
    // backgroundImage 是 none，URL 还常是外站直链 —— 只能按选择器认
    var compat = !!(COMPAT_BG && el.matches(COMPAT_BG));
    var bg = window.getComputedStyle(el).backgroundImage;
    if (bg.indexOf("url(") < 0 && !compat) return;
    if (!isMediaBackground(el, bg) && !compat) return;
    mark(el);
  }

  function markTree(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches(SEL)) mark(root);
    var list = root.querySelectorAll(SEL);
    for (var i = 0; i < list.length; i++) mark(list[i]);

    if (root.matches && root.matches(BG_SEL)) markBgEl(root);
    var bgs = root.querySelectorAll(BG_SEL);
    for (var j = 0; j < bgs.length; j++) markBgEl(bgs[j]);
  }

  function markAll() {
    markTree(document.documentElement);
  }

  // 兜底：不用内联样式的背景图（主题/第三方插件自带的类）只能逐个读计算样式。
  // 单价 ~0.3ms/个，首页 12k 个元素就是 3–4 秒，同步跑会把页面冻住十几秒。
  // 所以开启时全扫一次、但切成 8ms 一片在空闲时段跑；之后只扫新增的子树
  // （scheduleBgScan），不再整页重扫 —— 否则页面每动一下都整页卡一秒。
  var bgScanGen = 0;
  var bgScanTimer = 0;
  var bgRoots = [];

  function markBgTree(root) {
    if (!root || root.nodeType !== 1) return;
    markBgEl(root);
    var all = root.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) markBgEl(all[i]);
  }

  function scanBackgrounds() {
    if (!state.on) return;
    var gen = ++bgScanGen;
    var all = document.querySelectorAll("*");
    var i = 0;
    (function step() {
      if (!state.on || gen !== bgScanGen) return;
      var until = Date.now() + 8;
      while (i < all.length && Date.now() < until) markBgEl(all[i++]);
      if (i >= all.length) return;
      if (window.requestIdleCallback) window.requestIdleCallback(step, { timeout: 400 });
      else setTimeout(step, 30);
    })();
  }

  function scheduleBgScan(root) {
    if (root && root.nodeType === 1) bgRoots.push(root);
    if (bgScanTimer) return;
    bgScanTimer = setTimeout(function () {
      bgScanTimer = 0;
      if (!state.on) { bgRoots = []; return; }
      var roots = bgRoots;
      bgRoots = [];
      // 没带根节点（外部直接调）时才退回全量，保持旧调用语义
      if (!roots.length) { scanBackgrounds(); return; }
      for (var i = 0; i < roots.length; i++) {
        if (roots[i].isConnected) markBgTree(roots[i]);
      }
    }, 1500);
  }

  // ===== 文字打码 =====
  var textOrig = new Map();   // Text -> { orig, masked }
  var attrOrig = [];          // { el, name, orig, masked }
  var titleState = { orig: "", masked: "" };

  function visualLen(t) {
    var n = 0;
    for (var i = 0; i < t.length; i++) {
      if (/\s/.test(t.charAt(i))) { n += 0.34; continue; }
      n += t.charCodeAt(i) > 0x2e80 ? 1 : 0.56;
    }
    return n;
  }

  // 逐字符换掉，空格照留，替换后与原文一样长
  function perChar(s, seed, pool) {
    var r = rng(seed >>> 0);
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      out += /\s/.test(ch) ? ch : pool.charAt(Math.floor(r() * pool.length));
    }
    return out;
  }

  // 标题、人名、标签是单词首字母大写（跟 Stash 原生与 StashDB 一致），描述是句首大写
  function titleCase(s) {
    return s.replace(/(^|\s)(\S)/g, function (m, sp, ch) { return sp + ch.toUpperCase(); });
  }

  function sentenceCase(s) {
    var i = s.search(/[a-zA-Z]/);
    if (i < 0) return s;
    return s.slice(0, i) + s.charAt(i).toUpperCase() + s.slice(i + 1);
  }

  function applyCase(s, sentence) {
    return sentence ? sentenceCase(s) : titleCase(s);
  }

  function maskValue(s, seed, words, sentence) {
    if (cfg.textStyle === "sunny") {
      var base = (seed || 0) >>> 0;
      // 词数按视觉宽度算，不按字符数：30 个汉字只出 2 个词，会把两行标题/简介压成
      // 一行，块矮了、卡片跟着矮，Refract 这类把标题简介排进卡片的主题就整行错位。
      // 一个词约合 4 个视觉宽度单位（6 个拉丁字符 + 空格），除 4 就是等宽替换
      var n = words > 0 ? words : Math.max(1, Math.min(28, Math.round(visualLen(s) / 4)));
      var out = [];
      for (var i = 0; i < n; i++) out.push(SUNNY[(base + i * 7) % SUNNY.length]);
      return applyCase(out.join(" "), sentence);
    }
    if (cfg.textStyle === "glyph") return perChar(s, seed || 0, GLYPHS);
    if (cfg.textStyle === "letters") return applyCase(perChar(s, seed || 0, LETTERS), sentence);
    // symbol / black / white 都是等长块，差别只在颜色，颜色由 CSS 按 data-peekaboo-text 给
    var len = Math.max(1, Math.min(80, Math.round(visualLen(s))));
    var buf = "";
    for (var j = 0; j < len; j++) buf += "█";
    return buf;
  }

  function normalizeStyle(v) {
    var s = String(v || "").trim().toLowerCase();
    return TEXT_STYLES.indexOf(s) >= 0 ? s : "";
  }

  function isSentenceText(el) {
    return !!(el && el.closest && el.closest(DESC_SEL));
  }

  // 一条替换结果里的词数：0 = 按原文长度自动。项名固定一个词，主名 1–2 个，别名可多几个
  function wordsFor(el, orig) {
    if (el.closest(".alias-head")) return 3;
    if (el.closest(".performer-name")) return visualLen(orig || "") > 8 ? 2 : 1;
    if (el.closest(".detail-item-title")) return 1;
    return 0;
  }

  function textNodesOf(el) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    var out = [];
    var n;
    while ((n = walker.nextNode())) {
      var p = n.parentElement;
      if (!p || inSafeZone(p)) continue;                                // 按钮/输入框里的字保留
      out.push(n);
    }
    return out;
  }

  // 组标签「名字 · 12」：名字是库内容要遮，末尾计数是插件自己的统计，留着才有用
  function keepTail(el, text) {
    if (!COMPAT_TAIL || !el.matches || !el.matches(COMPAT_TAIL)) return "";
    var m = /^([\s\S]*?)(\s*·\s*\d+)\s*$/.exec(text);
    return m && m[1].trim() ? m[2] : "";
  }

  // 整块当一个单位替换：像「性别:」这种被 React 拆成两个文本节点的，按节点分头替换会变成两个词
  function maskUnit(el, words) {
    // 只认自己这一层的文字：嵌套的字段/链接/药丸（owner 是自己的后代）各自成块，别被父级吞掉；
    // 反过来，目标只是字段内部的一个普通 span 时（owner 是祖先）仍归自己处理
    var nodes = textNodesOf(el).filter(function (node) {
      var owner = node.parentElement && node.parentElement.closest(FIELD_SEL);
      return !owner || owner === el || !el.contains(owner);
    });
    if (!nodes.length) return false;

    // 整块取样只算浮层外面的节点：hover 弹层（标签名、演员弹层）里的字虽然被藏着，
    // 也算进了整块原文，结果一个 6px 宽的计数「7」被替换成 360px 的长短语，卡片底栏直接撑爆。
    // 弹层里的字按节点自己的长度单独遮，弹出来时同样看不到原文。
    var hidden = [];
    nodes = nodes.filter(function (n) {
      var p = n.parentElement;
      if (!p || !p.closest(POP_SEL)) return true;
      hidden.push(n);
      return false;
    });
    for (var h = 0; h < hidden.length; h++) {
      var hn = hidden[h];
      var hr = textOrig.get(hn);
      var ho = hr ? hr.orig : hn.nodeValue;
      if (!ho || !ho.trim()) continue;
      var hm = maskValue(ho, hash(ho), 0, isSentenceText(el));
      if (cfg.textStyle === "sunny") hm += " ";
      textOrig.set(hn, { orig: ho, masked: hm });
      if (hn.nodeValue !== hm) hn.nodeValue = hm;
    }
    if (!nodes.length) return true;
    var done = true;
    var orig = "";
    for (var i = 0; i < nodes.length; i++) {
      var rec = textOrig.get(nodes[i]);
      orig += rec ? rec.orig : nodes[i].nodeValue;
      if (!rec || rec.masked !== nodes[i].nodeValue) done = false;
    }
    if (done || !orig.trim()) return false;

    // 详情区一行是「标签: 值」，只遮值，标签留着当路标；没有冒号的纯分组标签（「图库」）不遮
    var prefix = "";
    if (el.tagName === "H6") {
      var m = /^([^:：]{1,12}[:：]\s*)([\s\S]*)$/.exec(orig);
      if (!m || !m[2].trim()) return false;
      prefix = m[1];
    }
    var body = orig.slice(prefix.length);
    var tail = keepTail(el, body);
    if (tail) body = body.slice(0, body.length - tail.length);
    var masked = prefix + maskValue(body, hash((el.getAttribute("class") || el.tagName) + "|" + body),
      words, isSentenceText(el));
    // 英文词要靠空格隔开，否则相邻节点/元素会连成 "mintsunshine"
    if (cfg.textStyle === "sunny" && !tail) masked += " ";
    masked += tail;

    var target = null;
    for (var t = 0; t < nodes.length; t++) {
      var r0 = textOrig.get(nodes[t]);
      if ((r0 ? r0.orig : nodes[t].nodeValue).trim()) { target = nodes[t]; break; }
    }
    if (!target) target = nodes[0];

    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];
      var r = textOrig.get(node);
      var o = r ? r.orig : node.nodeValue;
      var mm = node === target ? masked : "";
      textOrig.set(node, { orig: o, masked: mm });
      if (node.nodeValue !== mm) node.nodeValue = mm;
    }
    return true;
  }

  function unmaskNode(node) {
    var rec = textOrig.get(node);
    if (!rec) return;
    if (node.isConnected && node.nodeValue === rec.masked) node.nodeValue = rec.orig;
    textOrig.delete(node);
  }

  // 控件里的 title/alt 一律留原样，除非插件把库内容塞在了那儿（见 compat 的 attr）
  function attrMaskable(n) {
    return !inSafeZone(n) || !!(COMPAT_ATTR && n.matches(COMPAT_ATTR));
  }

  function maskAttrs(el) {
    var list = el.querySelectorAll("[title]");
    var own = el.hasAttribute && el.hasAttribute("title") ? [el] : [];
    var nodes = own.concat(Array.prototype.slice.call(list));
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.__peekabooAttr || !attrMaskable(n)) continue;
      n.__peekabooAttr = true;
      var orig = n.getAttribute("title");
      if (!orig || !orig.trim()) continue;
      var masked = maskValue(orig, hash(orig));
      attrOrig.push({ el: n, name: "title", orig: orig, masked: masked });
      n.setAttribute("title", masked);
    }
    var imgs = el.tagName === "IMG" ? [el] : Array.prototype.slice.call(el.querySelectorAll("img[alt]"));
    for (var k = 0; k < imgs.length; k++) {
      var img = imgs[k];
      var alt = img.getAttribute("alt");
      if (!alt || !alt.trim() || img.__peekabooAttr) continue;
      if (!attrMaskable(img)) continue;
      img.__peekabooAttr = true;
      var am = maskValue(alt, hash(alt));
      attrOrig.push({ el: img, name: "alt", orig: alt, masked: am });
      img.setAttribute("alt", am);
    }
  }

  function restoreAttrs() {
    for (var i = 0; i < attrOrig.length; i++) {
      var a = attrOrig[i];
      if (a.el.isConnected && a.el.getAttribute(a.name) === a.masked) a.el.setAttribute(a.name, a.orig);
      a.el.__peekabooAttr = false;
    }
    attrOrig = [];
  }

  function inSafeZone(el) {
    if (!el || !el.closest) return false;
    var safe = el.closest(SAFE_SEL);
    if (!safe) return false;
    // 插件把字段放进自己的按钮/链接里（演员名药丸、工作室组标签），控件在外、字段在内；
    // 也有整颗按钮本身就是一条库内容的。两种都算“字段”，里面的字要遮。
    // 反过来，字段容器里包着的控件（卡片角标菜单）照旧按控件处理。
    var field = el.closest(FIELD_SEL);
    return !(field && safe.contains(field));
  }

  // 遮字元素默认保留原色；只有登记进 grey 名单的才统一中性灰（原生字段常是低对比深色字，
  // 块会和背景糊在一起，第三方插件自己的配色则没必要动）
  function markMasked(el) {
    if (el.__peekabooMasked) return;
    el.__peekabooMasked = true;
    el.setAttribute("data-peekaboo-masked", "");
    if (COMPAT_GREY && el.matches(COMPAT_GREY)) el.setAttribute("data-peekaboo-grey", "");
  }

  function unmaskEls() {
    var list = document.querySelectorAll("[data-peekaboo-masked]");
    for (var i = 0; i < list.length; i++) {
      list[i].removeAttribute("data-peekaboo-masked");
      list[i].removeAttribute("data-peekaboo-grey");
      list[i].__peekabooMasked = false;
    }
  }

  // 悬停只露这一张卡片的文字：按范围还原，别动整页
  function unmaskWithin(root) {
    var drop = [];
    textOrig.forEach(function (rec, node) {
      if (!root.contains(node)) return;
      if (node.isConnected && node.nodeValue === rec.masked) node.nodeValue = rec.orig;
      drop.push(node);
    });
    for (var i = 0; i < drop.length; i++) textOrig.delete(drop[i]);
    var els = root.querySelectorAll("[data-peekaboo-masked]");
    for (var j = 0; j < els.length; j++) {
      els[j].removeAttribute("data-peekaboo-masked");
      els[j].removeAttribute("data-peekaboo-grey");
      els[j].__peekabooMasked = false;
    }
    var keep = [];
    for (var k = 0; k < attrOrig.length; k++) {
      var a = attrOrig[k];
      if (!root.contains(a.el)) { keep.push(a); continue; }
      if (a.el.isConnected && a.el.getAttribute(a.name) === a.masked) a.el.setAttribute(a.name, a.orig);
      a.el.__peekabooAttr = false;
    }
    attrOrig = keep;
  }

  function isSettingsPage() {
    return location.pathname.indexOf("/settings") === 0;
  }

  function maskEl(el) {
    if (!el || inSafeZone(el)) return;
    var masked = false;
    if (el.matches(UNIT_SEL)) {
      masked = maskUnit(el, wordsFor(el, el.textContent));
    } else {
      // 容器里有角色元素（项的标题/值、主名、别名）就逐个处理，别把整块并成一条
      var units = el.querySelectorAll(UNIT_SEL);
      if (units.length) {
        for (var u = 0; u < units.length; u++) {
          if (maskUnit(units[u], wordsFor(units[u], units[u].textContent))) masked = true;
        }
      } else {
        masked = maskUnit(el, 0);
      }
    }
    maskAttrs(el);
    if (masked) markMasked(el);                                         // 没遮的标签保持原色
  }

  // ===== scope 兜底：第三方没给逐字段类名时，容器内按元素整块替换 =====
  // 只取「元素自己的直接文本」，子元素各算一块；控件、白名单与已登记的字段不碰。
  function scopeSkip(el) {
    if (el.closest(SAFE_SEL)) return true;
    if (el.closest(FIELD_SEL)) return true;
    if (COMPAT_IGNORE && el.closest(COMPAT_IGNORE)) return true;
    return false;
  }

  function maskOwnText(el) {
    var nodes = [];
    for (var c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 && /\S/.test(c.nodeValue)) nodes.push(c);
    }
    if (!nodes.length) return false;
    var orig = "";
    var done = true;
    var i;
    for (i = 0; i < nodes.length; i++) {
      var rec = textOrig.get(nodes[i]);
      orig += rec ? rec.orig : nodes[i].nodeValue;
      if (!rec || rec.masked !== nodes[i].nodeValue) done = false;
    }
    if (done || !orig.trim()) return false;
    var masked = maskValue(orig, hash((el.getAttribute("class") || el.tagName) + "|" + orig), 0, false);
    if (cfg.textStyle === "sunny") masked += " ";
    var target = 0;
    for (var t = 0; t < nodes.length; t++) {
      if (((textOrig.get(nodes[t]) || {}).orig || nodes[t].nodeValue).trim()) { target = t; break; }
    }
    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];
      var o = (textOrig.get(node) || {}).orig || node.nodeValue;
      var mm = j === target ? masked : "";
      textOrig.set(node, { orig: o, masked: mm });
      if (node.nodeValue !== mm) node.nodeValue = mm;
    }
    return true;
  }

  function maskScopeEl(el) {
    if (!el || el.nodeType !== 1) return;
    var list = [el].concat(Array.prototype.slice.call(el.querySelectorAll("*")));
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (scopeSkip(n)) continue;
      if (maskOwnText(n)) markMasked(n);
    }
  }

  function maskScopeTree(root) {
    if (!COMPAT_SCOPE || !root.matches) return;
    var host = root.closest(COMPAT_SCOPE);
    if (host) {
      maskScopeEl(root);                                                // 新增节点落在兜底容器里
      return;
    }
    if (root.matches(COMPAT_SCOPE)) { maskScopeEl(root); return; }      // 新增的就是容器本身
    var inner = root.querySelectorAll(COMPAT_SCOPE);                    // 新增节点里带着容器
    for (var i = 0; i < inner.length; i++) maskScopeEl(inner[i]);
  }

  function maskTree(root) {
    if (!root || cfg.textReadable || !state.on) return;
    if (state.reveal && cfg.revealText) return;                         // 正按 Shift 全页露原图，别遮回去
    if (peekTextEl && root !== document.documentElement && peekTextEl.contains(root)) return;
    if (isSettingsPage()) return;                                       // 设置页没有库内容，一律不动
    if (root.nodeType === 3) {                                          // 文本节点被 React 改写
      var p = root.parentElement;
      if (!p || inSafeZone(p)) return;
      var unit = p.closest(UNIT_SEL);
      if (unit) {
        if (maskUnit(unit, wordsFor(unit, unit.textContent))) markMasked(unit);
        return;
      }
      if (COMPAT_SCOPE && p.closest(COMPAT_SCOPE) && !p.closest(FIELD_SEL)) {
        if (maskOwnText(p)) markMasked(p);
        return;
      }
      if (!p.closest(FIELD_SEL)) return;                                // 只处理字段区，别把界面文字也遮了
      if (maskUnit(p, 0)) markMasked(p);
      return;
    }
    if (root.nodeType !== 1) return;
    var els = [];
    if (root.matches && root.matches(FIELD_SEL)) els.push(root);
    var list = root.querySelectorAll(FIELD_SEL);
    for (var i = 0; i < list.length; i++) els.push(list[i]);
    for (var j = 0; j < els.length; j++) maskEl(els[j]);

    // 控件要整个免遮，但插件可能把库里的名字塞在它的 title 上（演员名药丸）
    if (COMPAT_ATTR) {
      if (root.matches && root.matches(COMPAT_ATTR)) maskAttrs(root);
      var extra = root.querySelectorAll(COMPAT_ATTR);
      for (var k = 0; k < extra.length; k++) maskAttrs(extra[k]);
    }
    maskScopeTree(root);
  }

  function unmaskAll() {
    textOrig.forEach(function (rec, node) { unmaskNode(node); });
    textOrig.clear();
    restoreAttrs();
    unmaskEls();
  }

  function maskTitle() {
    if (cfg.textReadable || !state.on || isSettingsPage()) return;
    if (state.reveal && cfg.revealText) return;
    var t = document.title;
    if (!t) return;
    if (titleState.masked && t === titleState.masked) return;
    titleState.orig = t;
    var parts = t.split(" | ");
    if (UI_TITLE.indexOf(parts[0].trim()) === -1) parts[0] = "██████";
    titleState.masked = parts.join(" | ");
    document.title = titleState.masked;
  }

  function restoreTitle() {
    if (titleState.orig && document.title === titleState.masked) document.title = titleState.orig;
    titleState = { orig: "", masked: "" };
  }

  function applyTextMasks() {
    if (!state.on || cfg.textReadable || isSettingsPage()) {
      unmaskAll();
      restoreTitle();
      return;
    }
    document.documentElement.setAttribute(TEXT_ATTR, cfg.textStyle);     // 块状样式的颜色由 CSS 按它取
    maskTree(document.documentElement);
    maskTitle();
  }

  // ===== 动态内容 =====
  // 新增节点同步打标：交给下一帧就会先画出一帧原图（播放器海报、进度条预览气泡就是这里漏的）
  var textQueue = [];
  var textQueued = false;

  function flushText() {
    textQueued = false;
    var list = textQueue;
    textQueue = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n.isConnected) continue;
      if (n.nodeType === 1) { markTree(n); maskTree(n); } else maskTree(n);
    }
    // 无限滚动会不断换掉文本节点，离场的引用留着没用
    if (textOrig.size > 4000) {
      textOrig.forEach(function (rec, node) {
        if (!node.isConnected) textOrig.delete(node);
      });
    }
  }

  function queueText(n) {
    textQueue.push(n);
    if (textQueued) return;
    textQueued = true;
    Promise.resolve().then(flushText);                                  // 微任务，仍在本次绘制前
  }

  var observer = new MutationObserver(function (mutations) {
    if (!state.on) return;
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      if (m.type === "childList") {
        for (var j = 0; j < m.addedNodes.length; j++) {
          var node = m.addedNodes[j];
          if (node.nodeType === 3) { queueText(node); continue; }       // React 换掉整段文字时不经过元素节点
          if (node.nodeType !== 1) continue;
          markTree(node);
          maskTree(node);
          scheduleBgScan(node);                                          // 兜底扫描只跑这棵子树，别整页重扫
        }
      } else if (m.type === "characterData") {
        if (m.target && m.target.nodeType === 3) queueText(m.target);
      } else if (m.target && m.target.nodeType === 1) {
        queueText(m.target);
      }
    }
  });

  function startObserver() {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["src", "poster"]
    });

    // 浏览器标题：文字被改、或 SPA 换页时整个 <title> 被换掉，都要重新遮。
    // 观察 head 的子树就够，换元素和换文字都在里面，不用定时重挂
    var titleObs = new MutationObserver(function () {
      if (state.on && !cfg.textReadable) maskTitle();
    });
    titleObs.observe(document.head || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  // ===== 视频 =====
  function pauseAllVideos() {
    var list = document.querySelectorAll("video");
    for (var i = 0; i < list.length; i++) {
      try { list[i].pause(); } catch (e) { /* 播放器未就绪 */ }
    }
  }

  document.addEventListener("play", function (e) {
    if (!state.on || cfg.allowVideo) return;
    var v = e.target;
    if (!v || v.tagName !== "VIDEO") return;
    // 露原图期间预览视频要照常播，不然掀开盖子只有一张静止帧
    if (state.reveal || (v.closest && v.closest("." + PEEK))) return;
    // 其余时候卡片预览在 CSS 里已经整块不显示（见 peekaboo.css），还在播就只是白烧解码
    v.muted = true;
    try { v.pause(); } catch (err) { /* 忽略 */ }
  }, true);

  // ===== 悬停预览 =====
  var peekEl = null;
  var peekTextEl = null;          // 悬停时被还原了文字的那张卡片
  var peekVideo = null;           // 露原图期间放出来播放的那张预览视频
  var peekPending = null;
  var peekTimer = 0;
  var pressEl = null;             // 手指正按住的卡片（含 350ms 等待期）
  var muteClickUntil = 0;         // 长按刚结束，紧跟的那次 click 不算数
  var PEEK_DELAY = 280;

  // 预览视频被 CSS 整块隐藏，平时拦着不播；按住时放出来播，松手就停，
  // 这样既能看到动态预览，也不会让视频在后台一直解码
  function stopPeekVideo() {
    var v = peekVideo;
    peekVideo = null;
    if (!v) return;
    try { v.pause(); } catch (e) { /* 未就绪 */ }
  }

  function startPeekVideo(el) {
    stopPeekVideo();
    if (cfg.allowVideo || !el) return;
    var v = el.querySelector(PREVIEW_VID);
    if (!v) return;
    peekVideo = v;
    v.muted = true;
    var p = v.play();
    if (p && p.catch) p.catch(function () { /* 自动播放被拒，停在首帧 */ });
  }

  function cancelPeek() {
    if (peekTimer) { clearTimeout(peekTimer); peekTimer = 0; }
    peekPending = null;
  }

  // 卡片本身是链接：长按默认会起选区、弹「在新标签页打开」，选区带来的 touchcancel
  // 会把预览当场掐掉，松手后紧跟的 click 还会把场景点开。按住期间一并挡掉。
  function pressStart(el) {
    if (pressEl === el) return;
    pressEnd();
    pressEl = el;
    el.classList.add(PRESS);
  }

  function pressEnd() {
    if (!pressEl) return;
    pressEl.classList.remove(PRESS);
    pressEl = null;
  }

  document.addEventListener("selectstart", function (e) {
    if (pressEl && pressEl.contains(e.target)) e.preventDefault();
  }, true);

  document.addEventListener("contextmenu", function (e) {
    if (pressEl && pressEl.contains(e.target)) e.preventDefault();
  }, true);

  document.addEventListener("click", function (e) {
    if (!muteClickUntil) return;
    if (Date.now() > muteClickUntil) { muteClickUntil = 0; return; }
    muteClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // 把悬停时露出来的文字重新遮回去
  function maskPeekText() {
    var el = peekTextEl;
    peekTextEl = null;
    if (el && el.isConnected && state.on && !cfg.textReadable) maskTree(el);
  }

  function peekStart(el) {
    if (!el || !el.isConnected) return;
    if (peekEl && peekEl !== el) {
      peekEl.classList.remove(PEEK);
      maskPeekText();
      stopPeekVideo();
    }
    peekEl = el;
    el.classList.add(PEEK);
    startPeekVideo(el);
    if (cfg.revealText && !cfg.textReadable && state.on) {
      unmaskWithin(el);
      peekTextEl = el;
    }
  }

  function peekEnd() {
    cancelPeek();
    pressEnd();
    maskPeekText();
    if (peekEl) {
      peekEl.classList.remove(PEEK);
      peekEl = null;
    }
    stopPeekVideo();
  }

  function peekHost(e) {
    var t = e.target;
    if (!t || !t.closest) return null;
    // 播放页：画面、海报、盖在它们上面的背景图都挂在 .video-js 里，露的时候整块一起露
    var player = t.closest(".video-js");
    if (player) return player;
    var card = t.closest(HOST_SEL);
    if (card) {
      if (card.querySelector("img, video, [" + ART_ATTR + "]")) return card;
      // 标签列表这类卡片没有封面，悬停只为露文字，没有可露的图就不必计时
      if (cfg.revealText && !cfg.textReadable) return card;
    }
    return t.closest("[" + ART_ATTR + "], img, video");
  }

  function schedulePeek(host, delay) {
    cancelPeek();
    peekPending = host;
    peekTimer = setTimeout(function () {
      peekTimer = 0;
      var el = peekPending;
      peekPending = null;
      peekStart(el);
    }, delay);
  }

  document.addEventListener("pointerover", function (e) {
    if (!state.on || !cfg.hoverPeek || state.reveal) return;
    var host = peekHost(e);
    if (!host) return;
    if (host === peekEl || host === peekPending) return;                // 卡片内部移动不重置计时
    if (peekEl) peekEnd();                                              // 换卡：先还原上一张的文字
    schedulePeek(host, PEEK_DELAY);
  }, true);

  document.addEventListener("pointerout", function (e) {
    var to = e.relatedTarget;
    // 计时还没到就移开也要取消，否则计时器会把已经离开的卡片钉在“露原图”状态
    if (peekPending && (!to || !peekPending.contains(to))) cancelPeek();
    if (peekEl && (!to || !peekEl.contains(to))) peekEnd();
  }, true);

  // 触屏：长按预览
  document.addEventListener("touchstart", function (e) {
    if (!state.on || !cfg.hoverPeek || state.reveal) return;
    muteClickUntil = 0;                                                  // 新手势，上一轮的长按静音作废
    var host = peekHost(e);
    if (!host || host === peekEl) return;
    pressStart(host);
    schedulePeek(host, 350);
  }, { capture: true, passive: true });

  ["touchend", "touchcancel", "touchmove"].forEach(function (ev) {
    document.addEventListener(ev, function () {
      // 看过预览的这次长按只算「看一眼」，不算点击：吃掉紧跟其后的 click，别顺手把场景打开
      if (ev !== "touchmove" && peekEl) muteClickUntil = Date.now() + 700;
      pressEnd();
      if (ev === "touchmove" && !peekEl && !peekPending) return;
      peekEnd();
    }, { capture: true, passive: true });
  });

  // 按住 Shift 全局露
  function setReveal(on) {
    on = !!on && state.on;
    if (state.reveal === on) return;
    state.reveal = on;
    if (on) peekEnd();
    document.documentElement.classList.toggle(REVEAL, on);
    // 图片/视频靠 CSS 类换回原图；文字是直接改文本节点的，CSS 还原不了，只能整页跑一遍
    if (!cfg.textReadable) {
      if (on) {
        if (cfg.revealText) {
          unmaskAll();
          restoreTitle();
        }
      } else {
        applyTextMasks();                                              // 松开一律重遮，别停在上次露着的状态
      }
    }
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Shift" || !state.on) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    setReveal(true);
  }, true);

  document.addEventListener("keyup", function (e) {
    if (e.key === "Shift") setReveal(false);
  }, true);

  window.addEventListener("blur", function () { setReveal(false); });

  // ===== 开关 =====
  function setState(on, persist) {
    on = !!on;
    state.on = on;
    if (on) {
      markAll();
      scanBackgrounds();
    }
    document.documentElement.classList.toggle(ON, on);
    if (!on) peekEnd();
    setReveal(false);
    applyTextMasks();
    if (on && !cfg.allowVideo) pauseAllVideos();

    try { localStorage.setItem(LS_KEY, on ? "1" : "0"); } catch (e) { /* 无痕模式 */ }

    updateButton();
    if (persist) persistState();
  }

  // 设置页读的是 Apollo 的 configuration 缓存：写回后让它失效，
  // 下次进设置页才会重新拉，否则那份旧快照会在保存别的插件时把这次改动覆盖回去。
  // 取不到这个调试钩子（Apollo 未开启）时跳过，行为退回旧版
  function invalidateConfigCache() {
    try {
      var c = window.__APOLLO_CLIENT__;
      if (c && c.cache && c.cache.evict) {
        c.cache.evict({ id: "ROOT_QUERY", fieldName: "configuration" });
      }
    } catch (e) { /* 忽略 */ }
  }

  // configurePlugin 是整体覆盖：必须带上全部设置项，否则没传的会被写成空。
  // 写回前重读一次：设置页里刚改的项还没同步到本地，拿旧值写回会把它盖掉
  function persistState() {
    loadConfig().then(function (ok) {
      if (!ok) return;
      cfg.enabled = state.on;
      cfgSig = signature();
      return saveConfig({
        enabled: cfg.enabled,
        hoverPeek: cfg.hoverPeek,
        allowVideo: cfg.allowVideo,
        textReadable: cfg.textReadable,
        textStyle: cfg.textStyle,
        hideNavButton: cfg.hideNavButton,
        revealText: cfg.revealText
      });
    }).then(invalidateConfigCache).catch(function (e) {
      console.warn("[peekaboo] 保存状态失败：", e);
    });
  }

  function gql(query, variables) {
    return fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ query: query, variables: variables || {} })
    }).then(function (res) {
      return res.json();
    }).then(function (json) {
      if (json.errors && json.errors.length) throw new Error(json.errors[0].message);
      return json.data;
    });
  }

  function saveConfig(settings) {
    return gql("mutation($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}", {
      id: PLUGIN_ID,
      input: settings
    }).catch(function (e) {
      console.warn("[peekaboo] 写入设置失败：", e);
    });
  }

  // 插件设置没有「默认值」字段，新装的插件读到的全是 false / ""。
  // 用 textStyle 是否为空判断「从没保存过」，此时把默认值写回去，设置页才和实际行为一致
  var DEFAULTS = {
    hoverPeek: true, allowVideo: false, textReadable: false,
    textStyle: DEFAULT_TEXT_STYLE, revealText: false
  };

  function loadConfig() {
    return gql("{configuration{plugins}}").then(function (data) {
      var plugins = (data && data.configuration && data.configuration.plugins) || {};
      var s = plugins[PLUGIN_ID] || {};
      var raw = s.textStyle == null ? "" : String(s.textStyle).trim();
      var first = !raw;
      cfg.enabled = s.enabled === true;
      cfg.hoverPeek = first ? DEFAULTS.hoverPeek : s.hoverPeek !== false;
      cfg.allowVideo = first ? DEFAULTS.allowVideo : s.allowVideo === true;
      cfg.textReadable = first ? DEFAULTS.textReadable : s.textReadable === true;
      cfg.hideNavButton = s.hideNavButton === true;                       // 反向：false = 显示按钮，不依赖写回
      cfg.revealText = first ? DEFAULTS.revealText : s.revealText === true;
      cfg.textStyle = normalizeStyle(raw) || DEFAULTS.textStyle;
      if (first) {
        saveConfig({
          enabled: cfg.enabled,
          hoverPeek: cfg.hoverPeek,
          allowVideo: cfg.allowVideo,
          textReadable: cfg.textReadable,
          textStyle: cfg.textStyle,
          hideNavButton: cfg.hideNavButton,
          revealText: cfg.revealText
        });
      }
      // 配置读到时页面可能已经遮过一轮（那时用的还是默认样式），块的颜色靠这个属性取
      document.documentElement.setAttribute(TEXT_ATTR, cfg.textStyle);
      return true;
    }).catch(function (e) {
      console.warn("[peekaboo] 读取设置失败：", e);
      return false;
    });
  }

  function signature() {
    return [cfg.enabled, cfg.hoverPeek, cfg.allowVideo, cfg.textReadable, cfg.textStyle,
      cfg.hideNavButton, cfg.revealText].join("|");
  }

  // 设置页保存后，换页/回到前台时重读一次，不用手动刷新
  function refreshFromSettings() {
    loadConfig().then(function (ok) {
      if (!ok) return;
      var sig = signature();
      if (sig === cfgSig) return;
      cfgSig = sig;
      if (state.reveal) setReveal(false);                               // 设置变了，先退出临时露，免得停在半截状态
      if (cfg.enabled !== state.on) {
        setState(cfg.enabled, false);
      } else {
        if (state.on) {
          unmaskAll();                                                  // 样式/范围整个变过，先复原再重遮
          applyTextMasks();
          if (!cfg.allowVideo) pauseAllVideos();
        } else {
          unmaskAll();
        }
        updateButton();
      }
      syncButton();
    });
  }

  function startSettingsSync() {
    window.addEventListener("focus", refreshFromSettings);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) refreshFromSettings();
    });
    window.addEventListener("popstate", refreshFromSettings);

    // SPA 换页后同步一次，别的设备改了设置也能跟上
    var push = history.pushState;
    history.pushState = function () {
      var ret = push.apply(this, arguments);
      setTimeout(refreshFromSettings, 400);
      return ret;
    };
  }

  // ===== 导航栏按钮 =====
  function createButton() {
    if (document.getElementById(WRAP_ID)) return;
    var wrap = document.createElement("a");
    wrap.id = WRAP_ID;
    wrap.className = "mr-2";
    wrap.innerHTML =
      '<button id="' + BTN_ID + '" type="button" class="minimal d-flex align-items-center h-100 btn btn-primary">' +
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="currentColor">' +
      '<path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5c-.93 0-1.82.18-2.65.5l.79.79A5.9 5.9 0 0 1 8 3.5c2.12 0 3.88 1.17 5.17 2.46A13.2 13.2 0 0 1 14.83 8c-.06.09-.12.18-.2.29-.33.48-.83 1.12-1.46 1.75-.17.17-.34.33-.52.49l.71.71z"/>' +
      '<path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822z"/>' +
      '<path d="M8.354 10.475l.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/>' +
      '<path d="M3.35 5.47c-.18.16-.35.32-.52.49A13.2 13.2 0 0 0 1.17 8l.2.29c.33.48.83 1.12 1.46 1.75C4.12 11.33 5.88 12.5 8 12.5c.72 0 1.39-.13 2.02-.36l.77.77A7 7 0 0 1 8 13.5C3 13.5 0 8 0 8s.94-1.72 2.64-3.24l.71.71z"/>' +
      '<path d="M13.646 14.354l-12-12 .708-.708 12 12-.708.708z"/>' +
      "</svg></button>";

    var tries = 0;
    var timer = setInterval(function () {
      var bar = document.querySelector(".navbar-buttons");
      if (bar) {
        clearInterval(timer);
        if (!document.getElementById(WRAP_ID)) bar.insertBefore(wrap, bar.firstChild);
        var btn = document.getElementById(BTN_ID);
        if (btn && !btn.__peekabooBound) {
          btn.__peekabooBound = true;
          btn.addEventListener("click", function () { setState(!state.on, true); });
        }
        updateButton();
        return;
      }
      if (++tries > 100) clearInterval(timer);
    }, 100);
  }

  function removeButton() {
    var wrap = document.getElementById(WRAP_ID);
    if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
  }

  // 勾上「隐藏导航栏按钮」时只留快捷键，页面上的按钮要跟着消失
  function syncButton() {
    if (cfg.hideNavButton) removeButton();
    else createButton();
  }

  function updateButton() {
    var btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.title = state.on
      ? tc("关闭遮挡（Shift+Alt+B）", "Turn the shield off (Shift+Alt+B)")
      : tc("开启遮挡（Shift+Alt+B）", "Turn the shield on (Shift+Alt+B)");
    btn.style.color = state.on ? "#5cff00" : "";
  }

  // ===== 快捷键 =====
  document.addEventListener("keydown", function (e) {
    if (!e.shiftKey || !e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.code !== "KeyB" && e.key !== "B" && e.key !== "b") return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    setState(!state.on, true);
  }, true);

  // ===== 启动 =====
  function boot() {
    injectDefs();
    // 先用本浏览器的缓存值上屏，再用 Stash 设置校正。
    // 缓存为空（换设备、清过站点数据）时按“开”处理：宁可多遮一瞬，也别先露一帧原图
    var cached = null;
    try { cached = localStorage.getItem(LS_KEY); } catch (e) { /* 忽略 */ }
    if (cached !== "0") setState(true, false);

    startObserver();
    startSettingsSync();

    loadConfig().then(function (ok) {
      if (ok) {
        cfgSig = signature();
        if (cfg.enabled !== state.on) setState(cfg.enabled, false);
        else updateButton();
      }
      syncButton();                                                     // 配置到手再决定挂不挂按钮，避开「先出现再撤掉」
    });

    console.log("[peekaboo] v" + PLUGIN_VERSION);
  }

  // 首屏绘制前就把 class 挂上（插件 CSS 按 class 门控）。缓存为关才不挂
  try {
    if (localStorage.getItem(LS_KEY) !== "0") document.documentElement.classList.add(ON);
  } catch (e) {
    document.documentElement.classList.add(ON);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
