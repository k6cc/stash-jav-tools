# -*- coding: utf-8 -*-
"""IndexedDB 场景缓存：现状 / 冷启动命中 / gzip 落盘（2026-12-01）。

验什么：
  1. 缓存记录在 `ssdDiscoverCache` 里，`payload` 是 ArrayBuffer 且 `gz=true`
  2. localStorage 不再留 `<host>:<family>.v6`（旧键已迁移、新写不再落这边）
  3. 冷启动读缓存 8–20ms 出数，`fromCache=fresh`

会写数据：会强制拉一轮源站并覆盖该源缓存（可复用），不写偏好、不动库。
用法：python scripts/probe_cache_idb.py
"""
import json
import sys
import time

sys.path.insert(0, r"E:\stashAPP\devtools")
import stash_dev as sd  # noqa: E402

PROBE = r"""
function idbProbe() {
  return new Promise(function (resolve) {
    var req = indexedDB.open("ssdDiscoverCache", 1);
    req.onerror = function () { resolve({err: "open"}); };
    req.onsuccess = function () {
      var db = req.result, tx = db.transaction("cache", "readonly"), all = tx.objectStore("cache").getAll();
      all.onsuccess = function () {
        var recs = all.result || [], total = 0, list = [];
        recs.forEach(function (r) {
          total += r.bytes || 0;
          list.push({key: r.key, family: r.family, gz: !!(r.payload && r.payload.byteLength !== undefined),
                     bytes: r.bytes});
        });
        var ls = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf("SSD:dp:") === 0 && /\.v\d+$/.test(k) && !/:(owned|linked|follow|read|ignore|unread|poll)\./.test(k)) ls.push(k);
        }
        resolve({count: recs.length, totalKB: Math.round(total / 102.4) / 10, recs: list, lsCacheKeys: ls,
                 compression: typeof CompressionStream});
      };
      all.onerror = function () { resolve({err: "getAll"}); };
    };
  });
}
"""

STATUS = PROBE + "window.__t = null; idbProbe().then(function (r) { window.__t = r; }); 'go'"

FORCE = PROBE + r"""
window.__t = null;
var t0 = Date.now();
SSD.dp.getDiscoverData({force: true}).then(function (res) {
  return idbProbe().then(function (p) {
    window.__t = {forceMs: Date.now() - t0, fromCache: res.fromCache, latest: (res.latest || []).length, idb: p};
  });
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
    try:
        sd.open_stash_page(cli, "/plugins/stashDiscover")
        time.sleep(7)
        cli.send("Network.enable", {})
        cli.send("Network.setCacheDisabled", {"cacheDisabled": True})
        cli.send("Page.reload", {"ignoreCache": True})
        time.sleep(8)
        sd.eval_async(cli, FORCE, timeout=20)   # 重新拉一轮，写入应是 gzip
        time.sleep(3)
        print("after-force", json.dumps(wait(cli), ensure_ascii=False))
        cli.send("Page.reload", {"ignoreCache": True})
        time.sleep(8)
        sd.eval_async(cli, FRESH, timeout=20)
        print("cold-fresh", json.dumps(wait(cli), ensure_ascii=False))
        sd.eval_async(cli, STATUS, timeout=20)
        print("idb", json.dumps(wait(cli), ensure_ascii=False))
    finally:
        sd.stop_browser(9222)


if __name__ == "__main__":
    main()
