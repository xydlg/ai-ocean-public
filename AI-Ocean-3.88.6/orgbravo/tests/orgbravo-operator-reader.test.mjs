import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {validOperatorLessons, validOperatorReasonResult, validOperatorRequest} from '../src/orgbravo/operator-reader.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, operatorStudy} from './orgbravo-learning-operator-history-fixture.mjs';

const minute = 60_000;
const day = 1440 * minute;
const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
const {room, single, pair, points} = scenario;
const lessons = {action: 'operatorLessons'};
const episodes = {...lessons, view: 'episodes'};
const reference = {...lessons, referenceRoomId: demoAccounts[0].host.roomId};
const signal = () => AbortSignal.timeout(10_000);

async function fixture(t, samples = points) {
  const services = await scenario.fixture(t, samples);
  const {center, tokens, now} = services;
  const clock = createCenterClock({localNow: now, monotonicNow: () => performance.now()});
  const connection = {url: new URL(center.url), token: tokens.admin, clock};
  const sync = createKnowledgeSync({connection, scope: randomBytes(32).toString('hex'), lifetime: signal()});
  const state = () => centerState(connection, signal(), 'summary');
  const view = await state();
  return {...services, view, state, sync, read: body => sync.request(body, view, signal())};
}

function extraDays(db, days) {
  const start = room.startedAt - (days + 1) * day;
  const history = centerRecords(db, start);
  const {view, firstAction} = operatorStudy({...room, start, anchorName: room.name});
  for (let n = 1; n <= days; n++) {
    for (const [m, spend, orders] of points) history.record(view(n, m, spend, n === 1 && m === 28 ? 4 : orders));
    const end = view(n, 55, 8500, 10);
    history.record(end);
    assert.equal(history.read(end.rooms[0], firstAction(n)).events.length, 1);
  }
}

function recordLog(db, closed, at) {
  const store = createActivityStore(db);
  const live = {...closed, endedAt: null, status: 'LIVING'};
  const [accountId] = closed.accountIds;
  const last = closed.endedAt + day;
  store.remember(live, accountId, {marketing: [{id: '901', awemeId: closed.awemeId}]}, closed.startedAt + minute);
  const row = {at, operator: '投手甲', objectType: '单元', objectId: '901', objectName: '测试广告',
    title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};
  for (const id of closed.accountIds) store.save(closed, id, id === accountId ? [row] : [],
    {through: closed.endedAt - 1, last, reconciled: last, status: 'ok', complete: true});
}

function rejectChanges(value, verify, changes) {
  assert.equal(verify(value), true);
  for (const apply of changes) {
    const copy = structuredClone(value);
    apply(copy);
    assert.equal(verify(copy), false, String(apply));
  }
}

test('桌面只读查询逐次核实知识库查看权限，贡献或调控授权不能代替，少一户即隐藏整场', async t => {
  const {center, directory, tokens, call, now, sync} = await fixture(t);
  assert.equal(sync.central(lessons.action), true);
  const client = await startClient({directory: join(directory, 'viewer'), port: 0, centerUrl: center.url, token: tokens.viewer, now});
  async function read(body, status) {
    const response = await fetch(client.url + '/api/learning', {method: 'POST', signal: signal(),
      headers: {origin: client.url, 'x-orgbravo': '2.0', 'content-type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
    return result;
  }
  async function grant(action, accountIds) {
    const {version, operators} = await call('admin', {action: action === 'grant' ? 'permissions' : 'agentPermissions'}, 200);
    const {confirmation} = operators.find(row => row.deviceId === 'viewer');
    await call('admin', {action, deviceId: 'viewer', accountIds, version, confirmation}, 200);
  }
  try {
    await call('desk', episodes, 403);
    await read(lessons, 403);
    await grant('agentGrant', pair);
    await read(episodes, 403);
    await grant('grant', pair);
    const page = await read(reference, 200);
    assert.partialDeepStrictEqual(page, {admin: false, ok: true, coverage: {episodes: 1, comparable: 1}});
    const item = await read({...episodes, roomId: room.roomId}, 200);
    assert.deepEqual(item.sources[0].accountIds, pair);
    assert.equal(item.rows[0].id, page.rows[0].evidence[0].episodeId);
    assert.doesNotMatch(JSON.stringify(item), /binding|principal|revision|objectId|targetId|learningKey|测试投手|测试单元/u);
    const note = {action: 'operatorReason', roomId: room.roomId, episodeId: item.rows[0].id, code: 'test', updatedAt: 0};
    await read(note, 403);
    await call('viewer', note, 403);
    await read({...episodes, tier: 'stable'}, 400);
    await grant('grant', pair.slice(0, 1));
    for (const body of [reference, {...episodes, roomId: room.roomId}]) {
      assert.partialDeepStrictEqual(await read(body, 200), {rows: [], sources: [], total: 0, coverage: {episodes: 0}});
    }
    await grant('grant', []);
    await read(episodes, 403);
  } finally { await client.close(); }
});

test('中心和桌面按视图共用筛选、定位和分页约束，拒绝跨视图或夹带权限字段', async t => {
  const {read, call} = await fixture(t);
  assert.equal(validOperatorRequest(Object.assign(Object.create({limit: 51}), lessons)), false);
  assert.equal(validOperatorRequest({...lessons, view: undefined}), false);
  for (const invalid of [{view: 'other'}, {scope: 'all'}, {kind: 'bid'}, {tier: 'good'}, {stage: 'start'},
    {quality: 'comparable'}, {roomId: '34'}, {view: 'episodes', scope: 'team'}, {view: 'episodes', tier: 'stable'},
    {view: 'episodes', quality: 'ok'}, {view: 'episodes', roomId: '12', referenceRoomId: '13'},
    {view: 'episodes', roomId: '12', awemeId: 'host'}, {awemeId: 'host', referenceRoomId: '12'},
    {referenceRoomId: '01'}, {view: 'episodes', roomId: 12}, {awemeId: 'a b'}, {limit: 0}, {limit: 51}, {limit: 2.5},
    {offset: -1}, {offset: Number.MAX_SAFE_INTEGER + 1}, {accountIds: pair}, {admin: true}]) {
    const body = {...lessons, ...invalid};
    assert.equal(validOperatorRequest(body), false);
    await assert.rejects(read(body), {status: 400});
    await call('admin', body, 400);
  }
  const result = await read({...lessons, view: 'lessons', awemeId: room.awemeId, tier: 'single', scope: 'personal'});
  assert.equal(result.total, 1);
  assert.equal((await read({...lessons, awemeId: room.awemeId, scope: 'team'})).total, 0);
  assert.equal((await read({...episodes, roomId: single.roomId})).total, 0);
  assert.equal((await read({...episodes, awemeId: room.awemeId, quality: 'observed'})).total, 0);
  assert.equal((await read({...episodes, awemeId: room.awemeId, quality: 'comparable', stage: 'opening', kind: 'bidDown'})).total, 1);
  assert.partialDeepStrictEqual(await read({...lessons, referenceRoomId: '1234'}), {rows: [], sources: [], coverage: {sessions: 0}});
});

test('跨日归纳只展示八组代表证据并保留反例，分页仅返回本页引用的来源', async t => {
  const {read, db, view, now} = await fixture(t);
  extraDays(db, 21);
  const page = await read(reference);
  const [row] = page.rows;
  assert.partialDeepStrictEqual(row, {support: 21, against: 1, episodes: 22, tier: 'stable'});
  assert.equal(row.evidence.length, 8);
  assert.equal(row.evidence.at(-1).outcome, 'against');
  assert.equal(page.sources.length, 8);
  rejectChanges(page, data => validOperatorLessons(data, reference, view, now()), [
    p => { p.rows[0].evidence.at(-1).outcome = 'support'; },
    p => { p.rows[0].evidence.pop(); },
    p => { p.rows[0].evidence[0].episodeId = p.rows[0].evidence[1].episodeId; },
    p => { p.rows[0].evidence[0].roomId = '777'; },
    p => { p.rows[0].support++; },
    p => { p.rows[0].days++; },
    p => { p.rows[0].actions--; },
    p => { p.rows[0].observed++; },
    p => { p.rows[0].lastAt++; },
    p => { p.rows[0].stage = 'late'; },
    p => { p.rows[0].tier = 'single'; },
    p => { p.rows[0].title = '长'.repeat(101); },
    p => { p.rows[0].summary += '\u202e'; },
    p => { p.rows[0].evidence[0].requestId = '777'; },
  ]);
  const first = await read(episodes), second = await read({...episodes, offset: 20});
  assert.equal(first.rows.length, 20);
  assert.equal(first.truncated, true);
  assert.equal(second.truncated, false);
  assert.equal(second.rows.length, 2);
  for (const part of [first, second]) {
    assert.deepEqual(new Set(part.sources.map(item => item.roomId)), new Set(part.rows.map(item => item.roomId)));
  }
  const all = await read({...episodes, limit: 50});
  assert.deepEqual([...first.rows, ...second.rows], all.rows);
  assert.partialDeepStrictEqual(await read({...episodes, offset: Number.MAX_SAFE_INTEGER}),
    {rows: [], sources: [], total: 22, truncated: false});
});

test('两位主播各一组可同时生成三条归纳，不允许把其他主播的操作混为个人经验', async t => {
  const {view, now, db, read} = await fixture(t, []);
  recordLog(db, single, scenario.stamp(16));
  const page = await read(lessons);
  assert.equal(page.total, 3);
  assert.equal(page.coverage.incomplete, 2);
  assert.equal(page.rows.filter(row => row.scope === 'personal').length, 2);
  assert.ok(page.rows.every(row => row.tier === 'observation' && !row.support && !row.against));
  const current = await read(reference);
  assert.deepEqual(current.rows.map(row => row.scope), ['personal', 'team']);
  assert.equal(current.rows[1].anchors, 2);
  assert.equal((await read({...episodes, quality: 'incomplete'})).rows[0].primary, null);
  rejectChanges(current, data => validOperatorLessons(data, reference, view, now()), [
    p => { p.rows[0].evidence[0].roomId = single.roomId; },
    p => { p.rows[1].anchors = 1; },
    p => { p.rows[1].evidence[0].roomId = p.rows[1].evidence[1].roomId; },
    p => { p.rows[1].tier = 'single'; },
    p => { p.rows[0].evidence[0].outcome = 'support'; },
  ]);
});

test('引用前后按服务时钟、当前目录和完整户组复验，剔除本场及开播后才可知的记录', async t => {
  const {call, view, now, center, state} = await fixture(t);
  const body = {...reference, view: 'episodes'};
  const page = await call('admin', body, 200);
  const live = v => v.rooms.find(row => row.roomId === body.referenceRoomId);
  const verify = data => validOperatorLessons(data, body, view, now());
  assert.equal(page.sources.length, 1);
  assert.ok(page.sources[0].availableAt < live(view).startedAt);
  assert.equal(validOperatorLessons(page, body, view, page.asOf - 1), false);
  assert.equal(validOperatorLessons(page, body, view, page.asOf + 5 * minute), false);
  for (const fields of [{kind: 'bidUp'}, {stage: 'late'}, {quality: 'observed'}, {referenceRoomId: '7'}]) {
    assert.equal(validOperatorLessons(page, {...body, ...fields}, view, now()), false);
  }
  rejectChanges(view, v => validOperatorLessons(page, body, v, now()), [
    v => { v.health.knowledge.read = false; },
    v => { v.health.knowledge.revision = ''; },
    v => { v.health.directoryAt -= 5 * minute; },
    v => { v.health.ordersEnabled = false; },
    v => { v.demo = true; },
    v => { v.company = 'other'; },
    v => { v.accounts.shift(); },
    v => { v.accounts[1].awemes = []; },
    v => { v.accounts[0].company = 'other'; },
    v => { v.rooms.push(live(v)); },
    v => { live(v).status = 'END'; },
    v => { live(v).observedAt -= 5 * minute; },
    v => { live(v).mixed = true; },
  ]);
  rejectChanges(page, verify, [
    p => { p.ok = false; },
    p => { p.admin = false; },
    p => { p.asOf = view.asOf - 1; },
    p => { p.sources[0].availableAt = live(view).startedAt; },
    p => { p.sources[0].availableAt = p.sources[0].endedAt + 15 * minute - 1; },
    p => { p.sources[0].startedAt = p.sources[0].endedAt; },
    p => { p.sources[0].accountIds.push(single.accountIds[0]); },
    p => { p.sources[0].accountIds.push('707'); },
    p => { p.sources[0].accountIds.push(pair[0]); },
    p => { p.sources[0].awemeId = single.awemeId; },
    p => { p.sources[0].anchorId = single.anchorId; },
    p => { p.sources[0].roomId = p.rows[0].roomId = body.referenceRoomId; },
    p => { p.sources[0].binding = '未知'; },
    p => { p.sources.pop(); },
    p => { p.sources.push(p.sources[0]); },
  ]);
  const ids = demoAccounts.map(row => row.accountId);
  center.center.watch('admin', ids, ids);
  await center.center.tick();
  const latest = await state();
  assert.ok(latest.asOf > page.asOf);
  assert.equal(validOperatorLessons(page, body, latest, now()), false);
  assert.ok(validOperatorLessons(page, body, latest, now(), view.asOf));
});

test('逐笔核对操作来源、金额与五个窗口，任一异常或泄露内部字段时整页拒绝', async t => {
  const {read, now, view} = await fixture(t);
  const page = await read(episodes);
  const item = p => p.rows[0];
  const change = p => item(p).changes[0];
  const main = p => item(p).windows[2];
  assert.partialDeepStrictEqual(item(page), {kind: 'bidDown', quality: 'comparable', primary: 10});
  assert.equal(item(page).windows[4].status, 'partial');
  rejectChanges(page, data => validOperatorLessons(data, episodes, view, now()), [
    p => { p.rows.pop(); },
    p => { p.truncated = true; },
    p => { p.total++; },
    p => { p.coverage.withLogs = 0; },
    p => { p.coverage.actions++; },
    p => { p.coverage.comparable--; },
    p => { p.coverage.windows[10]--; },
    p => { p.coverage.windows[3]++; },
    p => { p.coverage.windows[60] = 1; },
    p => { item(p).primary = 30; },
    p => { item(p).quality = 'incomplete'; },
    p => { item(p).complete = false; },
    p => { item(p).corrected = true; },
    p => { item(p).id = '1234'; },
    p => { item(p).stage = 'steady'; },
    p => { item(p).until--; },
    p => { item(p).objectId = '777'; },
    p => { change(p).targetId = '777'; },
    p => { change(p).source = 'system'; },
    p => { change(p).compound = true; },
    p => { change(p).rateBefore = 1; },
    p => { change(p).edition = 'project'; },
    p => { change(p).action = 'adjust'; },
    p => { change(p).previous = 100; },
    p => { change(p).next = 0; },
    p => { change(p).at++; },
    p => { item(p).windows.reverse(); },
    p => { item(p).windows.pop(); },
    p => { main(p).before.spendFen = -1; },
    p => { main(p).after.orders = null; },
    p => { main(p).before.through--; },
    p => { main(p).after.from = item(p).at; },
    p => { main(p).before = null; },
    p => { main(p).status = 'partial'; },
    p => { item(p).windows[4].status = 'ready'; },
  ]);
});

test('只有三分钟双侧读数时保留观察，不能升级为可比或计票', async t => {
  const {read, view, now} = await fixture(t, [[12, 500, 1], points[1], points[2], [20, 4300, 5]]);
  const page = await read(episodes);
  assert.partialDeepStrictEqual(page.rows[0], {quality: 'observed', primary: 3});
  assert.partialDeepStrictEqual((await read(lessons)).rows[0], {tier: 'observation', support: 0, against: 0, observed: 1});
  rejectChanges(page, data => validOperatorLessons(data, episodes, view, now()), [
    p => { p.rows[0].quality = 'comparable'; },
    p => { p.rows[0].primary = 10; },
  ]);
});

test('复核较早未操作对照的阶段、实际时长与时序，排除和主窗口交叠的记录', async t => {
  const {db, read, view, now} = await fixture(t);
  const start = room.startedAt - 2 * day, at = m => start + m * minute;
  const {record} = centerRecords(db, start);
  const history = operatorStudy({...room, start, anchorName: room.name});
  let last;
  for (const m of [31, 41, 51, 64, 74, 76, 86, 96, 106, 120]) {
    const ended = m === 120;
    const value = history.view(0, m + (ended ? 15 : 0), m * 100, m);
    last = value.rooms[0];
    Object.assign(last, {status: ended ? 'END' : 'LIVING', endedAt: ended ? at(m) : null});
    Object.assign(last.costBasis, {firstAt: at(m), through: at(m)});
    record(value);
  }
  recordLog(db, last, at(75));
  const body = {...episodes, roomId: last.roomId};
  const page = await read(body);
  const baseline = p => p.rows[0].baseline;
  assert.equal(baseline(page).minutes, 10);
  rejectChanges(page, data => validOperatorLessons(data, body, view, now()), [
    p => { baseline(p).minutes = 3; },
    p => { baseline(p).before.from = at(29); },
    p => { baseline(p).before.through++; },
    p => { baseline(p).before.spendFen = 0; },
    p => { baseline(p).before.spendFen *= 2; },
    p => { baseline(p).before.orders *= 2; },
    p => { baseline(p).after.through--; },
    p => {
      for (const part of [baseline(p).before, baseline(p).after]) {
        part.from += 14 * minute;
        part.through += 14 * minute;
      }
    },
  ]);
});

test('管理员按原场次和操作组补注原因，幂等提交不改时间，拒绝覆盖新标注及将迟到标注带入开场', async t => {
  const {read, view, now, call, sync} = await fixture(t);
  const [item] = (await read(episodes)).rows;
  const update = {action: 'operatorReason', roomId: item.roomId, episodeId: item.id, updatedAt: 0, code: 'closing'};
  assert.ok(sync.central(update.action));
  for (const fields of [{code: '其他'}, {code: 'manual'}, {updatedAt: -1}, {updatedAt: '0'}, {roomId: 1},
    {episodeId: item.id.slice(1)}, {text: '不接受自由文本'}, {source: 'manual'}]) {
    await assert.rejects(read({...update, ...fields}), {status: 400});
    await call('admin', {...update, ...fields}, 400);
  }
  await assert.rejects(read({...update, roomId: single.roomId}), {status: 409});
  const saved = await read(update);
  assert.partialDeepStrictEqual(saved, {ok: true, reason: {code: 'closing'}});
  assert.deepEqual(await read(update), saved);
  await assert.rejects(read({...update, code: 'test'}), {status: 409});
  const result = await call('admin', update, 200);
  rejectChanges(result, data => validOperatorReasonResult(data, update, now()), [
    p => { p.reason.updatedAt = now() + minute; },
    p => { p.reason.updatedAt = 0; },
    p => { p.reason.code = 'control'; },
    p => { p.reason.author = 'admin'; },
    p => { p.roomId = single.roomId; },
    p => { p.episodeId = '0'.repeat(64); },
  ]);
  const page = await read(episodes);
  assert.deepEqual(page.rows[0].reason, saved.reason);
  const playback = {...episodes, view: 'sequences'};
  const replay = await read(playback);
  assert.ok(validOperatorLessons(replay, playback, view, now()));
  assert.partialDeepStrictEqual(replay.rows[0], {reason: saved.reason, strategy: 'closing', risk: 'neutral', outcome: 'observed'});
  assert.equal((await read({...reference, view: 'sequences'})).rows[0].reason, undefined);
  assert.equal((await read(lessons)).rows[0].tier, 'observation');
  rejectChanges(page, data => validOperatorLessons(data, episodes, view, now()), [
    p => { p.rows[0].reason = null; },
    p => { p.rows[0].reason.code = 'invalid'; },
    p => { p.rows[0].reason.updatedAt = p.asOf + 1; },
  ]);
  const body = {...reference, view: 'episodes'};
  const opening = await read(body);
  assert.equal(Object.hasOwn(opening.rows[0], 'reason'), false);
  assert.equal((await read(reference)).rows[0].tier, 'single');
  rejectChanges(opening, data => validOperatorLessons(data, body, view, now()), [
    p => { p.rows[0].reason = saved.reason; },
  ]);
  const cleared = await read({...update, updatedAt: saved.reason.updatedAt, code: 'unknown'});
  assert.ok(cleared.reason.updatedAt > saved.reason.updatedAt);
  assert.deepEqual((await read(episodes)).rows[0].reason, cleared.reason);
});
