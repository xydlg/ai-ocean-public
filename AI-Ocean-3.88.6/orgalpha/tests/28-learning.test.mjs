import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {analysisRequestContent, buildAnalysis} from '../src/orgalpha/client-analysis.mjs';
import {sharedCardProof} from '../src/orgalpha/experience-reader.mjs';
import {createLearning} from '../src/orgalpha/learning.mjs';
import {createLearningStore} from '../src/orgalpha/learning-store.mjs';
import {experimentRequests, experimentResult} from '../src/orgalpha/learning-experiment.mjs';
import {operatorEvidence} from '../src/orgalpha/learning-operator-windows.mjs';
import {reviewRequest, reviewResult} from '../src/orgalpha/learning-model.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';

const base = Date.UTC(2026, 10, 1, 4);
const minute = 60_000, day = 1440 * minute;
const scope = '6'.repeat(64);
const accountIds = ['900000001', '900000002'];
const anchorId = '910000001', awemeId = '归因测试甲', anchorName = '合成主播甲';
const id = n => String(920000000 + n);
const signal = new AbortController().signal;
const settings = {mode: 'auto', ordersEnabled: false, adScope: 'room', targetCostFen: 1000, targetCount: 4};

function snapshot(n, elapsed, paid, fen, end) {
  const startedAt = base + n * day, at = startedAt + elapsed * minute;
  const room = {company: 'orgalpha', roomId: id(n), anchorId, awemeId, accountIds, anchorName, startedAt,
    endedAt: end ? startedAt + 15 * minute : null, status: end ? 'END' : 'LIVING', observedAt: at,
    adEligible: true, dataIssue: 'binding', partial: true, orderCount: null, ordersAt: null, costBasis: null,
    learningKey: null, sessionSpendFen: null, adSamples: accountIds.map(accountId => ({accountId, at, paid, fen}))};
  room.orderAnalysis = resolveOrderAnalysis(room, settings, at);
  assert.equal(room.orderAnalysis.source, 'ad');
  return {version: '2.0', company: 'orgalpha', asOf: at, controlAccountIds: accountIds,
    accounts: accountIds.map(accountId => ({accountId, company: 'orgalpha', awemes: [{awemeId}]})),
    rooms: [room], health: {directoryReady: true, directoryAt: at, ordersEnabled: false,
      knowledge: {local: true, admin: true, read: true, revision: '4'.repeat(64)}}};
}

function workspace(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let state = snapshot(1, 5, 1, 1000, false);
  const now = () => state.asOf;
  const create = owner => createLearning({db, scope: owner, now, demo: false});
  const service = create(scope);
  const store = createLearningStore({db, scope});
  function observe(next) {
    state = next;
    service.observe(state);
  }
  function request(action, fields) {
    return service.request({action, ...fields}, {view: state, signal});
  }
  function finish(n) {
    observe(snapshot(n, 5, 1, 1000, false));
    observe(snapshot(n, 15, 4, 3400, true));
    observe(snapshot(n, 30, 4, 3400, true));
  }
  function begin(options) {
    const room = state.rooms[0];
    return service.begin({room, kind: 'analysis', model: 'local-test', accountId: null, edition: 'room',
      input: JSON.stringify({orderAnalysis: {...room.orderAnalysis, reason: '采用整场广告归因付费次数'},
        投手经验: ['不应复用的历史'], 本场实单数: 77777, 经营目标: '仅本场使用'}), ...options});
  }
  return {db, store, service, create, begin, observe, request, finish, get state() {return state;}};
}

test('同场完整广告归因独立核算，多户同值只计一次，实单字段、跨公司和权限变化均隔离', async t => {
  const f = workspace(t);
  const state = f.state, room = state.rooms[0];
  Object.assign(room, {orderCount: 77777, sessionSpendFen: 88888, ordersAt: state.asOf, ordersPartial: true,
    costBasis: {orderCount: 77777, spendFen: 88888}});
  const first = await f.request('overview');
  assert.equal(first.source, 'ad');
  assert.equal(first.scope, 'room');
  const [live] = first.sessions;
  assert.equal(live.sourceMetric, 'ad');
  assert.equal(live.paired.orderCount, 1);
  assert.equal(live.sessionSpendFen, 1000);
  assert.equal(live.targetOrders, 4);
  assert.equal(live.pointCount, 1);
  assert.equal(live.learningKey, undefined);
  assert.doesNotMatch(JSON.stringify(first), /77777|88888|企业乙|实单/u);
  assert.equal(first.settings[0].history, false);
  assert.equal(first.settings[0].trial, false);
  assert.equal(f.store.list('session').length, 1);
  assert.ok(f.db.prepare('SELECT payload FROM learning_log').all().every(row => !Buffer.from(row.payload).includes(anchorName)));
  assert.throws(() => f.service.observe({...state, company: 'orgbravo'}), {status: 409});
  assert.equal(f.begin({history: true}), undefined);
  assert.throws(() => f.service.observe({...state, health: {...state.health,
    knowledge: {...state.health.knowledge, admin: false, local: false}}}), {status: 403});
  const limited = {...state, rooms: [], accounts: state.accounts.slice(1), controlAccountIds: []};
  await assert.rejects(f.service.request({action: 'detail', roomId: room.roomId}, {view: limited, signal}), {status: 403});
  const other = f.create('9'.repeat(64));
  const another = await other.request({action: 'overview'}, {view: {...state, rooms: []}, signal});
  assert.equal(another.sessions.length, 0);
  const restart = await f.create(scope).request({action: 'overview'}, {view: state, signal});
  assert.equal(restart.sessions[0].pointCount, 1);
});

test('缺户、观测期、错源、错时、回退及无效目录不进入验证，也不沿用旧快照', async t => {
  const f = workspace(t);
  f.observe(f.state);
  const [prior] = f.state.rooms;
  const {orderAnalysis: a} = prior;
  for (const patch of [{company: 'orgbravo'}, {adEligible: false}, {adConflict: true}, {reportRegressed: true},
    {incomplete: true}, {overlap: true}, {mixed: true}, {dataIssue: 'coverage'},
    ...[{source: 'crm'}, {scope: 'window', targetCostFen: null, targetCount: null}, {covered: 1},
      {from: a.from + 1}, {through: a.through + 1}, {costFen: 99}, {count: null}].map(fields =>
      ({orderAnalysis: {...a, ...fields}}))]) {
    const view = {...f.state, rooms: [{...prior, ...patch}]};
    const {sessions} = await f.service.request({action: 'overview'}, {view, signal});
    assert.equal(sessions.length, 0, JSON.stringify(patch));
    assert.equal(f.begin({history: true}), undefined);
  }
  for (const view of [{...f.state, health: {...f.state.health, ordersEnabled: true}},
    {...f.state, rooms: [prior, structuredClone(prior)]},
    {...f.state, accounts: f.state.accounts.map(row => ({...row, company: 'orgbravo'}))}]) {
    const result = await f.service.request({action: 'overview'}, {view, signal});
    assert.equal(result.sessions.length, 0);
  }
  assert.equal(f.store.list('session', {versions: true}).length, 1);
});

test('观察、下播、成熟、订正按真实 SQLite 记录推进，脱敏复盘只引用核实窗口', async t => {
  const f = workspace(t);
  f.observe(f.state);
  const ticket = f.begin({});
  assert.ok(ticket);
  assert.equal(ticket.canReferenceReviews(), false);
  assert.equal(ticket.canReferencePatterns(), false);
  assert.doesNotMatch(ticket.analysisInput, /不应复用|77777|仅本场使用/u);
  assert.match(ticket.instructions('仅分析本场。'), /广告归因付费/u);
  await ticket.compare({action: 'observe', index: null, edition: 'room', signal});
  ticket.record({action: 'observe', phase: 'observed', reason: anchorName});
  f.observe(snapshot(1, 15, 4, 3400, true));
  const pending = await f.request('overview');
  assert.equal(pending.health.mature, 0);
  assert.equal(pending.cards.length, 0);
  f.observe(snapshot(1, 30, 4, 3400, true));
  const overview = await f.request('replay');
  assert.equal(overview.health.mature, 1);
  assert.equal(overview.cards.length, 1);
  assert.equal(overview.patterns[0].orders, 4);
  assert.equal(overview.patterns[0].costFen, 850);
  const detail = await f.request('detail', {roomId: id(1)});
  assert.equal(detail.points[0].actual.orders, 3);
  assert.equal(detail.points[0].actual.spendFen, 2400);
  assert.equal(detail.points[0].actual.confounded, false);
  assert.doesNotMatch(JSON.stringify(detail.decisions), /不应复用|77777|仅本场使用|合成主播甲/u);
  assert.match(detail.session.review.correct, /广告归因付费 4 次/u);
  const data = {session: f.store.get('session', id(1)), decisions: f.store.list('decision'),
    samples: f.store.list('sample'), operatorWindows: []};
  Object.assign(data.session, {manual: false, product: '', promotion: false, targetCostFen: 1000, targetOrders: 4});
  const request = reviewRequest(data);
  assert.match(request.instructions, /广告归因付费次数/u);
  assert.doesNotMatch(JSON.stringify(request), /900000001|910000001|920000001|归因测试甲|合成主播甲|实单|订单/u);
  const facts = JSON.parse(request.input);
  assert.equal(facts.source, 'ad');
  assert.equal(facts.samples[0].stance, 'within');
  const conclusion = {correct: 1, incorrect: null, alternatives: 'compare', confounders: 'none', invalidation: 'target', proposal: 1};
  const review = reviewResult({text: JSON.stringify(conclusion)}, data);
  assert.match(review.summary, /8.50 元/u);
  assert.throws(() => reviewResult({text: JSON.stringify({...conclusion, incorrect: 1})}, data));
  f.observe(snapshot(1, 31, 5, 3400, true));
  const changed = await f.request('detail', {roomId: id(1)});
  assert.equal(changed.session.corrected, true);
  assert.equal(changed.points[0].actual.confounded, true);
  assert.equal(changed.points[0].experimentEligible, false);
  assert.equal((await f.request('overview')).cards[0].eligible, false);
});

test('同意范围和实验分组互相核验，撤回后旧凭据失效，手工标记不授予历史或调控权限', async t => {
  const f = workspace(t);
  const {settings: [initial]} = await f.request('overview');
  const change = (row, history, trial) => f.request('settings', {roomId: row.roomId, roomToken: row.roomToken,
    updatedAt: row.updatedAt, history, trial});
  await assert.rejects(change(initial, false, true), {status: 400});
  await assert.rejects(change({...initial, roomToken: '无效'}, true, false), {status: 409});
  const enabled = await change(initial, true, false);
  assert.equal(enabled.settings[0].history, true);
  assert.equal(f.begin({}).canReferenceReviews(), false);
  const approved = f.begin({history: true});
  assert.equal(approved.canReferenceReviews(), true);
  const managed = {history: true, kind: 'managed', targetCostFen: 1000, targetOrders: 4, edition: 'mixed'};
  assert.equal(f.begin(managed).canReferencePatterns(), false);
  assert.equal(f.begin({...managed, crossAccount: true}).canReferencePatterns(), true);
  const disabled = await change(enabled.settings[0], false, false);
  assert.equal(approved.canReferenceReviews(), false);
  await assert.rejects(change(initial, true, false), {status: 409});
  await change(disabled.settings[0], true, true);
  assert.equal(f.begin({history: true}).canReferenceReviews(), false);
  for (let n = 2; n <= 12; n++) {
    f.observe(snapshot(n, 5, 1, 1000, false));
    const ticket = f.begin({history: true});
    const row = (await f.request('detail', {roomId: id(n)})).session;
    assert.ok(['control', 'assisted'].includes(row.trial));
    assert.equal(ticket.control, row.trial === 'control');
    assert.equal(ticket.canReferenceReviews(), row.trial === 'assisted');
    assert.equal(f.begin({}).canReferencePatterns(), false);
    f.finish(n);
  }
  const result = await f.request('replay');
  assert.equal(result.trial.control.rooms + result.trial.assisted.rooms, 11);
  assert.equal(result.trialComparison.strata, 1);
  assert.equal(result.trialComparison.orders, 0);
  assert.equal(result.trialComparison.spendFen, 0);
});

test('三组盲测按开播前独立验证还原，匿名案例和卡片分组，订正、改目标、换户不污染原判断', async t => {
  const f = workspace(t);
  f.finish(1);
  const first = (await f.request('overview')).cards[0];
  assert.equal(first.eligible, false);
  for (let n = 2; n <= 6; n++) f.finish(n);
  const verified = await f.request('overview');
  const card = verified.cards.find(row => row.id === first.id);
  assert.equal(card.eligible, true);
  assert.equal(card.support, 5);
  const detail = await f.request('detail', {roomId: id(6)});
  const [prediction] = detail.points;
  assert.equal(prediction.experimentEligible, true);
  const point = f.store.get('point', prediction.id), actual = f.store.get('sample', prediction.id);
  const records = {point, samples: f.store.list('sample', {versions: true}), cards: f.store.list('card', {versions: true}),
    points: f.store.list('point')};
  const requests = experimentRequests(records);
  const [a, b, c] = Object.values(requests).map(row => JSON.parse(row.input));
  assert.deepEqual([a.cases.length, a.cards.length, b.cases.length, b.cards.length, c.cases.length, c.cards.length],
    [0, 0, 5, 0, 0, 1]);
  assert.deepEqual([a.source, a.scope, a.context.orders], ['ad', 'room', 1]);
  assert.doesNotMatch(JSON.stringify(requests), /900000001|910000001|920000001|归因测试甲|合成主播甲|实单|订单/u);
  const replies = {baseline: {text: '{"spendFen":1000,"orders":0}'}, similar: {text: '{"spendFen":2400,"orders":3}'},
    knowledge: {text: '{"spendFen":2300,"orders":3}'}};
  const result = experimentResult({point, actual, replies});
  assert.equal(result.similar.loss, 0);
  assert.ok(result.baseline.loss > result.knowledge.loss);
  assert.throws(() => experimentResult({point, actual, replies: {...replies,
    baseline: {text: '{"orders":3,"orders":2,"spendFen":50}'}}}), {status: 502});
  assert.throws(() => experimentRequests({...records, point: {...point, targetOrders: 3}}), {status: 409});
  assert.throws(() => experimentRequests({...records, point: {...point, binding: '另一个户组'}}), {status: 409});
  const paused = await f.request('pause', {id: card.id, version: card.version});
  assert.equal(paused.cards.find(row => row.id === card.id).status, 'paused');
  const versions = await f.request('versions', {id: card.id});
  assert.equal(versions.versions.length, 2);
  assert.deepEqual(experimentRequests({...records, cards: f.store.list('card', {versions: true})}), requests);
  assert.deepEqual(f.service.sharedCards(), []);
});

test('用真实归档恢复整场，按后续观测判定成熟，不将窗口、订正或缺失身份当作独立经验', async t => {
  const f = workspace(t), archive = createAdArchive(f.db);
  const live = snapshot(1, 5, 1, 1000, false);
  f.observe(live);
  const end = snapshot(1, 30, 4, 3400, true);
  const [closed] = end.rooms;
  archive.record([closed], end.asOf);
  const day = beijingDay(end.asOf);
  const current = {...snapshot(2, 5, 1, 1000, false), rooms: []};
  f.observe(current);
  const full = archive.read(day, accountIds, current.asOf);
  assert.equal(full.rows.length, 1);
  assert.equal(full.rows[0].orderCount, null);
  assert.equal(archive.read(day, accountIds.slice(1), current.asOf).rows.length, 0);
  f.service.recordArchive(full);
  const detail = await f.request('detail', {roomId: id(1)});
  assert.equal(detail.session.mature, true);
  assert.equal(detail.session.identified, true);
  assert.equal(detail.session.source, 'archive');
  assert.equal(detail.session.orderCount, 4);
  const newer = snapshot(1, 31, 5, 3400, true);
  archive.record(newer.rooms, newer.asOf);
  f.service.recordArchive(archive.read(day, accountIds, current.asOf));
  const revised = await f.request('detail', {roomId: id(1)});
  assert.equal(revised.session.corrected, true);
  assert.equal(revised.points[0].actual.confounded, true);
  const independent = f.create('7'.repeat(64));
  independent.observe(current);
  independent.recordArchive(full);
  const unseen = await independent.request({action: 'overview'}, {view: current, signal});
  assert.equal(unseen.sessions[0].identified, false);
  assert.deepEqual(unseen.settings, []);
  assert.deepEqual(unseen.cards, []);
});

test('整场分析按同一截止时间计算两段增量，连续更新不越权，切换目标与离开直播后停用历史', async t => {
  const f = workspace(t);
  const initial = (await f.request('overview')).settings[0];
  const setting = {roomId: initial.roomId, updatedAt: initial.updatedAt, roomToken: initial.roomToken};
  await f.request('settings', {...setting, history: true});
  const first = f.begin({history: true});
  f.observe(snapshot(1, 15, 4, 3400, false));
  assert.equal(first.canReferenceReviews(), true);
  f.observe(snapshot(1, 25, 6, 5600, false));
  const input = {roomId: id(1), accountIds, model: 'analysis-28', history: true};
  const evidence = buildAnalysis(f.state, input, f.state.asOf);
  const ticket = f.begin({room: evidence.learningRoom(), history: true, input: evidence.input});
  const request = analysisRequestContent(evidence, ticket);
  const data = JSON.parse(request.input);
  assert.deepEqual(data.本场最近核算时段.map(row => [row.新增消耗分, row.新增广告归因付费次数]), [[2200, 2], [2400, 3]]);
  assert.doesNotMatch(request.input, /900000001|910000001|920000001|归因测试甲|合成主播甲|实单/u);
  assert.equal(ticket.canReferencePatterns(), true);
  assert.equal(f.begin({kind: 'managed', history: true, crossAccount: true, targetCostFen: 1000, targetOrders: 12}), undefined);
  assert.throws(() => buildAnalysis(f.state, {...input, accountIds: accountIds.slice(0, 1)}, f.state.asOf),
    {status: 409, message: /部分关联广告户/u});
  f.observe({...f.state, rooms: []});
  assert.equal(ticket.canReferenceReviews(), false);
  const next = snapshot(1, 26, 6, 5600, false);
  next.rooms[0].orderAnalysis = resolveOrderAnalysis(next.rooms[0], {...settings, targetCount: 12}, next.asOf);
  f.observe(next);
  assert.equal(ticket.canReferenceReviews(), false);
  assert.equal((await f.request('overview')).settings[0].history, false);
  await assert.rejects(f.request('settings', {...setting, history: true}), {status: 409});
});

test('非枚举归档标识保留在加密库中，页面不出现标识，权限版本变化使旧确认失效', async t => {
  const f = workspace(t), archive = createAdArchive(f.db);
  const end = snapshot(1, 30, 4, 3400, true);
  archive.record(end.rooms, end.asOf);
  const current = {...snapshot(2, 5, 1, 1000, false), rooms: []};
  f.observe(current);
  const result = archive.read(beijingDay(end.asOf), accountIds, current.asOf);
  const learningKey = 'b'.repeat(64);
  Object.defineProperty(result.rows[0], 'learningKey', {value: learningKey});
  f.service.recordArchive(result);
  assert.equal(f.store.get('session', id(1)).learningKey, learningKey);
  const overview = await f.request('overview');
  assert.equal(overview.sessions[0].identified, true);
  assert.ok(!JSON.stringify(overview).includes(learningKey));
  const {roomId, roomToken, updatedAt} = overview.settings[0];
  const knowledge = {...current.health.knowledge, revision: '3'.repeat(64)};
  f.observe({...current, health: {...current.health, knowledge}});
  await assert.rejects(f.request('settings', {roomId, roomToken, updatedAt, history: true}), {status: 409});
});

test('跨过中断或暂停的窗口只保留观察，不提供给模型或形成有效卡片', async t => {
  for (const patch of [{adConflict: true}, {status: 'PAUSE'}]) {
    const f = workspace(t);
    f.observe(f.state);
    const interrupted = snapshot(1, 10, 2, 2200, false);
    Object.assign(interrupted.rooms[0], patch);
    f.observe(interrupted);
    f.observe(snapshot(1, 15, 4, 3400, false));
    assert.equal(JSON.parse(f.begin({history: true}).analysisInput).本场最近核算时段, undefined);
    f.observe(snapshot(1, 16, 4, 3400, true));
    f.observe(snapshot(1, 30, 4, 3400, true));
    const detail = await f.request('detail', {roomId: id(1)});
    const first = detail.points.find(row => row.through === base + day + 5 * minute);
    assert.equal(first.actual.confounded, true);
    assert.equal(first.experimentEligible, false);
    assert.equal((await f.request('overview')).cards.length, 0);
  }
});

test('归因付费或消耗为零时不计算平均成本，不把零消耗视为达标', async t => {
  for (const [paid, fen] of [[0, 2000], [4, 0]]) {
    const f = workspace(t);
    f.observe(snapshot(1, 5, 0, 0, false));
    f.observe(snapshot(1, 15, paid, fen, true));
    f.observe(snapshot(1, 30, paid, fen, true));
    const view = await f.request('overview');
    const [session] = view.sessions;
    assert.equal(session.orderAnalysis.costFen, null);
    assert.equal(view.patterns[0].costFen, null);
    assert.doesNotMatch(session.review.correct, /未超过目标|成本达标/u);
    if (!paid) assert.match(session.review.incorrect, /零次归因付费/u);
    if (!fen) {
      assert.match(session.review.confounders, /消耗为零/u);
      assert.equal(view.cards.length, 0);
    }
  }
});

test('归档从整场订正为观测窗口，原经验撤回，恢复整场后保留订正标记', async t => {
  const f = workspace(t), archive = createAdArchive(f.db);
  const end = snapshot(1, 30, 4, 3400, true);
  archive.record(end.rooms, end.asOf);
  const day = beijingDay(end.asOf), current = {...snapshot(2, 5, 1, 1000, false), rooms: []};
  f.observe(current);
  const sync = () => f.service.recordArchive(archive.read(day, accountIds, current.asOf));
  sync();
  assert.equal((await f.request('overview')).sessions.length, 1);
  const next = snapshot(1, 31, 4, 3400, true);
  const room = next.rooms[0];
  Object.assign(room.orderAnalysis, {scope: 'window', from: room.startedAt + minute, targetCount: null, targetCostFen: null});
  archive.record(next.rooms, next.asOf);
  sync();
  assert.equal((await f.request('overview')).sessions.length, 0);
  const corrected = snapshot(1, 32, 4, 3400, true);
  archive.record(corrected.rooms, corrected.asOf);
  sync();
  const result = await f.request('overview');
  assert.equal(result.sessions[0].corrected, true);
  assert.equal(result.cards.length, 0);
});

test('投手调整前后只采信同一整场核算，拒绝错源、缺口径和跨账号记录', async t => {
  const f = workspace(t), roomId = id(1), learningKey = 'e'.repeat(64);
  const startedAt = base + day, endedAt = startedAt + 22 * minute;
  for (const [elapsed, paid, fen] of [[1, 0, 100], [11, 2, 2500], [12, 2, 2600], [22, 5, 4700], [37, 5, 4700]]) {
    const view = snapshot(1, elapsed, paid, fen, false);
    const room = view.rooms[0];
    room.learningKey = learningKey;
    if (elapsed >= 22) {
      Object.assign(room, {endedAt, status: 'END'});
      room.orderAnalysis = resolveOrderAnalysis(room, settings, view.asOf);
    }
    f.observe(view);
  }
  const at = f.state.asOf, session = f.store.get('session', roomId);
  const time = startedAt + 11 * minute + 5000;
  const events = [{id: 'audit001', roomId, accountId: accountIds[0], targetId: '930000001', at: time, until: time + 1000,
    source: 'platform', edition: 'task', action: 'adjust', previous: 20, next: 22}];
  const facts = f.store.list('session', {roomId, versions: true});
  const evidence = operatorEvidence({session, facts, events, interference: [], complete: true, at});
  assert.equal(evidence.windows[0].status, 'ready');
  assert.equal(evidence.windows[0].before.costFen, 1200);
  assert.equal(evidence.windows[0].after.costFen, 700);
  const {orderAnalysis, sessionSpendFen, orderCount} = session;
  const record = {roomId, learningKey, accountIds, startedAt, endedAt, sessionSpendFen, orderCount, ...evidence};
  const accept = row => f.service.operators.accept([roomId], {asOf: at, rooms: [row]});
  assert.equal(accept(record), false);
  assert.equal(accept({...record, orderAnalysis: {...orderAnalysis, source: 'crm'}}), false);
  assert.equal(accept({...record, accountIds: accountIds.slice(1), orderAnalysis}), false);
  assert.equal(accept({...record, orderAnalysis}), true);
  const detail = await f.request('detail', {roomId});
  assert.equal(detail.session.operatorSummary.used, 1);
  assert.equal(detail.operatorWindows[0].after.orders, 3);
  assert.equal(f.store.list('sample').filter(row => row.operator && !row.confounded).length, 1);
});

test('知识库授权撤销后再开通，旧轮次不能继续读取历史或写入判断', async t => {
  const f = workspace(t);
  f.observe(f.state);
  const ticket = f.begin({history: true});
  assert.equal(ticket.canReferencePatterns(), true);
  const original = f.state;
  const role = {...original.health.knowledge, revision: '5'.repeat(64)};
  f.observe({...original, health: {...original.health, knowledge: role}});
  assert.equal(ticket.canReferenceReviews(), false);
  f.observe(original);
  assert.equal(ticket.canReferenceReviews(), false);
  ticket.record({phase: 'observed', action: 'observe', reason: '合成判断'});
  assert.equal(f.store.list('decision').length, 0);
  assert.equal(f.begin({history: true}).canReferenceReviews(), true);
});

test('管理员共享卡片须经多个独立场次验证，中心核对企业甲归因和目标，普通本机用户不可发布', async t => {
  const f = workspace(t), key = 'a'.repeat(64);
  for (let n = 1; n <= 6; n++) {
    for (const [elapsed, paid, fen, ended] of [[5, 1, 1000, false], [15, 4, 3400, true], [30, 4, 3400, true]]) {
      const state = snapshot(n, elapsed, paid, fen, ended);
      state.rooms[0].learningKey = key;
      f.observe(state);
    }
    if (n === 1) assert.deepEqual(f.service.sharedCards(), []);
  }
  const [{room, card}] = f.service.sharedCards();
  const proof = sharedCardProof(key, room, card);
  assert.deepEqual(proof.slice(0, 3), ['orgalpha', 'ad', 'room']);
  assert.deepEqual(proof.slice(-4), [3400, 4, 1000, 4]);
  assert.equal(sharedCardProof(key, room, {...card, condition: {...card.condition, targetOrders: 7}}), null);
  assert.equal(sharedCardProof(key, {...room, company: 'orgbravo'}, card), null);
  assert.equal(sharedCardProof(key, {...room, orderAnalysis: {...room.orderAnalysis, source: 'crm'}}, card), null);
  const knowledge = {...f.state.health.knowledge, admin: false, revision: '2'.repeat(64)};
  f.observe({...f.state, health: {...f.state.health, knowledge}});
  assert.deepEqual(f.service.sharedCards(), []);
  const local = await f.request('overview');
  assert.ok(local.cards.some(row => row.eligible));
  assert.ok(!JSON.stringify(local).includes(key));
});

test('独立新建按单户显式同意复核，托管仍需当轮授权，关闭后立即停止', async t => {
  const f = workspace(t);
  const room = f.state.rooms[0];
  room.accountIds = accountIds.slice(0, 1);
  room.adSamples = room.adSamples.slice(0, 1);
  room.orderAnalysis = resolveOrderAnalysis(room, settings, f.state.asOf);
  const initial = (await f.request('overview')).settings[0];
  const change = ({roomId, roomToken, updatedAt}, history) =>
    f.request('settings', {roomId, roomToken, updatedAt, history});
  const creation = {kind: 'creation', accountId: accountIds[0], edition: 'standard', targetCostFen: 1000, targetOrders: 4};
  assert.equal(f.begin(creation).canReferencePatterns(), false);
  const enabled = await change(initial, true);
  const ticket = f.begin(creation);
  assert.equal(ticket.canReferencePatterns(), true);
  assert.equal(f.begin({...creation, history: false}).canReferencePatterns(), false);
  assert.equal(f.begin({...creation, kind: 'managed'}).canReferencePatterns(), false);
  assert.equal(f.begin({...creation, kind: 'managed', history: true}).canReferencePatterns(), true);
  await change(enabled.settings[0], false);
  assert.equal(ticket.canReferencePatterns(), false);
});
