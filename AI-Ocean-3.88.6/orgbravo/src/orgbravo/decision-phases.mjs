import {isDeepStrictEqual} from 'node:util';
import {gradeDecision} from './decision-grade.mjs';
import {decisionProcess} from './decision-steps.mjs';

const minute = 60_000;
const tolerance = 2 * minute;
const horizons = [3, 5, 10, 20, 30];
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = n => count(n) && n > 0 && n <= 8_640_000_000_000_000;
const measured = (p, key) => count(p?.spendFen) && count(p[key]) && !(key === 'orders' ? 'payments' in p : 'orders' in p);
const labels = {budget: ['减预算', '加预算'], bid: ['降价', '提价'], adjust: ['下调溢价', '上调溢价'],
  enable: ['开启', '开启'], pause: ['暂停', '暂停']};
const effects = {positive: '改善', negative: '走弱', neutral: '持平', conflict: '各窗有分歧'};

function validMove(c) {
  if (!time(c?.at) || !['manual', 'platform'].includes(c.source) ||
      !['standard', 'marketing', 'marketingProject', 'task', 'project'].includes(c.edition)) return false;
  const {action, previous, next} = c;
  if (action === 'enable') return previous === false && next === true;
  if (action === 'pause') return previous === true && next === false;
  return ['budget', 'bid', 'adjust'].includes(action) && previous !== next &&
    [previous, next].every(n => count(n) && n > 0 && (action !== 'adjust' || n < 100));
}

function eligible(room, episode, steps, grade, key) {
  const changes = episode?.changes;
  const boundary = room?.operatorCorrectionFrom;
  if (!time(room?.startedAt) || !time(room.endedAt) || room.demo || room.conflict || room.mixed || room.overlap ||
      room.adConflict || room.adEligible === false || room.identified === false || room.reportRegressed ||
      room.incomplete || room.partial || room.ordersPartial || room.complete === false || room.mature === false ||
      room.settled === false || room.historyOnly && room.corrected || grade?.signals?.basis === 'preSettlement' ||
      room.status !== undefined && room.status !== 'END' ||
      (room.corrected || room.receiptCorrected || episode?.corrected || boundary !== undefined) &&
        (!time(boundary) || boundary < room.startedAt || boundary > room.endedAt)) return false;
  const company = key === 'orders' ? 'orgbravo' : 'orgalpha';
  const a = room.orderAnalysis;
  if (room.company !== undefined && room.company !== company || episode?.company !== undefined && episode.company !== company ||
      episode?.roomId !== undefined && episode.roomId !== room.roomId || a && (key !== 'payments' || a.source !== 'ad' ||
        a.scope !== 'room') || key === 'payments' && room.paired) return false;
  return Array.isArray(changes) && changes.length >= 2 && changes.length <= 128 &&
    Array.isArray(steps) && steps.length === changes.length && episode.complete === true && !episode.ambiguousPause &&
    episode.ownerEvidence === undefined && !episode.closing && grade?.level !== 'closing' &&
    !['managed', 'closing'].includes(episode.strategy) && episode.reason?.code !== 'closing' &&
    changes.some(c => c?.action !== 'pause') && changes.every((c, i) => validMove(c) &&
      c.source === changes[0].source && c.at >= (i ? changes[i - 1].at : room.startedAt) &&
      steps[i]?.step === i + 1 && steps[i].at === c.at && steps[i].metric === key &&
      !steps[i].recovered && steps[i].basis !== 'preSettlement') &&
    changes[0].at === episode.at && changes.at(-1).at < room.endedAt - 10 * minute &&
    time(episode.until) && episode.until >= changes.at(-1).at && episode.until <= room.endedAt &&
    Array.isArray(room.interruptions ?? []) && (room.interruptions ?? []).every(b => time(b?.at) && time(b.until) && b.at < b.until);
}

function coverage(room, facts, key) {
  const rows = (facts ?? []).filter(r => time(r?.evidenceAt) &&
    (r.roomId === room.roomId || key === 'payments' && r.roomId === undefined) &&
    (r.startedAt === room.startedAt || key === 'payments' && r.startedAt === undefined) &&
    (r.binding === room.binding || key === 'payments' && r.binding === undefined)).sort((a, b) => a.evidenceAt - b.evidenceAt);
  return (from, through, knownAt) => {
    if (room.interruptions?.some(b => b.at <= through && b.until > from)) return false;
    if (!facts?.length) return true;
    if (!rows.length) return false;
    let last = from;
    for (const row of rows) {
      if (row.evidenceAt > knownAt) break;
      if (row.evidenceAt < from) continue;
      const p = key === 'orders' ? row.paired : row;
      if (row.status === 'PAUSE' && row.observedAt <= through || row.interruptedAt <= through && row.observedAt > from ||
          (row.corrected || row.revisedAt || row.reportRegressed) && (p?.firstAt ?? p?.through ?? row.evidenceAt) <= through) return false;
      if (!p || p.through < from || p.through > through) continue;
      if (!time(p.through) || !count(p.spendFen) || !count(key === 'orders' ? p.orderCount : p.payments) ||
          row.partial || row.incomplete || row.complete === false || row.ordersPartial || p.through > row.evidenceAt ||
          p.through < last || p.through - last >= 5 * minute) return false;
      last = p.through;
    }
    return through - last < 5 * minute;
  };
}

function point(step, room, key) {
  const p = step.cumulative;
  if (step.status !== 'observed' || step.at >= room.operatorCorrectionFrom || !measured(p, key) ||
      !time(p.firstAt) || !time(p.through) ||
      !time(p.evidenceAt) || p.firstAt < room.startedAt || p.firstAt > p.through || p.through - p.firstAt > minute ||
      p.through > p.evidenceAt || p.evidenceAt > Math.min(step.at, room.evidenceAt ?? step.at, room.availableAt ?? step.at) ||
      step.at - p.through > tolerance) return null;
  return p;
}

function lookback(step, p, room, key) {
  if (!p || !Array.isArray(step.windows)) return null;
  const w = step.windows.filter(w => measured(w, key) && [3, 5, 10].includes(w.minutes) &&
    time(w.from) && w.from >= room.startedAt && w.through === p.through && w.spendFen <= p.spendFen && w[key] <= p[key] &&
    w.through - w.from >= w.minutes * minute && w.through - w.from <= w.minutes * minute + tolerance &&
    !room.interruptions?.some(b => b.at <= step.at && b.until > w.from)).sort((a, b) => b.minutes - a.minutes)[0];
  return w ? {minutes: w.minutes, from: w.from, through: w.through, evidenceAt: p.evidenceAt,
    spendFen: w.spendFen, [key]: w[key]} : null;
}

// 两个决策时点各自已回传的累计差，不能用第二笔前的滚动窗口或整组期间值替代。
function delta(previous, left, right, key, continuous) {
  if (!left || !right || right.firstAt < previous.lastAt || right.through <= left.through ||
      right.evidenceAt <= left.evidenceAt || right.spendFen < left.spendFen || right[key] < left[key] ||
      !continuous(left.firstAt, right.through, right.evidenceAt)) return null;
  return {fromStep: previous.step, from: left.through, through: right.through,
    fromEvidenceAt: left.evidenceAt, evidenceAt: right.evidenceAt,
    spendFen: right.spendFen - left.spendFen, [key]: right[key] - left[key]};
}

function groupResult(room, episode, grade, key, continuous) {
  const {windows, primary, until, changes} = episode;
  if (!Array.isArray(windows) || !horizons.includes(primary) || windows.some(w => !horizons.includes(w?.minutes)) ||
      new Set(windows.map(w => w.minutes)).size !== windows.length) return;
  const w = windows.find(w => w.minutes === primary);
  if (!['ready', 'uncertain', 'interference'].includes(w?.status)) return;
  const {before, during, after} = w;
  const knownAt = Math.min(room.availableAt ?? room.endedAt, room.evidenceAt ?? room.endedAt);
  if (![before, during, after].every(p => measured(p, key) && time(p.from) && time(p.through) && p.from < p.through) ||
      before.from < room.startedAt || before.through > episode.at || episode.at - before.through > tolerance ||
      before.through - before.from < primary * minute || before.through - before.from > primary * minute + tolerance ||
      before.through !== during.from || after.from !== during.through || after.from < until || after.from - until > tolerance ||
      after.through > Math.min(room.endedAt, knownAt) || after.through >= room.operatorCorrectionFrom ||
      changes.some(c => c.action === 'pause') && after.through > room.endedAt - 10 * minute ||
      after.through - after.from < primary * minute || after.through - after.from > primary * minute + tolerance ||
      !continuous(during.from, after.through, knownAt)) return;
  const copy = p => ({from: p.from, through: p.through, spendFen: p.spendFen, [key]: p[key]});
  const rated = w.status === 'ready' && Object.hasOwn(effects, grade?.level) &&
    isDeepStrictEqual(gradeDecision(room, episode), grade);
  return {during: copy(during), after: {...copy(after), minutes: primary, status: w.status, level: rated ? grade.level : 'watch'}};
}

export function decisionPhases({room, episode, steps, facts, grade}) {
  const key = room?.company === 'orgalpha' || !room?.company && room?.orderAnalysis ? 'payments' : 'orders';
  if (!eligible(room, episode, steps, grade, key) || facts !== undefined && !Array.isArray(facts)) return [];
  const continuous = coverage(room, facts, key);
  const checked = facts?.length ? decisionProcess({room, episode, facts, at: room.endedAt}) : steps;
  const phases = [];
  let prior;
  for (const [i, change] of episode.changes.entries()) {
    const {at, edition, action, previous, next} = change;
    const last = phases.at(-1);
    // 不足最短观察窗的一串操作只记一次基线，仍保留每笔的时间和方向。
    if (!last || at - last.lastAt >= 3 * minute) {
      const step = steps[i];
      const p = isDeepStrictEqual(step.cumulative, checked[i]?.cumulative) &&
        isDeepStrictEqual(step.windows, checked[i]?.windows) ? point(step, room, key) : null;
      phases.push({step: i + 1, at, metric: key, changes: [], before: lookback(step, p, room, key),
        sincePrevious: delta(last, prior, p, key, continuous)});
      prior = p;
    }
    const phase = phases.at(-1);
    phase.lastStep = i + 1;
    phase.lastAt = at;
    phase.changes.push({at, edition, action, previous, next});
  }
  Object.assign(phases.at(-1), groupResult(room, episode, grade, key, continuous));
  return phases.some(p => p.before || p.sincePrevious || p.after) ? phases : [];
}

function span(ms) {
  if (ms < 1000) return '不足1秒';
  if (ms < minute) return Math.round(ms / 1000) + '秒';
  return (ms % minute ? '约' : '') + Math.round(ms / minute) + '分钟';
}

export function phaseSummary(phases) {
  if (!Array.isArray(phases) || !phases.length) return '';
  const first = phases[0], last = phases.at(-1);
  const key = first?.metric;
  if (!['orders', 'payments'].includes(key) || phases.some(p => p?.metric !== key || !Array.isArray(p.changes) ||
      !p.changes.length || !p.changes.every(c => Object.hasOwn(labels, c?.action)) || !count(p.step) ||
      !count(p.lastStep) || !time(p.at) || !time(p.lastAt))) return '';
  const changes = phases.flatMap(p => p.changes);
  const names = [...new Set(changes.map(c => labels[c.action][Number(c.next > c.previous)]))];
  const motion = names.length <= 2 ? names.join('、') : '组合调整';
  const gap = last.lastAt - first.at;
  const title = changes.length + '笔' + motion + (gap ? '，首末相隔' + span(gap) : '，同一时刻') + '。';
  const measure = key === 'orders' ? '实单' : '广告归因付费';
  const figures = p => (p.spendFen / 100).toFixed(2).replace(/\.00$/u, '') + '元、' + p[key] + (key === 'orders' ? '单' : '次');
  const before = measured(first.before, key) && horizons.includes(first.before.minutes) ?
    '首笔前约' + first.before.minutes + '分钟' + figures(first.before) + '。' : '';
  const after = last.after;
  const result = measured(after, key) && horizons.includes(after.minutes) ? '整组末笔后约' + after.minutes +
    '分钟' + figures(after) + (Object.hasOwn(effects, after.level) ? '，' + effects[after.level] : '') + '。' :
    '整组末笔后读数不足。';
  const caution = (changes.some(c => c.edition === 'project') ? '版别待核，' :
    after?.status === 'interference' ? '同期有干扰，' : '') + '不能单笔归因。';
  const rows = phases.filter(p => measured(p.sincePrevious, key) && count(p.sincePrevious.fromStep));
  const change = p => '第' + p.step + '笔前较第' + p.sincePrevious.fromStep + '笔前新增' + figures(p.sincePrevious);
  const during = measured(last.during, key) ? '整组期间含采样间隔' + figures(last.during) + '。' : '';
  const gaps = rows.length < phases.length - 1;
  const needTotal = gaps || during && rows.reduce((n, p) => n + p.sincePrevious[key], 0) !== last.during?.[key];
  const detail = rows.length ? rows.map(change).join('，') + '。' + (needTotal ? during || '部分笔间缺数。' : '') :
    (phases.length === 1 ? '密集操作合看。' : '笔间读数不足。') + during;
  const brief = rows.length ? change(rows.at(-1)) + '。' + (during || (gaps ? '部分笔间缺数。' : '')) : detail;
  const render = content => title + '按整场消耗和' + measure + '看，' + content + result + caution;
  const compact = title + (key === 'orders' ? '整场消耗和实单，' : '消耗和归因付费，') +
    brief.replace('整组期间', '期间').replace('新增', '增') + result + caution;
  const text = [before + detail, detail, brief].map(render).find(s => s.length <= 100) ?? compact;
  return /\d{7}/u.test(text) ? '' : text;
}
