import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {validReportId} from '../observation/api-daily.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {accountKey, counter, failure, identifier} from './collector-protocol.mjs';

const stalledMs = 120_000;
const requestLifetimeMs = 7 * 24 * 60 * 60_000;
const maximumRequests = 4096;
const schema = `
  CREATE TABLE IF NOT EXISTS aweme_snapshot (
    company TEXT NOT NULL, accountId TEXT NOT NULL, observedAt INTEGER NOT NULL, identities TEXT NOT NULL,
    PRIMARY KEY(company, accountId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS aweme_evidence_floor (
    company TEXT NOT NULL, accountId TEXT NOT NULL, since INTEGER NOT NULL,
    PRIMARY KEY(company, accountId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS aweme_refresh (
    company TEXT PRIMARY KEY, refreshId TEXT NOT NULL, startedAt INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('running','complete','partial','failed','interrupted')),
    pending INTEGER NOT NULL, failed INTEGER NOT NULL, lastAttemptAt INTEGER, lastCompletedAt INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS aweme_refresh_remaining (
    company TEXT NOT NULL, accountId TEXT NOT NULL, PRIMARY KEY(company, accountId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS aweme_refresh_request (
    requestId TEXT PRIMARY KEY, scope TEXT NOT NULL, acceptedAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS aweme_refresh_request_age ON aweme_refresh_request(acceptedAt);
`;

function groupAccounts(accounts) {
  const grouped = new Map(companies.map(company => [company, new Map()]));
  for (const {company, accountId} of accounts) {
    if (grouped.has(company) && validReportId(accountId)) grouped.get(company).set(accountId, {company, accountId});
  }
  return grouped;
}

function checkedScopes(company) {
  if (company === undefined) return companies;
  if (!companies.includes(company)) throw failure(400, '请选择有效企业');
  return [company];
}

function checkReply(value, requested, now) {
  if (!Array.isArray(value?.rows) || value.total !== requested.length || !counter(value.pending) ||
      !counter(value.failed) || value.rows.length + value.pending + value.failed !== value.total) {
    throw new Error('抖音号目录刷新回执无效');
  }
  const keys = new Set(requested.map(accountKey));
  for (const row of value.rows) {
    if (typeof row?.company !== 'string' || !validReportId(row.accountId) || !keys.delete(accountKey(row)) || !counter(row.observedAt) ||
        !row.observedAt || row.observedAt > now + 60_000 || !Array.isArray(row.identities)) {
      throw new Error('抖音号目录刷新回执与原请求不一致');
    }
  }
}

export function createPersistentAwemeDirectory({directory, clock = Date.now, read, pollMs = 2000}) {
  if (!counter(pollMs) || pollMs > 60_000 || read !== undefined && typeof read !== 'function') {
    throw new Error('抖音号目录刷新配置无效');
  }
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'aweme-directory.sqlite3');
  let sql;
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    db.exec(schema);
    sql = {
      snapshot: db.prepare('SELECT observedAt, identities FROM aweme_snapshot WHERE company=? AND accountId=?'),
      save: db.prepare(`INSERT INTO aweme_snapshot SELECT :company,:accountId,:observedAt,:identities
        WHERE :observedAt >= COALESCE((SELECT since FROM aweme_evidence_floor WHERE company=:company AND accountId=:accountId),0)
        ON CONFLICT(company,accountId) DO UPDATE SET
        observedAt=excluded.observedAt, identities=excluded.identities WHERE excluded.observedAt >= aweme_snapshot.observedAt`),
      snapshotAccounts: db.prepare('SELECT accountId FROM aweme_snapshot WHERE company=?'),
      deleteSnapshot: db.prepare('DELETE FROM aweme_snapshot WHERE company=? AND accountId=?'),
      raiseFloor: db.prepare(`INSERT INTO aweme_evidence_floor VALUES(?,?,?) ON CONFLICT(company,accountId)
        DO UPDATE SET since=MAX(since,excluded.since)`),
      deleteBefore: db.prepare('DELETE FROM aweme_snapshot WHERE company=? AND accountId=? AND observedAt<?'),
      refresh: db.prepare('SELECT * FROM aweme_refresh WHERE company=?'),
      begin: db.prepare(`INSERT INTO aweme_refresh(company,refreshId,startedAt,status,pending,failed) VALUES(?,?,?,'running',?,0)
        ON CONFLICT(company) DO UPDATE SET refreshId=excluded.refreshId, startedAt=excluded.startedAt,
        status='running', pending=excluded.pending, failed=0`),
      progress: db.prepare('UPDATE aweme_refresh SET pending=?, failed=? WHERE company=?'),
      finish: db.prepare(`UPDATE aweme_refresh SET status=?, pending=0, failed=?, lastAttemptAt=?,
        lastCompletedAt=COALESCE(?,lastCompletedAt) WHERE company=?`),
      remaining: db.prepare('SELECT accountId FROM aweme_refresh_remaining WHERE company=?'),
      addRemaining: db.prepare('INSERT INTO aweme_refresh_remaining VALUES(?,?)'),
      deleteRemaining: db.prepare('DELETE FROM aweme_refresh_remaining WHERE company=? AND accountId=?'),
      clearRemaining: db.prepare('DELETE FROM aweme_refresh_remaining WHERE company=?'),
      request: db.prepare('SELECT scope FROM aweme_refresh_request WHERE requestId=?'),
      remember: db.prepare('INSERT INTO aweme_refresh_request VALUES(?,?,?)'),
      expireRequests: db.prepare('DELETE FROM aweme_refresh_request WHERE acceptedAt < ?'),
      trimRequests: db.prepare(`DELETE FROM aweme_refresh_request WHERE rowid <= (
        SELECT rowid FROM aweme_refresh_request ORDER BY rowid DESC LIMIT 1 OFFSET ?)`),
    };
    transaction(db, () => {
      // A prior process may have stopped after dispatching a remote request. Only a new manual request can start another round.
      db.exec("DELETE FROM aweme_refresh_remaining WHERE company IN (SELECT company FROM aweme_refresh WHERE status='running')");
      db.prepare("UPDATE aweme_refresh SET status='interrupted', pending=0, failed=0, lastAttemptAt=? WHERE status='running'").run(clock());
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const jobs = new Map();
  const interruptedWrites = new Set();
  let closed = false;
  function ensureOpen() {
    if (closed) throw failure(503, '抖音号目录缓存正在关闭');
  }

  function view(accounts, company) {
    ensureOpen();
    const selected = checkedScopes(company);
    const grouped = groupAccounts(accounts);
    return readTransaction(db, () => {
      const result = {rows: [], total: 0, pending: 0, failed: 0, companies: {}};
      for (const name of selected) {
        const visible = grouped.get(name);
        const refresh = sql.refresh.get(name);
        const interrupted = interruptedWrites.has(name);
        const status = interrupted ? 'interrupted' : refresh?.status ?? 'idle';
        const current = {total: visible.size, cached: 0, pending: 0, failed: 0, status,
          startedAt: refresh?.startedAt ?? null, lastCompletedAt: refresh?.lastCompletedAt ?? null,
          lastAttemptAt: refresh?.lastAttemptAt ?? null};
        for (const account of visible.values()) {
          const prior = sql.snapshot.get(name, account.accountId);
          if (!prior) continue;
          result.rows.push({...account, observedAt: prior.observedAt, identities: JSON.parse(prior.identities)});
          current.cached++;
        }
        if (refresh && !interrupted) {
          const remaining = sql.remaining.all(name);
          const visibleCount = remaining.filter(({accountId}) => visible.has(accountId)).length;
          if (refresh.status === 'running') {
            // An older collector can report failures only as a count until all accounts settle.
            current.failed = Math.max(0, refresh.failed - (remaining.length - visibleCount));
            current.pending = Math.min(refresh.pending, visibleCount - current.failed);
          } else current.failed = visibleCount;
        }
        result.total += current.total;
        result.pending += current.pending;
        result.failed += current.failed;
        result.companies[name] = current;
      }
      return result;
    });
  }

  function recordFinish(job, status, failed) {
    const at = clock();
    sql.finish.run(status, failed, at, status === 'complete' ? at : null, job.company);
  }

  function forget(job) {
    jobs.delete(job.company);
    clearTimeout(job.timeout);
    job.controller.abort();
  }

  function terminalStatus(job, failed) {
    if (job.narrowed) return 'interrupted';
    if (!failed) return 'complete';
    return failed < job.accounts.size ? 'partial' : 'failed';
  }

  function fail(job) {
    if (jobs.get(job.company) !== job) return;
    try {
      const failed = job.remaining.size;
      recordFinish(job, terminalStatus(job, failed), failed);
    } catch {
      // A failed settlement write can leave the journal marked running. Its previously committed rows are still readable.
      interruptedWrites.add(job.company);
    } finally { forget(job); }
  }

  function renewTimeout(job) {
    clearTimeout(job.timeout);
    job.timeout = setTimeout(() => fail(job), stalledMs);
    job.timeout.unref();
  }

  async function refresh(job) {
    const {company, controller: {signal}, refreshId} = job;
    try {
      while (!signal.aborted) {
        const requested = [...job.remaining.values()];
        const reply = await read(requested, signal, refreshId);
        if (signal.aborted) return;
        checkReply(reply, requested, clock());
        const rows = reply.rows.filter(row => job.remaining.has(row.accountId));
        const narrowed = requested.length !== job.remaining.size;
        const pending = narrowed ? job.remaining.size - rows.length : reply.pending;
        const failed = narrowed ? 0 : reply.failed;
        transaction(db, () => {
          for (const row of rows) {
            sql.save.run({company, accountId: row.accountId, observedAt: row.observedAt, identities: JSON.stringify(row.identities)});
            sql.deleteRemaining.run(company, row.accountId);
          }
          if (pending) sql.progress.run(pending, failed, company);
          else recordFinish(job, terminalStatus(job, failed), failed);
        });
        if (!pending) { forget(job); return; }
        for (const row of rows) job.remaining.delete(row.accountId);
        if (rows.length || pending < job.pending) renewTimeout(job);
        job.pending = pending;
        await delay(pollMs, undefined, {signal, ref: false});
      }
    } catch { fail(job); }
  }

  function start(accounts, company, requestId = randomUUID()) {
    ensureOpen();
    const selected = checkedScopes(company);
    if (!identifier(requestId)) throw failure(400, '抖音号目录刷新需要有效的请求 UUID');
    const grouped = groupAccounts(accounts);
    const scope = company ?? 'all';
    const created = transaction(db, () => {
      const now = clock();
      sql.expireRequests.run(now - requestLifetimeMs);
      const prior = sql.request.get(requestId);
      if (prior) {
        if (prior.scope !== scope) throw failure(409, '此刷新请求已用于其他企业范围');
        return [];
      }
      const idle = selected.filter(name => grouped.get(name).size && !jobs.has(name));
      if (idle.length && !read) throw failure(503, '抖音号目录刷新需要连接 Ubuntu 只读采集器');
      sql.remember.run(requestId, scope, now);
      sql.trimRequests.run(maximumRequests);
      return idle.map(name => {
        const remaining = grouped.get(name);
        const refreshId = randomUUID();
        sql.begin.run(name, refreshId, now, remaining.size);
        sql.clearRemaining.run(name);
        for (const id of remaining.keys()) sql.addRemaining.run(name, id);
        return {company: name, refreshId, remaining, accounts: new Set(remaining.keys()), pending: remaining.size,
          narrowed: false, controller: new AbortController()};
      });
    });
    for (const job of created) {
      interruptedWrites.delete(job.company);
      jobs.set(job.company, job);
      renewTimeout(job);
      queueMicrotask(() => void refresh(job));
    }
    return view(accounts, company);
  }

  function reconcile(accounts, {authoritativeCompanies = [], authoritativeAccounts = accounts, revoked = [], evidenceFloors = []} = {}) {
    ensureOpen();
    const visible = groupAccounts(accounts);
    const listed = groupAccounts(authoritativeAccounts);
    const removed = groupAccounts(revoked);
    const changes = [];
    transaction(db, () => {
      for (const {company, accountId, since} of evidenceFloors) {
        sql.raiseFloor.run(company, accountId, since);
        sql.deleteBefore.run(company, accountId, since);
      }
      for (const company of authoritativeCompanies) {
        const known = listed.get(company);
        if (!known) continue;
        for (const {accountId} of [...sql.snapshotAccounts.all(company), ...sql.remaining.all(company)]) {
          if (!known.has(accountId)) removed.get(company).set(accountId, {company, accountId});
        }
      }
      for (const [company, revokedAccounts] of removed) {
        for (const accountId of revokedAccounts.keys()) {
          sql.deleteSnapshot.run(company, accountId);
          sql.deleteRemaining.run(company, accountId);
        }
      }
      for (const job of jobs.values()) {
        const permitted = visible.get(job.company), revokedAccounts = removed.get(job.company);
        const dropped = [...job.accounts].filter(id => !permitted.has(id) || revokedAccounts.has(id));
        if (!dropped.length) continue;
        for (const id of dropped) sql.deleteRemaining.run(job.company, id);
        const pending = job.remaining.size - dropped.filter(id => job.remaining.has(id)).length;
        if (pending) sql.progress.run(pending, 0, job.company);
        else recordFinish(job, 'interrupted', 0);
        changes.push({job, dropped, pending});
      }
    });
    for (const {job, dropped, pending} of changes) {
      for (const id of dropped) {
        job.accounts.delete(id);
        job.remaining.delete(id);
      }
      job.narrowed = true;
      job.pending = pending;
      if (!pending) forget(job);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      transaction(db, () => {
        for (const job of jobs.values()) {
          recordFinish(job, 'interrupted', 0);
          sql.clearRemaining.run(job.company);
        }
      });
    } finally {
      for (const job of jobs.values()) forget(job);
      db.close();
    }
  }

  return {view, start, reconcile, close};
}
