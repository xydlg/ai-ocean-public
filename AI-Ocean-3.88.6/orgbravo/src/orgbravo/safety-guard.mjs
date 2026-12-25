import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {checkGrowth} from './growth-authorization.mjs';
import {deductibleSpend, spendAtReport} from './growth-risk.mjs';
import {managedChange} from './managed-limits.mjs';
import {isAmountFen, matches, readEvidence} from './operations-evidence.mjs';
import {matchesGateway} from './receipt-state.mjs';
import {settings} from './risk.mjs';
import {count} from './safety-common.mjs';
import {isAccountId} from './server-config.mjs';

export function pauseThreshold({limitFen, leadFen = 0}) {
  return isAmountFen(limitFen) && count(leadFen) && leadFen < limitFen ? limitFen - leadFen : null;
}

const unknown = () => ({complete: false, remainingFen: null, risk: true});
const finite = new Set(['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL']);

export const finiteBudget = ad => finite.has(ad?.budgetMode) && isAmountFen(ad.budgetFen);

function activeBudget(detail, awemeId) {
  if (!awemeId || detail?.partial !== false || detail.truncated ||
      ![detail.standard, detail.tasks, detail.marketing].every(Array.isArray)) return null;
  const projects = new Map();
  const parents = new Map();
  const inventory = createHash('sha256');
  let budgetFen = 0, spendFen = 0;
  for (const edition of ['standard', 'marketing', 'tasks']) {
    const seen = new Set();
    for (const ad of detail[edition]) {
      if (!isAccountId(ad?.id) || !isAccountId(ad.projectId) || seen.has(ad.id) ||
          typeof ad.enabled !== 'boolean') return null;
      seen.add(ad.id);
      if (edition === 'tasks') {
        // 溢价任务受智擎父项目预算约束，父子两层仅计一次。
        const project = projects.get(ad.projectId);
        if (ad.enabled && (!project || ad.awemeId != null && ad.awemeId !== project.awemeId)) return null;
        continue;
      }
      if (edition === 'standard') {
        if (ad.id !== ad.projectId) return null;
        projects.set(ad.id, ad);
      } else {
        if (ad.id === ad.projectId || typeof ad.parentEnabled !== 'boolean' ||
            parents.has(ad.projectId) && parents.get(ad.projectId) !== ad.parentEnabled) return null;
        parents.set(ad.projectId, ad.parentEnabled);
        if (!ad.parentEnabled) continue;
      }
      if (!ad.enabled) continue;
      if (!ad.awemeId) return null;
      if (ad.awemeId !== awemeId) continue;
      const spent = deductibleSpend(ad);
      if (!finiteBudget(ad) || spent === null) return null;
      inventory.update([edition, ad.projectId, ad.id, ad.budgetMode, ad.budgetFen].join('/') + '|');
      budgetFen += ad.budgetFen;
      spendFen += Math.min(spent, ad.budgetFen);
      if (!count(budgetFen)) return null;
    }
  }
  return {scope: inventory.digest('hex'), budgetFen, spendFen};
}

export function budgetSample(account, state, prior) {
  const adAt = account.metricsAt ?? account.detailAt;
  const reportAt = state.counters['at' + account.accountId];
  if (!count(adAt) || adAt < account.detailAt || adAt > state.at || !count(reportAt)) return null;
  const sample = activeBudget(account.detail, state.identity.awemeId);
  if (!sample) return null;
  const previous = prior?.scope === sample.scope ? prior : null;
  const coveredSpendFen = spendAtReport(adAt, sample.spendFen, reportAt, previous, previous?.coveredSpendFen);
  return {...sample, adAt, coveredSpendFen};
}

export function budgetRisk(sample, headroomFen) {
  if (!sample || !count(headroomFen)) return unknown();
  const remainingFen = sample.budgetFen - (sample.coveredSpendFen ?? sample.spendFen);
  return {complete: true, remainingFen, risk: remainingFen > headroomFen};
}

export function budgetCommitment(detail, awemeId, headroomFen) {
  return budgetRisk(activeBudget(detail, awemeId), headroomFen);
}

export function growthScope(plan, project, accountIds) {
  const {roomId, startedAt, anchorId, awemeId} = plan.identity;
  const {policyVersion, settingsVersion, managedLimits} = project.fundingSnapshot?.() ?? project;
  return {roomId, startedAt, anchorId, awemeId, accountIds, policyVersion, settingsVersion, managedLimits};
}

function approvedGrowth(row, grant, change, scope, usedBudgetIncreases) {
  const {before, target, identity, growthAuthorization: auth, growthRisk: risk} = change;
  const {enabled, ...bound} = grant.identity;
  const authorization = JSON.parse(row.authorization);
  const field = ['budgetFen', 'bidFen', 'rate'].find(key => Object.hasOwn(target, key));
  if (!field || !auth || change.source !== 'managed' || enabled !== false || change.policyVersion !== scope.policyVersion ||
      target.accountId !== bound.accountId || target.roomId !== bound.roomId ||
      change.managedRoomId !== scope.roomId || !equal(change.managedLimits, scope.managedLimits) ||
      !equal({...bound, [field]: target[field]}, identity) || !equal(grant.layers, change.layers) ||
      !equal(authorization.growth, auth) || !equal(authorization.growthTrial, change.growthTrial) ||
      (auth.trial || change.growthTrial) && change.growthTrial?.allowIncrease !== true ||
      row.step !== 1 || row.revokedAt !== null || row.dispatchedAt !== row.sentAt || row.sentAt < grant.guard.createdAt ||
      row.gatewaySentAt > row.observedAt || row.observedAt >= grant.guard.expiresAt ||
      !matchesGateway(row, {version: 2, requestId: row.requestId, step: row.step, state: row.stepState,
        approvalDigest: row.approvalDigest, rejectionConfirmed: Boolean(row.rejectionConfirmed),
        createdAt: row.gatewayCreatedAt, updatedAt: row.gatewayUpdatedAt, sentAt: row.gatewaySentAt})) return false;
  checkGrowth(auth, {...scope, at: row.gatewaySentAt, leaseId: auth.leaseId, target, before,
    approval: change.growthApproval, usedBudgetIncreases});
  const {to, from} = managedChange(target, before);
  const delta = to - from;
  return risk?.allowed === true && isAmountFen(delta) && delta === change.growthIncreaseFen &&
    delta === risk.increaseFen && delta <= risk.remainingFen && count(risk.roomIncreaseFen) &&
    count(risk.accountIncreaseFen) && risk.roomIncreaseFen + delta <= auth.maxRoomIncreaseFen &&
    risk.accountIncreaseFen + delta <= auth.maxAccountIncreaseFen;
}

export function followedSettings(grant, detail, rows, scope, usedBudgetIncreases) {
  if (!rows.length || !count(usedBudgetIncreases)) return false;
  const {edition, id} = grant.identity;
  const key = edition === 'task' ? 'tasks' : edition;
  const ad = {...detail[key].find(item => item.id === id)};
  const previous = {...detail, [key]: detail[key].map(item => item.id === id ? ad : item)};
  // 从最新实读值逐笔回退，只允许获批且已核实的字段变化。
  for (const row of rows) {
    const change = JSON.parse(row.plan), observed = JSON.parse(row.observed);
    const {target, before, identity} = change;
    if (target.budgetFen !== undefined) usedBudgetIncreases--;
    if (!count(usedBudgetIncreases) || !approvedGrowth(row, grant, change, scope, usedBudgetIncreases) ||
        !matches(change, 1, observed) || !equal(readEvidence(previous, identity), observed)) return false;
    if (target.rate !== undefined) Object.assign(ad, {bidFen: before.bidFen, rate: before.rate, cpaBidRate: before.rate});
    else if (target.bidFen !== undefined) ad.bidFen = before.bidFen;
    else ad.budgetFen = before.budgetFen;
    if (!matches(change, 0, readEvidence(previous, identity))) return false;
  }
  return equal(settings(previous, grant.identity), grant.original);
}
