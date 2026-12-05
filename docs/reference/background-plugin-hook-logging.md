# 纯后台插件钩子日志规范

> **读这文件的时机**：写一个 `interface: raw`（无页面注入）的纯后台插件，需要把「钩子收到事件 / 后台任务跑完 / 哪里出错」显示到 Stash 的 **Settings → Logs** 时。改代码、发版不适用。
> **现在还有效吗**：有效（2026-12-05 定，来自 JavShotsAuto 的实现与实测）。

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
| 3. worker 收尾汇总一行 | worker 把队列 drain 空后**再等一个静默窗口**（建议 10 秒）复查，没有新事件才收尾，输出一行：事件数、id（最多 5 个）、结果统计、耗时 | 天然把「一波钩子」合成一条，不需要定时器，也不需要常驻计时进程 |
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

## 六、反例

| 反例 | 问题 |
|---|---|
| 钩子里加定时器 / 起一个 sleep 进程等 10 秒再打日志 | 纯后台插件不做常驻进程；每波事件多一个进程，重启即失效 |
| 每处理一个场景写一行日志页 | 刷屏；用户看不到「这一轮的结果」 |
| 用 `runPluginTask` 打日志 | 每行一条 job 记录，任务页被污染 |
| 只在 worker.log 留痕 | 用户不登服务器就永远看不到；日志页是唯一的「前台」 |
| 用 state.json 记录「已提醒过」 | 钩子与 worker 并发写同一文件，可能丢状态条目 |

## 七、怎么验证（不看 UI）

Stash 的 GraphQL 直接暴露日志环形缓冲，`logs { time level message }` 就能读到日志页的同一批行，插件行带 `[Plugin / <插件名>]` 前缀：

```
python stash-testkit/log_tail.py --grep JavShotsAuto --limit 10
python stash-testkit/log_tail.py --grep JavShotsAuto --wait "scene\(s\) queued" --timeout 60
```

- **本地 `python <插件>.py '<fragment>'` 的 stderr 不进日志页**：日志页只收 Stash 拉起的进程。验钩子输出必须让 Stash 触发（改场景字段 / 任务页 / `runPluginOperation`）。
- 环形缓冲（约 30 行）会挤掉旧行，跑完立刻查；进程重启即清空。
- 行首的 `时间 + [Plugin / 名]` 由 Stash 加，插件正文里不要再写一遍。

## 八、落地样本

`JavShotsAuto`：`config.DRAIN_GRACE_SECONDS`（静默窗口）、`run_worker()`（grace + 汇总）、`server_log()` / `flush_pending_reports()`（上报与补发）、`warn_abnormal_run()`（异常中断告警）、`log.ServerLine()`（纯文本行格式）；实测口径见 `stash-testkit/tests/JavShotsAuto/NOTES.md`。

## 九、自查清单

- [ ] yml 有 `errLog: info`
- [ ] 正常钩子不打日志；入队 / 派生失败当场打一行
- [ ] worker 收尾只打一行汇总，含数量、id、统计、耗时
- [ ] 失败原因 ≤ 3 条，其余指向 worker.log
- [ ] 日志页写入走 `runPluginOperation`，不建 job
- [ ] 上报失败有重试 + pending 补发
- [ ] `run.start` / `run.end` 齐备，异常中断能在下一次事件时被报出来
- [ ] 静默窗口内有新事件会继续处理，不丢队列
