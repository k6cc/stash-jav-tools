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

用户口径（2026-12-11）：

- **只有从索引文件安装的插件**才比较版本、才有「检查更新」
- 从 zip **手动安装**的一律当**新插件**使用，不与索引比版本 —— 所以 rc 装上去既不会被提示降级，也不会被索引里的正式版覆盖
- 只检查**键位（插件 id）冲突**：同 id 已存在时再装本地包会报冲突，必须先删掉/卸载原来那份

推论：rc 装得进去，但之后这台实例就脱离了自动更新链，必须手动维护，直到换回索引版。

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

- 「索引安装才比版本、本地安装当新插件、只查 id 冲突」来自用户口述，**未在配置了插件源的实例上实测**（测试站没有插件源）。真要确认，在装了正式版的实例上装 rc 后点一次「检查更新」看行为
- 同一 id 两份目录并存时的加载优先级由 Stash 决定，`stash-testkit/deploy_plugin.py` 只会报警。发布说明里一律要求"先删再加"，别指望覆盖
