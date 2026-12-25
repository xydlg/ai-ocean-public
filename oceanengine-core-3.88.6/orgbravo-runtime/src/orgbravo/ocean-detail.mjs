import {basicReportTopics} from '../observation/api-daily.mjs';
import {
  OceanAccessError, OceanAccountError, OceanDeadlineError, OceanPageTotalChange, amountFen, checkAccount, dayRange,
  exactId, handle, idArray, label, oceanPaths, optionalId, readPages, safeCount,
} from './ocean-data.mjs';
import {OceanApiError} from './ocean-transport.mjs';
import {OceanRateLimitError} from './ocean-throttle.mjs';
import {switches} from './control-evidence.mjs';
import {isTaskRate} from './operations-evidence.mjs';

const detailPaging = {field: 'list', size: 100, nested: false, maxPages: 1000, requireTotal: true};
const promotionPaging = {...detailPaging, size: 20};
const reportPaging = {...detailPaging, field: 'rows'};
const taskPaging = {...detailPaging, nested: true};
const metricFields = ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt', 'game_pay_count'];
const missingMetrics = {spendFen: null, shows: null, clicks: null, paid: null};
const zeroMetrics = {spendFen: 0, shows: 0, clicks: 0, paid: 0};
const projectField = 'cdp_project_id';
const promotionField = 'cdp_promotion_id';
const taskField = 'audience_adjustment_id';
const materialField = 'material_id';
const standardMaterialTopic = 'STD_MATERIAL_DATA';
const costPaging = {...reportPaging, orderBy: [{field: 'stat_cost', type: 'DESC'}]};
const materialFields = [materialField, projectField];
const materialPaging = {...reportPaging, orderBy: materialFields.map(field => ({field, type: 'ASC'}))};
const recheckPaging = {...materialPaging, expectedPages: 2, maxPages: 2};
const inventoryMs = 240_000, taskMs = 180_000, materialMs = 240_000;

class MaterialIssue extends Error {
  constructor(issue, message) {
    super(message);
    this.issue = issue;
  }
}

async function capture(read) {
  try {
    return {data: await read(), failed: false};
  } catch (error) {
    if (error instanceof OceanAccessError || error instanceof OceanRateLimitError ||
        error instanceof OceanDeadlineError) throw error;
    return {data: null, failed: true, error};
  }
}

function enabled(value) {
  if (value === 'ENABLE') return true;
  if (value === 'DISABLE' || value === 'DISABLE_BY_QUOTA') return false;
  return null;
}

function settingValue(row, field, parse) {
  const top = parse(row?.[field]);
  const nested = parse(row?.delivery_setting?.[field]);
  if (top !== null && nested !== null && top !== nested) throw new Error('巨量引擎投放设置存在冲突：' + field);
  return top ?? nested;
}

function hasOtherGoal(settings) {
  return Object.entries(settings ?? {}).some(([key, value]) => {
    if (value == null || Array.isArray(value) && !value.length) return false;
    if (key === 'bid_type') return value !== 'CUSTOM';
    if (key === 'deep_bid_type') return value !== 'DEEP_BID_DEFAULT';
    if (key === 'layer_roi_switch') return value !== 'OFF';
    return /(?:^|_)(?:roi|deep_bid|deep_cpabid|cpa_bid_rate|union_bid|union_cpa_bid|setting_type)(?:_|$)/u.test(key);
  });
}

const pricingFields = new Map([
  ['PRICING_OCPC', 'cpa_bid'], ['PRICING_OCPM', 'cpa_bid'], ['PRICING_CPC', 'bid'], ['PRICING_CPM', 'bid'],
]);
export const isKnownPricing = value => pricingFields.has(value);

function money(row, pricing) {
  if (row?.delivery_setting != null && (typeof row.delivery_setting !== 'object' || Array.isArray(row.delivery_setting))) {
    throw new Error('巨量引擎投放设置格式无效');
  }
  const budgetMode = settingValue(row, 'budget_mode', label);
  const budgetFen = budgetMode === 'BUDGET_MODE_INFINITE' ? null : settingValue(row, 'budget', amountFen);
  const bid = settingValue(row, 'bid', amountFen);
  const cpa = settingValue(row, 'cpa_bid', amountFen);
  if (cpa > 0 && bid > 0) return {budgetMode, budgetFen, bidFen: null, bidField: null};
  const field = cpa > 0 ? 'cpa_bid' : 'bid';
  const compatible = pricing === null || pricingFields.get(pricing) === field;
  const bidFen = cpa > 0 ? cpa : bid ?? cpa;
  const bidField = bidFen > 0 && compatible && !hasOtherGoal(row) && !hasOtherGoal(row?.delivery_setting) ? field : null;
  return {budgetMode, budgetFen, bidFen, bidField};
}

function promotionMoney(row, parent) {
  const declared = [parent?.pricing, parent?.delivery_setting?.pricing, row?.pricing, row?.delivery_setting?.pricing]
    .filter(value => value != null && value !== '');
  const values = declared.map(label).filter(isKnownPricing);
  const conflict = values.length !== declared.length || values.some(value => value !== values[0]);
  const result = money(row, values[0] ?? null);
  if (values.length) result.pricing = conflict ? null : values[0];
  if (conflict || hasOtherGoal(parent) || hasOtherGoal(parent?.delivery_setting)) result.bidField = null;
  return result;
}

function promotionSettings(row, parent) {
  const result = {...promotionMoney(row, parent), parentEnabled: enabled(parent?.opt_status),
    parentDeliveryType: label(parent?.delivery_type)};
  const status = label(parent?.status_first ?? parent?.status);
  if (status) result.parentStatus = status;
  if (!parent) return result;
  let project;
  try {
    project = promotionMoney(parent, null);
  } catch {
    // 父级金额异常时保留暂停所需的开关，禁止按单元出价启用或改价。
    result.bidField = null;
    return result;
  }
  if (project.bidFen === null && [parent, parent.delivery_setting].some(item => item?.bid > 0 || item?.cpa_bid > 0)) {
    result.bidField = null;
  }
  if (project.budgetMode !== null) result.parentBudgetMode = project.budgetMode;
  if (project.budgetFen !== null) result.parentBudgetFen = project.budgetFen;
  if (project.bidField !== null) result.parentBidField = project.bidField;
  if (project.bidFen !== null) result.parentBidFen = project.bidFen;
  return result;
}

function adRecord(row, parent, id, projectId, edition) {
  const native = row?.native_setting;
  const awemeId = handle(row?.aweme_id ?? native?.aweme_id) ??
    (native?.aweme_ids?.length === 1 ? handle(native.aweme_ids[0]) : null) ??
    (native?.aweme_ids?.length > 1 ? null : declaredOwner(parent) || null);
  return {
    id, projectId, name: label(row?.promotion_name ?? row?.name), awemeId,
    enabled: enabled(row?.opt_status), status: label(row?.status_first ?? row?.status),
    ...(edition === 'marketing' ? promotionSettings(row, parent) : money(row, settingValue(row, 'pricing', label))),
  };
}

async function inventory(get, accountId, path, idField) {
  const paging = path === oceanPaths.marketing ? promotionPaging : detailPaging;
  // project/list 默认返回 delivery_type，显式放入 fields 会被巨量拒绝。
  const rows = await readPages(get, path, {advertiser_id: accountId}, paging);
  const found = new Map();
  for (const row of rows) {
    const id = exactId(row[idField]);
    if (found.has(id)) throw new Error('广告管理列表存在重复对象');
    found.set(id, row);
  }
  return found;
}

function count(value) {
  return value == null || value === '' || value === '-' ? null : safeCount(value);
}

function reportMetrics(row, fields) {
  const metrics = row?.metrics;
  const values = {
    spendFen: amountFen(metrics?.stat_cost),
    shows: count(metrics?.show_cnt),
    clicks: count(metrics?.click_cnt),
    paid: count(metrics?.game_pay_count),
  };
  const conversions = count(metrics?.convert_cnt);
  const missing = Object.values(values).some(value => value === null) || conversions === null;
  return {values, partial: missing || fields.length !== metricFields.length};
}

function reportDimensions(row, accountId) {
  if (!row.dimensions || typeof row.dimensions !== 'object' || Array.isArray(row.dimensions)) {
    throw new Error('巨量引擎报表缺少明细维度');
  }
  checkAccount(row.dimensions, accountId);
  return row.dimensions;
}

function materialIdentity(row, accountId, identify) {
  try {
    return identify(reportDimensions(row, accountId));
  } catch (error) {
    if (error instanceof MaterialIssue) throw error;
    throw new MaterialIssue('owner', '素材报表缺少可核实的归属');
  }
}

async function report(get, advertiser_id, range, topic, dimensions, fields, identify, paging) {
  const rows = await readPages(get, oceanPaths.report, {
    advertiser_id, data_topic: topic, dimensions, metrics: fields, filters: [], ...range, order_by: paging.orderBy,
  }, paging);
  const records = new Map();
  const conflicting = new Set();
  const material = topic === standardMaterialTopic || topic === 'MATERIAL_DATA';
  let partial = false, duplicate = false;
  for (const row of rows) {
    const identity = material ? materialIdentity(row, advertiser_id, identify) : identify(reportDimensions(row, advertiser_id));
    if (identity === null) continue;
    const key = JSON.stringify(identity);
    const {values, partial: missing} = reportMetrics(row, fields);
    partial ||= missing;
    if (conflicting.has(key)) continue;
    if (records.has(key)) {
      if (topic === standardMaterialTopic) {
        throw new MaterialIssue('materialsDuplicate', '智擎素材报表存在重复的素材和项目组合');
      }
      duplicate = true;
      const previous = records.get(key);
      if (JSON.stringify(previous.values) !== JSON.stringify(values)) {
        conflicting.add(key);
        records.set(key, {identity, values: missingMetrics});
        partial = true;
      }
      continue;
    }
    records.set(key, {identity, values});
  }
  return {records, partial, duplicate};
}

function unsupported(error) {
  return error instanceof OceanApiError && error.kind === 'business' && error.code === 40000;
}

async function withPaymentFallback(get, accountId, range, topic, dimensions, identify) {
  try {
    return await report(get, accountId, range, topic, dimensions, metricFields, identify, costPaging);
  } catch (error) {
    if (!unsupported(error)) throw error;
    const result = await report(get, accountId, range, topic, dimensions, metricFields.slice(0, -1), identify, costPaging);
    return {...result, partial: true};
  }
}

function materialShape(edition, dimension) {
  return dimensions => [
    exactId(dimensions[materialField]),
    edition === 'standard' && dimension ? optionalId(dimensions[dimension]) : null,
    dimension ? optionalId(dimensions[dimension]) : null,
  ];
}

function orderedMaterialShape() {
  const seen = new Set();
  let previous;
  return dimensions => {
    const id = exactId(dimensions[materialField]);
    const projectId = exactId(dimensions[projectField]);
    const key = id + '/' + projectId;
    if (seen.has(key)) throw new MaterialIssue('materialsDuplicate', '智擎素材报表存在重复的素材和项目组合');
    seen.add(key);
    if (previous && (id === previous.id ? BigInt(projectId) < BigInt(previous.projectId) : BigInt(id) < BigInt(previous.id))) {
      throw new MaterialIssue('materialsOrder', '智擎素材与项目组合未严格递增');
    }
    previous = {id, projectId};
    return [id, projectId, projectId];
  };
}

function changedProjects(accountId, first, second, growth) {
  const projects = new Set();
  const identify = orderedMaterialShape();
  const keys = rows => rows.map(row => {
    if (reportMetrics(row, metricFields).partial) throw new MaterialIssue('materialsMetrics', '智擎素材报表指标不完整');
    const key = materialIdentity(row, accountId, dimensions =>
      [exactId(dimensions[materialField]), exactId(dimensions[projectField])]);
    projects.add(key[1]);
    return key.join('/');
  });
  const left = keys(first), right = keys(second);
  const match = left.indexOf(right[0]);
  const overlap = match === -1 ? 0 : left.length - match;
  if (overlap && (overlap > growth || left.slice(match).some((key, i) => key !== right[i]))) {
    throw new MaterialIssue('materialsDuplicate', '智擎素材报表跨页重复与总数变化不符');
  }
  for (const row of first) identify(row.dimensions);
  for (const row of second.slice(overlap)) identify(row.dimensions);
  return projects;
}

function orderedMaterials(get, accountId, range, paging) {
  return report(get, accountId, range, standardMaterialTopic, materialFields, metricFields, orderedMaterialShape(), paging);
}

async function materialReport(get, accountId, range, edition) {
  const topic = edition === 'standard' ? standardMaterialTopic : 'MATERIAL_DATA';
  const preferred = edition === 'standard' ? projectField : promotionField;
  const fields = [materialField, preferred];
  if (edition === 'standard') {
    let page, projects;
    const orderedGet = (path, params) => {
      page = params.page;
      return get(path, params);
    };
    try {
      return await orderedMaterials(orderedGet, accountId, range, {...materialPaging,
        checkChange(first, second, growth) { projects = changedProjects(accountId, first, second, growth); }});
    } catch (error) {
      if (error instanceof OceanPageTotalChange && projects) return {records: new Map(), partial: true, projects};
      if (page !== 1 || !unsupported(error)) throw error;
    }
  }
  try {
    return await withPaymentFallback(get, accountId, range, topic, fields, materialShape(edition, preferred));
  } catch (error) {
    if (!unsupported(error)) throw error;
  }
  const config = await get(oceanPaths.reportConfig, {advertiser_id: accountId, data_topics: [topic]});
  checkAccount(config, accountId);
  const available = config?.list?.find(item => item?.data_topic === topic);
  checkAccount(available, accountId);
  const dimensions = available?.dimensions;
  if (!Array.isArray(dimensions)) throw new Error('巨量引擎缺少素材报表维度配置');
  for (const row of dimensions) checkAccount(row, accountId);
  const material = dimensions.find(item => item?.field === materialField);
  if (!material) throw new Error('巨量引擎素材报表缺少素材 ID 维度');
  const choices = edition === 'standard' ? [preferred, 'project_id'] : [preferred, 'promotion_id'];
  const owner = choices.find(field => {
    const candidate = dimensions.find(item => item?.field === field);
    return candidate && !candidate.exclusion_dims?.includes(materialField) && !material.exclusion_dims?.includes(field);
  });
  if (owner === preferred) throw new Error('巨量引擎未返回可查询的素材归属维度');
  const result = await withPaymentFallback(get, accountId, range, topic, owner ? [materialField, owner] : [materialField],
    materialShape(edition, owner));
  return {...result, partial: result.partial || !owner};
}

const cpaFields = new Set(['setting_type', 'cpa_bid_rate', 'cpa_bid']);
const terminalReasons = new Set(['ADJUST_DELETED', 'ADJUST_TERMINATED', 'PROJECT_DELETED', 'PROJECT_TERMINATED', 'PROJECT_COMPLETED']);
const terminalStatuses = new Set(['DELETED', 'TERMINAL', 'FINISH']);

function taskRate(raw) {
  if (raw == null || raw === '') return null;
  const normalized = typeof raw === 'string' && /^-?\d+(?:\.\d+)?%?$/u.test(raw)
    ? Number(raw.replace(/%$/u, '')) : raw;
  if (!Number.isFinite(normalized)) throw new Error('定向溢价比例无效');
  const nearest = Math.round(normalized);
  return isTaskRate(nearest) && Math.abs(normalized - nearest) <= nearest * Number.EPSILON ? nearest : normalized;
}

function taskAudience(row) {
  if (row?.audience_type === 'AGE') return {
    type: 'AGE', ages: Array.isArray(row.age_audience) ? row.age_audience.map(label).filter(Boolean) : null,
  };
  if (row?.audience_type === 'GENDER') return {type: 'GENDER', gender: label(row.gender_audience)};
  if (row?.audience_type === 'DISTRICT') {
    const district = row.district_audience;
    return {
      type: 'DISTRICT', district: label(district?.district), locationType: label(district?.location_type),
      cities: Array.isArray(district?.city) ? district.city.map(exactId) : null,
      geolocations: Array.isArray(district?.geolocation) ? district.geolocation : null,
    };
  }
  return label(row?.audience_type) ? {type: label(row.audience_type)} : null;
}

function taskSwitch(status, reasons) {
  if (reasons?.includes('DISABLE_BY_QUOTA') || reasons?.includes('ENABLE') && reasons.includes('DISABLE')) return null;
  if (terminalStatuses.has(status)) return false;
  if (status !== 'ADJUSTING' && !(status === 'UNADJUSTED' && reasons?.length)) return null;
  return !reasons?.some(reason => ['DISABLE', 'ADJUST_DELETED', 'ADJUST_TERMINATED'].includes(reason));
}

function taskRecord(row, id, projectId) {
  const status = label(row?.first_status);
  const reasons = Array.isArray(row?.second_status) ? [...new Set(row.second_status.map(label).filter(Boolean))] : null;
  const taskEnabled = taskSwitch(status, reasons);
  const setting = row?.delivery_setting;
  const settingType = ['RATIO', 'ABSOLUTE'].includes(setting?.setting_type) ? setting.setting_type : null;
  const cpaBidRate = taskRate(setting?.cpa_bid_rate);
  const deepBidRate = taskRate(setting?.deep_bid_rate);
  const bidFen = amountFen(setting?.cpa_bid ?? setting?.deep_bid);
  const cpaOnly = settingType !== null && !terminalStatuses.has(status) && taskEnabled !== null &&
    !reasons?.some(reason => terminalReasons.has(reason)) &&
    Object.entries(setting).every(([field, value]) => value === null || cpaFields.has(field));
  const cpaRateOnly = cpaOnly && settingType === 'RATIO' && isTaskRate(cpaBidRate);
  const bidField = cpaOnly && settingType === 'ABSOLUTE' && setting.cpa_bid_rate == null && bidFen > 0 ? 'cpa_bid' : null;
  return {
    id, projectId, name: label(row?.name), enabled: taskEnabled, status, reasons,
    settingType, cpaBidRate, deepBidRate, cpaRateOnly, rate: cpaBidRate ?? deepBidRate,
    bidFen, bidField,
    budgetFen: row?.budget_mode === 'BUDGET_MODE_INFINITE' ? null : amountFen(row?.budget),
    budgetMode: label(row?.budget_mode), audience: taskAudience(row),
  };
}

function declaredOwner(...rows) {
  let owner = null;
  for (const row of rows) {
    const native = row?.native_setting;
    const ids = native?.aweme_ids;
    if (ids != null && (!Array.isArray(ids) || ids.length > 1)) return false;
    const handles = [row?.aweme_id, native?.aweme_id].filter(value => value != null);
    if (ids?.length === 1) handles.push(ids[0]);
    for (const value of handles) {
      if (!handle(value) || owner !== null && value !== owner) return false;
      owner = value;
    }
  }
  return owner;
}

function checkControlHandle(row, awemeId) {
  const owner = declaredOwner(row);
  if (owner !== null && owner !== awemeId) throw new Error('调控对象的抖音号不唯一或与当前直播间不符');
}

function checkControlTask(row, awemeId) {
  checkControlHandle(row, awemeId);
  const {first_status: status, second_status: reasons} = row;
  if (reasons != null && (!Array.isArray(reasons) || reasons.some(item => !label(item) || item !== label(item))) ||
      taskSwitch(status, reasons) === null) {
    throw new Error('定向溢价任务的开关状态待核实');
  }
}

async function readProjectTasks(get, advertiser_id, projectId, control, owner) {
  // 文档要求以 JSON 数字发送项目 ID，保留已验证的整数字面量。
  const rows = await readPages(get, oceanPaths.audience, {
    advertiser_id, filtering: '{"project_id":' + projectId + ',"first_status":"ALL_INCLUDE_DELETED"}',
  }, taskPaging);
  const tasks = new Map();
  for (const row of rows) {
    const id = exactId(row.schedule_id);
    if (exactId(row.project_id) !== projectId || tasks.has(id) || control && id === projectId) {
      throw new Error('定向溢价列表返回了范围外的项目或重复任务');
    }
    if (control) checkControlTask(row, control.awemeId);
    const declared = owner && declaredOwner(row);
    tasks.set(id, owner && declared !== null && declared !== owner ? {id, projectId, disputed: true} :
      taskRecord(row, id, projectId));
  }
  return [...tasks.values()];
}

async function readTools(get, advertiser_id, ids, cache, changed) {
  let partial = false;
  let at = Infinity;
  for (let offset = 0; offset < ids.length; offset += 20) {
    const batch = ids.slice(offset, offset + 20);
    const key = 'tools/' + idArray(batch);
    const previous = batch.some(id => changed.has(id)) ? null : cache?.get(key, taskMs);
    const result = previous ?? await capture(async () => {
      const reply = await get(oceanPaths.tools, {advertiser_id, project_ids: idArray(batch)});
      checkAccount(reply, advertiser_id);
      if (!Array.isArray(reply?.project_adjust_info)) throw new Error('项目调控配置缺少明细');
      const outstanding = new Set(batch);
      for (const row of reply.project_adjust_info) {
        checkAccount(row, advertiser_id);
        if (!outstanding.delete(exactId(row?.project_id))) throw new Error('项目调控配置返回重复或范围外的项目');
      }
      return outstanding.size > 0;
    });
    if (result.failed || result.data) partial = true;
    else if (cache) {
      cache.keep(key, result);
      at = Math.min(at, result.at ?? cache.at);
    }
  }
  return {partial, at};
}

function taskProjects(list, daily, dailyTasks, liveAwemes, soleAwemeId) {
  const projects = new Set(list?.keys());
  for (const {identity: [id]} of daily?.records.values() ?? []) projects.add(id);
  for (const {identity: [id]} of dailyTasks?.records.values() ?? []) projects.add(id);
  const disputed = new Set(), owners = new Map();
  if (liveAwemes === undefined) return {projects, disputed, owners};
  for (const id of projects) {
    const row = list?.get(id);
    const owner = declaredOwner(row) ?? soleAwemeId;
    if (!row || owner === false) disputed.add(id);
    if (disputed.has(id) || !liveAwemes.has(owner)) projects.delete(id);
    else owners.set(id, owner);
  }
  return {projects, disputed, owners};
}

async function readTasks(get, accountId, projects, report, cache, owners) {
  const key = id => 'tasks/' + id + '/' + owners.get(id);
  const expected = new Map();
  for (const {identity: [projectId, id]} of report?.records.values() ?? []) {
    if (!expected.has(projectId)) expected.set(projectId, new Set());
    expected.get(projectId).add(id);
  }
  function matches(projectId, rows) {
    const required = expected.get(projectId);
    return !required || rows.filter(row => required.has(row.id)).length === required.size;
  }
  const previous = new Map(), changed = new Set();
  for (const id of projects) {
    const entry = cache?.get(key(id), taskMs);
    if (!entry) continue;
    if (matches(id, entry.data)) previous.set(id, entry);
    else changed.add(id);
  }
  const run = async () => {
    let failed = false, at = Infinity;
    const tasks = new Map();
    for (let offset = 0; offset < projects.length; offset += 4) {
      const group = projects.slice(offset, offset + 4);
      const results = await Promise.all(group.map(id => previous.get(id) ??
        capture(() => readProjectTasks(get, accountId, id, null, cache && owners.get(id)))));
      for (const [index, result] of results.entries()) {
        if (result.failed) {
          failed = true;
          continue;
        }
        const id = group[index];
        if (cache && result.data.some(row => row.enabled === null)) failed = true;
        else if (cache && !result.data.some(row => row.disputed) && matches(id, result.data)) {
          cache.keep(key(id), result);
          at = Math.min(at, result.at ?? cache.at);
        }
        for (const row of result.data) tasks.set(JSON.stringify([row.projectId, row.id]), row);
      }
    }
    return {tasks, failed, at};
  };
  const [tools, lists] = await Promise.all([readTools(get, accountId, projects, cache, changed), run()]);
  return {...lists, toolsPartial: tools.partial, at: Math.min(lists.at, tools.at)};
}

function joinAds(list, parents, reportResult, edition, verify) {
  const reports = reportResult?.records;
  const ids = new Set(list?.keys());
  for (const {identity: [id]} of reports?.values() ?? []) ids.add(id);
  let partial = false;
  const data = [];
  for (const id of ids) {
    const row = list?.get(id);
    const projectId = edition === 'standard' ? id : optionalId(row?.project_id);
    const parent = parents?.get(projectId);
    const owner = verify && edition === 'marketing' ? declaredOwner(row, parent) : null;
    if (owner === false) {
      partial = true;
      continue;
    }
    partial ||= !row || edition === 'marketing' && (!projectId || !parent);
    data.push({
      ...adRecord(row, parent, id, projectId, edition),
      ...(owner && {awemeId: owner}),
      ...(reports?.get(JSON.stringify([id]))?.values ?? (reports && !reportResult.partial ? zeroMetrics : missingMetrics)),
    });
  }
  return {data, partial};
}

function joinTasks(tasks, reportResult, projects) {
  const reports = reportResult?.records;
  const keys = new Set([...tasks.keys(), ...(reports?.keys() ?? [])]);
  let partial = false;
  const data = [];
  for (const key of keys) {
    const listed = tasks.get(key);
    const measured = reports?.get(key);
    const [projectId, id] = measured?.identity ?? [listed.projectId, listed.id];
    if (!projects.has(projectId)) continue;
    if (listed?.disputed) {
      partial = true;
      continue;
    }
    partial ||= !listed;
    data.push({
      ...(listed ?? taskRecord(null, id, projectId)),
      ...(measured?.values ?? missingMetrics),
    });
  }
  return {data, partial};
}

function joinMaterials(reportResult, edition, ads, verify) {
  const projects = new Map(ads.map(ad => [ad.id, ad.projectId]));
  let partial = false;
  const data = [];
  for (const {identity: [id, sourceProjectId, adId], values} of reportResult?.records.values() ?? []) {
    const projectId = sourceProjectId ?? projects.get(adId) ?? null;
    if (verify && !projects.has(adId) || edition === 'standard' && projectId !== null && projects.get(adId) !== projectId) {
      partial = true;
      continue;
    }
    partial ||= projectId === null || adId === null;
    data.push({id, edition, projectId, adId, ...values});
  }
  if (edition === 'standard') data.sort((a, b) => (b.spendFen ?? -1) - (a.spendFen ?? -1));
  return {data, partial};
}

async function controlLists(reads, cancel) {
  try {
    return await Promise.all(reads);
  } catch (error) {
    cancel();
    await Promise.allSettled(reads);
    throw error;
  }
}

export async function readControlDetail(get, identity, cancel) {
  const {accountId, edition, id, projectId, awemeId} = identity;
  const detail = {partial: false, standard: [], marketing: [], tasks: [], materials: []};
  if (edition === 'marketing') {
    const [promotions, parents] = await controlLists([
      inventory(get, accountId, oceanPaths.marketing, 'promotion_id'),
      inventory(get, accountId, oceanPaths.parents, 'project_id'),
    ], cancel);
    const parent = parents.get(projectId);
    if (!parent || optionalId(promotions.get(id)?.project_id) !== projectId) {
      throw new Error('标准版单元或父项目缺失，或原归属已变更');
    }
    checkControlHandle(parent, awemeId);
    checkControlHandle(promotions.get(id), awemeId);
    for (const [unitId, row] of promotions) {
      if (exactId(row.project_id) !== projectId) continue;
      detail.marketing.push({...adRecord(row, parent, unitId, projectId, edition), ...missingMetrics});
    }
  } else {
    const [projects, tasks] = await controlLists([
      inventory(get, accountId, oceanPaths.standard, 'project_id'),
      readProjectTasks(get, accountId, projectId, identity, null),
    ], cancel);
    const project = projects.get(projectId);
    if (!project) throw new Error('智擎父项目缺失');
    checkControlHandle(project, awemeId);
    detail.standard.push({...adRecord(project, null, projectId, projectId, 'standard'), ...missingMetrics});
    detail.tasks = Array.from(tasks, task => ({...task, ...missingMetrics}));
  }
  switches(detail, identity);
  return detail;
}

function outside(list, report) {
  for (const {identity: [id]} of report?.records.values() ?? []) if (!list.has(id)) return true;
  return false;
}

async function readCore(get, accountId, range, liveAwemes, soleAwemeId, cache, standardLimit) {
  async function list(edition) {
    const load = read => capture(() => inventory(read, accountId, oceanPaths[edition],
      edition === 'marketing' ? 'promotion_id' : 'project_id'));
    if (edition !== 'standard' || !standardLimit) return load(get);
    let deferred = false;
    function page(path, params) {
      if (!standardLimit.waiting()) return get(path, params);
      deferred = true;
      throw new Error('智擎项目清单仍在退避期');
    }
    try {
      const result = await load(page);
      if (!deferred) return result;
    } catch (error) {
      standardLimit.defer(error);
    }
    return {failed: true, deferred: true};
  }
  const current = edition => cache?.get(edition, inventoryMs) ?? list(edition);
  const baseReport = (edition, field) => capture(() => withPaymentFallback(
    get, accountId, range, basicReportTopics[edition], [field], dimensions => [exactId(dimensions[field])],
  ));
  const taskReport = () => capture(() => withPaymentFallback(
    get, accountId, range, basicReportTopics.standard, [projectField, taskField], dimensions => {
      const id = optionalId(dimensions[taskField]);
      return id === null ? null : [exactId(dimensions[projectField]), id];
    },
  ));
  const [stdStats, mktStats, directTasks, standardList, marketingList, parentList] = await Promise.all([
    baseReport('standard', projectField), baseReport('marketing', promotionField), cache ? null : taskReport(),
    current('standard'), current('marketing'), current('parents'),
  ]);
  const incomplete = result => result.failed || result.data.partial || cache && result.data.duplicate;
  let newStandard = standardList.cached && outside(standardList.data, stdStats.data);
  const newMarketing = marketingList.cached && outside(marketingList.data, mktStats.data);
  let standard = newStandard ? await list('standard') : standardList;
  const marketing = newMarketing ? await list('marketing') : marketingList;
  const parents = parentList.cached && (newMarketing ||
    [...marketing.data?.values() ?? []].some(row => !parentList.data.has(optionalId(row.project_id))))
    ? await list('parents') : parentList;
  let taskStats = directTasks, taskLimit;
  if (standard.deferred) taskStats = {failed: true};
  else if (cache) {
    try {
      taskStats = await taskReport();
    } catch (error) {
      if (!(error instanceof OceanRateLimitError) || incomplete(stdStats) || incomplete(mktStats) ||
          standard.failed || marketing.failed || parents.failed) throw error;
      taskLimit = error;
      taskStats = {failed: true, data: null};
    }
    if (standard.cached && outside(standard.data, taskStats.data)) {
      standard = await list('standard');
      newStandard = true;
    }
  }
  const {projects, disputed, owners} = taskProjects(standard.data, stdStats.data, taskStats.data, liveAwemes, soleAwemeId);
  const lists = taskLimit && !taskLimit.cooldownScope ?
    {tasks: new Map(), failed: !!projects.size, toolsPartial: !!projects.size, at: Infinity} :
    await readTasks(get, accountId, [...projects], taskStats.data, cache, owners);
  const stdAds = joinAds(standard.data, null, stdStats.data, 'standard', !!cache);
  if (disputed.size) {
    stdAds.data = stdAds.data.filter(row => !disputed.has(row.id));
    stdAds.partial = true;
  }
  const mktAds = joinAds(marketing.data, parents.data, mktStats.data, 'marketing', !!cache);
  const tasks = joinTasks(lists.tasks, taskStats.data, projects);
  const issues = new Set();
  if (standard.failed) issues.add('standardList');
  if (incomplete(stdStats)) issues.add('standardReport');
  if (stdAds.partial) issues.add('standardOwner');
  if (marketing.failed) issues.add('marketingList');
  if (parents.failed) issues.add('marketingParents');
  if (incomplete(mktStats)) issues.add('marketingReport');
  if (mktAds.partial) issues.add('marketingOwner');
  if (lists.failed) issues.add('tasksList');
  if (lists.toolsPartial) issues.add('tasksTools');
  if (incomplete(taskStats)) issues.add('tasksReport');
  if (tasks.partial) issues.add('tasksOwner');
  let settingsAt = lists.at;
  if (cache) {
    for (const [name, result, partial] of [['standard', standard, stdAds.partial],
      ['marketing', marketing, mktAds.partial], ['parents', parents, mktAds.partial]]) {
      if (result.failed) continue;
      settingsAt = Math.min(settingsAt, result.at ?? cache.at);
      if (!partial && ![...result.data.values()].some(row => enabled(row.opt_status) === null)) cache.keep(name, result);
    }
  }
  return {standard: stdAds.data, marketing: mktAds.data, tasks: tasks.data, issues,
    settingsAt: Number.isFinite(settingsAt) ? settingsAt : null, newStandard, newMarketing, taskLimit,
    standardDeferred: standard.deferred};
}

function materialRows(result, edition, ads, cache) {
  const joined = joinMaterials(result.data, edition, ads, !!cache);
  const duplicate = result.error?.issue === 'materialsDuplicate' || cache && result.data?.duplicate;
  const partial = joined.partial || result.failed || result.data?.partial || duplicate;
  const owner = joined.partial || duplicate || result.error?.issue === 'owner' || result.error instanceof OceanAccountError;
  return {result, data: joined.data, partial, owner, duplicate};
}

function materialIssues(issues, edition, rows) {
  if (!rows.partial) return;
  issues.add(edition === 'standard' ? 'materialsStandard' : 'materialsMarketing');
  const {data, error} = rows.result;
  if (data?.projects) issues.add('materialsChanged');
  else if (data?.partial && !rows.owner) issues.add('materialsMetrics');
  if (error instanceof MaterialIssue && error.issue !== 'owner') issues.add(error.issue);
  if (rows.duplicate) issues.add('materialsDuplicate');
  if (rows.owner) issues.add(edition + 'Owner');
}

export async function readDetail(get, accountId, day, claimMaterialRecheck, liveAwemes, soleAwemeId, cache, materialCutoff,
  standardLimit) {
  const range = dayRange(day, 0);
  const core = await readCore(get, accountId, range, liveAwemes, soleAwemeId, cache, standardLimit);
  const materialGet = (path, params) => get(path, params, materialCutoff);
  const materials = edition => capture(() => materialReport(materialGet, accountId, range, edition));
  const [directStd, directMkt] = cache ? [] : await Promise.all([materials('standard'), materials('marketing')]);
  const {standard, marketing, tasks, issues, settingsAt, taskLimit} = core;
  const preserve = cache && !issues.size;
  let materialLimit, expired = false;
  async function read(readPart) {
    if (taskLimit || materialLimit || expired) return {failed: true};
    try {
      return await readPart();
    } catch (error) {
      if (!preserve) throw error;
      if (error instanceof OceanRateLimitError) materialLimit = error;
      else if (error instanceof OceanDeadlineError) expired = true;
      else throw error;
      return {failed: true, error};
    }
  }
  async function rows(edition, direct, changed) {
    const previous = changed ? null : cache?.get('materials/' + edition, materialMs);
    if (previous) {
      const saved = materialRows(previous, edition, core[edition], cache);
      if (!saved.partial) return saved;
    }
    const result = direct ?? await read(() => materials(edition));
    return materialRows(result, edition, core[edition], cache);
  }
  const mkt = await rows('marketing', directMkt, core.newMarketing);
  let std = core.standardDeferred ? materialRows({failed: true}, 'standard', standard, cache) :
    await rows('standard', directStd, core.newStandard);
  const projects = std.result.data?.projects;
  if (projects) {
    const listed = new Set(standard.map(row => row.id));
    if ([...projects].some(id => !listed.has(id))) std.owner = true;
    if (!issues.size && !mkt.partial && !std.owner &&
        typeof claimMaterialRecheck === 'function' && claimMaterialRecheck() === true) {
      const fresh = await read(() => capture(() => orderedMaterials(materialGet, accountId, range, recheckPaging)));
      const verified = materialRows(fresh, 'standard', standard, cache);
      if (!verified.partial) std = verified;
      else materialIssues(issues, 'standard', verified);
    }
  }
  let materialsAt = Infinity;
  for (const [edition, group] of [['standard', std], ['marketing', mkt]]) {
    materialIssues(issues, edition, group);
    if (!cache || group.partial && !group.data.length) continue;
    materialsAt = Math.min(materialsAt, group.result.at ?? cache.at);
    if (!group.partial) cache.keep('materials/' + edition, group.result);
  }
  if (materialLimit) issues.add('materialsLimit');
  return {
    standard, marketing, tasks, materials: [...std.data, ...mkt.data], partial: issues.size > 0,
    ...(cache && {settingsAt, materialsAt: Number.isFinite(materialsAt) ? materialsAt : null, issues: [...issues]}),
    ...(core.standardDeferred && {standardDeferred: true}),
    ...(taskLimit && {taskLimit}),
    ...(materialLimit && {materialLimit}),
  };
}
