/**
 * stashDiscover
 *
 * Adds a "Missing Scenes" tab to Stash performer pages. Discovers scenes
 * from configured stash-box instances that are NOT in the local library.
 *
 * stash-box GraphQL API:
 *   - queryScenes(input:{performers:{value:[id],modifier:INCLUDES},sort:DATE,direction:DESC})
 *   - scenes carry images[{url}] (covers + screenshots, flat array)
 *   - findScene(id) for full detail (director, production_date, urls.site, ...)
 *   - web URL = new URL(endpoint).origin + "/scenes/" + id
 *
 * Release windows:
 *   - recentDays: 0=unlimited, N=only scenes released within last N days
 *   - previewDays: -1=hide all future, 0=unlimited, N=only future within N days
 */

(function () {
  "use strict";

  if (window.__ssdLoaded) return;
  window.__ssdLoaded = true;

  var PLUGIN_ID = "stashDiscover";
  var PLUGIN_VERSION = "2.10.1";
  // DOM event fired after a discover-page scene is saved to the library;
  // discover.js listens and drops the card from its results
  var SCENE_SAVED_EVENT = "ssd:scene-saved";
  // 弹窗里翻到某条场景（不是点卡片打开的）时派发：发现页据此标已读、摘红框。
  // 与 SCENE_SAVED 分开 —— 只是看过，不该让本地查询缓存失效。
  var SCENE_VIEWED_EVENT = "ssd:scene-viewed";

  // Brand display names for known stash-box hosts (simplified badges)
  var BRAND_MAP = {
    "javstash.org": "JAVStash",
    "stashdb.org": "StashDB",
    "theporndb.net": "TPDB",
    "pmvstash.org": "PMVStash",
    "fansdb.cc": "FansDB",
  };

  // ═══ Theme tokens (suiteTheme) ═══════════════════════════════════════════
  // 颜色取自 Stash 当前展示的任何主题：无主题时从页面（背景/卡片/文本/静音文
  // 本/主按钮）按 WCAG 对比度推算，面板自然融入 Stash 深色、浅色或自定义
  // CSS；Flexoki 主题插件启用时直接用其精确值。语义色（红=危险、绿=成功、
  // 黄=提醒、蓝=链接/信息）保留 Flexoki 色相并明暗适配：形状 3:1、文本 4.5:1。
  //   T = suiteTheme({ id, scope, extra, prefix })  scope: 插件根选择器
  //   T.start()   写入 scope { --sx-*: ... }，主题变化时重写
  //   T.t         当前 token（#RRGGBB）
  //   T.mode      "flexoki" | "dark" | "light"
  //   T.on(fn)    主题变化回调
  //   prefix      令牌前缀，默认 "--sx-"；多个插件共存时各用各的命名空间
  function suiteTheme(o) {
    o = o || {};
    const FLEX = {
      bg: "#100F0F", bg2: "#1C1B1A", ui: "#282726", ui2: "#343331", ui3: "#403E3C",
      edge: "#48463F", line: "#0D0C0C", line2: "#0B0A0A", deep: "#000000",
      tx3: "#575653", tx2: "#878580", tx1b: "#B7B5AC", tx: "#CECDC3", hi: "#E6E4D9",
      acc: "#DA702C", "acc-tx": "#100F0F",
    };
    // 每个色相: [base 400, pressed 600, text 300]
    const HUES = {
      re: ["#D14D41", "#AF3029", "#E8705F"], or: ["#DA702C", "#BC5215", "#EC8B49"],
      ye: ["#D0A215", "#AD8301", "#DFB431"], gr: ["#879A39", "#66800B", "#A9BA5A"],
      bl: ["#4385BE", "#205EA6", "#66A0C8"],
      ma: ["#CE5D97", "#A02F6F", "#E47DA8"],
    };
    Object.keys(HUES).forEach((h) => { const v = HUES[h]; FLEX[h] = v[0]; FLEX[h + "-tx"] = v[2]; });
    FLEX["re-d"] = HUES.re[1];
    const STASH = { bg: "#202B33", surface: "#30404D", text: "#F5F8FA", muted: "#BFCCD6", primary: "#137CBD" };
    const SHADOW = (k) => {
      const a = (x) => "rgba(0,0,0," + +(x * k).toFixed(3) + ")";
      return { sh: "0 1px 0 " + a(0.7) + ", 0 12px 24px -10px " + a(0.65), float: "0 1px 0 " + a(0.7) + ", 0 20px 50px -12px " + a(0.75) };
    };

    function parse(s) {
      if (Array.isArray(s)) return s;
      s = String(s || "").trim().toLowerCase();
      if (s === "transparent") return [0, 0, 0, 0];
      let m = /^#([0-9a-f]{3,8})$/.exec(s);
      if (m) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
        if (h.length !== 6 && h.length !== 8) return null;
        const n = (i) => parseInt(h.slice(i, i + 2), 16);
        return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
      }
      m = /^rgba?\(([^)]*)\)$/.exec(s);
      if (m) {
        const p = m[1].split(/[\s,/]+/).filter(Boolean);
        if (p.length < 3) return null;
        const ch = (v) => (/%$/.test(v) ? parseFloat(v) * 2.55 : parseFloat(v));
        const al = p[3] === undefined ? 1 : /%$/.test(p[3]) ? parseFloat(p[3]) / 100 : parseFloat(p[3]);
        const out = [ch(p[0]), ch(p[1]), ch(p[2]), al];
        return out.some((x) => isNaN(x)) ? null : out;
      }
      m = /^color\(srgb\s+([^)]*)\)$/.exec(s);
      if (m) {
        const p = m[1].split(/[\s/]+/).filter(Boolean).map(parseFloat);
        return p.length >= 3 && !p.some(isNaN) ? [p[0] * 255, p[1] * 255, p[2] * 255, p[3] === undefined ? 1 : p[3]] : null;
      }
      return null;
    }
    const clamp = (x) => Math.max(0, Math.min(255, Math.round(x)));
    const hex = (c) => { c = parse(c); return c ? "#" + c.slice(0, 3).map((x) => clamp(x).toString(16).padStart(2, "0")).join("").toUpperCase() : null; };
    const over = (c, base) => { c = parse(c); base = parse(base); const a = c[3]; return [0, 1, 2].map((i) => c[i] * a + base[i] * (1 - a)).concat(1); };
    const mix = (a, b, w) => { a = parse(a); b = parse(b); return hex([0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * w)); };
    function lum(c) {
      c = parse(c);
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    }
    const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    function fit(c, against, ratio, dark) {
      const to = dark ? "#FFFFFF" : "#000000", worst = (x) => Math.min.apply(null, against.map((b) => contrast(x, b)));
      let out = hex(c);
      for (let i = 1; i <= 25 && worst(out) < ratio; i++) out = mix(c, to, i * 0.04);
      return out;
    }

    // 反色面板：弹窗壳是多文字底色，面板块要比它亮一档才立得住，但不能亮过
    // 卡片本身。bg2 落在壳与卡片之间时直接用；不够亮时取壳与卡片的中间面。
    function panelFor(t) {
      const c = t.bg2;
      if (lum(c) > lum(t.sheet) && contrast(c, t.sheet) >= 1.08) return c;
      // bg2 不比壳亮时，取壳与卡片之间的中间面，保证「壳 < 框 ≤ 卡」的层次
      const mid = mix(t.sheet, t.ui, 0.5);
      return lum(mid) > lum(t.sheet) ? mid : c;
    }

    function derive(s) {
      s = s || {};
      const pick = (v, d) => { const c = parse(v); return c && c[3] > 0 ? c : parse(d); };
      const bg = hex(over(pick(s.bg, STASH.bg), "#000000"));
      let tx = hex(over(pick(s.text, STASH.text), bg));
      const dark = lum(bg) < lum(tx) || (lum(bg) < 0.18 && contrast(bg, tx) < 3);
      if (contrast(tx, bg) < 4.5) tx = dark ? "#F5F8FA" : "#1C2127";
      let ui = hex(over(pick(s.surface, parse(s.bg) ? bg : STASH.surface), bg));
      // 表面色只做一次合法性校验：与页底太接近（<1.04）或过亮（>3）说明主题
      // 给错了/给的是透明叠加值，改按页底与正文色混出一档。浅色主题再兜一次。
      if (contrast(ui, bg) < 1.04 || contrast(ui, bg) > 3 || (dark ? lum(ui) < lum(bg) : false)) ui = mix(bg, tx, dark ? 0.07 : 0.035);
      if (!dark && contrast(ui, bg) < 1.04) ui = bg;
      const t = { bg, ui, tx };
      // 弹窗壳（原生多文字面板 .detail-header）先按采样值走；如果它比页底亮，
      // 说明这是主题的抬升玻璃/半透明层（各主题的玻璃、渐变采样、bg2 都是这类），
      // 弹窗壳不跟这层走，统一退回页底。
      // 默认主题的壳比页底暗（#192127 < #202B33），不会被这条改掉。
      const sh = parse(s.sheet);
      t.sheet = sh && sh[3] > 0 ? hex(over(sh, bg)) : bg;
      if (lum(t.sheet) > lum(bg) && contrast(t.sheet, bg) > 1.1) t.sheet = bg;
      t.bg2 = dark ? mix(bg, ui, 0.5) : mix(ui, tx, 0.04);
      t.ui2 = mix(ui, tx, dark ? 0.075 : 0.06);
      t.ui3 = mix(ui, tx, dark ? 0.145 : 0.13);
      // 工具栏：bg2 与页底拉不开时改用卡片面，避免“没铺底”的观感。
      const useBar = contrast(t.bg2, bg) >= 1.1;
      t.bar = useBar ? t.bg2 : t.ui;
      t.panel = panelFor(t);
      // 大信息面板：工具栏已经退到卡片面时，面板也跟卡片面，保证「壳 < 框 ≤ 卡」。
      t["panel-strong"] = useBar ? t.panel : t.ui;
      t.panel2 = useBar ? t.ui2 : mix(t.panel, t.ui, 0.5);
      const bd = parse(s.border);
      if (bd && bd[3] > 0) { const b = hex(over(bd, ui)), r = contrast(b, ui); if (r > 1.1 && r < 3) t.ui3 = b; }
      t.edge = dark ? mix(ui, tx, 0.19) : mix(ui, "#FFFFFF", 0.7);
      t.line = dark ? mix(bg, "#000000", 0.19) : mix(ui, tx, 0.2);
      t.line2 = dark ? mix(bg, "#000000", 0.31) : mix(ui, tx, 0.22);
      t.deep = dark ? "#000000" : mix(ui, tx, 0.25);
      t.hi = mix(tx, dark ? "#FFFFFF" : "#000000", 0.45);
      t.tx1b = mix(tx, ui, 0.14);
      const mu = parse(s.muted);
      let tx2 = mix(tx, ui, 0.43);
      if (mu && mu[3] > 0) { const m = hex(over(mu, ui)); if (contrast(m, ui) < contrast(tx, ui) * 0.92) tx2 = m; }
      t.tx2 = fit(tx2, [ui, bg], 4.5, dark);
      t.tx3 = mix(tx, ui, 0.66);
      t.on = dark ? mix(bg, "#000000", 0.4) : "#FFFFFF";
      Object.keys(HUES).forEach((h) => {
        const v = HUES[h];
        t[h] = fit(dark ? v[0] : v[1], [ui, bg], 3, dark);
        t[h + "-tx"] = fit(dark ? v[2] : v[1], [ui, bg], 4.5, dark);
      });
      // 红色 pressed 档是唯一被 CSS 直接消费的 hue 深色（未读/危险态 hover）。
      t["re-d"] = dark ? HUES.re[1] : mix(t.re, "#000000", 0.2);
      const pr = parse(s.primary);
      t.acc = pr && pr[3] > 0 ? fit(hex(over(pr, ui)), [ui], 3, dark) : t.or;
      // 采样主色过暗（黑色系主题）→ 退回橙色，避免「加入库」等主按钮变黑（用户 2026-10-25）
      if (lum(t.acc) < 0.09) t.acc = t.or;
      // acc 在 HUES 循环之外单独赋值，`-d`（hover 深色）必须同处补齐：
      // 缺它 → `.ssd-dp-btn.primary:hover` 的 background 计算为透明，
      // 按钮 hover 时"发白变灰"（用户 2026-10-27 实测「全部已读」）
      t["acc-d"] = mix(t.acc, "#000000", dark ? 0.2 : 0.14);
      // 半透明主色底上的文字（tonal 按钮：搜索资源 / 详情 / 取关）。纯主色在
      // 深色主题下对「13% 主色 + 深底」只有 3:1 上下，读起来发暗；dark 时混白
      // 提到 4.5:1，light 时主色本身已够，直接沿用（用户 2026-11-05）。
      t["acc-l"] = dark ? fit(mix(t.acc, "#FFFFFF", 0.25), [ui, bg], 4.5, true) : t.acc;
      // 主按钮文字色（用户 2026-11-05）：对齐原生 .btn-primary —— 默认白字，
      // 只有主色浅到白字读不清（< 3:1，例如浅黄/浅青主色）才换深墨色。
      // 不能再拿 t.on 当深色候选：它在 light 主题下就等于 #FFF，于是只有
      // 「白」与「白」两个分支，浅主色会掉成白底白字。
      const accWhite = contrast(t.acc, "#FFFFFF");
      const accInk = dark ? t.on : t.tx;
      t["acc-tx"] = accWhite >= 3 || accWhite >= contrast(t.acc, accInk) ? "#FFFFFF" : accInk;
      return t;
    }

    // 输出白名单：只发 CSS/JS 真正消费的令牌。derive() 内部仍保留完整色板，
    // 但不再把 70 多个没人读的 --sx-* 全塞进 :root。新增样式要用新令牌时，
    // 先在这里登记，并在 stashDiscover.css 文件头的兜底块补静态值。
    const EMIT = [
      "bg", "bg2", "sheet", "panel", "panel-strong", "panel2", "bar",
      "ui", "ui2", "ui3", "edge", "line", "line2", "deep",
      "tx", "tx1b", "tx2", "tx3", "hi",
      "acc", "acc-d", "acc-l", "acc-tx",
      "or", "or-tx", "ye", "ye-tx", "bl", "bl-tx", "ma",
      "re", "re-d", "re-tx", "gr", "gr-tx",
    ];

    function tokensCss(t, mode, scope, prefix) {
      const p = prefix || "--sx-";
      const k = mode === "light" ? 0.3 : 1, sh = SHADOW(k);
      const lines = EMIT.map((n) => p + n + ": " + t[n] + ";");
      lines.push(p + "k: " + k + ";", p + "sh: " + sh.sh + ";", p + "float: " + sh.float + ";",
                 p + "scheme: " + (mode === "light" ? "light" : "dark") + ";");
      return (scope || ":root") + " {\n  " + lines.join("\n  ") + "\n}";
    }

    const T = { t: Object.assign({}, FLEX), mode: "flexoki" };
    const subs = [];
    let el = null, timer = 0, started = false, css = "";
    T.on = (fn) => { subs.push(fn); return T; };

    function flexokiOn() {
      try { return !!getComputedStyle(document.documentElement).getPropertyValue("--fx-bg").trim(); } catch (_) { return false; }
    }
    function sample() {
      const out = {};
      const cs = (e) => getComputedStyle(e);
      const b = document.body, h = document.documentElement;
      const hb = parse(cs(h).backgroundColor), bb = b ? parse(cs(b).backgroundColor) : null;
      let page = hb && hb[3] > 0 ? over(hb, STASH.bg) : null;
      if (bb && bb[3] > 0) page = over(bb, page || STASH.bg);
      if (page) out.bg = page;
      if (b) out.text = cs(b).color;
      if (!b) return out;
      const box = document.createElement("div");
      box.setAttribute("aria-hidden", "true");
      box.style.cssText = "position:absolute;left:-9999px;top:0;width:10px;height:10px;visibility:hidden;pointer-events:none";
      box.innerHTML = '<div class="scene-card card"><div class="card"><span class="text-muted">x</span><button type="button" class="btn btn-primary">x</button></div></div>';
      b.appendChild(box);
      // 原生多文字面板的采样探针：只取背景色，不参与布局。
      const sheetProbe = document.createElement("div");
      sheetProbe.className = "detail-header full-width";
      sheetProbe.setAttribute("aria-hidden", "true");
      sheetProbe.style.cssText = "position:absolute;left:-9999px;top:0;width:400px;height:80px;visibility:hidden;pointer-events:none";
      box.appendChild(sheetProbe);
      // 令牌与按钮的两条边色都要在探针拆掉前读到：主题把 --accent 这类自定义属性
      // 挂在 body 上（Refract），探针在 body 里能继承到，直接读 html 会读空。
      const probe = {};
      try {
        out.sheet = cs(sheetProbe).backgroundColor;
        const shell = box.firstChild, card = shell.firstChild, c = cs(card), sh = cs(shell);
        // 表面色优先取 .scene-card.card：主题常把卡片改成「半透明白铺在页面上」，
        // 而裸 .card 还是 Stash 的实色 #30404D。取错会让派生的 ui/bg2 比页面实际
        // 亮两三档。没有主题时 .scene-card 透明，退回 .card。
        const shBg = parse(sh.backgroundColor);
        if (shBg && shBg[3] > 0) {
          out.surface = sh.backgroundColor;
        } else {
          out.surface = c.backgroundColor;
        }
        if (parseFloat(c.borderTopWidth) > 0) out.border = c.borderTopColor;
        else if (parseFloat(sh.borderTopWidth) > 0) out.border = sh.borderTopColor;
        out.muted = cs(card.firstChild).color;
        const btnCS = cs(card.lastChild);
        out.primary = btnCS.backgroundColor;
        if (c.color) out.text = c.color;
        const tcs = cs(box), tok = (n) => (tcs.getPropertyValue(n) || "").trim();
        probe.accent = tok("--accent");
        probe.accentRgb = tok("--accent-rgb");
        probe.accentBright = tok("--accent-bright");
        probe.accentInk = tok("--accent-ink");
        probe.btnBorder = btnCS.borderTopColor;
        probe.btnText = btnCS.color;
      } finally { box.remove(); }
      // 主色 = 主题真正画出来的强调色，三条来源按优先级：
      //   1) 主按钮是「亮底深字」的反相按钮 —— 底色本身就是强调色；这类主题的
      //      --accent 常是未使用的占位色，不能直接取。
      //   2) 主按钮是淡色块（rgba(accent,.12)）：底色叠到页底上只剩中性灰，
      //      改从令牌 / 描边 / 字色里挑第一个真带彩且读得清的。
      //   3) 其余实心按钮：有 --accent 就用它，否则退回按钮底色。
      try {
        // surface 可能是半透明的（如 rgba(255,255,255,.04)），直接拿来算亮度
        // 会得到 1.0，反相按钮判定就失效了。有效表面要 over 到页面底上。
        const bgRef = out.bg || STASH.bg;
        const shellBg = out.surface ? hex(over(out.surface, bgRef)) : bgRef;
        const btnC = out.primary ? hex(over(out.primary, shellBg)) : null;
        const satOf = (v) => { const c = parse(v); if (!c) return 0; const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]); return mx ? (mx - mn) / mx : 0; };
        // 彩度（0 是纯灰）：与 satOf 不是一回事——淡粉饱和度不低但彩度也低
        const chromaOf = (v) => { const c = parse(v); if (!c) return 0; const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]); return (mx - mn) / 255; };
        // 反相按钮只出现在暗色页面上（白纸片 + 镂空字）；浅色页面上的亮按钮不适用
        const reverse = !!(btnC && lum(bgRef) < 0.4 && lum(btnC) >= 0.62 && satOf(btnC) < 0.3);
        const accentRgbC = /^\d{1,3}[\s,]+\d{1,3}[\s,]+\d{1,3}$/.test(probe.accentRgb) ? "rgb(" + probe.accentRgb + ")" : null;
        const accentC = parse(probe.accent) ? probe.accent : accentRgbC;
        const pRaw = parse(out.primary);
        const tinted = !!(pRaw && pRaw[3] > 0 && pRaw[3] < 0.6);
        if (reverse) out.primary = btnC;
        else if (tinted) {
          const cands = [probe.accent, accentRgbC, probe.accentBright, probe.accentInk, probe.btnBorder, probe.btnText];
          let picked = null;
          for (let i = 0; i < cands.length && !picked; i++) {
            const c = cands[i], p = parse(c);
            if (!p || !(p[3] > 0.5)) continue;
            const shown = hex(over(c, bgRef));
            if (chromaOf(shown) >= 0.15 && contrast(shown, bgRef) >= 1.8) picked = shown;
          }
          out.primary = picked || btnC;
        } else if (accentC) out.primary = accentC;
        else if (btnC) out.primary = btnC;
      } catch (_) {}
      return out;
    }
    function compute() {
      if (flexokiOn()) {
        // Flexoki 的色板是设计稿给的精确值，不采样，直接走预设；只补通用派生里
        // 需要的关系档（弹窗壳、工具栏、面板、主色 hover / tonal 文字）。
        const t = Object.assign({}, FLEX);
        t.sheet = t.bg;
        try {
          const a = parse(getComputedStyle(document.documentElement).getPropertyValue("--fx-acc").trim());
          if (a) t.acc = hex(a);
        } catch (_) {}
        // FLEX 色板里没有主色的 hover 档。不补的话 --sx-acc-d 为空：
        // .ssd-dp-btn.primary:hover 退回本色（hover 完全不变色），
        // .ssd-imp-foot .ssd-btn-primary:hover 退回 --ssd-primary-hover 的绿
        // #099268（用户 2026-11-30「悬停颜色没跟主题」就是这个）。
        t["acc-d"] = mix(t.acc, "#000000", 0.2);
        // 同理色板里也没有 --sx-acc-l（tonal 按钮的文字色）。缺这一档时
        // `.ssd-dp-btn.tonal` 会退到 CSS 兜底的橙 #EC8B49 —— 蓝底配黄字，
        // 「关注」组头那颗「详情」就是这么花的（用户 2026-11-30）。
        // 口径照 derive()：暗色下把主色混白到对 ui/bg 达到 4.5:1。
        t["acc-l"] = fit(mix(t.acc, "#FFFFFF", 0.25), [t.ui, t.bg], 4.5, true);
        const useBar = contrast(t.bg2, t.bg) >= 1.1;
        t.bar = useBar ? t.bg2 : t.ui;
        t.panel = t.ui;
        t["panel-strong"] = t.ui;
        t.panel2 = t.ui2;
        return { t, mode: "flexoki" };
      }
      const t = derive(sample());
      return { t, mode: lum(t.bg) < lum(t.tx) ? "dark" : "light" };
    }
    function apply() {
      timer = 0;
      let r;
      try { r = compute(); } catch (e) { return; }
      const next = tokensCss(r.t, r.mode, o.scope, o.prefix) + (o.extra ? "\n" + o.extra({ t: r.t, mode: r.mode, mix, fit, contrast }) : "");
      T.t = r.t; T.mode = r.mode;
      if (next === css && el && el.isConnected) return;
      css = next;
      if (!el || !el.isConnected) {
        el = document.getElementById((o.id || "suite") + "-sx") || document.createElement("style");
        el.id = (o.id || "suite") + "-sx";
        document.head.appendChild(el);
      }
      el.textContent = css;
      subs.forEach((fn) => { try { fn(T); } catch (_) {} });
    }
    const soon = () => { if (!timer) timer = setTimeout(apply, 120); };
    T.refresh = apply;
    T.start = () => {
      if (started) return T;
      started = true;
      apply();
      try {
        const watchLink = (n) => { if (n && n.tagName === "LINK") n.addEventListener("load", soon, { once: true }); };
        const mo = new MutationObserver((list) => {
          for (const m of list) {
            if (m.target === el || (el && el.contains(m.target))) continue;
            if (m.addedNodes) m.addedNodes.forEach(watchLink);
            soon();
          }
        });
        mo.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "media", "href", "rel"] });
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-bs-theme", "data-fx-accent"] });
        if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-bs-theme"] });
        document.querySelectorAll('link[rel~="stylesheet"]').forEach((n) => { if (!n.sheet) watchLink(n); });
        const mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
        if (mq && mq.addEventListener) mq.addEventListener("change", soon);
      } catch (_) {}
      return T;
    };
    return T;
  }

  // 作用域是 :root，不是「发现页 + 弹窗」：
  //   1) 弹窗（.ssd-modal）、入库面板（.ssd-imp）挂在 body 上，只能从 :root 继承，
  //      逐节点内联就会漏（漏一个就掉回 CSS 兜底色）；
  //   2) 演员 / 工作室详情页的「发现」tab 在「发现页」开关关掉时也要开弹窗，
  //      那时没有别的注入点。
  // 只有这一处生产 token，全站消费。
  var THEME = suiteTheme({ id: "ssd-dp", scope: ":root" });
  // 本脚本可能早于 <body>（以及主题样式表）就执行：那时采不到颜色，派生会退回
  // Stash 默认色板。等 DOM 就绪再启一次同样的 start()（内部有 started 幂等）。
  if (document.body) THEME.start();
  else document.addEventListener("DOMContentLoaded", function () { THEME.start(); });

  // ─── i18n ────────────────────────────────────────────────────────────────

  var _intlLocale = "";

  (function initIntlBridge() {
    try {
      var api = window.PluginApi;
      if (!api || !api.React || !api.patch || !api.libraries || !api.libraries.Intl) return;
      var React = api.React;
      function IntlBridge() {
        var intl = api.libraries.Intl.useIntl();
        React.useEffect(function () {
          var v = intl.locale || "";
          if (v !== _intlLocale) {
            _intlLocale = v;
            // Static/early-rendered UI (e.g. the discover nav item renders
            // before this effect fills the locale) re-renders on this event.
            // setTimeout(0): sibling effects attach their listeners in tree
            // order AFTER this one runs — dispatching synchronously here
            // would fire before any listener exists.
            try { setTimeout(function () { window.dispatchEvent(new CustomEvent("ssd:locale-changed")); }, 0); } catch (_) {}
          }
        });
        return null;
      }
      api.patch.before("App", function (props) {
        return [{ children: React.createElement(React.Fragment, null,
          React.createElement(IntlBridge), props.children) }];
      });
    } catch (e) {
      console.warn("[SSD] i18n bridge unavailable:", e);
    }
  })();

  function isZh() {
    return !!(_intlLocale && /^zh/i.test(_intlLocale));
  }

  function tc(zh, en) {
    return isZh() ? zh : en;
  }

  // ─── Box request failures (kind → status label) ──────────────────────────

  // A hung box request must never leave the tab spinning (the "looks frozen"
  // forum report) — every call is aborted after this timeout.
  var BOX_TIMEOUT_MS = 15000;

  // ─── 限流与偶发断连：退避重试 + 按源节流 ──────────────────────────────────
  // 源被限流时回 429 + Retry-After。以前这档被归进 blocked（「请求被拒绝」），
  // 既不重试也不说明原因，整批数据就这么丢了。
  // 连接被断 / 回了非 JSON / 超时同样各重试一次：这类是源侧偶发，等一秒再发
  // 多半就好，不然一次断连就让整块进错误态、只能手点重试。
  var BOX_MAX_RETRIES = 2;          // 429 最多重试 2 次 = 单次调用最多 3 个请求
  var BOX_BACKOFF_BASE = 2000;      // 源没给 Retry-After 时：2s、4s
  var RETRY_AFTER_CAP = 15000;      // 源要求的等待再长也不等，直接报错让用户手动重试
  var BOX_RETRY_BUDGET = 45000;     // 单次调用总预算（含等待与重试里的每次尝试），到点即放弃
  var BOX_PENALTY_MS = 5 * 60 * 1000;  // 被限流后该源降速持续多久
  var BOX_PENALTY_DELAY = 1000;     // 降速期间的请求间隔

  // Retry-After 有两种格式：秒数，或 HTTP-date。解析不出返回 null。
  function parseRetryAfter(v) {
    if (!v) return null;
    var s = String(v).trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10) * 1000;
    var t = Date.parse(s);
    if (isNaN(t)) return null;
    return Math.max(0, t - Date.now());
  }

  function sleepMs(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function boxHostOf(endpoint) {
    try { return new URL(endpoint).host; } catch (e) { return String(endpoint || ""); }
  }

  // 按源排队：同一 source 的请求串行，且被限流过的那段时间里彼此间隔 1s。
  // 默认零延迟 —— 没被打过就完全不付代价，首屏耗时不受影响。
  // 注意与 _boxRateLimiter(3, 300) 的分工：那个是常驻的「3 并发 + 300ms」全局频率，
  // 这里只在被 429 打过之后额外加间隔，两者叠加取更慢的那个，不重复做事。
  var _boxGate = {};
  // 按源的固定最小间隔（毫秒）。默认 0 = 不限速；只有 TPDB 这种被实测出
  // 「桶约 10 条 / 10 秒」的源才需要单独压速（2026-12-09）。
  var _boxGateGap = {};

  function boxGateSetGap(endpoint, ms) {
    _boxGateGap[endpoint] = Math.max(0, ms | 0);
  }

  function boxGateTake(endpoint) {
    var g = _boxGate[endpoint] || (_boxGate[endpoint] = { lastAt: 0, penalizeUntil: 0 });
    var now = Date.now();
    // 间隔挂在「上一次发起时间」上：平时 gap=0 → 永远不用等；惩罚期才排队
    var base = _boxGateGap[endpoint] || 0;
    var gap = now < g.penalizeUntil ? Math.max(BOX_PENALTY_DELAY, base) : base;
    var wait = Math.max(0, g.lastAt + gap - now);
    g.lastAt = now + wait;
    return wait;
  }

  function boxPenalize(endpoint) {
    var g = _boxGate[endpoint] || (_boxGate[endpoint] = { lastAt: 0, penalizeUntil: 0 });
    g.penalizeUntil = Date.now() + BOX_PENALTY_MS;
  }

  // 重试判定：返回要等的毫秒数，null = 现在放弃。
  // 429 按源的 Retry-After 退避；连接被断 / 回了 HTML / 超时是源侧偶发，
  // 等一秒再试一次就能好（实测一次断连就让整块进错误态，只能手点重试）。
  var BOX_SOFT_RETRY_MS = 1500;
  // 重试前至少要给下一次尝试留下的时间：低于这个数就没必要再试
  var BOX_MIN_RETRY_ATTEMPT_MS = 5000;
  // tmo = 本次尝试的等待上限。重试要放得下「退避 + 完整一次尝试」才有意义：
  // 35s 档超时后剩余预算约 8.5s，重试只会在 1.5s 后退避、再被掐断，把失败
  // 推迟 10 秒（实测 46.2s → 35.0s）。放不下就直接判失败，让用户看到错误态。
  function retryWaitFor(err, ctx, tmo) {
    var kind = err && err.ssdKind;
    if (!kind) return null;
    var now = Date.now();

    if (kind === "ratelimit") {
      if (ctx.attempt >= BOX_MAX_RETRIES) return null;
      if (now >= ctx.deadline) return null;
      var ra = err.retryAfterMs;
      // 源要求的等待超过上限：报错让用户自己决定，别把请求挂在这里
      if (ra != null && ra > RETRY_AFTER_CAP) return null;
      var want = (ra != null ? ra : BOX_BACKOFF_BASE * Math.pow(2, ctx.attempt));
      var wait = Math.min(want, RETRY_AFTER_CAP);
      if (now + wait >= ctx.deadline) return null;
      return wait;
    }

    if (kind === "network" || kind === "parse" || kind === "timeout") {
      if (ctx.attempt >= 1) return null;
      var need = tmo || BOX_TIMEOUT_MS;
      // 等多久由调用方定：TPDB 被掐断要 ~9.7s 才恢复，1.5s 重试没有意义
      var soft = (ctx && ctx.softWait) || BOX_SOFT_RETRY_MS;
      if (ctx && ctx.softWait) {
        // 带 softWait 的调用方（TPDB）单次尝试上限很高（演员批次 35s），等 10s 之后
        // 剩下的时间必然塞不下「完整一次 35s」，用它判就永远不重试。改成「等完还剩
        // 5s 以上就值得试」——真实一页约 1s，剩 35s 足够。
        if (now + soft + BOX_MIN_RETRY_ATTEMPT_MS >= ctx.deadline) return null;
        return soft;
      }
      if (now + soft + need >= ctx.deadline) return null;
      return soft;
    }
    return null;
  }

  var BOX_ERR_TEXT = {
    timeout: ["请求超时", "Timed out"],
    network: ["无法连接", "Unreachable"],
    auth: ["鉴权失败", "Auth failed"],
    ratelimit: ["源正在限流", "Rate limited"],
    blocked: ["请求被拒绝", "Rejected"],
    graphql: ["接口报错", "API error"],
    parse: ["响应异常", "Bad response"],
    unknown: ["未知错误", "Unknown error"],
  };

  function boxErrText(kind, zh) {
    var pair = BOX_ERR_TEXT[kind] || BOX_ERR_TEXT.unknown;
    return zh ? pair[0] : pair[1];
  }

  // Error carrying a kind so the caller can classify failures (box vs config)
  function ssdError(kind, message) {
    var e = new Error(message || "");
    e.ssdKind = kind;
    return e;
  }

  // ─── 失败原因槽位（2026-12-09，见 docs/dev/stashdiscover/error-reason-passthrough-checklist）──
  // 取数层本来就有 kind/status（ssdError），但中途好几段把失败折成 null，页面上只剩
  // 「Unknown error (partial fetch failure)」。这里在最低层留一份「该源最近一次失败」，
  // 上层再把 null 翻译回原因。只存元信息，不进缓存、不参与「失败不缓存不完整数据」的口径。
  var _boxFail = Object.create(null);   // host -> {kind,status,message,at}
  var BOX_FAIL_TTL_MS = 5 * 60 * 1000;  // 超时的旧原因不许解释新一次失败
  function boxFailKey(host) { return String(host || "").toLowerCase(); }
  function boxFailNote(host, e) {
    var k = boxFailKey(host);
    if (!k) return;
    _boxFail[k] = {
      kind: (e && e.ssdKind) || "blocked",
      status: (e && e.status) || 0,
      message: String((e && e.message) || "").slice(0, 200),
      at: Date.now(),
    };
  }
  // 只在「这次请求开始之后」记下的原因才算数：上一次失败的残留不许背锅
  function boxFailOf(host, since) {
    var hit = _boxFail[boxFailKey(host)];
    if (!hit) return null;
    if (since && hit.at < since) return null;
    if (Date.now() - hit.at > BOX_FAIL_TTL_MS) return null;
    return hit;
  }

  // ─── Base URL (sub-path deployments) ─────────────────────────────────────
  // Stash served behind a reverse proxy with X-Forwarded-Prefix runs under a
  // sub-path (e.g. https://host/stash/) and rewrites <base href> to that
  // prefix. Root-absolute internal URLs ("/graphql", "/settings", "/plugins/…")
  // ignore <base href> and would hit the domain root, so every internal URL
  // goes through this helper. Absolute and data/blob URLs pass through.
  function appUrl(path) {
    var p = String(path == null ? "" : path);
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(p) ||
      p.indexOf("data:") === 0 || p.indexOf("blob:") === 0) return p;
    try {
      var base = document.baseURI || (location.origin + "/");
      if (base.charAt(base.length - 1) !== "/") base += "/";
      return new URL(p.replace(/^\/+/, ""), base).toString();
    } catch (_) {
      return p;
    }
  }

  // ─── GraphQL helpers ─────────────────────────────────────────────────────

  function callGQL(query, variables) {
    var payload = { query: query };
    if (variables) payload.variables = variables;
    return fetch(appUrl("/graphql"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.errors) throw new Error(JSON.stringify(data.errors));
        return data.data;
      });
  }

  // ─── 端点改写自愈 ────────────────────────────────────────────────────────
  // 端点写法不标准时（http:// 被跳 https、带 www. 被跳裸域、只填了 host），
  // 服务端回 3xx。插件用 redirect:"error" 让 3xx 直接变成 TypeError，而重定向
  // 响应本身通常不带 Access-Control-Allow-Origin，改成 follow 在跨域下也是失败
  //（2026-11 论坛：FansDB "just this plugin fails to connect"；Stash 自己的
  // 抓取走服务端客户端会跟随后跳转，所以用户那边 scrape 一切正常）。
  // 只在网络层失败时按等价写法重试，不改用户的配置；自建 / 内网源不碰。
  var BOX_EP_ALT_KEY = "ssd.box.epAlt";
  var BOX_EP_ALT_TIMEOUT = 8000;          // 候选端点的单次上限，别把首屏拖久
  var BOX_EP_ALT_BAD_MS = 10 * 60 * 1000; // 探不通就 10 分钟内不再试
  var _boxEpAltMem = null;
  var _boxEpAltBad = {};

  function boxEpAltMap() {
    if (_boxEpAltMem) return _boxEpAltMem;
    try { _boxEpAltMem = JSON.parse(localStorage.getItem(BOX_EP_ALT_KEY) || "{}") || {}; }
    catch (e) { _boxEpAltMem = {}; }
    return _boxEpAltMem;
  }

  function boxEpAltRemember(from, to) {
    var m = boxEpAltMap();
    if (to) m[from] = to; else delete m[from];
    try { localStorage.setItem(BOX_EP_ALT_KEY, JSON.stringify(m)); } catch (e) { /* 配额满只影响下次探测 */ }
  }

  // 局域网 / 本机源：改写成公网域名或 https 只会更连不上，一律不动
  function boxEpIsLocal(hostname) {
    var h = String(hostname || "").toLowerCase();
    return h === "localhost" || h === "[::1]" || h === "::1" ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /\.local$/.test(h) ||
      /^[^.]+$/.test(h);   // 单段主机名（docker 服务名等）
  }

  // 源站自己就是这么跳的等价写法，顺序即尝试顺序
  function boxEpRewrite(endpoint) {
    var u;
    try { u = new URL(endpoint); } catch (e) { return []; }   // 没写 scheme，无从改写
    if (boxEpIsLocal(u.hostname)) return [];
    var path = u.pathname || "/";
    if (path === "/") path = "/graphql";        // 只填了 host
    var host = u.host;                          // 含端口
    var bare = host.replace(/^www\./i, "");
    var isHttp = u.protocol === "http:";
    var out = [];
    function push(scheme, h) {
      var s = scheme + "://" + h + path + (u.search || "");
      if (s !== endpoint && out.indexOf(s) === -1) out.push(s);
    }
    if (path !== (u.pathname || "/")) push(isHttp ? "https" : u.protocol.replace(":", ""), host);
    if (isHttp) push("https", host);
    if (bare !== host) push("https", bare);
    return out;
  }

  function boxEpCandidates(endpoint) {
    var known = boxEpAltMap()[endpoint];
    if (known) {
      // 记过的改写排第一；端点本身被改过写法时，其余候选仍留作兜底
      return [known].concat(boxEpRewrite(endpoint).filter(function (u) { return u !== known; }));
    }
    var bad = _boxEpAltBad[endpoint];
    if (bad && Date.now() - bad < BOX_EP_ALT_BAD_MS) return [];
    return boxEpRewrite(endpoint);
  }

  function callBoxGQL(endpoint, apiKey, query, variables, timeoutMs, _ctx) {
    var ctx = _ctx || { attempt: 0, deadline: Date.now() + BOX_RETRY_BUDGET };
    var payload = { query: query };
    if (variables) payload.variables = variables;
    var headers = { "Content-Type": "application/json" };
    if (apiKey) headers["ApiKey"] = apiKey;

    // 单次尝试：排队 → 请求 → 错误分类
    // at = 本次实际请求的地址（端点改写后与 endpoint 不同）；排队键仍用原
    // endpoint，同一源的不同写法共用一条队列和惩罚期。
    function once(at, tmo) {
      var wait = boxGateTake(endpoint);
      var start = wait > 0 ? sleepMs(wait) : Promise.resolve();
      return start.then(function () {
        // 本次尝试的等待上限不超过本次调用的剩余预算。否则「超时 → 退避 → 重试」
        // 会把总时长翻倍：45s 的预算实际能拖到 90s 以上，用户只看到一直转圈。
        var left = ctx.deadline - Date.now();
        var eff = Math.min(tmo || BOX_TIMEOUT_MS, left > 0 ? left : (tmo || BOX_TIMEOUT_MS));
        var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
        var timedOut = false;
        var timer = setTimeout(function () {
          timedOut = true;
          if (controller) controller.abort();
        }, eff);
        function done() { clearTimeout(timer); }

        function fetchError(e) {
          if (timedOut || (e && e.name === "AbortError")) return ssdError("timeout", "timeout");
          return ssdError("network", (e && e.message) || "network error");
        }

        return fetch(at, {
          method: "POST",
          headers: headers,
          body: JSON.stringify(payload),
          redirect: "error",
          signal: controller ? controller.signal : undefined,
        }).catch(function (e) {
          throw fetchError(e);
        }).then(function (r) {
          if (!r.ok) {
            if (r.status === 429) {
              // 429 的 body 通常是 Cloudflare 的 HTML，走不到 json() 解析
              boxPenalize(endpoint);
              var e429 = ssdError("ratelimit", "HTTP 429");
              e429.retryAfterMs = parseRetryAfter(
                (r.headers && r.headers.get) ? r.headers.get("Retry-After") : null);
              throw e429;
            }
            var kind = (r.status === 401 || r.status === 403) ? "auth" : "blocked";
            throw ssdError(kind, "HTTP " + r.status);
          }
          return r.json().catch(function (e) {
            if (timedOut || (e && e.name === "AbortError")) throw ssdError("timeout", "timeout");
            throw ssdError("parse", "non-JSON response");
          });
        }).then(function (data) {
          done();
          if (data && data.errors) throw ssdError("graphql", JSON.stringify(data.errors));
          return data.data;
        }).catch(function (e) {
          done();
          if (e && e.ssdKind) throw e;
          throw ssdError("unknown", (e && e.message) || String(e));
        });
      });
    }

    // 只有 ratelimit 会回到 loop 重试（见 retryWaitFor）
    function loop(at, tmo) {
      return once(at, tmo).catch(function (e) {
        var wait = retryWaitFor(e, ctx, tmo);
        if (wait == null) {
          // 重试过才把次数写进明细，便于日志和用户判断是不是没缓过来
          if (e && e.ssdKind === "ratelimit" && ctx.attempt > 0) {
            e.message = (e.message || "HTTP 429") + ", retried " + ctx.attempt + "x";
          }
          throw e;
        }
        ctx.attempt++;
        console.warn("[ssd] " + (e && e.ssdKind) + " " + boxHostOf(at) + " retry " +
          ctx.attempt + " in " + wait + "ms");
        return sleepMs(wait).then(function () { return loop(at, tmo); });
      });
    }

    // 只在网络层失败（含 3xx 被 redirect:"error" 打断）时试等价写法。
    // 传了 _ctx 说明是内部重试链，交给最外层处理，避免每层都探一遍。
    function heal(err) {
      if (_ctx || !err || err.ssdKind !== "network") throw err;
      var cands = boxEpCandidates(endpoint);
      if (!cands.length) { _boxEpAltBad[endpoint] = Date.now(); throw err; }
      var i = 0;
      function next(last) {
        if (i >= cands.length) {
          _boxEpAltBad[endpoint] = Date.now();
          // 记过的改写也失效了（源换域名等），别让下次还先撞它
          boxEpAltRemember(endpoint, "");
          throw last;
        }
        var url = cands[i++];
        return loop(url, Math.min(timeoutMs || BOX_TIMEOUT_MS, BOX_EP_ALT_TIMEOUT))
          .then(function (d) {
            boxEpAltRemember(endpoint, url);
            delete _boxEpAltBad[endpoint];
            console.info("[ssd] endpoint rewritten: " + endpoint + " -> " + url);
            return d;
          }, function (e2) {
            // 候选连上了（哪怕鉴权 / 接口报错）说明改写是对的：记住它，把这个
            // 真正的错误交给用户，别再往下试
            if (e2 && e2.ssdKind !== "network" && e2.ssdKind !== "timeout") {
              boxEpAltRemember(endpoint, url);
              delete _boxEpAltBad[endpoint];
              throw e2;
            }
            return next(e2);
          });
      }
      return next(err);
    }

    // 失败原因留痕：最外层统一记一次（含重试/端点改写之后的最终结果），
    // 上层把 null 翻回原因时读它，页面上就不再是「Unknown error」
    return loop(endpoint, timeoutMs).catch(heal).catch(function (e) {
      boxFailNote(boxHostOf(endpoint), e);
      throw e;
    });
  }

  // ─── ThePornDB REST adapter ──────────────────────────────────────────────
  // TPDB 的 stash-box 列表接口（queryScenes / queryStudios）服务端故障：
  // HTTP 200 但 scenes 恒为 null（论坛反馈的 "TPDB API error"）。单条查询
  // findScene / findPerformer / findStudio 正常。场景列表因此改走它公开的
  // REST API；返回里的 site.uuid 与 stash-box 的 studio id 一致。
  var TPDB_RE = /theporndb\.net/i;
  // 批量取片整体翻页上限：6 页 × 每页条数 = 单批上限。
  // 批量后请求数与演员数无关（一次查询覆盖全部），所以上限不是按人算的；
  // 30 天窗口实测（当时按 100 位一批测）80 条 / 4 页到底，留 2 页给高产批（2026-12-09）。
  var TPDB_MAX_PAGES_BATCH = 6;
  // 批量翻页的时间预算：4 页实测 4.3s，10s 够 6 页落在常态耗时内。
  // 超预算即停，按截断处理（有提示）。等源站恢复的重试等待不计入这个预算
  // （见 tpdbSinceScenes 的 waited），否则一次断连就会被误报成截断。
  var TPDB_BATCH_BUDGET_MS = 10000;
  // 单批演员数：TPDB 用数字 id（performers[_id]），一个约 20 字节 URL，
  // 400 个 ≈ 8KB；实测 400/700/900 都能 200，卡的是 URL 长度（约 24KB → 431），
  // 演员放在列表最末尾仍命中，说明源站不截断 OR 列表（2026-12-09 实测）。
  // 4000 演员的库：100/批要 40 批 × ≤6 页 ≈ 240 次请求，400/批只要 60 次。
  var TPDB_PERF_BATCH = 400;
  // 431 折半到底线：再小就不值得拆了，直接按这批失败处理
  var TPDB_BATCH_SPLIT_MIN = 25;
  // TPDB 单独降速：实测源站桶约「10 条 / 10 秒」，4 条并发 + 3.3 条/秒必被掐断
  // （断连后 ~9.7s 才恢复，浏览器侧报 Failed to fetch）。900ms 一条 ≈ 1.1 条/秒。
  var TPDB_GATE_DELAY = 900;
  // 被掐断后的重试等待：实测恢复要 ~9.7s，通用的 1.5s 软重试等于原地再撞一次墙
  // （2026-12-09）。只改这个源，其它源仍吃 BOX_SOFT_RETRY_MS。
  var TPDB_NET_RETRY_MS = 10000;

  // ── per_page 上限自学习（2026-12-09）────────────────────────────────────
  // 源站 2026-12-08 起把 /scenes、/movies 的 per_page 压到 25，超了回 422
  // （"The per page field must not be greater than 25"）。上限随时可能再变，
  // 所以不写死：用 100 探一次，从 422 正文里学。学到值带 6h TTL —— 手动刷新
  // 立刻清掉重探，后台轮询等 TTL 过期后自然重探，源站放宽回 100 才回得去。
  var TPDB_PER_PAGE_CEIL = 100;          // 探测值，也是历史正常值
  var TPDB_PER_PAGE_DEFAULT = 25;        // 探不出来时的保守值
  var TPDB_PER_PAGE_TTL_MS = 6 * 3600 * 1000;
  var TPDB_PER_PAGE_KEY = "SSD:dp:tpdbPerPage";
  var _tpdbPerPage = null;               // 内存值：一次刷新内所有批次共用

  function tpdbPerPage() {
    if (_tpdbPerPage) return _tpdbPerPage;
    try {
      var raw = JSON.parse(localStorage.getItem(TPDB_PER_PAGE_KEY) || "null");
      if (raw && raw.v > 0 && raw.v <= TPDB_PER_PAGE_CEIL &&
          Date.now() - (raw.at || 0) < TPDB_PER_PAGE_TTL_MS) {
        _tpdbPerPage = raw.v;
        return _tpdbPerPage;
      }
    } catch (_) {}
    return null;                          // null = 还没探过，下一批用 100 试
  }

  function tpdbPerPageLearn(n) {
    var v = Math.min(TPDB_PER_PAGE_CEIL, Math.max(1, parseInt(n, 10) || 0));
    if (!v) return;
    _tpdbPerPage = v;
    try { localStorage.setItem(TPDB_PER_PAGE_KEY, JSON.stringify({ v: v, at: Date.now() })); } catch (_) {}
  }

  // 学到的值只按 TTL 过期（`tpdbPerPage()` 里 6h），没有「立即重探」的入口：
  //   · 源放宽：TTL 到期后自然用回 100
  //   · 源收紧：第一条 100 会 422，`tpdbGetPageRetry` 学到新值并当场重发
  // 别给刷新按钮加「重探」：每次刷新都会白打一发 100→422（实测一次刷新多付
  // 4 个工作室的往返 ≈3.6s），等 TTL 自然过期即可。

  // 从 422 正文取上限：{"message":"The per page field must not be greater than 25"}
  function tpdbPerPageFromError(e) {
    var m = /not be greater than (\d+)/i.exec(String((e && e.body) || ""));
    var n = m ? parseInt(m[1], 10) : 0;
    if (n > 0 && n <= TPDB_PER_PAGE_CEIL) return n;
    return TPDB_PER_PAGE_DEFAULT;
  }

  // 场景端点统一的 per_page：学过就夹到学到的值；还没学过按 100 试（让 422 教我们）。
  // 批次路径（tpdbSinceScenes）另有自己的探测/学习，这里只兜住单 id、全站这些直取路径。
  function tpdbScenePerPage(want) {
    var v = Math.max(1, Math.min(TPDB_PER_PAGE_CEIL, want || TPDB_PER_PAGE_CEIL));
    var cap = tpdbPerPage();
    return cap ? Math.min(v, cap) : v;
  }

  // 单页直取（单 id / 全站）：422 学到更小页长后，把 URL 里的 per_page 换掉重发一次。
  // 批次路径自己维护 pageSize 并复用，不走这里，避免每页都白打一次 100。
  function tpdbGetPageRetry(box, path, timeoutMs) {
    return tpdbGet(box, path, timeoutMs).catch(function (e) {
      if (!e || e.status !== 422) throw e;
      var m = /(per_page=)(\d+)/.exec(path);
      var learned = tpdbPerPageFromError(e);
      if (!m || !learned || parseInt(m[2], 10) <= learned) throw e;
      tpdbPerPageLearn(learned);
      return tpdbGet(box, path.replace(/(per_page=)\d+/, "$1" + learned), timeoutMs);
    });
  }
  // 解析失败的 id 也缓存一段时间，否则每次进发现页都重打一轮 404。
  var TPDB_BAD_TTL_MS = 7 * 24 * 3600 * 1000;
  var _tpdbLastPage = {};

  // stash-box 给的是 parent uuid，而 REST 批量过滤只认整数 id（键必须是数字）。
  // 整数 id 永久稳定，转换结果落 localStorage，之后 0 次请求。
  // 值形如 { id: 411467, p: 1 }；p=0 表示这条是站点级记录，不能用于查询。
  var TPDB_ID_CACHE_KEY = "ssd.tpdb.intIds";
  var _tpdbIdMap = null;

  function tpdbIdMap() {
    if (_tpdbIdMap) return _tpdbIdMap;
    try {
      _tpdbIdMap = JSON.parse(localStorage.getItem(TPDB_ID_CACHE_KEY) || "{}") || {};
    } catch (e) { _tpdbIdMap = {}; }
    return _tpdbIdMap;
  }

  function tpdbIdRemember(uuid, intId, isParent) {
    var m = tpdbIdMap();
    m[uuid] = { id: intId, p: isParent ? 1 : 0 };
    try { localStorage.setItem(TPDB_ID_CACHE_KEY, JSON.stringify(m)); } catch (e) { /* 配额满不影响查询 */ }
  }

  // 解析失败（源里已删除/合并、站点级记录）也记一笔，7 天内不再重试。
  function tpdbIdRememberBad(uuid) {
    var m = tpdbIdMap();
    m[uuid] = { bad: 1, t: Date.now() };
    try { localStorage.setItem(TPDB_ID_CACHE_KEY, JSON.stringify(m)); } catch (e) { /* ignore */ }
  }

  function isTPDBBox(box) {
    return !!box && TPDB_RE.test(String(box.endpoint || ""));
  }

  // ── 性别偏好（2026-11-28）──────────────────────────────────────────────────
  // 偏好存在「发现页 › 设置」那份 SSD:dp:prefs 里（与 discover.js 共用同一个 key，
  // 主 JS 不能反向依赖 discover.js，所以这里直接读 localStorage，参照
  // tagButtonEnabled() 的既有做法）。默认「女 + 跨女」＝ 升级前的硬编码口径。
  var GENDER_FILTER_DEFAULT = ["FEMALE", "TRANSGENDER_FEMALE"];
  var KNOWN_GENDERS = ["FEMALE", "MALE", "TRANSGENDER_FEMALE", "TRANSGENDER_MALE", "NON_BINARY"];

  function dpGenderFilter() {
    try {
      var p = JSON.parse(localStorage.getItem("SSD:dp:prefs") || "{}");
      var a = p && p.genderFilter;
      if (Array.isArray(a)) {
        var ok = a.map(function (g) { return String(g).toUpperCase(); })
          .filter(function (g) { return KNOWN_GENDERS.indexOf(g) >= 0; });
        if (ok.length) return ok;
      }
    } catch (_) {}
    return GENDER_FILTER_DEFAULT.slice();
  }

  function genderAllowed(g) {
    return dpGenderFilter().indexOf(String(g || "").toUpperCase()) >= 0;
  }

  // 场景判据（用户 2026-11-28）：至少一个演员符合就保留；未知性别默认隐藏。
  // TPDB 例外：实测 100 条场景 281 个演员实例里只有 10.7% 带性别（含女性的场景
  // 仅 12%），按「未知隐藏」会把整个源筛空 —— 改成「未知放行、己知的照筛」。
  function scenePassesGender(sc, endpoint) {
    var perfs = (sc && sc.performers) || [];
    if (!perfs.length) return true;                  // 连演员都没有：不因性别丢掉整条
    var lenient = isTPDBBox({ endpoint: endpoint });
    for (var i = 0; i < perfs.length; i++) {
      var g = perfs[i] && perfs[i].performer && perfs[i].performer.gender;
      if (!g) {
        if (lenient) return true;
        continue;
      }
      if (genderAllowed(g)) return true;
    }
    return false;
  }

  // TPDB 的 gender 是自由文本、混语言：实测出现过 WEIBLICH（德语「女性」）。
  // 归一成 stash-box 的枚举名，认不出的返回空串（当未知处理）。
  function tpdbGender(raw) {
    var s = String(raw || "").trim().toUpperCase();
    if (!s) return "";
    if (s === "WEIBLICH" || s === "FEMALE" || s === "F" || s === "WOMAN") return "FEMALE";
    if (s === "MALE" || s === "M" || s === "MANN" || s === "MÄNNLICH") return "MALE";
    if (s === "TRANSGENDER_FEMALE" || s === "TRANS_FEMALE" || s === "TRANSFEMALE") return "TRANSGENDER_FEMALE";
    if (s === "TRANSGENDER_MALE" || s === "TRANS_MALE" || s === "TRANSMALE") return "TRANSGENDER_MALE";
    if (s === "NON_BINARY" || s === "NONBINARY" || s === "NB") return "NON_BINARY";
    return "";
  }

  // The discover page builds its own source object with camelCase apiKey,
  // while configuration.general.stashBoxes exposes api_key — accept both.
  function boxKey(box) {
    if (!box) return "";
    return box.api_key != null ? box.api_key : (box.apiKey || "");
  }

  // TPDB 所有 REST 调用共用一个节流键（源只有一个）
  var TPDB_GATE_KEY = "https://api.theporndb.net";
  // 这个源单独压到 ~1.1 条/秒：3.3 条/秒 + 4 条并发会被源站掐断（实测见文档 §11）
  boxGateSetGap(TPDB_GATE_KEY, TPDB_GATE_DELAY);

  // 本轮刷新内的 path → Promise 备忘（2026-12-11 实测）：发现页六个模块会撞到同一条
  // 查询 —— TPDB 没有热度榜，「最新」与「热门」都是
  // `/scenes?per_page=25&page=1&orderBy=recently_created`；四个工作室的 page 1 / page 2
  // 也会被「最新发布」和「工作室新发布」各跑一遍。实测一次刷新 10 个唯一 URL 发了 17 次，
  // 多出来的 7 次全靠 gate 排队白等 900ms。
  // 只做「同时在途」的合并不够：两个数据集是先后跑的，前一个跑完才轮到后一个。所以
  // 成功的 Promise 在本轮内留着，由 `refreshAll` 开头统一清空。
  // 失败的不留（删掉），让下一个调用方能真正重试一次。
  // 重试路径（isRetry / 带 _ctx）不读备忘，免得把一次失败传染给别的调用方。
  var _tpdbMemo = {};
  function tpdbMemoReset() { _tpdbMemo = {}; }

  function tpdbGet(box, path, timeoutMs, isRetry, _ctx) {
    if (isRetry || _ctx) return tpdbGetRaw(box, path, timeoutMs, isRetry, _ctx);
    var hit = _tpdbMemo[path];
    if (hit) return hit;
    var p = tpdbGetRaw(box, path, timeoutMs, isRetry, _ctx);
    _tpdbMemo[path] = p;
    p.catch(function () { if (_tpdbMemo[path] === p) delete _tpdbMemo[path]; });
    return p;
  }

  function tpdbGetRaw(box, path, timeoutMs, isRetry, _ctx) {
    var ctx = _ctx || {
      attempt: 0,
      deadline: Date.now() + BOX_RETRY_BUDGET,
      // 这个源被掐断后要等 ~10s 才恢复，软重试按实测口径放长（其它源仍 1.5s）
      softWait: TPDB_NET_RETRY_MS,
    };

    function once() {
      var wait = boxGateTake(TPDB_GATE_KEY);
      var start = wait > 0 ? sleepMs(wait) : Promise.resolve();
      return start.then(function () {
        // 同 callBoxGQL：单次等待不超过本次调用的剩余预算，别让重试把总时长翻倍
        var left = ctx.deadline - Date.now();
        var eff = Math.min(timeoutMs || BOX_TIMEOUT_MS, left > 0 ? left : (timeoutMs || BOX_TIMEOUT_MS));
        var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
        var timedOut = false;
        var timer = setTimeout(function () {
          timedOut = true;
          if (controller) controller.abort();
        }, eff);
        var headers = { "Accept": "application/json" };
        if (boxKey(box)) headers["Authorization"] = "Bearer " + boxKey(box);
        return fetch("https://api.theporndb.net" + path, {
          headers: headers,
          signal: controller ? controller.signal : undefined,
        }).catch(function (e) {
          clearTimeout(timer);
          if (timedOut || (e && e.name === "AbortError")) throw ssdError("timeout", "timeout");
          throw ssdError("network", (e && e.message) || "network error");
        }).then(function (r) {
          if (!r.ok) {
            if (r.status === 429) {
              boxPenalize(TPDB_GATE_KEY);
              var e429 = ssdError("ratelimit", "HTTP 429");
              e429.retryAfterMs = parseRetryAfter(
                (r.headers && r.headers.get) ? r.headers.get("Retry-After") : null);
              throw e429;
            }
            // 401 偶尔是瞬时鉴权失败，重发一次就恢复；连着重试仍 401 基本是 key 配错源
            // 或没权限（403 直接不重试）。只兜一次，不做退避重试链。
            if (r.status === 401 && !isRetry) {
              clearTimeout(timer);
              return new Promise(function (res) { setTimeout(res, 600); }).then(function () {
                return tpdbGet(box, path, timeoutMs, true, ctx);
              });
            }
            var httpErr = ssdError((r.status === 401 || r.status === 403) ? "auth" : "blocked", "HTTP " + r.status);
            // 调用方要区分「记录不存在」(404) 和「网络/鉴权失败」，前者才值得记坏缓存
            httpErr.status = r.status;
            // 422 正文带真实上限（"not be greater than 25"），per_page 自学习要用；
            // 其余状态码不读正文，省一次流读取（2026-12-09）
            if (r.status === 422 && typeof r.text === "function") {
              return r.text().then(function (t) {
                httpErr.body = String(t || "").slice(0, 400);
                throw httpErr;
              }, function () { throw httpErr; });
            }
            throw httpErr;
          }
          return r.json().catch(function () { throw ssdError("parse", "non-JSON response"); });
        }).then(function (data) {
          clearTimeout(timer);
          return data;
        }).catch(function (e) {
          clearTimeout(timer);
          if (e && e.ssdKind) throw e;
          throw ssdError("unknown", (e && e.message) || String(e));
        });
      });
    }

    function loop() {
      return once().catch(function (e) {
        var waitMs = retryWaitFor(e, ctx, timeoutMs);
        if (waitMs == null) {
          if (e && e.ssdKind === "ratelimit" && ctx.attempt > 0) {
            e.message = (e.message || "HTTP 429") + ", retried " + ctx.attempt + "x";
          }
          throw e;
        }
        ctx.attempt++;
        // 等源站恢复的时间记在 ctx.waited 上：批次预算要把这段剔除，
        // 否则一次断连就会被算成「翻页超预算」而误报截断（2026-12-09）
        if (ctx.waited) ctx.waited.ms += waitMs;
        console.warn("[ssd] " + ((e && e.ssdKind) || "retry") + " " + boxHostOf(TPDB_GATE_KEY) +
          " retry " + ctx.attempt + " in " + waitMs + "ms");
        return sleepMs(waitMs).then(loop);
      });
    }

    return loop().catch(function (e) {
      // 同 callBoxGQL：REST 路径自己把失败折成 null 的地方不少，原因在这里留一份
      boxFailNote(boxHostOf(box && box.endpoint), e);
      throw e;
    });
  }

  // 单条解析 uuid → 整数 id。
  // performer 用 `_id`，且必须是 parent 记录：站点级 uuid 打单条直接
  // 404 `performer not found`，论坛那位的三块总览一起红就是被这种 id 拖死的。
  // studio 用 `/sites/{uuid}` 返回的整数 `id`（它没有 `_id`）。
  // 任何失败都只跳过这一个 id，不向上抛。
  function tpdbResolveId(box, kind, uuid, timeoutMs) {
    var key = String(uuid || "").trim();
    if (!key) return Promise.resolve(null);
    var hit = tpdbIdMap()[key];
    if (hit) {
      if (hit.id) return Promise.resolve(hit.p ? hit.id : null);
      if (hit.bad && Date.now() - hit.t < TPDB_BAD_TTL_MS) return Promise.resolve(null);
    }
    var path = (kind === "studio" ? "/sites/" : "/performers/") + encodeURIComponent(key);
    return tpdbGet(box, path, timeoutMs).then(function (j) {
      var d = (j && j.data) || j || {};
      if (kind === "studio") {
        var sid = d.id != null ? d.id : null;
        if (sid != null) tpdbIdRemember(key, sid, true); else tpdbIdRememberBad(key);
        return sid;
      }
      var id = d._id != null ? d._id : null;
      var parent = d.is_parent !== false;
      if (id != null && parent) { tpdbIdRemember(key, id, true); return id; }
      tpdbIdRememberBad(key);
      return null;
    }).catch(function (e) {
      // 只有「源里确实没有这条记录」(404) 才记坏、7 天不再试。
      // 网络抖动/超时/401 记坏会让这个演员连着 7 天查不出东西——本地网络波动
      // 不该被当成数据缺失（远程办公常见）。
      if (e && e.status === 404) tpdbIdRememberBad(key);
      return null;
    });
  }

  // 名字回退：stash-box 给的是站点级记录（`is_parent:false`，打 /performers/{uuid}
  // 直接 404 `performer not found`）或编号已被删/合并时，用本地演员名在源里找同名的
  // parent 记录。旧实现遇到这种只会进 skipped，整个演员 0 条、且看不出原因。
  // 只取「名字完全一致」的 parent，不做模糊匹配——同名不同人在 TPDB 很常见
  //（Emma Reed 有 6 条同名记录，片量 59/1/105/2/71/0）。
  var _tpdbNameCache = {};

  function tpdbNameLookup(box, name, timeoutMs) {
    var q = String(name || "").trim();
    if (!q) return Promise.resolve(null);
    var ck = box.endpoint + "|" + q.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(_tpdbNameCache, ck)) {
      return Promise.resolve(_tpdbNameCache[ck]);
    }
    return tpdbGet(box, "/performers?q=" + encodeURIComponent(q) + "&per_page=10", timeoutMs)
      .then(function (j) {
        var rows = asArr(j && j.data);
        var lower = q.toLowerCase();
        var hit = null;
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i];
          if (!r || r._id == null || r.is_parent === false) continue;
          if (String(r.name || "").trim().toLowerCase() !== lower) continue;
          hit = r._id;
          break;
        }
        _tpdbNameCache[ck] = hit;
        if (hit != null && typeof _state !== "undefined" && _state && _state.boxByName) {
          _state.boxByName[box.endpoint] = true;
        }
        return hit;
      })
      .catch(function (e) {
        if (e && e.status === 404) _tpdbNameCache[ck] = null;
        return null;
      });
  }

  // 演员 uuid → 整数 id，失败再按名字找一次。
  function tpdbResolvePerformer(box, uuid, nameHint, timeoutMs) {
    return tpdbResolveId(box, "performer", uuid, timeoutMs).then(function (id) {
      if (id != null) return id;
      if (!nameHint) return null;
      return tpdbNameLookup(box, nameHint, timeoutMs);
    });
  }

  // 一批 uuid → { ids: [整数], skipped: [uuid], byId: {整数: uuid} }，并发 4。
  // byId 用于「按工作室查询」时把召回的场景归回被查的那个工作室（见 tpdbSinceScenes）。
  // 解析进度（2026-12-11，论坛 TheShark 的「发现页 TPDB 60s 超时」）：uuid → 整数 id
  // 是 TPDB 独有的前置步骤，gate 900ms/请求且串行预约 ⇒ 每位演员约 +0.9s，60s 只够
  // 约 67 位。这里只累计「已完成多少位、还有几路在跑」，供发现页把「本地排队」和
  // 「源没响应」分开说，不参与任何取数判断（读不到就当 0）。
  var _tpdbProg = { busy: 0, done: 0 };
  function tpdbProgress() { return { busy: _tpdbProg.busy, done: _tpdbProg.done }; }

  function tpdbResolveIds(box, kind, uuids, timeoutMs) {
    var ids = [], skipped = [], byId = {}, idx = 0;
    _tpdbProg.busy++;
    // 没有别的解析在跑 = 这是新一轮（刷新/换视图）：从零数。
    // 否则 done 会跨轮累加，文案「解析演员 N 位」里的 N 是本轮 + 历史（2026-12-11 实测 26 → 39 才发现）
    if (_tpdbProg.busy === 1) _tpdbProg.done = 0;
    function wave() {
      if (idx >= uuids.length) {
        _tpdbProg.busy--;
        return { ids: ids, skipped: skipped, byId: byId };
      }
      var chunk = uuids.slice(idx, idx + 4);
      idx += 4;
      return Promise.all(chunk.map(function (u) {
        return tpdbResolveId(box, kind, u, timeoutMs);
      })).then(function (res) {
        _tpdbProg.done += chunk.length;
        res.forEach(function (id, i) {
          if (id != null) { ids.push(id); byId[id] = chunk[i]; }
          else skipped.push(chunk[i]);
        });
        return wave();
      });
    }
    return Promise.resolve().then(wave);
  }

  // 站点维度的唯一正确路径：site_id（整型，单值）+ site_operation。
  // 为什么不能沿用 sites[<id>]：那个键精确匹配「站点自身」这一层。Stash 里的工作室常常是
  // 父站点（ManyVids / Vixen Media Group / Reality Kings），它自身 0 条，场景全挂在
  // 子站点上 → 用 sites[] 永远查到空（论坛反馈"工作室场景拉不出来"）。
  // Site/Parent = 本站点 + 直接子站点：父站点能拿到子站点全部，子站点（如 Tushy 689 条）
  // 仍只返回自己，不会串到同 network 的兄弟品牌。
  // 代价：site_operation 不认批量键（同时给 sites[] 会返回 0 条），只能一个站点一个请求。
  function tpdbSitePath(intId, perPage, page, since) {
    var q = "/scenes?site_id=" + intId + "&site_operation=Site%2FParent" +
      "&per_page=" + perPage + "&page=" + page + "&orderBy=recently_released";
    if (since) q += "&date=" + encodeURIComponent(since) + "&date_operation=%3E";
    return q;
  }

  // 批量取场景的唯一路径：performers[整数]=x（deepObject）。
  // 值只是占位，服务端只认键；多个键按 OR 合并，total 直接相加。
  // date 与 orderBy 可以同时给，实测都生效。
  // 站点不走这里（见 tpdbSitePath）：站点按层级查只能单值。
  function tpdbBatchPath(kind, intIds, perPage, page, since) {
    var key = kind === "studio" ? "sites" : "performers";
    var q = "/scenes?" + intIds.map(function (id) {
      return key + "[" + id + "]=x";
    }).join("&") + "&per_page=" + perPage + "&page=" + page + "&orderBy=recently_released";
    if (since) q += "&date=" + encodeURIComponent(since) + "&date_operation=%3E";
    return q;
  }

  // 演员：一条批量 URL 覆盖全部；站点：每个站点一条（site_operation 只认单值）
  function tpdbPagePaths(kind, intIds, perPage, page, since) {
    if (kind === "studio") {
      return intIds.map(function (id) { return tpdbSitePath(id, perPage, page, since); });
    }
    return [tpdbBatchPath(kind, intIds, perPage, page, since)];
  }

  // TPDB 的 background / background_back 是对象 {full,large,medium,small}，
  // 直接塞进 images 会得到 [object Object]（2026-10-26 修正）
  function tpdbImgUrl(v) {
    if (!v) return "";
    if (typeof v === "string") return v;
    return v.full || v.large || v.medium || v.small || "";
  }

  // TPDB 偶尔会给出非数组字段（错误包体、字段改名），直接 .map 会抛
  // TypeError → 前端只能显示 "Unknown error"（论坛反馈发现页报未知错误）
  function asArr(v) {
    return Array.isArray(v) ? v : [];
  }

  function tpdbScene(raw) {
    if (!raw) return null;
    var site = raw.site || null;
    var imgs = [];
    // 顺序即封面回退顺序。TPDB 自家 CDN 在前，抓来的外站直链在后：
    // 实测 26 个外站域名里 13 个下载失败（ods.manyvids.com 404、cruel-handjobs 断连），
    // 而 cdn.theporndb.net 与 thumb.theporndb.net 26/26 可用。横版 background 优先
    // （Stash 封面是横版位），竖版 poster 次之，外站 image 只作最后兜底。
    [tpdbImgUrl(raw.background), raw.poster, raw.image,
      tpdbImgUrl(raw.background_back), raw.back_image, raw.poster_image].forEach(function (u) {
      if (u && !imgs.some(function (x) { return x.url === u; })) imgs.push({ url: u });
    });
    var urls = [];
    if (raw.url) urls.push({ url: raw.url, site: { name: (site && site.name) || "" } });
    asArr(raw.links).forEach(function (l) {
      var u = typeof l === "string" ? l : (l && l.url);
      if (u && !urls.some(function (x) { return x.url === u; })) {
        urls.push({ url: u, site: { name: (site && site.name) || "" } });
      }
    });
    return {
      id: raw.id,
      title: raw.title || "",
      code: raw.sku || raw.external_id || "",
      details: raw.description || "",
      release_date: raw.date || "",
      duration: raw.duration || 0,
      urls: urls,
      studio: site ? {
        id: site.uuid || (site.id != null ? String(site.id) : ""),
        name: site.name || "",
      } : null,
      performers: asArr(raw.performers).map(function (p) {
        // 场景内演员是站点级记录；stash-box 的演员 id 是站点无关的 parent id
        var par = p.parent || null;
        var img = p.image || p.thumbnail || p.face ||
          (par && (par.image || par.thumbnail || par.face)) || "";
        // TPDB 的性别有两个路径，层级和拼写都不一样（2026-12-10 实测）：
        // 站点级这条记录用单数 p.extra.gender，父级档案用复数 p.parent.extras.gender。
        // 早先只读前者，「extra 为空、parent 有值」的演员被判成未知 → 场景弹窗不着色、
        // 共演把男演员放进女性偏好里（实例：Hoby Buchanon，extra null / parent Male）。
        // 两个都读，取第一个非空；值会混语言，统一走 tpdbGender 归一。
        var gender = tpdbGender(p.extra && p.extra.gender) ||
          tpdbGender(par && par.extras && par.extras.gender) ||
          tpdbGender(par && par.gender);
        return {
          as: p.name || (par && par.name) || "",
          performer: {
            id: (par && par.id) || p.id || "",
            name: p.name || (par && par.name) || "",
            gender: gender,
            images: img ? [{ url: img }] : [],
          },
        };
      }),
      tags: asArr(raw.tags).map(function (t) {
        return { id: t.uuid || (t.id != null ? String(t.id) : ""), name: t.name || "" };
      }),
      images: imgs,
    };
  }

  function tpdbResult(j, reverse) {
    var scenes = asArr(j && j.data).map(tpdbScene).filter(Boolean);
    if (reverse) scenes.reverse();
    var meta = (j && j.meta) || {};
    return {
      count: meta.total || scenes.length,
      scenes: scenes,
      hasMore: (meta.current_page || 1) < (meta.last_page || 1),
    };
  }

  // 按工作室查询时把场景归回被查的工作室（见 tpdbSinceScenes 的同一处理由）。
  function tpdbStampStudio(res, uuid) {
    if (!res || !res.scenes || !uuid) return res;
    res.scenes.forEach(function (s) { if (s.studio) s.studio.id = uuid; });
    return res;
  }

  // 单个演员/站点的分页。
  // 演员 DESC：先用 uuid 打 `/performers/{uuid}/scenes` 子资源 —— parent uuid 实测可用，
  //   吃 per_page/page/orderBy、字段与 /scenes 一致，省掉一次 uuid→整数的解析请求。
  //   站点级记录/已删记录这里 404，再回退解析 parent（编号失败则按名字找）。
  // 站点与 ASC：仍走「解析成整数 + 干净的单键 /scenes」，site_operation 只认整数 site_id，
  //   ASC 的页号镜像也要先知道 last_page，预打一次子资源等于白花。
  function tpdbIdPage(box, kind, id, pageNum, perPage, dir, timeoutMs, nameHint) {
    var asc = String(dir).toUpperCase() === "ASC";
    var key = box.endpoint + "|" + kind + "|" + id;
    perPage = tpdbScenePerPage(perPage);

    if (kind === "performer" && !asc) {
      var directPath = "/performers/" + encodeURIComponent(id) +
        "/scenes?per_page=" + perPage + "&page=" + pageNum + "&orderBy=recently_released";
      return tpdbGetPageRetry(box, directPath, timeoutMs).then(function (j) {
        _tpdbLastPage[key] = (j && j.meta && j.meta.last_page) || 1;
        return tpdbResult(j, false);
      }, function (e) {
        if (!e || e.status !== 404) throw e;   // 网络/鉴权错误照旧上抛
        return null;                           // 站点级或已合并记录 → 回退
      }).then(function (direct) {
        if (direct) return direct;
        return tpdbResolvePerformer(box, id, nameHint, timeoutMs).then(function (intId) {
          if (intId == null) {
            return { count: 0, scenes: [], hasMore: false, skipped: [String(id)] };
          }
          return tpdbGetPageRetry(box, tpdbBatchPath("performer", [intId], perPage, pageNum, ""), timeoutMs)
            .then(function (j) {
              _tpdbLastPage[key] = (j && j.meta && j.meta.last_page) || 1;
              return tpdbResult(j, false);
            });
        });
      });
    }

    return tpdbResolveId(box, kind, id, timeoutMs).then(function (intId) {
      if (intId == null) {
        return { count: 0, scenes: [], hasMore: false, skipped: [String(id)] };
      }
      function get(p) {
        // 单站点走 site_id + site_operation，单演员走 performers[] 单键
        return tpdbGetPageRetry(box, tpdbPagePaths(kind, [intId], perPage, p, "")[0], timeoutMs);
      }
      var ownerStudio = kind === "studio" ? id : "";
      if (!asc) {
        // 接口固定按日期倒序
        return get(pageNum).then(function (j) {
          _tpdbLastPage[key] = (j && j.meta && j.meta.last_page) || 1;
          return tpdbStampStudio(tpdbResult(j, false), ownerStudio);
        });
      }
      // ASC：REST 排序参数被忽略 → 页号镜像 + 页内倒序
      var cached = _tpdbLastPage[key];
      var ready = cached ? Promise.resolve(cached) : get(1).then(function (j) {
        _tpdbLastPage[key] = (j && j.meta && j.meta.last_page) || 1;
        return _tpdbLastPage[key];
      });
      return ready.then(function (last) {
        var target = Math.max(1, last - pageNum + 1);
        return get(target).then(function (j) { return tpdbStampStudio(tpdbResult(j, true), ownerStudio); });
      });
    });
  }

  // 一批演员/站点的新片：一次批量请求覆盖所有人（多键 OR），不再逐个发子资源请求。
  // 15 个演员从「几十个请求」降到 1–2 个；被源删掉/合并的 id 只进 skipped。
  // 单演员时（发现页只有当前演员）额外允许名字回退，救回站点级编号那种必 404 的情况。
  function tpdbSinceScenes(box, kind, ids, since, perPage, timeoutMs, nameHint) {
    var resolving = (kind === "performer" && ids.length === 1 && nameHint)
      ? tpdbResolvePerformer(box, ids[0], nameHint, timeoutMs).then(function (id) {
        return id != null
          ? { ids: [id], skipped: [] }
          : { ids: [], skipped: [String(ids[0])] };
      })
      : tpdbResolveIds(box, kind, ids, timeoutMs);
    return resolving.then(function (r) {
      if (!r.ids.length) {
        return { count: 0, scenes: [], hasMore: false, truncated: false, skipped: r.skipped };
      }
      var out = [], seen = {}, truncated = false;
      // 一页里的 N 条 URL（工作站点批次 N=4）**顺序**发，不再同时起飞：
      // 实测 4 条同时发起会被源站限流器掐断（2026-12-09，见文档 §11.1）。
      function seq(items, fn) {
        var acc = [];
        return items.reduce(function (p, it) {
          return p.then(function () { return fn(it).then(function (v) { acc.push(v); }); });
        }, Promise.resolve()).then(function () { return acc; });
      }
      // 一批 id 从第 1 页翻到底。返回 null = 这批失败；{ tooLong: true } = URL 超长（431）
      function run(ids) {
        var startedAt = Date.now();
        // 等源站恢复的毫秒数：翻页预算要把这段减掉，否则「断连 → 等 10s → 重试成功」
        // 会被算成翻页超时、误报截断（2026-12-09）
        var waited = { ms: 0 };
        // 页长：学到的值优先；没探过就用 100 试一次，源站放宽时自然一直用 100
        var pageSize = Math.min(perPage || TPDB_PER_PAGE_CEIL, tpdbPerPage() || TPDB_PER_PAGE_CEIL);
        var failed = false;          // 一页重试后仍挂 → 整批判失败，调用方按失败处理
        var emptied = {};            // 偶发「200 但 0 条」的页，只重取一次
        var tooLong = false, runTrunc = false;
        // 单页取一次；失败不抛，留给上层决定「重试 / 学习 / 判失败」
        function once(u) {
          // 自带 ctx：软重试等满 10s（实测恢复窗口），并把这段等待回填到 waited
          return tpdbGet(box, u, timeoutMs, false, {
            attempt: 0,
            deadline: Date.now() + BOX_RETRY_BUDGET,
            softWait: TPDB_NET_RETRY_MS,
            waited: waited,
          }).then(function (j) {
            return { ok: true, json: j };
          }, function (e) {
            return { ok: false, err: e };
          });
        }
        // 一页最多两次：422 直接交上去学习（确定性拒绝，重试没意义）；
        // 5xx 这类即时重试一次，不占页数（2026-12-09）。网络/超时/解析已经由
        // tpdbGet 自己等满 TPDB_NET_RETRY_MS 重试过，这里再撞一次只是多等一轮。
        function fetchPage(u) {
          return once(u).then(function (a) {
            if (a.ok || (a.err && a.err.status === 422)) return a;
            var k = a.err && a.err.ssdKind;
            if (k === "network" || k === "timeout" || k === "parse") return a;
            return once(u);
          });
        }
        function step(p) {
          // 结果按日期倒序；碰到早于 since 的场景即可停止翻页。
          return seq(tpdbPagePaths(kind, ids, pageSize, p, since), fetchPage).then(function (res) {
            // 源站收紧了 per_page：从 422 里学上限，用新页长把这页重取一遍（不消耗页数）
            var cap = null;
            res.forEach(function (x) { if (!x.ok && x.err && x.err.status === 422) cap = x.err; });
            if (cap) {
              var learned = tpdbPerPageFromError(cap);
              if (learned !== pageSize) {
                pageSize = learned;
                tpdbPerPageLearn(learned);
                return step(p);
              }
              failed = true;
              return;
            }
            // URL 超过源站/代理上限（431 Request Header Fields Too Large）：
            // 演员 id 太多，交给 runSplit 折半重发（2026-12-09 实测 500 个 uuid 会 431）
            if (res.some(function (x) { return !x.ok && x.err && x.err.status === 431; })) {
              tooLong = true;
              return;
            }
            // 任一条 URL 重试后仍失败：整批算失败，不做部分渲染（与关注页 all-or-nothing 同口径）
            if (res.some(function (x) { return !x.ok; })) { failed = true; return; }

            var reachedOld = false, got = 0, maxLast = 1;
            res.forEach(function (x, idx) {
              var j = x.json;
              if (!j) return;
              // 工作室查询的第一层返回的是子站点（site_operation=Site/Parent 会带出
              // 全部子站点的片），场景的 site 字段指向子站点。总览按场景的 studio 分组，
              // 不归位就会把 500 条片拆成几百个「工作室」——顺手把每工作室上限也一起冲垮。
              var owner = (kind === "studio" && r.byId) ? r.byId[ids[idx]] : "";
              var rows = asArr(j.data);
              got += rows.length;
              rows.forEach(function (raw) {
                var s = tpdbScene(raw);
                if (!s) return;
                if (since && !(s.release_date && s.release_date > since)) { reachedOld = true; return; }
                if (seen[s.id]) return;
                seen[s.id] = true;
                if (owner && s.studio) s.studio = { id: owner, name: s.studio.name };
                out.push(s);
              });
              var last = (j.meta && j.meta.last_page) || 1;
              if (last > maxLast) maxLast = last;
            });
            // 「200 但 0 条」不等于到底：源偶发回一页空，重取一次再判（2026-12-09）
            if (!reachedOld && !got && p < maxLast && !emptied[p]) {
              emptied[p] = 1;
              return step(p);
            }
            if (!reachedOld && got && p < maxLast) {
              // 到页数上限但源还有更早场景 → 记录截断，UI 只在真截断时提示（用户 2026-10-26）
              if (p >= TPDB_MAX_PAGES_BATCH) { runTrunc = true; return; }
              // 时间预算用完也停：首屏不能为了翻页等二十秒。等源站恢复的时间不算在内
              if (Date.now() - startedAt - waited.ms > TPDB_BATCH_BUDGET_MS) { runTrunc = true; return; }
              return step(p + 1);
            }
          });
        }
        return step(1).then(function () {
          if (tooLong) return { tooLong: true };
          if (failed) return null;
          return { tooLong: false, trunc: runTrunc };
        });
      }
      // 431 折半：400 → 200 → 100 → 50 → 25；到底还 431 就判这批失败，不无限拆
      function runSplit(ids, depth) {
        return run(ids).then(function (res) {
          if (!res || !res.tooLong) return res;
          if (ids.length <= TPDB_BATCH_SPLIT_MIN || depth >= 5) return null;
          var mid = Math.ceil(ids.length / 2);
          return runSplit(ids.slice(0, mid), depth + 1).then(function (a) {
            if (!a) return null;
            return runSplit(ids.slice(mid), depth + 1);
          });
        });
      }
      return runSplit(r.ids, 0).then(function (res) {
        if (!res) return null;   // null = 该批失败：调用方不得当空结果用、不得写缓存
        if (res.trunc) truncated = true;
        out.sort(function (a, b) {
          return String(b.release_date || "").localeCompare(String(a.release_date || ""));
        });
        return { count: out.length, scenes: out, hasMore: false, truncated: truncated, skipped: r.skipped };
      });
    });
  }

  function tpdbGlobalPage(box, pageNum, perPage, timeoutMs) {
    // TPDB 官方 REST 用 orderBy（小写枚举）；无热度榜，统一按最新入库
    var q = "/scenes?per_page=" + tpdbScenePerPage(perPage) + "&page=" + pageNum + "&orderBy=recently_created";
    return tpdbGetPageRetry(box, q, timeoutMs).then(function (j) { return tpdbResult(j, false); });
  }

  function filterIds(filter) {
    if (!filter) return [];
    var v = filter.value;
    if (Array.isArray(v)) return v.filter(Boolean).map(String);
    if (typeof v === "string" && v) return [v];
    return [];
  }

  // stash-box SceneQueryInput 同构入参；TPDB 走 REST，其余源走 GraphQL
  // 失败原因留痕的统一入口（2026-12-09）：内部实现叫 ...Inner，本函数只做包装 ——
  // 拿到空结果时补一条「源返回空」，抛错时把原始 kind/status 记进槽位，上层再翻回原因。
  function callBoxSceneList(box, input, timeoutMs) {
    var host = boxHostOf(box && box.endpoint);
    var t0 = Date.now();
    return callBoxSceneListInner(box, input, timeoutMs).then(function (d) {
      if (d == null && !boxFailOf(host, t0)) boxFailNote(host, ssdError("blocked", "empty response"));
      return d;
    }, function (e) {
      if (!boxFailOf(host, t0)) boxFailNote(host, e);
      throw e;
    });
  }
  function callBoxSceneListInner(box, input, timeoutMs) {
    if (!isTPDBBox(box)) {
      return callBoxGQL(
        box.endpoint, boxKey(box),
        "query($input:SceneQueryInput!){queryScenes(input:$input){count scenes{" + BOX_SCENE_FIELDS + "}}}",
        { input: input }, timeoutMs
      ).then(function (d) { return (d && d.queryScenes) || null; });
    }
    var inp = input || {};
    var pageNum = inp.page || 1;
    // 场景端点统一夹到学到的 per_page（未学过则按 100 试，由 tpdbSinceScenes 探一次）
    var perPage = tpdbScenePerPage(inp.per_page || 100);
    var dir = String(inp.direction || "DESC").toUpperCase();
    var since = inp.date && inp.date.value ? String(inp.date.value) : "";
    var perf = filterIds(inp.performers);
    var stud = filterIds(inp.studios);
    // 编号解析不出来时按名字找同名的 parent 记录，名字取当前正在看的演员
    //（发现页和总览的查询都是围绕它发的）
    var nameHint = (typeof _state !== "undefined" && _state && _state.performerName) || "";
    if (since && (perf.length || stud.length)) {
      return tpdbSinceScenes(box, perf.length ? "performer" : "studio",
        perf.length ? perf : stud, since, perPage, timeoutMs, nameHint);
    }
    if (perf.length === 1) return tpdbIdPage(box, "performer", perf[0], pageNum, perPage, dir, timeoutMs, nameHint);
    if (stud.length === 1) return tpdbIdPage(box, "studio", stud[0], pageNum, perPage, dir, timeoutMs, nameHint);
    if (!since && (perf.length || stud.length)) {
      // 窗口不限（0 天）：按 id 逐个取，避免退化成全站页 + 客户端过滤
      return tpdbSinceScenes(box, perf.length ? "performer" : "studio",
        perf.length ? perf : stud, "", perPage, timeoutMs, nameHint);
    }
    return tpdbGlobalPage(box, pageNum, perPage, timeoutMs);
  }

  // TPDB 演员列表（queryPerformers 返回的 gender/images 全空，改走 REST）
  function callBoxPerformerList(box, input, timeoutMs) {
    if (!isTPDBBox(box)) {
      return callBoxGQL(
        box.endpoint, boxKey(box),
        "query($input:PerformerQueryInput!){queryPerformers(input:$input){count performers{id name gender birth_date images{url} scene_count}}}",
        { input: input }, timeoutMs
      ).then(function (d) { return (d && d.queryPerformers) || null; });
    }
    var inp = input || {};
    var perPage = Math.min(100, inp.per_page || 24);
    var q = "/performers?per_page=" + perPage + "&page=" + (inp.page || 1);
    if (inp.q) q += "&q=" + encodeURIComponent(inp.q);
    return tpdbGet(box, q, timeoutMs).then(function (j) {
      var rows = ((j && j.data) || []).map(function (p) {
        var ex = p.extras || p.extra || {};
        var g = String(ex.gender || "").toUpperCase();
        var img = p.image || p.thumbnail || p.face || "";
        return {
          id: p.id,
          name: p.name || "",
          gender: g === "FEMALE" ? "FEMALE" : (g === "MALE" ? "MALE" : null),
          birth_date: ex.birthday || null,
          images: img ? [{ url: img }] : [],
          scene_count: 0,
        };
      });
      return { count: (j && j.meta && j.meta.total) || rows.length, performers: rows };
    });
  }

  // ─── Config ───────────────────────────────────────────────────────────────

  var _boxConfig = null;
  // 发现页每个数据集各调一次 resolveBase()，两个配置查询因此被同步打多枪：
  // 实测一次刷新里 configuration{plugins} 打了 5 次（4 数据集 + 刷新入口），
  // 每份 24KB；冷加载整页 11 份。这里只做「并发去重 + 一定时间内复用」。
  var _boxConfigFlight = null;
  var _settingsCache = null, _settingsAt = 0, _settingsFlight = null;
  // 只吞掉「同一次加载里并发打的那几枪」，所以寿命给短：10s 足够覆盖一轮
  // 首屏（4 个数据集在 100ms 内先后问），又不至于让用户改完设置后长时间读到旧值。
  var SETTINGS_TTL_MS = 10 * 1000;

  function getStashBoxes() {
    if (_boxConfig) return Promise.resolve(_boxConfig);
    if (_boxConfigFlight) return _boxConfigFlight;
    var p = callGQL("query { configuration { general { stashBoxes { name endpoint api_key } } } }")
      .then(function (data) {
        var boxes = (((data.configuration || {}).general || {}).stashBoxes) || [];
        _boxConfig = boxes.filter(function (b) { return b && b.endpoint; });
        return _boxConfig;
      });
    _boxConfigFlight = p;
    p.catch(function () { if (_boxConfigFlight === p) _boxConfigFlight = null; });
    return p;
  }

  function getPluginSettings() {
    // configuration.plugins 是 PluginConfigMap（JSON 对象，key=插件ID，value=设置），不带 subfields
    if (_settingsCache && Date.now() - _settingsAt < SETTINGS_TTL_MS) {
      return Promise.resolve(_settingsCache);
    }
    if (_settingsFlight) return _settingsFlight;
    var p = callGQL("query{configuration{plugins}}")
      .then(function (data) {
        var plugins = (data.configuration || {}).plugins || {};
        _settingsCache = plugins[PLUGIN_ID] || {};
        _settingsAt = Date.now();
        return _settingsCache;
      });
    _settingsFlight = p;
    p.catch(function () { if (_settingsFlight === p) _settingsFlight = null; });
    p.then(function () { if (_settingsFlight === p) _settingsFlight = null; });
    return p;
  }

  // 显式刷新（发现页「刷新」按钮）要读到最新配置：这层缓存只为合并一次首屏的
  // 并发请求，不该让用户改完插件设置后点刷新还是旧值。
  function clearConfigCache() {
    _boxConfig = null; _boxConfigFlight = null;
    _settingsCache = null; _settingsAt = 0; _settingsFlight = null;
  }

  // ─── 番号判重开关（yml codeDedupe，默认关）─────────────────────────────────
  // 一个开关管两层语义 —— 「库里同番号的另一条，算不算同一条场景」：
  //   · 入库判重（findExistingSceneId）
  //   · 在库隐藏（演员/工作室 tab、发现页管线、关注角标）
  // 默认关：只认 stash-box 场景 ID。欧美站的 code 多是站内自增号或内容哈希
  // （2026-11-21 采样 61 条：61% 纯数字、15% 哈希、25% 为空），拿它对全库
  // 比对只会把不相干的记录当成「已在库」挡掉。JAV 番号可靠时才值得打开。
  // 渲染逐条要用同步判定 → 读 localStorage 缓存；getPluginSettings 回来后用
  // resolveCodeDedupe 校正，与 discoverCachedOn 同一套做法。
  var CODE_DEDUPE_KEY = "SSD:codeDedupe";

  function codeDedupeOn() {
    try { return localStorage.getItem(CODE_DEDUPE_KEY) === "1"; } catch (_) { return false; }
  }

  // Stash 只记录用户碰过的设置，没碰过 = 取 yml 默认（关）。
  // 个别版本把 BOOLEAN 读成字符串，两个都认。
  function resolveCodeDedupe(settings) {
    var v = settings && settings.codeDedupe;
    var on = (v === true || v === "true");
    try { localStorage.setItem(CODE_DEDUPE_KEY, on ? "1" : "0"); } catch (_) {}
    return on;
  }

  // ─── Rate limiter (box queries) ──────────────────────────────────────────

  function createRateLimiter(maxConcurrent, minIntervalMs) {
    var queue = [], active = 0, lastDispatch = 0;
    function tryDispatch() {
      if (queue.length === 0 || active >= maxConcurrent) return;
      var now = Date.now();
      var wait = Math.max(0, lastDispatch + minIntervalMs - now);
      if (wait > 0) { setTimeout(tryDispatch, wait); return; }
      var task = queue.shift();
      active++; lastDispatch = Date.now();
      task.fn().then(function (r) { active--; task.resolve(r); tryDispatch(); })
        .catch(function (e) { active--; task.reject(e); tryDispatch(); });
    }
    return {
      submit: function (fn, priority) {
        return new Promise(function (resolve, reject) {
          var task = { fn: fn, resolve: resolve, reject: reject };
          // 默认 FIFO；priority 任务插到队头。整屏扫描会把 3 个槽位占十几秒，
          // 排在队尾的重试看起来就是「点了没反应」（实测冷加载时 latest 的两个
          // 请求要等到 t+5.7s 才拿到槽位）。
          if (priority) queue.unshift(task); else queue.push(task);
          tryDispatch();
        });
      }
    };
  }

  var _boxRateLimiter = createRateLimiter(3, 300);

  // ─── Date helpers (local calendar date, not UTC) ────────────────────────

  function localDateStr(d) {
    var y = d.getFullYear();
    var m = pad(d.getMonth() + 1);
    var day = pad(d.getDate());
    return y + "-" + m + "-" + day;
  }

  function pad(n) { return n < 10 ? "0" + n : "" + n; }

  // recentDays: 0=unlimited, N=cutoff = today - N days. Scenes older than cutoff excluded.
  function recentCutoffDate(recentDays) {
    if (!recentDays || recentDays <= 0) return null;
    return localDateStr(new Date(Date.now() - recentDays * 86400000));
  }

  // previewDays: -1=hide all future (cutoff=today), 0=unlimited(null), N=cutoff=today+N days
  function previewCutoffDate(previewDays) {
    if (previewDays === 0 || previewDays == null) return null;
    if (previewDays === -1) return localDateStr(new Date());
    return localDateStr(new Date(Date.now() + previewDays * 86400000));
  }

  // ─── 发行时间范围（K2 · 演员/工作室 tab 工具栏与发现页共用）───────────────
  // key：""（用设置里的近期窗口，由调用方决定）| "7" | "30" | "365" | "all" |
  //      "since"（自 since 那天起）。drCutoff 返回最早保留的发行日（含当天）：
  //      null = 不限，undefined = 用默认（设置里的近期窗口）。
  var DR_DAYS = { "7": 7, "30": 30, "365": 365 };
  var DR_MIN_DATE = "1900-01-01";
  function drValidDate(s) {
    s = String(s || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var d = new Date(s + "T00:00:00");
    return !isNaN(d.getTime()) && localDateStr(d) === s;
  }
  function drCutoff(key, since) {
    if (key === "all") return null;
    if (key === "since") return drValidDate(since) ? since : undefined;
    return DR_DAYS[key] ? recentCutoffDate(DR_DAYS[key]) : undefined;
  }
  // stash-box 的日期条件只有 GREATER_THAN（严格大于）：起始日减一天，
  // 起始日当天才留得下。客户端窗口仍按起始日本身裁（rd < cut 才丢），
  // 两边不重复补这一天。
  function drDayBefore(dateStr) {
    var d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() - 1);
    return localDateStr(d);
  }
  function drDefaultSince() {
    return recentCutoffDate(30);
  }
  // 上下两个三角直接用原生下拉的箭头几何（Stash 的 select 背景图就是这对 polygon）。
  // viewBox 裁到 polygon 的外框再放大，否则 4.95×10 的画布里三角只占 43% 宽，看起来很小。
  var DR_CARET =
    '<svg viewBox="1.25 3.0 2.5 4.0" fill="currentColor" aria-hidden="true">' +
    '<polygon points="1.41 4.67 2.48 3.18 3.54 4.67"/>' +
    '<polygon points="3.54 5.33 2.48 6.82 1.41 5.33"/></svg>';
  var DR_CHEV_L =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"' +
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4.5l-7.5 7.5 7.5 7.5"/></svg>';
  var DR_CHEV_R =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"' +
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4.5l7.5 7.5-7.5 7.5"/></svg>';
  // 原生日历按钮的图标：直接从演员编辑弹窗的 DateInput 按钮里抄出来的 FA regular calendar
  // （`data-prefix="far" data-icon="calendar"`，448×512），路径与原生逐字一致
  var DR_CAL =
    '<svg viewBox="0 0 448 512" fill="currentColor" aria-hidden="true">' +
    '<path d="M120 0c13.3 0 24 10.7 24 24l0 40 160 0 0-40c0-13.3 10.7-24 24-24s24 10.7 24 24l0 40 32 0c35.3 0 64 28.7 64 64l0 288c0 35.3-28.7 64-64 64L64 480c-35.3 0-64-28.7-64-64L0 128C0 92.7 28.7 64 64 64l32 0 0-40c0-13.3 10.7-24 24-24zm0 112l-56 0c-8.8 0-16 7.2-16 16l0 48 352 0 0-48c0-8.8-7.2-16-16-16l-264 0zM48 224l0 192c0 8.8 7.2 16 16 16l320 0c8.8 0 16-7.2 16-16l0-192-352 0z"/></svg>';
  // 「发行时间」下拉。选「自某日起…」时整块换成 [▾][日期框]：原来的展开箭头
  // 挪到日期框左侧、并接管「换范围」（原生下拉收起来），日期框右侧仍是它自带的
  // 日历图标（用户 2026-11-26）。
  //   opts.value / opts.since    当前选择
  //   opts.defaultLabel          有默认项时它的文案（如「近 180 天」），无则不列
  //   opts.defaultSince          选「自某日起…」时预填的日期（缺省 = 近 30 天）
  //   opts.disabledWhy(key)      返回原因 → 该项不可选，原因放进 title
  //   opts.minDate               日期框能选的最早一天
  //   opts.onChange(key, since)  选择变了（选「自某日起…」时立刻按日期框里的日子生效）
  //   opts.variant               "native"（tab，原生 form-control）| "dp"（发现页）
  function drMount(opts) {
    var dp = opts.variant === "dp";
    var wrap = document.createElement("div");
    wrap.className = "ssd-range" + (dp ? " ssd-range-dp" : "");
    var sel = document.createElement("select");
    sel.className = (dp ? "" : "btn-secondary form-control ") + "ssd-range-sel";
    sel.title = tc("发行时间", "Released");
    sel.setAttribute("aria-label", tc("发行时间", "Released"));
    var list = [];
    if (opts.defaultLabel) list.push(["", opts.defaultLabel]);
    list.push(["7", tc("近一周", "Past week")], ["30", tc("近一个月", "Past month")],
      ["365", tc("近一年", "Past year")], ["all", tc("不限时间", "All time")],
      ["since", tc("自某日起…", "Since a date…")]);
    list.forEach(function (o) {
      var op = document.createElement("option");
      op.value = o[0];
      op.textContent = o[1];
      var why = opts.disabledWhy ? opts.disabledWhy(o[0]) : "";
      if (why) {
        op.disabled = true;
        op.title = why;
      }
      sel.appendChild(op);
    });
    sel.value = opts.value || "";
    if (sel.selectedIndex < 0) sel.value = list[0][0];
    wrap.appendChild(sel);
    // 选「自某日起…」时预填的日期：宿主给的「当前窗口起点」优先（这样刚切过去
    // 窗口没变，不必重查源站），宿主没给才退回近 30 天
    var sinceNow = drValidDate(opts.since) ? opts.since
      : (drValidDate(opts.defaultSince) ? opts.defaultSince : drDefaultSince());
    if (opts.minDate && sinceNow < opts.minDate) sinceNow = opts.minDate;
    var pick = function (k) {
      opts.onChange(k, k === "since" ? sinceNow : "");
    };

    // 自某日起：原生下拉收起，箭头变成独立按钮，点它弹出与下拉同一份选项
    var menu = null, menuBtn = null;
    var docOff = null, keyOff = null;
    function closeMenu(refocus) {
      if (menu) { menu.remove(); menu = null; }
      if (docOff) { document.removeEventListener("pointerdown", docOff, true); docOff = null; }
      if (keyOff) { document.removeEventListener("keydown", keyOff, true); keyOff = null; }
      if (menuBtn) { menuBtn.setAttribute("aria-expanded", "false"); menuBtn.classList.remove("active"); }
      if (refocus && menuBtn) menuBtn.focus();
    }
    function placeMenu() {
      if (!menu) return;
      menu.classList.remove("is-above");
      menu.style.left = "";
      menu.style.maxHeight = "";
      var vv = window.visualViewport;
      var vw = Math.round((vv && vv.width) || document.documentElement.clientWidth || window.innerWidth);
      var vh = Math.round((vv && vv.height) || window.innerHeight || document.documentElement.clientHeight);
      var vt = Math.round((vv && vv.offsetTop) || 0);
      var vleft = Math.round((vv && vv.offsetLeft) || 0);
      var gutter = 8;
      var r = menu.getBoundingClientRect();
      var dx = 0;
      if (r.right > vleft + vw - gutter) dx = (vleft + vw - gutter) - r.right;
      if (r.left + dx < vleft + gutter) dx = (vleft + gutter) - r.left;
      if (dx) menu.style.left = (menu.offsetLeft + dx) + "px";
      var r2 = menu.getBoundingClientRect();
      var host = wrap.getBoundingClientRect();
      var below = vt + vh - gutter - r2.top;
      if (r2.bottom > vt + vh - gutter && host.top - vt - gutter - 4 > below) {
        menu.classList.add("is-above");
      }
      menu.style.maxHeight = Math.max(120, Math.round(menu.classList.contains("is-above")
        ? host.top - vt - gutter - 4 : below)) + "px";
    }
    function openMenu() {
      if (menu) { closeMenu(true); return; }
      closeCal();
      menu = document.createElement("div");
      // 原生 tab 借 bootstrap 的 .dropdown-menu 拿主题底色/描边/阴影；
      // 发现页用 --sx-* 自己画（见 CSS）
      menu.className = "ssd-range-menu" + (dp ? "" : " dropdown-menu show");
      menu.setAttribute("role", "menu");
      list.forEach(function (o) {
        var item = document.createElement("button");
        item.type = "button";
        item.className = "ssd-range-item" + (dp ? "" : " dropdown-item") + (o[0] === sel.value ? " on" : "");
        item.textContent = o[1];
        item.setAttribute("role", "menuitemradio");
        item.setAttribute("aria-checked", o[0] === sel.value ? "true" : "false");
        var why = opts.disabledWhy ? opts.disabledWhy(o[0]) : "";
        if (why) { item.disabled = true; item.title = why; }
        item.addEventListener("click", function () {
          if (item.disabled) return;
          closeMenu(true);
          if (o[0] === sel.value) return;
          sel.value = o[0];
          pick(o[0]);
        });
        menu.appendChild(item);
      });
      wrap.appendChild(menu);
      if (menuBtn) { menuBtn.setAttribute("aria-expanded", "true"); menuBtn.classList.add("active"); }
      placeMenu();
      // 点面板外 / Esc 收回（同其它下拉）
      docOff = function (e) {
        if (menu && menu.contains(e.target)) return;
        if (menuBtn && menuBtn.contains(e.target)) return;
        closeMenu();
      };
      keyOff = function (e) {
        if (e.key === "Escape" || e.key === "Esc") { e.stopPropagation(); closeMenu(true); }
      };
      document.addEventListener("pointerdown", docOff, true);
      document.addEventListener("keydown", keyOff, true);
    }

    // 自绘日历：原生 <input type=date> 的日历弹层跟浏览器 UI 语言走，英文界面下
    // 仍是中文（用户 2026-11-26）。这里把日期框换成文本输入 + 自绘月历，文案全走 tc
    var cal = null, calBtn = null, calMonth = null;
    var calDocOff = null, calKeyOff = null;
    var CAL_EN_MONTHS = ["January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"];
    var CAL_EN_WD = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
    var CAL_ZH_WD = ["日", "一", "二", "三", "四", "五", "六"];
    function closeCal(refocus) {
      closeCalMenu();
      if (cal) { cal.remove(); cal = null; }
      if (calDocOff) { document.removeEventListener("pointerdown", calDocOff, true); calDocOff = null; }
      if (calKeyOff) { document.removeEventListener("keydown", calKeyOff, true); calKeyOff = null; }
      if (calBtn) {
        calBtn.setAttribute("aria-expanded", "false");
        calBtn.classList.remove("active");
      }
      if (refocus && calBtn) calBtn.focus();
    }
    function placeCal() {
      if (!cal) return;
      cal.classList.remove("is-above");
      cal.style.left = "";
      cal.style.maxHeight = "";
      var vv = window.visualViewport;
      var vw = Math.round((vv && vv.width) || document.documentElement.clientWidth || window.innerWidth);
      var vh = Math.round((vv && vv.height) || window.innerHeight || document.documentElement.clientHeight);
      var vt = Math.round((vv && vv.offsetTop) || 0);
      var vleft = Math.round((vv && vv.offsetLeft) || 0);
      var gutter = 8;
      var r = cal.getBoundingClientRect();
      var dx = 0;
      if (r.right > vleft + vw - gutter) dx = (vleft + vw - gutter) - r.right;
      if (r.left + dx < vleft + gutter) dx = (vleft + gutter) - r.left;
      if (dx) cal.style.left = (cal.offsetLeft + dx) + "px";
      var r2 = cal.getBoundingClientRect();
      var host = wrap.getBoundingClientRect();
      var below = vt + vh - gutter - r2.top;
      var above = host.top - vt - gutter - 4;
      if (r2.height > below && above > below) cal.classList.add("is-above");
      var lim = Math.max(140, Math.round(cal.classList.contains("is-above") ? above : below));
      cal.style.maxHeight = lim + "px";
      // 只有真被限高时才允许内部滚动；否则 overflow 必须可见，
      // 不然卡片里的月份/年份下拉会被裁掉
      cal.classList.toggle("is-scroll", lim < r2.height - 1);
    }
    // 月份/年份下拉：照原生 react-datepicker 的做法，点头部中间的月份或年份展开一个
    // 可滚动的列表（原生也是这么点的，用户 2026-11-27）。挂进卡片里，位置由原生的
    // __month/year-dropdown 规则给（相对卡片居中、顶边贴着月份/年份文字的下沿）。
    var calMenu = null;
    function closeCalMenu() {
      if (calMenu) { calMenu.remove(); calMenu = null; }
      if (cal) {
        var sels = cal.querySelectorAll(".ssd-range-cal-sel");
        for (var i = 0; i < sels.length; i++) sels[i].setAttribute("aria-expanded", "false");
      }
    }
    function openCalMenu(kind, anchor) {
      var same = !!(calMenu && calMenu.ssdKind === kind);
      closeCalMenu();
      if (same) return;
      var box = document.createElement("div");
      // 类名沿用原生：月份是 __month-dropdown、年份是 __year-dropdown，配色直接吃主题
      box.className = (kind === "m" ? "react-datepicker__month-dropdown" : "react-datepicker__year-dropdown") +
        " ssd-range-cal-menu";
      box.ssdKind = kind;
      box.setAttribute("role", "listbox");
      var items = [];
      var m;
      if (kind === "m") {
        for (m = 0; m < 12; m++) items.push({ v: m, t: isZh() ? (m + 1) + " 月" : CAL_EN_MONTHS[m] });
      } else {
        var maxY = new Date().getFullYear();
        var minY = parseInt(String(opts.minDate || DR_MIN_DATE).slice(0, 4), 10) || 1900;
        for (var y = maxY; y >= minY; y--) items.push({ v: y, t: String(y) });
      }
      var cur = kind === "m" ? calMonth.getMonth() : calMonth.getFullYear();
      items.forEach(function (it) {
        var o = document.createElement("div");
        // 选中项也照原生的写法：加 __month-option--selected_month / __year-option--selected_year，
        // 前面挂一个 __*-option--selected 的 ✓ span
        var on = it.v === cur;
        o.className = (kind === "m" ? "react-datepicker__month-option" : "react-datepicker__year-option") +
          " ssd-range-cal-opt" + (on ? " on" : "");
        if (on) {
          o.classList.add(kind === "m"
            ? "react-datepicker__month-option--selected_month"
            : "react-datepicker__year-option--selected_year");
          var tick = document.createElement("span");
          tick.className = kind === "m"
            ? "react-datepicker__month-option--selected"
            : "react-datepicker__year-option--selected";
          tick.textContent = "✓";
          o.appendChild(tick);
        }
        o.appendChild(document.createTextNode(it.t));
        o.setAttribute("role", "option");
        o.setAttribute("aria-selected", on ? "true" : "false");
        o.addEventListener("click", function (e) {
          e.stopPropagation();
          if (kind === "m") calMonth = new Date(calMonth.getFullYear(), it.v, 1);
          else calMonth = new Date(it.v, calMonth.getMonth(), 1);
          closeCalMenu();
          buildCal();
          placeCal();
        });
        box.appendChild(o);
      });
      // 挂在卡片内部：主题只对「div.react-datepicker 下的 __month/__year-dropdown」上色
      cal.appendChild(box);
      calMenu = box;
      anchor.setAttribute("aria-expanded", "true");
      // 位置交给原生规则：__month/year-dropdown 是 position:absolute + width:50% +
      // left:25% + top:30px，也就是「相对日历卡水平居中、顶边刚好压在月份/年份文字下方」。
      // 以前这里用内联 left/top 贴着读值左对齐，反而不像原生（用户 2026-11-27）。
      // 打开时把当前项滚到中间（年份列表很长）
      var on = box.querySelector(".ssd-range-cal-opt.on");
      if (on) box.scrollTop = Math.max(0, on.offsetTop - Math.round(box.clientHeight / 2));
    }
    /* 自绘月历：DOM 结构、类名、配色全部沿用 Stash 原生的 react-datepicker
       （div.react-datepicker > __month-container > __header + __month > __week > __day），
       这样 Stash 自带样式和第三方主题对原生日历的覆盖都会自动生效。
       序列：__day-names 的 Su/Mo/Tu/We/Th/Fr/Sa，日格 24×24、margin 2.324、选中 #216ba5。 */
    function buildCal() {
      closeCalMenu();
      if (cal) cal.remove();
      cal = document.createElement("div");
      cal.className = "ssd-range-cal-pop react-datepicker";
      cal.setAttribute("role", "dialog");
      cal.setAttribute("aria-label", tc("选择起始日期", "Pick a start date"));

      function navBtn(dir) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "react-datepicker__navigation react-datepicker__navigation--" + dir + " ssd-range-cal-nav is-" + dir;
        var ico = document.createElement("span");
        ico.className = "react-datepicker__navigation-icon react-datepicker__navigation-icon--" + dir;
        ico.textContent = dir === "previous" ? tc("上个月", "Previous month") : tc("下个月", "Next month");
        b.appendChild(ico);
        var label = dir === "previous" ? tc("上个月", "Previous month") : tc("下个月", "Next month");
        b.title = label;
        b.setAttribute("aria-label", label);
        b.addEventListener("click", function () {
          calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + (dir === "previous" ? -1 : 1), 1);
          buildCal();
          placeCal();
        });
        return b;
      }
      cal.appendChild(navBtn("previous"));
      cal.appendChild(navBtn("next"));

      // 头部中间的月份/年份：原生是 __month-read-view / __year-read-view（加粗、居中、无下箭头）
      var mBox = document.createElement("div");
      mBox.className = "react-datepicker__month-dropdown-container react-datepicker__month-dropdown-container--scroll";
      var mBtn = document.createElement("div");
      mBtn.className = "react-datepicker__month-read-view ssd-range-cal-sel";
      mBtn.setAttribute("role", "button");
      mBtn.tabIndex = 0;
      mBtn.title = tc("选择月份", "Pick a month");
      mBtn.setAttribute("aria-haspopup", "listbox");
      mBtn.setAttribute("aria-expanded", "false");
      var mTxt = document.createElement("span");
      mTxt.className = "react-datepicker__month-read-view--selected-month";
      mTxt.textContent = isZh() ? (calMonth.getMonth() + 1) + " 月" : CAL_EN_MONTHS[calMonth.getMonth()];
      mBtn.appendChild(mTxt);
      mBox.appendChild(mBtn);

      var yBox = document.createElement("div");
      yBox.className = "react-datepicker__year-dropdown-container react-datepicker__year-dropdown-container--scroll";
      var yBtn = document.createElement("div");
      yBtn.className = "react-datepicker__year-read-view ssd-range-cal-sel";
      yBtn.setAttribute("role", "button");
      yBtn.tabIndex = 0;
      yBtn.title = tc("选择年份", "Pick a year");
      yBtn.setAttribute("aria-haspopup", "listbox");
      yBtn.setAttribute("aria-expanded", "false");
      var yTxt = document.createElement("span");
      yTxt.className = "react-datepicker__year-read-view--selected-year";
      yTxt.textContent = String(calMonth.getFullYear());
      yBtn.appendChild(yTxt);
      yBox.appendChild(yBtn);

      var dd = document.createElement("div");
      dd.className = "react-datepicker__header__dropdown react-datepicker__header__dropdown--scroll";
      dd.appendChild(mBox);
      dd.appendChild(yBox);

      var head = document.createElement("div");
      head.className = "react-datepicker__header";
      head.appendChild(dd);
      var dn = document.createElement("div");
      dn.className = "react-datepicker__day-names";
      (isZh() ? CAL_ZH_WD : CAL_EN_WD).forEach(function (w) {
        var c = document.createElement("div");
        c.className = "react-datepicker__day-name";
        c.textContent = w;
        dn.appendChild(c);
      });
      head.appendChild(dn);

      var mon = document.createElement("div");
      mon.className = "react-datepicker__month";
      mon.setAttribute("role", "listbox");
      mon.setAttribute("aria-label", tc("日期", "Date"));

      var y0 = calMonth.getFullYear();
      var m0 = calMonth.getMonth();
      var daysInMonth = new Date(y0, m0 + 1, 0).getDate();
      var lead = new Date(y0, m0, 1).getDay();
      var prevDays = new Date(y0, m0, 0).getDate();
      var maxD = localDateStr(new Date());
      var minD = opts.minDate || DR_MIN_DATE;
      var cells = [];
      var k;
      for (k = lead - 1; k >= 0; k--) cells.push({ d: prevDays - k, out: true });
      for (k = 1; k <= daysInMonth; k++) cells.push({ d: k, out: false });
      var nx = 1;
      while (cells.length % 7) cells.push({ d: nx++, out: true });

      for (var wi = 0; wi < cells.length; wi += 7) {
        var wk = document.createElement("div");
        wk.className = "react-datepicker__week";
        for (var ci = 0; ci < 7; ci++) {
          var cell = cells[wi + ci];
          var day;
          if (cell.out) {
            // 前后补位的日子：原生也是同一份白字、不属于本月，这里只显示不可点
            day = document.createElement("div");
            day.className = "react-datepicker__day react-datepicker__day--outside-month ssd-range-cal-day";
            day.textContent = String(cell.d);
          } else {
            var dv = localDateStr(new Date(y0, m0, cell.d));
            var cls = "react-datepicker__day ssd-range-cal-day";
            if (ci === 0 || ci === 6) cls += " react-datepicker__day--weekend";
            if (dv === applied) cls += " react-datepicker__day--selected on";
            if (dv === maxD) cls += " react-datepicker__day--today";
            if (dv < minD || dv > maxD) cls += " react-datepicker__day--disabled";
            day = document.createElement("div");
            day.className = cls;
            day.textContent = String(cell.d);
            day.setAttribute("role", "button");
            day.ssdDate = dv;
            if (dv >= minD && dv <= maxD) {
              day.tabIndex = 0;
              day.addEventListener("click", function () {
                var v = this.ssdDate;
                closeCal();
                date.value = v;
                applied = v;
                opts.onChange("since", v);
              });
            }
          }
          wk.appendChild(day);
        }
        mon.appendChild(wk);
      }

      var mc = document.createElement("div");
      mc.className = "react-datepicker__month-container";
      mc.appendChild(head);
      mc.appendChild(mon);
      cal.appendChild(mc);

      mBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        openCalMenu("m", mBtn);
      });
      yBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        openCalMenu("y", yBtn);
      });
      // 翻月会重建：重建完直接挂回去（openCal 里那次 append 只是首次的兜底）
      wrap.appendChild(cal);
    }
    function openCal() {
      if (cal) { closeCal(true); return; }
      closeMenu();
      var seed = drValidDate(date.value) ? date.value : sinceNow;
      calMonth = new Date(seed + "T00:00:00");
      calMonth.setDate(1);
      buildCal();
      wrap.appendChild(cal);
      if (calBtn) {
        calBtn.setAttribute("aria-expanded", "true");
        calBtn.classList.add("active");
      }
      placeCal();
      calDocOff = function (e) {
        if (cal && cal.contains(e.target)) {
          // 卡片内部：点开月份/年份列表后，点卡片的其它地方要收起那列表
          // （原生 react-datepicker 的 onClickOutside 行为，用户 2026-11-29：
          // 不点别处再点一次标题，列表就一直是展开的）。标题本身除外 ——
          // pointerdown 先于 click，这里先收掉的话紧接着的 click 会又打开一次，
          // 表现为点了没反应
          if (calMenu && !calMenu.contains(e.target) &&
              !(e.target.closest && e.target.closest(".ssd-range-cal-sel"))) {
            closeCalMenu();
          }
          return;
        }
        if (calMenu && calMenu.contains(e.target)) return;
        if (calBtn && calBtn.contains(e.target)) return;
        closeCal();
      };
      calKeyOff = function (e) {
        if (e.key === "Escape" || e.key === "Esc") {
          e.stopPropagation();
          if (calMenu) { closeCalMenu(); return; }
          closeCal(true);
        }
      };
      document.addEventListener("pointerdown", calDocOff, true);
      document.addEventListener("keydown", calKeyOff, true);
    }

    if (sel.value === "since") {
      // 原生下拉收起来：[▾][日期框][日历] 连成一组（一个 btn-group 的观感）
      sel.classList.add("is-hidden");
      var since = document.createElement("div");
      since.className = "ssd-range-since";
      menuBtn = document.createElement("button");
      menuBtn.type = "button";
      menuBtn.className = (dp ? "" : "btn btn-secondary ") + "ssd-range-open";
      // 图标套一层 span：Refract 用 `:has(> svg:only-child)` 认「纯图标按钮」，
      // 认出来就把四角一律改成主题圆角（!important），三格连体只剩外圈的事就
      // 不成立了。套一层非 svg 子元素后不再命中，回到普通 .btn-secondary 的规则
      menuBtn.innerHTML = '<span class="ssd-range-ico">' + DR_CARET + "</span>";
      menuBtn.title = tc("换发行时间范围", "Change the release range");
      menuBtn.setAttribute("aria-haspopup", "menu");
      menuBtn.setAttribute("aria-expanded", "false");
      menuBtn.setAttribute("aria-label", tc("换发行时间范围", "Change the release range"));
      menuBtn.addEventListener("click", openMenu);

      var date = document.createElement("input");
      date.type = "text";
      date.inputMode = "numeric";
      date.autocomplete = "off";
      date.spellcheck = false;
      // 与旁边的下拉同一套原生类：Stash 没改 .form-control 的白底，只有
      // .btn-secondary.form-control（每页数量那个下拉）是深色
      date.className = (dp ? "" : "btn-secondary form-control ") + "ssd-range-date";
      date.value = sinceNow;
      date.maxLength = 10;
      date.placeholder = "YYYY-MM-DD";
      date.title = tc("从这天起（含当天）", "From this day on, inclusive");
      date.setAttribute("aria-label", tc("起始日期", "Start date"));
      // 打字时逐段补横线，停手 700ms 再生效；失焦或回车立即生效；同一天不重复生效
      var commitTimer = 0;
      var applied = sinceNow;
      var commit = function () {
        clearTimeout(commitTimer);
        var v = date.value;
        if (!drValidDate(v) || v < DR_MIN_DATE) return;
        if (opts.minDate && v < opts.minDate) v = opts.minDate;
        var maxD = localDateStr(new Date());
        if (v > maxD) v = maxD;
        if (v === applied) return;
        applied = v;
        opts.onChange("since", v);
      };
      date.addEventListener("input", function () {
        var digits = String(date.value || "").replace(/\D/g, "").slice(0, 8);
        var out = digits;
        if (digits.length > 6) out = digits.slice(0, 4) + "-" + digits.slice(4, 6) + "-" + digits.slice(6);
        else if (digits.length > 4) out = digits.slice(0, 4) + "-" + digits.slice(4);
        if (out !== date.value) date.value = out;
        clearTimeout(commitTimer);
        commitTimer = setTimeout(commit, 700);
      });
      date.addEventListener("change", function () {
        clearTimeout(commitTimer);
        commitTimer = setTimeout(commit, 700);
      });
      date.addEventListener("blur", commit);
      date.addEventListener("keydown", function (e) {
        if (e.key === "Enter") commit();
      });

      calBtn = document.createElement("button");
      calBtn.type = "button";
      calBtn.className = (dp ? "" : "btn btn-secondary ") + "ssd-range-cal";
      calBtn.innerHTML = '<span class="ssd-range-ico">' + DR_CAL + "</span>";
      calBtn.title = tc("选择日期", "Pick a date");
      calBtn.setAttribute("aria-haspopup", "dialog");
      calBtn.setAttribute("aria-expanded", "false");
      calBtn.setAttribute("aria-label", tc("选择日期", "Pick a date"));
      calBtn.addEventListener("click", openCal);

      since.appendChild(menuBtn);
      since.appendChild(date);
      since.appendChild(calBtn);
      wrap.appendChild(since);
    }
    sel.addEventListener("change", function () { pick(sel.value); });
    return wrap;
  }

  // 本地窗口的起始日：「不限时间（本次）」最优先，其次工具栏的「发行时间」，
  // 再其次设置里的近期窗口
  function tabRecentCut() {
    if (_state.windowRelaxed) return null;
    return tabWindowStart();
  }
  // 工具栏「发行时间」当前对应的窗口起点（未选/非法时 = 设置里的近期窗口）。
  // 「自某日起…」预填的日期就用它：切过去等于窗口没变，不重查源站
  function tabWindowStart() {
    var c = drCutoff(_state.rangeKey, _state.rangeSince);
    return c === undefined ? recentCutoffDate(_state.recentDays) : c;
  }
  // 按热度排时不问 TPDB：它没有热度数据，REST 适配层还会忽略排序、把日期条件
  // 当成起始日按日期返回，混进来只会按日期插队
  function tabSortSkips(box) {
    return _state.sortField === "POPULARITY" && isTPDBBox(box);
  }
  // 当前排序下略过的源的名字（工具栏下的提示与空态说明用）
  function tabSkippedNames() {
    return (_state.queryBoxes || []).filter(tabSortSkips).map(sourceLabel).join(", ");
  }
  // 当前源里试过「按热度排」被拒（不认 POPULARITY）的源名字：用来解释
  // 「为什么现在是按日期」（C 方案）
  function tabNoPopNames() {
    return (_state.queryBoxes || []).filter(function (b) {
      return _state.popUnsupported[b.endpoint];
    }).map(sourceLabel).join(", ");
  }
  // 窗口下界（推给源的 date 条件）。源只认 GREATER_THAN（严格大于），正好落在
  // 起始日当天的场景会被源剔掉，而客户端窗口（rd < cut 才丢）本该保留它们：
  // 推给源时把起始日往前挪一天，客户端再自己裁。
  function windowLowerBound() {
    var cut = tabRecentCut();
    return cut ? drDayBefore(cut) : null;
  }

  // ─── State ────────────────────────────────────────────────────────────────

  var _state = {
    performerId: null,
    performerName: "",
    entityType: "performer",  // "performer" | "studio"（P7 工作室 tab 复用同一条渲染管线）
    localStashIds: {},
    localSceneKeys: {},
    loading: false,
    loadError: "",
    // ── fallback state panel ──
    viewState: "",             // "" | loading | content | empty | net-fail | slow | no-ids | no-box | fatal | no-match
    // 扫描级时间闸（2026-12-09）：这一轮扫描何时开始、是否已撞上限、已取几页
    scanStart: 0,
    scanOverBudget: false,
    scanPages: 0,
    errorKind: "",             // fatal | no-box | no-ids (message lives in loadError)
    loadInitiated: false,      // a load already ran for this performer (no silent re-scan on tab re-entry)
    allBoxes: [],              // every configured stash-box (incl. ones the performer has no ID for)
    performerStashIds: [],     // local performer's stash_ids [{endpoint, stash_id}]
    boxFailed: {},             // endpoint -> failed this round (retried on the next load)
    boxStatus: {},             // endpoint -> { ok:bool, kind:string }
    boxFetched: {},            // endpoint -> scenes fetched this round (loading panel rows)
    boxTruncated: {},          // endpoint -> true when TPDB hit its page cap
    boxSkipped: {},            // endpoint -> 被源删掉/合并、无法解析整数 id 的条目数
    boxByName: {},             // endpoint -> true when the ID failed and we matched by name
    droppedByWindow: 0,        // scenes dropped by the recent/preview window this round
    droppedByMeta: 0,          // scenes with no source ID judged already in the library by title
    windowRelaxed: false,      // "unlimited time range (this session)"
    preferredFallback: false,  // preferred box had no ID → queried the others instead
    preferredBoxLabel: "",     // brand/raw name of the preferred box (notice text)
    cfgRecentDays: 180,        // configured values = restore target
    cfgPreviewDays: 7,
    findOpen: false,           // "find on source" block expanded
    findState: "idle",         // idle | loading | done | empty | fail
    findResults: [],           // [{box, boxName, candidate}]
    findTerm: "",
    findFailures: [],          // [{name, kind}]
    findMessage: "",           // result/notice line shown inside the block
    findExpandedKey: "",       // accordion: row key of the one expanded result
    findImageIdx: 0,           // image index of the expanded result (last viewed = selected)
    findBusyKey: "",           // row key with an in-flight link/overwrite write
    findRowMsg: {},            // row key -> {kind, text} (per-row action feedback)
    editWatching: false,       // waiting for the native edit panel to add a stash_id
    editWatchMissing: false,   // native edit button not found — guidance only
    _editTimer: null,
    modal: null,
    modalLoading: false,
    // pagination
    perPage: 40,
    currentPage: 1,
    sortDir: "DESC",           // DESC | ASC (pushed to box query as direction)
    sortField: "DATE",         // DATE | TITLE | DURATION | PERFORMERS（演员数，源端无对应枚举 → 按 DATE 取回后本地排）
                               // | POPULARITY（stash-box 上匹配过该场景的用户数，源端排序，本地没有这个字段）
    popUnsupported: {},        // endpoint -> true：该源不认 POPULARITY（stash-box 0.9 之前），菜单里不再出现热度
    // 工具栏「发行时间」（K2）：覆盖设置里的近期窗口，见 tabRecentCut。
    // 与「不限时间（本次）」一样是会话内的观看辅助，换演员即复位
    rangeKey: "",              // "" | 7 | 30 | 365 | all | since
    rangeSince: "",
    zoom: 1,                   // card size 0-3 (native SceneCardGrid zoomWidths)
    displayMode: "grid",       // grid | list — seeded from localStorage below
    refocusSearch: false,      // restore search-input focus after re-render
    searchCaret: null,         // caret offset to restore with focus
    recentDays: 180,
    previewDays: 7,
    queryBoxes: [],            // [{name,endpoint,api_key}]
    boxStashIds: {},           // endpoint -> box performer stash_id
    boxCursors: {},            // endpoint -> next page to fetch (1-based)
    boxExhausted: {},          // endpoint -> true
    boxLastSig: {},            // endpoint -> 上一页指纹（判「源没认 page」）
    boxPageSize: 100,          // dynamic per-page for box queries (adjusted by missing density)
    boxFetchedTotal: 0,        // scenes fetched from boxes so far (density denominator)
    boxTotalCount: 0,          // sum of box count fields (approx, includes owned)
    cachedMissing: [],         // fetched + deduped + window-filtered missing scenes
    allLoaded: false,          // all box pages exhausted
    loadingPage: false,        // currently fetching more pages
    searchQuery: "",           // client-side filter text
    // 标签筛选：与 searchQuery 同口径（只筛已拉到的缓存，换演员即复位）。
    // tagUi 记面板的开合/搜索词/滚动位置：工具栏每次整块重绘，靠它把面板原样恢复
    tagRules: null,            // tfNewRules() 的实例，见标签筛选模块
    tagUi: null,               // tfNewUi() 的实例
    // 带标签问源站（K4）：这一轮是拿什么规则问的（""＝没带标签问），和「不带标签时
    // 那一批场景」（面板继续列标签用，否则每选一个标签列表就跟着缩）
    tagLoadSig: "",
    tagUniverse: [],
    boxTagMissing: {},         // endpoint -> [源上缺的「必须有」标签名]，跳过该源的原因
    // 临时查看已忽略（用户 2026-10-30）：只改这一屏看不看，不动忽略记录。
    // 与「不限时间（本次）」同口径 —— 都是 session 内的观看辅助，换人/刷新即复位
    showIgnored: false,
    // K7：按标题认出来「已在库中」的片默认跟已入库一样藏起来；这个是「本次显示」
    // （用来核对认得对不对），换人/刷新即复位
    showInLib: false,
    localPerformerMaps: {},    // endpoint(lower) -> box performer id(lower) -> {id,name,image_path}
  };

  // Persisted display mode (grid | list) — survives tab re-entry
  try {
    if (localStorage.getItem("ssdDisplayMode") === "list") _state.displayMode = "list";
  } catch (e) { /* localStorage unavailable — stay grid */ }

  // ─── URL / page detection ─────────────────────────────────────────────────

  function getPerformerIdFromUrl() {
    var m = window.location.pathname.match(/\/performers?\/(\d+)/);
    if (m) return m[1];
    m = window.location.hash.match(/\/performers?\/(\d+)/);
    return m ? m[1] : null;
  }

  function isPerformerPage() {
    if (!/\/performers?\/\d+/.test(window.location.pathname + window.location.hash)) return false;
    // /performers/1/edit 这类子路由没有 tab 条，不能当详情页去注入 —— 否则
    // 进编辑页会把 _tabInjected 搅乱，返回详情页那一下更容易踩空窗期
    // （用户 2026-11-30）
    return !/\/(edit|update|delete)(\/|$)/.test(window.location.pathname);
  }

  function getStudioIdFromUrl() {
    var m = window.location.pathname.match(/\/studios?\/(\d+)/);
    if (m) return m[1];
    m = window.location.hash.match(/\/studios?\/(\d+)/);
    return m ? m[1] : null;
  }

  function isStudioPage() {
    return /\/studios?\/\d+/.test(window.location.pathname + window.location.hash);
  }

  // ─── Box web URL (origin from GraphQL endpoint) ──────────────────────────

  function boxWebBase(endpoint) {
    try {
      return new URL(endpoint).origin;
    } catch (e) {
      return endpoint.replace(/\/graphql\/?$/, "").replace(/\/+$/, "");
    }
  }

  function boxSceneUrl(endpoint, sceneId) {
    return boxWebBase(endpoint) + "/scenes/" + sceneId;
  }

  // Brand name for a stash-box endpoint (e.g. https://javstash.org/graphql →
  // "JAVStash"). Falls back to `fallback` (box config name) or the host.
  function brandNameForEndpoint(endpoint, fallback) {
    var host = "";
    try { host = new URL(endpoint).host; } catch (e) { host = String(endpoint || ""); }
    // www. 写法也要命中，否则界面上显示的是裸主机名
    var bare = host.replace(/^www\./i, "");
    return BRAND_MAP[host] || BRAND_MAP[bare] || fallback || host;
  }

  // ─── Data loading ─────────────────────────────────────────────────────────

  var PERFORMER_FIELDS = "id name stash_ids { endpoint stash_id }";

  function loadLocalPerformer(performerId) {
    return callGQL(
      "query($id:ID!){findPerformer(id:$id){" + PERFORMER_FIELDS + "}}",
      { id: performerId }
    ).then(function (data) { return data.findPerformer; });
  }

  // P7 工作室 tab：字段结构与演员一致（name + stash_ids），下游 stashIdMap 构建共用
  function loadLocalStudio(studioId) {
    return callGQL(
      "query($id:ID!){findStudio(id:$id){id name stash_ids{endpoint stash_id}}}",
      { id: studioId }
    ).then(function (data) { return data.findStudio; });
  }

  // 按过滤条件收集本地场景键（endpoint:stash_id + code + 标题），演员/工作室共用：
  // 演员传 {performers:{value:[id],...}}，工作室传 {studios:{value:[id],...}}
  function loadLocalSceneKeys(sceneFilter) {
    var keys = {};
    // K7：顺手带上本地场景本身（id/标题/日期/时长），按标题认「已在库中」要用。
    // 不可枚举 —— 所有把 keys 当字典遍历的地方看不见它
    var list = [];
    Object.defineProperty(keys, "__scenes", { value: list, enumerable: false });
    var page = 1, perPage = 200;

    function fetchPage() {
      return callGQL(
        "query($f:FindFilterType!,$sf:SceneFilterType!){findScenes(filter:$f,scene_filter:$sf){count scenes{id code title date files{duration} stash_ids{endpoint stash_id}}}}",
        {
          f: { page: page, per_page: perPage },
          sf: sceneFilter
        }
      ).then(function (data) {
        var result = data.findScenes;
        (result.scenes || []).forEach(function (s) {
          (s.stash_ids || []).forEach(function (sid) {
            if (sid.endpoint && sid.stash_id) {
              keys[sid.endpoint.toLowerCase() + ":" + String(sid.stash_id).toLowerCase()] = true;
            }
          });
          if (s.code) {
            // 番号键始终建好，由 isSceneOwned 按 codeDedupe 决定用不用
            // （开关随时切，索引不必作废）
            keys["code:" + String(s.code).trim().toLowerCase()] = true;
          }
          var dur = 0;
          (s.files || []).forEach(function (f) {
            if (!dur && f && Number(f.duration) > 0) dur = Number(f.duration);
          });
          list.push({
            id: String(s.id),
            title: s.title || "",
            date: s.date || "",
            duration: dur,
          });
        });
        if (page * perPage < result.count) {
          page++;
          return fetchPage();
        }
        return keys;
      });
    }
    return fetchPage();
  }

  // stash-box scene fields — flat images[] array
  // 2026-11-28：列表把 gender / director / production_date 一起带回，弹窗不再单独
  // 打 findScene（每页 +1.7% 体积，实测 416.6→423.8 KB / 100 条）。之前弹窗要等
  // 详情回来才给演员名上色，就是这个字段差造成的。
  // 2026-12-02：演员只带 id / name / gender，**不再带 images**。源的 performers
  // images 回的是这个演员的全部头像（人均 10 张、最多 59 张，实测占 latest 响应
  // 体约七成），而卡片只用第一张；`images` 又不接受 first / per_page / page /
  // filter，没有单数 image 字段 —— 体积只能从查询里拿掉，用到头像的两处另外取：
  // 场景弹窗点演员名（与年龄/国籍同一次查询）和「共同出演」（一条别名查询）。
  var BOX_SCENE_FIELDS =
    "id title code details release_date production_date duration director " +
    "urls { url site { name } } " +
    "studio { id name } " +
    "performers { as performer { id name gender } } " +
    "tags { id name } " +
    "images { url }";

  // 发现 tab 单页查询的等待上限（2026-12-10 业主收紧 20s→15s）：全局默认 15s 是给
  // 轻量查询用的，这一条要回一页带演员头像的场景（约 480KB）。业主口径：单演员查询
  // 设计时实测不超过 10s，15s 已留余量；而且这里是「单次尝试」的上限，超时后还会
  // 在 45s 预算内退避重试一次，所以真实单页最坏 ≈15s+1.5s+15s。
  var BOX_PAGE_TIMEOUT_MS = 15000;

  // 发现 tab 的翻页硬上限，与发现页 BOX_MAX_PAGES 同口径。正常源靠 count 就会停，
  // 这层是兜「count 不可信、页页还不重复」的情况 —— 没有它时实测一个每页都回同一批
  // 的源，14s 内发了 47 次请求仍不停。
  var TAB_MAX_PAGES = 50;

  // 一次扫描的总预算（2026-12-09，论坛 #73；2026-12-10 业主收紧到 45s）：
  // 单页有 15s 超时、单次调用有 45s 预算（含重试），但页数是 50 —— 源「慢但活着」
  // 时每页都能成功、只是慢，翻到十几页就是几分钟，界面只有一个不确定进度条，
  // 一个错都报不出来。判断点放在「发下一页之前」：正在飞的那页一定让它跑完，
  // 最坏 ≈45s + 单页 15s。页数上限保持 50：TPDB 场景端点的 per_page 已被源站压到 25
  // （发现页和 tab 走同一个 tpdbScenePerPage），1000 条要 40 页，砍页数会直接截断高产演员。
  var SCAN_BUDGET_MS = 45000;

  // 每页个数：工具栏下拉的选项，也是 10 分钟快照还原时的合法性校验
  var PAGE_SIZE_OPTS = [20, 40, 80];

  // 源端的排序字段。「演员数」在 SceneQueryInput.SortEnum 里没有对应项（只有
  // DATE/TITLE/DURATION/CREATED_AT/…），所以按 DATE 把窗口内全集取回后本地重排：
  // 窗口已推到源端，一页通常就是全集。也因此它和 DATE 一样能按日期判「翻出窗口了」。
  // 「热度」反过来：本地手上没有这个数，只能让源端排（POPULARITY 原样下发）。
  function serverSortField() {
    var f = _state.sortField || "DATE";
    return f === "PERFORMERS" ? "DATE" : f;
  }

  // 源不认 POPULARITY（stash-box 0.9 之前）：GraphQL 校验错误里会带这个字段名。
  // 只认这一种；HTTP 400/422 不带字段名时分不清是热度还是别的参数错，不猜。
  function isNoPopularityError(e) {
    return !!e && e.ssdKind === "graphql" && /POPULARITY/.test(String(e.message || ""));
  }

  // Fetch ONE page from a stash-box (lazy loading — never pulls all 1000+ scenes).
  // 每页 100 条（约 480KB；TPDB 场景端点会被夹到学到的上限，现 25）：缺失率低的库一页就能填满一屏，少一次往返；
  // 单次超时/断连由 callBoxGQL 的重试兜住。页大小按实测缺失密度自适应（20–100）。
  function fetchBoxPage(box, stashId, pageNum) {
    var boxPerPage = _state.boxPageSize;
    var input = Object.assign(
      // P7：工作室 tab 按 studios INCLUDES 查（stash-box 层级匹配含母厂牌）
      _state.entityType === "studio"
        ? { studios: { value: [stashId], modifier: "INCLUDES" } }
        : { performers: { value: [stashId], modifier: "INCLUDES" } },
      {
        sort: serverSortField(),
        direction: _state.sortDir,
        page: pageNum,
        per_page: boxPerPage,
      }
    );
    // 时间窗口下界推到源端：源只回窗口内的条目，通常一页取完，count 也是窗口内
    // 的总数。留给客户端过滤的话，源上按日期排的 1500 多条得翻十几页才凑满一屏。
    var lo = windowLowerBound();
    if (lo) input.date = { value: lo, modifier: "GREATER_THAN" };
    // 带标签问源站（K4）：crit 在进限流器之前算好（查标签 id 也是请求，但走
    // 独立的 searchTag，不吃场景查询的并发通道）
    return tagCriterion(box).then(function (tagq) {
      if (tagq.skip) {
        return { scenes: [], count: 0, perPage: boxPerPage, hasMore: false, sig: "", tagSkip: tagq.missing || [] };
      }
      if (tagq.crit) input.tags = tagq.crit;
      return _boxRateLimiter.submit(function () {
        // TPDB 的 queryScenes 恒返回空（服务端故障），内部自动改走 REST
        return callBoxSceneList(box, input, BOX_PAGE_TIMEOUT_MS);
      }).then(function (result) {
        // null = 该批失败（tpdbSinceScenes 不再把失败装成空页）：抛出去走源失败态，
        // 别渲染成「这个演员没新片」，更别写进 12h 缓存（2026-12-09）
        if (!result) throw ssdError("blocked", "scene batch failed");
        if (!result.scenes) {
          return { scenes: [], count: 0, perPage: boxPerPage, hasMore: false, sig: "" };
        }
        // 顺手把场景里的标签 id 记进词典：下次同一个标签不必再 searchTag
        if (!isTPDBBox(box)) tagIdsRemember(box.endpoint, result.scenes);
        var items = result.scenes.map(function (sc) {
          return {
            box: box,
            boxName: brandNameForEndpoint(box.endpoint, box.name || box.endpoint),
            endpoint: box.endpoint,
            scene: sc,
            images: (sc.images || []).map(function (img) { return { url: img.url, type: "image" }; }),
          };
        });
        var len = items.length;
        return {
          scenes: items,
          count: result.count || 0,
          perPage: boxPerPage,
          // queryScenes 不返回 hasMore，只有 TPDB 的 meta 有真值 —— 其余留 null，
          // 交给调用方用 count 判，别再拿「本页有没有回满」猜。
          hasMore: result.hasMore == null ? null : !!result.hasMore,
          // 整页指纹：源无视 page 参数时每页都一样，用来判死循环
          sig: len ? (items[0].scene.id + "|" + items[len - 1].scene.id + "|" + len) : "",
          truncated: !!result.truncated,
          skipped: result.skipped || [],
        };
      });
    });
  }

  // 场景内演员数：performers 元素可能是 {performer} 也可能是裸演员对象，
  // 按「有主体」计数（空占位不算），0 人场景排序时恒沉底
  function perfCount(sc) {
    var list = (sc && sc.performers) || [];
    var n = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && (p.performer || p.name)) n++;
    }
    return n;
  }

  // Re-sort the local cache by the current sort field + direction
  function sortCachedMissing() {
    var field = _state.sortField || "DATE";
    // 热度只有源端有，重排会把源给的顺序打乱成日期序 —— 保持原样
    if (field === "POPULARITY") return;
    var sign = _state.sortDir === "ASC" ? 1 : -1;
    function key(it) {
      var sc = it.scene || {};
      if (field === "TITLE") return sc.title || sc.code || "";
      if (field === "DURATION") return sc.duration || 0;
      if (field === "PERFORMERS") return perfCount(sc);
      return sc.release_date || "";
    }
    _state.cachedMissing.sort(function (a, b) {
      var ka = key(a), kb = key(b);
      // 空值恒沉底，与方向无关（倒序时不该把没日期的顶到最前）
      var ea = ka === "" || ka === 0, eb = kb === "" || kb === 0;
      if (ea && eb) return 0;
      if (ea) return 1;
      if (eb) return -1;
      if (typeof ka === "number" && typeof kb === "number") return (ka - kb) * sign;
      return ka.localeCompare(kb) * sign;
    });
  }

  // True when the boundary date on a fetched box page already lies outside
  // the recent/preview window. Only meaningful while pages arrive in date order
  // (DATE, and PERFORMERS which is fetched as DATE): with TITLE/DURATION the
  // page is not date-ordered, so the boundary says nothing about the next page.
  function boxPageOutOfWindow(scenes) {
    if (serverSortField() !== "DATE") return false;
    var recentCut = tabRecentCut();
    var previewCut = previewCutoffDate(_state.previewDays);
    for (var i = scenes.length - 1; i >= 0; i--) {
      var rd = scenes[i].scene.release_date;
      if (!rd) continue;
      if (_state.sortDir === "ASC") return !!previewCut && rd > previewCut;
      return !!recentCut && rd < recentCut;
    }
    return false;
  }

  // Fetch more box pages until cachedMissing covers up to `needed` items, or all boxes exhausted.
  // Returns the (possibly extended) cachedMissing array.
  function ensureMissingLoaded(needed) {
    if (_state.allLoaded || _state.cachedMissing.length >= needed) {
      return Promise.resolve(_state.cachedMissing);
    }
    // 扫描级时间闸：到点按「已经取到的就这些」收尾。放在 loadingPage 判断之前 ——
    // 递归进来时若还在等上一页，也照样由这一闸结束这次扫描。
    if (_state.scanStart && Date.now() - _state.scanStart > SCAN_BUDGET_MS) {
      _state.scanOverBudget = true;
      _state.allLoaded = true;
      _state.loadingPage = false;
      console.warn("[SSD] scan budget hit:", (Date.now() - _state.scanStart) + "ms",
        "pages=" + (_state.scanPages || 0), "found=" + _state.cachedMissing.length);
      return Promise.resolve(_state.cachedMissing);
    }
    if (_state.loadingPage) {
      // wait for in-flight load, then retry
      return new Promise(function (resolve) {
        var check = setInterval(function () {
          if (!_state.loadingPage) {
            clearInterval(check);
            resolve(ensureMissingLoaded(needed));
          }
        }, 100);
      });
    }
    _state.loadingPage = true;

    // A source that failed this round pauses too — otherwise a dead box would
    // be retried on every recursive call.  The next load (retry button / window
    // change / tab re-entry) clears the flag and queries it again.
    var activeBoxes = _state.queryBoxes.filter(function (b) {
      // 按热度排时跳过 TPDB：它没有热度数据，REST 适配层还会忽略排序
      if (tabSortSkips(b)) return false;
      return !_state.boxExhausted[b.endpoint] && !_state.boxFailed[b.endpoint];
    });

    if (activeBoxes.length === 0) {
      // 这个演员只有 TPDB 编号：热度排不了，所有源都被跳过 → 自动改回按日期，
      // 否则这张表永远空着，看不出是被排序挡的（灰块里会写原因）
      // 这个演员只有 TPDB 编号：热度排不了，所有源都被跳过 → 一页都还没取时
      // 自动改回按日期，否则这张表永远空着，看不出是被排序挡的（灰块写原因）。
      // 已经取过页（说明别的源给过结果、只是都被过滤/到底了）就不再翻：
      // 那等于把排好的热度序整表作废。
      if (_state.sortField === "POPULARITY" && _state.boxFetchedTotal === 0 &&
          (_state.queryBoxes || []).some(tabSortSkips)) {
        _state.sortField = "DATE";
        _state.sortDir = "DESC";
        resetBoxCache();
        _state.loadingPage = false;
        return ensureMissingLoaded(needed);
      }
      _state.allLoaded = true;
      _state.loadingPage = false;
      return Promise.resolve(_state.cachedMissing);
    }

    // Fetch one page from each non-exhausted box in parallel
    _state.scanPages = (_state.scanPages || 0) + 1;
    return Promise.all(activeBoxes.map(function (b) {
      var sid = _state.boxStashIds[b.endpoint];
      var pageNum = _state.boxCursors[b.endpoint] || 1;
      return fetchBoxPage(b, sid, pageNum).then(function (result) {
        _state.boxCursors[b.endpoint] = pageNum + 1;
        delete _state.boxFailed[b.endpoint];
        _state.boxStatus[b.endpoint] = { ok: true };
        // K4：源上没有这个「必须有」的标签 → 这个源这一轮什么都给不了。
        // 记下来画提示（静默跳过看起来就像「这个演员没片」）
        if (result.tagSkip && result.tagSkip.length) {
          _state.boxTagMissing[b.endpoint] = result.tagSkip.slice();
          _state.boxExhausted[b.endpoint] = true;
          return result.scenes;
        }
        var fetched = (_state.boxFetched[b.endpoint] || 0) + result.scenes.length;
        _state.boxFetched[b.endpoint] = fetched;
        if (result.truncated) _state.boxTruncated[b.endpoint] = true;
        if (result.skipped && result.skipped.length) {
          // 累加：多页各自的跳过名单不重复
          var prev = _state.boxSkipped[b.endpoint] || [];
          result.skipped.forEach(function (u) {
            if (prev.indexOf(u) < 0) prev.push(u);
          });
          _state.boxSkipped[b.endpoint] = prev;
        }
        // 判到底，按可靠性从高到低：
        // 1) 整页与上一页完全相同 → 源没认 page 参数（或一直回同一批），再翻也没用
        // 2) TPDB 的 meta 直接给了「有没有下一页」
        // 3) 空页
        // 4) 已取满 count —— count 与 scenes 同在一个响应里，比「回没回满」可靠
        // 5) 没有 count 时才退回旧的「没回满即到底」推断
        // 6) 窗口早停：本页边界日期已越过窗口，后面几页只会更早
        // 7) 页数硬上限
        var sig = result.sig || "";
        var left = result.count > 0 ? result.count - fetched : -1;
        if (sig && sig === (_state.boxLastSig[b.endpoint] || "")) _state.boxExhausted[b.endpoint] = true;
        else if (result.hasMore === false) _state.boxExhausted[b.endpoint] = true;
        else if (!result.scenes.length) _state.boxExhausted[b.endpoint] = true;
        else if (left === 0) _state.boxExhausted[b.endpoint] = true;
        else if (left < 0 && result.scenes.length < (result.perPage || 1)) _state.boxExhausted[b.endpoint] = true;
        else if (boxPageOutOfWindow(result.scenes)) _state.boxExhausted[b.endpoint] = true;
        else if (pageNum >= TAB_MAX_PAGES) {
          _state.boxExhausted[b.endpoint] = true;
          _state.boxTruncated[b.endpoint] = true;
        }
        _state.boxLastSig[b.endpoint] = sig;
        if (result.count && !_state.boxTotalCount) _state.boxTotalCount = result.count;
        return result.scenes;
      }).catch(function (e) {
        var kind = (e && e.ssdKind) || "unknown";
        console.warn("[SSD] Box page failed for", b.name, kind, (e && e.message) || "");
        // 这个源不认热度排序：记下来，去掉已取到的页后整表按日期重来
        if (isNoPopularityError(e)) _state.popUnsupported[b.endpoint] = true;
        // Record the failure for the state panel instead of silently showing
        // an empty tab ("looks frozen" if the performer has no linked DB)
        _state.boxFailed[b.endpoint] = true;
        _state.boxStatus[b.endpoint] = { ok: false, kind: kind };
        return [];
      });
    })).then(function (pageResults) {
      // 有源不认热度：已取到的这几页是热度序，混进日期序没法用，整表作废重来。
      // 先把 loadingPage 放掉，否则递归进去会卡在「等这一轮结束」。
      if (_state.sortField === "POPULARITY" && _state.queryBoxes.some(function (b) {
        return _state.popUnsupported[b.endpoint];
      })) {
        _state.loadingPage = false;
        _state.sortField = "DATE";
        resetBoxCache();
        // C 方案（用户 2026-11-26）：不弹 toast，改由工具栏下常驻一块灰色提示
        // 「StashDB 版本较旧 · 已按日期」，提示按 popUnsupported 在渲染时画
        return ensureMissingLoaded(needed);
      }
      var newItems = [];
      // 按热度排时结果没有日期序，多源直接 concat 会让第一个源的整页占满前几屏
      // （另一个源的更热条目排在它后面）。按「名次轮转」交错：第 1 名、第 1 名、
      // 第 2 名、第 2 名… 与人工看榜的顺序一致
      if (_state.sortField === "POPULARITY" && pageResults.length > 1) {
        var maxLen = 0;
        pageResults.forEach(function (l) { if (l.length > maxLen) maxLen = l.length; });
        for (var i = 0; i < maxLen; i++) {
          for (var j = 0; j < pageResults.length; j++) {
            if (pageResults[j][i]) newItems.push(pageResults[j][i]);
          }
        }
      } else {
        pageResults.forEach(function (list) { newItems = newItems.concat(list); });
      }

      // Filter owned + window. Scenes dropped by the window are counted so the
      // empty panel can offer "unlimited time range (this session)" instead of
      // pretending there is nothing left on the source.
      // 按热度排时窗口由源端过滤，本地数不到被滤掉几个（droppedNow 恒 0）
      var recentCut = tabRecentCut();
      var previewCut = previewCutoffDate(_state.previewDays);
      var droppedNow = 0;
      var metaNow = 0;
      var filtered = newItems.filter(function (item) {
        var m = localMatch(item);
        if (m === MATCH_ID || m === MATCH_CODE) return false;
        // K7：按标题认出来的「已在库中」留在缓存里（列表默认不显示，但
        // 「显示」能把它们放出来核对，卡片上带「在库中」+「加编号」）
        if (m === MATCH_META) metaNow++;
        var rd = item.scene.release_date;
        if (!rd) return true;
        if (recentCut && rd < recentCut) { droppedNow++; return false; }
        if (previewCut && rd > previewCut) { droppedNow++; return false; }
        return true;
      });
      _state.droppedByWindow += droppedNow;
      _state.droppedByMeta += metaNow;

      // Dedup by code (merge with existing cache)
      var seenCodes = {};
      _state.cachedMissing.forEach(function (item) {
        var c = (item.scene.code || "").trim().toLowerCase();
        if (c) seenCodes[c] = true;
      });
      filtered.forEach(function (item) {
        var c = (item.scene.code || "").trim().toLowerCase();
        if (c) {
          if (seenCodes[c]) return;
          seenCodes[c] = true;
        }
        _state.cachedMissing.push(item);
      });

      // Re-sort cache by release_date (current direction)
      sortCachedMissing();

      // Adapt the box page size to the missing density (cachedMissing / fetched):
      // - low density (mostly owned/filtered out) → grow toward the box max so
      //   each round still yields enough missing scenes
      // - high density → size the page to the expected need; also regrows after
      //   a previous shrink once the remaining need increases again
      _state.boxFetchedTotal += newItems.length;
      var density = _state.cachedMissing.length / Math.max(1, _state.boxFetchedTotal);
      var remaining = needed - _state.cachedMissing.length;
      if (density <= 0.25) {
        _state.boxPageSize = Math.min(100, _state.boxPageSize * 2);
      } else {
        var target = Math.max(20, Math.min(100, Math.ceil(remaining / density)));
        if (target > _state.boxPageSize) {
          _state.boxPageSize = Math.min(target, _state.boxPageSize * 2);
        } else if (target < _state.boxPageSize) {
          _state.boxPageSize = target;
        }
      }

      var anyActive = _state.queryBoxes.some(function (b) {
        if (tabSortSkips(b)) return false;
        return !_state.boxExhausted[b.endpoint] && !_state.boxFailed[b.endpoint];
      });
      if (!anyActive) _state.allLoaded = true;

      _state.loadingPage = false;

      if (_state.cachedMissing.length < needed && !_state.allLoaded) {
        return ensureMissingLoaded(needed);
      }
      return _state.cachedMissing;
    });
  }

  // 2026-11-28：弹窗原先靠这条 findScene 补 director / production_date / gender，
  // 所以要「等几秒演员名才变色」。列表字段补齐后（BOX_SCENE_FIELDS）这条整块删掉，
  // 弹窗只吃列表数据，也就没有详情缓存这一层了。

  // ── 「在库中」判定（K7 升级）────────────────────────────────────────────
  // 编号（stash_ids / 番号）对不上但片子其实已经在库里的情况：本地那份是从别处
  // 抓的（甚至没写过源端 id）。按标题认，规则比「标题全等 + 时长 ±60s」宽一档：
  //   1. 两边标题先把演员名去掉（「Jane Doe」这种只写名字的标题，否则会整词
  //      出现在这位演员每一部的标题里，等于全命中）
  //   2. 归一化（小写、& → and、标点全部折成空格）
  //   3. 完全相同 → 命中；几乎相同（一个标题整词包含另一个，或词重合 ≥60%）
  //      要求时长差 ≤90s 或发行日差 ≤14 天；含数字的词不同（Part 2 / Part 3、
  //      E10 / E11）一律不算
  //   4. 去掉名字后什么都不剩（纯演员名标题）→ 要时长和日期**都**接近才算
  // 只在演员/工作室详情页的 tab 里做：那里的本地场景本来就按演员/工作室过滤过，
  // 查询顺手多带 title/date/duration，不是全库扫描。发现页不做场景级判定。
  function lmNorm(t) {
    return String(t || "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
  function lmNoNames(t, names) {
    var s = " " + t + " ";
    (names || []).forEach(function (n) {
      n = lmNorm(n);
      if (n) s = s.split(" " + n + " ").join(" ");
    });
    return s.replace(/ +/g, " ").trim();
  }
  // "exact" / "near" / "weak"（两边去掉名字后都空、原文相同）/ ""
  function lmTitleHow(a, b, names) {
    var x0 = lmNorm(a), y0 = lmNorm(b);
    if (!x0 || !y0) return "";
    var x = lmNoNames(x0, names), y = lmNoNames(y0, names);
    if (!x || !y) return !x && !y && x0 === y0 ? "weak" : "";
    if (x === y) return "exact";
    var wx = x.split(" "), wy = y.split(" ");
    var inX = {}, inY = {};
    wx.forEach(function (w) { inX[w] = 1; });
    wy.forEach(function (w) { inY[w] = 1; });
    var differ = Object.keys(inX).filter(function (w) { return !inY[w]; })
      .concat(Object.keys(inY).filter(function (w) { return !inX[w]; }));
    if (differ.some(function (w) { return /\d/.test(w); })) return "";  // Part 2 / Part 3
    if (Math.min(x.length, y.length) >= 8 &&
        ((" " + x + " ").indexOf(" " + y + " ") >= 0 || (" " + y + " ").indexOf(" " + x + " ") >= 0)) return "near";
    var all = Object.keys(Object.assign({}, inX, inY)).length;
    var both = Object.keys(inX).filter(function (w) { return inY[w]; }).length;
    return all >= 3 && both / all >= 0.6 ? "near" : "";
  }
  function lmDays(a, b) {
    var x = Date.parse(String(a || "").slice(0, 10)), y = Date.parse(String(b || "").slice(0, 10));
    return isNaN(x) || isNaN(y) ? Infinity : Math.abs(x - y) / 86400000;
  }
  // 本地场景列表里最匹配的一条（找不到返回 null）
  function lmByTitle(sc, local) {
    if (!sc || !sc.title || !local || !local.length) return null;
    var near = null;
    var names = (sc.performers || []).map(function (p) {
      return ((p && p.performer) || p || {}).name;
    }).filter(Boolean);
    for (var i = 0; i < local.length; i++) {
      var l = local[i], how = lmTitleHow(sc.title, l.title, names);
      if (!how) continue;
      var durOk = !!(sc.duration && l.duration && Math.abs(sc.duration - l.duration) <= 90);
      var dayOk = lmDays(sc.release_date, l.date) <= 14;
      if (how === "exact") return l;
      if (near) continue;
      if (how === "near" && (durOk || dayOk)) near = l;
      else if (how === "weak" && durOk && dayOk) near = l;  // 纯演员名标题：时长和日期都要接近
    }
    return near;
  }

  // 兼容旧入口：返回库里那条的 id（找不到返回 ""）
  function titleInLibrary(sc, keys) {
    var l = lmByTitle(sc, (keys || _state.localSceneKeys).__scenes || []);
    return l ? l.id : "";
  }

  var MATCH_NONE = 0, MATCH_ID = 1, MATCH_CODE = 2, MATCH_META = 3;

  // 命中来源要分开记：只有 MATCH_META 是「编号对不上、靠标题认出来的」，
  // 那部分数量进提示（其余本来就不显示）。
  function localMatch(item, keys) {
    var sc = item.scene || {};
    var owned = keys || _state.localSceneKeys;
    if (owned[item.endpoint.toLowerCase() + ":" + String(sc.id).toLowerCase()]) return MATCH_ID;
    // 番号键只在 codeDedupe 打开时参与比较；索引里始终留着 code 键，
    // 这样切换开关不必重建缓存（见 loadLocalSceneKeys）
    if (sc.code && codeDedupeOn() && owned["code:" + String(sc.code).trim().toLowerCase()]) {
      return MATCH_CODE;
    }
    var lid = titleInLibrary(sc, owned);
    if (lid) {
      // K7：记住库里那条的 id，卡片/行上的「在库中」要能点开它
      item.inLib = { id: lid, how: "title" };
      return MATCH_META;
    }
    return MATCH_NONE;
  }

  function isSceneOwned(item, keys) {
    return localMatch(item, keys) !== MATCH_NONE;
  }

  // ── 「在库中」的交互（K7）────────────────────────────────────────────────
  // 卡片 / 行上的「在库中」是个链接：点开库里那条。已知 id 时直接去；不知道时
  // 先按这个源的编号找，再按番号找。「加编号」把这个源的编号写到库里那条上
  // （其它源的编号留着），下次按编号就认得，这张卡不再出现。
  function openLocalCopy(item, label) {
    if (item.inLib && item.inLib.id) {
      window.location.assign(appUrl("/scenes/" + encodeURIComponent(item.inLib.id)));
      return Promise.resolve(item.inLib.id);
    }
    var sc = item.scene || {};
    var ep = item.endpoint || (item.box && item.box.endpoint);
    if (!ep) return Promise.resolve("");
    var q = "query($sf:SceneFilterType){findScenes(filter:{per_page:1},scene_filter:$sf){scenes{id}}}";
    var first = function (d) {
      var x = ((d || {}).findScenes || {}).scenes || [];
      return x.length ? String(x[0].id) : "";
    };
    return callGQL(q, { sf: { stash_id_endpoint: { endpoint: ep, stash_id: String(sc.id), modifier: "EQUALS" } } })
      .then(first)
      .then(function (id) {
        if (id || !sc.code) return id;
        return callGQL(q, { sf: { code: { value: String(sc.code), modifier: "EQUALS" } } }).then(first);
      })
      .then(function (id) {
        if (id) {
          window.location.assign(appUrl("/scenes/" + encodeURIComponent(id)));
          return id;
        }
        if (label) label.title = tc("库里没找到这部片", "Couldn't find it in your library");
        return "";
      }, function (e) {
        console.warn("[SSD] open copy", (e && e.message) || e);
        return "";
      });
  }
  // 「在库中」标签当按钮用：点它开库里那条，不冒泡去开场景弹窗
  function ownedLabelClick(label, item) {
    label.classList.add("ssd-owned-link");
    label.setAttribute("role", "link");
    label.tabIndex = 0;
    var go = function (e) {
      e.preventDefault();
      e.stopPropagation();
      openLocalCopy(item, label);
    };
    label.addEventListener("click", go);
    label.addEventListener("keydown", function (e) {
      if (e.key === "Enter") go(e);
    });
  }
  // 写编号：库里那条已有别的源编号，这里只补这一条的（每源一个）
  function libraryAddId(item) {
    var lid = item.inLib && item.inLib.id;
    if (!lid) return Promise.reject(new Error("no scene"));
    var ep = String(item.endpoint || (item.box && item.box.endpoint) || "").toLowerCase();
    if (!ep) return Promise.reject(new Error("no endpoint"));
    return callGQL("query($id:ID!){findScene(id:$id){id stash_ids{endpoint stash_id}}}", { id: lid }).then(function (d) {
      var sc = d && d.findScene;
      if (!sc) throw new Error("scene " + lid + " not found");
      var ids = (sc.stash_ids || []).map(function (x) { return { endpoint: x.endpoint, stash_id: x.stash_id }; });
      var had = ids.some(function (x) {
        return String(x.endpoint).toLowerCase() === ep && String(x.stash_id) === String(item.scene.id);
      });
      if (!had) {
        ids = ids.filter(function (x) { return String(x.endpoint).toLowerCase() !== ep; });  // 每源只留一个
        ids.push({ endpoint: item.endpoint || (item.box && item.box.endpoint), stash_id: String(item.scene.id) });
      }
      return callGQL("mutation($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}", { input: { id: lid, stash_ids: ids } });
    }).then(function () {
      if (_state.localSceneKeys) {
        _state.localSceneKeys[ep + ":" + String(item.scene.id).toLowerCase()] = true;
      }
    });
  }
  // 卡片：左上角「在库中」（可点开）＋ 详情行下面「加编号」按钮（TPDB 不给：
  // 它的 REST 编号不是 stash-box 用的那个）
  function decorateInLibCard(card, item) {
    if (!item.inLib) return;
    var vs = card.querySelector(".video-section");
    if (vs && !card.querySelector(".ssd-overlay-owned")) {
      var lab = document.createElement("span");
      lab.className = "ssd-overlay-owned";
      lab.textContent = tc("在库中", "In library");
      lab.title = tc("库里有这部片（按标题认出来的，没有这个源的编号）。点开它",
        "In your library (same title, without this source's ID). Click to open it");
      lab.setAttribute("data-local-scene", item.inLib.id || "");
      ownedLabelClick(lab, item);
      vs.insertBefore(lab, vs.firstChild);
    }
    var det = card.querySelector(".scene-card__details");
    if (!det || !item.endpoint || isTPDBBox({ endpoint: item.endpoint })) return;
    if (card.querySelector(".ssd-inlib-add")) return;
    var addId = document.createElement("button");
    addId.type = "button";
    addId.className = "btn btn-secondary btn-sm ssd-inlib-add";
    var boxLabel = item.boxName || "stash-box";
    addId.textContent = tc("把 " + boxLabel + " 编号加到库里的片", "Add " + boxLabel + " ID to your copy");
    addId.title = tc("下次按编号直接认出来，这张卡就不再出现", "Next time it is matched by ID and this card goes away");
    addId.addEventListener("click", function (e) {
      e.stopPropagation();
      addId.disabled = true;
      addId.textContent = tc("正在加…", "Adding…");
      libraryAddId(item).then(function () {
        addId.textContent = tc("已加上 ✓", "ID added ✓");
        card.classList.add("ssd-inlib-done");
      }, function (err) {
        addId.disabled = false;
        addId.textContent = tc("失败，再试", "Failed, try again");
        console.warn("[SSD] add ID", (err && err.message) || err);
      });
    });
    det.parentNode.insertBefore(addId, det.nextSibling);
  }
  // 列表行：标题下那行徽章最前面加「在库中」（同样可点开）
  function decorateInLibRow(tr, item) {
    if (!item.inLib) return;
    var td = tr.querySelector(".title-data");
    if (!td || td.querySelector(".ssd-row-owned")) return;
    var line = td.querySelector(".ssd-row-badges");
    if (!line) {
      line = document.createElement("div");
      line.className = "ssd-row-badges";
      td.appendChild(line);
    }
    var lab = document.createElement("span");
    lab.className = "ssd-row-owned";
    lab.textContent = tc("在库中", "In library");
    lab.title = tc("库里有这部片（按标题认出来的，没有这个源的编号）。点开它",
      "In your library (same title, without this source's ID). Click to open it");
    lab.setAttribute("data-local-scene", item.inLib.id || "");
    ownedLabelClick(lab, item);
    line.insertBefore(lab, line.firstChild);
  }

  // ─── 发现 tab 的会话内快照（10 分钟）──────────────────────────────────────
  // 离开演员/工作室页会走 resetPerformerState，以前必然把多源结果整个丢掉，
  // 回到同一位又得从头扫一遍。这里留一份最近结果：命中就先画出来，再用当轮
  // 查到的本地 key / 设置校验一次（通过就收工，不再碰源）。
  // 只留最近 1 位 —— cachedMissing 里是完整 scene 对象，存多份不划算。
  var TAB_SNAP_TTL_MS = 10 * 60 * 1000;
  var _tabSnap = null;

  function tabSnapSrcKey(boxes) {
    return (boxes || []).map(function (b) { return b.endpoint.toLowerCase(); }).sort().join(",");
  }

  // 保存时机：resetPerformerState 清空之前。空结果与错误态不存 —— 那种情况
  // 回来重扫一次反而更实在。
  function saveTabSnapshot() {
    if (!_state.performerId || !_state.loadInitiated) return;
    // 加载中被切走：手上的只是半截结果，存下来会让下次少几条
    if (_state.loading || !_state.cachedMissing.length) return;
    _tabSnap = {
      at: Date.now(),
      id: String(_state.performerId),
      entityType: _state.entityType,
      recentDays: _state.cfgRecentDays,
      previewDays: _state.cfgPreviewDays,
      srcs: tabSnapSrcKey(_state.queryBoxes),
      data: {
        performerName: _state.performerName,
        performerStashIds: _state.performerStashIds,
        localStashIds: _state.localStashIds,
        cachedMissing: _state.cachedMissing,
        allLoaded: _state.allLoaded,
        boxCursors: _state.boxCursors,
        boxExhausted: _state.boxExhausted,
        boxStatus: _state.boxStatus,
        boxFetchedTotal: _state.boxFetchedTotal,
        boxTotalCount: _state.boxTotalCount,
        droppedByWindow: _state.droppedByWindow,
        queryBoxes: _state.queryBoxes,
        boxStashIds: _state.boxStashIds,
        currentPage: _state.currentPage,
        perPage: _state.perPage,
        sortDir: _state.sortDir,
        sortField: _state.sortField,
        preferredFallback: _state.preferredFallback,
        preferredBoxLabel: _state.preferredBoxLabel,
      },
    };
  }

  function applyTabSnapshot(performerId) {
    var s = _tabSnap;
    if (!s || s.id !== String(performerId)) return false;
    if (s.entityType !== _state.entityType) return false;
    if (Date.now() - s.at > TAB_SNAP_TTL_MS) return false;
    var d = s.data;
    _state.performerName = d.performerName;
    _state.performerStashIds = d.performerStashIds;
    _state.localStashIds = d.localStashIds;
    _state.cachedMissing = d.cachedMissing;
    _state.allLoaded = d.allLoaded;
    _state.boxCursors = d.boxCursors;
    _state.boxExhausted = d.boxExhausted;
    _state.boxStatus = d.boxStatus;
    _state.boxFetchedTotal = d.boxFetchedTotal;
    _state.boxTotalCount = d.boxTotalCount;
    _state.droppedByWindow = d.droppedByWindow;
    _state.queryBoxes = d.queryBoxes;
    _state.boxStashIds = d.boxStashIds;
    _state.currentPage = d.currentPage;
    // 每页个数与 currentPage 是一对：只还原页码会让回到这一位时页码落在空页上
    if (PAGE_SIZE_OPTS.indexOf(d.perPage) >= 0) _state.perPage = d.perPage;
    _state.sortDir = d.sortDir;
    _state.sortField = d.sortField || "DATE";
    _state.preferredFallback = d.preferredFallback;
    _state.preferredBoxLabel = d.preferredBoxLabel;
    _state.loading = false;
    _state.loadInitiated = true;
    _state.viewState = computeResultViewState();
    // 选择集不跨页面：key 对不上，留着重开就是一个幽灵「已选 N」
    _tabSel.on = false;
    _tabSel.keys = {};
    _tabSel.items = [];
    _tabSel.prog = "";
    renderTabContent();
    return true;
  }

  // 设置与源集合都跟快照一致才算数；本地在库的变化由调用方重新过滤
  function tabSnapshotValid(queryBoxes) {
    var s = _tabSnap;
    if (!s) return false;
    return s.recentDays === _state.cfgRecentDays &&
      s.previewDays === _state.cfgPreviewDays &&
      s.srcs === tabSnapSrcKey(queryBoxes);
  }

  // 完整重扫的前置：清掉上一轮累积（源游标、统计、选择集），并立刻画 loading 帧。
  // 换人 / 重扫时上一页的选择集与条目都不再有意义，留着只会让「已选 N」清不掉。
  // 每「一轮扫描」都重置时间闸：beginScan / 改排序 / 改发行时间 都算新的一轮。
  function startScanClock() {
    _state.scanStart = Date.now();
    _state.scanOverBudget = false;
    _state.scanPages = 0;
  }
  function beginScan() {
    _state.loading = true;
    _state.loadInitiated = true;
    _state.viewState = "loading";
    _state.loadError = "";
    _state.errorKind = "";
    startScanClock();
    _state.currentPage = 1;
    resetBoxCache();
    _state.preferredFallback = false;
    _state.preferredBoxLabel = "";
    _state.showIgnored = false;
    _state.showInLib = false;
    _state.loadingPage = false;
    _tabSel.on = false;
    _tabSel.keys = {};
    _tabSel.items = [];
    _tabSel.prog = "";
    renderTabContent();
  }

  // force：用户主动要求换一批数据（刷新按钮、临时不限窗口、重试、改关联 ID）
  // 时不认快照 —— 认了就等于「点了刷新还是原来那批」，10 分钟内怎么点都没用。
  function loadMissingScenes(force) {
    var performerId = _state.performerId;
    if (!performerId) return Promise.resolve();

    // 主动刷新/重试/换窗口 = 用户要按当前插件设置重来，别读 10s 内的配置缓存
    if (force) clearConfigCache();

    // 命中快照先把上次的结果画出来：多源扫描要几秒，别让用户盯着骨架。
    // 随后仍会查设置/本地 key 校验，通过就只做一次在库过滤（不碰源）。
    var restored = !force && applyTabSnapshot(performerId);
    if (!restored) {
      // 强刷失败时别再拿旧快照顶上：那时候屏幕上已经是错误态了
      if (force) _tabSnap = null;
      beginScan();
    }

    var isStudio = _state.entityType === "studio";
    return Promise.all([
      isStudio ? loadLocalStudio(performerId) : loadLocalPerformer(performerId),
      loadLocalSceneKeys(isStudio
        ? { studios: { value: [performerId], modifier: "INCLUDES" } }
        : { performers: { value: [performerId], modifier: "INCLUDES" } }),
      getStashBoxes(),
      getPluginSettings(),
    ]).then(function (results) {
      var performer = results[0]; // 演员或工作室实体（name + stash_ids 结构一致）
      var localKeys = results[1];
      var boxes = results[2];
      var settings = results[3];

      if (!performer) throw ssdError("fatal", isStudio
        ? tc("未找到工作室", "Studio not found")
        : tc("未找到演员", "Performer not found"));

      _state.performerName = performer.name || "";
      _state.localSceneKeys = localKeys;
      resolveCodeDedupe(settings);   // 索引里留着 code 键，开关值在这里定
      _state.performerStashIds = performer.stash_ids || [];
      _state.allBoxes = boxes;

      var stashIdMap = {};
      (performer.stash_ids || []).forEach(function (sid) {
        if (sid.endpoint && sid.stash_id) {
          stashIdMap[sid.endpoint.toLowerCase()] = sid.stash_id;
        }
      });
      _state.localStashIds = stashIdMap;

      if (boxes.length === 0) {
        throw ssdError("no-box", tc("未配置 stash-box 实例，请在 设置 → 元数据提供者 中添加",
          "No stash-box configured. Add one in Settings → Metadata Providers."));
      }

      var preferred = (settings.preferredBox || "").trim().toLowerCase();
      var queryBoxes = boxes.filter(function (b) {
        var ep = b.endpoint.toLowerCase();
        if (!stashIdMap[ep]) return false;
        if (preferred && ep.indexOf(preferred) === -1) return false;
        return true;
      });
      if (queryBoxes.length === 0 && preferred) {
        // Preferred source has no ID for this performer → fall back to every
        // source that does. Flag it so the UI can say so; a silent fallback
        // reads as "the Preferred box setting does nothing".
        var fallback = boxes.filter(function (b) { return !!stashIdMap[b.endpoint.toLowerCase()]; });
        if (fallback.length > 0) {
          queryBoxes = fallback;
          _state.preferredFallback = true;
          var preferredBox = boxes.filter(function (b) {
            return b.endpoint.toLowerCase().indexOf(preferred) !== -1;
          })[0];
          _state.preferredBoxLabel = preferredBox ? sourceLabel(preferredBox) : (settings.preferredBox || "");
        }
      }
      if (queryBoxes.length === 0) {
        throw ssdError("no-ids", isStudio
          ? tc("该工作室未关联任何 stash-box ID，请先在工作室编辑页添加 stash_id",
            "This studio has no stash-box IDs. Add a stash_id in the studio edit page first.")
          : tc("该演员未关联任何 stash-box ID，请先在演员编辑页添加 stash_id",
            "This performer has no stash-box IDs. Add a stash_id in the performer edit page first."));
      }

      var recentDays = parseInt(settings.recentDays, 10);
      if (isNaN(recentDays)) recentDays = 180;
      var previewDays = parseInt(settings.previewDays, 10);
      if (isNaN(previewDays)) previewDays = 7;

      // Configured window = restore target. "Unlimited (this session)" lifts it
      // for the current view only — the settings are never written from here.
      _state.cfgRecentDays = recentDays;
      _state.cfgPreviewDays = previewDays;
      if (_state.windowRelaxed) { recentDays = 0; previewDays = 0; }

      _state.recentDays = recentDays;
      _state.previewDays = previewDays;
      _state.queryBoxes = queryBoxes;

      var boxStashIds = {};
      queryBoxes.forEach(function (b) {
        boxStashIds[b.endpoint] = stashIdMap[b.endpoint.toLowerCase()];
      });
      _state.boxStashIds = boxStashIds;

      // 演员映射一律重拉：本地查询（一源一条），比存进快照更可靠 ——
      // 卡片的「已在库演员」徽章全靠它，缺了会显示成未拥有。
      _state.localPerformerMaps = {};
      var mapPromises = queryBoxes.map(function (b) {
        return buildLocalPerformerStashIdMap(b.endpoint).then(function (m) {
          _state.localPerformerMaps[b.endpoint.toLowerCase()] = m;
        }).catch(function (e) {
          console.warn("[SSD] local performer map failed for", b.name, e.message);
        });
      });

      // 快照恢复的收尾：设置与源都没变 → 补完映射后只做一次在库过滤就收工
      // （一个源请求都不发）。变了 → 当作没恢复，从头扫。
      if (restored && tabSnapshotValid(queryBoxes)) {
        return Promise.all(mapPromises).then(function () {
          // K7：按标题认出来的「已在库中」不是已入库，缓存里要留着（列表负责隐藏）；
          // 只有编号/番号命中的才是真的不用再显示
          var keep = _state.cachedMissing.filter(function (it) {
            if (it.inLib) return true;
            return !isSceneOwned(it, localKeys);
          });
          _state.cachedMissing = keep;
          var maxPage = Math.max(1, Math.ceil(keep.length / _state.perPage));
          if (_state.currentPage > maxPage) _state.currentPage = 1;
          _state.loading = false;
          _state.loadInitiated = true;
          _state.viewState = computeResultViewState();
          renderTabContent();
        });
      }
      if (restored) beginScan();

      // Re-render now that the sources are known: the first loading frame is
      // drawn before the box list is resolved, so it would have no source rows
      renderTabContent();

      // Lazy-load first page only
      return Promise.all(mapPromises).then(function () {
        return ensureMissingLoaded(_state.perPage);
      }).then(function () {
        _state.loading = false;
        _state.viewState = computeResultViewState();
        renderTabContent();
      });
    }).catch(function (e) {
      console.error("[SSD] load error:", e);
      _state.loading = false;
      _state.loadError = e.message || String(e);
      _state.errorKind = (e && e.ssdKind) || "";
      _state.viewState = _state.errorKind || "fatal";
      renderTabContent();
    });
  }

  // 翻页后回到列表顶部：点的是底部分页条，列表顶部早已滚出视口。
  // 只在顶部确实在视口外时滚，吸顶栏（--ssd-stick-top 与吸顶工具条）占掉的高度让出去。
  function scrollListTop(node) {
    if (!node || !node.isConnected) return;
    var off = 0;
    try { off = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ssd-stick-top")) || 0; } catch (_) {}
    var bars = document.querySelectorAll(".ssd-dp-toolbar, .ssd-tab-pane .filtered-list-toolbar");
    for (var j = 0; j < bars.length; j++) {
      var cs = getComputedStyle(bars[j]);
      if (cs.position !== "sticky" && cs.position !== "fixed") continue;
      if (node.contains(bars[j])) continue;   // 列表里的吸顶条跟着列表一起走，不算遮挡
      var br = bars[j].getBoundingClientRect();
      if (br.height && br.top <= off + 4) off = Math.max(off, br.bottom);
    }
    var top = node.getBoundingClientRect().top;
    if (top >= off) return;                   // 已经在视口里，不动
    var y = Math.max(0, window.scrollY + top - off - 8);
    try { window.scrollTo({ top: y, behavior: "auto" }); } catch (_) { window.scrollTo(0, y); }
  }

  // 翻页请求在骨架态时高度不足，滚不到顶 —— 留着标志等数据回来那次渲染再滚
  var _pendingListTop = false;
  function flushListTop() {
    if (!_pendingListTop || _state.loading) return;
    _pendingListTop = false;
    requestAnimationFrame(function () { scrollListTop(document.querySelector(".ssd-tab-pane")); });
  }

  // Change page (fetches more if needed)
  function goToPage(pageNum) {
    _pendingListTop = true;
    // 搜索或标签筛选生效时都只在本地缓存里翻页（标签也是本地过滤，不回源）
    var isSearching = isTabFiltering();
    if (isSearching) {
      // Filtering mode: only paginate over already-loaded filtered results
      var filtered = getFilteredMissing();
      var maxPage = Math.max(1, Math.ceil(filtered.length / _state.perPage));
      if (pageNum < 1) pageNum = 1;
      if (pageNum > maxPage) pageNum = maxPage;
      _state.currentPage = pageNum;
      renderTabContent();
      flushListTop();
      return;
    }
    var maxPage = Math.max(1, Math.ceil(_state.cachedMissing.length / _state.perPage));
    if (_state.allLoaded) {
      if (pageNum < 1) pageNum = 1;
      if (pageNum > maxPage) pageNum = maxPage;
    } else {
      if (pageNum < 1) pageNum = 1;
    }
    _state.currentPage = pageNum;
    loadAndRender(pageNum * _state.perPage);
    flushListTop();
  }

  // Render the current page from the local cache immediately (when the cache
  // already covers the page start), then top up to `needed` in the background
  // with an incremental refresh when more scenes arrive. Falls back to a
  // spinner when the page start is beyond the known results.
  function loadAndRender(needed) {
    var known = getFilteredMissing().length;
    var start = (_state.currentPage - 1) * _state.perPage;
    if (known > start) {
      renderTabContent();
      flushListTop();
      if (_state.allLoaded || known >= needed) return;
      var before = _state.cachedMissing.length;
      ensureMissingLoaded(needed).then(function () {
        if (_state.cachedMissing.length > before) { renderTabContent(); flushListTop(); }
      });
      return;
    }
    _state.loading = true;
    _state.viewState = "loading";
    renderTabContent();
    ensureMissingLoaded(needed).then(function () {
      _state.loading = false;
      _state.viewState = computeResultViewState();
      renderTabContent();
      flushListTop();
    });
  }

  // Change per-page (resets to page 1, keeps cache)
  function changePerPage(newPerPage) {
    _state.perPage = newPerPage;
    _state.currentPage = 1;
    loadAndRender(newPerPage);
  }

  // 换排序 / 回落时清掉已取到的页：页游标与「已到底」的判定都跟着排序走，
  // 两个排序的同一页码不是同一批东西。
  function resetBoxCache() {
    _state.cachedMissing = [];
    _state.boxCursors = {};
    _state.boxExhausted = {};
    _state.boxLastSig = {};
    _state.boxFailed = {};
    _state.boxStatus = {};
    _state.boxFetched = {};
    _state.boxTruncated = {};
    _state.boxSkipped = {};
    _state.boxByName = {};
    _state.boxTagMissing = {};
    _state.boxPageSize = 100;
    _state.boxFetchedTotal = 0;
    _state.boxTotalCount = 0;
    _state.droppedByWindow = 0;
    _state.droppedByMeta = 0;
    _state.allLoaded = false;
  }

  // Change sort field and/or direction.
  // 窗口已经推给源端，源回的就是「窗口内全集」：allLoaded 时本地就有完整数据，
  // 换个排序直接重排即可，不必回源。没取完才重查，两个方向的页游标不通用。
  function applySort(field, dir) {
    if (field === _state.sortField && dir === _state.sortDir) return;
    _state.sortField = field;
    _state.sortDir = dir;
    sortCachedMissing();
    _state.currentPage = 1;

    // 热度只能由源端排：allLoaded 只说明本地拿全了，不代表本地有这个数
    if (_state.allLoaded && field !== "POPULARITY") {
      renderTabContent();
      return;
    }

    resetBoxCache();
    startScanClock();
    _state.loading = true;
    _state.viewState = "loading";
    renderTabContent();

    ensureMissingLoaded(_state.perPage).then(function () {
      _state.loading = false;
      _state.viewState = computeResultViewState();
      renderTabContent();
    }).catch(function (e) {
      console.error("[SSD] re-sort query failed:", e);
      _state.loading = false;
      _state.loadError = e.message || String(e);
      _state.errorKind = (e && e.ssdKind) || "";
      _state.viewState = _state.errorKind || "fatal";
      renderTabContent();
    });
  }

  function changeSort(dir) { applySort(_state.sortField, dir); }
  function changeSortField(field) {
    // 热度只有「最多人匹配在前」一种方向：换到热度时强制 DESC（方向按钮也就此禁用）
    if (field === "POPULARITY" && field !== _state.sortField) {
      applySort(field, "DESC");
      return;
    }
    // 选「演员数」的动机基本都是找单人场景 → 换到这个字段时默认少→多；
    // 想看群像点一次方向按钮即可（方向按钮会跟着显示 ↑）
    var dir = field === "PERFORMERS" && field !== _state.sortField ? "ASC" : _state.sortDir;
    applySort(field, dir);
  }

  // ─── Local performer/studio mapping by stash_id ──────────────────────────

  function buildLocalPerformerStashIdMap(endpoint) {
    return buildLocalPerformerIndex(endpoint).then(function (idx) { return idx.byStashId; });
  }

  // ─── 本地演员索引 + 建档四步判定（§4.5）────────────────────────────────
  // 一次 findPerformers(per_page:-1) 建三张表，零额外请求：
  //   byStashId 同源 id → 记录；byName 归一化主名 → [记录]；byAlias 归一化别名 → [记录]
  // 注意必须是「未裁剪」的全量：discover.js 的 loadLinkedPerformers 返回时只留带
  // 当前源 id 的演员，而第 2/3 步要认的恰恰是没有同源 id 的那类 —— 用那个建索引
  // 等于索引里全是第 1 步就该命中的，永远走不到主名/别名。
  var _perfIndexCache = {};          // endpoint → 索引（60s 内复用）
  var PERF_INDEX_TTL = 60 * 1000;

  // 归一化搬 tagMerge 的 normalize：NFKC（全角→半角）+ 小写 + 剔分隔符。
  // 现有的 normalizedName 只做 NFC + 去空白，认不出「ＡＩＫＡ」「Aika-Honda」。
  function normName(s) {
    var t = String(s == null ? "" : s);
    try { t = t.normalize("NFKC"); } catch (_) {}
    return t.toLowerCase().replace(/[\s·、，,。/\-—_・]+/g, "");
  }

  // 源名「三上悠亜 (Yua Mikami)」→ 括号内外各试一次（先外后内），纯字符串处理
  function nameVariants(name) {
    var out = [];
    var n = String(name || "").trim();
    if (!n) return out;
    out.push(n);
    var m = /^(.*?)\s*[（(]([^()（）]+)[)）]\s*$/.exec(n);
    if (m) {
      if (m[1] && m[1].trim()) out.push(m[1].trim());
      if (m[2] && m[2].trim()) out.push(m[2].trim());
    }
    return out;
  }

  function pushUniq(arr, item) {
    for (var i = 0; i < arr.length; i++) if (arr[i].id === item.id) return;
    arr.push(item);
  }

  function buildLocalPerformerIndex(endpoint) {
    var ep = String(endpoint || "").toLowerCase();
    var c = _perfIndexCache[ep];
    if (c && Date.now() - c.at < PERF_INDEX_TTL) return Promise.resolve(c);
    return callGQL(
      "query{findPerformers(filter:{per_page:-1}){performers{id name image_path alias_list stash_ids{endpoint stash_id}}}}"
    ).then(function (data) {
      var idx = { byStashId: {}, byStashIdAll: {}, byName: {}, byAlias: {}, at: Date.now() };
      (((data || {}).findPerformers || {}).performers || []).forEach(function (p) {
        if (!p || !p.id) return;
        var rec = { id: p.id, name: p.name, image_path: p.image_path,
                    stash_ids: p.stash_ids || [], aliases: p.alias_list || [] };
        (p.stash_ids || []).forEach(function (sid) {
          if (sid && sid.stash_id && String(sid.endpoint || "").toLowerCase() === ep) {
            var k = String(sid.stash_id).toLowerCase();
            idx.byStashId[k] = rec;
            // 同一个源编号挂在两个本地演员上（库里的历史重复对象）时不能只留最后一条：
            // 入库要按源里的名字挑对那一个，见 pickDupByStashId
            (idx.byStashIdAll[k] = idx.byStashIdAll[k] || []);
            pushUniq(idx.byStashIdAll[k], rec);
          }
        });
        var nk = normName(p.name);
        if (nk) { (idx.byName[nk] = idx.byName[nk] || []); pushUniq(idx.byName[nk], rec); }
        // 实测有别名是一整串逗号拼接（"An Mitsumi, Fujii Ranran, 蜜美杏, …"），
        // 不拆等于只认第一个名字
        (p.alias_list || []).forEach(function (a) {
          String(a || "").split(/[,、;\/]/).forEach(function (part) {
            var k = normName(part);
            if (k) { (idx.byAlias[k] = idx.byAlias[k] || []); pushUniq(idx.byAlias[k], rec); }
          });
        });
      });
      _perfIndexCache[ep] = idx;
      return idx;
    });
  }

  function indexRemember(idx, rec, endpoint, stashId) {
    if (!idx || !rec) return;
    var k = String(stashId).toLowerCase();
    idx.byStashId[k] = rec;
    if (idx.byStashIdAll) { (idx.byStashIdAll[k] = idx.byStashIdAll[k] || []); pushUniq(idx.byStashIdAll[k], rec); }
    var nk = normName(rec.name);
    if (nk) { (idx.byName[nk] = idx.byName[nk] || []); pushUniq(idx.byName[nk], rec); }
  }

  // 同一源编号命中多个本地演员（库里同一人被建成了两个对象）：优先挑名字/别名与源
  // 演员一致的那个，都不一致才退回索引里的最后一条（旧行为），并留一条控制台记录。
  // 不这样挑，两个插件会各取一条，同一个人就被挂到同一个场景上两次。
  function pickDupByStashId(idx, boxPerf, stashId, fallback) {
    var recs = (idx.byStashIdAll && idx.byStashIdAll[String(stashId).toLowerCase()]) || [];
    if (recs.length < 2) return fallback;
    var want = {};
    nameVariants(boxPerf.name).forEach(function (n) { want[normName(n)] = 1; });
    (boxPerf.aliases || []).forEach(function (n) { want[normName(n)] = 1; });
    // 主名优先：两边互为别名时（本文这例就是），只按别名判会挑错人
    var byName = recs.filter(function (r) { return want[normName(r.name)]; });
    var byAlias = recs.filter(function (r) {
      return (r.aliases || []).some(function (a) { return want[normName(a)]; });
    });
    var pick = byName.length === 1 ? byName[0]
             : byAlias.length === 1 ? byAlias[0] : fallback;
    console.warn("[SSD] stash-id " + stashId + " 命中 " + recs.length + " 个本地演员（" +
      recs.map(function (r) { return r.id + " " + r.name; }).join(" / ") +
      "），本次关联 " + pick.id + " " + pick.name);
    return pick;
  }

  // 同源 id 打架才算「不同人」：stash_ids 本来就是多源数组，身上同时挂 stashdb
  // 和 favdb 的 id 是正常状态，不能拿「已有别的源 id」当不同人的证据
  function sameSourceConflict(rec, ep, stashId) {
    return (rec.stash_ids || []).some(function (sid) {
      return sid && sid.stash_id &&
        String(sid.endpoint || "").toLowerCase() === ep &&
        String(sid.stash_id) !== String(stashId);
    });
  }

  // 只做判定、不写库（弹窗里要显示「关联 M 位已有 · 新建 N 位」）
  function planPerformer(endpoint, boxPerf, idx) {
    var ep = String(endpoint || "").toLowerCase();
    var sid = String(boxPerf.id || "");
    var hit = idx.byStashId[sid.toLowerCase()];
    if (hit) return { boxId: sid, name: boxPerf.name, how: "id", rec: pickDupByStashId(idx, boxPerf, sid, hit) };

    var byName = [];
    nameVariants(boxPerf.name).forEach(function (n) {
      (idx.byName[normName(n)] || []).forEach(function (r) { pushUniq(byName, r); });
    });
    var okName = byName.filter(function (r) { return !sameSourceConflict(r, ep, sid); });
    if (okName.length === 1) return { boxId: sid, name: boxPerf.name, how: "name", rec: okName[0] };
    if (okName.length > 1) return { boxId: sid, name: boxPerf.name, how: "ambiguous", rec: null };

    var variants = [];
    nameVariants(boxPerf.name).concat(boxPerf.aliases || []).forEach(function (n) {
      var k = normName(n);
      if (k && variants.indexOf(k) === -1) variants.push(k);
    });
    var byAlias = [];
    variants.forEach(function (k) {
      (idx.byAlias[k] || []).forEach(function (r) { pushUniq(byAlias, r); });
    });
    var okAlias = byAlias.filter(function (r) { return !sameSourceConflict(r, ep, sid); });
    if (okAlias.length === 1) return { boxId: sid, name: boxPerf.name, how: "alias", rec: okAlias[0] };
    return { boxId: sid, name: boxPerf.name, how: "new", rec: null };
  }

  function planPerformers(endpoint, list) {
    return buildLocalPerformerIndex(endpoint).then(function (idx) {
      var plan = [], seen = {};
      (list || []).forEach(function (p) {
        if (!p || !p.id) return;
        var sid = String(p.id).toLowerCase();
        if (seen[sid]) return;
        seen[sid] = 1;
        plan.push(planPerformer(endpoint, p, idx));
      });
      return { idx: idx, plan: plan };
    });
  }

  // 执行判定结果：先补 id（performerUpdate 的 stash_ids 是整体替换，必须
  // 「原有数组 + 新条目」合并，否则会把该演员其他源的 id 全冲掉），再建新档
  // mode: "all"（默认，找不到就新建）/ "existing"（只关联库里已有的，不新建）
  function executePerformerPlan(endpoint, idx, plan, memo, mode) {
    var ep = String(endpoint || "").toLowerCase();
    var allowCreate = mode !== "existing";
    var out = { ids: [], linked: 0, created: 0, ambiguous: 0, failed: 0, skipped: 0 };

    function linkOne(it) {
      var rec = it.rec;
      var merged = mergeStashIds(rec.stash_ids, endpoint, it.boxId);
      return callGQL(
        "mutation($input:PerformerUpdateInput!){performerUpdate(input:$input){id}}",
        { input: { id: rec.id, stash_ids: merged } }
      ).then(function () {
        rec.stash_ids = merged;
        indexRemember(idx, rec, endpoint, it.boxId);
        if (memo) memo[ep + ":" + String(it.boxId).toLowerCase()] = rec.id;
        out.ids.push(rec.id);
        out.linked++;
      });
    }

    function createOne(it) {
      var nm = it.name || tc("未知演员", "Unknown");
      var input = { name: nm, stash_ids: [{ endpoint: endpoint, stash_id: String(it.boxId) }] };
      return callGQL(
        "mutation($input:PerformerCreateInput!){performerCreate(input:$input){id}}",
        { input: input }
      ).then(function (d) {
        var id = d && d.performerCreate && d.performerCreate.id;
        if (!id) { out.failed++; return; }
        indexRemember(idx, { id: id, name: nm, stash_ids: input.stash_ids, aliases: [] }, endpoint, it.boxId);
        if (memo) memo[ep + ":" + String(it.boxId).toLowerCase()] = id;
        out.ids.push(id);
        out.created++;
        if (it.how === "ambiguous") out.ambiguous++;
      });
    }

    // 串行：同一演员并发建档会建出两条
    var chain = Promise.resolve();
    plan.forEach(function (it) {
      chain = chain.then(function () {
        // 本页内已经建过/关联过（批量入库同一演员会连着出现多次）
        var mk = ep + ":" + String(it.boxId).toLowerCase();
        if (memo && memo[mk]) { out.ids.push(memo[mk]); return; }
        if (it.how === "id") { out.ids.push(it.rec.id); return; }
        if (it.how === "name" || it.how === "alias") {
          return linkOne(it).catch(function (e) {
            console.warn("[SSD] link performer failed, falling back to create:", e && e.message);
            if (!allowCreate) { out.skipped++; return; }
            return createOne({ boxId: it.boxId, name: it.name, how: "new" }).catch(function () { out.failed++; });
          });
        }
        // 「只关联已有」：判不出来是谁的一律跳过，绝不新建
        if (!allowCreate) { out.skipped++; return; }
        return createOne(it).catch(function () { out.failed++; });
      });
    });
    return chain.then(function () { return out; });
  }

  // 本地工作室索引：一次拉全量，byStashId 认源编号、byName 认名字。
  // 入库弹窗要在「不写库」的前提下算出「已匹配 / 将新建」，逐个 q= 查做不到
  // （命中未知就没得研判），全量索引一次请求即可，和标签侧同一套结构。
  var _studioIndex = null;
  function loadStudioIndex() {
    if (_studioIndex) return Promise.resolve(_studioIndex);
    return callGQL(
      "query{findStudios(filter:{per_page:-1}){studios{id name stash_ids{endpoint stash_id}}}}"
    ).then(function (d) {
      var idx = { byStashId: {}, byName: {} };
      ((((d || {}).findStudios || {}).studios) || []).forEach(function (s) {
        if (!s || !s.id) return;
        (s.stash_ids || []).forEach(function (sid) {
          if (sid && sid.stash_id && sid.endpoint) {
            idx.byStashId[String(sid.endpoint).toLowerCase() + ":" +
              String(sid.stash_id).toLowerCase()] = s.id;
          }
        });
        if (s.name) idx.byName[String(s.name).toLowerCase()] = s.id;
      });
      _studioIndex = idx;
      return idx;
    }).catch(function () { return { byStashId: {}, byName: {} }; });
  }

  // ─── Tab injection ────────────────────────────────────────────────────────

  var _tabInjected = false;
  var _tabPerformerId = null;
  // 详情页 tab 条已挂、但 .tab-content 还没挂的空窗期（React 从编辑/合并页返回
  // 时很常见）：隔 400/800/1200ms 各再试一次，最多 3 次，避免无限重试
  var _tabRetryLeft = 0;
  var _tabRetryTimer = null;

  function scheduleTabRetry() {
    if (_tabRetryLeft >= 3) return;
    _tabRetryLeft++;
    clearTimeout(_tabRetryTimer);
    _tabRetryTimer = setTimeout(ensureTabInjected, 400 * _tabRetryLeft);
  }

  function ensureTabInjected() {
    var studioPage = isStudioPage();
    if (!isPerformerPage() && !studioPage) return;
    var pid = studioPage ? getStudioIdFromUrl() : getPerformerIdFromUrl();
    if (!pid) return;
    _state.entityType = studioPage ? "studio" : "performer";

    // 演员 / 工作室详情的 tab 条：父容器分别是 .performer-tabs / .studio-tabs。
    // 最后那条泛选择留给换了包裹层类名的版本 —— 详情页只有一条 .nav-tabs，
    // 不会误命中。
    var nav = document.querySelector(".performer-tabs .nav-tabs")
      || document.querySelector(".studio-tabs .nav-tabs")
      || document.querySelector(".nav-tabs");
    if (!nav) return;

    // 容器先拿到手再动 DOM。从编辑/合并页返回时，React 常常是「tab 条先挂、
    // .tab-content 后挂」，这一步正好落在中间态：原来的写法先把旧 tab 删了、
    // 新 tab 建完又发现没容器，于是再把自己删掉 —— 结果 tab 直接消失，而这次
    // 调用又把防抖计时器用掉了，之后没有新的 DOM 变动就不会再试，直到用户点了
    // 别的标签（用户 2026-11-30 反馈）。
    var tabContent = document.querySelector(".tab-content");
    if (!tabContent) { scheduleTabRetry(); return; }

    if (_tabInjected && _tabPerformerId === pid && document.querySelector(".ssd-tab")) return;
    _tabRetryLeft = 0;

    var oldTab = document.querySelector(".ssd-tab");
    if (oldTab) oldTab.remove();
    var oldPane = document.querySelector(".ssd-tab-pane");
    if (oldPane) oldPane.remove();

    var tabItem = document.createElement("li");
    tabItem.className = "nav-item ssd-tab";
    var tabLink = document.createElement("a");
    tabLink.className = "nav-link ssd-nav-link";
    tabLink.href = "javascript:void(0)";
    tabLink.setAttribute("role", "tab");
    tabLink.textContent = tc("发现", "Discover");
    tabLink.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      activateTab();
    };
    tabItem.appendChild(tabLink);
    nav.appendChild(tabItem);

    var pane = document.createElement("div");
    pane.className = "tab-pane ssd-tab-pane";
    pane.style.display = "none";
    tabContent.appendChild(pane);

    _tabInjected = true;
    _tabPerformerId = pid;
    _state.performerId = pid;

    bindSortDropdownDismiss();

    if (!nav._ssdWatchBound) {
      nav._ssdWatchBound = true;
      nav.addEventListener("click", function (e) {
        var link = e.target.closest(".nav-link");
        if (link && !link.classList.contains("ssd-nav-link")) {
          deactivateTab();
          // React skips re-rendering when the clicked native tab already
          // matches the current route, so restore the recorded native
          // tab/pane ourselves to keep the first click working.
          if (link === _ssdPrevLink) {
            link.classList.add("active");
            link.setAttribute("aria-selected", "true");
            if (_ssdPrevPane) _ssdPrevPane.classList.add("active", "show");
          }
          _ssdPrevLink = null;
          _ssdPrevPane = null;
        }
      }, true);
    }

    renderTabContent();

    // 发现页 §8.1「发现 Tab」按钮跳转：sessionStorage 标记 → 自动激活 tab
    try {
      if (sessionStorage.getItem("SSD:dp:openTab") === String(pid)) {
        sessionStorage.removeItem("SSD:dp:openTab");
        setTimeout(activateTab, 60);
      }
    } catch (_) {}
  }

  var _ssdPrevLink = null;
  var _ssdPrevPane = null;

  function activateTab() {
    var tabLink = document.querySelector(".ssd-nav-link");
    var pane = document.querySelector(".ssd-tab-pane");
    if (!tabLink || !pane) return;

    // Remember the native tab/pane React currently shows so a later click on
    // the same native tab can restore them verbatim (React won't re-render).
    _ssdPrevLink = document.querySelector(".nav-tabs .nav-link.active");
    if (_ssdPrevLink === tabLink) _ssdPrevLink = null;
    _ssdPrevPane = document.querySelector(".tab-content .tab-pane.active");
    if (_ssdPrevPane === pane) _ssdPrevPane = null;

    document.querySelectorAll(".nav-tabs .nav-link.active").forEach(function (el) {
      if (!el.classList.contains("ssd-nav-link")) {
        el.classList.remove("active");
        el.setAttribute("aria-selected", "false");
      }
    });
    document.querySelectorAll(".tab-content .tab-pane.active").forEach(function (el) {
      if (!el.classList.contains("ssd-tab-pane")) el.classList.remove("active", "show");
    });

    tabLink.classList.add("active");
    tabLink.setAttribute("aria-selected", "true");
    pane.classList.add("active", "show");
    pane.style.display = "";

    // Load once per performer. Error/empty states carry their own retry button —
    // silently re-scanning on every tab click would just repeat the same query.
    // 忽略名单先跟服务器对一次（节流 5 分钟）：发现页关掉时这里是唯一入口
    if (SSD.ignoreSync) { try { SSD.ignoreSync(); } catch (_) {} }
    if (!_state.loading && !_state.loadInitiated) {
      loadMissingScenes();
    }

    // 面板刚从 display:none 变成可见，网格这时才有宽度。隐藏期间 renderList()
    // 里的那次 layoutCardGrid 会被 clientWidth<200 跳过，不补排的话卡片会一直
    // 停在渲染时算出的 110px（用户 2026-11-30）。动画/字体可能让第一帧还不准，
    // 隔一小会儿再补一次。
    requestAnimationFrame(function () { layoutCardGrid(); });
    setTimeout(layoutCardGrid, 160);
  }

  function deactivateTab() {
    var tabLink = document.querySelector(".ssd-nav-link");
    var pane = document.querySelector(".ssd-tab-pane");
    if (tabLink) {
      tabLink.classList.remove("active");
      tabLink.setAttribute("aria-selected", "false");
    }
    if (pane) {
      pane.classList.remove("active", "show");
      pane.style.display = "none";
    }
  }

  // Close any open sort dropdown (outside click / Escape) — covers both the
  // performer tab pane and the discover page
  function closeSortDropdowns() {
    document.querySelectorAll(
      ".ssd-tab-pane .sort-by-select.show, .ssd-dp-page .sort-by-select.show"
    ).forEach(function (g) {
      g.classList.remove("show");
      var m = g.querySelector(".dropdown-menu");
      if (m) m.classList.remove("show");
      var t = g.querySelector(".dropdown-toggle");
      if (t) t.setAttribute("aria-expanded", "false");
    });
  }

  var _sortDismissBound = false;
  function bindSortDropdownDismiss() {
    if (_sortDismissBound) return;
    _sortDismissBound = true;
    document.addEventListener("click", function (e) {
      if (e.target.closest && e.target.closest(".ssd-tab-pane .sort-by-select, .ssd-dp-page .sort-by-select")) return;
      closeSortDropdowns();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeSortDropdowns();
    });
  }

  // ─── Fallback state panel ─────────────────────────────────────────────────
  // Every non-content state (scanning / unreachable source / performer without a
  // linked stash-box ID / nothing left to discover) renders as one panel instead
  // of bare text, so the tab never just looks frozen.  Convention: solid buttons
  // are actions, outlined chips are status.

  var ICON_WARN = "M256 32c14.2 0 27.3 7.5 34.5 19.8l216 368c7.3 12.4 7.3 27.7 .2 40.1S486.3 480 472 480L40 480c-14.3 0-27.6-7.7-34.7-20.1s-7-27.8 .2-40.1l216-368C228.7 39.5 241.8 32 256 32zm0 128c-13.3 0-24 10.7-24 24l0 112c0 13.3 10.7 24 24 24s24-10.7 24-24l0-112c0-13.3-10.7-24-24-24zm32 224a32 32 0 1 0 -64 0 32 32 0 1 0 64 0z";
  var ICON_INFO = "M256 512A256 256 0 1 0 256 0a256 256 0 1 0 0 512zM216 336l24 0 0-64-24 0c-13.3 0-24-10.7-24-24s10.7-24 24-24l48 0c13.3 0 24 10.7 24 24l0 88 8 0c13.3 0 24 10.7 24 24s-10.7 24-24 24l-80 0c-13.3 0-24-10.7-24-24s10.7-24 24-24zm40-208a32 32 0 1 1 0 64 32 32 0 1 1 0-64z";
  var ICON_DANGER = "M256 512A256 256 0 1 0 256 0a256 256 0 1 0 0 512zm0-384c13.3 0 24 10.7 24 24l0 112c0 13.3-10.7 24-24 24s-24-10.7-24-24l0-112c0-13.3 10.7-24 24-24zM224 352a32 32 0 1 1 64 0 32 32 0 1 1 -64 0z";

  // Result of a finished load: cards, a dead-source panel or a genuine empty run
  function computeResultViewState() {
    if (_state.cachedMissing.length > 0) return "content";
    var boxes = _state.queryBoxes || [];
    if (boxes.length > 0) {
      var allFailed = boxes.every(function (b) {
        var st = _state.boxStatus[b.endpoint];
        return st && !st.ok;
      });
      if (allFailed) return "net-fail";
    }
    // 一个源都没失败、但也没取到东西，且是撞了扫描时间闸：说「源上没有待发现的场景」
    // 就是假话（根本没查完），单列一个态
    if (_state.scanOverBudget) return "slow";
    return "empty";
  }

  function resolveViewState() {
    if (_state.viewState) return _state.viewState;
    return _state.loadInitiated ? "empty" : "idle";
  }

  // Sources that failed in the current round (name + failure kind)
  function failedSources() {
    var out = [];
    (_state.queryBoxes || []).forEach(function (b) {
      var st = _state.boxStatus[b.endpoint];
      if (st && !st.ok) {
        out.push({ name: sourceLabel(b), kind: st.kind });
      }
    });
    return out;
  }

  function sourceLabel(box) {
    return brandNameForEndpoint(box.endpoint, box.name || box.endpoint);
  }

  function makeChip(text, kind) {
    var el = document.createElement("span");
    el.className = "ssd-chip" + (kind ? " ssd-chip--" + kind : "");
    el.textContent = text;
    return el;
  }

  function makePanelBtn(label, kind, size) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "ssd-btn " + (size === "sm" ? "ssd-btn-sm" : (size === "md" ? "ssd-btn-md" : "ssd-btn-lg"))
      + " ssd-btn-" + (kind || "secondary");
    b.textContent = label;
    return b;
  }

  // "Unlimited time range (this session)" — a viewing aid, never a setting write
  function setWindowRelaxed(on) {
    _state.windowRelaxed = !!on;
    // 窗口在扫描时生效（见 loadMissingScenes 里的 recentDays/previewDays），
    // 快照是旧窗口扫出来的，认了它这个开关就点了没反应
    loadMissingScenes(true);
  }

  // 「发行时间」换了（K2）：窗口变了，快照/缓存里的条目是按旧窗口扫的 →
  // 作废缓存按新窗口重扫一遍。与 applySort 同一套等待/错误处理。
  function setTabRange(key, since) {
    var k = key === "since" ? "since" : (key || "");
    var s = k === "since" ? (since || "") : "";
    if (k === _state.rangeKey && s === _state.rangeSince) return;
    // 窗口没变就不用重扫（用户 2026-11-26）：从「默认（近 N 天）」切到
    // 「自某日起…」时预填的就是这条窗口的起点，条的还是同一批片
    var oldCut = _state.windowRelaxed ? null : tabWindowStart();
    _state.rangeKey = k;
    _state.rangeSince = s;
    _state.currentPage = 1;
    if (!_state.windowRelaxed && tabWindowStart() === oldCut) {
      renderTabContent();
      return;
    }
    resetBoxCache();
    startScanClock();
    _state.loading = true;
    _state.viewState = "loading";
    renderTabContent();

    ensureMissingLoaded(_state.perPage).then(function () {
      _state.loading = false;
      _state.viewState = computeResultViewState();
      renderTabContent();
    }).catch(function (e) {
      console.error("[SSD] range query failed:", e);
      _state.loading = false;
      _state.loadError = e.message || String(e);
      _state.errorKind = (e && e.ssdKind) || "";
      _state.viewState = _state.errorKind || "fatal";
      renderTabContent();
    });
  }

  // 「临时查看已忽略（本次）」：同 setWindowRelaxed，是观看辅助 —— 不写忽略记录、
  // 不改库，只把这一屏的隐藏效果暂时关掉（用户 2026-10-30）。
  // 不重扫源站：卡片本来就在 cachedMissing 里，只是被过滤器挡住了。
  function setIgnoredShown(on) {
    _state.showIgnored = !!on;
    _state.currentPage = 1;
    renderTabContent();
  }

  function retryLoad() {
    loadMissingScenes(true);
  }

  function openBoxPerformer(box) {
    var sid = _state.boxStashIds[box.endpoint];
    if (!sid) return;
    window.open(boxWebBase(box.endpoint) + "/performers/" + sid, "_blank", "noopener,noreferrer");
  }

  function panelVariant(vs) {
    if (vs === "loading" || vs === "idle") return "loading";
    if (vs === "net-fail" || vs === "no-box" || vs === "no-ids") return "warn";
    if (vs === "slow") return "warn";
    if (vs === "fatal") return "danger";
    return "neutral";
  }

  var PANEL_TITLES = {
    loading: ["正在扫描源…", "Scanning sources…"],
    "net-fail": ["无法访问 stash-box", "Can't reach the stash-box"],
    "no-box": ["未配置 stash-box", "No stash-box configured"],
    "no-ids": ["该演员未关联 stash-box ID", "This performer has no stash-box ID"],
    "no-match": ["没有匹配的场景", "No matching scenes"],
    "ignored-hidden": ["场景都已被忽略", "All scenes are ignored"],
    slow: ["源响应过慢", "Source too slow"],
    fatal: ["加载失败", "Loading failed"],
  };

  function panelTitle(vs) {
    if (vs === "empty") {
      if (_state.droppedByWindow > 0) {
        return tc("当前时间窗口内没有剩余场景", "Nothing left inside the time window");
      }
      if (_state.droppedByMeta > 0) {
        return tc("剩下的场景都已在库中", "The rest are already in your library");
      }
      return tc("源上没有待发现的场景", "Nothing left to discover on the source");
    }
    // 搜索/标签还在生效时，抬头说「都被忽略」不准确 —— 挡住结果的是筛选，不是忽略
    if (vs === "ignored-hidden" && isTabFiltering()) {
      return tc("没有匹配的场景", "No matching scenes");
    }
    var pair = PANEL_TITLES[vs] || PANEL_TITLES.loading;
    return isZh() ? pair[0] : pair[1];
  }

  function panelIcon(kind) {
    var path = kind === "warn" ? ICON_WARN : (kind === "danger" ? ICON_DANGER : ICON_INFO);
    var span = document.createElement("span");
    span.className = "ssd-panel-icon ssd-panel-icon--" + kind;
    span.innerHTML = '<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="'
      + path + '"></path></svg>';
    return span;
  }

  function panelDesc(text) {
    var el = document.createElement("div");
    el.className = "ssd-panel-desc";
    el.textContent = text;
    return el;
  }

  function panelNote(text, withSpinner, isError) {
    var el = document.createElement("div");
    el.className = "ssd-find-note" + (isError ? " ssd-find-note--error" : "");
    if (withSpinner) {
      var sp = document.createElement("div");
      sp.className = "ssd-spinner ssd-spinner-sm";
      el.appendChild(sp);
    }
    var t = document.createElement("span");
    t.textContent = text;
    el.appendChild(t);
    return el;
  }

  // One row per source: dot + name + status text
  function buildSourceRow(name, dotKind, statusText, statusWarn) {
    var row = document.createElement("div");
    row.className = "ssd-src-row";
    var dot = document.createElement("span");
    dot.className = "ssd-src-dot ssd-src-dot--" + dotKind;
    var nm = document.createElement("span");
    nm.className = "ssd-src-name";
    nm.textContent = name;
    var st = document.createElement("span");
    st.className = "ssd-src-status" + (statusWarn ? " ssd-src-status--warn" : "");
    st.textContent = statusText;
    row.appendChild(dot);
    row.appendChild(nm);
    row.appendChild(st);
    return row;
  }

  // 扫描等待秒数（2026-12-09）：只有「不确定进度条」时最长能转 55s，用户分不清
  // 「源慢」和「卡死」。这里只就地改 pending 行的文字，不重画整块面板。
  var _scanTickTimer = 0;
  function stopScanTick() {
    if (_scanTickTimer) { clearInterval(_scanTickTimer); _scanTickTimer = 0; }
  }
  function startScanTick() {
    if (_scanTickTimer) return;
    _scanTickTimer = setInterval(function () {
      var list = document.querySelector(".ssd-panel .ssd-src-list");
      if (!list || (!_state.loading && !_state.loadingPage)) { stopScanTick(); return; }
      var sec = Math.max(0, Math.round((Date.now() - (_state.scanStart || Date.now())) / 1000));
      var nodes = list.querySelectorAll('.ssd-src-status[data-pending="1"]');
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].textContent = tc("正在查询… 已等 " + sec + "s", "Querying… " + sec + "s");
      }
    }, 1000);
  }

  // Scanning panel body: indeterminate bar + per-source progress rows
  function buildScanProgress() {
    var frag = document.createDocumentFragment();
    var bar = document.createElement("div");
    bar.className = "ssd-progress";
    bar.appendChild(document.createElement("i"));
    frag.appendChild(bar);

    var boxes = _state.queryBoxes || [];
    if (boxes.length) {
      var list = document.createElement("div");
      list.className = "ssd-src-list";
      boxes.forEach(function (b) {
        var st = _state.boxStatus[b.endpoint];
        var fetched = _state.boxFetched[b.endpoint] || 0;
        var pending = !(st && st.ok) && !(st && !st.ok);
        var row = buildSourceRow(
          sourceLabel(b),
          (st && !st.ok) ? "warn" : (st && st.ok ? "ok" : "pending"),
          (st && !st.ok)
            ? tc("失败 · ", "Failed · ") + boxErrText(st.kind, isZh())
            : (st && st.ok)
              ? tc("已获取 " + fetched + " 条", fetched + " fetched")
              : tc("正在查询…", "Querying…"),
          !!(st && !st.ok)
        );
        // pending 行留给 startScanTick 每秒补「已等 Ns」
        if (pending) {
          var stEl = row.querySelector(".ssd-src-status");
          if (stEl) stEl.setAttribute("data-pending", "1");
        }
        list.appendChild(row);
      });
      frag.appendChild(list);
    }
    startScanTick();
    return frag;
  }

  function buildStatePanel(vs) {
    var panel = document.createElement("div");
    panel.className = "ssd-panel ssd-panel--" + panelVariant(vs);

    var head = document.createElement("div");
    head.className = "ssd-panel-head";
    if (vs === "loading" || vs === "idle") {
      var sp = document.createElement("div");
      sp.className = "ssd-spinner ssd-spinner-sm";
      head.appendChild(sp);
    } else {
      head.appendChild(panelIcon(vs === "fatal" ? "danger" : (panelVariant(vs) === "warn" ? "warn" : "info")));
    }
    var title = document.createElement("div");
    title.className = "ssd-panel-title";
    title.textContent = panelTitle(vs);
    head.appendChild(title);
    panel.appendChild(head);

    var body = document.createElement("div");
    body.className = "ssd-panel-body";
    panel.appendChild(body);

    var actions = document.createElement("div");
    actions.className = "ssd-actions";

    if (vs === "loading" || vs === "idle") {
      body.appendChild(buildScanProgress());

    } else if (vs === "net-fail") {
      body.appendChild(panelDesc(tc(
        "请求失败，没取到场景。检查网络或代理后重试。",
        "Request failed — no scenes fetched. Check your connection or proxy, then retry.")));
      var failed = failedSources();
      if (failed.length) {
        var list = document.createElement("div");
        list.className = "ssd-src-list";
        failed.forEach(function (f) {
          list.appendChild(buildSourceRow(f.name, "warn", boxErrText(f.kind, isZh()), true));
        });
        body.appendChild(list);
      }
      var retryBtn = makePanelBtn(tc("重试", "Retry"), "primary");
      retryBtn.onclick = retryLoad;
      actions.appendChild(retryBtn);
      var setBtn = makePanelBtn(tc("打开设置", "Open settings"), "secondary");
      setBtn.onclick = function () { window.open(appUrl("/settings"), "_blank", "noopener,noreferrer"); };
      actions.appendChild(setBtn);

    } else if (vs === "slow") {
      // 撞了扫描时间闸（2026-12-09）：源没报错、只是慢，已经取到的保留，可以接着重试
      var slowPages = _state.scanPages || 0;
      body.appendChild(panelDesc(tc(
        "已经请求 " + slowPages + " 页，源响应太慢，先停在这里。已取到的条目都保留，重试会接着取。",
        "Stopped after " + slowPages + " page(s) — the source is responding too slowly. Anything fetched is kept; retry continues from here.")));
      var slowBtn = makePanelBtn(tc("重试", "Retry"), "primary");
      slowBtn.onclick = retryLoad;
      actions.appendChild(slowBtn);

    } else if (vs === "no-box") {
      body.appendChild(panelDesc(tc(
        "未配置 stash-box：请在 设置 → 元数据提供者 添加一个实例，然后重试。",
        "No stash-box configured — add one in Settings → Metadata Providers, then retry.")));
      var retryBtn2 = makePanelBtn(tc("重试", "Retry"), "primary");
      retryBtn2.onclick = retryLoad;
      actions.appendChild(retryBtn2);
      var setBtn2 = makePanelBtn(tc("打开设置", "Open settings"), "secondary");
      setBtn2.onclick = function () { window.open(appUrl("/settings"), "_blank", "noopener,noreferrer"); };
      actions.appendChild(setBtn2);

    } else if (vs === "no-ids") {
      body.appendChild(panelDesc(tc(
        "场景按 stash-box 编号查询。在演员编辑面板「Stash IDs」里为下列源各填一个编号，保存后自动重新查询。",
        "Scenes are queried by stash-box ID. Fill in one ID per source in the performer's \"Stash IDs\" section — it re-queries once saved.")));
      var boxList = document.createElement("div");
      boxList.className = "ssd-src-list";
      (_state.allBoxes || []).forEach(function (b) {
        boxList.appendChild(buildSourceRow(sourceLabel(b), "warn", tc("未关联", "Not linked"), true));
      });
      if (boxList.children.length) body.appendChild(boxList);
      if (_state.editWatching) {
        body.appendChild(panelNote(tc("已打开编辑面板，正在等待编号写入…",
          "Edit panel opened — waiting for an ID to be saved…"), true, false));
      }
      if (_state.editWatchMissing) {
        body.appendChild(panelNote(tc("找不到编辑按钮，请手动点右上角的铅笔图标。",
          "Edit button not found — click the pencil icon at the top right."), false, true));
      }

      var findBtn = findEntryBtn("lg", "primary");
      actions.appendChild(findBtn);

      var editBtn = makePanelBtn(tc("打开编辑面板", "Open edit panel"), "secondary");
      editBtn.onclick = openPerformerEditor;
      actions.appendChild(editBtn);

      var retryBtn3 = makePanelBtn(tc("重试", "Retry"), "secondary");
      retryBtn3.onclick = retryLoad;
      actions.appendChild(retryBtn3);

    } else if (vs === "empty") {
      var dropped = _state.droppedByWindow;
      var byMeta = _state.droppedByMeta;
      var failedN = failedSources();
      var lines = [];
      if (dropped > 0) {
        lines.push(tc(dropped + " 个场景被时间窗口过滤掉了。",
          dropped + " scene(s) were filtered out by the time window."));
      }
      if (byMeta > 0) {
        lines.push(tc(byMeta + " 个场景没有源编号，按标题判断已在库中。",
          byMeta + " scene(s) have no source ID but look already in your library by title."));
      }
      // 工具栏「发行时间」收窄了窗口（K2）：空屏时也要说清是被它收掉的
      var emptyRk = _state.rangeKey;
      var winCut = tabRecentCut();
      if (emptyRk === "all") {
        lines.push(tc("当前不限发行时间。", "Release time is unrestricted."));
      } else if (emptyRk === "since") {
        lines.push(tc("当前只查 " + _state.rangeSince + " 及之后发行的场景。",
          "Only scenes released on or after " + _state.rangeSince + " are queried."));
      } else if (DR_DAYS[emptyRk]) {
        lines.push(tc("当前只查近 " + DR_DAYS[emptyRk] + " 天发行的场景。",
          "Only scenes released in the past " + DR_DAYS[emptyRk] + " days are queried."));
      } else if (winCut) {
        // 设置里的默认窗口也会收窄：原来这里什么都不说，图6 那种「180 天前
        // 才有作品的演员」读成「源上确实没片」（用户 2026-11-26）
        lines.push(tc("当前只查近 " + _state.recentDays + " 天发行的场景。",
          "Only scenes released in the past " + _state.recentDays + " days are queried."));
      }
      if (!dropped && !byMeta) {
        // 窗口开着时不下「都已在本库中」这种断言：源上更早的片根本没查
        lines.push(winCut
          ? tc("窗口外的作品没有查询，可以点「不限时间（本次）」看全部。",
               "Older scenes were not queried — use \"Unlimited time (this session)\" to see them all.")
          : tc("该演员在源上的场景都已在本库中。",
               "Every scene this performer has on the sources is already in your library."));
      }
      if (failedN.length) {
        lines.push(tc("部分源查询失败，结果可能不完整。",
          "Some sources failed — the result may be incomplete."));
      }
      if (_state.preferredFallback) {
        var entZh = _state.entityType === "studio" ? "该工作室" : "该演员";
        var entEn = _state.entityType === "studio" ? "studio" : "performer";
        lines.push(tc("首选源 " + _state.preferredBoxLabel + " 没有" + entZh + "的编号，已改查其他有编号的源。",
          "The preferred source " + _state.preferredBoxLabel + " has no ID for this " + entEn + ", so the other sources that do were queried."));
      }
      // K4：这一屏是带标签问来的，或某个源因为缺标签被挡掉 —— 都得说清楚，
      // 否则空屏只会读成「这个演员没片」
      var missZ = tagMissingText(isZh());
      if (missZ) lines.push(missZ + "。");
      if (_state.tagLoadSig && !missZ) {
        lines.push(tc("当前带标签向源站查询：只返回源上带这些标签的场景。",
          "The sources were asked with the tag rules, so only scenes carrying those tags are listed."));
      }
      body.appendChild(panelDesc(lines.join(" ")));
      if (failedN.length) {
        var list2 = document.createElement("div");
        list2.className = "ssd-src-list";
        failedN.forEach(function (f) {
          list2.appendChild(buildSourceRow(f.name, "warn", boxErrText(f.kind, isZh()), true));
        });
        body.appendChild(list2);
      }

      (_state.queryBoxes || []).forEach(function (b, i) {
        var viewBtn = appendExtIcon(makePanelBtn(sourceLabel(b),
          (dropped > 0 || i > 0) ? "secondary" : "primary"));
        viewBtn.title = tc("在源上打开该演员页面", "Open this performer on the source");
        viewBtn.onclick = (function (box) { return function () { openBoxPerformer(box); }; })(b);
        actions.appendChild(viewBtn);
      });
      if (dropped > 0 || winCut) {
        // 「不限时间（本次）」：被时间窗口挡掉时给的路；窗口开着但源上什么都
        // 没返回时同样要给 —— 否则用户无从知道更早有片（用户 2026-11-26）
        var relaxBtn = makePanelBtn(tc("不限时间（本次）", "Unlimited time (this session)"), "primary");
        relaxBtn.title = dropped > 0
          ? tc("临时放开近期/预告时间窗口", "Temporarily lift the recent/preview window")
          : tc("当前只查近期窗口，点这里改查全时段", "Only the recent window is queried — load all time here");
        relaxBtn.onclick = function () { setWindowRelaxed(true); };
        actions.appendChild(relaxBtn);
      }
      // 工具栏的「发行时间」比设置里的窗口更窄时，空态也给出回去的路。
      // 「不限时间」没换过范围时是重复的第二个按钮（图3），有「不限时间（本次）」
      // 就不再列它
      if (_state.rangeKey) {
        var rngResetBtn = makePanelBtn(tc("恢复默认时间范围", "Reset release range"), "secondary");
        rngResetBtn.onclick = function () { setTabRange("", ""); };
        actions.appendChild(rngResetBtn);
        if (_state.rangeKey !== "all" && !relaxBtn) {
          var rngAllBtn = makePanelBtn(tc("不限时间", "All time"), "primary");
          rngAllBtn.onclick = function () { setTabRange("all", ""); };
          actions.appendChild(rngAllBtn);
        }
      }
      var retryBtn4 = makePanelBtn(tc("重试", "Retry"), "secondary");
      retryBtn4.onclick = retryLoad;
      actions.appendChild(retryBtn4);
      if (findEntryVisible("empty")) actions.appendChild(findEntryBtn("lg", "info"));

    } else if (vs === "ignored-hidden") {
      // 已发现的片全被忽略：直说，并且给「临时查看」入口。忽略记录不动 ——
      // 看只是想确认「忽略的是哪部」，不是要收回忽略（用户 2026-10-30）
      var ignN = hiddenIgnoredCount();
      var hasQuery = (_state.searchQuery || "").trim().length > 0;
      // 标签筛选也算筛选：文案与「清除」按钮都要把它带上，否则点完还是空屏
      var hasTagF = tabTagOn();
      var anyF = hasQuery || hasTagF;
      body.appendChild(panelDesc(anyF
        ? tc("当前筛选没有匹配的场景；另有 " + ignN + " 个已发现的场景被忽略了。",
             "No scene matches the filters; " + ignN + " discovered scene(s) are ignored.")
        : tc("已发现的 " + ignN + " 个场景都被忽略了。",
             "All " + ignN + " discovered scene(s) are ignored.")));
      var showIgnBtn = makePanelBtn(anyF
        ? tc("清除筛选并查看已忽略", "Clear filters & show ignored")
        : tc("查看已忽略的场景", "Show ignored scenes"), "primary");
      showIgnBtn.title = tc("临时显示已忽略的场景，不改忽略记录",
        "Temporarily show ignored scenes; the ignore list stays untouched");
      showIgnBtn.onclick = function () {
        // 筛选还挡着的话一并清掉，否则点了还是空屏
        if (hasQuery) _state.searchQuery = "";
        if (hasTagF) tfClear(tabTagRules());
        setIgnoredShown(true);
      };
      actions.appendChild(showIgnBtn);
      if (findEntryVisible("ignored-hidden")) actions.appendChild(findEntryBtn("lg", "info"));

    } else if (vs === "no-match") {
      var found = _state.cachedMissing.length;
      var hasTagNm = tabTagOn();
      var hasQueryNm = (_state.searchQuery || "").trim().length > 0;
      body.appendChild(panelDesc(hasQueryNm && hasTagNm
        ? tc("清除搜索与标签筛选可查看已发现的全部场景（共 " + found + " 个）。",
             "Clear the search and tag filter to see all " + found + " discovered scene(s).")
        : (hasTagNm
          ? tc("清除标签筛选可查看已发现的全部场景（共 " + found + " 个）。",
               "Clear the tag filter to see all " + found + " discovered scene(s).")
          : tc("清除搜索可查看已发现的全部场景（共 " + found + " 个）。",
               "Clear the search to see all " + found + " discovered scene(s)."))));
      var clearBtn = makePanelBtn(hasQueryNm && hasTagNm
        ? tc("清除筛选", "Clear filters")
        : (hasTagNm ? tc("清除标签筛选", "Clear tag filter") : tc("清除搜索", "Clear search")), "primary");
      clearBtn.onclick = function () {
        if (hasQueryNm) _state.searchQuery = "";
        if (hasTagNm) tfClear(tabTagRules());
        _state.currentPage = 1;
        renderTabContent();
      };
      actions.appendChild(clearBtn);
      if (findEntryVisible("no-match")) actions.appendChild(findEntryBtn("lg", "info"));

    } else {
      // fatal
      body.appendChild(panelDesc(_state.loadError || tc("未知错误", "Unknown error")));
      var retryBtn5 = makePanelBtn(tc("重试", "Retry"), "primary");
      retryBtn5.onclick = retryLoad;
      actions.appendChild(retryBtn5);
    }

    if (actions.children.length) panel.appendChild(actions);
    // The inline lookup expands inside any panel that offers its entry button
    if (_state.findOpen && (vs === "no-ids" || vs === "empty" || vs === "no-match" || vs === "ignored-hidden")) {
      panel.appendChild(buildFindBlock());
    }
    return panel;
  }

  // ─── "Look them up on the source" (inline block) ──────────────────────────
  // Searches every configured box by performer name so an unlinked performer can
  // be linked without leaving the page.  Expanding inline (no popup layer) keeps
  // it consistent with the rest of the panel system.

  var SEARCH_PERFORMER_QUERY =
    "query($term:String!){searchPerformer(term:$term){id name disambiguation aliases deleted " +
    "gender country birth_date death_date urls{url} images{url} height cup_size band_size waist_size hip_size " +
    "career_start_year career_end_year ethnicity hair_color eye_color tattoos{location description} " +
    "piercings{location description} scene_count}}";

  // Local performer fields the link/overwrite actions compare and merge against
  var LOCAL_PERF_FIELDS = PERFORMER_FIELDS +
    " alias_list urls image_path gender country birthdate death_date height_cm measurements" +
    " career_length ethnicity hair_color eye_color tattoos piercings";

  var PERF_UPDATE_MUTATION = "mutation($input:PerformerUpdateInput!){performerUpdate(input:$input){id}}";

  function normalizedName(s) {
    return String(s || "").normalize("NFC").toLowerCase().replace(/\s+/g, "");
  }

  function loadLocalPerformerFull(id) {
    return callGQL("query($id:ID!){findPerformer(id:$id){" + LOCAL_PERF_FIELDS + "}}", { id: id })
      .then(function (data) { return data.findPerformer; });
  }

  // ── Field mapping (mirrors JavStashLinker: box performer → PerformerUpdateInput) ──

  function emptyVal(v) { return v === undefined || v === null || v === ""; }

  // Stash-box enum value (e.g. MIDDLE_EASTERN) -> Stash display string (e.g. Middle Eastern)
  function enumToDisplay(v) {
    return String(v).toLowerCase().replace(/(^|_)([a-z])/g, function (_, p, c) {
      return (p ? " " : "") + c.toUpperCase();
    });
  }

  // stash-box body modifications [{location, description}] -> Stash free-text string
  function modsToString(list) {
    return (list || []).map(function (t) {
      return t.location + (t.description ? ": " + t.description : "");
    }).join("; ");
  }

  var GENDER_TEXT = {
    FEMALE: ["女", "Female"],
    MALE: ["男", "Male"],
    TRANSGENDER_MALE: ["跨性别男", "Trans male"],
    TRANSGENDER_FEMALE: ["跨性别女", "Trans female"],
    INTERSEX: ["间性", "Intersex"],
    NON_BINARY: ["非二元", "Non-binary"],
  };

  function genderText(v) {
    var pair = GENDER_TEXT[String(v || "").toUpperCase()];
    return pair ? (isZh() ? pair[0] : pair[1]) : "";
  }

  function boxUrls(p) {
    var out = [];
    (p.urls || []).forEach(function (u) {
      var s = typeof u === "string" ? u : (u && u.url) || "";
      if (s) out.push(s);
    });
    return out;
  }

  function urlHost(u) {
    try { return new URL(u).host.replace(/^www\./i, ""); } catch (e) { return String(u || ""); }
  }

  function decodeSeg(x) {
    try { return decodeURIComponent(x); } catch (_) { return x; }
  }

  // 同站多条链接的区分段：从两条地址「第一处不同」起取最多两段
  // （`mono/dvd` / `digital/videoa`）。取末两段不行 —— DMM 的末两段是 `=` 与
  // `cid=xxx`，两条一模一样，等于没区分。路径完全一致就看 query（`?v=1`）。
  function urlDiffTail(u, ref) {
    var a, b;
    try {
      a = new URL(String(u), location.origin);
      b = new URL(String(ref), location.origin);
    } catch (_) { return ""; }
    var sa = a.pathname.split("/").filter(function (x) { return !!x; });
    var sb = b.pathname.split("/").filter(function (x) { return !!x; });
    var k = 0;
    while (k < sa.length && k < sb.length && sa[k] === sb[k]) k++;
    if (k < sa.length) return sa.slice(k, k + 2).map(decodeSeg).join("/");
    if (k < sb.length) return sb.slice(k, k + 2).map(decodeSeg).join("/");
    if (a.search && a.search !== b.search) return a.search.slice(0, 16);
    return "";
  }

  // Case-insensitive trim/dedupe — keeps the first spelling seen
  function dedupeStrings(arr) {
    var seen = {}, out = [];
    (arr || []).forEach(function (v) {
      var s = (v === undefined || v === null) ? "" : String(v).trim();
      if (!s) return;
      var k = s.toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      out.push(s);
    });
    return out;
  }

  function boxMeasurements(p) {
    var parts = [];
    var bust = String(p.band_size || "") + String(p.cup_size || "");
    if (bust) parts.push(bust);
    if (!emptyVal(p.waist_size)) parts.push(p.waist_size);
    if (!emptyVal(p.hip_size)) parts.push(p.hip_size);
    return parts.join("-");
  }

  function boxCareer(p) {
    var s = p.career_start_year, e = p.career_end_year;
    if (!emptyVal(s) && !emptyVal(e)) return s + " - " + e;
    if (!emptyVal(s) || !emptyVal(e)) return String(s || e);
    return "";
  }

  // Local performer has a custom image unless image_path carries "default=true"
  function hasCustomImage(localPerf) {
    var ip = (localPerf && localPerf.image_path) || "";
    return !!ip && ip.indexOf("default=true") === -1;
  }

  function mergeStashIds(existing, endpoint, newId) {
    var ep = String(endpoint || "").toLowerCase();
    var out = [];
    var replaced = false;
    (existing || []).forEach(function (s) {
      if (!s || !s.endpoint) return;
      if (String(s.endpoint).toLowerCase() === ep) {
        out.push({ endpoint: s.endpoint, stash_id: newId });
        replaced = true;
      } else {
        out.push({ endpoint: s.endpoint, stash_id: s.stash_id });
      }
    });
    if (!replaced) out.push({ endpoint: endpoint, stash_id: newId });
    return out;
  }

  // Box performer → detail fields. overwrite=false fills blanks only (identical
  // values never written); overwrite=true lets any box value replace the local one
  // (local-only fields are never cleared — they are simply not part of the input).
  function buildPerfDetailInput(localPerf, p, overwrite) {
    function need(localVal, jsVal) {
      return !emptyVal(jsVal) && (overwrite || emptyVal(localVal)) && jsVal !== localVal;
    }
    var d = {};
    if (need(localPerf.gender, p.gender)) d.gender = p.gender;
    if (need(localPerf.birthdate, p.birth_date)) d.birthdate = p.birth_date;
    if (need(localPerf.death_date, p.death_date)) d.death_date = p.death_date;
    if (need(localPerf.country, p.country)) d.country = p.country;
    var eth = !emptyVal(p.ethnicity) ? enumToDisplay(p.ethnicity) : undefined;
    if (need(localPerf.ethnicity, eth)) d.ethnicity = eth;
    var hair = !emptyVal(p.hair_color) ? enumToDisplay(p.hair_color) : undefined;
    if (need(localPerf.hair_color, hair)) d.hair_color = hair;
    var eye = !emptyVal(p.eye_color) ? enumToDisplay(p.eye_color) : undefined;
    if (need(localPerf.eye_color, eye)) d.eye_color = eye;
    // 数值字段源里可能是 "168cm" 这种，直接写会让整个 mutation 被拒（§4.2）
    var hcm = numOrUndef(p.height);
    if (hcm !== undefined && need(localPerf.height_cm, hcm)) d.height_cm = hcm;
    var ms = boxMeasurements(p);
    if (ms && (overwrite || emptyVal(localPerf.measurements)) && ms !== localPerf.measurements) {
      d.measurements = ms;
    }
    var cl = boxCareer(p);
    if (cl && (overwrite || emptyVal(localPerf.career_length)) && cl !== localPerf.career_length) {
      d.career_length = cl;
    }
    if (p.tattoos && p.tattoos.length) {
      var tv = modsToString(p.tattoos);
      if ((overwrite || emptyVal(localPerf.tattoos)) && tv !== localPerf.tattoos) d.tattoos = tv;
    }
    if (p.piercings && p.piercings.length) {
      var pv = modsToString(p.piercings);
      if ((overwrite || emptyVal(localPerf.piercings)) && pv !== localPerf.piercings) d.piercings = pv;
    }
    return d;
  }

  // Entry button for the inline lookup — shared by the no-ids panel, the
  // empty/no-match panels and the content-state fallback row.
  function findEntryBtn(size, kind) {
    var btn = makePanelBtn(tc("在源上查找 TA", "Look them up on the source"), kind || "primary", size || "lg");
    btn.title = tc("按名字在各源搜索该演员", "Search this performer by name on the sources");
    btn.onclick = function () {
      _state.findOpen = !_state.findOpen;
      if (!_state.findOpen) {
        _state.findState = "idle";
        _state.findMessage = "";
        _state.findExpandedKey = "";
      }
      renderTabContent();
    };
    return btn;
  }

  // Where the entry button is offered. "Single vs multi source" counts the
  // configured boxes (_state.allBoxes) — the Preferred-box restriction is not
  // a source limit, so it never turns a multi-source setup into a single one.
  function findEntryVisible(vs) {
    if (_state.entityType === "studio") return false; // "在源上查找"为演员专属功能（P7 工作室 tab 隐藏）
    var multi = (_state.allBoxes || []).length > 1;
    if (vs === "no-ids") return true;
    if (vs === "empty") return multi || _state.preferredFallback;
    if (vs === "no-match" || vs === "content" || vs === "ignored-hidden") return _state.preferredFallback;
    return false;
  }

  function buildFindBlock() {
    var wrap = document.createElement("div");
    wrap.className = "ssd-find";

    var row = document.createElement("div");
    row.className = "ssd-find-row";

    var input = document.createElement("input");
    input.type = "text";
    input.className = "clearable-text-field form-control";
    input.placeholder = tc("演员名", "Performer name");
    input.value = _state.findTerm || _state.performerName || "";

    function submit() {
      var term = (input.value || "").trim();
      if (!term) { input.focus(); return; }
      _state.findTerm = term;
      _state.findState = "loading";
      _state.findMessage = "";
      renderTabContent();
      runFindPerformer(term);
    }

    var goBtn = makePanelBtn(tc("查找", "Search"), "primary", "sm");
    goBtn.onclick = submit;
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
    });

    row.appendChild(input);
    row.appendChild(goBtn);
    wrap.appendChild(row);

    if (_state.findState === "loading") {
      wrap.appendChild(panelNote(tc("正在各源搜索…", "Searching the sources…"), true, false));
    } else if (_state.findState === "fail") {
      wrap.appendChild(panelNote(tc("搜索失败：", "Search failed: ") + (_state.findMessage || ""), false, true));
    } else if (_state.findState === "empty") {
      wrap.appendChild(panelNote(tc("源上没找到同名演员，换个名字或别名再试。",
        "No performer with that name on the sources — try another name or alias."), false, false));
    } else if (_state.findResults.length) {
      var list = document.createElement("div");
      list.className = "ssd-find-list";
      _state.findResults.forEach(function (r) { list.appendChild(buildFindRow(r)); });
      wrap.appendChild(list);
    }
    return wrap;
  }

  // Accordion key: one expanded result at a time
  function findRowKey(r) {
    return String(r.box.endpoint).toLowerCase() + ":" + String(r.candidate.id);
  }

  // Currently viewed image of the expanded result — "last viewed = selected"
  function selectedImageUrl(r) {
    var imgs = r.candidate.images || [];
    if (!imgs.length) return "";
    var i = (_state.findExpandedKey === findRowKey(r)) ? (_state.findImageIdx || 0) : 0;
    if (i < 0 || i >= imgs.length) i = 0;
    return imgs[i] ? (imgs[i].url || "") : "";
  }

  var FIND_CARET_SVG =
    '<svg viewBox="0 0 320 512" aria-hidden="true"><path fill="currentColor" d="' +
    'M140.3 376.8c12.6 10.2 31.1 9.5 42.8-2.2l128-128c9.2-9.2 11.9-22.9 6.9-34.9S301.4 192 288.5 192' +
    'l-256 0c-12.9 0-24.6 7.8-29.6 19.8S.7 237.5 9.9 246.6l128 128 2.4 2.2z"></path></svg>';

  // "Opens on the source" glyph — the classic external-link mark (box + arrow
  // leaving the top-right corner) instead of a bare ↗ text character.
  var FIND_EXT_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>' +
    '<polyline points="15 3 21 3 21 9"></polyline>' +
    '<line x1="10" y1="14" x2="21" y2="3"></line></svg>';

  // Append the external-link glyph after a button's label
  function appendExtIcon(btn) {
    var ic = document.createElement("span");
    ic.className = "ssd-btn-icon";
    ic.innerHTML = FIND_EXT_SVG;
    btn.appendChild(ic);
    return btn;
  }

  function makeCountryFlag(cc, cls) {
    var img = document.createElement("img");
    img.className = cls || "ssd-find-flag";
    img.src = "https://flagcdn.com/w40/" + cc.toLowerCase() + ".png";
    img.alt = cc;
    img.onerror = function () { img.replaceWith(document.createTextNode(cc)); };
    return img;
  }

  function countryCodeOf(v) {
    var s = String(v || "").toUpperCase().replace(/[^A-Z]/g, "");
    return s.length === 2 ? s : "";
  }

  // ISO-2 → localized region name (reuses the browser's own translations)
  function regionName(cc) {
    try {
      if (typeof Intl !== "undefined" && Intl.DisplayNames) {
        return new Intl.DisplayNames([isZh() ? "zh-CN" : "en"], { type: "region" }).of(cc) || cc;
      }
    } catch (e) { /* unsupported — fall back to the code */ }
    return cc;
  }

  // Small outlined badge for overflow counts (+N) and numeric values
  function makeFindBadge(text) {
    var el = document.createElement("span");
    el.className = "ssd-find-badge";
    el.textContent = text;
    return el;
  }

  // Local performer's stash_id for a given box ("" when not linked to that box)
  function localStashIdForBox(r) {
    var hit = (_state.performerStashIds || []).filter(function (sid) {
      return sid.endpoint && r.box.endpoint
        && String(sid.endpoint).toLowerCase() === String(r.box.endpoint).toLowerCase();
    })[0];
    return hit ? String(hit.stash_id || "") : "";
  }

  // Collapsed row: thumb + name + aliases/gender/flag, source badge, caret.
  // Clicking anywhere on the row toggles the inline detail (accordion).
  function buildFindRow(r) {
    var key = findRowKey(r);
    var expanded = _state.findExpandedKey === key;
    var item = document.createElement("div");
    item.className = "ssd-find-item" + (expanded ? " is-open" : "");

    var main = document.createElement("div");
    main.className = "ssd-find-main";
    main.setAttribute("role", "button");
    main.setAttribute("aria-expanded", expanded ? "true" : "false");

    var imgs = r.candidate.images || [];
    var thumbUrl = imgs.length && imgs[0] ? imgs[0].url : "";
    if (thumbUrl) {
      var img = document.createElement("img");
      img.className = "ssd-find-avatar";
      img.src = thumbUrl;
      img.alt = "";
      img.loading = "lazy";
      main.appendChild(img);
    } else {
      var ph = document.createElement("div");
      ph.className = "ssd-find-avatar ssd-find-avatar--empty";
      ph.textContent = String(r.candidate.name || "?").slice(0, 1).toUpperCase();
      main.appendChild(ph);
    }

    var info = document.createElement("div");
    info.className = "ssd-find-info";
    // Name line: name · flag · gender · age. Only the name is bold/full size;
    // the metadata behind it is small (same size as the alias line) and
    // vertically centred on the name.
    var name = document.createElement("div");
    name.className = "ssd-find-name";
    var nameMain = document.createElement("span");
    nameMain.className = "ssd-find-name-main";
    nameMain.textContent = r.candidate.name || "";
    name.appendChild(nameMain);
    var meta = document.createElement("span");
    meta.className = "ssd-find-meta";
    var cc = countryCodeOf(r.candidate.country);
    if (cc) {
      meta.appendChild(document.createTextNode(" · "));
      meta.appendChild(makeCountryFlag(cc));
    }
    var gender = genderText(r.candidate.gender);
    if (gender) meta.appendChild(document.createTextNode(" · " + gender));
    var age = birthDateToAge(r.candidate.birth_date);
    if (age) meta.appendChild(document.createTextNode(" · " + tc(age + " 岁", age + "yo")));
    if (meta.childNodes.length) name.appendChild(meta);
    info.appendChild(name);

    // Aliases only, with the hidden count as an outlined badge
    var aliases = r.candidate.aliases || [];
    if (aliases.length) {
      var sub = document.createElement("div");
      sub.className = "ssd-find-sub";
      sub.appendChild(document.createTextNode(aliases.slice(0, 3).join(" / ")));
      if (aliases.length > 3) {
        sub.appendChild(document.createTextNode(" "));
        sub.appendChild(makeFindBadge("+" + (aliases.length - 3)));
      }
      info.appendChild(sub);
    }
    main.appendChild(info);

    // Source badge: same ID = linked (green); same box but another ID = already
    // has one (faded grey); box not linked at all = plain box label (grey)
    var right = document.createElement("div");
    right.className = "ssd-find-right";
    var localId = localStashIdForBox(r);
    if (localId && localId.toLowerCase() === String(r.candidate.id).toLowerCase()) {
      right.appendChild(makeChip(tc("已关联 " + r.boxName, "Linked · " + r.boxName), "ok"));
    } else if (localId) {
      right.appendChild(makeChip(tc("已有 " + r.boxName, "Has ID · " + r.boxName), "dim"));
    } else {
      right.appendChild(makeChip(r.boxName, "muted"));
    }
    main.appendChild(right);

    var caret = document.createElement("span");
    caret.className = "ssd-find-caret";
    caret.innerHTML = FIND_CARET_SVG;
    main.appendChild(caret);

    main.onclick = function () {
      _state.findExpandedKey = expanded ? "" : key;
      _state.findImageIdx = 0;
      renderTabContent();
    };
    item.appendChild(main);

    if (expanded) item.appendChild(buildFindDetail(r, key));
    return item;
  }

  function findField(label, valueNode) {
    var row = document.createElement("div");
    row.className = "ssd-find-field";
    var l = document.createElement("span");
    l.className = "ssd-find-field-label";
    l.textContent = label;
    row.appendChild(l);
    row.appendChild(valueNode);
    return row;
  }

  function findFieldText(label, text) {
    var v = document.createElement("span");
    v.className = "ssd-find-field-value";
    v.textContent = text;
    return findField(label, v);
  }

  // Expanded detail: big photo viewer (arrows outside, lazy) + fields + actions
  function buildFindDetail(r, key) {
    var p = r.candidate;
    var detail = document.createElement("div");
    detail.className = "ssd-find-detail";

    // ── Photo column ──
    var imgs = (p.images || []).filter(function (i) { return i && i.url; });
    var idx = _state.findImageIdx || 0;
    if (idx < 0 || idx >= imgs.length) idx = 0;

    var photo = document.createElement("div");
    photo.className = "ssd-find-photo";

    var frame = document.createElement("div");
    frame.className = "ssd-find-photo-frame";
    var photoImg = null;
    if (imgs.length) {
      photoImg = document.createElement("img");
      photoImg.className = "ssd-find-photo-img";
      photoImg.alt = "";
      photoImg.src = imgs[idx].url;
      frame.appendChild(photoImg);
    } else {
      var empty = document.createElement("div");
      empty.className = "ssd-find-photo-empty";
      empty.textContent = tc("源无图片", "No image on the source");
      frame.appendChild(empty);
    }

    var counter = document.createElement("span");
    counter.className = "ssd-find-photo-count";
    counter.textContent = imgs.length ? (idx + 1) + " / " + imgs.length : "";
    frame.appendChild(counter);

    var navs = [];
    function navBtn(dir) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "ssd-find-photo-nav";
      b.textContent = dir < 0 ? "\u2039" : "\u203a";
      b.title = dir < 0 ? tc("上一张", "Previous") : tc("下一张", "Next");
      b.disabled = (dir < 0 ? idx <= 0 : idx >= imgs.length - 1);
      b.onclick = function (e) {
        e.stopPropagation();
        var next = idx + dir;
        if (next < 0 || next >= imgs.length) return;
        idx = next;
        _state.findImageIdx = idx;
        if (photoImg) photoImg.src = imgs[idx].url;
        counter.textContent = (idx + 1) + " / " + imgs.length;
        navs.forEach(function (nb) {
          nb.disabled = (nb._ssdDir < 0) ? idx <= 0 : idx >= imgs.length - 1;
        });
      };
      b._ssdDir = dir;
      navs.push(b);
      return b;
    }

    if (imgs.length > 1) photo.appendChild(navBtn(-1));
    photo.appendChild(frame);
    if (imgs.length > 1) photo.appendChild(navBtn(1));
    detail.appendChild(photo);

    // ── Fields column ──
    var col = document.createElement("div");
    col.className = "ssd-find-detail-col";

    var fields = document.createElement("div");
    fields.className = "ssd-find-fields";

    var gender = genderText(p.gender);
    if (gender) fields.appendChild(findFieldText(tc("性别", "Gender"), gender));

    var cc = countryCodeOf(p.country);
    if (cc) {
      var cv = document.createElement("span");
      cv.className = "ssd-find-field-value";
      cv.appendChild(makeCountryFlag(cc));
      cv.appendChild(document.createTextNode(regionName(cc)));
      fields.appendChild(findField(tc("国籍", "Country"), cv));
    } else if (!emptyVal(p.country)) {
      fields.appendChild(findFieldText(tc("国籍", "Country"), String(p.country)));
    }

    if (!emptyVal(p.birth_date)) fields.appendChild(findFieldText(tc("生日", "Birthdate"), p.birth_date));
    if (!emptyVal(p.height)) fields.appendChild(findFieldText(tc("身高", "Height"), p.height + " cm"));
    var ms = boxMeasurements(p);
    if (ms) fields.appendChild(findFieldText(tc("三围", "Measurements"), ms));
    var cl = boxCareer(p);
    if (cl) fields.appendChild(findFieldText(tc("生涯", "Career"), cl));
    if ((p.aliases || []).length) {
      fields.appendChild(findFieldText(tc("别名", "Aliases"), (p.aliases || []).join(" / ")));
    }
    if (!emptyVal(p.disambiguation)) {
      fields.appendChild(findFieldText(tc("消歧说明", "Disambiguation"), p.disambiguation));
    }

    var urls = boxUrls(p);
    if (urls.length) {
      var uv = document.createElement("span");
      uv.className = "ssd-find-field-value ssd-find-links";
      urls.slice(0, 3).forEach(function (u) {
        var a = document.createElement("a");
        a.className = "ssd-find-link";
        a.href = u;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = urlHost(u);
        a.title = u;
        a.onclick = function (e) { e.stopPropagation(); };
        uv.appendChild(a);
      });
      if (urls.length > 3) {
        uv.appendChild(makeFindBadge("+" + (urls.length - 3)));
      }
      fields.appendChild(findField(tc("外部链接", "External links"), uv));
    }

    if (!emptyVal(p.scene_count)) {
      var scv = document.createElement("span");
      scv.className = "ssd-find-field-value";
      scv.appendChild(makeFindBadge(String(p.scene_count)));
      fields.appendChild(findField(tc("源参演数", "Scenes on source"), scv));
    }

    col.appendChild(fields);

    // ── Row feedback (after an action) ──
    var msg = _state.findRowMsg[key];
    if (msg) {
      var mEl = document.createElement("div");
      mEl.className = "ssd-find-rowmsg" + (msg.kind === "error" ? " ssd-find-rowmsg--error" : "");
      mEl.textContent = msg.text;
      col.appendChild(mEl);
    }

    // ── Actions: source link / Link (append) / Overwrite (replace) ──
    var actions = document.createElement("div");
    actions.className = "ssd-find-actions";
    var busy = _state.findBusyKey === key;

    var openBtn = appendExtIcon(makePanelBtn(r.boxName, "secondary", "md"));
    openBtn.title = tc("在源上打开该演员页面", "Open this performer on the source");
    openBtn.disabled = busy;
    openBtn.onclick = function (e) {
      e.stopPropagation();
      window.open(boxWebBase(r.box.endpoint) + "/performers/" + p.id, "_blank", "noopener,noreferrer");
    };
    actions.appendChild(openBtn);

    var linkBtn = makePanelBtn(tc("关联", "Link"), "primary", "md");
    linkBtn.title = tc("替换该源编号，其余字段与别名补齐（不改名）",
      "Replace this source's ID; fill the rest (name untouched)");
    linkBtn.disabled = busy;
    linkBtn.onclick = function (e) {
      e.stopPropagation();
      runFindAction(r, "link", linkBtn);
    };
    actions.appendChild(linkBtn);

    var owBtn = makePanelBtn(tc("覆盖", "Overwrite"), "accent", "md");
    owBtn.title = tc("以源为准覆盖本地，本地独有不删除",
      "Overwrite from the source; local-only values kept");
    owBtn.disabled = busy;
    owBtn.onclick = function (e) {
      e.stopPropagation();
      armConfirm(owBtn, tc("覆盖", "Overwrite"), tc("确认覆盖？", "Confirm overwrite?"), function () {
        runFindAction(r, "overwrite", owBtn);
      });
    };
    actions.appendChild(owBtn);

    if (busy) {
      var spin = document.createElement("div");
      spin.className = "ssd-spinner ssd-spinner-sm";
      actions.appendChild(spin);
    }

    col.appendChild(actions);
    detail.appendChild(col);
    return detail;
  }

  // Red two-step confirm (same pattern as the scene "Add to Library" button)
  function armConfirm(btn, labelIdle, labelArmed, run) {
    if (btn.getAttribute("data-ssd-armed") !== "1") {
      btn.setAttribute("data-ssd-armed", "1");
      btn.classList.add("ssd-btn-danger");
      btn.textContent = labelArmed;
      clearTimeout(btn._ssdArmTimer);
      btn._ssdArmTimer = setTimeout(function () {
        if (!btn.isConnected) return;
        btn.removeAttribute("data-ssd-armed");
        btn.classList.remove("ssd-btn-danger");
        btn.textContent = labelIdle;
      }, 4000);
      return;
    }
    clearTimeout(btn._ssdArmTimer);
    btn.removeAttribute("data-ssd-armed");
    btn.classList.remove("ssd-btn-danger");
    run();
  }

  // ─── 两处「忽略」按钮共用的外观（用户 2026-10-30）───────────────────────
  // 场景弹窗与演员弹层必须是同一套：实心底 + 深红禁止图标 → 二次点击整颗转红、
  // 图标与文字转白（.danger）。视觉定义只此一份（.ssd-dp-btn solid ssd-dp-banbtn），
  // 两处都走这里，不会再各自漂色。onConfirm 在第二次点击时触发，4 秒无操作自动复位。
  // 2026-12-12：开放 icon / armLabel / cls —— 设置页「重建本源镜像」要的正是同一种
  // 二次点击确认态（用户要求「用详情弹窗同款」），没必要再写一份。
  var BAN_SVG = '<svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true">' +
    '<path d="M367.2 412.5L99.5 144.8C77.1 176.1 64 214.5 64 256c0 106 86 192 192 192c41.5 0 79.9-13.1 111.2-35.5zm45.3-45.3C434.9 335.9 448 297.5 448 256c0-106-86-192-192-192c-41.5 0-79.9 13.1-111.2 35.5L412.5 367.2zM0 256a256 256 0 1 1 512 0A256 256 0 1 1 0 256z"/>' +
    "</svg>";
  function ssdBanButton(o) {
    var label = o.label || tc("忽略", "Ignore");
    var armLabel = o.armLabel || tc("确认忽略？", "Confirm?");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ssd-dp-btn solid ssd-dp-banbtn" + (o.cls ? " " + o.cls : "");
    btn.innerHTML = '<span class="ssd-dp-banico">' + (o.icon || BAN_SVG) + "</span><span>" + label + "</span>";
    if (o.title) btn.title = o.title;
    if (o.aria) btn.setAttribute("aria-label", o.aria);
    function disarm() {
      clearTimeout(btn._armT);
      btn.removeAttribute("data-armed");
      btn.classList.remove("danger");
      var lab = btn.querySelector("span:last-child");
      if (lab) lab.textContent = label;
    }
    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      if (btn.getAttribute("data-armed") !== "1") {
        btn.setAttribute("data-armed", "1");
        btn.classList.add("danger");
        var lab = btn.querySelector("span:last-child");
        if (lab) lab.textContent = armLabel;
        clearTimeout(btn._armT);
        btn._armT = setTimeout(function () { if (btn.isConnected) disarm(); }, 4000);
        return;
      }
      disarm();
      if (typeof o.onConfirm === "function") o.onConfirm();
    });
    return btn;
  }

  // ─── 场景详情弹窗的动作按钮（用户 2026-10-30）────────────────────────────
  // 三档（用户 2026-11-30 收口，原来四档里 tonal 和描边在浅色主题下几乎分不出）：
  // primary 实心主色（加入库）/ 描边（源站、找资源、Whisparr 同档）/ 中性实心
  // ui3（忽略，见上方 ssdBanButton）—— 三档各自可辨，又都是同一套圆角、字号。
  // 文案单独一层 span：状态切换（准备中… / 搜索中…）只改字，不会把图标抹掉。
  // 文案要短（用户 2026-11-09）：窄屏一行要放三颗，「搜索资源」「发送到
  // Whisparr」会被挤到贴边，改成「找资源」「Whisparr」，完整说明放 title。
  // 「找资源」而不是「搜索」：搜索区自己有个「搜索」小按钮（重搜当前词），
  // 两个同名按钮并排会分不清；「找资源」也跟结果区的「未找到资源」对得上。
  var ACT_ADD_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
    'stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  var ACT_FIND_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/>' +
    '<path d="M16.5 16.5L21 21"/></svg>';
  // 发送到 Whisparr：向上的箭头 + 托盘，和「加入库」的加号区分开
  var ACT_SEND_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 16V4"/><path d="M7.5 8.5L12 4l4.5 4.5"/>' +
    '<path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

  function ssdActButton(o) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ssd-dp-btn" + (o.tone ? " " + o.tone : "");
    if (o.icon) btn.innerHTML = '<span class="ssd-dp-bico">' + o.icon + "</span>";
    var tx = document.createElement("span");
    tx.className = "ssd-dp-btxt";
    tx.setAttribute("data-ssd-lbl", "");
    tx.textContent = o.label;
    btn.appendChild(tx);
    // trailing 图标（源站按钮的外链箭头）不随文案变化，单独一层
    if (o.trail) {
      var tr = document.createElement("span");
      tr.className = "ssd-dp-bico ssd-dp-bico-trail";
      tr.innerHTML = o.trail;
      btn.appendChild(tr);
    }
    if (o.title) btn.title = o.title;
    if (typeof o.on === "function") btn.onclick = o.on;
    return btn;
  }

  // 只改文案层；没有该层（老按钮 / 别处传进来的节点）时退回整颗改字
  function setActLabel(btn, txt) {
    if (!btn) return;
    var t = btn.querySelector("[data-ssd-lbl]");
    if (t) t.textContent = txt;
    else btn.textContent = txt;
  }

  // 窄屏每行放几颗由可见按钮数决定（4 颗 2×2，5 颗 3+2），这里只把数目写到
  // 行上，分列规则在 CSS。Whisparr 按钮会被状态查询隐藏，隐藏后要重算一次。
  function syncActCols(row) {
    if (!row) return;
    var n = 0;
    for (var i = 0; i < row.children.length; i++) {
      if (row.children[i].style.display !== "none") n++;
    }
    row.setAttribute("data-n", String(n));
  }

  // ─── Actions: Link (append) / Overwrite (source wins) ─────────────────────

  function runFindAction(r, mode, btn) {
    var key = findRowKey(r);
    if (_state.findBusyKey) return;
    _state.findBusyKey = key;
    delete _state.findRowMsg[key];
    btn.disabled = true;
    btn.textContent = tc("写入中…", "Writing…");

    var p = r.candidate;
    loadLocalPerformerFull(_state.performerId).then(function (local) {
      if (!local) throw new Error(tc("未找到演员", "Performer not found"));

      var input = { id: _state.performerId };
      input.stash_ids = mergeStashIds(local.stash_ids, r.box.endpoint, p.id);

      if (mode === "overwrite") {
        // Source is authoritative: aliases replaced wholesale, urls replaced,
        // image replaced (unless the source has none)
        input.alias_list = dedupeStrings([p.name].concat(p.aliases || []));
        input.urls = boxUrls(p);
        var selOw = selectedImageUrl(r);
        if (selOw) input.image = selOw;
      } else {
        // Append-only: aliases/urls merged and deduped, blank fields filled,
        // image only when the local performer has none
        input.alias_list = dedupeStrings((local.alias_list || []).concat([p.name]).concat(p.aliases || []));
        input.urls = dedupeStrings((local.urls || []).concat(boxUrls(p)));
        if (!hasCustomImage(local)) {
          var sel = selectedImageUrl(r);
          if (sel) input.image = sel;
        }
      }

      var details = buildPerfDetailInput(local, p, mode === "overwrite");
      Object.keys(details).forEach(function (k) { input[k] = details[k]; });

      return callGQL(PERF_UPDATE_MUTATION, { input: input }).then(function () {
        return { local: local, details: details };
      });
    }).then(function (res) {
      // Optimistic local update so the row badge flips to "linked" right away
      _state.performerStashIds = mergeStashIds(_state.performerStashIds, r.box.endpoint, p.id);
      _state.findBusyKey = "";
      var filled = Object.keys(res.details).length;
      _state.findRowMsg[key] = {
        kind: "ok",
        text: mode === "overwrite"
          ? tc("已覆盖：以源为准写入字段 " + filled + " 项，本地独有保留，正在重新查询…",
            "Overwritten — " + filled + " field(s) written from the source. Re-querying…")
          : tc("已关联：编号已写入，补齐字段 " + filled + " 项，正在重新查询…",
            "Linked — ID written, " + filled + " field(s) filled. Re-querying…"),
      };
      renderTabContent();
      setTimeout(loadMissingScenes, 900);
    }).catch(function (e) {
      _state.findBusyKey = "";
      _state.findRowMsg[key] = {
        kind: "error",
        text: tc("写入失败：", "Write failed: ") + (e && e.message ? e.message : String(e)),
      };
      renderTabContent();
    });
  }

  function runFindPerformer(term) {
    var boxes = (_state.allBoxes && _state.allBoxes.length) ? _state.allBoxes : _state.queryBoxes;
    boxes = (boxes || []).filter(function (b) { return b && b.endpoint; });
    if (boxes.length === 0) {
      _state.findState = "fail";
      _state.findMessage = tc("没有可查询的源", "no source to search");
      renderTabContent();
      return;
    }

    var results = [];
    var failures = [];
    var jobs = boxes.map(function (b) {
      return _boxRateLimiter.submit(function () {
        return callBoxGQL(b.endpoint, b.api_key, SEARCH_PERFORMER_QUERY, { term: term }, 12000);
      }).then(function (data) {
        var list = (data && data.searchPerformer) || [];
        list.forEach(function (p) {
          if (!p || p.deleted) return;
          results.push({ box: b, boxName: sourceLabel(b), candidate: p });
        });
      }).catch(function (e) {
        failures.push({ name: sourceLabel(b), kind: (e && e.ssdKind) || "unknown" });
      });
    });

    Promise.all(jobs).then(function () {
      var norm = normalizedName(term);
      results.sort(function (a, b) {
        var ra = normalizedName(a.candidate.name) === norm ? 0 : 1;
        var rb = normalizedName(b.candidate.name) === norm ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return String(a.candidate.name || "").localeCompare(String(b.candidate.name || ""));
      });
      _state.findResults = results;
      _state.findFailures = failures;
      if (results.length) {
        _state.findState = "done";
      } else if (failures.length === boxes.length) {
        _state.findState = "fail";
        _state.findMessage = failures.map(function (f) {
          return f.name + " " + boxErrText(f.kind, isZh());
        }).join(isZh() ? "；" : "; ");
      } else {
        _state.findState = "empty";
      }
      renderTabContent();
    });
  }

  // ─── "Open edit panel" + watch for a newly written stash-box ID ───────────
  // The plugin already sits on the performer page, so the manual path is the
  // native edit overlay itself: open it and poll until an ID shows up, then
  // re-query on our own instead of asking the user to come back and refresh.

  function openPerformerEditor() {
    // Native detail-header edit button (class "edit" is stable across locales)
    var btn = document.querySelector(".detail-header button.edit")
      || document.querySelector("button.edit.btn-primary")
      || document.querySelector("a[href$='/edit']");
    if (!btn) {
      _state.editWatchMissing = true;
      renderTabContent();
      return;
    }
    _state.editWatchMissing = false;
    btn.click();
    _state.editWatching = true;
    startEditWatch();
    renderTabContent();
  }

  function startEditWatch() {
    stopEditWatch();
    var ticks = 0;
    var seenOpen = false;
    // The edit overlay replaces the whole detail view, so the pane is unmounted
    // while it is up; poll the performer instead and re-query once an ID lands.
    _state._editTimer = setInterval(function () {
      ticks++;
      if (ticks > 90 || !_state.performerId || !isPerformerPage()) {
        stopEditWatch();
        _state.editWatching = false;
        if (isPerformerPage()) renderTabContent();
        return;
      }
      var editing = !!document.querySelector(".detail-header.edit")
        || !!document.querySelector(".modal.show");
      if (editing) seenOpen = true;
      loadLocalPerformer(_state.performerId).then(function (p) {
        if (p) {
          _state.performerStashIds = p.stash_ids || [];
          var linked = (_state.allBoxes || []).some(function (b) {
            return (_state.performerStashIds || []).some(function (sid) {
              return sid.endpoint && sid.stash_id && sid.endpoint.toLowerCase() === b.endpoint.toLowerCase();
            });
          });
          if (linked) {
            stopEditWatch();
            _state.editWatching = false;
            // 刚补上的关联 ID 会改变要查的源/编号，不能拿旧快照顶上
            loadMissingScenes(true);
            return;
          }
        }
        // Overlay closed without an ID → stop instead of nagging for 3 minutes
        if (seenOpen && !editing) {
          stopEditWatch();
          _state.editWatching = false;
          renderTabContent();
        }
      }).catch(function () { /* transient — keep polling */ });
    }, 2000);
  }

  function stopEditWatch() {
    if (_state._editTimer) {
      clearInterval(_state._editTimer);
      _state._editTimer = null;
    }
  }

  // ─── Scene rendering (grid / list) ───────────────────────────────────────

  // §6.3 / Q6：这位演员自己被忽略 → 整个 tab 换成占位 + 恢复按钮。
  // 光过滤结果会变成「一进 tab 就是空的」，用户不知道是没片还是被自己忽略了。
  function ignoredPerformerHit(stashIds) {
    if (!SSD.dpIgnore) return null;
    var recs = SSD.dpIgnore.performers();
    for (var i = 0; i < (stashIds || []).length; i++) {
      var sid = stashIds[i] || {};
      var k = SSD.dpIgnore.key(sid.endpoint, sid.stash_id);
      if (recs[k]) return { key: k, rec: recs[k], endpoint: sid.endpoint, stashId: sid.stash_id };
    }
    return null;
  }

  function buildIgnoredPerformerPane(hit) {
    var panel = document.createElement("div");
    panel.className = "ssd-panel ssd-panel--warn";
    var head = document.createElement("div");
    head.className = "ssd-panel-head";
    head.appendChild(panelIcon("warn"));
    var title = document.createElement("div");
    title.className = "ssd-panel-title";
    title.textContent = tc("这位演员已在发现页被忽略", "This performer is ignored on Discover");
    head.appendChild(title);
    panel.appendChild(head);

    var body = document.createElement("div");
    body.className = "ssd-panel-body";
    body.appendChild(panelDesc(tc(
      "忽略后「最新 / 关注 / 工作室」都不再查这位演员，点「恢复显示」立即生效。",
      "Ignored performers are skipped across Discover; Restore brings them back immediately.")));
    panel.appendChild(body);

    var actions = document.createElement("div");
    actions.className = "ssd-actions";
    var btn = makePanelBtn(tc("恢复显示", "Restore"), "primary");
    btn.onclick = function () {
      btn.disabled = true;
      SSD.dpIgnore.remove("performers", hit.key).then(function (r) {
        btn.disabled = false;
        if (!r.ok) {
          dpToast(ignFailText(r), { duration: 8000 });
          return;
        }
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        _state.cachedMissing = [];
        _state.allLoaded = false;
        _state.currentPage = 1;
        loadAndRender(_state.perPage);
      });
    };
    actions.appendChild(btn);
    panel.appendChild(actions);
    return panel;
  }

  // ─── 演员页「发现」tab 的多选（§P6）────────────────────────────────────
  // 交互骨架与发现页一致（勾选圈 / 全选本页 / 忽略 / 入库），但这一页是 Stash
  // 原生卡片网格，样式作用域不同，所以状态与 DOM 是独立一套；底层共用
  // dpIgnore 存储与 planSceneImport/submitSceneImport。
  var _tabSel = { on: false, keys: {}, items: [], busy: false, prog: "" };

  var SSD_ICON_CHECK =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';

  // 复选框两态（用户 2026-10-30）：全选用 空盒 / 盒+勾 表示开没开。
  // 多选入口不用勾选框（那会把「进多选」读成「已经全选」），改用「三行带勾」——
  // 它指的是批量操作这个能力，与全选那套是两种语言，不会混淆。
  // 图标共用 24 格 viewBox + 15px 显示尺寸，× 与全选视觉等大（之前 ×
  // 是文字 &times;，字号撑不出 15px，看起来比全选小一圈）。
  var SSD_ICON_BOX =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="3" width="18" height="18" rx="3.5"/></svg>';
  var SSD_ICON_BOX_ON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="3" width="18" height="18" rx="3.5"/><path d="M7.5 12.3l3.2 3.2 5.8-6.4"/></svg>';
  // 多选用「框里一支笔」的编辑图标（用户 2026-10-30）：框 = 要操作的这一屏卡片，
  // 笔 = 在上面做编辑。既不会像勾选框那样把「进多选」读成「已经全选」，也不会像
  // 「三行带勾」那样跟旁边的列表视图撞脸。发现页 I.selToggle 同款路径。
  var SSD_ICON_EDIT =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12.5 3H5.5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6.5"/>' +
    '<path d="M17.6 3.6l2.8 2.8L11.6 15l-3.7.9.9-3.7z"/></svg>';
  var SSD_ICON_X =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l15 15M19.5 4.5l-15 15"/></svg>';

  function tabSelKey(item) {
    var ep = item.endpoint || (item.box && item.box.endpoint) || "";
    return String(ep).toLowerCase() + ":" +
      String((item.scene && item.scene.id) || "").toLowerCase();
  }
  function tabSelHas(item) { return !!_tabSel.keys[tabSelKey(item)]; }

  // 当前页可选项：从 DOM 反查（同一套 __ssdItem），与用户看到的完全一致
  function tabSelPageItems() {
    var pane = document.querySelector(".ssd-tab-pane");
    var out = [];
    if (!pane) return out;
    pane.querySelectorAll(".ssd-scene-card, .ssd-scene-table tbody tr").forEach(function (n) {
      if (n.__ssdItem) out.push(n.__ssdItem);
    });
    return out;
  }

  function tabSelCount() {
    var n = _tabSel.items.length;
    var pageN = tabSelPageItems().length;
    var pane = document.querySelector(".ssd-tab-pane");
    var cnt = pane && pane.querySelector(".ssd-tabsel-count");
    if (cnt) {
      // Stash 原生多选就只给一个数字，不要「已选 N 部 · 本页 M 部」这类文案
      if (_tabSel.busy) cnt.textContent = _tabSel.prog || "…";
      else cnt.textContent = String(n);
      cnt.title = tc("已选 " + n + " 部 · 本页 " + pageN + " 部", n + " selected · " + pageN + " on page");
    }
    var ign = pane && pane.querySelector(".ssd-tabsel-ignore");
    var imp = pane && pane.querySelector(".ssd-tabsel-import");
    if (ign) ign.disabled = !n || _tabSel.busy;
    if (imp) imp.disabled = !n || _tabSel.busy;
    var all = pane && pane.querySelector(".ssd-tabsel-all");
    if (all) {
      var allOn = pageN > 0 && n >= pageN;
      all.classList.toggle("on", allOn);
      // 复选框图案自己就是状态显示：本页全选后填成「已勾选」，否则空盒
      all.innerHTML = allOn ? SSD_ICON_BOX_ON : SSD_ICON_BOX;
      all.title = allOn ? tc("取消全选", "Deselect this page") : tc("全选本页", "Select this page");
    }
  }
  function tabSelProg(t) {
    _tabSel.prog = t;
    tabSelCount();
  }

  // 就地打标记（不重绘：勾选一下就把 40 张卡重建一遍，滚动位置会跳）
  function tabSelPaint() {
    var pane = document.querySelector(".ssd-tab-pane");
    if (!pane) return;
    pane.querySelectorAll(".ssd-scene-card, .ssd-scene-table tbody tr").forEach(function (host) {
      var it = host.__ssdItem;
      if (!it) return;
      var on = tabSelHas(it);
      host.classList.toggle("is-sel", on);
      var box = host.querySelector(".ssd-dp-selbox");
      if (!box) {
        box = document.createElement("span");
        box.className = "ssd-dp-selbox";
        // 列表模式挂在封面格里（整行没有可定位的封面容器）
        var cell = host.tagName === "TR" ? host.querySelector("td") : host;
        if (cell) cell.appendChild(box);
      }
      box.innerHTML = on ? SSD_ICON_CHECK : "";
    });
    tabSelCount();
  }

  function tabSelToggle(item) {
    if (!item) return;
    var k = tabSelKey(item);
    if (_tabSel.keys[k]) {
      delete _tabSel.keys[k];
      _tabSel.items = _tabSel.items.filter(function (x) { return tabSelKey(x) !== k; });
    } else {
      _tabSel.keys[k] = 1;
      _tabSel.items.push(item);
    }
    tabSelPaint();
  }

  function tabSelAll() {
    var page = tabSelPageItems();
    if (!page.length) return;
    var allOn = page.every(tabSelHas);
    var keep = _tabSel.items.filter(function (it) { return page.indexOf(it) === -1; });
    _tabSel.items = keep.slice();
    _tabSel.keys = {};
    keep.forEach(function (it) { _tabSel.keys[tabSelKey(it)] = 1; });
    if (!allOn) {
      page.forEach(function (it) {
        _tabSel.keys[tabSelKey(it)] = 1;
        _tabSel.items.push(it);
      });
    }
    tabSelPaint();
  }

  function tabSelEnter() {
    if (_tabSel.busy || _tabSel.on) return;
    _tabSel.on = true;
    _tabSel.keys = {};
    _tabSel.items = [];
    _tabSel.prog = "";
    bindTabSelEsc();
    renderTabContent();
  }
  // Esc 退出（§8）：弹窗开着时让给弹窗，否则一次 Esc 关两样东西
  var _tabEscBound = false;
  function bindTabSelEsc() {
    if (_tabEscBound) return;
    _tabEscBound = true;
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !_tabSel.on || _tabSel.busy) return;
      if (document.querySelector(".ssd-modal")) return;
      tabSelExit();
    });
  }
  function tabSelExit() {
    if (!_tabSel.on || _tabSel.busy) return;
    _tabSel.on = false;
    _tabSel.keys = {};
    _tabSel.items = [];
    _tabSel.prog = "";
    renderTabContent();
  }

  // 批量忽略：只写忽略记录，**不从 cachedMissing 摘掉**（用户 2026-10-30）。
  // 卡片由 getFilteredMissing 的过滤器隐藏；摘掉的话「临时查看已忽略」就再也
  // 拿不回来 —— 而这条记录本身还躺在忽略库里，两处状态就对不上。
  function tabSelIgnore() {
    if (_tabSel.busy) return;
    var items = _tabSel.items.slice();
    if (!items.length) return;
    var keys = [], dropped = 0, failed = 0, already = 0, firstErr = "";
    // 串行提交：每忽略一条都要带上一份的 rev 去写服务器，并发会自己撞自己
    var chain = Promise.resolve();
    items.forEach(function (item) {
      // 已在忽略列表里的跳过（用户 2026-10-30）：重复忽略本身是幂等的 —— 不写重复键、
      // 不改原记录的 at。真正的坑在撤销：keys 里若混进早就被忽略的场景，一次撤销会把
      // 更早那次的决策一起删掉。跳过它，撤销就只回滚本次新增。
      if (isItemIgnored(item)) { already++; return; }
      chain = chain.then(function () {
        return SSD.dpIgnore.ignoreScene(item).then(function (r) {
          if (r && r.ok) {
            keys.push(r.key);
            dropped += r.dropped || 0;
          } else {
            failed++;
            if (!firstErr) firstErr = (r && (r.stale ? tc("另一台设备刚改过忽略名单", "another device changed the list") : r.error)) || "";
          }
        });
      });
    });
    chain.then(function () {
      _tabSel.on = false;
      _tabSel.keys = {};
      _tabSel.items = [];
      renderTabContent();
      if (!keys.length) {
        if (already) {
          SSD.toast(tc("选中的 " + already + " 部都已在忽略列表里，无需重复忽略",
                       "Selected " + already + " scenes are already ignored"), { duration: 4000 });
          return;
        }
        // 这里是演员页的批量忽略，没有场景弹窗 → 弹窗内的提示条没有宿主，
        // 必须走底部 toast，否则这句错误会静默消失（同上一分支）。
        SSD.toast(ignFailText({ error: firstErr }), { duration: 8000 });
        return;
      }
      var msg = tc("已忽略 " + keys.length + " 部场景", keys.length + " scenes ignored") +
        (failed ? tc(" · " + failed + " 部没存上", " · " + failed + " failed to save") : "") +
        (already ? tc(" · " + already + " 部已在列表，跳过", " · " + already + " already ignored, skipped") : "");
      if (dropped) msg += tc(" · 超出上限，淘汰最旧 " + dropped + " 条",
                             " · cap reached, dropped " + dropped + " oldest");
      SSD.toast(msg, {
        actionText: tc("撤销", "Undo"),
        duration: 6000,
        onAction: function () {
          var undo = Promise.resolve(), failedUndo = 0;
          keys.forEach(function (k) {
            undo = undo.then(function () {
              return SSD.dpIgnore.remove("scenes", k).then(function (r) { if (!r.ok) failedUndo++; });
            });
          });
          undo.then(function () {
            if (failedUndo) SSD.toast(ignFailText({ error: tc("有 " + failedUndo + " 条没恢复", failedUndo + " could not be restored") }), { duration: 8000 });
          });
          // 走一遍完整装载而不是只清 cachedMissing 再 render：后者会让这一屏空着等
          // 用户手动刷新（2026-10-30 实测）。忽略只影响渲染期的过滤，条目一直留在
          // 结果里，所以这次装载命中快照也能把卡片捞回来，不必碰源。
          loadMissingScenes();
        },
      });
    });
  }

  // 批量入库：串行 + 150ms 间隔，吃设置里的字段默认值（与发现页同一套）
  function tabSelImport() {
    if (_tabSel.busy) return;
    var items = _tabSel.items.slice();
    if (!items.length) return;
    _tabSel.busy = true;
    tabSelProg(tc("准备中…", "Preparing…"));
    var total = items.length, at = 0, ok = 0, skip = 0, lastErr = "";
    var perfSkipped = 0;   // 本批被性别偏好剪掉的演员人次
    var failed = [], codeSet = {};

    callGQL("query{findScenes(filter:{per_page:-1}){scenes{code}}}").then(function (d) {
      (((d || {}).findScenes || {}).scenes || []).forEach(function (s) {
        if (s.code) codeSet[String(s.code).trim().toLowerCase()] = 1;
      });
    }).catch(function () {}).then(next);

    function next() {
      if (at >= total) return finish();
      var item = items[at++];
      var sc = item.scene || {};
      tabSelProg(tc(at + "/" + total + " 入库中…", at + "/" + total + " importing…"));
      var ck = sc.code ? String(sc.code).trim().toLowerCase() : "";
      if (ck && codeSet[ck]) { skip++; return tick(); }
      planSceneImport(item, sc).then(function (draft) {
        perfSkipped += (draft && draft.perf && draft.perf.skippedGender) || 0;
        return submitSceneImport(draft, pickFromPrefs(draft));
      }).then(function (created) {
        if (created && created.existed) skip++; else ok++;
        var i = _state.cachedMissing.indexOf(item);
        if (i !== -1) _state.cachedMissing.splice(i, 1);
        tick();
      }).catch(function (e) {
        lastErr = (e && e.message) || String(e);
        console.warn("[SSD] tab batch import failed:", sc.id, e);
        failed.push(item);
        tick();
      });
    }
    function tick() { setTimeout(next, 150); }
    function finish() {
      _tabSel.busy = false;
      _tabSel.prog = "";
      // 失败项留在选择集里，原地重试
      _tabSel.on = failed.length > 0;
      _tabSel.items = failed.slice();
      _tabSel.keys = {};
      failed.forEach(function (it) { _tabSel.keys[tabSelKey(it)] = 1; });
      renderTabContent();
      SSD.toast("", {
        html: importSummaryHtml(ok, skip, failed.length, perfSkipped),
        title: failed.length && lastErr ? lastErr : "",
        duration: 6000,
      });
    }
  }

  // 多选操作组：并进原生筛选栏（.filtered-list-toolbar），不再另起一行。
  // 按钮一律用原生 .btn 类 —— 颜色/高度/hover/圆角全部跟 Stash 自己的工具栏
  // 按钮一致，插件不再另造一套深色胶囊（用户 2026-10-29）。
  function buildTabSelbar() {
    var bar = document.createElement("div");
    bar.className = "ssd-tabsel";
    // 「退出 / 数量 / 全选」是同一个连体控件：包进原生 .btn-group 才有那圈
    // 大外框（bootstrap 的 `> .btn:not(:first-child){margin-left:-1px}` 把边框
    // 叠成一条，首尾各留一半圆角）。三个各自带圆角就是三个独立按钮（用户
    // 2026-10-30）。数量格是 span，挂 .btn 才吃得到同一套边框/底色。
    var core = document.createElement("div");
    core.className = "btn-group";
    core.setAttribute("role", "group");
    var x = document.createElement("button");
    x.type = "button";
    x.className = "btn btn-secondary ssd-tabsel-x";
    x.innerHTML = SSD_ICON_X;
    x.title = tc("退出多选（Esc）", "Exit selection (Esc)");
    x.onclick = tabSelExit;
    core.appendChild(x);

    var cnt = document.createElement("span");
    cnt.className = "btn btn-secondary ssd-tabsel-count";
    cnt.setAttribute("aria-live", "polite");
    core.appendChild(cnt);

    var all = document.createElement("button");
    all.type = "button";
    all.className = "btn btn-secondary ssd-tabsel-all";
    all.innerHTML = SSD_ICON_BOX;
    all.title = tc("全选本页", "Select this page");
    all.onclick = tabSelAll;
    core.appendChild(all);
    bar.appendChild(core);

    var ign = document.createElement("button");
    ign.type = "button";
    ign.className = "btn btn-secondary ssd-tabsel-ignore";
    ign.textContent = tc("忽略", "Ignore");
    ign.onclick = tabSelIgnore;
    bar.appendChild(ign);

    var imp = document.createElement("button");
    imp.type = "button";
    imp.className = "btn btn-primary ssd-tabsel-import";
    imp.textContent = tc("入库", "Add");
    imp.onclick = tabSelImport;
    bar.appendChild(imp);
    return bar;
  }

  // 卡片/表格行 → 条目。捕获阶段拦：卡片自身的 card.onclick = openModal
  // 走冒泡，这里 stopPropagation 之后弹窗不会开
  function bindTabSel(host) {
    host.addEventListener("click", function (e) {
      if (!_tabSel.on) return;
      var t = e.target;
      if (!t || !t.closest) return;
      var node = t.closest(".ssd-scene-card") || t.closest(".ssd-scene-table tbody tr");
      if (!node || !node.__ssdItem) return;
      e.preventDefault();
      e.stopPropagation();
      tabSelToggle(node.__ssdItem);
    }, true);
  }

  function renderTabContent() {
    // Drop any orphaned hover popovers from a previous render
    document.querySelectorAll(".popover.hover-popover-content").forEach(function (p) { p.remove(); });

    var pane = document.querySelector(".ssd-tab-pane");
    if (!pane) return;
    pane.innerHTML = "";
    // 选择态的作用域类：卡片定位、行高亮、分页隐藏都挂在这上面
    pane.classList.toggle("is-selecting", !!_tabSel.on);

    var ignHit = ignoredPerformerHit(_state.performerStashIds);
    if (ignHit) {
      pane.appendChild(buildIgnoredPerformerPane(ignHit));
      return;
    }

    // The filter toolbar only means something when there are cards to filter or
    // lay out; the fallback panels carry their own actions instead
    var panelState = resolveViewState();
    var showToolbar = panelState === "content" || panelState === "no-match";

    // ── Filter toolbar (1:1 Stash native .filtered-list-toolbar) ──
    var toolbar = document.createElement("div");
    toolbar.setAttribute("role", "toolbar");
    toolbar.className = "filtered-list-toolbar btn-toolbar";

    // Search — native .clearable-input-group (clear button appears when text present)
    var searchGroup = document.createElement("div");
    searchGroup.className = "clearable-input-group search-term-input";

    var searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "clearable-text-field form-control";
    searchInput.placeholder = tc("搜索…", "Search…");
    searchInput.value = _state.searchQuery || "";
    var _searchTimer = null;
    // IME safety: skip input events during composition (Chinese/Japanese typing),
    // commit once on compositionend; selection is restored after re-render below.
    searchInput.oninput = function (e) {
      if (e && e.isComposing) return;
      clearTimeout(_searchTimer);
      var val = this.value;
      _state.searchCaret = this.selectionStart;
      _searchTimer = setTimeout(function () {
        _state.searchQuery = val;
        _state.currentPage = 1;
        _state.refocusSearch = true;
        renderTabContent();
      }, 250);
    };
    searchInput.addEventListener("compositionend", function () {
      clearTimeout(_searchTimer);
      _state.searchCaret = searchInput.selectionStart;
      _state.searchQuery = searchInput.value;
      _state.currentPage = 1;
      _state.refocusSearch = true;
      renderTabContent();
    });
    searchGroup.appendChild(searchInput);

    if ((_state.searchQuery || "").length > 0) {
      var clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "clearable-text-field-clear btn btn-secondary";
      clearBtn.title = tc("清除", "Clear");
      // 与原生 ClearableTextField 同一个图标（FA6 xmark 内联 SVG）：以前用文本
      // "&times;"，字形比图标窄一半（实测 9.7px vs 16.6px），看着比原生小一圈。
      clearBtn.innerHTML = '<svg data-prefix="fas" data-icon="xmark" class="svg-inline--fa fa-xmark fa-icon" role="img" viewBox="0 0 384 512" aria-hidden="true"><path fill="currentColor" d="M55.1 73.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L147.2 256 9.9 393.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192.5 301.3 329.9 438.6c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.8 256 375.1 118.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192.5 210.7 55.1 73.4z"></path></svg>';
      clearBtn.onclick = function () {
        clearTimeout(_searchTimer);
        _state.searchQuery = "";
        _state.currentPage = 1;
        _state.refocusSearch = true;
        renderTabContent();
      };
      searchGroup.appendChild(clearBtn);
    }
    toolbar.appendChild(searchGroup);

    // 标签筛选（K1）：紧跟搜索框，样式同原生按钮。规则存在 _state 里，工具栏
    // 每次整块重绘都靠 tagUi 把面板原样恢复 —— 连点几个标签面板不会合上。
    // 只筛已拉到的缓存；是否「问源站」是发现页的那个开关，不在这里。
    if (tagButtonEnabled()) {
      var tagSearchSrc = tagSearchBox();
      var tagWrap = tfMount({
        rules: tabTagRules(),
        ui: tabTagUi(),
        variant: "native",
        scenes: function () {
          // 已经带标签问过源站：继续列「不带标签时」那一批的标签，否则每选一个
          // 标签，可选项就跟着缩一圈，最后什么都不剩
          if (_state.tagLoadSig && _state.tagUniverse.length) return _state.tagUniverse;
          return getSearchFilteredMissing().map(function (item) { return item.scene || {}; });
        },
        onChange: function () {
          _state.currentPage = 1;
          tagRulesChanged();
          renderTabContent();
        },
        // 面板底部的「源站上的其他标签」：只查标签词典（名字→id），不搜场景
        remoteLabel: tagSearchSrc ? sourceLabel(tagSearchSrc) : "",
        remoteSearch: tagSearchSrc ? function (q) {
          return boxTagSearch(tagSearchSrc, q, 12).then(function (list) {
            var m = tagIdMap(tagSearchSrc.endpoint);
            list.forEach(function (t) { var k = tfKey(t.name); if (k && t.id) m[k] = String(t.id); });
            return list;
          });
        } : null,
      });
      toolbar.appendChild(tagWrap);
    }

    // 发行时间（K2）：本地窗口的下界。默认项就是设置里的「近期窗口」，
    // 选了别的只影响这个 tab（会话内有效，换演员复位）
    var rangeWrap = drMount({
      value: _state.rangeKey,
      since: _state.rangeSince,
      // 文案只写「近 180 天」：加「默认」反而像另一个选项（用户 2026-11-26）。
      // 设置里窗口为 0（不限）时没有「近 0 天」这种写法，保留「（默认）」好跟
      // 「不限时间」那一项区分。预填日期 = 当前窗口起点，切到「自某日起…」
      // 时不会立刻重查
      defaultLabel: _state.recentDays > 0
        ? tc("近 " + _state.recentDays + " 天", "Past " + _state.recentDays + " days")
        : tc("不限时间（默认）", "All time (default)"),
      defaultSince: tabWindowStart(),
      minDate: DR_MIN_DATE,
      onChange: function (key, since) { setTabRange(key, since); },
      variant: "native",
    });
    toolbar.appendChild(rangeWrap);

    // Sort — field dropdown + caret button flips direction
    // 热度 = stash-box 上匹配过该场景的用户数（全时段）。TPDB 没有这项数据；不认这个
    // 枚举的老源也不列 —— 点了只会失败一次再回落。
    var popOk = (_state.queryBoxes || []).some(function (b) {
      return !isTPDBBox(b) && !_state.popUnsupported[b.endpoint];
    });
    var SORT_FIELDS = [
      ["DATE", tc("日期", "Date")],
      ["TITLE", tc("标题", "Title")],
      ["DURATION", tc("时长", "Duration")],
      ["PERFORMERS", tc("演员数", "Performers")],
    ];
    if (popOk || _state.sortField === "POPULARITY") {
      SORT_FIELDS.push(["POPULARITY", tc("热度", "Popularity")]);
    }
    var curField = _state.sortField || "DATE";
    var curLabel = SORT_FIELDS[0][1];
    SORT_FIELDS.forEach(function (f) { if (f[0] === curField) curLabel = f[1]; });

    var sortGroup = document.createElement("div");
    sortGroup.setAttribute("role", "group");
    sortGroup.className = "sort-by-select dropdown btn-group";

    var sortPrep = document.createElement("div");
    sortPrep.className = "input-group-prepend";
    var sortMenu = document.createElement("div");
    sortMenu.className = "dropdown-menu";

    // 窄屏避让：菜单按 left:0 展开（BS4），按钮靠右缘时会溢出视口。
    // 打开后量一次：越右界就翻成右对齐；翻完仍越界（视口比菜单还窄，或按钮
    // 自己在屏幕外）再限宽 + 平移兜底，四个选项都得留在屏幕里。
    function placeSortMenu() {
      sortMenu.classList.remove("ssd-pop-end");
      sortMenu.style.maxWidth = "";
      sortMenu.style.transform = "";
      var vw = document.documentElement.clientWidth;
      if (sortMenu.getBoundingClientRect().right > vw - 8) sortMenu.classList.add("ssd-pop-end");
      var r = sortMenu.getBoundingClientRect();
      if (r.right > vw - 8) {
        sortMenu.style.maxWidth = (vw - 16) + "px";
        r = sortMenu.getBoundingClientRect();
      }
      var dx = r.right > vw - 8 ? (vw - 8) - r.right : (r.left < 8 ? 8 - r.left : 0);
      if (dx) sortMenu.style.transform = "translateX(" + Math.round(dx) + "px)";
    }

    var sortToggle = document.createElement("button");
    sortToggle.type = "button";
    sortToggle.className = "dropdown-toggle btn btn-secondary";
    sortToggle.title = tc("排序字段：", "Sort field: ") + curLabel;
    sortToggle.setAttribute("aria-haspopup", "true");
    sortToggle.setAttribute("aria-expanded", "false");
    sortToggle.textContent = curLabel;
    sortToggle.onclick = function () {
      var open = sortGroup.classList.toggle("show");
      sortMenu.classList.toggle("show", open);
      sortToggle.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) placeSortMenu();
    };
    sortPrep.appendChild(sortToggle);
    sortGroup.appendChild(sortPrep);

    SORT_FIELDS.forEach(function (f) {
      var item = document.createElement("a");
      item.href = "javascript:void(0)";
      item.className = "dropdown-item" + (f[0] === curField ? " active" : "");
      item.setAttribute("role", "button");
      item.textContent = f[1];
      if (f[0] === "POPULARITY") {
        item.title = tc("按 stash-box 上匹配过该场景的用户数排序",
                       "By how many users matched the scene on the stash-box");
      }
      item.onclick = function () {
        sortGroup.classList.remove("show");
        sortMenu.classList.remove("show");
        sortToggle.setAttribute("aria-expanded", "false");
        changeSortField(f[0]);
      };
      sortMenu.appendChild(item);
    });
    sortGroup.appendChild(sortMenu);

    var isDesc = _state.sortDir !== "ASC";
    // 热度只有「最多人匹配在前」一种方向：升序没有意义，直接禁用（用户 2026-11-26）
    var popSort = curField === "POPULARITY";
    var dirBtn = document.createElement("button");
    dirBtn.type = "button";
    dirBtn.className = "btn btn-secondary";
    dirBtn.disabled = popSort;
    dirBtn.title = popSort
      ? tc("按热度排序只有「最多人匹配」在前，没有升序", "Popularity only sorts most-matched first")
      : (isDesc ? tc("降序", "Descending") : tc("升序", "Ascending"));
    dirBtn.innerHTML =
      '<svg data-prefix="fas" data-icon="caret-down" class="svg-inline--fa fa-caret-down fa-icon" role="img" viewBox="0 0 320 512" aria-hidden="true"' +
      (isDesc ? "" : ' style="transform:rotate(180deg)"') +
      '><path fill="currentColor" d="M140.3 376.8c12.6 10.2 31.1 9.5 42.8-2.2l128-128c9.2-9.2 11.9-22.9 6.9-34.9S301.4 192 288.5 192l-256 0c-12.9 0-24.6 7.8-29.6 19.8S.7 237.5 9.9 246.6l128 128 2.4 2.2z"></path></svg>';
    dirBtn.onclick = function () { changeSort(isDesc ? "ASC" : "DESC"); };
    sortGroup.appendChild(dirBtn);
    toolbar.appendChild(sortGroup);

    // Per-page — native .page-size-selector
    var ppWrap = document.createElement("div");
    ppWrap.className = "page-size-selector";
    var ppSel = document.createElement("select");
    ppSel.className = "btn-secondary form-control";
    PAGE_SIZE_OPTS.forEach(function (n) {
      var opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = String(n);
      if (_state.perPage === n) opt.selected = true;
      ppSel.appendChild(opt);
    });
    ppSel.onchange = function () { changePerPage(parseInt(this.value, 10)); };
    ppWrap.appendChild(ppSel);
    toolbar.appendChild(ppWrap);

    // 多选入口（§P6）：只在有卡片可选的 content / no-match 态出现。
    // 位置在「每页 N 个」右侧（用户 2026-10-30）；刷新按钮已挪到工具栏最右
    // 的「列表」右侧（2026-11-26），这里不再紧邻它。
    if (showToolbar) {
      var selBtn = document.createElement("button");
      selBtn.type = "button";
      selBtn.className = "btn btn-secondary ssd-tabsel-btn" + (_tabSel.on ? " active" : "");
      selBtn.innerHTML = SSD_ICON_EDIT;
      selBtn.title = tc("多选", "Select");
      selBtn.setAttribute("aria-label", tc("多选", "Select"));
      selBtn.onclick = function () {
        if (_tabSel.on) tabSelExit(); else tabSelEnter();
      };
      toolbar.appendChild(selBtn);
    }

    // Refresh — plugin-specific (re-query stash-box). 纯图标（用户 2026-11-26）：
    // 一排按钮里「刷新」两个字最占宽，图标 + title 足够；位置挪到「列表」按钮
    // 右侧 —— 它是会打断浏览的动作，排在这条工具栏的最末
    var refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn btn-secondary ssd-tab-refresh";
    refreshBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="23 4 23 10 17 10"/>' +
      '<path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
    refreshBtn.title = tc("重新查询 stash-box", "Re-query stash-box");
    refreshBtn.setAttribute("aria-label", tc("刷新", "Refresh"));
    refreshBtn.onclick = function () {
      _state.searchQuery = "";
      // 刷新 = 重查这一屏：标签筛选也一起清掉，否则重查完还是被旧规则筛着
      tfClear(tabTagRules());
      loadMissingScenes(true);
    };

    // Display mode — native grid/list toggle (same btn-group + icons as the
    // scenes page toolbar); persisted in localStorage
    var displayGroup = document.createElement("div");
    displayGroup.setAttribute("role", "group");
    displayGroup.className = "btn-group";

    var switchDisplayMode = function (mode) {
      if (_state.displayMode === mode) return;
      _state.displayMode = mode;
      try { localStorage.setItem("ssdDisplayMode", mode); } catch (e) {}
      renderTabContent();
    };

    var gridModeBtn = document.createElement("button");
    gridModeBtn.type = "button";
    gridModeBtn.className = "btn btn-secondary" + (_state.displayMode === "grid" ? " active" : "");
    gridModeBtn.title = tc("网格显示", "Grid view");
    gridModeBtn.innerHTML =
      '<svg data-prefix="fas" data-icon="table-cells-large" class="svg-inline--fa fa-table-cells-large fa-icon" role="img" viewBox="0 0 448 512" aria-hidden="true"><path fill="currentColor" d="M384 96l-128 0 0 128 128 0 0-128zm64 128l0 192c0 35.3-28.7 64-64 64L64 480c-35.3 0-64-28.7-64-64L0 96C0 60.7 28.7 32 64 32l320 0c35.3 0 64 28.7 64 64l0 128zM64 288l0 128 128 0 0-128-128 0zm128-64l0-128-128 0 0 128 128 0zm64 64l0 128 128 0 0-128-128 0z"></path></svg>';
    gridModeBtn.onclick = function () { switchDisplayMode("grid"); };

    var listModeBtn = document.createElement("button");
    listModeBtn.type = "button";
    listModeBtn.className = "btn btn-secondary" + (_state.displayMode === "list" ? " active" : "");
    listModeBtn.title = tc("列表显示", "List view");
    listModeBtn.innerHTML =
      '<svg data-prefix="fas" data-icon="list" class="svg-inline--fa fa-list fa-icon" role="img" viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M40 48C26.7 48 16 58.7 16 72l0 48c0 13.3 10.7 24 24 24l48 0c13.3 0 24-10.7 24-24l0-48c0-13.3-10.7-24-24-24L40 48zM192 64c-17.7 0-32 14.3-32 32s14.3 32 32 32l288 0c17.7 0 32-14.3 32-32s-14.3-32-32-32L192 64zm0 160c-17.7 0-32 14.3-32 32s14.3 32 32 32l288 0c17.7 0 32-14.3 32-32s-14.3-32-32-32l-288 0zm0 160c-17.7 0-32 14.3-32 32s14.3 32 32 32l288 0c17.7 0 32-14.3 32-32s-14.3-32-32-32l-288 0zM16 232l0 48c0 13.3 10.7 24 24 24l48 0c13.3 0 24-10.7 24-24l0-48c0-13.3-10.7-24-24-24l-48 0c-13.3 0-24 10.7-24 24zM40 368c-13.3 0-24 10.7-24 24l0 48c0 13.3 10.7 24 24 24l48 0c13.3 0 24-10.7 24-24l0-48c0-13.3-10.7-24-24-24l-48 0z"></path></svg>';
    listModeBtn.onclick = function () { switchDisplayMode("list"); };

    displayGroup.appendChild(gridModeBtn);
    displayGroup.appendChild(listModeBtn);
    toolbar.appendChild(displayGroup);
    toolbar.appendChild(refreshBtn);

    // Card size — native zoom slider (0-3); grid only, list rows are fixed
    if (_state.displayMode !== "list") {
      var zoomWrap = document.createElement("div");
      zoomWrap.className = "zoom-slider-container";
      var zoomInput = document.createElement("input");
      zoomInput.type = "range";
      zoomInput.className = "zoom-slider form-control-range";
      zoomInput.min = "0";
      zoomInput.max = "3";
      zoomInput.value = String(_state.zoom);
      zoomInput.title = tc("卡片大小", "Card size");
      zoomInput.oninput = function () {
        _state.zoom = parseInt(this.value, 10) || 0;
        // 每个网格把自己的档位记在 data-zoom 上（供窗口 resize 逐网格重排），
        // 而 layoutCardGrid 优先读它而不是 _state.zoom —— 拖动时不同步写回，
        // 重排就永远按渲染时那一档算，滑块看起来毫无反应（用户 2026-10-28 反馈）。
        pane.querySelectorAll(".ssd-card-grid").forEach(function (g) {
          g.setAttribute("data-zoom", String(_state.zoom));
        });
        layoutCardGrid();
      };
      zoomWrap.appendChild(zoomInput);
      toolbar.appendChild(zoomWrap);
    }

    // 多选态：工具栏原地变身（用户 2026-10-29）—— 不另起一行操作区，就是把
    // 搜索框那一段换成按钮组，形态与发现页一致。隐藏哪些控件见 CSS
    // .filtered-list-toolbar.is-selecting。
    if (showToolbar && _tabSel.on) {
      toolbar.classList.add("is-selecting");
      // 顺序与发现页一致：操作组在前，视图切换垫后
      toolbar.insertBefore(buildTabSelbar(), displayGroup);
    }

    if (showToolbar) pane.appendChild(toolbar);

    if (showToolbar && _state.refocusSearch) {
      _state.refocusSearch = false;
      // Restore caret position (focus() alone jumps the caret to the end)
      var caret = _state.searchCaret;
      searchInput.focus();
      if (typeof caret === "number" && caret >= 0 && caret <= searchInput.value.length) {
        try { searchInput.setSelectionRange(caret, caret); } catch (err) { /* type=search etc. */ }
      }
    }

    // ── Non-content states → a single panel instead of bare text ──
    // (scanning / unreachable source / performer without an ID / empty run / fatal)
    var vs = panelState;
    if (vs !== "content") {
      pane.appendChild(buildStatePanel(vs));
      return;
    }

    // The search filtered the discovered cache down to nothing → the no-match
    // panel. This has to be decided before the meta row / inline lookup block
    // are appended, otherwise they stay behind above the panel (and the lookup
    // block would be rendered a second time inside the panel).
    var filtered = getFilteredMissing();
    if (filtered.length === 0) {
      // 一条都不剩时分清「搜索没命中」和「都忽略了」：后者给一个临时查看入口，
      // 而不是让用户对着「清除搜索」白点（用户 2026-10-30）
      var ignHidden = _state.showIgnored ? 0 : hiddenIgnoredCount();
      // K7：一条不剩也可能是「全被按标题认成已在库中」—— 先把这块提示放出来，
      // 否则空屏读成「这个演员没片」
      var ilr0 = inLibRow();
      if (ilr0) {
        var ilw = document.createElement("div");
        ilw.className = "ssd-window-row";
        ilw.appendChild(ilr0);
        pane.appendChild(ilw);
      }
      pane.appendChild(buildStatePanel(ignHidden > 0 ? "ignored-hidden" : "no-match"));
      return;
    }

    // One meta row above the cards, always in this order: "time window relaxed"
    // chip → its restore button → preferred-source fallback chip → inline lookup
    // entry. Only the parts that apply are rendered. The four are grouped in
    // pairs so a very narrow viewport wraps between them instead of overflowing.
    if (_state.windowRelaxed || _state.preferredFallback || _state.showIgnored ||
        _state.tagLoadSig || tagMissingText(isZh()) || inLibRow()) {
      var metaRow = document.createElement("div");
      metaRow.className = "ssd-window-row";

      var winGroup = document.createElement("div");
      winGroup.className = "ssd-window-group";
      var fallbackGroup = document.createElement("div");
      fallbackGroup.className = "ssd-window-group";

      // K4：这一轮带着标签问的源站 —— 列表语义变了，必须明说
      if (_state.tagLoadSig) {
        var tagChip = makeChip(tc("标签已交给源站筛选", "Tags asked on the stash-box"), "muted");
        tagChip.title = tc("「必须有」的标签由 stash-box 筛（ThePornDB 除外），「排除」的标签在这里再筛一遍。",
          "The stash-box returns only scenes with the must-have tags (not ThePornDB); excluded tags are filtered here.");
        winGroup.appendChild(tagChip);
      }

      if (_state.windowRelaxed) {
        winGroup.appendChild(makeChip(tc("时间窗口：不限 · 本次", "Time window: unlimited · this session"), "muted"));
        var restoreBtn = makePanelBtn(tc("恢复默认 (" + _state.cfgRecentDays + "/" + _state.cfgPreviewDays + ")",
          "Restore default (" + _state.cfgRecentDays + "/" + _state.cfgPreviewDays + ")"), "secondary", "sm");
        restoreBtn.onclick = function () { setWindowRelaxed(false); };
        winGroup.appendChild(restoreBtn);
      }

      // 已经忽略的片重新出现在列表里：必须明说，否则「我明明忽略过的片怎么还在」
      if (_state.showIgnored) {
        winGroup.appendChild(makeChip(tc("已忽略：临时显示 · 本次", "Ignored: shown · this session"), "muted"));
        var hideIgnBtn = makePanelBtn(tc("恢复隐藏", "Hide again"), "secondary", "sm");
        hideIgnBtn.onclick = function () { setIgnoredShown(false); };
        winGroup.appendChild(hideIgnBtn);
      }

      // Preferred source had no ID → the others were queried. Say so; a silent
      // fallback reads as "the Preferred box setting does nothing".
      if (_state.preferredFallback) {
        var fbChip = makeChip(tc(_state.preferredBoxLabel + " 无编号 · 已改查其他源",
          _state.preferredBoxLabel + " has no ID · queried other sources"), "muted");
        fbChip.title = tc("首选源没有编号，改查其他有编号的源。可在插件设置里改「首选源」。",
          "No ID on the preferred source, so sources that have one were queried. Change it in the plugin settings.");
        fallbackGroup.appendChild(fbChip);
        if (findEntryVisible("content")) fallbackGroup.appendChild(findEntryBtn("sm", "secondary"));
      }

      // K4：源上缺「必须有」的标签 → 跳过该源。不是查询失败，是这个源上不可能有结果
      var missText = tagMissingText(isZh());
      if (missText) {
        var missChip = makeChip(missText, "muted");
        missChip.title = tc("这个源上找不到这些「必须有」的标签，所以没有查它。换一个源、或去掉这个标签就会照常查。",
          "This source has no such must-have tag, so it was skipped. Another source, or dropping that tag, queries it again.");
        fallbackGroup.appendChild(missChip);
      }

      if (winGroup.children.length) metaRow.appendChild(winGroup);
      // K7：「N 个已在库中 · 已隐藏 [显示]」
      var ilr = inLibRow();
      if (ilr) metaRow.appendChild(ilr);
      if (fallbackGroup.children.length) metaRow.appendChild(fallbackGroup);
      pane.appendChild(metaRow);

      // Only the content state renders the block here; the panels (no-ids /
      // empty / no-match) render their own copy inside the panel body.
      if (_state.findOpen) pane.appendChild(buildFindBlock());
    }

    // 排序的说明（K2）：按热度排时被略过的源、源不认热度已自动回退。
    // 不是错误而是解释「为什么结果是这样」—— 常驻灰色小块，不弹 toast（C 方案）
    var skipNames = tabSkippedNames();
    var noPopNames = tabNoPopNames();
    if (skipNames || noPopNames) {
      var noteRow = document.createElement("div");
      noteRow.className = "ssd-window-row ssd-sortnote-row";
      if (skipNames) {
        var skipChip = makeChip(tc(skipNames + " 无热度数据 · 已跳过",
          skipNames + " has no popularity · skipped"), "muted");
        skipChip.title = tc("这个源不提供热度数据，按热度排序时不查它；换回按日期排序照常查询。",
          "This source has no popularity data, so it is skipped while sorting by popularity. It is queried again with date sorting.");
        noteRow.appendChild(skipChip);
      }
      if (noPopNames) {
        var noPopChip = makeChip(tc(noPopNames + " 版本较旧 · 已按日期",
          noPopNames + " is too old · back to date"), "muted");
        noPopChip.title = tc("这个源不支持按热度排序，已自动改回按日期。",
          "This source does not support popularity sorting; it fell back to date.");
        noteRow.appendChild(noPopChip);
      }
      pane.appendChild(noteRow);
    }

    // Partial failure: cards are shown, but name the source that is missing
    var partialFail = failedSources();
    if (partialFail.length) {
      var noticeBar = document.createElement("div");
      noticeBar.className = "ssd-notice-bar";
      var noticeText = document.createElement("span");
      noticeText.className = "ssd-notice-text";
      noticeText.textContent = tc(
        partialFail.map(function (f) { return f.name + " 查询失败（" + boxErrText(f.kind, true) + "）"; }).join("；")
          + " · 结果可能不完整",
        partialFail.map(function (f) { return f.name + " failed (" + boxErrText(f.kind, false) + ")"; }).join("; ")
          + " — the result may be incomplete");
      noticeBar.appendChild(noticeText);
      var noticeRetry = makePanelBtn(tc("重试", "Retry"), "secondary", "sm");
      noticeRetry.onclick = retryLoad;
      noticeBar.appendChild(noticeRetry);
      pane.appendChild(noticeBar);
    }

    // Current page slice (filtered by search query if active)
    var start = (_state.currentPage - 1) * _state.perPage;
    var pageItems = filtered.slice(start, start + _state.perPage);

    if (pageItems.length === 0 && filtered.length > 0) {
      // Search filtered out current page — reset to page 1
      _state.currentPage = 1;
      start = 0;
      pageItems = filtered.slice(0, _state.perPage);
    }

    // 搜索或标签筛选生效：只在这块本地缓存里翻页，不再回源
    var isSearching = isTabFiltering();
    // Pages the local cache already covers — always known, even mid-lazy-load
    var knownPages = Math.max(1, Math.ceil(filtered.length / _state.perPage));
    var totalPages = isSearching || _state.allLoaded
      ? knownPages
      : Math.max(knownPages, _state.currentPage + 1);

    // ── Result count — between the filter toolbar and the cards ──
    var countInfo = document.createElement("div");
    countInfo.className = "ssd-count-info ssd-count-line filter-container paginationIndex center-text text-muted";
    if (_state.allLoaded || isSearching) {
      if (isSearching) {
        // Search filters the already-discovered cache — show matched vs discovered
        countInfo.textContent = tc("第 " + _state.currentPage + " / " + totalPages + " 页 · 匹配 " + filtered.length + " / " + _state.cachedMissing.length + " 个",
          "Page " + _state.currentPage + " of " + totalPages + " · " + filtered.length + " matched / " + _state.cachedMissing.length + " found");
      } else {
        var ignShown = _state.showIgnored ? hiddenIgnoredCount() : 0;
        countInfo.textContent = tc(
          "第 " + _state.currentPage + " / " + totalPages + " 页 · 共 " + filtered.length + " 个"
            + (ignShown ? "（含 " + ignShown + " 个已忽略）" : ""),
          "Page " + _state.currentPage + " of " + totalPages + " · " + filtered.length + " total"
            + (ignShown ? " (" + ignShown + " ignored)" : ""));
      }
    } else {
      // Not all box pages fetched yet — results load on demand while paging
      countInfo.textContent = tc("第 " + _state.currentPage + " 页 · 已发现 " + filtered.length + " 个（翻页加载更多）",
        "Page " + _state.currentPage + " · " + filtered.length + " found (more load as you page)");
    }
    pane.appendChild(countInfo);

    // TPDB 走批量查询，整体最多 TPDB_MAX_PAGES_BATCH 页：
    // 只有源确实还有更早场景、被页数上限截断时才提示（用户 2026-10-26）
    var truncatedBox = _state.queryBoxes.filter(function (b) { return _state.boxTruncated[b.endpoint]; })[0];
    if (truncatedBox) {
      var capInfo = document.createElement("div");
      capInfo.className = "ssd-count-info ssd-count-line filter-container paginationIndex center-text text-muted";
      var capCount = TPDB_MAX_PAGES_BATCH * (tpdbPerPage() || TPDB_PER_PAGE_DEFAULT);
      capInfo.textContent = tc("当前源最多回溯 " + capCount + " 部，已达上限。",
        "This source is limited to " + capCount + " scenes; this list reached that limit.");
      pane.appendChild(capInfo);
    }

    // 撞了扫描时间闸：结果只是「这一轮取到的」，不代表源上就这些（2026-12-09）
    if (_state.scanOverBudget) {
      var slowInfo = document.createElement("div");
      slowInfo.className = "ssd-count-info ssd-count-line filter-container paginationIndex center-text text-muted";
      slowInfo.textContent = tc(
        "本次扫描已到 " + Math.round(SCAN_BUDGET_MS / 1000) + " 秒上限（已取 " + (_state.scanPages || 0) + " 页），源响应过慢；点重试继续取。",
        "Scan stopped at the " + Math.round(SCAN_BUDGET_MS / 1000) + "s limit (" + (_state.scanPages || 0) + " pages) — the source is slow; retry to continue.");
      pane.appendChild(slowInfo);
    }

    // 源里已不存在（被删/合并）或只给了站点级 id 的条目：跳过而不是整块报错
    var skippedBox = _state.queryBoxes.filter(function (b) { return _state.boxSkipped[b.endpoint]; })[0];
    if (skippedBox) {
      var skipInfo = document.createElement("div");
      skipInfo.className = "ssd-count-info ssd-count-line filter-container paginationIndex center-text text-muted";
      var skipCount = (_state.boxSkipped[skippedBox.endpoint] || []).length;
      skipInfo.textContent = tc("已跳过 " + skipCount + " 项：当前源查不到对应记录。",
        skipCount + " skipped: this source has no matching record.");
      pane.appendChild(skipInfo);
    }

    // 编号在源里解析不出来（站点级记录/已被删或合并），改用同名 parent 记录查到的东西
    var nameBox = _state.queryBoxes.filter(function (b) { return _state.boxByName[b.endpoint]; })[0];
    if (nameBox) {
      var nameInfo = document.createElement("div");
      nameInfo.className = "ssd-count-info ssd-count-line filter-container paginationIndex center-text text-muted";
      nameInfo.textContent = tc("编号在源上查不到，已按名字匹配同名演员的记录。",
        "ID not found on this source; matched a same-name performer instead.");
      pane.appendChild(nameInfo);
    }

    // 多选操作组已经并进筛选栏（见 toolbar 组装处），这里不再单独插一行

    if (_state.displayMode === "list") {
      var tbl = buildSceneTable(pageItems);
      var trows = tbl.querySelectorAll("tbody tr");
      for (var ri = 0; ri < trows.length && ri < pageItems.length; ri++) {
        trows[ri].__ssdItem = pageItems[ri];
      }
      pane.appendChild(tbl);
      bindTabSel(tbl);
      if (_tabSel.on) tabSelPaint();
    } else {
      var grid = document.createElement("div");
      grid.className = "ssd-card-grid";
      grid.setAttribute("data-zoom", String(_state.zoom));
      pageItems.forEach(function (item, idx) {
        var card = buildSceneCard(item, start + idx);
        card.__ssdItem = item;
        grid.appendChild(card);
      });
      pane.appendChild(grid);
      layoutCardGrid();
      bindTabSel(grid);
      if (_tabSel.on) tabSelPaint();
    }

    // ── Pagination controls (native .pagination.btn-group: arrows + page numbers) ──
    // 吸在滚动区底部，位置与逻辑对齐 Stash 原生 .pagination-footer-container：
    // 外层只负责吸底和放行点击（透明区域不挡卡片），内层胶囊才接事件。
    // 只有一页时不渲染 —— 原生列表页也是没有第二页就不出翻页条。
    if (totalPages > 1) {
      var pager = document.createElement("div");
      pager.className = "ssd-pager";

      var pg = document.createElement("div");
      pg.setAttribute("role", "group");
      pg.className = "pagination btn-group";

      var prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "btn btn-secondary";
      prevBtn.title = tc("上一页", "Previous");
      prevBtn.innerHTML = "&lt;";
      prevBtn.disabled = _state.currentPage <= 1 || _state.loadingPage;
      prevBtn.onclick = function () { goToPage(_state.currentPage - 1); };
      pg.appendChild(prevBtn);

      // Page numbers: show every page the local cache already covers; while
      // lazy-loading, the > arrow keeps fetching further pages on demand
      var startPage = Math.max(1, _state.currentPage - 2);
      var endPage = Math.min(knownPages, startPage + 4);
      if (endPage - startPage < 4) startPage = Math.max(1, endPage - 4);
      for (var pn = startPage; pn <= endPage; pn++) {
        pg.appendChild(makePageButton(pn, pn === _state.currentPage));
      }

      var canNext = isSearching
        ? _state.currentPage < knownPages
        : (_state.allLoaded ? _state.currentPage < knownPages : true);
      var nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "btn btn-secondary";
      nextBtn.title = tc("下一页", "Next");
      nextBtn.innerHTML = "&gt;";
      nextBtn.disabled = !canNext || _state.loadingPage;
      nextBtn.onclick = function () { goToPage(_state.currentPage + 1); };
      pg.appendChild(nextBtn);

      pager.appendChild(pg);
      pane.appendChild(pager);
    }
  }

  function makePageButton(pageNum, isActive) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "page-count btn btn-secondary" + (isActive ? " active" : "");
    b.textContent = String(pageNum);
    b.onclick = function () { goToPage(pageNum); };
    return b;
  }

  function isItemIgnored(item) {
    if (!SSD.dpIgnore) return false;
    var ep = item.endpoint || (item.box && item.box.endpoint);
    return SSD.dpIgnore.isSceneIgnored(ep, item.scene && item.scene.id);
  }

  // 已发现但被忽略条数：给「全被忽略」的空态面板与提示条用
  function hiddenIgnoredCount() {
    if (!SSD.dpIgnore) return 0;
    return _state.cachedMissing.filter(isItemIgnored).length;
  }
  // ─── 「已在库中」提示（K7）──────────────────────────────────────────────
  // 按标题认出来、没有这个源编号的片（item.inLib）默认和已入库一样不显示。
  // 条数给工具栏下的小块用；「显示」把它们放出来核对（卡片带「在库中」+「加编号」）
  function inLibCount() {
    return _state.cachedMissing.filter(function (item) {
      if (!item.inLib) return false;
      if (_state.showIgnored || !SSD.dpIgnore) return true;
      return !isItemIgnored(item);
    }).length;
  }
  function setInLibShown(on) {
    _state.showInLib = !!on;
    _state.currentPage = 1;
    renderTabContent();
  }
  function inLibRow() {
    var n = inLibCount();
    if (!n) return null;
    var g = document.createElement("div");
    g.className = "ssd-window-group ssd-inlib-row";
    if (_state.showInLib) {
      g.appendChild(makeChip(tc("已在库中：临时显示 " + n + " 个", "In your library: " + n + " shown"), "muted"));
      var hb = makePanelBtn(tc("隐藏", "Hide"), "secondary", "sm");
      hb.onclick = function () { setInLibShown(false); };
      g.appendChild(hb);
    } else {
      var chip = makeChip(tc(n + " 个已在库中 · 已隐藏", n + " already in your library · hidden"), "muted");
      chip.title = tc("库里有这些场景的副本，但没有这个源的编号（按标题认出来的）。点「显示」可以核对。",
        "Your library already has a copy of these without this source's ID (matched by title). Show them to check.");
      g.appendChild(chip);
      var sb = makePanelBtn(tc("显示", "Show"), "secondary", "sm");
      sb.onclick = function () { setInLibShown(true); };
      g.appendChild(sb);
    }
    return g;
  }

  // 搜索框 + 标签筛选之后的列表：分页、计数、空态都走这里
  function getFilteredMissing() {
    var list = getSearchFilteredMissing();
    var rules = tabTagRules();
    if (!tabTagOn()) return list;
    return list.filter(function (item) { return tfMatches(item.scene, rules); });
  }

  // 有任一筛选（搜索或标签）生效 → 只在已拉到的缓存里翻页
  function isTabFiltering() {
    return (_state.searchQuery || "").trim().length > 0 || tabTagOn();
  }

  // 标签按钮的显示开关在「发现页 › 设置」，与 discover.js 共用同一份 prefs（默认开）。
  // 关掉开关等于不用标签筛选：规则不再参与过滤，否则会出现「按钮没了但列表还被筛着」
  function tagButtonEnabled() {
    try {
      var p = JSON.parse(localStorage.getItem("SSD:dp:prefs") || "{}");
      return p.tagButton !== false;
    } catch (e) { return true; }
  }
  function tabTagOn() {
    return tagButtonEnabled() && tfActive(tabTagRules());
  }

  // 只过搜索框（不含标签）：标签面板的计数取这一层，选了标签也不会把别的标签数清零
  function getSearchFilteredMissing() {
    var q = (_state.searchQuery || "").trim().toLowerCase();
    // 已忽略（§5.1 第 3 处）：这个 tab 原先只拿已读做角标统计、并不隐藏场景，
    // 忽略要单独过滤一次 —— 分页、搜索、计数都走这个函数，一处收口全生效。
    // 「临时查看已忽略」打开时跳过这段：卡片留着，封面挂「已忽略」徽章。
    var base = _state.cachedMissing;
    if (!_state.showIgnored) {
      base = base.filter(function (item) { return !isItemIgnored(item); });
    }
    // K7：按标题认出来「已在库中」的片默认不显示（与编号命中的一样收起来），
    // 「显示」打开时放出来，卡片上带「在库中」+「加编号」
    if (!_state.showInLib) {
      base = base.filter(function (item) { return !item.inLib; });
    }
    if (!q) return base;
    return base.filter(function (item) {
      var sc = item.scene || {};
      var haystack = [
        sc.title, sc.code, sc.details,
        sc.studio && sc.studio.name,
        sc.director,
        (sc.performers || []).map(function (p) {
          return p.performer && p.performer.name;
        }).join(" "),
        (sc.tags || []).map(function (t) { return t.name; }).join(" "),
        item.boxName,
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.indexOf(q) !== -1;
    });
  }

  // ─── 标签筛选（演员/工作室 tab 与发现页共用）─────────────────────────────
  // 与搜索框同口径：只筛本地已经拉到的场景。标签按名字归一化（去首尾空白 +
  // 小写）比对，多个 stash-box 的同名标签并成一项。每个标签点一下换一态：
  // 不限 → 必须有 → 排除 → 不限。「全部满足」开：必须有的标签要同时具备；
  // 关：具备其中任一个即可。排除永远是一个都不能有。
  // inc/exc 用无原型对象：标签名是外部数据，「constructor」这类名字不能撞上
  // Object.prototype。
  var TF_MAX_ROWS = 200;

  function tfKey(name) {
    return String(name == null ? "" : name).trim().toLowerCase();
  }
  function tfHas(map, key) {
    return !!map && Object.prototype.hasOwnProperty.call(map, key);
  }
  function tfNewRules() {
    return { inc: Object.create(null), exc: Object.create(null), all: false };
  }
  // focus：面板里最后获得焦点的是哪一处（q 搜索框 / all 开关 / row 某个标签），
  // 演员 tab 整块重绘后据此把焦点还回去
  function tfNewUi() {
    return { open: false, q: "", caret: null, scroll: 0, focus: "", focusKey: "" };
  }
  function tfCount(rules) {
    if (!rules) return 0;
    return Object.keys(rules.inc || {}).length + Object.keys(rules.exc || {}).length;
  }
  function tfActive(rules) {
    return tfCount(rules) > 0;
  }
  // 规则的「指纹」：源站查询按它判断「这一轮是拿什么问的」（K4）
  function tfSigOf(rules) {
    if (!tfActive(rules)) return "";
    return JSON.stringify([Object.keys(rules.inc).sort(), Object.keys(rules.exc).sort(), !!rules.all]);
  }
  // tab 侧的两个容器：没初始化过就建一个（首次渲染早于任何 reset 时也不会炸）
  function tabTagRules() {
    if (!_state.tagRules) _state.tagRules = tfNewRules();
    return _state.tagRules;
  }
  function tabTagUi() {
    if (!_state.tagUi) _state.tagUi = tfNewUi();
    return _state.tagUi;
  }
  function tfState(rules, key) {
    if (tfHas(rules.inc, key)) return "inc";
    if (tfHas(rules.exc, key)) return "exc";
    return "";
  }
  function tfMatches(scene, rules) {
    if (!tfActive(rules)) return true;
    var have = Object.create(null);
    ((scene && scene.tags) || []).forEach(function (t) {
      var k = tfKey(t && t.name);
      if (k) have[k] = true;
    });
    var exc = Object.keys(rules.exc), inc = Object.keys(rules.inc);
    for (var i = 0; i < exc.length; i++) {
      if (have[exc[i]]) return false;
    }
    if (!inc.length) return true;
    var hit = 0;
    for (var j = 0; j < inc.length; j++) {
      if (have[inc[j]]) hit++;
    }
    return rules.all ? hit === inc.length : hit > 0;
  }
  // 列表里出现过的标签及其场景数。已选、但当前列表里没有的标签排最前（计数 0），
  // 否则取消不掉；其余按场景数降序、同数按名字。点选不改变顺序，行不会在手指下跳走。
  // 同一标签在不同源里大小写可能不一样：显示用出现次数最多的写法
  function tfCollect(scenes, rules) {
    var map = Object.create(null), out = [];
    (scenes || []).forEach(function (sc) {
      var seen = Object.create(null);
      ((sc && sc.tags) || []).forEach(function (t) {
        var name = String((t && t.name) || "").trim();
        var k = tfKey(name);
        if (!k || seen[k]) return;
        seen[k] = true;
        if (!map[k]) { map[k] = { key: k, name: name, count: 0, spell: Object.create(null) }; out.push(map[k]); }
        map[k].count++;
        map[k].spell[name] = (map[k].spell[name] || 0) + 1;
      });
    });
    out.forEach(function (t) {
      var best = t.spell[t.name];
      Object.keys(t.spell).forEach(function (s) {
        if (t.spell[s] > best) { best = t.spell[s]; t.name = s; }
      });
      delete t.spell;
    });
    ["inc", "exc"].forEach(function (side) {
      var m = (rules && rules[side]) || {};
      Object.keys(m).forEach(function (k) {
        if (!map[k]) { map[k] = { key: k, name: m[k] || k, count: 0 }; out.push(map[k]); }
      });
    });
    out.sort(function (a, b) {
      return ((a.count ? 1 : 0) - (b.count ? 1 : 0)) || (b.count - a.count) || a.name.localeCompare(b.name);
    });
    return out;
  }
  function tfCycle(rules, key, name) {
    var s = tfState(rules, key);
    if (s === "inc") {
      delete rules.inc[key];
      rules.exc[key] = name || key;
    } else if (s === "exc") {
      delete rules.exc[key];
    } else {
      rules.inc[key] = name || key;
    }
  }
  function tfClear(rules) {
    rules.inc = Object.create(null);
    rules.exc = Object.create(null);
  }
  function tfCoarse() {
    try { return window.matchMedia("(pointer: coarse)").matches; } catch (e) { return false; }
  }
  function tfFocus(node) {
    if (!node) return;
    try { node.focus({ preventScroll: true }); } catch (e) { node.focus(); }
  }

  // 同一时刻最多一个面板开着：document 级监听只绑一次，按当前打开的那个判断
  var _tfOpen = null;
  var _tfBound = false;
  function tfBindGlobal() {
    if (_tfBound) return;
    _tfBound = true;
    document.addEventListener("pointerdown", function (e) {
      if (!_tfOpen) return;
      if (!_tfOpen.wrap.isConnected) { _tfOpen = null; return; }
      if (_tfOpen.wrap.contains(e.target)) return;
      _tfOpen.close(false);
    }, true);
    // 面板开着时 Esc 只关面板：捕获阶段截住，别让发现页顺手退出多选或收起「更多」
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !_tfOpen) return;
      if (!_tfOpen.wrap.isConnected) { _tfOpen = null; return; }
      e.stopPropagation();
      _tfOpen.close(true);
    }, true);
    window.addEventListener("resize", function () {
      if (_tfOpen && _tfOpen.wrap.isConnected) _tfOpen.place();
    });
  }

  // 工具栏里的「标签」按钮 + 下拉面板。
  //   opts.rules     规则对象（就地修改）
  //   opts.ui        tfNewUi()：宿主持有、跨重绘保留。演员 tab 每次整块重绘工具栏，
  //                  重新 mount 时按它把面板原样打开（连点几个标签，面板不会合上）
  //   opts.scenes()  当前视图「搜索之后、标签之前」的场景，计数用
  //   opts.onChange  规则变了 → 宿主重绘列表
  //   opts.variant   "native"：演员/工作室 tab，原生 .btn / .dropdown-menu
  //                  "dp"：发现页工具栏（--sx-* 主题变量）
  // 返回包裹元素；发现页工具栏常驻不重建，数据或规则变了调它的 ssdRefresh()
  function tfMount(opts) {
    tfBindGlobal();
    var rules = opts.rules, ui = opts.ui, dp = opts.variant === "dp";
    var wrap = document.createElement("div");
    wrap.className = "ssd-tagf" + (dp ? " ssd-tagf-dp" : "");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.title = tc("按 stash-box 上的场景标签筛选", "Filter by the scenes' stash-box tags");
    wrap.appendChild(btn);
    var panel = null, input = null, list = null, allBox = null, clearBtn = null;
    // 面板里的「源站上的其他标签」（K4）：opts.remoteSearch(q) -> Promise<[{id,name}]>，
    // opts.remoteLabel 是源站名。答案存在 ui 里（工具栏每次重画都重建面板），
    // 点一个标签不会重新问一遍
    var remote = null, remoteTimer = 0, remoteSeq = 0;
    function rLabel() {
      var l = typeof opts.remoteLabel === "function" ? opts.remoteLabel() : opts.remoteLabel;
      return String(l || "");
    }

    function paintBtn() {
      var n = tfCount(rules);
      btn.className = (dp ? "ssd-dp-tagbtn" : "btn btn-secondary") + " ssd-tagf-btn" +
        (n || (!dp && ui.open) ? (dp ? " on" : " active") : "");
      // 两处都只留图标（用户 2026-11-26）：与演员详情「短片」tab 的「标签工具」
      // 同一枚双层价签图标，文字进 title / aria
      btn.innerHTML = SSD_ICON_TAGS;
      btn.title = tc("标签工具 · 按 stash-box 上的场景标签筛选", "Tag tools · filter by the scenes' stash-box tags");
      if (n) {
        var badge = document.createElement("span");
        badge.className = "ssd-tagf-n";
        badge.textContent = String(n);
        btn.appendChild(badge);
      }
      btn.setAttribute("aria-label", n
        ? tc("标签筛选：" + n + " 条规则", "Tag filter: " + n + " active")
        : tc("标签筛选", "Tag filter"));
    }

    function buildPanel() {
      panel = document.createElement("div");
      panel.className = "ssd-tagf-panel" + (dp ? "" : " dropdown-menu show");
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", tc("标签筛选", "Tag filter"));
      panel.addEventListener("focusin", function (e) {
        var t = e.target;
        if (t === input) ui.focus = "q";
        else if (t === allBox) ui.focus = "all";
        else if (t && t.ssdKey) { ui.focus = "row"; ui.focusKey = t.ssdKey; }
        else ui.focus = "";
      });

      input = document.createElement("input");
      input.type = "text";
      // tab：Stash 的深色输入框类（.text-input）。光有 .form-control 是 Bootstrap 的白底
      input.className = "ssd-tagf-q" + (dp ? "" : " text-input form-control");
      input.placeholder = tc("找标签…", "Find a tag…");
      input.setAttribute("aria-label", tc("找标签", "Find a tag"));
      input.value = ui.q || "";
      // 每个 input 都生效，输入法合成过程中也算：安卓键盘逐词合成，input 事件带
      // isComposing 直到整词选完，列表会跟不上打字（2026-11-15）。只重画下面的列表，
      // 输入框本身不重建，合成不会被打断；compositionend 兜住「选词后不发 input」的输入法
      var onType = function () {
        ui.q = input.value;
        ui.caret = input.selectionStart;
        paintList(true);
      };
      input.addEventListener("input", onType);
      input.addEventListener("compositionend", onType);
      // 输入框 + 清空按钮（用户 2026-11-29）：这个框是 type=text，浏览器本来
      // 就不会给 ::-webkit-search-cancel-button，打完字只能全选删掉。按钮与发现页
      // 搜索框共用 .ssd-clear-x，有字才显示，点完把焦点放回框里继续打字。
      var qwrap = document.createElement("div");
      qwrap.className = "ssd-tagf-qwrap";
      qwrap.appendChild(input);
      var qClear = document.createElement("button");
      qClear.type = "button";
      qClear.className = "ssd-clear-x";
      qClear.tabIndex = -1;
      qClear.title = tc("清空", "Clear");
      qClear.setAttribute("aria-label", tc("清空", "Clear"));
      qClear.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
        'stroke-width="2.4" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      var syncQClear = function () { qClear.classList.toggle("on", !!input.value); };
      input.addEventListener("input", syncQClear);
      input.addEventListener("compositionend", syncQClear);
      qClear.addEventListener("click", function () {
        input.value = "";
        ui.q = "";
        ui.caret = 0;
        syncQClear();
        paintList(true);
        input.focus();
      });
      qwrap.appendChild(qClear);
      syncQClear();
      panel.appendChild(qwrap);

      var mode = document.createElement("label");
      mode.className = "ssd-tagf-mode";
      mode.title = tc("关：具备任一个「必须有」的标签即可；开：要全部具备",
        "Off: one must-have tag is enough. On: a scene needs every must-have tag");
      allBox = document.createElement("input");
      allBox.type = "checkbox";
      allBox.addEventListener("change", function () {
        rules.all = allBox.checked;
        changed();
      });
      var track = document.createElement("span");
      track.className = "ssd-tagf-switch";
      track.setAttribute("aria-hidden", "true");
      var label = document.createElement("span");
      label.textContent = tc("「必须有」要全部满足", "Must have all of them");
      mode.appendChild(allBox);
      mode.appendChild(track);
      mode.appendChild(label);
      panel.appendChild(mode);

      list = document.createElement("div");
      list.className = "ssd-tagf-list";
      panel.appendChild(list);

      if (opts.remoteSearch) {
        remote = document.createElement("div");
        remote.className = "ssd-tagf-remote";
        panel.appendChild(remote);
      }

      var foot = document.createElement("div");
      foot.className = "ssd-tagf-foot";
      var hint = document.createElement("span");
      hint.className = "ssd-tagf-hint";
      // 文案只说到「点一下就切换」，三种状态的图例交给行首那个 +/✓/− 标记
      // 和行内说明（原来「必须有/排除/取消」占了半行，用户 2026-11-29 要精简）
      hint.textContent = tc("点击标签切换", "Tap a tag to cycle");
      foot.appendChild(hint);
      clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "ssd-tagf-clear" + (dp ? "" : " btn btn-secondary btn-sm");
      clearBtn.textContent = tc("清除", "Clear");
      clearBtn.addEventListener("click", function () {
        tfClear(rules);
        ui.focus = "q";
        changed();
      });
      foot.appendChild(clearBtn);
      panel.appendChild(foot);
      wrap.appendChild(panel);
    }

    // 源站上的其他标签：输入 ≥2 字、350ms 去抖问一次，列在列表下方（本地已列出
    // 的、已经选上的都不重复列）。点一下＝加为「必须有」
    function paintRemote(localKeys) {
      if (!remote) return;
      clearTimeout(remoteTimer);
      var q = String(ui.q || "").trim();
      var seq = ++remoteSeq;
      remote.textContent = "";
      if (q.length < 2) return;
      var label = rLabel() || "stash-box";
      var head = document.createElement("div");
      head.className = "ssd-tagf-rhead";
      remote.appendChild(head);
      function draw(found) {
        var shown = (found || []).filter(function (t) {
          var k = tfKey(t && t.name);
          return k && !localKeys[k] && !tfHas(rules.inc, k) && !tfHas(rules.exc, k);
        });
        head.textContent = shown.length ? tc(label + " 上的其他标签", "More tags on " + label)
          : tc(label + " 上没有别的匹配标签", "No other tag on " + label);
        shown.forEach(function (t) {
          var k = tfKey(t.name);
          var row = document.createElement("button");
          row.type = "button";
          row.className = "ssd-tagf-row ssd-tagf-rrow";
          row.ssdKey = k;
          row.title = tc("加为「必须有」", "Add as must have");
          var mark = document.createElement("span");
          mark.className = "ssd-tagf-mark";
          mark.setAttribute("aria-hidden", "true");
          mark.textContent = "+";
          var name = document.createElement("span");
          name.className = "ssd-tagf-name";
          name.textContent = t.name;
          row.appendChild(mark);
          row.appendChild(name);
          row.addEventListener("click", function () {
            rules.inc[k] = t.name;
            ui.q = "";
            ui.caret = 0;
            if (input) input.value = "";
            ui.focus = "row";
            ui.focusKey = k;
            changed();
          });
          remote.appendChild(row);
        });
        // 远程结果把面板撑高了：底部可能又越界，重摆一次
        if (ui.open && panel) (window.requestAnimationFrame || setTimeout)(place);
      }
      if (ui.rq === q && ui.rlist) { draw(ui.rlist); return; }
      head.textContent = tc("在 " + label + " 上查找…", "Looking on " + label + "…");
      remoteTimer = setTimeout(function () {
        opts.remoteSearch(q).then(function (found) {
          ui.rq = q;
          ui.rlist = found || [];
          if (seq !== remoteSeq || !remote) return;
          draw(ui.rlist);
        }, function () {
          if (seq !== remoteSeq || !remote) return;
          head.textContent = tc("查找失败", "Couldn't search " + label);
        });
      }, 350);
    }

    function paintList(resetScroll) {
      if (!list) return;
      var keep = resetScroll ? 0 : list.scrollTop;
      var items = tfCollect(opts.scenes ? opts.scenes() : [], rules);
      var q = tfKey(ui.q);
      var shown = q ? items.filter(function (t) { return t.key.indexOf(q) !== -1; }) : items;
      list.textContent = "";
      if (!shown.length) {
        var empty = document.createElement("div");
        empty.className = "ssd-tagf-empty";
        empty.textContent = items.length
          ? tc("没有匹配的标签", "No matching tags")
          : tc("当前列表里的场景没有标签", "The scenes in this list have no tags");
        list.appendChild(empty);
      }
      shown.slice(0, TF_MAX_ROWS).forEach(function (t) {
        var st = tfState(rules, t.key);
        var row = document.createElement("button");
        row.type = "button";
        row.className = "ssd-tagf-row" + (st ? " is-" + st : "");
        row.setAttribute("aria-pressed", st ? "true" : "false");
        row.ssdKey = t.key;
        if (st) row.title = st === "inc" ? tc("必须有", "Must have") : tc("已排除", "Excluded");
        var mark = document.createElement("span");
        mark.className = "ssd-tagf-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = st === "inc" ? "✓" : (st === "exc" ? "✕" : "");
        var name = document.createElement("span");
        name.className = "ssd-tagf-name";
        name.textContent = t.name;
        var cnt = document.createElement("span");
        cnt.className = "ssd-tagf-cnt";
        cnt.textContent = String(t.count);
        row.appendChild(mark);
        row.appendChild(name);
        row.appendChild(cnt);
        row.addEventListener("click", function () {
          ui.focus = "row";
          ui.focusKey = t.key;
          tfCycle(rules, t.key, t.name);
          changed();
        });
        list.appendChild(row);
      });
      if (shown.length > TF_MAX_ROWS) {
        var more = document.createElement("div");
        more.className = "ssd-tagf-empty";
        var rest = shown.length - TF_MAX_ROWS;
        more.textContent = tc("还有 " + rest + " 个，输入名字缩小范围", rest + " more; type to narrow the list");
        list.appendChild(more);
      }
      list.scrollTop = keep;
      allBox.checked = !!rules.all;
      // 用 visibility 而不是 hidden：隐藏时仍占着那 26px，否则底部这一条会
      // 随「清除」的显隐忽高忽低（用户 2026-11-29）
      clearBtn.style.visibility = tfActive(rules) ? "" : "hidden";
      if (remote) {
        var localKeys = Object.create(null);
        items.forEach(function (t) { localKeys[t.key] = true; });
        paintRemote(localKeys);
      }
    }

    // 面板别伸出视口（用户 2026-11-26 / 2026-11-26 第二轮）：照设置页下拉的做法
    // —— 那一侧放不下就收窄，底部放不下就翻到按钮上方，全程不横向溢出。
    // 手机上的「窗口」是 visualViewport（地址栏/底部工具条会吃掉一截，
    // 用 innerHeight 量出来的底边会在真机上下溢），所以优先读它，并且打开期间
    // 监听它的 resize/scroll 重新摆一次（键盘、地址栏收起都会触发）。
    function vpBox() {
      var vv = window.visualViewport;
      var w = Math.round((vv && vv.width) || document.documentElement.clientWidth || window.innerWidth);
      var h = Math.round((vv && vv.height) || window.innerHeight || document.documentElement.clientHeight);
      var top = Math.round((vv && vv.offsetTop) || 0);
      var left = Math.round((vv && vv.offsetLeft) || 0);
      return { w: w, h: h, top: top, left: left };
    }
    //   1) 宽度先按 300 起算，再夹到「按钮左缘 → 视口右缘」与整条视口可用宽；
    //   2) 横向还有溢出就整体平移，最后贴左边界；
    //   3) 竖向量一次：下方装不下、上方更宽裕 → 翻到上面，并把列表高度按剩下的
    //      空间重算（面板本体不滚动，滚的是标签列表）

    // 安全区：env() 用 getComputedStyle 读出来是原始 token（"env(safe-area-inset-bottom, 0px)"），
    // parseFloat 得 NaN，直接读会静默按 0 算。用一个隐藏探针量真实像素，结果缓存。
    var _sabPx = null;
    function safeAreaBottom() {
      if (_sabPx != null) return _sabPx;
      var d = document.createElement("div");
      d.style.cssText = "position:absolute;left:-9999px;top:0;width:0;height:0;" +
        "height:env(safe-area-inset-bottom, 0px);visibility:hidden;pointer-events:none";
      document.body.appendChild(d);
      var h = 0;
      try { h = d.getBoundingClientRect().height || 0; } catch (e) { /* 老浏览器 */ }
      d.parentNode.removeChild(d);
      _sabPx = Math.round(h);
      return _sabPx;
    }

    function place() {
      if (!panel) return;
      panel.style.position = "";
      panel.style.top = "";
      panel.style.left = "";
      panel.style.width = "";
      panel.style.maxHeight = "";
      panel.style.overflowY = "";
      panel.classList.remove("is-above");
      if (list) list.style.maxHeight = "";
      var v = vpBox();
      // Stash 移动端的底部导航是页面内的 fixed 条（z-index 1030），不减视口高度：
      // 面板按 visualViewport 算出的底边正好压在它背后，底部「清除」只剩上半截
      // （用户 2026-11-29 真机）。把它量出来从可用高度里扣掉。
      var barH = 0;
      try {
        var bars = document.querySelectorAll("nav, .navbar");
        for (var bi = 0; bi < bars.length; bi++) {
          if (bars[bi].contains(panel)) continue;
          if (getComputedStyle(bars[bi]).position !== "fixed") continue;
          var brc = bars[bi].getBoundingClientRect();
          if (brc.height < 20 || brc.bottom < window.innerHeight - 2) continue;
          if (brc.height > barH) barH = brc.height;
        }
      } catch (e) { /* 老浏览器 */ }
      barH = Math.round(barH);
      var gutter = 8;
      var host = wrap.getBoundingClientRect();
      var availW = v.w - gutter * 2;
      var roomRight = v.left + v.w - gutter - Math.max(host.left, v.left + gutter);
      var w = Math.max(200, Math.min(300, availW, roomRight));
      panel.style.width = w + "px";
      var r = panel.getBoundingClientRect();
      var dx = 0;
      if (r.right > v.left + v.w - gutter) dx = (v.left + v.w - gutter) - r.right;
      if (r.left + dx < v.left + gutter) dx = (v.left + gutter) - r.left;
      if (dx) panel.style.left = (panel.offsetLeft + dx) + "px";
      var r2 = panel.getBoundingClientRect();
      // 真机上「可视区」量到的底边仍可能被底部工具条/安全区盖住：
      // 安全区按探针实测扣，纯触屏且没有底部导航条时再加 20px 粗估余量
      var sab = 0;
      try { sab = safeAreaBottom(); } catch (e) { /* 老浏览器 */ }
      var coarse = false;
      try { coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches); } catch (e) { /* 不支持 matchMedia */ }
      // 底部固定导航条已经精确扣过，就不再叠触屏那 20px 的粗估余量
      var bottomEdge = v.top + v.h - gutter - sab - (barH ? barH + 4 : (coarse ? 20 : 0));
      var below = bottomEdge - r2.top;
      var above = host.top - v.top - gutter - 6;
      // 上下都装不下（矮窗口、键盘顶起、按钮本来就在屏幕下半截）：
      // 直接改成贴着可视区的固定浮层，否则面板底边会被窗口裁掉
      var flip = false;
      var fixed = false;
      var fixedRoom = 0;
      if (r2.height > below) {
        if (above >= Math.min(r2.height, 260) || above > below) flip = true;
        else fixed = true;
      }
      if (fixed) {
        // 两个方向都放不下时仍然贴着按钮，只是收窄并允许内部滚：
        // 之前一律钉在可视区顶部，用户看到的是「弹窗飞到屏幕最上面」（2026-11-27）
        panel.style.position = "fixed";
        panel.style.overflowY = "auto";
        var lw = Math.max(200, Math.min(w, availW));
        panel.style.width = lw + "px";
        var lx = Math.max(v.left + gutter, Math.min(host.left, v.left + v.w - gutter - lw));
        panel.style.left = lx + "px";
        var spaceBelow = bottomEdge - (host.bottom + 4);
        var spaceAbove = host.top - (v.top + gutter) - 4;
        var useBelow = spaceBelow >= spaceAbove;
        var sideRoom = Math.max(140, useBelow ? spaceBelow : spaceAbove);
        var wantH = Math.min(sideRoom, r2.height);
        panel.style.maxHeight = sideRoom + "px";
        if (useBelow) {
          panel.style.top = (host.bottom + 4) + "px";
        } else {
          panel.style.top = Math.max(v.top + gutter, host.top - 4 - wantH) + "px";
        }
        r2 = panel.getBoundingClientRect();
        if (r2.bottom > bottomEdge) panel.style.top = Math.max(v.top + gutter, bottomEdge - r2.height) + "px";
        r2 = panel.getBoundingClientRect();
        fixedRoom = bottomEdge - r2.top;
      }
      if (flip) panel.classList.add("is-above");
      var room = Math.max(120, flip ? above : (fixed ? fixedRoom : below));
      if (list) {
        var chrome = r2.height - list.offsetHeight;
        var listCap = Math.max(60, Math.min(320, room - chrome - 8));
        list.style.maxHeight = listCap + "px";
      }
      // 列表已经到头还装不下（极矮的窗口）：面板自身限高兜底，绝不越过可视底边；
      // 兜底限高之后底栏/提示若仍被挤掉，就让面板整体可滚（至少能划到「清除」）
      panel.style.maxHeight = room + "px";
      // 估算式（visualViewport / 安全区 / 工具条余量）在真机上总会有几像素到几十像素误差，
      // 表现为面板底边压在工具栏后面、最后一行按钮只剩半颗。这里用实测 rect 再收一次：
      // 收到面板底边真正落在 bottomEdge 之内，列表同步让出这段高度（列表是唯一可压缩项）。
      var r3 = panel.getBoundingClientRect();
      var over = Math.round(r3.bottom - bottomEdge);
      if (over > 0) {
        var capH = Math.max(96, Math.round(r3.height - over));
        panel.style.maxHeight = capH + "px";
        if (list) {
          var lh = list.offsetHeight;
          list.style.maxHeight = Math.max(48, lh - over) + "px";
        }
      }
      try {
        panel.style.overflowY = panel.scrollHeight > panel.clientHeight + 2 ? "auto" : "hidden";
      } catch (e) { /* 老浏览器 */ }
    }

    // 打开期间视口会变（手机地址栏收起、键盘弹出、旋转）：跟着重新摆
    var vpBound = false;
    function vpUpdate() { if (panel && ui.open) place(); }
    function bindVp(on) {
      if (!!on === vpBound) return;
      vpBound = !!on;
      var m = on ? "addEventListener" : "removeEventListener";
      window[m]("resize", vpUpdate);
      window[m]("orientationchange", vpUpdate);
      var vv = window.visualViewport;
      if (vv) { vv[m]("resize", vpUpdate); vv[m]("scroll", vpUpdate); }
    }

    function restoreFocus() {      if (!panel) return;
      if (ui.focus === "q") {
        tfFocus(input);
        var c = typeof ui.caret === "number" ? Math.min(ui.caret, input.value.length) : input.value.length;
        try { input.setSelectionRange(c, c); } catch (e) { /* 部分输入类型不支持 */ }
      } else if (ui.focus === "all") {
        tfFocus(allBox);
      } else if (ui.focus === "row") {
        var rows = list.querySelectorAll(".ssd-tagf-row");
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].ssdKey === ui.focusKey) { tfFocus(rows[i]); return; }
        }
      }
    }

    function changed() {
      if (list) ui.scroll = list.scrollTop;
      paintBtn();
      // 宿主重绘会把整个面板换掉、页面高度瞬间塌成骨架，移动端浏览器会把
      // scrollY 夹到新的最大值 —— 看起来就是「点个标签被打回页首」
      // （用户 2026-11-26）。记住点之前的滚动位置，重绘完再放回去
      var keepY = window.scrollY || window.pageYOffset || 0;
      if (opts.onChange) opts.onChange();
      var restoreY = function () {
        if (keepY <= 0) return;
        if (Math.abs((window.scrollY || 0) - keepY) < 2) return;
        try { window.scrollTo({ top: keepY, behavior: "auto" }); }
        catch (_) { window.scrollTo(0, keepY); }
      };
      (window.requestAnimationFrame || setTimeout)(restoreY);
      // 常驻工具栏（发现页）不会因重绘重建：自己把面板刷一遍。演员 tab 这时
      // wrap 已被换掉（isConnected=false），新 mount 的那份会接着打开
      if (wrap.isConnected && panel) {
        paintList(false);
        restoreFocus();
      }
    }

    function open(restoring) {
      if (_tfOpen && _tfOpen.wrap !== wrap) {
        if (_tfOpen.wrap.isConnected) _tfOpen.close(false);
        _tfOpen = null;
      }
      ui.open = true;
      if (!panel) buildPanel();
      paintList(false);
      wrap.classList.add("is-open");
      btn.setAttribute("aria-expanded", "true");
      paintBtn();
      _tfOpen = { wrap: wrap, close: close, place: place };
      var settle = function () {
        if (!wrap.isConnected || !panel) return;
        place();
        list.scrollTop = restoring ? (ui.scroll || 0) : 0;
        if (restoring) restoreFocus();
        // 手机上不自动聚焦搜索框：弹出的键盘会盖住标签列表
        else if (!tfCoarse()) { ui.focus = "q"; tfFocus(input); }
      };
      bindVp(true);
      // 重绘后的再打开发生在宿主把工具栏挂进页面之前：等一帧再量位置、还焦点
      if (restoring) (window.requestAnimationFrame || setTimeout)(settle);
      else settle();
    }

    function close(refocus) {
      ui.open = false;
      ui.scroll = 0;
      ui.focus = "";
      ui.focusKey = "";
      bindVp(false);
      if (panel) {
        panel.remove();
        panel = input = list = allBox = clearBtn = null;
        remote = null;
        clearTimeout(remoteTimer);
        remoteSeq++;
      }
      wrap.classList.remove("is-open");
      btn.setAttribute("aria-expanded", "false");
      paintBtn();
      if (_tfOpen && _tfOpen.wrap === wrap) _tfOpen = null;
      if (refocus) tfFocus(btn);
    }

    btn.addEventListener("click", function () {
      if (ui.open && panel) close(false);
      else open(false);
    });
    paintBtn();
    if (ui.open) open(true);
    wrap.ssdRefresh = function () {
      paintBtn();
      if (panel) paintList(false);
    };
    return wrap;
  }

  // 发现页设置里改了「标签按钮」开关：tab 的工具栏是常驻渲染，得重画一次
  // 才按新设置挂上/摘掉按钮（关掉时规则已在设置页一侧清空）
  window.addEventListener("ssd:tagpref-changed", function () {
    if (document.querySelector(".ssd-tab-pane")) renderTabContent();
  });
  // 发现页设置里改了「带标签问源站」：规则没变，但「怎么问」变了，得按新开关重查一轮
  window.addEventListener("ssd:asktags-changed", function () {
    if (!document.querySelector(".ssd-tab-pane")) return;
    tagRulesChanged();
    renderTabContent();
  });

  // ─── 带标签问源站（K4）────────────────────────────────────────────────────
  // tab 是一页页取片的，只筛「已取到」的那批会漏掉后面的。开了开关、且这一轮还没
  // 把整个窗口拉完时，带标签向 stash-box 重问一次：
  //   「必须有」→ INCLUDES（all 且有多个 → INCLUDES_ALL）；只有排除 → EXCLUDES；
  //   排除的标签照旧在本地再筛一遍（源端不做「排除」以外的组合）。
  // 标签名 → 各源的 tag id：先看已加载场景里的 tags，没有再 searchTag（词典跨演员复用）。
  // 源上没有某个「必须有」标签 → 跳过这个源，并在工具栏下说清楚（不静默）。
  // ThePornDB 不认这套（自有关联模型），仍旧本地筛。
  var _tagIdCache = Object.create(null);   // endpoint -> { 标签 key -> id，"" = 源上没有 }
  var _tagReloadTimer = 0;

  // 开关：发现页 › 设置里的「带标签问源站」，默认关（用户 2026-11-26）。
  // 与发现页同一份 localStorage 偏好（同一 origin），不另存一份 yml
  function askTagsOnBox() {
    try {
      var p = JSON.parse(localStorage.getItem("SSD:dp:prefs") || "{}");
      return !!(p && p.askTags === true);
    } catch (_) { return false; }
  }
  // 这一轮是按什么规则问的（"" = 没带标签问）
  function tagLoadSig() {
    if (!tagButtonEnabled() || !askTagsOnBox()) return "";
    return tfSigOf(tabTagRules());
  }

  function tagIdMap(endpoint) {
    return _tagIdCache[endpoint] || (_tagIdCache[endpoint] = Object.create(null));
  }
  // 从已加载的场景里学标签 id：正常使用能省掉 searchTag
  function tagIdsRemember(endpoint, scenes) {
    var m = tagIdMap(endpoint);
    (scenes || []).forEach(function (sc) {
      ((sc && sc.tags) || []).forEach(function (t) {
        var k = tfKey(t && t.name);
        if (k && t && t.id) m[k] = String(t.id);
      });
    });
  }
  // 面板的「远程标签」：向源站查标签名（只查标签词典，不搜场景、不跨演员）
  function boxTagSearch(box, term, limit) {
    return callBoxGQL(box.endpoint, boxKey(box),
      "query($t: String!, $n: Int) { searchTag(term: $t, limit: $n) { id name aliases } }",
      { t: String(term || ""), n: limit || 10 }
    ).then(function (d) { return (d && d.searchTag) || []; });
  }
  // 这些标签 key 在某个源上的 id；源上没有的记 ""（记住，下次不再问）
  function resolveTagIds(box, keys, names) {
    var m = tagIdMap(box.endpoint);
    var missing = keys.filter(function (k) { return !Object.prototype.hasOwnProperty.call(m, k); });
    return Promise.all(missing.map(function (k) {
      return boxTagSearch(box, names[k] || k, 10).then(function (list) {
        var hit = list.filter(function (t) {
          return tfKey(t.name) === k || (t.aliases || []).some(function (a) { return tfKey(a) === k; });
        })[0];
        m[k] = hit ? String(hit.id) : "";
      });
    })).then(function () {
      var out = {};
      keys.forEach(function (k) { if (m[k]) out[k] = m[k]; });
      return out;
    });
  }
  // 一个源的标签条件：{ crit: {value, modifier} | null } 或 { skip: true, missing: [名字] }
  function tagCriterion(box) {
    var rules = tabTagRules();
    if (!tagLoadSig() || !tfActive(rules) || isTPDBBox(box)) return Promise.resolve({ crit: null });
    var inc = Object.keys(rules.inc), exc = Object.keys(rules.exc);
    var keys = inc.length ? inc : exc;
    var names = inc.length ? rules.inc : rules.exc;
    return resolveTagIds(box, keys, names).then(function (ids) {
      var known = keys.map(function (k) { return ids[k]; }).filter(Boolean);
      if (inc.length) {
        // 一个都找不到、或「要全部满足」却凑不齐 → 这个源上不可能有结果
        if (!known.length || (rules.all && known.length < inc.length)) {
          var lack = inc.filter(function (k) { return !ids[k]; }).map(function (k) { return names[k] || k; });
          return { skip: true, missing: lack };
        }
        return { crit: { value: known, modifier: rules.all && known.length > 1 ? "INCLUDES_ALL" : "INCLUDES" } };
      }
      return { crit: known.length ? { value: known, modifier: "EXCLUDES" } : null };
    });
  }

  // 面板上改了规则：没带标签问过、且整个窗口都已拉全 → 本地筛就是完整的，不用重问。
  // 其它情况把源端那一轮作废、带新规则重查；连点几个标签 = 一次查询（700ms 防抖）。
  function tagRulesChanged() {
    clearTimeout(_tagReloadTimer);
    var sig = tagLoadSig();
    if (sig === _state.tagLoadSig) return;
    if (!_state.tagLoadSig && _state.allLoaded) return;
    if (!_state.tagLoadSig) {
      // 记下「不带标签时」的场景集：面板继续列这些标签，否则越选列表越短
      _state.tagUniverse = getSearchFilteredMissing().map(function (item) { return item.scene || {}; });
    }
    var pid = _state.performerId, kind = _state.entityType;
    _tagReloadTimer = setTimeout(function () {
      if (_state.performerId !== pid || _state.entityType !== kind) return;
      if (tagLoadSig() === _state.tagLoadSig) return;
      _state.tagLoadSig = tagLoadSig();
      loadMissingScenes(true);
    }, 700);
  }
  // 面板的标签词典问哪个源：这个 tab 的第一个非 TPDB 源（StashDB 优先）
  function tagSearchBox() {
    var list = ((_state.queryBoxes && _state.queryBoxes.length ? _state.queryBoxes : (_state.allBoxes || []))
      .filter(function (b) { return b && b.endpoint && !isTPDBBox(b); }));
    var sdb = list.filter(function (b) { return /(^|\/\/|\.)stashdb\.org(\/|$)/i.test(b.endpoint); })[0];
    return sdb || list[0] || null;
  }
  // 被「源上没这个标签」挡掉的源 → 提示文案（多个同行列出）
  function tagMissingText(zh) {
    var names = [];
    Object.keys(_state.boxTagMissing || {}).forEach(function (ep) {
      var b = (_state.queryBoxes || []).filter(function (x) { return x.endpoint === ep; })[0];
      var label = b ? sourceLabel(b) : ep;
      var tags = _state.boxTagMissing[ep] || [];
      if (!tags.length) return;
      names.push(zh ? label + " 缺少标签「" + tags.join("、") + "」· 已跳过"
        : label + " has no tag " + tags.join(", ") + " · skipped");
    });
    return names.join(isZh() ? "；" : "; ");
  }

  // Native SceneCardGrid zoom formula:
  //   maxUsable = containerWidth - 30
  //   cols      = ceil(maxUsable / zoomWidths[zoom])
  //   cardWidth = maxUsable / cols - 10   (cards carry 5px margins → 10px gap)
  var ZOOM_WIDTHS = [280, 340, 480, 640];

  // Layout every rendered card grid (performer tab + discover page). Each
  // grid records its own zoom in data-zoom at render time, so one call —
  // including from the window resize handler — relayouts them all.
  function layoutCardGrid() {
    document.querySelectorAll(".ssd-card-grid").forEach(function (grid) {
      var cards = grid.querySelectorAll(".scene-card");
      // CSS grid 容器（发现页模块、窄屏演员弹窗）由网格轨道决定列宽：
      // 清掉可能残留的 inline width 后跳过（用户 2026-10-27）
      if (getComputedStyle(grid).display === "grid") {
        for (var k = 0; k < cards.length; k++) cards[k].style.width = "";
        return;
      }
      // pane 还是 display:none 时 clientWidth = 0，按它算会得出 maxUsable=120、
      // cols=1、卡片 110px —— tab 显示后没人再排一次，就一直缩成极小
      // （用户 2026-11-30）。此时不写死宽度，等 activateTab 补排。
      if (grid.clientWidth < 200) return;
      // 窄屏原生 Stash 卡片是单列全宽（实测 ≤576：容器宽 − 10px），旧公式
      // 多减了 30px。只对演员/工作室详情 tab 生效；发现页网格是 CSS grid
      // 已在上面跳过，演员弹窗 481–576 仍走公式（用户 2026-10-27）
      var narrowNative = window.innerWidth <= 576 &&
        !grid.closest(".ssd-dp-page") && !grid.closest(".ssd-dp-modal-scenes");
      var zoom = parseInt(grid.getAttribute("data-zoom"), 10);
      if (isNaN(zoom)) zoom = _state.zoom;
      var cardW;
      if (narrowNative) {
        cardW = Math.max(120, grid.clientWidth - 10);
      } else {
        var maxUsable = Math.max(120, grid.clientWidth - 30);
        var cols = Math.max(1, Math.ceil(maxUsable / ZOOM_WIDTHS[zoom]));
        cardW = maxUsable / cols - 10;
      }
      for (var i = 0; i < cards.length; i++) {
        cards[i].style.width = cardW + "px";
      }
    });
  }

  // ── List view — 1:1 native .table-list.scene-table (scene list table) ──
  // Structure captured from the native scenes page list mode; themes apply
  // automatically via native class names. No select-col (no bulk operations).
  function buildSceneTable(pageItems, opts) {
    var wrap = document.createElement("div");
    wrap.className = "table-list scene-table ssd-scene-table";

    var table = document.createElement("table");
    table.className = "table table-striped table-bordered";

    var thead = document.createElement("thead");
    var headRow = document.createElement("tr");
    [
      ["cover_image", tc("封面图片", "Cover")],
      ["title", tc("标题", "Title")],
      ["date", tc("日期", "Date")],
      ["scene_code", tc("工作室代码", "Studio Code")],
      ["duration", tc("时长", "Duration")],
      ["studio", tc("工作室", "Studio")],
      ["performers", tc("演员", "Performers")],
      ["tags", tc("标签", "Tags")],
    ].forEach(function (col) {
      var th = document.createElement("th");
      th.className = col[0] + "-head";
      th.textContent = col[1];
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    var borderRow = document.createElement("tr");
    var borderTh = document.createElement("th");
    borderTh.className = "border-row";
    borderTh.colSpan = 100;
    borderRow.appendChild(borderTh);
    thead.appendChild(borderRow);
    table.appendChild(thead);

    var tbody = document.createElement("tbody");
    pageItems.forEach(function (item) {
      tbody.appendChild(buildSceneRow(item, opts));
    });
    table.appendChild(tbody);

    wrap.appendChild(table);
    return wrap;
  }

  // 封面候选依次回退：TPDB 的外站直链常因防盗链 403，失败后换下一张
  //（images 里随后是 TPDB 自托管的 poster / background）

  // 动图候选（外站 gif / webp）：直接塞进 src 时，网络失败要等浏览器
  // 超时才触发 onerror，期间封面是空的（先黑屏再恢复静态图）。
  // 方案 A+B（用户 2026-10-26）：静态图先行 + 首图后台探测；失败写入
  // sessionStorage 负缓存，切页重建卡片时不再重复等待。
  // 2026-10-26 补：TPDB 首图多为外站普通 jpg（manyvids / phncdn /
  // iwantclips），不是动图但同样会失败空白 → 判定从「动图」扩到
  // 「与后备图不同域」；next() 也跳过负缓存命中的候选，不再每次重试。
  var IMG_FAIL_KEY = "SSD:imgfail.v1";
  var IMG_FAIL_TTL = 12 * 3600 * 1000;
  // 失败 10 分钟后允许后台重探一次：网络抖动 / 并发过高造成的「假失败」
  // 不会把外站封面钉死 12 小时（用户 2026-10-26 实测 30 张里 24 张误判）
  var IMG_FAIL_RETRY = 10 * 60 * 1000;

  function animUrl(u) {
    return /\.gif(?:$|[?#])/i.test(u) || /\.webp(?:$|[?#])/i.test(u);
  }
  function hostOf(u) {
    try { return new URL(u, location.href).host; } catch (_) { return ""; }
  }
  // 首图需要「先显示静态后备」：动图，或与后备图不同域（外站直链）
  function riskyFirst(list) {
    if (!list || list.length < 2) return false;
    var h = hostOf(list[0]);
    return animUrl(list[0]) || (h && h !== hostOf(list[1]));
  }
  function imgFailMap() {
    try {
      var o = JSON.parse(sessionStorage.getItem(IMG_FAIL_KEY) || "{}");
      return (o && typeof o === "object") ? o : {};
    } catch (_) { return {}; }
  }
  function imgFailed(u) {
    var o = imgFailMap(), ts = o[u];
    if (!ts) return false;
    if (Date.now() - ts > IMG_FAIL_TTL) {
      delete o[u];
      try { sessionStorage.setItem(IMG_FAIL_KEY, JSON.stringify(o)); } catch (_) {}
      return false;
    }
    return true;
  }
  function markImgFailed(u) {
    if (!u) return;
    var o = imgFailMap();
    o[u] = Date.now();
    try { sessionStorage.setItem(IMG_FAIL_KEY, JSON.stringify(o)); } catch (_) {}
  }
  // 负缓存里仍有效的失败时间戳（0 = 没有 / 已过期）
  function imgFailTs(u) {
    var ts = imgFailMap()[u];
    return ts && Date.now() - ts <= IMG_FAIL_TTL ? ts : 0;
  }
  function clearImgFail(u) {
    var o = imgFailMap();
    if (!u || !(u in o)) return;
    delete o[u];
    try { sessionStorage.setItem(IMG_FAIL_KEY, JSON.stringify(o)); } catch (_) {}
  }
  // 清空整张负缓存（刷新按钮）：用户主动刷新就是想重来一遍，
  // 网络恢复 / 换节点后不该再被上一次的失败记录挡住（用户 2026-10-31）
  function clearAllImgFail() {
    try { sessionStorage.removeItem(IMG_FAIL_KEY); } catch (_) {}
  }

  function setCoverImage(img, images) {
    var list = (images || []).map(function (i) { return i && i.url; })
      .filter(function (u) { return typeof u === "string" && u; });

    // 需要「静态先行」的首图：动图，或与后备图不同域（外站直链）。
    // TPDB 的 images[0] 常是 manyvids / phncdn 等外站 jpg，防盗链失败
    // 前同样会空一段；不同域即视为需要探测（StashDB 首图与后备同域）。
    var risky = riskyFirst(list) ? list[0] : "";
    var rest = list.slice(risky ? 1 : 0);
    // 10 分钟内确认失败 → 直接静态图；更早的失败仍先静态，但后台重探一次
    var riskTs = risky ? imgFailTs(risky) : 0;
    if (riskTs && Date.now() - riskTs < IMG_FAIL_RETRY) risky = "";

    var idx = 0, curSrc = "", fallbackSrc = "";
    // 负缓存整张读一次：每次重建卡片会进来一次，循环里再逐条解析就白花 JSON.parse
    var failMap = imgFailMap(), now = Date.now();
    function next() {
      // 10 分钟内确认失败的候选跳过（抖动期不反复重演空白）；更早的失败仍试一次。
      // 原来这里只看 12h TTL，一次网络波动就把封面钉死到会话结束 ——
      // 详情弹窗那边一直是 10 分钟窗口（probeModalGallery），两边语义现在对齐
      //（用户 2026-10-31：换节点后弹窗能显示、列表一直空）。
      while (idx < rest.length) {
        var ts = failMap[rest[idx]];
        if (ts && now - ts < IMG_FAIL_RETRY) { idx++; continue; }
        break;
      }
      if (idx >= rest.length) { img.style.visibility = "hidden"; return; }
      curSrc = rest[idx++];
      fallbackSrc = curSrc;
      img.style.visibility = "visible";
      img.src = curSrc;
    }
    img.onerror = function () {
      markImgFailed(curSrc);
      next();
    };
    next();

    if (!risky) return;
    // 超时（慢图）不算失败：保留静态图，不写负缓存（用户 2026-10-26）
    probeUrl(risky, 15000).then(function (st) {
      if (st === "error") { markImgFailed(risky); return; }
      if (st !== "ok") return;
      clearImgFail(risky); // 重探成功，解除负缓存
      img.onerror = function () {
        markImgFailed(risky);
        if (fallbackSrc) {
          img.onerror = function () { img.style.visibility = "hidden"; };
          img.src = fallbackSrc;
        } else {
          img.style.visibility = "hidden";
        }
      };
      img.style.visibility = "visible";
      img.src = risky;
    });
  }

  function buildSceneRow(item, opts) {
    var sc = item.scene;
    var tr = document.createElement("tr");

    // Cover — click opens the same detail modal as grid cards
    var coverTd = document.createElement("td");
    coverTd.className = "cover_image-data";
    var coverLink = document.createElement("a");
    coverLink.href = "javascript:void(0)";
    coverLink.onclick = function () { openModal(item, tr); };
    if (item.images.length > 0) {
      var img = document.createElement("img");
      img.loading = "lazy";
      img.className = "image-thumbnail";
      img.alt = sc.title || sc.code || "";
      setCoverImage(img, item.images);
      coverLink.appendChild(img);
    }
    coverTd.appendChild(coverLink);
    tr.appendChild(coverTd);

    // Title — opens the stash-box scene page in a new tab (does NOT open the modal)
    var titleTd = document.createElement("td");
    titleTd.className = "title-data";
    var titleLink = document.createElement("a");
    titleLink.href = boxSceneUrl(item.endpoint, sc.id);
    titleLink.target = "_blank";
    titleLink.rel = "noopener noreferrer";
    titleLink.title = sc.title || sc.code || "";
    var titleSpan = document.createElement("span");
    titleSpan.className = "ellips-data";
    titleSpan.textContent = sc.title || sc.code || tc("无标题", "Untitled");
    titleLink.appendChild(titleSpan);
    titleTd.appendChild(titleLink);
    // 徽章统一降到标题下一行（用户 2026-11-06）：这一列原本只放一行标题，
    // 下面的高度其实是空的；挂在文字尾巴上会挤掉标题的省略号，还随标题长短
    // 左右横跳。一行排开、与标题同一条左基线，窄屏真放不下才换行。
    var rowBadges = [];
    if (item.owned) rowBadges.push(["ssd-row-owned", tc("在库中", "In library")]);
    if (opts && opts.inlib && item.hasLocalPerformer) {
      rowBadges.push(["ssd-row-inlib", tc("库内演员", "Known")]);
    }
    if (_state.showIgnored && isItemIgnored(item)) {
      rowBadges.push(["ssd-row-ignored", tc("已忽略", "Ignored")]);
    }
    if (rowBadges.length) {
      var badgeRow = document.createElement("div");
      badgeRow.className = "ssd-row-badges";
      rowBadges.forEach(function (b) {
        var bsp = document.createElement("span");
        bsp.className = b[0];
        bsp.textContent = b[1];
        if (b[0] === "ssd-row-owned") {
          bsp.title = tc("这部片已在你的本地库中", "This scene is already in your library");
        } else if (b[0] === "ssd-row-inlib") {
          bsp.title = tc("这部片里有你库内的演员", "Features a performer in your library");
        }
        badgeRow.appendChild(bsp);
      });
      titleTd.appendChild(badgeRow);
    }
    tr.appendChild(titleTd);

    // Date / studio code / duration — plain cells
    var dateTd = document.createElement("td");
    dateTd.className = "date-data";
    dateTd.textContent = sc.release_date || "";
    tr.appendChild(dateTd);

    var codeTd = document.createElement("td");
    codeTd.className = "scene_code-data";
    codeTd.textContent = sc.code || "";
    tr.appendChild(codeTd);

    var durTd = document.createElement("td");
    durTd.className = "duration-data";
    durTd.textContent = sc.duration ? formatDuration(sc.duration) : "";
    tr.appendChild(durTd);

    // Studio — plain ellips-data (plugin rows have no filter-target pages)
    var studioTd = document.createElement("td");
    studioTd.className = "studio-data";
    if (sc.studio && sc.studio.name) {
      var studioSpan = document.createElement("span");
      studioSpan.className = "ellips-data";
      studioSpan.textContent = sc.studio.name;
      studioTd.appendChild(studioSpan);
    }
    tr.appendChild(studioTd);

    // Performers — native comma-list, plain <li><span> (no filter links)
    var perfTd = document.createElement("td");
    perfTd.className = "performers-data";
    var perfUl = document.createElement("ul");
    perfUl.className = "comma-list overflowable";
    (sc.performers || []).forEach(function (p) {
      var name = (p && p.performer && p.performer.name) || "";
      if (!name) return;
      var li = document.createElement("li");
      var span = document.createElement("span");
      span.textContent = name;
      li.appendChild(span);
      perfUl.appendChild(li);
    });
    perfTd.appendChild(perfUl);
    tr.appendChild(perfTd);

    // Tags — same comma-list structure
    var tagTd = document.createElement("td");
    tagTd.className = "tags-data";
    var tagUl = document.createElement("ul");
    tagUl.className = "comma-list overflowable";
    (sc.tags || []).forEach(function (t) {
      var name = (t && t.name) || "";
      if (!name) return;
      var li = document.createElement("li");
      var span = document.createElement("span");
      span.textContent = name;
      li.appendChild(span);
      tagUl.appendChild(li);
    });
    tagTd.appendChild(tagUl);
    tr.appendChild(tagTd);

    // K7：按标题认出来的「已在库中」在行里挂徽章（点开库里那条）
    decorateInLibRow(tr, item);
    return tr;
  }

  // 发现页按源渲染，它算好的「库内演员映射」要交给这里 —— 场景弹窗的头像卡读的
  // 是 _state.localPerformerMaps，而那份只在演员页初始化时填过；发现页原先没有
  // 交过来，库内演员在弹窗里也只能走源站头像。合并而不是替换：两边可能各覆盖一部分源。
  function setLocalPerformerMaps(maps) {
    if (!maps || typeof maps !== "object") return;
    Object.keys(maps).forEach(function (ep) {
      var m = maps[ep];
      if (m && typeof m === "object") _state.localPerformerMaps[ep] = m;
    });
  }

  // ctx (optional): view state override for the discover page —
  // { zoom, queryBoxes, localPerformerMaps }. Defaults to the performer tab's.
  function buildSceneCard(item, idx, ctx) {
    var st = ctx || _state;
    var sc = item.scene;

    // Native Stash grid-card structure (themes apply automatically):
    //   .scene-card.grid-card.card > .video-section (.scene-card-preview +
    //   .studio-overlay + .scene-specs-overlay) + .card-section (title/date/desc)
    var card = document.createElement("div");
    card.className = "scene-card zoom-" + st.zoom + " grid-card card ssd-scene-card";

    var videoSection = document.createElement("div");
    videoSection.className = "video-section thumbnail-section";

    var preview = document.createElement("div");
    preview.className = "scene-card-preview";

    if (item.images.length > 0) {
      var img = document.createElement("img");
      img.className = "scene-card-preview-image";
      img.loading = "lazy";
      img.alt = sc.title || sc.code || "";
      setCoverImage(img, item.images);
      preview.appendChild(img);
    }

    // Box source pill — bottom-left corner (native has no fixed content there),
    // only meaningful with multiple stash-boxes.
    // 挂在 .thumbnail-section 而不是 .scene-card-preview：sfwswitch（社区「NSFW 模糊」
    // 插件）给 preview 整体上 blur(30px)，角标在这种子树里会跟着糊掉、字看不清
    // （用户 2026-10-28「库内徽章很不明显」的成因之一）。角标是文字信息，
    // 留在模糊层外更合理。
    if (st.queryBoxes.length > 1) {
      var boxBadge = document.createElement("span");
      boxBadge.className = "ssd-overlay-box";
      boxBadge.textContent = item.boxName;
      videoSection.appendChild(boxBadge);
    }

    // 「已忽略」角标：只在「临时查看已忽略」打开时出现。这些片平时被过滤器挡住，
    // 既然放出来了就得标明白 —— 否则用户以为忽略没生效（用户 2026-10-30）。
    // 插在「预告」之前：CSS 用相邻选择器把它后面的预告角标压下一行，两者不重叠。
    var shownIgnored = !!(st.showIgnored && isItemIgnored(item));
    if (shownIgnored) {
      var ignBadge = document.createElement("span");
      ignBadge.className = "ssd-overlay-ignored";
      ignBadge.textContent = tc("已忽略", "Ignored");
      videoSection.appendChild(ignBadge);
    }

    // Preview pill for future-dated scenes — top-left corner
    if (sc.release_date && sc.release_date > localDateStr(new Date())) {
      var prevBadge = document.createElement("span");
      prevBadge.className = "ssd-overlay-preview";
      prevBadge.textContent = tc("预告", "Preview");
      videoSection.appendChild(prevBadge);
    }

    videoSection.appendChild(preview);

    // Studio name — top-right (native .studio-overlay)
    if (sc.studio && sc.studio.name) {
      var studioEl = document.createElement("div");
      studioEl.className = "studio-overlay";
      var studioLink = document.createElement("a");
      studioLink.href = "javascript:void(0)";
      studioLink.textContent = sc.studio.name;
      studioEl.appendChild(studioLink);
      videoSection.appendChild(studioEl);
    }

    // Duration — bottom-right (native .scene-specs-overlay)
    if (sc.duration) {
      var specs = document.createElement("div");
      specs.className = "scene-specs-overlay";
      var dur = document.createElement("span");
      dur.className = "overlay-duration";
      dur.textContent = formatDuration(sc.duration);
      specs.appendChild(dur);
      videoSection.appendChild(specs);
    }

    card.appendChild(videoSection);

    // Below cover: title / date / intro (native .card-section layout)
    var cardSection = document.createElement("div");
    cardSection.className = "card-section";

    var title = document.createElement("h5");
    title.className = "card-section-title flex-aligned";
    var titleText = document.createElement("div");
    titleText.className = "TruncatedText";
    // 行数由插件 CSS 控制（默认 2 行，发现页窄屏 1 行）——inline style 无法被
    // 媒体查询覆盖，只能靠 !important，故迁到样式表（用户 2026-10-27）
    titleText.textContent = sc.title || sc.code || tc("无标题", "Untitled");
    title.appendChild(titleText);
    // 原生标题外面还包一层 <a>，主题靠 .card-section > a:first-child 把标题
    // 放在左列、日期放右列；少了它标题会铺满整行，日期被挤到标题上方
    // （Flexoki 实测）。不带 href：点击照旧冒泡到 card 打开弹窗，不导航。
    var titleLink = document.createElement("a");
    titleLink.appendChild(title);
    cardSection.appendChild(titleLink);

    var details = document.createElement("div");
    details.className = "scene-card__details";

    if (sc.release_date) {
      var date = document.createElement("span");
      date.className = "scene-card__date";
      date.textContent = sc.release_date;
      details.appendChild(date);
    }

    if (sc.details) {
      var desc = document.createElement("div");
      desc.className = "TruncatedText scene-card__description";
      desc.textContent = sc.details;
      details.appendChild(desc);
    }

    cardSection.appendChild(details);

    card.appendChild(cardSection);

    // Native-style popover badges below the text: tag count + performer count.
    // 与原生一致：<hr> 和 .card-popovers 是 .card-section 的兄弟节点，
    // 27px 的间隔来自 Stash 自己的 .scene-card > hr 规则（嵌在 section 里就吃不到）
    var performers = (sc.performers || []).map(function (p) { return p.performer; }).filter(Boolean);
    var tags = (sc.tags || []).filter(Boolean);
    if (performers.length > 0 || tags.length > 0) {
      card.appendChild(document.createElement("hr"));

      var popovers = document.createElement("div");
      popovers.setAttribute("role", "group");
      popovers.className = "card-popovers btn-group";

      if (tags.length > 0) {
        var tagCount = document.createElement("div");
        tagCount.className = "tag-count";
        var tagBtn = document.createElement("button");
        tagBtn.type = "button";
        tagBtn.className = "minimal btn btn-primary";
        tagBtn.innerHTML = SSD_ICON_TAG + "<span>" + tags.length + "</span>";
        attachHoverPopover(tagBtn, function () { return buildTagPopoverContent(tags); });
        tagCount.appendChild(tagBtn);
        popovers.appendChild(tagCount);
      }

      if (performers.length > 0) {
        var perfCount = document.createElement("div");
        perfCount.className = "performer-count";
        var perfBtn = document.createElement("button");
        perfBtn.type = "button";
        perfBtn.className = "minimal btn btn-primary";
        perfBtn.innerHTML = SSD_ICON_USER + "<span>" + performers.length + "</span>";
        attachHoverPopover(perfBtn, function () {
          return buildPerformerPopoverContent(performers, item.endpoint, st.localPerformerMaps,
            { noActorJump: !!st.performerId });
        });
        perfCount.appendChild(perfBtn);
        popovers.appendChild(perfCount);
      }

      card.appendChild(popovers);
    }

    card.onclick = function () { openModal(item, card); };
    // K7：按标题认出来的「已在库中」—— 左上角标签（点开库里那条）+ 加编号按钮
    decorateInLibCard(card, item);
    return card;
  }

  // ─── Hover popovers on card badges (mimics native .hover-popover-content) ──

  var SSD_ICON_TAG =
    '<svg data-prefix="fas" data-icon="tag" class="svg-inline--fa fa-tag fa-icon" role="img" viewBox="0 0 512 512" aria-hidden="true">' +
    '<path fill="currentColor" d="M32.5 96l0 149.5c0 17 6.7 33.3 18.7 45.3l192 192c25 25 65.5 25 90.5 0L483.2 333.3c25-25 25-65.5 0-90.5l-192-192C279.2 38.7 263 32 246 32L96.5 32c-35.3 0-64 28.7-64 64zm112 16a32 32 0 1 1 0 64 32 32 0 1 1 0-64z"></path></svg>';
  // 「标签工具」：两个叠在一起的价签。与演员详情「短片」tab 的那个按钮同一枚图标
  // （Stash 原生工具栏里的 fa-tags，路径原样抄自页面，用户 2026-11-26）
  var SSD_ICON_TAGS =
    '<svg data-prefix="fas" data-icon="tags" class="svg-inline--fa fa-tags fa-icon" role="img" viewBox="0 0 576 512" aria-hidden="true">' +
    '<path fill="currentColor" d="M401.2 39.1L549.4 189.4c27.7 28.1 27.7 73.1 0 101.2L393 448.9c-9.3 9.4-24.5 9.5-33.9 .2s-9.5-24.5-.2-33.9L515.3 256.8c9.2-9.3 9.2-24.4 0-33.7L367 72.9c-9.3-9.4-9.2-24.6 .2-33.9s24.6-9.2 33.9 .2zM32.1 229.5L32.1 96c0-35.3 28.7-64 64-64l133.5 0c17 0 33.3 6.7 45.3 18.7l144 144c25 25 25 65.5 0 90.5L285.4 418.7c-25 25-65.5 25-90.5 0l-144-144c-12-12-18.7-28.3-18.7-45.3zm144-85.5a32 32 0 1 0 -64 0 32 32 0 1 0 64 0z"></path></svg>';
  var SSD_ICON_USER =
    '<svg data-prefix="fas" data-icon="user" class="svg-inline--fa fa-user fa-icon" role="img" viewBox="0 0 448 512" aria-hidden="true">' +
    '<path fill="currentColor" d="M224 248a120 120 0 1 0 0-240 120 120 0 1 0 0 240zm-29.7 56C95.8 304 16 383.8 16 482.3 16 498.7 29.3 512 45.7 512l356.6 0c16.4 0 29.7-13.3 29.7-29.7 0-98.5-79.8-178.3-178.3-178.3l-59.4 0z"></path></svg>';

  // Show a hover-only popover under `el`; `buildContent()` returns a Node.
  // The popover is hoverable (mouse can rest on it without hiding) but fully
  // inert — clicks are swallowed so the scene modal never opens.
  function attachHoverPopover(el, buildContent) {
    var pop = null;
    var hideTimer = null;
    var resizeObs = null;

    function show() {
      clearTimeout(hideTimer);
      if (pop && pop.parentNode) return;
      pop = document.createElement("div");
      pop.className = "popover hover-popover-content bs-popover-bottom show fade";
      pop.setAttribute("role", "tooltip");
      // Hoverable so the popover stays visible while the mouse is on it,
      // but no interaction is possible (display-only, never clickable)
      pop.style.pointerEvents = "auto";
      pop.style.cursor = "default";
      // .bs-popover-bottom 自带 margin-top: .5rem，会把定位后的浮窗再推下去
      pop.style.margin = "0";
      // 原生 hover popover 没有 .popover-body，内容直接挂在 .popover 下，
      // 内边距全靠徽章自带的 5px margin
      pop.appendChild(buildContent());

      // 贴边时浮窗会脱离按钮，尖尖必须跟着按钮走（等价 popper 的 arrow offset），
      // 否则指向浮窗外面的空白处
      var arrow = document.createElement("span");
      arrow.className = "ssd-hover-arrow";
      pop.appendChild(arrow);
      document.body.appendChild(pop);

      // 三角的填充与描边取浮窗自己的颜色，主题换了也不用改样式表
      var pcs = getComputedStyle(pop);
      pop.style.setProperty("--ssd-pop-bg", pcs.backgroundColor);
      pop.style.setProperty("--ssd-pop-line", pcs.borderTopColor);

      // 定位要可重入：演员浮窗里有头像，图片加载完宽度会变，那时必须重算，
      // 否则浮窗左边界按旧宽度夹好、尖尖还指着旧位置
      function place() {
        if (!pop || !pop.parentNode) return;
        var r = el.getBoundingClientRect();
        var pw = pop.offsetWidth;
        var pageX = window.scrollX;
        var pageY = window.scrollY;
        var center = r.left + pageX + r.width / 2;
        var left = Math.round(center - pw / 2);
        // 坐标取整，和原生 popper 的输出一致：亚像素会让浮窗 0.67px 的边框与
        // 尖尖的内三角错开半像素，衔接处看起来是一条断开的深色横线
        left = Math.max(Math.round(pageX) + 8, Math.min(left,
          Math.round(pageX + document.documentElement.clientWidth - pw - 8)));
        pop.style.left = left + "px";
        pop.style.top = (Math.round(r.bottom + pageY) + 7) + "px";
        var ax = Math.round(center - left);
        arrow.style.left = Math.max(10, Math.min(ax, pw - 10)) + "px";
      }
      place();
      requestAnimationFrame(place);
      if (window.ResizeObserver) {
        resizeObs = new ResizeObserver(place);
        resizeObs.observe(pop);
      }

      // Keep the popover open while the mouse rests on it; the 150ms grace
      // period in hide() covers the badge → popover crossing
      pop.addEventListener("mouseenter", function () { clearTimeout(hideTimer); });
      pop.addEventListener("mouseleave", hide);
      pop.addEventListener("click", function (e) { e.stopPropagation(); });
    }

    function hide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(function () {
        if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
        if (pop && pop.parentNode) pop.parentNode.removeChild(pop);
        pop = null;
      }, 150);
    }

    el.addEventListener("mouseenter", show);
    el.addEventListener("mouseleave", hide);
    // Badge clicks must not open the scene modal
    el.addEventListener("click", function (e) { e.stopPropagation(); });
  }

  function buildTagPopoverContent(tags) {
    var frag = document.createDocumentFragment();
    tags.forEach(function (t) {
      var span = document.createElement("span");
      span.className = "tag-item tag-link badge badge-secondary";
      span.textContent = t.name || "";
      frag.appendChild(span);
    });
    return frag;
  }

  function buildPerformerPopoverContent(performers, endpoint, localMaps, opts) {
    var frag = document.createDocumentFragment();
    var localMap = (localMaps || _state.localPerformerMaps || {})[(endpoint || "").toLowerCase()] || {};
    // 演员自己的「发现」tab 里，浮窗里的演员本来就是当前页这位（或同组的本地演员），
    // 再跳发现页演员详情只会跨模块绕一圈；这时只展示头像，不挂跳转。
    var noActorJump = !!(opts && opts.noActorJump);

    var local = [];
    var remote = [];
    performers.forEach(function (p) {
      var lp = localMap[String(p.id).toLowerCase()];
      if (lp) local.push({ p: p, lp: lp });
      else remote.push(p);
    });

    function localRow(p, lp) {
      var row = document.createElement("div");
      row.className = "performer-tag-container row";
      var imgWrap = document.createElement("div");
      imgWrap.className = "performer-tag col m-auto zoom-2";
      var img = document.createElement("img");
      img.className = "image-thumbnail";
      img.alt = p.name || "";
      img.src = appUrl("/performer/" + lp.id + "/image");
      imgWrap.appendChild(img);
      // 场景卡浮窗里的本地演员头像 → 发现页「本地有更新」的演员详情。
      // 浮窗本身是 display-only，必须 stopPropagation，别让点击冒泡成打开场景弹窗。
      // 但在演员页自己的「发现」tab 里（noActorJump）不挂，避免同一位演员原地绕圈。
      if (!noActorJump) {
        imgWrap.title = tc("查看本地演员详情", "Open local performer details");
        imgWrap.style.cursor = "pointer";
        imgWrap.addEventListener("click", function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (SSD.dp && typeof SSD.dp.openLocalPerformer === "function") SSD.dp.openLocalPerformer(lp.id, p.id);
          // 点击已经离开浮窗：页面内 switchView 不会清 body 上的浮窗，手动收掉，
          // 避免详情页上还挂着一层旧卡片的 hover 内容。
          var pop = imgWrap.closest(".hover-popover-content");
          if (pop) pop.remove();
        });
      }
      row.appendChild(imgWrap);
      var name = document.createElement("span");
      name.className = "tag-item tag-link d-block badge badge-secondary";
      name.textContent = p.name || "";
      row.appendChild(name);
      return row;
    }

    function remoteRow(p) {
      var name = document.createElement("span");
      // No d-block: names flow side by side like the native tag popover badges
      name.className = "tag-item tag-link badge badge-secondary";
      name.textContent = p.name || "";
      return name;
    }

    // Local performers first (avatar + name), then non-local (name only)
    local.forEach(function (x) { frag.appendChild(localRow(x.p, x.lp)); });
    remote.forEach(function (p) { frag.appendChild(remoteRow(p)); });
    return frag;
  }

  function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return "";
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    if (h > 0) return h + ":" + pad(m) + ":" + pad(s);
    return m + ":" + pad(s);
  }

  // ─── Modal ────────────────────────────────────────────────────────────────

  var _modalEl = null;
  var _modalBackId = 0;   // 返回键垫层 id（modalBack.hold 的返回值）
  var _carouselIdx = 0;
  var _modalImages = []; // current open modal's image URL list (cover + DMM shots)
  var _modalGalleryDone = false;
  var _gallerySeq = 0;          // 当前弹窗的打开序号，DMM 探测回调凭它判断是否过期
  // 剧照按钮状态（用户 2026-11-01）：自动路径只探 r18 的 json，逐张枚举改成用户
  // 主动点按钮才跑。cid 为空表示这条解析不出版号（欧美片等），按钮永不出现。
  var _gallery = { cid: null, loading: false, tried: false, empty: false, found: 0, jumpTo: "" };
  var _modalListProbed = null;  // Promise<list 中实际可加载的 URL>
  var _modalKeep = [];          // 探测通过的列表图（动图优先）
  var _modalExtra = [];         // 详情图 + DMM 截图
  var _searchPage = 1;
  var _searchPerPage = 20;
  var _searchResults = [];
  var _searchLow = [];          // 标题匹配度低、默认折叠的结果
  var _searchAlts = [];         // 当前场景的备选搜索词（0 结果时给一键换词）
  var _searchCands = [];        // 主词 + 备选，用于判断某次搜索词属于哪种自动判定
  var _searchBarCtx = null;     // { item, btn }：备选按钮重搜时要用
  var _searchCurQuery = "";     // 最近一次实际下发的搜索词
  var _searchBusy = false;      // 搜索是同步 op：连点会排队发两次请求，直接挡掉

  // 翻页的目标序列：不从调用方传列表，而是从触发卡片反查同一容器里的兄弟节点 ——
  // .ssd-scene-card 与 .ssd-scene-table 的 tr 都挂了 __ssdItem，所以演员页 / 工作室页 /
  // 发现页 / 演员弹层四个入口自动都支持，不用各改一遍。演员卡（__kind:"performer"）
  // 没有 .scene，按 scene 是否存在过滤掉。
  var _modalNav = { list: [], idx: -1 };
  // 打开序号：连翻时用它丢弃过期回调（详情请求与图片探测都可能晚到）
  var _modalSeq = 0;

  function collectModalNav(anchor) {
    _modalNav = { list: [], idx: -1 };
    var host = null;
    if (anchor && anchor.closest) {
      host = anchor.closest(".ssd-card-grid") || anchor.closest(".ssd-scene-table") || anchor.closest("tbody");
    }
    if (!host) return;
    var nodes = host.querySelectorAll(".ssd-scene-card, tr");
    var list = [], idx = -1;
    for (var i = 0; i < nodes.length; i++) {
      var it = nodes[i].__ssdItem;
      if (!it || !it.scene) continue;
      if (nodes[i] === anchor || (nodes[i].contains && nodes[i].contains(anchor))) idx = list.length;
      list.push({ item: it, el: nodes[i] });
    }
    _modalNav = { list: list, idx: idx };
  }

  function modalNavStep(delta) {
    var nav = _modalNav;
    if (!nav.list.length || nav.idx < 0) return false;
    var target = nav.idx + delta;
    // 第一版到头就停：跨页/跨分组要接分页与筛选状态，牵扯面太大（用户 2026-11-01）
    if (target < 0 || target >= nav.list.length) return false;
    var entry = nav.list[target];
    openModal(entry.item, entry.el);
    // 翻过去的也算看过。点卡片那条路径的标已读挂在 click 上，这里走事件，
    // 发现页自己接（主 JS 不认识 readMark，也不能反向依赖 discover.js）
    try {
      document.dispatchEvent(new CustomEvent(SCENE_VIEWED_EVENT, {
        detail: { item: entry.item, el: entry.el }, bubbles: true,
      }));
    } catch (e) {}
    return true;
  }

  function openModal(item, anchor) {
    var seq = ++_modalSeq;
    _state.modal = item;
    _state.modalLoading = true;
    hidePerformerCard();
    collectModalNav(anchor);
    _carouselIdx = 0;
    var list = (item.images || []).map(function (i) { return i && i.url; })
      .filter(function (u) { return typeof u === "string" && u; });
    _modalGalleryDone = false;
    _gallerySeq = seq;
    _gallery = { cid: null, loading: false, tried: false, empty: false, found: 0, jumpTo: "" };
    _modalKeep = [];
    _modalExtra = [];
    _searchPage = 1;
    _searchResults = [];
    _searchLow = [];
    // 外站直链可能被防盗链拒绝或只是很慢：弹层先显示静态后备图，
    // 再逐张后台探测、加载成功才补进轮播（用户 2026-10-26：打开不能先空白）
    var initial = list[0] || "";
    if (riskyFirst(list)) initial = list[1];
    _modalImages = initial ? [initial] : [];
    _modalKeep = _modalImages.slice();
    buildModal(item);

    var addKeep = function (u) {
      if (seq !== _modalSeq) return;
      if (_modalKeep.indexOf(u) >= 0) return;
      _modalKeep = list.filter(function (x) { return x === u || _modalKeep.indexOf(x) >= 0; });
      recomputeModalImages();
    };
    var probes = list.map(function (u) {
      if (u === initial) return Promise.resolve();
      // 10 分钟内确认失败的直接跳过；更早的失败仍重探（可能只是当时抖动）
      var ts = imgFailTs(u);
      if (ts && Date.now() - ts < IMG_FAIL_RETRY) return Promise.resolve();
      return probeUrl(u, 15000).then(function (st) {
        if (st === "ok") {
          clearImgFail(u);
          if (seq === _modalSeq) addKeep(u);
        } else if (st === "error") {
          markImgFailed(u);
        }
        // timeout：只是慢，不写负缓存，下次打开再试
      });
    });
    // 4 秒后放行详情图合并（慢图探测继续在后台跑，成功后再补进轮播）
    _modalListProbed = Promise.race([
      Promise.all(probes),
      new Promise(function (r) { setTimeout(r, 4000); }),
    ]);

    // 2026-11-28：原先这里打一次 findScene 拿完整详情，导演/发行日/演员性别都要
    // 等它回来才画（表现就是演员名徽章过几秒才变色）。列表字段已补齐，弹窗首帧
    // 就是全的，这只剩「DMM 截图探测」还需要跑一次。
    _state.modalLoading = false;
    probeModalGallery(item);
  }

  // 只拆 DOM，不动 history 垫层也不清 _state —— 翻到隔壁场景时垫层要复用，
  // 否则每翻一条就 pushState + back() 一次，返回键会退成一串历史。
  function destroyModalDom() {
    hidePerformerCard();
    if (_modalEl) { _modalEl.remove(); _modalEl = null; }
  }

  function closeModal() {
    destroyModalDom();
    // 已读记录在弹窗里只记内存，关弹窗这刻一次性提交服务器（2026-12-01）
    if (SSD.dpReadFlush) { try { SSD.dpReadFlush(); } catch (_) {} }
    // 把自己压的那条 history 记录退掉（返回键关的这次会跳过，见 modalBack）
    if (_modalBackId) { modalBack.release(_modalBackId); _modalBackId = 0; }
    _state.modal = null;
    _state.modalLoading = false;
    _modalNav = { list: [], idx: -1 };
  }

  // 关闭叉：`&times;` 的字形墨迹比按钮中心低 3px（20px 字号在 34px 方框里实测
  // 按钮中心 57 / 墨迹中心 60），换 SVG 才像素级居中（用户 2026-11-30）。
  var MODAL_X_SVG = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M3.2 3.2l7.6 7.6M10.8 3.2l-7.6 7.6"/></svg>';

  // 折叠面板的箭头（简介折叠、原来的详情折叠共用一个形状）
  var PANEL_CHEV_SVG = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3 5.2L7 9.2l4-4"/></svg>';

  function buildModal(item) {
    // 翻到隔壁场景时只拆旧 DOM：history 垫层留着复用（见 destroyModalDom 注释）
    if (_modalEl) destroyModalDom();

    var overlay = document.createElement("div");
    overlay.className = "ssd-modal-overlay";
    bindOverlayClose(overlay, closeModal);

    var modal = document.createElement("div");
    modal.className = "ssd-modal";
    // F2：读屏与键盘用户要能识别这是一个对话框（C5 无鼠标回归里发现的缺口）
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", tc("场景详情", "Scene details"));

    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ssd-modal-close";
    closeBtn.innerHTML = MODAL_X_SVG;
    closeBtn.setAttribute("aria-label", tc("关闭", "Close"));
    closeBtn.onclick = closeModal;
    modal.appendChild(closeBtn);

    // 上一条 / 下一条（用户 2026-11-01）：序列来自 collectModalNav，只在能翻的时候出现。
    // 到头禁用而不是循环 —— 循环会让人以为"怎么又回到开头"，也判断不出还剩几条。
    // 挂到 overlay 上而不是 modal：贴在弹窗外侧时不能被 modal 的 overflow:hidden 裁掉。
    var nav = _modalNav;
    var canPrev = nav.idx > 0;
    var canNext = nav.idx >= 0 && nav.idx < nav.list.length - 1;
    if (nav.idx >= 0 && nav.list.length > 1) {
      var navPrev = document.createElement("button");
      navPrev.type = "button";
      navPrev.className = "ssd-modal-nav ssd-modal-nav-prev";
      navPrev.innerHTML = "&#10094;";
      navPrev.title = tc("上一条场景", "Previous scene");
      navPrev.setAttribute("aria-label", tc("上一条场景", "Previous scene"));
      navPrev.disabled = !canPrev;
      navPrev.onclick = function (e) { e.stopPropagation(); modalNavStep(-1); };
      overlay.appendChild(navPrev);

      var navNext = document.createElement("button");
      navNext.type = "button";
      navNext.className = "ssd-modal-nav ssd-modal-nav-next";
      navNext.innerHTML = "&#10095;";
      navNext.title = tc("下一条场景", "Next scene");
      navNext.setAttribute("aria-label", tc("下一条场景", "Next scene"));
      navNext.disabled = !canNext;
      navNext.onclick = function (e) { e.stopPropagation(); modalNavStep(1); };
      overlay.appendChild(navNext);
    }

    // 内容装进内层滚动容器：关闭按钮悬浮在弹窗右上角，不随内容滚动
    // （与演员弹窗 .ssd-dp-modal-body 同构 — 用户 2026-10-27）
    var body = document.createElement("div");
    body.className = "ssd-modal-body";
    modal.appendChild(body);

    // 移动端横滑切场景（用户 2026-11-01）：封面上的横滑归图集轮播，所以起点
    // 落在 .ssd-carousel-hero 里的手势不接；其余区域横滑才是翻场景。
    // 阈值 50px 且横向位移要两倍于纵向，避免斜着滚动时误翻。
    if (nav.idx >= 0 && nav.list.length > 1) {
      var tsx = 0, tsy = 0, tracking = false;
      body.addEventListener("touchstart", function (e) {
        tracking = false;
        if (e.touches.length !== 1) return;
        if (e.target.closest && e.target.closest("[data-ssd-carousel-hero]")) return;
        tsx = e.touches[0].clientX;
        tsy = e.touches[0].clientY;
        tracking = true;
      }, { passive: true });
      body.addEventListener("touchend", function (e) {
        if (!tracking) return;
        tracking = false;
        var t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        var dx = t.clientX - tsx, dy = t.clientY - tsy;
        if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 2) return;
        // 右滑＝上一条，与"往回翻"的方向感一致
        modalNavStep(dx > 0 ? -1 : 1);
      }, { passive: true });
    }

    // Section 1: Carousel (cover + screenshots)
    var carouselSection = document.createElement("div");
    carouselSection.className = "ssd-modal-section";
    carouselSection.style.padding = "0";
    carouselSection.appendChild(buildCarousel(_modalImages, item.scene));
    body.appendChild(carouselSection);

    // Section 2: Action buttons
    var actionSection = document.createElement("div");
    actionSection.className = "ssd-modal-section";
    var btnRow = document.createElement("div");
    btnRow.className = "ssd-modal-acts";

    var saveBtn = ssdActButton({
      tone: "primary",
      icon: ACT_ADD_SVG,
      label: tc("加入库", "Add to Library"),
      title: tc("预览字段后写入本地库", "Preview fields, then add to the library"),
      on: function () { handleSaveScene(item, saveBtn); },
    });
    // 已在库的直接定态：热门榜现在是完整榜单（保留名次），点进去不该还挂着
    // 一个可点的「加入库」（用户 2026-11-06）。item.owned 只由热门数据集给，
    // 其它视图的数据集本身已按「未拥有」过滤，所以这里不发额外查询。
    if (item.owned) markActOwned(saveBtn);
    btnRow.appendChild(saveBtn);

    var openBtn = ssdActButton({
      label: brandNameForEndpoint(item.endpoint),
      trail: FIND_EXT_SVG,
      title: tc("在源站打开这条场景", "Open this scene on the source"),
      on: function () { handleOpenInBox(item); },
    });
    openBtn.setAttribute("data-ssd-open-btn", "");
    btnRow.appendChild(openBtn);

    var searchBtn = ssdActButton({
      icon: ACT_FIND_SVG,
      label: tc("找资源", "Find"),
      title: tc("用番号/标题在 Jackett 里搜资源", "Search Jackett by code/title"),
      on: function () { handleSearchResources(item, searchBtn); },
    });
    btnRow.appendChild(searchBtn);

    // Whisparr（用户 2026-11-09）：只对 stashdb 源出现 —— Whisparr 拿 stash_id
    // 去反查 TPDB 元数据，javstash 的 ID 它不认，加进去只是空壳记录。
    // 是否真的显示还要看配置：后端没填 URL/Key 时 status 返回 configured:false，
    // 挂载后自己摘掉，前端不需要读 yml。
    var whisperBtn = null;
    if (isStashdbEndpoint(item.endpoint)) {
      whisperBtn = ssdActButton({
        icon: ACT_SEND_SVG,
        label: tc("Whisparr", "Whisparr"),
        title: tc("让 Whisparr 搜索并下载这条场景",
                 "Let Whisparr search for and download this scene"),
        on: function () { handlePushWhisparr(item, whisperBtn); },
      });
      btnRow.appendChild(whisperBtn);
    }

    // 忽略（§C8）：主按钮区最右，二次点击确认。图标 + 文字并存 —— 几颗大按钮
    // 旁边一个纯图标认不出来；arm 态把文字换成「确认忽略？」才不至于误按。
    // 外观与「演员详情弹层」的忽略按钮同源（用户 2026-10-30）。
    var banBtn = ssdBanButton({
      label: tc("忽略", "Ignore"),
      title: tc("忽略这条场景（可在忽略记录里恢复）", "Ignore this scene (restore from the ignore records)"),
      aria: tc("忽略这条场景", "Ignore this scene"),
      onConfirm: function () { toggleIgnoreScene(item); },
    });
    btnRow.appendChild(banBtn);
    // 窄屏分列要看实际有几颗（stashdb 源多一颗 Whisparr），数目交给 CSS
    syncActCols(btnRow);

    actionSection.appendChild(btnRow);
    body.appendChild(actionSection);

    // Section 3: Details —— 列表数据已含全部字段，首帧一次画完（2026-11-28）
    // 详情本身不折叠：只有「简介」默认收 5 行（用户 2026-11-30）
    var details = document.createElement("div");
    details.className = "ssd-modal-section";
    details.setAttribute("data-ssd-details", "");
    renderDetailsInto(details, item.scene, item);
    body.appendChild(details);

    // URL 下方的一行提示（用户 2026-11-01）：桌面讲按键、移动端讲手势。两段都渲染，
    // 用媒体查询切换 —— 比读 UA 稳，也省得在 resize 时重算。
    // 末尾挂「当前位置 / 总数」：手机端箭头是隐藏的，这是那边唯一的位置参照；
    // 数字单独一个 span 用等宽数字，翻条时不会左右抖。翻条会整块重建弹窗，
    // 所以这里取 _modalNav 的当前值就够，不用额外刷新。
    if (nav.idx >= 0 && nav.list.length > 1) {
      var navHint = document.createElement("div");
      navHint.className = "ssd-modal-navhint";
      var hintKey = document.createElement("span");
      hintKey.className = "ssd-navhint-desktop";
      hintKey.textContent = tc("按 ← → 切换", "Press ← → to switch");
      var hintSwipe = document.createElement("span");
      hintSwipe.className = "ssd-navhint-mobile";
      hintSwipe.textContent = tc("左右滑动切换", "Swipe to switch");
      var hintPos = document.createElement("span");
      hintPos.className = "ssd-navhint-pos";
      hintPos.textContent = (nav.idx + 1) + " / " + nav.list.length;
      navHint.appendChild(hintKey);
      navHint.appendChild(hintSwipe);
      navHint.appendChild(hintPos);
      body.appendChild(navHint);
    }

    // Section 4: Search results
    var searchSection = document.createElement("div");
    searchSection.className = "ssd-modal-section";
    searchSection.setAttribute("data-ssd-search", "");
    body.appendChild(searchSection);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    _modalEl = overlay;
    // 返回键＝关闭（论坛 p0rnb0x 2026-10-29）：手机上没有 Esc，右上角 × 太小
    // 翻页时复用同一条垫层，只换 close 回调（否则每翻一条都 pushState + back 一次）
    if (_modalBackId) {
      if (!modalBack.rebind(_modalBackId, closeModal)) _modalBackId = modalBack.hold(closeModal);
    } else {
      _modalBackId = modalBack.hold(closeModal);
    }

    updateOpenButtonLabel(item);
    bindModalKeys();
    bindModalNavLayout();
    placeModalNav(overlay);
    guardScrollChain(overlay);
    if (whisperBtn) refreshWhisparrState(item.scene, whisperBtn, seq);
  }

  // ─── Whisparr ─────────────────────────────────────────────────────────────
  // 状态查询独立于渲染：查到就禁用按钮，查不到/失败就保持可点（真推的时候
  // 再报错），绝不因为一次查询把弹窗卡住。
  function isStashdbEndpoint(ep) {
    return String(ep || "").toLowerCase().indexOf("stashdb.org") >= 0;
  }

  function refreshWhisparrState(scene, btn, seq) {
    var sid = (scene || {}).id;
    function hide() {
      btn.style.display = "none";
      syncActCols(btn.parentNode);
    }
    if (!sid) { hide(); return; }
    runPluginOp({ mode: "whisparr_status", stash_id: sid }).then(function (r) {
      if (seq !== _modalSeq) return;       // 已经翻到别的场景了
      if (!r || r.configured === false) { hide(); return; }
      if (r.exists) markWhisparrDone(btn);
    }).catch(function () { /* 查询失败不影响手动推送 */ });
  }

  function markWhisparrDone(btn) {
    btn.disabled = true;
    btn.classList.add("ok");
    setActLabel(btn, tc("已发送", "Sent"));
  }

  // 推送要用的质量档案 = 发现页-设置里选的那个（值是档案 id）。读不到就留空，
  // 后端按「Any → id 最小」回退。演员详情「发现」tab 同源，读的是同一份 prefs。
  function whisparrProfilePref() {
    try {
      var p = JSON.parse(localStorage.getItem(DP_PREFS_KEY) || "null") || {};
      return p.whisparrProfile ? String(p.whisparrProfile) : "";
    } catch (_) { return ""; }
  }

  // 提示条宿主：结果盒渲染后用它，搜索还没跑过时就落到搜索区（建弹窗时就有）。
  function noticeHost() {
    return document.querySelector("[data-ssd-search-results]")
      || document.querySelector("[data-ssd-search]");
  }

  function handlePushWhisparr(item, btn) {
    var scene = (item && item.scene) || {};
    if (!scene.id || !btn || btn.disabled) return;
    btn.disabled = true;
    setActLabel(btn, tc("发送中…", "Sending…"));
    runPluginOp({
      mode: "whisparr_push",
      stash_id: scene.id,
      title: scene.title || "",
      year: (scene.date || "").slice(0, 4),
      profile: whisparrProfilePref(),
    }).then(function (r) {
      markWhisparrDone(btn);
      // 档案名放底部 toast，不进按钮：按钮上只留「已发送」，长档案名会顶出边框
      if (r && r.message) {
        dpToast(r.message, { duration: (r && r.fallback) ? 6000 : 4000, title: r.message });
      }
    }).catch(function (e) {
      btn.disabled = false;
      setActLabel(btn, tc("发送失败", "Failed"));
      btn.classList.add("err");
      // 推送结果一律走底部 toast：搜索区在弹窗最下方、多数时候还没展开，
      // 提示条插进去用户根本看不到（成功提示本来也是 toast，两边保持一致）
      dpToast((e && e.message) || tc("发送失败", "Send failed"),
        { duration: 6000, title: (e && e.message) || tc("发送失败", "Send failed") });
      setTimeout(function () {
        setActLabel(btn, tc("Whisparr", "Whisparr"));
        btn.classList.remove("err");
      }, 3000);
    });
  }

  // 翻条箭头停位（用户 2026-11-01）：封面里已经有一套圆形图集箭头，翻条再压在
  // 封面上两种箭头就分不清了。弹窗两侧有余量时把箭头放到弹窗外面 —— 既不压封面，
  // 也不会像"贴着封面下沿"那样压住「加入库」那一行按钮（手机上实测重叠 13×43px）。
  // 窄屏弹窗占满宽度、外侧没有位置，那里就不显示箭头：横滑和底部提示已经够用。
  function placeModalNav(overlay) {
    if (!overlay) return;
    var modal = overlay.querySelector(".ssd-modal");
    var navs = overlay.querySelectorAll(".ssd-modal-nav");
    if (!modal || navs.length < 2) return;
    var mr = modal.getBoundingClientRect();
    var navW = navs[0].offsetWidth || 34;
    var navH = navs[0].offsetHeight || 56;
    var gap = 10;
    if (mr.left < navW + gap * 2 || (window.innerWidth - mr.right) < navW + gap * 2) {
      navs[0].style.display = "none";
      navs[1].style.display = "none";
      return;
    }
    var hero = overlay.querySelector("[data-ssd-carousel-hero]");
    var top = mr.top + (hero ? hero.offsetHeight + 8 : 14);
    // 弹窗很矮（横屏）时别跑出视口
    top = Math.min(top, window.innerHeight - navH - 12);
    top = Math.max(top, mr.top + 8);
    navs[0].style.display = "";
    navs[1].style.display = "";
    navs[0].style.top = Math.round(top) + "px";
    navs[0].style.left = Math.round(mr.left - navW - gap) + "px";
    navs[1].style.top = Math.round(top) + "px";
    navs[1].style.left = Math.round(mr.right + gap) + "px";
  }

  // 滚轮透传（用户 2026-11-01）：滚动容器滚到头、或内容短到压根不是滚动容器时，
  // wheel 会继续冒泡给文档，把底下的发现页滚走 —— 关掉弹窗后位置已经变了；手机在
  // 顶部继续下拉还会触发 Chrome 的下拉刷新（整页重载）。
  // CSS 的 overscroll-behavior: contain 只挡"可滚容器到边界"这一种，内容短时
  // 容器不构成滚动容器，得在这里兜。注意不能无脑拦：详情长的时候弹窗自己的
  // 滚动必须保留，只在"这个方向已经滚不动"时才 preventDefault。
  // 滚动容器在事件时才查（场景弹窗 .ssd-modal-body / 演员弹层 .ssd-dp-modal-body）：
  // 有的弹层会整块重画内容，闭包里抓住旧节点就会拿 0 高度误判成"不能滚"。
  function guardScrollChain(overlay) {
    if (!overlay) return;
    overlay.addEventListener("wheel", function (e) {
      if (e.ctrlKey) return;              // 触控板捏合缩放，不归这里管
      var d = e.deltaY;
      if (!d) return;
      var body = overlay.querySelector(".ssd-modal-body, .ssd-dp-modal-body, .ssd-imp-body");
      var range = body ? body.scrollHeight - body.clientHeight : 0;
      if (range <= 1) { e.preventDefault(); return; }
      if (d < 0 ? body.scrollTop <= 0 : body.scrollTop >= range - 1) e.preventDefault();
    }, { passive: false });
  }

  // 点遮罩关闭的防误触（论坛建议③）：click 的 target 是 mousedown / mouseup 的
  // 最近公共祖先，从弹窗内按住拖到遮罩上松手，target 就是遮罩 —— 只判
  // e.target === overlay 会直接关掉（用户 2026-11-05 反馈的"误触"）。改成按下时
  // 记起点：起点必须在遮罩本身上、位移 < 8px、且不是长按（>700ms）才关。
  // 正常点空白完全不受影响；键盘触发（detail === 0）不关。
  function bindOverlayClose(overlay, close) {
    if (!overlay || typeof close !== "function") return;
    var downOn = false, sx = 0, sy = 0, t0 = 0;
    overlay.addEventListener("pointerdown", function (e) {
      downOn = e.target === overlay;
      sx = e.clientX; sy = e.clientY; t0 = Date.now();
    }, true);
    overlay.addEventListener("click", function (e) {
      if (e.detail === 0) return;                  // 键盘 / 脚本触发
      if (e.target !== overlay || !downOn) return;
      if (Math.abs(e.clientX - sx) > 8 || Math.abs(e.clientY - sy) > 8) return;
      if (Date.now() - t0 > 700) return;           // 长按选词后松手
      close();
    });
  }

  // 转屏 / 改窗口才需要重算（地址栏伸缩只改高度，封面靠 aspect-ratio，位置不变，
  // 重算也无害）。只绑一次，翻页重建弹窗不重复绑。
  var _navLayoutBound = false;
  function bindModalNavLayout() {
    if (_navLayoutBound) return;
    _navLayoutBound = true;
    window.addEventListener("resize", function () {
      if (_modalEl) placeModalNav(_modalEl);
    });
    // iOS 转屏不一定派发 resize
    window.addEventListener("orientationchange", function () {
      setTimeout(function () { if (_modalEl) placeModalNav(_modalEl); }, 250);
    });
  }

  // Esc 关闭 + ←/→ 翻场景。只绑一次：以前每次开弹窗都 add 一个监听，只在按 Esc
  // 时才移除，翻页一多就积一串（旧实现遗留的泄漏，顺手修掉）。
  var _modalKeysBound = false;
  function bindModalKeys() {
    if (_modalKeysBound) return;
    _modalKeysBound = true;
    document.addEventListener("keydown", function (e) {
      if (!_modalEl || !_state.modal) return;
      if (_impEl) return;                       // 入库字段弹窗在上层，方向键归它
      var t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "Escape") { closeModal(); return; }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      // 选中了文字多半是在复制番号，别抢方向键
      var sel = window.getSelection && window.getSelection();
      if (sel && String(sel).length) return;
      if (modalNavStep(e.key === "ArrowLeft" ? -1 : 1)) e.preventDefault();
    });
  }

  function updateOpenButtonLabel(item) {
    var btn = document.querySelector("[data-ssd-open-btn]");
    if (!btn) return;
    // 只换文案层：外链图标是单独一层 span，不会被 textContent 抹掉
    setActLabel(btn, brandNameForEndpoint(item.endpoint));
  }

  // ─── DMM gallery screenshot probing ──────────────────────────────────────
  // stash-box scenes only carry the cover in images[]; screenshots live on the
  // DMM CDN. contentId comes from the r18.dev URL in scene.urls (only reliable
  // source — some labels can't be derived from the code).
  var DMM_GALLERY_BASE = "https://awsimgsrc.dmm.com/dig/digital/video";
  var R18_JSON_BASE = "https://r18.dev/videos/vod/movies/detail/-/combined";
  var DMM_MAX_IMAGES = 30;
  var DMM_PROBE_BATCH = 6;
  var DMM_CONFIRM_BATCH = 3;
  // 枚举是「真的把每张图下下来看尺寸」，单张卡太久会把整轮拖成分钟级；DMM 的图
  // 正常 1 秒内出，5 秒已经是异常了（用户 2026-11-01）
  var DMM_IMG_TIMEOUT = 5000;
  // 自动路径只给 json 3 秒：再久用户就盯着只有封面的弹窗干等了
  var DMM_JSON_TIMEOUT = 3000;
  // contentId -> { json: Promise<string[]|null>, enum: Promise<string[]>, enumDone, enumUrls }
  // json 与 enum 必须分开缓存：自动路径可能已经把 json 记成"空"，若共用一格，
  // 用户点「查找剧照」时就会直接拿到那个空结果，枚举永远跑不起来
  var _dmmGalleryCache = {};

  function contentIdFromR18Url(url) {
    var m = String(url || "").match(
      /r18\.dev\/videos\/vod\/movies\/detail\/-\/id=([A-Za-z0-9]+)/
    );
    return m ? m[1] : null;
  }

  function deriveContentId(code) {
    if (!code) return null;
    var m = String(code).trim().match(/^([A-Za-z]{2,10})-(\d{2,6})$/);
    if (!m) return null;
    return padDmmContentId(m[1] + m[2]);
  }

  // DMM content ids zero-pad the numeric part to 5 digits ("OFJE-614" →
  // "ofje00614"). r18.dev ids drop that padding, and an unpadded id makes every
  // CDN shot number resolve to DMM's 90px "no image" placeholder.
  function padDmmContentId(id) {
    var m = String(id || "").match(/^([A-Za-z]+)(\d+)$/);
    return m ? m[1].toLowerCase() + m[2].padStart(5, "0") : String(id || "");
  }

  function dmmGalleryUrl(contentId, n) {
    return DMM_GALLERY_BASE + "/" + contentId + "/" + contentId + "jp-" + n + ".jpg";
  }

  // r18's gallery entries point at "<host>/<dir>/<cid>(jp)?-<n>.jpg" — the real
  // full-size shots are always "<host>/<dir>/<cid>jp-<n>.jpg" beside them, while
  // the id r18 was queried with is not reliable (r18 drops the CDN's zero
  // padding: "ofje614" resolves every shot to DMM's 90px placeholder). So rebuild
  // each shot from the entry's own directory + content id + number, which keeps
  // the host/path right for every service and always carries the padding.
  // Returns "" when the entry carries no shot name to work from.
  function dmmShotUrl(entry) {
    var u = String((entry && (entry.image_full || entry.image_thumb)) || "");
    var m = u.match(/^(.*\/)(.+?)(?:jp)?-(\d+)\.jpg(\?.*)?$/i);
    if (!m) return "";
    return m[1] + m[2] + "jp-" + m[3] + ".jpg" + (m[4] || "");
  }

  // Primary: r18.dev JSON returns gallery[] in one request (CORS *).
  function fetchDmmGalleryJson(contentId) {
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, DMM_JSON_TIMEOUT) : null;
    return fetch(R18_JSON_BASE + "=" + contentId + "/json",
      ctrl ? { signal: ctrl.signal } : {})
      .then(function (res) { if (!res.ok) return null; return res.json(); })
      .then(function (data) {
        if (timer) clearTimeout(timer);
        var gallery = data && data.gallery;
        if (!Array.isArray(gallery) || gallery.length === 0) return null;
        var urls = [];
        for (var i = 0; i < gallery.length; i++) {
          var shot = dmmShotUrl(gallery[i]);
          if (shot) urls.push(shot);
        }
        // Nothing derivable → let the enumeration fallback probe the CDN instead
        return urls.length ? urls : null;
      })
      .catch(function () { if (timer) clearTimeout(timer); return null; });
  }

  // Single-image probe via Image(); DMM returns a 90px placeholder with HTTP 200
  // for missing numbers, so filter by natural dimensions (real shots ≥300px).
  function probeDmmImage(url) {
    return new Promise(function (resolve) {
      var img = new Image();
      var done = false;
      var timer = setTimeout(function () {
        if (done) return; done = true;
        img.src = ""; resolve(false);
      }, DMM_IMG_TIMEOUT);
      img.onload = function () {
        if (done) return; done = true;
        clearTimeout(timer);
        resolve(img.naturalWidth >= 300 && img.naturalHeight >= 200);
      };
      img.onerror = function () {
        if (done) return; done = true;
        clearTimeout(timer); resolve(false);
      };
      img.src = url;
    });
  }

  // Fallback: enumerate {id}jp-N.jpg in adaptive batches.
  function probeDmmByEnumeration(contentId, onImage) {
    var found = [];
    var n = 1;
    var batch = DMM_PROBE_BATCH;
    function step() {
      if (n > DMM_MAX_IMAGES) return Promise.resolve(found);
      var nums = [];
      for (var k = 0; k < batch && n + k <= DMM_MAX_IMAGES; k++) nums.push(n + k);
      return Promise.all(nums.map(function (num) {
        return probeDmmImage(dmmGalleryUrl(contentId, num)).then(function (ok) {
          return { num: num, ok: ok };
        });
      })).then(function (results) {
        var anyOk = false, anyMiss = false;
        results.forEach(function (r) {
          if (r.ok) {
            anyOk = true;
            var u = dmmGalleryUrl(contentId, r.num);
            found.push(u);
            if (onImage) onImage(u);
          } else {
            anyMiss = true;
          }
        });
        if (!anyOk) return found;
        batch = anyMiss ? DMM_CONFIRM_BATCH : DMM_PROBE_BATCH;
        n += nums.length;
        return step();
      });
    }
    return step();
  }

  // 两条通道分开走（用户 2026-11-01）。json 一次请求就拿到全部 URL、图片本身
  // 仍按需加载；逐张枚举则真的把图下下来量尺寸，翻条时每条都自动跑一遍太贵
  // （r18 打不通的网络上一条片就是十几个图片请求）。所以自动路径只走 json，
  // 枚举交给用户点「查找剧照」。
  function dmmCacheEntry(contentId) {
    var c = _dmmGalleryCache[contentId];
    if (!c) c = _dmmGalleryCache[contentId] = { json: null, enum: null, enumDone: false, enumUrls: null };
    return c;
  }

  function dmmJsonUrls(contentId) {
    var c = dmmCacheEntry(contentId);
    if (!c.json) c.json = fetchDmmGalleryJson(contentId);
    return c.json;
  }

  function dmmEnumerated(contentId, onImage) {
    var c = dmmCacheEntry(contentId);
    if (!c.enum) {
      // The enumeration fallback hits the CDN path directly, which keeps the zero
      // padding r18 dropped. It size-filters every candidate, so a wrong padding
      // guess can only lose shots — it can never add placeholder slides.
      var dmmId = padDmmContentId(contentId);
      c.enum = probeDmmByEnumeration(dmmId, function (url) {
        if (onImage) onImage(url);
      }).then(function (found) {
        c.enumDone = true;
        c.enumUrls = found || [];
        return c.enumUrls;
      });
    }
    return c.enum;
  }

  // images: array of URL strings (lazy-loaded, only the current one is fetched)
  function buildCarousel(images, sc) {
    var carousel = document.createElement("div");
    carousel.className = "ssd-carousel";
    carousel.setAttribute("data-ssd-carousel", "");

    if (images.length > 0) {
      if (_carouselIdx >= images.length) _carouselIdx = 0;
      var startIdx = _carouselIdx;
      var hero = document.createElement("div");
      hero.className = "ssd-carousel-hero";
      hero.setAttribute("data-ssd-carousel-hero", "");
      // Lazy: only load current image; honor current index so
      // progressive gallery remounts don't snap the viewer back to the cover.
      hero.style.backgroundImage = "url('" + images[startIdx] + "')";

      // Always show nav buttons (disabled when only 1 image); gallery probe may add more
      var prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "ssd-carousel-nav ssd-carousel-prev";
      prevBtn.innerHTML = "&#10094;";
      prevBtn.disabled = images.length <= 1;
      prevBtn.onclick = function (e) {
        e.stopPropagation();
        if (images.length <= 1) return;
        _carouselIdx = (_carouselIdx - 1 + images.length) % images.length;
        updateCarouselImage(images);
      };
      hero.appendChild(prevBtn);

      var nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "ssd-carousel-nav ssd-carousel-next";
      nextBtn.innerHTML = "&#10095;";
      nextBtn.disabled = images.length <= 1;
      nextBtn.onclick = function (e) {
        e.stopPropagation();
        if (images.length <= 1) return;
        _carouselIdx = (_carouselIdx + 1) % images.length;
        updateCarouselImage(images);
      };
      hero.appendChild(nextBtn);

      // 右下角一块：平时是页码；能解析出版号、但 r18 没给出剧照时，变成一枚
      // 「查找剧照」按钮（用户 2026-11-01）—— 逐张枚举很贵，得让用户自己决定
      hero.appendChild(buildGalleryBadge(startIdx, images.length));

      // 移动端左右滑动手势（用户 2026-11-01）：手机上 44px 的箭头不好点准，
      // 手势与箭头共用同一套索引。阈值 40px，且横向位移要明显大于纵向，否则
      // 纵向翻页会误伤页面滚动（touch-action: pan-y 已把横向留给这里）。
      if (images.length > 1) {
        var tsx = 0, tsy = 0, tracking = false;
        hero.addEventListener("touchstart", function (e) {
          if (e.touches.length !== 1) { tracking = false; return; }
          tsx = e.touches[0].clientX;
          tsy = e.touches[0].clientY;
          tracking = true;
        }, { passive: true });
        hero.addEventListener("touchcancel", function () { tracking = false; });
        hero.addEventListener("touchend", function (e) {
          if (!tracking) return;
          tracking = false;
          var t = e.changedTouches && e.changedTouches[0];
          if (!t) return;
          var dx = t.clientX - tsx, dy = t.clientY - tsy;
          if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
          _carouselIdx = (_carouselIdx + (dx < 0 ? 1 : -1) + images.length) % images.length;
          updateCarouselImage(images);
        }, { passive: true });
      }

      carousel.appendChild(hero);
    } else {
      var noImg = document.createElement("div");
      noImg.className = "ssd-carousel-hero-empty";
      noImg.textContent = tc("无封面图片", "No cover image");
      carousel.appendChild(noImg);
    }
    return carousel;
  }

  function updateCarouselImage(images) {
    var hero = document.querySelector("[data-ssd-carousel-hero]");
    if (hero && images[_carouselIdx]) {
      // Load image on demand — browser fetches only when backgroundImage is set
      hero.style.backgroundImage = "url('" + images[_carouselIdx] + "')";
    }
    var counter = document.querySelector("[data-ssd-counter]");
    if (counter) counter.textContent = (_carouselIdx + 1) + " / " + images.length;
  }

  // ─── 剧照角标：页码 ⇄「查找剧照」按钮 ──────────────────────────────────────
  // 位置就是原来的页码（封面右下角），用户已经习惯那儿有东西。图标用 discover.js
  // 同款线条风格（24×24 / stroke 2 / currentColor），两处观感才一致。
  var SHOT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="3" y="3" width="18" height="18" rx="2"/>'
    + '<circle cx="8.5" cy="8.5" r="1.5"/>'
    + '<path d="M21 15l-5-5L5 21"/></svg>';

  function buildGalleryBadge(startIdx, total) {
    var box = document.createElement("div");
    box.className = "ssd-carousel-badge";
    box.setAttribute("data-ssd-badge", "");
    box.appendChild(makeGalleryBadgeContent(startIdx, total));
    return box;
  }

  function makeGalleryBadgeContent(startIdx, total) {
    // 顺序要紧：empty 期间 tried 已经是 true，所以 empty 必须单独判一次
    var withBtn = (!!_gallery.cid && !_gallery.tried) || _gallery.empty;
    if (withBtn) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ssd-carousel-shots";
      var label = _gallery.empty
        ? tc("暂无剧照", "No screenshots")
        : _gallery.loading
          ? tc("查找中 " + _gallery.found + "/" + DMM_MAX_IMAGES,
               "Finding " + _gallery.found + "/" + DMM_MAX_IMAGES)
          : tc("查找剧照", "Find screenshots");
      btn.innerHTML = SHOT_ICON + "<span>" + label + "</span>";
      btn.disabled = _gallery.empty || _gallery.loading;
      btn.setAttribute("aria-label", label);
      if (_gallery.empty) {
        btn.title = tc("这部片在 DMM 上没有剧照", "No screenshots for this title on DMM");
      } else {
        btn.title = tc("向 DMM 逐张查找这部片的剧照", "Probe DMM for this title's screenshots");
        btn.onclick = function (e) { e.stopPropagation(); startGalleryProbe(); };
      }
      return btn;
    }
    var counter = document.createElement("span");
    counter.className = "ssd-carousel-counter";
    counter.setAttribute("data-ssd-counter", "");
    counter.textContent = (startIdx + 1) + " / " + total;
    return counter;
  }

  // 只换角标内容、不重建轮播：进度更新每来一张图就调一次，重建整块会闪
  function paintGalleryBadge() {
    var box = document.querySelector("[data-ssd-badge]");
    if (!box) return;
    var total = _modalImages.length || 1;
    if (_carouselIdx >= total) _carouselIdx = total - 1;   // 防御：状态不同步时别印出 2 / 1
    box.innerHTML = "";
    // 传 0 基索引：makeGalleryBadgeContent 内部才做 +1
    box.appendChild(makeGalleryBadgeContent(_carouselIdx, total));
  }

  function firstShotIndex() {
    for (var i = 0; i < _modalImages.length; i++) {
      if (String(_modalImages[i]).indexOf("awsimgsrc.dmm.com") >= 0) return i;
    }
    return -1;
  }

  function startGalleryProbe() {
    var g = _gallery;
    if (!g.cid || g.loading || g.tried) return;
    g.loading = true;
    g.found = 0;
    paintGalleryBadge();
    // 用户点完立刻翻下一条的情况：这条链上的回调一律凭 seq 作废，否则旧场景的
    // "暂无剧照 / 页码" 会写到新场景的角标上（上次 DMM 截图串台的老毛病）
    var mySeq = _gallerySeq;

    var onImage = function (url) {
      if (mySeq !== _gallerySeq) return;
      g.found++;
      _modalExtra = dedupeUrls(_modalExtra.concat([url]));
      if (!g.jumpTo) g.jumpTo = url;
      paintGalleryBadge();
      (_modalListProbed || Promise.resolve()).then(function () {
        if (mySeq !== _gallerySeq) return;
        recomputeModalImages();
        // 第一张一到就先跳过去，不必等 30 张全部试完
        if (g.jumpTo && !g.jumped) {
          var i = _modalImages.indexOf(g.jumpTo);
          if (i >= 0) { g.jumped = true; _carouselIdx = i; remountCarousel(); }
        }
      });
    };

    dmmEnumerated(g.cid, onImage).then(function (all) {
      if (mySeq !== _gallerySeq) return;
      g.loading = false;
      g.tried = true;
      g.found = (all || []).length;
      if (!g.found) {
        g.empty = true;
        paintGalleryBadge();
        // 2.5 秒后归位成页码（归位取当前真实页码，不硬编码 1/1）
        setTimeout(function () {
          if (mySeq !== _gallerySeq || _gallery !== g) return;
          g.empty = false;
          paintGalleryBadge();
        }, 2500);
        return;
      }
      _modalExtra = dedupeUrls(_modalExtra.concat(all || []));
      (_modalListProbed || Promise.resolve()).then(function () {
        if (mySeq !== _gallerySeq) return;
        recomputeModalImages();
        // 缓存命中时没走 onImage，所以这里补一次跳转
        if (!g.jumped) {
          var i = firstShotIndex();
          if (i >= 0) { g.jumped = true; _carouselIdx = i; remountCarousel(); }
        }
        paintGalleryBadge();
      });
    }).catch(function (e) {
      console.warn("[SSD] gallery enumeration failed:", e);
      if (mySeq !== _gallerySeq) return;
      g.loading = false;
      g.tried = true;
      g.empty = true;
      paintGalleryBadge();
      setTimeout(function () {
        if (mySeq !== _gallerySeq || _gallery !== g) return;
        g.empty = false;
        paintGalleryBadge();
      }, 2500);
    });
  }

  // Replace the mounted carousel with one built from _modalImages, preserving
  // the viewed index (clamped). Used after detail load and gallery probing.
  function remountCarousel() {
    var oldCarousel = document.querySelector("[data-ssd-carousel]");
    if (!oldCarousel) return;
    if (_carouselIdx >= _modalImages.length) _carouselIdx = 0;
    var fresh = buildCarousel(_modalImages, _state.modal && _state.modal.scene);
    oldCarousel.parentNode.replaceChild(fresh, oldCarousel);
    // 封面从「无图」变「有图」时高度会变，翻条箭头得跟着挪
    if (_modalEl) placeModalNav(_modalEl);
  }

  // 探测图片可加载性：resolve "ok" | "error" | "timeout"。
  // 超时不等于失败——外站动图/大图可能只是慢（用户 2026-10-26）；
  // 只有 onerror 才是真失败，才写入负缓存。
  function probeUrl(url, timeoutMs) {
    return new Promise(function (resolve) {
      if (!url) return resolve("error");
      var im = new Image();
      var done = false;
      var t = setTimeout(function () {
        if (done) return;
        done = true;
        im.onload = im.onerror = null;
        resolve("timeout");
      }, timeoutMs || 15000);
      im.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve("ok");
      };
      im.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve("error");
      };
      im.src = url;
    });
  }

  // 列表图（动图优先）+ 详情图 + DMM 截图，统一去重排序后重挂轮播
  function recomputeModalImages() {
    if (!_state.modal) return;
    var merged = dedupeUrls(_modalKeep.concat(_modalExtra));
    if (!merged.length) return;
    if (merged.join("|") === _modalImages.join("|")) return;
    _modalImages = merged;
    remountCarousel();
  }

  function probeModalGallery(item) {
    if (_modalGalleryDone) return;
    _modalGalleryDone = true;
    // DMM 探测是异步的，翻到别的场景后它的回调还会回来（往 _modalExtra 里塞
    // 上一条的截图 → 新轮播里混进别的片）。用打开序号把它拦在门外。
    var mySeq = _gallerySeq;

    // 已确认加载失败的外站图不进轮播，避免左右切换时出现空白（用户 2026-10-26）
    var boxUrls = (item.images || []).map(function (i) { return i.url; })
      .filter(function (u) { return u && !imgFailed(u); });
    _modalExtra = dedupeUrls(_modalExtra.concat(boxUrls));

    var sc = item.scene || {};
    var contentId = null;
    (sc.urls || []).forEach(function (u) {
      if (!contentId && u.url) contentId = contentIdFromR18Url(u.url);
    });
    // 没有 R18 链接也照样能挖：番号 ABC-123 能推成 abc00123。所以「能不能挖」
    // 的判据是能否解析出 contentId，不是这条有没有挂 R18 链接（用户 2026-11-01）
    if (!contentId) contentId = deriveContentId(sc.code);

    var flush = function () {
      if (mySeq !== _gallerySeq) return;
      (_modalListProbed || Promise.resolve()).then(function () {
        if (mySeq !== _gallerySeq) return;
        recomputeModalImages();
      });
    };

    if (!contentId) { flush(); return; } // non-DMM scene: covers are all we have

    // 之前点过按钮（枚举跑完了，哪怕是 0 张）→ 直接回放，一个请求都不发
    var c = dmmCacheEntry(contentId);
    if (c.enumDone) {
      _gallery.cid = contentId;
      _gallery.tried = true;
      _gallery.found = (c.enumUrls || []).length;
      _modalExtra = dedupeUrls(_modalExtra.concat(c.enumUrls || []));
      flush();
      return;
    }

    _gallery.cid = contentId;
    // 自动路径只走 json（一次请求拿全部 URL，图片仍按需加载）。拿不到就把决定权
    // 交给用户 —— 逐张枚举会真的把图下下来，翻条时不该默认跑
    dmmJsonUrls(contentId).then(function (galleryUrls) {
      if (mySeq !== _gallerySeq) return;
      if (galleryUrls && galleryUrls.length) {
        _gallery.tried = true;
        _modalExtra = dedupeUrls(_modalExtra.concat(galleryUrls));
        flush();
      } else {
        // 角标换成「查找剧照」；轮播本身不动，所以单独刷一次角标
        paintGalleryBadge();
      }
    }).catch(function (e) {
      if (mySeq !== _gallerySeq) return;
      console.warn("[SSD] DMM gallery probe failed:", e);
      paintGalleryBadge();
    });
  }

  function dedupeUrls(urls) {
    var seen = {};
    var out = [];
    urls.forEach(function (u) {
      if (u && !seen[u]) { seen[u] = 1; out.push(u); }
    });
    return out;
  }

  // 演员名 pill 的性别底色（论坛建议②，用户 2026-11-05 采纳）。
  // 2026-11-28：没拿到 gender 从「落回 --ssd-info 蓝」改成灰（pf-u）—— 蓝和「男」
  // 撞色，用户分不清是男性还是未知；灰色一眼看出「这个源没给性别」。
  function perfGenderClass(g) {
    var v = String(g || "").toUpperCase();
    if (v === "FEMALE") return "pf-f";
    if (v === "MALE") return "pf-m";
    if (v === "TRANSGENDER_FEMALE") return "pf-tf";
    if (v === "TRANSGENDER_MALE") return "pf-tm";
    if (v === "NON_BINARY") return "pf-nb";
    return "pf-u";
  }

  function renderDetailsInto(container, sc, item) {
    container.innerHTML = "";

    // 一组一个描边框（用户 2026-11-30）：组标题单起一行，组内不再画分隔线。
    // 标题留在框外 —— 它不属于任何一组。
    function group(label) {
      var g = document.createElement("div");
      g.className = "ssd-dg";
      if (label) {
        var h = document.createElement("div");
        h.className = "ssd-dg-label";
        h.textContent = label;
        g.appendChild(h);
      }
      return g;
    }

    // Title
    if (sc.title || sc.code) {
      var dTitle = document.createElement("h3");
      dTitle.className = "ssd-modal-title";
      dTitle.textContent = sc.title || sc.code;
      container.appendChild(dTitle);
    }

    // Meta grid
    var metaGrid = document.createElement("div");
    metaGrid.className = "ssd-meta-grid";    if (sc.code) {
      var codeItem = buildMetaItem(tc("番号", "Code"), sc.code);
      codeItem.className += " ssd-code-copyable";
      // Click the whole item to copy; a brief text color change is the only
      // feedback — no toast text, no animation
      codeItem.addEventListener("click", function () {
        var flashCopied = function () {
          codeItem.classList.add("ssd-copied");
          clearTimeout(codeItem._copyT);
          codeItem._copyT = setTimeout(function () {
            codeItem.classList.remove("ssd-copied");
          }, 800);
        };
        copyText(sc.code).then(flashCopied, function () {
          dpToast(tc("复制失败：请手动选中番号复制", "Copy failed — select the code and copy it manually"));
        });
      });
      metaGrid.appendChild(codeItem);
    }
    if (sc.release_date) metaGrid.appendChild(buildMetaItem(tc("发行日期", "Release Date"), sc.release_date));
    if (sc.production_date) metaGrid.appendChild(buildMetaItem(tc("制作日期", "Production Date"), sc.production_date));
    if (sc.duration) metaGrid.appendChild(buildMetaItem(tc("时长", "Duration"), formatDuration(sc.duration)));
    if (sc.director) metaGrid.appendChild(buildMetaItem(tc("导演", "Director"), sc.director));
    if (sc.studio && sc.studio.name) metaGrid.appendChild(buildMetaItem(tc("工作室", "Studio"), sc.studio.name));
    metaGrid.appendChild(buildMetaItem(tc("来源", "Source"), item.boxName));
    // 字段格自己就是一个个小框（用户 2026-11-30）：不再套「信息」大包围，
    // 也就省掉了那一行组标题
    container.appendChild(metaGrid);

    // 主字段行保持一格一框；下面的演员/标签/简介/链接合并进同一块反色面板
    // （用户 2026-12-04：框太多，参考入库默认字段弹窗的分组卡）
    var infoPanel = document.createElement("div");
    infoPanel.className = "ssd-dg-panel";

    // Performers as pills (click → floating avatar card → stash-box page)
    if (sc.performers && sc.performers.length > 0) {
      var perfGroup = group(tc("演员", "Performers"));
      var perfPills = document.createElement("div");
      perfPills.className = "ssd-pill-row";
      sc.performers.forEach(function (p) {
        var pf = p.performer;
        if (!pf || !pf.name) return;
        // Clickable → solid button (interactive = solid; transparent is
        // reserved for non-clickable badges like the tags below)
        var gcls = perfGenderClass(pf.gender);
        var pill = document.createElement("button");
        pill.type = "button";
        pill.className = "ssd-btn ssd-btn-sm ssd-btn-info ssd-pill-performer" + (gcls ? " " + gcls : "");
        pill.title = pf.name;
        var pillText = document.createElement("span");
        pillText.className = "ssd-pill-text";
        pillText.textContent = pf.name;
        pill.appendChild(pillText);
        pill.addEventListener("click", function (e) {
          e.stopPropagation();
          showPerformerCard(pill, item, pf);
        });
        perfPills.appendChild(pill);
      });
      perfGroup.appendChild(perfPills);
      infoPanel.appendChild(perfGroup);
    }

    // Tags as pills
    if (sc.tags && sc.tags.length > 0) {
      var tagGroup = group(tc("标签", "Tags"));
      var tagPills = document.createElement("div");
      tagPills.className = "ssd-pill-row";
      sc.tags.forEach(function (t) {
        if (!t.name) return;
        var pill = document.createElement("span");
        pill.className = "ssd-pill";
        pill.textContent = t.name;
        tagPills.appendChild(pill);
      });
      tagGroup.appendChild(tagPills);
      infoPanel.appendChild(tagGroup);
    }

    // Synopsis — 默认折到 5 行，超出才给「展开」（用户 2026-11-30）
    if (sc.details) {
      var synGroup = group(tc("简介", "Synopsis"));
      var synClip = document.createElement("div");
      synClip.className = "ssd-syn-clip";
      var synText = document.createElement("div");
      synText.className = "ssd-synopsis-text";
      synText.textContent = sc.details;
      synClip.appendChild(synText);
      synGroup.appendChild(synClip);
      var synToggle = document.createElement("button");
      synToggle.type = "button";
      synToggle.className = "ssd-syn-toggle";
      synToggle.innerHTML = '<span class="ssd-syn-toggle-txt"></span>' + PANEL_CHEV_SVG;
      var synLabel = function (open) {
        synToggle.querySelector(".ssd-syn-toggle-txt").textContent =
          open ? tc("收起简介", "Show less") : tc("展开简介", "Show more");
      };
      synLabel(false);
      synToggle.onclick = function () {
        var open = !synClip.classList.contains("is-open");
        synClip.classList.toggle("is-open", open);
        synToggle.classList.toggle("is-open", open);
        synLabel(open);
      };
      synGroup.appendChild(synToggle);
      infoPanel.appendChild(synGroup);
      // 简介本来就不满 5 行：按钮点了也没反应，量完直接摘掉，同时撤掉底部渐变
      requestAnimationFrame(function () {
        if (!synToggle.isConnected) return;
        if (synClip.scrollHeight <= synClip.clientHeight + 2) {
          synClip.classList.add("is-fit");
          synToggle.remove();
        }
      });
    }

    // 信息面板先落位，链接组再单独挂在面板外（直接铺弹窗底色）
    if (infoPanel.children.length) container.appendChild(infoPanel);

    // URLs：全部列出（入库时也是一条不落全写）。只合并「完全相同的地址」——
    // 以前按标签去重，同站不同详情页（DMM 的 mono/dvd 与 digital/video）被并成一个，
    // 等于给用户少一个入口（用户 2026-12-10）。
    if (sc.urls && sc.urls.length > 0) {
      var urlGroup = group(tc("链接", "URLs"));
      var urlWrap = document.createElement("div");
      var seenUrl = {};
      var rows = [];
      sc.urls.forEach(function (u) {
        if (!u || !u.url) return;
        var key = String(u.url).trim().replace(/\/+$/, "").toLowerCase();
        if (!key || seenUrl[key]) return;
        seenUrl[key] = 1;
        // 源站的 site.name 最准确；老缓存没存 site，退回域名缩写
        var label = (u.site && u.site.name) ? String(u.site.name) : urlHost(u.url);
        if (!label) return;
        rows.push({ url: u.url, label: label });
      });
      // 标签撞车才补区分段：参照取组内另一条（自己和自己比没有差异）
      var byLabel = {};
      rows.forEach(function (r) { (byLabel[r.label] = byLabel[r.label] || []).push(r.url); });
      var used = {};
      rows.forEach(function (r) {
        var label = r.label;
        var grp = byLabel[r.label];
        // 同站多条：补差异段，否则铺出来是「DMM DMM」，读着像坏了；
        // 差异段也取不到（同路径同参数）就补序号，绝不吞入口
        if (grp && grp.length > 1) {
          var ref = grp[0] === r.url ? grp[1] : grp[0];
          var tail = urlDiffTail(r.url, ref);
          if (tail) label = label + " · " + tail;
        }
        var n = used[label] = (used[label] || 0) + 1;
        if (n > 1) label = label + " (" + n + ")";
        var a = document.createElement("a");
        a.href = r.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.className = "ssd-detail-link";
        a.textContent = label;
        a.title = r.url;
        urlWrap.appendChild(a);
      });
      if (urlWrap.children.length) {
        urlGroup.appendChild(urlWrap);
        container.appendChild(urlGroup);
      }
    }
  }

  function buildMetaItem(label, value) {
    var item = document.createElement("div");
    item.className = "ssd-meta-item";
    var l = document.createElement("div");
    l.className = "ssd-meta-label";
    l.textContent = label;
    var v = document.createElement("div");
    v.className = "ssd-meta-value";
    v.textContent = value;
    item.appendChild(l);
    item.appendChild(v);
    return item;
  }

  // ─── Floating performer avatar card ──────────────────────────────────────
  // Click a performer pill → avatar card pops above it. Click the card → open
  // the stash-box performer page; click anywhere else (or scroll) → dismiss.

  var _performerCardEl = null;
  var _performerCardHost = null;   // 挂 scroll 监听的滚动容器，hide 时按原样摘掉

  function hidePerformerCard() {
    if (_performerCardEl) { _performerCardEl.remove(); _performerCardEl = null; }
    document.removeEventListener("click", hidePerformerCard);
    if (_performerCardHost) {
      _performerCardHost.removeEventListener("scroll", hidePerformerCard);
      _performerCardHost = null;
    }
  }

  function showPerformerCard(pill, item, performer) {
    if (!pill.isConnected) return;
    // Toggle: clicking the pill of a mounted card closes it
    if (_performerCardEl && _performerCardEl._ssdPill === pill) { hidePerformerCard(); return; }
    hidePerformerCard();

    // Local performer avatar when mapped (fast, internal); box image otherwise
    var localMap = (_state.localPerformerMaps || {})[(item.endpoint || "").toLowerCase()] || {};
    var lp = localMap[String(performer.id).toLowerCase()];
    var imgSrc = lp ? appUrl("/performer/" + lp.id + "/image")
      : (((performer.images || [])[0] || {}).url || "");

    // Mount immediately with a fixed-size portrait skeleton (instant feedback);
    // the avatar loads inside the fixed 80x120 frame, so the card size never
    // changes and the mount position is always correct.
    mountPerformerCard(pill, item, performer, lp, imgSrc);
  }

  function mountPerformerCard(pill, item, performer, lp, imgSrc) {
    var boxPerformerUrl = boxWebBase(item.endpoint) + "/performers/" + performer.id;

    var card = document.createElement("div");
    card.className = "ssd-performer-card";
    card.title = tc("在新标签页打开演员页", "Open performer page in a new tab");
    card._ssdPill = pill;
    card.addEventListener("click", function (e) {
      e.stopPropagation();
      window.open(boxPerformerUrl, "_blank", "noopener,noreferrer");
      hidePerformerCard();
    });

    // Avatar with corner overlays: age bottom-left, country flag bottom-right
    var wrap = document.createElement("div");
    wrap.className = "ssd-perf-avatar-wrap";
    var avatarImg = null;
    function mountAvatar(src) {
      if (!src || avatarImg) return;
      var img = document.createElement("img");
      img.className = "ssd-perf-avatar";
      img.alt = "";
      wrap.classList.add("is-loading");
      img.onload = img.onerror = function () { wrap.classList.remove("is-loading"); };
      img.src = src;
      // 头像框始终在最前面（年龄/国籍角标压在它上面）
      wrap.insertBefore(img, wrap.firstChild);
      avatarImg = img;
    }
    // 库内演员有本地头像；源演员的批量数据自 2026-12-02 起不带头像 —— 空框先转圈，
    // 随下面那次「年龄/国籍」查询一起把首图取回来填进同一个框
    if (imgSrc) mountAvatar(imgSrc);
    else wrap.classList.add("is-loading");
    var ageEl = document.createElement("span");
    ageEl.className = "ssd-perf-badge ssd-perf-age";
    ageEl.style.display = "none";
    wrap.appendChild(ageEl);
    var flagEl = document.createElement("span");
    flagEl.className = "ssd-perf-badge ssd-perf-flag";
    flagEl.style.display = "none";
    wrap.appendChild(flagEl);
    card.appendChild(wrap);

    document.body.appendChild(card);
    // Position above the pill, centered; flip below when there is no room
    var r = pill.getBoundingClientRect();
    var cw = card.offsetWidth, ch = card.offsetHeight;
    var left = Math.max(8, Math.min(r.left + r.width / 2 - cw / 2, window.innerWidth - cw - 8));
    var top = r.top - ch - 8;
    if (top < 8) top = r.bottom + 8;
    // Keep the card inside the viewport even when the pill sits near the
    // bottom edge (flipped-below placement would overflow)
    if (top + ch > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ch - 8);
    card.style.left = left + "px";
    card.style.top = top + "px";

    _performerCardEl = card;
    // 卡片 fixed 定位，名字所在的内容一滚它就留在原地、和名字脱开，所以滚动
    // 即关。监听要挂在真正滚动的容器上：场景弹窗里是 .ssd-modal-body，
    // .ssd-modal 自己 overflow:hidden，永远不会派发 scroll（用户 2026-11-11
    // 反馈「翻页不关闭、头像框定在原地」就是这个）。
    document.addEventListener("click", hidePerformerCard);
    // 滚动容器就是 .ssd-modal-body（.ssd-modal 自己 overflow:hidden，不派发
    // scroll）。取不到只可能是 DOM 结构变了 —— 留日志，别换别的元素顶上：
    // 挂上去一样不滚，还会让"已挂监听"看起来成立。
    _performerCardHost = document.querySelector(".ssd-modal .ssd-modal-body");
    if (_performerCardHost) _performerCardHost.addEventListener("scroll", hidePerformerCard);
    else console.warn("[SSD] performer card: .ssd-modal-body missing, scroll will not dismiss");

    // Age + country are fetched on demand (async, backfilled when ready)
    fetchPerformerAgeCountry(item, performer, lp).then(function (info) {
      if (_performerCardEl !== card || !info) return; // card closed/replaced meanwhile
      // 源演员的头像跟年龄/国籍是同一次查询回来的，顺手填进已经占好的框
      if (!avatarImg && info.image) mountAvatar(info.image);
      else if (!avatarImg) wrap.classList.remove("is-loading"); // 源上没有头像：别一直转
      if (info.age) {
        ageEl.textContent = tc(info.age + " 岁", info.age + "yo");
        ageEl.style.display = "";
      }
      var cc = String(info.country || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);
      if (cc) {
        flagEl.style.display = "";
        var flagImg = document.createElement("img");
        flagImg.src = "https://flagcdn.com/w40/" + cc.toLowerCase() + ".png";
        flagImg.alt = cc;
        flagImg.onerror = function () {
          // Network/CSP fallback: show the country code text instead
          flagEl.textContent = cc;
          flagImg.remove();
        };
        flagEl.appendChild(flagImg);
      }
    });
  }

  function fetchPerformerAgeCountry(item, performer, lp) {
    var fallback = { age: "", country: "", image: "" };
    if (lp) {
      // Local performer stores birthdate/country (no direct age field)
      return callGQL(
        "query($id:ID!){findPerformer(id:$id){id birthdate country}}",
        { id: lp.id }
      ).then(function (d) {
        var p = (d && d.findPerformer) || {};
        return { age: birthDateToAge(p.birthdate), country: p.country || "", image: "" };
      }).catch(function () { return fallback; });
    }
    // 源演员：弹层本来就要年龄/国籍，顺手把全字段（含头像）一次取回 ——
    // 复用 boxPerfDetail 的 10 分钟缓存（与入库预览共用一份），不再单发一条子集查询。
    return _boxRateLimiter.submit(function () {
      return boxPerfDetail(item.endpoint, boxKey(item.box), performer.id);
    }).then(function (pf) {
      if (!pf) return fallback;
      return {
        age: birthDateToAge(pf.birth_date),
        country: pf.country || "",
        image: (pf.images && pf.images[0] && pf.images[0].url) || "",
      };
    }).catch(function () { return fallback; });
  }

  function birthDateToAge(birthDate) {
    if (!birthDate) return "";
    var b = new Date(birthDate);
    if (isNaN(b.getTime())) return "";
    var now = new Date();
    var age = now.getFullYear() - b.getFullYear();
    var m = now.getMonth() - b.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < b.getDate())) age--;
    return age >= 0 && age < 130 ? String(age) : "";
  }

  // ─── Action: ignore one scene (§C8 / §5.2) ───────────────────────────────

  function toggleIgnoreScene(item) {
    if (!SSD.dpIgnore) return;   // 进退业务逻辑：二次确认交给 ssdBanButton
    // 已在忽略列表里（「临时查看已忽略」下点开卡片才会走到）：重复忽略是幂等的，
    // 但撤销会把更早那次决策一起删掉，所以这里直接不动作（用户 2026-10-30）
    if (isItemIgnored(item)) {
      closeModal();
      SSD.toast(tc("已在忽略列表里", "Already in the ignore list"), { duration: 4000 });
      return;
    }
    var sc = item.scene || {};
    var name = sc.title || sc.code || String(sc.id);
    SSD.dpIgnore.ignoreScene(item).then(function (r) {
      if (!r.ok) {
        // 写失败必须说出来（§3.2）：不能让 UI 显示"已忽略"而实际没落库。
        // 只走 toast —— 弹窗里那一栏是空的（没搜过），插进去看不见。
        SSD.toast(ignFailText(r), { duration: 8000 });
        return;
      }

      closeModal();
      if (item._dp) {
        // 发现页：卡片由页面重绘（filterPipeline 会再跑一遍）
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
      } else {
        // 演员页发现 tab：卡片留着，靠 getFilteredMissing 的过滤器隐藏 —— 这样
        // 「临时查看已忽略」还能把它拿回来（用户 2026-10-30）
        renderTabContent();
      }

      var msg = tc("已忽略「" + name + "」", "Ignored: " + name);
      if (r.dropped) {
        msg += tc(" · 超出上限，淘汰最旧 " + r.dropped + " 条",
                  " · cap reached, dropped " + r.dropped + " oldest");
      }
      SSD.toast(msg, {
        actionText: tc("撤销", "Undo"),
        onAction: function () {
          SSD.dpIgnore.remove("scenes", r.key).then(function (u) {
            if (!u.ok) SSD.toast(ignFailText(u), { duration: 8000 });
          });
          try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
          if (!item._dp) renderTabContent();
        },
      });
    });
  }

  // ─── Action: Add to Library (map performers/studio by stash_id) ──────────

  // ─── Action: Add to Library（§4 入库弹窗）─────────────────────────────────
  // 流程改成三段：本地索引算草稿（零写入）→ 弹窗预览（可勾可改）→ 确认才提交。
  // 原先是「二次确认 → 直接 sceneCreate」，用户看不到将要写进去什么，源里空着
  // 的字段也会被静默跳过。演员页发现 tab 与发现页弹窗共用这一个入口。
  // 批量入库没法逐条弹窗，直接吃 dpImport 的默认值（批次7）。

  var _perfCreateMemo = {};   // "endpoint:stashId" → 本地 id（同一演员不重复建档）

  // 性别偏好（2026-11-28）：「不在偏好里的演员不写库」。未知性别照写 —— 用户在
  // 2026-11-28 定的口径，理由是「不知道就别替用户决定」；TPDB 更是 89% 的演员没有
  // 性别，按未知丢弃等于把演员全丢了。
  // on=false 时只统计、不剪枝（演员页发现 tab 的性别豁免，见 genderFilterActiveForItem）。
  function scenePerfList(sc, on) {
    var out = [], skipped = 0, skippedNames = [];
    (sc.performers || []).forEach(function (p) {
      var pf = p && p.performer;
      if (!pf || !pf.id) return;
      var g = String(pf.gender || "").toUpperCase();
      if (on !== false && g && !genderAllowed(g)) {
        skipped++;
        // 名字留着给入库预览的悬停 title（行内只报位数）
        if (pf.name) skippedNames.push(pf.name);
        return;
      }
      out.push({ id: pf.id, name: pf.name || "", images: pf.images || [], gender: g });
    });
    return { list: out, skipped: skipped, skippedNames: skippedNames };
  }

  // 演员页的「发现」tab 是「给这个人补片」。当他本身的性别不在偏好里（含未知），
  // 性别偏好在这一个 tab 里整体失效（用户 2026-11-28）—— 否则进去必是空列表，
  // 而且没有别的入口能看到这些片。发现页条目（item._dp）不受此影响，一律过滤。
  var _perfGenderMemo = { id: "", at: 0, g: "" };
  function genderFilterActiveForItem(item) {
    if (item && item._dp) return Promise.resolve(true);
    if (!isPerformerPage() || !_state.performerId) return Promise.resolve(true);
    var pid = String(_state.performerId);
    function decide() {
      var g = _perfGenderMemo.g;
      if (!g) return false;             // 该演员性别未知 → 同样失效
      return genderAllowed(g);
    }
    if (_perfGenderMemo.id === pid && Date.now() - _perfGenderMemo.at < 60000) {
      return Promise.resolve(decide());
    }
    return loadLocalPerformer(pid).then(function (p) {
      _perfGenderMemo = { id: pid, at: Date.now(), g: String((p && p.gender) || "").toUpperCase() };
      return decide();
    }).catch(function () { return true; });   // 查不到就按正常过滤，保守
  }

  function sceneUrlParts(item, sc) {
    var src = [];
    (sc.urls || []).forEach(function (u) {
      var s = typeof u === "string" ? u : (u && u.url) || "";
      if (s) src.push(s);
    });
    return { web: boxSceneUrl(item.endpoint, sc.id), src: src };
  }

  function sceneCoverCandidates(item, sc) {
    return (item.images && item.images.length ? item.images : (sc.images || []))
      .map(function (im) { return (im && im.url) || ""; })
      .filter(Boolean)
      .slice(0, 3);
  }

  // 只算、不写：演员走四步判定的「判定」半边，标签/工作室查本地索引
  function planSceneImport(item, sc) {
    var endpoint = item.endpoint;
    // 先定「这一条要不要按性别偏好剪」（演员页 tab 有豁免），再算演员。
    return genderFilterActiveForItem(item).then(function (genderOn) {
      var perfList = scenePerfList(sc, genderOn);
      var list = perfList.list;
      return Promise.all([
        list.length ? planPerformers(endpoint, list) : Promise.resolve({ idx: null, plan: [] }),
        loadTagIndex(),
        loadStudioIndex(),
      ]).then(function (res) {
        var perf = res[0] || { idx: null, plan: [] };
        var tagIdx = res[1] || {};
        var studioIdx = res[2] || { byStashId: {}, byName: {} };

        var linked = 0, toCreate = 0, ambiguous = 0;
        (perf.plan || []).forEach(function (p) {
          if (p.how === "id" || p.how === "name" || p.how === "alias") linked++;
          else { toCreate++; if (p.how === "ambiguous") ambiguous++; }
        });

        var tHit = [], tNew = [];
        (sc.tags || []).forEach(function (t) {
          var nm = String((t && t.name) || "").trim();
          if (!nm) return;
          var id = tagIdx[nm.toLowerCase()];
          if (id) {
            if (!tHit.some(function (x) { return x.id === id; })) tHit.push({ name: nm, id: id });
          } else if (tNew.indexOf(nm) < 0) tNew.push(nm);
        });

        var studio = null;
        var sn = String((sc.studio && sc.studio.name) || "").trim();
        if (sc.studio && (sc.studio.id || sn)) {
          var sid = sc.studio.id
            ? studioIdx.byStashId[String(endpoint).toLowerCase() + ":" +
                String(sc.studio.id).toLowerCase()]
            : null;
          var bid = sid || (sn ? studioIdx.byName[sn.toLowerCase()] : null) || null;
          studio = { id: bid, name: sn, stashId: sc.studio.id || "", create: !bid };
        }

        return {
          item: item, endpoint: endpoint, scene: sc,
          perf: { idx: perf.idx, plan: perf.plan || [], linked: linked,
                  create: toCreate, ambiguous: ambiguous,
                  skippedGender: perfList.skipped, genderFilterOn: genderOn,
                  skippedNames: perfList.skippedNames || [] },
          tags: { hit: tHit, create: tNew },
          studio: studio,
          urls: sceneUrlParts(item, sc),
          covers: sceneCoverCandidates(item, sc),
        };
      });
    });
  }

  // 入库后把这条从各列表里摘掉 —— 发现页条目靠事件（那边重算 datasets），
  // 演员页「发现」tab 直接 splice 缓存数组再重绘。
  function dropSceneFromLists(item) {
    if (!item) return;
    if (item._dp) {
      // 发现页那两处监听挂在 window 上，非冒泡事件传不过去
      // （表现为「入库成功但卡片还挂着」）
      document.dispatchEvent(new CustomEvent(SCENE_SAVED_EVENT, { detail: { item: item }, bubbles: true }));
    } else {
      var idx = _state.cachedMissing.indexOf(item);
      if (idx !== -1) _state.cachedMissing.splice(idx, 1);
      setTimeout(function () { if (_modalEl) renderTabContent(); }, 1500);
    }
  }

  // 「已在库」终态：按钮文案统一叫「在库中」并禁用（用户 2026-11-06）。
  // 与导入成功的按钮同款（ssd-btn-success），区别只在不可再点。
  function markActOwned(btn) {
    if (!btn) return;
    btn.disabled = true;
    setActLabel(btn, tc("在库中", "In Library"));
    btn.title = tc("这条场景已在你的本地库中", "This scene is already in your library");
    btn.classList.remove("err");
    btn.classList.add("ssd-btn-success");
  }

  function handleSaveScene(item, btn) {
    var sc = item.scene;
    // 点下去不改文案、不改 disabled：判重 + 组预览通常只有几十毫秒，
    // 换「准备中…」会把按钮撑宽再缩回，看着像闪一下（用户 2026-11-30）。
    // 双击仍要挡，所以用一个看不出来的在途标记。
    if (btn.dataset.ssdBusy === "1") return;
    btn.dataset.ssdBusy = "1";
    function clearBusy() { delete btn.dataset.ssdBusy; }
    // 点「加入库」先判一次重（用户 2026-11-06）：已在库就整段预览都不必开，
    // 直接把按钮定成「已在库」并把卡片摘掉。提交侧的判重仍然保留 —— 那是兜底。
    findExistingSceneId(item.endpoint, sc).then(function (existingId) {
      if (existingId) {
        clearBusy();
        markActOwned(btn);
        SSD.toast(tc("该场景已在库中，未重复创建", "Already in library — nothing created"));
        dropSceneFromLists(item);
        return;
      }
      return planSceneImport(item, sc).then(function (draft) {
        clearBusy();
        openSceneImportDialog(draft, btn);
      });
    }).catch(function (e) {
      console.error("[SSD] import plan failed:", e);
      clearBusy();
      // 同「找资源」：这一幕还没渲染结果区，提示条落进去看不见 → 走 toast
      var msg = tc("读取本地库失败：", "Could not read the library: ") +
        (e && e.message ? e.message : String(e));
      dpToast(msg, { duration: 6000, title: msg });
    });
  }

  // ── 入库弹窗（场景）──────────────────────────────────────────────────────

  var _impEl = null;
  var _impBackId = 0;   // 返回键垫层 id（导入预览弹窗）

  function closeImportDialog() {
    if (_impEl && _impEl.parentNode) _impEl.parentNode.removeChild(_impEl);
    _impEl = null;
    if (_impBackId) { modalBack.release(_impBackId); _impBackId = 0; }
  }

  // 一行 = 勾选框 + 字段名 + 值控件。locked 行置顶灰显（必要字段，不可取消）
  function impRow(opts) {
    var row = document.createElement("div");
    row.className = "ssd-imp-row" + (opts.locked ? " is-locked" : "");
    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "ssd-imp-cb";
    cb.checked = opts.checked !== false;
    if (opts.locked) {
      // 不用 disabled：原生 disabled 勾选框会被浏览器画成灰框，跟主题色脱钩，
      // 看着像"没勾"。保留正常勾选态、只挡交互和键盘（用户 2026-11-30 定的
      // 「选中态降暗一档」：暗度交给 CSS，勾本身仍是主题色）
      cb.setAttribute("aria-disabled", "true");
      cb.tabIndex = -1;
      cb.addEventListener("click", function (e) { e.preventDefault(); });
    }
    if (opts.locked) cb.title = tc("必要字段，不可取消", "Required field");
    if (opts.locked) {
      // 锁定行自绘一格（.ssd-cbx）：Chrome 原生勾选框在 hover / 按下时会自己
      // 刷一层提亮，CSS 压不住（pointer-events:none 也照画），只有自绘才钉得住
      // （用户 2026-11-30「鼠标指向/点击时还会变色」）
      var cbox = document.createElement("span");
      cbox.className = "ssd-cbx";
      cbox.appendChild(cb);
      row.appendChild(cbox);
    } else {
      row.appendChild(cb);
    }
    var nm = document.createElement("span");
    nm.className = "ssd-imp-name";
    nm.textContent = opts.label;
    row.appendChild(nm);
    var val = document.createElement("div");
    val.className = "ssd-imp-val";
    if (opts.node) val.appendChild(opts.node);
    else val.textContent = opts.value == null ? "" : String(opts.value);
    row.appendChild(val);
    if (!opts.locked) row.classList.toggle("is-off", !cb.checked);
    cb.addEventListener("change", function () { row.classList.toggle("is-off", !cb.checked); });
    // 整行可点（用户 2026-10-29）：勾选框只有 13px，值那一列很长，非要点准框
    // 才能取消太别扭。行内有输入框/下拉/文本框的放过 —— 想改字时点进去是改字，
    // 不该顺手把这一项关掉。
    if (!opts.locked) {
      row.addEventListener("click", function (e) {
        var t = e.target;
        if (!t || t === cb) return;
        if (t.closest && t.closest("input, select, textarea, button, a, label")) return;
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
    return { row: row, cb: cb, val: val };
  }

  function impSelect(options, value) {
    var sel = document.createElement("select");
    sel.className = "ssd-imp-select";
    options.forEach(function (o) {
      var op = document.createElement("option");
      op.value = o[0];
      op.textContent = o[1];
      sel.appendChild(op);
    });
    sel.value = value;
    return sel;
  }

  // 行内提示只有数字，鼠标停一下要看的是「到底是哪几个」（用户 2026-11-30）。
  // 固定三段：已有 / 新建 / 跳过，空段不写；名字超过 12 个就截断并注明总数。
  // 换行标题在 Chrome 里按多行显示，正好一段一行。
  var IMP_TITLE_CAP = 12;
  function impNameGroup(zhLabel, enLabel, names) {
    names = (names || []).filter(Boolean);
    if (!names.length) return null;
    var more = names.length - IMP_TITLE_CAP;
    var head = names.slice(0, IMP_TITLE_CAP);
    return {
      zh: zhLabel + "：" + head.join("、") + (more > 0 ? " 等 " + names.length + " 位" : ""),
      en: enLabel + ": " + head.join(", ") + (more > 0 ? " (+" + more + " more)" : ""),
    };
  }
  function impNamesTitle(groups) {
    var zh = [], en = [];
    groups.forEach(function (g) { if (g) { zh.push(g.zh); en.push(g.en); } });
    return zh.length ? tc(zh.join("\n"), en.join("\n")) : "";
  }

  function openSceneImportDialog(draft, btn) {
    closeImportDialog();
    var prefs = dpImport.scene();
    var sc = draft.scene;
    var getters = {};

    var overlay = document.createElement("div");
    overlay.className = "ssd-imp-overlay";
    bindOverlayClose(overlay, closeImportDialog);
    var panel = document.createElement("div");
    panel.className = "ssd-imp";
    // 面板也挂在 body 上：token 由主模块挂在 :root，这里继承即可
    overlay.appendChild(panel);

    var head = document.createElement("div");
    head.className = "ssd-imp-head";
    var h = document.createElement("div");
    h.className = "ssd-imp-title";
    h.textContent = tc("入库预览", "Import preview");
    head.appendChild(h);
    var sub = document.createElement("div");
    sub.className = "ssd-imp-sub";
    sub.textContent = brandNameForEndpoint(draft.endpoint) + " · " +
      (sc.title || sc.code || String(sc.id));
    head.appendChild(sub);
    var x = document.createElement("button");
    x.type = "button";
    x.className = "ssd-imp-close";
    x.innerHTML = MODAL_X_SVG;
    x.title = tc("关闭", "Close");
    x.addEventListener("click", closeImportDialog);
    head.appendChild(x);
    panel.appendChild(head);

    var body = document.createElement("div");
    body.className = "ssd-imp-body";
    panel.appendChild(body);
    guardScrollChain(overlay);

    // 置顶组：番号 + 源编号。源编号永远必需；番号只在 codeDedupe 打开时必需
    // （判重按它比对），关闭时与普通字段一样可以取消勾选。
    var codeLocked = codeDedupeOn();
    var req = document.createElement("div");
    req.className = "ssd-imp-req";
    var codeRow = impRow({
      label: tc("番号", "Code"),
      value: sc.code || tc("（源里没有）", "(none on source)"),
      checked: codeLocked || prefs.code !== false,
      locked: codeLocked,
    });
    req.appendChild(codeRow.row);
    req.appendChild(impRow({
      label: tc("源编号", "Source ID"),
      value: brandNameForEndpoint(draft.endpoint) + " : " + String(sc.id),
      locked: true,
    }).row);
    body.appendChild(req);

    var list = document.createElement("div");
    list.className = "ssd-imp-list";
    body.appendChild(list);

    function textRow(key, label, value, multiline) {
      var node;
      if (multiline) {
        node = document.createElement("textarea");
        node.rows = 3;
      } else {
        node = document.createElement("input");
        node.type = "text";
      }
      node.className = "ssd-imp-input";
      node.value = value || "";
      if (!value) node.placeholder = tc("空", "empty");
      var r = impRow({ label: label, checked: prefs[key], node: node });
      // 手动改值 → 自动勾上（改了内容却忘了勾等于白改）
      node.addEventListener("input", function () {
        if (!r.cb.checked) { r.cb.checked = true; r.row.classList.remove("is-off"); }
      });
      list.appendChild(r.row);
      getters[key] = function () { return r.cb.checked ? String(node.value || "") : ""; };
      return r;
    }

    textRow("title", tc("标题", "Title"), sc.title);
    textRow("date", tc("日期", "Date"), sc.release_date);
    textRow("details", tc("简介", "Details"), sc.details, true);
    textRow("director", tc("导演", "Director"), sc.director);

    // urls 拆两行（Q16）：网页链接默认勾，源站链接默认也勾
    var webRow = impRow({
      label: tc("网页链接", "Web link"),
      checked: prefs.urlsWeb,
      value: draft.urls.web || "",
    });
    list.appendChild(webRow.row);
    // 源站链接原来只报「N 条 · 第一个域名」，另外几条是什么源完全看不见
    // （用户 2026-11-28）。改成把所有主网址名去重后铺开，容器压两行，
    // 再多由省略号收尾；完整 URL 挂 title 上，鼠标停一下能看到。
    var srcVal;
    if (draft.urls.src.length) {
      var hosts = [];
      draft.urls.src.forEach(function (u) {
        var h = urlHost(u);
        if (h && hosts.indexOf(h) < 0) hosts.push(h);
      });
      srcVal = document.createElement("div");
      srcVal.className = "ssd-imp-srcs";
      srcVal.textContent = hosts.join(" · ");
      srcVal.title = draft.urls.src.join("\n");
    }
    var srcRow = impRow({
      label: tc("源站链接", "Source links"),
      checked: prefs.urlsSrc,
      node: srcVal,
      value: draft.urls.src.length ? "" : tc("源里没有", "none on source"),
    });
    list.appendChild(srcRow.row);

    // 演员三态（用户 2026-11-05 论坛反馈）：这一行原先只有勾选框 + 数字，
    // 「只关联库里已有的、别新建」在预览这一步无处可选 —— 设置里早就是三态，
    // 这里没跟上。改成和标签 / 工作室同一套下拉，pick.performers 直接透传三态。
    var perfHint = document.createElement("span");
    perfHint.className = "ssd-imp-hint";
    function refreshPerfHint() {
      var v = perfSel.value;
      // 性别偏好剪掉的位数（用户 2026-11-28：文案「跳过 N 位」，不加括号）
      var sk = draft.perf.skippedGender || 0;
      var skZh = sk ? " · 跳过 " + sk + " 位" : "";
      var skEn = sk ? " · " + sk + " gender-skipped" : "";
      if (!draft.perf.plan.length) {
        // 全被性别剪掉时说「源里没有」会误导 —— 那是「源上真没有」的意思
        perfHint.textContent = sk
          ? tc("已按性别偏好跳过 " + sk + " 位", sk + " skipped by gender preference")
          : tc("源里没有", "none on source");
      } else if (v === "none") {
        perfHint.textContent = tc("全部不写", "none written");
      } else if (v === "existing") {
        perfHint.textContent = tc("关联 " + draft.perf.linked + " 位已有" +
          (draft.perf.create ? " · 新建的 " + draft.perf.create + " 位不写" : "") + skZh,
          draft.perf.linked + " linked" +
          (draft.perf.create ? " · " + draft.perf.create + " skipped" : "") + skEn);
      } else {
        perfHint.textContent = tc("关联 " + draft.perf.linked + " 位已有" +
          (draft.perf.create ? " · 新建 " + draft.perf.create + " 位" : "") + skZh,
          draft.perf.linked + " linked" + (draft.perf.create ? " · " + draft.perf.create + " new" : "") + skEn);
      }
      // 三态选「不写」时同步勾选框，两个控件不能各说一套（同标签行）
      if (perfRow) {
        perfRow.cb.checked = v !== "none";
        perfRow.row.classList.toggle("is-off", !perfRow.cb.checked);
      }
    }
    var perfSel = impSelect([
      ["all", tc("全写（含新建）", "Write all (create new)")],
      ["existing", tc("只关联已有", "Link existing only")],
      ["none", tc("不写演员", "No performers")],
    ], prefs.performers);
    var perfWrap = document.createElement("div");
    perfWrap.className = "ssd-imp-inline";
    perfWrap.appendChild(perfSel);
    perfWrap.appendChild(perfHint);
    perfSel.addEventListener("change", refreshPerfHint);
    // 默认值是三态字符串，"none" 才是关（字符串全为真值，直接当布尔会永远是勾上的）
    var perfRow = impRow({
      label: tc("演员", "Performers"),
      checked: prefs.performers !== "none",
      node: perfWrap,
    });
    // 悬停看名单：已有 / 新建各是谁，被性别偏好剪掉的也算一段
    var perfLinkedNames = [], perfNewNames = [];
    draft.perf.plan.forEach(function (it) {
      if (it.how === "id" || it.how === "name" || it.how === "alias") perfLinkedNames.push(it.name);
      else perfNewNames.push(it.name);
    });
    perfRow.row.title = impNamesTitle([
      impNameGroup("已有", "Existing", perfLinkedNames),
      impNameGroup("新建", "New", perfNewNames),
      impNameGroup("跳过", "Skipped", draft.perf.skippedNames),
    ]);
    list.appendChild(perfRow.row);
    refreshPerfHint();
    if (draft.perf.ambiguous) {
      var amb = document.createElement("div");
      amb.className = "ssd-imp-note";
      amb.textContent = tc(
        "其中 " + draft.perf.ambiguous + " 位有同名档案但无法确认是同一人，按新建处理（「只关联已有」时跳过，可事后合并）",
        draft.perf.ambiguous + " with same-name local records that could not be confirmed — created as new (skipped in link-only mode); merge later if needed");
      list.appendChild(amb);
    }

    // 标签三态（C7，默认全写）
    var tagHint = document.createElement("span");
    tagHint.className = "ssd-imp-hint";
    function refreshTagHint() {
      var v = tagSel.value;
      tagHint.textContent = tc(
        "匹配 " + draft.tags.hit.length + " 个已有" +
          (v === "all" ? " · 将新建 " + draft.tags.create.length + " 个" : "") +
          (v === "existing" ? " · 新建的 " + draft.tags.create.length + " 个不写" : "") +
          (v === "none" ? " · 全部不写" : ""),
        draft.tags.hit.length + " matched" +
          (v === "all" ? " · " + draft.tags.create.length + " to create" : "") +
          (v === "existing" ? " · " + draft.tags.create.length + " skipped" : "") +
          (v === "none" ? " · none written" : ""));
      // 三态选「不写」时把勾选框同步掉，两个控件不能各说一套
      if (tagRow) {
        tagRow.cb.checked = v !== "none";
        tagRow.row.classList.toggle("is-off", !tagRow.cb.checked);
      }
    }
    var tagSel = impSelect([
      ["all", tc("全写（含新建）", "Write all (create new)")],
      ["existing", tc("只关联已有", "Link existing only")],
      ["none", tc("不写标签", "No tags")],
    ], prefs.tags);
    var tagWrap = document.createElement("div");
    tagWrap.className = "ssd-imp-inline";
    tagWrap.appendChild(tagSel);
    tagWrap.appendChild(tagHint);
    tagSel.addEventListener("change", refreshTagHint);
    var tagRow = impRow({
      label: tc("标签", "Tags"),
      checked: prefs.tags !== "none",
      node: tagWrap,
    });
    // 标签只有两种结局，没有跳过段
    tagRow.row.title = impNamesTitle([
      impNameGroup("已有", "Existing", draft.tags.hit.map(function (x) { return x.name; })),
      impNameGroup("新建", "New", draft.tags.create),
    ]);
    list.appendChild(tagRow.row);
    refreshTagHint();

    // 工作室三态
    var stHint = document.createElement("span");
    stHint.className = "ssd-imp-hint";
    function refreshStudioHint() {
      var v = stSel.value;
      if (!draft.studio) {
        stHint.textContent = tc("源里没有", "none on source");
      } else if (v === "none") {
        stHint.textContent = tc("不写工作室", "no studio");
      } else if (draft.studio.id) {
        stHint.textContent = tc("已匹配「" + draft.studio.name + "」",
                                "matched " + draft.studio.name);
      } else {
        stHint.textContent = v === "all"
          ? tc("将新建「" + draft.studio.name + "」", "will create " + draft.studio.name)
          : tc("本地没有，跳过", "not in library — skipped");
      }
      if (stRow) {
        stRow.cb.checked = !!draft.studio && v !== "none";
        stRow.row.classList.toggle("is-off", !stRow.cb.checked);
      }
    }
    var stSel = impSelect([
      ["all", tc("全写（含新建）", "Write all (create new)")],
      ["existing", tc("只关联已有", "Link existing only")],
      ["none", tc("不写工作室", "No studio")],
    ], prefs.studio);
    stSel.disabled = !draft.studio;
    var stWrap = document.createElement("div");
    stWrap.className = "ssd-imp-inline";
    stWrap.appendChild(stSel);
    stWrap.appendChild(stHint);
    stSel.addEventListener("change", refreshStudioHint);
    var stRow = impRow({
      label: tc("工作室", "Studio"),
      checked: !!draft.studio && prefs.studio !== "none",
      node: stWrap,
    });
    stRow.cb.disabled = !draft.studio;
    list.appendChild(stRow.row);
    refreshStudioHint();

    // 封面：单独补，失败只丢封面（不塞进 sceneCreate 的原因见旧注释）
    var coverRow = impRow({
      label: tc("封面", "Cover"),
      checked: prefs.cover,
      value: draft.covers.length
        ? tc(draft.covers.length + " 个候选 · 失败只丢封面",
             draft.covers.length + " candidate(s) · cover only on failure")
        : tc("没有候选图", "no candidate"),
    });
    list.appendChild(coverRow.row);

    var foot = document.createElement("div");
    foot.className = "ssd-imp-foot";
    var err = document.createElement("div");
    err.className = "ssd-imp-err";
    foot.appendChild(err);
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ssd-btn ssd-btn-secondary";
    cancel.textContent = tc("取消", "Cancel");
    cancel.addEventListener("click", closeImportDialog);
    foot.appendChild(cancel);
    var ok = document.createElement("button");
    ok.type = "button";
    ok.className = "ssd-btn ssd-btn-primary";
    ok.textContent = tc("确认入库", "Add to library");
    foot.appendChild(ok);
    panel.appendChild(foot);

    var busy = false;
    ok.addEventListener("click", function () {
      if (busy) return;
      busy = true;
      ok.disabled = true;
      cancel.disabled = true;
      err.textContent = "";
      ok.textContent = tc("入库中…", "Adding…");
      var pick = {
        code: codeRow.cb.checked ? (sc.code || "") : "",
        title: getters.title ? getters.title() : "",
        date: getters.date ? getters.date() : "",
        details: getters.details ? getters.details() : "",
        director: getters.director ? getters.director() : "",
        urlsWeb: webRow.cb.checked,
        urlsSrc: srcRow.cb.checked,
        performers: perfRow.cb.checked ? perfSel.value : "none",
        // 勾掉勾选框与选「不写」等价
        tags: tagRow.cb.checked ? tagSel.value : "none",
        studio: stRow.cb.checked ? stSel.value : "none",
        cover: coverRow.cb.checked,
      };
      submitSceneImport(draft, pick, function (t) { ok.textContent = t; })
        .then(function (created) {
          closeImportDialog();
          // 判重命中：没建任何东西，按钮也别报「已加入」（那条记录本来就在）
          if (created && created.existed) {
            SSD.toast(tc("该场景已在库中，未重复创建", "Already in library — nothing created"));
          }
          afterSceneImported(draft.item, btn, created);
        })
        .catch(function (e) {
          console.error("[SSD] save failed:", e);
          busy = false;
          ok.disabled = false;
          cancel.disabled = false;
          ok.textContent = tc("确认入库", "Add to library");
          err.textContent = tc("入库失败：", "Import failed: ") + (e && e.message ? e.message : String(e));
        });
    });

    document.body.appendChild(overlay);
    _impEl = overlay;
    _impBackId = modalBack.hold(closeImportDialog);   // 返回键＝关闭（移动端没有 Esc）
    document.addEventListener("keydown", function onEscImp(e) {
      if (!_impEl) { document.removeEventListener("keydown", onEscImp); return; }
      if (e.key === "Escape" && !busy) { closeImportDialog(); document.removeEventListener("keydown", onEscImp); }
    });
  }

  // 入库前判重（用户 2026-11-06 论坛反馈）：同一个 box 场景被点两次「加入库」
  // 会建出两条本地记录。卡片在「热门」这类不按已拥有过滤的视图里不会消失，
  // 关掉弹窗再点一次就是一次全新的 sceneCreate —— 原来单条入库这条路径上
  // 没有任何判重（批量入库只在两个页面各自按番号跳过，且都漏了 stash_id）。
  // stash_id 永远是权威键；番号那一路只在 codeDedupe 打开时查（默认关，见
  // codeDedupeOn 上方）。开关决定「建不建」，所以这里以插件设置为准、
  // 不读 localStorage 缓存（getPluginSettings 自带 10s 缓存，命中时是同步 resolve）。
  function findExistingSceneId(endpoint, sc) {
    var ep = String(endpoint || "").toLowerCase();
    var sid = String((sc && sc.id) || "");
    var code = String((sc && sc.code) || "").trim();
    if (!sid && !code) return Promise.resolve(null);
    return getPluginSettings().then(function (settings) {
      var useCode = !!code && resolveCodeDedupe(settings);
      // 番号是空串时不查 byCode（EQUALS "" 的语义各版本不保证）
      var q = "query($ep:String!,$sid:String!){" +
        "bySid:findScenes(scene_filter:{stash_id_endpoint:{endpoint:$ep,stash_id:$sid,modifier:EQUALS}},filter:{per_page:1}){scenes{id}}";
      var vars = { ep: ep, sid: sid };
      if (useCode) {
        q = "query($ep:String!,$sid:String!,$code:String!){" +
          "bySid:findScenes(scene_filter:{stash_id_endpoint:{endpoint:$ep,stash_id:$sid,modifier:EQUALS}},filter:{per_page:1}){scenes{id}} " +
          "byCode:findScenes(scene_filter:{code:{value:$code,modifier:EQUALS}},filter:{per_page:1}){scenes{id}}";
        vars.code = code;
      }
      return callGQL(q + "}", vars).then(function (d) {
        var bySid = (((d || {}).bySid || {}).scenes || [])[0];
        var byCode = useCode ? ((((d || {}).byCode || {}).scenes) || [])[0] : null;
        return (bySid && bySid.id) || (byCode && byCode.id) || null;
      });
    }).catch(function () {
      // 查不动就放行：宁可多建一条，也不要因为判重失败把入库整条挡死
      return null;
    });
  }

  // 提交：演员建档在前（场景要引用它们的 id），标签/工作室按三态，最后 sceneCreate
  function submitSceneImport(draft, pick, onProgress) {
    var sc = draft.scene;
    return findExistingSceneId(draft.endpoint, sc).then(function (existingId) {
      // 已在库：一个字段都不写，直接把已有场景交回去（调用方按 existed 标「已在库」）
      if (existingId) return { id: existingId, code: sc.code, existed: true };
      return doSceneImport(draft, pick, onProgress);
    });
  }

  // ─── 封面后台补写（用户 2026-11-06）───────────────────────────────────────
  // 场景落地即视为入库成功；封面属于「有更好」，放后台队列里串行补。
  // 为什么不等：sceneUpdate(cover_image) 是 Stash 服务端同步下载外链图，
  // 实测一张 2.0s（javstash 直链）、候选最多 3 张；批量 30 条就是 +60s，
  // 而本地 GQL 通道（callGQL）没有超时也没有 abort —— 一张挂死的图能把整批
  // 扣在半路，批量期间选择条又是全禁用的，没有逃生口。
  //   · 并发 1 + 场景间 120ms：Stash 侧是 SQLite 写 + 下载，打并发只会互相拖
  //   · 单候选 10s 上限：超时说明这台主机在黑洞，直接放弃该条剩余候选
  //     （换下一张大概率还是同一台主机，再等 10s 没意义）
  //   · 队列排空后汇总一次；全部成功就不打扰（成功不需要通知）
  var COVER_TRY_MS = 10000;
  var COVER_GAP_MS = 120;
  var _coverQ = [];
  var _coverBusy = false;
  var _coverStat = { ok: 0, fail: 0 };
  var _coverTimer = 0;

  // callGQL 不支持 AbortController，只能在外层赛跑：超时后底层请求仍在跑，
  // 结果丢掉即可（同一个场景的同一张封面，晚到的成功不会有副作用）。
  function withTimeout(p, ms) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var t = setTimeout(function () {
        settled = true;
        reject(new Error("timeout"));
      }, ms);
      p.then(function (v) {
        if (settled) return;
        settled = true; clearTimeout(t); resolve(v);
      }, function (e) {
        if (settled) return;
        settled = true; clearTimeout(t); reject(e);
      });
    });
  }

  function queueCover(sceneId, urls) {
    if (!sceneId || !urls || !urls.length) return;
    _coverQ.push({ id: sceneId, urls: urls.slice() });
    pumpCover();
  }

  function pumpCover() {
    if (_coverBusy) return;
    var job = _coverQ.shift();
    if (!job) { flushCoverStat(); return; }
    _coverBusy = true;
    coverTryAt(job, 0);
  }

  function coverTryAt(job, i) {
    if (i >= job.urls.length) return coverSettled(false);
    var req;
    try {
      req = callGQL(
        "mutation($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}",
        { input: { id: job.id, cover_image: job.urls[i] } }
      );
    } catch (e) {
      return coverTryAt(job, i + 1);
    }
    withTimeout(req, COVER_TRY_MS).then(function () {
      coverSettled(true);
    }, function (e) {
      var msg = (e && e.message) || String(e);
      console.warn("[SSD] cover not set (scene " + job.id + ", candidate " + (i + 1) + "):", msg);
      if (msg === "timeout") return coverSettled(false);
      coverTryAt(job, i + 1);
    });
  }

  function coverSettled(ok) {
    if (ok) _coverStat.ok++; else _coverStat.fail++;
    _coverBusy = false;
    clearTimeout(_coverTimer);
    _coverTimer = setTimeout(pumpCover, COVER_GAP_MS);
  }

  function flushCoverStat() {
    var st = _coverStat;
    _coverStat = { ok: 0, fail: 0 };
    if (!st.fail) return;
    SSD.toast(tc(st.fail + " 条封面未保存", st.fail + " cover(s) not saved"), { duration: 6000 });
  }

  function doSceneImport(draft, pick, onProgress) {
    var endpoint = draft.endpoint;
    var sc = draft.scene;

    var perfMode = pick.performers === "existing" ? "existing"
      : (pick.performers && pick.performers !== "none") ? "all" : "none";
    var perfP = (perfMode !== "none" && draft.perf.plan.length)
      ? executePerformerPlan(endpoint, draft.perf.idx, draft.perf.plan, _perfCreateMemo, perfMode)
      : Promise.resolve({ ids: [], linked: 0, created: 0, ambiguous: 0, failed: 0 });

    var studioP = Promise.resolve(null);
    if (pick.studio !== "none" && draft.studio) {
      if (draft.studio.id) studioP = Promise.resolve(draft.studio.id);
      else if (pick.studio === "all") {
        studioP = findOrCreateStudio(draft.studio.name, draft.studio.stashId, endpoint);
      }
    }

    var tagP = Promise.resolve([]);
    if (pick.tags !== "none") {
      var jobs = draft.tags.hit.map(function (t) { return Promise.resolve(t.id); });
      if (pick.tags === "all") {
        draft.tags.create.forEach(function (n) { jobs.push(findOrCreateTag(n)); });
      }
      tagP = Promise.all(jobs).then(function (ids) {
        return ids.filter(function (id, i) { return !!id && ids.indexOf(id) === i; });
      });
    }

    return Promise.all([perfP, studioP, tagP]).then(function (r) {
      var perf = r[0] || { ids: [] };
      if (onProgress) onProgress(tc("写入场景…", "Creating scene…"));
      var ids = (perf.ids || []).slice();
      // 演员页：stash_id 映射漏了也要保住当前页归属；发现页条目没有「当前演员」
      if (!draft.item._dp && _state.performerId && ids.indexOf(_state.performerId) === -1) {
        ids.push(_state.performerId);
      }

      var urls = [];
      if (pick.urlsWeb && draft.urls.web) urls.push(draft.urls.web);
      if (pick.urlsSrc) urls = urls.concat(draft.urls.src);

      var input = {
        // 空串 = 不写：codeDedupe 关着时用户可以取消番号（欧美站 code 常是站内号）
        code: pick.code || undefined,
        urls: urls,
        performer_ids: ids,
        tag_ids: r[2] || [],
        // stash_ids is accepted by SceneCreateInput — no second update round-trip
        stash_ids: [{ endpoint: endpoint, stash_id: String(sc.id) }],
      };
      if (pick.title) input.title = pick.title;
      if (pick.date) input.date = pick.date;
      if (pick.details) input.details = pick.details;
      if (r[1]) input.studio_id = r[1];
      if (pick.director) input.director = pick.director;

      // 封面不塞进 sceneCreate：Stash 会同步下载外链图，TPDB 的 CDN 连不上时
      // 整条入库直接失败（实测 "processing cover image: ... EOF"）。
      // 也不在入库链里等它补完（用户 2026-11-06）：见 queueCover 上方注释。
      var coverList = pick.cover ? draft.covers : [];

      return callGQL(
        "mutation($input:SceneCreateInput!){sceneCreate(input:$input){id title code}}",
        { input: input }
      ).then(function (data) {
        var created = data && data.sceneCreate;
        if (!created || !created.id) throw new Error(tc("创建返回空结果", "Create returned empty result"));
        queueCover(created.id, coverList);
        return created;
      });
    }).then(function (created) {
      // 手动入库成功 → 该场景的忽略记录没意义了（§3 最后一条）
      // 这次清理由系统代做、用户看不见，写失败不拦着入库结果，只记一条告警
      if (SSD.dpIgnore && SSD.dpIgnore.isSceneIgnored(endpoint, sc.id)) {
        SSD.dpIgnore.remove("scenes", SSD.dpIgnore.key(endpoint, sc.id)).then(function (r) {
          if (!r.ok) console.warn("[SSD] ignore cleanup after import failed:", r.error || r.stale);
        });
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
      }
      return created;
    });
  }

  // 批量入库（§9）不逐条弹窗，勾选直接吃设置里的默认值（Q15：弹窗里的临时
  // 勾选不写回，所以这里读到的就是用户在设置页配的那一份）。
  // 语义与弹窗里的 pick 完全对齐：不勾的文本字段给空串 —— submitSceneImport
  // 用真值判断是否写进 input，空串等于不写。
  function pickFromPrefs(draft) {
    var p = dpImport.scene();
    var sc = draft.scene || {};
    // 演员三态（用户 2026-10-29）：字符串原样透传，老值布尔也兼容
    var perfMode = p.performers === "existing" ? "existing"
      : (p.performers === false || p.performers === "none") ? "none" : "all";
    return {
      // 番号：codeDedupe 打开时强制写（判重按它比对），关着时看设置页的勾选
      code: (codeDedupeOn() || p.code !== false) ? (sc.code || "") : "",
      title: p.title ? (sc.title || "") : "",
      date: p.date ? (sc.release_date || "") : "",
      details: p.details ? (sc.details || "") : "",
      director: p.director ? (sc.director || "") : "",
      urlsWeb: !!p.urlsWeb,
      urlsSrc: !!p.urlsSrc,
      performers: perfMode,
      tags: p.tags,
      studio: p.studio,
      cover: !!p.cover,
    };
  }

  function afterSceneImported(item, btn, created) {
    if (!created || !created.id) return;
    // setActLabel 而不是 textContent：按钮是「图标层 + 文案层」两段，
    // 直接改 textContent 会把图标一并抹掉
    if (btn && btn.isConnected) { markActOwned(btn); if (item) item.owned = true; }
    dropSceneFromLists(item);
  }

  // ─── 演员入库弹窗（§4.1 第二条路径 / §4.2 演员）─────────────────────────
  // 原按钮只提交 name + image + stash_id 三个字段，源上有的其余值全丢。
  // 改成：按 stashId 回源拉全字段（§4.4：Stash 的 scraper 层按 id 抓不可用，
  // 只能走 raw box GraphQL）→ 弹窗里只渲染「源里非空」的项 → 确认才写。
  // 只有 name + stash_ids 的新档案本来就是这样（C1b），其余字段是这次补的。

  var BOX_PERF_DETAIL_QUERY =
    "query($id:ID!){findPerformer(id:$id){id name disambiguation aliases deleted " +
    "gender country birth_date death_date urls{url} images{url} height cup_size band_size " +
    "waist_size hip_size career_start_year career_end_year ethnicity hair_color eye_color " +
    "tattoos{location description} piercings{location description}}}";

  // 详情只拉一次、两处共用（用户 2026-10-30）：演员弹层以前拉子集（性别/年龄/
  // 别名/国籍/头像 ≈2.2KB），点「加入库」再拉全字段（≈4.3KB）——重复了一整份
  // name/aliases/images/gender/country/birth_date，且第二次要等一个往返。
  // 改成一律走全字段 + 内存缓存：入库预览变成零请求即时出，重开同一个演员也不再拉。
  // TTL 10 分钟——源上的档案不会在这段时间里改到你正在看的那一笔上。
  var BOX_PERF_DETAIL_TTL_MS = 10 * 60 * 1000;
  var BOX_PERF_DETAIL_MAX = 64;              // 条目上限，防反复浏览把内存撑起来
  var _boxPerfDetail = Object.create(null);  // "endpoint|stashId" → {at, p}
  var _boxPerfInflight = Object.create(null);

  function boxPerfCacheTrim() {
    var keys = Object.keys(_boxPerfDetail);
    if (keys.length <= BOX_PERF_DETAIL_MAX) return;
    keys.sort(function (a, b) { return (_boxPerfDetail[a].at || 0) - (_boxPerfDetail[b].at || 0); });
    keys.slice(0, keys.length - BOX_PERF_DETAIL_MAX).forEach(function (k) { delete _boxPerfDetail[k]; });
  }

  // 失败一律降级为 null（不写缓存）：调用方原本就有各自的兜底——弹层不显示这几行
  // 标签，入库弹窗退成「只有名字 + 源编号」的最小档案。
  function boxPerfDetail(endpoint, apiKey, stashId, timeoutMs) {
    var key = String(endpoint || "") + "|" + String(stashId || "");
    var hit = _boxPerfDetail[key];
    if (hit && Date.now() - hit.at < BOX_PERF_DETAIL_TTL_MS) return Promise.resolve(hit.p);
    if (_boxPerfInflight[key]) return _boxPerfInflight[key];
    var id = key.slice(key.indexOf("|") + 1);
    var p = callBoxGQL(endpoint, apiKey, BOX_PERF_DETAIL_QUERY, { id: id }, timeoutMs || 12000)
      .then(function (r) {
        var pf = (r && r.findPerformer) || null;
        if (pf) { _boxPerfDetail[key] = { at: Date.now(), p: pf }; boxPerfCacheTrim(); }
        return pf;
      })
      .catch(function (e) {
        console.warn("[SSD] performer detail failed:", (e && e.message) || e);
        return null;
      });
    // 并发的第二次调用共用同一条在途请求（弹层刚开就点「加入库」时很常见）。
    // p 已在上面 catch 过，永远不会拒绝 → 派生出来的这条也不会，无需再兜。
    _boxPerfInflight[key] = p.then(function (pf) {
      delete _boxPerfInflight[key];
      return pf;
    });
    return _boxPerfInflight[key];
  }

  var PERF_FIELD_LABELS = {
    gender: ["性别", "Gender"],
    birthdate: ["生日", "Birthdate"],
    death_date: ["逝世", "Death date"],
    country: ["国籍", "Country"],
    ethnicity: ["族裔", "Ethnicity"],
    hair_color: ["发色", "Hair"],
    eye_color: ["瞳色", "Eyes"],
    height_cm: ["身高", "Height"],
    measurements: ["三围", "Measurements"],
    career_length: ["从业期", "Career"],
    tattoos: ["纹身", "Tattoos"],
    piercings: ["穿孔", "Piercings"],
    aliases: ["别名", "Aliases"],
    urls: ["链接", "Links"],
  };

  function numOrUndef(v) {
    if (v === undefined || v === null || v === "") return undefined;
    // height 这类字段源里可能是 "160cm" 或空串 —— 直接写会变 NaN，整个
    // performerCreate 被拒（§4.2 的 Number.isFinite 守卫）
    var n = typeof v === "number" ? v : parseFloat(String(v));
    return Number.isFinite(n) ? n : undefined;
  }

  // 源侧别名常是「An Mitsumi, Fujii Ranran, 蜜美杏」这种逗号拼接的一整串
  function perfAliases(p) {
    var out = [];
    (p.aliases || []).forEach(function (a) {
      String(a || "").split(/[,、;\/]/).forEach(function (s) {
        s = s.trim();
        if (s) out.push(s);
      });
    });
    return dedupeStrings(out);
  }

  // 源演员 → 可写入的一组值（不管开关，先算全；渲染和提交共用同一份）
  function perfFieldValues(p) {
    return {
      // gender 在 Stash 侧是 GenderEnum（FEMALE 这种枚举名），写库必须原值；
      // 显示时再转成「女 / Female」（perfValueText 里处理）
      gender: p.gender || "",
      birthdate: p.birth_date || "",
      death_date: p.death_date || "",
      country: p.country || "",
      ethnicity: emptyVal(p.ethnicity) ? "" : enumToDisplay(p.ethnicity),
      hair_color: emptyVal(p.hair_color) ? "" : enumToDisplay(p.hair_color),
      eye_color: emptyVal(p.eye_color) ? "" : enumToDisplay(p.eye_color),
      height_cm: numOrUndef(p.height),
      measurements: boxMeasurements(p),
      career_length: boxCareer(p),
      tattoos: modsToString(p.tattoos),
      piercings: modsToString(p.piercings),
      aliases: perfAliases(p),
      urls: boxUrls(p),
    };
  }

  function perfValueText(k, v) {
    if (Array.isArray(v)) {
      if (!v.length) return "";
      return k === "urls" ? v.map(urlHost).join(" · ") : v.join(" · ");
    }
    // gender 存的是 GenderEnum 枚举名，直接显示「FEMALE」不好看
    if (k === "gender" && v) return genderText(v) || String(v);
    if (v === undefined || v === null || v === "") return "";
    if (k === "height_cm") return v + " cm";
    return String(v);
  }

  function perfHasValue(k, v) {
    return Array.isArray(v) ? v.length > 0 : !(v === undefined || v === null || v === "");
  }

  var PERF_SCALAR_KEYS = ["gender", "birthdate", "death_date", "country", "ethnicity",
                          "hair_color", "eye_color", "height_cm", "measurements",
                          "career_length", "tattoos", "piercings"];

  function perfCreateInputFrom(vals, on, opts) {
    var input = {
      name: String(opts.name || "").trim() || tc("未知演员", "Unknown"),
      stash_ids: [{ endpoint: opts.endpoint, stash_id: String(opts.stashId) }],
    };
    PERF_SCALAR_KEYS.forEach(function (k) {
      if (!on[k]) return;
      var v = vals[k];
      if (v === undefined || v === null || v === "") return;
      input[k] = v;
    });
    if (on.aliases && vals.aliases.length) input.alias_list = vals.aliases;
    if (on.urls && vals.urls.length) input.urls = vals.urls;
    if (on.image && opts.image) input.image = opts.image;
    return input;
  }

  // 头像 → base64 data URL。跨域取不到（无 CORS 头）时返回 null，流程继续、
  // 只是不带图。只在「Stash 自己拉不动这张图」时才用：外站图常常只放浏览器。
  function urlToDataUrl(url) {
    if (!url) return Promise.resolve(null);
    return fetch(url, { mode: "cors", credentials: "omit" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.blob();
      })
      .then(function (blob) {
        return new Promise(function (resolve, reject) {
          var fr = new FileReader();
          fr.onload = function () { resolve(String(fr.result || "")); };
          fr.onerror = function () { reject(new Error("read failed")); };
          fr.readAsDataURL(blob);
        });
      })
      .catch(function (e) {
        console.warn("[SSD] avatar download skipped:", (e && e.message) || e);
        return null;
      });
  }

  // 头像同样是外链下载，失败会让整个 performerCreate 报错 → 依次降级：
  // 直链交给 Stash 拉 → 浏览器转 data URL 再试 → 无图建档
  function createPerformerWithFallback(input) {
    function create(img) {
      var inp = {};
      Object.keys(input).forEach(function (k) { inp[k] = input[k]; });
      if (img) inp.image = img;
      else delete inp.image;
      return callGQL(
        "mutation($input:PerformerCreateInput!){performerCreate(input:$input){id}}",
        { input: inp }
      ).then(function (d) { return (d.performerCreate || {}).id || null; });
    }
    var img = input.image;
    if (!img) return create("");
    return create(img).catch(function (e1) {
      // 只有「图拉不下来」这一类才值得降级；其他错误重试也是白搭，还会把
      // 真实原因盖成一句「创建返回空结果」
      var msg = String((e1 && e1.message) || e1);
      if (!/image|avatar|download|HTTP|EOF|lookup|timeout/i.test(msg)) throw e1;
      return urlToDataUrl(img).then(function (dataUrl) {
        return create(dataUrl || "");
      }).catch(function (e2) { throw e2 || e1; });
    });
  }

  function invalidatePerfIndex(endpoint) {
    if (endpoint) delete _perfIndexCache[String(endpoint).toLowerCase()];
    else _perfIndexCache = {};
  }

  // 批量加入库（演员）—— 多选时用（用户 2026-10-29）。不弹预览、不拉源站详情：
  // 卡片上只有 name / image / stash_id，够建一条最小档案；字段可以事后用
  // 「艺术家补全」再刷。已有同源编号的算「跳过」，不重复建。
  // list: [{endpoint, stashId, name, image}]
  function batchAddPerformers(list, onProgress) {
    var out = { ok: 0, exist: 0, failed: 0, failedIdx: [], lastErr: "" };
    var arr = (list || []).filter(function (p) { return p && p.stashId; });
    if (!arr.length) return Promise.resolve(out);
    var ep = String(arr[0].endpoint || "").toLowerCase();
    return buildLocalPerformerIndex(ep).then(function (idx) {
      var chain = Promise.resolve();
      arr.forEach(function (p, i) {
        chain = chain.then(function () {
          if (onProgress) onProgress(i + 1, arr.length);
          var sid = String(p.stashId).toLowerCase();
          if (idx.byStashId[sid]) { out.exist++; return null; }
          return createPerformerWithFallback({
            name: p.name || tc("未知演员", "Unknown"),
            stash_ids: [{ endpoint: p.endpoint, stash_id: String(p.stashId) }],
            image: p.image || "",
          }).then(function (id) {
            if (!id) { out.failed++; out.failedIdx.push(i); return; }
            out.ok++;
            indexRemember(idx, { id: id, name: p.name, stash_ids: [{ endpoint: p.endpoint, stash_id: String(p.stashId) }], aliases: [] }, p.endpoint, p.stashId);
          }).catch(function (e) {
            out.failed++;
            out.failedIdx.push(i);
            out.lastErr = (e && e.message) || String(e);
          });
        }).then(function () {
          // 串行 + 间隔：并发建档会把 Stash 的 SQLite 锁到写超时
          return new Promise(function (r) { setTimeout(r, 120); });
        });
      });
      return chain.then(function () {
        invalidatePerfIndex(ep);
        return out;
      });
    }).catch(function (e) {
      out.failed = arr.length;
      out.failedIdx = arr.map(function (_, i) { return i; });
      out.lastErr = (e && e.message) || String(e);
      return out;
    });
  }

  // opts: { endpoint, apiKey, stashId, name, image, onDone(createdId, mode) }
  function openPerformerImportDialog(opts) {
    closeImportDialog();
    var endpoint = opts.endpoint;
    var stashId = String(opts.stashId || "");
    var prefs = dpImport.performer();

    var overlay = document.createElement("div");
    overlay.className = "ssd-imp-overlay";
    bindOverlayClose(overlay, closeImportDialog);
    var panel = document.createElement("div");
    panel.className = "ssd-imp ssd-imp-sm";
    overlay.appendChild(panel);

    var head = document.createElement("div");
    head.className = "ssd-imp-head";
    var h = document.createElement("div");
    h.className = "ssd-imp-title";
    h.textContent = tc("演员入库预览", "Performer import");
    head.appendChild(h);
    var sub = document.createElement("div");
    sub.className = "ssd-imp-sub";
    sub.textContent = brandNameForEndpoint(endpoint) + " · " + (opts.name || stashId);
    head.appendChild(sub);
    var x = document.createElement("button");
    x.type = "button";
    x.className = "ssd-imp-close";
    x.innerHTML = MODAL_X_SVG;
    x.title = tc("关闭", "Close");
    x.addEventListener("click", closeImportDialog);
    head.appendChild(x);
    panel.appendChild(head);

    var body = document.createElement("div");
    body.className = "ssd-imp-body";
    panel.appendChild(body);
    guardScrollChain(overlay);

    var foot = document.createElement("div");
    foot.className = "ssd-imp-foot";
    var err = document.createElement("div");
    err.className = "ssd-imp-err";
    foot.appendChild(err);
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ssd-btn ssd-btn-secondary";
    cancel.textContent = tc("取消", "Cancel");
    cancel.addEventListener("click", closeImportDialog);
    foot.appendChild(cancel);
    var ok = document.createElement("button");
    ok.type = "button";
    ok.className = "ssd-btn ssd-btn-primary";
    ok.textContent = tc("确认入库", "Add to library");
    ok.disabled = true;
    foot.appendChild(ok);
    panel.appendChild(foot);

    // 详情先拉、再判定：第 3 步（别名）要用源侧的 aliases。
    // 演员弹层开过的话这里走缓存（10 分钟内零请求、不出现读取提示）。
    body.appendChild(panelNote(tc("正在从源上读取字段…", "Reading fields from the source…"), true, false));

    boxPerfDetail(endpoint, opts.apiKey, stashId, 12000)
      .then(function (p) {
        if (!_impEl) return;
        var full = p || { id: stashId, name: opts.name || "" };
        var vals = perfFieldValues(full);
        var imgUrl = opts.image || ((full.images && full.images[0] && full.images[0].url) || "");
        return planPerformers(endpoint, [{
          id: stashId, name: full.name || opts.name || "", aliases: full.aliases || [],
        }]).then(function (res) {
          if (!_impEl) return;
          render(full, vals, imgUrl, (res.plan && res.plan[0]) || { how: "new" });
        });
      })
      .catch(function (e) {
        if (!_impEl) return;
        body.innerHTML = "";
        body.appendChild(panelNote(tc("读取失败：", "Read failed: ") +
          (e && e.message ? e.message : String(e)), false, true));
      });

    function render(p, vals, imgUrl, plan) {
      body.innerHTML = "";

      var state = document.createElement("div");
      state.className = "ssd-imp-state";
      var mode = plan.how;
      var stateText = "";
      if (mode === "id") {
        stateText = tc("已在库中：「" + (plan.rec && plan.rec.name || p.name) + "」，无需重复入库",
                       "Already in library: " + (plan.rec && plan.rec.name || p.name));
        state.classList.add("is-ok");
      } else if (mode === "name" || mode === "alias") {
        stateText = tc(
          "将关联到本地已有档案「" + (plan.rec && plan.rec.name || "") + "」：只补源编号与空字段，本地已有值不覆盖",
          "Will link to the existing record “" + (plan.rec && plan.rec.name || "") +
            "”: adds the source ID and fills blank fields only");
        state.classList.add("is-link");
      } else if (plan.how === "ambiguous") {
        stateText = tc("库里有重名，无法确认是否同一人，将新建一条（可事后合并）",
                       "Same-name records exist but cannot be confirmed — a new record will be created");
      }
      // 「将新建一条演员档案」这行去掉了（用户 2026-11-28）：新建是绝大多数情况，
      // 说了等于没说，反而顶掉一个字段行的高度。只有会改变行为的三种情况才提示。
      if (stateText) {
        state.textContent = stateText;
        body.appendChild(state);
      }

      if (mode === "id") {
        if (opts.onDone) opts.onDone(plan.rec.id, "exists");
        ok.remove();
        cancel.textContent = tc("关闭", "Close");
        return;
      }

      // 必要字段置顶（与场景弹窗同构）。名字和源编号原来用 " ; " 拼成一行，
      // 长名字会把源编号挤到第二行且失去对齐 —— 拆成主次两行（2026-11-28）。
      var req = document.createElement("div");
      req.className = "ssd-imp-req";
      var idNode = document.createElement("div");
      idNode.className = "ssd-imp-nameid";
      var idMain = document.createElement("div");
      idMain.className = "ssd-imp-nameid-main";
      idMain.textContent = p.name || opts.name || "";
      var idSub = document.createElement("div");
      idSub.className = "ssd-imp-nameid-sub";
      idSub.textContent = brandNameForEndpoint(endpoint) + " : " + stashId;
      idNode.appendChild(idMain);
      idNode.appendChild(idSub);
      req.appendChild(impRow({
        label: tc("名字", "Name"),
        node: idNode,
        locked: true,
      }).row);
      body.appendChild(req);

      var list = document.createElement("div");
      list.className = "ssd-imp-list";
      body.appendChild(list);
      var on = {};

      var keys = PERF_SCALAR_KEYS.concat(["aliases", "urls"]);
      var shown = 0;
      keys.forEach(function (k) {
        var v = vals[k];
        if (!perfHasValue(k, v)) return;   // §4.4：只渲染源里非空的项
        shown++;
        var r = impRow({
          label: tc(PERF_FIELD_LABELS[k][0], PERF_FIELD_LABELS[k][1]),
          checked: prefs[k],
          value: perfValueText(k, v),
        });
        list.appendChild(r.row);
        on[k] = r;
      });
      if (imgUrl) {
        shown++;
        var imgRow = impRow({
          label: tc("头像", "Image"),
          checked: prefs.image,
          value: urlHost(imgUrl),
        });
        list.appendChild(imgRow.row);
        on.image = imgRow;
      }
      if (!shown) {
        var none = document.createElement("div");
        none.className = "ssd-imp-note";
        none.textContent = tc("源上除名字外没有可写字段（TPDB 常见）",
          "The source has no writable fields besides the name (common on TPDB)");
        list.appendChild(none);
      }

      ok.disabled = false;
      var busy = false;
      ok.addEventListener("click", function () {
        if (busy) return;
        busy = true;
        ok.disabled = true;
        cancel.disabled = true;
        err.textContent = "";
        ok.textContent = tc("写入中…", "Writing…");
        var picked = {};
        Object.keys(on).forEach(function (k) { picked[k] = on[k].cb.checked; });

        var work;
        if (mode === "name" || mode === "alias") {
          work = loadLocalPerformerFull(plan.rec.id).then(function (local) {
            local = local || {};
            var input = {
              id: plan.rec.id,
              // performerUpdate 的 stash_ids 是整体替换 → 必须合并，否则这个
              // 演员身上其他源的 id 会被冲掉（§4.5 第 2/3 步）
              stash_ids: mergeStashIds(local.stash_ids, endpoint, stashId),
            };
            var fill = buildPerfDetailInput(local, p, false);
            Object.keys(fill).forEach(function (k) { if (picked[k]) input[k] = fill[k]; });
            if (picked.aliases && vals.aliases.length) {
              input.alias_list = dedupeStrings((local.alias_list || []).concat(vals.aliases));
            }
            if (picked.urls && vals.urls.length) {
              input.urls = dedupeStrings((local.urls || []).concat(vals.urls));
            }
            if (picked.image && imgUrl && !hasCustomImage(local)) input.image = imgUrl;
            return callGQL(PERF_UPDATE_MUTATION, { input: input });
          }).then(function () { return plan.rec.id; });
        } else {
          work = createPerformerWithFallback(perfCreateInputFrom(vals, picked, {
            endpoint: endpoint, stashId: stashId, name: p.name || opts.name, image: imgUrl,
          })).then(function (id) {
            if (!id) throw new Error(tc("创建返回空结果", "Create returned empty result"));
            return id;
          });
        }

        work.then(function (id) {
          invalidatePerfIndex(endpoint);
          closeImportDialog();
          if (opts.onDone) opts.onDone(id, mode === "name" || mode === "alias" ? "link" : "create");
        }).catch(function (e) {
          console.error("[SSD] performer import failed:", e);
          busy = false;
          ok.disabled = false;
          cancel.disabled = false;
          ok.textContent = tc("确认入库", "Add to library");
          err.textContent = tc("入库失败：", "Import failed: ") +
            (e && e.message ? e.message : String(e));
        });
      });
    }

    document.body.appendChild(overlay);
    _impEl = overlay;
    _impBackId = modalBack.hold(closeImportDialog);   // 返回键＝关闭（移动端没有 Esc）
    document.addEventListener("keydown", function onEscPerf(e) {
      if (!_impEl) { document.removeEventListener("keydown", onEscPerf); return; }
      if (e.key === "Escape") { closeImportDialog(); document.removeEventListener("keydown", onEscPerf); }
    });
  }

  function findOrCreateStudio(name, stashId, endpoint) {
    var nm = String(name || "").trim();
    if (!nm) return Promise.resolve(null);
    return loadStudioIndex().then(function (idx) {
      // 先认源编号：同一工作室在不同源里的显示名可能不同（大小写/后缀），
      // 只按名字认会漏；编号命中就是同一条，名字以本地为准
      if (stashId && endpoint) {
        var byId = idx.byStashId[String(endpoint).toLowerCase() + ":" + String(stashId).toLowerCase()];
        if (byId) return byId;
      }
      var byName = idx.byName[nm.toLowerCase()];
      if (byName) return byName;
      // 新建时带上源编号，否则这条工作室在库里永远认不出源（下次只能靠名字撞）
      var input = { name: nm };
      if (stashId && endpoint) input.stash_ids = [{ endpoint: endpoint, stash_id: String(stashId) }];
      return callGQL(
        "mutation($input:StudioCreateInput!){studioCreate(input:$input){id}}",
        { input: input }
      ).then(function (d) {
        var id = d && d.studioCreate ? d.studioCreate.id : null;
        // 回写索引：批量入库时同一工作室会被连着的几条片段命中，不回写就会
        // 反复建同名工作室
        if (id) {
          idx.byName[nm.toLowerCase()] = id;
          if (stashId && endpoint) {
            idx.byStashId[String(endpoint).toLowerCase() + ":" + String(stashId).toLowerCase()] = id;
          }
        }
        return id;
      }).catch(function () { return null; });
    });
  }

  // 本地标签的 name / alias → id 索引。
  // 不能每个标签单独 findTags + tagCreate：本地库把英文名挂成中文标签的别名
  // （「金发」的别名含 Blonde Hair (Female)），逐个建会被
  // `name 'X' is used as alias for 'Y'` 拒掉，实测 10 个标签丢 8 个。
  // 一次拉全量，按 name 与别名双向匹配。
  var _tagIndex = null;

  function loadTagIndex() {
    if (_tagIndex) return Promise.resolve(_tagIndex);
    return callGQL("query{findTags(filter:{per_page:-1}){tags{id name aliases}}}")
      .then(function (d) {
        var idx = {};
        (((d || {}).findTags || {}).tags || []).forEach(function (t) {
          if (t && t.name) idx[String(t.name).toLowerCase()] = t.id;
          (t && t.aliases || []).forEach(function (a) {
            if (a) idx[String(a).toLowerCase()] = t.id;
          });
        });
        _tagIndex = idx;
        return idx;
      })
      .catch(function () { return null; });
  }

  function findOrCreateTag(name) {
    var key = String(name || "").trim().toLowerCase();
    if (!key) return Promise.resolve(null);
    return loadTagIndex().then(function (idx) {
      if (idx && idx[key]) return idx[key];
      // 建不出来（名字被别人挂成别名 / 返回 null）时按名字回查一次再认。
      // 索引是入库前一次性拉的，后台扫描期间新增的标签/别名查不到，建又会被
      // 「name 'X' is used as alias for 'Y'」拒掉，不回查就会丢标签。
      function requery() {
        return callGQL(
          "query($f:FindFilterType!){findTags(filter:$f){tags{id name aliases}}}",
          { f: { q: name, per_page: 5 } }
        ).then(function (d) {
          var tags = ((d || {}).findTags || {}).tags || [];
          for (var i = 0; i < tags.length; i++) {
            var t = tags[i] || {};
            var hit = String(t.name || "").toLowerCase() === key ||
              (t.aliases || []).some(function (a) { return a && String(a).toLowerCase() === key; });
            if (hit) {
              if (idx) idx[key] = t.id;
              return t.id;
            }
          }
          return null;
        }).catch(function () { return null; });
      }
      return callGQL(
        "mutation($input:TagCreateInput!){tagCreate(input:$input){id}}",
        { input: { name: name } }
      ).then(function (d) {
        var id = d.tagCreate ? d.tagCreate.id : null;
        if (id && idx) idx[key] = id;
        return id || requery();
      }).catch(requery);
    }).catch(function () { return null; });
  }

  // ─── Action: Open in box ─────────────────────────────────────────────────

  function handleOpenInBox(item) {
    var url = boxSceneUrl(item.endpoint, item.scene.id);
    window.open(url, "_blank", "noopener,noreferrer");
  }

  // ─── Action: Search Resources (Jackett via Python backend) ────────────────

  // 番号形态判定：只有真的像番号才拿 code 当搜索词。
  // stash-box 的 code 不保证是番号 —— TPDB 场景的 code 来自 external_id，
  // 实测形如 "japanhdv.com-6097"（站点域名 + 站点内 ID），拿它搜 Jackett
  // 只会得到无关结果（论坛反馈：「有 ID 时结果完全不相关，没有 ID 时反而准确」）。
  function looksLikeCode(v) {
    var s = String(v || "").trim();
    if (!s || s.length > 24) return false;
    if (/[\s.]/.test(s)) return false;                       // 空格或域名点 = 不是番号
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return false;   // uuid
    if (/^\d{6}[-_]\d{2,4}$/.test(s)) return true;            // 051424_001 类无码番号
    if (!/\d/.test(s)) return false;                          // 无数字 = slug / 标题
    // SSIS-001 / T28-123 / FC2-PPV-1234567 / 1pondo-123456
    return /^[A-Za-z0-9]{2,12}[-_](?:\d{2,7}|[A-Za-z]{2,4}[-_]\d{1,7})$/.test(s);
  }

  // 搜索词自动判定（用户 2026-11-05，论坛反馈实测）：三种形态各有胜率 ——
  //   番号：JAV 唯一稳定的键（日本标题搜不出东西）；
  //   日期+演员：western 种子文件名是 `Site YY MM DD Performer ...`，标题常常
  //     根本不在里面。实测 12 条 stashdb western 场景，标题搜命中 3 条，
  //     日期+演员搜命中 9 条，且结果条数更少（噪音更低）；
  //   标题：兜底（无日期、无演员可用的场景）。
  // 不做成设置项：分支由场景字段确定性推导，且同一次浏览里 JAV 与 western
  // 会混着出现，全局开关必然对其中一类有害。
  function queryPerformer(sc) {
    var list = ((sc && sc.performers) || []).map(function (p) {
      return p && p.performer ? p.performer : p;
    }).filter(function (p) { return p && p.name; });
    if (!list.length) return null;
    // 优先女/跨性别女性：western 种子文件名里基本只写她们。全男场景（gay
    // 片商）没有女演员时退到第一位 —— 只剩日期会搜出同一天的一堆无关条目。
    var want = list.filter(function (p) {
      var g = String(p.gender || "").toUpperCase();
      return g === "FEMALE" || g === "TRANSGENDER_FEMALE";
    });
    return want[0] || list[0];
  }

  // 两位年份的 YY MM DD：实测种子命名就是这种（`DogHouseDigital 26 11 04 ...`）。
  function queryDate(sc) {
    var raw = String((sc && (sc.release_date || sc.production_date)) || "").trim();
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
    if (!m) return null;
    return m[1].slice(2) + " " + m[2] + " " + m[3];
  }

  var SEARCH_KIND_LABEL = {
    code: function () { return tc("番号", "code"); },
    studio: function () { return tc("片商+演员", "studio + performer"); },
    date: function () { return tc("日期+演员", "date + performer"); },
    title: function () { return tc("标题", "title"); },
  };

  // 「片商+演员」：欧美种子名常写成 `[StudioName.com] Jane Doe - ...`，片商去掉
  // 空格与符号直接拼演员名，比日期+演员更少噪音（同一片商的条目一眼能认）。
  function queryStudioPerformer(sc) {
    var studio = String((sc && sc.studio && sc.studio.name) || "").replace(/[^A-Za-z0-9]/g, "");
    var pf = queryPerformer(sc);
    if (studio && pf && /[A-Za-z]/.test(pf.name)) return studio + " " + pf.name;
    return null;
  }

  // 返回 { q, kind }。kind 只用于告诉用户这词是怎么来的（自动判定是确定性的，
  // 用户看不到种子文件名，没法判得比这里更准 → 不给选项，只给可见性）。
  function searchQueryFor(sc) {
    var code = String((sc && sc.code) || "").trim();
    var title = String((sc && sc.title) || "").trim();
    var d = queryDate(sc);
    var pf = queryPerformer(sc);
    if (code && looksLikeCode(code)) return { q: code, kind: "code" };
    var sp = queryStudioPerformer(sc);
    if (sp) return { q: sp, kind: "studio" };
    // 名字得是拉丁文才拼日期词：JAV 场景的演员名常是汉字/假名，塞进
    // `26 11 05 北岡果林` 这种词只会白跑一次请求。
    if (d && pf && /[A-Za-z]/.test(pf.name)) return { q: d + " " + pf.name, kind: "date" };
    if (title) return { q: title, kind: "title" };
    return code ? { q: code, kind: "code" } : null;
  }

  // 备选词：日期+演员、标题。自动判定撞上「种子还没出」时换一次词再试；
  // 主词搜到结果时也列出来（结果不合意可以直接换，不用手打）。
  // 做成按钮而不自动重试 —— 搜索是同步 op，反代 60s 会切，翻倍请求不可控。
  function searchQueryAlts(sc) {
    var primary = searchQueryFor(sc);
    if (!primary) return [];
    var alts = [];
    var d = queryDate(sc), pf = queryPerformer(sc);
    if (d && pf && /[A-Za-z]/.test(pf.name)) alts.push({ q: d + " " + pf.name, kind: "date" });
    var title = String((sc && sc.title) || "").trim();
    if (title) alts.push({ q: title, kind: "title" });
    return alts.filter(function (a) { return a.q !== primary.q; });
  }

  function handleSearchResources(item, btn) {
    var sc = item.scene;
    var pick = searchQueryFor(sc);
    if (!pick) {
      // 这一步还没建搜索栏，提示条没有可落的位置（搜索区是空的、还在弹窗最下面）
      dpToast(tc("无法构建搜索词（无番号、日期或标题）",
        "Cannot build search query (no code, date or title)"),
        { duration: 6000, title: tc("无法构建搜索词", "Cannot build search query") });
      return;
    }

    var section = document.querySelector("[data-ssd-search]");
    if (!section) return;

    _searchSceneDate = String((sc && (sc.release_date || sc.production_date)) || "").slice(0, 10);
    _searchAlts = searchQueryAlts(sc);
    _searchCands = [pick].concat(_searchAlts);
    _searchBarCtx = { item: item, btn: btn };

    ensureSearchBar(section, item, btn, pick.q);

    // Second invocation uses the bar's current text (may be user-edited)
    var input = section.querySelector("[data-ssd-search-input]");
    var query = (input ? input.value : pick.q).trim() || pick.q;
    // 用户改过词就不再声称「按番号/日期+演员」，否则提示和实际不符
    var kind = searchKindOf(query);
    doSearchResources(section, item, btn, query, kind);
  }

  // 这次搜索词属于哪种自动判定形态；被用户改过则返回 ""（不贴标签）。
  function searchKindOf(q) {
    for (var i = 0; i < (_searchCands || []).length; i++) {
      if (_searchCands[i].q === q) return _searchCands[i].kind;
    }
    return "";
  }

  function ensureSearchBar(section, item, btn, defaultQuery) {
    if (section.querySelector("[data-ssd-search-bar]")) return;

    var bar = document.createElement("div");
    bar.className = "ssd-search-bar";
    bar.setAttribute("data-ssd-search-bar", "");

    var group = document.createElement("div");
    group.className = "clearable-input-group search-term-input";

    var input = document.createElement("input");
    input.type = "text";
    input.className = "clearable-text-field form-control";
    input.setAttribute("data-ssd-search-input", "");
    input.value = defaultQuery;
    input.placeholder = tc("番号 / 日期+演员 / 标题", "Code / date+performer / title");
    group.appendChild(input);

    // 这词是怎么来的（番号 / 日期+演员 / 标题）：自动判定不给开关，只给可见性，
    // 用户看到来源才敢改词。
    var chip = document.createElement("span");
    chip.className = "ssd-search-src";
    chip.setAttribute("data-ssd-search-src", "");
    group.appendChild(chip);

    var goBtn = document.createElement("button");
    goBtn.type = "button";
    goBtn.className = "ssd-dp-btn primary";
    // 搜索中由 doSearchResources 统一禁用（防连点排队发两次同步请求）
    goBtn.setAttribute("data-ssd-search-go", "");
    // 文案单独一层，和弹窗其他动作按钮同一套结构（图标不随状态被抹掉）
    goBtn.innerHTML = '<span class="ssd-dp-bico">' + ACT_FIND_SVG + "</span>";
    var goTx = document.createElement("span");
    goTx.className = "ssd-dp-btxt";
    goTx.textContent = tc("搜索", "Search");
    goBtn.appendChild(goTx);

    function submit() {
      var q = input.value.trim();
      if (!q) { input.focus(); return; }
      doSearchResources(section, item, btn, q, searchKindOf(q));
    }

    goBtn.onclick = submit;
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
    });

    bar.appendChild(group);
    bar.appendChild(goBtn);
    section.appendChild(bar);
  }

  // 滚动容器是 .ssd-modal-body，不是 .ssd-modal（后者 overflow:hidden，
  // scrollHeight 恒等于 clientHeight，滚它等于没滚）。
  function modalBody() {
    return document.querySelector(".ssd-modal .ssd-modal-body");
  }

  // 把节点推进可视区：已经在视野里就完全不动，不贴顶、也不是悬浮层 ——
  // 加载中那行就是搜索框下面一行普通文案（用户 2026-11-09：不要「贴到视口
  // 顶部」的效果），这里只在它落到视口外时滚最小的一段。
  // 不用 scrollIntoView：外层 modal 是 fixed，它会把整页一起滚，实测滚不到位
  // （2026-11-09 真机验证 loading 仍在视口外）；直接改滚动容器的 scrollTop。
  function revealIfNeeded(node) {
    var body = modalBody();
    if (!body || !node) return;
    var nb = node.getBoundingClientRect();
    var bb = body.getBoundingClientRect();
    if (nb.top >= bb.top && nb.bottom <= bb.bottom) return;
    var top = body.scrollTop;
    if (nb.bottom > bb.bottom) top += nb.bottom - bb.bottom + 12;
    else if (nb.top < bb.top) top -= bb.top - nb.top + 12;
    try { body.scrollTo({ top: top, behavior: "smooth" }); }
    catch (e) { body.scrollTop = top; }
  }

  // 结果渲染出来比那行「搜索中…」高一个数量级，滚动位置却还停在旧底部，
  // 视口会落在列表中间。这里把结果抬头对齐到可视区顶部。
  function scrollResultsToTop(section) {
    var body = modalBody();
    if (!body || !section) return;
    // 抬头紧跟结果列表，就在 renderSearchResults 里建好，直接量它
    var anchor = section.querySelector(".ssd-search-header");
    if (!anchor) return;
    var delta = anchor.getBoundingClientRect().top - body.getBoundingClientRect().top;
    var top = body.scrollTop + delta - 8;
    try { body.scrollTo({ top: top, behavior: "smooth" }); }
    catch (e) { body.scrollTop = top; }
  }

  // 结果盒统一入口：调用方可能传外层 [data-ssd-search]（动作按钮），也可能直接
  // 传结果盒（备选按钮回调）—— 两种都要归一到同一个节点，否则「换个搜索词再试」
  // 这类行会挂到不同的父节点上，清不干净、越攒越多。
  function searchBox(node) {
    if (!node) return null;
    if (node.hasAttribute("data-ssd-search-results")) return node;
    var box = node.querySelector("[data-ssd-search-results]");
    if (!box) {
      box = document.createElement("div");
      box.setAttribute("data-ssd-search-results", "");
      node.appendChild(box);
    }
    return box;
  }

  function doSearchResources(section, item, btn, query, kind) {
    if (!query || _searchBusy) return;
    var box = searchBox(section);
    if (!box) return;
    // 结果盒一定在搜索区里（searchBox 只在区里建）—— 直接取，不再两级退回
    var outer = box.closest("[data-ssd-search]");

    // 搜索来源标签：让用户知道这词是按番号 / 日期+演员 / 标题生成的。
    // kind 为空（用户自己改过的词）就清空，不假装知道。
    var chip = outer.querySelector("[data-ssd-search-src]");
    if (chip) {
      var lbl = kind && SEARCH_KIND_LABEL[kind] ? SEARCH_KIND_LABEL[kind]() : "";
      chip.textContent = lbl ? tc("按" + lbl, lbl) : "";
      chip.setAttribute("data-kind", kind || "");
      chip.title = query;
    }

    // 输入框与实际下发的词保持一致：点备选按钮也走这里（以前在按钮回调里填，
    // 万一被 busy 挡掉，输入框会留下一个根本没搜过的词）
    var input = outer.querySelector("[data-ssd-search-input]");
    if (input && input.value !== query) input.value = query;

    // 备选行现在住在结果盒里（清 box 就没了），这句只是防御：万一以后又有谁
    // 把它挂到外层，也不会重新攒成一片。
    var stale = outer.querySelectorAll(".ssd-search-alts");
    for (var i = 0; i < stale.length; i++) stale[i].remove();

    box.innerHTML = "";

    _searchBusy = true;
    var go = outer.querySelector("[data-ssd-search-go]");
    if (go) go.disabled = true;
    if (btn) {
      btn.disabled = true;
      setActLabel(btn, tc("搜索中...", "Searching..."));
    }
    var loading = document.createElement("div");
    loading.className = "ssd-search-loading";
    loading.textContent = tc("正在通过 Jackett 搜索: ", "Searching via Jackett: ") + query;
    box.appendChild(loading);
    revealIfNeeded(loading);

    function done() {
      _searchBusy = false;
      if (go) go.disabled = false;
      if (btn) {
        btn.disabled = false;
        setActLabel(btn, tc("找资源", "Find"));
      }
    }

    runPluginOp({ mode: "search", query: query }).then(function (result) {
      done();
      // 后端 do_search 一定回 query（同一份插件包里，不存在版本对不上的后端），
      // 抬头排序直接用它
      renderSearchResults(box, result || {});
    }).catch(function (e) {
      console.error("[SSD] search error:", e);
      done();
      box.innerHTML = "";
      var err = document.createElement("div");
      err.className = "ssd-search-error";
      err.textContent = tc("搜索失败: ", "Search failed: ") + (e.message || String(e));
      box.appendChild(err);
    });
  }

  // ─── 结果通道：runPluginOperation ────────────────────────────────────────
  // 插件 stdout 输出一条 {"output": ...}，Stash 把它原样当作这个 mutation 的
  // 返回值。通道要会话，没有 query{logs} 的 30 条窗口，也没有 64KB 单行截断，
  // 同步返回，不需要轮询 job。
  // （也试过写文件走 assets 静态路由，但那个目录匿名可列可读，搜索结果会公开。）
  // 代价是请求会挂住整个 Jackett 搜索时长，最长到后端 jackettTimeout。
  function runPluginOp(args) {
    // 后端要按界面语言出文案（isZh 读的是 Stash 的语言设置），统一在这里带上
    // lang，省得每个调用点各传一次。浅拷贝：不污染调用方传进来的对象。
    var a = {};
    var src = args || {};
    Object.keys(src).forEach(function (k) { a[k] = src[k]; });
    a.lang = isZh() ? "zh" : "en";
    return callGQL(
      "mutation($id:ID!,$a:Map!){runPluginOperation(plugin_id:$id,args:$a)}",
      { id: PLUGIN_ID, a: a }
    ).then(function (r) { return r && r.runPluginOperation; })
      .catch(function (e) { throw new Error(gqlErrorMessage(e)); });
  }

  // callGQL 把 GraphQL errors 数组整个 JSON.stringify 后抛出，直接显示会是一坨
  // `[{"message":"..."}]`。插件 operation 的错误本来就是一句话，取出来即用。
  function gqlErrorMessage(e) {
    var raw = String((e && e.message) || e || "");
    var msg = raw;
    try {
      var arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length && arr[0] && arr[0].message) msg = arr[0].message;
    } catch (_) { /* 不是 JSON，原样返回 */ }
    return humanizePluginError(msg);
  }

  // 后端跑不起来时 Stash 抛的是 Go 的原始 exec 报错（`error running plugin:
  // exec: "python": executable file not found in $PATH`）。官方 Docker 镜像不带
  // python3，用户看到这行只能猜。这里翻成能照做的说法，其余错误原样透出。
  function humanizePluginError(msg) {
    var s = String(msg || "");
    if (/executable file not found|no such file or directory/i.test(s) && /python/i.test(s)) {
      return tc(
        "插件后端没启动：系统里找不到 Python 3。官方 Docker 镜像不含 python3，需要在容器里装（apk add python3 / apt-get install python3），见 README「Docker / Linux 部署」",
        "Plugin backend did not start: no Python 3 found. The official Docker image ships without python3 — install it inside the container (apk add python3 / apt-get install python3)."
      );
    }
    if (/^error running plugin: exit status \d+/.test(s) || /exit status \d+/.test(s)) {
      return tc(
        "插件后端出错，原因见 Stash 日志（搜 stashDiscover 的 stderr）",
        "Plugin backend exited with an error — see the plugin stderr in the Stash log"
      ) + "：" + s;
    }
    return s;
  }

  // ── 搜索结果按标题匹配度排序（用户 2026-10-30 / 论坛反馈）──────────────
  // Jackett 的 q 是自由文本，索引器普遍按词 OR 匹配；TPDB 没有番号可用，只能
  // 把整条英文标题扔过去，于是只沾一个词的条目也全量返回 —— 用户看到的就是
  // 「亚洲结果异常多」。这里在本地算「标题命中了 query 的百分之多少的词」重排，
  // 低匹配的收进折叠区。纯字符串计算、不发请求，对任何索引器都成立；也想改
  // BRAND_MAP 顺序来调优是不可能的，那张表只做 host → 显示名的映射。
  var SEARCH_STOPWORDS = {
    the: 1, a: 1, an: 1, and: 1, or: 1, of: 1, in: 1, on: 1, at: 1, to: 1,
    for: 1, with: 1, by: 1, from: 1, is: 1, it: 1, as: 1, be: 1, vol: 1,
    part: 1, full: 1,
  };

  // 用显式字符范围而不是 \p{L}：后者要 u 标志，老浏览器在**解析期**就抛
  // SyntaxError，整个插件脚本连加载都过不去。
  function normSearchText(s) {
    return String(s || "").toLowerCase()
      .replace(/[^a-z0-9\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function searchQueryTokens(q) {
    var parts = normSearchText(q).split(" ");
    return parts.filter(function (w) { return w.length >= 2 && !SEARCH_STOPWORDS[w]; });
  }

  // 整串命中直接满分：番号搜索（SSIS-001）走这条，标题里带着编号就算对得上。
  function titleMatchScore(qNorm, qTokens, title) {
    var t = normSearchText(title);
    if (!t) return 0;
    if (qNorm && t.indexOf(qNorm) !== -1) return 1;
    if (!qTokens.length) return 0;
    var hit = 0;
    for (var i = 0; i < qTokens.length; i++) {
      if (t.indexOf(qTokens[i]) !== -1) hit++;
    }
    return hit / qTokens.length;
  }

  // Best match 也认场景自身的发行日期，不管这次搜索词是什么：接受
  // 26.09.28 / 2026-09-28 / 28.09.2026 / 28.09.26，前后各放一天（部分 tracker 差一天）。
  var _searchSceneDate = "";
  function sceneDateForms(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    if (!m) return [];
    var base = Date.UTC(+m[1], +m[2] - 1, +m[3]), out = [];
    [-1, 0, 1].forEach(function (off) {
      var d = new Date(base + off * 86400000);
      var y = String(d.getUTCFullYear()), mo = ("0" + (d.getUTCMonth() + 1)).slice(-2), da = ("0" + d.getUTCDate()).slice(-2);
      out.push(y.slice(2) + " " + mo + " " + da, y + " " + mo + " " + da, da + " " + mo + " " + y, da + " " + mo + " " + y.slice(2));
    });
    return out;
  }
  var ANY_DATE_RX = /(^| )((19|20)\d{2} [01]\d [0-3]\d|[0-3]\d [01]\d (19|20)\d{2}|\d{2} [01]\d [0-3]\d)( |$)/;

  function rankSearchResults(list, query) {
    var dateForms = sceneDateForms(_searchSceneDate);
    var qNorm = normSearchText(query);
    var qTokens = searchQueryTokens(query);
    // 日期三元组单独看：token 命中不看顺序，`26 04 11 Millie Morgan` 与正确的
    // `26 11 04 Millie Morgan` 会打成同分（实测这两条并列在结果里）。三元组
    // 相邻出现才算真命中，命中加权、不命中打折 —— 名对日期错的那条就会落到后面。
    var qDate = /^\d{2} \d{2} \d{2}( |$)/.test(qNorm) ? qNorm.slice(0, 8) : "";
    var scored = (list || []).map(function (res, i) {
      var base = titleMatchScore(qNorm, qTokens, res && res.title);
      var score = base;
      if (qDate && base > 0) {
        var tn = " " + normSearchText(res && res.title) + " ";
        score = tn.indexOf(" " + qDate + " ") !== -1 ? Math.min(1, base + 0.34) : base * 0.85;
      } else if (dateForms.length && base > 0) {
        // 词里没有日期，但标题上的日期就是这部片的发行日 → 更像同一部
        var tn2 = " " + normSearchText(res && res.title) + " ";
        var hitDate = dateForms.some(function (f) { return tn2.indexOf(" " + f + " ") !== -1; });
        if (hitDate) score = Math.min(1, base + 0.34);
        else if (ANY_DATE_RX.test(tn2.trim())) score = base * 0.6;   // 带日期但不是这天
      }
      return { res: res, i: i, score: score };
    });
    // 一条都没命中，说明词表对不上（例如中文整句标题）——排序和折叠都失效，
    // 原样返回，别假装筛过
    var anyHit = scored.some(function (s) { return s.score > 0; });
    if (!anyHit) return { primary: (list || []).slice(), low: [] };

    // 同分保持后端原顺序（Array#sort 稳定），免得每次刷新结果跳来跳去
    scored.sort(function (a, b) { return (b.score - a.score) || (a.i - b.i); });

    var fold = scored.length >= 8; // 结果本来就少就别藏，藏了像「没搜到」
    var primary = [];
    var low = [];
    scored.forEach(function (s) {
      if (fold && s.score < 0.5) low.push(s.res); else primary.push(s.res);
    });
    // 主列表至少留 3 条（且不少于总数的两成）：只剩 1 条全命中时全折叠，
    // 用户会以为搜索坏了。补进来的是低匹配里分数最高的那几条。
    var minPrimary = Math.max(3, Math.ceil(scored.length * 0.2));
    while (primary.length < minPrimary && low.length) primary.push(low.shift());
    return { primary: primary, low: low };
  }

  // 一键换词：自动判定可能恰好撞上「种子还没出」，换一种形态（片商+演员 /
  // 日期+演员 / 标题）经常能搜到。搜到结果时也列出来 —— 结果不合意可以直接换，
  // 不用手打。只给按钮、不自动重试 —— 搜索是同步 op，反代 60s 会切，翻倍请求
  // 不可控，而且用户往往想自己看看词。
  // section 是结果盒：调用方传进来，不再读全局 —— 混用容器就是「多行备选」
  // 的源头（用户 2026-11-09）。
  function renderSearchAlts(section) {
    var ctx = _searchBarCtx;
    if (!section || !ctx) return;
    // 幂等：同一份结果只留一行
    var old = section.querySelector(".ssd-search-alts");
    if (old) old.remove();
    var rest = (_searchCands || []).filter(function (c) { return c.q && c.q !== _searchCurQuery; });
    if (!rest.length) return;
    var row = document.createElement("div");
    row.className = "ssd-search-alts";
    row.appendChild(document.createTextNode(tc("换个搜索词再试：", "Try another query: ")));
    rest.forEach(function (alt) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "ssd-dp-btn ghost sm";
      b.textContent = SEARCH_KIND_LABEL[alt.kind] ? SEARCH_KIND_LABEL[alt.kind]() : alt.kind;
      b.title = alt.q;
      b.onclick = function () {
        doSearchResources(section, ctx.item, ctx.btn, alt.q, alt.kind);
      };
      row.appendChild(b);
    });
    section.appendChild(row);
  }

  function renderSearchResults(section, result) {
    section.innerHTML = "";
    var raw = result.results || [];
    _searchCurQuery = String(result.query || "");
    var ranked = rankSearchResults(raw, _searchCurQuery);
    _searchResults = ranked.primary;
    _searchLow = ranked.low;
    _searchPage = 1;

    var header = document.createElement("div");
    header.className = "ssd-search-header";
    header.textContent = tc("搜索结果 (", "Search Results (") + (result.count || 0) + ")";
    section.appendChild(header);

    // 后端只下发前 SEARCH_RESULT_LIMIT 条：抬头报总数、列表却更短时说清楚，
    // 否则就是"日志说 230 条，插件里只有几条"（论坛反馈）
    if (result.truncated) {
      var shown = raw.length;
      var hint = document.createElement("div");
      hint.className = "ssd-search-truncated";
      hint.textContent = tc(
        "共 " + (result.count || 0) + " 条，仅显示前 " + shown + " 条，加番号或关键词可缩小范围",
        (result.count || 0) + " results — showing the first " + shown +
          ", refine the query to narrow it down");
      section.appendChild(hint);
    }

    if (_searchResults.length === 0) {
      var empty = document.createElement("div");
      empty.className = "ssd-search-empty";
      empty.textContent = tc("未找到资源", "No resources found");
      section.appendChild(empty);
      renderSearchAlts(section);
      return;
    }

    // 低匹配结果不删只折叠：用户可能是拿标题里没写的一个词在搜，全藏起来
    // 就变成「明明日志有 200 条，插件里只有 3 条」
    if (_searchLow.length) {
      var lowBar = document.createElement("div");
      lowBar.className = "ssd-search-truncated ssd-search-lowmatch";
      lowBar.appendChild(document.createTextNode(
        tc("另有 " + _searchLow.length + " 条标题匹配度低的结果（已按匹配度排序）",
          "Plus " + _searchLow.length + " results with a weak title match (sorted by match)")));
      var lowBtn = document.createElement("button");
      lowBtn.type = "button";
      lowBtn.className = "ssd-dp-btn ghost sm";
      lowBtn.textContent = tc("显示", "Show");
      lowBtn.onclick = function () {
        _searchResults = _searchResults.concat(_searchLow);
        _searchLow = [];
        _searchPage = 1;
        lowBar.remove();
        renderSearchPage(section);
      };
      lowBar.appendChild(lowBtn);
      section.appendChild(lowBar);
    }

    renderSearchAlts(section);
    renderSearchPage(section);
  }

  function renderSearchPage(section) {
    // Remove existing list + pager (keep header)
    var oldList = section.querySelector(".ssd-search-list");
    if (oldList) oldList.remove();
    var oldPager = section.querySelector(".ssd-search-pager");
    if (oldPager) oldPager.remove();

    var start = (_searchPage - 1) * _searchPerPage;
    var pageItems = _searchResults.slice(start, start + _searchPerPage);

    var list = document.createElement("div");
    list.className = "ssd-search-list";
    pageItems.forEach(function (res) { list.appendChild(buildSearchResultItem(res)); });
    section.appendChild(list);

    // Pagination controls
    var totalPages = Math.ceil(_searchResults.length / _searchPerPage);
    if (totalPages > 1) {
      var pager = document.createElement("div");
      pager.className = "ssd-search-pager";

      var prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "ssd-dp-btn ghost sm";
      prevBtn.textContent = "← " + tc("上一页", "Prev");
      prevBtn.disabled = _searchPage <= 1;
      prevBtn.onclick = function () {
        _searchPage--;
        renderSearchPage(section);
      };
      pager.appendChild(prevBtn);

      var pageInfo = document.createElement("span");
      pageInfo.className = "ssd-count-info";
      pageInfo.textContent = tc("第 " + _searchPage + " / " + totalPages + " 页",
        "Page " + _searchPage + " of " + totalPages);
      pager.appendChild(pageInfo);

      var nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "ssd-dp-btn ghost sm";
      nextBtn.textContent = tc("下一页", "Next") + " →";
      nextBtn.disabled = _searchPage >= totalPages;
      nextBtn.onclick = function () {
        _searchPage++;
        renderSearchPage(section);
      };
      pager.appendChild(nextBtn);

      section.appendChild(pager);
    }

    scrollResultsToTop(section);
  }

  function buildSearchResultItem(res) {
    var row = document.createElement("div");
    row.className = "ssd-search-item";

    var info = document.createElement("div");
    info.className = "ssd-search-item-info";
    var title = document.createElement("div");
    title.className = "ssd-search-item-title";
    title.textContent = res.title || tc("无标题", "Untitled");
    title.title = res.title || "";
    info.appendChild(title);
    var meta = document.createElement("div");
    meta.className = "ssd-search-item-meta";
    // 来源索引器（Jackett 聚合结果里的出处）。后端老版本没有 indexer，
    // 退回 tracker 属性；两者都没有就不留空壳节点。
    var srcName = res.indexer || res.tracker || "";
    if (srcName) {
      var src = document.createElement("span");
      src.className = "ssd-search-item-indexer";
      src.textContent = srcName;
      src.title = srcName;
      meta.appendChild(src);
    }
    var metaParts = [];
    if (res.size_human) metaParts.push(res.size_human);
    if (res.seeders >= 0) metaParts.push(tc("种子", "S") + ": " + res.seeders);
    if (res.leechers >= 0) metaParts.push(tc("下载", "L") + ": " + res.leechers);
    meta.appendChild(document.createTextNode(metaParts.join(" · ")));
    info.appendChild(meta);
    row.appendChild(info);

    var actions = document.createElement("div");
    actions.className = "ssd-search-item-actions";

    if (res.magnet) {
      var copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "ssd-dp-btn ghost sm";
      copyBtn.textContent = tc("复制磁力", "Copy Magnet");
      copyBtn.onclick = function () {
        var flashOk = function () {
          copyBtn.textContent = tc("已复制 ✓", "Copied ✓");
          copyBtn.classList.add("ok");
          setTimeout(function () {
            copyBtn.textContent = tc("复制磁力", "Copy Magnet");
            copyBtn.classList.remove("ok");
          }, 2000);
        };
        copyText(res.magnet).then(flashOk, function () {
          dpToast(tc("复制失败：请手动选中磁力链接复制", "Copy failed — select the magnet link and copy it manually"));
        });
      };
      actions.appendChild(copyBtn);
    } else if (res.link) {
      var openLinkBtn = document.createElement("a");
      openLinkBtn.href = res.link;
      openLinkBtn.target = "_blank";
      openLinkBtn.rel = "noopener noreferrer";
      openLinkBtn.className = "ssd-dp-btn ghost sm";
      openLinkBtn.textContent = tc("打开链接", "Open Link");
      actions.appendChild(openLinkBtn);
    }

    if (res.magnet || res.link) {
      var pushBtn = document.createElement("button");
      pushBtn.type = "button";
      pushBtn.className = "ssd-dp-btn tonal sm";
      pushBtn.textContent = tc("推送下载", "Push to DL");
      pushBtn.onclick = function () {
        pushBtn.disabled = true;
        pushBtn.textContent = tc("推送中...", "Pushing...");
        // link 是 .torrent 下载地址：后端优先传种子本体，磁力只作兜底
        runPluginOp({
          mode: "push_download",
          magnet: res.magnet || "",
          link: res.link || "",
        }).then(function (out) {
          if (out && out.duplicate) {
            pushBtn.textContent = tc("已在下载器", "Already queued");
            showModalNotice(out.message || tc("同一种子已在下载器中", "The same torrent is already in the downloader"), "info");
          } else {
            pushBtn.textContent = tc("已推送 ✓", "Pushed ✓");
          }
          pushBtn.classList.add("ok");
          setTimeout(function () {
            pushBtn.disabled = false;
            pushBtn.textContent = tc("推送下载", "Push to DL");
            pushBtn.classList.remove("ok");
          }, 2500);
        }).catch(function (e) {
          pushBtn.disabled = false;
          pushBtn.textContent = tc("推送失败", "Failed");
          pushBtn.classList.add("err");
          showModalNotice(tc("推送失败: ", "Push failed: ") + (e.message || String(e)), "error");
          setTimeout(function () {
            pushBtn.textContent = tc("推送下载", "Push to DL");
            pushBtn.classList.remove("err");
          }, 3000);
        });
      };
      actions.appendChild(pushBtn);
    }

    row.appendChild(actions);
    return row;
  }

  // 弹窗内的提示条只存在于「找资源」区里，找资源 / 推送下载这类就地反馈用它。
  function showModalNotice(text, type) {
    var host = noticeHost();
    if (!host) return;
    var notice = document.createElement("div");
    notice.className = "ssd-notice ssd-notice-" + (type || "info");
    notice.textContent = text;
    host.insertBefore(notice, host.firstChild);
    setTimeout(function () { notice.remove(); }, 5000);
  }

  // ─── Observers / init ─────────────────────────────────────────────────────

  var _observerTimer = null;

  function setupObservers() {
    // React 挂载点。没有它说明 React 没起来，也就没有可观察的东西。
    var target = document.querySelector("#root");
    if (target) {
      var observer = new MutationObserver(function () {
        if (!isPerformerPage() && !isStudioPage()) { _tabInjected = false; _tabPerformerId = null; return; }
        // 这里是 throttle，不是 debounce（用户 2026-11-30）。原来每次 mutation
        // 都 clearTimeout 重排 200ms，可详情页的 mutation 非常密（卡片图片、
        // 悬停预览、时间刷新），那 200ms 永远等不到安静期 —— tab 被 React 冲掉
        // 之后就再也不会被补回来，只能靠点别的 tab 触发 onUrlChange 兜住。
        // 改成「已经排过一次就不再重排」，保证一串 mutation 之后必然有一次检查。
        if (_observerTimer) return;
        _observerTimer = setTimeout(function () {
          _observerTimer = null;
          ensureTabInjected();
        }, 200);
      });
      observer.observe(target, { childList: true, subtree: true });
    }

    var origPush = history.pushState;
    var origReplace = history.replaceState;
    history.pushState = function () { origPush.apply(this, arguments); onUrlChange(); };
    history.replaceState = function () { origReplace.apply(this, arguments); onUrlChange(); };
    window.addEventListener("popstate", onUrlChange);
  }

  // Drop everything tied to the previous performer (including the edit-panel poll
  // and the one-off "unlimited time" flag), so a new performer starts clean.
  function resetPerformerState() {
    // 清空前先留一份快照：回到同一位时 10 分钟内直接复用上次结果
    saveTabSnapshot();
    stopEditWatch();
    _state.performerId = null;
    _state.entityType = "performer";
    _state.cachedMissing = [];
    _state.loadError = "";
    _state.errorKind = "";
    _state.viewState = "";
    _state.loadInitiated = false;
    _state.boxStatus = {};
    _state.boxFailed = {};
    _state.boxFetched = {};
    _state.droppedByWindow = 0;
    _state.droppedByMeta = 0;
    _state.windowRelaxed = false;
    _state.preferredFallback = false;
    _state.preferredBoxLabel = "";
    _state.queryBoxes = [];
    _state.allBoxes = [];
    _state.performerStashIds = [];
    _state.editWatching = false;
    _state.editWatchMissing = false;
    _state.findOpen = false;
    _state.findState = "idle";
    _state.findResults = [];
    _state.findFailures = [];
    _state.findMessage = "";
    _state.findTerm = "";
    _state.findExpandedKey = "";
    _state.findImageIdx = 0;
    _state.findBusyKey = "";
    _state.findRowMsg = {};
    // Dropped too, otherwise the lookup input would pre-fill with the previous
    // performer's name until the new one finishes loading
    _state.performerName = "";
    _state.searchQuery = "";
    // 标签筛选跟着搜索框一起复位：它是「看这个人」的本地筛选，换个人留着
    // 会让新页面一进来就是空列表，而且看不出是被什么筛掉的
    _state.tagRules = tfNewRules();
    _state.tagUi = tfNewUi();
    // 「发行时间」也复位：它是给这一位挑片的窗口，留着会把下一位收进空屏
    _state.rangeKey = "";
    _state.rangeSince = "";
    // K4 的「带标签问源站」也跟着复位：标签 id 词典（_tagIdCache）跨演员复用，
    // 但「这一轮问的是什么」属于这一位
    clearTimeout(_tagReloadTimer);
    _state.tagLoadSig = "";
    _state.tagUniverse = [];
    _state.boxTagMissing = {};
  }

  function onUrlChange() {
    if (!isPerformerPage() && !isStudioPage()) {
      _tabInjected = false; _tabPerformerId = null;
      resetPerformerState();
      return;
    }
    var pid = isStudioPage() ? getStudioIdFromUrl() : getPerformerIdFromUrl();
    if (pid && pid !== _state.performerId) {
      resetPerformerState();
      _state.performerId = pid;
      _tabInjected = false;
    }
    setTimeout(ensureTabInjected, 300);
    setTimeout(ensureTabInjected, 800);
  }

  // ─── Shared API for the discover-page module ─────────────────────────────
  // discover.js (the "发现" nav page) is a SEPARATE file loaded on demand via
  // the enableDiscoverPage setting — see maybeLoadDiscover below. Everything
  // it needs from this closure is exported here once; when the switch is off
  // the module never loads and this object is simply never read.
  // ─── 忽略记录（§3）：全局键 SSD:dp:ignore.v2 ────────────────────────────
  // 必须是全局键（不带 host 前缀）：cacheInvalidate(host) 在刷新按钮 / 切源时
  // 删的是 "SSD:dp:<host>:" 前缀的全部键，带 host 前缀的记录一点刷新就没了。
  // 落盘结构（v3，2026-12-10）：只存**判断用的 id 集**，不存快照 ——
  //   { v: 3, rev, trimmed, eps: { "<endpoint>": { s: ["<sceneId>", …],
  //                                               p: ["<stashId>", …] } } }
  // v2 是「按源分组的快照表」：1 万 + 1 万约 4.7MB，本地根本装不下，
  // 只能装最近一段 ⇒ 每次开页都得向服务器拉整份。改成 id 集后约 400KB，
  // 标题 / 封面等展示字段改由管理页按块向服务端取（meta_query，一次 96 行）。
  // 内存里仍是扁平的 "endpoint:id" → 1（filterPipeline / 补全按 truthy 查），
  // 只在读盘后摊平、写盘前分组 —— 调用方零改动。
  var DP_IGNORE_KEY = "SSD:dp:ignore.v3";
  var DP_IGNORE_KEY_V2 = "SSD:dp:ignore.v2";   // 只读兼容：读到摊平成 id 集，写盘成功即删
  var DP_IGNORE_KEY_V1 = "SSD:dp:ignore.v1";   // 更早的扁平快照，同上
  // 条数口径（2026-12-10 定稿）：场景 / 演员各自 10000 条，权威副本是 data 目录里的
  // meta-ignore.json（满额约 4.7MB，8MB 的 META_MAX_BYTES 只是护栏）。
  // 前端不再持有这个常量：淘汰谁由服务端按 at 裁决，它把被淘汰的键回传
  // （droppedKeys），这里照着从 id 集删掉 —— 本地没有 at，排不出新旧。
  // 整表写（导入 / 恢复全部）按字节切批：反代默认 1MB body，300KB 留三倍余量。
  var IGN_BATCH_BYTES = 300000;
  var IGN_BULK_PUT_BYTES = 900000;  // 仅迁移期：整包 put 的上限护栏
  var IGNORE_SNAPSHOT_P = 4;       // 场景快照只留前 4 位演员名（管理页搜索用）
  var IGNORE_SNAPSHOT_A = 12;      // 演员快照只留前 12 个别名（同上）
  // 超出上面两个上限时，额外记一个总数（pn / an），管理页据此在末尾挂「+N」徽章 ——
  // 只存名字不存总数的话，用户根本看不出被截掉了多少（用户 2026-11-07）
  var _ignoreMemo = null;

  function ignoreKey(endpoint, id) {
    return String(endpoint || "").toLowerCase() + ":" + String(id || "").toLowerCase();
  }

  // 快照字段长度上限（用户 2026-10-30 第九轮审计）：存进来的是「管理页显示 + 搜索」
  // 用的短文本，卡片上本来就会省略号截断，多出来的只有配额成本。URL 不截 ——
  // 截断等于断链，而且卡片 onerror 兜不住「半个 URL」。
  var IGN_TEXT_CAP = { title: 200, studio: 80, code: 40, date: 20, name: 120, alias: 60 };
  function ignClip(v, n) {
    var s = String(v == null ? "" : v).trim();
    return s.length > n ? s.slice(0, n) : s;
  }
  function ignClipList(arr, n, cap) {
    if (!arr || !arr.length) return null;
    return arr.slice(0, n).map(function (x) { return ignClip(x, cap); })
      .filter(function (x) { return !!x; });
  }

  // 键从**最后一个**冒号切：endpoint 自带 "https://" 的冒号
  function ignSplitKey(k) {
    var cut = String(k).lastIndexOf(":");
    return cut > 0 ? [String(k).slice(0, cut), String(k).slice(cut + 1)] : ["", String(k)];
  }
  // 落盘 v3 的 eps（{ep:{s:[],p:[]}}）→ 内存扁平 "endpoint:id" → 1
  function ignFlatEps(eps, slot, bag) {
    Object.keys(eps || {}).forEach(function (ep) {
      var g = eps[ep];
      var arr = g && g[slot];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (id) { if (id) bag[ep + ":" + id] = 1; });
    });
  }
  // 网络 ids（{scenes:{ep:[sid]}, performers:{ep:[sid]}}）→ 内存扁平
  function ignFlatIdMap(map, bag) {
    Object.keys(map || {}).forEach(function (ep) {
      var arr = map[ep];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (id) { if (id) bag[ep + ":" + id] = 1; });
    });
  }
  // v2 的分源快照 {ep:{scenes:{id:rec}, performers:{id:rec}}} → 只取键。
  // 注意 v2 的层级是 eps → endpoint → 类型，不是 eps.scenes（2026-12-10 修：
  // 旧写法读 eps.scenes 恒为 undefined，升级时会把整份旧名单读成空）
  function ignFlatGrouped(grouped, slot, bag) {
    Object.keys(grouped || {}).forEach(function (ep) {
      var g = grouped[ep];
      var m = g && g[slot];
      if (!m || typeof m !== "object") return;
      Object.keys(m).forEach(function (id) { if (id) bag[ep + ":" + id] = 1; });
    });
  }
  function ignParseLocal(raw) {
    var st = { scenes: {}, performers: {}, trimmed: 0, rev: 0 };
    if (!raw) return st;
    var o = JSON.parse(raw);
    if (!o || typeof o !== "object") return st;
    var eps = o.eps && typeof o.eps === "object" ? o.eps : null;
    if (eps && Number(o.v) === 3) {                      // v3：id 集（唯一可写形态）
      ignFlatEps(eps, "s", st.scenes);
      ignFlatEps(eps, "p", st.performers);
    } else if (eps) {                                     // v2：分源分组的快照 {ep:{scenes,performers}}
      ignFlatGrouped(eps, "scenes", st.scenes);
      ignFlatGrouped(eps, "performers", st.performers);
    } else {                                              // v1：扁平快照
      Object.keys(o.scenes || {}).forEach(function (k) { st.scenes[k] = 1; });
      Object.keys(o.performers || {}).forEach(function (k) { st.performers[k] = 1; });
    }
    if (typeof o.trimmed === "number" && o.trimmed > 0) st.trimmed = o.trimmed;
    if (typeof o.rev === "number" && o.rev > 0) st.rev = o.rev;
    return st;
  }
  // 内存扁平 → 落盘 eps（按源分组，同源的两类共用一个对象）
  function ignBuildEps(flat, slot, eps) {
    Object.keys(flat || {}).forEach(function (k) {
      var pair = ignSplitKey(k);
      if (!pair[0] || !pair[1]) return;
      var g = eps[pair[0]] || (eps[pair[0]] = {});
      (g[slot] || (g[slot] = [])).push(pair[1]);
    });
    return eps;
  }
  function ignSerialize(st) {
    var eps = {};
    ignBuildEps(st && st.scenes, "s", eps);
    ignBuildEps(st && st.performers, "p", eps);
    return JSON.stringify({
      v: 3,
      rev: (st && st.rev) || 0,
      trimmed: (st && st.trimmed) || 0,
      eps: eps,
    });
  }
  // 一次 JSON.parse 转成两个普通对象（键即 Map 键），filterPipeline / 导航轮询 /
  // 演员页 tab 共用同一份内存副本 —— 不做每场景一次 localStorage.getItem（原 T2）
  function ignoreStore() {
    if (_ignoreMemo) return _ignoreMemo;
    var st = { scenes: {}, performers: {}, trimmed: 0, rev: 0 };
    var v3 = null, v2 = null, v1 = null;
    try {
      v3 = localStorage.getItem(DP_IGNORE_KEY);
      v2 = localStorage.getItem(DP_IGNORE_KEY_V2);
      v1 = localStorage.getItem(DP_IGNORE_KEY_V1);
    } catch (_) {}
    try {
      st = ignParseLocal(v3 || v2 || v1);
    } catch (e) {
      // 坏数据（升级过程中被掐断会留半份）：退回旧键读；都坏才按空集跑，
      // 不让一条坏数据把忽略功能整体搞挂（下次写入时整体覆盖）
      try { st = ignParseLocal(v2 || v1); } catch (_) { st = { scenes: {}, performers: {}, trimmed: 0, rev: 0 }; }
      console.warn("[SSD] ignore store unreadable:", (e && e.message) || e);
    }
    _ignoreMemo = st;
    return st;
  }

  // 条数上限（§3.2）：场景 / 演员各自 1 万。**淘汰不在本地做** ——
  // 本地只有 id 集，没有 at，排不出谁最旧。裁决交给服务端（它按 at 淘汰），
  // 它把被淘汰的键放在 droppedKeys 回传，收尾处照着从 id 集删掉并累计 trimmed
  // （见 ignorePersistNow）。这样「本地删了但服务端还留着」和「服务端删了本地
  // 还藏着」两种偏差都不会积累。

  // 写本地 id 集（整份，满额约 400KB）。写失败不拦功能：内存那份仍是准的，
  // 下次写入再试；真正丢不掉的是服务端那份。
  function ignSaveLocal() {
    var st = ignoreStore();
    st.rev = _dpMetaRev.ignore || st.rev || 0;
    var wrote = false;
    try {
      localStorage.setItem(DP_IGNORE_KEY, ignSerialize(st));
      wrote = true;
      try {
        localStorage.removeItem(DP_IGNORE_KEY_V2);
        localStorage.removeItem(DP_IGNORE_KEY_V1);
      } catch (_) {}
    } catch (e) { /* 配额满：内存仍是准的 */ }
    return wrote;
  }
  // 迁移窗口：v2/v1 的快照表只在这时读一次，供「服务器为空 → 上传本机旧数据」用。
  // 迁完就丢，之后本地只有 id，putAll 不再有数据可推（新键的服务器一定已有记录）。
  var _ignLegacy = null;
  function ignMigrate() {
    var raw = null;
    try {
      raw = localStorage.getItem(DP_IGNORE_KEY_V2) || localStorage.getItem(DP_IGNORE_KEY_V1);
    } catch (_) {}
    if (!raw) return false;
    try {
      var o = JSON.parse(raw);
      var recs = { scenes: {}, performers: {} };
      if (o && o.eps && Number(o.v) === 2) {
        // 层级是 eps → endpoint → 类型（2026-12-10 修：旧写法读 o.eps.scenes 恒空）
        ["scenes", "performers"].forEach(function (slot) {
          Object.keys(o.eps).forEach(function (ep) {
            var g = o.eps[ep] || {};
            var m = g[slot];
            if (!m || typeof m !== "object") return;
            Object.keys(m).forEach(function (id) { recs[slot][ep + ":" + id] = m[id]; });
          });
        });
      } else if (o) {
        recs.scenes = o.scenes || {};
        recs.performers = o.performers || {};
      }
      _ignLegacy = recs;
    } catch (_) { _ignLegacy = null; }
    ignoreStore();          // 触发一次解析（把旧键摊平成 id 集）
    ignSaveLocal();         // 写 v3，成功后删旧键
    return true;
  }

  // 写失败不能静默（§3.2）：缓存写失败只是下次重拉，忽略记录写失败等于
  // 丢失用户决策 —— 内存副本保留，调用方负责 toast 出来
  //
  // 2026-12-01 起忽略名单也走 plugin-data（与关注同一口径）：
  //   · 读 —— 仍然同步读 localStorage，列表过滤每帧都要问，不能等 Promise
  //   · 写 —— 先写服务器，服务器确认后才写本地镜像；服务器失败就把内存回滚
  //   · 老数据 —— 进页面时由 ignoreBootstrap() 一次性上云（服务器为空才推）
  // ─── 共享元数据通道（plugin-data/stashDiscover/meta-*.json）───────────────
  // 放在主 JS 而不是发现页模块里：忽略按钮在原生场景页也会出现，那时发现页的
  // 模块根本没加载。四份数据共用同一张 rev 表，谁写都走这里。
  // 口径：先服务器、成功后再落本地；失败当场报错；不做离线队列、不做后台重试。
  var _dpMetaRev = { follow: 0, ignore: 0, gender: 0, read: 0, prefs: 0 };
  // 元数据这几条写请求本来就小，30 秒还没回来基本就是卡住了。加超时不是为了
  // 自动重试，而是为了能对用户说出「超时」这个原因（用户 2026-12-01 要求失败
  // 提示要能判断：超时 / 文件占用）。
  // 2026-12-03：已读/设置这类小请求 15 秒就够，失败提示不用等半分钟；忽略名单
  // 可能几百 KB，仍保留 30 秒，避免慢网络下误报超时。
  var DP_META_TIMEOUT_MS = 30000;
  var DP_META_TIMEOUT_SHORT_MS = 15000;
  function dpMetaCall(args, timeoutMs) {
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = 0, timedOut = false;
    var p = new Promise(function (resolve, reject) {
      if (ctrl) {
        timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, timeoutMs || DP_META_TIMEOUT_MS);
      }
      fetch(appUrl("/graphql"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "mutation($id:ID!,$a:Map!){runPluginOperation(plugin_id:$id,args:$a)}",
                               variables: { id: "stashDiscover", a: args } }),
        signal: ctrl ? ctrl.signal : undefined,
      }).then(function (r) { return r.json(); }).then(resolve, reject);
    }).then(function (data) {
      if (data && data.errors) throw new Error(JSON.stringify(data.errors));
      return (data && data.data && data.data.runPluginOperation) || null;
    }).then(function (r) { return r; }, function (e) {
      if (timedOut || (e && e.name === "AbortError")) throw new Error("timeout");
      var msg = (e && e.message) || String(e);
      // 反代回 HTML / 502 时 r.json() 抛的是 SyntaxError，原样抛给用户等于没说
      if (e && e.name === "SyntaxError") throw new Error("服务器返回了非预期内容：" + msg);
      throw e;
    });
    p.then(clear, clear);
    function clear() { if (timer) { clearTimeout(timer); timer = 0; } }
    return p;
  }
  function dpMetaGet(name, timeoutMs) { return dpMetaCall({ mode: "meta_get", name: name }, timeoutMs); }
  function dpMetaPut(name, data, timeoutMs) {
    return dpMetaCall({ mode: "meta_put", name: name, rev: _dpMetaRev[name] || 0, data: data }, timeoutMs)
      .then(function (r) {
        if (r && r.ok) { _dpMetaRev[name] = r.rev; return { ok: true, rev: r.rev }; }
        if (r && r.stale) { _dpMetaRev[name] = r.rev; return { ok: false, stale: true, ids: r.ids, data: r.data, rev: r.rev }; }
        return { ok: false, error: (r && r.error) || "" };
      }, function (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      });
  }
  // 忽略名单的增量合并（2026-12-10）：只传这批「新增 / 删除」，服务端读旧文件
  // 合并后写回。为什么不用 put —— 满额 1 万 + 1 万约 3.4MB（外推上界 5MB），点一次忽略就整包
  // 上传一次，慢网络必超时，反代默认 1MB body 上限还会 413。
  function dpMetaMerge(name, args, timeoutMs) {
    return dpMetaCall({
      mode: "meta_merge", name: name, rev: _dpMetaRev[name] || 0,
      add: (args && args.add) || {}, del: (args && args.del) || [],
    }, timeoutMs || DP_META_TIMEOUT_MS).then(function (r) {
      if (r && r.ok) {
        _dpMetaRev[name] = r.rev;
        return { ok: true, rev: r.rev, added: r.added || 0, deleted: r.deleted || 0,
                 dropped: r.dropped || 0, droppedKeys: r.droppedKeys || [] };
      }
      if (r && r.stale) { _dpMetaRev[name] = r.rev; return { ok: false, stale: true, ids: r.ids, data: r.data, rev: r.rev }; }
      return { ok: false, error: (r && r.error) || "" };
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }

  // 已读增量：只传本批 add 和过期裁剪线 cut，服务端合并。成功响应不回整份
  // marks；只有 stale（别的设备先写过）才带回服务器那份，供前端并集后重发。
  function dpMetaPatch(name, patch, timeoutMs) {
    return dpMetaCall({
      mode: "meta_patch", name: name, rev: _dpMetaRev[name] || 0,
      add: (patch && patch.add) || {}, cut: (patch && patch.cut) || 0,
    }, timeoutMs).then(function (r) {
      if (r && r.ok) { _dpMetaRev[name] = r.rev; return { ok: true }; }
      if (r && r.stale) { _dpMetaRev[name] = r.rev; return { ok: false, stale: true, data: r.data, rev: r.rev }; }
      return { ok: false, error: (r && r.error) || "" };
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }
  // meta_query：管理页按块取数（一次 96 行），以及开页 rev 校验 / id 集重建。
  // 只读、不做 rev 校验；失败一律回 {ok:false, error} 让调用方决定文案。
  function dpMetaQuery(args, timeoutMs) {
    return dpMetaCall({
      mode: "meta_query", name: "ignore",
      kind: (args && args.kind) || "scenes",
      q: (args && args.q) || "",
      offset: (args && args.offset) || 0,
      limit: (args && args.limit) || 0,
      idsOnly: !!(args && args.idsOnly),
    }, timeoutMs || DP_META_TIMEOUT_MS).then(function (r) {
      if (!r) return { ok: false, error: "empty" };
      if (r.ok === false) return { ok: false, error: r.error || "" };
      return r;
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }
  function dpMetaReload(name) {
    return dpMetaGet(name).then(function (r) {
      if (r) _dpMetaRev[name] = r.rev || 0;
      return r;
    });
  }
  // 初始化插件：一次性删掉服务器上五份共享数据。后端直接删文件（没有 rev），
  // 所以这里只发请求，成功后把本地 rev 表清零。失败把原因带回去给设置页 toast。
  function dpMetaReset() {
    return dpMetaCall({ mode: "meta_reset" }).then(function (r) {
      if (r && r.ok) {
        Object.keys(_dpMetaRev).forEach(function (k) { _dpMetaRev[k] = 0; });
        return { ok: true, removed: r.removed || [] };
      }
      return { ok: false, error: (r && r.error) || "" };
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }

  // 共享忽略记录的首屏同步。发现页可以被关掉（enableDiscoverPage=off），那时
  // discover.js 根本不加载，但演员页的「发现」tab 照样要忽略/入库 —— 所以这一步
  // 放在主 JS，由 tab 打开时触发。节流 5 分钟：忽略库可能几百 KB，不能每页都拉。
  // 口径：服务器有就以服务器为准（覆盖本地），服务器为空才把本机这份推上去。
  var DP_IGN_SYNC_KEY = "SSD:ign:syncedAt";
  var DP_IGN_REV_KEY = "SSD:ign:rev";       // 上次同步时的 rev：节流命中时也要知道从哪个版本往上写
  var DP_IGN_SYNC_MS = 5 * 60 * 1000;
  var _ignSyncPromise = null;

  function ignoreSyncShared(force) {
    if (_ignSyncPromise && !force) return _ignSyncPromise;
    if (!force) {
      try {
        var at = Number(sessionStorage.getItem(DP_IGN_SYNC_KEY) || 0);
        var rv = sessionStorage.getItem(DP_IGN_REV_KEY);
        // 5 分钟内且 rev 已知：跳过。rev 是文件版本号，任何写入都会 +1 ——
        // 它变了才需要重建本地 id 集。
        if (at && Date.now() - at < DP_IGN_SYNC_MS && rv !== null && rv !== "") {
          // 跳过这次拉取，但把上次记下的 rev 接上 —— 否则本页第一次写会带 rev 0
          // 撞 stale，白白丢掉用户这次操作
          _dpMetaRev.ignore = Number(rv) || 0;
          return Promise.resolve(null);
        }
      } catch (_) {}
    }
    ignMigrate();       // v2/v1 旧键 → v3 id 集（首次升级只做一次，旧键随即删除）
    // 先只问 rev（limit=0，不取记录）：1 万 + 1 万时整份 4.7MB，开页不该为它付费
    _ignSyncPromise = dpMetaQuery({ kind: "scenes", limit: 0 }).then(function (r) {
      if (!r || r.ok === false) throw new Error((r && r.error) || "rev check failed");
      _dpMetaRev.ignore = Number(r.rev) || 0;
      try { sessionStorage.setItem(DP_IGN_REV_KEY, String(_dpMetaRev.ignore)); } catch (_) {}
      if (!_dpMetaRev.ignore) {
        // 服务器为空：有迁移期旧快照就一次性推上去（之后本地只有 id，推不了也不再需要）
        if (_ignLegacy) return ignorePutAll();
        // 2026-12-11 实测踩到：本地 v3 id 集里已有记录、服务端却没文件（更早一次写入
        // 失败，或服务器那份被清掉）。这种状态下「管理页计数按本地、列表按服务端」
        // 会永远对不上（计数 1、列表空）。补推一次，幂等。
        var stp = ignoreStore();
        if (Object.keys(stp.scenes || {}).length + Object.keys(stp.performers || {}).length) {
          return ignoreReconcilePush();
        }
        return null;
      }
      var st = ignoreStore();
      var have = Object.keys(st.scenes).length + Object.keys(st.performers).length;
      if (have && st.rev === _dpMetaRev.ignore) return null;   // 版本一致：本地就是这份
      return dpMetaQuery({ kind: "scenes", limit: 0, idsOnly: true }).then(function (r2) {
        if (!r2 || r2.ok === false) return null;
        ignoreAdopt({ ids: r2.ids, rev: r2.rev, trimmed: r2.trimmed });
        ignSaveLocal();
        try { window.dispatchEvent(new CustomEvent("ssd:ignore-changed")); } catch (_) {}
        return null;
      });
    }).then(function (res) {
      try { sessionStorage.setItem(DP_IGN_SYNC_KEY, String(Date.now())); } catch (_) {}
      return res || null;
    }, function (e) {
      console.warn("[SSD] ignore sync failed:", e);   // 读失败不拦着 tab，用本地这份
      return null;
    });
    return _ignSyncPromise;
  }

  // 服务器那份覆盖本地内存。data 兼容两种形态：
  //   · { ids: {scenes:{ep:[sid]}, performers:{ep:[sid]}}, rev }   ← 现在（约 400KB）
  //   · { scenes:{…记录…}, performers:{…} }                        ← meta_get / 旧服务端
  function ignoreAdopt(data) {
    var st = { scenes: {}, performers: {}, trimmed: 0, rev: 0 };
    if (data && typeof data === "object") {
      if (data.ids && typeof data.ids === "object") {
        ignFlatIdMap(data.ids.scenes, st.scenes);
        ignFlatIdMap(data.ids.performers, st.performers);
      } else {
        Object.keys(data.scenes || {}).forEach(function (k) { st.scenes[k] = 1; });
        Object.keys(data.performers || {}).forEach(function (k) { st.performers[k] = 1; });
      }
      if (typeof data.trimmed === "number" && data.trimmed > 0) st.trimmed = data.trimmed;
      if (typeof data.rev === "number" && data.rev > 0) st.rev = data.rev;
    }
    if (!st.rev) st.rev = _dpMetaRev.ignore || 0;
    _ignoreMemo = st;
    ignSaveLocal();
    return st;
  }

  // 待写队列：只记「这次改了什么」，flush 时按增量发（meta_merge）。
  // 早先是整包 meta_put：满额 1 万 + 1 万约 3.4MB（外推上界 5MB），点一次忽略就上传一次，
  // 慢网络必然超时、反代默认 1MB body 上限还会直接 413（2026-12-10）。
  var _ignPending = { scenes: {}, performers: {}, del: {} };   // del 键 = kind + "\u0000" + key
  function ignMarkAdd(kind, k, rec) {
    var dk = kind + "\u0000" + k;
    if (_ignPending.del[dk]) delete _ignPending.del[dk];
    _ignPending[kind][k] = rec;
  }
  function ignMarkDel(kind, k) {
    delete _ignPending[kind][k];
    _ignPending.del[kind + "\u0000" + k] = 1;
  }
  function ignPendingCount() {
    return Object.keys(_ignPending.scenes).length + Object.keys(_ignPending.performers).length +
      Object.keys(_ignPending.del).length;
  }
  function ignPendingClear() { _ignPending = { scenes: {}, performers: {}, del: {} }; }
  function ignPendingArgs() {
    return {
      add: { scenes: _ignPending.scenes, performers: _ignPending.performers },
      del: Object.keys(_ignPending.del).map(function (kk) {
        var i = kk.indexOf("\u0000");
        return kk.slice(0, i) + ":" + kk.slice(i + 1);
      }),
    };
  }
  // 把一批 add/del 重放进 id 集（stale 之后以服务器为准，再叠上本批）
  function ignReapplyArgs(st, args) {
    var add = (args && args.add) || {};
    Object.keys(add.scenes || {}).forEach(function (k) { st.scenes[k] = 1; });
    Object.keys(add.performers || {}).forEach(function (k) { st.performers[k] = 1; });
    (args && args.del || []).forEach(function (text) {
      var i = String(text).indexOf(":");
      var kind = String(text).slice(0, i), k = String(text).slice(i + 1);
      if (st[kind]) delete st[kind][k];
    });
  }
  // 把 pending 按字节切成若干批：反代 1MB body 是硬线，300KB 留三倍余量。
  // del 先发：删比加便宜，先让「恢复」落地（用户看到的是名单变短）。
  function ignBatchArgs() {
    var args = ignPendingArgs();
    var batches = [];
    var cur = { add: { scenes: {}, performers: {} }, del: [] };
    var size = 2;
    function flush() {
      if (cur.del.length || Object.keys(cur.add.scenes).length || Object.keys(cur.add.performers).length) batches.push(cur);
      cur = { add: { scenes: {}, performers: {} }, del: [] };
      size = 2;
    }
    (args.del || []).forEach(function (k) {
      var n = String(k).length + 3;
      if (size + n > IGN_BATCH_BYTES) flush();
      cur.del.push(k);
      size += n;
    });
    ["scenes", "performers"].forEach(function (kind) {
      Object.keys(args.add[kind] || {}).forEach(function (k) {
        var n = 400;
        try { n = String(k).length + JSON.stringify(args.add[kind][k]).length + 6; } catch (_) {}
        if (size + n > IGN_BATCH_BYTES) flush();
        cur.add[kind][k] = args.add[kind][k];
        size += n;
      });
    });
    flush();
    return batches;
  }

  // 落盘顺序：先把本地 id 集写下去（用户看到的结果立刻生效），再按批写服务器。
  // 批与批之间顺序发；某批失败就停，前面成功的批次不回滚（服务端已确认的写入是
  // 有效决策），返回 ok:false + 已成功条数，由调用方决定提示。
  function ignorePersistNow() {
    ignSaveLocal();
    var M = window.SSD && SSD.dpMeta;
    if (!M || typeof M.merge !== "function") {
      return Promise.resolve({ ok: false, added: 0, deleted: 0, dropped: 0,
        error: tc("共享存储还没就绪", "shared storage is not ready") });
    }
    if (!ignPendingCount()) return Promise.resolve({ ok: true, added: 0, deleted: 0, dropped: 0 });
    var batches = ignBatchArgs();
    var acc = { ok: true, added: 0, deleted: 0, dropped: 0, sent: 0, batches: batches.length };
    var chain = Promise.resolve();
    batches.forEach(function (b) {
      chain = chain.then(function () {
        if (!acc.ok) return null;
        var attempt = function (n) {
          return M.merge("ignore", b).then(function (res) {
            if (res && res.ok) {
              acc.added += res.added || 0;
              acc.deleted += res.deleted || 0;
              acc.dropped += res.dropped || 0;
              acc.sent += b.del.length + Object.keys(b.add.scenes).length + Object.keys(b.add.performers).length;
              _dpMetaRev.ignore = res.rev || _dpMetaRev.ignore;
              if (res.droppedKeys && res.droppedKeys.length) {
                var st = ignoreStore();
                res.droppedKeys.forEach(function (text) {
                  var i = String(text).indexOf(":");
                  var kind = String(text).slice(0, i), k = String(text).slice(i + 1);
                  if (st[kind]) delete st[kind][k];
                });
                acc.droppedLocal = (acc.droppedLocal || 0) + res.droppedKeys.length;
              }
              return null;
            }
            if (res && res.stale && res.ids && n < 1) {
              ignoreAdopt({ ids: res.ids, rev: res.rev });   // 服务器为准
              var st2 = ignoreStore();
              ignReapplyArgs(st2, b);                        // 再叠上本批
              return attempt(n + 1);
            }
            acc.ok = false;
            acc.stale = !!(res && res.stale);
            acc.error = (res && res.error) || "";
            return null;
          }, function (e) {
            acc.ok = false;
            acc.error = (e && e.message) || String(e);
            return null;
          });
        };
        return attempt(0);
      });
    });
    return chain.then(function () {
      ignPendingClear();
      ignoreStore().rev = _dpMetaRev.ignore || 0;
      ignSaveLocal();
      try { sessionStorage.setItem(DP_IGN_REV_KEY, String(_dpMetaRev.ignore)); } catch (_) {}
      return acc;
    });
  }

  // 整包写入：只给「服务器为空 → 迁移本机 v2/v1 旧快照」用（一次性）。
  // 本地只剩 id 之后这里没有记录可推 —— 那些键的服务器一定已有记录（每次忽略都先写服务器），
  // 所以只推迁移期暂存的那批 _ignLegacy，推完清空。
  function ignorePutAllNow() {
    var st = ignoreStore();
    var legacy = _ignLegacy || { scenes: {}, performers: {} };
    var data = { scenes: {}, performers: {}, trimmed: st.trimmed || 0 };
    var n = 0;
    ["scenes", "performers"].forEach(function (kind) {
      Object.keys(legacy[kind] || {}).forEach(function (k) {
        if (!st[kind][k]) return;         // 已被恢复的键不再推
        data[kind][k] = legacy[kind][k];
        n++;
      });
    });
    var M = window.SSD && SSD.dpMeta;
    if (!M || typeof M.put !== "function") {
      return Promise.resolve({ ok: false, error: tc("共享存储还没就绪", "shared storage is not ready") });
    }
    if (!n) return Promise.resolve({ ok: true, added: 0, skipped: true });
    var blob = "";
    try { blob = JSON.stringify({ scenes: data.scenes, performers: data.performers }); } catch (_) {}
    if (blob.length > IGN_BULK_PUT_BYTES) {
      return Promise.resolve({ ok: false, error: tc("本机旧数据太大，无法一次性迁移", "local legacy list too large to migrate at once") });
    }
    return M.put("ignore", data).then(function (res) {
      if (res && res.ok) {
        _ignLegacy = null;
        ignPendingClear();
        _dpMetaRev.ignore = res.rev || _dpMetaRev.ignore;
        ignSaveLocal();
        try { sessionStorage.setItem(DP_IGN_REV_KEY, String(_dpMetaRev.ignore)); } catch (_) {}
        return { ok: true, added: n };
      }
      if (res && res.stale && res.ids) ignoreAdopt({ ids: res.ids, rev: res.rev });
      return { ok: false, stale: !!(res && res.stale), added: 0,
        error: (res && res.error) || "" };
    }, function (e) {
      return { ok: false, added: 0, error: (e && e.message) || String(e) };
    });
  }

  function ignFailText(r) {
    if (r && r.stale) {
      return tc("另一台设备刚改过忽略名单，已同步，请再点一次",
                "another device just changed the ignore list; synced, click again");
    }
    return tc("没能保存：", "could not save: ") +
      ((r && r.error) || tc("服务器没有响应", "no response from the server")) +
      tc("（这次修改没有生效）", " (the change was not applied)");
  }

  function ignoreScene(item) {
    var sc = (item && item.scene) || {};
    var ep = String((item && item.endpoint) || "").toLowerCase();
    if (!ep || !sc.id) return Promise.resolve({ ok: false, error: "no key" });
    var st = ignoreStore();
    var k = ignoreKey(ep, sc.id);
    var prev = st.scenes[k] || null;
    if (!prev) {
      var imgs = (item.images && item.images.length ? item.images : (sc.images || []));
      var allNames = [];
      (sc.performers || []).forEach(function (p) {
        var pf = p && p.performer;
        if (pf && pf.name) allNames.push(pf.name);
      });
      var names = allNames.slice(0, IGNORE_SNAPSHOT_P);
      var snap = {
        at: Date.now(),
        title: ignClip(sc.title, IGN_TEXT_CAP.title),
        date: ignClip(sc.release_date, IGN_TEXT_CAP.date),
        code: ignClip(sc.code, IGN_TEXT_CAP.code),
        cover: (imgs[0] && imgs[0].url) || "",
        studio: ignClip(sc.studio && sc.studio.name, IGN_TEXT_CAP.studio),
        p: names.map(function (nm) { return ignClip(nm, IGN_TEXT_CAP.alias); })
          .filter(function (nm) { return !!nm; }),
      };
      // 演员总数只在被截断时存（约 +8 字符/条），管理页用它算「+N」
      if (allNames.length > names.length) snap.pn = allNames.length;
      // 本地只记「这个键被忽略了」；快照只发给服务器（管理页从 meta_query 取）
      st.scenes[k] = 1;
      ignMarkAdd("scenes", k, snap);
    }
    return ignorePersist().then(function (r) {
      // 服务器没存下：把内存里刚加的那条撤掉，界面才不会显示「已忽略」却其实没落盘
      if (!r.ok && !r.stale && !prev) {
        var cur = ignoreStore();
        delete cur.scenes[k];
      }
      r.key = k;
      return r;
    });
  }

  // 本地 id 集 → 待推队列（2026-12-11）：只给「服务器空了但本机还有」这一种情况用。
  // 快照能补就补——优先从增量镜像里按 id 找回场景元数据，找不到就只推最小记录
  // （管理页会显示占位，但「已忽略」的判定与跨设备同步不受影响）。
  function ignoreReconcilePush() {
    var st = ignoreStore();
    var scenKeys = Object.keys(st.scenes || {});
    var perfKeys = Object.keys(st.performers || {});
    if (!scenKeys.length && !perfKeys.length) return Promise.resolve({ ok: true, added: 0 });

    return ignSnapshotsFromMirror(scenKeys).then(function (snaps) {
      var now = Date.now();
      scenKeys.forEach(function (k) {
        if (!_ignPending.scenes[k]) ignMarkAdd("scenes", k, snaps[k] || { at: now });
      });
      perfKeys.forEach(function (k) {
        if (!_ignPending.performers[k]) ignMarkAdd("performers", k, { at: now });
      });
      return ignorePersistNow().then(function (r) {
        if (r && r.ok && (r.added || r.sent)) {
          console.info("[SSD] ignore: back-filled " + (r.added || 0) + " record(s) to the server");
        }
        return r || { ok: false, error: "persist failed" };
      });
    });
  }

  // 从镜像里按 "<endpoint>:<sceneId>" 找回场景快照；镜像不可用时返回空表，
  // 由调用方推最小记录（不阻塞主流程）。
  function ignSnapshotsFromMirror(keys) {
    var S = SSD.sync;
    if (!S || !S.assemble || !keys.length) return Promise.resolve({});
    var byHost = {};
    keys.forEach(function (k) {
      var i = String(k).lastIndexOf(":");
      var ep = String(k).slice(0, i), sid = String(k).slice(i + 1);
      // host 口径必须与 discover.js 的 hostOf 一致（new URL(ep).host），否则取不到镜像
      var host = "";
      try { host = new URL(ep).host; } catch (_) {
        host = String(ep || "").toLowerCase().split("://").pop().split("/")[0];
      }
      if (!host) return;
      (byHost[host] = byHost[host] || []).push({ key: k, sid: sid });
    });
    var hosts = Object.keys(byHost);
    return Promise.all(hosts.map(function (h) {
      return S.assemble(h).catch(function () { return null; });
    })).then(function (list) {
      var out = {};
      list.forEach(function (data, i) {
        if (!data || !data.scenes) return;
        var want = {};
        byHost[hosts[i]].forEach(function (it) { want[it.sid] = it.key; });
        (data.scenes || []).forEach(function (sc) {
          var k = want[String(sc.id)];
          if (!k || out[k]) return;
          var names = [];
          (sc.performers || []).forEach(function (pid) {
            var p = (data.perfIndex || {})[String(pid)];
            if (p && p.n) names.push(p.n);
          });
          out[k] = {
            at: Date.now(),
            title: ignClip(sc.title, IGN_TEXT_CAP.title),
            date: ignClip(sc.release_date, IGN_TEXT_CAP.date),
            code: ignClip(sc.code, IGN_TEXT_CAP.code),
            cover: (sc.images && sc.images[0] && sc.images[0].url) || "",
            studio: ignClip(sc.studio && sc.studio.name, IGN_TEXT_CAP.studio),
            p: names.slice(0, IGNORE_SNAPSHOT_A).map(function (nm) {
              return ignClip(nm, IGN_TEXT_CAP.alias);
            }).filter(function (nm) { return !!nm; }),
          };
        });
      });
      return out;
    }).catch(function () { return {}; });
  }

  // 本地 id 集与服务端记录对账（管理页打开时调）：只补不删，服务端多了是别的设备的决策，
  // 由下次 bootstrap 采纳。用来兜住「计数按本地、列表按服务端」的错位。
  function ignoreReconcile() {
    var st = ignoreStore();
    var local = [];
    Object.keys(st.scenes || {}).forEach(function (k) { local.push("scenes:" + k); });
    Object.keys(st.performers || {}).forEach(function (k) { local.push("performers:" + k); });
    if (!local.length) return Promise.resolve({ ok: true, added: 0 });
    return dpMetaQuery({ idsOnly: true }).then(function (r) {
      if (!r || r.ok === false) return { ok: false, error: (r && r.error) || "" };
      var have = {};
      var ids = (r && r.ids) || {};
      ["scenes", "performers"].forEach(function (kind) {
        var bag = ids[kind] || {};
        Object.keys(bag).forEach(function (ep) {
          (bag[ep] || []).forEach(function (sid) { have[kind + ":" + ep + ":" + sid] = 1; });
        });
      });
      // idsOnly 的键是 "<ep>:<id>"，本地键也是 "<ep>:<id>"，直接比
      var missing = local.filter(function (t) { return !have[t]; });
      if (!missing.length) return { ok: true, added: 0 };
      return ignoreReconcilePush().then(function (res) {
        return { ok: !!(res && res.ok), added: (res && res.added) || 0,
                 error: (res && res.error) || "", missing: missing.length };
      });
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }

  function ignorePerformer(o) {
    o = o || {};
    var ep = String(o.endpoint || "").toLowerCase();
    if (!ep || !o.stashId) return Promise.resolve({ ok: false, error: "no key" });
    var st = ignoreStore();
    var k = ignoreKey(ep, o.stashId);
    var prev = st.performers[k] || null;
    if (!prev) {
      var snap = { at: Date.now(), name: ignClip(o.name, IGN_TEXT_CAP.name), image: o.image || "" };
      // 别名只在不额外请求时带（管理页搜索用，约 +10 字符/条）
      var als = ignClipList(o.aliases, IGNORE_SNAPSHOT_A, IGN_TEXT_CAP.alias);
      if (als && als.length) {
        snap.alias_list = als;
        if ((o.aliases || []).length > als.length) snap.an = (o.aliases || []).length;
      }
      // 管理页卡片要显示国旗/年龄/性别（用户 2026-10-29）。这三个字段本来就在
      // stash-box 的 performer 对象里，忽略时顺手存下，约 +20 字符/条；不存的话
      // 管理页只能再发一次请求，而「零请求」正是这一页的立身之本。
      if (o.country) snap.country = String(o.country).slice(0, 4);
      if (o.birthdate) snap.birthdate = String(o.birthdate).slice(0, 10);
      if (o.gender) snap.gender = String(o.gender).slice(0, 24);
      st.performers[k] = 1;
      ignMarkAdd("performers", k, snap);
    }
    return ignorePersist().then(function (r) {
      if (!r.ok && !r.stale && !prev) {
        var cur = ignoreStore();
        delete cur.performers[k];
      }
      r.key = k;
      return r;
    });
  }

  // 写请求串行化：并发 flush 会拿同一个 rev 去写，后到的那条必然 stale
  // （实测「恢复全部场景」和「恢复全部演员」同时点，就有一条被判 stale）。
  // 串行之后第二条带上前一条回来的 rev，不会白丢一次操作。
  var _ignWriteChain = Promise.resolve();
  function ignQueue(fn) {
    var p = _ignWriteChain.then(fn, fn);
    _ignWriteChain = p.then(function () {}, function () {});
    return p;
  }
  function ignorePersist() { return ignQueue(ignorePersistNow); }
  function ignorePutAll() { return ignQueue(ignorePutAllNow); }

  function ignoreRemove(kind, key) {
    var st = ignoreStore();
    var name = kind === "performers" ? "performers" : "scenes";
    var bag = st[name];
    var prev = bag[key];
    if (!prev) return Promise.resolve({ ok: true, removed: 0 });
    delete bag[key];
    ignMarkDel(name, key);
    return ignorePersist().then(function (r) {
      // 服务器没删掉：把记录放回去，别显示成已恢复
      if (!r.ok && !r.stale) {
        var cur = ignoreStore();
        if (cur[name] && !cur[name][key]) cur[name][key] = prev;
      }
      r.removed = 1;
      return r;
    });
  }

  function ignoreRestoreAll(kind) {
    var st = ignoreStore();
    var name = kind === "performers" ? "performers" : "scenes";
    var bag = st[name];
    var n = Object.keys(bag).length;
    var prev = bag;
    Object.keys(bag).forEach(function (k) { ignMarkDel(name, k); });
    st[name] = {};
    return ignorePersist().then(function (r) {
      if (!r.ok && !r.stale) {
        var cur = ignoreStore();
        cur[name] = prev;
      }
      r.removed = n;
      return r;
    });
  }

  var dpIgnore = {
    key: ignoreKey,
    store: ignoreStore,
    scenes: function () { return ignoreStore().scenes; },
    performers: function () { return ignoreStore().performers; },
    isSceneIgnored: function (endpoint, sceneId) {
      return !!ignoreStore().scenes[ignoreKey(endpoint, sceneId)];
    },
    isPerformerIgnored: function (endpoint, stashId) {
      return !!ignoreStore().performers[ignoreKey(endpoint, stashId)];
    },
    ignoreScene: ignoreScene,
    ignorePerformer: ignorePerformer,
    remove: ignoreRemove,
    restoreAll: ignoreRestoreAll,
    // 进页面时用服务器那份覆盖本地（ignoreBootstrap），以及手动重推
    adopt: ignoreAdopt,
    persist: ignorePersist,
    putAll: ignorePutAll,
    // 管理页按块取记录（96 行一块）：本地只有 id，字段得回服务端拿
    query: function (args) { return dpMetaQuery(args); },
    // 统一的失败文案（stale 与真失败分开说），各页共用
    failText: ignFailText,
    trimmed: function () { return ignoreStore().trimmed || 0; },
    count: function () {
      var st = ignoreStore();
      return { scenes: Object.keys(st.scenes).length, performers: Object.keys(st.performers).length };
    },
    // 本地 id 集 vs 服务端记录对账（只补不删），管理页进页时调一次
    reconcile: ignoreReconcile,
    // ↓ 导出文件 = 快照结构定稿（用户 2026-10-30 审计，v1）：
    //   version     结构版本，当前 1；导入端只按 v1 字段重建，更高版本照读并提示
    //   exportedAt  导出时间（ISO），仅供人看，导入不读
    //   trimmed     导出时已累计淘汰的条数，仅供人看，导入不读
    //   scenes      键 "endpoint:sceneId" → { at, title, date, code, cover, studio, p[] }
    //   performers  键 "endpoint:stashId"  → { at, name, image, alias_list[], country, birthdate, gender }
    // 导出：本地只剩 id，记录得回服务端拿（一次 meta_get，满额约 4.7MB）。
    // 这是罕见动作（手动备份），不走分块 —— 分块拼 1 万条要 100+ 次请求。
    exportJSON: function () {
      return dpMetaGet("ignore").then(function (r) {
        if (!r || typeof r.rev !== "number") {
          return { ok: false, error: (r && r.error) || tc("读取忽略记录失败", "could not read the ignore list") };
        }
        var d = r.data || {};
        return { ok: true, text: JSON.stringify({
          version: 1, exportedAt: new Date().toISOString(),
          trimmed: d.trimmed || 0, scenes: d.scenes || {}, performers: d.performers || {},
        }, null, 2) };
      }, function (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      });
    },
    // 导入（用户 2026-10-29）：导出的反操作。只补本地没有的键 —— 已有的记录
    // 带着用户当初忽略的时间，覆盖会打乱「按忽略时间排序」，也不该让一次导入
    // 把当前决策悄悄改掉。脏字段一律不透传，只按快照结构重建。
    importJSON: function (text) {
      var o;
      try { o = JSON.parse(String(text || "")); }
      catch (e) { return { ok: false, error: tc("JSON 解析失败", "not valid JSON"), added: 0, skipped: 0, invalid: 0, fileVersion: 0 }; }
      if (!o || typeof o !== "object") return { ok: false, error: tc("不是忽略记录文件", "not an ignore-list file"), added: 0, skipped: 0, invalid: 0, fileVersion: 0 };
      var st = ignoreStore();
      var added = 0, skipped = 0, invalid = 0;
      // 版本握手（用户 2026-10-30 审计定稿）：v1 = 当前结构，字段见 exportJSON。
      // 更高版本不拒绝也不猜 —— 只按已知字段重建（多余字段本来就不透传），
      // 把版本号带回去让管理页提示一句「文件比插件新」。
      var fileVersion = Number(o.version) || 1;
      ["scenes", "performers"].forEach(function (kind) {
        var src = o[kind];
        if (!src || typeof src !== "object") return;
        Object.keys(src).forEach(function (k) {
          if (k.indexOf(":") < 1) { invalid++; return; }   // 键必须是 endpoint:id
          if (st[kind][k]) { skipped++; return; }
          var v = src[k];
          if (!v || typeof v !== "object") { invalid++; return; }
          // 只按快照结构重建：文件里多出来的字段一律不透传
          var rec = { at: Number(v.at) || 0 };
          if (kind === "scenes") {
            rec.title = ignClip(v.title, IGN_TEXT_CAP.title);
            rec.code = ignClip(v.code, IGN_TEXT_CAP.code);
            rec.date = ignClip(v.date, IGN_TEXT_CAP.date);
            rec.studio = ignClip(v.studio, IGN_TEXT_CAP.studio);
            rec.cover = String(v.cover || "");
            rec.p = Array.isArray(v.p)
              ? v.p.slice(0, IGNORE_SNAPSHOT_P).map(function (x) { return ignClip(x, IGN_TEXT_CAP.alias); })
                  .filter(function (x) { return !!x; })
              : [];
            // 被截断时的演员总数（旧文件没有这个字段，正常跳过）
            if (Number(v.pn) > rec.p.length) rec.pn = Number(v.pn);
          } else {
            rec.name = ignClip(v.name, IGN_TEXT_CAP.name);
            rec.image = String(v.image || "");
            var als = ignClipList(v.alias_list, IGNORE_SNAPSHOT_A, IGN_TEXT_CAP.alias);
            if (als && als.length) {
              rec.alias_list = als;
              if (Number(v.an) > als.length) rec.an = Number(v.an);
            }
            // 卡片用的零开销标签，导入时一并带过来（老文件没有这些字段，跳过）
            if (v.country) rec.country = String(v.country).slice(0, 4);
            if (v.birthdate) rec.birthdate = String(v.birthdate).slice(0, 10);
            if (v.gender) rec.gender = String(v.gender).slice(0, 24);
          }
          st[kind][k] = 1;
          ignMarkAdd(kind, k, rec);
          added++;
        });
      });
      return ignorePersist().then(function (w) {
        // 分批之后可能「前几批成功、后面失败」：已写进服务端的那部分不能撤回，
        // 也不该报成全失败 —— 如实回已导入多少（剩下的再导一次即可，幂等）。
        var wrote = w.added || 0;
        return { ok: !!w.ok, added: wrote, skipped: skipped, invalid: invalid,
                 fileVersion: fileVersion, dropped: w.dropped || 0, stale: !!w.stale,
                 partial: !w.ok && wrote > 0, batches: w.batches || 1,
                 error: w.ok ? "" : (w.stale
                   ? tc("另一台设备刚改过忽略名单，已同步，请再导入一次",
                        "another device just changed the ignore list; re-import")
                   : (w.error || tc("服务器没写进去", "server did not accept the write"))) };
      });
    },
    // 存储被外部改动（另一个页面 / 手动清过）后重新读盘。
    // 本地只有 id 集、整份都装得下，不存在「磁盘只有一段」的问题，直接重读。
    reload: function () {
      _ignoreMemo = null;
      return ignoreStore();
    },
  };

  // ─── 入库字段开关（§C6）：全局键 SSD:dp:import.v1 ─────────────────────────
  // 全局键的理由同忽略记录：带 host 前缀的键会被 cacheInvalidate 一刷新清空，
  // 而这是用户手动配的默认值，不该跟着缓存走。
  // 只存「默认值」—— 弹窗里临时改的勾选不写回设置（Q15），否则一次勾错就变成
  // 永久默认，用户找不到原因。
  var DP_IMPORT_KEY = "SSD:dp:import.v1";
  // performers 不在这个布尔列表里：它改成三态（全写 / 只关联已有 / 不写），
  // 与 tags、studio 同一套存储（用户 2026-10-29）。
  // code 在列表里但渲染位置特殊（置顶，与源编号一组）：codeDedupe 打开时
  // 是必需项、勾着不能取消；关闭时与其余字段一样可勾可取消。
  var IMPORT_SCENE_KEYS = ["code", "title", "date", "details", "director", "cover",
                           "urlsWeb", "urlsSrc"];
  // 12 个可映射字段 + aliases + urls + image（演员 tags 不做 —— 这几个源本来
  // 就没有演员标签，写进去必然是空，C1）
  var IMPORT_PERF_KEYS = ["gender", "birthdate", "death_date", "country", "ethnicity",
                          "hair_color", "eye_color", "height_cm", "measurements",
                          "career_length", "tattoos", "piercings", "aliases", "urls", "image"];
  var _importMemo = null;

  function importDefaults() {
    var scene = {}, perf = {};
    IMPORT_SCENE_KEYS.forEach(function (k) { scene[k] = true; });
    scene.tags = "all";      // 三态：all / existing / none
    scene.studio = "all";
    // 演员三态（用户 2026-10-29）：原来只有「写/不写」，想「只关联库里已有的、
    // 不要新建」时只能整段跳过 —— 而重名误建正是最常被抱怨的那点
    scene.performers = "all";
    IMPORT_PERF_KEYS.forEach(function (k) { perf[k] = true; });
    return { scene: scene, performer: perf };
  }

  function importStore() {
    if (_importMemo) return _importMemo;
    var st = importDefaults();
    try {
      var raw = localStorage.getItem(DP_IMPORT_KEY);
      var o = raw ? JSON.parse(raw) : null;
      if (o && typeof o === "object") {
        IMPORT_SCENE_KEYS.forEach(function (k) {
          if (o.scene && typeof o.scene[k] === "boolean") st.scene[k] = o.scene[k];
        });
        ["tags", "studio"].forEach(function (k) {
          var v = o.scene && o.scene[k];
          if (v === "all" || v === "existing" || v === "none") st.scene[k] = v;
        });
        // performers 是三态："all" / "existing" / "none"
        var pv = o.scene && o.scene.performers;
        if (pv === "all" || pv === "existing" || pv === "none") st.scene.performers = pv;
        IMPORT_PERF_KEYS.forEach(function (k) {
          if (o.performer && typeof o.performer[k] === "boolean") st.performer[k] = o.performer[k];
        });
      }
    } catch (e) {
      console.warn("[SSD] import prefs unreadable:", (e && e.message) || e);
    }
    _importMemo = st;
    return st;
  }

  function importWrite() {
    try {
      localStorage.setItem(DP_IMPORT_KEY, JSON.stringify(importStore()));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.name) || String(e) };
    }
  }

  var dpImport = {
    defaults: importDefaults,
    scene: function () { return importStore().scene; },
    performer: function () { return importStore().performer; },
    sceneKeys: IMPORT_SCENE_KEYS,
    perfKeys: IMPORT_PERF_KEYS,
    get: function () { return importStore(); },
    // kind = "scene" | "performer"；patch 为 {字段: true/false/三态值}
    set: function (kind, patch) {
      var bag = importStore()[kind === "performer" ? "performer" : "scene"];
      Object.keys(patch || {}).forEach(function (k) { bag[k] = patch[k]; });
      var r = importWrite();
      // 整包上传这一个袋子：服务器那份是完整快照，单传一个字段会把别的字段抹掉
      if (r && r.ok) {
        var one = {};
        one[kind === "performer" ? "performer" : "scene"] = bag;
        sharedPrefsQueue({ import: one });
      }
      return r;
    },
    reset: function (kind) {
      var d = importDefaults();
      if (kind === "performer") importStore().performer = d.performer;
      else importStore().scene = d.scene;
      var r = importWrite();
      if (r && r.ok) {
        var one = {};
        one[kind === "performer" ? "performer" : "scene"] = importStore()[kind === "performer" ? "performer" : "scene"];
        sharedPrefsQueue({ import: one });
      }
      return r;
    },
    reload: function () { _importMemo = null; return importStore(); },
  };

  // ─── 发现页设置跨设备（plugin-data/stashDiscover/meta-prefs.json）─────────
  // 2026-12-02（用户）：入库默认字段 / 通用 / 筛选 / Whisparr 档案以前只在本机
  // localStorage —— 换设备、换浏览器就回到默认。合成一份文档：
  //   { prefs: {...}, import: {scene, performer}, notify: bool }
  // 关注 / 忽略 / 性别 / 已读各有自己的文件（体积与写入频率差太多），这里只管设置。
  // 口径与那几份一致：服务器为准，本地只当镜像（列表过滤每帧都要同步读）；
  // 写 = 本地先落（即时反馈）+ 服务器整份写；rev 落后说明别的设备先改过 → 拉最新、
  // 把这次改的字段盖回去再写一次。仍失败就 toast，不静默。
  // 只同步这几项（用户 2026-12-02 明确，角标/上限/模块不要跨设备）：
  //   通用 → 查询源 / 回看窗口 / 通知总闸 / 预告计入提醒
  //   筛选 → 标签按钮 / 入库问标签（作用范围是演员页的发现 tab，发现页关着时也生效，
  //          所以值可能在没有发现页的那一端被改过）
  //   Whisparr → 推送质量档案
  // 角标位置、总览与列表上限、总览模块、每页/排序/视图模式都是「这台设备的看法」，
  // 搬过去只会打乱另一端的布局；genderFilter 归 meta-gender.json，两头写必然打架。
  var SHARED_PREF_KEYS = {
    source: 1, recentDays: 1, notifyPreviewScenes: 1, whisparrProfile: 1,
    tagButton: 1, askTags: 1
  };
  var _sharedPrefs = { ready: null, pending: null, busy: false, timer: 0, warned: false };

  function sharedPrefsRead() {
    try {
      var o = JSON.parse(localStorage.getItem("SSD:dp:prefs") || "null");
      return (o && typeof o === "object") ? o : {};
    } catch (_) { return {}; }
  }
  function sharedPrefsWrite(p) {
    try { localStorage.setItem("SSD:dp:prefs", JSON.stringify(p)); return true; }
    catch (_) { return false; }
  }
  function sharedNotifyOn() {
    try { return localStorage.getItem(DP_NOTIFY_KEY) !== "0"; } catch (_) { return true; }
  }
  function sharedDocNow() {
    var src = sharedPrefsRead(), p = {};
    Object.keys(src).forEach(function (k) {
      if (SHARED_PREF_KEYS[k]) p[k] = src[k];
    });
    return { prefs: p, import: dpImport.get(), notify: sharedNotifyOn() };
  }

  // 服务器 → 本地镜像。字段级合并：服务器有值的覆盖本地，本地独有的键保留
  //（新版客户端多出来的键不会被一次同步抹掉）
  function sharedPrefsAdopt(doc) {
    if (!doc || typeof doc !== "object") return false;
    var changed = false;
    if (doc.prefs && typeof doc.prefs === "object") {
      var p = sharedPrefsRead();
      var before = JSON.stringify(p);
      Object.keys(doc.prefs).forEach(function (k) {
        if (!SHARED_PREF_KEYS[k]) return;   // 白名单外的一律不认（含 genderFilter / 旧文件里的角标、上限）
        p[k] = doc.prefs[k];
      });
      // 本地镜像继续保留白名单外的键（genderFilter、角标、上限…）：那些是本机的
      // 看法，服务器那份不管它们；只在上传的 doc 里按白名单裁剪（见 sharedDocNow）。
      if (JSON.stringify(p) !== before) { sharedPrefsWrite(p); changed = true; }
    }
    if (doc.import && typeof doc.import === "object") {
      var cur = JSON.stringify(dpImport.get());
      var next = JSON.stringify(doc.import);
      if (cur !== next) {
        try { localStorage.setItem(DP_IMPORT_KEY, next); } catch (_) {}
        dpImport.reload();
        changed = true;
      }
    }
    if (typeof doc.notify === "boolean") {
      var wasOn = sharedNotifyOn();
      try { localStorage.setItem(DP_NOTIFY_KEY, doc.notify ? "1" : "0"); } catch (_) {}
      if (wasOn !== doc.notify) {
        try { window.dispatchEvent(new CustomEvent("ssd:notify-changed")); } catch (_) {}
        changed = true;
      }
    }
    return changed;
  }

  function sharedMerge(dst, src) {
    if (src.prefs) Object.keys(src.prefs).forEach(function (k) {
      if (!SHARED_PREF_KEYS[k]) return;   // 角标/上限/模块/视图状态不跨设备
      dst.prefs[k] = src.prefs[k];
    });
    if (src.import) Object.keys(src.import).forEach(function (k) { dst.import[k] = src.import[k]; });
    if (typeof src.notify === "boolean") dst.notify = src.notify;
    return dst;
  }

  // 连点几个开关 = 一次上传。200ms 足够把一轮点击并成一份
  function sharedPrefsQueue(patch) {
    if (!patch) return;
    var p = _sharedPrefs.pending || { prefs: {}, import: {}, notify: null };
    sharedMerge(p, patch);
    // 白名单把这一批全滤掉了（只改了角标/上限/模块/视图状态）→ 根本不用上传，
    // 否则 rev 会为一次「本机看法」白白 +1
    if (!Object.keys(p.prefs).length && !Object.keys(p.import).length && typeof p.notify !== "boolean") {
      return;
    }
    _sharedPrefs.pending = p;
    clearTimeout(_sharedPrefs.timer);
    _sharedPrefs.timer = setTimeout(function () { sharedPrefsFlush(0); }, 200);
  }

  function sharedPrefsWarn(msg) {
    if (_sharedPrefs.warned) return;
    _sharedPrefs.warned = true;
    dpToast(tc("设置已在本机生效，但没能同步到服务器：" + msg + "（下次打开会以服务器版本为准）",
      "Applied on this device, but not synced: " + msg + " (the server copy wins next time you open)"),
      { duration: 8000 });
  }

  function sharedPrefsFlush(attempt) {
    if (_sharedPrefs.busy) return;
    var patch = _sharedPrefs.pending;
    if (!patch) return;
    _sharedPrefs.pending = null;
    _sharedPrefs.busy = true;
    // 以本机镜像为底，再把这次改动盖上去：调用方一般已经先写了本地，
    // 但 notify 这类单独 key 的也允许只传 patch（测试入口 / 将来的调用方）
    var doc = sharedDocNow();
    if (patch.prefs) Object.keys(patch.prefs).forEach(function (k) {
      if (!SHARED_PREF_KEYS[k]) return;
      doc.prefs[k] = patch.prefs[k];
    });
    if (patch.import) Object.keys(patch.import).forEach(function (k) { doc.import[k] = patch.import[k]; });
    if (typeof patch.notify === "boolean") doc.notify = patch.notify;
    dpMetaPut("prefs", doc, DP_META_TIMEOUT_SHORT_MS).then(function (r) {
      if (r && r.ok) {
        _sharedPrefs.busy = false;
        _sharedPrefs.warned = false;
        // 回写一次镜像：只传 patch、没先写本地的调用方（notify）也能对齐。
        // 但飞行中又有新改动时不回写 —— 那份 doc 比本地旧，会把刚点的值盖回去。
        if (!_sharedPrefs.pending) sharedPrefsAdopt(doc);
        if (_sharedPrefs.pending) sharedPrefsFlush(0);
        return;
      }
      if (r && r.stale) {
        // 别的设备先改过：服务器那份 + 本次（含飞行中又改的）字段，合完再写一次
        var extra = _sharedPrefs.pending;
        _sharedPrefs.pending = null;
        if (extra) sharedMerge(patch, extra);
        var srv = r.data && typeof r.data === "object" ? r.data : {};
        var merged = {
          prefs: Object.assign({}, srv.prefs || {}, patch.prefs || {}),
          import: Object.assign({}, srv.import || {}, patch.import || {}),
          notify: typeof patch.notify === "boolean" ? patch.notify
                : (typeof srv.notify === "boolean" ? srv.notify : sharedNotifyOn()),
        };
        delete merged.prefs.genderFilter;   // 性别偏好单独一份
        Object.keys(merged.prefs).forEach(function (k) {
          if (!SHARED_PREF_KEYS[k]) delete merged.prefs[k];   // 旧文件带来的角标/上限等，不回写
        });
        sharedPrefsAdopt(merged);
        if (attempt >= 1) {
          _sharedPrefs.busy = false;
          sharedPrefsWarn(tc("另一台设备同时在改", "another device is editing"));
          return;
        }
        dpMetaPut("prefs", merged, DP_META_TIMEOUT_SHORT_MS).then(function (r2) {
          _sharedPrefs.busy = false;
          if (r2 && r2.ok) {
            _sharedPrefs.warned = false;
            if (_sharedPrefs.pending) sharedPrefsFlush(0);
            return;
          }
          sharedPrefsWarn((r2 && r2.error) || tc("另一台设备同时在改", "another device is editing"));
        }, function (e) {
          _sharedPrefs.busy = false;
          sharedPrefsWarn((e && e.message) || String(e));
        });
        return;
      }
      _sharedPrefs.busy = false;
      sharedPrefsWarn((r && r.error) || tc("未知原因", "unknown"));
    }, function (e) {
      _sharedPrefs.busy = false;
      sharedPrefsWarn((e && e.message) || String(e));
    });
  }

  // 插件加载时拉一次（不挂在发现页上：筛选两项作用在演员页的发现 tab，发现页
  // 关着也可能被改过）。服务器有就以服务器为准；服务器还没有这份文件就用本机
  // 当前值建基线。读失败不拦页面：先用本机这份，改动会重试写并 toast。
  function sharedPrefsSync(force) {
    if (_sharedPrefs.ready && !force) return _sharedPrefs.ready;
    _sharedPrefs.ready = dpMetaGet("prefs").then(function (r) {
      if (!r) return false;
      _dpMetaRev.prefs = r.rev || 0;
      var d = r.data;
      var hasSrv = !!(d && typeof d === "object" &&
        ((d.prefs && Object.keys(d.prefs).length) ||
         (d.import && Object.keys(d.import).length) ||
         typeof d.notify === "boolean"));
      if (hasSrv) {
        var changed = sharedPrefsAdopt(d);
        // 只在「首屏拉取」时广播：页面可能已经挂了（超时后才回来），要按新设置重画。
        // 写冲突时的合并不能再广播 —— 那会把用户正在看的列表整个重查一遍。
        if (changed) {
          try { window.dispatchEvent(new CustomEvent("ssd:prefs-changed")); } catch (_) {}
        }
        return changed;
      }
      return dpMetaPut("prefs", sharedDocNow(), DP_META_TIMEOUT_SHORT_MS).then(function (w) {
        if (w && w.stale && w.data) return sharedPrefsAdopt(w.data);
        if (!w || !w.ok) sharedPrefsWarn((w && w.error) || tc("未知原因", "unknown"));
        return false;
      });
    }).catch(function (e) {
      console.warn("[SSD] shared prefs sync failed:", e);
      dpToast(tc("设置读取失败：" + ((e && e.message) || e) + "（先用本机这份）",
        "Could not read the shared settings: " + ((e && e.message) || e) + " (using this device's copy)"),
        { duration: 8000 });
      return false;
    });
    return _sharedPrefs.ready;
  }

  // ─── 剪贴板 ────────────────────────────────────────────────────────────
  // navigator.clipboard 只在 secure context（https 或 localhost）存在。用局域网 IP
  // 走 http 访问 Stash 时它是 undefined，直接 `navigator.clipboard.writeText(...)`
  // 会在同步阶段抛 TypeError —— 表现就是「点了完全没反应」，还不报错
  //（用户 2026-10-31：弹窗搜索资源里的复制磁力）。
  // 统一走这里：API 优先，不可用或被拒时回退 textarea + execCommand（不受该限制）。
  function copyText(text) {
    var legacy = function () {
      return new Promise(function (resolve, reject) {
        var ta = document.createElement("textarea");
        ta.value = text == null ? "" : String(text);
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-1000px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        var ok = false;
        try {
          ta.select();
          ta.setSelectionRange(0, ta.value.length);
          ok = document.execCommand("copy");
        } catch (_) { ok = false; }
        document.body.removeChild(ta);
        if (ok) resolve(); else reject(new Error("copy failed"));
      });
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).catch(legacy);
      }
    } catch (_) {}
    return legacy();
  }

  // ─── 轻量 toast（§5.2 撤销）─────────────────────────────────────────────
  // 只有一处用途也要有：忽略是"一按就消失"的操作，没有撤销入口等于误触即丢。
  var _toastEl = null, _toastTimer = 0;
  function dpToast(text, opts) {
    opts = opts || {};
    try {
      if (_toastEl) { _toastEl.remove(); _toastEl = null; }
      clearTimeout(_toastTimer);
      var t = document.createElement("div");
      t.className = "ssd-toast";
      var span = document.createElement("span");
      span.className = "ssd-toast-text";
      // 汇总类提示只需要三个符号，用 innerHTML 才能上色；其余一律 textContent
      // （用户输入 / 源站标题都可能带尖括号，不拼进 HTML）
      if (opts.html) span.innerHTML = opts.html;
      else span.textContent = text;
      t.appendChild(span);
      function close() {
        clearTimeout(_toastTimer);
        if (_toastEl === t) _toastEl = null;
        if (t.isConnected) t.remove();
      }
      if (opts.title) span.title = opts.title;
      if (opts.actionText && typeof opts.onAction === "function") {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "ssd-toast-act";
        b.textContent = opts.actionText;
        b.onclick = function () { close(); opts.onAction(); };
        t.appendChild(b);
      }
      document.body.appendChild(t);
      _toastEl = t;
      requestAnimationFrame(function () { if (t.isConnected) t.classList.add("show"); });
      _toastTimer = setTimeout(close, opts.duration || 4000);
      return close;
    } catch (_) { return function () {}; }
  }

  // 入库汇总：三个圆形符号 + 数字（用户 2026-10-29）。原来拼的是
  // 「成功 10 · 跳过 1 · 失败 1 · 新建演员 8 位」，一句话四个数字，读完还得
  // 自己判断要不要重试；现在一眼看颜色就知道，失败项本来就留在选择集里。
  // 三项都显示（含 0）：固定宽度，绝不因为「这次没有失败」而变短变长。
  function importSummaryHtml(ok, skip, failed, perfSkipped) {
    function cell(cls, mark, n, title) {
      return '<span class="ssd-sum ' + cls + '"' + (title ? ' title="' + title + '"' : "") + '><i>' +
        mark + "</i>" + (n || 0) + "</span>";
    }
    return '<span class="ssd-sums">' +
      cell("ok", "✓", ok) + cell("skip", "!", skip) + cell("err", "✕", failed) +
      // 性别偏好剪掉的演员数（用户 2026-11-28）：多选批量入库不弹预览，
      // 只能靠这条 toast 说明「为什么入库后少了几个人」
      (perfSkipped ? cell("skip", "⚲", perfSkipped,
        tc("已按性别偏好跳过 " + perfSkipped + " 位演员",
           perfSkipped + " performer(s) skipped by gender preference")) : "") +
      "</span>";
  }

  // ─── 返回键先关弹窗（论坛 p0rnb0x 2026-10-29 反馈）───────────────────────
  // 手机上按系统返回键时，Stash 的路由会把整个插件页退掉 —— 弹窗还开在上面就
  // 直接跳回进入插件页之前的页面，用户得重新找一遍入口。这里加一层垫片：
  //   打开弹窗 → 压一条**同 URL** 的 history 记录；
  //   返回键 → 退掉的是我们这条（pathname 没变，路由其实没动），在 popstate 里
  //            关掉最上层弹窗，页面留在原地；
  //   自己按 × 关 → 把这条记录 back 掉，否则用户以后要多按一次返回键才走得掉。
  // 只在能 pushState 成功时才登记（压不进去就退化成「只能用 × 关」，
  // 绝不劫持返回键）。
  var _backLayers = [];
  var _backSeq = 0;
  var _backEcho = 0;   // 我们自己发起 history.back() 时预期收到几次 popstate

  var modalBack = {
    hold: function (closeFn) {
      var layer = { id: ++_backSeq, close: closeFn, byBack: false };
      try {
        history.pushState({ ssdBack: layer.id }, "", location.href);
      } catch (e) {
        return 0;
      }
      _backLayers.push(layer);
      return layer.id;
    },
    // 弹窗在原地重建（如入库字段弹窗「全选」）时复用同一条垫层，但 close 是新的
    // 闭包 —— 不换掉的话返回键会去调已经拆掉的旧 overlay，表现成「垫层被吃掉、
    // 弹窗还开着」。rebind 只换回调，不动 history，所以不会多压一条记录。
    rebind: function (id, closeFn) {
      if (!id) return false;
      for (var k = _backLayers.length - 1; k >= 0; k--) {
        if (_backLayers[k].id === id) { _backLayers[k].close = closeFn; return true; }
      }
      return false;
    },
    release: function (id) {
      if (!id) return;
      var i = -1;
      for (var k = _backLayers.length - 1; k >= 0; k--) {
        if (_backLayers[k].id === id) { i = k; break; }
      }
      if (i === -1) return;
      var layer = _backLayers[i];
      _backLayers.splice(i, 1);
      if (layer.byBack) return;      // 这条已经被返回键退掉了
      _backEcho++;
      try { history.back(); } catch (e) { _backEcho--; }
    },
  };

  window.addEventListener("popstate", function () {
    if (_backEcho > 0) { _backEcho--; return; }
    if (!_backLayers.length) return;   // 不是我们压的条目 → 正常退页
    var layer = _backLayers[_backLayers.length - 1];
    layer.byBack = true;
    try { if (layer.close) layer.close(); } catch (e) { console.error("[SSD] close on back:", e); }
    var idx = _backLayers.indexOf(layer);
    if (idx !== -1) _backLayers.splice(idx, 1);   // close 没走 release 时的兜底
  });

  window.SSD = {
    version: PLUGIN_VERSION,
    // K7：「在库中」标签当链接用（发现页的卡片也调这个）
    ownedLabelClick: ownedLabelClick,
    // K7 的匹配器（纯函数，测试探针用；不改状态）
    titleMatch: { norm: lmNorm, how: lmTitleHow, byTitle: lmByTitle },
    // 翻页后把列表顶部拉回视口（发现页的 render({top:true}) 走同一套吸顶偏移算法）
    scrollListTop: scrollListTop,
    // GraphQL
    callGQL: callGQL,
    // 插件操作（自动带 lang）。发现页设置要拉 Whisparr 档案列表，复用它
    runPluginOp: runPluginOp,
    // internal URL builder (respects sub-path deployments — see appUrl)
    appUrl: appUrl,
    callBoxGQL: callBoxGQL,
    // box 演员详情：弹层与入库共用一次请求（见 BOX_PERF_DETAIL_QUERY 处注释）
    boxPerfDetail: boxPerfDetail,
    // 发现页把自己的「库内演员映射」交给场景弹窗的头像卡（见 setLocalPerformerMaps）
    setLocalPerformerMaps: setLocalPerformerMaps,
    // 两处「忽略」按钮共用的外观（场景详情弹窗 / 演员详情弹层）
    banButton: ssdBanButton,
    // 共享元数据通道（关注/忽略/性别偏好/已读）：四份数据、一张 rev 表
    dpMeta: {
      rev: _dpMetaRev, get: dpMetaGet, put: dpMetaPut, patch: dpMetaPatch,
      merge: dpMetaMerge,
      reload: dpMetaReload,
      resetAll: dpMetaReset,
      setRev: function (name, rev) { _dpMetaRev[name] = rev || 0; },
    },
    // 忽略记录的跨设备同步（发现页关掉时，发现 tab 靠它拿服务器那份）
    ignoreSync: ignoreSyncShared,
    // 发现页设置跨设备（meta-prefs.json）：入库字段 / 通用 / 筛选 / Whisparr / 通知
    dpSharedPrefs: {
      sync: sharedPrefsSync,
      patch: sharedPrefsQueue,
      doc: sharedDocNow,
      adopt: sharedPrefsAdopt,
      // 初始化插件前停掉排队写：避免刚清完服务器又被 200ms 的队列补回一份
      cancel: function () {
        if (_sharedPrefs.timer) { clearTimeout(_sharedPrefs.timer); _sharedPrefs.timer = 0; }
        _sharedPrefs.pending = null;
      },
    },
    // TPDB REST fallback（列表接口故障）
    callBoxSceneList: callBoxSceneList,
    callBoxPerformerList: callBoxPerformerList,
    isTPDBBox: isTPDBBox,
    // 性别偏好（2026-11-28）：发现页与入库流程共用同一份判断
    dpGenderFilter: dpGenderFilter,
    genderAllowed: genderAllowed,
    scenePassesGender: scenePassesGender,
    tpdbGender: tpdbGender,
    TPDB_MAX_PAGES_BATCH: TPDB_MAX_PAGES_BATCH,
    // 单批演员数：TPDB 用 400（数字 id，URL ~8KB）；GQL 源仍走 PERFORMER_BATCH
    TPDB_PERF_BATCH: TPDB_PERF_BATCH,
    // per_page 上限自学习（2026-12-09）：学到的值只按 6h TTL 过期，没有「立即重探」入口
    tpdbPerPage: tpdbPerPage,
    // 本轮刷新内的 path 备忘（2026-12-11），refreshAll 开头清
    tpdbMemoReset: tpdbMemoReset,
    // 演员解析进度（2026-12-11）：{busy, done}，只给「排队中 vs 源没响应」分口径用
    tpdbProgress: tpdbProgress,
    boxRateLimiter: _boxRateLimiter,
    // 失败原因槽位（2026-12-09）：取数层把 kind/status 记在这里，页面层用 null 的原位
    // 换成带原因的错误，别再统一成「Unknown error (partial fetch failure)」
    boxFailOf: boxFailOf,
    boxFailNote: boxFailNote,
    // config
    getStashBoxes: getStashBoxes,
    getPluginSettings: getPluginSettings,
    clearConfigCache: clearConfigCache,
    // i18n / dates
    tc: tc,
    isZh: isZh,
    localDateStr: localDateStr,
    recentCutoffDate: recentCutoffDate,
    previewCutoffDate: previewCutoffDate,
    // boxes
    brandNameForEndpoint: brandNameForEndpoint,
    boxSceneUrl: boxSceneUrl,
    boxWebBase: boxWebBase,
    BOX_SCENE_FIELDS: BOX_SCENE_FIELDS,
    BOX_TIMEOUT_MS: BOX_TIMEOUT_MS,
    boxErrText: boxErrText,
    // rendering (buildSceneCard/isSceneOwned accept a ctx/keys override)
    buildSceneCard: buildSceneCard,
    buildSceneTable: buildSceneTable,
    layoutCardGrid: layoutCardGrid,
    openModal: openModal,
    isSceneOwned: isSceneOwned,
    // 番号判重开关（yml codeDedupe）：同步判定，读的是上次设置校正过的缓存
    codeDedupeOn: codeDedupeOn,
    // UI atoms
    makeChip: makeChip,
    makePanelBtn: makePanelBtn,
    panelIcon: panelIcon,
    panelDesc: panelDesc,
    panelNote: panelNote,
    buildSourceRow: buildSourceRow,
    // events
    SCENE_SAVED_EVENT: SCENE_SAVED_EVENT,
    // 剪贴板：局域网 http 访问时 navigator.clipboard 是 undefined，统一走这里
    copyText: copyText,
    // 图片失败负缓存（发现页刷新按钮清空：换节点 / 网络恢复后封面要能回来）
    clearAllImgFail: clearAllImgFail,
    // ignore records (§3) + undo toast
    dpIgnore: dpIgnore,
    toast: dpToast,
    // 批量入库结束的汇总（三个符号 + 数字），发现页与演员页 tab 共用
    importSummary: importSummaryHtml,
    // 入库字段开关（§C6）默认值 + 演员入库弹窗（discover.js 的演员弹层用）
    dpImport: dpImport,
    openImportPerformer: openPerformerImportDialog,
    // 演员批量入库（多选「入库」时用，不弹预览 —— 用户 2026-10-29）
    batchAddPerformers: batchAddPerformers,
    // 场景入库弹窗的提交半边（批次7 批量入库复用，不吃弹窗）
    planSceneImport: planSceneImport,
    submitSceneImport: submitSceneImport,
    pickFromPrefs: pickFromPrefs,
    // 贴顶环境（顶栏高度 / 页面底色）：发现页挂载时再量一次，防止插件脚本
    // 早于 Stash 顶栏就绪时量到 0
    syncStickyEnv: syncStickyEnv,
    // 搜索结果排序/折叠（纯本地计算，导出只为实测与回归）
    rankSearchResults: rankSearchResults,
    renderSearchResults: renderSearchResults,
    // follow polling (force = bypass the 6h throttle; used after favorites import)
    pollFollowed: dpPollFollowed,
    // 返回键先关弹窗（discover.js 的四个弹窗复用同一套垫片）
    modalBack: modalBack,
    // 弹层滚到边界别把背后页面带走（场景详情弹窗与 discover.js 的弹层共用）
    guardScrollChain: guardScrollChain,
    // 点遮罩关闭 + 防误触（七个弹层共用）
    bindOverlayClose: bindOverlayClose,
    // 标签筛选（演员/工作室 tab 与发现页共用同一套规则/面板；发现页只借
    // tfMount/tfNewRules/tfNewUi/tfCollect，筛选函数由它自己实现）
    tagFilter: {
      key: tfKey,
      has: tfHas,
      newRules: tfNewRules,
      newUi: tfNewUi,
      count: tfCount,
      active: tfActive,
      isActive: tfActive,   // 发现页按 isActive 这个名字取（两处命名统一前它一直用这个）
      state: tfState,
      matches: tfMatches,
      collect: tfCollect,
      cycle: tfCycle,
      clear: tfClear,
      mount: tfMount,
      // 带标签问源站（K4）
      sig: tfSigOf,
      askOn: askTagsOnBox,
      criterion: tagCriterion,
      remember: tagIdsRemember,
      boxSearch: boxTagSearch,
      missing: tagMissingText,
      loadSig: function () { return _state.tagLoadSig; },
    },
    // 发行时间范围（K2）：tab 工具栏用它，发现页与后续「累计热度」共用同一套
    // key 语义与日期补偿，别各写一份
    range: {
      days: DR_DAYS,
      minDate: DR_MIN_DATE,
      validDate: drValidDate,
      cutoff: drCutoff,
      dayBefore: drDayBefore,
      defaultSince: drDefaultSince,
      mount: drMount,
      recentCut: tabRecentCut,
      set: setTabRange,
      skips: tabSortSkips,       // 按热度排时这个源要不要跳过（TPDB）
      skippedNames: tabSkippedNames,
      noPopNames: tabNoPopNames,
    },
    // 源不支持 POPULARITY（stash-box 0.9 之前）：发现页「累计热度」用它分辨
    // 「重试没用，切回近期热门」，与 tab 的自动回退同一判据
    isNoPopularityError: isNoPopularityError,
  };

  // ─── Discover nav entry + route shell (synchronous top-level registration) ─
  // The nav button and the /plugins/stashDiscover route MUST be registered in
  // the same wave as every other plugin's patches (synchronously at plugin-
  // script load, before React's first render — the pattern LockdownI18n and
  // stash-curator use). discover.js loads one settings-fetch later and would
  // lose that race intermittently, so the MAIN JS owns the registration and a
  // lightweight React shell; discover.js only supplies the page component via
  // window.SSD.discoverMount + the "ssd:discover-ready" event.
  // The enableDiscoverPage yml setting is cached in localStorage so this
  // synchronous decision matches the last known state; maybeLoadDiscover's
  // async fetch refreshes the cache and corrects within one load.
  var DISCOVER_CACHE_KEY = "SSD:discoverOn";

  function discoverCachedOn() {
    try { return localStorage.getItem(DISCOVER_CACHE_KEY) !== "0"; } catch (_) { return true; }
  }

  // ─── Follow polling (§6.4) ─────────────────────────────────────────────────
  // Opening Stash (any page) triggers one lightweight check, throttled to one
  // per 6h across sessions (poll.v1). Before querying it re-reads the two inputs
  // another device can change — 发现页源设置 + 关注名单（dpPollSyncInputs，各读
  // 一份服务器 meta-*.json）。Then it queries ONLY followed performers on the ONE
  // active source: prefs.source（endpoint 全等）→ yml preferredBox（endpoint 子串）
  // → boxes[0]。一律按域名比，**不看 box 名**（名字只用于下拉展示）；
  // 指定了源却匹配不上就整轮不发请求、不写 poll.v1、角标保持 —— 不回退其他源
  // （2026-12-08 定）。Counts unread new scenes with the same performer×scene
  // semantics as the discover page, then writes unread.v1 and fires
  // "ssd:unread-changed". The discover page's full pipeline stays the source of
  // truth — opening it re-syncs the badge at zero extra cost. Local ownership /
  // linked filtering uses the discover page's owned.v1 / linked.v1 snapshots
  // (now in IndexedDB, see pollLocalSnap).
  // 失败不写 poll.v1、不覆盖角标（不 stamp 0）；源不存在不发请求。
  var DP_FOLLOW_KEY = "SSD:dp:follow.v1";
  var DP_READ_KEY = "SSD:dp:read.v1";
  var DP_POLL_KEY = "SSD:dp:poll.v1";
  var DP_UNREAD_KEY = "SSD:dp:unread.v1";
  var DP_NOTIFY_KEY = "SSD:dp:notify"; // "0" = muted (P6 settings UI writes it)
  var DP_PREFS_KEY = "SSD:dp:prefs"; // discover page prefs (active source lives here)
  var DP_POLL_MIN_MS = 6 * 3600 * 1000;
  // 已读过期与 discover.js 的 readTtlMs() 同口径：回看窗口 + 7 天，窗口不限
  // 时给 10 年。轮询直接 parse read.v1、不走页面的 readStore()，所以判定要在
  // 这里再做一次，否则窗口内读过的会被当成已读一直扣减（用户 2026-11-06）。
  var DP_READ_TTL_MIN_MS = 7 * 24 * 3600 * 1000;
  var DP_LOOKBACK_DEFAULT = 30;
  function dpReadTtlMs() {
    var days = DP_LOOKBACK_DEFAULT;
    try {
      var p = JSON.parse(localStorage.getItem(DP_PREFS_KEY) || "null") || {};
      var v = parseInt(p.recentDays, 10);
      if (!isNaN(v) && v >= 0) days = v;
    } catch (_) {}
    if (!days) return 3650 * 24 * 3600 * 1000;
    return Math.max(DP_READ_TTL_MIN_MS, (days + 7) * 24 * 3600 * 1000);
  }
  // unread.v1 的计数口径版本（与 discover.js emitUnread 里写的 v 同步）。
  // 口径变了缓存还是旧数字时，启动那次轮询要绕过 6h 节流立刻重算。
  var DP_UNREAD_V = 3;

  function dpCachedUnread() {
    try {
      var o = JSON.parse(localStorage.getItem(DP_UNREAD_KEY) || "null");
      return (o && typeof o.n === "number") ? o.n : 0;
    } catch (_) { return 0; }
  }

  // 角标要和关注页同口径，就得知道「本地已拥有」和「本地演员有没有链到这个源」。
  // 发现页把这两份数据写在 owned.v1 / linked.v1。2026-12-02 起它们搬进了
  // IndexedDB（ssdDiscoverCache/cache，gzip），写入成功后 localStorage 那份会被删掉
  // —— 只读 localStorage 会恒为 null，等于这两道过滤全关（实测 2026-12-08：
  // localStorage 只剩 poll/follow/unread/read，owned/linked 只在 IDB 里）。
  // 这里不套发现页的 TTL（owned 10min / linked 1h）：轮询 6h 才跑一次，TTL 内几乎
  // 必然过期；读旧快照也比「干脆不过滤」准。任一份缺失 → null，不加过滤。
  var POLL_IDB_NAME = "ssdDiscoverCache", POLL_IDB_STORE = "cache";
  var _pollIdbP = null;
  // 不带版本号打开：发现页以后升 IDB_VER 也不会把这里顶成 VersionError。
  function pollIdbOpen() {
    if (_pollIdbP) return _pollIdbP;
    _pollIdbP = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined" || !indexedDB) { resolve(null); return; }
      var req;
      try { req = indexedDB.open(POLL_IDB_NAME); } catch (_) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(POLL_IDB_STORE)) {
          var os = db.createObjectStore(POLL_IDB_STORE, { keyPath: "key" });
          os.createIndex("host", "host", { unique: false });
          os.createIndex("at", "at", { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = req.onblocked = function () { resolve(null); };
    });
    return _pollIdbP;
  }

  function pollIdbRec(key) {
    return pollIdbOpen().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var out = null;
        try {
          var tx = db.transaction(POLL_IDB_STORE, "readonly");
          var rq = tx.objectStore(POLL_IDB_STORE).get(key);
          rq.onsuccess = function () { out = rq.result || null; };
          tx.oncomplete = function () { resolve(out); };
          tx.onerror = tx.onabort = function () { resolve(null); };
        } catch (_) { resolve(null); }
      });
    }).catch(function () { return null; });
  }

  // payload 是 gz 过的 ArrayBuffer（没压缩能力时是原文 string）
  function pollRecText(rec) {
    if (!rec || !rec.payload) return Promise.resolve(null);
    if (!rec.gz) return Promise.resolve(String(rec.payload));
    if (typeof DecompressionStream !== "function" || typeof Blob !== "function") return Promise.resolve(null);
    try {
      var s = new Blob([rec.payload]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Response(s).text().catch(function () { return null; });
    } catch (_) { return Promise.resolve(null); }
  }

  function pollSnapDoc(endpoint, name) {
    var host;
    try { host = new URL(endpoint).host; } catch (_) { host = String(endpoint || ""); }
    var key = "SSD:dp:" + host + ":" + name;
    return pollIdbRec(key).then(function (rec) {
      return pollRecText(rec).then(function (text) {
        if (!text) return null;
        try { return JSON.parse(text); } catch (_) { return null; }
      });
    }).then(function (doc) {
      if (doc) return doc;
      // 迁移前的旧位置；IDB 被禁用时这里是唯一来源
      try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (_) { return null; }
    });
  }

  function pollLocalSnap(endpoint) {
    return Promise.all([
      pollSnapDoc(endpoint, "owned.v1"),
      pollSnapDoc(endpoint, "linked.v1"),
    ]).then(function (rs) {
      var oe = rs[0];
      if (!oe || !oe.keys || typeof oe.keys !== "object") return null;
      var linked = {};
      ((rs[1] && rs[1].performers) || []).forEach(function (p) { if (p && p.stashId) linked[String(p.stashId)] = true; });
      return { owned: oe.keys, linked: linked };
    }).catch(function () { return null; });
  }

  function dpWriteUnread(n) {
    try { localStorage.setItem(DP_UNREAD_KEY, JSON.stringify({ n: n, at: Date.now(), v: DP_UNREAD_V })); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent("ssd:unread-changed", { detail: n })); } catch (_) {}
  }

  function notifyMuted() {
    try { return localStorage.getItem(DP_NOTIFY_KEY) === "0"; } catch (_) { return false; }
  }

  function dpPollFollowed(force) {
    var proceed = false;
    try {
      if (!discoverCachedOn()) return Promise.resolve(0);
      if (notifyMuted()) return Promise.resolve(0); // §6.4: muted → skip poll, hide badge
      var last = 0;
      try { last = ((JSON.parse(localStorage.getItem(DP_POLL_KEY) || "null") || {}).lastAt) || 0; } catch (_) {}
      // 缓存里的值是旧口径算的（比如那会儿过期已读还在当已读）→ 不受 6h 节流
      // 限制，启动就重算一次，否则角标会一直顶着个错数字。
      var cachedV = 0;
      try { cachedV = ((JSON.parse(localStorage.getItem(DP_UNREAD_KEY) || "null") || {}).v) || 0; } catch (_) {}
      proceed = force || !last || Date.now() - last >= DP_POLL_MIN_MS || cachedV !== DP_UNREAD_V;
    } catch (_) {}
    if (!proceed) return Promise.resolve(dpCachedUnread());

    // 取数新鲜度（用户 2026-12-08）：角标是用浏览器缓存跑的，但「发现页源」和
    // 「关注名单」都可能被另一台设备改过 —— A 浏览器设了源 X、B 改成 Y，服务器
    // 已更新；此时开 A 的 Stash 但不进发现页，直接拿旧缓存算出来的就是 X 和旧
    // 名单的角标。所以过 6h 节流、真正要查之前，先把这两份各读一次服务器
    // （meta-prefs.json / meta-follow.json）—— 每 6 小时最多两次小请求，不是
    // 「每次开页面都读」。读失败就沿用本机缓存，不拦角标。
    return dpPollSyncInputs().then(function () { return dpPollRun(); });
  }

  // 轮询前对一次服务器：源设置（sharedPrefsSync，本身 memoized）+ 关注名单。
  function dpPollSyncInputs() {
    var jobs = [];
    try {
      if (SSD.dpSharedPrefs && SSD.dpSharedPrefs.sync) jobs.push(SSD.dpSharedPrefs.sync());
    } catch (_) {}
    jobs.push(dpFollowSyncOnce());
    return Promise.all(jobs).catch(function () { return false; });
  }

  // 关注名单跨设备（plugin-data/stashDiscover/meta-follow.json）：服务器有就以
  // 服务器为准写回本地镜像（与发现页 followBootstrap 同口径；这里只拉不传，
  // 不在非插件页做「服务端为空就上传本机」的一次性迁移）。读失败/为空 → 保持
  // 本机缓存，不把角标算成 0。
  function dpFollowSyncOnce() {
    return dpMetaGet("follow", DP_META_TIMEOUT_SHORT_MS).then(function (r) {
      if (!r || !r.data || !r.data.performers) return false;
      _dpMetaRev.follow = r.rev || 0;
      var srv = r.data.performers;
      var cur = null;
      try { cur = (JSON.parse(localStorage.getItem(DP_FOLLOW_KEY) || "null") || {}).performers || null; } catch (_) {}
      if (JSON.stringify(srv) === JSON.stringify(cur)) return false;
      try { localStorage.setItem(DP_FOLLOW_KEY, JSON.stringify({ performers: srv })); } catch (_) {}
      return true;
    }).catch(function () { return false; });
  }

  // ── 轮询状态（poll.v1）──────────────────────────────────────────────────
  // 2026-12-11 扩成 { lastAt, watermark, fullAt, scenes[] }，旧结构 { lastAt } 照读：
  //  · watermark  已计入角标的水位 = 见过的「≤今天」的 release_date 最大值。下轮只查
  //               date > watermark；**预告永不进水位**，否则水位被推到未来会静默漏片。
  //  · fullAt     上次全窗口对账时间，超过 7 天强制跑一次全窗口（增量必漏三类：
  //               后补挂演员、release_date 往早改、源站删下架）。
  //  · scenes     窗口内场景的本地镜像（最小字段 {i:id,d:release_date,p:[关注内演员],c:code}）。
  //               必须存：角标是「窗口内还有多少未读」的绝对数，只数增量会让老未读
  //               突然消失（打开一次角标从 5 掉到 1）。镜像同时兼任早停的已知集。
  //  · 预告不需要单独存 —— 它就在镜像里，跨天后 release_date 到今天就自然被计入。
  var DP_POLL_MIRROR_MAX = 2000;
  var DP_POLL_RECONCILE_MS = 7 * 24 * 3600 * 1000;

  function dpPollState() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(DP_POLL_KEY) || "null"); } catch (_) {}
    s = s || {};
    return {
      lastAt: s.lastAt || 0,
      watermark: s.watermark || null,
      fullAt: s.fullAt || 0,
      scenes: Array.isArray(s.scenes) ? s.scenes : [],
      // 镜像路径（2026-12-11）：上次算角标时的 catalog.rev 与 host。
      // rev 没变 = 服务端镜像没动过 → 连块都不用拉。
      syncRev: (typeof s.syncRev === "number") ? s.syncRev : -1,
      syncHost: s.syncHost || "",
      // 上次观察到的 catalog 写回时间（ms）：发现页页头在 6–12 小时档显示它
      genAt: (typeof s.genAt === "number") ? s.genAt : 0,
    };
  }
  function dpPollSaveState(s) {
    try { localStorage.setItem(DP_POLL_KEY, JSON.stringify(s)); } catch (_) {}
  }

  // 写回状态时保留 watermark / scenes / syncRev 等富字段，只推 lastAt（旧实现整份
  // 覆盖成 { lastAt }，会把增量水位一并抹掉）
  function dpPollStamp(n, patch) {
    var st = dpPollState();
    st.lastAt = Date.now();
    if (patch) {
      if (patch.watermark) st.watermark = patch.watermark;
      if (patch.fullAt) st.fullAt = patch.fullAt;
      if (patch.scenes) st.scenes = patch.scenes;
      if (typeof patch.syncRev === "number") st.syncRev = patch.syncRev;
      if (patch.syncHost) st.syncHost = patch.syncHost;
      if (patch.genAt) st.genAt = patch.genAt;
    }
    dpPollSaveState(st);
    dpWriteUnread(n);
    return n;
  }

  // 「这轮该查哪个源、关注了谁」：旧路径与镜像路径共用一份（口径不能分叉）。
  // 源一律按域名（endpoint）比，不看 box 名；顺序 prefs.source → yml preferredBox → 第一个源。
  function dpPollContext() {
    return Promise.all([getStashBoxes(), getPluginSettings()]).then(function (res) {
      var boxes = res[0] || [];
      var settings = res[1] || {};
      // 角标属于发现页：窗口取发现页设置（SSD:dp:prefs），与发现页关注列表同口径
      var prefs = {};
      try { prefs = JSON.parse(localStorage.getItem(DP_PREFS_KEY) || "null") || {}; } catch (_) {}
      var recentDays = parseInt(prefs.recentDays, 10);
      if (isNaN(recentDays) || recentDays < 0) recentDays = 30; // 发现页默认短窗
      var cutoff = recentDays > 0 ? localDateStr(new Date(Date.now() - recentDays * 86400000)) : null;

      var wanted = String(prefs.source || "").trim().toLowerCase();
      var box = null;
      if (wanted) {
        boxes.forEach(function (b) { if (!box && String(b.endpoint).toLowerCase() === wanted) box = b; });
        // 存着的源已经不在了（换实例/删源）→ 不发请求、不写 poll.v1、角标保持
        if (!box) return null;
      } else {
        var frag = String(settings.preferredBox || "").trim().toLowerCase();
        if (frag) {
          boxes.forEach(function (b) { if (!box && String(b.endpoint).toLowerCase().indexOf(frag) !== -1) box = b; });
        }
        if (!box) box = boxes[0] || null;
      }
      if (!box) return null;

      var ep = String(box.endpoint).toLowerCase();
      var list = {};
      try { list = (JSON.parse(localStorage.getItem(DP_FOLLOW_KEY) || "{}") || {}).performers || {}; } catch (_) {}
      var mine = [], seenId = {};
      Object.keys(list).forEach(function (k) {
        var f = list[k] || {};
        if (String(f.endpoint || "").toLowerCase() !== ep) return;
        var sid = String(f.stashId || k);
        if (seenId[sid]) return;
        seenId[sid] = true;
        mine.push(sid);
      });
      return { box: box, ep: ep, mine: mine, recentDays: recentDays, cutoff: cutoff, prefs: prefs };
    });
  }

  // 未读计数（两条路径共用一份口径）：performer×scene，剔已读（含过期）、已忽略、
  // 本地已拥有、「本地演员没链到这个源」、以及关闭时的预告。
  // scenes 两种形状都吃：查询结果 {performers:[{performer:{id}}]} 与镜像块 {performers:[id]}。
  function dpCountUnread(ep, mine, scenes, skipPrev, today) {
    var marks = {};
    try { marks = ((JSON.parse(localStorage.getItem(DP_READ_KEY) || "null") || {}).marks) || {}; } catch (_) {}
    var marksAt = Date.now(), readTtl = dpReadTtlMs();
    function readFresh(key) {
      var at = marks[key];
      return !!at && (marksAt - at) <= readTtl;
    }
    var ignScenes = {}, ignPerfs = {};
    try {
      ignScenes = SSD.dpIgnore.scenes();
      ignPerfs = SSD.dpIgnore.performers();
    } catch (_) {}
    var set = {};
    mine.forEach(function (id) { set[String(id)] = true; });
    return pollLocalSnap(ep).then(function (snap) {
      var n = 0;
      (scenes || []).forEach(function (sc) {
        if (skipPrev && sc.release_date && sc.release_date > today) return;
        var sceneKey = ep + ":" + String(sc.id || "").toLowerCase();
        if (ignScenes[sceneKey]) return;
        if (readFresh(sceneKey)) return;
        // 关注页的管线会剔除「本地已拥有」的场景（stash_id 键 + 开关打开时的 code 键）。
        // 角标不剔的话就是「角标 2、关注页一片空白」（用户 2026-11-02）。
        if (snap) {
          if (snap.owned[sceneKey]) return;
          if (sc.code && codeDedupeOn() &&
              snap.owned["code:" + String(sc.code).trim().toLowerCase()]) return;
        }
        ((sc.performers || [])).forEach(function (pf2) {
          var pid = (pf2 && pf2.performer) ? pf2.performer.id : pf2;
          if (!pid || !set[String(pid)]) return;
          // 同上：本地演员没链到这个源，关注页那个分组根本不会出现
          if (snap && !snap.linked[String(pid)]) return;
          if (ignPerfs[ep + ":" + String(pid).toLowerCase()]) return;
          n++;
        });
      });
      dpWriteUnread(n);
      return n;
    });
  }

  // ── 镜像路径（2026-12-11，主路径）──────────────────────────────────────
  // 角标 = 「镜像窗口内的未读」，与发现页同源同口径。步骤只有三步：
  //   ① 读 catalog（约 1KB）；镜像不存在或过期 → 让 py 补一轮 `sync_fetch incr`
  //   ② catalog.rev 与上次算角标时一致 → 服务端没动过，连块都不拉，角标保持
  //   ③ rev 变了 → 拉全部块（窗口内约 1MB），在本地按同口径数一遍
  // 这样浏览器不再自己发 per-performer 增量查询，也没有本地水位/镜像要维护。
  var DP_SYNC_REFRESH_MS = 6 * 3600 * 1000;   // 镜像超过这么久就让 py 补一轮

  function dpSyncHost(ep) {
    try { return new URL(ep).host; } catch (_) { return String(ep || ""); }
  }

  function dpSyncCatalog(host) {
    return runPluginOp({ mode: "chunk_get", host: host }).then(function (r) {
      return (r && r.catalog) || null;
    });
  }

  function dpPollSyncRun(ctx) {
    var host = dpSyncHost(ctx.ep);
    var st0 = dpPollState();
    // 本轮观察到的 catalog 写回时间（ms）：页头在 6–12 小时档显示的就是它
    var genMs = 0;
    function genOf(cat) {
      var g = cat ? Number(cat.generatedAt || 0) : 0;
      // py 写的是秒级时间戳（实测 1797002728），前端一律按毫秒比 —— 不换算会永远判过期
      if (g && g < 1e11) g *= 1000;
      return g;
    }
    return dpSyncCatalog(host).then(function (cat) {
      genMs = genOf(cat);
      // 窗口口径（2026-12-12 实测修）：镜像落在 plugin-data 里、跨设备共享，轮询**完全不碰窗口**
      // —— 收窄会把别人的长窗镜像裁掉（实测 catalog.windowDays 被改成 7、7 块掉到 4 块），
      // 加宽走 incr 又补不上历史（incr 只从水位退一天）。窗口变化一律交给发现页：
      // 它按「窗口变大 / 无 catalog → full，变小 → incr」处理（§6#7）。轮询只按「镜像太旧」补一轮。
      var catDays = cat ? Number(cat.windowDays || 0) : 0;
      var stale = !cat || !genMs || (Date.now() - genMs) > DP_SYNC_REFRESH_MS;
      if (!stale) return cat;
      var fetchDays = cat ? catDays : (Number(ctx.recentDays) || 0);
      return runPluginOp({ mode: "sync_fetch", host: host, syncMode: "incr", windowDays: fetchDays })
        .then(function (r) {
          var src = (r && r.sources && r.sources[0]) || null;
          if (src && src.ok === false) throw new Error(String(src.error || "sync_fetch failed"));
          return dpSyncCatalog(host);
        })
        .then(function (cat2) { genMs = genOf(cat2); return cat2; });
    }).then(function (cat) {
      if (!cat) return dpCachedUnread();
      var rev = Number(cat.rev || 0);
      if (rev > 0 && st0.syncRev === rev && st0.syncHost === host) {
        // 服务端没动过：连块都不拉，只把观察到的 catalog 时间记下来给页头
        return dpPollStamp(dpCachedUnread(), { syncRev: rev, syncHost: host, genAt: genMs });
      }
      return dpPollScenes(host, cat).then(function (scenes) {
        if (!scenes || !scenes.length) return dpCachedUnread();
        // 镜像可能比本机窗口宽（另一台设备加宽过）→ 计数前按本机 cutoff 剔一遍下界，
        // 否则短窗用户的角标会把镜像里窗口外的片也算进来（与发现页口径不符）
        if (ctx.cutoff) {
          scenes = scenes.filter(function (sc) {
            return !(sc && sc.release_date && sc.release_date < ctx.cutoff);
          });
          if (!scenes.length) return dpCachedUnread();
        }
        var skipPrev = ctx.prefs.notifyPreviewScenes !== true;
        var pollToday = localDateStr(new Date());
        return dpCountUnread(ctx.ep, ctx.mine, scenes, skipPrev, pollToday).then(function (n) {
          return dpPollStamp(n, { syncRev: rev, syncHost: host, genAt: genMs });
        });
      });
    }).catch(function (e) {
      // 失败：不写 poll.v1、不覆盖角标（与旧路径同约定）
      console.warn("[SSD] follow poll via mirror failed:", e);
      return dpCachedUnread();
    });
  }

  // 本轮要数的场景：优先让 sync 层按 catalog 哈希**只拉变化块**、再与本机块拼装
  //（换设备时本机一块没有，自然是全量拉，但只走 plugin-data，不发源站查询）。
  // 不在发现页时没有 sync 层（它是那页的依赖），才退回旧的「整份块拉回浏览器」。
  function dpPollScenes(host, cat) {
    if (SSD.sync && SSD.sync.refresh) {
      return SSD.sync.refresh(host, { catalog: cat }).then(function (out) {
        return (out && out.data && out.data.scenes) || [];
      });
    }
    var keys = [];
    (cat.chunks || []).forEach(function (c) { if (c && c.key) keys.push(String(c.key)); });
    if (!keys.length) return Promise.resolve(null);
    return runPluginOp({ mode: "chunk_get", host: host, keys: keys }).then(function (r) {
      var chunks = (r && r.chunks) || {};
      var scenes = [];
      Object.keys(chunks).forEach(function (k) {
        ((chunks[k] || {}).scenes || []).forEach(function (sc) {
          if (sc && sc.id) scenes.push(sc);
        });
      });
      return scenes;
    });
  }

  function dpPollRun() {
    return dpPollContext().then(function (ctx) {
      if (!ctx || !ctx.box) return dpCachedUnread();
      // TPDB 进不了镜像（py 侧 queryScenes 恒 null，只能前端 REST）→ 仍走旧路径
      if (isTPDBBox(ctx.box)) return dpPollLegacyRun();
      // 关注了演员、但都不在当前源：关注页同样是空的，角标 0 才对
      //（顺手把 syncRev 作废，否则切回镜像源时 rev 相同会沿用这个 0）
      if (!ctx.mine.length) return dpPollStamp(0, { syncRev: -1, syncHost: dpSyncHost(ctx.ep) });
      return dpPollSyncRun(ctx);
    }).catch(function (e) {
      console.warn("[SSD] follow poll failed:", e);
      return dpCachedUnread();
    });
  }

  // ── 旧路径（TPDB / 镜像不可用）：自己发增量查询 ─────────────────────────
  function dpPollLegacyRun() {
    var stamp = dpPollStamp;
    var ids = [];
    try {
      var l0 = (JSON.parse(localStorage.getItem(DP_FOLLOW_KEY) || "{}") || {}).performers || {};
      ids = Object.keys(l0);
    } catch (_) {}
    if (!ids.length) return Promise.resolve(stamp(0));

    // 「预告也计入提醒」（默认关，用户 2026-10-27 语义反转）：关闭时预告场景
    // 不计入导航角标。提前到查询阶段算：续页判定要按同一口径判断「够不够 100 条」。
    var skipPrev = true;
    try {
      var pf0 = JSON.parse(localStorage.getItem(DP_PREFS_KEY) || "null") || {};
      skipPrev = pf0.notifyPreviewScenes !== true;
    } catch (_) {}
    var pollToday = localDateStr(new Date());

    // 条数口径（2026-12-08 用户定死）：每次请求 100 条 —— 这是各源都稳的值，不要再调大。
    // TPDB 场景端点自 2026-12 起 per_page 上限 25，请求值会被 callBoxSceneList 按
    // 学到的上限夹住（2026-12-09）；TPDB 只发 1 次逻辑调用，页数上限在
    // tpdbSinceScenes 内部（TPDB_MAX_PAGES_BATCH=6），所以实际是 6×25=150 条。
    // 其余源：无水位时 5 页 × 100 = 500 条；有水位（增量）时 3 页 × 100 = 300 条。
    // 改这里的数字之前先回来问一句。
    var POLL_PER_PAGE = 100;
    var POLL_MAX_PAGES = 5;        // 全窗口（首次开启 / 7 天对账）
    var POLL_INCR_MAX_PAGES = 3;   // 有水位：只补新片，300 条足够
    // 关注演员分批（2026-12-11）：以前把整个关注列表塞一个 performers INCLUDES。
    // 现在 >100 位就分批，批间由全局限速器管；批内不再串页等别批。
    var POLL_BATCH = 100;

    // 一批关注演员的增量取数。dateFrom=null 表示不限窗口（recentDays=0）。
    // knownSet 有值就做早停：DATE DESC 下整页都已在本地见过 → 后面不会再有新的。
    function pollFetchBatch(box, mine, dateFrom, maxPages, knownSet) {
      // TPDB 走 REST：tpdbSinceScenes 自己会从第 1 页往后翻到窗口边界（内部上限
      // TPDB_MAX_PAGES_BATCH = 6 页 / 10 秒），而且它**不认调用方传的 page**。
      // 外层再要第 2、3 页就是把它刚拉过的那批重新拉一遍（2026-12-08 修）——
      // 所以 TPDB 只发一次逻辑调用，它的 6 页在内部完成。
      var pages = isTPDBBox(box) ? 1 : maxPages;
      var target = POLL_PER_PAGE * maxPages;
      var all = [];
      var page = 1;
      function step() {
        var q = {
          performers: { value: mine, modifier: "INCLUDES" },
          sort: "DATE", direction: "DESC",
          page: page, per_page: POLL_PER_PAGE,
        };
        if (dateFrom) q.date = { value: dateFrom, modifier: "GREATER_THAN" };
        return _boxRateLimiter.submit(function () { return callBoxSceneList(box, q); }).then(function (qs) {
          // null = 这批失败：抛出去走 catch（保留旧角标），别当成「一条都没有」清零
          if (!qs || !qs.scenes) throw ssdError("blocked", "poll batch failed");
          var scenes = qs.scenes || [];
          all = all.concat(scenes);
          // 早停（增量专用）：整页都是已知场景 → 后面不会再有新的
          if (knownSet && scenes.length) {
            var allKnown = true;
            for (var i = 0; i < scenes.length; i++) {
              if (!knownSet[String(scenes[i].id || "").toLowerCase()]) { allKnown = false; break; }
            }
            if (allKnown) return all;
          }
          var usable = 0;
          all.forEach(function (sc) {
            if (skipPrev && sc.release_date && sc.release_date > pollToday) return;
            usable++;
          });
          // 补页只到「maxPages 页以内凑满有效数据」为止：再往下拉就是给后台轮询白等。
          // TPDB 不进这段（pages=1），它的 6 页在 tpdbSinceScenes 内部完成。
          if (scenes.length >= POLL_PER_PAGE && usable < target && page < pages) {
            page++;
            return step();
          }
          return all;
        });
      }
      return step();
    }

    // 单源计数：口径在 dpCountUnread 里（镜像路径共用同一份，不能分叉）
    function countUnread(ep, mine, scenes) {
      return dpCountUnread(ep, mine, scenes, skipPrev, pollToday);
    }

    return dpPollContext().then(function (ctx) {
      // 源不可用（存的源被删 / 没配源）→ 不发请求、不写 poll.v1、角标保持
      if (!ctx || !ctx.box) return dpCachedUnread();
      var box = ctx.box, ep = ctx.ep, mine = ctx.mine, cutoff = ctx.cutoff;
      // 关注了演员、但都不在当前源：关注页同样是空的，角标 0 才对
      if (!mine.length) return stamp(0, { syncRev: -1, syncHost: dpSyncHost(ep) });

      // 水位与对账（2026-12-11）：无水位 / 7 天没对账 / 窗口不限（recentDays=0）
      // 都跑全窗口；否则只查 date > watermark 的增量。预告不进水位（见 DP_POLL_STATE 注释）。
      var st = dpPollState();
      var reconcile = !st.watermark || !st.fullAt ||
                      (Date.now() - st.fullAt) > DP_POLL_RECONCILE_MS ||
                      !cutoff;   // 不限窗口时水位没有意义，按全窗口跑
      var dateFrom = reconcile ? cutoff : st.watermark;
      var maxPages = reconcile ? POLL_MAX_PAGES : POLL_INCR_MAX_PAGES;
      var knownSet = null;
      if (!reconcile) {
        knownSet = {};
        st.scenes.forEach(function (e) { if (e && e.i) knownSet[String(e.i).toLowerCase()] = true; });
      }
      // 关注演员分批：TPDB 一批 400（REST 多键），其余源 100
      var batchSize = isTPDBBox(box) ? (typeof TPDB_PERF_BATCH === "number" ? TPDB_PERF_BATCH : 400) : POLL_BATCH;
      var batches = [];
      for (var bi = 0; bi < mine.length; bi += batchSize) batches.push(mine.slice(bi, bi + batchSize));

      // 逐批取回（限速器是全局闸，串批不会更慢；某批失败 → 整轮失败，不写状态）
      var collected = [];
      var chain = Promise.resolve();
      batches.forEach(function (b) {
        chain = chain.then(function () {
          return pollFetchBatch(box, b, dateFrom, maxPages, knownSet).then(function (scenes) {
            collected = collected.concat(scenes || []);
          });
        });
      });

      // 关注内演员集合（镜像只留这些演员，角标口径本来就只看他们）
      var mineSet = {};
      mine.forEach(function (id) { mineSet[String(id).toLowerCase()] = true; });

      return chain.then(function () {
        // 镜像合并：全窗口轮次直接以本轮结果为准（顺手清掉源站已删的条目）；
        // 增量轮次在旧镜像上按 id 覆盖。预告就留在镜像里 —— release_date 到今天
        // 自然被 countUnread 计入，不需要另发请求。
        var byId = {};
        if (!reconcile) {
          st.scenes.forEach(function (e) { if (e && e.i) byId[e.i] = e; });
        }
        collected.forEach(function (sc) {
          var id = String(sc.id || "").toLowerCase();
          if (!id) return;
          var ps = [];
          (sc.performers || []).forEach(function (pf2) {
            var pid = pf2 && pf2.performer && pf2.performer.id;
            if (pid && mineSet[String(pid).toLowerCase()]) ps.push(String(pid));
          });
          byId[id] = { i: id, d: sc.release_date || "", p: ps, c: sc.code || "" };
        });
        var list = Object.keys(byId).map(function (k) { return byId[k]; });
        // 窗口裁剪：date 过滤是严格大于 cutoff，镜像也按同一口径丢窗口外的；预告（>今天）保留
        if (cutoff) {
          list = list.filter(function (e) {
            if (!e.d) return true;
            return e.d > cutoff || e.d > pollToday;
          });
        }
        // 计数用的 scene 形状（countUnread 只读 id / release_date / code / performers[].performer.id）
        var countList = list.map(function (e) {
          return {
            id: e.i, release_date: e.d, code: e.c,
            performers: (e.p || []).map(function (pid) { return { performer: { id: pid } }; }),
          };
        });
        return countUnread(ep, mine, countList).then(function (n) {
          // 状态写回：全部批成功后才写，失败路径不碰（沿用 2026-12-08 约定）
          var wm = st.watermark;
          list.forEach(function (e) {
            if (!e.d) return;
            if (e.d > pollToday) return;          // 预告不进水位
            if (!wm || e.d > wm) wm = e.d;
          });
          var mirror = list;
          if (mirror.length > DP_POLL_MIRROR_MAX) {
            mirror = mirror.slice().sort(function (a, b) { return String(b.d).localeCompare(String(a.d)); })
                           .slice(0, DP_POLL_MIRROR_MAX);
          }
          stamp(n, {
            watermark: wm,
            fullAt: reconcile ? Date.now() : st.fullAt,
            scenes: mirror,
            // 旧路径算出来的数不来自镜像：把 syncRev 作废，切回镜像源时要重算
            syncRev: -1,
            syncHost: dpSyncHost(ep),
          });
          return n;
        });
      }).catch(function (e) {
        // 失败：不写 poll.v1、不覆盖角标，下次刷新自然重试（2026-12-08 定）。
        console.warn("[SSD] follow poll failed:", e);
        return dpCachedUnread();
      });
    });
  }

  (function registerDiscoverEntry() {
    if (!discoverCachedOn()) return;
    var Api = window.PluginApi;
    if (!Api || !Api.register || typeof Api.register.route !== "function" || !Api.React) return;
    var React = Api.React;
    var Nav = Api.libraries.Bootstrap.Nav;
    var NavLink = Api.libraries.ReactRouterDOM.NavLink;
    var FontAwesomeIcon = Api.libraries.ReactFontAwesome.FontAwesomeIcon;
    var FAS = Api.libraries.FontAwesomeSolid || {};

    // ── 原生「菜单项目」开关（用户 2026-10-30，照 binge 的做法）──────────────
    // Stash 的 MainNavbar 只渲染 interface.menuItems 里列出的**内置**项，插件项
    // 永远不会被它自己渲染。要做到「和内置项一样能被勾选」，必须两件事：
    //   1) patch CheckboxGroup，把 stashDiscover 塞进 groupId="menu-items"
    //      的 items —— 设置页于是出现一个和「短片 / 演员 / 标签」同款的原生开关；
    //   2) patch MainNavBar.MenuItems，自己读 menuItems 决定渲不渲染。
    // 用户视角和原生完全一致：勾掉只隐藏入口，直链 /plugins/stashDiscover 照样
    // 能打开（路由始终注册）。enableDiscoverPage 仍是「彻底停用」的总闸，优先
    // 级更高 —— 它在上面就 return 了，整个入口连注册都不会发生。
    var NAV_ID = "stashDiscover";
    // 首次 seed 完成后、Stash 的 configuration 查询还没刷新时的过渡位
    var forceNav = false;

    // CheckboxGroup 的 headingID 走 Stash 自己的 intl，插件 id 不在它的词典里，
    // 会原样回落到传入的字符串 —— 所以直接传当前语言的标签，中英各一份。
    function navHeading() { return tc("发现", "Discover"); }

    try {
      Api.patch.before("CheckboxGroup", function (props) {
        // 这段在 Stash 自己的 render 里跑，抛异常会把整个 UI 换成错误页，
        // 而且设置页跟着消失、无从恢复 → 出什么事都原样返回。
        try {
          if (!props || props.groupId !== "menu-items" || !Array.isArray(props.items)) return [props];
          var has = props.items.some(function (it) { return it && it.id === NAV_ID; });
          if (has) return [props];
          return [Object.assign({}, props, {
            items: props.items.concat([{ id: NAV_ID, headingID: navHeading() }]),
          })];
        } catch (e) {
          console.warn("[SSD] menu-items patch failed:", e);
          return [props];
        }
      });
    } catch (e) {
      console.warn("[SSD] CheckboxGroup patch unavailable:", e);
    }

    // 首次安装 seed 一次：新装的 Stash 不会把一个未知 id 放进 menuItems，不
    // seed 的话升级完入口直接消失，用户只会当成坏了。用插件配置里的 navSeeded
    // 记住「已经 seed 过」——之后再没勾上就是用户主动取消的，尊重它。
    //
    // 两个坑（binge 踩过，我们照抄）：
    //  · configurePlugin 是**整体替换** map 而不是合并，所以必须把读回来的
    //    配置整体带上；否则写一个 navSeeded 就把 jackettApiKey 之类全删了。
    //  · 这段在插件脚本加载时跑，不在 render 里 —— 用普通 fetch，别用 GQL hook。
    function seedNavOnce() {
      return callGQL("query{configuration{interface{menuItems}plugins}}").then(function (data) {
        var cfg = (data && data.configuration) || {};
        var items = ((cfg.interface || {}).menuItems) || [];
        if (items.indexOf(NAV_ID) !== -1) return null;      // 已经在菜单里
        var mine = ((cfg.plugins || {})[NAV_ID]) || {};
        if (mine.navSeeded) return null;                    // 用户主动取消过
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
        console.warn("[SSD] nav seed failed:", e);
      });
    }

    try {
      Promise.resolve(seedNavOnce());
    } catch (e) { console.warn("[SSD] nav seed skipped:", e); }

    // 入口是否显示：以 Stash 的 menuItems 为准（和内置项同一判据）。读不到
    // 配置时一律当「显示」—— 绝不让入口因为一次读取失败而静默消失。
    // 注意 hook 必须在 try 之外按稳定顺序调用：它是在 Stash 自己的 render 帧里
    // 跑的，调用与否变了就是 hook 数量变化，直接崩。
    function navEnabled() {
      var hook = Api.GQL && Api.GQL.useConfigurationQuery;
      if (typeof hook !== "function") return true;   // 老版本没有这个 hook
      var data;
      try { data = hook().data; } catch (e) { return true; }
      var items = data && data.configuration && data.configuration.interface &&
        data.configuration.interface.menuItems;
      if (!items) return true;                        // 配置还没到手
      return items.indexOf(NAV_ID) !== -1 || forceNav;
    }

    // faSatelliteDish inline fallback, path from FA6 solid/satellite-dish.svg
    var SATELLITE_SVG =
      '<svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true" style="width:1em;height:1em;display:inline-block;vertical-align:-0.125em">' +
      '<path d="M192 32c0-17.7 14.3-32 32-32C383.1 0 512 128.9 512 288c0 17.7-14.3 32-32 32s-32-14.3-32-32C448 164.3 347.7 64 224 64c-17.7 0-32-14.3-32-32zM60.6 220.6L164.7 324.7l28.4-28.4c-.7-2.6-1.1-5.4-1.1-8.3c0-17.7 14.3-32 32-32s32 14.3 32 32s-14.3 32-32 32c-2.9 0-5.6-.4-8.3-1.1l-28.4 28.4L291.4 451.4c14.5 14.5 11.8 38.8-7.3 46.3C260.5 506.9 234.9 512 208 512C93.1 512 0 418.9 0 304c0-26.9 5.1-52.5 14.4-76.1c7.5-19 31.8-21.8 46.3-7.3zM224 96c106 0 192 86 192 192c0 17.7-14.3 32-32 32s-32-14.3-32-32c0-70.7-57.3-128-128-128c-17.7 0-32-14.3-32-32s14.3-32 32-32z"/></svg>';

    var _navUnread = dpCachedUnread(); // §10: restore the badge from the poll cache on hard refresh

    function navIcon(className) {
      if (FAS.faSatelliteDish) {
        return React.createElement(FontAwesomeIcon, { icon: FAS.faSatelliteDish, className: className });
      }
      return React.createElement("span", {
        className: "fa-icon nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0",
        dangerouslySetInnerHTML: { __html: SATELLITE_SVG },
      });
    }

    // Nav item with unread badge; hides itself on "ssd:discover-disabled"
    // (stale localStorage cache said on, settings fetch corrected to off);
    // re-renders on "ssd:locale-changed" (first paint may precede locale init)
    // and "ssd:notify-changed" (§6.4 mute toggle hides the badge instantly).
    function DiscoverNavItem() {
      var s = React.useState(_navUnread);
      var lc = React.useState(0); // bump to re-render after locale/mute init
      React.useEffect(function () {
        var h = function (e) { _navUnread = (e && e.detail) || 0; s[1](_navUnread); };
        var off = function () { s[1](-1); };
        var loc = function () { lc[1](function (v) { return v + 1; }); }; // functional bump: the closure's lc[0] goes stale after the first fire
        // 启动轮询可能在导航项挂载之前就跑完并发了事件；那样这次事件白丢，
        // 角标会一直顶着挂载前读到的旧缓存，直到下次事件（用户 2026-11-06
        // 「打开 Stash 只显示一个未读」）。挂载时补读一次当前缓存。
        var cur = dpCachedUnread();
        if (cur !== _navUnread) { _navUnread = cur; s[1](cur); }
        window.addEventListener("ssd:unread-changed", h);
        window.addEventListener("ssd:discover-disabled", off);
        window.addEventListener("ssd:locale-changed", loc);
        window.addEventListener("ssd:notify-changed", loc);
        return function () {
          window.removeEventListener("ssd:unread-changed", h);
          window.removeEventListener("ssd:discover-disabled", off);
          window.removeEventListener("ssd:locale-changed", loc);
          window.removeEventListener("ssd:notify-changed", loc);
        };
      }, []);
      var unread = s[0];
      if (unread < 0) return null; // disabled mid-session
      var muted = notifyMuted();
      var showBadge = unread > 0 && !muted;
      // 角标定位走两条路（2026-11-30）：
      //   ① 导航项被主题接管 —— sticky 会把项包进 .sticky-tab（手机底栏）或
      //      .sticky-more（平板 More 面板），并在那里自带角标定位/字号。判据就用
      //      这两个包裹节点本身，关掉主题它们消失，closest() 变 null，状态自然
      //      退回，不会像上次读 computed 那样被自身布局反推污染、锁死在让位态。
      //   ② 否则贴左上角（Stash 原生导航没有角标）。
      // 元素用 <b> 不用 <span>：sticky 的手机底栏会把 .btn span 整段 clip 成 1px
      // （无障碍隐藏文字），角标会直接消失。数字放 data-n 由 CSS ::after 渲染，
      // 元素本身没有文字，主题算导航页名时不会把数字混进去。
      var navHost = React.useState("");
      React.useEffect(function () {
        var sync = function () {
          var el = document.querySelector(".ssd-nav-item");
          var host = "";
          if (el) host = el.closest(".sticky-tab") ? "tab" : el.closest(".sticky-more") ? "more" : "";
          navHost[1](host);
        };
        sync();
        var nav = document.querySelector("nav.top-nav");
        var mo = new MutationObserver(sync);
        if (nav) {
          try { mo.observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] }); } catch (_) {}
        }
        window.addEventListener("resize", sync);
        var late = setTimeout(sync, 800); // 主题常在首帧之后才重排导航
        return function () { mo.disconnect(); window.removeEventListener("resize", sync); clearTimeout(late); };
      }, []);
      var to = "/plugins/stashDiscover" + (showBadge ? "?view=follow" : "");
      return React.createElement(
        Nav.Link,
        { as: "div", eventKey: "/plugins/stashDiscover", className: "col-4 col-sm-3 col-md-2 col-lg-auto" },
        React.createElement(
          NavLink,
          {
            exact: true,
            to: to,
            activeClassName: "active",
            className: "btn minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column justify-content-between align-items-center ssd-nav-item",
          },
          navIcon("fa-icon nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0"),
          React.createElement("span", null, tc("发现", "Discover")),
          showBadge
            ? React.createElement("b", {
                className: "ssd-navdot",
                "data-n": unread > 99 ? "99+" : String(unread),
                "data-nav": navHost[0] || undefined,
                "aria-label": String(unread),
              })
            : null
        )
      );
    }

    // Route shell: renders the real page from window.SSD.discoverMount once
    // discover.js signals ready; loading dots before that; a note if the
    // setting turned out to be off. Readiness has TWO channels: the
    // "ssd:discover-ready" event (fast path) and a direct flag poll (safety
    // net) — React runs passive effects after commit, so on a hard refresh
    // the event can fire in that gap, before the listener attaches, and the
    // shell would wait forever. The poll also degrades to an error + retry
    // if the module never arrives (~30s) and keeps watching, so a retry
    // that lands still flips the page.
    function DiscoverRouteShell() {
      var s = React.useState(SSD.discoverMount ? 1 : 0);
      var att = React.useState(0); // retry counter: re-arms the poll
      React.useEffect(function () {
        var ready = function () { s[1](SSD.discoverMount ? 1 : 0); };
        var off = function () { s[1](-1); };
        window.addEventListener("ssd:discover-ready", ready);
        window.addEventListener("ssd:discover-disabled", off);
        var ticks = 0;
        var poll = setInterval(function () {
          if (SSD.discoverMount) { s[1](1); return; }
          // 30s（150 × 200ms）才判定失败。原来是 20s：TPDB 五十多批的场景下
          // Stash 本身很吃紧，discover.js 动态注入超过 20s 才 ready 是常事，
          // 于是停在「模块加载失败」，用户刷新一次就好了（论坛反馈 2026-10-29）。
          // 只等这一次，不做「30s 后再等 60s」的二次加长。
          if (++ticks > 150) s[1](function (v) { return v === -1 ? v : -2; }); // never downgrade the "disabled" note
        }, 200);
        return function () {
          clearInterval(poll);
          window.removeEventListener("ssd:discover-ready", ready);
          window.removeEventListener("ssd:discover-disabled", off);
        };
      }, [att[0]]);
      var st = s[0];
      if (st < 0) {
        if (st === -2 && !SSD.discoverMount) {
          var retry = function () { s[1](0); att[1](function (v) { return v + 1; }); injectDiscoverScript(true); };
          return React.createElement(
            "div",
            { className: "ssd-dp-page" },
            React.createElement(
              "div",
              { className: "ssd-dp-state" },
              tc("发现页模块 30 秒没加载完，点重试即可。", "The Discover module did not load in 30s — tap Retry."),
              React.createElement("button", { className: "ssd-dp-retry", onClick: retry }, tc("重试", "Retry"))
            )
          );
        }
        return React.createElement(
          "div",
          { className: "ssd-dp-page" },
          React.createElement("div", { className: "ssd-dp-state" }, tc("发现页已在设置中关闭，刷新浏览器后入口消失。", "The Discover page is disabled in settings; the entry disappears after a browser refresh."))
        );
      }
      if (st === 0 || !SSD.discoverMount) {
        return React.createElement(
          "div",
          { className: "ssd-dp-page" },
          React.createElement("div", {
            className: "ssd-dp-state",
            dangerouslySetInnerHTML: {
              __html: '<span class="ssd-dp-loading-dots"><i></i><i></i><i></i></span>',
            },
          })
        );
      }
      return React.createElement(SSD.discoverMount);
    }

    try {
      // before-hook 合并进 props.children（binge 的做法）：after-hook 只能改已经
      // 渲染出来的结果，遇到同样在 after 上重建 children 的插件会互相覆盖。
      // 这个回调跑在 Stash 顶层 error boundary 之下，抛异常 = 整站白屏，
      // 所以内部全部 try/catch，任何失败都原样返回。
      Api.patch.before("MainNavBar.MenuItems", function (props) {
        try {
          if (!props) return [props];
          if (!navEnabled()) return [props];
          var children = React.Children.toArray(props.children);
          var has = children.some(function (c) { return c && c.type === DiscoverNavItem; });
          if (has) return [props];
          children.push(React.createElement(DiscoverNavItem, { key: "ssd-discover" }));
          return [Object.assign({}, props, { children: children })];
        } catch (e) {
          console.warn("[SSD] nav patch failed:", e);
          return [props];
        }
      });
      Api.register.route("/plugins/stashDiscover", DiscoverRouteShell);
    } catch (e) {
      console.warn("[SSD] discover entry registration failed:", e);
    }
  })();

  // ─── Discover page: switch-gated dynamic load ────────────────────────────
  // discover.js is injected ONLY when the enableDiscoverPage setting is on, so
  // a disabled install pays nothing for it: no script parse, no page code, no
  // queries. The nav entry + route shell above are registered synchronously
  // from the localStorage cache (fast path); the async settings fetch below
  // refreshes the cache and corrects within one load. URL note: Stash only
  // serves plugin files declared in yml ui.* — discover.js goes through the
  // ui.assets root mapping at /plugin/{id}/assets/discover.js with the
  // correct JS MIME type (tagMerge/oStats precedent).
  var _discoverInjected = false;
  var _syncInjected = false;

  // 同步层（sync.js）是 discover.js 的依赖：块镜像/指纹比对都在那边，必须先加载。
  // 两个文件都走 assets 路由，缓存参数用**版本号**而不是时间戳（2026-12-12 弱网实测）：
  // 时间戳等于每次打开都重下 595KB（sync.js 19KB + discover.js 576KB），2G/弱 WiFi
  // 下首屏能被拖到 30s+。assets 端点只回 Last-Modified、没有 Cache-Control，所以
  // 同版本内浏览器按启发式新鲜度复用、过期后 304 复核；换版本号即整份失效。
  function assetVer() {
    return "?v=" + encodeURIComponent(String(PLUGIN_VERSION || "0"));
  }
  function injectSyncScript() {
    if (_syncInjected) return;
    _syncInjected = true;
    var s = document.createElement("script");
    s.src = appUrl("/plugin/" + PLUGIN_ID + "/assets/sync.js" + assetVer());
    s.onerror = function () {
      console.warn("[SSD] sync.js failed to load — 发现页会退回旧的整窗取数路径");
    };
    document.head.appendChild(s);
  }

  function injectDiscoverScript(force) {
    if (_discoverInjected && !force) return;
    _discoverInjected = true;
    injectSyncScript();
    var s = document.createElement("script");
    // 版本号参数见 assetVer()：同一个版本内复用缓存，插件更新后 URL 变了必然重取。
    s.src = appUrl("/plugin/" + PLUGIN_ID + "/assets/discover.js" + assetVer());
    s.onerror = function () {
      console.warn("[SSD] discover.js failed to load — check the plugin directory");
    };
    document.head.appendChild(s);
  }

  function maybeLoadDiscover() {
    var cachedOn = discoverCachedOn();
    if (cachedOn) injectDiscoverScript(); // immediate: lands in the early script wave
    getPluginSettings().then(function (settings) {
      resolveCodeDedupe(settings);   // 每次加载校正一次，页面各处的同步判定都读它
      var on = settings && settings.enableDiscoverPage;
      // Stash only records plugin settings the user has touched: a fresh
      // install (or a never-touched switch) has no entry at all, and the yml
      // default is true — treat missing as ON, matching "On by default".
      if (on === undefined || on === null) on = true;
      if (on === "true") on = true;   // defensive: some Stash versions map booleans to strings
      if (on === "false") on = false;
      try { localStorage.setItem(DISCOVER_CACHE_KEY, on ? "1" : "0"); } catch (_) {}
      if (on) {
        if (!cachedOn) injectDiscoverScript(); // cache was stale-off; entry shows after next reload
      } else if (cachedOn) {
        // cache said on but the switch is off: hide the already-registered
        // entry now; next load skips registration entirely.
        window.dispatchEvent(new CustomEvent("ssd:discover-disabled"));
      }
    }).catch(function (e) {
      console.warn("[SSD] discover setting check failed:", e);
    });
  }

  // ─── 贴顶所需的环境值（§P6 / 用户 2026-10-29）────────────────────────────
  // 桌面端 Stash 顶栏是 position:fixed、z-index 1030，贴在屏幕顶部（实测
  // 48.75px）——sticky 用 top:0 会被它整个盖住，所以要把它的高度写进
  // --ssd-stick-top。
  //
  // 但移动端这个 fixed 顶栏贴在屏幕**底部**（390×844 实测：top 759 / 高 85，
  // 底部导航条），顶部根本没有遮挡物，算上它就是凭空空出一大截（用户
  // 2026-10-30「移动端会距离顶部空出一节」）。所以判据不是「fixed 就加」，
  // 而是「fixed 且在屏幕顶部」才加 —— 用 rect.top 判断，横竖屏 / 旋转 / 缩放
  // 都自动跟着变，不需要写媒体查询。
  //
  // 底色不在这里管：原生 `.filtered-list-toolbar` 自带 background-color，按主题
  // 编译进 CSS（Dark rgb(32,43,51) / Light 另一份同值产物），盖上去反而会在切
  // 主题后停在旧色（用户 2026-10-30 指出）。
  function syncStickyEnv() {
    var nav = document.querySelector("nav.top-nav");
    if (!nav) return;
    var r = nav.getBoundingClientRect();
    // 高度 0 = 脚本比 SPA 先就绪，还没布局。这时不要写，免得把上次量到的
    // 真实值盖成 0。
    if (!r.height) return;
    var pinnedTop = getComputedStyle(nav).position !== "static" && r.top <= 8;
    document.documentElement.style.setProperty(
      "--ssd-stick-top", (pinnedTop ? Math.round(r.height) : 0) + "px");
    // 同一个元素在移动端贴在屏幕底部（底部 tab 栏），翻页条要停在它上方，
    // 否则上滑时会被压住。判据同理：贴底才加这个高度。
    var pinnedBottom = getComputedStyle(nav).position !== "static" &&
      r.bottom >= window.innerHeight - 8;
    document.documentElement.style.setProperty(
      "--ssd-pager-offset", (pinnedBottom ? Math.round(r.height) : 0) + "px");
  }

  // ─── 插件设置页「测试」按钮（用户 2026-11-02）─────────────────────────────
  // 注入照 External Player Launcher 1.2.0 的路子：patch SettingGroup，只对
  // pluginID 是自己那张卡片动手，把按钮插到卡片头部「插件论坛链接」按钮的左边。
  // 不走 yml settings：那里只能出 STRING/BOOLEAN 输入框，出不了按钮。
  // 本块不受 enableDiscoverPage 影响 —— 关掉发现页的人照样要能测连接。
  (function mountSettingsTestButton() {
    var Api = window.PluginApi;
    if (!Api || !Api.patch || !Api.React) return;
    var React = Api.React;
    // Stash 的 PluginApi.components 里没有 Button（External Player Launcher 取的是
    // 这个位置，在本版本拿到 undefined，按钮就静默不出现）—— 按钮在 Bootstrap 里。
    var Bootstrap = (Api.libraries || {}).Bootstrap || {};
    var Button = Bootstrap.Button || (Api.components || {}).Button;
    // 弹窗用 Stash 的 Bootstrap Modal（EPL 同款）：X 按钮、Esc、点遮罩关闭（自带
    // 拖拽防误触）和背景滚动锁都是现成的，别自己写 portal。
    var Modal = Bootstrap.Modal;
    if (!Button || !Modal || !Modal.Header) return;
    // 图标：Stash 暴露的是 ReactFontAwesome（组件）+ FontAwesomeSolid（图标定义），
    // 不是 FontAwesome 一个包。缺了就不画图标，按钮照常可用。
    var FAComp = (Api.libraries || {}).ReactFontAwesome || {};
    var FASolid = (Api.libraries || {}).FontAwesomeSolid || {};
    var FaIcon = FAComp.FontAwesomeIcon;
    var faFlask = FASolid.faFlask;

    // 在 React 元素树里找第一个满足 predicate 的节点，按 position 插入。
    // 跟 External Player Launcher 同一套写法：Stash 的设置卡片没有可用的
    // 插槽，只能在 render 结果上就地改 children。
    function injectIntoTree(node, predicate, position, newEl) {
      if (!node || !node.props) return false;
      if (predicate(node) && (position === "appendChild" || position === "prependChild")) {
        var c = node.props.children;
        var arr = !c ? [] : (Array.isArray(c) ? c : [c]);
        if (position === "appendChild") arr.push(newEl); else arr.unshift(newEl);
        node.props.children = arr;
        return true;
      }
      var children = node.props.children;
      if (!children) return false;
      if (!Array.isArray(children) && predicate(children)) {
        children = node.props.children = [children];
      }
      if (Array.isArray(children)) {
        for (var i = 0; i < children.length; i++) {
          if (!children[i]) continue;
          if (predicate(children[i])) {
            if (position === "before") { children.splice(i, 0, newEl); return true; }
            if (position === "after") { children.splice(i + 1, 0, newEl); return true; }
            return injectIntoTree(children[i], function () { return true; }, position, newEl);
          }
          if (injectIntoTree(children[i], predicate, position, newEl)) return true;
        }
      } else {
        return injectIntoTree(children, predicate, position, newEl);
      }
      return false;
    }

    function TestRow(props) {
      var it = props.item || {};
      // 三态：ok ✓ / bad ✗ / skip –（可选集成没配：既没通过也没失败，不该挂绿勾）
      var st = it.state || (it.ok ? "ok" : "bad");
      return React.createElement("div", { className: "ssd-test-row is-" + st },
        React.createElement("span", { className: "ssd-test-mark" },
          st === "skip" ? "–" : (st === "ok" ? "✓" : "✗")),
        React.createElement("div", { className: "ssd-test-body" },
          React.createElement("div", { className: "ssd-test-name" }, String(it.label || "")),
          React.createElement("div", { className: "ssd-test-detail" }, String(it.detail || "")),
          it.hint ? React.createElement("div", { className: "ssd-test-hint" }, String(it.hint)) : null
        )
      );
    }

    // 弹窗里的点击必须就地截断：DOM 层面它挂在 body（Modal 自带 portal），但
    // React 事件仍沿 React 树冒泡回设置卡片头部 —— 卡片头是折叠开关，于是点弹窗
    // 任意位置都会把卡片展开/收起（实测 132↔1338）。stopPropagation 要在自己的
    // 子树顶上做，光换挂载点没用。
    function stopBubble(e) { e.stopPropagation(); }

    function TestDialog(props) {
      var st = props.state;
      // 遮罩/拖拽两条路自己接管（backdrop:"static" 关掉自带的 onHide）：
      // 1) 遮罩上轻轻一点 → 关闭；
      // 2) 从面板里按住拖到面板外松手 → 不关闭。react-bootstrap 这版只判
      //    click.target 是不是 .modal，从面板拖到遮罩松手时 target 恰好是它
      //    （最近公共祖先）→ 误关。
      // 3) 拖拽松手产生的 click，target 是「按下点与松手点的最近公共祖先」，
      //    可能是遮罩，也可能是设置卡片头本身 —— 后者会把插件卡片展开/收起。
      //    这条 click 已经跑出了弹窗子树，Header/Body/Footer 上的 stopPropagation
      //    管不到，只能在 document 捕获阶段拦（捕获早于 React 的冒泡处理）。
      React.useEffect(function () {
        if (!props.show) return undefined;
        var content = document.querySelector(".ssd-test-content");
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
          // 面板内、且不是拖拽松手 → 正常点击，交给按钮自己的 React 处理
          if (inside && !dragged) { pressed = false; return; }
          // 其余情况（遮罩、拖出面板后的落点）全部就地吞掉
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
        body = React.createElement("div", { className: "ssd-test-wait" },
          React.createElement("span", { className: "ssd-dp-loading-dots" },
            React.createElement("i"), React.createElement("i"), React.createElement("i")),
          React.createElement("span", null, tc("测试中…", "Testing…")));
      } else if (st.error) {
        body = React.createElement("div", { className: "ssd-test-err" }, st.error);
      } else {
        body = (st.items || []).map(function (it, i) {
          return React.createElement(TestRow, { key: i, item: it });
        });
      }
      return React.createElement(Modal, {
        show: !!props.show,
        onHide: props.onClose,
        backdrop: "static",
        centered: true,
        dialogClassName: "ssd-test-dialog",
        contentClassName: "ssd-test-content",
      },
        React.createElement(Modal.Header, { closeButton: true, onClick: stopBubble, onMouseDown: stopBubble },
          React.createElement(Modal.Title, null, tc("连接测试", "Connection test"))),
        React.createElement(Modal.Body, { onClick: stopBubble, onMouseDown: stopBubble },
          React.createElement("div", { className: "ssd-test-list" }, body)),
        React.createElement(Modal.Footer, { onClick: stopBubble, onMouseDown: stopBubble },
          React.createElement(Button, { variant: "secondary", onClick: props.onRun, disabled: st.loading },
            tc("重新测试", "Test again")),
          React.createElement(Button, { variant: "primary", onClick: props.onClose },
            tc("关闭", "Close"))));
    }

    function TestButton() {
      var s1 = React.useState(false), open = s1[0], setOpen = s1[1];
      var s2 = React.useState({ loading: false, items: null, error: null }), state = s2[0], setState = s2[1];
      // 后端偶尔会卡在不通的地址上，弹窗不能永远停在「测试中」
      var seqRef = React.useRef(0);
      var timerRef = React.useRef(0);
      React.useEffect(function () {
        return function () { window.clearTimeout(timerRef.current); };
      }, []);

      function run() {
        var my = ++seqRef.current;
        window.clearTimeout(timerRef.current);
        setState({ loading: true, items: null, error: null });
        timerRef.current = window.setTimeout(function () {
          if (my !== seqRef.current) return;
          setState({ loading: false, items: null,
            error: tc("测试超时：1 分钟没有结果，检查下载器/索引器地址与网络后重试",
                      "Test timed out after 1 minute — check the downloader and indexer URLs, then retry") });
        }, 60000);
        runPluginOp({ mode: "test" }).then(function (r) {
          if (my !== seqRef.current) return;
          window.clearTimeout(timerRef.current);
          var out = r;
          if (typeof out === "string") { try { out = JSON.parse(out); } catch (_) {} }
          if (out && out.error) throw new Error(String(out.error));
          setState({ loading: false, items: (out && out.items) || [], error: null });
        }).catch(function (e) {
          if (my !== seqRef.current) return;
          window.clearTimeout(timerRef.current);
          setState({ loading: false, items: null, error: String((e && e.message) || e) });
        });
      }

      function openIt() {
        setOpen(true);
        if (!state.items && !state.loading) run();
      }
      // 刻意用 <a> 而不是 <button>：Collapsable Plugin Settings 把插件卡片头部
      // 里「最后一个 button」认成启用开关，插进去的 button 会被它改造成开关
      // （按钮被压成 39px 的滑块，点击也变成启用/禁用）。<a> 不进那个选择器。
      // 配色交给主题：btn-primary 跟 External Player Launcher 的「设置」一致
      // （用户 2026-11-02 反馈 btn-secondary 是灰的、不跟主题走）。
      var trigger = React.createElement("a", {
        className: "btn btn-primary ssd-test-btn",
        role: "button",
        tabIndex: 0,
        onClick: function (e) { e.preventDefault(); openIt(); },
        onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openIt(); } },
      },
        (FaIcon && faFlask) ? React.createElement(FaIcon, { icon: faFlask, className: "ssd-test-ico" }) : null,
        tc("测试", "Test"));

      return React.createElement(React.Fragment, null,
        trigger,
        React.createElement(TestDialog, {
          show: open, state: state,
          onClose: function () { setOpen(false); }, onRun: run,
        }));
    }

    try {
      Api.patch.after("SettingGroup", function (props, _ctx, original) {
        // 这段跑在 Stash 自己的 render 里，抛异常会把整页换成错误页（设置页
        // 跟着消失、无从恢复）→ 出什么事都原样返回。
        try {
          var kids = props && props.children;
          var owner = Array.isArray(kids) ? kids[1] : null;
          var pid = owner && owner.props && owner.props.pluginID;
          if (pid !== PLUGIN_ID) return original;
          var el = React.createElement(TestButton, null);
          // 位置：卡片头部「插件论坛链接」按钮的左边（用户 2026-11-02，对齐
          // External Player Launcher 的「设置」）。那个链接是带 href 的
          // Bootstrap Button，认 type.displayName + props.href 就能精确定位，
          // 不会误命中旁边的启用开关。
          var placed = injectIntoTree(props.topLevel,
            function (n) {
              return n && n.type && n.type.displayName === "Button" &&
                n.props && n.props.href;
            },
            "before", el);
          // 兜底：将来 Stash 改版去掉论坛链接按钮时，挂到头部末尾（上一版行为）。
          if (!placed && props.topLevel && props.topLevel.props) {
            var c = props.topLevel.props.children;
            props.topLevel.props.children = (Array.isArray(c) ? c : [c]).concat([el]);
          }
        } catch (e) {
          console.warn("[SSD] settings test button inject failed:", e);
        }
        return original;
      });
    } catch (e) {
      console.warn("[SSD] SettingGroup patch failed:", e);
    }
  })();

  function initPlugin() {
    console.log("[SSD] stashDiscover v" + PLUGIN_VERSION + " loaded");
    syncStickyEnv();
    // 顶栏是 SPA 挂载的，首次可能还不在 DOM 里 → 隔几拍再量两次
    [400, 1200, 3000].forEach(function (t) { setTimeout(syncStickyEnv, t); });
    setupObservers();
    var _resizeTimer = null;
    window.addEventListener("resize", function () {
      syncStickyEnv();
      clearTimeout(_resizeTimer);
      _resizeTimer = setTimeout(layoutCardGrid, 150);
    });
    // 横竖屏切换时 Stash 把导航栏从底部挪到顶部（或反过来），resize 不一定
    // 每次都跟着来，单独再量一次
    window.addEventListener("orientationchange", function () {
      setTimeout(syncStickyEnv, 250);
    });
    if (isPerformerPage()) {
      setTimeout(ensureTabInjected, 300);
      setTimeout(ensureTabInjected, 1000);
    }
    // 设置跨设备：只有演员页的发现 tab 和插件页会读这些设置，在这两类页面先拉；
    // 其他页面加载时不白跑一次请求 —— 角标轮询真要查的时候，自己会在
    // dpPollSyncInputs 里补读一次（同样受 6h 节流）。discover.js 优先复用这个 Promise。
    if (isPerformerPage() || /\/plugins\/stashDiscover/.test(window.location.pathname)) {
      SSD.dpPrefsSync = sharedPrefsSync();
    }
    maybeLoadDiscover();
    dpPollFollowed(); // §6.4: follow-up check on Stash open, 6h-throttled inside
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initPlugin);
  } else {
    initPlugin();
  }
})();
