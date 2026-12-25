import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', at = Date.parse(day + 'T12:00:00+08:00');
const accountId = '488401', deviceId = 'team', awemeId = 'test_3884';
const directory = [accountId, '488402', '488403'].map(id => ({accountId: id, name: id}));
const awemes = [{awemeId, name: '主播'}];

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore, flags, freshMs} = await load('center-store');
  const {createSelection} = await load('selection');
  const {createCenterSelection} = await load('center-selection');
  const {updateAccount, retainLimit} = await load('center');
  const {recordDetail, detailLimit} = await load('center-reports');

  test(company + ' 同连接无关提交保留快照，单户更新只换一行，跨连接写入、回滚、撤户和关注变更即时生效', t => {
    const dir = mkdtempSync(join(tmpdir(), 'ocean-snapshot-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const file = join(dir, 'center.sqlite');
    using db = new DatabaseSync(file);
    using other = new DatabaseSync(file);
    const store = createCenterStore(db);
    store.directory(directory, at);
    const initial = store.snapshotAccounts();
    store.point(accountId, awemeId, day, at, 99);
    store.deferRead('rooms', {checkedAt: at, retryAt: at + 10_000, failures: 1});
    store.directory(directory, at + 1);
    assert.equal(initial, store.snapshotAccounts());
    const edit = db.prepare('UPDATE td_center_account SET revision=revision+1 WHERE accountId=?');
    edit.run(accountId);
    const changed = store.snapshotAccounts();
    assert.equal(changed[0].revision, 1);
    assert.equal(changed[2], initial[2]);
    assert.equal(changed[0].data, initial[0].data);
    assert.throws(() => changed[0].data.rooms.rows.push({}), TypeError);
    db.exec('BEGIN');
    edit.run(accountId);
    assert.equal(store.snapshotAccounts()[0].revision, 2);
    db.exec('ROLLBACK');
    assert.equal(store.snapshotAccounts(), changed);
    other.prepare('UPDATE td_center_account SET name=? WHERE accountId=?').run('新名称', accountId);
    assert.equal(store.snapshotAccounts()[0].name, '新名称');
    store.replace(deviceId, new Set([accountId]));
    assert.equal(store.snapshotAccounts()[0].watched, 1);
    store.directory(directory.slice(1), at + 2);
    assert.equal(store.snapshotAccounts().length, 2);
    store.directory(directory, at + 3);
    assert.equal(store.snapshotAccounts()[0].watched, 0);
    edit.run(accountId);
    edit.run(directory[1].accountId);
    assert.deepEqual(store.snapshotAccounts(), store.accounts());
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE '%_stamp%'").get().n, 0);
  });

  test(company + ' 缓存逐毫秒核对选户、探测、限流、失效、回拨、改选和跨日边界', () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(directory, at - 4000);
    const selection = createSelection({db, now: () => at - 2000});
    const save = enabled => selection.dispatch({deviceId, authorize: () => store.exists(accountId),
      request: {action: 'save', enabled, awemeId, version: selection.version(), accountIds: [accountId]},
      summary: {accounts: [{accountId, awemes}], rooms: []}});
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', awemes, at - 3000, day, false);
    store.save(row, flags.awemes);
    save(true);
    const sel = createCenterSelection(selection, retainLimit);
    const account = sel.project(row, at, day), previous = account.data.rooms;
    updateAccount(store, account, 'rooms', [], at, day, false);
    sel.updated(account, previous, at, day);
    account.data.cost = {limited: true, checkedAt: at + 1000, retryAt: at + 2000, failures: 1};
    store.save(account, flags.rooms | flags.cost);
    const frozen = store.snapshotAccounts();
    const read = time => sel.accounts(frozen, time);
    const compare = time => assert.deepEqual(read(time), sel.accounts(store.accounts(), time));
    const current = read(at);
    assert.equal(current[0].probeCovered, true);
    assert.equal(read(at + 10), current);
    for (const ms of [-3000, 0, 1000, 2000, 120_000, freshMs, 1_797_000, 43_200_000, 120_000, 0]) {
      for (const delta of [-1, 0, 1]) compare(at + ms + delta);
    }
    assert.equal(read(at + 120_000)[0].probeCovered, false);
    assert.equal(read(at + freshMs)[0].roomsVerified, false);
    assert.equal(read(at)[0].roomsVerified, true);
    save(false);
    assert.equal(read(at)[0].selectedAwemes.size, 0);
    compare(at);
  });

  test(company + ' 超过明细上限的报表不能污染日内峰值或后续预算依据', () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(directory, at);
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', awemes, at, day, false);
    const detail = spendFen => ({partial: false, standard: [{id: '19', projectId: '19', awemeId, spendFen}],
      marketing: [], tasks: [], materials: []});
    recordDetail(store, row, day, at, detail(100));
    const prior = structuredClone(row.data.detailPeaks);
    assert.ok(prior);
    const huge = detail(999);
    huge.materials.push({id: '20', edition: 'standard', projectId: '19', adId: '19', spendFen: 1, name: 'a'.repeat(detailLimit)});
    assert.ok(recordDetail(store, row, day, at + 1, huge).truncated);
    assert.deepEqual(row.data.detailPeaks, prior);
    recordDetail(store, row, day, at + 2, detail(95));
    assert.equal(store.detail(accountId).standard[0].spendFen, 100);
    assert.equal(store.detail(accountId).standard[0].deductibleSpendFen, 95);
  });
}
