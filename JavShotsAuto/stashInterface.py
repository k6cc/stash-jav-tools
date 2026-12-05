# Stash GraphQL 封装：只保留本插件用到的查询/变更

import json
import os
import sys
import time

try:
    import requests
    _HAS_REQUESTS = True
except ImportError:  # Stash 官方容器自带 requests；没有就退回 urllib
    _HAS_REQUESTS = False
    import urllib.request

import log


SCENE_FIELDS = """
  id title code details urls date rating100
  custom_fields
  files { path }
  galleries { id }
  groups { scene_index group { id name } }
  performers { id }
  studio { id }
  tags { id }
"""


class StashInterface:

    def __init__(self, fragment):
        self._fragment = fragment
        self._server = fragment["server_connection"]
        self._mode = fragment["args"].get("mode", "normal")

        hook_ctx = fragment["args"].get("hookContext") or {}
        self._scene_id = hook_ctx.get("id") or fragment["args"].get("scene_id")
        self._hook_type = hook_ctx.get("type", "")

        self._scheme = self._server["Scheme"]
        self._host = self._server["Host"]
        self._port = str(self._server["Port"])
        self._api_key = self._server.get("ApiKey")
        self._session_cookie = None
        if self._server.get("SessionCookie"):
            self._session_cookie = {"session": self._server["SessionCookie"]["Value"]}
        if self._host in ("0.0.0.0", "::"):
            self._host = "localhost"

        self._url = "%s://%s:%s/graphql" % (self._scheme, self._host, self._port)
        self._headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self._api_key:
            self._headers["ApiKey"] = self._api_key

        self._plugins = None

    # ============================================================
    # 上下文
    # ============================================================
    def get_mode(self):
        return self._mode

    def get_scene_id(self):
        return self._scene_id

    def get_arg(self, name, default=""):
        """读任务/钩子传进来的自定义参数（args 里的键）"""
        return (self._fragment.get("args") or {}).get(name, default)

    def get_hook_type(self):
        return self._hook_type

    def server_connection(self):
        return self._server

    def exit_plugin(self, msg="OK"):
        print(json.dumps({"output": msg, "error": None}), flush=True)
        sys.exit(0)

    # ============================================================
    # 传输
    # ============================================================
    def gql(self, query, variables=None, max_retries=3):
        payload = {"query": query}
        if variables:
            payload["variables"] = variables

        last_err = None
        for attempt in range(max_retries):
            try:
                data = self.__post(payload)
                if "errors" in data:
                    # GraphQL 层的拒绝（字段不存在 / 外键回滚）不做重试
                    log.LogDebug("GraphQL errors: %s" % json.dumps(data["errors"])[:800])
                    return data.get("data") or {}
                return data.get("data") or {}
            except Exception as e:  # 网络/超时/连接被重置
                last_err = e
                if attempt < max_retries - 1:
                    time.sleep(2 ** (attempt + 1))
        log.LogWarning("GraphQL request failed: %r" % (last_err,))
        return {}

    def __post(self, payload):
        if _HAS_REQUESTS:
            r = requests.post(self._url, json=payload, headers=self._headers,
                              cookies=self._session_cookie, timeout=60)
            return r.json()
        req = urllib.request.Request(
            self._url, data=json.dumps(payload).encode("utf-8"),
            headers=self._headers, method="POST")
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))

    # ============================================================
    # 场景
    # ============================================================
    def find_scene(self, scene_id):
        q = "query($id:ID!){findScene(id:$id){%s}}" % SCENE_FIELDS
        return self.gql(q, {"id": str(scene_id)}).get("findScene")

    def scenes_without_gallery(self, per_page=500):
        """返回 [(scene_id, first_file_path)]；Stash 各版本没有稳定的 has_gallery 过滤器，
        统一客户端过滤。"""
        q = """query($f:FindFilterType){findScenes(filter:$f){count scenes{
          id files{path} galleries{id}}}}"""
        out = []
        page = 1
        while True:
            data = self.gql(q, {"f": {"per_page": per_page, "page": page, "sort": "path"}})
            found = data.get("findScenes") or {}
            scenes = found.get("scenes") or []
            if not scenes:
                break
            for s in scenes:
                if s.get("galleries"):
                    continue
                files = s.get("files") or []
                if not files or not files[0].get("path"):
                    continue
                out.append((str(s["id"]), files[0]["path"]))
            if len(scenes) < per_page:
                break
            page += 1
        return out

    # ============================================================
    # 图库
    # ============================================================
    def find_galleries_by_title(self, title, modifier="EQUALS"):
        if not title:
            return []
        q = """query($f:GalleryFilterType){findGalleries(gallery_filter:$f,filter:{per_page:-1}){
          galleries{id title cover{id} scenes{id}}}}"""
        data = self.gql(q, {"f": {"title": {"value": title, "modifier": modifier}}})
        return (data.get("findGalleries") or {}).get("galleries") or []

    def find_galleries_by_code(self, code):
        if not code:
            return []
        q = """query($f:GalleryFilterType){findGalleries(gallery_filter:$f,filter:{per_page:-1}){
          galleries{id title code cover{id} scenes{id}}}}"""
        data = self.gql(q, {"f": {"code": {"value": code, "modifier": "EQUALS"}}})
        return (data.get("findGalleries") or {}).get("galleries") or []

    def find_gallery(self, gallery_id):
        # v0.32 的 Gallery 类型没有 images 字段（只有 image / image_count），查 images 会 422
        q = """query($id:ID!){findGallery(id:$id){id title cover{id} scenes{id} image_count}}"""
        return self.gql(q, {"id": str(gallery_id)}).get("findGallery")

    def gallery_create(self, data):
        q = "mutation($i:GalleryCreateInput!){galleryCreate(input:$i){id}}"
        return (self.gql(q, {"i": data}).get("galleryCreate") or {}).get("id")

    def gallery_add_images(self, gallery_id, image_ids):
        if not image_ids:
            return True
        q = "mutation($i:GalleryAddInput!){addGalleryImages(input:$i)}"
        return bool(self.gql(q, {"i": {"gallery_id": str(gallery_id),
                                       "image_ids": [str(i) for i in image_ids]}}))

    def gallery_set_scenes(self, gallery_id, scene_ids):
        q = "mutation($i:GalleryUpdateInput!){galleryUpdate(input:$i){id}}"
        return (self.gql(q, {"i": {"id": str(gallery_id),
                                   "scene_ids": [str(s) for s in scene_ids]}}).get("galleryUpdate") or {}).get("id")

    def gallery_set_cover(self, gallery_id, image_id):
        """封面图必须已经在这个图库里，否则返回 true 但不生效"""
        q = "mutation($i:GallerySetCoverInput!){setGalleryCover(input:$i)}"
        return bool(self.gql(q, {"i": {"gallery_id": str(gallery_id),
                                       "cover_image_id": str(image_id)}}))

    # ============================================================
    # 合集（v0.30 起 Movie 改名 Group；Scene.groups / SceneGroupInput）
    # ============================================================
    def find_groups_by_name(self, name):
        if not name:
            return []
        q = """query($f:GroupFilterType){findGroups(group_filter:$f,filter:{per_page:-1}){
          groups{id name custom_fields}}}"""
        data = self.gql(q, {"f": {"name": {"value": name, "modifier": "EQUALS"}}})
        return (data.get("findGroups") or {}).get("groups") or []

    def group_create(self, data):
        q = "mutation($i:GroupCreateInput!){groupCreate(input:$i){id name}}"
        return (self.gql(q, {"i": data}).get("groupCreate") or {}).get("id")

    def scene_set_groups(self, scene_id, group_ids):
        q = "mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}"
        return (self.gql(q, {"i": {"id": str(scene_id),
                                   "groups": [{"group_id": str(g)} for g in group_ids]}})
                .get("sceneUpdate") or {}).get("id")

    # ============================================================
    # 配置
    # ============================================================
    def ffmpeg_path(self):
        """Stash 自己配的 ffmpeg 路径；没配返回空串"""
        data = self.gql("{configuration{general{ffmpegPath}}}") or {}
        return str(((data.get("configuration") or {}).get("general") or {}).get("ffmpegPath") or "")

    def run_plugin_task(self, plugin_id, task_name, description, args_map=None):
        """让 Stash 跑一次本插件的任务（用来把一行文字写进 Stash 日志/任务记录）"""
        q = """mutation($id:ID!,$task:String,$desc:String,$args:Map){
          runPluginTask(plugin_id:$id,task_name:$task,description:$desc,args_map:$args)}"""
        return self.gql(q, {"id": plugin_id, "task": task_name,
                            "desc": description, "args": args_map or {}})

    # ============================================================
    # 图片
    # ============================================================
    def find_images_in_dir(self, dir_path):
        """返回 {小写正斜杠路径: image_id}，只收该目录下的直接文件"""
        q = """query($f:ImageFilterType){findImages(image_filter:$f,filter:{per_page:-1}){
          images{id visual_files{...on ImageFile{path}...on VideoFile{path}}}}}"""
        data = self.gql(q, {"f": {"path": {"value": dir_path, "modifier": "INCLUDES"}}})
        prefix = os.path.normpath(dir_path).replace("\\", "/").lower().rstrip("/") + "/"
        out = {}
        for img in ((data.get("findImages") or {}).get("images") or []):
            for vf in img.get("visual_files") or []:
                p = (vf or {}).get("path")
                if not p:
                    continue
                n = p.replace("\\", "/").lower()
                if n.startswith(prefix):
                    out[n] = img["id"]
        return out

    def metadata_scan(self, paths, thumbnails=True):
        """返回扫描任务 id（入队即返回，任务是异步的）"""
        q = """mutation($p:[String!]!,$t:Boolean!){metadataScan(input:{paths:$p,
          scanGenerateCovers:false, scanGeneratePreviews:false, scanGenerateSprites:false,
          scanGeneratePhashes:false, scanGenerateThumbnails:$t,
          scanGenerateImagePreviews:false, scanGenerateClipPreviews:false})}"""
        return str(self.gql(q, {"p": [str(p) for p in paths], "t": bool(thumbnails)})
                   .get("metadataScan") or "")

    def job_status(self, job_id):
        """任务队列里这个 id 的状态；任务已结束时返回空串"""
        q = "{jobQueue{id status}}"
        for job in self.gql(q).get("jobQueue") or []:
            if str(job.get("id")) == str(job_id):
                return str(job.get("status") or "")
        return ""

    # ============================================================
    # 插件
    # ============================================================
    def plugin_map(self):
        """{plugin_id: enabled}"""
        if self._plugins is None:
            q = "{plugins{id enabled}}"
            cfg = self.gql(q).get("plugins") or []
            self._plugins = {p["id"]: bool(p.get("enabled", True)) for p in cfg}
        return self._plugins

    def plugin_enabled(self, plugin_id):
        return bool(self.plugin_map().get(plugin_id))

    def plugin_settings(self, plugin_id):
        """configuration.plugins 是 PluginConfigMap（JSON）：{plugin_id: {setting: value}}"""
        q = "{configuration{plugins}}"
        cfg = self.gql(q).get("configuration") or {}
        cfg_map = cfg.get("plugins")
        if isinstance(cfg_map, str):
            try:
                cfg_map = json.loads(cfg_map or "{}")
            except ValueError:
                return {}
        return (cfg_map or {}).get(plugin_id) or {}
