# ImageMetaSync 插件使用说明

> v1.0.6：任务页新增「Sync Image Metadata (Preview)」预检——同一套扫描与判定但不写图片，只报「多少图库、多少张图会被改、改哪些字段」与被跳过部分的分类计数，附前 5 条样例

纯后台插件（无 JS/CSS、无 UI）。把场景级元数据回填到该场景图库的图片记录上（封面 + fanart + 剧照），最主要是补演员关联。以**图库为处理单元**：演员取该图库所有关联场景的并集，无法确认唯一演员（0 个或 2 个以上）时整库跳过并记录日志；打开下面的多演员开关则改为「照常填充、只是不碰演员」。

## 依赖

- **必须**：Python + `requests`（Stash Docker 镜像已内置）
- 建议配合 [sceneGallerySync](https://discourse.stashapp.cc/t/scenegallerysync/13853)：图库本身由它创建并关联场景，本插件只补图片元数据

## 安装

把 `ImageMetaSync/` 复制到 Stash 插件目录（Windows `%USERPROFILE%\.stash\plugins\`，Docker `~/.stash/plugins/`），重启后在「设置 → 插件」能读到设置项即成功。

## 设置

在「设置 → 插件 → ImageMetaSync」配置（默认值已可直接使用）：

| 设置项 | 默认 | 说明 |
|---|---|---|
| Fill tags / title / code | ON | 写入 tag、标题、番号（标题为「标题 #N」编号，封面用纯标题） |
| Fill urls / details | OFF | 写入 url 与简介 |
| Fill galleries with 0 or 2+ performers | OFF | 演员数不是正好 1 个时，是否照常填充图片（标题/番号/tag/工作室/日期/url），但不写演员字段、不关联演员；OFF = 整库跳过 |
| Overwrite existing values | OFF | 覆盖已有值；OFF = 只补空字段 |
| Include scenes without a gallery | OFF | 批量任务同时处理无关联图库的场景（只处理封面/fanart/poster） |
| Excluded tags | 空 | 不写入图片的 tag 名称（逗号分隔） |

## 触发方式

| 入口 | 行为 |
|---|---|
| 钩子 Gallery.Create.Post / Gallery.Update.Post | 派生 detached 后台进程处理该图库，立即返回，不阻塞扫描队列 |
| 任务页 "Sync Image Metadata" | 批量处理全部图库；开启上述兜底开关时再处理无图库场景 |
| 任务页 "Sync Image Metadata (Preview)" | 预检：同一套扫描与判定，**不写任何图片**，只报「会有多少图库/多少张图被改、改哪些字段」，以及被跳过部分的分类计数（无关联场景 / 演员数不符 / 无图），附前 5 条样例 |

## 核心机制

### 写入字段与来源

| 字段 | 来源 | 取值规则 |
|---|---|---|
| performers | 图库所有关联场景的并集 | 必须唯一，否则整库跳过；开关打开时这一格留空、照常写其余字段 |
| studio / date / code / details | 关联场景 | 各场景取值一致才写入，不一致视为无法确认而跳过该字段 |
| urls | 关联场景 | 并集去重 |
| tag_ids | 关联场景 | 并集去重，剔除「Excluded tags」中的名称；写入前剔除已被删除/合并的 tag |
| title | 场景标题（回退图库标题） | 封面用纯标题，剧照用「标题 #N」 |

### 标题编号

封面写纯标题；剧照写「标题 #N」。N 优先取图片文件名末尾数字（如 `backdrop1.jpg` → 1），无数字或与已用编号冲突时顺延到下一个空号。已有标题的图片默认不改写，其编号计入占用集合，保证同一图库内编号不重复。

### 跳过规则

场景/图库演员数不等于 1 时跳过（无法确认具体演员），日志显式记录图库 ID、标题、关联场景与演员数。多演员场景（如 3 人、4 人）与无演员场景都不写。

开启 **Fill galleries with 0 or 2+ performers** 后这两类不再跳过：其余字段照常写入，只是演员字段留空、不关联演员（`performer_ids` 不写，图片上已有的演员关联也不动）。批量任务的收尾统计会把这类库单独记成 `noperf`，与真正的单演员 `ok` 区分开。单演员场景不受该开关影响。

### 幂等与并发

- 默认只补空字段，重复运行结果一致；**tags 例外**：按并集补缺（只补图片缺的 tag，手工加的 tag 不删），因此图片 tags 落后于场景时会自动追平。开启 Overwrite 时才整体替换。
- tags 写入前会剔除已不存在的 tag id（被 tagMergeAuto 等插件合并/删除），避免整条写入因外键约束失败而回滚；单张图写入被拒时去掉 tags 重试一次，不影响同库其余图片。
- 钩子路径用单实例运行锁（系统级文件锁，持锁进程退出/被杀后自动释放）：已有后台运行中时，本次变更写入队列由运行中的进程代跑，避免并发重入；钩子在 `galleryCreate` 时触发，后台会等图库图片数量稳定后再处理，避免只改到封面。
- 批量任务为单任务串行，不派生子进程。

### 日志页

钩子路径**不在日志页逐事件打印**，而是由持锁的后台进程在队列静默后写一行汇总（规范见 `docs/reference/background-plugin-logging-and-preview.md`）：

```
[Plugin / ImageMetaSync] ImageMetaSync: 4 gallery(ies) in 32s -> ok=1, ambiguous=1, no_images=1, no_scene=1, images_updated=0 (115, 116, 117, 113)
```

- 持锁进程 drain 完队列后再等 10 秒（`config.DRAIN_GRACE_SECONDS`），窗口内又来图库事件就继续攒，因此一轮入库只留一行；单库事件约 13 秒后落行。
- `ok` 单演员、`ok_noperf` 多演员/无演员但照常填图、`noperf` 之外的 `ambiguous`/`no_images`/`no_scene`/`missing`/`failed` 都只是计数，明细仍在 `.ims_pending/{gallery_id}.log`。
- 汇总写不进日志页时先重试一次，仍失败则排进 `.ims_pending/report_pending.jsonl`，下一轮开头以 `(delayed)` 前缀补发。
- worker 被硬杀/容器重启（有 `run.json` 的 `start_at` 却无 `end_at`，且现在能抢到锁）时，下一次钩子补一条 `Warning`：`previous run ended abnormally at HH:MM:SS (N gallery(ies) may still be queued)`，同一轮只报一次。


## 文件说明

| 文件 | 说明 |
|---|---|
| `ImageMetaSync.py` | 主程序：钩子派生、后台运行、图库处理、无图库兜底、批量任务 |
| `stashInterface.py` | Stash GraphQL 接口（含重试） |
| `config.py` | 封面/fanart 文件名约定、后台任务参数 |
| `log.py` | Stash 日志协议封装（后台模式输出纯文本到日志文件） |
| `ImageMetaSync.yml` | 插件清单定义 |

## 注意事项

- 图库的图片集合来自 `findImages(image_filter:{galleries:...})`，含封面与 fanart；无图库场景只按文件名匹配封面/fanart（同 sceneGallerySync 的文件名链规则），不处理剧照。
- 不写 `rating100`、`photographer`、`organized`。
- 后台进程日志在插件目录 `.ims_pending/{gallery_id}.log`，可安全删除该目录。
