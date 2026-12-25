import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

function directory(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('需要指定场次。');
  const home = process.env.CODEX_HOME || join(homedir(),'.codex');
  const key = createHash('sha256').update(sessionId).digest('hex');
  return join(home,'oceanengine-ad-monitor-public','0.2e','schedules',key);
}

function readState(db) {
  const row = db.prepare('SELECT metadata FROM schedule WHERE id=1').get();
  return row ? JSON.parse(row.metadata) : null;
}

function hasOwner(dir) {
  const path = join(dir,'owner.sqlite3');
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE');
    return false;
  } catch (error) {
    if ((error.errcode & 255) === 5) return true;
    throw error;
  } finally { db.close(); }
}

export function readScheduleStatus(sessionId) {
  const dir = directory(sessionId);
  const path = join(dir,'state.sqlite3');
  const running = hasOwner(dir);
  const initial = {sessionId,status:'not_configured'};
  if (!existsSync(path)) return {...initial,running};
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const ready = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schedule'").get();
    return {...(ready && readState(db) || initial),running};
  } finally { db.close(); }
}

function openSchedule(sessionId) {
  const dir = directory(sessionId);
  mkdirSync(dir,{recursive:true,mode:0o700});
  function openPrivate(name) {
    const path = join(dir,name);
    closeSync(openSync(path,'a',0o600));
    return new DatabaseSync(path);
  }
  // A separate per-session database holds only the OS writer lock. On process
  // death SQLite releases it; checkpoints remain readable in the state database.
  const lock = openPrivate('owner.sqlite3');
  let db;
  try {
    try { lock.exec('PRAGMA busy_timeout=100; BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error.errcode & 255) === 5) throw new Error('该场已有定时采样进程。');
      throw error;
    }
    db = openPrivate('state.sqlite3');
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS schedule(id INTEGER PRIMARY KEY CHECK(id=1), metadata TEXT NOT NULL, pending TEXT)`);
    const save = db.prepare('INSERT INTO schedule(id,metadata) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata');
    return {
      previous:readState(db),
      save(meta) { save.run(JSON.stringify(meta)); },
      pending() { return JSON.parse(db.prepare('SELECT pending FROM schedule WHERE id=1').get()?.pending ?? 'null'); },
      stage(meta,packet) { db.prepare('UPDATE schedule SET metadata=?,pending=? WHERE id=1').run(JSON.stringify(meta),JSON.stringify(packet)); },
      recorded(meta) { db.prepare('UPDATE schedule SET metadata=?,pending=NULL WHERE id=1').run(JSON.stringify(meta)); },
      close() { try {db.close();} finally {lock.close();} },
    };
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
}

export async function runSchedule({
  sessionId,intervalSeconds,resume=false,binding,signal,state,capture,
  emit=value=>console.log(JSON.stringify(value)), clock=Date.now, pollMs=5000,
}) {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86400) {
    throw new Error('--interval-seconds 需要 1 至 86400 的整数。');
  }
  const store = openSchedule(sessionId);
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal?.addEventListener('abort',stop,{once:true});
  if (signal?.aborted) stop();
  const local = controller.signal;
  const intervalMs = intervalSeconds * 1000;
  const meta = store.previous ?? {sessionId,intervalSeconds,nextDueMs:clock(),status:'waiting',
    lastRoundId:null,lastRecordedAtMs:null,lastCompleteAtMs:null,pendingRoundId:null,pauseReason:null};
  let ended = false;
  let watcher;
  let watcherError;
  let firstBinding = binding;
  function save(status) {
    meta.status = status;
    store.save(meta);
  }
  function recorded(packet) {
    meta.pendingRoundId = null;
    meta.lastRoundId = packet.roundId;
    meta.lastRecordedAtMs = clock();
    if (!packet.errors.length) meta.lastCompleteAtMs = meta.lastRecordedAtMs;
    if (!meta.pauseReason) meta.status = 'waiting';
    store.recorded(meta);
  }
  async function checkSession() {
    const config = await state('get',sessionId,undefined,local);
    if (!config.active || config.stopping) {
      ended = true;
      controller.abort(new Error('本场正在收场或已经结束。'));
    }
  }
  async function watchSession() {
    try {
      while (!local.aborted) {
        await sleep(pollMs,undefined,{signal:local});
        await checkSession();
      }
    } catch (error) {
      if (!local.aborted) {
        watcherError = error;
        controller.abort(error);
      }
    }
  }
  try {
    await checkSession();
    local.throwIfAborted();
    // A recorded packet is replayed with its original ID after a crash between
    // ledger commit and checkpoint. Recovery never requires a second page read.
    const pending = store.pending();
    if (pending) {
      await state('record',sessionId,pending,local);
      recorded(pending);
    }
    if (meta.pauseReason && !resume) {
      emit({type:'schedule-paused',...meta});
      return 2;
    }
    if (resume && firstBinding?.resumeControl) {
      const reason = meta.pauseReason;
      if (!reason || reason.accountId !== firstBinding.accountId || reason.spaceId !== firstBinding.spaceId) {
        throw new Error('交回控制的账户及空间必须与暂停记录一致。');
      }
    }
    if (resume || meta.intervalSeconds !== intervalSeconds) meta.nextDueMs = clock();
    meta.intervalSeconds = intervalSeconds;
    meta.pauseReason = null;
    save('waiting');
    watcher = watchSession();
    while (!local.aborted) {
      const now = clock();
      if (meta.nextDueMs > now) {
        await sleep(Math.min(meta.nextDueMs-now,intervalMs),undefined,{signal:local});
        continue;
      }
      const slot = meta.nextDueMs + Math.floor((now-meta.nextDueMs)/intervalMs)*intervalMs;
      meta.lastSlotMs = slot;
      meta.nextDueMs = slot+intervalMs;
      save('sampling');
      const scheduled = {
        roundId:randomUUID(),recorded,
        stage(packet) {
          meta.pendingRoundId = packet.roundId;
          store.stage(meta,packet);
        },
        pause(issue) {
          meta.pauseReason = {code:issue.code,accountId:issue.accountId,spaceId:issue.spaceId};
          save('paused');
        },
      };
      await capture({sessionId,binding:firstBinding,signal:local,state,emit,scheduled});
      firstBinding = undefined;
      if (meta.pauseReason) {
        emit({type:'schedule-paused',...meta});
        return 2;
      }
      // A slow read may span several slots. Wait for the next future slot.
      const after = clock();
      if (meta.nextDueMs <= after) meta.nextDueMs += (Math.floor((after-meta.nextDueMs)/intervalMs)+1)*intervalMs;
      save('waiting');
    }
  } catch (error) {
    if (error.code === 'SESSION_ENDED') ended = true;
    if (watcherError || (!ended && !local.aborted)) {
      if (!meta.pauseReason) save('failed');
      throw watcherError ?? error;
    }
  } finally {
    controller.abort();
    signal?.removeEventListener('abort',stop);
    try { await watcher; }
    finally {
      try {
        if (ended) save('ended');
        else if (signal?.aborted && !meta.pauseReason && meta.status !== 'failed') save('stopped');
      } finally { store.close(); }
    }
  }
  emit({type:'schedule-stopped',...meta});
  return 0;
}
