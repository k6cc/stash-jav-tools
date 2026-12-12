"""工作室镜像语义核对：镜像是「收藏工作室的窗口内场景」，其中必然有
「演员不在库内」的条目 —— 这正是工作室 tab 与演员维度镜像的区别。
读 plugin-data 下的 studios 块，与库内演员 id 做交集统计。
"""
import glob
import json
import urllib.request

CFG = json.load(open(r"E:\Temp\stash-jav-tools\stash-testkit\config.json", encoding="utf-8"))
Q = "{findPerformers(filter:{per_page:-1}){performers{id stash_ids{endpoint stash_id}}}}"
req = urllib.request.Request(
    "http://%s/graphql" % CFG.get("server", "127.0.0.1:9999"),
    data=json.dumps({"query": Q}).encode("utf-8"),
    headers={"Content-Type": "application/json", "ApiKey": CFG["api_key"]},
    method="POST",
)
# 块里的 performers 是源站（stash-box）侧的演员 id，和库内演员 id 不是一套：
# 唯一可比的口径是「库内演员在该源的 stash_id」。
lib = set()
for p in json.load(urllib.request.urlopen(req, timeout=60))["data"]["findPerformers"]["performers"]:
    for sid in (p.get("stash_ids") or []):
        if "javstash" in (sid.get("endpoint") or "").lower() and sid.get("stash_id"):
            lib.add(str(sid["stash_id"]).lower())

files = glob.glob(r"E:\stashAPP\plugin-data\stashDiscover\sync\javstash.org\studios\chunk-*.json")
total = orphan = 0
orphans = []
for f in files:
    ch = json.load(open(f, encoding="utf-8"))
    for sc in ch["scenes"]:
        total += 1
        ps = [str(p).lower() for p in (sc.get("performers") or [])]
        if not (set(ps) & lib):
            orphan += 1
            orphans.append((sc.get("code") or sc.get("title", "")[:24], sc.get("release_date")))
print("镜像场景 %d，其中「演员全部不在库内」%d 条（演员维度镜像里不可能出现）" % (total, orphan))
for o in orphans[:8]:
    print("  ", o)
