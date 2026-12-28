#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
JavShotsAuto v1.0.8 — 给 JAV 场景自动补剧照、封面与合集，并建库关联。

链路：番号 → r18.dev 详情（剧照清单 + 封面 URL + series_id）→ 下载剧照到 extrafanart/、
      下载封面（竖版 <base>-poster.jpg、横版 <base>-fanart.jpg）→ 增量扫描 → 确认图片已入库 →
      建库/复用图库（剧照 + 两版封面，封面用竖版）→ 关联场景 → 建/复用合集 Group（front 竖版、
      back 横版）并关联。图片元数据交给 ImageMetaSync（Gallery.Create.Post 钩子）接管，本插件不重写那套规则。

四条硬约束（都是踩过的坑，改代码前先读 README）：
1. Stash 的任务队列是串行的：任务自己跑着的时候，它发起的 metadataScan 只会挂在 READY
   不上场，在任务里「发扫描 + 等结果」必然超时。所以任务（含钩子）只做「入队 + 起后台进程」，
   真正的下载/扫描/建库全在 detached worker 里跑 —— worker 是普通进程，不占任务队列。
2. 图库后建：目录整体原子出现，图片索引确认后才建库。ImageMetaSync 等空库只等约 9 秒，
   等不到就判 no_images 退出且不会自己重跑。
3. 零改动避让 sceneGallerySync：图库标题按它的规则算（剥多碟后缀 + 剥标题后缀），
   建库前多候选探测，命中就复用，保证同一个片子只有一个图库。
4. 状态落本地库，不写 custom_fields：写场景字段会再触发 Scene.Update.Post，钩子自我递归。
"""

import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

# Windows 管道默认 cp936，中文日志会乱码
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)

import config
import log
from stashInterface import StashInterface

PLUGIN_ID = config.PLUGIN_ID

STATE_DIR = os.path.join(_PLUGIN_DIR, ".jsa_state")
STATE_FILE = os.path.join(STATE_DIR, "state.json")
QUEUE_FILE = os.path.join(STATE_DIR, "queue.jsonl")
LOCK_FILE = os.path.join(STATE_DIR, "run.lock")
WORKER_LOG = os.path.join(STATE_DIR, "worker.log")
# 服务器日志页写失败时先存这儿，下一次运行补发（宁可晚，不能丢）
REPORT_PENDING = os.path.join(STATE_DIR, "report_pending.jsonl")

SB_MERGE_TO = "sb_merge_to"
SB_MERGE_AT = "sb_merge_at"
SB_MERGE_TTL = 86400
# stashDiscover 补档「关联后保存剧照与合集」写在场景上的避让标记
SSD_LINK_MEDIA = "ssd_link_media"

# 状态
ST_DONE = "done"            # 图与库都齐了
ST_EMPTY = "empty"          # 源上没剧照
ST_FAILED = "failed"        # 网络/扫描失败，下一次场景更新再试
ST_BLOCKED = "blocked"      # 源站 403（Cloudflare 盾），临时状态，不占 failed 次数
ST_DEFERRED = "deferred"    # 图有了，等演员元数据落定再建库
ST_READONLY = "readonly"    # 目录不可写
ST_NO_CODE = "no_code"      # 认不出番号
ST_NO_SOURCE = "no_source"  # r18 上查不到这个番号（404）
ST_SHOTS_ONLY = "shots_only"  # createGallery 关闭，只落图

# 准备阶段的结果
PREP_SKIP = "skip"
PREP_READY = "ready"   # 图已在盘且已索引，直接建库
PREP_SCAN = "scan"     # 图在盘上，等着入库


class RateLimited(Exception):
    """r18.dev 返回 429：必须退避，不能当空结果缓存"""


class Blocked(Exception):
    """r18.dev 返回 403（Cloudflare 盾）：单独标记，不占 failed 重试次数"""


SHOT_DIR_DEFAULT = "extrafanart"
_SHOT_DIR_BAD = set('<>:"/\\|?*')


def normalize_folder_name(value):
    """剧照文件夹只收场景目录下的相对单层目录名；非法/空回退 extrafanart。"""
    text = str(value or "").strip()
    if not text:
        return SHOT_DIR_DEFAULT
    if (text in (".", "..") or ".." in text or text.endswith(".")
            or any(ch in _SHOT_DIR_BAD or ord(ch) < 32 for ch in text)):
        return SHOT_DIR_DEFAULT
    return text


# ============================================================
# 小工具
# ============================================================
def norm_path(p):
    return os.path.normpath(str(p)).replace("\\", "/")


def strip_multipart(name):
    """ABP-998-C-cd1 → ABP-998（与 sceneGallerySync 的文件名链一致）"""
    out = name
    while True:
        nxt = config.MULTIPART_RE.sub("", out)
        if nxt == out:
            return out or name
        out = nxt


def strip_title_suffix(title):
    """剥掉 CD1 / 中文字幕 之类的尾部标记，与 sceneGallerySync 的默认模式同源"""
    patterns = config.title_suffix_regexes()
    t = (title or "").strip()
    while True:
        nxt = t
        for p in patterns:
            cand = re.sub(p, "", t, flags=re.IGNORECASE).strip()
            if cand != t:
                nxt = cand
                break
        if nxt == t:
            return t
        t = nxt


def pad_content_id(raw):
    """OFJE-614 / ofje614 → ofje00614：DMM CDN 数字部分固定补到 5 位"""
    s = re.sub(r"[^A-Za-z0-9]", "", str(raw or ""))
    m = re.match(r"^([A-Za-z]+)(\d+)$", s)
    if not m:
        return ""
    return m.group(1).lower() + m.group(2).zfill(5)


def jpeg_size(buf):
    """从 JPEG 头部解出宽高，不解码像素"""
    if not buf or buf[:2] != b"\xff\xd8":
        return None
    i, n = 2, len(buf)
    while i + 9 < n:
        if buf[i] != 0xFF:
            i += 1
            continue
        marker = buf[i + 1]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            h = struct.unpack(">H", buf[i + 5:i + 7])[0]
            w = struct.unpack(">H", buf[i + 7:i + 9])[0]
            return w, h
        if marker in (0xD8, 0xD9):
            i += 2
            continue
        seg = struct.unpack(">H", buf[i + 2:i + 4])[0]
        if seg < 2:
            return None
        i += 2 + seg
    return None


def parse_total_size(content_range):
    """"bytes 0-8191/98336" → 98336"""
    m = re.search(r"/(\d+)\s*$", content_range or "")
    return int(m.group(1)) if m else 0


def short(s, n=160):
    s = str(s or "")
    return s if len(s) <= n else s[:n] + "…"


# ============================================================
# HTTP
# ============================================================
class Http:

    _last_json_at = 0.0

    def __init__(self, proxy, timeout):
        handlers = []
        if proxy:
            handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
        self._opener = urllib.request.build_opener(*handlers)
        self._timeout = timeout

    def get(self, url, byte_range=None):
        headers = {"User-Agent": config.USER_AGENT, "Referer": config.DMM_REFERER,
                   "Accept": "image/jpeg,image/*,*/*"}
        if byte_range:
            headers["Range"] = byte_range
        req = urllib.request.Request(url, headers=headers)
        with self._opener.open(req, timeout=self._timeout) as resp:
            return resp.read(), {k.lower(): v for k, v in resp.headers.items()}, resp.status

    def get_json(self, url):
        """返回解析后的 JSON；404 返回 None；429 抛 RateLimited。

        两次调用之间强制间隔，r18.dev 连续请求几次就会 429。"""
        gap = config.JSON_MIN_GAP - (time.time() - Http._last_json_at)
        if gap > 0:
            time.sleep(gap)
        req = urllib.request.Request(url, headers={"User-Agent": config.USER_AGENT,
                                                   "Accept": "application/json"})
        try:
            with self._opener.open(req, timeout=config.JSON_TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code == 429:
                raise RateLimited("429")
            if e.code == 403:
                kind = "cf 403" if str(e.headers.get("cf-mitigated") or "").lower() == "challenge" else "http 403"
                raise Blocked(kind)
            raise
        finally:
            Http._last_json_at = time.time()


# ============================================================
# 主类
# ============================================================
class JavShotsAuto:

    def __init__(self, stash):
        self._stash = stash
        self._settings = None
        self._state = None
        self._lock_fh = None

        s = self.settings()
        self.folder_name = normalize_folder_name(config.get_str(s, "folderName"))
        self.max_images = config.get_int(s, "maxImages", 1, 60)
        self.enumeration = config.get_bool(s, "enumerationFallback")
        self.overwrite = config.get_bool(s, "overwriteExisting")
        self.create_gallery = config.get_bool(s, "createGallery")
        self.create_groups = config.get_bool(s, "createGroups")
        self.write_poster = config.get_bool(s, "writePoster")
        self.batch_size = config.get_int(s, "batchSize", 0, 100000)
        self.progress_every = config.get_int(s, "progressEvery", 0, 100000)
        self.scan_thumbnails = config.get_bool(s, "scanThumbnails")
        self.retry_failed = config.get_bool(s, "retryFailed")
        self._http = Http(config.get_str(s, "proxy"), config.IMAGE_TIMEOUT)
        self._ffmpeg_setting = config.get_str(s, "ffmpegPath")
        self._ffmpeg = None  # 懒解析：设置项 → Stash 配置 → PATH 里的 ffmpeg

    # ---------------- 入口 ----------------
    def process(self):
        mode = self._stash.get_mode()
        hook_type = self._stash.get_hook_type()

        if mode == "background":
            return self.run_worker()

        if hook_type in ("Scene.Create.Post", "Scene.Update.Post"):
            sid = self._stash.get_scene_id()
            if not sid:
                return
            # 正常入队不吭声：日志页那一行由 worker 收尾时汇总（一波钩子合成一条）
            self.warn_abnormal_run()
            self.enqueue([str(sid)], source="hook")
            return

        if mode in ("batch", "scan_all"):
            self.warn_abnormal_run()
            return self.run_task_batch()

        if mode in ("batch_preview", "scan_all_preview"):
            return self.run_task_batch_preview()

        if mode == "scene":
            self.warn_abnormal_run()
            return self.run_task_scene()

        if mode == "report":
            return self.report_only()

        log.LogWarning("unknown mode/hook: mode=%s hook=%s" % (mode, hook_type))

    def settings(self):
        if self._settings is None:
            try:
                self._settings = self._stash.plugin_settings(PLUGIN_ID) or {}
            except Exception:
                self._settings = {}
        return self._settings

    # ---------------- 任务入口：只入队，不在任务里等扫描 ----------------
    def run_task_scene(self):
        sid = self._stash.get_scene_id()
        if not sid:
            log.LogError("scene mode without scene_id")
            return
        scene = self._stash.find_scene(sid)
        if not scene:
            log.LogError("scene %s not found" % sid)
            return
        files = scene.get("files") or []
        name = os.path.basename(files[0]["path"]) if files else "(no file)"
        log.LogInfo("queued scene %s (%s) for background processing" % (sid, name))
        self.enqueue([str(sid)], source="task")
        log.LogInfo("worker runs outside the job queue; see %s for live output"
                    % os.path.basename(WORKER_LOG))

    def _batch_scan(self, pairs, cap=0):
        """按状态缓存筛出这一轮能处理的场景，返回 ([(sid, 图是否已在 extrafanart)], skipped)。
        预览与正式任务共用同一套规则，避免两处漂移；cap>0 时保持「扫到上限就停」的原行为。"""
        picked = []
        skipped = {}
        for sid, path, has_cast in pairs:
            scene_dir = os.path.dirname(path)
            base = strip_multipart(os.path.splitext(os.path.basename(path))[0])
            key = norm_path(scene_dir).lower() + "|" + base.lower()
            entry = self.entry(key)
            status = entry.get("status")
            tries = int(entry.get("tries") or 0)
            if status == ST_DEFERRED:
                # 图落了、当时没演员所以没建库：演员到位就该补建，没演员在批量里也是白跑
                if not has_cast:
                    skipped[status] = skipped.get(status, 0) + 1
                    continue
            elif status == ST_FAILED:
                # 失败的默认不进批量（重跑原地打转）；打开 Retry failed 且没到次数上限才重排
                if not (self.retry_failed and tries < config.MAX_TRIES):
                    skipped[status] = skipped.get(status, 0) + 1
                    continue
            elif status == ST_BLOCKED:
                # 403/CF 拦截是临时状态，不耗 failed 次数，下一轮批量仍可重试
                pass
            elif status and status not in (ST_DONE, ST_SHOTS_ONLY):
                skipped[status] = skipped.get(status, 0) + 1
                continue
            picked.append((sid, os.path.isdir(os.path.join(scene_dir, self.folder_name))))
            if cap and len(picked) >= cap:
                break
        return picked, skipped

    def run_task_batch_preview(self):
        """预检：只数缺口，不下载、不入队、不写 state。"""
        pairs = self._stash.scenes_without_gallery()
        if not pairs:
            log.LogInfo("preview: every scene already has a gallery")
            return {"preview": True, "scenes": 0}
        self.load_state()
        cands, skipped = self._batch_scan(pairs)
        ready = sum(1 for _sid, has_folder in cands if has_folder)
        need = len(cands) - ready
        log.LogInfo("Preview: %d scene(s) without gallery | %d already have %s (link only), "
                    "%d would download | skipped %s"
                    % (len(pairs), ready, self.folder_name, need,
                       ", ".join("%s=%d" % kv for kv in sorted(skipped.items())) or "none"))
        cap = self.batch_size or 0
        if cap and cands:
            log.LogInfo("Preview: one run handles at most %d scene(s), so %d run(s) to cover %d"
                        % (cap, (len(cands) + cap - 1) // cap, len(cands)))
        last = (self._state or {}).get("last_run") or {}
        if last.get("at"):
            log.LogInfo("Preview: last real run %s, processed=%s"
                        % (time.strftime("%Y-%m-%d %H:%M", time.localtime(float(last["at"]))),
                           last.get("processed", 0)))
        log.LogInfo("Preview: nothing downloaded, nothing queued")
        return {"preview": True, "scenes": len(pairs), "eligible": len(cands),
                "folder_ready": ready, "would_download": need, "skipped": skipped}

    def run_task_batch(self):
        pairs = self._stash.scenes_without_gallery()
        if not pairs:
            log.LogInfo("batch: every scene already has a gallery")
            return

        def has_folder(item):
            return os.path.isdir(os.path.join(os.path.dirname(item[1]), self.folder_name))

        total = len(pairs)
        ready = sum(1 for it in pairs if has_folder(it))
        log.LogInfo("batch: %d scene(s) without gallery, %d already have %s"
                    % (total, ready, self.folder_name))

        self.load_state()
        cands, skipped = self._batch_scan(pairs, self.batch_size or 0)
        picked = [sid for sid, _ready in cands]

        if not picked:
            log.LogInfo("batch: nothing eligible (%s)"
                        % (", ".join("%s=%d" % kv for kv in sorted(skipped.items())) or "all cached"))
            return

        self.enqueue(picked, source="batch")
        log.LogInfo("batch: %d scene(s) queued%s"
                    % (len(picked), ", batchSize reached - run again to continue"
                       if len(picked) < total - sum(skipped.values()) else ""))

        last = (self._state or {}).get("last_run") or {}
        if last.get("at"):
            log.LogInfo("last run: %s, processed=%s %s"
                        % (time.strftime("%Y-%m-%d %H:%M", time.localtime(float(last["at"]))),
                           last.get("processed", 0),
                           ", ".join("%s=%d" % kv for kv in sorted((last.get("counts") or {}).items()))))

    # ---------------- 队列与后台 ----------------
    def enqueue(self, scene_ids, source=""):
        if not scene_ids:
            return False
        os.makedirs(STATE_DIR, exist_ok=True)
        now = int(time.time())
        try:
            with open(QUEUE_FILE, "a", encoding="utf-8") as f:
                for sid in scene_ids:
                    f.write(json.dumps({"scene_id": str(sid), "t": now, "src": source}) + "\n")
        except OSError as e:
            log.LogError("queue write failed: %r" % (e,))
            # 入队失败没有 worker 会替它说话，必须当场进日志页
            log.ServerLine("JavShotsAuto: enqueue failed for scene %s: %r"
                           % (", ".join(str(s) for s in scene_ids), e))
            return False
        return self.spawn_worker()

    def spawn_worker(self):
        """派生 detached worker：抢不到锁说明已有 worker 在跑，它会顺手把队列清掉"""
        os.makedirs(STATE_DIR, exist_ok=True)
        python_exe = sys.executable
        script = os.path.abspath(__file__)
        # detached 进程没有 stdin，连接信息随 argv 传过去
        fragment = json.dumps({"server_connection": self._stash.server_connection(),
                               "args": {"mode": "background"}})
        log_fh = open(WORKER_LOG, "a", encoding="utf-8")
        try:
            if sys.platform == "win32":
                subprocess.Popen([python_exe, script, fragment],
                                 creationflags=0x00000008 | 0x00000200,
                                 close_fds=True, cwd=_PLUGIN_DIR, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=log_fh)
            else:
                subprocess.Popen([python_exe, script, fragment], start_new_session=True,
                                 close_fds=True, cwd=_PLUGIN_DIR, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=log_fh)
        except Exception as e:
            log.LogError("worker spawn failed: %r" % (e,))
            # 队列已经写了但没人处理：这条必须进日志页，否则表面「钩子没反应」
            log.ServerLine("JavShotsAuto: worker spawn failed, %d scene(s) left queued: %r"
                           % (self.queued_count(), e))
            return False
        finally:
            log_fh.close()
        return True

    def run_worker(self):
        if not self.acquire_lock():
            # 老 worker 还在：它在 grace 窗口里会把队列吃掉。这里短暂重试几次，
            # 堵掉「老 worker 刚判断队列空、新钩子恰好入队」的毫秒级窗口。
            for _ in range(3):
                time.sleep(1)
                if self.acquire_lock():
                    break
            else:
                return
        self.trim_worker_log()
        self.load_state()
        self._run_ids = []
        self._run_counts = {}
        self._run_errors = []
        self._run_started = time.time()
        self._state["run"] = {"start_at": int(self._run_started), "queued": 0,
                              "alive_at": int(self._run_started)}
        self.save_state()
        self.flush_pending_reports()
        status = "abnormal"
        crash = None
        try:
            while True:
                ids = self.drain_queue()
                if not ids:
                    if self.wait_grace():
                        continue
                    break
                # 同一个场景在一波里被多次 Update 是常态：本轮已处理过的不重复跑，
                # 否则统计里的数字会比 id 多
                fresh = [sid for sid in ids if sid not in self._run_ids]
                if not fresh:
                    continue
                ids = fresh
                self._run_ids.extend(fresh)
                self._state["run"]["queued"] = len(self._run_ids)
                self.touch_run()
                self.save_state()
                try:
                    self.process_batch(ids)
                except Exception as e:
                    log.LogError("worker batch failed: %r" % (e,))
                    if len(self._run_errors) < 20:
                        self._run_errors.append("worker batch failed: %r" % (e,))
                self.save_state()
            status = "done"
        except Exception as e:
            crash = e
            self._run_errors.append("worker crashed: %r" % (e,))
        finally:
            try:
                # 先在持锁状态下落 run.end：钩子若恰好在锁释放后才读状态，
                # 才不会把「刚刚正常结束」误判成硬中断
                self.finish_run(status)
            finally:
                self.release_lock()
        self.report_summary(int(time.time()))
        if crash is not None:
            raise crash

    def finish_run(self, status):
        end_at = int(time.time())
        run = self._state.setdefault("run", {})
        run["end_at"] = end_at
        run["alive_at"] = end_at
        run["status"] = status
        self.save_state()

    def wait_grace(self):
        """队列空了再等 `DRAIN_GRACE_SECONDS` 秒复查：一波钩子合成一条日志，
        低功耗设备 / 入库时别的队列在排队也多给点余量"""
        deadline = time.time() + config.DRAIN_GRACE_SECONDS
        while time.time() < deadline:
            time.sleep(0.5)
            if self.queued_count():
                return True
        return False

    def queued_count(self):
        try:
            with open(QUEUE_FILE, "r", encoding="utf-8") as f:
                return sum(1 for line in f if line.strip())
        except OSError:
            return 0

    def report_summary(self, end_at):
        """把这一轮（可能合并了好几波钩子）的结果写成日志页的 1–4 行"""
        ids = self._run_ids
        if not ids:
            return
        shown = ", ".join(ids[:5]) + (", …+%d" % (len(ids) - 5) if len(ids) > 5 else "")
        stats = ", ".join("%s=%d" % kv for kv in sorted(self._run_counts.items())) or "nothing"
        text = ("JavShotsAuto: %d scene(s) queued (%s) -> %s, %ds"
                % (len(ids), shown, stats, max(0, end_at - int(self._run_started))))
        log.LogInfo(text)
        self.server_log(text)
        failed = [e for e in self._run_errors if e]
        for err in failed[:3]:
            self.server_log("JavShotsAuto: %s" % err[:300])
        if len(failed) > 3:
            self.server_log("JavShotsAuto: +%d more failure(s), see worker.log"
                            % (len(failed) - 3))

    def server_log(self, text):
        """写一行进 Stash 服务器日志页；失败重试一次，还失败就落 pending，下次补发"""
        for attempt in (1, 2):
            try:
                self._stash.run_plugin_operation(PLUGIN_ID, {"mode": "report", "text": text})
                return True
            except Exception as e:
                log.LogDebug("server log attempt %d failed: %r" % (attempt, e))
                if attempt == 1:
                    time.sleep(1)
        self.pending_report(text)
        return False

    def pending_report(self, text):
        try:
            os.makedirs(STATE_DIR, exist_ok=True)
            with open(REPORT_PENDING, "a", encoding="utf-8") as f:
                f.write(json.dumps({"t": int(time.time()), "text": text}, ensure_ascii=False) + "\n")
        except OSError as e:
            log.LogError("pending report write failed: %r" % (e,))

    def flush_pending_reports(self):
        """上次没发出去的日志行，这一次补发（加 `(delayed)` 前缀，不伪装成刚发生）"""
        try:
            with open(REPORT_PENDING, "r", encoding="utf-8") as f:
                lines = [l.strip() for l in f if l.strip()]
        except OSError:
            return
        if not lines:
            return
        left = []
        for line in lines:
            try:
                text = str(json.loads(line).get("text") or "")
            except ValueError:
                continue
            if not text:
                continue
            if not self.server_log("(delayed) %s" % text):
                left.append(line)
        try:
            if left:
                with open(REPORT_PENDING, "w", encoding="utf-8") as f:
                    f.write("\n".join(left) + "\n")
            else:
                os.unlink(REPORT_PENDING)
        except OSError as e:
            log.LogError("pending report cleanup failed: %r" % (e,))

    def warn_abnormal_run(self):
        """上一次 worker 没写 run.end（被 kill / 容器重启 / 崩溃）时，钩子先喊一嗓子。

        判据再加「alive_at 超过 5 分钟」，避免把正在干活的 worker 误判成死掉；
        警告用旁路文件记「已提醒过哪一轮」，不去改 state.json —— 钩子进程写状态库会
        和 worker 抢写，宁可多记一个文件也不冒丢数据点风险。"""
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                state = json.load(f)
        except (OSError, ValueError):
            return
        if not isinstance(state, dict):
            return
        run = state.get("run") or {}
        if not run or run.get("end_at"):
            return
        alive_at = int(run.get("alive_at") or run.get("start_at") or 0)
        # 锁能抢到 = 没有任何 worker 在跑，上一轮必定是硬中断；锁被占着且心跳还新，
        # 就认为它正在干活，别误报
        no_worker = False
        if self.acquire_lock():
            self.release_lock()
            no_worker = True
        if not no_worker and time.time() - alive_at < 300:
            return
        marker = os.path.join(STATE_DIR, "run_abnormal.warned")
        try:
            with open(marker, "r", encoding="utf-8") as f:
                if f.read().strip() == str(alive_at):
                    return
        except OSError:
            pass
        log.ServerLine("JavShotsAuto: previous run ended abnormally at %s (%d scene(s) may "
                       "still be queued)"
                       % (time.strftime("%H:%M:%S", time.localtime(alive_at)),
                          int(run.get("queued") or 0)))
        try:
            with open(marker, "w", encoding="utf-8") as f:
                f.write(str(alive_at))
        except OSError:
            pass

    @staticmethod
    def trim_worker_log(limit=2 * 1024 * 1024):
        """worker.log 只追加会越滚越大；超限就清空（父进程是 append 打开，写回去仍落在末尾）"""
        try:
            if os.path.getsize(WORKER_LOG) > limit:
                with open(WORKER_LOG, "w", encoding="utf-8"):
                    pass
        except OSError:
            pass

    def process_batch(self, ids):
        """下载 → 一次性扫所有目录 → 逐场景建库。扫描必须放在这里（不在任务里）"""
        log.LogInfo("worker: %d scene(s) queued" % len(ids))
        counts = {}
        pending = []
        scan = []
        total = len(ids)
        seen = [0]  # 已过账的场景数（用列表包一层，下面直接改）

        def fail(sid, reason):
            """记一条会进日志页的失败原因（最多留 20 条，够定位就行）"""
            text = "scene %s: %s" % (sid, reason)
            log.LogError(text)
            if len(self._run_errors) < 20:
                self._run_errors.append(text)

        def tick():
            """每 progress_every 个场景往 Stash 日志里播一条统计"""
            seen[0] += 1
            self.touch_run()
            self.save_state()
            every = self.progress_every
            if every > 0 and seen[0] % every == 0 and seen[0] < total:
                self.report_progress(seen[0], total, counts)

        for sid in ids:
            try:
                state, ctx = self.prepare(sid)
            except Exception as e:
                counts["error"] = counts.get("error", 0) + 1
                fail(sid, "prepare failed: %r" % (e,))
                tick()
                continue
            if state == PREP_SKIP:
                log.LogDebug("scene %s skipped: %s" % (sid, ctx))
                counts["skip_" + str(ctx)] = counts.get("skip_" + str(ctx), 0) + 1
                tick()
                continue
            if state == PREP_READY:
                result = self.finalize(ctx)
                counts[result] = counts.get(result, 0) + 1
                if result == ST_FAILED:
                    fail(sid, "gallery/build step failed (see worker.log)")
                tick()
                continue
            pending.append(ctx)
            for p in ctx["scan"]:
                if p not in scan:
                    scan.append(p)

        if pending:
            log.LogInfo("scanning %d path(s) for %d scene(s)" % (len(scan), len(pending)))
            self.scan_paths(scan)
            for ctx in pending:
                indexed = self.wait_indexed(ctx)
                if len(indexed) < len(ctx["paths"]):
                    self.mark(ctx["key"], ST_FAILED, count=len(ctx["paths"]),
                              reason="not indexed", scene_id=ctx["scene_id"])
                    counts[ST_FAILED] = counts.get(ST_FAILED, 0) + 1
                    fail(ctx["scene_id"], "%d/%d image(s) not indexed after scan"
                         % (len(ctx["paths"]) - len(indexed), len(ctx["paths"])))
                    tick()
                    continue
                ctx["indexed"] = indexed
                if (ctx["poster"] and not ctx["poster_id"]) or (ctx["fanart"] and not ctx["fanart_id"]):
                    index = self._stash.find_images_in_dir(ctx["scene_dir"])
                    for key, pid in (("poster", "poster_id"), ("fanart", "fanart_id")):
                        if ctx[key] and not ctx[pid]:
                            ctx[pid] = index.get(norm_path(ctx[key]).lower(), "")
                            if not ctx[pid]:
                                log.LogDebug("scene %s: %s not indexed (scan may be async)"
                                             % (ctx["scene_id"], key))
                result, _ = self.ensure_gallery_ctx(ctx)
                counts[result] = counts.get(result, 0) + 1
                if result == ST_FAILED:
                    fail(ctx["scene_id"], "gallery/build step failed (see worker.log)")
                tick()

        for k, v in counts.items():
            self._run_counts[k] = self._run_counts.get(k, 0) + v
        stats = ", ".join("%s=%d" % kv for kv in sorted(counts.items()))
        log.LogInfo("worker done: %d scene(s), %s" % (total, stats or "nothing"))
        self._state["last_run"] = {"at": int(time.time()), "processed": total, "counts": counts}

    def drain_queue(self):
        proc = QUEUE_FILE + ".proc"
        try:
            os.replace(QUEUE_FILE, proc)
        except OSError:
            return []
        ids, seen = [], set()
        try:
            with open(proc, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        sid = str(json.loads(line).get("scene_id"))
                    except ValueError:
                        continue
                    if sid and sid not in seen:
                        seen.add(sid)
                        ids.append(sid)
        except OSError:
            pass
        try:
            os.unlink(proc)
        except OSError:
            pass
        return ids

    # ---------------- 单实例锁 ----------------
    def acquire_lock(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        try:
            fh = open(LOCK_FILE, "a+b")
        except OSError as e:
            log.LogError("lock open failed: %r" % (e,))
            return False
        try:
            if os.name == "nt":
                import msvcrt
                fh.seek(1 << 20)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            return False
        self._lock_fh = fh
        return True

    def release_lock(self):
        fh, self._lock_fh = self._lock_fh, None
        if fh is not None:
            try:
                fh.close()  # 关闭句柄即释放；不删文件，删了会让后来者锁到新 inode
            except OSError:
                pass

    # ---------------- 状态库 ----------------
    def load_state(self):
        self._state = {"version": 1, "entries": {}}
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("entries"), dict):
                self._state = data
        except (OSError, ValueError):
            pass

    def save_state(self):
        if self._state is None:
            return
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._state, f, ensure_ascii=False)
            os.replace(tmp, STATE_FILE)
        except OSError as e:
            log.LogError("state save failed: %r" % (e,))

    def entry(self, key):
        return (self._state.get("entries") or {}).get(key) or {}

    def touch_run(self):
        """刷新「worker 还活着」的时间戳，供下一次钩子判断上一轮有没有异常中断"""
        run = (self._state or {}).get("run")
        if isinstance(run, dict):
            run["alive_at"] = int(time.time())

    def mark(self, key, status, count=None, reason="", scene_id=None, gallery_id=None,
             series_id=None, series_name=None, poster_url=None, fanart_url=None,
             no_landscape=None):
        entries = self._state.setdefault("entries", {})
        e = entries.get(key) or {}
        prev_tries = int(e.get("tries") or 0)
        entries[key] = {
            "status": status,
            "at": int(time.time()),
            "count": int(count if count is not None else e.get("count") or 0),
            "tries": prev_tries + 1 if status == ST_FAILED else 0,
            "reason": (reason or "")[:200],
            "scene_id": str(scene_id or e.get("scene_id") or ""),
            "gallery_id": str(gallery_id or e.get("gallery_id") or ""),
            # series 一旦拿到就留着：后面几趟可能根本不查 r18（图都在盘上了）
            "series_id": str(series_id or e.get("series_id") or ""),
            "series_name": str(series_name or e.get("series_name") or ""),
            "poster_url": str(poster_url or e.get("poster_url") or ""),
            "fanart_url": str(fanart_url or e.get("fanart_url") or ""),
            # 源上只有竖版（素人向常见）：记住一次，以后不再为横版反复查 r18 / 探 CDN
            "no_landscape": bool(no_landscape if no_landscape is not None
                                 else e.get("no_landscape")),
        }
    def cache_allows(self, entry, force=False):
        """返回 (是否可以处理, 跳过原因)

        不做时间冷却：查不到番号、源上没图、目录不可写都是稳定结论，记过就不再试；
        失败（网络抖动 / 索引滞后）留给下一次场景更新，但只给 MAX_TRIES 次机会——
        凑不齐索引这种每次都失败的场景不该无限重扫。批量任务那边只挑没试过的场景。"""
        status = entry.get("status")
        if not status or force:
            return True, ""
        if status == ST_FAILED:
            tries = int(entry.get("tries") or 0)
            if tries >= config.MAX_TRIES:
                return False, "failed_x%d" % config.MAX_TRIES
            return True, ""
        if status == ST_BLOCKED:
            return True, ""
        return False, status

    # ---------------- 单场景：准备 ----------------
    def prepare(self, scene_id, force=False):
        """返回 (PREP_SKIP|PREP_READY|PREP_SCAN, 上下文或原因)"""
        scene = self._stash.find_scene(scene_id)
        if not scene:
            return PREP_SKIP, "gone"
        files = scene.get("files") or []
        if not files or not files[0].get("path"):
            return PREP_SKIP, "no_file"  # binge / stashDiscover 的纯元数据条目

        if self.pending_merge(scene):
            return PREP_SKIP, "merge"
        if str((scene.get("custom_fields") or {}).get(SSD_LINK_MEDIA) or "").strip() == "1":
            return PREP_SKIP, "ssd_link_media"

        scene_path = files[0]["path"]
        scene_dir = os.path.dirname(scene_path)
        scene_base = os.path.splitext(os.path.basename(scene_path))[0]
        base = strip_multipart(scene_base)
        key = norm_path(scene_dir).lower() + "|" + base.lower()

        entry = self.entry(key)
        cached_series = str(entry.get("series_id") or "")
        cached_name = str(entry.get("series_name") or "")

        # 已经有图库的场景一律不碰：封面与合集只在「建库这一趟」顺手做掉
        if scene.get("galleries") and not force:
            return PREP_SKIP, "has_gallery"

        if entry.get("status") in (ST_DONE, ST_SHOTS_ONLY):
            # 走到这里说明场景现在没有图库：图库被删了，或之后才打开 createGallery。
            # 图还在盘上，重建一次即可，不重新下载。
            force = True
        elif entry.get("status") == ST_DEFERRED:
            # 上一趟图落了、但当时没有演员所以没建库：演员落定后放行重建（图在盘上，不重下）。
            # 演员还没来就继续等，别每次更新都白跑一趟。
            if not scene.get("performers"):
                return PREP_SKIP, "deferred"
            force = True
        ok, why = self.cache_allows(entry, force=force)
        if not ok:
            log.LogDebug("scene %s (%s): %s" % (scene_id, base, why))
            return PREP_SKIP, why

        folder = os.path.join(scene_dir, self.folder_name)
        existing = self.list_images(folder)
        poster_target = os.path.join(scene_dir, scene_base + config.POSTER_NAME_SUFFIX)
        fanart_target = os.path.join(scene_dir, scene_base + config.FANART_NAME_SUFFIX)

        need_shots = not existing
        # 源上只有竖版的场景（素人向常见）记过一次就不再为横版重查
        skip_fanart = bool(entry.get("no_landscape")) and os.path.isfile(poster_target)
        # 封面按「够不够好」判断：盘上是小图（147×200、裁出来 400 宽）时这一趟会顺手升级
        need_poster = self.write_poster and (
            self.overwrite or not self.good_poster(poster_target)
            or (not skip_fanart and not self.good_poster(fanart_target, config.BIG_FANART_W)))
        # 合集信息（series）只在「这一趟会建合集且缓存里没有」时才值得再查一次
        need_series = (self.create_groups and not scene.get("groups")
                       and not cached_series)

        cid = ""
        detail = None
        if need_shots or need_poster or need_series:
            # 番号只在本地算，不发请求
            cid = self.resolve_content_id(scene, base)
            if need_shots and not cid:
                log.LogInfo("scene %s (%s): no content id, skipped" % (scene_id, base))
                self.mark(key, ST_NO_CODE, reason="no content id", scene_id=scene_id)
                return PREP_SKIP, "no_code"
            if cid:
                detail = self.fetch_detail(cid)

        if need_shots:
            if not os.access(scene_dir, os.W_OK):
                log.LogWarning("scene %s: %s is not writable (check PUID/PGID and ACL)"
                               % (scene_id, scene_dir))
                self.mark(key, ST_READONLY, reason="dir not writable", scene_id=scene_id)
                return PREP_SKIP, "readonly"
            if detail is None or detail["state"] != "ok":
                state = (detail or {}).get("state") or "error"
                if state == "blocked":
                    reason = str((detail or {}).get("reason") or "http 403")
                    log.LogInfo("scene %s (%s): source blocked (%s)"
                                % (scene_id, base, reason))
                    self.mark(key, ST_BLOCKED, count=0, reason=reason, scene_id=scene_id)
                    return PREP_SKIP, "blocked"
                reason = "r18 404" if state == "notfound" else state
                log.LogInfo("scene %s (%s): source said %s" % (scene_id, base, reason))
                self.mark(key, ST_NO_SOURCE if state == "notfound" else ST_FAILED,
                          count=0, reason=reason, scene_id=scene_id)
                return PREP_SKIP, state
            if not detail["shots"]:
                log.LogInfo("scene %s (%s): no screenshots on source" % (scene_id, base))
                self.mark(key, ST_EMPTY, count=0, reason="empty gallery", scene_id=scene_id)
                return PREP_SKIP, "empty"
            saved = self.download_shots(detail["shots"][:self.max_images], folder, base)
            if not saved:
                self.mark(key, ST_EMPTY, count=0, reason="all downloads rejected", scene_id=scene_id)
                return PREP_SKIP, "download_failed"
            existing = saved
            log.LogInfo("scene %s (%s): %d screenshot(s) saved"
                        % (scene_id, base, len(existing)))

        # 竖版 poster + 横版 fanart 都落到视频同目录（与旧刮削器同名，能直接复用）
        poster_path = fanart_path = ""
        poster_url = fanart_url = ""
        no_landscape = False
        if self.write_poster:
            if self.good_poster(poster_target) and not self.overwrite:
                poster_path = poster_target
            elif detail is not None:
                poster_path, poster_url = self.ensure_poster(
                    scene_dir, scene_base, poster_target, detail, cid or "")
            if self.good_poster(fanart_target, config.BIG_FANART_W) and not self.overwrite:
                fanart_path = fanart_target
            elif detail is not None and not skip_fanart:
                fanart_path, fanart_url = self.ensure_fanart(
                    scene_dir, scene_base, fanart_target, detail, cid or "")
                if not fanart_path:
                    no_landscape = True
                    log.LogDebug("scene %s (%s): no landscape jacket on source, remembered"
                                 % (scene_id, base))
            if not fanart_path:
                no_landscape = True

        index = self._stash.find_images_in_dir(scene_dir)
        indexed = self.match_index(folder, existing)
        poster_id = index.get(norm_path(poster_path).lower(), "") if poster_path else ""
        fanart_id = index.get(norm_path(fanart_path).lower(), "") if fanart_path else ""
        # 这趟没重新下载就沿用上次记住的地址，合集封面还能挂上
        if not poster_url:
            poster_url = str(entry.get("poster_url") or "")
        if not fanart_url:
            fanart_url = str(entry.get("fanart_url") or "")
        # 盘上封面早就有了（老库）时没记过地址：只在要建合集时用 Range 探一下，
        # 合集封面直接吃 URL，不必再下一遍全图；已知源上没有横版的就不再探
        if need_series and cid and (not poster_url or (not fanart_url and not no_landscape)):
            src = self.poster_sources(cid, detail or {})
            if not poster_url:
                poster_url = self.probe_url([u for u in src if u.endswith("ps.jpg")])
            if not fanart_url and not no_landscape:
                fanart_url = self.probe_url([u for u in src if u.endswith("pl.jpg")])

        scan = []
        if len(indexed) < len(existing):
            scan.append(folder)
        for p, i in ((poster_path, poster_id), (fanart_path, fanart_id)):
            if p and not i:
                scan.append(p)

        ctx = {"scene": scene, "scene_id": str(scene.get("id") or scene_id),
               "scene_dir": scene_dir, "scene_base": scene_base, "base": base, "key": key,
               "folder": folder, "paths": existing, "indexed": indexed,
               "poster": poster_path, "poster_id": poster_id, "poster_url": poster_url,
               "fanart": fanart_path, "fanart_id": fanart_id, "fanart_url": fanart_url,
               "cid": cid, "series_id": (detail or {}).get("series_id") or cached_series,
               "series_name": (detail or {}).get("series_name") or cached_name,
               "no_landscape": no_landscape or bool(entry.get("no_landscape")),
               "scan": scan}
        return (PREP_SCAN if scan else PREP_READY), ctx

    def finalize(self, ctx):
        result, gid = self.ensure_gallery_ctx(ctx)
        return result

    def pending_merge(self, scene):
        cf = scene.get("custom_fields") or {}
        to = cf.get(SB_MERGE_TO)
        if not to:
            return None
        try:
            stamp = time.mktime(time.strptime(cf.get(SB_MERGE_AT) or "", "%Y-%m-%dT%H:%M:%S"))
            if time.time() - stamp > SB_MERGE_TTL:
                return None
        except (ValueError, TypeError, OverflowError):
            pass
        return to

    # ---------------- 番号 → 剧照 ----------------
    def resolve_content_id(self, scene, base):
        # 1) urls 里的 r18 链接（已经带补齐后的 id）
        for u in scene.get("urls") or []:
            m = config.R18_ID_RE.search(str(u))
            if m:
                return pad_content_id(m.group(1)) or m.group(1).lower()
        # 2) 标准番号 code
        for raw in (scene.get("code"), base):
            m = config.CODE_RE.match(str(raw or "").strip())
            if m:
                return pad_content_id(m.group(1) + m.group(2))
        return ""

    def fetch_detail(self, cid):
        """一次 combined JSON 拿齐：state / shots / jacket / thumb / series"""
        out = {"state": "error", "shots": [], "jacket": "", "thumb": "",
               "series_id": "", "series_name": "", "reason": ""}
        # 与 stashDiscover 同一个接口：/detail/-/combined=<cid>/json
        url = config.R18_JSON_BASE + "=" + cid + "/json"
        data = None
        for attempt in range(3):
            try:
                data = self._http.get_json(url)
                break
            except RateLimited:
                log.LogWarning("r18 rate limited on %s, will retry later" % cid)
                out["state"] = "ratelimited"
                return out
            except Blocked as e:
                log.LogWarning("r18 blocked for %s: %s" % (cid, e))
                out["state"] = "blocked"
                out["reason"] = str(e) or "http 403"
                return out
            except Exception as e:
                # 超时/断连偶发，重试两次；仍失败就降级（没有 series 就不建合集，封面照旧落盘）
                if attempt < 2:
                    log.LogDebug("r18 json retry %d for %s: %r" % (attempt + 1, cid, e))
                    time.sleep(config.JSON_MIN_GAP * (attempt + 1))
                    continue
                log.LogWarning("r18 json failed for %s: %r" % (cid, e))
                return out

        if data is None:
            out["state"] = "notfound"
            return out
        if not isinstance(data, dict):
            return out

        out["jacket"] = str(data.get("jacket_full_url") or "")
        out["thumb"] = str(data.get("jacket_thumb_url") or "")
        out["series_id"] = str(data.get("series_id") or "")
        # r18 页面上显示英文，但 JSON 同时给了日文原名：建合集用日文（与库内其它合集一致）
        out["series_name"] = str(data.get("series_name_ja")
                                 or data.get("series_name_en")
                                 or data.get("series_name") or "").strip()

        shots = []
        for item in data.get("gallery") or []:
            u = self.shot_url(item)
            if u:
                shots.append(u)
        if not shots and self.enumeration:
            shots = self.enumerate_shots(cid)
        out["shots"] = shots
        out["state"] = "ok" if shots else "empty"
        return out

    # ---------------- 封面（jacket） ----------------
    @staticmethod
    def image_dims(path):
        """读盘上封面的宽高（只看文件头，不解码）；读不出返回 (0, 0)"""
        try:
            if not os.path.isfile(path) or os.path.getsize(path) < config.MIN_POSTER_BYTES:
                return 0, 0
            with open(path, "rb") as f:
                head = f.read(64 * 1024)
        except OSError:
            return 0, 0
        size = jpeg_size(head)
        return (size[0], size[1]) if size else (0, 0)

    def good_poster(self, path, min_w=None):
        """盘上封面算不算「够用」= 存在 + 体积够 + 宽度达标。

        宽度是后加的：以前只看体积，落到 147×200 小图或 800×538 横版裁出的 400 宽之后
        就再也不升级了。读不出尺寸（PNG、异常头）按合格处理——别人的文件不去动。"""
        try:
            if not os.path.isfile(path) or os.path.getsize(path) < config.MIN_POSTER_BYTES:
                return False
        except OSError:
            return False
        w, _ = self.image_dims(path)
        if not w:
            return True
        return w >= (min_w or config.BIG_POSTER_W)

    @staticmethod
    def image_data_url(path):
        """把盘上封面读成 data URL，供 groupCreate 的 front/back_image 直接吃。

        Stash 的 GroupCreateInput 明确接受「URL 或 base64 data URL」，走这条就只解码落
        blob，不再从公网下一遍；返回 (data_url, 字节数)，读不到返回 ("", 0)。
        日志里只打尺寸，别把 base64 打出去。"""
        if not path:
            return "", 0
        try:
            with open(path, "rb") as f:
                raw = f.read()
        except OSError:
            return "", 0
        if not raw:
            return "", 0
        mime = "image/png" if str(path).lower().endswith(".png") else "image/jpeg"
        return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii")), len(raw)

    def ensure_poster(self, scene_dir, scene_base, target, detail, cid):
        """落/升级竖版封面到 <场景文件>-poster.jpg；返回 (路径, 实际用的 URL)。

        候选按质量排：awsimgsrc 的 ps（1032×1468 竖版，直接用）→ awsimgsrc 的 pl
        （2184×1468 横版双面，贴右边缘按竖版比例裁出正封）→ pics 的 pl（800×538，同样贴右边缘裁）→ 任一小竖版兜底。
        盘上已有更差的封面（147×200、裁出来只有 400 宽）时升级成大的；拿不到更大的就保留原文件，
        绝不因为这一趟没下到就把已有封面丢掉。"""
        have_w, _ = self.image_dims(target)
        if self.good_poster(target) and not self.overwrite:
            return target, ""
        best = None
        for url in self.poster_sources(cid, detail):
            data, w, h = self.fetch_jacket(url)
            if not data:
                continue
            if w >= h * config.POSTER_LANDSCAPE_RATIO:
                cw = self.crop_width(w, h)
                cropped = self.crop_right_half(data, w, h)
                if not cropped:
                    log.LogDebug("crop unavailable for %s (%sx%s)" % (scene_base, w, h))
                    continue
                data, w = cropped, cw
            if best is None or w > best[1]:
                best = (data, w, h, url)
            if w >= config.BIG_POSTER_W:
                break
        if best is None:
            log.LogDebug("no usable portrait jacket for %s" % scene_base)
            return (target, "") if os.path.isfile(target) else ("", "")
        if have_w and not self.overwrite and best[1] <= have_w:
            log.LogDebug("%s: local poster is %dpx wide, source only %dpx, kept"
                         % (scene_base, have_w, best[1]))
            return target, ""
        path = self.save_poster_file(target, best[0], best[1], best[2], scene_base)
        if not path:
            return (target, "") if os.path.isfile(target) else ("", "")
        if have_w and have_w < best[1]:
            log.LogInfo("poster upgraded for %s (%dpx -> %dpx)" % (scene_base, have_w, best[1]))
        return path, best[3]

    def ensure_fanart(self, scene_dir, scene_base, target, detail, cid):
        """落/升级横版封面到 <场景文件>-fanart.jpg：直接用 pl（awsimgsrc 2184 宽优先），不裁不缩。

        只挑 pl 与「无后缀」的候选，省掉把 ps 竖版整张下回来再丢掉的那一趟。
        盘上已有 800 宽的老图时升级成 2184；拿不到更大的就保留原文件。"""
        have_w, _ = self.image_dims(target)
        if self.good_poster(target, config.BIG_FANART_W) and not self.overwrite:
            return target, ""
        urls = [u for u in self.poster_sources(cid, detail) if u.endswith("pl.jpg")]
        urls += [u for u in self.poster_sources(cid, detail)
                 if not u.endswith(("ps.jpg", "pl.jpg"))]
        best = None
        for url in urls:
            data, w, h = self.fetch_jacket(url)
            if not data:
                continue
            if w < h * config.POSTER_LANDSCAPE_RATIO:
                continue  # 只要横的
            if best is None or w > best[1]:
                best = (data, w, h, url)
            if w >= config.BIG_FANART_W:
                break
        if best is None:
            log.LogDebug("no usable landscape jacket for %s" % scene_base)
            return (target, "") if os.path.isfile(target) else ("", "")
        if have_w and not self.overwrite and best[1] <= have_w:
            return target, ""
        path = self.save_poster_file(target, best[0], best[1], best[2], scene_base, kind="fanart")
        if not path:
            return (target, "") if os.path.isfile(target) else ("", "")
        if have_w and have_w < best[1]:
            log.LogInfo("fanart upgraded for %s (%dpx -> %dpx)" % (scene_base, have_w, best[1]))
        return path, best[3]

    @staticmethod
    def portrait_url(cid, detail):
        """合集 front_image 用的竖版地址；跟 ensure_poster 第一候选一致"""
        return JavShotsAuto.poster_sources(cid, detail)[0] if cid else ""

    @staticmethod
    def landscape_url(cid, detail):
        """合集 back_image 用的横版地址（awsimgsrc pl）"""
        if not cid:
            return ""
        for url in JavShotsAuto.poster_sources(cid, detail):
            if url.endswith("pl.jpg"):
                return url
        return ""

    @staticmethod
    def poster_sources(cid, detail):
        """封面候选 URL，从好到差；namespace 顺序按 jacket 原链接推断，再补另一种"""
        order = []
        full = detail.get("jacket") or ""
        for ns in config.AWS_NAMESPACES:
            if "/" + ns + "/" in full:
                order.append(ns)
        for ns in config.AWS_NAMESPACES:
            if ns not in order:
                order.append(ns)
        urls = []
        for ns in order:
            urls.append("%s/%s/%s/%sps.jpg" % (config.AWS_BASE, ns, cid, cid))
        for ns in order:
            urls.append("%s/%s/%s/%spl.jpg" % (config.AWS_BASE, ns, cid, cid))
        if full:
            urls.append(full)
        if detail.get("thumb"):
            urls.append(detail["thumb"])
        out = []
        for u in urls:
            if u not in out:
                out.append(u)
        return out

    @staticmethod
    def save_poster_file(target, data, w, h, scene_base, kind="poster"):
        tmp = target + ".part"
        try:
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, target)
        except OSError as e:
            log.LogError("%s write failed for %s: %r" % (kind, scene_base, e))
            return ""
        log.LogInfo("%s saved for %s (%sx%s)" % (kind, scene_base, w, h))
        return target

    def probe_url(self, urls):
        """只取 1KB 头判断哪个地址能用（awsimgsrc 支持 Range，不支持 HEAD）"""
        for u in urls:
            try:
                _, _, status = self._http.get(u, byte_range="bytes=0-1023")
            except Exception:
                continue
            if status in (200, 206):
                return u
        return ""

    def fetch_jacket(self, url):
        """返回 (字节, 宽, 高)；占位图（90×122）与过小的图当失败"""
        if not url:
            return None, 0, 0
        try:
            body, _, _ = self._http.get(url)
        except Exception as e:
            log.LogDebug("jacket download failed %r: %r" % (url, e))
            return None, 0, 0
        size = jpeg_size(body)
        if not size:
            return None, 0, 0
        if size[0] < config.MIN_POSTER_W or size[1] < config.MIN_POSTER_W:
            return None, size[0], size[1]
        return body, size[0], size[1]

    @staticmethod
    def crop_width(w, h):
        """横版双封面里正封的宽度：按竖版 ps 的比例（1032/1468）从右边缘取，把中脊剥掉。

        对半切会多带半条书脊（2184 切成 1092，而真竖版是 1032，比例 0.744 vs 0.703）。"""
        cw = int(round(h * float(config.PORTRAIT_RATIO_W) / config.PORTRAIT_RATIO_H))
        if cw <= 0 or cw >= w:
            return w // 2
        return cw

    def crop_right_half(self, data, w, h):
        """用 ffmpeg 从右侧裁出正封（宽度见 crop_width，不是正中对半）；没有 ffmpeg 或失败返回 None"""
        exe = self.ffmpeg_exe()
        if not exe:
            return None
        cw = self.crop_width(w, h)
        try:
            with tempfile.TemporaryDirectory(prefix="jsa-crop-") as tmpdir:
                src = os.path.join(tmpdir, "src.jpg")
                dst = os.path.join(tmpdir, "out.jpg")
                with open(src, "wb") as f:
                    f.write(data)
                cmd = [exe, "-y", "-hide_banner", "-loglevel", "error", "-i", src,
                       "-vf", "crop=%d:%d:%d:0" % (cw, h, w - cw), "-q:v", "2", dst]
                res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                     timeout=60)
                if res.returncode != 0 or not os.path.isfile(dst):
                    log.LogDebug("ffmpeg crop failed: %s" % (res.stderr or b"")[:200])
                    return None
                with open(dst, "rb") as f:
                    return f.read()
        except Exception as e:
            log.LogDebug("ffmpeg crop error: %r" % (e,))
            return None

    def ffmpeg_exe(self):
        if self._ffmpeg is None:
            exe = self._ffmpeg_setting or self._stash.ffmpeg_path() or "ffmpeg"
            if os.path.isfile(exe) or shutil.which(exe):
                self._ffmpeg = exe
            else:
                log.LogWarning("ffmpeg not found (%s): landscape posters stay uncropped" % exe)
                self._ffmpeg = ""
        return self._ffmpeg

    @staticmethod
    def shot_url(item):
        raw = ""
        if isinstance(item, dict):
            raw = item.get("image_full") or item.get("image_thumb") or ""
        m = config.SHOT_RE.match(str(raw))
        if not m:
            return ""
        return m.group(1) + m.group(2) + "jp-" + m.group(3) + ".jpg" + (m.group(4) or "")

    def enumerate_shots(self, cid):
        """逐张探 <cid>jp-N.jpg：Range 取头部解尺寸，占位图（90×122）会被尺寸筛掉"""
        hits, misses = [], 0
        for n in range(1, self.max_images + 1):
            url = "%s/%s/%sjp-%d.jpg" % (config.DMM_GALLERY_BASE, cid, cid, n)
            ok, _, _ = self.probe_shot(url)
            if ok:
                hits.append(url)
                misses = 0
            else:
                misses += 1
                if misses >= 3:
                    break
        return hits

    def probe_shot(self, url):
        """返回 (是否真图, 完整字节或 None, 总字节数)"""
        try:
            body, headers, status = self._http.get(url, byte_range="bytes=0-8191")
        except Exception:
            return False, None, 0
        total = parse_total_size(headers.get("content-range", "")) or len(body)
        if total < config.MIN_SHOT_BYTES or total > config.MAX_SHOT_BYTES:
            return False, None, total
        size = jpeg_size(body)
        if not size:
            return False, None, total
        if size[0] < config.MIN_SHOT_W or size[1] < config.MIN_SHOT_H:
            return False, None, total
        # 服务器忽略了 Range：body 本身就是全图，省一次下载
        full = body if status == 200 and len(body) >= total - 64 else None
        return True, full, total

    def download_shots(self, urls, folder, base):
        """先写临时目录再整体 rename；目录已存在时逐文件 .part → replace"""
        os.makedirs(os.path.dirname(folder), exist_ok=True)
        staging = None
        if not os.path.isdir(folder):
            staging = "%s.tmp-%d" % (folder, os.getpid())
            os.makedirs(staging, exist_ok=True)
        target_dir = staging or folder

        saved = []
        width = max(2, len(str(len(urls))))
        try:
            for n, url in enumerate(urls, 1):
                name = "%s-%0*d.jpg" % (base, width, n)
                dst = os.path.join(target_dir, name)
                if (not self.overwrite and os.path.isfile(dst)
                        and os.path.getsize(dst) > config.MIN_SHOT_BYTES):
                    saved.append(dst)
                    continue
                data = self.fetch_image(url)
                if not data:
                    continue
                tmp = dst + ".part"
                with open(tmp, "wb") as f:
                    f.write(data)
                os.replace(tmp, dst)
                saved.append(dst)
        except OSError as e:
            log.LogError("write failed under %s: %r" % (target_dir, e))
        finally:
            if staging:
                if saved:
                    try:
                        os.rename(staging, folder)
                        # rename 之后 staging 里的路径就失效了，换成正式目录
                        saved = [os.path.join(folder, os.path.basename(p)) for p in saved]
                    except OSError as e:
                        log.LogError("rename %s -> %s failed: %r" % (staging, folder, e))
                        shutil.rmtree(staging, ignore_errors=True)
                        saved = []
                else:
                    shutil.rmtree(staging, ignore_errors=True)
        return saved

    def fetch_image(self, url):
        ok, full, _ = self.probe_shot(url)
        if not ok:
            return None
        if full and len(full) >= config.MIN_SHOT_BYTES:
            return full
        try:
            body, _, _ = self._http.get(url)
        except Exception as e:
            log.LogDebug("download failed %s: %r" % (url, e))
            return None
        if len(body) < config.MIN_SHOT_BYTES or not jpeg_size(body):
            return None
        return body

    # ---------------- 索引 ----------------
    @staticmethod
    def list_images(folder):
        try:
            names = sorted(os.listdir(folder))
        except OSError:
            return []
        out = []
        for n in names:
            p = os.path.join(folder, n)
            if os.path.splitext(n)[1].lower() in config.get_image_extensions() and os.path.isfile(p):
                out.append(p)
        return out

    def match_index(self, folder, paths):
        index = self._stash.find_images_in_dir(folder)
        found = {}
        for p in paths:
            iid = index.get(norm_path(p).lower())
            if iid:
                found[p] = iid
        return found

    def scan_paths(self, dirs):
        """发一次扫描，等任务结束再返回。只在 worker 里调用 —— 任务队列是串行的，
        在任务里等自己发起的扫描会一直等到超时。"""
        if not dirs:
            return True
        job_id = self._stash.metadata_scan(dirs, thumbnails=self.scan_thumbnails)
        if not job_id:
            log.LogWarning("scan rejected for %d folder(s)" % len(dirs))
            return False
        timeout = min(3600, config.SCAN_TIMEOUT + 5 * len(dirs))
        deadline = time.time() + timeout
        seen = False
        while time.time() < deadline:
            status = self._stash.job_status(job_id)
            if status:
                seen = True
            elif seen:
                break  # 任务从队列里消失 = 跑完了
            elif time.time() > deadline - timeout + 60:
                log.LogWarning("scan job %s never showed up in the queue" % job_id)
                return False
            time.sleep(config.SCAN_POLL_INTERVAL)
        else:
            log.LogWarning("scan job %s still running after %ds" % (job_id, timeout))
        return True

    def wait_indexed(self, ctx, timeout=15):
        """扫描结束后索引可能滞后一拍，给几次重试"""
        deadline = time.time() + timeout
        while True:
            indexed = self.match_index(ctx["folder"], ctx["paths"])
            if len(indexed) == len(ctx["paths"]) or time.time() > deadline:
                return indexed
            time.sleep(config.SCAN_POLL_INTERVAL)

    # ---------------- 建库 ----------------
    def gallery_titles(self, scene, base):
        cands = []
        t = strip_title_suffix(scene.get("title"))
        if t:
            cands.append(t)
        if base:
            cands.append(base)
            head = base.split(" ")[0]
            # 只有「文件名以番号开头」才把番号本身当候选：
            # 老库标题是「CAWD-762 中文标题」，新入库（stashDiscover）标题里不带番号，
            # 乱取第一段容易撞上别的库
            if head and head != base and config.CODE_RE.match(head):
                cands.append(head)
        out = []
        for c in cands:
            c = (c or "").strip()
            if c and c not in out:
                out.append(c)
        return out

    def find_existing_gallery(self, scene, candidates):
        """先按标题（与 sceneGallerySync 同源）找，再按番号兜底。

        按番号兜底是因为标题会漂移：翻译插件把日文标题换成中文之后，
        先建的图库标题还是日文，纯标题匹配会漏，于是又建一个重复库（库里真出现过这种情况）。"""
        for c in candidates:
            hits = self._stash.find_galleries_by_title(c, "EQUALS")
            if hits:
                return hits[0]
        by_code = self._stash.find_galleries_by_code(scene.get("code"))
        if by_code:
            if len(by_code) > 1:
                log.LogWarning("scene %s: %d galleries share code %s, reusing the oldest"
                               % (scene.get("id"), len(by_code), scene.get("code")))
            return sorted(by_code, key=lambda g: int(g["id"]))[0]
        return None

    def ensure_gallery_ctx(self, ctx):
        scene, base, indexed = ctx["scene"], ctx["base"], ctx["indexed"]
        result, gid = self.ensure_gallery(scene, ctx["scene_dir"], ctx["scene_base"],
                                          base, indexed,
                                          ctx.get("poster_id") or "",
                                          ctx.get("fanart_id") or "")
        self.mark(ctx["key"], result, count=len(ctx["paths"]),
                  scene_id=ctx["scene_id"], gallery_id=gid,
                  series_id=ctx.get("series_id") or "",
                  series_name=ctx.get("series_name") or "",
                  poster_url=ctx.get("poster_url") or "",
                  fanart_url=ctx.get("fanart_url") or "",
                  no_landscape=bool(ctx.get("no_landscape")))
        if result in (ST_DONE, ST_SHOTS_ONLY):
            self.ensure_groups(ctx)
        return result, gid

    def ensure_gallery(self, scene, scene_dir, scene_base, base, indexed,
                       poster_id="", fanart_id=""):
        if not self.create_gallery:
            return ST_SHOTS_ONLY, ""

        # ImageMetaSync 对 0 演员的图库会跳过且不重跑，所以等演员落定再建库
        if self._stash.plugin_enabled("ImageMetaSync") and not (scene.get("performers") or []):
            log.LogInfo("scene %s (%s): images ready, waiting for performers before gallery"
                        % (scene.get("id"), base))
            return ST_DEFERRED, ""

        candidates = self.gallery_titles(scene, base)
        title = candidates[0] if candidates else base
        image_ids = [i for _, i in sorted(indexed.items())]
        # 封面图必须先是库成员才能设成图库封面；竖版排第一，横版其后
        for i in (poster_id, fanart_id):
            if i and i not in image_ids:
                image_ids.append(i)
        if not image_ids:
            return ST_FAILED, ""

        existing = self.find_existing_gallery(scene, candidates)
        if existing:
            gid = str(existing["id"])
            fresh = self._stash.find_gallery(gid) or existing
            before = int(fresh.get("image_count") or 0)
            # addGalleryImages 是幂等的（同一张图再挂一次不会变重复），省掉成员比对
            self._stash.gallery_add_images(gid, image_ids)
            linked = [str(s["id"]) for s in fresh.get("scenes") or []]
            sid = str(scene["id"])
            if sid not in linked:
                self._stash.gallery_set_scenes(gid, linked + [sid])
            if poster_id:
                self.set_cover_if_needed(gid, poster_id, fresh)
            after = int((self._stash.find_gallery(gid) or {}).get("image_count") or 0)
            log.LogInfo("scene %s: reused gallery %s (images %d -> %d)"
                        % (scene["id"], gid, before, after))
            return ST_DONE, gid

        data = {
            "title": title,
            "code": scene.get("code"),
            "details": scene.get("details"),
            "date": scene.get("date"),
            "rating100": scene.get("rating100"),
            "urls": scene.get("urls"),
            "scene_ids": [str(scene["id"])],
            "performer_ids": [str(p["id"]) for p in scene.get("performers") or []],
            "tag_ids": [str(t["id"]) for t in scene.get("tags") or []],
        }
        if scene.get("studio"):
            data["studio_id"] = str(scene["studio"]["id"])

        gid = self._stash.gallery_create(data)
        if not gid:
            log.LogError("scene %s: galleryCreate failed (title=%s)" % (scene["id"], title))
            return ST_FAILED, ""

        gid = str(gid)
        self._stash.gallery_add_images(gid, image_ids)
        if poster_id:
            self.set_cover_if_needed(gid, poster_id, None)
        log.LogInfo("scene %s: gallery %s created (title=%s, %d image(s))"
                    % (scene["id"], gid, short(title), len(image_ids)))
        return ST_DONE, gid

    def set_cover_if_needed(self, gid, poster_id, gallery):
        """把海报设成图库封面；已经是了就不重复发 mutation"""
        current = ""
        if gallery:
            cover = gallery.get("cover") or {}
            current = str(cover.get("id") or "")
        else:
            current = str((self._stash.find_gallery(gid) or {}).get("cover", {}).get("id") or "")
        if current == str(poster_id):
            return True
        ok = self._stash.gallery_set_cover(gid, poster_id)
        if ok:
            log.LogInfo("gallery %s: cover set to poster %s" % (gid, poster_id))
        else:
            log.LogWarning("gallery %s: setGalleryCover returned false" % gid)
        return ok

    # ---------------- 合集（Series → Group） ----------------
    def ensure_groups(self, ctx):
        """按 r18 的 series 建/复用 Group 并挂到场景上；一个场景只建一个"""
        if not self.create_groups:
            return ""
        series_id = ctx.get("series_id") or ""
        if not series_id:
            return ""
        scene = ctx["scene"]
        if scene.get("groups"):
            return ""  # 已经有合集（人工或其它插件设的），不抢
        # r18 页面显示英文，JSON 里另给日文原名：优先日文，和库内其它合集同名
        name = (ctx.get("series_name") or "").strip()
        if not name:
            log.LogDebug("scene %s: series %s has no name in metadata"
                         % (ctx["scene_id"], series_id))
            return ""

        gid = ""
        for g in self._stash.find_groups_by_name(name):
            cf = g.get("custom_fields") or {}
            # 同名但指向别的系列就不复用，免得把两部作品的合集并成一个
            if cf.get("r18_series_id") in ("", None, series_id):
                gid = str(g["id"])
                break
        if not gid:
            data = {"name": name, "custom_fields": {"r18_series_id": series_id}}
            # 合集封面优先用盘上已下好的那份字节（base64 data URL）：Stash 只解码存 blob，
            # 不再走一趟公网，字节与本插件落盘的封面完全一致
            front, fsize = self.image_data_url(ctx.get("poster"))
            back, bsize = self.image_data_url(ctx.get("fanart"))
            used_data = bool(front or back)
            if front:
                data["front_image"] = front
            elif ctx.get("poster_url"):
                data["front_image"] = ctx["poster_url"]
            if back:
                data["back_image"] = back
            elif ctx.get("fanart_url"):
                data["back_image"] = ctx["fanart_url"]
            gid = self._stash.group_create(data)
            if not gid and used_data:
                # data URL 被拒（体积/格式）就退回 URL，让 Stash 自己下
                log.LogWarning("scene %s: groupCreate rejected inline images, retrying by URL"
                               % ctx["scene_id"])
                data.pop("front_image", None)
                data.pop("back_image", None)
                if ctx.get("poster_url"):
                    data["front_image"] = ctx["poster_url"]
                if ctx.get("fanart_url"):
                    data["back_image"] = ctx["fanart_url"]
                used_data = False
                gid = self._stash.group_create(data)
            if not gid:
                log.LogWarning("scene %s: groupCreate failed (%s)" % (ctx["scene_id"], name))
                return ""
            gid = str(gid)
            log.LogInfo("group %s created: %s (series %s, front %d KB%s)"
                        % (gid, name, series_id, fsize // 1024,
                           ", back %d KB" % (bsize // 1024) if bsize else ", no landscape"))

        if self._stash.scene_set_groups(ctx["scene_id"], [gid]):
            log.LogInfo("scene %s linked to group %s (%s)"
                        % (ctx["scene_id"], gid, name))
            return gid
        log.LogWarning("scene %s: sceneUpdate(groups) failed for %s"
                       % (ctx["scene_id"], gid))
        return ""

    # ---------------- 进度播报 ----------------
    def report_progress(self, done, total, counts):
        """把一行阶段统计写进 Stash 服务器日志页（长跑批量时用，和收尾汇总互补）"""
        stats = ", ".join("%s=%d" % kv for kv in sorted(counts.items())) or "nothing"
        text = "JavShotsAuto: %d/%d done (%s)" % (done, total, stats)
        log.LogInfo(text)
        self.server_log(text)

    def report_only(self):
        """report 模式：只把 worker 递过来的那行统计吐成服务器日志页的一行"""
        text = str(self._stash.get_arg("text") or "").strip()
        if text:
            log.ServerLine(text)


# ============================================================
if __name__ == "__main__":
    try:
        if len(sys.argv) > 1:
            fragment = json.loads(sys.argv[1])
        else:
            fragment = json.loads(sys.stdin.read())
        background = (fragment.get("args") or {}).get("mode") == "background"
        if background:
            log.set_plain(True)  # worker 是 detached 的，写纯文本到 worker.log
        stash = StashInterface(fragment)
        JavShotsAuto(stash).process()
        stash.exit_plugin("OK")
    except Exception as e:
        print("\x01e\x02[JavShotsAuto] FATAL: %r\n" % (e,), file=sys.stderr, flush=True)
        sys.exit(1)
