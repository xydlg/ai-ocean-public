import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {companies} from '../dashboard/company-accounts.mjs';

const positive = n => Number.isSafeInteger(n) && n > 0;
const fields = ['allowEnable', 'allowPause', 'targetCostFen', 'spendAlertFen', 'takeoverProjects', 'createClosed', 'takeoverExecution',
  'includeOpeningProjects'];
const digits = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const invalid = message => { throw Object.assign(new Error(message), {status: 400}); };
const hasFields = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => allowed.includes(key));
const label = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.isWellFormed() && value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);

function accountScope(input) {
  const {company, accountId, edition} = input;
  if (!companies.includes(company) || !digits(accountId) || !['standard', 'marketing'].includes(edition)) {
    invalid('请确认本场授权的企业、完整广告户号和版别');
  }
  return {company, accountId, edition};
}

function readTakeoverProjects(input) {
  if (!Array.isArray(input) || input.length > 100) invalid('本场请选择有限数量的已核实关闭项目');
  const keys = new Set(), requests = new Set();
  return input.map(project => {
    if (!hasFields(project, ['company', 'accountId', 'edition', 'projectId', 'promotionId', 'requestId', 'budgetFen'])) {
      invalid('本场接管广告格式无效');
    }
    const scope = accountScope(project);
    const {projectId, promotionId, requestId, budgetFen} = project;
    if (!digits(projectId) || !positive(budgetFen)) invalid('接管需要完整项目 ID 和已授权的项目日预算');
    if (scope.edition === 'marketing' && (!digits(promotionId) || promotionId === projectId ||
        !label(requestId, 120))) invalid('标准版接管需要原建单请求、完整父项目和单元 ID');
    if (scope.edition === 'standard' && (promotionId !== undefined || requestId !== undefined)) {
      invalid('智擎接管只选择完整项目 ID');
    }
    const key = JSON.stringify([scope.company, scope.accountId, scope.edition, projectId]);
    if (keys.has(key) || (requestId !== undefined && requests.has(requestId))) invalid('本场接管项目或原建单请求重复');
    keys.add(key);
    if (requestId !== undefined) requests.add(requestId);
    return {...scope, projectId, budgetFen, ...(scope.edition === 'marketing' && {promotionId, requestId})};
  });
}

function readCreateClosed(input) {
  if (input == null) return null;
  if (!hasFields(input, ['company', 'accountId', 'edition', 'templateId', 'templateRevision', 'takeoverBudgetFen'])) {
    invalid('本场关闭建单授权格式无效');
  }
  const scope = accountScope(input), {templateId, templateRevision, takeoverBudgetFen} = input;
  if (!label(templateId, 160) || !(positive(templateRevision) || label(templateRevision, 256))) {
    invalid('本场关闭建单需要固定模板和版本');
  }
  if (takeoverBudgetFen !== undefined) {
    if (!positive(takeoverBudgetFen)) invalid('本场新建项目接管需要核准的项目日预算');
  }
  return {...scope, templateId, templateRevision, ...(takeoverBudgetFen !== undefined && {takeoverBudgetFen})};
}

// Older clients can omit the policy. The engine keeps their original evidence path.
export function readManagedPolicy(input) {
  if (input === undefined) return null;
  if (input?.strategy === 'autonomous') {
    if (!hasFields(input, ['strategy', 'company', 'accountId', 'targetCostFen', 'targetOrderCount'])) {
      invalid('自主托管只接受本户和本场两个经营目标');
    }
    const {strategy, company, accountId, targetCostFen, targetOrderCount} = input;
    if (!companies.includes(company) || !digits(accountId)) invalid('请选择本场要托管的广告户');
    if (!positive(targetCostFen) || !positive(targetOrderCount)) invalid('目标每单成本须大于零，目标出单量须为正整数');
    return {strategy, company, accountId, targetCostFen, targetOrderCount};
  }
  if (!hasFields(input, fields)) invalid('本场托管条件格式无效');
  const {allowEnable, allowPause, targetCostFen = null, spendAlertFen = null} = input;
  const takeoverProjects = readTakeoverProjects(input.takeoverProjects ?? []);
  const createClosed = readCreateClosed(input.createClosed);
  const {takeoverExecution, includeOpeningProjects} = input;
  if (includeOpeningProjects !== undefined && typeof includeOpeningProjects !== 'boolean') invalid('请选择是否授权开场项目');
  if (takeoverExecution !== undefined && !['shadow', 'live'].includes(takeoverExecution)) invalid('请选择本场接管执行方式');
  if (takeoverExecution === 'live' && !takeoverProjects.length && createClosed?.takeoverBudgetFen === undefined) {
    invalid('授权执行前请先选择本场接管的正式广告');
  }
  if (typeof allowEnable !== 'boolean' || typeof allowPause !== 'boolean' || !allowEnable && !allowPause && !createClosed) {
    invalid('请至少授权一个项目开关方向或本场关闭建单');
  }
  if ((takeoverProjects.some(project => project.edition === 'standard') || createClosed?.takeoverBudgetFen !== undefined) && !allowEnable) {
    invalid('开启本场接管项目需要明确的开启授权');
  }
  for (const amount of [targetCostFen, spendAlertFen]) {
    if (amount !== null && !positive(amount)) invalid('经营目标须为正整数分');
  }
  if (allowEnable && (!positive(targetCostFen) || !positive(spendAlertFen))) {
    invalid('授权开启项目前，请填写本场目标实单成本和消耗警戒线');
  }
  return {allowEnable, allowPause, targetCostFen, spendAlertFen,
    ...(takeoverProjects.length && {takeoverProjects}), ...(createClosed && {createClosed}),
    ...(takeoverExecution && {takeoverExecution}),
    ...((takeoverProjects.length || createClosed || includeOpeningProjects !== undefined) &&
      {includeOpeningProjects: includeOpeningProjects === true})};
}

function enableIssue(policy, view, at, takeoverBudgetFen = null) {
  if (!policy?.allowEnable) return '本场未授权开启项目';
  const metrics = view?.metrics, orders = view?.businessOrders;
  if (!positive(policy.spendAlertFen) || !positive(policy.targetCostFen)) return '本场经营目标尚未设定';
  if (!metrics || metrics.partial !== false || !Number.isSafeInteger(metrics.sessionSpendFen) ||
      metrics.sessionSpendFen < 0) return '本场消耗覆盖待核，暂缓开启项目';
  if (metrics.sessionSpendFen >= policy.spendAlertFen) return '本场消耗已达警戒线，暂缓开启项目';
  if (takeoverBudgetFen !== null && takeoverBudgetFen >
      BigInt(policy.spendAlertFen - metrics.sessionSpendFen)) return '本场剩余消耗额度不足以覆盖核准的接管项目日预算';
  if (orders?.status !== 'ready' || orders.partial !== false || !(positive(orders.count) || takeoverBudgetFen !== null && orders.count === 0) ||
      orders.count !== metrics.sessionPaid || !Number.isSafeInteger(orders.asOf) ||
      !Number.isSafeInteger(view.activeSession?.startedAt) || orders.asOf < view.activeSession.startedAt ||
      orders.asOf > at || at - orders.asOf >= evidenceLifetimeMs) return '本场企业乙实单数或更新时间待核，暂缓开启项目';
  // A verified zero is usable for a bounded first activation. The cost remains unknown.
  if (orders.count === 0) return null;
  // Compare the exact ratio. Displayed cost rounds to the nearest fen.
  return BigInt(metrics.sessionSpendFen) > BigInt(orders.count) * BigInt(policy.targetCostFen)
    ? '本场每单成本超过目标，暂缓开启项目' : null;
}

export function managedSwitchIssue(policy, view, action, at = Date.now()) {
  if (!policy) return null;
  if (action === 'pause') return policy.allowPause ? null : '本场未授权暂停项目';
  return action === 'enable' ? enableIssue(policy, view, at) : '本场未授权开启项目';
}

export function managedTakeoverIssue(policy, view, at) {
  const projectBudget = (policy?.takeoverProjects ?? []).reduce((sum, {budgetFen}) => sum + BigInt(budgetFen), 0n);
  const totalBudget = projectBudget + BigInt(policy?.createClosed?.takeoverBudgetFen ?? 0);
  if (!totalBudget) return '本场缺少接管项目和日预算授权';
  return enableIssue(policy, view, at, totalBudget);
}
