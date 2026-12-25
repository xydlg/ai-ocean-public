import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSnapshot } from '../src/observation/normalize-snapshot.mjs';

const accountId = '8'.repeat(19); // 合成的长 ID，用于检查数字字符串精度。
const options = { accountId, timeZone: 'Asia/Taipei', observedAt: '2026-11-29T09:30:00.000Z' };
const adMetrics = { spend: 0.29, shows: 5, clicks: 2, paid: 1 };
const material = { id: '940', name: '同一视频', enabled: false, status: '未投放', ...adMetrics };
const unit = {
  id: '10', projectId: '1', name: '单元', enabled: true, status: '未投放', projectBudget: '1,000 按日预算',
  projectBid: '12.30 oCPM', unitBudget: '-', unitBid: '- oCPM', ...adMetrics,
  material: { kind: 'table', totalCount: 1, rows: [material], allRows: [material], readAt: options.observedAt },
};
function legacy(...units) {
  return { edition: '旧版', accountId, date: '2026-11-29', updated: '11-29 17:28更新', listReadAt: options.observedAt,
    units, totalCount: units.length, accountSpend: 600, summary: {spend: 4.5, shows: 55, clicks: 10, paid: 3} };
}
const project = { id: '7', name: '项目', status: null, switchOn: null, budget: '不限', bid: 100,
  spend: 101.5, impr: 1000, clicks: 0, pay: 0, materialCount: 8, materials: [
    {id: null, name: '直播间画面', spend: 100.5, impr: 70, clicks: 0, pay: 0, switchOn: false},
  ] };
function smart(...projects) {
  return { accountId, day: '2026-11-29', updated: null, projects };
}
const normalizeLegacy = raw => normalizeSnapshot(raw, { ...options, edition: 'legacy' });
const normalizeSmart = raw => normalizeSnapshot(raw, { ...options, edition: 'zhiqing' });

test('旧版保留范围、展示状态与设置归属；同素材跨单元各自记账，金额精确到分', () => {
  const result = normalizeLegacy(legacy(unit, { ...unit, id: '11' }));
  assert.deepEqual(result.coverage, {type: 'minimum_spend', entityType: 'unit', minSpendFen: 10});
  assert.equal(result.accountSpendFen, 60000);
  assert.equal(result.filteredSummary.spendFen, 450);
  assert.deepEqual([result.platformUpdatedAt, result.listReadAt, result.observedAt],
    ['11-29 17:28更新', options.observedAt, options.observedAt]);
  assert.equal(result.entities[0].enabled, true);
  assert.equal(result.entities[0].status, '未投放');
  assert.equal(result.entities[0].settings[1].bidRaw, '- oCPM');
  assert.equal(result.entities[0].settings[0].ownerId, '1');
  assert.deepEqual(result.entities.map(({ id, materials }) =>
    [id, materials.coverage, materials.rows[0].id, materials.rows[0].metrics.spendFen]),
  [['10', 'all', '940', 29], ['11', 'all', '940', 29]]);
});

test('智擎只提供入选素材；固定直播行可有指标，无户级总数、公开开关或平台时间时保留缺失', () => {
  const result = normalizeSmart(smart(project));
  const [entity] = result.entities;
  assert.equal(result.accountSpendFen, null);
  assert.equal(result.filteredSummary, null);
  assert.equal(result.platformUpdatedAt, null);
  assert.equal(result.listReadAt, null);
  assert.deepEqual(entity.metrics, { spendFen: 10150, impressions: 1000, clicks: 0, paidCount: 0 });
  assert.deepEqual(entity.settings, [{ownerType: 'project', ownerId: '7', budgetRaw: '不限', bidRaw: 100}]);
  assert.equal(entity.enabled, null);
  assert.deepEqual(entity.materials, { coverage: 'selected', totalCount: 8, observedAt: null, rows: [
    { id: null, name: '直播间画面', status: null, enabled: false,
      metrics: { spendFen: 10050, impressions: 70, clicks: 0, paidCount: 0 } },
  ]});
});

test('素材金额精确到分，在大额边界保留安全整数分并拒绝舍入', () => {
  const normalizeSpend = spend => normalizeSmart(smart({
    ...project, materials: [{...project.materials[0], spend}],
  })).entities[0].materials.rows[0].metrics.spendFen;
  for (const [spend, fen] of [[-0,0], [0.29,29], [999999999999.99,99999999999999],
    [1000000000000.01,100000000000001], [90071992547409.9,9007199254740990]]) {
    assert.equal(normalizeSpend(spend),fen);
  }
  for (const invalid of [0.30000000000000004, Number.MIN_VALUE, -0.01, 1000000000000.001, 90071992547409.92]) {
    assert.throws(() => normalizeSpend(invalid), TypeError);
  }
});

test('仅直播间形式、显式空表和未显示全量的表有不同含义；缺数与零保留', () => {
  const empty = { kind: 'empty', totalCount: 0, rows: [] };
  const direct = { kind: 'live', totalCount: null, rows: [] };
  const filtered = { kind: 'table', totalCount: 30, rows: [] };
  const result = normalizeLegacy(legacy(...[empty, direct, filtered].map((m,i) =>
    ({...unit, id: String(i), paid: null, clicks: 0, material: m}))));
  assert.deepEqual(result.entities.map(x => [x.materials.coverage,x.materials.totalCount]),
    [['empty',0],['live_only',null],['selected',30]]);
  assert.equal(result.entities[0].metrics.paidCount, null);
  assert.equal(result.entities[0].metrics.clicks, 0);
  assert.equal(normalizeSmart(smart({...project, materials: [], materialCount: 0})).entities[0].materials.coverage,'empty');
});

test('错户、错层、跨归属、无 ID、重复及范围矛盾均拒绝', () => {
  for (const raw of [
    {...legacy(unit), accountId: '11'}, {...legacy(unit), accountId: 11}, {...legacy(unit), projects: []},
    legacy({...unit, id: 2}), legacy({...unit, projectId: null}), legacy(unit,unit),
    legacy({...unit, accountId: '11'}), legacy({...unit, material: {...unit.material, allRows: [{...material, unitId:'88'}]}}),
    legacy({...unit, material: {...unit.material, allRows: []}}),
    legacy({...unit, material: {kind:'table', totalCount:2, rows:[material,material]}}),
    legacy({...unit, material:{kind:'table', totalCount:1, rows:[{...material,id:null}]}}),
    legacy({...unit, spend:0}), legacy({...unit, spend:3.123}), {...legacy(unit), date:'2026-02-30'},
  ]) assert.throws(() => normalizeLegacy(raw));
  assert.throws(() => normalizeLegacy(smart(project)));
  assert.throws(() => normalizeSmart(legacy(unit)));
  assert.throws(() => normalizeSmart(smart({...project,switchOn:'false'})));
});

test('跨页更新时间全部保留，区分汇总相符、冲突、缺失及版本不提供汇总', () => {
  const raw = { ...legacy(unit), summary: adMetrics, listUpdates: ['11-29 17:28更新', '11-29 17:29更新'] };
  const result = normalizeLegacy(raw);
  assert.deepEqual(result.platformUpdates, raw.listUpdates);
  assert.equal(result.listReconciliation, 'matched');
  assert.equal(normalizeLegacy({ ...raw, summary: { ...adMetrics, paid: 0 } }).listReconciliation, 'mismatch');
  assert.equal(normalizeLegacy({ ...raw, summary: { ...adMetrics, paid: null } }).listReconciliation, 'incomplete');
  assert.equal(normalizeSmart(smart(project)).listReconciliation, 'unavailable');
});

test('同一单元的入选与全量素材须归属一致、四项指标一致，全量按素材表自身汇总核对', () => {
  const base = { ...unit.material, summary: adMetrics };
  const accept = m => normalizeLegacy(legacy({ ...unit, material: m }));
  assert.doesNotThrow(() => accept(base));
  assert.throws(() => accept({ ...base, rows: [{ ...material, accountId:'8' }] }), /归属/);
  assert.throws(() => accept({ ...base, rows: [{ ...material, spend:10 }] }), /全量明细/);
  assert.throws(() => accept({ ...base, summary: { ...adMetrics, shows:4 } }), /素材表汇总/);
});

test('旧版单元与智擎项目保留本次漏斗九项的口径、零值、缺值及已知列范围', () => {
  const values = {'进房率':1.1,'直播间曝光人数':20,'进入直播间人数':22,'付款成交人数':0,
    '商品曝光人数':null,'点击支付率':null,'其他业务字段':123};
  const columns = {
    available:['进入直播间人数','直播间曝光人数','付款成交人数','其他业务字段'],
    missing:['进房率','点击支付率','商品曝光人数'], added:['进入直播间人数'], derivable:['进房率'],
  };
  for (const result of [
    normalizeSmart({...smart({...project,funnel:values}),funnelColumns:columns}),
    normalizeLegacy({...legacy({...unit,funnel:values}),funnelColumns:columns}),
  ]) {
    assert.equal(result.schemaVersion,2);
    assert.equal(result.funnelRecorded,true);
    assert.deepEqual(result.funnelColumns.available,['直播间曝光人数','进入直播间人数','付款成交人数']);
    assert.deepEqual(result.funnelColumns.derivable,['进房率']);
    assert.deepEqual(result.entities[0].funnel,{'直播间曝光人数':20,'进入直播间人数':22,
      '商品曝光人数':null,'付款成交人数':0,'进房率':1.1,'点击支付率':null});
    assert.ok(!Object.hasOwn(result.entities[0].materials.rows[0], 'funnel'));
  }
  const unchecked = normalizeSmart(smart(project));
  assert.ok(!Object.hasOwn(unchecked,'funnelColumns') && !Object.hasOwn(unchecked,'funnelRecorded'));
  assert.ok(!Object.hasOwn(unchecked.entities[0],'funnel'));
  const checkedEmpty = normalizeSmart({...smart(),funnelColumns:{available:[],missing:['进房率']}});
  assert.equal(checkedEmpty.funnelRecorded,true);
  assert.deepEqual(checkedEmpty.funnelColumns,{available:[],missing:['进房率']});
});

test('漏斗拒绝非整数人数、无效比率与矛盾的列范围', () => {
  for (const funnel of [{'进入直播间人数':1.2},{'付款成交人数':-1},{'点击支付率':NaN},{'进房率':'20%'}]) {
    assert.throws(() => normalizeSmart(smart({...project,funnel})));
  }
  for (const funnelColumns of [{available:'进房率'}, {available:['进房率'],missing:['进房率']},
    {available:[],added:['进房率']},{missing:[],derivable:['进房率']}]) {
    assert.throws(() => normalizeSmart({...smart(project),funnelColumns}));
  }
});

test('智擎逐页时点随快照保存，混合、缺标签和漏页只保留历史数据', () => {
  const tag = '11-29 17:28更新', later = '11-29 17:29更新';
  const collect = (second, expectedPages = 2) => normalizeSmart({...smart({...project,projectPage:2}),
    updated:tag, stats:{projectPages:expectedPages}, pageUpdates:[{page:1,updated:tag},{page:2,updated:second}]});
  const single = collect(tag);
  assert.equal(single.platformUpdatedAt, tag);
  assert.deepEqual(single.platformUpdates,[tag]);
  for (const snap of [collect(later),collect(null), collect(tag,3)]) {
    assert.equal(snap.platformUpdatedAt,null);
    assert.equal(snap.pageUpdates.length,2);
    assert.equal(snap.entities.length,1);
  }
  assert.deepEqual(collect(later).platformUpdates,[tag,later]);
  assert.throws(() => normalizeSmart({...smart(project),pageUpdates:[{page:2,updated:tag}]}), /分页/);
  const historic = normalizeSmart({...smart(project), updated:tag});
  assert.equal(historic.platformUpdatedAt,tag);
  assert.ok(!Object.hasOwn(historic, 'pageUpdates'));
});
