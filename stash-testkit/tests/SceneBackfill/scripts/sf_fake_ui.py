# -*- coding: utf-8 -*-
"""SceneBackfill 造价数据 UI 回归（真实例 + 假场景）。

「待入库」「入库失败」这两组行必须由下载器里真实存在的种子算出来，造假成本
太高；但**自检 / 移除 / 删除 / 多选显示 / 多选批量 / 页面批量按钮**这六件事
只依赖 state.json 里的记录，所以本脚本：

  1. 在 Stash 里建 N 个「只有元数据、没有文件」的测试场景（正好是补档对象），
     这样 capture 的「场景已消失」清扫不会把假记录扫掉；
  2. 把它们的 state 记录改成 matched / pushed / imported / ignored 等各种状态，
     并给 pushed 一条下载器里不存在的 hash（于是成为「任务丢失」）；
  3. 用 CDP 驱动真页面，断言按钮集合、多选默认动作、全选、批量删除的落点；
  4. 跑完必还原 state.json（先 snap）并销毁建的场景。

为什么不用 state_snapshot 的 .snap：本脚本自带备份（.sf-fake.bak），失败也会
在 finally 里还原；两者互不干扰。

前置：Stash 在 127.0.0.1:9999，调试 Chrome 开着 9222 且已登录；插件守护必须停
（开着会在 90 秒内覆盖 scenes）。

用法：
  python tests/SceneBackfill/scripts/sf_fake_ui.py
  python tests/SceneBackfill/scripts/sf_fake_ui.py --sizes 1280        # 只跑桌面
  python tests/SceneBackfill/scripts/sf_fake_ui.py --cleanup           # 只清上次残留的假场景
  python tests/SceneBackfill/scripts/sf_fake_ui.py --cdp-lib <dir> --data-root <dir>

退出码：0 全部 PASS；1 有 FAIL；2 前置不满足（守护在跑 / CDP 不可达 / 没登录）。
"""
import argparse
import filecmp
import hashlib
import json
import os
import shutil
import sys
import time

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__)))))
sys.path.insert(0, KIT)
from stash_client import Stash  # noqa: E402

PLUGIN = "SceneBackfill"
URL = "http://127.0.0.1:9999/plugins/SceneBackfill"
DATA_ROOT = r"E:/stashAPP/plugin-data"
CDP_LIB = r"C:/Users/k6cc/.workbuddy/skills/browser-automation-cdp/scripts"
TITLE_PREFIX = "SF-FAKE-"
RESULTS = []


def record(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    width = sum(2 if ord(c) > 127 else 1 for c in name)
    print("[%s] %-6s %s" % (name + " " * max(1, 12 - width), "PASS" if ok else "FAIL", detail))
    return ok


def check(name, cond, detail=""):
    return record(name, bool(cond), detail)


# ─── 注入页面的探针与桩 ──────────────────────────────────────────────────
PRELUDE = r"""
(function () {
  window.__sferr = [];
  window.__sfc = [];
  window.__sflog = [];
  // 记下每一次 runPluginOperation 的入参与返回：失败时能看出到底是没发、发重了、
  // 还是后端回了 0
  var of = window.fetch;
  window.fetch = function (u, o) {
    var p = of.apply(this, arguments);
    try {
      var body = String((o && o.body) || '');
      if (body.indexOf('runPluginOperation') >= 0) {
        var a = JSON.parse(body).variables.a;
        window.__sflog.push('REQ ' + JSON.stringify(a));
        p.then(function (r) { return r.clone().text(); }).then(function (t) {
          window.__sflog.push('RES ' + t.slice(0, 120));
        }).catch(function (e) { window.__sflog.push('ERR ' + e); });
      }
    } catch (e) {}
    return p;
  };
  window.addEventListener('error', function (e) {
    window.__sferr.push(String((e && e.message) || e));
  });
  window.addEventListener('unhandledrejection', function (e) {
    window.__sferr.push('promise: ' + String(e && e.reason));
  });
  // 批量按钮都走 window.confirm：记下文案直接放行，文案本身也是被测对象
  window.confirm = function (m) { window.__sfc.push(String(m)); return true; };
  window.__sfp = {
    log: function () { return (window.__sflog || []).slice(-18); },
    txt: function (e) { return (e && e.innerText || '').replace(/\s+/g, ' ').trim(); },
    tabs: function () { return Array.prototype.map.call(document.querySelectorAll('.sb-tab'), this.txt); },
    tab: function (i) {
      var t = document.querySelectorAll('.sb-tab')[i];
      if (!t) return 'NO_TAB';
      t.click(); return 'OK';
    },
    stats: function () { return Array.prototype.map.call(document.querySelectorAll('button.sb-stat'), this.txt); },
    stat: function (s) {
      var b = Array.prototype.filter.call(document.querySelectorAll('button.sb-stat'), function (e) {
        return (e.innerText || '').indexOf(s) >= 0;
      })[0];
      if (!b) return 'NO_STAT';
      b.click(); return 'OK';
    },
    bar: function () {
      return Array.prototype.map.call(document.querySelectorAll('.sb-listbar .sb-btn'), function (b) {
        return { t: (b.innerText || '').trim(), off: !!b.disabled, warn: b.classList.contains('is-warn') || b.classList.contains('hv-warn') };
      });
    },
    sel: function () {
      var n = document.querySelector('.sb-selbar-n');
      return {
        n: ((n && n.innerText) || '').trim(),
        acts: Array.prototype.map.call(document.querySelectorAll('.sb-selbar-act .sb-btn'), function (b) {
          return {
            t: (b.innerText || '').trim(), off: !!b.disabled,
            soft: b.classList.contains('is-off'),
            warn: b.classList.contains('is-warn') || b.classList.contains('hv-warn')
          };
        })
      };
    },
    selOn: function () { return !!document.querySelector('.sb-selbar'); },
    enterSel: function () {
      var b = Array.prototype.filter.call(document.querySelectorAll('.sb-page .sb-icb'), function (e) {
        return ((e.title || '') + (e.getAttribute('aria-label') || '')).indexOf('多选') >= 0;
      })[0];
      if (!b) return 'NO_BTN';
      b.click(); return 'OK';
    },
    exitSel: function () {
      var b = document.querySelector('.sb-selbar .sb-icb[title*="退出"]');
      if (!b) return 'NO_BTN';
      b.click(); return 'OK';
    },
    allSel: function () {
      var b = document.querySelector('.sb-selbar .sb-icb[aria-pressed]');
      if (!b) return 'NO_BTN';
      b.click(); return 'OK';
    },
    // 卡片视图是 .sb-tile，列表视图是 .sb-row：localStorage 里 sb.view 记得上次选的
    items: function () { return document.querySelectorAll('.sb-tile, .sb-row').length; },
    // 下载弹窗（已关联 / 待入库 / 下载中都走这一条）：点封面或正文行都能开
    dlOpen: function (i) {
      var t = document.querySelectorAll('.sb-tile, .sb-row')[i];
      if (!t) return 'NO_ITEM';
      var c = t.querySelector('.sb-shot') || t.querySelector('.sb-row-main') || t;
      c.click(); return 'OK';
    },
    dlPills: function () {
      var m = document.querySelector('.sb-modal--dl');
      return {
        on: !!m,
        pills: Array.prototype.map.call(m ? m.querySelectorAll('.sb-pill') : [], this.txt),
        pct: ((m && (m.querySelector('.sb-dl-pct') || {}).innerText) || '').trim()
      };
    },
    closeModal: function () {
      var x = document.querySelector('.sb-modal-x');
      if (!x) return 'NO_X';
      x.click(); return 'OK';
    },
    itemAt: function (i) {
      var t = document.querySelectorAll('.sb-tile, .sb-row')[i];
      if (!t) return 'NO_ITEM';
      t.click(); return 'OK';
    },
    checks: function () {
      return Array.prototype.map.call(document.querySelectorAll('.sb-check'), function (e) {
        var n = e.querySelector('.sb-check-name'), v = e.querySelector('.sb-check-val');
        return {
          name: ((n && n.innerText) || '').trim(),
          val: ((v && v.innerText) || '').trim(),
          bad: e.classList.contains('is-bad')
        };
      });
    },
    sections: function () {
      return Array.prototype.map.call(document.querySelectorAll('.sb-group'), function (g) {
        var h = g.querySelector('.sb-gh-name'), n = g.querySelector('.sb-gn');
        return ((h && h.innerText) || '').trim() + ':' + ((n && n.innerText) || '').trim();
      });
    },
    toast: function () { var t = document.querySelector('.sb-toast'); return t ? (t.innerText || '').trim() : ''; },
    errs: function () { return window.__sferr || []; },
    confirms: function () { return window.__sfc || []; },
    clickBtn: function (sel, txt) {
      var b = Array.prototype.filter.call(document.querySelectorAll(sel), function (e) {
        return (e.innerText || '').indexOf(txt) >= 0;
      })[0];
      if (!b) return 'NO_BTN';
      b.click(); return 'OK';
    }
  };
  return 'OK';
})()
"""


# ─── 场景与假 state ──────────────────────────────────────────────────────
def fake_hash(tag):
    return hashlib.sha1(("sf-fake-" + tag).encode("utf-8")).hexdigest()


def make_specs():
    """要造的角色：一个角色一条记录。"""
    return [
        ("fresh", "captured", {}),
        ("miss", "no_result", {"query": "SF-FAKE-MISS", "searchedAt": int(time.time()) - 7200,
                               "attempts": 1}),
        ("best1", "matched", {"query": "SF-FAKE-BEST1", "searchedAt": int(time.time()) - 600,
                              "candidates": [{"title": "SF-FAKE-BEST1 1080p",
                                              "size": 4_500_000_000, "link": "http://example.invalid/1",
                                              "indexer": "fake", "resolution": "1080p",
                                              "seeders": 12, "verdict": "pass"}]}),
        ("best2", "matched", {"query": "SF-FAKE-BEST2", "searchedAt": int(time.time()) - 500,
                              "candidates": [{"title": "SF-FAKE-BEST2 1080p",
                                              "size": 5_500_000_000, "link": "http://example.invalid/2",
                                              "indexer": "fake", "resolution": "1080p",
                                              "seeders": 8, "verdict": "pass"}]}),
        # 下载器里没有这条 hash —— 下载中页的「任务丢失」组
        ("lost", "pushed", {"chosen": {"hash": fake_hash("lost"), "title": "SF-FAKE-LOST 1080p",
                                       "size": 6_000_000_000, "resolution": "1080p"},
                            "pushedAt": int(time.time()) - 3600}),
        ("done1", "imported", {"importedAt": int(time.time()) - 1800,
                               "chosen": {"hash": fake_hash("done1"), "title": "SF-FAKE-DONE1"}}),
        ("done2", "imported", {"importedAt": int(time.time()) - 3600,
                               "chosen": {"hash": fake_hash("done2"), "title": "SF-FAKE-DONE2"}}),
        ("done3", "imported", {"importedAt": int(time.time()) - 86400,
                               "chosen": {"hash": fake_hash("done3"), "title": "SF-FAKE-DONE3"}}),
        ("park", "ignored", {"lastChosen": {"title": "SF-FAKE-PARK", "size": 1, "indexer": "fake",
                                            "at": int(time.time()) - 600}}),
    ]


def create_scenes(stash, specs):
    ids = {}
    for tag, _status, _extra in specs:
        out = stash.create_scene({
            "title": "%s%s 回归测试假场景" % (TITLE_PREFIX, tag),
            "code": "SFFAKE" + tag.upper().replace("-", ""),
            "details": "sf_fake_ui.py 造的临时场景，跑完自动销毁。",
        })
        ids[tag] = str(out["id"])
    return ids


def sweep_fake_scenes(stash, quiet=False):
    """清掉标题带前缀的场景（上次崩在半路留下的残骸）。"""
    found = [s for s in stash.find_scenes(per_page=100)
             if (s.get("title") or "").startswith(TITLE_PREFIX)]
    for s in found:
        stash.destroy_scene(s["id"])
    if found and not quiet:
        print("  [i] 清掉 %d 个残留假场景" % len(found))
    return len(found)


def build_state(ids, specs, control):
    scenes = {}
    for tag, status, extra in specs:
        sid = ids[tag]
        rec = {"id": sid, "status": status,
               "code": "SFFAKE" + tag.upper().replace("-", ""),
               "title": "%s%s 回归测试假场景" % (TITLE_PREFIX, tag)}
        if status == "matched":
            # 带 screen 摘要：capture 就不会再按规则重判一次把状态改掉
            rec["screen"] = {"pass": 1, "unknown": 0, "fail": 0, "at": int(time.time())}
        rec.update(extra)
        scenes[sid] = rec
    return {"version": 1, "scenes": scenes, "content": {},
            "control": control, "rules": {}, "pipeline": "self",
            "daemon": {"pid": 0, "startedAt": 0, "lastTick": 0, "lastAction": "",
                       "stoppedAt": int(time.time())}}


# ─── 驱动 ────────────────────────────────────────────────────────────────
class Driver:
    def __init__(self, cdp_lib, port, width, height):
        sys.path.insert(0, cdp_lib)
        from cdp import CDPClient  # noqa: E402
        self.client = CDPClient(port=port, timeout=20)
        self.w = width
        self.h = height
        self.prelude_on = False

    def attach(self):
        page = self.client.pick_page(url_contains="9999/")
        self.client.connect_page(page["id"])
        self.client.send("Page.enable")
        if not self.prelude_on:
            self.client.send("Page.addScriptToEvaluateOnNewDocument", {"source": PRELUDE})
            self.prelude_on = True
        self.client.send("Emulation.setDeviceMetricsOverride",
                         {"width": self.w, "height": self.h,
                          "deviceScaleFactor": 1, "mobile": False})

    def load(self):
        if not self.client.navigate(URL, timeout=45):
            raise RuntimeError("页面在 45 秒内没加载完")
        if not self.client.wait_for("!!document.querySelector('.sb-page')", timeout=30):
            raise RuntimeError("没等到 .sb-page：可能未登录或插件没加载")
        # 首屏要等 capture + progress 都回来
        self.client.wait_for("document.querySelectorAll('button.sb-stat').length > 0", timeout=25)

    def park(self, settle=2.5):
        """先把页面挪走再动 state.json。

        页面每次刷新都会发 capture，它拿的是「调用开始时」的快照，写回时整段覆盖
        scenes —— 在飞的时候改文件，几秒后就会被它写回去（实测能把手上的记录冲成
        一行不剩的 captured）。切到 about:blank 等它落地，是最省事的互锁。
        """
        self.client.navigate("about:blank", timeout=15)
        time.sleep(settle)

    def reload(self):
        self.client.send("Page.reload", {"ignoreCache": False})
        self.client.wait_for("!!document.querySelector('.sb-page')", timeout=30)
        self.client.wait_for("document.querySelectorAll('button.sb-stat').length > 0", timeout=25)

    def ev(self, js):
        return self.client.evaluate(js).get("value")

    def wait(self, js, timeout=8):
        return self.client.wait_for(js, timeout=timeout)

    def shot(self, path):
        self.client.screenshot(path)
        return path

    def close(self):
        self.client.close()


# ─── 断言小工具 ──────────────────────────────────────────────────────────
def labels(items):
    return [i["t"] for i in items]


def imported_ids(state_path):
    with open(state_path, encoding="utf-8") as f:
        st = json.load(f)
    return sorted(k for k, r in (st.get("scenes") or {}).items()
                  if (r or {}).get("status") == "imported")


def wait_for(fn, timeout=12.0, interval=0.3):
    """轮询：文件/state 的断言不能只看一眼（批量动作是异步 op）。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            v = fn()
        except Exception:
            v = None
        if v:
            return v
        time.sleep(interval)
    return None


def step_bar(dv, want):
    got = labels(dv.ev("__sfp.bar()"))
    return check("条按钮 %s" % "/".join(want), got == want, "got=%r" % (got,))


def main(argv):
    argv = argv[1:]
    args = {"--data-root": DATA_ROOT, "--cdp-lib": CDP_LIB, "--cdp-port": "9222",
            "--width": "1280", "--height": "900", "--shots": ""}
    for k in list(args):
        if k in argv:
            args[k] = argv[argv.index(k) + 1]
    cleanup_only = "--cleanup" in argv
    stash = Stash()

    if cleanup_only:
        sweep_fake_scenes(stash)
        print("清理完成")
        return 0

    state_path = os.path.join(args["--data-root"], PLUGIN, "state.json")
    bak = state_path + ".sf-fake.bak"
    if not os.path.isfile(state_path):
        print("[x] 没有 state.json：%s" % state_path)
        return 2
    if os.path.isfile(bak):
        print("[x] 发现上次留下的备份 %s —— 先人工确认并改名，别覆盖真数据" % bak)
        return 2
    st = json.load(open(state_path, encoding="utf-8"))
    daemon = st.get("daemon") or {}
    if int(daemon.get("pid") or 0) != 0 and int(daemon.get("lastTick") or 0) > 0:
        print("[x] 后台守护在跑（pid=%s）：它会在 90 秒内覆盖 scenes，先停守护"
              % daemon.get("pid"))
        return 2
    # autoImport 在假数据里强制关掉：开着的话守护一 tick 就会去「入库」这些假场景
    # （control 整份跟着 state 备份还原，不落用户配置）
    control = dict(st.get("control") or {})
    control["autoImport"] = False

    dv = Driver(args["--cdp-lib"], int(args["--cdp-port"]),
                int(args["--width"]), int(args["--height"]))
    try:
        dv.attach()
    except Exception as e:
        print("[x] CDP 连不上：%s" % e)
        print("    先起调试浏览器：python %s/start_chrome.py --port %s"
              % (args["--cdp-lib"], args["--cdp-port"]))
        return 2

    shots_dir = args["--shots"] or os.path.join(KIT, "shots")
    os.makedirs(shots_dir, exist_ok=True)
    created = {}
    tail_log = []
    try:
        # 动 state.json 之前先把页面挪开，等在飞的 capture 落地（见 Driver.park）
        dv.park()
        shutil.copy2(state_path, bak)
        sweep_fake_scenes(stash)
        specs = make_specs()
        created = create_scenes(stash, specs)
        print("  [i] 造了 %d 个假场景：%s" % (len(created), json.dumps(created, ensure_ascii=False)))
        fake = build_state(created, specs, control)
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(fake, f, ensure_ascii=False, indent=1)

        dv.load()
        time.sleep(1.0)

        # ── 1. 自检面板 ──
        dv.ev("__sfp.tab(4)")
        dv.wait("document.querySelectorAll('.sb-check').length > 0", 20)
        checks = dv.ev("__sfp.checks()") or []
        names = [c["name"] for c in checks]
        bad = [c for c in checks if c["bad"]]
        check("自检行数 ≥ 5", len(checks) >= 5, "n=%d %r" % (len(checks), names))
        check("自检含下载器与索引器",
              any("下载器" in n for n in names) and any("索引器" in n for n in names),
              repr(names))
        check("自检每行都有名与值",
              all(c["name"] and c["val"] for c in checks),
              "缺=%r" % ([c["name"] for c in checks if not (c["name"] and c["val"])],))
        check("自检失败行都带理由", all(c["val"] for c in bad),
              "bad=%r" % ([c["name"] for c in bad],))
        dv.shot(os.path.join(shots_dir, "fake-checks.png"))

        # ── 2. 三视图条按钮（H15①）──
        dv.ev("__sfp.tab(2)")
        dv.wait("document.querySelectorAll('.sb-listbar .sb-btn').length > 0", 10)
        step_bar(dv, ["全部入库", "移除入库失败", "删除已关联"])
        dv.ev("__sfp.stat('待入库')")
        dv.wait("document.querySelectorAll('.sb-listbar .sb-btn').length === 2", 8)
        step_bar(dv, ["全部入库", "移除入库失败"])
        dv.shot(os.path.join(shots_dir, "fake-wait-bar.png"))
        dv.ev("__sfp.stat('已关联')")
        dv.wait("document.querySelectorAll('.sb-listbar .sb-btn').length === 1", 8)
        step_bar(dv, ["删除已关联"])
        dv.shot(os.path.join(shots_dir, "fake-linked-bar.png"))

        # ── 3. 多选显示与默认动作（H15②③）──
        dv.ev("__sfp.enterSel()")
        dv.wait("!!document.querySelector('.sb-selbar')", 8)
        sel = dv.ev("__sfp.sel()")
        check("已关联多选默认动作",
              labels(sel["acts"]) == ["删除记录"] and sel["acts"][0]["warn"],
              "n=%r acts=%r" % (sel["n"], sel["acts"]))
        # 0 选中时用 is-off 置灰（和其它动作同一个口径，不是 disabled 属性）
        check("已关联多选 0 选中时置灰", sel["acts"][0]["soft"], repr(sel["acts"][0]))
        dv.shot(os.path.join(shots_dir, "fake-linked-sel.png"))
        dv.ev("__sfp.exitSel()")
        dv.wait("!document.querySelector('.sb-selbar')", 8)

        dv.ev("__sfp.tab(1)")
        dv.wait("document.querySelectorAll('.sb-listbar .sb-btn').length > 0", 10)
        dv.ev("__sfp.enterSel()")
        dv.wait("!!document.querySelector('.sb-selbar')", 8)
        sel = dv.ev("__sfp.sel()")
        check("下载中多选动作集", labels(sel["acts"]) == ["继续", "暂停", "移除"],
              repr(labels(sel["acts"])))
        # K53 第二轮：多选条「移除」改成警告红，跟卡片上那颗图标按钮统一
        # （旧口径是中性，两处打架；用户 2026-12-10 定了统一到红）
        check("下载中「移除」是警告色",
              [a for a in sel["acts"] if a["t"] == "移除" and a["warn"]],
              repr(sel["acts"]))
        # 暂停 = 危险（黄），不进 warn 桶；这里顺带钉住「别把黄也当红」
        check("下载中「暂停」不是警告红",
              not [a for a in sel["acts"] if a["t"] == "暂停" and a["warn"]],
              repr(sel["acts"]))
        dv.shot(os.path.join(shots_dir, "fake-down-sel.png"))
        dv.ev("__sfp.exitSel()")
        dv.wait("!document.querySelector('.sb-selbar')", 8)

        # 任务丢失组 + 「移除任务丢失」可用（点它会碰真下载器，只验可用态）
        secs = dv.ev("__sfp.sections()") or []
        check("下载中有任务丢失组", any("任务丢失" in s for s in secs), repr(secs))
        bar = dv.ev("__sfp.bar()")
        lost_btn = [b for b in bar if b["t"] == "移除任务丢失"]
        check("移除任务丢失有且可用", len(lost_btn) == 1 and not lost_btn[0]["off"], repr(bar))
        # K54：工具条这三颗也要按语义表上色（之前全是中性）；「移除任务丢失」
        # 与「移除」同档 = 警告红
        check("移除任务丢失是警告色", lost_btn and lost_btn[0]["warn"], repr(lost_btn))

        dv.ev("__sfp.tab(0)")
        dv.wait("__sfp.items() > 0", 10)
        dv.ev("__sfp.enterSel()")
        dv.wait("!!document.querySelector('.sb-selbar')", 8)
        sel = dv.ev("__sfp.sel()")
        check("待处理多选默认动作（混选=搁置）", labels(sel["acts"]) == ["搁置"],
              repr(labels(sel["acts"])))
        dv.ev("__sfp.exitSel()")
        dv.wait("!document.querySelector('.sb-selbar')", 8)

        # ── 4. 已关联：全选 + 多选批量删除 ──
        dv.ev("__sfp.tab(2)")
        dv.ev("__sfp.stat('已关联')")
        dv.wait("__sfp.items() === 3", 10)
        check("已关联卡数 3", dv.ev("__sfp.items()") == 3, "n=%r" % (dv.ev("__sfp.items()"),))
        # 已关联弹窗的徽章（K56）：后端给的是 status=imported + state=done，
        # 不能按下载行推成「下载中」
        dv.ev("__sfp.dlOpen(0)")
        dv.wait("__sfp.dlPills().on", 8)
        mp = dv.ev("__sfp.dlPills()") or {}
        check("已关联弹窗徽章=已入库", (mp.get("pills") or []) == ["已入库"], repr(mp))
        check("已关联弹窗进度=100%", mp.get("pct") == "100%", repr(mp))
        dv.ev("__sfp.closeModal()")
        dv.wait("!__sfp.dlPills().on", 8)
        dv.ev("__sfp.enterSel()")
        dv.wait("!!document.querySelector('.sb-selbar')", 8)
        dv.ev("__sfp.allSel()")
        dv.wait("__sfp.sel().n === '已选 3'", 8)
        check("全选只选本组 3 条", dv.ev("__sfp.sel().n") == "已选 3", repr(dv.ev("__sfp.sel()")))
        dv.ev("__sfp.itemAt(0)")           # 再点掉一张 -> 2
        dv.wait("__sfp.sel().n === '已选 2'", 8)
        check("点卡片可反选", dv.ev("__sfp.sel().n") == "已选 2", repr(dv.ev("__sfp.sel()")))
        dv.ev("__sfp.clickBtn('.sb-selbar-act .sb-btn', '删除记录')")
        wait_for(lambda: len(imported_ids(state_path)) == 1)
        dv.wait("__sfp.toast().indexOf('已删除') >= 0", 12)
        toast = dv.ev("__sfp.toast()")
        check("多选删除 toast", "已删除 2 条记录" in toast, repr(toast))
        confirms = dv.ev("__sfp.confirms()") or []
        check("多选删除 confirm 文案",
              any("删除这 2 条已关联记录" in c for c in confirms), repr(confirms[-2:]))
        left = imported_ids(state_path)
        check("多选删除只落选中记录", len(left) == 1, "剩=%r" % (left,))
        dv.shot(os.path.join(shots_dir, "fake-sel-forget.png"))
        if dv.ev("__sfp.selOn()"):
            dv.ev("__sfp.exitSel()")
        # 上一个动作触发的 capture/progress 还在飞：等它落盘再点下一颗，
        # 否则旧快照会把刚删的记录整段写回来（见 NOTES「在飞 capture」那条）
        time.sleep(1.8)

        # ── 5. 已关联：页面批量「删除已关联」──
        dv.wait("__sfp.items() === 1", 10)
        before_toast = dv.ev("__sfp.toast()")
        dv.ev("__sfp.clickBtn('.sb-listbar .sb-btn', '删除已关联')")
        wait_for(lambda: imported_ids(state_path) == [])
        dv.wait("__sfp.toast() !== %r && __sfp.toast().indexOf('已删除') >= 0" % before_toast, 12)
        toast = dv.ev("__sfp.toast()")
        check("页面批量删除 toast", "已删除 1 条" in toast, repr(toast))
        confirms = dv.ev("__sfp.confirms()") or []
        check("页面批量删除 confirm 文案",
              any("删除全部已关联记录" in c for c in confirms), repr(confirms[-1:]))
        left = imported_ids(state_path)
        check("页面批量删除清空已关联", left == [], "剩=%r" % (left,))
        dv.wait("__sfp.items() === 0", 10)
        bar = dv.ev("__sfp.bar()")
        check("空已关联后按钮置灰",
              len(bar) == 1 and bar[0]["off"], repr(bar))

        # ── 6. 待入库视图：空态 + 两颗按钮都置灰（失败行要真种子，这里只验禁用理由）──
        dv.ev("__sfp.stat('待入库')")
        dv.wait("document.querySelectorAll('.sb-listbar .sb-btn').length === 2", 8)
        bar = dv.ev("__sfp.bar()")
        check("空待入库两颗按钮都置灰",
              all(b["off"] for b in bar), repr(bar))
        dv.shot(os.path.join(shots_dir, "fake-wait-empty.png"))

        # ── 7. 全程无 JS 异常 ──
        errs = dv.ev("__sfp.errs()") or []
        check("页面无 JS 异常", not errs, repr(errs[:3]))
    except Exception as e:
        record("执行异常", False, "%s: %s" % (type(e).__name__, e))
    finally:
        # 还原：先把页面挪开（防在飞 capture 回写旧快照），再回滚 state，
        # 回滚后必须逐字节等于备份才算数，不等就把备份留着、报 FAIL
        try:
            dv.park()
        except Exception:
            pass
        try:
            if os.path.isfile(bak):
                shutil.copy2(bak, state_path)
                same = filecmp.cmp(bak, state_path, shallow=False)
                check("state.json 还原逐字节一致", same,
                      "" if same else "不一致：备份留在 %s" % bak)
                if same:
                    os.remove(bak)
                else:
                    print("  [!] 还原后内容不一致，备份保留：%s" % bak)
                print("  [i] state.json 已还原")
        except Exception as e:
            print("  [!] 还原 state 失败：%s（备份仍在 %s）" % (e, bak))
        try:
            n = sweep_fake_scenes(stash, quiet=True)
            print("  [i] 销毁假场景 %d 个" % n)
        except Exception as e:
            print("  [!] 销毁假场景失败：%s（跑 --cleanup 再清一次）" % e)
        try:
            dv.load()          # park 把页面停在 about:blank，这里要导航回来
            time.sleep(1.2)
            tail_log.extend(dv.ev("__sfp.log()") or [])
            same = filecmp.cmp(bak, state_path, shallow=False) if os.path.isfile(bak) else True
            if os.path.isfile(bak) and not same:
                record("重载后 state 未被写回", False, "备份留在 %s" % bak)
        except Exception as e:
            print("  [!] 重载页面失败：%s" % e)
        dv.close()

    bad = [r for r in RESULTS if not r[1]]
    print("\n共 %d 项，%d PASS，%d FAIL" % (len(RESULTS), len(RESULTS) - len(bad), len(bad)))
    if bad:
        print("\n页面最近插件调用（排错用）：")
        for line in tail_log:
            print("  " + line)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
