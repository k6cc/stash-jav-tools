# stashDiscover — 脚本总览

> 所有脚本都在 **`scripts/`** 子目录。每个脚本验什么、会不会写数据、怎么跑 —— 挑脚本看这里，别靠文件名猜。
> 业务口径见 [SEMANTICS.md](SEMANTICS.md) / [FEATURES.md](FEATURES.md)，历史见 [HISTORY.md](HISTORY.md)。

## 通用跑法

页面内探针（`probe_*.js`）都在页面上下文执行，两种跑法：

```bash
# 推荐：page_eval.py（testkit 根）。stash_dev.py eval 在本机会整条挂住（无输出、CPU≈0）时用它
python C:/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts/start_chrome.py --port 9222
python E:/Temp/stash-jav-tools/stash-testkit/page_eval.py \
  E:/Temp/stash-jav-tools/stash-testkit/tests/stashDiscover/scripts/<脚本>.js \
  --path /plugins/stashDiscover --settle 9 --vsize 1400x900
```

```bash
# 原路：stash_dev.py eval（同机可跑时）
cd E:/stashAPP/devtools
MSYS_NO_PATHCONV=1 python stash_dev.py eval \
  "$(cat /e/Temp/stash-jav-tools/stash-testkit/tests/stashDiscover/scripts/<脚本>.js)" \
  --path /plugins/stashDiscover --settle 5 --timeout 200
```

- 结果是**一段 JSON**，探针各自带 `stage` 字段，卡在哪一步一眼看得出。
- **发现页路由是 `/plugins/stashDiscover`**；写成 `/plugins/k6cc/stashDiscover` 打开是空壳（`.ssd-dp-tab` 一个都没有）。
- **已忽略管理页必须带查询串**：`--path "/plugins/stashDiscover?view=ignored"`，否则 `probe_ignored_page.js` 找不到 `.ssd-dp-ignsearch input` 直接抛异常。
- **tab 文案是中文**（页面切中英时也变），探针里别再按 `"Latest"` 精确匹配：`probe_discover_ui.js` / `probe_cache_semantics.js` 已改成中英别名表（`总览/关注/最新/热门/发现演员/工作室`）。
- 演员页相关探针用 `--path /`（直接 `/performers/<id>` 会被 SPA 弹回首页，探针内部自己 `pushState`）。
- 移动端布局加 `--vsize 390x844`；`shot` 子命令也支持 `--vsize`。
- 断言前必须等元素出现（异步渲染/预载/回填），点击后立刻读 DOM 拿到的是中间态。
- `shot --js` 要包成 `(async()=>{...})()`；`console` 子命令不支持 `--settle`。细节见 [PITFALLS.md](PITFALLS.md)「测试方法」。

## 网络层

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_req_dist.js` | 按「查询签名」聚合一次刷新里的 fetch：次数 / 字节 / p50 耗时 / 状态码，用来抓重复请求与最贵的查询（脚本自动点一次 `.ssd-dp-refresh`，采 12s） | 否，只包 `fetch` 统计 |
| `probe_429_backoff.js` | 429 退避：两次 429 后成功（2s+4s）／`Retry-After` 超上限直接报错不重试／重试耗尽带 `retried 2x`／500 不重试／被限流的源下一次至少隔 1s／没被打过的源零排队（< 200ms） | 否，全程 mock `fetch`。用 `--path /`（任何加载了 `SSD` 的页面都行，不需要进插件页） |
| `probe_imgfail_retry.js` | 封面失败负缓存：1 分钟内失败被跳过／超过 10 分钟自动重试／超过 12h 视为未失败／`clearAllImgFail()` 清空 | 会写 `sessionStorage` 的 `SSD:imgfail.v1`，**跑完还原原值**。用 `--path /plugins/stashDiscover` |
| `probe_plugin_settings.js` | 设置项类型与脏值：`recentDays`/`jackettTimeout` 是 STRING／配置里没有旧 NUMBER 留下的 `0`；手填 `"0"` 的语义（`recentDays` 0=不限、`previewDays` 0=不限/-1=隐藏、`parseInt("0")` 不落默认） | 否，纯 GraphQL 只读 + 纯函数调用。用 `--path /` |

## 发现页

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_overview_placeholder.js` | 总览的骨架占位与模块局部刷新：各模块骨架高 vs 落地高、页头身份是否保持（= 没整页重建）、整页高度抖动。**跑两次**：第一次返回 `stage=cleaned`（清场景缓存），重跑才采得到骨架 | 清 `newScenes`/`trending`/`studios` 缓存键（下次加载重拉） |
| `probe_refresh_scroll.js` | 刷新期间滚动位置：先滚到底、点一次 `.ssd-dp-refresh`，每 200ms 采 `scrollTop/scrollHeight`，只记变化。正常只有 `pre` 一行；出现 y 变小的记录就是「被拽回顶部」（`endY` 远小于 `startY`） | 否，但会真发一次刷新请求 |
| `probe_batch_select.js` | 多选入口 / 点选 / 全选 / 批量忽略 + 撤销 / 列表模式 / 退出 | 写忽略记录，测完撤销并核对条数还原 |
| `probe_batch_import_real.js` | **批量入库真建库内场景**（唯一写 Stash 库的多选探针）：最新 tab 选 2 条不带「在库中」的片 → 入库 → 汇总 toast `✓2!0✕0` → 按 `stash_id_endpoint` 回查（title / 演员 / 工作室挂上）→ `sceneDestroy` 删回原计数 | **会真建 2 条场景并删除**；演员/工作室复用或新建、不删（新建的会留在库里） |
| `probe_search_scroll.js` | 点「搜索资源」后滚到底、渲染后抬头对齐、每条结果带索引器标签 | 否 |
| `probe_search_btns.js` | 搜索结果行内五类按钮（ghost / tonal / ok / err）+ 低匹配折叠条 | 否，灌假结果 |
| `probe_cache_tags_index.js` | `cacheWrite` → `cacheRead` 往返：下标逐位还原、老格式兼容、`totalSeen` | 重写缓存条目，结束复原 |
| `probe_cache_trim_chip.js` | **自包含**（原先分两步的 setup 脚本 2026-12-01 已并入本支）：IDB 里把 trending 裁到 10 条（`totalSeen` 保 100、刷新 `fetchedAt`）→ 先切总览再切热门逼一次取数 → 读 DOM `.ssd-dp-cachetrim` chip，同时用 `SSD.dp.getTrendingData({})` 做数据层兜底（`cacheTrim:{kept:10,seen:100}`、`items:10`）→ 点 chip（无 chip 则 `force:true` 重拉）→ 恢复 100 条、`trimmed:false`、`gz:true`。**注意**：同一会话 tab 数据常驻内存，chip 多数不出现，只能靠数据层断言；跨会话重载会被页面写回满量缓存，故不能拆成「跑两遍」 | 是，走刷新重拉；结束时缓存已复原为满量 |
| `probe_localstorage.js` | localStorage 配额上限、各键占用、版本孤儿清单 | 临时写入后删除，不动既有键 |
| `probe_cache_idb.py` | **2.9.3 起的缓存落点**：`ssdDiscoverCache` 里几条记录、`gz` 是否 true、总字节；localStorage 里应**没有** `SSD:dp:<host>:<family>.v6` 这类缓存键；强制刷新后 `fromCache=network`，重载后 `fromCache=fresh` 且 **14ms 级**出数。三行输出 = `after-force` / `cold-fresh` / `idb` | 会真拉一轮源站、覆盖该源缓存（可复用），不动偏好与库 |
| `probe_cache_idb_fallback.py` | IDB 被禁用时的回退：`indexedDB` 打成 undefined → 重载 → 强制刷新，缓存应落回 `SSD:dp:<host>:<family>.v6`；移除注入再重载，旧键进 IDB、localStorage 清空、`fromCache=fresh`（验 `migrateLocalCaches` 与 `_cacheMigrateP` 单例） | 同上一支：覆盖该源缓存 |
| `probe_popular_subtab.js` | K3 累计热度子 tab（走 `?view=trending`）：子 tab 行两个：`["近期热门","累计热度"]`／点「累计热度」条数=per_page 上限、排序锁 `hot` 且禁用、范围下拉存在且值=进入前的 `prefs.popRange`（缺省 `all`）／缓存键 `…:popular.v6` 的 tag 与数据一致（**`tag = 起始日 \|\| "all"`**；最小 release_date = cutoff）／范围改 7 重查写新 tag／切回「近期热门」排序回到**进入前抓到的 `startSort`**、范围控件消失。**断言是相对基线**：默认排序是用户偏好里的 `title` 不一定是 `date-desc`，默认范围也可能是 `since`，写死会假红 | 会写 `popular` 缓存（可复用），不写偏好，结束切回「近期热门」 |

## 演员页「发现」tab

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_tag_filter.js` | K1 标签筛选：面板列出标签与条数（≤ 总数）／点一下＝必须有（列表＝该标签条数）／再点＝排除（总数−该标签）／再点＝不限（回总数）／两标签 OR ≥ max、AND ≤ min／面板搜索框按名字过滤／「清除」回总数 | 否，只点 UI，跑完清规则 |
| `probe_range_window.js` | K2 发行时间：`SSD.range` 只在一处做日期补偿（`dayBefore = cutoff-1`）／默认窗口条数／近一周更少／不限更多／恢复默认回原值／「自某日起」日期框默认值（= 当前窗口起点，所以切过去不重查）+ 改日期后条数跟着变。条数解析已改成中英双语（`x matched / y found` 取匹配数、`x total`、`x found`、`共 x`），页面切成英文也能读。日期框 Phase 8 起是 `type=text`（自绘日历），不再有 `min/max` 属性，探针里 `since.min` 恒为空属正常。热度排序项按 `popOk` 才出现，源不报热度时 `hasPopItem=false` | 否，只点 UI，会话内状态，跑完还原 |
| `probe_tag_ask_box.js` | K4 带标签问源站：开关开 + 选一个「必须有」→ 抓到的 `queryScenes` 体里有 `tags:{value:[…],modifier:INCLUDES}`、工具栏出现「标签已交给源站筛选」；源上没这个标签给「缺少标签·已跳过」；开关关 → 0 条带 tags 的请求、chip 消失 | **会临时改 `SSD:dp:prefs.askTags`**（跑完还原），真发几次源站查询 |
| `probe_tab_paging.js` | 分页终止判据：点「下一页」时是否提前判到底 / 停不下来。跑前用 `localStorage.setItem("SSD:probe.tabMode","normal|clamp|ignore")` 选源行为，输出每页的请求数 / 卡片数 / 页脚文案；`clamp`（每页只回 20、count=5000）应继续翻页，`ignore`（同批重发、count=0）应 2 页内停住（首屏已缓存该页时会给 hint 说明没测到）。mock 场景的日期取**当天**——窗口下界已推给源端，日期落在窗口外的 mock 会被客户端裁掉，分页一条都测不到 | 否，mock box 的 `queryScenes` 响应；跑完删掉探针键 |
| `probe_tab_select.js` | tab 的多选入口 / 点选 / 全选 / 批量忽略 + 撤销 / Esc 退出（含勾选圈 24px 断言） | 写忽略记录，测完还原 |
| `probe_ignored_show.js` | 全被忽略 → 空态入口 → 8 卡 8 徽章 + chip → 恢复隐藏 | 写忽略记录，按前后差集删 |
| `probe_reignore.js` | 已忽略的场景再忽略一次：幂等 / 不抛异常 / 撤销不误删更早记录 | 写忽略记录，按差集还原 |
| `probe_ignore_sync_offpage.py` | **关掉发现页后 tab 仍然能用**：把 `enableDiscoverPage` 写成 `"false"` + `reloadPlugins` → 打开 `/performers/<id>` → 等「发现」tab 出现（页面会被 SPA 弹到 `/scenes`，**必须轮询等 `a.nav-link.ssd-nav-link`**，9 秒时 nav 还是空的）→ 断言页面里没有 `discover.js` 但仍有点击 tab 与 `SSD.dpMeta` → 点 tab 出 40 张卡 → 忽略一条 → 服务端 `meta-ignore.json` 的 `rev` 前进且 `scenes` 里有该键 → 撤销 → 配置还原 | **改插件配置 `enableDiscoverPage`（结束还原）**、写一条 `meta-ignore` 测试记录（结束撤销） |

## 性别偏好（D15 豁免 / D16 查询输入 / T8 入库剪枝）

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_gender_plan.js` | **D15 + T8 一次跑完**：从 `linked.v1` 取本地女演员 → 翻页找「同场有男有女」的场景 → 拉详情 → 对同一条算两次：当前页面上下文 vs 强加 `_dp:true`。`ok:true` = 当前页 `genderFilterOn=false/skippedGender=0` 且发现页条目 `true/>0`。**在哪跑决定验哪条**：`--path /performers/8`（Jun Odagiri，MALE，不在默认偏好）⇒ D15 豁免；`--path /plugins/stashDiscover` ⇒ T8 剪枝。自带找数据，不依赖固定场景 id | 只读：不写库、不改偏好、不写缓存；向 stashdb 发最多 14 页只读查询 |
| `probe_gender_query_ids.py` | **D16**：把数据源切到 `--host` 指定的 box（跑完自动还原 `prefs.source`）→ 同页注入 fetch hook → 清该源 `newScenes`/`linked` → 点 `.ssd-dp-refresh` → 读发往 box 的 `queryScenes.input.performers.value`。判定 = 剩下 id 数等于「本地挂该源演员数 − 性别不符数」，日志同时打本地性别分布对账（stashdb 实测 16 → 13，剪掉 3 位 MALE） | 临时改 `prefs.source`（默认还原）、清目标源缓存（页面重建）、真发一轮源站查询 |

> 三条的关系：D16 是**查询输入**剪枝，T8 是**入库计划**剪枝，D15 是**演员页整体豁免**。T8 的剪枝位数在 `perf.skippedGender`，不是 `perf.skipped`（不存在）。

## 忽略记录与已忽略管理页

> 2026-12-10 起：本地只存 id 集（`SSD:dp:ignore.v3`），管理页分块向服务端取数（`meta_query`，一块 96 行），
> 搜索也在服务端做。原来「本地存记录快照 + 本地过滤」那套探针已过期，见本节末尾。

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `bench_meta_query.py` | **量 `meta_query` 各路径的服务端耗时**（直连 GraphQL 调 `runPluginOperation`，不经浏览器）：`limit=0` / `limit=96` / `idsOnly` / 服务端搜索，每组取中位数，并用 `meta_get prefs` 作对照（它同样起一次插件进程，所以「某路径减对照」剩下的才是这条路径自己的成本）。判据：`limit=0` 应≈对照（实测 +3.6 ms，说明只读了文件头），`limit=96` / `idsOnly` 约 +66 ms（整份解析），搜索约 +102 ms。`--fill N` 造 N + N 条真实结构数据；`--restore` 还原备份 | `--fill` 会覆盖 `meta-ignore.json`（先自动备份 `.bench-bak`） |
| `probe_meta_peek_rev.py` | **`limit=0` 只读文件头的四个边角**（8 项断言）：peek 与整份 rev 一致 / 改文件 rev 后立刻跟到（证明每次都读实时文件、没有缓存）/ 缺文件回退整份给 rev 0 且响应无 `peek` 标记 / 半截文件回退并留 `.bad` 现场 | 临时改写 `meta-ignore.json`，结束自动还原 |
| `probe_ignore_sync_offpage.py` | **关掉发现页后 tab 仍然能用**：把 `enableDiscoverPage` 写成 `"false"` + `reloadPlugins` → 打开 `/performers/<id>` → 等「发现」tab 出现（页面会被 SPA 弹到 `/scenes`，**必须轮询等 `a.nav-link.ssd-nav-link`**，9 秒时 nav 还是空的）→ 断言页面里没有 `discover.js` 但仍有点击 tab 与 `SSD.dpMeta` → 点 tab 出 40 张卡 → 忽略一条 → 服务端 `meta-ignore.json` 的 `rev` 前进且 `scenes` 里有该键 → 撤销 → 配置还原 | **改插件配置 `enableDiscoverPage`（结束还原）**、写一条 `meta-ignore` 测试记录（结束撤销） |

旧口径脚本（**本地存整份记录时写的，跑出来的结论不作数**，只作追溯）：
`probe_ignored_page.js`（搜索 / 分页 / 恢复 / 淘汰提示全基于本地过滤）、`probe_ign_export.js`（基于 `ignore.v1` 快照）。


## 共享元数据（plugin-data）与已读提交

四份元数据（`follow` / `ignore` / `gender` / `read`）写在
`<Stash 配置目录>/plugin-data/stashDiscover/meta-<name>.json`，服务端是唯一真相。
读 `meta-read.json` 的 `rev` 与 `marks` 就能判断某次写入有没有真的落盘，比看 UI 可靠。

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_meta_writethrough.py` | **四份元数据的写穿一次跑完**：`SSD.dpMeta` 在不在 / `rev` 表现状；`followToggle` 开→关（成功才落本地）；单条忽略 → 导入一条 → 导出里两条都在 → `restoreAll` 清零；`readMark`+`dpReadFlush` 写进 `meta-read.json`（`rev` 前进、`marks` 里有那条）。末段把演示用过的那条已读标记从服务端删掉 | **会写 `meta-follow` / `meta-ignore` / `meta-read`**，结束自清（`TEST999` 取关、场景清零） |
| `probe_read_fail.py` | **已读失败口径三支一次跑完**：① `dpMeta.put` 打失败桩 → 标记后 flush，出**一条** toast 且带原因（`超时` / `文件被占用`）、`actionText=重试`、本地镜像与 `read.v1` 里那条已撤掉；② 恢复真 put + 派发 `pagehide` + 再 flush → 服务端 `rev` 不变、`serverHas=false`、无新 toast（**不补传**）；③ 再失败一次后调用 toast 的 `onAction` → `rev` 前进、`serverHas=true`。末段把 `meta-read.json` 清回 `{marks:{}}`、置 `SSD:dp:read.seeded.v1` | **会写 `meta-read.json` 与 `SSD:dp:read.v1`**，结束自清 |

## 关注页未读与顺序（2.9.4 后修正：点开不重建、顺序按快照）

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_follow_read_inplace.js` | **四段一趟跑完**：网格点卡 → 弹窗箭头 → 键盘 `→` → 列表模式点封面。每段都断言「卡片/行节点仍在文档里」（旧版点一张就整页 render，节点会游离）、红框 −1、组头「N 部未读」−1、顶部计数 −1、分组顺序不变。`ok` 为总判定 | 会把点开的几条标已读 |
| `probe_follow_order_freeze.js` | 顺序快照：挑一组「未读全在首屏且读完会按名称换位」的分组 → 用 `SSD.dp.readMark` 一次读空 → 强行两次重渲染，断言组序逐位不变 → 点「关注」tab，断言落到算出来的已读档位次（`expectedIndexAfterRead`）。没有合适分组时给 hint，不硬判 | 把该组未读全部标已读 |
| `probe_follow_mark_all.js` | 「全部已读」：按钮常驻 DOM（点击后 `display:none` 但节点还在）+ 点后立即重排 = 「有作品按名称」+「暂无新作品垫底」+ 顶部 0 部未读 + 组头全为已读。未读为 0 时直接给 hint 不硬判 | 清空关注页未读 |
| `probe_follow_mark_all_modal.js` | 弹窗开着时点「全部已读」：红框全清、组头不再出现「部未读」、按钮 `display:none` 但节点仍在 DOM、组序按快照不变、弹窗外层存活且照常关闭、关闭后无残留红框。**点完必须重查按钮节点**（显式动作会重建列表） | 清空关注页未读 |
| `probe_follow_mobile_swipe.js` | 移动端（`--vsize 390x844`）弹窗横滑：左滑换到下一部（标题+封面签名变化）且红框 −1、原卡节点仍在文档、弹窗不关；右滑回原片（签名一致）；纵向为主的斜滑不翻；起点在剧照轮播区不接管。触点必须带 `clientX/clientY`（见 PITFALLS） | 把点开的那条标已读 |
| `probe_follow_meta_stale.js` | 关注元数据撞 stale：把客户端 `follow` rev 调成旧值后调 `followToggle` → 弹 stale toast、rev 重新对齐、本地 store 被覆盖成服务端版本、关注状态与分组数不变、两边关注集合一致 | 只写本地副本；服务端这次写入被 rev 拒绝 |
| `clear_read_mirror.js` | 造未读态第一步：删浏览器镜像 `SSD:dp:read.v1`，返回 `marksBefore` | 只删这一个键 |
| `reset_read_marks.py` | 造未读态第二步：备份 `meta-read.json` 后把 `marks` 清成 `{}`、`rev+1`；`--dry-run` 只看现状，`--restore <备份>` 写回。备份落在同目录 `meta-read.bak-<时间>.json` | 改服务端已读标记 |

> 造未读的标准三步：`clear_read_mirror.js` → `reset_read_marks.py` → 重载关注页。
> 只清服务端会把本机镜像当种子回传，顺序反了测不出未读。

## 首屏冷启动（首次安装 / 旧版本升级后）

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `clear_plugin_cache.js` | 冷启动第一步：清 IndexedDB `ssdDiscoverCache` 全部 store + localStorage 里遗留的 `SSD:dp:*:*.v5/v6`、`binge.source.*`；不动 prefs / 关注 / 已读（**`coAvatar` 键随 `newScenes` 一起换，不用单独清**） | 只清数据缓存 |
| `measure_home_timeline.py` | 首页查询链路实测，五种模式。`cold / reload / tab / click`：注入 fetch 钩子记录每条 `/graphql` 的起止、耗时、批参数（perf / per_page / page / sort / date）、源站与响应体字节，同时每 0.5s 采页头文案与卡片数。`chain --phases baseline,hold40,net2000 --out <json>`：每个阶段清缓存后冷启动总览并打印可读报告 —— 报告按「主机名:查询名」聚合次数/最长耗时，`queryScenes` 逐条列单场景字段构成与「演员名 / 性别 / 头像地址各占多少字节」，`p0` 这类别名查询单独一行（一条请求 = 一屏共演头像）。`holdN` 扣住发往源站的 `queryScenes` N 秒，用来验「超时即失败、不再残次重试」。注意其 `CLEAR_CACHE` 版本正则要与插件 `CACHE_KEY_VER` 同步（现 `.v7`） | 只清数据缓存（cold / chain） |
| `probe_cold_start_status.js` | 冷启动时间线：每 400ms 采一次「页头状态文案 vs 6 个总览模块（okN/skel/ERR/empty）」，只记变化。用来抓「首屏十几秒页头空白」和「页头已说刚刚更新、latest 还是骨架」 | 否 |
| `probe_cold_start_reqs.js` | 冷启动请求账：40s 内 `/graphql` 与插件后端次数、按查询名聚合、首末时间。正常约 6 次 `/graphql`（configuration / stats / runPluginOperation / queryScenes×每个 box） | 否，只包 `fetch` |
| `probe_costar_avatar_batch.py` | 共同出演头像能否一条请求补齐：按 `--sizes 12,48,96` 每组量「逐条 findPerformer（并发 3、间隔 300ms）」与「一条查询 N 个别名 findPerformer」的墙钟 / 单条耗时 / 请求体与响应体字节 / 取到几位，外加「别名里混 1 个坏 ID」是否只该位为 null。请求在调试浏览器的页面上下文里发（脚本 UA 直接 403）；9222 不在线会自己起浏览器。`--skip-single` 只跑别名那侧 | 否。**逐条对照会真打 N×repeat 条请求，合计约 250 条后源站整体拒绝几分钟**，那时加 `--skip-single` |

> 标准跑法两步：`clear_plugin_cache.js`（--settle 4）→ 同一路由再跑观察脚本（`--settle 1`，
> 让脚本在首屏还没落地时就开始采样）。两次是独立浏览器会话，但 profile 里的缓存状态是连续的。

## 设置页

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_settings_switches.js` | 5 个开关逐个开→关：都能写进 `SSD:dp:prefs` / `SSD:dp:notify`、关回后语义还原、重建设置页后勾选与存储一致、390 宽无横向溢出。「并排」开关只要求 `mergeTrendPreview` 回原样（`order`/`rows` 按设计不回滚）。开关名匹配是中文文案，英文界面下只判翻转/还原 | 临时改 prefs，原地还原 |

## 弹窗与按钮

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_back_key.js` | 返回键关 7 个弹窗、pathname 不变、× 关闭不留 history 垫层 | 只读 |
| `probe_banbtn_parity.js` | 忽略按钮在「场景弹窗 / 演员弹层」两容器 idle·armed·无 token 三态逐值一致 | 只读 |
| `probe_modal_acts.js` | 场景弹窗四颗按钮分类配色、文案层与图标层分离、跨容器圆角字号 | 只读 |
| `probe_import_dialog.js` | 入库弹窗三分支 + 字段开关持久化（`import.v1`） | 只开不确认，还原 `import.v1` |
| `probe_perf_detail_cache.js` | 演员详情冷 1 请求 / 热 0 请求 / 入库预览 0 请求 | 只读 |
| `probe_calendar_menu.js` | 「自某日起」自绘日历卡（Phase 13 起整套用原生 react-datepicker 的类名）：`div.react-datepicker` 与绝对定位、卡片 212 宽、表头 56/6px 起、月份+年份居中 ±2px、read-view 字号字重、翻月按钮 32×32 贴边且本体 9×9/2.67px、星期 `Su..Sa` 与 24×24、日格 24×24、选中 `--selected` 与 `rgb(33,107,165)`、月份菜单原生类名/12 项/底色吃主题/`✓` span/不越出卡片、切月切年、Esc、按钮按下态回弹。34 条断言，`ok` 为总判定 | 只读（不点「确定」） |
| `probe_calendar_border.js` | 日历卡的主题边线（O4）：表头下边线与月/年下拉边框都是 `rgb(48,64,77)`（不再是库默认 `rgb(174,174,174)`）、表头底色仍吃主题 `rgb(57,75,89)`；同一趟重量几何防回退（卡 212×209 / 表头 56 / 日格 24 / 箭头 32 / 选中 `rgb(33,107,165)`）。结构断言用 `probe_calendar_menu.js`，这条只管配色与不回退 | 只读（只点开日历，不点「确定」） |

## 回归与故障注入（2.8.11 全量回归带出来的）

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_break_ui.js` | **断源态**（F3/F4/F5）：点刷新后页头是否 `— scenes / — performers`、状态行是否只留 `2/4 failed · HH:MM:SS`、Latest/Upcoming 是否给「取不到」说明 + Retry。**前置**：先灌 `boxes_break.gql` | 否（改配置由 gql 做，见下） |
| `probe_after_restore.js` | 断源还原后的对照采集（`163 scenes / 108 performers`、`updated just now`）。**前置**：灌 `boxes_fix.gql` | 否 |
| `probe_status_refresh.js` | 单次刷新后的状态行：不出现 `updated just now` 与失败并列（F4） | 否，真发一次刷新 |
| `probe_status_twice.js` | 连点两次刷新：第二次不误报失败（F4） | 否，真发两次刷新 |
| `probe_chips_ok.js` | 正常态页头基线（F3–F5 对照）：chips 文案/计数/`title`、各模块副标题 | 否 |
| `probe_prefs_fail.js` | 偏好写失败（O1）：注入 `QuotaExceededError` → 首次弹 `.ssd-toast.show`、清掉后第二次不再弹、`prefs` 不被污染 | 否（stub 只在本页内存生效） |
| `probe_tpdb_tab.js` | TPDB 源下 trending tab 文案 `New on site` + 悬停说明（O3），切回 `Trending` 且 title 清除 | 临时改 `prefs.source`，跑完切回 |
| `probe_modal_aria.js` | 弹窗无障碍（F2）：场景详情/演员详情/忽略记录/确认框的 `role=dialog`、`aria-modal`、关闭按钮 `aria-label`、Esc 可关 | 否 |
| `probe_discover_ui.js` | 发现页布局（C3）：主 tab 分行、工具栏几何、`docW` 是否横向溢出，配三档视口跑 | 否 |
| `probe_cache_semantics.js` | 缓存语义（C6 #22–#25）：刷新期间旧数据常驻、换范围后取数路径 | 会走刷新重拉 |
| `probe_bad_cache.py` | 坏缓存自愈（F6/F7）：把 `SSD:dp:*` 全写坏后重载，坏键被清、页面正常 | **会写 localStorage**，跑完自行恢复 |
| `probe_quota_fault.py` | 配额注入的 Python 版（与 `probe_prefs_fail.js` 同场景） | 否 |
| `probe_slow_network.py` | 慢网 3s：旧数据常驻、工具栏不消失、状态推进。**注意它 `Page.reload(ignoreCache=True)`**，会把「每次打开重下 JS」掩盖掉，量缓存要用下一条 | 否 |
| `probe_weak_net.py` | 弱网一组：`assets`（连开两次看 `sync/discover.js` 的 `transferSize` 是否 300）、`slow`（2s 延迟 / 1.6Mbps 首屏出卡时间）、`opfail`（只让 `runPluginOperation` 失败，验有镜像时先出本机镜像而不是错误框）、`offline`（置离线点刷新应拒刷 + toast）、`narrow [fail\|refresh]`（1440/520/400 三档量页头状态文案宽度、是否被 ellipsis 截、是否还和刷新按钮同一行；`fail` 先注入必失败再点刷新，`refresh` 真跑一轮看「X 前 · 无新增」组合） | 否（opfail/narrow fail 会往该 tab 注入 fetch 补丁，测完关了浏览器即可） |

**完整回归套件**（30+ 场景脚本 + 证据）不在这里：`E:\stashAPP\devtools\regress_2811\`，`run.py <场景脚本> <视口>` 跑，说明见其 `notes.md`。它绑 `stash_dev.py` 与 data/shots 产物，未搬进 `scripts/`。

断源 / 还原（两个 GraphQL 夹具就在 `scripts/`）：

```bash
cd E:/stashAPP/devtools
python stash_dev.py gql "$(cat /e/Temp/stash-jav-tools/stash-testkit/tests/stashDiscover/scripts/boxes_break.gql)"
# → probe_break_ui.js，再
python stash_dev.py gql "$(cat /e/Temp/stash-jav-tools/stash-testkit/tests/stashDiscover/scripts/boxes_fix.gql)"
# → probe_after_restore.js 对照；改完配置记得 mutation{reloadPlugins}
```

## 主题令牌（跨插件）

主题令牌回归不放 `scripts/`：走根目录 `page_theme.py` → `theme_tokens.py` → `theme_snapshot.py`。静态兜底、二次回退、`light-dark()` 与五主题基线见根 `README.md`「主题令牌（跨插件）」，插件侧坑见 `PITFALLS.md`「主题」。

## 移动端

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `probe_mobile_stick.js` | 顶栏 position/height、sticky 元素实际位置、滚动后间隙 | 只读，配 `--vsize 390x844` |

## 增量镜像（2.10：sync 落盘 / 分块 / 浏览器镜像）

改 `sync.js`、`sync_fetch` / `chunk_get` / `sync_put`、块切分、工作室 scope 后先跑这三套，**三套都 ALL PASS 才算过**。

| 脚本 | 验什么 | 会写数据吗 |
|---|---|---|
| `test_sync_chunks.py` | **离线**（合成数据，不碰源站）：`sync_put full` → ISO 周分块 + 预告单独成块 + catalog 落盘；同数据重放全 skipped；只多一条只写那一个块；`chunk_get` 无 keys 回 catalog、带 keys 回块内容；单块超 2MB → 天切 → 四桶 → 仍超记 `oversized`；数据缩回整周时分片收回并删文件；分片各按自己 `maxDate` 被 prune | 写 `plugin-data/stashDiscover/sync/test.local:9999`（专用假 host tag，不碰真实源）；`python test_sync_chunks.py [--host 127.0.0.1:9999]` |
| `test_sync_fetch.py` | 连**真源**的冒烟：TPDB 不再被标 frontend-only（py 走自家 REST）；每个框都带 `since/batches/rows`，成功的源能在 `chunk_get` 看到 catalog 且不含窗口外的块；紧接着再跑增量应为 `written` 空（内容没变就不重写）。**允许因网络失败**，但结构必须对 | 写真实源的 `sync/<host>/`；`python test_sync_fetch.py --days 7` |
| `test_sync_js.mjs` | 前端同步层（Node 里加载 `stashDiscover/sync.js`，喂已落盘的真实块）：二次 pull 不再取块、`removed` 命中删掉的块、镜像块数跟着减、`force` 全部重拉、`cap` = 配额一半（2G→1G 但不超过 512MB）、`stats` 块数与字节 | 只在 Node 内存里跑，不写浏览器；`node test_sync_js.mjs [host]` |

诊断探针（低频，别进 INVENTORY）：

| 脚本 | 验什么 |
|---|---|
| `probe_tpdb_rest.py` | TPDB REST 页量与限速：默认列各收藏站点窗口内片数 / 页数（页长 25）；`--burst 40` 连打 40 个零间隔请求，看状态码 / 延迟分布 / `Retry-After` |
| `probe_studio_scope.py` | 工作室镜像语义：读 `plugin-data/.../studios` 块与库内演员 id 做交集，证明「工作室维度」里必然含演员不在库内的条目（与演员维度镜像的区别） |
| `probe_ignore_meta.py` | `meta_merge` 能否从零创建 `meta-ignore.json`（探针键随后删掉）；排查「管理页计数 1、列表 0」即本地有记录、服务端没文件 |
| `cdp_poll_probe.js` | 页面内探针：起一轮 `pollFollowed(true)`，包 `fetch` 记下每次 `runPluginOperation` 的 `mode` 与 body 大小到 `window.__pollProbe`，用来确认轮询走的是 `chunk_get` 而不是源站 |

## 不起浏览器的独立脚本

| 脚本 | 用途 |
|---|---|
| `probe_tpdb_api.py` | TPDB REST 语义的**唯一事实来源**：批量 deepObject、uuid→整数 id、`site_operation`、分页上限。改 `tpdb*` 前先跑。**必须带位置参数** `batch\|ids\|sites\|stab\|all`（如 `python probe_tpdb_api.py all`），不带会 `argparse` 报错退出 rc=2 —— 批量跑器里容易被误判成 FAIL |
| `node_tpdb_harness.js` | 在 Node 里加载插件的 TPDB 适配层跑真实源，不起 UI 也能验；`--only` 单跑用例，`TPDB_DEBUG=1` 打请求日志 |
| `verify_add_to_library.py` | 「加入库」全链路（演员建档 → 工作室 → 标签 → sceneCreate → 封面候选链），`--source stashdb\|javstash\|theporndb`，默认 dry-run，`--apply` 写库，`--cleanup` 删场景 |
| `probe_inlib_title.js` | K7「按标题认在库中」的**纯函数**回归（不写库）：归一化／去演员名／near（整词包含或词重合 ≥60%）／含数字词守卫（Part 2 vs Part 3）／纯演员名 weak（要时长+日期都接近）／`byTitle` 的日期 14 天与时长 90s 两条门槛。读 `SSD.titleMatch`，`ok` 为总判定 |
| `probe_tag_missing_text.js` | K4「缺标签 · 已跳过」文案的语言分支（F1）的**纯函数**单测，不起浏览器：`node probe_tag_missing_text.js zh\|en` 分别输出中文/英文串，英文必须 `StashDB has no tag <名> · skipped`、中文 `StashDB 缺少标签「…」· 已跳过`，分隔符也不同（`;` vs `；`） |

## 文档提到但已不在目录

以下探针是早期一次性验证，文件已删，结论保留在对应语义节 —— 别去找它们：

`probe_ignore_scene.js`、`probe_ignore_poll_stub.js`、`probe_ignore_ui.js`（忽略三处生效点，见 [SEMANTICS.md](SEMANTICS.md)「忽略记录」）、
`probe_ignore_performer.js`（查询摘除，见 [FEATURES.md](FEATURES.md)「忽略演员三处链路」）、
`probe_cache_shape.js`（读时 shape 校验，见 [SEMANTICS.md](SEMANTICS.md)「本地存储」）、
`probe_drill_layout.js`、`probe_unread_drill.js`（钻取分页与已读，对应功能已稳定）、
`probe_cache_trim_setup.js`（2026-12-01 并入 `probe_cache_trim_chip.js`：同一页面会话里裁完立刻断言，拆两趟会被关页写回冲掉）、
`probe_cache_compress.js`（一次性体积/压缩方案测量，结论在 `changelog.md` 实测表；现在再跑只会读到遗留旧键 `binge.source.*`）、
`probe_perf_box_queries.js`（一次性 box query 体积测量，已被 `probe_perf_detail_cache.js` 的请求计数覆盖）、
`probe_sync_chunks_shape.py`（2.10 期间用来核对 `chunk_get` 返回形状假设，已被 `test_sync_chunks.py` 的断言完全覆盖，2026-12-12 删）。
