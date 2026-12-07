# -*- coding: utf-8 -*-
"""report_buffer_dryrun — 钩子日志「缓冲 + 静默窗口」的离线守卫

用途：改完「钩子派生独立 worker、各自上报」的插件（javstashAutofill+ / sceneGallerySync）后，
不连实例就能确认三件事还是对的：一批结果合一行、单条结果原文、没到期的类型不被误发。

规范：docs/reference/background-plugin-logging-and-preview.md（第一部分 六、合并窗口）

用法：
    python stash-testkit/report_buffer_dryrun.py                 # 全部
    python stash-testkit/report_buffer_dryrun.py --plugin sceneGallerySync
    python stash-testkit/report_buffer_dryrun.py --list

退出码：0 全绿；1 有失败（打印实际发出的行，便于定位）。
副作用：只在系统临时目录建/删自己的目录，不连 Stash、不写仓库、不发网络请求。
"""

import argparse
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)

CASES = {}


class Checks(object):
    def __init__(self, label):
        self.label = label
        self.fails = []
        self.total = 0

    def __call__(self, name, cond, extra=""):
        self.total += 1
        if cond:
            print("  PASS %s" % name)
        else:
            self.fails.append(name)
            print("  FAIL %s %s" % (name, extra))


class Clock(object):
    """假时钟：sleep 直接把 now 往前推，flusher 的等待变成瞬间。"""

    def __init__(self, start=1000.0):
        self.now = start

    def time(self):
        return self.now

    def sleep(self, s):
        self.now += float(s)


class FakeStash(object):
    def __init__(self, sent, fail=False):
        self.sent = sent
        self.fail = fail

    def run_plugin_operation(self, plugin_id, args):
        if self.fail:
            raise RuntimeError("stash down")
        self.sent.append(args.get("text"))


def _load(plugin_dir, module_file, name):
    path = os.path.join(REPO, plugin_dir)
    sys.path.insert(0, path)
    for dep in ("config", "log", "stashInterface"):
        sys.modules.pop(dep, None)
    spec = importlib.util.spec_from_file_location(name, os.path.join(path, module_file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _install_files(mod, tmp):
    buf = os.path.join(tmp, "report_buffer.jsonl")
    lock = os.path.join(tmp, "report_flush.lock")
    pend = os.path.join(tmp, "report_pending.jsonl")
    mod._report_buffer_file = lambda: buf
    mod._report_lock_file = lambda: lock
    mod._pending_report_file = lambda: pend
    return buf, lock, pend


def _rows(path):
    if not os.path.exists(path):
        return []
    with io.open(path, "r", encoding="utf-8") as f:
        return [json.loads(x) for x in f if x.strip()]


def case_jsa():
    """javstashAutofill+：按 kind 分窗口（scene 10 s / performer 5 s）。"""
    chk = Checks("javstashAutofill+")
    print("[RUN] javstashAutofill+")
    mod = _load("javstashAutofill+", "javstash_autofill_plus.py", "jsa_buf")
    tmp = tempfile.mkdtemp(prefix="jsa_buf_")
    buf, lock, pend = _install_files(mod, tmp)
    clock = Clock()
    mod.time = clock
    mod.log = lambda msg: None

    sent = []
    real_report = mod.report_to_stash          # 先留真身，后面要用它验证 pending
    mod.report_to_stash = lambda conn, text: sent.append(text)
    real_result = mod.report_result

    def append(kind, ok, text, advance=0):
        clock.now += advance
        saved = mod.flush_report_buffer
        mod.flush_report_buffer = lambda conn: None
        try:
            real_result({"h": 1}, kind, ok, text)
        finally:
            mod.flush_report_buffer = saved

    def reset():
        del sent[:]
        for p in (buf, lock, pend):
            if os.path.exists(p):
                os.unlink(p)

    # 一批场景 3 条 -> 一行汇总 + 3 条明细，失败排最前
    reset()
    for sid, ok in (("11", "filled"), ("12", "filled"), ("13", "failed")):
        append("scene", ok, "scene %s: %s" % (sid, ok), advance=1)
    mod.flush_report_buffer({"h": 1})
    chk("场景爆发合并成一行汇总", len(sent) == 4 and sent[0] == "scene 3: filled 2, failed 1", sent)
    chk("失败明细排最前", len(sent) > 1 and sent[1].startswith("scene 13"), sent)
    chk("缓冲与锁清空", _rows(buf) == [] and not os.path.exists(lock))

    # 单条演员原文一行
    reset()
    append("performer", "filled", "performer 7 'X': filled ['urls']")
    mod.flush_report_buffer({"h": 1})
    chk("单条结果原文一行", sent == ["performer 7 'X': filled ['urls']"], sent)

    # 5 条 -> 汇总 + 3 条明细 + 剩余计数
    reset()
    for i in range(5):
        append("scene", "failed", "scene %d failed: boom" % (100 + i), advance=1)
    mod.flush_report_buffer({"h": 1})
    chk("超出明细收敛到日志文件", len(sent) == 5 and sent[-1] == "2 more in javstash_autofill_plus.log", sent)

    # 锁被占 -> 不抢、条目保留；残留锁超 TTL -> 可抢
    reset()
    with io.open(lock, "w", encoding="utf-8") as f:
        f.write("999 %d" % int(clock.now))
    append("scene", "filled", "scene 1: filled title")
    mod.flush_report_buffer({"h": 1})
    chk("锁被占时不抢也不丢行", sent == [] and len(_rows(buf)) == 1, sent)
    clock.now += 200
    mod.flush_report_buffer({"h": 1})
    chk("残留锁超时可抢", sent == ["scene 1: filled title"], sent)

    # 上报失败 -> 落 pending（沿用 report_to_stash 的重试）
    reset()
    mod.report_to_stash = real_report
    real_gql = mod.make_gql
    mod.make_gql = lambda conn: (lambda *a, **k: (_ for _ in ()).throw(RuntimeError("stash down")))
    append("scene", "filled", "scene 3: filled title")
    mod.flush_report_buffer({"h": 1})
    mod.make_gql = real_gql
    mod.report_to_stash = lambda conn, text: sent.append(text)
    queued = [r.get("text") for r in _rows(pend)]
    chk("上报失败落 pending", queued == ["scene 3: filled title"], queued)

    # 演员钩子出口仍然上报（原 bug：演员结果进不了日志页）
    reset()
    got = []
    mod.report_result = lambda conn, kind, ok, text: got.append((kind, ok, text))
    mod.get_performer = lambda gql, pid: {"id": pid, "name": "Nobody", "alias_list": [], "stash_ids": []}
    mod.get_settings = lambda gql: {"scraper": "https://javstash.org/graphql"}
    mod.build_source = lambda src: {}
    mod.build_ow = lambda s: {}
    mod.scrape_source = lambda gql, name, src: []
    mod.fill_performer(None, {"h": 1}, "42")
    chk("演员 worker 无候选也上报", bool(got) and got[0][:2] == ("performer", "skipped")
        and "no candidate" in got[0][2], got)

    # 场景 worker 等合并出口也上报
    reset()
    got2 = []
    mod.report_result = lambda conn, kind, ok, text: got2.append((kind, ok, text))
    mod.get_scene_full = lambda gql, sid: {"id": sid, "custom_fields": {"sb_merge_to": "9", "sb_merge_at": ""}}
    mod.make_gql = lambda conn: (lambda q, v=None: {})
    mod._scene_fill_delay = lambda s: 0
    mod.fill_scene_later_mode("55")
    chk("场景 worker 等合并也上报", bool(got2) and got2[0][:2] == ("scene", "skipped"), got2)

    # 分类型窗口：演员 5 秒先出，场景留到 10 秒
    mod.report_result = real_result
    reset()
    at = []
    mod.report_to_stash = lambda conn, text: (sent.append(text), at.append(clock.now))[0]
    clock.now = 6000.0
    append("performer", "filled", "performer 8 'Y': filled ['urls']")
    append("scene", "filled", "scene 71: filled title")
    mod.flush_report_buffer({"h": 1})
    chk("演员在 5 秒窗口后发出", len(at) >= 1 and 6005.0 <= at[0] < 6010.0, (at, clock.now))
    chk("场景留到 10 秒窗口后发出", sent[-1] == "scene 71: filled title" and at[-1] >= 6010.0, (sent, at))

    # 场景隔 5 秒陆续到达 -> 仍合并成一行
    reset()
    mod.report_to_stash = lambda conn, text: sent.append(text)
    clock.now = 7000.0
    append("scene", "filled", "scene 81: filled title")
    append("scene", "filled", "scene 82: filled title", advance=5)
    mod.flush_report_buffer({"h": 1})
    chk("间隔到达仍合并", sent[0] == "scene 2: filled 2" and len(sent) == 3, sent)

    shutil.rmtree(tmp, ignore_errors=True)
    return chk


def case_sgs():
    """sceneGallerySync：单类窗口 10 s + 缓冲 + 补发。"""
    chk = Checks("sceneGallerySync")
    print("[RUN] sceneGallerySync")
    mod = _load("sceneGallerySync", "sceneGallerySync.py", "sgs_buf")
    tmp = tempfile.mkdtemp(prefix="sgs_buf_")
    buf, lock, pend = _install_files(mod, tmp)
    clock = Clock()
    mod.time = clock
    mod.log.LogWarning = lambda msg: None      # 失败用例会预期打警告，别把它当测试输出

    sent = []
    ok_stash = FakeStash(sent)
    down_stash = FakeStash(sent, fail=True)

    def append(ok, text, advance=0):
        clock.now += advance
        saved = mod.flush_report_buffer
        mod.flush_report_buffer = lambda stash: None
        try:
            mod.report_result(ok_stash, "scene", ok, text)
        finally:
            mod.flush_report_buffer = saved

    def reset():
        del sent[:]
        for p in (buf, lock, pend):
            if os.path.exists(p):
                os.unlink(p)

    # 一批 3 条 created -> 一行汇总 + 明细
    reset()
    for sid in ("11", "12", "13"):
        append("created", "scene %s -> gallery 9 created (5 image(s), title=T%s)" % (sid, sid), advance=1)
    mod.flush_report_buffer(ok_stash)
    chk("爆发合并成一行汇总", len(sent) == 4 and sent[0] == "scene 3: created 3", sent)
    chk("缓冲与锁清空", _rows(buf) == [] and not os.path.exists(lock))

    # 单条原文
    reset()
    append("appended", "scene 21 -> gallery 7 appended 2 image(s)")
    mod.flush_report_buffer(ok_stash)
    chk("单条结果原文一行", sent == ["scene 21 -> gallery 7 appended 2 image(s)"], sent)

    # 含失败 -> 失败明细优先 + 剩余计数
    reset()
    for i in range(4):
        append("created", "scene %d -> gallery 9 created" % (30 + i), advance=1)
    append("failed", "scene 99 gallery sync failed: Gallery create failed")
    mod.flush_report_buffer(ok_stash)
    chk("汇总计数正确", sent[0] == "scene 5: created 4, failed 1", sent)
    chk("失败明细排最前", len(sent) > 1 and sent[1].startswith("scene 99"), sent)
    chk("超出明细指向后台日志", sent[-1] == "2 more in .sgs_pending/scene_gallery_sync.log", sent)

    # 锁占用 / 残留锁
    reset()
    with io.open(lock, "w", encoding="utf-8") as f:
        f.write("999 %d" % int(clock.now))
    append("created", "scene 41 -> gallery 1 created")
    mod.flush_report_buffer(ok_stash)
    chk("锁被占时不抢也不丢行", sent == [] and len(_rows(buf)) == 1, sent)
    clock.now += 200
    mod.flush_report_buffer(ok_stash)
    chk("残留锁超时可抢", sent == ["scene 41 -> gallery 1 created"], sent)

    # 上报失败 -> pending -> 下次补发带 (delayed)
    reset()
    append("created", "scene 51 -> gallery 3 created")
    mod.flush_report_buffer(down_stash)
    chk("上报失败落 pending", [r.get("text") for r in _rows(pend)] == ["scene 51 -> gallery 3 created"],
        _rows(pend))
    before = len(sent)
    mod.flush_pending_reports(ok_stash)
    chk("下次补发带 delayed 前缀", sent[before:] == ["(delayed) scene 51 -> gallery 3 created"], sent[before:])

    # 静默窗口：最后一条之后 10 秒才发
    reset()
    at = []
    real_send = mod._send_report
    mod._send_report = lambda stash, text: (sent.append(text), at.append(clock.now))
    clock.now = 5000.0
    append("created", "scene 61 -> gallery 1 created")
    append("created", "scene 62 -> gallery 2 created", advance=5)
    mod.flush_report_buffer(ok_stash)
    mod._send_report = real_send
    chk("等最后一条之后 10 秒", bool(at) and at[0] >= 5015.0 and sent[0] == "scene 2: created 2", (at, sent))

    # 缓冲写不进 -> 直接上报，不丢
    reset()
    blocked = os.path.join(tmp, "blocked")
    with io.open(blocked, "w", encoding="utf-8") as f:
        f.write("x")
    saved_buf = mod._report_buffer_file
    mod._report_buffer_file = lambda: os.path.join(blocked, "report_buffer.jsonl")
    mod.report_result(ok_stash, "scene", "created", "scene 71 -> gallery 4 created")
    mod._report_buffer_file = saved_buf
    chk("缓冲写不进时直接上报", sent == ["scene 71 -> gallery 4 created"], sent)

    # 长行截断
    reset()
    for i in range(2):
        append("created", "scene %d -> gallery 9 created (%s)" % (80 + i, "x" * 300), advance=1)
    mod.flush_report_buffer(ok_stash)
    chk("明细截断到 160 字", len(sent) == 3 and all(len(x) <= 160 for x in sent[1:]),
        [len(x) for x in sent])

    shutil.rmtree(tmp, ignore_errors=True)
    return chk


CASES["javstashAutofill+"] = case_jsa
CASES["sceneGallerySync"] = case_sgs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin", help="只跑某个插件")
    ap.add_argument("--list", action="store_true", help="列出用例")
    args = ap.parse_args()

    if args.list:
        for name in CASES:
            print(name)
        return 0

    names = [args.plugin] if args.plugin else list(CASES)
    total = failed = 0
    for name in names:
        if name not in CASES:
            print("unknown plugin: %s (可选: %s)" % (name, ", ".join(CASES)))
            return 1
        chk = CASES[name]()
        total += chk.total
        failed += len(chk.fails)
        print("[%s] %s" % ("PASS" if not chk.fails else "FAIL", name))

    print("\n%d/%d PASS" % (total - failed, total))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
