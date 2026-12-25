import {randomUUID} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {controlStore} from './control-store.mjs';
import {initializeLeases} from './operations-leases.mjs';
import {isAccountList} from './server-config.mjs';
import {denied, fail} from './safety-common.mjs';

function intersect(ids, allowed) {
  if (!isAccountList(ids) || !allowed.length) return [];
  const set = new Set(allowed);
  return ids.filter(id => set.has(id));
}

export function safetyStore({db, now, scopeFor, write, trialWrite, projectPolicy, reconciliation}) {
  const store = controlStore(db);
  initializeLeases(db);
  db.exec(`CREATE TABLE IF NOT EXISTS td_safety_policy (
    accountId TEXT PRIMARY KEY, roomId TEXT NOT NULL, deviceId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, limits TEXT NOT NULL, sample TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_safety_block (
    accountId TEXT PRIMARY KEY, roomId TEXT, code TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_safety_block_version (
    accountId TEXT PRIMARY KEY, eventId TEXT NOT NULL UNIQUE, version INTEGER NOT NULL CHECK(version>0), batchId TEXT
  ) STRICT;
  INSERT INTO td_safety_block_version
    SELECT accountId,lower(hex(randomblob(16))),1,NULL FROM td_safety_block b
    WHERE NOT EXISTS (SELECT 1 FROM td_safety_block_version v WHERE v.accountId=b.accountId);
  CREATE TABLE IF NOT EXISTS td_safety_watch (
    leaseId TEXT PRIMARY KEY, baseline TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_safety_flight (
    requestId TEXT PRIMARY KEY, token TEXT NOT NULL, untilMs INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_safety_event (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT, deviceId TEXT,
    accountId TEXT NOT NULL, roomId TEXT, requestId TEXT, reason TEXT NOT NULL, evidence TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS td_safety_event_scope ON td_safety_event(accountId,seq);
  CREATE TABLE IF NOT EXISTS td_safety_grant (
    grantId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, accountId TEXT NOT NULL, roomId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, limits TEXT NOT NULL, plan TEXT NOT NULL,
    status TEXT NOT NULL, requestId TEXT UNIQUE
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS td_safety_armed ON td_safety_grant(accountId)
    WHERE status IN ('armed','checking','pending');
  CREATE INDEX IF NOT EXISTS td_safety_grants ON td_safety_grant(accountId,createdAt);`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('td_safety_event') WHERE name='actor'").get()) {
    db.exec('ALTER TABLE td_safety_event ADD COLUMN actor TEXT');
  }
  const pending = db.prepare('SELECT untilMs FROM td_safety_flight WHERE requestId=?');
  const reserve = db.prepare('INSERT OR REPLACE INTO td_safety_flight VALUES(?,?,?)');
  const finish = db.prepare('DELETE FROM td_safety_flight WHERE requestId=? AND token=?');
  const addEvent = db.prepare(`INSERT INTO td_safety_event
    (at,action,actor,deviceId,accountId,roomId,requestId,reason,evidence) VALUES(?,?,?,?,?,?,?,?,?)`);
  const active = db.prepare('SELECT * FROM td_managed_lease WHERE accountId=? AND leaseUntil IS NOT NULL');
  const block = db.prepare('SELECT * FROM td_safety_block LEFT JOIN td_safety_block_version USING(accountId) WHERE accountId=?');
  const policy = db.prepare('SELECT * FROM td_safety_policy WHERE accountId=?');
  const armed = db.prepare("SELECT * FROM td_safety_grant WHERE accountId=? AND status='armed'");
  const tasks = new Map();
  let closed = false;

  function scope(deviceId) {
    const result = scopeFor(deviceId);
    if (!result || result.expiresAt != null && (!Number.isSafeInteger(result.expiresAt) || result.expiresAt <= now()) ||
        !isAccountList(result.accountIds) || typeof result.operatorId !== 'string' ||
        !result.operatorId.length) denied();
    const {accountIds, operatorId} = result;
    const controlAccountIds = intersect(result.controlAccountIds, accountIds);
    const managedAccountIds = intersect(result.managedAccountIds, controlAccountIds);
    const adminAccountIds = intersect(result.adminAccountIds, accountIds);
    const managedOnly = result.managedOnly === true;
    const candidateIds = write && !managedOnly ? intersect(result.stopLossAccountIds, controlAccountIds) : [];
    const available = candidateIds.length && projectPolicy && !projectPolicy.collectionPaused && projectPolicy.current?.() === true &&
      ['lookup', 'cancel', 'verify'].every(key => typeof reconciliation?.[key] === 'function') && projectPolicy.actions.includes('disable');
    const stopLossAccountIds = !projectPolicy ? candidateIds : available ?
      candidateIds.filter(id => managedAccountIds.includes(id) && projectPolicy.controlAccountIds?.includes(id) &&
        projectPolicy.stopLossAccountIds?.includes(id)) : [];
    const trial = available && trialWrite && projectPolicy.actions.includes('enable') && projectPolicy.coldTrial;
    const trialAccountIds = trial ? stopLossAccountIds.filter(id => trial.accountIds.includes(id)) : [];
    const trialEnabled = trialAccountIds.length > 0;
    const coldTrial = trialEnabled ? {maxBudgetFen: trial.maxBudgetFen, maxDurationMinutes: trial.maxDurationMinutes} : null;
    return {operatorId, accountIds, adminAccountIds, controlAccountIds, managedAccountIds,
      ...(managedOnly && {managedOnly}),
      ...(result.expiresAt != null && {expiresAt: result.expiresAt}),
      requiresPolicy: managedOnly || result.requiresPolicy === true,
      stopLossAccountIds, stopLossEnabled: stopLossAccountIds.length > 0, strictBudget: !!projectPolicy,
      trialAccountIds, trialEnabled, coldTrial};
  }

  function access(deviceId, accountId, source) {
    try {
      const rights = scope(deviceId);
      if (source === 'managed') return rights.managedAccountIds.includes(accountId);
      if (source === 'manual') return !rights.managedOnly && rights.controlAccountIds.includes(accountId);
      if (source === 'safety') return rights.stopLossAccountIds.includes(accountId);
      if (source === 'trial') return rights.trialAccountIds.includes(accountId);
      return source === 'admin' && rights.adminAccountIds.includes(accountId);
    } catch {
      return false;
    }
  }

  function permission(deviceId, accountId, source) {
    if (closed || !access(deviceId, accountId, source)) denied();
  }

  function label(deviceId) {
    if (!deviceId) return null;
    try { return scope(deviceId).operatorId; }
    catch { return null; }
  }

  function log(deviceId, action, {accountId, roomId, requestId}, reason, evidence) {
    addEvent.run(now(), action, deviceId, label(deviceId), accountId, roomId ?? null, requestId ?? null, reason,
      evidence ? JSON.stringify(evidence) : null);
  }

  function busy(requestId) {
    return tasks.has(requestId) || pending.get(requestId)?.untilMs > now();
  }

  function enter(requestId, controller, reviewing) {
    const token = randomUUID();
    transaction(db, () => {
      if (closed || busy(requestId)) fail(409, '原请求正在执行或核查，请等待本次处理结束。');
      reserve.run(requestId, token, now() + 150_000);
    });
    const {promise, resolve} = Promise.withResolvers();
    tasks.set(requestId, {controller, reviewing, promise});
    return () => {
      tasks.delete(requestId);
      finish.run(requestId, token);
      resolve();
    };
  }

  function interrupt(requestId) {
    const job = tasks.get(requestId);
    if (job && !job.reviewing) job.controller.abort();
  }

  async function run(requestId, work, reviewing) {
    const controller = new AbortController();
    const release = enter(requestId, controller, reviewing);
    try { return await work(controller.signal); }
    finally { release(); }
  }

  const idle = () => Promise.all([...tasks.values()].map(job => job.promise));
  function close() {
    closed = true;
    for (const job of tasks.values()) job.controller.abort();
    return idle();
  }

  return {store, scope, label, access, permission, log, busy, enter, run, interrupt, close, idle, closed: () => closed,
    active: id => active.get(id), policy: id => policy.get(id), block: id => block.get(id), armed: id => armed.get(id)};
}
