# -*- coding: utf-8 -*-
"""共享元数据的写穿路径：关注 / 忽略 / 导入导出 / 已读（2026-12-01）。

验什么：
  · `SSD.dpMeta` 在这次构建里存在、忽略与已读接口已经是 Promise
  · `followToggle` 成功才落本地（服务端写失败要回滚，见 probe_read_fail.py 同类口径）
  · 忽略：单条忽略 → 条数 +1 → 导入一条 → 导出里能看见 → `restoreAll` 清零
  · 已读：`readMark` + `dpReadFlush` 走通，服务端 `meta-read.json` 的 `rev` 前进

会写数据：`meta-follow.json` / `meta-ignore.json` / `meta-read.json` 各一次往返，
末段自清（关注 TEST999 取关、`restoreAll('scenes')`、已读不动历史标记）。
用法：python scripts/probe_meta_writethrough.py [all]
"""
import json
import sys
import time

sys.path.insert(0, r"E:\stashAPP\devtools")
import stash_dev as sd  # noqa: E402

TO_API = r"""
window.__t = null;
window.__t = {
  meta: typeof SSD.dpMeta, rev: SSD.dpMeta && SSD.dpMeta.rev,
  ignoreAsync: (function () { var r = SSD.dpIgnore.ignoreScene({}); return !!(r && r.then); })(),
  readFlush: typeof SSD.dpReadFlush, count: SSD.dpIgnore.count()
};
'go'
"""

FOLLOW_ON = r"""
window.__t = null;
SSD.dp.followToggle({stashId: "TEST999", endpoint: "test", name: "TEST ONLY"}).then(function (on) {
  window.__t = {on: on, list: SSD.dp.followList().map(function (f) { return f.name; })};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

FOLLOW_OFF = r"""
window.__t = null;
(function () {
  var has = SSD.dp.followList().some(function (f) { return f.stashId === "TEST999"; });
  var p = has ? SSD.dp.followToggle({stashId: "TEST999"}) : Promise.resolve(null);
  p.then(function () { window.__t = {list: SSD.dp.followList().map(function (f) { return f.name; })}; },
         function (e) { window.__t = {err: String(e && e.message || e)}; });
})();
'go'
"""

IGNORE_ONE = r"""
window.__t = null;
SSD.dpIgnore.ignoreScene({endpoint: "test", scene: {id: "REGN", title: "REG IGN"}})
  .then(function (r) { window.__t = {ok: r.ok, key: r.key, count: SSD.dpIgnore.count()}; },
        function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

IMPORT_ONE = r"""
window.__t = null;
var txt = JSON.stringify({version: 1, trimmed: 0,
  scenes: {"test:imp1": {at: 1690000000000, title: "IMP ONE", code: "IMP-1", date: "", studio: "", cover: "", p: []}},
  performers: {}});
Promise.resolve(SSD.dpIgnore.importJSON(txt)).then(function (r) {
  window.__t = {ok: r.ok, added: r.added, skipped: r.skipped, invalid: r.invalid, err: r.error || "",
                count: SSD.dpIgnore.count(), has: SSD.dpIgnore.isSceneIgnored("test", "imp1")};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

EXPORT_CHECK = r"""
(function () {
  var t = SSD.dpIgnore.exportJSON();
  return JSON.stringify({len: t.length, hasImp: t.indexOf("test:imp1") !== -1, hasRegn: t.indexOf("test:regn") !== -1});
})()
"""

READ_FLUSH = r"""
window.__t = null;
SSD.dp.readMark("test", "READREG");
SSD.dpReadFlush().then(function () {
  return SSD.dpMeta.get("read").then(function (r) {
    var m = (r && r.data && r.data.marks) || {};
    window.__t = {done: true, rev: r && r.rev, has: !!m["test:readreg"]};
  });
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

CLEAN = r"""
window.__t = null;
var jobs = [SSD.dpIgnore.restoreAll("scenes")];
if (SSD.dp.followList().some(function (f) { return f.stashId === "TEST999"; })) {
  jobs.push(SSD.dp.followToggle({stashId: "TEST999"}));
}
jobs.push(SSD.dpMeta.get("read").then(function (r) {
  var data = (r && r.data) || {}, marks = data.marks || {};
  if (!marks["test:readreg"]) return null;
  delete marks["test:readreg"];
  return SSD.dpMeta.put("read", {marks: marks});
}));
Promise.all(jobs).then(function () {
  window.__t = {count: SSD.dpIgnore.count(), follows: SSD.dp.followList().length};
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
        sd.apply_vsize(cli, "1440x900")
        time.sleep(7)
        sd.eval_async(cli, TO_API, timeout=20)
        print("api", json.dumps(wait(cli), ensure_ascii=False))
        for name, js in (("follow-on", FOLLOW_ON), ("follow-off", FOLLOW_OFF),
                         ("ignore-one", IGNORE_ONE), ("import-one", IMPORT_ONE),
                         ("read-flush", READ_FLUSH)):
            sd.eval_async(cli, js, timeout=20)
            print(name, json.dumps(wait(cli), ensure_ascii=False))
            time.sleep(1)
        print("export", sd.eval_async(cli, EXPORT_CHECK, timeout=20))
        sd.eval_async(cli, CLEAN, timeout=20)
        print("clean", json.dumps(wait(cli), ensure_ascii=False))
        cli.send("Page.reload", {"ignoreCache": True})
    finally:
        sd.stop_browser(9222)


if __name__ == "__main__":
    main()
