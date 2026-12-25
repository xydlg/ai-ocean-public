import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate, setTimeout} from 'node:timers/promises';
import {createBrowserQueue} from '../src/orgbravo/control-queue.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-control-queue-'));
  const db = new DatabaseSync(join(directory, 'sessions.sqlite'));
  db.exec(`CREATE TABLE active(accountId TEXT PRIMARY KEY);
    CREATE TABLE history(accountId TEXT, concurrent INTEGER);`);
  function openBrowser({accountId}) {
    db.prepare('INSERT INTO active VALUES (?)').run(accountId);
    db.prepare('INSERT INTO history SELECT ?, count(*) FROM active').run(accountId);
    return {
      accountId,
      async close() {
        await setImmediate();
        assert.equal(db.prepare('DELETE FROM active WHERE accountId=?').run(accountId).changes, 1);
      },
    };
  }
  const queue = createBrowserQueue({openBrowser});
  const active = () => db.prepare('SELECT accountId FROM active ORDER BY accountId').all().map(row => row.accountId);
  const history = () => db.prepare('SELECT accountId FROM history ORDER BY rowid').all().map(row => row.accountId);
  const peak = () => db.prepare('SELECT max(concurrent) AS n FROM history').get().n;
  t.after(async () => {
    await queue.close();
    const remaining = active();
    db.close();
    rmSync(directory, {recursive: true, force: true});
    assert.deepEqual(remaining, []);
  });
  const submit = (accountId, kind) => queue.submit({accountId, kind}, browser => browser.accountId);
  function inspect(accountId) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const result = queue.submit({accountId, kind: 'inspect'}, async (browser, signal) => {
      entered.resolve();
      const stop = () => release.reject(signal.reason);
      signal.addEventListener('abort', stop, {once: true});
      try { await release.promise; }
      finally { signal.removeEventListener('abort', stop); }
      return browser.accountId;
    });
    return {result, entered: entered.promise, release: release.resolve};
  }
  return {queue, submit, inspect, active, history, peak};
}

test('浏览器仅接受独立只读核对，旧启停、复核和金额动作均无法排队或中断读取', async t => {
  const q = fixture(t);
  assert.throws(() => createBrowserQueue({openBrowser: null}), TypeError);
  for (const id of [null, '01', 2, '', '1'.repeat(33)]) await assert.rejects(q.submit(id, 'inspect'), TypeError);
  await assert.rejects(q.queue.submit({accountId: '1', kind: 'inspect'}, null), TypeError);
  const kinds = ['enable', 'pause', 'review', 'rate', 'budget', 'bid', 'commit', 'permit', 'execute', '', undefined];
  for (const kind of kinds) await assert.rejects(q.submit('1', kind), TypeError);
  assert.deepEqual(q.history(), []);
  const read = q.inspect('1');
  await read.entered;
  for (const kind of kinds) await assert.rejects(q.submit('1', kind), TypeError);
  for (let i = 1; i <= 128; i++) await assert.rejects(q.submit(String(i), 'inspect'), {status: 429});
  assert.deepEqual(q.active(), ['1']);
  assert.equal(q.queue.stats().queued, 0);
  read.release();
  assert.equal(await read.result, '1');
  assert.equal(await q.submit('2', 'inspect'), '2');
  assert.deepEqual(q.history(), ['1', '2']);
  assert.equal(q.peak(), 1);
  assert.equal(q.queue.stats().failed, 0);
});

test('只读核对关停时等待清理，重复关闭不再启动新会话', async t => {
  const q = fixture(t);
  const read = q.inspect('1');
  await read.entered;
  const stopped = assert.rejects(read.result, /已停止/u);
  const closing = q.queue.close();
  assert.equal(q.queue.close(), closing);
  await assert.rejects(q.submit('1', 'inspect'), /已停止/u);
  await closing;
  assert.deepEqual(q.active(), []);
  await stopped;
  assert.deepEqual(q.history(), ['1']);
  assert.equal(q.queue.stats().failed, 1);
  assert.equal(q.queue.stats().running, 0);
});

test('读取前取消不创建会话，读取中取消或失败都释放会话后才继续', async t => {
  const q = fixture(t);
  const caller = new AbortController();
  const request = {accountId: '1', kind: 'inspect', signal: caller.signal};
  const obsolete = q.queue.submit(request, assert.fail);
  caller.abort();
  await assert.rejects(obsolete, {name: 'AbortError'});
  await assert.rejects(q.queue.submit(request, assert.fail), {name: 'AbortError'});
  assert.deepEqual(q.history(), []);
  const next = new AbortController();
  await assert.rejects(q.queue.submit({...request, signal: next.signal}, () => {
    assert.deepEqual(q.active(), ['1']);
    next.abort();
  }), {name: 'AbortError'});
  assert.deepEqual(q.active(), []);
  await assert.rejects(q.queue.submit({accountId: '2', kind: 'inspect'}, () => {
    throw new Error('隔离读取失败');
  }), /隔离读取失败/u);
  assert.deepEqual(q.active(), []);
  assert.equal(await q.submit('2', 'inspect'), '2');
  assert.deepEqual(q.history(), ['1', '2', '2']);
  assert.equal(q.queue.stats().failed, 3);
  assert.equal(q.queue.stats().completed, 1);
});

test('同步统计仅包含本队列数量和时耗，运行第 95 百分位仅保留最近 128 次', async t => {
  const q = fixture(t), idle = fixture(t);
  const initial = {running: 0, queued: 0, capacity: 1, oldestWaitMs: 0,
    completed: 0, failed: 0, p95WaitMs: 0, p95RunMs: 0};
  assert.deepEqual(q.queue.stats(), initial);
  const first = q.inspect('1');
  await first.entered;
  await setTimeout(25);
  const blocked = q.queue.stats();
  assert.deepEqual(blocked, {...initial, running: 1});
  blocked.completed = 99;
  assert.equal(q.queue.stats().completed, 0);
  first.release();
  await first.result;
  assert.ok(q.queue.stats().p95RunMs >= 15);
  const upperBounds = [];
  for (let i = 0; i < 128; i++) {
    const start = performance.now();
    await q.submit('1', 'inspect');
    upperBounds.push(Math.ceil(performance.now() - start));
  }
  const current = q.queue.stats();
  assert.equal(current.completed, 129);
  assert.equal(current.failed, 0);
  assert.ok(current.p95RunMs <= upperBounds.toSorted((a, b) => a - b)[121]);
  assert.ok(Object.values(current).every(n => Number.isSafeInteger(n) && n >= 0));
  assert.deepEqual(idle.queue.stats(), initial);
  assert.deepEqual(idle.history(), []);
});
