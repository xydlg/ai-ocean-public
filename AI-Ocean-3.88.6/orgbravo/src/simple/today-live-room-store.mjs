import {createHash, randomUUID} from 'node:crypto';
import {companies} from '../dashboard/company-accounts.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {transaction, readTransaction} from '../runtime/transaction.mjs';
import {accountKey, counter, maxBindings} from './collector-protocol.mjs';
import {validateTodayLiveSnapshot} from './official-live-rooms.mjs';
import {beijingDay, beijingMidnight} from './today-live-rooms-time.mjs';
import {mergeTodayLiveRoomSource, officialTodayLiveRoomSources, todayLiveRoomCandidate} from './today-live-rooms.mjs';

const maxAccounts = maxBindings * 4;
const maxHintHandles = 128;
const recentActivityMs = 60 * 60_000;
const dayMs = 86_400_000;
const isActive = state => state === 'LIVING' || state === 'PAUSE';
const validScope = scope => companies.includes(scope?.company) &&
  typeof scope.accountId === 'string' && /^[1-9]\d{0,19}$/u.test(scope.accountId);
const identityHashBytes = 16;
const identityHash = handle => createHash('sha256').update(handle).digest().subarray(0, identityHashBytes);

function identityHashes(value) {
  const hashes = new Set();
  const buffer = Buffer.from(value);
  for (let at = 0; at < buffer.length; at += identityHashBytes) {
    hashes.add(buffer.toString('hex', at, at + identityHashBytes));
  }
  return hashes;
}

function officialNames(snapshot, rows) {
  if (!Array.isArray(rows) || rows.length > 4096) return null;
  const anchors = new Set(snapshot.rooms.map(room => room.anchorId));
  const prefix = accountKey(snapshot) + '/ocean-anchor:';
  const names = new Map();
  for (const item of rows) {
    const {company, accountId, anchorId, nickname} = item ?? {};
    if (company !== snapshot.company || accountId !== snapshot.accountId || !anchors.has(anchorId) ||
        typeof nickname !== 'string' || nickname !== nickname.trim() || !/^[^\p{C}]{1,128}$/u.test(nickname)) return null;
    const key = prefix + anchorId;
    if (names.has(key) && names.get(key) !== nickname) names.set(key, null);
    else names.set(key, nickname);
  }
  return names;
}

export function openTodayLiveRoomStore(directory, {maxSources = 65_536, maxBytes = 32 * 1024 * 1024,
  maxSourcesPerAccount = 1024} = {}) {
  if (![maxSources, maxBytes, maxSourcesPerAccount].every(value => counter(value) && value > 0)) {
    throw new RangeError('今日直播场次历史容量须为正整数');
  }
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'today-live-rooms.sqlite3');
  let sql;
  try {
    db.exec(`
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS today_accounts (
        company TEXT NOT NULL, accountId TEXT NOT NULL, changedAt INTEGER NOT NULL,
        authorizedSince INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0,
        observedAt INTEGER, startedAt INTEGER, handles TEXT NOT NULL DEFAULT '[]',
        reportedHandles TEXT NOT NULL DEFAULT '[]', activeRooms TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 0, lastActiveAt INTEGER, digest TEXT, conflicted INTEGER NOT NULL DEFAULT 0,
        incompleteOn INTEGER, identityDirectory BLOB, directoryChangedAt INTEGER NOT NULL DEFAULT 0, identityRevokedAt INTEGER,
        PRIMARY KEY(company,accountId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS today_accounts_by_age ON today_accounts(changedAt);
      CREATE TABLE IF NOT EXISTS today_sources (
        serial INTEGER PRIMARY KEY, company TEXT NOT NULL, accountId TEXT NOT NULL, roomId TEXT NOT NULL,
        observedAt INTEGER NOT NULL, evidenceFrom INTEGER NOT NULL, candidate INTEGER NOT NULL,
        payload TEXT, bytes INTEGER NOT NULL,
        UNIQUE(company,accountId,roomId),
        FOREIGN KEY(company,accountId) REFERENCES today_accounts ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS today_sources_by_account_age ON today_sources(company,accountId,candidate,observedAt);
      CREATE INDEX IF NOT EXISTS today_sources_by_priority ON today_sources(candidate,observedAt,serial);
      CREATE INDEX IF NOT EXISTS today_sources_by_day ON today_sources(observedAt);
      CREATE INDEX IF NOT EXISTS today_sources_by_room ON today_sources(company,roomId,candidate);
      CREATE TABLE IF NOT EXISTS today_size (
        id INTEGER PRIMARY KEY CHECK(id=1), sources INTEGER NOT NULL, bytes INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO today_size VALUES(1,0,0);
      CREATE TABLE IF NOT EXISTS today_service (
        id INTEGER PRIMARY KEY CHECK(id=1), sessionId TEXT, recoveryFloor INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      INSERT OR IGNORE INTO today_service(id) VALUES(1);
      CREATE TRIGGER IF NOT EXISTS today_source_added AFTER INSERT ON today_sources
        BEGIN UPDATE today_size SET sources=sources+1,bytes=bytes+NEW.bytes WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS today_source_replaced AFTER UPDATE OF bytes ON today_sources
        BEGIN UPDATE today_size SET bytes=bytes-OLD.bytes+NEW.bytes WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS today_source_removed AFTER DELETE ON today_sources
        BEGIN UPDATE today_size SET sources=sources-1,bytes=bytes-OLD.bytes WHERE id=1; END;
    `);
    sql = {
      service: db.prepare('SELECT sessionId,recoveryFloor FROM today_service WHERE id=1'),
      startService: db.prepare('UPDATE today_service SET sessionId=?,recoveryFloor=? WHERE id=1'),
      closeService: db.prepare('UPDATE today_service SET sessionId=NULL WHERE id=1 AND sessionId=?'),
      recoverAccounts: db.prepare(`UPDATE today_accounts SET startedAt=NULL, digest=NULL, identityDirectory=NULL,
        directoryChangedAt=0, identityRevokedAt=NULL, incompleteOn=NULL`),
      recoverSources: db.prepare('DELETE FROM today_sources'),
      account: db.prepare('SELECT * FROM today_accounts WHERE company=? AND accountId=?'),
      hint: db.prepare(`SELECT authorizedSince,blocked,observedAt,startedAt,handles,reportedHandles,activeRooms,
        active,lastActiveAt,conflicted,incompleteOn,identityRevokedAt FROM today_accounts WHERE company=? AND accountId=?`),
      accounts: db.prepare('SELECT company,accountId,authorizedSince,blocked FROM today_accounts'),
      companyAccounts: db.prepare('SELECT company,accountId,authorizedSince,blocked FROM today_accounts WHERE company=?'),
      accountCount: db.prepare('SELECT count(*) AS total FROM today_accounts'),
      addAccount: db.prepare('INSERT INTO today_accounts(company,accountId,changedAt) VALUES(?,?,?)'),
      expireBlocked: db.prepare('DELETE FROM today_accounts WHERE blocked=1 AND changedAt < ?'),
      dropInactive: db.prepare(`DELETE FROM today_accounts WHERE rowid IN (
        SELECT rowid FROM today_accounts WHERE changedAt < ? AND authorizedSince < ?
          AND (lastActiveAt IS NULL OR lastActiveAt <= ?) ORDER BY blocked DESC,changedAt,rowid LIMIT 1)`),
      expireSources: db.prepare('DELETE FROM today_sources WHERE observedAt < ?'),
      invalidate: db.prepare(`UPDATE today_accounts SET authorizedSince=max(authorizedSince,?), changedAt=max(changedAt,?),
        blocked=1, observedAt=NULL, startedAt=NULL, active=0, lastActiveAt=NULL, handles='[]', reportedHandles='[]', activeRooms='[]', digest=NULL,
        conflicted=0, incompleteOn=NULL, identityDirectory=NULL, directoryChangedAt=0, identityRevokedAt=NULL
        WHERE company=? AND accountId=?`),
      authorize: db.prepare(`UPDATE today_accounts SET authorizedSince=?, blocked=0, changedAt=max(changedAt,?), reportedHandles='[]'
        WHERE company=? AND accountId=?`),
      touch: db.prepare('UPDATE today_accounts SET changedAt=? WHERE company=? AND accountId=? AND changedAt < ?'),
      coverage: db.prepare(`UPDATE today_accounts SET observedAt=?, startedAt=?, active=?, handles=?, digest=?, conflicted=0,
        lastActiveAt=coalesce(?,lastActiveAt), reportedHandles=?, activeRooms=?
        WHERE company=? AND accountId=?`),
      setIdentityDirectory: db.prepare(`UPDATE today_accounts SET identityDirectory=?, directoryChangedAt=?
        WHERE company=? AND accountId=?`),
      identityRevoked: db.prepare('UPDATE today_accounts SET identityRevokedAt=? WHERE company=? AND accountId=?'),
      conflict: db.prepare(`UPDATE today_accounts SET active=0, lastActiveAt=NULL, handles='[]', reportedHandles='[]', activeRooms='[]', conflicted=1
        WHERE company=? AND accountId=?`),
      clearOldCoverage: db.prepare(`UPDATE today_accounts SET observedAt=NULL, startedAt=NULL, active=0, handles='[]',
        digest=NULL, activeRooms='[]', conflicted=0, identityDirectory=NULL, directoryChangedAt=0
        WHERE company=? AND accountId=? AND startedAt < ?`),
      retryCoverage: db.prepare(`UPDATE today_accounts SET observedAt=NULL, startedAt=NULL, digest=NULL, conflicted=0
        WHERE company=? AND accountId=?`),
      clearOldActivity: db.prepare('UPDATE today_accounts SET lastActiveAt=NULL WHERE company=? AND accountId=? AND lastActiveAt < ?'),
      mixedContinuity: db.prepare(`SELECT 1 FROM today_sources WHERE company=? AND accountId=? AND candidate=1
        AND evidenceFrom < ? AND observedAt >= ? LIMIT 1`),
      clearOldSources: db.prepare('DELETE FROM today_sources WHERE company=? AND accountId=? AND evidenceFrom < ?'),
      clearSources: db.prepare('DELETE FROM today_sources WHERE company=? AND accountId=?'),
      accountSources: db.prepare('SELECT roomId,payload FROM today_sources WHERE company=? AND accountId=?'),
      deleteAccountSource: db.prepare('DELETE FROM today_sources WHERE company=? AND accountId=? AND roomId=?'),
      source: db.prepare('SELECT candidate,observedAt,evidenceFrom,payload FROM today_sources WHERE company=? AND accountId=? AND roomId=?'),
      sources: db.prepare(`SELECT payload FROM today_sources WHERE company=? AND accountId=? AND payload IS NOT NULL
        AND observedAt BETWEEN ? AND ? AND evidenceFrom >= ? ORDER BY roomId`),
      writeSource: db.prepare(`INSERT INTO today_sources(company,accountId,roomId,observedAt,evidenceFrom,candidate,payload,bytes)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(company,accountId,roomId) DO UPDATE SET
        observedAt=excluded.observedAt,evidenceFrom=excluded.evidenceFrom,candidate=excluded.candidate,
        payload=excluded.payload,bytes=excluded.bytes`),
      quarantine: db.prepare(`UPDATE today_sources SET payload=NULL, bytes=64
        WHERE company=? AND accountId=? AND observedAt=? AND payload IS NOT NULL`),
      markIncomplete: db.prepare(`UPDATE today_accounts SET incompleteOn=? WHERE company=? AND accountId=?
        AND (incompleteOn IS NULL OR incompleteOn < ?)`),
      countInAccount: db.prepare('SELECT count(*) AS total FROM today_sources WHERE company=? AND accountId=?'),
      oldestInAccount: db.prepare(`SELECT company,roomId FROM today_sources AS src WHERE company=? AND accountId=? ORDER BY
        EXISTS (SELECT 1 FROM today_sources WHERE company=src.company AND roomId=src.roomId AND candidate=1),
        observedAt,serial LIMIT ?`),
      size: db.prepare('SELECT sources,bytes FROM today_size WHERE id=1'),
      oldLookback: db.prepare(`SELECT company,roomId FROM today_sources AS src WHERE src.candidate=0 AND NOT EXISTS
        (SELECT 1 FROM today_sources WHERE company=src.company AND roomId=src.roomId AND candidate=1)
        ORDER BY candidate,observedAt,serial LIMIT 128`),
      oldest: db.prepare('SELECT company,roomId FROM today_sources ORDER BY candidate,observedAt,serial LIMIT 128'),
      roomSources: db.prepare('SELECT accountId,bytes,candidate FROM today_sources WHERE company=? AND roomId=?'),
      deleteRoom: db.prepare('DELETE FROM today_sources WHERE company=? AND roomId=?'),
    };
  } catch (error) {
    db.close();
    throw error;
  }
  let sessionId, recoveryFloor = sql.service.get().recoveryFloor;

  function startSession(now) {
    if (!counter(now)) throw new RangeError('今日场次采集会话起点无效');
    if (sessionId) throw new Error('今日场次采集会话已启动');
    const nextSession = randomUUID();
    const result = transaction(db, () => {
      const prior = sql.service.get();
      const recovered = prior.sessionId !== null;
      const since = recovered ? Math.max(now, prior.recoveryFloor) : prior.recoveryFloor;
      if (recovered) {
        // A crash may leave a newly observed revocation uncommitted. Keep scheduling
        // hints, but all previous room evidence and coverage need new verification.
        sql.recoverSources.run();
        sql.recoverAccounts.run();
      }
      sql.startService.run(nextSession, since);
      return {recovered, recoveryFloor: since};
    });
    sessionId = nextSession;
    recoveryFloor = result.recoveryFloor;
    return result;
  }

  function endSession({clean = true} = {}) {
    if (!sessionId) return false;
    const ending = sessionId;
    sessionId = undefined;
    return clean && transaction(db, () => sql.closeService.run(ending).changes === 1);
  }

  function expire(midnight) {
    sql.expireBlocked.run(midnight - dayMs);
    sql.expireSources.run(midnight);
  }

  function dropRoom({company, roomId}, midnight) {
    const rows = sql.roomSources.all(company, roomId);
    // A lookback row can contradict a current sighting from another advertiser.
    // Evict the group together so a remaining row cannot outlive that proof.
    if (rows.some(row => row.candidate)) {
      for (const {accountId} of rows) sql.markIncomplete.run(midnight, company, accountId, midnight);
    }
    sql.deleteRoom.run(company, roomId);
    return rows;
  }

  function trim(company, accountId, midnight) {
    const excess = sql.countInAccount.get(company, accountId).total - maxSourcesPerAccount;
    if (excess > 0) for (const room of sql.oldestInAccount.all(company, accountId, excess)) dropRoom(room, midnight);
    let {sources, bytes} = sql.size.get();
    while (sources > maxSources || bytes > maxBytes) {
      const lookback = sql.oldLookback.all();
      for (const room of lookback.length ? lookback : sql.oldest.all()) {
        for (const row of dropRoom(room, midnight)) {
          sources--;
          bytes -= row.bytes;
        }
        if (sources <= maxSources && bytes <= maxBytes) return;
      }
    }
  }

  function account(scope, now) {
    const {company, accountId} = scope;
    const prior = sql.account.get(company, accountId);
    if (prior) return prior;
    if (sql.accountCount.get().total >= maxAccounts) {
      const midnight = beijingMidnight(beijingDay(now));
      if (!sql.dropInactive.run(midnight, midnight, now - recentActivityMs).changes) {
        throw new Error('今日直播场次历史账户超出容量');
      }
    }
    sql.addAccount.run(company, accountId, now);
    return sql.account.get(company, accountId);
  }

  function invalidateAccount({company, accountId, blocked}, now) {
    if (blocked) return;
    sql.clearSources.run(company, accountId);
    sql.invalidate.run(now + 1, now, company, accountId);
  }

  function invalidate(scope, now) {
    if (!validScope(scope) || !counter(now)) return;
    transaction(db, () => {
      expire(beijingMidnight(beijingDay(now)));
      invalidateAccount(account(scope, now), now);
    });
  }

  function invalidateWhere(company, predicate, now) {
    transaction(db, () => {
      expire(beijingMidnight(beijingDay(now)));
      for (const row of sql.companyAccounts.all(company)) {
        if (predicate(row.accountId)) invalidateAccount(row, now);
      }
    });
  }

  function reconcile({now, owners, knownAccess, authoritativeCompanies = companies}) {
    const authoritative = new Set(authoritativeCompanies);
    transaction(db, () => {
      expire(beijingMidnight(beijingDay(now)));
      for (const row of sql.accounts.all()) {
        const {company, accountId, authorizedSince, blocked} = row;
        const scope = {company, accountId};
        const owner = owners.get(accountId);
        if (owner === null || (authoritative.has(company) && owner !== company)) {
          invalidateAccount(row, now);
          continue;
        }
        if (owner !== company || (knownAccess && !knownAccess(scope))) continue;
        let floor = blocked ? Math.max(authorizedSince, now) : authorizedSince;
        if (knownAccess && floor < now && !knownAccess(scope, floor) && knownAccess(scope, now)) {
          // The directory callback proves continuity from an exact restoration time.
          // Keep any receipts that started after it while removing older facts.
          let low = floor + 1, high = now;
          while (low < high) {
            const middle = low + Math.floor((high - low) / 2);
            if (knownAccess(scope, middle)) high = middle;
            else low = middle + 1;
          }
          floor = low;
        }
        if (!blocked && floor === authorizedSince) continue;
        sql.authorize.run(floor, now, company, accountId);
        sql.clearOldCoverage.run(company, accountId, floor);
        sql.clearOldActivity.run(company, accountId, floor);
        if (sql.mixedContinuity.get(company, accountId, floor, floor)) sql.retryCoverage.run(company, accountId);
        sql.clearOldSources.run(company, accountId, floor);
      }
    });
  }

  function reconcileIdentityDirectory(receipt, handles, observedAt) {
    const prior = receipt.identityDirectory === null ? null : Buffer.from(receipt.identityDirectory);
    const current = Buffer.concat([...handles].sort().map(identityHash));
    if (prior?.equals(current)) return;
    const {company, accountId} = receipt;
    // An earlier request can still finish after a later directory change. It
    // cannot reintroduce an identity before or after that identity is regranted.
    sql.setIdentityDirectory.run(current, observedAt, company, accountId);
    const available = identityHashes(current);
    const narrowed = prior && [...identityHashes(prior)].some(hash => !available.has(hash));
    if (prior && !narrowed) return;
    const unknown = [];
    let removed = false;
    for (const {roomId, payload} of sql.accountSources.all(company, accountId)) {
      const handle = payload === null ? null : JSON.parse(payload).handle;
      if (handle === null) unknown.push(roomId);
      else if (!handles.has(handle)) {
        sql.deleteAccountSource.run(company, accountId, roomId);
        removed = true;
      }
    }
    if (narrowed || removed || !handles.size) {
      for (const id of unknown) sql.deleteAccountSource.run(company, accountId, id);
      if (narrowed || removed || unknown.length) sql.identityRevoked.run(observedAt, company, accountId);
    }
  }

  function save(value, {startedAt, now, coverage = true}) {
    const snapshot = validateTodayLiveSnapshot(value?.snapshot);
    if (snapshot?.status !== 'ok' || !counter(startedAt) || !counter(now) ||
        snapshot.observedAt < startedAt || snapshot.observedAt > now) return false;
    const midnight = beijingMidnight(beijingDay(now));
    if (startedAt < Math.max(midnight, recoveryFloor)) return false;
    const names = officialNames(snapshot, value.names ?? []);
    const rows = names && officialTodayLiveRoomSources(snapshot, names);
    if (!rows) return false;
    const {company, accountId, observedAt} = snapshot;
    const digest = coverage ? createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') : null;
    return transaction(db, () => {
      expire(midnight);
      const receipt = account(snapshot, now);
      if (receipt.blocked || startedAt < receipt.authorizedSince) return false;
      const coveredAt = receipt.startedAt === null ? null : receipt.observedAt;
      if (coveredAt === observedAt && (receipt.conflicted || (coverage && receipt.digest !== digest))) {
        if (!receipt.conflicted) {
          sql.conflict.run(company, accountId);
          sql.quarantine.run(company, accountId, observedAt);
          sql.markIncomplete.run(midnight, company, accountId, midnight);
        }
        return false;
      }
      const sameReceipt = coverage && coveredAt === observedAt;
      if (!sameReceipt && startedAt < receipt.directoryChangedAt) return false;
      sql.touch.run(now, company, accountId, now);
      const handles = new Set(snapshot.identities.map(identity => identity.handle));
      const replaceCoverage = coverage && (coveredAt === null || coveredAt <= observedAt);
      if (replaceCoverage) {
        reconcileIdentityDirectory(receipt, handles, observedAt);
        const reported = new Set([...rows.map(room => room.handle), ...JSON.parse(receipt.reportedHandles)]);
        const reportedHandles = [...reported].filter(handle => handles.has(handle)).slice(0, maxHintHandles);
        const hintHandles = [...new Set([...reportedHandles, ...handles])].slice(0, maxHintHandles);
        const activeRooms = rows.filter(room => isActive(room.state)).slice(0, maxHintHandles)
          .map(({roomId, anchorId, handle}) => ({roomId, anchorId, handle}));
        const active = activeRooms.length > 0;
        sql.coverage.run(observedAt, startedAt, Number(active), JSON.stringify(hintHandles), digest,
          active ? observedAt : null, JSON.stringify(reportedHandles), JSON.stringify(activeRooms), company, accountId);
      }
      // The binding channel adds room evidence. Only a complete Today receipt
      // changes the current directory or proves that a handle was removed.
      const directory = replaceCoverage || receipt.identityDirectory === null ? null : identityHashes(receipt.identityDirectory);
      const permitted = directory && new Set([...handles].filter(handle => directory.has(identityHash(handle).toString('hex'))));
      for (const row of rows) {
        if (permitted && (row.handle === null ? permitted.size !== handles.size : !permitted.has(row.handle))) continue;
        const prior = sql.source.get(company, accountId, row.roomId);
        const evidence = prior?.observedAt >= midnight ? prior : null;
        if (evidence?.payload === null) continue;
        const merged = mergeTodayLiveRoomSource(evidence ? JSON.parse(evidence.payload) : undefined, row);
        const payload = merged && JSON.stringify(merged);
        const candidate = Number(merged ? todayLiveRoomCandidate(merged, midnight) :
          evidence.candidate || todayLiveRoomCandidate(row, midnight));
        if (!merged && candidate) sql.markIncomplete.run(midnight, company, accountId, midnight);
        sql.writeSource.run(company, accountId, row.roomId, Math.max(observedAt, evidence?.observedAt ?? 0),
          Math.min(startedAt, evidence?.evidenceFrom ?? startedAt), candidate, payload,
          64 + (payload ? Buffer.byteLength(payload) : 0));
      }
      trim(company, accountId, midnight);
      return true;
    });
  }

  function hint(row, midnight, now) {
    const retained = !row.blocked && !row.conflicted && row.observedAt !== null && row.observedAt <= now;
    const current = retained && row.startedAt !== null && row.startedAt >= Math.max(midnight, recoveryFloor);
    const lastActiveAt = row.lastActiveAt !== null && row.lastActiveAt <= now ? row.lastActiveAt : null;
    const active = retained && Boolean(row.active) && lastActiveAt > now - recentActivityMs;
    const since = Math.max(row.authorizedSince, recoveryFloor);
    return {observedAt: current ? row.observedAt : null, authorizedSince: since <= now ? since : null,
      handles: retained ? JSON.parse(row.handles) : [], reportedHandles: retained ? JSON.parse(row.reportedHandles) : [],
      active, activeRooms: active ? JSON.parse(row.activeRooms) : [],
      startedAt: current ? row.startedAt : null, lastObservedAt: retained ? row.observedAt : null,
      lastStartedAt: retained ? row.startedAt : null, lastActiveAt, blocked: Boolean(row.blocked),
      incomplete: row.incompleteOn === midnight, identityRevokedAt: row.identityRevokedAt};
  }

  function readHint(scope, now) {
    if (!validScope(scope)) return null;
    const row = sql.hint.get(scope.company, scope.accountId);
    return row ? hint(row, beijingMidnight(beijingDay(now)), now) : null;
  }

  function read(scope, now) {
    if (!validScope(scope)) return null;
    const midnight = beijingMidnight(beijingDay(now));
    const {company, accountId} = scope;
    return readTransaction(db, () => {
      const row = sql.hint.get(company, accountId);
      if (!row) return null;
      return {...hint(row, midnight, now), sources: row.blocked ? [] :
        sql.sources.all(company, accountId, midnight, now, Math.max(row.authorizedSince, recoveryFloor))
          .map(({payload}) => JSON.parse(payload))};
    });
  }

  function prune(now) {
    transaction(db, () => expire(beijingMidnight(beijingDay(now))));
    db.exec('PRAGMA incremental_vacuum(64)');
  }

  return {save, read, readHint, reconcile, invalidate, invalidateWhere, prune, startSession, endSession,
    close: () => db.close()};
}
