"""TPDB REST 探针：收藏工作室各站点在窗口内有多少片、要翻几页（页长 25）。"""
import json
import sys
import urllib.request

sys.path.insert(0, r"E:\Temp\stash-jav-tools\stashDiscover")
import stashDiscover as S  # noqa: E402

CFG = json.load(open(r"E:\Temp\stash-jav-tools\stash-testkit\config.json", encoding="utf-8"))


def gql(q):
    req = urllib.request.Request(
        "http://%s/graphql" % CFG.get("server", "127.0.0.1:9999"),
        data=json.dumps({"query": q}).encode("utf-8"),
        headers={"Content-Type": "application/json", "ApiKey": CFG["api_key"]},
        method="POST")
    return json.load(urllib.request.urlopen(req, timeout=60))["data"]


boxes = gql("{configuration{general{stashBoxes{endpoint api_key}}}}")["configuration"]["general"]["stashBoxes"]
key = ""
for b in boxes:
    if "theporndb" in (b["endpoint"] or "").lower():
        key = b["api_key"]
studios = gql("{findStudios(studio_filter:{favorite:true},filter:{per_page:-1})"
              "{studios{name stash_ids{endpoint stash_id}}}}")["findStudios"]["studios"]

for s in studios:
    for sid in s["stash_ids"]:
        if "theporndb" not in (sid["endpoint"] or "").lower():
            continue
        uuid = sid["stash_id"]
        iid = S._tpdb_int_id(key, "studio", uuid)
        if iid is None:
            print("%-28s 站点级记录/无 id，跳过" % s["name"])
            continue
        j = S._tpdb_api(key, "/scenes?site_id=%d&site_operation=Site%%2FParent&per_page=25&page=1"
                             "&orderBy=recently_released&date=2026-11-12&date_operation=%%3E" % iid)
        meta = (j or {}).get("meta") or {}
        print("%-28s int_id=%-7d total=%-5s last_page=%s" % (s["name"], iid, meta.get("total"), meta.get("last_page")))
