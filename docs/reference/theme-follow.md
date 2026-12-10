# 主题跟随（`--sx-*` 令牌体系）

> **读这文件的时机**：给带 UI 的 Stash 插件做「换主题不掉色」、排查「这个色为什么不跟主题」，或者把这套机制移植到 `SceneBackfill` 等另一个插件之前。
>
> **当前状态（2026-12-06）**：`stashDiscover` v2.9.18。默认主题、Refract、Flexoki、StashUI、Sticky 五套主题的 35 个核心令牌已回归，与重构前基线逐项一致；默认 / Refract / Flexoki / Sticky 已逐页视觉定版，StashUI 只做了令牌基线，尚未逐页验收。
>
> 本文讲机制与移植约定；具体插件的坑在 `stash-testkit/tests/stashDiscover/PITFALLS.md`「主题」几节。

## 一句话原则

**不要读主题的变量名，也不要写死色。** 从页面实际渲染出来的颜色采样，派生一套插件自己的 `--sx-*` 令牌，CSS 只消费令牌。主题换了，采样值变，令牌变，界面跟着变；插件里没有「默认主题分支 / Refract 分支 / Sticky 分支」。

## 三层结构

| 层 | 在哪 | 职责 |
|---|---|---|
| 生产者 | `stashDiscover.js` 的 `suiteTheme()`（约 43–390 行） | 采样 → 派生 → 按白名单拼 CSS → 挂 `<style id="…-sx">` |
| 消费者 | `stashDiscover.css` / `discover.js` | 只用 `var(--sx-*)`；不写主题变量、不写死色 |
| 静态兜底 | `stashDiscover.css` 文件头 `:root { --sx-*: … }` | 首帧（脚本还没跑、或跑得比 `<body>` 早）不掉成透明 / 黑底 |

只有**一处**生产令牌：`scope: ":root"`。不要改成给 `.ssd-dp-page` 之类的子树挂令牌 —— 场景弹窗 `.ssd-modal`、入库面板 `.ssd-imp` 挂在 `body` 下，只能从 `:root` 继承；演员 / 工作室详情页的「发现」tab 在主开关关掉时也要能开弹窗，那时没有别的注入点。逐节点内联的写法漏一个就掉回兜底色。

## 采样：只信页面算出来的颜色

`sample()` 在 `body` 里塞一个 10×10 的隐藏探针，照原生结构写 `.scene-card.card > .card > .text-muted` + `.btn.btn-primary`，读计算样式后移除。硬规则：

1. **页面底色**：`html` 背景 + `body` 背景依次 `over()` 叠到不透明（主题常给 `rgba` 半透明底色），仍透明就用 Stash 默认 `#202B33`。
2. **表面色**：优先取 `.scene-card.card` 的底色。主题常把卡片改成「半透明白铺在页面上」，裸 `.card` 还是 Stash 实色 `#30404D`；取错会让派生的 `ui` / `bg2` 比页面实际亮两三档。没有主题时 `.scene-card` 透明，自动退回 `.card`。
3. **主色**按优先级取，不能只认 `--accent`：
   - 主按钮是「亮底深字」的**反相按钮** → 底色本身就是强调色。这类主题的 `--accent` 常是未使用的占位色。
   - 主按钮是淡色块（`rgba(accent,.12)`）→ 底色叠到页底上只剩中性灰，改从令牌 / 描边 / 字色里挑第一个真带彩且读得清的。
   - 其余实心按钮：有 `--accent` 就用它，否则退回按钮底色。
4. **半透明必须 `over()`**：按钮 / 卡片表面是 `rgba(255,255,255,.04)` 时，直接算亮度会得到 1.0，反相按钮判定直接失效。
5. **Flexoki 是唯一的数据快通道**：`documentElement` 上有 `--fx-bg` 就认为主题是 Flexoki，直接用内置精确色板，不采样。它按 `--fx-bg` 识别，不按主题名；这是设计稿给定值，属于数据预设，不是样式分支。

> 早期版本还采过 `pageGradient`、`surfaceOpaque`、`liquidGlass`、`stickyTheme` 等标志，并分别为 Sticky / Refract 写分支。这些都已删除；现在 Sticky 的透明卡片、Refract 的抬升玻璃都由下面的通用规则覆盖。

## 派生规则

输入只有 `bg / surface / text / muted / border / primary` 六个，其余全是算出来的。核心关系：

| 令牌 | 规则 |
|---|---|
| `bg` `tx` | 采到的页面底与正文色；`tx` 对 `bg` 不足 4.5:1 直接换成 `#F5F8FA` / `#1C2127` |
| `ui` | 表面色；与 `bg` 对比度 `<1.04` 或 `>3`（主题给错）时，按 `mix(bg, tx, dark ? .07 : .035)` 自算；浅色主题再兜一次 |
| `sheet` | 原生多文字面板采样值 `over` 到页底。**壳比页底亮且对比度 >1.1 时，一律退回页底**：这说明主题给的是抬升玻璃 / 半透明层，弹窗壳不跟这层走。默认主题的壳比页底暗（`#192127 < #202B33`），不受影响 |
| `bg2` | `dark ? mix(bg, ui, .5) : mix(ui, tx, .04)` |
| `ui2` `ui3` | `mix(ui, tx, dark ? .075 : .06)`、`mix(ui, tx, dark ? .145 : .13)`；主题给了合法描边（对 `ui` 对比度 >1.1 且 <3）时 `ui3` 改用它 |
| `bar` | `contrast(bg2, bg) >= 1.1` 用 `bg2`，否则退 `ui`。避免工具栏「没铺底」 |
| `panel` | 反色面板：`bg2` 比壳亮且对壳 `>=1.08` 就用 `bg2`；否则取 `mix(sheet, ui, .5)`，保证「壳 < 框 ≤ 卡」 |
| `panel-strong` | 工具栏已退到卡片面时用 `panel`，否则用 `ui`（大信息面板跟卡片面） |
| `panel2` | 工具栏已退到卡片面时用 `ui2`，否则 `mix(panel, ui, .5)` |
| `edge` `line` `line2` `deep` `hi` `tx1b` `tx3` | 明暗两套比例混色；`tx2` 采到 muted 且比自算更低对比时用采样值，再统一 `fit(…, 4.5)` |
| `re/or/ye/gr/bl/ma` 三档 | 每个色相 `base / pressed(-d) / text(-tx)` 取 Flexoki 色板，再按当前 `ui`/`bg` 用 `fit()` 拉到 3:1（形状）或 4.5:1（文字） |
| `acc` | 采样主色 `fit(acc, [ui], 3)`；**亮度 < 0.09 时退回橙色 `or`**，否则黑色系主题会把主按钮做成黑块 |
| `acc-d` | `mix(acc, #000, dark ? .2 : .14)`；缺它 `:hover` 的 background 会计算成透明，按钮悬停「发白变灰」 |
| `acc-l` | tonal 按钮文字色：dark 下 `fit(mix(acc,#FFF,.25), [ui,bg], 4.5)`，light 直接用 `acc` |
| `acc-tx` | 主按钮文字：白字对比度 ≥3 就用白，否则用 `dark ? on : tx`。**不能拿 `on` 当深色候选** —— 它在浅色主题下等于 `#FFF`，浅主色会白底白字 |

`fit(c, against, ratio, dark)` 的实现是「朝白（dark）/ 朝黑（light）每次混 4%，最多 25 次，直到对 `against` 里每个底都达到 ratio」，不是查表。

### 为什么 `sheet` 这条比具体主题名重要

Refract、Flexoki、Sticky 的主题面板都有「比页底亮一点」的壳。逐主题判断要维护三套阈值；改成「亮过页底就退回页底」后，一套规则覆盖三套主题，而且默认主题不受影响。`:root` 上的 `--sx-sheet` 因此始终是插件弹窗壳的语义色，不用再区分「这是不是玻璃主题」。

## 输出：白名单，不是全色板

`derive()` 内部仍保留完整色板，但只把 CSS / JS 真正消费的令牌写进 `:root`。当前 `EMIT` 35 个（**这 35 个是 stashDiscover 的消费清单，不是通用清单**；别的插件照抄会带进自己根本没用的令牌，按自己的 CSS 重新数）：

```text
bg bg2 sheet panel panel-strong panel2 bar
ui ui2 ui3 edge line line2 deep
tx tx1b tx2 tx3 hi
acc acc-d acc-l acc-tx
or or-tx ye ye-tx bl bl-tx ma
re re-d re-tx gr gr-tx
```

`tokensCss()` 另外输出 4 个派生令牌：

```text
--sx-k       阴影强度（dark 1 / light 0.3）
--sx-sh      常规阴影串
--sx-float   浮层阴影串
--sx-scheme  dark | light，给 color-scheme
```

约定：

- **新增 CSS 要新令牌时，先加进 `EMIT`，再在 CSS 文件头 `:root` 补静态值。** 没登记就不会输出，样式会静默透明。
- `--sx-bg` 是契约里的基色，当前 CSS 没有直接消费，但保留给需要画整页底 / canvas 的消费者；`scan_dead_refs.py` 会把它列为「EMIT 未使用」，属预期。
- 未消费的 `cy` / `pu` 色相、`well` 阴影、`tx2b` / `grey` / `paper` 等字段已经从派生和输出里删掉，不要再加回来。
- `prefix` 默认 `--sx-`；多个插件共存时各用各的命名空间（见移植步骤）。

## 生效与重算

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

- 颜色 / 阴影一律 `var(--sx-*)`；**不要写第二参数回退**（`var(--sx-ui3, rgba(…))`）。令牌由 `:root` 注入，回退永远走不到，只会遮住拼错的令牌名 —— 曾经有四处笔误就是这么藏了几个月的。
- **每个被 CSS 引用的令牌都要有静态值**。当前 35 个核心令牌 + 4 个派生令牌全部在文件头 `:root` 有兜底，没有例外。
- **标题级文字单独一档，而且必须跟着采到的正文色走**：正文吃 `tx`（就是采到的 `text`，对 `bg` 不足 4.5:1 时替成 `#F5F8FA` / `#1C2127`），标题另出一档 `tx-strong = fit(mix(采到的 text, 朝白/朝黑 .18), [卡面, 凹块], 7)` —— 即「主题正文 + 一档」，再对**真坐着的面**拉到 7:1（标题档，正文只要求 4.5）。写死一档（SceneBackfill 原来是 `#c9c7c0`）在正文接近纯白的主题上标题会明显发灰，2026-12-10 用户把它当成「雾蒙蒙」报上来的就是这条。
- **静态兜底要写「全量静态值」，不能写 `light-dark()`**。原因见下节。

### 坑：`light-dark()` 写在自定义属性里，按「消费元素」求值

`--tx: light-dark(#45433e, #c9c7c0)` 这样写，`--tx` 本身不是一个「算好的颜色」：`light-dark()` 在自定义属性的字面值里保留原样，等某个元素 `color: var(--tx)` 时才按**那个元素自己的 `color-scheme`** 选边。层叠、继承都不参与求值。

后果是同一个令牌在页面里能读出两个值。SceneBackfill 实测（Sticky 主题）：

| 取用位置 | `color-scheme` | `--sb-tx` 实际颜色 |
|---|---|---|
| `.sb-page` 内的元素 | `dark` | `#c9c7c0` |
| 直接挂 `<body>` 下的 div（模拟弹窗） | `light`（浏览器默认） | `#45433e` |

也就是说，只要有一处消费点不在我们把 `color-scheme` 设成 `dark` 的那棵子树里（导航栏角标、Modal portal 到 `body` 的弹窗都属于这类），它就会拿到**另一套明暗值**，暗色主题下变成浅色字/浅色描边，看起来像「令牌没生效」。

所以本机制的规矩是：

- 明暗两套中性面由 JS 采样后**下发字面值**（`--tx: #c9c7c0`），明暗分支靠 `html[data-*-mode]` 切换整套字面值，而不是靠 `light-dark()`；
- `color-scheme` 只用来让原生控件（滚动条、checkbox、select）跟随明暗，不承担颜色选择；
- 反过来，如果确实想用 `light-dark()`，就必须保证**每个消费元素**的 `color-scheme` 都对 —— 跨子树（导航栏、portal 弹窗、`position:fixed` 浮层）时不可控，别赌。

这条是文档原来的缺口：`stashDiscover.css` 里 `light-dark` 出现 0 次（静态兜底全是字面量），作者没机会踩，也就没写下来。

- **不要在元素上重新声明 `--sx-*`**：元素级声明会压过 `:root` 继承，换主题后那一块停在旧值。
- 局部变量（`--ssd-modal-*`、`--ssd-mod-c`、`--ssd-card-min`、`--ssd-stick-top`、`--ssd-pager-offset`、`--ssd-studio-bg`）的兜底属于「修饰类缺席时的默认值」，要留。
- 少数固定色是有意不跟主题的，别顺手改：日期选择器 `.ssd-range-cal-pop .react-datepicker__*`（照抄原生 DateInput）、压在封面图上的黑色遮罩与白色箭头、性别色 pill 的 hover 深色、实底按钮上的白字。
- 原生控件（checkbox / select / 日期输入）要显式 `accent-color: var(--sx-acc)` 或 `color-scheme: var(--sx-scheme)`，否则 Chrome 会用系统蓝，和主题强调色不是同一个蓝。

## 与第三方主题抢样式

主题经常把「同一个类名」也写一遍，而且带 `!important`：

```css
/* 某主题给原生浮窗用的 */
.popover.hover-popover-content { background: var(--surface-solid) !important; … }
```

规则是：**我们必须用同级 `!important`，胜在加载顺序靠后**（插件 CSS 在主题 CSS 之后进 `<head>`）。同优先级 + 同 `!important` 时靠后者赢：

```css
.popover.hover-popover-content {
  background: var(--sx-ui) !important;   /* 三个属性都要 !important */
  border: 1px solid var(--sx-ui3) !important;
  color: var(--sx-tx) !important;
  box-shadow: var(--sx-float) !important;
}
```

判断要不要 `!important` 的办法：改完量一次计算样式，值没变就是被抢了。包装到比主题更高优先级的选择器也行，但主题一改选择器就失效；`!important` 更稳，代价是这一块以后要用 `!important` 才能覆盖自己。

目前 `stashDiscover.css` 里还保留两处**功能性**的第三方主题覆盖，不是主题分支，别误删：

1. 徽章浮窗 `.popover.hover-popover-content`：主题对原生浮窗下了 `!important`，必须同级压回。
2. `.ssd-card-grid .scene-card.ssd-scene-card > .card-popovers / > hr`：某主题会隐藏原生卡片浮窗行，而它的 JS 只处理带 `<a href="/scenes/…">` 的卡片，我们的 `div + onclick` 卡片不在其中，必须用更高特异性恢复。

## 五主题基线

2026-12-04 重构后实测（核心令牌与重构前逐项一致）：

| 主题 | `bg` | `sheet` | `panel` | `ui` | `bar` | `acc` |
|---|---|---|---|---|---|---|
| 默认 | `#202B33` | `#192127` | `#283640` | `#30404D` | `#283640` | `#3991C8` |
| Refract | `#111111` | `#111111` | `#181818` | `#1F1F1F` | `#1F1F1F` | `#22C55E` |
| Flexoki | `#100F0F` | `#100F0F` | `#282726` | `#282726` | `#1C1B1A` | `#879A39` |
| StashUI | `#230F1F` | `#230F1F` | `#2C1327` | `#34172E` | `#34172E` | `#FF3E8A` |
| Sticky | `#0D1520` | `#0D1520` | `#121A25` | `#171E29` | `#171E29` | `#ECEDEE` |

注意：Sticky 的 `acc` 是近白 `#ECEDEE`（它的主按钮是白底深字），不是橘红；`--accent` 在该主题里是未使用占位色，采样逻辑已经从按钮反推出正确主色。

## 怎么验证

1. 先确认当前主题：`python stash-testkit/page_theme.py`。主题会在两次实测之间被用户换掉，「取色不对」有一半是主题本来就不是你以为的那个。
2. 跑 `python stash-testkit/theme_tokens.py --plugin stashDiscover`：静态查 CSS 引用令牌是否有 `:root` 兜底、是否二次回退、`:root` 是否用 `light-dark()`；运行时查必需令牌与 `sheet / panel / ui / bar / acc` 层级、对比度。`--static-only` 不启浏览器，`--strict` 把 warning 当失败。
3. 量计算样式，不要靠肉眼：CDP `Runtime.evaluate` 读 `getComputedStyle(document.documentElement).getPropertyValue('--sx-*')`，与 CSS 实际消费的 `getComputedStyle(el)` 对照。
4. 改前后各跑一次快照：35 个核心令牌 + `k/sh/float/scheme`，逐项 diff；只该动到目标那几条。
5. 跑 `python stash-testkit/scan_dead_refs.py --plugin stashDiscover` 查死引用；拼接类名（`ssd-chip--` + kind）和 IIFE 命名会误报，逐条搜前缀确认再删。
6. 视觉抽查至少覆盖：关注页 / 总览 / 最新、场景详情弹窗、外部演员弹窗、入库预览、入库默认字段弹窗、设置页。重点看「弹窗壳是否和页底同色」「框是否比壳亮但不超过卡片」「复选框是否跟随强调色」。

## 移植到 SceneBackfill

> **进度（2026-12-04）**：SceneBackfill 已按同一套原则改造，但**没有整段搬 `suiteTheme()`**，也没换 `--sbf-` 前缀 —— 它本来就用 `--sb-` 命名空间、`suiteTheme` 的 35 个令牌绝大部分它并不消费。落地的是这套机制的四条硬约束：① 令牌全部在 `:root`（导航角标在页面容器外、设置页自检弹窗挂在 body 下，子树里的变量取不到）；② 明暗两套中性面由 JS 按采样结果下发字面值（`light-dark()` 在自定义属性里是按取用元素的 `color-scheme` 求值，body 下会取错）；③ 六个语义色由采样产出并 `fit(…,3)`；④ `html[data-sb-mode]` 代替 React 里的明暗判断，换主题不用等重渲染；⑤ 标题级文字另出一档 `--sb-tx-strong`（`fit(mix(采到的正文, .18), [卡面, 凹块], 7)`），正文/次要文字仍走写死的中性三档（K52，2026-12-10）。要照着做，下面 8 步仍然适用。

这套机制与插件无关，整段可搬。建议按下面顺序，不要边搬边改逻辑：

1. **复制生产者**：把 `stashDiscover.js` 里 `suiteTheme()` 整段（`FLEX` / `HUES` / `STASH` / `SHADOW` / `parse` / `hex` / `over` / `mix` / `lum` / `contrast` / `fit` / `panelFor` / `derive` / `EMIT` / `tokensCss` / `T`）原样复制到 `SceneBackfill` 的主模块。
2. **换命名空间**：实例化时显式给前缀，避免两个插件的 `:root` 令牌互相覆盖：
   ```js
   var THEME = suiteTheme({ id: "sbf-sx", scope: ":root", prefix: "--sbf-" });
   if (document.body) THEME.start();
   else document.addEventListener("DOMContentLoaded", function () { THEME.start(); });
   ```
   `id` 必须全页唯一；`prefix` 改完后，CSS 里所有 `--sx-*` 同步改成 `--sbf-*`，文件头兜底块也改成 `--sbf-*`。
3. **复制静态兜底**：把 `stashDiscover.css` 文件头那组 `:root { --sx-*: … }` 复制过去，改前缀。35 个核心令牌 + `k/sh/float/scheme` 一个都不能少；缺哪个，首帧就透明。
4. **迁移消费**：把 `SceneBackfill` CSS 里的硬编码色 / 主题变量逐个换成 `var(--sbf-*)`。先换背景、面板、边框、文字四类，再换主色 / 语义色。不要保留 `var(--sbf-ui3, rgba(…))` 这种第二参数回退。
5. **插件私有令牌走 `extra`**：`suiteTheme` 的 `extra({ t, mode, mix, fit, contrast })` 可以追加插件自己的令牌（比如进度条、状态点），不要往 `EMIT` 里塞只属于一个插件的字段。
6. **补 `!important` 覆盖**：如果 `SceneBackfill` 也用了 `.popover`、`.card-popovers` 这类原生类名，先量一次计算样式；被主题盖掉才加同级 `!important`，不要预先全加。
7. **跑五主题回归**：默认 / Refract / Flexoki / StashUI / Sticky 各切一次，重新导航页面，抓 `--sbf-*` 快照；与基线比，只允许新增插件私有令牌，不允许核心令牌漂移。
8. **视觉抽查**：`SceneBackfill` 的弹窗、列表、工具条、空态、错误态各看一遍；重点仍是「壳 / 框 / 卡」三层关系和复选框强调色。

### 移植时最容易踩的坑

- **两个插件都用 `:root --sx-*`**：它们会在每个页面同时加载，后注入的覆盖前一个。必须换前缀，不要图省事共用。
- **只复制了 `derive()` 没复制 `EMIT` 白名单**：样式里写了一堆 `--sx-*`，`:root` 里却没有，全部透明。
- **把 `sheet` 采样值直接当弹窗壳**：遇到抬升玻璃主题，弹窗会比页底亮一截；必须保留「亮过页底就退回页底」这条。
- **用主题名做判断**：主题作者改个 class 就失效；只认页面算出来的颜色和 `--fx-bg` 这种稳定数据入口。
- **在元素上重声明令牌**：弹窗 / 卡片一旦自己写 `--sx-*`，换主题后那块永远停在旧值。

## 文件位置

- 生产者：`stashDiscover/stashDiscover.js` 的 `suiteTheme()`。
- 消费者：`stashDiscover/stashDiscover.css`、`stashDiscover/discover.js`。
- 静态兜底：`stashDiscover/stashDiscover.css` 文件头 `:root`。
- 主题识别：`stash-testkit/page_theme.py`。
- 令牌契约检查：`stash-testkit/theme_tokens.py`。
- 主题基线快照：`stash-testkit/theme_snapshot.py`。
- 死引用扫描：`stash-testkit/scan_dead_refs.py`。
- 具体坑：`stash-testkit/tests/stashDiscover/PITFALLS.md`。
