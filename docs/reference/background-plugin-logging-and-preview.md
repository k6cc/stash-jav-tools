# 纯后台插件：钩子日志与预检规范

> **读这文件的时机**：写/改一个 `interface: raw`（无页面注入）的纯后台插件，需要把「钩子收到事件 / 后台任务跑完 / 哪里出错」显示到 Stash 的 **Settings → Logs**，或者要给一个会批量写库的任务加「先看一眼会改什么」的预检任务时。发版流程不适用。
> **现在还有效吗**：有效（日志部分 2026-12-05 定，来自 JavShotsAuto；合并窗口一节 2026-12-07 定，来自 javstashAutofill+ 与 sceneGallerySync；预检部分 2026-12-07 定，来自 sceneTranslateAuto 与 ImageMetaSync / tagMergeAuto / studioToolsAuto / javstashAutofill+ / JavShotsAuto 五个任务的实现）。

## 一、要解决的问题

纯后台插件没有界面，用户判断「它到底在不在跑」只能看日志。两种失败模式：

| 失败模式 | 后果 |
|---|---|
| 每个钩子都打一行 | 一次入库 20 部就是 20 行，日志页被刷屏，真正的问题被淹掉 |
| 完全不打 | 用户以为插件坏了；后台崩了也没人知道 |

规范的目标是**一段连续事件只留一条结果行，且任何异常都不许静默**。

## 二、四条硬规则

| 规则 | 做法 | 为什么 |
|---|---|---|
| 1. 钩子正常路径静默 | 钩子只做「入队 + 派生 worker」，不打日志 | 钩子进程活不过几百毫秒，它说不清这一轮结果 |
| 2. 钩子异常必须当场说 | 入队失败、worker 派生失败 → 立刻写一行 | 这种失败没有 worker 会替它说话，漏掉就永远查不到 |
| 3. worker 收尾汇总一行 | worker 把队列 drain 空后**再等一个静默窗口**（按任务类型取，见第六节）复查，没有新事件才收尾，输出一行：事件数、id（最多 5 个）、结果统计、耗时 | 天然把「一波钩子」合成一条，不需要定时器，也不需要常驻计时进程 |
| 4. 失败逐条，但要限量 | 汇总行之后最多再写 3 条原因，超出的写 `+N more, see worker.log` | 用户看日志页就能定位；不把页面刷爆 |

## 三、把行写进日志页的唯一正确姿势

Stash 只收集「**它自己拉起的插件进程**」的 stderr；`\x01k\x02` 那套协议只进任务页。所以：

| 角色 | 写法 |
|---|---|
| 钩子 / 任务进程（Stash 拉起） | 直接写 stderr 纯文本，**只给正文**：Stash 会补 `时间 + [Plugin / 插件名]`，自己再写一遍就成双重前缀 |
| detached worker | 反过来调 `runPluginOperation(plugin_id, {mode: "report", text})`，让 Stash 临时拉起自己；`report` 分支只把 `text` 写 stderr，并 `print('{"output": "ok"}')` |

- **不要**用 `runPluginTask`：那会为每一行造一条 job 记录，批量补库能堆出上百条。
- `report` 分支必须**轻**：不读场景、不碰状态库、不抢锁，只吐一行。
- 上报失败（GraphQL 不可达、插件正被 reload）不能吞：重试一次，还失败就把文本追加到 `report_pending.jsonl`，下一次运行开头补发，并加 `(delayed)` 前缀——晚到可以，丢不行。

## 四、不丢日志：worker 异常中断的检测

detached 进程被 kill、容器重启、Python 崩溃时，没有机会打任何行。用「标记 + 心跳 + 锁」三件套让**下一次事件**替它报告：

| 件 | 内容 |
|---|---|
| `run.start` / `run.end` | worker 开工时写 `{start_at, alive_at, queued}`，收尾时（**仍在持锁状态**）补 `end_at` 并落盘 |
| 心跳 | 每处理一个场景刷新 `alive_at`，长批量不会因为「太久没动」被误判 |
| 锁判定 | 钩子读状态时若能抢到单实例锁，说明没有任何 worker 在跑，这一轮必是硬中断；抢不到且心跳还新，就不吭声 |
| 只报一次 | 提醒过的 `alive_at` 记在旁路文件（`run_abnormal.warned`），**不要去改 state.json**——钩子进程写状态库会和 worker 抢写，可能吞掉数据点 |

告警文案示例：`previous run ended abnormally at 19:27:20 (2 scene(s) may still be queued)`。

## 五、退出竞态

worker 判断「队列空 → 准备退出」与「新钩子刚好入队」之间有一个毫秒级窗口，聚合日志会让它变得**看不见**。两条都要做：

1. worker 在静默窗口结束后再 drain 一次，有东西就继续干（这也是聚合能成立的前提）。
2. 抢不到锁的新 worker 不要立刻 return：短暂重试几次（约 3 秒），覆盖「老 worker 刚释放锁」的瞬间。

## 六、合并窗口：按任务类型分窗口，不要按缓冲条数

钩子派生 worker 的插件，一批事件会派出 N 个 worker，各自在几秒内先后写结果。判断「这一波结束了没有」只有一条靠得住的依据：**这一类任务最近一条结果距今多久**。

| 任务类型 | 窗口 | 为什么 |
|---|---|---|
| 场景（扫描入库派生，天然成批） | 10 秒 | 一次 20 部会在十几秒内陆续到齐，窗口短了合不上 |
| 演员（手动新建，通常只有一条） | 5 秒 | 单条任务不该被批量窗口拖住，但 3 秒太紧：导入时演员是几秒一个陆续建出来的，窗口过短会把一波拆成两行；5 秒对单条只多等 2 秒，感知不到 |

落地要点：

1. 缓冲每行带 `kind` 与时间戳，窗口按 `kind` 查表，缺省 10 秒。
2. 一轮可以只发一部分：到期的 `kind` 发出去，没到期的**追加回缓冲**继续等；不要整文件清空，也不要因为有一条没到期就整批延后。
3. 硬上限（建议 60 秒）防止长批量一直不发声；从「抢到锁」开始算，不是从「第一条入缓冲」算。
4. 单条结果发原文；≥2 条发一行 `scene 3 / performer 1: filled 3, merged 1` + 最多 3 条明细（失败优先），其余指向 `.log`。
5. 锁用 `O_CREAT | O_EXCL`，内容写 `pid 时间戳`，超过 120 秒视为硬杀残留可以抢；只有持锁的进程能取走缓冲。

反例（都试过，都失效）：

| 反例 | 为什么不行 |
|---|---|
| 「缓冲里已有 ≥2 条才等」 | 批量的结果不是同时到，是隔几秒到一条；每个 worker 追加时缓冲里通常只有它自己，判据恒假，等于没有窗口 |
| 所有类型共用一个长窗口 | 手动新建一个演员也要等很久才出结果，单条任务被批量拖累 |
| 窗口比钩子自身的延迟还长 | 用户看到结果的时间 = 钩子延迟 + 窗口；场景本来就要等 20 秒 NFO，再叠 20 秒窗口就像卡死 |
| 每类任务各起常驻计时进程 | 纯后台插件不做常驻进程，重启即失效 |

适用判断：只有「**钩子派生独立进程、每个进程各报各的**」这一类需要缓冲 + flusher。结果本来就在单例 worker 里产生的（队列 + 单例 worker + 静默窗口），直接汇总即可，不要再加一层。

## 七、反例

| 反例 | 问题 |
|---|---|
| 钩子里加定时器 / 起一个 sleep 进程等 10 秒再打日志 | 纯后台插件不做常驻进程；每波事件多一个进程，重启即失效 |
| 每处理一个场景写一行日志页 | 刷屏；用户看不到「这一轮的结果」 |
| 用 `runPluginTask` 打日志 | 每行一条 job 记录，任务页被污染 |
| 只在 worker.log 留痕 | 用户不登服务器就永远看不到；日志页是唯一的「前台」 |
| 用 state.json 记录「已提醒过」 | 钩子与 worker 并发写同一文件，可能丢状态条目 |

## 八、怎么验证（不看 UI）

Stash 的 GraphQL 直接暴露日志环形缓冲，`logs { time level message }` 就能读到日志页的同一批行，插件行带 `[Plugin / <插件名>]` 前缀：

```
python stash-testkit/log_tail.py --grep JavShotsAuto --limit 10
python stash-testkit/log_tail.py --grep JavShotsAuto --wait "scene\(s\) queued" --timeout 60
```

- **本地 `python <插件>.py '<fragment>'` 的 stderr 不进日志页**：日志页只收 Stash 拉起的进程。验钩子输出必须让 Stash 触发（改场景字段 / 任务页 / `runPluginOperation`）。
- 环形缓冲（约 30 行）会挤掉旧行，跑完立刻查；进程重启即清空。
- 行首的 `时间 + [Plugin / 名]` 由 Stash 加，插件正文里不要再写一遍。

## 九、落地样本

`JavShotsAuto`：`config.DRAIN_GRACE_SECONDS`（静默窗口）、`run_worker()`（grace + 汇总）、`server_log()` / `flush_pending_reports()`（上报与补发）、`warn_abnormal_run()`（异常中断告警）、`log.ServerLine()`（纯文本行格式）；实测口径见 `stash-testkit/tests/JavShotsAuto/NOTES.md`。

`javstashAutofill+` / `sceneGallerySync`（钩子派生 worker 各自上报，需要缓冲 + flusher）：`report_buffer.jsonl` + `_split_ready` / `flush_report_buffer`（按 `kind` 查窗口，场景 10 秒、演员 5 秒；只发到期的那一类，未到期的回写缓冲）+ `report_flush.lock`（TTL 120 秒）+ `report_pending.jsonl`（补发）；口径见各自 README 的「日志」节。

## 十、自查清单

- [ ] yml 有 `errLog: info`
- [ ] 正常钩子不打日志；入队 / 派生失败当场打一行
- [ ] worker 收尾只打一行汇总，含数量、id、统计、耗时
- [ ] 失败原因 ≤ 3 条，其余指向 worker.log
- [ ] 日志页写入走 `runPluginOperation`，不建 job
- [ ] 上报失败有重试 + pending 补发
- [ ] `run.start` / `run.end` 齐备，异常中断能在下一次事件时被报出来
- [ ] 静默窗口内有新事件会继续处理，不丢队列
- [ ] 窗口按任务类型分开；只发到期的那一类，未到期的留在缓冲，单条任务不被批量窗口拖慢

---

# 第二部分：预检（Preview）规范

适用：插件有一个「批量写库」的任务（改字段、合并 tag、建图库、下载文件），要提供「点之前先看会改什么」的只读预演。第一部分（一～十节）的日志口径在预检里照用，本节只写差异。

## 十一、预检的六条硬规则

| 规则 | 做法 | 为什么 |
|---|---|---|
| 1. 预检是一个任务，不是一个按钮 | `interface: raw` 没有页面可挂控件，只能加 task：命名 `<原动作> (Preview)`，`defaultArgs.mode` 用 `<原 mode>_preview` | 与现有任务并列，不加 UI、不加 yml 开关（预检没有需要长期保存的配置） |
| 2. 只读是硬约束 | 不调任何 mutation（`sceneUpdate` / `galleryUpdate` / `imageUpdate` / `tagMerge` / `studioUpdate` / `sceneMerge`）、不 `find_or_create_*` 建实体、不下载、不入队、不写 `state` / 队列 / `last_run`、不触发钩子。读 GraphQL、读本地文件、读本地映射表都允许 | 用户点预检的唯一前提是「绝对安全」。一次预检顺手改了数据，用户就再也不敢点 |
| 3. 判定成本决定预检范围 | **本地可判定**（语言判定、映射表命中、字段差异）：全量跑，成本只有一次读库，且只有全量才答得出「到底会改多少」；**要联网/下载**（刮削、stash-box 查询、拉图）：两段式——全量只报候选数与请求量估算，再用 `sample` 对前 N 条真查但不写 | 采样算不出总量；全量联网等于把正式任务跑一遍，用户不敢点 |
| 4. 措辞必须区分「会」与「已」 | 预检行一律 `would update / would merge into … / would fill`；返回结构用 `would_update_*`，不要复用正式任务的 `updated` | 日志页事后无法区分真假，混用会让用户以为已经改了 |
| 5. 页面只留一行汇总 + ≤5 条样例 | 汇总写总量与分原因计数；样例行 `gallery 42 'T': 9 image(s) -> title,code,tags`；逐条明细进插件自己的 `.log`；长任务进度按 10% 台阶出，别按每 50 条 | 日志页是约 30 行环形缓冲，预检刷屏会把真正的失败挤掉（见第一部分四～五节的同类问题） |
| 6. 样本必须自我说明 | 有 `sample` 的任务收尾补一句「sampled N of M，样本不代表全库成功率」 | 失败集中在意料之外的地方（哈希不匹配、源无条目、演员数 ≠1），只展示成功样本会把风险藏起来 |

## 十二、两段式预检的落地形状

```
Preview: 512 studios, 300 already have 'javstash' id, 212 candidate(s) | 2 source(s) -> about 424 scrape(s)
Preview   'Alpha' -> would update (aliases,urls) [javstash]
Preview   'Beta'  -> skip: no exact match in any source
Preview: sampled 5 of 212 candidate(s); sample result is not a success rate for the whole set
```

- 第一段（候选）永远是本地查询，`sample` 默认为 0 时一行网络请求都不发。
- 第二段（样本）走正式管线但 `dry=True`，逐条打印 `would …`；命中样本给字段名，不打印整段译文/整块 JSON。
- 样本量建议 3–5，硬上限 20；每条之间保留正式任务的限速 sleep，别让预检变成打源站。

## 十三、预检里怎么做「只算不写」

三种通行改法，选一种，不要各写一套：

| 手法 | 适用 | 要点 |
|---|---|---|
| 给写入函数加 `dry=False` | 写入集中在一处（`__apply_to_images` / `run_group` / `process_studio`） | dry 时把 `upd` 收集成字段名集合返回，不调用 mutation；调用方拿字段名做样例 |
| 单独写只读的 diff 函数 | 写入路径里夹带建实体（`find_or_create_*`）、解析 id | 例如 `preview_scene_diff()`：只比 title/code/details/director/date/urls 与演员数量，演员/工作室/tag 只报数量、不解析 |
| 抽出选择逻辑共用 | 预检与正式任务都要筛「这轮处理谁」 | 例如 `_batch_scan()`：预览和正式任务共用同一套状态缓存判断，避免两处规则漂移 |

静音：预检期间把「逐条跳过/逐源失败」这类明细日志关掉（正式任务照旧打），只留汇总与样例行，否则几百条 skip 会把页面刷满。

## 十四、反例

| 反例 | 问题 |
|---|---|
| 预检顺手修数据（补空、删孤儿） | 破坏「只读」承诺，用户点一次就中招 |
| 只跑 5 条成功样本就叫预览 | 失败率最高的样本被筛掉了，用户以为全库都能成 |
| 复用正式任务但漏改一处 mutation | 表面 dry，实际写了一条；必须用打桩断言 mutation 调用次数为 0 |
| 预检先写一遍 state「预热」 | 下次正式任务的 `last_run` / `tries` 被污染，重试逻辑算错 |
| 预检把整段译文或整块 JSON 打到日志页 | 30 行环形被一条长行吃掉，且可能带出不该公开的文本 |
| 预检不加 `sample` 上限 | 用户填 500，等于把正式任务跑了一遍还不写结果 |

## 十五、怎么验证（不用实例）

打桩跑一遍，断言三件事：写调用 0 次、样例行 ≤5、汇总字段齐全。模板脚本：`stash-testkit/preview_dryrun.py`（覆盖 ImageMetaSync / tagMergeAuto / studioToolsAuto / javstashAutofill+ / JavShotsAuto 五个预检任务）。

```
python stash-testkit/preview_dryrun.py                # 全部
python stash-testkit/preview_dryrun.py --plugin ImageMetaSync
```

- 每个插件段都用假 gql 记录 query/mutation；`preview_dryrun.py` 会在断言失败时打印实际调用，便于定位漏改的 mutation。
- 改完预检必须回归正式任务：同一函数默认 `dry=False`，真实写入行为、进度行、汇总文案都要与改动前一致（ImageMetaSync 的 wet 路径就会断言「3 张图照写」）。

## 十六、预检自查清单

- [ ] 任务名 `<原动作> (Preview)`，mode `<原 mode>_preview`，yml description 英文一句话说明「只读、看什么」
- [ ] 全程零 mutation、零建实体、零下载、零入队、零 state 写入
- [ ] 本地可判定的跑全量；要联网的只跑候选 + 有限样本，`sample` 有上限
- [ ] 页面一行汇总 + ≤5 条样例，其余进 `.log`；长任务按 10% 台阶
- [ ] 措辞 `would …`，返回键 `would_update_*`，不复用 `updated`
- [ ] 样本结论带「不代表全库成功率」
- [ ] `python stash-testkit/preview_dryrun.py` 全绿；正式任务路径回归过一次
