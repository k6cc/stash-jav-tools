# Stash 插件日志封装
# 前台进程走 \x01k\x02 协议（Stash 任务页可见）；后台 detached 进程 set_plain(True) 后写纯文本

import sys

_PLAIN = False


def set_plain(plain):
    global _PLAIN
    _PLAIN = bool(plain)


def _emit(kind, msg):
    if _PLAIN:
        print(str(msg), file=sys.stderr, flush=True)
        return
    print("\x01" + kind + "\x02" + str(msg), file=sys.stderr, flush=True)


def LogTrace(msg):
    _emit("t", msg)


def LogDebug(msg):
    _emit("d", msg)


def LogInfo(msg):
    _emit("i", msg)


def LogWarning(msg):
    _emit("w", msg)


def LogError(msg):
    _emit("e", msg)


def LogProgress(value):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return
    v = max(0.0, min(1.0, v))
    _emit("p", "%.4f" % v)
