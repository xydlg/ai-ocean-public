import assert from 'node:assert/strict';
import test from 'node:test';
import {buildActionEvidence} from '../src/orgbravo/experience-actions.mjs';
import {buildOperatorEpisodes} from '../src/orgbravo/operator-episodes.mjs';
import {episodeLedger, episodeSession} from './orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-09T23:30:00+08:00');
const stamp = minutes => startedAt + minutes * minute;
const samples = (...minutes) => minutes.map(m => [m, 100 * m, m]);
const series = n => samples(...Array.from({length: n}, (_, i) => i + 1));
const episodes = (t, options) => buildOperatorEpisodes(episodeSession(t, options));
const windowOf = (episode, minutes) => episode.windows.find(w => w.minutes === minutes);
const statuses = episode => episode.windows.map(w => w.status);
const segment = (from, through) => ({from: stamp(from), through: stamp(through),
  spendFen: (through - from) * 100, orders: through - from});

test('按配对截止跨日核算五档增量，不混入未配对差额、操作期间变化或原始日志', t => {
  const ledger = episodeLedger(t);
  ledger.db.exec('PRAGMA query_only=ON');
  const data = ledger.read(), original = structuredClone(data);
  const [item] = buildOperatorEpisodes(data);
  assert.deepEqual(data, original);
  assert.match(item.id, /^[0-9a-f]{64}$/u);
  assert.deepEqual(item, {
    id: item.id, at: stamp(40), until: stamp(40) + 1000, stage: 'steady', primary: 10,
    quality: 'comparable', complete: true, corrected: false,
    changes: [{at: stamp(40), source: 'platform', edition: 'marketing', action: 'bid',
      previous: 38000, next: 36000, compound: false}],
    windows: [3, 5, 10, 20, 30].map(minutes => ({minutes, before: segment(39 - minutes, 39),
      after: segment(41, 41 + minutes), status: 'ready'})),
  });
  assert.deepEqual(buildOperatorEpisodes({...data, facts: data.facts.toReversed()}), [item]);
  assert.deepEqual(buildOperatorEpisodes(ledger.read()), [item]);
  assert.notEqual(episodes(t, {roomId: '787899'})[0].id, item.id);
  const legacy = buildActionEvidence({...data, complete: true});
  assert.deepEqual(legacy.map(row => row.minutes), [10, 20, 30]);
  for (const row of legacy) {
    const window = windowOf(item, row.minutes);
    for (const side of ['before', 'after']) {
      const {from, through, spendFen, orders} = window[side];
      assert.deepEqual(row[side], {durationMs: through - from, spendFen, orders});
    }
  }
});

test('同来源跨户保留每笔和同秒顺序，间隔九十秒、总跨度五分钟均含边界，按首笔前末笔后配对', t => {
  const event = seconds => ({at: stamp(40) + seconds * 1000});
  const entries = [0, 90, 180, 270, 300].map(event);
  const budget = {...event(180), changes: ['日预算: 500 -> 600']};
  const pause = {...event(180), changes: ['状态: 正常 -> 暂停']};
  const data = episodeSession(t, {samples: series(90), logs: [entries, [budget, pause]]});
  const [item, ...rest] = buildOperatorEpisodes(data);
  assert.equal(rest.length, 0);
  assert.equal(item.until, stamp(45) + 1000);
  assert.equal(item.changes.length, 7);
  assert.deepEqual(item.changes.map(c => c.action), data.source.events.map(c => c.action));
  assert.deepEqual(windowOf(item, 10), {minutes: 10, before: segment(29, 39), after: segment(46, 56), status: 'ready'});
  assert.deepEqual(statuses(item), Array(5).fill('ready'));
  const groups = episodes(t, {logs: [[...entries, ...[301, 391, 482].map(event)], []]});
  assert.deepEqual(groups.map(g => g.changes.length), [5, 2, 1]);
  assert.ok(groups.every(g => g.quality !== 'comparable'));
});

test('阶段按组合的首笔确定，跨阶段不拆组，三十和一百二十分钟起进入下一阶段', t => {
  const entries = [29, 30, 60, 120].map(m => ({at: stamp(m)}));
  const rows = episodes(t, {logs: [entries, []], endedMinutes: 165});
  assert.deepEqual(rows.map(item => [item.stage, item.changes.length]), [['opening', 2], ['steady', 1], ['late', 1]]);
  const [boundary] = episodes(t, {logs: [[{at: stamp(30)}], []]});
  assert.equal(boundary.stage, 'steady');
});

test('同编号同动作只计一次，同编号冲突不得信任，异户异场动作不能混入本场组合', t => {
  const input = episodeSession(t, {samples: series(90), logs: [[{}, {at: stamp(41), changes: ['日预算: 500 -> 600']}], []]});
  const {source} = input;
  const [a, b] = source.events;
  const build = extra => buildOperatorEpisodes({...input, source: {...source, ...extra}});
  const original = build({});
  assert.deepEqual(build({events: [b, a, b]}), original);
  assert.deepEqual(build({events: [a, {...b, id: a.id}, a]}), []);
  for (const patch of [{accountId: '111'}, {roomId: '222'}, {at: stamp(-1)}, {until: stamp(110)}]) {
    const [row] = build({events: [a, {...b, ...patch}]});
    assert.equal(row.changes.length, 1);
    assert.equal(row.complete, false);
    assert.deepEqual(statuses(row), Array(5).fill('uncertain'));
  }
  for (const patch of [{complete: false}, {interference: [{at: stamp(10), until: stamp(11), requestHash: '无效'}]}]) {
    const [row] = build(patch);
    assert.deepEqual(row.changes, original[0].changes);
    assert.equal(row.quality, 'observed');
    assert.equal(row.complete, false);
  }
});

test('人工、托管与平台区分来源，回响去重，交错记录影响同期比较，迟回执仅供观察', t => {
  const controls = [{at: stamp(40.5), source: 'manual', delay: 1400}, {at: stamp(41.5), source: 'managed', delay: 1000}];
  const mixed = episodes(t, {logs: [[], [{}, {at: stamp(41)}]], samples: series(90), controls});
  assert.deepEqual(mixed.map(g => g.changes.map(c => c.source)), [['platform', 'platform'], ['manual'], ['managed']]);
  assert.ok(mixed.every(g => g.quality === 'observed' && g.windows.every(w => w.status === 'interference')));
  for (const source of ['manual', 'managed']) {
    const [row] = episodes(t, {logs: [[{operator: 'API'}], []], controls: [{at: stamp(40), source, delay: 1500}]});
    assert.deepEqual(row.changes.map(c => c.source), [source]);
    assert.equal(row.until, stamp(40) + 1501);
    assert.equal(row.quality, 'comparable');
  }
  const [late] = episodes(t, {samples: series(90), logs: [[], []],
    controls: [{at: stamp(40), source: 'manual', delay: 3 * minute}]});
  assert.deepEqual(statuses(late), Array(5).fill('uncertain'));
  assert.equal(late.quality, 'observed');
});

test('可核实的出价与增幅联改按整组比较，底价未明只观察，营销项目独立比较，单独调幅按实际百分点记录', t => {
  const linked = amount => ({objectType: '项目', objectId: '92', title: '修改定向调控任务: 93(31以上)',
    changes: ['修改 出价: 414.00 -> ' + amount, '修改 出价增幅: 15% -> 5%']});
  const [compound] = episodes(t, {logs: [[linked('378.00')], []]});
  assert.deepEqual(compound.changes, [{at: stamp(40), source: 'platform', edition: 'task', action: 'bid',
    previous: 41400, next: 37800, compound: true, rateBefore: 15, rateAfter: 5}]);
  assert.equal(compound.quality, 'comparable');
  assert.deepEqual(statuses(compound), Array(5).fill('ready'));
  const [unknown] = episodes(t, {logs: [[linked('378.01')], []]});
  assert.equal(unknown.quality, 'observed');
  assert.deepEqual(statuses(unknown), Array(5).fill('uncertain'));
  const [project] = episodes(t, {logs: [[{objectType: '项目', objectId: '90'}], []]});
  assert.equal(project.changes[0].edition, 'marketingProject');
  assert.equal(project.quality, 'comparable');
  assert.deepEqual(statuses(project), Array(5).fill('ready'));
  const [rate] = episodes(t, {logs: [[{objectType: '定向溢价任务', objectId: '93', changes: ['增幅: 75% -> 5%']}], []]});
  assert.deepEqual(rate.changes, [{at: stamp(40), source: 'platform', edition: 'task', action: 'adjust',
    previous: 75, next: 5, compound: false}]);
});

test('优先选择完整长窗，短窗仅观察，缺侧与缺读数均不推算整场增量', t => {
  for (const [marks, primary, quality] of [
    [[9, 19, 34, 36, 39, 41, 44, 46, 61, 71], 20, 'comparable'],
    [[9, 34, 36, 39, 41, 44, 46, 71], 30, 'comparable'],
    [[34, 36, 39, 41, 44, 46], 5, 'observed'],
    [[36, 39, 41, 44], 3, 'observed'],
    [[29, 39], 10, 'incomplete'],
    [[41, 51], 10, 'incomplete'],
    [[], null, 'incomplete'],
  ]) {
    const [item] = episodes(t, {samples: samples(...marks)});
    assert.deepEqual([item.primary, item.quality], [primary, quality]);
    assert.ok(item.windows.every(w => w.status === (w.before && w.after ? 'ready' : 'missing')));
  }
});

test('提前下播只截取核实到终值的实际区间，缺采造成的短时长不冒充提前下播', t => {
  const [early] = episodes(t, {endedMinutes: 42.5, finalSpendFen: 4250, finalOrders: 43});
  assert.deepEqual([early.primary, early.quality], [10, 'observed']);
  for (const w of early.windows) {
    assert.equal(w.status, 'partial');
    assert.deepEqual(w.after, {from: stamp(41), through: stamp(42.5), spendFen: 150, orders: 2});
  }
  const [gap] = episodes(t, {endedMinutes: 50.5, finalSpendFen: 5050, finalOrders: 51});
  assert.deepEqual(statuses(gap), ['ready', 'ready', 'missing', 'partial', 'partial']);
  assert.equal(windowOf(gap, 10).after, null);
  const [empty] = episodes(t, {endedMinutes: 40.5});
  assert.ok(empty.windows.every(w => !w.after && w.status === 'missing'));
});

test('保留零单与单侧零耗，双侧均无消耗只供观察，不向外传递无依据的成本', t => {
  for (const [before, after, status] of [[100, 200, 'ready'], [0, 200, 'ready'], [100, 0, 'ready'], [0, 0, 'uncertain']]) {
    const [item] = episodes(t, {logs: [[{changes: ['状态: 正常 -> 暂停']}], []],
      samples: [[29, 2000, 8], [39, 2000 + before, 8], [41, 3000, 9], [51, 3000 + after, 9]]});
    const w = windowOf(item, 10);
    assert.deepEqual([w.before.spendFen, w.before.orders, w.after.spendFen, w.after.orders], [before, 0, after, 0]);
    assert.equal(w.status, status);
    assert.equal(item.quality, status === 'ready' ? 'comparable' : 'observed');
    assert.ok(!Object.hasOwn(w.after, 'costFen'));
  }
});

test('并行操作、重叠对照和未配对的暂停分别阻断受影响的窗口', t => {
  const pair = episodes(t, {samples: series(102), logs: [[{}], [{at: stamp(70)}]]});
  for (const item of pair) assert.deepEqual(statuses(item), ['ready', 'ready', 'ready', 'interference', 'interference']);
  const [system] = episodes(t, {logs: [[{}], [{at: stamp(55), operator: '系统'}]]});
  assert.deepEqual(statuses(system), ['ready', 'ready', 'ready', 'interference', 'interference']);
  const [paused] = episodes(t, {samples: [...samples(9, 19, 29, 34, 36, 39, 41, 44, 46, 51, 61, 71),
    [47, null, null, 'PAUSE'], [49, null, null, 'LIVING']]});
  assert.deepEqual(statuses(paused), ['ready', 'ready', 'interference', 'interference', 'interference']);
  assert.deepEqual([paused.primary, paused.quality], [5, 'observed']);
});

test('订正、回执不成熟或归属不完整时保留动作，不能借后续读数或串场补齐', t => {
  const ledger = episodeLedger(t, {wait: 14});
  assert.deepEqual(statuses(buildOperatorEpisodes(ledger.read())[0]), Array(5).fill('uncertain'));
  const input = ledger.settle(15, 21000, 210);
  const [ready] = buildOperatorEpisodes(input);
  assert.equal(ready.quality, 'comparable');
  const corrected = buildOperatorEpisodes(ledger.settle(16, 21000, 211))[0];
  assert.equal(corrected.corrected, true);
  assert.equal(corrected.id, ready.id);
  assert.deepEqual(statuses(corrected), Array(5).fill('corrected'));
  assert.equal(corrected.quality, 'observed');
  const {room, source, facts, at} = input;
  assert.deepEqual(buildOperatorEpisodes(ledger.read(room.accountIds.slice(1))), []);
  assert.deepEqual(buildOperatorEpisodes({...input, at: at - 1}), []);
  assert.deepEqual(buildOperatorEpisodes({...input, source: {...source, availableAt: at + 1}}), []);
  for (const patch of [{demo: true}, {identified: false}, {ordersAt: at + 1}, {source: 'local'}]) {
    assert.deepEqual(buildOperatorEpisodes({...input, room: {...room, ...patch}}), []);
  }
  for (const patch of [{binding: '其他'}, {startedAt: stamp(1)}, {roomId: '1234'}, {evidenceAt: at + 1}]) {
    const rows = facts.map(row => row.paired?.through === stamp(39) ? {...row, ...patch} : row);
    const [item] = buildOperatorEpisodes({...input, facts: rows});
    assert.ok(item.windows.every(w => !w.before && w.status === 'missing'));
  }
  ledger.db.exec('UPDATE td_knowledge_pairs SET seal = \'000\'');
  const damaged = ledger.read();
  assert.equal(damaged.facts, null);
  assert.equal(buildOperatorEpisodes(damaged)[0].quality, 'incomplete');
});

test('前置读数不得晚于首笔，跨越末笔的分户采样不得作为后段起点，超时采样不进入窗口', t => {
  const [late] = episodes(t, {samples: [[29, 2900, 29], [39, 3900, 39, 'LIVING', minute + 1], ...samples(41, 51)]});
  assert.equal(windowOf(late, 10).before, null);
  const [mixed] = episodes(t, {samples: [...samples(29, 39), [41, 4100, 41, 'LIVING', 10000, minute], [51, 5100, 51]]});
  assert.equal(windowOf(mixed, 10).after, null);
  const [edge] = episodes(t, {samples: samples(27, 39, 41, 53)});
  assert.equal(windowOf(edge, 10).status, 'ready');
  const [outside] = episodes(t, {samples: samples(26, 39, 41, 54)});
  assert.deepEqual(windowOf(outside, 10), {minutes: 10, status: 'missing', before: null, after: null});
});
