"""SceneBackfill backend.

Fills scenes that carry metadata but no file: capture empty scenes, search
an indexer, push the chosen release to a downloader (or hand it to Whisparr),
then link the finished file back to the original scene with sceneMerge.

Every frontend call goes through runPluginOperation: stdout carries exactly one
JSON line ({"output": ...} or {"error": ...}). Nothing else may be printed to
stdout -- Stash degrades to a raw string the moment a second line appears.
"""

import base64
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")

PLUGIN_ID = "SceneBackfill"
DEFAULT_CATEGORY = "SceneBackfill"   # qB 分类的出厂值；设置里可改
PLUGIN_VERSION = "1.3.3"
VIDEO_EXT = (".mp4", ".mkv", ".wmv", ".avi", ".ts", ".m2ts", ".mov", ".flv", ".m4v")
# Video containers plus disc images: the format rule is release-level, so ISO
# has to be visible to it even though it is never selected as a video file.
FORMAT_EXT = VIDEO_EXT + (".iso",)
# qB states in which the file on disk is not yet the final one
QB_BUSY_STATES = (
    "metaDL", "forcedMetaDL", "checkingDL", "checkingUP", "checkingResumeData",
    "allocating", "moving", "queuedDL", "queuedUP",
)
# Torznab 标准分类树里 6000 = XXX，Jackett 的 cat 和 Prowlarr 的 categories 都用它。
# 不带分类时索引器会把游戏、主流电影一起返回来——它们和场景共享不了任何身份词，
# 与其事后靠标题过滤，不如在查询这一层就挡掉。
ADULT_CATEGORY = "6000"


# ─── 日志与结果通道 ──────────────────────────────────────────────────────

def log_warn(msg):
    print(f"\x01w\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)


def log_error(msg):
    print(f"\x01e\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)


def emit_result(obj):
    print(json.dumps({"output": obj}, ensure_ascii=False), flush=True)


def emit_error(msg):
    log_warn(f"error -> {msg[:300]}")
    print(json.dumps({"error": msg}, ensure_ascii=False), flush=True)


def _safe_text(s):
    if not isinstance(s, str):
        return s
    try:
        s.encode("utf-8")
        return s
    except UnicodeEncodeError:
        return s.encode("utf-8", "replace").decode("utf-8")


# ─── 上下文 ──────────────────────────────────────────────────────────────

class Ctx:
    def __init__(self, fragment):
        self.fragment = fragment or {}
        conn = self.fragment.get("server_connection") or {}
        self.scheme = conn.get("scheme") or conn.get("Scheme") or "http"
        host = conn.get("host") or conn.get("Host") or "127.0.0.1"
        if host in ("0.0.0.0", "::", "[::]", ""):
            host = "127.0.0.1"
        self.host = host
        self.port = conn.get("port") or conn.get("Port") or 9999
        self.apikey = conn.get("apikey") or conn.get("ApiKey") or ""
        cookie = conn.get("SessionCookie") or conn.get("sessionCookie") or {}
        cname = cookie.get("name") or cookie.get("Name") or ""
        cvalue = cookie.get("value") or cookie.get("Value") or ""
        self.cookie = f"{cname}={cvalue}" if cname and cvalue else ""
        self.args = self.fragment.get("args") or {}
        self.plugin_dir = os.path.dirname(os.path.abspath(__file__))
        self.lang = str(self.arg("lang", "") or "").strip().lower()

    def arg(self, key, default=""):
        v = self.args.get(key, default)
        if isinstance(v, dict):
            return v.get("str", v.get("int", v.get("bool", default)))
        return v

    @property
    def zh(self):
        return not self.lang.startswith("en")

    def gql(self, query, variables=None):
        payload = {"query": query}
        if variables:
            payload["variables"] = variables
        headers = {"Content-Type": "application/json"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        if self.apikey:
            headers["ApiKey"] = self.apikey
        req = urllib.request.Request(
            f"{self.scheme}://{self.host}:{self.port}/graphql",
            data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        if body.get("errors"):
            raise RuntimeError(f"GraphQL: {body['errors']}")
        return body.get("data") or {}

    def config(self):
        data = self.gql("query{configuration{plugins}}")
        plugins = ((data.get("configuration") or {}).get("plugins")) or {}
        return plugins.get(PLUGIN_ID) or {}

    def config_dir(self):
        """Stash config dir: the ancestor holding config.yml."""
        p = self.plugin_dir
        for _ in range(5):
            p = os.path.dirname(p)
            if os.path.isfile(os.path.join(p, "config.yml")):
                return p
        return None


def t_(ctx, zh, en):
    return zh if ctx.zh else en


# ─── 状态存储 ────────────────────────────────────────────────────────────

def data_dir(ctx):
    base = ctx.config_dir() or os.path.dirname(ctx.plugin_dir)
    d = os.path.join(base, "plugin-data", PLUGIN_ID)
    os.makedirs(d, exist_ok=True)
    return d


def state_file(ctx):
    return os.path.join(data_dir(ctx), "state.json")


def settings_path(ctx):
    return os.path.join(data_dir(ctx), "settings.json")


def load_settings(ctx):
    """插件页自己的设置，落在 data 目录（与 state.json 同级、分文件）。
    读不到就是默认值：不翻 config.yml、不做迁移。"""
    out = {"whisparrProfile": "", "pushTags": [], "pushCategory": DEFAULT_CATEGORY,
           "pushTagsOn": False}
    try:
        with open(settings_path(ctx), encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return out
    if not isinstance(d, dict):
        return out
    out["whisparrProfile"] = str(d.get("whisparrProfile") or "").strip()
    out["pushTags"] = push_tags(d.get("pushTags"))
    out["pushCategory"] = str(d.get("pushCategory") or "").strip() or DEFAULT_CATEGORY
    out["pushTagsOn"] = _as_bool(d.get("pushTagsOn"))
    return out


def save_settings(ctx, patch):
    cur = load_settings(ctx)
    if "whisparrProfile" in patch:
        cur["whisparrProfile"] = str(patch.get("whisparrProfile") or "").strip()
    if "pushTags" in patch:
        cur["pushTags"] = push_tags(patch.get("pushTags"))
    if "pushTagsOn" in patch:
        cur["pushTagsOn"] = _as_bool(patch.get("pushTagsOn"))
    if "pushCategory" in patch:
        # 留空 = 回到出厂分类，不让用户把任务推进「无分类」
        cur["pushCategory"] = str(patch.get("pushCategory") or "").strip() or DEFAULT_CATEGORY
    path = settings_path(ctx)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cur, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, path)
    return cur


def run_lock_path(ctx):
    return os.path.join(data_dir(ctx), "run.lock")


def daemon_lock_path(ctx):
    return os.path.join(data_dir(ctx), "daemon.lock")


def load_state(ctx):
    p = state_file(ctx)
    if not os.path.isfile(p):
        return {"version": 1, "scenes": {}}
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        log_warn(f"state unreadable, starting fresh: {e}")
        return {"version": 1, "scenes": {}}
    data.setdefault("version", 1)
    data.setdefault("scenes", {})
    purge_stashbox_fields(data)
    return data


def purge_stashbox_fields(st):
    """时长当年是回 stash-box 取的；插件现在完全不碰 stash-box，缓存一起清掉。

    老状态里留着 duration 与 durOff 只会让下一个读的人以为还有这条链路，
    所以加载与写入都顺手抹掉一次，不需要单独跑迁移。
    """
    st.pop("durOff", None)
    scenes = st.get("scenes")
    if isinstance(scenes, dict):
        for rec in scenes.values():
            if isinstance(rec, dict):
                rec.pop("duration", None)


# Two processes write state.json: the page and the background worker. A tick
# runs for up to 45 s on a snapshot taken at its start, so writing that whole
# snapshot back would roll a switch the page saved meanwhile -- the switch
# flips in the UI and is gone one tick later. Each writer therefore owns a few
# top-level keys and re-reads the rest from disk just before writing.
# `search` belongs here because the query gate is only useful across process
# runs: the page searches one scene per request, so a counter that dies with
# the request never reaches searchPerHour.
OWN_SCENES = ("scenes", "content", "lastCapture", "pipeline",
              "search")
OWN_CONTROL = ("control",)
OWN_RULES = ("rules",)
# `daemon` 故意不在 OWN_SCENES 里（K55）：它是心跳，慢 op（progress 会连着查 qB）
# 拿着开跑前的整份快照，几秒后再落盘，就把 worker 刚写的心跳盖回旧值——实测
# 心跳在 3 秒内被改回上一轮的数字，界面据此判活会判错。只允许 patch_daemon 写。


def save_state(ctx, st, own=OWN_SCENES):
    p = state_file(ctx)
    if os.path.isfile(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                disk = json.load(f)
        except Exception:
            disk = None
        if isinstance(disk, dict):
            for k, v in disk.items():
                if k not in own:
                    st[k] = v
    purge_stashbox_fields(st)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False, indent=1)
    # On Windows a concurrent reader blocks replace with WinError 5/32;
    # readers are short-lived page requests, so retry briefly.
    for attempt in range(6):
        try:
            os.replace(tmp, p)
            return
        except OSError as e:
            if attempt == 5 or getattr(e, "winerror", 0) not in (5, 32):
                raise
            time.sleep(0.05 * (attempt + 1))


def patch_daemon(ctx, upd=None, drop=()):
    """守护心跳/标记的唯一写入口：读磁盘最新的一份，只改 `daemon` 这一块。

    别用整份 save_state 写心跳（daemon 已从 OWN_SCENES 摘掉）：慢 op 拿着开跑前
    的快照落盘时，会把 worker 刚写的心跳盖回旧值，界面据此判活就会判错。
    """
    st = load_state(ctx)
    d = st.get("daemon") or {}
    for k in drop:
        d.pop(k, None)
    d.update(upd or {})
    st["daemon"] = d
    save_state(ctx, st, own=("daemon",))
    return d


# ─── 运行锁 ──────────────────────────────────────────────────────────────

class RunLock:
    """Kernel byte lock, non-blocking.

    Never unlink the lock file: a later process would lock a fresh inode while
    the first still holds the old one, which is exactly the double-run this
    exists to prevent. Close the handle instead.
    """

    def __init__(self, path):
        self.path = path
        self.fh = None

    def acquire(self):
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            if not os.path.exists(self.path):
                open(self.path, "ab").close()
            # "a+b" would append every write regardless of seek position.
            fh = open(self.path, "r+b")
        except OSError as e:
            log_warn(f"lock open failed: {e}")
            return False
        try:
            if os.name == "nt":
                import msvcrt
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            return False
        self.fh = fh
        return True

    def write_pid(self, pid):
        """Offset 1 MiB: on Windows the byte lock also blocks readers, so the
        pid cannot live in the locked byte itself."""
        if not self.fh:
            return
        try:
            self.fh.seek(1024 * 1024)
            self.fh.write(f"{pid}\n".encode())
            self.fh.flush()
        except OSError:
            pass

    def release(self):
        if not self.fh:
            return
        try:
            if os.name == "nt":
                import msvcrt
                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        self.fh.close()
        self.fh = None


# ─── 自动化开关 / 守护状态 ───────────────────────────────────────────────

DAEMON_INTERVAL = 90          # seconds between background ticks
DAEMON_STALE = 300            # a heartbeat older than this means it is gone
DAEMON_IDLE_EXIT = 30 * 60    # all switches off and nothing in flight
TICK_BUDGET = 45.0
BACKOFF = (900, 3600, 6 * 3600, 24 * 3600)
# Indexer protection. A batch import (stashDiscover) or a library-wide daily
# retry must not become a query storm: one gap between two queries, plus a cap
# per hour. Both are 0 = off.
SEARCH_GAP = 15
SEARCH_PER_HOUR = 60


def get_control(st):
    c = st.get("control") or {}

    def num(key, dflt, cast=int):
        try:
            return cast(float(c.get(key)))
        except Exception:
            return dflt

    # All three start off: a fresh install must not move files until the
    # user turns a switch on.
    return {
        "autoSearch": bool(c["autoSearch"]) if "autoSearch" in c else False,
        "autoPush": bool(c["autoPush"]) if "autoPush" in c else False,
        "autoImport": bool(c["autoImport"]) if "autoImport" in c else False,
        "maxTotalGB": num("maxTotalGB", 0.0, float),
        "maxPerDay": num("maxPerDay", 0),
        "searchGap": max(0, num("searchGap", SEARCH_GAP)),
        "searchPerHour": max(0, num("searchPerHour", SEARCH_PER_HOUR)),
    }


def sync_pipeline(ctx, st, cfg=None):
    """Drop records made by the other pipeline after a mode switch.

    `pushed` / `downloaded` in one mode mean nothing in the other (the handle
    is a torrent hash in self, a StashDB id in whisparr), so keeping them only
    produces "lost task" rows. Finished imports are real history and stay.
    """
    cur = pipeline_kind(cfg if cfg is not None else ctx.config())
    prev = str(st.get("pipeline") or "")
    if not prev:
        st["pipeline"] = cur
        save_state(ctx, st)
        return 0
    if prev == cur:
        return 0
    dropped = 0
    for sid in list(st.get("scenes") or {}):
        if (st["scenes"][sid] or {}).get("status") != "imported":
            st["scenes"].pop(sid, None)
            dropped += 1
    st["content"] = {}
    clear_torrents(ctx)
    st["pipeline"] = cur
    save_state(ctx, st)
    log_warn(f"pipeline {prev} -> {cur}; dropped {dropped} record(s)")
    return dropped


def set_control(st, args):
    cur = get_control(st)
    # `False or ""` is "" -- which used to mean "not passed", so a switch could
    # be turned on but never off.
    def raw_of(k):
        v = args.get(k, "")
        return "" if v is None else str(v).strip().lower()

    for k in ("autoSearch", "autoPush", "autoImport"):
        v = raw_of(k)
        if v in ("1", "true", "yes", "on"):
            cur[k] = True
        elif v in ("0", "false", "no", "off"):
            cur[k] = False
    for k in ("maxTotalGB", "maxPerDay", "searchGap", "searchPerHour"):
        raw = raw_of(k)
        if raw:
            try:
                cur[k] = float(raw) if k == "maxTotalGB" else int(float(raw))
            except Exception:
                raise RuntimeError(f"invalid {k}: {raw}")
    st["control"] = cur
    return cur


def daemon_status(st, ctx=None):
    d = st.get("daemon") or {}
    last = int(d.get("lastTick") or 0)
    pid = int(d.get("pid") or 0)
    now = int(time.time())
    # A heartbeat alone is not proof of life: a manual `tick` also stamps one.
    # The worker clears its pid on the way out, so a stale heartbeat plus a
    # pid that is still set means it was killed rather than stopped.
    stopping = bool(d.get("stopping"))
    if not stopping and ctx is not None:
        # K54：state 里的 stopping 会被整份回写盖掉（worker 一轮 tick 里带着更早
        # 的快照存盘），停止信号必须另有落点，否则点停止会被吞掉。
        stopping = get_stop(ctx)
    alive = bool(pid and last) and (now - last) < DAEMON_STALE
    if alive and ctx is not None and daemon_lock_free(ctx):
        # K55：心跳还新、守护锁却空着 = 那份 worker 已经没了（退出清理没跑完 /
        # 被系统杀掉）。原来要等满 300 秒 STALE 窗口，界面上那颗绿按钮会一直
        # 装作还在跑，点停止也没处停。锁是非阻塞试抢，代价可忽略。
        alive = False
    return {
        "alive": alive,
        "pid": pid,
        "lastTick": last,
        "ago": (now - last) if last else -1,
        "startedAt": int(d.get("startedAt") or 0),
        "lastAction": d.get("lastAction") or "",
        "stopping": stopping,
    }


# 「上次是开着的」单独存一个小文件：state.json 是页面与守护两边都在整份回写的，
# 写进去会被对方更早的快照盖掉（实测手动停之后 want 就消失了）。
def want_file(ctx):
    return os.path.join(data_dir(ctx), "daemon.want")


def get_want(ctx):
    try:
        with open(want_file(ctx), encoding="utf-8") as f:
            return f.read().strip() == "1"
    except OSError:
        return False


def set_want(ctx, on):
    try:
        os.makedirs(data_dir(ctx), exist_ok=True)
        with open(want_file(ctx), "w", encoding="utf-8") as f:
            f.write("1" if on else "0")
    except OSError:
        pass


# 「现在要不要停」同理，也走小文件（K54）：state 里的 stopping 会被 worker 一轮
# tick 里那份更早的快照盖掉，实测点停止后 worker 还在跑、界面又变回「守护中」。
def stop_file(ctx):
    return os.path.join(data_dir(ctx), "daemon.stop")


def get_stop(ctx):
    try:
        with open(stop_file(ctx), encoding="utf-8") as f:
            return f.read().strip() == "1"
    except OSError:
        return False


def set_stop(ctx, on):
    try:
        os.makedirs(data_dir(ctx), exist_ok=True)
        with open(stop_file(ctx), "w", encoding="utf-8") as f:
            f.write("1" if on else "0")
    except OSError:
        pass


def pending_bytes(st):
    total = 0
    for rec in (st.get("scenes") or {}).values():
        if rec.get("status") in ("pushed", "downloaded", "importing"):
            total += int(((rec.get("chosen") or {}).get("size")) or 0)
    return total


def gate(st, add_bytes=0):
    """-> (ok, reason). Reason is shown in the UI when the automatic push stops."""
    c = get_control(st)
    limit = c["maxTotalGB"] * 1024 ** 3
    if limit > 0:
        used = pending_bytes(st)
        if used + add_bytes > limit:
            return False, f"{human_size(used)} + {human_size(add_bytes)} > {human_size(limit)}"
    if c["maxPerDay"] > 0:
        since = time.time() - 86400
        n = sum(1 for rec in (st.get("scenes") or {}).values()
                if int(rec.get("pushedAt") or 0) >= since)
        if n >= c["maxPerDay"]:
            return False, f"{n}/{c['maxPerDay']} today"
    return True, ""


def do_control(ctx):
    st = load_state(ctx)
    if str(ctx.arg("save", "") or "").strip().lower() in ("1", "true", "yes"):
        set_control(st, {
            "autoSearch": ctx.arg("autoSearch", ""),
            "autoPush": ctx.arg("autoPush", ""),
            "autoImport": ctx.arg("autoImport", ""),
            "maxTotalGB": ctx.arg("maxTotalGB", ""),
            "maxPerDay": ctx.arg("maxPerDay", ""),
            "searchGap": ctx.arg("searchGap", ""),
            "searchPerHour": ctx.arg("searchPerHour", ""),
        })
        save_state(ctx, st, own=OWN_CONTROL)
    used = pending_bytes(st)
    limit = get_control(st)["maxTotalGB"] * 1024 ** 3
    return {
        "control": get_control(st),
        "daemon": daemon_status(st, ctx),
        "gate": {"used": used, "limit": limit, "open": gate(st)[0],
                 "reason": gate(st)[1]},
        "search": search_status(st),
    }


# ─── 磁力链 ──────────────────────────────────────────────────────────────

def is_magnet(s):
    return (s or "").strip().lower().startswith("magnet:")


def magnet_hash(magnet):
    """v1 infohash from a magnet link, or "" when it is not one.

    Percent-encoded links do show up (an indexer or a proxy re-encodes the
    whole thing), so unquote first; base32 is accepted because qB normalises
    it to hex anyway.
    """
    raw = urllib.parse.unquote((magnet or "").strip())
    m = re.search(r"btih:([0-9a-fA-F]{40}|[A-Za-z2-7]{32})", raw)
    if not m:
        return ""
    h = m.group(1).lower()
    if len(h) == 32:
        try:
            h = base64.b32decode(h.upper()).hex()
        except Exception:
            return ""
    return h


# ─── qBittorrent ─────────────────────────────────────────────────────────

class QBError(RuntimeError):
    pass


class QB:
    def __init__(self, cfg):
        self.base = downloader_url(cfg).rstrip("/")
        self.user = _settings_str(cfg, "downloaderUsername")
        self.pw = downloader_key(cfg)
        # 一个字段两种凭据：qB 5.2+ 的 API 密钥以 qbt_ 开头，直接走 Bearer
        self.key = self.pw.strip() if _is_api_key(self.pw) else ""
        self.cookie = None
        self.version = ""
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(),
        )

    # -- low level --
    def _req(self, path, data=None, headers=None, timeout=30):
        url = self.base + path
        h = {"Referer": self.base}
        if headers:
            h.update(headers)
        if self.key:
            h["Authorization"] = "Bearer " + self.key
        elif self.cookie:
            h["Cookie"] = self.cookie
        req = urllib.request.Request(url, data=data, headers=h,
                                     method="POST" if data is not None else "GET")
        try:
            with self.opener.open(req, timeout=timeout) as r:
                body = r.read().decode("utf-8", "replace")
                return r.status, body, r.headers
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace") if e.fp else ""
            return e.code, body, (e.headers or {})

    def login(self):
        if not self.base:
            raise QBError("qBittorrent URL is empty")
        if self.key:
            # 密钥方式没有登录往返，用一次版本查询代替（顺带验证密钥）
            status, text, _ = self._req("/api/v2/app/version")
            if status != 200:
                raise QBError(f"API key rejected (HTTP {status}); keys need qB 5.2+")
            self.version = text.strip()
            return self.version
        body = urllib.parse.urlencode({"username": self.user, "password": self.pw}).encode()
        status, text, headers = self._req("/api/v2/auth/login", data=body, headers={
            "Content-Type": "application/x-www-form-urlencoded"})
        if status not in (200, 204):
            raise QBError(f"login failed (HTTP {status})")
        if status == 200 and text.strip() and text.strip() != "Ok.":
            raise QBError(f"login rejected: {text.strip()[:80]}")
        for raw in (headers.get_all("Set-Cookie") or []):
            pair = raw.split(";", 1)[0]
            if "=" in pair:
                self.cookie = pair
        if not self.cookie:
            raise QBError("login returned no session cookie")
        self.version = self._req("/api/v2/app/version")[1].strip()
        return self.version

    def api(self, path, data=None):
        status, text, _ = self._req(path, data=data)
        if status != 200:
            raise QBError(f"{path} -> HTTP {status} {text[:80]}")
        return text

    def post(self, path, data):
        return self.api(path, data=urllib.parse.urlencode(data).encode())

    def drop_tag(self, tag):
        """Remove a tag definition, on the 5.x name and the 4.x one.

        Old versions of this plugin tagged every task with `sb:<sceneId>`, so
        qB accumulated one label per scene even after the torrent was gone.
        """
        if not tag:
            return
        for path in ("/api/v2/torrents/deleteTags", "/api/v2/torrents/removeTags"):
            try:
                self.post(path, {"tags": tag})
                return
            except QBError:
                continue

    # -- torrents --
    def add_torrent(self, raw_bytes, name, savepath, category, tags, stopped=True,
                    selected=None):
        boundary = "----SceneBackfill" + base64.b16encode(os.urandom(8)).decode()
        parts = []
        for k, v in (("savepath", savepath), ("category", category), ("tags", tags)):
            parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                         f'name="{k}"\r\n\r\n{v}\r\n'.encode("utf-8"))
        if stopped:
            parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                         f'name="stopped"\r\n\r\ntrue\r\n'.encode())
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                     f'name="torrents"; filename="sb.torrent"\r\n'
                     f"Content-Type: application/x-bittorrent\r\n\r\n".encode()
                     + raw_bytes + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        status, text, _ = self._req(
            "/api/v2/torrents/add", data=b"".join(parts),
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        if status == 409:
            # qB 5.x throws Conflict (body is the bare word) when the add
            # produced neither a new task nor a pending one, i.e. the info hash
            # is already in the session. Back-to-back adds can still answer 200
            # with the same id, because the first task has not reached the
            # session yet.
            h = self._hash_by_infohash(torrent_infohash(raw_bytes))
            if not h:
                raise QBError("add -> HTTP 409 and no matching torrent")
        elif status != 200:
            raise QBError(f"add -> HTTP {status} {text[:80]}")
        else:
            try:
                payload = json.loads(text)
            except Exception:
                raise QBError(f"add returned '{text[:80]}'")
            ids = payload.get("added_torrent_ids") or []
            if ids:
                h = ids[0].lower()
            else:
                # A duplicate can also come back as failure_count with no ids.
                h = self._hash_by_infohash(torrent_infohash(raw_bytes))
                if not h:
                    raise QBError(f"add accepted nothing (failure={payload.get('failure_count')})")
        if selected is not None:
            # qB only knows its file list after the metadata is parsed.
            files = _wait_files(self, h)
            if files:
                keep = set(selected)
                self.set_prio(h, [f["index"] for f in files if f["index"] not in keep], 0)
        return h

    def files(self, h):
        return json.loads(self.api(f"/api/v2/torrents/files?hash={h}"))

    def export_torrent(self, h, timeout=20):
        """Pull the parsed .torrent back out of qB.

        Used by the magnet prefetch: qB is the only magnet parser we have, so
        one task is created to obtain the metadata, the .torrent is exported,
        and the task is deleted again. `_req` decodes the body as text, which
        would corrupt a torrent, hence the separate binary read.
        """
        url = self.base + "/api/v2/torrents/export?hash=" + urllib.parse.quote(h)
        headers = {"Referer": self.base}
        if self.key:
            headers["Authorization"] = "Bearer " + self.key
        elif self.cookie:
            headers["Cookie"] = self.cookie
        req = urllib.request.Request(url, headers=headers)
        try:
            with self.opener.open(req, timeout=timeout) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            raise QBError(f"export -> HTTP {e.code}")
        if not raw or raw[:1] != b"d":
            raise QBError("export returned no torrent")
        return raw

    def set_prio(self, h, indexes, priority):
        if not indexes:
            return
        self.post("/api/v2/torrents/filePrio",
                  {"hash": h, "id": "|".join(str(i) for i in indexes), "priority": priority})

    def _hash_by_infohash(self, infohash):
        if not infohash:
            return ""
        rows = json.loads(self.api("/api/v2/torrents/info?hashes=" + infohash) or "[]")
        return str(rows[0].get("hash") or "").lower() if rows else ""

    @staticmethod
    def _joined(h):
        """单条或一批都收：qB 的多任务接口吃 `a|b|c`。"""
        return h if isinstance(h, str) else "|".join(h)

    def start(self, h):
        endpoint = "start" if self._new_api() else "resume"
        self.post(f"/api/v2/torrents/{endpoint}", {"hashes": self._joined(h)})

    def stop(self, h):
        endpoint = "stop" if self._new_api() else "pause"
        self.post(f"/api/v2/torrents/{endpoint}", {"hashes": self._joined(h)})

    def force_start(self, h):
        """失败的任务（磁力取元数据超时之类）只有 force start 会重新抓一次；
        普通 start 对 error 态不生效，任务会一直停在失败上。"""
        self.post("/api/v2/torrents/setForceStart",
                  {"hashes": self._joined(h), "value": "true"})
        self.start(h)

    def delete(self, h, delete_files=False):
        self.post("/api/v2/torrents/delete",
                  {"hashes": self._joined(h), "deleteFiles": "true" if delete_files else "false"})

    def tags(self):
        """qB 现有的标签（Add torrent 之前给用户挑的那份列表）。"""
        raw = self.api("/api/v2/torrents/tags") or "[]"
        try:
            out = json.loads(raw)
        except ValueError:
            return []
        return sorted({str(t) for t in out if str(t).strip()})

    def create_tags(self, names):
        """qB 不会因为我们引用了一个新标签就持久化它——先建出来，
        列表下次刷新才看得到。已存在的同名标签是幂等的。"""
        names = [str(n).strip() for n in (names or []) if str(n).strip()]
        if not names:
            return []
        self.post("/api/v2/torrents/createTags", {"tags": ",".join(names)})
        return names

    def ensure_category(self, category):
        """qB 里没有这个分类就先建一个（同名、不绑保存路径）。
        分类一旦绑了保存路径就会压过这里传的 savepath，所以只建空的。"""
        cat = (category or "").strip()
        if not cat:
            return
        try:
            self.post("/api/v2/torrents/createCategory", {"category": cat})
        except Exception:
            pass

    def add_magnet(self, magnet, savepath, tags, stopped=True,
                   category=DEFAULT_CATEGORY):
        h = magnet_hash(magnet)
        if not h:
            # 之前这句只报「no infohash」，看不出到底是哪种串出了问题：
            # 把原始串的开头带上，日志和 toast 才有得查
            head = (magnet or "").strip()[:90]
            raise QBError(f"magnet has no infohash: {head}" if head else "magnet has no infohash")
        status, text, _ = self._req("/api/v2/torrents/add", data=urllib.parse.urlencode({
            "urls": magnet, "savepath": savepath,
            "category": category or DEFAULT_CATEGORY,
            "tags": tags, "stopped": "true" if stopped else "false"}).encode(),
            headers={"Content-Type": "application/x-www-form-urlencoded"})
        # 409 = same info hash already in the session; adopting it is the goal.
        if status not in (200, 409):
            raise QBError(f"add magnet -> HTTP {status}")
        self._ensure_running(h)
        return h

    def _ensure_running(self, h, tries=10, delay=0.3):
        """`/torrents/add` 是异步的：任务还没入库时发出去的 start 会被静默丢掉
        （HTTP 200、空返回），任务从此停在 stoppedDL 再也不动——磁力推送尤其
        容易踩到，因为 add 里紧跟着就 start。这里等它出现、仍是 stopped 就补
        一次，最多等 3 秒。
        """
        state = ""
        for _ in range(tries):
            rows = self.info([h])
            if rows:
                state = str(rows[0].get("state") or "")
                if not state.startswith("stopped"):
                    return state
                self.start(h)
            time.sleep(delay)
        return state

    def info(self, hashes=None):
        path = "/api/v2/torrents/info"
        if hashes:
            path += "?hashes=" + "|".join(hashes)
        return json.loads(self.api(path))

    def properties(self, h):
        return json.loads(self.api(f"/api/v2/torrents/properties?hash={h}"))

    def prefs(self):
        return json.loads(self.api("/api/v2/app/preferences"))

    def _new_api(self):
        """qB 5.x dropped pause/resume in favour of stop/start."""
        m = re.match(r"v?(\d+)\.(\d+)", self.version or "")
        if not m:
            return True
        return (int(m.group(1)), int(m.group(2))) >= (5, 0)


# ─── Motrix / aria2 ──────────────────────────────────────────────────────
# aria2 的 JSON-RPC 只有一套接口，桌面版（高级设置里的 RPC 密钥）用
# http://host:16800/jsonrpc；Server 版是另一套协议，见下面「Motrix Server」一节。
# 它没有 qB 那种「任务哈希」概念，gid 就是任务标识，所以下面的 key 一律是 gid。

ARIA_KEYS = ["gid", "status", "totalLength", "completedLength", "downloadSpeed",
             "numSeeders", "dir", "files", "bittorrent"]

ARIA_STATE = {
    "active": "downloading",
    "waiting": "queuedDL",
    "paused": "pausedDL",
    "error": "error",
    "complete": "uploading",
    "removed": "removed",
}


class Aria2Error(RuntimeError):
    pass


def _aria_ranges(nums):
    """[1,2,3,5] -> '1-3,5'（aria2 的 select-file 语法）"""
    nums = sorted(set(int(n) for n in nums))
    out, start, prev = [], None, None
    for n in nums:
        if start is None:
            start = prev = n
        elif n == prev + 1:
            prev = n
        else:
            out.append(str(start) if start == prev else f"{start}-{prev}")
            start = prev = n
    if start is not None:
        out.append(str(start) if start == prev else f"{start}-{prev}")
    return ",".join(out)


class Aria2:
    def __init__(self, cfg):
        base = downloader_url(cfg).rstrip("/")
        self.base = base
        self.url = base if base.endswith("/jsonrpc") else base + "/jsonrpc"
        self.secret = downloader_key(cfg)
        self.version = ""
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _call(self, method, params=None):
        if not self.base:
            raise Aria2Error("Motrix URL is empty")
        payload = {"jsonrpc": "2.0", "id": "sb", "method": method,
                   "params": ([f"token:{self.secret}"] if self.secret else []) + list(params or [])}
        req = urllib.request.Request(self.url, data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=30) as r:
                data = json.loads(r.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            # aria2 用 400 回非法的 token，正文里才有真正的原因
            body = ""
            try:
                body = e.read().decode("utf-8", "replace")
            except Exception:
                pass
            msg = ""
            try:
                msg = str(((json.loads(body) or {}).get("error") or {}).get("message") or "")
            except Exception:
                pass
            raise Aria2Error(msg or f"RPC HTTP {e.code}")
        except Exception as e:
            raise Aria2Error(_safe_text(str(e))[:140])
        if data.get("error"):
            raise Aria2Error(str((data["error"] or {}).get("message") or data["error"])[:160])
        return data.get("result")

    def login(self):
        v = self._call("aria2.getVersion") or {}
        self.version = str(v.get("version") or "")
        return "aria2 " + self.version

    # -- 任务 --
    def add_torrent(self, raw_bytes, name, savepath, category, tags, stopped=True,
                    selected=None):
        opts = {"pause": "true" if stopped else "false"}
        if savepath:
            opts["dir"] = savepath
        if selected:
            # aria2 selects at add time and wants 1-based indexes.
            opts["select-file"] = _aria_ranges([i + 1 for i in selected])
        gid = self._call("aria2.addTorrent",
                         [base64.b64encode(raw_bytes).decode(), [], opts])
        return str(gid)

    def add_magnet(self, magnet, savepath, tags, stopped=True,
                   category=DEFAULT_CATEGORY):
        opts = {"pause": "false"}
        if savepath:
            opts["dir"] = savepath
        gid = self._call("aria2.addUri", [[magnet], opts])
        return str(gid)

    def _status(self, gid):
        return self._call("aria2.tellStatus", [gid, ARIA_KEYS]) or {}

    def info(self, keys=None):
        out = []
        for gid in (keys or []):
            try:
                out.append(self._row(self._status(gid)))
            except Aria2Error:
                continue          # 任务被删了 / gid 失效，交给上层当 missing
        return out

    def _row(self, t):
        gid = str(t.get("gid") or "")
        bt = t.get("bittorrent") or {}
        name = (bt.get("info") or {}).get("name") or ""
        files = t.get("files") or []
        if not name and files:
            name = posixpath.basename((files[0].get("path") or "").replace("\\", "/"))
        # 暂停中的任务 totalLength 常是 0，文件清单里却有长度
        total = int(t.get("totalLength") or 0) or sum(int(f.get("length") or 0) for f in files)
        done = int(t.get("completedLength") or 0)
        speed = int(t.get("downloadSpeed") or 0)
        status = str(t.get("status") or "")
        return {
            # key 就是 gid：aria2 没有 qB 那种「以 infohash 当句柄」的概念
            "hash": gid,
            "name": _safe_text(name),
            "state": ARIA_STATE.get(status, status),
            "progress": (done / total) if total else 0,
            "size": total,
            "downloaded": done,
            "dlspeed": speed,
            "eta": int((total - done) / speed) if speed and total > done else 0,
            # aria2 只报「当前连上的做种数」，没有群里的总量
            "num_complete": int(t.get("numSeeders") or 0),
            "save_path": t.get("dir") or "",
        }

    def files(self, h):
        t = self._status(h)
        base = (t.get("dir") or "").replace("\\", "/").rstrip("/")
        out = []
        for f in (t.get("files") or []):
            p = (f.get("path") or "").replace("\\", "/")
            rel = p[len(base) + 1:] if base and p.startswith(base + "/") else posixpath.basename(p)
            out.append({
                "index": int(f.get("index") or 0) - 1,     # 对齐 qB 的 0 基
                "name": rel,
                "size": int(f.get("length") or 0),
                "priority": 1 if str(f.get("selected")) == "true" else 0,
            })
        return out

    @staticmethod
    def _gids(h):
        if isinstance(h, str):
            return [x for x in h.split("|") if x]
        return [x for x in h if x]

    def start(self, h):
        for gid in self._gids(h):
            self._call("aria2.unpause", [gid])

    def stop(self, h):
        for gid in self._gids(h):
            self._call("aria2.pause", [gid])

    def force_start(self, h):
        # aria2 没有「强制重试」这个概念：取消暂停就是它能做的最接近的事
        self.start(h)

    def delete(self, h, delete_files=False):
        for gid in self._gids(h):
            if not gid:
                continue
            try:
                self._call("aria2.forceRemove" if delete_files else "aria2.remove", [gid])
            except Aria2Error:
                pass
            try:
                self._call("aria2.removeDownloadResult", [gid])
            except Aria2Error:
                pass

    def properties(self, h):
        return {"save_path": self._status(h).get("dir") or ""}

    def prefs(self):
        """aria2 没有独立临时目录：半成品直接写在 dir 里，.aria2 控制文件跟着。"""
        return {"temp_path_enabled": False}


# ─── Motrix Server (NAS / Web build) ──────────────────────────────────────
# 桌面版与 Server 版是两套协议，按探测结果分流，用户只填「地址 + 密钥」：
#   桌面版  POST {base}/jsonrpc              params 里带 token:<rpc-secret>
#   Server  POST {base}/rpc/<kind>/<name>    Authorization: Basic <operator-token>
# Server 版按 2.4 的 Web API 走：种子直接以 base64 建任务（torrent-base64），
# 选片在建任务时用 selectedFiles 一次提交，任务句柄是 taskId(UUID)。
# 探测各问一次，不做重试：地址填错是配置问题。

class MotrixWebError(Aria2Error):
    pass


def motrix_auth(key):
    """Server takes an empty-username Basic credential.

    It is also the only workable form for tokens with spaces or non-ASCII
    characters: HTTP headers are latin-1, so such a token cannot be a Bearer.
    """
    return "Basic " + base64.b64encode((":" + key).encode("utf-8")).decode()


def motrix_probe(base, key):
    """返回 ('aria2'|'web', version)。先问 Web：Server 的原始 aria2 RPC 是
    可选开启的（MOTRIX_ARIA2_RPC_LISTEN_ALL），先问 /jsonrpc 会把 Server
    判成桌面版，之后 query:listTasks 根本看不到这个任务。"""
    if not base:
        return "", ""
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        req = urllib.request.Request(base + "/rpc/auth/status",
                                     headers={"Authorization": motrix_auth(key)})
        with op.open(req, timeout=10) as r:
            obj = json.loads(r.read().decode("utf-8", "replace"))
            if obj.get("authed"):
                return "web", ""
    except Exception:
        pass
    payload = {"jsonrpc": "2.0", "id": "sb", "method": "aria2.getVersion",
               "params": (["token:" + key] if key else [])}
    try:
        req = urllib.request.Request(base + "/jsonrpc", data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json"})
        with op.open(req, timeout=10) as r:
            obj = json.loads(r.read().decode("utf-8", "replace"))
            v = (obj.get("result") or {}).get("version")
            if v:
                return "aria2", str(v)
    except Exception:
        pass
    return "", ""


WEB_STATE = {
    "fetching_metadata": "metaDL",
    "metadata_ready": "metaDL",
    "queued": "queuedDL",
    "downloading": "downloading",
    "active": "downloading",
    "paused": "pausedDL",
    # Server 2.4 renames/re-seeds after the last byte arrives while progress is
    # already 1. `moving` is in QB_BUSY_STATES, so import waits for the final
    # name instead of scanning a half-renamed file.
    "finalizing": "moving",
    "seeding": "uploading",
    "completed": "uploading",
    "complete": "uploading",
    "finished": "uploading",
    "error": "error",
}


class MotrixWeb:
    """Motrix 2 Server 版（NAS / Web UI）的下载器适配。"""

    def __init__(self, cfg):
        self.base = downloader_url(cfg).rstrip("/")
        self.key = downloader_key(cfg)
        self.save_dir = ""
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _call(self, name, args=None):
        if not self.base:
            raise MotrixWebError("Motrix URL is empty")
        if name == "auth:status":
            url, payload, method = self.base + "/rpc/auth/status", None, "GET"
        else:
            kind = name.split(":", 1)[0]
            url = f"{self.base}/rpc/{kind}/{name}"
            payload, method = {"args": args if args is not None else [{}]}, "POST"
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(
            url, data=data, method=method,
            headers={"Authorization": motrix_auth(self.key),
                     "Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=30) as r:
                body = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            if e.code == 413:
                raise MotrixWebError("torrent exceeds the Server request body limit")
            if e.code == 429:
                raise MotrixWebError("Server is busy with large torrent requests; retry later")
            if e.code == 401:
                raise MotrixWebError("Motrix Web auth failed; check the login key")
            try:
                err = (json.loads(body) or {}).get("error")
            except ValueError:
                err = body[:160]
            raise MotrixWebError(str(err)[:200] if err else f"HTTP {e.code}")
        except Exception as e:
            raise MotrixWebError(_safe_text(str(e))[:140])
        try:
            obj = json.loads(body)
        except ValueError:
            raise MotrixWebError("bad reply: " + body[:120])
        if isinstance(obj, dict) and obj.get("error"):
            raise MotrixWebError(str(obj["error"])[:200])
        return obj

    def _health(self):
        """Unauthenticated readiness probe: tells 'not running' from 'bad key'."""
        try:
            with self.opener.open(self.base + "/healthz", timeout=5) as r:
                return json.loads(r.read().decode("utf-8", "replace")) or {}
        except Exception:
            return {}

    def login(self):
        try:
            status = self._call("auth:status") or {}
        except MotrixWebError:
            health = self._health()
            if health and not health.get("ok"):
                raise MotrixWebError("Motrix Server is not ready (engine: %s)"
                                     % ((health.get("engine") or {}).get("state") or "unknown"))
            raise
        if not status.get("authed"):
            raise MotrixWebError("Motrix Web auth failed; check the login key")
        cfg = self._call("query:getSettings") or {}
        self.save_dir = ((cfg.get("app") or {}).get("defaultSaveDir") or "").strip()
        return "server"

    @staticmethod
    def _gids(h):
        if isinstance(h, str):
            return [x for x in h.split("|") if x]
        return [x for x in h if x]

    @staticmethod
    def _task_id(r):
        """created / reused / rechecked all mean the task exists now.

        Server 2.4 dedupes by info hash: the same magnet added again comes back
        as `reused` (or `rechecked` after a terminal task) with the same
        taskId, and a different file selection for the same hash comes back as
        a successful `conflict` payload rather than an error.
        """
        outcome = str((r or {}).get("outcome") or "")
        if outcome in ("created", "reused", "rechecked"):
            tid = str((r or {}).get("taskId") or "")
            if tid:
                return tid
            raise MotrixWebError("createTask: no taskId")
        if outcome == "conflict":
            c = (r or {}).get("conflict") or {}
            name = str(c.get("existingTaskName") or "").strip()
            raise MotrixWebError(
                "Torrent already used by an existing task (%s)%s"
                % (c.get("reason") or "conflict", (": " + name) if name else ""))
        raise MotrixWebError("createTask: " + json.dumps(r)[:160])

    def add_magnet(self, magnet, savepath, tags, stopped=True,
                   category=DEFAULT_CATEGORY):
        task = {"type": "bt", "payload": {"kind": "magnet", "uri": magnet},
                "saveDir": savepath or self.save_dir or "/downloads"}
        return self._task_id(self._call("command:createTask", [task]) or {})

    def add_torrent(self, raw_bytes, name, savepath, category, tags, stopped=True,
                    selected=None):
        """Server 2.4 takes the torrent itself; selection is made at creation.

        `selectedFiles` is mandatory for a torrent payload, so an empty pick
        means "all files".
        """
        info = torrent_stats(raw_bytes)
        count = int(info.get("count") or 0)
        if not count:
            raise MotrixWebError("torrent has no file list")
        pick = [i for i in (selected or []) if 0 <= i < count] or list(range(count))
        task = {
            "type": "bt",
            "payload": {"kind": "torrent-base64",
                        "base64": base64.b64encode(raw_bytes).decode()},
            "selectedFiles": pick,
            "saveDir": savepath or self.save_dir or "/downloads",
        }
        if info.get("name"):
            task["displayName"] = info["name"]
        return self._task_id(self._call("command:createTask", [task]) or {})

    def _tasks(self):
        r = self._call("query:listTasks", [{}])
        # A task removed from the Web UI keeps its row for a while; treating it
        # as gone lets the scene fall back to `missing` and pick again.
        return [t for t in (r if isinstance(r, list) else [])
                if str(t.get("status") or "") != "removed"]

    def _task(self, tid):
        for t in self._tasks():
            if str(t.get("id") or "").lower() == tid.lower():
                return t
        return {}

    def _row(self, t):
        total = int(t.get("totalBytes") or 0) or int(t.get("sizeWhenDone") or 0)
        done = int(t.get("downloadedBytes") or 0)
        speed = int(t.get("downloadSpeed") or 0)
        bt = t.get("bt") or {}
        status = str(t.get("status") or "")
        name = _safe_text(t.get("filename") or t.get("name") or "")
        # before metadata arrives the Server labels the row "[METADATA] magnet:..."
        if name.startswith("[METADATA]"):
            name = name[len("[METADATA]"):].strip()
        return {
            "hash": str(t.get("id") or ""),
            "name": name,
            "state": WEB_STATE.get(status, status),
            "progress": (done / total) if total else 0,
            "size": total,
            "downloaded": done,
            "dlspeed": speed,
            "eta": int(t.get("etaSeconds") or 0),
            "num_complete": int(bt.get("seeds") or bt.get("seedsInSwarm") or 0),
            "save_path": t.get("saveDir") or t.get("finalPath") or "",
        }

    def info(self, keys=None):
        by_id = {str(t.get("id") or "").lower(): t for t in self._tasks()}
        out = []
        for h in (keys or []):
            t = by_id.get(str(h).lower())
            if t:
                out.append(self._row(t))
        return out

    def files(self, h):
        tid = str(h)
        base = (self._task(tid).get("saveDir") or "").replace("\\", "/").rstrip("/")
        r = self._call("query:getTaskFiles", [tid])
        out = []
        for f in (r if isinstance(r, list) else []):
            p = (f.get("path") or "").replace("\\", "/")
            if base and p.startswith(base + "/"):
                p = p[len(base) + 1:]
            out.append({
                "index": int(f.get("index") or 0),   # Server 版是 0 基
                "name": p.lstrip("/") or posixpath.basename(p),
                "size": int(f.get("size") or 0),
                "priority": 1 if f.get("selected") else 0,
            })
        return out

    def start(self, h):
        for tid in self._gids(h):
            self._call("command:resumeTask", [tid])

    def stop(self, h):
        for tid in self._gids(h):
            self._call("command:pauseTask", [tid])

    def force_start(self, h):
        # Motrix 只有恢复，没有独立的重试语义
        self.start(h)

    def delete(self, h, delete_files=False):
        for tid in self._gids(h):
            self._call("command:removeTask",
                       [{"taskId": tid, "deleteWithFiles": bool(delete_files)}])

    def properties(self, h):
        return {"save_path": self._task(str(h)).get("saveDir") or ""}

    def prefs(self):
        return {"temp_path_enabled": False}


# ─── Whisparr v3 ─────────────────────────────────────────────────────────
# v3 (Eros) knows scenes by their StashDB id and runs its own search, release
# choice and download client. We only add the scene, poll it and scan the file
# Whisparr imported. javstash ids cannot be matched by Whisparr.

class WhisparrError(RuntimeError):
    pass


class Whisparr:
    def __init__(self, cfg, profile=""):
        base, key = whisparr_cfg(cfg)
        self.base, self.key = base, key
        self.cfg = cfg
        self.profile = str(profile or "").strip()
        self.version = ""
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _call(self, method, path, params=None, body=None, timeout=25):
        if not self.base or not self.key:
            raise WhisparrError("Whisparr URL / API key not set")
        url = self.base + "/api/v3/" + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            "X-Api-Key": self.key, "Content-Type": "application/json",
            "Accept": "application/json"})
        try:
            with self.opener.open(req, timeout=timeout) as r:
                text = r.read().decode("utf-8", "replace").strip()
        except urllib.error.HTTPError as e:
            raw = ""
            try:
                raw = e.read().decode("utf-8", "replace")
            except Exception:
                pass
            raise WhisparrError(self._err(e.code, raw))
        except Exception as e:
            raise WhisparrError(_safe_text(str(e))[:140])
        if not text:
            return None
        try:
            return json.loads(text)
        except ValueError:
            raise WhisparrError("Whisparr returned non-JSON (wrong URL?)")

    @staticmethod
    def _err(status, body):
        if status in (401, 403):
            return "Whisparr rejected the API key"
        detail = ""
        try:
            parsed = json.loads(body)
            if isinstance(parsed, list):
                detail = "; ".join(str((x or {}).get("errorMessage") or "")
                                   for x in parsed[:3] if isinstance(x, dict))
            elif isinstance(parsed, dict):
                detail = str(parsed.get("message") or "")
        except Exception:
            pass
        return "Whisparr HTTP %d: %s" % (status, detail or (body or "")[:120])

    def login(self):
        st = self._call("GET", "system/status") or {}
        self.version = str(st.get("version") or "")
        # v2 is ThePornDB / Sonarr-based and uses a different scene id space.
        if self.version and not re.match(r"^v?3\.", self.version):
            raise WhisparrError("Whisparr v3 (Eros) required, got " + self.version)
        return "Whisparr v" + (self.version or "3")

    def roots(self):
        return [str(x.get("path") or "") for x in
                (self._call("GET", "rootfolder") or []) if isinstance(x, dict) and x.get("path")]

    def profiles(self):
        out = [{"id": int(p["id"]), "name": str(p.get("name") or "")}
               for p in (self._call("GET", "qualityprofile") or [])
               if isinstance(p, dict) and p.get("id") is not None]
        return sorted(out, key=lambda p: p["id"])

    def indexers(self):
        return [str(x.get("name") or "") for x in
                (self._call("GET", "indexer") or [])
                if isinstance(x, dict) and x.get("enable") is not False]

    def find(self, stash_id):
        d = self._call("GET", "movie",
                       {"stashId": urllib.parse.quote(stash_id, safe="")})
        if isinstance(d, list):
            d = d[0] if d else None
        return d if isinstance(d, dict) and d.get("id") else None

    def movies(self):
        """One round trip; keyed by the StashDB id we added the scene with."""
        out = {}
        for m in (self._call("GET", "movie", timeout=40) or []):
            if not isinstance(m, dict):
                continue
            for k in (m.get("stashId"), m.get("foreignId")):
                if k:
                    out[str(k).lower()] = m
        return out

    def queue_map(self):
        d = self._call("GET", "queue", {"pageSize": 1000,
                       "includeMovie": "false", "includeUnknownMovieItems": "true"}) or {}
        recs = d.get("records") if isinstance(d, dict) else d
        out = {}
        for r in recs or []:
            if isinstance(r, dict) and r.get("movieId"):
                out[int(r["movieId"])] = r
        return out

    def add_scene(self, stash_id, title="", year=""):
        have = self.find(stash_id)
        if have:
            return have
        roots = self.roots()
        if not roots:
            raise WhisparrError("Whisparr has no root folder")
        profiles = self.profiles()
        if not profiles:
            raise WhisparrError("Whisparr has no quality profile")
        # 质量档案：设置里填了 id 或名字就用它；匹配不上（档案被删/改名）才按老规矩
        # 退到 Any、再退到 id 最小的那个，不因为一次改名整条链路失败
        want = self.profile
        profile = None
        if want:
            profile = (next((p for p in profiles if str(p["id"]) == want), None) or
                       next((p for p in profiles
                             if str(p.get("name") or "").lower() == want.lower()), None))
        if not profile:
            profile = next((p for p in profiles if p["name"].lower() == "any"), profiles[0])
        payload = {
            "title": title or stash_id,
            "stashId": stash_id, "foreignId": stash_id,
            "monitored": True,
            "qualityProfileId": profile["id"],
            "rootFolderPath": roots[0],
            "addOptions": {"searchForMovie": True},
        }
        if year:
            try:
                payload["year"] = int(str(year)[:4])
            except (TypeError, ValueError):
                pass
        d = self._call("POST", "movie", body=payload)
        if not isinstance(d, dict) or not d.get("id"):
            raise WhisparrError("Whisparr did not return the added movie")
        return d

    def remove(self, movie_id):
        self._call("DELETE", "movie/%d" % int(movie_id),
                   {"deleteFiles": "false", "addImportListExclusion": "false"})


def pipeline_kind(cfg):
    """self: search + push ourselves. whisparr: hand the scene to Whisparr."""
    p = _settings_str(cfg, "pipeline").lower()
    return "whisparr" if p in ("whisparr", "w", "arr", "v3") else "self"


def whisparr_cfg(cfg):
    return (_settings_str(cfg, "whisparrUrl").rstrip("/"),
            _settings_str(cfg, "whisparrApiKey"))


def whisparr_stash_id(rec):
    """Whisparr only knows StashDB scenes; javstash ids produce empty shells."""
    for x in (rec.get("stashIds") or []):
        ep = str(x.get("endpoint") or "").lower()
        xid = str(x.get("stash_id") or "").strip()
        if "stashdb.org" in ep and xid:
            return xid
    return ""


def whisparr_stash_path(cfg, W, path):
    """Translate a Whisparr-side file path into the path Stash can scan."""
    p = (path or "").replace("\\", "/")
    to = _settings_str(cfg, "whisparrStashRoot").replace("\\", "/").rstrip("/")
    if not to:
        return p
    # Whisparr reports its own root; map that prefix onto Stash's name for it.
    roots = W.roots()
    q = (roots[0] if roots else "").replace("\\", "/").rstrip("/")
    return map_path(p, q, to)


def downloader_kind(cfg):
    """Explicit pick made at config time; empty defaults to qBittorrent."""
    if _settings_str(cfg, "downloader").lower() in ("motrix", "aria2", "m"):
        return "motrix"
    return "qb"


def downloader_name(cfg):
    return "Motrix" if downloader_kind(cfg) == "motrix" else "qBittorrent"


def make_downloader(cfg):
    if downloader_kind(cfg) == "qb":
        return QB(cfg)
    kind, _ = motrix_probe(downloader_url(cfg), downloader_key(cfg))
    return MotrixWeb(cfg) if kind == "web" else Aria2(cfg)


# ─── 设置 ────────────────────────────────────────────────────────────────

def downloader_url(cfg):
    return _settings_str(cfg, "downloaderUrl").rstrip("/")


def downloader_key(cfg):
    """qB password / Motrix desktop RPC secret / Motrix Server login key."""
    return _settings_str(cfg, "downloaderKey")


def _is_api_key(v):
    """qB 5.2+ API keys start with qbt_; the password field carries both."""
    return str(v or "").strip().lower().startswith("qbt_")


def _settings_str(cfg, key, default=""):
    v = cfg.get(key)
    if v is None:
        return default
    return str(v).strip()


def _truthy(v, default=False):
    if v is None or v == "":
        return default
    return str(v).strip().lower() in ("1", "true", "yes", "on")


def _clamp_int(v, default, low, high):
    """表单里传上来的数字：解析不了就用默认，越界钳回边界。"""
    try:
        n = int(float(v))
    except (TypeError, ValueError):
        n = int(default)
    return max(low, min(high, n))


def net_timeout(cfg, default=120):
    try:
        v = int(_settings_str(cfg, "netTimeout") or default)
    except ValueError:
        v = default
    return max(10, min(600, v))


def _as_bool(v):
    if isinstance(v, bool):
        return v
    return str(v or "").strip().lower() in ("1", "true", "on", "yes")


def push_tags(value):
    """Tags to slap on every pushed torrent. qB joins them with commas; the
    downloader keeps those labels, so this is the one place to group pushes.
    Accepts the list stored in settings.json or a raw "a, b" string."""
    raw = ", ".join(str(x) for x in value) if isinstance(value, (list, tuple)) else str(value or "")
    out, seen = [], set()
    for part in raw.replace("\uff0c", ",").split(","):
        t = part.strip()
        # 原样去重：qB 把 4K 和 4k 当成两个标签，折叠大小写会吃掉一个
        if t and t not in seen:
            seen.add(t)
            out.append(t)
    return out


def _drop_tag(qb, sid):
    """Best-effort: only the qB adapter has tags; aria2 has none."""
    fn = getattr(qb, "drop_tag", None)
    if not fn:
        return
    try:
        fn(f"sb:{sid}")
    except Exception:
        pass


def settings_view(cfg, local=None):
    local = local or {"whisparrProfile": "", "pushTags": [], "pushCategory": DEFAULT_CATEGORY}
    return {
        "pipeline": pipeline_kind(cfg),
        "indexer": indexer_kind(cfg),
        "indexerUrl": indexer_url(cfg),
        "indexerApiKey": _settings_str(cfg, "indexerApiKey"),
        "downloader": downloader_kind(cfg),
        "downloaderUrl": downloader_url(cfg),
        "downloaderUsername": _settings_str(cfg, "downloaderUsername"),
        "downloaderKey": downloader_key(cfg),
        "whisparrUrl": whisparr_cfg(cfg)[0],
        "whisparrStashRoot": _settings_str(cfg, "whisparrStashRoot"),
        "whisparrProfile": local.get("whisparrProfile") or "",
        "pushTags": ", ".join(local.get("pushTags") or []),
        "pushCategory": local.get("pushCategory") or DEFAULT_CATEGORY,
        "pushTagsOn": bool(local.get("pushTagsOn")),
        "savePath": _settings_str(cfg, "savePath"),
        "stashPath": _settings_str(cfg, "stashPath"),
    }


# ─── 路径工具 ────────────────────────────────────────────────────────────

def map_path(path, qb_base, stash_base):
    """Translate a qB-side path into the Stash-side path."""
    p = (path or "").replace("\\", "/")
    q = (qb_base or "").replace("\\", "/").rstrip("/")
    if not q or not stash_base:
        return p
    if p == q:
        return stash_base
    if p.startswith(q + "/"):
        return posixpath.join(stash_base.replace("\\", "/"), p[len(q) + 1:])
    return p


def local_path(p):
    return p.replace("/", os.sep) if os.sep == "\\" else p


def stash_norm(p):
    """A path in the one form we hand to Stash and compare with.

    Stash stores one concrete string per file: Windows keeps backslashes, a
    Linux container keeps forward ones, and a trailing slash or a doubled
    separator is not preserved. Comparing our own spelling against what it
    stored is how "still missing after scan" happened while the file was
    already in the library, so every path that goes out is normalised here.
    """
    s = (p or "").strip().replace("\\", "/")
    if not s:
        return ""
    s = posixpath.normpath(s)
    if len(s) > 1 and not s.endswith("/"):
        s = s.rstrip("/") or "/"
    return s


def _cmp_path(p):
    """normcase 会把 Windows 的分隔符变成反斜杠，比较前统一回正斜杠，
    否则根路径拼前缀时又踩一次分隔符。"""
    return os.path.normcase(stash_norm(p)).replace("\\", "/")


def same_path(a, b):
    """True when two spellings point at the same file or folder.

    normcase folds case and separators on Windows and is a no-op on Linux,
    which is exactly the difference both hosts need.
    """
    na, nb = _cmp_path(a), _cmp_path(b)
    return bool(na) and na == nb


def under_path(child, root):
    """True when child sits inside root (or is root), separator-agnostic."""
    c, r = _cmp_path(child), _cmp_path(root)
    if not c or not r:
        return False
    return c == r or c.startswith(r.rstrip("/") + "/")


def rel_url(u):
    """Stash builds absolute media URLs from its own host setting, so a page
    opened from a LAN address would ask 127.0.0.1 for the cover and get
    nothing. Keep the path, drop the origin."""
    if not u:
        return ""
    p = urllib.parse.urlparse(u)
    if p.netloc and p.path.startswith("/"):
        return p.path + ("?" + p.query if p.query else "")
    return u


def human_size(n):
    try:
        n = float(n)
    except Exception:
        return "-"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.1f}{unit}" if unit != "B" else f"{int(n)}B"
        n /= 1024


def in_stash_lib(ctx, path):
    """Return the matched library path, or None."""
    try:
        data = ctx.gql("query{configuration{general{stashes{path}}}}")
        stashes = ((data.get("configuration") or {}).get("general") or {}).get("stashes") or []
    except Exception:
        return None
    # same_path/under_path 已按宿主平台归一大小写与分隔符：Windows 不区分，
    # Linux 容器保持区分大小写
    for s in stashes:
        root = s.get("path") or ""
        if root and under_path(path, root):
            return root
    return None


def download_paths(cfg):
    """Effective paths shared by push/import/self-check: empty savePath means
    /downloads, empty stashPath follows savePath."""
    sp = _settings_str(cfg, "savePath") or "/downloads"
    dl = _settings_str(cfg, "stashPath") or sp
    return sp, dl


def stash_roots_info(ctx):
    """Return (roots, known); known=False means the Stash GraphQL query failed."""
    try:
        data = ctx.gql("query{configuration{general{stashes{path}}}}")
        stashes = ((data.get("configuration") or {}).get("general") or {}).get("stashes") or []
        return [s.get("path") for s in stashes if s.get("path")], True
    except Exception:
        return [], False


def stash_roots(ctx):
    return stash_roots_info(ctx)[0]


# ─── 索引器：Jackett / Prowlarr ───────────────────────────────────────────
# 配置阶段二选一，URL 与密钥共用一套字段。

def indexer_url(cfg):
    return _settings_str(cfg, "indexerUrl").rstrip("/")


def indexer_kind(cfg):
    k = _settings_str(cfg, "indexer").lower()
    if k in ("prowlarr", "p"):
        return "prowlarr"
    if k in ("jackett", "j", "torznab"):
        return "jackett"
    return ""


def indexer_mode(cfg):
    base = indexer_url(cfg)
    if not base:
        return "none"
    if indexer_kind(cfg) == "prowlarr":
        return "prowlarr"
    if base.endswith("/api") or "/results/torznab" in base:
        return "torznab"
    return "jackett"


def torznab_url(cfg):
    base = indexer_url(cfg)
    if not base or indexer_mode(cfg) == "prowlarr":
        return ""
    if "/results/torznab" in base or base.endswith("/api"):
        return base
    return base + "/api/v2.0/indexers/all/results/torznab/api"


def prowlarr_api_url(cfg, path):
    """把用户填的地址收成 Prowlarr 的 API 根，再拼上具体路径。"""
    base = indexer_url(cfg)
    for marker in ("/api/v1/search", "/api/v1"):
        i = base.find(marker)
        if i >= 0:
            base = base[:i]
            break
    return base.rstrip("/") + "/api/v1" + path


def _prowlarr_flags(it):
    """indexerFlags 里出现 freeleech 才算免费；没列就等于没这信息。"""
    flags = [str(f).lower() for f in (it.get("indexerFlags") or [])]
    return True if "freeleech" in flags else None


def prowlarr_search(cfg, query, timeout=60):
    key = _settings_str(cfg, "indexerApiKey")
    if not indexer_url(cfg):
        raise RuntimeError("Indexer URL is empty")
    qs = urllib.parse.urlencode({"query": query, "type": "search",
                                 "categories": ADULT_CATEGORY, "apikey": key})
    req = urllib.request.Request(prowlarr_api_url(cfg, "/search") + "?" + qs,
                                 headers={"User-Agent": f"{PLUGIN_ID}/{PLUGIN_VERSION}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    data = json.loads(raw.decode("utf-8", "replace"))
    if isinstance(data, dict):            # 老版本包了一层
        data = data.get("releases") or data.get("results") or []
    out = []
    for it in data:
        if not isinstance(it, dict):
            continue
        title = _safe_text(it.get("title") or "")
        magnet = _safe_text(it.get("magnetUrl") or "")
        link = it.get("downloadUrl") or ""
        # Prowlarr 3 对「只有磁力」的索引器（Knaben、TorrentDownload…）会把
        # 自己的下载代理地址塞进 magnetUrl，同时把 downloadUrl 留空。那不是
        # 磁力链，当磁力交给 qB 只会得到 "magnet has no infohash"。
        if magnet and not is_magnet(magnet):
            if magnet.lower().startswith(("http://", "https://")) and not link:
                link = magnet
            magnet = ""
        # Prowlarr 3 另给了顶层 infoHash，比从链接里抠更可靠
        infohash = (it.get("infoHash") or "").lower() or magnet_hash(magnet)
        # Prowlarr 自己生成的下载地址一般已带 apikey，没带的补一个
        if link and "apikey=" not in link.lower():
            link += ("&" if "?" in link else "?") + "apikey=" + urllib.parse.quote(key)
        res = it.get("resolution")
        if isinstance(res, (int, float)) and res:
            res = f"{int(res)}p"
        out.append({
            "title": title,
            "size": int(it.get("size") or 0),
            "link": link,
            "magnet": magnet,
            "infohash": infohash,
            "seeders": int(it.get("seeders") or 0),
            "peers": int(it.get("leechers") or 0),
            "leechers": int(it.get("leechers") or 0),
            "indexer": _safe_text(it.get("indexer") or ""),
            "freeleech": _prowlarr_flags(it),
            "resolution": res or candidate_resolution(title),
            "publishDate": it.get("publishDate") or "",
        })
    return out


def indexer_search(cfg, query, timeout=60):
    if indexer_mode(cfg) == "prowlarr":
        return prowlarr_search(cfg, query, timeout)
    return torznab_search(cfg, query, timeout)


class IndexerError(RuntimeError):
    """索引器在 200 里回 <error>：请求成功、结果失败。带码和原因，让调用方
    能把它和「搜索到 0 条」分开 —— 以前两者都是空列表，密钥错了也显示「没搜到」。"""

    def __init__(self, code, description):
        self.code = (code or "").strip()
        self.description = (description or "").strip()
        super().__init__(self.text(False))

    def text(self, zh):
        head = "索引器返回错误" if zh else "Indexer error"
        if self.code:
            head += ("（%s）" % self.code) if zh else (" (%s)" % self.code)
        if self.description:
            head += ("：" if zh else ": ") + self.description
        return head

    def localized(self, zh):
        self.args = (self.text(zh),)
        return self


def torznab_error(root):
    """Newznab 把失败写在 <error code=… description=…/> 里：整份文档就是它，
    少数源把它塞进 <channel>。命中返回 IndexerError，否则 None。"""
    tag = (root.tag or "").rsplit("}", 1)[-1].lower()
    node = root if tag == "error" else root.find("error")
    if node is None:
        ch = root.find("channel")
        if ch is not None:
            node = ch.find("error")
    if node is None:
        return None
    return IndexerError(node.get("code"), node.get("description") or node.text)


def torznab_search(cfg, query, timeout=60):
    url = torznab_url(cfg)
    key = _settings_str(cfg, "indexerApiKey")
    if not url:
        raise RuntimeError("Indexer URL is empty")
    full = (f"{url}?apikey={urllib.parse.quote(key)}&t=search"
            f"&cat={ADULT_CATEGORY}&q={urllib.parse.quote(query)}")
    req = urllib.request.Request(full, headers={"User-Agent": f"{PLUGIN_ID}/{PLUGIN_VERSION}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    root = ET.fromstring(raw)
    out = []
    for item in root.findall("./channel/item"):
        attrs = {}
        for a in item:
            tag = a.tag
            if tag.endswith("attr") or tag.endswith("jackettindexer"):
                attrs[a.get("name") or tag.split("}")[-1]] = a.get("value") or (a.text or "")
        title = item.findtext("title") or ""
        size = item.findtext("size") or "0"
        link = ""
        enc = item.find("enclosure")
        if enc is not None:
            link = enc.get("url") or ""
        if not link:
            link = item.findtext("link") or ""
        magnet = _safe_text(attrs.get("magneturl") or "")
        # Jackett 偶尔把磁力链直接放进 <link>/<enclosure>，那不是可下载的 URL
        if is_magnet(link):
            if not magnet:
                magnet = link
            link = ""
        if magnet and not is_magnet(magnet):
            magnet = ""
        infohash = (attrs.get("infohash") or "").lower() or magnet_hash(magnet)
        out.append({
            "title": _safe_text(title),
            "size": int(size or 0),
            "link": link,
            "magnet": magnet,
            "infohash": infohash,
            "seeders": int(attrs.get("seeders") or 0),
            "peers": int(attrs.get("peers") or 0),
            "leechers": int(attrs.get("peers") or 0),
            "indexer": attrs.get("jackettindexer") or attrs.get("indexer") or "",
            # None = indexer did not report it; a rules engine must not read
            # "no data" as "not freeleech".
            "freeleech": None if not attrs.get("downloadvolumefactor")
            else attrs.get("downloadvolumefactor") in ("0", "0.0"),
            "resolution": candidate_resolution(title),
            "publishDate": item.findtext("pubDate") or "",
        })
    # 有条目就是有条目（个别源会同时回几条结果和一条错误），一条都没有再判错误：
    # 真没搜到是空 <channel>，不是 <error>
    if not out:
        err = torznab_error(root)
        if err:
            raise err
    return out


class _MagnetRedirect(urllib.request.HTTPRedirectHandler):
    """跟着 http(s) 跳转走，只把 magnet 跳转拦下来交给调用方。
    索引器的下载地址经常 302 到别处（Prowlarr 的 /download 就常这样）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if (newurl or "").startswith("magnet:"):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_torrent(link, timeout=60):
    """Download a .torrent. Returns (bytes, None) or (None, magnet_url)."""
    if not link:
        return None, None
    if link.startswith("magnet:"):
        return None, link
    # Redirect handling only: the link comes from the indexer, so it follows the
    # same environment-proxy policy as the search request (no forced bypass).
    opener = urllib.request.build_opener(_MagnetRedirect)
    req = urllib.request.Request(link, headers={"User-Agent": f"{PLUGIN_ID}/{PLUGIN_VERSION}"})
    try:
        with opener.open(req, timeout=timeout) as r:
            data = r.read()
            return data, None
    except urllib.error.HTTPError as e:
        loc = e.headers.get("Location") or ""
        if e.code in (301, 302, 303, 307) and loc.startswith("magnet:"):
            return None, loc
        raise RuntimeError(f"torrent fetch HTTP {e.code}")


# ─── bencode ─────────────────────────────────────────────────────────────

def torrent_infohash(raw_bytes):
    """v1 infohash (sha1 of the info dict). Used to adopt a duplicate task."""
    try:
        data, i = raw_bytes, 0
        if data[i:i + 1] != b"d":
            return ""
        i += 1
        while data[i:i + 1] != b"e" and i < len(data):
            key, i = bdecode(data, i)
            start = i
            _, i = bdecode(data, i)
            if key == b"info":
                return hashlib.sha1(data[start:i]).hexdigest()
    except Exception:
        return ""
    return ""


def bdecode(data, i=0):
    c = data[i:i + 1]
    if c == b"d":
        i += 1
        out = {}
        while data[i:i + 1] != b"e":
            k, i = bdecode(data, i)
            v, i = bdecode(data, i)
            out[k] = v
        return out, i + 1
    if c == b"l":
        i += 1
        out = []
        while data[i:i + 1] != b"e":
            v, i = bdecode(data, i)
            out.append(v)
        return out, i + 1
    if c == b"i":
        j = data.index(b"e", i)
        return int(data[i + 1:j]), j + 1
    j = data.index(b":", i)
    n = int(data[i:j])
    return data[j + 1:j + 1 + n], j + 1 + n


def torrent_stats(raw):
    """File list and size breakdown of a .torrent. Single-file torrents have
    no 'files' key -- they are one implicit file named after info.name."""
    meta, _ = bdecode(raw)
    info = meta.get(b"info") or {}
    name = (info.get(b"name") or b"").decode("utf-8", "replace")
    files = info.get(b"files")
    if files:
        rows = [
            (("/".join(x.decode("utf-8", "replace") for x in f.get(b"path") or [])),
             int(f.get(b"length") or 0))
            for f in files
        ]
    else:
        length = int(info.get(b"length") or 0)
        rows = [(name, length)] if name else []
    total = sum(n for _, n in rows)
    videos = [(p, n) for p, n in rows if os.path.splitext(p.lower())[1] in VIDEO_EXT]
    video_bytes = sum(n for _, n in videos)
    largest = max((n for _, n in videos), default=0)
    return {
        "name": name,
        "files": [{"path": p, "size": n} for p, n in rows],
        "count": len(rows),
        "total": total,
        "video_count": len(videos),
        "video_bytes": video_bytes,
        "largest_video": largest,
        "video_share": round(video_bytes / total, 3) if total else 0.0,
    }


# ─── 规则 DSL ────────────────────────────────────────────────────────────
#
# One rule per line, all must pass. Three-valued: a rule that cannot be
# judged yet (magnet candidate, no file list until it is pushed) is "unknown",
# not "fail" -- otherwise every magnet would be silently dropped before it is
# ever pushed. Magnets whose only unknowns are file fields are then lifted to
# "pending" by `candidate_verdict()`: push first, check the list right after.

# 整包拉黑：命中即整条落选。默认只有两家常见的「带广告全家桶」——乐鱼系的体育
# 包，和第一会所（sis001）的片。词是纯词列表，匹配前两边都折叠，所以文件里写成
# 「乐 鱼 体 育」也照样命中。自己加词直接在设置页的「整包拉黑关键词」里填。
DEFAULT_BAN_LIST = ["乐鱼体育", "第一会所"]
DEFAULT_RULE_TEXT = """seeders >= 1
video_bytes >= 100M
largest_video_share >= 0.2
files !has /\\.(exe|scr|bat|lnk)$/i
anytext !has /%s/i""" % "|".join(DEFAULT_BAN_LIST)
# 1.2.4 的默认规则文本，用来认出「没编辑过」的存量配置。
_OLD_DEFAULT_RULE_TEXT = """seeders >= 1
video_bytes >= 100M
largest_video_share >= 0.2
files !has /\\.(exe|scr|bat|lnk)$/i"""

DEFAULT_FILE_SELECT = r"\.(mp4|mkv|wmv|ts|m2ts|avi|mov|m4v)$"
# Ad filtering belongs to file_min_share: real ads are 0.05-0.7% of the release,
# while domain tags like "489155.com@" sit on the main video itself.
DEFAULT_FILE_EXCLUDE = r"(^|/)samples?/"
DEFAULT_FILE_MIN_SHARE = 0.3

# Ranking preferences are user-editable, so they are literal word lists and
# never patterns: nobody should have to escape a bracket to add a tag, and a
# pasted list cannot turn into a regex that backtracks forever.
# 顺序就是优先级：同一个番号常常几版同时发（-UC / -LTX / -U / -C），加分按名次
# 递减，用户调顺序就等于调偏好。
DEFAULT_SUFFIX_LIST = ["UC", "LTX", "U", "C"]
# 站址文件要看「是谁家」。`最新地址` 这种通用词别家也写（实测非本家的包里出现
# `#第一会所sis001.com最新地址.jpg`），489155 那家的包固定带这两支广告片，所以
# 默认用它们；域名词不带，因为它同一颗种子里只出现在主视频名前缀上，判「像不像
# 这家发的」不如文件结构可靠。用户自己在设置页加 `489155.com` 也照样生效。
DEFAULT_ADFILE_LIST = ["最新位址獲取", "社區最新情報"]
PREF_TOKEN_MAX = 20
PREF_TOKEN_LEN = 40
PREF_SPLIT_RE = re.compile(r"[,，、;；|\s/]+")

# 空格既是分隔符、又是别人文件名里的排版（「最 新 位 址 獲 取」）。用户照着清单
# 把带空格的短语粘进词表时，按空格切会碎成一堆单字，`新` 这种词几乎命中一切。
# 连续的单个汉字重新拼回一个词：汉字单字本来也不适合当关键词。
_CJK_CHAR = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]")


def merge_cjk(tokens):
    """把「连着的单个汉字」合并成一个词，其余 token 原样保留。"""
    out, run = [], ""
    for t in tokens:
        if len(t) == 1 and _CJK_CHAR.match(t):
            run += t
            continue
        if run:
            out.append(run)
            run = ""
        out.append(t)
    if run:
        out.append(run)
    return out


def pref_tokens(v):
    """Turn a saved list or a typed string into clean tokens.

    Accepts a list or one string separated by commas, 、 ; | / or whitespace.
    Deduped case-insensitively, each token capped in length and the list capped
    in size, so one paste cannot make every later match crawl.
    """
    if isinstance(v, (list, tuple)):
        raw = [str(x) for x in v]
    else:
        raw = PREF_SPLIT_RE.split(str(v or ""))
    out, seen = [], set()
    for x in merge_cjk([str(t).strip() for t in raw]):
        s = x[:PREF_TOKEN_LEN]
        if not s:
            continue
        k = s.lower()
        if k in seen:
            continue
        seen.add(k)
        out.append(s)
        if len(out) >= PREF_TOKEN_MAX:
            break
    return out


# 水印/站址文件常写成「最 新 位 址 獲 取：489155.com 收藏不迷路.txt」——字间空格、
# 中间夹标点，裸子串一条都命中不了（实测 `最新地址` 对这批文件名 0 命中）。
# 比较前把两边都折叠成「去空白去标点、小写」的串。繁简不转换：用户是照着清单里
# 的名字填，繁简真对不上就两写都填进来。只折叠纯词列表，规则里写了正则元字符的
# 仍然按原样交给正则引擎。
_FOLD_PUNCT = re.compile(
    r"[\s\-_.,，。、·・|:：;；!！?？'\"“”‘’()（）\[\]【】{}<>《》/@#+*&^%$~`]+")


def fold_text(s):
    """折叠成可比的形态：去空白与标点、小写。繁简原样保留。"""
    return _FOLD_PUNCT.sub("", str(s or "")).lower()


_REGEX_META = set("\\^$.*+?[]{}()|")
# 只有这些字符跟在反斜杠后面才算「转义成字面量」；`\d`、`\w` 这类是正则语义。
_LITERAL_ESC = set(".*+?^$()[]{}|\\/")


def _literal_word(tok):
    """词 -> 字面量（去掉转义用的反斜杠）；需要当正则时返回 None。

    设置页生成词表时会把 `.` `(` 这些字符转义（`sis001\\.com`），以前的判断是
    「整行出现反斜杠就退回正则」，于是一个域名词就把整条规则的折叠关掉了，
    同一行里的中文词连「乐 鱼 体 育」都匹配不上。现在逐词判断：转义过的元字符
    还原成字面量，未转义的元字符（用户真的在写正则）才放弃折叠。
    """
    out, i = [], 0
    while i < len(tok):
        c = tok[i]
        if c == "\\":
            nxt = tok[i + 1:i + 2]
            if not nxt or nxt not in _LITERAL_ESC:
                return None
            out.append(nxt)
            i += 2
            continue
        if c in _REGEX_META:
            return None
        out.append(c)
        i += 1
    return "".join(out)


def plain_words(raw):
    """`/乐鱼|第一会所/i` 这种纯词列表 -> ['乐鱼', '第一会所']；带正则的 -> None。

    返回非 None 表示这条规则可以按折叠文本比：词表本身也要一起折叠，否则
    `乐 鱼` 与 `乐鱼` 各认一半。
    """
    body = str(raw or "").strip()
    if body.startswith("/") and body.rfind("/") > 0:
        body = body[1:body.rfind("/")]
    words = []
    for tok in re.split(r"[|,，、\s]+", body):
        if not tok:
            continue
        lit = _literal_word(tok)
        if lit is None:
            return None
        if lit:
            words.append(lit)
    return merge_cjk(words) or None


NUM_FIELDS = {"size", "seeders", "leechers", "filecount", "video_bytes",
              "largest_video", "largest_video_share"}
# `anytext` is the torrent title plus every file name inside it: a blacklist
# word like 乐鱼 usually sits in one file, not in the title, and the whole
# release has to go -- that is a release-level rule, not a file selection.
TEXT_FIELDS = {"title", "indexer", "resolution", "video_name", "files", "anytext",
               "format"}
CONTENT_FIELDS = {"files", "filecount", "video_bytes", "largest_video",
                  "largest_video_share", "video_name"}
ALL_FIELDS = NUM_FIELDS | TEXT_FIELDS | {"freeleech"}

_SIZE_UNITS = {"K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4, "P": 1024 ** 5}
_RES_KEYS = (
    ("4320p", (r"4320p(?![a-z])", r"8k(?![0-9])")),
    ("2160p", (r"2160p(?![a-z])", r"4k(?![0-9])", r"uhd(?![a-z0-9])")),
    ("1080p", (r"1080p(?![a-z])", r"fhd(?![a-z0-9])")),
    ("720p", (r"720p(?![a-z])",)),
    ("480p", (r"480p(?![a-z])",)),
)
_RES_RANK = {"4320p": 5, "2160p": 4, "1080p": 3, "720p": 2, "480p": 1, "": 0}
# 种子名前缀常挂站点域名（`4k688.com@HMN-917.mp4`、`twojav.com@kavr00495_1_8k.mp4`），
# 域名里的 4k/8k 不是分辨率，判断前先把它抠掉
_RES_DOMAIN = re.compile(
    r"[A-Za-z0-9._-]+\.(?:com|net|org|cc|tv|me|fun|xyz|top|club|info|biz|vip|icu|site|online)\b",
    re.I,
)

_RULE_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(!?in|!?has|!?~|>=|<=|==|!=|>|<)\s*(.+?)\s*$")


def parse_number(raw):
    """``20G`` / ``1.5G`` / ``800M`` / ``3`` -> float. Suffixes are binary units."""
    s = str(raw).strip().strip('"').strip("'")
    m = re.match(r"^([\d.]+)\s*([KMGTPkmgtp])(?:i?B)?$", s)
    if m:
        return float(m.group(1)) * _SIZE_UNITS[m.group(2).upper()]
    return float(s)


def parse_regex(raw):
    """``/x/i`` -> case-insensitive, ``/x/`` -> exact, bare word -> insensitive.
    MULTILINE because ``files`` / ``video_name`` are newline-joined lists --
    without it ``$`` only ever matches the last file in the torrent."""
    s = str(raw).strip()
    if s.startswith("/") and s.endswith("/i") and len(s) > 3:
        return re.compile(s[1:-2], re.I | re.M)
    if s.startswith("/") and s.rfind("/") > 0:
        return re.compile(s[1:s.rfind("/")], re.M)
    return re.compile(s, re.I | re.M)


def parse_rules(text):
    """-> (rules, errors). Errors carry the line number so the editor can point at it."""
    rules, errors = [], []
    for n, line in enumerate((text or "").splitlines(), 1):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        m = _RULE_RE.match(s)
        if not m:
            errors.append({"line": n, "text": s, "error": "syntax"})
            continue
        field, op, raw = m.group(1), m.group(2), m.group(3)
        if field not in ALL_FIELDS:
            errors.append({"line": n, "text": s, "error": f"unknown field: {field}"})
            continue
        op_l = op.lower()
        base = op_l.lstrip("!")
        rule = {"line": n, "text": s, "field": field, "op": op_l, "raw": raw}
        try:
            if base == "in":
                if not (raw.startswith("[") and raw.endswith("]")):
                    raise ValueError("in needs [a, b]")
                rule["value"] = [x.strip().strip('"').strip("'")
                                 for x in raw[1:-1].split(",") if x.strip()]
            elif base in ("has", "~"):
                words = plain_words(raw) if field in ("anytext", "title") else None
                # 折叠后可能变空（词本身就是一串标点），空词不能拼进正则——
                # `|` 会命中一切，`!has` 就会把整库都拒了。
                folded = [w for w in (fold_text(x) for x in (words or [])) if w]
                if folded:
                    rule["value"] = re.compile("|".join(re.escape(w) for w in folded), re.I)
                    rule["fold"] = True
                else:
                    rule["value"] = parse_regex(raw)
            elif field in NUM_FIELDS:
                rule["value"] = parse_number(raw)
            else:
                rule["value"] = raw.strip().strip('"').strip("'")
        except Exception as e:
            errors.append({"line": n, "text": s, "error": str(e)})
            continue
        if base in (">=", "<=", ">", "<") and field not in NUM_FIELDS:
            errors.append({"line": n, "text": s, "error": f"{op} needs a numeric field"})
            continue
        if base == "has" and field not in TEXT_FIELDS:
            errors.append({"line": n, "text": s, "error": "has needs a text field"})
            continue
        rules.append(rule)
    return rules, errors


def content_key(cand):
    return (cand.get("infohash") or "").lower() or \
        re.sub(r"[^a-z0-9]+", "", (cand.get("title") or "").lower())


def cand_is_magnet(cand, content=None):
    """Only a magnet link is on offer -- no file list until it is pushed. The UI
    labels these rows 磁力 / 缺清单, because the file rules need a file list."""
    if content and content.get("magnet"):
        return True
    if content and content.get("files"):
        return False
    return not (cand.get("link") or "").startswith("http")


def detect_resolution(text):
    """按词边界找分辨率；先抠掉站点域名，别把 `4k688.com` 读成 2160p。

    每个 key 自带尾边界：`p` 档允许跟数字（`1080p50`）、不许跟字母；`k` 档相反，
    允许 `8KVR` 这类标签、不许跟数字（`8k688`）。
    """
    t = _RES_DOMAIN.sub(" ", str(text or "")).lower()
    for name, pats in _RES_KEYS:
        for pat in pats:
            if re.search(r"(?<![0-9a-z])" + pat, t):
                return name
    return ""


def torrent_resolution(cand, names=None):
    """候选标题 / 索引器结构化字段 / 种子文件列表，取更保守的一档。

    推种时算这一次并写进 `chosen.resolution`，下载页只读，不再重判。
    """
    a = (cand.get("resolution") or "").strip() or detect_resolution(cand.get("title") or "")
    b = detect_resolution(" ".join(names or [])) if names else ""
    if a and b:
        return a if _RES_RANK.get(a, 0) <= _RES_RANK.get(b, 0) else b
    return a or b


# VR 不是分辨率，是标题/文件名上的标记（`[VR]`、`VR180`、`KMPVR`、`8KVR`…）。
# 规则里的「VR」勾选框会写成 `resolution in [vr]`，判定时算作一个并列的 token。
_VR_RX = re.compile(r"(?<![a-z0-9])(?:8kvr|4kvr|vr180|vr360|kmpvr|sivr|vr)(?![a-z0-9])", re.I)


def is_vr(text):
    return bool(_VR_RX.search(str(text or "")))


def candidate_resolution(title, paths=None):
    """Title and file list are judged separately; the lower one wins."""
    a = detect_resolution(title)
    b = detect_resolution(" ".join(paths or [])) if paths else ""
    if a and b:
        return a if _RES_RANK[a] <= _RES_RANK[b] else b
    return a or b


def content_from_torrent(raw):
    st = torrent_stats(raw)
    files = [[f["path"], f["size"]] for f in st["files"]]
    return {
        "files": files,
        "count": st["count"],
        "total": st["total"],
        "video_bytes": st["video_bytes"],
        "largest_video": st["largest_video"],
        "at": int(time.time()),
    }


def file_stats(rows):
    """[(path, size)] -> 与 `torrent_stats` 同形的统计（不含 torrent 名）。

    下载器给的文件清单和种子里的清单只在来源上不同，判定字段必须一致：
    `count` / `total` / `video_bytes` / `largest_video` / `largest_video_share`。
    """
    rows = [(str(p or ""), int(n or 0)) for p, n in rows]
    total = sum(n for _, n in rows)
    videos = [(p, n) for p, n in rows if os.path.splitext(p.lower())[1] in VIDEO_EXT]
    video_bytes = sum(n for _, n in videos)
    largest = max((n for _, n in videos), default=0)
    return {
        "files": [{"path": p, "size": n} for p, n in rows],
        "count": len(rows),
        "total": total,
        "video_count": len(videos),
        "video_bytes": video_bytes,
        "largest_video": largest,
    }


def content_from_files(entries):
    """[(path, size)] -> 与 .torrent 解出来同形的 content。

    磁力推送后从下载器拿到的文件清单走这条，字段口径与 `content_from_torrent`
    保持一致，否则同一条规则在两条路上会给出不同结论。
    """
    st = file_stats(entries)
    return {
        "files": [[f["path"], f["size"]] for f in st["files"]],
        "count": st["count"],
        "total": st["total"],
        "video_bytes": st["video_bytes"],
        "largest_video": st["largest_video"],
        "at": int(time.time()),
        # 这份清单来自下载器，不是索引器给的种子
        "src": "qb",
    }


def _content_ok(content):
    return bool(content) and not content.get("magnet") and not content.get("error")


def _field_value(field, cand, content):
    """-> (value, known). Unknowable combinations stay unknown on purpose."""
    if field == "anytext":
        # Never unknown: the title is always there. The file list only widens
        # what the same rule can match, so a magnet still gets judged on its
        # title instead of landing in "needs a call".
        parts = [cand.get("title") or ""]
        if _content_ok(content):
            parts.extend(p for p, _ in (content.get("files") or []))
        return "\n".join(parts), True
    if field in CONTENT_FIELDS:
        if not _content_ok(content):
            # A magnet carries no file list before it is pushed, so the only
            # size on offer is the whole release. Judge the video-volume rule on
            # that instead of refusing to judge it at all -- a pack still has to
            # be big enough. The rest of the file fields land after push, when
            # `_verify_magnet` gets the real list.
            if field == "video_bytes" and content and content.get("magnet"):
                size = float(cand.get("size") or 0)
                return (size, True) if size > 0 else (None, False)
            return None, False
        files = content.get("files") or []
        if field == "files":
            return "\n".join(p for p, _ in files), True
        if field == "video_name":
            return "\n".join(posixpath.basename(p) for p, _ in files
                             if os.path.splitext(p.lower())[1] in VIDEO_EXT), True
        if field == "filecount":
            return float(content.get("count") or 0), True
        if field == "video_bytes":
            return float(content.get("video_bytes") or 0), True
        if field == "largest_video":
            return float(content.get("largest_video") or 0), True
        total = float(content.get("total") or 0)
        return (float(content.get("largest_video") or 0) / total if total else 0.0), True
    if field == "resolution":
        # 值和 VR 标记并排成 token 串：`resolution in [1080p]` 和
        # `resolution in [vr]` 都能命中同一部片子
        res = cand.get("resolution") or ""
        toks = [res] if res else []
        vr = is_vr(cand.get("title") or "")
        if not vr and _content_ok(content):
            vr = any(is_vr(p) for p, _ in (content.get("files") or []))
        if vr:
            toks.append("vr")
        return " ".join(toks), bool(toks)
    if field == "format":
        if _content_ok(content):
            exts = {os.path.splitext(p.lower())[1] for p, _ in (content.get("files") or [])}
            return " ".join(sorted(e.lstrip(".") for e in exts if e in FORMAT_EXT)), True
        m = re.search(r"\.(iso|mp4|mkv|wmv|avi|ts|m2ts|mov|m4v)\b",
                      cand.get("title") or "", re.I)
        if m:
            return m.group(1).lower(), True
        # Disc images often say ISO without a dot; the word alone is enough.
        return ("iso", True) if re.search(r"(?<![a-z])iso(?![a-z])",
                                         cand.get("title") or "", re.I) else (None, False)
    if field == "freeleech":
        v = cand.get("freeleech")
        return v, v is not None
    if field in ("title", "indexer"):
        return cand.get(field) or "", True
    if field in ("size", "seeders", "leechers"):
        return float(cand.get(field) or 0), True
    return None, False


def eval_rule(rule, cand, content):
    """-> 'pass' | 'fail' | 'unknown'."""
    val, known = _field_value(rule["field"], cand, content)
    if not known:
        return "unknown"
    op = rule["op"]
    neg = op.startswith("!")
    base = op.lstrip("!")
    if base == "in":
        if rule["field"] in ("format", "resolution"):
            # A release may carry several containers / a VR token next to its
            # resolution; any listed one matches.
            have = set(str(val).lower().split())
            hit = bool(have & {str(x).lower() for x in rule["value"]})
        else:
            hit = str(val).lower() in [str(x).lower() for x in rule["value"]]
    elif base in ("has", "~"):
        # 折叠过的规则（纯词列表）连 haystack 一起折叠，否则字间空格一挡就漏
        hit = bool(rule["value"].search(fold_text(val) if rule.get("fold") else str(val)))
    elif base in (">=", "<=", ">", "<"):
        a, b = float(val), float(rule["value"])
        if base == ">=":
            hit = a >= b
        elif base == "<=":
            hit = a <= b
        elif base == ">":
            hit = a > b
        else:
            hit = a < b
    elif base in ("=", "=="):
        if isinstance(val, bool):
            # chained comparison bites: `a == b in c` means `a == b and b in c`
            wanted = str(rule["value"]).strip().lower() in ("true", "1", "yes")
            hit = bool(val) == wanted
        elif rule["field"] in NUM_FIELDS:
            hit = float(val) == float(rule["value"])
        else:
            hit = str(val).strip().lower() == str(rule["value"]).strip().lower()
    else:
        return "unknown"
    return "pass" if hit != neg else "fail"


def eval_candidate_full(cand, content, parsed):
    """-> (verdict, failed_rule_texts, unknown_fields). fail wins over unknown.

    带出判不了的是哪几个字段：磁力推前没有清单，只有「文件类」规则是未知的，
    推完种子就到手，可以在下载器里补判（见 `_verify_magnet`）。
    """
    failed, unknown = [], []
    for r in parsed:
        v = eval_rule(r, cand, content)
        if v == "fail":
            failed.append(r["text"])
        elif v == "unknown":
            unknown.append(r["field"])
    if failed:
        return "fail", failed, unknown
    return ("unknown" if unknown else "pass"), [], unknown


def eval_candidate(cand, content, parsed):
    """-> (verdict, failed_rule_texts). fail wins over unknown."""
    verdict, failed, _ = eval_candidate_full(cand, content, parsed)
    return verdict, failed


def candidate_verdict(cand, content, parsed):
    """判定 + 「磁力待复核」升级。筛选和自动推送必须走同一份口径。

    磁力推前没有文件清单，判不了的只是文件类规则——而清单在推送后一秒就到手（qB
    解析元数据）。所以这类候选不算「未知」，算 `pending`：可以推，推完当场判。
    判它「未知」等于把只有磁力的索引器整条排除在自动化之外。
    """
    verdict, failed, unknown_fields = eval_candidate_full(cand, content, parsed)
    if verdict == "unknown" and unknown_fields and \
            all(f in CONTENT_FIELDS or f == "anytext" for f in unknown_fields) and \
            cand_is_magnet(cand, content):
        return "pending", [], unknown_fields
    return verdict, failed, unknown_fields


def pick_files(entries, rules):
    """entries: [(name, size)] -> (kept, meta). Selection is independent of
    rejection: an ad mp4 inside the release never disqualifies the release."""
    sel = (rules.get("fileSelect") or "").strip()
    exc = (rules.get("fileExclude") or "").strip()
    sel_re = parse_regex(sel) if sel else None
    exc_re = parse_regex(exc) if exc else None
    pool = [e for e in entries if not sel_re or sel_re.search(e[0])]
    kept = [e for e in pool if not (exc_re and exc_re.search(e[0]))]
    share = float(rules.get("fileMinShare") or 0)
    largest = max((e[1] for e in kept), default=0)
    if share > 0 and largest:
        kept = [e for e in kept if e[1] >= largest * share]
    note = ""
    if not kept:
        # Fall back inside the pool first: an over-eager exclude should never
        # end up picking the biggest file in the whole torrent, which is often
        # the very ad the rule was aiming at.
        vids = [e for e in pool if os.path.splitext(e[0].lower())[1] in VIDEO_EXT]
        note = "largest"
        if not vids:
            vids = [e for e in entries if os.path.splitext(e[0].lower())[1] in VIDEO_EXT]
            note = "largest-any"
        if vids:
            kept = [max(vids, key=lambda e: e[1])]
        elif entries:
            kept = list(entries)
            note = "all"
    return kept, {"pool": len(pool), "kept": len(kept), "total": len(entries), "note": note}


def pick_from_content(content, rules):
    kept, meta = pick_files([(p, int(n)) for p, n in content.get("files") or []], rules)
    meta["names"] = [p for p, _ in kept][:8]
    meta["bytes"] = sum(n for _, n in kept)
    return meta


def default_rules():
    return {
        "text": DEFAULT_RULE_TEXT,
        "fileSelect": DEFAULT_FILE_SELECT,
        "fileExclude": DEFAULT_FILE_EXCLUDE,
        "fileMinShare": DEFAULT_FILE_MIN_SHARE,
        "unknown": "ask",
        "preferSuffix": False,
        "preferAdFile": False,
        "suffixList": list(DEFAULT_SUFFIX_LIST),
        "adFileList": list(DEFAULT_ADFILE_LIST),
        # 自动化复核：取清单强度（light / normal / deep）与磁力补取
        # 键名沿用 fallbackVerify / fallbackCount，改的是行为不是配置
        "prefetchLevel": "normal",
        "fallbackVerify": False,
        "fallbackCount": 2,
    }


def _migrate_rules_text(text):
    """把存量规则文本里的旧默认整包拉黑顶上新的。

    只在两种情况下动手：文本就是上一版默认（用户没编辑过），或者那行 `anytext
    !has` 只写了 `乐鱼` 这一个词（早先按单家留的默认）。改过其它词的人不动。
    """
    lines = (text or "").splitlines()
    if [l.strip() for l in lines if l.strip()] == \
            [l.strip() for l in _OLD_DEFAULT_RULE_TEXT.splitlines()]:
        return DEFAULT_RULE_TEXT
    out = []
    for line in lines:
        s = line.strip()
        m = _RULE_RE.match(s) if s and not s.startswith("#") else None
        if m and m.group(1) == "anytext" and m.group(2).lower() == "!has":
            words = plain_words(m.group(3)) or []
            if words and set(words) <= {"乐鱼", "乐鱼体育"}:
                out.append("anytext !has /%s/i" % "|".join(DEFAULT_BAN_LIST))
                continue
        out.append(line)
    return "\n".join(out)


def get_rules(st):
    r = st.get("rules") or {}
    d = default_rules()
    try:
        share = float(r.get("fileMinShare", d["fileMinShare"]))
    except Exception:
        share = d["fileMinShare"]
    # A missing key means "never edited" and falls back to the built-ins; an
    # empty list means the user cleared it, which must stay empty.
    suffix = pref_tokens(r["suffixList"] if "suffixList" in r else d["suffixList"])
    adfile = pref_tokens(r["adFileList"] if "adFileList" in r else d["adFileList"])
    # 默认值换过一次（补了 LTX 并改成有顺序，站址词收窄到 489155 那家）。老配置里
    # 存的是旧默认，跟上；自己改过词的人不动。
    if "suffixList" in r and len(suffix) == 3 and {x.upper() for x in suffix} == {"C", "U", "UC"}:
        suffix = list(DEFAULT_SUFFIX_LIST)
    if "adFileList" in r and {x.lower() for x in adfile} in (
            {"最新地址", "地址发布"},
            {"489155.com", "最新位址獲取", "社區最新情報"}):
        adfile = list(DEFAULT_ADFILE_LIST)
    text = _migrate_rules_text(r["text"] if "text" in r else d["text"])
    return {
        "text": text,
        "fileSelect": r.get("fileSelect", d["fileSelect"]),
        "fileExclude": r.get("fileExclude", d["fileExclude"]),
        "fileMinShare": share,
        "unknown": (r.get("unknown") or d["unknown"]).lower(),
        # Ticked with an empty list matches nothing, so it is off: the badge
        # cannot be drawn either, and a preference that cannot fire would only
        # confuse the save button into looking dirty.
        "preferSuffix": bool(r.get("preferSuffix", d["preferSuffix"])) and bool(suffix),
        "preferAdFile": bool(r.get("preferAdFile", d["preferAdFile"])) and bool(adfile),
        "suffixList": suffix,
        "adFileList": adfile,
        "prefetchLevel": (str(r.get("prefetchLevel") or d["prefetchLevel"]).lower()
                          if str(r.get("prefetchLevel") or "").lower() in PREFETCH_PRESETS
                          else d["prefetchLevel"]),
        "fallbackVerify": bool(r.get("fallbackVerify", d["fallbackVerify"])),
        "fallbackCount": _clamp_int(r.get("fallbackCount"), d["fallbackCount"], 1, 5),
    }


def _norm(s):
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def title_score(code, title, date="", want=""):
    """Ranking only -- rules decide pass/fail, this only orders the survivors.
    ``want`` is what was searched for; without it a release name would only be
    compared to itself and every stranger would score the same."""
    t = _norm(title)
    if not t:
        return 0.0
    score = 0.0
    c = _norm(code)
    if c and c in t:
        score += 0.6
    if date and _norm(date) and _norm(date) in t:
        score += 0.2
    w = _norm(want)
    if w and w != c:
        if w in t:
            score += 0.2
        else:
            toks = [x for x in re.split(r"[^a-z0-9]+", (want or "").lower()) if len(x) >= 3]
            if toks:
                score += 0.2 * (sum(1 for x in toks if x in t) / len(toks))
    return round(min(score, 1.0), 2)


# Release-name suffixes: ABC-123-C / -U / -UC are re-uploads of the same scene
# (typically unwatermarked or uncensored). The list is user-editable, because on
# other trackers these letters mean nothing.
def suffix_tag(title, rules=None):
    """Which suffix the title carries, if any -- badge data, not the preference.

    The preference decides the bonus (up to +0.25, less further down the list);
    this decides whether the badge is drawn, so it runs even when the preference
    is off. Longest token first, otherwise a
    list holding both UC and U would report U. The right edge must not continue
    into another word, so `U` does not match inside `UHD`.
    """
    toks = (rules or {}).get("suffixList")
    if toks is None:
        toks = DEFAULT_SUFFIX_LIST
    toks = [x for x in toks if x]
    if not toks:
        return ""
    alts = "|".join(re.escape(x) for x in sorted(toks, key=len, reverse=True))
    pat = re.compile(r"[-_ ](" + alts + r")(?![A-Za-z0-9])", re.I)
    m = None
    for m in pat.finditer(title or ""):
        pass
    return (m.group(1).upper() if m else "")


# A pack from the known uploader: its own domain + the two fixed ad-file names.
# A bare "latest address" does not count -- other uploaders ship that too.
def adfile_hit(names, rules=None):
    toks = (rules or {}).get("adFileList")
    if toks is None:
        toks = DEFAULT_ADFILE_LIST
    hay = fold_text(names)
    # 折叠后为空的词（只剩标点）不能参与比较：`"" in hay` 永远为真，会把加分
    # 打给每一个候选。
    return any(fold_text(x) and fold_text(x) in hay for x in toks if x)


def cand_suffix(cand, content, rules):
    """Which suffix the candidate carries, if any.

    Indexer titles are usually bare codes -- `START-663 逆NTR…` -- while the tag
    only shows up in the video file name (`489155.com@START-663-LTX.mp4`). So the
    title is tried first, then the released video names.
    """
    tag = suffix_tag(cand.get("title"), rules)
    if tag or not _content_ok(content):
        return tag
    return suffix_tag(_field_value("video_name", cand, content)[0], rules)


def rank_score(code, date, cand, content, rules, want=""):
    """Ranking only. Rules decide pass/fail; this decides which of the
    survivors the automatic push takes, so the optional preferences live here
    and not in the rule text.

    只在推送前算一次。两条偏好（后缀、站址文件）都靠清单，磁力推前没有清单，
    所以吃不到；推完的复核不重算分数，只决定撤不撤回。
    """
    score = title_score(code, cand.get("title") or "", date, want)
    toks = [str(x).upper() for x in (rules.get("suffixList") or [])]
    if rules.get("preferSuffix") and toks:
        tag = cand_suffix(cand, content, rules)
        if tag and tag in toks:
            # 列表顺序即优先级：第一名拿满 0.25，最后一个只拿残值。同一番号的
            # -UC / -LTX / -U / -C 常常同时在线，只靠体积分不出来。
            n = len(toks)
            score += round(0.25 * (n - toks.index(tag)) / n, 3)
    # Only a real file list can prove the note is inside the release, and a
    # magnet has none until it is pushed -- so it simply scores without it.
    if rules.get("preferAdFile") and _content_ok(content):
        names = "\n".join(p for p, _ in (content.get("files") or []))
        if adfile_hit(names, rules):
            score += 0.3
    return round(score, 3)


# ─── 自检 ────────────────────────────────────────────────────────────────

def do_selftest(ctx):
    cfg = ctx.config()
    s = settings_view(cfg, load_settings(ctx))
    if pipeline_kind(cfg) == "whisparr":
        return do_selftest_whisparr(ctx, cfg, s)
    checks = []
    disk = {}

    def add(key, label_zh, label_en, ok, detail, hint="", unknown=False):
        # 三态：ok / bad / unknown。unknown = 这台机器判断不了（比如目录不在本机），
        # 前端画中间态，不要当成通过。ok 仍给 True，免得把总览打成「有问题」。
        checks.append({"key": key, "label": t_(ctx, label_zh, label_en),
                       "ok": bool(ok), "state": "unknown" if unknown else ("ok" if ok else "bad"),
                       "detail": detail, "hint": hint})

    # 1. 下载器
    qb_ver, qb_err, qb_hint = "", "", ""
    dname = downloader_name(cfg)
    dlc = None
    try:
        dlc = make_downloader(cfg)
        qb_ver = f"{dname} {dlc.login()}"
        if downloader_kind(cfg) == "qb":
            qb_ver = f"{urllib.parse.urlparse(dlc.base).netloc} · {qb_ver}"
            if _is_api_key(downloader_key(cfg)):
                qb_ver += t_(ctx, "（API 密钥）", " (API key)")
            try:
                dl_sp = str((json.loads(dlc.api("/api/v2/app/preferences")) or {}).get("save_path") or "")
                if dl_sp:
                    qb_hint = t_(ctx, f"默认保存路径 {dl_sp}", f"Default save path {dl_sp}")
            except Exception:
                pass
        add("qb", "下载器", "Downloader", True, qb_ver, qb_hint)
    except Exception as e:
        qb_err = str(e)
        add("qb", "下载器", "Downloader", False, qb_err,
            t_(ctx, "检查下载器地址与凭据", "Check the downloader URL and credentials"))

    # 2. 双目录：下载器侧用于定位与换算，Stash 侧用于扫描。
    #    与推送 / 入库口径保持一致：savePath 空 = /downloads，stashPath 空 = 同 savePath。
    sp, dl = download_paths(cfg)
    path_ok, path_state, path_detail, path_hint = downloader_side_path_check(
        ctx, cfg, dlc=dlc, dlc_error=qb_err)
    add("savePath", "下载器写入路径", "Write path (downloader side)", path_ok,
        path_detail, path_hint, unknown=path_state == "unknown")

    dl_ok = os.path.isdir(local_path(dl))
    read_ok, read_state, read_detail, read_hint = stash_side_path_check(ctx, cfg)
    add("downloadPath", "Stash 读取路径", "Read path (Stash side)", read_ok,
        read_detail, read_hint, unknown=read_state == "unknown")

    map_ok, map_state, map_detail, map_hint = path_mapping_check(
        ctx, cfg, dlc=dlc, downloader_error=qb_err)
    add("pathMap", "路径一致性", "Path consistency", map_ok,
        map_detail, map_hint, unknown=map_state == "unknown")

    # 3. auto import scans the finished file where it lies, so the download
    #    folder has to be inside a library; only checked when that step will run.
    st = load_state(ctx)
    ctrl = get_control(st)
    if ctrl["autoImport"]:
        roots = stash_roots(ctx)
        if not in_stash_lib(ctx, dl):
            add("libraryPath", "库路径", "Library path", False,
                t_(ctx, "下载目录不在库路径内", "download folder is outside the library"),
                t_(ctx, "把下载目录加进库路径；库路径：" + ", ".join(roots[:4]),
                   "Add the download folder to a library path; library paths: " + ", ".join(roots[:4])))
        else:
            # 下载器可能不在本机（NAS 上的 qB），这时「映射后的目录」只能当
            # 约定用：真失败的原因是两边不是同一份文件，不是临时目录位置。
            ok, detail, hint = _check_library_view(ctx, cfg, roots)
            add("libraryPath", "库路径", "Library path", ok, detail, hint)

    # 4. free space where the downloads land
    if dl_ok:
        try:
            du = shutil.disk_usage(local_path(dl))
            add("space", "可用空间", "Free space", True, human_size(du.free))
            # 前端拿这两个数算「占总量多少」，别让它去解析上面的文字
            disk = {"free": int(du.free), "total": int(du.total)}
        except Exception:
            add("space", "可用空间", "Free space", True,
                t_(ctx, "测不到剩余空间", "cannot measure"),
                t_(ctx, "目录能读到但取不到容量，多半是挂载权限；不影响补档",
                   "The folder is readable but its size is unavailable — usually a mount permission. Filling still works"),
                unknown=True)
    else:
        add("space", "可用空间", "Free space", True,
            t_(ctx, "无法判断", "cannot tell"),
            t_(ctx, "本机看不到 Stash 侧下载目录，剩余空间由下载器自己保证",
               "The Stash-side download folder is not visible on this machine; the downloader enforces free space"),
            unknown=True)

    # 5. 索引器：caps / indexer 列表是最便宜的一次请求，不用占搜索配额
    if indexer_mode(cfg) == "none":
        add("jackett", "索引器", "Indexer", False,
            t_(ctx, "未填写", "empty"),
            t_(ctx, "填 Jackett 或 Prowlarr 地址与 API Key",
               "Fill in the Jackett or Prowlarr URL and API key"))
    else:
        ok, detail = _probe_indexer(cfg, ctx.zh)
        add("jackett", "索引器", "Indexer", ok, detail,
            t_(ctx, "确认 Jackett / Prowlarr 在运行，API Key 正确",
               "Check that Jackett / Prowlarr is up and the API key is right"))

    # 6. the background worker has no page session to inherit
    if any((ctrl["autoSearch"], ctrl["autoPush"], ctrl["autoImport"])):
        # Same resolution order the worker uses, otherwise this check fails
        # while the worker is in fact authenticating fine.
        if resolve_apikey(ctx):
            add("apiKey", "后台认证", "Background auth", True,
                t_(ctx, "守护进程可登录 Stash", "worker can authenticate"))
        else:
            add("apiKey", "后台认证", "Background auth", False,
                t_(ctx, "没有 API Key", "no API key"),
                t_(ctx, "设置 → 安全 → API Key，填进插件设置",
                   "Settings -> Security -> API Key, then paste it into the plugin settings"))

    return {
        "checks": checks,
        "ok": all(c["ok"] for c in checks),
        "settings": {k: v for k, v in s.items() if k not in ("downloaderKey",)},
        "hasPassword": bool(s["downloaderKey"]),
        "version": PLUGIN_VERSION,
        "qbVersion": qb_ver,
        "downloader": downloader_kind(cfg),
        "pipeline": "self",
        "disk": disk,
    }


def do_selftest_whisparr(ctx, cfg, s):
    """Whisparr owns the search and the downloader; check what Stash can see."""
    checks = []
    disk = {}
    ver = ""

    def add(key, label_zh, label_en, ok, detail, hint="", unknown=False):
        # 三态：ok / bad / unknown。unknown = 这台机器判断不了（比如目录不在本机），
        # 前端画中间态，不要当成通过。ok 仍给 True，免得把总览打成「有问题」。
        checks.append({"key": key, "label": t_(ctx, label_zh, label_en),
                       "ok": bool(ok), "state": "unknown" if unknown else ("ok" if ok else "bad"),
                       "detail": detail, "hint": hint})

    W = Whisparr(cfg)
    try:
        ver = W.login()
        add("qb", "Whisparr", "Whisparr", True, ver)
    except Exception as e:
        add("qb", "Whisparr", "Whisparr", False, _safe_text(str(e))[:160],
            t_(ctx, "检查 Whisparr 地址与 API Key", "Check the Whisparr URL and API key"))

    # Whisparr imports into its root folder; Stash has to see that same folder.
    root = s["whisparrStashRoot"]
    if not root:
        try:
            roots = W.roots()
            root = roots[0] if roots else ""
        except Exception:
            root = ""
    exists = bool(root) and os.path.isdir(local_path(root))
    if not root:
        add("downloadPath", "Whisparr 根目录", "Whisparr root folder", False,
            t_(ctx, "未读到", "not found"),
            t_(ctx, "Whisparr 里加一个根目录；路径不同名时填 Stash 视角路径",
               "Add a root folder in Whisparr; set the Stash-side path if it differs"))
    elif not exists:
        add("downloadPath", "Whisparr 根目录", "Whisparr root folder", False,
            t_(ctx, "Stash 看不到这个目录", "Stash cannot see this folder"),
            t_(ctx, "检查路径映射与 Stash 的挂载", "Check the path mapping and Stash's mounts"))
    else:
        add("downloadPath", "Whisparr 根目录", "Whisparr root folder", True, root)

    lib_roots = stash_roots(ctx)
    if exists:
        if not in_stash_lib(ctx, root):
            add("libraryPath", "库路径", "Library path", False,
                t_(ctx, "不在库路径内", "not inside a library path"),
                t_(ctx, "库路径：" + ", ".join(lib_roots[:4]),
                   "Library paths: " + ", ".join(lib_roots[:4])))
        else:
            ok, detail = _probe_write(root)
            add("libraryPath", "库路径", "Library path", ok, detail,
                t_(ctx, "确认 Stash 对该目录有写权限", "Check write access"))
        try:
            du = shutil.disk_usage(local_path(root))
            disk = {"free": int(du.free), "total": int(du.total)}
            add("space", "可用空间", "Free space", True, human_size(du.free))
        except Exception:
            add("space", "可用空间", "Free space", True,
                t_(ctx, "测不到剩余空间", "cannot measure"),
                t_(ctx, "根目录能读到但取不到容量，多半是挂载权限；不影响补档",
                   "The root folder is readable but its size is unavailable — usually a mount permission. Filling still works"),
                unknown=True)
    else:
        add("libraryPath", "库路径", "Library path", False,
            t_(ctx, "根目录不可用", "root folder unavailable"))
        add("space", "可用空间", "Free space", True,
            t_(ctx, "无法判断", "cannot tell"),
            t_(ctx, "Whisparr 根目录不可用，测不到它那台机器的剩余空间",
               "The Whisparr root folder is unavailable, so its free space cannot be read"),
            unknown=True)

    try:
        names = W.indexers()
        if names:
            add("jackett", "索引器", "Indexer", True,
                "%d · %s" % (len(names), ", ".join(names[:3])))
        else:
            add("jackett", "索引器", "Indexer", False,
                t_(ctx, "Whisparr 里没有启用的索引器", "No enabled indexer in Whisparr"),
                t_(ctx, "在 Whisparr 里加索引器，或接 Prowlarr",
                   "Add an indexer in Whisparr, or link Prowlarr"))
    except Exception as e:
        add("jackett", "索引器", "Indexer", False, _safe_text(str(e))[:160],
            t_(ctx, "确认 Whisparr 在运行", "Check that Whisparr is up"))

    st = load_state(ctx)
    ctrl = get_control(st)
    if any((ctrl["autoSearch"], ctrl["autoPush"], ctrl["autoImport"])):
        if resolve_apikey(ctx):
            add("apiKey", "后台认证", "Background auth", True,
                t_(ctx, "守护进程可登录 Stash", "worker can authenticate"))
        else:
            add("apiKey", "后台认证", "Background auth", False,
                t_(ctx, "没有 API Key", "no API key"),
                t_(ctx, "设置 → 安全 → API Key，填进插件设置",
                   "Settings -> Security -> API Key, then paste it into the plugin settings"))

    return {
        "checks": checks,
        "ok": all(c["ok"] for c in checks),
        "settings": {k: v for k, v in s.items() if k not in ("downloaderKey",)},
        "hasPassword": bool(s["downloaderKey"]),
        "version": PLUGIN_VERSION,
        "qbVersion": ver,
        "downloader": downloader_kind(cfg),
        "pipeline": "whisparr",
        "disk": disk,
    }


def _probe_write(path):
    probe = os.path.join(local_path(path), ".sb_probe")
    try:
        with open(probe, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(probe)
        return True, path
    except Exception as e:
        return False, str(e)[:120]


def _probe_indexer(cfg, zh=False):
    """最便宜的一次调用：Jackett 用 t=caps，Prowlarr 用 /api/v1/indexer 列表。
    两者都能验证地址 + 密钥，又不占用索引器的搜索配额。"""
    key = _settings_str(cfg, "indexerApiKey")
    if indexer_mode(cfg) == "prowlarr":
        full = prowlarr_api_url(cfg, "/indexer") + "?apikey=" + urllib.parse.quote(key)
        try:
            req = urllib.request.Request(full, headers={"User-Agent": f"{PLUGIN_ID}/{PLUGIN_VERSION}"})
            with urllib.request.urlopen(req, timeout=25) as r:
                raw = r.read()
            data = json.loads(raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            return False, f"HTTP {e.code}"
        except Exception as e:
            return False, _safe_text(str(e))[:120]
        if not isinstance(data, list):
            return False, "unexpected reply: not a list"
        return True, f"Prowlarr · {len(data)} indexers"
    url = torznab_url(cfg)
    full = f"{url}?apikey={urllib.parse.quote(key)}&t=caps"
    try:
        req = urllib.request.Request(full, headers={"User-Agent": f"{PLUGIN_ID}/{PLUGIN_VERSION}"})
        with urllib.request.urlopen(req, timeout=25) as r:
            raw = r.read()
        root = ET.fromstring(raw)
    except urllib.error.HTTPError as e:
        return False, f"HTTP {e.code}"
    except Exception as e:
        return False, _safe_text(str(e))[:120]
    err = torznab_error(root)
    if err:
        # 200 + <error> 很常见（密钥错、配额满、索引器挂了）；只报 tag 名等于什么都没说
        return False, _safe_text(err.text(zh))[:140]
    if not root.tag.endswith("caps"):
        return False, f"unexpected reply: {root.tag.split('}')[-1]}"
    n = len(root.findall(".//category"))
    return True, f"Jackett · {n} categories"


def _downloader_is_remote(cfg):
    """True when the downloader URL points at another machine.

    The local Stash and the downloader can live on two boxes (qB on the NAS,
    Stash on Windows is the common one); then savePath/stashPath is only a
    convention and the scan has to rely on the same files being mounted.
    """
    url = _settings_str(cfg, "downloaderUrl") or ""
    host = (urllib.parse.urlsplit(url).hostname or "").strip("[]").lower()
    if not host or host in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return False
    locals_ = set()
    try:
        import socket
        locals_.add(socket.gethostname().split(".")[0].lower())
        locals_.add(socket.getfqdn().split(".")[0].lower())
    except Exception:
        pass
    return host.split(".")[0] not in locals_


def _downloader_dir_check(ctx, sp, label):
    p = local_path(sp)
    if not os.path.isdir(p):
        return (
            False,
            "bad",
            t_(ctx, label + " 路径不存在：" + sp, label + " path not found: " + sp),
            t_(ctx, "确认下载器所在机器存在该目录且可写",
               "Make sure that folder exists and is writable where the downloader runs"),
        )
    if not os.access(p, os.W_OK):
        return (
            False,
            "bad",
            t_(ctx, label + " 路径不可写：" + sp, label + " path is not writable: " + sp),
            t_(ctx, "检查该目录的写入权限", "Check write permission on that folder"),
        )
    return True, "ok", sp, ""


def downloader_side_path_check(ctx, cfg, dlc=None, dlc_error=""):
    """Check whether savePath is usable by the downloader side. Remote qB
    cannot be inspected from Stash's filesystem, so it stays unknown."""
    sp, _ = download_paths(cfg)
    if dlc_error:
        return (
            True,
            "unknown",
            sp,
            t_(ctx, "下载器连接失败，无法验证下载器侧路径：" + str(dlc_error)[:100],
               "Downloader connection failed, cannot verify write path: " + str(dlc_error)[:100]),
        )
    if downloader_kind(cfg) == "motrix":
        if dlc is None and downloader_url(cfg):
            try:
                dlc = make_downloader(cfg)
                dlc.login()
            except Exception as e:
                return (
                    True,
                    "unknown",
                    sp,
                    t_(ctx, "无法连接 Motrix，无法验证下载器侧路径：" + str(e)[:100],
                       "Cannot reach Motrix to verify write path: " + str(e)[:100]),
                )
        if dlc is None:
            return (
                True,
                "unknown",
                sp,
                t_(ctx, "未填写下载器地址，无法验证下载器侧路径",
                   "Downloader URL is empty; cannot verify write path"),
            )
        if isinstance(dlc, MotrixWeb):
            try:
                r = dlc._call("query:listAllowedSaveDirs", [{}]) or {}
                roots = [
                    str(p.get("path") or "").rstrip("/")
                    for p in (r.get("paths") or [])
                    if p.get("path")
                ]
                if not roots:
                    return (
                        True,
                        "unknown",
                        sp,
                        t_(ctx, "Motrix Server 未返回可写根目录，无法判断路径是否被支持",
                           "Motrix Server returned no writable roots; cannot verify path"),
                    )
                if any(under_path(sp, root) for root in roots):
                    return (
                        True,
                        "ok",
                        sp,
                        t_(ctx, "Server 可写范围：" + ", ".join(roots),
                           "Server writable roots: " + ", ".join(roots)),
                    )
                return (
                    False,
                    "bad",
                    t_(ctx, "不在 Motrix Server 可写范围：" + sp,
                       "Outside Motrix Server writable roots: " + sp),
                    t_(ctx, "Server 只接受这些根目录下的路径：" + ", ".join(roots),
                       "The server only accepts paths under: " + ", ".join(roots)),
                )
            except MotrixWebError as e:
                return (
                    False,
                    "bad",
                    str(e)[:120],
                    t_(ctx, "需要 Motrix Server 2.4 或更新版本",
                       "Motrix Server 2.4 or newer is required"),
                )
            except Exception as e:
                return (
                    True,
                    "unknown",
                    sp,
                    t_(ctx, "Motrix Server 查询可写范围失败，无法判断：" + str(e)[:100],
                       "Motrix Server allowed-roots check failed: " + str(e)[:100]),
                )
        if _downloader_is_remote(cfg):
            return (
                True,
                "unknown",
                sp,
                t_(ctx, "Motrix 不在本机，无法验证下载器侧目录；确认下载器侧该路径存在且可写",
                   "Motrix is remote; verify that folder exists and is writable on the downloader side"),
            )
        return _downloader_dir_check(ctx, sp, "Motrix")
    if not downloader_url(cfg):
        return (
            True,
            "unknown",
            sp,
            t_(ctx, "未填写下载器地址，无法验证下载器侧路径",
               "Downloader URL is empty; cannot verify write path"),
        )
    if _downloader_is_remote(cfg):
        return (
            True,
            "unknown",
            sp,
            t_(ctx, "qBittorrent 不在本机，无法验证下载器侧目录；确认下载器侧该路径存在且可写",
               "qBittorrent is remote; verify that folder exists and is writable on the downloader side"),
        )
    return _downloader_dir_check(ctx, sp, "qBittorrent")


def stash_side_path_check(ctx, cfg):
    """Check that stashPath exists, is readable and lives inside a Stash library."""
    _, dl = download_paths(cfg)
    p = local_path(dl)
    if not os.path.isdir(p):
        return (
            False,
            "bad",
            t_(ctx, "目录不存在", "not found"),
            t_(ctx, "确认该目录已挂载进 Stash 容器", "Make sure the folder is mounted into Stash"),
        )
    if not os.access(p, os.R_OK):
        return (
            False,
            "bad",
            t_(ctx, "Stash 读取路径不可读：" + dl, "Stash read path is not readable: " + dl),
            t_(ctx, "检查该目录的读取权限", "Check read permission on that folder"),
        )
    roots, known = stash_roots_info(ctx)
    if not known:
        return (
            True,
            "unknown",
            dl,
            t_(ctx, "目录可读；无法读取 Stash 库路径，未确认是否在库内",
               "Folder is readable; Stash library paths unavailable, cannot confirm it is inside a library"),
        )
    if not roots:
        return (
            False,
            "bad",
            t_(ctx, "Stash 未配置库路径", "Stash has no library paths configured"),
            t_(ctx, "在 Stash 的库设置里添加库路径", "Add a library path in Stash settings"),
        )
    matched = next((root for root in roots if under_path(dl, root)), None)
    if matched is None:
        return (
            False,
            "bad",
            t_(ctx, "目录不在库路径内", "folder is outside the library"),
            t_(ctx, "库路径：" + ", ".join(roots[:4]), "Library paths: " + ", ".join(roots[:4])),
        )
    return True, "ok", dl, t_(ctx, "库路径：" + matched, "Library path: " + matched)


def path_mapping_check(ctx, cfg, dlc=None, downloader_error=""):
    """Report whether savePath and stashPath are the same path or mapped.
    Different paths are legal in Docker (same folder mounted under different
    names), so they stay unknown unless qB free space proves different volumes."""
    sp, dl = download_paths(cfg)
    if same_path(sp, dl):
        return (
            True,
            "ok",
            t_(ctx, "两侧路径相同：" + sp, "same path on both sides: " + sp),
            "",
        )
    detail = t_(ctx, "下载器侧 " + sp + " → Stash 侧 " + dl,
                "downloader " + sp + " → Stash " + dl)
    seen, here = 0, 0
    if downloader_kind(cfg) == "qb" and not downloader_error and downloader_url(cfg):
        try:
            here = int(shutil.disk_usage(local_path(dl)).free)
        except Exception:
            here = 0
        if dlc is None:
            try:
                dlc = make_downloader(cfg)
                dlc.login()
            except Exception:
                dlc = None
        if dlc is not None:
            seen = _qb_free_space(dlc)
    if seen and here:
        if abs(seen - here) > max(2 * 1024 ** 3, here * 0.08):
            return (
                False,
                "bad",
                detail,
                t_(ctx,
                   "两侧可用空间不一致（" + human_size(seen) + " vs " + human_size(here) + "），可能不是同一份文件",
                   "Free space differs (" + human_size(seen) + " vs " + human_size(here)
                   + "), so these may not be the same files"),
            )
        return (
            True,
            "unknown",
            detail,
            t_(ctx, "两侧路径不同，可用空间一致，可能已映射到同一目录",
               "Paths differ but free space matches; they may be the same folder"),
        )
    return (
        True,
        "unknown",
        detail,
        t_(ctx, "两侧路径不同，确认挂载后指向同一份文件",
           "Paths differ; make sure both sides point at the same files"),
    )


def _qb_free_space(dlc):
    """Bytes free on the volume qB writes to; 0 when it cannot be read."""
    try:
        data = json.loads(dlc.api("/api/v2/sync/maindata") or "{}")
        return int((data.get("server_state") or {}).get("free_space_on_disk") or 0)
    except Exception:
        return 0


def _check_library_view(ctx, cfg, roots):
    """Check that the folder Stash will scan really holds the downloads.

    Returns (ok, detail, hint). Order matters: the first thing worth saying is
    the one that actually breaks the import, not a downstream symptom.
    """
    _, dl = download_paths(cfg)
    dl_local = local_path(dl)

    # 1. the Stash-side folder itself has to be readable by Stash
    if not os.path.isdir(dl_local):
        return (False,
                t_(ctx, "Stash 读取路径不存在：" + dl, "read path not found: " + dl),
                t_(ctx, "确认下载器写入的目录已经挂到 Stash 能读到的位置",
                   "Make sure the downloader's write folder is mounted where Stash can read it"))

    # 2. in-place scanning means qB's partial files must stay outside the
    #    library, otherwise half-written files get scanned as scenes too
    return _check_temp_outside_lib(ctx, cfg, roots)


def _check_temp_outside_lib(ctx, cfg, roots):
    """qB temp folder must be enabled and outside the library."""
    try:
        dlc = make_downloader(cfg)
        dlc.login()
        prefs = dlc.prefs()
    except Exception as e:
        return False, str(e)[:120], t_(ctx, "检查下载器地址与凭据",
                                       "Check the downloader URL and credentials")
    if downloader_kind(cfg) == "motrix":
        # Motrix 没有独立临时目录，半成品和成品同一个 dir，这条检查不适用
        return True, t_(ctx, "Motrix 无独立临时目录，半成品会写在下载目录",
                        "Motrix has no separate temp dir; partial files land in the download folder"), ""
    if not prefs.get("temp_path_enabled"):
        return (False,
                t_(ctx, "qB 未开启临时目录，半成品会直写下载目录",
                   "temp_path is off; partial files land in the download folder"),
                t_(ctx, "在 qB 里开启「使用临时目录」并指到库外",
                   "Enable \"Use temp folder\" in qB and point it outside the library"))
    temp = prefs.get("temp_path") or ""
    sp, dl = download_paths(cfg)
    mapped = map_path(temp, sp, dl)
    cand = os.path.normcase(os.path.normpath(local_path(mapped)))
    for root in roots:
        r = os.path.normcase(os.path.normpath(local_path(root)))
        if cand == r or cand.startswith(r.rstrip(os.sep) + os.sep):
            return (False,
                    t_(ctx, "qB 临时目录 " + temp + " 在库路径内，半成品会被扫进库",
                       "temp_path " + temp + " sits inside the library; partial files get scanned"),
                    t_(ctx, "把 qB 的临时目录挪到库外（当前库路径 " + ", ".join(roots[:2]) + "）",
                       "Move qB's temp folder outside the library (library: "
                       + ", ".join(roots[:2]) + ")"))
    return True, f"temp={temp}", ""


# ─── 捕获 ────────────────────────────────────────────────────────────────

CAPTURE_QUERY = """
query($n: Int) {
  findScenes(scene_filter: {file_count: {value: 0, modifier: EQUALS}},
             filter: {per_page: $n, sort: "created_at", direction: DESC}) {
    count
    scenes {
      id title code details date created_at rating100 organized
      paths { screenshot }
      studio { name }
      performers { name }
      tags { name }
      stash_ids { endpoint stash_id }
    }
  }
}
"""

# Stash 把时长挂在文件上，补档场景恰好没有文件 —— 拿不到就不显示，插件不去
# stash-box 问：索引器搜索与按需取 .torrent 是插件唯一的两条对外访问。

# Statuses that still belong to a task the plugin is driving. A library scan
# that links the file first must not erase their record halfway through.
INFLIGHT_STATUSES = ("pushed", "downloaded", "importing")
# Statuses a manual ignore can go back to; anything else restores as captured.
RESTORE_STATUSES = ("captured", "no_result", "low_confidence", "matched")
# Records checked per capture pass for "file arrived" / "scene deleted".
PRUNE_BATCH = 50

SCENE_FILES_QUERY = """
query($ids: [ID!]!) {
  findScenes(ids: $ids, filter: {per_page: 100}) {
    scenes { id files { id } }
  }
}
"""


def do_capture(ctx):
    st = load_state(ctx)
    sync_pipeline(ctx, st)
    limit = int(ctx.arg("limit", 300) or 300)
    total, scenes = capture_scenes(ctx, st, limit)
    save_state(ctx, st)
    counts = {}
    for s in scenes:
        counts[s["status"]] = counts.get(s["status"], 0) + 1
    return {"total": total, "scenes": scenes, "counts": counts}


def _scene_exists(ctx, sid):
    """False only when Stash answers that the scene is gone.

    A query error keeps the record: dropping a scene from state because Stash
    hiccuped would lose its search history and the pushed task.
    """
    try:
        data = ctx.gql("query($id:ID!){findScene(id:$id){id}}", {"id": str(sid)})
    except Exception:
        return True
    return bool(data.get("findScene"))


def capture_scenes(ctx, st, limit=300):
    """Refresh the empty-scene list and fold it into state. Returns (total, rows)."""
    data = ctx.gql(CAPTURE_QUERY, {"n": limit})
    node = data.get("findScenes") or {}
    keep = []
    for s in node.get("scenes") or []:
        sid = str(s.get("id"))
        rec = st["scenes"].setdefault(sid, {"id": sid, "status": "captured"})
        if s.get("code"):
            rec["code"] = s["code"]
        if s.get("title"):
            rec["title"] = s["title"]
        if s.get("date"):
            rec["date"] = s["date"]
        if s.get("details"):
            rec["details"] = s["details"]
        if s.get("rating100"):
            rec["rating"] = s["rating100"]
        if s.get("organized"):
            rec["organized"] = True
        names = [t.get("name") for t in (s.get("tags") or []) if t.get("name")]
        if names:
            rec["tags"] = names[:12]
        shot = rel_url((s.get("paths") or {}).get("screenshot") or "")
        if shot:
            rec["shot"] = shot
        ids = [{"endpoint": (x.get("endpoint") or "").strip(),
                "stash_id": (x.get("stash_id") or "").strip()}
               for x in (s.get("stash_ids") or [])
               if (x.get("endpoint") or "").strip() and (x.get("stash_id") or "").strip()]
        if ids:
            rec["stashIds"] = ids
        status = rec.get("status") or "captured"
        if status == "imported":
            continue
        # Records written before the rules drove the status carry no screening
        # summary; judge them now so the Results tab never lists a scene with
        # nothing passing.
        if rec.get("candidates") and not rec.get("screen") and status not in (
                "pushed", "downloaded", "importing", "ignored"):
            screen_scene(st, sid)
            status = rec.get("status") or status
        keep.append((sid, s, rec, status))

    # Housekeeping: a record is dead once the scene has a file (filled by the
    # plugin, another plugin or a manual scan) or the scene is gone from Stash.
    # Records for a task the plugin is still driving only go when the scene
    # itself disappears -- a scan that grabs the file first must not erase the
    # import record. Imported records are the Done list: history, never swept.
    #
    # The empty-scene list is capped, so absence from it proves nothing on a
    # big library. Instead verify a rotating slice per pass with one batched
    # query; the oldest checked go first.
    seen = {sid for sid, _s, _rec, _status in keep}
    pool = [(int(rec.get("chkAt") or 0), sid)
            for sid, rec in st["scenes"].items()
            if sid not in seen and rec.get("status") != "imported"]
    pool.sort()
    pool = pool[:PRUNE_BATCH]
    if pool:
        ids = [sid for _at, sid in pool]
        have = None
        try:
            got = ctx.gql(SCENE_FILES_QUERY, {"ids": ids})
            rows = (got.get("findScenes") or {}).get("scenes") or []
            have = {str(r.get("id")): bool(r.get("files")) for r in rows}
        except Exception:
            have = None      # a query hiccup must not prune anything
        if have is not None:
            now = int(time.time())
            for _at, sid in pool:
                rec = st["scenes"].get(sid) or {}
                if sid not in have:
                    # Stash no longer knows this scene
                    drop_scene_torrents(ctx, rec)
                    st["scenes"].pop(sid, None)
                    continue
                if not have[sid]:
                    rec["chkAt"] = now
                    continue
                if rec.get("status") in INFLIGHT_STATUSES:
                    # File linked by something else while we still hold the
                    # task: keep the record so the import/merge can finish.
                    rec["chkAt"] = now
                    continue
                drop_scene_torrents(ctx, rec)
                st["scenes"].pop(sid, None)

    scenes = []
    for sid, s, rec, status in keep:
        scenes.append({
            "id": sid,
            "code": rec.get("code") or "",
            "query": rec.get("query") or "",
            "queryKind": rec.get("queryKind") or "",
            "title": rec.get("title") or "",
            "date": rec.get("date") or "",
            "details": rec.get("details") or "",
            "rating": int(rec.get("rating") or 0),
            "organized": bool(rec.get("organized")),
            "tags": rec.get("tags") or [],
            "shot": rel_url(rec.get("shot") or ""),
            "createdAt": s.get("created_at") or "",
            "studio": ((s.get("studio") or {}).get("name") or ""),
            "performers": [p.get("name") for p in (s.get("performers") or [])],
            "status": status,
            "attempts": int(rec.get("attempts") or 0),
            "searchedAt": int(rec.get("searchedAt") or 0),
            "nextSearchAt": next_search_at(rec) if status in ("no_result", "captured") else 0,
            "screen": rec.get("screen") or None,
            "candidates": rec.get("candidates") or [],
            "chosen": rec.get("chosen") or None,
            "hold": bool(rec.get("holdAt")),
            # 磁力推完复核不通过的那一条：hash / 命中规则 / 时间，卡片上要能说
            # 「已否决」并解释为什么，弹窗也不再是一条空白记录
            "reject": rec.get("rejected") or None,
            # 进入「搁置」的时间：新记录写 parkedAt，老记录退回 holdAt
            "parkedAt": int(rec.get("parkedAt") or rec.get("holdAt") or 0),
            "src": rec.get("src") or "",
            "lastChosen": rec.get("lastChosen") or None,
            "error": rec.get("error") or "",
            # 补取进度：卡片只说「无清单」，原因放 tooltip；不新增弹窗行
            "topup": _topup_view(rec),
        })
    return node.get("count") or 0, scenes


def _topup_view(rec):
    """给前端的补取摘要：只带卡片/角标要用的几个数，不发整份分类计数。"""
    tp = rec.get("topup") or {}
    held = rec.get("holdReason") == "no_content"
    if not tp and not held:
        return None
    fails = tp.get("fails") or {}
    return {
        "phase": "held" if held else "idle",
        "per": int(tp.get("per") or 0),
        "tried": sum(int(v or 0) for v in fails.values()),
        "runs": int(tp.get("runs") or 0),
        # 原因码：no_peers / export_failed / indexer / error / no_meta
        "why": tp.get("why") or "",
        "reason": "no_content" if held else "",
    }


def _id_list(v):
    """A multi-select arrives either as a list or as one comma-joined string."""
    if isinstance(v, list):
        return [str(x).strip() for x in v if str(x).strip()]
    if isinstance(v, dict):
        return _id_list(v.get("str") or v.get("list") or "")
    s = str(v or "").strip()
    return [x.strip() for x in s.split(",") if x.strip()]


def _shelve(rec):
    """Park a scene whose torrent the user removed by hand.

    It leaves both queues -- auto search only walks captured / no_result /
    low_confidence, auto push only walks matched -- and keeps holdAt so a
    later restore still will not push it on its own.
    """
    chosen = rec.get("chosen") or {}
    title = str(chosen.get("title") or "").strip()
    if title:
        rec["lastChosen"] = {
            "title": title,
            "size": int(chosen.get("size") or 0),
            "indexer": chosen.get("indexer") or "",
            "at": int(time.time()),
        }
    rec.pop("chosen", None)
    rec.pop("pushedAt", None)
    rec["status"] = "ignored"
    rec["src"] = "removed"
    rec["holdAt"] = int(time.time())
    rec["parkedAt"] = int(time.time())


def _park(rec):
    """Manual ignore: remember the status to come back to."""
    prev = rec.get("status")
    if prev in RESTORE_STATUSES:
        rec["prevStatus"] = prev
    rec["status"] = "ignored"
    rec["src"] = "manual"
    rec["parkedAt"] = int(time.time())


def _unpark(rec):
    """Restore a parked scene: back to where it was, but never auto-pushed."""
    prev = rec.get("prevStatus")
    if rec.get("src") == "removed" or prev not in RESTORE_STATUSES:
        rec["status"] = "matched" if rec.get("candidates") else "captured"
    else:
        rec["status"] = prev
    rec.pop("prevStatus", None)
    rec["src"] = "restored"
    rec["holdAt"] = int(time.time())


def do_ignore(ctx):
    st = load_state(ctx)
    if str(ctx.arg("action", "") or "").strip().lower() == "restore_all":
        n = 0
        for rec in st["scenes"].values():
            if rec.get("status") == "ignored":
                _unpark(rec)
                n += 1
        if n:
            save_state(ctx, st)
        return {"ok": True, "count": n}
    ids = _id_list(ctx.arg("ids"))
    if ids:
        restore = str(ctx.arg("restore", "") or "").strip().lower() in ("1", "true", "yes")
        n = 0
        for sid in ids:
            rec = st["scenes"].get(sid)
            if not rec:
                continue
            if restore:
                if rec.get("status") != "ignored":
                    continue
                _unpark(rec)
            else:
                if rec.get("status") == "ignored":
                    continue
                _park(rec)
            n += 1
        if n:
            save_state(ctx, st)
        return {"ok": True, "count": n, "status": "captured" if restore else "ignored"}
    sid = str(ctx.arg("sceneId"))
    restore = str(ctx.arg("restore", "") or "").strip().lower() in ("1", "true", "yes")
    rec = st["scenes"].setdefault(sid, {})
    if restore and rec.get("status") == "ignored":
        _unpark(rec)
    elif not restore:
        _park(rec)
    save_state(ctx, st)
    return {"ok": True, "sceneId": sid, "status": rec.get("status")}


def do_done(ctx):
    """Forget imported scenes so the Done tab can be emptied.

    Only the record goes: the scene itself now has files, so the next capture
    pass will not pick it up again.
    """
    st = load_state(ctx)
    if str(ctx.arg("action", "") or "").strip().lower() != "clear":
        raise RuntimeError("unknown action")
    ids = set(_id_list(ctx.arg("ids")))
    gone = [sid for sid, rec in st["scenes"].items()
            if rec.get("status") == "imported" and (not ids or sid in ids)]
    for sid in gone:
        drop_scene_torrents(ctx, st["scenes"].get(sid))
        st["scenes"].pop(sid, None)
    if gone:
        save_state(ctx, st)
    return {"ok": True, "count": len(gone)}


# ─── 搜索 ────────────────────────────────────────────────────────────────

def looks_like_code(code):
    """Whether a scene's `code` is worth searching for.

    Not every code is one: a scene scraped from a site that only exposes an
    external id carries values like `japanhdv.com-6097`, and searching those
    returns unrelated releases. Only the certain non-codes are rejected here --
    a JAV code can be `n1234` or plain digits, so requiring the `ABC-123` shape
    would drop real ones.
    """
    s = (code or "").strip()
    if not s or len(s) > 24:
        return False
    if re.search(r"[\s.]", s):
        return False
    return not re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-", s, re.I)


def seed_date(value):
    """`2026-11-04` -> `26 11 04`: the way western release names spell the date."""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", (value or "").strip())
    if not m:
        return ""
    return m.group(1)[2:] + " " + m.group(2) + " " + m.group(3)


def search_terms(scene):
    """Queries to try in order, narrowest first, as (kind, text).

    A real code is a precise key and wins outright: JAV release names carry it
    and none of the western terms below appear in them, so a coded scene only
    gets its title as a fallback.

    Western (stashdb) scenes carry no code and their release names read
    `StudioName 26 11 04 Performer`, so studio + performer is the narrowest key
    there, date + performer comes next, and the title last -- it is often not
    in the filename at all. Both western terms need a Latin performer name;
    on a Japanese one they only cost a query.
    """
    code = (scene.get("code") or "").strip()
    title = " ".join((scene.get("title") or "").split())
    date = (scene.get("date") or "").strip()
    studio = ((scene.get("studio") or {}).get("name") or "").strip()
    names = []
    for p in (scene.get("performers") or []):
        if isinstance(p, dict):
            name, gender = (p.get("name") or "").strip(), (p.get("gender") or "").upper()
        else:
            name, gender = (p or "").strip(), ""
        if name:
            names.append((name, gender))
    # One name, not two: release names list the lead, and indexers AND their
    # tokens, so a second performer turns a hit into a miss. Female first --
    # that is who the filenames name, and all-gay scenes fall back to the first.
    lead = [n for n, g in names if g in ("FEMALE", "TRANSGENDER_FEMALE")]
    perf = lead[0] if lead else (names[0][0] if names else "")
    terms = []

    def add(kind, t):
        t = " ".join(t.split())
        if t and t.lower() not in [x.lower() for _, x in terms]:
            terms.append((kind, t))

    if code and looks_like_code(code):
        add("code", code)
        if title:
            add("title", " ".join(title.split()[:8]))
        return terms

    latin = bool(re.search(r"[A-Za-z]", perf))
    if latin and studio:
        add("studio_perf", studio + " " + perf)
    day = seed_date(date)
    if latin and day:
        add("date_perf", day + " " + perf)
    if title:
        add("title", " ".join(title.split()[:8]))
    if not terms and code:
        add("code", code)
    return terms


def do_search(ctx):
    if pipeline_kind(ctx.config()) == "whisparr":
        raise RuntimeError(t_(ctx, "Whisparr 模式下不用搜索", "Search is not used in Whisparr mode"))
    st = load_state(ctx)
    sid = str(ctx.arg("sceneId"))
    status, cands, best = search_scene(ctx, st, sid)
    # 搜索保持即时；缺清单的候选交给后台队列（K48）：结果先落 job 文件，
    # 由 worker 的 tick 合并进 state 再重判，前端只看进度条。
    job = enqueue_prefetch(ctx, st, sid)
    save_state(ctx, st)
    if job.get("total"):
        _ensure_worker(ctx)
    rec = st["scenes"][sid]
    return {"sceneId": sid, "query": rec.get("query") or "",
            "candidates": cands, "status": rec.get("status") or status,
            "bestScore": best, "screen": rec.get("screen") or {},
            "prefetch": job, "prefetchError": ""}


def screen_scene(st, sid):
    """Judge every candidate against the rules and set the scene's status.

    `matched` means at least one candidate passed every rule, and that is the
    only thing the Results tab shows -- so nothing waits there for a human to
    re-judge what the rules already rejected. A scene whose candidates all
    failed goes back to `no_result` and is retried on the backoff schedule.
    """
    rec = st["scenes"].get(sid) or {}
    rules = get_rules(st)
    parsed, _ = parse_rules(rules["text"])
    cache = st.get("content") or {}
    counts = {"pass": 0, "pending": 0, "unknown": 0, "fail": 0}
    for c in rec.get("candidates") or []:
        content = cache.get(content_key(c))
        verdict, failed, _unknown = candidate_verdict(c, content, parsed)
        c["verdict"] = verdict
        # Ranking is re-derived here as well, because the "latest address"
        # preference needs the file list, which only exists after a prefetch.
        c["score"] = rank_score(rec.get("code") or "", rec.get("date") or "",
                                c, content, rules,
                                rec.get("query") or rec.get("title") or "")
        c["tag"] = cand_suffix(c, content, rules)
        # Own key: `magnet` already holds the magnet URL and the push path
        # reads it when the .torrent download fails.
        c["isMagnet"] = cand_is_magnet(c, content)
        # 清单是「搜索后预取」拿到的（不是索引器给的种子）：候选行要能标出来
        c["prefetched"] = bool(content and content.get("src") == "prefetch")
        # 清单已经到手，「未筛选」这个名字就不成立了
        if content and content.get("files"):
            c.pop("overQuota", None)
        # Kept so the detail popup can say which rule killed a candidate
        # instead of only that it was killed.
        if failed:
            c["failed"] = failed
        else:
            c.pop("failed", None)
        counts[verdict] = counts.get(verdict, 0) + 1
    if counts["pass"] or counts["pending"]:
        status = "matched"
    elif counts["unknown"]:
        status = "low_confidence"
    else:
        status = "no_result"
    rec["screen"] = {"pass": counts["pass"], "pending": counts["pending"],
                     "unknown": counts["unknown"], "fail": counts["fail"],
                     "at": int(time.time())}
    # Never walk a scene backwards once it is on its way into the library.
    if rec.get("status") not in ("pushed", "downloaded", "importing", "imported", "ignored"):
        rec["status"] = status
    return status, counts


def search_scene(ctx, st, sid, paced=False):
    """Search one scene and record the result. Returns (status, candidates, best).

    `paced` is set only by the automated round: a query the user just clicked
    should not sit behind the interval, but it still counts towards the cap."""
    cfg = ctx.config()
    data = ctx.gql("""
    query($id: ID!) {
      findScene(id: $id) {
        id title code date
        studio { name }
        performers { name gender }
      }
    }""", {"id": sid})
    scene = data.get("findScene") or {}
    terms = search_terms(scene)
    if not terms:
        raise RuntimeError(t_(ctx, "该场景没有番号也没有标题，无法搜索", "No code or title to search for"))
    code = scene.get("code") or ""
    date = scene.get("date") or ""
    qkind, query = terms[0]
    results = []
    ctrl = get_control(st)
    for kind, term in terms:
        # 一个场景最多退三个搜索词，每个都是对索引器的一次真实查询：
        # 逐次等间隔、逐次计数，否则「每小时 N 次」只是场景数的一半不到。
        if paced:
            pace_search(st, ctrl)
        qkind, query = kind, term
        try:
            results = indexer_search(cfg, term, net_timeout(cfg))
        except IndexerError as e:
            # 配额用尽、密钥失效、站点挂了：换下一个搜索词只会撞同一个错，
            # 所以不继续退档，直接把原因抛上去（不是「没搜到」）
            raise e.localized(ctx.zh)
        finally:
            mark_search(st)
        if results:
            break
    # A stranger is worse than nothing: the rules judge size, seeders and file
    # counts, none of which can tell one scene from another, so a release that
    # shares no identity token with what was searched for is dropped here.
    # 这里只做「优先命中」，不做淘汰：欧美场景的 release 名常常不含片名，
    # 一条都不命中时仍保留原列表。垃圾挡在查询那一层（cat=6000）。
    results = [r for r in results
               if title_score(code, r["title"], date, query) > 0] or results
    # dedupe by infohash, keep the healthiest. Magnet-only indexers report no
    # hash, so fall back to a normalised title -- otherwise the same release
    # shows up once per mirror.
    by_hash = {}
    for r in results:
        key = r["infohash"] or re.sub(r"[^a-z0-9]+", "", (r["title"] or "").lower()) or r["link"]
        cur = by_hash.get(key)
        if not cur or r["seeders"] > cur["seeders"]:
            by_hash[key] = r
    cands = sorted(by_hash.values(), key=lambda r: (-r["seeders"], -r["size"]))
    for c in cands:
        c["sizeText"] = human_size(c["size"])
        c["score"] = title_score(code, c["title"], date, query)
        c.pop("verdict", None)
    best = max((c["score"] for c in cands), default=0.0)
    prev = st["scenes"].get(sid) or {}
    rec = st["scenes"].setdefault(sid, {"id": sid})
    rec.update({
        "id": sid,
        "code": code,
        "title": scene.get("title") or "",
        "date": date,
        "query": query,
        "queryKind": qkind,
        "candidates": cands[:40],
        "searchedAt": int(time.time()),
        "attempts": int(prev.get("attempts") or 0) + 1,
        "error": "",
    })
    # 新一轮搜索＝再给一次机会：上次补取不到清单留下的搁置要解开，否则新资源
    # 永远进不了自动推送；本轮补取计数也一并清零（用户 2026-12-04 口径）。
    if rec.get("holdReason"):
        rec.pop("holdAt", None)
    rec.pop("holdReason", None)
    rec.pop("topup", None)
    screen_scene(st, sid)
    return rec["status"], rec["candidates"], best


def next_search_at(rec):
    """no_result retries back off; a hammered indexer bans the whole instance."""
    n = int(rec.get("attempts") or 0)
    if n <= 0:
        return 0
    step = BACKOFF[min(n - 1, len(BACKOFF) - 1)]
    return int(rec.get("searchedAt") or 0) + step + (scene_jitter(rec) if step == BACKOFF[-1] else 0)


def scene_jitter(rec):
    """Up to an hour, derived from the id so it stays put between ticks.

    Without it every scene that missed on the same day comes due on the same
    second, and the daily retry turns into one burst of queries."""
    try:
        return int(rec.get("id") or 0) % 3600
    except Exception:
        return 0


def search_wait(st, ctrl, now=None):
    """Seconds until the next indexer query is allowed; None = hourly cap hit."""
    now = int(now or time.time())
    s = st.setdefault("search", {})
    gap = int(ctrl.get("searchGap") or 0)
    if gap:
        wait = int(s.get("last") or 0) + gap - now
        if wait > 0:
            return wait
    per_hour = int(ctrl.get("searchPerHour") or 0)
    if per_hour > 0:
        hits = [t for t in (s.get("hits") or []) if now - int(t) < 3600]
        s["hits"] = hits
        if len(hits) >= per_hour:
            return None
    return 0


def mark_search(st, now=None):
    now = int(now or time.time())
    s = st.setdefault("search", {})
    s["last"] = now
    s["hits"] = [t for t in (s.get("hits") or []) if now - int(t) < 3600] + [now]


def pace_search(st, ctrl):
    """Sleep until the gap since the previous query has passed.

    The hourly cap is checked once per scene, not here: stopping halfway
    through a scene's terms records a partial search and burns a retry slot."""
    wait = search_wait(st, ctrl)
    if wait:
        time.sleep(wait)


def search_status(st):
    now = int(time.time())
    s = st.get("search") or {}
    return {"last": int(s.get("last") or 0),
            "hour": len([t for t in (s.get("hits") or []) if now - int(t) < 3600])}


# ─── 规则与清单预检 ──────────────────────────────────────────────────────

CONTENT_TTL = 45 * 86400
# A failed fetch is kept so a slow indexer is not hit again on every tick, but
# for hours, not weeks: one timeout used to freeze that candidate for 45 days.
ERROR_TTL = 6 * 3600


def do_rules(ctx):
    st = load_state(ctx)
    if str(ctx.arg("save", "") or "").strip().lower() in ("1", "true", "yes"):
        st["rules"] = {
            "text": str(ctx.arg("text", DEFAULT_RULE_TEXT) or ""),
            "fileSelect": str(ctx.arg("fileSelect", DEFAULT_FILE_SELECT) or ""),
            "fileExclude": str(ctx.arg("fileExclude", DEFAULT_FILE_EXCLUDE) or ""),
            "fileMinShare": float(ctx.arg("fileMinShare", DEFAULT_FILE_MIN_SHARE) or 0),
            "unknown": str(ctx.arg("unknown", "ask") or "ask").lower(),
            "preferSuffix": _truthy(ctx.arg("preferSuffix", ""), False),
            "preferAdFile": _truthy(ctx.arg("preferAdFile", ""), False),
            "suffixList": pref_tokens(ctx.arg("suffixList", DEFAULT_SUFFIX_LIST)),
            "adFileList": pref_tokens(ctx.arg("adFileList", DEFAULT_ADFILE_LIST)),
            "prefetchLevel": str(ctx.arg("prefetchLevel", "normal") or "normal").lower(),
            "fallbackVerify": _truthy(ctx.arg("fallbackVerify", ""), False),
            "fallbackCount": _clamp_int(ctx.arg("fallbackCount", 2), 2, 1, 5),
        }
        save_state(ctx, st, own=OWN_RULES)
        # Re-judge everything still in flight so the saved rules take effect on
        # the Results tab immediately instead of on the next search. Reload
        # first: the rules are already on disk, and this writer must not push
        # its own older view of the scenes over a tick that just ran.
        st = load_state(ctx)
        for sid, rec in st["scenes"].items():
            if rec.get("status") in ("pushed", "downloaded", "importing", "imported", "ignored"):
                continue
            if rec.get("candidates"):
                screen_scene(st, sid)
        save_state(ctx, st)
    rules = get_rules(st)
    _, errors = parse_rules(rules["text"])
    return {"rules": rules, "errors": errors, "defaults": default_rules()}


MAGNET_PREFETCH = 2        # 手动「补清单」时最多取几颗磁力（按 score 取前几颗）
MAGNET_PREFETCH_MAX = 5

# ─── 取清单队列（K48）─────────────────────────────────────────────────
# 搜索保持即时，清单交给后台：结果只写 job 文件，由 tick 合并进 state 并重判。
# 这样既不占 GraphQL 的几十秒预算，也不会和页面手动操作抢 state.json。
PREFETCH_JOB = "prefetch_jobs.json"
# 取清单强度：高级筛选里的三档预设。默认 normal 与旧常量完全一致，老配置
# 升级后行为不变；用户 2026-12-04 定：不给 5 个输入框，只给这一档下拉。
PREFETCH_PRESETS = {
    "light":  {"items": 12, "magnets": 4,  "itemTimeout": 6.0,  "budget": 90},
    "normal": {"items": 24, "magnets": 8,  "itemTimeout": 8.0,  "budget": 180},
    "deep":   {"items": 40, "magnets": 10, "itemTimeout": 10.0, "budget": 240},
}
PREFETCH_INTERVAL = 12        # 有任务时 worker 的轮询间隔（秒），不随档位变
HASH_LOCK_PREFETCH_WAIT = 1   # 预取等同一 hash 的锁：等不到就跳过这一颗（下轮再试）
HASH_LOCK_PUSH_WAIT = 20      # 手动推送等锁：用户愿意等，别把「在取清单」变成报错


def torrent_file(ctx, infohash):
    h = (infohash or "").strip().lower()
    if not h or not re.match(r"^[0-9a-f]{40}$", h):
        return ""
    return os.path.join(data_dir(ctx), "torrents", h + ".torrent")


def load_torrent(ctx, infohash):
    p = torrent_file(ctx, infohash)
    if not p:
        return None
    try:
        with open(p, "rb") as f:
            raw = f.read()
    except OSError:
        return None
    return raw if raw[:1] == b"d" else None


def save_torrent(ctx, infohash, raw):
    p = torrent_file(ctx, infohash)
    if not p or not raw:
        return ""
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, p)
    return p


def drop_torrent(ctx, infohash):
    p = torrent_file(ctx, infohash)
    if not p:
        return
    try:
        os.remove(p)
    except OSError:
        pass


def drop_scene_torrents(ctx, rec):
    """卡片离开插件（下载完成 / 清空 / 场景被删）时，预取的种子文件就没用了。
    只删插件自己写的 `plugin-data/.../torrents/`，不碰下载目录与库目录。"""
    for c in (rec or {}).get("candidates") or []:
        drop_torrent(ctx, c.get("infohash") or magnet_hash(c.get("magnet") or ""))


def clear_torrents(ctx):
    """整份 content 缓存被清掉时（切换管线等），种子文件跟着清。"""
    d = os.path.join(data_dir(ctx), "torrents")
    try:
        names = os.listdir(d)
    except OSError:
        return
    for n in names:
        try:
            os.remove(os.path.join(d, n))
        except OSError:
            pass


def prune_torrents(ctx, now=None):
    """种子文件跟着 content 缓存一起过期，否则目录只增不减。顺带扫一遍 hash
    锁文件：正被别的进程锁着的删不掉（Windows 会报占用），跳过就是。"""
    now = int(now or time.time())
    for sub in ("torrents", "locks"):
        d = os.path.join(data_dir(ctx), sub)
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for n in names:
            p = os.path.join(d, n)
            try:
                if now - int(os.path.getmtime(p)) > CONTENT_TTL:
                    os.remove(p)
            except OSError:
                pass


def magnet_only(cand):
    """索引器只给了磁力链接（没有可下载的 http 地址）。"""
    return bool(cand.get("magnet")) and not (cand.get("link") or "").startswith("http")


# ─── 同一 info-hash 的 qB 互斥 ───────────────────────────────────────────
# 预取的一条磁力会在 qB 上短暂存在（add → export → delete）；这期间若手动推
# 同一颗，两个流程会互相删对方的任务。锁按 hash 分文件，跨进程有效，进程被
# 杀由操作系统自动释放，不需要超时清理。

class HashBusy(RuntimeError):
    """同一 info-hash 正被另一条链路（预取 / 推送）占着。"""


def hash_lock_path(ctx, h):
    return os.path.join(data_dir(ctx), "locks", "h_" + str(h or "").lower() + ".lock")


def acquire_hash_lock(ctx, h, wait=HASH_LOCK_PREFETCH_WAIT):
    """拿不到返回 None，由调用方决定「跳过这一轮」还是「告诉用户稍后再试」。"""
    if not h:
        return None
    lk = RunLock(hash_lock_path(ctx, h))
    deadline = time.time() + max(0.0, float(wait))
    while True:
        if lk.acquire():
            try:
                os.utime(lk.path)       # 锁文件按 mtime 清理，持锁期间要让它是新的
            except OSError:
                pass
            return lk
        if time.time() >= deadline:
            return None
        time.sleep(0.1)


def release_hash_lock(lk):
    if lk:
        lk.release()


def fetch_magnet_content(ctx, cand, budget=8.0, lock_wait=None, meta=None):
    """把磁力解析成清单，返回 content；不碰 state。

    后面的取清单队列是后台任务，结果先落在 job 文件里，由 tick 统一合并；
    这里如果顺手写 state，就会和页面上的手动操作互相覆盖。

    `meta["reason"]` 回带失败原因（no_peers / export_failed / no_meta），上层
    写进 content 缓存，前端才能说清「为什么没清单」，而不是一句 prefetch failed。
    """
    meta = meta if meta is not None else {}
    h = (cand.get("infohash") or magnet_hash(cand.get("magnet") or "") or "").lower()
    magnet = cand.get("magnet") or ""
    if not h or not magnet:
        return None
    cached = load_torrent(ctx, h)
    if cached:
        content = content_from_torrent(cached)
        content["src"] = "prefetch"
        return content
    qb = make_downloader(ctx.config())
    if not hasattr(qb, "export_torrent"):
        return None                       # Motrix 没有磁力解析能力
    # 同一颗磁力在 qB 上的「临时任务」生命周期要独占：这期间手动推同一颗，
    # 会在 delete 那一步把用户刚建的任务删掉。
    lock = acquire_hash_lock(
        ctx, h, wait=HASH_LOCK_PREFETCH_WAIT if lock_wait is None else lock_wait)
    if not lock:
        raise HashBusy(h)
    try:
        qb.login()
        # 同 hash 已经在下载器里 = 用户自己的任务（或别的链路推的），删不得；
        # 但清单可以只读拿：直接导出种子，不建任务、不删任务，零副作用。
        try:
            if qb.info([h]):
                raw = None
                try:
                    raw = qb.export_torrent(h)
                except Exception:
                    raw = None
                if not raw:
                    meta["reason"] = "export_failed"
                    return None
                save_torrent(ctx, h, raw)
                content = content_from_torrent(raw)
                content["src"] = "prefetch"
                return content
        except Exception:
            pass
        cfg = ctx.config()
        s = settings_view(cfg, load_settings(ctx))
        savepath = s["savePath"] or "/downloads"
        tags = ",".join(push_tags(s["pushTags"])) if s.get("pushTagsOn") else ""
        category = (s.get("pushCategory") or "").strip() or DEFAULT_CATEGORY
        if hasattr(qb, "ensure_category"):
            qb.ensure_category(category)
        hh = qb.add_magnet(magnet, savepath, tags, category=category)
        raw = None
        try:
            if _wait_files(qb, hh, timeout=budget):
                try:
                    raw = qb.export_torrent(hh)
                except Exception:
                    raw = None
                if not raw:
                    meta["reason"] = "export_failed"
            else:
                # 预算内没等到元数据：死种 / 冷种 / 没有 peers，先归一类
                meta["reason"] = "no_peers"
        finally:
            # 这次任务只为拿清单：元数据到手（或等不到）就删，连已下字节一起
            try:
                qb.delete(hh, delete_files=True)
            except Exception:
                pass
    finally:
        release_hash_lock(lock)
    if not raw:
        meta.setdefault("reason", "no_meta")
        return None
    save_torrent(ctx, h, raw)
    content = content_from_torrent(raw)
    content["src"] = "prefetch"
    return content


def prefetch_magnet(ctx, st, cand, budget=8.0):
    """同步版本：拿清单并直接写进 state（手动补清单的旧路径仍在用）。"""
    try:
        content = fetch_magnet_content(ctx, cand, budget=budget)
    except HashBusy:
        return False
    if not content:
        return False
    st.setdefault("content", {})[content_key(cand)] = content
    cand["prefetched"] = True
    return True


# ─── 取清单队列：搜索后由后台逐颗补清单 ────────────────────────────────

def prefetch_jobs_path(ctx):
    return os.path.join(data_dir(ctx), PREFETCH_JOB)


def load_jobs(ctx):
    try:
        with io.open(prefetch_jobs_path(ctx), "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def save_jobs(ctx, jobs):
    p = prefetch_jobs_path(ctx)
    tmp = p + ".tmp"
    try:
        with io.open(tmp, "w", encoding="utf-8") as f:
            json.dump(jobs, f, ensure_ascii=False)
            f.flush()
        os.replace(tmp, p)
    except OSError:
        pass


def prefetch_pending(ctx):
    """队列里还有没跑完的场景 —— worker 与 tick 的「不算空闲」依据。"""
    for j in load_jobs(ctx).values():
        if j.get("status") == "running":
            return True
    return False


def job_running(ctx, sid):
    return (load_jobs(ctx).get(str(sid)) or {}).get("status") == "running"


def prefetch_limits(rules):
    """当前「取清单强度」对应的四个数：队列上限 / 磁力上限 / 单颗时限 / 场景预算。"""
    name = str((rules or {}).get("prefetchLevel") or "normal").lower()
    return PREFETCH_PRESETS.get(name) or PREFETCH_PRESETS["normal"]


def enqueue_prefetch(ctx, st, sid, retry=False):
    """把还缺清单的候选排进队列。只写 job 文件，不改 state。"""
    rec = st["scenes"].get(sid) or {}
    cands = rec.get("candidates") or []
    cache = st.get("content") or {}
    rows = []
    for c in cands:
        # 名额每轮重算：先把上一轮的「未筛选」擦掉，否则清单到手了还挂着
        c.pop("overQuota", None)
        k = content_key(c)
        if not k:
            continue
        cached = cache.get(k)
        if cached is not None:
            if not cached.get("error"):
                continue
            # 失败过的：同一轮搜索里不再试（死种、档位都一样）；换了一轮
            # 搜索（searchedAt 变新）才允许再试一次，资源复活也能自己回来。
            if not retry and int(cached.get("at") or 0) >= int(rec.get("searchedAt") or 0):
                continue
        if magnet_only(c):
            if not (c.get("magnet") or ""):
                continue
            rows.append(("magnet", c))
        elif (c.get("link") or "").startswith("http"):
            rows.append(("http", c))
    # 分数高的先取：预算先花在最可能入选的那几颗上
    rows.sort(key=lambda r: (-(float(r[1].get("score") or 0)),
                             -(int(r[1].get("seeders") or 0))))
    picked, nm = [], 0
    lim = prefetch_limits(get_rules(st))
    for kind, c in rows:
        if len(picked) >= lim["items"] or (kind == "magnet" and nm >= lim["magnets"]):
            # 名额之外：不排队，但要标出来。以前这里静默跳过，候选就永远停在
            # 「待确认」里装死，用户也看不出是「没轮到」还是「取不到」。
            c["overQuota"] = True
            continue
        if kind == "magnet":
            nm += 1
        picked.append((kind, c))
    jobs = load_jobs(ctx)
    now = int(time.time())
    # 收掉旧账：完成超过 10 分钟的直接丢，队列只留活的和刚跑完的
    for k in [k for k, v in jobs.items()
              if v.get("status") != "running"
              and now - int(v.get("finishedAt") or v.get("createdAt") or 0) > 600]:
        jobs.pop(k, None)
    if not picked:
        jobs.pop(sid, None)
        save_jobs(ctx, jobs)
        return {"sid": sid, "total": 0, "done": 0, "status": "done"}
    items = []
    for kind, c in picked:
        items.append({
            "key": content_key(c),
            "kind": kind,
            "link": (c.get("link") or "") if kind == "http" else "",
            "magnet": (c.get("magnet") or "") if kind == "magnet" else "",
            "infohash": (c.get("infohash") or magnet_hash(c.get("magnet") or "")
                         or "").lower(),
            "title": c.get("title") or "",
            "status": "pending",
        })
    jobs[sid] = {"sid": sid, "createdAt": now, "startedAt": 0,
                 "total": len(items), "done": 0, "failed": 0,
                 "status": "running", "mergedAt": 0, "items": items}
    save_jobs(ctx, jobs)
    return {"sid": sid, "total": len(items), "done": 0, "status": "running"}


def _job_fetch(ctx, it, timeout=8.0, meta=None):
    """取一颗清单。http 直接下 .torrent；纯磁力交给 qB 解析再导出。"""
    if it.get("kind") == "magnet":
        cand = {"magnet": it.get("magnet") or "", "infohash": it.get("infohash") or "",
                "title": it.get("title") or ""}
        return fetch_magnet_content(ctx, cand, budget=timeout, meta=meta)
    raw, _magnet = fetch_torrent(it.get("link") or "", timeout=max(2, int(timeout)))
    if not raw:
        if meta is not None:
            meta["reason"] = "indexer"
        return None
    content = content_from_torrent(raw)
    content["src"] = "prefetch"
    return content


def merge_job(ctx, st, sid, job, jobs):
    """把 job 里已取到的清单合并进 state，并重判这个场景一次。

    合并是幂等的：只有合并成功、state 落盘之后才写 `merged` 标记，
    进程在中间被杀掉也只是下一轮再合并一遍同样的内容。
    """
    todo = [it for it in job.get("items") or []
            if it.get("status") == "ok" and not it.get("merged") and it.get("content")]
    fails = [it for it in job.get("items") or []
             if it.get("status") == "fail" and not it.get("merged")]
    if not todo and not fails:
        return 0
    cache = st.setdefault("content", {})
    for it in todo:
        cache[it["key"]] = it["content"]
    for it in fails:
        # 失败也记一笔：同一轮搜索里不再对同一颗死种重复排队；理由留着给前端
        cache[it["key"]] = {"error": it.get("error") or "prefetch failed",
                            "reason": it.get("reason") or "no_meta",
                            "at": int(it.get("at") or time.time()),
                            "prefetch": "failed"}
    rec = st["scenes"].get(sid)
    if rec and rec.get("candidates") and rec.get("status") not in (
            "pushed", "downloaded", "importing", "imported", "ignored"):
        screen_scene(st, sid)
    save_state(ctx, st)
    for it in todo + fails:
        it["merged"] = True
    job["mergedAt"] = int(time.time())
    save_jobs(ctx, jobs)
    return len(todo)


def run_prefetch_jobs(ctx, st, left=None):
    """一个 tick 能取多少取多少；每颗都先落 job 文件，不写 state。"""
    left = left or (lambda: 1.0)
    jobs = load_jobs(ctx)
    if not jobs:
        return []
    acts = []
    lim = prefetch_limits(get_rules(st))
    for sid in [s for s, j in jobs.items() if j.get("status") == "running"]:
        job = jobs[sid]
        rec = st["scenes"].get(sid)
        if not rec:
            job["status"] = "done"
            job["finishedAt"] = int(time.time())
            save_jobs(ctx, jobs)
            continue
        if not job.get("startedAt"):
            job["startedAt"] = int(time.time())
        over = time.time() - int(job["startedAt"]) > lim["budget"]
        for it in job.get("items") or []:
            if it.get("status") != "pending":
                continue
            if over or left() < lim["itemTimeout"] + 2:
                break
            err, meta = "", {}
            try:
                content = _job_fetch(ctx, it, timeout=lim["itemTimeout"], meta=meta)
            except HashBusy:
                # 同一颗正在被推送占着：不算失败、不记 6 小时，下一轮再试
                job["waiting"] = it.get("infohash") or ""
                save_jobs(ctx, jobs)
                break
            except Exception as e:
                content, err = None, _safe_text(str(e))[:120]
            it.pop("waiting", None)
            it["at"] = int(time.time())
            if content:
                it["status"], it["content"] = "ok", content
                job["done"] = int(job.get("done") or 0) + 1
            else:
                it["status"] = "fail"
                it["reason"] = meta.get("reason") or ("error" if err else "no_meta")
                it["error"] = err or it["reason"]
                job["failed"] = int(job.get("failed") or 0) + 1
            save_jobs(ctx, jobs)
        if over:
            # 单场景预算用完：剩下的收尾成 defer（不记失败、不进 6 小时缓存），
            # 下一轮搜索会重新入队，否则 job 永远停在 running 挡着推送门禁。
            deferred = 0
            for it in job.get("items") or []:
                if it.get("status") == "pending":
                    it["status"], it["error"] = "defer", "budget"
                    deferred += 1
            if deferred:
                save_jobs(ctx, jobs)
        if all(i.get("status") != "pending" for i in (job.get("items") or [])):
            job["status"] = "done"
            job.pop("waiting", None)
            job["finishedAt"] = int(time.time())
            save_jobs(ctx, jobs)
        merged = merge_job(ctx, st, sid, job, jobs)
        if merged:
            acts.append("lists:%s:%d" % (sid, merged))
        if job.get("status") == "done":
            acts.append("lists-done:%s" % sid)
        if left() < 10:
            break
    return acts


def _ensure_worker(ctx):
    """手动操作需要后台帮忙时，临时把守护拉起来；已经活着就复用。"""
    st = load_state(ctx)
    if daemon_status(st, ctx)["alive"]:
        return int((st.get("daemon") or {}).get("pid") or 0)
    try:
        return start_worker(ctx, st, want=False)
    except Exception:
        return 0


def do_prefetch_status(ctx):
    sid = str(ctx.arg("sceneId") or "")
    jobs = load_jobs(ctx)
    if sid:
        return {"ok": True, "job": jobs.get(sid),
                "pending": prefetch_pending(ctx)}
    return {"ok": True, "jobs": jobs, "pending": prefetch_pending(ctx)}


def do_prefetch(ctx):
    """「补清单」按钮：排进队列并拉起后台，结果由 tick 合并。

    以前这里同步取，一圈 10 秒、要前端反复调；现在队列化后页面只轮询进度，
    关掉页面也不影响取清单。
    """
    st = load_state(ctx)
    sid = str(ctx.arg("sceneId"))
    if str(ctx.arg("sync") or "").strip().lower() in ("1", "true", "yes"):
        # 试运行（规则预检）要立刻拿清单，不能等队列：走老的同步路径
        out = prefetch_scene(ctx, st, sid,
                             float(ctx.arg("budget") or 20),
                             retry=bool(ctx.arg("force")), magnets=MAGNET_PREFETCH)
        rec = st["scenes"].get(sid) or {}
        if rec.get("candidates") and rec.get("status") not in (
                "pushed", "downloaded", "importing", "imported", "ignored"):
            screen_scene(st, sid)
            out["status"] = rec.get("status")
        save_state(ctx, st)
        return out
    job = enqueue_prefetch(ctx, st, sid, retry=bool(ctx.arg("force")))
    save_state(ctx, st)
    if job.get("total"):
        _ensure_worker(ctx)
    rec = st["scenes"].get(sid) or {}
    return {"ok": True, "pending": job.get("total") or 0, "fetched": 0,
            "job": job, "status": rec.get("status") or ""}


def prefetch_scene(ctx, st, sid, budget=20, retry=False, magnets=0):
    """Pull .torrent files and cache their file lists. Bounded by a time budget
    so one slow indexer cannot push the operation past the proxy timeout.

    `magnets` > 0 also resolves magnet-only candidates: qB parses the magnet,
    the .torrent is exported and kept, the task is deleted. Those candidates
    get a file list *before* the push, so the content rules and the two ranking
    preferences apply to them like any torrent.
    """
    rec = st["scenes"].get(sid) or {}
    cands = rec.get("candidates") or []
    cache = st.setdefault("content", {})
    now = int(time.time())
    for k in [k for k, v in cache.items()
              if now - int(v.get("at") or 0)
              > (ERROR_TTL if v.get("error") else CONTENT_TTL)]:
        cache.pop(k, None)
    prune_torrents(ctx, now)
    deadline = time.time() + budget
    fetched = 0
    for c in cands:
        k = content_key(c)
        if not k or magnet_only(c):
            # 磁力走下面那条；也不要在这里写占位，否则以后永远读不到清单
            continue
        cached = cache.get(k)
        if cached is not None and not (retry and cached.get("error")):
            continue
        if not c.get("link"):
            continue
        left = deadline - time.time()
        if left < 3:
            break
        try:
            raw, magnet = fetch_torrent(c["link"], timeout=min(40, int(left)))
        except Exception as e:
            cache[k] = {"error": _safe_text(str(e))[:200], "at": now}
            save_state(ctx, st)
            fetched += 1
            continue
        cache[k] = content_from_torrent(raw) if raw else {"magnet": True, "at": now}
        # Persist per torrent: a proxy timeout kills this process mid-round and
        # everything fetched so far would be thrown away.
        save_state(ctx, st)
        fetched += 1
    if magnets:
        todo = sorted([c for c in cands
                       if magnet_only(c) and content_key(c)
                       and content_key(c) not in cache],
                      key=lambda c: -(c.get("score") or 0))[:max(1, min(int(magnets), MAGNET_PREFETCH_MAX))]
        for c in todo:
            left = deadline - time.time()
            if left < 4:
                break
            k = content_key(c)
            try:
                ok = prefetch_magnet(ctx, st, c, budget=min(8.0, left - 1))
            except Exception as e:
                ok = False
                cache[k] = {"error": _safe_text(str(e))[:200], "at": now,
                            "prefetch": "failed"}
            if ok:
                fetched += 1
            elif k not in cache:
                # 失败也要记一笔，否则每次搜索都重试同一颗死种
                cache[k] = {"error": "prefetch failed", "at": now,
                            "prefetch": "failed"}
            save_state(ctx, st)
            if not ok:
                continue
    pending = sum(1 for c in cands if content_key(c) and content_key(c) not in cache)
    return {"sceneId": sid, "fetched": fetched, "cached": len(cache), "pending": pending}


def do_eval_rules(ctx):
    """Dry run: how many candidates each rule kills, and what would be downloaded."""
    st = load_state(ctx)
    sid = str(ctx.arg("sceneId"))
    rules = get_rules(st)
    parsed, errors = parse_rules(rules["text"])
    rec = st["scenes"].get(sid) or {}
    cands = rec.get("candidates") or []
    cache = st.get("content") or {}
    counter = [{"line": r["line"], "text": r["text"], "pass": 0, "fail": 0, "unknown": 0}
               for r in parsed]
    rows = []
    pending = 0
    policy = rules["unknown"]
    for c in cands:
        content = cache.get(content_key(c))
        if content is None:
            pending += 1
        for i, r in enumerate(parsed):
            counter[i][eval_rule(r, c, content)] += 1
        verdict, failed, _unknown = candidate_verdict(c, content, parsed)
        c["verdict"] = verdict
        if verdict == "fail":
            outcome = "reject"
        elif verdict == "pending":
            # 磁力：推完当场复核，试算按「会推」算
            outcome = "verify"
        elif verdict == "unknown":
            outcome = {"allow": "pass", "reject": "reject"}.get(policy, "ask")
        else:
            outcome = "pass"
        row = {
            "title": c.get("title") or "",
            "indexer": c.get("indexer") or "",
            "size": c.get("size") or 0,
            "seeders": c.get("seeders") or 0,
            "score": c.get("score") or 0,
            "resolution": c.get("resolution") or "",
            "verdict": verdict,
            "outcome": outcome,
            "failed": failed[:3],
            "hasContent": _content_ok(content),
            "isMagnet": cand_is_magnet(c, content),
            "error": (content or {}).get("error") or "",
        }
        if _content_ok(content):
            row["select"] = pick_from_content(content, rules)
        rows.append(row)
    save_state(ctx, st)
    return {"sceneId": sid, "code": rec.get("code") or "", "rules": counter,
            "errors": errors, "candidates": rows, "pending": pending,
            "unknown": rules["unknown"]}


# ─── 推送 ────────────────────────────────────────────────────────────────

def do_push(ctx):
    st = load_state(ctx)
    sid = str(ctx.arg("sceneId"))
    idx = int(ctx.arg("index", 0) or 0)
    file_index = str(ctx.arg("fileIndex", "") or "").strip()
    out = push_scene(ctx, st, sid, idx, file_index)
    save_state(ctx, st)
    return out


def push_scene(ctx, st, sid, idx, file_index="", lock_wait=None):
    if pipeline_kind(ctx.config()) == "whisparr":
        return whisparr_push_scene(ctx, st, sid)
    cfg = ctx.config()
    s = settings_view(cfg, load_settings(ctx))
    rec = st["scenes"].get(sid) or {}
    cands = rec.get("candidates") or []
    if idx < 0 or idx >= len(cands):
        raise RuntimeError(t_(ctx, "候选不存在", "Candidate not found"))
    cand = cands[idx]

    qb = make_downloader(cfg)
    qb.login()

    # 候选可能三样都有：可下载的 link、真磁力 magnet、还有一种历史上被写成
    # magnet 的 http 代理地址（Prowlarr 3 对纯磁力索引器就是这样）。按
    # 种子 → 链接 → 磁力的顺序试，任何一步拿到结果就停。
    torrent_bytes, magnet = None, None
    # 预取留下的 .torrent：这颗磁力已经解析过，直接上传，不用第二次等元数据
    cached_raw = load_torrent(ctx, (cand.get("infohash")
                                   or magnet_hash(cand.get("magnet") or "") or "").lower())
    if cached_raw:
        torrent_bytes = cached_raw
    fallback_magnet = cand.get("magnet") or ""
    if fallback_magnet and not magnet_hash(fallback_magnet):
        fallback_magnet = ""          # 拿不到 hash 的「磁力」qB 也加不进去
    pending = [] if torrent_bytes else [
        u for u in (cand.get("link") or "", cand.get("magnet") or "")
        if u and not is_magnet(u)]
    for url in pending:
        try:
            torrent_bytes, magnet = fetch_torrent(url)
        except RuntimeError:
            if fallback_magnet:
                break                 # 手里有磁力了，别为了一个 500 直接失败
            raise
        if torrent_bytes or magnet:
            break
    if not torrent_bytes and not magnet:
        magnet = fallback_magnet
    if not torrent_bytes and not magnet:
        raise RuntimeError(t_(ctx, "该候选没有可用的种子或磁力链接", "No torrent or magnet for this candidate"))

    savepath = s["savePath"] or "/downloads"
    # No per-scene tag: qB keeps tag definitions forever, so one per scene left
    # a hundred unused labels behind after a hundred downloads. The category
    # already groups these tasks; a user-set tag list is the opt-in alternative.
    tags = ",".join(push_tags(s["pushTags"])) if s.get("pushTagsOn") else ""
    category = (s.get("pushCategory") or "").strip() or DEFAULT_CATEGORY
    if hasattr(qb, "ensure_category"):
        qb.ensure_category(category)
    rules = get_rules(st)
    kept = []
    lock_hash = (cand.get("infohash") or magnet_hash(cand.get("magnet") or "")
                 or (torrent_infohash(torrent_bytes) if torrent_bytes else ""))
    lock = acquire_hash_lock(
        ctx, lock_hash, wait=HASH_LOCK_PUSH_WAIT if lock_wait is None else lock_wait)
    if lock_hash and not lock:
        raise RuntimeError(t_(ctx, "这颗资源还在取清单，稍后再推",
                              "This torrent is still being prefetched; retry in a moment"))
    # 这个 hash 在下载器里本来就有任务 = 用户自己的（或别的插件推的）。复核失败
    # 时只能删自己建的那一条，否则会把用户正在下的东西连文件一起删掉。
    owned = True
    if lock_hash:
        try:
            owned = not bool(qb.info([lock_hash]))
        except Exception:
            owned = True
    try:
        if torrent_bytes:
            # The .torrent carries its own file list, so the pick is decided before
            # the task exists and handed to the downloader in one go.
            info = torrent_stats(torrent_bytes)
            entries = [(f["path"], int(f["size"])) for f in info["files"]]
            if not entries:
                raise RuntimeError(t_(ctx, "种子没有文件列表", "Torrent has no file list"))
            kept, note = [], ""
            manual = (next((e for i, e in enumerate(entries) if str(i) == file_index), None)
                      if file_index.isdigit() else None)
            if manual:
                kept, note = [manual], "manual"
            else:
                kept, meta = pick_files(entries, rules)
                note = meta["note"]
            names = {n for n, _ in kept}
            selected = [i for i, (p, _) in enumerate(entries) if p in names]
            h = qb.add_torrent(torrent_bytes, cand["title"], savepath, category,
                               tags, stopped=True, selected=selected)
            picked = (kept[0][0] if len(kept) == 1 else
                      ("all" if not kept else f"{len(kept)} files"))
            picked_size = sum(n for _, n in kept)
            if hasattr(qb, "_ensure_running"):
                qb._ensure_running(h)
            else:
                qb.start(h)
        else:
            h = qb.add_magnet(magnet, savepath, tags, category=category)
            picked, picked_size, note = "magnet", 0, ""
    finally:
        release_hash_lock(lock)

    rec["chosen"] = {
        "hash": h,
        "title": cand["title"],
        "indexer": cand.get("indexer") or "",
        "size": picked_size or cand.get("size") or 0,
        # 已完成页要显示分辨率徽章：推种时算一次（标题 + 索引器字段 + 种子文件
        # 列表，取更保守的一档）并记进 chosen，下载页直接沿用，不再重判
        "resolution": torrent_resolution(cand, [n for n, _ in kept] or None),
        "magnet": bool(magnet and not torrent_bytes),
        # 这条任务是不是本次推送建的：false = 下载器里本来就有，删不得
        "owned": bool(owned),
        "picked": picked,
        "pickedNote": note,
        "savePath": savepath,
    }
    rec["status"] = "pushed"
    rec["pushedAt"] = int(time.time())
    # A manual push resumes automation for this scene.
    rec.pop("holdAt", None)
    rec.pop("error", None)
    rec.pop("rejected", None)
    # 这一轮补取到此为止，下次重新计
    rec.pop("topup", None)
    rec.pop("holdReason", None)
    out = {"ok": True, "hash": h, "picked": picked, "sceneId": sid}
    if rec["chosen"]["magnet"]:
        # 磁力的清单只有推完才有：就地取一次再判，命中落选规则就当场撤回。
        # 这时种子还没开始写盘（实测清单 1-2 秒到手，downloaded 仍是 0）。
        parsed, _ = parse_rules(get_rules(st)["text"])
        verdict = _verify_magnet(ctx, st, sid, rec, cand, qb, get_rules(st), parsed)
        out["verify"] = verdict
        if verdict == "fail":
            out["ok"] = False
            out["rejected"] = rec.get("rejected") or {}
        else:
            out["picked"] = (rec.get("chosen") or {}).get("picked") or picked
    return out


def _wait_files(qb, h, timeout=15):
    """Torrents added without metadata report an empty file list; priority
    changes sent before the list exists are dropped without an error."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            fs = qb.files(h)
        except QBError:
            fs = []
        if fs:
            return fs
        time.sleep(0.4)
    return []


def _verify_magnet(ctx, st, sid, rec, cand, qb, rules, parsed, timeout=8):
    """磁力推完就地取清单，把「推前判不了」的文件类规则补判一次。

    返回 `pass` / `fail` / `pending`：

    - `pass`：清单到手且全过。顺手把「只下正片」的文件优先级也下发一次——
      磁力推送前没有清单，这一步以前只能整包全下。
    - `fail`：命中落选规则。删掉下载器里这一颗（只删下载目录，库目录不归这里
      管），退回「待推送」并锁住场景：用户要的是「他自己重选」，不是自动化换
      下一个候选接着推。
    - `pending`：元数据还没到（刚发布的冷种）。留给进度轮询补判，见
      `collect_progress`。
    """
    chosen = rec.get("chosen") or {}
    h = (chosen.get("hash") or "").lower()
    if not h or not cand:
        return "pending"
    fs = _wait_files(qb, h, timeout=timeout)
    if not fs:
        chosen["verify"] = "pending"
        return "pending"
    rows = [(str(f.get("name") or ""), int(f.get("size") or 0)) for f in fs]
    content = content_from_files(rows)
    # 存进缓存：这颗种子以后不用再去索引器取一遍，详情页也能画出清单
    st.setdefault("content", {})[content_key(cand)] = content
    now = int(time.time())
    failed = []
    for r in parsed:
        # 标题 / 索引器 / 分辨率推前已经判过，重判不会改变结论本身，只补判依赖
        # 文件清单的那几条（含 anytext：拉黑词往往就藏在文件名里）。
        if r["field"] not in CONTENT_FIELDS and r["field"] != "anytext":
            continue
        if eval_rule(r, cand, content) == "fail":
            failed.append(r["text"])
    cand["hasContent"] = True
    # 排序（后缀 / 站址文件两条偏好）只在推送前算一次，这里不重算：磁力推前
    # 没有清单，本来就吃不到这两档加分，复核阶段也不补救（用户 2026-12-04 口径：
    # 偏好只服务「推哪一条」，复核只服务「要不要撤回」）。
    cand["tag"] = cand_suffix(cand, content, rules)   # 只用于徽章，跟加分无关
    cand["isMagnet"] = cand_is_magnet(cand, content)
    if failed:
        cand["verdict"] = "fail"
        cand["failed"] = failed
        rec["rejected"] = {
            "hash": h,
            "rules": list(failed),
            "at": now,
            "title": chosen.get("title") or cand.get("title") or "",
            "indexer": chosen.get("indexer") or cand.get("indexer") or "",
        }
        # 只删自己建的那一条：同 hash 本来就在下载器里的，是用户自己的任务
        # （或别的插件推的），撤回候选就够了，不能连文件一起删（K51）。
        owned = chosen.get("owned")
        if owned is None:
            owned = True
        if owned:
            try:
                qb.delete(h, delete_files=True)
            except Exception as e:
                rec["rejected"]["deleteError"] = _safe_text(str(e))[:120]
        else:
            rec["rejected"]["kept"] = True
        rec.pop("chosen", None)
        rec.pop("pushedAt", None)
        rec["status"] = "matched"
        # 落选就搁置这一场：等新资源或用户手动处理，别让自动化反复推同一颗。
        rec["holdAt"] = now
        rec.pop("error", None)
        return "fail"
    cand["verdict"] = "pass"
    cand.pop("failed", None)
    kept, meta = pick_files(rows, rules)
    keep = {p for p, _ in kept}
    skip = [int(f.get("index") or 0) for f in fs if str(f.get("name") or "") not in keep]
    try:
        qb.set_prio(h, skip, 0)
    except Exception as e:
        chosen["prioError"] = _safe_text(str(e))[:120]
    chosen.update({
        "verify": "pass",
        "verifiedAt": now,
        "magnet": True,
        "picked": (kept[0][0] if len(kept) == 1
                   else ("all" if not kept else f"{len(kept)} files")),
        "pickedNote": meta.get("note") or "",
        "size": sum(n for _, n in kept) or chosen.get("size") or 0,
        "resolution": torrent_resolution(cand, [p for p, _ in kept] or None),
    })
    return "pass"


# ─── 进度 ────────────────────────────────────────────────────────────────

def do_badge(ctx):
    """Counts behind the nav badge: results / downloading / done / pending.

    The nav renders on every Stash page, so this stays a state read -- no qB
    call, no capture, nothing that could take a second. Priority and colour
    are decided by the frontend.
    """
    st = load_state(ctx)
    pipe = pipeline_kind(ctx.config())
    scenes = st["scenes"].values()

    def count(*statuses):
        return sum(1 for rec in scenes if rec.get("status") in statuses)

    return {
        "found": 0 if pipe == "whisparr" else count("matched"),
        "active": count("pushed", "downloaded"),
        "done": count("imported"),
        "pending": count("captured", "no_result", "low_confidence"),
    }


def do_progress(ctx):
    st = load_state(ctx)
    sync_pipeline(ctx, st)
    pipe = pipeline_kind(ctx.config())
    if pipe == "whisparr":
        rows, err, ver = collect_progress_whisparr(ctx, st)
    else:
        rows, err, ver = collect_progress(ctx, st)
    return {
        "torrents": rows,
        "conn": {"ok": not err, "error": err, "qbVersion": ver},
        "daemon": daemon_status(st, ctx),
        "control": get_control(st),
        "pipeline": pipe,
    }


def _pushed_rows(st):
    """(scene id, infohash, record) for every scene that has a torrent."""
    out = []
    for sid, rec in st["scenes"].items():
        h = ((rec.get("chosen") or {}).get("hash") or "").lower()
        if h and rec.get("status") != "ignored":
            out.append((sid, h, rec))
    return out


def _inflight_rows(st):
    """Pushed rows that have not been imported yet -- what the bulk buttons act on."""
    return [r for r in _pushed_rows(st) if r[2].get("status") != "imported"]


def _fail_fields(rec):
    """Why an import has not happened yet, carried on the progress row.

    The downloader card used to know only "ready"; the reason lived in
    state.json and in the bulk job, so a failed import looked exactly like one
    waiting for its turn. Both pipelines expose the same three fields.
    """
    return {
        "error": str(rec.get("importError") or ""),
        "importFails": int(rec.get("importFails") or 0),
        "nextAt": int(rec.get("nextImportAt") or 0),
    }


def _mark_import_error(ctx, rec, msg):
    """Record an import failure on the record itself.

    `error` is the generic last-error slot (push/search share it too), so the
    card reads a dedicated `importError`: a lingering push error must not make
    a healthy ready row look like a failed import.
    """
    msg = str(msg or "")
    rec["error"] = msg
    rec["importError"] = msg
    return msg


def _row_resolution(chosen, torrent, st, h):
    """下载页行用的分辨率。

    推种时由 `torrent_resolution()` 算好并写进 `chosen.resolution`（标题 / 索引器
    字段 / 种子文件列表，取更保守的一档），这里直接沿用；只有 v1.2.0 之前推的老
    记录那个字段是空串，才退到种子名和已抓文件名里补一刀。
    """
    res = (chosen.get("resolution") or "").strip()
    if res:
        return res
    files = (((st or {}).get("content") or {}).get(h) or {}).get("files") or []
    names = []
    for f in files:
        if isinstance(f, (list, tuple)) and f:
            names.append(str(f[0]))
    title = (chosen.get("title") or "") or ((torrent or {}).get("name") or "")
    return candidate_resolution(title, names)


def collect_progress(ctx, st):
    """Read qB once and advance `pushed -> downloaded`.

    qB is contacted even with nothing in flight: the connection badge must
    reflect reality, not "no torrents to ask about".
    """
    rows_all = _pushed_rows(st)
    hashes = [h for _, h, rec in rows_all if rec.get("status") != "imported"]
    live, err, ver = {}, "", ""
    qb = None
    try:
        qb = make_downloader(ctx.config())
        ver = qb.login()
        if hashes:
            for t in qb.info(hashes):
                live[t["hash"].lower()] = t
    except Exception as e:
        err = _safe_text(str(e))[:200]
    changed = 0
    rows = []
    verify_rules = None
    for sid, rec in st["scenes"].items():
        chosen = rec.get("chosen") or {}
        h = (chosen.get("hash") or "").lower()
        if not h or rec.get("status") == "ignored":
            continue
        status = rec.get("status")
        # 磁力推送时元数据没赶上（冷种），到这里补判：清单到手就按规则再筛一遍，
        # 命中就撤回待推送。放在进度轮询里而不是只靠守护进程，是因为这个函数
        # 前端每次刷新都会调，没有守护进程也能收敛。
        if status == "pushed" and chosen.get("magnet") \
                and chosen.get("verify") != "pass" and qb is not None:
            if verify_rules is None:
                verify_rules = get_rules(st)
            cand_v = next((c for c in (rec.get("candidates") or [])
                           if (c.get("title") or "") == (chosen.get("title") or "")), None)
            had = chosen.get("verify")
            verdict = _verify_magnet(ctx, st, sid, rec, cand_v, qb, verify_rules,
                                     parse_rules(verify_rules["text"])[0], timeout=4)
            # 仍pending 就不写盘：这里每次刷新都会跑，确保状态没变时别制造噪音。
            # pass / fail 都改了场景，必须落盘，否则下一轮又从磁盘读到 pending。
            if verdict != "pending" or had != "pending":
                changed += 1
            if verdict == "fail":
                continue
            chosen = rec.get("chosen") or {}
        if status == "imported":
            rows.append({
                "sceneId": sid, "code": rec.get("code") or "", "hash": h,
                "name": chosen.get("title") or "", "state": "done",
                "progress": 1, "size": chosen.get("size") or 0,
                "resolution": chosen.get("resolution") or "",
                "downloaded": chosen.get("size") or 0, "dlspeed": 0, "eta": 0,
                "seeders": 0, "ready": False, "status": status,
                # 已完成页按天分组要用它；没有它只能全堆在一组里。
                "at": int(rec.get("importedAt") or 0),
            })
            continue
        t = live.get(h)
        if not t:
            rows.append({
                "sceneId": sid, "code": rec.get("code") or "", "hash": h,
                "name": chosen.get("title") or "", "state": "missing",
                "progress": 0, "size": chosen.get("size") or 0,
                "resolution": _row_resolution(chosen, None, st, h),
                "downloaded": 0, "dlspeed": 0, "eta": 0, "seeders": 0,
                "ready": False, "status": status,
                **_fail_fields(rec),
            })
            continue
        progress = float(t.get("progress") or 0)
        state = t.get("state") or ""
        ready = progress >= 0.999 and state not in QB_BUSY_STATES
        # `moving` is busy: the file is still being relocated by qB itself.
        if ready and status == "pushed":
            rec["status"] = "downloaded"
            # 已经下载完，预取的 .torrent 不再有用途（用户口径：下载完成即删）
            drop_scene_torrents(ctx, rec)
            # 进入「待入库」的时间：只记第一次检测到完成的那一刻，之后不再改
            rec["readyAt"] = int(time.time())
            rec.pop("importFails", None)
            rec.pop("nextImportAt", None)
            changed += 1
        rows.append({
            "sceneId": sid,
            "code": rec.get("code") or "",
            "hash": h,
            "name": t.get("name") or chosen.get("title") or "",
            "state": state,
            "progress": round(progress, 4),
            "size": t.get("size") or 0,
            "resolution": _row_resolution(chosen, t, st, h),
            "downloaded": t.get("downloaded") or 0,
            "dlspeed": t.get("dlspeed") or 0,
            "eta": t.get("eta") or 0,
            "seeders": t.get("num_complete") or 0,
            "ready": ready,
            "status": rec.get("status"),
            # 磁力推送后还在等清单：下载页要能说「复核中」而不是「正在下」
            "verify": chosen.get("verify") or "",
            # 失败标记也要带上：种子还在下载器里就是一个活的 ready 行，缺了这三个
            # 字段前端只能把它当「待入库」，「入库失败」整组和「移除入库失败」永远
            # 点不亮（Whisparr 那条分支一直带着，qB 这条漏了）
            **_fail_fields(rec),
        })
    if changed:
        save_state(ctx, st)
    # The card shows the same cover it showed on the other tabs; an imported
    # scene has dropped out of the capture list, so the row carries it here.
    for r in rows:
        rec = st["scenes"].get(r["sceneId"]) or {}
        r["shot"] = rel_url(rec.get("shot") or "")
        # 下载页那枚「日期」＝进入下载中的时间。pushedAt 只在推送（含搁置后恢复）
        # 那一刻写一次，暂停 / 失败 / 强制启动都不碰它，所以停在哪天都还是同一天。
        r["pushedAt"] = int(rec.get("pushedAt") or 0)
        # 待入库那枚「日期」＝第一次检测到下载完成；已关联用 at（importedAt）
        r["readyAt"] = int(rec.get("readyAt") or 0)
        # 索引器发布的那条标题：下载弹窗里单独一行，和下载器里的种子名不是一回事
        r["release"] = (rec.get("chosen") or {}).get("title") or ""
    return rows, err, ver


# ─── 下载页操作 ──────────────────────────────────────────────────────────

def do_torrent(ctx):
    """pause / resume / remove one pushed torrent, or all of them at once."""
    st = load_state(ctx)
    if pipeline_kind(ctx.config()) == "whisparr":
        return _torrent_whisparr(ctx, st)
    action = str(ctx.arg("action", "") or "").strip().lower()
    ids = _id_list(ctx.arg("ids"))
    if ids or _truthy(ctx.arg("bulk", ""), False):
        return _torrent_bulk(ctx, st, action, ids)
    sid = str(ctx.arg("sceneId"))
    rec = st["scenes"].get(sid) or {}
    chosen = rec.get("chosen") or {}
    h = (chosen.get("hash") or "").lower()
    if not h:
        raise RuntimeError(t_(ctx, "该场景还没有推送记录", "Nothing pushed for this scene"))
    qb = make_downloader(ctx.config())
    qb.login()
    if action == "pause":
        qb.stop(h)
    elif action == "resume":
        qb.start(h)
    elif action == "retry":
        # 失败（常见是磁力取元数据超时）的任务重新抓一次
        qb.force_start(h)
    elif action == "remove":
        # Keep the torrent's own data: this only drops it from qB's list so the
        # slot is free for another candidate. The scene goes to 搁置 instead of
        # back to 有结果, so the release cannot return on its own.
        qb.delete(h, delete_files=False)
        _drop_tag(qb, sid)
        _shelve(rec)
        save_state(ctx, st)
    else:
        raise RuntimeError(f"unknown action: {action}")
    return {"ok": True, "sceneId": sid, "action": action, "status": rec.get("status")}


def _torrent_bulk(ctx, st, action, ids=None):
    """One qB round trip for pause/resume all, or forget the missing ones.

    `ids` narrows it to a multi-selected subset; empty means every task.
    """
    rows = _inflight_rows(st)
    if ids:
        wanted = set(ids)
        rows = [r for r in rows if r[0] in wanted]
    if not rows:
        return {"ok": True, "action": action, "count": 0}
    qb = make_downloader(ctx.config())
    qb.login()
    hashes = [h for _, h, _ in rows]
    if action in ("pause", "resume"):
        # qB takes a pipe-separated hash list, so this is a single call.
        if action == "pause":
            qb.stop(hashes)
        else:
            qb.start(hashes)
        return {"ok": True, "action": action, "count": len(hashes)}
    if action == "remove" and ids:
        # Multi-select remove: drop the record so the scene goes back to picking
        # a release; the files on disk stay.
        qb.delete(hashes, delete_files=False)
        for _sid, _h, rec in rows:
            _drop_tag(qb, _sid)
            _shelve(rec)
        save_state(ctx, st)
        return {"ok": True, "action": action, "count": len(hashes)}
    if action == "remove_missing":
        # "missing" means qB no longer has the torrent, so the record can never
        # finish on its own. Dropping it puts the scene back in play; nothing is
        # deleted from disk.
        live = {t["hash"].lower() for t in qb.info(hashes)}
        gone = 0
        for sid, h, rec in rows:
            if h in live:
                continue
            _drop_tag(qb, sid)
            rec.pop("chosen", None)
            rec.pop("pushedAt", None)
            rec["status"] = "matched" if rec.get("candidates") else "captured"
            rec["holdAt"] = int(time.time())
            gone += 1
        if gone:
            save_state(ctx, st)
        return {"ok": True, "action": action, "count": gone}
    raise RuntimeError(f"unknown action: {action}")


# ─── 入库 ────────────────────────────────────────────────────────────────

def import_job_path(ctx):
    return os.path.join(data_dir(ctx), "import_job.json")


def _job_write(ctx, job):
    """Progress for the page: a separate file, so status reads never wait on
    state.json (which the import itself keeps rewriting)."""
    p = import_job_path(ctx)
    tmp = p + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(job, f, ensure_ascii=False)
        os.replace(tmp, p)
    except OSError:
        pass


def do_import_status(ctx):
    try:
        with open(import_job_path(ctx), "r", encoding="utf-8") as f:
            return {"ok": True, "job": json.load(f)}
    except Exception:
        return {"ok": True, "job": None}


def _run_locked(ctx, fn, wait=5.0):
    """Manual imports share the worker's run lock: two imports of the same
    scene would scan twice and race on sceneMerge."""
    lk = RunLock(run_lock_path(ctx))
    deadline = time.time() + wait
    while not lk.acquire():
        if time.time() >= deadline:
            raise RuntimeError(t_(ctx, "另一个任务正在运行，稍后再试",
                                  "Another run is in progress, try again later"))
        time.sleep(0.25)
    try:
        return fn()
    finally:
        lk.release()


def do_import(ctx):
    ids = _id_list(ctx.arg("ids"))
    if str(ctx.arg("action", "") or "").strip().lower() == "clearfail":
        return _clear_import_fails(ctx, ids)
    if ids:
        return _run_locked(ctx, lambda: _import_bulk(ctx, ids))
    return _run_locked(ctx, lambda: _import_one(ctx))


def _clear_import_fails(ctx, ids=None):
    """Forget the failure marks so the rows go back to 待入库.

    Records and torrents are left alone on purpose: dropping the record would
    leave a download the plugin no longer knows about (the same orphan a
    "clear ready" action would create). Only the error, the attempt count and
    the backoff go away.
    """
    st = load_state(ctx)
    ids = [str(x) for x in (ids or [])]
    if not ids:
        ids = [sid for sid, r in st["scenes"].items()
               if r.get("importError") and r.get("status") != "ignored"]
    n = 0
    for sid in ids:
        rec = st["scenes"].get(sid)
        if not rec or not rec.get("importError"):
            continue
        rec.pop("importError", None)
        rec.pop("error", None)
        rec.pop("importFails", None)
        rec.pop("nextImportAt", None)
        n += 1
    if n:
        save_state(ctx, st)
    return {"ok": True, "cleared": n}


def _import_one(ctx):
    st = load_state(ctx)
    sid = str(ctx.arg("sceneId"))
    rec = st["scenes"].get(sid)
    if rec:
        # a manual click always tries now, whatever the backoff says
        rec.pop("nextImportAt", None)
    try:
        out = import_scene(ctx, st, sid)
    except Exception as e:
        # 手动点一次失败了也要留痕：否则卡片回到「待入库」，原因只在 toast 里一闪
        if rec is not None:
            _mark_import_error(ctx, rec, t_(ctx, "入库失败：", "import failed: ") +
                               _safe_text(str(e))[:180])
            mark_import_fail(rec)
            save_state(ctx, st)
        raise
    if rec is not None and not out.get("ok"):
        # import_scene 自己写了 importError，这里补计数与退避
        mark_import_fail(rec)
    save_state(ctx, st)
    return out


def _import_sources(ctx, s, st, qb, sid, info):
    rec = st["scenes"].get(sid) or {}
    chosen = rec.get("chosen") or {}
    h = (chosen.get("hash") or "").lower()
    if not h:
        raise RuntimeError(t_(ctx, "该场景还没有推送记录", "Nothing pushed for this scene"))
    if not info:
        raise RuntimeError(t_(ctx, "下载器里找不到该任务", "Torrent not found in the downloader"))
    if float(info.get("progress") or 0) < 0.999 or (info.get("state") or "") in QB_BUSY_STATES:
        raise RuntimeError(t_(ctx, "还没下载完", "Download is not finished yet"))

    files = qb.files(h)
    picked = [f for f in files if int(f.get("priority") or 0) > 0 and
              os.path.splitext(f["name"].lower())[1] in VIDEO_EXT]
    if not picked:
        picked = [f for f in files if os.path.splitext(f["name"].lower())[1] in VIDEO_EXT]
    if not picked:
        raise RuntimeError(t_(ctx, "该种子里没有视频文件", "No video file in this torrent"))

    props = qb.properties(h)
    savepath = props.get("save_path") or chosen.get("savePath") or s["savePath"]
    sources = []
    for f in picked:
        qb_path = stash_norm(posixpath.join(savepath.replace("\\", "/"), f["name"]))
        # 映射可能是错的（两个容器把同一个目录挂在不同前缀下），而下载器给
        # 的原始路径反而是对的 —— 两种写法都试，谁在磁盘上就用谁。
        tries = [stash_norm(map_path(qb_path, s["savePath"], s["stashPath"]))]
        if not same_path(tries[0], qb_path):
            tries.append(qb_path)
        cand = next((p for p in tries if os.path.isfile(local_path(p))), "")
        if not cand:
            raise RuntimeError(t_(
                ctx, f"下载目录里找不到 {f['name']}（试过 {' / '.join(tries)}）",
                f"{f['name']} not found; tried {' / '.join(tries)}"))
        sources.append(cand)

    outside = [p for p in sources if not in_stash_lib(ctx, p)]
    if outside:
        roots = "、".join(stash_roots(ctx)[:3]) if ctx.zh else ", ".join(stash_roots(ctx)[:3])
        raise RuntimeError(t_(
            ctx, f"下载目录不在 Stash 库路径内（库：{roots or '未设置'}），扫描不到 {outside[0]}；把它加进库路径",
            f"The download folder is outside a Stash library (libraries: {roots or 'none'}); "
            f"add it to a library path. Missing: {outside[0]}"))
    return sources


def _import_bulk(ctx, ids):
    """Import many scenes with one scan instead of one scan per scene."""
    st = load_state(ctx)
    ids = [str(x) for x in ids]
    job = {"at": int(time.time()), "total": len(ids), "done": 0,
           "phase": "prepare", "failed": [], "running": True}
    _job_write(ctx, job)
    ok = 0
    try:
        if pipeline_kind(ctx.config()) == "whisparr":
            job["phase"] = "link"
            _job_write(ctx, job)
            for sid in ids:
                try:
                    out = import_scene_whisparr(ctx, st, sid)
                    if out.get("ok"):
                        ok += 1
                    else:
                        job["failed"].append({"sceneId": sid, "error": out.get("error") or "import failed"})
                except Exception as e:
                    job["failed"].append({"sceneId": sid, "error": _safe_text(str(e))[:180]})
                job["done"] += 1
                save_state(ctx, st)
                _job_write(ctx, job)
            return {"ok": True, "count": ok, "failed": job["failed"]}

        cfg = ctx.config()
        s = settings_view(cfg, load_settings(ctx))
        qb = make_downloader(cfg)
        qb.login()

        hashes = {}
        for sid in ids:
            h = (((st["scenes"].get(sid) or {}).get("chosen") or {}).get("hash") or "").lower()
            if h:
                hashes[sid] = h
        infos = {}
        if hashes:
            infos = {t["hash"].lower(): t for t in qb.info(list(set(hashes.values())))}

        plans, targets = [], []
        for sid in ids:
            try:
                sources = _import_sources(ctx, s, st, qb, sid, infos.get(hashes.get(sid, "")))
                plans.append((sid, sources))
                targets.extend(sources)
            except Exception as e:
                err = _safe_text(str(e))[:180]
                job["failed"].append({"sceneId": sid, "error": err})
                # 批量入库的失败过去只活在 job 里，页面刷新就看不见了
                brec = st["scenes"].get(sid)
                if brec is not None:
                    _mark_import_error(ctx, brec, t_(ctx, "入库失败：", "import failed: ") + err)
                    mark_import_fail(brec)
                job["done"] += 1
        _job_write(ctx, job)

        found = {}
        if targets:
            job["phase"] = "scan"
            _job_write(ctx, job)
            found = scan_and_find_many(ctx, targets)

        job["phase"] = "link"
        _job_write(ctx, job)
        for sid, sources in plans:
            try:
                out = _link_scanned_files(ctx, st, sid, sources, found)
                if out.get("ok"):
                    ok += 1
                    _drop_tag(qb, sid)
                else:
                    job["failed"].append({"sceneId": sid,
                                          "error": out.get("error") or "import failed"})
                    lrec = st["scenes"].get(sid)
                    if lrec is not None:
                        mark_import_fail(lrec)
            except Exception as e:
                job["failed"].append({"sceneId": sid, "error": _safe_text(str(e))[:180]})
            job["done"] += 1
            save_state(ctx, st)
            _job_write(ctx, job)
        return {"ok": True, "count": ok, "failed": job["failed"]}
    finally:
        job["running"] = False
        job["phase"] = "done"
        job["finishedAt"] = int(time.time())
        _job_write(ctx, job)


def import_scene(ctx, st, sid):
    """Scan the finished files where they are, then link them to the scene.

    Nothing is moved: the plugin never touches files. The download folder must
    sit inside a Stash library, otherwise the scan finds nothing to link.
    """
    if pipeline_kind(ctx.config()) == "whisparr":
        return import_scene_whisparr(ctx, st, sid)
    cfg = ctx.config()
    s = settings_view(cfg, load_settings(ctx))
    rec = st["scenes"].get(sid) or {}
    h = ((rec.get("chosen") or {}).get("hash") or "").lower()
    qb = make_downloader(cfg)
    qb.login()
    info = {t["hash"].lower(): t for t in qb.info([h])}.get(h) if h else None
    sources = _import_sources(ctx, s, st, qb, sid, info)
    out = _link_scanned_files(ctx, st, sid, sources)
    if out.get("ok"):
        # Clean the label left by older versions; qB keeps tag definitions.
        _drop_tag(qb, sid)
    return out


def stash_files_named(ctx, name):
    """File records whose path contains `name`.

    The filter value must not contain a separator: Stash matches it literally,
    and it stores backslashes on Windows and slashes in a container, so a path
    filter only ever hits on one of the two platforms. A bare file name is the
    one thing both spellings contain; the exact comparison happens afterwards
    in Python, where the separators can be normalised.
    """
    if not name:
        return []
    d = ctx.gql("""
    query($p: String!) {
      findFiles(file_filter: {path: {value: $p, modifier: INCLUDES}}) {
        files { id path }
      }
    }""", {"p": name})
    return ((d.get("findFiles") or {}).get("files") or [])


def _pick_by_name(target, files):
    """The record for `target` among `files`, judged by file name (and folder
    when the same name exists twice). Nothing here compares whole path strings:
    Stash stores one spelling per platform, we may hold another."""
    want = stash_norm(target)
    name = posixpath.basename(want)
    folder = posixpath.dirname(want)

    def names(f):
        return posixpath.basename(stash_norm(f.get("path")))

    # 先认大小写完全一致的；没有再用不区分大小写的（Linux 上两者可能都存在）
    pool = [f for f in files if names(f) == name]
    if not pool:
        low = name.casefold()
        pool = [f for f in files if names(f).casefold() == low]
    if not pool:
        return ""
    if len(pool) > 1:
        same_folder = [f for f in pool
                       if same_path(posixpath.dirname(stash_norm(f.get("path"))), folder)]
        if same_folder:
            pool = same_folder
    return str(pool[0].get("id") or "")


SCAN_MUTATION = """
mutation($p: [String!]!) {
  metadataScan(input: {paths: $p, scanGenerateCovers: false,
    scanGeneratePreviews: false, scanGenerateSprites: false,
    scanGeneratePhashes: false, scanGenerateThumbnails: false,
    scanGenerateImagePreviews: false, scanGenerateClipPreviews: false})
}"""


def _scan(ctx, paths):
    if not paths:
        return
    try:
        ctx.gql(SCAN_MUTATION, {"p": list(paths)})
    except Exception as e:
        log_warn(f"scan rejected for {len(paths)} path(s): {e}")


def _equals_hit(ctx, path):
    """file id when Stash already has a record at exactly this spelling."""
    try:
        d = ctx.gql("""
        query($p: String!) {
          findFiles(file_filter: {path: {value: $p, modifier: EQUALS}}) {
            files { id }
          }
        }""", {"p": path})
        got = ((d.get("findFiles") or {}).get("files") or [])
        return str(got[0]["id"]) if got else ""
    except Exception:
        return ""


def scan_and_find_many(ctx, paths, timeout=90):
    """One scan for all paths, then poll until every path has a file record.

    Recognition never relies on one spelling of a path: an EQUALS hit is only
    the fast path, the answer comes from looking the file name up and matching
    name + folder with normalised separators. A third of the way in the folders
    themselves are scanned too, which is the only request every version we
    support is guaranteed to honour.
    """
    if not paths:
        return {}
    wanted = []
    for p in paths:
        n = stash_norm(p)
        if n and n not in wanted:
            wanted.append(n)

    _scan(ctx, [local_path(p) for p in wanted])
    found = {}
    start = time.time()
    deadline = start + timeout
    folder_scanned = False
    while time.time() < deadline:
        time.sleep(2)
        # 1) 逐字相等：用宿主自己的分隔符拼（Stash 存的就是这个形态）
        for p in wanted:
            if p in found:
                continue
            fid = _equals_hit(ctx, local_path(p))
            if fid:
                found[p] = fid
        if len(found) == len(wanted):
            break
        # 2) 按文件名找、再用归一化后的目录比对：跨平台、跨版本都成立
        for p in wanted:
            if p in found:
                continue
            try:
                files = stash_files_named(ctx, posixpath.basename(p))
            except Exception:
                continue
            fid = _pick_by_name(p, files)
            if fid:
                found[p] = fid
        if len(found) == len(wanted):
            break
        # 3) 三分之一还没齐：把目录本身交给扫描（单文件路径不是每个版本都认）
        if not folder_scanned and time.time() - start > timeout / 3:
            folder_scanned = True
            dirs = sorted({local_path(posixpath.dirname(p)) for p in wanted if p not in found})
            _scan(ctx, dirs)
    return found


def missing_report(ctx, missing):
    """Why a file was not seen, in a form the user can act on: the path we
    scanned plus what Stash actually has in that folder."""
    if not missing:
        return ""
    first = missing[0]
    folder = posixpath.dirname(first)
    try:
        names = [posixpath.basename(stash_norm(f.get("path")))
                 for f in stash_files_named(ctx, posixpath.basename(first))
                 if same_path(posixpath.dirname(stash_norm(f.get("path"))), folder)]
    except Exception:
        names = []
    head = t_(ctx, f"扫描后仍缺 {len(missing)} 个文件", f"{len(missing)} file(s) still missing after scan")
    detail = t_(ctx, f"：{first}", f": {first}")
    if names:
        shown = ("、" if ctx.zh else ", ").join(names[:3])
        more = f" (+{len(names) - 3})" if len(names) > 3 else ""
        detail += t_(ctx, f"（该目录里 Stash 只看到 {shown}{more}）",
                     f" (Stash sees {shown}{more} in that folder)")
    else:
        detail += t_(ctx, "（该目录里 Stash 一个文件都没有：先确认库路径包含它、且 Stash 能读到）",
                     " (Stash sees no file in that folder: check the library path and permissions)")
    return (head + detail)[:220]



# ─── 时钟 ────────────────────────────────────────────────────────────────

# Import is retried by every tick; a file Stash cannot see (wrong path, outside
# the library) would otherwise be scanned every 90 seconds forever.
IMPORT_RETRY = (60, 300, 900, 3600, 21600)


def import_delay(fails):
    """Seconds before the next try after `fails` failures; None = give up."""
    if fails > len(IMPORT_RETRY):
        return None
    return IMPORT_RETRY[fails - 1]


def import_due(rec, now=None):
    if int(rec.get("importFails") or 0) > len(IMPORT_RETRY):
        return False
    return int(rec.get("nextImportAt") or 0) <= (now or time.time())


def mark_import_fail(rec):
    fails = int(rec.get("importFails") or 0) + 1
    rec["importFails"] = fails
    delay = import_delay(fails)
    rec["nextImportAt"] = int(time.time()) + delay if delay else 0
    return delay is None


def do_tick(ctx):
    """One round of automation, driven either by the page or by the worker.

    Both callers share this body and the run lock: when the worker is alive the
    page steps aside, so two writers can never interleave on state.json.
    """
    st = load_state(ctx)
    sync_pipeline(ctx, st)
    ctrl = get_control(st)
    src = str(ctx.arg("source", "page") or "page").strip().lower()
    # 取清单队列也算「有事做」：手动搜索临时拉起的 worker 不能因为三个自动化
    # 开关全关就立刻空转退出（K48）。
    busy_prefetch = prefetch_pending(ctx)
    idle = not any((ctrl["autoSearch"], ctrl["autoPush"], ctrl["autoImport"])) and not busy_prefetch
    if idle:
        return {"ok": True, "idle": True, "actions": [],
                "daemon": daemon_status(st, ctx), "control": ctrl}
    if src != "worker" and daemon_status(st, ctx)["alive"]:
        return {"ok": True, "skipped": "daemon", "actions": [],
                "daemon": daemon_status(st, ctx), "control": ctrl}
    lock = RunLock(run_lock_path(ctx))
    if not lock.acquire():
        return {"ok": True, "skipped": "busy", "actions": [],
                "daemon": daemon_status(st, ctx), "control": ctrl}
    try:
        return run_tick(ctx, st, ctrl, src)
    finally:
        lock.release()


def run_tick(ctx, st, ctrl, src):
    if src == "worker" and get_stop(ctx):
        return {"ok": True, "stopped": True, "actions": [],
                "daemon": daemon_status(st, ctx), "control": ctrl}
    if pipeline_kind(ctx.config()) == "whisparr":
        return run_tick_whisparr(ctx, st, ctrl, src)
    deadline = time.time() + TICK_BUDGET
    actions = []

    def left():
        return deadline - time.time()

    # 1. keep the captured list current; a full scene scan is cheap
    if left() > 5 and time.time() - int(st.get("lastCapture") or 0) > 300:
        try:
            capture_scenes(ctx, st)
            st["lastCapture"] = int(time.time())
            actions.append("capture")
        except Exception as e:
            actions.append("capture!:" + _safe_text(str(e))[:80])

    # 2. one qB read drives every pushed scene forward
    try:
        _, qb_err, _ = collect_progress(ctx, st)
        if qb_err:
            actions.append("qb!:" + qb_err[:80])
    except Exception as e:
        actions.append("qb!:" + _safe_text(str(e))[:80])

    # 2.5 取清单队列（K48）。放在 import / push 之前：推送不能对着半份清单
    #     做决定。每颗结果先落 job 文件，合并时才写 state 并重判一次。
    try:
        acts = run_prefetch_jobs(ctx, st, left)
        if acts:
            actions.extend(acts)
    except Exception as e:
        actions.append("lists!:" + _safe_text(str(e))[:80])

    # 3. import
    if ctrl["autoImport"]:
        for sid in [s for s, r in st["scenes"].items()
                    if r.get("status") == "downloaded" and import_due(r)]:
            if left() < 25:
                break
            rec = st["scenes"][sid]
            try:
                res = import_scene(ctx, st, sid)
                if res.get("ok"):
                    actions.append("import:" + sid)
                else:
                    if mark_import_fail(rec):
                        _clear_merge_mark(ctx, rec)
                    actions.append("import!:" + sid)
            except Exception as e:
                if mark_import_fail(rec):
                    _clear_merge_mark(ctx, rec)
                rec["error"] = t_(ctx, "入库失败：", "import failed: ") + _safe_text(str(e))[:180]
                rec["importError"] = rec["error"]
                actions.append("import!:" + sid)
            save_state(ctx, st)

    # 4. finish screening: a scene waiting on file lists gets them fetched, then
    #    re-judged. Runs regardless of autoPush -- the Results tab has to show
    #    the real verdict even when pushing is off.
    rules = get_rules(st)
    parsed, _ = parse_rules(rules["text"])
    cache = st.setdefault("content", {})
    for sid, rec in list(st["scenes"].items()):
        if rec.get("status") != "low_confidence":
            continue
        if job_running(ctx, sid):
            # 已经排进取清单队列：别再同步取一遍，两边会抢 qB 和 state
            continue
        if not needs_content(rec, parsed, cache):
            continue
        if left() < 22:
            break
        try:
            prefetch_scene(ctx, st, sid, budget=min(20.0, max(8.0, left() - 12)))
            screen_scene(st, sid)
            actions.append("screen:%s:%s" % (sid, rec.get("status")))
        except Exception as e:
            actions.append("screen!:" + sid)
        save_state(ctx, st)

    # 5. push what the rules approved
    if ctrl["autoPush"]:
        for sid in sorted((s for s, r in st["scenes"].items() if r.get("status") == "matched"),
                          key=lambda s: int(st["scenes"][s].get("searchedAt") or 0)):
            if left() < 20:
                break
            rec = st["scenes"][sid]
            if rec.get("holdAt"):
                # The user removed this torrent by hand; do not put it back.
                continue
            if not _scene_exists(ctx, sid):
                drop_scene_torrents(ctx, rec)
                st["scenes"].pop(sid, None)
                continue
            # 清单还在取：现在选出来的「最佳」只是半份清单的结果，等队列跑完
            if job_running(ctx, sid):
                continue
            idx = auto_push_pick(rec.get("candidates") or [], cache, parsed, rules["unknown"])
            if idx is None:
                # 没有「有清单且全过」的候选：开了补取就先补一批，补到清单当场
                # 重选一次，不必等下一个 tick；补不到由 topup 自己搁置。
                if not topup_on(rules):
                    continue
                try:
                    act = topup_step(ctx, st, sid, rules, left=left)
                except Exception as e:
                    rec["error"] = t_(ctx, "补取清单失败：", "topup failed: ") + _safe_text(str(e))[:180]
                    act = "topup!:" + sid
                if act:
                    actions.append(act)
                save_state(ctx, st)
                if act.startswith("topup:hold:"):
                    continue
                idx = auto_push_pick(rec.get("candidates") or [], cache, parsed,
                                     rules["unknown"])
                if idx is None:
                    continue
            cand = rec["candidates"][idx]
            ok, reason = gate(st, int(cand.get("size") or 0))
            if not ok:
                actions.append("gate:" + reason)
                break
            try:
                push_scene(ctx, st, sid, idx)
                actions.append("push:" + sid)
            except Exception as e:
                rec["error"] = t_(ctx, "推送失败：", "push failed: ") + _safe_text(str(e))[:180]
                actions.append("push!:" + sid)
            save_state(ctx, st)

    # 6. searches, as many as the budget and the pacing settings allow. A round
    #    used to do one no matter how fast the indexer answered, so a fresh
    #    library of 50 empty scenes took 75 minutes to get its first look.
    if ctrl["autoSearch"]:
        for _ in range(5):
            if left() < 20:
                break
            wait = search_wait(st, ctrl)
            if wait is None:
                actions.append("search:cap")
                break
            # The gap is the point: wait it out instead of firing the round
            # back to back, but never eat the budget the next steps need.
            # The waiting itself happens per query, in search_scene.
            if wait > left() - 18:
                break
            sid = next_search_target(st)
            if not sid:
                break
            rec = st["scenes"][sid]
            if not _scene_exists(ctx, sid):
                # Deleted between captures: stop searching a scene that is gone.
                drop_scene_torrents(ctx, rec)
                st["scenes"].pop(sid, None)
                save_state(ctx, st)
                continue
            try:
                search_scene(ctx, st, sid, paced=True)
                # 自动搜索也一样走队列：清单在后台取，搜索本身保持即时
                enqueue_prefetch(ctx, st, sid)
                actions.append("search:%s:%s" % (sid, rec.get("status")))
            except Exception as e:
                rec["error"] = t_(ctx, "搜索失败：", "search failed: ") + _safe_text(str(e))[:180]
                rec["attempts"] = int(rec.get("attempts") or 0) + 1
                rec["searchedAt"] = int(time.time())
                actions.append("search!:" + sid)
                # 索引器自己出问题（配额用尽 / 密钥失效 / 站点挂了）：这一轮
                # 剩下的场景会撞同一个错，继续搜只是把每条的退避都推高
                if isinstance(e, IndexerError):
                    save_state(ctx, st)
                    break
            save_state(ctx, st)

    save_state(ctx, st)
    if src == "worker":
        # 心跳与「最后一步」单独写，别混进上面那次整份落盘（K55）
        patch_daemon(ctx, {"lastTick": int(time.time()),
                           "lastAction": (actions[-1] if actions else "")[:120]})
    return {"ok": True, "actions": actions,
            "daemon": daemon_status(load_state(ctx), ctx),
            "control": ctrl}


def auto_push_pick(cands, cache, parsed, policy):
    """Index of the best candidate the rules let through without asking.

    K51 起只收 `pass`：没清单（pending）和判不了（unknown）的一律不自动推。
    推一颗判不了的，等于拿「推了再删」去补信息缺口；这类候选交给 topup_step
    先补清单，补不到就搁置留手动。
    """
    best_i, best_key = None, None
    for i, c in enumerate(cands):
        verdict, _failed, _ = candidate_verdict(c, cache.get(content_key(c)), parsed)
        if verdict != "pass":
            continue
        key = (c.get("score") or 0, c.get("seeders") or 0)
        if best_key is None or key > best_key:
            best_i, best_key = i, key
    return best_i


# ─── 磁力补取（K51）─────────────────────────────────────────────────────
# 推之前的最后一道：还没清单的候选（磁力推前没有、名额外、预算耗尽、死种
# 重试）按名次补取 N 颗。只读 export，不建任务、不删任务，零副作用；
# 补到就重判并当场推送，补不到就搁置场景、留手动（推了必然要二次删除）。

TOPUP_TRIES = 2                 # 同一颗最多补两轮，之后不再花预算


def topup_on(rules):
    return bool((rules or {}).get("fallbackVerify"))


def topup_round(rec, rules):
    """本轮补取状态：换搜索轮次清零；每轮颗数受「取清单强度」的天花板限制。"""
    lim = prefetch_limits(rules)
    per = min(_clamp_int((rules or {}).get("fallbackCount"), 2, 1, 5),
              max(1, int(lim.get("magnets") or 1)))
    tp = rec.get("topup") or {}
    rid = str(int(rec.get("searchedAt") or 0))
    if tp.get("round") != rid:
        tp = {"round": rid, "fails": {}, "runs": 0, "at": 0, "why": ""}
        rec["topup"] = tp
    tp["per"] = per
    tp["timeout"] = float(lim.get("itemTimeout") or 8)
    return tp


def topup_rank(rec, cache, parsed, fails):
    """按「最佳」口径排好、还没清单的候选；补过两轮的排到最后不再取。"""
    out = []
    for i, c in enumerate(rec.get("candidates") or []):
        k = content_key(c)
        if not k or cache.get(k):
            continue
        if not (c.get("magnet") or (c.get("link") or "").startswith("http")):
            continue
        h = (c.get("infohash") or magnet_hash(c.get("magnet") or "") or "").lower()
        if int(fails.get(h) or 0) >= TOPUP_TRIES:
            continue
        verdict = candidate_verdict(c, None, parsed)[0]
        if verdict in ("pass", "fail"):
            continue
        out.append((float(c.get("score") or 0), int(c.get("seeders") or 0),
                    str(c.get("indexer") or ""), i))
    out.sort(key=lambda r: (-r[0], -r[1], r[2]))
    return [r[3] for r in out]


def _topup_hold(rec, tp, why=""):
    """补不到清单：搁置等手动。不锁死——换搜索结果会自动解除，手动随时能推。"""
    now = int(time.time())
    tp["at"] = now
    tp["why"] = why or tp.get("why") or "no_meta"
    rec["status"] = "matched"
    rec.pop("chosen", None)
    rec.pop("pushedAt", None)
    rec.pop("error", None)
    rec["holdAt"] = now
    rec["holdReason"] = "no_content"


def topup_step(ctx, st, sid, rules, left=None):
    """给一个场景补取一批清单。返回动作码给守护日志。"""
    rec = st["scenes"].get(sid) or {}
    tp = topup_round(rec, rules)
    cache = st.setdefault("content", {})
    parsed, _ = parse_rules(rules["text"])
    fails = tp.setdefault("fails", {})
    todo = topup_rank(rec, cache, parsed, fails)[:max(1, int(tp.get("per") or 1))]
    if not todo:
        # 能试的都试过了（两次）：别装作还在跑，交给手动
        _topup_hold(rec, tp)
        return "topup:hold:" + sid
    got, why = 0, ""
    for idx in todo:
        cand = (rec.get("candidates") or [])[idx]
        h = (cand.get("infohash") or magnet_hash(cand.get("magnet") or "") or "").lower()
        if left is not None and left() < float(tp.get("timeout") or 8) + 6:
            break
        meta, content = {}, None
        try:
            if magnet_only(cand):
                content = fetch_magnet_content(ctx, cand, budget=tp["timeout"], meta=meta)
            else:
                raw, _m = fetch_torrent(cand.get("link") or "",
                                        timeout=max(2, int(tp.get("timeout") or 8)))
                if raw:
                    content = content_from_torrent(raw)
                    content["src"] = "prefetch"
                else:
                    meta["reason"] = "indexer"
        except HashBusy:
            # 这颗正被推送占着：不算失败，下一轮再看
            continue
        except Exception as e:
            meta["reason"] = meta.get("reason") or "error"
            cand["prefetchError"] = _safe_text(str(e))[:120]
        tp["at"] = int(time.time())
        if content:
            cache[content_key(cand)] = content
            cand["prefetched"] = True
            cand.pop("overQuota", None)
            fails.pop(h, None)
            got += 1
        else:
            why = meta.get("reason") or "no_meta"
            fails[h] = int(fails.get(h) or 0) + 1
        save_state(ctx, st)
    tp["runs"] = int(tp.get("runs") or 0) + 1
    if got:
        screen_scene(st, sid)
        save_state(ctx, st)
        return "topup:ok:%s:%d" % (sid, got)
    tp["why"] = why or tp.get("why") or "no_meta"
    if not topup_rank(rec, cache, parsed, fails):
        _topup_hold(rec, tp, tp["why"])
        return "topup:hold:" + sid
    return "topup:miss:" + sid


def needs_content(rec, parsed, cache):
    """True when a content rule exists but some candidate has no file list yet."""
    if not any(r["field"] in CONTENT_FIELDS for r in parsed):
        return False
    return any(content_key(c) not in cache for c in (rec.get("candidates") or []))


def next_search_target(st):
    now = int(time.time())
    retry = []
    for sid, rec in st["scenes"].items():
        if not (rec.get("code") or rec.get("title")):
            continue
        status = rec.get("status")
        attempts = int(rec.get("attempts") or 0)
        if status == "captured":
            # A scene that has never been tried goes first; one whose search
            # threw has its attempts bumped, so it waits like any other miss.
            if not attempts:
                return sid
            at = next_search_at(rec)
        elif status == "no_result":
            # Never gives up: the ladder tops out at one look a day, so a
            # release that shows up a month later is still caught.
            at = next_search_at(rec)
        elif status == "low_confidence":
            # Candidates exist but none passed on what we can judge yet (some
            # field is still unknown). Re-check once a day: new releases do keep
            # appearing. Magnets do not land here -- they go out and get checked.
            at = int(rec.get("searchedAt") or 0) + BACKOFF[-1] + scene_jitter(rec)
        else:
            continue
        if now >= at:
            # Oldest due first: a scene searched a month ago outranks one whose
            # retry came due a minute ago, so a big backlog keeps rotating.
            retry.append((at, sid))
    if retry:
        retry.sort()
        return retry[0][1]
    return None


# ─── 守护进程开关 ────────────────────────────────────────────────────────

WORKER_SCRIPT = "SceneBackfillWorker.py"


def resolve_apikey(ctx):
    """The worker is a separate process, so it needs its own credential.

    `runPluginOperation` does not always hand the plugin an api key; fall back
    to the one Stash already wrote into its own config.
    """
    if ctx.apikey:
        return ctx.apikey
    cfg_dir = ctx.config_dir()
    if not cfg_dir:
        return ""
    for name in ("config.yml", "config.yaml"):
        p = os.path.join(cfg_dir, name)
        if not os.path.isfile(p):
            continue
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read()
        except OSError:
            continue
        m = re.search(r"(?m)^\s{0,4}api_?key\s*:\s*[\"']?([^\"'\s#]+)", txt)
        if m:
            return m.group(1)
    return ""


def start_worker(ctx, st, want=True):
    """`want` False = 只为这一批任务临时拉起：队列跑完、空闲 30 分钟后自己退，
    不会因为「想要守护」标记在下次开页面时又复活。"""
    conn = {"scheme": ctx.scheme, "host": ctx.host, "port": ctx.port,
            "apikey": resolve_apikey(ctx)}
    script = os.path.join(ctx.plugin_dir, WORKER_SCRIPT)
    if not os.path.isfile(script):
        raise RuntimeError(f"missing {WORKER_SCRIPT}")
    kwargs = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "cwd": ctx.plugin_dir,
        "close_fds": True,
    }
    if os.name == "nt":
        # DETACHED_PROCESS keeps the worker alive after this plugin call returns.
        kwargs["creationflags"] = 0x00000008 | 0x08000000
    else:
        kwargs["start_new_session"] = True
    proc = subprocess.Popen([sys.executable, script, json.dumps(conn)], **kwargs)
    started = int(time.time())
    # `stopping` 故意不动：出门的那份只在 pid 还是它自己时才看得见这个标记，
    # 它退出时自己会清。lastTick 故意往回写 5 秒，只有 worker 自己写的心跳能通过
    # 上面那段「起来了没」的判定。
    if want:
        set_want(ctx, True)
    patch_daemon(ctx, {"pid": proc.pid, "startedAt": started,
                       "lastTick": started - 5, "lastAction": "starting"})

    # A detached child that dies at once (missing module, dead API key) would
    # otherwise look alive to the UI for a full stale window.
    deadline = time.time() + 4
    while time.time() < deadline:
        time.sleep(0.5)
        fd = load_state(ctx).get("daemon") or {}
        if int(fd.get("pid") or 0) == proc.pid and int(fd.get("lastTick") or 0) >= started:
            return proc.pid
        if proc.poll() is not None:
            # Do not leave the pid we optimistically wrote: the UI would show a
            # worker that is not there until the stale window expires. want is
            # cleared too, otherwise every page load would retry a start that
            # already failed.
            # K54：只有记录还写着我们自己才清空。抢锁失败的那份 child 退得很快，
            # 而外面本来健康的那份 worker 的 pid 就被这一句抹成 0 过——它还在跑，
            # 界面上却变成「没开」，之后谁都停不掉它。
            fd = load_state(ctx)
            cur = fd.get("daemon") or {}
            if int(cur.get("pid") or 0) == proc.pid:
                fd["daemon"] = {"pid": 0, "lastTick": 0, "stoppedAt": int(time.time())}
                save_state(ctx, fd, own=("daemon",))
            set_want(ctx, False)
            raise RuntimeError(t_(ctx, "守护进程启动后立刻退出，见 worker.log",
                                  "worker exited right after start, see worker.log"))
    return proc.pid


def daemon_lock_free(ctx):
    """The daemon lock is the only honest answer to "is a worker out there".
    Acquire-and-release: a copy that lost the race exits on its own, but it
    would have overwritten the healthy pid on the way out."""
    lk = RunLock(daemon_lock_path(ctx))
    ok = lk.acquire()
    if ok:
        lk.release()
    return ok


def do_worker(ctx):
    st = load_state(ctx)
    action = str(ctx.arg("action", "status") or "status").strip().lower()
    if action == "start":
        stt = daemon_status(st, ctx)
        if stt["alive"]:
            # Starting a second copy just loses the lock race, so say what is
            # actually happening instead of reporting a failure.
            return {"ok": True, "daemon": stt,
                    "note": "stopping" if stt["stopping"] else "already running"}
        # 没有在跑的东西却留着 stopping（上一版 stop 留下的，或 stop 时守护其实已经
        # 退了）：worker 循环顶部拿它当退出信号，新起的这份会一起步就 break，看着像
        # 「点了启动没反应」。开新一份之前先清掉。
        patch_daemon(ctx, drop=("stopping",))
        set_stop(ctx, False)
        if not daemon_lock_free(ctx):
            # 锁还被拿着 = 外面确实有一份 worker，只是它的 pid 记录被某个抢锁失败
            # 的副本清掉了。别再起一份（起来也是抢锁失败直接退），如实说在跑。
            return {"ok": True, "daemon": stt, "note": "already running"}
        pid = start_worker(ctx, st)
        return {"ok": True, "daemon": daemon_status(st, ctx), "pid": pid}
    if action == "auto":
        # 只有「上次是开着的」才拉起来：用户手动停的、空闲自退的都不算。
        stt = daemon_status(st, ctx)
        if stt["alive"]:
            if stt["stopping"]:
                # K54：正在停的守护不能再记账。stop 之后到 worker 真正退出之间
                # （可能是一整轮 tick，一次搜索二三十秒）alive 仍是 True，页面
                # 这时候加载就会把 want 写回 1，守护退出后下次开页面又复活，
                # 手动停等于没停。
                return {"ok": True, "daemon": stt, "revived": False}
            if not get_want(ctx):
                set_want(ctx, True)   # 老版本起的守护没有这个标记，正在跑就先记账
            return {"ok": True, "daemon": stt, "revived": False}
        if not get_want(ctx) or stt["stopping"] or not daemon_lock_free(ctx):
            return {"ok": True, "daemon": stt, "revived": False}
        pid = start_worker(ctx, st)
        return {"ok": True, "daemon": daemon_status(st, ctx), "pid": pid, "revived": True}
    if action == "stop":
        if not daemon_status(st, ctx)["alive"]:
            if daemon_lock_free(ctx):
                # 本来就没在跑（按钮状态过期了）：只记账「不想跑」，不要留 stopping
                # 标记，否则下一次启动的 worker 会在循环顶部读到它、一起步就退出。
                set_stop(ctx, False)
                set_want(ctx, False)
                patch_daemon(ctx, drop=("stopping",))
                return {"ok": True, "daemon": daemon_status(load_state(ctx), ctx),
                        "note": "not running"}
            # 心跳/pid 记录坏了但锁还被拿着 = 外面真有一份 worker。它的退出判定认
            # 「pid 为 0 或自己的 pid」，所以照常写 stopping 就能让它下一轮退出
            # （K54：否则这份看不见的 worker 从界面上再也停不掉）。
        set_stop(ctx, True)
        set_want(ctx, False)
        # 心跳不动：让界面先显示「正在停止」，而不是 worker 还在收尾时就翻成「已停」。
        patch_daemon(ctx, {"stopping": True})
        return {"ok": True, "daemon": daemon_status(load_state(ctx), ctx), "stopping": True}
    return {"ok": True, "daemon": daemon_status(st, ctx), "control": get_control(st)}


# ─── 入口 ────────────────────────────────────────────────────────────────

# ─── Whisparr pipeline ───────────────────────────────────────────────────
# In whisparr mode the whole "search -> screen -> push to qB/Motrix" half is
# skipped. A captured scene is handed to Whisparr, polled, and the file it
# imported is scanned and linked back. No candidates, no rules, no moving.

def whisparr_push_scene(ctx, st, sid):
    rec = st["scenes"].get(sid) or {}
    xid = whisparr_stash_id(rec)
    if not xid:
        raise RuntimeError(t_(ctx, "这条场景没有 StashDB ID，Whisparr 认不出",
                              "This scene has no StashDB ID, Whisparr cannot match it"))
    W = Whisparr(ctx.config(), load_settings(ctx)["whisparrProfile"])
    W.login()
    movie = W.add_scene(xid, rec.get("title") or rec.get("code") or "",
                        rec.get("date") or "")
    mf = movie.get("movieFile") or {}
    rec["chosen"] = {
        "hash": xid,
        "movieId": movie.get("id"),
        "title": rec.get("title") or rec.get("code") or xid,
        "indexer": "Whisparr",
        "size": int(mf.get("size") or 0),
        "magnet": False,
        "picked": "whisparr",
    }
    rec["status"] = "pushed"
    rec["pushedAt"] = int(time.time())
    rec.pop("holdAt", None)
    rec.pop("error", None)
    return {"ok": True, "hash": xid, "picked": "whisparr", "sceneId": sid}


def _whisparr_row(h, m, q):
    """Turn a Whisparr movie (+ its queue record) into a qB-shaped row."""
    mf = m.get("movieFile") or {}
    has = bool(m.get("hasFile"))
    size = int(mf.get("size") or 0)
    total = size or (int(q.get("size") or 0) if q else 0)
    left = int(q.get("sizeleft") or 0) if q else 0
    done = total if has else (total - left if q and total and left < total else 0)
    progress = 1.0 if has else ((done / total) if total else 0)
    state = "uploading" if has else ("downloading" if q else "queuedDL")
    return {
        "hash": h,
        "name": m.get("title") or "",
        "state": state,
        "progress": progress,
        "size": total,
        "downloaded": done,
        "dlspeed": 0,
        "eta": 0,
        "num_complete": 0,
    }


def collect_progress_whisparr(ctx, st):
    """One Whisparr read drives pushed -> downloaded; row shape matches qB."""
    rows_all = _pushed_rows(st)
    wanted = {h for _, h, rec in rows_all if rec.get("status") != "imported"}
    live, err, ver = {}, "", ""
    try:
        W = Whisparr(ctx.config())
        ver = W.login()
        if wanted:
            movies = W.movies()
            queues = W.queue_map()
            for h in wanted:
                m = movies.get(h)
                if not m:
                    continue
                live[h] = _whisparr_row(h, m, queues.get(int(m.get("id") or 0)))
    except Exception as e:
        err = _safe_text(str(e))[:200]
    changed = 0
    rows = []
    for sid, rec in st["scenes"].items():
        chosen = rec.get("chosen") or {}
        h = (chosen.get("hash") or "").lower()
        if not h or rec.get("status") == "ignored":
            continue
        status = rec.get("status")
        if status == "imported":
            rows.append({
                "sceneId": sid, "code": rec.get("code") or "", "hash": h,
                "name": chosen.get("title") or "", "state": "done",
                "progress": 1, "size": chosen.get("size") or 0,
                "resolution": chosen.get("resolution") or "",
                "downloaded": chosen.get("size") or 0, "dlspeed": 0, "eta": 0,
                "seeders": 0, "ready": False, "status": status,
                "at": int(rec.get("importedAt") or 0),
            })
            continue
        t = live.get(h)
        if not t:
            rows.append({
                "sceneId": sid, "code": rec.get("code") or "", "hash": h,
                "name": chosen.get("title") or "", "state": "missing",
                "progress": 0, "size": chosen.get("size") or 0,
                "resolution": _row_resolution(chosen, None, st, h),
                "downloaded": 0, "dlspeed": 0, "eta": 0, "seeders": 0,
                "ready": False, "status": status,
                **_fail_fields(rec),
            })
            continue
        progress = float(t.get("progress") or 0)
        state = t.get("state") or ""
        ready = progress >= 0.999 and state not in QB_BUSY_STATES
        if ready and status == "pushed":
            rec["status"] = "downloaded"
            # 已经下载完，预取的 .torrent 不再有用途（用户口径：下载完成即删）
            drop_scene_torrents(ctx, rec)
            # 进入「待入库」的时间：只记第一次检测到完成的那一刻，之后不再改
            rec["readyAt"] = int(time.time())
            rec.pop("importFails", None)
            rec.pop("nextImportAt", None)
            changed += 1
        rows.append({
            "sceneId": sid, "code": rec.get("code") or "", "hash": h,
            "name": t.get("name") or chosen.get("title") or "",
            "state": state, "progress": round(progress, 4),
            "size": t.get("size") or 0,
            "resolution": _row_resolution(chosen, t, st, h),
            "downloaded": t.get("downloaded") or 0,
            "dlspeed": t.get("dlspeed") or 0, "eta": t.get("eta") or 0,
            "seeders": t.get("num_complete") or 0,
            "ready": ready, "status": rec.get("status"),
            **_fail_fields(rec),
        })
    if changed:
        save_state(ctx, st)
    for r in rows:
        rec = st["scenes"].get(r["sceneId"]) or {}
        r["shot"] = rel_url(rec.get("shot") or "")
        # 下载页那枚「日期」＝进入下载中的时间。pushedAt 只在推送（含搁置后恢复）
        # 那一刻写一次，暂停 / 失败 / 强制启动都不碰它，所以停在哪天都还是同一天。
        r["pushedAt"] = int(rec.get("pushedAt") or 0)
        # 待入库那枚「日期」＝第一次检测到下载完成；已关联用 at（importedAt）
        r["readyAt"] = int(rec.get("readyAt") or 0)
        # 索引器发布的那条标题：下载弹窗里单独一行，和下载器里的种子名不是一回事
        r["release"] = (rec.get("chosen") or {}).get("title") or ""
    return rows, err, ver


def import_scene_whisparr(ctx, st, sid):
    """Whisparr already imported the file; scan it in place, never move it."""
    cfg = ctx.config()
    rec = st["scenes"].get(sid) or {}
    xid = (rec.get("chosen") or {}).get("hash") or ""
    if not xid:
        raise RuntimeError(t_(ctx, "该场景还没有推送记录", "Nothing pushed for this scene"))
    W = Whisparr(cfg)
    W.login()
    movie = W.find(xid)
    if not movie:
        raise RuntimeError(t_(ctx, "Whisparr 里找不到该场景", "Scene not found in Whisparr"))
    mf = movie.get("movieFile") or {}
    if not movie.get("hasFile") or not mf.get("path"):
        raise RuntimeError(t_(ctx, "Whisparr 还没导入文件", "Whisparr has not imported the file yet"))
    target = whisparr_stash_path(cfg, W, mf["path"])
    if not os.path.isfile(local_path(target)):
        raise RuntimeError(t_(ctx, f"找不到 {target}，检查 Whisparr 根目录映射",
                              f"{target} not found; check the root folder mapping"))
    return _link_scanned_files(ctx, st, sid, [target])


# ─── 合并标记（跨插件约定，见 AGENTS.md「跨插件约定」）──────────────────
# 临时场景没合并成功时，把目标场景 id 写进它的自定义字段。其他插件（nfoSceneParser /
# sceneGallerySync / javstashAutofill+ / sceneTranslateAuto）处理场景前读到这个标记
# 就跳过：它等的是一个马上要被合并掉的残留，写上去的元数据留不住。
# 只在失败时写：成功时标记随临时场景一起删除，留不住也没有读取方，所以不写。
MERGE_TO = "sb_merge_to"
MERGE_AT = "sb_merge_at"


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())


def _mark_merge_failed(ctx, sources, dest):
    """Best effort: a failed mark must never hide the merge error itself."""
    stamp = {"partial": {MERGE_TO: str(dest), MERGE_AT: _now_iso()}}
    for s in sources:
        try:
            ctx.gql("""
            mutation($id: ID!, $v: CustomFieldsInput) {
              sceneUpdate(input: {id: $id, custom_fields: $v}) { id }
            }""", {"id": str(s), "v": stamp})
        except Exception:
            pass


def _clear_merge_mark(ctx, rec):
    """Import gave up: drop the markers so the leftover scenes are handled as
    normal scenes instead of being skipped by every other plugin forever."""
    for s in rec.pop("mergeSources", None) or []:
        try:
            ctx.gql("""
            mutation($id: ID!, $v: CustomFieldsInput) {
              sceneUpdate(input: {id: $id, custom_fields: $v}) { id }
            }""", {"id": str(s), "v": {"remove": [MERGE_TO, MERGE_AT]}})
        except Exception:
            pass


def _link_scanned_files(ctx, st, sid, targets, found=None):
    """Scan the finished files, then merge the scenes Stash made onto the
    original empty scene. Shared by the downloader and Whisparr pipelines.

    Bulk import scans every path once and passes the combined map in; only the
    entries belonging to this scene are used.
    """
    rec = st["scenes"].get(sid) or {}
    if found is None:
        found = scan_and_find_many(ctx, targets)
    # 两边都按 stash_norm 归一：调用方传进来的拼法可能和扫描时不同
    norm = {stash_norm(p): p for p in targets}
    found_by_target = {}
    for k, v in (found or {}).items():
        found_by_target[norm.get(stash_norm(k), k)] = v
    sub = {p: found_by_target[p] for p in targets if p in found_by_target}
    missing = [p for p in targets if p not in sub]
    if missing:
        _mark_import_error(ctx, rec, missing_report(ctx, missing))
        save_state(ctx, st)
        if not sub:
            return {"ok": False, "error": rec["error"]}
    ids = list(sub.values())
    owner = ctx.gql("""
    query($ids: [ID!]!) {
      findFiles(ids: $ids) { files { id path ... on VideoFile { scenes { id } } } }
    }""", {"ids": ids})
    entries = ((owner.get("findFiles") or {}).get("files") or [])
    new_scenes, attached = [], 0
    for e in entries:
        scene_ids = [str(x.get("id")) for x in (e.get("scenes") or [])]
        if sid in scene_ids:
            attached += 1
        elif scene_ids:
            new_scenes.append(scene_ids[0])
    new_scenes = sorted(set(new_scenes))
    merged = False
    assigned = False
    if new_scenes:
        try:
            ctx.gql("""
            mutation($src: [ID!]!, $dst: ID!) {
              sceneMerge(input: {source: $src, destination: $dst, values: {id: $dst}}) {
                id
              }
            }""", {"src": new_scenes, "dst": sid})
        except Exception:
            # 合并失败时临时场景会留在库里。给它写上标记，别的插件的延迟 worker
            # 才不会把一个「等合并的残留」当正常新场景补满元数据（补了也会被下一次
            # 重试合并丢掉，还会留下孤儿演员）。标记本身失败不掩盖真正的异常。
            _mark_merge_failed(ctx, new_scenes, sid)
            st["scenes"].setdefault(sid, {})["mergeSources"] = list(new_scenes)
            raise
        merged = True
        rec.pop("mergeSources", None)
    elif not attached and ids:
        ctx.gql("""
        mutation($sid: ID!, $fid: ID!) {
          sceneAssignFile(input: {scene_id: $sid, file_id: $fid}) { id }
        }""", {"sid": sid, "fid": ids[0]})
        assigned = True
    # How the file reached the scene, so a failure report can say which way it
    # went instead of just "imported".
    link = "merge" if merged else ("assign" if assigned else ("attached" if attached else "none"))
    check = ctx.gql("query($id: ID!){findScene(id: $id){id files{id path}}}", {"id": sid})
    files_now = (check.get("findScene") or {}).get("files") or []
    rec["status"] = "imported" if files_now else "downloaded"
    rec["importedAt"] = int(time.time())
    rec["file"] = {"id": ids[0] if ids else "", "count": len(files_now),
                   "paths": [f["path"] for f in files_now][:8]}
    rec["merged"] = merged
    rec["link"] = link
    if files_now:
        rec.pop("error", None)
        rec.pop("importError", None)
        rec.pop("importFails", None)
        rec.pop("nextImportAt", None)
    else:
        _mark_import_error(ctx, rec, t_(ctx, "合并后原场景仍无文件",
                                        "Original scene still has no file"))
    return {"ok": bool(files_now), "status": rec["status"], "files": len(files_now),
            "merged": merged, "link": link, "error": rec.get("error") or ""}


def run_tick_whisparr(ctx, st, ctrl, src):
    deadline = time.time() + TICK_BUDGET
    actions = []

    def left():
        return deadline - time.time()

    # 1. keep the captured list current
    if left() > 5 and time.time() - int(st.get("lastCapture") or 0) > 300:
        try:
            capture_scenes(ctx, st)
            st["lastCapture"] = int(time.time())
            actions.append("capture")
        except Exception as e:
            actions.append("capture!:" + _safe_text(str(e))[:80])

    # 2. one Whisparr read drives every pushed scene forward
    try:
        _, w_err, _ = collect_progress_whisparr(ctx, st)
        if w_err:
            actions.append("whisparr!:" + w_err[:80])
    except Exception as e:
        actions.append("whisparr!:" + _safe_text(str(e))[:80])

    # 3. import: scan the file Whisparr placed, do not move it
    if ctrl["autoImport"]:
        for sid in [s for s, r in st["scenes"].items()
                    if r.get("status") == "downloaded" and import_due(r)]:
            if left() < 25:
                break
            rec = st["scenes"][sid]
            try:
                res = import_scene_whisparr(ctx, st, sid)
                if res.get("ok"):
                    actions.append("import:" + sid)
                else:
                    if mark_import_fail(rec):
                        _clear_merge_mark(ctx, rec)
                    actions.append("import!:" + sid)
            except Exception as e:
                if mark_import_fail(rec):
                    _clear_merge_mark(ctx, rec)
                rec["error"] = t_(ctx, "入库失败：", "import failed: ") + _safe_text(str(e))[:180]
                rec["importError"] = rec["error"]
                actions.append("import!:" + sid)
            save_state(ctx, st)

    # 4. autoPush: hand captured scenes to Whisparr (no candidates, no rules)
    if ctrl["autoPush"]:
        for sid in sorted(s for s, r in st["scenes"].items() if r.get("status") == "captured"):
            if left() < 20:
                break
            rec = st["scenes"][sid]
            if rec.get("holdAt"):
                continue
            if not _scene_exists(ctx, sid):
                drop_scene_torrents(ctx, rec)
                st["scenes"].pop(sid, None)
                continue
            if not whisparr_stash_id(rec):
                if not rec.get("error"):
                    rec["error"] = t_(ctx, "没有 StashDB ID，Whisparr 认不出",
                                      "No StashDB ID; Whisparr cannot match it")
                    actions.append("skip:" + sid)
                continue
            ok, reason = gate(st, 0)
            if not ok:
                actions.append("gate:" + reason)
                break
            try:
                whisparr_push_scene(ctx, st, sid)
                actions.append("push:" + sid)
            except Exception as e:
                rec["error"] = t_(ctx, "推送失败：", "push failed: ") + _safe_text(str(e))[:180]
                actions.append("push!:" + sid)
            save_state(ctx, st)

    if src == "worker":
        patch_daemon(ctx, {"lastTick": int(time.time()),
                           "lastAction": (actions[-1] if actions else "")[:120]})
    return {"ok": True, "actions": actions,
            "daemon": daemon_status(load_state(ctx), ctx),
            "control": ctrl}


def _torrent_whisparr(ctx, st):
    """Pause/resume = monitored off/on; remove = drop the movie, keep files."""
    action = str(ctx.arg("action", "") or "").strip().lower()
    ids = _id_list(ctx.arg("ids"))
    bulk = _truthy(ctx.arg("bulk", ""), False)
    sid = str(ctx.arg("sceneId", "") or "")
    rows = _inflight_rows(st)
    if ids:
        wanted = set(ids)
        rows = [r for r in rows if r[0] in wanted]
    elif sid:
        rows = [r for r in rows if r[0] == sid]
    elif not bulk:
        rows = []
    if not rows:
        return {"ok": True, "action": action, "count": 0}
    W = Whisparr(ctx.config())
    W.login()
    if action in ("pause", "resume"):
        raise RuntimeError(t_(ctx, "Whisparr 自己管下载，去 Whisparr 里暂停",
                              "Whisparr manages downloads; pause it there"))
    if action in ("remove", "remove_missing"):
        if action == "remove_missing":
            have = W.movies()
            targets = [r for r in rows if r[1] not in have]
        else:
            targets = rows
        for _s, _h, rec in targets:
            mid = int((rec.get("chosen") or {}).get("movieId") or 0)
            if mid:
                try:
                    W.remove(mid)
                except Exception:
                    pass
            rec.pop("error", None)
            _shelve(rec)
        if targets:
            save_state(ctx, st)
        return {"ok": True, "action": action, "count": len(targets)}
    raise RuntimeError("unknown action: " + action)


def do_settings(ctx):
    """Settings page: the yml values plus Whisparr's own profile list, so the
    picker never hardcodes 720p/1080p names that Whisparr may have renamed."""
    cfg = ctx.config()
    out = settings_view(cfg, load_settings(ctx))
    out["profiles"] = []
    # self 模式下不拉档案：那一项本来就不显示，白连一次 Whisparr 只会在日志里
    # 留一条连不上的报错。
    if pipeline_kind(cfg) == "whisparr":
        try:
            out["profiles"] = Whisparr(cfg).profiles()
        except Exception as e:
            out["profilesError"] = _safe_text(str(e))[:160]
    return out


def do_settings_update(ctx):
    """保存插件设置：只动 data/settings.json，不碰 config.yml。

    两种入参：单键 `{key, value}`（旧口径，仍可用），或批量
    `{values: {pushCategory: "x", pushTags: "a, b", pushTagsOn: true}}`——
    插件页的「推送」面板现在是一个保存按钮一次写三项，批量走一次写盘。"""
    args = ctx.args or {}
    keys = ("whisparrProfile", "pushTags", "pushCategory", "pushTagsOn")
    if isinstance(args.get("values"), dict):
        patch = {}
        for k, v in (args.get("values") or {}).items():
            if k not in keys:
                raise RuntimeError("unknown setting: %s" % k)
            patch[k] = v
    else:
        key = args.get("key")
        if key not in keys:
            raise RuntimeError("unknown setting: %s" % key)
        patch = {key: args.get("value")}
    cur = save_settings(ctx, patch)
    return {"ok": True, "settings": {"whisparrProfile": cur["whisparrProfile"],
                                    "pushTags": ", ".join(cur["pushTags"]),
                                    "pushCategory": cur["pushCategory"],
                                    "pushTagsOn": cur["pushTagsOn"]}}


def do_qb_tags(ctx):
    """设置页的标签下拉：只对 qB 有意义。"""
    cfg = ctx.config()
    if downloader_kind(cfg) != "qb":
        return {"supported": False, "tags": []}
    try:
        qb = QB(cfg)
        qb.login()
        return {"supported": True, "tags": qb.tags()}
    except Exception as e:
        return {"supported": True, "tags": [], "error": _safe_text(str(e))[:160]}


def do_qb_tag_create(ctx):
    """在 qB 里新建标签（用户在搜索框里敲了一个库里没有的名字）。"""
    cfg = ctx.config()
    name = str((ctx.args or {}).get("name") or "").strip()
    if not name:
        raise RuntimeError("empty tag")
    if downloader_kind(cfg) != "qb":
        raise RuntimeError("qBittorrent only")
    qb = QB(cfg)
    qb.login()
    qb.create_tags([name])
    return {"ok": True, "tags": qb.tags()}


def do_bootstrap(ctx):
    """一次子进程拿回三份纯本地读：控制项、规则、推送设置。

    Stash 每个 op 都要新起一个 Python 进程（实测冷启动 0.4~0.5s），页面挂载时
    这几份数据原来要发三次，合并成一次能把首访的空等砍掉一半左右。这里刻意
    只做本地读：Whisparr 的档案列表和 qB 的标签都要连网，仍由前端进设置页时
    各自去取（`settingsProfiles: False` 就是告诉前端这一份没有档案）。"""
    out = {"control": do_control(ctx), "rules": do_rules(ctx)}
    st = settings_view(ctx.config(), load_settings(ctx))
    st["profiles"] = []
    out["settings"] = st
    out["settingsProfiles"] = False
    return out


OPS = {
    "bootstrap": do_bootstrap,
    "settings": do_settings,
    "qb_tags": do_qb_tags,
    "qb_tag_create": do_qb_tag_create,
    "settings_update": do_settings_update,
    "selftest": do_selftest,
    "capture": do_capture,
    "badge": do_badge,
    "search": do_search,
    "push": do_push,
    "progress": do_progress,
    "import": do_import,
    "import_status": do_import_status,
    "ignore": do_ignore,
    "done": do_done,
    "rules": do_rules,
    "prefetch": do_prefetch,
    "prefetch_status": do_prefetch_status,
    "eval_rules": do_eval_rules,
    "control": do_control,
    "tick": do_tick,
    "worker": do_worker,
    "torrent": do_torrent,
}


def main():
    raw = sys.stdin.read()
    if not raw.strip():
        emit_error("no input")
        return
    frag = json.loads(raw)
    ctx = Ctx(frag)
    mode = str(ctx.arg("mode", "") or "").strip()
    handler = OPS.get(mode)
    if not handler:
        emit_error(f"unknown mode: {mode}")
        return
    try:
        emit_result(handler(ctx))
    except Exception as e:
        log_error(traceback.format_exc())
        emit_error(_safe_text(str(e)))


if __name__ == "__main__":
    main()
