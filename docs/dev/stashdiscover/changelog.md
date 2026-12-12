# stashDiscover 已完成清单与版本记录

> 本地开发文档，不推送。汇总已实施事项，来源为已归档的设计/计划稿、论坛楼层与 git 提交。
> 接手开发读 `handoff.md`；需要查历史决策再看 `../../archive/stashdiscover/`。

## 版本记录

| 版本 | 主要内容 |
|---|---|
| v2.10.1 · 同轮（2026-12-12，正式） | 弱网 / 服务端不可达一轮（实测驱动，四处）。① **资源参数 `?t=Date.now()` → `?v=<PLUGIN_VERSION>`**：assets 端点只回 `Last-Modified`、无 `Cache-Control`，时间戳参数等于每次打开都重下 `sync.js`(19KB)+`discover.js`(576KB)；实测 2s 延迟 / 1.6Mbps 下首屏 33s 才出卡，其中两颗 JS 下载 22–24s。改版本号后同版本走启发式缓存 + 304（第二次打开 `transferSize` 300 B），换版本整份失效。② **打开页面的镜像兜底**：`readSyncScenes()` 原来在 `refresh` + `ensureServerScenes` 都失败时直接抛，首屏落「未知错误（Failed to fetch）」框 —— 明明本机 490 条都在 IDB。改成最后一步 `staleFromMirror()` 读本机块并标 `stale`，`getDiscoverData` / `refreshDiscover` 据此出 `fromCache:"stale"`；`sync.js` 的 meta 增记 `generatedAt`（并且「无变化」那轮也回写 meta），页头在服务端不可达时仍能显示镜像生成时间。③ **重建不再先清本机块**：原顺序 `clearHost → sync_fetch`，服务端连不上时镜像被清空且补不回来（实测 11 块 → 0），还会顺手删掉工作室那份。改顺序 `sync_fetch:full`（演员，`src.ok===false` 直接中止）→ `sync_fetch:full/studios` → `readSyncScenes:{full}`，任一步失败本机一块不动；`sync.js` 的 `clearHost` 随之零引用删除。④ **通信不畅的文案**：新增 `isNetErr()`，`errText()` 对没有 `ssdKind` 的 `Failed to fetch / NetworkError / Load failed` 出「连不上 Stash 服务端（网络中断、反向代理不可用或被拦截）」；主刷新收尾把「数据来自本机镜像兜底」也算失败，页头写「连不上服务端 · 本机镜像」（原来写「无新增」；完整解释进悬停提示）；`syncRebuild` 失败 toast 与已读记录读写的两条 toast 也走同一映射。实测：patch 掉 `runPluginOperation` → 打开最新页 24 卡 + 页头「58 分钟前更新」；主刷新 → 上述红字且数据保留；重建 → toast「重建失败：连不上 Stash 服务端」且 `SSD.sync.stats()` 11 块不变（改前同场景会变 0）。⑤ **页头文案再收一轮**：481–560px 一行里要同时放状态文字和刷新按钮，失败那条 22 个字的「刷新失败：连不上服务端 · 显示的是本机镜像」会被 ellipsis 截。改成短句「连不上服务端 · 本机镜像」（实测 129–134px，三档都不截断），完整解释挪进 `title`（`setRefreshNote({tip})` → `syncChrome` 里 `st === note.text` 时用 tip 当悬停首行，第二行仍是元数据更新时间）；有结果要接在后面时时间用短写（`relTime(ts, true)`：「4 分钟前 · +3」，省掉「更新」二字），纯时间态仍写「4 分钟前更新」。 |
| v2.10.1 · 同轮（2026-12-12，正式） | 收口对外入口 + 文档对齐。`SSD.sync` 删掉零引用的 `fmt` / `pull` / `lastSync` / `capBytes` / `enforceCap`（仍是本文件内部函数）；`SSD.dp` 删掉 `getStudioData` / `getTrendingPerformers` / `refreshAll` / `invalidateLocalMemos` / `sweepOrphanCaches` / `prefs`，保留 `getDiscoverData` / `getTrendingData`（stash-testkit 探针在用）、`openLocalPerformer` / `syncInfo` / `syncRebuild`。全量扫描：无未使用的 CSS 类（13 个疑似项都是 `前缀 + 变体` 动态拼接）、无未使用的 `I` 图标、无只定义不调用的 JS 函数、py 侧 107 个模块级函数全部有调用。文档：README 补「三个入口对照表」，spec / handoff 把旧名「重建本源缓存」改成「重建本源镜像」并补初始化口径。 |
| v2.10.1 · 同轮（2026-12-12，正式） | 「初始化插件」改成真正清空所有痕迹：服务端除五份共享 meta 外，再删整棵镜像目录 `plugin-data/stashDiscover/sync/`（各源 chunk / catalog / 工作室），删不掉就中止、不继续清本地；本地补清三个不带 `SSD:` 前缀的老键（`ssd.tpdb.intIds` / `ssd.box.epAlt` / `ssdDisplayMode`）。弹窗文案改为「以及本地与服务端的全部镜像缓存」。实测：`sync/` 整棵消失、日志只有 `meta_reset → ok`、重载停设置页零 `sync_fetch`、页头为空、镜像「尚未建立」；重开最新页才整份回源重建（页头「刚刚更新」）。 |
| v2.10.1 · 同轮（2026-12-12，正式） | 「重建本源镜像」的确认方式从「模态弹窗（初始化插件那套）」换成「场景详情弹窗『忽略』同款二次点击态」：第一次点击整颗转红、文字变「确认重建？」，4 秒无操作自动复位，第二次点击才执行；不再弹框、页面不跳。实现上把 `SSD.banButton()` 开放 `icon` / `armLabel` / `cls` 三个可选参数（默认值与原行为一致，场景弹窗、演员弹层两处调用一个字没改），设置页直接复用；同时删掉废弃的 `confirmMirrorRebuild()` 与已无引用的 `.ssd-dp-dangerhint` 样式。实测：单击只进确认态（镜像 6 块 · 490 条 · 0.4 MB 未动、日志无 `sync_rebuild`），4.2s 自动复位，桩掉 `syncRebuild` 后双击 → 「重建中…」+ disabled → 恢复。 |
| v2.10.1 · 同轮（2026-12-12，正式） | 「重建本源镜像」按钮文字前补图标：新增 `I.rebuild`（双头循环箭头），刻意与页头那颗单向 `I.refresh` 画得不同 —— 页头是「只补新增」，这颗是「整份重来」。按钮结构改成 `图标 span + 文字 span`，「重建中…」只改文字那个 span（原来直接写 `mBtn.textContent`，会把图标抹掉）。图标 13px、间距走 `.ssd-dp-btn` 的 6px gap；hover 转红时 svg 用 `currentColor` 跟着变白。 |
| v2.10.1-rc1（2026-12-12，Pre-release，tag `stashDiscover-v2.10.1-rc1`） | 用户同日三处返工：① **总览模块图标勾选态改用该模块自己的颜色** —— 原来勾上取界面强调色（整个设置页一片橙），现在取总览页那一套 `--ssd-mod-c`（演员粉 / 最新绿 / 热门橙 / 预告蓝 / 工作室青 / 发现演员紫），并且把 `--ssd-mod-c` 的六条定义从 `.ssd-dp-sec[data-mod]` 放宽成 `[data-mod]`，设置行挂同一个 `data-mod` 复用同一份色值（改色不用改两遍；实测总览页六色与改前逐位一致）。② **按钮图标离文字太远** —— `.ssd-dp-btn` 自带 `gap:6px`，我又加了一条 `margin-right:6px`，叠成 12px；去掉 margin，回到 6px。③ **回看窗口弹窗**两处：说明行 `.ssd-dp-sethint` 自带 9px 下内边距，再叠 `.ssd-dp-igmodal .ssd-dp-pfactions` 的 14px，按钮上方空出小半行 —— 新增 `.ssd-dp-dlghint`（padding-bottom:0）+ 相邻选择器把按钮上边距压到 10px（实测说明底到按钮 23px→10px）；数字框补回**上下箭头 + 滚轮 + ↑↓ 键**（`type=text` 换不来原生 spinner，自建 `.ssd-dp-numstep` 两颗 9×6 箭头、`wheel` 里 `preventDefault` 免得把背后页面滚走、步长 1 天、夹 0–3650），输入框仍是 `text` 所以聚焦全选照旧。实测：↑→31、↓→30、滚轮上下同、0 再减仍 0、3650 再加仍 3650、滚轮不带动页面滚动。④ 补一处：`mousedown` 那条只能保住焦点，写 `value` 本身会把选区收成光标（全选的 30 变成 `[2,2]`），所以 `step()` 里补 `focus()+select()` —— 点箭头/滚轮之后数字仍整段选中，接着打字就是替换。 |
| v2.10.1-rc1 · 同轮（设置页五处图标） | **设置页五处图标**（纯视觉，不动口径）：① 「总览模块」六行在勾选框与文字之间补图标（有新发布的演员=爱心、最新发布=时钟、热门=火焰、即将发布=播放、工作室新发布=四宫格、发现演员=笑脸），勾上取强调色、勾掉取次要色；② 「回看窗口」值按钮的 `›` 箭头换成日历图标（同尺寸 13px，居中排列）；③ 回看窗口弹窗把「最远查询到 …」从输入框下方移到右侧，与输入框同一水平中线（实测中线差 0px）；④ 「入库默认字段」场景按钮加片格图标、演员按钮加头肩头像图标；⑤ 「已忽略管理」按钮加禁止符，路径与主 JS `BAN_SVG`（`.ssd-dp-banbtn`）同源、颜色取 `--sx-re-d`。图标一律 `aria-hidden` + 文字保留，窄屏竖排不受影响。 |
| v2.10.1-rc1 · 同轮（回看窗口改造） | **回看窗口改成「值按钮 + 弹窗确认」**。原来是行内数字框，`change` 一触发就 `dpSetPrefs → resetDataState → pollFollowed(true) → ensureData`，而窗口变大时 `days > catDays` 直接走 `sync_fetch full`（整窗口回源站重取），误触或来回改就会反复打源。改法：行内只留只读值按钮（`30 天 ›` / `不限 ›`），点开弹窗；弹窗内 `text + inputmode=numeric` 输入框（自动聚焦全选；`type=number` 的 `select()` 在 Chrome 不生效且带上下箭头）、下方实时「最远查询到 YYYY-MM-DD」（0 → 全部历史）、一句影响面（改大回源站重取 / 改小只收窄）；Enter 确认、Esc 取消，没点确认一个字都不写（刷新、切 tab 自然还原）。确认后：变大 → 当前视图有数据键则强刷该视图，在设置页则直接 `refreshDiscover({force:true})`，走 `ensureServerScenes` 的 full 分支补历史；变小 → 只重渲染，零查询。**顺带统一工作室判据**：`ensureStudioMirror` 原来 `catDays !== days` 就算不新鲜（改小也 full），改成 `catDays >= days` 算够、只有 `days > catDays` 才 full，incr 轮传 `max(days, catDays)`（否则 py 的 `min()` 会把已覆盖天数改写小，下次改大又白跑 full）。实测（测试站 javstash）：取消 → prefs 不变、零调用；30→60 → `chunk_get` + `sync_fetch full w=60` + `chunk_get`，catalog 30→60 天、块 6→10，最新列表 199→281 部；已有 60 覆盖后再改 60 → 只 `sync_fetch incr`；60→30 → 零调用、列表回 199 部；改小后开工作室 tab 只 `chunk_get` 复用（studios catalog 60 天仍新鲜），改大时工作室随总览 `ensureStudioMirror` 扩到 60 天 / 10 块。 |
| v2.10.0（2026-12-12，已发布，tag `stashDiscover-v2.10.0`） | **主刷新不再整份重下镜像块**。① 实测发现点一次主刷新会下发 8 次调用，末尾两次是 keys=全部块的 `chunk_get`：`readSyncScenes` 把 `force` 透传给 `SSD.sync.refresh`，落到 pull 的 `needFull = force || !local`，于是每次刷新都把整份镜像从服务端重下一遍。改法：pull 的整份重下改由 `opts.full` 决定（`force` 语义退场），主刷新与日常打开都不传，只有「本机一块没有的首建」和设置页「重建本源镜像」传 `{full:true}`。改后主刷新只剩 catalog `chunk_get` ×2 + `sync_fetch incr` ×2，`reused:true`、0 块下载；`refresh(host,{full:true})` 仍整份下发（重建路径不变）。② **窗口标记漏洞**：`_ingest` 无条件把传入 `windowDays` 写进 catalog，incr 轮也写 —— 谁用更大窗口跑一次 incr 就把 `catalog.windowDays` 抬高，而块里并没有那段历史，前端「`days > catDays` 才整份重取」的自愈判据从此永久失效。改成 `mode != "full"` 时 `window = min(旧值, 传入值)`。实测踩点：javstash catalog 记 30 天、块只到 `11-23`；补一次 full 后覆盖回到 `11-13` 起 472 条。③ **页头改成显示镜像真实生成时间**：`pull()` 把 `catalog.generatedAt`（秒）换成 `catAt()` 毫秒返回，`buildResult` 带出 `mirrorAt`，`_dp.dataAt[k]` 记「这一集的镜像时间」、`_dp.displayAt` 只取 `latest` 的镜像时间（不取各集最大值 —— 热门榜/工作室没有镜像、刚落地就会把「刚刚更新」顶上来，等于又变回「本页什么时候打开的」），页头相对时间与悬停提示都读它（提示文案改成「镜像生成 HH:MM」）。实测：镜像 15:21:31、15:24 重载页面显示「2 分钟前更新 / 镜像生成 15:21:31」，此前一律是「刚刚更新」。④ **关注视图不再闪「加载中…」**：`ssd:ignore-changed` 原来无条件 `_dp.d={}` + `ensureData`，整页打回骨架；改成用 `buildResult` 新增的 `raw{scenes,ownedKeys}` 在本地重跑管线（零请求、同帧完成，没有 raw 的集才补取）。另给 `renderFollow` 加「上一份 latest 顶着用」（`_dp.lastLatest`），避免任何清空瞬间把已经画出来的演员组换成「加载中…」。实测（`?view=follow` 启动 + 手动派发事件）：`加载中 → 演员组4` 一次到位，组数不再 4→0→4。⑤ **打开发现页零查询 + 页头改回「元数据更新时间」**（用户 2026-12-12 定稿）：页面打开只做一次 catalog 指纹核对（`chunk_get` 不带 keys），没变就只读缓存渲染；「本机 10 分钟」闸门退场（它让刷新页面触发 `sync_fetch`，页头因此从“2 分钟前”跳到“刚刚更新”，换浏览器时本机时间恒为 0 更是每次都查），改成 catalog `generatedAt` 超 **12 小时**才让 py 补一轮、补完只拉变化块。页头时间 = `max(latest 镜像时间, 角标轮询观察到的 catalog 时间)`，不再回退“本页落地时间”；悬停提示改「元数据更新 HH:MM」；热门榜/累计热度（换浏览器会重取）不参与。角标轮询 rev 变化时也改成按 hash 只拉变化块（复用已取到的 catalog），并把该时间写进 `poll.v1.genAt`。实测：镜像新鲜时重载只有 1 次 `chunk_get`、0 条 `sync_fetch`，页头停在镜像时间；把 catalog 改到 13 小时前再打开 → 一次 `sync_fetch incr`（written 1）+ 页头跟着前进；主刷新 6 次调用里 0 块下载。⑥ **页头报错文案同口径**：静默失败那句「N 小时前快照 · 更新失败」原来按本页落地时间算年龄，现在改成镜像/元数据时间（没有镜像的热门榜才退回落地时间）；还没有元数据时间时不再输出「· +3」这种开头空一截的文案。既然打开页面已经只读缓存，`renderFollow` 的「上一份 latest 顶着用」兜底也一并删掉（缓存本身就是那份数据）。 |
| v2.10.0-rc4（2026-12-12，Pre-release，tag `stashDiscover-v2.10.0-rc4`） | ① **设置页「本地镜像」整改**：从独立卡片并入「通用」、紧跟「查询源」；统计文字改用 `.ssd-dp-mirrorinfo`（padding 归零 + 等宽数字 + `align-items:center`），与右侧按钮同一水平线（实测中线差 0px）；按钮改名「重建本源镜像」并加 `.ssd-dp-dangerhint`（平时中性实心、hover / 键盘聚焦整块转红）；点击走二次确认弹窗（照「初始化插件」那套，确认键 `solid danger`）；副标题按口径纠正为「清浏览器 / 换设备 = 把服务端那份整份读回本地（不查源站）」，弹窗只保留「清本地镜像 + 服务端回源站重取」。② **rc 发版机制定稿为「同 id」**：包内身份一个字不改（yml 文件名 / `name` / `PLUGIN_ID` / 路由 / `NAV_ID`），索引里另起 `stashDiscover-RC` 条目，于是 rc 与正式版共用设置与 `plugin-data`；代价是必须先卸正式版（同 id 两目录只加载一个，正式版字典序在前）。 |
| v2.10.0-rc3（2026-12-12，Pre-release，tag `stashDiscover-v2.10.0-rc3`） | 增量模式的三项硬约束补齐。① **单块超 2MB 通用自动切分**（所有源同一口径）：`2026-W50` → `2026-W50#1210`（天）→ `sha1(sceneId)%4` 四桶 `2026-W50#1210-2` → 仍超就照写并在 catalog 记 `oversized`；预告块同规则（`preview#1224`）。增量语义随之改为「以周为单位重建」——周内任何一块变了就整周重算，不做块内合并。② **离线 / 源站故障闸门**：`isOffline()`（`navigator.onLine === false`）时一律不发 `chunk_get` / `sync_fetch`，只读本机块；源站故障回读镜像标 `fromCache:"stale"` 且不清缓存；`doRefresh` / `syncRebuild` 离线直接拒绝（否则 `clearHost` 会清掉唯一能看的数据）。③ **主刷新改为「只补新增」**：`refreshAll` 去掉两处 `clearHost`，只留 12h 场景缓存族失效 + 内存 memo 失效 + 图片负缓存；`force` 才真去 pull（绕开 10 分钟节流）；`syncRebuild` 在 perf full 之后补一次 `studios` full（原来清了 studios 却只补 perf，等于白清）。④ 实测：主刷新 RPC 只有 `sync_fetch:incr` + `sync_fetch:incr/studios`（无 full、无 clearHost），连点第二次块数不变；`syncRebuild` 为 `sync_fetch:full` + `sync_fetch:full/studios`；落盘最大块 TPDB studios `2026-W50` 601 KB，全在 2MB 线下；三套测试（`test_sync_chunks.py` / `test_sync_fetch.py` / `test_sync_js.mjs`）全 PASS。 |
| v2.10.0-rc2（2026-12-12，Pre-release，tag `stashDiscover-v2.10.0-rc2`） | ① **工作室维度镜像**（`studios` scope）：以工作室为单位落盘（不是把库内演员的该工作室场景并到一处——那是「按收藏的工作室筛一遍」的错误读法，工作室 tab 的意义是查这一个工作室在窗口期内发了什么），每库只留最近 **400** 条并在 catalog 记 `truncated`。② **TPDB 走 REST 落盘**：TPDB 没有 GQL，改由 py 直连 `api.theporndb.net` 取数后落盘，前端 TPDB 订阅改「服务端优先」，实测切到 TPDB 后工作室 368 条读镜像、前端 0 次源站查询。③ 单块体积、chunk 命名与增量语义沿用 rc1。 |
| v2.10.0-rc1（2026-12-12，Pre-release，tag `stashDiscover-v2.10.0-rc1`） | 「增量模式」第一版：**服务端权威镜像 + 客户端全量镜像**。① py 新增 `sync_fetch` / `sync_incr` / `sync_full` / `chunk_get` / `sync_put`，唯一落盘入口 `sync_put`，落 `plugin-data/stashDiscover/sync/<host>/{catalog.json, chunk-*.json}`；块按 **ISO 周**（周一起）切。② 前端新增 `sync.js` 镜像层：浏览器 IDB 只做全量镜像，清浏览器缓存后按 catalog 逐块 `chunk_get` 回填（实测不发源站查询）。③ 最新页、关注页角标轮询改读镜像；设置页留「重建本源缓存」（唯一会 `clearHost` 的入口）。④ 被否掉的方案记一笔：`manifest` 不写 hash（那是 Stash 侧安装快照）、不用 assets 路由传数据、不做「前 5 页 + 轻索引」、客户端 IDB 不当权威。 |
| v2.10.0（增量，已并入 v2.10.0 发布） | ① **工作室详情底部「已达上限 400」**：`catalog` 的 `truncated` 由 py 写入（`is_tpdb and truncated`，每次 `_ingest` 重建 catalog 故会自然消失），前端 `ensureStudioMirror` 取 `capped` → `getStudioData` → `buildStudio` 的 `studioTruncated` → `renderStudioFilter` 末尾一行 `.ssd-dp-capnote`；TPDB 源实测「ManyVids · 355」详情页页尾可见。② **rc 发版口径定稿为「主索引里另起 `<插件>-RC` 独立条目，包内身份不改」**（无插件运行时代码变化）：`plugins/main/index.yml` 里 rc 追加 `- id: stashDiscover-RC`，正式版条目与 README 一字不动；打包与正式版完全一样（中途试过的包身份改名已删）—— 插件 id 取 yml 文件名，所以 rc 与正式版同 id、共用设置与 `plugin-data`，**装 rc 前必须先卸正式版**（同 id 只加载一个，正式版字典序在前）；收敛时正式版 release 只升正式版条目、-RC 条目长期保留（2026-12-12 用户改口径）。此前三版做法（覆盖同 id、另开 rc 专用源、包身份改名 `<插件>-RC`）均已作废并清理。③ **设置页「本地镜像」整改**：从独立卡片并入「通用」、紧跟在「查询源」下面；统计文字改成 `.ssd-dp-mirrorinfo`（内边距归零 + `align-items:center`，与右侧按钮同一条水平线，实测中线差 0px）；按钮改名「重建本源镜像」并加 `.ssd-dp-dangerhint`（平时中性实心、hover / 键盘聚焦整块转红），点击走二次确认弹窗（照「初始化插件」那套，确认按钮 `solid danger`）；副标题与弹窗文案按口径纠正并简化 —— 清浏览器 / 换设备 = 把服务端那份整份读回本地（不查源站），「重建才回源站重取」这句只留在弹窗里。 |
| v2.9.36（弹窗 tag、TPDB 首屏口径、分页口径 200/500/20、角标增量轮询） | ① **白主题弹窗 tag 白底白字**：`.ssd-pill` 的三条硬编码（`rgba(233,236,239,.14)` 底 / `rgba(233,236,239,.28)` 边 / `#f1f3f5` 字）换成 `color-mix(in srgb, var(--ssd-modal-text) 12%, transparent)` / `var(--ssd-modal-border)` / `var(--ssd-modal-text)`；实测浅色（`--sx-tx #1C2127`）下对比度 **1.07 → 10.23**，深色取值与原配色等价。演员名 pill 走性别配色，不动。② **TPDB 首屏看门狗分档**：`BOOT_WATCH_TPDB_MS = 180000`，`bootWatchMs()` 按 `popSourceIsTPDB()`（try 包裹，首帧 prefs 未就绪也不抛）在 TPDB 与其它源之间选档。**顺带修掉一处漏改**：第一版只把文案换成 `bootWatchMs()`、`setTimeout` 仍传 `BOOT_WATCH_MS`，会在第 60 秒报「用了 180 秒还没完成」；改成装表时算一次 `var wms` 复用。③ **刷新闸同源同病**：`armRefreshWatch` 的 `REFRESH_WATCH_MS = 75000` 也是固定值，TPDB 下整轮刷新会在数据到达前被判死，加 `refreshWatchMs()`（TPDB 共用 180s 档）。④ **文案分口径**：新增 `SSD.tpdbProgress()`（`{busy, done}`，`tpdbResolveIds` 每波累计），看门狗到点时分「解析演员 N 位用了 X 秒还没完成」与「数据源 X 秒内没有响应」两种，英文同步——把「本地排队」和「源站不响应」分开说；`done` 在 `busy === 1`（新一轮）时归零，不再跨轮累加（实测 26 → 39 才发现）。⑤ **真机实测（测试站真有 TPDB key，此前误判为没有）**：冷启动 23 请求（`/scenes` 8 + `/sites` 4 + `/performers` 11）、解析 13 位、首屏 **28.0 s**、id 缓存 0 → 12 条；热刷新 12 个 `/scenes`、0 解析、首屏 **12.0 s**。首屏成本 ≈ 请求数 × 0.9 s（gate 硬下限），解析只在首次付；「超时后刷新不是重头开始」——解析结果即时落 `ssd.tpdb.intIds`，重头的是 `/scenes`（无批次断点续传）。⑥ **REST 批量解析实证不可行**：`/openapi.json` 里 `/performers` 无 uuid/ids 参数，`?uuid[]=`/`?ids[]=` 被忽略，`/scenes?performers[<uuid>]=x` 返回 `total=0`（不等于基线 10000 ⇒ 键被认、uuid 匹配不到）。**本轮不提高取数速度**：TPDB 走 REST（`api.theporndb.net`），uuid→整数 id 只有单条 `/performers/{uuid}`，N×0.9s 是 API 硬约束，唯一省钱办法是缓存，而跨设备缓存按用户口径不做单源特例。页头常驻「i/N」未做。⑦ **TPDB 重复请求清零**（同日第二次实测）：一次刷新里 10 个唯一 URL 发了 17 次，多出的 7 次全在 gate 排队白等 900ms。两个来源：`doRefresh` 每次都调 `tpdbPerPageReset()`，本轮第一批必用 100 白打一发 422 再学回 25（4 个工作室 ≈3.6s）；以及「最新」与「热门」在 TPDB 下本就是同一条 `/scenes?...&orderBy=recently_created`，四个工作室的 page 1/2 也被「最新发布」与「工作室新发布」各跑一遍。改法：删 `tpdbPerPageReset()`（不再有「立即重探」入口，源放宽靠 6h TTL、源收紧靠第一条 100 的 422 自愈），`tpdbGet` 加「本轮刷新内 path → Promise 备忘」（成功的留到下一轮、失败当场删，重试路径不读），`refreshAll` 开头 `tpdbMemoReset()`。只做「同时在途」合并不生效——两个数据集先后跑，实测仍是 17/10。改后 14 次请求 / 14 唯一 / 零重复 / 14.0 s；GQL 源不动（`serverSortField()` 让热门走 `POPULARITY`、最新走 `DATE`，本就不是同一查询）。⑧ **「按批续查」核对（用户纠正后重查）**：批级续查**早就有了**（`discover.js:515-608`，2026-12-02）——演员按 100（GQL）/ 400（TPDB）分批、3 宽并发，每批成功写 `_batchStore`（内存 / 10 分钟 / 60 条，键含具体演员 id），任一批失败整体返回 `null` 但已完成批留在暂存，重试只补失败批、进度从「已就位 N/M 批」起算，点刷新走源缓存 purge 里 `batchStoreClear`。**没有的是页级续传**：一批内部要翻多页（TPDB 上限 6、GQL 20），任一页失败整批重来。TPDB 下损失更小（400 人一批最多 6 页 ≈5.4s）。解析层（uuid→整数 id）在批内仍逐人串行，靠 `ssd.tpdb.intIds` 吃跨轮缓存。⑨ **分页口径复核（代码未改）**：`BOX_PAGE_SIZE=1000` / `STUDIO_PAGE_SIZE=100` / `BOX_MAX_PAGES=50` / `TAB_MAX_PAGES=50` 全部保持原值，只把「够不够」用真实 key 量了一遍。**源站接受度**：stashdb 与 javstash 都认 `per_page=1000`（`count=119` 回 119、`count=986` 回 986、javstash 全站 90 天 6553 条一页回满 1000）；TPDB `per_page` 50/100 均 **HTTP 422**，硬上限 25。**成本**：100 位高产演员 / 90 天 986 条带全字段 = **3.06 MB / 3.2 s**（只取 count 1.4 s），单页体积是唯一实质风险（慢网下逼近 35s 档）。**余量**：演员批 50 × 1000 = 5 万条，是实测最坏（100 位高活演员 90 天 974 条）的 50 倍；工作室管线的 `count` 是**全部收藏工作室之和**（10 / 20 / 30 个 × 365 天 = 1276 / 2783 / 3685），100/页 × 50 = 5000 条装得下最坏值，最多 37 页。**演员批不放大到 1000**：1000 个 uuid 的 `INCLUDES` 可执行（仅 count 2.2 s，count=3408），但单页 3 MB、失败粒度 ×10、3 并发已打满。数据与推导写进 `spec.md` §4 / §12.7。测试站回退后刷新回归：三条请求 `per_page` = 100（趋势榜）/ 100（工作室）/ 1000（演员批），16 场景 / 16 演员，零报错。避免两处口径漂移。⑩ **分页口径落地（2026-12-11）**：`PERFORMER_BATCH 100→200`、`BOX_PAGE_SIZE 1000→500`、`BOX_MAX_PAGES 50→20`、`STUDIO_PAGE_SIZE 100→500`；工作室管线由「一次塞全部收藏工作室」改为 **200/批 + 3 宽并发 + 合并按场景 id 去重**（`studios INCLUDES` 每页都会重发整份列表，800 个 = 33.7KB/页 → 200 个 8.6KB/页）；新增 `batchConcurrency(total)`：批数 > 20 时并发 3→2（按批数判，不按演员数）。角标轮询：关注演员 > 100 分 100/批（TPDB 400），`poll.v1` 扩成 `{lastAt, watermark, fullAt, scenes[]}` 只查 `date > watermark` 的增量（预告不进水位），`scenes` 存窗口内最小镜像保证角标是「窗口内绝对未读」而不是「本批增量」，7 天 / 无水位 / `recentDays=0` 回落全窗口对账，整页已知即早停，失败仍不写状态。测试站实测：刷新三请求 `per_page=500/500/100`、工作室 4 个 1 批 count 14 回 14、演员批 13 位 count 5 回 5；轮询三态实测（首次全窗口 `date=2026-11-11` → 增量 `date=watermark` → 水位改旧回落 → `fullAt` 改 8 天前回落全窗口）全部符合预期。 |
| v2.9.35（2026-12-10，已发布） | 忽略记录「本地只存 id 集」+ 配额各 1 万 + 管理页服务端分块。①**本地落盘换 v3**（`SSD:dp:ignore.v3`）：只存 id（`{v:3,rev,trimmed,eps:{"<endpoint>":{s:[sceneId],p:[stashId]}}}`），1 万 + 1 万实测 780,150 B ≈ 整份记录（5.5 MB）的 1/7；删掉 `IGNORE_MIRROR_CHARS` / `SSD:ign:mirrorFull` / `ignoreMirror` / `ignoreTrim` 整套镜像预算——本地不再放记录，配额占用与条数上限脱钩。v2/v1 只读兼容，首次开页迁成 v3 并删旧键。②**配额各 3000 → 各 10000**（前后端同口径）。淘汰只在服务端做（按 `at` 最旧），被淘汰的键放进 merge 响应的 `droppedKeys` 回传，前端照着从 id 集删掉；本地没有 `at` 排不出新旧，此前「本地 trim」的逻辑随之取消。③**管理页改服务端分块**：`meta_query` 一块 96 行（对 24/48/96 三档页大小都整除 ⇒ 块内翻页零请求），三态（loading / 失败带重试 / total 0 空态），搜索改服务端做（`ign_norm` = NFKC + 去分隔符 + 小写），`tab` 上的命中数用 `total`。原来管理页是零请求直读本地镜像快照，本地只剩 id 之后必须回服务端取字段。④**所有整表写按字节切批**（`IGN_BATCH_BYTES = 300000`）：同时修掉 `ignorePersistNow` 拿 `pendingCount > 5000` 当「这是导入」代理信号、转 `putAll` 整包写（不带 del）的缺陷——配额 1 万时「恢复全部」正好 10000 条会掉进这条分支，body 变成另一类全部记录（约 2.4MB）必 413。改后 `putAll` 只由迁移路径显式调用。⑤**导出改异步**：本地只剩 id，导出回服务端拉一次整份再生成 v1 JSON（toast「正在生成导出文件…」）；导入失败不再整批回滚，如实回 `added` + `partial` + `batches`。⑥**删 `SSD.dpIgnore.backfillPerformers`** 与 `ssd:ign-enriched` 事件：管理页不再用本地记录，补字段的调用方已不存在。⑦**修 v2→v3 迁移丢名单**（本轮实测发现）：`ignParseLocal` 的 v2 分支与 `ignMigrate` 都按 `eps.scenes` 取值，而 v2 的实际层级是 `eps → endpoint → 类型`，读到的是 `undefined` ⇒ 升级会把整份旧名单读成空。新增 `ignFlatGrouped` 按真实层级摊平，实测 v2 三条（2 场景 + 1 演员）迁移后 v3 正确、旧键已删、服务端为空时走 `meta_put` 推上去（rev 1，`trimmed` 7 保留）。⑧实测（测试站 CDP，1 万 + 1 万实测数据）：开页只发 1 次 `meta_query limit=0`（131 B / 341 ms，只读文件头；减掉同页 `meta_get prefs` 的插件进程固定开销后净成本 3.6 ms）；管理页 96 行 29.7 KB / 371 ms；`idsOnly` 780 KB / 413 ms；24/页连翻 4 页零请求、第 5 页 1 次请求；`aika` 与全角 `ＡＩＫＡ` 都命中 3,016 条；恢复全部 1 万切 3 批（300/300/214 KB）1,537 ms 无 413；导入 6,000 条切 6 批 2,259 ms；导出 1 次 `meta_get`（1.66 MB）387 ms；满额再忽略 1 条 `dropped=1` 且本地同步减 1；手改服务端 rev 模拟另一台设备后单条忽略自动 stale → adopt → 重放成功（对用户无感）。⑨**开页 rev 校验改读文件头**（同日补做）：`meta_save` 的写入顺序固定，`rev` 永远是第一个键，只问版本号时读 96 字节即可，不再解析整份 5.5 MB；净解析成本 64.3 → 3.6 ms，余下全是插件进程固定开销。连带校验文件尾是 `}`——只读头会把「头部完整、后面截断」的半截文件当成有效，返回一个可疑 rev 而非回退，绕开「坏文件当空、从空重建」的保护（实测复现后修）。`limit=0` 的响应新增 `peek: true`，`trimmed` / `total` 回 0（该路径只保证 rev，两个调用方都只读 rev）。 |
| v2.9.34（发布版，2026-12-10） | 容量口径 + 弹窗链接 + 热度默认值。①**弹窗链接全列**：原按「标签」去重会把同站不同详情页（DMM 的 `mono/dvd` 与 `digital/videoa`）并成一个入口，改成按 URL 全等去重（trim + 去尾斜杠 + 小写），标签仍 `site.name` → 域名兜底，撞标签补「第一处差异」起最多两段（末两段实测无区分度，返工）；路径全同则用 query 区分。缓存投影同时存站点名（`urls` 每条 `{url,sn}`，`hydrateCacheEntry` 还原），修掉「缓存命中显示 r18.dev、网络命中显示 R18.dev」，`CACHE_FMT` 不升。②**累计热度范围**默认 `all` → `30`（`POP_DEFAULT_RANGE`），删掉 `POP_RANGE_KEYS` 里的空键。③**缓存容量**：`CACHE_BUDGET_CHARS` 8M → 14M（按实测最肥 TPDB 1,653 字符 × 8000 ≈ 13.2M 定），`CACHE_SCENES_CAP` 仍 8000；实测刷新后 `seen == scenes`、单条字符 javstash 1,364 / TPDB newScenes 1,414 / trending 1,653 / stashdb 866，gzip 340–711 B，三源各 8000 条约 15MB < 32MB 总量线。④**忽略名单容量**：条数上限**保持各 3000**，与 v2.9.33 完全一致——期间试过的各 1 万、各 2500 都只落在工作区，从未发版，对用户既不收紧也不放宽、无需迁移。这次定稿的是上限与本地镜像的比例，按不变量「`IGNORE_MAX_PER_KIND × 单条字符 ≤ IGNORE_MIRROR_CHARS`」定稿（3000×~250 ≈ 1.5M ≤ 1.6M），镜像永远完整、flag 恒 `"1"`、开页零拉取。⑤**忽略写入改增量**：整包 `meta_put`（满额 1MB 级，反代默认 1MB body 会 413）改成 `meta_merge` 增量合并（单条 387 字符 / 403 字节），服务端读旧文件合并、按 3000/kind 淘汰最旧、`trimmed` 累加；stale 时以服务器为准重放本批；`ignQueue` 串行化并发写（两个「恢复全部」同点必有一条 stale 的实测复现）；localStorage 镜像只存最近一段并带 `SSD:ign:mirrorFull` 标记，标记非 `"1"` 时首屏必拉服务器。⑥修三处自身引入的缺陷：镜像不完整时 5 分钟节流会跳过去服务器拉取、`ssd:ignore-changed` 的 `reload()` 会用半份镜像覆盖刚 adopt 的全量内存、主键写失败仍把 flag 写 `"1"`（会让下次开页跳过服务器、老记录「复活」）。⑦`META_MAX_BYTES` 4MB → 8MB。实测：单条忽略 403 字节、满额 3000 条 709,640 B、第 3001 条 `dropped=1`、镜像 1,216,269 字符 flag `"1"`、串行回归无 stale、探针清理后 `count=0/0` |
| v2.9.33（发布版，2026-12-10） | 源列表归配置面 + 修切源竞态。①删 `renderSettings` 开头的重复 `ensureSourceList()`（`render()` 里 `syncSourceSelect` 已经调过）。②`refreshAll` 重置 `_srcListTries` 并按当前配置重读一次源列表（Stash 里加/删 box 后刷新即生效；与 `resolveBase` 共用 `getStashBoxes` 在途请求，不多发）。③删掉取数结果回吐源列表（`buildResult` 的 `boxes` 字段 + 两处 `_dp.boxes = r.boxes`）：latest 不再"告诉"插件当前源，源列表只由 `ensureSourceList`/`refreshAll` 从配置面写。④工具栏下拉回显也改 `resolveSource`，与设置面板完全同链。⑤两处下拉切源改 `ensureData(keys, true)`：不带 force 时 `ensureData` 见 `_dp.loading` 直接 return 且不换 seq，旧源那一轮照常落地，下拉被弹回旧源而 prefs 已是新源（改前实测复现；改后三次竞态实测均停在所选源，含手动刷新过程中切源） |
| v2.9.32（发布版，2026-12-10） | 发现页的「源」不再跟着取数走。① **设置面板源下拉**删掉 `latest.source` 那一档，只按 `resolveSource`（prefs → yml `preferredBox` → `boxes[0]`）回显：取数未回/失败时也能显示用户选过的源，缓存里旧快照的源也不会盖掉刚选的源。② **工具栏源下拉**同口径（`latest.source` → `prefs.source` 兜底），`boxes` 为空时直接调 `ensureSourceList()` 补一次（复用 `getStashBoxes` 在途请求/缓存，正常不多发），并加进 `render()` 每帧同步——此前它只在页面初建和 latest 到达时更新，切源/切视图会停在旧源，源列表没拿到时工具栏压根没有切源入口。实测：设置页切源后立刻切回总览，工具栏即时为新源、统计栏仍是 `—`，4s 后 `62 场景 / 9 演员 / 源 TPDB`；反向同样即时。spec §5.1 那句「骨架期统计栏与源下拉不渲染」同步改成事实（统计栏自 2026-12-09 起骨架期就写 `— + 源名`） |
| v2.1.0 | 发现页 P0–P8：导航入口与路由、演员/热门/工作室三条数据管线、总览 6 模块与钻取、关注轮询与导航角标、设置页、工作室 tab |
| v2.5.4 | Jackett 结果从「读 Stash 日志」改为 `runPluginOperation` 同步返回；上限 50 → 200，错误直接回传 |
| v2.5.5 | TPDB 总览改批量请求（`performers[整数_id]`）、uuid→整数 id 永久缓存、坏 id 跳过而非整批失败 |
| v2.6.18 | 未读角标随后台轮询刷新；已读按回看窗口过期；关注页展开定位 |
| v2.6.19 | 共同出演上限 96 与分页；热门榜忽略后补位不重排；忽略快照长列表 +N；“显示上限”改名 |
| v2.6.20 | 设置页下拉改自定义浮层（贴边、上翻、键盘导航） |
| v2.6.21 | 计数文案与模块副标题窄屏不折行 |
| v2.7.0 | 共同出演计数按场景去重；窗口设置作用域文案 |
| v2.7.1 | Motrix 下载器（桌面 aria2 / Server Web RPC 双协议）；Whisparr v3 推送；五按钮 3+2 分列；连接测试三态 |
| v2.7.2 | Whisparr 质量档案改为显式选择，删除按 Unknown 自动挑；设置页隐藏筛选栏 |
| v2.7.3–v2.7.11 | 清理死代码与旧迁移；加载失败可重试；浮窗对齐；热门演员弹窗缓存；翻页条吸底；超时分级与偶发重试 |
| v2.8.0 | 测试面板重做；总览骨架占位与模块就地刷新；tab 分页判据与本地快照拆键 |
| v2.8.1 | 排序字段与方向可选；窗口下推源端；每页个数随快照保留 |
| v2.8.2 | 刷新不跳顶、刷新过程可见（进度/结果/降暗） |
| v2.8.3 | 工作室角标左下档；长名两行截断；时长冒号字距 |
| v2.8.4 | 修复隐藏工作室角标失效；设置页 Whisparr 标题闪烁 |
| v2.8.5 | 忽略按钮提示不再指向关闭后进不去的已忽略管理页 |
| v2.8.6 | 番号判重改为可选开关（当前版本） |
| v2.8.9 | qBittorrent 5.2+ API 密钥与密码同栏（`qbt_` 前缀识别，密钥被拒时提示需 5.2+）；测试面板标注认证方式；测试弹窗加 1 分钟看门狗；下载器设置文案与 SceneBackfill 统一 |
| v2.8.10 | 找资源取词顺序改为番号 → 片商+演员 → 日期+演员 → 标题（issue #2 的 K5，只取一位演员、女性优先，日期按种子写法 `26 11 04`）；Best match 认场景日期（前后放宽一天）；详情页 tab 分页后回到列表顶部（K8）；qB 推送带分类、自检核对分类存在（U3）；`preferredBox` 描述注明只作用于演员与工作室详情页 |
| v2.8.11 | 详情页 tab 增加按热度排序（K2，`POPULARITY` 原样下发；源不认这个枚举时记下、整表按日期重来并提示一次，菜单不再列出）；Torznab `<error>` 解析（根节点与 `<channel>` 两种位置），Jackett 搜索失败与连接测试都显示错误码与原因（code 120 不再是一片空）；没有源编号的本地场景按标题判定已在库中（K7，标题归一化全等 + 时长差 ≤60s，只在详情页 tab 生效）。**回归修复（2.8.9 → 2.8.11 全量回归）**：缺标签提示跟随界面语言（F1）；场景/演员/忽略记录弹窗补 `role=dialog` 与关闭按钮 `aria-label`（F2）；源站不可达时计数改成 `—` 并写明原因、状态行不再与「updated just now」并列、Latest/Upcoming 不再把「取不到」写成「没有新片」（F3–F5）；坏缓存与坏偏好自动清理（F6/F7）；偏好写失败提示一次（O1）；TPDB 下「网站上新」补悬停说明（O3）；发现页日历卡表头与月下拉边线跟随主题（O4） |
| v2.9.0 | 发布版：v2.8.11 未单独发布，本版一并发布（详情页发现 tab 热度排序、Jackett `error` 原因透出、无源编号场景按标题判在库）+ 2.8.9→2.8.11 全量回归修复（F1–F7 / O1 / O3 / O4，逐条复测）；O1 偏好写失败会话内提示一次，O3 TPDB「网站上新」补悬停说明，O4 日历卡表头与月下拉边线跟随主题 |
| v2.9.0（增量，未发版） | 性别偏好：5 个 SVG 按钮控制可见性与入库演员范围，缓存按偏好分桶、不符偏好的演员不进查询输入；列表字段补 `gender` / `director` / `production_date` 并删掉逐条详情请求；缓存三处硬伤（键版本与格式版本混用、旧版清扫误删用户数据、投影丢 gender）+ 复核四处（性别覆盖判据、`production_date`、未知 fmt、`linked` 旧快照无 gender）；入库预览 UI 四轮整改（三卡重排、必填勾选框自绘提亮、名字与源编号拆行、源站链接主网址名去重全列）；场景详情链接回退域名缩写。**已并入 v2.9.1** |
| v2.9.3（补丁版） | 入库预览的「演员」「标签」两行加悬停名单：已有 / 新建各是谁，演员被性别偏好剪掉的另起一段（`skippedNames` 新传）；超 12 个截断并注明总数；顺带修掉一段说「discover.js 给作用域写 token」的过期注释 |
| v2.9.3（增量，未发版） | 主题取色两条（commit 632346c，只动 `stashDiscover.js`，不发版，版本号仍 2.9.3）。**① `sample()` 补淡色块兜底**：`.btn-primary` **原始**底色（`over()` 之前）alpha 落在 (0, .6) 即判为淡色块，按 `--accent` → `--accent-rgb` 拼出的 `rgb()` → `--accent-bright` → `--accent-ink` → 按钮 border-color → 按钮 color 依次取第一个「alpha > .5 且 chroma `(max-min)/255` ≥ .15 且对页底 ≥ 1.8」的，全不中才退回按钮底色 over 卡片面；优先级顺序仍是 反相纸片 → 淡色块 → accentC → 按钮底色。**这是兜底加固，不是修「Refract 掉灰」**：旧代码本来就 `cs(b)`（body）读 `--accent`，Refract 五套改动前就已经是 #EC4899 / #3B82F6 / #A855F7 / #22C55E / #EAB308，`acc` 数值改前=改后；`#786b72` 那种退化是 SceneBackfill 旧实现的事，别记到这边。`--accent` 与 `--accent-rgb` 必须是**两个独立候选**（先算 `accentC` 再塞进数组会让两者塌成一个）。令牌改从探针读（探针在 body 内，继承链等价，不是修 bug），但必须在 `box.remove()` **之前**取出。**② `derive()` 的面板底（ui）**：面比页底亮过 1.35 就直接吃页底，否则才进 1.04–3 的 `mix(bg, tx, .07)` 护栏——必须写成 `if / else if`；字面串行执行会让 `contrast = 1.00 < 1.04` 再 mix 一次，永远得不到 #202B33。连带：Stash 默认主题 `--sx-acc` 由 #3991C8 变 #137CBD（ui 回到页底后 `fit(acc, [ui], 3)` 不再被迫提亮），属修复 ② 的连带结果，不是取色口径漂移。**不动**：`acc-tx` 白字优先、`acc-l`（`mix(acc,#fff,.25)` 再 fit 4.5）、`acc-d` / `acc-d2` 与 `fit` 的 3:1 目标、`bg2` / `ui2` / `ui3` 混色。**验收基线（改后）**：默认 acc #137CBD · ui #202B33 · acc-tx #FFFFFF；Sticky Blue balls / Blindfold / Extra virgin / Red light #ECEDEE · #ECEDED · #ECEDED · #EDECEC，ui #171E29 · #1B1B1D · #111E1A · #1D1012，acc-tx #080D13 · #0B0B0C · #040D0A · #0C0405（四套与改前逐位一致）；Refract pink/blue/purple/green/yellow acc #EC4899 · #3B82F6 · #A855F7 · #22C55E · #EAB308，ui 全 #1F1F1F，acc-tx 前三 #FFFFFF、绿黄 #0A0A0A。**复现坑（2026-11-30 复核过一遍，Stash v0.32.0 / 9e9ad972）**：9222 新标签页会跳 `/login`（先跑 `devtools\stash_dev.py --keep login`）；**变量传 Map 是通的**——`mutation($m:BoolMap!){setPluginsEnabled(enabledMap:$m)}` 传 `{refract:false}` 直接生效，`configurePlugin(plugin_id, input:$i)` 传对象同样生效；真正会 422 的是两种字面量写法：① `configurePlugin` 的 `input` 是 `Map` **标量**，写 inline 对象字面量会 parse fail；② `setPluginsEnabled` 的 `enabledMap` 是 `BoolMap`，inline 键必须是 GraphQL Name，带 `-` 的插件 id（如 `external-player-launcher`）写不进去，加引号反而 `Expected Name, found String`——要批量开关就用变量 + 完整 map，inline 只适合纯字母数字 id。另：默认主题的「面 vs 页底」实测 **1.352:1**，只比 1.35 高 0.002，判据是贴着阈值过的，换主题色一丁点就可能翻到下面去（ui 退回 `mix(bg,tx,.07)`、acc 跟着回到 #3991C8），写断言时按浮点 ≥1.35 比。Refract 换色别走配置（会被 localStorage / 多标签顶回），直接切 `body.classList` 的 `refract-*` 再等 ~1.2s；每档新开标签 + 禁缓存 + `ignoreCache` reload，改 JS 后要 Copy-Item 到 `E:\stashAPP\plugins\k6cc\stashDiscover\` 再 `reloadPlugins`（只 reload 不会重取样式）。**红线**：入库预览与场景弹窗里有成人封面，只读 DOM / 计算样式做数值验证，绝不截图或读取该区域。 |
| v2.9.3（增量，未发版 · 元数据与缓存） | ① **共享元数据落盘**（论坛 #63 的 Follow 跨设备诉求）：关注 / 忽略 / 性别偏好 / 已读四份分文件写 `plugin-data/stashDiscover/meta-<name>.json`，各带 `rev`，临时文件 + `fsync` + `os.replace` 原子替换；前端服务器优先、失败当场报错，不做重试 / 离线队列 / 定时批量写；`SSD.dpMeta` 放主 JS（原生场景页的忽略按钮也要用）。② **场景缓存迁 IndexedDB + gzip**：32MB 封顶按最旧淘汰，localStorage 旧键首次启动整批迁移，IDB 不可用回退 localStorage，8 个读点 / 5 个写点异步化。③ **已读失败口径**：整批作废（内存与本地镜像都撤），只弹一次带原因的提示（超时 / 文件被占用 / 无写权限），只有点「重试」才重发，离开页面即丢弃、不补传。踩到三个真坑：迁移并发必须共用同一 Promise（否则抢在迁移前查库 → 假 miss）；`idbPut` 成功信号要用 `{value}` 包一层（db 为 null 时也报成功，写入被静默吞掉）；节流同步只判时间不看 rev 会让忽略写带 rev 0 撞 stale。实测：冷启动命中 8–16ms / 97 部；gzip 643K 字符 → 336KB；失败 / 重试 / 不补发三条都验过；演员页 tab「查看已忽略」开关仍可用。 |
| v2.9.4（发布版，2026-12-01） | 把上一轮「增量，未发版」的元数据与缓存一起发出去：① 关注 / 忽略 / 性别偏好 / 已读四份元数据写 `plugin-data/stashDiscover/meta-<name>.json`（跨设备同步、`rev` 冲突合并）；② 场景缓存搬进 IndexedDB + gzip（32MB 封顶、12h fresh / 7d stale、旧 localStorage 键首次启动整批迁移、IDB 不可用回退）；③ 已读提交失败整批作废、只弹一次带原因的提示、只有点「重试」才重发。发版前跑了 27 次全量回归 + 28 支补充探针，0 功能回归；4 支首跑失败均为探针自身过期（tab 中文文案、已忽略页缺 `?view=ignored`、文件早删），已修并复跑通过。回归报告 `docs/dev/stashdiscover/regress-2026-12-01.md` |
| v2.9.2（补丁版） | 场景卡片「标签／演员」悬停浮窗跟随主题：面板底色 / 描边 / 文字 / 投影取 `--sx-ui` / `--sx-ui3` / `--sx-tx` / `--sx-float`，徽章取 `--sx-ui2` + `--sx-tx1b`，徽章仍 84×20；三处 `!important` 抵掉 Sticky 等主题对 `.popover.hover-popover-content` 自带的 `background: var(--surface-solid) !important` |
| v2.9.1（补丁版） | 主题 token 生产者搬进主模块挂 `:root`（弹窗强调色不再停在兜底橙）；flexoki 分支补 `acc-d` / `acc-l`，关注组头「详情」不再是蓝底黄字；hover / 按下色 12 处换 token；必填勾选框改自绘外壳 `.ssd-cbx`，三态截图 MD5 一致；弹窗关闭钮三处换成居中 SVG 叉、仅场景详情那颗 `opacity .7`；去掉点「加入库」时的「准备中…」文案闪动；CSS 清 70 处多余回退、修 4 处 token 笔误（`--sx-err` / `--sx-yel` / `--sx-warn-tx` / `--sx-text2`）、静态兜底块对齐、旧注释与死函数清理 |

## 主要能力（均已完成）

- 发现页 6 模块 + 4 钻取；单源查询；IndexedDB SWR 缓存（12h fresh / 7d stale，gzip、32MB 上限、旧 localStorage 缓存自动迁移）；按源分键。
- 演员页 / 工作室页「发现」tab（多源合并）。
- 关注系统：独立轻量订阅、6h 轮询、导航角标、已读记录、按回看窗口过期、一键全部已读。
- 忽略与批量：场景/演员忽略、管理页搜索与恢复、导出、多选忽略/入库。
- 入库弹窗：场景/演员字段可勾选，演员按 ids → 主名 → 别名 → 新建 关联，只补同源 id。
- 资源搜索：Jackett 同步通道；推 qBittorrent / Motrix；Whisparr v3 加片（stashdb 场景）。
- 429 限流退避：按源 `Retry-After` 退避、最多 2 次重试、45s 预算、自适应节流（首屏零开销）。
- TPDB 适配：REST 批量、id 双层解析与缓存、封面回退链与负缓存。
- 子路径部署：所有内部 URL 走 `appUrl()`（`<base href>`）。
- 性别偏好（v2.9.0 增量）：设置页 5 个 SVG 按钮（近期热门 / 累计热门 / 共同出演 / 热门演员榜 / 工作室场景）同时决定「看不看得见」与「入库写哪些演员」。未知性别放行（TPDB 89% 的演员没有性别，按未知丢弃等于把演员全丢）；发现页与「缺失场景」快速入库都过滤；演员页「发现」tab 豁免（该演员本身不在偏好里时整 tab 不过滤，否则进去必是空列表）。

## 仍未完成 / 搁置

| 项 | 状态 |
|---|---|
| 429 部分结果保留（原计划 E 段） | **不做**（2026-11-25 定）：部分结果没有查看价值。网络问题该做的是恢复后重试，不是保留半截结果；重试方向未实施 |
| 发现页下载状态回显（第一层） | 未实施，设计见 `download-status.md`；用户未提不主动翻出 |
| 缓存孤儿清扫后的占用复核（原 T3） | **已复核**（2026-11-25）：清扫生效，占用由当前版本缓存构成，见「实测记录」 |
| 忽略管理页 3000 条 + 搜索渲染耗时（原 T4） | **已实测**（2026-11-25）：24/96 卡均 11ms、搜索约 10ms → 不做虚拟滚动 |
| 骨架与真实卡 21–22px 高差 | **不修**：标题存在一行 / 两行两种情况，给文案区定高只是把跳变挪到另一种标题上，换来的固定高度会浪费行距 |
| Jackett 标题搜索命中过泛 | K5 之后标题退到最后一档（有番号时只当备选）；实测见「实测记录」，继续观察 |
| Whisparr `/queue` 进度、多实例 | 明确暂不做 |

## 实测记录（2026-11-25）

网络节点恢复后补测。测试在 `/performers/43`（AIKA，源上 393 部）与发现页上做，数据均事后清理。

| 项 | 方法 | 结果 |
|---|---|---|
| 孤儿缓存清扫（T3） | 写入 `newScenes.v2` / `trending.v1` / `studios.v1` 三个假键后重载发现页 | 三个键全部被删；`ignore.v1` / `follow.v1` / `linked.v1` 保留。清扫后 21 键 864 KB，全是 v3 当前缓存（javstash newScenes 617 KB、studios 128 KB），无孤儿残留 |
| 忽略管理页 3000 条（T4） | 注入 3000 条快照记录，点「已忽略管理」 | 渲染 24 卡 11ms、切 96 卡 11ms（DOM 553 节点）；搜索「IGN TEST SCENE 0001」159ms（含 150ms 防抖，纯处理约 10ms），命中 1 条且 tab 计数正确。**不做虚拟滚动** |
| Jackett 取词三档 | 直接调 `runPluginOperation` 的 search | `ABF-325` 10 条 / 5.4s，全部同片；`Moodyz 高橋しょう子` 38 条 / 40.4s，含其他片商；`总集篇 BEST 4時間` 0 条 / 40.4s。**番号档正常；片商+演员档在 Jackett 上打满 40s 且结果泛**，继续观察 |
| 热度排序（K2） | tab 内切「热度」并翻页 | 菜单出现第 5 项「热度」；切换后顺序由日期序变热度序，无 toast、无报错；翻到第 2 页 toggle 仍是「热度」（共 47 部 / 2 页） |
| K7 标题判定 | 调 `SSD.isSceneOwned` 走各分支 | 标题同等 + 源有/无时长 → true；时长差 10s → true；差 700s → false；标题不同 → false；标点/大小写归一化 → true |
| K7 真实命中 | 本地 24 条场景里挑「演员有 stashdb id、本地缺 stashdb id」的 | 6 条可比，标题全等命中 **0**：本地标题多为翻译后的中文（`ABF-325 米卡诗果汁…`），源是原名。K7 只在标题原本就一致时生效 |
| tab 卡在「正在扫描源…」 | 节点恢复后重开 `/performers/6` | 正常加载（StashDB 47 部 / 2 页）；此前卡住未再复现，判为节点不通时请求挂到超时 |

**「429 部分结果保留」是什么**：发现页批量请求（`discover.js` 的并发批）里只要有一批返回 null，整轮结果作废；429 重试耗尽时，已经成功的那几批也跟着白费。E 段计划是保留成功批 + 标 `partial` + 复用现有「部分源失败」提示条。**已定为不做**：半截结果看不到全貌，反而容易当成「源上就这些」；真要改网络问题，方向是断线/限流恢复后自动重试（未实施）。

## 实测记录（2026-11-29，性别偏好三条分支 + 缓存体积）

数据源切到 StashDB（本地挂 stashdb 的演员 16 位：13 FEMALE + 3 MALE），验完已切回 JAVStash，偏好与窗口未改动。

| 项 | 方法 | 结果 |
|---|---|---|
| D16 不符演员不查询 | 清 `stashdb.org:newScenes` 与 `linked` 缓存 → 同页注入 `fetch` hook → 点刷新 → 读发往 `stashdb.org/graphql` 的 `queryScenes` 请求体 | `performers.value` 只有 **13** 个 id；3 位 MALE（Genjin Moribayashi / Jun Odagiri / Kensuke Samejima）已从输入里摘掉，与「localhost 16 位减 3 位已知不符」一致 |
| T8 入库预览剪枝 | 直接调 `SSD.planSceneImport`，吃源站真实场景：`28912`（2024-11-26，Seigo Hashimoto/MALE + Anna Anjo/FEMALE） | `skippedGender: 1`、`planLen: 1`、`linked: 1`、`genderFilterOn: true` —— 场景保留、MALE 被剪、FEMALE 按 stash_id 关联到本地档 |
| T8 二次确认（多演员） | 同上，场景 `FSDSS-957`（Hina Yui/F + 3 位 MALE） | 作为发现页条目：`skippedGender: 3`、`planLen: 1`（只剩 Hina Yui） |
| D15 演员页豁免 | `/performers/8`（Jun Odagiri，MALE，不在默认偏好里）打开「发现」tab 后调同一函数 | `genderFilterOn: **false**`、`skippedGender: 0`、`planLen: 4` —— 整 tab 不吃性别过滤。同一场景加 `_dp` 标记再算：`true / 3 / 1`，两个上下文结果相反，正是设计口径 |
| 缓存体积 / 压缩 | `_probe_compress.js` + `_probe_cache_cost.js` | 457 场景 647,125 字符（UTF-8 909,209 字节）；列式 −13%、gzip −62.8% 字节、gzip+base64 −30.4% 字符；4000 场景 gzip 落 IndexedDB 约 2.96 MB。写入多 20ms、读取多 4ms。详见 `gender-pref-plan.md` T1d |

`planSceneImport` 的返回字段是 `perf.skippedGender`（不是 `skipped`）、演员计划在 `perf.plan`，探针别取错。

## UI 收尾（2026-11-29 晚，仍未发版）

| 项 | 改了什么 | 实测 |
|---|---|---|
| 移动端标签面板底部被截 | `place()` 新增两项：① `safeAreaBottom()` 用隐藏探针量 `env(safe-area-inset-bottom)`（原来 `getComputedStyle` 读出来是原始 token，`parseFloat` 得 NaN，一直按 0 算）；② 量出 Stash 移动端底部导航（`nav.navbar`，fixed、z-index 1030、高 49）并从可用高度扣掉，再按实测 rect 做一次二次收口。`.ssd-tagf-list` 补 `min-height: 0`（flex 子项默认 `min-height:auto` 拒绝收缩，会把底部按钮挤出面板） | 390×420：修前面板底 412 落在导航条（371 起）后面，「清除」被遮 29px；修后翻到上方 10–187，`清除` 26px 完整。390×844 / 1400×900 均不重叠、无横向溢出 |
| 入库字段弹窗「关联处理」说明 | 提示行改 `ssd-dp-sethint sep`（同「只影响发现页和演员弹层…」那套）：上方补一条淡分隔线、行高 1.32；卡内覆写 `padding: 7px 0 2px` | 计算值 `border-top 1px`、`line-height 15.84px`（12×1.32）、与最后一行下拉间距 9px |

## 整理与清理（2026-11-29，无功能变化）

按 `AGENTS.md` 的发版前清理要求做了一轮：文档合并归档、经验沉淀、临时文件与旧注释清理。

| 项 | 做了什么 |
|---|---|
| docs 根 | 新增 `docs/README.md`：四类目录用途、当前活跃入口、口径约定（冲突时 dev 现行口径 > archive） |
| dev 瘦身 | `download-status.md`（未实施设计）与 `回归测试提示词-2.8.11.md` 移入 archive，dev 从 5 份减到 3 份 |
| archive 合并 | `回归报告-2.8.11.md` + `回归发现-2.8.11.md` → `回归-2.8.11-全程.md`（94 行，原两份删除） |
| archive 移出 | `K1-K4-audit.md` 与 `stash-config-backup-20261127-1003.yml`（含 api_key）移到仓库外备份，不留在库里 |
| gitignore | 加 `docs/**/*.mp4`、`docs/forum/theshark-*/`：论坛用户复现素材包约 GB 级，防误提交 |
| 注释 | `place()` 安全区那段、两处「忽略/动作按钮」注释里的旧做法叙述改写成现行口径；CSS 481–720 段固定列数那条改成「不要固定列数」的约束说明 |
| 死代码扫描 | CSS 类 423 个、JS 无字面量引用 13 个全部是拼接生成；函数定义 810（去重 778）里 3 个疑似未调用经核全是 IIFE 命名；自定义属性 35 个零引用 0 个 —— **无死代码** |
| 临时文件 | `E:\Temp` 下 35 个 `_probe_*` / `_prep_*` / `_shot_*` / 扫描脚本删除；仓库无 `__pycache__` / `.orig` / `.bak` / `.tmp` |

## 多选态改造（2026-11-29，方案 A，未发版）

起因：多选态整条工具栏被替换成多选栏，搜索框跟着没了 —— 一旦搜到不在当前页的条目就没有入口登记；底部翻页在多选态还留着。

| 项 | 改了什么 | 实测 |
|---|---|---|
| 桌面：搜索框常驻 | `.ssd-dp-toolbar.is-selecting` 的 `justify-content` 由 center 改 `flex-start`；搜索框保留 `flex: 0 1 240px; min-width: 120px`；`.ssd-dp-selbar` 改 `flex: 1 1 auto` 吃掉中间；`.ssd-dp-more` 桌面 `display:none`（工具仍摊平在右）；排序/数据源/每页/卡片大小照旧收掉 | 1400×900：bar 1327×48，search x40 w240、标签按钮 x288、selbar x330 w1015、视图切换 x1276 同在 y168 一行 |
| 移动端：整行不动 | ≤560px 下「搜索框 + 标签按钮 + 更多工具」保持一行（搜索框 `flex:1 1 auto; min-width:0`、`.ssd-dp-more` 恢复 `inline-flex`），多选栏 `order:9` 落到该行下方；其余工具仍在「更多」面板里，`.is-open` 时面板内控件可点（隐藏规则加了 `:not(.is-open)` 前置） | 390×844：bar h88（修前 130，「更多」被 240 宽搜索框挤到第二行），search x32 w227 / 标签 x267 / 更多 x309 同在 y190，selbar y233 第二行 |
| 多选栏悬浮保持 | 未改：`.ssd-dp-toolbar.is-selecting` 仍 `position:sticky`、z-index 90；移动端 `--ssd-stick-top:0`、桌面 49px（避开 Stash fixed 顶栏 48.75px） | 计算值 `sticky / 0px / 90`（390）与 `sticky / 49px / 90`（1400） |
| 底部翻页 | 新增 `.ssd-dp-page.is-selecting .ssd-dp-pagerow{display:none}`，补上发现页多选态漏隐藏（顶部 `.ssd-dp-headrow-pager` 原本就在被隐藏的 headrow 里） | 两个宽度下 `headrow display:none`、`pagerTopVisible:false`、`pagerow display:none` |
| 搜索不分页 | `renderDrill`/`renderPerformers`：`searching` 时 `totalPages=1`、`start=0`、`pageItems=all`；命中超 192 时截断并在网格下方给一句「命中 N 部，此处只列前 192 部，请细化关键词」 | 搜「a」→ 95 卡、`.ssd-dp-pagerow`/`.ssd-dp-headrow-pager` DOM 数 0，无截断提示（95<192） |
| 多选上限 96 → 192 | `SEL_MAX=192`：`selToggle` 已满时 `selToastOverflow(0,1)` 后 return；`selAllPage` 在 `!allOn && keep+page > 192` 时**整次失败**并 `selToastOverflow(keep.length, page.length)`，不做部分全选 | 见下「上限验证」 |
| 计数补「列表外」 | `syncSelBar` 先取一次 `pageSelItems()`，`onList`/`offList` 分别统计；有跨列表选中项时显示「· 其中 N 项不在列表里」，否则维持「· 本页 N 项」 | 全选 24 → 搜「e」（71 卡全保留勾选）→ 「已选 95 · 其中 24 项不在列表里」；再搜「u」→「其中 70 项」 |

**上限验证**：本机「最新」视图只有 95 部（`共 95 部`），真实 192 不可达 —— 这本身是预期的安全边界。为验分支，临时把 `SEL_MAX` 调小到 20 后复跑，验完恢复 192 并重新部署：

- 点选到 20 再点第 21 张 → `最多选 20 项，请先取消一些再继续`，卡片未勾选、计数仍 20（`selToggle` 分支）
- 本页 24 张点全选 → 同一句提示，计数 `已选 0`（`selAllPage` 整次失败，无部分全选）
- 先点 1 张（不在后续列表里）再搜「u」点全选 → `已选 1 项，再加 20 项会超过上限 20，请先取消一些`（带 `keepN` 的文案分支）

**探针坑**：搜索后卡片是新对象，`wasSel == cards` 时点全选走的是「取消本页全选」而不是累加 —— 想靠「多个关键词反复全选」把选择集推高会一直停在首批词命中的量（本机首个词「a」95 已覆盖 e/o/1/2/0/i/u/n/s/t/r 的全部命中，计数一直是 95）。

### 多选态二次调整（同日，用户三条）

| 项 | 改了什么 | 实测 |
|---|---|---|
| 桌面整组居中 | 多选态 `justify-content` 从 `flex-start` 改 `center`，`.ssd-dp-selbar` 从 `flex:1 1 auto` 改 `flex:0 1 auto`（按内容宽，不抢剩余空间）。搜索框不再贴在行首，而是跟标签按钮、多选栏连成一组居中；视图切换仍绝对定位右侧 | 1400×900：组中心 692 = bar 中心 692；search x371 w240、标签 x619、selbar x662 w352、视图切换 x1276 |
| 移动端工具全部收进「更多」 | 本来就全在 `.ssd-dp-tools` 里（多选态 `display:none`），这轮只补置灰规则：排序/每页/数据源/卡片大小 `opacity:.4 + pointer-events:none`，JS 另外把 `sort`/`perPage`/`srcSel`/`csize` 置 `disabled`（防 Tab 键改值） | 390×844 点开「更多」：两个 select `disabled:true`、srcwrap/csize `opacity 0.4 / pe none`，selbtn 与 viewtoggle `pe auto` |
| 进多选自动收起「更多」 | `syncChrome` 多选分支原来只在宽屏 `setToolsOpen(false)`，改成窄屏也收（否则一进多选先看到半排置灰控件） | 进多选前把「更多」点开，进多选后 `isOpen:false`、bar 88 |
| 多选按钮兼作开关 | `selBtn` 点击改 `if (_dp.sel.on) exitSel(); else enterSel();`；多选态挂 `.on` + `aria-pressed=true`、title 换「退出多选（Esc）」，配色同多选栏 ×/全选 的按下态 | 面板里 selBtn `class="ssd-dp-selbtn on"`、`aria-pressed:true`；点它 → `is-selecting:false`、排序下拉恢复可用 |
| 网格/列表在多选态可切 | 无需改：切模式只重建渲染，选中集按 key 保留 | 多选 2 项 → 切列表：`rowsSel 2`、计数仍「已选 2」、面板自动收起；切回网格 `cardsSel 2` |

**「一进多选整行像放大了一点」（同日，用户观察）**：不是缩放 —— `zoom:1`、`transform:none`、字号 13px 与常态一致、搜索框与标签按钮高度也一分不差。真正的原因是窄屏多选那条媒体查询把内边距写成 `padding: 6px 8px`（常态是 `6px 10px`），可用宽多 4px → 搜索框 223.3→227.3、标签与「更多」各外移 2px，看着像撑开了。改回 `6px 10px` 后两态完全重合：390 屏 search x33.7 w223.3 / 标签 x265 w34 / 更多 x307 w34（与常态逐项相等），360 屏同样（search w193.3），第一行都没换行。

**多选控件高度 32 → 34**（同日，用户定「一起拉到 34」）：量过常态那一排 —— 搜索框 34.8、标签按钮 34、排序/每页/数据源下拉 34.1、多选入口 34、网格/列表 33、卡片大小滑块 16（轨道本身），而 `.ssd-dp-selicon` / `.ssd-dp-selact` 写死 32，缩在一排 34 里矮一截。改成 `34px`（图标按钮宽也一并 34，保持正方形）。复测：桌面 selbar 355.7×34、× / 全选 34×34、关注/忽略/入库 50.3×34，bar 仍 48.2（高度由搜索框 34.8 决定，没被按钮顶高）；移动 selbar 307.3×34、第二行 34，bar 88.2→90.2。网格/列表的 33 是原生 `.view-toggle` 口径，不动。

## 输入框清空按钮（2026-11-29）

| 项 | 改了什么 | 实测 |
|---|---|---|
| 发现页搜索框 | 原生 `::-webkit-search-cancel-button` 只在聚焦/悬停时出现、失焦就消失（用户反馈「删掉按钮会隐藏」），直接 `-webkit-appearance:none` 关掉，换成自己的 `.ssd-clear-x`：22px 圆底 + 12px ×，窄屏 24 + 13px（手指点）；**只要框里有字就一直挂着**，不跟焦点走。点击时先 `clearTimeout(debounceT)`（否则 250ms 后旧值写回）、`_dp.search=""`、`_dp.page=1`、`render()`、焦点回框 | 1400×900：空态 `display:none`；输入后 22×22、底色 rgb(77,91,102)、距输入框右边 5px；`blur()` + 点 body 后仍 `display:flex`；点击后 value 空、按钮隐藏、卡片回到 24、`activeElement` 是输入框 |
| 结构改动 | 搜索框外面包了 `.ssd-dp-searchwrap`（`position:relative` + flex），原来挂在 `.grow` 上的 flex 尺寸（280 / min 180 / max 280）移到 wrapper，input 改 `width:100%` + `padding:0 32px 0 12px` 给按钮让位；多选态与收起态的选择器同步从 `> input[type=search]` 改成 `> .ssd-dp-searchwrap` | 布局零漂移：桌面 wrap 280、标签 x601.7、多选态 groupCenter 692 = barCenter 692；移动 390 常态 wrap 223.3 / 标签 265 / 更多 307，多选态 wrap 仍 223.3、selbar 307.3 |
| 标签面板输入框 | 那个框是 `type=text`，浏览器本来就不给原生叉（用户反馈「输入内容后右侧没有清空按钮」）。同样用 `.ssd-clear-x`，包 `.ssd-tagf-qwrap`；清空后 `ui.q=""`、`ui.caret=0`、`paintList(true)`、焦点回框 | 两尺寸：空态隐藏；输入后 22（桌面）/24（移动）、距边 5/4；失焦仍显示；点击后 value 空、列表 5 行回到 137 行、`activeElement` 是输入框 |
| 踩到的坑 | `.ssd-dp-toolbar .ssd-tagf-dp .ssd-tagf-q { height:30px; padding:0 10px }` 特异性 0,3,0 压过 `.ssd-tagf-q`，右内边距一直是 10（文字会钻到按钮底下）；那条 `height:30` 其实也一直被 `min-height:34` 顶回 34。两处一起改成 `34px / 0 32px 0 10px`，窄屏 34 的那条**必须写在这条之后**（同特异性，靠顺序赢） | 桌面 padRight 32、移动 34，两处都量过 |

## 演员发现 tab 与 Refract 主题对齐（2026-11-29）

主题判定一律走 `body.stash-liquid-glass` 前缀，我们这边只做「不被它误判、缺的补回来」。

| 项 | 改了什么 | 实测 |
|---|---|---|
| 标签面板分区 | 输入框/开关 → 标签列表 → 源站标签 → 底部提示，三处各加一条 `border-top: 1px rgba(127,127,127,.26)` + `padding-top: 6px`（`.ssd-tagf-list` / `.ssd-tagf-remote` / `.ssd-tagf-foot`）。线跟着面板内容宽走，比通栏色块轻，深浅主题都读得出 | 面板高 437；list / foot 的 borderTop 1px、paddingTop 6；`.ssd-tagf-remote:empty` 仍是 `display:none`（不画空线） |
| 「每页个数」「近 N 天」的双三角 | Stash 靠 select 的 `background-image`（`viewBox 0 0 4.95 10` 的双三角、位置 `calc(100% - 2px) 50%`、尺寸 auto）画箭头；Refract 对工具栏控件写了 `background: var(--glass-bg) !important`，**简写会连图一起重置** —— 于是「每页个数」只剩 21px 右内边距、发行时间那颗什么都没了。用同一份 SVG、同一个位置和尺寸补回来，`padding-right` 分开写（每页个数 `.75rem` 照原生；发行时间 26px，英文要放 `Past 180 days`） | 主题下：pageSize `bgImage=原生SVG` / `bgPos=calc(100% - 2px) 50%` / pad 10.5；rangeSel padRight 26、w106；无主题时逐项与改动前相同（bgPos 本来就这值） |
| 「自某日起…」整组圆角 | 原来用 `--ssd-radius`（6px），比同排原生按钮的 `.25rem`（实测 3.5px）圆一档。改成 `var(--radius-sm, .25rem)`：无主题走原生 3.5，主题下吃它的 12，与旁边按钮一致；组内仍只留外圈 | 无主题 open `3.5 0 0 3.5` / cal `0 3.5 3.5 0`；主题下 open `12 0 0 12` / cal `0 12 12 0` |
| 圆角改不动的原因（坑） | Refract 用 `:has(> svg:only-child)` 认「纯图标按钮」，认出来就四角一律 12px `!important`。我们的 ▾ 和日历按钮只有一个 svg，正好命中，CSS 里提到 (0,4,1) 也压不住（那条是 (0,6,2)）。解法不是加权重，而是**别被认成图标按钮**：图标外面套一层 `.ssd-range-ico` span，回到普通 `.btn-secondary` 规则（(0,3,1)）就压得住了 | 套 span 后 `matches(':has(> svg:only-child)')` 为 false，computed 变 `12px 0px 0px 12px` |
| 日期被截断 | 日期框写死 94px，是按 4px 内边距算的；主题把工具栏 `.form-control` 的内边距换成 `.75rem`（左右各 10.5，`!important`），内容区只剩 73px，而十位日期要 ~72px，正好卡在线上。加宽到 104px，两种内边距都放得下 | 主题下 w104 / scrollW 82 / `clipped:false`；无主题 w104 / scrollW 95 / 同样不截断 |
| 日历里点别处不折叠 | 月/年下拉是挂在日历卡内部的，`calDocOff` 原来「点卡片内部一律 return」，所以点日历空白处列表一直挂着。改成：落在卡内但不在下拉里就 `closeCalMenu()`；标题本身除外（pointerdown 先于 click，先收会让紧接着的 click 又打开一次，表现为点了没反应） | 开月份列表 → 点日名行：`menuAfterBlank:false`；再点月份标题：仍能开（`true`）；点某一天：列表收起且日历关闭 |

### 第二轮（同日，用户四条）

| 项 | 改了什么 | 实测 |
|---|---|---|
| 底部提示文案 | 「点击切换：必须有/排除/取消」→「点击标签切换」（`Tap a tag to cycle`）。三种状态的行首标记和行底色已经说明一切，图例占半行没必要 | `hint.textContent` = 点击标签切换 |
| 「清除」显隐不再改底高 | 原来 `clearBtn.hidden = !tfActive(...)`，隐藏后底部那条立刻矮一截。改成 `clearBtn.style.visibility`，按钮仍占位（`[hidden]{display:none}` 那条随之删掉，成了死样式） | 空规则 / 有规则 / 清空三态 foot 高恒为 37.46，`clearVis` 分别是 hidden / visible / hidden |
| 工具栏高度拉齐 | ① 我们给 `.ssd-tab-refresh` 写的 `min-height:33px` 把主题的 `height:2.2rem` 顶住了，主题下只有它 33、其余 31 —— 删掉 min-height，交给主题。② 主题对「每页个数」`.page-size-selector select` 和排序组 `.sort-by-select .btn.btn-secondary` 各自写了 `height:30px !important`，比其它按钮矮 0.8px；桌面（`min-width:901px`）用更高特异性把它们抬回 `2.2rem`，窄屏不动（那边主题本来就放大成 40/44 的触屏尺寸） | 主题下整排 `unique = [30.79]`（10 个控件全同高）；窄屏 800 排序组仍 44；无主题仍是原生 33/33.5 |
| 两颗 select 统一成原生双三角 | 要的是 Stash 原生那颗双三角，不是主题的替身 v（用户 2026-11-29 第二轮澄清）。三处一起改：① `page-size-selector select` 重新按原生四项补 background（同一张 `viewBox 0 0 4.95 10` 的 SVG、`calc(100% - 2px) 50%`、size auto）；② 主题 `.page-size-selector::after` 那个 9×9 小 v 用 `content:none` 关掉，免得「双三角 + v」叠着；③ 我们原来给 `.page-size-selector` 撑了 `min-width:74px`，主题 select 只有 64，替身箭头按容器右缘 `.45rem` 算就落到按钮外头 —— 主题下把 min-width 收成 0，容器跟 select 同宽。整组规则都挂在 `body.stash-liquid-glass` 下，无主题一条不生效 | 主题：page `w=64`、`bgImage=原生SVG`、`bgPos=calc(100% - 2px) 50%`、hostW 64、`::after content=none`；range `w=102.5` 同样双三角；两颗 hover 时图都在。无主题：page `w=74`、pad `5.25 10.5`，与改动前逐项相同 |
| 「近 N 天」箭头悬停消失/滑回 | 主题的 `:hover { background: var(--glass-bg-strong) !important }` 是**简写**，连 background-image 一起重置；同时 `transition: background` 让背景位置从 `0% 0%` 过渡回原位，看着像从左侧滑回来。补 `:hover` / `:focus` 一份 background-image/position/size，并把 `transition-property` 收窄成 `background-color, border-color, color, box-shadow` | 悬停时 `bgImage` 仍在、`bgPos=calc(100% - 2px) 50%`；移开同样不变；`transitionProperty` = 上述四项 |
| 发现页主色认成灰 | `suiteTheme().sample()` 只从 `.btn.btn-primary` 取 backgroundColor，Refract 那颗是 `--accent-tint`（`rgba(249,115,22,.12)`）叠在玻璃底上，采样出来发灰，`derive` 判定太暗就退回橙色系兜底，整体配色跟着失真。改成优先读 `--accent` / `--accent-rgb`（Refract 定义在 `:root`/`body`，默认 `#f97316`，另有 `refract-blue` 等色板类覆盖），取不到才退回按钮底色；Flexoki 分支（`--fx-bg`/`--fx-acc`）不变 | Refract 默认橙：`--accent #f97316` → `--sx-acc #F97316`；切到 `refract-blue` 色板：`--accent #3b82f6` → `--sx-acc #3B82F6`（跟主题走） |

## 回到「原生优先」：撤掉所有主题特判 + 两处偶发 bug（2026-11-30）

用户定调：发现 tab 的目标是 1:1 还原原生，**能用原生元素名的必须用原生**，只有原生没有的（刷新按钮、日期范围）才自己画；不同用户装不同主题，**主题对得上最好，对不上就不管**，不为某个主题写规则。

| 项 | 改了什么 | 实测 |
|---|---|---|
| 撤掉箭头补丁 | 上两轮为 Refract 写的四条全删：两颗 select 的 `background-image` 四项 + hover/focus 版、`.page-size-selector::after { content:none }` 的屏蔽、`transition-property` 收窄。箭头重回「原生 select 自带」—— 主题清掉就清掉（它对原生页面的 select 做的是同一件事） | 无主题：page `w=74 / bg=has-img / bgPos=calc(100% - 2px) 50% / padR=10.5`，range `w=104.5 / has-img / padR=26`；Refract：page `bg=none` + 主题自己的 `::after` 9px v、`hostW=64`（v 落在按钮内），range `bg=none` 无箭头 |
| 撤掉高度抬升 | 那条 `@media (min-width:901px)` 把「每页个数」「排序组」从主题的 30px !important 抬回 2.2rem，也是主题特判，删掉。刷新按钮只写 `height:33px`（无 `min-height`），主题下自然被 `.btn-secondary` 的 2.2rem 接管 | 无主题 33/33.5；Refract page 30、range/refresh 30.79（与原生筛选栏一致） |
| 容器宽度归位 | `min-width:74px` 从 `.page-size-selector` 移到里面的 `select` 上。主题若把 select 定成 64，容器跟着变 64，两者始终同宽 —— 这就是上一轮「箭头跑到按钮外」的根，现在不靠主题特判也能对齐 | Refract `hostW=64` = select `w=64`；无主题 `hostW=74` = `w=74` |
| 「发现」tab 进编辑页后消失 | 根因是 observer 用了 **debounce**：每次 mutation 都 `clearTimeout` 重排 200ms，而详情页 mutation 极密（卡片图、悬停预览、时间刷新，实测 400ms 内 6~7 次），那 200ms 永远等不到安静期 → tab 被 React 冲掉后再也不补，只能靠点别的 tab 触发 `onUrlChange` 兜住。改成 throttle（已排过就不再重排） | 实验：手动 `remove()` 掉 `.ssd-tab`，改前 2s 仍是 0；改后 300ms 内回到 1 |
| 注入时容器空窗 | `ensureTabInjected()` 原来先删旧 tab、再查 `.tab-content`，拿不到就把新建的也删了 —— 编辑页返回那一下 React 常是「tab 条先挂、tab-content 后挂」，正好踩中。改成先拿容器再动 DOM，拿不到就 `scheduleTabRetry()`（400/800/1200ms 各一次），旧的 tab 不动 | 实验：摘掉 `.tab-content` 1.4s，期间 tab 保持 0（不误建也不误删）；塞回后 400ms 内重建为 1 |
| 编辑页不再当详情页 | `isPerformerPage()` 收窄，排除 `/performers/1/edit` 这类子路由（它们没有 tab 条） | `/performers/1/scenes` → true；`/performers/1/edit` → false |
| 首次进 tab 卡片坍缩 | `renderList()` 在 pane 还是 `display:none` 时就调 `layoutCardGrid()`，`grid.clientWidth=0` → `maxUsable=max(120,-30)=120` → `cols=1` → 卡片 110px；`activateTab()` 显示后没人再排。两处补：`layoutCardGrid()` 里 `clientWidth < 200` 直接跳过（不写死宽度），`activateTab()` 显示后 `requestAnimationFrame` + 160ms 各补排一次 | 正常路径 `gridW=1325~1331 / cardW=315 / inline 315.25px`，4 列 |

## 按钮配色与计数行回归原生类（2026-11-30，换主题后）

| 点位 | 原写法 | 现写法 | 实测 |
|---|---|---|---|
| 日期组三格（▾ / 日期 / 日历） | 写死 `#394b59` 底色与边框；hover、展开态写死 `#2a3742` / `#25313a` | 三行全删，底色/边框/文字交给原生 `.btn btn-secondary` 与 `.btn-secondary.form-control` | 三格与同排「刷新」按钮同为 rgb(52,51,49)、边 rgb(64,62,60) |
| 标签按钮展开态 / 有规则态 | 写死 `#2a3742` + `filter:none`；另有两条自造 `filter: brightness(1.18)` 提亮 | 状态类从自造的 `on` 改成原生 `active`（`paintBtn` 在 `n || (!dp && ui.open)` 时挂），两条 brightness 删除 | 展开时 rgb(28,27,26) + 黑色边框（原生 `.btn-secondary.active` 自带），收起回 rgb(52,51,49) |
| 「第 N / M 页 · 共 X 个」 | 自建 `.ssd-count-line` + 写死 14px/21px/居中，只有颜色借了 `.text-muted` | 改用原生类组 `filter-container paginationIndex center-text text-muted`，`.ssd-count-line` 只留 margin | 14px/21px、flex 居中（文本中心 692 = 容器中心 692.5）、颜色 text-muted |

结论：同一份插件换不同主题（Refract、用户当前主题、无主题）都不再出现「别人深灰、我们蓝灰」；按下态由 Bootstrap `.active` 决定，主题没定义就跟着常态走，不再自造。

## 发现页主色：不再无条件采信 `--accent`（2026-11-30，sticky 主题）

> **已回退（2026-11-30 晚）**：用户实测 Refract / sticky / 无主题三套取色都对，`--accent` 优先的老逻辑本来就是准的，本节改动撤回，见下一节。保留原文只为记录推理过程。

| 现象 | 根因 | 现做法 | 实测 |
|---|---|---|---|
| 换成 sticky 主题后，发现页主色仍是橘红 `#F97316`，像 Refract 没退 | sticky 自己在 `:root` 里写了 `--accent: #f97316`、`--accent-rgb: 249,115,22`、`--accent-bright: #fb923c`（数值照抄 Refract），但它的 CSS 里 `var(--accent)` 出现 **0 次** —— 是个没人用的变量。它的真实强调色是白底主按钮 + 链接 `#48aff0` | `sample()` 改为：主按钮有彩度（S≥0.18）就用它；主按钮是白/黑/灰（主题不用彩色主按钮）就用 `.link` 颜色；最后才看 `--accent`/`--accent-rgb`，且必须与上面的实际色同色相（±40°）才采信 | sticky：`--sx-acc` `#F97316` → `#48AFF0`，`--sx-bg` `#0D1520` 对上它的 `--bg-0`；无主题仍是 `#137CBD` |

顺带确认：演员卡上的「新作 N」橘色胶囊不跟主色走，是 2026-10-25 定稿的「醒目橙底白字」，保持不动。

## 导航角标被主题拉成横条（2026-11-30，sticky）

| 现象 | 根因 | 修法 | 实测 |
|---|---|---|---|
| sticky 主题下「发现」的数字角标变成一条 65px 长的横杠 | sticky 有 `nav.top-nav .navbar-nav:first-child > * :is(.badge, [class*="badge"]) { right: 0.8rem !important; top: 50% !important; ... }`，我们的 `ssd-nav-badge` 因含 "badge" 被命中；absolute 元素 left:2px 与它补的 right 同时存在 → 盒子按两边撑开 | 角标补 `width: max-content; right: auto`。absolute 下 width 与 left/right 同时存在时 width 优先、right 失效，宽度回到内容宽度 | 15×15（原 65×15）；位置 item(638,18) → badge(644,14)，落在左上角外 25%（sticky 自己加的 translate） |

## 角标定位让位给主题；浅色主题逻辑复核（2026-11-30）

| 事项 | 做法 / 结论 | 实测 |
|---|---|---|
| 导航角标定位 | Stash 原生导航没有角标 → 我们贴左上角（CSS `top:2px; left:2px`）。渲染后读一次 `getComputedStyle(badge).right`，若主题给了值（说明主题自带角标定位规则），就把 inline `left` 清成 `auto`，完全交给主题 | sticky：`left:auto`、`right:0`、`top:50%`，角标落在「发现」右上角（item 638–705，badge x=694）；无主题时 right 为 auto，保持左上 |
| 浅色背景文字色 | 复核 `derive()` 的 dark/light 分支仍在：把 html/body 背景强制刷白后重算 | `--sx-bg #FFFFFF`、`--sx-tx #111111`、`--sx-tx2 #6B7278`、`--sx-acc #3C93CA`（浅色下自动升对比度）、mode=light |

sticky 本身是深色皮肤（`--bg-0: #0d1520`），所以现在发现页是深底浅字，不是回归。

## 角标改类名避开主题的 badge 规则（2026-11-30，取代上一节的让位方案）

上一版「读 computed `right` 决定让位」实测不成立，两个原因都在判据上：

| 问题 | 实测 |
|---|---|
| 自我锁定 | `left:auto` 生效后，`right` 由布局反推成具体值（`-8px`），下一轮 `sync()` 又读到「非 auto」继续保留 `data-themed`，于是永远让位 |
| 样式表摘不掉 | sticky 的 CSS 走 `document.adoptedStyleSheets`，`link[href*=/plugin/sticky/css]` 和含 `nav.top-nav` 的 `style` 一个都摘不到（`removed: []`），关主题后状态无从回退 |

改法：角标类名从 `ssd-nav-badge` 改成 `ssd-navdot`，不再命中主题的 `[class*="badge"]`，位置与字号完全由我们控制，删掉整套 `badgeRef` / `MutationObserver` / `[data-themed]`。CSS 保留 `width:max-content; right:auto` 作第二道保险。

| 实测（sticky） | 值 |
|---|---|
| 尺寸 | 15 × 15 |
| 位置 | `left:2px`、`top:2px`（相对 `.ssd-nav-item` dx=2、dy=2） |
| 字号 / 底色 | `10px`（此前被主题改成 `0.65rem`=9.1px）/ `rgb(209,77,65)` |
| 抹掉主题后 | 与带主题完全一致，无粘滞 |

代价：不再跟随主题的角标位置（主题规则本就是给原生 badge 的图标+数字布局写的，套到纯文字导航上必然错位）。

## 发现页取色回退到 `--accent` 优先（2026-11-30，用户复测后）

`sample()` 整段回退到 `87b6635` 之前的版本：`--accent` / `--accent-rgb` 能解析就用它，取不到才退回主按钮底色；同时撤掉 `.link` 探测与 `sat/hue/near` 那套判断。

| 项 | 结果 |
|---|---|
| 依据 | 用户在 Refract / sticky / 无主题上实测，旧逻辑取强调色都对；`--accent` 是主题作者的显式声明，比我们从按钮反推可靠 |
| sticky 实测 | `--sx-acc #F97316`、`--sx-bg #0D1520`、`--sx-tx #F3F3F4`（与其 `--accent`、`--bg-0` 一致） |
| 参考 | sticky 的 `.btn-primary` 是白底 `rgba(255,255,255,.92)` + 字 `rgb(13,21,32)`，而字色恰等于 `html` 背景色 —— 反相镂空，不是一支独立强调色，无法当 accent 用 |

## 主色改为「反相主按钮优先」，sticky 恢复白色强调（2026-11-30，承接上节）

上一节把 `--accent` 无条件优先，Refract 对、sticky 不对：sticky 的 `--accent` 是作者留的占位值，页面上不出现；它真正的强调语言是主按钮的「白底深字」。

sticky 的那套规则在 `plugins/stickystash/sticky/css/components.css:39`：

```css
.btn-primary:not(:where(.tagger-container, .scrubber-wrapper, nav.top-nav) *) {
    background-color: rgba(255, 255, 255, 0.92);
    border-color: transparent;
    color: var(--bg-0);       /* 字色 = 页面底色，镂空效果 */
    font-weight: 600;
}
```

即底色是被强调的实色（近白），字色只是挖空。`sample()` 因此加一层判定：按钮底色 over 到卡片后若「页面偏暗 + 底色亮（L≥0.62）+ 近乎无彩度（S<0.3）」，认定为主题的反相强调色，直接用它；否则退回 `--accent`，再退按钮底色。

| 主题 | 主按钮 | 判定 | 结果 |
|---|---|---|---|
| sticky | 白 `.92` + 字 `var(--bg-0)` | 反相 ✓ | `--sx-acc #EEF0F1`、`--sx-acc-tx #040D0A`（白底深字）、`--sx-acc-d #BEC0C1` |
| Refract | `var(--accent-tint)` + 字 `var(--accent-bright)` | 半透明橘、不亮 → 走 `--accent` | `#F97316`，与主题一致 |
| 无主题 | Stash 蓝 `#137cbd` | 有彩度不亮 → 无 `--accent`，用按钮底色 | `#137CBD` |

图：`E:\Temp\stashDiscover-sticky-白底强调-工具栏.png`（「卡片」视图按钮为白底黑图标）。

## 表面色采样、开关滑块、导航角标三项收口（2026-11-30）

### 1) 表面色采样改用 `.scene-card.card`

采样盒改成 `.scene-card.card > .card > …`，表面色优先取外壳，透明时才退回内层 `.card`。

起因：sticky 只对 `.scene-card.card` / `.grid-card.card` / `.performer-card.card` 这类复合选择器套 `--card-bg`（`cards.css:20`、`performer-cards.css:18`），裸 `.card` 仍是 Stash 实色。实测：

| 样本 | 背景 |
|---|---|
| `div.card` | `rgb(48,64,77)` = `#30404D` |
| `div.scene-card.card` | `rgba(255,255,255,0.04)` |

取错样本会把 `ui` 抬到 `#30404D`，派生出的 `bg2` 成了 `#1C2B2F`（绿 + 蓝灰的中和色），比页面实际层次亮两三档 —— 这就是「tab 栏 / 工具栏 / 关注分组 / 演员小卡都不像跟随主题」的原因。修正后：

| token | 修正前 | 修正后 |
|---|---|---|
| `--sx-ui` | `#30404D` | `#111E1A` |
| `--sx-bg2`（tab 栏、工具栏） | `#1C2B2F` | `#0C1A15` |
| `--sx-ui2` | `#3F4D59` | `#222E2A` |

顺带修掉一处连带 bug：`surface` 变成半透明后，反相按钮判定里的 `lum(bgRef)` 会按 `rgb(255,255,255)` 算成 1.0，导致 sticky 又退回 `--accent` 橘红。改为 `bgRef = out.bg`、按钮色 over 到「有效表面」上再判定，`--sx-acc` 恢复 `#ECEDED`。

### 2) 开关开启态滑块改 `--sx-acc-tx`

原来用 `--sx-paper`（Flexoki 纸白 `#FFFCF0`），强调色变白后滑块和轨道同色，开关整个糊掉。改后：轨道 `#ECECED` 白、滑块 `#040D0A` 深，实测 `rgb(236,237,237)` / `rgb(4,13,10)`。

### 3) 导航角标走 DOM 双路径

判据换成结构，不再读 computed（上次那套会被自身布局反推污染、关主题后锁死）：

- 导航项 `closest('.sticky-tab')` → `data-nav="tab"`
- `closest('.sticky-more')` → `data-nav="more"`
- 都没有 → 不带该属性，走我们的左上角

`data-nav` 存在时 CSS 放行 `left/right/width: auto`，位置、字号、transform 全交给主题；监听 `nav.top-nav` 的 class/子节点变化 + resize，主题装上/卸下都会重算。元素由 `<span>` 改成 `<b>`，数字放 `data-n` 由 `::after` 渲染：

| 场景 | 结果 |
|---|---|
| 无主题 | 15×15，左上角 `left:2px / top:2px` |
| sticky 桌面（1400） | `right:0` + `translate(25%,-25%)` → 15×15 在图标右上，`(694,14)` 对 item `(638,18)` |
| sticky 平板 / 手机 More 面板 | `top:50%` + `right:.8rem` → 行尾垂直居中，768 实测 `(174,393)` 对 item `(17,381,183,39)` |

必须用 `<b>` 的原因：sticky 手机底栏把 `.btn span` 整段 `clip: rect(0 0 0 0)` 成 1px（`navbar.css:941`，无障碍隐藏文字），`span` 角标会直接消失（改前实测 15×1）。元素不带文字则是为了避开主题算导航页名时「删纯数字 span」的清洗。

## 场景详情弹窗跟随主题（2026-11-30）

`.ssd-modal` 挂在 body 上，不在 `.ssd-dp-page` 的作用域里。CSS 里那份 `--sx-*` 只是首帧兜底（flexoki 值），实测弹窗一直拿 `#282726 / #DA702C`，跟当前主题无关。

改法：`buildModal()` 里调 `syncModalTheme(modal)`，从 `.ssd-dp-page`（退而求其次 `.ssd-nav-item`）读当前 `--sx-*` 内联到弹窗根 —— 内联优先级最高，不受样式表注入顺序影响。CSS 侧：

- `.ssd-modal` 背景 `var(--sx-ui)`、文字 `var(--sx-tx)`
- `--ssd-modal-bg/-border/-text/-muted` 统一指到 `--sx-ui/-ui3/-tx/-tx2`（内部 47 处引用自动跟随）
- `.ssd-modal-close` 去掉写死的 `rgba(20,20,20,.7)` / `#fff` / `rgba(255,255,255,.15)`

sticky（`sticky-theme-redlight`，背景 `rgb(20,6,8)`）实测：

| 部位 | 值 |
|---|---|
| 弹窗底 | `rgb(29,16,18)` = `--sx-ui` |
| 正文 | `rgb(243,243,243)` |
| 关闭钮 | 底 `rgb(47,35,37)`、边 `rgb(70,59,61)` |
| 「加入库」主按钮 | 白底 `rgb(237,236,236)` + 深字 `rgb(12,4,5)`（反相强调色） |

### 教训：测主题前必须先确认当前是哪个主题

这一轮先把 sticky 的 `--fx-bg` 当成「误判成 Flexoki」，改了 `flexokiOn()` 的判据；实际是用户当时真的切到了 Flexoki，判据本来就是对的，改动已回退。以后任何主题适配的实测，先跑一次主题确认（见 `_theme.js` 那套：读 `--fx-bg` / `--card-bg` / html class / 主题 css href），把主题名记在结果里再下结论。

## 场景详情弹窗收口：三档按钮 / 关闭钮居中 / 详情分组框 + 折叠 / 入库预览跟随主题（2026-11-30）

主题：Sticky，无变体（`html class = sticky-nav-left`，页面底 `rgb(13,21,32)`、`--sx-ui #171E29`、`--sx-ui3 #2A303A`、`--sx-acc #ECEDEE` 白）。

**按钮从四档收成三档。** 原来 primary 实心 / 描边 / tonal（主色 13%）/ 中性实心（忽略）四档，实测 tonal 那颗在白强调色主题下是「白 13% 底 + 白 40% 边 + 白字」，和描边几乎分不出来。现在：

| 按钮 | 样式 | sticky 实测 |
|---|---|---|
| 加入库 | `primary` 实心 | 白底 `rgb(236,237,238)` + 深字 `rgb(8,13,19)` |
| 源站（JAVStash）/ 找资源 / Whisparr | 描边（默认） | 底 = 弹窗底，边 `rgb(42,48,58)` |
| 忽略 | 中性实心 `solid`（ui3） | `rgb(42,48,58)` + 深红禁止图标 |

**关闭钮 X 不居中，根因是字形不是布局。** 34×34 的按钮中心在 y=57，`&times;` 20px 的墨迹中心在 y=60（低 3px；canvas 量 `inkAscent 10 / inkDescent -1`），外加 UA 默认 `padding:1px 6px` 把文字可用宽度压到 22px。改成 14×14 内联 SVG 叉 + `padding:0` 后 `btnCenter == svgCenter == (1076, 68.9)`。入库预览的 28×28 关闭钮同样处理。

**详情区改成「分组框 + 默认折叠 5 行」。** 每组一个 `1px var(--sx-ui3)` 描边框（不铺底：ui2 底 + ui3 边只差两级，框线几乎看不见），组标题 `ssd-dg-label` 单起一行；meta 小卡去掉写死的 `#1a1a1a`（也不跟主题），改由分组框统一收边。折叠用 `.ssd-details-clip`（`max-height:100px` ≈ 5 行 @13px/1.5）+ 底部 36px 渐隐 + 整行宽 36px 高的「展开详情」按钮（hover 变 `--sx-ui3`，箭头 180° 翻转）。展开态存在模块变量 `_detailsOpen`，翻上/下一条保持；内容本来不到 5 行时 `requestAnimationFrame` 里把按钮摘掉、解除限高。

实测（1400×900）：`clip 100px / scrollHeight 453`，5 组边框 `rgb(42,48,58)`，展开后 `max-height:none → 453`，收起回 100；390×844：按钮 2×2（160×2），`clip 330×100`，「展开详情」330×36，无横向溢出。

**入库预览跟随主题。** 面板挂在 body 上，`.ssd-imp` 用的 `--ssd-modal-*` 在 `:root` 是写死的 `#2b2b2b / #444 / #e0e0e0`，实测 inline token 全空 → 任何主题下都是同一块灰。改法三步：

1. `.ssd-imp` 自己补 `--ssd-modal-bg/-border/-text/-muted: var(--sx-ui/-ui3/-tx/-tx2)`（带深色兜底）；
2. 场景 / 演员两处创建面板时都调 `syncModalTheme(panel)`；
3. 写死色换 token：关闭钮、`ssd-imp-req`、行 hover、输入框 / 下拉（原 `#1f1f1f` / `#4a4a4a`）、状态条（`#8ce99a / #ffd43b / #ff8787` → `--sx-gr-tx / --sx-acc-l / --sx-re-tx`）、底部两颗按钮（原 `.ssd-btn-primary` 固定 Stash 蓝 `#137cbd` → `--sx-acc`），勾选框补 `accent-color: var(--sx-acc)`（原先跟着 Stash 蓝）。`MODAL_TOKENS` 同时补 `--sx-bg2 / --sx-acc-l / --sx-gr / --sx-gr-tx`，否则这些 `var()` 只会落到兜底值。

实测面板：底 `rgb(23,30,41)`、边 `rgb(42,48,58)`、正文 `rgb(243,243,244)`、必填块 `rgb(40,46,56)`、确认入库白底深字、取消 ui3 底。

## 第二轮收口：字段小框 / 只有简介折叠 / 入库按钮 hover 复盘 / 无 discover.js 时的主题兜底（2026-11-30）

**字段格。** 去掉「信息」组标题（省一行），字段改成 6 个一行（`grid-template-columns: repeat(6, minmax(0,1fr))`，多的自动换行），每个字段自己一个 `1px var(--sx-ui3)` 小框 + 圆角 6px，底色 `var(--sx-bg2)` —— 比弹窗的 `--sx-ui` 深一档（实测 sticky：字段 `rgb(18,26,37)` 对弹窗 `rgb(23,30,41)`）。窄屏 640 以下 3 列、480 以下 2 列（390 宽实测 6 列时每格只剩 50px，值全变省略号）。其余四组（演员/标签/简介/链接）仍是大包围框。

**详情不再整体折叠。** 上一版把整个详情区裁到 100px 是错的 —— 用户要的是「简介」自身折叠：默认 5 行。现在 `.ssd-syn-clip`（`font-size:13px; max-height:8.5em` = 5 × 1.7 行高 = 110.5px）+ 底部 34px 渐隐 + 32px 高的「展开简介 / 收起简介」按钮（箭头 180° 翻转）。内容不到 5 行时 `requestAnimationFrame` 里量 `scrollHeight <= clientHeight + 2` 直接把按钮摘掉。实测：塞 14 行文字 → 裁剪态 111px（正好 5 行）、展开 309px、收起回 111px。

**入库预览底部按钮 hover 闪烁。** 用 CDP `Input.dispatchMouseEvent` 真实悬停 + 35ms 轮询实测：按钮宽高全程不变（92×34），底色只走一条 `rgb(236,237,238) → rgb(189,190,190)` 的过渡，4 个中间帧、没有来回振荡、没有布局位移 —— 本地没复现出「闪几下」。最可能的成因是基线 `.ssd-btn` 的 `transition: background, opacity` 对 **shorthand** 做过渡，而 hover 规则也用 shorthand 改色，每次样式重算都可能把过渡重启一次。已改为两边都只动 `background-color`、过渡收到 `0.12s linear`（`.ssd-imp-foot .ssd-btn`）。

**「发现页」关掉时弹窗也要跟主题。** 这点此前确实做不到：`--sx-*` 全是 discover.js 注入的（作用域 `.ssd-dp-page, .ssd-nav-item, .ssd-dp-modal, .ssd-modal`），而 `enableDiscoverPage` 关掉时 discover.js 整个不注入（yml 里写明「Performer/studio Discover tabs are unaffected」）。`syncModalTheme()` 读不到 token 就只剩 CSS 里的 flexoki 兜底色。

补了一条自带采样路径（只在读到空 `--sx-ui` 时执行，平时零开销）：用与 discover.js `sample()` 相同的探针（`html`/`body` 底色 → `.scene-card.card` → 卡片文字 → `.btn-primary`），配一套最小颜色工具（`fxParse/over/hex/mix/lum/contrast/sat`），按 discover.js `derive()` 的同一套比例派生 `--sx-*`，含两处容易漏的口径：

- 卡片面与页面底的对比度落在 `<1.04` 或 `>3` 时，ui 改成 `mix(bg, tx, 7%)`（sticky 就是这么得到 `#171E29` 的）；
- 卡片描边的对比度在 1.1–3 之间时，ui3 直接用描边色（否则 `mix` 出来的 `#383F48` 比实际 `#2A303A` 亮两档）；
- 文字色可能是半透明（sticky body `rgba(255,255,255,.95)`），要先 over 到面上再取 hex；
- 主按钮文字色：`--sx-acc` 对白只有 <3:1 时用 `mix(bg,#000,40%)` 当墨色（暗色主题），否则用正文色。

验证办法：把 discover.js 注入的 `#ssd-dp-sx` 样式表从 DOM 摘掉（等价于「没有任何 token」），再开弹窗对比 ——

| 部位 | 有 token（discover.js 在） | 兜底采样 |
|---|---|---|
| `--sx-ui` / 弹窗底 | `#171E29` / `rgb(23,30,41)` | `#171E29` / `rgb(23,30,41)` |
| `--sx-ui3` / 关闭钮 | `#2A303A` / `rgb(42,48,58)` | `rgb(41,48,58)` |
| `--sx-acc` / 主按钮 | `#ECEDEE` / `rgb(236,237,238)` | `#ECEDEE` / `rgb(236,237,238)` |
| 主按钮文字 | `#080D13` / `rgb(8,13,19)` | `rgb(8,13,19)` |
| 字段格底 | `rgb(18,26,37)` | `rgb(18,26,36)` |

## 第三轮：字段格间距 / 渐变误留 / 必填勾选框回原生（2026-11-30）

- **字段格与演员组贴在一起。** 字段格从 `.ssd-dg` 里挪出来自己当一组之后，就接不上 `.ssd-dg + .ssd-dg` 那条 8px 间距了，只能自己补 `margin-bottom: 8px`。实测字段格底边到演员框顶边 = 8.00px。
- **简介不满 5 行时底部仍有压暗。** 之前只摘掉了「展开」按钮，`::after` 那条 34px 渐变还在。现在量到不溢出时给 `.ssd-syn-clip` 加 `is-fit`，选择器改成 `:not(.is-open):not(.is-fit)::after`，渐变一起撤。实测：1 行简介 → `is-fit`、无按钮、`::after` 的 `content: none`；358 字简介 → 折叠 111px 带渐变、展开 464px 渐变消失、收起回 111px。
- **入库预览的必填行勾选框看着是坏的。** 11-28 那版是自绘：`appearance: none` + 主色底 + 白色勾。sticky 的 accent 是近白（`#ECEDEE`），于是「白底白勾」，只剩一个白方块。改回用户定的「选中态降暗一档」：不再碰 `appearance`，就是原生勾选框 + `accent-color: var(--sx-acc)`，暗度交给 `opacity: 0.7`（文字仍是 0.72）。
- 顺带把 `disabled` 也去掉了 —— 原生 disabled 勾选框会被浏览器画成灰框、丢掉主题勾色，那才是「看着像没勾」的根源。改法：`aria-disabled` + `tabIndex=-1` + `click` 上 `preventDefault()`，CSS 再加 `pointer-events: none`。setttings 页的 `.ssd-dp-field.is-req` 是同一套，一起换。实测：必填行 `checked=true / disabled=false / appearance=auto / opacity=0.7 / accent=rgb(67,133,190)`；点 label、点控件后状态仍是勾选（没被改掉）。

## 第四轮：主题逻辑搬进主模块 + hover/按下色全量审计（2026-11-30）

**主题 token 的生产者搬进主模块。** `suiteTheme()`（274 行）整体从 `discover.js` 移到 `stashDiscover.js`，作用域从 `.ssd-dp-page, .ssd-nav-item, .ssd-dp-modal, .ssd-modal` 放大到 `:root`，并在脚本加载时 `THEME.start()`（`<body>` 还没就绪时挂 DOMContentLoaded 再启）。配套删掉主模块里那段 160 行的 `syncModalTheme() / MODAL_TOKENS / sampleOwnTheme() / fx*()` 与 3 处调用 —— 它们是「弹窗拿不到 token，就逐个内联 copying」的补丁，token 全局化之后整段没必要。

顺带解决了两个真实故障：

1. **发现页关掉时演员 tab 的弹窗没主题**：原来 `discover.js` 不加载就没人注入 token，只能靠 `sampleOwnTheme()` 现采。现在主模块在每个页面都注入，`/scenes`、`/performers` 实测 `--sx-acc #4385BE / --sx-acc-d #366A98 / --sx-bg #100F0F` 都在。
2. **弹窗的强调色一直是 flexoki 兜底橙**：`.ssd-modal` 里原来写了 14 个 `--sx-*` 具体值当兜底。自定义属性在**元素上声明**的优先级永远高于从 `:root` 继承来的值，于是弹窗内部 `--sx-acc` 恒为 `#DA702C`，换什么主题都不跟（用户看到的「加入库 / 确认入库 hover 不跟主题」根因就在这）。现在这组兜底值搬到文件头单独的 `:root` 段，`.ssd-modal` 只留 `--ssd-modal-*` 的映射。

另外 flexoki 分支补了 `--sx-acc-d`（FLEX 色板里没有这一档）：`mix(acc, #000, 20%)`。不补的话 `.ssd-imp-foot .ssd-btn-primary:hover` 会退回 `--ssd-primary-hover` 的固定绿。

实测（Flexoki：acc `#4385BE` / acc-d `#366A98`）：

| 位置 | 改前 hover | 改后 hover |
|---|---|---|
| 弹窗「加入库」 | `rgb(188,82,21)` 橙（acc-d 兜底） | `rgb(54,106,152)` 主题深一档 |
| 入库「确认入库」 | `rgb(9,146,104)` 固定绿 | `rgb(54,106,152)` |
| 入库「取消」 | `rgb(72,70,63)` | 不变（= `--sx-edge`） |
| 弹窗描边按钮 | `ui2 + edge + hi` | 不变 |
| 必填勾选框 / 必填行文字 | 会变（主题 `input:hover`） | 无变化（**后被第五轮推翻**，见下） |

**hover / 按下色审计。** 静态扫了一遍所有 `:hover / :active / :focus` 规则，把发现页与弹窗里 12 处写死颜色换成 token：`.ssd-modal-close:hover`（`--ssd-danger` → `--sx-re`）、`.ssd-imp-close:hover`、`.ssd-dp-modal-close:hover`（固定灰 → `--sx-ui3`）、`.ssd-owned-link:hover`（`#2584c4` → `--sx-acc-d`）、`.ssd-range-item:hover` / `.ssd-find-main:hover` / `.ssd-find-photo-nav:hover` / `.ssd-tagf-row:hover` / `.ssd-tagf-clear:hover` / `.ssd-toast-act:hover` / 日历年月选择器 hover 与 focus 描边（`#216ba5` → `--sx-acc`）。`:active` 全部只有 `transform: scale()` / `opacity`，没有颜色，不用动；性别色 pill 与「图片上的黑色悬浮箭头」保留固定值（品牌色 / 压图遮罩，不跟主题才对）。

**必填勾选框 hover 变色（这一版判定错了，第五轮重做）。** 当时以为是主题给 `input:hover` / `label:hover` 上高亮，于是把锁定勾选框在 `:hover / :active / :focus` 下钉 `opacity .7 / saturate(.85) / box-shadow none / outline none`，量 `hoverDiff` 全空就收工了 —— 但用户看到的变色还在（见第五轮）。

## 第五轮：自绘勾选框 / 关注组头按钮蓝底黄字 / 兜底色收尾（2026-11-30）

**必填勾选框的变色来自 Chrome 原生控件本身。** 用 CDP 对同一颗勾选框在常态 / 悬停 / 按下各截一张 6 倍放大图，三张颜色逐级提亮；又造了一颗不带任何插件 class 的裸 `input[type=checkbox] checked`，悬停照样变色 —— 说明这是浏览器自绘的 hover / active 提亮，不是主题 CSS。`pointer-events: none` 也拦不住（`cb.matches(':hover')` 仍为 true），CSS 无法覆盖。第四轮那组钉死规则因此无效，全部撤掉。

改法：锁定行改成自绘外壳 `.ssd-cbx`（13×13，`::before` 圆角 3px + `background: var(--sx-acc)` + `opacity .7`；`::after` 把勾形 SVG 当 alpha 蒙版、`background-color: var(--sx-acc-tx)` + `opacity .7`；内部原生 input `opacity: 0; pointer-events: none` 只留状态）。`stashDiscover.js` 的 `impRow()` 与 `discover.js` 的 `reqRow()` 在 locked 分支各包一层。

- 踩坑：蒙版第一次直接复用了原有的 base64 图，里面是 URL 转义过的 `stroke='%23fff'`，解码后路径无效，勾显示不出来（只剩一个蓝方块）。重新生成真 `stroke="#fff"` 的 base64 替换两处才正常。
- 实测：设置页必填勾选框常态 / 悬停 / 按下三张截图 **MD5 完全相同**（`D0C41538AC9009B89E4BCE387FC06853`）；入库面板锁定行同款外壳外观一致。旁边那颗「番号」原生勾（不受锁）保持原样，两颗并排看不出违和，只是锁定那颗暗一档。

**关注 tab 组头「详情」按钮蓝底黄字。** 根因是 flexoki 分支没有 `--sx-acc-l` 这一档，`.ssd-dp-btn.tonal` 的文字就掉到 CSS 兜底橙 `#EC8B49`，压在 13% 主色半透明底上正好是「蓝底黄字」。补 `t["acc-l"] = fit(mix(acc, #FFF, 25%), [ui, bg], 4.5, true)`，实测 `#72A4CE`；按钮文字 `rgb(114,164,206)`、底 `color(srgb .263 .522 .745 / .13)`、描边同色 40%。测试库里没有关注中的演员，量不到真实按钮，用同级克隆按钮截图核对配色。

**兜底色再收一处。** `.ssd-imp-foot .ssd-btn-primary:hover` 的兜底从 `var(--ssd-primary-hover)`（固定绿 `#099268`）改成 `color-mix(in srgb, var(--sx-acc, var(--ssd-primary)) 82%, #000)`，主题缺 `acc-d` 时也不会串色。

## 第六轮：删掉「加入库」的等待文案（2026-11-30）

点场景详情里的「加入库」会先把文案换成「准备中…」、并 `disabled`（`opacity .38`），等 `findExistingSceneId` + `planSceneImport` 回来再还原成「加入库」、紧接着盖出入库预览。两步通常只有几十毫秒，视觉上就是按钮被撑宽再缩回、亮暗闪一下，而「准备中…」四个字加省略号比「加入库」宽，正是那道闪的宽度来源。

- 改法：不再动文案、不再动 `disabled`。改为在按钮上挂一个看不出来的 `data-ssd-busy` 挡重复点击，请求回来（成功 / 已在库 / 失败三条路径）清掉标记。
- 实测：点一次，1.5 秒内 93 帧采样按钮 `(文案, 宽度)` 只出现一种取值 —— `加入库 / 85.83px`，注入的 MutationObserver 一次都没触发；随后入库预览正常弹出。连点三次只开 1 层预览，标记也没留在 DOM 上。

## 第七轮：关闭钮的叉居中 + 只有场景弹窗那颗降透明度（2026-11-30）

场景弹窗与入库预览的关闭钮早就换成「SVG 叉 + `padding:0` + flex 居中」，唯独 discover.js 里三处 `.ssd-dp-modal-close`（设置页入库字段弹窗、外部演员弹窗、忽略记录弹窗）还是文字 `&times;` 配 `font-size:22 / line-height:1`。文字的墨迹中心比 30px 按钮的几何中心高 1~2px，UA 默认 padding 也把可用宽度吃掉，看着就是「叉偏上」。

- 三处统一切成同一份 SVG 叉（`MODAL_X`，路径与线宽照抄 `stashDiscover.js` 的 `MODAL_X_SVG`），CSS 补 `display:flex / padding:0 / font-size:0`，`svg` 定 14px。
- 实测（`svg` 中心 − 按钮中心）：字段弹窗 `dx 0 / dy 0`、场景弹窗 `dx 0 / dy 0`、入库预览 `dx 0 / dy 0`；三处 30 / 34 / 28 的按钮内叉都视觉居中。
- 透明度按用户要求只落在场景详情弹窗那颗：`opacity: .7`（`hover` 回 1），其余三颗保持全实心。实测 `opacity` = 场景 `0.7`、字段弹窗 `1`、入库预览 `1`。

## 第八轮：CSS 死样式 / 多余回退 / 旧注释清理（2026-11-30）

静态 + 运行时两轮扫描，结论是规则本身没有死的，真正要清的是「多余回退」与藏在回退后面的笔误。

**死规则：0 条。** 1144 条规则、569 个 class：27 个 class 在 JS 里不是字面量，逐个核对后全是拼出来的（`"ssd-panel ssd-panel--" + variant`、`"ssd-tagf-row" + " is-" + st`、`"ssd-test-row is-" + st`）或原生 / 第三方类（`cover_image-head`、`.react-datepicker__*`、Bootstrap `.close`）。运行时又在 6 个状态（总览 / 关注 / 设置 / 字段弹窗 / 场景弹窗 / 入库预览）把每条规则往 `querySelector` 里跑了一遍，未命中的 689 条全是状态类（hover / disabled / busy / ok / err / loved）或未打开的 tab，不是死规则。

**多余回退：删 70 处（17 个 token）。** `--sx-*` 由主模块在 :root 注入，`var(--sx-ui3, rgba(...))` 这类兜底永远走不到。删掉后 CSS 只剩 `var(--sx-ui3)`。剩 11 处回退是必要的：`--radius-sm`（Refract 提供）、`--bs-border-color`（Bootstrap）、`--ssd-stick-top` / `--ssd-pager-offset` / `--ssd-studio-bg`（JS 量完写进去）、`--sx-bg3`（特意不定义）、`--sx-scheme`（只有 JS 给）。`--ssd-mod-c` / `--ssd-card-min` 这类局部变量的兜底按「修饰类缺席时的默认值」语义保留。

**回退后面藏着的四个笔误。** 兜底一直在替它们擦屁股，所以从来没报错：

| 写的 | 实际 | 后果 |
|---|---|---|
| `--sx-err` ×3 | `--sx-re` / `--sx-re-tx` | 设置写入失败提示恒为 Bootstrap 红 `#d9534f` |
| `--sx-yel` ×2 | `--sx-ye` | 忽略超限提示恒为固定橙 `#f59f00` |
| `--sx-warn-tx` | `--sx-ye-tx` | 同上，文字没跟主题 |
| `--sx-text2` | `--sx-tx2` | 字段角标恒为 `#888` |

修后实测（Flexoki）：setwarn 文字 `rgb(232,112,95)` = `--sx-re-tx`、igntrim `rgb(223,180,49)` = `--sx-ye-tx`、fieldtag `rgb(135,133,128)` = `--sx-tx2`。

**静态兜底块对齐。** 删掉 5 个从没被引用的（`--sx-bg` / `--sx-raise` / `--sx-slab` / `--sx-tx2b` / `--sx-grey`），补上 8 个被引用却没有静态值的（`--sx-or` / `-or-tx` / `-ye` / `-ye-tx` / `-bl` / `-bl-tx` / `--sx-sh` / `--sx-float`）。现在除 `--sx-bg3`、`--sx-scheme` 这两个故意的，CSS 引用的每个 token 在首帧都有静态值。

**旧注释。** 文件头「Modal uses dark theme (performerMerge pattern)」、两处「modal (dark theme — performerMerge)」、入库弹窗说明里的「JS 打开面板时再把这套 token 内联进来（syncModalTheme）」、JS 里「原来靠 syncModalTheme 内联，已删」——都改成当前事实（结构照 performerMerge，配色走 :root 的 `--sx-*`）。

**死函数。** `discover.js` 里的 `genderAllowed()` 与本文件内的 `genderFilterPrefs()` 重复实现、且零调用（主模块自己有同名导出），删掉。

**回归验证。** `node --check` 通过；清理前后各采一次快照（发现页 / 场景弹窗 / 入库预览 / 字段弹窗共 12 个元素 × 9 个计算属性 + 17 个 token），**差异 0 条**。

## 徽章浮窗跟随主题（2026-11-30，v2.9.2）

用户：「场景卡片上面的 标签/演员 浮窗，没有跟随主题」。实测（主题 Sticky，`--sx-bg #0D1520`）确认两条老路：面板底色 `rgb(52,69,94)`、徽章底 `rgb(191,204,214)` + 字 `rgb(24,32,38)` —— 前者是 Stash 自己的 `.popover` / 主题 `--surface-solid`，后者是 `.badge-secondary` 的写死浅灰，跟插件其余面板毫无关系。

**改法只动 CSS，JS 一行没碰。** `.popover.hover-popover-content` 的面板底色 / 描边 / 文字 / 投影改成 `--sx-ui` / `--sx-ui3` / `--sx-tx` / `--sx-float`，跟 `.ssd-modal`、`.ssd-imp` 同一档面；徽章 `.tag-item` 改 `--sx-ui2` 底 + `--sx-tx1b` 字，鼠标指向时压到 `--sx-ui3`。尖角颜色是 JS 在 show() 时从浮窗自身计算样式读的，跟着变，没另改。

**一个坑：主题会抢。** Sticky 的样式表里有 `.popover.hover-popover-content { background: var(--surface-solid) !important; ... }`（它给原生浮窗用的），同优先级、`!important` 也同级，谁在文档里靠后谁赢。第一版没加 `!important`，量出来仍是 `rgb(52,69,94)`；补上后 `rgb(23,30,41)` = `--sx-ui`。徽章那层不用加，主题没对它下 `!important`。

**尺寸没动。** 一度给徽章加了 1px 描边，高度从 20 变 21.3；改回无描边、靠 `--sx-ui2` 与面板色拉差，实测 84×20（原生 83.8×20）。

复测：面板 `rgb(23,30,41)`（=`--sx-ui`）、描边 `rgb(42,48,58)`（=`--sx-ui3`）、字 `rgb(243,243,244)`（=`--sx-tx`）、尖角同步；徽章 `rgb(40,46,56)` + `rgb(212,213,216)`、20px 高。`.ssd-hover-arrow` 块、Refract 兼容块、`.ssd-range-cal-pop` 等既有保留项一律未动。

## 入库预览的名单 title（2026-11-30，v2.9.3）

用户：「场景入库预览弹窗上，给 演员/标签 增加悬停 title（显示：已有/新建/跳过 的值）」。

**第一版做成计数，被否**：行内 `.ssd-imp-hint` 本来就写着「关联 1 位已有 · 新建 1 位」，title 再报一遍数字纯属重复。确认后改成**名单**——行内只给数，悬停才看得到具体是谁。

结构：整行挂 `title`，固定三段、一段一行（Chrome 的 title 支持换行）：

- 演员：`已有：宮城りえ\n新建：宮西ひかる`，有性别偏好剪枝时多一段 `跳过：…`
- 标签：`已有：単体作品、潮吹き、痴女、中出し、サンプル動画\n新建：ファンタジー、ギャグ・コメディ`（标签只有两种结局，没有跳过段）

实现要点：

- `impNameGroup(zhLabel, enLabel, names)` + `impNamesTitle(groups)`，空段不写；单段超过 12 个名字截断并注明总数（`等 N 位` / `+N more`）。
- 演员的「已有」= `draft.perf.plan` 里 `how` 为 `id` / `name` / `alias` 的条目，「新建」= 其余（含 `ambiguous`）。
- 「跳过」原来只有 `skippedGender` 一个数，名字在 `scenePerfList()` 里就被丢了：给它补 `skippedNames`，经 `draft.perf.skippedNames` 传进弹窗。
- 名单取**计划原始值**，不随三态下拉变化（三态只影响真写多少，行内提示已经说明）。

实测（CDP 读 `.ssd-imp-row[title]`，未截图）：演员 `已有：宮城りえ / 新建：宮西ひかる`，标签 `已有：5 个名字 / 新建：2 个名字`，与行内计数（1+1、5+2）逐一对上；其余行无 title。

## 历史稿

全部在 `../../archive/stashdiscover/`，索引见该目录 `README.md`：

- 已实施的设计稿 6 份 —— `design.md`、`jackett-channel.md`、`429-backoff-plan.md`、`batch-ignore-plan.md`、`motrix.md`、`whisparr.md`
- 回归记录 —— `回归-2.8.11-全程.md`（原「回归报告 + 回归发现」已合并）、`回归测试提示词-2.8.11.md`、`download-status.md`
- 结案的一次性记录 —— `K1-K4-decisions.md`、`tpdb-capabilities.md`
- 已移出仓库 —— `K1-K4-audit.md`、`stash-config-backup-20261127-1003.yml`（备份在 `E:\Temp\_docs_purged_20261129\`）
