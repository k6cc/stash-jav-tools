# stashDiscover — 版本与轮次历史

> 每一轮用户要什么、最后改成了什么。回答「这版为什么长这样」用这里。
> **机制型结论已全部搬到 [PITFALLS.md](PITFALLS.md)**（CSS 层级、宿主机制、测试方法、边界行为），
> 当前实现口径在 [FEATURES.md](FEATURES.md)，数据层在 [SEMANTICS.md](SEMANTICS.md)。

## 第二轮 UI 修订（v2.5.6 批次8，2026-10-29）

用户六条：汇总符号 / 发现页多选 / 演员页 tab 改造筛选栏 / 设置页文案 / 入库预览 / 已忽略管理页。

- **汇总只留三个符号**：`SSD.importSummary(ok, skip, failed)` 输出 `<span class="ssd-sums">` + 三个
  `.ssd-sum`（绿勾 47,158,68 / 灰感叹 122,130,136 / 红叉 224,49,49），三项**固定全显**（含 0），
  宽度恒定 162px，绝不随结果变长。失败原因走 `toast` 的 `title`；`dpToast` 补 `opts.html / opts.title`，
  除汇总外一律 `textContent`。
- **发现页多选**：`.ssd-dp-toolbar.is-selecting { justify-content: center }` + selbar `flex: 0 1 auto`
  （原来 `1 1 auto` 撑满后整组被推在左边）；入口按钮 32×30 → 34×32 与视图切换同尺寸，
  selicon/selact 30 → 32。
- **演员页 tab 改成「改造筛选栏」**：删掉独立 `.ssd-tabsel` 行，改成
  `toolbar.classList.add("is-selecting")` + `insertBefore(buildTabSelbar(), displayGroup)`；选态只靠
  CSS 收掉 search / sort / page-size / refresh / zoom / 多选入口 / 分页，留操作组 + 网格·列表切换。
  刷新按钮补 `.ssd-tab-refresh`（原来没有类名，抓不到）。
- **入库预览整行可点**：`impRow` 给 row 挂 click，命中 `input, select, textarea, button, a, label`
  时放过（点进文本框是改字，不该顺手关掉这一项），locked 行不挂。
- **已忽略管理页**：工具栏居中、四个控件统一 30px、卡片定宽 170px（演员卡 208px）+ flex 换行、
  详情弹窗 `min(420px, 92vw)`、封面 `aspect-ratio:16/9 + object-fit:cover`；导入
  `importJSON(text)` 只补本地没有的键（不覆盖既有决策，脏字段按快照结构重建）；补每页 24/48/96
  + 底部翻页。
- 机制型结论：sticky 的测量前提与父容器边界、原生工具栏高度基线、grid 空轨道与特异性重叠、
  源码顺序决定同特异性胜出、`elementFromPoint` 判遮挡 → 全部见 PITFALLS.md。

## 第四轮（UI 修订：贴顶 / 按钮风格 / 已忽略页 / 多选演员，2026-10-29）

- **贴顶偏移改用 `--ssd-stick-top`**（量 Stash 顶栏高度，`[400,1200,3000]` 三次延时重测），
  且**只在多选态贴顶**；页面底色由 `syncStickyEnv()` 量 body 的 computed background 写进
  `--ssd-page-bg`，替掉写死的 `#1c1c1c`。
- **多选按钮对齐原生尺寸**（`.btn` 33px 那套）；**选态操作组改绝对定位**到右侧，留在 flex 里会把
  中间那组推左 39px（barMid 632 vs groupMid 593）。演员页同理，柱子居中靠
  `.filtered-list-toolbar{justify-content:center}` + 右侧 `.btn-group{position:absolute;right:0}`。
- **已忽略页 gap / 窄屏卡片尺寸**两处都栽在特异性上，改成连 `display` 一起写、并给窄屏那条
  加 `:not(.ssd-dp-iggrid)`。
- **`batchAddPerformers` 的 endpoint 必须完整 URL**，否则「跳过」被算成「新建」，汇总符号错。
- **退出多选补 `syncSelBar()`**：`selCount` 的文本只有它写，`exitSel()` 只调 `syncChrome()`，
  于是上次的「演员 1/1…」会留到下次进多选（元素隐藏时看不见，文本在）。
- 机制型结论：顶栏量高度、原生尺寸基线、bootstrap label 的 margin、`.btn-group` 连体、toast 抓取、
  `--js` 包装 → 见 PITFALLS.md。

## 第五轮（搜索结果排序/折叠、超时、导航机制调研，2026-10-30）

- **归一化弃用 `\p{L}`**（parse 期 SyntaxError，整个脚本不加载），改显式 Unicode 范围。
- **低匹配折叠**：先按标题匹配度排序，取 `max(3, ceil(n*0.2))` 条作为「主要结果」，其余折叠成
  一条可展开的提示；先判 `anyHit` 再决定要不要排序。
- **导航入口改成「像 binge 一样是原生开关」**：设置 → 界面 → 菜单项目里出现同名复选框，
  直链仍可用（patch CheckboxGroup 塞项 + 自己按 `menuItems` 决定渲染 + 首次 seed）。
- 调研结论（徽章与挂载无关、`\p{L}`、`.btn-group` 选用器、假数据验折叠）→ PITFALLS.md。

## 第六轮（复选框图标 / 移动端贴顶 / 窄屏多选栏 / 已忽略页 / 导航原生开关，2026-10-30）

- **移动端贴顶判据加位置**：顶栏 `fixed` 但在屏幕底部，只看 `position` 会凭空空出 85px。
- **「已忽略」卡片补国籍/年龄**：三个忽略入口里有两个拿的是 `scene.performers`（只有 id/name/图），
  快照本来就没字段。管理页打开时按需 `findPerformer(id)` 补（`ssd:ign-enriched` 触发重绘，
  单条失败不影响其它，一次最多 12 条，补过的键记内存防重复），并给卡片三级回落
  （国旗/年龄 → 别名 → 数据源品牌）。
- **图标换成 svg**：× 的 path 铺满与复选框外框同范围。
- **窄屏多选栏取舍**：视图切换不参与多选、计数只留数字、整组一行居中。
- **`shot` 补 `--vsize`**（原先只有 `eval` 有，移动端布局截不到）。
- 机制型结论：移动端顶栏判据、忽略键的 `lastIndexOf(":")`、svg 图标范围、seed 会改用户配置
  → 见 PITFALLS.md。

## 第七轮（设置页实心按钮 / 勾选框图标 / 已忽略演员卡，2026-10-30）

- **国旗改用图片**：Windows 没有 emoji 国旗字形，改 `flagcdn.com` + `onerror` 退化字母。
- **一行混排 img / span / 文本**，按节点 append、靠 flex `gap` 分隔，不再 `join(" · ")`。
- **窄屏「恢复」按钮换行**：塞 0 高占位 div 断行，按钮保持内容宽度。
- **设置页实心按钮**：`.ssd-dp-btn.solid` 只管底色，高度由更靠后的 `.ssd-dp-setbtn` 决定。
- **多选入口图标与全选图标拆成两个常量**：入口固定「框+笔」（能力标识），全选才是空框 ↔ 框+勾
  （状态开关），共用一个会让「未全选」也显示成勾选态。
- 机制型结论：国旗 emoji、混排不能 join、占位断行、同特异性靠顺序 → 见 PITFALLS.md。

## 发现页缓存字段压缩（v2.6.2，2026-10-31）

按 4000 条 × 3 图的基准重算 payload，三个改动：

- **tags 改「全源去重词典 + 场景存下标」**（`tagDict`）：同一条 trending 缓存（30 条场景）
  60779 → 44808 字符（**省 26.3%**）。不升 `fmt`，靠「有没有 `tagDict`」判别两代 payload，
  老条目 12h 内自然被覆盖。
- **封面取图上限 8 → 3**（实测三源每场景 1 / 1 / 3 张，第 4 张起没有任何读取点）。
- **`totalSeen` + 「缓存不完整」chip**：把「预算裁条数」从静默错误变成可见状态，点了就重拉。
- 顺带删掉 `stashDiscover.yml` 的 `tasks:` 段（两个按钮手动点击必然失败且错误被吞）。

字段体积账、`tagDict` 为何不做裁剪收窄、`totalSeen` 的口径 → [SEMANTICS.md](SEMANTICS.md)
「发现页缓存」；任务通道为何只有 `runPluginOperation` → SEMANTICS「Jackett 搜索链路」。
回归探针见 [SCRIPTS.md](SCRIPTS.md)。

## v2.8.0：测试面板重做 / 总览加载态 / 查询层去重（v2.7.2 → 2.8.0，2026-11-14）

- **设置页测试弹窗改用宿主 `Bootstrap.Modal`**：X 按钮 + Header 下沿 / Footer 上沿各一条细线（照
  External Player Launcher）。Esc、遮罩关闭、背景滚动锁都由 Modal 提供；遮罩误关自己做防误触
  —— `backdrop:"static"` + 判「pointerdown 起点也在遮罩上且位移 < 8px」。点击泄漏分两层修：弹窗
  子树根 `stopPropagation`（挡 React 树冒泡）+ `document` 捕获阶段吞掉拖拽/遮罩落点（挡已跑出子树的
  那条 click）。机制见主 README「插件 UI」。
- **总览加载态**：等高骨架占位替代 `加载中…`（场景卡复用 `.ssd-card-grid`、文案区按卡档定高，迷你卡
  44px 头像），错误态带重试；数据落地按 `data-mod` 就地替换模块（`refreshModules`），不再
  `innerHTML=""` 整页重建。骨架只对齐典型卡高，实测模块差 0~22px、整页抖动 44px（原 51px 是整页跳）。
- **限流器加优先级**：`submit(fn, priority)` 把重试插到队头（实测冷加载里 latest 的两个请求原本要等到
  t+5.7s）。优先任务能越过尚未派发的排队任务，越不过已占满的 3 个槽位。
- **查询层**：`getPluginSettings` / `getStashBoxes` 并发去重 + 10s TTL（刷新窗口 `configuration{plugins}`
  5 → 1，用户点刷新会先清缓存）；SWR 后台刷新补 `.catch`；in-flight 去重键从「演员个数」改成 id 集合。
  冷加载剩下的 2 次配置查询经调用栈确认来自 peekaboo 插件，不是本插件。
- **tab 分页终止判据改用 count**（顺序：整页重复 → TPDB `hasMore=false` → 空页 → 取满 count →
  无 count 才退回「没回满」），加 `TAB_MAX_PAGES=50` 兜底；**本地快照拆键**
  `owned.v1`（10 分钟）/ `linked.v1`（1 小时），各 1.2M 字符预算，写失败 `console.warn` 一次，
  读时迁移旧 `local.v1`。
- 机制型结论：骨架容器类名、count 判据、弹窗指针事件测试法 → [PITFALLS.md](PITFALLS.md)；
  回归脚本 `probe_overview_placeholder.js` / `probe_tab_paging.js` / `probe_req_dist.js`。

## v2.8.1：排序体系 / 窗口下推源端（v2.8.0 → 2.8.1，2026-11-15）

- **时间窗口下界交给源端**：`fetchBoxPage` 拼 `date:{value: recentCutoffDate(recentDays+1), modifier:"GREATER_THAN"}`。
  多留一天是因为源只认严格大于（`GREATER_THAN_OR_EQUALS` 不是合法 modifier），边界当天的片子会被源剔掉，
  多取的那天由客户端窗口自己裁。原来只在客户端过滤：源按日期倒序发 1513 条，倒序翻 15 页、正序 19 页 77 秒；
  带上 date 后同一演员窗口内 18 条，一页取完，count 也变成窗口内的数。TPDB 只有批量路径
  `/scenes?performers[x]=…&date=…&date_operation=>` 认 date，子资源 `/performers/{uuid}/scenes` 带 date 直接
  报错、带整数 id 则忽略，所以有窗口时它走 `tpdbSinceScenes`（一次全量、排序交客户端、`hasMore:false`）。
- **tab 排序字段**：`DATE | TITLE | DURATION | PERFORMERS`，字段 + 方向都推给源。`PERFORMERS`（演员数）在
  `SceneQueryInput.SortEnum` 里没有对应项，`serverSortField()` 退回 DATE、取回窗口内全集后本地排；也因为取回
  仍是日期序，`boxPageOutOfWindow` 的早停照常有效。选它时自动切升序（找单人是主要动机）。
- **换排序不再整轮重查**：`applySort()` 在 `allLoaded` 时纯本地重排（实测点倒序 19 请求 → 0），没取完才回源。
  前提是窗口已下推、源回的就是全集。快照里 `sortField` 一起存，回来还是那个排序。
- **发现页排序（用户选 B）**：下拉同时作用于总览模块，但按模块决定 —— 最新发布 / 工作室新发布跟随；
  即将发布把日期方向冻结为「近→远」（预告按日期倒序无意义），标题 / 演员数照选；热门不跟随（重排就不是
  全站榜）；演员维度迷你卡不跟随。新增「演员数 ↑/↓」，`perfCountOf` 只数有 performer 主体的元素，0 人恒沉底。
- **窄屏下拉避让**：BS4 `.dropdown-menu` 恒 `left:0`，375px 下溢出 122px。打开时量矩形 → 越界翻成右对齐，
  仍越界再限宽 + `translateX`。注意 ≤360px 演员页原生 `performer-head` 本来就有 15px 溢出，别误判。
- **`perPage` 并入 10 分钟快照**（与 `currentPage` 成对，只存页码会落在空页）；下拉选项抽成 `PAGE_SIZE_OPTS`，
  还原时用它校验合法性。刷新仍回默认 40 —— `_tabSnap` 在内存里。
- 回归：`probe_tab_paging` normal 2 请求 / clamp 12 请求 240 卡 / ignore 2 请求即停，与 v2.8.0 基线一致。
  探针 mock 的场景日期改成「当天」，否则窗口下推后全被裁掉。

## v2.8.2：刷新不跳顶 / 刷新过程可见（v2.8.1 → 2.8.2，2026-11-15）

用户报「点刷新后卡片 20 秒内就填完了，停在页底 1~2 分钟却突然跳回顶部」，以及「点了刷新看不出动没动」。

- **跳顶两个根因**：① `pollSettled` 的 60 秒兜底定时器没 `clearTimeout`，先落地走完后它到点又跑一次，
  而那次在整页 `render()` 之后、高度没变就把 `scrollTop` 归零（打桩证明 JS 一次都没写过它，是浏览器钳的）；
  ② 整页重建时 `innerHTML=""` 让文档瞬时塌缩，浏览器立刻把 `scrollTop` 夹到 0，之后再写回也回不去。
  改：`pollSettled` 用 `done` 标志 + 清定时器保证只跑一次；`renderContent` / `refreshModules` 进门记
  `scrollTop`、建完写回（后者补一个 `requestAnimationFrame`）；只有翻页三处显式 `render({top:true})`。
- **`doRefresh` 收尾不再整页重画**：总览就地换模块（`refreshModules`），其他视图才 `render()`。
  实测刷新全程 `y=700` 不动、`scrollHeight=2043` 不变。
- **`trending` / `studios` 补 SWR**：原来只有 latest 有 stale 分支，另两个缓存过期只能空等。现在先出旧卡
  （实测 1s）再后台静默刷新（4.3s / 4.6s 就地回填），`_dataSeq` 守卫乱序。
- **页头文案收敛成一个出口** `statusText()`：原先 `syncChrome` 和每分钟的相对时间定时器各写一份，
  带后缀的文案最多活 60 秒就被无声抹掉。
- **进度与结果**：刷新中显示「更新中 2/4」（按数据集落地数）；结束给结论 —— 有新场景 `· +3`、
  没有 `· 无新增`、有失败 `· 2/4 失败`。结果类 10 秒后退回纯时间（`+3` 是动作结果不是持续状态），
  失败类常驻到下次成功。`title` 给「上次刷新 05:08:38」。首屏无旧数据时不报 `+N`（拿空集合比会出荒谬数）。
  新增数按三个场景族合并去重，只报增不报减。
- **过程可见**：总览模块卡片降到 `.5`，模块图标换成模块色散射条纹转圈（`repeating-conic-gradient` +
  `mask` 裁环，实测 15×15、颜色取到 latest 的绿），落地即淡回原图；数据集分三批（最新系 4 个模块 /
  热门 / 工作室）逐次亮回。钻取与列表视图没有模块头，整片 `is-refreshing` 降暗。不做 2px 进度条（冗余）。
- **`MODULE_DEPS` 反查**：一个模块要等全部依赖数据集落地才亮 —— 「有新发布的演员」同时吃 latest 与
  trendingPerf，只按 `MODULES_OF_DATASET` 会在 latest 到达时提前 3 秒亮。
- **模块配色提成 `--ssd-mod-c`**：6 条配色原挂在 `svg` 选择器上，转圈是伪元素拿不到，改成定义变量后共用。
- 坑：`render()` 先 `syncChrome()` 再 `renderContent()`，刷新中切回总览时文案写着「更新中 0/4」但模块全亮 ——
  加类那一刻节点还没建出来，得在 `renderContent()` 之后再补一次 `syncBusyMarks()`。
- 实测：文案 `0/4 → 1/4 → 3/4 → 4/4 → 刚刚更新 · 无新增`；后缀 8.6s 出现、18.6s 退回；劫持 fetch 让
  TRENDING 失败得「刚刚更新 · 1/4 失败」且 16 秒后仍在；360/320 屏最长英文 `updated 23 h ago · 2/4 failed`
  157px 不换行不溢出；七视图遍历 `errs=0`。探针 `probe_refresh_scroll.js`。

## v2.8.3：工作室角标左下档 / 长名截断 / 时长冒号字距（v2.8.2 → 2.8.3，2026-11-15）

- **「显示工作室角标」加左下档**（隐藏 / 右上 / 左上 / 左下）。同一个角只放一组：工作室选左侧任一角，
  自定义角标让到另一角；反过来自定义选中的角与工作室相同，工作室退回右上（它的默认位，永不被占）。
- **长名换行掉到封面外**：宿主的 `.studio-overlay` 是 `height:10%`（单行高）＋ `overflow:visible`，
  顶部两档溢出的行落在封面里看不出来，改到底部就往下掉进文字区。该档补 `height:auto`，底边钉住、盒子往上长。
- **三档都加两行截断**：`-webkit-line-clamp:2` 要落在真正装文字的元素上 —— 原生把名字包在 `inline-block`
  的 `<a>` 里，父 div 只有一个原子子盒，clamp 写在父级截不到内部的行，两层都写；同时必须 `height:auto`，
  否则 10% 高度配 `overflow:hidden` 会把第二行整行裁掉、连省略号都没有。另 `<a>` 自带 `text-align:right`，
  左角里两行名字右参差（有些卡没有这层 `<a>` 又是左对齐），左角强制 `left`。
- **时长冒号挤成一串**：根因是宿主全局 `letter-spacing:-0.04em`（10.5px 下 -0.42px/字），冒号的推进宽度
  只剩 1.9px，两侧还各被吃掉 0.42px。该角标还原成 `normal`（冒号 2.3px、整串 29.9→32.9px，右对齐不加宽布局）。
- 实测：19 张卡 × 三档最高 24px、越界 0；大档 28px；480/360 屏无横向溢出；单行 12px 与改前一致。
  坑：本机的工作室名被 peekaboo 换成假名且持续改写，验证角标排版前先关遮挡（`Shift+Alt+B` / 导航栏眼睛按钮）
  或把测试节点放进 Shadow DOM。

## v2.8.4：隐藏工作室角标失效 / Whisparr 标题闪烁（v2.8.3 → 2.8.4，2026-11-15）

- **「隐藏」档失效是 v2.8.3 自己引入的，与主题无关**：两行截断那条
  `.ssd-dp-page .ssd-card-grid .studio-overlay{display:-webkit-box}` 与隐藏那条
  `[data-studio-badge="none"] .studio-overlay{display:none}` 同为 (0,3,0)，clamp 写在后面就赢了
  （`getComputedStyle().display` 得到 `flow-root`，Chrome 对 `-webkit-box` 的计算值）。位置三档是 (0,4,0)
  所以照常生效 —— 正好对上「只有隐藏不动、位置能改」。Flexoki 对 `.studio-overlay` 只有 (0,2,0) 的
  `display:flex`，压不过，两个主题纯背锅。修法：clamp 两条加 `:not([data-studio-badge="none"])`，
  隐藏那条加 `display:none !important`。
- **设置页 Whisparr 标题一闪而过**：显隐要等 `runPluginOp("whisparr_profiles")` 的 `configured`，
  旧写法首次先画标题 + 「读取中…」，结果回来发现没配置再 `display:none`。改成未取到结果时整组留空 +
  `display:none`，只有点「重试」才画「读取中…」。代价是配了 Whisparr 的人等一次请求才看到这一组
  （后插入而非闪烁）。
- 实测：本地 Flexoki 四档逐个切、禁用第三方 CSS 模拟原生，19 卡全对；偏好设隐藏后主页面 19 卡与弹层 6 卡
  `display:none`；NAS（stashui）24 卡全隐藏；时长角标不受影响。闪烁对照：包装 `runPluginOp` 返回
  `configured:false`、延迟 900ms，旧文件 60ms 时 `flex` + 「Whisparr | 推送质量档案 | 读取中…」，
  新文件同条件 `display:none`、`innerHTML` 长度 0、标题插入 0 次。

## 2.8.9 → 2.8.11 全量回归修复（2026-11-27，随 v2.9.0 发布）

对未发版的 2.8.11 做全量回归并逐条修复（报告与发现清单在插件仓库 `docs/archive/stashdiscover/`）：

- **F1** 三处 `tagMissingText(true)` → `tagMissingText(isZh())`，分隔符也按语言切。
- **F2** 场景详情 / 演员详情 / 忽略记录 / 恢复全部确认框补 `role="dialog"`、`aria-modal`，四个关闭按钮补 `aria-label`。
- **F3–F5** 新增 `dataBlind()` / `blindReason()`：源全挂、该源无关联演员、空洞陈旧缓存三种「不知道」统一 → 页头计数 `—` + `title` 写原因、状态行只留 `2/4 failed · HH:MM:SS`、Latest/Upcoming 给说明 + Retry。
- **F6/F7** `purgeBadKey()` + 启动时 `sweepBadDpKeys()`：坏缓存 / 坏偏好解析失败即删，不再原样留在 localStorage 占配额。
- **O1** 偏好写失败一次性 toast（会话内只提示一次）；**O3** TPDB 下 trending tab 补「无热度榜」悬停说明；**O4** 日历卡表头与月下拉边线改 `var(--bs-border-color,#30404d)`。

机制细节见 PITFALLS「测试方法」「数据与标识」「浏览器与 JS」「CSS 特异性」；一次性验证记录见 `_archive/stashdiscover-v2.8.11-validation.md`；脚本见 SCRIPTS.md「回归与故障注入」。
## v2.9.4 元数据上服务端 + 缓存搬 IndexedDB（2026-11-30 ~ 12-01，2026-12-01 发版）

起因：论坛 #63 要求关注名单跨设备同步。分两阶段。

- **Phase A 共享元数据**：关注 / 忽略 / 性别偏好 / 已读四份写
  `plugin-data/stashDiscover/meta-<name>.json`（各带 `rev`，临时文件 + `fsync` + `os.replace`；
  坏 JSON 改名 `.bad-<ts>`，单份 4MB 上限）。前端共享通道放在**主 JS**（`SSD.dpMeta`），因为原生场景页
  的忽略按钮也要用、那时发现页模块没加载；`SSD.ignoreSync` 由 `activateTab` 触发、5 分钟节流。
- **发现页可关但同步不能停**：`enableDiscoverPage=false` 时 `discover.js` 完全不注入，忽略名单首屏同步
  因此挪进主 JS（`ignoreSyncShared`），`discover.js` 只做转发 —— 否则关了发现页，演员页 tab 不再同步。
- **Phase B 缓存**：`discover.js` 新增 IndexedDB + gzip 层（`gzip→idbPut→清 localStorage→32MB 淘汰`）、
  首次读自动迁移旧的 `.v6` localStorage 键；8 个读点与 4 条调用链改成 Promise，5 个写点仍不等待。
  键版本没升，旧缓存直接接管。
- **已读失败口径（用户 12-01 定）**：失败即整批作废（内存 + `read.v1` 一起删），只弹一次带原因
  （超时 / 文件被占用 / 无写权限）的提示，只有点 toast 的「重试」才重发；关弹窗、`pagehide`、重开页面
  一律不补传。`readBootstrap` 改服务端唯一真相，只保留一次升级迁移。成功不弹提示（红框消失即已读）。
- **后端不再让写盘异常崩插件**：`do_meta_put` try/except + `_oserror_reason()` 把 Windows 文件占用
  翻成人话；`dpMetaCall` 自带 30s `AbortController`（不再借用 `callGQL`）。
- 演员页 tab 的「临时查看已忽略」保留，验证路径：忽略 1 条 → 搜该片名 → 空态按钮 → 点开恢复 40 张 →
  `restoreAll('scenes')` 归零。

机制与坑见 PITFALLS「场景缓存搬进 IndexedDB + gzip」「共享元数据写盘与已读提交失败」，数据层见
SEMANTICS「缓存与共享元数据的落点」，脚本见 SCRIPTS.md「发现页」「共享元数据（plugin-data）与已读提交」。

### scripts 目录治理（2026-12-01，随 v2.9.3 收尾）

v2.9.3 换了缓存落点与部分 UI 文案/类名后，`scripts/` 里有探针「跑得过但测的不是当前实现」。清了一遍：

- **静态扫漂移**：57→60 支脚本全部在 SCRIPTS.md 有引用，无漏索引；脚本引用的 50 个 `SSD.*` API 全部仍存在；
  真正失效的只有 6 个已消失的 `.ssd-*` 类名、1 支还在按英文 `"Trending"` 精确匹配 tab、以及 5 支仍读
  localStorage 缓存的（缓存已进 IDB，这类会**假通过**：拿到 `{}` 直接返回）。
- **5 支改成 IDB 语义并实跑验值**：`probe_cache_tags_index.js`（内联 IDB 读写 + `DecompressionStream("gzip")`）、
  `probe_cache_trim_chip.js`（合并原 setup，自包含一趟做完）、`probe_overview_placeholder.js`（骨架态改删 IDB 记录）、
  `probe_ignored_page.js` / `probe_ignored_show.js` / `probe_range_window.js` / `probe_calendar_border.js`（选择器与别名）。
- **断言改成相对基线**：`probe_popular_subtab.js` 原来写死「排序回 `date-desc`、范围默认 `all`」，而默认值是用户偏好
  （实测 `title` / `since`），现改为进入前抓 `startSort` + `prefs.popRange` 再比；缓存键版本同步到 `popular.v6`。
- **清掉 3 支**：`probe_cache_trim_setup.js`（并入 chip）、`probe_cache_compress.js`（一次性测量，且现在只能读到遗留旧键）、
  `probe_perf_box_queries.js`（被 `probe_perf_detail_cache.js` 的请求计数覆盖），全部登记进 SCRIPTS「文档提到但已不在目录」。
- **两处误报澄清**：`probe_tag_missing_text.js` 是 node 单测（`node probe_tag_missing_text.js zh|en`）、
  `probe_tpdb_api.py` 必须带位置参数 `batch|ids|sites|stab|all`，批量跑器里会被当成 FAIL。
- 踩到并写进 PITFALLS「探针自身的两个坑」：只 restore 服务端不清 localStorage 镜像会让忽略记录回写；断言写死默认值会假红。

### 关注页读状态不再触发重渲染（2026-12-02，未发版）

用户两条体验问题：①关注页里某个演员的未读读完后，整组立刻掉档，正在看的分组跳出视窗；
②弹窗里左右快速预览确实标了已读，但卡片红框要再点一张卡或切页返回才消失。

- **根因同一个**：点卡处理器在 `view === "follow"` 时整页 `render()`。重建让 `_modalNav`
  手里的节点全变游离（红框摘在看不见的地方），也顺带让 `groupTier()` 重新分档（分组沉底）。
- **改法**：点卡只摘本卡红框 + `paintFollowCounts()`，不重建；分组顺序存 `_dp.followSeq`
  快照，只在进页 / 数据落地 / 关注变动 / 全部已读时重排；「全部已读」按钮常驻 DOM 只切
  `display`，未读归零当场收起。
- **回归**：14 项专项（网格/列表/箭头/键盘/读空一组/重进页/全部已读/取关重关注/切 tab/计数
  一致性/四视图冒烟/刷新/钻取页）+ 4 支既有探针（refresh_scroll、status_refresh、
  batch_select、back_key）全过，0 报错。
- 机制与探针坑见 PITFALLS「关注页读状态与顺序快照」；脚本见 SCRIPTS「关注页未读与顺序」。

### 元数据提示文案不再中英混排（2026-12-02，未发版）

- **症状**：撞 stale 时弹「另一台设备刚改过**Follow**，已同步最新版本…」，中文句子里嵌英文名。
- **根因**：`META_LABEL` 在模块加载那一刻就把 `tc("关注","Follow")` 解析成字符串，之后又被塞进
  中文模板；模块加载时语言还没定，那时拿到的是英文。
- **改法**：`META_LABEL` 只存 `["关注","Follow"]` 这样的原文对，新增 `metaLabel(name)` 在
  用到时才 `tc`；`metaFailToast` / `metaStaleToast` 两处改走它。
- 回归：`probe_follow_meta_stale.js`，toast 现为「另一台设备刚改过关注，已同步最新版本，请再操作一次」。

### 首屏加载态与失败口径（2026-12-02，未发版）

冷启动（首次安装 / 旧版本升上来）三条现象：页头十几秒空白、失败时页头仍说「刚刚更新」、
「刚刚更新」出现后卡片还要几秒才出来。三条同一处缺口：首屏路径没有状态机。

- **加 `_dp.booting` / `bootTotal`**：`ensureData` 起止按「当前视图依赖」记在途数据集，
  `statusText` 优先输出「加载中 n/N」；`switchView` 清空重数，`resetDataState()`（换源/改窗口/
  重置设置）一并清时间戳。上一次请求还挂着时也记一笔，切视图不会空白到请求回来。
- **首屏失败落页头**：`finishBoot()` 在本视图依赖全部 settle 后用 `setRefreshNote({fail})`
  写「N/M 失败」，不再出现「刚刚更新 + 模块全错误框」。
- **时间戳只在整视图就绪时前进**：新增 `_dp.dsAt` 记每条数据集自己的 `fetchedAt`，
  `stampFetchedAt()` 要求本视图依赖无在途、无错误才并进 `_dp.fetchedAt`。
- **没动既有的一层自动重试**：`callBoxGQL` 里超时/断连/回非 JSON 各自动重来一次（等 1.5s），429 按 Retry-After 退避最多 2 次，单次调用总预算 45s；本次没加也没减这层。指的是重试用尽、进错误态之后不再自己循环，等用户点「重试」。
- 回归：冷启动时序（加载中 1/4 → 2/4 → 刚刚更新，且只在模块齐了之后）、断源冷启动（2/4 失败）、
  冷启动中切视图（加载中 0/1）、status_refresh、refresh_scroll、read_inplace、mark_all_modal、
  batch_select、settings_switches、meta_stale 全过。

### 首页链路瘦身 + 共同出演头像（2026-12-02，未发版）

来源是一份交接文档（另一会话的参考实现），逐条核过之后只采纳了可复现的部分，其余口径被用户推翻重定。

- **批量场景查询去头像**：`BOX_SCENE_FIELDS` 改 `performers{as performer{id name gender}}`，实测 5 条
  `queryScenes` 的 `image urls 0B`（原先演员头像占响应体约七成，整屏 2.83MB → 0.80MB）。
- **35s 超时保留，只做「超时后不再残次重试」**：`retryWaitFor` 带上本次 timeout 参与判定，
  `now + BOX_SOFT_RETRY_MS + tmo >= ctx.deadline` 就直接放弃。拒绝过 15s 档（会被掐在下载中途），
  体积下来了也不调。失败态实测 46.2s → 35.0s。
- **共演头像一条别名查询补齐**：源站没有按批 ID 查演员的入口，用 `p0…pN` 把 N 个 `findPerformer`
  写进一条查询（96 位/条，实测 8.7KB、1.8–4.7s）。独立缓存 `coAvatar.v7`（TTL 12h、cap 200）。
  明确不做逐卡补图、不做失败标记、不拿 `boxPerfDetail` 当共演头像源。
- **场景弹窗点演员名的头像顺手填上**：复用 `boxPerfDetail`（本来就查年龄/国籍），一次请求取齐；
  库内演员走本地头像 + `birthdate` 算年龄，不再打源站。
- **批级失败隔离**：任一批 `queryScenes` 失败 → 整批不写缓存、页面只给错误 + 重试；已成功批留内存
  暂存（10min / 60 条），重试只补失败批，进度从命中数起跳。实测重试后只有 1 条 `queryScenes`。
- **缓存整族升 `.v7`**（场景 + `coAvatar`），不升会读到「一半条目有头像」的过渡数据。未升插件版本、未发布。
- 上线前踩掉的两个自造 bug：`coAvatarInvalidate` 放到 `cacheWrite().then` 会被异步写延后、删掉刚补好的
  头像（改成写之前同步作废）；多遍渲染 + 「本会话问过」标记导致重进页面头像永远补不上（改成按 host
  串行链，每遍渲染各自回填）。两条都记进 PITFALLS「首页查询链路」。
- 验法：`measure_home_timeline.py chain --phases baseline`（`p0` 一条、每条 `queryScenes` 头像 0B）、
  `probe_costar_avatar_batch.py`、批级失败注入脚本（阶段 A 只给错误、阶段 B 只补 1 条）。
- **数据缓存统一进 IDB（同日追改，用户定「只有页面偏好留 localStorage」）**：`coAvatar` 先搬，
  随后把 `owned.v1`（入库键集合）、`linked.v1`（库内演员快照）、`trendingPerf.g:<性别集合>`
  一起搬；键名不变、统一走新的 `idbJsonGet/idbJsonPut`，旧 localStorage 键首次读到就迁走并删除，
  `init()` 再加一遍 `migrateSmallCaches` 扫残留。localStorage 只剩偏好（`prefs`/`import.v1`/
  `notify`）与服务端镜像/页面状态（`follow`/`read`/`ignore`/`unread`/`poll`）。
  实测：冷启动 180 场景/123 演员、`p0` 一条 914ms、共演 7 张卡全有图；IDB 里 7 族记录齐全
  （场景四族 `.v7` + owned + linked + trendingPerf + coAvatar，除迁移进来的那份外都 gz）。
- **回归当场抓到一个 bug 并修掉（2026-12-02）**：`migrateLocalCaches()` 末尾漏了
  `return _cacheMigrateP`，首次调用返回 `undefined` → 调用方 `.then` 抛 TypeError →
  回退 localStorage（新版已空）→ 命不中 → 每次开页第一个读缓存的家族白拉一遍。表现：
  总览热重进多 1 条 TRENDING（218KB / 100 部），直接进「最新」页则是整份全量。补上 return 后
  热重进 0 条源站请求、卡片 1.08s 出来；冷启动仍是 5 条 `queryScenes`（头像 0B）+ `p0` 一条。

### 首屏状态链路分析（2026-12-02，当日随后修复，留档）

冷启动三条现象的初始定位：`_dp.refreshing` 只在 `doRefresh()` 里置；首屏失败只写 `_dp.err[k]`；
`fetchedAt` 取 max，任一数据集落地就盖章。冷启动请求数正常（`/graphql` 6 次，`queryScenes`×3），
20–29s 是代理链路的单次延迟，不是重复拉取。修法见上一条。

### 累计热度时间解耦（2026-12-02，A 方案）

用户实测发现：打开「热门 › 累计热度」会让整页页头变成「刚刚更新」，回总览不回退，重进插件却退回主数据时间。
要求：累计热度独立查询、独立更新，不参与页头「更新时间」窗口。

- 新增 `SECONDARY_DATASETS = { popular: 1 }`；`stampFetchedAt()` 先过滤掉次级数据集，
  只剩它时（正停在累计热度）直接 return，页头 `_dp.fetchedAt` 不动；`Math.max` 只进不退的语义保留。
- `bootPendingCount()` 同样过滤：拉累计热度时页头不闪「加载中 0/1」，加载反馈由内容区骨架负责。
- 子 tab 行右侧新增 `.ssd-dp-subtime`（`data-at` + `relTime`），纯文字「刚刚更新 / N 小时前更新」，
  **不加「榜单：」前缀、不给独立刷新按钮、不加提示文案**；`render()` 末尾与每分钟定时器各 `syncSubTime()` 一次。
  （位置当日又改成紧贴「发行时间」下拉右侧，见本节末尾追补。）
- 缓存照旧 12h（`popular.v7` 键里存的是范围 tag，换范围覆盖同键重查），命中则不查源站。

实测（部署到 `E:\stashAPP\plugins\k6cc\stashDiscover`）：删 `popular.v7` 后点累计热度 → 真发 1 条 POPULARITY，
全过程页头恒为「30 分钟前更新」（无「加载中」跳动），子 tab 右侧「刚刚更新」；切近期热门时间消失、切回恢复；
回总览、整页 reload 后页头仍是主数据时间。

**同日追补（用户：点了刷新就得真重拉）**：`doRefresh()` 的刷新键由「固定四族」改成
「四族 + 当前视图 `viewDataKeys`」去重，停在累计热度时页头显示 `更新中 n/5`，POPULARITY 真发 1 条、
`data-at` 前进、子 tab 回到「刚刚更新」；四族与累计热度都失败才写失败口径。
改前的表现是「缓存已经清了，累计热度列表和时间却都不动」，只有重进页面才重拉，看着像刷新没生效。

### 旧版本升级的缓存口径（2026-12-02，仅确认 + 留档，无代码改动）

- 场景四族（`newScenes/trending/popular/studios`）与 `coAvatar` 的键带 `.vN`，本轮 `CACHE_KEY_VER` 已从 6 升到 7；
  升级后首次打开 `sweepOrphanCaches()` 会同步清掉 localStorage 里的 `.v6`，再异步清 IDB 同名孤儿，
  所有数据按新版本重拉一遍——这是可接受的行为（用户 2026-12-02）。
- **关注 / 已读 / 忽略不会被清**：它们不在 `CACHE_KEY_TAIL_RE` 的五族白名单里，键也不带 host
  （`SSD:dp:follow.v1` / `read.v1` / `ignore.v1`），而 `cacheInvalidate(host)` 只删
  `SSD:dp:<host>:` 前缀；服务端 `plugin-data/stashDiscover/meta-*.json` 是权威副本。
- 实测（测试实例）：塞两个假的 `...:newScenes.v6` / `...:trending.v6` 后 reload → `.v6` 清零；
  `follow.v1`（1264B）/`read.v1`（421B）字节数与内容一致，`meta-follow.json` mtime 不变，
  关注页仍「5 位关注 · 55 部未读」。


**同日再追补（用户：时间放到时间窗口下拉右侧）**：`.ssd-dp-subtime` 去掉 `margin-left:auto`，
改为紧跟 `ssd-range` 之后（`headrow` 的 `gap:12px` 提供间距），翻页仍由它自己的 `margin-left:auto` 贴最右。
实测桌面 1310px：下拉右边界 350 → 时间 362，同一行；420px 窄屏仍同一行（下拉 171 → 时间 183），翻页换行后贴右。

### 发现页设置跨设备（2026-12-02，用户：存到 data 文件夹）

用户要求：已忽略 / 性别偏好 / 入库默认字段 / 通用 / Whisparr 这些设置都算跨设备偏好，改存到 data 文件夹。
现状核对：前两项早就在 `plugin-data/stashDiscover/`（`meta-ignore.json` / `meta-gender.json`，v2.9.4 起）；
真正还只在本机的是入库默认字段、通用/筛选/角标/上限/模块、Whisparr 档案与通知开关。

- 后端 `META_NAMES` 加 `prefs`；前端新增 `SSD.dpSharedPrefs`（主 JS），文档形状
  `{ prefs, import:{scene,performer}, notify }`，落 `meta-prefs.json`，沿用同一套 rev/原子写。
- 读：进发现页时 `sync()` 拉一次，服务器有就以服务器为准写进 localStorage 镜像；页面挂载等它（最多 4s），
  避免先按本机旧值查一轮再按服务器值重查。列表过滤仍同步读镜像。
- 写：`dpSetPrefs` / 入库字段 / 通知开关 → 本机立即生效 + 200ms 合并整份上传；**值没变不上传**。
  冲突（rev 落后）→ 拉服务器那份、只把本次改的字段盖上去再写一次；仍失败 toast，说明「本机生效、未同步、下次以服务器为准」。
- 明确不动：忽略 / 关注 / 性别 / 已读各自一份（忽略可到几百 KB，关注只有几 KB，合成一份会让每次点关注重传整包）。

实测（测试实例）：删掉 `meta-prefs.json` 首次进设置页 → 本机这份被上传（含 import/notify）；
模拟另一台设备把 `recentDays=45`、`mode=list` 写进文件 → 重载即回显；
再制造 rev 落后并改 `recentDays=60` → 服务器同时保留对方的 `perPage=12` 与本次的 60；
清空 localStorage 的 `prefs/import/notify` 三键重载 → 全部从服务器恢复（`director=false`、`notify=0` 也在）。
重进页面 rev 不再自增；连续改两次回看窗口只产生一次写（最终值 64）。

**同日收窄（用户：角标/上限/总览模块没说同步，筛选无所谓）**：改成白名单，只同步
`source` / `recentDays` / `notifyPreviewScenes` / `whisparrProfile` + `import` + `notify`；
角标位置、总览与列表上限、总览模块、排序/每页/视图模式、筛选全部留在本机。
上传与采纳都按白名单裁剪，旧文件里多出来的键会在下一次写时自动消失。
实测：改角标位置/每页/模块 → 服务端 rev 不动；改回看窗口 → 文件里只剩四个 prefs 键。

**同日再收（用户：筛选按作用范围也该落库；没发过版，旧值兜底全清）**：

- 筛选两项 `tagButton` / `askTags` 进白名单 —— 它们作用在演员页的发现 tab，发现页关着时也生效，
  值可能在没开发现页的那一端被改过，所以按「设置」对待。
- 同步起点从 discover.js 前移到主 JS：演员页 / 插件页加载时 `SSD.dpPrefsSync = sharedPrefsSync()`，
  发现页 `init()` 复用同一个 Promise（没有才自己拉）。这样发现页关掉、discover.js 不加载时，
  发现 tab 也已经拿到服务器那份。
- 清掉「未发版、无旧用户数据」前提下的全部旧值分支：`migratePreviewPref()` 及调用、
  `sharedPrefsAdopt` 里的 `skipPreviewNotify` 迁移、角标统计里旧 key 兜底读、
  `importStore` 的 `performers` 布尔（true/false）兼容、入库字段弹窗的布尔归一、
  `resolveSource` / 设置页回显里「旧版存 box name」的迁移注释。保留的只有当前格式：
  `performers` 三态字符串、`notifyPreviewScenes` 布尔、`source` = endpoint。
- 实测（rev 26 基线）：设置页关「标签按钮」→ rev 23 且 `prefs.tagButton=false`；开「问源站」→ rev 24；
  文件改成 `tagButton=true, askTags=false, recentDays=33` 并 rev+1 → 重载镜像与两个开关同步回显，
  本机的 `rows`/`mode` 未被覆盖；回看窗口改回 30 → rev 26；重载 rev 不动；
  直接 patch 非白名单键（`rows`/`perPage`）→ rev 仍 26。


### 发现页刷新失败的界面口径（2026-12-02，用户三问后定稿）

用户问：手动刷新清缓存是否正常（是，预期）；刷新失败旧卡该不该留；缓存最长多久。实测定下三条：

- **手动刷新失败不再炸卡**：保留 `_dp.d[k]`、模块 `is-stale` 常驻 `.5`（不用 `is-busy`，那会带转圈）、
  页头红字「刷新失败」常驻到全部成功；有数据的模块顺手清 `err[k]`，旧卡可继续点开弹窗。
  开刷仍 `cacheInvalidate` 清源缓存，所以重开页面就是无卡 + 错误框（符合「失败直到刷新网页才清空」）。
- **静默刷新（SWR 后台）失败只给弱提示**：不删数据、不降暗，页头灰字「6 天前快照 · 更新失败」。
  `bgRefresh` 失败是 resolve `null` 不是 reject，`ensureData` 里要单独判 `r.refresh === null`。
- **文案压到极短**：`statusText()` fail 分支只返回 note（去掉时间戳后缀），中英都过 320px 单行
  （「6 天前快照 · 更新失败」120px / "6d-old snapshot · update failed" 169px）。
- 顺带：`staleAgeLabel()` 取最旧 `dsAt` 报年龄；`finishBoot` 只在无数据时写 `N/M 失败`。

实测：6 天缓存断网可看可点；8 天缓存（>7d）0 卡报错；手动失败 19 卡灰、切视图 24 卡仍灰、
恢复网络刷新即清灰；静默失败 19 卡正常亮度 + 灰字；演员页「发现」tab（手动失败 0 卡 + 错误框）
经用户确认为预期，未动。

**发版 v2.9.6（2026-12-02，用户确认）**：版本号只动 stashDiscover.yml / stashDiscover.js / 根 README 表 / 插件 README 头部；插件 README 补「缓存与刷新失败」一节，权限与设置项未变。

### 最新-预告默认日期升序（2026-12-02）

用户：预告默认「发布日期升序」，可改，刷新网页后回到升序。实现为会话级 _dp.previewSort（初值 date-asc）：预告子 tab 的排序不写 prefs.sort，离开/切子 tab 保留本次选择，重开页面重置；ffectiveSort() 统一给渲染与下拉取值，已发布仍用原偏好。实测：进预告 date-asc、首卡 2026-12-03；改 date-desc 首卡 2026-12-29 且 prefs.sort 未变；重载后回 date-asc；切已发布仍为原 title 排序。

**发版 v2.9.7（2026-12-02，用户确认）**：只含「预告默认发布日期升序（会话内）」一项；版本号同步 stashDiscover.yml / stashDiscover.js / 根 README 表 / 插件 README 头部，权限与设置项未变。

## 忽略记录本地只存 id 集 + 配额各 1 万 + 管理页服务端分块（v2.9.35，2026-12-10）

用户主线：把「已忽略」从「本地存整份记录 + 镜像预算」改成「本地只存 id 集」，配额一步到位
各 1 万，管理页分块向服务端取数。中途拍板：配额不用 8000（单类恢复全部本就安全，8000 唯一
价值是按字节切批已经覆盖的余量）、不前后端分离、不搬 IDB、`backfillPerformers` 直接删。

- **本地 v3**：`SSD:dp:ignore.v3` 只存 id，1 万 + 1 万 = 780 KB（整份记录 5.5 MB 的 1/7）。
  删掉 `IGNORE_MIRROR_CHARS` / `SSD:ign:mirrorFull` / `ignoreMirror` / `ignoreTrim`。
- **配额各 1 万**，淘汰只在服务端（本地无 `at`），`droppedKeys` 回传、前端照删。
- **管理页服务端分块**：`meta_query` 一块 96 行（24/48/96 三档都整除），三态，搜索走服务端
  `ign_norm`。原来「管理页零请求」的口径作废。
- **整表写按 300 KB 字节切批**：顺带修掉「`pendingCount > 5000` 当导入代理信号 → 转 putAll」
  的缺陷（配额 1 万时「恢复全部」正好 10000 条会掉进去，body 变 2.4 MB 必 413）。
- **实测发现并修掉 v2 → v3 迁移丢名单**：两处都按 `eps.scenes` 取值，而 v2 层级是
  `eps → endpoint → 类型`，升级会把整份旧名单读成空。新增 `ignFlatGrouped`。
- 删 `backfillPerformers` 与 `ssd:ign-enriched`；导出改异步拉整份；导入支持部分成功。

实测（测试站 CDP，1 万 + 1 万）：开页 1 次 `limit=0`（131 B / 541 ms）、96 行 29.7 KB / 371 ms、
`idsOnly` 780 KB / 413 ms、恢复全部 1 万 3 批 1,537 ms、导入 6,000 条 6 批 2,259 ms、
导出 1 次 `meta_get` 387 ms、满额淘汰 `dropped=1`、手改 rev 模拟另一设备后 stale → adopt → 重放成功。

**同日补做：`limit=0` 改读文件头**。用户注意到「同一 tab 每 5 分钟会再问一次 rev」，判断即使只省
本地开销也值得改；查代码确认没有定时器，只在切回插件 tab 且超过 5 分钟时触发。`meta_save` 写入
顺序固定（`rev / updatedAt / data`），rev 永远是第一个键 → 读 96 字节够用，净解析成本
64.3 ms → 9.8 ms（余下 0.33 s 全是插件进程固定开销，对照 `meta_get prefs`）。第一版只读头会在
「头部 `{"rev":500` 完整、后面被截断」的半截文件上返回可疑 rev，与「坏文件当空并从空重建」的
保护相反 → 补了文件尾 `}` 校验。实测改直连 GraphQL 调 `runPluginOperation`（不吃浏览器波动），
一致性 8 项全过（peek 与整份 rev 一致、改文件 rev 后立刻跟到、缺文件/坏文件回退 rev 0 并留 `.bad`）。
