import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {deriveCards} from '../src/orgbravo/learning-cards.mjs';
import {trialSummary} from '../src/orgbravo/learning-evaluation.mjs';
import {learningDirectory, learningFact, windowSamples} from '../src/orgbravo/learning-evidence.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {ticket as operationTicket} from '../src/orgbravo/operations-receipts.mjs';

const minute = 60_000;
const day = 1_440 * minute;
const epoch = Date.UTC(2026, 9, 1);
const first = '976543210123456789', second = '987654321012345678';
const accountIds = [first, second];
const anchorId = '945678912345678912', awemeId = '投放测试甲';
const goal = {targetCostFen: 1000, targetOrders: 4};
const roomNumber = n => String(875678912345670000n + BigInt(n));
const roomId = roomNumber(1);
const signal = new AbortController().signal;
const scope = randomBytes(32).toString('hex');

test('整场对照保留完整分组数据，仅按目标、户组、产品、促销和权限来源完全一致的条件组等权比较', () => {
  const rows = [];
  function add(trial, spendFen, orderCount, product = '', rest = {}) {
    rows.push({binding: '主播甲', roomId: roomNumber(rows.length + 1), trial, mature: true, trialAccountId: first,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      trialGoal: {...goal, product, promotion: false}, manual: false, paired: {spendFen, orderCount}, ...rest});
  }
  add('control', 4000, 4);
  add('assisted', 4400, 7, '', {manual: true});
  add('assisted', 3600, 5);
  add('control', 3000, 2, '乙');
  add('assisted', 2500, 2, '乙');
  add('control', 2000, 1, '丙');
  add('assisted', 8000, 8, '丙', {binding: '主播乙'});
  add('assisted', 8000, 8, '丙', {trialAccountId: second});
  add('assisted', 8000, 8, '丙', {trialGoal: {...goal, product: '丙', promotion: true}});
  add('assisted', 8000, 8, '丙', {trialGoal: {...goal, targetOrders: 8, product: '丙', promotion: false}});
  add('control', 5000, 8, '', {mature: false});
  const {trial, trialComparison} = trialSummary(rows, new Map());
  assert.equal(trial.control.rooms, 3);
  assert.equal(trial.assisted.rooms, 7);
  assert.deepEqual(trialComparison, {strata: 2, control: 2, assisted: 3, orders: 1, spendFen: -250, manual: 0.25});
});

function view(n, elapsed, sessionSpendFen, orderCount, final = false) {
  const startedAt = epoch + n * day;
  const at = startedAt + elapsed * minute;
  const endedAt = final ? startedAt + 15 * minute : null;
  const through = endedAt ?? at;
  const room = {roomId: roomNumber(n), anchorId, awemeId, anchorName: '联合验证甲', startedAt, endedAt,
    observedAt: at, status: final ? 'END' : 'LIVING', accountIds, sessionSpendFen, orderCount, partial: false, ordersAt: at,
    spendByAccount: [{accountId: first, fen: sessionSpendFen, at}, {accountId: second, fen: 0, at}],
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    costBasis: {firstAt: through, through, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
  return {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room], watch: [], controlAccountIds: [first],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true},
    accounts: accountIds.map(accountId => ({accountId, costAt: at, costFen: accountId === first ? sessionSpendFen : 0,
      awemes: [{awemeId}]}))};
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-learning-core-'));
  const path = join(directory, 'learning.sqlite');
  let state = view(1, 5, 1000, 1);
  let db, service;
  const now = () => state.asOf;
  function restart(key = scope) {
    db?.close();
    db = openPrivateDb(directory, 'learning.sqlite');
    service = createLearning({db, now, scope: key, demo: false});
  }
  restart();
  t.after(async () => {
    db.close();
    await rm(directory, {recursive: true, force: true});
  });
  function observe(next) {
    state = next;
    service.observe(state);
  }
  function request(action, fields = {}) {
    return service.request({action, ...fields}, {view: state, signal});
  }
  async function tag(n, updates = {}) {
    const {session} = await request('detail', {roomId: roomNumber(n)});
    return request('annotate', {roomId: roomNumber(n), roomToken: session.roomToken, ...goal, updatedAt: 0,
      product: '合成产品甲', manual: false, promotion: false, note: '开播后记录的独立目标', ...updates});
  }
  async function finish(n, actualOrders = 3, spendFen = 2700) {
    observe(view(n, 5, 1000, 1));
    await tag(n);
    observe(view(n, 15, spendFen, actualOrders, true));
    observe(view(n, 30, spendFen, actualOrders, true));
    return request('overview');
  }
  return {observe, request, tag, finish, restart, now, path, get db() {return db;}, get service() {return service;}};
}

test('自动复盘只在结算实单成熟后提取经验，后续独立场次验证、降级与可逆归档，跨进程重启冻结既有判断', async t => {
  const f = await fixture(t);
  const opened = await f.tag(1);
  assert.equal(opened.sessions[0].pointCount, 1);
  assert.equal(opened.sessions[0].latestPoint.prediction.knowledge.fallback, true);
  f.observe(view(1, 15, 2700, 3, true));
  const pending = await f.request('overview');
  assert.equal(pending.replay.pending, 1);
  assert.equal(pending.health.mature, 0);
  assert.equal(pending.cards.length, 0);
  f.observe(view(1, 30, 2700, 3, true));
  const first = await f.request('overview');
  assert.equal(first.health.mature, 1);
  assert.equal(first.replay.count, 1);
  assert.equal(first.cards.length, 1);
  const {id} = first.cards[0];
  assert.equal(first.cards[0].independent, 0);
  assert.equal(first.cards[0].status, 'candidate');
  const active = ['validating', 'validating', 'active', 'active'];
  for (let n = 2; n <= 5; n++) {
    const latest = await f.finish(n);
    const card = latest.cards.find(row => row.id === id);
    assert.equal(card.status, active[n - 2]);
    assert.equal(card.independent, n - 1);
    assert.equal(latest.cards.length, 1);
    assert.equal(latest.health.complete, n);
    assert.equal(latest.replay.rooms, n);
  }
  const original = await f.request('detail', {roomId: roomNumber(5)});
  assert.equal(original.points[0].experimentEligible, true);
  assert.equal(original.points[0].prediction.cards[0].id, id);
  assert.equal(original.points[0].prediction.cases, 4);
  assert.equal(original.points[0].actual.mature, true);
  assert.equal(original.points[0].actual.orders, 2);
  const repeated = await f.request('replay');
  assert.equal(repeated.health.cards, 1);
  assert.equal(repeated.replay.rooms, 5);
  const low = ['active', 'watch', 'paused', 'paused', 'archived'];
  for (let n = 6; n <= 10; n++) {
    const result = await f.finish(n, 1, 8000);
    const card = result.cards.find(row => row.id === id);
    assert.equal(card.against, n - 5);
    assert.equal(card.status, low[n - 6]);
  }
  const revived = await f.request('restore', {id, version: 1});
  assert.equal(revived.cards.find(row => row.id === id).status, 'candidate');
  assert.equal(revived.cards.find(row => row.id === id).independent, 0);
  f.restart();
  assert.equal((await f.request('versions', {id})).versions.length, 2);
  const after = await f.request('detail', {roomId: roomNumber(5)});
  assert.deepEqual(after.points[0].prediction, original.points[0].prediction);
  assert.deepEqual(after.points[0].actual, original.points[0].actual);
  assert.equal(after.points[0].experimentEligible, true);
  assert.equal((await stat(f.path)).mode & 0o777, 0o600);
  const bytes = await readFile(f.path);
  for (const secret of [...accountIds, anchorId, awemeId, roomId, '合成产品甲', '开播后记录的独立目标']) {
    assert.equal(bytes.includes(Buffer.from(secret)), false);
  }
});

for (const resumed of [true, false]) {
  test('缺少操作日志时，本机观测到直播暂停' + (resumed ? '后恢复' : '直至下播且缺少同期核算') + '，跨暂停窗口不参与学习', async t => {
    const f = await fixture(t);
    await f.tag(1);
    const paused = view(1, 6, 1150, 1);
    paused.rooms[0].status = 'PAUSE';
    if (!resumed) paused.rooms[0].costBasis = null;
    f.observe(paused);
    if (resumed) f.observe(view(1, 14, 1550, 2));
    f.observe(view(1, 15, 2700, 3, true));
    f.observe(view(1, 30, 2700, 3, true));
    const {points: [point], session} = await f.request('detail', {roomId});
    assert.deepEqual([point.actual.spendFen, point.actual.orders, point.actual.confounded], [1700, 2, true]);
    assert.match(session.review.confounders, /存在受干扰窗口/);
    const {replay, cards} = await f.request('overview');
    assert.deepEqual([replay.count, replay.skipped, cards.length], [0, 1, 0]);
    f.restart();
    const next = await f.finish(2);
    assert.equal(next.sessions[0].latestPoint.prediction.cases, 0);
    assert.deepEqual(next.cards.map(card => card.sourceRoomId), [roomNumber(2)]);
  });
}

function twoWindowClose() {
  const final = view(1, 40, 4200, 5, true);
  const [room] = final.rooms;
  room.endedAt = room.startedAt + 25 * minute;
  Object.assign(room.costBasis, {firstAt: room.endedAt, through: room.endedAt});
  return final;
}

for (const delayed of [false, true]) {
  test('同场恢复时' + (delayed ? '核算截止早于恢复，后续窗口仍有干扰' : '核算已对齐，后续完整窗口可独立学习'), async t => {
    const f = await fixture(t);
    await f.tag(1);
    const paused = view(1, 6, 1150, 1);
    Object.assign(paused.rooms[0], {status: 'PAUSE', costBasis: null});
    f.observe(paused);
    const resumed = view(1, delayed ? 16 : 15, 2700, 3);
    const through = resumed.rooms[0].startedAt + 15 * minute;
    Object.assign(resumed.rooms[0].costBasis, {firstAt: through, through});
    f.observe(resumed);
    f.observe(twoWindowClose());
    const {points} = await f.request('detail', {roomId});
    assert.deepEqual(points.map(row => [row.through - row.startedAt, row.actual.confounded]),
      [[15 * minute, delayed], [5 * minute, true]]);
    const {replay, cards} = await f.request('overview');
    assert.deepEqual([replay.count, replay.skipped, cards.length], delayed ? [0, 2, 0] : [1, 1, 1]);
  });
}

async function legacyPause(t, resumed) {
  const f = await fixture(t);
  await f.tag(1);
  const paused = view(1, 6, 1150, 1);
  paused.rooms[0].status = 'PAUSE';
  f.observe(paused);
  if (resumed) f.observe(view(1, 15, 2700, 3));
  const final = resumed ? twoWindowClose() : view(1, 30, 2700, 3, true);
  const store = createLearningStore({db: f.db, scope});
  const at = final.asOf;
  const fact = learningFact({room: final.rooms[0], previous: store.get('session', roomId),
    directory: learningDirectory(final, at), digest: store.digest, at});
  const session = {...fact, ...store.get('annotation', roomId)};
  const points = store.list('point', {roomId});
  const facts = [fact, ...store.list('session', {roomId, versions: true})];
  const samples = windowSamples({session, facts, points, decisions: [], at}).map(row => ({...row, confounded: false}));
  store.transaction(() => {
    store.append('session', roomId, fact, at);
    for (const row of samples) store.append('sample', row.id, row, at);
    deriveCards({store, session, samples, at});
  });
  f.observe(final);
  const {cards: [card]} = await f.request('overview');
  return {f, card, point: points.at(-1)};
}

test('旧库重启按本机暂停记录撤下受干扰来源，保留原预测和卡片版本，后续有效场次可重新提炼', async t => {
  const {f, card: {id}, point} = await legacyPause(t, false);
  f.restart();
  const unavailable = view(1, 31, 2700, 3, true);
  unavailable.health.ordersEnabled = false;
  f.observe(unavailable);
  assert.equal(createLearningStore({db: f.db, scope}).get('sample', point.id).confounded, false);
  f.observe({...view(1, 31, 2700, 3, true), rooms: []});
  const {points: [current]} = await f.request('detail', {roomId});
  assert.equal(current.actual.confounded, true);
  assert.deepEqual(current.prediction, point.prediction);
  const {cards: [card], replay} = await f.request('overview');
  assert.deepEqual([card.id, card.status, card.version, card.sourceInvalid, replay.count], [id, 'paused', 2, true, 0]);
  const sequence = createLearningStore({db: f.db, scope}).sequence();
  f.restart();
  assert.deepEqual((await f.request('versions', {id})).versions.map(row => row.version), [2, 1]);
  assert.equal(createLearningStore({db: f.db, scope}).sequence(), sequence);
  const next = await f.finish(2);
  assert.equal(next.sessions[0].latestPoint.prediction.cases, 0);
  assert.deepEqual(next.cards.filter(row => row.mode === 'auto').map(row => row.sourceRoomId), [roomNumber(2)]);
});

for (const edited of [false, true]) {
  test('旧库剔除暂停后仍有一窗可用，' + (edited ? '保留人工改写的经验' : '自动卡按剩余证据更新文案和版本'), async t => {
    const {f, card: {id, version, condition, stance, text}} = await legacyPause(t, true);
    assert.match(text, /来源场有 2 个互不重叠的窗口/);
    const manual = '根据恢复后的实单核对整场成本。';
    if (edited) await f.request('edit', {id, version, condition, stance, text: manual});
    f.restart();
    f.observe({...view(1, 41, 4200, 5, true), rooms: []});
    const {cards: [card], replay} = await f.request('overview');
    assert.deepEqual([card.id, card.status, card.version, replay.count], [id, 'candidate', 2, 1]);
    assert.equal(card.text, edited ? manual : text.replace('来源场有 2 个互不重叠的窗口。', ''));
    const {versions} = await f.request('versions', {id});
    assert.deepEqual(versions.map(row => row.text), [card.text, text]);
  });
}

test('三场新增零消耗各出两单，实单照常统计，复盘、经验验证与后续案例均排除这些窗口', async t => {
  const f = await fixture(t);
  const {cards: [source]} = await f.finish(1);
  for (let n = 2; n <= 4; n++) {
    const result = await f.finish(n, 3, 1000);
    const {session, points: [point]} = await f.request('detail', {roomId: roomNumber(n)});
    assert.deepEqual([point.actual.spendFen, point.actual.orders, point.actual.confounded], [0, 2, false]);
    assert.match(session.review.confounders, /暂无可比窗口/);
    assert.equal(result.health.orders, n * 3);
    assert.equal(result.patterns[0].orders, n * 3);
    assert.equal(result.health.eligible, 0);
    assert.equal(result.cards.length, 1);
    assert.deepEqual(result.cards[0], source);
  }
  f.restart();
  const next = await f.finish(5);
  const {points: [point]} = await f.request('detail', {roomId: roomNumber(5)});
  assert.equal(point.prediction.cases, 1);
  assert.equal(point.experimentEligible, false);
  assert.equal(next.cards[0].support, 1);
  assert.deepEqual(next.cards[0].examples.map(row => row.roomId), [roomNumber(5)]);
});

test('单场可查候选和独立验证，补单、干扰和恢复按当时证据回算，保留原有评分和来源', async t => {
  const f = await fixture(t);
  const {cards: [card], sessions: [source]} = await f.finish(1);
  const {id} = card;
  assert.deepEqual(source.contributionCounts, {source: 1, support: 0, against: 0, id});
  const original = (await f.request('detail', {roomId})).contributions[0];
  assert.deepEqual([original.role, original.score, original.evidence[0].support], ['source', null, null]);
  assert.deepEqual([original.evidence[0].spendFen, original.evidence[0].orders], [1700, 2]);
  await f.finish(2);
  await f.finish(3);
  const fourth = {roomId: roomNumber(4)};
  const before = await f.finish(4, 1);
  const old = before.cards.find(row => row.id === id);
  assert.deepEqual([old.support, old.against, old.status], [2, 1, 'watch']);
  const counts = before.sessions.find(row => row.roomId === fourth.roomId).contributionCounts;
  assert.deepEqual(counts, {source: 1, support: 0, against: 1, id});
  const timeline = async () => (await f.request('versions', {id})).lifecycle;
  const initial = await timeline();
  assert.deepEqual(initial.events.map(row => row.kind), ['validated', 'validated', 'validated', 'source']);
  assert.equal(initial.events[0].after.score, old.score);
  assert.equal(initial.events[0].evidence[0].orders, 0);
  assert.equal(initial.events.at(-2).delta, null);
  assert.equal(initial.events.at(-1).before, null);
  f.observe(view(4, 37, 2700, 3, true));
  const revised = await timeline();
  const [revision] = revised.events;
  assert.deepEqual(revised.events.slice(1), initial.events);
  assert.deepEqual([revision.kind, revision.roomId, revision.after.status, revision.after.independent],
    ['revised', fourth.roomId, 'active', 3]);
  assert.equal(revision.delta, revision.after.score - revision.before.score);
  assert.ok(revision.delta > 0);
  const detail = await f.request('detail', fourth);
  const support = detail.contributions.find(row => row.id === id);
  assert.equal(support.role, 'support');
  assert.deepEqual(support.change, {kind: 'revised', at: revision.at, before: revision.before.score,
    after: revision.after.score, delta: revision.delta, simultaneous: false});
  assert.equal(support.score, revision.after.score);
  assert.equal(support.evidence[0].orders, 2);
  assert.equal(support.evidence[0].through, detail.points[0].through);
  assert.doesNotMatch(JSON.stringify([support, revised]), /binding|anchorId|learningKey|publicLabel/);
  const opposite = before.cards.find(row => row.sourceRoomId === fourth.roomId);
  const prior = (await f.request('versions', {id: opposite.id, version: 1})).lifecycle;
  assert.equal(prior.events[0].evidence[0].orders, 0);
  f.observe(view(5, 5, 800, 1));
  await f.tag(4, {manual: true, updatedAt: detail.session.updatedAt});
  assert.equal((await timeline()).events[0].kind, 'withdrawn');
  const excluded = await f.request('detail', fourth);
  assert.equal(excluded.contributions.find(row => row.id === id).role, 'withdrawn');
  assert.equal(excluded.contributions.find(row => row.id === id).change.kind, 'withdrawn');
  f.observe(view(5, 6, 800, 1));
  await f.tag(4, {updatedAt: excluded.session.updatedAt});
  const restored = await timeline();
  assert.equal(restored.events[0].kind, 'restored');
  assert.equal(restored.events[0].after.independent, 3);
  assert.deepEqual(restored.events.slice(2), revised.events);
  f.restart();
  assert.deepEqual(await timeline(), restored);
  const active = (await f.request('detail', fourth)).contributions.find(row => row.id === id);
  assert.equal(active.change.kind, 'restored');
  assert.equal(active.change.after, restored.events[0].after.score);
});

test('同一毫秒的暂停和恢复分版展示，旧版排除之后才核实的窗口，拒绝无效页码和不可见版本', async t => {
  const f = await fixture(t);
  const {cards: [{id}]} = await f.finish(1);
  await f.finish(2);
  f.observe(view(2, 31, 2700, 3, true));
  await f.request('pause', {id, version: 1});
  await f.request('restore', {id, version: 2});
  await f.finish(3);
  const {versions, lifecycle} = await f.request('versions', {id});
  assert.deepEqual(versions.map(row => [row.version, row.status, row.independent]),
    [[3, 'validating', 1], [2, 'paused', 0], [1, 'validating', 1]]);
  assert.equal(versions[1].updatedAt, versions[0].updatedAt);
  assert.deepEqual(lifecycle.events.map(row => row.kind), ['validated', 'version']);
  const prior = (await f.request('versions', {id, version: 1})).lifecycle;
  assert.deepEqual(prior.events.map(row => row.roomId), [roomNumber(2), roomNumber(1)]);
  const detail = await f.request('detail', {roomId: roomNumber(2)});
  const [history] = detail.contributions;
  assert.deepEqual([history.id, history.version, history.score, history.eligible, history.role],
    [id, 1, versions[2].score, false, 'previous']);
  assert.equal(history.targetCostFen, versions[2].condition.targetCostFen);
  assert.equal(history.stance, versions[2].stance);
  assert.equal(detail.session.contributionCounts.support, 0);
  assert.equal(history.evidence[0].orders, 2);
  const paused = (await f.request('versions', {id, version: 2})).lifecycle;
  assert.equal(paused.events[0].after.status, 'paused');
  for (const fields of [{offset: -1}, {offset: 1.1}, {version: null}, {version: 0}, {version: '1'}]) {
    await assert.rejects(f.request('versions', {id, ...fields}), {status: 400});
  }
  await assert.rejects(f.request('versions', {id, version: 10}), {status: 403});
});

test('九条人工候选不能挤掉已验证的自动经验，目标四十元时新增六百元仅出一单计为反例', async t => {
  const f = await fixture(t);
  const run = async (n, extraFen, extraOrders) => {
    f.observe(view(n, 5, 1000, 1));
    await f.tag(n, {targetCostFen: 4000, targetOrders: 100});
    for (const elapsed of [15, 30]) f.observe(view(n, elapsed, 1000 + extraFen, 1 + extraOrders, true));
    return f.request('overview');
  };
  for (let n = 1; n <= 4; n++) await run(n, 5300, 2);
  const {cards: [original], sessions: [source]} = await f.request('overview');
  assert.equal(original.eligible, true);
  for (let i = 1; i <= 9; i++) {
    await f.request('create', {roomId: roomNumber(4), roomToken: source.roomToken, condition: original.condition,
      stance: 'within', text: '人工观察 ' + i});
  }
  const result = await run(5, 60000, 1);
  assert.equal(result.cards.length, 10);
  const [point] = (await f.request('detail', {roomId: roomNumber(5)})).points;
  assert.deepEqual(point.prediction.cards.map(card => card.id), [original.id]);
  assert.deepEqual([point.actual.spendFen, point.actual.orders], [60000, 1]);
  const card = result.cards.find(row => row.id === original.id);
  assert.deepEqual([card.support, card.against], [3, 1]);
  assert.ok(card.score < original.score);
  const next = await run(6, 60000, 1);
  assert.equal(next.cards.find(row => row.id === original.id).eligible, false);
});

test('同一核算截止的补单回写新标签，保留旧值、原预测和被推翻的候选，补单统计不混入滚动新增订单', async t => {
  const f = await fixture(t);
  f.observe(view(1, 5, 0, 0));
  await f.tag(1);
  f.observe(view(1, 15, 1600, 0, true));
  f.observe(view(1, 30, 1600, 0, true));
  const zero = await f.request('overview');
  assert.equal(zero.cards[0].stance, 'over');
  assert.equal(zero.health.zeroOrderRooms, 1);
  const before = await f.request('detail', {roomId});
  assert.equal(before.points[0].actual.orders, 0);
  f.observe(view(1, 37, 1600, 2, true));
  const corrected = await f.request('overview');
  assert.equal(corrected.health.corrected, 1);
  assert.equal(corrected.health.zeroOrderRooms, 0);
  assert.equal(corrected.diagnostics.delay.comparableRooms, 1);
  assert.equal(corrected.diagnostics.delay.zeroFlips, 1);
  assert.equal(corrected.diagnostics.delay.riskFlips, 1);
  assert.equal(corrected.diagnostics.delay.p50Ms, 22 * minute);
  const after = await f.request('detail', {roomId});
  assert.deepEqual(after.points[0].prediction, before.points[0].prediction);
  assert.equal(after.session.source, 'state');
  assert.equal(after.points[0].actual.orders, 2);
  assert.equal(after.points[0].actual.availableAt, f.now());
  assert.equal(after.events.filter(row => row.corrected).length, 1);
  assert.equal(corrected.cards.find(row => row.stance === 'over').status, 'paused');
  assert.equal(corrected.cards.find(row => row.stance === 'within').status, 'candidate');
  const gap = await f.finish(2);
  assert.equal(gap.diagnostics.delay.lateRooms, 1);
  const store = createLearningStore({db: f.db, scope});
  const revisions = store.list('sample', {roomId, versions: true});
  assert.deepEqual(revisions.map(row => [row.mature, row.orders]), [[true, 2], [true, 0], [false, 0]]);
});

test('事后更正产品或促销会撤下对应的独立验证，原预测和原始读数保留，恢复原标注后重新评分', async t => {
  const f = await fixture(t);
  for (let n = 1; n <= 4; n++) await f.finish(n);
  const previous = await f.request('overview');
  const before = await f.request('detail', {roomId: roomNumber(3)});
  assert.equal(previous.cards[0].eligible, true);
  assert.equal(previous.cards[0].support, 3);
  f.observe(view(5, 5, 1000, 1));
  const edited = await f.tag(3, {updatedAt: before.session.updatedAt, product: '合成产品乙'});
  assert.equal(edited.cards[0].eligible, false);
  assert.equal(edited.cards[0].support, 2);
  assert.equal(edited.replay.skipped, 1);
  const after = await f.request('detail', {roomId: roomNumber(3)});
  assert.deepEqual(after.events, before.events);
  assert.deepEqual(after.points[0].prediction, before.points[0].prediction);
  assert.equal(after.points[0].actual.confounded, true);
  f.observe(view(5, 6, 1000, 1));
  const promo = await f.tag(3, {updatedAt: after.session.updatedAt, promotion: true});
  assert.equal(promo.cards[0].support, 2);
  f.observe(view(5, 7, 1000, 1));
  const fixed = await f.tag(3, {updatedAt: promo.sessions.find(item => item.roomId === roomNumber(3)).updatedAt});
  assert.equal(fixed.cards[0].support, 3);
  assert.equal(fixed.cards[0].eligible, true);
  assert.equal(fixed.replay.skipped, 0);
});

test('知识库按设备、主播和完整户组隔离，控制权限收回后不暴露受控经验，目录过期拒绝读取', async t => {
  const f = await fixture(t);
  const value = await f.finish(1);
  const original = value.cards[0];
  const created = await f.request('create', {roomId, roomToken: value.sessions[0].roomToken, stance: original.stance,
    text: '智擎投放的专业判断', condition: {...original.condition, action: 'pause', edition: 'standard', accountId: first}});
  assert.equal(created.cards.length, 2);
  const privateId = created.cards.find(row => row.condition.accountId === first).id;
  const state = view(2, 5, 1000, 1);
  f.observe({...state, controlAccountIds: []});
  assert.equal((await f.request('overview')).cards.length, 1);
  await assert.rejects(f.request('versions', {id: privateId}), {status: 403});
  f.observe({...state, accounts: state.accounts.slice(0, 1)});
  assert.equal((await f.request('overview')).cards.length, 0);
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
  f.observe({...state, rooms: [{...state.rooms[0], anchorId: '100'}]});
  assert.equal((await f.request('overview')).cards.length, 0);
  f.observe({...state, health: {...state.health, ordersEnabled: false}});
  assert.equal((await f.request('overview')).sessions.length, 0);
  assert.throws(() => f.observe({...state, health: {...state.health, directoryAt: state.asOf - 300_000}}), {status: 409});
  f.restart('ab'.repeat(32));
  f.observe(state);
  assert.equal((await f.request('overview')).cards.length, 0);
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
  f.restart();
  assert.equal((await f.request('overview')).cards.length, 2);
  f.db.prepare("UPDATE learning_log SET payload=zeroblob(80) WHERE kind='card'").run();
  await assert.rejects(f.request('overview'), {status: 503});
});

test('人工干预可隔离既有样本，篡改目标无法重写预测点，旧版本冲突与拆分按原关联户核验', async t => {
  const f = await fixture(t);
  const result = await f.finish(1);
  const {id, version, condition, text, stance} = result.cards[0];
  const split = await f.request('split', {id, version, condition: {...condition, product: '验收乙'}, text, stance});
  assert.equal(split.cards.length, 2);
  assert.equal(split.cards.find(row => row.id !== id).splitFrom.id, id);
  await assert.rejects(f.request('split', {id, version, condition, text, stance}), {status: 400});
  const {roomToken} = result.sessions[0];
  await assert.rejects(f.request('create', {roomId, roomToken, condition: {...condition, accountId: second, edition: 'standard',
    action: 'pause'}, text, stance}), {status: 400});
  await assert.rejects(f.request('create', {roomId, roomToken, condition, text: '令牌 sk-secret', stance}), {status: 400});
  const snapshot = await f.request('detail', {roomId});
  const excluded = await f.tag(1, {updatedAt: snapshot.session.updatedAt, manual: true, targetCostFen: 50000});
  assert.equal(excluded.health.manual, 1);
  assert.equal(excluded.replay.skipped, 1);
  const current = await f.request('detail', {roomId});
  assert.equal(current.points[0].actual.confounded, true);
  assert.equal(current.points[0].targetCostFen, goal.targetCostFen);
  assert.deepEqual(current.points[0].prediction, snapshot.points[0].prediction);
  assert.equal(excluded.cards.find(row => row.id === id).status, 'paused');
  await assert.rejects(f.tag(1, {manual: false, updatedAt: snapshot.session.updatedAt}), {status: 409});
  await assert.rejects(f.request('pause', {id, version}), {status: 409});
});

test('随机留出仅作用于设置后的新场，同场重启分组不变，撤回后新场不再分组', async t => {
  const f = await fixture(t);
  const first = await f.finish(1);
  const setting = first.settings[0];
  assert.equal(first.sessions[0].trial, null);
  const enabled = await f.request('settings', {roomId, roomToken: setting.roomToken, updatedAt: setting.updatedAt,
    history: true, trial: true});
  assert.equal(enabled.sessions[0].trial, null);
  await assert.rejects(f.request('settings', {roomId, roomToken: setting.roomToken, updatedAt: 0,
    history: true, trial: false}), {status: 409});
  for (let n = 2; n < 7; n++) {
    f.observe(view(n, 5, 1000, 1));
    const tagged = await f.tag(n);
    const group = tagged.sessions[0].trial;
    assert.ok(['control', 'assisted'].includes(group));
    f.restart();
    assert.equal((await f.request('overview')).sessions[0].trial, group);
    f.observe(view(n, 30, 2700, 3, true));
  }
  const trial = await f.request('overview');
  assert.equal(trial.trial.control.rooms + trial.trial.assisted.rooms, 5);
  const {roomToken} = trial.sessions.find(session => session.roomId === roomId);
  await f.request('settings', {roomId, roomToken, updatedAt: trial.settings[0].updatedAt, history: false, trial: false});
  const off = await f.finish(7);
  assert.equal(off.sessions[0].trial, null);
  assert.equal(off.trial.control.rooms + off.trial.assisted.rooms, 5);
});

test('未配对消耗、可疑回传、重叠场次和观测缺口均不生成训练样本', async t => {
  const f = await fixture(t);
  const state = view(1, 5, 1000, 1);
  const room = state.rooms[0];
  f.observe({...state, rooms: [{...room, costBasis: null}]});
  const start = await f.tag(1);
  assert.equal(start.sessions[0].pointCount, 0);
  f.observe({...state, rooms: [room, {...room, roomId: roomNumber(9)}]});
  assert.equal((await f.request('overview')).sessions[0].complete, false);
  const gap = view(1, 10, 1800, 2);
  gap.rooms[0].costBasis = {firstAt: gap.asOf - 30_000, through: gap.asOf - 30_000,
    spendFen: 1000, orderCount: 1, unmatchedSpendFen: 800};
  f.observe(gap);
  assert.equal((await f.request('detail', {roomId})).points.length, 0);
  f.observe(view(1, 12, 1800, 2));
  f.observe(view(1, 30, 3000, 5, true));
  const ended = await f.request('overview');
  assert.equal(ended.cards.length, 0);
  assert.equal(ended.replay.count, 0);
  assert.equal(ended.replay.skipped, 1);
});

test('托管目标派生的整场观察、候选、验证和回放随调控权限同步收回，重新授权后原证据完整', async t => {
  const f = await fixture(t);
  const firstRound = view(1, 4, 700, 1);
  f.observe(firstRound);
  const goal = {targetCostFen: 1212, targetOrders: 99};
  const ticket = f.service.begin({kind: 'managed', room: firstRound.rooms[0], accountId: first, ...goal,
    edition: 'standard', input: '{}'});
  assert.ok(ticket);
  f.observe(view(1, 5, 1000, 1));
  const closed = view(1, 30, 2700, 3, true);
  f.observe(closed);
  const kept = await f.request('overview');
  assert.equal(kept.replay.count, 1);
  assert.equal(kept.cards.length, 1);
  const [card] = kept.cards;
  assert.equal(card.condition.action, 'observe');
  assert.equal(card.condition.accountId, first);
  await assert.rejects(f.request('split', {id: card.id, version: 1, stance: card.stance, text: card.text,
    condition: {...card.condition, accountId: null}}), {status: 400});
  f.observe({...closed, controlAccountIds: []});
  const hidden = await f.request('overview');
  assert.equal(hidden.replay.count, 0);
  assert.deepEqual(hidden.cards, []);
  assert.equal(hidden.sessions[0].targetCostFen, null);
  const detail = await f.request('detail', {roomId});
  assert.deepEqual(detail.points, []);
  assert.deepEqual(detail.decisions, []);
  await assert.rejects(f.request('versions', {id: card.id}), {status: 403});
  f.observe(closed);
  assert.equal((await f.request('detail', {roomId})).points[0].targetCostFen, goal.targetCostFen);
  assert.deepEqual((await f.request('overview')).cards, kept.cards);
});

test('实际下发晚于模型请求，跨入另一窗口后隔离该观察，原操作保留决定、下发与回读时间', async t => {
  const f = await fixture(t);
  const start = view(1, 4.5, 700, 1);
  f.observe(start);
  const ticket = f.service.begin({kind: 'managed', room: start.rooms[0], accountId: first, ...goal,
    edition: 'standard', input: '{}'});
  f.observe(view(1, 5, 1000, 1));
  f.observe(view(1, 5.5, 1100, 1));
  await ticket.compare({action: 'pause', edition: 'standard', index: 1, signal});
  const decidedAt = f.now(), id = '90000000000401', requestId = '90000000000501';
  ticket.record({phase: 'decided', action: 'pause', id, previous: true, next: false, requestId, reason: '核对中'});
  const sentAt = start.rooms[0].startedAt + 6 * minute, observedAt = sentAt + 6000;
  f.observe(view(1, 6.2, 1200, 1));
  f.service.receipt({ok: true, source: 'managed', requestId, state: 'verified', attribution: 'official', previous: true, sentAt, observedAt,
    target: {roomId, accountId: first, edition: 'standard', id, enabled: false}});
  f.observe(view(1, 30, 2700, 3, true));
  const {points, decisions: [row]} = await f.request('detail', {roomId});
  assert.equal(row.phase, 'verified');
  assert.deepEqual([row.at, row.judgedAt, row.decidedAt, row.sentAt, row.receivedAt],
    [start.asOf, decidedAt, decidedAt, sentAt, observedAt]);
  assert.equal(points.find(row => row.action === 'observe').actual.confounded, true);
  assert.equal(points.find(row => row.action === 'pause').actual.confounded, false);
  const result = await f.request('overview');
  assert.equal(result.replay.count, 1);
  assert.equal(result.replay.skipped, 1);
  assert.deepEqual(result.cards.map(row => row.condition.action), ['pause']);
});

test('三类对象的托管金额操作按原请求和前后金额独立核实，重启后仍按动作、对象和金额分别学习', async t => {
  const f = await fixture(t);
  const id = '90000000000401';
  const plans = [
    ['standard', 'budget', 50000, 60001], ['marketing', 'budget', 50000, 60001], ['task', 'budget', 50000, 60001],
    ['standard', 'bid', 2500, 2401], ['marketing', 'bid', 2500, 2401], ['task', 'bid', 2500, 2401],
    ['task', 'bid', 2500, 2402], ['task', 'bid', 2501, 2401], ['task', 'bid', 2401, 2500],
  ];
  for (const [i, [edition, action, previous, next]] of plans.entries()) {
    const n = i + 1, roomId = roomNumber(n), requestId = String(90000000000501 + n);
    const state = view(n, 5, 1000, 1);
    f.observe(state);
    const ticket = f.service.begin({kind: 'managed', room: state.rooms[0], accountId: first, ...goal, edition, input: '{}'});
    const event = {action, edition, previous, next, index: 1};
    assert.deepEqual(await ticket.compare({...event, signal}), {hold: false});
    ticket.record({...event, phase: 'decided', id, requestId, reason: '核对中'});
    const field = action + 'Fen';
    const target = {roomId, accountId: first, edition, id, [field]: next};
    const plan = {target, before: {[field]: previous}, route: 'api', source: 'managed'};
    const receipt = operationTicket({plan: JSON.stringify(plan), state: 'verified', attribution: 'official', requestId,
      createdAt: state.asOf, sentAt: state.asOf, observedAt: state.asOf});
    for (const change of [{previous: previous + 1}, {route: 'browser'}, {target: {...target, [field]: next + 1}},
      {target: {...target, enabled: true}}, {target: {...target, rate: 26}}]) f.service.receipt({...receipt, ...change});
    assert.equal((await f.request('detail', {roomId})).decisions[0].phase, 'decided');
    f.service.receipt(receipt);
    f.service.receipt(receipt);
    f.observe(view(n, 30, 2700, 3, true));
    f.restart();
    const {decisions, points} = await f.request('detail', {roomId});
    assert.equal(decisions.length, 1);
    const [row] = decisions;
    assert.deepEqual([row.action, row.kind, row.route, row.previous, row.next, row.phase],
      [action, 'managed', 'api', previous, next, 'verified']);
    if (next < previous) assert.match(row.comparison, /下调不等待历史复核/u);
    const point = points.find(item => item.id === row.pointId);
    assert.deepEqual([point.action, point.edition, point.previousFen, point.nextFen, point.actual.confounded, point.rateDelta],
      [action, edition, previous, next, false, undefined]);
  }
  const {cards, warning} = await f.request('overview');
  assert.equal(warning, null);
  assert.equal(cards.length, plans.length);
  assert.ok(cards.every(row => row.independent === 0 && /预算|出价/u.test(row.text) && !/百分点/u.test(row.text)));
});

test('人工金额回执与启停、调幅分别记账，缺少字段、金额无效或动作混合时不生成决策', async t => {
  const f = await fixture(t);
  f.observe(view(1, 5, 1000, 1));
  await f.tag(1);
  const target = {roomId, accountId: first, edition: 'task', id: '90000000000401'};
  let request = 90000000000501;
  function send(fields, previous) {
    const plan = {target: {...target, ...fields}, before: previous, route: 'api', source: 'manual'};
    f.service.receipt(operationTicket({plan: JSON.stringify(plan), state: 'verified', requestId: String(request++),
      createdAt: f.now(), sentAt: f.now(), observedAt: f.now()}));
  }
  for (const fields of [{}, {budgetFen: 1, bidFen: 2}, {enabled: true, bidFen: 2}, {rate: 35, budgetFen: 1},
    {budgetFen: false}, {bidFen: 25.1}, {budgetFen: 0}, {bidFen: 100}]) send(fields, {bidFen: 100, budgetFen: 50});
  send({budgetFen: 12345}, {budgetFen: 12000});
  send({bidFen: 35}, {bidFen: 30});
  send({rate: 35}, {rate: 30});
  send({enabled: false}, {enabled: true});
  const {decisions, session} = await f.request('detail', {roomId});
  assert.equal(session.manual, true);
  assert.deepEqual(decisions.map(row => [row.kind, row.action, row.previous, row.next]), [
    ['manual', 'pause', true, false], ['manual', 'adjust', 30, 35],
    ['manual', 'bid', 30, 35], ['manual', 'budget', 12000, 12345],
  ]);
});

test('已核实的下播证据在采集暂缺或不具备更晚业务时间的冲突回复中保留，人工暂停不自动恢复', async t => {
  const f = await fixture(t);
  const result = await f.finish(1);
  const [card] = result.cards;
  const absent = view(1, 31, 2700, 3, true);
  Object.assign(absent.rooms[0], {partial: true, costBasis: null});
  f.observe(absent);
  assert.equal((await f.request('overview')).sessions[0].evidenceAt, result.sessions[0].evidenceAt);
  f.observe(view(1, 32, 2700, 3, true));
  const same = await f.request('overview');
  assert.equal(same.cards[0].mode, 'auto');
  assert.equal(same.cards[0].version, 1);
  const clash = view(1, 33, 2700, 2, true);
  clash.rooms[0].ordersAt = result.sessions[0].ordersAt;
  f.observe(clash);
  const unchanged = await f.request('overview');
  assert.equal(unchanged.health.corrected, 0);
  assert.equal(unchanged.sessions[0].orderCount, 3);
  await f.request('pause', {id: card.id, version: 1});
  f.observe(view(1, 34, 2700, 3, true));
  assert.equal((await f.request('overview')).cards[0].mode, 'paused');
});

test('换班沿用抖音号和平台主播编号，按名册绑定隔离设置、对照分组与历史，兼容仅有公开标签的旧中心', async t => {
  for (const legacy of [true, false]) {
    const f = await fixture(t);
    const capture = (n, end) => {
      const value = end ? view(n, 30, 2700, 3, true) : view(n, 5, 1000, 1);
      if (!legacy) value.rooms[0].learningKey = (n < 5 ? 'a' : 'b').repeat(64);
      else value.rooms[0].anchorName = n < 5 ? '换班甲方' : '换班乙方';
      f.observe(value);
    };
    for (let n = 1; n <= 4; n++) {
      capture(n, false);
      await f.tag(n);
      capture(n, true);
    }
    const {session} = await f.request('detail', {roomId});
    await f.request('settings', {roomId, roomToken: session.roomToken, updatedAt: 0, history: true, trial: true});
    capture(5, false);
    const current = await f.tag(5);
    assert.equal(current.settings.length, 2);
    assert.equal(current.settings.find(row => row.roomId === roomNumber(5)).history, false);
    assert.equal(current.sessions[0].trial, null);
    assert.equal(current.sessions[0].latestPoint.prediction.cases, 0);
    assert.deepEqual(current.sessions[0].latestPoint.prediction.cards, []);
    assert.equal(JSON.stringify(current).includes('a'.repeat(64)), false);
  }
});

test('恢复或归档前的历史版本按生效期间重建评分，后续成熟样本不能提升旧版本资格', async t => {
  const f = await fixture(t);
  const {cards: [first]} = await f.finish(1);
  f.observe(view(1, 35, 2700, 3, true));
  await f.request('archive', {id: first.id, version: 1});
  for (let n = 2; n <= 5; n++) await f.finish(n);
  const {versions} = await f.request('versions', {id: first.id});
  assert.equal(versions.length, 2);
  assert.equal(versions[0].status, 'archived');
  assert.equal(versions[1].eligible, false);
  assert.equal(versions[1].status, 'candidate');
  assert.equal(versions[1].independent, 0);
  assert.equal(versions[1].replacedAt, versions[0].updatedAt);
});

test('跨日空回执轮换补查，重启仍记住已查日期，未核实身份的旧归档不可建卡或开启历史辅助', async t => {
  const f = await fixture(t);
  f.observe(view(1, 5, 1000, 1));
  f.observe(view(2, 5, 1000, 1));
  f.observe(view(3, 5, 1000, 1));
  assert.equal(f.service.recoveryDay(), '2026-10-03');
  f.restart();
  f.observe(view(3, 20, 1000, 1));
  assert.equal(f.service.recoveryDay(), '2026-10-02');
  const archive = view(0, 30, 2700, 3, true).rooms[0];
  delete archive.anchorId;
  const records = {day: '2026-10-01', asOf: f.now(), rows: [archive], truncated: false};
  f.service.recordArchive(records);
  const detail = await f.request('detail', {roomId: archive.roomId});
  assert.partialDeepStrictEqual(detail.session, {identified: false, mature: false, complete: false, paired: null,
    orderCount: 3, sessionSpendFen: 2700});
  assert.deepEqual((await f.request('overview')).cards, []);
  const {roomToken} = detail.session;
  await assert.rejects(f.request('settings', {roomId: archive.roomId, roomToken, updatedAt: 0, history: true}), {status: 403});
  const condition = {...goal, accountId: null, edition: 'room', action: 'observe', stage: 'opening', band: 'within',
    product: '', promotion: false};
  await assert.rejects(f.request('create', {roomId: archive.roomId, roomToken, condition,
    stance: 'within', text: '待核对的历史规则'}), {status: 409});
  f.service.recordArchive({...records, rows: [], truncated: true});
  assert.partialDeepStrictEqual((await f.request('detail', {roomId: archive.roomId})).session,
    {identified: false, mature: false, complete: false, paired: null, orderCount: 3, sessionSpendFen: 2700});
  f.service.recordArchive({...records, rows: []});
  await assert.rejects(f.request('detail', {roomId: archive.roomId}), {status: 403});
  f.service.recordArchive({...records, rows: [{...archive, observedAt: archive.observedAt - 1}]});
  await assert.rejects(f.request('detail', {roomId: archive.roomId}), {status: 403});
  f.service.recordArchive(records);
  assert.equal((await f.request('detail', {roomId: archive.roomId})).session.identified, false);
});

test('完整归档撤回后，晚到的较早回执不能恢复场次和实单，重启后仍然生效', async t => {
  const f = await fixture(t);
  const state = {...view(1, 5, 1000, 1), rooms: []};
  f.observe(state);
  const room = view(0, 30, 2700, 3, true).rooms[0];
  const receipt = {day: '2026-10-01', asOf: f.now() - 1000, rows: [room], truncated: false};
  f.service.recordArchive(receipt);
  assert.equal((await f.request('detail', {roomId: room.roomId})).session.orderCount, 3);
  f.service.recordArchive({...receipt, asOf: f.now(), rows: []});
  await assert.rejects(f.request('detail', {roomId: room.roomId}), {status: 403});
  for (const restart of [false, true]) {
    if (restart) f.restart();
    f.observe(state);
    f.service.recordArchive(receipt);
    assert.deepEqual((await f.request('overview')).sessions, []);
    await assert.rejects(f.request('detail', {roomId: room.roomId}), {status: 403});
  }
});

test('较新的完整空归档先到时，重启后也不能由较早回执导入未见场次', async t => {
  const f = await fixture(t);
  const state = {...view(1, 5, 1000, 1), rooms: []};
  f.observe(state);
  const empty = {day: '2026-10-01', asOf: f.now(), rows: [], truncated: false};
  f.service.recordArchive(empty);
  f.restart();
  f.observe(state);
  const room = view(0, 30, 2700, 3, true).rooms[0];
  f.service.recordArchive({...empty, asOf: f.now() - 1, rows: [room]});
  assert.deepEqual((await f.request('overview')).sessions, []);
});

test('按中心时间更新和撤回，截断回执只保护已确认场次，同一房间重新绑定后不接收旧身份的晚到订正', async t => {
  const f = await fixture(t);
  const state = {...view(1, 5, 1000, 1), rooms: []};
  f.observe(state);
  const a = {...view(0, 30, 2700, 3, true).rooms[0], learningKey: 'a'.repeat(64)};
  const b = {...a, roomId: roomNumber(3)};
  const receive = (delay, rows, truncated = false) =>
    f.service.recordArchive({day: '2026-10-01', asOf: f.now() - delay, rows, truncated});
  receive(900, [a, b]);
  await f.tag(0);
  receive(800, [b]);
  await assert.rejects(f.request('detail', {roomId: a.roomId}), {status: 403});
  const updated = {...view(0, 31, 2800, 4, true).rooms[0], learningKey: 'b'.repeat(64)};
  receive(700, [updated, b]);
  const first = await f.request('detail', {roomId: a.roomId});
  assert.equal(first.session.orderCount, 4);
  assert.equal(first.session.note, '');
  receive(500, [updated], true);
  const stale = {...view(0, 32, 2900, 5, true).rooms[0], learningKey: a.learningKey};
  receive(600, [stale]);
  f.restart();
  f.observe(state);
  assert.deepEqual((await f.request('detail', {roomId: a.roomId})).session, first.session);
  await assert.rejects(f.request('detail', {roomId: b.roomId}), {status: 403});
  receive(550, []);
  assert.equal((await f.request('detail', {roomId: a.roomId})).session.orderCount, 4);
  receive(400, []);
  await assert.rejects(f.request('detail', {roomId: a.roomId}), {status: 403});
  receive(450, [stale], true);
  await assert.rejects(f.request('detail', {roomId: a.roomId}), {status: 403});
  receive(400, [updated]);
  assert.deepEqual((await f.request('detail', {roomId: a.roomId})).session, first.session);
  const store = createLearningStore({db: f.db, scope});
  assert.equal(store.get('withdrawal', a.roomId).asOf, f.now() - 400);
  assert.equal(store.get('withdrawal', a.roomId).binding, store.get('session', a.roomId).binding);
});

test('成熟归档去重仍推进观测时间，同刻冲突不能恢复或换绑，较新的有效读数可以恢复', async t => {
  const f = await fixture(t);
  f.observe({...view(1, 5, 1000, 1), rooms: []});
  const room = {...view(0, 30, 2700, 3, true).rooms[0], learningKey: 'a'.repeat(64)};
  const recent = {...room, ordersAt: room.ordersAt + minute, observedAt: room.observedAt + minute};
  const receive = (delay, rows) => f.service.recordArchive({day: '2026-10-01', asOf: f.now() - delay, rows, truncated: false});
  receive(400, [room]);
  await f.tag(0);
  receive(300, [recent]);
  receive(300, [{...recent, learningKey: 'b'.repeat(64)}]);
  const before = await f.request('detail', {roomId: room.roomId});
  assert.equal(before.eventCount, 1);
  assert.ok(before.session.note);
  receive(200, []);
  receive(200, [room]);
  receive(200, [{...recent, orderCount: 4}]);
  await assert.rejects(f.request('detail', {roomId: room.roomId}), {status: 403});
  receive(100, [{...recent, ordersAt: recent.ordersAt + 1, orderCount: 4}]);
  const updated = await f.request('detail', {roomId: room.roomId});
  assert.equal(updated.session.orderCount, 4);
  assert.equal(updated.eventCount, 2);
  assert.equal(createLearningStore({db: f.db, scope}).list('confirmed', {versions: true}).length, 1);
});

test('非完整、无效和跨日未结算的归档不按缺席撤回，也不覆盖完整回执时间', async t => {
  const f = await fixture(t);
  f.observe({...view(1, 5, 1000, 1), rooms: []});
  const room = view(0, 30, 2700, 3, true).rooms[0];
  const receipt = {day: '2026-10-01', asOf: f.now(), rows: [], truncated: false};
  f.service.recordArchive({...receipt, asOf: f.now() - 500, rows: [room]});
  const other = {...room, roomId: roomNumber(2)};
  for (const changes of [{truncated: true}, {truncated: undefined}, {asOf: f.now() + 1}, {asOf: null},
    {ok: false}, {partial: true}, {complete: false}, {rows: [other, other]}, {rows: [{...other, orderCount: null}]},
    {rows: [{...other, learningKey: 'invalid'}]}, {rows: [{...other, partial: true}]},
    {rows: [{...other, ordersAt: f.now() + 1}]}, {rows: [view(1, 30, 2700, 3, true).rooms[0]]}]) {
    f.service.recordArchive({...receipt, ...changes});
  }
  assert.deepEqual((await f.request('overview')).sessions.map(row => row.roomId), [room.roomId]);
  f.service.recordArchive({...receipt, asOf: f.now() - 100});
  assert.deepEqual((await f.request('overview')).sessions, []);
});

test('北京午夜前出具的当日空回执在跨日后送达，不能代替次日的完整复核', async t => {
  const f = await fixture(t);
  f.observe({...view(0, 16 * 60 + 1, 1000, 1), rooms: []});
  const empty = {day: '2026-10-01', asOf: f.now(), rows: [], truncated: false};
  f.service.recordArchive({...empty, asOf: f.now() - 3 * minute, rows: view(0, 30, 2700, 3, true).rooms});
  f.service.recordArchive({...empty, asOf: f.now() - 2 * minute});
  assert.equal((await f.request('overview')).sessions.length, 1);
  f.service.recordArchive(empty);
  assert.deepEqual((await f.request('overview')).sessions, []);
});

test('完整回执按北京下播日隔离，当日空回执不撤回，重复核对仅保留最近三十个日期', async t => {
  const f = await fixture(t);
  const room = view(0, 30, 2700, 3, true).rooms[0];
  for (const field of ['startedAt', 'endedAt', 'observedAt', 'ordersAt']) room[field] += (16 * 60 - 5) * minute;
  f.observe({...view(1, 5, 1000, 1), rooms: []});
  const empty = {day: '2026-10-02', asOf: f.now(), rows: [], truncated: false};
  f.service.recordArchive({...empty, day: '2026-10-01'});
  f.service.recordArchive({...empty, asOf: f.now() - 1, rows: [room]});
  f.service.recordArchive(empty);
  assert.equal((await f.request('detail', {roomId: room.roomId})).session.orderCount, 3);
  for (let n = 2; n <= 33; n++) {
    f.observe({...view(n, 5, 1000, 1), rooms: []});
    const dayBefore = beijingDay(f.now() - day);
    f.service.recordArchive({...empty, day: dayBefore, asOf: f.now() - 1});
    f.service.recordArchive({...empty, day: dayBefore, asOf: f.now()});
  }
  await assert.rejects(f.request('detail', {roomId: room.roomId}), {status: 403});
  const days = createLearningStore({db: f.db, scope}).list('archiveDay', {versions: true});
  assert.equal(days.length, 30);
  assert.equal(new Set(days.map(row => row.day)).size, 30);
  assert.ok(days.every(row => row.day >= beijingDay(f.now() - 30 * day)));
});

test('未获归档确认的本机场次不撤回，已确认场次撤回后经验、样本和新预测均排除来源，重新确认可恢复', async t => {
  const f = await fixture(t);
  const result = await f.finish(1);
  const [card] = result.cards;
  f.observe(view(2, 5, 1000, 1));
  const start = await f.tag(2);
  assert.equal(start.sessions[0].latestPoint.prediction.cases, 1);
  const room = view(1, 30, 2700, 3, true).rooms[0];
  const empty = {day: '2026-10-02', asOf: f.now() - 300, rows: [], truncated: false};
  f.service.recordArchive(empty);
  assert.equal((await f.request('overview')).cards[0].id, card.id);
  f.service.recordArchive({...empty, asOf: f.now() - 200, rows: [room]});
  f.service.recordArchive({...empty, asOf: f.now() - 100});
  const pending = await f.request('overview');
  assert.deepEqual(pending.cards, []);
  assert.equal(pending.replay.count, 0);
  await assert.rejects(f.request('versions', {id: card.id}), {status: 403});
  f.observe(view(2, 15, 1000, 1));
  const next = (await f.request('overview')).sessions[0].latestPoint.prediction;
  assert.equal(next.cases, 0);
  assert.deepEqual(next.cards, []);
  f.service.recordArchive({...empty, asOf: f.now(), rows: [room]});
  f.observe(view(2, 25, 1000, 1));
  const restored = await f.request('overview');
  assert.equal(restored.cards[0].id, card.id);
  assert.equal(restored.sessions[0].latestPoint.prediction.cases, 1);
});

test('仅实时下播的成熟场次连续两次未获归档确认后暂停学习，迟到回执不能解除，核实后原证据可恢复', async t => {
  const f = await fixture(t);
  const {cards: [card]} = await f.finish(1);
  const source = view(1, 30, 2700, 3, true).rooms[0];
  const state = view(2, 5, 1000, 1);
  f.observe(state);
  const start = await f.tag(2);
  assert.equal(start.sessions[0].latestPoint.prediction.cases, 1);
  const before = await f.request('detail', {roomId});
  const empty = {day: beijingDay(source.endedAt), asOf: f.now() - 500, rows: [], truncated: false};
  f.service.recordArchive(empty);
  f.service.recordArchive(empty);
  f.service.recordArchive({...empty, asOf: f.now() - 600});
  f.service.recordArchive({...empty, asOf: f.now() - 400, truncated: true});
  assert.equal((await f.request('overview')).cards[0].id, card.id);
  f.restart();
  f.observe(state);
  f.service.recordArchive({...empty, asOf: f.now() - 200});
  const suspended = await f.request('overview');
  assert.deepEqual(suspended.cards, []);
  assert.equal(suspended.health.mature, 0);
  assert.equal(suspended.replay.count, 0);
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
  await assert.rejects(f.request('versions', {id: card.id}), {status: 403});
  await assert.rejects(f.request('create', {roomId, roomToken: before.session.roomToken, text: '未确认来源不得建卡',
    stance: card.stance, condition: card.condition}), {status: 403});
  f.restart();
  f.observe(state);
  f.service.recordArchive({...empty, asOf: f.now() - 300, rows: [source]});
  f.service.recordArchive({...empty, asOf: f.now() - 100, rows: [{...source, ordersAt: source.ordersAt - 1}]});
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
  f.observe(view(2, 15, 1000, 1));
  const next = (await f.request('overview')).sessions[0].latestPoint.prediction;
  assert.equal(next.cases, 0);
  assert.deepEqual(next.cards, []);
  f.service.recordArchive({...empty, asOf: f.now(), rows: [source]});
  const restored = await f.request('detail', {roomId});
  assert.deepEqual(restored.events, before.events);
  assert.deepEqual(restored.points, before.points);
  assert.equal(restored.session.note, before.session.note);
  f.observe(view(2, 25, 1000, 1));
  const result = await f.request('overview');
  assert.equal(result.cards[0].id, card.id);
  assert.equal(result.sessions[0].latestPoint.prediction.cases, 1);
});

test('首次缺席后十五分钟可补查，目录缺户、权限变化或新实时订正后要重新核对两次', async t => {
  const f = await fixture(t);
  await f.finish(1);
  const priorDay = beijingDay(epoch + day);
  const empty = () => f.service.recordArchive({day: priorDay, asOf: f.now(), rows: [], truncated: false});
  const state = elapsed => ({...view(2, elapsed, 0, 0), rooms: []});
  f.observe(state(1));
  assert.equal(f.service.recoveryDay(), priorDay);
  empty();
  f.restart();
  f.observe(state(15));
  assert.equal(f.service.recoveryDay(), undefined);
  f.observe({...state(16), accounts: state(16).accounts.slice(0, 1)});
  empty();
  f.observe(state(17));
  assert.equal(f.service.recoveryDay(), priorDay);
  empty();
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
  f.observe({...state(18), controlAccountIds: []});
  empty();
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
  const corrected = view(1, 1440 + 19, 2700, 4, true);
  f.observe({...corrected, controlAccountIds: []});
  empty();
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 4);
  f.observe({...state(20), controlAccountIds: []});
  empty();
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
});

test('未获确认的独立样本暂停后，其他场次的经验失去推荐资格，重新核实恢复原评分', async t => {
  const f = await fixture(t);
  for (let n = 1; n <= 4; n++) await f.finish(n);
  const {cards: [card]} = await f.request('overview');
  assert.equal(card.eligible, true);
  assert.equal(card.support, 3);
  const source = view(3, 30, 2700, 3, true).rooms[0];
  const empty = {day: beijingDay(source.endedAt), asOf: f.now() - 2000, rows: [], truncated: false};
  f.service.recordArchive(empty);
  f.service.recordArchive({...empty, asOf: f.now() - 1000});
  const current = await f.request('overview');
  assert.equal(current.cards[0].id, card.id);
  assert.equal(current.cards[0].support, 2);
  assert.equal(current.cards[0].eligible, false);
  assert.equal(current.replay.count, 3);
  f.service.recordArchive({...empty, asOf: f.now(), rows: [source]});
  assert.deepEqual((await f.request('overview')).cards[0], card);
});

test('当日、过期、截断及超出三十日范围的空回执均不计入未确认场次的缺席次数', async t => {
  const f = await fixture(t);
  await f.finish(1);
  const sourceDay = beijingDay(f.now());
  const empty = (delay, truncated) => f.service.recordArchive({day: sourceDay, asOf: f.now() - delay, rows: [], truncated});
  empty(10, false);
  empty(0, false);
  f.observe(view(2, 5, 1000, 1));
  empty(300_001, false);
  empty(300_000, false);
  empty(10, true);
  empty(0, true);
  f.observe(view(31, 5, 1000, 1));
  empty(10, false);
  empty(0, false);
  assert.equal(createLearningStore({db: f.db, scope}).get('withdrawal', roomId), null);
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
});

test('旧库无归档标记的记录保持可见，旧版撤回以本机保存时间阻止延迟回执，更新后可恢复', async t => {
  const f = await fixture(t);
  await f.finish(1);
  const store = createLearningStore({db: f.db, scope});
  const legacy = store.get('session', roomId);
  delete legacy.source;
  delete legacy.identified;
  store.transaction(() => store.append('session', roomId, legacy, f.now()));
  const state = {...view(2, 5, 1000, 1), rooms: []};
  f.restart();
  f.observe(state);
  const empty = {day: '2026-10-02', asOf: f.now() - 500, rows: [], truncated: false};
  f.service.recordArchive(empty);
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
  f.service.recordArchive({...empty, asOf: f.now() - 450});
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
  const old = createLearningStore({db: f.db, scope});
  assert.equal(old.get('withdrawal', roomId), null);
  old.transaction(() => {
    old.append('confirmed', roomId, {roomId, binding: legacy.binding}, f.now() - 400);
    old.append('withdrawal', roomId, {roomId, binding: legacy.binding, active: true}, f.now() - 300);
  });
  f.restart();
  f.observe(state);
  const rows = view(1, 30, 2700, 3, true).rooms;
  f.service.recordArchive({...empty, rows, asOf: f.now() - 350});
  await assert.rejects(f.request('detail', {roomId}), {status: 403});
  f.service.recordArchive({...empty, rows, asOf: f.now() - 250});
  assert.equal((await f.request('detail', {roomId})).session.orderCount, 3);
});

test('较早的中心视图不能用相同观测时刻覆盖新绑定，被拒绝的请求无法沿用其他请求的目录权限', async t => {
  const f = await fixture(t);
  const prior = view(1, 5, 1000, 1);
  prior.rooms[0].learningKey = 'a'.repeat(64);
  const current = {...prior, asOf: prior.asOf + 1000, rooms: [{...prior.rooms[0], learningKey: 'b'.repeat(64)}]};
  f.observe(prior);
  f.observe(current);
  await f.tag(1);
  const known = await f.request('detail', {roomId});
  assert.ok(known.session.note);
  for (const restart of [false, true]) {
    if (restart) f.restart();
    await assert.rejects(f.service.request({action: 'detail', roomId}, {view: prior, signal}), {status: 409});
    assert.equal(f.service.activity(current, roomId), null);
    assert.equal(f.service.saveGoal(roomId, {targetCostFen: 9000, targetOrders: 1}), undefined);
    assert.throws(() => f.service.observe(prior), {status: 409});
    assert.deepEqual(await f.request('detail', {roomId}), known);
  }
  const other = createLearning({db: f.db, now: f.now, scope, demo: false});
  other.observe(current);
  f.observe({...current, asOf: current.asOf + 1000, rooms: [], health: {...current.health, ordersEnabled: false}});
  other.recordArchive({day: beijingDay(f.now() - day), asOf: f.now(), rows: [], truncated: false});
  assert.equal(other.activity(current, roomId), null);
  f.restart();
  assert.throws(() => f.service.observe(current), {status: 409});
  assert.deepEqual((await f.request('overview')).sessions, []);
  const store = createLearningStore({db: f.db, scope});
  assert.deepEqual(store.list('directory', {versions: true}), [{asOf: f.now()}]);
});

test('同一核算截止的补单回测在初次读数时冻结，有三个独立先例才评价误报和漏报', async t => {
  const f = await fixture(t);
  for (let n = 1; n <= 5; n++) {
    f.observe(view(n, 5, 100, 0));
    await f.tag(n);
    f.observe(view(n, 15, 1800, 0, true));
    const pending = await f.request('overview');
    assert.equal(pending.diagnostics.delayReplay.pending, 1);
    f.observe(view(n, 30, 1800, n === 5 ? 0 : 2, true));
  }
  const result = (await f.request('overview')).diagnostics.delayReplay;
  assert.equal(result.insufficient, 3);
  assert.equal(result.count, 2);
  assert.equal(result.resolved, 1);
  assert.deepEqual(result.scores.baseline, {falseAlarms: 1, misses: 0});
  assert.deepEqual(result.scores.similar, {falseAlarms: 0, misses: 1});
  assert.deepEqual(result.scores.knowledge, {falseAlarms: 0, misses: 1});
  f.observe(view(5, 36, 1800, 2, true));
  const corrected = (await f.request('overview')).diagnostics.delayReplay;
  assert.equal(corrected.count, 2);
  assert.deepEqual(corrected.scores.knowledge, {falseAlarms: 0, misses: 0});
  f.observe(view(6, 5, 100, 0));
  await f.tag(6, {promotion: true});
  f.observe(view(6, 15, 1800, 0, true));
  f.observe(view(6, 30, 1800, 2, true));
  assert.equal((await f.request('overview')).diagnostics.delayReplay.insufficient, 4);
  f.observe(view(6, 40, 2200, 2, true));
  assert.deepEqual((await f.request('overview')).diagnostics.delayReplay, corrected);
});

test('整场托管按实际选中的协投户记录动作，维持整场时不归入任何单户', async t => {
  const f = await fixture(t);
  const state = {...view(1, 5, 1000, 1), controlAccountIds: accountIds};
  f.observe(state);
  const begin = () => f.service.begin({kind: 'managed', room: state.rooms[0], accountId: null, ...goal,
    edition: 'mixed', input: '{}'});
  for (const event of [
    {action: 'pause', accountId: second, edition: 'standard', index: 3, id: '600012345', previous: true, next: false},
    {action: 'hold', accountId: null, edition: 'mixed', index: null, id: null, previous: null, next: null},
    {action: 'create', accountId: second, edition: 'marketing', index: 1, id: '600012346', previous: null, next: false},
  ]) {
    const ticket = begin();
    ticket.primary({text: JSON.stringify({action: event.action})}, event);
    assert.deepEqual(await ticket.compare({...event, signal}), {hold: false});
    const hold = event.action === 'hold';
    ticket.record({...event, phase: hold ? 'hold' : 'verified', requestId: hold ? null : event.id, reason: '整场判断'});
  }
  const {decisions} = await f.request('detail', {roomId});
  assert.equal(decisions.length, 3);
  for (const row of decisions) {
    assert.equal(row.accountId, row.action === 'hold' ? null : second);
    assert.equal(row.kind, row.action === 'create' ? 'creation' : 'managed');
  }
  assert.throws(() => begin().primary({text: '{}'}, {action: 'pause', accountId: '9999999'}), {status: 409});
});
