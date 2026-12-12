# rc / 测试版发布规范

> **读这文件的时机**：要把还没定型的改动先给部分用户试装时（大功能、口径变更、需要真实大库验证的优化）。日常正式发版见根 `AGENTS.md` 发版节；新插件首发见 `new-plugin-release.md`。
> 2026-12-12 定稿（第三版）。前两版都作废并已清理：① rc 直接覆盖 main 里同一个 id 的条目；② rc 另开一条 `plugins/rc` 独立源。中途还试过「打包时把包身份改成 `<插件>-RC`」，也已删除 —— 原因见 §1。

一句话口径：**rc 进主安装索引、另起一个 `<插件>-RC` 条目，但包内身份一个字不改**（与正式版同一个插件 id，共用设置与数据）；正式版条目与两处 README 不动；**装 rc 前必须先卸载正式版**；收敛时**只升正式版条目，`-RC` 条目长期保留**（2026-12-12 用户定稿）。

## 0. 日常发版节奏（用户 2026-12-12 定稿）

1. **改动先只存本地，不发版**：代码 + 文档提交进仓库就行，不动版本号、不推 tag、不建 release。
2. **需要线上验证时才发 RC**：同一轮里 rc 号递增（`-rc4` → `-rc5` …），每次都是 Pre-release，正文首行「安装前请先卸载正式版」。
3. **RC 通过后再发正式版**：合并版本号去掉 `-rcN`、根 README 版本表恢复；**正式版 release 只升正式版条目，`-RC` 条目保留不动**（后续 rc 继续覆盖它）。
4. **安装索引可以长期保留 `-RC` 条目**：后续多轮线上测试都只发新的 RC 版本，反复覆盖这一条，不占正式版条目、也不改正式版版本号。
5. 没有用户明确指令就不发版（不改版本号、不推 tag、不建 release）。

## 1. 版本号、tag 与「包身份不动」

| 项 | 值 | 说明 |
|---|---|---|
| 插件 yml `version:` | `2.10.0-rc4` | 带 `-rcN`；插件列表会显示成 `stashDiscover (2.10.0-rc4)` |
| tag | `stashDiscover-v2.10.0-rc4` | `on.push.tags` 本来就匹配，拦截点是步骤内的 `PRERELEASE` 分支 |
| 索引条目 id / name | `stashDiscover-RC` | 只存在于索引侧，和正式版条目并存 |
| 包内 yml **文件名** | `stashDiscover.yml` | **不改** |
| 包内 yml `name:` | `stashDiscover` | **不改**（只用于显示；加 RC 后缀反而让人误以为 id 变了） |
| 代码里的 `PLUGIN_ID` | `stashDiscover` | **不改** |

为什么可以「条目 id 与包内 id 不一致」——三条源码事实（Stash master `8777c0b`）：

1. **插件 id 取的是 yml 文件名**，不是 `name:` 字段：`pkg/plugin/config.go:442-445` 里 `id := filepath.Base(path)` 去扩展名；`name:` 只经 `getName()` 用于显示（`config.go:239-245`）
2. 设置（`configuration.plugins[id]`）、`plugin-data/<id>/`、hook、`runPluginOperation(pluginID)` 全按这个 id 记账（`plugins.go` 的 `getPlugin` 就是 `s.id == pluginID`）
3. **安装器不读 zip 内的 yml**：`pkg/pkg/manager.go:304-339` 只按索引条目 id 建目录 `plugins/<该源>/<条目 id>/` 并写 manifest

所以 rc 包安装后，插件 id 依然是 `stashDiscover` → **设置、`plugin-data/stashDiscover`、关注名单、忽略记录、偏好、镜像全部与正式版共用同一份**，切换版本不需要迁移任何数据。

**代价是同一个 id 只能有一个生效**：两个目录并存时 `ReloadPlugins` 按「插件 id 已存在」直接跳过后加载的那个（`pkg/plugin/plugins.go:147-151`，stderr 只留一行 `plugin ID already exists`）。目录按字典序遍历，`stashDiscover/` 排在 `stashDiscover-RC/` 前面 —— 也就是**正式版永远胜出**（已实测，见 §7），装了 rc 不卸正式版就会「看着装上了、跑的其实是旧版」。这就是发行说明里「安装前请先卸载正式版」的原因，它是功能前提，不是礼貌提示。

顺带解释旧现象：rc1–rc3 当初覆盖正式版条目也能装、功能也正常，正是因为身份从来没变（id 一直是 `stashDiscover`），只是版本号变了。

## 2. 索引条目与 README

`plugins/main/index.yml` 里 rc 期间是两条：

```yaml
- id: stashDiscover
  name: stashDiscover
  metadata:
    description: "Finds scenes on your stash-box instances that your library doesn't own yet — …"
  version: 2.10.0
  ...
- id: stashDiscover-RC
  name: stashDiscover-RC
  metadata:
    # 固定一句英文：测试分支 + 先卸正式版 + 想回正式版就卸载重装。不复述正式版介绍，也不从插件 yml 同步。
    description: "Test build of the stashDiscover feature branch, not the stable release — uninstall the stable stashDiscover before installing it (both share the same plugin id, so the test build is silently skipped otherwise), and reinstall stashDiscover from the same source to go back."
  version: 2.10.0-rc4
  date: ...
  path: https://github.com/k6cc/stash-jav-tools/releases/download/stashDiscover-v2.10.0-rc4/stashDiscover-v2.10.0-rc4.zip
  sha256: ...
```

- 已存在就就地更新（version/date/path/sha256/description），不存在就追加到文件末尾
- **两条长期并存**：正式版收敛到 `2.10.0` 之后，`-RC` 条目仍留在原地（版本号停在最后发过的那版 rc），后续发新 rc 时覆盖它 —— 正式版 release **不再删**这条（2026-12-12 定稿）
- **README 两处都不动**：rc 跳过 `sync_readme.py`；`-RC` 条目故意不进 README 插件表，`validate_index.py` 对 `-RC` id 跳过「README 漂移」检查（其余字段照常校验：`metadata` 块、sha256 格式、id 不重复）
- `stash-plugins` 的 `sync_readme.py` 的 `parse_index` 也会跳过 `-RC` 条目

## 3. 安装 / 更新 / 回退

**安装**（发布说明与索引描述里都写了这句）

1. 设置 → 插件 → 先把正式版 `stashDiscover` **卸载**（不卸载的话下一步装完不会生效，见 §1）
2. 同一个源里会看到一个 **stashDiscover - RC** 条目 → 安装
3. 插件列表显示 `stashDiscover (2.10.0-rc4)` —— 版本号就是「现在跑的是测试包」的凭据；如果还显示 `2.9.36`，说明正式版还占着这个 id

**更新**：rc4 → rc5 在包列表里点「检查更新」即可（manifest 键是 `(stashDiscover-RC, 源 URL)`，按 `date` 比大小），不碰正式版条目。

**两处名字不一致是正常的**：包列表显示条目名 `stashDiscover - RC`，插件列表显示 yml 的 `name` + 版本 `stashDiscover (2.10.0-rc4)`。前者是「从哪个条目装的」，后者是「哪个插件在跑」。

**回退到正式版**

1. 包列表卸载 `stashDiscover - RC` —— 只删该目录与 manifest（`manager.go:342-354`），**不碰 `plugin-data` 与设置**
2. 再从同一源装正式版条目即可，关注 / 忽略 / 偏好 / 镜像原样还在

**收敛**：正式版 release 只升正式版条目（`-RC` 条目原样保留，见 §2）。因为数据本来就是同一份，用户侧只需要「卸载 RC 包 → 装正式版」，不需要迁移；不卸载直接装正式版不会被加载（同 id 正式版字典序在前，见 §1）。

## 4. 发 rc 前检查

- [ ] yml `version` 与 tag 一致，都带 `-rcN`
- [ ] 代码内版本位同步（`PLUGIN_VERSION` / banner / docstring）
- [ ] **插件 `README.md` 只改顶部 note**（版本号 + 本次改动即可，2026-12-12 用户定稿）；**note 以外的正文一个字不改**
- [ ] **不要改包内身份**：yml 文件名、`name:`、`PLUGIN_ID`、路由 `/plugins/<id>`、`NAV_ID` 全部保持正式版那套
- [ ] **两处 README 都不动**；`-RC` 条目也不要手工写进 README
- [ ] 语法校验（`node --check` / `python -m py_compile`）
- [ ] 测试站冒烟注意：测试站的 `stashDiscover` 是 `deploy_plugin.py` 直接放进 `plugins/k6cc/` 的、**没有 manifest**；用包管理器装 `-RC` 会新建 `plugins/k6cc/stashDiscover-RC/`，两目录同 id → 只有先到的那个生效。验证「包管理器装的 rc 能不能跑」时先把脚本部署的目录挪走

**rc 可以跳过的（2026-12-12 用户定稿）**：AGENTS.md 发版流程里的「发版前先清理：临时文件 / 旧注释 / 死代码」和推送后的「确认插件源已换成新版本」等逐项复核，rc 一律不做 —— 瞄一眼 workflow run 成功就直接去装。这两步只对正式版强制。

## 5. 发 rc 后验证

rc 只做 1–2 这两步（run 成功、是 Pre-release），确认完就可以去装；3–6 留给正式版或出问题时排查。

1. `gh run list --limit 1` → run 成功
2. `gh release view <tag> --json isPrerelease,body` → `isPrerelease: true`，body 里有「安装前请先卸载正式版」
3. **索引里有两条**：`curl -s "https://k6cc.github.io/stash-plugins/plugins/main/index.yml?cb=$(date +%s)" | grep -A6 "id: stashDiscover"` → 正式版条目是新版（如 `2.10.0`），另有 `- id: stashDiscover-RC` 保持原样（发正式版不删它）
4. **README 仍是正式版**：根表与 `stash-plugins` 表都没变
5. **包内身份未改**：`unzip -p <zip> stashDiscover.yml | grep -E '^(name|version):'` → `name: stashDiscover`、`version: 2.10.0-rc4`（正式版则 `2.10.0`）
6. Pages：`gh api repos/k6cc/stash-plugins/pages --jq .status` 应为 `built`

## 6. rc 期间的施工约束（判据，不是建议）

- **rc 直接跑在正式数据上**：关注名单、忽略记录、偏好、镜像都是正式版那一份。所以「数据结构只加字段、不改语义」从建议升为硬约束 —— 回退到 2.9.36 时必须仍能读懂 rc 写下的数据
- 浏览器 `localStorage` / `IndexedDB` 本来就同源共用（`SSD:*`、`ssdDiscoverCache`），现在服务端也共用，两侧口径一致
- 不会产生第二份 `plugin-data`；也**不能**靠它做「正式版 / rc 并行对比」
- 每次切换版本都要卸载再安装（包管理器层面是两个条目）

## 7. 已验证 / 边界

**「同 id 两目录只加载一个、且正式版胜出」已在测试站真机实证**（2026-12-12，rc4，Stash 2.9.x + 源码 master `8777c0b`）：

| 现场 | 插件列表 `plugins{id version}` |
| --- | --- |
| `stashDiscover/`（脚本部署，2.10.0-rc4）+ `stashDiscover-RC/`（包管理器装，yml 版本改成 `9.9.9-marker`） | `stashDiscover 2.10.0-rc4` —— 加载的是正式版目录，rc 目录被跳过 |
| 同上，把正式版目录临时移出插件根 | `stashDiscover 9.9.9-marker` —— rc 目录可用，且插件 id 仍是 `stashDiscover` |
| 正式版目录放回 | `stashDiscover 2.10.0-rc4` —— 又回到正式版 |

同时证实的三件事：

- 日志里 install 后紧接着一行 `Error loading plugin plugins\k6cc\stashDiscover-RC\stashDiscover.yml: plugin ID stashDiscover already exists`，`Finished installing packages` 照常打印 —— **包管理器装成功、只是加载被跳过**，不算安装失败
- 全程 `plugin-data/` 下只有 `stashDiscover` 一个目录，没有 `stashDiscover-RC` —— 两版共用一份数据成立
- `uninstallPackages` 只删插件目录与 manifest，`plugin-data` 原样保留；卸载是异步的（调用返回后约 3 秒目录才消失），脚本里验现场要等一下再读

边界：结论对应 Stash master `8777c0b`（2026-12-06）。插件 id 的取法、包管理器 manifest 结构、`ReloadPlugins` 的去重逻辑任一处变化，本文件都要重核。
