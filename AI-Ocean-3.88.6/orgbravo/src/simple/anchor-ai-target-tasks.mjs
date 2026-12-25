import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {permittedBusinessText} from '../dashboard/business-privacy.mjs';
import {isCount, isId, rate} from '../dashboard/managed-action-policy.mjs';
import {withinStandardScope} from './switch-observation.mjs';

const beijingDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const browserSource = 'oceanengine-browser';
const timeZone = 'Asia/Shanghai';
const maxProjects = 5000, maxTasks = 20000, maxPages = 1000;
const maxModelRows = 80, maxAudienceLabels = 8;
const statuses = new Set(['进行中', '生效中', '未生效', '已暂停', '已结束']);
const audienceLabels = {
  regions: /^(?!.*(?:请选择|加载|暂无|全选|清空|删除|调控地域|项目已选|令牌|密码|凭据|指令))\p{Script=Han}{1,24}(?:（\p{Script=Han}{1,12}）|\(\p{Script=Han}{1,12}\))?$/u,
  genders: /^(?:不限|全部|男|女|男性|女性)$/u,
  ages: /^(?:不限|全部|\d{1,3}(?:岁)?(?:[-–～~至]\d{1,3}岁?|岁?(?:及)?(?:以上|以下)|\+岁?))$/u,
};
const positive = value => isCount(value) && value > 0;
const time = value => positive(value) && value <= 8_640_000_000_000_000;

function inScope(frame, value) {
  return withinStandardScope(frame, value) && (value.timeZone == null || value.timeZone === timeZone) &&
    (value.startDate == null || value.startDate === frame.statDate) &&
    (value.endDate == null || value.endDate === frame.statDate) &&
    value.materialId == null && value.planId == null && value.promotionId == null && value.unitId == null;
}

function verifiedInventory(frame, at) {
  const inventory = frame?.inventory;
  if (frame?.source !== browserSource || frame.error || frame.collectionStatus === 'error' || !isId(frame.accountId) ||
      inventory?.source !== browserSource || inventory.edition !== 'zhiqing' || inventory.timeZone !== timeZone ||
      inventory.accountId !== frame.accountId || inventory.statDate !== frame.statDate || !inScope(frame, inventory) ||
      inventory.error || !Array.isArray(inventory.projects) || inventory.projects.length > maxProjects ||
      !listReceipt(inventory.evidence?.projectList)) return null;
  const clocks = [frame.sampledAt, inventory.startedAt, inventory.readAt, frame.completedAt ?? at, at];
  if (!clocks.every((value, i) => time(value) && (i === 0 || value >= clocks[i - 1]) &&
      beijingDay.format(value) === frame.statDate) || at - frame.sampledAt >= evidenceLifetimeMs) return null;
  return inventory;
}

function listReceipt(proof) {
  return typeof proof?.complete === 'boolean' && isCount(proof.pagesRead) && proof.pagesRead <= maxPages &&
    (proof.total === null || isCount(proof.total)) && (proof.pageSize === null || positive(proof.pageSize));
}

const listRow = (proof, row) => positive(row?.page) && row.page <= maxPages || !proof.complete && row?.page === null;

function listComplete(proof, rows) {
  if (!proof.complete || proof.issue || proof.total !== rows.length) return false;
  if (!rows.length) return proof.pagesRead === 1;
  if (!positive(proof.pageSize)) return false;
  const pages = Math.ceil(rows.length / proof.pageSize);
  if (pages !== proof.pagesRead) return false;
  const counts = new Map();
  for (const {page} of rows) counts.set(page, (counts.get(page) ?? 0) + 1);
  for (let page = 1; page <= pages; page++) {
    if (counts.get(page) !== Math.min(proof.pageSize, rows.length - (page - 1) * proof.pageSize)) return false;
  }
  return true;
}

function duplicates(rows) {
  const ids = new Set(), conflicts = new Set();
  for (const row of rows) {
    if (!isId(row?.id)) continue;
    if (ids.has(row.id)) conflicts.add(row.id);
    ids.add(row.id);
  }
  return conflicts;
}

function pricing(value, frame, task) {
  if (!inScope(frame, value) || typeof task.enabled !== 'boolean' ||
      (value.projectId != null && value.projectId !== task.projectId) ||
      (value.taskId != null && value.taskId !== task.id) ||
      (value.page != null && value.page !== task.page) ||
      (value.name != null && value.name !== task.name) ||
      (value.status != null && value.status !== task.status) ||
      (value.enabled != null && value.enabled !== task.enabled)) return null;
  const {pricingMode, rate: premiumRate, parentBidFen, taskBidFen} = value;
  if (!positive(parentBidFen) || !positive(taskBidFen)) return null;
  if (pricingMode === 'percent') {
    try { rate(premiumRate); } catch { return null; }
    const [whole, fraction = ''] = premiumRate.split('.');
    const divisor = 100n * 10n ** BigInt(fraction.length);
    const numerator = BigInt(parentBidFen) * (divisor + BigInt(whole + fraction));
    if (BigInt(taskBidFen) !== (numerator + divisor / 2n) / divisor) return null;
  } else if (pricingMode !== 'absolute' || premiumRate !== null) return null;
  return {pricingMode, rate: premiumRate, parentBidFen, taskBidFen};
}

function budget(value) {
  if ((value?.mode === 'unlimited' && value.amountFen === null) ||
      (value?.mode === 'limited' && positive(value.amountFen))) return {mode: value.mode, amountFen: value.amountFen};
  return null;
}

function audience(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return {audience: null};
  const sample = {}, counts = {};
  for (const [key, match] of Object.entries(audienceLabels)) {
    const labels = value[key];
    if (!Array.isArray(labels) || labels.length > 256 || new Set(labels).size !== labels.length ||
        !labels.every(label => typeof label === 'string' && label.length <= 38 && match.test(label) && permittedBusinessText(label))) {
      return {audience: null};
    }
    sample[key] = labels.slice(0, maxAudienceLabels);
    counts[key] = labels.length;
  }
  if (!Object.values(counts).some(Boolean)) return {audience: null};
  return {audience: sample, ...(Object.values(counts).some(count => count > maxAudienceLabels) && {audienceCounts: counts})};
}

function modelTask(frame, task, complete, detailScopeIssue) {
  const status = typeof task.status === 'string' && task.status.split('\n').find(line => line.trim() !== '保');
  // The pricing-only receipt has its own successful post-read task check.
  const quote = complete ? pricing(task.pricing, frame, task) : null;
  const detail = complete && !detailScopeIssue ? pricing(task.detail, frame, task) : null;
  const consistent = !quote || !detail || Object.keys(quote).every(key => quote[key] === detail[key]);
  const settings = consistent && detail ? task.detail : null;
  return {id: task.id, enabled: typeof task.enabled === 'boolean' ? task.enabled : null,
    status: statuses.has(status) ? status : null, spendFen: isCount(task.spendFen) ? task.spendFen : null,
    pricing: consistent ? quote ?? detail : null,
    budget: budget(settings?.budget) ?? (consistent && quote ? budget(task.budget) : null), ...audience(settings?.audience)};
}

// One browser receipt can contain verified tasks even when the spend-filtered
// ad table has no matching row. Keep the parent ID and coverage in the inventory.
export function modelTargetTasks(frame, {at, limit = maxModelRows, projectIds = [], includedProjects, exclusions} = {}) {
  if (exclusions?.blocked) return null;
  const inventory = verifiedInventory(frame, at);
  if (!inventory) return null;
  const {projectList, taskParentConflicts = [], detailScopeIssue, issue} = inventory.evidence;
  if (!Array.isArray(taskParentConflicts) || taskParentConflicts.length > maxTasks) return null;
  let rowsRead = 0;
  const taskLists = [];
  for (const project of inventory.projects) {
    if (!Array.isArray(project?.targetTasks)) continue;
    rowsRead += project.targetTasks.length;
    if (rowsRead > maxTasks) return null;
    taskLists.push(project.targetTasks);
  }
  const conflictingProjects = duplicates(inventory.projects);
  const conflictingTasks = duplicates(taskLists.flat());
  for (const conflict of taskParentConflicts) {
    if (!isId(conflict?.taskId)) return null;
    conflictingTasks.add(conflict.taskId);
  }
  const parents = [];
  for (const project of inventory.projects) {
    if (!isId(project?.id) || conflictingProjects.has(project.id) || !inScope(frame, project) ||
        !listRow(projectList, project) || project.taskId != null ||
        (project.projectId != null && project.projectId !== project.id)) continue;
    const receipt = project.targetTaskEvidence;
    const taskRows = Array.isArray(project.targetTasks) && listReceipt(receipt) ? project.targetTasks : [];
    const tasks = taskRows.filter(task => isId(task?.id) && !conflictingTasks.has(task.id) && inScope(frame, task) &&
      listRow(receipt, task) && task.projectId === project.id && (task.taskId == null || task.taskId === task.id));
    const complete = project.targetTaskComplete === true && listReceipt(receipt) && tasks.length === project.targetTaskCount &&
      tasks.length === project.targetTasks?.length && listComplete(receipt, tasks);
    parents.push({projectId: project.id, complete, tasks});
  }
  const projectListComplete = inventory.projectComplete === true && inventory.projectCount === parents.length &&
    parents.length === inventory.projects.length && listComplete(projectList, inventory.projects);
  const observed = parents.reduce((total, parent) => total + parent.tasks.length, 0);
  const complete = projectListComplete && inventory.complete === true && inventory.targetTaskComplete === true &&
    !issue && !conflictingTasks.size && observed === inventory.targetTaskCount && parents.every(parent => parent.complete);

  const eligible = parents.filter(parent => !exclusions?.projectIds?.has(parent.projectId) &&
    (!includedProjects || includedProjects.has(parent.projectId)));
  const selected = new Set(projectIds);
  const priority = parent => Number(parent.tasks.length > 0) * 2 + Number(selected.has(parent.projectId));
  const cap = isCount(limit) ? Math.min(limit, maxModelRows) : 0;
  const picked = eligible.slice().sort((a, b) => priority(b) - priority(a)).slice(0, cap);
  let remaining = cap, withTasks = picked.filter(parent => parent.tasks.length).length;
  const projects = picked.map(({projectId, complete, tasks}) => {
    // Reserve room for one task per selected task-bearing parent.
    if (tasks.length) withTasks--;
    const targetTasks = tasks.slice(0, remaining - withTasks).map(task => modelTask(frame, task, complete, detailScopeIssue));
    remaining -= targetTasks.length;
    return {projectId, complete, targetTaskCount: tasks.length || (complete ? 0 : null), targetTasks};
  });
  const taskCount = eligible.reduce((total, parent) => total + parent.tasks.length, 0);
  const sampled = projects.flatMap(project => project.targetTasks);
  return {source: 'browser', edition: 'standard', statDate: frame.statDate, readAt: inventory.readAt, timeBasis: 'stat_date_cumulative',
    ...(includedProjects && {scope: 'selected_projects'}),
    complete, projectListComplete, projectCount: eligible.length || (projectListComplete ? 0 : null), projectsSampled: projects.length,
    targetTaskCount: taskCount || (complete ? 0 : null), targetTasksSampled: sampled.length,
    targetTasksWithSpend: sampled.filter(task => task.spendFen !== null).length,
    targetTasksWithPricing: sampled.filter(task => task.pricing !== null).length, projects};
}
