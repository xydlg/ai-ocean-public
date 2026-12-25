import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs?center-scope';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {directoryComplete} from '../src/orgbravo/directory-coverage.mjs';
import {oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const start = Date.parse('2026-12-14T12:00:00+08:00');
const minute = 60_000;
const directory = new Set([paths.grants, paths.enterprise, paths.advertiser, paths.awemes]);

async function fixture(t, extra, cooldown) {
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  if (cooldown) store.deferRead('awemes', {checkedAt: start, retryAt: start + cooldown, failures: 1});
  const initial = demoAccounts.length;
  for (let i = 0; i < extra; i++) {
    demoAccounts.push({...demoAccounts[2], accountId: String(999102000000000100n + BigInt(i))});
  }
  let at = start;
  const now = () => at;
  const ids = demoAccounts.map(row => row.accountId);
  const required = new Set(), calls = [];
  const demo = await startDemoSources({now, openedAt: start - 10 * minute, standalone: true,
    observe(path, params) { calls.push({path, params, progress: center.awemeRefreshStatus()}); }});
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const center = createCenter({db, now, selection, ocean: demo.ocean, roundBudgetMs: 5000, requiredAccountIds(time) {
    assert.equal(time, now());
    return required.values();
  }});
  t.after(async () => {
    await center.close();
    await demo.close();
    db.close();
    demoAccounts.length = initial;
  });
  const snapshot = allowed => center.snapshot('admin', allowed, 'summary');
  const save = (enabled, awemeId, accountIds) => selection.dispatch({center, deviceId: 'admin', summary: snapshot(ids),
    authorize: () => center.health().directoryReady, request: {action: 'save', version: selection.version(),
      awemeId, enabled, accountIds}});
  const advance = elapsed => { at += elapsed; };
  const tick = async elapsed => {
    advance(elapsed);
    calls.length = 0;
    await center.tick();
  };
  const queried = path => calls.filter(call => call.path === path).map(call => call.params.advertiser_id).sort();
  const coverage = allowed => {
    const {required, requiredAwemes, requiredRooms} = snapshot(allowed).health.directory;
    return [required, requiredAwemes, requiredRooms];
  };
  const dispatch = request => selection.dispatch({center, deviceId: 'admin', summary: snapshot(ids),
    authorize: () => center.health().directoryReady, request});
  return {ids, required, calls, store, center, advance, tick, queried, snapshot, coverage, save, dispatch};
}

test('同号定向核验 304 户超过一分钟，整批成功后可一次启用，过期后重新核验', async t => {
  const {tick, ids, center, save, advance, dispatch, queried} = await fixture(t, 303, 0);
  await tick(0);
  const accountIds = ids.slice(2);
  const {awemeId} = demoAccounts[2].host;
  assert.equal(dispatch({action: 'refresh', accountIds}).refresh.pending, 304);
  const read = [];
  for (let n = 0; n < 80 && center.awemeRefreshStatus().pending; n++) {
    await tick(1000);
    read.push(...queried(paths.awemes));
  }
  assert.equal(center.awemeRefreshStatus().succeeded, 304);
  assert.deepEqual(read.sort(), accountIds.toSorted());
  const first = dispatch({action: 'catalog'}).accounts.find(row => row.accountId === accountIds[0]);
  assert.ok(first.batchAt - first.verifiedAt > minute);
  advance(minute - 1);
  assert.equal(save(true, awemeId, accountIds).entries[0].accountIds.length, 304);
  save(false, awemeId, accountIds);
  advance(1);
  assert.throws(() => save(true, awemeId, accountIds), {status: 409});
  assert.equal(center.awemeRefreshStatus().pending, 304);
  assert.equal(dispatch({action: 'list'}).entries[0].enabled, false);
});

test('空选保持主目录，业务依赖不扩大启用范围，健康计数按设备授权裁剪，停用后保留历史', async t => {
  const {ids, required, calls, store, center, tick, queried, snapshot, coverage, save} = await fixture(t, 0, 0);
  const [a, b, c] = ids;
  await tick(0);
  assert.deepEqual(coverage(ids), [0, 0, 0]);
  assert.deepEqual(queried(paths.awemes), []);
  assert.equal(snapshot(ids).health.directory.accounts, 3);
  required.add(b).add('999999999999999999');
  assert.deepEqual(coverage(ids), [0, 0, 0]);
  await tick(minute - 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(coverage(ids), [0, 0, 0]);
  await tick(1);
  assert.equal(queried(paths.grants).length, 1);
  assert.deepEqual(queried(paths.awemes), []);
  center.requestAwemeRefresh([a, c]);
  await tick(0);
  assert.deepEqual(queried(paths.awemes), [a, c]);
  assert.ok(calls.every(row => row.path === paths.awemes));
  save(true, demoAccounts[0].host.awemeId, [a]);
  required.add(a);
  assert.deepEqual(coverage(ids), [1, 1, 0]);
  await tick(1);
  assert.deepEqual(coverage(ids), [1, 1, 1]);
  assert.equal(queried(paths.grants).length, 1);
  assert.deepEqual(coverage([a]), [1, 1, 1]);
  assert.deepEqual(coverage([b, c]), [0, 0, 0]);
  assert.deepEqual(coverage([c]), [0, 0, 0]);
  assert.deepEqual(queried(paths.rooms), [a]);
  assert.deepEqual(calls.find(row => row.path === paths.rooms).params.filtering.aweme_ids, [demoAccounts[0].host.awemeId]);
  await tick(20 * minute);
  assert.deepEqual(queried(paths.awemes), [a]);
  assert.deepEqual(queried(paths.rooms), [a]);
  assert.deepEqual(queried(paths.standard), [a]);
  assert.deepEqual(calls.filter(row => row.path === paths.costs).map(row => row.params.account_ids), ['[' + a + ']']);
  assert.equal(snapshot(ids).health.directory.awemes, 2);
  assert.equal(snapshot(ids).health.directory.rooms, 2);
  save(false, demoAccounts[0].host.awemeId, [a]);
  required.clear();
  await tick(31 * minute);
  assert.ok(calls.every(row => directory.has(row.path) && row.path !== paths.awemes));
  const {health, accounts} = snapshot(ids);
  assert.deepEqual(coverage(ids), [0, 0, 0]);
  assert.equal(health.directory.retrying, 0);
  assert.equal(health.directory.pending, 0);
  assert.ok(!health.degraded);
  assert.ok(accounts.every(row => row.awemes.length === 0 && row.collectionStatus === 'excluded'));
  assert.equal(store.data(c).awemes.rows[0].awemeId, demoAccounts[2].host.awemeId);
});

test('同号首户空场只给轮查宽限，逐户核实后才满足升级覆盖，重新启用须重新核实', async t => {
  const {ids, center, tick, queried, snapshot, save} = await fixture(t, 1, 0);
  const selected = ids.slice(2), {awemeId} = demoAccounts[2].host;
  await tick(24 * 60 * minute);
  center.requestAwemeRefresh(selected);
  await tick(0);
  save(true, awemeId, selected);
  await tick(1);
  assert.deepEqual(queried(paths.rooms), selected.slice(0, 1));
  const {health, rooms} = snapshot(selected);
  assert.deepEqual(rooms, []);
  assert.equal(health.directory.rooms, 2);
  assert.equal(health.directory.requiredRooms, 1);
  assert.equal(directoryComplete(health.directory, 2), false);
  await tick(minute - 1);
  assert.deepEqual(queried(paths.rooms), []);
  assert.equal(snapshot(selected.slice(1)).health.directory.requiredRooms, 0);
  await tick(1);
  assert.deepEqual(queried(paths.rooms), selected.slice(1));
  assert.equal(directoryComplete(snapshot(selected).health.directory, 2), true);
  save(false, awemeId, selected);
  center.requestAwemeRefresh(selected);
  await tick(1);
  save(true, awemeId, selected);
  assert.equal(snapshot(selected).health.directory.requiredRooms, 0);
});

test('手动目录按授权整批校验，合并并发请求，定向复核优先，待查户撤权不再请求', async t => {
  const {ids, center, calls, tick, advance, queried, coverage, snapshot} = await fixture(t, 9, 0);
  const [first] = ids, revoked = ids.at(-1);
  const request = center.requestAwemeRefresh, status = center.awemeRefreshStatus;
  assert.throws(() => request(ids), {status: 503});
  await tick(0);
  for (const value of [null, first, [], [null], [1], [''], [first, 'bad'], new Array(1)]) {
    assert.throws(() => request(value), {status: 400});
  }
  assert.throws(() => request([first, '999999999999999999']), {status: 403});
  assert.deepEqual(status(), {requestedAt: null, pending: 0, running: 0, succeeded: 0, failed: 0});
  assert.equal(request([first, first]).pending, 1);
  const queued = request(ids);
  assert.deepEqual(queued, {requestedAt: start, pending: ids.length, running: 0, succeeded: 0, failed: 0});
  assert.deepEqual(request(ids), queued);
  assert.deepEqual(queried(paths.awemes), []);
  await tick(0);
  assert.equal(queried(paths.awemes).length, 4);
  assert.ok(calls.every(row => row.path === paths.awemes && row.progress.running >= 1 && row.progress.running <= 2));
  assert.equal(status().pending, 8);
  assert.equal(status().succeeded, 4);
  advance(minute - 1);
  assert.equal(request([first]).pending, 8);
  advance(1);
  assert.equal(request(ids).pending, 8);
  assert.equal(request([first]).pending, 9);
  assert.equal(demoAccounts.pop().accountId, revoked);
  await tick(0);
  assert.ok(queried(paths.awemes).includes(first));
  assert.ok(!queried(paths.awemes).includes(revoked));
  assert.equal(status().failed, 1);
  assert.throws(() => request([revoked]), {status: 403});
  assert.equal(snapshot(ids).health.directory.accounts, ids.length - 1);
  await tick(1);
  assert.equal(queried(paths.awemes).length, 4);
  assert.deepEqual(status(), {requestedAt: start, pending: 0, running: 0, succeeded: 11, failed: 1});
  assert.deepEqual(coverage(ids), [0, 0, 0]);
  assert.ok(calls.every(row => row.path === paths.awemes));
  await tick(20 * minute);
  assert.deepEqual(queried(paths.awemes), []);
});

test('手动目录沿用已持久化的路径退避，失败户单独重试，未选户不影响日常健康', async t => {
  const {ids, center, tick, queried, calls, snapshot, store} = await fixture(t, 1, 45_000);
  const last = demoAccounts.at(-1), id = last.accountId, host = last.host;
  const request = center.requestAwemeRefresh, status = center.awemeRefreshStatus;
  await tick(0);
  request([id]);
  last.host = {...host, awemeId: ''};
  await tick(44_999);
  assert.equal(calls.length, 0);
  assert.equal(status().pending, 1);
  await tick(1);
  assert.deepEqual(queried(paths.awemes), [id]);
  assert.equal(status().failed, 1);
  assert.equal(store.data(id).awemes.retryAt, start + 50_000);
  const {health} = snapshot(ids);
  assert.equal(health.directory.retrying, 0);
  assert.ok(!health.degraded);
  last.host = host;
  assert.equal(request([id]).pending, 1);
  await tick(4_999);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.deepEqual(queried(paths.awemes), [id]);
  assert.equal(status().succeeded, 1);
  assert.equal(status().failed, 0);
  assert.equal(request([id]).pending, 0);
  await tick(0);
  assert.equal(calls.length, 0);
});
