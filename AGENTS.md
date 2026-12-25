# AGENTS.md

本仓库是 Stash 插件集合（monorepo）：`sceneTranslate` / `sceneGallerySync` / `studioTools` / `JavStashLinker` / `performerMerge` / `tagMerge` / `studioToolsAuto` / `tagMergeAuto` / `sceneTranslateAuto` / `javstashAutofill+` / `stashDiscover` / `ImageMetaSync` / `peekaboo` / `SceneBackfill` / `JavShotsAuto` 共 15 个插件 + 根 `README.md` 版本表 + `stash-testkit/`（实例测试工具集，非发布物，见末尾「测试工具集」节）。插件版本以各 `<name>.yml` 的 `version:` 为权威，Stash 实际读取该字段。

## 发版

**默认不发版（2026-11-23 定的仓库级约定）**：改动只落在本地工作区——不改版本号、不推远程、不打 tag、不建 release。只有用户**明确同意发版**才走下面整套流程；一段任务收尾时自行判断值不值得发，有必要才提一句。

**用户说「发版」但没给版本号时，默认只递增最后一位（patch）**（2026-12-11 用户定的口径）：`v1.3.1 → v1.3.2`，不做 minor / major 判断、不因为「这轮改动看起来大」自己跳号。只有用户明确写出 `vX.Y.Z`、或明说「升 minor / major」时才按那个来；拿不准就问一句，别先改版本号。

**rc / 测试版**：走快车道，规则单独一节（见下方「rc / 测试版发版」），不走本节的清理与复核。

**权威版本号 = 各插件 `<name>.yml` 的 `version:`**，其余位置必须与之一致。通用同步项：

- 根 `README.md` 版本表（含全部 14 插件，发版必同步）
- 各插件 `README.md` 头部 `> vX.Y.Z：` note，**只保留最新一条**；sceneGallerySync 例外：头部无 note，在文末「## 变更历史」新增 `### X.Y.Z` 条目
- 各插件 `yml` 的 `url:` 指向 Discourse 论坛帖，发布时确认链接正确

代码内版本位置：

| 插件 | 代码内版本位置 |
|---|---|
| sceneTranslate | `translateProxy.py` 头部 banner（`Scene Translate Proxy vX.Y.Z`）+ 状态报文 `"version"` 字段；`sceneTranslate.js` 头部 banner（`Scene Translate Plugin vX.Y.Z`） |
| JavStashLinker / performerMerge / tagMerge | 对应 `.js` 顶部 `PLUGIN_VERSION`（面板标题右侧显示） |
| studioToolsAuto / tagMergeAuto / sceneTranslateAuto | 对应 `.py` 头部 docstring banner（`... Auto vX.Y.Z`） |
| javstashAutofill+ | `javstash_autofill_plus.py` 头部 docstring banner |
| stashDiscover | `stashDiscover.js` 顶部 `PLUGIN_VERSION`（console banner 输出） |
| ImageMetaSync | `ImageMetaSync.py` 头部 docstring banner（`Image Meta Sync vX.Y.Z`） |
| peekaboo | `peekaboo.js` 顶部 `PLUGIN_VERSION`（console banner 输出） |
| SceneBackfill | `scenebackfill.js` 顶部 `PLUGIN_VERSION`；`SceneBackfill.py` 的 `PLUGIN_VERSION`（selftest 回报） |
| JavShotsAuto | `JavShotsAuto.py` 头部 docstring banner（`JavShotsAuto vX.Y.Z`） |

### 流程

**发版前先清理（每次必做，用户 2026-11-09 要求）**：临时文件 / 旧注释 / 死代码。做完再进下面的编号步骤。

- 临时文件：`git status --untracked-files=all` 看仓库；`find . -name "__pycache__" -o -name "*.orig" -o -name "*.bak" -o -name "*.tmp"` 清缓存与备份；验证阶段的截图、解包目录（如 `E:/Temp/_v*`）不进仓库，也不要留在插件目录里
- 旧注释：改过的逻辑旁边若还写着旧做法（例：改掉自动挑档案后仍写「质量档案优先挑允许 Unknown」），必须改掉或删掉；不要留下「原来这里有个函数，已删」这种历史说明
- 死代码：删功能要连引用一起清（`git grep <函数名/变量名>` 应为 0 命中，或用脚本统计「定义次数 = 1」）；未使用的 CSS 类与 CSS 变量一并删（注意拼接生成的类名，如 `"ssd-panel--" + variant`，别误判）

1. 更新上表所有位置（含根 `README.md` 版本表）
2. 校验：`git grep -nE "[0-9]\.[0-9]+\.[0-9]+"` 逐项核对
3. commit 风格：`fix(插件名): 描述, vX.Y.Z` / `feat(插件名): ...` / `docs(插件名): ...` / `chore: ...`
4. tag 命名：`<插件名>-vX.Y.Z`（如 `sceneTranslate-v2.9.2`）；多插件联动发版时每个插件各打一个 tag
5. `git push; git push --tags`（分号分隔，勿用 `&&`）
6. 验证：`gh run list --limit 1` 找 Release workflow → `gh run watch <id> --exit-status` 等待成功；`gh release view <tag> --json assets` 确认 zip 产物存在；`git status` 确认工作区干净
7. **确认插件源（GitHub Pages）已换成新版本** —— Stash 读的是 `https://k6cc.github.io/stash-plugins/plugins/main/index.yml`，`raw.githubusercontent.com` 更新不代表它更新（v2.6.18 就卡在 Pages 部署失败，源上仍是上一版，用户点「更新插件」看不到新版）。查法：`curl -s "https://k6cc.github.io/stash-plugins/plugins/main/index.yml?cb=$(date +%s)" | grep -A4 "id: <插件>"` 看 version；`gh api repos/k6cc/stash-plugins/pages --jq .status` 应为 `built`。若 `errored`，看 `pages build and deployment` 那次 run 的 deploy 日志（常见 `updating_pages` 超时 / `Deployment cancelled`），重跑或在 stash-plugins 推一个空提交换 build version 重触发
- **多 tag 一次 `git push --tags` 可能不触发 workflow**（2026-12-07 实测：远端 tag 全部更新成功、Actions 却 0 个 run，等 3 分钟也没有）：删掉再逐个重推即可 —— `git push origin :refs/tags/<tag>; git push origin refs/tags/<tag>`；推完用 `gh api "repos/k6cc/stash-jav-tools/actions/runs?head_sha=<sha>"` 看 `total_count` 不为 0，再进第 6 步验证
- Windows：git 提示 LF→CRLF 属正常，不影响内容；commit 用 `-m "..."`、命令链用 `;`（勿用 `&&`/`||`，PowerShell 5.1 不支持）；**受限沙箱环境下 `git push` 可能因 schannel TLS 握手失败被拦**（`fatal: unable to access ... schannel: failed to receive handshake`）——push/tag 推送需在沙箱外执行，commit/add 等本地操作不受影响
- **新插件首次发布**（仓库中无其发布条目时）另需 release.yml 白名单 + stash-plugins 占位符两步，见 `docs/reference/new-plugin-release.md`

## rc / 测试版发版（快车道）

把还没定型的改动快速给部分用户试装时用它。**rc 不走完整发版流程**：不做「发版前先清理」，推送后也不逐项做发后复核（瞄一眼 run 成功即可）；那套只对正式版强制。

- 版本号：正式版号 + `-rcN`（如 `2.10.0-rc4`），tag 同名 `stashDiscover-v2.10.0-rc4`；同一轮里 rc 号递增。
- **必改两处**：插件 yml 的 `version:`、代码里的版本位（如 `stashDiscover.js` 的 `PLUGIN_VERSION`）。**可以改插件 `README.md` 顶部那条 note**（版本号 + 这次改了什么），但 **note 以外的正文一个字都不动**。根 `README.md` 版本表不动（它只反映正式版）。
- 索引：rc 自动进主安装索引、另起独立条目 `- id: <插件>-RC`（正式版条目一字不动；两处 README 都不动）。**包内身份一个字不改**（yml 文件名、`name:`、`PLUGIN_ID`、路由、`NAV_ID` 全保持正式版那套）——Stash 的插件 id 取 yml 文件名，所以 rc 与正式版同一个 id、共用设置与 `plugin-data`；同 id 只加载一个且正式版字典序在前，故**发行说明首行写死「安装前请先卸载正式版」**。
- 收敛：发正式版时只升正式版条目，`<插件>-RC` 条目长期保留，后续 rc 覆盖它。
- 完整口径与检查表：`docs/reference/rc-release.md`。

## 文件编辑（agent 工作约定）

- **同一文件的多处修改一律串行执行**：等上一次编辑落盘完成后再发起下一次；只有不同文件的修改可以并行。原因：并行的每次编辑基于各自快照应用差异后整体写回，后完成者覆盖先完成者，同批只有最后落盘的一处存活（tagMerge.js 曾多次复现修改静默丢失）
- 多处修改完成后用 `rg` 逐点核对关键改动确已在盘，再报完成
- **Edit 工具偶发「File has not been read yet」卡死**（即使刚 Read 过）：改用 PowerShell `[IO.File]::ReadAllText($path)` + `[IO.File]::WriteAllText($path, $content, (New-Object Text.UTF8Encoding $false))` 做字符串替换绕过；写回用 UTF-8 无 BOM、LF 结尾，与仓库现有文件一致

## 多语言约定（社区公开插件）

| 插件类型 | 界面文案 | 设置项 displayName / description | yml 顶层 description |
|---|---|---|---|
| 有 UI 的公开插件 | 中英双语、跟随 Stash 界面语言（实现见 `docs/reference/ui-guidelines.md`「多语言」节） | 英文 | 英文 |
| 纯后台（`interface: raw`，无 UI 注入） | — | 英文 | 英文 |
| 翻译插件 sceneTranslate / sceneTranslateAuto | 中英 | `中文 / English` 并列 | 英文 |
| 第三方汉化插件（*I18n） | 全中文 | 全中文 | 中文 |

- yml 说明求短：顶层 `description` 一句话讲清「做什么 + 依赖」，不堆字段清单与跳过规则；设置项 description 讲清「开/关各做什么」即可。
- **索引仓库 `stash-plugins` 的 `plugins/main/index.yml` description 同属默认英文**（仅第三方汉化插件用中文）。该字段只在**新建插件**时手写一次——release workflow 的 awk 只覆盖 `version`/`date`/`path`/`sha256`，不碰 description，所以后续改了 yml 顶层 description 要手动同步过去一次。
- `tasks` / `hooks` 的 description 同为英文（Stash 任务页、日志可见）。
- yml 里的中文注释只有维护者看得到，不受此限。

## 插件设置项类型（yml `settings`）

Stash 只有 `BOOLEAN` / `STRING` / `NUMBER` 三种类型。`STRING` 与 `NUMBER` 在设置页都是「只读值 + 编辑按钮 + 弹窗」，**没有常驻输入框** —— 换类型不会让界面变简单，只是换了弹窗里的控件。

**默认用 `STRING`**，数值项也一样：

- `NUMBER` 无法表达「未设置」：只读态显示 `0`、编辑框预填 `0`，用户点开编辑再确认就把 `0` 写进 config.yml；还会 `parseInt` 截断小数（`threshold` 的 `0.9` 会变 `0`）。
- 现状：其余 11 个插件的数值项均为 `STRING`；`javstashAutofill+` 的两个 delay 曾是 `NUMBER`，v1.3.3 起改回 `STRING`。

Python 侧解析（数值项统一这个形状）：

```python
raw = settings.get(key)
if raw is None or (isinstance(raw, str) and not raw.strip()):
    return DEFAULT          # 空 = 默认
try:
    v = int(float(raw))     # 兼容 "3" 与 "3.0"
except (TypeError, ValueError):
    return DEFAULT          # 非数字 = 默认
return max(LO, min(HI, v))
```

0 有意义（或负数有意义）的项，末行换成按值分支，负数一律当无效输入回落 `DEFAULT` —— 不要套 `max(LO, …)`，那会把 0 顶到下限。

**不要用 `x or DEFAULT` 判断「未设置」** —— `0` 是 falsy，会把合法的 0 吞掉（`_scene_fill_delay` 曾因此无法设 0 秒）。

`0` 的处理按业务语义分三类：

| 0 的业务含义 | 做法 | 例子 |
|---|---|---|
| 无意义 | 并入默认，description 写 `Empty or 0 = N` | `jackettTimeout`、`timeoutPerSource` |
| 有意义 | 按值生效，description 写明 `0 = …` | `sceneFillDelay` `0 = 立即填充`；`recentDays` `0 = all`；`idleTimeout` `0 = 不自动关闭` |
| **负数有意义（例外）** | **别套 `<= 0 → 默认`**，按具体值分支，且 description 写清每个值的含义 | `previewDays`：`-1 = 隐藏 / 0 = 全部 / N = 最近 N 天` |

- 前端读 yml 数值用 `toNum(v, dflt)`（`parseInt` + `isNaN` 兜底），不要直接 `Number(v)`。
- 改了设置项类型要提醒用户「重载插件 + Ctrl+F5」，旧页面会按旧控件渲染。

## 跨插件约定（场景合并标记）

多个插件都在 `Scene.Create.Post` / `Scene.Update.Post` 之后延迟几十秒再干活（等扫描、等 nfo 写完）。而扫描入库的临时场景几秒内就会被 SceneBackfill 合并进原场景，延迟期间做的工作全部作废。所以约定一组自定义字段做信号，别再靠猜时间：

| 字段 | 写在哪 | 谁写 | 谁读 |
|---|---|---|---|
| `sb_merge_to` / `sb_merge_at` | 合并失败的临时场景 | SceneBackfill | nfoSceneParser、sceneGallerySync、javstashAutofill+、sceneTranslateAuto |
| `ssd_link_media`（值 `"1"`） | 已成功关联的场景 | stashDiscover（补档开启「关联后保存剧照与合集」时） | JavShotsAuto（跳过该场景的剧照/封面/图库/合集流程） |

- **只在合并失败时写**：成功路径不留标记——临时场景被销毁，没有读取方，写 `values` 只是白搭一次字段迁移。
- 读取方拿到 `sb_merge_to` 就跳过并报一行，别补元数据；标记随临时场景删除，放弃重试时由写方摘掉。
- 新增延迟型插件时复用这套字段，不要另起前缀；tag 维度的插件（tagMergeAuto）不适用。
- `ssd_link_media` 是持久的避让标记：stashDiscover 关联成功后写，JavShotsAuto 在 `prepare()` 里读到 `1` 直接跳过（不重复写文件 / 建图库 / 建合集）。

## 专题规范（按需 Read，不每次必读）

- **改带 UI 的插件 `.js` 前**：读 `docs/reference/ui-guidelines.md`（按钮语义/状态切换/搜索框/幂等守卫/窄屏/i18n）。纯后台 Python 插件不适用。
- **写/改插件 README、论坛帖、或 yml 里 `displayName`/`description` 前**：读 `docs/reference/docs-writing.md`（README 结构与取舍 + 论坛帖规则 + 设置文案规则 + 写完必做的「逐句三问」；论坛草稿在 `docs/forum/`，已 gitignore）。
- **新插件首次发布前**：读 `docs/reference/new-plugin-release.md`（release.yml 白名单 + stash-plugins 占位符）。
- **发 rc / 测试版前**：读 `docs/reference/rc-release.md`（版本号带 `-rcN`、主索引里另起 `<插件>-RC` 条目、包身份改名的影响、Stash 的安装与更新口径、回退方式、rc 期间的数据约束）。
- **做主题适配 / 排查「这个色不跟主题」前**：读 `docs/reference/theme-follow.md`（`--sx-*` 三层结构、采样与派生规则、与主题 `!important` 抢样式的做法）。
- **动导航栏入口、未读角标或未读口径前**：读 `docs/reference/nav-badge.md`（两条数据路、缓存键与口径版本、跨树事件、`<b>` + `data-n` 与 `data-nav` 的成因）。
- **不许动「源」的定义**（用户 2026-12-08 锁定）：yml `preferredBox` 管演员页/工作室页的发现 tab，并只作为发现页首次打开（`prefs.source` 为空）时的默认源；发现页源下拉 `prefs.source` 管发现页查询。顺序都是 `prefs.source` → `preferredBox` → 第一个源。**一律按域名（endpoint）比**：`prefs.source` 全等、`preferredBox` 子串；box 名只用于下拉展示，不参与匹配。别再合并两处口径、别再加名字匹配、别把角标改成「匹配不上就换源」。
- **给纯后台插件加日志或加预检任务前**：读 `docs/reference/background-plugin-logging-and-preview.md`（钩子静默 + worker 静默窗口汇总、合并窗口按任务类型分（场景 10 秒 / 演员 5 秒，别按缓冲条数判）、`runPluginOperation` 写日志页、上报失败补发、异常中断告警；预检的只读硬约束、全量/采样分流、`would …` 措辞与验证脚本）。

## 测试工具集（stash-testkit/）

插件开发/验证用的本地 Stash 实例测试工具集，**不随插件发布**。AI 做插件测试时入口是 `stash-testkit/INVENTORY.md`（任务→脚本映射表 + 硬约束 top5），流程细节与硬约束清单在 `stash-testkit/README.md`，业务语义深查在 `tests/<plugin>/`（入口是该目录的 `NOTES.md`，只放文件地图与路由，正文按用途分文件；脚本统一放该目录的 `scripts/`，索引见 `SCRIPTS.md`），历史结论在 `_archive/`。

**用户说"沉淀本轮经验"时**，按 `stash-testkit/INVENTORY.md` 末尾的「沉淀规范」四步走：分流（新脚本→INVENTORY+README 索引 / 通用坑→README 硬约束 / 业务语义→子目录，入口 NOTES.md、正文按用途分文件 / 一次性结论→_archive/）→ 写作（操作导向、不重复、可执行）→ 反模式（不写设计辩护/流水账/已被脚本覆盖的人工步骤）→ 自检（两处索引同步、分类正确、无重复）。

## 其他

- `.gitignore` 已忽略 `__pycache__`、备份文件、`docs/forum/forum-post-*.md`（论坛草稿）、`docs/dev/stashdiscover/`（stashDiscover 开发文档）、`docs/archive/`（历史稿）、`stash-testkit/config.json`（含 API key），不要提交
- 用户自定义映射文件（`tag_merge_map*.custom.json`）是本地产物，不入库、不推送
- 本文件是 agent 协作约定，不随插件版本发布
