import {validReportId} from '../observation/api-daily.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {count, recent, reportIdentities} from './center-reports.mjs';
import {createSpendCoverage} from './center-coverage.mjs';
import {validOrderDelay} from './center-order-delay.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {hasAwemes, missingLinks, roomQuery, unrelatedDirectory} from './center-rooms.mjs';
import {isAccountList} from './server-config.mjs';
import {reject} from './roster-store.mjs';

const midnight = at => beijingMidnight(beijingDay(at));
const cutoff = at => midnight(at) - 29 * dayMs;
const maturityDelay = 15 * 60_000;
const pending = '等待核实下播时间、分户消耗和实单';
const checked = '下播消耗与订单已核实';
const busy = '正在复查原场次的分户消耗和订单';
const auth = '原场次的抖音号或广告户授权待核实';
const changed = '主播或关联户发生变化，请核对本场绑定';
const conflict = '同一主播的场次时间重叠，暂停核算';
const orderIssue = '原时间窗口的订单回执不完整，等待重试';
const spendIssue = '分户下播消耗缺失或回执不一致';
const expired = '采集范围已变化，等待目录重新核实';
const failed = '本次补查未取得完整回执，等待重试';
const delayed = '直播场次读取受限，补查等待重试';
const exposed = ['roomId', 'awemeId', 'startedAt', 'endedAt', 'status', 'message', 'attempts', 'nextAt',
  'observedAt', 'ordersAt', 'sessionSpendFen', 'orderCount'];
const withheld = {sessionSpendFen: null, orderCount: null, ordersAt: null};
const view = row => ({...Object.fromEntries(exposed.map(key => [key, row[key]])), accountIds: row.accountIds,
  ...(row.status !== 'verified' && withheld)});
const same = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
const needsBinding = row => row.stamp?.startsWith('review:') === true;
const rebound = (row, assignment) => assignment?.roomId === row.roomId &&
  assignment.version > Number(row.stamp.slice('review:'.length)) && same(assignment.accountIds, row.accountIds);
const unpack = row => row && ({...row, accountIds: JSON.parse(row.accountIds)});
const within = (row, at) => (row.endedAt ?? row.observedAt) >= cutoff(at) && row.observedAt <= at;
const overlap = (a, b) => a.roomId !== b.roomId && (a.startedAt ?? 0) < (b.endedAt ?? Infinity) &&
  (b.startedAt ?? 0) < (a.endedAt ?? Infinity);
const interruption = message => Object.assign(new Error(message), {reason: message});

function matchesSelection(requested, row) {
  if (!requested) return true;
  const ids = requested.get(row.awemeId);
  return ids?.size === row.accountIds.length && row.accountIds.every(id => ids.has(id));
}

const sameClosure = (a, b) => a.roomId === b.roomId && a.awemeId === b.awemeId && a.anchorId === b.anchorId &&
  a.startedAt === b.startedAt && a.endedAt === b.endedAt;
const agreesWith = (known, room) => ['roomId', 'awemeId', 'anchorId', 'startedAt', 'endedAt']
  .every(key => known[key] === null || known[key] === room[key]);

// 旧库空回执可能已清掉本户在播记录。未结场可由其他原户的下播确认，已结场只采纳本户原场订正。
export function createPendingClosure(db, binding) {
  const lookup = db.prepare(`SELECT *, (SELECT peakFen FROM td_settlement_report AS p
    WHERE p.roomId=td_settlement.roomId AND p.accountId=?) AS peakFen
    FROM td_settlement WHERE roomId=? AND requestedAt IS NULL AND EXISTS
    (SELECT 1 FROM td_settlement_report AS r WHERE r.roomId=td_settlement.roomId
      AND (r.accountId=? OR td_settlement.status='pending' AND td_settlement.seal IS NULL))`);
  return (account, room, at) => {
    const row = unpack(lookup.get(account.accountId, room.roomId, account.accountId));
    if (row && account.selectedAt <= row.observedAt && row.observedAt <= at && sameClosure(row, room) &&
        row.stamp && row.stamp === binding(row) && matchesSelection(account.requestedAccountsByAweme, row) &&
        row.accountIds.includes(account.accountId)) return row;
  };
}

function restoreSelectedAccounts(db, binding) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_selection_audit'").get()) return;
  const selected = db.prepare(`SELECT current FROM td_selection_audit WHERE awemeId=? AND (at<? OR at=? AND previous IS NULL)
    ORDER BY version DESC LIMIT 1`);
  const restore = db.prepare('UPDATE td_settlement SET accountIds=? WHERE roomId=?');
  const pending = db.prepare(`SELECT * FROM td_settlement WHERE status='pending' AND seal IS NULL AND
    requestedAt IS NULL AND endedAt IS NOT NULL AND EXISTS
    (SELECT 1 FROM td_settlement_report AS r WHERE r.roomId=td_settlement.roomId)`);
  for (const item of pending.all()) {
    const row = unpack(item);
    const record = JSON.parse(selected.get(row.awemeId, row.observedAt, row.observedAt)?.current ?? 'null');
    if (!record?.enabled || record.awemeId !== row.awemeId || !isAccountList(record.accountIds)) continue;
    const ids = record.accountIds.sort();
    if (ids.length > row.accountIds.length && row.accountIds.every(id => ids.includes(id)) &&
        row.stamp && row.stamp === binding(row) && row.stamp === binding({...row, accountIds: ids})) {
      restore.run(JSON.stringify(ids), row.roomId);
    }
  }
}

function accountScope(accounts, row, assignment, at, resolve) {
  if (!matchesSelection(accounts[0]?.requestedAccountsByAweme, row)) throw interruption(expired);
  const verified = new Map();
  const explicit = assignment?.source === 'admin';
  const expected = explicit ? assignment.accountIds : row.accountIds;
  for (const account of accounts) {
    const {accountId, data} = account;
    if (account.selectedAwemes && row.accountIds.includes(accountId) && !account.selectedAwemes.has(row.awemeId)) {
      throw interruption(auth);
    }
    if (!hasAwemes(data, at) || account.requestedAwemes && data.awemes.limited) {
      if (account.requestedAwemes?.size === 0) continue;
      if (!unrelatedDirectory(account, row, assignment, at, resolve)) throw interruption(auth);
      continue;
    }
    const handles = new Map(reportIdentities(account).map(item => [item.awemeId, item.name]));
    verified.set(accountId, handles);
  }
  if (missingLinks(assignment, verified).length || !row.accountIds.every(id =>
    expected.includes(id) && verified.get(id)?.has(row.awemeId))) throw interruption(auth);
  return verified;
}

function reportDay(row, directory) {
  if (row.endedAt !== null) return beijingDay(row.endedAt);
  // 换日前登记的在播行可能还没有结束时间。零点回执只用于选查询日期，核账仍逐户重读。
  for (const {accountId, data} of directory) {
    if (!row.accountIds.includes(accountId)) continue;
    for (const room of data.rooms.midnight ?? []) {
      if (room.roomId === row.roomId && room.awemeId === row.awemeId && room.status === 'END' &&
          room.startedAt === row.startedAt && room.anchorId === row.anchorId &&
          room.endedAt >= row.observedAt && room.endedAt === midnight(room.endedAt)) return beijingDay(room.endedAt);
    }
  }
  return beijingDay(row.observedAt - 1);
}

function validateReceipt(reply, query, row, at) {
  const result = reply?.rows?.[0];
  if (reply?.partial !== false || !recent(reply.asOf, at, 10 * 60_000) ||
      reply.asOf < Math.max(row.ordersAt ?? 0, row.requestedAt ?? 0, query.to) ||
      !Array.isArray(reply.rows) || reply.rows.length !== 1 || !result || result.name !== query.name ||
      result.from !== query.from || result.to !== query.to || result.partial !== false || !count(result.count) ||
      result.basis !== undefined || reply.asOf === row.ordersAt && row.orderCount !== result.count) {
    throw interruption(orderIssue);
  }
  const receipt = {ordersAt: reply.asOf, orderCount: result.count};
  if (validOrderDelay(result.orderDelay, result.count, true)) receipt.orderDelay = result.orderDelay;
  return receipt;
}

function officialRoom(row, samples, at) {
  const first = samples[0]?.room;
  if (!first || !validReportId(first.anchorId) || !count(first.startedAt) || !first.startedAt ||
      !count(first.endedAt) || first.startedAt >= first.endedAt || first.endedAt > midnight(at) ||
      row.startedAt !== null && first.startedAt !== row.startedAt ||
      row.endedAt !== null && first.endedAt !== row.endedAt) throw interruption(spendIssue);
  const accountIds = samples.map(part => part.accountId).sort();
  if (!isAccountList(accountIds)) throw interruption(spendIssue);
  for (const {room, accountId, observedAt} of samples) {
    if (room.roomId !== row.roomId || room.awemeId !== first.awemeId || room.anchorId !== first.anchorId ||
        room.status !== 'END' || room.startedAt !== first.startedAt || room.endedAt !== first.endedAt ||
        room.company !== undefined && room.company !== 'orgbravo' ||
        room.accountId !== undefined && room.accountId !== accountId ||
        !recent(observedAt, at, freshMs) || observedAt < room.endedAt) throw interruption(spendIssue);
  }
  return {roomId: row.roomId, awemeId: first.awemeId, anchorId: first.anchorId, accountIds,
    name: first.name, startedAt: first.startedAt, endedAt: first.endedAt,
    observedAt: Math.max(...samples.map(part => part.observedAt))};
}

function combineFinal(identity, samples) {
  const spendByAccount = samples.map(({room, accountId, observedAt}) => {
    if (!count(room.reportedSpendFen) || room.reportRegressed || room.reportPeakFen != null) throw interruption(spendIssue);
    return {accountId, fen: room.reportedSpendFen, at: observedAt};
  });
  const sessionSpendFen = spendByAccount.reduce((total, part) => total + part.fen, 0);
  if (!count(sessionSpendFen)) throw interruption(spendIssue);
  return {...identity, status: 'END', partial: false, spendByAccount, sessionSpendFen};
}

export function createSettlement({db, now, resolve, binding, version, nicknameOnly}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_settlement (
      roomId TEXT PRIMARY KEY, awemeId TEXT NOT NULL, anchorId TEXT, accountIds TEXT NOT NULL,
      startedAt INTEGER, endedAt INTEGER, observedAt INTEGER NOT NULL, ordersAt INTEGER,
      sessionSpendFen INTEGER, orderCount INTEGER, stamp TEXT, seal TEXT, status TEXT NOT NULL,
      message TEXT NOT NULL, attempts INTEGER NOT NULL, nextAt INTEGER, requestedAt INTEGER, repaired INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_settlement_due ON td_settlement(nextAt,roomId);
    CREATE INDEX IF NOT EXISTS td_settlement_day ON td_settlement(endedAt,startedAt);
    CREATE INDEX IF NOT EXISTS td_settlement_required ON td_settlement(coalesce(endedAt,observedAt))
      WHERE status!='verified';
    CREATE TABLE IF NOT EXISTS td_settlement_report (
      roomId TEXT NOT NULL REFERENCES td_settlement ON DELETE CASCADE,
      accountId TEXT NOT NULL, peakFen INTEGER, PRIMARY KEY(roomId,accountId)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_settlement_scope (
      roomId TEXT PRIMARY KEY REFERENCES td_settlement ON DELETE CASCADE,
      requestedAt INTEGER NOT NULL, accountIds TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_settlement_overlap (
      roomId TEXT NOT NULL REFERENCES td_settlement ON DELETE CASCADE,
      otherRoomId TEXT NOT NULL, awemeId TEXT NOT NULL, anchorId TEXT, name TEXT,
      startedAt INTEGER NOT NULL, endedAt INTEGER, observedAt INTEGER NOT NULL,
      PRIMARY KEY(roomId,otherRoomId)
    ) STRICT, WITHOUT ROWID;
    UPDATE td_settlement SET status='pending',message='等待恢复原场次补查' WHERE status='checking';
  `);
  db.prepare(`UPDATE td_settlement AS s SET status='pending',message=?,nextAt=coalesce(nextAt,observedAt)
    WHERE status='verified' AND seal IS NOT NULL AND sessionSpendFen < (
      SELECT total(peakFen) FROM td_settlement_report
      WHERE roomId=s.roomId AND accountId IN (SELECT value FROM json_each(s.accountIds)))`).run(spendIssue);
  restoreSelectedAccounts(db, binding);
  const insert = db.prepare(`INSERT INTO td_settlement VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(roomId) DO UPDATE SET awemeId=excluded.awemeId,anchorId=excluded.anchorId,
      accountIds=excluded.accountIds,startedAt=excluded.startedAt,endedAt=excluded.endedAt,
      observedAt=excluded.observedAt,ordersAt=excluded.ordersAt,sessionSpendFen=excluded.sessionSpendFen,
      orderCount=excluded.orderCount,stamp=excluded.stamp,seal=excluded.seal,status=excluded.status,
      message=excluded.message,attempts=excluded.attempts,nextAt=excluded.nextAt,
      requestedAt=excluded.requestedAt,repaired=excluded.repaired`);
  const one = db.prepare('SELECT * FROM td_settlement WHERE roomId=?');
  const required = db.prepare(`SELECT DISTINCT s.accountIds,p.accountIds AS requested FROM td_settlement AS s
    LEFT JOIN td_settlement_scope AS p ON p.roomId=s.roomId AND p.requestedAt=s.requestedAt
    WHERE s.status!='verified' AND coalesce(s.endedAt,s.observedAt)>=? AND s.observedAt<=?`);
  const rows = db.prepare(`SELECT * FROM td_settlement WHERE coalesce(endedAt,observedAt)>=? AND observedAt<=?
    ORDER BY status='verified',coalesce(endedAt,observedAt) DESC,roomId`);
  const report = db.prepare(`INSERT INTO td_settlement_report VALUES(?,?,?)
    ON CONFLICT(roomId,accountId) DO UPDATE SET peakFen=excluded.peakFen
    WHERE excluded.peakFen IS NOT NULL AND (peakFen IS NULL OR excluded.peakFen>peakFen)`);
  const peaks = db.prepare('SELECT accountId,peakFen FROM td_settlement_report WHERE roomId=?');
  const next = db.prepare(`SELECT * FROM td_settlement WHERE nextAt<=? AND status!='checking'
    AND coalesce(endedAt,observedAt)<=? AND coalesce(endedAt,observedAt)>=?
    AND (?=0 OR requestedAt IS NOT NULL OR EXISTS
      (SELECT 1 FROM td_settlement_report AS r WHERE r.roomId=td_settlement.roomId))
    ORDER BY requestedAt IS NULL,status='verified',nextAt,roomId`);
  const collisions = db.prepare(`SELECT * FROM td_settlement WHERE roomId<>? AND
    coalesce(startedAt,0)<? AND coalesce(endedAt,observedAt)>?`);
  const saveOverlap = db.prepare('INSERT OR IGNORE INTO td_settlement_overlap VALUES(?,?,?,?,?,?,?,?)');
  const priorOverlaps = db.prepare(`SELECT otherRoomId AS roomId,awemeId,anchorId,name,startedAt,endedAt,observedAt
    FROM td_settlement_overlap WHERE roomId=?`);
  const clearOverlaps = db.prepare('DELETE FROM td_settlement_overlap WHERE roomId=?');
  const expire = db.prepare('DELETE FROM td_settlement WHERE coalesce(endedAt,observedAt)<?');
  const reopened = db.prepare("DELETE FROM td_settlement WHERE roomId=? AND endedAt IS NULL AND seal IS NULL");
  const enqueue = db.prepare(`UPDATE td_settlement SET status='pending',message=?,requestedAt=?,nextAt=? WHERE roomId=?`);
  const pin = db.prepare('INSERT OR REPLACE INTO td_settlement_scope VALUES(?,?,?)');
  const pinned = db.prepare('SELECT accountIds FROM td_settlement_scope WHERE roomId=? AND requestedAt=?');
  const unpin = db.prepare('DELETE FROM td_settlement_scope WHERE roomId=?');
  const progress = db.prepare(`UPDATE td_settlement SET status='checking',message=?,attempts=attempts+1 WHERE roomId=?`);
  const retry = db.prepare(`UPDATE td_settlement SET status='pending',message=?,nextAt=? WHERE roomId=? AND status='checking'`);
  const postpone = db.prepare(`UPDATE td_settlement SET status=?,message=?,nextAt=?
    WHERE roomId=? AND status='checking' AND seal IS ? AND stamp IS ?`);
  let archive, cleanedThrough, running;
  const restoring = new Map();

  function requiredAccountIds(at) {
    const ids = new Set();
    for (const {accountIds, requested} of required.iterate(cutoff(at), at)) {
      for (const id of JSON.parse(accountIds)) ids.add(id);
      if (requested) for (const id of JSON.parse(requested)) ids.add(id);
    }
    for (const room of restoring.values()) {
      if (within(room, at)) for (const id of room.accountIds) ids.add(id);
    }
    return ids;
  }

  function write(row) {
    insert.run(row.roomId, row.awemeId, row.anchorId, JSON.stringify([...row.accountIds].sort()), row.startedAt,
      row.endedAt, row.observedAt, row.ordersAt, row.sessionSpendFen, row.orderCount, row.stamp, row.seal,
      row.status, row.message, row.attempts, row.nextAt, row.requestedAt, row.repaired);
  }

  function repairScope(row) {
    const plan = row.requestedAt && pinned.get(row.roomId, row.requestedAt);
    return plan ? {...row, originalIds: row.accountIds, accountIds: JSON.parse(plan.accountIds)} : row;
  }

  function requireBinding(previous, room) {
    transaction(db, () => {
      if (previous.originalIds) unpin.run(room.roomId);
      archive.withdraw(room.roomId);
      write({...room, ...withheld, stamp: 'review:' + version(), seal: null, status: 'pending', message: changed,
        attempts: previous.attempts + 1, nextAt: null, requestedAt: null, repaired: 0});
    });
  }

  function verified(row) {
    const current = one.get(row.roomId);
    return current?.status === 'verified' && current.seal === row.seal &&
      current.accountIds === row.accountIds && current.awemeId === row.awemeId && current.anchorId === row.anchorId &&
      current.startedAt === row.startedAt && current.endedAt === row.endedAt && current.observedAt === row.observedAt &&
      current.ordersAt === row.ordersAt && current.sessionSpendFen === row.sessionSpendFen && current.orderCount === row.orderCount;
  }

  function originalPeaks(original) {
    const amounts = new Map(peaks.all(original.roomId).map(part => [part.accountId, part.peakFen]));
    if (!original.accountIds.every(id => count(amounts.get(id))) ||
        original.accountIds.reduce((sum, id) => sum + amounts.get(id), 0) !== original.sessionSpendFen) return null;
    return amounts;
  }

  function matchesSubset(original, room) {
    if (!sameClosure(original, room) || room.reportRegressed || !room.accountIds.length ||
        room.accountIds.length >= original.accountIds.length || room.spendByAccount.length !== room.accountIds.length ||
        room.observedAt < original.observedAt) return false;
    const amounts = originalPeaks(original);
    if (!amounts) return false;
    const ids = new Set(original.accountIds);
    return room.spendByAccount.every(({accountId, fen, at}, index) => ids.delete(accountId) &&
      accountId === room.accountIds[index] && at >= original.endedAt && fen === amounts.get(accountId));
  }

  function canArchive(room) {
    const row = unpack(one.get(room.roomId));
    if (!row) return true;
    if (row.requestedAt && Math.min(room.observedAt, room.ordersAt) < row.requestedAt) return false;
    const floors = new Map(peaks.all(room.roomId).map(part => [part.accountId, part.peakFen]));
    if (floors.size && !row.requestedAt && room.endedAt <= midnight(now()) &&
        (!same([...room.accountIds].sort(), row.accountIds) || !row.accountIds.every(id => floors.has(id)) ||
          !agreesWith(row, room))) return false;
    if (room.spendByAccount.some(part => part.fen < floors.get(part.accountId))) return false;
    if (!needsBinding(row)) return true;
    return row.status === 'checking' && row.requestedAt !== null && rebound(row, resolve(room, now())) &&
      room.anchorId === row.anchorId && room.awemeId === row.awemeId && same(room.accountIds, row.accountIds);
  }

  function accept(room, seal, followUp) {
    const old = one.get(room.roomId);
    if (old?.requestedAt) unpin.run(room.roomId);
    if (old) clearOverlaps.run(room.roomId);
    const late = room.endedAt > midnight(now()) ? midnight(room.endedAt) + dayMs + 120_000 : followUp ?? null;
    write({...room, status: 'verified', message: checked, stamp: binding(room), seal, attempts: old?.attempts ?? 0,
      nextAt: late, requestedAt: null, repaired: Number(room.endedAt <= midnight(now()))});
  }

  function restore(accounts, at) {
    const ready = new Set(accounts.filter(({data, selectedAwemes}) =>
      hasAwemes(data, at) && (!selectedAwemes || !data.awemes.limited)).map(row => row.accountId));
    const checked = [];
    transaction(db, () => {
      for (const room of restoring.values()) {
        if (within(room, at) && !one.get(room.roomId)) {
          if (!room.accountIds.every(id => ready.has(id))) continue;
          if (archive.restorable(room)) accept(room, room.seal);
        }
        checked.push(room.roomId);
      }
    });
    for (const id of checked) restoring.delete(id);
  }

  function attachArchive(value) {
    archive = value;
    transaction(db, () => {
      for (const room of archive.restore()) {
        if (one.get(room.roomId)) continue;
        if (nicknameOnly) restoring.set(room.roomId, room);
        else if (archive.restorable(room)) accept(room, room.seal);
      }
    });
  }

  function remember(room, accountIds, message, at) {
    if (!validReportId(room.roomId) || !room.awemeId || !isAccountList(accountIds) || !accountIds.length ||
        !within(room, at)) return;
    const old = one.get(room.roomId);
    if (!old && restoring.has(room.roomId)) return;
    if (old && (old.observedAt > room.observedAt || old.status === 'checking' || old.seal || needsBinding(old) ||
        old.endedAt && JSON.parse(old.accountIds).some(id => !accountIds.includes(id)) ||
        old.requestedAt && old.accountIds !== JSON.stringify(accountIds) ||
        old.endedAt === room.endedAt && old.startedAt === room.startedAt && old.anchorId === room.anchorId &&
        old.accountIds === JSON.stringify(accountIds) &&
        old.message === message)) return;
    const stamp = binding({...room, accountIds});
    write({...room, accountIds, stamp, ordersAt: null, sessionSpendFen: null, orderCount: null, seal: null,
      status: 'pending', message, attempts: old?.attempts ?? 0, requestedAt: old?.requestedAt ?? null,
      nextAt: old?.nextAt ?? at, repaired: 0});
  }

  function checkNarrowed(stored, identity, selected, received, at) {
    if (stored.status !== 'verified' || !stored.stamp || stored.stamp !== binding(stored) ||
        !sameClosure(stored, identity) || selected.size >= stored.accountIds.length ||
        ![...selected].every(id => stored.accountIds.includes(id))) return;
    const amounts = originalPeaks(stored);
    if (!amounts) return;
    const revisions = received.filter(({account, room}) => account.roomsVerified && room.observedAt > stored.observedAt &&
      !room.reportRegressed && room.reportPeakFen == null && count(room.reportedSpendFen) &&
      room.reportedSpendFen > amounts.get(account.accountId));
    if (!revisions.length) return;
    // 缩户后的实报只能否定原结算，不能用部分户重新核算整场。
    transaction(db, () => {
      for (const {account, room} of revisions) report.run(stored.roomId, account.accountId, room.reportedSpendFen);
      enqueue.run(spendIssue, null, stored.nextAt ?? at, stored.roomId);
    });
  }

  function captureRoom(identity, entries, message, at) {
    const {roomId, awemeId} = identity;
    const wanted = entries[0].account.requestedAccountsByAweme;
    if (!wanted) {
      if (identity.endedAt !== midnight(at) || !one.get(roomId)) {
        remember(identity, entries.map(({account}) => account.accountId).sort(), message, at);
      }
      return;
    }
    const selected = wanted.get(awemeId);
    if (!selected?.size) return;
    const stored = unpack(one.get(roomId));
    if (stored && !agreesWith(stored, identity)) return;
    // 结算保存原选范围，分户表只记录已核对同场身份的下播回执。
    const received = entries.filter(({account, room}) => room.status === 'END' && sameClosure(room, identity) &&
      selected.has(account.accountId) && account.selectedAwemes.has(awemeId) &&
      account.data.rooms.selection === account.selectionStamp && account.data.rooms.at === room.observedAt);
    if (!received.length) return;
    const sameDay = identity.endedAt > midnight(at);
    if (stored && !matchesSelection(wanted, stored)) {
      if (stored.seal) return checkNarrowed(stored, identity, selected, received, at);
      if (!sameDay || stored.requestedAt || received.length !== selected.size ||
          !stored.accountIds.every(id => selected.has(id))) return;
    }
    if (!stored || sameDay || !sameClosure(stored, identity)) {
      remember(identity, [...selected].sort(), message, at);
    }
    const current = unpack(one.get(roomId));
    if (!current || !sameClosure(identity, current) || !matchesSelection(wanted, current) ||
        needsBinding(current) || current.stamp !== binding(current)) return;
    const previous = new Map(peaks.all(roomId).map(row => [row.accountId, row.peakFen]));
    for (const {account: {accountId}, room} of received) {
      const peak = room.reportPeakFen ?? room.reportedSpendFen ?? room.lastReportedSpendFen ?? room.priorReport?.peak ?? null;
      if (!previous.has(accountId) || peak !== null && (previous.get(accountId) === null || peak > previous.get(accountId))) {
        report.run(roomId, accountId, peak);
        previous.set(accountId, peak);
      }
    }
    if (current.status === 'verified' && current.seal &&
        current.accountIds.reduce((sum, id) => sum + (previous.get(id) ?? 0), 0) > current.sessionSpendFen) {
      enqueue.run(spendIssue, null, current.nextAt ?? at, roomId);
    }
  }

  function completeReports(row) {
    const ids = new Set(peaks.all(row.roomId).map(entry => entry.accountId));
    return (row.seal || ids.size === row.accountIds.length) && row.accountIds.every(id => ids.has(id));
  }

  // 只保留已有时间交集、且无法从另一场结算恢复的证据，漏报本身不能证明重叠。
  function rememberOverlaps({room, overlapRooms}, at) {
    const stored = one.get(room.roomId);
    if (!stored || !room.startedAt || !sameClosure(stored, room)) return;
    for (const other of Object.values(overlapRooms)) {
      const {roomId, awemeId, anchorId, startedAt, endedAt} = other;
      const observedAt = endedAt || other.status === 'LIVING' || other.status === 'PAUSE' ?
        other.observedAt : other.lastOpenAt ?? other.lastLiveAt;
      if (!awemeId || !startedAt || !observedAt || observedAt < room.startedAt || observedAt > at) continue;
      if (stored.status === 'verified') enqueue.run(conflict, null, stored.nextAt ?? at, room.roomId);
      const prior = one.get(roomId);
      if (prior?.endedAt && sameClosure(prior, other)) continue;
      saveOverlap.run(room.roomId, roomId, awemeId, anchorId, other.name ?? null, startedAt, endedAt ?? null, observedAt);
    }
  }

  function capture(accounts, groups, at) {
    if (restoring.size && accounts.length) restore(accounts, at);
    const since = cutoff(at);
    if (since !== cleanedThrough) {
      expire.run(since);
      cleanedThrough = since;
    }
    const today = midnight(at);
    const prior = new Map();
    for (const account of accounts) {
      const {data} = account;
      const rooms = data.rooms.midnight ? data.rooms.rows.concat(data.rooms.midnight) : data.rooms.rows;
      for (const room of rooms) {
        if (room.status === 'PREPARING' || room.observedAt >= today && (room.endedAt === null || room.endedAt > today)) continue;
        const item = prior.get(room.roomId) ?? {room, entries: []};
        item.entries.push({account, room});
        prior.set(room.roomId, item);
      }
    }
    for (const {room, entries} of prior.values()) {
      if (entries[0].account.selectedAwemes && entries.some(entry => !sameClosure(room, entry.room))) continue;
      captureRoom(room, entries, pending, at);
    }
    for (const group of groups) {
      if (group.room.status !== 'END') {
        if (group.room.startedAt && group.room.startedAt < today) reopened.run(group.room.roomId);
        else if (group.room.status === 'LIVING' && group.room.startedAt && !group.conflict && !group.mixed &&
            !group.incomplete && group.entries[0].account.selectedAwemes) {
          const old = unpack(one.get(group.room.roomId));
          if (old?.status === 'pending' && old.endedAt === null && !old.seal && !old.requestedAt &&
              old.stamp && old.stamp === binding(old) && agreesWith(old, group.room) &&
              matchesSelection(group.entries[0].account.requestedAccountsByAweme, old) &&
              group.entries.every(({room}) => room.observedAt > old.observedAt)) reopened.run(group.room.roomId);
        }
        continue;
      }
      const message = group.conflict || group.mixed || group.overlap ? conflict :
        group.incomplete ? auth : !group.query ? changed :
        !group.saved || group.saved.partial ? orderIssue : spendIssue;
      captureRoom(group.room, group.entries, message, at);
    }
    for (const group of groups) if (group.overlapRooms) rememberOverlaps(group, at);
  }

  function scoped(row, allowed, at) {
    if (!row || !within(row, at) || !isAccountList(row.accountIds) || !row.accountIds.length ||
        !row.accountIds.every(id => allowed.has(id))) return null;
    if (!needsBinding(row) && row.stamp !== binding(row)) return {...row, status: 'pending', message: changed, sessionSpendFen: null,
      orderCount: null, ordersAt: null, nextAt: null};
    return row;
  }

  function list(allowed, at, awemes, admin, summary, requested) {
    const settlements = [];
    const today = midnight(at);
    let confirmed, inspected = false, truncated = false, bytes = 0;
    for (const row of rows.iterate(cutoff(at), at)) {
      const current = scoped(unpack(row), allowed, at);
      if (!current) continue;
      if (row.status === 'verified' && !inspected) {
        inspected = true;
        try { confirmed = archive?.confirmations(summary(), [...allowed]); } catch { truncated = true; }
      }
      const links = awemes.get(current.awemeId)?.accountIds;
      if (!current.accountIds.every(id => links?.includes(id))) {
        if (!admin) continue;
        Object.assign(current, {status: 'pending', message: auth, sessionSpendFen: null, orderCount: null, ordersAt: null});
      }
      const item = view(current);
      if (requested && !matchesSelection(requested, repairScope(current))) {
        item.nextAt = null;
        if (item.status === 'pending') item.message = '原场次关联户与当前采集范围不一致，请核对后补查';
      } else if (requested && !current.requestedAt && (current.endedAt ?? current.observedAt) <= today &&
          !completeReports(current)) {
        item.nextAt = null;
        if (item.status === 'pending') item.message = '历史场次尚未核实，可由管理员补查';
      }
      if (item.status === 'verified') {
        if (!confirmed?.approved(current)) continue;
        item.anchorId = current.anchorId;
      }
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > 8 * 1024 * 1024) {
        truncated = true;
        break;
      }
      settlements.push(item);
    }
    return {settlements, truncated: truncated || !!confirmed?.truncated};
  }

  function find(id, allowed) {
    return scoped(unpack(one.get(id)), allowed, now());
  }

  function queue(id, allowed, accounts, request) {
    const at = now();
    let row = find(id, allowed);
    if (!row || !archive) throw reject(409, '未找到有权补查的场次');
    if (row.status === 'checking' || row.requestedAt && (row.nextAt <= at || repairScope(row).originalIds)) {
      throw reject(409, '该场次正在等待补查');
    }
    const assignment = resolve(row, at);
    const selected = accounts[0]?.requestedAccountsByAweme;
    if (!matchesSelection(selected, row)) {
      const ids = [...(selected.get(row.awemeId) ?? [])].sort();
      if (row.status !== 'pending' || row.seal || row.requestedAt || !validReportId(row.anchorId) ||
          !row.startedAt || !row.endedAt || row.endedAt > midnight(at) || assignment?.source !== 'config' ||
          !assignment.orderAnchorId || row.stamp !== binding(row) || !isAccountList(ids) ||
          !ids.every(id => allowed.has(id)) || !row.accountIds.every(id => ids.includes(id))) {
        throw reject(409, '请先核对原场次的抖音号及全部关联户是否仍在采集范围内');
      }
      row = {...row, originalIds: row.accountIds, accountIds: ids};
    }
    if (!assignment || needsBinding(row) && !rebound(row, assignment)) {
      throw reject(409, '请先确认本场的订单主播身份');
    }
    try { accountScope(accounts, row, assignment, at, resolve); } catch { throw reject(409, auth); }
    enqueue.run(pending, at, at, id);
    if (row.originalIds) pin.run(id, at, JSON.stringify(row.accountIds));
    if ((row.endedAt ?? row.observedAt) > midnight(at)) request(row);
  }

  function due(at, requested) {
    if (!archive || running) return null;
    for (const item of next.iterate(at, midnight(at), cutoff(at), Number(!!requested))) {
      const row = repairScope(unpack(item));
      if (row.originalIds && !requested) continue;
      if (matchesSelection(requested, row) && (!requested || row.requestedAt || completeReports(row))) return row;
    }
    return null;
  }

  function conflicting(room, assignment, others, groups, retained) {
    const evidence = [...others, ...groups.map(group => group.room)];
    for (const saved of retained) {
      if (saved.observedAt < room.startedAt || saved.observedAt > now()) continue;
      const corrected = others.some(report => report.roomId === saved.roomId && report.awemeId === saved.awemeId &&
        report.anchorId === saved.anchorId && report.startedAt === saved.startedAt && report.status === 'END' &&
        count(report.endedAt) && report.endedAt > report.startedAt && report.endedAt <= room.startedAt);
      if (!corrected) evidence.push(saved);
    }
    for (const other of collisions.iterate(room.roomId, room.endedAt, room.startedAt)) evidence.push(unpack(other));
    for (const other of evidence) {
      if (!overlap(room, other)) continue;
      const identity = resolve(other, now());
      if (identity?.orderName === assignment.orderName ||
          assignment.orderAnchorId && assignment.orderAnchorId === identity?.orderAnchorId ||
          !identity && room.awemeId === other.awemeId) return true;
    }
    return false;
  }

  function consistent(row, reports, reply, assignment) {
    if (reports.length) {
      const identity = officialRoom(row, reports, now());
      const sample = combineFinal(identity, reports);
      if (identity.awemeId !== row.awemeId || identity.anchorId !== row.anchorId ||
          sample.sessionSpendFen > row.sessionSpendFen ||
          reports.length === row.accountIds.length && sample.sessionSpendFen !== row.sessionSpendFen) return false;
    }
    if (!reply) return true;
    const query = {name: assignment.orderName, from: row.startedAt, to: row.endedAt};
    return validateReceipt(reply, query, row, now()).orderCount === row.orderCount;
  }

  async function recover(row, io) {
    if (running || !archive) return;
    const initial = now(), scope = version();
    const current = () => io.available() && scope === version() && now() >= initial;
    const assertCurrent = () => {
      const active = one.get(row.roomId);
      if (!current() || active?.status !== 'checking' || active.seal !== row.seal || active.stamp !== row.stamp) {
        throw interruption(expired);
      }
    };
    running = row.roomId;
    try {
      progress.run(busy, row.roomId);
      const ongoing = io.groups().find(group => group.room.roomId === row.roomId)?.room;
      if (ongoing && ongoing.status !== 'END') {
        if (!reopened.run(row.roomId).changes) throw interruption(conflict);
        return;
      }
      const assignment = resolve(row, initial);
      const stamp = binding(row);
      if (row.originalIds && (assignment?.source !== 'config' || !assignment.orderAnchorId ||
          row.stamp !== stamp || !row.originalIds.every(id => row.accountIds.includes(id)))) throw interruption(changed);
      if (!assignment || !stamp || row.stamp !== stamp && !row.requestedAt ||
          needsBinding(row) && !rebound(row, assignment)) throw interruption(changed);
      const directory = io.accounts();
      const accounts = accountScope(directory, row, assignment, initial, resolve);
      const selected = directory[0]?.requestedAccountsByAweme;
      const floors = new Map(peaks.all(row.roomId).map(item => [item.accountId, item.peakFen]));
      const day = reportDay(row, directory);
      const verifyBoundary = day < beijingDay(initial) &&
        (row.endedAt === null || row.endedAt === beijingMidnight(day) + dayMs - 1_000);
      let reply;
      if (io.join && row.startedAt && row.endedAt) {
        const query = roomQuery(row, {name: assignment.orderName, from: row.startedAt, to: row.endedAt});
        if (io.nextScanAt([query], initial) <= initial) reply = await io.orders([query]);
      }
      const reports = [], others = [];
      const retained = priorOverlaps.all(row.roomId);
      const review = new Set(retained.map(other => other.awemeId));
      let unchanged = row.status === 'verified' && row.seal && !row.requestedAt;
      for (const [accountId, handles] of accounts) {
        const ids = [...handles.keys()].filter(awemeId => {
          if (selected && !selected.get(awemeId)?.has(accountId)) return false;
          return !selected && row.accountIds.includes(accountId) || awemeId === row.awemeId || review.has(awemeId) ||
            resolve({awemeId, name: handles.get(awemeId), startedAt: row.startedAt}, initial)?.orderName === assignment.orderName;
        });
        if (!ids.length) continue;
        assertCurrent();
        const {rows: result, retryAt} = await io.rooms(accountId, ids, day, verifyBoundary);
        assertCurrent();
        if (retryAt) {
          const retain = unchanged && binding(row) === stamp && consistent(row, reports, reply, assignment) &&
            !conflicting(row, assignment, others, io.groups(), retained);
          postpone.run(retain ? 'verified' : 'pending', delayed, retryAt, row.roomId, row.seal, row.stamp);
          return;
        }
        const previousClosures = result?.previousClosures ?? [];
        if (!Array.isArray(result) || !Array.isArray(previousClosures) ||
            result.length + previousClosures.length > 4096) throw interruption(spendIssue);
        for (const other of previousClosures) {
          if (!validReportId(other?.roomId) || !ids.includes(other.awemeId)) throw interruption(spendIssue);
          if (other.roomId !== row.roomId) others.push(other);
        }
        const previous = reports.length;
        for (const room of result) {
          if (!validReportId(room?.roomId) || !ids.includes(room.awemeId)) throw interruption(spendIssue);
          if (room.roomId === row.roomId) {
            const peak = floors.get(accountId);
            const observed = count(room.reportedSpendFen) && room.reportedSpendFen < peak && agreesWith(row, room)
              ? {...room, reportedSpendFen: peak} : room;
            reports.push({room: observed, accountId, observedAt: now()});
          }
          else if (room.status !== 'PREPARING') others.push(room);
        }
        if (reports.length - previous !== Number(row.accountIds.includes(accountId))) unchanged = false;
      }
      assertCurrent();
      const identity = officialRoom(row, reports, now());
      if (row.originalIds && !same(identity.accountIds, row.accountIds)) throw interruption(spendIssue);
      if (!same(identity.accountIds, row.accountIds) || identity.awemeId !== row.awemeId ||
          row.anchorId !== null && identity.anchorId !== row.anchorId) {
        requireBinding(row, identity);
        return;
      }
      const room = combineFinal(identity, reports);
      if (row.originalIds && room.spendByAccount.some(part => !row.originalIds.includes(part.accountId) && part.fen > 0)) {
        requireBinding(row, identity);
        return;
      }
      if (binding(room) !== stamp) throw interruption(changed);
      if (conflicting(room, assignment, others, io.groups(), retained)) throw interruption(conflict);
      const query = roomQuery(room, {name: assignment.orderName, from: room.startedAt, to: room.endedAt});
      const nextAt = reply ? initial : io.nextScanAt([query], now());
      if (nextAt > now()) {
        retry.run('等待订单查询配额', nextAt, row.roomId);
        return;
      }
      reply ??= await io.orders([query]);
      assertCurrent();
      if (binding(room) !== stamp) throw interruption(changed);
      const receipt = validateReceipt(reply, query, row, now());
      const refreshed = io.accounts(), checkedAt = now();
      const scopeNow = accountScope(refreshed, row, assignment, checkedAt, resolve);
      const costBasis = {firstAt: room.endedAt, through: room.endedAt, spendFen: room.sessionSpendFen,
        orderCount: receipt.orderCount, unmatchedSpendFen: 0};
      const complete = {...room, ...receipt, costBasis};
      const coverage = createSpendCoverage(refreshed, checkedAt, hasAwemes, io.directoryScope);
      complete.orderScope = 'anchorRoom';
      complete.spendScope = 'selectedAccounts';
      complete.spendCoverage = coverage({entries: reports, assignment}, complete, true);
      transaction(db, () => {
        const unchanged = nicknameOnly && assignment.source === 'legacy' && !row.requestedAt ? row.seal : null;
        const {observedAt, ordersAt, seal} = archive.repair(complete, scopeNow, unchanged);
        const matureAt = room.endedAt + maturityDelay;
        const followUp = selected && ordersAt < matureAt ? Math.max(matureAt, now() + 80_000) : null;
        accept({...complete, observedAt, ordersAt}, seal, followUp);
        if (selected) for (const part of room.spendByAccount) report.run(room.roomId, part.accountId, part.fen);
      });
      io.candidates(reply);
    } catch (error) {
      const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(7, row.attempts));
      const message = [auth, changed, spendIssue, conflict, expired, orderIssue].includes(error?.reason) ? error.reason : failed;
      retry.run(message, now() + delay, row.roomId);
    } finally {
      running = null;
    }
  }

  return {capture, list, find, queue, due, recover, attachArchive, accept, verified, matchesSubset, canArchive, requiredAccountIds,
    matchesClosed(room, requested, entries) {
      const row = unpack(one.get(room.roomId));
      if (!row) return true;
      if (!agreesWith(row, room)) return false;
      if (entries) {
        const floors = new Map(peaks.all(room.roomId).map(part => [part.accountId, part.peakFen]));
        if (entries.some(entry => entry.room.reportedSpendFen < floors.get(entry.account.accountId))) return false;
      }
      if (!row.seal && !row.requestedAt) return row.accountIds.every(id => requested.get(row.awemeId)?.has(id));
      return matchesSelection(requested, row);
    },
    reconfirm(id) {
      const row = unpack(one.get(id));
      return !!row && needsBinding(row) && !rebound(row, resolve(row, now()));
    },
    repaired(row) {
      const current = one.get(row.roomId);
      return current?.repaired === 1 && row.seal === current.seal;
    }};
}
