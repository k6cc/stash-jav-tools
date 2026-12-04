# -*- coding: utf-8 -*-
"""已读提交失败口径：整批作废 / 只点重试才重发 / 不补传（2026-12-01）。

口径（用户 2026-12-01 定）：
  · 失败 —— 这一批从内存和 `SSD:dp:read.v1` 一起撤掉，只弹一次带原因的提示
  · 除「重试」按钮外，关弹窗 / pagehide / 重开页面都不再发这一批
  · 服务端是唯一真相：本机多出来的标记不合并、不上传

做法：把 `SSD.dpMeta.patch` 换成固定失败的桩，标一条已读再 flush，读 toast 与本地；
恢复真 patch 后 dispatch pagehide + flush，确认服务端仍没有这条；最后走「重试」按钮
（从 toast 的 onAction 抓）确认能写进去。

会写数据：`meta-read.json`（结束清空回 `{marks:{}}`）与 `SSD:dp:read.v1`（结束删除）。
用法：python scripts/probe_read_fail.py
"""
import json
import sys
import time

sys.path.insert(0, r"E:\stashAPP\devtools")
import stash_dev as sd  # noqa: E402

PRELUDE = r"""
window.__cap = {toasts: [], action: null};
if (!window.__realToast) window.__realToast = SSD.toast;
if (!window.__realPatch) window.__realPatch = SSD.dpMeta.patch;
SSD.toast = function (msg, opt) {
  window.__cap.toasts.push(String(msg));
  if (opt && opt.onAction) window.__cap.action = opt.onAction;
  window.__cap.actionText = opt && opt.actionText;
};
function lsHas(key) {
  try { return !!((JSON.parse(localStorage.getItem("SSD:dp:read.v1") || "{}").marks) || {})[key]; }
  catch (e) { return false; }
}
"""

FAIL = PRELUDE + r"""
window.__t = null;
SSD.dpMeta.patch = function () { return Promise.resolve({ok: false, error: "timeout"}); };
SSD.dp.readMark("probe", "FAIL1");
SSD.dpReadFlush().then(function () {
  window.__t = {toasts: window.__cap.toasts, actionText: window.__cap.actionText,
                hasAction: !!window.__cap.action, isRead: SSD.dp.readIs("probe", "FAIL1"),
                lsHas: lsHas("probe:fail1")};
});
'go'
"""

NOPEAT = PRELUDE + r"""
window.__t = null;
SSD.dpMeta.patch = window.__realPatch;
try { window.dispatchEvent(new Event("pagehide")); } catch (_) {}
SSD.dpReadFlush().then(function () {
  return SSD.dpMeta.get("read").then(function (r) {
    var m = (r && r.data && r.data.marks) || {};
    window.__t = {rev: r && r.rev, serverHas: !!m["probe:fail1"],
                  isRead: SSD.dp.readIs("probe", "FAIL1"), lsHas: lsHas("probe:fail1"),
                  toasts: window.__cap.toasts.length};
  });
});
'go'
"""

RETRY = PRELUDE + r"""
window.__t = null;
SSD.dpMeta.patch = function () { return Promise.resolve({ok: false, error: "WinError 32"}); };
SSD.dp.readMark("probe", "FAIL2");
SSD.dpReadFlush().then(function () {
  var captured = {toasts: window.__cap.toasts.slice(), msg: window.__cap.toasts[window.__cap.toasts.length - 1] || "",
                  isRead: SSD.dp.readIs("probe", "FAIL2"), hasAction: !!window.__cap.action};
  SSD.dpMeta.patch = window.__realPatch;
  if (window.__cap.action) window.__cap.action();
  setTimeout(function () {
    SSD.dpMeta.get("read").then(function (r) {
      var m = (r && r.data && r.data.marks) || {};
      window.__t = {captured: captured, rev: r && r.rev, serverHas: !!m["probe:fail2"],
                    isRead: SSD.dp.readIs("probe", "FAIL2")};
    });
  }, 1200);
});
'go'
"""

CLEAN = r"""
window.__t = null;
try { if (window.__realPatch) SSD.dpMeta.patch = window.__realPatch; } catch (_) {}
try { if (window.__realToast) SSD.toast = window.__realToast; } catch (_) {}
localStorage.removeItem("SSD:dp:read.v1");
localStorage.setItem("SSD:dp:read.seeded.v1", "1");
SSD.dpMeta.put("read", {marks: {}}).then(function (w) {
  window.__t = {ok: w && w.ok, rev: (SSD.dpMeta.rev || {}).read};
});
'go'
"""


def wait(cli, tries=90):
    for _ in range(tries):
        time.sleep(0.5)
        v = sd.eval_async(cli, "window.__t ? JSON.stringify(window.__t) : ''", timeout=30)
        v = (v or "").strip()
        if v and v != '""':
            return json.loads(v)
    return {"err": "timeout"}


def main():
    cli, _ = sd.ensure_browser(9222)
    try:
        sd.open_stash_page(cli, "/plugins/stashDiscover")
        time.sleep(7)
        for name, js in (("fail", FAIL), ("no-repeat", NOPEAT), ("retry", RETRY), ("clean", CLEAN)):
            sd.eval_async(cli, js, timeout=20)
            print(name, json.dumps(wait(cli), ensure_ascii=False))
            time.sleep(1)
        cli.send("Page.reload", {"ignoreCache": True})
    finally:
        sd.stop_browser(9222)


if __name__ == "__main__":
    main()
