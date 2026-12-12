"""
stashDiscover backend

Handles Jackett resource search and downloader push (qBittorrent / Motrix).

Results are written to cache/<kind>-<rid>.json inside the plugin directory and
picked up by the frontend over the plugin's own asset route. They are NOT sent
through the Stash log: that channel is a 30-entry ring buffer and truncates any
line over 64KB, so large payloads silently disappeared.

Modes:
  search          — Jackett Torznab search, args: query
  push_download   — push a torrent to the downloader,
                    args: magnet / link (Torznab download URL), (optional) savepath
  meta_get        — read the shared metadata file (follow / ignore / gender / read)
  meta_put        — replace it, args: rev (int), data (object)
  meta_patch      — merge read marks, args: rev (int), add (object), cut (int ms)
  meta_merge      — merge ignore records, args: rev (int), add {scenes,performers}, del [kind:key]
  meta_reset      — delete all shared metadata files (plugin reset)
"""

import sys
import json
import os
import re
import time
import shutil
import base64
import hashlib
import datetime
import unicodedata
import urllib.request
import urllib.parse
import urllib.error
import xml.etree.ElementTree as ET

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
# Stash 把 args 以 UTF-8 写进 stdin，但 Windows 下 sys.stdin 默认按本地代码页
# （中文系统 cp936）解码：中文/日文搜索词要么直接 UnicodeDecodeError，要么被
# surrogateescape 变成孤立代理项（U+DC80..DCFF），一路传到
# urllib.parse.quote() 才炸成 "surrogates not allowed"（论坛实测日文标题）。
# 必须显式按 UTF-8 解码 stdin —— stdout/stderr 早就这么做了，只有 stdin 漏了。
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")

_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)

PLUGIN_ID = "stashDiscover"
# 单次搜索下发给前端的条数上限。operation 通道没有日志的 64KB 行上限；
# UI 仍然分页渲染，200 只是"能一次拿全"，不是"一屏显示 200 条"。
SEARCH_RESULT_LIMIT = 200
# Torznab 标准分类树里 6000 = XXX，Jackett 的 cat 与 Prowlarr 的 categories 都认。
# 自由文本查询会被索引器按词 OR 展开，「标题只沾一个词」的无关条目也会回来；
# 在查询层先挡掉非成人分类，比事后在本地筛更省流量。与 SceneBackfill 同口径。
ADULT_CATEGORY = "6000"


def _safe_text(s):
    """去掉 JSON 里可能夹带的孤立代理项。

    Windows 上按本地代码页解码过的字符串会带 U+DC80..DCFF，这种字符没法编码成
    UTF-8：拼进 URL 会让 urllib.parse.quote 抛 UnicodeEncodeError，写进结果又会
    让 json.dumps 出错。这里统一换成 '?'，宁可搜不到也不整条失败。
    """
    if not isinstance(s, str):
        return s
    try:
        s.encode("utf-8")
        return s
    except UnicodeEncodeError:
        return s.encode("utf-8", "replace").decode("utf-8")


class StashInterface:
    def __init__(self, fragment):
        self._fragment = fragment
        conn = fragment.get("server_connection", {})
        # Go marshals StashServerConnection without json tags (capitalized keys)
        self._scheme = conn.get("scheme") or conn.get("Scheme") or "http"
        self._host = conn.get("host") or conn.get("Host") or "localhost"
        # Stash may report its bind address (0.0.0.0 / ::) which is not
        # connectable on Windows (WinError 10049) — normalize to loopback
        if self._host in ("0.0.0.0", "::", "[::]", ""):
            self._host = "127.0.0.1"
        self._port = conn.get("port") or conn.get("Port") or 9999
        self._apikey = conn.get("apikey") or conn.get("ApiKey") or ""
        # Stash authenticates plugin processes via a signed session cookie,
        # not an API key
        cookie = conn.get("SessionCookie") or conn.get("sessionCookie") or {}
        cname = cookie.get("name") or cookie.get("Name") or ""
        cvalue = cookie.get("value") or cookie.get("Value") or ""
        self._cookie = f"{cname}={cvalue}" if cname and cvalue else ""
        self._args = fragment.get("args", {}) or {}

    def _gql(self, query, variables=None):
        url = f"{self._scheme}://{self._host}:{self._port}/graphql"
        payload = {"query": query}
        if variables:
            payload["variables"] = variables
        data = json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self._cookie:
            headers["Cookie"] = self._cookie
        if self._apikey:
            headers["ApiKey"] = self._apikey
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Stash GraphQL request failed (HTTP {e.code})") from e
        if body.get("errors"):
            raise RuntimeError(f"GQL error: {body['errors']}")
        return body.get("data", {})

    def get_mode(self):
        return self._args.get("mode", "")

    def get_arg(self, key, default=""):
        v = self._args.get(key, default)
        if isinstance(v, dict):
            return v.get("str", default)
        return v

    def get_arg_raw(self, key, default=None):
        """不看 str/int 包装的原始值：meta_put 要收整块 dict。"""
        return self._args.get(key, default)

    def get_plugin_config(self):
        # configuration.plugins 是 PluginConfigMap（JSON 对象，key=插件ID，value=设置），不带 subfields
        data = self._gql("query{configuration{plugins}}")
        plugins = ((data.get("configuration") or {}).get("plugins")) or {}
        return plugins.get(PLUGIN_ID, {})


def log_info(msg):
    print(f"\x01i\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)

def log_warn(msg):
    print(f"\x01w\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)

def log_error(msg):
    print(f"\x01e\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)

# ─── 结果通道：stdout → runPluginOperation 的返回值 ───────────────────────
# 旧做法把结果打成一行 [SSD_RESULT] 到 stderr，前端用 query{logs} 捞回来。
# 那条通道实测三处硬伤：
#   1. logs 是环形缓冲，只留 30 条 —— Jackett 慢查询期间别的日志一刷就没了
#   2. 单行超过 64KB 被 Stash 截断 —— 长标题 + 多 tracker 很容易擦线
#   3. 两者都不报错，前端只能看到"没收到结果"
# 也试过写文件走插件静态资源路由（ui.assets: /: .），但实测那个目录
# **匿名可读、可列目录** —— /plugin/stashDiscover/assets/cache/ 匿名 200 并列出
# 全部结果文件名，搜索结果里的种子标题与下载链接就成了公开资源。该方案作废。
# 现在走 Stash 官方的 runPluginOperation：stdout 输出一条 {"output": ...}，
# 由 GraphQL 原样返回前端。通道本身要会话、没有截断、不需要轮询。
def emit_result(obj, quiet=False):
    # quiet=True 只给首屏必发的 meta_get 用：一次刷新要读 ignore / prefs / follow / read
    # 四份本地文件，每份成功打一行 Info 就是 4 条噪声，而失败路径另有 log_warn。
    # 其余都留 Info —— 那些要能在日志里确认跑过、回来了几条。
    # 行首带 mode（写入类再带 meta 名），"result → ok" 这种看不出在干什么的写法不用了。
    if not quiet:
        mode = obj.get("mode") or ""
        tag = (mode + " " + obj["name"]).strip() if obj.get("name") else mode
        tag = tag or "result"
        n = len(obj.get("results") or [])
        if mode == "meta_patch":
            tail = f"→ ok (+{obj.get('added') or 0}/-{obj.get('pruned') or 0})"
        elif mode == "meta_merge":
            tail = f"→ ok (+{obj.get('added') or 0}/-{obj.get('deleted') or 0}/drop {obj.get('dropped') or 0})"
        elif mode == "meta_query":
            tail = f"→ {len(obj.get('rows') or [])} of {obj.get('total') or 0}"
        elif n:
            tail = f"→ {n} items"
        else:
            tail = "→ ok"
        log_info(f"{tag} {tail}")
    print(json.dumps({"output": obj}, ensure_ascii=False), flush=True)

def emit_error(msg):
    log_warn(f"error → {msg[:200]}")
    print(json.dumps({"error": msg}, ensure_ascii=False), flush=True)


# ─── 共享元数据（关注 / 忽略 / 性别偏好 / 已读 / 设置）────────────────────
# 关注名单以前只活在 localStorage：换设备、换浏览器就没了（论坛 #63）。这里把它
# 落到 plugin-data/stashDiscover/ 下，所有设备读同一份。
# 后端对内容不透明：结构由前端定，后端只保证原子写、版本号自增、大小上限。
# 不写进插件目录、也不走 ui.assets —— 那个目录匿名可读可列（见上面 emit_result 的注）。
# 按写入频率与体积分开存（meta-follow / ignore / gender / read / prefs）：
# 忽略记录可以到几百 KB，关注只有几 KB，合成一份会让每次点关注都重传整包；
# prefs 是发现页设置（入库字段 / 通用 / Whisparr / 通知），几 KB，改动频繁但都是碎片写。
META_NAMES = ("follow", "ignore", "gender", "read", "prefs")
META_MAX_BYTES = 8 * 1024 * 1024   # 单份上限，防写错东西把磁盘塞满
# 忽略名单的条数口径（与前端 IGNORE_MAX_PER_KIND 一致）：场景 / 演员各 10000 条。
# 2026-12-10 起前端本地只存 id 集（约 400KB），不再由「镜像装得下」反推配额，
# 因此放到 1 万：满额 1 万 + 1 万约 4.7MB 文件，8MB 的 META_MAX_BYTES 仍留 3.3MB 余量。
IGNORE_MAX_PER_KIND = 10000
IGNORE_MERGE_MAX = 5000            # 单次增量合并的条数上限，防调用方把整包当 patch
# meta_query 单页上限：管理页一次取一块 96 行，留一倍余量给「一屏加大」的用法。
META_QUERY_MAX = 200


def config_dir():
    """Stash 配置目录：往上找到带 config.yml 的那层（与 SceneBackfill 同口径）。"""
    p = _PLUGIN_DIR
    for _ in range(6):
        p = os.path.dirname(p)
        if os.path.isfile(os.path.join(p, "config.yml")):
            return p
    return None


def meta_path(name):
    base = config_dir() or os.path.dirname(_PLUGIN_DIR)
    d = os.path.join(base, "plugin-data", PLUGIN_ID)
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, f"meta-{name}.json")


def meta_empty():
    return {"rev": 0, "updatedAt": 0, "data": None}


# meta_save 的写入顺序固定为 rev / updatedAt / data，所以 rev 永远是文件第一个键。
# 只问「现在是第几版」时读前 96 字节就够：满额 5.5MB 的忽略表整份 json.load 约 60ms，
# 读文件头不到 1ms（2026-12-10 实测，见 docs/dev/stashdiscover）。
_REV_HEAD = re.compile(r'\s*\{\s*"rev"\s*:\s*(\d+)')


def meta_peek_rev(name):
    """只读文件头取 rev，顺带确认文件尾是 `}`。

    取不到（不存在 / 空 / 头部不是 rev 开头 / 尾部不是 `}`）返回 None，由调用方回退
    meta_load。尾部校验是必需的：meta_save 走 tmp+fsync+replace，正常不会有半截文件，
    但磁盘故障或手工改坏会留下「头部 rev 完整、后面被截断」的那种 —— 那时必须让原路
    接手，才能照旧留 .bad 现场并从空重建，而不是拿着一个可疑 rev 继续用。
    """
    p = meta_path(name)
    try:
        size = os.path.getsize(p)
        with open(p, "rb") as f:
            head = f.read(96)
            if size > 96:
                f.seek(size - 64)
                tail = f.read()
            else:
                tail = head
    except OSError:
        return None
    m = _REV_HEAD.match(head.decode("utf-8", "ignore"))
    if not m or not tail.decode("utf-8", "ignore").rstrip().endswith("}"):
        return None
    return int(m.group(1))


def meta_load(name):
    p = meta_path(name)
    try:
        with open(p, "r", encoding="utf-8") as f:
            doc = json.load(f)
    except FileNotFoundError:
        return meta_empty()
    except (OSError, ValueError) as e:
        # 坏文件不静默覆盖：留一份 .bad 现场，再当空文件处理（rev 0）。
        try:
            os.replace(p, p + ".bad-" + str(int(time.time())))
        except OSError:
            pass
        log_warn(f"{os.path.basename(p)} unreadable ({e}); kept a .bad copy, starting empty")
        return meta_empty()
    if not isinstance(doc, dict) or not isinstance(doc.get("rev"), int):
        log_warn(f"{os.path.basename(p)} has no integer rev; treating as empty")
        return meta_empty()
    doc.setdefault("updatedAt", 0)
    return doc


def meta_save(name, rev, data):
    doc = {"rev": rev, "updatedAt": int(time.time() * 1000), "data": data}
    p = meta_path(name)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)
    return doc


def meta_name_arg(stash, zh):
    name = str(stash.get_arg_raw("name", "") or "").strip().lower()
    if name not in META_NAMES:
        emit_error(_t(zh,
                      f"未知的共享数据名：{name or '(空)'}，只能是 {' / '.join(META_NAMES)}",
                      f"Unknown shared-data name: {name or '(empty)'}; expected one of {' / '.join(META_NAMES)}"))
        return None
    return name


def do_meta_get(stash, zh=True):
    name = meta_name_arg(stash, zh)
    if not name:
        return
    doc = meta_load(name)
    emit_result({"mode": "meta_get", "name": name, "rev": int(doc.get("rev") or 0),
                 "updatedAt": int(doc.get("updatedAt") or 0),
                 "data": doc.get("data")}, quiet=True)



# ─── meta_query：管理页按块取数 + 服务端搜索（2026-12-10）────────────────
# 为什么不在前端算：本地只存忽略 id 集之后，管理页没有 title / 封面可渲染，
# 字段只能回服务端拿；若仍旧 meta_get 整份，一次进页就是 4.7MB，分块后一屏 96 行约 25KB。
# 归一化口径必须与前端 ignNorm（discover.js:7065）逐字一致 —— 同一个关键词在本地
# 与服务器给出不同结果是最难查的那类 bug（全角/分隔符/大小写）。
_IGN_SKIP = re.compile("[\\s\u00b7\u3001\uff0c,\u3002/\\-\u2014_\u30fb]+")


def ign_norm(value):
    if not value:
        return ""
    return _IGN_SKIP.sub("", unicodedata.normalize("NFKC", str(value)).lower())


def ign_hay(kind, rec):
    """搜索用的一整串：场景 = 标题+番号+工作室+演员名，演员 = 名字+别名。"""
    if kind == "performers":
        parts = [rec.get("name")] + list(rec.get("alias_list") or [])
    else:
        parts = [rec.get("title"), rec.get("code"), rec.get("studio")] + list(rec.get("p") or [])
    return ign_norm(" ".join(str(x) for x in parts if x))


def do_meta_query(stash, zh=True):
    """分块读忽略名单：offset / limit 切片 + 服务端搜索，只回这一块。

    三种用法：
      · 常规：kind + offset + limit(<= META_QUERY_MAX) -> {rows, total, rev, trimmed}
      · limit=0：只回 {rev, trimmed, total}，给开页 rev 校验用（不用拉整份）
      · idsOnly：只回按源分组的 id 集（满额约 400KB），给本地重建用
    """
    name = meta_name_arg(stash, zh)
    if not name:
        return
    if name != "ignore":
        emit_error(_t(zh, "meta_query 只支持 ignore", "meta_query only supports ignore"))
        return
    kind = str(stash.get_arg_raw("kind", "scenes") or "scenes").strip().lower()
    if kind not in ("scenes", "performers"):
        emit_error(_t(zh, "meta_query 的 kind 只能是 scenes / performers",
                      "meta_query kind must be scenes or performers"))
        return
    try:
        offset = int(stash.get_arg_raw("offset", 0) or 0)
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(stash.get_arg_raw("limit", 96) or 0)
    except (TypeError, ValueError):
        limit = 96
    limit = max(0, min(limit, META_QUERY_MAX))
    ids_only = bool(stash.get_arg_raw("idsOnly", False))
    q = _safe_text(stash.get_arg_raw("q", "") or "")
    qq = ign_norm(q)

    # 只问 rev（limit=0、无搜索、不取 id 集）：读文件头即可，不解析整份。
    # 前端这条路径只读 rev；trimmed / total 在这里回 0（不保证），要真值请用 limit>0。
    if not limit and not qq and not ids_only:
        peek = meta_peek_rev(name)
        if peek is not None:
            emit_result({"mode": "meta_query", "name": name, "ok": True, "rev": peek,
                         "trimmed": 0, "kind": kind, "total": 0, "peek": True}, quiet=True)
            return

    doc = meta_load(name)
    data = doc.get("data") if isinstance(doc.get("data"), dict) else {}
    rev = int(doc.get("rev") or 0)
    trimmed = int(data.get("trimmed") or 0)
    bag = data.get(kind) if isinstance(data.get(kind), dict) else {}

    if ids_only:
        emit_result({"mode": "meta_query", "name": name, "ok": True, "rev": rev,
                     "trimmed": trimmed, "idsOnly": True, "ids": _meta_ids(data)}, quiet=True)
        return

    hits = []
    for k, rec in bag.items():
        if not isinstance(rec, dict):
            continue
        if qq and qq not in ign_hay(kind, rec):
            continue
        hits.append((int(rec.get("at") or 0), str(k), rec))
    # at 倒序；同一时间戳按 key 排，保证同一页两次请求顺序稳定（用户翻页不会跳条）
    hits.sort(key=lambda t: (-t[0], t[1]))
    total = len(hits)

    if not limit:
        emit_result({"mode": "meta_query", "name": name, "ok": True, "rev": rev,
                     "trimmed": trimmed, "kind": kind, "total": total}, quiet=True)
        return

    rows = []
    for _at, k, rec in hits[offset:offset + limit]:
        row = {"key": k}
        row.update(rec)
        rows.append(row)
    emit_result({"mode": "meta_query", "name": name, "ok": True, "rev": rev,
                 "trimmed": trimmed, "kind": kind, "total": total,
                 "offset": offset, "limit": limit, "rows": rows})


def _meta_ids(data):
    """记录表 → 按源分组的 id 集：{scenes:{ep:[sid]}, performers:{ep:[sid]}}。

    只给两条「本来要回整份」的路径用：stale 回传、idsOnly 重建。
    1 万 + 1 万条时整份 4.7MB，id 集只有约 400KB —— 前端等的是「哪些键还有」，
    不需要标题封面。
    """
    out = {"scenes": {}, "performers": {}}
    for kind in ("scenes", "performers"):
        bag = (data or {}).get(kind) if isinstance((data or {}).get(kind), dict) else {}
        for k in bag.keys():
            ep, _, sid = str(k).rpartition(":")
            out[kind].setdefault(ep, []).append(sid)
    return out


def _oserror_reason(e):
    """把写入失败的 OSError 说成用户能判断的原因（前端会原样带到 toast）。"""
    win = getattr(e, "winerror", None)
    eno = getattr(e, "errno", None)
    if win in (32, 33) or eno in (11, 16):
        return "文件被占用（另一个进程正在读写），稍后重试"
    if win == 5 or eno in (1, 13, 21):
        return "没有写权限"
    if eno == 28:
        return "磁盘空间不足"
    return f"写入失败：{e}"


def do_meta_put(stash, zh=True):
    """整份写入，带 rev 校验：rev 落后说明别的设备先写过，把服务端版本带回去。"""
    name = meta_name_arg(stash, zh)
    if not name:
        return
    try:
        rev = int(stash.get_arg_raw("rev", None))
    except (TypeError, ValueError):
        emit_error(_t(zh, "meta_put 缺少 rev", "meta_put requires rev"))
        return
    data = stash.get_arg_raw("data", None)
    if not isinstance(data, dict):
        emit_error(_t(zh, "meta_put 的 data 必须是对象", "meta_put data must be an object"))
        return
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > META_MAX_BYTES:
        emit_error(_t(zh,
                      f"共享数据超过 {META_MAX_BYTES // 1048576} MB，拒绝写入",
                      f"Shared metadata exceeds {META_MAX_BYTES // 1048576} MB — write rejected"))
        return
    cur = meta_load(name)
    cur_rev = int(cur.get("rev") or 0)
    if rev != cur_rev:
        emit_result({"mode": "meta_put", "name": name, "ok": False, "stale": True,
                     "rev": cur_rev, "updatedAt": int(cur.get("updatedAt") or 0),
                     "ids": _meta_ids(cur.get("data"))})
        return
    try:
        doc = meta_save(name, cur_rev + 1, data)
    except OSError as e:
        # 不吞：Windows 上 os.replace 遇到被占用的目标文件会抛 WinError 32，
        # 前端要把这条原因显示给用户（不是「未知错误」）
        log_warn(f"meta_put {name} failed: {e}")
        emit_error(_t(zh,
                      f"共享数据写入失败：{_oserror_reason(e)}",
                      f"Could not write the shared metadata: {e}"))
        return
    emit_result({"mode": "meta_put", "name": name, "ok": True, "rev": doc["rev"],
                 "updatedAt": doc["updatedAt"]})


def do_meta_patch(stash, zh=True):
    """增量合并已读标记：浏览器只传本批新增，服务端读旧文件合并后写回。

    只给 read 用。其他元数据（关注 / 忽略 / 设置）的结构不适合按 key 合并，
    继续走 meta_put 的整份替换。rev 校验和 meta_put 一致：落后就返回 stale，
    前端更新 rev 后重发本批；已经合进去的 key 按最大时间戳幂等，重发安全。
    """
    name = meta_name_arg(stash, zh)
    if not name:
        return
    if name != "read":
        emit_error(_t(zh, "meta_patch 只支持 read", "meta_patch only supports read"))
        return
    try:
        rev = int(stash.get_arg_raw("rev", 0))
    except (TypeError, ValueError):
        emit_error(_t(zh, "meta_patch 缺少 rev", "meta_patch requires rev"))
        return
    add = stash.get_arg_raw("add", None)
    if not isinstance(add, dict):
        emit_error(_t(zh, "meta_patch 的 add 必须是对象", "meta_patch add must be an object"))
        return
    try:
        cut = int(stash.get_arg_raw("cut", 0) or 0)
    except (TypeError, ValueError):
        cut = 0

    # 单批上限：正常一次 flush 只有几十条；这个上限只防调用方把整份 marks 当
    # patch 塞进来，又回到全量上传。
    if len(add) > 5000:
        emit_error(_t(zh, "meta_patch 单批超过 5000 条", "meta_patch batch exceeds 5000 marks"))
        return
    merged_add = {}
    for k, ts in add.items():
        try:
            merged_add[str(k)] = int(ts)
        except (TypeError, ValueError):
            emit_error(_t(zh, "meta_patch 的时间戳必须是整数", "meta_patch timestamps must be integers"))
            return

    cur = meta_load(name)
    cur_rev = int(cur.get("rev") or 0)
    if rev != cur_rev:
        emit_result({"mode": "meta_patch", "name": name, "ok": False, "stale": True,
                     "rev": cur_rev, "data": cur.get("data")})
        return

    cur_data = cur.get("data")
    if not isinstance(cur_data, dict):
        cur_data = {}
    raw_marks = cur_data.get("marks")
    marks = dict(raw_marks) if isinstance(raw_marks, dict) else {}
    added = 0
    for k, ts in merged_add.items():
        if ts > int(marks.get(k, 0) or 0):
            marks[k] = ts
            added += 1

    pruned = 0
    if cut > 0:
        for k in list(marks.keys()):
            if int(marks[k]) < cut:
                del marks[k]
                pruned += 1

    if not added and not pruned:
        # 整批都是已知标记、也没有过期项：不写盘。stale 重发与重复 flush 常出现
        # 这种空批，写一次只会白涨 rev、日志多一行。rev 原样回去，前端照常更新。
        emit_result({"mode": "meta_patch", "name": name, "ok": True, "rev": cur_rev,
                     "added": 0, "pruned": 0}, quiet=True)
        return

    payload = {"marks": marks}
    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > META_MAX_BYTES:
        emit_error(_t(zh,
                      f"已读记录超过 {META_MAX_BYTES // 1048576} MB，拒绝写入",
                      f"Read marks exceed {META_MAX_BYTES // 1048576} MB — write rejected"))
        return
    try:
        doc = meta_save(name, cur_rev + 1, payload)
    except OSError as e:
        log_warn(f"meta_patch {name} failed: {e}")
        emit_error(_t(zh,
                      f"共享数据写入失败：{_oserror_reason(e)}",
                      f"Could not write the shared metadata: {e}"))
        return
    emit_result({"mode": "meta_patch", "name": name, "ok": True, "rev": doc["rev"],
                 "added": added, "pruned": pruned})


def do_meta_merge(stash, zh=True):
    """增量合并忽略名单：只接收这批新增 / 删除，服务端读旧文件合并后写回。

    为什么不复用 meta_put：满额 1 万 + 1 万约 4.7MB，每点一次
    忽略就整包上传一次 —— 慢网络必超时，很多反代默认 1MB body 上限还会 413。
    整包替换只留给「服务器为空 → 迁移本机旧数据」这一种一次性场景。

    幂等：按 key 覆盖 / 删除，重发同一批安全；stale 时把服务器那份带回去，
    前端 adopt 后重放本批（不再丢这次操作）。
    """
    name = meta_name_arg(stash, zh)
    if not name:
        return
    if name != "ignore":
        emit_error(_t(zh, "meta_merge 只支持 ignore", "meta_merge only supports ignore"))
        return
    try:
        rev = int(stash.get_arg_raw("rev", 0))
    except (TypeError, ValueError):
        emit_error(_t(zh, "meta_merge 缺少 rev", "meta_merge requires rev"))
        return
    add = stash.get_arg_raw("add", None)
    if add is None:
        add = {}
    if not isinstance(add, dict):
        emit_error(_t(zh, "meta_merge 的 add 必须是对象", "meta_merge add must be an object"))
        return
    dels = stash.get_arg_raw("del", None)
    if dels is None:
        dels = []
    if not isinstance(dels, list):
        emit_error(_t(zh, "meta_merge 的 del 必须是数组", "meta_merge del must be an array"))
        return
    add_scenes = add.get("scenes") if isinstance(add.get("scenes"), dict) else {}
    add_perfs = add.get("performers") if isinstance(add.get("performers"), dict) else {}
    if len(add_scenes) + len(add_perfs) > IGNORE_MERGE_MAX:
        emit_error(_t(zh,
                      f"meta_merge 单批超过 {IGNORE_MERGE_MAX} 条",
                      f"meta_merge batch exceeds {IGNORE_MERGE_MAX} records"))
        return

    cur = meta_load(name)
    cur_rev = int(cur.get("rev") or 0)
    if rev != cur_rev:
        emit_result({"mode": "meta_merge", "name": name, "ok": False, "stale": True,
                     "rev": cur_rev, "ids": _meta_ids(cur.get("data"))})
        return

    cur_data = cur.get("data")
    if not isinstance(cur_data, dict):
        cur_data = {}
    scenes = dict(cur_data.get("scenes") or {}) if isinstance(cur_data.get("scenes"), dict) else {}
    perfs = dict(cur_data.get("performers") or {}) if isinstance(cur_data.get("performers"), dict) else {}
    trimmed = int(cur_data.get("trimmed") or 0)

    added = 0
    for k, rec in add_scenes.items():
        if isinstance(rec, dict):
            scenes[str(k)] = rec
            added += 1
    for k, rec in add_perfs.items():
        if isinstance(rec, dict):
            perfs[str(k)] = rec
            added += 1

    deleted = 0
    for item in dels:
        text = str(item)
        # 键形如 "scenes:<endpoint>:<id>"，endpoint 自带 "://" 冒号，所以只按第一个冒号切
        head, _, key = text.partition(":")
        if head == "scenes":
            if key in scenes:
                del scenes[key]
                deleted += 1
        elif head == "performers":
            if key in perfs:
                del perfs[key]
                deleted += 1

    # 条数口径：场景 / 演员各自 1 万（2026-12-10 起），超了淘汰 at 最旧的
    # 条数口径由服务端裁决（本地只有 id 集，没有 at 排不出新旧）：
    # 淘汰谁在这里定，并把被淘汰的键回给前端，让它的 id 集同步删掉 ——
    # 不回传的话本地会继续隐藏一条服务端已经没有的记录（越用越「多隐藏」）。
    dropped = 0
    dropped_keys = []
    for kind, bag in (("scenes", scenes), ("performers", perfs)):
        over = len(bag) - IGNORE_MAX_PER_KIND
        if over <= 0:
            continue
        order = sorted(bag.keys(), key=lambda kk: int((bag.get(kk) or {}).get("at") or 0))
        for kk in order[:over]:
            del bag[kk]
            dropped += 1
            dropped_keys.append(kind + ":" + kk)
    if dropped:
        trimmed += dropped

    if not added and not deleted and not dropped:
        # 空批（重复 flush / 重放已合进去的写）：不写盘，rev 原样回去
        emit_result({"mode": "meta_merge", "name": name, "ok": True, "rev": cur_rev,
                     "added": 0, "deleted": 0, "dropped": 0, "droppedKeys": []}, quiet=True)
        return

    payload = {"scenes": scenes, "performers": perfs, "trimmed": trimmed}
    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > META_MAX_BYTES:
        emit_error(_t(zh,
                      f"忽略名单超过 {META_MAX_BYTES // 1048576} MB，拒绝写入",
                      f"Ignore list exceeds {META_MAX_BYTES // 1048576} MB — write rejected"))
        return
    try:
        doc = meta_save(name, cur_rev + 1, payload)
    except OSError as e:
        log_warn(f"meta_merge {name} failed: {e}")
        emit_error(_t(zh,
                      f"共享数据写入失败：{_oserror_reason(e)}",
                      f"Could not write the shared metadata: {e}"))
        return
    emit_result({"mode": "meta_merge", "name": name, "ok": True, "rev": doc["rev"],
                 "added": added, "deleted": deleted, "dropped": dropped,
                 "droppedKeys": dropped_keys})


def do_meta_reset(stash, zh=True):
    """初始化插件：删掉全部共享 meta 文件，以及服务端那份镜像。

    直接删文件而不是写空对象：reload 后各端的 bootstrap 只有在「服务器为空」
    时才会上传本机镜像；留下 rev 递增的空文件反而可能被当成有效数据。
    yml 配置不在 META_NAMES 里，永远不碰。

    镜像（plugin-data/stashDiscover/sync/**：各源的 chunk / catalog / 工作室）也一起删
    （2026-12-12，用户口径）：初始化要的是「清空所有痕迹」，普通用户不会去翻
    plugin-data 目录；只清 meta 的话重开最新页还能把旧镜像整份读回来，
    页头还挂着旧时间，看着像没初始化。「只想要一次强制刷新」的场景走设置页的
    「重建本源镜像」，那条路不删 meta。
    """
    removed = []
    for name in META_NAMES:
        p = meta_path(name)
        try:
            os.remove(p)
            removed.append(name)
        except FileNotFoundError:
            pass
        except OSError as e:
            log_warn(f"meta_reset {name} failed: {e}")
            emit_error(_t(zh,
                          f"共享数据删除失败：{_oserror_reason(e)}",
                          f"Could not remove the shared metadata: {e}"))
            return
    # 镜像目录：整棵 sync/ 删掉（含 studios 维度）。不存在算成功，删不掉要中止 ——
    # 服务端没清干净就接着清本地，reload 后旧镜像会被灌回来。
    base = config_dir() or os.path.dirname(_PLUGIN_DIR)
    mirror = os.path.join(base, "plugin-data", PLUGIN_ID, SYNC_SUBDIR)
    mirror_removed = False
    if os.path.isdir(mirror):
        try:
            shutil.rmtree(mirror)
            mirror_removed = True
        except OSError as e:
            log_warn(f"meta_reset mirror failed: {e}")
            emit_error(_t(zh,
                          f"镜像目录删除失败：{_oserror_reason(e)}",
                          f"Could not remove the mirror directory: {e}"))
            return
    emit_result({"mode": "meta_reset", "ok": True, "removed": removed,
                 "mirrorRemoved": mirror_removed})


# ─── 界面语言 ────────────────────────────────────────────────────────────
# 前端把 isZh() 的结果作为 args.lang 传进来。只影响**给人看的**文案；
# 日志与 HTTP 明细保持英文（用户看日志的多，第三方报错也原样保留更好搜索）。
# 缺省中文：未升级的前端不带 lang，行为跟以前一致。
def want_zh(stash):
    lang = str(stash.get_arg("lang", "") or "").strip().lower()
    return not lang.startswith("en")


def _t(zh, zh_text, en_text):
    return zh_text if zh else en_text

def http_request(url, method="GET", data=None, headers=None, timeout=30):
    req_headers = headers or {}
    req_data = None
    if data is not None:
        if isinstance(data, dict):
            req_data = urllib.parse.urlencode(data).encode("utf-8")
            req_headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
        else:
            req_data = data.encode("utf-8") if isinstance(data, str) else data
    req = urllib.request.Request(url, data=req_data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            # 保留 HTTPMessage，qBittorrent 登录可能分多条 Set-Cookie
            return resp.status, resp.read().decode("utf-8", errors="replace"), resp.headers
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace") if e.fp else ""
        return e.code, body, (e.headers or {})
    except Exception as e:
        return 0, str(e), {}


def _post_json(url, payload, headers=None, timeout=15):
    """POST 一段 JSON。http_request 只把 dict 编成表单，JSON 走这里。"""
    h = {"Content-Type": "application/json"}
    if headers:
        h.update(headers)
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    return http_request(url, method="POST", data=body, headers=h, timeout=timeout)


def _xml_local(tag):
    return tag.rsplit("}", 1)[-1].lower() if isinstance(tag, str) else ""


def _parse_torznab(xml_text):
    """Return (items, error). Newznab answers a failed search with
    <error code="…" description="…"/> and no items at all, so a broken indexer
    (bad key, rate limit, tracker down) otherwise looks like "nothing found"."""
    results = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        log_warn(f"Torznab XML parse error: {e}")
        return results, None

    ns = {"torznab": "http://torznab.com/schemas/2015/feed"}
    channel = root.find("channel")
    # Newznab puts <error> at the top level (the whole document is the error);
    # a few feeds nest it in <channel>, so check both. find() only looks at
    # children, hence the tag test for the top-level form.
    err = root if _xml_local(root.tag) == "error" else root.find("error")
    if err is None and channel is not None:
        err = channel.find("error")
    if err is not None:
        desc = (err.get("description") or err.text or "").strip()
        code = (err.get("code") or "").strip()
        log_warn(f"Torznab returned error {code}: {desc}")
        return results, {"code": code, "description": desc}
    if channel is None:
        return results, None

    for item in channel.findall("item"):
        title = (item.findtext("title") or "").strip()
        guid = (item.findtext("guid") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub_date = (item.findtext("pubDate") or "").strip()
        size = 0
        try:
            size = int(item.findtext("size") or "0")
        except ValueError:
            pass

        seeders = leechers = None
        magnet = None
        tracker = None
        for attr in item.findall("torznab:attr", ns):
            name = attr.get("name", "")
            value = attr.get("value", "")
            if name == "seeders":
                try: seeders = int(value)
                except ValueError: pass
            elif name == "peers":
                try: leechers = int(value)
                except ValueError: pass
            elif name == "magneturl":
                magnet = value
            elif name == "tracker":
                tracker = value

        # 聚合搜索时 item 自带来源索引器：
        #   <jackettindexer id="torrentdownload">TorrentDownload</jackettindexer>
        # 标签名不带命名空间前缀，个别版本写作 <jackett:indexer>，所以按本地名
        # 兜底匹配。这条信息本来就在响应里，解析零额外请求。
        indexer = None
        for child in item:
            if not isinstance(child.tag, str):
                continue
            if child.tag.rsplit("}", 1)[-1].lower().endswith("indexer"):
                indexer = (child.text or "").strip() or (child.get("id") or "").strip()
                break

        if not magnet and link.startswith("magnet:"):
            magnet = link
        if not magnet and guid.startswith("magnet:"):
            magnet = guid

        if not title and magnet:
            m = re.search(r'dn=([^&]+)', magnet)
            if m:
                title = urllib.parse.unquote_plus(m.group(1))

        results.append({
            "title": title,
            "magnet": magnet or "",
            "link": link or guid,
            "size": size,
            "size_human": _human_size(size),
            "seeders": seeders if seeders is not None else -1,
            "leechers": leechers if leechers is not None else -1,
            "pub_date": pub_date,
            "indexer": indexer or tracker or "",
        })

    # Magnet-bearing results first, then by seeders — magnet-less proxy links
    # crowd the top when sorted by seeders alone
    results.sort(key=lambda r: (bool(r["magnet"]), r["seeders"]), reverse=True)
    return results, None


def _human_size(n):
    if not n or n <= 0:
        return "?"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} PB"


def _normalize_torznab_url(url):
    """Accept a Jackett base URL (http://host:9117) or partial API path and
    complete it to the full Torznab aggregate endpoint."""
    u = (url or "").strip().rstrip("/")
    if not u:
        return u
    if u.endswith("/torznab"):
        return u
    if "/api/v2." in u:
        return u + "/torznab"
    return u + "/api/v2.0/indexers/all/results/torznab"


def _int_setting(cfg, key, default, lo, hi):
    try:
        v = int(str(cfg.get(key) or "").strip())
    except (TypeError, ValueError):
        return default
    # 0 秒超时没有意义：落到下限只会让搜索必然失败，所以按默认值处理。
    if v <= 0:
        return default
    return max(lo, min(hi, v))


def do_search(stash, query, zh=True):
    cfg = stash.get_plugin_config()
    jackett_url = _normalize_torznab_url(cfg.get("jackettUrl") or "")
    jackett_key = (cfg.get("jackettApiKey") or "").strip()
    # 索引器聚合搜索在 NAS / 慢索引器上常超过 30s，默认放宽到 120s，
    # 并允许在插件设置里按需上调（论坛反馈：30s 会稳定超时）
    jackett_timeout = _int_setting(cfg, "jackettTimeout", 120, 10, 600)

    if not jackett_url or not jackett_key:
        emit_error(_t(zh,
                      "Jackett 未配置：请在插件设置里填写 Jackett 的 API 地址与 API Key。",
                      "Jackett not configured. Set Jackett API URL and API Key in plugin settings."))
        return

    log_info(f"Jackett endpoint: {jackett_url}")

    sep = "&" if "?" in jackett_url else "?"
    url = (f"{jackett_url}{sep}apikey={urllib.parse.quote(jackett_key)}"
           f"&cat={ADULT_CATEGORY}&q={urllib.parse.quote(query)}")

    log_info(f"Jackett search: {query}")
    status, body, _ = http_request(url, timeout=jackett_timeout)

    if status != 200:
        emit_error(_t(zh,
                      f"Jackett 请求失败（HTTP {status}）：{body[:200]}",
                      f"Jackett request failed (HTTP {status}): {body[:200]}"))
        return

    results, jerr = _parse_torznab(body)
    if jerr:
        # code 保留：索引器的错误码定义各家不一样，用户查 Jackett 日志要靠它
        code = jerr.get("code") or ""
        desc = jerr.get("description") or ""
        head = _t(zh, "Jackett 返回错误", "Jackett returned an error")
        tail = f"（{code}）" if code and zh else (f" ({code})" if code else "")
        detail = f"：{desc}" if desc and zh else (f": {desc}" if desc else "")
        emit_error(f"{head}{tail}{detail}" if detail else f"{head}{tail}")
        return
    # count 必须与真正下发的条数分开：以前 count 报总数、payload 却截到 50，
    # 前端抬头显示 230 条而列表只有 50（论坛反馈「230 results 只显示几条」）
    total = len(results)
    shown = results[:SEARCH_RESULT_LIMIT]
    log_info(f"Jackett returned {total} results (showing {len(shown)})")
    emit_result({
        "mode": "search", "query": query,
        "count": total, "shown": len(shown),
        "truncated": total > SEARCH_RESULT_LIMIT,
        "results": shown,
    })


def do_push_download(stash, magnet="", link="", savepath="", zh=True):
    cfg = stash.get_plugin_config()
    dl_type = (cfg.get("downloaderType") or "qbittorrent").strip().lower()
    dl_url = (cfg.get("downloaderUrl") or "").strip().rstrip("/")
    dl_user = (cfg.get("downloaderUsername") or "").strip()
    dl_pass = (cfg.get("downloaderPassword") or "").strip()
    # 密码栏同时承载 qB 5.2+ 的 API 密钥（qbt_ 开头），此时不再用用户名密码
    dl_key = dl_pass if dl_pass.lower().startswith("qbt_") else ""
    # 推送分类（如 movies）：留空 = 不带 category，行为与旧版一致。Motrix 没有分类概念
    dl_category = (cfg.get("downloaderCategory") or "").strip()

    if not dl_url:
        emit_error(_t(zh, "下载器地址未填写。", "Downloader URL not configured."))
        return

    # 有 .torrent 就传种子本体：磁力会丢 announce list 和 private 标志，
    # 私有站可能永远拿不到 metadata。只有磁力的结果仍按磁力推。
    raw, link_magnet = b"", ""
    if link and not str(link).startswith("magnet:"):
        raw, link_magnet = _fetch_torrent(link)
        if raw and not _torrent_meta(raw)[0]:
            # 个别索引器的 link 是详情页而不是种子，退回磁力
            log_warn("link did not return a torrent; using the magnet instead")
            raw = b""
    magnet = magnet or link_magnet
    if not raw and not magnet:
        emit_error(_t(zh, "没有拿到种子或磁力链接。", "No torrent or magnet link available."))
        return

    if dl_type in ("qbittorrent", "qb", "qbit"):
        _push_qbittorrent(dl_url, dl_user, dl_pass, magnet, raw, savepath, zh, dl_key, dl_category)
    elif dl_type in ("motrix", "motrix2", "aria2"):
        _push_motrix(dl_url, dl_pass, magnet, raw, zh)
    else:
        emit_error(_t(zh,
                      f"暂不支持下载器类型 {dl_type}，可选 qbittorrent 或 motrix。",
                      f"Unsupported downloader type: {dl_type}. Use qbittorrent or motrix."))


# ─── 种子本体 ──────────────────────────────────────────────────────────────
# Jackett 的每条结果同时给磁力与 .torrent 下载地址（link），后者才是原件。

class _MagnetRedirect(urllib.request.HTTPRedirectHandler):
    """照常跟随 http(s) 跳转，只把指向 magnet 的跳转停下交给调用方。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if (newurl or "").startswith("magnet:"):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch_torrent(link, timeout=30):
    """返回 (种子字节, 磁力)；索引器把连接直接跳到磁力时只有后者。"""
    opener = urllib.request.build_opener(_MagnetRedirect)
    req = urllib.request.Request(link, headers={"User-Agent": PLUGIN_ID})
    try:
        with opener.open(req, timeout=timeout) as r:
            return r.read(), ""
    except urllib.error.HTTPError as e:
        loc = e.headers.get("Location") or ""
        if e.code in (301, 302, 303, 307) and loc.startswith("magnet:"):
            return b"", loc
        log_warn(f"torrent fetch HTTP {e.code}")
    except Exception as e:
        log_warn(f"torrent fetch failed: {_safe_text(str(e))[:120]}")
    return b"", ""


def _bdecode(data, i=0):
    c = data[i:i + 1]
    if c == b"d":
        i += 1
        out = {}
        while data[i:i + 1] != b"e":
            k, i = _bdecode(data, i)
            v, i = _bdecode(data, i)
            out[k] = v
        return out, i + 1
    if c == b"l":
        i += 1
        out = []
        while data[i:i + 1] != b"e":
            v, i = _bdecode(data, i)
            out.append(v)
        return out, i + 1
    if c == b"i":
        j = data.index(b"e", i)
        return int(data[i + 1:j]), j + 1
    j = data.index(b":", i)
    n = int(data[i:j])
    return data[j + 1:j + 1 + n], j + 1 + n


def _torrent_meta(raw):
    """(文件数, 名称)。单文件种子没有 info.files，也算 1 个文件。"""
    try:
        meta, _ = _bdecode(raw)
    except Exception:
        return 0, ""
    info = meta.get(b"info") or {}
    name = (info.get(b"name") or b"").decode("utf-8", "replace")
    files = info.get(b"files")
    if files:
        return len(files), name
    return (1 if name else 0), name


def _session_cookie(headers):
    """qBittorrent ≤5.1 sends `SID=…`, 5.2+ renamed the session cookie to
    `QBT_SID_<port>` (and may split Set-Cookie across header lines). Collect
    every SID-bearing cookie pair instead of hard-coding the old name."""
    lines = []
    try:
        lines = headers.get_all("Set-Cookie") or []
    except AttributeError:
        for k, v in (headers or {}).items():
            if k.lower() == "set-cookie":
                lines.append(v)
    pairs = []
    for line in lines:
        # a server may combine several cookies into one header line
        for part in re.split(r",\s*(?=[^=;,\s]+=)", line or ""):
            m = re.match(r"\s*([^=;,\s]+)=([^;,]*)", part)
            if not m:
                continue
            if "SID" in m.group(1).upper():
                pairs.append(f"{m.group(1)}={m.group(2)}")
    return "; ".join(pairs)


def _push_qbittorrent(base_url, username, password, magnet, raw, savepath, zh=True,
                      api_key="", category=""):
    # qB 5.2+ 的 API 密钥直接以 Bearer 认证，没有登录/登出往返；
    # 填了密钥就不再发用户名密码，两种方式互斥（密钥优先）。
    if api_key:
        hdr = {"Authorization": f"Bearer {api_key}"}
    else:
        login_url = f"{base_url}/api/v2/auth/login"
        status, body, headers = http_request(
            login_url, method="POST",
            data={"username": username, "password": password},
            timeout=15,
        )
        # qBittorrent ≤5.2：登录成功返回 200 + body "Ok."
        # qBittorrent 5.3.0：改成 204 No Content（空 body），会话 cookie 仍在
        # Set-Cookie 里 —— 老代码硬判 200 会把成功的登录当成失败（论坛反馈）
        if status == 204 or (status == 200 and body.strip() == "Ok."):
            pass
        else:
            emit_error(_t(zh,
                          f"qBittorrent 登录失败（HTTP {status}）：{body[:100]}",
                          f"qBittorrent login failed (HTTP {status}): {body[:100]}"))
            return

        cookie = _session_cookie(headers)

        if not cookie:
            emit_error(_t(zh,
                          "qBittorrent 登录成功但没有返回会话 cookie。",
                          "qBittorrent login did not return a session cookie."))
            return
        hdr = {"Cookie": cookie}

    add_url = f"{base_url}/api/v2/torrents/add"
    if raw:
        body, ctype = _qb_multipart(raw, savepath, category)
        status, text, _ = http_request(
            add_url, method="POST", data=body,
            headers=dict(hdr, **{"Content-Type": ctype}),
            timeout=30,
        )
    else:
        form_data = {"urls": magnet}
        if savepath:
            form_data["savepath"] = savepath
        if category:
            form_data["category"] = category
        status, text, _ = http_request(
            add_url, method="POST", data=form_data,
            headers=hdr,
            timeout=15,
        )
    if status in (200, 201):
        # 老版本回 200 + "Fails."；5.x 对已在会话里的重复种子回 409
        # （任务刚推入、qB 还没落库时连续再推，两次都是 200，故两种都要认）
        if text.strip().lower() == "fails.":
            log_info("qBittorrent already has this torrent")
            emit_result({"mode": "push_download", "ok": True, "duplicate": True,
                         "message": "Already in downloader"})
            return
        log_info(f"Pushed to qBittorrent: {(magnet or 'torrent file')[:60]}...")
        emit_result({"mode": "push_download", "ok": True, "message": "Pushed to downloader"})
    elif status == 409:
        log_info("qBittorrent already has this torrent (409)")
        emit_result({"mode": "push_download", "ok": True, "duplicate": True,
                     "message": "Already in downloader"})
    else:
        if api_key and status in (401, 403):
            emit_error(_t(zh,
                          f"qBittorrent 拒绝了 API 密钥（HTTP {status}）。"
                          "密钥需在 qB 5.2+ 的 Web UI 设置里生成，以 qbt_ 开头。",
                          f"qBittorrent refused the API key (HTTP {status}). "
                          "Generate it in the Web UI settings of qB 5.2+; keys start with qbt_."))
            return
        emit_error(_t(zh,
                      f"qBittorrent 添加任务失败（HTTP {status}）：{text[:200]}",
                      f"qBittorrent add failed (HTTP {status}): {text[:200]}"))


def _qb_multipart(raw, savepath, category=""):
    """qB 的 /torrents/add 收 multipart；种子本体比磁力多带 announce 与 private 标志。"""
    boundary = "----stashDiscover" + base64.b16encode(os.urandom(8)).decode()
    parts = []
    if savepath:
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                     f'name="savepath"\r\n\r\n{savepath}\r\n'.encode("utf-8"))
    if category:
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                     f'name="category"\r\n\r\n{category}\r\n'.encode("utf-8"))
    parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                 f'name="torrents"; filename="sd.torrent"\r\n'
                 f"Content-Type: application/x-bittorrent\r\n\r\n".encode()
                 + raw + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


# ─── Motrix ────────────────────────────────────────────────────────────────
# 桌面版与 Server 版是两套通道，插件按探测结果走，用户只填「地址 + 密钥」：
#   桌面版 → POST {base}/jsonrpc              aria2 JSON-RPC（密钥见 高级 → RPC）
#   Server → POST {base}/rpc/<kind>/<name>    空用户名 Basic（operator-token）
# Server 版要求 2.4+：种子直接以 base64 建任务，选片在建任务时一次提交。
# 不读 endpoint.json / settings.json：那是别的软件的私有状态，里面的 localToken
# 还是鉴权凭据，插件去翻等于翻密码本（用户 2026-11-09 明确拒绝）。代价是密钥
# 得用户自己复制一次；好处是两套 token 都持久化，配一次长期有效。
# 保存目录两边都不用配：aria2 不传 dir 就用全局默认，Server 的目录从
# query:getSettings 读 —— 都是 Motrix 自己的设置，插件不替用户猜。

def _aria2_call(base, secret, method, params, timeout=15):
    args = (["token:" + secret] if secret else []) + list(params)
    status, body, _ = _post_json(
        base + "/jsonrpc",
        {"jsonrpc": "2.0", "id": PLUGIN_ID, "method": method, "params": args},
        timeout=timeout,
    )
    try:
        obj = json.loads(body)
    except ValueError:
        return status, None, body[:200]
    if obj.get("error"):
        err = obj["error"]
        # aria2 给 {"code":..,"message":..}，但别的服务可能直接塞字符串
        if isinstance(err, dict):
            return status or 500, None, err.get("message") or str(err)
        return status or 500, None, str(err)
    return status, obj.get("result"), ""


def _motrix_auth(secret):
    """Server 的 operator token 走「空用户名 Basic」。

    Bearer 在 HTTP 头的 latin-1 编码下会炸：token 里只要有空格或非 ASCII
    字符就发不出去。Basic 把整段凭据 base64，这类 token 也安全。
    """
    return "Basic " + base64.b64encode((":" + secret).encode("utf-8")).decode()


def _rpc_call(base, secret, name, args, timeout=15):
    """name 形如 command:createTask，路径是 /rpc/<kind>/<name>。

    响应是裸 JSON（listTasks 直接给数组，createTask 给 {outcome,...}），
    没有 {"result": ...} 外壳 —— 和 aria2 不一样。
    """
    kind = name.split(":", 1)[0]
    status, body, _ = _post_json(
        f"{base}/rpc/{kind}/{name}", {"args": args},
        headers={"Authorization": _motrix_auth(secret)}, timeout=timeout,
    )
    try:
        obj = json.loads(body)
    except ValueError:
        return status, None, body[:200]
    if isinstance(obj, dict) and obj.get("error"):
        return status or 500, None, str(obj["error"])[:200]
    return status, obj, ""


def _motrix_health(base):
    """免鉴权的就绪探针：区分「服务没起来」和「密钥错」。"""
    status, body, _ = http_request(base + "/healthz", timeout=5)
    if status != 200:
        return {}
    try:
        return json.loads(body) or {}
    except ValueError:
        return {}


def _motrix_probe(base, secret):
    """返回 (kind, version, why)。kind = "aria2" | "web" | ""。

    先问 Web：Server 的 /jsonrpc 是 opt-in（MOTRIX_ARIA2_RPC_LISTEN_ALL），
    用户一旦打开，先问 aria2 会把它判成桌面版，之后 /rpc/... 全走不通。
    """
    status, body, _ = http_request(
        base + "/rpc/auth/status",
        headers={"Authorization": _motrix_auth(secret)}, timeout=10,
    )
    try:
        obj = json.loads(body)
    except ValueError:
        obj = {}
    if status == 200 and obj.get("authed"):
        return "web", "", ""
    status, res, err = _aria2_call(base, secret, "aria2.getVersion", [], timeout=10)
    if status == 200 and isinstance(res, dict):
        return "aria2", res.get("version") or "", ""
    return "", "", (err or body[:120] or f"HTTP {status}")


# createTask 的四种结果里只有 created 是新建；reused / rechecked 都是同一种子
# 已有任务，conflict 同样不是异常，带 reason 与既有任务名。
MOTRIX_CONFLICT = {
    "active-info-hash": ("同一种子已在下载器中", "The same torrent is already in the downloader"),
    "selection-mismatch": ("同一种子已有任务，但选中的文件不同",
                           "The same torrent exists with a different file selection"),
    "existing-files": ("同一种子已有任务，文件也已在下载目录里",
                       "The same torrent exists and its files are already on disk"),
}


def _motrix_conflict_text(conflict, zh):
    reason = str((conflict or {}).get("reason") or "")
    name = str((conflict or {}).get("existingTaskName") or "").strip()
    zh_text, en_text = MOTRIX_CONFLICT.get(
        reason, ("同一种子已有任务", "The same torrent already has a task"))
    text = _t(zh, zh_text, en_text)
    if not name:
        return text
    return f"{text}（{name}）" if zh else f"{text} ({name})"


def _motrix_error(status, err, zh):
    if status == 413:
        return _t(zh,
                  "种子超过 Motrix Server 的请求体上限（默认 8 MiB，可用 MOTRIX_TORRENT_BODY_LIMIT_MIB 调大）",
                  "The torrent exceeds Motrix Server's request body limit (8 MiB by default; raise MOTRIX_TORRENT_BODY_LIMIT_MIB)")
    if status == 429:
        return _t(zh, "Motrix Server 正在处理其它大请求，稍后再推",
                  "Motrix Server is busy with other large requests; retry in a moment")
    if status in (401, 403) or "unauthorized" in (err or "").lower():
        return _t(zh, "Motrix 鉴权失败：检查 operator token",
                  "Motrix auth failed; check the operator token")
    if err:
        return _t(zh, f"Motrix 添加任务失败：{err}", f"Motrix add failed: {err}")
    return _t(zh, f"Motrix 返回 HTTP {status}", f"Motrix returned HTTP {status}")


def _motrix_no_connection_text(base, why, zh):
    """探测失败时再问一次免鉴权的 /healthz：服务通了就是密钥的问题。"""
    health = _motrix_health(base)
    state = str((health.get("engine") or {}).get("state")
                or health.get("status") or "") if health else ""
    if health and not health.get("ok"):
        return _t(zh, f"Motrix Server 引擎未就绪（{state or '未知'}）",
                  f"Motrix Server engine is not ready ({state or 'unknown'})")
    if health:
        return _t(zh, "Motrix 鉴权失败：检查 operator token",
                  "Motrix auth failed; check the operator token")
    return _t(zh,
              f"连不上 Motrix（{why}）。桌面版地址填 http://127.0.0.1:16800，密钥在 高级 → RPC。",
              f"Can't reach Motrix ({why}). Desktop: use http://127.0.0.1:16800 and the key from Advanced → RPC.")


def _push_motrix(base_url, secret, magnet, raw, zh=True):
    kind, _ver, why = _motrix_probe(base_url, secret)
    if not kind:
        emit_error(_motrix_no_connection_text(base_url, why, zh))
        return

    if kind == "aria2":
        if raw:
            status, res, err = _aria2_call(
                base_url, secret, "aria2.addTorrent", [base64.b64encode(raw).decode()])
        else:
            status, res, err = _aria2_call(base_url, secret, "aria2.addUri", [[magnet]])
        if res:
            log_info(f"Pushed to Motrix: {(magnet or 'torrent file')[:60]}...")
            emit_result({"mode": "push_download", "ok": True, "message": "Pushed to downloader"})
            return
        # 同一种子重复推送：aria2 报 already registered，对用户来说任务已在队列里
        low = (err or "").lower()
        if "already registered" in low or "duplicate" in low:
            emit_result({"mode": "push_download", "ok": True, "duplicate": True,
                         "message": "Already in downloader"})
            return
        emit_error(_t(zh, f"Motrix 添加任务失败：{err}", f"Motrix add failed: {err}"))
        return

    # Server：createTask 的 saveDir 是必填，用 Motrix 自己的默认目录
    save_dir = ""
    _, settings, _ = _rpc_call(base_url, secret, "query:getSettings", [{}])
    if isinstance(settings, dict):
        save_dir = ((settings.get("app") or {}).get("defaultSaveDir") or "").strip()
    if not save_dir:
        emit_error(_t(zh,
                      "读不到 Motrix 的默认下载目录，请先在 Motrix 里设置一个。",
                      "Couldn't read Motrix's default download folder — set one in Motrix first."))
        return

    if raw:
        count, name = _torrent_meta(raw)
        if not count:
            emit_error(_t(zh, "种子文件里读不到文件清单。",
                          "Couldn't read the file list from the torrent."))
            return
        # torrent-base64 时 selectedFiles 必填，空选要显式给全部索引
        task = {
            "type": "bt",
            "payload": {"kind": "torrent-base64",
                        "base64": base64.b64encode(raw).decode()},
            "selectedFiles": list(range(count)),
            "saveDir": save_dir,
        }
        if name:
            task["displayName"] = name
    else:
        task = {"type": "bt", "payload": {"kind": "magnet", "uri": magnet},
                "saveDir": save_dir}

    status, res, err = _rpc_call(base_url, secret, "command:createTask", [task], timeout=30)
    outcome = str((res or {}).get("outcome") or "") if isinstance(res, dict) else ""
    if outcome in ("created", "reused", "rechecked"):
        log_info(f"Pushed to Motrix server ({outcome}): {(magnet or 'torrent file')[:60]}...")
        emit_result({"mode": "push_download", "ok": True,
                     "duplicate": outcome != "created",
                     "message": "Pushed to downloader" if outcome == "created" else "Already in downloader"})
        return
    if outcome == "conflict":
        text = _motrix_conflict_text((res or {}).get("conflict") or {}, zh)
        log_info(f"Motrix createTask conflict: {text}")
        emit_result({"mode": "push_download", "ok": True, "duplicate": True, "message": text})
        return
    emit_error(_motrix_error(status, err or json.dumps(res, ensure_ascii=False)[:160], zh))



# ─── 连接测试（设置页「测试」按钮，用户 2026-11-02）─────────────────────
# 三项各自返回一行结果，前端只负责画勾叉，不判断成败：
#   jackett      → Torznab t=caps（最轻的请求，但 Jackett 对 caps 同样校验 key）
#   qbittorrent  → 登录 → app/version，顺带读默认保存路径
#   stash-box    → 只读 Stash 配置 + 本地库统计，**不发外网请求**（用户要求）
def _host_of(url):
    try:
        return urllib.parse.urlparse(url).netloc or url
    except Exception:
        return url


def _test_jackett(cfg, zh=True):
    item = {"key": "jackett", "label": "Jackett", "ok": False, "detail": "", "hint": ""}
    url = _normalize_torznab_url(cfg.get("jackettUrl") or "")
    key = (cfg.get("jackettApiKey") or "").strip()
    if not url or not key:
        item["detail"] = _t(zh, "URL 或 API Key 未填写", "URL or API key is missing")
        return item
    sep = "&" if "?" in url else "?"
    caps = f"{url}{sep}t=caps&apikey={urllib.parse.quote(key)}"
    status, body, _ = http_request(caps, timeout=15)
    host = _host_of(url)
    if status == 200:
        # caps 解析不出 indexer 列表（Jackett 的 caps 不含），只确认可达 + key 通过
        item["ok"] = True
        item["detail"] = _t(zh, f"{host} 可达", f"{host} reachable")
        title = ""
        try:
            root = ET.fromstring(body)
            # 有的反代 / 版本会以 200 回 <error>，光看状态码会报「可达」
            xerr = root if _xml_local(root.tag) == "error" else root.find("error")
            if xerr is not None:
                code = (xerr.get("code") or "").strip()
                desc = (xerr.get("description") or xerr.text or "").strip()
                item["ok"] = False
                item["detail"] = _t(zh, "Jackett 返回错误" + (f"（{code}）" if code else ""),
                                    "Jackett returned an error" + (f" ({code})" if code else ""))
                if desc:
                    item["hint"] = desc
                return item
            srv = root.find("server")
            if srv is not None:
                title = srv.get("title") or ""
        except ET.ParseError:
            item["hint"] = _t(zh,
                              "返回内容不是 Torznab XML，确认地址指向 Jackett 的 Torznab 接口",
                              "The response is not Torznab XML — check that the URL points at Jackett's Torznab endpoint")
        if title:
            item["detail"] = f"{host} · {title}"
    elif status in (401, 403):
        item["detail"] = _t(zh, f"API Key 无效（HTTP {status}）", f"API key rejected (HTTP {status})")
        item["hint"] = _t(zh,
                          "用 Jackett 仪表盘右上角的 API Key；Prowlarr 的 key 不通用",
                          "Use the API key from the top-right of the Jackett dashboard; a Prowlarr key will not work")
    elif status == 0:
        item["detail"] = _t(zh, f"连不上 {host}", f"Can't reach {host}")
        item["hint"] = body[:150]
    else:
        item["detail"] = f"HTTP {status}"
        item["hint"] = body[:150]
    return item


def _test_motrix(url, secret, zh=True):
    item = {"key": "motrix", "label": "Motrix", "ok": False, "detail": "", "hint": ""}
    if not url:
        item["detail"] = _t(zh, "RPC 地址未填写", "RPC address is missing")
        item["hint"] = _t(zh, "桌面版填 http://127.0.0.1:16800，服务端填 Web 地址",
                          "Desktop: http://127.0.0.1:16800. Server: the Web UI address")
        return item
    kind, ver, why = _motrix_probe(url, secret)
    host = _host_of(url)
    if kind == "aria2":
        item["ok"] = True
        item["detail"] = f"{host} · aria2 {ver or '?'}"
        item["hint"] = _t(zh, "桌面版，保存目录用 Motrix 的默认设置",
                          "Desktop build; downloads use Motrix's default folder")
        return item
    if kind == "web":
        item["ok"] = True
        item["detail"] = _t(zh, f"{host} · 服务端", f"{host} · server")
        _, settings, _ = _rpc_call(url, secret, "query:getSettings", [{}])
        save_dir = ""
        if isinstance(settings, dict):
            save_dir = ((settings.get("app") or {}).get("defaultSaveDir") or "")
        # Server 只肯写到 MOTRIX_ALLOWED_SAVE_DIRS 下面，提前问清楚，
        # 免得第一次推送才报 outside roots
        _, dirs, _ = _rpc_call(url, secret, "query:listAllowedSaveDirs", [{}])
        roots = []
        if isinstance(dirs, dict):
            roots = [str(p.get("path") or "").rstrip("/")
                     for p in (dirs.get("paths") or []) if p.get("path")]
        if not roots:
            item["hint"] = _t(zh, "需要 Motrix Server 2.4 或更新版本",
                              "Motrix Server 2.4 or newer is required")
            return item
        inside = (not save_dir) or any(
            save_dir == r or save_dir.startswith(r + "/") for r in roots)
        if not inside:
            item["ok"] = False
            item["hint"] = _t(zh,
                              f"Server 只接受这些根目录下的路径：{', '.join(roots)}；把 Motrix 的默认下载目录改到其中",
                              f"The server only accepts paths under: {', '.join(roots)} — move Motrix's default folder inside one")
            return item
        item["hint"] = _t(zh, f"默认保存路径 {save_dir or roots[0]}",
                          f"Default save path {save_dir or roots[0]}")
        return item

    health = _motrix_health(url)
    engine = (health.get("engine") or {}) if health else {}
    state = str(engine.get("state") or health.get("status") or "")
    if health and not health.get("ok"):
        item["detail"] = _t(zh, f"{host} 未就绪", f"{host} not ready")
        item["hint"] = _t(zh, f"服务在运行但引擎未就绪（{state or '未知'}）",
                          f"The server runs but its engine is not ready ({state or 'unknown'})")
    elif health:
        # /healthz 免鉴权，能通说明服务和端口都没问题，剩下的就是密钥
        item["detail"] = _t(zh, f"{host} 拒绝了这个密钥", f"{host} rejected the key")
        item["hint"] = _t(zh, "服务正常。服务端填 operator token（不是 Web 登录密码）",
                          "The server is fine. Use the operator token, not the Web login password")
    else:
        item["detail"] = _t(zh, f"连不上 {host}", f"Can't reach {host}")
        item["hint"] = (why or "")[:150]
    return item


def _test_downloader(cfg, zh=True):
    dl_type = (cfg.get("downloaderType") or "qbittorrent").strip().lower()
    url = (cfg.get("downloaderUrl") or "").strip().rstrip("/")
    user = (cfg.get("downloaderUsername") or "").strip()
    pwd = (cfg.get("downloaderPassword") or "").strip()
    # 密码栏同时承载 qB 5.2+ 的 API 密钥（qbt_ 开头）
    api_key = pwd if pwd.lower().startswith("qbt_") else ""

    if dl_type in ("motrix", "motrix2", "aria2"):
        return _test_motrix(url, pwd, zh)

    item = {"key": "qbittorrent", "label": "qBittorrent", "ok": False, "detail": "", "hint": ""}
    if dl_type not in ("qbittorrent", "qb", "qbit"):
        item["detail"] = _t(zh, f"暂不支持 {dl_type}", f"{dl_type} is not supported")
        return item
    if not url:
        item["detail"] = _t(zh, "URL 未填写", "URL is missing")
        return item
    host = _host_of(url)
    if api_key:
        # 密钥方式没有登录往返，用版本查询同时验证密钥
        hdr = {"Authorization": f"Bearer {api_key}"}
        status, body, _ = http_request(f"{url}/api/v2/app/version", headers=hdr, timeout=10)
        if status == 0:
            item["detail"] = _t(zh, f"连不上 {host}", f"Can't reach {host}")
            item["hint"] = body[:150]
            return item
        if status in (401, 403):
            item["detail"] = _t(zh, f"API 密钥被拒（HTTP {status}）",
                                f"API key refused (HTTP {status})")
            item["hint"] = _t(zh,
                              "API 密钥需要 qB 5.2+；在 Web UI 设置的 API Key 处生成，以 qbt_ 开头",
                              "API keys need qB 5.2+; generate one in the Web UI settings, it starts with qbt_")
            return item
        if status != 200:
            item["detail"] = _t(zh, f"API 密钥验证失败（HTTP {status}）",
                                f"API key check failed (HTTP {status})")
            item["hint"] = body[:150]
            return item
        version = body.strip() or "?"
    else:
        status, body, headers = http_request(
            f"{url}/api/v2/auth/login", method="POST",
            data={"username": user, "password": pwd}, timeout=15,
        )
        if status == 403:
            item["detail"] = _t(zh, "登录被拒（HTTP 403）", "Login refused (HTTP 403)")
            item["hint"] = _t(zh,
                              "连续登录失败后 qB 会临时封 IP，先在 Web UI 里登录一次解除",
                              "qB temporarily bans the IP after repeated failed logins — log in once in the Web UI to clear it")
            return item
        if status == 0:
            item["detail"] = _t(zh, f"连不上 {host}", f"Can't reach {host}")
            item["hint"] = body[:150]
            return item
        # ≤5.2 → 200 "Ok."；5.3.0 → 204 空 body（会话 cookie 仍在）
        if not (status == 204 or (status == 200 and body.strip() == "Ok.")):
            item["detail"] = _t(zh, f"登录失败（HTTP {status}）", f"Login failed (HTTP {status})")
            item["hint"] = (body[:150] or _t(zh, "检查用户名与密码", "Check the username and password"))
            return item
        cookie = _session_cookie(headers)
        if not cookie:
            item["detail"] = _t(zh, "登录成功但没有拿到会话 cookie",
                                "Logged in but no session cookie came back")
            item["hint"] = _t(zh,
                              "确认 Web UI 地址完整（含端口），且没有被反向代理吞掉 Set-Cookie",
                              "Check that the Web UI URL is complete (including the port) and that no reverse proxy is dropping Set-Cookie")
            return item
        hdr = {"Cookie": cookie}
        status, body, _ = http_request(f"{url}/api/v2/app/version", headers=hdr, timeout=10)
        if status != 200:
            item["detail"] = _t(zh, f"会话无效（HTTP {status}）", f"Session rejected (HTTP {status})")
            item["hint"] = _t(zh,
                              "登录成功了但后续请求被拒，通常是反代没转发 cookie",
                              "Login worked but later requests were refused — usually a reverse proxy not passing cookies through")
            return item
        version = body.strip() or "?"
    save_path = ""
    status2, body2, _ = http_request(f"{url}/api/v2/app/preferences", headers=hdr, timeout=10)
    if status2 == 200:
        try:
            save_path = str((json.loads(body2) or {}).get("save_path") or "")
        except (ValueError, AttributeError):
            pass
    item["ok"] = True
    item["detail"] = f"{host} · qBittorrent {version}"
    if api_key:
        item["detail"] += _t(zh, "（API 密钥）", " (API key)")
    hints = []
    if save_path:
        hints.append(_t(zh, f"默认保存路径 {save_path}", f"Default save path {save_path}"))
    category = (cfg.get("downloaderCategory") or "").strip()
    if category:
        hints.append(_category_hint(url, hdr, category, zh))
    item["hint"] = " · ".join(h for h in hints if h)
    return item


def _category_hint(url, hdr, category, zh=True):
    """推送分类自检：读 qB 的分类表，确认设置里填的分类存在（只读，不创建）。
    分类名写错不会报错 —— qB 会静默新建一个同名分类，下载规则于是不生效。"""
    status, body, _ = http_request(f"{url}/api/v2/torrents/categories", headers=hdr, timeout=10)
    if status != 200:
        return _t(zh, f"读不到分类列表（HTTP {status}）", f"Could not read categories (HTTP {status})")
    try:
        cats = json.loads(body) or {}
    except ValueError:
        cats = {}
    if not isinstance(cats, dict):
        cats = {}
    if category in cats:
        path = str((cats.get(category) or {}).get("savePath") or "")
        suffix = f" → {path}" if path else ""
        return _t(zh, f"推送分类 {category}{suffix}", f"Push category {category}{suffix}")
    return _t(zh,
              f"推送分类「{category}」在 qBittorrent 里不存在，先在那边建好",
              f"Push category \"{category}\" doesn't exist in qBittorrent yet; create it there first")


# ─── Whisparr ──────────────────────────────────────────────────────────────
# 只对 stashdb 源开放（前端判断），因为 Whisparr 那边靠 stash_id 反查 TPDB
# 元数据；javstash 的 ID 它不认，加进去只会得到一条空壳记录。
# 加片必须带 qualityProfileId + rootFolderPath（实测缺任一项 400）：根目录取第
# 一个；质量档案由用户在发现页设置里选，没选则回退到 Any / id 最小。
# 重复添加返回 400 + MovieExistsValidator，对用户来说等于「已经加过」。

def _whisparr_cfg(cfg):
    return ((cfg.get("whisparrUrl") or "").strip().rstrip("/"),
            (cfg.get("whisparrApiKey") or "").strip())


def _whisparr_req(base, key, method, path, payload=None, timeout=25):
    headers = {"X-Api-Key": key}
    if payload is None:
        return http_request(base + path, headers=headers, timeout=timeout)
    return _post_json(base + path, payload, headers=headers, timeout=timeout)


def _whisparr_err(status, body, zh):
    """400 的 body 是 [{propertyName,errorMessage,errorCode}]，翻成一句话。"""
    detail = ""
    try:
        parsed = json.loads(body)
    except ValueError:
        parsed = None
    if isinstance(parsed, list):
        parts = []
        for e in parsed[:3]:
            if not isinstance(e, dict):
                continue
            msg = (e.get("errorMessage") or "").strip()
            prop = (e.get("propertyName") or "").strip()
            # Whisparr 把 propertyName 填成 "Path" 之类的字面量，拼上去反而更难读
            if prop and prop.lower() != "path" and prop not in msg:
                parts.append(f"{prop}: {msg}")
            else:
                parts.append(msg)
        detail = "; ".join(p for p in parts if p)
    elif isinstance(parsed, dict):
        detail = parsed.get("message") or ""
    detail = detail or (body or "")[:160]
    if status == 401:
        return _t(zh, "Whisparr 的 API Key 不对", "Whisparr rejected the API key")
    return _t(zh, f"Whisparr 返回 {status}：{detail}",
              f"Whisparr returned {status}: {detail}")


def _whisparr_find(base, key, stash_id):
    """按 stashId 查已添加的影片。返回 (movie|None, (status, body)|None)。"""
    q = urllib.parse.quote(stash_id, safe="")
    status, body, _ = _whisparr_req(base, key, "GET", f"/api/v3/movie?stashId={q}")
    if status != 200:
        return None, (status, body)
    try:
        arr = json.loads(body)
    except ValueError:
        return None, (status, body)
    if isinstance(arr, list) and arr:
        return arr[0], None
    return None, None


def _whisparr_profiles_fetch(base, key):
    """GET /qualityprofile → (profiles, err)，profiles 按 id 升序。

    档案 id 就是发现页设置里存的值；插件不替用户挑档案。
    """
    status, body, _ = _whisparr_req(base, key, "GET", "/api/v3/qualityprofile")
    if status != 200:
        return [], (status, body)
    try:
        arr = json.loads(body) or []
    except ValueError:
        return [], (status, body)
    out = []
    for p in arr:
        if not isinstance(p, dict) or p.get("id") is None:
            continue
        out.append({"id": p.get("id"), "name": (p.get("name") or "").strip()})
    out.sort(key=lambda x: x["id"])
    return out, None


def do_whisparr_profiles(stash, zh=True):
    """发现页设置用：列出可选的质量档案。没配置 Whisparr 时 configured=False。"""
    base, key = _whisparr_cfg(stash.get_plugin_config())
    if not base or not key:
        emit_result({"mode": "whisparr_profiles", "configured": False, "profiles": []})
        return
    profiles, err = _whisparr_profiles_fetch(base, key)
    if err:
        emit_result({"mode": "whisparr_profiles", "configured": True, "ok": False,
                     "profiles": [], "error": _whisparr_err(err[0], err[1], zh)})
        return
    emit_result({"mode": "whisparr_profiles", "configured": True, "ok": True,
                 "profiles": profiles})


def do_whisparr_status(stash, stash_id, zh=True):
    base, key = _whisparr_cfg(stash.get_plugin_config())
    if not base or not key:
        emit_result({"mode": "whisparr", "configured": False})
        return
    if not stash_id:
        emit_result({"mode": "whisparr", "configured": True, "ok": False,
                     "message": _t(zh, "这条场景没有 stash-box ID", "This scene has no stash-box ID")})
        return
    movie, err = _whisparr_find(base, key, stash_id)
    if err:
        emit_result({"mode": "whisparr", "configured": True, "ok": False,
                     "message": _whisparr_err(err[0], err[1], zh)})
        return
    emit_result({"mode": "whisparr", "configured": True, "ok": True,
                 "exists": bool(movie),
                 "has_file": bool((movie or {}).get("hasFile"))})


def do_push_whisparr(stash, stash_id, title, year, profile_id, zh=True):
    base, key = _whisparr_cfg(stash.get_plugin_config())
    if not base or not key:
        emit_error(_t(zh, "Whisparr 未配置。设置里填 URL 和 API Key。",
                      "Whisparr is not configured — set the URL and API key."))
        return
    if not stash_id:
        emit_error(_t(zh, "这条场景没有 stash-box ID，无法交给 Whisparr。",
                      "This scene has no stash-box ID, so Whisparr can't match it."))
        return

    movie, err = _whisparr_find(base, key, stash_id)
    if err:
        emit_error(_whisparr_err(err[0], err[1], zh))
        return
    if movie:
        emit_result({"mode": "whisparr", "ok": True, "exists": True,
                     "message": _t(zh, "已在 Whisparr 里", "Already in Whisparr")})
        return

    status, body, _ = _whisparr_req(base, key, "GET", "/api/v3/rootfolder")
    folders = []
    if status == 200:
        try:
            folders = json.loads(body) or []
        except ValueError:
            folders = []
    if not folders:
        emit_error(_t(zh, "Whisparr 里没有根目录。先在 Whisparr 设置 → 媒体管理 里加一个。",
                      "No root folder in Whisparr. Add one under Settings → Media Management."))
        return
    root = (folders[0].get("path") or "")

    profiles, perr = _whisparr_profiles_fetch(base, key)
    if perr:
        emit_error(_whisparr_err(perr[0], perr[1], zh))
        return
    if not profiles:
        emit_error(_t(zh, "Whisparr 里没有质量档案。", "No quality profile in Whisparr."))
        return
    # 档案由发现页设置指定（值 = 档案 id）。没指定就回退：先找名字叫 Any 的，
    # 再退到 id 最小的那个。指定了但已不存在（用户改名/删档）也走同一回退，
    # 并在结果里说明用了哪个，免得他以为设置生效了。
    wanted = str(profile_id or "").strip()
    chosen = next((p for p in profiles if str(p["id"]) == wanted), None) if wanted else None
    missing = wanted if (wanted and not chosen) else ""
    if not chosen:
        chosen = next((p for p in profiles if p["name"].lower() == "any"), None) or profiles[0]

    payload = {
        "title": title or stash_id,
        "stashId": stash_id,
        "foreignId": stash_id,
        "monitored": True,
        "qualityProfileId": chosen["id"],
        "rootFolderPath": root,
        "addOptions": {"searchForMovie": True},
    }
    if year:
        try:
            payload["year"] = int(year)
        except (TypeError, ValueError):
            pass

    status, body, _ = _whisparr_req(base, key, "POST", "/api/v3/movie", payload)
    if status in (200, 201, 202):
        log_info(f"Sent scene {stash_id} to Whisparr (profile {chosen['id']} {chosen['name']})")
        if missing:
            msg = _t(zh, "未找到档案 " + missing + "，已用「" + chosen["name"] + "」发送",
                         "Profile " + missing + " not found — sent with " + chosen["name"])
        else:
            msg = _t(zh, "已发送到 Whisparr（" + chosen["name"] + "）",
                         "Sent to Whisparr (" + chosen["name"] + ")")
        emit_result({"mode": "whisparr", "ok": True, "exists": False,
                     "profile": chosen, "fallback": bool(missing),
                     "message": msg})
        return
    # 并发或重复点：校验器比查一次快，按「已在里面」处理
    if "MovieExistsValidator" in (body or ""):
        emit_result({"mode": "whisparr", "ok": True, "exists": True,
                     "message": _t(zh, "已在 Whisparr 里", "Already in Whisparr")})
        return
    emit_error(_whisparr_err(status, body, zh))


def _test_whisparr(cfg, zh=True):
    item = {"key": "whisparr", "label": "Whisparr", "ok": False, "detail": "", "hint": ""}
    base, key = _whisparr_cfg(cfg)
    # 没配不算失败：这是可选集成，配了才会出现发送按钮。但也别挂绿勾 ——
    # 绿勾意味着「测过了、通的」，未配置只是「用不上」，前端按三态渲染成短横线。
    if not base or not key:
        item["ok"] = True
        item["state"] = "skip"
        item["detail"] = _t(zh, "未配置（可选）", "Not configured (optional)")
        item["hint"] = _t(zh, "填 URL 与 API Key 后，stashdb 场景弹窗会出现发送按钮",
                          "Fill in the URL and API key to get the send button on stashdb scenes")
        return item
    status, body, _ = _whisparr_req(base, key, "GET", "/api/v3/system/status")
    if status != 200:
        item["detail"] = _whisparr_err(status, body, zh)
        return item
    ver = ""
    try:
        ver = (json.loads(body) or {}).get("version") or ""
    except ValueError:
        pass
    item["ok"] = True
    item["detail"] = f"{_host_of(base)} · Whisparr {ver or '?'}"
    status, body, _ = _whisparr_req(base, key, "GET", "/api/v3/rootfolder")
    root = ""
    if status == 200:
        try:
            arr = json.loads(body) or []
            root = (arr[0].get("path") or "") if arr else ""
        except (ValueError, IndexError, AttributeError):
            root = ""
    if root:
        item["hint"] = _t(zh, f"根目录 {root}", f"Root folder {root}")
    else:
        item["hint"] = _t(zh, "还没有根目录，发送会失败", "No root folder yet — sending will fail")
    return item


def _test_stashboxes(stash, zh=True):
    """只读配置 + 本地库统计：不发任何 stash-box 请求（用户 2026-11-02）。"""
    try:
        data = stash._gql("{configuration{general{stashBoxes{name endpoint api_key}}}}")
        boxes = ((data.get("configuration") or {}).get("general") or {}).get("stashBoxes") or []
    except Exception as e:
        return [{"key": "stashbox", "label": "stash-box", "ok": False,
                 "detail": _t(zh, f"读取 Stash 配置失败：{e}",
                              f"Could not read the Stash configuration: {e}"), "hint": ""}]
    if not boxes:
        return [{"key": "stashbox", "label": "stash-box", "ok": False,
                 "detail": _t(zh, "Stash 里没有配置 stash-box", "No stash-box is configured in Stash"),
                 "hint": _t(zh, "设置 → 元数据提供者 → stash-box 添加并认证",
                            "Settings → Metadata Providers → add and authenticate a stash-box")}]
    # 本地演员的 stash_id（一次查完，避免每个 box 查一遍）
    counts = {}
    try:
        pdata = stash._gql("{findPerformers(filter:{per_page:-1}){performers{stash_ids{endpoint stash_id}}}}")
        for p in (pdata.get("findPerformers") or {}).get("performers") or []:
            for sid in (p.get("stash_ids") or []):
                ep = (sid.get("endpoint") or "").lower()
                if ep:
                    counts[ep] = counts.get(ep, 0) + 1
    except Exception as e:
        return [{"key": "stashbox", "label": "stash-box", "ok": False,
                 "detail": _t(zh, f"统计本地演员失败：{e}",
                              f"Could not count local performers: {e}"), "hint": ""}]
    out = []
    for b in boxes:
        ep = (b.get("endpoint") or "").lower()
        n = counts.get(ep, 0)
        has_key = bool((b.get("api_key") or "").strip())
        key_state = _t(zh, "已配置 Key" if has_key else "缺少 API Key",
                       "API key set" if has_key else "API key missing")
        count_part = _t(zh, f"本地 {n} 位演员带该 box 的 ID",
                        f"{n} performers in your library carry this box's ID")
        item = {
            "key": "stashbox:" + ep,
            "label": b.get("name") or _host_of(ep),
            "ok": has_key and n > 0,
            "detail": key_state + " · " + count_part,
            "hint": "" if n else _t(zh,
                                    "本地还没有演员链接到这个 box，发现页会看不到它的数据",
                                    "No performer in your library is linked to this box yet, so the Discover page won't see its data"),
        }
        out.append(item)
    return out


def do_test(stash, zh=True):
    cfg = stash.get_plugin_config()
    items = [_test_jackett(cfg, zh), _test_downloader(cfg, zh), _test_whisparr(cfg, zh)]
    items.extend(_test_stashboxes(stash, zh))
    log_info("connection test → " + ", ".join(
        f"{i['label']}={'ok' if i['ok'] else 'fail'}" for i in items))
    emit_result({"mode": "test", "ok": all(i["ok"] for i in items), "items": items})


# ─── 增量同步：服务端权威 + 分块（2026-12-11）────────────────────────────
# 落盘结构：plugin-data/stashDiscover/sync/<host>/chunk-<ISO周>.json + catalog.json
# 分块键 = 绝对边界（ISO 周），未来日期单独一块 —— 相对桶/自然月会让老块每周变形。
# 目录清单叫 catalog：manifest / index 在 Stash 里各有主人（装包快照、插件源索引）。
SYNC_SUBDIR = "sync"
SYNC_FMT = 1
SYNC_SPILL_DAYS = 7            # 余量默认值，可由 spillDays 参数覆盖
SYNC_WINDOW_DEFAULT = 30       # 只在调用方没传 windowDays 时兜底；窗口本身由用户的发现页设置决定
SYNC_PREVIEW_KEY = "preview"   # 未来日期（预告）单独成块
SYNC_IMAGES_PER_SCENE = 3
SYNC_CHUNK_MAX_BYTES = 2 * 1024 * 1024
# 超限切分：键只由「日期 + id 哈希」决定（不看体积），增量落点才稳定。
# 周 → 天（#MMDD）→ 固定 4 桶（-0..3）；4 桶仍超就照写并记 oversized。
SYNC_SPLIT_BUCKETS = 4


def sync_dir(host):
    base = config_dir() or os.path.dirname(_PLUGIN_DIR)
    safe = re.sub(r"[^a-z0-9.\-]", "_", str(host or "unknown").lower()) or "unknown"
    d = os.path.join(base, "plugin-data", PLUGIN_ID, SYNC_SUBDIR, safe)
    os.makedirs(d, exist_ok=True)
    return d


# 同一源下按"取数口径"分目录：演员维度（默认）与工作室维度各存一份，
# 两者场景集合不同（工作室含"演员没入库"的条目），不能共用一个 catalog。
SYNC_SCOPES = ("perf", "studios")


def _scope_of(stash):
    v = str(_arg_raw(stash, "scope", "perf") or "perf").strip().lower()
    return v if v in SYNC_SCOPES else "perf"


def _scope_dir(host, scope="perf"):
    d = sync_dir(host)
    if scope == "studios":
        d = os.path.join(d, "studios")
        os.makedirs(d, exist_ok=True)
    return d


def _fnv32(text):
    """FNV-1a 32 位：前端用同一算法算收藏指纹，短到能塞进 catalog。"""
    h = 2166136261
    for ch in str(text or ""):
        h = (h ^ ord(ch)) & 0xFFFFFFFF
        h = (h * 16777619) & 0xFFFFFFFF
    return "%08x" % h


def _fav_sig(ids):
    return _fnv32("|".join(sorted(str(i).strip().lower() for i in ids if str(i or "").strip())))


def _write_atomic(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _iso_week_key(date_str):
    try:
        d = datetime.date.fromisoformat(str(date_str)[:10])
    except (TypeError, ValueError):
        return None
    y, w, _ = d.isocalendar()
    return "%04d-W%02d" % (y, w)


def _chunk_key(date_str):
    day = str(date_str or "")[:10]
    if day and day > datetime.date.today().isoformat():
        return SYNC_PREVIEW_KEY
    return _iso_week_key(day) or "0000-W00"


def _slim_scene(sc, perf_index, tag_dict, tag_idx):
    """与前端 slimSceneForCache 同口径，差别只有 details 存完整。"""
    perf = []
    for p in sc.get("performers") or []:
        pf = (p or {}).get("performer") or {}
        pid = str(pf.get("id") or "")
        if not pid:
            continue
        if pid not in perf_index:
            rec = {"n": pf.get("name") or ""}
            if pf.get("gender"):
                rec["g"] = pf["gender"]
            perf_index[pid] = rec
        perf.append(pid)
    tags = []
    for t in sc.get("tags") or []:
        nm = (t or {}).get("name")
        if not nm:
            continue
        idx = tag_idx.get(nm)
        if idx is None:
            idx = len(tag_dict)
            tag_dict.append(nm)
            tag_idx[nm] = idx
        tags.append(idx)
    imgs = [{"url": im.get("url")}
            for im in (sc.get("images") or [])[:SYNC_IMAGES_PER_SCENE] if (im or {}).get("url")]
    urls = []
    for u in sc.get("urls") or []:
        item = {"url": (u or {}).get("url")}
        site = ((u or {}).get("site") or {}).get("name")
        if site:
            item["sn"] = site
        urls.append(item)
    studio = sc.get("studio")
    if isinstance(studio, dict):
        studio = {"id": studio.get("id"), "name": studio.get("name")}
    return {
        "id": sc.get("id"),
        "title": sc.get("title"),
        "code": sc.get("code"),
        "release_date": sc.get("release_date"),
        "production_date": sc.get("production_date"),
        "duration": sc.get("duration"),
        "director": sc.get("director"),
        "details": sc.get("details"),
        "studio": studio,
        "performers": perf,
        "tags": tags,
        "images": imgs,
        "urls": urls,
    }


def _canonical(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _chunk_hash(scenes, perf_index, tag_dict):
    body = {"scenes": scenes, "perfIndex": perf_index, "tagDict": tag_dict}
    return hashlib.sha256(_canonical(body).encode("utf-8")).hexdigest()[:16]


def _sort_scenes(scenes):
    # 日期倒序、同日期按 id：前端滑窗与"命中上一轮第 N 条"都靠这个顺序
    return sorted(scenes, key=lambda s: (str(s.get("release_date") or ""), str(s.get("id") or "")),
                  reverse=True)


def _build_chunk(key, raw_scenes):
    perf_index, tag_dict, tag_idx = {}, [], {}
    slim = [_slim_scene(sc, perf_index, tag_dict, tag_idx) for sc in raw_scenes]
    slim = _sort_scenes(slim)
    dates = [s["release_date"] for s in slim if s.get("release_date")]
    payload = {
        "key": key,
        "fm": SYNC_FMT,
        "rows": len(slim),
        "hash": _chunk_hash(slim, perf_index, tag_dict),
        "minDate": min(dates) if dates else "",
        "maxDate": max(dates) if dates else "",
        "perfIndex": perf_index,
        "tagDict": tag_dict,
        "scenes": slim,
    }
    return payload, _canonical(payload)


def _chunk_meta(payload, text):
    return {
        "key": payload["key"],
        "hash": payload["hash"],
        "rows": payload["rows"],
        "bytes": len(text.encode("utf-8")),
        "minDate": payload["minDate"],
        "maxDate": payload["maxDate"],
    }


def _chunk_path(d, key):
    return os.path.join(d, "chunk-%s.json" % key)


def _catalog_path(d):
    return os.path.join(d, "catalog.json")


def _load_catalog(d):
    try:
        with open(_catalog_path(d), "r", encoding="utf-8") as f:
            cat = json.load(f)
        if isinstance(cat, dict) and cat.get("fm") == SYNC_FMT:
            return cat
    except (OSError, ValueError):
        pass
    return {"fm": SYNC_FMT, "rev": 0, "chunks": []}


def _read_chunk(d, key):
    try:
        with open(_chunk_path(d, key), "r", encoding="utf-8") as f:
            ch = json.load(f)
        return ch if isinstance(ch, dict) else None
    except (OSError, ValueError):
        return None


def _arg_raw(stash, key, default=None):
    v = stash.get_arg_raw(key, default)
    if isinstance(v, dict) and "str" in v:
        return v["str"]
    return v


def _base_of(key):
    """分片键 → 所属基准块：2026-W50#1210-2 → 2026-W50；preview#1224 → preview。"""
    k = str(key or "")
    i = k.find("#")
    return k[:i] if i >= 0 else k


def _bucket_of(sid):
    h = hashlib.sha1(str(sid or "").encode("utf-8")).hexdigest()
    return int(h[:2], 16) % SYNC_SPLIT_BUCKETS


def _day_key(base, day):
    d = str(day or "")[:10]
    mmdd = (d[5:7] + d[8:10]) if len(d) == 10 else "0000"
    return "%s#%s" % (base, mmdd)


def _expand_slim(chunk, sc):
    """把已落盘的瘦场景还原成 _build_chunk 吃得下的形状（标签下标、演员 id 都要展开）。"""
    perf_index = chunk.get("perfIndex") or {}
    tag_dict = chunk.get("tagDict") or []
    perf = []
    for pid in sc.get("performers") or []:
        rec = perf_index.get(str(pid)) or {}
        perf.append({"performer": {"id": pid, "name": rec.get("n") or "", "gender": rec.get("g")}})
    tags = []
    for idx in sc.get("tags") or []:
        if isinstance(idx, int) and 0 <= idx < len(tag_dict):
            tags.append({"name": tag_dict[idx]})
    urls = []
    for u in sc.get("urls") or []:
        item = {"url": (u or {}).get("url")}
        if (u or {}).get("sn"):
            item["site"] = {"name": u["sn"]}
        urls.append(item)
    out = dict(sc)
    out["performers"] = perf
    out["tags"] = tags
    out["images"] = [{"url": (im or {}).get("url")} for im in sc.get("images") or []]
    out["urls"] = urls
    return out


def _parts_for(base, raw_scenes):
    """按 2MB 上限把一组场景切成 1..N 个块；键只由日期与 id 决定，重跑结果一致。"""
    whole, text = _build_chunk(base, raw_scenes)
    if len(text.encode("utf-8")) <= SYNC_CHUNK_MAX_BYTES:
        return [whole]
    by_day = {}
    for sc in raw_scenes:
        by_day.setdefault(str((sc or {}).get("release_date") or "")[:10], []).append(sc)
    parts = []
    for day in sorted(by_day):
        group = by_day[day]
        dkey = _day_key(base, day)
        dwhole, dtext = _build_chunk(dkey, group)
        if len(dtext.encode("utf-8")) <= SYNC_CHUNK_MAX_BYTES:
            parts.append(dwhole)
            continue
        buckets = {}
        for sc in group:
            buckets.setdefault(_bucket_of((sc or {}).get("id")), []).append(sc)
        for b in sorted(buckets):
            parts.append(_build_chunk("%s-%d" % (dkey, b), buckets[b])[0])
    return parts


def _ingest(host, scenes, mode="full", window=None, spill=None, sweep=False,
            scope="perf", extra=None):
    """把一批原始场景写进某个源（某个口径）的块目录。sync_put 与 sync_fetch 共用这一条路。

    sweep=True 表示"这一轮的取数覆盖了该源窗口内全部条目"（py 取数即如此），
    此时预告块整块重取、取不到就下线；前端交来的增量不许这么干，它只覆盖一小段。
    """
    window = int(window or SYNC_WINDOW_DEFAULT)
    window = max(1, min(window, 3650))
    spill = SYNC_SPILL_DAYS if spill is None else max(0, min(int(spill), 365))

    d = _scope_dir(host, scope)
    cat = _load_catalog(d)
    # 窗口标记只跟着「这轮真的覆盖了整个窗口」的轮次走：incr 只从水位补新增，
    # 若把调用方传的更大 windowDays 直接记上去，前端「days > catDays 才整份重取」
    # 的自愈判断就永久失效，多出来那段历史再也补不回来（2026-12-12 实测）。
    if mode != "full" and int(cat.get("windowDays") or 0):
        window = min(int(cat["windowDays"]), window)
    old_meta = {m.get("key"): m for m in (cat.get("chunks") or []) if m.get("key")}

    groups = {}
    for sc in scenes:
        groups.setdefault(_chunk_key((sc or {}).get("release_date")), []).append(sc)

    written, new_meta, skipped, oversized = [], {}, [], []
    dropped_early = []
    # 旧块按「基准块」归族：2026-W50 / 2026-W50#1210 / 2026-W50#1210-2 同属 2026-W50
    family_old = {}
    for k, m in old_meta.items():
        family_old.setdefault(_base_of(k), {})[k] = m

    for base, group in groups.items():
        fam = family_old.get(base) or {}
        # 预告整块重取：未来日期会被改期/删条目，合并会留下幽灵
        rebuild = fam and mode == "incr" and not (sweep and base == SYNC_PREVIEW_KEY)
        raw = list(group)
        if rebuild:
            # 以「周」为单位重建而不是按分片并：分片边界随体积变，按块合并会错位
            by_id = {}
            for k in sorted(fam):
                ch = _read_chunk(d, k) or {}
                for sc in ch.get("scenes") or []:
                    by_id[str(sc.get("id"))] = _expand_slim(ch, sc)
            for sc in raw:
                by_id[str(sc.get("id"))] = sc
            raw = list(by_id.values())

        keep_keys = set()
        for payload in _parts_for(base, raw):
            key = payload["key"]
            keep_keys.add(key)
            text = _canonical(payload)
            prev = fam.get(key)
            # 内容一样就不必重写（文件不在、清单里没记，都当作"要写"）
            old_hash = ""
            if prev and os.path.isfile(_chunk_path(d, key)):
                old_hash = prev.get("hash") or ""
            if payload["hash"] == old_hash:
                skipped.append(key)
                new_meta[key] = prev
                continue
            if len(text.encode("utf-8")) > SYNC_CHUNK_MAX_BYTES:
                oversized.append(key)    # 单日 4 桶仍超限：照写，留痕（治源站口径而非继续拆）
            _write_atomic(_chunk_path(d, key), text)
            written.append(key)
            new_meta[key] = _chunk_meta(payload, text)

        # 这一族里没再出现的分片（数据缩回整周、或某天整片消失）整块下线
        for k in sorted(fam):
            if k in keep_keys:
                continue
            dropped_early.append(k)
            try:
                os.remove(_chunk_path(d, k))
            except OSError:
                pass

    # full 的语义是"这一次就是该窗口的全貌"：没出现在本轮的块属于源站已删，整块下线
    dropped = list(dropped_early)
    if mode != "incr":
        for key in list(old_meta):
            if _base_of(key) in groups or key in dropped:
                continue
            dropped.append(key)
            try:
                os.remove(_chunk_path(d, key))
            except OSError:
                pass
    elif sweep and SYNC_PREVIEW_KEY not in groups:
        # 整轮扫过却没有未来日期的条目 → 源站已把预告下架/改期
        for k in [x for x in old_meta if _base_of(x) == SYNC_PREVIEW_KEY]:
            if k in dropped:
                continue
            dropped.append(k)
            try:
                os.remove(_chunk_path(d, k))
            except OSError:
                pass

    # 窗口外（窗口 + 余量）的块整块丢掉，文件一起删
    cutoff = (datetime.date.today() - datetime.timedelta(days=window + spill)).isoformat()
    metas = dict(old_meta)
    metas.update(new_meta)
    kept, pruned = [], []
    for key, m in metas.items():
        if key in dropped:
            continue
        if key != SYNC_PREVIEW_KEY and (m.get("maxDate") or "") and m["maxDate"] < cutoff:
            pruned.append(key)
            try:
                os.remove(_chunk_path(d, key))
            except OSError:
                pass
            continue
        kept.append(m)
    kept.sort(key=lambda m: (m.get("key") == SYNC_PREVIEW_KEY, str(m.get("key") or "")))

    cat = {
        "fm": SYNC_FMT,
        "host": host,
        "scope": scope,
        "windowDays": window,
        "spillDays": spill,
        "generatedAt": int(time.time()),
        "rev": int(cat.get("rev") or 0) + 1,
        "chunks": kept,
    }
    for k, v in (extra or {}).items():
        cat[k] = v
    _write_atomic(_catalog_path(d), _canonical(cat))
    log_info("sync %s/%s %s: %d scenes → %d chunks (written %d, skipped %d, pruned %d)"
             % (host, scope, mode, len(scenes), len(kept), len(written), len(skipped), len(pruned)))
    return {
        "host": host,
        "scope": scope,
        "syncMode": mode,
        "rev": cat["rev"],
        "windowDays": window,
        "spillDays": spill,
        "written": written,
        "skipped": skipped,
        "dropped": dropped,
        "pruned": pruned,
        "oversized": oversized,
        "chunks": kept,
    }


def _arg_int(stash, key, default, lo, hi):
    raw = _arg_raw(stash, key, None)
    if raw is None or raw == "":
        v = default
    else:
        try:
            # 显式 0 是有效值（spillDays=0 = 不留余量），不能走 `or default`
            v = int(raw)
        except (TypeError, ValueError):
            v = default
    return max(lo, min(v, hi))


def do_sync_put(stash, zh=True):
    host = str(_arg_raw(stash, "host", "") or "").strip()
    if not host:
        emit_error(_t(zh, "缺少 host，无法确定落到哪个库的目录",
                      "Missing host: cannot decide which library directory to write"))
        return
    scenes = _arg_raw(stash, "scenes", []) or []
    if not isinstance(scenes, list):
        emit_error(_t(zh, "scenes 需要是数组", "scenes must be a list"))
        return
    mode = str(_arg_raw(stash, "syncMode", "full") or "full").strip().lower()
    out = _ingest(host, scenes,
                  mode=mode,
                  window=_arg_int(stash, "windowDays", SYNC_WINDOW_DEFAULT, 1, 3650),
                  spill=_arg_int(stash, "spillDays", SYNC_SPILL_DAYS, 0, 365),
                  scope=_scope_of(stash))
    out["mode"] = "sync_put"
    emit_result(out)


# ─── 取数：py 直连源站（GraphQL 源走 stash-box；TPDB 走它自家 REST）──────────
SYNC_BOX_PAGE_SIZE = 500
SYNC_BOX_MAX_PAGES = 20
SYNC_PERF_BATCH = 200
SYNC_BOX_TIMEOUT = 20
SYNC_BOX_TIMEOUT_HEAVY = 35
SYNC_BOX_OVERLAP_DAYS = 1      # 源站会晚索引：水位回退一天，省得漏条目
SYNC_BOX_FIELDS = ("id title code details release_date production_date duration director "
                   "urls { url site { name } } "
                   "studio { id name } "
                   "performers { as performer { id name gender } } "
                   "tags { id name } "
                   "images { url }")
SYNC_BOX_QUERY = ("query($input:SceneQueryInput!){queryScenes(input:$input){count scenes{%s}}}"
                  % SYNC_BOX_FIELDS)


def _host_of(endpoint):
    ep = str(endpoint or "").strip().rstrip("/").lower()
    ep = ep.split("://", 1)[-1]
    if ep.endswith("/graphql"):
        ep = ep[: -len("/graphql")]
    return ep


# Cloudflare 前置的源（javstash / TPDB）见到 Python 的默认 UA 直接 403（error 1010）
SYNC_BOX_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
               "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


def _box_api(endpoint, api_key, variables, timeout, tries=3):
    """直连 stash-box。

    这里是纯读请求，重试安全（与页面内取数"失败不重试"不同：那边重试会吃掉页面预算）。
    实测 javstash 从国内直连单次 4.5s~77s 抖动，不重试基本跑不完一整轮。
    """
    url = str(endpoint or "").strip().rstrip("/")
    if not url.endswith("/graphql"):
        url += "/graphql"
    last = None
    for attempt in range(max(1, tries)):
        req = urllib.request.Request(
            url,
            data=json.dumps({"query": SYNC_BOX_QUERY, "variables": variables}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json",
                     "ApiKey": api_key or "", "User-Agent": SYNC_BOX_UA},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
            body = json.loads(raw.decode("utf-8"))
            if body.get("errors"):
                raise RuntimeError("stash-box error: %s" % (body["errors"],))
            return ((body.get("data") or {}).get("queryScenes")) or {}
        except urllib.error.HTTPError as e:
            last = e
            # 4xx 是鉴权/参数问题，重试没意义
            if e.code < 500:
                raise
        except Exception as e:
            last = e
        if attempt + 1 < tries:
            time.sleep(1.5 * (attempt + 1))
    raise last if last else RuntimeError("stash-box request failed")


def _box_scenes(endpoint, api_key, box_ids, since, timeout, kind="performers"):
    """一个源、一批 id（演员或工作室）、一段起始日期：翻页取到 count 满足或触顶。"""
    total = 0
    out = []
    for page in range(1, SYNC_BOX_MAX_PAGES + 1):
        inp = {
            "per_page": SYNC_BOX_PAGE_SIZE,
            "page": page,
            "sort": "DATE",
            "direction": "DESC",
        }
        if box_ids:
            inp[kind] = {"value": box_ids, "modifier": "INCLUDES"}
        if since:
            inp["date"] = {"value": since, "modifier": "GREATER_THAN"}
        res = _box_api(endpoint, api_key, {"input": inp}, timeout)
        rows = res.get("scenes") or []
        total = int(res.get("count") or 0)
        out.extend(rows)
        if not rows or len(rows) < SYNC_BOX_PAGE_SIZE:
            break
        if page * SYNC_BOX_PAGE_SIZE >= total:
            break
    return out


def _linked_performers_by_box(stash):
    """endpoint → [stash-box 侧的演员 id]；本地没链接演员的源直接跳过。"""
    data = stash._gql("{findPerformers(filter:{per_page:-1}){performers{id name stash_ids{endpoint stash_id}}}}")
    out = {}
    for p in (data.get("findPerformers") or {}).get("performers") or []:
        for sid in (p.get("stash_ids") or []):
            ep = (sid.get("endpoint") or "").lower()
            box_id = str(sid.get("stash_id") or "").strip()
            if ep and box_id:
                out.setdefault(ep, [])
                if box_id not in out[ep]:
                    out[ep].append(box_id)
    return out


def _watermark(d):
    """各块 maxDate 的最大值（预告块不参与，否则水位会被未来日期顶到明天）。"""
    cat = _load_catalog(d)
    days = [m.get("maxDate") for m in (cat.get("chunks") or [])
            if m.get("key") != SYNC_PREVIEW_KEY and m.get("maxDate")]
    return max(days) if days else ""


def _linked_favorite_studios_by_box(stash):
    """endpoint → [收藏工作室在 stash-box 侧的 id]。工作室 tab 的镜像就按这份 id 取数。"""
    data = stash._gql("{findStudios(studio_filter:{favorite:true},filter:{per_page:-1})"
                      "{studios{id name stash_ids{endpoint stash_id}}}}")
    out = {}
    for s in (data.get("findStudios") or {}).get("studios") or []:
        for sid in (s.get("stash_ids") or []):
            ep = (sid.get("endpoint") or "").lower()
            box_id = str(sid.get("stash_id") or "").strip()
            if ep and box_id:
                out.setdefault(ep, [])
                if box_id not in out[ep]:
                    out[ep].append(box_id)
    return out


# ─── TPDB：GraphQL 的 queryScenes 恒 null，改走它自家 REST（2026-12-12）────────
# 前端一直这么干（stashDiscover.js 的 tpdb* 系列），这里把同一套 URL 形状搬过来，
# 镜像就不再依赖浏览器取数。页长上限来自 422 正文「not be greater than 25」。
TPDB_REST_BASE = "https://api.theporndb.net"
TPDB_PER_PAGE = 25
TPDB_MAX_PAGES = 80          # 每站点翻页上限（25/页 = 2000 条）；ManyVids 一个月实测 400 页
TPDB_MAX_ROWS = 400          # 每个查询单元（一个站点 / 一批演员）最多留多少条：只留最新，
                             # 否则 ManyVids 这种一个月 1 万条的会把单块撑过 2MB、首建拖到 2 分半
TPDB_REST_TIMEOUT = 25
TPDB_REST_GAP = 0.4          # 串行节流：论坛说限速已取消，留一点余量
TPDB_REST_BATCH = 20         # 演员批量：URL 里 performers[i]=x 的键数


def _tpdb_api(api_key, path, timeout=None, tries=3):
    """REST GET（鉴权是 Bearer，不是 stash-box 的 ApiKey）。纯读，重试安全。"""
    url = TPDB_REST_BASE + path
    last = None
    for attempt in range(max(1, tries)):
        if TPDB_REST_GAP:
            time.sleep(TPDB_REST_GAP)
        req = urllib.request.Request(
            url,
            headers={"Accept": "application/json",
                     "Authorization": "Bearer %s" % (api_key or ""),
                     "User-Agent": SYNC_BOX_UA},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout or TPDB_REST_TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None                     # 记录不存在 ≠ 失败，交给调用方记 skipped
            if e.code in (401, 403):
                raise RuntimeError("TPDB 鉴权失败 HTTP %d" % e.code)
            last = e
            if e.code < 500:
                raise
        except Exception as e:
            last = e
        if attempt + 1 < tries:
            time.sleep(1.5 * (attempt + 1))
    raise last if last else RuntimeError("TPDB 请求失败")


def _tpdb_img_url(v):
    if not v:
        return ""
    if isinstance(v, str):
        return v
    if isinstance(v, dict):
        return v.get("full") or v.get("large") or v.get("medium") or v.get("small") or ""
    return ""


def _tpdb_gender(raw):
    s = str(raw or "").strip().upper()
    if not s:
        return ""
    if s in ("WEIBLICH", "FEMALE", "F", "WOMAN"):
        return "FEMALE"
    if s in ("MALE", "M", "MANN", "M\u00c4NNLICH"):
        return "MALE"
    if s in ("TRANSGENDER_FEMALE", "TRANS_FEMALE", "TRANSFEMALE"):
        return "TRANSGENDER_FEMALE"
    if s in ("TRANSGENDER_MALE", "TRANS_MALE", "TRANSMALE"):
        return "TRANSGENDER_MALE"
    if s in ("NON_BINARY", "NONBINARY", "NB"):
        return "NON_BINARY"
    return ""


def _tpdb_int_id(api_key, kind, uuid):
    """uuid → REST 过滤用的整数 id（站点 id / 演员 parent _id）。"""
    path = ("/sites/" if kind == "studio" else "/performers/") + urllib.parse.quote(str(uuid), safe="")
    d = _tpdb_api(api_key, path)
    if not isinstance(d, dict):
        return None
    if isinstance(d.get("data"), dict):
        d = d["data"]
    if kind == "studio":
        return d.get("id")
    if d.get("is_parent") is False:      # 站点级记录，不能当演员查询
        return None
    return d.get("_id")


def _tpdb_scene(raw):
    """REST 场景 → 与 stash-box GraphQL 同形状，后面走 _slim_scene 同一套。"""
    site = raw.get("site") or {}
    imgs = []
    for u in (_tpdb_img_url(raw.get("background")), raw.get("poster"), raw.get("image"),
              _tpdb_img_url(raw.get("background_back")), raw.get("back_image"),
              raw.get("poster_image")):
        if u and not any(x.get("url") == u for x in imgs):
            imgs.append({"url": u})
    urls = []
    if raw.get("url"):
        urls.append({"url": raw["url"], "site": {"name": site.get("name") or ""}})
    for l in raw.get("links") or []:
        u = l if isinstance(l, str) else ((l or {}).get("url") or "")
        if u and not any(x.get("url") == u for x in urls):
            urls.append({"url": u, "site": {"name": site.get("name") or ""}})
    perf = []
    for p in raw.get("performers") or []:
        par = p.get("parent") or {}
        pid = par.get("id") or p.get("id")
        if not pid:
            continue
        nm = p.get("name") or par.get("name") or ""
        g = (_tpdb_gender((p.get("extra") or {}).get("gender"))
             or _tpdb_gender((par.get("extras") or {}).get("gender"))
             or _tpdb_gender(par.get("gender")))
        perf.append({"as": nm, "performer": {"id": str(pid), "name": nm, "gender": g}})
    sid = site.get("uuid") or (str(site.get("id")) if site.get("id") is not None else "")
    return {
        "id": str(raw.get("id") or ""),
        "title": raw.get("title") or "",
        "code": raw.get("sku") or raw.get("external_id") or "",
        "details": raw.get("description") or "",
        "release_date": str(raw.get("date") or "")[:10],
        "duration": raw.get("duration") or 0,
        "urls": urls,
        "studio": ({"id": sid, "name": site.get("name") or ""} if site else None),
        "performers": perf,
        "tags": [{"id": (t.get("uuid") or str(t.get("id") or "")), "name": t.get("name") or ""}
                 for t in (raw.get("tags") or []) if (t or {}).get("name")],
        "images": imgs,
    }


def _tpdb_scenes(api_key, kind, uuid_ids, since):
    """uuid 列表 → 场景数组。站点必须单查（site_operation 只认单值）；演员走 OR 批量。"""
    scenes, seen, skipped = [], set(), []
    pairs = []
    for uid in uuid_ids:
        iid = _tpdb_int_id(api_key, "studio" if kind == "studios" else "performer", uid)
        if iid is None:
            skipped.append(str(uid))
        else:
            pairs.append((str(uid), iid))
    jobs = []
    if kind == "studios":
        for uid, iid in pairs:
            jobs.append((uid, "/scenes?site_id=%d&site_operation=Site%%2FParent" % iid))
    else:
        for i in range(0, len(pairs), TPDB_REST_BATCH):
            part = pairs[i:i + TPDB_REST_BATCH]
            jobs.append(("", "/scenes?" + "&".join("performers[%d]=x" % iid for _, iid in part)))
    tail = "&per_page=%d&orderBy=recently_released" % TPDB_PER_PAGE
    if since:
        tail += "&date=%s&date_operation=" % urllib.parse.quote(since, safe="") + "%3E"
    truncated = False
    for owner, path in jobs:
        got, page = 0, 1
        while page <= TPDB_MAX_PAGES and got < TPDB_MAX_ROWS:
            j = _tpdb_api(api_key, path + tail + "&page=%d" % page)
            rows = ((j or {}).get("data") or []) if isinstance(j, dict) else []
            if not rows:
                break
            for raw in rows:
                sc = _tpdb_scene(raw)
                if not sc["id"] or sc["id"] in seen:
                    continue
                # 父站点会连子站点的片一起返回：归回被查的那个工作室（与前端 tpdbStampStudio 同口径）
                if owner and sc.get("studio"):
                    sc["studio"]["id"] = owner
                seen.add(sc["id"])
                scenes.append(sc)
                got += 1
                if got >= TPDB_MAX_ROWS:
                    break
            last = int(((j or {}).get("meta") or {}).get("last_page") or 1)
            if page >= last:
                break
            page += 1
        if got >= TPDB_MAX_ROWS or page > TPDB_MAX_PAGES:
            truncated = True
    return scenes, skipped, truncated


def do_sync_fetch(stash, zh=True):
    data = stash._gql("{configuration{general{stashBoxes{name endpoint api_key}}}}")
    boxes = ((data.get("configuration") or {}).get("general") or {}).get("stashBoxes") or []
    only = str(_arg_raw(stash, "host", "") or "").strip().lower()
    mode = str(_arg_raw(stash, "syncMode", "incr") or "incr").strip().lower()
    mode = "full" if mode == "full" else "incr"
    window = _arg_int(stash, "windowDays", SYNC_WINDOW_DEFAULT, 1, 3650)
    spill = _arg_int(stash, "spillDays", SYNC_SPILL_DAYS, 0, 365)
    timeout = _arg_int(stash, "timeoutSec", SYNC_BOX_TIMEOUT_HEAVY, 5, 120)
    scope = _scope_of(stash)
    kind = "studios" if scope == "studios" else "performers"

    linked = (_linked_favorite_studios_by_box(stash) if scope == "studios"
              else _linked_performers_by_box(stash))
    today = datetime.date.today()
    floor = (today - datetime.timedelta(days=window)).isoformat()

    results, skipped_boxes = [], []
    for box in boxes:
        ep = (box.get("endpoint") or "").lower()
        host = _host_of(ep)
        if only and host != only:
            continue
        box_ids = linked.get(ep) or []
        api_key = (box.get("api_key") or "").strip()
        is_tpdb = "theporndb" in host
        if not box_ids or not api_key:
            reason = ("no-favorite-studios" if scope == "studios" else "no-linked-performers") \
                if api_key else "no-api-key"
            skipped_boxes.append({"host": host or ep, "reason": reason})
            continue

        # 水位：增量从上一轮最新一天往前退一天；全量从窗口起点
        d = _scope_dir(host, scope)
        since = floor
        if mode == "incr":
            wm = _watermark(d)
            if wm:
                try:
                    wm_day = datetime.date.fromisoformat(wm[:10])
                    wm_day = min(wm_day, today)
                    since = max(floor, (wm_day - datetime.timedelta(days=SYNC_BOX_OVERLAP_DAYS)).isoformat())
                except ValueError:
                    since = floor

        scenes, seen, batches, failed = [], set(), 0, None
        skipped_ids, truncated = [], False
        if is_tpdb:
            # TPDB 的 GraphQL queryScenes 恒 null（date 只收 String）→ 同前端一样走 REST
            batches = 1
            try:
                scenes, skipped_ids, truncated = _tpdb_scenes(api_key, kind, box_ids, since)
            except Exception as e:
                failed = str(e)
        else:
            for i in range(0, len(box_ids), SYNC_PERF_BATCH):
                chunk_ids = box_ids[i:i + SYNC_PERF_BATCH]
                batches += 1
                try:
                    rows = _box_scenes(ep, api_key, chunk_ids, since, timeout, kind=kind)
                except Exception as e:
                    failed = str(e)
                    break
                for sc in rows:
                    sid = str((sc or {}).get("id") or "")
                    if sid and sid not in seen:
                        seen.add(sid)
                        scenes.append(sc)
        if failed:
            # 一批失败就整轮作废：宁可这一轮空转，也不写半份数据（下轮水位不动，不会丢）
            results.append({"host": host, "scope": scope, "ok": False, "since": since,
                            "batches": batches, "rows": len(scenes), "error": failed})
            continue

        extra = None
        if scope == "studios":
            # 收藏指纹跟着 catalog 走：浏览器换收藏后不必等窗口过期就能发现"该重取"
            extra = {"favSig": _fav_sig(box_ids), "favCount": len(box_ids)}
        if is_tpdb and truncated:
            # 留个痕：这个源有查询单元撞到行数/页数上限（只取到最新那部分）
            extra = dict(extra or {})
            extra["truncated"] = True
        out = _ingest(host, scenes, mode=mode, window=window, spill=spill, sweep=True,
                      scope=scope, extra=extra)
        row = {"host": host, "scope": scope, "ok": True, "since": since,
               "batches": batches, "rows": len(scenes), "rev": out["rev"],
               "written": out["written"], "skipped": out["skipped"],
               "dropped": out["dropped"], "pruned": out["pruned"],
               "oversized": out["oversized"],
               "totalRows": sum(c.get("rows") or 0 for c in out["chunks"])}
        if is_tpdb:
            # REST 专有：解析不到整数 id 的 uuid（站点级记录/已删/合并）与翻页触顶
            row["via"] = "rest"
            row["skippedIds"] = skipped_ids
            row["truncated"] = truncated
        results.append(row)

    if not results and not skipped_boxes:
        emit_error(_t(zh, "没有找到可用的 stash-box（检查 设置 → 元数据提供者 与 API Key）",
                      "No usable stash-box found (check Settings → Metadata Providers and API keys)"))
        return
    emit_result({"mode": "sync_fetch", "scope": scope, "syncMode": mode, "windowDays": window,
                 "spillDays": spill, "sources": results, "skipped": skipped_boxes})


def do_chunk_get(stash, zh=True):
    host = str(_arg_raw(stash, "host", "") or "").strip()
    if not host:
        emit_error(_t(zh, "缺少 host", "Missing host"))
        return
    scope = _scope_of(stash)
    d = _scope_dir(host, scope)
    cat = _load_catalog(d)
    keys = _arg_raw(stash, "keys", None)
    if not keys:
        emit_result({"mode": "chunk_get", "host": host, "scope": scope, "catalog": cat})
        return
    if isinstance(keys, str):
        keys = [keys]
    chunks, missing = {}, []
    for k in keys:
        ch = _read_chunk(d, str(k))
        if ch:
            chunks[str(k)] = ch
        else:
            missing.append(str(k))
    emit_result({"mode": "chunk_get", "host": host, "scope": scope, "rev": cat.get("rev"),
                 "chunks": chunks, "missing": missing})


def main():
    try:
        if len(sys.argv) > 1:
            arg = sys.argv[1]
            if arg.endswith(".json") and os.path.isfile(arg):
                with open(arg, "r", encoding="utf-8") as f:
                    fragment = json.load(f)
                try:
                    os.unlink(arg)
                except OSError:
                    pass
            else:
                fragment = json.loads(arg)
        else:
            fragment = json.loads(sys.stdin.read())

        stash = StashInterface(fragment)
        mode = stash.get_mode()
        zh = want_zh(stash)

        if mode == "search":
            query = _safe_text(stash.get_arg("query", ""))
            if not query:
                emit_error(_t(zh, "没有搜索关键词。", "No search query provided."))
            else:
                do_search(stash, query, zh)
        elif mode == "push_download":
            magnet = _safe_text(stash.get_arg("magnet", ""))
            link = _safe_text(stash.get_arg("link", ""))
            savepath = _safe_text(stash.get_arg("savepath", ""))
            do_push_download(stash, magnet=magnet, link=link, savepath=savepath, zh=zh)
        elif mode == "whisparr_status":
            do_whisparr_status(stash, _safe_text(stash.get_arg("stash_id", "")), zh)
        elif mode == "whisparr_push":
            do_push_whisparr(
                stash,
                _safe_text(stash.get_arg("stash_id", "")),
                _safe_text(stash.get_arg("title", "")),
                _safe_text(stash.get_arg("year", "")),
                _safe_text(stash.get_arg("profile", "")),
                zh,
            )
        elif mode == "whisparr_profiles":
            do_whisparr_profiles(stash, zh)
        elif mode == "test":
            do_test(stash, zh)
        elif mode == "meta_get":
            do_meta_get(stash, zh)
        elif mode == "meta_query":
            do_meta_query(stash, zh)
        elif mode == "meta_put":
            do_meta_put(stash, zh)
        elif mode == "meta_patch":
            do_meta_patch(stash, zh)
        elif mode == "meta_merge":
            do_meta_merge(stash, zh)
        elif mode == "meta_reset":
            do_meta_reset(stash, zh)
        elif mode == "sync_put":
            do_sync_put(stash, zh)
        elif mode == "chunk_get":
            do_chunk_get(stash, zh)
        elif mode == "sync_fetch":
            do_sync_fetch(stash, zh)
        else:
            emit_error(f"Unknown mode: {mode or '(empty)'}")

    except Exception as e:
        log_error(f"FATAL: {repr(e)}")
        import traceback
        traceback.print_exc(file=sys.stderr)
        # stdout 是唯一的结果通道，异常也要从那里回，否则前端只看到超时
        emit_error(f"{type(e).__name__}: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
