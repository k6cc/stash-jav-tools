# stashDiscover

> v2.9.31：修三处「数据明明能判断，却被判成未知/失败」。① TPDB 刷新误报失败——刷新收尾判据改成比较数据集 `fetchedAt`，而热门演员榜的返回没带这个字段，数据早已落地仍被判没落地。② 共同出演改按演员维度判性别偏好——此前只判场景级「至少一个演员符合」，同场的男演员会被当共演推荐；已知性别不符的不推荐、未知仍保留。③ TPDB 场景演员性别读错字段——站点级记录是 `performers[].extra.gender`（单数）、父级档案是 `performers[].parent.extras.gender`（复数），此前只读前者，场景弹窗不着色、共演把男演员当未知放行；两个都读后场景侧性别覆盖 81.4% → 86.3%，缓存键升 v8 让旧数据自然重拉。

Stash 插件（`interface: raw` + UI）：从已配置的 stash-box 实例中找出本地库未拥有的场景，浏览、加入库、找资源并推送到下载器。

## 依赖

- Stash v0.20+（推荐 v0.24+）
- Python 3.8+（仅找资源与推送下载需要）
- 已配置至少一个 stash-box 实例（设置 → 元数据提供者）
- 演员 / 工作室已关联对应 stash-box ID
- （可选）Jackett 实例、qBittorrent / Motrix（Server 版需 2.4+）、Whisparr v3

## 安装

1. 将 `stashDiscover/` 文件夹复制到 Stash 插件目录（`%USERPROFILE%\.stash\plugins\`）
2. 重启 Stash 或在 设置 → 插件 中 Reload Plugins
3. 确认插件已启用

### Docker / Linux 部署

官方 `stashapp/stash` 镜像不含 Python，而找资源与推送到下载器都需要 Python。不装时这两项会报 `executable file not found`；浏览、入库、关注不受影响。

```dockerfile
FROM stashapp/stash:latest
USER root
RUN apk add --no-cache python3     # Debian 基础镜像用 apt-get install -y python3
USER stash
```

容器里装 `python3` 即可（Stash 会先找 `python3` 再找 `python`，也可在 Stash 设置里指定解释器路径）。

容器内 `localhost` / `127.0.0.1` 指向 Stash 容器自己，不是宿主机：Jackett、qBittorrent 在宿主机时填宿主局域网 IP 或 `host.docker.internal`（Linux 需 compose 加 `extra_hosts: ["host.docker.internal:host-gateway"]`）。

插件目录需可写。

## 设置

| 设置项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| Recent Window (days) | STRING | 180 | 只显示最近 N 天发行的场景，0 = 不限，留空 = 180。仅演员 / 工作室 tab 生效 |
| Preview Window (days) | STRING | 7 | 未来场景的预告窗口。-1 = 隐藏全部，0 = 不限，N = N 天内。字符串输入以支持 `-1`，仅演员 / 工作室 tab 生效 |
| Jackett API URL | STRING | — | Jackett 根地址（自动补全 Torznab 端点）或完整 Torznab 端点 |
| Jackett API Key | STRING | — | Jackett API Key |
| Jackett Timeout (seconds) | STRING | 120 | 搜索超时秒数，留空 = 120，上限 600。慢 NAS 或索引器多时调大 |
| Downloader (qb / motrix) | STRING | qb | `qb`（qBittorrent）或 `motrix`（桌面版，或 Server/NAS 2.4+）；留空 = `qb` |
| Downloader URL | STRING | — | qBittorrent Web UI（`http://host:8080`）；Motrix 桌面版 RPC（`http://host:16800`）或 Server 2.4+ Web（`http://host:8066`）。Docker 里用宿主 IP，不要 localhost |
| Downloader Username | STRING | — | qBittorrent 登录名；Motrix 留空；密码栏填 API 密钥时留空 |
| Downloader Password / RPC Secret | STRING | — | qBittorrent 密码，或 qB 5.2+ API 密钥（`qbt_...`，此时不用用户名）；Motrix 桌面版 `--rpc-secret` / Server 2.4+ Web 登录密钥 |
| Downloader Category | STRING | — | 只对 qBittorrent 生效：推送时使用的分类（如 `movies`），留空 = 不带分类；设置页「测试」会确认该分类存在 |
| Whisparr URL | STRING | — | Whisparr v3 地址，如 `http://127.0.0.1:6969`，留空 = 不使用 Whisparr |
| Whisparr API Key | STRING | — | Whisparr → 设置 → 通用 → API Key |
| Preferred stash-box | STRING | — | 演员与工作室详情页的查询源；端点子串，留空 = 查询全部已配置实例 |
| Scene code dedupe | BOOLEAN | OFF | 关闭时只认 stash-box 场景 ID；打开后同番号也算同一条场景（欧美站的 code 多为站内编号或哈希，别开）。改后刷新页面 |
| Discover page | BOOLEAN | ON | 发现页总闸：关闭后整页与关注新作提醒一并停用；演员 / 工作室 tab 不受影响 |

## 入口与覆盖范围

| 入口 | 覆盖范围 |
|---|---|
| 演员详情页「发现」tab | 该演员在全部已配置 box 上的未拥有场景，多源合并；编号未关联时可在源上查找该演员并写入 stash_id |
| 工作室详情页「发现」tab | 该工作室（含 box 层级匹配的母厂牌）的未拥有场景，多源合并 |
| 主导航「发现」页 | 库内演员与收藏工作室的新作：总览（新发布 / 热门 / 即将发布 / 发现演员）、按演员与工作室分组的场景列表、批量忽略与入库；列表可按标题、番号、简介、工作室、演员、标签搜索 |
| 设置 → 已忽略管理 | 搜回被忽略的场景 / 演员并恢复，支持导出与导入 |

批量忽略支持场景与演员；入库按页面分工：总览与场景页处理场景、演员页处理演员，已在库的条目跳过。多选动作随页面切换：场景页用「已读」替代「关注」，演员页保留「关注」；总览里的「入库」只处理场景、「关注」只处理演员。

## 核心机制

### 数据源与去重

- 自动复用 Stash「设置 → 元数据提供者」里配置的全部 stash-box 实例
- 端点写成 `http://`、带 `www.` 或末尾斜杠时按等价地址重试
- 本地已有按 stash_id 或番号命中即过滤；多 box 同一场景按番号合并
- 热门榜保留完整榜单与名次，已入库的仍上榜；其余视图只列未拥有
- 热门演员榜先摘掉已忽略与已入库的演员，由其后的 30 名以内补位，名次保留原值
- 多源时可只看单个源
- 排序下拉作用于场景模块（最新发布 / 即将发布 / 工作室新发布）；热门榜保留名次与榜单序，演员模块按各自的入选顺序。预告子 tab 默认「发布日期升序」，可临时改，重开页面恢复升序
- 「未读场景」排序：未读在前、同档按发布日期倒序；只在能显示未读卡片的列表页可用。关注页保持「有未读的演员组优先」，选中后在展开组内再按未读排；热门 / 发现演员等页面禁用
- 场景卡演员浮窗：发现页里本地演员头像可点，进入该演员详情；演员页自己的「发现」tab 只展示头像、不挂跳转（本来就是该演员详情，不需要跨模块）
- 从发现页浮窗进入演员详情后，「返回」恢复来源视图、原页码、原滚动位置；关注页还恢复原组顺序与展开组

### 时间窗口

- `recentDays` / `previewDays` 只作用于演员、工作室 tab；发现页的回看窗口独立（默认 30 天，0 = 不限）
- 发现页不做未来窗口过滤，预告模块列全部未来场景
- 场景仅因窗口被过滤时，可临时不限时间（不写入设置）

### 加入库（写入语义）

- 写入 stash-box 元数据，按 stash_id 映射演员与工作室；标签按名字查找，缺失则创建
- 库里同一演员被建成两个对象（两条都挂着同一个源编号）时，按源里的名字挑对那一个，不按顺序取
- 演员三态：全写 / 只关联库里已有的 / 不写 —— 「只关联」用于避免同名误建
- 已在库的按 stash_id + 番号判重跳过
- 默认值按场景 / 演员分别保存，确认时的改动不回写默认值

### 找资源（Jackett）

- 搜索词按序推断：番号 → `YY MM DD` + 首位女演员 → 标题；演员名非拉丁文的场景不拼日期词
- 结果带磁力优先、按做种数排序，再按与搜索词的匹配度重排并折叠低匹配项
- 单次最多返回 200 条
- 支持复制磁力、推送 qBittorrent / Motrix；推送到 Whisparr 仅支持 v3，且仅 stashdb.org 源的场景（Whisparr 只认 TPDB 的 ID）

### 忽略记录

- 忽略时保存条目快照，管理页不再请求 box
- 上限：场景 / 演员各 3000 条、整包 1,000,000 字符，超限按忽略时间淘汰最旧
- 导出的 JSON 以 `<endpoint>:<id>` 为键；导入只补本地没有的键，不覆盖已有记录与忽略时间
- 在某演员的 tab 里场景被全部忽略后，临时放出的条目不改动既有忽略记录

### 关注通知

- 关注演员的新作计入未读；库内已收藏的演员可一键导入关注（仅导入已关联 box 的）
- 打开 Stash 任意页面即检查关注列表，每 6 小时至多一次
- 已读标记在回看窗口 + 7 天后过期，窗口不限则不过期
- 未关注演员的卡不标红，但点开仍记已读；关注 / 演员详情 / 工作室按同一份已读记录同步
- 可关闭关注提醒，轮询与未读一并停用

### 设置跨设备

- 存到 Stash 配置目录（`plugin-data/stashDiscover/`）：查询源、回看窗口、提醒总闸与预告口径、筛选两项、入库默认字段、Whisparr 推送档案。
- 服务端那份是权威副本，本机只留镜像；换设备或浏览器后按它恢复。
- 角标位置、总览与列表上限、总览模块、排序 / 每页 / 视图模式属于「这台设备怎么看」，不跨设备。
- 上限分五项：总览页单个演员场景数（默认 2）、总览页共同出演重合数（默认 2）、总览页单个工作室场景数（默认 2）、最新列表单个演员场景数（默认 6）、工作室列表工作室场景数（默认 6，硬上限）。旧 `capPerActor` / `capPerStudio` 只作读取兜底。

### 缓存与刷新失败

- 场景数据新鲜期 12 小时；过期后 7 天内先出旧缓存再后台静默更新，超过 7 天视为无缓存。
- **手动刷新失败**：当前画面保留、整体变灰，右上角红字「刷新失败」常驻到下次成功；卡片仍可打开。重开页面才会清空（刷新时源缓存已清）。
- **后台静默刷新失败**：缓存和画面都不动，只把右上角时间换成灰字「N 天前快照 · 更新失败」，下次成功自动恢复。
- 真没有可用数据时才显示错误框和「N/M 失败」。

## 注意事项

- **资源搜索是同步请求**：Jackett 慢时请求会一直挂着，最长到 `jackettTimeout`（默认 120 秒）。**反向代理若设 60 秒超时需放宽到 180 秒以上**，否则会被提前切断。
- **源限流自动退避**：源返回 429 时按它要求的间隔重试，两次仍被拒才报错；被限流过的源随后五分钟内自动拉大请求间隔。超时、网络与鉴权错误不重试。
- **qBittorrent 4.x / 5.x**：两代都能推送。
- **Motrix 不用填保存目录**：桌面版走 aria2 默认下载目录，Server 版从 Motrix 自己的设置里读（自检会核对它是否落在 Server 允许的根目录下）。
- **Whisparr 质量档案**在发现页「设置 → 推送质量档案」里选；默认「自动」= 先找名为 Any 的档案，再退到 id 最小的那个。根目录取 Whisparr 里的第一个。
- **更新插件后按 Ctrl+F5 强刷**：前端 JS/CSS 由 Stash 静态下发、不带版本号，浏览器会继续用旧的。
