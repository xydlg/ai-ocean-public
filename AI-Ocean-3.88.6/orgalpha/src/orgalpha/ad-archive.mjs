import {createHash} from 'node:crypto';
import {adBasis, createArchiveIdentity, reducedReport} from './ad-history.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {dayMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const limit = 512;
const correction = '下播后订正 · ';
const metric = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => metric(value) && value > 0 && value <= 8_640_000_000_000_000;
const clean = value => typeof value === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
const unavailable = () => Object.assign(new Error('场次复盘暂不可用'), {status: 503});

function snapshot(room, now) {
  const {roomId, awemeId, anchorName = null, accountIds, startedAt, endedAt, observedAt, orderAnalysis} = room;
  if (!isAccountId(roomId) || !handle(awemeId) || !isAccountList(accountIds) || !accountIds.length ||
      anchorName !== null && (!clean(anchorName) || !anchorName || anchorName.trim() !== anchorName || anchorName.length > 120) ||
      !timestamp(startedAt) || !timestamp(endedAt) || !timestamp(observedAt) ||
      startedAt >= endedAt || endedAt > observedAt || observedAt > now || !orderAnalysis) return null;

  const {mode, source, scope, count, spendFen, costFen, from, through, reason,
    covered, total, targetCostFen, targetCount} = orderAnalysis;
  if (!['crm', 'ad'].includes(source) || mode !== 'auto' && mode !== source ||
      !['room', 'window'].includes(scope) || covered !== accountIds.length || total !== covered ||
      !metric(count) || !metric(spendFen) || (count && spendFen ? !metric(costFen) : costFen !== null) ||
      !timestamp(through) || through > now || !clean(reason) || /\p{C}/u.test(reason) || reason.length + correction.length > 500 ||
      ![targetCostFen, targetCount].every(value => value === null || metric(value))) return null;
  if (scope === 'window') {
    if (source !== 'ad' || !timestamp(from) || from < startedAt || from >= through || through > endedAt ||
        beijingDay(from) !== beijingDay(through)) return null;
  } else if (from !== startedAt || through !== endedAt) return null;

  const sessionSpendFen = room.sessionSpendFen ?? null;
  if (sessionSpendFen !== null && !metric(sessionSpendFen)) return null;
  const hasOrders = !room.ordersPartial && !room.partial && metric(room.orderCount) && timestamp(room.ordersAt) &&
    room.ordersAt >= endedAt && room.ordersAt <= now;
  if (source === 'crm' && (!hasOrders || room.orderCount !== count || sessionSpendFen !== spendFen) ||
      source === 'ad' && room.adEligible === false) return null;
  return {roomId, awemeId, anchorName, accountIds, startedAt, endedAt, observedAt,
    ordersAt: hasOrders ? room.ordersAt : null, sessionSpendFen, orderCount: hasOrders ? room.orderCount : null,
    orderAnalysis: {mode, source, scope, count, spendFen, costFen, from, through, reason,
      covered, total, targetCostFen, targetCount}};
}

function encode(row, revision, recordedAt) {
  const digest = createHash('sha256').update(JSON.stringify(['orgalpha-ad-archive:1', revision, recordedAt, row])).digest('hex');
  return JSON.stringify({...row, digest});
}

export function decodeAdArchive(item) {
  if (!metric(item.revision) || !timestamp(item.recordedAt)) return null;
  let raw;
  try { raw = JSON.parse(item.payload); } catch { return null; }
  const row = raw && snapshot(raw, item.recordedAt);
  if (!row || row.roomId !== item.roomId || row.endedAt !== item.endedAt) return null;
  // 2.8 原归档没有主播编号，仅接受原始写入格式，身份须由独立记录复核。
  if (JSON.stringify(row) === item.payload) return {...row, status: 'END', company: 'orgalpha'};
  const {anchorId, corrected, historyOnly} = raw;
  if (anchorId !== null && !isAccountId(anchorId) || typeof corrected !== 'boolean' || typeof historyOnly !== 'boolean') return null;
  const saved = {...row, status: 'END', company: 'orgalpha', anchorId, corrected, historyOnly};
  return encode(saved, item.revision, item.recordedAt) === item.payload ? saved : null;
}

function matchesGroup(previous, room) {
  if (room?.startedAt !== previous.startedAt || room.awemeId !== previous.awemeId ||
      previous.anchorId && room.anchorId !== previous.anchorId ||
      !isAccountList(room.accountIds)) return false;
  const ids = new Set(room.accountIds);
  return previous.accountIds.every(id => ids.has(id));
}

function revised(previous, current, settings) {
  const a = previous.orderAnalysis, b = current.orderAnalysis;
  return previous.endedAt !== current.endedAt || previous.accountIds.length !== current.accountIds.length ||
    settings && (a.mode !== b.mode || a.targetCostFen !== b.targetCostFen || a.targetCount !== b.targetCount) ||
    a.source !== b.source || a.scope !== b.scope || a.count !== b.count || a.spendFen !== b.spendFen ||
    a.costFen !== b.costFen || a.from !== b.from || a.through !== b.through;
}

export function createAdArchive(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dd_ad_archive (
      roomId TEXT NOT NULL, revision INTEGER NOT NULL, endedAt INTEGER NOT NULL, recordedAt INTEGER NOT NULL,
      payload TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)), PRIMARY KEY(roomId,revision)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS dd_knowledge_retained (
      roomId TEXT PRIMARY KEY, revision INTEGER NOT NULL, endedAt INTEGER NOT NULL, recordedAt INTEGER NOT NULL,
      payload TEXT NOT NULL, active INTEGER NOT NULL CHECK(active=1)
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS dd_ad_archive_active ON dd_ad_archive(roomId) WHERE active=1;
    CREATE INDEX IF NOT EXISTS dd_ad_archive_end ON dd_ad_archive(endedAt DESC,roomId);
  `);
  const latest = db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? ORDER BY revision DESC LIMIT 1');
  const revisions = db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? AND revision<?');
  function revisedReport(item, current) {
    for (const prior of revisions.iterate(item.roomId, item.revision)) {
      const other = decodeAdArchive(prior);
      if (!other || revised(other, current, false)) return true;
    }
    return false;
  }
  const withdraw = db.prepare('UPDATE dd_ad_archive SET active=0 WHERE roomId=? AND active=1');
  const save = db.prepare(`INSERT INTO dd_ad_archive VALUES(?,?,?,?,?,1)
    ON CONFLICT(roomId,revision) DO UPDATE SET recordedAt=excluded.recordedAt,payload=excluded.payload,active=1`);
  const purge = db.prepare('DELETE FROM dd_ad_archive WHERE endedAt<?');
  const scan = db.prepare(`SELECT * FROM dd_ad_archive WHERE active=1 AND endedAt>=? AND endedAt<?
    AND recordedAt<=? ORDER BY endedAt DESC,roomId`);

  const identify = createArchiveIdentity(db);
  const expired = db.prepare(`SELECT * FROM dd_ad_archive a WHERE active=1 AND endedAt<?
    AND NOT EXISTS(SELECT 1 FROM dd_ad_archive b WHERE b.roomId=a.roomId AND b.revision>a.revision)`);
  const retain = db.prepare('INSERT OR IGNORE INTO dd_knowledge_retained VALUES(?,?,?,?,?,1)');
  const removeRetained = db.prepare('DELETE FROM dd_knowledge_retained WHERE roomId=?');

  function expire(cutoff, now) {
    for (const item of expired.all(cutoff)) {
      const row = decodeAdArchive(item);
      if (!row || !adBasis(row, now) || row.observedAt < row.endedAt + 900_000 || item.recordedAt > now) continue;
      const anchorId = identify(row);
      if (!anchorId) continue;
      const kept = {...row, anchorId, corrected: !!row.corrected, historyOnly: false};
      retain.run(item.roomId, item.revision, item.endedAt, item.recordedAt, encode(kept, item.revision, item.recordedAt));
    }
    purge.run(cutoff);
  }
  function store(roomId, room, now) {
    const prior = latest.get(roomId);
    if (prior && prior.recordedAt > now) return;
    const previous = prior && decodeAdArchive(prior);
    if (prior && !previous) {
      withdraw.run(roomId);
      return;
    }
    if (prior?.active && room && (room.orderAnalysis?.source === 'none' ||
        room.accountIds?.length < previous.accountIds.length)) {
      const anchorId = identify(previous);
      if (anchorId && reducedReport({...previous, anchorId}, room, now)) {
        if (previous.historyOnly) return;
        const retained = {...previous, anchorId, corrected: !!previous.corrected, historyOnly: true};
        save.run(roomId, prior.revision, previous.endedAt, prior.recordedAt, encode(retained, prior.revision, prior.recordedAt));
        return;
      }
    }
    if (!room || room.dataIssue && room.dataIssue !== 'binding' || previous && !matchesGroup(previous, room)) {
      if (prior?.active) withdraw.run(roomId);
      return;
    }
    const current = snapshot(room, now);
    if (!current || current.orderAnalysis.source === 'ad' && current.orderAnalysis.scope === 'room' && !adBasis(room, now)) {
      if (previous && room.orderAnalysis?.source === 'none' && room.endedAt === previous.endedAt &&
          room.accountIds.length === previous.accountIds.length && room.orderAnalysis.mode === previous.orderAnalysis.mode &&
          !room.corrected) return;
      if (prior?.active) withdraw.run(roomId);
      return;
    }
    removeRetained.run(roomId);
    if (previous && (previous.observedAt > current.observedAt ||
        current.ordersAt !== null && previous.ordersAt > current.ordersAt)) return;
    const saved = {...current, status: 'END', company: 'orgalpha', anchorId: room.anchorId ?? null,
      corrected: !!(room.corrected || previous?.corrected), historyOnly: false};
    if (prior?.active && prior.payload === encode(saved, prior.revision, prior.recordedAt)) return;
    const changed = previous && revised(previous, current, true);
    if (changed) withdraw.run(roomId);
    const revision = prior ? prior.revision + Number(changed) : 0;
    save.run(roomId, revision, current.endedAt, now, encode(saved, revision, now));
  }

  function record(rooms, now) {
    if (!timestamp(now) || !Array.isArray(rooms)) throw unavailable();
    const cutoff = beijingMidnight(beijingDay(now)) - 29 * dayMs;
    const candidates = new Map();
    for (const room of rooms) {
      if (!isAccountId(room?.roomId) || room.company !== undefined && room.company !== 'orgalpha' || room.demo) continue;
      if (room.status === 'END' && room.endedAt < cutoff) continue;
      const invalid = candidates.has(room.roomId) || room.status !== 'END' || room.conflict || room.adConflict || room.mixed ||
        room.anchorId != null && !isAccountId(room.anchorId) ||
        room.incomplete || room.overlap || room.reportRegressed ||
        room.endedAt < cutoff;
      candidates.set(room.roomId, invalid ? null : room);
    }
    transaction(db, () => {
      expire(cutoff, now);
      for (const [roomId, room] of candidates) store(roomId, room, now);
    });
  }

  function read(day, allowedIds, now) {
    if (!timestamp(now) || !isAccountList(allowedIds)) throw unavailable();
    const today = beijingMidnight(beijingDay(now));
    const start = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? beijingMidnight(day) : NaN;
    if (!timestamp(start) || start < today - 29 * dayMs || start > today || beijingDay(start) !== day) {
      throw Object.assign(new Error('复盘日期须在最近三十个北京时间自然日内'), {status: 400});
    }
    const allowed = new Set(allowedIds), rows = [];
    if (!allowed.size) return {day, asOf: now, truncated: false, rows};
    for (const item of scan.iterate(start, start + dayMs, now)) {
      const saved = decodeAdArchive(item);
      if (!saved || saved.historyOnly) continue;
      const row = snapshot(saved, item.recordedAt);
      if (!row.accountIds.every(id => allowed.has(id))) continue;
      if (rows.length === limit) return {day, asOf: now, truncated: true, rows};
      if (item.revision && revisedReport(item, row)) row.orderAnalysis.reason = correction + row.orderAnalysis.reason;
      rows.push(row);
    }
    return {day, asOf: now, truncated: false, rows};
  }

  return {record, read};
}
