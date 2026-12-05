# -*- coding: utf-8 -*-
"""把插件源码目录同步到 Stash 插件目录，重载并校验版本。

为什么需要它：改完插件每次都是「复制 → reloadPlugins → 查 version」三步，
漏一步就会出现「代码是新的、跑的还是旧副本」（同 id 旧目录优先加载）。
本脚本把三步固化，并在插件根目录下发现同 id 的第二份 yml 时直接报警。

用法：
  python deploy_plugin.py E:/Temp/stash-jav-tools/SceneBackfill
  python deploy_plugin.py <src> --dest E:/stashAPP/plugins/k6cc
  python deploy_plugin.py <src> --no-reload        # 只同步不重载
  python deploy_plugin.py <src> --in-place         # 覆盖文件，不删目录
  python deploy_plugin.py <src> --check            # 只比源与部署副本（逐文件 md5）

约定：
  - 插件 id 取 yml 文件名（Stash 认的是它）；目录名与 yml 名不一致时
    （如 `javstashAutofill+` 目录 + `javstashAutofillPlus.yml`）按目录里唯一的 yml 兜底
  - 部署目录沿用源码目录名，没有同名目录时才退回插件 id
  - 目标目录默认读 config.json 的 `plugin_dir`
  - 默认同步是「先删后拷」，源码里删掉的文件不会残留在部署目录
  - `--in-place` 保留目标目录本身、只覆盖文件：删目录会被 Stash 当成卸载，
    从插件源安装的插件会退化成「本地安装」，之后检查更新就找不到线上版本了
  - 退出码：0 版本校验通过；2 同步/重载/版本不符
"""
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stash_client import Stash, load_config  # noqa: E402


def read_version(yml):
    try:
        txt = yml.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    m = re.search(r"^version:\s*['\"]?([^'\"\s]+)", txt, re.M)
    return m.group(1) if m else None


def duplicate_ymls(plugins_root, plugin_id, keep_dir):
    """插件根目录下同 id 的其他 yml —— Stash 可能加载到旧副本。"""
    out = []
    for p in plugins_root.rglob(plugin_id + ".yml"):
        if keep_dir not in p.parents:
            out.append(p)
    return out


SKIP_PARTS = ("__pycache__", ".git")
SKIP_SUFFIX = (".pyc", ".snap")
SKIP_NAMES = ("manifest",)      # Stash 给「从插件源安装」的插件生成，不属于源码


def _walk_files(base):
    out = {}
    for p in base.rglob("*"):
        rel = p.relative_to(base)
        if any(x in SKIP_PARTS for x in rel.parts):
            continue
        if p.suffix in SKIP_SUFFIX or not p.is_file():
            continue
        if rel.name in SKIP_NAMES and len(rel.parts) == 1:
            continue
        out[str(rel).replace("\\", "/")] = p
    return out


def compare_dirs(src, dest):
    """逐文件比 md5：有没有「源码改了但部署副本还是旧的」。

    reloadPlugins 只认代码文件与 version，README / docs 这类文件不会因为
    重载就同步；改完它们必须再同步一次，否则部署副本会停在旧内容。
    """
    import hashlib

    def md5(p):
        h = hashlib.md5()
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()

    a = _walk_files(src)
    b = _walk_files(dest) if dest.is_dir() else {}
    diffs = []
    for rel in sorted(set(a) | set(b)):
        if rel not in b:
            diffs.append(f"仅源码有：{rel}")
        elif rel not in a:
            diffs.append(f"仅部署有：{rel}")
        elif md5(a[rel]) != md5(b[rel]):
            diffs.append(f"内容不同：{rel}")
    return diffs


def resolve_manifest(src):
    """返回 (插件 id, yml 路径)。

    插件 id 取 yml 文件名（Stash 就是这么认 id 的，runPluginOperation 的 plugin_id 也是它），
    目录名通常与之一致；`javstashAutofill+` 这种目录名带 `+`、yml 叫
    `javstashAutofillPlus.yml` 的例外，按目录里唯一的 yml 兜底。
    """
    direct = src / (src.name + ".yml")
    if direct.is_file():
        return src.name, direct
    candidates = [p for p in sorted(src.glob("*.yml")) if p.stem != "manifest"]
    if len(candidates) == 1:
        return candidates[0].stem, candidates[0]
    if not candidates:
        return src.name, None
    names = ", ".join(p.name for p in candidates)
    print(f"[x] 源码目录里有多个 yml，无法判断插件清单：{names}")
    return src.name, None


def main(argv):
    argv = argv[1:]
    if not argv:
        print(__doc__)
        return 1

    src = Path(argv.pop(0)).resolve()
    dest_root = None
    reload_ = True
    in_place = False
    timeout = 20.0
    if "--dest" in argv:
        i = argv.index("--dest")
        dest_root = Path(argv[i + 1]).resolve()
        del argv[i:i + 2]
    if "--no-reload" in argv:
        reload_ = False
    if "--in-place" in argv:
        argv.remove("--in-place")
        in_place = True
    check = "--check" in argv
    argv = [a for a in argv if a != "--check"]
    if "--timeout" in argv:
        i = argv.index("--timeout")
        timeout = float(argv[i + 1])

    plugin_id, yml = resolve_manifest(src)
    if yml is None:
        print(f"[x] 源码目录里没有可用的插件 yml：{src}")
        return 2
    if yml.stem != src.name:
        print(f"[i] 目录名与插件 id 不同：目录 {src.name} → yml {yml.name}（id={plugin_id}）")
    want = read_version(yml)
    if not want:
        print(f"[x] {yml.name} 里读不到 version")
        return 2

    if dest_root is None:
        dest_root = Path(load_config().get("plugin_dir") or "E:/stashAPP/plugins/k6cc")
    # 部署目录沿用源码目录名（本地副本就是这个名字）；没有时才退回插件 id
    dest = dest_root / src.name
    if not dest.is_dir():
        alt = dest_root / plugin_id
        if alt.is_dir():
            dest = alt

    if check:
        diffs = compare_dirs(src, dest)
        if not diffs:
            print(f"[ok] 源与部署副本一致（{src.name} v{want}）：{dest}")
            return 0
        print(f"[x] 源与部署副本不一致（{len(diffs)} 项）：{dest}")
        for d in diffs[:40]:
            print("    " + d)
        if len(diffs) > 40:
            print(f"    …… 其余 {len(diffs) - 40} 项")
        return 2

    dest_root.mkdir(parents=True, exist_ok=True)

    if dest.exists() and in_place:
        # Keep the folder: deleting it makes Stash treat a source-installed
        # plugin as a local copy, so "check for updates" stops matching it.
        for p in src.rglob("*"):
            rel = p.relative_to(src)
            if any(x in ("__pycache__", ".git") for x in rel.parts):
                continue
            if p.suffix in (".pyc", ".snap"):
                continue
            target = dest / rel
            if p.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(p, target)
    else:
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(src, dest, ignore=shutil.ignore_patterns(
            "__pycache__", "*.pyc", ".git", "*.snap"))
    print(f"[1/3] 已同步 {src} -> {dest}")

    dups = duplicate_ymls(dest_root.parent, plugin_id, dest)
    if dups:
        print("[!] 发现同 id 的其他副本（Stash 可能加载它）：")
        for p in dups:
            print("    " + str(p))

    if not reload_:
        print("[2/3] 跳过重载")
        return 0 if not dups else 2

    s = Stash()
    try:
        s.gql("mutation{ reloadPlugins }")
    except Exception as e:
        print(f"[!] reloadPlugins 失败（实例可能正在重启）：{e}")
    print("[2/3] 已请求 reloadPlugins")

    deadline = time.time() + timeout
    got = None
    while time.time() < deadline:
        try:
            data = s.gql("query{ plugins { id version } }")
            for p in (data.get("data") or {}).get("plugins") or []:
                if p.get("id") == plugin_id:
                    got = p.get("version")
                    break
            if got:
                break
        except Exception:
            pass
        time.sleep(0.5)

    if got != want:
        print(f"[3/3] [x] 版本不符：部署目标 {want}，实例返回 {got}")
        return 2
    print(f"[3/3] [ok] {plugin_id} v{got} 已生效")
    return 0 if not dups else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
