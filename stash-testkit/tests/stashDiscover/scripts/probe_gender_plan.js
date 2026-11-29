/**
 * probe_gender_plan.js —— 性别偏好的判定半边：D15 演员页豁免 / T8 入库剪枝。
 *
 * 用法（在哪跑决定验哪条）：
 *   # T8：发现页上下文（item 不带 _dp 也是过滤态，但发现页会走 _dp 分支）
 *   page_eval.py probe_gender_plan.js --path /plugins/stashDiscover --settle 10
 *   # D15：演员页上下文（该演员本身性别不在偏好里时，整个 tab 应豁免）
 *   page_eval.py probe_gender_plan.js --path /performers/8 --settle 14
 *
 * 做的事：从 `SSD:dp:<host>:linked.v1` 拿本地挂该源的女/男演员 → 在女演员名下翻页找
 * 「同场既有 FEMALE 又有 MALE」的场景 → 拉完整场景 → 对同一个场景算两次：
 *   ① 用当前页面上下文（受到页面类型影响）
 *   ② 强加 `_dp: true`（发现页条目，必须过滤）
 * 两个结果不同 = 豁免判据生效；只看一次看不出对错。
 *
 * 只读：不写库、不改偏好、不改缓存。会向源站发若干只读查询（最多 14 页 × 100）。
 * 判据口径：`perf.skippedGender` 是剪掉的位数（`perf.skipped` 不存在），演员计划在 `perf.plan`。
 */
(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const out = { where: location.pathname, pages: [] };
  const HOST = 'stashdb.org';           // 需要「同场有男有女」的数据，JAVStash 基本没有 MALE
  try {
    const boxes = await SSD.getStashBoxes();
    const box = (boxes || []).find(b => new RegExp(HOST.replace('.', '\\.'), 'i').test(b.endpoint || ''));
    if (!box) return { ...out, err: 'no box for ' + HOST };
    const ep = box.endpoint, key = box.api_key || box.apiKey || '';
    const call = async (q, v) => {
      const r = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'ApiKey': key },
        body: JSON.stringify({ query: q, variables: v }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    };

    const host = ep.split('/')[2];
    const raw = localStorage.getItem('SSD:dp:' + host + ':linked.v1');
    let obj = {}; try { obj = JSON.parse(raw); } catch (e) {}
    const linked = obj.list || obj.performers || obj.v || [];
    const femIds = linked.filter(p => String(p.gender || '').toUpperCase() === 'FEMALE').map(p => p.stashId);
    out.linked = linked.length; out.fem = femIds.length;
    if (!femIds.length) return { ...out, err: 'linked cache empty — 先打开一次发现页把 linked.v1 写出来' };

    // 找「本地 FEMALE + 任一 MALE」同场的场景；只扫 FEMALE 名下的（MALE 名下的不会进发现页）
    const Q = 'query($ids:[ID!],$p:Int){queryScenes(input:{performers:{value:$ids,modifier:INCLUDES},per_page:100,page:$p,sort:DATE,direction:DESC}){scenes{id code release_date performers{performer{name gender}}}}}';
    let target = null;
    for (let p = 1; p <= 14 && !target; p++) {
      const j = await call(Q, { ids: femIds, p });
      const scenes = ((j.data || {}).queryScenes || {}).scenes || [];
      out.pages.push(p + ':' + scenes.length);
      for (const s of scenes) {
        const g = (s.performers || []).map(x => x.performer.gender);
        if (g.includes('MALE') && g.includes('FEMALE')) { target = s; break; }
      }
      if (!scenes.length) break;
      await sleep(300);
    }
    if (!target) return { ...out, err: 'no mixed scene found（说明该源没有男女同场数据，T8 无从触发）' };
    out.target = {
      id: target.id, code: target.code, date: target.release_date,
      who: target.performers.map(x => x.performer.name + '/' + x.performer.gender),
    };

    const j2 = await call('query($id:ID!){findScene(id:$id){' + SSD.BOX_SCENE_FIELDS + '}}', { id: target.id });
    const sc = ((j2.data || {}).findScene) || null;
    if (!sc) return { ...out, err: 'detail empty' };

    const pick = (plan) => plan && plan.perf ? {
      genderFilterOn: plan.perf.genderFilterOn,
      skippedGender: plan.perf.skippedGender,
      planLen: (plan.perf.plan || []).length,
      linked: plan.perf.linked,
      create: plan.perf.create,
    } : null;

    out.asCurrentPage = pick(await SSD.planSceneImport({ endpoint: ep, scene: sc }, sc));
    out.asDiscoverItem = pick(await SSD.planSceneImport({ endpoint: ep, scene: sc, _dp: true }, sc));
    out.genderFilter = SSD.dpGenderFilter();

    const a = out.asCurrentPage, b = out.asDiscoverItem;
    out.ok = !!(a && b && a.genderFilterOn === false && b.genderFilterOn === true &&
                a.skippedGender === 0 && b.skippedGender > 0);
    out.note = out.ok
      ? '两态相反：当前页豁免、发现页条目剪枝 —— D15 与 T8 同时成立'
      : '两态未呈现预期差异：确认当前页是否为「性别不在偏好里的演员页」';
    return out;
  } catch (e) {
    return { ...out, err: String((e && e.message) || e) };
  }
})()
