import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {clientError} from './client-analysis.mjs';
import {adLearningGoal} from './ad-learning.mjs';
import {knowledgeRole} from './experience-reader.mjs';
import {createExpertAudit} from './expert-audit.mjs';
import {changeCard, contributionPriority, deriveCards, learningText, recheckInterruptedSources, recheckSavedSources,
  scoredCards} from './learning-cards.mjs';
import {sceneNotice} from './operator-scene.mjs';
import {coversKnowledge, knowledgeAccounts} from './operator-reader.mjs';
import {experimentBatch} from './experiment-stats.mjs';
import {createLearningDecisions, policyVersion, validSession} from './learning-decisions.mjs';
import {blindSummary, delayReplay, experienceGroup, experienceStats, forecastDelay, readExperiment, trialSummary} from './learning-evaluation.mjs';
import {archiveSnapshot, confirmsArchive, coverageLost, learningDirectory, learningFact, replacesArchive, validGoal,
  windowEvidence, windowSamples} from './learning-evidence.mjs';
import {blindEligibility, blindExperimentSummary, blindRequests, blindResult, experimentEligibility, experimentEstimate,
  experimentRequests, experimentResult, readBlindExperiment} from './learning-experiment.mjs';
import {createSimilarLookup} from './experiment-similar.mjs';
import {cardLifecycle, roomContributions} from './learning-lifecycle.mjs';
import {frozenGoal, learningFunnel, windowReason, withdrawalInfo} from './learning-funnel.mjs';
import {windowReasons} from './learning-target-window.mjs';
import {reviewRequest, reviewResult} from './learning-model.mjs';
import {createOperatorLog, learningTakeaway, operatorSamples} from './learning-operators.mjs';
import {learningPatterns} from './learning-patterns.mjs';
import * as policy from './learning-policy.mjs';
import * as forecastsPolicy from './learning-replay.mjs';
import {learningDiagnostics, learningHealth, reviewProposal, reviewSession, reviewStamp} from './learning-review.mjs';
import {createSessionCache} from './learning-session-cache.mjs';
import {createLearningStore} from './learning-store.mjs';
import {goalRevision, goalSnapshot, goalTag, observedGoal} from './learning-target.mjs';
import {hasFields, isAccountId, isAccountList} from './client-validation.mjs';

const invalid = () => clientError(400, '知识库操作、字段或场次无效。');
const forbidden = () => clientError(403, '请核对本机授权以及当前主播和关联广告户的可见范围。');
const changed = () => clientError(409, '场次证据或本机设置已更新，请刷新后重新核对。');
const unavailable = () => clientError(503, '本机知识库不可用，请检查数据目录权限和磁盘空间。');
const cardActions = new Set(['create', 'edit', 'merge', 'archive', 'restore', 'pause', 'split']);
const blank = {targetCostFen: null, targetOrders: null, product: '', promotion: false, manual: false, note: '', updatedAt: 0};
const metric = {source: 'ad', scope: 'room'};
const initial = {history: false, trial: false, updatedAt: 0};
const dayMs = 86_400_000;
const usableScope = row => row?.company === 'orgalpha' && row.sourceMetric === 'ad' && row.scope === 'room';
const {changeValues} = policy;
const {createLearningLookup, learningConditionFields, replayLearning} = forecastsPolicy;
const byRoom = items => Map.groupBy(items, item => item.roomId);
const visible = row => {
  const result = {...row};
  delete result.binding;
  delete result.anchorId;
  delete result.publicLabel;
  delete result.learningKey;
  delete result.goalAtObservation;
  delete result.previousGoalVersion;
  delete result.trialAccountId;
  if (row.condition) result.condition = visible(row.condition);
  if (row.offered) result.offered = row.offered.map(visible);
  return result;
};

function executionConflicts(decisions) {
  const verified = Map.groupBy(decisions.filter(row => row.pointId && row.phase === 'verified'), row => row.pointId);
  return sample => {
    const rows = verified.get(sample.id);
    if (!rows) return false;
    const [row] = rows;
    return rows.length !== 1 || row.action !== sample.action || row.edition !== sample.edition ||
      row.accountId !== sample.accountId || row.receivedAt >= sample.through + sample.durationMs;
  };
}

function invalidCostBands(points, evidence, previous) {
  const byPoint = new Map(points.map(row => [row.id, row]));
  const byOperation = new Map(evidence?.windows?.map(row => [row.id, row]));
  const excluded = new Set(previous.filter(row => row.invalidCostBand).map(row => row.id));
  return sample => {
    if (sample.band !== 'within' && !(sample.operator && sample.band === 'unknown' && excluded.has(sample.id))) return false;
    const before = sample.operator ? byOperation.get(sample.operatorId) : byPoint.get(sample.id);
    if (before?.spendFen !== 0 || !Number.isSafeInteger(before.orders) || before.orders <= 0 ||
        before.roomId !== sample.roomId) return false;
    if (!sample.operator) return before.startedAt === sample.startedAt && before.at === sample.at &&
      before.through === sample.through && learningConditionFields.every(key => before[key] === sample[key]);
    return evidence.complete === true && evidence.roomId === sample.roomId && evidence.binding === sample.binding &&
      evidence.receipt?.[0] === sample.startedAt && before.stage === sample.stage &&
      evidence.receipt[1] === sample.endedAt && before.status === 'ready' && before.at === sample.operatorAt &&
      before.source === sample.operatorSource && before.accountId === sample.accountId &&
      before.edition === sample.edition && before.action === sample.action && before.after?.from === sample.through;
  };
}

const excludeCostBand = (row, availableAt) => ({...row, band: 'unknown', invalidCostBand: true, confounded: true,
  reason: windowReasons.costBand, availableAt});
const logCoverage = evidence => evidence?.complete ? 'complete' : evidence?.uncertain ? 'incomplete' : null;

function check(body, fields, optional = []) {
  if (!hasFields(body, ['action', ...fields], optional)) throw invalid();
}

export function createLearning({db, scope, now, demo, goalFor, onLive, onAgentDecision}) {
  const store = createLearningStore({db, scope});
  const sessionCache = createSessionCache({db, store});
  const reviews = new Set();
  const forecasts = new Map();
  let directory, observedView, warning = null, windowsChecked = false, authorization = 0;
  const warn = () => { warning = '部分学习记录保存失败，缺失时段不参与验证。'; };
  const permitted = accountId => accountId === null || directory?.controls.has(accountId) === true;
  const logAccess = row => !!directory && !!row.accountIds?.length &&
    (directory.logAdmin || row.accountIds.every(id => directory.controls.has(id)));
  const goalAccess = (row, session) => row.accountId === null && row.goalSource === 'managed' ?
    session.accountIds.every(permitted) : permitted(row.accountId);
  const recordAccess = (row, session) => !!session && session.binding === row.binding &&
    (row.operator ? logAccess(row) : goalAccess(row, session));
  const cardAccess = (card, source) => card.operator ? logAccess(card) :
    goalAccess({accountId: card.condition.accountId, goalSource: source.goalAtObservation?.goalSource}, source);
  const inScope = row => row?.company === 'orgalpha' && row.sourceMetric === 'ad' && row.scope === 'room' && directory.permits(row);
  const available = row => inScope(row) && !store.get('withdrawal', row.roomId)?.active;

  function annotationFor(row, cutoff) {
    const tag = goalTag(store, row, cutoff);
    if (row.identified !== undefined && tag && goalAccess(tag, row)) return tag;
    const goal = adLearningGoal(row.orderAnalysis);
    if (goal) {
      const frozen = row.goalAtObservation;
      const same = frozen?.goalSource === 'ad' && frozen.targetCostFen === goal.targetCostFen && frozen.targetOrders === goal.targetOrders;
      return {...blank, ...goal, goalSource: 'ad', ...(same && goalSnapshot(frozen, row.evidenceAt))};
    }
    return blank;
  }

  function resolve(roomId) {
    if (!isAccountId(roomId) || !directory || !directory.orders || now() - directory.asOf >= 300_000) return null;
    const row = store.get('session', roomId);
    if (!available(row)) return null;
    const annotation = annotationFor(row);
    const trial = row.identified ? store.get('trial', roomId) : null;
    const showTrial = trial?.binding === row.binding && goalAccess(trial, row);
    const manual = store.get('manual', roomId);
    return {...row, ...annotation, ...(!usableScope(row) && {mature: false}), manualMark: annotation.manual,
      manual: !!(annotation.manual || manual?.binding === row.binding && manual.active),
      trial: trial?.binding === row.binding ? trial.group : null,
      trialAccountId: showTrial ? trial.accountId : null,
      trialGoal: showTrial ? trial.goal : null,
      ...(showTrial && {trialBatch: trial.batchId, trialPolicy: trial.policyVersion,
        trialScope: trial.scopeVersion, trialGoalSource: trial.goalSource})};
  }

  function sessionFor(roomId) {
    if (!isAccountId(roomId)) throw invalid();
    const row = resolve(roomId);
    if (!row) throw forbidden();
    return row;
  }

  function roomToken({roomId, startedAt, binding}, at) {
    return at + '.' + store.digest('room-token', roomId, startedAt, binding, directory.revision, at);
  }

  function writeSession({roomId, roomToken: token}) {
    const session = sessionFor(roomId);
    if (typeof token !== 'string') throw clientError(409, '缺少场次确认信息，请刷新工作台页面后重新核对。');
    const issued = Number.parseInt(token, 10);
    const age = now() - issued;
    if (!Number.isSafeInteger(issued) || age < 0 || age >= 300_000 || token !== roomToken(session, issued)) {
      throw clientError(409, '场次归属已变化或确认已过期，请刷新知识库后重新核对。');
    }
    return session;
  }

  function allowedSessions(binding) {
    const rows = new Map();
    for (const row of store.list('session', {binding})) {
      if (directory.orders && available(row)) rows.set(row.roomId, row);
    }
    return rows;
  }

  function evidence(binding, versions, rooms) {
    const superseded = new Set();
    const samples = store.list('sample', {binding, versions}).filter(row => {
      if (!recordAccess(row, rooms.get(row.roomId))) return false;
      if (!versions) return true;
      const key = JSON.stringify([row.binding, row.roomId, row.id, row.availableAt]);
      if (superseded.has(key)) return false;
      superseded.add(key);
      return true;
    });
    const allowedCard = card => {
      const source = rooms.get(card.sourceRoomId);
      return source?.binding === card.condition.binding && usableScope(source) && cardAccess(card, source);
    };
    const current = store.list('card', {binding}).filter(allowedCard);
    const ids = new Set(current.map(row => row.id));
    const cards = versions ? store.list('card', {binding, versions}).filter(card => ids.has(card.id) && allowedCard(card)) : current;
    return {samples, cards};
  }

  function ledger(binding, versions, index) {
    const rooms = index ?? allowedSessions(binding);
    const rows = evidence(binding, versions, rooms);
    const points = store.list('point', {binding}).filter(row => recordAccess(row, rooms.get(row.roomId)));
    const legacy = points.some(row => row.prediction === undefined);
    const visible = !versions && legacy ? evidence(binding, true, rooms) : rows;
    const restored = versions && legacy ? new Map() : null;
    const replay = replayLearning({points, ...visible, at: now(), restored});
    return {points, ...rows, replay, utilities: replay.utilities, restored};
  }

  const history = binding => ledger(binding, true);

  function predict(point) {
    const {binding, roomId, startedAt} = point;
    const rooms = allowedSessions(binding);
    const revision = store.evidenceRevision(binding, roomId);
    const key = store.digest('before', roomId, startedAt, revision.seq, [...rooms.keys()],
      directory.logAdmin, [...directory.controls].sort());
    let record = forecasts.get(binding);
    if (record?.key !== key) {
      record = {key, lookup: createLearningLookup(evidence(binding, false, rooms))};
      if (forecasts.size >= 32) forecasts.delete(forecasts.keys().next().value);
      forecasts.set(binding, record);
    }
    const {prediction} = record.lookup(point);
    if (revision.at >= startedAt) prediction.recheckedAt = point.at;
    return prediction;
  }

  function assign(session, at) {
    if (session.status !== 'LIVING' || !session.identified || demo) return;
    const {binding, roomId, startedAt, accountIds, anchorId, awemeId} = session;
    const setting = store.get('setting', binding);
    if (!setting?.history || !setting.trial || setting.updatedAt >= startedAt) return;
    const prior = store.get('trial', roomId);
    if (prior && (prior.binding !== binding || prior.startedAt != null && prior.startedAt !== startedAt ||
        prior.goal || !validGoal(session))) return;
    const group = prior?.group ?? experienceGroup(session);
    const batch = prior ? {batchId: prior.batchId, cutoffAt: prior.cutoffAt, policyVersion: prior.policyVersion,
      scopeVersion: prior.scopeVersion} : {...experimentBatch(at), policyVersion,
      scopeVersion: store.digest('experiment-scope', directory.revision, [...directory.controls].sort(),
        directory.knowledge ? [...directory.knowledge].sort() : null, setting.updatedAt)};
    const goal = validGoal(session) ? {targetCostFen: session.targetCostFen, targetOrders: session.targetOrders,
      product: session.product, promotion: session.promotion} : null;
    store.append('trial', roomId, {roomId, binding, ...batch, group, goal, accountIds, anchorId, awemeId, accountId: session.accountId ?? null,
      ...(goal && goalSnapshot(session, at)), startedAt, assignedAt: prior?.assignedAt ?? at}, at);
  }

  function appendTag(row, fields, accountId, source, effectiveAt, at) {
    const {roomId, binding} = row;
    const updatedAt = Math.max(at, (store.get('annotation', roomId)?.updatedAt ?? 0) + 1);
    const revision = goalRevision(row, {...fields, accountId}, source, effectiveAt);
    store.append('annotation', roomId, {roomId, binding, ...fields, accountId, ...revision, updatedAt}, at);
  }

  function saveTag(row, fields, accountId, source, at) {
    appendTag(row, fields, accountId, source, at, at);
    const {roomId} = row;
    assign(sessionFor(roomId), at);
    return sessionFor(roomId);
  }

  function setGoal(session, goal, accountId, source) {
    if (!validGoal(goal)) return session;
    const {targetCostFen, targetOrders} = goal;
    const sameScope = source === 'managed' && session.goalSource === 'managed' ? session.accountId === accountId :
      !accountId || !session.accountId || session.accountId === accountId;
    const unchanged = sameScope && session.targetCostFen === targetCostFen && session.targetOrders === targetOrders;
    if (unchanged && (source !== 'managed' || session.goalAtObservation)) return session;
    return store.transaction(() => {
      const at = now();
      let next = session;
      if (!unchanged) {
        const {product, promotion, note, manual} = annotationFor(session);
        next = saveTag(session, {product, promotion, note, manual, targetCostFen, targetOrders}, accountId, source, at);
      }
      // 托管登记发生在本轮取数之后。只冻结此刻的观察预测，保留取数时的原始目标。
      if (source === 'managed' && !next.corrected && !next.ordersPartial && !next.manual) decisions.observe(next, at);
      if (next.status === 'END') reconcile(next.roomId, at, true);
      return next;
    });
  }

  function begin(values) {
    if (values.kind !== 'managed') return decisions.begin(values);
    const {room, roomId, accountId, accountIds, model, targetCostFen, targetOrders} = values;
    const current = directory?.live.get(room?.roomId);
    if (demo || current?.status !== 'LIVING' || current.endedAt !== null || room.status !== 'LIVING' ||
        room.endedAt !== null || !directory.permits(room) || current.observedAt !== room.observedAt ||
        roomId !== undefined && roomId !== room.roomId) return;
    if (accountId === null) {
      if (!current.accountIds.every(permitted) || accountIds !== undefined &&
          (!isAccountList(accountIds) || !isDeepStrictEqual(accountIds.toSorted(), current.accountIds.toSorted()))) return;
    } else if (!current.accountIds.includes(accountId)) return;
    if ((model !== undefined || targetCostFen !== undefined || targetOrders !== undefined) && !validGoal(values)) return;
    return decisions.begin(values);
  }

  function unmarkedSession(room, session) {
    if (demo || !isAccountId(room?.anchorId) || !isAccountList(room.accountIds) || adLearningGoal(room.orderAnalysis) ||
        room.status !== 'LIVING' || room.endedAt !== null || store.get('annotation', room.roomId)) return null;
    const current = directory?.live.get(room.roomId);
    if (!current || current.status !== 'LIVING' || current.mixed || current.conflict ||
        !validSession(session, room) || !session.identified || !session.complete || session.corrected ||
        session.status !== 'LIVING' || !isDeepStrictEqual(session.paired, directory.paired(current)) ||
        session.paired.unmatchedSpendFen || session.paired.orderCount !== current.orderAnalysis.count) return null;
    return session;
  }

  function inheritGoal(room, goal) {
    if (!validGoal(goal) || !isAccountId(room?.roomId) || store.get('annotation', room.roomId)) return false;
    return store.transaction(() => {
      const session = unmarkedSession(room, resolve(room.roomId));
      if (!session) return false;
      const at = now();
      if (!addPersonalGoal(session, goal, at)) return false;
      const saved = sessionFor(room.roomId);
      assign(saved, at);
      decisions.observe(saved, at);
      return true;
    });
  }

  function addPersonalGoal(session, goal, at) {
    if (!validGoal(goal)) return false;
    const {targetCostFen, targetOrders, savedAt} = goal;
    if (savedAt !== undefined && (!Number.isSafeInteger(savedAt) || savedAt <= 0 || savedAt >= session.startedAt)) return false;
    appendTag(session, {...blank, targetCostFen, targetOrders}, null, 'personal', savedAt ?? at, at);
    return true;
  }

  function saveSample(row, prior, at) {
    delete row.availableSequence;
    if (prior) {
      const {availableAt, availableSequence, ...original} = prior;
      if (isDeepStrictEqual({...original, availableAt}, {...row, availableAt})) return;
      if (availableAt > at) throw changed();
      if (availableAt === at) row.availableSequence = (availableSequence ?? 0) + 1;
    }
    store.append('sample', row.id, row, at);
  }

  function recheckStoredWindows(at) {
    if (store.get('migration', 'executionWindows')) return;
    const checkPauses = !store.get('migration', 'livePauses');
    const samples = store.list('sample');
    if (!samples.length) return;
    const regular = samples.filter(row => !row.operator && row.confounded === false && row.durationMs > 0);
    for (const [roomId, rows] of byRoom(regular)) {
      const fact = store.get('session', roomId);
      if (!fact) continue;
      const facts = checkPauses ? store.list('session', {roomId, binding: fact.binding, versions: true}) : [];
      const pauses = facts.some(row => row.status === 'PAUSE') && windowEvidence(fact, facts, at);
      const conflicts = rows.some(row => !['observe', 'hold'].includes(row.action)) &&
        executionConflicts(store.list('decision', {roomId, binding: fact.binding}));
      if (!pauses && !conflicts) continue;
      const remaining = [];
      for (const row of rows) {
        if (row.binding === fact.binding && row.startedAt === fact.startedAt &&
            (pauses && pauses.interrupted(row.through, row.through + row.durationMs) || conflicts && conflicts(row))) {
          saveSample({...row, confounded: true, reason: windowReasons.interrupted, availableAt: at}, row, at);
        } else remaining.push(row);
      }
      if (remaining.length === rows.length) continue;
      const tag = store.get('annotation', roomId);
      const session = {...fact, ...(tag?.binding === fact.binding ? tag : annotationFor(fact))};
      recheckInterruptedSources({store, session, samples: rows, remaining, at});
    }
    store.append('migration', 'executionWindows', {at}, at);
  }

  function recheckCostBands(at) {
    if (store.get('migration', 'sourceCostBands')) return;
    const samples = store.list('sample');
    if (!samples.length) return;
    for (const [roomId, rows] of byRoom(samples)) {
      const fact = store.get('session', roomId);
      if (!fact) continue;
      const {binding} = fact;
      const own = rows.filter(row => row.binding === binding && row.startedAt === fact.startedAt);
      if (!own.length) continue;
      const evidence = store.get('operator', roomId);
      const points = own.some(row => !row.operator && row.band === 'within') ? store.list('point', {binding, roomId}) : [];
      const invalid = [], remaining = [];
      const invalidBand = invalidCostBands(points, evidence, []);
      for (const row of own) {
        if (!invalidBand(row)) remaining.push(row);
        else {
          invalid.push(row);
          saveSample(excludeCostBand(row, at), row, at);
        }
      }
      if (fact.status !== 'END' || !fact.identified) continue;
      const tag = store.get('annotation', roomId);
      const annotation = tag?.binding === binding ? tag : annotationFor(fact);
      const manual = store.get('manual', roomId);
      const session = {...fact, ...annotation, manualMark: annotation.manual,
        manual: !!(annotation.manual || manual?.binding === binding && manual.active)};
      const coverage = evidence?.binding === binding ? logCoverage(evidence) : null;
      recheckSavedSources({store, session, samples: remaining, invalid, coverage, at});
    }
    forecasts.clear();
    store.append('migration', 'sourceCostBands', {at}, at);
  }

  function reconcile(roomId, at, changedContext) {
    const current = sessionFor(roomId);
    const actions = store.list('decision', {roomId}).filter(row => row.binding === current.binding);
    const intervention = actions.some(row => row.kind === 'manual' && ['verified', 'unconfirmed'].includes(row.phase));
    const manual = store.get('manual', roomId);
    if (intervention !== (manual?.binding === current.binding && manual.active)) {
      store.append('manual', roomId, {binding: current.binding, roomId, active: intervention}, at);
    }
    const session = sessionFor(roomId);
    const frozen = reviewContext(session);
    const points = store.list('point', {roomId}).filter(row => row.binding === session.binding);
    const evidence = session.status === 'END' ? operators.read(session) : null;
    const verifyOperators = logAccess(session) || session.corrected || session.manualMark || !!changedContext;
    const previous = session.status === 'END' && verifyOperators ?
      store.list('sample', {roomId}).filter(row => row.operator && row.binding === session.binding) : [];
    if (!points.length && !evidence && !previous.length) return;
    const facts = store.list('session', {roomId, versions: true}).filter(row => row.binding === session.binding);
    const annotations = store.list('annotation', {roomId, versions: true}).filter(row => row.binding === session.binding);
    const samples = windowSamples({session: frozen, facts, points, decisions: actions, at, annotations});
    const conflicts = executionConflicts(actions);
    for (const sample of samples) if (conflicts(sample)) {
      sample.confounded = true;
      sample.reason = windowReasons.conflict;
    }
    operators.exclude(samples, actions, session, evidence);
    const sameTarget = session.targetCostFen === frozen.targetCostFen && session.targetOrders === frozen.targetOrders;
    const adjusted = sameTarget ? operatorSamples({store, session: frozen, evidence, at, annotations}) : [];
    samples.push(...adjusted);
    const invalidBand = invalidCostBands(points, evidence, previous);
    for (const [i, row] of samples.entries()) if (invalidBand(row)) samples[i] = excludeCostBand(row, at);
    const actual = new Map(samples.map(row => [row.id, row]));
    const withdrawn = previous.filter(row => !actual.has(row.id));
    for (const point of [...points, ...adjusted, ...withdrawn]) {
      const prior = store.get('sample', point.id);
      let row = actual.get(point.id);
      if (!row && !prior && !session.mature) continue;
      if (!row) row = {...point, spendFen: null, orders: null, durationMs: null, mature: session.mature,
        endedAt: session.endedAt, availableAt: at, confounded: true,
        reason: point.operator ? '投手操作的原始核算依据已失效。' : windowReason(session, point)};
      saveSample(row, prior, at);
    }
    if (session.status === 'END') {
      forecasts.delete(session.binding);
      const coverage = logCoverage(evidence);
      deriveCards({store, session, samples, at, includeOperators: verifyOperators, coverage,
        validationSamples: () => evidenceForValidation(session.binding)});
    }
  }

  function evidenceForValidation(binding) {
    return evidence(binding, true, allowedSessions(binding)).samples;
  }

  const operators = createOperatorLog({store, now, resolve, allowed: logAccess, reconcile});
  function watchReferences() {
    const version = authorization;
    return () => version === authorization ? directory?.knowledge : null;
  }

  function watchSession(roomId) {
    const version = authorization;
    return () => version === authorization && directory?.live.get(roomId) ? resolve(roomId) : null;
  }

  const decisions = createLearningDecisions({store, now, resolve, watchSession, history, predict, setGoal, reconcile, permitted, warn,
    watchReferences, latestView: () => observedView, onAgentDecision: demo ? undefined : onAgentDecision});

  function recordAbsence(row, {day, asOf, present}, previousAsOf, at) {
    const {roomId, binding, evidenceAt, observedAt, ordersAt} = row;
    const withdrawal = store.get('withdrawal', roomId);
    if (withdrawal?.active || withdrawal?.asOf > asOf || observedAt > asOf || ordersAt > asOf) return;
    const confirmed = store.get('confirmed', roomId);
    const matched = confirmed && confirmed.binding === binding;
    if ((matched ? confirmed.asOf : evidenceAt) > asOf) return;
    if (row.source !== 'archive' && !matched) {
      if (row.source !== 'state' || !row.identified || !row.complete || !row.mature || previousAsOf === asOf) return;
      const pending = store.digest('archive-miss', day, binding, evidenceAt, observedAt, ordersAt,
        row.sessionSpendFen, row.orderCount, row.accountIds.filter(permitted));
      if (withdrawal?.pending !== pending || withdrawal.asOf !== previousAsOf) {
        const save = withdrawal?.pending ? store.checkpoint : store.append;
        save('withdrawal', roomId, {roomId, binding, active: false, pending, day, source: row.source,
          archiveEmpty: present.size === 0, asOf}, at);
        return;
      }
    }
    const code = matched ? 'confirmedAbsent' : row.source === 'archive' ? 'absent' : 'absentTwice';
    store.append('withdrawal', roomId, {roomId, binding, active: true, day, source: row.source, code, asOf,
      archiveEmpty: present.size === 0, ...(matched && {confirmedAt: confirmed.asOf}),
      ...(code === 'absentTwice' && {firstMissingAt: withdrawal.asOf})}, at);
    forecasts.delete(binding);
  }

  function acceptArchive(archive, at) {
    const snapshot = archiveSnapshot(archive, directory, at);
    if (!snapshot) return false;
    const {day, asOf, present, selected, excluded, complete, slot} = snapshot;
    const latest = store.get('archiveDay', slot);
    const previousAsOf = latest?.day === day ? latest.asOf : 0;
    if (previousAsOf > asOf) return false;
    for (const item of excluded) {
      const {roomId} = item;
      const previous = store.get('session', roomId);
      if (!replacesArchive(previous, item) || !available(previous) || directory.live.has(roomId) ||
          store.get('confirmed', roomId)?.asOf > asOf || store.get('withdrawal', roomId)?.asOf > asOf) continue;
      store.append('withdrawal', roomId, {roomId, binding: previous.binding, active: true,
        source: previous.source, day, code: 'scopeChanged', asOf}, at);
      forecasts.delete(previous.binding);
    }
    if (!complete) return selected;
    if (previousAsOf < asOf) store.checkpoint('archiveDay', slot, {day, asOf}, at);
    for (const row of store.list('session')) {
      if (row.status !== 'END' || beijingDay(row.endedAt) !== day || present.has(row.roomId) || !directory.permits(row)) continue;
      recordAbsence(row, snapshot, previousAsOf, at);
    }
    return selected;
  }

  function confirmRoom(room, previous, fact, withdrawal, asOf, at) {
    const {roomId, observedAt, orderAnalysis} = room;
    const ordersAt = observedAt;
    const prior = store.get('confirmed', roomId);
    if (!fact?.complete && !(directory.permits(previous) && confirmsArchive(previous, room))) return false;
    const expanded = fact && previous && fact.accountIds.length > previous.accountIds.length;
    const stale = (before, current) => before > current || expanded && before === current;
    if (stale(prior?.asOf, asOf) || stale(withdrawal?.asOf, asOf) ||
        stale(prior?.observedAt, observedAt) || stale(prior?.ordersAt, ordersAt)) return false;
    const {binding} = fact ?? previous;
    if (prior?.observedAt === observedAt && orderAnalysis.spendFen !== previous?.sessionSpendFen ||
        prior?.ordersAt === ordersAt && orderAnalysis.count !== previous?.orderCount ||
        prior?.asOf === asOf && prior.binding !== binding && prior.observedAt === observedAt && prior.ordersAt === ordersAt) return false;
    const confirmation = {roomId, binding, asOf, observedAt, ordersAt};
    if (!isDeepStrictEqual(prior, confirmation)) store.checkpoint('confirmed', roomId, confirmation, at);
    if (withdrawal?.active || withdrawal?.pending) {
      store.append('withdrawal', roomId, {roomId, binding, active: false, asOf}, at);
      forecasts.delete(binding);
    }
    return true;
  }

  function resetAuthorization() {
    authorization++;
    sessionCache.clear();
    decisions.cancelComparisons();
    operators.reset();
    forecasts.clear();
  }

  function clearDirectory() {
    directory = null;
    observedView = null;
    resetAuthorization();
  }

  function ingest(rooms, archive = null) {
    const at = now();
    const processed = store.transaction(() => {
      const latest = store.get('directory', 'current');
      if (latest?.asOf > directory.asOf) {
        clearDirectory();
        throw changed();
      }
      if (!archive && latest?.asOf !== directory.asOf) store.checkpoint('directory', 'current', {asOf: directory.asOf}, at);
      if (!directory.orders || at - directory.asOf >= 300_000) return;
      const selected = archive ? acceptArchive(archive, at) : rooms;
      if (!selected) throw changed();
      let accepted = 0;
      if (!windowsChecked) {
        recheckStoredWindows(at);
        recheckCostBands(at);
      }
      const observed = archive ? {...directory, asOf: archive.asOf} : directory;
      for (const item of selected) {
        if (!isAccountId(item?.roomId)) continue;
        const room = archive ? {...item, learningKey: item.learningKey, status: 'END'} : item;
        const {roomId} = room;
        const previous = store.get('session', roomId);
        const withdrawal = previous && store.get('withdrawal', roomId);
        if (!archive && withdrawal?.active) continue;
        const fact = learningFact({room, previous, directory: observed, digest: store.digest, at, archive});
        // 拒收的异常读数不写入场次，单独记下断点，防止恢复后跨段计算。
        if (!archive && !fact && previous?.status === 'LIVING' && previous.paired &&
            (room.status !== 'LIVING' || room.observedAt < previous.observedAt ||
              !observed.permits(previous) || !observed.permits(room) ||
              !isDeepStrictEqual(previous.paired, observed.paired(room)))) {
          const gap = store.get('trendBreak', roomId);
          if (!gap || gap.at <= previous.evidenceAt) store.checkpoint('trendBreak', roomId, {roomId, at}, at);
        }
        if (!archive && !fact && coverageLost(previous, room, directory)) {
          const gap = store.get('interruption', roomId);
          if (gap?.binding !== previous.binding || gap.at <= previous.observedAt) {
            store.checkpoint('interruption', roomId, {roomId, binding: previous.binding, at: room.observedAt}, at);
          }
          continue;
        }
        if (archive && !confirmRoom(room, previous, fact, withdrawal, archive.asOf, at)) continue;
        accepted++;
        if (!fact) continue;
        if (previous?.status === 'LIVING' && fact.binding === previous.binding) {
          const gap = store.get('interruption', roomId);
          if (gap?.binding === fact.binding && gap.at > previous.observedAt && gap.at <= fact.observedAt) fact.interruptedAt = gap.at;
        }
        if (!archive && goalFor && unmarkedSession(room, fact)) {
          const goal = goalFor(room);
          if (goal?.savedAt !== undefined) addPersonalGoal(fact, goal, at);
        }
        const frozen = observedGoal(fact, previous, annotationFor(fact, fact.paired?.through), permitted);
        const goal = frozen && goalAccess(frozen, fact) ? frozen : null;
        if (goal) fact.goalAtObservation = goal;
        store.append('session', roomId, fact, at);
        if (previous && previous.binding !== fact.binding) forecasts.delete(previous.binding);
        if (fact.status === 'END') forecasts.delete(fact.binding);
        if (fact.status === 'END' && fact.complete) store.append('closing', roomId, fact, at);
        const session = sessionFor(roomId);
        if (fact.status === 'END' && fact.complete && !fact.mature && goal &&
            (goal.goalAt === undefined || goal.goalAt <= fact.endedAt) &&
            usableScope(fact) &&
            !(previous?.status === 'END' && previous.binding === fact.binding && previous.complete)) {
          const point = forecastDelay({session: {...session, ...goal}, points: store.list('delay', {binding: session.binding}),
            previous: resolve, at});
          if (point) store.append('delay', roomId, {...point, ...goalSnapshot(goal, fact.endedAt)}, at);
        }
        assign(session, at);
        if (fact.status === 'LIVING' && goal && goal.goalVersion === session.goalVersion &&
            goal.goalSource === session.goalSource && goal.goalAt === session.goalAt) decisions.observe(session, at);
        if (fact.paired || fact.status === 'END') reconcile(roomId, at);
      }
      return accepted;
    });
    if (processed !== undefined) windowsChecked = true;
    return processed ?? 0;
  }

  function observe(view) {
    const prior = directory;
    try {
      if (!!view.demo !== demo || !demo && !knowledgeRole(view)?.local) throw forbidden();
      directory = learningDirectory(view, now());
      const role = knowledgeRole(view);
      directory.revision = role?.revision;
      directory.knowledge = role?.local ? knowledgeAccounts(view) : null;
      if (prior && (!directory.orders || prior.revision !== directory.revision || prior.logAdmin !== directory.logAdmin ||
          !isDeepStrictEqual(prior.knowledge, directory.knowledge) ||
          !isDeepStrictEqual(prior.controls, directory.controls))) resetAuthorization();
      ingest(view.rooms);
      observedView = view;
      if (!demo) onLive?.(view.rooms);
    } catch (error) {
      clearDirectory();
      throw error;
    }
  }

  function activity(view, roomId) {
    const room = directory?.live.get(roomId);
    if (!room || view.rooms !== observedView?.rooms || view.rooms.filter(item => item?.roomId === roomId).length !== 1) return null;
    const session = resolve(roomId);
    if (!session?.identified) return null;
    const current = knowledgeRole(view)?.local && knowledgeAccounts(view);
    const knowledge = current && directory.knowledge?.intersection(current);
    const rows = store.list('decision', {roomId, binding: session.binding, limit: 101});
    const records = [];
    for (const row of rows.slice(0, 100)) {
      if (row.roomId !== roomId || !recordAccess(row, session) ||
          row.accountId !== null && !session.accountIds.includes(row.accountId)) continue;
      if (row.periodic || row.sourceUnknown || row.kind === 'managed' && row.phase === 'skipped' ||
          row.kind === 'manual' && view.health.managedOnly) continue;
      const {id, accountId, kind, action, phase, edition, targetId, previous, next, reason,
        requestId, at, decidedAt, sentAt, receivedAt, recordedAt} = limitDecision(row, session, knowledge);
      records.push({id, accountId, kind, action, phase, edition, targetId, previous, next, reason,
        requestId, at, decidedAt, sentAt, receivedAt, recordedAt});
    }
    return {records, truncated: rows.length > 100, warning: !!warning};
  }

  function limitDecision(row, session, knowledge) {
    const allowed = logAccess(session);
    const sources = row.referenceAccountIds;
    const referenced = ['referenceAccountIds', 'sceneHits', 'sceneUse', 'sceneReviewReturned'].some(key => Object.hasOwn(row, key)) ||
      /匿名(?:投手经验|经验归纳|复盘)|开场参考|场景复核|模型反馈|已向模型提供/u.test(row.comparison + row.reason);
    delete row.referenceAccountIds;
    if (referenced && (!allowed || !coversKnowledge(knowledge, sources) ||
        !coversKnowledge(new Set(sources), session.accountIds))) {
      row.referencesHidden = true;
      delete row.exposure;
      delete row.sceneHits;
      delete row.sceneUse;
      delete row.sceneReviewReturned;
      delete row.operatorReference;
      delete row.reviewUnavailable;
      row.comparison = '';
      row.offered = [];
      row.adopted = [];
      row.reason = '本轮涉及的知识库资料超出当前授权范围。';
      row.initialReason = row.forecast = row.originalForecast = row.forecastSource = null;
      row.initialAction = row.initialIndex = row.initialEdition = null;
      delete row.initialPreviousFen;
      delete row.initialNextFen;
      return row;
    }
    if (allowed) return row;
    if (row.operatorReference || row.offered.some(card => card.operator)) {
      row.referencesHidden = true;
      delete row.exposure;
      delete row.operatorReference;
      delete row.reviewUnavailable;
      row.offered = [];
      row.adopted = [];
      row.comparison = '本轮历史复核证据不在当前授权范围。';
      if (row.forecastSource === 'comparison') {
        row.forecast = row.originalForecast;
        row.forecastSource = row.originalForecast ? 'model' : null;
      }
    }
    return row;
  }

  function collect(session) {
    const {roomId} = session;
    const filter = row => session.identified === true && recordAccess(row, session);
    const decisions = store.list('decision', {roomId}).filter(filter).map(row => limitDecision(row, session, directory.knowledge));
    const samples = store.list('sample', {roomId}).filter(filter);
    const points = store.list('point', {roomId}).filter(filter);
    return {session, decisions, samples, points, ...operators.describe(session, decisions, samples)};
  }

  function sessionFacts({startedAt, identified}, at, records) {
    const rows = records.filter(row => row.startedAt === startedAt && row.evidenceAt <= at);
    for (let i = 0; i < rows.length; i++) {
      if (!Object.hasOwn(rows[i], 'goalAtObservation')) continue;
      const row = {...rows[i]};
      const goal = frozenGoal(row, policy);
      if (!goal || !identified || !goalAccess(goal, row) ||
          goal.accountId !== null && !row.accountIds.includes(goal.accountId)) delete row.goalAtObservation;
      else row.goalAtObservation = {targetCostFen: goal.targetCostFen, targetOrders: goal.targetOrders,
        accountId: goal.accountId, ...goalSnapshot(goal, row.evidenceAt)};
      rows[i] = row;
    }
    return rows;
  }

  function reviewContext(session) {
    if (session.status !== 'END') return session;
    const goal = frozenGoal(session, policy);
    const known = goal && session.identified && goalAccess(goal, session) &&
      (goal.accountId === null || session.accountIds.includes(goal.accountId)) &&
      usableScope(session);
    return {...session, targetCostFen: known ? goal.targetCostFen : null, targetOrders: known ? goal.targetOrders : null,
      goalSource: known ? goal.goalSource : undefined, goalVersion: known ? goal.goalVersion : undefined,
      goalAt: known ? goal.goalAt : undefined};
  }

  const inferPriorAbsence = false;
  function withdrawals(at) {
    if (!directory.orders) return [];
    const rows = [];
    for (const item of store.list('withdrawal')) {
      if (!item.active || item.asOf > at) continue;
      const {roomId, binding} = item;
      const session = store.get('session', roomId);
      if (!inScope(session) || session.binding !== binding || !session.identified) continue;
      const points = store.list('point', {roomId, binding}).filter(point => point.at <= at &&
        point.startedAt === session.startedAt && goalAccess(point, session));
      const previous = item.code === undefined ?
        store.list('withdrawal', {roomId, binding, versions: true, limit: 2})[1] : null;
      rows.push(withdrawalInfo(session, item, points.length, store.get('confirmed', roomId), previous, inferPriorAbsence));
    }
    return rows;
  }

  function describe(data, at) {
    const {session, decisions, points, operatorSummary} = data;
    const context = {...data, session: reviewContext(session)};
    const review = reviewSession(context);
    const extra = store.get('review', session.roomId);
    const aiReview = extra?.stamp === reviewStamp(store, context) ? extra.result : null;
    const latestPoint = points[0] && {at: points[0].at, through: points[0].through,
      action: points[0].action, ...changeValues(points[0]), prediction: points[0].prediction};
    return visible({...session, ...(!usableScope(session) && {paired: null, complete: false, mature: false}),
      roomToken: roomToken(session, at), review, aiReview,
      operatorSummary, decisionCount: decisions.length, pointCount: points.length, latestPoint: latestPoint ?? null});
  }

  function detail(roomId) {
    const data = collect(sessionFor(roomId));
    const actual = new Map(data.samples.map(row => [row.id, row]));
    const facts = sessionFacts(data.session, now(), store.list('session', {roomId, binding: data.session.binding, versions: true}));
    const events = facts.slice(0, 500).map(row => ({at: row.evidenceAt, observedAt: row.observedAt, ordersAt: row.ordersAt, through: row.paired?.through ?? null,
        spendFen: row.paired?.spendFen ?? null, orders: row.paired?.orderCount ?? null, status: row.status,
        complete: row.complete && usableScope(row), corrected: row.revisedAt === row.evidenceAt, source: row.source,
        ...(row.spendCoverage && {spendCoverage: row.spendCoverage}),
        goal: row.goalAtObservation ?? null}));
    let remaining = 4 * 1024 * 1024;
    const decisions = data.decisions.slice(0, 200).map(decision => {
      const row = {...decision};
      if (row.sceneHits) {
        const response = !row.sceneUse ? '未取得模型参考序号。' :
          row.sceneUse.length ? '模型反馈参考了第 ' + row.sceneUse.join('、') + ' 条。' : '模型反馈未参考。';
        row.comparison += sceneNotice(row.sceneHits) + (row.kind === 'analysis' ? response : '');
      }
      if (row.referencesHidden) return visible({...row, input: null, omitted: false});
      if (remaining <= 0) return visible({...row, input: null, omitted: true});
      const evidence = store.get('input', row.id);
      const input = evidence?.binding === row.binding ? evidence.input : null;
      remaining -= input ? Buffer.byteLength(input) : 0;
      return visible({...row, input: remaining >= 0 ? input : null, omitted: remaining < 0});
    });
    const {binding, mature} = data.session;
    const all = data.session.identified ? history(binding) : null;
    const inputs = !demo && mature && data.points.length && all && {...all, historyPoints: all.points, points: data.points};
    const eligibility = inputs ? experimentEligibility(inputs) : new Map();
    const layered = inputs ? blindEligibility(inputs) : new Map();
    const similar = all && createSimilarLookup(all);
    const points = data.points.map(row => {
      const sample = actual.get(row.id);
      const experimentEligible = !!eligibility.get(row.id);
      const prior = experimentEligible && store.get('experiment', row.id);
      const experiment = prior ? readExperiment(prior, row, sample) : null;
      const evidence = layered.get(row.id);
      const blind = evidence ? readBlindExperiment(store.get('experimentV2', row.id), row, sample) : null;
      return {...visible(row), actual: sample ? visible(sample) : null, experimentEligible, experiment,
        blindEligible: !!evidence, blind, blindCases: evidence?.cases ?? 0, blindCards: evidence?.cards ?? 0,
        similarCounts: similar?.(row).counts};
    });
    const at = now();
    const session = describe(data, at);
    session.learningStatus = learningFunnel({...data, sessions: [data.session], facts: new Map([[roomId, facts]]),
      withdrawn: [], policy, replay: forecastsPolicy, at}).status.get(roomId);
    const selectedId = data.samples[session.aiReview?.proposalPosition]?.id;
    const contributions = roomContributions({...all, session: data.session, at, selectedId});
    const entries = contributions.contributions;
    const counts = {source: 0, support: 0, against: 0};
    for (const entry of entries) if (Object.hasOwn(counts, entry.role)) counts[entry.role]++;
    entries.sort((a, b) => contributionPriority(b, b.role) - contributionPriority(a, a.role) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const card = entries.find(row => contributionPriority(row, row.role));
    session.contributionCounts = counts;
    session.takeaway = learningTakeaway({...data, session: reviewContext(data.session), counts, card});
    const operatorNote = operators.note(roomId) || data.operatorNote;
    const operatorHistory = operators.similar(data.session, data.operatorWindows);
    const proposal = reviewProposal({...data, session: reviewContext(data.session)}, session.aiReview, entries);
    return {ok: true, ...metric, session, decisions, points, events, eventCount: facts.length, proposal,
      operatorWindows: data.operatorWindows, operatorNote, operatorHistory, ...contributions};
  }

  function sharedCards() {
    if (!directory?.orders || !directory.logAdmin || demo || !store.list('card', {limit: 1}).length) return [];
    const rooms = allowedSessions();
    const {cards, samples, utilities} = ledger(undefined, false, rooms);
    const eligible = scoredCards({cards, samples, at: now(), utilities}).filter(card => card.eligible);
    return eligible.sort((a, b) => b.updatedAt - a.updatedAt).flatMap(card => {
      const room = resolve(card.sourceRoomId);
      if (!room?.mature || !room.learningKey || room.corrected || room.binding !== card.condition.binding ||
          room.orderAnalysis.targetCount !== card.condition.targetOrders ||
          room.orderAnalysis.targetCostFen !== card.condition.targetCostFen) return [];
      return [{room, card}];
    });
  }

  function overview() {
    const asOf = now();
    const index = allowedSessions();
    const rows = [...index.keys()].map(sessionFor).sort((a, b) => b.startedAt - a.startedAt);
    const verified = new Map(rows.filter(row => row.identified).map(row => [row.roomId, row]));
    const {cards: candidates, samples, points, replay, utilities} = ledger(undefined, false, verified);
    const sessionsById = new Map(rows.map(row => [row.roomId, row]));
    const decisions = store.list('decision').filter(row => recordAccess(row, verified.get(row.roomId)))
      .map(row => limitDecision(row, sessionsById.get(row.roomId), directory.knowledge));
    const contributionCounts = new Map();
    const cards = scoredCards({cards: candidates, samples, at: asOf, utilities, contributionCounts});
    const byId = new Map(cards.map(card => [card.id, card]));
    const health = learningHealth({sessions: rows, decisions, points, samples, cards, at: asOf});
    const facts = rows.filter(row => row.mature).flatMap(row => store.list('closing', {roomId: row.roomId, versions: true})
      .filter(fact => fact.binding === row.binding).map(reviewContext));
    const diagnostics = learningDiagnostics({sessions: rows, decisions, points, samples, cards, facts, at: asOf});
    const raw = sessionCache.read(rows);
    const recorded = new Map(rows.map(row => [row.roomId, sessionFacts(row, asOf, raw.get(row.roomId))]));
    const {funnel, status} = learningFunnel({sessions: rows, facts: recorded, withdrawn: withdrawals(asOf),
      decisions, points, samples, policy, replay: forecastsPolicy, at: asOf});
    const cardsByStatus = Map.groupBy(cards, card => card.status);
    funnel.experience = {cards: health.cards, validated: health.validated, eligible: health.eligible,
      paused: cardsByStatus.get('paused')?.length ?? 0, archived: cardsByStatus.get('archived')?.length ?? 0,
      watch: cardsByStatus.get('watch')?.length ?? 0, adopted: health.adopted, ...diagnostics.adoptionEffect};
    const actions = byRoom(decisions), windows = byRoom(points), outcomes = byRoom(samples);
    const settings = new Map();
    const sessions = rows.map(session => {
      const {roomId, binding, awemeId, accountIds} = session;
      const samples = outcomes.get(roomId) ?? [];
      const evidence = operators.describe(session, actions.get(roomId) ?? [], samples);
      const row = describe({session, decisions: actions.get(roomId) ?? [], points: windows.get(roomId) ?? [],
        samples, ...evidence}, asOf);
      const counts = contributionCounts.get(roomId) ?? {source: 0, support: 0, against: 0};
      row.contributionCounts = counts;
      row.learningStatus = status.get(roomId);
      row.takeaway = learningTakeaway({session: reviewContext(session), counts, card: byId.get(counts.id), samples, ...evidence});
      if (session.identified && !settings.has(binding)) {
        const {history, trial, updatedAt} = store.get('setting', binding) ?? initial;
        settings.set(binding, {roomId, roomToken: row.roomToken, awemeId, accountIds, history, trial, updatedAt});
      }
      return row;
    });
    const delay = store.list('delay').filter(row => recordAccess(row, verified.get(row.roomId)));
    diagnostics.delayReplay = delayReplay(delay, rows);
    const blind = blindSummary({experiments: store.list('experiment', {versions: true}), points, samples});
    const blindV2 = blindExperimentSummary({experiments: store.list('experimentV2', {versions: true}), points, samples});
    const assignments = store.list('trial').filter(row => {
      if (!directory.orders || !goalAccess(row, row) || row.assignedAt > asOf) return false;
      const session = sessionsById.get(row.roomId) ?? store.get('session', row.roomId);
      if (!directory.permits(session)) return false;
      return session.binding === row.binding || session.startedAt === row.startedAt && session.anchorId === row.anchorId &&
        session.awemeId === row.awemeId && isDeepStrictEqual(session.accountIds, row.accountIds);
    });
    const experimentStats = experienceStats({assignments: assignments.map(row => row.batchId ? row :
      {...row, policyVersion: 'legacy', batchId: 'legacy', legacy: true}), sessions: rows, decisions, points, samples, at: asOf});
    delete replay.utilities;
    const members = new Map(rows.map(row => [row.binding, row.accountIds]));
    const stageFacts = rows.filter(row => row.mature && row.endedAt - row.startedAt > 1_800_000)
      .flatMap(row => recorded.get(row.roomId));
    const patterns = learningPatterns(rows, stageFacts)
      .map(({binding, ...row}) => ({...row, accountIds: members.get(binding)}));
    return {ok: true, ...metric, demo, asOf, warning, funnel, patterns, sessions, cards: cards.map(visible), settings: [...settings.values()],
      controlAccountIds: [...directory.controls], health, diagnostics, replay, blind, blindV2, experimentStats,
      ...trialSummary(rows, actions)};
  }

  function settings(body, at) {
    check(body, ['roomId', 'history', 'updatedAt'], ['trial', 'roomToken']);
    if (demo) throw forbidden();
    const {history, trial = false, updatedAt} = body;
    if (typeof history !== 'boolean' || typeof trial !== 'boolean' || trial && !history) throw invalid();
    const {binding, identified} = writeSession(body);
    if (!identified || !directory.orders) throw forbidden();
    const prior = store.get('setting', binding) ?? initial;
    if (updatedAt !== prior.updatedAt) throw changed();
    store.append('setting', binding, {binding, history, trial, updatedAt: Math.max(at, updatedAt + 1)}, at);
    return binding;
  }

  function annotate(body, at) {
    check(body, ['roomId', 'product', 'promotion', 'targetCostFen', 'targetOrders', 'manual', 'note', 'updatedAt'], ['roomToken']);
    const row = writeSession(body);
    if (row.identified === undefined) throw changed();
    const {promotion, manual, targetCostFen, targetOrders} = body;
    if (typeof promotion !== 'boolean' || typeof manual !== 'boolean' ||
        !validGoal(body) && (targetCostFen !== null || targetOrders !== null)) throw invalid();
    if (body.updatedAt !== row.updatedAt) throw changed();
    const fields = {product: learningText(body.product, row, 40), note: learningText(body.note, row, 180),
      promotion, manual, targetCostFen, targetOrders};
    const session = saveTag(row, fields, row.accountId ?? null, 'manual', at);
    decisions.observe(session, at);
    const changedContext = ['targetCostFen', 'targetOrders', 'product', 'promotion'].some(key => row[key] !== fields[key]) ||
      row.manualMark !== manual;
    reconcile(row.roomId, at, changedContext);
  }

  function versions(body) {
    check(body, ['id'], ['version', 'offset']);
    if (typeof body.id !== 'string' || body.id.length !== 36) throw invalid();
    const rows = store.list('card', {id: body.id, versions: true});
    if (!rows.length) throw forbidden();
    const source = sessionFor(rows[0].sourceRoomId);
    if (!cardAccess(rows[0], source) || !source.identified || source.binding !== rows[0].condition.binding) throw forbidden();
    const {versions, lifecycle} = cardLifecycle({...history(source.binding), id: body.id, version: body.version,
      offset: body.offset, at: now()});
    return {ok: true, ...metric, versions: versions.map(visible), lifecycle};
  }

  async function askChecked(request, {askReview, readView, signal}, requireCurrent) {
    const refresh = async active => {
      const view = await readView(active);
      active.throwIfAborted();
      observe(view);
    };
    const beforeSend = async active => {
      await refresh(active);
      requireCurrent();
    };
    const reply = await askReview({...request, signal, beforeSend});
    signal.throwIfAborted();
    await refresh(signal);
    return reply;
  }

  async function review(body, options) {
    check(body, ['roomId', 'model', 'updatedAt'], ['roomToken']);
    const {model, roomId, updatedAt} = body;
    if (demo) throw forbidden();
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(model)) throw invalid();
    const data = collect(reviewContext(writeSession(body)));
    const {session} = data;
    if (session.updatedAt !== updatedAt || session.status !== 'END' || !session.complete || !usableScope(session)) throw changed();
    const key = reviewStamp(store, data);
    const previous = store.list('review', {id: roomId, versions: true});
    const cached = previous.find(row => row.stamp === key && row.result.model === model);
    if (cached) {
      if (previous[0] !== cached) store.transaction(() => store.append('review', roomId, cached, now()));
      return;
    }
    if (reviews.has(roomId)) throw clientError(409, '本场已在复盘，请等待当前请求完成。');
    const requireCurrent = () => {
      if (key !== reviewStamp(store, collect(reviewContext(sessionFor(roomId))))) throw changed();
    };
    reviews.add(roomId);
    try {
      const reply = await askChecked({model, ...reviewRequest(data)}, options, requireCurrent);
      options.signal.throwIfAborted();
      const at = now();
      store.transaction(() => {
        requireCurrent();
        let result;
        try { result = reviewResult(reply, data); }
        catch { throw clientError(502, '复盘结果无法匹配本场有效证据，已忽略。'); }
        store.append('review', roomId, {roomId, binding: session.binding, stamp: key, result: {...result, model, at}}, at);
      });
    } finally { reviews.delete(roomId); }
  }

  async function experiment(body, options) {
    check(body, ['roomId', 'pointId', 'model'], ['roomToken', 'version']);
    if (Object.hasOwn(body, 'version') && body.version !== 2) throw invalid();
    if (demo) throw forbidden();
    const {model, roomId, pointId} = body;
    if (typeof pointId !== 'string' || pointId.length !== 36 ||
        typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(model)) throw invalid();
    const session = writeSession(body);
    const {binding, mature} = session;
    const layered = body.version === 2;
    if (layered && !mature) throw changed();
    const buildRequests = layered ? blindRequests : experimentRequests;
    const score = layered ? blindResult : experimentResult;
    const kind = layered ? 'experimentV2' : 'experiment';
    const point = store.get('point', pointId);
    if (!point || point.roomId !== roomId || !recordAccess(point, session)) throw forbidden();
    const actual = store.get('sample', pointId);
    const requests = buildRequests({point, ...history(binding)});
    const prior = store.get(kind, pointId);
    const fingerprint = store.digest(layered ? 'blindV2' : 'blind', binding, pointId, point.prediction.inputHash,
      point.prediction.sourceHash, model, requests);
    if (prior?.fingerprint === fingerprint) return;
    if (reviews.has(roomId)) throw clientError(409, '本场正在复核，请勿重复提交。');
    const requireCurrent = () => {
      const current = sessionFor(roomId);
      if (!recordAccess(point, current) || layered && !current.mature ||
          !isDeepStrictEqual(actual, store.get('sample', pointId)) ||
          !isDeepStrictEqual(requests, buildRequests({point, ...history(binding)}))) throw changed();
    };
    reviews.add(roomId);
    try {
      const replies = {};
      for (const [name, request] of Object.entries(requests)) {
        const key = store.digest('arm', fingerprint, name);
        const completed = store.get('estimate', key);
        if (completed) {
          replies[name] = completed.reply;
          continue;
        }
        const answer = await askChecked({model, ...request}, options, requireCurrent);
        options.signal.throwIfAborted();
        replies[name] = store.transaction(() => {
          requireCurrent();
          const reply = {text: JSON.stringify(experimentEstimate(answer))};
          store.append('estimate', key, {roomId, binding, pointId, reply}, now());
          return reply;
        });
      }
      store.transaction(() => {
        requireCurrent();
        const at = now();
        const result = {...score({point, actual, replies, requests}), model, at};
        const sequence = layered ? {availableSequence: actual.availableSequence ?? 0} : {};
        store.append(kind, pointId, {roomId, binding, pointId, availableAt: actual.availableAt,
          ...sequence, fingerprint, replies, result}, at);
      });
    } finally { reviews.delete(roomId); }
  }

  async function dispatch(body, options) {
    const {action} = body;
    const {view, signal, archive, readView} = options;
    async function refresh(roomId) {
      const pending = options.refreshOperators?.(operators, roomId, true);
      if (!pending) return;
      await pending;
      signal.throwIfAborted();
      if (!readView) return;
      const latest = await readView(signal);
      signal.throwIfAborted();
      observe(latest);
    }
    signal.throwIfAborted();
    observe(view);
    if (action === 'detail') {
      check(body, ['roomId']);
      sessionFor(body.roomId);
      await refresh(body.roomId);
      signal.throwIfAborted();
      return detail(body.roomId);
    }
    if (action === 'versions') return versions(body);
    if (action === 'sync') {
      check(body, ['day']);
      if (demo) throw forbidden();
      const result = await archive(body.day, signal);
      observe(await readView(signal));
      signal.throwIfAborted();
      const synced = ingest(result.rows, result);
      await refresh(null);
      signal.throwIfAborted();
      return {...overview(), synced, truncated: result.truncated};
    }
    if (action === 'review') await review(body, options);
    else if (action === 'experiment') await experiment(body, options);
    else if (['overview', 'replay'].includes(action)) {
      check(body, []);
      if (action === 'overview') await refresh(null);
    }
    else if (action === 'settings') {
      const binding = store.transaction(() => settings(body, now()));
      decisions.cancelComparisons(binding);
    } else store.transaction(() => {
      const at = now();
      if (action === 'annotate') return annotate(body, at);
      if (!cardActions.has(action)) throw invalid();
      return changeCard({store, body, sessionFor, writeSession, controls: directory.controls, cardAccess, at, history});
    });
    signal.throwIfAborted();
    return overview();
  }

  function recoveryDay() {
    if (!directory?.orders || demo) return;
    const at = now(), today = beijingDay(at), oldest = beijingDay(at - 29 * dayMs);
    const days = new Map();
    for (const row of store.list('session')) {
      const day = beijingDay(row.endedAt ?? row.observedAt);
      if (day >= today || day < oldest || !directory.permits(row)) continue;
      const withdrawal = store.get('withdrawal', row.roomId);
      days.set(day, !row.mature || !!withdrawal?.active || !!withdrawal?.pending || !!days.get(day));
    }
    const next = [...days].map(([day, pending]) => ({day, pending, last: store.get('recovery', day)?.at ?? 0}))
      .filter(row => at - row.last >= (row.pending ? 15 * 60_000 : dayMs))
      .sort((a, b) => a.last - b.last || Number(b.pending) - Number(a.pending) || b.day.localeCompare(a.day))[0];
    if (!next) return;
    store.transaction(() => store.append('recovery', next.day, {at}, at));
    return next.day;
  }

  function safe(work) {
    try { return work(); }
    catch (error) { if (!error.status || error.status >= 500) warn(); }
  }

  return {
    observe, clearDirectory, activity, dispatch, recoveryDay, sharedCards, warn, operators,
    openExpertAudit: access => demo ? null : createExpertAudit({store, access}),
    canInheritGoal: room => safe(() => !!unmarkedSession(room, resolve(room?.roomId))) === true,
    inheritGoal: (room, goal) => safe(() => inheritGoal(room, goal)) === true,
    saveGoal: (roomId, goal) => safe(() => setGoal(sessionFor(roomId), goal, null, 'personal')),
    recordArchive: result => safe(() => { if (directory && !demo) ingest(result.rows, result); }),
    begin: values => safe(() => begin(values)),
    receipt: row => safe(() => decisions.receipt(row)),
    async request(body, options) {
      try { return await dispatch(body, options); }
      catch (error) {
        if (error.status || options.signal.aborted) throw error;
        throw unavailable();
      }
    },
  };
}
