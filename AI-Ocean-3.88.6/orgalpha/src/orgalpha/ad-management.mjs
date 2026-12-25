import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {attributionDigest} from './ad-attribution.mjs';
import {consistentRoomSpend, nativeAdSamples} from './center-ad-samples.mjs';
import {verifiedRoomAnalysis} from './client-order.mjs';
import {hasFields, isAccountList} from './client-validation.mjs';

export const managementAgeMs = 120_000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const belongs = (row, id) => row && row.valid !== false && (row.company === undefined || row.company === 'orgalpha') &&
  (row.accountId === undefined || row.accountId === id);
const recent = (value, at) => time(value) && value <= at && at - value < managementAgeMs;

export function adBinding(room) {
  const a = room?.orderAnalysis;
  return a?.source === 'ad' && a.scope === 'room' ? adTargetBinding(room, a) : null;
}

export function adTargetBinding(room, a) {
  if (!isAccountList(room.accountIds)) return null;
  return createHash('sha256').update(JSON.stringify(['orgalpha', 'ad', 'room', room.awemeId,
    room.accountIds.toSorted(), a.targetCostFen, a.targetCount])).digest('hex');
}

export function validAdRoom(room, at) {
  return !!roomReports(room, at);
}

function matchesRoomSamples(samples, reports, count) {
  if (samples === undefined) return true;
  if (!Array.isArray(samples) || samples.length !== reports.size || !consistentRoomSpend(samples)) return false;
  const missing = new Set(reports.keys());
  for (const row of samples) {
    if (!hasFields(row, ['accountId', 'at', 'fen', 'paid'], ['rawFen']) || !missing.delete(row.accountId)) return false;
    const report = reports.get(row.accountId);
    if (row.at !== report.at || row.fen !== report.fen || row.paid !== count) return false;
  }
  return true;
}

function roomReports(room, at) {
  if (!time(at) || room?.status !== 'LIVING' || room.corrected || !verifiedRoomAnalysis(room, at, at) ||
      !recent(room.orderAnalysis.through, at) || room.orderAnalysis.through !== room.observedAt ||
      room.observedAt <= room.startedAt) return null;
  const {spendByAccount, accountIds, orderAnalysis: a} = room;
  if (!Array.isArray(spendByAccount) || spendByAccount.length !== accountIds.length) return null;
  const evidence = room.adAttribution === undefined ? a.adAttribution : room.adAttribution;
  if (accountIds.length === 1 && evidence !== undefined) return null;
  if (accountIds.length > 1 && (!hasFields(evidence, ['scope', 'digest'], []) ||
      !['account', 'room'].includes(evidence.scope) || a.adAttribution !== undefined &&
      (a.adAttribution?.scope !== evidence.scope || a.adAttribution?.digest !== evidence.digest))) return null;
  const roomOnly = evidence?.scope === 'room';
  if (roomOnly && room.adAttribution !== undefined && room.sessionSpendFen !== undefined &&
      room.sessionSpendFen !== a.spendFen) return null;
  const missing = new Set(accountIds), reports = new Map();
  let firstAt = Infinity, latest = 0, sum = 0n;
  for (const row of spendByAccount) {
    if (!hasFields(row, ['accountId', 'fen', 'at'], []) || !missing.delete(row.accountId) ||
        !Number.isSafeInteger(row.fen) || row.fen < 0 || !recent(row.at, at) || row.at < a.from ||
        row.at > a.through || beijingDay(row.at) !== beijingDay(a.through)) return null;
    if (roomOnly && row.fen !== a.spendFen) return null;
    if (!roomOnly) sum += BigInt(row.fen);
    firstAt = Math.min(firstAt, row.at);
    latest = Math.max(latest, row.at);
    reports.set(row.accountId, row);
  }
  if (latest !== a.through || latest - firstAt > 60_000) return null;
  if (evidence && evidence.digest !== attributionDigest(room, evidence.scope, a, spendByAccount)) return null;
  if (!roomOnly && sum !== BigInt(a.spendFen)) return null;
  if (roomOnly && (!matchesRoomSamples(room.adSamples, reports, a.count) ||
      !matchesRoomSamples(room[nativeAdSamples], reports, a.count))) return null;
  const {source, scope, count, spendFen, costFen, from, through} = a;
  return {source, scope, count, spendFen, costFen, from, through, firstAt, roomOnly, reports};
}

export function adManagementBasis(view, room, at) {
  const basis = roomReports(room, at);
  return basis && adScopeCurrent(view, room, at) ? basis : null;
}

export function adScopeCurrent(view, room, at) {
  const index = Array.isArray(view?.rooms) ? view.rooms.indexOf(room) : -1;
  if (view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo ||
      view.health?.directoryReady !== true || view.health.ordersEnabled !== false || view.health.throttled || view.health.collectorError ||
      !recent(view.asOf, at) || room.observedAt > view.asOf || !time(view.health.directoryAt) ||
      view.health.directoryAt > view.asOf || at - view.health.directoryAt >= 300_000 ||
      index < 0 || !Array.isArray(view.accounts) ||
      view.rooms.some((other, i) => i !== index && (!other || other.roomId === room.roomId ||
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
  return true;
}

export function invalidManagedDetail(view, room) {
  const spending = new Set(room.spendByAccount.filter(row => row.fen > 0).map(row => row.accountId));
  return view.accounts.some(account => spending.has(account.accountId) && account.stale && !account.analysisCore &&
    (account.detailPartial || account.detailOmitted || account.detailAt === null));
}

export function adConfirmation({from, through, spendFen, count}) {
  return {from, through, spendFen, count};
}

export function adGrowthAllowed({count, spendFen}, {targetOrders, targetCostFen}) {
  return [count, spendFen, targetOrders, targetCostFen].every(value => Number.isSafeInteger(value) && value > 0) &&
    Number.isSafeInteger(targetCostFen * targetOrders) && count < targetOrders && spendFen < targetCostFen * targetOrders &&
    BigInt(spendFen) <= BigInt(count) * BigInt(targetCostFen);
}
