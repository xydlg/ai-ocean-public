const minute = 60_000;
const fresh = 5 * minute;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;

export function preSettlement(room) {
  return room?.receiptCorrected === true && !Object.hasOwn(room, 'operatorCorrectionFrom') && !room.reportRegressed &&
    (!room.historyOnly || room.company === 'orgalpha' && room.settled === true && room.verifiedProcessArchive === true);
}

export function localReceipt(room) {
  if (!preSettlement(room) || room.corrected !== true || room.status !== 'END' || room.historyOnly ||
      room.demo || room.conflict || room.overlap || room.mixed || room.incomplete || room.identified === false ||
      room.complete === false || room.settled === false || !time(room.startedAt) || !time(room.endedAt) ||
      room.startedAt >= room.endedAt || !Array.isArray(room.accountIds) || !room.accountIds.length) return false;
  const ad = room.company === 'orgalpha';
  const received = ad ? room.observedAt : room.ordersAt;
  const known = room.evidenceAt ?? room.availableAt;
  if (!time(received) || !time(known) || received < room.endedAt + 15 * minute || received > known ||
      room.availableAt !== undefined && (!time(room.availableAt) || received > room.availableAt)) return false;
  if (!ad) return (room.company === undefined || room.company === 'orgbravo') && room.mature === true &&
    room.source === 'archive' && room.complete === true && room.identified === true && !room.partial && !room.ordersPartial;
  // 多户归档只记整场观测时间，按分户采样允许的一分钟跨度留出核验余量。
  if (room.accountIds.length > 1 && received - minute < room.endedAt + 15 * minute) return false;
  const a = room.orderAnalysis;
  return room.settled === true && !room.adConflict && room.adEligible !== false && a?.source === 'ad' &&
    a.scope === 'room' && a.from === room.startedAt && a.through === room.endedAt && a.total === room.accountIds.length &&
    a.covered === a.total && [a.spendFen, a.count].every(n => Number.isSafeInteger(n) && n >= 0);
}

// 局部观察只取播中已到的累计样本。跨缺口不能凭两个端点补成完整窗口。
export function localSeries(room, points) {
  if (!localReceipt(room) || !points?.length) return null;
  const blocks = [];
  let previous, start, longest = 0, length = 0;
  for (const point of points) {
    const {through, evidenceAt} = point;
    if (evidenceAt >= room.endedAt || evidenceAt > room.availableAt) break;
    if (point.corrected || point.reportRegressed || point.revisedAt ||
        point.firstAt === undefined && room.accountIds.length > 1 && !room.archivedAccountTotals ||
        previous && evidenceAt <= previous.evidenceAt) return null;
    if (previous && through - previous.through >= fresh) {
      blocks.push({at: previous.through, until: through});
      start = through;
    }
    start ??= through;
    longest = Math.max(longest, through - start);
    previous = point;
    length++;
  }
  return longest > 20 * minute ? {blocks, points: points.slice(0, length)} : null;
}

export function observedStatus(status, local) {
  return local && status === 'ready' ? 'uncertain' : status;
}

export function unresolvedPause(changes, local) {
  return local && changes.every(c => c.action === 'pause' && c.source !== 'managed') ? {ambiguousPause: true} : {};
}

export function knownDecisionEdition({edition, source}) {
  return ['standard', 'marketing', 'task'].includes(edition) || edition === 'marketingProject' && source === 'platform';
}

export function localChange(change) {
  const {source, edition, action, compound, previous, next, rateBefore, rateAfter} = change;
  if (!knownDecisionEdition(change)) return false;
  if (!compound) return true;
  if (source !== 'platform' || edition !== 'task' || action !== 'bid' || previous === next || rateBefore === rateAfter ||
      ![rateBefore, rateAfter].every(n => Number.isInteger(n) && n >= 1 && n <= 99) ||
      ![previous, next].every(n => Number.isSafeInteger(n) && n > 0)) return false;
  const factor = BigInt(100 + rateBefore);
  const base = (BigInt(previous) * 100n + factor / 2n) / factor;
  const bid = rate => (base * BigInt(100 + rate) + 50n) / 100n;
  return bid(rateBefore) === BigInt(previous) && bid(rateAfter) === BigInt(next);
}
