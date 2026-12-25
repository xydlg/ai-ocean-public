import {freshMs} from './center-store.mjs';
import {operatorEvidenceBase} from './operator-episodes.mjs';
import {operatorStage} from './operator-reader.mjs';

const minute = 60_000;
const span = 10 * minute;
const maximum = span + 2 * minute;
const firstAt = point => point.firstAt ?? point.through;
const interval = row => Number.isSafeInteger(row?.at) && Number.isSafeInteger(row.until) && row.at < row.until;

function segment(left, right) {
  const spendFen = right.spendFen - left.spendFen;
  const counts = left.payments === undefined ? {orders: right.orderCount - left.orderCount} :
    {payments: right.payments - left.payments};
  return {from: left.through, through: right.through, spendFen, ...counts};
}

export function decisionHolds({room, episodes, facts, source, at}) {
  if (!room?.mature || room.company !== undefined && room.company !== 'orgalpha' ||
      room.corrected || room.receiptCorrected || room.reportRegressed ||
      room.availableAt !== undefined && (!Number.isSafeInteger(room.availableAt) ||
        room.availableAt < room.endedAt || room.availableAt > at) ||
      source?.complete !== true || source.ownerEvidence !== undefined || !Number.isSafeInteger(source.availableAt) ||
      !Array.isArray(episodes) || !episodes.length || !Array.isArray(room.interruptions ?? []) || !Array.isArray(facts) ||
      facts.some(row => !row || row.corrected || row.reportRegressed)) return [];
  const base = operatorEvidenceBase({room, facts, source, at});
  if (!base?.reliable || base.runs.length !== 1 || (base.correctionFrom ?? base.from) !== Infinity) return [];
  const [{points}] = base.runs;
  const stages = new Set();
  const blocks = [...source.events, ...base.blocks, ...(room.interruptions ?? [])];
  let cutoff = room.endedAt - span;
  for (const episode of episodes) {
    if (!interval(episode) || episode.complete !== true || !Array.isArray(episode.windows) ||
        episode.roomId !== undefined && episode.roomId !== room.roomId ||
        episode.company !== undefined && episode.company !== 'orgalpha' || episode.ownerEvidence !== undefined) return [];
    const window = episode.windows.find(row => row?.minutes === 10);
    blocks.push({at: window?.before?.from ?? episode.at, until: window?.after?.through ?? episode.until});
    if (episode.closing || episode.strategy === 'closing' || episode.reason?.code === 'closing') {
      cutoff = Math.min(cutoff, episode.at);
    } else if (!episode.corrected && episode.quality === 'comparable' && window?.status === 'ready' &&
        episode.stage === operatorStage(episode.at, room.startedAt)) stages.add(episode.stage);
  }
  if (!stages.size || !blocks.every(interval)) return [];
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1].through, through = points[i].through;
    if (through - previous >= freshMs) blocks.push({at: previous, until: through});
  }
  blocks.sort((a, b) => a.at - b.at);
  const result = [];
  let middle = 1, last = 2, blocked = 0, usedThrough = room.startedAt;
  for (const start of points) {
    if (start.through + 2 * span > cutoff) break;
    const from = firstAt(start);
    if (from < usedThrough) continue;
    const stage = operatorStage(from, room.startedAt);
    if (!stages.has(stage)) continue;
    while (points[middle]?.through < start.through + span) middle++;
    const mid = points[middle];
    if (!mid) break;
    if (mid.through - start.through > maximum || mid.spendFen === start.spendFen) continue;
    while (points[last]?.through < mid.through + span) last++;
    const end = points[last];
    if (!end || end.through > cutoff) break;
    if (end.through - mid.through > maximum || operatorStage(end.through, room.startedAt) !== stage) continue;
    while (blocks[blocked]?.until <= from) usedThrough = Math.max(usedThrough, blocks[blocked++].until);
    if (blocks[blocked]?.at <= end.through) continue;
    // 依时间取互不重叠的实测窗口，后段消耗和转化不参与筛选。
    result.push({at: mid.through, stage, minutes: 10, evidenceAt: end.evidenceAt,
      before: segment(start, mid), after: segment(mid, end)});
    usedThrough = end.through;
  }
  return result;
}
