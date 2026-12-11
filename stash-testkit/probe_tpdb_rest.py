"""TPDB REST 探针：
  1) 默认：收藏工作室各站点在窗口内有多少片、要翻几页（页长 25）
  2) --burst N：连打 N 个请求不留间隔，量限速是否还在（状态码 / 延迟 / Retry-After）
"""
import json
import statistics
import sys
import time
import urllib.error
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

first_site = 0
for s in studios:
    for sid in s["stash_ids"]:
        if "theporndb" not in (sid["endpoint"] or "").lower():
            continue
        uuid = sid["stash_id"]
        iid = S._tpdb_int_id(key, "studio", uuid)
        if iid is None:
            print("%-28s 站点级记录/无 id，跳过" % s["name"])
            continue
        if not first_site:
            first_site = iid
        j = S._tpdb_api(key, "/scenes?site_id=%d&site_operation=Site%%2FParent&per_page=25&page=1"
                             "&orderBy=recently_released&date=2026-11-12&date_operation=%%3E" % iid)
        meta = (j or {}).get("meta") or {}
        print("%-28s int_id=%-7d total=%-5s last_page=%s" % (s["name"], iid, meta.get("total"), meta.get("last_page")))


def burst(site_id, n):
    """连打 n 个不同页，全程不 sleep：看会不会 429 / 变慢。"""
    print("\n[burst] site_id=%d，%d 个请求不留间隔" % (site_id, n))
    times, codes, retry = [], {}, None
    t_all = time.time()
    for page in range(1, n + 1):
        url = ("https://api.theporndb.net/scenes?site_id=%d&site_operation=Site%%2FParent"
               "&per_page=25&page=%d&orderBy=recently_released" % (site_id, page))
        req = urllib.request.Request(url, headers={
            "Authorization": "Bearer %s" % key,
            "User-Agent": S.SYNC_BOX_UA,
            "Accept": "application/json",
        })
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                resp.read()
                codes[resp.status] = codes.get(resp.status, 0) + 1
                ra = resp.headers.get("Retry-After") or resp.headers.get("X-RateLimit-Reset")
                if ra:
                    retry = ra
        except urllib.error.HTTPError as e:
            codes[e.code] = codes.get(e.code, 0) + 1
            retry = e.headers.get("Retry-After") or retry
        except Exception as e:  # 网络抖动
            codes["err"] = codes.get("err", 0) + 1
            retry = retry or str(e)[:60]
        times.append((time.time() - t0) * 1000)
    total = time.time() - t_all
    print("状态码分布: %s" % codes)
    print("延迟 ms: min=%.0f 中位=%.0f max=%.0f；总耗时 %.1fs（%d 请求）"
          % (min(times), statistics.median(times), max(times), total, n))
    if retry:
        print("Retry-After / 提示: %s" % retry)
    ok = codes.get(200, 0)
    print("结论: %d/%d 成功，无 429 说明该站点路径没在限速（有的源只对 GraphQL 限速）" % (ok, n))


if "--burst" in sys.argv and first_site:
    cnt = 30
    i = sys.argv.index("--burst")
    if i + 1 < len(sys.argv):
        try:
            cnt = int(sys.argv[i + 1])
        except ValueError:
            pass
    burst(first_site, cnt)
