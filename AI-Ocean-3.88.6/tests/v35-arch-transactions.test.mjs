import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const {createCenterStore} = await import(`../${tenant}/src/${tenant}/center-store.mjs`);

  test(tenant + ' 中心库容量耗尽时保留 SQLite 原始错误和上次目录，释放容量后可继续同步', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('PRAGMA page_size=512');
    const store = createCenterStore(db);
    const at = Date.now();
    const before = [{accountId: '1', name: '原户'}];
    const after = Array.from({length: 30}, (_, i) => ({accountId: String(i + 2), name: '候选户' + i}));
    store.directory(before, at);
    const prior = store.snapshotAccounts();
    const {page_count} = db.prepare('PRAGMA page_count').get();
    db.exec('PRAGMA max_page_count=' + page_count);
    const sync = () => store.directory(after, at + 1);
    for (const run of [sync, () => store.atomic(sync)]) {
      assert.throws(run, {code: 'ERR_SQLITE_ERROR', errcode: 13});
      assert.equal(db.isTransaction, false);
      assert.equal(store.verifiedAt(), at);
      assert.deepEqual(store.snapshotAccounts(), prior);
    }
    db.exec('PRAGMA max_page_count=1000');
    sync();
    assert.equal(store.verifiedAt(), at + 1);
    assert.equal(store.snapshotAccounts().length, after.length);
    assert.equal(store.exists('1'), false);
  });

  test(tenant + ' 普通约束错误仍只回滚内层保存点', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createCenterStore(db);
    store.atomic(() => {
      store.directory([{accountId: '1', name: '保留户'}], Date.now());
      assert.throws(() => store.atomic(() => {
        store.revoke('1');
        db.exec('INSERT INTO td_center_directory VALUES(2,1)');
      }), {errcode: 275});
      assert.equal(db.isTransaction, true);
      assert.equal(store.exists('1'), true);
    });
    assert.equal(store.exists('1'), true);
  });
}
