# JavShotsAuto — 测试入口

> **什么时候看**：改 JavShotsAuto 的钩子 / 后台 worker / 日志输出后要实测时。
> **现在还有效吗**：有效（2026-12-05，Stash v0.32.0，测试库 31 场景）。

## 文件地图

| 东西 | 位置 |
|---|---|
| 源码 | `E:\Temp\stash-jav-tools\JavShotsAuto\`（部署到 `E:\stashAPP\plugins\k6cc\JavShotsAuto`） |
| 运行状态 | 插件目录 `.jsa_state\`：`state.json`（状态库 + `run` 标记）、`queue.jsonl`、`worker.log`、`report_pending.jsonl`、`run_abnormal.warned` |
| 日志页读取 | `stash-testkit/log_tail.py`（GraphQL `logs`，不用登录 UI） |
| 日志规范 | `docs/reference/background-plugin-logging-and-preview.md` |
| 预检回归 | `python stash-testkit/preview_dryrun.py --plugin JavShotsAuto`（断言不下载不入队，只数 `folder_ready` / `would_download`） |

## 实测口径

日志页的行**必须**由 Stash 自己拉起的进程产生。本地 `python JavShotsAuto.py '<fragment>'` 的 stderr 只到控制台，日志页看不到——验证「钩子有没有写日志页」时不要用它下结论。

| 验什么 | 怎么做 | 期望 |
|---|---|---|
| 一轮结果只一行 | 用 GraphQL 改场景字段触发真钩子（如 `sceneUpdate{organized:true}`），再 `python stash-testkit/log_tail.py --grep JavShotsAuto --wait "scene\(s\) queued" --timeout 60` | 一行 `[Plugin / JavShotsAuto] JavShotsAuto: N scene(s) queued (id, …) -> 统计, Ns`，出现时间 ≈ 处理耗时 + 10 秒静默窗口 |
| 一波钩子合并 + 去重 | 10 秒内对同一场景连发两次钩子 | 仍是一行，id 只出现一次，统计数字与 id 数一致（`skip_has_gallery=1`，不是 2） |
| 硬中断告警只报一次 | 把 `state.json` 的 `run` 改成 `{start_at, alive_at=900 秒前, queued:2}`（无 `end_at`），删 `.jsa_state\run_abnormal.warned`，再让 Stash 触发钩子 | 先出 `previous run ended abnormally at HH:MM:SS (2 scene(s) may still be queued)`，紧接着本轮汇总；再触发一次不再重复 |
| 上报失败补发 | 往 `.jsa_state\report_pending.jsonl` 追加一行 `{"text":"..."}` | 下一轮 worker 启动后该行以 `(delayed)` 前缀出现在日志页，成功即从文件移除 |
| 日志页可见性前提 | 查插件 yml | `errLog: info` 必须在，否则插件的 stderr 不进日志页 |

## 误判清单

- 日志页是环形缓冲（默认约 30 行）：跑完很久再去看，旧行已被别的插件挤掉；验证当场用 `--wait`。
- 容器/进程重启后日志清空；`E:\stashAPP` 下没有 `stash.log` 文件是正常的。
- 汇总行天然比钩子晚 10 秒以上（静默窗口），不是卡住；等不到就先看 `.jsa_state\worker.log` 里有没有 `JavShotsAuto: … queued`。
- 现象是「日志页只有一半」时先看 `report_pending.jsonl` 是否堆积：堆积说明 `runPluginOperation` 一直失败（插件被禁用 / GraphQL 不通）。
