import {createHash} from 'node:crypto';
import {validReportId} from '../observation/api-daily.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {count, recent} from './center-reports.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isAccountList, maxAccounts, maxCollectionAccounts} from './server-config.mjs';
import {validArchiveMeasurement} from './cost-basis.mjs';
import {validOrderDelay} from './center-order-delay.mjs';

const limit = 512;
const orderTtlMs = 10 * 60_000;
const storedBinding = Symbol.for('orgbravo.orderBinding');
const basisFields = ['firstAt', 'through', 'spendFen', 'orderCount', 'unmatchedSpendFen'];
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const unavailable = () => Object.assign(new Error('场次复盘暂不可用'), {status: 503});

function dayStart(day, today) {
  const start = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? beijingMidnight(day) : NaN;
  if (!count(start) || start < today - 29 * dayMs || start > today || beijingDay(start) !== day) {
    throw Object.assign(new Error('复盘日期须在最近三十个北京时间自然日内'), {status: 400});
  }
  return start;
}

function directory(full, at) {
  const health = full?.health;
  if (full?.company !== 'orgbravo' || full.version !== '2.0' || full.demo || !recent(full.asOf, at, freshMs) ||
      health?.directoryReady !== true || health.collectorError ||
      !recent(health.directoryAt, at, freshMs) || health.directoryAt > full.asOf ||
      !Array.isArray(full.accounts) || full.accounts.length > maxCollectionAccounts || !Array.isArray(full.rooms) ||
      full.rooms.length > 65_536) return null;
  const n = full.accounts.length;
  const coverage = health.directory;
  if (coverage?.accounts !== n || !count(coverage.awemes) || coverage.awemes > n ||
      !count(coverage.rooms) || coverage.rooms > coverage.awemes) return null;
  const accounts = new Map();
  for (const account of full.accounts) {
    if (!isAccountId(account?.accountId) || accounts.has(account.accountId) || !Array.isArray(account.awemes) ||
        account.awemes.length > 1200) return null;
    const names = new Map();
    for (const row of account.awemes) {
      if (!handle(row?.awemeId) || row.valid === false || names.has(row.awemeId)) return null;
      names.set(row.awemeId, row.name);
    }
    accounts.set(account.accountId, names);
  }
  return accounts;
}

function link(map, key, value) {
  map.set(key, map.has(key) && map.get(key) !== value ? null : value);
}

function marker(room, ids, binding) {
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/u.test(binding)) return null;
  return digest(['td-session-archive-v1', room.roomId, room.awemeId, room.anchorId,
    room.startedAt, room.endedAt, ids, binding]);
}

function evidence(key, row) {
  return digest([key, row.observedAt, row.ordersAt, row.sessionSpendFen, row.orderCount]);
}

function complete(room, accounts, at, asOf) {
  const {startedAt, endedAt, observedAt, ordersAt, accountIds, spendByAccount, costBasis} = room;
  if (room.status !== 'END' || room.partial !== false || room.demo || room.conflict || room.mixed ||
      room.incomplete || room.reportRegressed || room.company !== undefined && room.company !== 'orgbravo' ||
      !validReportId(room.anchorId) || !handle(room.awemeId) || !count(startedAt) || !startedAt ||
      !count(endedAt) || startedAt >= endedAt || endedAt > observedAt || endedAt > ordersAt ||
      !recent(observedAt, at, freshMs) || observedAt > asOf || !recent(ordersAt, at, orderTtlMs) || ordersAt > asOf ||
      !isAccountList(accountIds) || !accountIds.length || !Array.isArray(spendByAccount) ||
      accountIds.length !== spendByAccount.length || !count(room.sessionSpendFen) || !count(room.orderCount) ||
      !hasFields(costBasis, basisFields, []) || costBasis.firstAt !== endedAt || costBasis.through !== endedAt ||
      costBasis.spendFen !== room.sessionSpendFen || costBasis.orderCount !== room.orderCount ||
      costBasis.unmatchedSpendFen !== 0) return false;
  const missing = new Set(accountIds);
  let sum = 0, latest = 0;
  for (const part of spendByAccount) {
    if (!hasFields(part, ['accountId', 'fen', 'at'], []) || !missing.delete(part.accountId) ||
        !accounts.get(part.accountId)?.has(room.awemeId) || !count(part.fen) ||
        !recent(part.at, at, freshMs) || part.at < endedAt || part.at > observedAt) return false;
    latest = Math.max(latest, part.at);
    sum += part.fen;
  }
  return latest === observedAt && sum === room.sessionSpendFen;
}

function inspect(full, at, orderBinding) {
  const accounts = directory(full, at);
  if (!accounts) return null;
  const completeScope = full.health.directory.awemes === accounts.size;
  const partial = !completeScope && orderBinding.partialScope?.(full, at);
  if (!completeScope && !partial) return null;
  const independent = room => completeScope || partial.independent(room);
  const rooms = new Map(), anchors = new Map(), handles = new Map();
  const sampled = new Set();
  const gaps = new Map();
  // 中心已按抖音号和订单姓名排除关联户失效的场次，无关户的场次过期不影响本场。
  for (const room of full.health.ordersEnabled === true ? full.rooms : []) {
    if (!validReportId(room?.roomId)) continue;
    link(anchors, room.awemeId, room.anchorId);
    link(handles, room.anchorId, room.awemeId);
    if (rooms.has(room.roomId) || !complete(room, accounts, at, full.asOf) || !independent(room) ||
        orderBinding.authorized?.(room, accounts) === false) {
      if (rooms.has(room.roomId)) gaps.delete(room.roomId);
      else if (coverageGap(room, at, full.asOf)) gaps.set(room.roomId, room);
      rooms.set(room.roomId, null);
      continue;
    }
    const ids = [...room.accountIds].sort();
    for (const id of ids) sampled.add(id);
    if (sampled.size > full.health.directory.rooms) return null;
    const binding = orderBinding(room);
    const key = Object.hasOwn(room, storedBinding) && room[storedBinding] !== binding ? null : marker(room, ids, binding);
    rooms.set(room.roomId, key && {room, ids, key});
  }
  const consistent = row => (!anchors.has(row.awemeId) || anchors.get(row.awemeId) === row.anchorId) &&
    (!handles.has(row.anchorId) || handles.get(row.anchorId) === row.awemeId);
  return {accounts, rooms, gaps, consistent, completeScope, independent, recheck: partial?.recheck};
}

function advances(room, previous) {
  return room.observedAt >= previous.observedAt && room.ordersAt >= previous.ordersAt &&
    (room.sessionSpendFen === previous.sessionSpendFen || room.observedAt > previous.observedAt) &&
    (room.orderCount === previous.orderCount || room.ordersAt > previous.ordersAt);
}

function archiveAccounts(row, context, allowed, orderBinding, requested) {
  if (!validReportId(row.roomId) || !validReportId(row.anchorId) || !handle(row.awemeId) ||
      row.accountIds.length > 35 * maxAccounts + 1 || !context.consistent(row)) return null;
  let ids;
  try { ids = JSON.parse(row.accountIds); } catch { return null; }
  if (!isAccountList(ids) || !ids.length || JSON.stringify(ids.sort()) !== row.accountIds ||
      !ids.every(id => allowed.has(id) && context.accounts.has(id))) return null;
  if (orderBinding.verified?.(row) === false || evidence(row.marker, row) !== row.seal) return null;
  const current = context.rooms.get(row.roomId);
  const names = new Set(ids.map(id => context.accounts.get(id).get(row.awemeId)));
  const name = current ? current.room.name : names.size === 1 ? [...names][0] : null;
  const room = {...row, accountIds: ids, name};
  if (requested) context.recheck?.(room, allowed);
  if (!ids.every(id => context.accounts.get(id).has(row.awemeId)) || !context.independent(room) ||
      orderBinding.authorized?.(room, context.accounts) === false) return null;
  return marker(row, ids, orderBinding(room)) === row.marker ? ids : null;
}

function visible(row, context, allowed, today, orderBinding, requested) {
  const current = context.rooms.get(row.roomId);
  if (current !== undefined || row.endedAt > today || row.endedAt === today && !orderBinding.repaired?.(row)) {
    if (current?.key !== row.marker || !advances(current.room, row) ||
        current.room.sessionSpendFen !== row.sessionSpendFen || current.room.orderCount !== row.orderCount) return null;
  }
  return archiveAccounts(row, context, allowed, orderBinding, requested);
}

function coverageGap(room, at, asOf) {
  return room.status === 'END' && room.partial === true && !room.demo &&
    (room.company === undefined || room.company === 'orgbravo') && room.orderScope === 'anchorRoom' &&
    room.spendScope === 'selectedAccounts' && ['incomplete', 'unknown'].includes(room.spendCoverage) &&
    isAccountList(room.accountIds) && room.accountIds.length && recent(room.observedAt, at, freshMs) &&
    room.observedAt <= asOf && (room.ordersAt == null || recent(room.ordersAt, at, orderTtlMs) && room.ordersAt <= asOf);
}

function decodeMeasurement(row, marker, seal, orderCount) {
  if (!row || row.seal !== seal || row.digest !== digest([marker, seal, row.payload])) return;
  let data;
  try { data = JSON.parse(row.payload); } catch { return; }
  if (!data?.spendCoverage || Object.hasOwn(data, 'orderCount')) return;
  const {gap, ...scope} = data;
  if (gap !== undefined && (scope.spendCoverage === 'confirmed' || !hasFields(gap, ['observedAt', 'ordersAt'], []) ||
      !count(gap.observedAt) || !count(gap.ordersAt))) return;
  if (validArchiveMeasurement({...scope, orderCount}, ['orderCount'])) return {scope, gap};
}

export function createArchiveMeasurementReader(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const active = table.get('td_session_measurement') && db.prepare('SELECT * FROM td_session_measurement WHERE marker=?');
  const retained = table.get('td_knowledge_measurement') && db.prepare(`SELECT m.* FROM td_knowledge_measurement m
    JOIN td_knowledge_rooms k ON k.marker=m.marker AND k.seal=m.seal AND k.archived=1
    WHERE m.marker=? AND NOT EXISTS(SELECT 1 FROM td_session_archive a WHERE a.roomId=k.roomId)`);
  return (marker, seal, orderCount) => {
    const row = active?.get(marker) ?? retained?.get(marker);
    return decodeMeasurement(row, marker, seal, orderCount)?.scope ??
      {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'unknown'};
  };
}
export function createSessionArchive({db, now, orderBinding}) {
  if (typeof orderBinding !== 'function') throw unavailable();
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_session_archive (
      marker TEXT PRIMARY KEY, roomId TEXT NOT NULL, awemeId TEXT NOT NULL, anchorId TEXT NOT NULL,
      accountIds TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER NOT NULL,
      observedAt INTEGER NOT NULL, ordersAt INTEGER NOT NULL, sessionSpendFen INTEGER NOT NULL,
      orderCount INTEGER NOT NULL, seal TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1))
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS td_session_archive_active ON td_session_archive(roomId) WHERE active=1;
    CREATE INDEX IF NOT EXISTS td_session_archive_aweme ON td_session_archive(awemeId,endedAt) WHERE active=1;
    CREATE INDEX IF NOT EXISTS td_session_archive_anchor ON td_session_archive(anchorId,endedAt) WHERE active=1;
    CREATE INDEX IF NOT EXISTS td_session_archive_end ON td_session_archive(endedAt DESC,roomId);
    CREATE TABLE IF NOT EXISTS td_session_measurement (
      marker TEXT PRIMARY KEY REFERENCES td_session_archive(marker) ON DELETE CASCADE,
      seal TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
  `);
  const savedMeasurement = db.prepare('SELECT * FROM td_session_measurement WHERE marker=?');
  const discardMeasurement = db.prepare('DELETE FROM td_session_measurement WHERE marker=?');
  const storeMeasurement = db.prepare(`INSERT INTO td_session_measurement VALUES(?,?,?,?)
    ON CONFLICT(marker) DO UPDATE SET seal=excluded.seal,payload=excluded.payload,digest=excluded.digest`);
  const measurement = createArchiveMeasurementReader(db);

  function measurementChange(room, key, seal, prior) {
    const saved = prior && savedMeasurement.get(key);
    const last = saved && decodeMeasurement(saved, key, prior.seal, prior.orderCount);
    const cursor = last?.gap ?? prior;
    const older = cursor && (room.observedAt < cursor.observedAt || room.ordersAt != null && room.ordersAt < cursor.ordersAt);
    if (room.partial && older) return;
    const gap = room.partial ? {observedAt: room.observedAt, ordersAt: room.ordersAt ?? cursor.ordersAt} :
      older && last?.gap;
    const spendCoverage = older && gap ? last.scope.spendCoverage : room.spendCoverage;
    if (!gap && (room.orderScope !== 'anchorRoom' || room.spendScope !== 'selectedAccounts' ||
        !['confirmed', 'incomplete', 'unknown'].includes(spendCoverage))) return saved && {key};
    const data = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage};
    const delay = room.partial ? last?.scope.orderDelay : room.orderDelay;
    if (validOrderDelay(delay, room.partial ? prior.orderCount : room.orderCount, true)) data.orderDelay = delay;
    if (gap) data.gap = gap;
    const payload = JSON.stringify(data);
    if (last && saved.seal === seal && saved.payload === payload) return;
    return {key, seal, payload};
  }

  function applyMeasurement({key, seal, payload}) {
    if (payload) storeMeasurement.run(key, seal, payload, digest([key, seal, payload]));
    else discardMeasurement.run(key);
  }
  const previous = db.prepare(`SELECT marker,active,observedAt,ordersAt,sessionSpendFen,orderCount,seal
    FROM td_session_archive WHERE marker=? OR (active=1 AND roomId=?)`);
  const deactivate = db.prepare('UPDATE td_session_archive SET active=0 WHERE active=1 AND roomId=? AND marker<>?');
  const save = db.prepare(`INSERT INTO td_session_archive VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)
    ON CONFLICT(marker) DO UPDATE SET observedAt=excluded.observedAt,ordersAt=excluded.ordersAt,
      sessionSpendFen=excluded.sessionSpendFen,orderCount=excluded.orderCount,seal=excluded.seal,active=1`);
  const purge = db.prepare('DELETE FROM td_session_archive WHERE endedAt<?');
  const scan = db.prepare(`SELECT * FROM td_session_archive WHERE active=1 AND endedAt>=? AND endedAt<?
    AND startedAt>0 AND startedAt<endedAt AND observedAt BETWEEN endedAt AND ? AND ordersAt BETWEEN endedAt AND ?
    AND sessionSpendFen BETWEEN 0 AND 9007199254740991 AND orderCount BETWEEN 0 AND 9007199254740991
    ORDER BY endedAt DESC,roomId`);
  let cleanedThrough;

  function record(full) {
    const at = now();
    if (!count(at) || at > 8_640_000_000_000_000) return;
    const context = inspect(full, at, orderBinding);
    if (!context) return;
    commit(context, at);
  }

  function commit(context, at) {
    const cutoff = beijingMidnight(beijingDay(at)) - 29 * dayMs;
    const changes = [];
    const measurements = [];
    for (const room of context.gaps?.values() ?? []) {
      if (!context.consistent(room) || room.endedAt < cutoff) continue;
      const row = previous.get('', room.roomId);
      if (!row || row.seal !== evidence(row.marker, row)) continue;
      const binding = orderBinding(room);
      if (Object.hasOwn(room, storedBinding) && room[storedBinding] !== binding ||
          marker(room, room.accountIds.toSorted(), binding) !== row.marker) continue;
      const change = measurementChange(room, row.marker, row.seal, row);
      if (change) measurements.push(change);
    }
    for (const candidate of context.rooms.values()) {
      if (!candidate || !context.consistent(candidate.room) || candidate.room.endedAt < cutoff) continue;
      const {room, key} = candidate;
      const prior = previous.all(key, room.roomId);
      const seal = evidence(key, room);
      const recorded = prior.some(row => row.active && row.marker === key && row.seal === seal);
      if (!recorded) {
        if (prior.some(row => row.marker === key ? !advances(room, row) :
          room.observedAt <= row.observedAt || room.ordersAt <= row.ordersAt)) continue;
        if (orderBinding.canArchive?.(room) === false) continue;
        changes.push({...candidate, seal});
      }
      const change = measurementChange(room, key, seal, prior.find(row => row.marker === key));
      if (change) measurements.push(change);
    }
    if (!measurements.length && !changes.length && cleanedThrough === cutoff) return;
    transaction(db, () => {
      if (cleanedThrough !== cutoff) purge.run(cutoff);
      for (const {room, ids, key, seal} of changes) {
        deactivate.run(room.roomId, key);
        save.run(key, room.roomId, room.awemeId, room.anchorId, JSON.stringify(ids), room.startedAt, room.endedAt,
          room.observedAt, room.ordersAt, room.sessionSpendFen, room.orderCount, seal);
        orderBinding.accept?.(room, seal);
      }
      for (const change of measurements) applyMeasurement(change);
    });
    cleanedThrough = cutoff;
  }

  function repair(room, accounts, previousSeal) {
    const at = now(), today = beijingMidnight(beijingDay(at));
    if (!validReportId(room.roomId) || !complete(room, accounts, at, at) ||
        orderBinding.authorized?.(room, accounts) === false ||
        room.endedAt > today || room.endedAt < today - 29 * dayMs) throw unavailable();
    const ids = [...room.accountIds].sort();
    const key = marker(room, ids, orderBinding(room));
    if (!key) throw unavailable();
    const prior = previousSeal && previous.get(key, room.roomId);
    if (prior?.active && prior.marker === key && prior.seal === previousSeal &&
        evidence(key, prior) === previousSeal && advances(room, prior) &&
        prior.sessionSpendFen === room.sessionSpendFen && prior.orderCount === room.orderCount) {
      const change = measurementChange(room, key, previousSeal, prior);
      if (change) applyMeasurement(change);
      return prior;
    }
    const rooms = new Map([[room.roomId, {room, ids, key}]]);
    commit({rooms, consistent: () => true}, at);
    const row = previous.get(key, room.roomId);
    if (row?.marker !== key || !row.active || row.seal !== evidence(key, room)) throw unavailable();
    return row;
  }

  function* restore() {
    const at = now(), today = beijingMidnight(beijingDay(at));
    for (const row of scan.iterate(today - 29 * dayMs, today + dayMs, at, at)) {
      if (evidence(row.marker, row) !== row.seal || !validReportId(row.roomId) ||
          !validReportId(row.anchorId) || !handle(row.awemeId)) continue;
      let ids;
      try { ids = JSON.parse(row.accountIds); } catch { continue; }
      if (!isAccountList(ids) || !ids.length || JSON.stringify(ids.sort()) !== row.accountIds) continue;
      yield {...row, accountIds: ids, ...measurement(row.marker, row.seal, row.orderCount)};
    }
  }

  function restorable(room) {
    const row = previous.get('', room.roomId);
    return row?.marker === room.marker && row.seal === room.seal && evidence(row.marker, row) === row.seal &&
      marker(room, room.accountIds, orderBinding(room)) === room.marker;
  }

  function* verified(full, allowedIds, labels, start, end, today, asOf) {
    if (full?.health?.ordersEnabled !== true || !isAccountList(allowedIds)) throw unavailable();
    const context = inspect(full, asOf, orderBinding);
    if (!context) throw unavailable();
    const allowed = new Set(allowedIds);
    const through = orderBinding.repaired ? asOf : full.asOf;
    for (const row of scan.iterate(start, end, through, through)) {
      if ((row.observedAt > full.asOf || row.ordersAt > full.asOf) && !orderBinding.repaired(row)) continue;
      const accountIds = visible(row, context, allowed, today, orderBinding, true);
      if (!accountIds) continue;
      const {roomId, awemeId, startedAt, endedAt, observedAt, ordersAt, sessionSpendFen, orderCount} = row;
      const anchorName = orderBinding.label ? orderBinding.label({...row, accountIds}) :
        labels && Object.hasOwn(labels, awemeId) ? labels[awemeId] : null;
      if (anchorName !== null && (typeof anchorName !== 'string' || !anchorName || anchorName.length > 120 ||
          anchorName.trim() !== anchorName || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(anchorName))) throw unavailable();
      yield {anchorId: row.anchorId, seal: row.seal, key: row.marker, item: {roomId, awemeId, anchorName, accountIds,
        startedAt, endedAt, observedAt, ordersAt, sessionSpendFen, orderCount}};
    }
  }

  function read({day, full, allowedIds, labels, identify, measurements}) {
    const asOf = now();
    if (!count(asOf) || asOf > 8_640_000_000_000_000) throw unavailable();
    const today = beijingMidnight(beijingDay(asOf));
    const start = dayStart(day, today);
    const rows = [];
    for (const {item, anchorId, key, seal} of verified(full, allowedIds, labels, start, start + dayMs, today, asOf)) {
      if (rows.length === limit) return {day, asOf, truncated: true, rows};
      if (measurements) Object.assign(item, measurement(key, seal, item.orderCount));
      identify?.({...item, anchorId});
      rows.push(item);
    }
    return {day, asOf, truncated: false, rows};
  }

  function previousSettlements(full, allowed) {
    const result = new Map();
    if (!full?.health?.ordersEnabled || !orderBinding.matchesSubset) return result;
    const at = now(), today = beijingMidnight(beijingDay(at));
    const context = inspect(full, at, orderBinding);
    if (!context) return result;
    const candidates = new Map(full.rooms.filter(room => room.status === 'END' && room.dataIssue === 'closedMismatch' &&
      room.partial && room.orderCount === null && room.endedAt > today).map(room => [room.roomId, room]));
    for (const row of scan.iterate(today, today + dayMs, full.asOf, full.asOf)) {
      const room = candidates.get(row.roomId);
      if (!room || context.rooms.get(row.roomId) !== null) continue;
      const accountIds = archiveAccounts(row, context, allowed, orderBinding, false);
      if (!accountIds || !orderBinding.matchesSubset({...row, accountIds}, room)) continue;
      const {sessionSpendFen, orderCount, observedAt, ordersAt} = row;
      result.set(row.roomId, {accountCount: accountIds.length, sessionSpendFen, orderCount, observedAt, ordersAt});
      if (result.size === limit) break;
    }
    return result;
  }

  function confirmations(full, allowedIds) {
    const asOf = now();
    const today = beijingMidnight(beijingDay(asOf));
    const result = new Map();
    let lastDay, count = 0, truncated = false;
    for (const {anchorId, seal, key, item} of verified(full, allowedIds, null, today - 29 * dayMs, today + dayMs, today, asOf)) {
      const day = beijingDay(item.endedAt);
      if (lastDay !== day) count = 0;
      lastDay = day;
      if (++count > limit) {
        truncated = true;
        continue;
      }
      result.set(item.roomId, {anchorId, seal, marker: key});
    }
    function approved(row) {
      const current = result.get(row.roomId);
      if (!current || current.seal !== row.seal || current.anchorId !== row.anchorId) return false;
      return current.marker === marker(row, row.accountIds, orderBinding(row)) && evidence(current.marker, row) === row.seal;
    }
    return {approved, truncated};
  }

  orderBinding.attachArchive?.({repair, restore, restorable, confirmations,
    withdraw: id => deactivate.run(id, '')});
  return {record, read, previousSettlements};
}

export {inspect as inspectArchive, visible as visibleArchive};
