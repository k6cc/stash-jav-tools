# stashDiscover — 实测经验与坑

> 反直觉结论，以及「只有一条路能走」的记录。按主题分组，与轮次无关；条尾注明出处轮次。
> 遇到诡异现象先 grep 关键词再动手。某一轮具体改了什么见 [HISTORY.md](HISTORY.md)。

分组：卡片状态环 · 多选图标与层级 · 弹窗滚动 · 临时查看已忽略 · 重复忽略 ·
CSS 特异性与顺序 · 布局与尺寸基线 · Stash 宿主机制 · 浏览器与 JS · 测试方法 · 业务逻辑 ·
关注页读状态与顺序快照 · 忽略记录（id 集 / 服务端分块 / rev 只读文件头）

---

## 卡片状态环：三种画法与取舍（2026-10-30 实测）

给场景卡画一圈「状态描边」（未读红框 / 多选蓝框），只有三种画法，实测结果：

| 画法 | 结果 |
|---|---|
| `outline` / `box-shadow` 画在卡片根 | 封面区**完全看不到**，只剩文字区那半圈 |
| `outline` 画在封面区块（`.video-section`）上 | 仍被它内部的 `<img>` 盖掉，只剩封面底边/右边一条 |
| 伪元素覆盖层（`inset:0` + `z-index`） | 四边完整，且 blur 插件开着也清晰 |

前两种失败的原因相同：`outline` / `box-shadow` 属于**元素自身绘制**，任何定位子元素都画在它
上面。所以这不是「选一种更好的」，而是只有伪元素这条路能走。

- 关注页未读：`.ssd-card-new::after`，z-index 12，2px 红边 + 整卡 9% 淡红。
- 多选选态：`.scene-card.is-sel::before`，z-index 13，只画边不染底。
- **故意占两个伪元素槽位**：卡片可能同时「未读 + 已选」，两层各画各的才能都成立；挤在一个
  槽位上，后声明的规则会把另一个整条顶掉（未读标记在多选期间就消失了）。
- 选态不染底：多选时要靠封面认片，整屏发蓝反而挡事；未读那 9% 是因为它要当一条常驻信息。
- z-index 阶梯：角标 9 < 未读环 12 < 选态环 13 < 勾选圈 14 < 演员小卡徽章 15 < 工具栏 25/90 < 弹层 99999。
  **演员小卡的「新作 N」徽章必须高于选态环**：它 `top:0 + translateY(-50%)` 骑在卡片上边框上，
  环在上层会从徽章文字中间划一道蓝线（用户 2026-10-30「边框应该在徽章下方」）。场景卡的角标
  不骑边，所以不需要这一层。
- 列表模式是例外（`<tr>` 不能定位）：`td` 14% 淡红 + 封面自身 `outline-offset:-2px`，
  前提是那张封面上面没有别的子元素 —— 换成卡片就必须走伪元素。

## 多选入口图标与选中态层级（2026-10-30）

- 入口图标 =「框里一支笔」的编辑图标（`I.selToggle` / `SSD_ICON_EDIT`，同一段 path），15px
  与工具栏其它图标一致。演进过程：复选框（像「未勾选项」）→ 放大到 20px（留白还是散）→
  「三行带勾」（和右边的列表视图撞脸）→ 现在这个。全选仍是 空盒 / 盒+勾 —— 两套图案分工：
  入口说「这是批量操作」，全选说「选没选」，不混。发现页入口位置移到「24 / 页」右侧
  （与视图切换连成一组「这一屏怎么展示」）。
- **选中描边不能用 outline / box-shadow**：两者都是元素自身绘制的，会被 `position: relative`
  的封面区（`.video-section`）整块盖住，只剩文字区那半圈（用户 2026-10-30 反馈「封面盖在
  选中边框上面」）。改画在卡片 `::before`（inset: 0 / z-index 13）：发现页 `--sx-acc`、
  演员页 `--ssd-sel-acc`。列表模式不受影响（那边是整行淡底）。
- `.ssd-dp-selbox` z-index 6 → 14：`.ssd-badges`(9) / `.studio-overlay`(8) 之前压在这颗勾选圈上。
- 多选态 `.ssd-badges` 默认在左上 6px，和勾选圈（8px, 24px 见方）完全重叠 → 让到 38px；
  `data-badge-pos="bl"`（底部）本来不撞，不动。
- 回归：`probe_batch_select.js`、`probe_tab_select.js`。**探针跑法**：先 `--path /` 并 `sleep 2500`
  等首页导航渲染，再点 `/performers` 列表页、`pushState` 进详情页 —— 直接 `--path /performers/xx`
  会被 SPA 弹回 `/`，首页直接 pushState 也进不去。

## 弹窗滚动容器是 .ssd-modal-body（2026-10-30）

`.ssd-modal` 是 `overflow:hidden`，`scrollHeight === clientHeight`（实测差 0），滚它等于没滚，
所以「点搜索资源后自动上滑到底」静默失效了很久。改滚 `.ssd-modal-body`；结果渲染后再把
`.ssd-search-header` 对齐到可视区顶部（否则滚动位置停在列表中间），翻页同样对齐。

- 回归：`probe_search_scroll.js` —— onClick.top == max、afterRender.headerOffset == 8、翻页后仍 8。

## 「临时查看已忽略」为什么不能靠摘列表（2026-10-30）

演员页「发现」tab 原来在忽略后把卡片从 `cachedMissing` **splice 掉**，于是片一旦被忽略就
从这个 tab 彻底消失 —— 空态还提示「清除搜索可查看已发现的全部场景」，点了也没用（搜索和
忽略是两个独立过滤器）。现在：

- 忽略只写记录，**不动 `cachedMissing`**；隐藏完全交给 `getFilteredMissing()` 的过滤器。
  代价是 `cachedMissing.length` 不再等于「可见条数」，计数行改用 `filtered.length`（本来也是）。
- `_state.showIgnored`（session 级，换人/刷新复位）打开时跳过忽略过滤，卡片回来，封面挂
  `.ssd-overlay-ignored`；工具栏下方出 chip「已忽略：临时显示 · 本次」+「恢复隐藏」。
- 空态分两种：搜索没命中（`no-match`，动作是清除搜索）vs 都忽略了（`ignored-hidden`，
  动作是「查看已忽略的场景」）。两者同时成立时（搜索 + 有已忽略）抬头按「没有匹配的场景」走，
  按钮变「清除搜索并查看已忽略」—— 只清搜索还是空屏，只显示忽略又会被搜索挡住。
- 角标颜色写死 `rgba(209,77,65,.94)`：演员 tab 不在 suiteTheme 的 `--sx-*` 作用域里，
  `color-mix(var(--sx-re)...)` 会整条失效只剩白字（实测第一版就是这么瞎的）。
- 回归：`probe_ignored_show.js` —— 全忽略 → 面板 → 打开（8 卡 / 8 徽章 / chip / 计数含已忽略）
  → 恢复隐藏 → 记录差集清零。

## 对「已忽略的场景」再点一次忽略（2026-10-30 实测结论）

「临时查看已忽略」打开后，已忽略的卡片照样能进多选、照样能点忽略 —— 这条路径必须想清楚：

- **存储层是幂等的**：`ignoreScene()` 命中已有键时不覆盖、不新增（`at` 保持不变），
  重复忽略后 payload 字节数一模一样（实测 2174 → 2174），不会写出重复键、不会虚增条数。
- **真正的坑在撤销，不在写入**：批量忽略把本次的 key 收进 `keys[]` 供「撤销」回滚。
  若把「早就忽略过的场景」也算进去，一次撤销会连**更早那次**忽略一起删掉 —— 用户只是
  顺手全选了一次，昨天/上周的决策就没了。所以三处都改成：命中已忽略就 `already++` 跳过，
  不进 `keys[]`。
  - `tabSelIgnore()`（演员页发现 tab）、`batchIgnoreSelected()`（发现页）、
    `toggleIgnoreScene()`（场景详情弹窗，弹窗里直接提示「已在忽略列表里」不动作）。
  - 全选都是已忽略项时 `keys` 为空 —— 这时报「存储写不进去（可能已满）」是**误报**，
    改写「选中的 N 项都已在忽略列表里，无需重复忽略」。
- **撤销要真的重扫**：原来只清 `cachedMissing` + `renderTabContent()`，注释写的是「原地重扫」
  但根本没扫 —— 实测撤销后列表一直空着，要用户手动刷新才回来。改调 `loadMissingScenes()`。
- 回归：`probe_reignore.js` —— 8 部里留 5 部旧记录 → 全选 8 部再忽略（应只新增 3 部、
  旧 5 部 `at` 不变、toast 报「已忽略 3 部 · 5 部已在列表，跳过」）→ 撤销（应只剩旧 5 部、
  且键集合完全一致）→ 再来一次（应提示「都已在忽略列表里」而非误报写失败）。

---

## CSS 特异性与源码顺序

同一层意图被另一条规则压掉时，**先数特异性，再数源码位置**；两者都相同才是真没生效。

- **`.ssd-dp-grid.mini` 的 `display:grid` 压掉 `.ssd-dp-iggrid` 的 `display:flex`**（(0,2,0) vs
  (0,1,0)）。已忽略页演员 tab 的容器同时带这两个类，结果卡片按 grid 轨道 180px 排、`width:236px`
  照样生效 → **相邻卡片重叠 56px**，前几张的「恢复」按钮被下一张头像盖住。肉眼只看到最后一张
  有按钮。修法：显式写 `.ssd-dp-iggrid.ssd-dp-grid.mini { display: flex; ... }`。（第二轮）
- **只改 `gap` 不生效，也是这条**：`.ssd-dp-page .ssd-card-grid`(0,2,0) 的 `display:grid` 还在，
  实测 gap 仍是 82px。要连 `display` 一起写 `.ssd-dp-page .ssd-dp-iggrid { display:flex; gap:6px }`。（第四轮）
- **`@media (max-width:480px)` 里还有一份 (0,3,0)**：390 视口下会把卡片算成 82px 宽 →
  那条规则要加 `:not(.ssd-dp-iggrid)`。（第四轮）
- **同特异性靠源码顺序决出**：`.ssd-dp-btn.solid` 与 `.ssd-dp-btn.ssd-dp-setbtn` 都是 (0,2,0)，
  setbtn 在文件更后（3269 行）所以 `height:30px` 生效、solid 只负责底色。**别把 setbtn 往前挪。**（第七轮）
- **详情弹窗宽度必须写双类名**：`.ssd-dp-modal.ssd-dp-igmodal`；只写 `.ssd-dp-igmodal` 会被文件里
  更靠后的 `.ssd-dp-modal` 同特异性改回 760。（第二轮）
- **判断「元素看不见」不要只看 `getComputedStyle`**（全是 visible / opacity 1），用
  `document.elementFromPoint(中心)` 看实际命中谁 —— 重叠、遮挡一眼就出来。（第二轮）
- **「隐藏」被自己的「两行截断」盖掉（v2.8.3 回归）**：`.ssd-dp-page[data-studio-badge="none"]
  .studio-overlay{display:none}` 与 clamp 用的 `.ssd-dp-page .ssd-card-grid .studio-overlay
  {display:-webkit-box}` 同为 (0,3,0)，clamp 那条写在后面 → 隐藏整条失效。
  **症状极易误判成主题兼容问题**：位置能改（`tl`/`bl` 规则特异性更高）只有隐藏不动。实测
  Flexoki 与 stashui 两个主题都只是背锅 —— 它们对 `.studio-overlay` 只写 `display:flex` 这类
  (0,2,0)，本来就压不过。(0,3,0) 那条。
  判据：`getComputedStyle(el).display` 拿到 `flow-root` / `-webkit-box` 而不是 `none`（Chrome 把
  `display:-webkit-box` 算成 `flow-root`，别以为看错了）。排查手法：遍历 `document.styleSheets`，
  带 `ruleIndex` 打印所有含该类的规则，相邻两条同特异性一眼就看到谁在后面。
  修法两件事：clamp 那条加 `:not([data-studio-badge="none"])`；隐藏那条加 `!important`
  （主题也会写 `display:flex`，开关要有最终话事权）。弹层 `.ssd-dp-modal-scenes` 走同一套规则，
  它读的是**已保存的偏好**而不是页面上临时改的属性。（2026-11-15）

- **照抄库的 chunk 骨架时必须连配色一起审**：发现页没加载 DateInput chunk，日历卡是照着 chunk
  抄的一份骨架，结果把库的浅色默认 `#aeaeae` 也抄了回来 —— 暗色主题下表头下边线与月/年下拉边框
  比四周亮一档（`rgb(174,174,174)` vs 周围的 `rgb(48,64,77)`）。改成
  `var(--bs-border-color,#30404d)`；**但 Stash 的 `--bs-*` 变量实测全为空**（`getComputedStyle`
  取不到，html/body 都没有），实际一直走 fallback，别以为变量真的生效。改完必须同一趟重量几何
  （卡 212×209 / 表头 56 / 日格 24 / 箭头 32 / 选中 `rgb(33,107,165)`），确认只换色没动布局。
  （2026-11-27，O4；`probe_calendar_border.js`）

## 布局与尺寸基线

- **原生 `.btn` 实测**：高 33px、`padding 5.25px 10.5px`、`border-radius 3.5px`；
  `.btn-secondary` bg `rgb(57,75,89)`、`.btn-primary` bg `rgb(19,124,189)`。图标按钮**只写
  `width` 会得到 26px 高**（inline-flex + svg 撑不出高度）→ 必须 `width:36px; height:33px; padding:0`。（第四轮）
- **原生 `.filtered-list-toolbar` 高 48，选态 47**：多选态不能变高，操作组按钮必须 33px。（第二轮）
- **`.filtered-list-toolbar` 的底色是 Stash 给的**：原生规则里就有 `background-color: rgb(32,43,51)`
  （Dark 主题编译值，不是 CSS 变量）。插件不覆盖就跟着主题走；写 `background: var(--x)` 反而在
  切主题后停在旧色。之前那个「未知黑色底 `#1c1c1c`」就是自己写死的。（第四轮）
- **三格连体按钮用原生 `.btn-group` 就有**：`> .btn:not(:first-child){margin-left:-1px}` 把相邻
  边框叠成一条，首尾 `border-top-*-radius: 0` → 整组一个外框（实测相邻格 `left - prev.right = -1`）。
  数量格是 `span.btn`，照样吃这套规则。（第四轮）
- **工具栏控件错位 3px 的元凶是 bootstrap label 的 `margin-bottom: .5rem`**：flex 行
  `align-items:center` 对齐的是 margin-box，label 比按钮高 7px，视觉上低 3px。修法
  `.ssd-dp-ignsearch { height:30px; margin:0; align-items:center }`。（第四轮）
- **`.ssd-dp-btn.primary` 的文字色是 `--sx-acc-tx`，由 `derive()` 算**：原实现拿 `t.on` 当深色
  候选，但 `t.on` 在 light 主题下就等于 `#FFF` → 只有「白/白」两个分支，浅主色会白底白字；
  dark 主题下主色蓝（`#3991C8`）反而被判成深墨色（对比度 5.07 > 3.47）→ 蓝底黑字，与原生
  `.btn-primary` 的白字不一致（用户 2026-11-05 实测「加入库 / 全部已读」）。现在的口径：
  白字对比度 ≥ 3 就用白，否则用主题文字色。改这一处同时覆盖 `.ssd-dp-toolbar.is-open .ssd-dp-more`
  与 `.ssd-dp-viewtoggle button.on`（都吃 `--sx-acc-tx`）。（2026-11-05）
  **半透明底的那颗（`.ssd-dp-btn.tonal`：搜索资源 / 详情 / 取关）吃 `--sx-acc-l`**：
  13% 主色底 + 纯 `--sx-acc` 只有 3.5:1，深色主题下发暗；`acc-l` 在 dark 下混白 25%
  再 `fit(...,4.5)` → 实测 `#71B0D8`、5.1:1，light 下直接等于主色。
- **演员名 pill 按性别上色，色值写死不走主题**（用户 2026-11-05 采纳论坛建议②，最终**原样用
  对方给的三个色值**，不再加深）：`.pf-f` 粉 `#ff69b4`、`.pf-m` 蓝 `#4169e1`、跨性别 `#dda0dd`
  （`.pf-tf` / `.pf-tm` 共用，他的方案只有一档），无 `gender` 落回 `--ssd-info`。白字对比度
  2.65 / 4.85 / 2.07 —— 低于 4.5，靠 `.ssd-btn` 的 `text-shadow: 0 1px 1px rgba(0,0,0,.3)`
  撑可读性，用户对照截图确认观感可接受；**不要再为了对比度把颜色改深**，那样阴影在深底上
  反而看不清（浅底才是他截图里阴影明显的原因）。**`gender` 只在 `findScene` 里取到**
  （`BOX_SCENE_DETAIL_FIELDS`），列表字段集没有 → 弹窗首帧那批 pill 是蓝的，详情返回后才变色，
  属于预期，别当成没生效。（2026-11-05）
- **别用 grid 的 `auto-fill`**：会生成空轨道，宽屏上卡片组贴左；`minmax(150px,172px)` 实测在
  1252 容器里算出 5 列 242px（不是预期的 7 列 172px），行为不可预期。定宽卡 + flex 换行 + 居中。（第二轮）
- **`.ssd-dp-tabs` 自带 4px padding + 1px 边框**，选态 tabs 会高到 39px →
  `.ssd-dp-igntabs { height:30px; padding:0 3px }` + tab `height:24px`。（第二轮）
- **sticky 的三个前提**：① 内容要够长（见「测试方法」）；② **粘住范围受父容器边界限制**；
  ③ 背景必须不透明（`var(--sx-bg)`），否则卡片从下面透上来。（第二轮 / 第四轮）
- **图标 svg 要铺满同样的范围**：`&times;` 换成 svg 后，一个 11px 的方框旁边挂 7.5px 的叉就是
  「小一圈」，path 要写 `M4.5 4.5l15 15` 而不是 `M6 6l12 12`。（第六轮）
- **窄屏要让按钮换行但别铺满**：`flex: 1 1 100%` 会让按钮占满整行像多出一条信息栏，只改
  `flex-basis` 又压不住 `flex-shrink:0`。可靠做法是塞一个 `flex: 0 0 100%; height: 0` 的占位 div
  强制断行。（第七轮）
- **混排图片后不能再 `facts.join(" · ")`**：一行里国旗是 `<img>`、性别是带色 span、年龄是文本，
  只能按节点 append，分隔靠 flex `gap`。（第七轮）
- **骨架占位要复用真实卡的容器类，`trimRows` 才数得对列**：`.ssd-dp-grid` 普通态是
  `display:block`（只有 `.ssd-dp-grid.mini` 是 grid），场景卡骨架只挂它 → 12~24 张卡整宽竖排，
  `trimRows` 只数到 1 列，`latest` 骨架高达 2099px 而真实内容 648px。容器用
  `.ssd-card-grid.ssd-dp-grid` 双类名：列宽交给 `repeat(auto-fill,minmax(--ssd-card-min,1fr))`，
  宽度靠 `.ssd-dp-sec > .ssd-dp-grid{width:100%}`。迷你骨架单用 `.ssd-dp-grid.mini` 即可。
- **骨架只能对齐「典型卡高」，别把 0 差当验收标准**：真实卡高度由内容撑开（长标题 / 角标多一行），
  标准档实测骨架 325 → 落地 346（+21 / +22，迷你卡 0）。验收看三件事：页头元素身份不变
  （没有整页重建）、模块高度差 ≤ 一行、整页高度抖动（实测 44px）。回归脚本
  `scripts/probe_overview_placeholder.js`。

## Stash 宿主机制

- **顶栏高度量到 0 不是「没有顶栏」，是脚本比 React 早**：`nav.top-nav.navbar` 是
  `position: fixed; top:0; z-index:1030; height:48.75px`。`initPlugin` 里立刻量会得到 0，写进
  `--ssd-stick-top: 0px` 后工具栏贴在 0，被顶栏整块盖住（`elementFromPoint` 命中的是 nav）。
  修法两条一起：① 量到 0 **不覆盖**已有值；② `[400,1200,3000]` 三次延时重测 + `mountPage()` 再调。
  判据：`bar.getBoundingClientRect().top === nav.bottom`。（第四轮）
- **移动端顶栏是 `fixed-top` 但贴在屏幕底部**：390×844 实测 rect `top 759 / height 85`，桌面端是
  `top 0 / 49`。所以「fixed 就把高度加进 `--ssd-stick-top`」是错的，会凭空空出 85px。判据要加
  位置：`rect.top <= 8 && position !== "static"` 才算挡在顶部；写 0 时**不要**再用「量到 0 就别
  覆盖」那道保护（它是防 SPA 未布局的），区分办法是 `rect.height === 0` 直接 return。（第六轮）
- **插件 nav 入口想「像 binge 一样是原生开关」，靠三件事拼出来**（Stash 没有原生插件菜单项）：
  ① `patch.before("CheckboxGroup")` 往 `menu-items` 组里塞 `{id}`，设置页就出现和内置项一样的
  复选框；② 在 `MainNavBar.MenuItems` 的 patch 里自己读 `configuration.interface.menuItems`
  决定渲不渲染；③ 首次装一份 seed。`MainNavbar.tsx` 的 `allMenuItems` 是硬编码 8 项，`menuItems`
  只过滤这 8 项 —— 插件项永远轮不到 Stash 自己渲染，必须自己塞。（第五轮）
- **徽章与挂载方式无关**：`DiscoverNavItem` 本来就是 React 组件，徽章是组件内 `useState` +
  订阅 `ssd:unread-changed`，改「谁决定显示」不用动徽章那 20 行。（第五轮）
- **插件 `exec: [python, …]` 不需要改成 `python3`**：`pkg/python/exec.go` 的 `Resolve()` 自己先
  `LookPath("python3")` 再找 `python`，还支持设置里的解释器路径。真正的前提是**容器里装了
  Python** —— 官方镜像只装 `ca-certificates vips-tools ffmpeg`。（第四轮）
- **`main` 里读参数的方式决定了任务页按钮注定没用**：前端走 `runPluginOperation` 把 `{mode,query}`
  交给进程；tasks 的 `defaultArgs` 只在手动点击时生效，而手动点击没有 query / magnet，
  `runPluginTask` 又只把 stdout 当日志、不解析 `{"error"}` → 任务页显示「完成、无错误、什么都没
  发生」。（第七轮）
- **`sys.stdin` 必须自己按 UTF-8 解码**：Stash 把 args 以 UTF-8 写进 stdin，而 Windows 下
  `sys.stdin` 默认用本地代码页（中文系统 cp936）+ `surrogateescape` —— 纯 ASCII 的 `mode` / `lang`
  没问题，**中文/日文搜索词**要么直接 `UnicodeDecodeError`，要么变成孤立代理项
  （`U+DC80..DCFF`），一路传到 `urllib.parse.quote()` 才炸成
  `UnicodeEncodeError: ... '\udc98' ... surrogates not allowed`（论坛实测日文标题）。
  stdout/stderr 早就 `reconfigure(encoding="utf-8")` 了，只有 stdin 漏了：
  `sys.stdin.reconfigure(encoding="utf-8", errors="replace")`。判据：
  `runPluginOperation(args:{mode:"search", query:"麻薬捜査官"})`，修前必报错、修后返回结果。
  另在 `main` 里对 `query`/`magnet`/`savepath` 过一遍 `_safe_text()`（清孤立代理项），
  防止旧前端或 argv 通道再带进来。（2026-11-05）
- **NUMBER 类型设置项「没填」会被存成 0，不是空**：`type: NUMBER` 的项在设置页显示的数字和
  落盘的值都以 0 兜底 —— 用户点过一次保存，`plugins.<id>` 里就多一个 `key: 0`，之后无论代码怎么
  兜默认值，设置页永远显示 0。要「可留空」只能改 `type: STRING`（同 `previewDays`），并把历史
  脏值删掉：判据是 `typeof v === "number" && v === 0`（JSON number 只可能来自旧类型；用户手填的
  是字符串 `"0"`，那个 0 有语义）。改完记得 `configurePlugin` 是**整体替换**，要把读回来的 map
  整个带回去，而且别和 `seedNavOnce` 并行跑（两条链互相覆盖）。（2026-10-31）
  实测（合成配置回放迁移、跑完还原）：`{recentDays:0(int), jackettTimeout:"0"(str)}` → 只删
  `recentDays`，字符串 `"0"` 和其余键原样保留；`{recentDays:180(int), jackettTimeout:0(int)}` →
  只删 `jackettTimeout`，`180` 连类型都不变。唯一副作用：旧类型下**故意**填 0 表示「不限」的人会
  被清成默认 180 —— 旧类型里「没填」和「填 0」是同一个值，无法区分，只能按误存处理；重新填一次
  `0`（这次是字符串）即可，迁移只跑一次（`SSD:cfgMigrated.v2`）。
- **原生 `.studio-overlay` 是 `height: 10%`，不是按内容撑高**：宿主 CSS 里写死 `height: 10%;
  max-width: 40%; overflow: visible`，单行刚好。把它改到底部（`bottom:6px`）后，名字换行时
  盒子还是 10%（136px 封面 → 13.6px），多出来的行按 `overflow: visible` 往下画，直接**掉到封面外**
  的文字区；顶部两档看不出问题（溢出的行落在封面里）。
  同一个 `height: 10%` 还会咬第二口：想用 `-webkit-line-clamp: 2` 截两行时它必须配
  `overflow: hidden`，而 10% 高度会把第二行整行裁掉（省略号都看不到）。所以两件事都要先
  `height: auto`。另注意被截断的文本要落在真正装文字的元素上 —— 原生把名字包在 `inline-block`
  的 `<a>` 里，父 div 只有一个原子子盒，clamp 写在父级截不到内部的行，两层都得写。
  判据：`getBoundingClientRect().height` 与 `scrollHeight` 不等就是没生效（实测单行 12 /
  两行 24 / 三行被截在 24，`bottom` 恒 6，`top` 始终在封面内）。（2026-11-15）
- **本机的工作室名是 peekaboo 生成的假名，别拿它验证内容**：peekaboo 把 `.studio-overlay`
  里的文本整段替换成随机名（元素上留 `data-peekaboo-masked`），实测往真卡片里写文本 600ms 内就被
  改回去、60ms 定时纠正也压不住；克隆节点、甚至自己新建的 `.studio-overlay` 一样会被改写
  （它在 document 上观察）。**验证排版/截断前先关掉遮挡**：导航栏的眼睛按钮或 `Shift+Alt+B`，
  也可以在插件设置里把 Shield on 关掉 —— 比绕过去省事。真不方便关时把测试节点放进 **Shadow DOM**
  （MutationObserver 看不到 shadow 树），或者只看几何量。（2026-11-15）
- **主题会在两次实测之间被换掉，先确认再下结论**：同一个现象可能是「主题本来就不是你以为
  的那个」造成的（2026-11-30 把用户实际切到的 Flexoki 当成 sticky 误判，改错一处判据又回退）。
  跑 `stash-testkit/page_theme.py` 拿到主题名 / `sticky-theme-*` 变体 / 页面与卡片底色，
  写进结论里再判断。主题特征：Flexoki 有 `--fx-bg`；Sticky 有 `--card-bg` 且 html 带
  `sticky-*`；Refract 的 body 带 `stash-liquid-glass`。
- **主题令牌按契约验，不靠肉眼**：先 `page_theme.py` 确认身份，再跑
  `python stash-testkit/theme_tokens.py --plugin stashDiscover` 查静态兜底与
  `sheet / panel / ui / bar / acc` 层级；切主题前后用 `theme_snapshot.py` 存基线 diff。
  规则与五主题基线见根 `README.md`「主题令牌（跨插件）」。
- **Sticky 的手写选择器会劫持 `.btn` 里的任何尾随元素**：`> * .btn > span ~ *` 把角标钉到
  `right:0 / top:0`，手机底栏那条 `> .sticky-tab .btn span` 更是直接 `clip:rect(0 0 0 0)`
  压成 1px —— 角标若用 `<span>` 在手机上会整个消失（实测 15×1）。要做角标：元素用 `<b>`，
  数字放 `data-n` 由 `::after` 渲染（主题算导航页名时会删「纯数字 span」，带文字会污染页面 key）。
  判断是否交给主题：`closest('.sticky-tab') / closest('.sticky-more')`（结构判据，关主题自动失效），
  不要读 computed 定位 —— 自己布局反推出来的值会让它锁死在让位态。
- **Sticky 只给复合选择器的卡片套 `--card-bg`**：`.scene-card.card` / `.grid-card.card` /
  `.performer-card.card` 是 `rgba(255,255,255,.04)`，裸 `.card` 仍是 Stash 实色 `#30404D`。
  采样表面色要用前者，否则派生出的 `ui/bg2` 比页面实际亮两三档、还偏蓝（2026-11-30）。

## 数据与标识

- **endpoint 自带冒号，`split(":")` 必错**：忽略记录的键是 `endpoint:stashId`，endpoint 是
  `https://stashdb.org/graphql`。`split(":")` 会把 `https` 当 endpoint，补全请求永远找不到 box
  （第一版补全一条都没成）。一律 `lastIndexOf(":")` 从右切；显示「来源」同理，否则出现
  `来源 https · //stashdb.org/graphql`。（第六轮）
- **`batchAddPerformers` 的 endpoint 必须是完整 URL**：索引 `byStashId` 按
  `sid.endpoint.toLowerCase()` 精确匹配，传短名 `"javstash"` 一律 miss → 走 create 路径。
  实测同一位演员：完整 URL → `exist:1`；`"javstash"` → `ok:1`。不会产生重复演员（Stash 对同
  stash_id 会合并），但统计里「跳过」被算成「新建」，汇总符号就错了。发现页 `__ssdItem.endpoint`
  传的是完整 URL，这条路正常。（第四轮）
- **BRAND_MAP 只做显示名映射**（唯一引用处是 `BRAND_MAP[host] || …`），改键顺序不影响搜索顺序
  —— 论坛里「调顺序结果更准」是心理作用。（第五轮）
- **入口 seed 会真的改用户配置**：`configureInterface` 写 `menuItems`、`configurePlugin` 写
  `navSeeded`，两者都持久化。验证「首次安装」分支得先把 `stashDiscover` 从 menuItems 去掉、
  并删掉配置里的 `navSeeded`，别靠「重新装一次」。（第六轮）

- **「不知道」和「0」必须在出口处就分开**：源站全挂、该源没有关联演员（`linkedCount === 0`）、
  只剩空洞陈旧缓存（`fromCache === "stale"` 且 0 条）—— 这三种情况渲染成 `0 scenes / 0 performers`
  会被读成「库被清空了」。统一走 `dataBlind()` 判定，计数显示 `—` 并在 `title` 写原因；Latest /
  Upcoming 也不许写 `No unowned new scenes` / `No upcoming scenes`。**新增模块先问一句：这个 0 是
  「查了没有」还是「没查到」？** 注意断源时 `2/4 failed` 只含 trending / trendingPerf，latest 是
  「成功但 0 条」（本地演员在该源下没有 ID，`linked=[]` 直接返回空）——光看 `_err` 修不掉。（2026-11-27）
- **先核域名拼写，再怀疑网络**：`javastash.org`（多一个 a）全球 NXDOMAIN，表现却是「站点下线 /
  节点故障 / 插件品牌名乱了」（`BRAND_MAP` 按 host 匹配不到 → 徽章回落成原始 URL）。同一域名打对
  一个字母（`javstash.org`）立刻正常。（2026-11-27）

## 浏览器与 JS

- **`\p{L}` 不能用**：`/[^\p{L}\p{N}]+/u` 在**解析期**就要求引擎支持 Unicode 属性转义，老浏览器
  直接抛 SyntaxError，**整个插件脚本连加载都过不去**（不是运行时报错）。归一化改用显式范围：
  `[^a-z0-9\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]`。（第五轮）
- **国旗 emoji 在 Windows 上根本走不通，别再「修」**：`String.fromCodePoint(0x1F1E6+…)` 拼出的
  区域指示符，Segoe UI Emoji 没有国旗字形 → 退化成「JP」两个字母；macOS/iOS 才有旗帜。要真旗面
  只能用图片（`https://flagcdn.com/w40/<cc>.png`，`onerror` 换成字母）。CSP 实测 `img-src data: *`，
  外链图片不受限。（第七轮）
- **抓 toast 别靠时序**：类名是 `.ssd-toast`（**不是** `.ssd-dp-toast`），挂在 `document.body`，
  6s 后 remove。进度条消失到 toast 出现只差一帧，轮询容易两头空 —— 用
  `MutationObserver(document.body, {childList:true})` 记 addedNodes 最稳。（第四轮）

- **节流的间隔要挂在「上次发起时间」上，不是「下次可发时间」**：写成
  `nextAt = max(now, nextAt) + gap` 时，第一次请求把 `nextAt` 置成 `now`，第二次读到的
  `wait = nextAt - now ≈ 0` —— gap 只被推到了将来、没被任何人等过。改成 `lastAt` 后
  `wait = max(0, lastAt + gap - now)` 才对：平时 `gap=0` → `wait` 恒 0（零开销），惩罚期才真排队。
  这个错五条功能用例全绿，只有耗时断言（同源间隔 1s）抓得到。（2026-10-31，429 退避）

- **图片负缓存的「跳过窗口」要和探测路径一致**：卡片封面 `setCoverImage` 的 `next()` 一度只看
  12h TTL，网络波动时 `onerror` 一次就把封面钉死到会话结束 —— 换节点后详情弹窗有图、列表一直空
  （弹窗路径 `probeModalGallery` 本来就是「10 分钟内跳过、更早的重探」）。改成同一个 10 分钟窗口后
  能自己恢复；失败会刷新时间戳，等价于「每 10 分钟最多重试一次」，不会每次重建卡片都重演空白。
  另需 `clearAllImgFail()` 挂在刷新按钮上：用户主动点刷新就是想重来，只清数据缓存不够。（2026-10-31）

- **`navigator.clipboard` 只在 secure context 存在**：`https` 或 `localhost` 有，用局域网 IP 走
  `http://192.168.x.x:9999` 访问时它是 **undefined**（`isSecureContext: false` 实测）。直接写
  `navigator.clipboard.writeText(x)` 会在**同步阶段**抛 TypeError，`onclick` 里又没 try/catch ——
  表现「点了完全没反应、也没复制」，连报错都看不到。统一走 `copyText()`：API 存在就优先，否则/
  被拒时回退 `textarea + execCommand("copy")`（不受 secure context 限制，实测局域网 http 下
  真实点击返回 `true`）。注意 execCommand 还要求 `document.hasFocus()`，在 CDP eval 里跑会恒
  返回 false —— 别拿它当「代码坏了」的证据，要用真实鼠标点击验（2026-10-31）。

- **限速器槽位被占会长得像「代码卡死」**：`createRateLimiter(3, 300)` 只有 3 个并发槽。打错
  endpoint 期间，在途请求会把槽位占满 → 演员 tab 一直 `Scanning sources…`、冷加载偶发卡几分钟，
  刷新一下就好。判据：网络面板里请求已发出、两个 box 都 200 → 不是逻辑 bug，是排队。排查顺序：
  请求有没有发出 → 并发数 → 再看代码。（2026-11-27）

## 测试方法

- **测 sticky 必须先把内容撑过一屏**：否则 `position: sticky` 一直是生效的，只是滚到底也碰不到
  顶（调试窗口 1080 高、`scrollHeight - clientHeight` 只有 83px）。用 `--vsize` 压到 1280×620
  这类矮视口即可复现（`scrollingElement.scrollTop=400 → bar.top=0`），或给 body 末尾塞一个高 div
  （但 filler 会造出「滚过父容器底边后 bar 跟着走」的假象）。（第二轮）
- **`.ssd-scene-card` 才是发现页场景卡**，`.ssd-card` 不存在（那是演员页 tab 的类）。搜索结果
  容器 `[data-ssd-search]`、输入框 `[data-ssd-search-input]`、搜索按钮 `.ssd-search-bar .ssd-btn-accent`。（第五轮）
- **筛「哪个 `.btn-group` 是视图切换」别用 `:scope > .btn-group`**：`sort-by-select` 自己也带
  `btn-group` 类且选态 `display:none`（rect 全 0），会先命中它，算出「偏左 392px」的假结论。
  按 `classList.contains("btn-group") && !contains("sort-by-select")` 取。（第四轮）
- **`stash_dev.py shot --js` 必须包成 `(async()=>{...})()`**，裸 `await` 直接 SyntaxError；
  `console` 子命令不支持 `--settle`，要等页面就绪用 `--seconds 9 --reload`。（第四轮）
- **`shot` 与 `eval` 都支持 `--vsize`**：`apply_vsize` 在 `open_stash_page` 之后调，走同一套 CDP
  覆盖。`shot` 早期只有 `eval` 有，移动端布局根本截不到。（第六轮，已补）
- **点完后立刻读 DOM 拿到的是中间态**：异步渲染 / 预载 / 回填都要轮询等元素出现再断言。
- **设置页弹窗的点击泄漏只有真实指针事件能复现**：合成 `el.click()` 永远「按下点 = 松手点 = 元素
  自身」，测不出拖拽松手时 `click` 落在最近公共祖先（机制与修法见主 README「插件 UI」节）。
  用 CDP 发 `pointerdown → pointermove → pointerup`，并量 `.setting-group` 高度做对照
  （收起 132 / 展开 1338）：面板内点击、拖到面板外松手、点遮罩三种操作后都必须仍是 132。
  只测面板内部会漏掉「点遮罩关窗也折叠卡片」这一路。

- **`stash_dev.py eval` 本机会整条挂住**：无输出、python 进程 CPU≈0、十几分钟不返回（`gql` /
  `status` 正常，`start_chrome.py` 单独跑也能 READY）。改用 `stash-testkit/page_eval.py`（连已开的
  9222 → 导航 → `Runtime.evaluate(awaitPromise=True)`），新起的浏览器只有 `about:blank` 时它会退回
  首个 page。（2026-11-27）
- **发现页路由是 `/plugins/stashDiscover`**：写成 `/plugins/k6cc/stashDiscover` 打开是空壳，
  `.ssd-dp-tab` 一个都没有 —— 别把「探针全返回 null」当插件坏了。
- **测「应该问源站」的功能，先让本地数据不全**：`tagRulesChanged()` 里
  `if (!_state.tagLoadSig && _state.allLoaded) return;` 会让「窗口内一屏拉全」时直接本地筛、不再
  问源站。把 Released 切 `All time`（AIKA 从 46 条变 `Page 1 · 190 found`）才会真发查询。
  另外 K4 的 `prefs.askTags` 默认关，测前要临时置 `true`。（2026-11-27）
- **本地存储配额真写不满**：填满 4 MB 后改范围仍能成功（替换同一个键时新值更小，浏览器允许），
  失败分支只能用 `Storage.prototype.setItem = () => { throw new QuotaExceededError() }` 覆盖。
  验「一次性提示」时，要先把上一条 toast 从 DOM 删掉再触发第二次，否则残留会被当成重复弹。（2026-11-27）
- **抓请求体别指望 `Page.addScriptToEvaluateOnNewDocument`**：本机实测不生效（hook 装完
  `window.__ssdReqs` 仍是 undefined）。必须在**同一个页面上下文**里先 `Runtime.evaluate` 覆盖
  `window.fetch`，再触发交互（点刷新），然后再读回；`page_eval.py` 每次调用都会重新导航，
  所以 hook、点击、读数要在同一次执行里串起来，不能分三次调用。（2026-11-29）
- **量缓存体积别拿 `length` 当字节**：中文/日文在 UTF-8 下 3 字节，`JSON.stringify(...).length`
  比实际存储字节少约 40%（同一份数据 647,125 字符 = 909,209 字节）。另外 `localStorage` 只收
  字符串，gzip 后必须 base64（字符数再涨 33%），所以「gzip 能省多少」必须分开量：Blob 落
  IndexedDB 是 `gzBytes`，落 localStorage 是 `b64(gz).length`。（2026-11-29）

- **量「浏览器有没有重新下载」不能用 `Page.reload({ignoreCache:true})`**：它会强制绕过缓存，
  于是「参数里带 `?t=Date.now()` 导致每次重下」这种真问题会完全看不出来（旧 `probe_slow_network.py`
  就踩在这上面）。正确姿势是普通 `Page.navigate` 连开两次，读 `PerformanceResourceTiming`
  的 `transferSize`：命中协商缓存是 **300**（body 为 0），整份重下是 KB 级（`discover.js` 约 201KB）。
  实例：2.10.1 之前 assets 只能回 `Last-Modified`、没有 `Cache-Control`，所以改成 `?v=<版本号>`
  后同版本才吃启发式缓存。（2026-12-12）
- **只让「插件通道」失败**：插件每次 op 都是 `POST /graphql` 且 body 含 `runPluginOperation`，
  在 `Page.addScriptToEvaluateOnNewDocument` 里包一层 `window.fetch`，命中就
  `Promise.reject(new TypeError('Failed to fetch'))`，页面自身其它 GraphQL（头像、源站查询）照走，
  这样才是「服务端只管不到插件、别的都正常」。**解读结论前先读 `window.__opFail` 计数**——
  为 0 说明补丁没挂上（软切 tab 不会重跑注入，必须真导航），别把空态当成兜底生效。
  同一招反过来用（让 `.graphql` 永不返回）可验看门狗超时文案。（2026-12-12）
- **「服务端不可达」有两条完全不同的路径**：打开页面（`readSyncScenes` / `ensureServerScenes`）和
  点刷新（`refreshDiscover`）。只补一条会出现「刷新能兜底、打开直接错误框」的不一致 ——
  这正是 2.10.1 修掉的问题，回归时两条都要单独测。（2026-12-12）
- **子路径部署（`<host>:<port>/stash/`）用反代就能本地复现**：`http://127.0.0.1:9999` 挂到
  `http://127.0.0.1:9998/stash/`，验证 GraphQL 打 `/stash/graphql`、assets 走
  `/stash/plugin/...`、卡片能出。插件侧已按 `document.baseURI` 处理，论坛那个 base url 问题不复现；
  但 Stash 核心自己注入的 `<script>/<link>` 仍是绝对路径，那部分不归插件管。（2026-12-12）

## 业务逻辑

- **低匹配折叠的兜底会反过来废掉折叠**：第一版写「primary < 3 就把 low 全并回来」，实测
  query = 一整条英文标题时只有 1 条全命中，于是 10 条全回流、折叠条消失。正确做法是**补足到
  `max(3, ceil(n*0.2))`**（从 low 里取分数最高的补，其余照旧折叠），另外先判 `anyHit`
  （全部 0 分说明词表对不上，例如中文 query 打英文标题）→ 原样返回。（第五轮）
- **窄屏多选栏是「挤爆」不是「折行」**：390 视口发现页筛选栏 329px，六个控件 316px + 视图切换
  69px（绝对定位在右侧）→ 直接压在「入库」上。≤560 的取舍：视图切换不参与多选，计数只留数字，
  整组一行居中。**别改成两行** —— 贴顶的条变高反而更像错位。（第六轮）
- **本地 Jackett 只接了 JAV 索引器**，英文长句返回 0 条，所以「低匹配折叠」的 UI 只能用假数据
  验证（把 `renderSearchResults` 导出后直接喂 `{query,count,results}`）；纯逻辑
  `rankSearchResults` 可以就地跑单测。（第五轮）
- **窄屏卡片档位必须落在「列数」上，不能靠 px 阈值 + auto-fill**：容器 312~315px 这个区间里
  小档（100）排得下 3 列、中档（155）却只剩 1 列 —— 一行一张大卡，档位落差完全不合理
  （用户安卓实测：演员弹窗中档只显示 1 个，小档 3 个正常）。≤480 改成
  `repeat(3/2/1, minmax(0,1fr))`，桌面仍走 auto-fill。（第九轮）
- **tab 分页判到底要用 `count`，不能用「本页是否回满」**：`queryScenes` 不返回 `hasMore`（只有
  TPDB 的 REST `meta` 有真值），而源会把 `per_page` 压低 —— 实测第 2 页起插件自己就把 per 降到
  20，「没回满」判据会在第 1 页直接终止。判定顺序：整页与上一页完全相同 → TPDB `hasMore=false`
  → 空页 → 已取满 `count` → 只有拿不到 count 时才退回「没回满」。`TAB_MAX_PAGES=50` 兜底
  （对齐发现页 `BOX_MAX_PAGES`），到顶置 `boxTruncated` 让 UI 提示。回归脚本
  `scripts/probe_tab_paging.js`（clamp 模式实测翻到第 6 页共 240 个；改前停在第 1 页 40 个）。
- **`fetchBoxPage` 的返回里 `hasMore` 是 `null` 而不是 `false`**：GraphQL 源没有这个字段，
  把 `null` 当 `false` 会一律判到底。只有 TPDB 的 `meta.current_page < last_page` 才给布尔值。
- **性别偏好的三条链路要分开验，判据字段各不同**：`planSceneImport` 的剪枝位数在
  `perf.skippedGender`（`perf.skipped` 不存在，写错会读成 undefined 让人以为没剪）；D16 看的是
  发往源站的 `queryScenes.input.performers.value` 里 id 的数量；D15 的豁免取决于**页面上下文**
  （`_state.performerId` 路由）而不是面板是否渲染完 —— 演员页面板还在「正在扫描源…」时豁免就已经
  生效了，别拿面板状态当判据。另外**同一场景算两次**才有意义（当前页 vs 强加 `_dp:true`），
  只算一次看不出对错。JAVStash 源几乎没有 MALE 演员，必须切到 StashDB 才测得出剪枝。
  复跑：`scripts/probe_gender_plan.js`（D15+T8）、`scripts/probe_gender_query_ids.py`（D16）。（2026-11-29）

## 探针陷阱

- **验证「重渲染」时标记必须打在 content 的**子元素**上**：`.ssd-dp-content` 元素本身
  不会被替换（`render()` 只清 `innerHTML`），把 `data-probe-mark` 加在它身上，任何情况下
  都「活着」，测出来永远是假通过（本轮差点据此宣布地址栏问题已修好）。
- **移动端地址栏收起/展开只会改视口高度**：用 `Emulation.setDeviceMetricsOverride` 只改
  height 即可复现，`resize` 事件照常触发、`innerWidth` 不变。（第九轮）
- **合成 `TouchEvent`/`Touch` 在这台 Chrome 上触发不了横滑**：`new TouchEvent("touchstart",
  {touches:[new Touch({...})]})` 派发得出去，但处理器读 `e.touches[0]` 拿不到可用触点，
  表现为「怎么滑都不翻」。改用普通 `new Event(type)` + `Object.defineProperty(e, "touches"/
  "targetTouches"/"changedTouches", {value:[…]})` 即可。
- **触点必须带 `clientX/clientY`**：处理器读的是 `clientX/clientY`，探针只给 `{x, y}` 时
  `dx` 变 `NaN`，而 `NaN` 的所有比较都是 false —— 纵向判定、阈值判定全部失守，最后一路落到
  `modalNavStep(dx > 0 ? -1 : 1)` 的「前进」分支。症状是**左滑/右滑/斜滑全都往前翻**，
  红框每次 −1，非常像全部通过。判「翻没翻」也别只看计数：要比弹窗标题 + 封面图 src 的签名。

## 弹窗翻页（第十轮）

- **序列别另存一份，从 DOM 反查**：`.ssd-scene-card` 与表格行都挂了 `__ssdItem`，打开时
  `closest(".ssd-card-grid / .ssd-scene-table / tbody")` 就能拿到「这一页的序列」。四个入口
  （演员页 / 工作室页 / 发现页 / 演员弹层）因此零改动。**演员卡要按 `it.scene` 过滤** ——
  发现页总览的网格里混着 `{__kind:"performer"}` 的条目。
- **翻页不能走 `closeModal()`**：它会 `modalBack.release()` → `history.back()`，每翻一条就
  退一条历史。要拆成 `destroyModalDom()`（只拆 DOM）+ `modalBack.rebind()` 复用垫层。
  验收口径是**翻十次 `history.length` 一个数都不变**，光看"返回键能关"是测不出来的。
- **异步回调必须用打开序号守卫，`_state.modal === item` 挡不住 A→B→A**：列表里同一条是
  同一个对象引用，切回去时旧回调又会通过。详情请求、DMM 截图探测、封面探测三处都会晚到；
  DMM 那条漏了会往新轮播里塞上一条的截图（页面不报错，只是图不对）。
- **手势要分区**：封面上的横滑归图集，起点落在 `[data-ssd-carousel-hero]` 里的 touch 不接，
  否则一次横滑同时翻图又翻场景。验证方式：封面横滑后标题不变、计数 +1。
- **到头禁用能靠 DOM 断言**：第一条 `prev.disabled === true`，连按到末尾 `next.disabled`
  翻成 true，比"看着挺顺"可靠。

## 翻条箭头 / 剧照按钮 / 未读计数（第十一轮）

- **悬浮箭头贴着封面下沿会压住「加入库」**：手机 390 视口实测重叠 13×43 CSS px，按钮
  左侧图标被盖住、点击也被拦。别按"量出封面高度就放下面"这条直觉做，`getBoundingClientRect`
  对比 `.ssd-modal-acts` 直接算重叠面积，一眼就否掉。
  → 最终做法：弹窗两侧余量 ≥ `箭头宽 + 20` 时放**弹窗外侧**（挂 overlay、`position: fixed`
  才不被 `.ssd-modal` 的 `overflow: hidden` 裁掉），否则隐藏，靠横滑与键盘。
- **角标页码只有一个地方做 +1**：`makeGalleryBadgeContent(startIdx, total)` 内部已经
  `startIdx + 1`，外部 `paintGalleryBadge` 再传 `_carouselIdx + 1` 就会印出 `2 / 1`。
  这种 off-by-one 不会报错，只会让页码看着"怪"，最好在函数签名上写清楚是 0 基。
- **剧照缓存必须按通道分层**：`{json, enum}` 各存一份。共用一个 slot 时，自动路径（只走
  r18 json）会把结果写成空，用户再点「查找剧照」拿到的就是那个空 promise，枚举永远不跑。
- **「暂无剧照」的归位定时器要带 seq 守卫**：2.5 秒后把角标换回页码，如果用户点了按钮就
  翻到下一条，旧定时器会把新场景的角标改掉 —— 又是"不报错只是数不对"那一类。
- **`readStore()` 加缓存后，只有 `readMark` 写的才算数**：直接往 `localStorage` 塞值不会
  生效（页面内已有 `_readCache`）。本插件所有写入都走 `readMark`，所以安全；改别处要同步。
- **关注页就地刷数字要能对回数据**：分组 div 挂 `data-stash-id`，靠它对 `actorsWithNew`；
  顶部的「N 位关注」用分组数（每个关注演员都会建分组，没有新作品的也建），不用重算 `fl`。
  验收口径：清空 `SSD:dp:read.v1` → 翻一条 → 顶部与对应分组同时 −1，且**分组顺序不变**。
- **列表模式下"点开一条"也算看过**：`decorateUnreadRows` 只在封面链接上绑 `readMark`，
  就地刷新要一起补，否则表格模式点开一条顶部数字不动。网格模式自 2026-12-02 起同样不重渲染，
  两条路径都靠 `paintFollowCounts()` 就地改数字（见下一节）。

## 关注页读状态与顺序快照（2026-12-02）

- **读状态变化不能整页 render**：`render()` 会重建整页卡片，主 JS 的 `_modalNav` 在开窗时
  抓的是节点引用（`collectModalNav`），重建后这些引用全变游离节点 —— 弹窗里翻页摘
  `ssd-card-new` 摘在看不见的地方，屏幕上那张红框留到下次真实重渲染才消失。症状是
  「箭头翻过去了、计数也减了，红框还在」，且**再点一张卡/切页返回就好**。
  改法是点卡只 `readMark + classList.remove + paintFollowCounts()`，全程不重建。
- **分组顺序必须用快照，不能每次渲染现算**：`groupTier()` 现算会让「刚读完的那组」立刻从
  未读档掉到已读档，正在展开看的那一组被换出视窗。现在首次排序后把 stashId 序列存进
  `_dp.followSeq`，同批数据内只按快照出组；清空点只有显式动作：`latest` 数据落地/SWR 回填、
  `switchView("follow")`、关注/取关成功、「全部已读」点击。
- **「全部已读」按钮要常驻 DOM**：以前按 `unreadTotal > 0` 决定建不建，读空后就没有节点可改，
  只能等下次渲染消失。现在按钮常驻、只切 `display`，`paintFollowCounts` 两个方向都即时。
- **造未读态要同时处理两端**：只清服务端 `meta-read.json` 不够 —— 本机镜像有值而服务端为空时
  存在「空服务端 + 本地种子」回传分支。标准顺序：`clear_read_mirror.js`（清
  `SSD:dp:read.v1`）→ `reset_read_marks.py`（备份并清服务端 marks，rev+1）→ 重载页面。
  `readMark` 只有写入口，没有 unmark API，别想着单条还原。
- **探针里点组头后必须重新查节点**：手风琴 `toggleRow` 走 `render()`，点完旧的 `.ssd-dp-fgrp`
  已经游离（`body` 查到的是旧子树，`cards` 会是 0）。所有断言都要按 `data-stash-id` 重新
  `querySelector`，或用「没有 body 才点」的 `ensureOpen()` 写法。
- **弹窗标题里的「1 / 14」是剧照序号**，不是翻页序列长度；别拿它判断 `_modalNav.list.length`，
  要看翻页能不能继续（`next.disabled` 或红框是否跟着减）。
- **显式动作（「全部已读」/开关/reread）点完必须重查节点**：这几处都走 `render()`，按钮、
  组头、设置行当场重建。拿旧引用判 `display` / `checked` 只会得到 `""` 或对不上，
  「按钮没藏起来」「开关没写」这类结论多半是探针拿了游离节点。关卡开着的「全部已读」也一样：
  列表重建但弹窗外层活着，所以「弹窗还在」不能当成「没重建」。
- **stale 分支可以不下手改文件就测**：`SSD.dpMeta.setRev("follow", rev - 1)` 让本地 rev 落后，
  再调 `followToggle` 就必然撞 stale（服务端 rev 恒 ≥ 1），弹出「另一台设备刚改过…」并回拉
  服务端版本。不用外部改 `meta-follow.json` 的 rev，也不怕和页面加载时序打架。
- **设置页的「热门与即将发布并排一行」只在一侧生效**：开启时把 `order`/`rows` 对齐成成对相邻，
  关闭时**不回滚**这两项。拿整份 prefs 做「点两次等于没点」的断言会永久误报，得把这两个键排除。

## 批量入库与库内回查（2026-12-02 实测）

- **`findScenes` 有两组过滤参数**：`filter` 是 `FindFilterType`（`per_page` / `q` / `sort`），
  业务过滤（`code` / `stash_id_endpoint` / `performer_ids`）在 `scene_filter`（`SceneFilter`）。
  把 `stash_id_endpoint` 写进 `filter` 会直接报 `Field "stash_id_endpoint" is not defined
  by type "FindFilterType"`；写进 `scene_filter` 还必须带 `modifier:EQUALS`，否则报
  `StashIDCriterionInput.modifier of required type CriterionModifier! was not provided`。
  变量声明要 `$ep:String!`（不带 `!` 会被判 `used in position expecting String!`）。
- **`sceneDestroy` 会顺手清封面 blob，偶尔失败**：报 `deleting from filesystem: deleting
  file "blobs\\…": marking …`，场景还在库里。删测试场景必须重试（实测 2 条里撞 1 次），
  最多 5 次、每次隔 1.5s。
- **入库成功要看两处证据**：汇总 toast 形如 `✓2!0✕0`（成功/跳过/失败），加上库
  `findScenes.count` 的增量。只看 toast 会把「建了但没挂元数据」放过去，回查要按
  `stash_id` 端点确认 title / 演员 / 工作室确实落在库里。
- **入库只清场景，别清演员**：同源演员按 stash_id 复用，只有缺的才新建 —— 新建的会留在
  库里（`findPerformers.count` 会涨）。删演员会误伤测试前就存在的同源记录，宁可留着。

## 首屏状态文案（2026-12-02 实测，当日已修）

- **页头文案只有一个出口 `statusText()`**：现在顺序是「手动刷新 n/N」→「首屏加载中 n/N」→
  失败/结果后缀 → 相对时间。别再在别处直接写 `refs.updated.textContent`，两个方向会互相覆盖。
- **首屏加载态与刷新态必须分开记**：`_dp.refreshing` 只属于点按钮那一轮（还带 disable 按钮、
  模块降暗的语义）；首屏/切视图用 `_dp.booting` + `bootTotal`。混用会让首屏把刷新按钮 disable
  掉，或者刷新时页头被首屏计数顶掉。
- **`fetchedAt` 不能取「任一数据集落地」**：各数据集自己的时间放 `_dp.dsAt[k]`，
  `stampFetchedAt()` 只在当前视图依赖全部成功、无在途时才并进 `_dp.fetchedAt`。
  退回去就是「刚刚更新挂着、主场景卡还在骨架」。
- **失败后缀不能只写在 doRefresh 里**：首屏 `finishBoot()`（依赖全部 settle 后）也要按
  `N/M 失败` 写 `setRefreshNote({fail})`，但只在**真的没数据**的失败上（`! _dp.d[k]`）——
  有旧数据时改为保留旧卡 + `markStale`，别用「N/M 失败」盖掉「N 天前快照 · 更新失败」的软提示。
- **删数据不等于重绘**：`doRefresh` 失败分支以前 `cacheInvalidate()` + `delete _dp.d[k]` 却不重绘，
  DOM 里 19 张卡仍全亮可点，切一下视图才突然变空（异步 reload 才暴露）。判定「刷新失败视觉」时
  必须看切视图前后是否一致、卡还能不能点开。
- **上一次请求还挂着时也要记账**：`ensureData` 遇到 `_dp.loading[k]` 不发新请求，但必须
  `bootMark(k)`（切视图时尤其明显），否则页头空白到那条请求回来。被新 seq 接管的旧请求
  返回时要 `bootDone(k)`，否则页面永远停在「加载中」。
- **冷启动慢先量请求，别先怀疑重复拉取**：冷启动 `/graphql` 正常 6 次
  （`configuration` / `stats` / `runPluginOperation` / `queryScenes`×每个 box 各一次），
  实测 20–29s 才回来的那条是走代理的 `queryScenes`，不是插件重复发。用
  `probe_cold_start_reqs.js` 量，别凭感觉加重试/降并发。
- **网络层本来就有一层自动重试，别把它说成「无自动重试」**：`callBoxGQL` 对超时/断连/回非 JSON
  各自动重来一次（等 1.5s），429 按 `Retry-After` 退避最多 2 次，单次调用总预算 45s
  （`BOX_RETRY_BUDGET`）。超时按调用方传的值：发现页普通查询 20s、整屏扫描 35s，所以
  「20s 超时 → 自动重试一次」是既有行为，不是本轮新加；只是 35s 那一档重试时预算只剩约 8.5s，
  等于只探一下。真正「不自动」的是重试用尽之后的错误态 —— 那才停下来等用户点「重试」。

## 底部留白 / 滚轮透传（第十二轮）

- **「底部空白太多」多半是空 section 的内边距**：`[data-ssd-search]` 在点「搜索资源」前
  是真空的，`.ssd-modal-section` 的 `padding: 16px 20px` 就是白送的 32px。
  `.ssd-modal-section:empty { display: none }` 一行解决（section 里是直接 append 的，
  没有空白文本节点，`:empty` 成立；点了按钮自动回到 block）。别为这个加 JS 判断。
- **`overscroll-behavior: contain` 挡不住内容短的情况**：它只对"滚动容器到边界"生效，
  内容装得下时 `.ssd-modal-body` 根本不是滚动容器，wheel 照样冒泡给文档。要 JS 兜，
  但**只在「这个方向已经滚不动」时 `preventDefault`** —— 一律拦会把长详情的滚动锁死。
- **验证滚轮拦截别看"页面有没有动"，看 `defaultPrevented`**：CDP `Runtime.evaluate` 里的
  合成 `WheelEvent` 不会产生默认滚动动作，"页面没动"是必然结果，测不出任何东西。
  正确断言：body 在顶部再往上滚 → true；中段往下滚 → false；到底再往下 → true。
- **别用 `body { overflow: hidden }` 锁背景滚动**：滚动条消失会让视口宽度变化约 15px，
  越过 `bindResize` 的 2px 阈值 → 直接 `render()` 重建列表 → 文档高度瞬间归零、滚动位置
  回到顶部。为一个看不见的背景位移换来一个看得见的跳顶，不划算。
- **`100vh` 在 Android Chrome 等于"地址栏隐藏时"的大视口**：地址栏可见时打开弹窗，弹窗
  底部伸到可见区域外面，「链接」那行和底部提示整块看不到（页面不报错、也滚不出来，因为
  被切的是弹窗自身不是内容）。用 `max-height: 100dvh`（前面留一行 `100vh` 给老浏览器
  兜底）。**桌面/仿真测不出来** —— `--vsize` 下 vh 和 dvh 恒等，只能实机验。

## 弹层滚动透传（第十三轮）

- **守卫必须在事件时才查滚动容器**：`overlay.querySelector(".ssd-modal-body, .ssd-dp-modal-body,
  .ssd-imp-body")`。闭包里抓节点的话，discover.js 的弹层整块重画后拿到的是脱离文档的旧
  body（宽高 0 → `range = 0` → 一律 `preventDefault`），长内容从此滚不动，而且不报错。
- **只加 `overscroll-behavior: contain` 不够**：内容装得下时容器根本不是滚动容器，chaining
  照常发生。实测演员弹层 `range = 0`，CSS 完全拦不住，得靠 JS 兜。验收三档：顶部再往上
  → prevented，到底再往下 → prevented，**中段 → false**（漏测这档就会把详情锁死）。
- 一套守卫覆盖 6 个弹层：场景详情、discover.js 的四个（演员详情 / 忽略详情 / 恢复全部 /
  入库字段）、stashDiscover.js 的两个入库预览（`.ssd-imp-body`）。新加弹层别忘挂。
- **点遮罩关闭不能只判 `e.target === overlay`**：`click` 的 target 是 mousedown 与 mouseup
  目标的**最近公共祖先**，从弹窗内按住拖到遮罩上松手，target 就是 overlay → 误关（论坛第 37 楼
  说的 drag/long-press 误触，实测成立）。统一用 `SSD.bindOverlayClose(overlay, close)`：
  `pointerdown` 捕获阶段记起点与坐标，click 时要求起点在遮罩、位移 < 8px、非长按（> 700ms），
  `e.detail === 0`（键盘）直接忽略。七个弹层共用一个实现，新弹层直接调用，别自己再写一遍。
- **`86vh` 同属 dvh 那一类**：`.ssd-dp-modal` / `.ssd-imp` 的 `max-height: min(86vh, N)` 在
  Android 地址栏可见时同样会露到底部外面，一并换成 `86dvh`。
- **角标和关注页是两套数据源，口径必须一致**：导航角标走主 JS 的轻量轮询（每 6h），
  它当初「故意不查本地是否已拥有」；关注页走完整管线，会剔除已拥有、未链接演员的场景。
  结果就是「角标 2、关注页全是已读」（用户 2026-11-02）。修法是轮询读发现页写的
  `SSD:dp:<host>:owned.v1` 与 `:linked.v1`（拆两条键，任一份缺失才退回旧行为），按同口径过滤。
  实测判据：同一条场景，未拥有时轮询计 1，把它的 stash_id 键塞进 ownedKeys 后计 0。
- **插件设置页注入按钮，别用 `<button>`**：`PluginApi.components` 里没有 Button
  （External Player Launcher 取的就是这个位置，拿到 undefined 后按钮静默消失），
  按钮在 `PluginApi.libraries.Bootstrap.Button`。更要紧的是 Collapsable Plugin Settings
  把插件卡片头部「最后一个 button」当成启用开关改造（压成 39px 滑块 + 换掉点击行为），
  所以注入的触发控件要用 `<a class="btn btn-secondary">` 而不是 `<button>`。
- **设置卡片头部的 `props.topLevel` 就是右侧按钮组本身**：children 依次是
  〔带 href 的论坛链接 Button〕〔启用/禁用 Button〕，不是整行（标题在兄弟节点里）。
  想排到论坛链接左边，用 `injectIntoTree(topLevel, n => n.type.displayName === "Button"
  && n.props.href, "before", el)`；别按位置盲插，也别找 `ButtonGroup`（本版没有）。
- **注入按钮的配色由 `btn-primary` / `btn-secondary` 决定，跟 `a` 还是 `button` 无关**：
  `btn-secondary` 是不跟主题的灰（`rgba(255,255,255,.08)`），要跟主题走就用 `btn-primary`
  （External Player Launcher 的「设置」就是 `Button variant="primary"`）。同一个 class 在
  `a` 上渲染结果与 `button` 完全一致，所以可以「用 `<a>` 躲 CSP + 用 `btn-primary` 拿主题色」两全。
- **图标库是拆开的**：`PluginApi.libraries` 里没有 `FontAwesome`，只有
  `ReactFontAwesome`（组件 `FontAwesomeIcon`）+ `FontAwesomeSolid` / `Regular` / `Brands`
  （图标定义，如 `faFlask`）。缺任一半就别画图标，按钮要照常可用。
- **后端出给用户看的文案，前端必须把语言带过去**：`tc()` 只在 JS 里生效，Python 拼出来的
  `detail` / `hint` / `error` 会原样显示 —— 于是英文界面里冒出「默认保存路径」。做法是在
  `runPluginOp()` 里统一塞 `args.lang = isZh() ? "zh" : "en"`（一处覆盖 search / push_download /
  test），Python 侧 `want_zh(stash)` + `_t(zh, 中文, English)`。缺省中文，兼容旧前端。
  判据：直接 `runPluginOperation(args:{mode:"test", lang:"en"})` 看返回，再拦 `window.fetch`
  确认页面真的把 `lang` 发出去了（GraphQL 后端收不到就等于没做）。


- **卡片角标的底色别跟 `--sx-acc`**：它跟主按钮是同一枚 token，而某些主题的「主色」
  本身接近白色（kb-classic 实测 `#EEF0F1`，配 `--sx-acc-tx` 深字），`color-mix` 出来
  是浅灰底 + 白字，等于看不见。要压住封面图就用写死的深色（「在库中」用 `#1d6fa5`），
  与走 `--sx-gr` 的「库内演员」绿标也更好区分。判据：读 `getComputedStyle(badge).backgroundColor`，
  不是看截图缩放后的小字。
- **「已在库」的定态不要按弹窗开一次查一次**：除热门外的数据集本身已按「未拥有」过滤，
  `item.owned` 为真只可能来自热门榜。所以详情弹窗里看到 `item.owned` 就 `markActOwned()`，
  不额外发 `findExistingSceneId`；真正点击时那一层判重继续保留（防缓存 12h 内的陈旧数据）。
- **封面补写已改成后台队列（v2.6.15 起）**：`sceneUpdate({cover_image})` 是 Stash 服务端
  同步下载外链图，TPDB CDN 连不上时要等超时（实测 5s+ 仍不返回）。以前它挂在入库的
  then 链里，表现为「点确认入库后弹窗不关、按钮不变、卡片不动」；现在 `sceneCreate` 返回
  即解锁 UI，封面进 `queueCover`（并发 1、场景间 120ms、单候选 10s 超时、超时放弃该条
  剩余候选），失败时队列排空后汇总一条 toast。所以「点完立刻关弹窗」是正常行为，
  不要据此判定封面没写；要验封面就等 2–3 秒后看 toast/`console.warn` 有没有出现。
- **`callGQL` 没有超时也没有 AbortController**（只有 box 端的 `callBoxGQL` 有）。任何
  「到点放弃」都只能在外层 `Promise.race` 实现，底层请求仍会跑完 —— 写超时逻辑时记得给
  输掉的那一边挂 `.catch`，否则失败会变成未处理拒绝。
- **列表模式的徽章要传 `opts.inlib`**：`buildSceneRow(item, opts)` 的「库内演员」判据是
  `opts.inlib && item.hasLocalPerformer`，而 `hasLocalPerformer` 只有热门数据集赋值。
  `buildSceneTable` 的调用方（`sceneGrid`）必须把 `opts` 透传下去，漏了就是「网格有绿标、
  列表一个都没有」。
- **源端点写错（`http://`、带 `www.`、只填 host）在浏览器里是「无法连接」，不是报错**：
  源站回 3xx，而 `callBoxGQL` 用 `redirect:"error"`，3xx 直接变 `TypeError: Failed to fetch`
  —— 归成 `network`。重定向响应本身不带 `Access-Control-Allow-Origin`，所以改成
  `follow` 在跨域下同样失败（四种组合都实测过）。Stash 自己的 scrape 走服务端客户端会
  跟随后跳转，于是出现「scrape 正常、只有这个插件连不上」的分裂现象（2026-11 论坛
  FansDB）。v2.6.17 起 `callBoxGQL` 在 `network` 失败时按 `boxEpRewrite()` 的等价写法
  重试（http→https、去 www、补 `/graphql`），成功后落 `localStorage["ssd.box.epAlt"]`，
  探不通记 10 分钟不再试；内网 / 单段主机名一律不改写。
  判据：`SSD.callBoxGQL("http://<源>", key, "{version{version}}")` 应返回 `auth`（或数据），
  不是 `network`。
- **别拿 uri 的 `hostname` 拼改写地址**：`http://host:8080` 的 `hostname` 不含端口，
  换 scheme 后拼出来的地址是错的。用 `u.host`，`www.` 替换也在 `host` 上做。
- **已读过期（7 天）必须挂在读路径上**：只在 `readMark` 里 prune 的话，一批过期记录
  会一直算「已读」，角标和关注页都少报，直到用户又标记一条才一次性删干净 —— 表现为
  「打开 Stash 只有 1 个未读，点开随便一条场景再关掉弹窗突然变 33」（用户 2026-11-06
  线上）。现在 `readStore()`（首次读）和 `readMark()` 都调 `pruneRead()`；轮询
  `dpPollFollowed` 自己也 parse `read.v1`，不走 readStore，所以那边要用
  `readFresh()` 按 `DP_READ_TTL_MS` 再判一次 —— 两处 TTL 必须同值。
- **计数口径改过之后要让旧缓存失效**：`unread.v1` 存了 `v`（口径版本），启动轮询发现
  `v !== DP_UNREAD_V` 就绕过 6h 节流立刻重算，否则用户升级后角标会一直顶着旧数字。
  `discover.js` 的 `emitUnread` 与 `stashDiscover.js` 的 `dpWriteUnread` 两处都要写 v。
- **关注页手风琴展开后要手动定位**：单开模式下展开 B 会折叠上面的 A，页面高度骤减而
  浏览器保持 scrollTop → B 整块跑到视口上方之外。`toggleRow()` 里 render 之后按
  `data-stash-id` 找回新节点、把 head 顶到 `--ssd-stick-top` 下面（`stickGroupTop`）。
  只在**展开**时定位，折叠时不滚。判据：给 body 加临时 `padding-bottom` 造出滚动空间，
  展开后 head 的 `getBoundingClientRect().top` 应约等于 stick-top + 8。
- **已读 TTL 必须 ≥ 回看窗口**：固定 7 天会让「窗口内、7 天前点开过」的场景重新变未读，
  角标无故上涨（用户 2026-11-06）。取「窗口 + 7 天」，窗口设为不限（0）时给 10 年
  （等于不过期，但防 marks 无限增长）。两处必须同口径：`discover.js` 的 `readTtlMs()`
  和 `stashDiscover.js` 的 `dpReadTtlMs()` —— 轮询直接 parse `read.v1`，不走页面
  `readStore()`，漏一处就是「页面已读、角标未读」。
- **导航角标不能只在事件到时更新**：启动轮询可能在导航项挂载前就写完缓存并发了
  `ssd:unread-changed`，这次事件没有监听者 → 角标一直显示挂载前读到的旧缓存。
  `DiscoverNavItem` 的 `useEffect` 里要再读一次 `dpCachedUnread()` 比对。

## 插件 UI / 布局

- **移动端标签面板底部被截，根因是 Stash 自己的底部导航条**（2026-11-29 真机反馈）：
  面板 `z-index:1000`，而移动端 `nav.navbar` 是 `fixed`、`z-index:1030`、高约 49，压在视口底部；
  `innerHeight` / `visualViewport.height` 都不扣它，所以 `place()` 按视口算出的底边正好躲在
  导航条后面 —— 表现是「清除」按钮只剩上半截、还能点。修法三件套：① 量出贴底 fixed 条高度
  （`position:fixed` 且 `rect.bottom >= innerHeight - 2`）从可用高度扣掉；② `env(safe-area-inset-bottom)`
  必须用隐藏探针量（`getComputedStyle` 拿到的是原始 token，`parseFloat` 得 NaN，之前一直按 0 算）；
  ③ 设完 `maxHeight` 后用实测 `rect` 再收一次口，估算误差统一吃掉。
- **面板限高时列表不收缩，会把底部按钮挤出去**：`.ssd-tagf-list` 是 flex 子项，默认
  `min-height:auto` 拒绝缩到内容高以下，面板一被限高它就溢出。补 `min-height:0` 才能让出空间。
  330→176px 面板高度下实测：修前「清除」被遮 29px，修后 26px 完整可见。
- **BS4 的 `.dropdown-menu` 恒按 `left:0` 展开，不会自己避让视口**：发现 tab 的排序
  下拉在窄屏（375px）实测右缘溢出 122px、320px 溢出 172px，整页被撑出横向滚动。
  打开时量一次矩形：越右界加类翻成 `right:0`；翻完仍越界（视口比菜单 `min-width:16rem`
  还窄）再 `maxWidth = vw-16` + `translateX` 兜底。判据：`scrollWidth == clientWidth`
  且菜单 `right <= vw-8`。注意别把页面自身的溢出算到菜单头上 —— 演员页原生
  `performer-head/.stash-id-pill` 在 ≤360px 本来就有 15px 溢出，用「菜单开/关各量一次」
  对比才靠谱。

## 发现页：整页重建 / 局部换模块都会把滚到底的人拽回顶部

- **根因不是「内容变短」，是清空那一刻的瞬时布局**：`c.innerHTML=""` 让文档塌到只剩页头，
  浏览器当场把 `scrollTop` 钳成 0，之后内容补回来也不会自己恢复。实测刷新时 `scrollTop`
  765→0，而 JS 一次都没写过它（给 `Element.prototype.scrollTop` 与 `window.scrollTo` 打桩，
  点击后零调用）。所以「保存 scrollY 再写回」必须做，且要在**布局恢复之后**做。
- **换模块也一样**：`refreshModules` 把模块换成重建的卡片时，新 `img` 解码前卡高偏矮，
  文档瞬时变短 → 同样被钳（实测 765→390→0，模块高度采样恢复后仍停在 0）。
  修法：`refreshModules` 进门记 `scrollTop`、出门写回，**再补一次 `requestAnimationFrame`**
  （封面解码发生在本任务之后）。
- 刷新时**不把模块换成骨架**（`ensureData(..., quiet)`）：骨架比真实卡片矮，等于自己制造
  一次变矮。骨架只留给「本来就没数据」和「重试要立刻有反馈」两种场景。
- `pollSettled` 的 60s 兜底定时器**必须**在正常落地时 `clearTimeout`：否则一分钟后回调再跑
  一遍，那次整页 `render()` 就是「模块早就加载完了，过 1 分钟页面自己跳回顶部」的真凶
  （实测滚到底后 61s，高度没变仍 2043，`scrollTop` 归零）。
- 探针写法：把 `--path /plugins/stashDiscover` 打开后先滚到底、点刷新、每 100~200ms 采样
  `scrollTop + scrollHeight`；只在变化时打点，否则上百行噪音淹没关键跳变时刻。
- **`render()` 是「先 `syncChrome()` 再 `renderContent()`」**：想给渲染出来的节点加状态类
  （刷新中的 `is-busy`）不能只写在 syncChrome 里 —— 那一刻节点还不存在。实测刷新中切回总览：
  文案「更新中 0/4」、六个模块全亮、`is-busy` 计数 0。修法是在 renderContent 之后再补一次
  状态刷新（`syncBusyMarks()`），别指望 syncChrome 兜住。

## 异步决定显隐的设置组：首次别先画再撤

- Whisparr 组的显隐取决于 `runPluginOp` 回来的 `configured`。旧写法让 `paint()` 先画标题 +
  「读取中…」，结果回来发现没配置再 `display:none` —— 未配置的人看到标题一闪而过
  （用户 2026-11-15 在 NAS 端发现；本机配了 Whisparr 所以从没暴露）。
- 修法：`_wsp.fetched === false` 且不是用户点「重试」时，整组留空 + `display:none`；
  `paint(true)` 只给重试用，才画「读取中…」。
- 实测（包装 `runPluginOp` 返回 `configured:false`、延迟 900ms）：新版 60ms 时
  `display:none`、`innerHTML` 长度 0、MutationObserver 记录 h3 插入 0 次；换回旧文件同条件
  60ms 时 `display:flex` + 「Whisparr | 推送质量档案 | 读取中…」，约 1s 后变 none。
- 代价：配置了 Whisparr 的人要等一次请求才看到这一组（Whisparr 连不上时实测 2.4s），
  是事后插入而非闪烁；同一页面会话内 `_wsp` 有缓存，第二次进设置页不再等。

## 场景缓存搬进 IndexedDB + gzip（2026-12-01 实测）

- **迁移只用布尔护栏会假 miss**：`migrateLocalCaches` 原来用 `_cacheMigrated` 置位，第二个并发读
  看到已置位就直接 `idbGet`，可这时迁移还没写完 → 读到空 → 判定冷启动 → 白拉全量（实测重载后
  卡住 >60s）。所有调用必须共用**同一个 Promise**（`_cacheMigrateP`），别用布尔。
- **`migrateLocalCaches()` 末尾漏 `return _cacheMigrateP` = 每次开页首个缓存读者必 miss**：
  首次调用返回 `undefined`，`cacheReadAny` 的 `.then` 抛 `TypeError: Cannot read properties of
  undefined (reading 'then')` → `.catch(legacy)` 回落到已清空的 localStorage → 当未命中 →
  第一个数据集白拉全量。现象很有迷惑性：只有**每次开页最先读的那个家族**中招（总览是
  `trending`，重进多一条 218KB 的 TRENDING；直接进「最新」页则是最新全量），后面的家族都正常。
  2026-12-02 回归时抓请求栈才定位到（`initiator.parent.callFrames` 能看到 `bgRefresh`），
  临时加 `console.info` 打印 catch 的 `e.stack` 是最快确认手段。
- **`idbPut` 拿 `req.result` 当成功信号会静默吞写**：db 为 null（IndexedDB 被禁用/被浏览器拒）时
  也返回 true，写入根本没落盘，且 localStorage 那边又已经被清掉 —— 页面重载就全空。
  用 `idbTx` 返回 `{value}` 包一层，判断 `!!r`。
- **`CompressionStream` 不支持就别假装压缩了**：gzip 不了就存原文并让 `gz=false`（探针里那几条
  `gz:false` 的记录就是这种，属正常，不是 bug）。别把 ArrayBuffer 塞进 localStorage（只收字符串，
  base64 还要再涨 33%）。
- **`IDB_CAP_BYTES=32MB` 是按 `bytes` 字段算的，不是按实际占用**：淘汰按 `at` 最旧清到 80%，
  清完要复核总量，否则一直贴着上限跑。
- **`cacheInvalidate` 必须等 Promise**：`refreshAll` 里不等它写完就重拉，会读到刚被清掉的旧值
  （表现为点刷新后先闪一下旧数据再变新）。验收看 IDB 里 `at` 有没有前进，不看 UI。
- 验法：`probe_cache_idb.py`（落点/gzip/冷启动耗时）、`probe_cache_idb_fallback.py`（IDB 禁用 →
  localStorage 回退 → 恢复后自动迁回）。

## 共享元数据写盘与已读提交失败（2026-12-01 实测）

- **服务端是唯一真相，别在客户端做合并兜底**：`readBootstrap` 旧写法把本地标记并进服务端、并把
  本地独有的上传 —— 服务器一次写失败（用户看到的「没存上」）后，下次进页面又被别的设备/自己的
  旧镜像悄悄补回去，等于偷偷重试了一批已经声明作废的标记。现在只做一次升级迁移（服务端 rev 0 且
  `marks` 空 + 本机有旧数据 + `SSD:dp:read.seeded.v1` 未置位），之后本地一律跟服务端走。
- **失败要「整批作废」，不是「留着下次再发」**：`_readBatch` 里的键必须同时从内存 store 和
  `SSD:dp:read.v1` 删掉（`dropReadBatch`），只保留 `_readFailed` 给「重试」按钮用。只删内存不删
  镜像、或只标记不删，都会在下次 flush 时被重放。
- **错误文案要能让人判断该干什么**：`timeout/aborted` → 「请求超时，服务器没有响应」；
  `WinError 32/33、EBUSY、busy/locked` → 「服务器上的文件被占用，写入被拒绝」；`WinError 5、
  EACCES、EPERM` → 「服务器上的文件没有写权限」。前端 `readFailReason()` 与后端
  `_oserror_reason()` 两处都要映射，否则只会弹一句 `unknown error`。
- **`do_meta_put` 里 `meta_save` 抛异常会把插件操作整个打断**：改用 try/except 包住并
  `emit_error`，让前端拿到可读文案。文件被 qBittorrent/杀软占住时真会抛（Windows）。
- **stale（rev 冲突）只重来一次**：并集合并后再失败就按失败处理，别循环 —— 两个设备同时写时会
  在这打转，实测能把页面卡在 flush 里。
- **正常保存不要加提示**：卡片红框消失就是「已读」的含义，成功再弹 toast 反而噪音（用户 2026-12-01 明确）。
- 验法：`probe_read_fail.py`（失败/不补发/重试三支一次跑完，结束自清 `meta-read.json`）。
- **演员页 nav 要轮询等**：`/performers/<id>` 会被 SPA 弹到 `/scenes`，9 秒时 `a.nav-link` 还是
  空数组，直接断言「没有发现 tab」会误判成功能坏了。等 `a.nav-link.ssd-nav-link` 出现（约 11s）再测。
- **`runPluginOperation` 读元数据走 GraphQL 会 422**：`{runPluginOperation(plugin_id:"stashDiscover",
  args:{mode:"get",name:"ignore"})}` 直接 Unprocessable Entity，探针里别这么取；本机直接读
  `E:\stashAPP\plugin-data\stashDiscover\meta-<name>.json` 的 `rev`/`data` 最省事也最真实。

## 首页查询链路：去头像 / 别名批量补图 / 批级失败（2026-12-02 实测）

**源站没有「按一批 ID 查演员」的入口**。javstash 侧只有 `findPerformer(id)`（单条）、
`queryPerformers`（34 个入参，**没有 ids**）、`searchPerformers`、`queryExistingPerformer`。
所以「一屏共演头像」只能把 N 个 `findPerformer` 写成 GraphQL **别名**塞进一条查询：
`query{ p0:findPerformer(id:"…"){id images{url}} p1:… }`。`p0…p95` 是响应键（alias），
不是演员别名；换 `a0/f0` 一样。

- **实测（浏览器页面上下文、插件同口径 3 并发 / 300ms）**：12 位逐条 3838ms（单条 p50 418ms）、
  别名一条 567ms / 1733B；96 位别名一条 8745B、请求体 7388B、1780–4661ms；96 位逐条 29.1–29.7s。
  混 1 个不存在的 UUID 只让该位为 `null`，`errors` 为空。
- **脚本 UA 直接 403**：源站前置按 UA 指纹拦，必须在调试浏览器的**页面上下文**里发（探针用 CDP
  `Runtime.evaluate`），裸 urllib / node fetch 一律 403。
- **连续约 250 条 / 75 秒后整体拒绝（Failed to fetch），约 10 分钟才恢复**。所以「逐条补图」这条路
  在真实库里直接把用户按在地上摩擦；量具跑逐条对照也要按这个上限收着（`--skip-single`）。
- **演员头像占响应体约七成**：`performer{images{url}}` 人均 10 张、最多 59 张；`images` 不接受
  `first / per_page / page / filter`，也没有单数 `image` 字段。列表查询（`queryScenes` 批量）
  只该带 `id/name/gender`，头像另用别名查询补 —— 实测 5 条 `queryScenes` 里 `image urls 0B`。
- **`BOX_TIMEOUT_HEAVY` 不能因为体积降了就调小**：慢链路的时间花在下载响应体（2.83MB → 0.80MB），
  15s 档会被掐断在下载中途。35s 保留，只保证「超时即失败、不再残次重试」（46.2s → 35.0s）。
- **同一批失败要能只补失败的那批**：整屏分几批 `queryScenes` 时，任一批失败就整批不写缓存、不渲染
  （all-or-nothing），但**已成功的批留在内存暂存**，点重试只发失败批、进度从命中数起跳。
  实测：2 批失败 → 页面只有「无法连接 / 重试」、零部分数据；点重试后**只有 1 条 `queryScenes`**。
- **多遍渲染 + 「本会话问过」标记 = 头像永远补不上**：页面一次加载会渲染好几遍（缓存先出、数据到了
  再出）。若补图用「全局 asked 集合」去重，后几遍渲染看到「问过了」直接跳过，第一遍那条请求的结果
  只打到**已经被替换掉的旧卡片**上 —— 现象是重进页面共演卡一直是字母占位图，而缓存里明明有图。
  做法：补图请求按 host 串成一条链（同一 host 不并发），每遍渲染都等这条链落地后再从 map 回填
  **自己这遍的卡片**。判据：热缓存重进后卡片 `src` 是 `https://javstash.org/images/...`，
  且 `coAvatar` 键的 `fetchedAt` 有前进就说明确实重查过（场景刷新会一起换，属预期）。
- **共演头像缓存的失效要跟场景缓存同代**：`coAvatar` 是独立键（`SSD:dp:<host>:coAvatar.vN`，
  TTL 12h = `CACHE_TTL_MS`、按源累计 cap 200 ≈ 25KB），但 `cacheWrite(newScenes)` 必须**在写之前**
  同步把它作废。放进 `.then` 会被 gzip + IndexedDB 的异步写延后，把刚补好的头像删掉（实测第一次跑
  缓存键直接为空）。
- 验法：`measure_home_timeline.py chain --phases baseline`（`p0` 只该有一条）、
  `probe_costar_avatar_batch.py`（别名 vs 逐条）、`probe_cold_start_reqs.js`（请求账）。

## 数据缓存统一进 IDB（2026-12-02 实测）

`owned.v1` / `linked.v1` / `trendingPerf.g:<性别集合>` / `coAvatar.vN` 从 localStorage 搬进
`ssdDiscoverCache` 之后，几个必须知道的前提：

- **异步化只到 `loadLinkedOwned`**：它是唯一读 owned/linked 的地方，本来就返回 Promise，所以搬家
  没改动调用方；但如果以后有人在 `filterPipeline` 里直接读这份快照，会拿不到（已不在 localStorage）。
- **`_localDirty` 仍要先判**：入库后置脏跳过 owned 读，这个顺序不能挪到 `Promise.all` 之后，
  否则「刚入库的片还挂在最新里」会回来（现在写成 `_localDirty ? Promise.resolve(null) : idbJsonGet(...)`）。
- **写盘失败不再被字符预算挡掉**：超 1.2M 字符只 `warnOnce` 一行日志，实际照样写 IDB（32MB 上限统一淘汰）。
  以前拒绝写会表现为「每次打开都重跑一遍本地全量查询」，日志里那句 `owned.v1 skipped` 不要再当正常现象。
- **旧键一读到就搬**：`idbJsonGet` 命中 IDB 就正常走；没命中才去看同名的 localStorage 键，
  读到了先 `idbJsonPut`（写成功才删旧键，IDB 被禁用时旧键留着继续用）。`init()` 里还有一遍
  `migrateSmallCaches` 扫残留（四个家族、任意 host）。
- **`cacheInvalidate(host)` 现在会连 owned/linked/trendingPerf 一起删**：这是「刷新」的语义
  （重拉库内状态），别在别处误用它——只想丢场景数据的话用 `cacheWrite` 前的那次 `coAvatarInvalidate`。
- **主 JS 两处小映射仍是 localStorage**：`ssd.box.epAlt`（端点等价写法）与 TPDB 编号映射在
  `stashDiscover.js` 里被同步读取（fetch 前改写端点、演员页也可能用到），而 `discover.js` 不保证
  在这些页面注入；异步化要把整条请求路径改成 await，收益只有几百字节，故保留。

## 探针自身的两个坑（2026-12-01 scripts 治理时踩到）

- **只 restore 服务端/内存、不 restore localStorage 镜像 → 忽略记录会回写**：2.9.3 起忽略/关注/性别/已读
  以 `plugin-data/meta-*.json` 为准，但页面仍把镜像留在 `SSD:dp:ignore.v1`、`SSD:dp:follow.v1`、
  `SSD:dp:read.v1`；探针若只 `restoreAll()` + `SSD.dpMeta.put()`，下次加载会按镜像把假记录灌回服务端
  （实测 40 条灌进去、清完又从镜像回来 10 条）。收尾要双边清：`SSD.dpMeta.put("ignore",{scenes:{},performers:{},trimmed:0})`
  **并** `localStorage.removeItem("SSD:dp:ignore.v1")`，最后核对 `meta-ignore.json` 的 `rev` 不再增长。
- **断言写死默认值 → 假红/假绿**：默认排序取用户偏好（可能是 `title` 而非 `date-desc`），默认范围可能是
  `since` 而非 `all`；缓存键版本也随 `CACHE_KEY_VER` 走（现 `popular.v7`）。探针应在进入前抓基线
  （`startSort`、`prefs.popRange`），再断言「切回后等于基线」，别直接比对常量。同理，缓存已在 IDB，
  仍读 localStorage 的探针会拿到 `{}` 并「看起来通过」——这类假通过比失败更危险。

## 页头「更新时间」的统计口径（2026-12-02）

- **页头时间只统计主数据集，次级榜单不参与**：`viewDataKeys(view)` 会把 `popular` 一起返回，
  而 `stampFetchedAt()` 原来对整批取 `Math.max` 写 `_dp.fetchedAt`；页头 `statusText()` 的唯一来源就是它。
  结果：打开「热门 › 累计热度」（缓存未命中时）整页变「刚刚更新」，回到主视图因只进不退而挂着新时间，
  重进插件又按主数据缓存重算回旧时间——同一份数据出现三种时间。修法是 `SECONDARY_DATASETS` 白名单过滤，
  新增次级数据集时必须在 `stampFetchedAt` 和 `bootPendingCount` 两处同时登记，否则一样会污染页头。
- **首屏「加载中 n/N」也要排除次级数据集**：否则进累计热度会先闪一下「加载中 0/1」再跳回时间文案，
  看起来像页头在动。加载反馈应交由内容区自己的骨架。
- **「删缓存」不等于「会重查」**：`_dp.d.popular` 留在内存里，删 IDB 键后切一次子 tab 仍直接渲染旧数据、
  0 请求。要逼真查询必须**删键 + reload 页面**；反过来，验证「命中缓存不查源站」时也别只看 IDB 有没有键，
  要在页面注入 `window.fetch` 计数（`Network.requestWillBeSent` 里按 `postData` 匹配 POPULARITY 会漏）。


## 刷新与升级（2026-12-02）

- **刷新只重取固定四族 → 次级榜单缓存清空却不动**：`refreshAll()` 按 host 清掉全部缓存（含 `popular.v7`），
  但 `doRefresh()` 的刷新键原来写死 `viewDataKeys("overview")`，不含 `popular`。停在累计热度页点刷新会出现
  「列表、时间都不变，缓存已经没了」——用户看到的就是「点了没反应」，只有切范围或重进才重拉。
  刷新键要取「四族 + 当前视图 `viewDataKeys`」去重，且必须 `force`（内存里还有旧数据）。
- **升级不需要迁移代码**：缓存键自带 `.vN`，`CACHE_KEY_VER` 一升，`sweepOrphanCaches()` 首次加载就清掉
  localStorage 的旧版本键并异步清 IDB 孤儿，全部按新版重拉。**前提是新数据的家族名必须进
  `CACHE_KEY_TAIL_RE` 白名单**，否则旧版本键既不会被读也不会被清（白占配额）。
- **用户数据必须留在白名单外**：`follow.v1` / `read.v1` / `ignore.v1` / `owned.v1` / `linked.v1` / `trendingPerf.*`
  的版本号是各自的，不能跟着缓存版本升。它们也不带 host，所以 `cacheInvalidate(host)` 的
  `SSD:dp:<host>:` 前缀删不到；服务端 `plugin-data/stashDiscover/meta-*.json` 是权威副本。
  升级验证别只看 key 列表，要比对 localStorage 镜像字节数 + meta 文件 mtime + 关注页「N 位关注 · M 部未读」。

## i18n：`tc()` 不能在模块加载期求值（2026-12-02）

- **症状**：中文界面里冒出英文词——stale 提示弹「另一台设备刚改过 **Follow**，已同步最新版本…」；
  同类写法还会让某个标题一直停在「加载那一刻」的语言。
- **根因**：`tc()` 读的是当前语言，而模块加载时语言可能还没定（默认英文）。把 `tc(中,英)`
  写进模块级常量或对象（`META_LABEL`、原来的 `DRILL.title`），等于把语言冻在加载那一刻，
  之后切换语言、重渲染都不会变。
- **改法**：模块级只存原文对（`["关注","Follow"]`、`{zh,en}`），拼文案/渲染时再 `tc`。
  `META_LABEL` 改成 `metaLabel(name)` 按需解析；`DRILL` 里那个从没被读过的 `title` 直接删掉
  （视图名本来走 `VIEWS` 的 zh/en）。
- 验法：`probe_follow_meta_stale.js`（造落后 rev，断言 toast 是「另一台设备刚改过关注…」
  且 rev 重新对齐）；另一种验法是在设置里换语言但不重载页面，看标题是否跟着变。

## i18n 之后的新坑：设置同步的三个「假改动」（2026-12-02）

- **adopt 里不能删本地镜像的键**。`sharedPrefsAdopt` 一度 `delete p.genderFilter`，结果每次进页面
  `genderBootstrap` 读到的都是 undefined → 回写默认值 → 判定「变了」→ 上传一次，rev 每次启动 +1。
  正确做法：镜像保留该键（同步读要用），只在上传的 doc 里剔掉。
- **飞行中又有新点击，成功后别把旧 doc 回写镜像**。上传用的是「发起那一刻」的本地快照；
  回写会把用户在等服务器时点的新值盖回去，随后那次重传写的是旧值。判定：`pending` 非空就不回写。
- **patch 要盖到 doc 上再传**。通知开关（`SSD:dp:notify`）这类独立 key 的调用方可能只 `patch({notify})`
  而没先写本地；只按本地快照上传会把这次改动丢掉（rev 涨了、值没变）。
- **值比较用 JSON 字符串**：数组/对象（`order`、`rows`）用 `!==` 永远为真，会每次都传。
- **同步起点别挂在发现页上**：`sync()` 原在 discover.js `init()`，`enableDiscoverPage=off` 时该文件根本不加载，
  演员页的发现 tab 只能看本机旧值。现在主 JS 在演员页 / 插件页先 `SSD.dpPrefsSync = sharedPrefsSync()`，
  discover 复用同一个 Promise；白名单外的 patch 整批滤掉后直接 return，不白送一次 rev。

---

## 忽略记录：本地 id 集 + 服务端分块（2026-12-10 实测）

- **淘汰只能在服务端做**。本地 v3 只存 id，没有 `at`，排不出谁最旧；服务端 `meta_merge`
  按 `at` 淘汰后把键放进 `droppedKeys`（`"scenes:<扁平key>"`）回传，前端照着删并累计
  `trimmed`。写「本地 trim」一定错。
- **v2 的层级是 `eps → endpoint → 类型`**，不是 `eps.scenes`。`ignParseLocal` 与
  `ignMigrate` 一度都写成 `eps.scenes`，恒为 `undefined` ⇒ 升级时整份旧名单读成空
  （实测复现：v2 三条迁移后 `count=0`，v3 是空 `eps`）。修法：`ignFlatGrouped(eps, slot, bag)`。
- **别用「待写条数」猜「这是导入」**。`ignorePersistNow` 原用 `pendingCount > 5000` 判导入并转
  `putAll`（整包 put、不带 del）。配额 1 万时「恢复全部」正好 10000 条直接掉进这条分支，
  body 变成另一类全部记录（约 2.4MB）→ 反代 413。正确做法：整表写一律 merge，按
  `IGN_BATCH_BYTES = 300000` 字节切批；`putAll` 只留给「服务器为空 → 迁移旧快照」。
- **`meta_query limit=0` 现在只读文件头**（2026-12-10 当日补做）：`meta_save` 的写入顺序固定
  `rev / updatedAt / data`，`rev` 永远是第一个键，读 96 字节就够。实测净解析成本 64.3ms → 9.8ms，
  余下全是进程固定开销。**改 `meta_save` 的字段顺序会让这条路静默退回整份解析**（不会错，只是白省）。
- **只读文件头必须连带校验文件尾是 `}`**：第一版只读头就返回 `rev`，实测「头部 `{"rev":500`
  完整、后面被截断」的半截文件返回 500 而不回退 —— 与「坏文件当空并从空重建」的保护相反，
  坏文件会被一直用下去。正常不会有半截文件（tmp+fsync+replace 原子替换），这条是给磁盘故障兜底。
- **`runPluginOperation` 的 args 是 GraphQL 对象字面量，键不能带引号**：`json.dumps(args)`
  整个对象拼进去会得到 `args:{"mode":...}` → `422 GRAPHQL_PARSE_FAILED: Expected Name, found String`。
  要手拼 `{mode:"meta_query",...,limit:0}`（键裸名、字符串值才加引号）。直连 GraphQL 调插件
  比 CDP 稳（不吃浏览器与页面态，对照项 `meta_get prefs` 的波动也从 152ms 降到 37ms）。
- **服务端不可能做缓存**：Stash 的 `exec: python` 每次 `runPluginOperation` 起一个新进程，
  进程内变量活不到下一次请求。唯一能省的是「少读字节」，不是「读过就不读」。
- **分块的收益在传输，不在算力**：真实链路 371–541ms 里，Stash `runPluginOperation` 固定开销
  占 75% 以上（同页 `meta_get prefs` 也 441ms）；96 行 29.7KB vs 整份 5.5MB 才是差别。
- **stale 响应会带整份 id 集**（1 万+1 万 ≈ 780KB）：用于 adopt 后重放本批，用户无感，
  但慢网络下这一次会明显慢。只在多设备并发写时出现。
- **管理页搜索必须放服务端**：本地只剩 id，没有 title/code/studio/演员名，本地过滤做不了。
  归一化口径 `ign_norm` = NFKC + 去分隔符（空白/中点/逗号/横线/斜杠等）+ 小写，
  `ＡＩＫＡ` 与 `aika` 命中同一批。
- **内存形态用 `{key:1}` 而非 `Set`**：`isSceneIgnored` / `Object.keys()` 等调用方零改动。
- **管理页「零请求」是旧口径**：改前它直读本地镜像快照，本地换 id 集后必然回服务端取字段，
  所以「id 集」「配额 1 万」「分块取数」三件必须同一版交付，没有可用中间态。

### 测试方法：量「开页发了哪些请求」

`Page.navigate` 之后再注入 `fetch` 包装已经晚了。可靠做法是
`Page.addScriptToEvaluateOnNewDocument({source})` 注入后再 `Page.navigate`：

- 注入脚本不要用「全局只挂一次」的门（`window.__xHooked`）：每轮都会新增一份注入，
  第一份生效后其余全被跳过，你会一直读到旧版本的记录格式。用独立标志 + 独立数组。
- `Runtime.evaluate` 返回的是 RemoteObject，取值要 `.get("value")`。
- 插件操作的识别：POST body 里含 `runPluginOperation`，解析 `variables.a` 才能拿到
  `mode / name / kind / q / limit / idsOnly / add / del`。
