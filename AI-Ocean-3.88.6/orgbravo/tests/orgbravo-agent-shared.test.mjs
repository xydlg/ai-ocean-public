import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {createSpendCoverage} from '../src/orgbravo/center-coverage.mjs';
import {hasAwemes, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterSelection} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createKnowledgeCenter} from '../src/orgbravo/knowledge-center.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-01T09:00:00+08:00');
const accounts = demoAccounts.map(({accountId, name, host}) => ({accountId, name, awemes: [host]}));
const all = accounts.map(row => row.accountId);
const {pair} = operatorScenario(start);
const overview = {action: 'agentOverview'};

function snapshot(asOf, rooms) {
  return {company: 'orgbravo', version: '2.0', accounts, rooms, asOf,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: asOf,
      directory: {accounts: accounts.length, rooms: accounts.length, awemes: accounts.length}}};
}

function session(index, source) {
  const scenario = operatorScenario(start + index * dayMs);
  const {stamp, points, endedAt} = scenario;
  const room = scenario[source];
  const roomId = String(BigInt(room.roomId) + BigInt(index));
  function report(at, end, spendFen, orderCount) {
    const through = end ?? at;
    const split = room.accountIds.length === 2 ? [spendFen - 100, 100] : [spendFen];
    return {...room, roomId, observedAt: at, ordersAt: at, endedAt: end, status: end ? 'END' : 'LIVING',
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      partial: false, sessionSpendFen: spendFen, orderCount,
      spendByAccount: room.accountIds.map((accountId, i) => ({accountId, at, fen: split[i]})),
      costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
  }
  const live = (offset, spend, orders) => report(stamp(offset), null, spend, orders);
  const [opening, measured] = points.map(point => live(...point));
  const closed = delay => report(endedAt + delay * minute, endedAt, 8500, 10);
  return {roomId, opening, measured, live, closed};
}

function decision({roomId, accountIds, observedAt}, model) {
  return {id: randomUUID(), kind: 'decision', roomId, accountIds, at: observedAt,
    model, source: 'mcp', action: 'hold', targetCostFen: 1000, targetOrders: 10,
    reason: '开场首单成本符合目标，暂时维持现有投放。'};
}

function orderSampler({store, selection, orderBinding, scope, record}) {
  const chosen = createCenterSelection(selection, retainLimit);
  const groups = at => roomGroups(chosen.accounts(store.accounts(), at), at, demoAnchorLabels, orderBinding);
  function report({roomId, startedAt, endedAt, status, spendByAccount}, at, extraFen) {
    const day = beijingDay(at);
    store.directory(demoAccounts, at);
    for (const account of store.accounts()) {
      const {host} = demoAccounts.find(item => item.accountId === account.accountId);
      updateAccount(store, account, 'awemes', [{awemeId: host.awemeId, name: host.name}], at, day, true);
      const row = chosen.project(account, at, day);
      const previous = row.data.rooms;
      const sample = spendByAccount.find(item => item.accountId === account.accountId);
      const reports = sample ? [{...host, roomId, startedAt, endedAt, status,
        reportedSpendFen: sample.fen + (account.accountId === pair[0] ? extraFen : 0)}] : [];
      updateAccount(store, row, 'rooms', reports, at, day, true);
      chosen.updated(row, previous, at, day);
      store.save(row, 0);
    }
  }
  return (room, delayMs) => {
    const {roomId, observedAt: through, orderCount, endedAt} = room;
    const asOf = through + delayMs;
    report(room, through, 0);
    const group = groups(through).find(item => item.room.roomId === roomId);
    assert.ok(group?.query);
    const row = {...group.query, count: orderCount + (delayMs ? 1 : 0), partial: false};
    if (!endedAt) row.basis = {through, count: orderCount};
    saveOrders(store, [group], {partial: false, asOf, rows: [row]}, asOf, [orderSamples(group, through)]);
    if (delayMs) report(room, asOf, 100);
    const coverage = createSpendCoverage(chosen.accounts(store.accounts(), asOf), asOf, hasAwemes, scope);
    const rooms = visibleRooms(store, groups(asOf), scope, demoAnchorLabels, asOf, true, coverage);
    const current = rooms.find(item => item.roomId === roomId);
    assert.equal(current.orderCount, row.count);
    record(current);
    return current;
  };
}

async function fixture(t, selectedIds) {
  const path = await mkdtemp(join(tmpdir(), 'td-agent-shared-'));
  const db = openPrivateDb(path, 'orgbravo-v2.sqlite');
  t.after(async () => {
    db.close();
    await rm(path, {recursive: true, force: true});
  });
  let state = snapshot(start, []);
  const now = () => state.asOf;
  const scope = new Set(all);
  const store = createCenterStore(db);
  store.directory(demoAccounts, now());
  controlStore(db);
  const roster = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
  const devices = ['admin', 'writer', 'reader'].map(id => ({id, tokenHash: randomBytes(32).toString('hex'),
    accountIds: id === 'admin' ? all : pair, expiresAt: start + 10 * dayMs}));
  team.configure(normalizeDevices(devices, true), ['admin'], state, []);
  const selection = selectedIds && createSelection({db, now});
  if (selection) {
    for (const account of store.accounts()) {
      const source = state.accounts.find(row => row.accountId === account.accountId);
      account.data.awemes = {at: now(), rows: source.awemes};
      store.save(account, 0);
    }
    const request = {action: 'save', version: selection.version(), awemeId: demoAccounts[0].host.awemeId,
      enabled: true, accountIds: selectedIds};
    const saved = selection.dispatch({deviceId: 'admin', summary: state, request, authorize: () => selectedIds.every(id => store.exists(id))});
    assert.deepEqual(saved.entries.map(row => row.accountIds), [selectedIds]);
  }
  const knowledge = createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
  function dispatch(id, request) {
    const grant = team.byId(id);
    return knowledge.dispatch({grant, request, scope, allowedIds: grant.accountIds, summary: () => state, ready: true});
  }
  function authorize(deviceId, accountIds, action) {
    const {operators, version} = dispatch('admin', {action: action === 'agentGrant' ? 'agentPermissions' : 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    dispatch('admin', {action, deviceId, accountIds, version, confirmation});
  }
  function record(room, ...others) {
    state = snapshot(room.observedAt, [room, ...others]);
    archive.record(state);
    knowledge.record(state);
  }
  function submit(deviceId, event) {
    const receipt = dispatch(deviceId, {action: 'agentSubmit', event});
    assert.deepEqual(receipt, {accepted: true, duplicate: false, id: event.id, receivedAt: now()});
    return receipt;
  }
  authorize('writer', pair, 'agentGrant');
  authorize('reader', pair, 'grant');
  const capture = selection && orderSampler({store, selection, orderBinding: roster.orderBinding, scope, record});
  return {dispatch, authorize, record, submit, capture, db, roster};
}

test('投手实战重新归档修复案例，补注独立保存，摘要损坏时停止提供该标注', async t => {
  const {dispatch, record, db} = await fixture(t);
  const {opening, live, closed} = session(0, 'room');
  const {points, stamp} = operatorScenario(start);
  const end = closed(15);
  for (const point of points) record(live(...point));
  const activity = createActivityStore(db);
  activity.remember(opening, pair[0], {marketing: [{id: '901', awemeId: opening.awemeId}]}, stamp(1));
  const row = {at: stamp(16), operator: '测试投手', objectType: '单元', objectId: '901', objectName: '测试单元',
    title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};
  for (const id of pair) activity.save(end, id, id === pair[0] ? [row] : [],
    {through: end.endedAt - 1, last: end.observedAt, reconciled: end.observedAt, status: 'ok', complete: true});
  record(end);
  const cases = () => dispatch('reader', {action: 'operatorLessons', view: 'episodes'}).rows;
  const stored = () => db.prepare('SELECT * FROM td_knowledge_operator').all();
  const first = stored();
  assert.equal(first.length, 1);
  assert.equal(cases().length, 1);
  assert.doesNotMatch(first[0].payload, /测试投手|测试单元/u);
  const {id: episodeId} = cases()[0];
  assert.equal(JSON.parse(first[0].payload).episodes[0].id, episodeId);
  const note = {action: 'operatorReason', roomId: end.roomId, episodeId, code: 'test', updatedAt: 0};
  const saved = dispatch('admin', note);
  record(end);
  assert.deepEqual(stored(), first);
  db.exec("UPDATE td_knowledge_operator SET digest='damaged'");
  record(session(1, 'room').opening);
  const repaired = stored();
  assert.equal(repaired.length, 1);
  assert.equal(repaired[0].payload, first[0].payload);
  assert.equal(repaired[0].digest.length, 64);
  assert.deepEqual(cases()[0].reason, saved.reason);
  db.exec("UPDATE td_knowledge_operator_notes SET digest='damaged'");
  assert.throws(cases, {status: 503});
  assert.throws(() => dispatch('admin', note), {status: 503});
});

test('原户组已换成单户时，自动补回完整历史，撤回任一户后停止共享，不让旧组进入当前组的投放判断', async t => {
  const {dispatch, authorize, record, db} = await fixture(t, pair.slice(0, 1));
  const closed = session(0, 'room').closed(15);
  record(closed);
  const query = {action: 'sessionReviews'};
  const stored = () => db.prepare('SELECT roomId,createdAt,updatedAt,digest FROM td_knowledge_reviews').all();
  const first = stored();
  assert.equal(first.length, 1);
  record(closed);
  assert.deepEqual(stored(), first);
  assert.deepEqual(dispatch('admin', {action: 'central'}).rooms, []);
  const result = dispatch('reader', query);
  assert.equal(result.total, 1);
  assert.partialDeepStrictEqual(result.rows[0], {roomId: closed.roomId, accountIds: pair, orderCount: 10,
    sessionSpendFen: 8500, costFen: 850, validation: {status: 'candidate', support: 0, against: 0}});
  assert.doesNotMatch(JSON.stringify(result), /binding|learningKey|digest|seal|principal|orderBinding/u);
  assert.throws(() => dispatch('writer', query), {status: 403});
  const live = session(1, 'room').opening;
  record({...live, accountIds: pair.slice(0, 1), spendByAccount: live.spendByAccount.slice(0, 1)});
  assert.equal(dispatch('reader', query).total, 1);
  assert.equal(dispatch('reader', {...query, referenceRoomId: live.roomId}).total, 0);
  assert.equal(dispatch('reader', {...query, roomId: closed.roomId}).total, 1);
  authorize('reader', pair.slice(0, 1), 'grant');
  assert.deepEqual(dispatch('reader', query).rows, []);
  assert.deepEqual(dispatch('reader', {...query, roomId: closed.roomId}).rows, []);
  authorize('reader', [], 'grant');
  assert.throws(() => dispatch('reader', query), {status: 403});
  assert.deepEqual(stored(), first);
});

test('未收齐下播凭据先保留观察，后续补齐及再次订正只更新同一条经验，原始 AI 内容不对外发送', async t => {
  const {dispatch, record, submit, db, roster} = await fixture(t);
  const {opening, measured, closed} = session(0, 'room');
  const query = {action: 'sessionReviews'};
  record(opening);
  submit('writer', decision(opening, 'alpha'));
  assert.equal(dispatch('reader', query).total, 0);
  record(measured);
  const pending = {...closed(0), sessionSpendFen: null, orderCount: null, ordersAt: null, costBasis: null, partial: true};
  roster.capture([], [{room: pending, entries: accounts.slice(0, 2).map(account => ({account, room: pending}))}], pending.observedAt);
  record(pending);
  const get = () => {
    const result = dispatch('reader', query);
    assert.equal(result.total, 1);
    assert.doesNotMatch(JSON.stringify(result), /开场首单|alpha|writer|principal|binding/u);
    return result.rows[0];
  };
  assert.partialDeepStrictEqual(get(), {costFen: null, sessionSpendFen: null, orderCount: null, validation: {status: 'observation'}});
  const saved = () => db.prepare('SELECT createdAt,updatedAt,digest FROM td_knowledge_reviews').all();
  const [first] = saved();
  assert.ok(first);
  record(closed(14));
  assert.partialDeepStrictEqual(get(), {mature: false, costFen: null, validation: {status: 'observation'}});
  record(closed(15));
  const current = get();
  assert.match(current.aiSummary, /AI 判断 1 条/u);
  assert.equal(current.costFen, 850);
  const next = closed(16);
  next.orderCount = next.costBasis.orderCount = 12;
  record(next);
  assert.partialDeepStrictEqual(get(), {corrected: true, costFen: 708, orderCount: 12});
  assert.equal(saved().length, 1);
  assert.equal(saved()[0].createdAt, first.createdAt);
  assert.ok(saved()[0].updatedAt > first.updatedAt);
  assert.notEqual(saved()[0].digest, first.digest);
  db.exec('PRAGMA query_only=ON');
  assert.equal(get().costFen, 708);
});

test('四场同绑定的 MCP 决策成熟后，另一台获准查看全部关联户的设备能在新场次复用摘要，原文仍隔离', async t => {
  const {dispatch, authorize, record} = await fixture(t);
  const events = [];
  for (let i = 0; i < 4; i++) {
    const {opening, measured, closed} = session(i, 'room');
    record(opening);
    const event = decision(opening, 'gpt-5.5');
    events.push(event);
    const receipt = dispatch('writer', {action: 'agentSubmit', event});
    assert.deepEqual(receipt, {accepted: true, duplicate: false, id: event.id, receivedAt: event.at});
    const result = {action: 'agentResult', id: event.id};
    assert.equal(dispatch('writer', result).row.outcome, null);
    record(measured);
    assert.deepEqual(dispatch('writer', result).row.outcome, {
      status: 'within', through: measured.ordersAt, spendFen: 2000, orders: 2, costPerOrderFen: 1000,
    });
    record(closed(14));
    const early = dispatch('reader', overview);
    assert.equal(early.sampleSize, i);
    assert.deepEqual(early.cards, []);
    record(closed(15));
    assert.equal(dispatch('reader', overview).sampleSize, i + 1);
  }

  const writer = dispatch('writer', overview);
  assert.equal(writer.canRead, false);
  assert.deepEqual(writer.cards, []);
  assert.deepEqual(writer.rows.map(row => [row.id, row.reason]), events.toReversed().map(row => [row.id, row.reason]));
  const next = session(4, 'room');
  record(next.opening);
  const query = {...overview, roomId: next.roomId};
  const shared = dispatch('reader', query);
  assert.equal(shared.canRead, true);
  assert.equal(shared.canContribute, false);
  assert.deepEqual(shared.rows, []);
  assert.equal(shared.sampleSize, 4);
  assert.deepEqual(shared.models, [{model: 'gpt-5.5', decisions: 4, evaluated: 4, within: 4, over: 0, zero: 0, rooms: 4}]);
  assert.equal(shared.cards.length, 1);
  const [{text, ...card}] = shared.cards;
  assert.deepEqual(card, {sourceRoomId: events[0].roomId, accountIds: pair, action: 'hold', stage: 'opening',
    band: 'within', targetCostFen: 1000, targetOrders: 10, support: 3, against: 0, stance: 'within', status: 'active'});
  assert.match(text, /3 场支持，0 场反例/);
  const unfiltered = dispatch('reader', overview);
  assert.deepEqual(unfiltered.cards, shared.cards);
  assert.deepEqual(unfiltered.rows, []);
  assert.doesNotMatch(JSON.stringify(unfiltered), /开场首单|writer|reason|principal|binding/);
  assert.throws(() => dispatch('reader', {action: 'agentResult', id: events[0].id}), {status: 404});
  assert.throws(() => dispatch('reader', {action: 'agentSubmit', event: events[0]}), {status: 403});

  authorize('reader', pair.slice(0, 1), 'grant');
  const partial = dispatch('reader', overview);
  assert.equal(partial.canRead, true);
  assert.equal(partial.sampleSize, 0);
  assert.deepEqual(partial.cards, []);
  assert.deepEqual(partial.models, []);
  authorize('reader', [], 'grant');
  const revoked = dispatch('reader', query);
  assert.equal(revoked.canRead, false);
  assert.deepEqual(revoked.cards, []);
  assert.deepEqual(revoked.models, []);
  assert.deepEqual(revoked.rows, []);

  const other = session(5, 'single').opening;
  record(other);
  const event = {...events[0], id: randomUUID(), at: other.observedAt, roomId: other.roomId, accountIds: other.accountIds};
  assert.equal(dispatch('admin', {action: 'agentSubmit', event}).accepted, true);
  assert.deepEqual(dispatch('admin', overview).cards, shared.cards);
  const separate = dispatch('admin', {...overview, roomId: other.roomId});
  assert.deepEqual(separate.rows.map(row => row.id), [event.id]);
  assert.equal(separate.sampleSize, 0);
  assert.deepEqual(separate.cards, []);
  assert.deepEqual(separate.models, []);
});

test('客户端时间早 30 秒，第四场两个相邻窗口一正一反，下一场查询仍计入反例', async t => {
  const {dispatch, record, submit} = await fixture(t, pair);
  for (let i = 0; i < 4; i++) {
    const {opening, measured, live, closed} = session(i, 'room');
    record(opening);
    const first = decision(opening, 'alpha');
    submit('writer', first);
    record(measured);
    if (i === 3) {
      const second = {...decision(measured, 'alpha'), at: measured.observedAt - 30_000};
      const receipt = submit('writer', second);
      const prior = dispatch('writer', {action: 'agentResult', id: first.id}).row;
      assert.equal(prior.outcome.through, receipt.receivedAt);
      const later = live(25, 5000, 4);
      record(later);
      const {row} = dispatch('writer', {action: 'agentResult', id: second.id});
      assert.equal(row.receivedAt - row.at, 30_000);
      assert.deepEqual(row.outcome, {
        status: 'over', through: later.ordersAt, spendFen: 2000, orders: 1, costPerOrderFen: 2000,
      });
    }
    record(closed(15));
  }
  const next = session(4, 'room');
  record(next.opening);
  const shared = dispatch('reader', {...overview, roomId: next.roomId});
  assert.equal(shared.sampleSize, 5);
  assert.deepEqual(shared.models, [{model: 'alpha', decisions: 5, evaluated: 5, within: 4, over: 1, zero: 0, rooms: 4}]);
  assert.deepEqual(shared.cards, []);
  submit('writer', decision(next.opening, 'alpha'));
  record(next.measured);
  record(next.closed(15));
  const {cards} = dispatch('reader', overview);
  assert.deepEqual(cards.map(card => [card.support, card.against]), [[3, 1]]);
});

test('两台设备同号提交不同模型，按身份回读和判重，两个模型分别统计且同场只投一票', async t => {
  const {dispatch, record, submit} = await fixture(t, pair);
  for (let i = 0; i < 4; i++) {
    const {opening, measured, closed} = session(i, 'room');
    record(opening);
    const event = decision(opening, 'alpha');
    const other = {...event, model: 'beta'};
    const result = {action: 'agentResult', id: event.id};
    const receipt = submit('writer', event);
    assert.throws(() => dispatch('admin', result), {status: 404});
    const review = {...other, id: randomUUID(), kind: 'review', referenceId: event.id};
    assert.throws(() => dispatch('admin', {action: 'agentSubmit', event: review}), {status: 409});
    submit('admin', other);
    submit('admin', review);
    record(measured);
    assert.deepEqual(dispatch('writer', {action: 'agentSubmit', event}), {...receipt, duplicate: true});
    assert.throws(() => dispatch('writer', {action: 'agentSubmit', event: other}), {status: 409});
    record(closed(15));
    assert.equal(dispatch('writer', result).row.model, 'alpha');
    assert.equal(dispatch('admin', result).row.model, 'beta');
    const {sampleSize, rows, models, cards} = dispatch('reader', overview);
    const rooms = i + 1;
    assert.deepEqual(rows, []);
    assert.equal(sampleSize, 2 * rooms);
    assert.deepEqual(models, ['alpha', 'beta'].map(model =>
      ({model, decisions: rooms, evaluated: rooms, within: rooms, over: 0, zero: 0, rooms})));
    assert.deepEqual(cards.map(card => [card.support, card.against]), rooms === 4 ? [[3, 0]] : []);
  }
});

test('连续四场中途实单回退，恢复采样后仍排除订正场，只用后续正常场次形成摘要', async t => {
  const {db, dispatch, submit, capture} = await fixture(t, pair);
  const history = [];
  for (let i = 0; i < 8; i++) {
    const {opening, live, measured, closed} = session(i, 'room');
    const event = decision(capture(opening, 0), 'alpha');
    submit('writer', event);
    const before = capture(live(9, 2000, i < 4 ? 3 : 2), 10_000);
    capture(live(10, 2100, 2), 10_000);
    const after = capture(live(11, 2200, 2), 10_000);
    assert.equal(before.costBasis.orderCount, i < 4 ? 3 : 2);
    assert.equal(after.costBasis.orderCount, 2);
    assert.deepEqual(capture(measured, 0).costBasis, measured.costBasis);
    capture(closed(15), 0);
    const {row} = dispatch('writer', {action: 'agentResult', id: event.id});
    const {sampleSize, models, cards} = dispatch('reader', overview);
    history.push({roomId: event.roomId, status: row.outcome.status, sampleSize, models, cards});
  }
  const flagged = db.prepare('SELECT DISTINCT roomId FROM td_knowledge_pairs WHERE corrected=1 ORDER BY roomId').all();
  assert.deepEqual(flagged.map(row => row.roomId), history.slice(0, 4).map(row => row.roomId));
  for (const row of history.slice(0, 7)) assert.deepEqual(row.cards, []);
  assert.deepEqual(history[7].cards.map(card => [card.sourceRoomId, card.support, card.against]), [[history[4].roomId, 3, 0]]);
  for (const [i, {status, sampleSize, models}] of history.entries()) {
    const rooms = i + 1, evaluated = Math.max(0, rooms - 4);
    assert.equal(status, i < 4 ? 'corrected' : 'within');
    assert.equal(sampleSize, rooms);
    assert.deepEqual(models, [{model: 'alpha', decisions: rooms, evaluated, within: evaluated, over: 0, zero: 0, rooms}]);
  }
});

function pairedClosure(day, second, orders, delay) {
  const {room, endedAt} = operatorScenario(start + day * dayMs + (second ? 50 : 0) * minute);
  const roomId = String(BigInt(room.roomId) + BigInt(day * 10 + Number(second)));
  const observedAt = endedAt + delay * minute;
  const spendByAccount = pair.map(accountId => ({accountId, at: observedAt, fen: 5000}));
  return {...room, roomId, observedAt, ordersAt: observedAt, endedAt, status: 'END', partial: false, spendByAccount,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    sessionSpendFen: 10000, orderCount: orders, costBasis: {firstAt: endedAt, through: endedAt,
      spendFen: 10000, orderCount: orders, unmatchedSpendFen: 0}};
}

test('跨场归纳随成熟、补录和订正逐次更新，按可见完整户组重算，重复重放不改原摘要', async t => {
  const {dispatch, record, db, authorize} = await fixture(t);
  const query = {action: 'experiencePatterns'};
  const list = (filters = {}) => dispatch('reader', {...query, ...filters});
  const stored = () => db.prepare('SELECT * FROM td_knowledge_patterns ORDER BY id').all();
  const costs = () => list({kind: 'adjacentCost'}).rows[0];
  for (let day = 0; day < 3; day++) {
    const prior = pairedClosure(day, false, 2, 15);
    record(prior);
    record(pairedClosure(day, true, 4, 14), pairedClosure(day, false, 2, 64));
    assert.equal(list().coverage.mature, 2 * day + 1);
    record(pairedClosure(day, true, 4, 15), pairedClosure(day, false, 2, 65));
    assert.partialDeepStrictEqual(costs(), {scope: 'personal', tier: ['single', 'emerging', 'reference'][day],
      support: day + 1, against: 0});
  }
  const first = stored();
  assert.equal(first.length, 2);
  assert.equal(first.length, list().total);
  assert.equal(list({scope: 'team'}).total, 0);
  assert.equal(list({tier: 'reference'}).total, 2);
  for (const row of first) assert.deepEqual(JSON.parse(row.payload), list().rows.find(x => x.id === row.id));
  record(pairedClosure(2, true, 4, 15), pairedClosure(2, false, 2, 65));
  assert.deepEqual(stored(), first);
  const page = list({limit: 1});
  assert.equal(page.truncated, true);
  assert.equal(page.sources.length, 6);
  assert.ok(page.sources.every(row => row.availableAt >= row.endedAt + 15 * minute));
  assert.deepEqual([...page.rows, ...list({limit: 1, offset: 1}).rows], list().rows);
  assert.doesNotMatch(JSON.stringify(page), /"binding"|"digest"|"seal"|"principal"|"orderBinding"/u);
  assert.throws(() => dispatch('writer', query), {status: 403});
  for (const values of [{limit: 101}, {kind: 'other'}, {scope: 'all'}, {offset: -1}, {admin: true}]) {
    assert.throws(() => list(values), {status: 400});
  }
  record(pairedClosure(2, true, 1, 16), pairedClosure(2, false, 2, 66));
  assert.partialDeepStrictEqual(costs(), {tier: 'emerging', support: 2, against: 1});
  assert.ok(costs().evidence.some(x => !x.support));
  assert.equal(stored().length, first.length);
  assert.notDeepEqual(stored(), first);
  authorize('reader', pair.slice(0, 1), 'grant');
  assert.equal(list().total, 0);
  assert.deepEqual(list().sources, []);
  assert.equal(list().coverage.sessions, 0);
  authorize('reader', [], 'grant');
  assert.throws(() => list(), {status: 403});
  assert.equal(dispatch('admin', query).total, 2);
});

test('归纳经验只引用本场开播前已核实的场次，迟到订正立即撤回旧判断，不向已结束或陌生房间返回全库', async t => {
  const {dispatch, record, db} = await fixture(t);
  const current = session(2, 'room').opening;
  const query = {action: 'experiencePatterns', referenceRoomId: current.roomId};
  const read = request => dispatch('reader', request);
  record(pairedClosure(0, false, 2, 15));
  record(pairedClosure(0, true, 4, 15));
  assert.equal(read(query).total, 0);
  record(current);
  const result = read(query);
  assert.equal(result.total, 2);
  assert.equal(result.sources.length, 2);
  assert.ok(result.sources.every(s => s.availableAt < current.startedAt));
  assert.equal(read({...query, referenceRoomId: '99999'}).total, 0);
  const delayed = pairedClosure(0, true, 1, 2 * 24 * 60);
  record(delayed);
  const live = session(2, 'room').live(110, 5000, 3);
  record(live);
  assert.equal(read({action: 'experiencePatterns'}).total, 2);
  db.exec('PRAGMA query_only=ON');
  assert.equal(read(query).total, 0);
  assert.deepEqual(read(query).sources, []);
});
