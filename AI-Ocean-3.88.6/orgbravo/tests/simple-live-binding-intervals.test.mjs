import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';

const [a, b, c] = ['123456789123456781', '123456789123456782', '123456789123456783']
  .map(accountId => ({company: 'orgbravo', accountId}));
const todayRoom = {company: a.company, roomId: '8171111111111111111', anchorId: '7181111111111111111',
  handle: 'sample.anchor', date: '2026-12-10'};
const identity = 'ocean-anchor:' + todayRoom.anchorId;
const start = Date.parse('2026-12-10T23:55:00+08:00');
const minute = 60_000, change = start + minute, ad = '8901234567891234567';
const date = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});

function frame(account, at, spendFen, {sampledAt = at, completedAt = at, marketing = 0} = {}) {
  return {...account, source: 'oceanengine-api', statDate: date.format(sampledAt), sampledAt, completedAt,
    editionReports: {standard: {status: 'ok', dailyReadAt: at, adReadAt: at, totals: {spendFen},
      apiReports: {ad: {rows: [{id: ad, spendFen}], complete: true, total: 1, idField: 'cdp_project_id', dataTopic: 'STD_BASIC_DATA'}}},
    marketing: {status: 'ok', dailyReadAt: at, totals: {spendFen: marketing}}}};
}

function browserFrame(account, at, spendFen, paid) {
  const statDate = date.format(at);
  return {...account, source: 'oceanengine-browser', statDate, sampledAt: at, completedAt: at,
    browserEditions: {standard: {status: 'ok', statDate, platformAt: at, capturedAt: at, projectCount: 1,
      spendFen, paid, projects: [{id: ad, spendFen, paid}]}}};
}

function fixture(t, initial = [a, b], includeAttribution = false) {
  const directory = mkdtempSync(join(tmpdir(), 'live-bindings-'));
  let now = start - minute;
  const connections = new Set();
  const open = () => {
    const ledger = createAnchorLedger({directory, clock: () => now, includeAttribution});
    connections.add(ledger);
    return ledger;
  };
  const closeAll = () => {
    for (const db of connections) db.close();
    connections.clear();
  };
  t.after(() => { closeAll(); rmSync(directory, {recursive: true, force: true}); });
  const ledger = open();
  const anchor = ledger.save({name: '分时主播', accounts: initial, platformAnchorId: identity});
  now = start;
  const live = ledger.start({id: anchor.id, revision: anchor.revision, startedAt: start,
    platformSessionId: todayRoom.roomId, openingProjects: initial.map(account => ({...account, projectIds: [ad]}))});
  const id = live.id, sessionId = live.activeSession.id;
  const request = (accounts, revision = ledger.get(id).revision) => ({id, revision, name: anchor.name,
    accounts, todayRoom, allowLiveAccountChange: true});
  return {directory, ledger, open, closeAll, id, sessionId, live, request, go(at) { now = at; }};
}

test('保存即时切换监控范围，原场连续且精确计入三户各自在册的增量', t => {
  const {ledger, open, closeAll, id, sessionId, live, request, go} = fixture(t);
  const scope = {id, sessionId};
  ledger.record(frame(a, start, 1000));
  ledger.record(frame(b, start, 2000));
  go(change);
  ledger.record(frame(a, change, 1100));
  ledger.record(frame(b, change - 1, 2200));
  // This already-arrived, same-tick B reading must be excluded when the edit commits.
  ledger.record(frame(b, change, 7000));
  assert.equal(ledger.record(frame(c, change - 1, 8000)), false);
  const edit = request([a, c]);
  const saved = ledger.save(edit);
  assert.deepEqual(saved.accounts, [a, c]);
  assert.deepEqual(saved.bindings, [live.bindings[0], {...c, boundAt: change}]);
  assert.equal(saved.activeSession.id, sessionId);
  assert.equal(saved.activeSession.startedAt, start);
  assert.equal(saved.metrics.sessionSpendFen, 300);
  assert.equal(saved.metrics.todaySpendFen, 3300);
  assert.equal(saved.metrics.todayPartial, true);
  assert.equal(saved.metrics.sessionPartial, true);
  assert.deepEqual(ledger.getOpening(id), [{...a, projectIds: [ad]}]);
  const peer = open();
  assert.equal(peer.save(edit).revision, saved.revision);
  assert.throws(() => peer.save({...edit, accounts: [a]}), {status: 409});
  assert.equal(ledger.record(frame(c, change, 9000, {sampledAt: change - 1})), false);
  assert.equal(ledger.record(frame(b, change, 7500)), false);
  go(change + minute);
  ledger.record(frame(c, change, 9000));
  ledger.record(frame(c, change + minute, 9050));
  ledger.record(frame(a, change + minute, 1200));
  assert.equal(ledger.record(frame(b, change + minute, 8000)), false);
  const result = peer.get(id);
  assert.equal(result.metrics.sessionSpendFen, 450);
  assert.equal(result.metrics.todaySpendFen, 3450);
  assert.equal(result.metrics.sessionPartial, false);
  assert.equal(result.metrics.todayPartial, false);
  assert.deepEqual(new Set(result.metricAccounts.map(r => r.accountId)), new Set([a, b, c].map(r => r.accountId)));
  const before = ledger.getSession(scope);
  assert.deepEqual(before.accounts.map(row => row.metrics.sessionSpendFen), [200, 200, 50]);
  assert.deepEqual(before.accounts.map(row => row.ads[0].spendFen), [200, 200, 50]);
  const intervals = account => ledger.intervals({...scope, ...account, edition: 'standard', source: 'oceanengine-api'}).intervals;
  assert.deepEqual(intervals(b).map(row => [row.to, row.spendFen]), [[change - 1, 200]]);
  assert.deepEqual(intervals(c).map(row => [row.from, row.spendFen]), [[change, 50]]);

  const confirmed = ledger.confirmFirstDaySpend({...scope, revision: saved.revision});
  assert.equal(confirmed.metrics.sessionSpendFen, 3450);
  go(change + 2 * minute);
  const restored = ledger.save(request([a, b, c]));
  assert.deepEqual(ledger.getOpening(id), [{...a, projectIds: [ad]}]);
  ledger.record(frame(b, change + 2 * minute, 9999));
  go(change + 3 * minute);
  ledger.record(frame(b, change + 3 * minute, 10010));
  assert.deepEqual(intervals(b).map(row => row.spendFen), [11, 200]);
  const done = ledger.end({...scope, revision: restored.revision});
  assert.equal(done.history[0].metrics.sessionSpendFen, 3461);
  assert.equal(done.metrics.todaySpendFen, 3461);
  closeAll();
  const reopened = open();
  assert.equal(reopened.save(edit).revision, done.revision);
  assert.deepEqual(reopened.history({id}).sessions[0], done.history[0]);
  assert.deepEqual(reopened.sessionAccounts(scope), [a, b, c]);
  const detail = reopened.getSession(scope);
  assert.deepEqual(detail.accounts.map(row => row.metrics.sessionSpendFen), [1200, 2211, 50]);
  assert.equal(detail.accounts[1].ads[0].spendFen, 211);
  go(start + 5 * minute); // Beijing midnight.
  assert.equal(reopened.get(id).metrics.todaySpendFen, null);
  reopened.record(frame(c, start + 5 * minute, 18, {marketing: 2}));
  assert.equal(reopened.get(id).metrics.todaySpendFen, 20);
  assert.equal(reopened.getSession(scope).metrics.sessionSpendFen, 3461);
});

test('入场前确认的首场累计只给原绑定，后加入的户按版建基线且缺测显示待核', t => {
  const {ledger, id, sessionId, live, request, go} = fixture(t, [a]);
  const scope = {id, sessionId};
  ledger.record(frame(a, start, 1000));
  ledger.confirmFirstDaySpend({...scope, revision: live.revision});
  // C previously belonged to a different anchor earlier on the same day.
  const old = ledger.save({name: '其他主播', accounts: [c]});
  ledger.record(frame(c, start, 8000));
  ledger.save({...old, accounts: []});
  go(change);
  const edited = ledger.save(request([a, c]));
  assert.equal(edited.activeSession.firstDaySpendConfirmed, true);
  const end = change + 1000;
  go(end);
  ledger.record(frame(c, change + 100, 9000, {marketing: 500}));
  ledger.record(frame(c, end, 9017, {marketing: 513}));
  ledger.record(frame(a, end, 1005));
  const result = ledger.get(id);
  assert.equal(result.metrics.sessionSpendFen, 1035);
  assert.equal(result.metrics.todaySpendFen, 1035);
  assert.equal(result.metrics.sessionPartial, true);
  assert.equal(result.metrics.todayPartial, true);
  assert.ok(result.metrics.issues.includes('unobserved_boundary'));
  assert.deepEqual(ledger.getSession(scope).accounts[1].editions.map(row => row.spendFen), [17, 13]);
});

test('移除户缺少截止读数、新户期初同戳冲突时保留缺口，只累计随后可比区间', t => {
  const {ledger, id, request, go} = fixture(t);
  ledger.record(frame(a, start, 1000));
  ledger.record(frame(b, start, 2000));
  go(change);
  ledger.record(frame(b, change - 15_000, 2050));
  ledger.save(request([a, c]));
  ledger.record(frame(c, change, 7000));
  ledger.record(frame(c, change, 8500));
  go(change + 10_000);
  ledger.record(frame(a, change + 10_000, 1070));
  ledger.record(frame(c, change + 5000, 8400));
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 120);
  ledger.record(frame(c, change + 10_000, 8425));
  const {metrics} = ledger.get(id);
  assert.equal(metrics.sessionSpendFen, 145);
  assert.equal(metrics.todaySpendFen, 3145);
  assert.equal(metrics.todayPartial, true);
  assert.ok(metrics.issues.includes('unobserved_boundary'));
  assert.ok(metrics.issues.includes('conflicting_observation'));
});

test('仅校验房间的显式授权可改在播户，空保存可复用版本，失败请求整笔回滚', t => {
  const {ledger, id, sessionId, live, request, go} = fixture(t);
  const lock = ledger.save({name: '其他主播', accounts: [c]});
  go(change);
  const unchanged = ledger.save(request([b, a]));
  assert.equal(unchanged.revision, live.revision);
  const edit = request([a, c]);
  for (const invalid of [{...edit, todayRoom: undefined}, {...edit, allowLiveAccountChange: false},
    {...edit, allowLiveAccountChange: 'true'}, {...edit, platformAnchorId: 'aweme:another'},
    {...edit, todayRoom: {...todayRoom, anchorId: '123', handle: null}}, edit]) {
    assert.throws(() => ledger.save(invalid), {status: 409});
    assert.equal(ledger.get(id).revision, live.revision);
    assert.deepEqual(ledger.sessionAccounts({id, sessionId}), [a, b]);
  }
  ledger.save({...lock, accounts: []});
  const saved = ledger.save(edit);
  assert.equal(saved.revision, live.revision + 1);
  assert.equal(saved.platformAnchorId, identity);
  assert.equal(ledger.findTodayRoomSave(edit), id);
});

test('跨企业核实的抖音号在事务内校验两种身份，重试收据保留原始空 handle', t => {
  const {ledger} = fixture(t);
  const handle = 'other.company.anchor';
  const original = ledger.save({name: '既有主播', accounts: [c], platformAnchorId: 'aweme:' + handle});
  const raw = {...todayRoom, anchorId: '7182222222222222222', handle: null};
  const input = {id: original.id, revision: original.revision, name: '已编辑', accounts: [c], todayRoom: raw};
  assert.throws(() => ledger.save(input), {status: 409});
  const saved = ledger.save({...input, resolvedTodayRoomHandle: handle});
  assert.equal(saved.platformAnchorId, original.platformAnchorId);
  assert.equal(ledger.findTodayRoomSave(input), original.id);
  assert.equal(ledger.save(input).revision, saved.revision);
  assert.throws(() => ledger.findTodayRoomSave({...input, todayRoom: {...raw, handle}}), {status: 409});
  ledger.save({name: '另一条绑定', accounts: [], platformAnchorId: 'ocean-anchor:' + raw.anchorId});
  assert.throws(() => ledger.save({...input, revision: saved.revision, resolvedTodayRoomHandle: handle}), {status: 409});

  const create = {name: '同数字 ID 新主播', accounts: [], requestId: '00000000-0000-4000-8000-000000007023',
    todayRoom: {...raw, anchorId: '7183333333333333333'}};
  const added = ledger.save({...create, resolvedTodayRoomHandle: 'verified.new'});
  assert.equal(added.platformAnchorId, 'aweme:verified.new');
  assert.equal(ledger.save(create).id, added.id);
});

test('平台回补实际下播早于换户时，历史金额和参与户均按真实截止时间回读', t => {
  const {ledger, id, sessionId, request, go} = fixture(t);
  ledger.record(frame(a, start, 1000));
  ledger.record(frame(b, start, 2000));
  go(change);
  ledger.record(frame(a, change - 3000, 1020));
  ledger.record(frame(b, change - 3000, 2030));
  const saved = ledger.save(request([c]));
  ledger.record(frame(c, change, 9000));
  go(change + minute);
  ledger.record(frame(c, change + minute, 9700));
  const ended = ledger.end({id, sessionId, revision: saved.revision, endedAt: change - 2000, platformSessionId: todayRoom.roomId});
  assert.deepEqual(ended.history[0].accounts, [a, b]);
  assert.equal(ended.history[0].metrics.sessionSpendFen, 50);
  assert.deepEqual(ledger.sessionAccounts({id, sessionId}), [a, b]);
  assert.deepEqual(ledger.getSession({id, sessionId}).accounts.map(row => row.metrics.sessionSpendFen), [20, 30]);
  // A late B sample may still fill the actual show before the historical cutoff.
  ledger.record(frame(b, change - 2000, 2034));
  assert.equal(ledger.history({id}).sessions[0].metrics.sessionSpendFen, 54);
  assert.throws(() => ledger.intervals({id, sessionId, ...c, edition: 'standard'}), {status: 404});
});

test('实际前场未覆盖新户时，后场该户的浏览器归因仍按本场可比读数计入', t => {
  const {ledger, id, sessionId, request, go} = fixture(t, [a], true);
  go(change);
  const saved = ledger.save(request([c]));
  const ended = ledger.end({id, sessionId, revision: saved.revision,
    endedAt: change - 1, platformSessionId: todayRoom.roomId});
  const next = ledger.start({id, revision: ended.revision});
  const scope = {id, sessionId: next.activeSession.id};
  ledger.record(browserFrame(c, change, 9000, 10));
  go(change + minute);
  ledger.record(browserFrame(c, change + minute, 9300, 12));
  assert.equal(ledger.get(id).metrics.sessionPaid, 2);
  assert.equal(ledger.getSession(scope).accounts[0].ads[0].paid, 2);
  assert.equal(ledger.intervals({...scope, ...c, edition: 'standard'}).intervals[0].paid, 2);
});

test('同日转交在播户后按实际参与时段核对回传，平台补报会更新另一主播的已缓存历史', t => {
  const {ledger, id, sessionId, request, go} = fixture(t, [a], true);
  go(change);
  ledger.save(request([a, c]));
  go(change + minute);
  const removed = ledger.save(request([a]));
  const owner = ledger.save({name: '接手主播', accounts: [c]});
  const next = ledger.start({id: owner.id, revision: owner.revision});
  const scope = {id: owner.id, sessionId: next.activeSession.id};
  ledger.record(browserFrame(c, change + minute, 9000, 10));
  go(change + 2 * minute);
  ledger.record(browserFrame(c, change + 2 * minute, 9300, 12));
  const ended = ledger.end({...scope, revision: next.revision});
  assert.equal(ended.history[0].metrics.pendingPaid, 2);
  assert.equal(ledger.getSession(scope).accounts[0].ads[0].paid, null);
  ledger.end({id, sessionId, revision: removed.revision, endedAt: change - 1, platformSessionId: todayRoom.roomId});
  assert.equal(ledger.history({id: owner.id}).sessions[0].metrics.sessionPaid, 2);
  assert.equal(ledger.getSession(scope).accounts[0].ads[0].paid, 2);
});

test('跨北京时间午夜重开当日日报口径，次日普通解绑沿用普通编辑的当日范围', t => {
  const {ledger, id, sessionId, request, go} = fixture(t, [a]);
  ledger.record(frame(a, start, 500));
  go(change);
  const saved = ledger.save(request([a, c]));
  ledger.record(frame(c, change, 9000));
  const midnight = start + 5 * minute;
  go(midnight - 1);
  ledger.record(frame(c, midnight - 1, 9070));
  ledger.record(frame(a, midnight - 1, 600));
  go(midnight);
  ledger.record(frame(a, midnight, 0));
  ledger.record(frame(c, midnight, 0));
  go(midnight + minute);
  ledger.record(frame(a, midnight + minute, 25));
  ledger.record(frame(c, midnight + minute, 42));
  const ended = ledger.end({id, sessionId, revision: saved.revision});
  assert.equal(ended.history[0].metrics.sessionSpendFen, 237);
  assert.equal(ended.metrics.todaySpendFen, 67);
  const edited = ledger.save({id, revision: ended.revision, name: ended.name, accounts: [a]});
  assert.equal(edited.metrics.todaySpendFen, 25);
  assert.deepEqual(edited.metricAccounts, [a]);
  assert.equal(ledger.getSession({id, sessionId}).metrics.sessionSpendFen, 237);
});

test('原账本升级保留开场绑定及确认值，首次在播新增户从保存时刻建基线', t => {
  const {ledger, directory, open, closeAll, id, sessionId, live, request, go} = fixture(t);
  ledger.record(frame(a, start, 123));
  const first = ledger.confirmFirstDaySpend({id, sessionId, revision: live.revision});
  const edit = request([a, c], first.revision);
  closeAll();
  const legacy = new DatabaseSync(join(directory, 'anchor-ledger.sqlite3'));
  try { legacy.exec('DROP TABLE anchor_live_binding_edits'); } finally { legacy.close(); }
  const reopened = open();
  assert.equal(reopened.get(id).metrics.sessionSpendFen, 123);
  go(change);
  reopened.save(edit);
  reopened.record(frame(c, change, 8000));
  go(change + minute);
  reopened.record(frame(c, change + minute, 8012));
  assert.equal(reopened.get(id).metrics.sessionSpendFen, 135);
});
