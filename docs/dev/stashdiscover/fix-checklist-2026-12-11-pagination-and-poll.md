# 施工清单 · 分页口径 200/500/20 + 角标轮询减量（2026-12-11）

> 依据：`decision-2026-12-11-pagination-and-poll.md`（已定稿）。
> 范围：`stashDiscover/discover.js`、`stashDiscover/stashDiscover.js`。**不含**增量模式（另一份定稿，§12 未决）。
> 目标：三个值落地 200 / 500 / 20；工作室改分批（200/批）；角标轮询改「水位增量 + 分批 + 早停 + 预告本地重算」。

---

## 0. 施工前已核对的实际代码（2026-12-11）

| 位置 | 事实 |
|---|---|
| `discover.js:45` | `PERFORMER_BATCH = 100` |
| `discover.js:46` | `BATCH_CONCURRENCY = 3`（常量，无处可覆盖） |
| `discover.js:47` | `BOX_PAGE_SIZE = 1000` |
| `discover.js:48` | `BOX_MAX_PAGES = 50` |
| `discover.js:56` | `STUDIO_PAGE_SIZE = 100` |
| `discover.js:482-513` | `fetchScenesBatch` 只引用 `BOX_PAGE_SIZE` / `BOX_MAX_PAGES`，改常量即生效 |
| `discover.js:551-622` | `fetchNewScenesForPerformers`：TPDB 用 `SSD.TPDB_PERF_BATCH(400)`，GQL 用 `PERFORMER_BATCH`；`runWave` 用常量 `BATCH_CONCURRENCY` |
| `discover.js:649-675` | `fetchStudioScenes`：**单查询**装全部收藏工作室 id，`per_page = STUDIO_PAGE_SIZE`，页数用 `BOX_MAX_PAGES` |
| `discover.js:2042-2082` | `getStudioData.fetchFresh` 直接把全部 `ids` 交给 `fetchStudioScenes`，返回值是数组或 `null` |
| `stashDiscover.js:13925-14093` | `dpPollRun`：**单查询**装全部关注演员，`POLL_PER_PAGE=100`、`POLL_MAX_PAGES=5`，无水位、无早停、无跨天重算 |
| `stashDiscover.js:13946-13953` | 注释已把「100 条/页、5 页」定为用户口径，**per_page 不动** |

结论：tab（`TAB_MAX_PAGES`）、TPDB（`TPDB_PERF_BATCH` / `TPDB_MAX_PAGES_BATCH` / 25）与三条常量无耦合，本轮不会波及。

---

## 1. Phase A · 三个值（`discover.js`）

1. `PERFORMER_BATCH` `100 → 200`；注释写成「试运行值 + 线上库 200 id 实测十次全 200、单页 1.0–3.8s、id 列表长度近固定成本」。
2. `BOX_PAGE_SIZE` `1000 → 500`；注释保留「源不封顶 per_page；count 制终止」，补一句「500 ≈ 1.1–1.55 MB，慢网/反代安全区间」。
3. `BOX_MAX_PAGES` `50 → 20`；注释「20×500 = 1 万条/批，只兜死循环」。
4. `STUDIO_PAGE_SIZE` `100 → 500`。
5. 新增 `function batchConcurrency(total) { return total > 20 ? 2 : 3; }`，`BATCH_CONCURRENCY` 保留为默认档（3）。
6. `fetchScenesBatch` 头注释「≤100」→「≤200」；逻辑不动。

**验收**：抓三条请求的 `per_page` —— 演员批 500、工作室 500、趋势 100；演员批 id 数 200。

## 2. Phase B · 工作室分批 + 并发降档（`discover.js`）

1. 新函数 `fetchStudioScenesBatch(box, ids, since, prio)` = 现在 `fetchStudioScenes` 的函数体（含 `noteTruncated("studios")`、count 制终止、`BOX_MAX_PAGES`）。
2. `fetchStudioScenes` 改为：按 `PERFORMER_BATCH` 切批 → 与演员侧同一套 `runWave`（并发 `batchConcurrency(total)`）→ 任一批 `null` 则整体 `null` → 合并后按 `sc.id` 去重。
3. `fetchNewScenesForPerformers.runWave` 的 `w < BATCH_CONCURRENCY` 改为 `w < batchConcurrency(batches.length)`。
4. `getStudioData` 不动（接口仍是一个数组 / `null`）。

**注意**：工作室侧 `count` 已经是「全部收藏工作室之和」，分批后每批各自 count；页头截断提示由 `noteTruncated` 批内触发即可（任一批被截就提示），不重算总 count。

**验收**：收藏 3 个工作室 → 1 批；造 200+ 个工作室 → 2 批，`per_page=500`，合并条数 = 各批去重和。

## 3. Phase C · 角标轮询减量（`stashDiscover.js`）

轮询状态存 `DP_POLL_KEY`（`poll.v1`），向后兼容旧结构 `{lastAt}`：

```
{ lastAt, watermark, fullAt, known:[sceneId…], upcoming:[{id,d,p:[perfId…]}…] }
```

1. **分批**：关注演员按 `POLL_BATCH = 100`（TPDB 按 400）切批；每批独立发查询，仍走 `_boxRateLimiter`（3 并发 / 300ms）。
2. **水位**：`watermark` = 上一轮见过的 `release_date`（≤ 今天）最大值；本轮 `date = {value: watermark, modifier: GREATER_THAN}`。**预告绝不进水位**（否则水位被推到未来 → 静默漏片）。
3. **页数**：有水位 → 每批 ≤ `POLL_INCR_MAX_PAGES = 3`；无水位 → 沿用 5 页 / 500 条。
4. **7 天对账**：`Date.now() - fullAt > 7d`（或 `watermark` 缺失）→ 本轮忽略水位跑全窗口，成功后 `fullAt = now`。
5. **早停**：一页里所有 `scene.id` 都在 `known` 里 → 停，不再翻下一批的下一……（本批停、其余批照跑）。
6. **预告本地重算**：`upcoming` 存「未来日期」场景的最小信息（id / date / 关注内演员 id，上限 100）；每轮先按今天重算——`d ≤ today` 的条目转成合成场景交 `countUnread` 计入未读，**不发请求**。
7. **写回**：`known` = 旧 ∪ 本轮，按日期截到 `POLL_KNOWN_MAX = 2000`；`watermark` = max(旧, 本轮 ≤ 今天的最大 release_date)。
8. **失败语义不变**：任一批失败 → 不写 `poll.v1`、不覆盖角标（沿用 2026-12-08 约定）。为此 `poll.v1` 的写回只在全部批成功后一次完成。

**验收**：
- 首次（无 watermark）：请求数 ≈ 批数 × 1–5 页；写回 watermark。
- 立刻强制再跑（`DP_POLL_MIN_MS=0`）：`date > watermark`，请求 1 条/批，条数≈0。
- 把 `watermark` 手工改成 60 天前：请求回到全窗口。
- 把某条 `upcoming.d` 改成今天：不发请求，角标 +1。

## 4. Phase D · 文案与文档

1. `changelog.md`：v2.9.36 行内补 ⑩「分页口径落地 200/500/20 + 工作室分批 + 轮询水位」。
2. `spec.md` §4 值表改成新值（施工后才是现状）；§4.6 工作室改「200/批 × 500/页 × 20 页」；§5.3 批级暂存补「批组成变了 → 旧键失效」。
3. `SEMANTICS.md` 三行摘要同步。
4. `decision-2026-12-11-pagination-and-poll.md` 顶部状态改「已施工（2026-12-11）」。

## 5. 不做

- 不把增量模式（水位不过期 / 强制全量入口 / 设置开关）混进来——那是另一份定稿。
- 不动 `TAB_MAX_PAGES`、tab 的 `per_page=100`、TPDB 的 400/25/6。
- 不动刷新按钮防连点（已存在）。
- 不升 `CACHE_KEY_VER`：本轮不改变缓存 payload 结构与字段，条数上限也没变（`CACHE_SCENES_CAP` 仍 8000）。

## 6. 验证步骤

1. `node --check`：`discover.js`、`stashDiscover.js`。
2. `python stash-testkit\deploy_plugin.py stashDiscover --in-place` 部署到测试站。
3. 测试站打开 `/plugins/stashDiscover/discover`，DevTools Network 过滤 `graphql`，核对 `per_page` 与 `performers` 个数、`studios` 个数。
4. 角标：`localStorage.setItem('SSD:dp:poll.v1', ...)` 改 watermark 三态验证（见 Phase C 验收）。
5. 结果写回本文 §7。

## 7. 实测记录

**代码校验**：`node --check` 两个文件通过；无旧标识残留（`pollCollectScenes` / `POLL_PAGE_TARGET` / `st.known` 等）。

**部署**：`deploy_plugin.py stashDiscover --in-place` → v2.9.35 生效。

**测试站（127.0.0.1:9999，StashDB，13 位关联演员 / 4 个收藏工作室）**

| 项 | 实测 |
|---|---|
| 刷新 · 趋势榜 | `per_page=100`、回 100 条 |
| 刷新 · 工作室 | `per_page=500`、studios 4 个 **1 批**、`count=14` 回 14 条（与批次拆分后合并口径一致） |
| 刷新 · 演员批 | `per_page=500`、13 位 1 批、`count=5` 回 5 条 |
| 页头 | `16 个场景 / 16 位演员`，刷新后 `刚刚更新`，零报错 |

**角标轮询三态**

| 场景 | 请求 | 状态写回 |
|---|---|---|
| 首次（无水位） | `date=2026-11-11`（30 天窗起点）、`per_page=100`、5 位 1 批 | `watermark=2026-12-08`、`fullAt` 落值、`scenes` 2 条 |
| 紧接着再跑 | `date=2026-12-08`（= 水位）、单页即停 | `fullAt` 保持不变、`scenes` 保留 |
| 水位手工改成 `2026-09-01` | `date=2026-09-01` | 正常写回 |
| `fullAt` 改成 8 天前 | `date=2026-11-11`（回全窗口） | `fullAt` 刷新为当前 |

**未在测试站覆盖**：200 演员/批（测试库只有 13 位关联演员）→ 依据 §2.3 线上库真实 200 id 的十次实测；`batchConcurrency > 20 → 2`（需 4000+ 演员库）→ 未触发路径，按代码审读确认。

**踩坑记录**：`callBoxSceneList` 不接受「只有 endpoint、没有 apiKey」的手搓 box（返回 `not authorized`）；做探针必须用 `SSD.getStashBoxes()` 拿到的真实 box 对象。

### 7.1 第二轮（2026-12-11 晚，代码核对 + 回归 + 轮询多组合）

用户没有大库，本轮改为三层验证：**代码逐行核对 → 真实测试站回归 → 轮询用「手动改状态 + 拦 fetch」造场景**。

**A. 关注演员分批（真实请求）**

| 场景 | 做法 | 结果 |
|---|---|---|
| 分批触发 | 本地灌 120 条 fake 关注（共 125 位） | 请求 2 次：`perf=100` / `perf=25`，均 `per_page=100`、`date=水位`、`page=1`，总耗时 1.03s，零报错 |

坑：直接写 `localStorage` 会被 `dpFollowSyncOnce()` 用服务器 `meta-follow.json`（5 条）覆盖 → 必须同时把 `meta_get(follow)` 的响应拦成 `null`，否则测不出分批。

**B. 早停与页数上限（拦 fetch 造 100 条/页）**

| 场景 | 期望 | 实测 |
|---|---|---|
| 增量 · 第 1 页全在镜像 | 只发 1 页 | `hits=[1]`，`watermark` 推进到 `2026-12-05` |
| 增量 · 第 1 页全新 | 翻满 3 页（`POLL_INCR_MAX_PAGES`） | `hits=[1,2,3]`，镜像 301 条 |
| 全窗口（`watermark=null`、`fullAt=0`）· 第 1 页全已知 | **不早停**，翻满 5 页 | `hits=[1,2,3,4,5]` |

**C. 预告口径**

| 场景 | 期望 | 实测 |
|---|---|---|
| 镜像里有 `release_date=2026-12-20`（未来），`notifyPreviewScenes=false`（默认） | 不计入角标、不进水位、条目保留 | `n=0`、`watermark` 仍 `2026-12-08`、条目在场 |
| 同上，`notifyPreviewScenes=true` | 计入 | `n=1` |
| 把该条日期改成今天 | 照常计入并推进水位 | `n=1`、`watermark=2026-12-11` |

**D. 失败路径**

`queryScenes` 全部 reject：`poll.v1` 逐字节未变（`lastAt` 不动）、`unread.v1` 未变、Promise resolve 旧角标 `0`，不抛异常。

**E. 窗口与镜像**

| 场景 | 实测 |
|---|---|
| `recentDays=0`（不限窗口） | `date=null`、5 页 × 100，`n=480`，镜像写成全量（440 条 / 55 KB） |
| 再把 `recentDays` 收回 30 | 下一次增量轮次后镜像按 cutoff 裁到 2 条 —— **窗口收紧会立刻裁镜像**，符合预期 |
| 镜像 2100 条（1200 条 `12-10` + 900 条 `11-20`，都在窗内） | 截到 2000 条，保留 `12-10` 全部 1200 + `11-20` 里 800（按 `d` 倒序截断正确），`poll.v1` 184 KB |

**F. 已知偏差（本轮发现，未改代码）**

镜像上限截断发生在 `countUnread()` **之后**：造 2100 条时角标报 `2100`，而镜像只留 2000 —— 下一轮少掉的 100 条不再计入，角标会自己回落。真实大库窗口内场景若真超 2000 条才会碰到，量级上暂时不构成问题；**要么接受「角标短暂虚高一轮」，要么把截断提到计数之前**，留给用户定。

**仍然无法在本地覆盖**：200 演员/批（真实库只有 13 位关联演员，代码路径与 100/批 同一条，仅 `slice` 步长不同）；`batchConcurrency(>20)=2`（需 4000+ 演员库）；TPDB 分支（测试站只用 StashDB）。
