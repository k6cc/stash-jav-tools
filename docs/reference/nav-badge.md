# 导航栏数字角标（未读提醒）

> **读这文件的时机**：改 stashDiscover 的未读口径、动导航项/角标样式、或排查「角标数字不对 / 角标不显示 / 角标被主题弄没」之前。
> **仍然有效**：v2.9.10（Stash 默认主题 + Sticky 主题 + 移动端底栏）实测通过；2026-12-04 起默认主题与主题接管拆成两条垂直对齐路径。判据细节的坑在 `stash-testkit/tests/stashDiscover/PITFALLS.md`「Sticky 劫持导航项」与 `stash-testkit/README.md` 硬约束「注入到导航栏的元素」，这里只讲机制。

## 两条数据路，真值只有一条

| 路 | 什么时候跑 | 成本 | 口径 |
|---|---|---|---|
| **发现页管线**（`discover.js`） | 打开 `/plugins/stashDiscover` 或其 tab | 全量：拉关注演员的所有新场景、判本地拥有、判本地演员是否链到该源 | 真值。页面每次算完 `emitUnread()` 刷一次缓存与事件 |
| **启动轮询**（`stashDiscover.js` 的 `dpPollFollowed()`） | 打开 Stash 的**任意页面**都会调一次，内部 6h 节流 | 只按关注演员查；本地拥有/链接过滤靠页面写下的快照，快照缺失就不过滤 | 近似。宁可多报，页面打开即纠正 |

两者共用一份缓存键 `SSD:dp:unread.v1`，写者不同、读者相同。

## 注册导航项

- 常量 `NAV_ID = "stashDiscover"`。
- 首次启用时 `seedNavOnce()` 把 `NAV_ID` 写进 Stash 配置的 `interface.menuItems`（`configurePlugin` mutation，写成功后置 `forceNav`）；失败只 warn，用户可以自己去设置里勾。
- 显示判据 `navEnabled()`：读 `useConfigurationQuery().data.configuration.interface.menuItems`，命中即显示；**读不到一律当显示**，不让入口因为一次查询失败而静默消失。
- React 组件 `DiscoverNavItem()` 用 `Nav.Link` + `NavLink` 渲染，className 照原生导航项（`btn minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column …`）。图标 `faSatelliteDish`，缺图标库时用内联 SVG 路径兜底。
- 有未读时链接指向 `/plugins/stashDiscover?view=follow`（`discover.js` 每秒巡检 `location.search` 切到关注视图）。

## 未读口径

`computeUnread()`（页面侧）与 `dpPollFollowed()`（轮询侧）必须同口径，改一边必须改另一边：

1. 分母是「关注演员」（`SSD:dp:follow.v1` 的 `performers` 映射，键是 `stashId`）。
2. 计数单位是**演员 × 场景**：`actorsWithNew[]` 每组是一个关注演员带来的新场景，组内逐条过 `notifyItems(g)` 累加（`notifyItems` 只过滤预告，不按场景去重）。同一部共同出演的场景挂在两位关注演员名下，角标算两次 —— 这是当前实际行为，要改成「按场景去重」得页面与轮询两侧一起改。
3. 减掉已读：`readIs(endpoint, sceneId)`，已读记录 `SSD:dp:read.v1`。
4. **已读会过期**：TTL = 回看窗口 + 7 天（窗口不限时给 3650 天）。轮询直接 parse `read.v1`、不走页面的 `readStore()`，所以 TTL 判定要在主模块里再实现一次（`dpReadTtlMs()`），否则窗口内读过的会被永久当成已读扣减。
5. 「预告也计入提醒」（`notifyPreviewScenes`，默认关）：关掉时预告场景不计入角标；只认这一个键。
6. 轮询侧的本地拥有/链接过滤靠页面写的 `SSD:dp:<host>:owned.v1`、`linked.v1`；**任一份缺失就不过滤**（宁可多报，不能把角标压成 0）。
7. `SSD:dp:notify === "0"`（静音）时轮询直接返回 0 且不写缓存，角标隐藏。

### 🔒 源的口径（锁定，用户 2026-12-08 明确「以后绝对不碰」）

这两件事已经调好，别再「统一」、别再改匹配规则：

| 谁 | 管什么 |
|---|---|
| yml `preferredBox` | **演员页 / 工作室页的发现 tab**；另外作为**发现页首次打开**（`prefs.source` 还没值）时的默认源 |
| 发现页源下拉（`prefs.source`） | **发现页的查询源**；用户选过之后一律以它为准 |

- 发现页侧：`resolveSource()` 的顺序固定为 `prefs.source` → `yml.preferredBox` → `boxes[0]`（第一个源只兜「yml 也没填」这一种）。
- **一律按域名（endpoint）比，不看 box 名**：`prefs.source` 存的是 endpoint，全等比；`yml.preferredBox` 存的是域名片段（`javstash.org`），按 endpoint **子串**比 —— 和演员/工作室 tab 同一套。box 名只用于发现页下拉展示（`brandNameForEndpoint` 映射，没有映射就显示 box 名）。
- 轮询侧：`prefs.source` 有值就只认它，匹配不上（换实例 / 删源）→ **不发请求、不写 `poll.v1`、角标保持**；`prefs.source` 为空时才看 `preferredBox`，还没有就用 `boxes[0]`。不回退查全部 box，也不用别的源顶替。
- `prefs.source` 会走 `SHARED_PREF_KEYS` 同步到 `meta-prefs.json`（服务器为准），所以它不是「本机随手写的小状态」。
- **两个下拉（工具栏 / 设置面板）显示品牌名，写入的一定是 endpoint**；用户随便改 box 名不影响选源与查询。`prefs.source` 只有这两个写入点（外加服务器 `meta-prefs.json` 的镜像同步）。
- **不做名字迁移**：老版本工具栏曾把 box 名写进 `prefs.source`（如 `javastash`），这种值现在按「源不存在」处理 —— 轮询不发请求、不写 `poll.v1`、角标保持。代码里没有任何「按名字回填」的分支。
- **发现页自愈**：`resolveBase()` 解析出本次实际使用的源后，若 `prefs.source` 非空且与它不同（老值 / 源已被删），就把这个 endpoint 写回（`dpSetPrefs`，本地 + `meta-prefs.json`）。所以只要用户打开过一次发现页，轮询就恢复正常；后台页面不做这种替换，仍按「源不存在」跳过。

### 取数前先对一次服务器（2026-12-08）

角标是用浏览器缓存跑的，但「源」和「关注名单」都可能被另一台设备改过（A 设了源 X，B 改成 Y）。所以 `dpPollFollowed()` 过了 6h 节流、真要发请求之前，先 `sharedPrefsSync()`（`meta-prefs.json`）+ `dpMetaGet("follow")`（`meta-follow.json`）各读一次并写回本地镜像，再算角标 —— 每 6 小时最多两次小请求，不是「每次开页面都读」。读失败沿用本机缓存，不把角标算成 0。

## 缓存与节流

| 键 | 内容 |
|---|---|
| `SSD:dp:follow.v1` | 关注列表（`performers` 映射） |
| `SSD:dp:read.v1` | 已读记录（按源分组） |
| `SSD:dp:poll.v1` | `{ lastAt }`，6h 节流的时间戳 |
| `SSD:dp:unread.v1` | `{ n, at, v }`，当前未读数 + 计数口径版本 |
| `SSD:dp:prefs` | 发现页偏好（回看窗口 `recentDays` 等） |
| `SSD:dp:notify` | `"0"` = 静音 |

- `DP_POLL_MIN_MS = 6h`：跨会话只在 6h 后重算一次。
- **口径版本 `DP_UNREAD_V`**：主模块与 `discover.js` 的 `emitUnread()` 里各写一份，值必须相同。缓存里的 `v` 与当前值不一致时，启动那次轮询跳过 6h 节流立刻重算，否则角标会一直顶着旧口径的数字。

## 跨树通信

导航项和服务端数据不在同一棵 React 树里，全部靠 `window` 自定义事件：

| 事件 | 谁发 | 谁听 | 用途 |
|---|---|---|---|
| `ssd:unread-changed`（`detail` = 数字） | `dpWriteUnread()` / `emitUnread()` | 导航项、关注 tab 红点 | 更新数字 |
| `ssd:discover-disabled` | 设置关闭时 | 导航项（置 `-1` 隐藏）、路由壳 | 入口消失 |
| `ssd:locale-changed` | i18n 语言初始化 | 导航项 | 首帧可能早于语言就绪，重绘一次文案 |
| `ssd:notify-changed` | 静音开关 | 导航项 | 立刻隐藏/恢复角标 |

两个必须记住的点：

- **挂载时补读一次缓存**。启动轮询很可能在导航项挂载之前就跑完并发过事件，那次事件白丢，角标会一直顶着挂载前的旧值（用户 2026-11-06「打开 Stash 只显示一个未读」）。挂载时 `dpCachedUnread()` 对一次，不一致就 `setState`。
- **数字没变时 React 会跳过 `setState`**。语言切换/静音这种不改数字的重绘，要用一个独立的计数器做功能性自增（`lc[1](v => v + 1)`），不能指望数字变化。

## 角标的 DOM 与样式

```js
React.createElement("b", {
  className: "ssd-navdot",
  "data-n": unread > 99 ? "99+" : String(unread),
  "data-nav": navHost || undefined,
  "aria-label": String(unread),
})
```

四个细节都有原因，改之前先看 `stashDiscover.css` 里 `.ssd-nav-item .ssd-navdot` 那一段（含注释）：

1. **元素用 `<b>` 不用 `<span>`**：Sticky 的手机底栏会把 `.btn span` 整段 clip 成 1px（无障碍隐藏文字），角标会整个消失。
2. **数字放 `data-n`，由 `::after { content: attr(data-n) }` 渲染**：元素本身没有文本节点，主题算导航页名时不会把「5」混进去，也不会被「删纯数字 span」的规则命中。
3. **类名不带 `badge`**：主题常按 `[class*="badge"]` 给导航角标补 `right` 定位，`absolute` 上 `left` + `right` 同时有值会按两边撑开，15px 的数字被拉成横杠（Sticky 实测 15 → 65）。另加 `width: max-content` 作第二道保险。
4. **默认贴左上角**（`top: 2px; left: 2px`）：右上角与「发现」两字重叠约 10px，左上角是空位。

### 默认主题与主题接管的两条垂直对齐路径

默认主题没有 `data-nav`，角标保持原样式：`height: 15px` + `line-height: 15px`，行高正好填满高度，数字自然居中。**不要给默认主题加 flex 或位移**。

> 「默认分支 = `line-height: 15px`」只在**主题完全没碰这个元素**时成立。Sticky 生效期间人为摘掉 `data-nav` 实测：`display` 回到 `block`、`::after` 回 `none`、高仍是 15，但 `line-height` 还是主题的 `10.92px` —— 因为那条 `!important` 与 `data-nav` 无关，`line-height: 1` 也压不过它。换句话说这条分支防的是「结构判据漏判」，不是「主题不生效」；判断当前是哪种情况要 `display` 与 `data-nav` 一起看，别看行高。

Sticky 把导航项接走后，会用自己的 `font-size: 0.65rem !important` / `line-height: 1.2 !important` 覆盖字号和行高（实测 9.1px / 10.92px），但**不定义 15px 角标高度**。10.92px 行盒贴在 15px 顶部就会偏上，所以只在 `[data-nav]` 分支里：

- `display: flex; align-items: center; justify-content: center;` 让主题行盒在 15px 内居中。
- `::after { transform: translateY(-0.6px); }` 修字体基线造成的约 0.6px 偏低。
- `line-height: 1` 写在分支里只是默认值；Sticky 的 `!important` 仍会覆盖成 10.92px，别误以为它会生效。
- transform 只能加在 `::after` 上，不能加在角标本体，否则会覆盖主题自己的 `translate(25%, -25%)` 外定位。

> **`-0.6px` 是经验常量，不是测出来的目标值**。它成立的前提是「主题固定 `.65rem / 1.2`、角标固定 15px 高、字体同族」。主题改字号、角标改高度、换 `font-family`（不同字体的基线不同）都会让它偏。**验收不要写成「transform ≈ -0.6」** —— 那是拿实现自证实现，量到 -0.6 只说明 CSS 没被人改，不说明字居中了。正确的判据是「数字在 15px 盒内的上白/下白差值 ≤ 1px」，`-0.6` 只是当前主题下达到这个判据的手段；换主题要重新量，量不居中就调这个数，允许它不是 0.6。

### 颜色不分主题，布局必须分

两份文档并读时会显得矛盾：`theme-follow.md` 说「不写主题分支」，这里说「必须有 `[data-nav]` 分支」。准确的说法是分开两件事：

- **颜色**不许按主题名分支。同一套令牌在五套主题下都是 `var(--sb-*)`，主题是谁由采样决定，不由 `if (isSticky)` 决定。
- **布局**必须按结构分支。主题会把元素搬进自己的容器并改字号、定位、`transform`，这些不是颜色，没法用令牌吸收；判据也只能是结构（`closest('.sticky-tab')`），不能是主题名。

## 主题接管

导航项可能被主题搬走：Sticky 会把项包进 `.sticky-tab`（手机底栏）或 `.sticky-more`（平板 More 面板），并在那里自带角标定位与字号。判据用**结构**而不是计算样式：

```js
el.closest(".sticky-tab") ? "tab" : el.closest(".sticky-more") ? "more" : ""
```

结果写进 `data-nav`。CSS 里的 `[data-nav]` 分两层：

1. 先放行 `left` / `right` / `width`，把外定位交给主题（只放 `left` 不够，`width: max-content` 会把主题的 `right` 压掉）。
2. 再处理 15px 高度内的垂直对齐：`display: flex` + 居中 + `::after` 上移 `0.6px`。默认主题没有 `data-nav`，不参与这一支，继续用 `line-height: 15px` 的原始状态。

结构判据关掉主题自然会失效，不会像读计算样式那样被自身布局反推污染、锁死在让位态。

接管后的**外定位完全由主题决定**，上文的「贴左上角 2px」只在默认主题下成立。Sticky 对命中元素下的是 `position:absolute !important; top:0; right:0; margin:0 !important; transform:translate(25%, -25%)`（选择器 `> * > a ~ *` / `> * > .btn ~ *` / `.btn > span ~ *`，特异性高于插件类名，`top/right` 一定归它）。所以我们只在 `[data-nav]` 里把 `left/right/width` 交给它，不改 `top`，也不碰本体 `transform`。两种宿主（`.sticky-tab` 手机底栏、`.sticky-more` 平板 More 面板）用的是同一套选择器，**主题没为两者写区分规则**，我们也不该凭空分支。

另外基态要带 `right: auto`：主题给 `right: 0` 时，若基态留着别的 `right` 值，`left` + `right` 会按两边撑开 15px 圆；`auto` 让主题的值独立生效。这条容易漏，因为默认主题下看不出来。


重新判定的时机：`MutationObserver(nav.top-nav, childList/subtree/attributes[class])` + `resize` + 挂载 800ms 后补一次（主题常在首帧之后才重排导航）。

## 和 SceneBackfill 角标的边界

导航上可能同时出现 Discover 的 `.ssd-navdot` 和 SceneBackfill 的 `.sb-nav-n`。两者 DOM/`data-nav` 判据同源，但 CSS 各一份：

- 本文的默认主题/Sticky 分支只针对 `.ssd-navdot`。
- `.sb-nav-n` 在 `SceneBackfill/scenebackfill.css`，**2026-12-04 已与上述实现对齐**：`[data-nav]` 先放行 `left/right/width`，再 `display:flex` + 居中 + `::after translateY(-.6px)`；基态同样带 `right: auto`（Sticky 会给元素补 `right: 0`，`left` + `right` 同时有值会把 15px 的圆撑成横杠）；默认主题仍是 `line-height: 15px`。验证数据：默认主题 `display:block` / 行高 15px / `::after` 无 transform / 15×15 / `top:2px left:2px`；Sticky 下 `display:flex` / 行高 10.92px / transform `-0.6px` / 18.5×15；拿掉 `data-nav` 立即回到默认分支。它的四档底色取 `--sb-gr/cy/bl/ye` + 同名 `-on`，投影按 `0 0 5px rgba(0,0,0,calc(.5 * var(--sb-k)))`，全部挂在 `:root`。
- 不要用一个选择器同时命中两者，否则会误改另一个插件，或让默认主题也被卷进 Sticky 分支。

**同主题、同视口（Sticky / 1801×1007）逐属性对比**：两个角标的 `position / top(0) / right(0) / width·min-width / height(15) / padding(0 4px) / radius(999px) / font-size(9.1) / weight(700) / line-height(10.92) / text-align / display(flex) / align-items / justify-content / z-index(1 —— 主题同属性特异性更高，压过我们写的 2) / margin(0) / pointer-events / box-shadow(`rgba(0,0,0,.5) 0 0 5px`) / `::after` 的 content 与 `translateY(-.6px)` 全部一致**。只剩两处不同，且都不是规则差异：

- 本体 `transform` 的 X 分量随**自身宽度**走（`translateX = 宽 × 25%`）：一位数 15 → `3.75`，两位 18.47 → `4.617`；把 SB 的 `data-n` 临时改成两位后宽 `18.47`，与 Discover 的 `18.5` 只差 0.03px（`tabular-nums` 的取整）。
- SB 多 `font-variant-numeric: tabular-nums`。


## 和主题令牌的关系

导航栏在页面容器之外，页面/a 子树里定义的 CSS 变量在那里取不到 —— 所以令牌必须挂在 `:root`（见 `theme-follow.md`）。角标底色用 `--sx-re`（主题红）+ 白字，投影 alpha 用 `--sx-k`；SceneBackfill 对应 `--sb-k`。如果哪天想让它更贴原生，注意 Stash 原生导航本身没有角标，没有可抄的对象。

## 怎么验证

1. 读缓存与 DOM，比三个数必须一致：`localStorage['SSD:dp:unread.v1'].n`、`.ssd-navdot` 的 `data-n`、`aria-label`（>99 时前两者是 `99+`、后者是完整数字）。
2. 量颜色：`.ssd-navdot` 的 `background-color` 必须等于 `--sx-re`。
3. 判主题接管：`.ssd-nav-item` 的 `closest('.sticky-tab')` 结果要和 `data-nav` 属性一致；切到窄屏（或手机底栏主题）后 `data-nav` 要出现。
4. 看垂直分支：默认主题 `.ssd-navdot` 应为 `display:block`、`line-height:15px`、`::after` 无 transform；Sticky 下 `[data-nav]` 应为 `display:flex`、主题行高 10.92px（注意这一项在 Sticky 下摘掉 `data-nav` 也还是 10.92，所以判据看 `display` + `data-nav`，不要只看行高）。**判据是数字在 15px 盒内目视居中（上/下留白差 ≤ 1px），不要拿 `transform ≈ -0.6` 当验收标准**（见上文 `-0.6px` 的说明）。
5. 数字同步：在发现页里点掉一条未读，`.ssd-navdot` 应立即 -1（`ssd:unread-changed` → 导航项重绘），不需要刷新。
6. **切主题要留基线**：`python stash-testkit/theme_snapshot.py --plugin <插件> --out snap-<主题>.json`，换一套主题再跑 `--baseline`。两条分支（默认 / 主题接管）各存一份，否则「换主题后角标歪了」没法复现，只能靠记忆。
