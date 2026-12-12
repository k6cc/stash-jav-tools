# rc / 测试版发布规范

> **读这文件的时机**：要把还没定型的改动先给部分用户试装时（大功能、口径变更、需要真实大库验证的优化）。日常正式发版见根 `AGENTS.md` 发版节；新插件首发见 `new-plugin-release.md`。
> 依据 2026-12-11 stashDiscover 2.9.36 之后的 rc 规划与实测沉淀（含 Stash 插件更新口径、workflow 改动、`2.10.0-rc1` 版本串实测），2026-12-12 起 rc 改为**独立条目、独立源**。

一句话口径：**rc 只进 rc 专用源（`plugins/rc/index.yml`），`plugins/main/index.yml` 与两处 README 一个字都不动。** 要试 rc 的人自己在 Stash 里多加一条插件源。

**为什么不能进 main（2026-12-12 用户纠正）**：`main/index.yml` 是所有人共用的那条源，把 rc 写进同一个 `- id:` 会**顶掉正式版条目**——任何装了本源的实例点「检查更新」都会看到未收敛的测试版，正式版的 zip/sha 反而被挤出索引。2.9.36 → rc1 → rc2 → rc3 连续三次覆盖都是这个错，已回滚。

## 1. 版本号与 tag

- 插件 yml `version:` 与代码内版本位都写 `X.Y.Z-rcN`，如 `2.10.0-rc3`
- tag 同名：`<插件>-vX.Y.Z-rcN`，如 `stashDiscover-v2.10.0-rc3`
- 第二位升 minor（`2.9.36 → 2.10.0-rc1`）：rc 只承载"功能增量"。只有默认行为翻转或需要全量迁移时才升 major
- **不要试图用 tag 命名绕开索引**：`on.push.tags` 的通配 `v*.*.*` 本身就匹配 `-rc1` 后缀，拦截点在 workflow 的步骤分支上

**实测（2026-12-11，Stash 测试站 9999）**：`version: 2.10.0-rc1` 被 Stash 原样接受 —— `plugins{ id version enabled }` 回 `2.10.0-rc1` / `true`，`stash-testkit/deploy_plugin.py` 的版本校验（yml 与 Stash 回报逐字比对）通过。所以带后缀不会被截断、也不会被判非法。

## 2. workflow 行为（`release.yml` 现状，2026-12-12 改）

| 步骤 | rc 时的行为 |
|---|---|
| Pack zip | 照常，产物名 `stashDiscover-v2.10.0-rc3.zip` |
| Update stash-plugins index (rc → plugins/rc, stable → plugins/main) | **只 upsert `plugins/rc/index.yml`**（`version/date/path/sha256/description`），不碰 `plugins/main/index.yml`、不跑 `sync_readme.py` |
| Create GitHub Release | 照常，`prerelease: ${{ contains(github.ref_name, '-rc') }}` ⇒ Release 页标 Pre-release，不进 Latest |

正式版发布走同一处代码的 `else` 分支：更新 `main`，**再把同 id 从 `plugins/rc/index.yml` 移除**（`scripts/rc_index.py drop`；rc 已收敛，留着会让试装者被钉在测试版上）。

`stash-plugins` 侧两个支撑件：

- `plugins/rc/index.yml`：rc 专用源。文件头写明它是什么、为什么单开；条目里的 `id` 与插件 yml 的 `name` 一致（加 `-rc` 后缀 Stash 会认不出「已安装」，会当成另一个插件）
- `scripts/rc_index.py`：`set` / `drop` 两个子命令，保留文件头注释、只改条目；`validate_index.py` 对 rc 源跳过 README 漂移检查（rc 源故意不进 README），并允许空列表（两次 rc 之间可以为空）

README 这一侧仍是**两道闸**，两道都要在：

1. 本仓库 `release.yml`：rc 时不跑 `sync_readme.py`、不 stage `README.md`
2. `stash-plugins` 的 `sync-readme.yml`（push `plugins/main/index.yml` 就触发）：它的 `scripts/sync_readme.py` **忽略带 `-` 的版本**（`-rc1` / `-betaN`）。rc 现在根本不碰 main，这道闸是兜底

新增插件时 tag 白名单照旧加 `v*.*.*`；rc 会被同一条通配自动匹配，拦截点只在步骤内部的 `PRERELEASE` 分支，不要去动 tag 命名。

## 3. Stash 的安装 / 更新口径（决定用户怎么用）

这一节不是推测：2026-12-11 核对了 Stash 源码（master `8777c0b`，2026-12-06），并在测试站 v0.32.0 上用 GraphQL 实测。

### 认账靠 `manifest` 文件

从索引安装时，Stash 在 `plugins/<该源的本地目录>/<插件id>/manifest`（无扩展名）写一份安装快照：

```
id: tagMerge
version: 2.7.6
date: "2026-10-27 10:24:00"
source_repository: https://k6cc.github.io/stash-plugins/plugins/main/index.yml
files: [README.md, tagMerge.css, tagMerge.js, tagMerge.yml, tag_merge_map.json]
```

扫描已安装包时**只认有这份文件的目录**，没有就整个跳过（`pkg/pkg/store.go:54-59`）。所以判断标准不是"从哪装的"，而是"目录里有没有 manifest"。

### 三条判定规则

- **查哪个源**：只查 manifest 里 `source_repository` 记的那一条，不是设置页里的源列表（`pkg/pkg/manager.go:98-114`、`pkg/pkg/pkg.go:157-165`）。键是 `(插件 id, 源 URL)`，URL 差一个字就失配。
- **比什么**：比**日期**，`Upgradable` 的实现是 `remote.date > local.date`；版本号只用于显示（`pkg/pkg/pkg.go:62-64`，UI 侧 `PackageManager.tsx:98-103`）。
- **插件加载读不读它**：不读。`pkg/plugin` 里零处引用 manifest，所以没有 manifest 的插件照样加载、照常出现在 `plugins{}` 里，只是不进「已安装包」列表。

### 由此得出的实操结论

1. **两条源、两种装法**（2026-12-12 起）：
   - **从 rc 源装 rc**：`source_repository` 记 rc 源的 URL，此后只跟 rc 源比日期 —— 下一个 rc 发出来能自动升，但**正式版发布、rc 条目被移除后，这条源不再提供该插件，也就不会提示升级**。所以要回到主线，得删掉重装（从 main 源），或者留在 rc 源等下一次 rc。
   - **从 Release 页下 zip 装 rc**：没有 manifest，游离在包管理之外，既不比日期也不提示升级，要手动删了再装。
2. **zip 覆盖不能当升级手段**：manifest 是安装那一刻的快照，手工覆盖文件不会更新它。测试站就有现成反例 —— `DiceR` 的 manifest 写 1.0.0、实际跑 v2.1，`InsightsI18n` 的 manifest 是 2.17.0-1、实际是 2.17.2-1。包管理页会因此显示旧版本，甚至一直挂着「可更新」。
3. **用户报「点了更新没反应」时**，先打开该插件目录里的 `manifest`：`source_repository` 与设置里那条源逐字对得上吗？两边 `date` 谁更新？这两个问题能覆盖绝大多数情况。
4. 只检查**键位（插件 id）冲突**：同 id 已存在时再装本地包会报冲突，必须先删掉/卸载原来那份。

### 实测记录（测试站 v0.32.0 `9e9ad972`，已配 15 个源、含本仓库源）

```
query{ installedPackages(type: Plugin){ package_id version date sourceURL source_package{ version date } } plugins{ id version } }
```

- `installedPackages` 返回 37 条，**`stashDiscover` 不在其中**；同样缺席的还有 `ImageMetaSync`、`JavShotsAuto`、`LockdownI18n`、`oStatsI18n`、`TasksToolkitI18n` —— 全是脚本装、无 manifest 的那批。
- 同一次查询里 `plugins{}` 有 `stashDiscover v2.9.36`，证实受影响的只有包管理那条线，插件照常加载。
- 现成的「有更新」样本，升级判定与两侧 date 大小完全对应：`stash-curator` 0.60.0(12/2) → 0.66.0(12/9)、`refract` 1.25.4(12/3) → 1.26.0(12/8)、`Flexoki` 1.14.3(12/4) → 1.14.5(12/9)、`sceneTranslate` 2.9.5(11/11) → 2.9.6(12/7)。

## 4. 用户安装 rc

**推荐**：设置 → 插件 → 插件源里**新增**一条 `https://k6cc.github.io/stash-plugins/plugins/rc/index.yml`（另一条 main 源保持不动）→ 刷新包列表 → 装该插件。同 id 已有一份（脚本装的、从 main 源装的）时先删掉那份，否则报键位冲突。

**备选**：Release 页下载 zip → 安装 from file。这条路没有 manifest，此后不再有自动更新提示，只能删了再装。

发布说明里这两条都要写清楚，并注明：这是测试版、出问题怎么退回（§5）、正式版发布后 rc 源里的条目会被移除（§9）。

## 5. 回退到正式版

1. 删掉本地装的 rc（设置 → 插件 → 删除/卸载）
2. 从 main 源装回正式版（main 源里始终是最后一个正式版，这也是 rc 不进 main 的直接好处）
3. 数据：rc 期间新状态只写新键，旧键一律不动，所以回退不会丢已读 / 关注名单 / 角标镜像；残留的新键对正式版无影响，收敛时再清

## 6. rc 期间的施工约束（判据，不是建议）

- 新状态只写**新键**（如 `SSD:dp:poll.v2`），不改共享结构：`prefs` 既有键的语义、`read.v1`、`follow.v1`、IndexedDB 的 store 结构
- 一旦必须改共享结构 → **停发 rc**，先发一个正式 patch 让老版本能读懂未来格式（前向兼容），否则用户一按回退就损坏数据
- 老版本读新键的旧分支不必写：本地安装本来就只有一份代码在跑，回退靠"删了再装"，不靠共存

## 7. 发 rc 前检查

- [ ] yml `version` 与 tag 一致，都带 `-rcN`
- [ ] 代码内版本位同步（`PLUGIN_VERSION` / banner / docstring）
- [ ] 插件 `README.md` 头部 note 标明这是测试版、说明装法与回退法
- [ ] **两处 README 都不动**：根 `README.md` 版本表、`stash-plugins` 的 README 表都保持上一个正式版
- [ ] 语法校验（`node --check` / `python -m py_compile`）
- [ ] 测试站装一遍、跑一遍冒烟

## 8. 发 rc 后验证

1. `gh run list --limit 1` → run 成功
2. `gh release view <tag> --json isPrerelease,assets` → `isPrerelease: true`、zip 在
3. **确认 rc 源已变成 rc**：`curl -s "https://k6cc.github.io/stash-plugins/plugins/rc/index.yml?cb=$(date +%s)"` 里该插件 `version: 2.10.0-rc3`、`path` 指向 rc 的 zip
4. **确认 main 源没被动过**：`curl -s "https://k6cc.github.io/stash-plugins/plugins/main/index.yml?cb=$(date +%s)"` 里该插件仍是上一个正式版（`2.9.36`）；两处 README 同样
5. index 改了就要等 Pages：`gh api repos/k6cc/stash-plugins/pages --jq .status` 应为 `built`

## 9. 收敛成正式版

- 稳定后版本号去掉后缀（`2.10.0`），重新打正式 tag，走常规发版流程
- `release.yml` 的正式版分支自动做两件事：把 `main` 里同 id 覆盖成正式版；把同 id 从 `plugins/rc/index.yml` 移除
- 论坛帖说明"从 rc 源装的用户：删掉再从 main 源装一次（正式版发布后 rc 源里已没有该插件）"；手工 zip 装的那批同样要删了重装
- rc 期间启用的新键在正式版里定为正式口径；若 rc 改过结构，正式版里补迁移与旧键清理

## 10. 未验证 / 边界

- §3 的机制已核对源码 + 实测；「从 rc 源装、正式版发布后条目被移除」这一条是按源码推断（源里没有该 id ⇒ 无更新可提示），未在真实实例上走过一遍
- 结论对应 Stash master `8777c0b`（2026-12-06）。升级判定换成版本号比较、或 manifest 结构变化时，本文件要重核
- 同一 id 两份目录并存时的加载优先级由 Stash 决定，`stash-testkit/deploy_plugin.py` 只会报警。发布说明里一律要求"先删再加"，别指望覆盖
