#!/usr/bin/env python
"""入库「按路径找文件」的跨平台矩阵验证。

背景：TheShark 的 card/bulk 入库都报 `1 file(s) still missing after scan`，
文件其实已经在库里。原因是拿「我们拼的路径字符串」去 `findFiles(path EQUALS)`，
而 Stash 存的是它自己那个平台的拼法（Windows 反斜杠、Linux 正斜杠）。

这个脚本不依赖下载器：直接在库里造一个视频文件，用几种拼法调
`scan_and_find_many`，要求每一种都能认回同一个 file id；再验一个真不存在的
路径，要求它报出来的话里带路径和目录实况。

跑法：
    python path_matrix.py --config ../../../config.json
    python path_matrix.py --config ../../../config.json --keep   # 不清理，留着看
"""

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))


def load_plugin(plugin_dir):
    spec = importlib.util.spec_from_file_location(
        "sf_path", os.path.join(plugin_dir, "SceneBackfill.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Ctx:
    """scan_and_find_many / missing_report 用到的最小上下文。

    `gql` 按插件里的约定返回 data 本身（不是整个响应包）。
    """

    def __init__(self, url, key, zh=False):
        self.url, self.key, self.zh = url, key, zh

    def raw(self, query, variables=None):
        body = json.dumps({"query": query, "variables": variables or {}}).encode()
        req = urllib.request.Request(self.url, data=body, headers={
            "Content-Type": "application/json", "ApiKey": self.key})
        out = json.loads(urllib.request.urlopen(req, timeout=120).read())
        if out.get("errors"):
            raise RuntimeError(out["errors"][0].get("message"))
        return out.get("data") or {}

    def gql(self, query, variables=None):
        return self.raw(query, variables)


def make_video(path, ffmpeg):
    """内容必须每次不同：Stash 会按 oshash 合并同一段内容，第二次扫同一个
    testsrc 就不再建文件记录（testkit 硬约束里写过这一条）。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    import random
    x, y = random.randint(0, 120), random.randint(0, 80)
    rate = random.choice([7, 9, 11, 13])
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i",
                    "testsrc=size=176x132:rate=%d:duration=1.2" % rate,
                    "-vf", "drawbox=x=%d:y=%d:w=17:h=13:color=white@1:t=fill" % (x, y),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", path, "-y"], check=True)


def cleanup(ctx, path, folder):
    """删场景 → 删文件记录 → 删目录。destroyFiles 删不掉「主文件」，先删场景。"""
    files = ctx.gql("query($p:String!){findFiles(file_filter:{path:{value:$p,modifier:INCLUDES}})"
                    "{files{id path ... on VideoFile{scenes{id}}}}}", {"p": folder})
    ids, scenes = [], []
    for f in (files.get("findFiles", {}).get("files") or []):
        ids.append(f["id"])
        scenes += [s["id"] for s in (f.get("scenes") or [])]
    for sid in set(scenes):
        ctx.gql("mutation($id:ID!){sceneDestroy(input:{id:$id})}", {"id": sid})
    for fid in ids:
        ctx.gql("mutation($ids:[ID!]!){destroyFiles(ids:$ids)}", {"ids": [fid]})
    try:
        os.remove(path)
    except OSError:
        pass
    try:
        os.rmdir(folder)
    except OSError:
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=os.path.join(HERE, "..", "..", "..", "config.json"))
    ap.add_argument("--plugin", default=os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", "SceneBackfill")))
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    cfg = json.load(open(args.config, encoding="utf-8"))
    ctx = Ctx(cfg["api_url"], cfg["api_key"])
    sf = load_plugin(args.plugin)
    bad = 0

    roots = [s["path"] for s in
             (ctx.gql("{configuration{general{stashes{path}}}}")["configuration"]
              ["general"]["stashes"])]
    if not roots:
        print("FAIL 这个 Stash 没配库路径")
        return 2
    root = roots[0]
    tag = "SB-PATH-CHECK"
    folder = os.path.join(root, tag, "BrazzersExxtra-26-11-24-Penny-Barber-A-Slob")
    name = "BrazzersExxtra.26.11.24.Penny.Barber.XXX.1080p.HEVC.x265.PRT.mp4"
    local = os.path.join(folder, name)

    print("库根：%s" % root)
    make_video(local, cfg.get("ffmpeg_exe") or "ffmpeg")
    print("造了测试文件：%s" % local)

    posix = local.replace("\\", "/")
    spellings = {
        "正斜杠": posix,
        "反斜杠": local,
        "双斜杠": posix.replace("/", "//", 1),
        "尾斜杠": posix + "/",
    }
    try:
        # 每种拼法单独跑一次，才能看清是哪一个靠兜底认回来的
        ids = {}
        for label, spelling in spellings.items():
            got = sf.scan_and_find_many(ctx, [spelling], timeout=40)
            hit = got.get(sf.stash_norm(spelling)) or next(iter(got.values()), "")
            ids[label] = hit
            if hit:
                print("  PASS %s → file id %s" % (label, hit))
            else:
                bad += 1
                print("  FAIL %s 没认出来：%s" % (label, spelling))
        if len({v for v in ids.values() if v}) > 1:
            bad += 1
            print("  FAIL 同一文件认成了不同 id：%r" % ids)

        # 真不存在的文件：报错要能自证
        ghost = posix.replace("/" + name, "/" + "GHOST-" + name)
        got = sf.scan_and_find_many(ctx, [ghost], timeout=12)
        msg = sf.missing_report(ctx, [ghost])
        print("  缺文件时的话：%s" % msg)
        if got:
            bad += 1
            print("  FAIL 不存在的文件被认成了 %r" % got)
        elif ghost in msg and name in msg:
            print("  PASS 报错带上了路径与目录实况")
        else:
            bad += 1
            print("  FAIL 报错没带路径或目录实况")

        # 大小写：Windows 上必须能认回来（normcase），Linux 上文件名本身不同，
        # 只要求不崩、不强认
        upper = posix.replace(name, name.upper())
        got = sf.scan_and_find_many(ctx, [upper], timeout=20)
        hit = bool(got)
        expect = (os.sep == "\\")
        if hit == expect:
            print("  %s 大小写变体：%s" % ("PASS" if hit else "PASS", "认回" if hit else "不认（符合 Linux）"))
        else:
            bad += 1
            print("  FAIL 大小写变体认领结果异常：hit=%r expect=%r" % (hit, expect))
    finally:
        if args.keep:
            print("--keep：保留 %s" % folder)
        else:
            cleanup(ctx, local, folder)
            print("已清理测试文件与记录")

    print("\n%s" % ("全部通过" if not bad else "%d 项失败" % bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
