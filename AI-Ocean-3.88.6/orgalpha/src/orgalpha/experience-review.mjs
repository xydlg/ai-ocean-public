import {agentInsights} from './agent-insights.mjs';
import {matureAdSession} from './ad-knowledge.mjs';
import {reviewActions} from './experience-patterns.mjs';
import {learningOpening} from './learning-policy.mjs';
import {adReadings, operatorToleranceMs} from './operator-window-ad.mjs';

const minute = 60_000;
const stageNames = {opening: '开场', steady: '中段', late: '尾段'};
const stageTimes = {opening: '前 30 分钟', steady: '第 30 至 120 分钟', late: '满 120 分钟后'};
const actions = {enable: '开启', pause: '暂停', adjust: '调整溢价', budget: '调整预算', bid: '调整出价'};
const hours = {night: '0 至 6', morning: '6 至 12', afternoon: '12 至 18', evening: '18 至 24'};
const duration = room => room.endedAt - room.startedAt;
const totals = room => ({spendFen: room.orderAnalysis.spendFen, payments: room.orderAnalysis.count, durationMs: duration(room)});
const minutes = ms => ms < minute ? '不足 1 分钟' : `约 ${Math.round(ms / minute)} 分钟`;
const rounded = (n, d) => (n + d / 2n) / d;
const cost = ({spendFen, payments}) => spendFen && payments ? Number(rounded(BigInt(spendFen), BigInt(payments))) : null;
const yuan = fen => `${BigInt(fen) / 100n}.${String(BigInt(fen) % 100n).padStart(2, '0')} 元`;
const approximate = fen => fen ? `约 ${yuan(fen)}` : '不足 0.01 元';
const price = row => approximate(cost(row));
const hourly = row => approximate(rounded(BigInt(row.spendFen) * 3_600_000n, BigInt(row.durationMs)));
const tenth = n => n ? `${n / 10n}.${n % 10n}` : '不足 0.1';
const pace = row => row.payments ? tenth(rounded(BigInt(row.payments) * 36_000_000n, BigInt(row.durationMs))) : '0';
const costDiff = (a, b) => BigInt(a.spendFen) * BigInt(b.payments) - BigInt(b.spendFen) * BigInt(a.payments);
const paceDiff = (a, b) => BigInt(a.payments) * BigInt(b.durationMs) - BigInt(b.payments) * BigInt(a.durationMs);
function result(row) {
  const amount = `消耗 ${yuan(row.spendFen)}，广告归因付费 ${row.payments} 次`;
  const unit = row.payments && row.spendFen ? `每次付费${price(row)}` : row.payments ? '无同期消耗' : '无归因付费时不计算成本';
  return `${amount}，${unit}${row.payments ? '，平均每小时 ' + pace(row) + ' 次' : ''}。`;
}

function change(delta, unit) {
  if (!delta) return '持平';
  return (delta > 0 ? '多 ' : '少 ') + (unit === '元' ? yuan(Math.abs(delta)) : Math.abs(delta) + ' 次');
}

function comparison(row, prior) {
  if (!prior) return '开播前暂无已核实的同组历史场次。';
  const delta = `与同组上一可比场（${minutes(prior.durationMs)}）相比，消耗${change(row.spendFen - prior.spendFen, '元')}，` +
    `广告归因付费${change(row.payments - prior.payments, '次')}`;
  if (!prior.payments) return delta + '，上场没有归因付费。';
  if (!row.payments || !row.spendFen || !prior.spendFen) return delta + '。';
  const diff = costDiff(row, prior);
  if (diff === 0n) return delta + '，每次付费成本持平。';
  const rate = rounded((diff > 0n ? diff : -diff) * 1000n, BigInt(prior.spendFen) * BigInt(row.payments));
  return delta + `，每次付费成本${diff > 0n ? '上升' : '下降'}${rate ? ' ' : ''}${tenth(rate)}%。`;
}

function stageReadings(room, limitations) {
  if (duration(room) <= 30 * minute) return [];
  if (room.interruptions?.length) {
    limitations.push('直播有中断，暂不比较各阶段。');
    return [];
  }
  const {runs, corrected, reliable} = adReadings(room, room.facts);
  const points = runs[0].points;
  if (!reliable || corrected || !points.length || points.some(point => point.corrected || point.evidenceAt > room.endedAt)) {
    limitations.push('播中累计读数缺失、间断或订正，暂不比较各阶段。');
    return [];
  }
  const stages = [];
  for (const [stage, left, right] of [['opening', 0, 30], ['steady', 30, 120], ['late', 120, Infinity]]) {
    const start = room.startedAt + left * minute, end = Math.min(room.endedAt, room.startedAt + right * minute);
    if (start >= end) continue;
    const a = left ? points.find(p => p.through >= start) : {through: start, spendFen: 0, payments: 0};
    const b = end === room.endedAt ? {through: end, spendFen: room.orderAnalysis.spendFen, payments: room.orderAnalysis.count} :
      points.findLast(p => p.through <= end);
    if (!a || !b || a.through >= b.through || a.through - start > operatorToleranceMs || end - b.through > operatorToleranceMs) {
      limitations.push(`${stageNames[stage]}缺少边界读数，未按时长分摊。`);
      continue;
    }
    stages.push({stage, spendFen: b.spendFen - a.spendFen, payments: b.payments - a.payments, durationMs: b.through - a.through});
  }
  return stages;
}

function prediction(row, prior, stages, goal, startedAt) {
  if (!row.spendFen) return null;
  const {weekGroup, openingPeriod} = learningOpening(startedAt);
  const days = weekGroup === 'weekday' ? '周一至周五' : '周末';
  const scope = `同组在${days}（北京时间 ${hours[openingPeriod]} 时）开播，`;
  const session = {from: 'session', to: 'session', stages};
  if (!row.payments) return {...session, metric: 'zero', direction: 'zero',
    text: scope + '整场有消耗时，预计仍无广告归因付费。'};
  for (const [from, to] of [['opening', 'steady'], ['steady', 'late']]) {
    const a = stages.find(item => item.stage === from), b = stages.find(item => item.stage === to);
    if (!a?.spendFen || !b?.spendFen || !a.payments && !b.payments) continue;
    const priced = a.payments > 0 && b.payments > 0;
    const diff = priced ? costDiff(b, a) : paceDiff(b, a);
    const direction = diff > 0n ? 'higher' : diff < 0n ? 'lower' : 'equal';
    const unit = priced ? '每次付费成本' : '每小时广告归因付费次数';
    const relation = diff > 0n ? '高于' : diff < 0n ? '低于' : '等于';
    const test = `${stageNames[to]}的${unit}${relation}${stageNames[from]}。`;
    return {metric: priced ? 'cost' : 'paymentsPerHour', from, to, direction, stages,
      text: scope + `${stageNames[from]}与${stageNames[to]}均有消耗时，预计` + (priced ? '两段均有广告归因付费，且' : '') + test};
  }
  if (prior && (!prior.payments || costDiff(row, prior) < 0n && paceDiff(row, prior) < 0n) ||
      goal && row.payments < goal.targetCount) {
    return {...session, metric: 'paymentsPerHour', direction: 'atLeast',
      text: scope + `有消耗时，预计每小时广告归因付费次数不低于本场（${pace(row)} 次）。`};
  }
  return {...session, metric: 'cost', direction: 'atMost',
    text: scope + `有消耗时预计仍有广告归因付费，且每次付费成本不高于本场（${price(row)}）。`};
}

function operations(room, limitations) {
  const changes = room.episodes.flatMap(episode => episode.changes);
  if (!changes.length) return '未取得可核验的投手操作记录。';
  const groups = Map.groupBy(changes, row => row.action);
  const counts = [...groups].map(([key, rows]) => `${actions[key]} ${rows.length} 笔`).join('、');
  const primary = row => row.windows.find(window => window.minutes === row.primary);
  const {candidates, note} = reviewActions(room, room.episodes, primary);
  const eligible = candidates.filter(row => row.quality === 'comparable');
  if (eligible.length < room.episodes.length) limitations.push('收尾、干扰或证据不足的操作组仅作观察。');
  const example = eligible[0];
  const result = `共 ${room.episodes.length} 组操作，${counts}。` + note;
  if (!example) return result + '暂无可单独比较的前后读数。';
  const sample = primary(example);
  const segment = row => `${minutes(row.through - row.from)}消耗 ${yuan(row.spendFen)}，广告归因付费 ${row.payments} 次`;
  return result + `可对照 ${eligible.length} 组。开播后${minutes(example.at - room.startedAt)}，` +
    `操作前${segment(sample.before)}，操作后${segment(sample.after)}。`;
}

function reservationSummary(room) {
  const rows = room.reservations;
  if (!rows?.length) return '';
  const sample = rows.every(row => row.status === 'observed') && rows.find(row => row.before && row.after);
  const details = rows.slice(0, 6).map(row => minutes(row.at - room.startedAt) + ' ' + yuan(row.fen));
  const prefix = '起量预约 ' + rows.length + ' 笔，开播后' + details.join('、') +
    (rows.length > 6 ? '等。' : '。') + '预约额度不计入加预算或实际消耗。';
  if (!sample) return prefix + '缺少可单独对照的窗口，仅记录预约。';
  const segment = row => minutes(row.through - row.from) + '消耗 ' + yuan(row.spendFen) + '，归因付费 ' + row.payments + ' 次';
  return prefix + '第 ' + (rows.indexOf(sample) + 1) + ' 笔前' + segment(sample.before) +
    '，后' + segment(sample.after) + '。仅作同期观察。';
}

function decisionsSummary(room, decisions, at) {
  const records = decisions.filter(row => row.binding === room.binding && row.roomId === room.roomId &&
    row.accountIds.toSorted().join() === room.accountIds.join() && row.at >= room.startedAt && row.at < room.endedAt &&
    row.receivedAt <= at && row.baseline?.source === 'ad' && row.baseline.scope === 'room' &&
    row.baseline.startedAt === room.startedAt && row.baseline.targetCostFen === room.orderAnalysis.targetCostFen &&
    row.baseline.targetCount === room.orderAnalysis.targetCount);
  if (!records.length) return '未收到有本场广告归因基线的 AI 判断。';
  const measured = records.filter(({baseline, outcome}) => outcome?.source === 'ad' &&
    baseline.count + outcome.count <= room.orderAnalysis.count &&
    baseline.spendFen + outcome.spendFen <= room.orderAnalysis.spendFen)
    .map(row => ({...row, endedAt: room.endedAt}));
  const {models} = agentInsights(measured, at, 'ad');
  const sum = key => models.reduce((n, row) => n + row[key], 0);
  const result = sum('evaluated') ? `随后约 10 分钟有同期读数的判断中，付费成本达标 ${sum('within')} 条、超标 ${sum('over')} 条，` +
    `有消耗但无新增归因付费 ${sum('zero')} 条。` : '暂无可对照的后续读数。';
  return `AI 判断 ${records.length} 条。${result}判断记录不能证明已执行。`;
}

export function buildSessionReview({room, previous, decisions, at}) {
  const limitations = [];
  const recorded = room.reservations?.length && !room.episodes.length ? '' : operations(room, limitations);
  const operatorSummary = recorded + reservationSummary(room);
  const row = totals(room);
  if (!matureAdSession(room, at)) {
    const reason = room.corrected ? '归档数据有订正，暂停引用。' : '尚未取得下播至少 15 分钟后的整场读数。';
    return {operatorSummary, aiSummary: '暂不评价 AI 判断。', limitations: [reason],
      summary: `暂记消耗 ${yuan(row.spendFen)}，广告归因付费 ${row.payments} 次。${reason}`,
      lesson: '迟到的归因付费或消耗可能改变核算结果。', nextCheck: '逐户核对覆盖范围、整场归因付费及同期消耗。',
      stages: [], costFen: null, hypothesis: null};
  }
  const aiSummary = decisionsSummary(room, decisions, at);
  const prior = previous && previous.binding === room.binding && previous.anchorId === room.anchorId &&
    previous.availableAt < room.startedAt && matureAdSession(previous, at) ? totals(previous) : null;
  const {targetCostFen, targetCount} = room.orderAnalysis;
  if (!targetCostFen || !targetCount) limitations.push('本场未同时设置成本与付费次数目标。');
  if (room.accountIds.length > 1) limitations.push(`按完整的 ${room.accountIds.length} 个关联户核算，无法拆分单户贡献。`);
  const readings = stageReadings(room, limitations);
  const stages = readings.map(item =>
    `${stageNames[item.stage]}（${stageTimes[item.stage]}）可核算${minutes(item.durationMs)}，${result(item)}`);
  limitations.push('归因付费可能延迟回传，前后差异无法证明操作或 AI 判断的效果。');
  const hypothesis = prediction(row, prior, readings, room.orderAnalysis, room.startedAt);
  const notes = [];
  if (!row.spendFen || !row.payments) notes.push('消耗或归因付费次数为零，无法比较每次付费成本。');
  else if (targetCostFen) {
    const hit = BigInt(row.spendFen) <= BigInt(row.payments) * BigInt(targetCostFen);
    notes.push(`每次付费成本${hit ? '未超过' : '超过'}本场目标 ${yuan(targetCostFen)}。`);
  }
  if (targetCount) notes.push(`目标为 ${targetCount} 次，${row.payments >= targetCount ? '已达到' : '还差 ' + (targetCount - row.payments) + ' 次'}。`);
  if (!notes.length) notes.push(`本场折算每小时消耗${hourly(row)}，平均每小时归因付费 ${pace(row)} 次。`);
  const nextCheck = hypothesis?.from && hypothesis.from !== 'session' ?
    '下场记录第 30、120 分钟和下播时的整场累计读数，复核各阶段变化。' :
    '下场同户组开播后，先查覆盖和目标，再按相同时长比较消耗与广告归因付费次数。';
  return {operatorSummary, aiSummary, limitations, summary: `整场${minutes(row.durationMs)}，${result(row)}${comparison(row, prior)}`,
    lesson: notes.join(''), nextCheck, stages, costFen: cost(row), hypothesis};
}
