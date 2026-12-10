"""SceneBackfill background worker.

Started detached by the `worker` op, so it outlives the plugin call that
launched it. It holds daemon.lock (only one copy), ticks every
DAEMON_INTERVAL seconds, and writes a heartbeat the page reads to decide
whether it may run ticks itself.

It stops on three conditions, all of which exist to avoid a stray process:
the UI asked it to stop, every automation switch has been off with nothing in
flight for 30 minutes, or Stash has been unreachable for five rounds (which
means Stash restarted and the session this worker was given is gone).
"""

import json
import os
import sys
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import SceneBackfill as core

MAX_FAILURES = 5


def log(ctx, msg):
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}\n"
    try:
        p = os.path.join(core.data_dir(ctx), "worker.log")
        if os.path.isfile(p) and os.path.getsize(p) > 256 * 1024:
            os.replace(p, p + ".1")
        with open(p, "a", encoding="utf-8") as f:
            f.write(line)
    except OSError:
        pass
    print(f"[SceneBackfill worker] {msg}", file=sys.stderr, flush=True)


def build_ctx(conn):
    return core.Ctx({"server_connection": conn or {}, "args": {}})


def main(argv):
    conn = {}
    if len(argv) > 1:
        try:
            conn = json.loads(argv[1])
        except Exception:
            conn = {}
    ctx = build_ctx(conn)
    lock = core.RunLock(core.daemon_lock_path(ctx))
    if not lock.acquire():
        log(ctx, "another worker holds the lock, exiting")
        return
    lock.write_pid(os.getpid())
    log(ctx, f"started pid={os.getpid()} stash={ctx.scheme}://{ctx.host}:{ctx.port}")
    # 新的一份从「不 stop」开始：daemon.stop 只在点停止时置 1，占着它会让这份
    # 起来就退（K54）。上一份的退出信号由它的 finally 自己清。
    core.set_stop(ctx, False)

    idle_since = 0.0
    failures = 0
    idle_exit = False
    try:
        while True:
            try:
                st = core.load_state(ctx)
                d = st.get("daemon") or {}
                # A `stopping` flag left behind by a worker that was killed
                # must not make the next one quit on sight, so it only counts
                # while it still names our own pid.
                # K54：state 里的 stopping 会被整份回写盖掉，daemon.stop 小文件才是
                # 权威的停止信号；两个都认，谁在就先看谁。
                if core.get_stop(ctx) or (d.get("stopping")
                                          and int(d.get("pid") or 0) in (0, os.getpid())):
                    log(ctx, "stop requested")
                    break
                ctrl = core.get_control(st)
                busy = any(r.get("status") in ("pushed", "downloaded", "importing")
                           for r in (st.get("scenes") or {}).values())
                # 取清单队列（K48）也算在飞：手动搜索临时拉起的 worker 不能
                # 因为三个自动化开关全关就当成空闲退出。
                idle = (not any((ctrl["autoSearch"], ctrl["autoPush"], ctrl["autoImport"]))
                        and not busy and not core.prefetch_pending(ctx))

                # Heartbeat before the work: a tick that takes 45s must not make
                # the page think the worker died. 单独走 patch_daemon：整份
                # save_state 会把这个心跳写回去（见 K55）。
                core.patch_daemon(ctx, {"pid": os.getpid(),
                                        "lastTick": int(time.time())})

                ctx.args = {"source": "worker"}
                out = core.do_tick(ctx)
                failures = 0
                acts = (out or {}).get("actions") or []
                if acts:
                    log(ctx, "tick: " + ", ".join(acts))
            except Exception as e:
                failures += 1
                log(ctx, f"tick failed ({failures}/{MAX_FAILURES}): {e}")
                log(ctx, traceback.format_exc()[-800:])
                if failures >= MAX_FAILURES:
                    log(ctx, "Stash unreachable or failing, exiting")
                    break

            if idle:
                if not idle_since:
                    idle_since = time.time()
                elif time.time() - idle_since > core.DAEMON_IDLE_EXIT:
                    log(ctx, "idle with all switches off, exiting")
                    idle_exit = True
                    break
            else:
                idle_since = 0.0

            # Sleep in slices: a stop request should land in seconds instead of
            # waiting out a full 90 s interval. With a list queue pending the
            # gap shrinks, otherwise a 3-minute job would spend most of its
            # time asleep between ticks.
            gap = core.PREFETCH_INTERVAL if core.prefetch_pending(ctx) else core.DAEMON_INTERVAL
            until = time.time() + gap
            while time.time() < until:
                time.sleep(2)
                try:
                    sd = core.load_state(ctx).get("daemon") or {}
                except Exception:
                    sd = {}
                if core.get_stop(ctx) or (sd.get("stopping")
                                          and int(sd.get("pid") or 0) in (0, os.getpid())):
                    break
    finally:
        try:
            # Only clear the heartbeat if it is still ours: a successor may
            # already have started and written its own pid.
            d = core.load_state(ctx).get("daemon") or {}
            if int(d.get("pid") or 0) == os.getpid():
                core.patch_daemon(ctx, {"pid": 0, "lastTick": 0,
                                        "stoppedAt": int(time.time())},
                                  drop=("stopping",))
            # want 决定下次打开页面时要不要自己回来：手动停（在 stop 里清掉）
            # 和空闲自退都不该复活；只有 Stash 连不上（重启）才留着让它回来。
            if idle_exit:
                core.set_want(ctx, False)
            # 停止标记只对「当前这份」有效：走完就清，免得下一次启动被它一枪打死。
            core.set_stop(ctx, False)
        except Exception as e:
            # 以前这里静默 pass，退出清理一旦失败（最典型：正好撞上页面写 state，
            # load_state 读到半份 JSON）就留下「pid 还在、标记还亮」的假活着记录，
            # 界面上那颗绿按钮会装作还在跑好几分钟。至少把原因写进 worker.log。
            log(ctx, "cleanup failed: %s" % e)
        lock.release()


if __name__ == "__main__":
    main(sys.argv)
