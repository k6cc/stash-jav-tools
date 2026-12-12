# stashDiscover 开发上下文（新会话开篇提示词）

> 用法：新开对话，把本文件全文粘进去，再提需求。本目录已 gitignore，不会被提交。
> 已完成事项与版本记录见 `changelog.md`；历史设计/计划稿见 `../../archive/stashdiscover/`。

你是我的 Stash 插件开发助手。下面是我手上这个插件的必要背景，读完再动手，不要重新探索式提问。

## 这是什么

stashDiscover —— Stash 插件（`interface: raw`，JS UI + Python 后端）。从已配置的 stash-box（stashdb.org / javstash.org / theporndb.net）找出本地库没有的场景：浏览、加入库、找下载资源（Jackett）、推送下载（qBittorrent / Motrix / Whisparr）；另有演员页与工作室页的「发现」标签、关注新作提醒、忽略管理、多选批量。当前版本 **2.10.0-rc4**（2026-12-12，Pre-release，tag `stashDiscover-v2.10.0-rc4`；最后一个正式版仍是 **2.9.36**）。**rc 进主安装索引、另起独立条目 `stashDiscover-RC`，但包内身份不改**（插件 id 仍取 yml 文件名 `stashDiscover`，设置与 `plugin-data` 与正式版共用同一份，所以**装 rc 前必须先卸正式版**）；正式版条目与两处 README 始终不动（口径见 `../../reference/rc-release.md`）。2.10 的主线是「增量模式」：服务端权威镜像 + 浏览器全量镜像，详见 `spec.md` §17。

**动手前先读 `spec.md`**：发现页 / 发现 tab 的口径、常量与实测数据都合并在那一份（含"发现页只有 20/35 两档超时"这类容易被口传搞混的点）。版本历史见 `changelog.md`。

## 路径

| 用途 | 路径 |
|---|---|
| 源码（唯一工作区） | `E:\Temp\stash-jav-tools\stashDiscover\` |
| 本机安装目录（**非软链**） | `E:\stashAPP\plugins\k6cc\stashDiscover\` |
| 仓库根（monorepo，15 个插件） | `E:\Temp\stash-jav-tools\`，协作约定见 `AGENTS.md` |
| 测试资产 | `E:\Temp\stash-jav-tools\stash-testkit\tests\stashDiscover\`；回归探针在 `stash-testkit\tests\stashDiscover\scripts\`（用途与跑法见同目录 `SCRIPTS.md`），完整回归套件在 `E:\stashAPP\devtools\regress_2811\` |

改完源码必须 `cp` 到安装目录并逐个核 `md5sum`，否则页面跑的还是旧文件。

## 文件职责

- `stashDiscover.js`（约 593KB / 11.9k 行）：主 JS。`PLUGIN_VERSION`、导航壳与 `/plugins/stashDiscover` 路由、演员/工作室页「发现」tab、场景弹窗、`window.SSD` 共享命名空间。
- `discover.js`（约 377KB / 7.3k 行）：**发现页全部内容**，由主 JS 的 `maybeLoadDiscover()` 按 `enableDiscoverPage` + localStorage 注入。是独立文件，**没有打包步骤**。设置页在这里。
- `stashDiscover.css`（约 210KB / 5.5k 行）：全部样式。
- `stashDiscover.py`：Python 后端（box 代理、Jackett 搜索、下载器、Whisparr），`exec: python`。
- `stashDiscover.yml`：元数据 + 设置项（**全部 `STRING` 类型**，理由见 `AGENTS.md`）。

## 硬规矩

1. **不发版除非我明确说「发版 / 发布」**。不擅自 commit、不打 tag、不改版本号；开发期 `version` 冻结在已发布的号上。
2. 改前先读源码并实测，不靠猜；回答先给结论，再给依据（文件 + 行号）。
3. 中文沟通，简洁直接。同一个概念只维护一套语义。
4. 我写的开发文档（`docs/dev/stashdiscover/`、`docs/archive/stashdiscover/`）只留本地，不推送。
5. 别因为我这边网络慢就加超时/重试/降级 —— 那属于环境噪声，不是产品要处理的约束。

## 关键事实（踩过的坑，别重犯）

- **数据通道**：前端 → `runPluginOperation(plugin_id, args)` → Python stdout 输出**唯一一条** `{"output": …}`（成功）或 `{"error": …}`。同步阻塞，反代 60s 超时会切断。别用 `query{logs}`（只留 30 条、单行 64KB 截断）或插件目录 assets（匿名可读可列目录）传数据。
- **增量镜像层**（2.10，`sync.js` + py `sync_fetch`/`chunk_get`/`sync_put`）：源站 → py 落盘 `plugin-data\stashDiscover\sync\<host>\{catalog.json, chunk-*.json}`（唯一写入口 `sync_put`）→ 浏览器 IDB 只做**全量镜像**，清浏览器后按 catalog 逐块 `chunk_get` 回填、不发源站查询。块按 **ISO 周**切，单块超 **2MB** 自动切（周 → 天 → `sha1(id)%4` 四桶 → 仍超记 `oversized`），增量以周为单位重建。`host` 参数必须是**短域名**（`theporndb.net`），传完整 endpoint 会被 `host != only` 过滤掉。离线（`navigator.onLine === false`）不发任何取数；源站故障回读镜像标 `fromCache:"stale"` 且**不清缓存**；服务端不可达（`onLine` 仍为 true）时打开页面同样先出本机镜像；主刷新只补新增，全量重建只走设置页「重建本源镜像」（不动 meta、先后端整份重建再整份重拉，失败不动本机块）；「初始化插件」则连五份 meta 与整棵 `sync/` 一起删（2026-12-12）。
- **工作室镜像是「工作室维度」**（2026-12-12 用户纠正过一次）：按工作室查它窗口期内发了什么，每库留最近 400 条并在 catalog 记 `truncated`（详情页尾显示「已达上限 400」）。**不是**「把库内演员的该工作室场景并到一处」。
- **缓存 SWR**：fresh 12h → stale 7d（先出旧数据 + 后台静默刷新）。`refreshAll()` 清该源全部缓存条目 / 内存 memo / 图片负缓存，**等清完再返回**（IDB 删除是异步的），不动已渲染数据。
- **场景缓存落在 IndexedDB + gzip**（2026-12-01，未发版）：库 `ssdDiscoverCache`，键仍是 `SSD:dp:<host>:<family>.v6`（键版本没动，旧缓存直接接管）。gzip 后 643K 字符 → 336KB；32MB 封顶、按 `at` 最旧淘汰；localStorage 同版本旧键首次启动整批迁移后删除；IDB 不可用整套回退 localStorage。两个坑：迁移的并发调用必须共用同一个 Promise（布尔护栏会让人抢在迁移前查库 → 假 miss → 白拉全量）；`idbPut` 的成功信号要用 `{value}` 包一层，直接看 `req.result` 时 db 为 null 也报成功，写入被静默吞掉。
- **共享元数据写 `plugin-data\stashDiscover\meta-*.json`**（2026-12-01，未发版）：关注 / 忽略 / 性别偏好 / 已读四份分开，各带 `rev`，原子替换；服务器优先、失败当场报错，不排队不重试。客户端在**主 JS**（`SSD.dpMeta`）—— 原生场景页的忽略按钮也要用，那时发现页模块没注入。`SSD.ignoreSync` 由 `activateTab` 触发、5 分钟节流，且「时间未到 **且 rev 已知**」才跳过（只判时间会在本页第一次写时带 rev 0 撞 stale，忽略被同步掉）。
- **忽略记录：本地只存 id 集**（2026-12-10，v2.9.35）：`SSD:dp:ignore.v3` = `{v:3, rev, trimmed, eps:{endpoint:{s:[sceneId], p:[stashId]}}}`，1 万 + 1 万约 780 KB（整份记录 5.5 MB 的 1/7），**没有镜像预算**。配额各 1 万，淘汰只在服务端做（本地无 `at`），被淘汰的键随 merge 的 `droppedKeys` 回传。写一律 `meta_merge` 增量 + 按 `IGN_BATCH_BYTES=300000` 切批；整包 `meta_put` 只留给「服务器为空 → 迁移旧快照」。管理页不再本地过滤，`meta_query` 一块 96 行向服务端取（块内翻页零请求），搜索走服务端 `ign_norm`。开页只发一次 `meta_query limit=0` 问 `rev`，服务端**读文件头 96 字节**（`rev` 是 `meta_save` 写的第一个键）不解析整份。详细口径见 `spec.md` §4.2。
- **`enableDiscoverPage` 关掉后「已忽略管理」不可达**：路由注册与 discover.js 都在 `discoverCachedOn()` 为假时 return，设置面板一起消失；演员页发现 tab 的忽略/撤销仍可用（在主 JS），但「恢复已忽略」只剩 toast 撤销。这是总闸的既定语义。
- **已读提交失败 = 整批作废**（2026-12-01）：内存与 `SSD:dp:read.v1` 一道撤掉，只弹一次带原因的提示（超时 / 文件被占用 / 无写权限），**只有点「重试」才重发**；关弹窗、切后台、pagehide、重开页面都不会再发这一批，也不补传。所以 `readBootstrap` 以服务端为准，本机的多出来的标记不合并、不上传；唯一例外是升级迁移（服务端 rev 0 且空 + 本机有旧数据，上传一次并写 `SSD:dp:read.seeded.v1`）。
- **CSS 特异性**：同特异性后写胜。v2.8.4 那个 bug 就是 `[data-studio-badge="none"]` 的 `display:none` 被后写的 `-webkit-line-clamp` 规则顶掉（`getComputedStyle().display` 显示 `flow-root`）。显隐类规则优先加 `!important` 或提高特异性。
- **整页重建会钳 `scrollTop`**：`innerHTML=""` 让文档瞬时塌缩，浏览器把滚动归零。换模块 / 重渲染要在布局恢复后写回，必要时补一帧 rAF。
- **`render()` 顺序**：先 `syncChrome()` 再 `renderContent()`。给新节点加状态类必须放在后者之后（补一次 `syncBusyMarks()`），否则那一刻节点还不存在。
- **宿主样式**：`.studio-overlay` 是 `height:10%` + `overflow:visible`；`body` 有全局 `letter-spacing:-0.04em`。角标要自己覆盖这两项。
- **主题**：`suiteTheme()` 采样生成 `--sx-*` token 自动跟随；第三方主题（Flexoki、stashui）只做浅层覆盖，一般不是 bug 根因 —— 先怀疑自己的规则。
- **peekaboo 插件**会改写页面文本（封面、人名、工作室名），测排版前先关遮挡（导航栏眼睛 / `Shift+Alt+B`），否则看到的是假数据。
- 界面文案走 `tc(中文, 英文)`，改中文必须同步英文。
- **异步决定显隐的组不要先画再撤**：首次不知道结果时整组留空，结果回来再决定（设置页 Whisparr 组就是这么修的）。
- **变量改名后要 grep 旧名**：`node --check` 只查语法，`byTitle` 改成 `byMeta` 时漏了空面板一处引用，语法检查全绿、运行时才抛 ReferenceError（2.8.11 那轮改名前抓到）。
- **详情页 tab 的本地场景索引**：`loadLocalSceneKeys(sceneFilter)` 只按当前演员/工作室过滤，顺手多带 `title` / `files.duration`，所以「按标题判断已在库」不需要全库扫描；全库 `findScenes(per_page:-1)` 只属于 fingerprint 那半，没做。
- **热度排序只能让源端排**：本地没有这个字段，`sortCachedMissing()` 对 `POPULARITY` 直接 return；换排序要 `resetBoxCache()`（页游标跟排序绑定）。源不认这个枚举时整表按日期重来并提示一次，菜单随即不再列（不是按 400/422 判，只认报错里带 `POPULARITY` 字段名）。
- **缓存有两个版本号，不能合并**：`CACHE_KEY_VER`（localStorage 键里的 `.v6`）和 `CACHE_FMT`（payload 里的 `fmt:3`）是两件事。曾用 `fmt` 判断「当前版本」去扫孤儿缓存，键已升 `.v4` 而 fmt 还是 3，于是每次挂载都把刚落盘的缓存当孤儿删掉 —— 表现就是「刷新就重查」。`purgeOldCacheVersions` 的 `/\.v[123]$/` 也曾误删 `owned/linked/follow/read/unread/poll/trendingPerf` 这些用户数据，现在统一走 `sweepOrphanCaches()`，只认 `newScenes|trending|popular|studios` 四个家族。
- **缓存投影漏字段 = 缓存路径静默丢功能**：`slimSceneForCache` 漏 `gender` 会让缓存命中的场景全被性别偏好当未知剪掉；漏 `production_date` 会让弹窗「制作日期」消失。加字段时两边必须同步，且 `hydrateCacheEntry` 遇到不认识的 `fmt` 要返回 `null` 当 miss，不能原样返回（旧结构的场景是 id 字符串数组）。
- **`newScenes` 缓存与性别偏好强耦合**：缓存里记 `genderFilter`，读取时判「当前偏好 ⊆ 当时偏好」才命中，否则重拉。`linked.v1` 是偏好上线前的旧快照，首条没有 `gender` 就当过期。
- **Stash 的 `Scene` 没有 `duration` 字段**（0.32 实测：33 个字段里只有 `play_duration`，那是播放进度）；`SceneCreateInput` / `SceneUpdateInput` 也没有，时长只由扫描器从 `files.duration` 算出。`ScrapedScene`（scraper 返回）**有** `duration`，所以插件里「查询带 duration」合法、但写不进库。
- **直连 box 的 HTTP 自己带 UA**：javstash 前面是 Cloudflare，裸 `urllib` 请求回 **403 `error code: 1010`**，带普通浏览器 UA 就 200。SceneBackfill 的时长查询就栽在这（9 条 javstash 记录全空、3 条 stashdb 全有），javstashAutofill+ 因为走 Stash 内置 scraper 通道 + 直连处显式写了 `User-Agent: stash/1.0.0` 才一直正常。

## 怎么调试（本机）

Stash 在 `http://127.0.0.1:9999`（v0.32，ApiKey 已配，登录自动处理）；局域网库 `http://192.168.3.190:9999`（NAS，**未配 Whisparr**）。统一入口 `E:\stashAPP\devtools\stash_dev.py`，技能 `stash-debug`：

```
python stash_dev.py status                                   # 体检
python stash_dev.py gql "{...}"                              # GraphQL，ApiKey 直连
python stash_dev.py eval "<JS>" --path /plugins/stashDiscover # 页面上下文执行 JS（支持 await）
python stash_dev.py shot out.png --path ... --js "<JS>" --after 1.2  # 摆好状态再截图
python stash_dev.py console /plugins/stashDiscover --reload   # 抓控制台 / 异常
```

调试浏览器进程**不跨调用存活**：一个场景要在一条命令里跑完（点开 → 观察 → 结束）。验证交互时序用 `MutationObserver` + `performance.now()` 打点，只看最终态会漏掉闪烁这类问题。

`stash_dev.py eval` 最近会挂住不出结果（起浏览器那步之后没返回）。可靠的两段式，同一条 bash 命令里跑完：

```
timeout 110 python stash_dev.py --keep ui /plugins/stashDiscover --settle 6 \
  && python /c/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts/cdp.py eval '<JS>'
```

`--keep` 是**全局**参数，必须写在子命令（`ui`/`eval`）前面；`cdp.py eval` 直接对存活的 9222 端口说话。要跑长脚本或异步，先内联成单行 JS。`stash_dev.py gql '{plugins{name version}}'` 可核对 Stash 载入的版本，改完文件后 `gql 'mutation{reloadPlugins}'` 再查。

## 发版流程（我说了才做）

`AGENTS.md` 有完整清单，核心：先清理（临时文件 / 旧注释 / 死代码）→ 版本号四处同步（`stashDiscover.yml`、`stashDiscover.js` 的 `PLUGIN_VERSION`、插件 `README.md` 头部只留最新一条、根 `README.md` 版本表）→ commit `fix|feat|docs(stashDiscover): …, vX.Y.Z` → tag `stashDiscover-vX.Y.Z` → push main + tag（HTTPS 用 `https://k6cc:$(gh auth token)@github.com/k6cc/stash-jav-tools.git`）→ 确认 Release zip 与 `plugins/main/index.yml`（Pages 有 CDN 缓存，首次常读到旧值，要轮询；判断有没有新版看 `date`）→ cp 到安装目录冒烟 `SSD.version`。

## 文档地图（要深查时读）

- `spec.md` —— **口径与实测总表（唯一备查入口）**：超时分档、取值规模、失败态、源匹配、显示上限、预告开关、角标轮询、实测数据、冲突裁决；**§17 是 2.10 增量镜像层**（块单位、2MB 切分、权威方、离线闸门、工作室 400 上限、TPDB REST）
- `../../archive/stashdiscover/spec-2.9.36.md` —— 2.9 单层缓存模型的快照（用户要求留一份备查），2.10 之后不要照着改代码
- `changelog.md` —— 已完成清单与版本记录（原设计/计划稿的结论汇总）
- `../../archive/stashdiscover/tpdb-capabilities.md` —— TPDB 能力边界（接口差距、字段空缺、REST 批量写法全量台账）
- `../../archive/stashdiscover/download-status.md` —— 发现页下载状态回显设计（未实施，当前决定不做）
- `../../reference/docs-writing.md`、`../../reference/ui-guidelines.md` —— 文档与 UI 规范
- `../../archive/stashdiscover/README.md` —— 归档区索引（已实施设计稿 + 结案记录，含 `回归-2.8.11-全程.md` 这份回归模板）
- `stash-testkit/tests/stashDiscover/SEMANTICS.md` —— 数据源 / 协议 / 缓存语义
- `…/FEATURES.md` —— 交互口径（刷新反馈时序、角标档位、设置页行为）
- `…/PITFALLS.md` —— 踩过的坑（上面几条都有实测数据）
- `…/HISTORY.md` —— 版本变更
- `…/NOTES.md` —— 文件地图与路由

## 现状 / 遗留

**2.10.0 已发布**（2026-12-12，tag `stashDiscover-v2.10.0`）：增量镜像层（§17）、2MB 通用切分、离线闸门、主刷新增量、工作室维度镜像、TPDB REST 落盘、工作室详情「已达上限 400」、发现页零查询打开与页头元数据时间，全部上线。**2.10.1-rc1 已发**（2026-12-12，Pre-release）：发现页设置改造 —— 回看窗口由行内数字框改成只读值按钮 + 弹窗确认（实时「最远查询到某日」、数字框带滚轮/上下箭头/↑↓ 键、步进后仍全选），窗口判据统一成「覆盖即够」（只有调大才回源站重取，改小零查询，工作室同口径），设置页补五处图标（总览模块按模块上色等）。等用户线上验完再发 2.10.1 正式版。

镜像规模实测（2026-12-12）：4000 演员大库 30 天窗口 = **54 块 · 7219 条 · 3.8 MB**；本机测试库同窗口 = 17 块 · 801 条 · 0.6 MB。远低于浏览器 IDB 的 512MB cap，`enforceCap` 实际上不会触发。

rc 发版口径：**主索引里另起 `<插件>-RC` 条目、包内身份不动**，正式版 release **不再删** 这条（长期覆盖）。插件 id 取 yml 文件名，所以 rc 与正式版同 id、共用设置与 `plugin-data`；反过来同一 id 只能有一个生效（正式版目录字典序在前），**必须先卸正式版再装 rc**，发行说明 body 里写死了这句。

**v2.9.0 已发布**（2026-11-27，含 2.8.11 与 2.8.10 那批，以及 issue [#2](https://github.com/k6cc/stash-jav-tools/issues/2) 的 K1/K2/K4/K7 移植）。2.9.0 之后到 2.9.36 的增量已逐版发布（见 `changelog.md` 的版本记录表）。

**K1+K4 的口径**（已在 issue 公布）：只做演员/工作室详情页 tab 上的一行标签多选，**总览不做**；选项取本地标签表（零新增请求），按名换成源站 tag id 后下发 `INCLUDES_ALL`；源上没有该标签时在面板里点名，不静默显示「这个源没结果」。**不做**面板里的 StashDB 标签搜索。

| 项 | 状态 |
|---|---|
| K5 搜索词顺序 + Best match 认日期 | 已发（2.8.10） |
| K8 详情页 tab 翻页回顶 | 已发（2.8.10，发现页本来就有） |
| U3 qB 推送带分类 + 自检核对分类 | 已发（2.8.10） |
| K2 热度排序（只取 Popularity，无「发行时间」下拉） | 已发（2.9.0） |
| K7 「在库中」按标题判断（仅标题口径） | 已发（2.9.0），我这边命中 0（标题被翻译），对方库应能命中 |
| K1 + K4 标签筛选 + 带标签问源站 | **已发（2.9.0）**：`d587178` 起的 K1–K4/K7 批次已在 v2.9.0 tag 之内（`git merge-base --is-ancestor` 核过） |
| K3 热门/累计热度子 tab、K9 返回键 | 暂不做（K9 等对方测 11/19 版） |
| K6 / K10、K7 指纹版 | 不做（理由已在 issue 达成一致） |
| **性别偏好（未发版增量）** | 代码完成，D15 / D16 / T8 三条分支 2026-11-29 已用真实数据验完（见 `changelog.md`）；剩发版 |
| 移动端标签面板底部被截 / 入库字段弹窗说明排版 | 已修并部署（2026-11-29 晚，未发版），记录见 `changelog.md`「UI 收尾」 |
| 多选态改造（方案 A） | 已改并部署（2026-11-29，未发版）：桌面搜索框与多选控件成组居中、移动端「搜索+标签+更多」整行不动而多选栏落第二行、多选栏保持 sticky、底部翻页隐藏、搜索不分页、上限 96→192 且超额整次失败并 toast。二次调整：桌面整组居中、「更多」里四个会换片集合的控件置灰不可点、多选按钮兼作开关。记录见 `changelog.md`「多选态改造」 |
| 缓存改 IndexedDB + gzip | **已实施并实测（2026-12-01，未发版）**：IndexedDB + gzip、32MB 上限最旧淘汰、localStorage 旧键自动迁移、IDB 不可用回退 localStorage |
| 元数据存进 `plugin-data\stashDiscover\` | **已实施并实测（2026-12-01，未发版）**：关注 / 忽略 / 性别偏好 / 已读四份 `meta-*.json`，设置继续留浏览器 |
| `refreshDiscover` 忽略演员的输入剪枝 | **不做**（2026-11-29 用户决定）：取消忽略后要等一次刷新才补齐，能忍 |
| 文档整理 + 临时文件/旧注释/死代码清理 | 已完成（2026-11-29，无功能变化）：docs 加根索引、dev 5→3 份、archive 两份回归合并、扫描确认无死代码。见 `changelog.md`「整理与清理」 |

**已定不做**：

- 429「部分结果保留」（原 E 段）——用户判断部分结果没有查看价值；真要处理网络问题是「恢复后重试」，2026-12-09 已在 TPDB 这条路径实装（等满 10s、等待不计入翻页预算），其它源仍是 1.5s 软重试一次。
- 骨架与真实卡 21–22px 高差——标题一行/两行两种，定高只是把跳变换个标题触发。
- 发现页下载状态回显（第一层）——方案在 `../../archive/stashdiscover/download-status.md`，我不提就别翻出来。
