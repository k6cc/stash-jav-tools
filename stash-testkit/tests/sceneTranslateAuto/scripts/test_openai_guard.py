# -*- coding: utf-8 -*-
"""OpenAI 响应守卫（sceneTranslateAuto.openai_translate / sceneTranslate.translateProxy.openai_translate）。

两个插件的 openai 分支是同源代码，这里对两边跑同一组用例：
 O1. 正常返回 -> 原文（content 原样）
 O2. finish_reason=length -> 抛错（截断结果不能写回/填进编辑框）
 O3. message.refusal -> 抛错
 O4. content 为空 -> 抛错
 O5. choices 为空 -> 抛错
 O6. 请求体带 max_tokens（显式放宽上限）
 O7. 用量累计（Auto 版）：take_openai_usage 汇总后清零
"""
import importlib.util, io, json, os, sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

_REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_REPO, rel))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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


class FakeResp:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def install(m, payload, captured):
    """把 urlopen 换成固定应答；captured 收集请求体。"""

    def fake_urlopen(req, timeout=None):
        try:
            captured.append(json.loads(req.data.decode("utf-8")))
        except Exception:
            captured.append({})
        return FakeResp(payload)

    m.urlopen = fake_urlopen


def body(content=None, finish="stop", refusal=None, usage=None, choices=True):
    msg = {"role": "assistant", "content": content}
    if refusal is not None:
        msg["refusal"] = refusal
    payload = {"choices": [{"message": msg, "finish_reason": finish}] if choices else [],
               "usage": usage or {"prompt_tokens": 11, "completion_tokens": 7}}
    return payload


AUTO = load("sta_oa", os.path.join("sceneTranslateAuto", "sceneTranslateAuto.py"))
PROXY = load("proxy_oa", os.path.join("sceneTranslate", "translateProxy.py"))


def cases(m):
    """对单个模块跑 O1-O6；Auto 版另跑 O7。"""
    cap = []

    def call(payload):
        cap.clear()
        install(m, payload, cap)
        return m.openai_translate("テスト詳細", "zh-CN", "sk-test", "gpt-4o-mini", "")

    check(call(body("测试简介")) == "测试简介", "normal content must pass through")
    check(cap and "max_tokens" in cap[0], "request body must carry max_tokens")
    check(cap[0]["max_tokens"] >= 1024, "max_tokens too small: %r" % cap[0]["max_tokens"])

    try:
        call(body("测试简", finish="length"))
        check(False, "finish_reason=length must raise")
    except m.TranslateError as e:
        check("truncated" in str(e), "unexpected error: %r" % e)

    try:
        call(body(None, refusal="I can't help with that"))
        check(False, "refusal must raise")
    except m.TranslateError as e:
        check("refused" in str(e), "unexpected error: %r" % e)

    try:
        call(body(None))
        check(False, "empty content must raise")
    except m.TranslateError as e:
        check("empty content" in str(e), "unexpected error: %r" % e)

    try:
        call(body("x", choices=False))
        check(False, "empty choices must raise")
    except m.TranslateError as e:
        check("no choices" in str(e), "unexpected error: %r" % e)


def o_auto():
    cases(AUTO)
    # 用量累计：上面的调用包含成功与失败各若干次，take 后应清零
    AUTO.take_openai_usage()
    cap = []
    install(AUTO, body("测试简介", usage={"prompt_tokens": 11, "completion_tokens": 7}), cap)
    AUTO.openai_translate("テスト詳細", "zh-CN", "k", "", "")
    u = AUTO.take_openai_usage()
    check(u and u["calls"] == 1 and u["prompt"] == 11 and u["completion"] == 7,
          "unexpected usage %r" % (u,))
    check(AUTO.take_openai_usage() is None, "usage must be reset after take")


def o_proxy():
    cases(PROXY)


run("O1-O6 sceneTranslateAuto.openai_translate", o_auto)
run("O1-O6 sceneTranslate.translateProxy.openai_translate", o_proxy)

for s, n in results:
    print("%s  %s" % (s, n))
if any(s == "FAIL" for s, _ in results):
    sys.exit(1)
print("ALL PASS")
