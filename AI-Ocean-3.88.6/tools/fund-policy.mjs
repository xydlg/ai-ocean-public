import {readFileSync} from 'node:fs';
import {hasFields, isFingerprint, parseServerJson} from '../orgbravo/src/orgbravo/server-config.mjs';
import {policyBody as orgbravo} from '../orgbravo/src/orgbravo/project-policy.mjs';
import {policyBody as orgalpha} from '../orgalpha/src/orgalpha/project-policy.mjs';

const profiles = new Map([['orgbravo', orgbravo], ['orgalpha', orgalpha]]);
const budget = Object.freeze({maxValueFen: 150000, maxIncreaseBps: 1000, maxIncreaseFen: 10000,
  maxRoomIncreaseFen: 20000, maxAccountIncreaseFen: 30000});
const price = Object.freeze({maxValueFen: 40000, maxIncreaseBps: 200, maxIncreaseFen: 500,
  maxRoomIncreaseFen: 3000, maxAccountIncreaseFen: 3000});
const manualPrice = Object.freeze({...price, maxIncreaseBps: 500, maxIncreaseFen: 1000});

export const trialLimits = Object.freeze({
  managed: Object.freeze({budgetFen: budget, bidFen: price}),
  manual: Object.freeze({budgetFen: budget, bidFen: manualPrice}),
});

function selected(policy, rows, source) {
  const {budgetFen, bidFen} = trialLimits[source];
  const optional = source === 'manual' ? ['approvedBudgetFen'] : [];
  if (!Array.isArray(rows) || rows.length > policy.controlAccountIds.length) throw new Error('资金授权名单无效');
  const permitted = new Set(policy.controlAccountIds), limits = {}, accounts = {};
  for (const row of rows) {
    if (!hasFields(row, ['accountId', 'budget', 'bid'], optional) || !permitted.has(row.accountId) ||
        Object.hasOwn(accounts, row.accountId) || typeof row.budget !== 'boolean' || typeof row.bid !== 'boolean' ||
        !(row.budget || row.bid)) throw new Error('请按户明确选择预算和出价权限，核对调控范围和重复项');
    let budgetRule = budgetFen;
    if (Object.hasOwn(row, 'approvedBudgetFen')) {
      if (!row.budget || !Number.isSafeInteger(row.approvedBudgetFen) || row.approvedBudgetFen <= 0) {
        throw new Error('人工预算上限须按户明确批准，金额单位为分');
      }
      budgetRule = {...budgetFen, maxValueFen: row.approvedBudgetFen};
    }
    if (row.budget && (!policy.actions.includes('budgetFen') || policy.maxBudgetFen < budgetRule.maxValueFen) ||
        row.bid && (!policy.actions.includes('bidFen') || policy.maxBidFen < bidFen.maxValueFen)) {
      throw new Error('项目动作或绝对上限不足');
    }
    accounts[row.accountId] = {...(row.budget && {budgetFen: budgetRule}), ...(row.bid && {bidFen})};
    if (row.bid) limits.bidFen = bidFen;
    if (row.budget && budgetRule.maxValueFen > (limits.budgetFen?.maxValueFen ?? 0)) limits.budgetFen = budgetRule;
  }
  return {limits, accounts};
}

// 仅为尚未设置分层额度的项目准备本地候选，已有规则必须逐项核对。
export function fundCandidate(input) {
  if (!hasFields(input, ['policy', 'manual', 'managed'], []) || !isFingerprint(input.policy?.policyVersion)) {
    throw new Error('请提供原项目策略版本和独立的 manual、managed 名单');
  }
  const validate = profiles.get(input.policy.tenant);
  if (!validate) throw new Error('企业无效');
  const policy = validate(input.policy);
  if (policy.manualLimits || policy.managedLimits) throw new Error('已有资金规则，不能用试运行模板覆盖');
  const manual = selected(policy, input.manual, 'manual');
  const managed = selected(policy, input.managed, 'managed');
  const candidate = validate({...policy, fundAccountMode: 'listed', manualLimits: manual.limits,
    ...(input.manual.length && {manualAccountLimits: manual.accounts}),
    ...(input.managed.length && {managedLimits: managed.limits, accountLimits: managed.accounts})});
  const output = {previousPolicyVersion: input.policy.policyVersion, policy: candidate};
  if (Buffer.byteLength(JSON.stringify({...candidate, policyVersion: input.policy.policyVersion})) > 512 * 1024) {
    throw new Error('资金授权名单超出项目文件大小限制');
  }
  return output;
}

if (import.meta.main) {
  try {
    const plan = fundCandidate(parseServerJson(readFileSync(0)));
    process.stdout.write(JSON.stringify(plan) + '\n');
  } catch (error) {
    console.error(error instanceof SyntaxError ? '请输入完整的项目策略与资金授权 JSON' : error.message);
    process.exitCode = 1;
  }
}
