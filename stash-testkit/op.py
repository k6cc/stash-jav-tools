"""调 runPluginOperation 的小工具：python stash-testkit/op.py <mode> [k=v ...]

参数值以 JSON 解析（数组/数字都能传）；解析失败就当字符串。
例：python stash-testkit/op.py sync_fetch windowDays=3 syncMode=incr
"""

import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = os.path.join(HERE, "config.json")
PLUGIN_ID = "stashDiscover"


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    cfg = json.load(open(CFG, encoding="utf-8"))
    host = cfg.get("server", "127.0.0.1:9999")
    key = cfg["api_key"]
    args = {"mode": sys.argv[1]}
    for pair in sys.argv[2:]:
        k, _, v = pair.partition("=")
        try:
            args[k] = json.loads(v)
        except ValueError:
            args[k] = v
    q = ("mutation($a:Map!){runPluginOperation(plugin_id:\"%s\",args:$a)}" % PLUGIN_ID)
    req = urllib.request.Request(
        "http://%s/graphql" % host,
        data=json.dumps({"query": q, "variables": {"a": args}}).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=600) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if body.get("errors"):
        print("ERRORS:", json.dumps(body["errors"], ensure_ascii=False, indent=2))
        return 1
    raw = body["data"]["runPluginOperation"]
    try:
        out = json.loads(raw)
    except (TypeError, ValueError):
        print(raw)
        return 0
    print(json.dumps(out, ensure_ascii=False, indent=2)[:6000])
    return 0


if __name__ == "__main__":
    sys.exit(main())
