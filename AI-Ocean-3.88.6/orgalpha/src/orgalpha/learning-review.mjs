import {adoptedExperience, changeText, latestSamples, sampleKey, sampleStance, separateWindows, staleMs, validationAt,
  validGoal} from './learning-policy.mjs';
import {comparableLearningResult, learningConditionFields, learningForecastError, learningHorizonMs, scaledLearningWindow,
  usableLearningSample} from './learning-replay.mjs';

const metric = value => Number.isSafeInteger(value) && value >= 0;
const pending = row => row.phase === 'decided' || row.phase === 'unconfirmed';
const intervention = row => row.kind === 'manual' && ['verified', 'unconfirmed'].includes(row.phase);
const stageNames = {opening: '开播后首 30 分钟', steady: '开播后 30 至 120 分钟', late: '开播满 120 分钟后'};
const bandNames = {unknown: '累计成本待核', zero: '累计零次归因付费', within: '累计广告归因付费成本达标', over: '累计广告归因付费成本超标'};
const actionNames = {observe: '观察整场', hold: '维持投放', enable: '开启', pause: '暂停', adjust: '调幅', create: '新建'};
const objectNames = {standard: '智擎项目', marketing: '标准版单元', task: '定向溢价任务'};

function complete(session) {
  const {paired, sessionSpendFen, orderCount, startedAt, endedAt, observedAt, ordersAt} = session;
  return session.status === 'END' && session.complete === true && metric(startedAt) && metric(endedAt) &&
    startedAt < endedAt && metric(observedAt) && observedAt >= endedAt && metric(ordersAt) && ordersAt >= endedAt &&
    metric(sessionSpendFen) && metric(orderCount) && paired?.through === endedAt && paired.unmatchedSpendFen === 0 &&
    paired.spendFen === sessionSpendFen && paired.orderCount === orderCount;
}

function yuan(fen) {
  const value = BigInt(fen);
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')} 元`;
}

function sameRoom(session, sample) {
  return session.binding === sample.binding && session.roomId === sample.roomId &&
    session.startedAt === sample.startedAt && session.endedAt === sample.endedAt;
}

function comparable(session, sample) {
  return sameRoom(session, sample) && usableLearningSample(sample) &&
    (sample.accountId === null || session.accountIds.includes(sample.accountId)) &&
    sample.spendFen <= session.sessionSpendFen && sample.orders <= session.orderCount &&
    ['product', 'promotion', 'targetCostFen', 'targetOrders'].every(key => sample[key] === session[key]);
}

function assess(session, correct, incorrect, confounders) {
  if (!complete(session)) {
    confounders.push(session.status === 'END' ? '下播时消耗与广告归因付费尚未对齐。' : '本场尚未结束。');
    return '等下播后按同一截止时间核对全部关联户的消耗和广告归因付费。';
  }
  if (session.mature !== true) {
    confounders.push('广告归因付费仍在回传期，达标情况待核。');
    return '待归因付费回传期结束，按下播时间重新核算。';
  }
  const {sessionSpendFen, orderCount, targetCostFen, targetOrders} = session;
  if (!validGoal(session)) {
    confounders.push(`整场消耗 ${yuan(sessionSpendFen)}，广告归因付费 ${orderCount} 次，缺少可比目标。`);
    return '下场先记录目标广告归因付费成本和目标次数，再比较不同方案。';
  }
  if (orderCount >= targetOrders) correct.push(`整场广告归因付费 ${orderCount} 次，达到 ${targetOrders} 次目标。`);
  else incorrect.push(`整场广告归因付费 ${orderCount} 次，距目标还差 ${targetOrders - orderCount} 次。`);
  if (!orderCount) {
    incorrect.push(`消耗 ${yuan(sessionSpendFen)}，零次归因付费无法计算广告归因付费成本。`);
    return '先核对归因付费回传和消耗来源，用下一个完整窗口复查有无新增广告归因付费。';
  }
  if (!sessionSpendFen) {
    confounders.push('整场消耗为零，暂不比较广告归因付费成本。');
    return '先核对消耗来源和归因付费回传。';
  }
  const orders = BigInt(orderCount);
  const average = yuan((BigInt(sessionSpendFen) + orders / 2n) / orders);
  if (BigInt(sessionSpendFen) > BigInt(targetCostFen) * orders) {
    incorrect.push(`整场广告归因付费成本约 ${average}，按未舍入值超过目标 ${yuan(targetCostFen)}。`);
    return '下场在相同阶段记录维持和缩量两种预期，10 分钟后核对实际方案的消耗与广告归因付费。';
  }
  correct.push(`整场广告归因付费成本约 ${average}，未超过目标 ${yuan(targetCostFen)}。`);
  return orderCount < targetOrders
    ? '下场结合剩余时长和付费次数缺口，比较维持与适度放量的预期成本。'
    : '下场保留维持方案作为基准，事先记录替代方案的预期，10 分钟后核对实际结果。';
}

export function reviewStamp(store, {session, decisions, samples, operatorWindows}) {
  return store.digest('review', session.binding, session.roomId, session.evidenceAt, session.updatedAt, session.manual,
    session.targetCostFen, session.targetOrders,
    decisions.map(row => row.referencesHidden ? [row.id, row.phase, 'restricted'] : [row.id, row.phase]),
    samples.map(row => [row.id, row.availableAt, row.confounded, ...(row.availableSequence ? [row.availableSequence] : [])]),
    ...(operatorWindows.length ? [operatorWindows] : []));
}

export function reviewSession({session, decisions, samples, operatorWindows = []}) {
  const correct = [], incorrect = [], confounders = [];
  const rows = decisions.filter(row => row.roomId === session.roomId);
  const verified = rows.filter(row => row.phase === 'verified').length;
  const unresolved = rows.filter(pending).length;
  const failed = rows.filter(row => row.phase === 'failed').length;
  if (verified) correct.push(`${verified} 次操作经独立回读确认，仅证明设置已核实。`);
  if (failed) incorrect.push(`${failed} 次分析或操作未完成。`);
  if (unresolved) confounders.push(`${unresolved} 次操作结果待核实。`);
  let next = assess(session, correct, incorrect, confounders);
  const manual = session.manual || rows.some(intervention);
  if (manual) confounders.push('有人工干预记录。');
  if (session.promotion) confounders.push('本场有促销活动。');
  if (session.corrected) confounders.push('本场数据已订正。');
  if (session.accountIds.length > 1) confounders.push(`${session.accountIds.length} 个广告户合并核算。`);
  if (samples.some(row => sameRoom(session, row) && row.confounded)) confounders.push('存在受干扰窗口。');
  const ready = complete(session) && session.mature === true && validGoal(session);
  const comparableSamples = ready ? samples.filter(row =>
    (!manual || row.operator && !session.manualMark) && comparable(session, row) && sampleStance(row)) : [];
  const windows = separateWindows(comparableSamples);
  const comparableActions = operatorWindows.filter(row => row.status === 'ready');
  if (comparableActions.length) {
    const used = comparableSamples.filter(row => row.operator).length;
    const status = used ? '其中 ' + used + ' 笔纳入本场验证。' : '只描述变化，未计入验证。';
    correct.push('有 ' + comparableActions.length + ' 笔调整可对照前后读数，' + status);
    if (used) next = '下场在同一直播阶段，先记录目标与预期，再核对调整后约 10 分钟的新增消耗和广告归因付费。';
  } else if (operatorWindows.length) confounders.push('已有操作记录，暂时无法分开比较前后结果。');
  if (!windows.length && !operatorWindows.length) confounders.push('暂无可比窗口。');
  if (windows.length > 1) confounders.push(`有 ${windows.length} 个互不重叠的可比窗口。`);
  for (const [stance, findings] of [['within', correct], ['over', incorrect]]) {
    const row = windows.find(item => sampleStance(item) === stance);
    if (!row) continue;
    const outcome = !row.orders ? '无法计算成本' : stance === 'within' ? '成本达标' : '成本超标';
    const from = Math.floor((row.through - row.startedAt) / 60_000);
    const length = Math.round(row.durationMs / 60_000);
    findings.push(`开播约 ${from} 分钟起的 ${length} 分钟内，新增消耗 ${yuan(row.spendFen)}、广告归因付费 ${row.orders} 次，${outcome}。`);
  }
  confounders.push('整场变化无法归因到单个广告户或动作。');
  return {
    correct: correct.join('') || (operatorWindows.length ? '本场留下 ' + operatorWindows.length + ' 笔调整记录。' :
      '暂无已核实的操作或达标证据。'),
    incorrect: incorrect.join('') || (ready ? '暂无已确认的目标缺口或操作失败。' : '暂无充分证据评价目标完成情况。'),
    alternatives: unresolved ? '先按原请求核实回执，避免重复提交。' : next,
    confounders: confounders.join(''),
    invalidation: '主播或广告户绑定、商品、活动、直播阶段或目标变化时需重验。延迟回传的归因付费或消耗订正后按新证据复核。',
  };
}

function candidateText(condition, rows, stance) {
  const {stage, band, action, edition} = condition;
  const object = objectNames[edition] ?? '';
  const change = changeText(condition);
  const operation = change ? `将${object}${action === 'adjust' ? '的溢价比例' : ''}${change}` :
    action === 'hold' ? actionNames.hold : actionNames[action] + object;
  const who = !rows[0].operator ? '' : rows.every(row => row.operatorSource === 'manual') ? '投手' :
    rows.every(row => row.operatorSource === 'platform') ? '平台记录显示，' : '操作记录显示，';
  const context = action === 'observe' ? '' : who ? `${who}${operation}。` : `若${operation}，`;
  const prediction = stance === 'within' ? '不超过目标' : '有超标风险';
  const source = rows.length > 1 ? `来源场有 ${rows.length} 个互不重叠的窗口。` : '';
  const zero = rows.every(row => !row.orders) ? '来源窗口有消耗但没有广告归因付费。' : '';
  return `${stageNames[stage]}，${bandNames[band]}时，${context}预计随后约 10 分钟整场广告归因付费成本${prediction}。${source}${zero}`;
}

function conditions(row) {
  return Object.fromEntries(learningConditionFields.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
}

export function reviewProposal({session, samples}, review, contributions) {
  if (!review?.proposal || !metric(review.proposalPosition)) return null;
  const sample = samples[review.proposalPosition];
  if (!sample || !comparable(session, sample) || !sampleStance(sample)) return null;
  const links = [];
  for (const {id, version, role, operator, evidence} of contributions) {
    if (!!operator !== !!sample.operator || !['support', 'against', 'source'].includes(role)) continue;
    const window = evidence.find(item => item.id === sample.id);
    if (window) links.push({id, version, role, windowRole: role === 'source' ? role : window.support ? 'support' : 'against'});
  }
  if (links.length) return {links};
  if (sample.operator || session.manual || sample.band === 'unknown' ||
      session.accountId && session.accountId !== sample.accountId) return null;
  const condition = conditions(sample);
  delete condition.binding;
  return {draft: {condition, stance: sampleStance(sample), text: review.proposal}};
}

export const newCardLimit = 3;

export function candidateCards(input) {
  return candidateSources(input).slice(0, newCardLimit);
}

export function candidateSources({session, samples}) {
  if (!complete(session) || session.corrected || session.mature !== true || typeof session.manual !== 'boolean' || !validGoal(session)) return [];
  const groups = new Map();
  for (const row of samples) {
    if (session.manual && row.operator !== true) continue;
    if (!comparable(session, row) || !sampleStance(row) || row.band === 'unknown') continue;
    const condition = conditions(row);
    const key = JSON.stringify([condition, row.operator === true]);
    if (!groups.has(key)) groups.set(key, {condition, rows: []});
    groups.get(key).rows.push(row);
  }
  const candidates = [];
  for (const [key, {condition, rows}] of groups) {
    const stance = sampleStance(rows[0]);
    if (!stance || rows.some(row => sampleStance(row) !== stance)) continue;
    const windows = separateWindows(rows);
    if (windows.length < 2 && !windows.some(row => row.orders >= 2 ||
        row.orders === 0 && row.spendFen >= row.targetCostFen)) continue;
    const text = candidateText(condition, windows, stance);
    const card = {stance, text, condition, ...(windows[0].operator === true && {operator: true})};
    candidates.push({card, count: windows.length, at: windows[0].through, key});
  }
  candidates.sort((a, b) => b.count - a.count || a.at - b.at || (a.key < b.key ? -1 : 1));
  return candidates.map(row => row.card);
}

function selectedEstimate(forecast, action) {
  const value = action === 'hold' ? forecast?.hold : forecast?.chosen;
  return metric(value?.spendFen) && metric(value.orders) ? value : null;
}

export function visibleDecisions(decisions, at) {
  return decisions.filter(row => metric(row.at) && row.at <= at &&
    (row.decidedAt === undefined || metric(row.decidedAt) && row.decidedAt <= at) &&
    (row.recordedAt === undefined || metric(row.recordedAt) && row.recordedAt <= at));
}

export function* observedForecasts({decisions, points, samples, mature, manual, at}) {
  const byRoom = new Map(mature.filter(row => !row.manual && !manual.has(row.roomId))
    .map(session => [session.roomId, session]));
  const byId = new Map(points.map(point => [sampleKey(point), point]));
  const actual = latestSamples(samples, at, null);
  const seen = new Set();
  for (const row of decisions) {
    const session = byRoom.get(row.roomId);
    if (!session || row.referencesHidden || row.binding !== undefined && row.binding !== session.binding ||
        !['verified', 'hold', 'observed'].includes(row.phase)) continue;
    const estimate = selectedEstimate(row.forecast, row.action);
    const original = row.forecastSource === 'comparison' ? selectedEstimate(row.originalForecast, row.action) : null;
    if (!estimate && !original) continue;
    const key = sampleKey({binding: session.binding, roomId: row.roomId, id: row.pointId});
    const point = byId.get(key), sample = actual.get(key);
    if (seen.has(key) || !point || !sample) continue;
    const versioned = point.goalVersion !== undefined || sample.goalVersion !== undefined;
    if (versioned && !comparableLearningResult(point, sample, {includeZeroSpend: true})) continue;
    const context = versioned ? {...session, targetCostFen: point.targetCostFen, targetOrders: point.targetOrders} : session;
    const decidedAt = row.decidedAt ?? row.judgedAt ?? row.at;
    if (!comparable(context, sample) ||
        row.action !== point.action || row.at < session.startedAt || !metric(decidedAt) ||
        decidedAt < row.at || decidedAt >= point.through + learningHorizonMs ||
        ['roomId', 'startedAt', 'at', 'through', ...learningConditionFields].some(key => point[key] !== sample[key])) continue;
    seen.add(key);
    yield {session, row, sample, estimate, original};
  }
}

function forecastErrors(records) {
  let spend = 0, orders = 0, forecastCount = 0;
  for (const {sample, estimate} of records) {
    if (!estimate) continue;
    const {spendErrorFen, ordersError} = learningForecastError(estimate, sample);
    spend += spendErrorFen;
    orders += ordersError;
    forecastCount++;
  }
  return {forecastCount, spendMaeFen: forecastCount ? spend / forecastCount : null,
    ordersMae: forecastCount ? orders / forecastCount : null};
}

function total(sessions, field) {
  const value = sessions.reduce((sum, row) => sum + row[field], 0);
  return sessions.length && Number.isSafeInteger(value) ? value : null;
}

function pairs(cards, relation) {
  const ids = new Set(cards.map(row => row.id));
  const links = new Set();
  for (const card of cards) {
    for (const other of card[relation]) {
      if (other !== card.id && ids.has(other)) links.add(JSON.stringify([other, card.id].sort()));
    }
  }
  return links.size;
}

export function learningHealth({sessions, decisions, points, samples, cards, at}) {
  sessions = sessions.filter(row => row.evidenceAt <= at);
  decisions = visibleDecisions(decisions, at);
  cards = cards.filter(row => row.updatedAt <= at);
  const settled = sessions.filter(complete), mature = settled.filter(row => row.mature === true);
  const manual = new Set(decisions.filter(intervention).map(row => row.roomId));
  return {
    rooms: sessions.length, complete: settled.length, mature: mature.length, decisions: decisions.length,
    verified: decisions.filter(row => row.phase === 'verified').length, unconfirmed: decisions.filter(pending).length,
    manual: sessions.filter(row => row.manual || manual.has(row.roomId)).length,
    offered: decisions.filter(row => row.offered?.length || row.operatorReference?.reviewed || adoptedExperience(row)).length,
    adopted: decisions.filter(adoptedExperience).length,
    eligible: cards.filter(row => row.eligible).length, cards: cards.length,
    validated: cards.filter(row => row.independent > 0).length, conflicts: pairs(cards, 'conflicts'),
    duplicates: pairs(cards, 'duplicates'), stale: cards.filter(row => at - (row.lastValidatedAt ?? validationAt(row)) > staleMs).length,
    spendFen: total(settled, 'sessionSpendFen'), orders: total(settled, 'orderCount'),
    zeroOrderRooms: settled.filter(row => row.orderCount === 0).length,
    ...forecastErrors(observedForecasts({decisions, points, samples, mature, manual, at})),
    corrected: sessions.filter(row => row.corrected).length,
  };
}

function delaySummary(mature, facts, at) {
  const rooms = new Map(mature.map(session => [session.roomId, session]));
  const readings = new Map();
  for (const row of facts) {
    const session = rooms.get(row.roomId);
    if (!session || session.binding !== row.binding || session.startedAt !== row.startedAt ||
        row.complete !== true || row.paired?.through !== session.endedAt ||
        !metric(row.paired.spendFen) || !metric(row.paired.orderCount) ||
        !metric(row.evidenceAt) || row.evidenceAt > at || !metric(row.ordersAt) ||
        row.ordersAt < row.paired.through || row.ordersAt > row.evidenceAt) continue;
    if (!readings.has(row.roomId)) readings.set(row.roomId, []);
    readings.get(row.roomId).push(row);
  }
  const delays = [];
  const result = {comparableRooms: 0, lateRooms: 0, initialZeroRooms: 0, zeroFlips: 0, riskRooms: 0, riskFlips: 0};
  for (const [roomId, rows] of readings) {
    rows.sort((a, b) => a.evidenceAt - b.evidenceAt);
    const first = rows[0], last = rows.at(-1), session = rooms.get(roomId);
    if (first.evidenceAt >= last.evidenceAt || first.ordersAt >= last.ordersAt ||
        !complete(last) || last.mature !== true || last.orderCount !== session.orderCount ||
        rows.some((row, i) => row.paired.spendFen !== session.sessionSpendFen ||
          i && inconsistentReading(rows[i - 1], row))) continue;
    const initial = first.paired.orderCount;
    const risk = validGoal(first) && first.paired.spendFen > first.targetCostFen * initial;
    result.comparableRooms++;
    result.initialZeroRooms += Number(initial === 0);
    result.riskRooms += Number(risk);
    if (last.orderCount <= initial) continue;
    result.lateRooms++;
    result.zeroFlips += Number(initial === 0);
    result.riskFlips += Number(risk && last.sessionSpendFen <= first.targetCostFen * last.orderCount);
    const revision = rows.findLastIndex(row => row.paired.orderCount !== last.orderCount) + 1;
    delays.push(rows[revision].evidenceAt - first.evidenceAt);
  }
  delays.sort((a, b) => a - b);
  const percentile = fraction => delays[Math.ceil(delays.length * fraction) - 1] ?? null;
  return {...result, p50Ms: percentile(0.5), p90Ms: percentile(0.9)};
}

function inconsistentReading(previous, row) {
  if (row.ordersAt < previous.ordersAt) return true;
  if (row.evidenceAt === previous.evidenceAt && (row.targetCostFen !== previous.targetCostFen ||
      row.targetOrders !== previous.targetOrders)) return true;
  return (row.evidenceAt === previous.evidenceAt || row.ordersAt === previous.ordersAt) &&
    row.paired.orderCount !== previous.paired.orderCount;
}

function biasSummary(records) {
  const groups = new Map();
  function add({session, row, sample, original}, source, estimate) {
    if (!estimate || !['model', 'comparison', 'baseline'].includes(source)) return;
    const {anchorId, awemeId, anchorName} = session;
    const {stage} = sample;
    const model = source === 'baseline' ? null : row.model ?? null;
    const key = JSON.stringify([source, session.binding, anchorId, awemeId, model, stage]);
    if (!groups.has(key)) groups.set(key, {source, awemeId, anchorName, model, stage, rooms: new Set(),
      count: 0, overOrders: 0, ordersBias: 0, costCount: 0, underCost: 0, costBiasFen: 0,
      holdWithin: 0, holdWorse: 0, comparisonCount: 0, comparisonWorse: 0});
    const group = groups.get(key);
    group.rooms.add(session.roomId);
    group.count++;
    const actual = scaledLearningWindow(sample);
    group.ordersBias += estimate.orders - actual.orders;
    group.overOrders += Number(estimate.orders > actual.orders);
    if (!sampleStance(sample)) return;
    if (estimate.orders && sample.orders) {
      const difference = estimate.spendFen / estimate.orders - sample.spendFen / sample.orders;
      group.costCount++;
      group.costBiasFen += difference;
      group.underCost += Number(difference < 0);
    }
    if (row.action === 'hold' && sample.band === 'within') {
      group.holdWithin++;
      group.holdWorse += Number(actual.risk);
    }
    if (source === 'comparison' && original) {
      const difference = learningForecastError(estimate, sample).loss - learningForecastError(original, sample).loss;
      group.comparisonCount++;
      group.comparisonWorse += Number(difference > 1e-12);
    }
  }
  for (const record of records) {
    add(record, record.row.forecastSource, record.estimate);
    if (record.original) add(record, 'model', record.original);
  }
  return [...groups.values()].map(row => ({...row, rooms: row.rooms.size, ordersBias: row.ordersBias / row.count,
    costBiasFen: row.costCount ? row.costBiasFen / row.costCount : null})).sort((a, b) => b.rooms - a.rooms || b.count - a.count);
}

function soleAdoption(row) {
  if (!adoptedExperience(row)) return null;
  const {offered = [], adopted = [], operatorReference} = row;
  if (operatorReference?.reviewed || operatorReference?.used) {
    return !offered.length && !adopted.length && operatorReference.used === true ? operatorReference : null;
  }
  return offered.length === 1 && adopted.length === 1 && adopted[0] === offered[0].id ? offered[0] : null;
}

function adoptionSummary(records, cards) {
  const allowed = new Map(cards.map(card => [card.id, card.condition.binding]));
  const groups = new Map(), windows = new Map();
  for (const {row, sample, original, estimate} of records) {
    if (!original || !estimate || !row.model || !sampleStance(sample)) continue;
    const adopted = soleAdoption(row);
    if (!adopted || allowed.get(adopted.id) !== sample.binding) continue;
    const {id, version, text} = adopted;
    const key = JSON.stringify([id, version, row.model]);
    if (!groups.has(key)) groups.set(key, {id, version, text, model: row.model, rooms: new Map(), count: 0});
    const group = groups.get(key);
    if (!group.rooms.has(row.roomId)) group.rooms.set(row.roomId, {sum: 0, n: 0});
    const room = group.rooms.get(row.roomId);
    const delta = learningForecastError(original, sample).loss - learningForecastError(estimate, sample).loss;
    if (!windows.has(row.roomId)) windows.set(row.roomId, []);
    windows.get(row.roomId).push({...sample, delta});
    room.sum += delta;
    room.n++;
    group.count++;
  }
  const adoptions = [...groups.values()].map(group => {
    const values = [...group.rooms.values()].map(room => room.sum / room.n);
    return {...group, rooms: values.length, improved: values.filter(value => value > 1e-12).length,
      worse: values.filter(value => value < -1e-12).length, delta: values.reduce((a, b) => a + b, 0) / values.length};
  }).sort((a, b) => a.id.localeCompare(b.id) || b.version - a.version || b.rooms - a.rooms);
  const deltas = [...windows.values()].map(rows => {
    const selected = separateWindows(rows);
    return selected.reduce((sum, row) => sum + row.delta, 0) / selected.length;
  });
  const compared = deltas.length;
  const improved = deltas.filter(delta => delta > 1e-12).length;
  const worse = deltas.filter(delta => delta < -1e-12).length;
  return {adoptions, adoptionEffect: {compared, improved, worse, tied: compared - improved - worse,
    delta: compared ? deltas.reduce((sum, delta) => sum + delta, 0) / compared : null}};
}

export function learningDiagnostics({sessions, decisions, points, samples, cards = [], facts, at}) {
  decisions = visibleDecisions(decisions, at);
  cards = cards.filter(row => row.updatedAt === undefined || row.updatedAt <= at);
  const mature = sessions.filter(row => complete(row) && row.mature === true && row.evidenceAt <= at);
  const manual = new Set(decisions.filter(intervention).map(row => row.roomId));
  const records = [...observedForecasts({decisions, points, samples, mature, manual, at})];
  return {delay: delaySummary(mature, facts, at), bias: biasSummary(records), ...adoptionSummary(records, cards)};
}
