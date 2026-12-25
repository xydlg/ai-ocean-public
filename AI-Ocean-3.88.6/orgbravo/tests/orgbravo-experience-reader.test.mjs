import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {validExperiencePatterns, validExperienceRequest} from '../src/orgbravo/experience-reader.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, operatorStudy} from './orgbravo-learning-operator-history-fixture.mjs';

const signal = () => AbortSignal.timeout(10_000);
const query = {action: 'experiencePatterns'};
const reference = {...query, referenceRoomId: demoAccounts[0].host.roomId};
const minute = 60_000;
const groups = [demoAccounts.slice(0, 2), demoAccounts.slice(2)];
const pair = groups[0].map(row => row.accountId);

function histories(db, days) {
  const start = Date.parse('2026-12-12T09:00:00+08:00') - days * 86_400_000;
  const {record} = centerRecords(db, start);
  const views = [];
  for (const [i, accounts] of groups.entries()) {
    const {awemeId, anchorId, name: anchorName} = accounts[0].host;
    const accountIds = accounts.map(row => row.accountId);
    for (const restart of [0, 1]) {
      const {view} = operatorStudy({start: start + restart * 50 * minute, accountIds, anchorId, awemeId, anchorName});
      for (let day = 0; day < days; day++) {
        const roomId = String(710000000 + i * 10000 + restart * 100 + day);
        const base = restart ? 5800 : 9000;
        const orders = day === 0 && !restart ? 0 : restart ? 12 : 10;
        const earlyOrders = !orders ? 0 : orders - (day === 0 && i === 0 ? 1 : 3);
        for (const row of [view(day, 30, base - 700, earlyOrders), view(day, 55, base + day * 50, orders)]) {
          row.rooms[0].roomId = roomId;
          views.push(row);
        }
      }
    }
  }
  for (const row of views.sort((a, b) => a.asOf - b.asOf)) record(row);
}

async function fixture(t, days) {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const services = await scenario.fixture(t, scenario.points);
  const {center, db, tokens, call, now} = services;
  histories(db, days);
  const clock = createCenterClock({localNow: now, monotonicNow: () => performance.now()});
  const connection = {url: new URL(center.url), token: tokens.admin, clock};
  const sync = createKnowledgeSync({connection, scope: randomBytes(32).toString('hex'), lifetime: signal()});
  const view = await centerState(connection, signal(), 'summary');
  async function grant(action, accountIds) {
    const access = action === 'grant' ? 'permissions' : 'agentPermissions';
    const {version, operators} = await call('admin', {action: access}, 200);
    const {confirmation} = operators.find(row => row.deviceId === 'viewer');
    await call('admin', {action, deviceId: 'viewer', accountIds, version, confirmation}, 200);
  }
  return {...services, grant, sync, view, connection, read: body => sync.request(body, view, signal())};
}

test('工作台按知识库查看权限逐户读取归纳经验，贡献权限、调控权限和旧查询结果均不替代查看授权', async t => {
  const {center, directory, tokens, grant, now, call} = await fixture(t, 5);
  const client = await startClient({directory: join(directory, 'viewer'), port: 0, centerUrl: center.url, token: tokens.viewer, now});
  async function read(body, expected) {
    const response = await fetch(client.url + '/api/learning', {method: 'POST', signal: signal(),
      headers: {origin: client.url, 'x-orgbravo': '2.0', 'content-type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result.error));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (expected !== 200) assert.deepEqual(Object.keys(result), ['error']);
    return result;
  }
  try {
    await call('desk', query, 403);
    await read(query, 403);
    await grant('agentGrant', pair);
    await read(query, 403);
    await grant('grant', pair);
    const page = await read(reference, 200);
    assert.equal(page.ok, true);
    assert.equal(page.admin, false);
    assert.equal(page.coverage.groups, 1);
    assert.ok(page.rows.some(row => row.tier === 'stable'));
    assert.ok(page.rows.every(row => row.scope === 'personal'));
    assert.ok(page.sources.length > 0 && page.sources.every(row => row.accountIds.join() === pair.join()));
    assert.doesNotMatch(JSON.stringify(page), /learningKey|binding|revision|principal|orderBinding|proof/u);
    await read({...query, scope: 'unknown'}, 400);
    await grant('grant', pair.slice(0, 1));
    assert.deepEqual((await read(query, 200)).rows, []);
    assert.deepEqual((await read(reference, 200)).sources, []);
    await grant('grant', []);
    await read(query, 403);
  } finally { await client.close(); }
});

test('中心和客户端使用相同筛选规则，指定当前房间时只返回开播前已成熟的来源，分页无重复或多余来源', async t => {
  const {sync, read, call, view, now} = await fixture(t, 5);
  assert.ok(sync.central(query.action));
  for (const invalid of [{scope: 'all'}, {tier: 'validated'}, {kind: 'enable'}, {referenceRoomId: '01'},
    {referenceRoomId: 12}, {limit: 0}, {limit: 101}, {offset: -1}, {offset: 0.1}, {offset: Number.MAX_SAFE_INTEGER + 1},
    {roomId: '1234'}, {accountIds: pair}, {admin: true}]) {
    const body = {...query, ...invalid};
    assert.equal(validExperienceRequest(body), false);
    await assert.rejects(read(body), {status: 400});
    await call('admin', body, 400);
  }
  const page = await read(reference);
  const live = view.rooms.find(row => row.roomId === reference.referenceRoomId);
  assert.equal(page.admin, true);
  assert.equal(page.coverage.groups, 2);
  assert.ok(page.coverage.mature >= 22 && page.coverage.mature === page.coverage.sessions);
  assert.equal(page.coverage.windows[10], 1);
  assert.ok(page.sources.every(row => row.availableAt < live.startedAt));
  assert.ok(page.rows.some(row => row.scope === 'team' && row.anchors === 2));
  assert.ok(page.rows.some(row => row.scope === 'personal' && row.evidence.length > row.support + row.against));
  assert.ok(page.rows.some(row => row.kind === 'actionPace' && row.minutes === 10));
  assert.ok(validExperiencePatterns(page, reference, view, now()));
  const selected = {...reference, tier: 'stable', scope: 'team'};
  const expected = page.rows.filter(row => row.tier === selected.tier && row.scope === selected.scope);
  assert.ok(expected.length > 1);
  for (const [offset, row] of expected.entries()) {
    const body = {...selected, offset, limit: 1};
    const part = await read(body);
    assert.equal(part.total, expected.length);
    assert.equal(part.truncated, offset + 1 < expected.length);
    assert.deepEqual(part.rows, [row]);
    assert.deepEqual(new Set(part.sources.map(item => item.roomId)), new Set(row.evidence.flatMap(item => item.roomIds)));
    assert.ok(validExperiencePatterns(part, body, view, now()));
  }
  const beyond = await read({...selected, offset: Number.MAX_SAFE_INTEGER, limit: 100});
  assert.partialDeepStrictEqual(beyond, {rows: [], sources: [], total: expected.length, truncated: false});
  const missing = await read({...query, referenceRoomId: '123456'});
  assert.partialDeepStrictEqual(missing, {rows: [], sources: [], total: 0, coverage: {sessions: 0}, truncated: false});
});

function amendments(page, verify, changes) {
  for (const change of changes) {
    const copy = structuredClone(page);
    change(copy);
    assert.equal(verify(copy), false, String(change));
  }
}

test('重新核对实际回包的来源、权限和时间，拒绝异户、混入本场、未成熟来源及跨主播个人经验', async t => {
  const {call, view, now} = await fixture(t, 5);
  const body = {...reference, kind: 'adjacentPace', scope: 'personal'};
  const page = await call('admin', body, 200);
  const room = view.rooms.find(row => row.roomId === reference.referenceRoomId);
  const verify = data => validExperiencePatterns(data, body, view, now());
  assert.equal(page.rows.length, 1);
  assert.ok(verify(page));
  assert.equal(verify({...page, ok: false}), false);
  assert.equal(validExperiencePatterns(page, body, view, page.asOf - 1), false);
  assert.equal(validExperiencePatterns(page, body, view, page.asOf + 5 * minute), false);
  assert.equal(validExperiencePatterns(page, {...body, scope: 'team'}, view, now()), false);
  assert.equal(validExperiencePatterns(page, {...body, tier: 'single'}, view, now()), false);
  assert.equal(validExperiencePatterns(page, {...body, kind: 'spendPace'}, view, now()), false);
  assert.equal(validExperiencePatterns(page, {...body, referenceRoomId: '321'}, view, now()), false);
  amendments(view, state => validExperiencePatterns(page, body, state, now()), [
    state => { state.health.knowledge.read = false; },
    state => { state.health.knowledge.revision = ''; },
    state => { state.demo = true; },
    state => { state.company = 'other'; },
    state => { state.accounts = state.accounts.slice(1); },
    state => { state.accounts[0].awemes = []; },
    state => { state.accounts[0].company = 'other'; },
    state => { state.rooms.push(room); },
    state => { state.rooms.find(row => row.roomId === room.roomId).status = 'END'; },
  ]);
  amendments(page, verify, [
    data => { data.admin = false; },
    data => { data.asOf = view.asOf - 1; },
    data => { data.sources[0].availableAt = room.startedAt; },
    data => { data.sources[0].availableAt = data.sources[0].endedAt + 15 * minute - 1; },
    data => { data.sources[0].endedAt = data.sources[0].startedAt; },
    data => { data.sources[0].accountIds.push('665544'); },
    data => { data.sources[0].accountIds.pop(); },
    data => { data.sources[0].awemeId = 'other'; },
    data => { for (const source of data.sources) source.anchorId = '1234'; },
    data => { data.sources[0].roomId = room.roomId; },
    data => { data.sources.pop(); },
    data => { data.sources.push(data.sources[0]); },
    data => { data.sources.push({...data.sources[0], roomId: '123'}); },
    data => { data.sources[0].learningKey = '未知'; },
    data => { data.rows[0].evidence[0].roomIds.reverse(); },
    data => { data.rows[0].evidence[0].roomIds.push(data.sources[0].roomId); },
  ]);
});

test('按真实多日复盘复验样本、反例、等级、操作窗口和回包上限，任何一条异常整页不采用', async t => {
  const {view, read, now} = await fixture(t, 5);
  const page = await read(query);
  const verify = data => validExperiencePatterns(data, query, view, now());
  const first = data => data.rows.find(row => row.kind === 'openingCost' && row.scope === 'personal');
  const action = data => data.rows.find(row => row.kind === 'actionCost');
  assert.ok(verify(page));
  assert.ok(first(page).evidence.length > first(page).support);
  assert.equal(action(page).direction, 'decrease');
  amendments(page, verify, [
    data => { data.extra = '附加字段'; },
    data => { data.rows.pop(); },
    data => { data.total++; },
    data => { data.truncated = true; },
    data => { data.coverage.sessions = data.coverage.mature - 1; },
    data => { data.coverage.windows[10] = 0; },
    data => { data.coverage.windows[60] = 1; },
    data => { data.coverage.operators = 0; },
    data => { data.rows[0].id = data.rows[1].id; },
    data => { first(data).title = '过'.repeat(101); },
    data => { first(data).summary += '\u202e'; },
    data => { first(data).nextCheck = ' '; },
    data => { first(data).binding = '附加字段'; },
    data => { first(data).support = Number.MAX_SAFE_INTEGER; },
    data => { first(data).support = -1; },
    data => { first(data).against++; },
    data => { first(data).lastAt--; },
    data => { first(data).minutes = 10; },
    data => { first(data).evidence[0].detail = '长'.repeat(1025); },
    data => { first(data).evidence[0].support = false; },
    data => { first(data).evidence[0].at++; },
    data => { first(data).evidence[1] = first(data).evidence[0]; },
    data => { first(data).evidence = Array(21).fill(first(data).evidence[0]); },
    data => { action(data).tier = 'stable'; },
    data => { action(data).direction = 'other'; },
    data => { action(data).edition = 'room'; },
    data => { action(data).action = 'enable'; },
    data => { action(data).minutes = 15; },
    data => { delete action(data).minutes; },
    data => {
      const row = action(data);
      row.evidence[0].at -= 10 * minute;
      row.lastAt = row.evidence[0].at;
    },
  ]);
});

test('展示证据达到二十条后仍须保留反例，更新目录复核原响应时沿用首次查询时间下界', async t => {
  const {center, connection, view, now, read} = await fixture(t, 14);
  const body = {...reference, scope: 'team', kind: 'openingCost'};
  const page = await read(body);
  const [row] = page.rows;
  assert.equal(row.evidence.length, 20);
  assert.equal(row.against, 1);
  assert.ok(row.support > row.evidence.length);
  assert.equal(row.evidence.at(-1).support, false);
  const accounts = demoAccounts.map(row => row.accountId);
  center.center.watch('admin', accounts, accounts);
  await center.center.tick();
  const latest = await centerState(connection, signal(), 'summary');
  assert.ok(latest.asOf > page.asOf);
  assert.equal(validExperiencePatterns(page, body, latest, now()), false);
  const verify = data => validExperiencePatterns(data, body, latest, now(), view.asOf);
  assert.ok(verify(page));
  amendments(page, verify, [
    data => { data.rows[0].evidence.at(-1).support = true; },
    data => { data.rows[0].anchors = 1; },
    data => { data.rows[0].evidence.pop(); },
    data => { data.rows[0].support = data.coverage.mature; },
  ]);
});
