import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {createSessionObserver} from '../src/simple/center-sessions.mjs';
import {captureLiveSessionEvidence} from '../src/simple/live-session.mjs';
import {decideOfficialLiveRooms, officialIdentityConflicts, parseOfficialAnchorIdentity, retainOfficialLiveSnapshot,
  validateOfficialLiveSnapshot, validateTodayLiveSnapshot} from '../src/simple/official-live-rooms.mjs';

const now = Date.parse('2026-12-09T16:07:00.000Z');
const startedAt = Date.parse('2026-12-09T15:45:00.000Z');
const endedAt = Date.parse('2026-12-09T15:59:59.000Z');
const nextStart = Date.parse('2026-12-09T16:02:00.000Z');
const first = {company: 'orgbravo', accountId: '1876543210123456789'};
const second = {company: 'orgalpha', accountId: '1876543210123456790'};
const identity = {handle: 'actor_01', anchorId: '7451234567890123456'};
const other = {handle: 'actor_02', anchorId: '7451234567890123457'};
const mapping = 'aweme:' + identity.handle;
const anchor = {id: 'anchor-01', platformAnchorId: mapping, accounts: [first, second],
  bindings: [first, second].map(account => ({...account, boundAt: startedAt - 60_000}))};
const room = (overrides = {}) => ({...identity, roomId: '7654321234567890123', state: 'LIVING',
  startedAt, endedAt: null, ...overrides});
const closed = () => room({state: 'END', endedAt});
const next = () => room({roomId: '7654321234567890124', startedAt: nextStart});
const current = {id: 'active-01', platformSessionId: room().roomId, startedAt, startSource: 'platform'};
const snapshot = (scope = first, overrides = {}) => ({version: 1, ...scope, observedAt: now,
  status: 'ok', identities: [identity], rooms: [], ...overrides});
const decide = (snapshots, row = anchor) => decideOfficialLiveRooms({anchor: row, snapshots, now});
const active = {...anchor, activeSession: current};

test('快照严格限定结构、账号范围和精确的十进制 ID，并对完全相同的分页行去重', () => {
  const reply = snapshot(first, {identities: [other, identity, identity], rooms: [next(), room(), room()]});
  const validated = validateOfficialLiveSnapshot(reply, first);
  assert.deepEqual(validated.identities, [identity, other]);
  assert.deepEqual(validated.rooms.map(row => row.roomId), [room().roomId, next().roomId]);
  assert.deepEqual(validateOfficialLiveSnapshot(snapshot(first, {rooms: [room({state: 'END'})]})).rooms[0].endedAt, null);
  assert.equal(validateOfficialLiveSnapshot(reply, second), null);
  for (const invalid of [
    {...reply, source: 'oceanengine-browser'},
    {...reply, company: 'another-company'},
    {...reply, accountId: Number(first.accountId)},
    {...reply, observedAt: Math.floor(now / 1000)},
    {...reply, status: 'unknown'},
    {...reply, identities: [{...identity, handle: ' ' + identity.handle}]},
    {...reply, identities: [{...identity, handle: '内部\u00a0空白'}]},
    {...reply, identities: [{...identity, handle: '嵌入\u200b格式'}]},
    {...reply, identities: [{...identity, handle: '果'.repeat(129)}]},
    {...reply, rooms: [room({anchorId: '0' + identity.anchorId})]},
    {...reply, rooms: [room({roomId: Number(room().roomId)})]},
    {...reply, rooms: [room({startedAt: now + 1})]},
    {...reply, rooms: [room({endedAt})]},
    {...reply, rooms: [closed(), {...closed(), endedAt: startedAt}]},
    {...reply, rooms: [{...closed(), endedAt: now + 1}]},
  ]) assert.equal(validateOfficialLiveSnapshot(invalid), null);
  const handle = '🍎'.repeat(128);
  assert.equal(validateOfficialLiveSnapshot(snapshot(first, {identities: [{...identity, handle}]})).identities[0].handle, handle);
});

test('公开校验每次返回新建的可修改规范副本', () => {
  const input = snapshot(first, {identities: [{...identity}], rooms: [room()]});
  const saved = retainOfficialLiveSnapshot(input, first);
  const copy = validateOfficialLiveSnapshot(input, first);
  const fromSaved = validateOfficialLiveSnapshot(saved, first);
  assert.deepEqual(copy, fromSaved);
  assert.notEqual(copy, fromSaved);

  copy.status = 'unknown';
  copy.identities[0].handle = other.handle;
  copy.identities.push({...other});
  copy.rooms[0].state = 'PAUSE';
  copy.rooms.pop();
  fromSaved.observedAt++;
  fromSaved.rooms[0].state = 'PAUSE';
  assert.deepEqual(saved, input);
  assert.deepEqual(validateOfficialLiveSnapshot(input, first), input);
});

test('中台留存回执可复用，原始回执、授权范围、绑定和时效仍逐次核对', () => {
  const input = snapshot(first, {identities: [{...identity}], rooms: [room()]});
  const checked = retainOfficialLiveSnapshot(input, first);
  for (const value of [checked, checked.identities, checked.identities[0], checked.rooms, checked.rooms[0]]) {
    assert(Object.isFrozen(value));
  }
  assert.equal(retainOfficialLiveSnapshot(checked, first), checked);
  assert.equal(retainOfficialLiveSnapshot(checked, {...first, company: second.company}), null);
  assert.equal(retainOfficialLiveSnapshot(checked, {...first, accountId: second.accountId}), null);
  const duplicate = retainOfficialLiveSnapshot(snapshot(first, {rooms: [room(), room()]}), first);
  assert.equal(decide([checked, checked, duplicate]).state, 'living');

  input.rooms[0].state = 'PAUSE';
  const paused = retainOfficialLiveSnapshot(input, first);
  assert.equal(decide([paused]).state, 'paused');
  assert.equal(decide([checked, paused]).conflict, true);
  assert.equal(decide([checked]).state, 'living');
  const rebound = {...anchor, bindings: [{...first, boundAt: now + 1}]};
  assert.equal(decide([checked], rebound).observedAt, null);
  for (const at of [now - 1, now + 360_001]) {
    assert.equal(decideOfficialLiveRooms({anchor, snapshots: [checked], now: at}).observedAt, null);
  }

  input.rooms[0].startedAt = null;
  const today = validateTodayLiveSnapshot(input, first);
  assert.equal(today.rooms[0].startedAt, null);
  assert.equal(retainOfficialLiveSnapshot(today, first), null);
  assert.equal(validateOfficialLiveSnapshot(today, first), null);
  assert.equal(decide([input]).state, 'unknown');
});

test('未配置和旧映射只提供已授权、本绑定有效时段的候选，显式官方 ID 可以查询', () => {
  const wrongCompany = {company: second.company, accountId: first.accountId};
  const identityWithoutId = {...identity, anchorId: null};
  const beforeBinding = snapshot(second, {observedAt: now - 1000});
  const row = {...anchor, bindings: [{...first, boundAt: startedAt}, {...second, boundAt: now}]};
  const readings = [
    snapshot(first, {identities: [identityWithoutId]}),
    snapshot(second, {identities: [identity]}),
    beforeBinding,
    snapshot(wrongCompany, {identities: [other], rooms: [room(other)]}),
    snapshot({company: 'orgbravo', accountId: '987'}, {identities: [other], rooms: [room(other)]}),
  ];
  for (const platformAnchorId of [null, 'douyin:' + identity.anchorId, 'old-label']) {
    const decision = decide(readings, {...row, platformAnchorId});
    assert.equal(decision.state, 'unconfigured');
    assert.deepEqual(decision.events, []);
    assert.deepEqual(decision.candidates, [{...identity, accounts: [second, first]}]);
  }
  assert.equal(parseOfficialAnchorIdentity('aweme:Actor_01').handle, 'Actor_01');
  const stable = 'ocean-anchor:' + identity.anchorId;
  const decision = decide([snapshot(first, {rooms: [room({handle: null})]})], {...row, platformAnchorId: stable});
  assert.equal(decision.state, 'living');
  assert.equal(decision.roomId, current.platformSessionId);
  assert.equal(decision.events[0].anchorIdentity, stable);
  assert.deepEqual(decide([beforeBinding], row).candidates, []);
});

test('同一官方主播的抖音号与数字 ID 跨主播冲突，任一绑定户确证即可同时锁定双方', () => {
  const firstOwner = {...anchor, accounts: [first], bindings: [{...first, boundAt: now - 1000}]};
  const secondOwner = {...anchor, id: 'anchor-02', platformAnchorId: 'ocean-anchor:' + identity.anchorId,
    accounts: [second], bindings: [{...second, boundAt: now - 1000}]};
  const oldMapping = {...anchor, id: 'old-mapping', platformAnchorId: 'douyin:' + identity.anchorId, accounts: []};
  const check = snapshots => officialIdentityConflicts({anchors: [firstOwner, secondOwner, oldMapping], snapshots, now});
  const owners = new Set([firstOwner.id, secondOwner.id]);
  assert.deepEqual(check([snapshot(first)]), owners);
  assert.deepEqual(check([snapshot(second)]), owners);

  for (const unsupported of [
    snapshot(first, {identities: [{...identity, anchorId: null}]}),
    snapshot(first, {observedAt: now - 1001}),
    snapshot(first, {observedAt: now - 360_001}),
    snapshot(first, {observedAt: now + 1}),
    snapshot({...first, company: second.company}),
    snapshot({company: first.company, accountId: '999'}),
    snapshot(second, {identities: [other]}),
  ]) assert.deepEqual(check([unsupported]), new Set());

  const latestUnknown = snapshot(first, {status: 'unknown', identities: []});
  assert.deepEqual(check([snapshot(first, {observedAt: now - 500}), latestUnknown]), new Set());
  assert.deepEqual(check([snapshot(first), snapshot(first, {identities: [other]})]), new Set());

  const sameIdAnotherHandle = {handle: other.handle, anchorId: identity.anchorId};
  const anotherHandle = {...secondOwner, platformAnchorId: 'aweme:' + other.handle};
  assert.deepEqual(officialIdentityConflicts({anchors: [firstOwner, anotherHandle], now,
    snapshots: [snapshot(first), snapshot(second, {identities: [sameIdAnotherHandle]})]}), owners);
});

test('同一已配置抖音号保留从身份及房间取得的全部数字 ID，并按原证据顺序报告冲突', () => {
  const numeric = (id, anchorId) => ({id, platformAnchorId: 'ocean-anchor:' + anchorId, accounts: []});
  const firstOwner = numeric('first-numeric', identity.anchorId);
  const secondOwner = numeric('second-numeric', other.anchorId);
  const proofHolder = {id: 'other-binding', platformAnchorId: null, accounts: [first],
    bindings: [{...first, boundAt: now - 1_000}]};
  const anchors = [{...anchor, accounts: [], bindings: []}, secondOwner, firstOwner, proofHolder];
  const proof = snapshot(first, {identities: [{...identity, anchorId: null}, identity],
    rooms: [room({anchorId: other.anchorId})]});
  const conflicts = snapshots => [...officialIdentityConflicts({anchors, snapshots, now})];
  assert.deepEqual(conflicts([retainOfficialLiveSnapshot(proof, first)]), [anchor.id, firstOwner.id, secondOwner.id]);
  assert.deepEqual(conflicts([{...proof, observedAt: now - 1_001}]), []);
  assert.deepEqual(conflicts([proof, {...proof, rooms: []}]), []);
  assert.deepEqual([...officialIdentityConflicts({anchors: [firstOwner, {...firstOwner, id: 'numeric-twin'}], now})],
    [firstOwner.id, 'numeric-twin']);
});

test('跨户的同一房间只派发一次，较晚的空回执会替换同户旧回执，错户无法覆盖', () => {
  const firstLive = snapshot(first, {observedAt: now - 1000, rooms: [room()]});
  const secondLive = snapshot(second, {rooms: [room()]});
  const decision = decide([secondLive, firstLive, firstLive]);
  assert.equal(decision.state, 'living');
  assert.equal(decision.roomId, current.platformSessionId);
  assert.equal(decision.events.length, 1);
  assert.equal(decision.events[0].observedAt, now);
  const empty = decide([snapshot(), firstLive]);
  assert.equal(empty.state, 'idle');
  assert.deepEqual(empty.events, []);
  const wrongCompany = snapshot({...first, company: second.company}, {rooms: [closed()]});
  const isolated = decide([firstLive, wrongCompany], active);
  assert.equal(isolated.state, 'living');
  assert.equal(isolated.roomId, current.platformSessionId);
  assert.deepEqual(isolated.events, []);
});

test('空、部分失败、错人、缺少下播时间、暂停、准备、未来及过期回执不结束现有场次', () => {
  const unknown = snapshot(second, {status: 'unknown', identities: []});
  const cases = [
    [snapshot(), 'unknown'],
    [unknown, 'unknown'],
    [snapshot(first, {identities: [other], rooms: [room({...other, state: 'END', endedAt})]}), 'unknown'],
    [snapshot(first, {rooms: [room({state: 'END'})]}), 'unknown'],
    [snapshot(first, {rooms: [room({state: 'PAUSE'})]}), 'paused'],
    [snapshot(first, {rooms: [room({state: 'PREPARING'})]}), 'preparing'],
    [snapshot(first, {observedAt: now + 1, rooms: [closed()]}), 'unknown'],
    [snapshot(first, {observedAt: now - 7 * 60_000, rooms: [closed()]}), 'unknown'],
    [snapshot(first, {rooms: [next()]}), 'unknown'],
  ];
  for (const [reading, state] of cases) {
    const decision = decide([reading], active);
    assert.equal(decision.state, state);
    assert.deepEqual(decision.events, []);
    assert.equal(decision.roomId, state === 'unknown' ? null : current.platformSessionId);
  }
  const decisive = decide([unknown, snapshot(first, {rooms: [closed()]})], active);
  assert.equal(decisive.state, 'ended');
  assert.equal(decisive.events[0].endedAt, endedAt);
});

test('同房间的分页、同时间回执、跨户状态和抖音主播归属冲突会阻止场次事件', () => {
  const earlier = snapshot(first, {observedAt: now - 2000, rooms: [room()]});
  const explicitEnd = snapshot(second, {rooms: [closed()]});
  const cases = [
    [snapshot(first, {rooms: [room(), closed()]})],
    [snapshot(first, {rooms: [closed(), room({state: 'END', endedAt: endedAt + 1000})]})],
    [snapshot(first, {rooms: [room(), next()]})],
    [snapshot(first, {rooms: [room({startedAt: startedAt - 1000})]})],
    [snapshot(first, {rooms: [closed()]}), snapshot(first, {rooms: [room()]})],
    [earlier, explicitEnd],
    [snapshot(first, {rooms: [closed()]}), snapshot(second, {identities: [other], rooms: [room(other)]})],
    [snapshot(first, {rooms: [closed()]}), snapshot(second, {identities: [{...other, handle: identity.handle}]})],
    [snapshot(first, {rooms: [closed()]}), snapshot(second, {identities: [{...identity, handle: other.handle}]})],
    [snapshot(first, {rooms: [room({state: 'END', endedAt: nextStart + 1}), next()]})],
  ];
  for (const readings of cases) {
    const decision = decide(readings, active);
    assert.equal(decision.conflict, true);
    assert.equal(decision.state, 'unknown');
    assert.deepEqual(decision.events, []);
  }
  // A later complete same-account read supersedes an out-of-order END.
  const superseded = decide([snapshot(), snapshot(first, {observedAt: now - 1000, rooms: [closed()]})], active);
  assert.equal(superseded.conflict, false);
  assert.deepEqual(superseded.events, []);
});

test('匹配活跃场次可使用隔天的明确下播，历史目录仅收录绑定后近期实际结束的场次', () => {
  const reading = snapshot(first, {rooms: [next(), closed()]});
  assert.deepEqual(decide([reading], active).events.map(event => [event.platformSessionId, event.endedAt]),
    [[current.platformSessionId, endedAt], [next().roomId, null]]);
  const noActive = decide([reading]);
  assert.deepEqual(noActive.events.map(event => event.platformSessionId), [next().roomId]);

  const recentEnd = room({state: 'END', endedAt: now - 60_000});
  assert.equal(decide([snapshot(first, {rooms: [recentEnd]})]).events[0].endedAt, recentEnd.endedAt);
  const boundLate = {...anchor, bindings: [{...first, boundAt: startedAt + 60_000}, anchor.bindings[1]]};
  assert.deepEqual(decide([snapshot(first, {rooms: [recentEnd]})], boundLate).events, []);
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'official-live-rooms-'));
  let at = startedAt - 10 * 60_000;
  const clock = () => at;
  const ledger = createAnchorLedger({directory, clock});
  t.after(async () => { ledger.close(); await rm(directory, {recursive: true, force: true}); });
  const entry = ledger.save({name: '已确认抖音号', accounts: [first, second], platformAnchorId: mapping});
  const roster = () => ledger.roster()[0];
  const ended = [];
  const observer = createSessionObserver({ledger, clock, endMode: id => ended.push(id)});
  return {directory, ledger, entry, roster, ended, observer, setClock(value) { at = value; }};
}

test('后台只应用进程内确证的事件，明确结束隔天场次后开始新房间且只交接一次', async t => {
  const f = await fixture(t);
  const at = endedAt - 1000;
  f.setClock(at);
  const firstRead = snapshot(first, {observedAt: at, rooms: [room()]});
  const [opening] = decideOfficialLiveRooms({anchor: f.roster(), snapshots: [firstRead], now: at}).events;
  assert.equal(f.observer.applyOfficialEvent({...opening}, f.roster()), false);
  assert.equal(f.observer.applyOfficialEvent(opening, {...f.roster(), id: 'other-anchor'}), false);
  assert.equal(f.observer.applyOfficialEvent(opening, {...f.roster(), accounts: [second]}), false);
  assert.equal(f.roster().activeSession, null);

  const file = join(f.directory, 'legacy-live.json');
  await writeFile(file, JSON.stringify({version: 1, records: [{...first, platformAt: at, ...opening}]}), {mode: 0o600});
  const frame = {...first, source: 'oceanengine-browser', completedAt: at, statDate: '2026-12-09'};
  await captureLiveSessionEvidence(frame, file);
  f.observer.observe(frame, f.roster());
  assert.equal(f.roster().activeSession, null);
  assert.equal(f.observer.applyOfficialEvent(opening, f.roster()), true);
  assert.equal(f.roster().activeSession.startSource, 'platform');
  assert.deepEqual(f.ledger.getOpening(f.entry.id), [first, second].map(account => ({...account, projectIds: []})));
  assert.deepEqual(f.ended, []);

  f.setClock(now);
  const before = f.roster();
  const previousId = before.activeSession.id;
  const reads = [snapshot(first, {rooms: [closed(), next()]}), snapshot(second, {rooms: [closed(), next()]})];
  const decision = decide(reads, before);
  assert.equal(decision.roomId, next().roomId);
  const [end, start] = decision.events;
  assert.equal(f.observer.applyOfficialEvent(end, before), true);
  assert.equal(f.observer.applyOfficialEvent(end, before), false);
  assert.equal(f.observer.applyOfficialEvent(start, f.roster()), true);
  assert.equal(f.observer.applyOfficialEvent(end, f.roster()), false);
  assert.deepEqual(decide(reads, f.roster()).events, []);
  assert.deepEqual(f.ended, [f.entry.id]);
  assert.deepEqual(f.ledger.history({id: f.entry.id}).sessions.map(row =>
    [row.id, row.platformSessionId, row.endedAt]), [[previousId, current.platformSessionId, endedAt]]);
  assert.equal(f.roster().activeSession.platformSessionId, next().roomId);
});

test('人工场次开播时点不同则保留，匹配实际开播的明确下播可结束原场次', async t => {
  const f = await fixture(t);
  f.setClock(startedAt);
  const opened = f.ledger.start({id: f.entry.id, revision: f.entry.revision}).activeSession;
  f.setClock(now);
  const wrong = {...closed(), startedAt: startedAt - 1000};
  const conflict = decide([snapshot(first, {rooms: [wrong, next()]})], f.roster());
  assert.equal(conflict.state, 'unknown');
  assert.deepEqual(conflict.events, []);
  assert.equal(f.roster().activeSession.id, opened.id);
  const [close, start] = decide([snapshot(first, {rooms: [closed(), next()]})], f.roster()).events;
  assert.equal(f.observer.applyOfficialEvent(close, f.roster()), true);
  assert.equal(f.observer.applyOfficialEvent(start, f.roster()), true);
  assert.equal(f.ledger.history({id: f.entry.id}).sessions[0].id, opened.id);
  assert.deepEqual(f.ended, [f.entry.id]);
});

test('消耗推断只接受覆盖触发读数的真实官方读取时间', async t => {
  const f = await fixture(t);
  const id = f.entry.id;
  function daily(at, spendFen) {
    f.setClock(at);
    const report = value => ({status: 'ok', dailyReadAt: at, totals: {spendFen: value}});
    f.ledger.record({...first, source: 'oceanengine-api', statDate: '2026-12-10',
      sampledAt: at, completedAt: at, editionReports: {standard: report(spendFen), marketing: report(0)}},
    {spendStart: {id, opening: () => []}});
  }
  daily(nextStart, 1000);
  daily(nextStart + 60_000, 2000);
  const inferred = f.roster().activeSession;
  assert.equal(inferred.startSource, 'spend');

  f.setClock(now);
  const actual = {...next(), startedAt: nextStart + 20_000};
  const prior = snapshot(first, {observedAt: nextStart + 30_000, rooms: [actual]});
  const [tooEarly] = decide([prior], f.roster()).events;
  assert.equal(Object.hasOwn(tooEarly, 'platformAt'), false);
  assert.equal(f.observer.applyOfficialEvent(tooEarly, f.roster()), false);
  assert.equal(f.roster().activeSession.startSource, 'spend');

  const confirmed = snapshot(second, {rooms: [actual]});
  const [event] = decide([prior, confirmed], f.roster()).events;
  assert.equal(f.observer.applyOfficialEvent(event, f.roster()), true);
  const {id: sessionId, startedAt: actualStart, platformSessionId, startSource} = f.roster().activeSession;
  assert.deepEqual([sessionId, actualStart, platformSessionId, startSource],
    [inferred.id, actual.startedAt, actual.roomId, 'platform']);
  assert.deepEqual(f.ended, []);
});
