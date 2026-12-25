import {freshMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const metric = n => Number.isSafeInteger(n) && n >= 0;
const time = n => metric(n) && n > 0 && n <= 8_640_000_000_000_000;
const target = n => n === null || metric(n) && n > 0 && n <= 1_000_000_000;

export function adBasis(room, at) {
  const a = room?.orderAnalysis;
  if (a?.source !== 'ad' || a.scope !== 'room' || !['auto', 'ad'].includes(a.mode) ||
      room.company !== undefined && room.company !== 'orgalpha' || room.demo || room.adEligible === false ||
      room.adConflict || room.conflict || room.mixed || room.incomplete || room.overlap || room.reportRegressed ||
      room.dataIssue && room.dataIssue !== 'binding' || !isAccountId(room.roomId) || !handle(room.awemeId) ||
      !isAccountList(room.accountIds) || !room.accountIds.length || a.total !== room.accountIds.length ||
      a.covered !== a.total || !metric(a.count) || !metric(a.spendFen) || !time(at) ||
      !time(a.from) || a.from !== room.startedAt || !time(a.through) || a.through < a.from ||
      !time(room.observedAt) || room.observedAt < a.through || room.observedAt > at ||
      !target(a.targetCostFen) || !target(a.targetCount)) return null;
  if (room.status === 'END') {
    if (a.through !== room.endedAt || a.from === a.through) return null;
  } else if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null || at - a.through >= freshMs) return null;
  const n = BigInt(a.count);
  const cost = n && a.spendFen ? Number((BigInt(a.spendFen) + n / 2n) / n) : null;
  return cost === a.costFen ? a : null;
}

export function reducedReport(previous, room, at) {
  if (!room || room.status !== 'END' || room.company !== undefined && room.company !== 'orgalpha' ||
      room.demo || room.conflict || room.adConflict || room.mixed || room.incomplete || room.overlap ||
      room.reportRegressed || room.corrected || room.roomId !== previous.roomId || room.awemeId !== previous.awemeId ||
      room.startedAt !== previous.startedAt || room.endedAt !== previous.endedAt ||
      !isAccountId(previous.anchorId) || room.anchorId !== previous.anchorId ||
      !time(room.observedAt) || room.observedAt < previous.endedAt || room.observedAt > at ||
      !isAccountList(room.accountIds) || !room.accountIds.length || !adBasis(previous, at)) return false;
  const group = new Set(previous.accountIds);
  if (!room.accountIds.every(id => group.has(id))) return false;
  const a = previous.orderAnalysis, b = room.orderAnalysis;
  if (!b || a.mode !== b.mode) return false;
  if (b.source === 'none') {
    return room.adEligible === false && (!room.dataIssue || ['coverage', 'binding'].includes(room.dataIssue)) &&
      b.scope === 'none' && b.covered === 0 && b.total === room.accountIds.length &&
      ['count', 'costFen', 'spendFen', 'from', 'through', 'targetCostFen', 'targetCount'].every(k => b[k] === null);
  }
  return room.accountIds.length < group.size && !!adBasis(room, at) && a.targetCount === b.targetCount &&
    a.targetCostFen === b.targetCostFen && b.count <= a.count && b.spendFen <= a.spendFen;
}

export function createArchiveIdentity(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  let anchors, logs;
  return function identify(room) {
    const known = new Set();
    if (room.anchorId != null) known.add(room.anchorId);
    if (exists.get('dd_experience_anchors')) {
      anchors ??= db.prepare('SELECT * FROM dd_experience_anchors WHERE roomId=?');
      const row = anchors.get(room.roomId);
      if (row && (row.startedAt !== room.startedAt || row.awemeId !== room.awemeId)) return null;
      if (row) known.add(row.anchorId);
    }
    if (exists.get('td_activity_session')) {
      logs ??= db.prepare('SELECT accountId,identity,startedAt,endedAt FROM td_activity_session WHERE roomId=?');
      for (const row of logs.iterate(room.roomId)) {
        if (!room.accountIds.includes(row.accountId) || row.startedAt !== room.startedAt ||
            row.endedAt !== null && row.endedAt !== room.endedAt) return null;
        let identity;
        try { identity = JSON.parse(row.identity); } catch { return null; }
        if (!Array.isArray(identity) || identity.length !== 5) return null;
        const [accountId, roomId, startedAt, anchorId, awemeId] = identity;
        if (accountId !== row.accountId || roomId !== room.roomId || startedAt !== room.startedAt ||
            awemeId !== room.awemeId) return null;
        known.add(anchorId);
      }
    }
    const [anchorId] = known;
    return known.size === 1 && isAccountId(anchorId) ? anchorId : null;
  };
}
