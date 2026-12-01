# SceneBackfill 脚本总览

> 插件状态机、规则口径与实测坑见 [`NOTES.md`](NOTES.md)。通用工具（`plugin_op.py` / `state_snapshot.py` / `deploy_plugin.py` / `ui_probe.py`）在 testkit 根目录，不在此目录。

| 脚本 | 用途 | 跑法 | 实例 / 副作用 |
|---|---|---|---|
| `sf_verify.py` | 一键验收：selftest（下载器/双目录/库路径/空间/索引器/后台认证）+ 规则回读 + 下载器连接 + 守护心跳 + `state.json` 状态机巡检 | `python sf_verify.py`；`--skip selftest,progress`；`--with-worker-start`（额外拉起守护并等心跳）；`--data-root <dir>` | 需要实例；**只读**（不存规则、不启停守护、不写 state）。退出码 1 = 有 FAIL |
| `scripts/dl_compat.py` | 下载器兼容矩阵：本地起假 qB / 假 aria2 JSON-RPC / 假 Motrix Server，import 插件真实下载器类，验状态映射、暂停续传、失败重试方法 | `python scripts/dl_compat.py --plugin <仓库路径>` | **不需要实例、无副作用**；内置 18 项断言。假 qB 的 `/api/v2/app/version` 必须回纯文本（回 JSON 带引号会让 `_new_api` 判错版本）；假 Motrix 的 `_norm()` 要容忍 `<kind>:<name>` 重复前缀 |
| `scripts/idx_compat.py` | 索引器兼容：Jackett `&cat=6000` 生效 + 带/不带 cat 条数对比；Prowlarr `categories=6000`（`--fake` 起假端点收请求体） | `python scripts/idx_compat.py --mode jackett --url <u> --key <k> --query ABF-397`；`python scripts/idx_compat.py --mode prowlarr --fake` | Jackett 模式需要真实实例（只读查询）；Prowlarr 模式不需要 |
| `scripts/path_matrix.py` | 入库路径矩阵：在库里造随机内容视频，用正斜杠 / 反斜杠 / 双斜杠 / 尾斜杠四种拼法各调一次 `scan_and_find_many`，验证都认回同一个 file id；不存在的文件（GHOST）不许误认且报错要带绝对路径与目录实况；Windows 上大小写变体要认得回 | `python scripts/path_matrix.py --plugin E:\Temp\stash-jav-tools\SceneBackfill` | **需要实例**（可写库，测试后自清）；会写 `E:\Temp\测试库` 下临时文件并删掉 |
| `scripts/sf_fake_logic.py` | **造假数据·离线逻辑层**：把插件后端当模块 import，数据目录指到临时目录、下载器换假对象，验 `clearfail` / `done clear` / `remove_missing` / `remove` 多选 / `collect_progress` 的 ready·error 映射 / 推送设置批量落盘 / `bootstrap` 三份本地读 / 自检三态（测不到容量 → `state=unknown` 且不把总览打成失败）/ 两档排序偏好词表（切分去重、空表归一、徽章认词表、勾不勾的加减分、保存时按新词表重算 tag） | `python tests/SceneBackfill/scripts/sf_fake_logic.py` | **不需要实例、零副作用**；内置 83 项断言。改后端语义（移除 vs 删除）先跑它 |
| `scripts/sf_fake_ui.py` | **造假数据·UI 层**：在 Stash 里建 9 个「只有元数据」的临时场景，改 state 成 matched/pushed/imported/ignored，再用 CDP 打真页面：自检面板、三视图条按钮、多选默认动作、全选、多选删除、页面批量删除、任务丢失按钮态、confirm/toast 文案 | `python tests/SceneBackfill/scripts/sf_fake_ui.py`；`--cleanup` 只清残留假场景；`--width/--height` 换视口 | **需要实例 + 调试 Chrome**；会临时改写 `state.json` 与建/销场景，跑完还原（逐字节比对）并销毁。**前置：守护必须停** |
| `scripts/sf_probe.py` | **页面 DOM 探针**（只读取证）：`rows` 每行徽章文本/五栏盒/行高/clip、可多宽度批量；`chips` 设置页分辨率与格式 chips（`*` = 已选）与当前 `resolution` 规则行；`pending` 待处理/入库行标题与徽章；`nav` 导航角标（标签名 / `data-n` / `::after` / 盒位置 / `data-nav` 主题接管）；`title-compare` 列表标题 vs 卡片标题 computed；`appurl` 把 `appUrl()` 抽到 node 里跑反代子路径用例 | `python scripts/sf_probe.py rows --tab 下载 --sizes 1575,1000,760`；`python scripts/sf_probe.py chips`；`python scripts/sf_probe.py nav`；`python scripts/sf_probe.py appurl` | **需要调试 Chrome + 实例**（`appurl` 只要 node）；**只读、不截图、不改 state**。每次先 `navigate` 再量（CSS/JS 有缓存） |

## 判读

- `state 巡检` FAIL 的常见来源：未知 status、`pushed/downloaded/importing` 缺 `chosen.hash`、记录 `id` 与键不一致、`daemon.stopping` 残留但 `pid=0`。
- `守护进程` 默认只读取状态，未运行记为 WARN 而非 FAIL；发版前要确认常驻时加 `--with-worker-start`。
- 改状态做 UI 验证仍用根目录 `state_snapshot.py`（先 `snap` 再动），不要用本脚本。
- `sf_probe.py rows` 读法：同一宽度下每行的 `others/state/act` 左右缘必须完全一致（不一致 = 栅格被 `auto` 或内容撑宽污染）；`clip` 非 0 即内容被裁，按 bug 处理；徽章折两行时 `others` 高约 41.3，只要整行 `rowH` 仍在 `4*19+16=92` 内就没裁。
- 实测数字必须带视口。`Emulation.setDeviceMetricsOverride` 的 `width` 就是 `innerWidth`；换宽度后要等 0.4–0.7s 让栅格重排再量。

## 假数据回归（sf_fake_logic + sf_fake_ui）

两层各管一段，别指望一层包打天下：

| 层 | 能验 | 验不了 |
|---|---|---|
| `sf_fake_logic.py`（离线，假下载器） | 三类动作的状态迁移：`clearfail` 只摘失败标记、`done clear` 只删 imported、`remove_missing` 记录留着回 matched/captured、多选 `remove` 落搁置且 `delete_files=False` | 前端渲染、按钮显隐、多选默认动作 |
| `sf_fake_ui.py`（真实例，假 state） | 自检面板、三视图条按钮集合、多选默认动作、全选/反选、多选删除只落选中、页面批量删除、confirm/toast 文案、任务丢失组与按钮可用态 | 「待入库」「入库失败」两组的**行**要下载器里真有已完成种子才算得出来，假 state 造不出；这两行只验按钮禁用态，行为交给 `sf_fake_logic.py` 的 `collect_progress` 用例 |

假数据两条硬规矩（都踩过）：

1. **动 `state.json` 前先把页面停到 `about:blank` 等 2–3 秒。** 页面每次刷新都会发 `capture`，它拿的是调用开始时的整份快照；在飞的时候你改文件，几秒后它整个 `scenes` 写回去，记录会被冲成一行不剩的 `captured`（搜索历史、`chosen`、`content` 全没）。`sf_fake_ui.py` 里封装成 `Driver.park()`，还原前后各调一次。
2. **还原必须逐字节比对**，不是「copy 完就算还原」。`sf_fake_ui.py` 现在还完会 `filecmp` 校验，不一致就把 `.sf-fake.bak` 留着报 FAIL，别手工删。

造的临时场景标题统一前缀 `SF-FAKE-`，`--cleanup` 只按这个前缀销毁，不会碰真场景。

截图：`sf_fake_ui.py` 默认写 `stash-testkit/shots/`（`--shots` 可换），该目录已在根 `.gitignore` 里，**每次跑都重拍、不提交**；要看图就当场看，别往里塞手工截图。
