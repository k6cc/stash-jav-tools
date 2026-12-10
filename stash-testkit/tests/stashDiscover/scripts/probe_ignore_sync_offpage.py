# -*- coding: utf-8 -*-
"""关掉发现页后，演员页 tab 的忽略仍然写进服务端（2026-12-01）。

为什么要这支：`enableDiscoverPage=false` 时 `discover.js` 完全不注入，忽略名单的读写通道
必须由主 JS 承担（`SSD.dpMeta` + `SSD.ignoreSync`）。这条路径没有图形入口，只能这样验。

流程：读配置 → `enableDiscoverPage="false"` + reloadPlugins → 打开演员页 → 等「发现」tab 出现
→ 确认页面里**没有** `discover.js` → 点 tab → 读 `meta-ignore.json` 的 rev → 忽略一条
`test:IGNTAB` → 再读 rev（应前进且 `scenes` 里有该键）→ 撤销 → 配置改回原值 + reloadPlugins。

坑：`/performers/<id>` 会被 SPA 弹到 `/performers/<id>/scenes`，页面 9 秒时 nav 还是空的，
必须**轮询等 `a.nav-link.ssd-nav-link` 出现**再断言，否则误判成「没有 tab」。

会写数据：插件配置的 `enableDiscoverPage`（结束还原）、`meta-ignore.json`（一条测试记录，结束撤销）。
用法：python scripts/probe_ignore_sync_offpage.py [--performer 43]
"""
import json
import os
import sys
import time
import urllib.request

sys.path.insert(0, r"E:\stashAPP\devtools")
import stash_dev as sd  # noqa: E402

TESTKIT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
sys.path.insert(0, TESTKIT)
from stash_client import load_config  # noqa: E402

_CFG = load_config()
BASE = _CFG["api_url"].rsplit("/graphql", 1)[0]
KEY = _CFG["api_key"]
META_FILE = r"E:\stashAPP\plugin-data\stashDiscover\meta-ignore.json"


def gql(query, variables=None):
    body = json.dumps({"query": query, "variables": variables or {}}).encode("utf-8")
    req = urllib.request.Request(BASE + "/graphql", data=body,
                                 headers={"Content-Type": "application/json", "ApiKey": KEY})
    with urllib.request.urlopen(req, timeout=40) as r:
        payload = json.loads(r.read().decode("utf-8"))
    if payload.get("errors"):
        raise RuntimeError(payload["errors"])
    return payload["data"]


def cfg_get():
    return gql("{ configuration { plugins } }")["configuration"]["plugins"]["stashDiscover"]


def cfg_set(cfg):
    gql("mutation($id: ID!, $input: Map!) { configurePlugin(plugin_id: $id, input: $input) }",
        {"id": "stashDiscover", "input": cfg})


def reload_plugins():
    gql("mutation { reloadPlugins }")


def meta_local():
    for _ in range(20):
        try:
            with open(META_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            time.sleep(0.2)
    return {}


PAGE_STATE = r"""
JSON.stringify({
  path: location.pathname,
  dpMeta: typeof SSD.dpMeta, ignoreSync: typeof SSD.ignoreSync,
  discoverJs: Array.from(document.scripts).filter(function (s) { return /\/discover\.js/.test(s.src); }).length,
  tabLink: !!document.querySelector("a.nav-link.ssd-nav-link"),
  cards: document.querySelectorAll(".ssd-scene-card").length
})
"""

CLICK_TAB = r"""
(function () {
  var a = document.querySelector("a.nav-link.ssd-nav-link");
  if (!a) return "no-tab";
  a.click();
  return "clicked";
})()
"""

IGNORE_ONE = r"""
window.__t = null;
SSD.dpIgnore.ignoreScene({endpoint: "test", scene: {id: "IGNTAB", title: "IGN TAB"}}).then(function (r) {
  window.__t = {ok: r.ok, key: r.key, count: SSD.dpIgnore.count()};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""

UNDO_ONE = r"""
window.__t = null;
SSD.dpIgnore.remove("scenes", SSD.dpIgnore.key("test", "IGNTAB")).then(function (r) {
  window.__t = {ok: r.ok, count: SSD.dpIgnore.count()};
}, function (e) { window.__t = {err: String(e && e.message || e)}; });
'go'
"""


def wait(cli, tries=60):
    for _ in range(tries):
        time.sleep(0.5)
        v = sd.eval_async(cli, "window.__t ? JSON.stringify(window.__t) : ''", timeout=30)
        v = (v or "").strip()
        if v and v != '""':
            return json.loads(v)
    return {"err": "timeout"}


def wait_tab(cli, tries=30):
    for _ in range(tries):
        raw = sd.eval_async(cli, PAGE_STATE, timeout=25) or "{}"
        try:
            st = json.loads(raw)
        except Exception:
            st = {}
        if st.get("tabLink"):
            return st
        time.sleep(1)
    return st


def main():
    performer = "43"
    if "--performer" in sys.argv:
        performer = sys.argv[sys.argv.index("--performer") + 1]

    original = cfg_get()
    keep_off = original.get("enableDiscoverPage")
    cli, _ = sd.ensure_browser(9222)
    try:
        cfg = dict(original)
        cfg["enableDiscoverPage"] = "false"
        cfg_set(cfg)
        reload_plugins()
        time.sleep(2)

        sd.open_stash_page(cli, "/performers/" + performer)
        # 开关是异步校正的（2026-12-10 实测踩到）：第一次导航仍按 localStorage 里的
        # `SSD:dp:discoverOn` 缓存注入 discover.js，只有设置拉回来、缓存写成 "0" 之后
        # 的**下一次文档加载**才真的不注入。所以要再导航一次，否则会误判「关不掉」。
        time.sleep(3)
        sd.open_stash_page(cli, "/performers/" + performer)
        st = wait_tab(cli)
        print("page", json.dumps(st, ensure_ascii=False))
        if not st.get("tabLink"):
            print("FAIL no-tab")
            return
        if st.get("discoverJs"):
            print("FAIL discover.js still injected on load #2")
            return
        print("click", sd.eval_async(cli, CLICK_TAB, timeout=20))
        time.sleep(6)
        print("after-click", sd.eval_async(cli, PAGE_STATE, timeout=25))

        before = meta_local()
        print("rev-before", before.get("rev"))

        sd.eval_async(cli, IGNORE_ONE, timeout=20)
        print("ignore", json.dumps(wait(cli), ensure_ascii=False))
        time.sleep(2)

        after = meta_local()
        scenes = ((after.get("data") or {}).get("scenes") or {})
        print("server", json.dumps({"rev": after.get("rev"),
                                    "has": "test:igntab" in scenes,
                                    "written": (after.get("rev") or 0) > (before.get("rev") or 0)}, ensure_ascii=False))

        sd.eval_async(cli, UNDO_ONE, timeout=20)
        print("undo", json.dumps(wait(cli), ensure_ascii=False))
        time.sleep(1)
        print("rev-after-undo", meta_local().get("rev"), "scenes", len(((meta_local().get("data") or {}).get("scenes") or {})))
    finally:
        cfg = cfg_get()
        cfg["enableDiscoverPage"] = keep_off
        cfg_set(cfg)
        reload_plugins()
        sd.stop_browser(9222)
        print("config-restored", keep_off)


if __name__ == "__main__":
    main()
