import {preSettlement} from './decision-local.mjs';

const minute = 60_000;
const tolerance = 2 * minute;
const fresh = 5 * minute;
const horizons = [3, 5, 10];
const metric = n => Number.isSafeInteger(n) && n >= 0;
const time = n => metric(n) && n > 0 && n <= 8_640_000_000_000_000;
const recent = (through, at) => time(through) && through <= at && at - through <= tolerance;
const measured = (p, key) => metric(p?.spendFen) && metric(p[key]) && !(key === 'orders' ? 'payments' in p : 'orders' in p);

function measure(room) {
  if (room.company === 'orgalpha' || !room.company && room.orderAnalysis) {
    const a = room.orderAnalysis;
    if (a && (a.source !== undefined && a.source !== 'ad' || a.scope !== undefined && a.scope !== 'room')) return null;
    return 'payments';
  }
  return !room.company || room.company === 'orgbravo' ? 'orders' : null;
}

function sameRoom(row, room, key) {
  if (key === 'orders') return row.roomId === room.roomId && row.binding === room.binding && row.startedAt === room.startedAt;
  return (row.roomId === undefined || row.roomId === room.roomId) &&
    (row.binding === undefined || row.binding === room.binding) && (row.startedAt === undefined || row.startedAt === room.startedAt);
}

function sample(row, room, key) {
  const paired = key === 'orders';
  const p = paired ? row.paired : row;
  const firstAt = paired ? p?.firstAt : p.firstAt ?? p.through;
  const count = paired ? p?.orderCount : p.payments;
  if (!time(firstAt) || firstAt < room.startedAt || !time(p.through) || p.through < firstAt || p.through - firstAt > minute ||
      p.through >= room.endedAt || p.through > row.evidenceAt || row.evidenceAt - firstAt >= fresh ||
      !metric(p.spendFen) || !metric(count) || row.incomplete || row.partial || row.complete === false) return null;
  if (paired && (row.status !== 'LIVING' || row.complete !== true || row.ordersPartial ||
      room.accountIds?.length === 1 && p.through !== firstAt ||
      ![row.observedAt, row.ordersAt].every(t => time(t) && t >= p.through && t <= row.evidenceAt) ||
      !metric(p.unmatchedSpendFen) || row.sessionSpendFen !== undefined &&
        (!metric(row.sessionSpendFen) || row.sessionSpendFen - p.spendFen !== p.unmatchedSpendFen) ||
      row.orderCount !== undefined && (!metric(row.orderCount) || row.orderCount < count))) return null;
  return {firstAt, through: p.through, evidenceAt: row.evidenceAt, spendFen: p.spendFen, [key]: count};
}

function lookback(points, right, key) {
  const windows = [];
  let i = points.length - 2;
  for (const minutes of horizons) {
    const target = right.through - minutes * minute;
    while (i >= 0 && points[i].through > target) i--;
    if (i < 0) break;
    const left = points[i];
    if (target - left.through > tolerance) continue;
    windows.push({minutes, from: left.through, through: right.through,
      spendFen: right.spendFen - left.spendFen, [key]: right[key] - left[key]});
  }
  return windows;
}

export function decisionCheckpoints({changes, checkpoints, at}, window, key) {
  const during = window?.during;
  if (!time(at) || changes[0]?.at !== at || !Array.isArray(checkpoints) ||
      !checkpoints.length || checkpoints.length >= changes.length ||
      !measured(during, key) || !time(during.from) || !time(during.through) ||
      during.from !== window.before?.through || during.through !== window.after?.from) return [];
  let prior = {step: 1, through: during.from, spendFen: 0, [key]: 0};
  for (const p of checkpoints) {
    if (!measured(p, key) || !metric(p.step) || p.step <= prior.step || p.step > changes.length) return [];
    const when = changes[p.step - 1]?.at;
    if (!time(when) || !recent(p.through, when) || p.through < at || p.through <= prior.through ||
        p.through > during.through || p.spendFen < prior.spendFen || p.spendFen > during.spendFen ||
        p[key] < prior[key] || p[key] > during[key]) return [];
    prior = p;
  }
  return checkpoints;
}

// 旧快照只保存了首笔前的区间、后续相对该区间终点的增量，无法恢复整场累计。
function historical(result, episode, room, key) {
  if (episode.complete !== true || !Array.isArray(episode.windows)) return;
  const {step, at} = result;
  if (at === episode.at) {
    for (const minutes of horizons) {
      const w = episode.windows.find(item => item?.minutes === minutes);
      const p = w?.before;
      if (w?.status !== 'ready' || !measured(p, key) || !recent(p.through, at) || !time(p.from) || p.from < room.startedAt ||
          !recent(p.from, p.through - minutes * minute) || room.interruptions?.some(b => b.at <= at && b.until > p.from)) continue;
      result.windows.push({minutes, from: p.from, through: p.through, spendFen: p.spendFen, [key]: p[key]});
    }
    if (result.windows.length) result.status = 'window';
    return;
  }
  const primary = episode.windows.find(w => w?.minutes === episode.primary);
  const from = primary?.before?.through;
  if (!recent(from, episode.at) || from < room.startedAt || primary.status === 'corrected' ||
      room.interruptions?.some(b => b.at <= at && b.until > from)) return;
  const p = decisionCheckpoints(episode, primary, key).find(item => item.step === step);
  if (!p) return;
  result.status = 'checkpoint';
  result.checkpoint = {from, through: p.through, spendFen: p.spendFen, [key]: p[key]};
}

function stepsFor({room, episode, facts, at}, settlement) {
  if (!time(at) || !time(room?.startedAt) || !time(room.endedAt) || !Array.isArray(episode?.changes) ||
      episode.roomId !== undefined && episode.roomId !== room.roomId || room.demo || room.conflict || room.mixed ||
      room.overlap || room.adConflict || room.identified === false || room.adEligible === false) return [];
  const key = measure(room);
  const company = key === 'payments' ? 'orgalpha' : 'orgbravo';
  if (episode.company !== undefined && episode.company !== company) return [];
  const breaks = room.interruptions ?? [];
  if (!key || !Array.isArray(breaks) || breaks.some(b => !time(b?.at) || !time(b.until) || b.at >= b.until)) return [];
  const history = !settlement && (facts === undefined || Array.isArray(facts) && !facts.length);
  const limit = Math.min(at, room.evidenceAt ?? at, room.availableAt ?? at);
  const rows = (Array.isArray(facts) ? facts : []).filter(r => time(r?.evidenceAt) && r.evidenceAt <= limit &&
    (r.company === undefined || r.company === company) && sameRoom(r, room, key)).sort((a, b) => a.evidenceAt - b.evidenceAt);
  const pauses = breaks.toSorted((a, b) => a.at - b.at);
  const boundary = room.operatorCorrectionFrom;
  let corrected = !!room.reportRegressed || boundary !== undefined &&
    (!time(boundary) || boundary < room.startedAt || boundary > room.endedAt) ||
    !settlement && !boundary && (room.receiptCorrected || !history && room.corrected && !rows.some(r => r.corrected));
  const points = [], steps = [];
  let cursor = 0, pause = 0, resume = 0, previous, paused = false;
  for (const [i, change] of episode.changes.entries()) {
    const when = change?.at;
    if (when > at) break;
    if (!time(when) || when < room.startedAt || when >= room.endedAt || when < steps.at(-1)?.at) return [];
    const result = {step: i + 1, at: when, metric: key, status: 'missing', cumulative: null, windows: [], checkpoint: null};
    steps.push(result);
    while (pauses[pause]?.at <= when) {
      resume = Math.max(resume, pauses[pause++].until);
      points.length = 0;
    }
    while (rows[cursor]?.evidenceAt <= when) {
      const row = rows[cursor++];
      corrected ||= !!(row.corrected || row.reportRegressed || row.revisedAt);
      if (row.status === 'PAUSE') {
        paused = true;
        points.length = 0;
        continue;
      }
      if (paused && row.status === 'LIVING') {
        paused = false;
        resume = Math.max(resume, row.observedAt);
      }
      if (row.paired === null && key === 'orders') continue;
      const point = sample(row, room, key);
      if (!point) {
        points.length = 0;
        continue;
      }
      if (previous) {
        const gap = point.through - previous.through;
        corrected ||= gap < 0 || point.spendFen < previous.spendFen || point[key] < previous[key] ||
          !gap && (point.spendFen !== previous.spendFen || point[key] !== previous[key] || point.firstAt !== previous.firstAt) ||
          gap > 0 && point.evidenceAt === previous.evidenceAt;
        if (gap >= fresh) points.length = 0;
        if (!gap) continue;
      }
      previous = point;
      if (point.firstAt >= resume && !paused) points.push(point);
    }
    const latest = points.at(-1);
    if (corrected || when >= boundary) result.status = 'corrected';
    else if (paused || when < resume) result.status = 'interrupted';
    else if (history && (room.availableAt ?? at) <= at && (room.evidenceAt ?? at) <= at) historical(result, episode, room, key);
    else if (resume && !latest) result.status = 'interrupted';
    else if (latest && !recent(latest.through, when)) result.status = 'stale';
    else if (latest) {
      result.status = 'observed';
      result.cumulative = {...latest};
      result.windows = lookback(points, latest, key);
    }
  }
  return steps;
}

export function decisionSteps(input) {
  return stepsFor(input, false);
}

export function decisionProcess(input) {
  const settlement = preSettlement(input.room);
  return stepsFor(input, settlement).map(step => {
    const recovered = settlement && step.cumulative !== null;
    const basis = recovered ? 'preSettlement' : step.cumulative ? 'current' : 'unavailable';
    return {...step, recovered, basis};
  });
}
