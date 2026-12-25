import assert from 'node:assert/strict';
import test from 'node:test';
import {evidenceLifetimeMs} from '../src/dashboard/analysis-evidence.mjs';
import {decideOfficialLiveRooms, validateOfficialLiveSnapshot, validateTodayLiveSnapshot} from '../src/simple/official-live-rooms.mjs';
import {officialTodayLiveRoomSources, summarizeTodayLiveOverview, summarizeTodayLiveRooms,
  validateTodayLiveOverviewAccount, validateTodayLiveRoomSource} from '../src/simple/today-live-rooms.mjs';

const minute = 60_000;
const midnight = Date.parse('2026-12-10T00:00:00+08:00');
const now = midnight + 5 * minute;
const decimals = index => String(index).padStart(5, '0');
const account = (index, company = 'orgbravo') => ({company, accountId: '18765432101234' + decimals(index)});
const a = account(1);
const b = account(2, 'orgalpha');
const c = account(3);
const room = (index, startedAt, state = 'LIVING', endedAt = null) => ({
  roomId: '76543210987654' + decimals(index), anchorId: '74543210987654' + decimals(index), handle: `actor_${index}`,
  startedAt, endedAt, state,
});
const snapshot = ({company, accountId}, rooms = [], options = {}) => ({version: 1, company, accountId, status: 'ok',
  observedAt: now, identities: rooms.map(({handle, anchorId}) => ({handle, anchorId})), rooms, ...options});
const summarize = (accounts, snapshots, options) => summarizeTodayLiveRooms({accounts, snapshots, now, ...options});
const nicknameKey = ({company, accountId}, identity) => `${company}/${accountId}/${identity}`;

test('北京时间今日按场次实际占用时段计入，昨天结束和恰在零点结束的场次归昨天', () => {
  const living = room(1, midnight - 10 * minute);
  const paused = room(2, midnight - 3 * minute, 'PAUSE');
  const ended = room(3, midnight - 7 * minute, 'END', midnight + minute);
  const endedYesterday = room(4, midnight - 12 * minute, 'END', midnight - 1);
  const endedAtMidnight = room(5, midnight - 20 * minute, 'END', midnight);
  const unknownFinishYesterday = room(6, midnight - 22 * minute, 'END');
  const unknownFinishToday = room(7, midnight + minute, 'END');
  const startedAtMidnight = room(8, midnight);
  const preparingToday = room(9, midnight + 4 * minute, 'PREPARING');
  const preparingYesterday = room(10, midnight - 21 * minute, 'PREPARING');
  const result = summarize([a], [snapshot(a, [living, paused, ended, endedYesterday, endedAtMidnight,
    unknownFinishYesterday, unknownFinishToday, startedAtMidnight, preparingToday, preparingYesterday])], {scope: 'authorized'});
  assert.deepEqual(result, {scope: 'authorized', date: '2026-12-10', observedAt: now,
    coverage: {total: 1, ready: 1, pending: 0, failed: 0},
    rooms: [preparingToday, unknownFinishToday, startedAtMidnight, paused, ended, living]
      .map(row => ({...row, nickname: null, accounts: [a]}))});
});

test('今日房间可以缺开播时间，托管仍要求有真实开播时间', () => {
  const living = room(1, null);
  const reading = snapshot(a, [living]);
  assert.deepEqual(validateTodayLiveSnapshot(reading, a), reading);
  assert.equal(validateOfficialLiveSnapshot(reading, a), null);
  assert.equal(validateTodayLiveSnapshot(reading, b), null);
  const anchor = {id: 'anchor', platformAnchorId: 'ocean-anchor:' + living.anchorId, accounts: [a],
    bindings: [{...a, boundAt: midnight}]};
  const decision = decideOfficialLiveRooms({anchor, snapshots: [reading], now});
  assert.equal(decision.state, 'unknown');
  assert.deepEqual(decision.events, []);
  for (const invalid of [
    {...living, startedAt: undefined}, {...living, startedAt: now + 1}, {...living, endedAt: now - 1},
    {...living, state: 'END', endedAt: now + 1}, {...living, state: 'END', endedAt: 0},
  ]) assert.equal(validateTodayLiveSnapshot(snapshot(a, [invalid]), a), null);
});

test('缺开播时间的在播、暂停和今日已知下播仍展示，并稳定排在已知开播时间后', () => {
  const living = room(1, null);
  const paused = room(2, null, 'PAUSE');
  const endedToday = room(3, null, 'END', midnight + 1);
  const endedAtMidnight = room(4, null, 'END', midnight);
  const endedYesterday = room(5, null, 'END', midnight - 1);
  const endedUnknown = room(6, null, 'END');
  const preparing = room(7, null, 'PREPARING');
  const timed = room(8, midnight + minute);
  const readings = snapshot(a, [endedUnknown, paused, endedYesterday, endedAtMidnight, living, preparing, timed, endedToday]);
  const result = summarize([a], [readings], {scope: 'authorized'});
  assert.deepEqual(result.coverage, {total: 1, ready: 1, pending: 0, failed: 0});
  assert.deepEqual(result.rooms, [timed, living, paused, endedToday].map(row => ({...row, nickname: null, accounts: [a]})));
});

test('跨户同房可补齐唯一的开播时刻，冲突或非当前授权的来源不能补齐', () => {
  const living = room(1, null);
  const observedAt = now - minute;
  const live = snapshot(a, [living], {observedAt});
  const ended = {...living, state: 'END', endedAt: now - 1};
  const end = snapshot(b, [ended]);
  const startedAt = midnight - minute;
  const known = snapshot(c, [{...ended, startedAt}]);
  const result = summarize([a, b, c], [live, end, known]);
  assert.deepEqual(result.rooms, [{...ended, startedAt, nickname: null, accounts: [b, a, c]}]);
  assert.deepEqual(summarize([c, b, a], [known, end, live]), result);
  assert.deepEqual(summarize([a, b], [known, end, live]).rooms,
    [{...ended, nickname: null, accounts: [b, a]}]);

  const contradictory = snapshot(b, [{...ended, startedAt: startedAt + 1}]);
  assert.deepEqual(summarize([a, b, c], [live, known, contradictory]).rooms, []);
  const afterActivity = snapshot(c, [{...living, startedAt: observedAt + 1}]);
  assert.deepEqual(summarize([a, c], [live, afterActivity]).rooms, []);
  const beforeStart = snapshot(b, [{...ended, endedAt: startedAt}]);
  const declaredStart = snapshot(c, [{...living, startedAt}]);
  assert.deepEqual(summarize([a, b, c], [live, beforeStart, declaredStart]).rooms, []);
});

test('全域场次沿用采集器的十五分钟有效期，绑定户回执仍按六分钟', () => {
  const asOf = midnight + 20 * minute;
  const startedAt = midnight + minute;
  const within = snapshot(a, [room(1, startedAt)], {observedAt: asOf - 15 * minute + 1});
  const atExpiry = snapshot(b, [room(2, startedAt)], {observedAt: asOf - 15 * minute});
  const expired = snapshot(c, [room(3, startedAt)], {observedAt: asOf - 15 * minute - 1});
  const result = summarize([a, b, c], [within, atExpiry, expired], {scope: 'authorized', now: asOf});
  assert.deepEqual(result.coverage, {total: 3, ready: 1, pending: 0, failed: 2});
  assert.deepEqual(result.rooms.map(row => row.roomId), [within.rooms[0].roomId]);
  assert.equal(summarize([a], [within], {now: asOf}).coverage.failed, 1);
  const atBoundLimit = snapshot(a, [room(1, startedAt)], {observedAt: asOf - 6 * minute});
  assert.equal(summarize([a], [atBoundLimit], {now: asOf}).coverage.ready, 1);
});

test('全域场次的昨日回执不算今日读取，今日新回执仍能显示跨午夜在播房间', () => {
  const live = room(1, midnight - minute);
  const yesterday = snapshot(a, [live], {observedAt: midnight - 1});
  const options = {scope: 'authorized', now: midnight};
  assert.deepEqual(summarize([a], [yesterday], options), {scope: 'authorized', date: '2026-12-10',
    observedAt: null, coverage: {total: 1, ready: 0, pending: 1, failed: 0}, rooms: []});
  const today = snapshot(a, [live], {observedAt: midnight});
  assert.deepEqual(summarize([a], [yesterday, today], options).rooms,
    [{...live, nickname: null, accounts: [a]}]);
});

test('缺下播时间的跨日房间仅在今日已有在播或暂停证据时纳入，刷新时不补造时间', () => {
  const living = room(1, midnight - 2 * minute);
  const ended = {...living, state: 'END'};
  const yesterdayLive = snapshot(a, [living], {observedAt: midnight - 1});
  const todayPause = snapshot(a, [{...living, state: 'PAUSE'}], {observedAt: midnight});
  const reportEnd = snapshot(b, [ended]);
  assert.deepEqual(summarize([a], [yesterdayLive]).rooms.map(row => row.state), ['LIVING']);
  assert.deepEqual(summarize([a, b], [yesterdayLive, reportEnd]).rooms, []);
  assert.deepEqual(summarize([a, b], [todayPause, reportEnd]).rooms,
    [{...ended, nickname: null, accounts: [b, a]}]);
});

test('覆盖数区分待处理、过期、unknown、同戳冲突和不合法的官方快照', () => {
  const pending = account(3);
  const expired = account(4);
  const conflicted = account(5);
  const future = account(6);
  const rebound = {...account(7), boundAt: now - 500};
  const invalid = account(8);
  const staleRoom = room(1, midnight - 2 * minute);
  const scopes = [a, b, pending, expired, conflicted, future, rebound, invalid, a];
  const result = summarize(scopes, [
    snapshot(a, [], {observedAt: now - evidenceLifetimeMs}),
    snapshot(b, [], {status: 'unknown'}),
    snapshot(b, [staleRoom], {observedAt: now - 1}),
    snapshot(expired, [staleRoom], {observedAt: now - evidenceLifetimeMs - 1}),
    snapshot(conflicted), snapshot(conflicted, [staleRoom]),
    snapshot(future, [staleRoom], {observedAt: now + 1}),
    snapshot(rebound, [staleRoom], {observedAt: rebound.boundAt - 1}),
    snapshot(invalid, [room(2, now + 1)]),
  ]);
  assert.deepEqual(result, {scope: 'bound', date: '2026-12-10', observedAt: now,
    coverage: {total: 8, ready: 1, pending: 2, failed: 5}, rooms: []});
  const futureOnly = summarize([future], [snapshot(future, [staleRoom], {observedAt: now + 1})]);
  assert.equal(futureOnly.observedAt, null);
  assert.equal(futureOnly.coverage.failed, 1);
  const futureAndReady = summarize([future], [snapshot(future, [staleRoom], {observedAt: now + 1}), snapshot(future)]);
  assert.equal(futureAndReady.coverage.ready, 1);
});

test('只采用当前授权企业的完整户号及本次绑定后的数据，移除授权立即去掉房间和昵称', () => {
  const visible = room(1, midnight + minute);
  const secret = room(2, midnight + 2 * minute);
  const rebound = {...a, boundAt: now - 500};
  const wrongCompany = {...a, company: b.company};
  const readings = [snapshot(a, [visible], {observedAt: rebound.boundAt}),
    snapshot(b, [secret]), snapshot(wrongCompany, [secret]), snapshot(a, [secret], {observedAt: rebound.boundAt - 1})];
  const nicknames = new Map([[nicknameKey(b, visible.handle), '其他广告户昵称'],
    [nicknameKey(wrongCompany, `ocean-anchor:${visible.anchorId}`), '串户昵称'],
    [nicknameKey(a, visible.handle), '已授权昵称']]);
  const result = summarize([a, rebound], readings, {nicknames});
  assert.equal(result.observedAt, rebound.boundAt);
  assert.deepEqual(result.rooms, [{...visible, nickname: '已授权昵称', accounts: [a]}]);
  assert.deepEqual(summarize([a, {...rebound, boundAt: now}], readings).coverage,
    {total: 1, ready: 0, pending: 1, failed: 0});
  assert.deepEqual(summarize([], readings, {nicknames}), {scope: 'bound', date: '2026-12-10', observedAt: null,
    coverage: {total: 0, ready: 0, pending: 0, failed: 0}, rooms: []});
  assert.equal(summarize([a], readings, {nicknames: new Map([...nicknames].slice(0, 2))}).rooms[0].nickname, null);
});

test('获批抖音号的批量回执可显示仅有数字主播 ID 的房间，昵称优先使用同户官方报告', () => {
  const unknownHandle = {...room(1, midnight + minute), handle: null};
  const identities = [{handle: '批量主播甲', anchorId: null}, {handle: '批量主播乙', anchorId: null}];
  const batch = snapshot(a, [unknownHandle], {identities});
  const officialNameKey = nicknameKey(a, `ocean-anchor:${unknownHandle.anchorId}`);
  const names = new Map([[nicknameKey(a, identities[0].handle), '甲的目录昵称'],
    [nicknameKey(b, `ocean-anchor:${unknownHandle.anchorId}`), '乙的报告昵称']]);
  const noName = summarize([a, b], [batch], {nicknames: names});
  assert.deepEqual(noName.rooms, [{...unknownHandle, nickname: null, accounts: [a]}]);
  names.set(officialNameKey, '官方报告昵称');
  assert.equal(summarize([a, b], [batch], {nicknames: names}).rooms[0].nickname, '官方报告昵称');

  const knownHandle = {...unknownHandle, handle: identities[0].handle};
  const linked = snapshot(a, [knownHandle]);
  assert.deepEqual(summarize([a], [linked], {nicknames: names}).rooms,
    [{...knownHandle, nickname: '官方报告昵称', accounts: [a]}]);
  names.delete(officialNameKey);
  assert.equal(summarize([a], [linked], {nicknames: names}).rooms[0].nickname, '甲的目录昵称');
});

test('房间行的明确抖音号须属于同户官方目录，空目录不能证明批量房间', () => {
  const living = room(1, midnight + minute);
  const identity = {handle: living.handle, anchorId: living.anchorId};
  for (const reading of [
    snapshot(a, [{...living, handle: null}], {identities: []}),
    snapshot(a, [living], {identities: [{...identity, handle: 'foreign'}]}),
    snapshot(a, [living], {identities: [{...identity, anchorId: room(2, midnight).anchorId}]}),
  ]) {
    const {coverage, rooms} = summarize([a, b], [reading, snapshot(b, [], {identities: [identity]})]);
    assert.deepEqual(coverage, {total: 2, ready: 1, pending: 0, failed: 1});
    assert.deepEqual(rooms, []);
  }
});

test('同房间跨户只生成一行，较晚 END 更新读数，较晚空快照替换本户旧记录', () => {
  const live = room(1, midnight + minute);
  const ended = {...live, state: 'END', endedAt: now - 500};
  const first = snapshot(a, [live], {observedAt: now - 1000});
  const second = snapshot(b, [ended]);
  const names = new Map([[nicknameKey(a, live.handle), '目录昵称'],
    [nicknameKey(b, 'ocean-anchor:' + live.anchorId), '报告昵称']]);
  const result = summarize([a, b], [second, first, first], {nicknames: names});
  assert.deepEqual(result.rooms, [{...ended, nickname: '报告昵称', accounts: [b, a]}]);
  assert.deepEqual(summarize([a, b], [snapshot(a), first, second], {nicknames: names}).rooms,
    [{...ended, nickname: '报告昵称', accounts: [b]}]);

  const endedEarlier = snapshot(a, [ended], {observedAt: now - 100});
  const withoutTime = snapshot(b, [{...ended, endedAt: null}]);
  assert.deepEqual(summarize([a, b], [endedEarlier, withoutTime]).rooms,
    [{...ended, nickname: null, accounts: [b, a]}]);
});

test('身份或开播时刻矛盾的房间不展示，状态矛盾时保留有今日依据的房间待核', () => {
  const live = room(1, midnight + minute);
  const ended = {...live, state: 'END', endedAt: now - 500};
  const pause = {...live, state: 'PAUSE'};
  const options = {nicknames: new Map([[nicknameKey(a, live.handle), '甲'], [nicknameKey(b, live.handle), '乙']])};
  const expected = [{...live, nickname: null, state: 'UNKNOWN', accounts: [b, a]}];
  assert.deepEqual(summarize([a, b], [snapshot(a, [live]), snapshot(b, [pause])], options).rooms, expected);
  assert.deepEqual(summarize([a, b], [snapshot(a, [ended], {observedAt: now - 100}), snapshot(b, [live])]).rooms, expected);
  assert.deepEqual(summarize([a, b], [snapshot(a, [ended]),
    snapshot(b, [{...ended, endedAt: ended.endedAt + 1}])]).rooms, expected);
  for (const other of [{...live, anchorId: room(2, midnight).anchorId}, {...live, startedAt: live.startedAt + 1}]) {
    assert.deepEqual(summarize([a, b], [snapshot(a, [live]), snapshot(b, [other])]).rooms, []);
  }
  const crossDay = room(3, midnight - minute, 'END', midnight + 1);
  assert.deepEqual(summarize([a, b], [snapshot(a, [crossDay]),
    snapshot(b, [{...crossDay, endedAt: midnight}])]).rooms, []);
});

test('同戳等价分页去重，房间和来源顺序独立于输入顺序，重复计算不改动回执', () => {
  const early = room(1, midnight + minute);
  const next = room(2, midnight + 2 * minute);
  const tie = room(3, next.startedAt);
  const first = snapshot(a, [early, tie, next]);
  const duplicate = snapshot(a, [next, next, early, tie]);
  const second = snapshot(b, [next]);
  const third = snapshot(c, [next]);
  const inputs = [first, duplicate, second, third];
  const original = structuredClone(inputs);
  const one = summarize([a, b, c], inputs);
  const two = summarize([c, b, a], [...inputs].reverse());
  assert.deepEqual(one, two);
  assert.deepEqual(inputs, original);
  assert.deepEqual(one.coverage, {total: 3, ready: 3, pending: 0, failed: 0});
  assert.deepEqual(one.rooms.map(row => [row.roomId, row.accounts]), [[next.roomId, [b, a, c]],
    [tie.roomId, [a]], [early.roomId, [a]]]);
});

test('今日历史保留已结束房间，按最后实际房间观测显示，过期逐户覆盖降为待查', () => {
  const old = now - 3 * minute, asOf = now + 12 * minute;
  const ended = room(1, midnight + minute, 'END', old - 1);
  const source = officialTodayLiveRoomSources(snapshot(a, [ended], {observedAt: old}))[0];
  const result = summarizeTodayLiveOverview({company: a.company, now: asOf, sources: [source],
    accounts: [{accountId: a.accountId, status: 'ready', observedAt: old},
      {accountId: c.accountId, status: 'ready', observedAt: now}]});
  assert.equal(result.observedAt, now);
  assert.deepEqual(result.coverage, {total: 2, ready: 1, pending: 1, failed: 0});
  assert.deepEqual(result.rooms, [{...ended, observedAt: old, nickname: null, accounts: [a]}]);
});

test('同房跨户冲突不产生错误的空页结论，撤权后只用仍授权的完整来源', () => {
  const live = room(1, midnight - minute);
  const earlier = {...live, state: 'END', endedAt: midnight};
  const liveSource = officialTodayLiveRoomSources(snapshot(a, [live]))[0];
  const otherSource = officialTodayLiveRoomSources(snapshot(c, [earlier]), new Map([
    [nicknameKey(c, 'ocean-anchor:' + earlier.anchorId), '独立的来源名称'],
  ]))[0];
  const scope = {company: a.company, now, sources: [liveSource, otherSource],
    accounts: [a, c].map(({accountId}) => ({accountId, status: 'ready', observedAt: now}))};
  const contested = summarizeTodayLiveOverview(scope);
  assert.deepEqual(contested.rooms, []);
  assert.equal(contested.roomDataIncomplete, true);

  const afterRevocation = summarizeTodayLiveOverview({...scope, accounts: [scope.accounts[0],
    {accountId: c.accountId, status: 'denied', observedAt: null}]});
  assert.equal(afterRevocation.roomDataIncomplete, undefined);
  assert.deepEqual(afterRevocation.rooms, [{...live, observedAt: now, nickname: null, accounts: [a]}]);
  assert.deepEqual(afterRevocation.coverage, {total: 2, ready: 1, pending: 0, failed: 1});
});

test('当日历史必须来自当前授权代际，不能改写逐户覆盖时间', () => {
  const bound = snapshot(a, [room(1, midnight + minute)], {observedAt: now - 1});
  const receipt = {accountId: a.accountId, status: 'pending', observedAt: null};
  const options = {company: a.company, now, sources: officialTodayLiveRoomSources(bound)};
  const summarizeSources = account => summarizeTodayLiveOverview({...options, accounts: [account]});
  assert.deepEqual(summarizeSources({...receipt, authorizedSince: now}).rooms, []);
  const result = summarizeSources({...receipt, authorizedSince: now - 1});
  assert.equal(result.observedAt, null);
  assert.equal(result.rooms[0].observedAt, now - 1);
  assert.deepEqual(result.coverage, {total: 1, ready: 0, pending: 1, failed: 0});
});

test('新回执严格校验完整字符串 ID、实际证据时间和当前可见的授权状态', () => {
  const source = officialTodayLiveRoomSources(snapshot(a, [room(1, midnight + minute)]))[0];
  const range = {date: '2026-12-10', now};
  assert.deepEqual(validateTodayLiveRoomSource(source, range), source);
  for (const raw of [{...source, accountId: Number(a.accountId)}, {...source, roomId: '0' + source.roomId},
    {...source, observedAt: now + 1}, {...source, firstActivityAt: midnight - 1},
    {...source, lastActiveAt: null}, {...source, company: a.company}]) {
    assert.equal(validateTodayLiveRoomSource(raw, range), null);
  }
  const account = {accountId: a.accountId, status: 'pending', observedAt: null, authorizedSince: 0};
  assert.deepEqual(validateTodayLiveOverviewAccount(account, range), account);
  assert.equal(validateTodayLiveOverviewAccount({...account, status: 'denied'}, range), null);
  assert.equal(validateTodayLiveOverviewAccount({...account, status: 'ready'}, range), null);
});
