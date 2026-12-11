# rc / 测试版发布规范

> **读这文件的时机**：要把还没定型的改动先给部分用户试装时（大功能、口径变更、需要真实大库验证的优化）。日常正式发版见根 `AGENTS.md` 发版节；新插件首发见 `new-plugin-release.md`。
> 依据 2026-12-11 stashDiscover 2.9.36 之后的 rc 规划与实测沉淀（含 Stash 插件更新口径、workflow 改动、`2.10.0-rc1` 版本串实测）。

一句话口径：**rc 只出 Release 产物，不进插件源；装了 rc 的实例从此不走自动更新，要手动换回正式版。**

## 1. 版本号与 tag

- 插件 yml `version:` 与代码内版本位都写 `X.Y.Z-rcN`，如 `2.10.0-rc1`
- tag 同名：`<插件>-vX.Y.Z-rcN`，如 `stashDiscover-v2.10.0-rc1`
- 第二位升 minor（`2.9.36 → 2.10.0-rc1`）：rc 只承载"功能增量"。只有默认行为翻转或需要全量迁移时才升 major
- **不要试图用 tag 命名绕开索引**：`on.push.tags` 的通配 `v*.*.*` 本身就匹配 `-rc1` 后缀，拦截点在 workflow 的步骤条件上

**实测（2026-12-11，Stash 测试站 9999）**：`version: 2.10.0-rc1` 被 Stash 原样接受 —— `plugins{ id version enabled }` 回 `2.10.0-rc1` / `true`，`stash-testkit/deploy_plugin.py` 的版本校验（yml 与 Stash 回报逐字比对）通过。所以带后缀不会被截断、也不会被判非法。

## 2. workflow 行为（`release.yml` 现状）

| 步骤 | rc 时的行为 |
|---|---|
| Pack zip | 照常，产物名 `stashDiscover-v2.10.0-rc1.zip` |
| Update stash-plugins index.yml and README | **跳过**（`if: ${{ !contains(github.ref_name, '-rc') }}`） |
| Create GitHub Release | 照常，`prerelease: ${{ contains(github.ref_name, '-rc') }}` ⇒ Release 页标 Pre-release，不进 Latest |

改这层的两个注意点：条件写在「更新 index」那一步本身，别挪到别处（那步内部会 clone 另一个仓库，跑起来就有副作用）；新增插件时白名单照旧加 `v*.*.*`，rc 会被同一条规则自动覆盖。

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

1. **rc 完全游离在包管理之外**：rc 包里没有 manifest，既不比版本也不比日期；装上去不会被索引版覆盖，也不会被提示降级。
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

## 4. 用户安装 rc（发布说明必写这三条）

1. 先删掉已装的同 id 版本（设置 → 插件 → 删除/卸载）
2. 从 Release 页下载 zip → 安装 from file
3. 插件页版本显示 `X.Y.Z-rc1`；此后不再有自动更新提示

少写第 1 条，用户会撞 id 冲突并以为包坏了。

## 5. 回退到正式版

1. 删掉本地装的 rc
2. 回插件源重新安装（这样才恢复版本比较链）
3. 数据：rc 期间新状态只写新键，旧键一律不动，所以回退不会丢已读 / 关注名单 / 角标镜像；残留的新键对正式版无影响，收敛时再清

## 6. rc 期间的施工约束（判据，不是建议）

- 新状态只写**新键**（如 `SSD:dp:poll.v2`），不改共享结构：`prefs` 既有键的语义、`read.v1`、`follow.v1`、IndexedDB 的 store 结构
- 一旦必须改共享结构 → **停发 rc**，先发一个正式 patch 让老版本能读懂未来格式（前向兼容），否则用户一按回退就损坏数据
- 老版本读新键的旧分支不必写：本地安装本来就只有一份代码在跑，回退靠"删了再装"，不靠共存

## 7. 发 rc 前检查

- [ ] yml `version` 与 tag 一致，都带 `-rcN`
- [ ] 代码内版本位同步（`PLUGIN_VERSION` / banner / docstring）
- [ ] 插件 `README.md` 头部 note 标明这是测试版、说明装法与回退法
- [ ] **根 `README.md` 版本表不动**：那张表跟插件源对齐，rc 不进索引就不该改它
- [ ] 语法校验（`node --check` / `python -m py_compile`）
- [ ] 测试站装一遍、跑一遍冒烟

## 8. 发 rc 后验证

1. `gh run list --limit 1` → run 成功
2. `gh release view <tag> --json isPrerelease,assets` → `isPrerelease: true`、zip 在
3. **拉一次 `https://k6cc.github.io/stash-plugins/plugins/main/index.yml`，确认该插件 `version` 仍是上一正式版** —— 这是 rc 发布最核心的验证点，跳过它就等于没验
4. 因为 index 未改，不用等 Pages 构建

## 9. 收敛成正式版

- 稳定后版本号去掉后缀（`2.10.0`），重新打正式 tag，走常规发版流程，index 随之更新
- rc 期间启用的新键在正式版里定为正式口径；若 rc 改过结构，正式版里补迁移与旧键清理
- 论坛帖说明"rc 用户请删掉本地版、从插件源重装"，否则他们收不到后续更新

## 10. 未验证 / 边界

- §3 的机制已核对源码 + 实测，但**没有从索引装一次、再用 UI 装 rc 走完整流程**：id 冲突时前端给什么文案、装完后插件页怎么展示，这两点靠的是数据推断而非眼见
- 结论对应 Stash master `8777c0b`（2026-12-06）。升级判定换成版本号比较、或 manifest 结构变化时，本文件要重核
- 同一 id 两份目录并存时的加载优先级由 Stash 决定，`stash-testkit/deploy_plugin.py` 只会报警。发布说明里一律要求"先删再加"，别指望覆盖
