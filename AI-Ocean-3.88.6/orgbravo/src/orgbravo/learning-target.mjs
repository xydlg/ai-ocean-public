import {validGoal, validGoalVersion} from './learning-policy.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const sameGoal = (a, b) => a?.targetCostFen === b.targetCostFen && a?.targetOrders === b.targetOrders &&
  (a?.accountId ?? null) === (b.accountId ?? null);

export function goalSnapshot(session, at) {
  if (!validGoal(session) || !validGoalVersion(session, at)) return {};
  const {goalSource, goalVersion, goalAt} = session;
  return {goalSource, goalVersion, goalAt};
}

export function goalRevision(prior, next, source, at) {
  if (sameGoal(prior, next) && positive(prior?.goalVersion)) {
    const {goalSource, goalVersion, goalAt} = prior;
    return {goalSource, goalVersion, goalAt};
  }
  return {goalSource: source, goalVersion: (prior?.goalVersion ?? prior?.previousGoalVersion ?? 0) + 1, goalAt: at};
}

export function goalTag(store, {binding, roomId}, cutoff) {
  const current = store.get('annotation', roomId);
  if (!current || current.binding !== binding) return null;
  const late = cutoff !== undefined && (current.goalAt ?? current.updatedAt) > cutoff;
  if (!late && (current.goalVersion !== undefined || !validGoal(current))) return current;
  const history = store.list('annotation', {binding, roomId, versions: true});
  const index = late ? history.findIndex(row => (row.goalAt ?? row.updatedAt) <= cutoff) : 0;
  if (index < 0) return null;
  const tag = history[index];
  if (tag.goalVersion !== undefined || !validGoal(tag)) return tag;
  return {...tag, goalSource: tag.goalSource ?? 'legacy', goalVersion: history.length - index, goalAt: tag.updatedAt};
}

export function observedGoal(fact, previous, tag, permitted) {
  if (!fact.paired || !fact.identified) return null;
  const prior = previous?.binding === fact.binding && previous.startedAt === fact.startedAt ? previous : null;
  const frozen = prior?.goalAtObservation;
  // 同一核算截止只沿用首次留存的目标，后来的订正不能带入新目标。
  if (prior?.paired?.through === fact.paired.through) {
    return frozen && permitted(frozen.accountId) ? frozen : null;
  }
  const {targetCostFen, targetOrders, accountId = null} = tag;
  if (!validGoal(tag) || !permitted(accountId)) return null;
  if (tag.goalSource === 'ad' && !tag.goalVersion) {
    if (frozen?.goalSource === 'ad' && sameGoal(frozen, tag)) return frozen;
    if (fact.status !== 'LIVING') return null;
    return {targetCostFen, targetOrders, accountId, ...goalRevision(fact, tag, 'ad', fact.evidenceAt)};
  }
  const snapshot = goalSnapshot(tag, Math.min(fact.evidenceAt, fact.paired.through, fact.endedAt ?? Infinity));
  return snapshot.goalAt ? {targetCostFen, targetOrders, accountId, ...snapshot} : null;
}
