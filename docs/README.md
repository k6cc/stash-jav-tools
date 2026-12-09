# docs 索引

仓库的文档都在这里。**先看这张表决定读哪份**，别从头翻。本索引与 `reference/` 随仓库发布；`dev/`、`archive/`、论坛草稿与截图只在本地（`.gitignore` 已忽略），所以外部看到的是目录结构而不是内容。

| 目录 | 是什么 | 什么时候看 |
|---|---|---|
| `reference/` | **跨插件的规范**：`docs-writing.md`（README/论坛帖写法）、`ui-guidelines.md`（UI 交互与 i18n）、`theme-follow.md`（`--sx-*` 令牌体系）、`nav-badge.md`（导航栏未读角标）、`new-plugin-release.md`（新插件首发）、`background-plugin-logging-and-preview.md`（纯后台插件的钩子日志与预检任务） | 写文档、改 UI、做主题适配、动导航角标、首次发布前、给纯后台插件加日志或预检；改这些规则要先改这里 |
| `dev/<插件>/` | **当前活跃的开发文档**：接手提示词、changelog、未实施计划 | 接手某个插件、查"这版改了什么" |
| `archive/<插件>/` | **已实施的设计稿 + 结案记录 + 可复用模板**，每目录有 `README.md` 索引 | 想知道"当时为什么这么做"、要抄回归模板 |
| `forum/` | 论坛帖草稿（`forum-post-*.md`，已 gitignore）与发帖截图 | 发版写帖子时 |
| `forum/theshark-2026-11-27/` | 论坛用户 theshark 提供的复现素材包（Prowlarr / Jackett 录屏与截图、脱敏 plugin-data、`ANALYSIS.md` 分析笔记），**GB 级，只在本地** | 复现他反馈的下载/入库问题时 |

## 当前的活跃入口

- **stashDiscover**：`dev/stashdiscover/spec.md`（**口径与实测总表，动手前必读**）→ `handoff.md`（整份粘进新对话即可接手）→ `changelog.md`；一次性施工/实测记录已归档到 `archive/stashdiscover/`（含推翻裁决表）
- **SceneBackfill**：`dev/scenebackfill/README.md`（表格式入口，指向 handoff / decisions / tasks / changelog / lessons）
- **测试资产**：不在 docs，在 `stash-testkit/`（入口 `INVENTORY.md`，业务语义 `tests/<插件>/`）

## 口径约定

- 文档冲突时：`dev/<插件>/` 的现行口径 > `archive/`（`archive/` 永远只是历史，别照它施工）
- 一次性结论进 `archive/`，机制与坑进 `stash-testkit/`（`PITFALLS.md` / `README.md` 硬约束），**同一信息只在一处**
- 每份文档开头写清「是什么 / 什么时候看 / 现在还有效吗」；过期不删就在头部标注 `已归档（日期）`
