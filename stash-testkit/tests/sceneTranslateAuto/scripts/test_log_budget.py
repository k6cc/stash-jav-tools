# -*- coding: utf-8 -*-
"""sceneTranslateAuto 日志页预算（PAGE_LOG_LIMIT）与 alwaysTranslateCJK 设置合并。

 L1. log(page=False)：只进插件日志文件，不占日志页
 L2. 逐条明细超过 30 行后不再输出，被挡条数可统计
 L3. log_page（统计/收尾行）不受上限约束
 L4. log_page_omitted 补一行指向插件日志文件，且只在有明细被挡时出现
 L5. alwaysTranslateCJK 来自 config.json（不是 yml 设置）：文件里 true 生效、缺省为 false
"""
import importlib.util, os, sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

_REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
spec = importlib.util.spec_from_file_location(
    "sta_log", os.path.join(_REPO, "sceneTranslateAuto", "sceneTranslateAuto.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

results = []


def run(name, fn):
    try:
        fn()
        results.append(("PASS", name))
    except AssertionError as e:
        results.append(("FAIL", name + ": " + str(e)))


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


class Page:
    """接管日志页输出与文件写入，只记录。"""

    def __init__(self):
        self.page = []
        self.file = []
        m._append_line = lambda line: self.file.append(line)
        m._page_write = lambda msg: self.page.append(str(msg))
        m._page_stat = {"lines": 0, "dropped": 0}


def l1():
    p = Page()
    m.log("detail line", page=False)
    check(p.page == [], "page=False must not write the Stash log, got %r" % p.page)
    check(len(p.file) == 1, "page=False must still write the plugin log file")
    check(m._page_stat["lines"] == 0, "page=False must not consume the page budget")


def l2():
    p = Page()
    for i in range(m.PAGE_LOG_LIMIT + 10):
        m.log("line %d" % i)
    check(len(p.page) == m.PAGE_LOG_LIMIT,
          "expected %d page lines, got %d" % (m.PAGE_LOG_LIMIT, len(p.page)))
    check(m._page_stat["dropped"] == 10,
          "expected 10 dropped lines, got %d" % m._page_stat["dropped"])
    check(len(p.file) == m.PAGE_LOG_LIMIT + 10,
          "all lines must still reach the plugin log file")


def l3():
    p = Page()
    for i in range(m.PAGE_LOG_LIMIT + 5):
        m.log("line %d" % i)
    m.log_page("scan_all done: totals")
    check(p.page[-1] == "scan_all done: totals",
          "log_page must bypass the limit, got %r" % (p.page[-1],))


def l4():
    p = Page()
    m.log_page_omitted()
    check(p.page == [], "no omitted note when nothing was dropped")
    for i in range(m.PAGE_LOG_LIMIT + 3):
        m.log("line %d" % i)
    m.log_page_omitted()
    check(len(p.page) == m.PAGE_LOG_LIMIT + 1, "expected one extra note line, got %d" % len(p.page))
    check("3 detail line(s)" in p.page[-1], "note must carry the dropped count, got %r" % p.page[-1])
    check(os.path.basename(m.LOG) in p.page[-1], "note must point at the plugin log file")


def l5():
    # config.json 是唯一来源：文件里没写 → 默认 false；写了 true → 生效
    orig = m.load_config_json
    try:
        m.load_config_json = lambda: {}
        check(m.merged_settings({}).get("alwaysTranslateCJK") is False,
              "default must be off when config.json has no key")
        m.load_config_json = lambda: {"alwaysTranslateCJK": True}
        check(m.merged_settings({}).get("alwaysTranslateCJK") is True,
              "config.json true must be applied")
        check(m.merged_settings({"alwaysTranslateCJK": False}).get("alwaysTranslateCJK") is True,
              "yml settings must not override the config.json switch")
    finally:
        m.load_config_json = orig


run("L1 page=False 只写文件", l1)
run("L2 明细上限 30 行", l2)
run("L3 log_page 不受上限", l3)
run("L4 被挡明细提示", l4)
run("L5 alwaysTranslateCJK 合并", l5)

for status, name in results:
    print("%s  %s" % (status, name))
bad = [r for r in results if r[0] != "PASS"]
print("ALL PASS" if not bad else "FAILED %d" % len(bad))
sys.exit(1 if bad else 0)
