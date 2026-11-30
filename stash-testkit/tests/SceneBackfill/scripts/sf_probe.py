# -*- coding: utf-8 -*-
"""SceneBackfill 页面 DOM 探针（只读，不截图）。

为什么把它做成常驻脚本：列表行/徽章的每一轮返工都要量同一批东西（每行徽章文本、
五栏盒模型、行高与裁切、多宽度下的折行），原来每轮写一个一次性 kNN.py，量完就扔，
下一轮又重写一遍。这里把四类取证固化成子命令，参数化视口与 tab。

依赖：调试 Chrome 开着（CDP 9222）+ 本机 Stash（默认 127.0.0.1:9999）。
页面必须 navigate 一次再量 —— CSS/JS 有缓存，不重载会读到旧值。

用法：
  python sf_probe.py rows                      # 当前 tab 每行的徽章 / 五栏盒 / 行高 / clip
  python sf_probe.py rows --tab 下载 --sizes 1575,1000,760
  python sf_probe.py chips                     # 设置页：分辨率与格式 chips（* = 已选）
  python sf_probe.py pending                   # 待处理 / 入库行的标题与徽章
  python sf_probe.py appurl                    # 抽 appUrl() 在 node 里跑反代子路径用例
  python sf_probe.py title-compare             # 列表标题 vs 卡片标题的 computed 对比

判读要点：
  colH/rowH  其他徽章盒高 / 整行高；折行时 colH≈41.3，仍 < 92（四行限高）即不裁
  clip       row.scrollHeight - row.clientHeight，非 0 = 内容被裁，按 bug 处理
  cols       五栏左右缘；同一宽度下逐行必须一致，不一致就是栅格被 `auto` 污染
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

CDP_SCRIPTS = r"C:\Users\k6cc\.workbuddy\skills\browser-automation-cdp\scripts"
sys.path.insert(0, CDP_SCRIPTS)
from cdp import CDPClient  # noqa: E402

PAGE = "http://127.0.0.1:9999/plugins/SceneBackfill"

JS_ROWS = r"""(function(){
  var rows = [].slice.call(document.querySelectorAll('.sb-row'));
  return JSON.stringify(rows.map(function(r){
    var o = r.querySelector('.sb-row-others');
    var st = r.querySelector('.sb-row-state') || r.querySelector('.sb-row-statecol');
    var act = r.querySelector('.sb-row-act');
    var badges = o ? [].slice.call(o.children).filter(function(e){return e.getBoundingClientRect().width>0;}) : [];
    var box = function(e){ if(!e) return null; var b=e.getBoundingClientRect();
      return [+b.left.toFixed(1), +b.right.toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)]; };
    return {
      title: ((r.querySelector('.sb-row-title')||{}).textContent||'').slice(0,40),
      badges: badges.map(function(e){
        return e.textContent.trim() + (e.className.indexOf('sb-badge--res')>=0 ? ' [res]' : '');
      }),
      others: box(o), state: box(st), act: box(act),
      rowH: +r.getBoundingClientRect().height.toFixed(1),
      clip: r.scrollHeight - r.clientHeight
    };
  }));
})()"""

JS_CHIPS = r"""(function(){
  var p = document.querySelector('.sb-panel--rules'); if(!p) return 'no rules panel';
  var groups = [].slice.call(p.querySelectorAll('.sb-chips'));
  var out = groups.map(function(g){
    return { label: (g.parentElement.querySelector('.sb-field-label')||{}).textContent || '',
             chips: [].slice.call(g.querySelectorAll('.sb-chip')).map(function(b){
               return b.textContent.trim() + (b.className.indexOf('is-on')>=0 ? '*' : ''); }) };
  });
  var res = null;
  [].slice.call(p.querySelectorAll('textarea')).forEach(function(t){
    (t.value||'').split('\n').forEach(function(l){
      if (/^resolution\s+(?:!?in|==)/.test(l.trim())) res = l.trim();
    });
  });
  return JSON.stringify({groups: out, resolutionRule: res});
})()"""

JS_PENDING = r"""(function(){
  return JSON.stringify([].slice.call(document.querySelectorAll('.sb-row')).map(function(r){
    var o = r.querySelector('.sb-row-others');
    return { title: ((r.querySelector('.sb-row-title')||{}).textContent||'').slice(0,32),
             release: ((r.querySelector('.sb-row-release')||{}).textContent||'').slice(0,60),
             badges: o ? [].slice.call(o.children).map(function(e){return e.textContent.trim();}) : null };
  }));
})()"""

JS_NAV = r"""(function(){
  var el = document.querySelector('.sb-nav-item .sb-nav-n');
  if (!el) return JSON.stringify({ found: false });
  var r = el.getBoundingClientRect(), cs = getComputedStyle(el);
  return JSON.stringify({
    found: true, tag: el.tagName, cls: el.className,
    dataN: el.getAttribute('data-n'), dataNav: el.getAttribute('data-nav'),
    text: el.textContent, after: getComputedStyle(el, '::after').content,
    rect: [+r.left.toFixed(1), +r.top.toFixed(1), +r.width.toFixed(1), +r.height.toFixed(1)],
    bg: cs.backgroundColor, color: cs.color, pos: cs.position,
    navHost: el.closest('.sticky-tab') ? 'tab' : el.closest('.sticky-more') ? 'more' : ''
  });
})()"""

JS_TITLE = r"""(function(){
  var pick = %s;
  var a = document.querySelector(pick);
  if(!a) return null;
  var s = getComputedStyle(a);
  return [s.fontFamily.split(',')[0], s.fontSize, s.fontWeight, s.lineHeight, s.color].join(' | ');
})()"""


class Probe:
    def __init__(self, url=PAGE):
        self.c = CDPClient(port=9222, timeout=25)
        page = self.c.pick_page(url_contains="9999/")
        if not page:
            raise SystemExit("没找到 Stash 页面，先开调试 Chrome 并登录 127.0.0.1:9999")
        self.c.connect_page(page["id"])
        self.c.send("Page.enable")
        self.url = url

    def ev(self, js):
        r = self.c.evaluate(js)
        if "exceptionDetails" in r:
            raise SystemExit("JS 报错: " + str(r["exceptionDetails"])[:400])
        return r.get("value")

    def load(self, tab=None, view=None, settle=3.0):
        self.c.navigate(self.url, timeout=45)
        self.c.wait_for("!!document.querySelector('.sb-page')", timeout=35)
        time.sleep(settle)
        if tab:
            self.ev("(function(){var t=[].slice.call(document.querySelectorAll('.sb-tab'))"
                    ".filter(function(e){return e.innerText.replace(/\\s+/g,'').indexOf(%s)===0})[0];"
                    " if(t)t.click();})()" % json.dumps(tab))
            time.sleep(1.2)
        if view:
            self.ev("(function(){var b=[].slice.call(document.querySelectorAll('.sb-segb'))"
                    ".filter(function(e){return e.title===%s})[0]; if(b)b.click();})()" % json.dumps(view))
            time.sleep(0.6)

    def size(self, w, h=1200):
        self.c.send("Emulation.setDeviceMetricsOverride",
                    {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.7)

    def reset(self):
        self.c.send("Emulation.clearDeviceMetricsOverride")


def cmd_rows(p, args):
    p.load(tab=args.tab, view=args.view or "列表")
    for w in args.sizes:
        p.size(w)
        time.sleep(0.4)
        print("== %d" % w)
        for r in json.loads(p.ev(JS_ROWS))[:args.limit]:
            print("   " + json.dumps(r, ensure_ascii=False))
    p.reset()


def cmd_chips(p, args):
    p.load(tab="设置")
    print(json.dumps(json.loads(p.ev(JS_CHIPS)), ensure_ascii=False, indent=2))


def cmd_pending(p, args):
    for tab in (args.tab or "待处理", "入库"):
        p.load(tab=tab)
        rows = json.loads(p.ev(JS_PENDING))[:args.limit]
        print("== %s（%d 行）" % (tab, len(rows)))
        for r in rows:
            print("   " + json.dumps(r, ensure_ascii=False))


JS_THEME_ON = r"""(function(){
  var box = document.querySelector('.sb-nav-item').parentElement;
  box.classList.add('sticky-tab'); box.setAttribute('data-sf-theme', '1');
  return box.className;
})()"""

JS_THEME_OFF = r"""(function(){
  var box = document.querySelector('[data-sf-theme]');
  if (!box) return 'already clean';
  box.classList.remove('sticky-tab'); box.removeAttribute('data-sf-theme');
  return box.className;
})()"""


def cmd_nav(p, args):
    p.load()
    time.sleep(0.8)
    for w in args.sizes:
        p.size(w, 900)
        time.sleep(0.5)
        print("== %d" % w)
        print("   " + str(p.ev(JS_NAV)))
        if args.theme:
            # 模拟 Sticky 把项搬进底栏：加一个 .sticky-tab，看 data-nav 是否跟着改
            p.ev(JS_THEME_ON)
            time.sleep(0.6)
            print("   theme-> " + str(p.ev(JS_NAV)))
            p.ev(JS_THEME_OFF)
            time.sleep(0.6)
    p.reset()


def cmd_title(p, args):
    p.load(tab="待处理", view="列表")
    time.sleep(0.8)
    print("列表 row : " + str(p.ev(JS_TITLE % json.dumps(".sb-row-title"))))
    p.load(tab="待处理", view="网格")
    time.sleep(0.8)
    print("网格 tile: " + str(p.ev(JS_TITLE % json.dumps(".sb-tile-title"))))


APPURL_CASES = [
    ("http://host/stash/", "/graphql"),
    ("http://host/stash/", "/scene/1/image?x=1"),
    ("http://host/stash/", "/stash/scene/2/image"),
    ("http://host/stash/", "/plugins/SceneBackfill"),
    ("http://host/stash/", "http://cdn/x.png"),
    ("http://127.0.0.1:9999/", "/graphql"),
    ("http://127.0.0.1:9999/", "/scene/1/image?x=1"),
]


def cmd_appurl(p, args):
    """抽 JS 里的 appUrl() 在 node 里跑，验反代子路径不重复拼前缀。"""
    js_path = os.path.join(args.plugin or r"E:\Temp\stash-jav-tools\SceneBackfill", "scenebackfill.js")
    src = open(js_path, encoding="utf-8").read()
    start = src.index("function appUrl(path) {")
    depth, end = 0, -1
    for k in range(src.index("{", start), len(src)):
        if src[k] == "{":
            depth += 1
        elif src[k] == "}":
            depth -= 1
            if depth == 0:
                end = k + 1
                break
    fn = src[start:end]
    script = ["const fn = %s;" % json.dumps(fn),
              "function run(base){",
              "  const document={baseURI:base}, location={origin:'http://x'};",
              "  return new Function('document','location', fn+'; return appUrl;')(document,location);",
              "}"]
    for base, path in APPURL_CASES:
        script.append("console.log(JSON.stringify([%s,%s,run(%s)(%s)]));"
                      % (json.dumps(base), json.dumps(path), json.dumps(base), json.dumps(path)))
    tmp = os.path.join(os.environ.get("TEMP", "."), "sf_probe_appurl.js")
    open(tmp, "w", encoding="utf-8").write("\n".join(script))
    try:
        out = subprocess.run(["node", tmp], capture_output=True, text=True, timeout=60)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass
    if out.returncode != 0:
        raise SystemExit("node 跑失败: " + (out.stderr or "")[:400])
    print("%-28s %-24s ->" % ("base", "path"))
    for line in out.stdout.strip().splitlines():
        base, path, got = json.loads(line)
        print("%-28s %-24s -> %s" % (base, path, got))


def main():
    ap = argparse.ArgumentParser(description="SceneBackfill 页面 DOM 探针（只读）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    rows = sub.add_parser("rows", help="每行徽章 / 五栏盒 / 行高 / clip")
    rows.add_argument("--tab", default="下载")
    rows.add_argument("--view", default="列表")
    rows.add_argument("--sizes", default="1575",
                      type=lambda s: [int(x) for x in s.split(",") if x.strip()])
    rows.add_argument("--limit", type=int, default=12)
    rows.set_defaults(func=cmd_rows)

    chips = sub.add_parser("chips", help="设置页 chips（* = 已选）与 resolution 规则行")
    chips.set_defaults(func=cmd_chips)

    pend = sub.add_parser("pending", help="待处理 / 入库行标题与徽章")
    pend.add_argument("--tab", default="待处理")
    pend.add_argument("--limit", type=int, default=12)
    pend.set_defaults(func=cmd_pending)

    tc = sub.add_parser("title-compare", help="列表标题 vs 卡片标题 computed")
    tc.set_defaults(func=cmd_title)

    nv = sub.add_parser("nav", help="导航栏角标：标签名 / data-n / ::after / 盒位置 / 主题接管")
    nv.add_argument("--sizes", default="1575,720,390",
                    type=lambda s: [int(x) for x in s.split(",") if x.strip()])
    nv.add_argument("--theme", action="store_true",
                    help="模拟 Sticky 接管（临时加 .sticky-tab，量完还原）")
    nv.set_defaults(func=cmd_nav)

    au = sub.add_parser("appurl", help="反代子路径：appUrl() 用例（需要 node）")
    au.add_argument("--plugin", default=r"E:\Temp\stash-jav-tools\SceneBackfill")
    au.set_defaults(func=cmd_appurl)

    args = ap.parse_args()
    if args.cmd == "appurl":
        cmd_appurl(None, args)
        return
    try:
        probe = Probe()
    except SystemExit:
        raise
    except Exception as e:  # CDP 连不上：给一句人话
        raise SystemExit("连不上调试 Chrome（9222）：%s" % e)
    try:
        args.func(probe, args)
    finally:
        try:
            probe.reset()
        except Exception:
            pass


if __name__ == "__main__":
    main()
