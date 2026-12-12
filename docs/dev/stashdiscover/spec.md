# stashDiscover 发现页 / 发现 tab · 口径与实测总表

> **是什么**：把原本散在 20 多份 `*-2026-12-*.md` 里的设计口径、常量和实测数据合并成一份，作为唯一备查入口。
> **什么时候看**：改发现页 / 发现 tab 的取数、超时、分页、错误态、排序、缓存、源匹配之前。
> **现在还有效吗**：有效，基线 **v2.9.36**（2026-12-11 发布）。文内每条都标了证据来源；与旧文档冲突时以本文为准，裁决表见 §14。
> **不写什么**：机制细节与历史坑留在 `stash-testkit/tests/stashDiscover/{SEMANTICS,FEATURES,PITFALLS,NOTES,HISTORY}.md`，本文只放"口径 + 数字"。`docs/dev/` 已被 `.gitignore` 忽略，不入库。

---

## 1. 文件与职责边界

| 文件 | 职责 |
|---|---|
| `stashDiscover/stashDiscover.js` | 主 JS：插件入口、路由、演员页/工作室页 tab、`SSD` 命名空间（`callBoxGQL` / `callBoxSceneList` / TPDB REST / 限流器 / meta 读写 / 导航角标轮询） |
| `stashDiscover/discover.js` | 发现页整页：数据编排、缓存、页头、四个主视图 + 钻取、设置面板、共享 prefs |
| `stashDiscover/stashDiscover.css` | 全部样式（含 tab 与发现页） |
| `stashDiscover/stashDiscover.py` | 后端：`meta_get/meta_put/meta_patch/meta_reset`、搜索、推送、Whisparr、test |
| `stashDiscover/stashDiscover.yml` | 插件配置，字段**全 STRING** |

- **无打包步骤**：`discover.js` 由后端直接注入，改完即生效；`node --check` 是唯一语法闸。
- 部署：`python stash-testkit\deploy_plugin.py <插件目录> --in-place`，输出 `[ok] stashDiscover vX.Y.Z 已生效` 才算成功。
- 两个文件均为 **CRLF**；用脚本打补丁要先 `\r\n → \n`，写回时恢复 `\r\n`。

---

## 2. 视图与数据集模型

| 概念 | 值 |
|---|---|
| 主视图（`_dp.view`） | `overview` / `follow` / `latest` / `trending`（热门 + 累计热度共用） |
| 数据集键 | `latest` / `trending` / `trendingPerf` / `studios` / `popular` 等，独立成功/失败 |
| 页头 `N/M` | 当前视图依赖的数据集计数，如 `加载中 3/4`、`4/4 failed` |
| 缓存 | 新鲜 12h（`CACHE_TTL_MS`），可用旧值上限 7d（`CACHE_STALE_MAX_MS`）；热门榜另有 6h（`TRENDING_PERF_CACHE_TTL_MS`） |
| 缓存位置 | IndexedDB `ssdDiscoverCache`（gzip，上限 32MB）+ localStorage 兜底（8M / 3.2M 字符双预算） |
| 缓存版本 | `CACHE_KEY_VER` 与 `CACHE_FMT` **两个版本号，不可合并** |
| 数据集返回契约 | 每个数据集必须返回 `fetchedAt`：`ensureData` 用它盖章 `_dp.dsAt[k]`，刷新收尾按 `dsAt >= lastRefreshAt` 判「这一集落地没有」。`trendingPerf` 曾漏这个字段 → 每轮刷新都误报「刷新失败」并降暗「发现演员」（2026-12-10 修） |
| 缓存条数上限 | `CACHE_SCENES_CAP = 8000`，超限按比例裁剪，只碰 cache 家族 |
| 队列优先级 | `viewDataKeys("overview") = ["trendingPerf","trending","studios","latest"]`；重试 `prio=true` 插队（既有设计，保留） |

---

## 3. 超时分档（**发现页与 tab 是两套，不许互推**）

### 3.1 发现页（`discover.js`）——只有两档

| 常量 | 值 | 用在哪 |
|---|---|---|
| `BOX_TIMEOUT` | **20000** | `TRENDING`（per_page 100）等常规查询 |
| `BOX_TIMEOUT_HEAVY` | **35000** | `studios`（DATE, per_page 500）、演员批（DATE, per_page 500） |
| `META_SHORT_TIMEOUT` | 15000 | **写 `plugin-data` meta**，不是源站查询 |

运行期实证（包装 `SSD.callBoxSceneList` 抓参，2026-12-10）：发现页只发三类请求，timeout 分别 `20000` / `35000` / `35000`，**没有任何调用方省略 timeout 去吃默认值**。

> ⚠️ 流传的「发现页快路径 15s / 普通 20s / 重任务 35s」**不成立**：15s 是主 JS 的兜底默认 `BOX_TIMEOUT_MS = 15000`，发现页从未用到它。真实分档是 **20 / 35** 两档。

### 3.2 发现 tab / 工作室 tab（`stashDiscover.js`）

| 常量 | 值 | 语义 |
|---|---|---|
| `BOX_PAGE_TIMEOUT_MS` | **15000** | 单页（`fetchBoxPage → callBoxSceneList(..., 15000)`），2026-12-09 由 20s 收紧 |
| `SCAN_BUDGET_MS` | **45000** | 单次扫描总预算，到点写「本次扫描已到 45 秒上限」，由 55s 收紧 |
| `TAB_MAX_PAGES` | 50 | tab 单源翻页上限（按 1000/页，实际十几页就翻完） |
| `BOX_TIMEOUT_MS` | 15000 | 主 JS 默认兜底值（调用方未传时） |

因此单演员实测 1–2 秒/页，冷启动最坏约 3 秒，15s 单页有 5 倍以上余量；45s 总预算对「180 天窗口 + 单演员/工作室」绰绰有余（见 §12.1）。

### 3.3 重试预算

| 常量 | 值 | 语义 |
|---|---|---|
| `BOX_RETRY_BUDGET` | 45000 | 单次调用总预算（含等待与每次尝试） |
| `BOX_SOFT_RETRY_MS` | 1500 | 通用源网络类软重试等待，**只允许 1 次** |
| `BOX_MIN_RETRY_ATTEMPT_MS` | 5000 | 带 `softWait` 的调用方改按「等完还剩 ≥5s 就值得试」判定（否则 10s + 35s 必超预算，重试永远不触发） |
| `TPDB_NET_RETRY_MS` | **10000** | TPDB 专用退避（实测断连约 9.7s 恢复），且这段等待**从 10s 翻页预算里剔除** |

35s 档「失败后再试一次」实际是残次尝试（35 + 1.5 + 35 > 45），用户口径是**直接判失败、不加提示文案**；`BOX_MIN_RETRY_ATTEMPT_MS` 只服务 TPDB 那条带 10s 退避的路径。

---

## 4. 取值规模与分页

**先分清三个数（混起来必得出错结论，2026-12-11 踩过）**

| 常量 | 含义 | 现值 | 位置 |
|---|---|---|---|
| `PERFORMER_BATCH` | 一次查询塞多少个**演员 uuid** | **200**（TPDB 400） | `discover.js:45` |
| `BOX_PAGE_SIZE` / `STUDIO_PAGE_SIZE` | 一次响应回多少**场景** | **500 / 500** | `discover.js:47`、`56` |
| `BOX_MAX_PAGES` / `TAB_MAX_PAGES` | 翻页硬上限（只兜死循环） | **20** / 50 | `discover.js:48`、`stashDiscover.js` |

- 🚫「1000 条每批」是错误说法：**批 = 演员数，页 = 场景数**，两条轴不能互换。
- 2026-12-11 起的口径是 **200 演员/批 × 500 条/页 × 20 页**（决策与依据见 `decision-2026-12-11-pagination-and-poll.md`）。

| 源 / 管线 | 演员批量 | 每页 | 页数上限 | 单批预算 | 备注 |
|---|---|---|---|---|---|
| GQL 演员批（StashDB / JavStash） | **200 演员/批**，3 并发（批数 > 20 降到 2） | **500** | **20** | 45s 单次调用 | 4000 演员 = 20 批；855 位 ≈ 5 批 |
| GQL 工作室管线 | **200 个工作室/批**（`studios INCLUDES` 分批 + 3 宽并发） | **500** | **20** | 同上 | `count` 是工作室**之和**，分批后按各批合并、按场景 id 去重 |
| GQL 发现 tab（单演员/单工作室） | 单个 id | 100（`boxPageSize`，上限 100） | **50**（`TAB_MAX_PAGES`） | 45s 扫描闸 | 走 TPDB 时被夹到 25/页 |
| TPDB 演员批 | **400/批**（`TPDB_PERF_BATCH`），遇 431 折半：400→200→100→50→25，深度 5 | 学到值，夹 **25**（`TPDB_PER_PAGE_DEFAULT`） | **6 页**（`TPDB_MAX_PAGES_BATCH`） | **10s**（`TPDB_BATCH_BUDGET_MS`，等待剔除） | 单源限速 900ms/条（`TPDB_GATE_DELAY`），页内 URL 顺序发 |

- TPDB `/scenes`、`/movies` 的 `per_page` **上限 25**：26/50/100 一律 HTTP 422（其它端点 100 正常）→ 自学习 per_page 机制。
- GQL 源不封顶 `per_page`（stashdb 认 1000、javstash 90 天一页回满 1000）；我们主动取 500，因为单响应 ≈ 条数 × 2.3–3.1 KB，500 条 ≈ 1.1–1.55 MB 是慢网/反代的安全区间。
- 422 不是账号问题：同一个 key 用 25 就正常，这是源站硬顶。
- 单页失败重试一次，仍失败则**整批判 null**（all-or-nothing），但成功批落 `_batchStore`（见 §5.3）。
- 200 但 0 条要重试一次（避免源站瞬时空页）。
- 截断条数按**学到的 per_page** 折算，不用固定的 100。

**为什么演员批是 200 而不是 1000**

实测 1000 个 uuid 的 `INCLUDES` 查询能过（仅取 count 2.2s，count=3408），但：① 单页会到 3 MB 级（986 条带全字段 = **3.06 MB**）；② 失败粒度变粗（all-or-nothing per batch，翻 10 倍）；③ 3 并发已打满，单个大批没有并行度。
100 → 200 则是「请求数对折、单请求不变贵」：id 列表长度近固定成本（100 个 uuid 1.38s / 800 个 1.63s），线上库 200 位真实演员十次请求全部 HTTP 200、单页 1.0–3.8s（§12.8）。

### 4.0 页数上限与依据

| 路径 | 上限 | 依据 |
|---|---|---|
| 发现页 演员批 | `BOX_MAX_PAGES = 20` | 20 × 500 = 1 万条/批，是实测最坏值（100 位高活演员 / 90 天 974 条 ≈ 2 页）的 10 倍 |
| 发现页 工作室 | 同上 | 每批 ≥ 200 个工作室时 1 万条上限；实际最高命中 3685（30 个工作室 / 365 天），分批后单批更小 |
| 发现 tab（单演员/单工作室） | `TAB_MAX_PAGES = 50` | tab 走 TPDB 时 25/页，50 页 = 1250 条，最忙工作室一年 624 条 |
| TPDB 批量取数 | `TPDB_MAX_PAGES_BATCH = 6` | 6 × 25 = 150 条/批，另有 10s 批次预算 |

### 4.0.1 工作室管线为什么分批（200/批 × 500/页）

- 这条查询的 `count` 是**全部收藏工作室之和**。按「单个工作室最多 624 条/年」估余量会算错。
- 实测合并计数：10 个工作室 90 天 308 / 365 天 1276；20 个 90 天 698 / **365 天 2783**；30 个 90 天 922 / **365 天 3685**。
- `studios INCLUDES` 是**过滤条件**，每一页请求都会重发整份列表（800 个 = 33.7 KB/页）；按 200 一批后每页 8.6 KB，且各批并行、单批可独立失败重跑。
- 单响应体积按 2.3–3.1 KB/条约 1.1–1.55 MB（500 条/页），离 `BOX_TIMEOUT_HEAVY = 35s` 仍有 4 倍以上余量。

### 4.1 页头截断徽标（A12）

- 仅 TPDB 源、仅非 blind 态出现，title 写「6 页 × 25 = 150 部」。
- 取数即清；缓存命中不产生。

### 4.2 本地容量口径（2026-12-10 定）

| 项 | 目标 | 实现 | 实测单条 |
|---|---|---|---|
| 发现页单源缓存（IDB，`newScenes` / `trending` / `popular` / `studios`） | **8000 条** | `CACHE_SCENES_CAP = 8000` + `CACHE_BUDGET_CHARS = 14,000,000` 双护栏；超预算按「预算 ÷ 实测单条」一次削到目标条数，`totalSeen` 记裁剪前条数 | 字符：javstash 1,364 / TPDB 1,414（trending 最肥 1,653）/ stashdb 866；gzip 后 340–711 B |
| IDB 总量 | 32MB（按 gzip 字节） | `IDB_CAP_BYTES`，超了只从最旧的**缓存家族**删到 80% 线下，不动 owned / linked / coAvatar | 三源 8000 条合计约 15MB |
| 已忽略场景 / 演员（权威：`plugin-data/stashDiscover/meta-ignore.json`） | **各 10000 条** | 前端与服务端同口径 `IGNORE_MAX_PER_KIND = 10000`；**淘汰只在服务端做**（按 `at` 最旧），被淘汰的键随 merge 响应的 `droppedKeys` 回传，前端照着从本地 id 集删掉并累计 `trimmed` | 满额（各 1 万）文件实测 5.5 MB / 539 万字符（单条字符：场景 253 / 演员 247；单条字节 168–238 B） |
| 本地 id 集 | **`SSD:dp:ignore.v3`，满额 780 KB** | 只存 id：`{v:3, rev, trimmed, eps:{"<endpoint>":{s:["sceneId"], p:["stashId"]}}}`（按源分组，键内不带 endpoint 前缀）；内存仍是扁平 `endpoint:id` → `1`。`SSD:dp:ignore.v2`（记录快照）/ `.v1` 只读兼容，首次升级摊平成 v3 并删旧键。**没有镜像预算**：本地不再放记录，配额占用与条数上限脱钩 | 实测 1 万 + 1 万 → 780,150 B，约为整份记录的 1/7 |
| 忽略记录写入 | 增量 + 按字节切批 | `meta_merge` 只发这批新增/删除，服务端合并后 rev+1；大批量（导入 / 恢复全部）按 `IGN_BATCH_BYTES = 300000` 切，1 万条约 3 批。整包 `meta_put` 只留给「服务器为空 → 迁移本机旧快照」 | 删 1 万条切 3 批：300 KB / 300 KB / 214 KB，单批 320–570 ms |
| 管理页取数 | 服务端分块，**一块 96 行** | `meta_query`：`limit=0` 只回 `rev`（开页校验用，**只读文件头 96 字节，不解析整份**），`idsOnly` 回整份 id 集（换设备重建本地），常规回 96 行记录。96 对 24/48/96 三档页大小都能整除 → 块内翻页零请求 | 1 万条下：96 行 29.7 KB / 371 ms；`limit=0` 131 B / 341 ms；`idsOnly` 780 KB / 413 ms |

- 代价（明说）：开页固定一次 `meta_query limit=0`（约 0.34 s，其中约 0.33 s 是 Stash 起插件进程的固定开销 —— 对照 `meta_get prefs` 同量级），`rev` 本身靠读文件头拿，解析成本 < 10 ms；换来的是**不再有任何整份拉取**。
- `limit=0` 的响应带 `"peek": true`，`trimmed` / `total` 回 0（这条路径只保证 `rev`）。取不到文件头（缺失 / 截断 / 头部不是 `rev`）时后端回退整份 `meta_load`，坏文件仍照原路留 `.bad` 现场。
- **`limit=0` 改读文件头的收益**：353.6 → 335.3 ms；减掉插件进程固定开销（对照 `meta_get prefs` 289 / 326 ms）后的净解析成本 **64.3 → 9.8 ms**。剩下 0.33 s 是 Stash 起插件进程的成本，与本模块无关。实测细节在 `../../archive/stashdiscover/design-2026-12-10-ignore-idset-paging-worker.md` §8.1 / §8.2。
- **翻页实测**：每页 24 时连翻 4 页零请求，第 5 页才发 1 次（offset 96）。
- **搜索不搬 Worker**（2026-12-10 实测否决）：8000 条时全表重算 haystack + `indexOf` 中位数 8.1 ms（`a`）/ 7.4 ms（`aika`），预计算本身要 15.6 ms 一次性；150 ms 防抖之后这 8 ms 用户不可感知，而把 haystack 挂在 item 上会随「补头像 / 补字段」过期，换来「搜索漏结果」的风险。
- **`enableDiscoverPage` 关掉后「已忽略管理」不可达**（唯一与该开关实质相关的点）：路由注册与 discover.js 都在 `discoverCachedOn()` 为假时直接 return，设置面板随之消失。演员页发现 tab 的忽略 / 撤销仍可用（在主 JS），但「恢复已忽略」只剩 toast 的撤销按钮。这是总闸的既定语义，不是缺陷。
- `META_MAX_BYTES = 8MB`：单份共享数据上限（UTF-8 字节）。现在满额约 5.5 MB，余量约 2.5 MB；同目录还放 read / follow / gender / prefs。
- 搜索在服务端做（`ign_norm`：NFKC + 去分隔符 + 小写后子串匹配），管理页不再本地过滤 —— 本地只有 id，字段不全。


---

## 5. 失败态与错误口径

### 5.1 页头统计栏

- 页头 = `N 个场景 · N 位演员 · 源 X`，场景数取 `latestFull + previewFull` 与 `studios.allItems` 的**并集去重**（按 `endpoint+id`）；两份都就绪才显示，一份失败显示另一侧，**都失败写 `—`**（写 `0 scenes` 等于宣布库被清空）。
- 首次加载（纯加载中）统计栏照常写「— + 源名」，源名退到本地下拉记住的 endpoint（不依赖取数，2026-12-09 论坛 #73 改）；工具栏源下拉在 `boxes` 到位后即出现，不等取数（2026-12-10 改，此前只随 latest 结果赋值，源列表未到时工具栏没有切源入口）。
- **失败态必须渲染 `—`**：`syncChrome()` 的清空条件已从「无对象」收紧为「无对象且无错误」，chip title 写「这一轮没能从数据源取到内容」。
- 页头右上 `n/M failed` 只放计数，原因进模块错误框，不在页头堆文案。

### 5.2 失败原因透传

- 取数层分类齐全：`timeout / network / auth / ratelimit / blocked / graphql / parse`，429 带 `retryAfterMs`。
- 数据集层不再自造 `ssdKind:"box"`（不在 `ERR_KIND_TEXT` 里 → 会落成 `Unknown error (partial fetch failure)`），改为统一 `failOf()` 从槽位取原始 `kind/status/message`；`_boxFail[host]` 只保留最近一次失败，成功即清。
- 文案：`Unreachable — network error` / `Auth failed — check this source's API key, or whether the account was disabled by the source (HTTP 401)` / `Rate limited — retried…` / `Rejected by the source (HTTP 422)`。
- 一个模块缺两份数据时，title 里列出多条原因（不再只取第一条）。

### 5.3 批级暂存（只补失败的批）

| 项 | 值 |
|---|---|
| 键 | `host` + `since` + 排序后的整批演员 ID |
| 存什么 | **只存成功的批**，失败批不写 |
| TTL / 上限 | 10 分钟 / 60 条 |
| 清空 | 手动刷新整源清空（`batchStoreClear`） |
| 效果 | 一次失败后点重试，命中的批直接复用，**只重发失败的那几批**；文案写「N/M 批已就位」 |

### 5.4 看门狗（2026-12-09 根因）

- `BOOT_WATCH_MS = 60000`：某条数据集既不成功也不失败时，到点强制判 `ssdKind:"timeout"`，让失败口径落地。
- 看门狗内**禁止写 `ssdError(...)`**：那是主 JS 闭包，`discover.js` 里调用会抛 `ReferenceError`，异常发生在清 `loading/booting` 之前 → 页头永久 `Loading 3/4`、不报错不出结果。正确写法是直接造 `{ ssdKind:"timeout", message }`。
- 该异常也是论坛 #73「只空跑、不报错、不出结果」的真根因（v2.9.30 修复）。

---

## 6. 源匹配与源身份

| 项 | 口径（现状正确，不要再改回名字匹配） |
|---|---|
| 匹配依据 | **只按域名**（`box.endpoint`），名字是用户可自定义的、不可控 |
| `prefs.source` | 与 endpoint **全等**（大小写不敏感）；有值但匹配不上 → 按「源不存在」处理，不发请求、不写缓存、角标保持旧值 |
| `yml.preferredBox` | endpoint **子串**匹配（与演员/工作室 tab 同一套兜底） |
| 都没有 | `boxes[0]` |
| 下拉存什么 | 工具栏与设置面板两个下拉都存 **endpoint**；显示用品牌名（`brandNameForEndpoint`，无映射显示 box 名） |
| 设置面板回显 | 只按上面这条链解析（`resolveSource`：prefs → `preferredBox` → `boxes[0]`），**不看 `latest`**（2026-12-10 定）。之前先看 `latest.source`，导致取数未回/失败时下拉回显不出用户选过的源，且缓存里旧快照的源会盖掉刚选的源。页头统计栏的「源」chip 承担「这一轮实际用哪个源」，失败时自己退到 `prefs.source` |
| 工具栏下拉回显 | 与设置面板**同一条链**（2026-12-10 二次统一）：也走 `resolveSource`（prefs → `preferredBox` → `boxes[0]`），不再先看 `latest.source`；`render()` 每帧同步（以前只在页面初建和 latest 到达时更新，切视图/切源后会停在旧值）。boxes 还没到时它自己补一次 `ensureSourceList()`，不等 latest |
| 下拉回显 vs 页头 chip | 两个不同的问题，分开答：**下拉 = 配置**（下一轮会查哪个源，`resolveSource`）；**页头 chip = 数据出处**（这一轮数据来自哪个源，`d.source`，取数失败时退 `prefs.source`）。 |
| 源列表从哪来 | `_dp.boxes` 只有两个写入方，都直接读 `getStashBoxes()`（配置面）：`ensureSourceList()`（渲染时按需补，失败 800ms 重试，整页上限 2 次）与 `refreshAll()`（用户点刷新时按当前配置重读，并重置重试计数）。**取数结果不再回吐源列表**（2026-12-10 删掉 `buildResult` 的回吐字段与两处 `_dp.boxes = r.boxes`）：源列表是配置，不该跟着 latest 走，latest 失败也不该让下拉变空。 |
| 切源与在飞请求 | 两处下拉切源一律 `ensureData(keys, **true**)`：force 会换 seq，上一轮（旧源）回来即被丢弃。不带 force 时 `ensureData` 见 `_dp.loading` 直接 return 且不换 seq，旧源那一轮照常落地 → 下拉被弹回旧源、prefs 却已是新源（2026-12-10 实测复现，修后同条件通过）。 |
| 名字兜底 | **已删除**，不恢复 |
| 旧值迁移 | **不做迁移（2026-12-10 定稿）**。`dpRepairSource` 已删除；旧版写进 `prefs.source` 的 box 名按「源不存在」处理，回落到 `preferredBox` / `boxes[0]`，用户重选一次即可。理由：重选成本低，胜过为一次性迁移长期保留一条「按名字读配置」的路径 |

- 论坛用户「StashDB 账号被禁用」与源匹配改动无因果：匹配层只在本地比对字符串，不发任何鉴权请求；`auth` 失败的真实来源是源站 401（key 失效 / 账号被源站禁用），文案已在 v2.9.29 起明确写出「或账号是否被源站禁用」。
- 带 `www` 或特殊符号的 endpoint 只影响「是否命中本地这一项配置」，不会让源站拒绝。

---

## 7. 页面结构与显示上限

| 项 | 口径 |
|---|---|
| 主题 | 用「原生表面色」B 方案；Sticky 单独走透明分支；角标底色写死 hex（演员页「发现」tab 没有 `--sx-*` 注入，`color-mix` 会整条失效） |
| 场景上限 | `overviewCapPerActor` 2 / `overviewCoStarPerSource` 2 / `overviewCapPerStudio` 2 / `latestCapPerActor` 6 / `studioListCapPerStudio` 6（软/硬上限语义 + 旧键迁移） |
| 分页 | 三处（总览、钻取、详情）分页条同行优先；按钮改首末页快捷键；每页选项 `[24, 48, 96]`、默认 24 |
| 列表 | 只补未读红框；最新列表不做交错；未关注卡也记已读 |
| 工作室合并列表 | 只补未读红框 |
| 详情返回 | 返回原位（不重建整页，整页重建会钳 `scrollTop`） |
| 弹窗链接 | **全部列出，只合并完全相同的地址**（`trim` + 去尾 `/` + 小写后全等）。2026-12-10 前按「标签」去重，把同站不同详情页（DMM 的 `mono/dvd` 与 `digital/videoa`）并成一个入口，用户少一条来源。标签仍 `site.name` → 域名兜底；同站多条补「两条地址第一处差异起的两段」（`DMM · mono/dvd`），差异段也取不到才补序号。入库侧本来就一条不落全写，只有显示层在吞 |
| 缓存里的链接 | 投影存 `{url, sn}`（`sn` = 站点名），读取时还原成 `site.name`；老条目没有 `sn` → 标签退回域名。不升 `CACHE_FMT`，12h 内自然被覆盖（实测：老条目弹窗 `r18.dev`，刷新后 `R18.dev`） |
| 累计热度范围 | 默认**近一个月**（`POP_DEFAULT_RANGE = "30"`，未设/非法值都落这里）。热度本身仍按全时段匹配人数排，范围只筛发行日；显式选过「不限时间」的保持 |
| 渲染顺序 | `render()` 先 `syncChrome` 再 `renderContent` |
| 双语文案 | 一律走 `tc(中文, English)` |
| 演员/工作室详情 | 底部计数已删；顶部 + 底部 pager 共用同一份 `all.length` |
| 本地有更新 + 性别偏好 | 两道闸：①**查询输入**阶段就把「已知性别不在偏好」的库内演员从 id 列表摘掉（`refreshDiscover()`，`ids = linked.filter(...)`）——真不查、不进 `actorsWithNew`，省掉整批请求；未知性别照查（他的片里可能还有符合偏好的其他演员，跳过会连那些一起漏）。②场景层再走 `scenePassesGender`（至少一个演员符合才保留，TPDB 未知放行）。缓存 key 带 `usedGenders`，改偏好自动换 key 重取 |
| TPDB 场景性别来源 | 两个字段、拼写不同：站点级 `performers[].extra.gender`（单数）+ 父级 `performers[].parent.extras.gender`（复数）。`tpdbScene()` 按 extra → parent.extras → parent.gender 取第一个非空。2026-12-10 前只读前者，漏掉「extra 空、parent 有值」的演员（弹窗不着色、共演放行男演员） |
| 共同出演 + 性别偏好 | 共演是**演员维度**推荐，不套场景级判据：已知性别不在偏好里 → 不推荐；未知 → 保留（TPDB 场景侧性别覆盖 86.3%，是 extra + parent.extras 合并后的实测值；仍未知的 13.7% 隐藏会筛空模块）。2026-12-10 起生效 |
| 热门演员榜 + 性别偏好 | **演员维度、未知剔除**：先宽页取 `per_page = max(perPage*3, 90)` 且**不带** gender 参数（实测 1.5s vs 6–19s）→ 本地 `rows.filter(r => r.gender && allowed[r.gender])` → 不足 `min(perPage, 12)` 才按每个偏好性别逐查补位（该请求 20s 超时，`degraded=true`）；命中数够时按 gender 分桶轮转交错（避免排头全是多数性别）。TPDB 直接返回空数组（无热度排序、gender 字段也空），UI 走「该源不提供热门演员榜」空态 |

**为什么热门榜「未知剔除」、本地/共演「未知保留」（2026-12-10 定：保持现状）**：热门榜是「按源站排序取前 N」的榜单，且只对 StashDB 生效（TPDB 无该榜）。StashDB 的 gender 基本齐全，「未知」是极少数——保留它等于把可能是男性的人塞进女性偏好榜，还会挤掉符合偏好者的名次、污染 `#N` 的名次语义；而本地/共演走的是发现链路，在 TPDB 上 gender 覆盖率只有 10.7%，隐藏等于把模块直接筛空。热门榜另有「不足 12 条按性别逐查」的补位，剔除未知不会导致空榜。**不做「统一为保留」的改动**；若以后真要处理，方向是给未知单独标一个「未标注性别」的角标或独立开关，而不是放行进榜。

---

## 8. 热门榜单：名次角标与排序

| 项 | 口径 |
|---|---|
| `#N` 含义 | **源站返回列表里的原始位次**（1 起），在性别偏好剔除与同番号去重**之前**；被剔掉的条目不占卡位，名次会跳号——跳号本身就是「有内容被本地规则藏起来」的证据 |
| 生效范围 | 只 `trending`（近期热门）与 `popular`（累计热度）；`latest` / `preview` / `studios` / 关注页不加 |
| 列表模式 | 不加（行内没有封面角标位） |
| 样式 | `.ssd-overlay-rank`：`top/left 0.7rem`、`z-index 9`、`padding 2px 7px`、`radius 6px`、`font-size 10.5px`、`font-weight 700`、白字、`pointer-events:none`、固定 `#c2410c`——与 `.ssd-overlay-owned`（`#1d6fa5`）逐项一致，只有底色不同 |
| 排序 | 默认**原榜顺序**（`sort === "hot"` = 保持传入顺序）；允许用户在会话内改排序（`_dp.popSort`），**不写偏好**，刷新网页回原榜；参照「最新 · 预告」子 tab 的 `previewSort` |
| 改排序时 | 角标**不重编号**（`#N` 恒为源站位次） |
| 老缓存 | 12h/7d 内的旧榜无 `rank` 字段 → 不显示角标，刷新恢复，不做迁移 |

总览热门模块只铺 3 张，所以三张的编号可能是 `#1 #2 #5`——这正是跳号语义，不是排序错。

---

## 9. 预告（未上映）与「预告也计入统计」开关

### 9.1 开关语义

- 文案：**「预告（未上映）也计入统计」**（`Count unreleased previews`）。
- **开启 = 把预告当已发布**：参与未读、红框、排序、角标、页头计数、共同出演、发现演员、过滤页 meta、关注页行文案；关注组**取消沉底**，纯按当前排序（日期倒序时未来档期会顶到最前，此为预期）。
- **关闭**：预告不计统计、不画红框、点开不写已读、关注组**沉底**（已发布在前，预告块内档期升序）；列表照常显示预告；不回溯清理历史已读。
- 「统计」与「列表」分开：标签面板计数、分页条跟**当前列表**走，不跟开关单独裁。

### 9.2 关注页行文案矩阵（开关关闭，`N` = 已发布，`M` = 预告）

| 状态 | 文案 |
|---|---|
| 无预告（未读 / 已读） | `N 部新作品 · N 部未读` / `N 部新作品 · 已读` |
| 只有预告 | `M 部预告`（独立短行，不带「（不提醒）」） |
| 有预告（未读 / 已读） | `N 部新作品 · M 部预告 · N 部未读` / `N 部新作品 · M 部预告 · 已读` |
| 窗口期内无作品 | `回看期内暂无新作品` |

开关开启：`N` 为全量，只写 `N 部新作品 · 未读/已读`，不再单列 `M 部预告`。关注页所有行都不带 `最新 —`。

### 9.3 工作室

- 总览「工作室新发布」、工作室 tab、chip 计数、标签面板全部跟随开关。
- 关闭时只有预告的工作室**保留 chip 显示 `0`**、可点进详情（详情列表始终全量）；窗口期内完全无场景的收藏工作室**不出现**（语义是「有动态」，不是收藏全表）。
- 数据层同时给 `items/publishedItems`（cap 后）与 `allItems/allPublishedItems`（不 cap，供详情），`capPerStudio()` 按口径分别截断。

### 9.4 已读

- 关闭时在 `decorateCard` / `decorateUnreadRows` / `ssd:scene-viewed` 三处入口跳过预告（统一走 `readMarkItem(item)`）。
- 批量入库不特判（owned 过滤会剔除预告）。

### 9.5 排序键 `unread-asc`

- 仅「最新 · 预告」子 tab 在开关开启时使用：未读优先 + 档期升序。
- 下拉里仍只有「未读场景」一个选项，引擎键在调用点映射，避免 `sel.value` 变空白。

---

## 10. 关注名单与共享数据（服务端权威）

| 项 | 口径 |
|---|---|
| 权威副本 | `plugin-data/stashDiscover/meta-follow.json`（带 rev）；localStorage 只是镜像 |
| 写 | 一律 `metaPut("follow", next)`，服务器成功才落本地 |
| 首次进页 | `followBootstrap()` 用服务器覆盖本地 |
| 轮询前置 | `dpFollowSyncOnce()`：服务器有数据且与本地不同 → 覆盖本地 |
| 收藏导入 | 走 `metaPut` 增量合并；`stale` → 拉最新重建再提交；失败必须报「导入失败」，不许显示「均已关注」 |
| 五份 meta | `meta-follow / meta-ignore / meta-gender / meta-read / meta-prefs`，均带 rev |
| 已读 | 写失败整批作废 + 一条带原因 toast；`pagehide` 只 flush 不补发 |
| 日志 | `meta_get` 走 `quiet=True`（不写 `result → ok`）；写入类日志行首带 `mode`（如 `meta_patch read → ok (+1/-0)`）；空批不写盘不打日志 |
| 后端输出 | Python stdout 只允许一条 output |

---

## 11. 导航角标轮询

| 项 | 口径 |
|---|---|
| 每页条数 | **写死 100**，任何源都不许改大（含 TPDB 的 100 硬顶） |
| 页数 | GQL 最多 **5 页 = 500 条**；TPDB 也是 5 页但由 `tpdbSinceScenes` 内部完成（6 页 × 学到的 per_page），外层只发 1 次逻辑调用，**不许请求第 2/3 页**（它不认 `page`，会从第 1 页重来） |
| 单源选择 | `prefs.source`（endpoint 全等）→ `preferredBox`（endpoint 子串）→ `boxes[0]` |
| 源不存在 / 源失败 | 不发请求、不写 `poll.v1`、角标保持旧值；不加负缓存 |
| 节流 | 不加定时器：加载时跑一次 + **6h** 节流（`DP_POLL_MIN_MS`） |
| 取数前对账 | 过 6h 闸后、真正发请求前，先 `sharedPrefsSync()` + `dpMetaGet("follow")` 各读一次（每 6 小时最多两次小请求） |
| 已拥有 / 已关联 | 读 IndexedDB（gzip + `DecompressionStream`），localStorage 兜底 |

---

## 12. 实测数据

### 12.1 单演员查询延迟（2026-12-10，插件自身 `callBoxSceneList`，每档 3 次，同会话 1s 间隔）

| 源 | 不带窗口 | 180 天窗口 | 稳态 | 备注 |
|---|---|---|---|---|
| StashDB | 2769 / 894 / 725 → **1463ms** | 1113 / 407 / 795 → **772ms** | ~810ms | Moe Amatsuka，107 条 |
| JavStash | 1734 / 1238 / 1597 → **1523ms** | 964 / 571 / 488 → **674ms**（4 条） | — | Moe，346 条需 4 页 ≈ 6s；窗口在源站侧执行 |
| TPDB | 2078 / 374 / 372 → **941ms** | 354 / 635 / 958 → **649ms** | ~373ms | Reina Mizuki，8 条；per_page 夹 25 |

结论：「单演员查询不超过 10s」成立（单页 1–2s、冷启动最坏约 3s）；15s 单页 + 45s 总预算余量充足。

### 12.2 TPDB 限流与批量（2026-12-08/09）

- 桶约 **10 条 / 10 秒**；长期安全 ≈ 0.8–1 条/秒；断连恢复约 **9.7s**；安全闸设 900ms/条。
- 演员批量 400 / 700 / 900 均 200；uuid 500 条（25.5KB）触发 **431** → 折半到 25。
- `meta.total` 10000 封顶。
- 两次刷新实测：均成功，16 条 TPDB 请求间隔 0.9s 均匀，13.0–13.5s 跑完，无 `Failed to fetch`。
- 注入断连：11037ms / 11002ms 后同 URL 重发成功，且不产生「TPDB 已达上限」徽标（等待已剔除出 10s 预算）。

### 12.3 冷启动时间线（2026-12-02，线上库 855 位关联演员）

- latest **9 批**（每批 100 UUID）= 12 条 `queryScenes`；`per_page 1000`、`sort DATE`、30 天窗口。
- 单批：最快 1.9s / 中位 3.3s / 最慢 4.7s；墙钟 375ms 发出、**17.7s** 全部结束（3 并发 4 波）。
- 4000+ 演员库 → 约 40 批 → 同条件 55–70s：**瓶颈是「批数 × 波次」，不是超时值**。

### 12.4 共同出演头像（2026-12-02，已实现）

| 人数 | 逐条 | 别名批量（1 请求） | 响应体 |
|---|---|---|---|
| 12 | 3.7–4.5s | 470–557ms | 1.7KB |
| 48 | 14.7s | 811–883ms | 5.7KB |
| 96 | 29.4s（且被拒，成功 63） | 1669–4661ms | 8.7KB |
| 192 | 58.3s（成功 129） | 3088ms | 15.9KB |

- 连续约 **250 条 / 75 秒** 后源站整体拒绝，持续数分钟、约 10 分钟恢复 → 逐卡补是「最差且会被拒」的做法。
- 现状：别名批量（`findPerformer` × N）+ `coAvatar` 缓存，坏 ID 只该位为 null。

### 12.5 失败态验证（2026-12-09/10）

| 场景 | 结果 |
|---|---|
| 阻断三源 + 清缓存冷启动 | 页头 `— scenes · — performers · DS StashDB`、右上 `4/4 failed`、六个模块 `Unreachable — network error`、chip title「This round could not load the source」 |
| `fetch` 桩 401 | 六个模块 `Auth failed — check this source's API key, or whether the account was disabled by the source (HTTP 401)` |
| 单条数据集永不 resolve | 60s 看门狗 → `1/4 failed` / `Refresh failed`（改前永久 `Loading 3/4`） |
| 正常态 | `23 scenes · 16 performers · DS StashDB · just now`，14 张卡 + 3 个名次角标 |

### 12.6 回归（2026-12-01，v2.9.3）

27 次运行全部通过；4 支首跑失败均为探针过期（tab 文案本地化、路由参数、文件已删），非产品问题。IDB 缓存 6 条 / 658KB，`newScenes` gzip 后 335KB（≈1/4），重载 14ms 出数。

### 12.7 每页条数与端到端成本（2026-12-11，真实 key 直连源站 + 测试站）

**per_page=1000 的真实成本**（带 `BOX_SCENE_FIELDS` 全字段，100 位高产演员 / 90 天窗）：

| 查询方式 | count | 本页返回 | 响应体 | 耗时 |
|---|---|---|---|---|
| 只取 `count` | 986 | — | 小 | 1.4 s |
| 取全字段，`per_page=1000` | 986 | 986（一页拉完） | **3.06 MB** | 3.2 s |

- 成本在**单响应体积**与**重试粒度**，不在请求次数（页数少反而省往返）；源站没有按条计费/配额的机制。
- 慢网下 3 MB 单响应可能逼近 `BOX_TIMEOUT_HEAVY = 35s`，这是 1000 唯一实质风险。
- 默认窗 **30 天**（`DP_LOOKBACK_DEFAULT = 30`，`discover.js:173`；论坛那张 10 天是用户实例自己设的）+ 100 位演员通常只有几十条，绝大多数情况远不到 1000。

**源站接受度**

| 源 | `per_page=1000` |
|---|---|
| stashdb | 认（`count=119` 回 119；`count=986` 回 986） |
| javstash | 认（全站 90 天 6553 条，一页回满 1000） |
| TPDB | **50 / 100 均 HTTP 422**，硬上限 25 |

**演员批放大到 1000 的可行性**：1000 个 uuid 的 `INCLUDES` 查询可执行（仅 count 2.2s，count=3408），技术上可行；不采用的原因见 §4（3 MB 单页、失败粒度 ×10、无并行度）。

**工作室合并计数**（`studios INCLUDES`，一次查全部收藏）：

| 收藏工作室 | 90 天 | 365 天 | 页数 @100 |
|---|---|---|---|
| 10 个 | 308 | 1276 | 4 / 13 |
| 20 个 | 698 | **2783** | 7 / **28** |
| 30 个 | 922 | **3685** | 10 / **37** |

**测试站刷新回归**（StashDB，4 个收藏工作室 / 13 位关联演员）：三条请求 `per_page` 分别为 100（趋势榜）、100（工作室）、1000（演员批）；工作室 count 14 → 命中 14；演员批 count 5 → 命中 5；页面 16 场景 / 16 演员，零报错。

### 12.8 200 演员批 × 500/1000 每页（2026-12-11，线上库 `192.168.3.190:9999` 真实数据）

取线上库 862 位演员里与 javstash 关联的**真实 200 个 stash_id**，在插件页内直接调真实管线 `SSD.callBoxSceneList(box, input, 45000)`（字段集 = `BOX_SCENE_FIELDS`），源 = javstash。

| 场景 | 耗时 | count | 本页返回 | 响应体 |
|---|---|---|---|---|
| 200 位 × 500/页，10 天 | 1.86 s | 142 | 142 | 359 KB |
| 200 位 × 1000/页，10 天 | 1.03 s | 142 | 142 | 359 KB |
| 100 位 × 500/页，10 天（旧批对照） | 0.62 s | 87 | 87 | 258 KB |
| 200 位 × 500/页，90 天 p1 | 2.17 s | 678 | 500 | 1.14 MB |
| 200 位 × 500/页，90 天 p2 | 1.45 s | 678 | 178 | 394 KB |
| 200 位 × 1000/页，90 天 p1 | 2.52 s | 678 | 678 | 1.53 MB |
| 200 位 × 500/页，全时段 p1 | 3.41 s | 46830 | 500 | 1.14 MB |
| 200 位 × 500/页，全时段 p5 | 2.68 s | — | 500 | 1.16 MB |
| 200 位 × 500/页，全时段 p10 | 2.90 s | — | 500 | 1.10 MB |
| 200 位 × 1000/页，全时段 p1 | 3.78 s | 46830 | 1000 | 2.25 MB |

口径结论：

1. **200 个 uuid 的 `INCLUDES` 源站完全接受**（十次全 200、无 `errors`）。id 列表长度本身不是成本，成本在命中条数。
2. **单页最坏 3.8 s**，与 `BOX_PAGE_TIMEOUT_MS = 15s` / `BOX_TIMEOUT = 20s` / `BOX_TIMEOUT_HEAVY = 35s` 都有 4 倍以上余量，不存在「批量变大导致超时中断」。
3. **深翻页不慢**（p1/p5/p10 = 3.41/2.68/2.90 s），耗时只跟本页要序列化的条数相关。
4. **体积线形**：javstash ≈2.3 KB/条、stashdb ≈3.1 KB/条；500 条 ≈1.1 MB、1000 条 ≈2.2 MB。500 与 1000 不改变总字节，只改变单响应峰值与翻页次数。

> 这组实测是**采用 200 演员/批**的直接依据（2026-12-11 拍板先试 200；100 是上游 binge 原值，我们与 fork 一路沿用的值）。同轮口径：**200 / 500 / 20**（演员批 / 每页条数 / 页数上限），见 `decision-2026-12-11-pagination-and-poll.md` §2.4。

---

## 13. 已知限制（不是 bug）

1. 最新发布模块的排序作用在「每人 cap 之后」的数据上（无 `allLatest`），未读排序只在这 2 部里排；工作室模块为此保留全量。
2. 「发现演员」的迷你卡不跟随总览排序（没有场景字段可排）。
3. GQL 路径的原始错误直接上抛，文案不带 `host ·` 前缀（发现页本来就是单源，页头写着源名）。
4. 批级「已就位 N/M 批」文案本机演员数不足，未实测到展示。
5. 431 折半、`stale` 分支、写失败分支靠代码走查 + 云端数据背书，本机未触发。

---

## 14. 冲突裁决表（旧文档哪里过时了）

| 旧说法 | 出处 | 现值 |
|---|---|---|
| 「发现页快路径 15s / 普通 20s / 重任务 35s」 | 口传 | ❌ 发现页只有 **20 / 35** 两档；15s 是主 JS 默认与 tab 单页、meta 短超时 |
| 「45s 总预算 / 15s 单页」是发现页口径 | 口传 | ❌ 只属**演员 tab / 工作室 tab**（`SCAN_BUDGET_MS` / `BOX_PAGE_TIMEOUT_MS`） |
| TPDB 批量 100、5 页 | `poll-scope-badge-2026-12-08.md` | ✅→❌ 演员批 **400**（431 折半到 25）、**6 页**；轮询仍是 5×100 |
| 源匹配「先 endpoint 后 name」 | `poll-scope-badge` / 早期 `poll-source-domain` | ❌ 已删名字分支，只认 endpoint；旧值**无迁移** |
| 共演头像「没实现，仍是逐卡补」 | `handoff-costar-avatar-batch-2026-12-02.md` | ❌ 已实现别名批量 + 缓存 |
| 「任一批 null = 整波全量重来」 | `handoff-home-loading` §3.5 | ⚠️ 已缓解：成功批落 `_batchStore`，重试只补失败批 |
| 「35s 档重试改直接判失败」+「单批 15s」 | `handoff-home-loading` §4/§5A | ⚠️ 部分落地：35s 档保留；TBD 重试由 `BOX_MIN_RETRY_ATTEMPT_MS` 兜住；tab 侧单页 15s |
| 关注组「开关开启也沉底」 | `preview-stats-reset-spec.md` §1 | ❌ 以 `preview-as-published-2026-12-08.md` 为准：开启取消沉底 |
| 热门排序锁死原榜 | `trending-rank-badge` 初版 | ❌ 改为会话内可改（`popSort`），刷新回原榜 |
| 版本 2.9.0 /「2.9.0 之后冻结在版本号里未发版」 | `handoff.md` | ❌ 基线 **2.9.35**，2.9.0 之后的增量已逐版发布 |
| 「观测到首屏早盖章 4.4s」 | `handoff-home-loading` | ⚠️ 历史现象，首屏加载态已修 |
| 「发现页每页 100 条」/「每批 1000 条」 | 口传 | ❌ 100 是**演员数**、1000 是**场景/页**（工作室管线 100/页）；两条轴不能互换 |

---

## 15. 待验证（无待决策项）

1. **431 折半**、**`stale` 合并**、**写失败提示**：本机无法构造，仍为走查 + 云端背书。
2. **批级暂存文案**：多批场景才出现，需在演员数 ≥ 400 的库上验。
3. 20s 普通档是否需要随 tab 一起收紧（当前无实测压力证据，先不动）。

> 已定（2026-12-10）：**旧源值不做迁移**。旧版写进 `prefs.source` 的 box 名按「源不存在」处理，回落 `preferredBox` / `boxes[0]`，用户重选一次即可（成本可接受，胜过为一次性迁移保留一条按名字读配置的路径）。

---

## 16. 相关文件

- 机制与坑：`stash-testkit/tests/stashDiscover/{SEMANTICS,FEATURES,PITFALLS,NOTES,HISTORY}.md`
- 旧文档（按主题归档，仅追溯用）：`docs/archive/stashdiscover/`
- 论坛回复草稿：`docs/forum/`
- 测试脚本：`stash-testkit/tests/stashDiscover/scripts/`、`measure_home_timeline.py`
- 2.9.36 时点的本文快照：`docs/archive/stashdiscover/spec-2.9.36.md`（只备查，别照着改代码）

---

## 17. 增量镜像层（2.10.0 起，2026-12-12）

2.9 及以前只有一层：「浏览器缓存（IDB + gzip）↔ 源站直取」。2.10 加了一层**服务端镜像**，前端不再直接问源站，而是问插件进程要块：

```
源站 (stash-box / TPDB REST)
   ↓  py 拉一次，落盘（唯一写入口 sync_put）
plugin-data/stashDiscover/sync/<host>/catalog.json + chunk-*.json   ← 服务端权威
   ↓  chunk_get（按 catalog 校验 hash，缺块才传）
浏览器 IDB 全量镜像                                               ← 客户端只做镜像
```

口径（判据，不是建议）：

| 项 | 值 | 说明 |
|---|---|---|
| 块单位 | **ISO 周**，周一起（`2026-W50`） | 边界按 ISO 周确认；预告单独一块（`preview`） |
| 单块上限 | **2MB**，超了自动切 | 周 → 天（`2026-W50#1210`）→ 四桶（`-2`）→ 仍超则照写并在 catalog 记 `oversized`；预告块同规则 |
| 增量语义 | **以周为单位重建** | 周内任何一块变了就整周重算，不做块内合并 |
| 权威方 | 服务端 | 客户端 IDB 只镜像；清浏览器缓存后按 catalog 逐块回填，**不发源站查询** |
| 清浏览器 | 必然整窗拉一次 | 从 py 的落盘读，不走源站；这是可接受的代价 |
| 源站故障 | 回读镜像标 `fromCache:"stale"`，**不清缓存** | 离线（`navigator.onLine === false`）一律不发 `chunk_get` / `sync_fetch`；服务端不可达（`onLine` 仍为 true）时**打开页面**也走本机镜像兜底，标 `stale`（2026-12-12） |
| 主刷新 | **只补新增** | `sync_fetch:incr`，不清本机块；数据是本机镜像兜底来的算失败，页头写「连不上服务端 · 本机镜像」（悬停看完整说明），不写「无新增」 |
| 重建本源镜像 | **服务端整份重建 → 本机整份重拉** | 先 `sync_fetch:full`（演员 + 工作室），成功后才 `readSyncScenes:{full}`；任一步失败本机块一块不动（不再 clearHost） |
| 初始化插件 | **meta + 镜像一起删** | 「重建本源镜像」不动 meta；「初始化插件」删五份 meta 与整棵 `sync/`，重载停设置页、不发源站查询（2026-12-12） |
| 前端资源 | **按版本号缓存** | `assets/*.js?v=<plugin version>`；assets 端点只回 `Last-Modified`，同版本走 304 复核，换版本整份失效（时间戳参数会把 595KB 每次重下） |
| 工作室口径 | 按**工作室**为维度，每库最近 **400** 条 | 不是把库内演员的该工作室场景并到一处；被截断时 catalog 记 `truncated`，详情页尾显示「已达上限 400」 |
| TPDB | 走 REST 落盘（`api.theporndb.net`） | TPDB 无 GQL；前端 TPDB 订阅走「服务端优先」 |

不进镜像：热门榜 / 累计热度（榜单每天重排，7 天前的没有意义）。

**接口**（`runPluginOperation` 的 `mode`）：`sync_fetch`（`incr` / `full`，可带 `scope: studios`）、`chunk_get`、`sync_put`、`meta_*`（原有）。`host` 参数必须传**短域名**（`theporndb.net`），传完整 endpoint 会被 `host != only` 过滤掉。

**rc 与索引**：rc 进主安装索引、另起独立条目 `stashDiscover-RC`，但**包内身份不改**（插件 id 仍是 `stashDiscover`，与正式版共用设置与 `plugin-data`，必须先卸正式版再装）；正式版条目与 README 不动；收敛时正式版 release 删掉该条目。口径见 `docs/reference/rc-release.md`。

