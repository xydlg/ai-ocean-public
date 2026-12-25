import {equivalentBid, taskBidAllowed} from './managed-limits.mjs';
import {directoryAccounts, validProjectAccount} from './control-project.mjs';
import {validateReadFields} from './control-read.mjs';

const actions = new Set(['enable', 'disable', 'budgetFen', 'bidFen', 'rate']);
const topic = new Set(['STD_BASIC_DATA', 'BASIC_DATA', 'STD_MATERIAL_DATA', 'MATERIAL_DATA']);
const positive = value => Number.isSafeInteger(value) && value > 0;
export const reject = (status, kind = 'authorization') => {
  throw Object.assign(new Error('企业乙调用被拒绝'), {status, kind});
};

export function controlPolicy(runtime, input) {
  const required = ['collectionAccountIds', 'controlAccountIds', 'actions', 'maxBudgetFen', 'maxBidFen'];
  if (!runtime.hasFields(input, required, ['oceanReadQuotas']) ||
      !runtime.isCollectionAccountList(input.collectionAccountIds) || !input.collectionAccountIds.length ||
      !runtime.isCollectionAccountList(input.controlAccountIds) ||
      !Array.isArray(input.actions) || input.actions.some(action => !actions.has(action)) ||
      new Set(input.actions).size !== input.actions.length ||
      input.controlAccountIds.some(id => !input.collectionAccountIds.includes(id)) ||
      Boolean(input.controlAccountIds.length) !== Boolean(input.actions.length) ||
      !['budgetFen', 'bidFen'].every((key, i) => {
        const value = i ? input.maxBidFen : input.maxBudgetFen;
        return input.actions.includes(key) ? runtime.isAmountFen(value) : value === 0;
      })) throw new TypeError('企业乙业务权限范围不完整');
  return Object.freeze({
    collectionAccountIds: Object.freeze([...input.collectionAccountIds]),
    controlAccountIds: Object.freeze([...input.controlAccountIds]),
    actions: Object.freeze([...input.actions]), maxBudgetFen: input.maxBudgetFen, maxBidFen: input.maxBidFen,
    oceanReadQuotas: runtime.checkOceanReadQuotas(input.oceanReadQuotas),
  });
}

export function checkAction(policy, command, before) {
  const selected = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(field => Object.hasOwn(command, field));
  const [field] = selected;
  const action = field === 'enabled' ? (command.enabled ? 'enable' : 'disable') : field;
  if (selected.length !== 1 || !policy.actions.includes(action) ||
      !(policy.policyVersion ? validProjectAccount(command.accountId) : policy.controlAccountIds.includes(command.accountId)) ||
      field === 'enabled' && typeof command.enabled !== 'boolean' ||
      field !== 'enabled' && !positive(command[field]) ||
      field === 'budgetFen' && command.budgetFen > policy.maxBudgetFen ||
      field === 'bidFen' && command.bidFen > policy.maxBidFen ||
      field === 'rate' && (command.edition !== 'task' || !before)) reject(403);
  if (field === 'rate') {
    const bid = equivalentBid(before.parentBidFen, command.rate, false);
    const ceiling = policy.maxBidFen || before.bidFen;
    if (!taskBidAllowed(before, bid) || bid > ceiling) reject(403);
  }
}

function requirePage(page) {
  if (!positive(page?.page) || page.page > 10000 || !positive(page.page_size) || page.page_size > 1000) reject(400);
}

function idList(value) {
  if (typeof value !== 'string' || !/^\[[1-9]\d{0,31}(?:,[1-9]\d{0,31}){0,99}\]$/u.test(value)) reject(400);
  const ids = value.slice(1, -1).split(',');
  if (new Set(ids).size !== ids.length) reject(400);
  return ids;
}

export function readAccounts(runtime, policy, path, params) {
  const {oceanPaths: p, oceanLogPaths: log, hasFields} = runtime;
  if (path === 'directory' || path === 'candidateDirectory') {
    const ids = directoryAccounts(policy, path, params);
    if (!ids) reject(403);
    return ids;
  }
  const page = ['page', 'page_size'];
  const time = ['start_time', 'end_time'];
  const fields = new Map([
    [p.costs, ['account_ids', 'start_date', 'end_date', ...page]],
    [p.awemes, ['filtering', ...page]], [p.rooms, ['filtering', ...time, ...page]],
    [p.standard, page], [p.marketing, page], [p.parents, page],
    [p.tools, ['project_ids']], [p.audience, ['filtering', 'page_info']],
    [p.report, ['data_topic', 'dimensions', 'metrics', 'filters', 'order_by', ...time, ...page]],
    [p.reportConfig, ['data_topics']], [log.list, [...time, ...page]], [log.detail, ['second_log_id']],
  ]).get(path);
  if (!fields) reject(403);
  if (!hasFields(params, path === p.costs ? fields : ['advertiser_id', ...fields], [])) reject(400);
  const ids = path === p.costs ? idList(params.account_ids) : [params.advertiser_id];
  if (!ids.every(id => policy.policyVersion ? validProjectAccount(id) : policy.collectionAccountIds.includes(id))) reject(403);
  if (fields.includes('page')) requirePage(params);
  if (path === p.audience) {
    if (!hasFields(params.page_info, page, []) || typeof params.filtering !== 'string' ||
        !/^\{"project_id":[1-9]\d{0,31},"first_status":"ALL_INCLUDE_DELETED"\}$/u.test(params.filtering)) reject(400);
    requirePage(params.page_info);
  }
  if (path === p.tools) idList(params.project_ids);
  if (path === p.report && (!topic.has(params.data_topic) || !Array.isArray(params.filters) || params.filters.length)) reject(400);
  if (path === p.reportConfig && (!Array.isArray(params.data_topics) || params.data_topics.length !== 1 ||
      !topic.has(params.data_topics[0]))) reject(400);
  validateReadFields(p, log, path, params, 4);
  return ids;
}
