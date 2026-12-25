import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {transaction} from '../src/runtime/transaction.mjs';
import {createPersistentAwemeDirectory} from '../src/simple/persistent-aweme-directory.mjs';

const at = Date.parse('2026-12-09T15:00:00+08:00');
const ding = {company: 'orgalpha', accountId: '123456789123456789'};
const other = {company: 'orgalpha', accountId: '223456789123456789'};
const added = {company: 'orgalpha', accountId: '323456789123456789'};
const tian = {...ding, company: 'orgbravo'};
const snapshot = (account, observedAt = at, handle = 'douyin-one') =>
  ({...account, observedAt, identities: handle ? [{handle, nickname: null}] : []});
const reply = (rows, {pending = 0, failed = 0} = {}) => ({rows, pending, failed, total: rows.length + pending + failed});

function fixture(t, read) {
  const directory = mkdtempSync(join(tmpdir(), 'simple-aweme-cache-'));
  let cache, now = at;
  const open = reader => {
    cache?.close();
    cache = createPersistentAwemeDirectory({directory, clock: () => now, read: reader, pollMs: 1});
    return cache;
  };
  t.after(() => {
    cache?.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {directory, cache: open(read), open, time: value => { now = value; }};
}

async function until(read, ready) {
  const deadline = performance.now() + 3000;
  let value;
  do {
    value = read();
    if (ready(value)) return value;
    await delay(5);
  } while (performance.now() < deadline);
  assert.fail('目录状态未按预期收敛 ' + JSON.stringify(value).slice(0, 500));
}

const companyStatus = (cache, accounts, company) => () => cache.view(accounts, company).companies[company].status;

test('本机目录首次只读，企业独立刷新，同一手动请求和忙时请求重启后仍去重', async t => {
  const calls = [];
  const requests = new Map(['orgalpha', 'orgbravo'].map(company => [company, Promise.withResolvers()]));
  const accounts = [ding, tian];
  const f = fixture(t, (scopes, signal, refreshId) => {
    calls.push({scopes, signal, refreshId});
    return requests.get(scopes[0].company).promise;
  });
  const {cache} = f;
  const initial = cache.view(accounts);
  assert.deepEqual(initial.rows, []);
  assert.equal(initial.total, 2);
  assert.deepEqual(initial.companies.orgalpha, {total: 1, cached: 0, pending: 0, failed: 0, status: 'idle',
    startedAt: null, lastCompletedAt: null, lastAttemptAt: null});
  assert.equal(cache.view(accounts).pending, 0);
  assert.equal(calls.length, 0);

  const single = randomUUID(), all = randomUUID(), busy = randomUUID();
  const started = cache.start(accounts, 'orgalpha', single);
  assert.equal(started.pending, 1);
  assert.deepEqual(Object.keys(started.companies), ['orgalpha']);
  assert.equal(started.companies.orgalpha.status, 'running');
  assert.equal(calls.length, 0);
  cache.start(accounts, 'orgalpha', single);
  cache.start(accounts, 'orgalpha', busy);
  assert.equal(cache.start(accounts, undefined, all).pending, 2);
  await until(() => calls.length, count => count === 2);
  assert.deepEqual(calls.map(call => call.scopes), [[ding], [tian]]);
  assert.notEqual(calls[0].refreshId, calls[1].refreshId);
  assert.notEqual(calls[0].refreshId, single);
  assert.throws(() => cache.start(accounts, 'orgbravo', single), {status: 409});

  f.time(at + 10);
  requests.get('orgbravo').resolve(reply([snapshot(tian, at, 'tian-only')]));
  await until(companyStatus(cache, accounts, 'orgbravo'), status => status === 'complete');
  assert.equal(cache.view(accounts).pending, 1);
  assert.deepEqual(cache.view(accounts, 'orgalpha').rows, []);
  requests.get('orgalpha').resolve(reply([snapshot(ding, at, 'ding-only')]));
  const completed = await until(() => cache.view(accounts), view => view.pending === 0);
  assert.deepEqual(completed.rows, [snapshot(ding, at, 'ding-only'), snapshot(tian, at, 'tian-only')]);
  assert.equal(completed.companies.orgalpha.lastCompletedAt, at + 10);
  assert.equal(statSync(join(f.directory, 'aweme-directory.sqlite3')).mode & 0o077, 0);

  const reopened = f.open(() => { calls.push('unexpected'); });
  assert.deepEqual(reopened.view(accounts), completed);
  reopened.start(accounts, 'orgalpha', single);
  reopened.start(accounts, 'orgalpha', busy);
  reopened.start(accounts, undefined, all);
  await delay(5);
  assert.equal(calls.length, 2);
});

test('一轮内成功逐户入库，明确空数组清关系，失败保留旧时间和新户缺口', async t => {
  const earlier = [ding, other];
  const accounts = [...earlier, added];
  const final = Promise.withResolvers();
  const calls = [];
  const f = fixture(t, (scopes, signal, refreshId) => {
    calls.push({scopes, refreshId});
    if (calls.length === 1) return reply(scopes.map(account => snapshot(account)));
    if (calls.length === 2) return reply([snapshot(ding, at + 20, null)], {pending: 1, failed: 1});
    if (calls.length === 3) return final.promise;
    return reply([snapshot(other, at - 1, 'older-legacy-row')]);
  });
  const {cache} = f;
  cache.start(earlier, 'orgalpha');
  await until(companyStatus(cache, earlier, 'orgalpha'), status => status === 'complete');
  f.time(at + 20);
  cache.start(accounts, 'orgalpha');
  await until(() => calls.length, count => count === 3);
  assert.deepEqual(calls[2].scopes, [other, added]);
  assert.equal(calls[2].refreshId, calls[1].refreshId);
  assert.notEqual(calls[0].refreshId, calls[1].refreshId);
  const running = cache.view(accounts);
  assert.equal(running.pending, 1);
  assert.equal(running.failed, 1);
  assert.deepEqual(running.rows, [snapshot(ding, at + 20, null), snapshot(other)]);
  assert.equal(running.companies.orgalpha.cached, 2);
  assert.equal(running.companies.orgalpha.lastCompletedAt, at);
  final.resolve(reply([], {failed: 2}));
  await until(companyStatus(cache, accounts, 'orgalpha'), status => status === 'partial');
  const partial = cache.view(accounts);
  assert.equal(partial.pending, 0);
  assert.equal(partial.failed, 2);
  assert.deepEqual(partial.rows, running.rows);
  assert.equal(partial.companies.orgalpha.lastAttemptAt, at + 20);
  assert.equal(partial.companies.orgalpha.lastCompletedAt, at);

  // Older collectors can return a cached row whose observation predates this manual request.
  f.time(at + 30);
  cache.start([other], 'orgalpha');
  await until(companyStatus(cache, [other], 'orgalpha'), status => status === 'complete');
  assert.deepEqual(cache.view([other]).rows, [snapshot(other)]);
  const afterAddition = cache.view([other, added]).companies.orgalpha;
  assert.equal(afterAddition.total, 2);
  assert.equal(afterAddition.cached, 1);
  assert.equal(afterAddition.lastCompletedAt, at + 30);
  assert.equal(afterAddition.status, 'complete');
});

test('临时不可见保留快照，撤权移除快照，迟到回执无法写回，同企业其余户继续', async t => {
  const accounts = [ding, other, added, tian];
  const calls = [];
  const first = Promise.withResolvers(), last = Promise.withResolvers();
  const f = fixture(t, (scopes, signal, refreshId) => {
    calls.push({scopes, signal, refreshId});
    if (calls.length <= 2) return reply(scopes.map(account => snapshot(account)));
    if (calls.length === 3) return first.promise;
    return last.promise;
  });
  const {cache} = f;
  cache.start(accounts);
  await until(() => cache.view(accounts), view => view.rows.length === 4 && view.pending === 0);
  f.time(at + 20);
  cache.start(accounts, 'orgalpha');
  await until(() => calls.length, count => count === 3);

  const visible = accounts.filter(account => account !== ding);
  cache.reconcile(visible, {authoritativeCompanies: ['orgalpha'], authoritativeAccounts: accounts});
  assert.deepEqual(cache.view(visible).rows, visible.map(account => snapshot(account)));
  cache.reconcile(accounts);
  assert.equal(cache.view(accounts).rows[0].observedAt, at);
  first.resolve(reply([snapshot(ding, at + 20, 'late'), snapshot(other, at + 20, 'updated')], {pending: 1}));
  await until(() => calls.length, count => count === 4);
  assert.deepEqual(calls[3].scopes, [added]);
  assert.equal(calls[3].refreshId, calls[2].refreshId);
  assert.equal(calls[2].signal.aborted, false);
  assert.equal(cache.view(accounts).rows[0].observedAt, at);

  cache.reconcile(accounts.filter(account => account !== other), {revoked: [other]});
  cache.reconcile(accounts);
  last.resolve(reply([snapshot(added, at + 20, 'also-updated')]));
  const stopped = await until(() => cache.view(accounts), view => view.companies.orgalpha.status === 'interrupted');
  assert.deepEqual(stopped.rows, [snapshot(ding), snapshot(added, at + 20, 'also-updated'), snapshot(tian)]);
  assert.equal(stopped.pending, 0);
  assert.equal(stopped.companies.orgalpha.cached, 2);
  assert.equal(stopped.companies.orgalpha.lastCompletedAt, at);

  cache.reconcile([added, tian], {authoritativeCompanies: ['orgalpha']});
  assert.deepEqual(cache.view(accounts).rows, [snapshot(added, at + 20, 'also-updated'), snapshot(tian)]);
});

test('崩溃后保留上轮快照和中断状态，旧请求不会自动恢复或扫描', async t => {
  let calls = 0;
  const f = fixture(t, () => reply([snapshot(ding)]));
  f.cache.start([ding], 'orgalpha');
  await until(companyStatus(f.cache, [ding], 'orgalpha'), status => status === 'complete');
  f.cache.close();

  const module = new URL('../src/simple/persistent-aweme-directory.mjs', import.meta.url).href;
  const requestId = randomUUID();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {createPersistentAwemeDirectory} from ${JSON.stringify(module)};
    const cache = createPersistentAwemeDirectory({directory: process.argv[1], clock: () => ${at + 5},
      read: () => { process.stdout.write('dispatched'); return new Promise(() => {}); }});
    cache.start(${JSON.stringify([ding])}, 'orgalpha', process.argv[2]);
    setInterval(() => {}, 1000);
  `, f.directory, requestId], {stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => { if (!child.signalCode && child.exitCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data', {signal: AbortSignal.timeout(3000)});
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;

  f.time(at + 10);
  const pending = Promise.withResolvers();
  let signal;
  const reopened = f.open((scopes, stop) => { calls++; signal = stop; return pending.promise; });
  const interrupted = reopened.view([ding]);
  assert.equal(interrupted.pending, 0);
  assert.equal(interrupted.companies.orgalpha.status, 'interrupted');
  assert.equal(interrupted.companies.orgalpha.startedAt, at + 5);
  assert.equal(interrupted.companies.orgalpha.lastAttemptAt, at + 10);
  assert.equal(interrupted.companies.orgalpha.lastCompletedAt, at);
  assert.deepEqual(interrupted.rows, [snapshot(ding)]);
  reopened.start([ding], 'orgalpha', requestId);
  await delay(5);
  assert.equal(calls, 0);

  reopened.start([ding], 'orgalpha');
  await until(() => calls, count => count === 1);
  reopened.close();
  assert.equal(signal.aborted, true);
  pending.resolve(reply([snapshot(ding, at + 10, 'after-close')]));
  const afterClose = f.open(() => { throw new Error('不应启动读取'); });
  await delay(5);
  assert.equal(afterClose.view([ding]).companies.orgalpha.status, 'interrupted');
  assert.deepEqual(afterClose.view([ding]).rows, [snapshot(ding)]);
});

test('越权或格式错误的回执使轮次失败，保留原关系', async t => {
  let result = reply([snapshot(ding)]);
  const {cache} = fixture(t, () => result);
  cache.start([ding]);
  await until(companyStatus(cache, [ding], 'orgalpha'), status => status === 'complete');
  for (const invalid of [reply([snapshot(tian)]), reply([{...snapshot(ding), identities: null}]), {rows: [], total: 1}]) {
    result = invalid;
    cache.start([ding]);
    await until(companyStatus(cache, [ding], 'orgalpha'), status => status === 'failed');
    assert.deepEqual(cache.view([ding]).rows, [snapshot(ding)]);
    assert.equal(cache.view([ding]).failed, 1);
  }
});

test('请求去重记录至多保留七天和 4096 条', t => {
  const f = fixture(t);
  const old = randomUUID(), recent = randomUUID();
  f.cache.start([], undefined, old);
  f.time(at + 7 * 24 * 60 * 60_000 + 1);
  f.cache.start([], undefined, recent);
  const db = openPrivateDb(f.directory, 'aweme-directory.sqlite3');
  try {
    assert.equal(db.prepare('SELECT 1 FROM aweme_refresh_request WHERE requestId=?').get(old), undefined);
    assert.equal(db.prepare('SELECT 1 FROM aweme_refresh_request WHERE requestId=?').get(recent)?.['1'], 1);
    const insert = db.prepare('INSERT INTO aweme_refresh_request VALUES(?,?,?)');
    const fresh = Array.from({length: 4096}, () => randomUUID());
    transaction(db, () => {
      for (const id of fresh) insert.run(id, 'all', at + 7 * 24 * 60 * 60_000 + 1);
    });
    const next = randomUUID();
    f.cache.start([], undefined, next);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM aweme_refresh_request').get().total, 4096);
    const contains = db.prepare('SELECT requestId FROM aweme_refresh_request WHERE requestId=?');
    assert.equal(contains.get(recent), undefined);
    assert.equal(contains.get(next)?.requestId, next);
    assert.equal(contains.get(fresh.at(-1))?.requestId, fresh.at(-1));
  } finally { db.close(); }
});

test('SQLite 结算失败时回滚该批快照，已提交缓存仍可读取', async t => {
  let result = reply([snapshot(ding)]);
  const f = fixture(t, () => result);
  const {cache} = f;
  cache.start([ding], 'orgalpha');
  await until(companyStatus(cache, [ding], 'orgalpha'), status => status === 'complete');
  const db = openPrivateDb(f.directory, 'aweme-directory.sqlite3');
  try {
    db.exec(`CREATE TRIGGER hold_settlement BEFORE UPDATE OF status ON aweme_refresh
      WHEN NEW.status IN ('complete','failed') BEGIN SELECT RAISE(ABORT, 'fixture: write failed'); END;`);
    f.time(at + 30);
    result = reply([snapshot(ding, at + 30, null)]);
    cache.start([ding], 'orgalpha');
    const stopped = await until(() => cache.view([ding]), view => view.companies.orgalpha.status === 'interrupted');
    assert.deepEqual(stopped.rows, [snapshot(ding)]);
    assert.equal(stopped.pending, 0);
    assert.equal(stopped.companies.orgalpha.lastCompletedAt, at);
    db.exec('DROP TRIGGER hold_settlement');
    cache.start([ding], 'orgalpha');
    await until(companyStatus(cache, [ding], 'orgalpha'), status => status === 'complete');
    assert.deepEqual(cache.view([ding]).rows, [snapshot(ding, at + 30, null)]);
  } finally { db.close(); }
});
