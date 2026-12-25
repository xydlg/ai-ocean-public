import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {acquireDashboardOwner} from '../src/dashboard/dashboard-owner.mjs';
import {openTodayLiveRoomStore} from '../src/simple/today-live-room-store.mjs';
import {summarizeTodayLiveOverview} from '../src/simple/today-live-rooms.mjs';

const minute = 60_000;
const day = 24 * 60 * minute;
const midnight = Date.parse('2026-12-10T00:00:00+08:00');
const a = {company: 'orgbravo', accountId: '1876543210123450001'};
const b = {company: 'orgbravo', accountId: '1876543210123450002'};
const c = {company: 'orgalpha', accountId: '1876543210123450003'};
const ownerMap = (...accounts) => new Map(accounts.map(({accountId, company}) => [accountId, company]));
const room = (index, {startedAt = midnight + 1, endedAt = null, state = 'LIVING'} = {}) => ({
  roomId: '76543210987654320' + String(index).padStart(2, '0'), anchorId: '74543210987654320' + String(index).padStart(2, '0'),
  handle: 'actor_' + index, startedAt, endedAt, state,
});
const receipt = (scope, rooms, observedAt, {nickname, identities = rooms.map(({handle, anchorId}) => ({handle, anchorId}))} = {}) => ({
  snapshot: {version: 1, ...scope, status: 'ok', observedAt, identities, rooms},
  names: nickname ? [{...scope, anchorId: rooms[0].anchorId, nickname}] : [],
});
const identitiesOf = (...rooms) => rooms.map(({handle, anchorId}) => ({handle, anchorId}));
const write = (store, ...args) => {
  const result = receipt(...args), {observedAt} = result.snapshot;
  return store.save(result, {startedAt: observedAt - 1, now: observedAt});
};
const sourcesOf = (store, scope, at) => store.read(scope, at).sources;

async function fixture(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'today-room-store-'));
  let store;
  t.after(async () => {
    store?.close();
    await rm(directory, {recursive: true, force: true});
  });
  return {directory, open() {
    store?.close();
    store = openTodayLiveRoomStore(directory, options);
    return store;
  }};
}

test('采集服务干净停止后下次直接读到持久场次和独立覆盖', async t => {
  const {open} = await fixture(t);
  let store = open();
  const at = midnight + minute;
  assert.deepEqual(store.startSession(at), {recovered: false, recoveryFloor: 0});
  assert(write(store, a, [room(1)], at + 10));
  assert.equal(store.endSession(), true);
  store = open();
  assert.deepEqual(store.startSession(at + 20), {recovered: false, recoveryFloor: 0});
  assert.equal(store.read(a, at + 20).observedAt, at + 10);
  assert.equal(sourcesOf(store, a, at + 20)[0].observedAt, at + 10);
  assert.equal(store.endSession(), true);
});

test('独占服务被 SIGKILL 后事务隔离旧历史，拒绝旧起读并重新发现', {timeout: 5000}, async t => {
  const {directory, open} = await fixture(t);
  const at = midnight + minute;
  const live = room(1);
  const worker = `
    import assert from 'node:assert/strict';
    import {acquireDashboardOwner} from ${JSON.stringify(new URL('../src/dashboard/dashboard-owner.mjs', import.meta.url).href)};
    import {openTodayLiveRoomStore} from ${JSON.stringify(new URL('../src/simple/today-live-room-store.mjs', import.meta.url).href)};
    const [, directory, input] = process.argv;
    const {startedAt, now, result} = JSON.parse(input);
    process.on('exit', acquireDashboardOwner(directory));
    const store = openTodayLiveRoomStore(directory);
    store.startSession(startedAt);
    assert(store.save(result, {startedAt, now}));
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, directory,
    JSON.stringify({startedAt: at - 1, now: at, result: receipt(a, [live], at)})], {stdio: ['ignore', 'pipe', 'inherit']});
  const exited = once(child, 'exit');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('未写入崩溃测试夹具'); })]);
    assert.equal(String(ready), 'ready');
    assert.throws(() => {
      const release = acquireDashboardOwner(directory);
      release();
    }, /已有看板进程/);
  } finally {
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  }

  const release = acquireDashboardOwner(directory);
  t.after(release);
  let store = open();
  const restartedAt = at + minute;
  assert.deepEqual(store.startSession(restartedAt), {recovered: true, recoveryFloor: restartedAt});
  const pending = store.read(a, restartedAt);
  assert.deepEqual(pending.sources, []);
  assert.equal(pending.observedAt, null);
  assert.equal(pending.authorizedSince, restartedAt);
  assert.equal(pending.active, true);
  assert.deepEqual(pending.reportedHandles, [live.handle]);
  assert(!store.save(receipt(a, [live], restartedAt + 1), {startedAt: restartedAt - 1, now: restartedAt + 1, coverage: false}));
  assert(!store.save(receipt(a, [live], restartedAt + 1), {startedAt: restartedAt - 1, now: restartedAt + 1}));
  const discovered = room(2);
  assert(store.save(receipt(a, [discovered], restartedAt), {startedAt: restartedAt, now: restartedAt}));
  assert.equal(store.read(a, restartedAt).observedAt, restartedAt);
  assert.deepEqual(sourcesOf(store, a, restartedAt).map(row => row.roomId), [discovered.roomId]);
  assert.equal(store.endSession(), true);
  store = open();
  assert.deepEqual(store.startSession(restartedAt + 1), {recovered: false, recoveryFloor: restartedAt});
  assert(!store.save(receipt(a, [live], restartedAt + 1), {startedAt: restartedAt - 1, now: restartedAt + 1}));
  assert.deepEqual(sourcesOf(store, a, restartedAt + 1).map(row => row.roomId), [discovered.roomId]);
  assert.equal(store.endSession(), true);
});

test('带未解决的写入故障正常退出时保留恢复标记，同锚点时间的新读仍可重建', async t => {
  const {open} = await fixture(t);
  let store = open();
  const at = midnight + minute;
  store.startSession(at - 1);
  assert(write(store, a, [room(1)], at));
  assert.equal(store.endSession({clean: false}), false);
  store = open();
  assert.deepEqual(store.startSession(at), {recovered: true, recoveryFloor: at});
  assert.deepEqual(sourcesOf(store, a, at), []);
  assert.equal(store.readHint(a, at).observedAt, null);
  assert(store.save(receipt(a, [room(2)], at), {startedAt: at, now: at}));
  assert.deepEqual(sourcesOf(store, a, at).map(row => row.roomId), [room(2).roomId]);
  assert.equal(store.endSession(), true);
});

test('空回执和重启保留同一房间的实际观测、昵称和完整 ID，账户读取时间独立更新', async t => {
  const {open} = await fixture(t);
  let store = open();
  const live = room(1);
  const at = midnight + minute;
  assert(write(store, a, [live], at, {nickname: '企业乙官方主播'}));
  assert(write(store, b, [room(2)], at, {nickname: '另一完整户号'}));
  assert(write(store, c, [live], at, {nickname: '企业甲官方主播'}));
  assert(write(store, a, [], at + minute, {identities: identitiesOf(live)}));
  store = open();
  const visible = store.read(a, at + 2 * minute);
  assert.equal(visible.observedAt, at + minute);
  assert.equal(visible.active, false);
  assert.equal(visible.lastActiveAt, at);
  assert.deepEqual(visible.activeRooms, []);
  assert.deepEqual(visible.reportedHandles, [live.handle]);
  assert.deepEqual(visible.sources, [{...live, accountId: a.accountId, nickname: '企业乙官方主播',
    observedAt: at, firstActivityAt: at, lastActiveAt: at}]);
  assert.equal(sourcesOf(store, b, at)[0].nickname, '另一完整户号');
  assert.equal(sourcesOf(store, c, at)[0].nickname, '企业甲官方主播');
  assert(!store.read({...a, company: c.company}, at));
  assert(write(store, a, [], at + 3 * minute));
  assert.deepEqual(store.readHint(a, at + 3 * minute).reportedHandles, []);
  assert.deepEqual(sourcesOf(store, a, at + 3 * minute), []);
});

test('跨午夜只沿用授权户的调度经验，今天的在播后明确结束仍可合并历史', async t => {
  const {open} = await fixture(t);
  let store = open();
  const yesterdayAt = midnight - minute;
  const live = room(1, {startedAt: midnight - 5 * minute});
  assert(write(store, a, [live], yesterdayAt));
  store = open();
  store.prune(midnight);
  const hint = store.readHint(a, midnight);
  assert.equal(hint.observedAt, null);
  assert.equal(hint.lastObservedAt, yesterdayAt);
  assert.equal(hint.active, true);
  assert.deepEqual(hint.handles, [live.handle]);
  assert.deepEqual(hint.reportedHandles, [live.handle]);
  assert.deepEqual(hint.activeRooms, [{roomId: live.roomId, anchorId: live.anchorId, handle: live.handle}]);
  assert.deepEqual(sourcesOf(store, a, midnight), []);
  assert(!store.save(receipt(a, [live], midnight), {startedAt: yesterdayAt, now: midnight}));
  const liveAt = midnight + minute;
  const returned = {...live, state: 'PAUSE'};
  const ended = {...live, startedAt: null, state: 'END', endedAt: null};
  assert(write(store, a, [returned], liveAt));
  assert(write(store, a, [ended], midnight + 2 * minute));
  assert(write(store, a, [], midnight + 3 * minute, {identities: identitiesOf(live)}));
  const now = midnight + 4 * minute;
  const {sources, observedAt, lastActiveAt, active} = store.read(a, now);
  const view = summarizeTodayLiveOverview({company: a.company, now, sources,
    accounts: [{accountId: a.accountId, status: 'ready', observedAt}]});
  assert.equal(lastActiveAt, liveAt);
  assert.equal(active, false);
  assert.deepEqual(view.rooms, [{...ended, startedAt: live.startedAt, nickname: null, observedAt: midnight + 2 * minute,
    accounts: [a]}]);
});

test('明确撤权后旧结果立即隐藏，重启重授不复用旧证据或接受重授前起读的回执', async t => {
  const {open} = await fixture(t);
  let store = open();
  const live = room(1);
  const at = midnight + minute;
  assert(write(store, a, [live], at, {nickname: '已移除的来源名称'}));
  assert(write(store, b, [live], at, {nickname: '另一个仍授权来源'}));
  store.invalidateWhere(a.company, id => id === a.accountId, at + 100);
  assert.equal(store.read(a, at + 100).blocked, true);
  assert.deepEqual(sourcesOf(store, a, at + 100), []);
  store = open();
  const restored = at + 500;
  store.reconcile({owners: ownerMap(a, b), now: restored});
  assert.equal(store.readHint(a, restored).authorizedSince, restored);
  assert.equal(store.readHint(a, restored).observedAt, null);
  assert.deepEqual(store.readHint(a, restored).handles, []);
  assert(!store.save(receipt(a, [live], restored + 1), {startedAt: restored - 1, now: restored + 1}));
  assert.deepEqual(sourcesOf(store, a, restored + 1), []);
  assert.equal(sourcesOf(store, b, restored + 1)[0].nickname, '另一个仍授权来源');
  const next = room(2);
  assert(write(store, a, [next], restored + 2));
  assert.deepEqual(sourcesOf(store, a, restored + 3).map(row => row.roomId), [next.roomId]);
});

test('目录临时失败保留历史，已证实授权中断仅保留重授以后开始读取的数据', async t => {
  const {open} = await fixture(t);
  const store = open();
  const first = room(1), second = room(2);
  const at = midnight + minute;
  assert(write(store, a, [first], at));
  store.reconcile({owners: ownerMap(b), authoritativeCompanies: [c.company], now: at + 1});
  assert.equal(store.read(a, at + 1).blocked, false);
  const restored = at + 10;
  assert(write(store, a, [first, second], restored + 1));
  store.reconcile({owners: ownerMap(a, b), now: restored + 2, knownAccess: (_scope, since) => since === undefined || since >= restored});
  const read = store.read(a, restored + 3);
  assert.equal(read.authorizedSince, restored);
  assert.equal(read.observedAt, null);
  assert.deepEqual(read.sources.map(row => row.roomId), [second.roomId]);
  store.reconcile({owners: new Map([[a.accountId, null]]), authoritativeCompanies: [], now: restored + 4});
  assert.equal(store.read(a, restored + 5).blocked, true);
  assert.deepEqual(sourcesOf(store, a, restored + 5), []);
});

test('完整身份目录收窄立即剔除本户的撤权和不明来源，重授后拒绝变动前起读的迟到结果', async t => {
  const {open} = await fixture(t);
  let store = open();
  const removed = room(1), retained = room(2), unknown = {...room(3), handle: null}, added = room(4);
  const at = midnight + minute;
  const initial = identitiesOf(removed, retained);
  assert(write(store, a, [removed, retained, unknown], at, {identities: initial, nickname: '本户名称'}));
  assert(write(store, b, [removed], at, {nickname: '另户名称'}));
  assert(write(store, a, [], at + 100, {identities: initial}));
  assert.equal(sourcesOf(store, a, at + 100).length, 3);
  assert(write(store, a, [], at + 200, {identities: [...initial, ...identitiesOf(added)]}));
  assert.equal(sourcesOf(store, a, at + 200).length, 3);
  assert.equal(store.readHint(a, at + 200).identityRevokedAt, null);

  const revokedAt = at + 300, restoredAt = at + 500;
  assert(write(store, a, [], revokedAt, {identities: identitiesOf(retained, added)}));
  assert.deepEqual(sourcesOf(store, a, revokedAt).map(row => row.roomId), [retained.roomId]);
  assert.equal(store.readHint(a, revokedAt).identityRevokedAt, revokedAt);
  assert.equal(sourcesOf(store, b, revokedAt)[0].nickname, '另户名称');
  assert(!store.save(receipt(a, [removed], at + 400), {startedAt: revokedAt - 1, now: at + 400, coverage: false}));
  assert(store.save(receipt(a, [removed], at + 450), {startedAt: revokedAt + 1, now: at + 450, coverage: false}));
  assert.deepEqual(sourcesOf(store, a, at + 450).map(row => row.roomId), [retained.roomId]);

  assert(write(store, a, [], restoredAt, {identities: identitiesOf(removed, retained, added)}));
  store = open();
  assert(!store.save(receipt(a, [removed], at + 600), {startedAt: restoredAt - 1, now: at + 600, coverage: false}));
  const fresh = receipt(a, [removed], at + 650);
  assert(store.save(fresh, {startedAt: restoredAt + 1, now: at + 650, coverage: false}));
  assert.deepEqual(sourcesOf(store, a, at + 650).map(row => [row.roomId, row.observedAt]),
    [[removed.roomId, at + 650], [retained.roomId, at]]);
  assert.equal(store.readHint(a, at + 650).identityRevokedAt, revokedAt);
});

test('完整授权目录证明包含调度提示上限之外的身份，同规模替换仍识别收窄', async t => {
  const {open} = await fixture(t);
  const store = open();
  const at = midnight + minute;
  const identities = Array.from({length: 130}, (_, index) => ({handle: 'actor_' + String(index).padStart(3, '0'), anchorId: null}));
  const roomWithoutHandle = {...room(1), handle: null};
  assert(write(store, a, [roomWithoutHandle], at, {identities}));
  assert.equal(store.readHint(a, at).handles.length, 128);
  assert(!store.readHint(a, at).handles.includes(identities.at(-1).handle));
  assert(write(store, a, [], at + 1, {identities: [...identities.slice(0, -1), {handle: 'actor_new', anchorId: null}]}));
  assert.equal(store.readHint(a, at + 1).identityRevokedAt, at + 1);
  assert.deepEqual(sourcesOf(store, a, at + 1), []);
});

test('正式绑定的官方房间仅补充历史，不更改最新全域覆盖和已知抖音号', async t => {
  const {open} = await fixture(t);
  const store = open();
  const at = midnight + minute;
  const live = room(1);
  assert(write(store, a, [], at, {identities: identitiesOf(live)}));
  assert(store.save(receipt(a, [live], at + 100), {startedAt: at + 50, now: at + 150, coverage: false}));
  const visible = store.read(a, at + 150);
  assert.equal(visible.observedAt, at);
  assert.equal(visible.active, false);
  assert.deepEqual(visible.handles, [live.handle]);
  assert.deepEqual(visible.reportedHandles, []);
  assert.equal(visible.sources[0].observedAt, at + 100);
});

test('同一账户的矛盾房间证据被隔离，另一个账户的历史继续可用', async t => {
  const {open} = await fixture(t);
  const store = open();
  const first = room(1);
  const at = midnight + minute;
  assert(write(store, a, [first], at));
  assert(write(store, b, [first], at));
  assert(write(store, a, [{...first, startedAt: first.startedAt + 1}], at + 100));
  assert.deepEqual(sourcesOf(store, a, at + 100), []);
  assert.equal(store.readHint(a, at + 100).incomplete, true);
  assert.equal(sourcesOf(store, b, at + 100)[0].startedAt, first.startedAt);
  assert(write(store, a, [first, room(2)], at + 200));
  assert.deepEqual(sourcesOf(store, a, at + 200).map(row => row.roomId), [room(2).roomId]);
  assert(!write(store, a, [], at + 200));
  assert.equal(store.readHint(a, at + 200).observedAt, null);
  assert.deepEqual(sourcesOf(store, a, at + 200), []);
});

test('容量裁剪保留其他场，并一起移除同房的跨户矛盾证据及标记当天覆盖不全', async t => {
  const {open} = await fixture(t, {maxSources: 2});
  let store = open();
  const at = midnight + minute;
  const startedAt = midnight - minute;
  assert(write(store, a, [room(1, {startedAt, state: 'END', endedAt: midnight})], at));
  assert(write(store, b, [room(1, {startedAt})], at));
  assert(write(store, a, [room(2)], at + 1, {identities: identitiesOf(room(1), room(2))}));
  assert.deepEqual(sourcesOf(store, a, at + 1).map(row => row.roomId), [room(2).roomId]);
  assert.deepEqual(sourcesOf(store, b, at + 1), []);
  assert.equal(store.readHint(a, at + 1).incomplete, true);
  assert.equal(store.readHint(b, at + 1).incomplete, true);
  assert(write(store, b, [], at + 2, {identities: identitiesOf(room(1))}));
  store = open();
  assert.equal(store.readHint(b, at + 2).incomplete, true);
  assert.equal(store.readHint(b, midnight + day).incomplete, false);
});

test('字节上限仍适用于单房间并保留实际空缺状态', async t => {
  const {open} = await fixture(t, {maxBytes: 1});
  const store = open();
  const at = midnight + minute;
  assert(write(store, a, [room(1)], at));
  const read = store.read(a, at);
  assert.deepEqual(read.sources, []);
  assert.equal(read.observedAt, at);
  assert.equal(read.incomplete, true);
});
