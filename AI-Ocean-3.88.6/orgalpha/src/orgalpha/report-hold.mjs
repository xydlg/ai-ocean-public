import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adScopeCurrent, managementAgeMs} from './ad-management.mjs';
import {validOrderView} from './client-order.mjs';
import {hasFields, isAccountList, isFingerprint} from './client-validation.mjs';

const holdMs = 90_000;
const amount = n => Number.isSafeInteger(n) && n >= 0;
const time = n => Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000;
const fields = ['since', 'until', 'previousFen', 'currentFen', 'observedAt'];

export function validReportHold(hold, at) {
  if (!hasFields(hold, fields, []) || !time(at)) return false;
  const {since, until, previousFen, currentFen, observedAt} = hold;
  return time(since) && time(observedAt) && time(until) && until === since + holdMs &&
    since <= observedAt && observedAt <= at && at < until && amount(currentFen) &&
    amount(previousFen) && previousFen > currentFen;
}

function sameIdentity(room, identity) {
  const {roomId, anchorId, awemeId, startedAt, reportHoldBinding: binding} = room;
  if (!isFingerprint(binding)) return false;
  if (typeof identity === 'string') return identity === JSON.stringify([roomId, anchorId, awemeId, startedAt, binding]);
  return identity?.roomId === roomId && identity.anchorId === anchorId &&
    identity.awemeId === awemeId && identity.startedAt === startedAt && identity.orderBinding === binding &&
    isAccountList(identity.ids) && identity.ids.length === room.accountIds.length &&
    room.accountIds.every(id => identity.ids.includes(id));
}

export function reportHold(view, room, identity, at) {
  const hold = room?.reportHold;
  if (!validReportHold(hold, at) || room.reportRegressed !== true || room.adEligible !== true ||
      room.status !== 'LIVING' || room.endedAt !== null || room.demo || room.corrected || room.adConflict ||
      room.conflict || room.incomplete || room.overlap || room.mixed || room.dataIssue && room.dataIssue !== 'binding' ||
      room.observedAt !== hold.observedAt || !time(room.startedAt) || room.startedAt >= hold.since ||
      beijingDay(hold.since) !== beijingDay(at) || view?.health?.detailTruncated ||
      !validOrderView(room, view?.asOf) || room.orderAnalysis.source !== 'none' || room.orderAnalysis.mode === 'crm' ||
      !sameIdentity(room, identity) || !adScopeCurrent(view, room, at)) return null;
  const {liveByAccount, spendByAccount, accountIds, reportHoldZeros: zeros = []} = room;
  if (!Array.isArray(liveByAccount) || liveByAccount.length !== accountIds.length ||
      !isAccountList(zeros) || !Array.isArray(spendByAccount) || spendByAccount.length + zeros.length !== accountIds.length) return null;
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  const live = new Map(liveByAccount.map(row => [row?.accountId, row?.at]));
  const remaining = new Set(accountIds);
  const shared = room.reportHoldScope === 'room';
  let sum = 0, latest = 0;
  const zeroRows = zeros.map(accountId => ({accountId, at: live.get(accountId), fen: 0}));
  for (const row of [...spendByAccount, ...zeroRows]) {
    if (!row || !remaining.delete(row.accountId) || live.get(row.accountId) !== row.at ||
        !time(row.at) || row.at <= room.startedAt || row.at > room.observedAt ||
        room.observedAt - row.at > 60_000 || at - row.at >= managementAgeMs ||
        beijingDay(row.at) !== beijingDay(at) || !amount(row.fen) || shared && row.fen !== hold.currentFen) return null;
    const account = accounts.get(row.accountId);
    if (account.stale !== false || account.detailPartial || !time(account.detailAt) || account.detailAt > view.asOf ||
        at - account.detailAt >= managementAgeMs) return null;
    sum += row.fen;
    latest = Math.max(latest, row.at);
  }
  if (latest !== room.observedAt || !shared && sum !== hold.currentFen) return null;
  return hold;
}

export function reportHoldText(hold, expired = false) {
  const money = fen => (fen / 100).toFixed(2) + ' 元';
  const message = '本场累计消耗从 ' + money(hold.previousFen) + '回退至 ' + money(hold.currentFen) + '，';
  return message + (expired ? '90 秒内未恢复，已停止托管。' : '已暂停判断和调控，等待数据恢复，最长 90 秒。');
}
