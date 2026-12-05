# JavShotsAuto

> v1.0.0：补剧照 + 横竖两版封面 + 合集关联，纯后台

Stash 纯后台插件（`interface: raw`，不注入页面脚本/样式）：给**有文件但缺剧照、缺图库、缺封面/合集**的 JAV 场景补齐三样东西 —— 番号 → r18.dev 详情 → 剧照下载到场景同目录 `extrafanart/`、竖版封面落到 `<场景文件>-poster.jpg`、横版封面落到 `<场景文件>-fanart.jpg` → 增量扫描入库 → 建库并关联场景（剧照 + 两版封面都进库，封面用竖版）→ 按 Series 建/复用合集 Group 并关联场景（front 竖版、back 横版）。图库由本插件自建，图片元数据交给 [ImageMetaSync](../ImageMetaSync/README.md) 接管。

与 [sceneGallerySync](../sceneGallerySync/README.md) 是**零改动共存**：图库标题按它同一套规则计算，建库前先探测复用，同一个片子不会出现两个库。

## 依赖

- Python 3（Stash 容器自带的 `python` 即可，标准库 only）
- 可选 ffmpeg：横版封面要裁右半，没装就只能退回 147×200 的竖版小图（Stash 官方容器自带，Windows 版需要自己配）
- 可选 ImageMetaSync：负责把剧照的标题/演员/工作室/标签写进图片
- 可选 nfoSceneParser / javstashAutofill+：提供番号与演员；没有它们也能靠文件名里的番号工作，但场景没有演员时不会建库（见下）

## 安装

1. 将整个 `JavShotsAuto` 文件夹复制到 Stash 插件目录（通常是数据目录下的 `plugins/`）
2. 重启 Stash，在「设置 → 插件」确认 Scene Shots Auto 已启用
3. 任务列表页出现「Backfill Scene Shots」即安装成功

## 设置

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| Run on scene update | BOOLEAN | ON | 场景新建/更新时自动补剧照；OFF = 只从任务页跑 |
| Create gallery | BOOLEAN | ON | 建图库并关联场景；OFF = 只落图不建库 |
| Save poster | BOOLEAN | ON | 落竖版封面 `<场景文件>-poster.jpg` + 横版封面 `<场景文件>-fanart.jpg`，两版都挂进图库、封面用竖版；盘上已有同名文件就直接用，不重复下载 |
| Link series group | BOOLEAN | ON | 按元数据源的 Series 建/复用合集（Group）并关联场景；已经有合集的场景不动 |
| ffmpeg path | STRING | 空 | 裁横版封面用的 ffmpeg；空 = 先读 Stash 自己的设置，再找 `PATH` |
| Max screenshots | STRING | 20 | 每个场景最多保留几张 |
| Probe CDN directly | BOOLEAN | OFF | 元数据源没给剧照清单时，逐张试 CDN 链接；慢且有速率限制 |
| Screenshot folder | STRING | `extrafanart` | 场景文件同目录下新建的文件夹名 |
| Overwrite existing files | BOOLEAN | OFF | 同名文件存在时是否重新下载；OFF = 只补缺失的那几张 |
| Scenes per run | STRING | 200 | 一次任务最多处理多少个场景；空或 0 = 不限（存量大批量补时用来分段） |
| Progress every N scenes | STRING | 20 | 批量跑的时候每处理 N 个场景往 Stash 任务日志写一行统计；空或 0 = 不写 |
| Scan thumbnails | BOOLEAN | ON | 扫描时顺带生成图片缩略图；OFF 扫描更快，缩略图要等后续生成 |
| HTTP proxy | STRING | 空 | 拉取元数据与图片走的代理，如 `http://192.168.3.190:7890` |
| Retry empty after days | STRING | 30 | 源上确实没有剧照的场景，隔多少天再试一次 |
| Retry failure after hours | STRING | 6 | 网络/扫描失败的基础退避，每次翻倍，上限 7 天 |

## 触发方式与行为

| 入口 | 触发 | 行为 |
|---|---|---|
| 钩子 `Scene.Create.Post` / `Scene.Update.Post` | 场景新建或更新 | 缺剧照/缺封面/缺图库/缺合集的场景进入队列，后台补齐；四样都齐的场景直接跳过 |
| 任务「Backfill Scene Shots」 | 任务列表页手动 | 列出所有没有图库的场景，最多 `Scenes per run` 个入队；队列处理完再点一次即可继续 |

## 核心机制

- **处理范围**：只吃标准 `AAA-999` 番号或带 r18.dev 链接的场景；识别不出番号、没有文件（binge / SceneBackfill 的占位场景）、带 `sb_merge_to` 合并标记、已经有图库的场景一律跳过，不写任何字段
- **剧照来源**：r18.dev 合并详情接口的 `gallery` 清单 → DMM CDN 下载；按 JPEG 头解出的尺寸（≥300×200）与体积筛掉 90×122 的占位图
- **落盘**：先写 `extrafanart.tmp-<pid>/` 再整体 rename，目录一次性出现，扫描不会扫到半个文件夹；目录已存在时逐张 `.part` → 原子替换，重跑只补缺的
- **先索引后建库**：图全部入库确认后才建库 —— ImageMetaSync 对空图库只等约 9 秒就判 `no_images` 退出，且不会自己重跑
- **等演员**：装了 ImageMetaSync 而场景还没有演员时只落图、不建库（0 演员的图库会被它判 `ambiguous` 跳过），等演员落定后的下一次场景更新再建库
- **建库/复用**：标题与 sceneGallerySync 同源（剥 `-cd1`/`-C` 这类多碟后缀、剥 `CD1`/`中文字幕` 这类标题后缀）；建库前按标题多候选 `EQUALS` 探测，命中就追加图片并关联场景，找不到再按番号兜底
- **封面**：竖版优先取 `awsimgsrc.dmm.com` 的 `ps.jpg`（实测 **1032×1468**，直接用，不需要 ffmpeg）；拿不到大图时退到 `pl.jpg`（`awsimgsrc` 2184×1468 / `pics` 800×538）裁右半；再不行才用 147×200 的小 `ps`。文件命名 `<场景文件>-poster.jpg`（与外部刮削器同款，已有的直接复用）。`digital/video` 与 `mono/movie` 两个命名空间都试，按 `jacket_full_url` 的路径优先
- **横版封面**：`pl.jpg` 原样落成 `<场景文件>-fanart.jpg`（awsimgsrc 2184×1468，老的 `pics` 只有 800×538），不裁不缩；和竖版一样，盘上有就直接用
- **图库封面与成员**：`setGalleryCover` 只对**已经是该图库成员**的图生效，所以剧照 + 竖版 + 横版一起 `addGalleryImages`（竖版在前），再显式把封面设成竖版
- **合集**：r18 combined JSON 现在直接给 `series_id` + `series_name_ja` + `series_name_en`（页面上显示英文，日文原名在 JSON 里），**取名用 `series_name_ja`**，与库内其它合集口径一致；`groupCreate` 建 Group 时带 `front_image`（竖版 URL）+ `back_image`（横版 URL），由 Stash 自己下载，并写 `custom_fields.r18_series_id` 做幂等键，再用 `sceneUpdate(groups:[{group_id}])` 关联。同名但 `r18_series_id` 指向别的系列**不复用**
- **合集封面地址的来源**：这一趟真下载了就记下实际用的 URL；盘上早就有图（老库）时不重下，只用 `Range` 取 1KB 头探一下哪个地址有效（`awsimgsrc` 不支持 HEAD），再交给 `groupCreate`
- **只补「建库这一趟」**：已经有图库的场景一律跳过 —— 封面与合集不会回头补到老库上（老库格式杂、回退分支太多，明确不做回填）。存量的「无图库」场景靠任务页批量跑一次即可，跑完再点一次会继续往后处理
- **进度播报**：worker 是 detached 进程，自己的 stdout 进不了 Stash，所以每 `Progress every N scenes` 个场景就让 Stash 跑一次本插件的 `report` 模式任务（`runPluginTask` + 一行统计），任务记录/日志里就有一条 `JavShotsAuto: 40/200 done (…)`
- **状态**：全部落插件目录 `.jsa_state/`，不写 `custom_fields`（写场景字段会再触发 `Scene.Update.Post`，钩子会自己套自己）

## 后台进程

Stash 的任务队列是串行的：任务自己跑着时，它发起的扫描只会排在 `READY` 不上场，在任务里「发扫描 + 等结果」必然超时。所以钩子与任务只做**入队 + 起一个 detached 进程**，下载、扫描、等索引、建库都在这个进程里跑（`.jsa_state/worker.log` 是它的完整输出），任务页每次点击会打印上一轮的统计。

## 文件说明

| 文件 | 作用 |
|---|---|
| `JavShotsAuto.yml` | 插件清单：设置项、钩子、任务 |
| `JavShotsAuto.py` | 入口与全流程：入队、worker、下载剧照与封面、裁切、扫描等待、建库、合集 |
| `config.py` | 默认值、番号/剧照链接正则、阈值、网络常量 |
| `stashInterface.py` | GraphQL 封装（场景/图库/图片/扫描/插件配置） |
| `log.py` | 日志协议（任务进度 / 纯文本 worker 日志） |

## 注意事项

- r18.dev 有速率限制，连续请求几次就 429：请求之间固定间隔 1.5 秒，被限流按失败退避；番号在 r18 上查不到（404）记 7 天后再试
- `extrafanart` 建在**场景文件所在目录**；同一目录里放了多个场景文件时会共用一个文件夹，建议一场景一目录
- 与 sceneGallerySync 同装：先到者建库、后到者追加；它会把自己扫到的 poster/fanart 也挂进库，所以图库图片数比剧照数多一两张是正常的
- 合集名用的是 r18 的**日文原名**（`series_name_ja`，JSON 里就有，不用爬 HTML）；库内原有的中文/日文合集不会被合并或改名，同名不同系列的也各建各的
- 封面不再依赖 ffmpeg：`awsimgsrc` 的 `ps.jpg` 就是 1032×1468 的竖版大图（和旧刮削器产物逐字节一致）。只有拿不到大图、退到 `pl.jpg` 时才需要裁切；横版本来就是 `pl.jpg`，不裁
- 合集封面走 `front_image`/`back_image` 的 URL，由 Stash 自己下载并存入它的内容寻址库（`blobs/<md5前2>/<md5中2>/<md5>`，同一张图只存一份，跨合集自动去重）。实测 24 个合集 46 次引用只落 44 个文件。每个系列的额外占用约 **1.1 MB**（竖版 280 KB + 横版 859 KB）；想省空间可以只留 `front_image`（竖版），横版省 859 KB/系列
- 封面文件本身能复用就复用：盘上已有 `<base>-poster.jpg` / `<base>-fanart.jpg` 只做体积校验，不重新下载；`Overwrite existing files` 打开才会覆盖
- 图库标题候选里的「番号」只在文件名以标准番号开头时才追加，避免把标题的第一段当成番号误配上别人的库
- r18 偶发超时会重试两次再降级：降级只是**这一趟不建/不更新合集**，剧照与封面照旧落盘
- 每 N 个场景的进度播报会**多出一条插件任务记录**（任务页历史里能看到），一晚上补 2000 个场景大概多 100 条作业记录，嫌吵就把 `Progress every N scenes` 调大或设 0
