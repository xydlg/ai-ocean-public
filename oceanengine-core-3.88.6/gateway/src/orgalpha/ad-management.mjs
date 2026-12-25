import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {verifiedRoomAnalysis} from './client-order.mjs';
import {hasFields, isAccountList} from './client-validation.mjs';

export const managementAgeMs = 120_000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const belongs = (row, id) => row && row.valid !== false && (row.company === undefined || row.company === 'orgalpha') &&
  (row.accountId === undefined || row.accountId === id);
const recent = (value, at) => time(value) && value <= at && at - value < managementAgeMs;

export function adBinding(room) {
  const a = room?.orderAnalysis;
  if (a?.source !== 'ad' || a.scope !== 'room' || !isAccountList(room.accountIds)) return null;
  return createHash('sha256').update(JSON.stringify(['orgalpha', 'ad', 'room', room.awemeId,
    room.accountIds.toSorted(), a.targetCostFen, a.targetCount])).digest('hex');
}

export function validAdRoom(room, at) {
  return time(at) && room?.status === 'LIVING' && !!verifiedRoomAnalysis(room, at, at) &&
    recent(room.orderAnalysis.through, at) && room.orderAnalysis.through === room.observedAt && room.observedAt > room.startedAt;
}

function roomReports(room, at) {
  const {spendByAccount, accountIds, orderAnalysis: a} = room;
  if (!Array.isArray(spendByAccount) || spendByAccount.length !== accountIds.length) return null;
  const missing = new Set(accountIds), reports = new Map();
  let firstAt = Infinity, latest = 0, sum = 0n;
  for (const row of spendByAccount) {
    if (!hasFields(row, ['accountId', 'fen', 'at'], []) || !missing.delete(row.accountId) ||
        !Number.isSafeInteger(row.fen) || row.fen < 0 || !recent(row.at, at) || row.at < a.from ||
        row.at > a.through || beijingDay(row.at) !== beijingDay(a.through)) return null;
    sum += BigInt(row.fen);
    firstAt = Math.min(firstAt, row.at);
    latest = Math.max(latest, row.at);
    reports.set(row.accountId, row);
  }
  if (latest !== a.through || latest - firstAt > 60_000) return null;
  // 部分接口给每户返回同一份整场汇总，不能把该金额记入每个户的止损或再次求和。
  const roomOnly = sum !== BigInt(a.spendFen);
  if (roomOnly && !spendByAccount.every(row => row.fen === a.spendFen)) return null;
  const {source, scope, count, spendFen, costFen, from, through} = a;
  return {source, scope, count, spendFen, costFen, from, through, firstAt, roomOnly, reports};
}

export function adManagementBasis(view, room, at) {
  if (!validAdRoom(room, at) || view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo ||
      view.health?.directoryReady !== true || view.health.ordersEnabled !== false || view.health.throttled || view.health.collectorError ||
      !recent(view.asOf, at) || room.observedAt > view.asOf || !time(view.health.directoryAt) ||
      view.health.directoryAt > view.asOf || at - view.health.directoryAt >= 300_000 ||
      !Array.isArray(view.rooms) || !view.rooms.includes(room) || !Array.isArray(view.accounts) ||
      view.rooms.some(other => other !== room && (!other || other.roomId === room.roomId ||
        other.status !== 'PREPARING' && (other.awemeId === room.awemeId || other.anchorId === room.anchorId) &&
        (other.endedAt == null || other.endedAt > room.startedAt)))) return null;
  const accounts = new Map(view.accounts.map(row => [row?.accountId, row]));
  if (accounts.size !== view.accounts.length) return null;
  for (const id of room.accountIds) {
    const account = accounts.get(id);
    if (!belongs(account, id) || !Array.isArray(account.awemes)) return null;
    const links = account.awemes.filter(row => row?.awemeId === room.awemeId);
    if (links.length !== 1 || !belongs(links[0], id)) return null;
  }
  return roomReports(room, at);
}

export function adConfirmation({from, through, spendFen, count}) {
  return {from, through, spendFen, count};
}

export function adGrowthAllowed({count, spendFen}, {targetOrders, targetCostFen}) {
  return count > 0 && spendFen > 0 && count < targetOrders && spendFen < targetCostFen * targetOrders &&
    BigInt(spendFen) <= BigInt(count) * BigInt(targetCostFen);
}
