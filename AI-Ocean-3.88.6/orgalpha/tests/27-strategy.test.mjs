import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {validOperatorLessons} from '../src/orgalpha/operator-reader.mjs';
import {buildOperatorSequences} from '../src/orgalpha/operator-sequences.mjs';
import {buildOperatorStrategies} from '../src/orgalpha/operator-strategies.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-11-12T10:00:00+08:00');
const up = '出价: 45 -> 48', down = '出价: 48 -> 45';
const pause = '状态: 正常 -> 暂停', enable = '状态: 暂停 -> 正常';
const budget = '日预算: 800 -> 900';
const goals = {targetCostFen: 160, targetCount: 108};
const settings = {mode: 'ad', adScope: 'room', ...goals};
const accountIds = ['80701', '80702'];

function saveLogs(db, room, logs) {
  const {startedAt, endedAt, awemeId} = room;
  createCenterStore(db).directory(accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId}]})), startedAt);
  const activity = createActivityStore(db);
  const detail = {standard: [{id: '710', projectId: '710', awemeId}],
    marketing: [{id: '721', projectId: '720', awemeId}], tasks: [{id: '711', projectId: '710'}]};
  const last = endedAt + 5 * minute;
  for (const [i, id] of accountIds.entries()) {
    activity.remember({...room, status: 'LIVING', endedAt: null}, id, detail, startedAt + minute);
    const rows = logs.filter(row => (row[3] ?? 0) === i).map(([m, change, options]) => ({
      at: startedAt + Math.round(m * minute), operator: '测试操作人', objectType: '单元', objectId: '721',
      objectName: '测试对象', title: '修改', changes: [change], ...options,
    }));
    activity.save(room, id, rows, {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  }
}

function decisions(room, logs) {
  const db = new DatabaseSync(':memory:');
  try {
    saveLogs(db, room, logs);
    db.exec('PRAGMA query_only=ON');
    const source = createKnowledgeActivity({db}).decisions(room, new Set(accountIds), room.evidenceAt);
    assert.equal(source.complete, true);
    return source;
  } finally {
    db.close();
  }
}

function input(index, {logs = [[40, up]], before = [150, 1], after = [200, 2], pivot = 41,
  first = 1, last = 85, end = 100, startedAt = start + index * day, person = 1, targets = goals} = {}) {
  const endedAt = startedAt + end * minute;
  const at = endedAt + 15 * minute;
  const base = {company: 'orgalpha', roomId: String(82100 + index), anchorId: String(81100 + person),
    awemeId: 'strategy_' + person, accountIds, startedAt, binding: JSON.stringify([accountIds, targets]),
    anchorName: '主播' + person, adEligible: true};
  function report(m, observedAt) {
    const number = i => Math.min(m, pivot) * before[i] + Math.max(0, m - pivot) * after[i];
    const room = {...base, observedAt, endedAt: m === end ? endedAt : null, status: m === end ? 'END' : 'LIVING',
      adSamples: accountIds.map(accountId => ({accountId, at: observedAt, paid: number(1), fen: number(0)}))};
    const orderAnalysis = resolveOrderAnalysis(room, {...settings, ...targets}, observedAt);
    assert.equal(orderAnalysis.source, 'ad');
    assert.equal(orderAnalysis.scope, 'room');
    return {...room, orderAnalysis};
  }
  const room = {...report(end, at), mature: true, corrected: false, evidenceAt: at};
  const facts = [];
  for (let m = first; m <= Math.min(last, end); m++) {
    const {through, count, spendFen} = report(m, startedAt + m * minute).orderAnalysis;
    facts.push({through, evidenceAt: through + 5000, spendFen, payments: count});
  }
  return {room, source: decisions(room, logs), facts, at, logs, report};
}

function session(data) {
  const episodes = buildOperatorSequences(data);
  assert.equal(episodes.length, 1);
  return {...data.room, episodes};
}

const cards = (sessions, reference = null, at = Math.max(...sessions.map(room => room.evidenceAt))) =>
  buildOperatorStrategies({sessions, reference, at});
const votes = row => [row.support, row.against, row.observed, row.favorable, row.adverse, row.tier];
const result = row => [row.strategy, row.outcome, row.risk];

test('真实日志按同一对象归组，保留操作前已收到的付费读数，五档时窗只计主窗一票', () => {
  const data = input(0, {logs: [[40, up], [45, down]], pivot: 46});
  const room = session(data);
  const [episode] = room.episodes;
  assert.deepEqual(result(episode), ['rollback', 'support', 'favorable']);
  assert.equal(episode.primary, 10);
  assert.deepEqual(episode.objects, [1, 1]);
  assert.deepEqual(episode.windows.filter(w => w.status === 'ready').map(w => w.minutes), [3, 5, 10, 20, 30]);
  const {before, during, after} = episode.windows[2];
  assert.deepEqual([before, during, after].map(w => [w.spendFen, w.payments]), [[1500, 10], [1050, 7], [2000, 20]]);
  assert.deepEqual(episode.checkpoints, [{step: 2, through: start + 44 * minute, spendFen: 750, payments: 5}]);
  const [card] = cards([room, room]);
  assert.deepEqual(votes(card), [1, 0, 0, 1, 0, 'single']);
  assert.equal(card.actions, 2);
  assert.equal(card.evidence[0].episodeId, episode.id);
  assert.match(card.summary, /广告归因付费次数 10 → 20 次.*1\.50 → 1\.00 元\/次.*第 2 笔.*7\.50 元.*5 次/u);
  assert.doesNotMatch(JSON.stringify([card, episode]), /测试操作人|测试对象|accountId|targetId|sequenceMeta|orders|实单|元\/单/u);
  assert.deepEqual(session(data), room);
});

test('按付费速度、消耗速度和每次成本识别放量、控耗、暂停的成功与失败', () => {
  const cases = [
    [up, [200, 2], 'scale', 'support'], [up, [350, 2], 'scale', 'against'],
    [up, [100, 1], 'scale', 'against'], [down, [100, 1], 'control', 'support'],
    [down, [200, 1], 'control', 'against'], [pause, [0, 0], 'control', 'observed'],
    [enable, [100, 0], 'scale', 'against', [0, 0]], [enable, [100, 1], 'scale', 'support', [0, 0]],
    [down, [50, 0], 'control', 'observed', [100, 0]], [down, [150, 0], 'control', 'against', [100, 0]],
    [up, [0, 2], 'scale', 'observed'], [up, [100, 2], 'scale', 'observed', [0, 1]],
  ];
  const rooms = cases.map(([change, after, kind, outcome, before], i) => {
    const room = session(input(i, {logs: [[40, change]], before, after}));
    const risk = outcome === 'support' ? 'favorable' : outcome === 'against' ? 'adverse' : 'neutral';
    assert.deepEqual(result(room.episodes[0]), [kind, outcome, risk]);
    if (i >= 5) assert.doesNotMatch(cards([room])[0].summary, /元\/次|Infinity|NaN|undefined/u);
    return room;
  });
  const [card] = cards(rooms.slice(0, 2));
  assert.deepEqual(votes(card), [1, 1, 0, 1, 1, 'disputed']);
  assert.match(card.summary, /反例.*35\.00 元.*正例.*20\.00 元/u);
});

test('同一对象先停后开、先开后停、回调与跨对象切换分别判断，异向联调只作观察', () => {
  const other = {objectType: '项目', objectId: '710'};
  for (const [i, [first, second, type, extra]] of [
    [pause, enable, 'recover'], [enable, pause, 'test'], [down, up, 'rollback'], [up, down, 'rollback'],
    [pause, enable, 'switch', other], [up, down, 'mixed', other], [down, budget, 'mixed'],
  ].entries()) {
    const room = session(input(i, {logs: [[40, first], [45, second, extra]], pivot: 46}));
    const [row] = room.episodes;
    assert.deepEqual(result(row), [type, type === 'mixed' ? 'observed' : 'support', 'favorable']);
    assert.deepEqual(row.objects, extra ? [1, 2] : [1, 1]);
  }
  const good = session(input(8, {logs: [[40, up], [40.5, budget]]}));
  const poor = session(input(9, {logs: [[40, budget], [40.5, up]], after: [350, 2]}));
  const [joint] = cards([good, poor]);
  assert.equal(joint.actions, 4);
  assert.deepEqual(votes(joint), [1, 1, 0, 1, 1, 'disputed']);
});

test('真实归档经目录读取后通过两个视图的严格校验，保留目标和来源，缺授权不展示', t => {
  const {room, facts, logs, report, at} = input(0, {logs: [[65, up], [70, down]], pivot: 71});
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  saveLogs(db, room, logs);
  let clock = start;
  const now = () => clock;
  const archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, activity: createKnowledgeActivity({db}), roster: createRoster({db, now}), now});
  const view = data => ({company: 'orgalpha', version: '2.0', asOf: now(), rooms: [data],
    accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, directoryAt: now(), ordersEnabled: false,
      knowledge: {admin: true, read: true, local: true, revision: 'a'.repeat(64)}}});
  for (const point of facts) {
    clock = point.evidenceAt;
    catalog.record(view(report((point.through - start) / minute, point.through)));
  }
  clock = at;
  archive.record([room], at);
  const full = view(room);
  catalog.record(full);
  catalog.record(full);
  db.exec('PRAGMA query_only=ON');
  for (const mode of ['sequences', 'strategies']) {
    const request = {action: 'operatorLessons', view: mode};
    const page = catalog.read({full, accountIds, admin: true, request});
    assert.equal(page.total, 1, mode);
    assert.equal(page.coverage.comparable, 1);
    assert.partialDeepStrictEqual(page, {source: 'ad', scope: 'room', sources: [{anchorId: room.anchorId, ...goals}]});
    assert.equal(validOperatorLessons(JSON.parse(JSON.stringify(page)), request, full, at), true);
    assert.equal(catalog.read({full, accountIds: accountIds.slice(1), admin: true, request}).total, 0);
    if (mode === 'sequences') {
      assert.equal(page.rows[0].checkpoints[0].payments, 5);
      assert.equal(page.rows[0].baseline.after.payments, 10);
    } else assert.deepEqual(votes(page.rows[0]), [1, 0, 0, 1, 0, 'single']);
  }
});

test('缺首尾不补零，短窗、采样偏晚、过大间隔、回退、订正及未成熟均不能投票', () => {
  const data = input(0);
  const read = (facts, patch = {}) => session({...data, facts, room: {...data.room, ...patch}}).episodes[0];
  const range = (a, b) => data.facts.slice(a - 1, b);
  const exact = read(range(29, 51));
  assert.deepEqual([exact.quality, exact.primary, exact.outcome], ['comparable', 10, 'support']);
  const short = read(range(34, 46));
  assert.deepEqual([short.quality, short.primary, short.outcome], ['observed', 5, 'observed']);
  const missing = read([]);
  assert.deepEqual([missing.id, missing.quality, missing.primary, missing.risk], [exact.id, 'incomplete', null, 'neutral']);
  assert.ok(missing.windows.every(w => w.before === null && w.during === null && w.after === null));
  assert.equal(read(range(1, 40)).windows[2].after, null);
  assert.equal(read(range(41, 70)).windows[2].before, null);
  const late = read([...range(1, 40), ...range(43, 85)]);
  assert.equal(late.windows[2].after.from, start + 43 * minute);
  const gap = read([...range(1, 31), ...range(36, 85)]);
  assert.ok(gap.windows[2].before && gap.windows[2].after);
  const regression = read(data.facts.map((row, i) => i === 9 ? {...row, payments: 2} : row));
  const rollback = read(data.facts.map((row, i) => i === 49 ? {...row, spendFen: 0} : row));
  const corrected = read(data.facts, {corrected: true});
  const immature = read(data.facts, {mature: false});
  const conflict = read([...range(1, 20), {...data.facts[19], spendFen: 1}, ...range(21, 85)]);
  for (const row of [regression, rollback, corrected, conflict]) {
    assert.deepEqual([row.corrected, row.risk], [true, 'neutral']);
    assert.ok(row.windows.every(w => w.status === 'corrected'));
  }
  for (const row of [gap, late, immature]) assert.equal(row.windows[2].status, 'uncertain');
  for (const row of [late, missing, gap, regression, rollback, corrected, immature, conflict]) {
    assert.equal(row.outcome, 'observed');
    assert.equal(row.id, exact.id);
    assert.ok(!row.windows.some(w => w.status === 'ready'));
  }
  const closing = session(input(1, {end: 50}));
  assert.deepEqual(result(closing.episodes[0]), ['closing', 'observed', 'neutral']);
  assert.equal(closing.episodes[0].windows[2].status, 'partial');
});

test('分组受操作人、账户和前后间隔限制，重叠时窗不能重复计票，非本场广告数据不进入归纳', () => {
  const split = logs => buildOperatorSequences(input(0, {logs}));
  assert.deepEqual(split([[31, up], [46, up], [61, up], [76, up]]).map(row => row.objects), [[1, 1, 1, 1]]);
  assert.deepEqual(split([[31, up], [46, up], [61, up], [76, up], [77, down]]).map(row => row.changes.length), [4, 1]);
  const peers = split([[31, up], [36, down, {operator: '另一个操作人'}]]);
  assert.equal(peers.length, 2);
  assert.ok(peers.every(row => row.windows[2].status === 'interference' && row.outcome === 'observed'));
  assert.deepEqual(split([[31, up], [36, down, {}, 1]]).map(row => row.objects), [[1], [2]]);
  const overlapping = split([[31, up], [47, down]]);
  assert.deepEqual(overlapping.map(row => row.windows[2].status), ['ready', 'interference']);
  const data = input(1);
  const room = session(data);
  for (const patch of [{scope: 'window'}, {source: 'none'}, {targetCostFen: 0}, {targetCount: -1}]) {
    const invalid = {...room, orderAnalysis: {...room.orderAnalysis, ...patch}};
    assert.deepEqual(buildOperatorSequences({...data, room: invalid}), []);
    assert.deepEqual(cards([invalid]), []);
  }
});

test('系统联动和新建任务只作背景，其他同时发生的操作保留风险信号且不投票', () => {
  const project = {objectType: '项目', objectId: '710'};
  const logs = [
    [40, up, {...project, title: '修改项目出价'}],
    [40 + 1 / 60, '出价: 49.50 -> 52.80', {...project, title: '修改定向调控任务(系统联动修改): 711(定向)'}],
    [43, '', {...project, title: '新建定向调控任务: 712(定向)', changes: []}],
    [47, down, project],
  ];
  const room = session(input(0, {logs, pivot: 48, after: [350, 2]}));
  const [row] = room.episodes;
  assert.partialDeepStrictEqual(row, {linked: 1, created: 1, strategy: 'rollback', outcome: 'against'});
  assert.equal(row.changes.length, 2);
  assert.match(cards([room])[0].summary, /系统联动 1 条.*新建相关任务 1 个/u);
  const renamed = [43, '项目名称: 旧 -> 新', {...project, title: '修改项目名称'}];
  const another = session(input(1, {logs: [[40, up], renamed], after: [350, 2]}));
  assert.deepEqual(votes(cards([another])[0]), [0, 0, 1, 0, 1, 'observation']);
  assert.match(cards([another])[0].summary, /同期干扰/u);
});

test('跨午夜按北京时间开播日归票，同主播同日冲突取反例，经营目标分别隔离', () => {
  const early = session(input(0));
  const overnight = session(input(1, {startedAt: start + 810 * minute, after: [350, 2]}));
  const next = session(input(2, {startedAt: start + day}));
  const [conflict] = cards([early, overnight]);
  assert.deepEqual(votes(conflict), [0, 1, 0, 1, 1, 'disputed']);
  assert.equal(conflict.days, 1);
  assert.deepEqual(conflict.evidence.map(row => row.outcome), ['against', 'support']);
  const groups = [{targetCostFen: 200}, {targetCount: 120}, {targetCostFen: null}, {targetCount: null}].map(
    (patch, i) => session(input(i + 3, {targets: {...goals, ...patch}})));
  const sessions = [early, overnight, next, ...groups];
  const before = structuredClone(sessions);
  const all = cards(sessions);
  assert.equal(all.length, 5);
  assert.equal(new Set(all.map(item => item.id)).size, 5);
  const filtered = cards(sessions, next);
  assert.equal(filtered.length, 1);
  assert.deepEqual(votes(filtered[0]), [1, 1, 0, 2, 1, 'disputed']);
  assert.deepEqual(cards([...sessions.toReversed(), early]), all);
  assert.deepEqual(sessions, before);
});

test('跨主播保留反例和观察，稳定等级要求多日独立支持，最近连续失败降级', () => {
  const poor = session(input(0, {person: 2, after: [350, 2]}));
  const short = session(input(1, {first: 34, last: 46, after: [350, 2]}));
  const own = Array.from({length: 10}, (_, i) => session(input(i + 2)));
  const history = [poor, short, ...own];
  const all = cards(history);
  assert.equal(all.length, 3);
  const team = all.find(row => row.scope === 'team');
  assert.deepEqual(votes(team), [10, 1, 1, 10, 2, 'emerging']);
  assert.equal(team.evidence.length, 8);
  assert.ok(team.evidence.some(e => e.roomId === poor.roomId && e.outcome === 'against'));
  assert.ok(team.evidence.some(e => e.roomId === short.roomId && e.outcome === 'observed'));
  assert.match(team.caution, /1 位主播.*反例/u);
  assert.deepEqual([1, 2, 3, 5].map(n => cards(own.slice(0, n))[0].tier), ['single', 'emerging', 'reference', 'stable']);
  const recent = [12, 13].map(i => session(input(i, {after: [350, 2]})));
  const [disputed] = cards([...own, ...recent]);
  assert.equal(disputed.tier, 'disputed');
  assert.match(disputed.caution, /最近两份/u);
  assert.equal(cards(own, null, start + 75 * day)[0].tier, 'emerging');
  const different = session(input(17, {person: 3, targets: {...goals, targetCount: 999}}));
  assert.ok(cards([...own, different]).every(row => row.scope === 'personal'));
});

test('参照只取同场同阶段更早且无其他操作的时段，不能借用操作后的走势选参照', () => {
  const clean = session(input(0, {logs: [[65, up]], pivot: 66}));
  const [sequence] = clean.episodes;
  const {before, after, minutes} = sequence.baseline;
  assert.deepEqual([before.from, before.through, after.from, after.through, minutes],
    [30, 40, 40, 50].map(m => start + m * minute).concat(10));
  assert.ok(after.through <= sequence.windows[2].before.from);
  const blocked = session(input(1, {logs: [[40, '名称: 旧 -> 新', {title: '修改名称'}], [65, up]], pivot: 66}));
  assert.equal(blocked.episodes[0].baseline, undefined);
  assert.deepEqual(result(blocked.episodes[0]), result(sequence));
  assert.deepEqual(votes(cards([clean, blocked])[0]), [2, 0, 0, 2, 0, 'emerging']);
});

test('按实测时长比较付费速度，主窗缺数可选二十分钟，长窗反向不计票', () => {
  const stretched = input(0, {after: [100, 1]});
  stretched.facts.splice(50, 1);
  const flat = session(stretched);
  assert.deepEqual(result(flat.episodes[0]), ['scale', 'against', 'adverse']);
  assert.match(cards([flat])[0].summary, /时长 10 → 11 分钟.*付费次数 10 → 11 次.*每小时广告归因付费次数 60\.00 → 60\.00 次/u);
  const longer = input(1);
  longer.facts = longer.facts.filter((_, i) => ![42, 51, 52, 53].includes(i + 1));
  const twenty = session(longer);
  assert.equal(twenty.episodes[0].primary, 20);
  assert.deepEqual(votes(cards([twenty])[0]), [1, 0, 0, 1, 0, 'single']);
  const reverse = input(2, {after: [400, 2]});
  for (let i = 41; i < 51; i++) reverse.facts[i].spendFen -= (i - 40) * 200;
  const original = session(reverse);
  assert.equal(original.episodes[0].outcome, 'support');
  const [card] = cards([original]);
  assert.deepEqual(votes(card), [0, 0, 1, 0, 0, 'observation']);
  assert.equal(card.evidence[0].outcome, 'observed');
  assert.match(card.summary, /长窗反向时不计票/u);
  assert.match(card.summary, /20 分钟.*30 分钟.*1 组与主窗口方向不一致/u);
});

test('长路径保留首末笔并遵守文本长度上限', () => {
  const logs = Array.from({length: 128}, (_, i) => [40 + i / 60, i % 2 ? pause : enable]);
  const [card] = cards([session(input(0, {logs, pivot: 43}))]);
  assert.deepEqual([card.actions, card.episodes], [128, 1]);
  assert.match(card.summary, /首笔标准版单元开启.*末笔标准版单元暂停/u);
  for (const [key, limit] of [['title', 100], ['summary', 1024], ['nextCheck', 256], ['caution', 1024]]) {
    assert.ok(card[key].length > 0 && card[key].length <= limit);
    assert.doesNotMatch(card[key], /NaN|Infinity|undefined/u);
  }
});

test('临时不可见不改首次可用时间，同主播更换户组或目标、开播前未入库及证据损坏都不引用', t => {
  const {room, logs, at, facts, report} = input(0);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  saveLogs(db, room, logs);
  let clock = start;
  const now = () => clock;
  const archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, activity: createKnowledgeActivity({db}), roster: createRoster({db, now}), now});
  const view = rooms => ({company: 'orgalpha', version: '2.0', asOf: clock, rooms,
    accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, directoryAt: clock, ordersEnabled: false,
      knowledge: {admin: true, read: true, local: true, revision: 'a'.repeat(64)}}});
  for (const point of facts) {
    clock = point.evidenceAt;
    catalog.record(view([report((point.through - start) / minute, point.through)]));
  }
  clock = at;
  archive.record([room], at);
  catalog.record(view([room]));
  const live = input(1).report(1, start + day + minute);
  clock = live.observedAt;
  catalog.record({...view([]), accounts: []});
  const full = view([live]);
  catalog.record(full);
  const request = {action: 'operatorLessons', view: 'sequences', referenceRoomId: live.roomId};
  const read = data => catalog.read({full: data, accountIds, admin: true, request});
  const page = read(full);
  assert.equal(page.total, 1);
  assert.equal(page.sources[0].availableAt, at);
  assert.equal(validOperatorLessons(page, request, full, clock), true);
  const unlinked = view([{...live, accountIds: accountIds.slice(1), orderAnalysis: {...live.orderAnalysis, covered: 1, total: 1}}]);
  assert.equal(read(unlinked).total, 0);
  assert.equal(validOperatorLessons(page, request, unlinked, clock), false);
  assert.equal(read(view([{...live, orderAnalysis: {...live.orderAnalysis, targetCount: 500}}])).total, 0);
  assert.equal(read(view([{...live, startedAt: at, orderAnalysis: {...live.orderAnalysis, from: at}}])).total, 0);
  db.exec("UPDATE dd_operator_sessions SET payload='[]'");
  assert.equal(read(full).total, 0);
  catalog.record(full);
  assert.equal(read(full).total, 0);
  assert.equal(db.prepare('SELECT availableAt FROM dd_operator_sessions').get().availableAt, clock);
  clock += 31 * day;
  catalog.record(view([]));
  for (const table of ['dd_operator_sessions', 'dd_operator_points']) {
    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  }
});

test('下播后只补记消耗时可用封存的播中读数，付费变化、消耗回退、缺尾样或取数过晚均保留订正', t => {
  const {room, facts, logs, at, report} = input(0, {last: 99});
  const last = facts.at(-1);
  function replay({changes, late = false, missing = false, duplicate = false}) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    saveLogs(db, room, logs);
    let clock = start;
    const now = () => clock;
    const archive = createAdArchive(db);
    const catalog = createOperatorCatalog({db, activity: createKnowledgeActivity({db}), roster: createRoster({db, now}), now});
    function view(r) {
      return {company: 'orgalpha', version: '2.0', asOf: clock, rooms: [r],
        accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
        health: {directoryReady: true, directoryAt: clock, ordersEnabled: false,
          knowledge: {admin: true, read: true, local: true, revision: 'a'.repeat(64)}}};
    }
    for (const p of facts) {
      if (missing && p.through > room.endedAt - 3 * minute) break;
      clock = late && p === last ? room.endedAt + 5000 : p.evidenceAt;
      const sample = report((p.through - start) / minute, p.through);
      catalog.record(view(sample));
      if (duplicate && p === last) {
        const spendFen = p.spendFen + 1;
        catalog.record(view({...sample, orderAnalysis: {...sample.orderAnalysis, spendFen,
          costFen: Math.round(spendFen / p.payments)}}));
      }
    }
    let full;
    for (const [i, [added, paid]] of changes.entries()) {
      clock = at - (changes.length - i - 1) * minute;
      const count = last.payments + paid, spendFen = last.spendFen + added;
      const completed = {...room, observedAt: clock, orderAnalysis: {...room.orderAnalysis, count, spendFen,
        costFen: Math.round(spendFen / count)}};
      archive.record([completed], clock);
      full = view(completed);
      catalog.record(full);
    }
    const request = {action: 'operatorLessons', view: 'sequences'};
    const page = catalog.read({full, accountIds, request, admin: true});
    assert.equal(page.total, 1);
    assert.ok(validOperatorLessons(page, request, full, at));
    const future = input(1).report(1, start + day + minute);
    clock = future.observedAt;
    const reference = view(future);
    const query = {...request, referenceRoomId: future.roomId};
    const selected = catalog.read({full: reference, accountIds, request: query, admin: true});
    assert.ok(validOperatorLessons(selected, query, reference, clock));
    assert.equal(selected.total, page.rows[0].quality === 'comparable' ? 1 : 0);
    assert.match(archive.read('2026-11-12', accountIds, clock).rows[0].orderAnalysis.reason, /^下播后订正/u);
    return page.rows[0];
  }
  const changes = [[10, 0], [40, 0], [110, 0]];
  const clean = replay({changes});
  assert.deepEqual([clean.quality, clean.outcome], ['comparable', 'support']);
  assert.ok(clean.windows.every(w => !w.after || w.after.through < room.endedAt));
  for (const options of [{changes, late: true}, {changes, missing: true}, {changes, duplicate: true},
    {changes: [[10, 0], [40, 1]]}, {changes: [[10, -1], [40, 0]]}, {changes: [[10, 0], [5, 0], [40, 0]]}]) {
    const blocked = replay(options);
    assert.equal(blocked.outcome, 'observed');
    assert.ok(blocked.windows.every(w => w.status === 'corrected'));
  }
});
