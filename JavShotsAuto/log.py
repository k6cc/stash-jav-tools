# Stash 插件日志封装
# 前台进程走 \x01k\x02 协议（Stash 任务页可见）；后台 detached 进程 set_plain(True) 后写纯文本
# ServerLine 例外：写进 Stash 服务器日志页（插件 yml 里 errLog: info 才显示），不带控制符

import sys
import time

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


def ServerLine(msg):
    """写一行纯文本到 Stash 服务器日志页。

    Stash 只把「自己拉起的插件进程」的 stderr 收进日志页（yml 里 errLog: info 才会显示），
    而 \x01k\x02 协议是给任务页渲染用的。worker 是 detached 进程，看不到日志页，
    所以它要写日志页时反过来调本插件的 report 模式，由这个函数吐一行纯文本。"""
    try:
        print("%s [JavShotsAuto] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg),
              file=sys.stderr, flush=True)
    except Exception:
        pass
