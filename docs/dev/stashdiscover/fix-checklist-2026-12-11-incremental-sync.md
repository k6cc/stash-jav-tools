# 增量同步（服务端权威 + 客户端镜像）· 施工清单（2026-12-11）

> 定稿依据：`decision-2026-12-11-incremental-mode.md` §14 / §15。
> 已拍：`details` 存完整；**取消开关、覆盖主线**（方案 A）；块边界 **ISO 周（周一起）**。
> 状态：**未开工**。开工前先读 §0，那里有三条与早期方案相反的实测结论。

---

## 0. 与早期方案的偏差（先读，照旧方案做会返工）

1. **数据不能走 `/plugin/<id>/assets`**。插件里早有实测记录（`stashDiscover.py:153-157`）：该目录匿名可读、还能列目录，搜索结果里的种子标题与链接会变成公开资源，那个方案当年已作废。
   我这轮在测试站 v0.32.0 复测是「无凭据 401、带 ApiKey 200」——**版本间行为不一致，不能赌**。
   ⇒ 数据落 `plugin-data/stashDiscover/`（与 `meta_path()` 同目录），只经 `runPluginOperation` 回前端（会话鉴权、不截断）。
2. **状态同步不要新造 op log**。现有 `meta_patch`（已读，带 rev 与 cut）、`meta_merge`（忽略，add/del）、`meta_peek_rev`（只读文件头取版本）已经是增量合并语义。复用它们，别引入第三套同步语义。
3. **details 存完整后**，`CACHE_DETAILS_CHARS` 的 400 字截断要取消，否则「服务端完整、前端 400 字」又是一处对不上。
4. **命名**：我们自己的块清单叫 `catalog.json`，**不要叫 `manifest` / `index`** —— Stash 里这两个词已有主人：`plugins/<源目录>/<插件id>/manifest`（无扩展名、YAML、装包快照，Stash 写）与插件源的 `index.yml`（版本索引）。同名一混，排查时会把 Stash 的文件当成我们的。hash 只写进 `catalog.json`，与 Stash 的 manifest 无关。
5. **取数归属（2026-12-11 定）**：分块落盘只认一个入口 `sync_put`，谁来取数不影响落盘。
   - GraphQL 源（stashdb / javastash）：**py 自己取**（不受浏览器 CORS、不受页面 45s 预算约束；清浏览器缓存后不必整窗拉源站）。
   - TPDB：`queryScenes` 恒 null，必须切 REST + 431 折半 + 本地筛日期，这段现成的容错留在前端，取完仍走 `sync_put`。
   - 早期方案里「py 把前端整套管线重写一遍」不成立：重写的只是「按日期窗口拉一轮场景」这一件薄事，筛选/排序/是否上屏仍在前端。

---

## 1. py 侧

### 1.0 落盘层（本轮已完成，`sync_put` / `chunk_get` 已实测）

实测脚本 `stash-testkit/test_sync_chunks.py`（合成数据，23 条断言全过）：分块键、行数、full 替换、incr 跳过、只写变化块、catalog、取块、details 完整、演员 id 字典、标签下标、图片 3 张、missing、窗口外清理。

- 目录：`plugin-data/stashDiscover/sync/<hostsafe>/`（按源分目录，多源不打架），`config_dir()` 找不到时退回插件上级目录，与 `meta_path()` 同口径
- `chunk-<key>.json`：`{key,fm,rows,hash,minDate,maxDate,perfIndex,tagDict,scenes[]}`
- `catalog.json`：`{fm,host,windowDays,spillDays,generatedAt,rev,chunks:[{key,hash,rows,bytes,minDate,maxDate}]}`
- 写入一律 tmp + fsync + `os.replace`（沿用 `meta_save`）
- `sync_put` 参数：`host / syncMode(full|incr) / windowDays / scenes[]`，返回 `{rev,written,skipped,dropped,pruned,oversized,chunks}`

### 1.1 与前端口径逐条对齐（凭印象写必错）

- 关注演员 / 工作室的取数范围：对齐 `discover.js` 的 `loadLinkedPerformers` 与工作室管线
- 过滤链四项：已拥有（code / stash_id 匹配）、已忽略、code 去重、每人上限（**py 取数只做窗口内的原始取回，这四项留在前端**）
- 分批：`200` id/批；并发 `batchConcurrency(total)`（>20 批降为 2，否则 3）
- 分页：`per_page 500`、`page 1..20`、count 制终止、源偷降 `per_page` 时的硬上限
- 超时：普通 20s / heavy 35s，**失败不重试**
- 字段：与 `BOX_SCENE_FIELDS` 同一份；继续去掉演员头像（体积大头）

### 1.2 落盘

- 见 §1.0（已完成），此处只保留最终文件形状，不再重复。
- slim 结构与前端一致（演员字典 + 标签词典 + **完整 details** + 最多 3 张图）

### 1.3 分块

- ISO 周（周一 00:00 起）；窗口 30 天 + 7 天余量 = 保留 37 天，约 6 块
- **预告单独一块**（`release_date > 今天`），每次整块重取（未来日期会变）
- `hash` = 对 `{scenes,perfIndex,tagDict}` 规范化 JSON（键序固定、无多余空白）取 sha256 前 16 位
- 单块目标 ≤2MB 原始；某周超过就按 3 天切一刀（切法写进 key，别改全局规则）。目前超限只记进 `oversized` 返回，**切分未实现**

### 1.4 增量

- 起点 = 各块 `maxDate` 的最大值，且必须 ≤ 今天（**预告绝不进水位**）
- 只重算变化块的 hash 与文件；未变块**不重写**（mtime 不变，便于排查）
- `incr` 合并时字典只追加（`perfIndex` 补 id、`tagDict` 补名），**下标不重排**，否则老块里所有 `tags` 会错位

### 1.5 任务接口（`runPluginOperation` 的 `mode`）

| mode | args | 行为 | 状态 |
|---|---|---|---|
| `sync_put` | `host / syncMode(full\|incr) / windowDays / spillDays / scenes[]` | 收取数结果，分块 + 算 hash + 写 catalog | 已实现 |
| `chunk_get` | `host / keys?` | 不带 keys 只回 catalog；带 keys 回这些块 | 已实现 |
| `sync_fetch` | `host? / syncMode(incr\|full) / windowDays / spillDays / timeoutSec` | py 直连 stash-box 取数，取完自己 `_ingest` | 已实现 |

窗口（`windowDays`）一律由调用方传用户的发现页设置，py 侧只在没传时兜底 30；余量 `spillDays` 默认 7、可调。

失败：整轮失败就**不写任何块、不写 catalog、水位不动**（`sources[].ok=false`），旧文件原样保留。

### 1.6 §1 实测记录（2026-12-11，测试站 v0.32.0）

- **Cloudflare 前置的源对 Python 默认 UA 直接 403**（`error 1010`）：javstash、TPDB 都中。带浏览器 UA 后 javstash 正常（`count 1132`）。
- **TPDB 不能走 GraphQL**：`date` 只收 String，传 `DateCriterionInput` 报 `String cannot represent a non string value`；配置里 `queryScenes` 也恒 null。⇒ py 侧主动跳过并回 `reason: frontend-only`，交给前端 REST 那条既有管线。
- **javstash 从国内直连抖动极大**：同一个请求连测 3 次，4.5s / 49s / 超时；`per_page 500` 一次回 1.2MB，还出现过响应被截断（`Unterminated string … char 78257`）。⇒ 纯读请求**允许重试**（3 次、退避 1.5s/3s），与页面内「失败不重试」区别开：那边重试会吃掉页面预算。
- **默认超时提到 35s**（`timeoutSec` 可调到 120）：后台任务没有 45s 页面预算，不必沿用前端的 20s。
- **增量第二轮 0 写入**：stashdb / javstash 连跑两次，第二次 `written` 全空，`totalRows` 不变 ⇒ 水位（各块 `maxDate` 最大值，回退 1 天）与 hash 比对都对得上。
- **预告块整块重取**：`sweep=True` 只给 py 取数用（前端交来的增量不许这么干，它只覆盖一小段）；整轮扫过仍无未来日期条目就把预告块下线。
- **体积实测**：javstash 30 天 442 条 → 6 块共 ~1.0MB，平均 **2.7KB/条**（`details` 765 字日文，一字 3 字节）。按 8000 条估算约 21MB 未压缩 ⇒ 前端 IDB 必须继续 gzip 存，`IDB_CAP_BYTES=32MB` 这条要盯着。

---

## 2. 前端：新增 `sync.js`

- 加载方式沿用 `injectDiscoverScript()`（`stashDiscover.js:14546`），**不新增 yml 条目**
- 流程：
  1. `chunk_get`（无 keys）→ catalog
  2. 与 IDB 里的块指纹表比对
  3. 只对变化块 `chunk_get(keys)` → 解析 → 写 IDB
  4. `fmt / windowDays / sourceHost` 不符 → 整源重拉
- **实现口径（2026-12-11 落地，`stashDiscover/sync.js`）**：
  - 自成一套库：`ssdDiscoverSync`（不像原计划那样塞进 `ssdDiscoverCache`）。理由：`ssdDiscoverCache` 已开在 v1，同一库加 store 要升版本，会和 discover.js 那条长连接互相 block；分库后同步层可以独立演进，迁移时整库删掉即可（§5）。
  - `chunks` store：`{key:"<host>|<块key>", host, ck, hash, rows, fm, at, bytes, gz, payload}`；`meta` store 存每源指纹表 `{fm, rev, windowDays, spillDays, chunks:{块key:hash}}`
  - 对外只有 `SSD.sync = {pull, assemble, refresh, stats, clearHost, clearAll, capBytes, enforceCap}`，不碰 DOM
  - `assemble()` 负责两块最容易错的事：块内 `tags` 下标**重映射**到全局 `tagDict`；`perfIndex` 按 id 合并去重；场景按 `release_date` 倒序
  - 拉取按体积分批（单次 ≤4MB），慢网不至于一次传 20MB
- **容量上限不再写死 32MB**：`capBytes()` 取 `navigator.storage.estimate()` 配额的一半，下限 96MB、上限 512MB；超线从最旧的块删到 85% 线下（删掉的那块下次 pull 只补它）。原 `IDB_CAP_BYTES=32MB` 的毛病是「一条记录 = 一个源的全部场景」，一淘汰就是整源丢；按块存之后这个粒度问题不存在了。gzip 保留（1MB 文本压到约 0.25MB，代价只有一次几十毫秒的压缩）。
- 失败：单块失败保留旧块 + 页头 chip「N 块未更新」；整轮失败降级到旧镜像 + 重试按钮
- **离线实测**：`node stash-testkit/test_sync_js.mjs`（内存版 IndexedDB + 假 `runPluginOp`，真读测试站 javstash 的 6 个块）15 条断言全过：首次全 changed、条数=行数、日期倒序、标签重映射、二次 reused 不取块、服务端删块 → removed、force 重拉、cap 按配额算、stats 记账

---

## 3. 前端：`discover.js` 改造

- 数据入口改为 `readSyncScenes()`（镜像优先，冷启动才触发取数），删掉自算水位、自写整份 payload 的路径
- 删「增量模式」开关（UI 项 + prefs 键 + yml 默认值都不留）
- 保留唯一入口：`SSD.dp.syncRebuild()`（= 清镜像 + `sync_fetch full` + 重拼）；设置页按钮接在它上面
- 去掉 `CACHE_DETAILS_CHARS` 截断（常量已删除）；卡片仍是 2 行截断（CSS 层，不动数据）
- 统计 / 未读口径不动（`statItems` 与 `notifyPreviewScenes` 保持原样）

**落地口径（2026-12-11，已改 `discover.js`）**

- `refreshDiscover` 不再调 `fetchNewScenesForPerformers`：改成 `ensureServerScenes()`（GraphQL 源 → py `sync_fetch incr`；TPDB → 前端 REST 取完 `sync_put full`）→ `readSyncScenes()` 拼装
- `getDiscoverData` 先读镜像出图（毫秒级），后台 `bgRefresh` 再补增量；10 分钟内的重复刷新由 `syncFreshEnough()` 掐掉，避免每次进页都打源站
- **性别偏好改位置**：原先是在查询输入里摘演员（省请求），取数挪到 py 后只能渲染前过滤 —— `hydrateSyncScenes()` 里「全片演员都不在允许档位就整条不收」，未知性别照留
- 刷新按钮（`refreshAll`）除了清旧缓存，也 `sync.clearHost()`；「初始化插件」额外 `sync.clearAll()`
- 注入链路：`injectDiscoverScript()` 里先插 `sync.js` 再插 `discover.js`（sync 依赖 `window.SSD`，必须先于 discover）
- 调试入口：`SSD.dp.syncInfo()`（块数/行数/占用）、`SSD.dp.syncRebuild()`（重建镜像）
- **未验**：真浏览器里的首屏表现（冷启动触发 `sync_fetch`、热启动直读镜像、性别偏好过滤、TPDB 走 `sync_put`）——需要打开发现页看控制台

**首轮实测（用户，2026-12-11 晚）**

- 通过：块数不变且 `lastSync` 很新；详情弹窗简介是完整版（不再是 400 字）；没有不该出现的片漏进来
- 通过：首次冷启动后点「工作室新发布」主刷新按钮，工作室有数据
- 待修（已修）：管理页 tab 显示「场景 · 1」，列表却是「还没有忽略任何场景」

**忽略名单不同源（2026-12-11 修，`98ad041`）**

- 现象：tab 计数来自本地 id 集（`dpIgnore.count()`），列表来自服务端 `meta_query`；服务端 `plugin-data/stashDiscover/` 下**没有 `meta-ignore.json`**，于是「本机 1 条 / 服务端 0 条」
- 根因：`ignoreSyncShared()` 里「服务端为空」这一支只推迁移期快照 `_ignLegacy`，**本地 v3 id 集里已有的记录永远不会补推**（更早一次 `meta_merge` 失败或被清掉就永久错位）。不是本轮改动引入的，但被这轮验收撞出来
- 修法（三条，都不改计数来源）：
  1. 服务端为空且本地 id 集非空 → `ignoreReconcilePush()` 补推（幂等，只补不删）
  2. 快照尽量补全：`ignSnapshotsFromMirror()` 按 `"<endpoint>:<id>"` 拆出 host，从增量镜像 `sync.assemble()` 找回 title/code/封面/工作室/演员名；取不到就推最小记录 `{at}`（管理页显示占位，但「已忽略」判定与跨设备同步不受影响）
  3. 进管理页时 `dpIgnore.reconcile()` 跑一次对账（`meta_query idsOnly` 与本地 id 集做差集），空态再加兜底：「本机有 N 条记录还没同步到服务器」+「补推」按钮
- 快照里 `details` 不补 —— 忽略记录本来就不带简介，管理页也不用它

**工作室 tab 的冷启动（定性：预期，不是 bug；2026-12-12 已接镜像，口径见 §12）**

- 当时 `getStudioData()` 走老路径（`cacheReadAsync(host,"studios")` + `fetchStudioScenes` 直连 GraphQL），没接镜像。镜像里只有「关注演员」的片，工作室的新片未必带关注演员，所以**不能**用演员镜像替代它 —— 这一点没变，变的是另立了一份工作室维度镜像
- 现在：首建那份镜像走一次 `sync_fetch scope=studios`（收藏工作室数量 × 窗口，测试站 4 个 id 约 3s），建好后打开只读本地块；老路径降级为「源不适用（TPDB）/ 取数失败」的回落
- 冷启动那句「按了主刷新才出数据」仍然只在这种情况下出现：首次建库 + 源站慢

---

## 4. 角标轮询（`stashDiscover.js`）

- 现状是自己发增量查询；改后：`chunk_get` 只拿 catalog 的 `generatedAt` 与最新块 hash，不变即停
- 保留 6h 节流（`DP_POLL_MIN_MS`）、失败不写状态
- 服务端没有 catalog（刚装 / 从未 sync）→ 先触发一次 `sync_incr` 再判

**落地口径（2026-12-11，已改并通过 8 组实测）**

角标 = 「镜像窗口内的未读」，与服务端镜像同源。三步，失败一次都不写状态：

1. 读 catalog（约 1KB）。没有 catalog / `generatedAt` 超过 6h / `windowDays` 与发现页 `recentDays` 不一致 → 先 `sync_fetch incr`，再读 catalog
2. `catalog.rev` 与上次算角标时一致（且 `syncHost` 相同）→ 服务端镜像没动过，**连块都不拉**，角标原样保留
3. rev 变了 → `chunk_get keys=[全部块]`（窗口内约 1MB），本地按同口径数一遍（`dpCountUnread`）

顺带删掉的东西：本地水位（`watermark`）、本地场景镜像上限（`DP_POLL_MIRROR_MAX` 只管旧路径）、per-performer 分批查询。**旧路径保留**，仅 TPDB 走（py 的 `queryScenes` 恒 null，只能前端 REST）。

口径版本 `DP_UNREAD_V` 与 discover.js `emitUnread` 写的 `v` 一起升到 **3**（计数来源从「自己发查询」换成「读镜像」，旧数字不可比）。

**踩到的两个真 bug（都已修）**

1. `catalog.generatedAt` 是**秒**级时间戳，前端按毫秒比 → 永远判过期，每轮都打 `sync_fetch`。修法：`genAt < 1e11` 时 ×1000
2. 切源后角标会沿用错数字：切到 TPDB（旧路径）算出 0，切回 GraphQL 源时 `rev` 相同 → 命中「不变即停」直接沿用 0。修法：旧路径与「关注内无该源演员」两条早退都把 `syncRev` 写成 `-1`，强制下轮重算

**实测矩阵（测试站 v0.32.0，真实浏览器 + CDP 探针 `stash-testkit/cdp_poll_probe.js`，源 javstash.org）**

| # | 场景 | 操作 | 结果 |
|---|---|---|---|
| 1 | 首次 / 无 catalog | 移走 `sync/javstash.org` | `chunk_get`(空) → `sync_fetch` → `chunk_get` → 全部块 → 角标 4 ✓ |
| 2 | rev 未变 | 紧接着再跑一轮 | 只有 `meta_get`(关注名单) + `chunk_get`(catalog)，**0 块请求**，619ms，角标与时间戳都不动 ✓ |
| 3 | 镜像过期 | catalog `generatedAt` 改到 7h 前 | `sync_fetch`(rev 11→12) → 全部块 → 重算 4，7.0s ✓ |
| 4 | rev 变了但镜像新鲜 | 外部跑 `sync_fetch incr`（rev 12→13） | 只 `chunk_get`(catalog)+`chunk_get`(块)，**不** sync_fetch，979ms ✓ |
| 5 | 切到 TPDB | `prefs.source=https://theporndb.net/graphql` | 旧路径兜底：无该源关注演员 → 角标 0，`syncRev=-1` ✓ |
| 6 | 切回 GraphQL 源 | 恢复 prefs | rev 相同但 `syncRev=-1` → 重算，恢复 4 ✓（这条就是 bug 2） |
| 7 | catalog 损坏 | 写入 `{ broken` | `sync_fetch` 失败 → 走 catch，角标与状态**都不动** ✓ |
| 8 | 恢复后再跑 | 还原 catalog | 回到「只读 catalog」✓ |

**探针沉淀**：`stash-testkit/cdp_poll_probe.js`（把 `pollFollowed(true)` 包成可读结果的全局，`cdp.py` 不 await promise，所以写 `window.__pollProbe` 再取）；`stash-testkit/probe_sync_chunks_shape.py`（校验 catalog/块的字段形状，10 条断言全过）。

---

## 5. 迁移

- 首次启动：旧 IDB 缓存不迁移，直接 `sync_full` 建镜像，页头提示一次「正在建立本地镜像」
- 清理旧缓存族键（`CACHE_KEY_VER` 升档即 miss，再统一删）
- 旧 prefs 里若有增量开关的残留键，删除并留迁移注记

**落地口径（2026-12-11）**

- **退役家族清扫** `sweepRetiredCaches()`：只点名 `newScenes` 一族（最新页改读镜像后没人写它了），localStorage 与 IndexedDB 两处都删。挂在 `purgeOldCacheVersions()` 里，每次进发现页跑一次。
  - 为什么不直接升 `CACHE_KEY_VER`：那会把 `coAvatar`（演员头像）一起判成孤儿，整份头像要重拉，代价远大于清 `newScenes`
- **一次性提示** `mirrorHintOnce(host, rows)`：`readSyncScenes()` 返回 `cold: true`（本地没镜像、这一轮整份建起来）时弹一次 toast「本地镜像已建立：N 个场景 · 之后打开只补变化的部分」，键 `SSD:dp:mirrorHint.v1` 按 host 记，只提示一次
- **设置页入口**：设置视图新增「本地镜像」卡 —— 左侧显示 `N 块 · M 条 · X MB`（读 `SSD.dp.syncInfo()`，按当前查询源取 host），右侧「重建本源缓存」按钮走 `SSD.dp.syncRebuild()`（清本地镜像 → `sync_fetch full` → 重拼），期间按钮显示「重建中…」并禁用
- **没有需要删的 prefs 残留**：增量开关只存在于讨论稿，从未进过 yml/prefs（`grep 增量模式|incrementalMode|incrMode` 只有注释命中）

**实测（测试站）**

- 设置页镜像卡显示 `4 块 · 354 条 · 0.3 MB`（当时本地只有 4 块）→ 点「重建本源缓存」→ 35s 后变 `6 块 · 442 条 · 0.4 MB`，按钮文案恢复 ✓
- 顺带确认：`syncInfo()` 的块数是**本地** IndexedDB 的，和服务端 catalog 的块数可以短期不一致（服务端补了块、本地还没拉），进一次最新页就对齐

---

## 6. 验收（每条都要能一句话判对错）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 首次安装 | 一次 `sync_full`，catalog 约 6 块 + 1 个预告块 |
| 2 | 6h 内二次打开 | 0 次 stash-box 请求，只有 1 次 `chunk_get`(catalog) |
| 3 | 新增 1 条场景 | **只有本周块** hash 变，其余块 mtime 不变 |
| 4 | 点「已读」 | 走 `meta_patch`，**块 hash 不变**（核心断言） |
| 5 | 点「忽略」 | 走 `meta_merge`，**块 hash 不变** |
| 6 | 「预告也计入统计」开/关 | 统计数字变，块 hash 不变，水位不变 |
| 7 | 窗口 30→90 / 90→30 | 前者 `sync_full`，后者本地裁剪、0 请求 |
| 8 | 清浏览器数据 | `sync_full` 重建；**弹窗简介完整**（400 字问题消失） |
| 9 | 断网打开 | 用旧镜像 + chip 提示，不清数据 |
| 10 | 索引重装插件 | `plugin-data/` 与插件目录无关，天然幸存（另测一次 rc 装/删） |
| 11 | 4000 演员库（线上 192.168.3.190） | 记录 `sync_incr` 的耗时与字节，对比现状冷刷 |

**实测结果（2026-12-11，测试站 v0.32.0 + 真实浏览器，源 javstash.org）**

| # | 结果 | 证据 |
|---|---|---|
| 1 | ✓ | 建出 6 块（W46~W50 + preview），`catalog.rev=1`，354 行 |
| 2 | ✓ | 见 §4 矩阵 #2：只有 `meta_get` + `chunk_get`(catalog)，619ms |
| 3 | ✓（py 层） | `test_sync_chunks.py` [7]「full 是替换：没出现的块下线」+ [3] 增量只动命中块 |
| 4 | ✓ | 点开卡片写已读后 catalog 全 6 块 hash 与 rev 不变（`ccd0e2…/39dc29…/23eb60…/9143cc…/8250d9…/b31180…`） |
| 5 | ✓ | 加一条忽略后 `meta-ignore.json` rev 2→3、catalog hash 依旧全部不变；随后删除，rev→4 |
| 6 | 未单独回归 | 统计口径没改动（`statItems`/`notifyPreviewScenes` 原样），块 hash 不变由 #4/#5 同一机制覆盖 |
| 7 | ✓ | 30→90 点刷新：`windowDays=90`、块补齐 W37~W50（15 块）、页头 1097 场景；90→30：`rev 3→4`、窗口回 30、W37~W44 被裁、页头 333 场景 |
| 8 | 部分 | 「弹窗简介完整」用户已实测通过；清站点数据后的整份重建由 #1（本机镜像目录被移走）等价覆盖 |
| 9 | 未测 | 需要 CDP 断网模拟（`cdp.py` 没有该命令），留 rc 阶段人工断网验一次 |
| 10 | 未测 | rc 装/删时一起验 |
| 11 | 未测 | 需要线上大库（用户侧） |

**#7 顺手修的一个真 bug**：`ensureServerScenes()` 原来恒用 `syncMode:"incr"` —— incr 只从水位往前退一天查，窗口从 30 天拉到 90 天时**永远补不上那 60 天历史**（表现：窗口调大、页面场景数不变）。改后先读 catalog：窗口变大或没有 catalog → `full`，否则 `incr`。同时 `hydrateSyncScenes()` 按 `base.since` 加了下界过滤，窗口调小立即生效、0 请求（服务端下一轮 incr 才裁块）。

---

## 7. 发版

- 版本 `2.10.0-rc1`，严格走 `docs/reference/rc-release.md`：tag `stashDiscover-v2.10.0-rc1`、不进索引、Pre-release
- 发版前：`node --check` 两个 js + `python -m py_compile` py + 测试站部署跑 §6 的 1/2/4/5/8
- 正式版**压住**：论坛用户要求「至少一个月别动」，等他说可以再走正式发版

---

## 8. 风险与未实测

1. **py 管线与前端管线的行为对齐是最大风险**：只要有一条不一致（过滤、上限、排序），"线上出现/消失的差异"会被当成 bug 排查很久。施工时逐条抄常量，并在测试站比对两边同一批演员的返回条数。
2. `runPluginOperation` 返回体积上限未实测：已知不截断，但没测过 1MB+ 的响应。先按「单块 ≤2MB 原始」做，必要时改 3 天切块。
3. `plugin-data/` 目录不在 Stash 备份范围内（需确认用户备份策略是否覆盖），可能要在意的是换机迁移场景。

## 9. 冒烟抓到的两个真问题（2026-12-12，rc 前修）

**事实**：部署 2.10.0-rc1 冒烟时，`catalog.json` 的 `windowDays` 从 30 变成 7，块被裁到 W48~W50+preview（4 块 354 条），发现页场景从 333 掉到 246。前端 `prefs.recentDays` 仍是 30 —— 说明是**后台轮询**那一轮把窗口缩小的。

**根因（已核对代码，非推测）**：`dpPollSyncRun()`（`stashDiscover.js` 约 14207）把「catalog.windowDays ≠ ctx.recentDays」一律当作过期，`sync_fetch incr` 时直接传 `ctx.recentDays`。只要有一台设备（或一个浏览器配置）把窗口设小，它轮询一次就把**共享的服务端镜像**裁到那个小窗口；另一台长窗设备下次打开又得 `full` 重建，来回打架。论坛大库用户正好是两个浏览器，这条一定会踩。

**修法（两处，都在 `dpPollSyncRun`）**：

1. **后台轮询完全不碰窗口**：窗口不一致不再当作过期条件，`sync_fetch` 时传 `catalog.windowDays`（无 catalog 才用发现页窗口）。不收窄（收窄会把别的设备的长窗镜像裁掉），也不加宽（加宽走 `incr` 只从水位退一天，历史补不上，会留下 `windowDays=90` 但缺块的假象）。窗口变化一律交给发现页的 `ensureServerScenes()`：变大 → `full`，变小 → `incr` 裁剪（§6#7 已实测）。
2. **角标按用户窗口过滤**：镜像可能比用户窗口宽，计数前用 `ctx.cutoff` 剔掉 `release_date < cutoff` 的片，否则短窗用户的角标会多算镜像是长窗的那部分。

**验收**：

- prefs 30、catalog 7 → 点发现页刷新：`full` 重建回 30 天，实测 `rev 7 / window 30 / 6 块`（W46~W50+preview）
- prefs 改 7、跑一次轮询：catalog **仍 `rev 7 / window 30 / 6 块`**，没有 `sync_fetch`；角标从 4 降到 1（7 天窗口内的未读）
- prefs 改 90、跑轮询：catalog 不动（窗口由发现页接管）；去发现页点刷新才 `full` 到 90

## 10.（已撤回）工作室 tab 接镜像（2026-12-12，rc1 后第一个改动）

> **2026-12-12 已撤回，看 §11**：镜像按 `studio.id` 过滤只是「库内演员子集」，不是「这个工作室窗口内有哪些片」，口径不成立。代码已回退到「收藏 id 合并分批发 `studios INCLUDES` + 12h 缓存 + SWR」。

**现状**：`getStudioData()` 走 `cacheReadAsync(host,"studios")` + `fetchStudioScenes()`，按收藏工作室 id 逐个打源站查询；镜像接了就只剩它和热门榜还在走老路。

**口径**：

- 主数据源换成镜像：`readSyncScenes(base, wantG)` → 只保留「收藏工作室」的场景（`sc.studio.id` 小写比对 `loadFavoriteStudios` 的 stash_id）。buildStudio 本身不过滤，不筛的话工作室 tab 会把镜像里所有工作室都列出来。
- 首屏毫秒级；镜像覆盖不到的（收藏工作室的新片、演员没进库 → 不在镜像里）由老路径补：老路径结果写回 `studios` 缓存，之后每次先合并缓存、只有缓存过期或点刷新才重查。
- 后台补齐只在三种情况跑：点刷新（force）、没有老缓存（首次接镜像）、镜像整份重建。跑完用「镜像 + 老结果」并集重建视图。
- 没收藏工作室：与老路径一致，空结果，不打源站。
- 撤掉 studios 族的 SWR（镜像就是那层「先出」的数据）。

**验收**：

- 工作室 tab 首次打开：不出现「先空白再刷出」的长等待，分组数与收藏工作室里近期有新片的一致
- 分组里不出现未收藏的工作室
- 后台补完再重进：不再打源站查询（时间与块数不变）

## 11. §10 撤回（2026-12-12，用户指出语义错误）

**为什么撤**：工作室 tab 的口径是「**这个工作室**在窗口期内有哪些场景」（`studios INCLUDES + date 窗`，收藏 id 合并后每 200 个一批发一次），不是「库内演员的片里、恰好属于该工作室的那些」。镜像的场景集是演员驱动的，按 `studio.id` 过滤只能得到子集 —— 收藏工作室发了片但演员没入库的那些会被吞掉，而这正是这个 tab 存在的意义。所以 §10 的「镜像先出 + 缺口后台补」在语义上不成立，已 `git revert`。

**同时纠正 §10 里一句不准确的话**：老路径不是「逐个工作室打源站」，是收藏 id 合并后按 `PERFORMER_BATCH=200` 切批，每批发一次 `studios INCLUDES` 查询并翻页。

**真要让它吃到镜像，只有一条正路**（**已落地，见 §12**，`013f525`）：服务端再建一份「工作室维度」的镜像 —— py 读本地收藏工作室的 stash_ids，按同样的 ISO 周切块落到 `sync/<host>/studios/`，前端按块同步。这样既是源站口径（不是演员子集），又能像最新页那样只补变化块。成本：py 多一种取数模式 + 一份独立 catalog/chunk 目录 + 前端一条读取路径。

## 12. 施工清单：工作室维度镜像（2026-12-12）

**目标口径**：工作室 tab 的数据改由「服务端按收藏工作室查出来的窗口内场景」分块供给，前端按块同步，首屏本地拼块。语义与老路径完全一致（`studios INCLUDES + date 窗`），只是把结果落盘成镜像。

**存储布局**：`plugin-data/stashDiscover/sync/<host>/` 是演员维度（不动）；新增 `sync/<host>/studios/`，同结构 `catalog.json + chunk-YYYY-Www.json + chunk-preview.json`。

**§12.1 py（stashDiscover.py）**

1. `_scope_dir(host, scope)`：`studios` → `sync/<host>/studios`，其余回原目录
2. `_ingest(..., scope="perf", extra=None)`：目录按 scope 取；catalog 增 `scope`，`extra` 合入（studios 传 `favSig`/`favCount`）
3. `do_sync_put` / `do_chunk_get`：读 `scope` 参数
4. `do_sync_fetch`：读 `scope`；`studios` 时用 `findStudios(favorite:true)` 取各源收藏 id 替代演员 id，`_box_scenes(kind="studios")` 发 `studios INCLUDES`；水位取 scope 自己的 catalog；无收藏 → `skipped[reason=no-favorite-studios]`
5. `favSig`：排序后小写 stash_id 拼串的 FNV-1a 32 位（8 位 hex），前端同算法
6. TPDB 照旧 `frontend-only`（queryScenes null）

**§12.2 前端同步层（sync.js）**

7. `scope` 贯穿 `pull/assemble/refresh/lastSync/clearHost/stats`：存储键用 `<host>#studios`，`chunk_get` 带上 `scope`
8. `metaPut` 记 `scope`/`favSig`

**§12.3 发现页（discover.js）**

9. `ensureStudioMirror(base, favSig, favCount)`：读 catalog → 需要时 `sync_fetch scope=studios`（无 catalog / 窗口变大 / favSig 变 → `full`；仅过期 → `incr`）→ 重读 catalog
10. `readStudioScenes(base, wantG)`：`SSD.sync.refresh(host,{scope:"studios"})` 拼块 + `hydrateSyncScenes`
11. `getStudioData`：TPDB 走老路径；其余走镜像（再按收藏 id 兜一层过滤，防未收藏的残留）→ `buildStudio(..., "mirror")`；镜像不可用/空时回落老路径
12. 刷新按钮（force）：先 `ensureStudioMirror` 强制 `full` 再读；12h 的 studios 缓存族不再写入（老路径只在回落时用）

**验收**：测试站 javstash.org

- 首次打开工作室 tab：`sync_fetch scope=studios` 建 `studios/` 目录，分组与老路径一致（S1 No.1 Style 39 / 本中 8 / Prestige 6）
- 再打开：0 次 `sync_fetch`，只有 `chunk_get`（catalog）+ 变化块
- 收藏里加/删一个工作室：`favSig` 变 → 自动 `full`，分组跟着变
- 清浏览器镜像：整份重建，分组不变

### §12 实测（2026-12-12，测试站 javstash.org，收藏 4 个工作室 id）

| # | 场景 | 结果 |
|---|------|------|
| 1 | 首次（`scope=studios`，无目录） | `sync_fetch/studios(full)` 建 `sync/javstash.org/studios/`：5 块（W47/W48/W49/W50/preview）、99 条，catalog `favSig=e4d897dd` `favCount=4` |
| 2 | 首次渲染 | 分组 S1 No.1 Style 39 / 本中 8 / Prestige 6，与撤回前那张截图逐项一致；`allItems` 97（含预告） |
| 3 | 二次打开（非 force） | 0 次 `sync_fetch`，只有 `chunk_get/studios`；635ms |
| 4 | 窗口 30→60 | `sync_fetch/studios(full)`（`catDays 30 ≠ 60`），拉 5 块，150 条，分组 77/15/14 |
| 5 | 窗口 60→30 | `full` 收窄，97 条、39/8/6 复原 |
| 6 | catalog 做旧 7h | `sync_fetch/studios(incr)`，rev+1，条数不变（无新数据 → 0 写入） |
| 7 | 伪造 `favSig` | `full`，rev+1，py 写回正确 `e4d897dd` |
| 8 | 清浏览器镜像后重开 | 0 次 `sync_fetch`，5 块全量拉（`chunk_get` 带 keys），982ms，97 条一致 |
| 9 | 语义核对（`probe_studio_scope.py`） | 99 条中 **47 条**「演员全部不在库内」—— 只能来自工作室口径，演员维度镜像里不存在（撤回那次修复会把这些吞掉） |
| 10 | 三套测试 | `test_sync_chunks.py` / `test_sync_fetch.py` / `test_sync_js.mjs` 全 PASS；`probe_sync_chunks_shape.py` PASS |

### §12 补充实测（同日，改完后回归）

| # | 场景 | 结果 |
|---|------|------|
| 11 | 最新页 + 角标（sync.js 加了 scope 之后） | `getDiscoverData()` 只有 `chunk_get/perf`（0 次 `sync_fetch`），最新 193 / 预告 116；`pollFollowed(true)` 角标 4，未污染工作室命名空间 |
| 12 | 模拟源站故障（`sync_fetch`/`sync_put` 全部 reject） | 最新页照旧从镜像出（193/116）；工作室 tab 强制刷新时 `ensureStudioMirror` 判不可用 → 回落老路径，仍得 39/8/6、97 条，不空白不报错 |

**注意**：`_fav_sig` 的拼串分隔符是 `|`，前端 `favSigOf` 必须逐字一致（已按此实现）；块内 `performers` 是源站演员 id，和库内演员 id 不是一套，比对必须走「库内演员在该源的 stash_id」（第 9 条第一次算错就栽在这上面）。

**仍未做（都不是本功能的缺口）**

- 一级页面（Stash 的单个工作室页）那个「发现」tab 走的是 `stashDiscover.js` 自己那套按需查询，与本镜像无关；发现页里的工作室**钻取是本地渲染**，本来就跟数据源无关（§12 早先那句「钻取详情页仍走老路径」说得不准，已改）
- 镜像的 IDB 淘汰（`enforceCap`）不分口径，会从最旧的块开始删；被删的块下次 `pull` 自动补回，只是首屏少一周

## 13. 施工清单：TPDB 改由 py 走 REST 落盘（2026-12-12）

背景：TPDB 的 GraphQL `queryScenes` 恒 null、`date` 只收 String，此前一直是「前端 REST 取 → `sync_put` 落盘」。本轮改由 py 直接打 TPDB 自家 REST，两个口径都进服务端镜像。

**py 侧**

1. 常量：`TPDB_REST_BASE`、`TPDB_PER_PAGE=25`（源站上限就是 25）、`TPDB_MAX_PAGES=80`、`TPDB_MAX_ROWS=400`（每个查询单元只留最新 N 条）、`TPDB_REST_TIMEOUT=25`、`TPDB_REST_GAP=0.4`、`TPDB_REST_BATCH=20`
2. `_tpdb_api`：GET，鉴权是 **`Authorization: Bearer <key>`**（不是 stash-box 的 `ApiKey`）；404 → `None`，401/403 抛「TPDB 鉴权失败」，5xx/网络重试 3 次
3. `_tpdb_int_id`：站点走 `/sites/{uuid}` 取 `id`；演员走 `/performers/{uuid}` 取 `_id`，`is_parent is False` 返回 `None`（站点级记录不能当演员查）
4. `_tpdb_scene`：REST → 与 stash-box GraphQL 同形状；封面顺序 `background→poster→image→background_back→back_image→poster_image`
5. `_tpdb_gender` 与前端 `tpdbGender()` 同映射
6. `_tpdb_scenes`：站点单查 `/scenes?site_id=<int>&site_operation=Site%2FParent`；演员走 `performers[<int>]=x` 的 OR 批量（每 20 个一批）；统一 `&per_page=25&orderBy=recently_released&date=<since>&date_operation=%3E&page=N`
7. 父站点返回的是子站点场景 → 把 `studio.id` 改写成被查工作室 uuid（对应前端 `tpdbStudioStamp`），`studio.name` 保持源站子站点名
8. 每个查询单元超 `TPDB_MAX_ROWS` 只留最新 400 条，并在 `catalog` 记 `truncated: true`
9. `do_sync_fetch` 的 `is_tpdb` 分支：不再进 `skipped(frontend-only)`；取数失败整轮作废（不写半份）；结果行带 `via: "rest"`、`skippedIds`、`truncated`

**前端**

10. 老路径抽成 `frontendPutTpdb(base, days)`，只当回落用；`ensureServerScenes` 改为先 `sync_fetch`，`src` 不存在 / `!src.ok` / 抛错 且 `isTpdbHost(host)` 才回落（非 TPDB 照旧抛错）
11. `getStudioData` 删掉 `if (isTpdbHost(host)) return legacy();`，TPDB 也走 `ensureStudioMirror` + `readStudioMirror`，`usable=false` 才回落
12. `loadFavoriteStudios` 的 memo 改成**按 endpoint 分桶**（旧代码只存一份，切源后复用上一个源的收藏 → 字典全 miss）

### §13 实测（2026-12-12，测试站 theporndb.net，收藏 5 个带 uuid 的工作室）

| # | 场景 | 结果 |
|---|------|------|
| 1 | py 工作室维度 `full` | 413 条 / 34 秒 / 无 oversized；块 W47 2 / W48 1 / W49 9 / W50 401（615760 字节）；`catalog` `{favCount:5, favSig:d2831f14, truncated:true}` |
| 2 | py 演员维度 `full` | 16 条 / 15 秒；`skippedIds` 2 个（站点级 performer 记录被跳过） |
| 3 | 页量探针 `probe_tpdb_rest.py` | Adult Candy Store 0 / FALENO GROUP 0 / Faleno Star 0 / **ManyVids 10000（400 页）** / Manyvids: Lizzy Maestro 14 |
| 4 | 浏览器最新页（`force`） | ops `chunk_get → sync_fetch → chunk_get/perf`；最新 3 / latestFull 15 / latestList 7 / 预告 0，`fromCache: network` |
| 5 | 浏览器工作室 tab | 分组 **ManyVids 355 / Manyvids: Lizzy Maestro 13**，注「已按性别偏好隐藏 45 部」；其余 3 个收藏工作室窗口内确实 0 条（第 3 条探针同结论，不是丢数据） |
| 6 | 首测暴露的分组名异常 | 显示 `Manyvids: lalunalewd:355`（子站点名）而非 `ManyVids`：`_memo.studios` 只有一份，切源后复用 javstash 那份收藏，`studioByStashId` 全 miss。改成按 endpoint 分桶后名字 / `localId` / 封面全部回来 |
| 7 | 模拟 `sync_fetch` 全 reject | 最新页回落 `frontendPutTpdb`（前端 REST + `sync_put`），读数 3/15/7 与正常一致；工作室 tab 回落老路径得 80 条（前端分页上限，比镜像 368 少，属降级预期） |

**仍受限（已知取舍）**

- ManyVids 单站点一个月 1 万条：现状是「每个查询单元只留最新 400 条 + `truncated:true`」，不追求全量
- 单块超 2MB 的自动切分仍未实现（本轮靠 `TPDB_MAX_ROWS` 规避，W50 最大块 601KB）
- 「从索引源安装 rc」全流程要人在 Stash UI 里点，未自动化；4000 演员大库耗时需线上库

## 14. 施工清单：单块超 2MB 的通用自动切分（2026-12-12）

此前 `_ingest` 碰到超限只把 key 塞进 `oversized` 数组，块照写 —— 等于没有保护。现在做成所有源、两个口径共用的规则（不针对 TPDB 特判）。

**切分梯度（键只由「日期 + id 哈希」决定，不看体积，所以增量落点稳定）**

1. 默认按 ISO 周：`2026-W50`（不变）
2. 整周 > 2MB → 按天拆：`2026-W50#1210`（`#` + 月日）
3. 单天仍 > 2MB → 按 id 哈希固定 4 桶：`2026-W50#1210-2`（`-` + 桶号 0..3）
4. 4 桶后仍 > 2MB → 照写，只把该分片记进 `oversized`（这种情况说明单日过万条，属于该治源站口径而不是继续拆）
5. 预告块同一套规则：`preview` → `preview#1224` → `preview#1224-1`

**增量语义（以「周」为单位重建，不按块合并）**

6. `incr` 时先读旧该周所有分片（`== week` 或 `startswith(week + "#")`），按 `id` 合并新场景，再整体重切
7. 重切后没再出现的分片（例如周块从「按天 3 片」缩回「整周 1 片」）整块下线，写进 `dropped`
8. 分片 hash 与旧 `catalog` 一致就不重写（沿用既有 skip 逻辑）
9. 键名宽度固定（`%04d-W%02d`），前缀判定不会把 `2026-W5x` 和 `2026-W50` 搞混

**其它**

10. `_merge_chunk` 不再用于「周」这一层（重建取代它）；`preview` 仍走整块重取
11. 前端零改动：块 key 对 `sync.js` 是不透明字符串，`assemble` 按 key 字符串排序，`#`/`-` 后缀仍与所属周相邻
12. 窗口剪枝（`window + spill`）照旧按每片的 `maxDate` 判，切片不会让老日期躲过剪枝

**验收**

- 合成 2000 条同周大 `details` 场景 → 整周自动拆成按天分片，`catalog` 里出现 `#MMDD`
- 单天再加量到 4 桶仍超 → 出现 `#MMDD-0..3`
- `incr` 往已拆分的周里加一条 → 只有该天（或该桶）分片变化，其它分片 hash 不动
- 数据缩回（改回少量场景跑 `full`）→ 分片收回整周块，旧 `#` 分片文件删除
- 剪枝：切片里最老的那天超出窗口 → 该分片被 prune，同周其它分片保留

### §14 实测（2026-12-12，测试站，合成数据，`test_sync_chunks.py` 第 9–13 节）

| # | 场景 | 结果 |
|---|------|------|
| 1 | 整周 960 条（每天 480，`details` 800 字） | 整周 > 2MB → 自动切成 `2026-W50#1209` / `#1210` 两片，各 480 行，无 `oversized`，原整周块消失 |
| 2 | `incr` 往已拆分的周加 1 条（12-10） | 只写 `#1210`（481 行），`#1209` 进 `skipped`，没有多出分片 |
| 3 | 数据缩回 2 条跑 `full` | 收回整周块 `2026-W50`，两片进 `dropped`，文件确实删除（`chunk_get` 报 `missing`） |
| 4 | 单天 900 条（≈2.4MB） | 出现 `#1210-0..3` 四个桶，行数 224/235/217/224 合计 900；键只由 id 哈希决定 |
| 5 | `windowDays=1 spillDays=0` 重放同批 | 4 个桶各按自己 `maxDate` 被 prune，`catalog.chunks` 空 |
| 6 | 全量回归 | 第 1–8 节原有用例全 PASS（3 块结构 / incr 幂等 / missing / full 替换 / 窗口剪枝） |

**顺手修掉的判参 bug**：`_arg_int` 的 `int(raw or default)` 会把显式 `0` 当缺省（`spillDays=0` 变成 7），第 5 条一开始因此不 prune。现在只有 `None`/空串才落默认。

## 15. TPDB REST 限速实测（2026-12-12）

「据说限速已经取消了」这句在本机实测成立，但要看是哪种限速：

| 路径 | 请求量 | 状态码 | 延迟 |
|------|--------|--------|------|
| `/scenes?site_id=5995…`（Adult Candy Store，total 0） | 40 个连打、零间隔 | **40/40 200**，无 429、无 `Retry-After` | min 1164ms / 中位 1227ms / max 1341ms，总 49.2s |
| `/scenes?site_id=5502…`（ManyVids，total 10000） | 20 个连打、零间隔 | **20/20 200** | min 1308ms / 中位 1377ms / max 1497ms，总 27.6s |

结论：

1. 至少这两条 `/scenes` 路径在 40 次连打下没有 429，**应用层限速确实不再挡人**；页长 25、翻 40 页的预算约为 50 秒（串行）。
2. 真正的瓶颈是**单请求延迟**（国内直连 1.2–1.4s），不是配额。`TPDB_REST_GAP=0.4` 在这种延迟下只多花约 30% 时间，留着当保险问题不大；若想提速，把 gap 降到 0.1 或加大并发批，比改页长有效。
3. 尚未验证的：更高并发（≥8 路同时打）会不会触发 Cloudflare 侧的节流；日常 400 条上限对应的 40 页串行压力远没到这一步。

**页长上限没变**（同日实测）：`per_page=25` → 200 返回 25 条；`50 / 100 / 200 / 500` 全部 422，正文都是 `The per page field must not be greater than 25.`。所以前端那套「422 学页长」的自动学习口径仍然有效、学到的值恒为 25；限速取消省的是「被 429 拒掉的时间」，不是「页长能放大」。py 侧 `TPDB_PER_PAGE=25` 与此一致，不需要动。

## 16. 施工清单：离线与源站故障时的取数闸门（2026-12-12）

用户口径：**Stash 侧连不上时一律不发查询**（可能只是想翻本地镜像）；**源站连不上时走「后台更新失败」路径，不清缓存、不把首屏顶成错误页**。现状只做到一半：首屏本来就走镜像，但「刷新」按钮（force）会把 `sync_fetch` 的失败抛到页面上。

1. `sync.js` 导出 `nsKey(host, scope)`，让 `discover.js` 能直接拼出本机块命名空间
2. `discover.js` 加 `isOffline()`（`navigator.onLine === false`）：离线时取数闸门关死，只读本机块
3. 新增 `readMirrorLocal(host, scope, allowedG, since)`：纯本机 `assemble` + `hydrateSyncScenes`，不发任何 `chunk_get`／`sync_fetch`；空镜像返回 `null`（调用方决定报错还是回落）
4. `readSyncScenes`：离线直接走 `readMirrorLocal`，返回 `offline: true`
5. `refreshDiscover`：`gated` 串改成三态（`"offline"` 哨兵 / `fresh` / 走 `ensureServerScenes`）；`ensureServerScenes` 或 `readSyncScenes` 抛错时不再顶成错误页，先 `readMirrorLocal` —— 有数据返回（`fromCache: "stale"`，状态行照旧「（显示的是上次缓存）」）；一份镜像都没有才抛
6. `getStudioData`：抽 `mirror()`（本机工作室镜像 → `stale`，空则 `legacy()`）；离线直接 `mirror()`；`ensureStudioMirror` 判 `usable=false` **或直接抛**（`sync_fetch` reject 时它会把 rejection 透出去，实测就是这条没接住，才落到老路径发源站查询）都走 `mirror()`
7. **刷新按钮加闸**（实测发现的坑）：`doRefresh` 先判离线 —— `refreshAll()` 会 `sync.clearHost` 清本机镜像再重建，断网时清完补不回来，等于删掉用户唯一能看的数据。离线点刷新只 toast「已离线：暂不刷新，继续显示本机镜像」并原样留卡片；`syncRebuild`（设置页「重建本源缓存」）同样拒绝
8. 明确「不清缓存」：任何失败分支都不调用 `sync.clearHost` / `clearAll`，也不删 IDB 记录
9. 角标轮询维持现状（失败保留旧数字，7 天对账），不额外改

**验收（2026-12-12 测试站实测，全部通过）**

| 场景 | 注入方式 | 结果 |
|---|---|---|
| 离线首屏 | `Object.defineProperty(navigator,"onLine",{get:()=>false})` + 包 `SSD.runPluginOp` 计数 | `getDiscoverData` / `getStudioData` 全程 **0 次** RPC（`ops: []`），发现页出 193 条镜像 |
| 离线 force 刷新 | 同上 + `getDiscoverData({force:true})` | 仍是 0 次 RPC，`fromCache:"stale"`、193 条（哨兵分支生效） |
| 离线点页面刷新按钮 | 同上 + 点页头「刷新」 | 卡片原样保留、页头仍「刚刚更新」、**不出现「刷新失败」**，镜像未被清（修复前实测会被清空后报「刷新失败」） |
| 离线切工作室 tab | 同上 | chips `S1 No.1 Style 39 / 本中 8 / Prestige 6` 全从本机块出，0 次 RPC、无错误框 |
| 在线 + 源站挂（发现页） | `runPluginOp` 对 `sync_fetch` 直接 reject | 首屏不报错，`stale` 回落 193 条 |
| 在线 + 源站挂（工作室） | 同上，并让 `javstash.org/graphql` 直接 reject | 修复前落到老路径后整体失败；修复后 `stale` 回落 97 条（`S1 No.1 Style / 本中 / Prestige`），**0 次源站 fetch** |
| 在线正常刷新（回归） | 真实网络 + 点刷新 | 页头「刚刚更新」、325 场景，无错误提示 |
| 完全没有镜像 + 离线 | — | 走 `failOf` 错误页（无米下锅） |

> 注意：Chrome 里没法用 raw CDP 做真断网（本机 `cdp.py` 无 `Network.emulateNetworkConditions`），所以「离线」是注入 `navigator.onLine=false` 模拟；RPC 计数与源站 fetch 拦截都是真的，能证明「一次请求都没发」。

## 17. 主刷新改成「补一次新增」（2026-12-12）

用户口径：**源站在线时点右上角主刷新，只刷新近期窗口的新增场景**；清空缓存整份重取和设置页「重建本源缓存」功能上趋同，不该是日常按钮的语义。

改动前的问题：`refreshAll()` 里 `sync.clearHost(host)` + `sync.clearHost(host, "studios")` 把本机块全删，紧接着的 `force` 拉取只能整窗重下（javstash 窗口 30 天约 0.4 MB / 11 块，TPDB 更大），而且 `SSD.sync.refresh` 有 10 分钟节流，force 之后不一定真去 pull。

1. `refreshAll`：去掉两处 `clearHost`，只保留 `cacheInvalidate(host)`（12h 场景缓存族，热门/累计热度这类不进镜像的数据集必须重取）+ `invalidateLocalMemos()` + `clearAllImgFail()`
2. `refreshDiscover`：`ensureServerScenes` 之后 `readSyncScenes(base, usedGenders, force)` —— force 时真的 pull 一次，不吃 10 分钟节流
3. `getStudioData`：镜像读改 `readStudioMirror(base, !!opts.force)`
4. `syncRebuild`（设置页「重建本源缓存」）：清完 perf **接着重建 studios 那份**。原来只补 perf，而 `clearHost` 连 studios 一起清了，工作室 tab 下次打开又跑一轮 full（等于重建两遍）
5. 离线时 `doRefresh`／`syncRebuild` 直接拒绝（§16 第 7 项），不会出现「清完补不回来」

**验收（2026-12-12 实测）**

| 检查 | 结果 |
|---|---|
| 主刷新发出的 RPC | `sync_fetch:incr`（perf）+ `sync_fetch:incr/studios`，**没有 full、没有 clearHost** |
| 块重下量 | 连点第二次刷新：`chunkKey` 拉取计数 **0**，块数/行数不变（javstash 6/438、studios 5/99） |
| 设置页「重建本源缓存」 | `sync_fetch:full` + `sync_fetch:full/studios`，回 438 条；块由前端首次进入懒加载（重建后首次开工作室 tab 才落块） |
| 该源一次都没镜像 | 仍会自动 `full`（`ensureServerScenes` 判 catalog 缺 windowDays），属于首次建立，不是主刷新常态 |

## 18. 有改动面功能回归（2026-12-12，rc3 前）

改动面：增量镜像取数（§1–§4、§12、§13）、2MB 通用切分（§14）、离线/故障闸门（§16）、主刷新语义（§17）。逐项实测：

| 面 | 检查 | 结果 |
|---|---|---|
| 七个 tab 冒烟 | 总览 / 关注 / 最新 / 热门 / 发现演员 / 工作室 / 设置 逐个点开 | 全部无错误框；关注为空是本地没有关注标记（正常空态） |
| 数据层 | `latest 102 / preview 68 / linked 124 / actorsWithNew 97 / trending items 100 / hash 榜 30 / studios 3 组 97 条` | 与改前一致 |
| 搜索 | 最新页搜「VR」 | 卡片 217 → 208，无「无结果」误报 |
| 已忽略 | 忽略一条 → 设置页「已忽略：1 部场景」→ 管理页出 1 张卡（「委员長キャラ…」水澄ゆら / 素人CLOVER / 恢复显示） | 计数与列表一致；`restoreAll` 后归零 |
| 工作室镜像 | javstash 3 组 97 条（`fromCache:"mirror"`）；TPDB 2 组 368 条 | 正常 |
| 切源 | 设置页下拉 JAVStash → TPDB → 回 JAVStash | TPDB `latest 2 / linked 9`、工作室走 REST 落盘后读镜像，前端 0 次源站查询 |
| 离线三态 | 首屏 / force / 点刷新 / 工作室 tab（§16 表） | 全 0 RPC，卡片不丢 |
| 2MB 切分 | 落盘最大块 theporndb studios `2026-W50` 601 KB；javstash `preview` 303 KB、`W48` 179 KB | 全在 2MB 线下，未触发无意义分片 |
| 三套测试 | `test_sync_chunks.py` / `test_sync_fetch.py` / `test_sync_js.mjs` | 全 PASS |

> 未测且已知：真断网（只能注入模拟）、≥8 路并发打 TPDB、从索引源安装 rc 全流程、4000 演员大库耗时。

## 19. rc3 之后的三件收尾（2026-12-12）

### 19.1 工作室详情「已达上限 400」

判据不是「条数到了 400 就写死一行」，而是**服务端说这次查询被截了才写**：

| 层 | 改动 | 位置 |
|---|---|---|
| py | `is_tpdb and truncated` 时给 catalog 写 `extra["truncated"]=True`，`_ingest(..., extra=extra)` 把键并进 catalog；每次 `_ingest` 重建 catalog，所以下一轮没截断时标记自动消失 | `stashDiscover.py` 的 `do_sync_fetch` / `_ingest` |
| js | `ensureStudioMirror` 读 catalog 得 `capped`，两个返回点（`fresh && !force` 复用、`sync_fetch` 成功）都带 `truncated`；`getStudioData` 的 mirror 分支透传；`buildStudio` 回 `studioTruncated`；`renderStudioFilter` 在底部 pager 之后、`layoutCardGrid()` 之前追加一行 `.ssd-dp-capnote` | `discover.js` |
| css | `.ssd-dp-capnote`（居中 / 12px / `var(--sx-tx3)`），放在 `.ssd-dp-subtime` 之后 | `stashDiscover.css` |

文案：`已达上限 400（只显示该工作室最近的 400 部）`。实测（TPDB 源，chip「ManyVids · 355」进详情）：页尾出现该行，数据层 `truncatedFlag:true`；同一源 `incr` 那轮 `rows:39, truncated:false`。

坑：探针里直接调 `SSD.runPluginOp({mode:"sync_fetch", host:...})` 必须传**短 host**（`theporndb.net`），传完整 endpoint（`https://theporndb.net/graphql`）会被 `host != only` 全过滤，py 报「没有找到可用的 stash-box」。

### 19.2 rc 发版口径：主索引里的 -RC 条目（包内身份不改）

用户纠正：rc 应当**另立条目**，正式版的条目一字不动。原实现是 awk 原地覆盖 `plugins/main/index.yml` 里同 id 的 version/date/path/sha，等于每个 rc 都把正式版顶掉（2.9.36 → rc1 → rc2 → rc3 三次都发生了）。

最终口径（2026-12-12 定稿，第四次也是最后一次改）：**rc 进主安装索引、另起独立条目 `<插件>-RC`，但包内身份一个字不改。**

- 索引：rc 期间 `plugins/main/index.yml` 多一条 `- id: stashDiscover-RC`，description 固定一句英文（测试分支 + **先卸正式版** + 收敛后卸载重装），不从插件 yml 同步；正式版条目与两处 README 一字不动
- 打包：`Pack zip` 与正式版完全一样，**不再改名**（中途试过的 `.github/scripts/rc_rename.py` 已删）。理由：插件 id 取 yml **文件名**（`pkg/plugin/config.go:442-445`），`name:` 只用于显示，设置 / `plugin-data` / hook / `runPluginOperation` 全按 id 记账；安装器也不读 zip 内 yml（`pkg/pkg/manager.go:304-339`）。所以索引条目 id 可以和插件 id 不同，rc 与正式版**共用同一个 id 与同一份数据**，切换版本不迁移
- 必须先卸正式版：同 id 两目录并存时 `ReloadPlugins` 跳过后加载的那个（`pkg/plugin/plugins.go:147-151`），且 `stashDiscover/` 字典序在前 → 正式版胜出、rc 静默不生效。发行说明 body 与 `-RC` description 都写死了这句
- 收敛：正式版 release 升正式版条目 + 用 awk 整块删 `<插件>-RC` + `cat -s` 收空行
- 校验：`validate_index.py` 对 `-RC` id 跳过 README 漂移检查，其余照常；`sync_readme.py` 同时跳过 `-RC` 条目与带 `-` 的版本
- 已清理的中间产物：`stash-plugins` 的 `plugins/rc/index.yml` 与 `scripts/rc_index.py`、`validate_index.py` 里的「rc 目录」分支、`validate-index.yml` 的 rc 路径、本仓库的 `.github/scripts/rc_rename.py`

本地模拟（Python 逐条复刻 workflow 的两段 awk，在临时副本上跑，不碰仓库）：rc 追加 → 26 条、无重复 id、validate OK；再次 upsert → 仍 1 条 `-RC`；正式版升版 + 删 `-RC` → 回 25 条、validate OK、无多余空行；`sync_readme.parse_index` 只看到正式版 `2.9.36`、看不到 `-RC`。

**未实测**：「同 id 两目录只加载一个、正式版胜出」是读源码得出的；rc4 上线后先不卸正式版装一次，看 stderr 那行 `plugin ID already exists`、插件列表版本号不变即可证实（`reference/rc-release.md` §7）。
### 19.3 文档口径同步

- `changelog.md` 补 rc1 / rc2 / rc3 / 未发版增量四行
- `reference/rc-release.md` 按「主索引里的 `<插件>-RC` 独立条目」整篇重写；`AGENTS.md` 发版节的 rc 段同步
- `spec.md` 的 2.9 版留档到 `docs/archive/stashdiscover/spec-2.9.36.md`（备查），现行版补增量镜像一节
- 已完成的 12-10/12-11 三份施工清单归档到 `docs/archive/stashdiscover/`






