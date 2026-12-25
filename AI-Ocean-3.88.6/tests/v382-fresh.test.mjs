import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {freshCenter} from './v382-fresh-center.mjs';

const start = Date.parse('2026-12-22T12:00:00+08:00');

async function expireWhileLocked(db, elapsed, write) {
  const code = `
    import {DatabaseSync} from 'node:sqlite';
    import {parentPort, workerData} from 'node:worker_threads';
    const db = new DatabaseSync(workerData.file);
    db.exec('BEGIN IMMEDIATE');
    parentPort.once('message', () => setTimeout(() => {
      Atomics.add(workerData.elapsed, 0, 1);
      db.exec('COMMIT');
      db.close();
    }, 100));
    parentPort.postMessage('locked');
  `;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)),
    {workerData: {file: db.location(), elapsed}});
  try {
    assert.deepEqual(await once(worker, 'message'), ['locked']);
    const before = Atomics.load(elapsed, 0);
    worker.postMessage('release');
    assert.throws(write, /本户.*过期/u);
    assert.equal(Atomics.load(elapsed, 0), before + 1);
  } finally {
    await worker.terminate();
  }
}

for (const company of ['orgbravo', 'orgalpha']) {
  for (const [standalone, coverage] of [[true, '有分户消耗'], [false, '无分户消耗']]) {
    test(company + ' ' + coverage + '，两户分批刷新，本户满两分钟拒绝预演、预授权和旧请求确认', async t => {
      const f = await freshCenter(t, company, start, standalone);
      const {a, b, control} = f;
      const first = await f.target(a), second = await f.target(b);
      const prepare = (requestId, target) => control({action: 'prepare', source: 'manual', target, requestId});
      const preview = target => control({action: 'preview', ...target});
      f.at(119_999);
      const view = await f.detail(a);
      const room = view.rooms.find(row => row.roomId === f.roomId);
      assert.deepEqual(view.controlAccountIds, [a, b]);
      assert.equal(room.observedAt, start + 15_000);
      assert.deepEqual(room.liveByAccount, [{accountId: a, at: start}, {accountId: b, at: start + 15_000}]);
      assert.equal(room.spendByAccount.length, standalone ? 2 : 0);
      assert.deepEqual((await f.restricted()).rooms[0].liveByAccount, [{accountId: a, at: start}]);
      assert.match((await preview(first)).message, /证据已核实/u);
      const ticket = await prepare('101', first);
      assert.equal(ticket.state, 'prepared');
      f.at(120_000);
      assert.ok(ticket.expiresAt > f.now());
      const account = (await f.detail(a)).accounts.find(row => row.accountId === a);
      assert.equal(account.stale, false);
      assert.equal(account.detailAt, start + 10_000);
      assert.match((await preview(first)).message, /本户.*过期/u);
      const stopped = await control({action: 'commit', requestId: '101', confirmParentId: null});
      assert.equal(stopped.state, 'failed');
      assert.equal(stopped.sentAt, null);
      await assert.rejects(prepare('102', first), {status: 400});
      assert.deepEqual(f.receipts().map(row => [row.requestId, row.state]), [['101', 'skipped']]);
      assert.match((await preview(second)).message, /证据已核实/u);
      assert.equal((await prepare('103', second)).state, 'prepared');
      assert.equal((await control({action: 'cancel', requestId: '103'})).state, 'cancelled');
      await f.refresh();
      assert.match((await preview(first)).message, /证据已核实/u);
      assert.equal((await prepare('104', first)).state, 'prepared');
      assert.equal((await control({action: 'cancel', requestId: '104'})).state, 'cancelled');
    });
  }

  test(company + ' 预授权、发送等待 SQLite 写锁期间本户证据到期，均不发放许可', async t => {
    const f = await freshCenter(t, company, start, true);
    using db = new DatabaseSync(join(f.directory, 'reservations.sqlite'));
    db.exec('PRAGMA busy_timeout=5000');
    const {operationsStore} = await f.load('operations-receipts');
    const {createLeases} = await f.load('operations-leases');
    const {checkedOperation} = await f.load('operations-evidence');
    const elapsed = new Int32Array(new SharedArrayBuffer(4));
    const now = () => start + Atomics.load(elapsed, 0);
    const store = operationsStore(db);
    const leases = createLeases({db, store, now});
    for (const [id, accountId] of [['301', f.a], ['302', f.b]]) {
      const view = await f.detail(accountId), target = await f.target(accountId);
      const {plan, evidenceUntil} = checkedOperation(view, target, 'manual', f.now());
      assert.ok(evidenceUntil > now());
      Atomics.store(elapsed, 0, evidenceUntil - start - 1);
      const at = now();
      const reserve = () => leases.reserve('operator', id, plan, at, at + 90_000, evidenceUntil);
      if (accountId === f.a) {
        await expireWhileLocked(db, elapsed, reserve);
        assert.equal(store.get(id), undefined);
      } else {
        reserve();
        assert.ok(store.claim(id, store.owner, at));
        await expireWhileLocked(db, elapsed, () => store.send(id, store.owner, 0, at, at + 10_000,
          () => leases.guard('operator', plan, evidenceUntil)));
        assert.equal(store.get(id).sentAt, null);
        assert.ok(store.revoke(now(), 'operator', id));
      }
      assert.equal(now(), evidenceUntil);
    }
    leases.close();
  });

  test(company + ' 逐户在播时间须唯一、有效且不晚于整场回执，旧快照仅采信可归属本户的证据', async t => {
    const f = await freshCenter(t, company, start, true);
    const {operationPlan} = await f.load('operations-evidence');
    const target = await f.target(f.a);
    const view = await f.detail(f.a);
    const [room] = view.rooms;
    const [a, b] = room.liveByAccount;
    const plan = (session, at) => operationPlan({...view, rooms: [session]}, target, 'manual', at);
    for (const liveByAccount of [null, [], [b], [a, a], [{...a, at: null}], [{...a, at: room.startedAt - 1}],
      [{...a, at: room.observedAt + 1}], [{...a, at: f.now() + 1}]]) {
      assert.throws(() => plan({...room, liveByAccount}, start + 119_999), /过期/u);
    }
    const {liveByAccount, ...legacy} = room;
    assert.deepEqual(plan(legacy, start + 119_999).target, target);
    assert.throws(() => plan(legacy, start + 120_000), /过期/u);
    for (const spendByAccount of [undefined, [], [legacy.spendByAccount[1]]]) {
      assert.throws(() => plan({...legacy, spendByAccount}, f.now()), /过期/u);
    }
    const single = {...legacy, accountIds: [f.a], spendByAccount: [], observedAt: start};
    assert.deepEqual(plan(single, start + 119_999).target, target);
    assert.throws(() => plan(single, start + 120_000), /过期/u);
  });
}
