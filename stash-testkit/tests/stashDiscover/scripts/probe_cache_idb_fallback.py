# -*- coding: utf-8 -*-
"""IndexedDB 被禁用 → 回退 localStorage；恢复后旧键自动迁回 IDB（2026-12-01）。

做法：用 `Page.addScriptToEvaluateOnNewDocument` 在页面加载前把 `window.indexedDB`
打成 undefined，重载后强制拉一轮，缓存应落回 `SSD:dp:<host>:<family>.v6`；
移除注入再重载，旧键应被 `migrateLocalCaches` 搬进 IDB 并从 localStorage 删掉。

会写数据：该源场景缓存（可复用），不动偏好与库。
用法：python scripts/probe_cache_idb_fallback.py
"""
import json
import sys
import time

sys.path.insert(0, r"E:\stashAPP\devtools")
import stash_dev as sd  # noqa: E402

KILL = "Object.defineProperty(window, 'indexedDB', {get: function () { return undefined; }});"

LS_PROBE = r"""
(function () {
  var out = [];
  for (var i = 0; i < localStorage.length; i++) {
    var k = localStorage.key(i);
    if (k && k.indexOf("SSD:dp:") === 0 && /\.v\d+$/.test(k) && !/:(owned|linked|follow|read|ignore|unread|poll)\./.test(k)) {
      out.push(k + " (" + (localStorage.getItem(k) || "").length + ")");
    }
  }
  return JSON.stringify({idb: typeof indexedDB, lsCacheKeys: out});
})()
"""

FORCE = r"""
window.__t = null;
var t0 = Date.now();
SSD.dp.getDiscoverData({force: true}).then(function (res) {
  window.__t = {ms: Date.now() - t0, fromCache: res.fromCache, latest: (res.latest || []).length};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

FRESH = r"""
window.__t = null;
var t0 = Date.now();
SSD.dp.getDiscoverData({}).then(function (res) {
  window.__t = {ms: Date.now() - t0, fromCache: res.fromCache, latest: (res.latest || []).length};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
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
    sid = None
    try:
        sd.open_stash_page(cli, "/plugins/stashDiscover")
        time.sleep(7)
        cli.send("Network.enable", {})
        cli.send("Network.setCacheDisabled", {"cacheDisabled": True})
        sid = cli.send("Page.addScriptToEvaluateOnNewDocument", {"source": KILL}).get("identifier")
        cli.send("Page.reload", {"ignoreCache": True})
        time.sleep(9)
        print("idb-killed", sd.eval_async(cli, LS_PROBE, timeout=25))
        sd.eval_async(cli, FORCE, timeout=20)
        print("fallback-write", json.dumps(wait(cli), ensure_ascii=False))
        print("ls-now", sd.eval_async(cli, LS_PROBE, timeout=25))

        cli.send("Page.removeScriptToEvaluateOnNewDocument", {"identifier": sid})
        sid = None
        cli.send("Page.reload", {"ignoreCache": True})
        time.sleep(9)
        sd.eval_async(cli, FRESH, timeout=20)
        print("after-restore", json.dumps(wait(cli), ensure_ascii=False))
        print("ls-after-migrate", sd.eval_async(cli, LS_PROBE, timeout=25))
    finally:
        if sid:
            try:
                cli.send("Page.removeScriptToEvaluateOnNewDocument", {"identifier": sid})
            except Exception:
                pass
        sd.stop_browser(9222)


if __name__ == "__main__":
    main()
