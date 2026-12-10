# stashDiscover — 源适配与存储语义

> 数据层的事实：走哪个源、哪条协议、参数怎么拼、数据落在哪、缓存了什么。
> 改 `queryScenes` / `tpdb*` / `cacheWrite` / `dpIgnore` 之前读这里。
> 脚本 [SCRIPTS.md](SCRIPTS.md) · 交互口径 [FEATURES.md](FEATURES.md) · 踩过的坑 [PITFALLS.md](PITFALLS.md)

## 数据流

- **发现页列表**：`queryScenes(performers INCLUDES, sort DATE, direction, page, per_page)` 多 box 并行；per_page 按 missing 密度在 20–100 对称自适应（首轮 100）；本地去重 = stash_id ∪ 番号（code）双键；recent/preview 窗口在拉取循环内按 release_date 过滤（无日期场景直通）。
- **演员页「发现」tab**：窗口**下界推给源端** —— `date:{value: 今天-(recentDays+1)天, modifier: GREATER_THAN}`，源只回窗口内场景，`count` 也随之变成窗口内总数（实测同演员 380→18），通常一页 100 条就取完。多留一天是因为 `GREATER_THAN` 是严格大于，边界当天的场景会被源剔掉，而客户端窗口（`rd < cutoff` 才丢）本该保留。**`GREATER_THAN_OR_EQUALS` 不是合法 modifier**（实测报错）。排序字段 `DATE|TITLE|DURATION` 与 `ASC|DESC` 在 javstash / stashdb 实测都生效；TPDB 见下。**「演员数」源端没有对应枚举**（`SortEnum` 只有 DATE/TITLE/DURATION/CREATED_AT/UPDATED_AT/TRENDING/POPULARITY/RANDOM…，且 TRENDING 是筛选不是重排），所以按 `sort: DATE` 取回窗口内全集后本地按 `scene.performers` 条目数排（`serverSortField()`）；也正因为它仍是日期序，`boxPageOutOfWindow` 照常生效。
- **`per_page` 上限**：javstash / stashdb 实测接受 200、500（380 条一次回完）；TPDB `/scenes`、`/movies` 自 2026-12-08 起只收 **25**（`26`/`50`/`100` 全部 422，文案 `The per page field must not be greater than 25.`），`/performers`、`/sites`、`/tags`、`/directors` 仍是 100。TPDB 的这个值走**自学习**（`tpdbPerPage()`：探测 100 → 422 学下限 → 6h TTL 存 `SSD:dp:tpdbPerPage`，刷新时清空重探），不写死，源站放宽能回到 100。界面按 20–100 自适应，别指望一次拉几百条——每页 100 条已约 480KB。
- **弹窗详情**：打开时 `findScene(id)` 补全（director、production_date、urls、performers 含 `images { url }`——头像数据已自带）。
- **头像卡**（点弹窗演员 pill）：
  - 头像零请求：本地映射（发现页打开时已查好的 `_state.localPerformerMaps`）→ `/performer/<local_id>/image`；无映射用 box `images[0].url`。
  - 年龄/国籍点击后按需 1 次查询：本地映射走本地 `findPerformer{birthdate country}`，否则走 box `findPerformer{birth_date country}`（经 `_boxRateLimiter`）。
  - **头像先 `new Image()` 预载、完成后再挂载**：卡片尺寸随图等比收缩（max 120×120），提前定位会按塌陷高度计算、图片加载后卡片盖住 pill。
  - 点击语义：预载中同 pill 再点 = 继续等待（不取消）；挂载后再点同 pill = toggle 关闭；点卡片 = 新标签开 box 演员页；点空白/滚动弹窗 = 关闭。
- **加入库**：改成三段式「算草稿 → 弹窗预览 → 确认提交」（v2.6.0 批次6，见下节）；`sceneCreate` 的 `urls` 必须是**字符串数组**（传 `[{url}]` 对象数组过不了本地 schema 校验）；`stash_ids` 直接随 sceneCreate 提交；`cover_image` 在场景落地后由后台队列补写（不阻塞入库，v2.6.15）；演员/工作室按 §4.5 四步判定建档/关联。
- **弹窗剧照探测（DMM）**：JAV 场景用 `urls` 里的 r18 链接推 content id，拿不到再用番号 `deriveContentId`；非 JAV（欧美源）只有封面。两通道探测（r18.dev JSON → 非空即用，否则按补齐 id 枚举 DMM CDN），每次探测都按 `naturalWidth>=300 && naturalHeight>=200` 过滤，占位符不会进轮播。
  - **id 必须零补齐**：DMM CDN 的 content id 数字部分固定补到 5 位（`OFJE-614` → `ofje00614`），r18.dev 的 URL id 丢掉补齐（`id=ofje614`）；未补齐时 `<cid>jp-N.jpg` 全部命中 90×122 占位符（`ofje00614jp-11.jpg` 也是占位符，可据首尾命中数判断真实张数）。
  - **r18 `gallery[].image_full` 两种形态**：`<cid>-N.jpg`（120×90 缩略图）与 `<cid>jp-N.jpg`（本身即真图）；真实剧照恒为 `<host>/<dir>/<cid>jp-<n>.jpg`，所以按「条目自身目录 + cid + 序号」重建（`dmmShotUrl`），**不要就地插 `jp`**（对已是真图的条目会产出 `jpjp-N` 占位符）。
  - 实测：OFJE-614 → 11 张（封面 800×538 + `ofje00614jp-1..10`，534×800/800×534）；`hnds00084` → 10 张（封面 2184×1468 + `hnds00084jp-1..9`，600×800/800×600，r18 gallery 长度 9 吻合）。

## Jackett 搜索链路

- 前端 `runPluginOp("search", {query})` → `mutation runPluginOperation(plugin_id, args)` → 插件 stdout 输出**唯一一条** `{"output": ...}`（错误走 `{"error": "..."}`）。同步调用，请求返回即结果：无任务 ID、无轮询、无日志中转。
- **别再改回用 `query{logs}` 取结果**：logs 只留 30 条、单行超 64KB 截断、失败无声；Jackett 多索引器一次就有 80KB。
- **别用插件目录当结果通道**：`ui.assets: /: .` 挂出来的目录匿名可读、可列目录（`.py` 源码可下）。
- 插件 stdout 只能一条 JSON，多打一行就退化成 raw string；排查用的日志走 stderr。
- `jackettUrl` 支持只填根地址（`http://host:9117`），后端自动补全 `/api/v2.0/indexers/all/results/torznab`；`apikey` 参数必带。
- 结果排序：带磁力优先，再按 seeders 降序；上限 200 条（`SEARCH_RESULT_LIMIT`），超出时抬头显示源侧真实总数。
- 搜索词推断（v2.6.12 起，2026-11-05 实测）：番号（`looksLikeCode()`）→ `YY MM DD 首位女演员` → 标题。
  - `looksLikeCode()` 白名单判定（长度 > 24 / 含空格或点 / uuid → 不是番号）；TPDB 的 `japanhdv.com-6097` 带点 → 非番号。
  - 日期词用 `release_date`，空则 `production_date`，两位年份（实测种子名是 `DogHouseDigital 26 11 04 ...`）。
  - 演员优先 `FEMALE`/`TRANSGENDER_FEMALE`，全男场景退第一位（只留日期会搜出同天无关条目）；**演员名不含拉丁字母时不拼日期词**（`26 11 05 北岡果林` 必然 0 结果）。
  - 实测（stashdb 最近 12 条 western 场景，直接打 Jackett）：标题命中 3 条、日期+演员命中 9 条；日期词的结果条数也更少。
  - **打分必须有日期顺序判定**：`titleMatchScore` 是 token 命中率、不看顺序，`26 04 11 Millie Morgan` 与正确的 `26 11 04` 同分（实测并列）。日期三元组相邻命中 +0.34、不命中 ×0.85 才能把正确那条排到前面。
  - 0 结果只给「标题」一个备选按钮：代码形 code 已是首选，非番号 code 正是要避开的词。不做自动重试（同步 op，反代 60s 会切）。

## TPDB 适配层（REST，不走 stash-box GraphQL）

TPDB 的 GraphQL 只有 11 个 query，`queryScenes` 恒返回 `{count, scenes:null}`，所以场景列表走公开 REST `https://api.theporndb.net`（key 取该 box 配置里的 `apikey`）。动这块之前先跑 `probe_tpdb_api.py`。逐个 query 的实现状态与原始返回台账：`docs/archive/stashdiscover/tpdb-capabilities.md`。

- **批量过滤是 deepObject**：`/scenes?performers[88334]=x&performers[94042]=x`，**值被忽略、只认键**；多键按 OR 合并，`meta.total` 直接相加。写 `performers[]=uuid` 或用 uuid 当键 → 200 但 `total:0`，**静默空集、不报错**，最容易误判成「这演员没片」。
- **键必须是整数 id**：演员用 `_id`（`/performers/{uuid}`），站点用 `id`（`/sites/{uuid}`）。
- **演员 id 分两层**：`is_parent:false` 是站点级记录，打 `/performers/{uuid}/scenes` 直接 404。旧实现用 `Promise.all` 零容错，一个这种 id 就让总览三块一起红（论坛反馈的实际根因）；现在解析失败只进 `skipped[]`。反过来 **parent uuid 打 `/performers/{uuid}/scenes` 是 200**，吃 `per_page`/`page`/`orderBy`、字段与 `/scenes` 一致 —— 单演员分页可以完全不解析整数 id，省一次请求。
- **但子资源不吃 `date`**（2026-11-14 复测，推翻上一条里「吃 date」的旧说法）：`/performers/{uuid}/scenes?...&date=…&date_operation=>` 直接 **`Failed to fetch`**（uuid 三种写法都试过；不带 date 的同一路径 200）；用整数 id 打子资源则**静默忽略 date**（`total` 仍 2163）。时间窗口只能在批量路径上生效：`/scenes?performers[83047]=x&per_page=100&page=1&orderBy=recently_released&date=…&date_operation=>` → `total` 2163→17（该实测早于 per_page 收紧到 25；现在同一请求要写 `per_page=25`）。所以发现 tab 里 TPDB 一旦带窗口，就不能再走子资源分页。
- **没有批量解析 uuid 的接口**：`ids[]=` / `ids=a,b` / `uuid[]=` / `performer_ids[]=` 全被忽略（返回默认列表，不报错）。首次进页面必然有 N 次解析请求，结果落 `localStorage` 的 `ssd.tpdb.intIds`（`{id,p}`，`p=0` 为站点级；失败记 `{bad:1,t}`，7 天内不重试）。
- **当前实现口径**：单演员 DESC 直接打 `/performers/{uuid}/scenes`，不写整数缓存；该路径 404（站点级/已删）才回退——先解析 parent 整数 id，再不行按名字找**完全同名**的 parent，命中时 UI 显示「编号在源上查不到，已按名字匹配」。坏缓存只记 404，网络/超时/401 不记（本地网络抖一下不该让这个演员 7 天查不出东西）。
- 🔒 **场景里的演员性别有两个字段、拼写还不一样（2026-12-10 实测）**：站点级那条记录是 `performers[].extra.gender`（**单数**），父级档案是 `performers[].parent.extras.gender`（**复数**）。只读前者会漏掉一批——200 场抽样 183 个演员实例：前者 149（81.4%）、后者 108（59.0%）、两者合并 158（86.3%）。漏掉的直接表现是「场景弹窗不着色 + 共演把男演员当未知放行」（实例：Hoby Buchanon，extra null / parent.extras "Male"）。`tpdbScene()` 现按 `extra.gender` → `parent.extras.gender` → `parent.gender` 取第一个非空、统一走 `tpdbGender()`。剩下 13.7% 是源上真没填，按「未知保留」处理；**别去逐条补查**：GraphQL `findPerformer(id)` 单条有值，但两个源都没有批量接口（TPDB 的 `PerformerQueryInput` 没有 `ids` 字段，`names` 只接受单个 String；StashDB 的 `names` 同样只接受 String）。改这两条字段后记得升 `CACHE_KEY_VER`（旧缓存里 gender 是空的）。
- `per_page` 上限：`/scenes`、`/movies` **25**（2026-12-08 起，自学习不写死）；`/performers` 等 100。`total` 封顶 10000，`page > 100` 数据错乱；`date` 与 `orderBy` 可同时给。`/changes` 只回溯 14 天，不能当全量增量源。
- 翻页上限 `TPDB_MAX_PAGES_BATCH = 6` 页 + 时间预算 `TPDB_BATCH_BUDGET_MS = 10000`：**页数是「整批共享」的**，不是每个演员单独算——一批演员，第 1 页把这批人一起查，第 2 页起只补还没够的人，6 页烧完（或 10s 到点）就置 `truncated=true` 收工。当前上限 = 6 × 学到的 per_page（25）= 150 部。超预算按截断处理，页头出 `TPDB 已达上限` chip。
- **一批能塞多少演员（2026-12-09 实测）**：`performers[_id]=` 多键 OR，插件用**数字 id**（约 20 字节/个），`TPDB_PERF_BATCH = 400`（URL ~8KB）；900 个 18.5KB 仍 200，卡的是约 24–25KB 的 `431 Request Header Fields Too Large`（500 个 uuid 就撞上）。因此 `tpdbSinceScenes` 遇 431 走 `runSplit` **折半重发**（400→200→100→50→25，到 25 还 431 才判这批失败，不无限拆）。GQL 源不受影响，仍是 `PERFORMER_BATCH = 100`。源站**不截断 OR 列表**（把已知有片的 id 放最末尾仍能命中）。
- **限速是「次数」不是「流量」（2026-12-09 实测）**：连发 16 条 `per_page=1`（9.7KB）前 8 条 200、后 8 条全断 → 桶约 10 条/10 秒；断连 9.7s 后恢复；**4 条同时起飞必被掐**，2 条/1.2s 与 3 条/1.2s 能过。故 TPDB 单独一道闸 `TPDB_GATE_DELAY = 900ms`（≈1.1 条/秒，其它源 gap 仍为 0），且同一页的多条 URL（工作站点维度是 4 条）改**顺序发**，不再 `Promise.all`。稳态安全速率约 0.8–1.2 条/秒，`_boxRateLimiter(3, 300)` 只管其它源。
- **被掐断后的重试要等满恢复窗口（2026-12-09 实装并实测）**：通用软重试是 `BOX_SOFT_RETRY_MS = 1500`，但这个源断连后要 ~9.7s 才恢复，1.5s 重试等于原地再撞一次墙。TPDB 单独用 `TPDB_NET_RETRY_MS = 10000`（`tpdbGet` 的 ctx 自带 `softWait`，其它源仍 1.5s），并且这段等待**从 `TPDB_BATCH_BUDGET_MS` 里剔除**（`tpdbSinceScenes` 的 `waited`），否则「断连 → 等 10s → 重试成功」会被算成翻页超时、误报 `TPDB 已达上限`。带 `softWait` 的调用方按「等完还剩 `BOX_MIN_RETRY_ATTEMPT_MS = 5000` 就试」判定，不能沿用「必须塞下完整一次单次超时」——演员批次单次超时是 35s，10+35 已经超 45s 的调用预算，那样永远不重试。网络/超时/解析类错误不再走 `fetchPage` 的即时二次重试（`tpdbGet` 已经等过），5xx 仍保留即时重试。
- 站点维度比演员慢（同一批数据翻页更多）：老口径（per_page=100 时代）实测 500 条 19.3s、加预算后 9.8s / 300 条；现在页更小、页数更多，同一条数要多花 4 倍请求。

### 站点有层级，`sites[]` 查父站点必然是 0 条

TPDB 的站点是两层结构，网页导航也分两个入口：**`Sites`**（厂牌，如 ManyVids `5502`）和 **`Performer-Sites`**（演员在该厂牌下的个人页，如 `Manyvids: Lizzy Maestro` `75219`，`parent_id=5502`）。子站点的 `parent_id` 指向上级，上级的 `parent_id` 为 `null`。

- **父站点自身没有场景**：ManyVids 网页上直接写着 `Scenes 0/0`，主体是 `Sub Sites`（`Showing 1 to 18 of 26,476 results`）；I Want Clips 有 19,921 个子站点，父站点 `/sites/{id}/scenes` 也是 0。场景全部挂在子站点上。
- 所以 `sites[<id>]=x`（精确匹配 `Site` 这一层）对父站点**永远返回 0 条**——这就是"工作室场景拉不出来"的根因，与网络、key、分页都无关。
- **正确路径**：`/scenes?site_id=<整数id>&site_operation=Site%2FParent`。语义实测：
  | 站点 | Site | Parent | Site/Parent |
  |---|---|---|---|
  | ManyVids 5502（父） | 0 | 10000（顶格） | 10000 |
  | Manyvids: Lizzy Maestro 75219（子） | 563 | 0 | 563 |
  | Czech Casting 449 | 2086 | 3007 | 5093（= 相加，验证通过） |
  | Tushy 3417（子） | 689 | 689 | 689（**不膨胀**） |
- **`Site/Parent` 不要换成 `Site/Parent/Network`**：后者在测过的 6 个厂牌上与 `S/P` 完全一致，但在 Czech Casting 上多出 611 条（`Network` 的边界不明确），有把兄弟品牌混进来的风险。
- **`site_operation` 只认单值 `site_id`**：和 `sites[]` deepObject 同时给 → 返回 0 条；`site_id` 传两次也不 OR。站点维度只能一个站点一个请求（演员维度仍用 `performers[]` 批量）。
- 父站点场景量常见过万，`total` 会顶在 10000，靠 `date` 窗口 + 页数上限收窄；命中上限时 UI 要提示截断。
- **聚合回来的场景挂在子站点上**：`site_operation=Site/Parent` 返回的每条场景，`site` 字段是它真正的子站点（`Manyvids: AriaNicoleXXX` 之类），不是被查的父站点。总览按 `scene.studio.id` 分组，不归位就会把 500 条片拆成几百个「工作室」、并把每工作室上限一起冲垮。适配层把场景的 `studio.id` 覆盖成被查的 uuid（`tpdbSinceScenes` 用 `byId` 对应，`tpdbIdPage` 用 `tpdbStampStudio`），`discover.js` 缓存版本同步升到 `.v3`。
- **401 先查 key 指的是哪个源**：`config.yml` 的 `stash_boxes` 里 key 必须与 `endpoint` 配对。用「先找 theporndb、再往回抓最近的 apikey」的写法会拿到上一个 box（javstash 的 JWT，185 字符 vs 真实 TPDB key 48 字符），请求发得出去但大面积 401，看上去跟限流一模一样。换对 key 后 15 次连打 0 次 401（6.6s），说明 TPDB 没有这个速率限制。稳定 401 仍有个别站点级特例（Adult Candy Store `5995`），重试无用、只能跳过。

### 演员没有层级坑，但有同名分裂

- **parent 记录本身就是全量**：`/performers/{id}` 返回的 `site_performers[]`（站点级记录）逐个打 scenes 全是 0 条，父记录自己 59 条 —— 演员维度不需要像站点那样做子树聚合。
- **同名分裂是 TPDB 侧的数据问题**：`/performers?q=Emma%20Reed` 返回 6 条同名 parent，片量 59 / 1 / 105 / 2 / 71 / 0；stash_id 解析到的那条（`467421`）只有 1 条，`disambiguation` 是「Brunette, c2018, MVGCash」。插件只认 stash_id，显示 1 条是如实反映，不是 bug。**不要自动合并同名**：同一批结果里 `97320` 已有 105 条但 aliases 是 `Emma FTV / Laveah Smart`，明显是另一个人。
- 真正 0 条的演员也存在（Emiru Natsumi Saki `261004`，名字搜到的仍是同一条、0 条场景），UI 不该把这种情况当失败。

### 加入库（sceneCreate）：三个源都验过，坑集中在封面和标签

复现脚本 `verify_add_to_library.py --source stashdb|javstash|theporndb`（dry-run 默认，`--apply` 写库，`--cleanup` 删场景）。

- **封面不能进 `sceneCreate`**：Stash 会同步下载外链图，拉不动时整个 mutation 报
  `processing cover image: ...`，场景一条都建不出来。改成先建场景、再 `sceneUpdate{cover_image}`，失败只丢封面；`performerCreate` 的 `image` 同理，失败降级成不带图。
- **封面 URL 要按「谁托管」排序，不能照源给的顺序**。stashdb/javstash 的图在源站自己的域（`stashdb.org/images/*`、`javstash.org/images/*`），稳定；TPDB 的 `image` 字段是**抓来的外站直链**，26 个域名里 13 个下载失败（`ods.manyvids.com` 404、`cruel-handjobs.com` 直接断连），而 TPDB 自家的 `background.full`（`cdn.theporndb.net`）和 `poster`（`thumb.theporndb.net`）26/26 可用。`tpdbScene` 已把候选顺序改成 background → poster → 外站 image，入库时按候选链最多试 3 个（第一个失败不代表全失败）。同一张图实测：外站直链 `http error 404`，TPDB CDN 成功。
- **标签不能逐个 `tagCreate`**：本地库把英文名挂在中文标签上做别名（「金发」的别名含 `Blonde Hair (Female)`），逐个建会报 `name 'X' is used as alias for 'Y'`，实测 10 个标签丢 8 个。改成一次 `findTags(filter:{per_page:-1}){tags{id name aliases}}` 建 name+alias 索引，命中就不建。
- **全量索引也可能漏别名**：库在后台扫描时新标签陆续出现，索引建好之后才入库的标签查不到，`tagCreate` 又被别名拒掉，标签就丢了。`findOrCreateTag` 在建失败（或返回空）时按 `q=<name>` 回查一次，把别名占用的标签认回来。
- **演员头像直接给 Stash URL，别在浏览器里转 data URL**：`performerCreate.image` 两种都收，但浏览器 `fetch` 要 CORS，stashdb / javastash 的图没有 CORS 头，转 data URL 会静默失败、演员建出来没头像。现在先交 URL（Stash 服务端下载），失败才回落 data URL，最后无图。实测三源都能落头像（`image_path` 非空）。
- **场景内演员的 `id` 是站点级记录**，本地 stash_id 要用 `parent.id`（`tpdbScene` 已按此取）。本地没有这个编号时按 `performerCreate` 补建并带 `stash_ids`，否则加入的片显示「无演员」。新建工作室同样要带 `stash_ids`，只有按名字撞到已有工作室时才不写（不改用户既有数据）。
- **三源实测结果**（测试库 `localhost:9999`，每源一条未拥有场景，跑完即删）：stashdb `START-649` / `SDJS-383`、javstash `DSUVR-010`、theporndb `92c840f9` 全部建库成功，stash_ids / 演员 / 工作室 / 标签（5/5、10/10、9/9）齐备，封面均落在成功候选上，回查 `stash_id_endpoint` 命中 1。

## 本地存储（localStorage）实测（2026-10-29）

脚本：`probe_localstorage.js`，在页面上下文跑，输出占用 / 配额 / 版本孤儿三段。

```
cd E:/stashAPP/devtools
MSYS_NO_PATHCONV=1 python stash_dev.py eval \
  "$(cat /e/Temp/stash-jav-tools/stash-testkit/tests/stashDiscover/probe_localstorage.js)" \
  --path /plugins/stashDiscover --settle 3
```

- **配额**：已经用了 719k 字符时，写入 4,000,000 成功、5,000,000 抛 `QuotaExceededError` → 上限约 **5.24M 字符**（与 `CACHE_BUDGET_CHARS` 注释一致）。探针会临时写入再删，不动既有键。
- **键位语义**：场景缓存是 `SSD:dp:<host>:<family>.v3`（`cacheKey`；2.9.3 起这条键在 IndexedDB 里，见下一节）；已读 / 关注 / 未读 / 轮询（`read.v1` `follow.v1` `unread.v1` `poll.v1`）都是**全局键**，无 host 前缀。
- **`cacheInvalidate(host)` 删的是 `SSD:dp:<host>:` 前缀的全部键**（刷新按钮 / 切源时调用）。任何「不能丢」的数据都不能带 host 前缀，否则一点刷新就没了。
- **升级孤儿实测 580,525 字符**（占插件存储 698,846 的 83%）：`javstash:newScenes.v2` 410,160、`javstash:studios.v2` 98,368、`theporndb:trending.v2` 36,567、`javstash:trending.v2` 35,061。成因：`cacheWrite` 只清「同 host + 同 family」的旧版本键，某个源升级后再没被访问过，旧条目就永久滞留。
- **孤儿判定不能用 `.v\d+$`**：`owned.v1` / `linked.v1` / `follow.v1` / `unread.v1` / `poll.v1` / `trendingPerf.v1` 的 `.v1` 是各自存储的版本号，不跟 `CACHE_FMT` 走，按后缀粗暴匹配会误删用户数据。只认 `SSD:dp:<host>:{newScenes|trending|studios}.v<N>`。
- **单条快照体积**（做预算时用）：场景 259 字符（TPDB 50 条均值，最大 326），加前 4 位演员名 290；演员 151 字符（本机 115 位，中位 155），源侧头像 URL 另加约 60。
- 验收基线：孤儿清扫后 `orphanChars` 应为 0，`SSD:*` 由 698,846 降到约 118,000。
- **已落地（discover.js `sweepOrphanCaches()`，挂载发现页时跑一次）**：实测 `SSD:*` 699,353 → **118,828**、总占用 719,415 → 139,061、`orphanChars` 580,525 → **0**，与预估一致。
- **读时 shape 校验**：`saneCacheEntry()` 逐条丢弃坏场景（非对象 / id 不是非空字符串），全部坏才当 miss。探针 `probe_cache_shape.js`：混入 `{title}`/`null`/`42`/`{id:""}` 后仍走 `fresh` 且好条目全留；全部坏则返回 `fromCache:"network"`，两种情况都不抛异常。
- **`stash_dev.py eval` 踩坑**：`cmd_eval` 原先用同步 `Runtime.evaluate`，返回 Promise 的表达式会被序列化成 `{}`。已改为走 `eval_async`（`awaitPromise:true`），async 探针才能拿到真实值。
- **演员页发现 tab 的工具栏：只有 `ssdDisplayMode`（grid|list）落 localStorage**（2026-11-15 实测）。排序字段/方向、每页个数、搜索词、卡片大小滑块**都不落盘**；它们只活在内存快照 `_tabSnap`（`stashDiscover.js` `TAB_SNAP_TTL_MS` = 10 分钟）里，随 `currentPage`/`cachedMissing` 一起存、离开演员页再回来还原，刷新即回默认（40 / 日期）。实测量法：改 perPage=80 + 排序「标题」→ localStorage 键列表前后完全一致 → 重启浏览器后 UI 回默认。

## 缓存与共享元数据的落点（2.9.3 起，2026-12-01 实测）

**场景缓存搬进 IndexedDB，键名不变**：库 `ssdDiscoverCache` / store `cache` / `keyPath=key`，
记录 `{key, host, family, at, bytes, gz, payload}`，`key` 仍是 `SSD:dp:<host>:<family>.v6`。
`payload` 优先 gzip 成 ArrayBuffer（`gz=true`），浏览器不给 `CompressionStream` 就存原文（`gz=false`）。
localStorage 里只留「写失败的回退」，正常情况下缓存键一个都不该有。

- 实测：javstash `newScenes` 335,594 字节（≈原 JSON 的 1/4）、`trending` 59,588 字节；六条记录合计 658KB。
- 冷启动 `fromCache=fresh` 出数 **14ms**（同一份数据走 localStorage 时代是百毫秒级）。
- 上限 `IDB_CAP_BYTES=32MB`，按 `at` 最旧淘汰到 80%；`IDB` 整个被禁用时写回
  `SSD:dp:<host>:<family>.v6`，IDB 恢复后下次启动自动迁回（`migrateLocalCaches`）并删旧键。
- 键版本仍是 `.v6`：搬仓不改格式，旧缓存接管、不清用户数据。

**`.v7`（2026-12-02）只改了缓存里的内容，不改落点**：批量 `queryScenes` 不再带演员头像
（`performers{as performer{id name gender}}`），所以 `perfIndex` 里的头像只剩 TPDB 与旧缓存才有；
不升版会读到「一半条目有图、一半没有」的过渡数据，故整族升到 `.v7`（场景缓存与 `coAvatar` 一起）。

- **`coAvatar` 是独立一族、独立键**：`SSD:dp:<host>:coAvatar.v7`，`{fmt:1, fetchedAt, map:{stashId:url}}`，
  TTL = `CACHE_TTL_MS`（12h，跟场景缓存同代），按源累计 cap 200（≈25KB）。
  `cacheWrite(newScenes)` 之前同步作废它，`cacheInvalidate(host)` 也一并清；它不占场景缓存的
  payload 预算。别把它当「其他列表的演员头像源」复用。
- **批级暂存（内存，不落盘）**：整屏分几批 `queryScenes` 时，成功的批放进 `_batchStore`
  （TTL 10min / cap 60 / 按 host+查询签名），失败的批不写缓存、不渲染；重试只补失败批，
  进度从暂存命中数起跳。它是「重试体验」的实现细节，不是新的一层缓存。

**2026-12-02：数据缓存全部收进同一个 IDB store，localStorage 只留偏好与页面状态**。
`owned.v1` / `linked.v1`（入库键集合、库内演员快照）、`trendingPerf.g:<性别集合>`（热门演员榜）、
`coAvatar.vN` 原先各自走 localStorage，现在都落到 `ssdDiscoverCache/cache`（键名不变、仍可 gzip），
统一用一对通用读写 `idbJsonGet(key, maxAge, host, family)` / `idbJsonPut()`：读不到就退回旧
localStorage 键并把那条搬进来删掉；`init()` 里再扫一遍残留（`migrateSmallCaches`）。

- 验收：页面加载后 localStorage 的 `SSD:dp:*` 只剩 `prefs` / `import.v1` / `notify` /
  `follow.v1` / `read.v1` / `read.seeded.v1` / `ignore.v1` / `unread.v1` / `poll.v1`
  （偏好与服务端镜像/页面状态，同步读、不能异步化；另有 `ssdDisplayMode`、`ssd.banned` 这类
  不带前缀的开关键）；IDB 里能看到 7 条以上记录：场景四族（`.v7`）+ `owned` + `linked` +
  `trendingPerf` + `coAvatar`。
- 不再按字符预算拒写：`LOCAL_OWNED_BUDGET` 只留作异常大的提示（IDB 侧由 32MB 上限统一淘汰）。
- 主 JS 里还有两处小映射（`ssd.box.epAlt` 端点等价写法、TPDB 编号映射）留在 localStorage：
  它们在任何页面（含演员页）都可能被同步读到，异步化得不偿失，见 PITFALLS「首页查询链路」末条。

**四份共享元数据写在 plugin-data**：`<Stash 配置目录>/plugin-data/stashDiscover/meta-<name>.json`，
`name ∈ follow | ignore | gender | read`，每份 `{rev, data}`，临时文件 + `fsync` + `os.replace`。
插件操作 `meta_get` / `meta_put`（参数扁平 `{mode,name,rev,data}`），`rev` 不匹配回
`{ok:false, stale:true, rev, data}` 让调用方合并后重写。
读 `meta-read.json` 的 `rev` 与 `marks` 是判断「到底写进去没有」的最快方式。

- 设置、未读计数、轮询时间戳继续留在浏览器；元数据不再以本地为准。
- 已读失败 = **整批作废**：这一批从内存与 `SSD:dp:read.v1` 一起撤掉，弹一次带原因（超时 / 文件被占用 /
  无写权限）的提示，只有点「重试」才重发；关弹窗、`pagehide`、重开页面都不补传。
- 成功不弹提示：卡片未读红框消失本身就是「已读」。

## 忽略记录（`SSD:dp:ignore.v3`，2026-12-10 改；上面 v1 的描述只作历史）

- **本地只存 id**：`{v:3, rev, trimmed, eps:{"<endpoint>":{s:["sceneId"], p:["stashId"]}}}`，
  按源分组、组内不带 endpoint 前缀。内存仍是扁平 `"endpoint:id" → 1`（普通对象，不是 Set），
  `isSceneIgnored` / `Object.keys()` 等调用方零改动。1 万 + 1 万实测 **780,150 B**。
- **权威在服务端**：`plugin-data/stashDiscover/meta-ignore.json` = `{rev, updatedAt,
  data:{scenes:{扁平键:快照}, performers:{…}, trimmed}}`；淘汰（各 1 万）、搜索、分块取数都在服务端。
- **开页只校验 rev**：`meta_query{limit:0}` → 本地 rev 相同就直接用；不同或本地为空才
  `idsOnly:true` 拉整份 id 集（780 KB）。服务器为空且本机有 v2/v1 旧快照时才 `meta_put` 整包推。
  这条 `limit:0` 的响应带 `"peek": true`，且 `trimmed` / `total` 回 0 —— **只保证 `rev`**；
  服务端读文件头取 rev，不解析整份（前端也只读 `rev`）。要 `trimmed`/`total` 真值得用 `limit>0`。
- **写**：一切走 `meta_merge`（add/del），按 `IGN_BATCH_BYTES=300000` 字节切批；stale 时用服务器
  ids adopt 后重放本批一次。`putAll` 只留给迁移路径。
- **管理页取数**：`meta_query{kind,q,offset,limit}` 一块 96 行；`q` 用 `ign_norm`
  （NFKC + 去分隔符 + 小写）在服务端子串匹配。
- **v2 → v3 迁移**：v2 = `{v:2, eps:{<endpoint>:{scenes:{id:快照}, performers:{…}}}}`，
  迁成 id 集后删旧键。注意层级是 `eps → endpoint → 类型`（写成 `eps.scenes` 会读到空，见 PITFALLS）。

## 忽略记录（`SSD:dp:ignore.v1`，2026-10-29 实测，历史）

- **键位**：全局键，`{ scenes:{}, performers:{}, trimmed:N }`。键名格式与 `read.v1` 一致 = **完整 endpoint + ":" + id 小写**（如 `https://stashdb.org/graphql:01a13457-…`），不是 host。带 host 前缀会被 `cacheInvalidate` 一刷新清空。
- **场景快照实测 194 字符**：`{at,title,date,code,cover,studio,p[前4演员名]}`。3,000 条约 580KB，在 1,000,000 字符预算内。
- **硬上限实测**：注入 3,200 条（869,200 字符）后再忽略 1 条 → 写回 3,000 条、`dropped:201`、`trimmed:201`，淘汰的是 `at` 最小的那批，新记录保留。
- **三处生效点**（探针 `probe_ignore_scene.js` / `probe_ignore_poll_stub.js` / `probe_ignore_ui.js`）：
  - `filterPipeline` 入口剪：6 部 → 忽略 1 部 → 5 部，撤销回 6 部；
  - 导航轮询：合成 3 部场景（命中数 4）→ 忽略 1 部变 3 → 忽略该演员变 1 → 再忽略另一演员变 0；
  - 卡片即时消失：弹窗里忽略后 5 张卡 → 4 张。
- **单条忽略交互**：弹窗主按钮区最右「忽略」+ ban 图标；第一次点击只 arm（文案变「确认忽略？」，不写记录），第二次才落库，然后弹「已忽略「片名」· 撤销」toast（4 秒）。
- **本机网络限制**：当时 `fetch('https://stashdb.org/graphql')` 直接 `Failed to fetch`（代理不可用），所以真实轮询无法联测；用 `window.fetch` 打桩喂合成场景验计数逻辑，属环境噪声不是代码问题（用户明确要求别据此改产品）。
- **探针清单**：`probe_localstorage.js`（占用/配额/孤儿）、`probe_cache_shape.js`（读时校验）、`probe_drill_layout.js`（关注截断/钻取分页/工具栏宽度）、`probe_unread_drill.js`（钻取记已读）、`probe_ignore_scene.js`、`probe_ignore_poll_stub.js`、`probe_ignore_ui.js`。

## 忽略快照字段与导出结构（v2.6.0 定稿，此后只加不改）

字段表见插件 `README.md`「忽略记录」一节 —— 定稿结论是**一个都不用删、没缺**：
场景 7 个（`at/title/date/code/cover/studio/p`）、演员 7 个（`at/name/image/alias_list/
country/birthdate/gender`），每个都有明确的读取点（卡片 / 弹窗 / 搜索）。

改动只有三条，都是防浪费配额与防静默丢数据：

- **`IGN_TEXT_CAP` 截断**：title 200 / studio 80 / code 40 / date 20 / name 120 / alias 60，
  写入与导入两侧都套。**URL 不截** —— 截断等于断链，`onerror` 兜不住半个 URL。
- **导入版本握手**：`version > 1` 照读已知字段、回报 `fileVersion` 让 UI 提示，不猜新字段。
- **无效条目计数**：键不是 `endpoint:id`、值不是对象 → `invalid++` 并在 toast 明示，
  以前是静默 `return`。

导出顶层固定 `{version:1, exportedAt, trimmed, scenes, performers}`；`exportedAt` / `trimmed`
只给人看，导入不读。回归跑 `probe_ign_export.js`（会临时清空记录、跑完还原）。

## 发现页缓存只到「卡片级」，不等于详情（2026-10-30 核对，v2.6.2 压缩过）

> 存储位置 2026-12-02 起是 IndexedDB（见上一节），本节讲的是 payload 形状与上限。

- 12h 新鲜期（`CACHE_TTL_MS`），7 天 SWR 兜底，单族上限 **8000 条 / 8M 字符**（`CACHE_SCENES_CAP` / `CACHE_BUDGET_CHARS`；localStorage 回退另按 3.2M 重建）。超预算**按比例一次削到目标条数**（`floor(room*0.98/per)`），不再按 0.7 瀑布反复裁。
- 存的是**卡片投影**：id / title / code / release_date / duration / director、details（截 400 字）、
  studio{id,name}、performers（去重成 id，`perfIndex` 只留 name + 首图）、**tags（下标数组）**、
  images（**前 3 张**，`CACHE_IMAGES_PER_SCENE`）、urls（只留 url，没有 site 名）。
- **tags 走「全源去重词典 + 下标」**（v2.6.2）：`tagDict: ["Masturbation", …]` 全源只写一次，
  场景里只留 `tags:[0,1,2]`。原因：`[{name}]` 形态下每条 24 个 tag 是 528 字符，**名字本身只占
  239，另 289 是每元素 12 字符的 `{"name":"…"},` 壳**。改完同一条 97 字符（stashdb），同一条
  trending 缓存 60779 → 44808 字符（-26.3%）。**不升 `fmt`**：老条目 `tags[0]` 是对象、新条目是
  数字，`hydrateCacheEntry` 靠「有没有 `tagDict`」判别两代 payload；还原成 `[{name}]` 后上层
  （`planSceneImport` 等）一行都没改。`tagDict` **不做裁剪收窄**：词典才几十 KB，而 remap 下标
  要给 `store` 存快照（`build()` 会被预算循环调多次），不值。
- **`totalSeen` + 「缓存不完整」chip**：`cacheWrite` 把裁剪前条数写进 payload，读时
  `scenes.length < totalSeen` 就判被裁。UI 在 `.ssd-dp-pcount` 旁挂 chip（title 写「只存下最新 N 部
  （共拉到 M 部）」），点了走 `doRefresh()`。老条目没这字段 → 当完整。
  **chip 文字用 `--sx-tx2` 而不是 `--ssd-warning`**：后者当文字色在浅色主题下对比度只有 2:1。
- **别和页头 `TPDB 已达上限` 混用**（2026-12-09）：两者语义相反 —— 「缓存不完整」= 本地装不下、重拉能补，所以是按钮；「已达上限」= 源站只给到 6×per_page、重拉补不回来，所以是不可点的静态 chip，挂在页头 `.ssd-dp-chips`，只按 `viewDataKeys(_dp.view)` 显示，不进 `pagerBar`。
- 预算账（单条实测 1.2–1.6KB 原文，按 20 部/源投影重算）：stashdb 1235 → 索引化后 788 字符/条；
  javstash 801 → 726；TPDB 1306 → 1181。按 8000 条上限折算：stashdb ≈ 6.3M、javstash ≈ 5.8M，都在 8M 内；
  TPDB ≈ 9.4M 会先撞预算，实际约 6,700 条被削（`totalSeen` 记裁剪前条数 → 出「缓存不完整」chip）。
- 场景详情弹窗**读**这份：一打开就用 `item.scene` 渲染详情区，所以不是空白转圈。
  但入库要完整字段（完整简介、标签 id、演员档案、源链接站点），必须再拉一次 `findScene` ——
  这是分层，不是重复。**场景详情不做短时缓存**（用户 2026-10-30 明确否掉），每次打开请求一次。
- 演员侧是另一回事：`boxPerfDetail` 有 10 分钟缓存，因为弹层和入库预览要的是同一份全字段。
- 刷新按钮 = `cacheInvalidate(host)`（删该源全部缓存键）+ `invalidateLocalMemos()` + 清图片失败
  负缓存，然后「四族主数据集 + 当前视图的次级榜单」`ensureData(keys, true, prio, quiet)` 绕过缓存重拉。
  停在累计热度页时键数是 5（多一条 `popular`），`quiet` = 旧内容原地
  留着、模块不换骨架，数据到了就地换；`_dp.d / _dp.fetchedAt` **不清零**（只有失败的那一份才摘掉，
  模块换成「错误 + 重试」）。

## 刷新过程中的界面反馈（2026-11-15，2026-12-02 改失败口径）

主动刷新**不清卡、不上骨架**：旧卡是有效内容，清空只证明「动作发生了」、证明不了「数据是新的」
（12h 窗口内源端没新片时，清空再填回一模一样的卡更像 bug），而失败时清空等于把可用内容炸掉。
三个信号代替：

- 页头 `statusText()` 是唯一出口（`syncChrome` 与每分钟的相对时间定时器都走它，各写一份必然互相覆盖）：
  `更新中 2/4`（停在累计热度时 `2/5`，分母 = `refreshKeys.length`）→ 结束后
  `刚刚更新 · +3` / `· 无新增`。
  **结果类后缀 10 秒后自动退回纯时间**（`REFRESH_NOTE_MS`）；失败类不带 `until`、常驻到下次
  全部成功（`clearFailNoteIfRecovered`）。
- 总览按模块降到 `.5` + 图标换成模块色散射圈（`--ssd-mod-c`，`svg` 与 `::before` 共用），
  数据集落地模块整块重建即亮回（`ssd-sec-brighten`）。一个模块要等它**全部**依赖的数据集
  （`MODULE_DEPS`）：发现演员同时吃 latest 与 trendingPerf，只按 `MODULES_OF_DATASET` 会提前亮。
- 钻取/列表视图没有模块头，只有 `content.is-refreshing` 整片降暗；设置页与已忽略管理不降。

新增数只在**内存里有旧快照**时才算（`datasetSceneIds` 差集，三个场景族合并去重；`trendingPerf`
是演员榜、不计入）。首次进入直接点刷新不显示 `+N` —— 按空集合比会得到「+187」。

### 🔒 数据集返回值必须带 `fetchedAt`（2026-12-10 实测回归）

刷新收尾判「这一集有没有落地」只看落地时间戳：`landed = (_dp.dsAt[k] || 0) >= _dp.lastRefreshAt`，
而 `_dp.dsAt[k] = r.fetchedAt || 0`。任何一个数据集漏掉 `fetchedAt`，它每一轮都会被判没落地 →
页头常驻「刷新失败」+ 该模块降暗，**取数本身其实全成功**。

- 多次踩点：`trendingPerf`（`getTrendingPerformers` 的缓存命中与网络两条返回都漏），表现是 TPDB 源
  每次刷新都「刷新失败」、「发现演员」灰掉，而 TRENDING/演员批/studios 三个调用全 200。
- 新增数据集时照抄这条契约，别只把 `fetchedAt` 写进缓存 payload 就以为完事。

### 页头统计栏：加载中可以空，失败不能空（2026-12-09 实测）

`syncChrome` 渲染三枚 chip（`N 个场景 · N 位演员 · 源 X`）的条件是「至少有一个数据集对象」。首屏取数失败时
`_dp.d[k]` 根本不会建（`ensureData` 的 catch 只写 `err[k]`），两侧同时失败就整栏清空 —— 页面上只剩错误卡，
和「还在加载」无法区分。论坛 #73 的截图正是这个形态（`3/4 failed` + 没有统计栏）。

- 现在只有「两边都没对象**且没有错误**」才清空（骨架态）。
- 失败态按 `—` 渲染，chip `title` 用 `headerSceneCount()` 的 `reason:"fail"` 给出「这一轮没能从数据源取到内容」。
- 源名在两侧都失败时没有 `srcObj`，退到 `dpPrefs().source`（下拉存的 endpoint）；都取不到写 `—`。不要调 `resolveBase`，无源时会抛。

实测（CDP 阻断三个源站 + 清 `SSD*` 与 `ssdDiscoverCache` 后冷启动）：失败态
`— scenes · — performers · DS StashDB` + `4/4 failed`；对照轮成功态 `23 scenes · 16 performers · DS StashDB`，无回归。

### 刷新失败：手动与静默两套口径（2026-12-02 实测定稿）

| | 手动刷新（点按钮） | 静默刷新（SWR 后台） |
|---|---|---|
| 缓存 | 开刷即 `cacheInvalidate` 清源缓存（预期） | 不清，最长留 7 天 |
| 旧数据 | **保留** `_dp.d[k]`，清掉 `err[k]` | 保留 |
| 画面 | 模块 `is-stale` 常驻 `.5`（无转圈，`is-busy` 只表示加载中） | 不降暗，怕弱网每次冷开都像故障 |
| 页头 | 红字「刷新失败」，常驻到全部成功 | 灰字「6 天前快照 · 更新失败」，下一次成功撤 |
| 重开页面 | 缓存已清 → 无卡、错误框 | 缓存还在 → 旧卡照常出 |

- 状态位：`_dp.stale[k]`，`true` = 手动失败（降暗 + 红字），`"soft"` = 静默失败（只灰字）。
  每集成功（`ensureData` then / SWR 回填）`clearStale(k)`，全部清完页头恢复。
- 真·没数据的失败仍走错误框 + `N/M 失败`（`finishBoot`/`doRefresh` 只在 `! _dp.d[k]` 时计 blank）。
- 文案必须极短且单行：`6 天前快照 · 更新失败` / `6d-old snapshot · update failed`、`刷新失败` / `Refresh failed`；
  `.ssd-dp-updated` 已 `white-space: nowrap`，实测 320px 窄屏仍单行（中文 120px、英文 169px，头部 259px）。

## 缓存过期后的首屏与页头时间（2026-11-15 实测）

- 新鲜期：场景四族（`newScenes` / `trending` / `popular` / `studios`）12h；热门演员榜 `trendingPerf.v1` **6h**，
  是独立键、独立 TTL。
- SWR 覆盖三条：`latest` / `trending` / `studios` 都会「先出 7 天内的旧缓存 + 后台静默重拉」。
  以前只有 `latest` 有，另两条过期就直接空等网络（实测工作室模块空白 6s 才出卡）。
- 后台那次的结果通过 `res.refresh` 交回 `ensureData` 回填（替换 `_dp.d[k]` + 就地换模块），
  当前页不用重进就能更新；以前只写缓存、界面永远停在旧数据。
- **页头「x 前更新」= `max(主数据集 fetchedAt)`**：`SECONDARY_DATASETS`（目前只有 `popular`）不参与，
  累计热度的时间只写在它自己那行（「发行时间」下拉右侧）。`getTrendingPerformers` 的返回对象里没有
  `fetchedAt`，所以热门演员榜同样不参与这个数字（实测：三族 3h 前、trendingPerf 13h → 重取完成，
  文案始终「3 小时前更新」）。要让它进统计得先补字段。
- 因此「没点刷新、十几秒后文案变『刚刚』」只可能来自 latest / trending / studios 里的一条走了网络
  （过期、回看窗口变了、换了数据源、刚清过缓存）；停在累计热度页时页头不会因为拉榜单而变。

## Jackett 结果的来源索引器（2026-10-30）

聚合搜索每条 item 自带 `<jackettindexer id="torrentdownload">TorrentDownload</jackettindexer>`
（标签无命名空间前缀，个别版本写作 `jackett:indexer`）。`torznab:attr name="tracker"` 在当前
Jackett 版本不输出，所以老的 `tracker` 字段恒为空串 —— 前端 meta 里那一段从来没显示过。
`_parse_torznab()` 改按子元素本地名 `endswith("indexer")` 抓取，写进 `indexer`（无 text 取 id，
再退回 tracker 属性）。纯 XML 解析，零额外请求。

- 前端渲染成标题下方的小标签 `.ssd-search-item-indexer`，meta 改 flex 排布；
  结果行底色是写死的深灰，标签用中性半透明而不是 `--sx-*`（否则浅色主题下是亮块压深底）。
- 回归：`probe_search_scroll.js` —— pills 数 = 行数、rowsWithoutIndexer = 0。
- 本机连测时 Jackett 偶尔整批返回 0 条（索引器超时、channel 里没有 item），隔十几秒重跑即可，
  不是解析问题 —— 空响应下 pills 自然是 0。

## 显示口径

- 品牌映射 BRAND_MAP：`javstash.org→JAVStash`、`stashdb.org→StashDB`、`theporndb.net→TPDB`（「在 xx 查看」按钮、来源角标统一）。
- **榜单名次角标与热门视图的排序锁定（2026-12-09）**：热门卡片的 `#N` 是**源站列表的原始位次**（`buildTrending` 按
  `entry.scenes` 下标赋值，在性别偏好与番号去重之前），所以编号会跳号 —— 跳号代表「有内容被本地规则剔掉了」，不是算错。
  只在 `trending` / `popular` 两个数据集上赋值与渲染（`decorateCard` 的 `opts.rank`）；列表模式没有封面角标位置，不显示。
  配套的排序口径：两个子 tab **默认「原榜顺序」**（`sortItems` 的 `hot` 分支＝保持传入顺序），下拉不锁，用户可改成
  日期 / 标题 / 演员数；改动只进会话内的 `_dp.popSort`，**不写 `prefs.sort`**，刷新页面回到原榜顺序 —— 与「最新 · 预告」
  的 `previewSort` 同一套。改排序后角标不重编号，`#N` 始终是源站站位。
- 弹窗滚动：点搜索时滚动一次露出 loading；结果原位替换不再滚动。
- **关注分组体的组内顺序（2026-12-08）**：「预告不计入统计」时已发布在前、预告沉底，预告块内部按档期升序；开关开启（预告当已发布处理）时**取消沉底**，整组纯按当前排序走（日期倒序，或「未读场景」下的未读优先）。只作用于关注组；`最新 / 热门 / 演员详情 / 工作室详情` 仍走 `sortItems` 的全局排序（所以「详情」里预告仍可能排在前面，两边顺序本就不一致）。组内不嵌翻页条，只铺前 `prefs.perPage` 条 → 沉底时分额先给已发布，提示「还有 N 部」时预告可能整段落在提示里（已发布数 ≥ 名额时必然如此）。实现见 `discover.js` 的 `previewLastList()`，**没有改 `sortItems`**。
- **预告的「未读场景」排序（2026-12-08）**：新增引擎键 `unread-asc`（未读优先 + 档内日期**升序**），只用于「最新-预告」子 tab（需开关开启）与总览「即将发布」模块；其余视图仍是 `unread`（未读优先 + 日期倒序）。下拉里只有一个「未读场景」选项，引擎键在 `sortItems` 调用点映射，避免 `sel.value` 对不上 option。
- **总览「即将发布」模块（开关开启）**：与关注页同一口径 —— 关注演员的未读预告标红、点开写已读（去掉 `readable:false`），「未读场景」时未读顶到最前。模块本身不做未来窗口过滤，所以红框密度会明显高于关注页（刻意如此）。
- **共同出演与性别偏好（2026-12-10）**：共演卡是**演员维度**推荐，不套 `scenePassesGender` 的「至少一个演员符合」。`buildCoStars` 里逐个判：`pf.gender` 已知且不在偏好集合 → 不推荐；未知 → 保留（TPDB 的 gender 覆盖率只有 10.7%，按「未知隐藏」会把整个模块筛空；本地 StashDB 唯一一条共演卡也是未知性别）。想复用偏好集合时用顶层 `genderFilterPrefs(dpPrefs())`，**不要用设置面板里的 `curGenders()`**，那是局部函数，取不到会抛 `curGenders is not defined`。

## 失败原因口径（2026-12-09 定）

- 错误分类只在取数层产生：`callBoxGQL` / TPDB REST 产出 `timeout / network / auth / ratelimit / blocked /
  graphql / parse`，并记进 `_boxFail`（按 host，5 分钟 TTL，只在「本轮请求开始之后」记下的才认）。
- 上层不许再自造 `ssdKind`：四处「取数返回 null」的位置统一走 `failOf(host, since, extra)`，
  从槽位翻回原始 kind；`extra` 目前只放批量进度（`已就位 N/M 批`，来自批级暂存，不代表全量重拉）。
- 页头只报「N/M 失败」，不堆原因；原因进模块错误框正文。一个模块依赖多份数据时按严重度取一条做正文
  （auth > ratelimit > blocked > graphql > parse/timeout > network），其余进 `title`。
- `auth` 文案明确写「检查 API Key，或账号是否已被源站禁用」；「源返回空」记 `blocked / empty response`，
  与「请求被拒绝」区分不开时也不落 `unknown`。
- 实测口径：阻断 stashdb → 六个模块 `Unreachable — network error (Failed to fetch)` + 页头 `4/4 failed`；
  401 桩 → `Auth failed … (HTTP 401)`。改前两者都是 `Unknown error (partial fetch failure)`。

## 不结算就永远不报错：两道看门狗 + 扫描闸（2026-12-09 定）

- 现象：数据源的 promise 既不 resolve 也不 reject 时，`finishBoot()` 因 `bootPendingCount()>` 0 永远早退，
  页头卡在「加载中 n/N」、`N/M 失败` 永远不写。**「不报错」是写错误那一步被挂在没结算的依赖上。**
- `BOOT_WATCH_MS = 60000`：每个数据集发起即 `armBootWatch(k, seq)`，到时写 `{ssdKind:"timeout"}` 错误对象、
  清 `loading`、拿掉 `refreshPending`、`bootDone/finishBoot/afterDataset`，并 `console.warn("[SSD] dataset stalled: …")`。
- 🔒 **`discover.js` 里不许写 `ssdError(...)`**：它只存在于主 JS（`stashDiscover.js`）的闭包，`discover.js` 里是未定义名，
  一调用就抛 `ReferenceError`。看门狗第一版就栽在这里——异常发生在清 `loading` 之前，这一条永远留在 `booting`，
  页头永久 `Loading 3/4`、不报错、不结算（2026-12-09 复现并修，改成直接造 `{ssdKind, message}`）。
  同理，看门狗函数体里任何可能抛错的调用都要放在清账之后，或整段包 try/catch——看门狗自己不能是需要被兜底的那个。
- `REFRESH_WATCH_MS = 75000`：覆盖更早一层（`doRefresh → refreshAll → resolveBase` 卡住），
  触发即 `refreshing=false`、`setRefreshNote(刷新超时, fail)`、`console.warn("[SSD] refresh stalled: …")`。
- 刷新途中数据集超时，看门狗自己写 fail 注记，不等收尾回调——「有旧数据」分支在回调里会把 `err` 折成
  降暗并清零，`failed` 计数落 0，最终显示 `no new`，与「超时」矛盾。
- 页头骨架期不再清空：`— scenes · — performers · DS <源名>` 一直保留，避免「还在查」与「全挂」共用空白。
- 演员/工作室 tab 扫描：`SCAN_BUDGET_MS = 45000`（2026-12-10 由 55s 收紧） 在**发下一页之前**判断，在飞那页让它跑完（最坏 ≈45s+15s）；
  触顶置 `scanOverBudget` → 视图态 `slow`（warn 面板 + 列表行提示「已等 Ns」），已取到的保留，可重试续取。
  页数上限见下节「分页口径实测」：tab 保持 50，发现页已压到 20。
- ⚠️ **45s / 15s 只是 tab 口径，不要外推到发现页**：`SCAN_BUDGET_MS` 与 `BOX_PAGE_TIMEOUT_MS` 都在 `stashDiscover.js`，
  只被 tab 的 `fetchBoxPage → callBoxSceneList(…, BOX_PAGE_TIMEOUT_MS)` 用到。发现页（`discover.js`）自带一套：
  `BOX_TIMEOUT = 20000`、`BOX_TIMEOUT_HEAVY = 35000`（`callBoxSceneList` 显式传 timeout）、`BOX_PAGE_SIZE` 分页、
  `BOX_MAX_PAGES = 20`（2026-12-11 由 50 收紧，见下节）。改其中一边的口径时先确认命中的是哪一套。

## 分页口径实测（2026-12-11，真实 key 直连源站 + 测试站刷新）

**先把三个不同的数分开，混起来就会得出错结论：**

| 名字 | 含义 | 现值 | 位置 |
|---|---|---|---|
| `PERFORMER_BATCH` | 一次查询塞多少个**演员 uuid** | 100（TPDB 400） | `discover.js:45` |
| `BOX_PAGE_SIZE` | 一次响应回多少**场景** | 1000 | `discover.js:47` |
| `BOX_MAX_PAGES` | 发现页翻页硬上限（防死循环） | 20 | `discover.js:48` |

- 「100 条每批」指的是**演员**；「1000」指的是**场景/页**。两者是两条轴，不能互相换算。
- 🚫 不要写「1000 条每批」——那是把两条轴混起来的说法（2026-12-11 本人踩过，据此还得出过错误结论）。

**per_page=1000 的实际成本（实测，带 `BOX_SCENE_FIELDS` 全字段）**

| 场景 | count | 本页返回 | 响应体 | 耗时 |
|---|---|---|---|---|
| 100 位高产演员 / 90 天窗 | 986 | 986（一页拉完） | **3.06 MB** | 3.2 s |
| 同上，仅取 `count` | 986 | — | 小 | 1.4 s |

- 1000 只是「上限」，不是「每批一定 1000 条」：默认 10 天窗 + 100 位演员通常几十条，一页就完。
- 成本在**单响应体积**与**重试粒度**（一页 1000 条失败就重取 1000 条），不在请求次数——页数少反而更省往返。
- 源站侧没有额外请求开销；stashdb / javstash 都认 `per_page=1000`（stashdb 回 986 条、javstash 回满 1000 条）。
  TPDB 例外：`per_page` 50/100 均 **HTTP 422**，硬上限 25。

**为什么演员批不放大到 1000（GQL 其实吃得下）**

实测 1000 个 uuid 的 `INCLUDES` 查询能过（仅 count 2.2 s，count=3408）。不放大是因为：
① 单页会到 3 MB 级；② 失败粒度变粗（all-or-nothing per batch，1000 人一批挂了重跑量是 10 倍）；
③ 批内翻页是串行的，3 并发 × 100 人 = 300 人在飞已经打满，单个大批反而没有并行度。
线上库实测（855 位演员 / 30 天窗）：9 批 → 12 次 `queryScenes`、17.7 s 跑完。

**工作室管线：`STUDIO_PAGE_SIZE` 100 → 1000（同日改）**

- 这条查询的 `count` 是**所有收藏工作室之和**，不是单个工作室——按「单个工作室最多 624 条/年」估余量会算错。
- 实测合并查询：10 个工作室 90 天 308 条 / 365 天 1276 条；20 个 90 天 698 / **365 天 2783**；30 个 90 天 922 / **365 天 3685**。
- 100/页 时 20 个工作室一年要 **28 页**、30 个要 **37 页**，会被 `BOX_MAX_PAGES=20` 截断；1000/页 → 3–4 页。
- 该管线要等全部页回来才渲染（没有渐进首屏），小页只是白增往返，总字节不变 → 直接对齐 1000。

**页数上限的分工**

| 路径 | 上限 | 理由 |
|---|---|---|
| 发现页（演员批 / 工作室） | `BOX_MAX_PAGES = 20` | 20×1000=2 万条；即使源偷降成 100/页也有 2000 条，是实测最坏值（100 位高活演员 90 天 974 条）的 2 倍 |
| 发现 tab（单演员/单工作室） | `TAB_MAX_PAGES = 50` | tab 走 TPDB 时 25/页，20 页只有 500 条会截断高产演员（最忙工作室一年 624 条） |
| TPDB 批量取数 | `TPDB_MAX_PAGES_BATCH = 6` | 6×25=150 条/批，另有 10s 批次预算 |


- 源列表 `_dp.boxes` 归**配置面**（2026-12-10 定）：只有 `ensureSourceList()`（渲染时按需补，最多 2 次、间隔 800ms，调用方只有
  `syncSourceSelect`）与 `refreshAll()`（点刷新时按当前配置重读并重置计数）写它，都直接读 `getStashBoxes()`。取数结果不再回吐源列表
  （`buildResult` 的 `boxes` 字段与两处 `_dp.boxes = r.boxes` 已删）——latest 一挂不该让下拉没有 option，也不该让旧快照盖掉新列表。
- 两个源下拉的回显都走 `resolveSource`（prefs → `preferredBox` → `boxes[0]`），回答「下一轮查哪个源」；「这轮数据出自哪个源」由页头 chip
  用 `d.source` 回答。切源一律 `ensureData(keys, true)`：force 换 seq，旧源在飞那一轮回来即被丢弃（不带 force 时会因
  `_dp.loading` 提前 return，旧轮照 seq 落地，下拉被弹回旧源而 prefs 已是新源——2026-12-10 实测复现）。

## 各视图的「已拥有」口径（2026-11-06 定）

- **最新 / 关注 / 工作室 / 演员发现 tab**：数据集按「未拥有」过滤，入库后条目消失（`buildResult` 的 `filterPipeline` 每次用新鲜 `ownedKeys` 重筛）。
- **热门**：**不过滤**。`buildTrending` 给每条打 `item.owned`（`ownedKeys[endpoint:stashId]` 或 `code:<番号>`），卡片左上角画「在库中」深蓝角标、列表模式标在标题尾部。理由：榜单位次本身有参考价值，剔掉后后面的片顶上来，热度顺序失真。
- 入库事件 → 按**当前视图**重算数据集（`ensureData(viewDataKeys(view))`），不是只清 latest/studios；热门重算后卡片留在原位、只是多出徽章。
- 详情弹窗的「加入库」：`item.owned` 为真时直接 `markActOwned()`（「在库中」+ disabled），不发额外查询 —— 除热门外，数据集本身已保证 item 不在库；真点下去时 `handleSaveScene` 的 `findExistingSceneId` 与提交层仍是两道兜底。
- 实测（javstash，2026-11-06）：热门 30 条全保留、其中 1 条 owned 带角标；入库新片后卡片仍在该位次、徽章出现、按钮变「在库中」disabled；最新视图同操作后卡片消失。
- **列表模式的徽章**（v2.6.15）：`在库中 / 库内演员 / 已忽略` 统一进 `.ssd-row-badges`，排在标题下一行、同一行左对齐（`gap:4px`，放不下才换行），不再挂在标题文字尾巴上。行高 100px、标题 21px，两行共 ~41px，仍垂直居中；标题会整体上移 8–10px，这是接受的观感。

## 关注角标（导航数字）口径

- 角标 = 当前数据源 + 窗口（`prefs.recentDays`，缺省 30 天）+ 关注演员的场景，按**场景×关注演员**计数；剔除预告（开关关时）、已读 `marks`、`ownedKeys` 与 `code:` 命中、未链接演员、忽略记录（`pollFollowed`）。
- 本地快照两条键：`SSD:dp:<host>:owned.v1` = `{fetchedAt, keys:{key:1}}`、`SSD:dp:<host>:linked.v1` = `{fetchedAt, performers:[{stashId}]}`（旧版单键 `local.v1` 会被 `migrateLocalV1` 拆开并删除）。**`performers` 是数组**，`pollLocalSnap` 按元素 `p.stashId` 转映射；当成对象读会得到空集 → 所有场景被剔除、角标恒 0（2026-11-03 踩过）。
- **两份快照 2026-12-02 起住在 IndexedDB**（`ssdDiscoverCache` / store `cache`，payload 是 gzip 的 ArrayBuffer，写入成功后删掉 localStorage 副本）。所以 `pollLocalSnap` 必须读 IDB 并用 `DecompressionStream("gzip")` 解；只读 localStorage 会恒为 null → 「已拥有 / 未关联」两道过滤实际全关，角标只会在打开发现页时被纠正（2026-12-08 确认并修）。轮询这边**不套**页面的 TTL（owned 10min / linked 1h）：6h 一次必然过期，读旧快照仍比不过滤准。`indexedDB.open` 不带版本号，避免页面升 `IDB_VER` 后这里 `VersionError`。
- **源的口径（🔒 2026-12-08 锁定）**：yml `preferredBox` 管演员页/工作室页的发现 tab，并作为发现页首次打开（`prefs.source` 空）时的默认源；发现页源下拉 `prefs.source` 管发现页查询。**一律按域名比**：`prefs.source` = endpoint 全等；`preferredBox` = endpoint 子串（同演员 tab）。box 名只用于下拉展示（`brandNameForEndpoint`），不参与匹配。轮询：source 有值但匹配不上 → 不发请求、不写 `poll.v1`、角标保持；source 空 → preferredBox → `boxes[0]`。
- **轮询前先对一次服务器**（2026-12-08）：过 6h 节流、发请求之前先 `sharedPrefsSync()` + `dpMetaGet("follow")`，把别的设备改过的源和关注名单拉到本地再算 —— 每 6 小时最多两次小请求；失败沿用本机缓存。实测：本地删掉 `follow.v1` 后开 `/scenes`，轮询从服务器取回 5 位关注，角标回到 20。
- 非 TPDB 每源每轮最多 **5 页 × 100 条**，累计有效条数够 500 即停；`POLL_PER_PAGE=100` 是写死口径，要更多只加页不加条。判定用的 `skipPrev` 必须在**查询前**算好，计数阶段复用同一变量，否则续页口径与计数口径会不一致。
- TPDB 只发 **1 次逻辑调用**：`tpdbSinceScenes` 自己从第 1 页翻到窗口边界（内部 `TPDB_MAX_PAGES_BATCH=6` 页 / 10 秒预算，per_page 用学到的值，现 25 → 上限 150 条），且**不认调用方传的 `page`**；外层再要第 2/3 页只会把同一批重拉（2026-12-08 修）。GQL 源才是真分页。`POLL_PER_PAGE=100` 传到 TPDB 会被 `callBoxSceneList` 夹成学到的值，所以「5 页 × 100」这个式子只对 GQL 源成立。
- 实测（2026-11-03，javstash 4 位关注，30 天窗口）：10 条 = 预告 3 + 已上映 7；开关关 → 角标 7，开 → 10。临时把 `POLL_PER_PAGE` 压到 4：关 → 5（第一页只有 1 条已上映，续页补齐），开 → 4（首页 4 条全算，不续页）。
- 实测（2026-12-08，本地 javstash 5 位关注）：`/scenes` 只 1 条 `queryScenes`（`per_page:100`）；`recentDays=0` 时发出 page 1~5 后停在 5 页、`unread.n=478`；角标 20 与关注页「5 位关注 · 20 部未读」一致；`prefs.source` 改成不存在的值 → 0 条查询、`poll.v1` 不写、角标保持。
- 实测（2026-12-08，源整体不通）：CDP 的 `Network.setBlockedURLs` 拦不住浏览器直连的 box 请求（仍 200），改用注入 `fetch` 包装让 box host 一律 reject —— box 侧试 2 次后放弃，`poll.v1` 仍 `lastAt:0`、`unread.v1` 的 `n` 不变，`Storage.setItem` 追踪显示这两条键**零次写入**；网络恢复后下一次刷新自动重算并写入。

## 外部插件对照（2026-10-29）
- **tagMerge**（源码可读，同作者）：`normalize` 用 **NFKC** + 小写 + 剔分隔符 `\s·、，,。/-—_・`，比本插件的 `normalizedName`（NFC + 去空白）强，能命中全角与 `A / B` 写法；`candidateWords` + `filterTagHits` 是「本地主名/别名 ↔ 远端 name/aliases 归一化全等」的双向精确匹配，可直接搬。fill 缓存 `tgm.fillCache.v1.<endpoint>` **只存命中词**，未命中跨会话重查（能捕捉源站新增实体）。
- **binge**（`index.html` 打包 998KB，需用 `node -e` 按关键字切上下文读）：缓存键 `binge.source.<host>.newScenes.*`，与本插件同源形状，但写缓存是 `try{setItem}catch{}`——**无预算、无衰减、无告警**，比本插件弱；值得抄的只有「读时逐条校验 shape，坏数据当 miss」。它调的 `scrapeSinglePerformer({stash_box_index, stash_id})` 在当前 schema 已不成立（现为 `source` + `input{performer_id}`）。
- **`scrapeSinglePerformer` 抓 stash-box 演员（实测不可用）**：uuid → `strconv.Atoi` 报错；TPDB 数字 id → `performer with id 467417 not found`；`performer_input{stored_id}` → `not implemented`；`scrapePerformerURL` → index out of range。按 `input:{query:名字}` 能回结果（JAVStash 10 条 / TPDB 1 条），但 `stored_id` 为 null、无法确认是哪一位，且 TPDB 记录本身几乎全空（1 条只有 `fake_tits`）。结论：补全演员字段继续走 raw box GraphQL，别指望 scraper 层。

## 设置同步的数据形状（2026-12-02）

```
meta-prefs.json = { rev, updatedAt, data: {
  prefs:  { source, recentDays, notifyPreviewScenes, whisparrProfile, tagButton, askTags },
  import: { scene: {code,title,...,tags,studio,performers}, performer: {...} },
  notify: true|false
} }
```

- 服务器是权威副本；localStorage 只是镜像，给「每帧都要读」的同步路径用。
- 合并是**字段级**：服务器有值的键覆盖镜像，镜像独有、服务器没有的键保留（新版客户端多出来的键不会被一次同步抹掉）。
- `import` 按整袋替换（`scene` / `performer` 各自一袋）：只传一个字段会把同袋其它字段抹掉。
- 上传冲突重试时按「服务器 + 本次 patch」重建文档，不用本地整份盖 —— 否则会把对方设备的改动一并冲掉。
