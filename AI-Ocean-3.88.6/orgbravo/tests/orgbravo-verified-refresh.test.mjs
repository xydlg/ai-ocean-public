import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createCenterStore, flags} from '../src/orgbravo/center-store.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const accountId = '9123456789012345678', roomId = '9123456789012345679', id = '9123456789012345680';
const awemeId = 'live_host', device = 'desk', ids = [accountId];
const lease = {accountId, roomId, leaseId: '123'};
const claim = {action: 'claimManaged', ...lease, durationMinutes: 5, maxActions: 2,
  targets: [{id, edition: 'standard', enable: false, pause: true}]};

async function open(t, selected) {
  const db = new DatabaseSync(':memory:'), sourceDb = new DatabaseSync(':memory:');
  const source = createCenterStore(sourceDb), events = new EventEmitter();
  const now = Date.now;
  source.directory([{accountId, name: '测试户'}], now());
  const [row] = source.accounts();
  row.data.awemes.rows.push({awemeId, name: '测试主播'});
  row.data.cost.value = 250;
  row.data.rooms.rows.push({awemeId, roomId, anchorId: '201', status: 'LIVING',
    startedAt: now() - 60_000, endedAt: null, reportedSpendFen: 250});
  source.save(row, 0);
  function publish(enabled, partial) {
    source.setDetail(accountId, now(), JSON.stringify({partial, marketing: [], tasks: [], materials: [],
      standard: [{id, projectId: id, awemeId, enabled, spendFen: 250, paid: 1, shows: 20, clicks: 2}]}));
  }
  publish(true, false);
  const ocean = {
    directory: source.accounts,
    costs: accounts => accounts.map(accountId => ({accountId, spendFen: source.data(accountId).cost.value})),
    awemes: key => source.data(key).awemes.rows,
    rooms: key => source.data(key).rooms.rows,
    detail(key) {
      const value = source.detail(key);
      events.emit('detail', value);
      return value;
    },
  };
  const selection = selected ? createSelection({db, now, changed: () => center.selectionChanged()}) : null;
  const center = createCenter({db, now, ocean, selection, managedAccounts: at => operations.managedAccounts(device, at)});
  const operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh, write(input) {
    assert.equal(input.id, id);
    assert.equal(input.accountId, accountId);
    assert.equal(input.layer, 'project');
    assert.equal(input.enabled, false);
    publish(input.enabled, false);
    return {ok: true};
  },
    readDetail: source.detail, controlIdsFor: () => source.accounts().map(row => row.accountId)});
  t.after(async () => {
    await operations.close();
    await center.close();
    db.close();
    sourceDb.close();
  });
  const snapshot = () => center.snapshot(device, ids, accountId);
  const dispatch = body => operations.dispatch(device, body);
  await center.tick();
  if (selection) {
    center.requestAwemeRefresh(ids);
    await center.tick();
    selection.dispatch({deviceId: device, summary: snapshot(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, version: selection.version(), enabled: true, accountIds: ids}});
    await center.tick();
  }
  assert.equal((await dispatch(claim)).ok, true);
  const store = createCenterStore(db);
  return {center, dispatch, publish, events, account: () => snapshot().accounts[0],
    pending: () => store.accounts()[0].pending, revoke: () => source.revoke(accountId),
    refresh: () => center.refresh(device, ids, ids, {verifiedManaged: true})};
}

test('托管原号独立回读核实后补采，待采期间可续租，撤权立即生效', async t => {
  const f = await open(t, true);
  const target = {roomId, accountId, id, edition: 'standard', enabled: false};
  const requestId = '301';
  const original = f.account();
  const prepare = {action: 'prepare', target, source: 'managed', leaseId: lease.leaseId, requestId};
  assert.equal((await f.dispatch(prepare)).state, 'prepared');
  assert.equal(f.pending(), 0);
  assert.equal((await f.dispatch({action: 'commit', requestId, confirmParentId: null})).state, 'verified');
  assert.equal(f.pending(), flags.verifiedDetail);
  assert.deepEqual(f.account(), original);
  const renew = {...lease, action: 'renewManaged'};
  assert.equal((await f.dispatch(renew)).ok, true);
  await f.center.tick();
  assert.equal(f.pending(), 0);
  assert.equal(f.account().detail.standard[0].enabled, false);
  assert.equal((await f.dispatch(renew)).ok, true);
  f.refresh();
  f.revoke();
  assert.equal(f.account().stale, true);
  await assert.rejects(f.dispatch(renew), {status: 403});
});

for (const selected of [true, false]) {
  test(`${selected ? '选播' : '全量'}采集在已核实托管后允许原租约续期，旧明细不能覆盖新补采`, {timeout: 5000}, async t => {
    const f = await open(t, selected);
    const before = f.account();
    f.refresh();
    assert.deepEqual(f.account(), before);
    assert.equal(f.pending(), flags.verifiedDetail);
    assert.equal((await f.dispatch({...lease, action: 'renewManaged'})).ok, true);
    f.publish(false, false);
    const read = once(f.events, 'detail');
    const work = f.center.tick();
    const [detail] = await read;
    assert.equal(detail.standard[0].enabled, false);
    f.publish(true, false);
    f.refresh();
    await work;
    assert.deepEqual(f.account(), before);
    assert.equal(f.pending(), flags.verifiedDetail);
    await f.center.tick();
    assert.equal(f.pending(), 0);
    assert.equal(f.account().stale, false);
    assert.equal(f.account().detail.standard[0].enabled, true);
    assert.equal((await f.dispatch({...lease, action: 'renewManaged'})).ok, true);
  });
}

test('后台补采保留人工刷新、消息失效和真实缺失证据，释放后须补齐明细才可重新托管', async t => {
  const f = await open(t, true);
  f.refresh();
  f.center.refresh(device, ids, ids);
  assert.equal(f.account().stale, true);
  await f.center.tick();
  assert.equal(f.account().stale, false);
  f.center.invalidate({accountId});
  f.refresh();
  assert.equal(f.account().stale, true);
  await f.center.tick();
  f.publish(false, true);
  f.refresh();
  await f.center.tick();
  assert.equal(f.account().detailPartial, true);
  f.refresh();
  assert.equal(f.account().stale, true);
  f.publish(false, false);
  await f.center.tick();
  assert.equal(f.account().stale, false);
  f.refresh();
  await f.dispatch({...lease, action: 'releaseManaged'});
  assert.equal(f.account().stale, true);
  const next = {...claim, leaseId: '124'};
  await assert.rejects(f.dispatch(next), {status: 409});
  await f.center.tick();
  assert.equal((await f.dispatch(next)).ok, true);
});
