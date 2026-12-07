# sceneTranslateAuto

> v1.3.6：Stash 日志页只留结果、不放翻译原文——逐条明细写插件日志文件，页面只留 10% 台阶进度、跨行收尾总账与 worker 收尾一行汇总（单任务带 ≤30 字译文标题），一次运行超过 30 行明细时补一行说明挡掉多少条；「Full Scan (Preview)」新增 `kanji_only` 计数，提示纯汉字文本可能是不带假名的日文。

Stash 纯后台插件（`interface: raw`，不注入任何页面脚本/样式）：场景创建/更新时自动把标题（title）与简介（details）翻译为目标语言并写回，**其关联图库（gallery）同步翻译**；任务页可对存量场景全量执行同一管线。

与 UI 版 [sceneTranslate](../sceneTranslate/README.md) 的关系：复用同一套翻译引擎（google_free / google_api / microsoft / baidu / deepl / openai）与 `config.json` 密钥格式，但**无页面按钮、无翻译代理、无端口**——Python 后台直接调用翻译 API，写回走 GraphQL `sceneUpdate`。

## 依赖

- Python（Stash 内置运行环境即可，标准库 only，无第三方依赖）
- 需要容器/宿主机可访问翻译 API 外网（google_free 直连 `translate.googleapis.com`；其余引擎按 `config.json` 配置）
- 无需本地端口，Docker 部署**无需映射额外端口**

## 安装

1. 将整个 `sceneTranslateAuto` 文件夹复制到 Stash 插件目录（通常为 Stash 数据目录下的 `plugins/`）
2. 重启 Stash，在「设置 → 插件」中确认 Scene Translate Auto 已启用
3. 新建/更新任意场景即可验证 hook 生效（标题为非目标语言时自动翻译）；任务列表页出现「Full Scan & Translate」即安装成功

## 设置

### Stash 插件设置页

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| 翻译引擎 / Engine | STRING | `google_free` | `google_free`（免密钥）/ `google_api` / `microsoft` / `baidu` / `openai` / `deepl` |
| 目标语言 / Language | STRING | `zh-CN` | `zh-CN` / `zh-TW` / `en` / `ja` / `ko` / `ru` / `ar` / `fr` / `de` / `es` / `pt` / `it` |
| 全量扫描并发 / Scan-all concurrency | STRING | `3` | 存量批量翻译线程数；docker/低功耗设备建议 2-3 |
| 同步翻译关联图库 / Translate linked galleries | BOOLEAN | 开 | 翻译场景时顺带翻译其关联图库的标题/简介（图库按自身语言判断） |
| 钩子入队延迟 / Hook enqueue delay (s) | STRING | `25` | 新场景创建/更新后延迟处理翻译，等 nfoSceneParser / javstashAutofill+ 先写入元数据；入队记录 title/details 快照，仅内容变化才刷新延迟（无关字段更新如 stash_id 不顺延），同场景覆盖合并不累积任务；机械硬盘/多插件环境建议 30-60 |

### config.json（插件目录，大部分配置）

支持 `//` 注释，修改**无需重启**（每次处理时重新读取）：

| 配置 | 默认 | 说明 |
|---|---|---|
| `engines` | 各引擎密钥为空 | **按引擎分区**：`google_api`（apiKey）/ `microsoft`（apiKey, region）/ `baidu`（appId, secret）/ `openai`（apiKey, model, baseUrl）/ `deepl`（apiKey, freeApi, baseUrl）；`google_free` 免密钥无需配置。选用对应引擎时填写该区块 |
| `rateLimits` | google_free 3 / baidu 1 / 其余 2 | 引擎级每秒最大翻译请求数（QPS 令牌桶，hook 与全量任务共用） |
| `batchSize` | 10 | 全量任务并发分组大小：每 N 个场景一组，组内串行翻译、组间并行（上限 `scanAllConcurrency` 组）；非请求合并数，每场景 title+details 合并一次请求 |
| `codePattern` | `[A-Za-z]{2,10}[-_ ]?\d{2,6}` | 番号正则：全文匹配=纯番号跳过；部分匹配=翻译后原样还原 |
| `minLength` | 4 | 短于此字符数的标题/简介跳过（防番号/缩写/代词误翻） |
| `alwaysTranslateCJK` | false | 纯汉字、无假名的文本也送翻：中文与「纯汉字日文」字形重合（`製品安全管理規程` / `機械設備取扱説明書`），启发式分不出来，默认按中文跳过。打开后每个纯汉字标题/简介各打一次请求，引擎原样返回的不写回、记 no-op 缓存。只影响纯汉字文本，含假名的日文照常翻译；中文库保持 false |
| `cacheHours` | 24 | 翻译缓存有效期（小时），内容一致且在有效期内不重复翻译 |

## 触发方式与行为

| 入口 | 触发 | 行为 |
|---|---|---|
| 钩子 `Scene.Create.Post` / `Scene.Update.Post` | 场景创建/更新 | 语言预检（毫秒级，无网络）→ 需翻译则写入 pending 队列（带时间戳与 title/details 快照，同场景覆盖合并；同内容更新跳过重入队不刷新延迟）并 spawn 单例后台 worker → worker 按「钩子入队延迟」到期后读当前标题翻译并写回，**顺带翻译关联图库（按「同步翻译关联图库」开关）**（hook 立即返回，不阻塞 Stash） |
| 任务「Full Scan & Translate」 | 任务列表页手动点击 | 全库分页扫描存量场景 → 按 `batchSize` 分组并发 + 限速 → 批量写回（不经过入队延迟；关联图库按开关同步；缓存跳过已翻译，可中断重跑） |
| 任务「Full Scan (Preview)」 | 任务列表页手动点击 | dry-run 审计：仅分页扫描统计需翻译的场景/图库数量，**不调用翻译 API、不写回任何字段**；摘要输出到 Stash 任务日志，全量目标清单（scene id + 标题预览 + 关联图库）写入插件日志文件 `scene_translate_auto.log`，供跑全量前评估规模 |

## 日志

| 位置 | 内容 |
|---|---|
| Stash 日志页（前缀 `[Plugin / Scene Translate Auto]`） | 只放结果、不放过程，也不放翻译原文（日志页只有约 30 行环形缓冲）：钩子正常路径静默；worker 收尾**一行汇总**（数量 / 耗时 / translated / skipped / failed，任务少时带上逐条结果、最多 30 字译文标题，任务多时给前几个场景 id），失败最多再跟 3 行明细并标注 `see dead_letter.jsonl`；全量任务只在跨过 10% 台阶时出一行合并统计，收尾一行总账，两者都以 `details: scene_translate_auto.log` 指向明细；一次运行超过 30 行逐条明细时，多出的只进文件并补一行说明挡掉了多少条 |
| 插件日志文件 `scene_translate_auto.log` | 排查信息：逐场景处理结果（翻译了什么 / 哪些字段没写及原因：`target` `unchanged` `rejected` `cache` `race` `read`）、被拒收与竞态重译的「原文 → 译文」预览（各截 80 字，只在这里出现）、图库报错、全量任务进度与 dry-run 目标清单；全量任务收尾一行按字段计数（title/details 分别多少个写回、多少条被拒收/原样返回、多少个场景失败），有 OpenAI 调用时再跟一行 token 用量 |
| 失败台账 `auto_state/dead_letter.jsonl` | 翻译失败的场景/图库逐条留档（时间、id、原因）；插件不会自动重试——改回非目标语言触发钩子，或跑一次「Full Scan & Translate」即可重跑 |
| 待补发汇总 `auto_state/report_pending.jsonl` | 汇总写不进日志页时重试一次，仍失败排进这里，下一轮 worker 开头以 `(delayed)` 前缀补发 |

汇总行示例（一波 4 个任务：2 个写回、1 个无需翻译、1 个失败）：

```
[Plugin / Scene Translate Auto] SceneTranslateAuto: 4 task(s) in 12s -> translated=2, skipped=1, failed=1 (530, 273, 250, 246) | details: scene_translate_auto.log
[Plugin / Scene Translate Auto] scene 246 failed: translate failed [google_free]: HTTP Error 429 ... (see dead_letter.jsonl)
```

单条钩子任务（任务少时逐条结果直接并进汇总行）：

```
[Plugin / Scene Translate Auto] SceneTranslateAuto: 1 task(s) in 14s -> translated=1, skipped=0, failed=0 | scene 530 translated: title,details 「中文标题」 | details: scene_translate_auto.log
```

队列静默：pending 目录见空后再等 3 秒（`DRAIN_GRACE_SECONDS`）复查一次，避免 worker 刚好退出、新任务没人认领；台账与 pending 文件都落盘，worker 被硬杀后下一次钩子会重新 spawn 续跑。

## 核心机制

**语言判断**（预检，启发式无网络；目标语言 `zh-CN`/`zh-TW`/`en`/`ja`/`ko`/`ru`/`ar`/`fr`/`de`/`es`/`pt`/`it`）：

| 文本特征 | 判定 | 已译（跳过） | 需译 |
|---|---|---|---|
| 全文匹配番号 | 标识符 | 任意目标 | — |
| 含假名（只认假名字母，`・` `ー` `゠` 等符号不算） | `ja` | ja | 其余 |
| 含 CJK 无假名 | `zh` | zh | 其余 |
| 含谚文 | `ko` | ko | 其余 |
| 含西里尔文 | `ru` | ru | 其余 |
| 含阿拉伯文 | `ar` | ar | 其余 |
| 含拉丁扩展变音符（é à ñ ö ß 等） | `latin_ext` | fr/de/es/pt/it | 其余 |
| 纯 ASCII | `en` | en | 其余 |
| 其他 | `other` | — | 翻译 |
| 短于此 `minLength` | — | — | 跳过 |

拉丁语族（法/德/西/葡/意）共用变音符判定：目标为该族任一语言时含变音符即视为已译，不区分彼此（单向「源语→目标语」场景下可接受）；韩语/俄语/阿拉伯语字符独立、判定精确。

- **预检与复检共用一张 cls 表**（`classify` + `is_target_class`）：预检「需不需要翻」= 复检「是不是目标语言」的反面，不会出现同一串文本一侧当已译、另一侧当非中文的矛盾。
- **含假名即翻译**：日文天然汉字多于假名（`機械設備の安全管理` 8 汉字 : 1 假名），按汉字占比判「已译」会漏掉大量真日文，判定只看有没有假名字母。
- **纯汉字日文与中文同形**（`製品安全管理規程`、`機械設備取扱説明書`）无假名可依，判为中文跳过；要覆盖这类标题，在 `config.json` 打开 `alwaysTranslateCJK`（引擎原样返回则不写回）。「Full Scan (Preview)」会报 `kanji_only` 数量，先看规模再决定要不要开。
- `・` `ー` 这类符号不计入假名：中文标题里的「第一章・序章」不会被判成日文，中文译文里残留的「小仓・由衣」也不会被判成非中文。

**写回语义**：

- 只写 `title` / `details`，**`code`（番号）字段绝不写**；标题内番号 token 翻译前提取、翻译后原样还原（占位符丢失时自动补回标题开头）
- 翻译结果**已是目标语言**且**与原文不同**才写回（引擎原样返回/半吊子翻译不写）
- **字段级结局**：每个字段最后落在 `translated`（写回）/ `unchanged`（引擎原样返回，记为 no-op 缓存）/ `rejected`（结果未通过目标语言复检）/ `empty` / `cache` / `race`（写回前被他人改写）/ `read`（重读失败）之一。日志页与任务返回值按字段分开计数，被拒的会写一行插件日志（原文 → 译文预览）；全量汇总里的 `skipped` 指该场景**连同它的图库**都没有任何字段写回
- **竞态保护**：钩子入队延迟（默认 25s）让 nfoSceneParser / javstashAutofill+ 等插件先写完元数据，worker 读到的是"最后一次写入后"的快照；入队记录 title/details 快照——无关更新（如只写 stash_id）命中同快照跳过重入队、不刷新延迟，仅内容变化（nfo 真改写）才顺延；写回前再重读当前 title/details，若与本次快照不一致——**已是目标语言**则放弃对应字段写回（尊重 nfo 加工标题等新内容），**仍非目标语言**则以当前值重译写回（最多重译一次），保证"一切非目标语言最终翻译为目标语言"且不覆盖目标语言内容；重读失败/实体消失时保守跳过写回
- **图库同步**：worker 按**图库自身语言**判断，只补翻译未到目标语言的图库——已翻译/手动编辑过的图库不动（不强制与场景标题一致）；写回走 `galleryUpdate`，不订阅 Gallery 事件，无循环；可在插件设置页关闭（默认开）
- 防循环：写回后再次触发 `Scene.Update.Post` → 语言复检（`is_target_language`）拦截，闭环终止
- 后台 worker 单例（pid 锁），同时只跑一个消费进程，低功耗设备友好

**限速与断点**：令牌桶按引擎 QPS 限速（baidu 免费版 QPS=1，勿调高）；翻译缓存按原文快照比对（内容一致跳过，用户改回非目标语言会重新翻译）；失败场景记入 `auto_state/dead_letter.jsonl`（含原因），Stash 日志页的失败行末尾标注该文件——插件不自动重试，重跑见「日志」表。

## 文件说明

| 文件 | 说明 |
|---|---|
| `sceneTranslateAuto.yml` | Stash 插件定义（hooks + 任务 + 5 项设置） |
| `sceneTranslateAuto.py` | 后台逻辑：语言预检、六引擎多段翻译、限速器、缓存、pending 队列与单例 worker |
| `config.json` | 引擎密钥 + 限速/批量合并/番号正则/长度阈值/缓存参数 |

## 注意事项

- 插件会**改写场景的标题与简介**；运行全量扫描前建议先做一次库备份（Stash「设置 → 任务 → 备份」）
- 禁用插件（设置 → 插件 → 关闭）即关闭自动翻译，无需其他开关
- 与 sceneGallerySync 同挂 `Scene.Update.Post`：两者 hook 均只做轻量预检/入队（毫秒级），互相不阻塞；本插件不订阅 Gallery/Image 事件
- **图库翻译范围**：仅翻译场景**关联的**图库；由 sceneGallerySync 等创建的图库若在场景翻译前创建（快照了源语言元数据），会在下次场景更新或全量任务时被补齐翻译；关闭「同步翻译关联图库」后不再翻译任何图库
- 全量任务耗时长（受引擎 QPS 限制，1 万条 × baidu 1 QPS ≈ 数小时），可在任务运行中或中断后重跑，缓存自动跳过已处理场景
- 付费引擎（baidu / microsoft / deepl / openai）按字符/请求计费，批量任务前请确认配额
