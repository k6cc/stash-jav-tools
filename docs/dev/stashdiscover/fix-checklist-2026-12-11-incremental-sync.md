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

---

## 1. py 侧：重建取数管线（工作量最大，先做这件）

### 1.1 与前端口径逐条对齐（凭印象写必错）

- 关注演员 / 工作室的取数范围：对齐 `discover.js` 的 `loadLinkedPerformers` 与工作室管线
- 过滤链四项：已拥有（code / stash_id 匹配）、已忽略、code 去重、每人上限
- 分批：`200` id/批；并发 `batchConcurrency(total)`（>20 批降为 2，否则 3）
- 分页：`per_page 500`、`page 1..20`、count 制终止、源偷降 `per_page` 时的硬上限
- 超时：普通 20s / heavy 35s，**失败不重试**
- 字段：与 `BOX_SCENE_FIELDS` 同一份；继续去掉演员头像（体积大头）

### 1.2 落盘

- `plugin-data/stashDiscover/chunk-<ISO周>.json`：`{key,minDate,maxDate,rows,hash,perfIndex,tagDict,scenes[]}`
- slim 结构与前端一致（演员字典 + 标签词典 + **完整 details** + 最多 3 张图）
- `catalog.json`：`{ver,fmt,windowDays,spillDays,sourceHost,generatedAt,chunks:[{key,hash,rows,bytes,minDate,maxDate}]}`
- 写入一律 tmp + fsync + replace（沿用 `meta_save` 的做法，防半截文件）

### 1.3 分块

- ISO 周（周一 00:00 起）；窗口 30 天 + 7 天余量 = 保留 37 天，约 6 块
- **预告单独一块**（`release_date > 今天`），每次整块重取（未来日期会变）
- `hash` = 对 `scenes` 的规范化 JSON（键序固定、无多余空白）取 sha256 前 16 位
- 单块目标 ≤2MB 原始；某周超过就按 3 天切一刀（切法写进 key，别改全局规则）

### 1.4 增量

- 起点 = 各块 `maxDate` 的最大值，且必须 ≤ 今天（**预告绝不进水位**）
- 只重算变化块的 hash 与文件；未变块**不重写**（mtime 不变，便于排查）

### 1.5 任务接口（`runPluginOperation` 的 `mode`）

| mode | args | 行为 |
|---|---|---|
| `sync_incr` | — | 只取水位之后，写回变化块 + catalog |
| `sync_full` | — | 整窗重取，重建全部块 |
| `chunk_get` | `keys?` | 不带 keys 只回 catalog；带 keys 回这些块的完整内容 |

失败：不写 catalog、保留旧文件，走 `emit_error`。

---

## 2. 前端：新增 `sync.js`

- 加载方式沿用 `injectDiscoverScript()`（`stashDiscover.js:14546`），**不新增 yml 条目**
- 流程：
  1. `chunk_get`（无 keys）→ catalog
  2. 与 IDB 里的块指纹表比对
  3. 只对变化块 `chunk_get(keys)` → 解析 → 写 IDB
  4. `fmt / windowDays / sourceHost` 不符 → 转 `sync_full`
- IDB：`cache` store 改成按块存（`<host>:chunk:<key>`），新增 `meta` store 存 `catalogSnapshot + chunkHashes`；`CACHE_FMT` 升档，旧条目自然 miss
- 失败：单块失败保留旧块 + 页头 chip「N 块未更新」；整轮失败降级到旧镜像 + 重试按钮

---

## 3. 前端：`discover.js` 改造

- 数据入口改为 `SSD.sync.ensure()`，删掉自算水位、自写整份 payload 的路径
- 删「增量模式」开关（UI 项 + prefs 键 + yml 默认值都不留）
- 保留唯一入口：设置页「重建本源缓存」→ `sync_full`
- 去掉 `CACHE_DETAILS_CHARS` 截断；卡片仍是 2 行截断（CSS 层，不动数据）
- 统计 / 未读口径不动（`statItems` 与 `notifyPreviewScenes` 保持原样）

---

## 4. 角标轮询（`stashDiscover.js`）

- 现状是自己发增量查询；改后：`chunk_get` 只拿 catalog 的 `generatedAt` 与最新块 hash，不变即停
- 保留 6h 节流（`DP_POLL_MIN_MS`）、失败不写状态
- 服务端没有 catalog（刚装 / 从未 sync）→ 先触发一次 `sync_incr` 再判

---

## 5. 迁移

- 首次启动：旧 IDB 缓存不迁移，直接 `sync_full` 建镜像，页头提示一次「正在建立本地镜像」
- 清理旧缓存族键（`CACHE_KEY_VER` 升档即 miss，再统一删）
- 旧 prefs 里若有增量开关的残留键，删除并留迁移注记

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
