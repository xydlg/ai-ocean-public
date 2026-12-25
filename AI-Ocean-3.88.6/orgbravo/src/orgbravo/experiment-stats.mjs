import {isDeepStrictEqual} from 'node:util';
import {adoptedExperience, validGoal} from './learning-policy.mjs';
import {compareExperiments} from './experiment-stats-interval.mjs';

import {comparableClosing, comparableScope} from './directory-coverage.mjs';

const day = 86_400_000, zone = 8 * 3_600_000;
const plan = Object.freeze({minimumClustersPerArm: 10, maxMissingRate: 0.05, enrollmentDays: 7, followUpDays: 1});

export function experimentBatch(at) {
  const monday = Math.floor(((at + zone) / day + 3) / plan.enrollmentDays) * plan.enrollmentDays - 3;
  const batchId = new Date(monday * day).toISOString().slice(0, 10);
  return {batchId, cutoffAt: (monday + plan.enrollmentDays + plan.followUpDays) * day - zone};
}

const count = value => Number.isSafeInteger(value) && value >= 0;
const key = value => typeof value === 'string' && value.length > 0;
const armOf = group => group === 'assisted' ? 'treatment' : group;
export const experimentKey = row => JSON.stringify([row.experiment, row.phase, row.policyVersion, row.batchId, row.scopeVersion]);
const identity = (experiment, row) => JSON.stringify([experiment, row.roomId, experiment === 'budget' ? row.startedAt : row.binding]);
const assignedAt = row => row.assignedAt ?? row.at ?? Infinity;
const frozen = ['group', 'phase', 'policyVersion', 'clusterId', 'stratum', 'goal', 'batchId', 'cutoffAt', 'scopeVersion'];

function firstAssignment(rows) {
  const first = rows.reduce((a, b) => assignedAt(b) < assignedAt(a) ? b : a);
  const conflict = rows.length > 1 && rows.some(row => frozen.some(name => !isDeepStrictEqual(row[name], first[name])));
  return {...first, conflict};
}

function observations(sessions) {
  const index = new Map();
  for (const session of sessions) {
    for (const experiment of ['budget', 'experience']) {
      const id = identity(experiment, session);
      const prior = index.get(id);
      index.set(id, prior === undefined || isDeepStrictEqual(prior, session) ? session : null);
    }
  }
  return index;
}

export function settledExperimentSession(session) {
  const {startedAt, endedAt, orderCount, sessionSpendFen, paired} = session;
  if (!comparableClosing(session) || session.ordersAt < endedAt + 900_000) return false;
  return session.status === 'END' && session.complete === true && !session.ordersPartial &&
    count(startedAt) && count(endedAt) && endedAt > startedAt && count(sessionSpendFen) && count(orderCount) &&
    paired?.through === endedAt && paired.unmatchedSpendFen === 0 &&
    paired.spendFen === sessionSpendFen && paired.orderCount === orderCount;
}

function verifiedOperation(row) {
  if (row.kind !== 'managed' || row.phase !== 'verified' || row.sourceUnknown ||
      row.attribution && row.attribution !== 'official' || row.strategy?.state && row.strategy.state !== 'verified' ||
      !['pause', 'enable', 'adjust', 'budget', 'bid', 'create'].includes(row.action)) return false;
  return row.sentAt === undefined && row.receivedAt === undefined ||
    count(row.sentAt) && count(row.receivedAt) && row.receivedAt >= row.sentAt;
}

function experienceExecution(decisions, assignment) {
  const result = {adopted: false, adoptedExecuted: false, analysis: false, shadow: false, notSubmitted: false};
  let executed = false, observed = false, uncertain = false, initial = false;
  for (const row of decisions) {
    if (row.periodic || !['analysis', 'managed'].includes(row.kind)) continue;
    initial ||= !!(row.exposure?.initial || row.initialAction);
    result.exposed ||= !!(row.exposure?.history || row.offered?.length || row.operatorReference?.sent || adoptedExperience(row));
    result.expert ||= !!row.exposure?.expert;
    result.window ||= !!row.exposure?.windows;
    result.unresolved ||= ['unconfirmed', 'decided'].includes(row.phase) || row.sourceUnknown === true;
    result.insufficient ||= row.referencesHidden === true || row.sourceUnknown === true;
    result.deviation ||= !!(row.exposure?.growthTrial || row.exposure && row.exposure.assignment !== assignment.group ||
      assignment.group === 'control' && result.exposed ||
      assignment.batchId && row.policyVersion && row.policyVersion !== assignment.policyVersion);
  }
  result.noInitial = !initial && !result.insufficient;
  result.periodicOnly = decisions.length > 0 && decisions.every(row => row.periodic === true);
  for (const row of decisions) {
    if (row.periodic) continue;
    if (row.sourceUnknown || row.referencesHidden) {
      uncertain = true;
      continue;
    }
    if (row.kind !== 'managed' && row.kind !== 'analysis') continue;
    const adopted = adoptedExperience(row);
    result.adopted ||= adopted;
    const shadow = row.strategy?.mode === 'shadow' || row.strategy?.state === 'shadow';
    if (row.notSubmitted || shadow || row.phase === 'hold' || row.phase === 'observed') {
      observed = true;
      result.notSubmitted ||= row.notSubmitted === true;
      result.shadow ||= shadow;
      result.analysis ||= row.kind === 'analysis';
      continue;
    }
    if (verifiedOperation(row)) {
      executed = true;
      result.adoptedExecuted ||= adopted;
    } else uncertain = true;
  }
  if (executed || observed && !uncertain) result.executed = executed;
  if (assignment.batchId && !initial && !uncertain && !executed && !observed) result.executed = false;
  return result;
}

function measure(assignment, session, actions) {
  const {experiment, group, goal, clusterId, stratum} = assignment;
  const decisions = session ? (actions.get(session.roomId) ?? []).filter(row => row.binding === session.binding) : [];
  const pendingManual = decisions.some(row => row.kind === 'manual' && ['decided', 'unconfirmed'].includes(row.phase));
  const manual = assignment.manual === true || session?.manual === true || pendingManual ||
    decisions.some(row => row.kind === 'manual' && !row.sourceUnknown && row.phase === 'verified');
  const execution = experiment === 'experience' ? experienceExecution(decisions, assignment) :
    {executed: assignment.executed, exposed: assignment.exposed, deviation: assignment.deviation, unresolved: assignment.unresolved,
    adopted: assignment.adopted || decisions.some(row => ['managed', 'analysis'].includes(row.kind) && !row.referencesHidden && adoptedExperience(row))};
  const conflict = assignment.conflict || !key(clusterId) || !key(stratum) && !Array.isArray(stratum);
  const row = {arm: armOf(group), clusterId, stratum: JSON.stringify(stratum), ...execution, manual, conflict};
  if (pendingManual) row.unresolved = true;
  if (!session || assignment.lost === true) {
    if (experiment === 'experience') return {...row, noInitial: false, executed: undefined, insufficient: true, status: 'lost'};
    return {...row, status: 'lost'};
  }
  if (session.status === 'END' && (assignment.uncertain ||
      !comparableScope(session) ||
      session.ordersPartial)) return {...row, status: 'lost', insufficient: true};
  if (session.mature !== true) return {...row, status: assignment.closed ? 'lost' : 'pending'};
  if (row.unresolved || !settledExperimentSession(session)) return {...row, status: 'lost', insufficient: true};
  const {spendFen, orderCount: orders} = session.paired;
  const overTargetRate = spendFen > 0 && validGoal(goal) ?
    Number(BigInt(spendFen) > BigInt(orders) * BigInt(goal.targetCostFen)) : null;
  const goalMet = overTargetRate === 0 && orders >= goal.targetOrders;
  return {...row, status: 'mature', orders, spendFen, overTargetRate, goalMet};
}

function summarize(rows, experiment) {
  const assigned = rows.length;
  const total = predicate => rows.filter(predicate).length;
  const executed = total(row => row.executed === true), notExecuted = total(row => row.executed === false);
  const manualRooms = total(row => row.manual), adoptedRooms = total(row => row.adopted);
  const complete = rows.filter(row => row.status === 'mature');
  const mature = complete.length, pending = total(row => row.status === 'pending');
  const sum = name => {
    const value = complete.reduce((n, row) => n + row[name], 0);
    return mature && count(value) ? value : null;
  };
  const orders = sum('orders'), spendFen = sum('spendFen');
  const riskRooms = total(row => row.overTargetRate !== null && row.status === 'mature');
  const overTargetRooms = total(row => row.overTargetRate === 1);
  return {assigned, clusters: new Set(rows.map(row => row.clusterId).filter(key)).size,
    executed, notExecuted, unknownExecution: assigned - executed - notExecuted, manualRooms, adoptedRooms,
    exposedRooms: total(row => row.exposed), exposureConflicts: total(row => row.deviation),
    unresolvedRooms: total(row => row.unresolved), insufficientRooms: total(row => row.insufficient),
    ...(experiment === 'experience' && {noInitialRooms: total(row => row.noInitial),
      periodicOnlyRooms: total(row => row.periodicOnly), expertRooms: total(row => row.expert), windowRooms: total(row => row.window),
      unusedRooms: total(row => !row.noInitial && !row.adopted && !row.insufficient && !row.unresolved),
      adoptedExecutedRooms: total(row => row.adoptedExecuted),
      notSubmittedRooms: total(row => row.notSubmitted), shadowRooms: total(row => row.shadow), analysisRooms: total(row => row.analysis)}),
    mature, pending, lost: assigned - mature - pending, orders, spendFen, costFen: spendFen && orders ? spendFen / orders : null,
    zeroOrderRooms: total(row => row.orders === 0), zeroSpendRooms: total(row => row.spendFen === 0),
    goalMet: total(row => row.goalMet), riskRooms, overTargetRooms, overTargetRate: riskRooms ? overTargetRooms / riskRooms : null,
    riskBounds: assigned ? {lower: overTargetRooms / assigned, upper: (overTargetRooms + assigned - riskRooms) / assigned} : null};
}

function recommend({phase, experiment, control, treatment, comparison}) {
  const {orders, spendFen, costFen, overTargetRate, sampleSize, status} = comparison;
  const intervention = arm => experiment === 'experience' ? arm.adoptedRooms : arm.executed;
  if (status === 'conflict' || intervention(control) || phase === 'aa' && intervention(treatment)) return 'review';
  if (status !== 'estimated') return 'hold';
  const differs = metric => metric.lower > 0 || metric.upper < 0 ||
    metric.lower === null && metric.estimate !== null && metric.estimate !== 0;
  if (phase === 'aa') {
    if ([orders, spendFen, costFen, overTargetRate].some(differs)) return 'review';
    if (costFen.estimate === null || overTargetRate.estimate === null) return 'hold';
    return orders.lower > -sampleSize.minimumEffect && orders.upper < sampleSize.minimumEffect ? 'aa_pass' : 'hold';
  }
  if (orders.upper < 0 || costFen.lower > 0 || overTargetRate.lower > 0) return 'review';
  if (experiment === 'experience' ? !treatment.adoptedExecutedRooms : !treatment.executed) return 'hold';
  return orders.lower > 0 && orders.estimate >= sampleSize.minimumEffect && costFen.upper !== null &&
    costFen.upper <= 0 && overTargetRate.upper !== null && overTargetRate.upper <= 0 ? 'ab_review' : 'hold';
}

function report(assignments, sessions, actions, minimumEffect) {
  const {experiment, phase, policyVersion, batchId, cutoffAt, scopeVersion, closed} = assignments[0];
  const rows = assignments.map(row => measure(row, sessions.get(identity(experiment, row)), actions));
  const control = summarize(rows.filter(row => row.arm === 'control'), experiment);
  const treatment = summarize(rows.filter(row => row.arm === 'treatment'), experiment);
  const clusters = new Set(rows.map(row => row.clusterId).filter(key)).size;
  const conflict = !['budget', 'experience'].includes(experiment) || !['aa', 'ab'].includes(phase) ||
    assignments.some(row => row.legacy) || rows.some(row => row.conflict || row.deviation) || control.clusters + treatment.clusters !== clusters ||
    control.assigned + treatment.assigned !== rows.length ||
    [control, treatment].some(arm => arm.mature && (arm.spendFen === null || arm.orders === null));
  const grouped = !!batchId && Number.isSafeInteger(cutoffAt);
  const arms = [control, treatment];
  const missing = arm => arm.assigned - arm.riskRooms;
  const complete = rows.filter(row => row.status === 'mature');
  const risk = complete.filter(row => row.overTargetRate !== null);
  const usable = arm => new Set(risk.filter(row => row.arm === arm).map(row => row.clusterId)).size;
  const sufficient = Math.min(usable('control'), usable('treatment')) >= plan.minimumClustersPerArm;
  const unknown = arms.some(arm => arm.unknownExecution || arm.unresolvedRooms || arm.insufficientRooms);
  const gapsAllowed = grouped && closed && !unknown && sufficient &&
    arms.every(arm => missing(arm) <= arm.assigned * plan.maxMissingRate);
  const applicable = gapsAllowed ? complete : rows;
  const observed = new Set(applicable.map(row => row.clusterId)).size;
  const comparison = compareExperiments({rows: applicable, phase, clusters: observed, conflict, minimumEffect});
  if (!conflict && gapsAllowed && risk.length < complete.length) {
    const riskReport = compareExperiments({rows: risk, phase, clusters: usable('control') + usable('treatment'),
      conflict, minimumEffect});
    if (riskReport.matchedStrata === comparison.strata) comparison.overTargetRate = riskReport.overTargetRate;
  }
  if (!conflict && (unknown || grouped && !gapsAllowed && arms.some(missing))) comparison.status = 'incomplete';
  if (grouped && !sufficient && comparison.status === 'estimated') comparison.status = 'insufficient';
  const result = {experiment, phase, policyVersion, control, treatment, comparison,
    ...(scopeVersion && {scopeVersion}), ...(batchId && {batchId}),
    ...(grouped && {cutoffAt, closed: !!closed, plan, usableClusters: {control: usable('control'), treatment: usable('treatment')}})};
  comparison.recommendation = recommend(result);
  return result;
}

export function experimentStats({assignments, sessions, actions, minimumEffect = 1}) {
  if (!Number.isFinite(minimumEffect) || minimumEffect <= 0) throw new RangeError('最小有效增量须为正数。');
  if (!assignments.length) return [];
  const index = observations(sessions);
  const units = Map.groupBy(assignments, row => identity(row.experiment, row));
  const groups = Map.groupBy([...units.values()].map(firstAssignment), experimentKey);
  return [...groups.values()].map(group => report(group, index, actions, minimumEffect));
}
