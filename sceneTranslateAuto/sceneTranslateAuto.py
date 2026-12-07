#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Scene Translate Auto v1.3.6: 自动翻译场景标题/简介为目标语言（sceneTranslate 的无 UI 版本）。

- 钩子 Scene.Create.Post / Scene.Update.Post：预检（语言启发式 + 番号/长度过滤）通过后，
  写入 pending 队列并 spawn 单例后台 worker 处理（hook 保持零网络、毫秒级返回）；
  任务带入队时间戳与 title/details 快照，worker 按 hookDelaySeconds（默认 25s）延迟处理，
  等待 nfo/javstashAutofill+ 等插件先写入元数据（同场景覆盖合并；快照未变的相关更新
  跳过重入队不刷新延迟，仅内容变化才顺延——只处理"最后一次内容变化后静默 N 秒"的快照）。
- 任务 "Full Scan & Translate"（手动触发）：全库分页扫描存量场景，按 batchSize 分组并发翻译
  + 限速 + 断点续扫（缓存跳过），不经过入队延迟。
- 任务 "Full Scan (Preview)"（手动触发，dry-run）：仅扫描审计需翻译的场景/图库数量，
  不调用翻译 API、不写回；摘要输出到 Stash 任务日志，全量目标清单写入插件日志文件。
- 进度可见：Stash 日志页只留结果——钩子正常路径静默，worker 收尾写一行汇总（数量/耗时/
  统计，任务少时带逐条结果，多时带前几个 id，末尾 `details: scene_translate_auto.log`
  指向明细）；全量任务按 10% 台阶出合并统计、收尾一行总账；逐场景明细只进插件日志文件，
  一次运行超过 30 行明细时日志页只留前 30 行并补一行说明。worker 是 detach 子进程，自己的
  stderr 只进 worker.log，进不了 Stash 日志，因此靠 runPluginOperation(mode=report) 让
  Stash 再拉起一次本插件把报告打到 stderr。
- 失败台账：失败场景/图库写入 auto_state/dead_letter.jsonl（时间/id/原因），失败报告行末尾
  标注该文件；插件不自动重试，重跑靠重新触发钩子或全量任务。
- 语言判断（预检与复检共用同一张 cls 表，见 classify / is_target_class）：番号全文匹配跳过；
  出现假名判日文（只认假名字母，・ー 等符号不算）；含 CJK 无假名判中文（纯汉字日文与中文
  字形重合、启发式分不开，需要时用 config.json 的 alwaysTranslateCJK 强行送翻）；
  含谚文判韩语；
  含西里尔文判俄语；含阿拉伯文判阿拉伯语；含拉丁扩展变音符判拉丁语族（法/德/西/葡/意共用）；
  纯 ASCII 判英文；其余 other。目标语言支持 zh-CN/zh-TW/en/ja/ko/ru/ar/fr/de/es/pt/it。
  翻译后复检：结果已是目标语言且与原文不同才写回（防循环主防线）。
- 写回仅 title/details 字段（sceneUpdate / galleryUpdate），code（番号）字段绝不写。
- 图库同步：worker 处理场景时顺带翻译其关联 galleries 的 title/details（按图库自身语言判断，
  已译/手动编辑过的图库不碰；galleryUpdate 写回不触发本插件 hook，无循环）。由 Stash 设置页
  gallerySync 开关控制（默认开）。
- 标准库 only。引擎密钥与限速等参数在插件目录 config.json；引擎/语言/并发在 Stash 插件页。
"""

import sys
import json
import os
import re
import time
import random
import hashlib
import datetime
import threading
import subprocess
from urllib.request import Request, urlopen
from urllib.parse import urlencode
from concurrent.futures import ThreadPoolExecutor

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(PLUGIN_DIR, "config.json")
STATE_DIR = os.path.join(PLUGIN_DIR, "auto_state")
PENDING_DIR = os.path.join(STATE_DIR, "pending")
LOG = os.path.join(PLUGIN_DIR, "scene_translate_auto.log")
PID_FILE = os.path.join(STATE_DIR, "worker.pid")
CACHE_FILE = os.path.join(STATE_DIR, "translated_cache.json")
DEAD_FILE = os.path.join(STATE_DIR, "dead_letter.jsonl")
REPORT_PENDING = os.path.join(STATE_DIR, "report_pending.jsonl")
# 队列静默窗口：pending 目录见空后再等这么久复查一次，避免 worker 刚好退出、新任务无人认领
DRAIN_GRACE_SECONDS = 3

# ─── 默认配置（config.json 覆盖；引擎/语言/开关/并发由 Stash 插件页覆盖）──────────
DEFAULTS = {
    "googleApiKey": "",
    "microsoftApiKey": "",
    "microsoftRegion": "global",
    "baiduAppId": "",
    "baiduSecret": "",
    "openaiApiKey": "",
    "openaiModel": "gpt-4o-mini",
    "openaiBaseUrl": "",
    "deeplApiKey": "",
    "deeplFreeApi": False,
    "deeplBaseUrl": "",
    "rateLimits": {"google_free": 3, "google_api": 3, "microsoft": 2, "baidu": 1, "openai": 2, "deepl": 2},
    "batchSize": 10,
    "gallerySync": True,
    "codePattern": r"(?:FC2[-_ ]?PPV[-_ ]?\d{5,7}|FC2[-_ ]?\d{5,7}|[A-Za-z]{2,10}[-_ ]?\d{2,6}|\d{6}[-_ ]?\d{2,5}|[A-Za-z]\d{4})",
    "minLength": 4,
    # 纯 CJK 无假名（中文与「纯汉字日文」字形重合）也送翻：默认关，开了会对每个纯汉字
    # 标题/简介各打一次请求（引擎原样返回不写回，结果进 no-op 缓存）
    "alwaysTranslateCJK": False,
    "cacheHours": 24,
    # Stash 插件页默认（GraphQL 未读到设置时兜底）
    "translateTool": "google_free",
    "targetLanguage": "zh-CN",
    "scanAllConcurrency": 3,
    "hookDelaySeconds": 25,
}

# ─── JSON with Comments Parser（与 translateProxy.py 一致）─────────────────────

def strip_json_comments(text):
    result = []
    in_string = False
    escape_next = False
    i = 0
    while i < len(text):
        c = text[i]
        if escape_next:
            result.append(c)
            escape_next = False
            i += 1
            continue
        if c == "\\" and in_string:
            result.append(c)
            escape_next = True
            i += 1
            continue
        if c == '"':
            in_string = not in_string
            result.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < len(text) and text[i + 1] == "/" and not in_string:
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        result.append(c)
        i += 1
    return "".join(result)


def load_config_json():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.loads(strip_json_comments(f.read()))
    except Exception as e:
        log("config load error: %s" % e)
        return {}


# ─── 配置合并 ──────────────────────────────────────────────────────────────────

# config.json engines 分区块字段 → 平铺设置字段的显式映射（引擎密钥分区配置）
ENGINE_FIELD_MAP = {
    "google_api": {"apiKey": "googleApiKey"},
    "microsoft": {"apiKey": "microsoftApiKey", "region": "microsoftRegion"},
    "baidu": {"appId": "baiduAppId", "secret": "baiduSecret"},
    "openai": {"apiKey": "openaiApiKey", "model": "openaiModel", "baseUrl": "openaiBaseUrl"},
    "deepl": {"apiKey": "deeplApiKey", "freeApi": "deeplFreeApi", "baseUrl": "deeplBaseUrl"},
}


def merged_settings(stash_cfg):
    s = dict(DEFAULTS)
    s["rateLimits"] = dict(DEFAULTS["rateLimits"])
    file_cfg = load_config_json()
    for k, v in file_cfg.items():
        if k == "engines":
            continue
        if isinstance(v, dict) and isinstance(s.get(k), dict):
            s[k].update(v)
        else:
            s[k] = v
    # engines 分区块展开为平铺（分区配置优先于平铺兼容字段）
    engines = file_cfg.get("engines")
    if isinstance(engines, dict):
        for eng, fields in ENGINE_FIELD_MAP.items():
            blk = engines.get(eng)
            if isinstance(blk, dict):
                for src, dst in fields.items():
                    if src in blk and blk[src] not in (None, ""):
                        s[dst] = blk[src]
    if stash_cfg:
        for k in ("translateTool", "targetLanguage", "scanAllConcurrency", "gallerySync", "hookDelaySeconds"):
            if k in stash_cfg and stash_cfg[k] not in (None, ""):
                s[k] = stash_cfg[k]
    return s


# ─── 日志 ─────────────────────────────────────────────────────────────────────

_bom_checked = False


def _ensure_bom():
    """旧日志文件（无 BOM）补一次 BOM：Windows 记事本 / PowerShell 5.1 的默认编码是
    ANSI(GBK)，没有 BOM 会把整份 UTF-8 日志按 GBK 解码，日文变乱码。只在进程首次写日志
    时做一次；文件被别处占用（os.replace 失败）时跳过，下次再试。"""
    global _bom_checked
    if _bom_checked:
        return
    _bom_checked = True
    try:
        if not os.path.exists(LOG) or os.path.getsize(LOG) == 0:
            return
        with open(LOG, "rb") as f:
            if f.read(3) == b"\xef\xbb\xbf":
                return
        with open(LOG, "rb") as f:
            data = f.read()
        tmp = "%s.%d.bomtmp" % (LOG, os.getpid())
        with open(tmp, "wb") as f:
            f.write(b"\xef\xbb\xbf" + data)
        os.replace(tmp, LOG)
    except Exception:
        try:
            os.unlink("%s.%d.bomtmp" % (LOG, os.getpid()))
        except OSError:
            pass


def _append_raw(path, data):
    """把一段字节一次性追加到文件末尾（O_APPEND + 单次 os.write）。

    hook 进程、detach worker、全量扫描线程会同时写同一批文件：分块写会让两边的字节
    交错，UTF-8 多字节字符被撕开就成了乱码。一次写完整段即可避免。"""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_APPEND | getattr(os, "O_BINARY", 0))
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
    except Exception:
        pass


def _append_line(line):
    """日志文件写整行：先按需补 BOM，再单次追加。

    首次创建文件时带 UTF-8 BOM，Windows 编辑器 / PowerShell 才不会按 GBK 解码整份日志。"""
    data = (line + "\n").encode("utf-8", "replace")
    _ensure_bom()
    try:
        new_file = not os.path.exists(LOG) or os.path.getsize(LOG) == 0
    except OSError:
        new_file = False
    _append_raw(LOG, (b"\xef\xbb\xbf" if new_file else b"") + data)


def short(text, limit=80):
    """日志里的标题/简介预览：压掉换行并截断，避免一行上千字被撕开成乱码。"""
    t = (text or "").replace("\r", " ").replace("\n", " ")
    return t if len(t) <= limit else t[:limit] + "…"


# Stash 日志页（stderr）每次运行最多保留的逐条明细行数。长任务的逐场景明细只进插件日志
# 文件，日志页按进度台阶出统计行，收尾给一行汇总并指向日志文件，避免把日志页刷满。
PAGE_LOG_LIMIT = 30
_page_lock = threading.Lock()
_page_stat = {"lines": 0, "dropped": 0}


def log(msg, page=True):
    line = "%s [sta-backend] %s" % (datetime.datetime.now().isoformat(), msg)
    _append_line(line)
    # stderr 是 Stash 官方插件日志通道：行首的「时间 + [Plugin / 插件名]」由 Stash 自己加，
    # 这里只写正文，否则日志页会出现双份时间与两份插件名。
    # page=False 只进插件日志文件（逐场景明细），日志页由统计行与收尾行代表。
    if not page:
        return
    with _page_lock:
        if _page_stat["lines"] >= PAGE_LOG_LIMIT:
            _page_stat["dropped"] += 1
            return
        _page_stat["lines"] += 1
    _page_write(msg)


def log_page(msg):
    """统计/收尾行：不受逐条明细上限约束（每次运行只发几行），用来承接被合并掉的明细。"""
    _append_line("%s [sta-backend] %s" % (datetime.datetime.now().isoformat(), msg))
    with _page_lock:
        _page_stat["lines"] += 1
    _page_write(msg)


def log_page_omitted():
    """有明细被上限挡掉时补一行，指向插件日志文件。"""
    with _page_lock:
        n = _page_stat["dropped"]
    if n:
        log_page("%d detail line(s) kept out of the Stash log, see %s"
                 % (n, os.path.basename(LOG)))


def _page_write(msg):
    try:
        sys.stderr.write(str(msg) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def log_progress(p):
    # Stash 任务进度协议：stderr 输出 \x01p\x02<0~1>，任务页渲染进度条
    try:
        p = max(0.0, min(1.0, float(p)))
        sys.stderr.write("\x01p\x02%s\n" % ("%.3f" % p))
        sys.stderr.flush()
    except Exception:
        pass


def log_audit(msg):
    """dry-run 审计明细：仅写插件日志文件，不输出到 stderr（避免 Stash 任务日志刷屏）。"""
    _append_line("%s [sta-audit] %s" % (datetime.datetime.now().isoformat(), msg))


# ─── GraphQL ──────────────────────────────────────────────────────────────────

def make_gql(conn):
    scheme = conn.get("Scheme", "http")
    host = conn.get("Host") or "localhost"
    if host in ("0.0.0.0", ""):
        host = "localhost"
    port = conn.get("Port", 9999)
    url = "%s://%s:%s/graphql" % (scheme, host, port)
    cookie = conn.get("SessionCookie") or {}
    ck = cookie.get("Value")
    ck_name = cookie.get("Name", "session")
    cfg_dir = conn.get("Dir") or ""
    _api_key_state = {"loaded": False, "key": None}

    def _load_api_key():
        if _api_key_state["loaded"] or not cfg_dir:
            return
        _api_key_state["loaded"] = True
        try:
            with open(os.path.join(cfg_dir, "config.yml"), "r", encoding="utf-8") as f:
                for line in f:
                    m = re.match(r"^\s*api_key:\s*[\"']?([A-Za-z0-9._~-]+)", line)
                    if m:
                        _api_key_state["key"] = m.group(1)
                        return
        except Exception:
            pass

    def _call(headers, query, variables, timeout):
        data = json.dumps({"query": query, "variables": variables or {}}).encode("utf-8")
        req = Request(url, data=data, headers=headers)
        with urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())

    def gql(query, variables=None, timeout=90):
        headers = {"Content-Type": "application/json"}
        if ck:
            headers["Cookie"] = "%s=%s" % (ck_name, ck)
        try:
            j = _call(headers, query, variables, timeout)
        except Exception:
            _load_api_key()
            if _api_key_state["key"]:
                j = _call({"Content-Type": "application/json", "ApiKey": _api_key_state["key"]},
                          query, variables, timeout)
            else:
                raise
        if j.get("errors"):
            raise RuntimeError(j["errors"])
        return j["data"]

    return gql


Q_PLUGINS = "query { configuration { plugins } }"
Q_SCENE = ("query($id: ID!){ findScene(id:$id){ id title details custom_fields "
           "galleries { id title details } } }")
Q_GALLERY = "query($id: ID!){ findGallery(id:$id){ id title details } }"
Q_SCENES_PAGE = ("query($filter: FindFilterType!, $scene_filter: SceneFilterType){ "
                 "findScenes(filter: $filter, scene_filter: $scene_filter){ count scenes{ "
                 "id title details galleries { id title details } } } }")
M_SCENE_UPDATE = "mutation($i: SceneUpdateInput!){ sceneUpdate(input:$i){ id title details } }"
M_GALLERY_UPDATE = "mutation($i: GalleryUpdateInput!){ galleryUpdate(input:$i){ id title details } }"
M_PLUGIN_OP = "mutation($id: ID!, $a: Map!){ runPluginOperation(plugin_id: $id, args: $a) }"
PLUGIN_ID = "sceneTranslateAuto"
# 跨插件约定（写入方 SceneBackfill）：合并失败的临时场景带 sb_merge_to 标记，
# 表示它正等着被合并进原场景，写在它上面的翻译会随场景一起消失。
SB_MERGE_TO = "sb_merge_to"
SB_MERGE_AT = "sb_merge_at"
SB_MERGE_TTL = 86400


def pending_merge(scene):
    """Target scene id from SceneBackfill's marker, or None when absent or stale.

    Expires after a day: the marker covers a merge retry window, and a removed
    SceneBackfill must not freeze the scene forever."""
    cf = (scene or {}).get("custom_fields") or {}
    to = cf.get(SB_MERGE_TO)
    if not to:
        return None
    try:
        stamp = time.mktime(time.strptime(cf.get(SB_MERGE_AT) or "", "%Y-%m-%dT%H:%M:%S"))
        if time.time() - stamp > SB_MERGE_TTL:
            return None
    except Exception:
        pass
    return to


class Reporter:
    """把 worker 的处理结果写进 Stash 服务器日志。

    worker 是 detach 子进程，它的 stderr 只落到 worker.log，Stash 日志页看不到，
    于是 hook 之后做什么全靠用户翻文件。Stash 只把「自己拉起的插件进程」的 stderr
    收进日志（`[Plugin / Scene Translate Auto]`），所以这里反向调一次
    runPluginOperation（mode=report）：Stash 临时拉起本插件，插件把文本打到 stderr，
    报告就出现在日志页里。上报失败只记插件日志，不影响翻译本身。"""

    def __init__(self):
        self._gql = None
        self._failed = 0

    def send(self, conn, text):
        try:
            if self._gql is None:
                self._gql = make_gql(conn)
            self._gql(M_PLUGIN_OP, {"id": PLUGIN_ID, "a": {"mode": "report", "text": text}},
                      timeout=20)
            self._failed = 0
            return True
        except Exception as e:
            self._failed += 1
            if self._failed <= 3:
                log("report to stash log failed: %s" % e)
            return False


def append_pending_report(text):
    """日志页上报失败的汇总先排队，下一轮 worker 开头带 (delayed) 前缀补发。"""
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(REPORT_PENDING, "a", encoding="utf-8") as f:
            f.write(json.dumps({"t": int(time.time()), "text": text}, ensure_ascii=False) + "\n")
    except OSError:
        pass


def take_pending_reports():
    # 先改名再读，避免与并发追加写者互相覆盖
    taken = REPORT_PENDING + ".flush"
    try:
        os.rename(REPORT_PENDING, taken)
    except OSError:
        return []
    rows = []
    try:
        with open(taken, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append((json.loads(line) or {}).get("text"))
                except ValueError:
                    continue
    except OSError:
        pass
    try:
        os.unlink(taken)
    except OSError:
        pass
    return [r for r in rows if r]


def send_report(conn, reporter, text):
    """写一行到日志页：失败重试一次，仍失败排队等下一轮补发（不丢报错）。"""
    if not text:
        return
    if reporter.send(conn, text) or reporter.send(conn, text):
        return
    append_pending_report(text)


def flush_pending_reports(conn, reporter):
    for text in take_pending_reports():
        if not (reporter.send(conn, "(delayed) " + text)
                or reporter.send(conn, "(delayed) " + text)):
            append_pending_report(text)


def read_stash_plugin_config(gql):
    try:
        data = gql(Q_PLUGINS)
        plugins = ((data or {}).get("configuration") or {}).get("plugins") or {}
        return plugins.get("sceneTranslateAuto") or {}
    except Exception:
        return {}


def find_scene(gql, sid):
    try:
        data = gql(Q_SCENE, {"id": str(sid)})
        return ((data or {}).get("findScene")) or {}
    except Exception as e:
        log("findScene %s error: %s" % (sid, e))
        return {}


def find_gallery(gql, gid):
    try:
        data = gql(Q_GALLERY, {"id": str(gid)})
        return ((data or {}).get("findGallery")) or {}
    except Exception as e:
        log("findGallery %s error: %s" % (gid, e))
        return {}


def update_scene(gql, sid, fields):
    gql(M_SCENE_UPDATE, {"i": {"id": str(sid), **fields}})


# ─── 语言检测（启发式，无网络）────────────────────────────────────────────────

# 假名字母区：平假名 U+3041-U+3096、片假名 U+30A1-U+30FA。**不含** ・(U+30FB 片假名中点)、
# ー(U+30FC 长音)、゠(U+30A0)、ゝゞ(U+309D/9E)、ヽヾ(U+30FD/FE)——这些是符号/标点，
# 中文标题里也常见（「第一章・序章」），算作假名会把中文判成日文、把中文译文判成非中文。
KANA_RE = re.compile(r"[\u3041-\u3096\u30a1-\u30fa]")


def classify(text, code_pattern):
    t = (text or "").strip()
    if not t:
        return "empty"
    try:
        if re.fullmatch(code_pattern, t):
            return "code"
    except Exception:
        pass
    if KANA_RE.search(t):
        return "ja"
    if re.search(r"[\u4e00-\u9fff]", t):
        return "zh"
    if re.search(r"[\uAC00-\uD7AF]", t):
        return "ko"                    # 韩语：谚文音节（字符独立，零误判）
    if re.search(r"[\u0400-\u04FF]", t):
        return "ru"                    # 俄语：西里尔文（字符独立，零误判）
    if re.search(r"[\u0600-\u06FF]", t):
        return "ar"                    # 阿拉伯语
    # 拉丁扩展变音符区（法/德/西/葡/意共用，无法区分彼此）
    if re.search(r"[\u00C0-\u017F\u1E9E\u00BF\u00A1]", t):
        return "latin_ext"
    letters = sum(1 for c in t if c.isascii() and c.isalpha())
    if letters and letters / len(t) > 0.5:
        return "en"
    return "other"


# 目标语言 → 「已是目标语言」的 cls 集合。预检与复检共用这一张表：不在表里 = 需要翻译，
# 在表里 = 已是目标语言。两处各写一套判据会让同一串文本在预检与复检中得出相反结论。
TARGET_CLASSES = {
    "zh": ("zh",),
    "en": ("en",),
    "ja": ("ja",),
    "ko": ("ko",),
    "ru": ("ru",),
    "ar": ("ar",),
    "latin": ("latin_ext",),   # 法/德/西/葡/意共用变音符判据，互相视为已译
}


def target_classes(target_lang):
    tl = (target_lang or "zh-CN").lower()
    if tl.startswith("zh"):
        return TARGET_CLASSES["zh"]
    if tl.startswith("en"):
        return TARGET_CLASSES["en"]
    if tl.startswith("ja"):
        return TARGET_CLASSES["ja"]
    if tl.startswith("ko"):
        return TARGET_CLASSES["ko"]
    if tl.startswith("ru"):
        return TARGET_CLASSES["ru"]
    if tl.startswith("ar"):
        return TARGET_CLASSES["ar"]
    if tl in ("fr", "de", "es", "pt", "it"):
        return TARGET_CLASSES["latin"]
    return ()


def is_target_class(cls, target_lang):
    """cls 是否已属目标语言。empty/code 不承载语言信息，视为无需处理。"""
    if cls in ("empty", "code"):
        return True
    return cls in target_classes(target_lang)


def needs_translation(text, target_lang, code_pattern, min_length, cjk_always=False):
    """预检：是否需要翻译。

    判据 = 不属于目标语言的 cls，两个例外是短文本（minLength）与 cjk_always 开关。
    必须与 is_target_language 同源（共用 is_target_class），否则同一串文本会在预检判
    「已译、跳过」、在复检判「非目标语言、不许写回」，译文被丢掉。
    """
    if not text or not text.strip():
        return False
    if len(text.strip()) < min_length:
        return False
    cls = classify(text, code_pattern)
    if cjk_always and cls == "zh" and target_classes(target_lang) == TARGET_CLASSES["zh"]:
        # 纯 CJK 无假名：字形与中文重合，启发式分不出日文（製品安全管理規程）。开关打开时
        # 一律送翻——引擎原样返回则不写回（new != orig 拦截），代价是每个纯汉字文本一次请求，
        # 结果由 no-op 缓存兜住，不会每轮全量扫描都重打。
        return True
    return not is_target_class(cls, target_lang)


def is_target_language(text, target_lang, code_pattern):
    """复检：文本是否已是目标语言。番号不影响判定（ABC-123 中文标题 → 已是中文）。"""
    return is_target_class(classify(text, code_pattern), target_lang)


def kanji_only(text, code_pattern, min_length):
    """纯汉字、无假名、不是番号 → 判 zh。可能其实是不带假名的日文标题，启发式分不出来；
    预览里用它统计「被当中文跳过」的量，供用户判断要不要开 alwaysTranslateCJK。"""
    t = (text or "").strip()
    if not t or len(t) < min_length:
        return False
    return classify(t, code_pattern) == "zh"


def protect_codes(text, code_pattern):
    """提取番号 token 换成字母占位符（避免控制字符被翻译 API 丢弃），翻译后原样还原。"""
    tokens = []

    def repl(m):
        tokens.append(m.group(0))
        return "__STACODE%d__" % (len(tokens) - 1)

    try:
        return re.sub(code_pattern, repl, text), tokens
    except Exception:
        return text, tokens


def restore_codes(text, tokens):
    for i, tok in enumerate(tokens):
        text = text.replace("__STACODE%d__" % i, tok)
    return text


def ensure_codes(text, tokens):
    """兜底：占位符被翻译引擎丢弃时，把缺失的番号补回文本开头（防番号丢失）。"""
    missing = [t for t in tokens if t and t not in text]
    if missing:
        return (" ".join(missing) + " " + text).strip()
    return text


# ─── 翻译引擎（多段/单条，逻辑源自 translateProxy.py）────────────────────────

class TranslateError(Exception):
    pass


def google_free_translate_multi(texts, target_lang):
    """逐 q 调用（v1.2.3）：free 端点的多 q 参数实测只返回第一个 q 的译文、无法可靠解析
    多 q 响应，故每个入参文本独立请求一次，按入参顺序返回译文列表——保证 title+details
    同时需翻译时各自都能拿到对应译文并写回。限速沿用调用侧 RateLimiter 语义（每批一次
    acquire，本函数内串行请求，不新增并发）。"""
    out = []
    for t in texts:
        url = "https://translate.googleapis.com/translate_a/single?" + urlencode(
            [("client", "gtx"), ("sl", "auto"), ("tl", target_lang), ("dt", "t"), ("q", t)])
        req = Request(url, headers={"User-Agent": "Mozilla/5.0"})
        for attempt in range(3):
            try:
                with urlopen(req, timeout=15) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                segs = data[0] if data and isinstance(data[0], list) else None
                if not segs:
                    out.append(t)
                else:
                    out.append("".join(s[0] for s in segs if isinstance(s, list) and s and s[0]))
                break
            except Exception as e:
                if attempt < 2:
                    time.sleep(1)
                else:
                    raise TranslateError("Google free translate failed: %s" % e)
    return out


def google_api_translate_multi(texts, target_lang, api_key):
    if not api_key:
        raise TranslateError("Google API Key is required")
    url = "https://translation.googleapis.com/language/translate/v2?key=%s" % api_key
    body = json.dumps({"q": texts, "source": "auto", "target": target_lang, "format": "text"}).encode("utf-8")
    req = Request(url, data=body, headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return [t["translatedText"] for t in data["data"]["translations"]]


def microsoft_translate_multi(texts, target_lang, api_key, region="global"):
    if not api_key:
        raise TranslateError("Microsoft API Key is required")
    url = "https://api.cognitive.microsofttranslator.com/translate?" + urlencode(
        {"api-version": "3.0", "from": "auto", "to": target_lang})
    body = json.dumps([{"text": t} for t in texts]).encode("utf-8")
    headers = {"Ocp-Apim-Subscription-Key": api_key, "Content-Type": "application/json"}
    if region and region != "global":
        headers["Ocp-Apim-Subscription-Region"] = region
    req = Request(url, data=body, headers=headers)
    with urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return [r["translations"][0]["text"] for r in data]


def deepl_translate_multi(texts, target_lang, api_key, free_api=False, base_url=""):
    lang_map = {
        "zh-CN": "ZH-HANS", "zh-TW": "ZH-HANT", "en": "EN", "ja": "JA", "ko": "KO",
        "fr": "FR", "de": "DE", "es": "ES", "ru": "RU", "pt": "PT-BR", "it": "IT", "ar": "AR",
    }
    deepl_lang = lang_map.get(target_lang, target_lang.split("-")[0].upper())
    if base_url:
        url = base_url.rstrip("/")
        body = json.dumps({"text": texts, "source_lang": "auto", "target_lang": deepl_lang}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = "Bearer %s" % api_key
        req = Request(url, data=body, headers=headers)
    else:
        if not api_key:
            raise TranslateError("DeepL API Key is required")
        official_lang_map = {
            "zh-CN": "ZH", "zh-TW": "ZH", "en": "EN", "ja": "JA", "ko": "KO",
            "fr": "FR", "de": "DE", "es": "ES", "ru": "RU", "pt": "PT", "it": "IT", "ar": "AR",
        }
        official_lang = official_lang_map.get(target_lang, target_lang.split("-")[0].upper())
        base = "https://api-free.deepl.com" if free_api else "https://api.deepl.com"
        url = "%s/v2/translate" % base
        body = json.dumps({"text": texts, "target_lang": official_lang}).encode("utf-8")
        req = Request(url, data=body, headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if "translations" in data:
        return [t["text"] for t in data["translations"]]
    if "message" in data:
        raise TranslateError("DeepL error: %s" % data["message"])
    raise TranslateError("DeepL unexpected response: %s" % data)


def baidu_translate(text, target_lang, app_id, secret_key):
    if not app_id or not secret_key:
        raise TranslateError("Baidu App ID and Secret Key are required")
    salt = str(random.randint(32768, 65536))
    sign_str = app_id + text + salt + secret_key
    sign = hashlib.md5(sign_str.encode("utf-8")).hexdigest()
    lang_map = {
        "zh-CN": "zh", "zh-TW": "cht", "en": "en", "ja": "jp", "ko": "kor",
        "fr": "fra", "de": "de", "es": "spa", "ru": "ru", "pt": "pt", "it": "it", "ar": "ara",
    }
    to_lang = lang_map.get(target_lang, target_lang.split("-")[0].lower())
    params = urlencode({"q": text, "from": "auto", "to": to_lang,
                        "appid": app_id, "salt": salt, "sign": sign})
    url = "https://fanyi-api.baidu.com/api/trans/vip/translate?%s" % params
    req = Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if "error_code" in data:
        raise TranslateError("Baidu error: %s - %s" % (data["error_code"], data.get("error_msg", "")))
    return data["trans_result"][0]["dst"]


# OpenAI 用量累计：按批次汇总写一行，不按请求刷日志（见 take_openai_usage）
_usage_lock = threading.Lock()
_usage = {"calls": 0, "prompt": 0, "completion": 0}


def _usage_add(u):
    if not isinstance(u, dict):
        return
    with _usage_lock:
        _usage["calls"] += 1
        _usage["prompt"] += int(u.get("prompt_tokens") or 0)
        _usage["completion"] += int(u.get("completion_tokens") or 0)


def take_openai_usage():
    """取走并清零本轮累计用量；没有调用过返回 None。"""
    with _usage_lock:
        snap = dict(_usage)
        for k in _usage:
            _usage[k] = 0
    return snap if snap["calls"] else None


def openai_translate(text, target_lang, api_key, model="", base_url=""):
    if not api_key:
        raise TranslateError("OpenAI API Key is required")
    url = (base_url.rstrip("/") if base_url else "https://api.openai.com") + "/v1/chat/completions"
    # 显式给输出上限：OpenAI 兼容网关的默认值常常偏小（DeepSeek 系 4096），长简介会被
    # 悄悄截断。按输入长度放宽，封顶 8192。
    max_tokens = min(8192, max(1024, len(text) * 2))
    body = json.dumps({
        "model": model or "gpt-4o-mini",
        "messages": [
            {"role": "system", "content": "You are a professional translator. Translate the following text from auto to %s. Output ONLY the translated text, nothing else. Preserve the original formatting and line breaks." % target_lang},
            {"role": "user", "content": text},
        ],
        "temperature": 0.3,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = Request(url, data=body, headers={
        "Authorization": "Bearer %s" % api_key,
        "Content-Type": "application/json",
    })
    with urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    _usage_add(data.get("usage"))
    choices = data.get("choices") or []
    if not choices:
        raise TranslateError("OpenAI returned no choices: %s" % short(str(data), 200))
    choice = choices[0] or {}
    msg = choice.get("message") or {}
    if msg.get("refusal"):
        raise TranslateError("OpenAI refused: %s" % short(str(msg["refusal"]), 120))
    content = (msg.get("content") or "").strip()
    finish = choice.get("finish_reason") or ""
    if finish == "length":
        # 截断的结果语言是中文、能过复检，会被当正常译文写回（标题/简介被砍半且无痕迹），
        # 所以必须在这里当失败抛出，交给 dead_letter 记录。
        raise TranslateError("OpenAI output truncated (finish_reason=length, max_tokens=%d)" % max_tokens)
    if not content:
        raise TranslateError("OpenAI returned empty content (finish_reason=%s)" % (finish or "none"))
    return content


def dispatch_translate_multi(texts, target_lang, engine, settings):
    if not texts:
        return []
    if engine == "google_free":
        return google_free_translate_multi(texts, target_lang)
    if engine == "google_api":
        return google_api_translate_multi(texts, target_lang, settings.get("googleApiKey", ""))
    if engine == "microsoft":
        return microsoft_translate_multi(texts, target_lang, settings.get("microsoftApiKey", ""),
                                         settings.get("microsoftRegion", "global"))
    if engine == "deepl":
        return deepl_translate_multi(texts, target_lang, settings.get("deeplApiKey", ""),
                                     settings.get("deeplFreeApi", False), settings.get("deeplBaseUrl", ""))
    out = []
    for t in texts:
        if engine == "baidu":
            out.append(baidu_translate(t, target_lang, settings.get("baiduAppId", ""),
                                       settings.get("baiduSecret", "")))
        elif engine == "openai":
            out.append(openai_translate(t, target_lang, settings.get("openaiApiKey", ""),
                                        settings.get("openaiModel", ""), settings.get("openaiBaseUrl", "")))
        else:
            raise TranslateError("Unknown translation engine: %s" % engine)
    return out


# ─── 限速器（令牌桶，线程安全）───────────────────────────────────────────────

class RateLimiter:
    def __init__(self, qps):
        self._interval = (1.0 / qps) if qps and qps > 0 else 0.0
        self._lock = threading.Lock()
        self._next = 0.0

    def acquire(self):
        if self._interval <= 0:
            return
        with self._lock:
            now = time.time()
            wait = self._next - now
            if wait > 0:
                time.sleep(wait)
            self._next = max(now, self._next) + self._interval


def qps_for(settings):
    engine = settings.get("translateTool") or "google_free"
    rl = settings.get("rateLimits") or {}
    try:
        return float(rl.get(engine, 2))
    except Exception:
        return 2.0


# ─── 缓存 / dead-letter ──────────────────────────────────────────────────────

_cache_lock = threading.Lock()


def load_cache():
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_cache(cache):
    try:
        os.makedirs(os.path.dirname(CACHE_FILE), exist_ok=True)
        with _cache_lock:
            with open(CACHE_FILE, "w", encoding="utf-8") as f:
                json.dump(cache, f, ensure_ascii=False)
    except Exception as e:
        log("cache save error: %s" % e)


def cache_hit(cache, sid, title, details, cache_hours):
    e = cache.get(str(sid))
    if not e:
        return False
    if e.get("title") != (title or "") or e.get("details") != (details or ""):
        return False
    try:
        at = float(e.get("at", 0))
    except Exception:
        return False
    return (time.time() - at) <= (cache_hours or 24) * 3600


def log_dead(sid, reason):
    """失败台账：一行一条 JSON（时间 / 场景或图库 id / 原因），只追加不清理。
    不带 BOM（机器读），人看就是纯文本。"""
    _append_raw(DEAD_FILE, (json.dumps({"at": datetime.datetime.now().isoformat(),
                                        "scene_id": str(sid), "reason": str(reason)},
                                       ensure_ascii=False) + "\n").encode("utf-8", "replace"))


# ─── 单实体翻译 + 写回 ───────────────────────────────────────────────────────

# 字段级结局（translate_entity 返回的 skipped 取值）。分开记是为了让「没写回」这件事可归因：
# 本来就不用翻、太短、引擎原样返回、结果被拒、写回前被改写……日志与统计各按原因计数。
SKIP_TARGET = "target"            # 预检判为目标语言，本来就不用翻
SKIP_SHORT = "short"              # 短于 minLength
SKIP_UNCHANGED = "unchanged"      # 引擎原样返回（内容已是引擎认可的目标语言）
SKIP_EMPTY = "empty"              # 引擎返回空串
SKIP_REJECTED = "rejected"        # 结果未通过目标语言复检
SKIP_RACE = "race"                # 写回前被改写，且新值已是目标语言
SKIP_READ = "read"                # 写回前重读失败 / 实体消失
SKIP_RETRANSLATE = "retranslate"  # 写回前被改写，用新值重译后仍不合规


def skip_summary(skipped):
    """{字段: 原因} → 'title=target, details=rejected'（日志与统计共用）。"""
    return ", ".join("%s=%s" % (f, r) for f, r in (skipped or {}).items() if r)


def translate_entity(gql, kind, eid, title, details, settings, cache, limiter):
    """翻译单实体 title/details（kind: scene|gallery，eid 为该实体 id）。

    返回 {"written": {字段: 新值}, "skipped": {字段: 原因}, "cache": "hit"|None,
    "noop": bool}。written 为空不等于出错：原因看 skipped（SKIP_*），调用方据此区分
    「本来就不用翻」「引擎原样返回」「翻出来没通过复检」。
    缓存键区分实体：scene 用裸 id，gallery 用 'g:'+id（互不冲突）。"""
    title = (title or "").strip()
    details = (details or "").strip()
    target = settings.get("targetLanguage") or "zh-CN"
    code_pat = settings.get("codePattern") or DEFAULTS["codePattern"]
    cjk_always = bool(settings.get("alwaysTranslateCJK"))
    min_len = 0
    try:
        min_len = int(settings.get("minLength") or 0)
    except Exception:
        pass
    skipped = {}
    needs = []
    for f, v in (("title", title), ("details", details)):
        if not v:
            continue
        if len(v) < min_len:
            skipped[f] = SKIP_SHORT
        elif needs_translation(v, target, code_pat, min_len, cjk_always):
            needs.append(f)
        else:
            skipped[f] = SKIP_TARGET
    if not needs:
        return {"written": {}, "skipped": skipped, "cache": None, "noop": False}
    ckey = ("g:" if kind == "gallery" else "") + str(eid)
    with _cache_lock:
        if cache_hit(cache, ckey, title, details, settings.get("cacheHours") or 24):
            return {"written": {}, "skipped": skipped, "cache": "hit", "noop": False}
    origin = {"title": title, "details": details}
    texts = [origin[f] for f in needs]
    protected, tokens = [], []
    for t in texts:
        p, toks = protect_codes(t, code_pat)
        protected.append(p)
        tokens.append(toks)
    engine = settings.get("translateTool") or "google_free"
    limiter.acquire()
    try:
        translated = dispatch_translate_multi(protected, target, engine, settings)
    except Exception as e:
        raise RuntimeError("translate failed [%s]: %s" % (engine, e))
    restored = [ensure_codes(restore_codes(tr or "", toks), toks)
                for tr, toks in zip(translated, tokens)]
    updates = {}
    for f, orig, new in zip(needs, texts, restored):
        new = (new or "").strip()
        # 只写回「已是目标语言」且「与原文不同」的结果（防循环 + 防引擎原样/半吊子返回）
        if not new:
            skipped[f] = SKIP_EMPTY
        elif new == orig:
            skipped[f] = SKIP_UNCHANGED
        elif not is_target_language(new, target, code_pat):
            # 引擎回了内容但不是目标语言：不写回。原文 → 译文预览只进插件日志文件，
            # 日志页（环形 30 行）只留「哪个字段、什么原因」。
            skipped[f] = SKIP_REJECTED
            log("%s %s %s rejected: result is not %s (%r -> %r)"
                % (kind, eid, f, target, short(orig), short(new)), page=False)
        else:
            updates[f] = new
    # 竞态保护：写回前重读当前实体（scene/gallery），若 title/details 已被其他插件/他人修改，
    # 按语言判据处理——已是目标语言 → 放弃写回（尊重 nfo 加工标题等新内容）；仍非目标语言 →
    # 以当前值重译写回（最多重译一次），保证"一切非目标语言最终翻译为目标语言"且不覆盖目标
    # 语言内容。重读失败/实体消失时保守跳过写回（字段保持现状，下次 hook/全量任务可重试）。
    if updates:
        cur = None
        try:
            if kind == "gallery":
                cur = find_gallery(gql, str(eid))
            else:
                cur = find_scene(gql, str(eid))
        except Exception as e:
            log("%s %s re-read before write failed, write skipped: %s" % (kind, eid, e))
            for f in list(updates):
                skipped[f] = SKIP_READ
            updates = {}
        if cur is not None:
            if not cur:
                log("%s %s re-read before write returned empty, write skipped" % (kind, eid))
                for f in list(updates):
                    skipped[f] = SKIP_READ
                updates = {}
            else:
                retranslate = {}
                for f in list(updates.keys()):
                    cur_v = (cur.get(f) or "").strip()
                    if cur_v == origin[f]:
                        continue
                    if is_target_language(cur_v, target, code_pat):
                        log("%s %s %s changed since read (%r -> %r), field write dropped"
                            % (kind, eid, f, short(origin[f]), short(cur_v)), page=False)
                        skipped[f] = SKIP_RACE
                        del updates[f]
                    else:
                        log("%s %s %s changed since read (%r -> %r), re-translating current value"
                            % (kind, eid, f, short(origin[f]), short(cur_v)), page=False)
                        skipped[f] = SKIP_RETRANSLATE
                        del updates[f]
                        retranslate[f] = cur_v
                # 重译一轮（限 1 次：用当前值重新翻译，不再重读；结果校验后写回，失败则放弃该字段）
                if retranslate:
                    texts2 = [retranslate[f] for f in retranslate]
                    fields2 = list(retranslate.keys())
                    protected2, tokens2 = [], []
                    for t in texts2:
                        p, toks = protect_codes(t, code_pat)
                        protected2.append(p)
                        tokens2.append(toks)
                    limiter.acquire()
                    try:
                        translated2 = dispatch_translate_multi(protected2, target, engine, settings)
                    except Exception as e:
                        log("%s %s re-translate failed: %s" % (kind, eid, e))
                        translated2 = [None] * len(texts2)
                    restored2 = [ensure_codes(restore_codes(tr or "", toks), toks)
                                 for tr, toks in zip(translated2, tokens2)]
                    for f, orig2, new2 in zip(fields2, texts2, restored2):
                        new2 = (new2 or "").strip()
                        if new2 and new2 != orig2 and is_target_language(new2, target, code_pat):
                            updates[f] = new2
                            skipped.pop(f, None)
                        else:
                            log("%s %s %s re-translate rejected (%r -> %r)"
                                % (kind, eid, f, short(orig2), short(new2)), page=False)
    if updates:
        if kind == "gallery":
            gql(M_GALLERY_UPDATE, {"i": {"id": str(eid), **updates}})
        else:
            update_scene(gql, str(eid), updates)
        with _cache_lock:
            cache[ckey] = {"at": time.time(), "title": title, "details": details}
        return {"written": updates, "skipped": skipped, "cache": None, "noop": False}
    # 引擎原样返回 = 这条内容目前无需翻译。只在「没有可重试结局」时记 no-op 缓存（noop 标记
    # 只为可读性），免得每轮全量扫描重打；被拒收/空返回/重读失败的字段仍留给下次重试。
    retryable = any(r in (SKIP_REJECTED, SKIP_EMPTY, SKIP_READ, SKIP_RETRANSLATE)
                    for r in skipped.values())
    if not retryable and any(r == SKIP_UNCHANGED for r in skipped.values()):
        with _cache_lock:
            cache[ckey] = {"at": time.time(), "title": title, "details": details, "noop": True}
        return {"written": {}, "skipped": skipped, "cache": None, "noop": True}
    return {"written": {}, "skipped": skipped, "cache": None, "noop": False}


# ─── pending 队列 + 单例 worker ──────────────────────────────────────────────

def enqueue_task(conn, sid, title=None, details=None):
    os.makedirs(PENDING_DIR, exist_ok=True)
    tf = os.path.join(PENDING_DIR, "%s.json" % sid)
    try:
        with open(tf, "w", encoding="utf-8") as f:
            json.dump({"scene_id": str(sid), "server_connection": conn,
                       "enqueued_at": time.time(),
                       # 方案 D 快照（v1.2.3）：入队时记录当时的 title/details，
                       # handle_hook 借此判断"无关更新"跳过重入队，防翻译顺延。
                       "title_snapshot": (title or "").strip(),
                       "details_snapshot": (details or "").strip()}, f)
    except Exception as e:
        log("enqueue error: %s" % e)


def pending_task_matches(sid, title, details):
    """方案 D 快照比对：pending 任务文件若带 title_snapshot/details_snapshot 且与当前
    title/details 完全一致 → True（跳过重入队，保留原到期时间，防无关更新把翻译顺延 25s）。
    旧格式任务文件（v1.2.2 及更早，无快照字段）→ 视为无快照返回 False，按现有逻辑刷新一次
    enqueued_at（历史任务不被误跳过）；文件缺失/读取失败同样返回 False，由 enqueue_task
    覆盖写。"""
    tf = os.path.join(PENDING_DIR, "%s.json" % sid)
    try:
        with open(tf, "r", encoding="utf-8") as f:
            task = json.load(f)
    except Exception:
        return False
    snap_t = task.get("title_snapshot")
    snap_d = task.get("details_snapshot")
    if snap_t is None or snap_d is None:
        return False
    return snap_t == (title or "") and snap_d == (details or "")


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def spawn_worker():
    """单例 worker：pid 锁原子创建，已有存活 worker 则不再 spawn。"""
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
    except Exception:
        pass
    try:
        if os.path.exists(PID_FILE):
            try:
                with open(PID_FILE, "r", encoding="utf-8") as f:
                    pid = int(f.read().strip())
            except Exception:
                pid = 0
            if pid and pid_alive(pid):
                return False
            os.unlink(PID_FILE)
    except OSError:
        pass
    try:
        fd = os.open(PID_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(fd, str(os.getpid()).encode("utf-8"))
        os.close(fd)
    except OSError:
        return False
    log_path = os.path.join(STATE_DIR, "worker.log")
    script = os.path.abspath(__file__)
    args = [sys.executable, script, "--mode", "worker"]
    try:
        log_fh = open(log_path, "a", encoding="utf-8")
        if os.name == "nt":
            subprocess.Popen(args, creationflags=0x00000008 | 0x00000200, close_fds=True,
                             cwd=os.path.dirname(script), stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=log_fh)
        else:
            subprocess.Popen(args, start_new_session=True, close_fds=True,
                             cwd=os.path.dirname(script), stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=log_fh)
        log_fh.close()
    except Exception as e:
        try:
            log_fh.close()
        except Exception:
            pass
        try:
            os.unlink(PID_FILE)
        except OSError:
            pass
        log("worker spawn error: %s" % e)
        return False
    return True


def process_task(conn, sid, settings, limiter):
    """处理一个待翻译场景（含关联图库），返回 (报告文本, 归类)。

    归类取 "translated"（至少一个字段写回）/ "skipped"（一个字段都没写回）。
    场景在延迟期间被删除时返回 ("", "skipped")，不占日志页。"""
    gql = make_gql(conn)
    scene = find_scene(gql, sid)
    if not scene:
        # 场景在延迟期间被删了：扫描入库的临时场景被 SceneBackfill 合并进原场景，
        # 是这条链路的正常结局，不该占日志页一行。
        log("scene %s gone before translation, dropped" % sid)
        return "", "skipped"
    merge_to = pending_merge(scene)
    if merge_to:
        log("scene %s pending merge into scene %s, skipped" % (sid, merge_to))
        return "scene %s skipped: waiting for merge into scene %s" % (sid, merge_to), "skipped"
    cache = load_cache()
    res = translate_entity(gql, "scene", sid, scene.get("title"), scene.get("details"),
                           settings, cache, limiter)
    updates = res["written"]
    noop = bool(res.get("noop"))
    if updates:
        log("scene %s translated: %s" % (sid, ",".join(updates.keys())))
    g_ok = 0
    g_failed = 0
    if settings.get("gallerySync"):
        for g in scene.get("galleries") or []:
            gid = g.get("id")
            if not gid:
                continue
            try:
                gres = translate_entity(gql, "gallery", gid, g.get("title"), g.get("details"),
                                        settings, cache, limiter)
                if gres["written"]:
                    g_ok += 1
                    log("gallery %s translated: %s" % (gid, ",".join(gres["written"].keys())))
                noop = noop or bool(gres.get("noop"))
            except Exception as e:
                g_failed += 1
                log("gallery %s error: %s" % (gid, e))
                log_dead("g:%s" % gid, e)
    if updates or g_ok or noop:
        save_cache(cache)
    if not updates and not g_ok:
        why = skip_summary(res["skipped"]) or "nothing to translate"
        log("scene %s not written: %s" % (sid, why))
        text = "scene %s skipped: %s" % (sid, why)
        if res.get("cache"):
            text += " (cached)"
        if g_failed:
            text += " (%d gallery failed, see dead_letter.jsonl)" % g_failed
        return text, "skipped"
    detail = []
    if updates:
        detail.append(",".join(sorted(updates)))
    if g_ok:
        detail.append("%d gallery" % g_ok)
    text = "scene %s translated: %s" % (sid, ", ".join(detail))
    if updates.get("title"):
        text += " 「%s」" % short(updates["title"], 30)
    if res["skipped"]:
        text += " [skipped %s]" % skip_summary(res["skipped"])
    if g_failed:
        text += " (%d gallery failed, see dead_letter.jsonl)" % g_failed
    return text, "translated"


def worker_main():
    try:
        with open(PID_FILE, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except Exception:
        pass
    settings = None
    limiter = None
    processed = 0
    failed = 0
    ok_sids = []
    skip_sids = []
    fail_sids = []
    fail_lines = []
    task_lines = []
    started_at = time.time()
    reporter = Reporter()
    last_conn = None
    delay = float(DEFAULTS.get("hookDelaySeconds") or 25)
    while True:
        try:
            files = sorted(f for f in os.listdir(PENDING_DIR) if f.endswith(".json")) \
                if os.path.isdir(PENDING_DIR) else []
        except OSError:
            files = []
        if not files:
            # 队列静默窗口：worker 刚要退出时可能刚好有任务落盘（钩子见 pid 存活就不再 spawn），
            # 等一小会儿复查一次，避免任务没人认领
            time.sleep(DRAIN_GRACE_SECONDS)
            try:
                again = [f for f in os.listdir(PENDING_DIR) if f.endswith(".json")] \
                    if os.path.isdir(PENDING_DIR) else []
            except OSError:
                again = []
            if not again:
                break
            continue
        tasks = []
        for fn in files:
            tf = os.path.join(PENDING_DIR, fn)
            try:
                with open(tf, "r", encoding="utf-8") as f:
                    task = json.load(f)
            except Exception as e:
                log("task read error %s: %s" % (fn, e))
                try:
                    os.unlink(tf)
                except OSError:
                    pass
                continue
            tasks.append((fn, task))
        if not tasks:
            continue
        # 首次读到任务时用其连接初始化配置（settings/limiter/延迟），保证到期判断与处理用同一配置
        if settings is None:
            conn0 = (tasks[0][1].get("server_connection") or {})
            try:
                gql0 = make_gql(conn0)
                stash_cfg = read_stash_plugin_config(gql0)
                settings = merged_settings(stash_cfg)
                limiter = RateLimiter(qps_for(settings))
                # 上一轮没写进日志页的汇总，用这次任务的连接补发
                flush_pending_reports(conn0, reporter)
                try:
                    delay = float(settings.get("hookDelaySeconds") or 25)
                except Exception:
                    delay = 25.0
            except Exception as e:
                log("config init error: %s" % e)
                settings = merged_settings({})
                limiter = RateLimiter(qps_for(settings))
        now = time.time()
        due = [t for t in tasks if now - float(t[1].get("enqueued_at") or 0) >= delay]
        if not due:
            # 全部未到期：等待最早到期时刻再轮询（任务被新 enqueue 刷新时间戳时自然顺延）
            if tasks:
                try:
                    earliest = min(float(t[1].get("enqueued_at") or 0) + delay for t in tasks)
                except Exception:
                    earliest = now + delay
                wait = min(max(earliest - time.time() + 0.5, 1.0), 30.0)
                time.sleep(wait)
            continue
        for fn, task in due:
            tf = os.path.join(PENDING_DIR, fn)
            sid = task.get("scene_id")
            conn = task.get("server_connection") or {}
            last_conn = conn
            text = None
            bucket = "skipped"
            try:
                text, bucket = process_task(conn, sid, settings, limiter)
                processed += 1
                if text:
                    (ok_sids if bucket == "translated" else skip_sids).append(str(sid))
                    task_lines.append(text)
            except Exception as e:
                failed += 1
                log("scene %s error: %s" % (sid, e))
                log_dead(sid, e)
                text = "scene %s failed: %s (see dead_letter.jsonl)" % (sid, short(str(e), 160))
                fail_lines.append(text)
                fail_sids.append(str(sid))
            # 明细留在 worker.log，日志页只由收尾的一次汇总占一行（规范见
            # docs/reference/background-plugin-logging-and-preview.md）
            if text:
                log(text)
            try:
                os.unlink(tf)
            except OSError:
                pass
    try:
        with open(PID_FILE, "r", encoding="utf-8") as f:
            cur = f.read().strip()
        if cur == str(os.getpid()):
            os.unlink(PID_FILE)
    except OSError:
        pass
    log("worker finished, processed %d task(s)" % processed)
    usage = take_openai_usage()
    if usage:
        log("openai usage: %d call(s), prompt=%d tokens, completion=%d tokens"
            % (usage["calls"], usage["prompt"], usage["completion"]))
    # 一波任务收尾只写一行汇总：明细在 worker.log，失败最多再跟 3 行。
    # 少量任务（单条钩子最常见）直接把逐条结果并进这一行，日志页一眼看到翻没翻。
    if last_conn and (processed or failed):
        elapsed = max(1, int(time.time() - started_at))
        total = processed + failed
        line = "SceneTranslateAuto: %d task(s) in %ds -> translated=%d, skipped=%d, failed=%d" % (
            total, elapsed, len(ok_sids), len(skip_sids), failed)
        if total <= 3 and task_lines:
            line += " | " + "; ".join(short(t, 100) for t in task_lines)
        else:
            total_shown = len(ok_sids) + len(skip_sids) + len(fail_sids)
            shown = ok_sids[:3] + skip_sids[:3] + fail_sids[:3]
            if shown:
                line += " (" + ", ".join(shown) + (", +%d more" % (total_shown - len(shown))
                                                   if total_shown > len(shown) else "") + ")"
        line += " | details: %s" % os.path.basename(LOG)
        send_report(last_conn, reporter, line)
        for extra in fail_lines[:3]:
            send_report(last_conn, reporter, extra)


# ─── Hook 路径 ───────────────────────────────────────────────────────────────

def handle_hook(payload):
    ctx = ((payload.get("args") or {}).get("hookContext")) or {}
    sid = ctx.get("id")
    htype = ctx.get("type", "")
    if not sid or "Scene." not in htype:
        print(json.dumps({"output": "skip (not scene hook)"}))
        return
    conn = payload.get("server_connection") or {}
    gql = make_gql(conn)
    settings = merged_settings(read_stash_plugin_config(gql))
    scene = find_scene(gql, sid)
    if not scene:
        print(json.dumps({"output": "skip (scene not found)"}))
        return
    title = (scene.get("title") or "").strip()
    details = (scene.get("details") or "").strip()
    target = settings.get("targetLanguage") or "zh-CN"
    code_pat = settings.get("codePattern") or DEFAULTS["codePattern"]
    min_len = 0
    try:
        min_len = int(settings.get("minLength") or 0)
    except Exception:
        pass
    cjk_always = bool(settings.get("alwaysTranslateCJK"))
    need = needs_translation(title, target, code_pat, min_len, cjk_always) or \
        needs_translation(details, target, code_pat, min_len, cjk_always)
    if not need:
        # 场景无需翻译时仍检查关联图库（场景已译但图库日文 → 入队补齐）；gallerySync 关闭时跳过
        if settings.get("gallerySync"):
            for g in scene.get("galleries") or []:
                if needs_translation((g.get("title") or "").strip(), target, code_pat, min_len, cjk_always) or \
                   needs_translation((g.get("details") or "").strip(), target, code_pat, min_len, cjk_always):
                    need = True
                    break
    if not need:
        print(json.dumps({"output": "skip (already in target language or nothing to translate)"}))
        return
    # 方案 D（v1.2.3）：快照比对防顺延 —— pending 任务已存在且其快照与当前 title/details
    # 完全一致（如 javstashAutofill+ 只写 stash_id、不改 title/details）时跳过重入队，保留
    # 原到期时间，避免每次无关更新都把翻译顺延 25s；快照不同（nfo 真改了 title/details）→
    # 正常入队刷新。旧格式任务文件视为无快照，按现有逻辑刷新一次（见 pending_task_matches）。
    if pending_task_matches(sid, title, details):
        if not spawn_worker():
            log("worker already running, task queued", page=False)
        print(json.dumps({"output": "enqueued scene %s for translation" % sid}))
        return
    enqueue_task(conn, sid, title, details)
    if not spawn_worker():
        log("worker already running, task queued", page=False)
    try:
        delay = int(float(settings.get("hookDelaySeconds") or 25))
    except Exception:
        delay = 25
    # 正常路径静默（规范见 docs/reference/background-plugin-logging-and-preview.md）：入队明细只进
    # 插件日志文件，日志页由 worker 收尾那一行代表这一轮的结果。
    log("scene %s queued, translating in %ds" % (sid, delay), page=False)
    print(json.dumps({"output": "enqueued scene %s for translation" % sid}))


# ─── Scan All 路径 ───────────────────────────────────────────────────────────

def scan_all(payload):
    args = payload.get("args") or {}
    dry_run = bool(args.get("dry_run"))
    conn = payload.get("server_connection") or {}
    gql = make_gql(conn)
    stash_cfg = read_stash_plugin_config(gql)
    settings = merged_settings(stash_cfg)
    target = settings.get("targetLanguage") or "zh-CN"
    code_pat = settings.get("codePattern") or DEFAULTS["codePattern"]
    min_len = 0
    try:
        min_len = int(settings.get("minLength") or 0)
    except Exception:
        pass
    cjk_always = bool(settings.get("alwaysTranslateCJK"))
    batch = 1
    try:
        batch = max(1, int(settings.get("batchSize") or 1))
    except Exception:
        pass
    concurrency = 3
    try:
        concurrency = max(1, int(settings.get("scanAllConcurrency") or 3))
    except Exception:
        pass
    limiter = RateLimiter(qps_for(settings))
    cache = load_cache()

    # 1) 分页收集需要翻译的场景（dry-run 与正常模式共用扫描阶段）
    needed = []
    page = 1
    per_page = 500
    total = None
    stat = {"scenes": 0, "title_need": 0, "details_need": 0, "galleries_need": 0,
            "cache_skip": 0, "kanji_only": 0}
    while True:
        try:
            data = gql(Q_SCENES_PAGE, {"filter": {"per_page": per_page, "page": page}})
        except Exception as e:
            log("scan_all page %d error: %s" % (page, e))
            break
        fnd = ((data or {}).get("findScenes")) or {}
        scenes = fnd.get("scenes") or []
        if total is None:
            total = fnd.get("count") or 0
        if not scenes:
            break
        for sc in scenes:
            sid = str(sc.get("id"))
            title = (sc.get("title") or "").strip()
            details = (sc.get("details") or "").strip()
            galleries = [g for g in (sc.get("galleries") or []) if g and g.get("id")] \
                if settings.get("gallerySync") else []
            title_need = needs_translation(title, target, code_pat, min_len, cjk_always)
            details_need = needs_translation(details, target, code_pat, min_len, cjk_always)
            gal_need = [g for g in galleries
                        if needs_translation((g.get("title") or "").strip(), target, code_pat, min_len, cjk_always) or
                           needs_translation((g.get("details") or "").strip(), target, code_pat, min_len, cjk_always)]
            if not title_need and not details_need and not gal_need:
                # 被当成「已是中文」跳过：若不是中文库，这些纯汉字文本里可能混着无假名日文，
                # 统计出来供预览提示开关（中文库开着开关等于白打请求，不适合默认建议打开）
                if (target_classes(target) == TARGET_CLASSES["zh"]
                        and (kanji_only(title, code_pat, min_len)
                             or kanji_only(details, code_pat, min_len))):
                    stat["kanji_only"] += 1
                continue
            stat["scenes"] += 1
            stat["galleries_need"] += len(gal_need)
            with _cache_lock:
                if cache_hit(cache, sid, title, details, settings.get("cacheHours") or 24):
                    stat["cache_skip"] += 1
                    # 场景已缓存（此前已译/跳过）：仅当有图库需翻译才继续处理
                    if not gal_need:
                        continue
                    needed.append((sid, title, details, gal_need))
                    continue
            # title/details 只在真正进入翻译队列时计数，与返回的 need_translate 同口径
            if title_need:
                stat["title_need"] += 1
            if details_need:
                stat["details_need"] += 1
            needed.append((sid, title, details, galleries))
        page += 1
        if total is not None and (page - 1) * per_page >= total:
            break
    log("scan_all: %d scenes need translation (page %d, total %s)%s"
        % (len(needed), page - 1, total, " [DRY-RUN]" if dry_run else ""))

    # 2) dry-run：输出审计结果，不调用翻译 API、不写回
    if dry_run:
        # need_translate 用 len(needed)：与正式扫描的返回值同口径（已排除「缓存命中且无图库
        # 需求」的场景）。曾经报 stat["scenes"]（扫到即计数、含被缓存跳过的），导致预览比
        # 正式扫描多出几十条，对不上账。
        log("scan_all DRY-RUN audit: total_scenes=%s, need_translate=%d (title=%d, details=%d), "
            "galleries_need=%d, cache_skip=%d, detected=%d, kanji_only=%d"
            % (total, len(needed), stat["title_need"], stat["details_need"],
               stat["galleries_need"], stat["cache_skip"], stat["scenes"], stat["kanji_only"]))
        if stat["kanji_only"]:
            log_page("scan_all DRY-RUN: %d scene(s) look Chinese but may be kana-less Japanese; "
                     "set alwaysTranslateCJK in config.json to translate them"
                     % stat["kanji_only"])
        for sid, title, details, gals in needed:
            log_audit("dry-run scene %s title=%r details_len=%d galleries=%d"
                      % (sid, title[:80], len(details), len(gals or [])))
            for g in (gals or []):
                log_audit("dry-run   gallery %s title=%r"
                          % (g.get("id"), (g.get("title") or "")[:80]))
        log_progress(1.0)
        return {
            "dry_run": True,
            "total_scenes": total,
            "need_translate": len(needed),
            "title_need": stat["title_need"],
            "details_need": stat["details_need"],
            "galleries_need": stat["galleries_need"],
            "cache_skip": stat["cache_skip"],
            "detected": stat["scenes"],
            "kanji_only": stat["kanji_only"],
        }

    # 3) 按 batchSize 分组并发翻译
    # 每组内场景串行、组间并行（上限 scanAllConcurrency）；并发线程共享令牌桶限速
    scenes_ok = 0
    galleries_ok = 0
    scenes_failed = 0
    title_ok = 0
    details_ok = 0
    skipped_scenes = 0
    rejected = 0
    unchanged = 0
    _prog_lock = threading.Lock()
    done_count = [0]
    _pct = [0]

    def work_batch(items):
        nonlocal scenes_ok, galleries_ok, scenes_failed
        nonlocal title_ok, details_ok, skipped_scenes, rejected, unchanged
        b_scenes_ok = 0
        b_galleries_ok = 0
        b_scenes_failed = 0
        b_title_ok = 0
        b_details_ok = 0
        b_skipped = 0
        b_rejected = 0
        b_unchanged = 0

        def count_skips(res):
            """字段级结局计数：拒收与引擎原样返回分开记，别都混进 skipped。"""
            nonlocal b_rejected, b_unchanged
            for reason in res["skipped"].values():
                if reason == SKIP_REJECTED:
                    b_rejected += 1
                elif reason == SKIP_UNCHANGED:
                    b_unchanged += 1

        try:
            for sid, title, details, galleries in items:
                # 单场景异常隔离（v1.3.0）：翻译 API 报错只影响当前场景，
                # 不再中断整个 batch、不再把整组计入 failed
                scene_written = False
                gal_written = 0
                try:
                    u = translate_entity(gql, "scene", sid, title, details, settings, cache, limiter)
                    if u["written"]:
                        scene_written = True
                        b_scenes_ok += 1
                        if "title" in u["written"]:
                            b_title_ok += 1
                        if "details" in u["written"]:
                            b_details_ok += 1
                        log("scan_all scene %s translated: %s [skipped %s]"
                            % (sid, ",".join(sorted(u["written"])),
                               skip_summary(u["skipped"]) or "-"), page=False)
                    else:
                        log("scan_all scene %s not written: %s%s"
                            % (sid, skip_summary(u["skipped"]) or "nothing to translate",
                               " (cached)" if u.get("cache") else ""), page=False)
                    count_skips(u)
                except Exception as e:
                    b_scenes_failed += 1
                    log_dead(sid, e)
                    log("scan_all scene %s error: %s (see dead_letter.jsonl)" % (sid, e))
                for g in galleries or []:
                    gid = g.get("id")
                    if not gid:
                        continue
                    try:
                        gu = translate_entity(gql, "gallery", gid, g.get("title"), g.get("details"),
                                              settings, cache, limiter)
                        if gu["written"]:
                            gal_written += 1
                            b_galleries_ok += 1
                            log("scan_all gallery %s translated: %s"
                                % (gid, ",".join(gu["written"])), page=False)
                        count_skips(gu)
                    except Exception as ge:
                        log("scan_all gallery %s error: %s" % (gid, ge))
                        log_dead("g:%s" % gid, ge)
                # 场景与它的图库一个字段都没写回才算 skipped（场景已译但图库刚补上不算）
                if not scene_written and not gal_written:
                    b_skipped += 1
        finally:
            with _prog_lock:
                scenes_ok += b_scenes_ok
                galleries_ok += b_galleries_ok
                scenes_failed += b_scenes_failed
                title_ok += b_title_ok
                details_ok += b_details_ok
                skipped_scenes += b_skipped
                rejected += b_rejected
                unchanged += b_unchanged
                done_count[0] += len(items)
                n = done_count[0]
                pct = int(n * 10 / len(needed)) if needed else 10
                emit_progress = pct != _pct[0]
                _pct[0] = pct
            log_progress(n / len(needed) if needed else 1.0)
            if n % 50 == 0 or n == len(needed):
                save_cache(cache)
            # 日志页只在跨过 10% 台阶时出一行合并统计，逐场景明细留在插件日志文件
            if emit_progress and n != len(needed):
                log_page("scan_all progress: %d/%d (scenes_ok=%d galleries_ok=%d skipped=%d "
                         "rejected=%d failed=%d)"
                         % (n, len(needed), scenes_ok, galleries_ok, skipped_scenes,
                            rejected, scenes_failed))

    batches = [needed[i:i + batch] for i in range(0, len(needed), batch)] if batch > 1 else [[x] for x in needed]
    pool = ThreadPoolExecutor(max_workers=concurrency)
    for b in batches:
        pool.submit(work_batch, b)
    pool.shutdown()
    save_cache(cache)
    log_progress(1.0)
    log_page("scan_all done: needed=%d scenes_ok=%d (title=%d details=%d) galleries_ok=%d "
             "skipped=%d rejected=%d unchanged=%d failed=%d | details: %s"
             % (len(needed), scenes_ok, title_ok, details_ok, galleries_ok,
                skipped_scenes, rejected, unchanged, scenes_failed, os.path.basename(LOG)))
    usage = take_openai_usage()
    if usage:
        log_page("scan_all openai usage: %d call(s), prompt=%d tokens, completion=%d tokens"
                 % (usage["calls"], usage["prompt"], usage["completion"]))
    return {"needed": len(needed), "scenes_translated": scenes_ok,
            "title_translated": title_ok, "details_translated": details_ok,
            "galleries_translated": galleries_ok, "scenes_skipped": skipped_scenes,
            "rejected": rejected, "unchanged": unchanged, "scenes_failed": scenes_failed}


# ─── 入口 ────────────────────────────────────────────────────────────────────

def main():
    argv = sys.argv[1:]
    if argv and argv[0] == "--mode" and len(argv) > 1 and argv[1] == "worker":
        worker_main()
        return
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        payload = json.loads(raw)
    except Exception as e:
        log("input parse error: %s" % e)
        print(json.dumps({"output": "no input"}))
        return
    args = payload.get("args") or {}
    mode = args.get("mode") or payload.get("mode") or "hook"
    if mode == "report":
        # Stash 为写日志临时拉起本插件（见 Reporter）：只把文本打到 stderr，
        # 不写插件日志、不碰网络，保证这个调用足够快
        text = (args.get("text") or "").strip()
        if text:
            try:
                sys.stderr.write(text + "\n")
                sys.stderr.flush()
            except Exception:
                pass
        print(json.dumps({"output": "ok"}))
        return
    if mode == "scan_all":
        try:
            r = scan_all(payload)
            log("scan_all task result: %s" % r, page=False)
            log_page_omitted()
            print(json.dumps({"output": r}))
        except Exception as e:
            log("scan_all error: %s" % e)
            log_page_omitted()
            print(json.dumps({"output": "error", "error": str(e)}))
    else:
        try:
            handle_hook(payload)
        except Exception as e:
            log("hook error: %s" % e)
            print(json.dumps({"output": "hook error", "error": str(e)}))


if __name__ == "__main__":
    main()
