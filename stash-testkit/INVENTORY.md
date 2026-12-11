# INVENTORY — 任务 → 脚本映射表

> AI agent 入口：**先读本文件**找"我要做 X 该跑哪个脚本"；硬约束与坑见 `README.md`，业务语义深查见各 `tests/<plugin>/`（入口一律是该目录的 `NOTES.md`，它只放文件地图与路由，正文按用途分文件）或 `_archive/`。
> 本表更新频率低（新增测试脚本时才改），改动时务必同步 `README.md` 脚本索引。

## 30 秒连接

- 实例：`http://localhost:9999/graphql`，配置目录 `E:\stashAPP\`
- 认证：请求**双发** `ApiKey: <key>` + `Authorization: Bearer <key>` 头（缺一不可，已封装在 `stash_client.py`）
- 配置：复制 `config.example.json` → `config.json`（已 gitignore），填 `api_key` / `db_path` / `stash_exe` / `ffmpeg_exe` / `test_dir`
- 冒烟：`python stash_client.py`（应打印场景数）

## 任务 → 脚本

| 我要做 | 跑什么 | 关键命令 |
|---|---|---|
| 冒烟/确认连得上 | `stash_client.py` | `python stash_client.py` |
| 造内容唯一测试视频（避 oshash 去重） | `gen_test_video.py` | `python gen_test_video.py --dir <测试目录> --prefix TST- --count 3` |
| 触发增量扫描（勿 rescan） | `stash_client.Stash.trigger_scan` | `python -c "from stash_client import Stash; Stash().trigger_scan([r'...'])"` |
| 等新场景入库 | `stash_client.Stash.wait_for_scene` | `s.wait_for_scene(q="TST-", timeout=120, interval=5)` |
| 销毁单场景（blob 锁拦时重试 2-3 次） | `stash_client.Stash.destroy_scene` | `s.destroy_scene("225")` |
| **测试收尾清 DB 孤儿**（files + scenes_files + images_files + image_files + files_fingerprints + 孤儿 image） | `db_cleanup.py` | `python db_cleanup.py --prefix TST- --dry-run` → 确认清单 → 去掉 `--dry-run` 真跑（自动停/启 Stash） |
| 生成论坛帖截图（演员/场景/工作室自动匿名化） | `screenshots/scenarios/*.mjs` | 先 `stash-testkit\screenshots\launch-chrome.bat`，`node stash-testkit/screenshots/scenarios/stashdiscover-discover-page.mjs`；输出落 `docs/forum/img/`，规则见 `screenshots/NOTES.md` |
| 测新场景入库类插件（nfo / javstashAF+ / sceneGallerySync） | 流程：gen_test_video → 放同名 .nfo/-cover.jpg → trigger_scan → wait_for_scene → 给 hook 留延迟（javstashAF+ 默认 20s）→ 验证 → db_cleanup | 见 `README.md` 测试生命周期；图库钩子类（ImageMetaSync）见 `tests/ImageMetaSync/NOTES.md` |
| 测演员解析类插件（performerCreate 钩子） | 直接 `performerCreate` mutation，不用视频 | 骨架见 `README.md` E2E 节；用例见 `tests/javstashAutofill/scripts/test_e2e.py` |
| 测 tagCreate 失败兜底（nfoSceneParser） | `tests/nfoSceneParser/scripts/test_tag_create_fallback.py` | `python tests/nfoSceneParser/scripts/test_tag_create_fallback.py offline <插件目录>` |
| 测 tagCreate 兜底真库端到端 | `tests/nfoSceneParser/scripts/test_tag_create_fallback_live.py` | 自动挑候选源名，测完自清理 |
| **部署/更新插件并校验版本** | `deploy_plugin.py` | `python deploy_plugin.py E:/Temp/stash-jav-tools/SceneBackfill --in-place`（覆盖文件 → reloadPlugins → 轮询 version；同 id 旧副本会报警）。从插件源安装的插件必须加 `--in-place`，删目录会被 Stash 当成卸载，检查更新失效。改完 README 等非代码文件补跑 `--check` 比 md5 |
| 跑任意插件 op（参数复杂时必用） | `plugin_op.py` | `python plugin_op.py SceneBackfill '{"mode":"capture","lang":"zh"}'`（或 `--file args.json`；`--raw` 看 errors） |
| **看服务器日志页 / 验证纯后台插件写进日志** | `log_tail.py` | `python stash-testkit/log_tail.py --grep JavShotsAuto --limit 10`；等新行：`... --grep JavShotsAuto --wait "scene\(s\) queued" --timeout 60`（走 GraphQL `logs`，不用登录 UI） |
| **改完纯后台插件预检 / 发版前验「零写」** | `preview_dryrun.py` | `python stash-testkit/preview_dryrun.py`（5 个插件全跑，5/5 PASS 才算过）；`--plugin tagMergeAuto` 单跑、`--list` 看用例。断言写调用 0 + 汇总行/样例数对得上 |
| **改钩子日志合并窗口 / 发版前验「一批一行」** | `report_buffer_dryrun.py` | `python stash-testkit/report_buffer_dryrun.py`（javstashAutofill+ / sceneGallerySync，26 条断言全绿才算过）；`--plugin sceneGallerySync` 单跑。假时钟 + 假 stash，断言「爆发合一行、单条原文、演员 5 秒先出、锁占用不抢、失败落 pending」 |
| **改插件配置 / 临时切模式测试**（别手搓 `configurePlugin`） | `set_plugin_config.py` | `python set_plugin_config.py SceneBackfill --dump` 看整份；`... SceneBackfill pipeline=whisparr` 改一项（其余原样回传 + 回读校验）；`--unset pipeline` 还原；`--dry-run` 只看差异。默认拒绝键数变少的写入 |
| 改插件状态做 UI 验证前存/还原 | `state_snapshot.py` | `snap` → 测 → `restore`（先停守护，否则 90 s 内被整份覆盖）；`stats [--field holdReason]` 看字段填充 / 取值分布 |
| 多视口 UI 回归（对齐/列数/换行/横向溢出） | `ui_probe.py` | `python ui_probe.py --path /plugins/SceneBackfill --selector ".sb-check-name" --sizes 345,390,768,860,1024` |
| **测主题适配前确认当前主题**（名字/变体/底色变量） | `page_theme.py` | `python page_theme.py`（先起 9222；`--path` / `--vsize` 可选，`--json` 出机读版）。主题会在两次实测之间被换掉，别据「取色不对」直接下结论 |
| **主题回归存基线**（令牌 + 越界探针 + 角标几何，可 diff） | `theme_snapshot.py` | `python theme_snapshot.py --plugin SceneBackfill --out snap-default.json`；换到下一套主题再跑 `--baseline snap-default.json`。判据：令牌被删或值变才算漂移，新增放行 |
| **主题令牌契约检查**（静态兜底 + 运行时层级/对比度） | `theme_tokens.py` | `python theme_tokens.py --plugin stashDiscover`；`--static-only` 不启浏览器，`--strict` 把 warning 当失败。先 `page_theme.py` 确认主题，每套主题都跑一遍 |
| 给某个控件/弹窗截图（只截目标，不整页，避封面审核） | `shot_clip.py` | `python shot_clip.py --js prep.js --sel ".ssd-dp-fields-modal" --out E:/Temp/x.png --path /plugins/stashDiscover --vsize 1400x900`（先起 9222） |
| 发版前查死代码（CSS 类 / CSS 变量 / JS 函数，只报候选） | `scan_dead_refs.py` | `python scan_dead_refs.py --plugin stashDiscover`（拼接类名与 IIFE 命名会误报，删前搜前缀确认） |
| **多处文案 / 口径批量替换**（含中文，命不中不写） | `bulk_edit.py` | edits.json 写 `[{"file":"SceneBackfill/README.md","old":"旧串","new":"新串","count":1}]` → `python stash-testkit/bulk_edit.py edits.json --dry-run` 看过再真跑 |
| SceneBackfill 发版前一键验收（只读） | `tests/SceneBackfill/scripts/sf_verify.py` | `python sf_verify.py`（selftest + 规则回读 + 下载器连接 + 守护心跳 + state 巡检；`--with-worker-start` 可拉起守护） |
| 量列表行/徽章盒模型（只读，不截图） | `tests/SceneBackfill/scripts/sf_probe.py` | `python sf_probe.py rows --tab 下载 --sizes 1575,1000,760`（每行徽章文本 + 五栏左右缘 + 行高 + clip）；`chips` 看设置页选中态、`pending` 看待处理/入库行、`nav` 看导航角标与主题接管、`title-compare` 比列表与卡片字体、`appurl` 验反代子路径（只要 node） |
| tagMerge 映射维护/校验 | `tests/tagMerge/scripts/` | `tagmap_norm.py` / `tagmap_verify.py` / `tagmap_scrape_defs.py`（用法见 `tests/tagMerge/SCRIPTS.md`） |
| 探 javstash 某番号/演员 | `tests/javstashAutofill/scripts/probe_javstash.py` | `python probe_javstash.py --code T38-072` / `--performer 三上悠亜` / `--fetch <uuid>` |
| 诊断某番号为何没进 binge 首页热门 | `tests/binge/scripts/probe_trending_filter.py` | `python probe_trending_filter.py [番号] [lookback天数]`（模拟前端过滤链，逐条打印 SKIP 原因） |
| 测 Stash HLS 段生产节奏 | `tests/binge/scripts/hls_segment_probe.py` | `python hls_segment_probe.py --scene 244 --minutes 2 --lead 10 --reset-cache [--ffprobe]` |
| 真实 Chrome 播放 HLS / A/B | `tests/binge/scripts/hls_chrome_probe.py` | `python hls_chrome_probe.py --scene 244 --seconds 150 [--seek 600] [--engine native\|hlsjs]` |
| 探 tagCreate 幽灵 id 边界 | `tests/nfoSceneParser/scripts/probe_ghost_id.py` | 直发原始 mutation，确认钩子合并时不返回已删 tag 的 id |
| 验 stashDiscover 性别偏好三条链路（D15 豁免 / D16 查询输入 / T8 入库剪枝） | `tests/stashDiscover/scripts/probe_gender_plan.js`、`probe_gender_query_ids.py` | D15+T8：`page_eval.py probe_gender_plan.js --path /performers/8`（或 `/plugins/stashDiscover`）；D16：先 `start_chrome.py --port 9222` 再 `python probe_gender_query_ids.py --host stashdb.org`。判据与副作用见 `tests/stashDiscover/SCRIPTS.md` |
| 量首页查询链路（各请求耗时体积、超时不重试、慢链路） | `tests/stashDiscover/scripts/measure_home_timeline.py` | `python measure_home_timeline.py chain --base http://127.0.0.1:9999 --phases baseline,hold40,net2000 --out E:/Temp/chain.json`（只读库，会清插件缓存；读法见 `tests/stashDiscover/PITFALLS.md`「首页查询链路」） |
| 量「一批演员 ID 一条请求取头像」的耗时体积，对照逐条 | `tests/stashDiscover/scripts/probe_costar_avatar_batch.py` | `python probe_costar_avatar_batch.py --sizes 12,48,96 --skip-single`（只读；不加 `--skip-single` 会真打几百条请求，源站随后整体拒绝几分钟） |
| **改增量镜像落盘/分块/取数后回归** | `test_sync_chunks.py`（离线，含 2MB 切分与 prune）/ `test_sync_fetch.py`（连真源）/ `test_sync_js.mjs`（前端同步层） | `python stash-testkit/test_sync_chunks.py`；`python stash-testkit/test_sync_fetch.py --days 7`；`node stash-testkit/test_sync_js.mjs`。三套都 ALL PASS 才算过 |
| 量 TPDB REST 页量 / 限速 / 延迟 | `probe_tpdb_rest.py` | `python stash-testkit/probe_tpdb_rest.py`（各收藏站点 total/last_page）；`... --burst 40`（40 个连打、零间隔，看 429 与延迟分布） |
| 查 DB 孤儿（只读） | 直连 sqlite3 | 见 `README.md` 硬约束"DB 直写前停实例" |

## 硬约束（每条都踩过，别再踩）

完整版见 `README.md` 硬约束清单；最高频 4 条：

1. **DB 直写前必停 Stash**（运行中改 SQLite 内存缓存/WAL 不一致）；`db_cleanup.py` 已内置停→写→重启
2. **别用 `rescan:true`**（metadataScan 全量重扫触发 hook 风暴崩溃）；测试一律增量扫描
3. **测试视频内容必须唯一**（`gen_test_video.py` 保证），复制已有文件会被 oshash 合并进旧场景
4. **GraphQL 查询写 `.py` 脚本文件**，别在 PowerShell 命令行内联（`$id`/`!` 会被插值导致 422）

## 归档

历史排查结论、一次性验证报告见 `_archive/`，深查时再翻；主 README 与本文件不重复这些内容。

## 沉淀规范（用户说"沉淀本轮经验"时遵守）

**触发**：测试/证实/修改完成后，用户明确要求"沉淀"时，按本节把本轮经验写入本工具集。不是每次测试都写，只写"下次还会用到"的东西。

### 第一步：按信息类型分流到对应位置

| 本轮产生了什么 | 写到哪 |
|---|---|
| 新脚本/新工具/新入口 | 索引规则：**插件级脚本只精确到 `tests/<插件名>/` 目录行、仅在 README 用途列补充能做什么**（不单独一行、不进 INVENTORY 任务表）；**多插件共用/系统层面**的脚本才在 README 单独一行介绍；INVENTORY 任务表**只收录高频任务脚本**（冒烟/造视频/扫描/等场景/清孤儿/常用单测入口等），低频诊断探针一律只进 README 用途列 |
| 下次还会踩的坑（运行时/数据语义/schema/外部源/工具链） | `README.md` 硬约束清单对应分类下加一条 |
| 最高频新坑（top 里换进来一条） | 同步更新本文件"硬约束 top N"与 README 入口描述 |
| 某插件特有的业务语义（映射规则、刮削口径、字段语义） | 对应 `tests/<plugin>/`，入口是 `NOTES.md`；分层见下方「按用途分层」，不要进主 README |
| 一次性验证结论（X/Y PASS、过程修复的 bug、某次排查根因） | `_archive/<描述性文件名>.md`（文件名带版本号/日期，如 `xxx-v1.2.0-validation.md`） |
| 配置项变化（新字段、路径变动） | `config.example.json` 加字段说明 |
| 通用工具脚本能力增强（如 db_cleanup 新增清理范围） | 改脚本 docstring + 同步 README 硬约束/清理规范描述 |

### 第二步：写作规范

- **操作导向，不是时间序**：写"做 X 会 Y"，不写"我们当时做了 A 然后 B 然后 C"。例：`tagCreate 被别名占用名会返回 null`，不写"2026-09-23 我们跑 test_xxx 发现..."。
- **一句话说清规则，不展开因果**：硬约束写成动词开头、条件明确；"会导致什么/为什么"除非是下次必须知道的前提，否则不写。
- **同一信息只在一处**：通用硬约束只进 README；业务语义只进子目录 NOTES；别处用指针"见 README 硬约束"或"见 tests/tagMerge/NOTES"，不复制。
- **_archive 文件要自包含**：文件名带版本/日期；正文开头一句话说明"这是哪次验证/排查、结论是什么"，深查的人不读 git log 也能懂。
- **删旧不删错**：发现旧文档与新结论矛盾时，改旧文档或把旧文件移到 `_archive/`，不要两份并存。
- **按用途分层，单文件别超一屏**：一个插件的文档超过约 200 行就拆。`NOTES.md` 只留「文件地图 + 快速路由 + 实测环境」，其余按用途分文件——数据层语义 / 功能口径 / 实测坑 / 版本历史 / 脚本总览各一份。新内容先判断属于哪一类再落笔，不要往 `NOTES.md` 里堆。样板见 `tests/stashDiscover/`。
- **机制型结论不要留在历史里**：轮次记录只答「这轮改了什么」，可复用的反直觉结论（CSS 层级、宿主机制、测试前提）一律挪进 `PITFALLS.md` 并按主题归组，历史里留一句指针。
- **脚本单独子目录**：脚本进 `<plugin>/scripts/`，与文档分开（一次验证常带 20+ 个探针，混在文档目录里既难找又难看）。移动后要同步脚本头部注释里的 `cd`/`cat` 路径与任何 `__dirname` 相对定位。
- **脚本的地方只写脚本**：每个脚本验什么、会不会写数据、怎么跑，统一进该目录的 `SCRIPTS.md`（主 README 用途列只写这个目录能做什么，不逐个列脚本）。

### 第三步：反模式（不要写）

- 设计辩护（"为什么不会循环""为什么这个架构是对的"）——除非它直接影响下次操作
- 排查过程流水账（"先试了 A 不行，又试了 B"）
- 仓库发版/CI/AGENTS.md 范畴的内容（那是主仓库 `AGENTS.md` 的事）
- 已被脚本/工具自动覆盖的人工步骤（例：db_cleanup 已自动清 visual_files 孤儿，就别再在文档里教"手动 SQL 删三表"）
- 过期快照（"2026-09 时 javstash 状态是..."）——会过期的状态表不进主文档，要留就放 `_archive/` 并带日期

### 第四步：自检清单

沉淀完跑一遍：

- [ ] 新增/改动的脚本，INVENTORY 任务表和 README 脚本索引两边都加了？
- [ ] 新坑进了 README 硬约束的正确分类？
- [ ] 业务语义有没有误塞进主 README（应该进子目录 NOTES）？
- [ ] 一次性结论有没有误塞进主 README（应该进 `_archive/`）？
- [ ] 同一信息有没有在两处写不同措辞？
- [ ] 本文件 top 硬约束要不要换入新坑？

