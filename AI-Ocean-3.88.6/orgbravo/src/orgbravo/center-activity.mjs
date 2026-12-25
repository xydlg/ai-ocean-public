import {activityKey, createActivityStore} from './center-activity-store.mjs';
export {platformRecords} from './center-activity-store.mjs';
import {freshMs} from './center-store.mjs';
import {isOceanReadDenied} from './ocean-transport.mjs';
import {isAccountId, isAccountList, maxAccounts} from './server-config.mjs';

const minute = 60_000;
const week = 7 * 86_400_000;
const maxBytes = 2 * 1024 * 1024;
const maxCacheBytes = 32 * 1024 * 1024;
const maxEntries = maxAccounts;
const concurrency = 2;

export function activityWindow(startedAt, through) {
  return {from: Math.max(startedAt, through - week + 1), through};
}

function authorizedRoom(room, visible, now) {
  if (!room || room.demo || room.company !== undefined && room.company !== 'orgbravo' || !isAccountId(room.roomId) ||
      !['LIVING', 'PAUSE', 'END'].includes(room.status) || !isAccountId(room.anchorId) || !room.awemeId ||
      !Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 || room.startedAt > now ||
      (room.status === 'END' ? !Number.isSafeInteger(room.endedAt) || room.endedAt <= room.startedAt ||
        room.endedAt > now : room.endedAt !== null) || !isAccountList(room.accountIds) || !room.accountIds.length) return;
  if (!room.accountIds.every(id => {
    const account = visible.get(id);
    if (!account || account.valid === false || account.demo || !Array.isArray(account.awemes)) return false;
    const links = account.awemes.filter(row => row?.awemeId === room.awemeId);
    const [row] = links;
    return links.length === 1 && row.valid !== false && !row.demo &&
      (row.company === undefined || row.company === 'orgbravo') &&
      (row.accountId === undefined || row.accountId === id) && (row.anchorId == null || row.anchorId === room.anchorId);
  })) return;
  return room;
}

const liveInterval = 30_000;
const overlap = 2 * minute;
const reconcileInterval = 10 * minute;
const settlementDelay = 5 * minute;
const queueLifetime = 15_000;
const archiveInterval = 2 * minute;

function verifiedAccounts(view) {
  if (!view || view.demo || view.company !== undefined && view.company !== 'orgbravo' ||
      !view.health?.directoryReady || view.health.collectorError || !Array.isArray(view.accounts) ||
      view.accounts.some(account => account.company !== undefined && account.company !== 'orgbravo')) return;
  const accounts = new Map(view.accounts.map(account => [account.accountId, account]));
  if (accounts.size === view.accounts.length) return accounts;
}

const cutoff = (at, end) => Math.min(Math.floor(at / 1000) * 1000 - 1, (end ?? Infinity) - 1);

function due(entry, {endedAt, status}, at, interval) {
  if (entry.retry > at || entry.pending) return false;
  if (entry.scan) return true;
  if (entry.end !== endedAt || entry.last === undefined) return true;
  if (endedAt !== null && entry.reconciled !== undefined) {
    const finalAt = endedAt + settlementDelay;
    return entry.reconciled < finalAt && at >= finalAt || entry.repairAt != null && at >= entry.repairAt;
  }
  return at - entry.last >= (interval ?? (status === 'PAUSE' ? minute : liveInterval));
}

export function activityPlan(entry, room, at, interval) {
  const {startedAt, endedAt} = room;
  const through = cutoff(at, endedAt);
  if (through < startedAt || !due(entry, room, at, interval)) return;
  if (entry.scan?.end === endedAt) return entry.scan;
  const changed = entry.end !== endedAt;
  const full = changed || endedAt !== null || entry.reconciled === undefined || entry.repair ||
    at - entry.reconciled >= (interval ? 3 * reconcileInterval : reconcileInterval);
  const from = full ? startedAt : Math.max(startedAt, entry.through + 1 - overlap);
  if (from > through) return;
  return {from, through, end: endedAt, started: at, window: activityWindow(from, through), rows: [], bytes: 0, partial: false};
}

function rowBytes(row) {
  return Buffer.byteLength(JSON.stringify(row)) + 200;
}

// 重叠区间完整时整段替换。缺页时同一内容保留新旧两批中更大的出现次数。
function combineRows(previous, scan) {
  if (previous === scan.rows || !previous.length) return scan.rows;
  if (!scan.partial && !scan.overflow) return scan.rows.concat(previous.filter(row => row.at < scan.from));
  const counts = new Map();
  for (const row of scan.rows) {
    const key = JSON.stringify(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return scan.rows.concat(previous.filter(row => {
    if (row.at > scan.through) return false;
    if (row.at < scan.from) return true;
    const key = JSON.stringify(row);
    const count = counts.get(key);
    if (!count) return true;
    counts.set(key, count - 1);
    return false;
  }));
}

export function commitActivity(entry, scan, startedAt) {
  let bytes = 0;
  const merged = [];
  let truncated = false;
  for (const row of combineRows(entry.rows, scan).sort((a, b) => b.at - a.at)) {
    const size = rowBytes(row);
    if (bytes + size > maxBytes) { truncated = true; break; }
    bytes += size;
    merged.push(row);
  }
  entry.rows = merged;
  entry.bytes = bytes;
  entry.through = scan.through;
  entry.records = entry.scan = null;
  entry.end = scan.end;
  entry.repair = scan.partial && entry.complete === true && !scan.overflow;
  entry.complete = !scan.partial && (scan.from === startedAt || entry.complete === true);
  if (scan.from === startedAt) entry.reconciled = scan.started;
  entry.truncated = truncated || !!scan.overflow || scan.from > startedAt && !!entry.truncated;
  entry.status = entry.complete && !entry.truncated ? 'ok' : 'partial';
  entry.retry = entry.failures = 0;
}

export function deferActivity(entry, at, status, retryAfterMs) {
  if (status === 'denied') {
    entry.rows = [];
    entry.records = entry.scan = entry.through = null;
    entry.bytes = 0;
    entry.complete = false;
    entry.repair = false;
    entry.reconciled = undefined;
  }
  entry.failures = Math.min(5, (entry.failures ?? 0) + 1);
  const backoff = status === 'denied' ? 5 * minute : Math.min(5 * minute, liveInterval * 2 ** (entry.failures - 1));
  entry.status = status;
  entry.retry = at + Math.max(backoff, retryAfterMs ?? 0);
}

export function createCenterActivity({db, ocean, now, signal, canRead}) {
  const store = createActivityStore(db);
  let failed = false;
  const waiting = new Map();
  const entries = new Map();
  const tasks = new Set();
  const reading = new Set();
  const details = db.prepare('SELECT at,detail FROM td_center_detail WHERE accountId=?');
  const size = entry => entry.bytes + (entry.scan && entry.scan.rows !== entry.rows ? entry.scan.bytes : 0);
  const expire = at => {
    let bytes = 0;
    for (const [key, entry] of entries) {
      if (!entry.pending && (at - entry.used >= 5 * minute || at < entry.used)) entries.delete(key);
      else bytes += size(entry);
    }
    for (const [key, entry] of entries) {
      if (bytes <= maxCacheBytes && entries.size <= maxEntries) break;
      if (entry.pending) continue;
      entries.delete(key);
      bytes -= size(entry);
    }
  };

  function finish(entry, scan, room, at) {
    commitActivity(entry, scan, room.startedAt);
    entry.repairAt = null;
    if (scan.end === null) {
      if (scan.from === room.startedAt) entry.reconciled = at;
      entry.repairs = 0;
    } else if (scan.partial && !scan.overflow && scan.started >= scan.end + settlementDelay && (entry.repairs ?? 0) < 2) {
      entry.repairs = (entry.repairs ?? 0) + 1;
      entry.repairAt = at + entry.repairs * settlementDelay;
    }
  }

  async function update(entry, {room, accountId, principal}, scan) {
    try {
      const {window} = scan;
      const result = await ocean.operationLogs(accountId, window.from, window.through, signal, scan.next);
      signal.throwIfAborted();
      if (!canRead(principal, accountId, room.awemeId)) {
        entries.delete(activityKey(room, accountId));
        return;
      }
      const offset = scan.rows.length;
      for (const row of result.rows) {
        const size = rowBytes(row);
        if (scan.bytes + size > maxBytes) { scan.overflow = true; break; }
        scan.rows.push(row);
        scan.bytes += size;
      }
      const batch = scan.rows.slice(offset);
      if (!result.next) scan.partial ||= result.partial;
      const next = {...entry};
      if (scan.overflow || !result.next && window.from === scan.from) {
        finish(next, scan, room, now());
      } else {
        if (!result.next) scan.window = activityWindow(scan.from, window.from - 1);
        scan.next = result.next;
        next.status = 'partial';
        next.through = scan.through;
        if (result.retryAfterMs != null) {
          deferActivity(next, now(), result.limited ? 'limited' : 'error', result.retryAfterMs);
        } else next.retry = next.failures = 0;
      }
      scan.counts ??= new Map();
      // 续读游标只在当前进程有效。中途重启须重新核实整个区间。
      const checkpoint = next.scan ? {...next, reconciled: undefined} : next;
      store.save(room, accountId, batch, checkpoint, scan.counts);
      Object.assign(entry, next);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof TypeError || !scan.next && !scan.rows.length) entry.scan = null;
      const status = isOceanReadDenied(error) ? 'denied' : error.statusCode === 429 ? 'limited' : 'error';
      deferActivity(entry, now(), status, error.retryAfterMs);
      if (canRead(principal, accountId, room.awemeId)) {
        store.save(room, accountId, [], {...entry, reconciled: undefined});
      }
    }
  }

  function dispatch() {
    if (signal.aborted || !waiting.size) return;
    const at = now();
    for (const [key, job] of waiting) {
      if (tasks.size >= concurrency) break;
      if (reading.has(job.accountId)) continue;
      waiting.delete(key);
      const {accountId, principal, room, requested, interval} = job;
      if (store.deniedUntil(accountId) > at) continue;
      const entry = entries.get(key);
      if (!entry || at < requested || at - requested >= queueLifetime || !canRead(principal, accountId, room.awemeId)) continue;
      const scan = activityPlan(entry, room, at, interval);
      if (!scan) continue;
      entry.used = entry.last = at;
      entry.scan = scan;
      entry.pending = true;
      reading.add(accountId);
      const task = update(entry, job, scan).catch(() => {
        entry.scan = null;
        deferActivity(entry, now(), 'error');
      }).finally(() => {
        entry.pending = false;
        reading.delete(accountId);
        tasks.delete(task);
        expire(now());
        dispatch();
      });
      tasks.add(task);
    }
  }

  function remember(room, current, principal, at) {
    const {accountId} = current;
    if (!canRead?.(principal, accountId, room.awemeId)) return;
    const key = activityKey(room, accountId);
    let entry = entries.get(key);
    if (!entry) {
      entry = {bytes: 0, rows: [], through: null, status: 'loading', retry: 0, ...store.state(key)};
      entries.set(key, entry);
    }
    entry.used = at;
    const version = current.metricsAt ?? current.detailAt;
    if (room.status !== 'LIVING' || room.conflict || room.mixed || room.overlap || room.adConflict ||
        !Number.isSafeInteger(version) || version < room.startedAt || version > at || at - version >= freshMs ||
        entry.version === version || store.deniedUntil(accountId) > at) return entry;
    const detail = current.detail ? null : details.get(accountId);
    const parsed = current.detail ?? (detail?.at === version ? JSON.parse(detail.detail) : null);
    if (parsed) {
      store.remember(room, accountId, parsed, version);
      entry.version = version;
    }
    return entry;
  }

  function observe(view, principals, accountId) {
    const visible = verifiedAccounts(view);
    if (!visible || signal.aborted || !principals.has(accountId)) return;
    const at = now(), rooms = new Map();
    for (const room of view.rooms) rooms.set(room.roomId, rooms.has(room.roomId) ? null : room);
    for (const room of rooms.values()) {
      if (room?.status !== 'LIVING' || !room.accountIds?.includes(accountId) || !authorizedRoom(room, visible, at)) continue;
      remember(room, visible.get(accountId), principals.get(accountId), at);
    }
  }

  function enqueue(room, current, principal, at, interval) {
    const entry = remember(room, current, principal, at);
    if (!entry) return;
    const {accountId} = current;
    const key = activityKey(room, accountId);
    const prior = waiting.get(key);
    if (interval && prior && !prior.interval && prior.room.endedAt === room.endedAt && at - prior.requested < queueLifetime) return;
    if (!due(entry, room, at, interval)) {
      waiting.delete(key);
      return;
    }
    if (waiting.size < maxEntries || prior) waiting.set(key, {accountId, room, principal, requested: at, interval});
  }

  function archive(room, permitted) {
    const at = now();
    if (signal.aborted) return;
    const accounts = [], records = [];
    const through = cutoff(at, room.endedAt);
    let remaining = maxBytes;
    for (const accountId of room.accountIds) {
      const account = {accountId, status: 'denied', through: null};
      accounts.push(account);
      if (!permitted.has(accountId) || store.deniedUntil(accountId)) continue;
      const key = activityKey(room, accountId);
      const saved = store.state(key);
      const entry = entries.get(key);
      const status = entry?.status ?? saved?.status;
      account.status = status ?? 'unavailable';
      if (!status || status === 'denied' || status === 'loading') continue;
      if (saved?.through == null) {
        if (account.status === 'ok') account.status = 'unavailable';
        continue;
      }
      account.through = Math.min(through, saved.through);
      if (account.status === 'ok' && (failed || saved.overflow || saved.end !== room.endedAt ||
          room.endedAt && account.through < room.endedAt - 1)) account.status = 'partial';
      for (const record of store.read(room, accountId, account.through)) {
        remaining -= Buffer.byteLength(JSON.stringify(record)) + 1;
        if (remaining < 0) { account.status = 'partial'; break; }
        records.push(record);
      }
    }
    records.sort((a, b) => b.at - a.at);
    return {roomId: room.roomId, startedAt: room.startedAt, accounts, records};
  }

  function snapshot(view, roomId, permitted, principal) {
    const at = now();
    const visible = verifiedAccounts(view);
    const [room, duplicate] = view.rooms.filter(item => item.roomId === roomId);
    if (!visible || duplicate || signal.aborted || !authorizedRoom(room, visible, at)) return;
    expire(at);
    if (ocean.operationLogs && cutoff(at, room.endedAt) >= room.startedAt) {
      for (const id of room.accountIds) if (permitted.has(id)) enqueue(room, visible.get(id), principal, at);
      dispatch();
    }
    return archive(room, permitted);
  }

  let checkedAt = 0, resumed = [], cursor = 0;
  function collect(view, principals) {
    const visible = verifiedAccounts(view);
    if (!visible || signal.aborted || !ocean.operationLogs) return;
    const at = now();
    store.expire(at);
    expire(at);
    const refresh = !checkedAt || at - checkedAt >= minute || at < checkedAt;
    if (refresh) {
      resumed = store.unfinished(at, cursor < resumed.length ? resumed[cursor - 1] : undefined);
      cursor = 0;
      checkedAt = at;
    }
    const rooms = new Map();
    for (const room of view.rooms) rooms.set(room.roomId, rooms.has(room.roomId) ? null : room);
    let queued = 0;
    for (let i = 0; i < resumed.length && queued < 4; i++) {
      const room = resumed[cursor++ % resumed.length];
      if (!authorizedRoom(room, visible, at)) continue;
      if (rooms.has(room.roomId) || !room.accountIds.some(id => principals.has(id))) continue;
      rooms.set(room.roomId, room);
      queued++;
    }
    if (refresh && !queued && store.moreUnfinished()) checkedAt = 0;
    const targets = [];
    for (const room of rooms.values()) {
      if (!authorizedRoom(room, visible, at) || cutoff(at, room.endedAt) < room.startedAt) continue;
      for (const id of room.accountIds) {
        if (principals.has(id)) targets.push({room, id});
      }
    }
    const interval = Math.max(archiveInterval, targets.filter(job => !job.room.endedAt).length * 2000);
    for (const {room, id} of targets) {
      if (room.endedAt !== null && waiting.size >= 8) continue;
      enqueue(room, visible.get(id), principals.get(id), at, interval);
    }
    dispatch();
    failed = false;
  }

  const cleanup = setInterval(() => expire(now()), minute).unref();
  return {snapshot, archive, collect, observe, failed() { failed = true; }, close() {
    clearInterval(cleanup);
    waiting.clear();
    entries.clear();
    return Promise.allSettled(tasks);
  }};
}
