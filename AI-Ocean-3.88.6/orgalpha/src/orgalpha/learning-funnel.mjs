import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {windowReasons} from './learning-target-window.mjs';

const minute = 60_000;
const exits = {
  retained: ['living'], ended: ['incomplete', 'immature'], mature: ['unidentified'], identified: ['noLive'],
  live: ['coverage', 'unpaired'], paired: ['noGoal'], goal: ['noPoint'],
};
const stages = {
  recorded: '已记录，含归档撤回',
  retained: '当前保留',
  ended: '已收场',
  mature: '收场满 15 分钟且核算完整',
  identified: '主播与广告户归属明确',
  live: '有同期在播读数',
  paired: '消耗与转化同截止',
  goal: '有同期有效目标',
  forecast: '已冻结三组预测',
  window: '有 10 至 12 分钟实测',
  clean: '核算一致且无干扰',
  positive: '有新增消耗，可核对成本',
  independent: '同场剔除重叠窗口',
  covered: '相似场次和经验均有依据',
};

const reasons = {
  withdrawn: '归档已撤回',
  living: '尚未收场',
  incomplete: '收场核算不完整',
  immature: '还没有收场满 15 分钟后的读数',
  unidentified: '主播或广告户归属待核',
  noLive: '仅有历史或收场记录，缺同期在播读数',
  coverage: '消耗覆盖范围尚未核实',
  unpaired: '在播读数不同步、有缺口或超时',
  noGoal: '同期缺少有效目标，仅保留事实',
  noPoint: '有同期目标，尚无预测点',
  invalid: '预测点时间、条件或目标版本不符',
  unfrozen: '缺少可核验的当时预测',
  short: '预测后不足 10 分钟已收场',
  missing: '缺少预测后 10 至 12 分钟的同期读数',
  ...windowReasons,
  confounded: '窗口受干扰或发生订正',
  mismatch: '核算结果与预测点或收场读数不一致',
  zero: '窗口零消耗，仅保留数量误差',
  overlap: '同场窗口重叠，不重复计票',
  noCases: '没有匹配的历史场次',
  noCards: '没有可用于对照的经验',
};
const windowCode = new Map(Object.entries(windowReasons).map(([code, reason]) => [reason, code]));

const withdrawalReasons = {
  absent: '完整归档中已无该场次。',
  confirmedAbsent: '中心归档曾确认该场次，后续完整归档未再包含该场次。',
  absentTwice: '连续两次完整归档均未找到该场次。',
  scopeChanged: '归档已改用其他核算来源或口径。',
  legacyConfirmed: '旧记录显示归档先确认后撤回。按当时规则推断，后续完整归档未再包含该场次。旧记录未保存原始响应。',
  legacyRepeated: '旧记录显示归档先缺席后撤回。按当时规则推断，连续两次完整归档均未找到该场次。旧记录未保存原始响应。',
  legacy: '中心归档已撤回，旧记录未保存具体原因。',
};

export function withdrawalInfo(session, record, points, confirmation, previous, inferPriorAbsence) {
  const {roomId, awemeId, anchorName, accountIds} = session;
  const rawSource = record.source ?? session.source;
  const source = ['state', 'archive'].includes(rawSource) ? rawSource : 'unknown';
  const prior = confirmation?.roomId === roomId && confirmation.binding === session.binding ? confirmation.asOf : null;
  const knownTime = value => Number.isSafeInteger(value) && value >= session.endedAt && value <= record.asOf;
  const confirmedAt = knownTime(record.confirmedAt) ? record.confirmedAt : knownTime(prior) ? prior : null;
  let firstMissingAt = knownTime(record.firstMissingAt) ? record.firstMissingAt : null;
  let code = Object.hasOwn(withdrawalReasons, record.code) ? record.code : 'legacy';
  if (record.code === undefined && inferPriorAbsence && session.sourceMetric !== 'ad' &&
      session.status === 'END' && knownTime(session.endedAt) && beijingDay(session.endedAt) < beijingDay(record.asOf)) {
    if (confirmedAt && confirmedAt < record.asOf) code = 'legacyConfirmed';
    else if (!confirmedAt && source === 'state' && previous?.roomId === roomId && previous.binding === session.binding &&
        previous.active === false && previous.pending && knownTime(previous.asOf) && previous.asOf < record.asOf) {
      code = 'legacyRepeated';
      firstMissingAt = previous.asOf;
    }
  }
  return {roomId, awemeId, anchorName, accountIds, source, asOf: record.asOf, confirmedAt, firstMissingAt,
    archiveEmpty: record.archiveEmpty ?? null, points, code, reason: withdrawalReasons[code]};
}

function missingWindowReason(session, point) {
  return session.endedAt && session.endedAt < point.through + 10 * minute ? 'short' : 'missing';
}

export function windowReason(session, point) {
  return reasons[missingWindowReason(session, point)];
}

const blocked = row => row.spendCoverage !== undefined && row.spendCoverage !== 'confirmed';
const sorted = rows => rows.sort((a, b) => b.rooms - a.rooms || b.points - a.points);
const groups = rows => Map.groupBy(rows, row => row.roomId);
const sum = rows => rows.reduce((count, row) => count + row.points, 0);

export function frozenGoal(row, policy) {
  const goal = row.goalAtObservation;
  if (!policy.validGoal(goal)) return null;
  if (goal.goalAt === undefined && goal.goalSource === undefined && goal.goalVersion === undefined) return goal;
  const through = goal.goalSource === 'ad' ? row.evidenceAt : row.paired?.through;
  const at = Math.min(through, row.evidenceAt, row.endedAt ?? Infinity);
  return policy.validGoalVersion(goal, at) ? goal : null;
}

function roomLoss(session, live, status, at) {
  const {endedAt, paired} = session;
  if (session.status !== 'END') return 'living';
  if (!session.complete || !paired || paired.through !== endedAt || paired.spendFen !== session.sessionSpendFen ||
      paired.orderCount !== session.orderCount || paired.unmatchedSpendFen !== 0) return 'incomplete';
  if (!session.mature || !Number.isSafeInteger(session.ordersAt) ||
      session.ordersAt < endedAt + 15 * minute || session.ordersAt > at) return 'immature';
  if (!session.identified) return 'unidentified';
  if (!live.length) return 'noLive';
  if (blocked(session) || live.every(blocked)) return 'coverage';
  if (!status.pairedFacts) return 'unpaired';
  if (!status.goalFacts) return 'noGoal';
  return status.points ? null : 'noPoint';
}

function learningStatus({session, facts, points, at, policy}) {
  const {roomId, binding, startedAt, endedAt} = session;
  const live = facts.filter(row => row.roomId === roomId && row.binding === binding && row.startedAt === startedAt &&
    row.status === 'LIVING' && row.evidenceAt <= at && row.observedAt <= (endedAt ?? at));
  const paired = live.filter(row => row.complete && row.paired?.through > startedAt &&
    row.paired.through <= row.evidenceAt && row.evidenceAt - row.paired.through <= 2 * minute &&
    row.paired.unmatchedSpendFen === 0 && row.paired.orderCount === row.orderCount && !blocked(row));
  const observed = new Set(points.filter(point => policy.validLearningPoint(point) && point.at <= at)
    .map(point => point.through));
  const goals = paired.filter(row => observed.has(row.paired.through) || frozenGoal(row, policy));
  const status = {liveFacts: live.length, pairedFacts: paired.length, goalFacts: goals.length,
    points: points.length, comparable: 0, reason: null};
  return {status, code: roomLoss(session, live, status, at)};
}

function completeWindow(point, sample, session) {
  return Number.isSafeInteger(sample?.durationMs) && sample.durationMs >= 10 * minute && sample.durationMs <= 12 * minute &&
    point.through + sample.durationMs <= session.endedAt;
}

function decisionCode(row) {
  if (row.notSubmitted) return 'notSubmitted';
  if (row.phase === 'failed' || row.strategy?.state === 'failed') return 'failed';
  if (row.strategy?.state === 'shadow') return 'shadow';
  if (row.strategy?.state === 'pending' || row.strategy?.state === 'expired') return 'pending';
  if (row.phase === 'skipped') return 'skipped';
  if (row.phase === 'decided' || row.phase === 'unconfirmed') return 'unconfirmed';
  if (row.phase === 'hold') return 'hold';
  if (row.phase === 'verified') return 'verified';
  return 'observed';
}

function decisionSummary(decisions, comparable, policy) {
  const labels = {hold: '维持投放', observed: '只读观察', verified: '已核实调整', failed: '分析或执行失败',
    notSubmitted: '网关已确认未发送',
    shadow: '影子建议未执行', pending: '等待批准或已过期', unconfirmed: '等待回读', skipped: '等待后续读数或本轮跳过'};
  return [...Map.groupBy(decisions, decisionCode)].map(([code, rows]) => {
    const ids = new Set(), rooms = new Set();
    let within = 0, over = 0;
    for (const row of rows) {
      rooms.add(row.roomId);
      if (!row.pointId) continue;
      const key = policy.sampleKey({...row, id: row.pointId});
      if (ids.has(key)) continue;
      ids.add(key);
      const sample = comparable.get(key);
      if (!sample || sample.action !== row.action || !['hold', 'observed', 'verified'].includes(code)) continue;
      if (policy.sampleStance(sample) === 'within') within++;
      else over++;
    }
    return {code, label: labels[code], count: rows.length, rooms: rooms.size, points: ids.size, within, over};
  });
}

function anchorStats(session) {
  const {anchorName, awemeId, accountIds, orderAnalysis} = session;
  return {anchorName, awemeId, accountIds, roomIds: [],
    ...(orderAnalysis?.targetCount && {targetOrders: orderAnalysis.targetCount, targetCostFen: orderAnalysis.targetCostFen}),
    rooms: 0, points: 0, comparable: 0, spendMaeFen: 0, ordersMae: 0,
    improved: 0, worse: 0, tied: 0, delta: 0};
}

function averageStats(row) {
  const {comparable, improved, worse, tied} = row;
  const compared = improved + worse + tied;
  return {...row, spendMaeFen: comparable ? row.spendMaeFen / comparable : null,
    ordersMae: comparable ? row.ordersMae / comparable : null, delta: compared ? row.delta / compared : null};
}

export function learningFunnel({sessions, withdrawn, facts, decisions, points, samples, policy, replay, at}) {
  const outcomes = policy.latestSamples(samples, at, null);
  const counts = Object.fromEntries(Object.entries(stages).map(([code, label]) => [code, {code, label, rooms: 0, points: 0}]));
  const status = new Map(), losses = new Map(), anchors = new Map(), comparable = new Map();
  const windows = groups(points);
  function add(code, size) {
    counts[code].rooms++;
    counts[code].points += size;
  }
  function lose(code, roomId, size) {
    if (!losses.has(code)) losses.set(code, {code, label: reasons[code], rooms: new Set(), points: 0});
    const row = losses.get(code);
    row.rooms.add(roomId);
    row.points += size;
  }
  counts.recorded.rooms = sessions.length + withdrawn.length;
  counts.recorded.points = points.length + sum(withdrawn);
  for (const row of withdrawn) lose('withdrawn', row.roomId, row.points);
  for (const session of sessions) {
    const {roomId, binding} = session;
    const rows = windows.get(roomId) ?? [];
    const {status: room, code} = learningStatus({session, facts: facts.get(roomId) ?? [], points: rows, policy, at});
    status.set(roomId, room);
    for (const [step, causes] of Object.entries(exits)) {
      add(step, rows.length);
      if (causes.includes(code)) break;
    }
    if (code) {
      lose(code, roomId, rows.length);
      room.reason = reasons[code];
      continue;
    }
    if (!anchors.has(binding)) anchors.set(binding, anchorStats(session));
    const anchor = anchors.get(binding);
    anchor.rooms++;
    anchor.roomIds.push(roomId);
    anchor.points += rows.length;
    const eligible = [], forecasts = new Map();
    let frozen = 0, actual = 0, clean = 0;
    const loss = cause => {
      lose(cause, roomId, 1);
      room.reason ??= reasons[cause];
    };
    for (const point of rows) {
      if (!policy.validLearningPoint(point) || point.at > at) {
        loss('invalid');
        continue;
      }
      if (!replay.frozenLearningPrediction(point, point.prediction)) {
        loss('unfrozen');
        continue;
      }
      frozen++;
      const key = policy.sampleKey(point);
      const sample = outcomes.get(key);
      if (!completeWindow(point, sample, session)) {
        loss(missingWindowReason(session, point));
        continue;
      }
      actual++;
      if (session.manual || sample.confounded) {
        loss(session.manual ? 'manual' : windowCode.get(sample.reason) ?? 'confounded');
        continue;
      }
      if (sample.endedAt !== session.endedAt || sample.spendFen > session.sessionSpendFen || sample.orders > session.orderCount ||
          !policy.usableLearningSample(sample) || sample.goalVersion !== point.goalVersion ||
          sample.goalSource !== point.goalSource || sample.goalAt !== point.goalAt) {
        loss('mismatch');
        continue;
      }
      if (sample.spendFen === 0) {
        clean++;
        loss('zero');
        continue;
      }
      if (!replay.comparableLearningResult(point, sample)) {
        loss('mismatch');
        continue;
      }
      clean++;
      comparable.set(key, sample);
      forecasts.set(sample.id, point.prediction);
      eligible.push(sample);
      const error = replay.learningForecastError(point.prediction.knowledge, sample);
      anchor.spendMaeFen += error.spendErrorFen;
      anchor.ordersMae += error.ordersError;
    }
    if (frozen) add('forecast', frozen);
    if (actual) add('window', actual);
    if (clean) add('clean', clean);
    if (!eligible.length) continue;
    room.comparable = eligible.length;
    room.reason = null;
    anchor.comparable += eligible.length;
    add('positive', eligible.length);
    const selected = policy.separateWindows(eligible);
    add('independent', selected.length);
    if (selected.length < eligible.length) lose('overlap', roomId, eligible.length - selected.length);
    let covered = 0, delta = 0;
    for (const sample of selected) {
      const {cases, cards, similar, knowledge} = forecasts.get(sample.id);
      if (!cases || similar.fallback) lose('noCases', roomId, 1);
      else if (!cards.length || knowledge.fallback) lose('noCards', roomId, 1);
      else {
        covered++;
        delta += replay.learningForecastError(similar, sample).loss - replay.learningForecastError(knowledge, sample).loss;
      }
    }
    if (covered) {
      add('covered', covered);
      const value = delta / covered;
      anchor.delta += value;
      anchor[value > 1e-12 ? 'improved' : value < -1e-12 ? 'worse' : 'tied']++;
    }
  }
  return {status, funnel: {stages: Object.values(counts), withdrawn, anchors: sorted([...anchors.values()].map(averageStats)),
    losses: sorted([...losses.values()].map(row => ({...row, rooms: row.rooms.size}))),
    decisions: decisionSummary(decisions, comparable, policy)}};
}
