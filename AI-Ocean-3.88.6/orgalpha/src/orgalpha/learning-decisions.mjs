import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {adLearningBasis, adLearningGoal, sameAdReading} from './ad-learning.mjs';
import {analysisRedactor} from './advice.mjs';
import {canForecast, pointContext, validGoal} from './learning-evidence.mjs';
import {goalSnapshot} from './learning-target.mjs';
import {expertCurrent} from './expert-reference.mjs';
import {lessonScenes} from './operator-scene.mjs';
import {recentPairedEvidence} from './learning-operator-windows.mjs';
import {comparisonRequest, comparisonResult, operatorReference, primaryInstructions, primaryResult} from './learning-model.mjs';
import {amountAction, changeFields, changeValues, latestSamples, matchCondition, rankCards, validAmountChange} from './learning-policy.mjs';
import {isAccountId} from './client-validation.mjs';

export const policyVersion = 'orgalpha-ad-learning-2';
const tenMinutes = 600_000;
const trendRules = '本场同截止增量窗口按约 5、10、20 分钟取真实读数差，按实际时长毫秒比较节奏。'
  + '这些窗口彼此重叠，也与本场最近核算时段重叠，禁止相加、补数或分摊到户和广告。'
  + '新增消耗或新增广告归因付费次数为零时成本为 null。'
  + '累计成本健康、近期稳定或改善且仍有目标缺口时，在真实授权范围内优先争取增量。近期持续恶化或回传不足时等待复核，不新增放量。累计超标时不能因短窗好转解除限制。'
  + '仅辅助判断整场趋势，回传可能延迟，不能据此单独启停、调价、放量或创建广告。';
const stopped = () => clientError(409, '历史辅助的授权、版本或核算证据已变化，本轮未采纳。');
const summary = ({id, version, text, score, stance, axes, support, against, examples, condition, operator}) =>
  ({id, version, text, score, stance, axes, support, against, examples, condition, ...(operator && {operator})});
const validModel = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(name);
const reducing = operation => operation?.action === 'pause' || operation?.next < operation?.previous &&
  (operation.action === 'adjust' || amountAction(operation.action) && validAmountChange(operation));
const reason = phase => phase === 'verified' ? '已按原请求核实。' : phase === 'unconfirmed'
  ? '回执待核实，暂不评价。' : '原请求未生效或已撤销。';

function approximate(value) {
  if (!value) return null;
  const spendFen = Math.round(value.spendFen), orders = Math.round(value.orders);
  return [spendFen, orders].every(n => Number.isSafeInteger(n) && n >= 0) ? {spendFen, orders} : null;
}

function receiptChange({target, source, route, previous}) {
  if (source === 'creation') return {action: 'create', next: false};
  if (!target || !isAccountId(target.id)) return null;
  const fields = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(key => Object.hasOwn(target, key));
  if (fields.length !== 1) return null;
  const [field] = fields, next = target[field];
  if (field === 'enabled') return typeof next === 'boolean' ? {action: next ? 'enable' : 'pause', next} : null;
  if (field === 'rate') return Number.isSafeInteger(next) ? {action: 'adjust', next} : null;
  if (route !== 'api' || !validAmountChange({edition: target.edition, previous, next})) return null;
  return {action: field === 'budgetFen' ? 'budget' : 'bid', next};
}

function increments({from, through, spendFen, orders}) {
  return {起点毫秒: from, 截止毫秒: through, 新增消耗分: spendFen, 新增广告归因付费次数: orders};
}

function roomWindows(store, session, input, at) {
  const facts = store.list('session', {roomId: session.roomId, versions: true, limit: 256});
  const gap = store.get('trendBreak', session.roomId);
  const {recent, trends} = recentPairedEvidence(session, facts, at, gap?.at);
  const windows = {};
  if (recent.length) windows.本场最近核算时段 = recent.map(increments);
  if (trends.length) windows.本场同截止增量窗口 = trends.map(row => ({
    窗口分钟: row.minutes, 实际时长毫秒: row.durationMs, ...increments(row),
    广告归因付费成本分: row.costFen,
  }));
  // 只裁减可选参考，保留全量广告、授权范围和原有相邻时段。
  const fits = () => input.length + JSON.stringify(windows).length - 1 <= 256 * 1024;
  if (!fits()) delete windows.本场同截止增量窗口;
  if (!fits()) delete windows.本场最近核算时段;
  const activity = rows => rows.flatMap(({minutes, spendFen, orders, durationMs}, i) =>
    spendFen || orders ? [[minutes ?? i, spendFen, orders, durationMs]] : []);
  const evidence = [gap?.at, windows.本场最近核算时段 ? activity(recent) : [],
    windows.本场同截止增量窗口 ? activity(trends) : []];
  return {windows, evidence};
}

function withWindows(input, windows) {
  if (!windows.本场最近核算时段 && !windows.本场同截止增量窗口) return input;
  return JSON.stringify({...JSON.parse(input), ...windows});
}

export function validSession(session, room) {
  return !!session && !!room && session.company === 'orgalpha' && session.sourceMetric === 'ad' &&
    (room.company === undefined || room.company === 'orgalpha') && session.roomId === room.roomId &&
    session.learningKey === (room.learningKey ?? null) && session.startedAt === room.startedAt && session.awemeId === room.awemeId && session.anchorId === room.anchorId &&
    session.status === room.status && session.endedAt === room.endedAt &&
    room.orderAnalysis?.source === 'ad' && room.orderAnalysis.scope === 'room' &&
    session.orderAnalysis.mode === room.orderAnalysis.mode &&
    session.orderAnalysis.targetCostFen === room.orderAnalysis.targetCostFen &&
    session.orderAnalysis.targetCount === room.orderAnalysis.targetCount &&
    Array.isArray(room.accountIds) && isDeepStrictEqual(session.accountIds, room.accountIds.toSorted());
}

function referenceNotice({reviewCount, patternCount, operatorLessons}) {
  const opening = Number.isSafeInteger(reviewCount) && reviewCount > 0 && reviewCount <= 5 ?
    '初判已提供 ' + reviewCount + ' 场匿名复盘。' : '';
  const patterns = Number.isSafeInteger(patternCount) && patternCount > 0 && patternCount <= 8 ?
    '初判已提供 ' + patternCount + ' 条匿名经验归纳。' : '';
  const operations = Array.isArray(operatorLessons) && operatorLessons.length ?
    '初判已提供 ' + operatorLessons.length + ' 条匿名投手经验。' : '';
  return opening + patterns + operations;
}

function liveCards({samples, cards, utilities}, context, at) {
  const current = latestSamples(samples, at, context.binding);
  return rankCards({cards, samples: [...current.values()], context, at, utilities});
}

function pastAction({samples, cards, utilities}, point, at) {
  const contexts = new Map(), seen = new Set();
  for (const card of cards) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    if (!card.operator || card.mode !== 'auto' || card.updatedAt >= point.startedAt) continue;
    const {accountId, action, edition} = card.condition;
    const context = {...point, accountId, action, edition, ...changeValues(card.condition)};
    if (!matchCondition(card.condition, context)) continue;
    const key = JSON.stringify([accountId, action, edition, ...changeFields.map(key => context[key])]);
    contexts.set(key, context);
  }
  if (!contexts.size) return;
  const current = [...latestSamples(samples, at, point.binding).values()];
  const hits = [];
  for (const context of contexts.values()) {
    const matched = rankCards({cards, samples: current, utilities, context, at, operatorOnly: true});
    const row = matched.find(card => card.operator);
    if (row) hits.push(row);
  }
  hits.sort((a, b) => b.score - a.score || b.independent - a.independent || b.updatedAt - a.updatedAt);
  const [best] = hits;
  if (!best) return;
  if (operatorReference({...best, targetCostFen: point.targetCostFen})) return best;
}

function referenceText(card, point, decision) {
  const {id, version, score} = card;
  const evidence = operatorReference({...card, targetCostFen: point.targetCostFen});
  const text = `第 ${version} 版，按本场条件评分 ${score} 分。` + (decision?.comment ?? '') + evidence;
  return {id, version, score, text, ...(decision && {reviewed: true, used: decision.used})};
}

function candidate(session, operation, at) {
  if (!canForecast(session, at)) return null;
  const context = pointContext(session, operation, at);
  return context && {...context, id: randomUUID(), at};
}

function strategyRecord(data) {
  if (typeof data?.proposalId !== 'string' || !/^[1-9]\d{0,39}$/u.test(data.proposalId) ||
      !['shadow', 'manual', 'first', 'continuous'].includes(data.mode) ||
      !['hold', 'shadow', 'pending', 'approved', 'verified', 'failed', 'expired', 'skipped'].includes(data.state) ||
      typeof data.candidate?.id !== 'string' || !/^C\d{1,6}$/u.test(data.candidate.id) ||
      !['hold', 'budget', 'bid', 'adjust', 'pause'].includes(data.candidate.action)) return null;
  const {proposalId, mode, state, candidate: {id, action}} = data;
  const autonomous = data.autonomous === true && (mode === 'continuous' || mode === 'shadow');
  return {proposalId, mode, state, ...(autonomous && {autonomous: true}), candidate: {id, action}};
}

const notSubmitted = row => row?.notSubmitted === true && row.sentAt === null &&
  (row.state === 'failed' || row.state === 'cancelled');

function executionTimes(previous, receipt, phase, time) {
  if ((phase === 'failed' || phase === 'skipped') && notSubmitted(receipt)) {
    return {sentAt: null, receivedAt: null, recordedAt: time, notSubmitted: true};
  }
  const valid = value => Number.isSafeInteger(value) && value >= previous.at && value <= time;
  const sentAt = previous.sentAt ?? (valid(receipt?.sentAt) ? receipt.sentAt : null);
  const observed = valid(receipt?.observedAt) && receipt.observedAt >= (sentAt ?? previous.at);
  if (phase === 'verified' && previous.strategy?.autonomous && (previous.strategy.mode !== 'continuous' ||
      receipt.notSubmitted || sentAt === null || sentAt !== receipt.sentAt || !observed)) return null;
  const receivedAt = phase === 'verified' ? (observed ? receipt.observedAt : time) : null;
  return {sentAt, receivedAt, recordedAt: time};
}

export function createLearningDecisions({store, now, resolve, watchSession, history, predict: forecast, setGoal, reconcile, permitted, warn,
  watchReferences, latestView, onAgentDecision}) {
  const comparisons = new Map();
  function cancelComparisons(binding) {
    for (const [controller, owner] of comparisons) {
      if (binding === undefined || owner === binding) controller.abort(stopped());
    }
  }

  function predict(point) {
    return {...point, prediction: forecast(point)};
  }

  function observe(session, at) {
    const action = 'observe', accountId = session.accountId ?? null, edition = 'room';
    const point = candidate(session, {action, accountId, edition}, at);
    if (!point) return;
    const previous = store.get('lastObservation', point.roomId);
    if (previous && previous.binding === point.binding && point.through < previous.through + tenMinutes) return;
    store.append('point', point.id, predict(point), at);
    store.append('lastObservation', point.roomId, {roomId: point.roomId, binding: point.binding, through: point.through}, at);
  }

  function begin({kind, room, accountId: requestedAccount, model, targetCostFen, targetOrders, edition, input,
    history: consent, crossAccount}) {
    const at = now();
    const analysis = kind === 'analysis';
    const whole = kind === 'managed' && requestedAccount === null;
    if (!['analysis', 'managed', 'creation'].includes(kind)) return;
    const currentSession = watchSession(room.roomId);
    let session = currentSession();
    if (!validSession(session, room) || !sameAdReading(session.orderAnalysis, room.orderAnalysis) || !permitted(requestedAccount) ||
        requestedAccount !== null && !session.accountIds.includes(requestedAccount) ||
        !isDeepStrictEqual(adLearningBasis(room, at), session.paired)) return;
    const single = kind === 'managed' && !whole && consent === true && session.accountIds.every(permitted) &&
      (session.accountIds.length === 1 || crossAccount === true) &&
      store.get('setting', session.binding)?.history === true;
    const data = analysis || whole || single ? JSON.parse(input) : null;
    const reading = data?.orderAnalysis;
    if (analysis && !sameAdReading(room.orderAnalysis, reading)) return;
    const current = analysis || (whole || single) && data.核算截止时间毫秒 === session.paired.through &&
      data.本场消耗分 === session.sessionSpendFen && data.本场归因付费次数 === session.orderCount;
    const {windows, evidence} = current ? roomWindows(store, session, input, at) : {windows: {}};
    const analysisInput = analysis && JSON.stringify({orderAnalysis: {...session.orderAnalysis, reason: reading.reason}, ...windows});
    const verifiedGoal = adLearningGoal(session.orderAnalysis);
    const recordOnly = model === undefined && consent === undefined && crossAccount === undefined && !!verifiedGoal;
    if (kind === 'managed' && !recordOnly && !validModel(model)) return;
    const goal = analysis ? verifiedGoal ?? (validGoal(session) ? session : null) : {targetCostFen, targetOrders};
    if (!analysis && (!validGoal(goal) || verifiedGoal && !isDeepStrictEqual(goal, verifiedGoal))) return;
    if (kind === 'managed' && !verifiedGoal &&
        (session.orderAnalysis.targetCostFen !== null || session.orderAnalysis.targetCount !== null)) return;
    if (goal === null) session = {...session, accountId: null, targetCostFen: null, targetOrders: null};
    else if (validGoal(goal)) session = setGoal(session, goal, requestedAccount, kind);
    let accountId = whole ? null : requestedAccount ?? session.accountId ?? null;
    const {roomId, binding} = session;
    const currentReferences = watchReferences();
    const setting = store.get('setting', binding);
    const permission = () => analysis ||
      session.accountIds.every(permitted) && (session.accountIds.length === 1 || crossAccount === true);
    const creationConsent = kind === 'creation' && consent === undefined && session.accountIds.length === 1 && setting?.history === true;
    const approved = (consent === true || creationConsent) && permission();
    const control = session.trial === 'control' || !!setting?.trial && session.trial !== 'assisted';
    const enabled = approved && setting?.history === true && !control;
    function canReferenceReviews() {
      if (!approved || !permission() || control || (!analysis || setting) && !enabled) return false;
      try {
        const current = currentSession();
        return validSession(current, room) && current.identified && current.status === 'LIVING' && !current.corrected &&
          (kind !== 'managed' || current.targetCostFen === targetCostFen && current.targetOrders === targetOrders &&
            current.goalVersion === session.goalVersion && current.firstSeenAt === session.firstSeenAt) &&
          current.binding === binding && current.trial === session.trial && isDeepStrictEqual(setting, store.get('setting', binding));
      } catch (error) {
        warn(error);
        return false;
      }
    }
    const canReferencePatterns = canReferenceReviews;
    function matchesManagedGrant(grant, currentRoom) {
      return kind === 'managed' && !recordOnly && enabled && validSession(session, currentRoom) &&
        grant.roomId === roomId && (grant.accountId ?? null) === requestedAccount &&
        grant.history === true && (grant.crossAccount === true) === (crossAccount === true) &&
        grant.targetCostFen === targetCostFen && grant.targetOrders === targetOrders &&
        (grant.model === model || !!verifiedGoal && !Object.hasOwn(grant, 'model'));
    }
    function matchesExpert(expert, view, allowCrossAccount) {
      if (!expert || expert.kind !== kind || expert.roomId !== roomId || expert.startedAt !== session.startedAt ||
          view?.health?.knowledge?.local !== true || !currentReferences()) return false;
      if (allowCrossAccount !== (kind !== 'creation' && crossAccount === true) || !approved || control) return false;
      const latest = latestView(), at = now();
      return !!latest && expertCurrent(expert, view, allowCrossAccount, at) &&
        (view === latest || expertCurrent(expert, latest, allowCrossAccount, at));
    }
    const id = randomUUID();
    const source = JSON.stringify({orderAnalysis: session.orderAnalysis, 关联广告户数: session.accountIds.length, ...windows});
    const redact = analysisRedactor(session, [], [], []);
    const base = {id, roomId, binding, kind, at, accountId, edition, model: validModel(model) ? model : null,
      policyVersion, targetCostFen: session.targetCostFen, targetOrders: session.targetOrders, ...goalSnapshot(session, at),
      trial: session.trial, initialReason: null, originalForecast: null, forecastSource: null, initialAction: null, offered: [], adopted: [], comparison: '', forecast: null};
    let saved, point, alternative, comparedPoint, reference, consulted = false, judged = false;
    const canUse = (localReference = false) => {
      const current = currentSession();
      return permission() && validSession(current, room) && current.binding === binding && (!current.manual || localReference &&
        !current.manualMark && !store.list('decision', {roomId, binding}).some(row => row.kind === 'manual' &&
          (row.phase === 'unconfirmed' || row.sourceUnknown))) && permitted(accountId) &&
        current.updatedAt === session.updatedAt && canForecast(current, now()) &&
        current.paired?.spendFen === session.paired?.spendFen && current.paired?.orderCount === session.paired?.orderCount &&
        current.sessionSpendFen === session.sessionSpendFen && current.orderCount === session.orderCount &&
        current.trial === session.trial && isDeepStrictEqual(setting, store.get('setting', binding));
    };
    function requireCurrent() {
      if (base.referenceAccountIds) checkReferences();
      if (!canUse()) throw stopped();
      const ledger = history(binding), at = now();
      const offered = liveCards(ledger, comparedPoint, at).slice(0, reference ? 3 : 4);
      if (!isDeepStrictEqual(base.offered, offered.map(summary))) throw stopped();
      if (reference) {
        const current = pastAction(ledger, comparedPoint, at);
        if (!current || !isDeepStrictEqual(summary(reference), summary(current))) throw stopped();
      }
    }

    function checkComparison() {
      if (base.referenceAccountIds) checkReferences();
      if (consulted) requireCurrent();
    }

    function operatorInsight() {
      if (base.referenceAccountIds) checkReferences();
      if (kind !== 'analysis' || !enabled || point?.action !== 'observe' || !canUse(true)) return '';
      if (base.operatorReference?.reviewed) {
        requireCurrent();
        return base.operatorReference.text;
      }
      const insight = pastAction(history(binding), point, now());
      if (!insight) return '';
      base.operatorReference = referenceText(insight, point);
      if (consulted && reference) {
        if (base.reviewUnavailable) base.operatorReference.unavailable = true;
        else base.operatorReference.sent = true;
      }
      return base.operatorReference.text;
    }

    function authorizedScenes(lessons) {
      const scenes = lessonScenes(lessons);
      if (crossAccount !== true && scenes?.some(row => row.范围 === '跨主播')) return;
      return scenes;
    }

    function checkReferences() {
      const accounts = currentReferences();
      if (!accounts || !session.accountIds.every(id => accounts.has(id)) || !canReferenceReviews()) throw stopped();
      // 场景合并不同路径和主播的投票，分页案例未必列出全部来源。
      base.referenceAccountIds ??= [...accounts];
    }

    function primary(raw, operation, lessons) {
      if (base.referenceAccountIds || lessons?.length) checkReferences();
      const scenes = kind === 'analysis' && lessons && canReferenceReviews() ? authorizedScenes(lessons) : undefined;
      const {result, assessment, sceneUse} = primaryResult(raw, kind, reducing(operation), scenes?.length);
      const strategy = whole && strategyRecord(operation?.strategy);
      if (strategy) base.strategy = strategy;
      if (whole && operation?.action !== 'hold') {
        if (!session.accountIds.includes(operation?.accountId) || !permitted(operation.accountId)) throw stopped();
        accountId = base.accountId = operation.accountId;
        if (operation.action === 'create') base.kind = 'creation';
      }
      if (assessment) {
        base.initialReason = assessment.reason;
        base.originalForecast = assessment.forecast;
        base.forecast = assessment.forecast;
        base.forecastSource = 'model';
      }
      judged = typeof result.text === 'string' && !!result.text.trim();
      if (judged && scenes) {
        base.sceneHits = scenes;
        if (sceneUse) base.sceneUse = sceneUse;
      }
      return result;
    }

    async function compare({action, index, edition: selected, previous, next, ask, signal, restricted}) {
      if (base.referenceAccountIds) checkReferences();
      base.initialAction = action;
      base.initialIndex = index;
      base.initialEdition = selected;
      if (amountAction(action) && validAmountChange({edition: selected, previous, next})) {
        base.initialPreviousFen = previous;
        base.initialNextFen = next;
      }
      const judgedAt = now();
      base.judgedAt = judgedAt;
      if (kind === 'managed' && restricted === true) {
        base.comparison = '专家经验回执缺失或存在冲突，本轮禁止放量。';
        return {hold: true};
      }
      const context = {action, accountId, edition: selected, previous, next};
      point = candidate(session, context, judgedAt);
      if (!point || !sameAdReading(session.orderAnalysis, room.orderAnalysis)) {
        point = null;
        base.comparison = goal === null ? '本场未设置完整的广告归因付费成本和次数目标，未引用历史。' :
          '本轮没有可用于预测的同一截止时间读数。';
        return {hold: false};
      }
      const reduce = reducing(context);
      const review = enabled && !reduce;
      let ledger;
      try {
        if (review && canUse()) ledger = history(binding);
        point = predict(point);
        alternative = reduce || ['hold', 'observe'].includes(action) ? point :
          predict(candidate(session, {action: 'hold', accountId, edition}, judgedAt));
      } catch (error) {
        warn(error);
        point = null;
        if (review) throw stopped();
        return {hold: false};
      }
      if (!base.forecast) {
        base.forecastSource = 'baseline';
        base.forecast = {hold: approximate(alternative.prediction.baseline),
          chosen: approximate(point.prediction.baseline), review: '按本场同期速度外推，十分钟后核对，未估计动作的因果影响。'};
      }
      if (reduce) {
        base.comparison = '暂停和下调不等待历史复核，按本场授权核验。';
        return {hold: false};
      }
      if (!ledger || !canUse()) {
        base.comparison = session.trial === 'control' ? '本场保留独立判断作对照。' :
          !enabled ? '仅记录本场判断，未发送历史。' : '本场条件已改变，未发送历史。';
        return {hold: false};
      }
      if (kind === 'analysis' && action === 'observe' && point.edition === 'room' && typeof ask === 'function') {
        reference = pastAction(ledger, point, judgedAt);
      }
      const cards = liveCards(ledger, point, judgedAt).slice(0, reference ? 3 : 4);
      if (!cards.length && !reference) {
        base.comparison = '没有同时满足适用条件和独立验证要求的经验。';
        return {hold: false};
      }
      base.offered = cards.map(summary);
      comparedPoint = point;
      const sceneHits = kind === 'analysis' && action === 'observe' && point.edition === 'room' ? base.sceneHits : undefined;
      const request = comparisonRequest({context: point, action, cards, forecast: base.forecast.chosen, reference, sceneHits});
      const controller = new AbortController();
      const active = AbortSignal.any([signal, controller.signal]);
      const approval = () => { active.throwIfAborted(); requireCurrent(); };
      approval();
      consulted = true;
      comparisons.set(controller, binding);
      let reply;
      try {
        reply = await ask({...request, signal: active, requireCurrent: approval});
        approval();
        if (sceneHits && JSON.parse(request.input).场景复核) base.sceneReviewReturned = true;
      } catch (error) {
        active.throwIfAborted();
        if (kind !== 'analysis' || ![429, 502, 503, 504].includes(error?.status) && error?.name !== 'TimeoutError') throw error;
        approval();
        base.reviewUnavailable = true;
        base.comparison = '本轮未取得历史复核结果，保留本场初判。';
        return {hold: false};
      } finally { comparisons.delete(controller); }
      let comparison;
      try { comparison = comparisonResult(reply, cards, reference); }
      catch (error) {
        if (kind !== 'analysis') throw error;
        base.comparison = '历史复核结果未通过核对，保留本场初判。';
        return {hold: false};
      }
      const {hold, operatorDecision, ...result} = comparison;
      if (operatorDecision) base.operatorReference = referenceText(reference, point, operatorDecision);
      Object.assign(base, result, {forecastSource: 'comparison'});
      const increase = action === 'enable' || action === 'create' || action === 'adjust' && point.rateDelta > 0 ||
        amountAction(action) && point.nextFen > point.previousFen;
      if (hold && !increase) base.comparison += '原判断不涉及新增放量或创建，保留原判断。';
      if (hold && increase) point = alternative;
      return {hold: hold && increase, ...(operatorDecision && !cards.length && {operatorOnly: true})};
    }

    function notifyDecision() {
      if (!onAgentDecision || !judged || !saved.initialAction || !saved.model ||
          !session.complete || session.ordersPartial || session.manual ||
          !['observed', 'hold', 'decided', 'verified'].includes(saved.phase)) return;
      try {
        const current = currentSession();
        if (!validSession(current, room) || current.binding !== binding || !permitted(saved.accountId) ||
            whole && !current.accountIds.every(permitted) || current.manual ||
            !current.identified || !current.complete || current.ordersPartial) return;
        Promise.resolve(onAgentDecision(structuredClone(saved), structuredClone(session))).catch(warn);
      } catch { warn(); }
    }

    function record(event) {
      if (saved?.notSubmitted) return;
      const time = now();
      const {phase, requestId, action, edition: selected, index, id: targetId, previous, next, reason} = event;
      const first = !saved;
      const strategy = whole && strategyRecord(event.strategy);
      if (strategy && (!base.strategy || strategy.proposalId === base.strategy.proposalId)) base.strategy = strategy;
      if ((session.trial || event.growthTrial) && !base.exposure) {
        const sent = event.modelSent === true || judged;
        base.exposure = {initial: judged, assignment: session.trial, historyEligible: enabled,
          windows: sent && !!(windows.本场最近核算时段 || windows.本场同截止增量窗口),
          expertCandidate: event.expert === true, expert: sent && event.expert === true,
          history: sent && !!(event.expert || event.patternCount || event.reviewCount || event.operatorLessons?.length ||
            base.offered.length || base.operatorReference?.sent || base.operatorReference?.reviewed),
          ...(event.growthTrial && {growthTrial: {...event.growthTrial}})};
      }
      const times = executionTimes(saved ?? base, event, phase, time);
      if (!times) return;
      const deferred = ['pending', 'shadow', 'expired', 'skipped', 'failed'].includes(base.strategy?.state);
      if (first && kind === 'managed' && phase === 'hold' && action === 'hold' && !point && !deferred &&
          !base.initialAction && (!base.strategy || base.strategy.candidate.action === 'hold')) {
        const context = candidate(session, {action, accountId, edition: selected ?? edition}, time);
        if (context) {
          try { point = predict(context); }
          catch (error) { warn(error); }
        }
      }
      if (base.referenceAccountIds || event.operatorLessons?.length || event.patternCount > 0 || event.reviewCount > 0) {
        try { checkReferences(); }
        catch {
          if (phase === 'decided') throw stopped();
          return;
        }
      }
      if (base.sceneHits && kind === 'analysis' && (phase !== 'observed' || !canReferenceReviews())) {
        delete base.sceneHits;
        delete base.sceneUse;
        delete base.sceneReviewReturned;
      }
      if (first && judged && kind === 'managed' && event.operatorLessons &&
          ['hold', 'decided', 'verified', 'unconfirmed'].includes(phase) && canReferencePatterns()) {
        const scenes = authorizedScenes(event.operatorLessons);
        if (scenes) base.sceneHits = scenes;
      }
      const references = canReferenceReviews() ? referenceNotice(event) : '';
      try {
        saved = store.transaction(() => {
          if (consulted && phase === 'decided') requireCurrent();
          const current = currentSession();
          if (!validSession(current, room) || current.binding !== binding || !permitted(accountId)) return;
          let pointId = saved?.pointId ?? null;
          if (!saved && point && !deferred && point.action === action && time < point.through + tenMinutes &&
              ['hold', 'observed', 'decided'].includes(phase)) {
            const same = store.list('point', {roomId, limit: 12}).find(row =>
              row.binding === binding && row.through === point.through && row.action === point.action && row.accountId === point.accountId &&
              row.startedAt === point.startedAt && row.band === point.band && row.spendFen === point.spendFen &&
              row.orders === point.orders && row.prediction?.sourceHash === point.prediction.sourceHash &&
              row.edition === point.edition && changeFields.every(key => row[key] === point[key]) && row.targetCostFen === point.targetCostFen &&
              row.targetOrders === point.targetOrders && row.goalVersion === point.goalVersion && row.goalAt === point.goalAt &&
              row.goalSource === point.goalSource && row.promotion === point.promotion && row.product === point.product);
            pointId = same?.id ?? store.append('point', point.id, point, time).id;
          }
          if (!saved) store.append('input', id, {roomId, binding, input: source}, time);
          const row = store.append('decision', id, {...base, pointId,
            ...(event.targetVerified && {targetVerified: true, attribution: event.attribution ?? 'unknown',
              sourceUnknown: event.attribution !== 'official'}), ...(whole && action === 'hold' && {accountId: null, kind: 'managed'}),
            ...(references && {comparison: references + base.comparison}),
            action, edition: selected ?? edition, index: index ?? null,
            ...(amountAction(action) && {route: 'api'}),
            ...(event.periodic && kind === 'analysis' && {periodic: true}),
            targetId: targetId ?? null, previous: previous ?? null, next: next ?? null, phase, requestId: requestId ?? null,
            reason: redact([base.initialReason, reason].filter(Boolean).join(' ')).slice(0, 500),
            decidedAt: saved?.decidedAt ?? time, ...times}, time);
          if (requestId) store.append('request', requestId, {id, binding, roomId, kind: row.kind}, time);
          if (requestId && resolve(roomId)) reconcile(roomId, time);
          return row;
        });
      } catch (error) {
        warn(error);
        if (consulted && phase === 'decided') throw stopped();
        return;
      }
      if (first && saved) notifyDecision();
    }
    const historyOff = consent !== true && !creationConsent || (!analysis || setting) && setting?.history !== true;
    return {compare, record, primary, checkComparison, operatorInsight, control, canReferenceReviews, canReferencePatterns,
      expertExclusion: control ? 'control' : historyOff ? 'history_off' : null,
      ...(kind === 'managed' && {matchesManagedGrant}),
      ...(analysis && {analysisInput}),
      ...((whole || single) && {managedInput: withWindows(input, windows),
        roomEvidence: [session.binding, session.corrected, session.manual, session.trial, session.promotion,
          session.product, enabled, evidence]}),
      instructions: (instructions, sceneCount) =>
        primaryInstructions(instructions + (windows.本场同截止增量窗口 ? trendRules : ''), kind, sceneCount),
      checkReferences, matchesExpert,
      explanation() {
        if (base.referenceAccountIds) checkReferences();
        return consulted ? base.comparison : '';
      }};
  }

  function receipt(row) {
    if (!row?.ok || row.state === 'prepared' || !isAccountId(row.requestId)) return;
    const change = receiptChange(row);
    if (!change) return;
    const {action, next} = change;
    const create = row.source === 'creation';
    const target = create ? row : row.target;
    const {roomId, accountId, edition} = target;
    const session = resolve(roomId);
    if (!session || !permitted(accountId) || !session.accountIds.includes(accountId)) return;
    const {requestId, state} = row;
    const {binding} = session;
    const prior = store.get('request', requestId);
    const previous = prior && store.get('decision', prior.id);
    if (prior && (prior.roomId !== roomId || prior.binding !== binding || previous?.accountId !== accountId ||
        previous.edition !== edition || previous.requestId !== requestId)) return;
    const at = now();
    const managed = (previous?.kind ?? row.source) === 'managed';
    const unattributed = managed && state === 'verified' && row.attribution !== 'official';
    const phase = unattributed ? 'unconfirmed' : state === 'verified' ? 'verified' :
      ['pending', 'partial'].includes(state) ? 'unconfirmed' : 'failed';
    if (previous && (previous.notSubmitted || previous.phase === phase && (!unattributed || previous.targetVerified) && (previous.sentAt || !row.sentAt) && !notSubmitted(row) ||
        previous.phase === 'verified' && phase !== 'verified' || previous.phase === 'hold')) return;
    const targetId = create ? (edition === 'marketing' ? row.promotionId : row.projectId) : target.id;
    if (previous && (previous.action !== action || previous.next !== next || row.source && previous.kind !== row.source ||
        !create && previous.previous !== row.previous ||
        previous.targetId !== null && previous.targetId !== targetId)) return;
    const id = prior?.id ?? randomUUID();
    const occurred = row.createdAt ?? row.sentAt ?? at;
    if (!previous && (occurred < session.startedAt || occurred > at)) return;
    const data = previous ?? {id, binding, roomId, accountId, edition, policyVersion, model: null, input: null,
      at: occurred, action, initialAction: action, kind: row.source ?? 'manual', requestId, index: null, next,
      ...(amountAction(action) && {route: row.route}),
      ...(!row.source && {sourceUnknown: true}),
      previous: row.previous ?? null, forecast: null, pointId: null, offered: [], adopted: [], comparison: ''};
    const times = executionTimes(data, row, unattributed ? 'verified' : phase, at);
    if (!times) return;
    store.transaction(() => {
      store.append('decision', id, {...data, phase, targetId,
        ...(managed && state === 'verified' && {targetVerified: true, attribution: row.attribution ?? 'unknown',
          sourceUnknown: unattributed}), decidedAt: data.decidedAt ?? occurred,
        ...(data.strategy && phase !== 'unconfirmed' && {strategy: {...data.strategy, state: phase}}),
        ...times,
        reason: [data.initialReason, unattributed ? '已核实目标值，原请求归因待核，不计入托管效果。' : notSubmitted(row) ? '网关已确认本次操作未发送。' : create && state === 'projectOnly' ?
          '仅创建关闭的父项目，单元未提交，已结案。' : reason(phase)].filter(Boolean).join(' ').slice(0, 500)}, at);
      store.append('request', requestId, {id, roomId, binding, kind: data.kind}, at);
      reconcile(roomId, at);
    });
  }
  return {begin, receipt, observe, cancelComparisons};
}
