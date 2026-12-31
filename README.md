# stash-jav-tools

Stash 插件工具集 — Python + UI 混合插件合集。

## 包含插件

| 插件 | 版本 | 类型 | 说明 |
|------|------|------|------|
| [sceneTranslate](./sceneTranslate/) | 2.9.6 | Python + UI | 场景/图片/图库编辑页一键翻译（Google/Microsoft/Baidu/DeepL/OpenAI，Stash UI 可配置） |
| [sceneGallerySync](./sceneGallerySync/) | 1.9.12 | Python + UI | 扫描入库时自动创建图库并关联影片 |
| [studioTools](./studioTools/) | 1.5.10 | 纯 UI | 工作室合并 + 多源搜索更新 StashDB/ThePornDB/JAVStash |
| [JavStashLinker](./JavStashLinker/) | 1.6.0 | Python + UI | 批量匹配 JAVStash 演员 ID：场景反推 + 名称搜索 + 手动搜索（证据评级，自动补图补信息） |
| [performerMerge](./performerMerge/) | 1.6.7 | 纯 UI | 重名演员检测与合并（证据分级连组 + 树级冲突检查），附带短名清理与别名修复 |
| [tagMerge](./tagMerge/) | 2.7.6 | 纯 UI | 按可编辑映射库合并相似 tags 为规范中文 tag（源名保留为别名，映射可编辑导出）；填充ID 分页精准匹配批量补写 stash_id（候选实体按 box 分组跳转，同 box 可多写，词级跳过已写入词） |
| [studioToolsAuto](./studioToolsAuto/) | 1.1.5 | 纯后台 | 工作室创建时自动从 Stash-box 实例拉取资料，归一化精确匹配后合并/补全（零 UI 注入，可开多源补齐） |
| [tagMergeAuto](./tagMergeAuto/) | 1.2.7 | 纯后台 | 钩子自动合并新建 tag + 任务页全量扫描；Fill Stash IDs 任务与钩子自动补 stash_id（与 tagMerge 填充ID 规则同源，词级跳过已写入词） |
| [sceneTranslateAuto](./sceneTranslateAuto/) | 1.3.6 | 纯后台 | 钩子自动翻译场景标题/简介为目标语言 + 任务页全量扫描（复用 sceneTranslate 引擎，无代理无端口） |
| [javstashAutofill+](./javstashAutofill+/) | 1.3.11 | 纯后台 | 演员带 stash_id 反查复用/直抓补全，无 id 走 0.9 名称匹配（防重复）；新场景按 oshash 补空白字段+stash_id，番号全失败后剥离 BD 重试；手动任务批量回填 |
| stashDiscover（[V2 已归档](./stashDiscover/ARCHIVED.md)，V3 见 [stashDiscover](https://github.com/k6cc/stashDiscover)） | 2.10.1 | Python + UI | 演员页 / 工作室页「发现」标签 + 主导航「发现」页：找出 stash-box 上本地未拥有的场景，浏览、加入库、找资源、推送下载（qBittorrent / Motrix / Whisparr）；含关注新作提醒、忽略管理与多选批量 |
| [ImageMetaSync](./ImageMetaSync/) | 1.0.7 | 纯后台 | 把场景级元数据（演员/工作室/日期/tag/标题/番号）回填到场景图库的图片记录（封面+fanart+剧照）；多演员/无演员图库跳过并记录日志 |
| [peekaboo](./peekaboo/) | 1.1.3 | 纯 UI | 把所有封面/缩略图/视频画面换成生成的 SVG 图案（不是模糊），可连标题/简介/人名/别名/标签一起遮，stashDiscover / SceneBackfill 的界面一并覆盖；悬停或按住 Shift 临时露原图，状态存库配置 |
| [SceneBackfill](./SceneBackfill/) | 1.3.3 | Python + UI | 把只有元数据、没有文件的场景补齐：搜资源、交给 qBittorrent / Motrix 或 Whisparr，完成后把文件关联回原场景；全程不搬动文件 |
| [JavShotsAuto](./JavShotsAuto/) | 1.0.8 | 纯后台 | 按番号从 r18.dev 抓剧照与横竖两版封面，落盘后扫描入库、建图库并关联场景与合集（Group）；图片元数据交给 ImageMetaSync |

## 安装

### 方式一：通过 Stash 插件源安装（推荐）

在 **Stash → 设置 → 插件 → 可用插件 → 添加源** 中添加：

```
https://k6cc.github.io/stash-plugins/plugins/main/index.yml
```

> 此 URL 是统一插件源，包含多个插件，可一并安装。

### 方式二：手动安装

从 [Releases](https://github.com/k6cc/stash-jav-tools/releases) 下载对应插件的 zip，解压到 Stash 插件目录：

- **Windows**: `%USERPROFILE%\.stash\plugins\`
- **Linux/macOS**: `~/.stash/plugins/`

每个 zip 内文件直接放在以插件名命名的子目录下：

```
plugins/
  sceneTranslate/      # 解压 sceneTranslate-vX.Y.Z.zip
  sceneGallerySync/    # 解压 sceneGallerySync-vX.Y.Z.zip
  studioTools/         # 解压 studioTools-vX.Y.Z.zip
  JavStashLinker/      # 解压 JavStashLinker-vX.Y.Z.zip
  performerMerge/      # 解压 performerMerge-vX.Y.Z.zip
  tagMerge/            # 解压 tagMerge-vX.Y.Z.zip
  studioToolsAuto/     # 解压 studioToolsAuto-vX.Y.Z.zip
  tagMergeAuto/        # 解压 tagMergeAuto-vX.Y.Z.zip
  sceneTranslateAuto/  # 解压 sceneTranslateAuto-vX.Y.Z.zip
  javstashAutofill+/  # 解压 javstashAutofill+-vX.Y.Z.zip
  stashDiscover/       # 解压 stashDiscover-vX.Y.Z.zip
  ImageMetaSync/       # 解压 ImageMetaSync-vX.Y.Z.zip
  peekaboo/            # 解压 peekaboo-vX.Y.Z.zip
  SceneBackfill/       # 解压 SceneBackfill-vX.Y.Z.zip
  JavShotsAuto/        # 解压 JavShotsAuto-vX.Y.Z.zip
```

## 前置依赖

| 插件 | Python | requests | Stash-box API Key |
|------|--------|----------|-----------------|
| sceneTranslate | 需要 | 需要 | 不需要 |
| sceneGallerySync | 需要 | 需要 | 不需要 |
| studioTools | 不需要 | 不需要 | Search 模块需要（StashDB/ThePornDB/JAVStash 任一） |
| JavStashLinker | 需要 | 需要 | JAVStash（经「设置 → 元数据提供者」stash-box 端点配置，插件自动复用） |
| performerMerge | 不需要 | 不需要 | 不需要（需 Stash v0.31.0+） |
| tagMerge | 不需要 | 不需要 | 不需要（需 Stash v0.30+） |
| studioToolsAuto | 需要 | 不需要 | 需要（经「设置 → 元数据提供者」配置 Stash-box 实例，插件自动复用） |
| tagMergeAuto | 需要 | 不需要 | 需要（经「设置 → 元数据提供者」配置 Stash-box 实例，插件自动复用） |
| sceneTranslateAuto | 需要 | 不需要 | 不需要（需容器/宿主机可访问翻译 API 外网） |
| javstashAutofill+ | 需要 | 不需要 | JAVStash（经「设置 → 元数据提供者」stash-box 端点配置，插件自动复用） |
| stashDiscover | 需要 | 不需要 | 需要（经「设置 → 元数据提供者」配置 Stash-box 实例，插件自动复用） |
| ImageMetaSync | 需要 | 需要 | 不需要 |
| peekaboo | 不需要 | 不需要 | 不需要 |
| SceneBackfill | 需要 | 不需要 | 不需要（需 Jackett/Prowlarr + qBittorrent/Motrix，或 Whisparr v3） |
| JavShotsAuto | 需要 | 不需要 | 不需要（可选 ffmpeg 裁封面、可选 ImageMetaSync 写图片元数据） |

### Docker 部署

Stash 官方镜像已预装 Python 和 requests，无需额外操作。studioTools、performerMerge、tagMerge、peekaboo 是纯 UI 插件，studioToolsAuto / tagMergeAuto / sceneTranslateAuto / javstashAutofill+ / JavShotsAuto 是纯后台插件（标准库 only），Docker 和裸机均可直接使用。sceneTranslateAuto 无代理无端口，Docker 无需映射额外端口（仅需容器可访问翻译 API 外网）。JavShotsAuto 需要访问 r18.dev 与 DMM 图床；横版封面裁切可选 ffmpeg（Stash 官方镜像自带）。

### Windows / macOS 裸机部署（仅 Python 插件）

验证 `python --version` 与 `python -c "import requests"`；缺失时按顺序安装：

```powershell
# Windows（winget）
winget install Python.Python.3.12
pip install requests

# macOS（homebrew）
brew install python@3.12
pip3 install requests
```

## 触发方式

| 插件 | 类型 | 触发方式 |
|------|------|---------|
| sceneTranslate | Python + UI | 手动任务 + 场景/图片编辑页按钮 |
| sceneGallerySync | Python + UI | Scene.Update.Post 钩子 + 手动按钮 |
| studioTools | 纯 UI | 工作室详情页按钮 |
| JavStashLinker | Python + UI | 导航栏按钮 + 手动任务 |
| performerMerge | 纯 UI | 导航栏按钮 |
| tagMerge | 纯 UI | 导航栏按钮 |
| studioToolsAuto | 纯后台 | Studio.Create.Post 钩子 + 手动任务 |
| tagMergeAuto | 纯后台 | Tag.Create.Post 钩子 + 手动任务 |
| sceneTranslateAuto | 纯后台 | Scene.Create.Post / Scene.Update.Post 钩子 + 手动任务 |
| javstashAutofill+ | 纯后台 | Performer.Create.Post / Scene.Create.Post 钩子 + 手动任务 |
| stashDiscover | Python + UI | 演员页/工作室页「发现」标签 + 主导航「发现」页 + 手动任务 |
| ImageMetaSync | 纯后台 | Gallery.Create.Post / Gallery.Update.Post 钩子 + 手动任务 |
| peekaboo | 纯 UI | 导航栏眼睛按钮 + 快捷键 `Shift+Alt+B` |
| SceneBackfill | Python + UI | 补档页手动搜索 / 推送 / 入库 + 三个自动化开关（后台守护进程） |
| JavShotsAuto | 纯后台 | Scene.Create.Post / Scene.Update.Post 钩子 + 手动任务「Backfill Scene Shots」 |

各插件详细使用说明见对应目录下的 `README.md`。

## License

MIT
