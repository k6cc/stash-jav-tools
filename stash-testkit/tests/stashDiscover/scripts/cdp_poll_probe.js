// 角标轮询（镜像路径）实测探针：起一轮 pollFollowed(true)，把过程记到 window.__pollProbe，
// 由外部轮询读取（cdp.py 的 eval 不 await promise）。
// 用法：cdp.py eval --file <this>  然后 cdp.py eval "window.__pollProbe"
(async function () {
  var calls = [];
  var of = window.fetch;
  window.fetch = function (u, o) {
    try {
      var b = o && o.body ? String(o.body) : "";
      var m = b.match(/"mode":"([a-z_]+)"/g);
      if (m) calls.push({ modes: m.map(function (x) { return x.split(':')[1].replace(/"/g, ''); }), bytes: b.length });
    } catch (e) {}
    return of.apply(this, arguments);
  };
  var before = {
    prefs: localStorage.getItem('SSD:dp:prefs'),
    unread: localStorage.getItem('SSD:dp:unread.v1'),
  };
  window.__pollProbe = { state: 'running', startedAt: Date.now() };
  var t0 = Date.now();
  var out = { state: 'done', ms: 0, calls: calls, unreadBefore: before.unread, prefs: before.prefs };
  try {
    out.returned = await SSD.pollFollowed(true);
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  out.ms = Date.now() - t0;
  window.fetch = of;
  var st = {};
  try { st = JSON.parse(localStorage.getItem('SSD:dp:poll.v1') || '{}'); } catch (e) {}
  out.unreadAfter = localStorage.getItem('SSD:dp:unread.v1');
  out.syncRev = st.syncRev;
  out.syncHost = st.syncHost;
  out.legacyWatermark = st.watermark;
  out.legacyScenes = (st.scenes || []).length;
  window.__pollProbe = out;
})()
