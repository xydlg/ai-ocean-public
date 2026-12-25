import {handle, hasFields, isAccountId, isAccountList} from './client-validation.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {averageFen} from './advice.mjs';

const metric = value => Number.isSafeInteger(value) && value >= 0;
const time = value => metric(value) && value > 0 && value <= 8_640_000_000_000_000;
const goal = n => n === null || metric(n) && n > 0 && n <= 1_000_000_000;
const fields = ['mode','source','scope','count','spendFen','costFen','from','through','reason',
  'covered','total','targetCostFen','targetCount'];

export function validOrderView(room, asOf, archived = false) {
  const data = room?.orderAnalysis;
  if (!hasFields(data, fields, []) || !isAccountList(room.accountIds) || !room.accountIds.length ||
      room.company !== undefined && room.company !== 'orgalpha') return false;
  const {mode, source, scope, count, spendFen, costFen, from, through, reason, covered, total, targetCostFen, targetCount} = data;
  if (!['auto','ad','crm'].includes(mode) || !metric(covered) || covered > total || total !== room.accountIds.length ||
      typeof reason !== 'string' || !reason || reason.length > 1100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(reason) ||
      !goal(targetCostFen) || !goal(targetCount)) return false;
  if (scope !== 'room' && (targetCostFen !== null || targetCount !== null)) return false;
  if (source === 'none') return !archived && scope === 'none' &&
    [count, spendFen, costFen, from, through].every(n => n === null);
  const legacyArchive = archived && source === 'crm' && scope === 'room' &&
    targetCostFen === null && targetCount === null && room.orderCount === count && room.sessionSpendFen === spendFen &&
    time(room.ordersAt) && room.ordersAt >= room.endedAt && room.ordersAt <= asOf;
  const legacyDisplay = !archived && source === 'crm' && scope === 'room' &&
    targetCostFen === null && targetCount === null && room.costBasis?.orderCount === count &&
    room.costBasis.spendFen === spendFen && room.costBasis.through === through;
  if (source !== 'ad' && !legacyArchive && !legacyDisplay || mode !== 'auto' && mode !== source || !metric(spendFen) || !metric(count) || covered !== total ||
      !time(room.startedAt) || !time(from) || !time(through) || !time(asOf) || from < room.startedAt ||
      through < from || through > asOf || through > (room.endedAt ?? asOf)) return false;
  const average = averageFen(spendFen, count);
  if (costFen !== (average === null ? null : Number(average))) return false;
  if (scope === 'room') {
    if (from !== room.startedAt || room.endedAt != null && through !== room.endedAt) return false;
  } else if (scope !== 'window' || from === through || beijingDay(from) !== beijingDay(through)) return false;
  if (archived) return time(room.endedAt) && room.endedAt > room.startedAt &&
    (room.orderCount == null && room.ordersAt == null || metric(room.orderCount) && time(room.ordersAt));
  if (legacyDisplay) return time(room.ordersAt) && room.ordersAt >= through && room.ordersAt <= asOf;
  return room.adEligible === true && !room.adConflict && !room.reportRegressed &&
    time(room.observedAt) && through <= room.observedAt && room.observedAt <= asOf;
}

export function verifiedRoomAnalysis(room, asOf, now) {
  if (!validOrderView(room, asOf) || room.orderAnalysis.source !== 'ad' || room.orderAnalysis.scope !== 'room' ||
      !time(now) || asOf > now || now - room.observedAt >= 300_000 || !isAccountId(room.roomId) ||
      !isAccountId(room.anchorId) || !handle(room.awemeId) || room.demo || room.conflict || room.mixed ||
      room.incomplete || room.overlap || room.dataIssue && room.dataIssue !== 'binding') return null;
  const {through} = room.orderAnalysis;
  if (room.status === 'END') {
    if (!time(room.endedAt) || room.endedAt <= room.startedAt || through !== room.endedAt) return null;
  } else if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null ||
      now - through >= 300_000 || beijingDay(through) !== beijingDay(now)) return null;
  return room.orderAnalysis;
}
