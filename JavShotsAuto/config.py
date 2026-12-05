# JavShotsAuto 常量与解析工具
# 设置项在 JavShotsAuto.yml，运行时从 Stash 读取；这里只放默认值与静态表

import re

PLUGIN_ID = "JavShotsAuto"

# ============================================================
# 默认值（yml 里的 default 与之保持一致；代码侧兜底）
# ============================================================
DEFAULTS = {
    "maxImages": 20,
    "enumerationFallback": False,
    "folderName": "extrafanart",
    "overwriteExisting": False,
    "createGallery": True,
    "createGroups": True,
    "writePoster": True,
    "ffmpegPath": "",
    "proxy": "",
    "batchSize": 200,
    "progressEvery": 20,
    "scanThumbnails": True,
    "retryFailed": False,
}

# ============================================================
# 番号与图片
# ============================================================
# 首版只吃标准 AAA-999（2–10 个字母 + 2–6 位数字）
CODE_RE = re.compile(r"^([A-Za-z]{2,10})-(\d{2,6})$")
# r18.dev 详情页里的 content id
R18_ID_RE = re.compile(r"r18\.dev/videos/vod/movies/detail/-/id=([A-Za-z0-9]+)")
# r18 gallery 条目：<host>/<dir>/<cid>(jp)?-<n>.jpg
SHOT_RE = re.compile(r"^(.*/)(.+?)(?:jp)?-(\d+)\.jpg(\?.*)?$", re.IGNORECASE)

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

# 多碟/版本后缀，与 sceneGallerySync 同源（图库标题要跟它算得一样）
MULTIPART_RE = re.compile(r"[-_](?:(?:cd|disc|part|pt)\d+|[a-z])$", re.IGNORECASE)

# 标题后缀剥离模式，与 sceneGallerySync 的 title_suffix_patterns 默认值同源
TITLE_SUFFIX_PATTERNS = [
    r"CD\d+",
    r"Disc\d+",
    r"Part\d+",
    r"Pt\d+",
    r"[a-zA-Z]",
    r"\d+K",
    r"无码|无插件|破解|中文字幕|字幕|高清|超清",
]

# ============================================================
# 网络
# ============================================================
R18_JSON_BASE = "https://r18.dev/videos/vod/movies/detail/-/combined"
DMM_GALLERY_BASE = "https://awsimgsrc.dmm.com/dig/digital/video"
# awsimgsrc 的 ps/pl 才是大图：ps 实测 1032×1468（竖版），pl 2184×1468（横版双面）
#   dig/digital/video/<cid>/<cid>ps.jpg  —— 商业作品
#   dig/mono/movie/<cid>/<cid>ps.jpg     —— 旧片/素人（pics 那条路径多一层 adult）
AWS_BASE = "https://awsimgsrc.dmm.com/dig"
AWS_NAMESPACES = ("digital/video", "mono/movie")
DMM_REFERER = "https://www.dmm.co.jp/"
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

# 占位图判定：DMM 缺图时返回 90×122 的占位（实测 2732 字节），真图 60KB+
MIN_SHOT_W = 300
MIN_SHOT_H = 200
MIN_SHOT_BYTES = 20 * 1024
MAX_SHOT_BYTES = 12 * 1024 * 1024

# 封面（jacket）：pics 的 pl 是 800×538 横版双封面（右半才是正面），ps 是 147×200 小图；
# awsimgsrc 的 ps 是 1032×1468 大竖版、pl 是 2184×1468 横版双封面 —— 优先拿 awsimgsrc
POSTER_NAME_SUFFIX = "-poster.jpg"
FANART_NAME_SUFFIX = "-fanart.jpg"   # 横版封面，与旧刮削器同名
POSTER_LANDSCAPE_RATIO = 1.2   # 宽/高 超过这个值就当横版双封面，裁右半
BIG_POSTER_W = 600             # 竖版宽 ≥ 这个值才算「大封面」，直接用，不再找裁切
# 横版双封面里正封占的宽度：竖版 ps 就是 1032×1468，横版 pl 是 2184×1468
# （= 1032 正封 + 120 中脊 + 1032 封底）。按这个比例从右边缘裁，才能把中脊剥掉。
# 直接对半切会多带 60px 书脊，比例也从 0.703 变成 0.744。
PORTRAIT_RATIO_W = 1032
PORTRAIT_RATIO_H = 1468
BIG_FANART_W = 1600            # 横版宽 ≥ 这个值才算「大横版」（awsimgsrc 2184，老 pics 只有 800）
MIN_POSTER_W = 140             # ps 小图也有 147×200，低于这个尺寸当占位图
MIN_POSTER_BYTES = 5 * 1024
# 同一个场景连续失败这么多次就不再自动重试（目录不可写、图被去重凑不齐索引这类是死循环源头）
MAX_TRIES = 3
# 单张图超时：DMM 正常 1 秒内出图
IMAGE_TIMEOUT = 20
JSON_TIMEOUT = 15
# r18.dev 有速率限制（实测连续 7 次就 429），两次 JSON 请求之间至少隔这么久
JSON_MIN_GAP = 1.5

# 扫描等待：metadataScan 是异步入队，库扫描在跑时要排队
SCAN_TIMEOUT = 120
SCAN_POLL_INTERVAL = 2

# 队列空了之后 worker 再等这么久复查一次：把一波钩子合成一条日志，
# 也顺手堵掉「老 worker 刚要退出、新钩子刚好入队」的漏处理窗口。
# 取 10 秒是给低功耗设备 / 入库时其它队列排队留余量。
DRAIN_GRACE_SECONDS = 10


# ============================================================
# 设置解析
# ============================================================
def get_bool(settings, key):
    v = (settings or {}).get(key)
    if v is None:
        return DEFAULTS[key]
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in ("1", "true", "yes", "on")


def get_int(settings, key, lo, hi):
    raw = (settings or {}).get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return DEFAULTS[key]
    try:
        v = int(float(raw))
    except (TypeError, ValueError):
        return DEFAULTS[key]
    if v < 0:
        return DEFAULTS[key]
    return max(lo, min(hi, v))


def get_str(settings, key):
    raw = (settings or {}).get(key)
    if raw is None:
        return DEFAULTS[key]
    v = str(raw).strip()
    return v if v else DEFAULTS[key]


def title_suffix_regexes():
    """与 sceneGallerySync 一致：模式前加 \\s+、后加 $"""
    return [r"\s+" + p + r"$" for p in TITLE_SUFFIX_PATTERNS]


def get_image_extensions():
    return set(IMAGE_EXTENSIONS)
