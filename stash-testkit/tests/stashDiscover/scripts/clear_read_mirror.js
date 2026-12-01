// 清掉浏览器侧的已读镜像（`SSD:dp:read.v1`），配合 reset_read_marks.py 造「未读」测试态
// 顺序：先跑本支（页面加载时服务端还有标记，不会触发回传）→ 再跑 reset_read_marks.py → 重载关注页
// 只删这一个键，不动其它偏好；已读判定缓存 _readCache 随下次加载重建。
// 跑法：python page_eval.py tests/stashDiscover/scripts/clear_read_mirror.js \
//         --path "/plugins/stashDiscover?view=follow" --settle 12
(async () => {
  const KEY = "SSD:dp:read.v1";
  let before = 0;
  try { before = Object.keys(JSON.parse(localStorage.getItem(KEY) || "{}").marks || {}).length; } catch (_) {}
  localStorage.removeItem(KEY);
  return { ok: localStorage.getItem(KEY) === null, marksBefore: before };
})()
