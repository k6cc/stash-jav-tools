# stashDiscover — 测试与排查入口

> 本目录按用途拆成几个文件，**先看下面的地图再决定读哪一个**，不要通读。
> 插件实现与功能说明见 `../../stashDiscover/README.md`；通用硬约束（DB 直写、扫描、CDP、logs 顺序等）见 testkit 根 [`README.md`](../../README.md)。

## 文件地图

| 文件 | 放什么 | 什么时候读 |
|---|---|---|
| `NOTES.md` | 本文件：文件地图 + 快速路由 + 实测环境 | 每次开工先看 |
| `SEMANTICS.md` | 数据层：数据流、Jackett 链路、TPDB REST、localStorage、忽略记录与快照结构、缓存分层、显示口径 | 改查询 / 缓存 / 忽略存储 / 源适配 |
| `FEATURES.md` | 功能口径：兜底面板、内联查找、入库弹窗四步、批量选择、tab 多选、已忽略管理页、返回键、按钮同源 | 改 UI 交互或入库流程 |
| `PITFALLS.md` | 机制与坑（按主题分组）：CSS 层级与尺寸基线、Stash 宿主机制（顶栏 / 菜单 / exec）、数据标识、浏览器 JS、测试方法、边界行为 | 遇到「明明写了却不生效」 |
| `HISTORY.md` | 版本与轮次：每轮用户要什么、改成了什么（只剩结论，机制细节已进 PITFALLS） | 想知道某处为什么长这样 |
| `SCRIPTS.md` | 脚本总览：每个探针验什么、会不会写数据、怎么跑 | 要跑验证 |
| `scripts/` | 全部探针与独立脚本（`probe_*.js` / `probe_*.py` / `node_tpdb_harness.js` / `verify_add_to_library.py`） | 跑脚本时来这取 |

## 快速路由

| 我要… | 先读 |
|---|---|
| 改 TPDB 适配层 / 加新源 | `SEMANTICS.md`「TPDB 适配层」→ 跑 `probe_tpdb_api.py` 确认语义 |
| 调缓存预算、缓存字段、图片张数 | `SEMANTICS.md`「发现页缓存只到卡片级」+ `HISTORY.md`「发现页缓存字段压缩」 |
| 动忽略记录结构或导出格式 | `SEMANTICS.md`「忽略记录」「忽略快照字段」+ `PITFALLS.md`「再点一次忽略」「忽略记录：本地 id 集 + 服务端分块」 |
| 改 `meta_query` / 分块取数 / 开页 rev 校验，或怀疑它变慢了 | `PITFALLS.md`「忽略记录」四条 + `scripts/bench_meta_query.py`（量各路径与对照）+ `scripts/probe_meta_peek_rev.py`（验 rev 只读文件头的四种边角） |
| 改多选入口 / 选中态样式 | `FEATURES.md` 两节多选 + `PITFALLS.md`「状态环」「入口图标层级」 |
| 改弹窗按钮 / 搜索结果按钮 | `FEATURES.md`「按钮同源」两节 |
| 改入库流程 | `FEATURES.md`「入库弹窗 + 演员建档四步」+ `verify_add_to_library.py` |
| 排查「样式不生效 / 被盖住」 | `PITFALLS.md`「CSS 特异性与源码顺序」「布局与尺寸基线」（先搜 `特异性`、`盖住`、`z-index`） |
| 换主题后令牌不跟 / 弹窗发灰 | 根 `README.md`「主题令牌（跨插件）」→ `page_theme.py` → `theme_tokens.py` → `theme_snapshot.py`；插件侧坑见 `PITFALLS.md`「主题」 |
| 排查「Stash 那边行为怪」 | `PITFALLS.md`「Stash 宿主机制」「数据与标识」 |
| 改总览加载态 / 骨架占位 / 模块刷新 | `PITFALLS.md`「布局与尺寸基线」末两条 + `scripts/probe_overview_placeholder.js` |
| 改分页 / 「到底了」判定 | `PITFALLS.md`「业务逻辑」`count` 两条 + `scripts/probe_tab_paging.js` |
| 排查「点了没反应 / 请求太多 / 哪个查询最贵」 | `scripts/probe_req_dist.js`（按查询签名聚合次数与字节） |
| 量冷启动各请求的耗时与体积、扣请求验超时、限速验慢链路 | `scripts/measure_home_timeline.py chain`（阶段与读法见 `SCRIPTS.md`「首屏冷启动」、`PITFALLS.md`「首页查询链路」） |
| 改「按一批演员 ID 取数据」/ 头像补图 / 排查源站整体拒绝 | `PITFALLS.md`「首页查询链路」+ `scripts/probe_costar_avatar_batch.py` |
| 跑一轮回归 | `SCRIPTS.md` 按板块挑脚本 |

## scripts/ 目录

脚本与夹具一律按「用途 + 有没有副作用 + 怎么跑」列在 [`SCRIPTS.md`](SCRIPTS.md)，这里不再重复；
源码只在 `scripts/` 一处，本目录不再放脚本。

## 实测环境

- 实例 `http://localhost:9999`（登录凭据见 `screenshots/creds.json`，不入库）；演员 **43 = AIKA**（javstash + stashdb 双源）；非本地映射演员用篠田ゆう（javstash）。
- 库里还有一位同名 **166 = AIKA**，其 stash_id 的 endpoint 存的是短名 `javstash` → 演员页「发现」tab 会一直显示
  「未关联 stash-box ID」。跑 `probe_tab_paging.js` 时它按「endpoint 是完整 URL」自动挑人，别手选 166。
- 关联/覆盖实测用临时演员 **97 = ZZ SSD Test（本上花梨）**、**98 = ZZ SSD Test2**，测完已 `performerDestroy` 删除；`preferredBox` 临时改 `stashdb` 后已还原 `javstash.org`（连同 `jackettUrl/jackettApiKey/recentDays:180/previewDays:"7"`）。
- Jackett 实例：`http://192.168.3.190:9117`（API key 在实例插件设置）。
- TPDB key：`E:/stashAPP/config.yml` 里该 stash-box 块的 `apikey`；`scripts/probe_tpdb_api.py` 与 `scripts/node_tpdb_harness.js` 都从那里读，不打印。
- **本机库的 TPDB 数据是测试加的**（3 个工作室 + 4 个演员），只够验适配层与入库链路；发现页三块的完整渲染仍需真实库。
- 浏览器实测用 Chrome DevTools MCP：点击后**轮询等元素出现再断言**（异步渲染/预载/回填，立即 evaluate 会读到中间态）。
