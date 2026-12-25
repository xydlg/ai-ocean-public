import {transaction} from '../runtime/transaction.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {OceanGrantUnavailableError, oceanPaths} from './ocean-data.mjs';
import {isCollectionAccountList} from './server-config.mjs';

export const freshMs = 5 * 60_000;
export const dayMs = 86_400_000;
export const flags = {cost: 1, awemes: 2, rooms: 4, detail: 8, watch: 16, verifiedDetail: 32};
export const staleSelection = () => Object.assign(new Error('选户或广告户授权已变化，请重新读取'), {status: 409});
export const detailPaths = Object.freeze([oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents,
  oceanPaths.tools, oceanPaths.audience, oceanPaths.report]);

function initialData() {
  return JSON.stringify({cost: {}, awemes: {rows: []}, rooms: {rows: []}, detail: {}});
}

// 漏报或重启可能移除在播行。只保留同户同场的比较依据。
export function liveAdPeaks({data, selectedAt}, at) {
  const since = Math.max(at - dayMs, selectedAt == null ? data.awemes.scopeChangedAt ?? 0 : 0);
  const peaks = new Map();
  for (const prior of data.liveAdPeaks ?? []) {
    if (prior.at >= since && prior.selectedAt === selectedAt) peaks.set(prior.roomId, prior);
  }
  return peaks;
}

export function adPeakFor(peaks, room) {
  const peak = peaks.get(room.roomId);
  return peak && peak.anchorId === room.anchorId && peak.awemeId === room.awemeId &&
    peak.startedAt === room.startedAt ? peak : undefined;
}

function readDetailAmounts(peaks, saved) {
  if (!peaks || !saved || peaks.day !== saved.day || !Number.isSafeInteger(peaks.at) ||
      !Number.isSafeInteger(saved.at) || saved.at > peaks.at || beijingDay(saved.at) !== saved.day ||
      beijingDay(peaks.at) !== peaks.day) throw new Error('广告明细峰值与账户记录不一致');
  const amounts = JSON.parse(saved.amounts);
  if (!amounts || typeof amounts !== 'object' || Array.isArray(amounts)) throw new Error('广告明细峰值无效');
  return amounts;
}

export function restoreInlineDetailPeaks(db) {
  return transaction(db, () => {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (!exists.get('td_center_account')) return 0;
    const split = exists.get('td_center_detail_peaks');
    const missing = db.prepare(`SELECT 1 FROM td_center_account a WHERE
      ${split ? 'NOT EXISTS (SELECT 1 FROM td_center_detail_peaks p WHERE p.accountId=a.accountId) AND' : ''}
      json_type(a.data,'$.detailPeaks')='object'
      AND json_type(a.data,'$.detailPeaks.amounts') IS NULL LIMIT 1`);
    if (missing.get()) throw new Error('广告明细峰值缺失，无法回退');
    if (!split) return 0;
    const rows = db.prepare('SELECT accountId FROM td_center_detail_peaks').all();
    const read = db.prepare(`SELECT a.data,p.* FROM td_center_detail_peaks p
      LEFT JOIN td_center_account a USING(accountId) WHERE p.accountId=?`);
    const write = db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?');
    for (const {accountId} of rows) {
      const saved = read.get(accountId);
      const data = JSON.parse(saved.data);
      const amounts = readDetailAmounts(data?.detailPeaks, saved);
      if (Object.hasOwn(data.detailPeaks, 'amounts') || Object.values(amounts).some(n => !Number.isSafeInteger(n) || n <= 0)) {
        throw new Error('广告明细峰值冲突，无法回退');
      }
      data.detailPeaks.amounts = amounts;
      if (write.run(JSON.stringify(data), accountId).changes !== 1) throw new Error('广告明细峰值回写失败');
    }
    db.exec('DROP TABLE td_center_detail_peaks');
    return rows.length;
  });
}

const maximum = (prior, current) => prior == null || current > prior ? current : prior;

function storedData(account, mask) {
  const {data} = account, {rooms} = data;
  if (!(mask & flags.rooms) || !Number.isSafeInteger(rooms.at) || rooms.failures || rooms.limited) return data;
  const peaks = liveAdPeaks(account, rooms.at);
  for (const room of rooms.rows) {
    const {roomId, anchorId, awemeId, startedAt, observedAt, status} = room;
    if (!anchorId || !startedAt || observedAt !== rooms.at || !['LIVING', 'PAUSE'].includes(status) ||
        room.paidConflict || room.reportRegressed ||
        room.reportedPaid == null && room.reportedSpendFen == null) continue;
    const prior = adPeakFor(peaks, room);
    const paid = maximum(prior?.paid, room.reportPeakPaid ?? room.reportedPaid);
    const fen = maximum(prior?.fen, room.adPeakFen ?? room.reportPeakFen ?? room.reportedSpendFen);
    if (prior && paid === prior.paid && fen === prior.fen &&
        (paid !== room.reportedPaid || fen !== room.reportedSpendFen)) continue;
    peaks.delete(roomId);
    if (paid > 0 || fen > 0) peaks.set(roomId, {roomId, anchorId, awemeId, startedAt, at: observedAt, paid, fen,
      selectedAt: account.selectedAt});
  }
  return {...data, liveAdPeaks: peaks.size ? [...peaks.values()].slice(-4096) : undefined};
}

function readAccountData(raw) {
  const data = JSON.parse(raw);
  if (!data?.rooms) return data;
  for (const rows of [data.rooms.rows, data.rooms.midnight]) {
    for (const room of rows ?? []) {
      if (room.reportPeakFen == null && room.adPeakFen == null) continue;
      const peak = Math.max(room.reportPeakFen ?? 0, room.adPeakFen ?? 0);
      if (!Number.isSafeInteger(peak) || peak < 0) continue;
      if (room.reportedSpendFen == null) {
        room.lastReportedSpendFen = Math.max(room.lastReportedSpendFen ?? 0, peak);
      } else if (Number.isSafeInteger(room.reportedSpendFen) && room.reportedSpendFen >= 0 && room.reportedSpendFen < peak) {
        room.rawReportedSpendFen = room.reportedSpendFen;
        room.reportedSpendFen = peak;
      }
      delete room.reportPeakFen;
      delete room.adPeakFen;
      delete room.reportDipSince;
    }
  }
  return data;
}

function freezeRows(rows) {
  if (rows === null || typeof rows !== 'object') return rows;
  for (const value of Object.values(rows)) {
    if (value !== null && typeof value === 'object') freezeRows(value);
  }
  return Object.freeze(rows);
}

function stampReader(db, local) {
  let external;
  return (...params) => {
    if (db.isTransaction !== false) return null;
    try {
      external ??= db.prepare('PRAGMA main.data_version');
      const stamp = local.get(...params);
      const remote = external.get().data_version;
      if (!Number.isSafeInteger(stamp?.version) || !Number.isSafeInteger(remote)) return null;
      stamp.remote = remote;
      return stamp;
    } catch {
      external = undefined;
      return null;
    }
  };
}

function detailStamp(db) {
  // REPLACE 和相同时间的回写也必须淘汰旧值。删除后再插入不能重用上次的版本号。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_detail_stamp (
    version INTEGER PRIMARY KEY AUTOINCREMENT, accountId TEXT NOT NULL UNIQUE
  ) STRICT`);
  for (const op of ['INSERT', 'DELETE', 'UPDATE']) {
    const forget = op === 'INSERT' ? '' : 'DELETE FROM td_detail_stamp WHERE accountId=old.accountId;';
    const renew = op === 'DELETE' ? '' : `DELETE FROM td_detail_stamp WHERE accountId=new.accountId;
      INSERT INTO td_detail_stamp(accountId) VALUES(new.accountId);`;
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS td_center_detail_stamp_${op} AFTER ${op} ON main.td_center_detail
      BEGIN ${forget} ${renew} END`);
  }
  return stampReader(db, db.prepare(`SELECT coalesce(s.version,0) AS version FROM td_center_detail d
    LEFT JOIN temp.td_detail_stamp s ON s.accountId=d.accountId WHERE d.accountId=?`));
}

const recentUpdates = 128;

function accountStamp(db) {
  // data_version 只反映其他连接的提交。连接内用随事务回滚的临时版本，避免其他业务写入淘汰账户快照。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_center_stamp (version INTEGER PRIMARY KEY, changed TEXT) STRICT;
    INSERT INTO td_center_stamp SELECT 0,NULL WHERE NOT EXISTS (SELECT 1 FROM td_center_stamp)`);
  for (const table of ['td_center_account', 'td_center_watch']) {
    for (const op of ['INSERT', 'DELETE', 'UPDATE']) {
      const changed = table === 'td_center_account' && op === 'UPDATE'
        ? 'CASE WHEN old.accountId = new.accountId THEN new.accountId END' : 'NULL';
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${table}_stamp_${op} AFTER ${op} ON main.${table}
        BEGIN
          INSERT INTO td_center_stamp(changed) VALUES(${changed});
          DELETE FROM td_center_stamp WHERE version=last_insert_rowid()-${recentUpdates};
        END`);
    }
  }
  return stampReader(db, db.prepare('SELECT version,changed FROM temp.td_center_stamp ORDER BY version DESC LIMIT 1'));
}

export function createCenterStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_center_directory (
      id INTEGER PRIMARY KEY CHECK (id = 1), verifiedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS td_center_throttle (
      id INTEGER PRIMARY KEY CHECK (id = 1), checkedAt INTEGER NOT NULL, retryAt INTEGER NOT NULL,
      failures INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS td_center_read_throttle (
      kind TEXT PRIMARY KEY CHECK (kind IN ('cost','awemes','rooms','detail')),
      checkedAt INTEGER NOT NULL, retryAt INTEGER NOT NULL, failures INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_center_detail_throttle (
      path TEXT PRIMARY KEY CHECK (path IN ('${detailPaths.join("','")}')),
      checkedAt INTEGER NOT NULL, retryAt INTEGER NOT NULL, failures INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_center_account (
      accountId TEXT PRIMARY KEY, name TEXT, addedAt INTEGER NOT NULL, data TEXT NOT NULL,
      pending INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS td_center_detail (
      accountId TEXT PRIMARY KEY REFERENCES td_center_account ON DELETE CASCADE,
      at INTEGER NOT NULL, detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS td_center_detail_peaks (
      accountId TEXT PRIMARY KEY REFERENCES td_center_account ON DELETE CASCADE,
      day TEXT NOT NULL, at INTEGER NOT NULL, amounts TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_center_watch (
      device TEXT NOT NULL, accountId TEXT NOT NULL REFERENCES td_center_account ON DELETE CASCADE,
      PRIMARY KEY(device, accountId)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_center_watch_by_account ON td_center_watch(accountId);
    CREATE TABLE IF NOT EXISTS td_center_point (
      accountId TEXT NOT NULL REFERENCES td_center_account ON DELETE CASCADE, scope TEXT NOT NULL,
      day TEXT NOT NULL, at INTEGER NOT NULL, lastAt INTEGER NOT NULL, fen INTEGER NOT NULL,
      peak INTEGER NOT NULL, gaps INTEGER NOT NULL, PRIMARY KEY(accountId, scope, day, at)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_center_point_by_day ON td_center_point(day);
    CREATE TABLE IF NOT EXISTS dd_detached_ad_peaks (
      accountId TEXT NOT NULL, roomId TEXT NOT NULL, at INTEGER NOT NULL, peak TEXT NOT NULL,
      PRIMARY KEY(accountId, roomId)
    ) STRICT, WITHOUT ROWID;
  `);
  const verified = db.prepare('SELECT verifiedAt FROM td_center_directory WHERE id=1');
  const throttle = db.prepare('SELECT checkedAt,retryAt,failures FROM td_center_throttle WHERE id=1');
  const defer = db.prepare('INSERT OR REPLACE INTO td_center_throttle VALUES(1,?,?,?)');
  const limits = db.prepare('SELECT kind,checkedAt,retryAt,failures FROM td_center_read_throttle');
  const deferRead = db.prepare('INSERT OR REPLACE INTO td_center_read_throttle VALUES(?,?,?,?)');
  const recoverRooms = db.prepare(`DELETE FROM td_center_read_throttle WHERE kind='rooms'
    AND checkedAt=? AND retryAt=? AND failures=? AND retryAt<=?`);
  const detailLimits = db.prepare('SELECT path,checkedAt,retryAt,failures FROM td_center_detail_throttle');
  const deferDetail = db.prepare('INSERT OR REPLACE INTO td_center_detail_throttle VALUES(?,?,?,?)');
  const recoverDetail = db.prepare('DELETE FROM td_center_detail_throttle WHERE path=? AND retryAt<=?');
  const stamp = db.prepare('INSERT OR REPLACE INTO td_center_directory VALUES(1, ?)');
  const upsert = db.prepare(`INSERT INTO td_center_account(accountId,name,addedAt,data) VALUES(?,?,?,?)
    ON CONFLICT(accountId) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name`);
  const ids = db.prepare('SELECT accountId FROM td_center_account');
  const exists = db.prepare('SELECT 1 FROM td_center_account WHERE accountId=?');
  const currentData = db.prepare('SELECT data FROM td_center_account WHERE accountId=?');
  const remove = db.prepare('DELETE FROM td_center_account WHERE accountId=?');
  // 撤户清除实时数据，仅暂存选户的同场比较依据。重新授权后仍须重新核对选户和场次。
  const detachPeaks = db.prepare(`INSERT OR REPLACE INTO dd_detached_ad_peaks
    SELECT accountId,p.value->>'roomId',p.value->>'at',p.value
    FROM td_center_account, json_each(data,'$.liveAdPeaks') p
    WHERE accountId=? AND p.value->>'selectedAt' IS NOT NULL`);
  const expirePeaks = db.prepare('DELETE FROM dd_detached_ad_peaks WHERE at<?');
  const restorePeaks = db.prepare(`UPDATE td_center_account SET data=json_set(data,'$.liveAdPeaks',json(peaks))
    FROM (SELECT accountId AS id,json_group_array(json(peak) ORDER BY at,roomId) AS peaks
      FROM dd_detached_ad_peaks GROUP BY accountId)
    WHERE accountId=id`);
  const clearPeaks = db.prepare(`DELETE FROM dd_detached_ad_peaks WHERE EXISTS
    (SELECT 1 FROM td_center_account a WHERE a.accountId=dd_detached_ad_peaks.accountId)`);
  const clearPoints = db.prepare('DELETE FROM td_center_point WHERE accountId=?');
  const clearWatch = db.prepare('DELETE FROM td_center_watch WHERE accountId=?');
  const expire = db.prepare('DELETE FROM td_center_point WHERE day < ?');
  const listSql = `SELECT accountId,name,addedAt,data,pending,revision,
    EXISTS(SELECT 1 FROM td_center_watch w WHERE w.accountId=a.accountId) AS watched
    FROM td_center_account a`;
  const list = db.prepare(listSql + ' ORDER BY accountId');
  const readonly = db.prepare(listSql + ' ORDER BY accountId');
  const byId = db.prepare(listSql + ' WHERE a.accountId=?');
  readonly.setReturnArrays?.(true);
  byId.setReturnArrays?.(true);
  const fetchDetail = db.prepare('SELECT detail FROM td_center_detail WHERE accountId=?');
  const writeDetail = db.prepare('INSERT OR REPLACE INTO td_center_detail(accountId,at,detail) VALUES(?,?,?)');
  const deleteDetail = db.prepare('DELETE FROM td_center_detail WHERE accountId=?');
  const fetchAmounts = db.prepare('SELECT day,at,amounts FROM td_center_detail_peaks WHERE accountId=?');
  const writeAmounts = db.prepare(`INSERT INTO td_center_detail_peaks VALUES(?,?,?,?)
    ON CONFLICT(accountId) DO UPDATE SET day=excluded.day,at=excluded.at,amounts=excluded.amounts
    WHERE excluded.at>=at`);
  const deleteAmounts = db.prepare('DELETE FROM td_center_detail_peaks WHERE accountId=?');
  const expireDetails = db.prepare('DELETE FROM td_center_detail WHERE at<=? OR at>?');
  const saveSql = `UPDATE td_center_account SET data=?,
    pending=CASE WHEN revision=? THEN pending & ~? ELSE pending END WHERE accountId=?`;
  const save = db.prepare(saveSql);
  let saveSelected;
  const enqueue = db.prepare(`UPDATE td_center_account SET pending=pending | ?, revision=revision+1
    WHERE accountId=?`);
  const enqueueRefresh = db.prepare(`UPDATE td_center_account SET pending=pending | ?, revision=revision+1
    WHERE accountId=? AND (addedAt<>? OR revision<>? OR (pending & ?)=0) RETURNING addedAt,revision`);
  const supersededDetail = db.prepare(`SELECT 1 FROM td_center_account
    WHERE accountId=? AND revision<>? AND pending & ?`);
  const watches = db.prepare('SELECT accountId FROM td_center_watch WHERE device=? ORDER BY accountId');
  const allWatches = db.prepare('SELECT device,accountId FROM td_center_watch');
  const unwatch = db.prepare('DELETE FROM td_center_watch WHERE device=? AND accountId=?');
  const clearPendingWatch = db.prepare(`UPDATE td_center_account SET pending=pending & ~?
    WHERE accountId=? AND pending & ? AND NOT EXISTS(SELECT 1 FROM td_center_watch WHERE accountId=?)`);
  const watch = db.prepare('INSERT INTO td_center_watch(device,accountId) VALUES(?,?)');
  const last = db.prepare(`SELECT at,lastAt,fen,peak,gaps FROM td_center_point
    WHERE accountId=? AND scope=? AND day=? AND at<=? ORDER BY at DESC LIMIT 1`);
  const first = db.prepare(`SELECT at,lastAt,fen,peak,gaps FROM td_center_point
    WHERE accountId=? AND scope=? AND day=? AND at>=? AND at<=? ORDER BY at LIMIT 1`);
  const insert = db.prepare('INSERT INTO td_center_point VALUES(?,?,?,?,?,?,?,?)');
  const extend = db.prepare(`UPDATE td_center_point SET lastAt=?
    WHERE accountId=? AND scope=? AND day=? AND at=?`);

  function writeAccount(account, mask, body) {
    const {accountId, revision, addedAt, selectedAt} = account;
    if (selectedAt == null) return save.run(body, revision, mask, accountId);
    saveSelected ??= db.prepare(saveSql + ` AND addedAt=? AND coalesce(
      (SELECT changedAt FROM td_selection_account WHERE accountId=td_center_account.accountId),0)=?`);
    const result = saveSelected.run(body, revision, mask, accountId, addedAt, selectedAt);
    if (!result.changes) throw staleSelection();
    return result;
  }

  function saveAccount(account, mask) {
    const data = storedData(account, mask);
    const peaks = data.detailPeaks;
    const reset = peaks === undefined && Object.hasOwn(data, 'detailPeaks');
    if (!reset && !peaks?.amounts) return writeAccount(account, mask, JSON.stringify(data));
    const body = JSON.stringify({...data, detailPeaks: peaks && {day: peaks.day, at: peaks.at}});
    const persist = () => {
      const result = writeAccount(account, mask, body);
      if (!result.changes) return result;
      if (reset) deleteAmounts.run(account.accountId);
      else if (!writeAmounts.run(account.accountId, peaks.day, peaks.at, JSON.stringify(peaks.amounts)).changes) {
        throw staleSelection();
      }
      return result;
    };
    return transaction(db, persist);
  }

  function revoke(accountId) {
    detachPeaks.run(accountId);
    clearWatch.run(accountId);
    clearPoints.run(accountId);
    deleteDetail.run(accountId);
    deleteAmounts.run(accountId);
    remove.run(accountId);
  }

  function directory(rows, at, expected) {
    const accountIds = rows.map(row => row?.accountId);
    if (expected !== undefined && (!(expected instanceof Set) || !expected.size ||
        accountIds.length !== expected.size || !isCollectionAccountList(accountIds) ||
        rows.some(row => !expected.has(row.accountId) || row.company != null && row.company !== 'orgalpha'))) {
      throw new OceanGrantUnavailableError('企业甲采集目录未完整核实');
    }
    const current = new Set(accountIds);
    transaction(db, () => {
      for (const {accountId} of ids.all()) if (!current.has(accountId)) revoke(accountId);
      for (const {accountId, name} of rows) upsert.run(accountId, name, at, initialData());
      expirePeaks.run(at - dayMs);
      if (restorePeaks.run().changes) clearPeaks.run();
      stamp.run(at);
      expire.run(beijingDay(at - 2 * dayMs));
      expireDetails.run(at - freshMs, at);
    });
  }

  function accounts() {
    return list.all().map(row => ({...row, data: readAccountData(row.data)}));
  }

  const version = accountStamp(db);
  const updates = db.prepare('SELECT changed FROM temp.td_center_stamp WHERE version>?');
  const external = db.prepare('PRAGMA main.data_version');
  const matches = (a, b) => !!a && !!b && a.version === b.version && a.remote === b.remote;
  let snapshot;

  const detailVersion = detailStamp(db);
  const details = new Map();
  const maxBytes = 8 * 1024 * 1024;
  let detailBytes = 0, nextSweep = 0;
  function forgetDetail(id) {
    const prior = details.get(id);
    if (!prior) return;
    detailBytes -= prior.bytes;
    details.delete(id);
  }

  function readDetail(id, copy) {
    const stamp = detailVersion(id);
    const prior = details.get(id);
    if (matches(stamp, prior)) return copy ? copy(prior.value) : prior.value;
    if (!db.isTransaction) forgetDetail(id);
    const raw = fetchDetail.get(id)?.detail;
    if (raw == null) return null;
    const fresh = () => copy ? JSON.parse(raw) : freezeRows(JSON.parse(raw));
    const bytes = Buffer.byteLength(raw);
    if (!stamp || bytes > maxBytes) return fresh();
    if (details.size >= 64 || detailBytes + bytes > maxBytes) {
      const now = performance.now();
      if (now < nextSweep) return fresh();
      nextSweep = now + 1000;
      for (const [key, entry] of details) if (!matches(entry, detailVersion(key))) forgetDetail(key);
      if (details.size >= 64 || detailBytes + bytes > maxBytes) return fresh();
    }
    const value = freezeRows(JSON.parse(raw));
    if (matches(stamp, detailVersion(id))) {
      details.set(id, {...stamp, value, bytes});
      detailBytes += bytes;
    }
    return copy ? copy(value) : value;
  }
  function changedAccounts(stamp, previous) {
    if (!stamp.changed || !previous || stamp.remote !== previous.stamp.remote) return null;
    const delta = stamp.version - previous.stamp.version;
    if (delta === 1) return previous.data.has(stamp.changed) ? [stamp.changed] : null;
    if (delta < 1 || delta > recentUpdates || delta * 2 > previous.rows.length) return null;
    const changes = updates.all(previous.stamp.version);
    if (changes.length !== delta || changes.some(row => !row.changed || !previous.data.has(row.changed))) return null;
    return new Set(changes.map(row => row.changed));
  }

  function snapshotAccounts() {
    const stamp = version();
    if (!stamp) return freezeRows(accounts());
    if (matches(stamp, snapshot?.stamp)) return snapshot.rows;
    const previous = snapshot;
    snapshot = undefined;
    const changed = changedAccounts(stamp, previous);
    const data = changed ? previous.data : new Map();
    let bytes = changed ? previous.bytes : 0;
    function load(row, index) {
      const [accountId, name, addedAt, raw, pending, revision, watched] = Array.isArray(row) ? row :
        [row.accountId, row.name, row.addedAt, row.data, row.pending, row.revision, row.watched];
      const prior = previous?.data.get(accountId);
      const same = prior?.raw === raw;
      const parsed = same ? prior.parsed : freezeRows(readAccountData(raw));
      const size = same ? prior.size : Buffer.byteLength(raw);
      bytes += changed ? size - prior.size : size;
      data.set(accountId, {raw, parsed, index, size});
      return Object.freeze({accountId, name, addedAt, data: parsed, pending, revision, watched});
    }
    const rows = changed ? previous.rows.slice() : readonly.all().map(load);
    if (changed) for (const id of changed) {
      const row = byId.get(id);
      if (!row) return freezeRows(accounts());
      const index = data.get(id).index;
      rows[index] = load(row, index);
    }
    if (!matches(stamp, version())) return freezeRows(accounts());
    snapshot = {stamp, rows: Object.freeze(rows), data, bytes};
    return rows;
  }

  function atomicSnapshot(work) {
    if (db.isTransaction) return transaction(db, () => work(freezeRows(accounts())));
    const rows = snapshotAccounts();
    return transaction(db, () => {
      // 拿到写锁后复核，防止其他连接在取快照与提交订单之间换场。
      const valid = rows === snapshot?.rows && snapshot.stamp.remote === external.get().data_version;
      return work(valid ? rows : freezeRows(accounts()));
    });
  }

  function removeSubscription(device, id) {
    unwatch.run(device, id);
    clearPendingWatch.run(flags.watch, id, flags.watch, id);
  }

  function pruneSubscriptions(grants) {
    transaction(db, () => {
      for (const {device, accountId} of allWatches.all()) {
        if (!grants.get(device)?.has(accountId)) removeSubscription(device, accountId);
      }
    });
  }

  function subscriptions(device, allowed) {
    return watches.all(device).map(row => row.accountId).filter(id => allowed.has(id));
  }

  function replace(device, selected) {
    const current = new Set(watches.all(device).map(row => row.accountId));
    for (const id of current) if (!selected.has(id)) removeSubscription(device, id);
    for (const id of selected) if (!current.has(id)) watch.run(device, id);
  }

  function point(id, scope, day, at, fen, edition) {
    const prior = last.get(id, scope, day, at);
    if (prior?.lastAt >= at) return fen;
    const peak = Math.max(prior?.peak ?? 0, fen);
    const gap = prior && (at - prior.lastAt > freshMs || edition && !edition.continuous);
    if (prior?.fen === peak && !gap) {
      extend.run(at, id, scope, day, prior.at);
    } else {
      insert.run(id, scope, day, at, at, peak, peak, (prior?.gaps ?? 0) + (gap ? 1 : 0));
    }
    return peak;
  }

  function window(id, scope, day, from, to) {
    const previous = last.get(id, scope, day, from);
    const opening = previous?.lastAt >= from ? previous : first.get(id, scope, day, from, to);
    const closing = last.get(id, scope, day, to);
    return {previous, opening, closing};
  }

  return {
    atomic: work => transaction(db, work),
    atomicSnapshot,
    cacheStats: () => ({accountCacheEntries: snapshot?.rows.length ?? 0, accountCacheBytes: snapshot?.bytes ?? 0,
      detailCacheEntries: details.size, detailCacheBytes: detailBytes}),
    verifiedAt: () => verified.get()?.verifiedAt ?? null,
    throttle: () => throttle.get() ?? {},
    defer: ({checkedAt, retryAt, failures}) => defer.run(checkedAt, retryAt, failures),
    readLimits: () => Object.fromEntries(limits.all().map(({kind, ...limit}) => [kind, limit])),
    deferRead: (kind, {checkedAt, retryAt, failures}) => deferRead.run(kind, checkedAt, retryAt, failures),
    recoverRooms: ({checkedAt, retryAt, failures}, before) => recoverRooms.run(checkedAt, retryAt, failures, before).changes,
    detailLimits: () => new Map(detailLimits.all().map(({path, ...limit}) => [path, limit])),
    deferDetail: (path, {checkedAt, retryAt, failures}) => deferDetail.run(path, checkedAt, retryAt, failures),
    recoverDetail: (path, before) => recoverDetail.run(path, before),
    data: id => readAccountData(currentData.get(id)?.data ?? null),
    exists: id => !!exists.get(id),
    directory, revoke: id => transaction(db, () => revoke(id)),
    accounts, snapshotAccounts, subscriptions, replace, pruneSubscriptions, point, window,
    request: (id, mask) => enqueue.run(mask, id).changes > 0,
    queueRefresh: (id, mask, prior) => enqueueRefresh.get(mask, id, prior?.addedAt ?? -1, prior?.revision ?? -1, mask),
    supersededDetail: ({accountId, revision}) => !!supersededDetail.get(accountId, revision, flags.verifiedDetail),
    detail: id => JSON.parse(fetchDetail.get(id)?.detail ?? null),
    detailAmounts: (id, peaks) => readDetailAmounts(peaks, fetchAmounts.get(id)),
    snapshotDetail: id => readDetail(id), publicDetail: readDetail, detailVersion,
    setDetail: (id, at, body) => writeDetail.run(id, at, body),
    clearDetail(id) {
      forgetDetail(id);
      return deleteDetail.run(id);
    },
    save: saveAccount,
  };
}
