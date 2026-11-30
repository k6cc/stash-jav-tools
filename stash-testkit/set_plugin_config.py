# -*- coding: utf-8 -*-
"""安全改插件配置：读出整份 map → 合并要改的键 → 整份回传 → 回读校验。

为什么需要它：`configurePlugin(plugin_id, input)` 是**整份替换**，不是字段合并。
只传一个键（例如 `{"pipeline":"whisparr"}`）会把该插件其余设置全部清空——
downloaderUrl / indexerApiKey / savePath 这种掉一次就得翻备份。这个坑在文档里
记过很多遍，靠人记不住，改配置一律走本脚本。

用法：
  python set_plugin_config.py SceneBackfill --dump                 # 只打印当前整份 map
  python set_plugin_config.py SceneBackfill pipeline=whisparr      # 改一个键，其余原样保留
  python set_plugin_config.py SceneBackfill pipeline=whisparr --dry-run
  python set_plugin_config.py SceneBackfill --unset pipeline       # 删掉这个键
  python set_plugin_config.py SceneBackfill a=1 b=2 --allow-drop   # 明确允许删键（默认禁止）

约定：
  - 值按字面量解析：true/false → 布尔，整数 → int，其余 → 字符串；`null` 视为空串
  - 默认**只要发现键数变少就拒绝写入**（--allow-drop 才放行），防止再犯整份替换的错
  - 写完回读 `configuration{plugins}` 逐键比对，不一致退出码 2
  - 退出码：0 成功（或 dry-run 打印差异）；2 参数/校验失败
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stash_client import Stash  # noqa: E402


def parse_value(raw):
    low = raw.strip().lower()
    if low in ("null", "none", "~"):
        return ""
    if low == "true":
        return True
    if low == "false":
        return False
    if raw.strip().lstrip("-").isdigit():
        return int(raw.strip())
    return raw


def read_plugins(s):
    data = s.call("query{ configuration { plugins } }")
    return dict((data.get("configuration") or {}).get("plugins") or {})


def write_plugin(s, plugin_id, values):
    return s.call("mutation($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}",
                  {"id": plugin_id, "input": values})


def main(argv):
    argv = argv[1:]
    if not argv:
        print(__doc__)
        return 2
    plugin_id = argv.pop(0)
    dump = "--dump" in argv
    dry = "--dry-run" in argv
    allow_drop = "--allow-drop" in argv
    patch, unset = {}, []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--dump", "--dry-run", "--allow-drop"):
            i += 1
            continue
        if a == "--unset":
            unset.append(argv[i + 1])
            i += 2
            continue
        if "=" not in a:
            print("[x] 看不懂的参数：%s（要 key=value 或 --unset key）" % a)
            return 2
        k, v = a.split("=", 1)
        patch[k.strip()] = parse_value(v)
        i += 1

    s = Stash()
    before_all = read_plugins(s)
    cur = dict(before_all.get(plugin_id) or {})
    if dump:
        print(json.dumps(cur, ensure_ascii=False, indent=2))
        if not patch and not unset:
            return 0

    new = dict(cur)
    new.update(patch)
    for k in unset:
        new.pop(k, None)

    changed = [(k, cur.get(k), new.get(k)) for k in sorted(set(cur) | set(new))
               if cur.get(k) != new.get(k)]
    lost = sorted(set(cur) - set(new) - set(unset))
    print("插件 %s：原来 %d 个键，提交 %d 个键" % (plugin_id, len(cur), len(new)))
    for k, old, nv in changed:
        print("  %s: %r -> %r" % (k, old, nv))
    if not changed:
        print("  （无变化）")
    if lost and not allow_drop:
        print("[x] 这次会删掉这些键：%s" % ", ".join(lost))
        print("    整份替换就是从这里开始丢配置的；确认要删就加 --allow-drop")
        return 2

    if dry:
        print("[dry-run] 未写入。")
        return 0

    write_plugin(s, plugin_id, new)

    after_all = read_plugins(s)
    got = dict(after_all.get(plugin_id) or {})
    if got != new:
        print("[x] 回读不一致，可能被 Stash 拒绝或类型不符：")
        print("    想要：" + json.dumps(new, ensure_ascii=False))
        print("    实际：" + json.dumps(got, ensure_ascii=False))
        return 2
    others = set(before_all) - {plugin_id}
    print("[ok] 已写入并回读一致（%d 个键）；其余 %d 个插件的配置未变" % (len(got), len(others)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
