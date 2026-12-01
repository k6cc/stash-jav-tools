// 清插件数据缓存 —— 模拟「首次加载 / 旧版本升上来」的冷启动
// 跑法：python page_eval.py tests/stashDiscover/scripts/clear_plugin_cache.js \
//         --path "/plugins/stashDiscover" --settle 4
// 清的是：IndexedDB `ssdDiscoverCache` 全部 store + localStorage 里遗留的场景缓存键
// （`SSD:dp:<host>:<family>.v5/v6`、`binge.source.*`）。不动 prefs / 关注 / 已读等状态键。
// 跑完必须重新打开页面（同一条 page_eval 里 reload 会打断脚本），后续探针才能看到冷启动。
(async () => {
  const out = { lsRemoved: [], idb: null };
  Object.keys(localStorage).forEach(k => {
    if (/^SSD:dp:.*\.(v5|v6)$/.test(k) || /^binge\.source\./.test(k)) { localStorage.removeItem(k); out.lsRemoved.push(k); }
  });
  const dbs = await indexedDB.databases().catch(() => []);
  out.dbs = dbs.map(d => d.name);
  out.idb = await new Promise(res => {
    const req = indexedDB.open("ssdDiscoverCache");
    req.onerror = () => res("open-error");
    req.onsuccess = () => {
      const db = req.result;
      const stores = Array.from(db.objectStoreNames);
      if (!stores.length) { db.close(); return res("no-stores"); }
      const tx = db.transaction(stores, "readwrite");
      stores.forEach(s => tx.objectStore(s).clear());
      tx.oncomplete = () => { db.close(); res("cleared:" + stores.join(",")); };
      tx.onerror = () => { db.close(); res("tx-error"); };
    };
  });
  return out;
})()
