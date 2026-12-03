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

Sticky 把导航项接走后，会用自己的 `font-size: 0.65rem !important` / `line-height: 1.2 !important` 覆盖字号和行高（实测 9.1px / 10.92px），但**不定义 15px 角标高度**。10.92px 行盒贴在 15px 顶部就会偏上，所以只在 `[data-nav]` 分支里：

- `display: flex; align-items: center; justify-content: center;` 让主题行盒在 15px 内居中。
- `::after { transform: translateY(-0.6px); }` 修字体基线造成的约 0.6px 偏低。
- `line-height: 1` 写在分支里只是默认值；Sticky 的 `!important` 仍会覆盖成 10.92px，别误以为它会生效。
- transform 只能加在 `::after` 上，不能加在角标本体，否则会覆盖主题自己的 `translate(25%, -25%)` 外定位。

## 主题接管

导航项可能被主题搬走：Sticky 会把项包进 `.sticky-tab`（手机底栏）或 `.sticky-more`（平板 More 面板），并在那里自带角标定位与字号。判据用**结构**而不是计算样式：

```js
el.closest(".sticky-tab") ? "tab" : el.closest(".sticky-more") ? "more" : ""
```

结果写进 `data-nav`。CSS 里的 `[data-nav]` 分两层：

1. 先放行 `left` / `right` / `width`，把外定位交给主题（只放 `left` 不够，`width: max-content` 会把主题的 `right` 压掉）。
2. 再处理 15px 高度内的垂直对齐：`display: flex` + 居中 + `::after` 上移 `0.6px`。默认主题没有 `data-nav`，不参与这一支，继续用 `line-height: 15px` 的原始状态。

结构判据关掉主题自然会失效，不会像读计算样式那样被自身布局反推污染、锁死在让位态。

重新判定的时机：`MutationObserver(nav.top-nav, childList/subtree/attributes[class])` + `resize` + 挂载 800ms 后补一次（主题常在首帧之后才重排导航）。

## 和 SceneBackfill 角标的边界

导航上可能同时出现 Discover 的 `.ssd-navdot` 和 SceneBackfill 的 `.sb-nav-n`。两者 DOM/`data-nav` 判据同源，但 CSS 各一份：

- 本文的默认主题/Sticky 分支只针对 `.ssd-navdot`。
- `.sb-nav-n` 在 `SceneBackfill/scenebackfill.css`，目前没有同步这次 flex + `-0.6px` 分支。
- 不要用一个选择器同时命中两者，否则会误改另一个插件，或让默认主题也被卷进 Sticky 分支。

## 和主题令牌的关系

导航栏在页面容器之外，页面/a 子树里定义的 CSS 变量在那里取不到 —— 所以令牌必须挂在 `:root`（见 `theme-follow.md`）。角标底色用 `--sx-re`（主题红）+ 白字，投影 alpha 用 `--sx-k`。如果哪天想让它更贴原生，注意 Stash 原生导航本身没有角标，没有可抄的对象。

## 怎么验证

1. 读缓存与 DOM，比三个数必须一致：`localStorage['SSD:dp:unread.v1'].n`、`.ssd-navdot` 的 `data-n`、`aria-label`（>99 时前两者是 `99+`、后者是完整数字）。
2. 量颜色：`.ssd-navdot` 的 `background-color` 必须等于 `--sx-re`。
3. 判主题接管：`.ssd-nav-item` 的 `closest('.sticky-tab')` 结果要和 `data-nav` 属性一致；切到窄屏（或手机底栏主题）后 `data-nav` 要出现。
4. 看垂直分支：默认主题 `.ssd-navdot` 应为 `display:block`、`line-height:15px`、`::after` 无 transform；Sticky 下 `[data-nav]` 应为 `display:flex`、主题行高 10.92px、`::after` transform 约 `-0.6px`。
5. 数字同步：在发现页里点掉一条未读，`.ssd-navdot` 应立即 -1（`ssd:unread-changed` → 导航项重绘），不需要刷新。
