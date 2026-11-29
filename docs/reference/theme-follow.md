# 主题跟随（`--sx-*` 令牌体系）

> **读这文件的时机**：给任何带 UI 的插件做「换主题不掉色」、或排查「这个色为什么不跟主题」之前。目前只有 stashDiscover 在用这套令牌（`stashDiscover.js` 的 `suiteTheme()` + `stashDiscover.css` + `discover.js`），机制本身与插件无关，整段可搬。
> **仍然有效**：v2.9.2 实测（Sticky 主题）通过；寄生坑清单在 `stash-testkit/tests/stashDiscover/PITFALLS.md`「主题」几节，这里只讲机制，不重复。

## 为什么不能直接用主题的色值

Stash 的主题有两种存在形态，插件都不能直接吃：

| 形态 | 例子 | 为什么不能直接用 |
|---|---|---|
| 主题自己的 CSS 变量 | Refract `--accent`、Sticky `--bg-0` / `--surface-solid` | 变量名各家不同；有的作者标注了 `not used yet`，取到的色页面上根本不存在 |
| 主题编译进样式的写死值 | Stash 默认 `.popover { #394b59 }`、`.badge-secondary { #bfccd6 }` | 换主题不变，浮窗、徽章永远是那一套 |

所以做法是：**从页面实际渲染出来的颜色反推一套自己的令牌**，再用自己的令牌写所有样式。主题换了，采样值变，令牌变，界面跟着变。

## 三层结构

| 层 | 在哪 | 职责 |
|---|---|---|
| 生产者 | `stashDiscover.js` 的 `suiteTheme()`（约 40–330 行），实例 `var THEME = suiteTheme({ id: "ssd-dp", scope: ":root" })` | 采样 → 派生 → 拼 CSS → 挂 `<style id="ssd-dp-sx">` |
| 消费者 | `stashDiscover.css` / `discover.js` | 只用 `var(--sx-*)`，不写主题变量、不写死色 |
| 静态兜底 | `stashDiscover.css` 文件头 `:root { --sx-*: … }` | 首帧（脚本还没跑、或跑得比 `<body>` 早）不掉成透明/黑底 |

只有**一处**生产令牌：`scope: ":root"`。不要改成给 `.ssd-dp-page` 之类的子树挂令牌 —— 场景弹窗 `.ssd-modal`、入库面板 `.ssd-imp` 挂在 `body` 下，只能从 `:root` 继承；演员/工作室详情页的「发现」tab 在主开关关掉时也要能开弹窗，那时没有别的注入点。逐节点内联的写法漏一个就掉回兜底色。

## 采什么、从哪儿采

`sample()` 有几条硬规则，改之前先看：

1. **页面底色**：`html` 背景 + `body` 背景依次 `over()` 叠到不透明（主题常给 `rgba` 半透明底色），仍透明就用 Stash 默认 `#202B33`。
2. **表面色、描边、弱化文字、主色**：往 `body` 塞一个 10×10 的隐藏探针 `div`，里面照原生结构写 `.scene-card.card > .card > .text-muted` + `.btn.btn-primary`，读它们的计算样式后移除。**优先取 `.scene-card.card` 的底色**：主题常把卡片改成「半透明白铺在页面上」，裸 `.card` 还是 Stash 实色 `#30404D`，取错会让派生出的 `ui` / `bg2` 比页面实际亮两三档（Sticky 2026-11-30 就是这么翻的）。没有主题时 `.scene-card` 透明，自动退回 `.card`。
3. **主色按优先级取**，不能只认 `--accent`：
   - 主按钮是「亮底深字」的**反相按钮**（暗页面 + 高明度低饱和底）→ 底色本身就是强调色。Sticky 的 `.btn-primary` 是 `rgba(255,255,255,.92)` 配 `color: var(--bg-0)`，它的 `--accent` 是页面上不存在的橘红。
   - 否则取 `--accent` / `--accent-rgb`（Refract 系）。
   - 都没有才退回按钮底色。
   - 判亮度前必须把半透明的表面/按钮 `over()` 到页面底上，否则 `rgba(255,255,255,.04)` 会被算成纯白，反相判定直接失效。
4. **Flexoki 走快通道**：`documentElement` 上有 `--fx-bg` 就认为主题是 Flexoki，直接用内置色板 + `--fx-acc`，不采样。Flexoki 的色板是设计稿给的，比采样准。
5. 早期 CSS 注释写的是「discover.js 的 `suiteTheme()` 给 `.ssd-dp-page` / `.ssd-nav-item` 作用域各算一份」，那套按子树生产的写法已经废弃：v2.9.1 起令牌只在主模块生产一次、挂 `:root`，注释也一并改了。看到别处还写「作用域级生产」就是过期说法。

## 派生规则

输入只有 `bg / surface / text / muted / border / primary` 六个，其余全是算出来的：

| 令牌 | 规则 |
|---|---|
| `bg` `tx` | 采到的页面底与正文色；`tx` 对 `bg` 不足 4.5:1 直接换成 `#F5F8FA` / `#1C2127` |
| `ui` | 表面色；与 `bg` 对比度 < 1.04 或 > 3（主题给错）时，改按 `mix(bg, tx, 0.07)` 自算 |
| `bg2` `ui2` `ui3` | 由 `bg`/`ui`/`tx` 按比例混出：`bg2 = dark ? mix(bg, ui, .5) : mix(ui, tx, .04)`；`ui2 = mix(ui, tx, dark ? .075 : .06)`、`ui3 = mix(ui, tx, dark ? .145 : .13)`；主题给了合法描边色（对 `ui` 对比度 > 1.1 且 < 3）时 `ui3` 改用它 |
| `edge` `line` `line2` `deep` `hi` `tx1b` `tx2` `tx2b` `tx3` `grey` | 明暗两套比例混色，文字档一律过 `fit(…, 4.5)` |
| `re/or/ye/gr/cy/bl/pu/ma` ×5 档 | 每个色相 base / pressed(`-d`) / text(`-tx`) / tint(`-l`) 取自 Flexoki 色板，再按当前 `ui`/`bg` 用 `fit()` 拉到 3:1（底色）或 4.5:1（文字色） |
| `acc` | 主色；过 `fit(acc, [ui], 3)`；**亮度 < 0.09 时退回橙色 `or`**，否则黑色系主题会把主按钮做成黑块 |
| `acc-d` | `mix(acc, #000, dark ? .2 : .14)`；缺它 `:hover` 的 background 计算成透明，按钮悬停会「发白变灰」 |
| `acc-l` | tonal 按钮（半透明主色底）的文字色：dark 下 `fit(mix(acc,#FFF,.25), [ui,bg], 4.5)`，light 直接用 `acc`；缺它 `.ssd-dp-btn.tonal` 会退到兜底橙，蓝底配黄字 |
| `acc-tx` | 主按钮文字：白字对比度 ≥ 3 就用白，否则用 `dark ? t.on : t.tx`。**不能用 `t.on` 当深色候选** —— 它在 light 主题下等于 `#FFF`，浅主色会白底白字 |
| `k` `sh` `float` `well` `scheme` | `--sx-k` 阴影强度（dark 1 / light 0.3）、三档阴影串、`dark/light` 字符串（给 `color-scheme`） |

`fit(c, against, ratio, dark)` 的实现是「朝白（dark）/朝黑（light）每次混 4%，最多 25 次，直到对 `against` 里每个底都达到 ratio」，不是查表。

## 输出与生效

- `tokensCss()` 把整套令牌写成一条 `:root { --sx-*: … }`，外加 `--sx-k` / `--sx-sh` / `--sx-float` / `--sx-well` / `--sx-scheme`。
- 幂等：拼出来的 CSS 与上次相同且 `<style>` 还在，直接返回，不重写 DOM。
- 重新触发的信号（`start()` 里一次性装好）：
  - `MutationObserver(head)`：新增 stylesheet / `link` 的 `href`、`media`、`disabled`、`rel` 变化；
  - `MutationObserver(documentElement)`：`class` / `style` / `data-theme` / `data-bs-theme` / `data-fx-accent`；
  - `MutationObserver(body)`：`class` / `style` / `data-theme` / `data-bs-theme`；
  - 未加载完的 `link[rel~=stylesheet]` 监听 `load`；
  - `prefers-color-scheme` 变化。
  - 全部经 `soon()` 去抖 120ms。
- 脚本可能早于 `<body>` 和主题样式表执行：那时采不到色，会退回 Stash 默认色板。所以主模块是 `document.body ? THEME.start() : DOMContentLoaded 里 start()`，`start()` 自带幂等。

## 消费约定（写 CSS 时的硬约束）

- 颜色/阴影一律 `var(--sx-*)`；**不要写第二参数回退**（`var(--sx-ui3, rgba(…)`）。令牌由 `:root` 注入，回退永远走不到，只会遮住拼错的令牌名 —— 曾经有四处笔误（`--sx-err` / `--sx-yel` / `--sx-warn-tx` / `--sx-text2`）就是这么藏了几个月的。
- **每个被 CSS 引用的令牌都要有静态值**。目前只有两个例外，是故意的：`--sx-bg3`（只有个别面板临时用，自带回退）、`--sx-scheme`（只有 JS 写）。
- **不要在元素上重新声明 `--sx-*`**：元素级声明会压过 `:root` 继承，换主题后那一块停在旧值。
- 局部变量（`--ssd-modal-*`、`--ssd-mod-c`、`--ssd-card-min`、`--ssd-stick-top`、`--ssd-pager-offset`、`--ssd-studio-bg`）的兜底属于「修饰类缺席时的默认值」，要留。
- 少数固定色是有意不跟主题的，别顺手改：日期选择器 `.ssd-range-cal-pop .react-datepicker__*`（照抄原生 DateInput）、压在封面图上的黑色遮罩与白色箭头、性别色 pill 的 hover 深色、实底按钮上的白字。

## 与第三方主题抢样式

主题经常把「同一个类名」也写一遍，而且带 `!important`：

```css
/* Sticky，它给原生浮窗用的 */
.popover.hover-popover-content { background: var(--surface-solid) !important; … }
```

规则是：**我们必须用同级 `!important`，胜在加载顺序靠后**（插件 CSS 在主题 CSS 之后进 `<head>`）。同优先级 + 同 `!important` 时靠后者赢，所以插件里写：

```css
.popover.hover-popover-content {
  background: var(--sx-ui) !important;   /* 三个属性都要 !important */
  border: 1px solid var(--sx-ui3) !important;
  color: var(--sx-tx) !important;
  box-shadow: var(--sx-float) !important;
}
```

判断要不要 `!important` 的办法：改完量一次计算样式，值没变就是被抢了（v2.9.2 第一版没加，量出来仍是 `rgb(52,69,94)`）。包装到比主题更高优先级的选择器也行，但主题一改选择器就失效；`!important` 更稳，代价是这一块以后要用 `!important` 才能覆盖自己。

另一种做法是把类名从主题的选择器里摘出去（比如别用 `.popover`）。但那等于放弃主题给的原生外观，只在确实要脱离原生时用。

## 怎么验证

1. 先确认当前是哪个主题：`python stash-testkit/page_theme.py`（带 `--json`）。主题会在两次实测之间被用户换掉，「取色不对」有一半是主题本来就不是你以为的那个。
2. 量计算样式，不要靠肉眼：CDP `Runtime.evaluate` 读 `getComputedStyle(el)`，与 `getComputedStyle(document.documentElement).getPropertyValue('--sx-*')` 对照，值必须相等。
3. 改前后各跑一次 `E:\Temp\_snap_styles.py` 这类快照脚本（12 个选择器 × 9 个属性 + 17 个令牌），比对差异；只该动到目标那几条。
