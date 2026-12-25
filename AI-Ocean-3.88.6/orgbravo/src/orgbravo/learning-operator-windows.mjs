import {isDeepStrictEqual} from 'node:util';
import {amountAction, validChange} from './learning-policy.mjs';
import {isAmountFen, isTaskRate} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, isFingerprint} from './server-config.mjs';

const minute = 60_000;
const tolerance = 2 * minute;
const horizon = 10 * minute;
const maturity = 15 * minute;
const eventLimit = 128;
const activityLimit = 4096;
const eventFields = ['id', 'roomId', 'accountId', 'targetId', 'at', 'until', 'source', 'edition', 'action', 'previous', 'next'];
const windowFields = [...eventFields, 'status', 'reason', 'stage', 'through', 'spendFen', 'orders', 'before', 'after', 'provisional'];
const segmentFields = ['from', 'through', 'durationMs', 'spendFen', 'orders', 'costFen'];
const states = {
  ready: ['ready', '前后均有同期核算。订单回传延迟仍可能影响分段结果。'],
  pending: ['pending', '等待下播并取得下播至少 15 分钟后的实单回执。'],
  coverage: ['unavailable', '关联户操作记录不完整，无法排除同期干扰。'],
  incomplete: ['unavailable', '本场消耗和实单尚未完整核算。'],
  missing: ['unavailable', '操作前后均缺少完整的同期核算读数。'],
  before: ['unavailable', '操作前缺少完整的同期核算读数。'],
  after: ['unavailable', '操作后缺少完整的同期核算读数。'],
  delayed: ['unavailable', '从提交到核实超过 2 分钟，操作生效时间不确定。'],
  edition: ['unavailable', '项目的投放版本待核，暂不参与验证。'],
  spend: ['unavailable', '操作后没有新增消耗，暂不评价实单成本。'],
  observed: ['unavailable', '本场数据已订正，所列时段仅反映当时的观测，不参与验证。'],
  corrected: ['confounded', '本场有订正或累计读数不一致，无法确定分段结果。'],
  interference: ['confounded', '对照时段内还有其他操作或直播中断，无法单独比较。'],
  overlap: ['confounded', '与本场其他操作的对照时段重叠，暂不参与验证。'],
};
const metric = n => Number.isSafeInteger(n) && n >= 0;
const time = n => metric(n) && n > 0 && n <= 8_640_000_000_000_000;
const stage = elapsed => elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
const intersects = (left, right) => left.at < right.until && right.at < left.until;
const validInterval = row => time(row?.at) && time(row.until) && row.at < row.until;
const validRequest = row => !Object.hasOwn(row, 'requestHash') || isFingerprint(row.requestHash);
const delayed = row => row.until - 1 - row.at > tolerance;
const within = (n, max) => metric(n) && (!metric(max) || n <= max);
const sameTotals = (point, session) => point.spendFen === session.sessionSpendFen && point.orderCount === session.orderCount;

function validRoom(session, at) {
  return time(at) && isAccountId(session?.roomId) && isAccountList(session.accountIds) && session.accountIds.length > 0 &&
    !session.demo && !session.conflict && !session.mixed && (session.company === undefined || session.company === 'orgbravo') &&
    time(session.startedAt) && session.startedAt <= at && typeof session.mature === 'boolean' &&
    (session.endedAt === null ? !session.mature : time(session.endedAt) && session.endedAt > session.startedAt &&
      session.endedAt <= at) && [session.sessionSpendFen, session.orderCount].every(value => value === null || metric(value));
}

function matureReceipt(session, at) {
  const {endedAt, ordersAt, observedAt} = session;
  return session.mature && endedAt !== null && at - endedAt >= maturity &&
    (ordersAt === undefined || time(ordersAt) && ordersAt >= endedAt + maturity && ordersAt <= at) &&
    (observedAt === undefined || time(observedAt) && observedAt >= endedAt && observedAt <= at) &&
    (session.status === undefined || session.status === 'END') && session.complete !== false && session.identified !== false &&
    !session.partial && !session.incomplete && !session.ordersPartial && !session.reportRegressed &&
    metric(session.orderCount) && metric(session.sessionSpendFen);
}

function validEvent(row, session, at) {
  if (typeof row.id !== 'string' || !/^[-_a-zA-Z0-9.]{1,128}$/u.test(row.id) || row.roomId !== session.roomId ||
      !session.accountIds.includes(row.accountId) || !isAccountId(row.targetId) ||
      !validInterval(row) || row.at < session.startedAt ||
      row.until > (session.endedAt ?? at + 1) ||
      !['platform', 'manual'].includes(row.source) ||
      !['standard', 'marketing', 'marketingProject', 'task', 'project'].includes(row.edition) ||
      row.source === 'platform' && (row.at % 1000 || row.until !== row.at + 1000) ||
      (row.edition === 'project' || row.edition === 'marketingProject') && row.source !== 'platform') return false;
  const {action, previous, next} = row;
  if (action === 'enable') return previous === false && next === true;
  if (action === 'pause') return previous === true && next === false;
  if (amountAction(action)) return isAmountFen(previous) && isAmountFen(next) && previous !== next;
  return action === 'adjust' && isTaskRate(previous) && isTaskRate(next) &&
    validChange({action, edition: row.edition, rateDelta: next - previous});
}

function cost(spendFen, orders) {
  if (!spendFen || !orders) return null;
  const count = BigInt(orders);
  return Number((BigInt(spendFen) + count / 2n) / count);
}

function segment(left, right, spanMs) {
  if (!left || !right) return null;
  const durationMs = right.through - left.through;
  if (durationMs < spanMs || durationMs > spanMs + tolerance) return null;
  const spendFen = right.spendFen - left.spendFen, orders = right.orderCount - left.orderCount;
  return {from: left.through, through: right.through, durationMs, spendFen, orders, costFen: cost(spendFen, orders)};
}

function validSegment(row, session, at) {
  return hasFields(row, segmentFields, []) && time(row.from) && time(row.through) && row.from >= session.startedAt &&
    row.through <= (session.endedAt ?? at) && row.durationMs === row.through - row.from &&
    row.durationMs >= horizon && row.durationMs <= horizon + tolerance &&
    within(row.spendFen, session.sessionSpendFen) && within(row.orders, session.orderCount) &&
    row.costFen === cost(row.spendFen, row.orders);
}

function possible(row, session, at) {
  const {through, spendFen, orders, before, after} = row;
  if (through === null) {
    if (spendFen !== null || orders !== null || before !== null) return false;
  } else if (!time(through) || through < session.startedAt || through > row.at || row.at - through > tolerance ||
      !within(spendFen, session.sessionSpendFen) || !within(orders, session.orderCount)) return false;
  if (before !== null && (!validSegment(before, session, at) || before.through !== through ||
      before.spendFen > spendFen || before.orders > orders)) return false;
  if (after === null) return true;
  if (!validSegment(after, session, at) || after.from < row.until || after.from - row.until > tolerance) return false;
  return through === null || within(spendFen + after.spendFen, session.sessionSpendFen) &&
    within(orders + after.orders, session.orderCount);
}

function validWindow(row, session, at) {
  if (!hasFields(row, windowFields, []) || !validEvent(row, session, at) || row.provisional !== true ||
      row.stage !== stage(row.at - session.startedAt) || !possible(row, session, at) ||
      !Object.values(states).some(([status, reason]) => row.status === status && row.reason === reason)) return false;
  if (row.status !== 'ready') return true;
  return !session.corrected && matureReceipt(session, at) && row.edition !== 'project' && !delayed(row) &&
    row.before !== null && row.after !== null && row.after.spendFen > 0;
}

export function validOperatorWindow(row, session, at) {
  return validRoom(session, at) && validWindow(row, session, at);
}

export function validOperatorWindows(rows, session, at) {
  if (!Array.isArray(rows) || rows.length > eventLimit || !validRoom(session, at)) return false;
  const ids = new Set();
  for (const row of rows) {
    if (!validWindow(row, session, at) || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  let previous;
  for (const row of rows.filter(item => item.status === 'ready').sort((a, b) => a.at - b.at)) {
    const span = {at: row.before.from, until: row.after.through};
    if (rows.some(other => other !== row &&
        intersects(span, {at: other.before?.from ?? other.at, until: other.after?.through ?? other.until}))) return false;
    if (previous && (previous.spendFen + previous.after.spendFen > row.spendFen - row.before.spendFen ||
        previous.orders + previous.after.orders > row.orders - row.before.orders)) return false;
    previous = row;
  }
  return true;
}

export function validOperatorEvidence(data, session, at) {
  if (!hasFields(data, ['complete', 'interference', 'windows'], []) || typeof data.complete !== 'boolean' ||
      !Array.isArray(data.interference) || !validOperatorWindows(data.windows, session, at) ||
      data.interference.length + data.windows.length > activityLimit) return false;
  for (const item of data.interference) {
    if (!hasFields(item, ['at', 'until'], ['requestHash']) || !validInterval(item) || !validRequest(item) ||
        item.at < session.startedAt || item.until > (session.endedAt ?? at + 1)) return false;
  }
  return data.windows.every(row => row.status !== 'ready' || data.complete &&
    !data.interference.some(item => intersects({at: row.before.from, until: row.after.through}, item)));
}

function validPoint(row, session) {
  const {paired, observedAt, ordersAt, evidenceAt} = row;
  return row.complete === true && !row.ordersPartial && !row.reportRegressed && !row.partial && !row.incomplete &&
    [paired?.firstAt, paired?.through, observedAt, ordersAt, evidenceAt].every(time) &&
    session.startedAt <= paired.firstAt && paired.firstAt <= paired.through && paired.through - paired.firstAt <= minute &&
    (session.accountIds.length > 1 || paired.firstAt === paired.through) &&
    (row.status === 'END' || evidenceAt - paired.firstAt < 5 * minute) &&
    paired.through <= Math.min(observedAt, ordersAt) && Math.max(observedAt, ordersAt) <= evidenceAt &&
    within(paired.spendFen, session.sessionSpendFen) && within(paired.orderCount, session.orderCount) &&
    metric(paired.unmatchedSpendFen) && (row.sessionSpendFen === undefined ||
      within(row.sessionSpendFen, session.sessionSpendFen) && row.sessionSpendFen - paired.spendFen === paired.unmatchedSpendFen) &&
    (row.orderCount === undefined || within(row.orderCount, session.orderCount) && paired.orderCount <= row.orderCount);
}

export function livePauses(orderedFacts, until) {
  const blocks = [];
  let pausedAt, lastPause;
  for (const row of orderedFacts) {
    if (row.status === 'PAUSE') {
      pausedAt = Math.min(pausedAt ?? row.observedAt, row.paired?.firstAt ?? row.observedAt);
      lastPause = Math.max(lastPause ?? 0, row.observedAt);
    } else if (row.status === 'LIVING' && pausedAt && row.observedAt > lastPause) {
      blocks.push({at: pausedAt, until: row.observedAt});
      pausedAt = null;
    }
  }
  if (pausedAt) blocks.push({at: pausedAt, until});
  return blocks;
}

function corrections(session, selected) {
  if (!session.corrected) return session.receiptCorrected || session.revision || session.revisedAt ||
    selected.some(row => row.corrected || row.revisedAt || row.revision) ? null : [];
  if (session.corrected !== true || session.status !== 'END' || !session.complete) return null;
  if (typeof session.receiptCorrected === 'boolean') {
    const changes = selected.filter(row => row.corrected);
    if (!changes.length && !session.receiptCorrected || changes.some(row => row.corrected !== true ||
        !row.paired || row.revisedAt !== row.evidenceAt || !['LIVING', 'PAUSE'].includes(row.status))) return null;
    return changes;
  }
  // 本机订正标记会延续到后续读数，只有完整的版本序列才能定位每次变化。
  const changes = [];
  for (const row of selected) {
    if (row.revision === changes.length + 1 && row.revisedAt === row.evidenceAt && time(row.revisedAt)) changes.push(row);
    if (row.revision !== changes.length || row.corrected !== (changes.length > 0) ||
        row.revisedAt !== (changes.at(-1)?.evidenceAt ?? null)) return null;
  }
  return changes.length && session.revision === changes.length && session.revisedAt === changes.at(-1).evidenceAt ?
    changes : null;
}

export function operatorReadingInScope(row, accounts) {
  return (row.company === undefined || row.company === 'orgbravo') &&
    (row.accountId === undefined || accounts.has(row.accountId)) &&
    (row.accountIds === undefined || isAccountList(row.accountIds) && row.accountIds.length === accounts.size &&
      row.accountIds.every(id => accounts.has(id)));
}

function readings(session, facts, at, blocks) {
  const {roomId, binding, startedAt, endedAt, evidenceAt} = session;
  if (!time(evidenceAt) || evidenceAt > at) return null;
  const accounts = new Set(session.accountIds);
  const selected = facts.filter(row => row?.roomId === roomId && row.binding === binding && row.startedAt === startedAt &&
    row.evidenceAt <= evidenceAt && operatorReadingInScope(row, accounts)).sort((a, b) => a.evidenceAt - b.evidenceAt);
  const changes = corrections(session, selected);
  if (!changes) return null;
  let points = [];
  const runs = [{after: 0, points}];
  for (const row of selected) {
    if (row.reportRegressed || row.paired && !validPoint(row, session)) return null;
    if ((row.status === 'PAUSE' || row.status === 'LIVING') &&
        (!time(row.observedAt) || !time(row.evidenceAt) || row.observedAt < startedAt || row.observedAt > row.evidenceAt)) return null;
    if (row === changes[runs.length - 1]) {
      if (row.evidenceAt <= runs.at(-1).after) return null;
      points = [];
      runs.push({after: row.evidenceAt, affectedAt: row.paired?.firstAt ?? row.evidenceAt, points});
      continue;
    }
    if (!row.paired) continue;
    const {firstAt, through, spendFen, orderCount} = row.paired;
    if (row.status === 'END' || endedAt !== null && through >= endedAt) {
      const superseded = row.status === 'END' && changes.at(-1)?.status === 'END' && row.evidenceAt < session.revisedAt;
      if (through !== endedAt || !sameTotals(row.paired, session) && !superseded) return null;
      continue;
    }
    if (!['LIVING', 'PAUSE'].includes(row.status)) return null;
    if (firstAt <= runs.at(-1).after) continue;
    const prior = points.at(-1);
    if (prior && (through < prior.through || spendFen < prior.spendFen || orderCount < prior.orderCount ||
        (through === prior.through || row.evidenceAt === prior.evidenceAt) &&
        (through !== prior.through || firstAt !== prior.firstAt || spendFen !== prior.spendFen ||
          orderCount !== prior.orderCount))) return null;
    if (through !== prior?.through) points.push({firstAt, through, spendFen, orderCount, evidenceAt: row.evidenceAt});
  }
  blocks.push(...livePauses(selected, endedAt ?? at + 1));
  if (endedAt !== null && session.complete) {
    if (!validPoint(session, session) || session.paired.firstAt !== endedAt || session.paired.through !== endedAt ||
        session.paired.unmatchedSpendFen !== 0 || !sameTotals(session.paired, session)) return null;
    if (!session.receiptCorrected && endedAt > runs.at(-1).after) points.push({...session.paired, evidenceAt});
  }
  return runs;
}

export function recentPairedEvidence(session, facts, at, breakAt) {
  const recent = [], trends = [];
  const result = {recent, trends};
  if (!Array.isArray(facts) || !validRoom(session, at) || session.corrected || session.status !== 'LIVING' ||
      !session.identified || !validPoint(session, session)) return result;
  const basis = session.paired;
  if (basis.unmatchedSpendFen || basis.orderCount !== session.orderCount || at - basis.through > tolerance) return result;
  const blocks = [];
  const points = readings(session, facts, at, blocks)?.[0].points;
  const latest = points?.at(-1);
  if (!latest || latest.through !== basis.through || latest.firstAt !== basis.firstAt || !sameTotals(latest, session)) return result;
  const accounts = new Set(session.accountIds);
  if (points.some((point, i) => i && point.firstAt < points[i - 1].firstAt)) return result;
  let interrupted = breakAt ?? 0;
  for (const row of facts) {
    if (row?.roomId !== session.roomId || row.evidenceAt > session.evidenceAt) continue;
    if (!row.paired || !row.identified || !row.accountIds || row.binding !== session.binding ||
        row.startedAt !== session.startedAt || !operatorReadingInScope(row, accounts) || row.awemeId !== session.awemeId || row.anchorId !== session.anchorId ||
        row.learningKey !== session.learningKey || row.mixed || row.conflict || row.demo) {
      if (!time(row.evidenceAt)) return result;
      interrupted = Math.max(interrupted, row.evidenceAt);
    }
  }
  function endingAt(right, spanMs) {
    const left = points.findLast(row => row.through <= right.through - spanMs);
    if (!left || left.firstAt <= interrupted || blocks.some(row => intersects({at: left.firstAt, until: right.through}, row))) return;
    return segment(left, right, spanMs);
  }
  for (const minutes of [5, 10, 20]) {
    const item = endingAt(latest, minutes * minute);
    if (!item) continue;
    trends.push({minutes, ...item});
    if (minutes * minute === horizon) {
      recent.push(item);
      const previous = endingAt(points.findLast(row => row.through === item.from), horizon);
      if (previous) recent.push(previous);
    }
  }
  return result;
}

export function recentPairedWindows(session, facts, at) {
  return recentPairedEvidence(session, facts, at).recent;
}

function comparison(event, session, points, spanMs) {
  // 提交与核实之间的分户采样可能横跨动作，不计入任一侧。
  let pre, left, before = null, after = null;
  let start = 0, finish = 0;
  for (const point of points) {
    if (point.through < event.at - tolerance) continue;
    if (point.through > event.until + tolerance) break;
    if (point.evidenceAt <= event.at) {
      while (points[start + 1]?.through <= point.through - spanMs) start++;
      const candidate = segment(points[start], point, spanMs);
      if (!before || candidate) pre = point;
      if (candidate) {
        left = points[start];
        before = candidate;
      }
    }
    if (point.firstAt < event.until) continue;
    while (points[finish]?.through < point.through + spanMs) finish++;
    after = segment(point, points[finish], spanMs);
    if (after) break;
  }
  const row = {...event, stage: stage(event.at - session.startedAt), through: pre?.through ?? null,
    spendFen: pre?.spendFen ?? null, orders: pre?.orderCount ?? null, before, after, provisional: true};
  return {row, at: before ? left.firstAt : pre?.firstAt ?? event.at, until: after?.through ?? event.until};
}

function stateOf(item, group, blocks, session, complete, comparable, at) {
  const {row} = item;
  if (!comparable) return row.before || row.after ? states.observed : states.corrected;
  if (!complete) return states.coverage;
  if (delayed(row)) return states.delayed;
  if (blocks.some(block => intersects(item, block)) ||
      group.some(other => item !== other && intersects(item, other.row))) return states.interference;
  if (group.some(other => item !== other && intersects(item, other))) return states.overlap;
  if (session.endedAt === null || !session.mature) return states.pending;
  if (!matureReceipt(session, at)) return states.incomplete;
  if (!row.before && !row.after) return states.missing;
  if (!row.before) return states.before;
  if (!row.after) return states.after;
  if (row.edition === 'project') return states.edition;
  if (!row.after.spendFen) return states.spend;
  return states.ready;
}

function prepareEvidence({session, facts, events, interference, complete, at}, historical) {
  if (!validRoom(session, at) || session.identified !== true || typeof session.binding !== 'string' ||
      !session.binding || !Array.isArray(facts) ||
      !Array.isArray(events) || events.length > eventLimit || !Array.isArray(interference) ||
      events.length + interference.length > activityLimit) return {windows: () => [], complete: false, interference: []};
  const unique = new Map(), blocks = [];
  let covered = complete === true;
  for (const row of events) {
    if (!row || !validEvent(row, session, at)) {
      covered = false;
      continue;
    }
    const event = Object.fromEntries(eventFields.map(key => [key, row[key]]));
    if (unique.has(event.id) && !isDeepStrictEqual(unique.get(event.id), event)) {
      unique.set(event.id, null);
      covered = false;
    } else unique.set(event.id, event);
  }
  const paused = [];
  const runs = readings(session, facts, at, paused);
  const latest = runs?.at(-1);
  const comparable = !!latest && (!session.corrected || historical && !session.receiptCorrected &&
    latest.after > 0 && latest.after < session.endedAt);
  for (const item of [...interference, ...paused]) {
    if (!validInterval(item)) {
      covered = false;
      continue;
    }
    const start = Math.max(session.startedAt, item.at), until = Math.min(session.endedAt ?? at + 1, item.until);
    const block = {at: start, until};
    if (!validRequest(item)) covered = false;
    else if (Object.hasOwn(item, 'requestHash')) block.requestHash = item.requestHash;
    if (start < until) blocks.push(block);
  }
  if (blocks.length + events.length > activityLimit) {
    covered = false;
    blocks.length = 0;
  }
  const operations = [...unique.values()].filter(Boolean).map(event => {
    const run = runs?.findLast(row => row.after < event.at);
    const points = historical || run === latest ? run?.points : null;
    return {event, points: points ?? [], comparable: comparable && run === latest};
  });
  function windows(spanMs) {
    const group = operations.map(item => ({
      ...comparison(item.event, session, item.points, spanMs), comparable: item.comparable,
    }));
    return group.map(item => {
      const [status, reason] = stateOf(item, group, blocks, session, covered, item.comparable, at);
      return {...item.row, status, reason};
    });
  }
  return {windows, complete: covered && comparable, interference: blocks};
}

function evidence(input, historical) {
  const {windows, complete, interference} = prepareEvidence(input, historical);
  return {windows: windows(horizon), complete, interference};
}

export function historicalActionWindows(input) {
  const {windows, complete} = prepareEvidence(input, true);
  if (!complete) return [];
  return [10, 20, 30].flatMap(minutes => windows(minutes * minute)
    .filter(row => row.status === 'ready').map(row => ({...row, minutes})));
}

export const historicalEvidence = input => evidence(input, true);
export const operatorEvidence = input => evidence(input, false);
export const operatorWindows = input => operatorEvidence(input).windows;

export {validRoom as validOperatorRoom, matureReceipt, readings as operatorReadings, comparison as operatorComparison,
  segment as operatorSegment, tolerance as operatorToleranceMs, intersects, validInterval, validRequest, delayed};
