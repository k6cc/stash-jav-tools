# rc / 测试版发布规范

> **读这文件的时机**：要把还没定型的改动先给部分用户试装时（大功能、口径变更、需要真实大库验证的优化）。日常正式发版见根 `AGENTS.md` 发版节；新插件首发见 `new-plugin-release.md`。
> 2026-12-12 定稿（第二版）。前一版「rc 直接覆盖 main 里同一个 id」和中间试过的「另开一条 rc 专用源」都已作废，删掉了对应实现。

一句话口径：**rc 进主安装索引，但另起一个独立条目 `<插件>-RC`；正式版条目一字不动；README 不动；收敛时把那条 `-RC` 删掉。**

## 1. 版本号、tag 与包身份

| 项 | 值 | 说明 |
|---|---|---|
| 插件 yml `version:` | `2.10.0-rc3` | 带 `-rcN` |
| tag | `stashDiscover-v2.10.0-rc3` | `on.push.tags` 的 `v*.*.*` 本来就匹配，拦截点是步骤内的 `PRERELEASE` 分支 |
| 索引条目 id / name | `stashDiscover-RC` | 独立条目，与正式版 `stashDiscover` 并存 |
| 包内 yml `name:` | `stashDiscover-RC` | **打包时改**，必须与条目 id 一致 |
| 包内 `PLUGIN_ID` 常量 | `stashDiscover-RC` | **打包时改**（JS 与 py 各一处） |
| 包内路由 `/plugins/...` | `/plugins/stashDiscover-RC` | **打包时改**，否则和正式版抢同一个路由 |
| 包内 `NAV_ID` | `stashDiscover-RC` | **打包时改**，菜单项 id 撞车会互相顶掉 |

`Pack zip` 步骤在 rc 时先复制一份到临时目录，调用 `.github/scripts/rc_rename.py` 在副本里改名再打包（工作区不动）。四处改名是一组，理由分别是：

1. yml 顶层 `name:` → `<插件>-RC`：Stash 按「索引条目 id == 包内 yml 的 name」认账
2. `*.js` / `*.py` 里 `PLUGIN_ID = "<旧名>"` → `PLUGIN_ID = "<插件>-RC"`：JS 用它调 `runPluginOperation` / `configurePlugin` / 拼 `/plugin/<id>/assets/...`；py 用它定位 `plugin-data/<id>`
3. `*.js` 里 `/plugins/<旧名>` → `/plugins/<插件>-RC`：路由注册、导航链接、`eventKey` 全走这个字面量；不改的话两个插件注册同一路径
4. `*.js` 里 `NAV_ID = "<旧名>"` → `NAV_ID = "<插件>-RC"`：它同时是菜单项 id 与 `configuration.plugins[...]` 的键，撞车会让两个入口的勾选互相影响

另外把 UI 标签 `tc("发现", "Discover")` 一并改成 `tc("发现 RC", "Discover RC")`（页面标题、tab、导航共 4 处），让测试包一眼能和正式版区分。找不到的字面量按「可选规则」跳过并打印，`PLUGIN_ID` 没命中则直接失败退出（那种情况 rc 会以正式版身份运行）。

**必须知道的四条后果**：

- Stash 按「索引条目 id == 包内 yml 的 name」记账，两处不一致会显示未安装、也匹配不到更新 —— 所以上面四处改名是一组，不能只做一处
- rc 对 Stash 来说是**另一个插件**：设置项独立、包管理里独立一行、可与正式版并存（同时装会出现两套入口，rc 那套的标签带「RC」后缀）
- **`plugin-data/stashDiscover-RC/` 是独立目录**：关注名单、忽略记录、偏好、镜像都从零开始，不会继承正式版那套（测试完卸载 rc、装回正式版，正式版数据原样还在）
- 改名脚本已在本地副本上验过（`--check` 命中处数、改完 `python ast` 与 `node --check` 全过）；真实包端到端仍未跑，见 §10

## 2. 索引条目与 README

`plugins/main/index.yml` 里 rc 期间是这样两条：

```yaml
- id: stashDiscover
  name: stashDiscover
  metadata:
    description: "Finds scenes on your stash-box instances that your library doesn't own yet — …"
  version: 2.9.36
  ...
- id: stashDiscover-RC
  name: stashDiscover-RC
  metadata:
    # 只写一句：测试分支 + 收敛后要卸载重装。不复述正式版介绍，也不从插件 yml 同步。
    description: "Test build of the stashDiscover feature branch — not the stable release. Install for testing only: once the stable version ships, uninstall this package and reinstall stashDiscover from the same plugin source."
  version: 2.10.0-rc3
  date: 2026-12-12 12:30:00
  path: https://github.com/k6cc/stash-jav-tools/releases/download/stashDiscover-v2.10.0-rc3/stashDiscover-v2.10.0-rc3.zip
  sha256: 590d276d170d2f88fd98a0e17a46bb71c6e4f9a35c41c8cbdc1cba31b820f204
```

- 已存在就就地更新（version/date/path/sha256/description），不存在就追加到文件末尾
- **README 两处都不动**：rc 时跳过 `sync_readme.py`；`-RC` 条目故意不进 README 的插件表，`validate_index.py` 对 `-RC` id 跳过「README 漂移」检查（其余字段照常校验：`metadata` 块、sha256 格式、id 不重复）
- `stash-plugins` 的 `sync_readme.py` 也会跳过 `-RC` 条目本身（除了原有的「带 `-` 的预发布版本不打表」）

## 3. Stash 的安装 / 更新口径（决定用户怎么用）

这一节不是推测：2026-12-11 核对了 Stash 源码（master `8777c0b`，2026-12-06），并在测试站 v0.32.0 上用 GraphQL 实测。

### 认账靠 `manifest` 文件

从索引安装时，Stash 在 `plugins/<该源的本地目录>/<包 id>/manifest`（无扩展名）写一份安装快照：

```
id: tagMerge
version: 2.7.6
date: "2026-10-27 10:24:00"
source_repository: https://k6cc.github.io/stash-plugins/plugins/main/index.yml
files: [README.md, tagMerge.css, tagMerge.js, tagMerge.yml, tag_merge_map.json]
```

扫描已安装包时**只认有这份文件的目录**，没有就整个跳过（`pkg/pkg/store.go:54-59`）。所以判断标准不是"从哪装的"，而是"目录里有没有 manifest"。

### 三条判定规则

- **查哪个源**：只查 manifest 里 `source_repository` 记的那一条，不是设置页里的源列表（`pkg/pkg/manager.go:98-114`、`pkg/pkg/pkg.go:157-165`）。键是 `(包 id, 源 URL)`，URL 差一个字就失配。
- **比什么**：比**日期**，`Upgradable` 的实现是 `remote.date > local.date`；版本号只用于显示（`pkg/pkg/pkg.go:62-64`，UI 侧 `PackageManager.tsx:98-103`）。
- **插件加载读不读它**：不读。`pkg/plugin` 里零处引用 manifest，所以没有 manifest 的插件照样加载、照常出现在 `plugins{}` 里，只是不进「已安装包」列表。

### 由此得出的实操结论

1. **rc 是独立包**：`stashDiscover-RC` 的更新只看 `-RC` 条目。rc1 → rc2 → rc3 之间点「检查更新」能自动升（同包 id、同源、日期更大）。
2. **收敛后不会再自动升级**：正式版发布时 `-RC` 条目被删除，这个包在源里消失，`stashDiscover-RC` 就再也收不到更新 —— 这是设计如此（见 §6），发布说明里必须写「卸载 RC，再从源装正式版」。
3. **zip 覆盖不能当升级手段**：manifest 是安装那一刻的快照，手工覆盖文件不会更新它。测试站就有反例：`DiceR` 的 manifest 写 1.0.0、实际跑 v2.1。
4. 只检查**键位（包 id）冲突**：同 id 已存在时再装本地包会报冲突。`stashDiscover` 与 `stashDiscover-RC` 是两个 id，互不冲突。

### 实测记录（测试站 v0.32.0 `9e9ad972`，已配 15 个源、含本仓库源）

- `installedPackages` 取 35 条，脚本装的 `stashDiscover` 不在其中（没有 manifest）；
- `availablePackages(type: Plugin, source: <main 源>)` 能按源列条目 —— 这条路径用来核对索引改动是否生效；
- 判定「有更新」的现成样本与两侧 `date` 大小完全对应：`stash-curator` 0.60.0(12/2) → 0.66.0(12/9)、`refract` 1.25.4(12/3) → 1.26.0(12/8)。

## 4. 用户安装 rc

设置 → 插件 → 保持 `https://k6cc.github.io/stash-plugins/plugins/main/index.yml` 这一条源 → 包列表里会多一个 **stashDiscover - RC** → 安装。装完 `plugins{}` 里出现两个插件，设置页也有两套，只有 RC 那套带新功能。

不需要加新源，也不需要先卸正式版；但如果只想看一个「发现」入口，就把正式版关掉（`setPluginsEnabled`）或卸载。

发布说明要写清：这是测试版；它是独立插件、数据不与正式版共享；正式版上线后要卸载重装。

## 5. 回退到正式版

1. 卸载 `stashDiscover - RC`（设置 → 插件 → 删除/卸载）
2. 正式版一直在源里，重装即可；正式版的数据（关注 / 忽略 / 偏好 / 镜像）从未被 rc 触碰
3. rc 期间在 RC 那套里产生的新数据留在 `plugin-data/stashDiscover-RC/`，卸载时目录会一起删掉（不值钱，本来就是测试数据）

## 6. 收敛成正式版

- 稳定后版本号去掉后缀（`2.10.0`），打正式 tag，走常规发版流程
- 正式版 release 自动做两件事：把正式版条目升上去；**删掉 `<插件>-RC` 条目**（`awk` 按 id 整块删 + `cat -s` 收起多余空行）
- 论坛帖说明「从 RC 装的用户：卸载 RC，再从源装 2.10.0」——因为包 id 不同，不会自动迁移

## 7. 发 rc 前检查

- [ ] yml `version` 与 tag 一致，都带 `-rcN`（**yml 的 `name` / 代码里的 `PLUGIN_ID` 不要手改**，打包时会自动加 `-RC`）
- [ ] 代码内版本位同步（`PLUGIN_VERSION` / banner / docstring）
- [ ] 插件 `README.md` 头部 note 标明这是测试版
- [ ] **两处 README 都不动**；`-RC` 条目也不要手工写进 README
- [ ] 语法校验（`node --check` / `python -m py_compile`）
- [ ] 测试站装一遍、跑一遍冒烟

## 8. 发 rc 后验证

1. `gh run list --limit 1` → run 成功
2. `gh release view <tag> --json isPrerelease,assets` → `isPrerelease: true`、zip 在
3. **索引里有两条**：`curl -s "https://k6cc.github.io/stash-plugins/plugins/main/index.yml?cb=$(date +%s)" | grep -A5 "id: stashDiscover"` → 正式版条目仍是 `2.9.36`，另有 `- id: stashDiscover-RC` / `2.10.0-rc3`
4. **README 仍是正式版**：根表与 `stash-plugins` 表都没变
5. **包内身份已改**：`unzip -p <zip> stashDiscover.yml | grep '^name:'` → `stashDiscover-RC`；`unzip -p <zip> stashDiscover.js | grep -E 'PLUGIN_ID =|NAV_ID =|/plugins/stashDiscover'` → 四处都带 `-RC`
6. Pages：`gh api repos/k6cc/stash-plugins/pages --jq .status` 应为 `built`

## 9. rc 期间的施工约束（判据，不是建议）

- rc 与正式版**不共享数据**（`plugin-data/stashDiscover-RC`、独立设置），所以 rc 可以自由改 `prefs` 结构而不怕污染正式版；但**浏览器 localStorage / IndexedDB 是同一个 origin**，键名完全一样（`SSD:*`、`ssdDiscoverCache`）—— 两套同时开时谁后写谁生效，测试期别把两边当隔离环境用
- 一旦必须改**共享的浏览器键结构** → 先发正式 patch 让老版本能读懂（前向兼容），否则用户回退正式版会读到坏数据
- rc 期间产生的新键，收敛时随正式版定稿；不再需要「只写新键」那套迁就（数据本来分开）

## 10. 未验证 / 边界

- 「rc 装完 Stash 认作独立插件」是按源码推断（条目 id == 包内 name）＋ 打包改名实现，**尚未用真实 rc 包实测**：第一次跑这条路径时按 §8 第 5 条核对包内身份，再在测试站装一遍看 `plugins{}` 是否出现两个条目
- 唯一验过的是改名脚本本身：在 `stashDiscover` 的临时副本上跑 `--check` 与真跑，四处 + 标签共 13 处命中，改完 `ast.parse`（py）与 `node --check`（三个 js）都过；**未验证**的是打包后在真 Stash 里装（含两套入口同时开、路由是否真的不冲突）
- 改名脚本只认字面量写法（`PLUGIN_ID = "x"`、`NAV_ID = "x"`、`/plugins/x`）。哪个插件换写法（例如改成 `const` 拼接、路由来自变量），脚本会报「没命中」而不是静默漏改
- 结论对应 Stash master `8777c0b`（2026-12-06）。升级判定换成版本号比较、或 manifest 结构变化时，本文件要重核
