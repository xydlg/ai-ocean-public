import {agentInsights} from './agent-insights.mjs';
import {reviewActions} from './experience-patterns.mjs';
import {validReviewRecheck} from './experience-validation.mjs';
import {learningPatterns} from './learning-patterns.mjs';
import {changeText, learningOpening, validGoal} from './learning-policy.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const minute = 60_000;
const stageNames = {opening: '开场', steady: '中段', late: '尾段'};
const stageTimes = {opening: '前 30 分钟', steady: '第 30 至 120 分钟', late: '满 120 分钟后'};
const actions = {enable: '开启', pause: '暂停', adjust: '调整溢价', budget: '调整预算', bid: '调整出价'};
const choices = {observe: '观察', hold: '维持', ...actions, create: '新建'};
const editions = {standard: '智擎项目', marketing: '标准版单元', marketingProject: '营销项目', task: '定向溢价任务'};
const hours = {night: '0 至 6', morning: '6 至 12', afternoon: '12 至 18', evening: '18 至 24'};
const metric = n => Number.isSafeInteger(n) && n >= 0;
const duration = room => room.endedAt - room.startedAt;
const totals = room => ({spendFen: room.sessionSpendFen, orders: room.orderCount, durationMs: duration(room)});
const minutes = ms => ms < minute ? '不足 1 分钟' : `约 ${Math.round(ms / minute)} 分钟`;
const rounded = (n, d) => (n + d / 2n) / d;
const cost = ({spendFen, orders}) => spendFen && orders ? Number(rounded(BigInt(spendFen), BigInt(orders))) : null;
const yuan = fen => `${BigInt(fen) / 100n}.${String(BigInt(fen) % 100n).padStart(2, '0')} 元`;
const approximate = fen => fen ? `约 ${yuan(fen)}` : '不足 0.01 元';
const price = row => approximate(cost(row));
const hourly = row => approximate(rounded(BigInt(row.spendFen) * 3_600_000n, BigInt(row.durationMs)));
const tenth = n => n ? `${n / 10n}.${n % 10n}` : '不足 0.1';
const pace = row => row.orders ? tenth(rounded(BigInt(row.orders) * 36_000_000n, BigInt(row.durationMs))) : '0';
const costDiff = (a, b) => BigInt(a.spendFen) * BigInt(b.orders) - BigInt(b.spendFen) * BigInt(a.orders);
const paceDiff = (a, b) => BigInt(a.orders) * BigInt(b.durationMs) - BigInt(b.orders) * BigInt(a.durationMs);
const sameAccounts = (a, b) => isAccountList(b) && a?.length === b.length && a.toSorted().join(',') === b.toSorted().join(',');

function aligned(room, at) {
  const {paired, startedAt, endedAt, ordersAt, observedAt, sessionSpendFen, orderCount} = room;
  return room.status === 'END' && room.source === 'archive' && room.complete === true && room.identified === true &&
    !room.demo && !room.partial && !room.incomplete && !room.ordersPartial && !room.reportRegressed &&
    !room.mixed && !room.conflict && (room.company === undefined || room.company === 'orgbravo') &&
    isAccountId(room.roomId) && isAccountList(room.accountIds) && room.accountIds.length && room.binding && room.awemeId &&
    [startedAt, endedAt, ordersAt, observedAt, sessionSpendFen, orderCount, at].every(metric) &&
    at <= 8_640_000_000_000_000 && startedAt > 0 && startedAt < endedAt && Math.min(ordersAt, observedAt) >= endedAt &&
    validReviewRecheck(room) && Math.max(ordersAt, observedAt, room.recheckedAt ?? 0) <= at &&
    paired?.through === endedAt && paired.firstAt === endedAt &&
    paired.unmatchedSpendFen === 0 && paired.spendFen === sessionSpendFen && paired.orderCount === orderCount;
}

function mature(room) {
  return room.mature === true && room.ordersAt >= room.endedAt + 15 * minute;
}

function previousSession(room, previous) {
  return previous.findLast(row => row.roomId !== room.roomId && row.binding === room.binding &&
    row.awemeId === room.awemeId && row.anchorId === room.anchorId && mature(row) &&
    aligned(row, room.startedAt - 1) && sameAccounts(room.accountIds, row.accountIds));
}

function result(row) {
  const amount = `消耗 ${yuan(row.spendFen)}，企业乙实单 ${row.orders} 单`;
  const unit = row.orders && row.spendFen ? `每单${price(row)}` : row.orders ? '无同期消耗' : '零单不计算成本';
  return `${amount}，${unit}${row.orders ? '，平均每小时 ' + pace(row) + ' 单' : ''}。`;
}

function change(delta, unit) {
  if (!delta) return '持平';
  return (delta > 0 ? '多 ' : '少 ') + (unit === '元' ? yuan(Math.abs(delta)) : Math.abs(delta) + ' 单');
}

function comparison(row, prior) {
  if (!prior) return '开播前暂无已核实的同组历史场次。';
  const delta = `与同组上一可比场（${minutes(prior.durationMs)}）相比，消耗${change(row.spendFen - prior.spendFen, '元')}，` +
    `实单${change(row.orders - prior.orders, '单')}`;
  if (!prior.orders) return delta + '，上场零单。';
  if (!row.orders || !row.spendFen || !prior.spendFen) return delta + '。';
  const diff = costDiff(row, prior);
  if (diff === 0n) return delta + '，每单成本持平。';
  const rate = rounded((diff > 0n ? diff : -diff) * 1000n, BigInt(prior.spendFen) * BigInt(row.orders));
  return delta + `，每单成本${diff > 0n ? '上升' : '下降'}${rate ? ' ' : ''}${tenth(rate)}%。`;
}

function stageReadings(room, limitations) {
  if (room.corrected) {
    limitations.push('归档数据有订正，按最新整场终值核算，原分段不参与比较。');
    return [];
  }
  if (duration(room) <= 30 * minute) return [];
  const facts = room.facts ?? [];
  const [{stages = []} = {}] = learningPatterns([room], facts);
  const missing = stages.filter(row => row.eligibleRooms && !row.rooms).map(row => stageNames[row.stage]);
  if (missing.length) limitations.push(`${missing.join('、')}缺少配对的边界读数，未按时长分摊。`);
  if (facts.some(row => row.status === 'PAUSE' && row.roomId === room.roomId && row.binding === room.binding)) {
    limitations.push('分段读数中出现直播暂停，仅比较整场。');
    return [];
  }
  return stages.filter(row => row.rooms).map(({stage, spendFen, orders, durationMs}) => ({stage, spendFen, orders, durationMs}));
}

function prediction(row, prior, stages, goal, startedAt) {
  if (!row.spendFen) return null;
  const {weekGroup, openingPeriod} = learningOpening(startedAt);
  const days = weekGroup === 'weekday' ? '周一至周五' : '周末';
  const scope = `同组在${days}（北京时间 ${hours[openingPeriod]} 时）开播，`;
  const session = {from: 'session', to: 'session', stages};
  if (!row.orders) return {...session, metric: 'zero', direction: 'zero',
    text: scope + '整场有消耗时，预计仍无企业乙实单。'};
  for (const [from, to] of [['opening', 'steady'], ['steady', 'late']]) {
    const a = stages.find(item => item.stage === from), b = stages.find(item => item.stage === to);
    if (!a?.spendFen || !b?.spendFen || !a.orders && !b.orders) continue;
    const priced = a.orders > 0 && b.orders > 0;
    const diff = priced ? costDiff(b, a) : paceDiff(b, a);
    const direction = diff > 0n ? 'higher' : diff < 0n ? 'lower' : 'equal';
    const unit = priced ? '每单成本' : '每小时实单数';
    const relation = diff > 0n ? '高于' : diff < 0n ? '低于' : '等于';
    const test = `${stageNames[to]}的${unit}${relation}${stageNames[from]}。`;
    return {metric: priced ? 'cost' : 'ordersPerHour', from, to, direction, stages,
      text: scope + `${stageNames[from]}与${stageNames[to]}均有消耗时，预计` + (priced ? '两段均有实单，且' : '') + test};
  }
  if (prior && (!prior.orders || costDiff(row, prior) < 0n && paceDiff(row, prior) < 0n) ||
      goal && row.orders < goal.targetOrders) {
    return {...session, metric: 'ordersPerHour', direction: 'atLeast',
      text: scope + `有消耗时，预计每小时实单数不低于本场（${pace(row)} 单）。`};
  }
  return {...session, metric: 'cost', direction: 'atMost',
    text: scope + `有消耗时预计仍有实单，且每单成本不高于本场（${price(row)}）。`};
}

function actionCounts(rows, names) {
  const counts = Map.groupBy(rows, row => row.action);
  return Object.keys(names).filter(key => counts.has(key)).map(key => `${names[key]} ${counts.get(key).length} 次`).join('、');
}

function operationEvidence(room, operator, ready, limitations) {
  const rows = (operator?.windows ?? []).filter(row => row.roomId === room.roomId &&
    room.accountIds?.includes(row.accountId) && ['manual', 'platform'].includes(row.source) &&
    Object.hasOwn(actions, row.action) && row.at >= room.startedAt && row.until <= room.endedAt);
  if (!operator?.complete) limitations.push(room.corrected ? '订正后无法完整还原操作前后的同期读数。' :
    '操作记录未能完整核实，无法排除同时发生的其他调整。');
  if (operator?.interference?.length || !room.corrected && rows.some(row => row.status === 'confounded')) {
    limitations.push('有其他操作、时段重叠或直播中断的记录，受影响的窗口不单独比较。');
  }
  if (!rows.length) return {operatorSummary: '未取得可核对的投手操作记录。'};
  const manual = rows.filter(row => row.source === 'manual').length;
  const bySource = [manual && `人工操作回执 ${manual} 笔`, manual < rows.length && `平台投手日志 ${rows.length - manual} 笔`];
  let operatorSummary = bySource.filter(Boolean).join('、') + '，' + actionCounts(rows, actions) + '。';
  const {candidates, note} = reviewActions(room, rows, row => row);
  operatorSummary += note;
  const examples = ready && operator.complete ? candidates.filter(row => row.status === 'ready') : [];
  if (!examples.length) return {operatorSummary: operatorSummary + '暂无可单独对照的前后读数。'};
  const example = examples.toSorted((a, b) => a.at - b.at)[0];
  const {before, after, action, previous, next} = example;
  const object = editions[example.edition];
  const detail = changeText({action, previousFen: previous, nextFen: next, rateDelta: next - previous});
  const label = detail ? object + (action === 'adjust' ? '溢价' : '') + detail : actions[action] + object;
  const segment = row => `${minutes(row.durationMs)}消耗 ${yuan(row.spendFen)}、实单 ${row.orders} 单`;
  operatorSummary += `可对照 ${examples.length} 笔。开播后${minutes(example.at - room.startedAt)}，${label}。` +
    `全部关联户合计，操作前${segment(before)}，操作后${segment(after)}。`;
  return {operatorSummary, example};
}

function decisionEvidence(room, decisions, ready, at) {
  const rows = decisions.filter(row => row.kind === 'decision' && row.roomId === room.roomId &&
    row.binding === room.binding && sameAccounts(room.accountIds, row.accountIds) &&
    row.at >= room.startedAt && row.at < room.endedAt && row.at <= at && row.receivedAt <= at);
  if (!rows.length) return {aiSummary: '未收到本场 AI 判断记录，无法确认是否启用 AI。'};
  const timely = rows.filter(row => row.baseline?.startedAt === room.startedAt && row.receivedAt < room.endedAt);
  const goals = timely.filter(validGoal);
  const goal = goals.every(row => row.targetCostFen === goals[0].targetCostFen &&
    row.targetOrders === goals[0].targetOrders) ? goals[0] : null;
  const observed = ready && !room.corrected ? timely.filter(({outcome, baseline}) => outcome &&
    outcome.through <= room.endedAt && outcome.through - baseline.through >= 10 * minute &&
    outcome.through - baseline.through <= 12 * minute && baseline.orders + outcome.orders <= room.orderCount &&
    baseline.spendFen + outcome.spendFen <= room.sessionSpendFen) : [];
  const {models} = agentInsights(observed, at);
  const count = field => models.reduce((sum, row) => sum + row[field], 0);
  const evaluations = count('evaluated');
  let aiSummary = `AI 判断 ${rows.length} 条（${actionCounts(rows, choices)}），${timely.length} 条有在播基线。`;
  if (evaluations) {
    aiSummary += `${evaluations} 条随后约 10 分钟有同期读数，其中有消耗零单 ${count('zero')} 条。`;
    if (evaluations > count('zero')) aiSummary += `按各自上报目标核对，成本达标 ${count('within')} 条、超标 ${count('over')} 条。`;
  } else aiSummary += '暂无可比较的后续读数。';
  if (!goal && goals.length) aiSummary += '各次上报目标不一致。';
  if (decisions.length >= 1000) aiSummary += '已达到本场读取上限，可能还有更早的判断。';
  return {aiSummary: aiSummary + '判断记录不能证明已执行。', goal};
}

function pendingReview(room, paired, statements) {
  const scope = room.pendingReason === 'scope';
  const span = duration(room) > 0 ? `本场${minutes(duration(room))}。` : '';
  const issue = scope ? '本场原完整户组与当前采集范围不一致。' : paired ?
    '实单仍在回传期，尚无下播至少 15 分钟后的核算回执。' : '下播时全部关联户消耗与企业乙实单尚未核实到同一截止时间。';
  const recorded = paired ? `暂记消耗 ${yuan(room.sessionSpendFen)}，企业乙实单 ${room.orderCount} 单。` : '';
  const nextCheck = scope ? '核对开播时的完整广告户清单，按原范围复查每户消耗与同场实单。' :
    '取得下播至少 15 分钟后的实单回执，再按同一下播时点逐户核对整场消耗和企业乙实单。';
  return {...statements, summary: span + recorded + issue, lesson: paired ? '迟到订单可能改变单量和成本结论。' :
    '缺失读数不能当作零单或零消耗，暂不评价达标情况。', nextCheck, costFen: null, stages: [], hypothesis: null};
}

function takeaway(row, prior, stages, goal) {
  if (!row.spendFen) return row.orders ? '有实单但没有同期消耗，缺少评价投放成本的依据。' :
    '整场消耗和实单均为零，无法据此评价投放效率。';
  if (!row.orders) {
    if (prior?.spendFen && !prior.orders) return '连续两场有消耗却未见实单，需复核两场订单归属与回传是否完整。';
    if (goal) return `距 AI 判断上报的单量目标还差 ${goal.targetOrders} 单，暂无每单成本可供比较。`;
    return '需先核对订单归属与回传是否完整，避免将未收到订单误判为投放失效。';
  }
  if (goal) {
    const hit = BigInt(row.spendFen) <= BigInt(row.orders) * BigInt(goal.targetCostFen);
    const gap = goal.targetOrders - row.orders;
    return `对照 AI 判断上报的目标，实单成本${hit ? '未超过' : '超过'}每单 ${yuan(goal.targetCostFen)}，` +
      `单量目标 ${goal.targetOrders} 单，${gap > 0 ? '还差 ' + gap + ' 单' : '已达到'}。`;
  }
  const zero = stages.find(stage => stage.spendFen && !stage.orders);
  if (zero) return `${stageNames[zero.stage]}消耗 ${yuan(zero.spendFen)}，同期没有新增实单。分段结果仍可能受订单迟报影响。`;
  if (!prior) return `本场折算每小时消耗${hourly(row)}。先以这个消耗水平和出单速度作为下次对照。`;
  if (!prior.orders) return '上场零单，本场已记录到实单，两场无法计算成本变化率。';
  const speed = paceDiff(row, prior), diff = costDiff(row, prior);
  const trend = speed > 0n ? '加快' : speed < 0n ? '减慢' : '持平';
  const rate = `与上场每小时 ${pace(prior)} 单相比，出单速度${trend}。`;
  if (!prior.spendFen) return rate + '上场没有消耗，无法比较实单成本。';
  if (row.orders > prior.orders && speed < 0n) return rate + '本场直播时间更长，总单量增加没有伴随每小时实单数增加。';
  if (row.orders < prior.orders && speed > 0n) return rate + '本场直播时间较短，仅比较整场单量会低估出单速度。';
  if (diff > 0n && row.spendFen < prior.spendFen) return rate + '整场消耗虽少，单量降幅更大。';
  if (diff < 0n && speed < 0n) return rate + '每单成本降低，但同样时长能够取得的实单数也较少。';
  return rate + `上场每小时消耗${hourly(prior)}，本场${hourly(row)}。`;
}

function nextStep(row, prior, hypothesis, example, goal) {
  if (!row.spendFen) return '下场开播先核对广告开关与各户消耗起点，10 分钟后复查是否出现同期消耗和实单。';
  if (!row.orders) return `复查本场消耗 ${yuan(row.spendFen)}对应的订单归属。下场首次有消耗后，隔 10 分钟核对有无新增实单。`;
  if (example?.action === 'pause') return '下场遇到暂停，先核对操作原因和下播时间，再对照前后各约 10 分钟的消耗和实单。';
  if (example) return `下场同一阶段如再有${actions[example.action]}记录，核对前后各约 10 分钟的消耗和实单，排除同期其他操作。`;
  if (goal && BigInt(row.spendFen) > BigInt(row.orders) * BigInt(goal.targetCostFen)) {
    const required = (BigInt(row.spendFen) - 1n) / BigInt(goal.targetCostFen) + 1n;
    return `下场若消耗同为 ${yuan(row.spendFen)}，至少需 ${required} 单才符合本次上报的成本目标。先确认目标是否沿用。`;
  }
  if (hypothesis.from !== 'session') {
    const unit = hypothesis.metric === 'cost' ? '实单成本' : '每小时实单数';
    return `下场记录第 30、120 分钟和下播时的累计读数，复查${stageNames[hypothesis.from]}与${stageNames[hypothesis.to]}的${unit}变化。`;
  }
  if (prior && !prior.orders) return `先核对上场零单的回传记录。下场同组开播后，复查能否保持每小时 ${pace(row)} 单。`;
  if (prior?.spendFen) {
    const checkpoint = minutes(Math.min(prior.durationMs, row.durationMs, 30 * minute));
    if (costDiff(row, prior) > 0n) {
      const required = (BigInt(row.spendFen) * BigInt(prior.orders) - 1n) / BigInt(prior.spendFen) + 1n;
      return `下场在开播后${checkpoint}核对实单。按本场消耗 ${yuan(row.spendFen)}计算，至少要有 ${required} 单才不超过上场的每单成本。`;
    }
    if (paceDiff(row, prior) < 0n) {
      return `下场对齐开播后${checkpoint}的读数，核对出单速度能否恢复到上场每小时 ${pace(prior)} 单，同时保持本场的每单成本。`;
    }
    return `下场确认商品和促销条件后，若同样取得 ${row.orders} 单，复查累计消耗是否仍在 ${yuan(row.spendFen)}以内。`;
  }
  return `下场先核对商品、促销和经营目标。按本场${minutes(row.durationMs)}的时长，对照 ${row.orders} 单所需的消耗。`;
}

export function reviewHypothesis({room, previous, decisions, at}) {
  if (!room.sessionSpendFen || !mature(room) || !aligned(room, at)) return null;
  const stages = stageReadings(room, []);
  if (!previous) return {stages};
  const last = previousSession(room, previous);
  const goal = decisions?.length && decisionEvidence(room, decisions, true, at).goal;
  return prediction(totals(room), last && totals(last), stages, goal, room.startedAt);
}

export function buildSessionReview({room, previous = [], operator, decisions = [], at}) {
  const paired = aligned(room, at), ready = paired && mature(room);
  const limitations = [];
  const {operatorSummary, example} = operationEvidence(room, operator, ready, limitations);
  const {aiSummary, goal} = decisionEvidence(room, decisions, ready, at);
  const statements = {operatorSummary, aiSummary, limitations};
  if (!ready) return pendingReview(room, paired, statements);
  const row = totals(room), last = previousSession(room, previous), prior = last && totals(last);
  if (!goal) limitations.push('没有统一的本场成本与单量目标，暂不判断达标。');
  if (room.accountIds.length > 1) limitations.push(`按原 ${room.accountIds.length} 个广告户合并核算，无法拆分单户的实单贡献。`);
  const readings = stageReadings(room, limitations);
  const stages = readings.map(item =>
    `${stageNames[item.stage]}（${stageTimes[item.stage]}）可核算${minutes(item.durationMs)}，${result(item)}`);
  if (stages.length) limitations.push('实单回传延迟可能影响分段结果。');
  limitations.push('仅描述历史关联，无法将整场变化归因于某次操作或 AI 判断。');
  const hypothesis = prediction(row, prior, readings, goal, room.startedAt);
  return {...statements, summary: `整场${minutes(row.durationMs)}，${result(row)}${comparison(row, prior)}`,
    lesson: takeaway(row, prior, readings, goal), nextCheck: nextStep(row, prior, hypothesis, example, goal),
    stages, costFen: cost(row), hypothesis};
}
