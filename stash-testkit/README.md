# stash-testkit

Stash 插件开发用的**实例测试/验证工具集**（供本仓库各插件复用）：连实例、造测试场景、扫描入库、验证插件行为、清理。

> **AI agent 入口**：先读 [`INVENTORY.md`](INVENTORY.md)（任务→脚本映射表 + 最高频硬约束）。本文件放完整硬约束清单与流程细节。

## 目录结构

```
stash-testkit/
├── INVENTORY.md            # 任务→脚本映射表（AI 入口，更新频率低）
├── README.md               # 本文件：流程 + 完整硬约束清单
├── config.example.json     # 配置模板（复制为 config.json；config.json 已 gitignore）
├── stash_client.py         # 通用 GraphQL 客户端（场景生命周期 / 扫描 / 轮询）
├── gen_test_video.py       # ffmpeg 生成内容唯一测试视频（避 oshash 合并）
├── db_cleanup.py           # 测试后 DB 孤儿清理（停实例→SQL→重启，自动级联）
├── plugin_op.py            # 任意插件跑 runPluginOperation（参数走 JSON，避开 shell 引号）
├── state_snapshot.py       # 插件 plugin-data 的 state.json 快照/还原
├── deploy_plugin.py        # 同步插件 → reloadPlugins → 校验 version（顺带查同 id 旧副本）
├── ui_probe.py             # 多视口布局回归（对齐 / 列数 / 行数 / 横向溢出）
├── page_eval.py            # 在已开的 9222 里跑任意 JS 探针（stash_dev.py eval 挂住时的替代）
├── page_theme.py           # 打印当前生效主题（名字/变体/底色变量）—— 测主题适配前先跑
├── theme_snapshot.py       # 主题令牌 + 角标几何快照/基线 diff（切一次主题存一份）
├── theme_tokens.py         # 主题令牌契约检查（静态兜底 + 运行时层级）
├── shot_clip.py            # 按选择器 clip 截图（只截目标控件，不整页）
├── scan_dead_refs.py       # 发版前死引用体检（CSS 类 / CSS 变量 / JS 函数，只报候选）
├── bulk_edit.py            # JSON 驱动精确批量替换（每处断言命中次数，命不中整文件不写）
├── screenshots/            # Stash UI 截图链路（CDP + 登录 + 占位符匿名化，产出论坛帖配图）
├── tests/
│   ├── sceneTranslateAuto/  # 翻译/守卫/scan_all 单测 + worker/全链路（scripts/ + SCRIPTS.md，入口 NOTES.md）
│   ├── javstashAutofill/    # 演员解析/封面竞态/BD 剥离单测 + E2E（scripts/ + SCRIPTS.md，入口 NOTES.md）
│   ├── nfoSceneParser/      # tagCreate 兜底单测 + 幽灵 id 边界（scripts/ + SCRIPTS.md，入口 NOTES.md）
│   ├── binge/               # 首页热门口径 + 流媒体播放实测（scripts/ + SCRIPTS.md，入口 NOTES.md）
│   ├── stashDiscover/       # 发现页/弹窗/Jackett/TPDB 链路验证（文档分层 + scripts/ 放全部脚本，入口 NOTES.md）
│   ├── ImageMetaSync/       # 图库图片元数据回填：E2E/兜底/锁队列/全库审计（入口 NOTES.md）
│   ├── tagMerge/            # tagMerge 映射维护：业务语义 + scripts/ 工具（入口 NOTES.md）
│   ├── JavShotsAuto/        # 剧照/封面/合集补全：日志页实测口径与误判清单（入口 NOTES.md）
│   └── SceneBackfill/         # 补档：状态机/规则语义/入库路径语义/实测坑 + scripts/ 一键验收（入口 NOTES.md）
└── _archive/               # 历史排查结论/一次性验证报告（深查时再翻）
```

## 测试生命周期

新场景入库类插件（nfo / javstashAF+ / sceneGallerySync）：

| 步 | 动作 | 命令/要点 |
|---|---|---|
| 1 | 造素材 | `python gen_test_video.py --dir <测试目录> --prefix TST- --count 3`（内容必须唯一，见硬约束） |
| 2 | 放 nfo（如测解析） | 同名 `.nfo`；可加同名 `-cover.jpg` |
| 3 | 确认插件版本 | `plugins{ version }`（同 id 旧副本见硬约束） |
| 4 | 增量扫描 | `Stash().trigger_scan([paths])`，**勿 rescan:true** |
| 5 | 等场景入库 | `Stash().wait_for_scan(q="TST-", timeout=120)`；新场景插件走 `Scene.Create.Post`，留延迟（javstashAF+ 默认 20s） |
| 6 | 验证 | 重查 title/封面/字段；封面字节比对用 `fetch_scene_image()` |
| 7 | 清理 | `destroy_scene(id)`（blob 锁拦重试）→ 删测试目录 → `db_cleanup.py --prefix TST-`（自动级联 files 关联 + 孤儿 image） |

演员解析类插件（无需视频）：直接 `performerCreate` mutation 触发 `Performer.Create.Post` 钩子（异步化，mutation 立即返回，等 8-12s 再断言）。用例骨架见 `tests/javstashAutofill/scripts/test_e2e.py`。

## 硬约束清单

### 运行时

- **DB 直写前必停 Stash**（内存缓存/WAL 不同步）；`db_cleanup.py` 已内置停→写→重启。
- **勿用 `rescan:true`**（metadataScan 全量重扫触发多插件 hook 风暴，进程崩溃）；测试一律增量扫描。
- **封面 blob 锁**：Windows 下多插件并发写封面会让 `sceneUpdate` 失败（`being used by another process`），重试 2-3 次即可，别当插件 bug。
- **插件"查不到/版本旧" = 同 id 旧副本**：`E:\stashAPP\plugins\` 下另有同名目录时 Stash 加载旧副本。全盘找 `.yml` → 移除旧副本 → 重启 → 再查 version。
- **`configuration { plugins }` 只记录改过设置的插件**：仅安装且默认设置的插件不在 config.yml 也不在 plugins 查询结果里；读默认设置按插件目录 config.json 处理。
- **hook 并发 spawn worker**：重扫风暴下可能重复翻译一次；插件守卫（写前重读）保证不覆盖，仅浪费一次调用，已知。
- **Stash 监听 0.0.0.0 时插件 Python 进程连自身 GraphQL 报 WinError 10049**：host 归一化成 `127.0.0.1` 再连（stashDiscover 后端实测）。
- **开 Debug 日志看服务端时序**：GraphQL `configureGeneral(input:{logLevel:"Debug", logFile:"..."})` 重启后生效，流媒体的 `[transcode]` 行能看清转码启停；测完还原 Info + 空 logFile。

### 数据语义

- **测试视频内容必须唯一**：复制已有文件会被 oshash 合并进旧场景，扫描表现为"空跑"。`gen_test_video.py` 用不同信号源/尺寸/帧率保证。
- **别造无文件裸场景测新场景插件**：`create_scene()` 建无文件场景会让 nfoSceneParser 等 `Scene.Create.Post` 插件 `IndexError: files[0]`。依赖文件的测试必须走"真实视频 + 增量扫描"。
- **`sceneMerge` 不触发任何插件 hook**：只迁文件 + `values.custom_fields`，源场景销毁、目的场景标量字段不动。所以"靠合并拿到文件"的场景不会惊动 `Scene.Update.Post` 类插件（sceneGallerySync 就不会自动建库），而 `Scene.Create.Post` 类插件看到的只是扫描时那个 2–6 s 的临时场景。
- **扫描入库的合并只由 SceneBackfill 自己的 import 发起**：手工 `trigger_scan`、手工把文件搬到库里别处，都不会合并、不自愈，结果是两个同 `stash_id` 的场景 + 原场景永远 `file_count=0`（路径与各插件反应见 `tests/SceneBackfill/SEMANTICS.md`）。
- **封面"是否仍为自动帧"判别**：`screenshot?t=` 是场景 `updated_at` 的 epoch；`?t= == created_at` ⇔ 场景创建后无人写过任何元数据。
- **封面内容验证**：`fetch_scene_image()` 抓 screenshot 端点字节，与本地封面文件比对即可判定"封面被谁写了"。
- **Stash `logs` 查询返回新→旧**：Python 任务写 marker → 前端轮询日志的协议，正序扫描第一个匹配 marker 即最新一条（倒序恰好取到最旧）。
- **`findImages(image_filter:{path})` 按存储原样字符串匹配**：Windows 库里存反斜杠，传 `E:/temp/x` 静默返回 0 条（不是没图）。手工探针一律用 Stash 返回的原样路径拼参数。
- **钩子事件会被「持锁进程」代跑，日志落在别人文件里**：`.ims_pending/<gid>.log` 为 0 字节不代表没处理；断言异步副作用一律看数据，不看日志。
- **`imageUpdate` 与 `addGalleryImages` 都不触发 `Gallery.Update.Post`**：图库钩子只在 `galleryCreate` / `galleryUpdate` 出现。插件回写图片不会自激；反过来，建库后**延迟挂图**也没有钩子，只能靠建库钩子自身的等待窗口兜。
- **update 里带一个已删除的关联 id 会让整条 mutation 回滚**：`imageUpdate(tag_ids:[已被 tagsMerge 删掉的 id])` 返回 `FOREIGN KEY constraint failed`，同批的 title/performer/studio 一个都不写。凡「先查 id 再写关联」的插件（ImageMetaSync 写 tags、批量写 performer）都要考虑读取与写入之间 id 被删的窗口，写入前过滤一遍现存 id。另外 `stash_client` 会抛 `RuntimeError`，但**插件里的 `__gql` 只记日志、返回空**——插件侧要自己判返回值，否则会出现「日志报 N updated、实际一张没写」。
- **`tagsMerge` 会原子替换所有实体上的引用**：source tag 被删前，scene/image 上的引用已转成 destination；但**读到快照再写回**的插件会把死 id 带回来。

### GraphQL schema（v0.31.1 实测）

- 扫描 mutation 名是 **`metadataScan`**（写 `scan` 会 422）；`findScenes` 无 `path` 字段（用 `paths`）。
- **`sceneDestroy` 返回 Boolean**，不要写 selection（写了 422）；`performerDestroy` 变量名必须与 mutation 内一致（`$id` 写 `$i` 会 422 "Variable never used"）。
- **VideoFile 哈希不在顶层**：`oshash` 只在 `files { fingerprints { type value } }`（`type == "oshash"`），用 `scene_oshash(scene)` 封装。
- **老版本无 `names` 过滤器**（v0.31.1 只有 `name`）：查"主名∪别名"需新版 `names` 优先 + 老版本全量拉取端侧比对回退。
- **`ScraperSourceInput` 不含 `api_key`**：scrape 自动用本地 stash-box 配置的 key，插件侧只传 `stash_box_endpoint`。
- **`scrapeSingleScene` 签名是 `source: ScraperSourceInput!`**（不是 `query` 参数）。
- **老版本 `plugins(include:[...])` 422**：用 `configuration { plugins }` 或 `plugins { id name settings {...} }`（settings 必须带子选择）。
- **`SceneQueryInput` 不收 `q` 字段**（422）；按 code/performer 精确查走对应字段。
- **tagCreate 被别名占用名拒绝**：已被用作其他 tag 别名的名字 `tagCreate` 报错；`Tag.Create.Post` 钩子（tagMergeAuto）同步合并会令 `tagCreate` 返回 `null`。javstashAF+ v1.2.4 起创建前先 name/别名预查。
- **本地 Performer 无 `age` 字段**：本地 Stash 存 `birthdate`，年龄自行计算；stash-box 端是 `birth_date`（两端字段名不同）。
- **Identify 新建 tag 不触发 `Tag.Create.Post` 钩子**（走仓库层 `tagCreator.Create()`）；兜底是手动跑 tagMergeAuto "Full Scan & Merge"（`runPluginTask(plugin_id:"tagMergeAuto", task_name:"Full Scan & Merge")`，`plugin_id` 是 `ID!`）。

### 外部源（javstash / stashdb）

- **javstash 直抓必须镜像 Stash 客户端头**：`ApiKey: <key>` + `User-Agent: stash/1.0.0`，裸 urllib 403。key 从 `configuration.stashBoxes`（老版本 `configuration.general.stashBoxes`）按 endpoint 取。
- **javstash 的 403 带 `error code: 1010` 就是缺 UA，不是 key 失效**：前置 Cloudflare 按 UA 指纹拦，同机同 id 补上 UA 立即 200（SceneBackfill `fetch_durations` 踩过，日志里还会把该端点冷却 30 分钟，容易误判成「源站挂了」）。走 Stash 内置 stash-box scraper 通道（Go 客户端自带 UA）没这个问题。
- **javstash 限流敏感**：连发请求 5 分钟级 read timeout；探测单请求 + 45s timeout + 请求间 sleep。**大量单条请求（约 250 条 / 75 秒）后会整体拒绝（Failed to fetch），约 10 分钟才恢复**；脚本 UA 直接 403，量测要在浏览器页面上下文里跑。
- **javstash 的演员头像是「全部头像」且不能裁**：`performer{images{url}}` 人均 10 张、最多 59 张，占列表响应体约七成，`images` 不接受 `first / per_page / page / filter`。源站也不支持「按一批 ID 查演员」（`PerformerQueryInput` 没有 `ids`，只有单条 `findPerformer`），批量补头像只能用 GraphQL 别名把 N 个 `findPerformer` 塞进一条查询（96 位≈8.7KB/1.8–4.7s）。别在批量场景查询里带演员头像。详见 `tests/stashDiscover/PITFALLS.md`「首页查询链路」。
- **stashdb.org 本机匿名访问被拒**：只能经本地 stash `stash_box_endpoint` 代理。
- **box tag 网页 URL**：`endpoint 去 /graphql 尾 + "/tags/" + remote_site_id`，三 box 同构。
- **stash-box `findPerformer` 有 `birth_date` + `country`**：country 是 ISO 3166-1 alpha-2 两字码（如 JP），直接可查（javstash 实测）。
- **国籍国旗别用 emoji**：Windows 的 Segoe UI Emoji 不渲染国旗字形（显示成两字母），用 `flagcdn.com/w40/<小写码>.png` + `onerror` 回退国家码文本。
- **TPDB 场景列表只能走 REST，批量过滤是 deepObject**：`/scenes?performers[整数_id]=x&performers[...]=x`，**值被忽略、只认键**，多键 OR 相加；uuid 当键返回 0 条，`per_page` 顶 100。它的 stash-box GraphQL `queryScenes` 恒返回 `{count, scenes:null}`。语义与探针见 `tests/stashDiscover/SEMANTICS.md`。

### 插件 UI（React 注入）

- **注入到设置页的弹窗，点击会沿 React 树冒泡回注入点**：`Modal` / `createPortal` 只把 DOM 挂到 body，React 父节点仍是按钮所在的 `SettingGroup`，而卡片头是折叠开关 → 点弹窗任意位置都会把设置展开/收起。修法：在弹窗子树根（Header/Body/Footer）的 `onClick` + `onMouseDown` 上 `stopPropagation`；只换挂载点没用（实测卡片高度 132 → 1338，修后三次点击均 132）。
- **拖拽出弹窗再松手，`click` 落在「按下点与松手点的最近公共祖先」**：它可能直接是卡片头，这条事件已跑出弹窗子树，子树上的 `stopPropagation` 收不到。要在 `document` **捕获阶段**判：`pointerdown` 记起点 → 位移 > 8px 记为拖拽 → `click` 里吞掉遮罩落点与拖拽落点。同一机制还会让「点遮罩关窗」顺带折叠卡片，一起兜住。
- **白屏 + 零日志，先查函数形参与函数体是否一致**：`ensureData(keys, force)` 体内用了未声明的 `prio` → `ReferenceError`，被 React 错误边界吞掉，`window.onerror` / `console.error` / `unhandledrejection` 全抓不到，`node --check` 也照样通过（语法合法），页面只剩 body 末尾一句「出了些问题。」。判据：页面容器为 null 但 `window.<命名空间>` 导出键正常 → 直接 grep 新增变量名的形参声明。
- **改插件配置只走 `set_plugin_config.py`，别手搓 `configurePlugin`**：`configurePlugin` 是整份替换不是合并，只回传一个键会把该插件其余设置全清空（qB 密码这类不可恢复；2026-11-30 只传 `{"pipeline":"whisparr"}` 就把 downloaderUrl / indexerApiKey / savePath 抹成一行）。脚本会读出整份 map → 合并 → 整份回传 → 回读逐键校验，并默认拒绝「键数变少」的写入。只在功能实现里才需要自己写 mutation，且必须先读全 map 再整份回传。
- **测主题适配前先确认当前是哪个主题**：主题会在两次实测之间被换掉，「取色不对」可能是主题本来就不是你以为的那个（2026-11-30 把用户实际切到的 Flexoki 当成 sticky 误判，改错了一处判据）。先跑 `page_theme.py`，把主题名写进结论再下判断。
- **注入到导航栏的元素在页面容器之外**：页面根容器上定义的 CSS 变量在那里取不到（角标会没颜色，只能用固定值或把令牌提到 `:root`）。导航与页面组件树也彼此分离，跨树更新要走自定义事件；数字没变时 `setState` 同值会被 React 跳过，开关类改动需要单独发一次“强制重绘”事件。
- **Stash 移动端底部导航是页面内的 `fixed` 条，不减视口高度**：`nav.navbar`（z-index 1030、高约 49）压在视口底部，但 `innerHeight` 与 `visualViewport.height` 都不扣它，浮层按视口算出的底边会正好落在它背后（表现为底部按钮只剩上半截、还能点）。做法：遍历 `nav/.navbar`，`position:fixed` 且 `rect.bottom >= innerHeight - 2` 的取最大高度，从可用高度里扣掉；别指望 `env(safe-area-inset-bottom)`，`getComputedStyle` 读到的是原始 token（`parseFloat` 得 NaN）。

### 主题令牌（跨插件）

- **只从 `:root` 生产令牌**：导航角标在页面容器外，设置页自检弹窗与场景/入库弹窗挂在 `body` 下，子树里声明的变量在那里取不到；元素上也不要重声明主题令牌，否则换主题后那一块停在旧值。
- **采样页面实际渲染出来的颜色**，不读主题变量名、不按主题名写分支。`--fx-bg` 是 Flexoki 的数据快通道（按值识别，不是样式分支）；其余主题一律看计算样式。
- **`sheet` 是弹窗壳**：采样原生多文字面板后 `over()` 到页底。壳比页底亮且对比度 >1.1 时退回页底，抬升玻璃/半透明专题也走这一条，不再按主题名判断。
- **层级**：`panel` 必须落在 `sheet` 与 `ui` 之间（按亮度，不假设明暗方向）；`bar` 对 `bg` 对比 <1.05 就退到 `ui`；`ui` 对 `bg` 应在 1.04–3，超出说明表面色采错或派生越界。
- **主色**：主按钮是亮底深字时从按钮底色反推；`acc` 亮度 <0.09 退橙，`acc-d` 必须存在，`acc-tx` 按白字对比 ≥3 选白/主题文字色，不能拿 `on` 当深色候选。
- **不要用 `light-dark()` 做 `:root` 兜底**：自定义属性里的 `light-dark()` 按「消费元素」的 `color-scheme` 求值，在导航栏、body 弹窗等跨子树位置会取到另一套。明暗两套由 JS 下写字面值，`color-scheme` 只负责滚动条/checkbox/select 等原生控件。已知债务：`SceneBackfill` 的 `:root` 首帧兜底仍是 `light-dark()`，默认只报 warning，`--strict` 会失败；这是首帧保底，不是新漂移。
- **`EMIT` 是白名单**：CSS 新增令牌先加进 `EMIT` 和文件头 `:root` 兜底，否则静默透明；`--sx-bg` 是保留基色，`scan_dead_refs.py` 报「未消费」属预期。不要写 `var(--sx-x, fallback)` 第二参数——令牌总会注入，第二参数只会遮住拼错的令牌名。
- **验证链**：`page_theme.py` 先确认主题身份 → `theme_tokens.py --plugin <name>` 查静态兜底与运行时层级 → `theme_snapshot.py` 存基线/切主题 diff → `scan_dead_refs.py` 查死引用。视觉抽查至少覆盖关注页、总览、最新、场景详情、外部演员、入库预览、入库默认字段、设置页。
- **五主题基线**（2026-12-04 重构后；`bg / sheet / panel / ui / bar / acc`）：默认 `#202B33 / #192127 / #283640 / #30404D / #283640 / #3991C8`；Refract `#111111 / #111111 / #181818 / #1F1F1F / #1F1F1F / #22C55E`；Flexoki `#100F0F / #100F0F / #282726 / #282726 / #1C1B1A / #879A39`；StashUI `#230F1F / #230F1F / #2C1327 / #34172E / #34172E / #FF3E8A`；Sticky `#0D1520 / #0D1520 / #121A25 / #171E29 / #171E29 / #ECEDEE`。Sticky 的 `acc` 是近白，主按钮白底深字，不是 `--accent` 的占位色。

### 插件后端

- **op 参数里的布尔 `false` 不能写 `str(args.get(k,"") or "")`**：`False or ""` 得空串，开关变成只能开不能关；按 `is None` 判断参数是否传了。
- **预检任务必须零 mutation**：给写函数加 `dry=True` 时，`__write_image` / `tagCreate` / `sceneUpdate` 这类写调用要走 `if dry: 计数 return`，别只在外面「读完再判断跳不跳」。改完跑 `preview_dryrun.py`（假 gql 记录 mutation，断言 0 次），并回归一次正式任务确认 wet 路径仍写。
- **合并窗口的判据不能是「缓冲里已有多条」**：批量结果隔几秒才来一条，每个 worker 追加时缓冲里只有它自己，判据恒假、窗口等于没有。按任务类型给窗口（场景 10 秒、演员 5 秒），只发到期的那一类、未到期的回写缓冲；改完跑 `report_buffer_dryrun.py`。规范见 `docs/reference/background-plugin-logging-and-preview.md` 第一部分六节。

### 工具链

- **`sync_fetch` / `chunk_get` 的 `host` 必须是短域名**（`theporndb.net`）：传完整 endpoint（`https://theporndb.net/graphql`）会被 `host != only` 全部过滤，py 只回「没有找到可用的 stash-box」，看着像没数据其实是参数错。探针里直接调 `SSD.runPluginOp({mode:"sync_fetch", host:...})` 时最容易踩。
- **Node 的 fetch 默认不读 `HTTPS_PROXY`**：脚本要过代理得自己起 CONNECT 隧道（`tests/stashDiscover/scripts/node_tpdb_harness.js` 已内置这套做法）。
- **GraphQL 查询写 `.py` 脚本文件**，别在 PowerShell 命令行内联（`$id`/`!` 被插值导致 422）。
- **含中文的多处替换写 JSON 喂 `bulk_edit.py`**：PowerShell 命令行 / here-string 里的中文、引号、`$` 会被解析坏，`Edit` 工具偶发「File has not been read yet」；脚本对每处断言「恰好命中 N 次」，命不中该文件整体不写。
- **改语义 / 删功能后旧口径会留在五处**：代码注释、字符串与常量、CSS 注释、docstring、README 与测试文档。`git grep` 按英文标识符常漏中文口径词（「推后复核」「兜底 N」），中文词必须再按词单独扫一遍；删「兼容旧值」分支前先 `state_snapshot.py stats <插件> --field <键>` 确认实机命中 0。
- **`reloadPlugins` 只认代码与 `version`**：改完 README / docs 这类文件不会因为重载就同步到部署副本，`deploy_plugin.py <src> --check` 逐文件比 md5，别拿版本号当同步凭据。
- **`logs` 响应可能夹带历史非 UTF-8 字节**（GBK 输出混在 UTF-8 流里）：严格解码会让整条轮询崩，一律用 `errors="replace"`（`stash_client.py` 已内置）。
- **手工 `python <插件>.py` 跑的 stderr 不进 Stash 日志页**：日志页只收 Stash 自己拉起的插件进程（`[Plugin / <名>]` 前缀）。要验证「钩子写进日志页」必须让 Stash 触发（改场景字段 / 任务页 / `runPluginOperation`），再用 `log_tail.py --wait` 等行；本地直跑的 stderr 只在你自己的控制台。
- **打桩日志时别把 `mod.log` 整个换成函数**：`import log` + `log.LogInfo(...)` 的插件（ImageMetaSync / JavShotsAuto）里 `log` 是模块，换成函数后所有 `log.LogInfo` 立刻 `AttributeError`。只替换模块上的 `LogInfo/LogWarning/LogError`；模块自己定义 `def log(...)` 的插件（tagMergeAuto / studioToolsAuto / javstashAutofill+）才换函数，且语义各不相同——`to_stderr` 进日志页、纯 `log()` 只进文件（`preview_dryrun.py` 的 `capture_logs` 已按此分流）。
- **插件日志行不要自带时间戳和 `[插件名]` 前缀**：Stash 已加 `时间 + [Plugin / 名]`，再自带一遍就是 `[Plugin / X] 2026-… [X] …` 双重前缀（`log_tail.py` 输出可直接看出）。
- **破坏性测试前备份**：实例数据目录或 `stash-go.sqlite`。
- **测流媒体/播放别用 `--virtual-time-budget`**：headless Chrome 加该参数时媒体时钟不推进、`currentTime` 恒为 0，验证播放与 seek 恢复必须跑真实时间。
- **用 CDP 驱动 Chrome 必须带 `--remote-allow-origins=*`**，否则 WebSocket 握手 403；`browser-automation-cdp` 技能的 `start_chrome.py` 已内建该参数，手动启动浏览器时别漏。额外 flag 用它的 `--extra` 透传。
- **浏览器里测 Stash 流要同源注入**：Stash 流端点无 CORS 头，跨域 `fetch` 必失败；先 `open` 到 `http://127.0.0.1:9999/login` 这类同源页面再注入脚本，段 URL 用 manifest 自带的 apikey（无需登录态）。
- **断言异步 UI 先等元素出现**：点击触发的渲染/预载/回填是异步的，点击后立即 evaluate 读到中间态；先轮询等目标元素/文本出现再断言（否则"头像没加载出来"式误判）。
- **「弱网 / 服务端不可达」要用 CDP 原样复现，别图省事**：量资源有没有重下**不能** `Page.reload({ignoreCache:true})`（强制绕缓存，真问题会看不见），要普通导航两次读 `PerformanceResourceTiming.transferSize`（协商缓存 300 B，整份是 KB 级）；造「服务端连不上」用 `Page.addScriptToEvaluateOnNewDocument` 包 `window.fetch`、只让 body 含 `runPluginOperation` 的请求 reject（页面自身其它 GraphQL 照走），读注入计数器确认补丁真挂上再解读结果。现成脚本 `tests/stashDiscover/scripts/probe_weak_net.py`，坑详见同目录 `PITFALLS.md`。
- **`stash_dev.py eval` 本机会整条挂住**：无输出、进程 CPU≈0、十几分钟不返回（`gql` / `status` 正常，`start_chrome.py` 也能 READY）。用 `page_eval.py` 跑同一个 JS 文件（连已开的 9222 → 导航 + 设视口 → `Runtime.evaluate(awaitPromise)`）；它不启停浏览器，用完自己 `stop_chrome.py --port 9222`。
- **chrome-devtools MCP 的截图工具存不了盘**（`path is not within any of the configured workspace roots`，MCP 版 Chrome 还走 `--remote-debugging-pipe` 无 TCP 端口）：需要落盘走 `screenshots/capture.mjs`，自建 `--remote-debugging-port` 的 Chrome 直连 CDP `Page.captureScreenshot`。
- **论坛帖截图必须匿名化**：真实演员/场景/工作室/标签/番号一律占位符，注入器 `screenshots/anon-stash.js` 带 250ms 重应用定时器（SPA 重渲染会刷回真实值），规则见 `screenshots/NOTES.md`。

## 脚本索引

| 脚本 | 用途 |
|---|---|
| `stash_client.py` | GraphQL 客户端：场景 CRUD / 扫描 / 轮询 / 封面字节 |
| `gen_test_video.py` | 生成内容唯一测试视频 |
| `db_cleanup.py` | 测试收尾 DB 孤儿清理（`--prefix` 白名单，`--dry-run` 预览） |
| `plugin_op.py` | 任意插件跑 `runPluginOperation`，参数走 JSON 文件/串（多行规则与正则在 shell 里必被吃引号） |
| `log_tail.py` | 读 Stash 服务器日志页（GraphQL `{ logs { time level message } }`）：按插件名/关键词过滤、`--since` 限时、`--wait <正则>` 轮询等新行。验证纯后台插件的日志页输出用它，不用登录 UI |
| `preview_dryrun.py` | 五个纯后台插件（ImageMetaSync / tagMergeAuto / studioToolsAuto / javstashAutofill+ / JavShotsAuto）的预检任务离线守卫：假 gql 记录所有 mutation，断言「写调用 0 次 + 页面汇总行齐全 + 样例 ≤5 + 计数对得上」，顺带回归一次 wet 路径确认真的会写。`--list` 列用例、`--plugin <名>` 单跑；改完预检或发版前跑 |
| `report_buffer_dryrun.py` | 钩子日志合并窗口的离线守卫（javstashAutofill+ / sceneGallerySync）：假时钟 + 假 stash，断言「一批合成一行汇总、单条原文、演员 5 秒先出而场景留到 10 秒、锁被占不抢、残留锁可抢、上报失败落 pending 并补发」。改完 `report_buffer` / `flush_report_buffer` 或发版前跑 |
| `state_snapshot.py` | 插件 `plugin-data/<id>/state.json` 快照 / 还原 / 查看；`stats [--field k] [--top]` 看每层键的填充数或某字段取值分布（删「兼容旧值」分支前先确认命中 0） |
| `deploy_plugin.py` | 同步插件源码到实例 → `reloadPlugins` → 轮询校验 `version`；同 id 旧副本报警。`--check` 只逐文件比 md5（源改过文档但没再同步会立刻报出来；Stash 生成的 `manifest` 已排除） |
| `set_plugin_config.py` | 安全改插件配置：`configuration{plugins}` 读整份 → 合并 `key=value` / `--unset key` → 整份 `configurePlugin` → 回读校验。默认拒绝键数变少的写入（防整份替换丢配置）；`--dump` 看现状、`--dry-run` 只看差异。**切模式/改任何插件配置都用它** |
| `ui_probe.py` | 多视口布局回归：同一选择器在多个宽度下量对齐、列数、行数、行高与横向溢出（底层调 `stash_dev.py eval --vsize`） |
| `page_eval.py` | 在已开的 9222 调试 Chrome 里跑一个 JS 文件（导航 + 设视口 + `Runtime.evaluate(awaitPromise)`）。**`stash_dev.py eval` 本机会整条挂住**（无输出、CPU≈0）时用它；不启停浏览器，用完自己 `stop_chrome.py` |
| `shot_clip.py` | 导航 → 跑一段 JS 摆状态 → **按选择器 clip 截图**（只截目标控件，不整页；整页截图含封面会被安全审核拦）。自动处理 `position:fixed` 元素的坐标偏移；`--vsize 390x420` 带手机模拟。用法见脚本头 |
| `page_theme.py` | 只读打印当前生效主题：名字（Flexoki / Sticky / Refract / 默认）、Sticky 的 `sticky-theme-*` 变体、页面与卡片底色、`--accent` / `--primary` / `--fx-bg`、html 与 body 的 class、主题 CSS 地址。**任何主题适配实测前先跑**；`--json` 出机器可读版 |
| `theme_snapshot.py` | 记忆化主题回归：抓「当前主题 → 令牌（`--sb-*` / `--sx-*`）+ body 下越界探针 + 导航角标几何」写成 JSON，可 `--baseline` 与上一套主题逐项 diff（删令牌/改值才判漂移，新增放行）。切主题本身只能手动，脚本负责把每轮缩成一条命令。**角标默认分支与主题接管分支必须各存一份基线** |
| `theme_tokens.py` | 主题令牌契约检查：静态查 CSS 引用令牌是否有 `:root` 兜底、是否用 `var(令牌, fallback)` 二次回退、`:root` 是否含 `light-dark()`；运行时查令牌非空，并验 stashDiscover 的 `bg / sheet / panel / ui / bar / acc / acc-tx` 层级与对比度。`--static-only` 不启浏览器，`--strict` 把 warning 当失败；换主题后重跑，五主题每套都过 |
| `scan_dead_refs.py` | 发版前「死代码」体检，一张表一类：CSS 类有没有 JS 里完全不出现的、CSS 自定义属性有没有零 `var()` 引用的、JS 函数有没有只在定义处出现一次的。**只报候选**：拼接生成的类名（`"ssd-chip--" + kind`）和 IIFE 命名（`(function name(){})()`）必然误报，删前搜前缀确认 |
| `bulk_edit.py` | 一次改多处文案 / 口径：把「文件 + 旧串 + 新串 + 次数」写进 JSON，脚本按「每处恰好命中 N 次」校验后落盘（UTF-8 无 BOM、保留原换行）。命不中该文件整体不写并报行号；`--dry-run` 先看 |
| `screenshots/` | 论坛帖配图：起调试 Chrome → 自动登录 → 注入占位符 → 全页截图落 `docs/forum/img/`；场景脚本按 `<插件名>-<视图>.mjs` 命名，用法与占位符规则见 `screenshots/NOTES.md` |
| `tests/sceneTranslateAuto/` | 守卫语言判据 / 竞态 / worker 延迟 / scan_all 批量任务（分页聚合/dry-run 审计/单场景异常隔离/统计拆细）单测与 E2E；脚本统一放 `scripts/`，逐个用途与副作用见 `SCRIPTS.md`，从 `NOTES.md` 进入 |
| `tests/javstashAutofill/` | 封面竞态 / 演员解析 / BD 剥离 / 刮削重试 / tag 预查单测 + E2E + javstash 探测；脚本统一放 `scripts/`，逐个用途与副作用见 `SCRIPTS.md`，从 `NOTES.md` 进入 |
| `tests/nfoSceneParser/` | tagCreate 兜底单测 + 幽灵 id 边界 + 交叉无循环验证；脚本统一放 `scripts/`，逐个用途与副作用见 `SCRIPTS.md`，从 `NOTES.md` 进入 |
| `tests/binge/` | 首页 trending/costar 拉取口径、插件实际设置补查、番号未进首页热门诊断（过滤链模拟）；**流媒体播放实测**（HLS 段生产节奏、真实 Chrome 播放 A/B、PTS 连续性、DASH→MSE）。脚本统一放 `scripts/`，逐个用途与副作用见 `SCRIPTS.md`，端点机制见 `NOTES.md` |
| `tests/stashDiscover/` | 发现页 / 场景弹窗 / Jackett / TPDB 链路的业务语义与验证探针：源适配与缓存存储（含体积/压缩实测）、多选与入库流程（含**批量入库真建库回查** `probe_batch_import_real.js`，自建自删）、**性别偏好三条链路**（D15 演员页豁免 / D16 查询输入剪枝 / T8 入库计划剪枝）、布局回归（骨架占位 / 模块刷新 / 分页判到底）、**增量镜像三套回归**（	est_sync_chunks.py 离线分块与 2MB 切分 / 	est_sync_fetch.py 连真源的 sync_fetch 冒烟 / 	est_sync_js.mjs 前端同步层的 refresh / full / `stats().capBytes` / `localInfo` 断言）、**关注页未读与顺序回归**（点开不重建 / 顺序快照 / 全部已读显隐与弹窗共存 / 元数据 stale / 移动端横滑，含造未读的 `clear_read_mirror.js` + `reset_read_marks.py`）、**共享元数据分块取数**（`bench_meta_query.py` 直连 GraphQL 量各路径耗时并对照插件进程固定开销、`probe_meta_peek_rev.py` 验 rev 只读文件头的四种边角，含造 1 万+1 万真实数据的 `--fill`）、**设置页开关逐项**、请求分布诊断、**回归与故障注入**（断源计数与状态行、弹窗无障碍、偏好写失败、TPDB 文案）、**弱网与服务端不可达一组**（`probe_weak_net.py`：连开两次看 assets 是否 304、限速下首屏出卡时间、只掐插件通道验本机镜像兜底、置离线点刷新、页头文案三档宽度）、实测踩过的坑。文档按用途分层、脚本统一放该目录 `scripts/`，**脚本逐个的用途、副作用与跑法见 `SCRIPTS.md`**，从 `NOTES.md` 进入 |
| `tests/tagMerge/` | 映射维护：`NOTES.md`（业务语义）+ `scripts/`（归一化/校验/刮定义，逐个用途见 `SCRIPTS.md`） |
| `tests/SceneBackfill/` | 补档插件的状态机、规则口径、界面令牌与实测坑清单；`scripts/sf_verify.py` 一键验收（selftest / 规则回读 / 下载器连接 / 守护心跳 / state 巡检，只读），`scripts/sf_probe.py` 页面只读取证（列表行徽章与五栏盒模型 / 设置页选中态 / 待处理行 / 列表与卡片字体 / 反代子路径用例），逐个说明见 `SCRIPTS.md`，业务语义见 `NOTES.md` |
| `tests/ImageMetaSync/` | 图库图片元数据回填：全库口径审计、受控 E2E（建库钩子/竞态等待/编号/开关）、无图库兜底、锁与队列、schema 探针；**脚本逐个用途与副作用见 `SCRIPTS.md`**，从 `NOTES.md` 进入 |

## 清理规范

- 测试场景：`sceneDestroy`（Boolean 无 selection；blob 锁拦重试 2-3 次）。
- 测试文件：删测试目录；`db_cleanup.py --prefix <前缀>`（prefix 必填 ≥3 字符，白名单；已自动级联 `scenes_files`/`images_files`/`image_files`/`files_fingerprints` + 孤儿 image 及其子关联）。
- 测试新建实体：diff 快照（performer/tag/studio 前后对比）逐个销毁；确认 pending 队列空、无残留 worker、日志无报错。
- 破坏性操作前备份。
