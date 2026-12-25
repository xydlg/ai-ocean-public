const MATERIAL = 'local/report/material/get/';
const CUSTOM = 'report/custom/get/';
const CONFIG = 'report/custom/config/get/';
const PROMOTION = 'promotion/list/';
const PROJECT = 'project/list/';
const STD_PROJECT = 'std_project/list/';
const TOPICS = ['STD_MATERIAL_DATA', 'MATERIAL_DATA'];
const LOCAL_METRICS = ['stat_cost', 'video_oto_pay_order_count', 'convert_cnt', 'show_cnt', 'click_cnt', 'ctr'];
const STANDARD_METRICS = ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt'];
const PAY = 'game_pay_count';
const IMAGE_MODE = 'image_mode';
const CUSTOM_METRICS = [...STANDARD_METRICS, PAY];
const PAYMENT_DIMENSIONS = new Map([
  ['MATERIAL_DATA', [
    ['material_id', 'stat_time_day', 'cdp_project_id', 'cdp_promotion_id'],
    ['stat_time_day', 'cdp_project_id', 'cdp_promotion_id', 'ad_platform_cdp_promotion_bid'],
  ]],
  ['STD_MATERIAL_DATA', [['material_id', 'stat_time_day']]],
  ['BASIC_DATA', [['stat_time_day']]],
  ['STD_BASIC_DATA', [['stat_time_day']]],
]);
const MATERIAL_LABELS = ['素材', '素材库素材'];
const MATERIAL_FIELD_LABELS = new Set(MATERIAL_LABELS.flatMap(label => [label + 'ID', label + '名称']));
const FIXED_MATERIAL_FIELDS = ['material_name', 'ad_platform_material_name'].map(name => ({
  id: 'material_id', name, sortable: true,
}));
const PROJECT_FIELDS = ['project_id', 'delivery_setting', 'delivery_mode', 'marketing_goal', 'pricing'];
const PAGE_FIELDS = ['page', 'page_size', 'total_page', 'total_number'];
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const CONFIG_TTL_MS = 10 * 60_000;
const CONFIG_LIMIT = 2_000;
const ID = /^[1-9][0-9]{0,19}$/;
const FIELD = /^[a-z][a-z0-9_]{0,95}$/;

// Only the result object from validation can provide context for a platform response.
const requests = new WeakMap();
const materialConfigs = new Map();

function isObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function hasKeys(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function matches(value, expected) {
  return Array.isArray(value) && value.length === expected.length && expected.every((item, index) => value[index] === item);
}

function requireQuery(condition) {
  if (!condition) throw new TypeError('Invalid material query');
}

function idText(value) {
  const id = Number.isSafeInteger(value) ? String(value) : value;
  requireQuery(typeof id === 'string' && ID.test(id));
  return id;
}

function isBusinessDay(value) {
  if (typeof value !== 'string' || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function paginate(params, size) {
  requireQuery(Number.isSafeInteger(params.page) && params.page >= 1 && params.page <= 100 && params.page_size === size);
}

function materialFields(tenant, accountId, topic) {
  const config = tenant && materialConfigs.get(`${tenant}:${accountId}`);
  if (!config || config.expires <= performance.now()) return FIXED_MATERIAL_FIELDS;
  return [...FIXED_MATERIAL_FIELDS, ...(config.topics.get(topic) ?? [])];
}

function validateCustom(params, tenant) {
  paginate(params, 100);
  const { advertiser_id, data_topic, dimensions, metrics, filters, start_time, end_time, order_by } = params;
  const day = typeof start_time === 'string' ? start_time.slice(0, 10) : '';
  requireQuery(isBusinessDay(day) && start_time === day + ' 00:00:00' && end_time === day + ' 23:59:59');
  requireQuery(matches(filters, []) && Array.isArray(order_by) && order_by.length === 1 && hasKeys(order_by[0], ['field', 'type']));
  const { field, type } = order_by[0];
  const costOrder = field === 'stat_cost' && type === 'DESC';

  if (matches(metrics, [PAY, 'stat_cost'])) {
    requireQuery(costOrder && PAYMENT_DIMENSIONS.get(data_topic)?.some(allowed => matches(dimensions, allowed)));
    return;
  }

  requireQuery(TOPICS.includes(data_topic) && (matches(metrics, STANDARD_METRICS) || matches(metrics, CUSTOM_METRICS)));
  requireQuery(Array.isArray(dimensions));
  const keys = dimensions.at(-1) === IMAGE_MODE ? dimensions.slice(0, -1) : dimensions;
  requireQuery(materialFields(tenant, advertiser_id, data_topic).some(({ id, name, sortable }) =>
    (matches(keys, [id]) || (name !== undefined && matches(keys, [id, name]))) &&
    (costOrder || (sortable && field === id && type === 'ASC'))));
}

const routes = new Map([
  [MATERIAL, {
    account: 'local_account_id', keys: ['start_date', 'end_date', 'metrics', 'time_granularity', 'order_field', 'order_type', 'page', 'page_size'],
    validate(params) {
      paginate(params, 100);
      requireQuery(isBusinessDay(params.start_date) && params.end_date === params.start_date);
      requireQuery(matches(params.metrics, LOCAL_METRICS) && params.time_granularity === 'TIME_GRANULARITY_DAILY' &&
        params.order_field === 'stat_cost' && params.order_type === 'DESC');
    },
  }],
  [CUSTOM, {
    account: 'advertiser_id', keys: ['data_topic', 'dimensions', 'metrics', 'filters', 'start_time', 'end_time', 'order_by', 'page', 'page_size'],
    validate: validateCustom,
  }],
  [CONFIG, {
    account: 'advertiser_id', keys: ['data_topics'],
    validate: params => requireQuery(matches(params.data_topics, TOPICS)),
  }],
  [PROMOTION, { account: 'advertiser_id', keys: ['page', 'page_size'], validate: params => paginate(params, 20) }],
  [PROJECT, {
    account: 'advertiser_id', keys: ['filtering', 'fields', 'page', 'page_size'],
    validate(params) {
      requireQuery(params.page === 1 && params.page_size === 20 && matches(params.fields, PROJECT_FIELDS));
      requireQuery(hasKeys(params.filtering, ['ids']) && Array.isArray(params.filtering.ids) &&
        params.filtering.ids.length >= 1 && params.filtering.ids.length <= 20);
      const ids = Array.from(params.filtering.ids, idText);
      requireQuery(new Set(ids).size === ids.length);
      // Python sends project IDs as JSON numbers. The ingress parser preserves unsafe integers as strings.
      params.filtering = { ids: ids.map(id => JSON.rawJSON(id)) };
    },
  }],
  [STD_PROJECT, {
    account: 'advertiser_id', keys: ['filtering', 'page', 'page_size'],
    validate(params) {
      paginate(params, 100);
      requireQuery(hasKeys(params.filtering, ['status_first']) && params.filtering.status_first === 'ALL_EXCEPT_DELETE');
    },
  }],
]);

// tenant, when given, comes from gateway authentication, never the JSON request.
export function validateMaterial(input, tenant = undefined) {
  requireQuery(tenant === undefined || tenant === 'orgalpha' || tenant === 'orgbravo');
  requireQuery(hasKeys(input, ['route', 'params']));
  const { route, params } = input;
  const spec = routes.get(route);
  requireQuery(spec && hasKeys(params, [spec.account, ...spec.keys]));
  const accountId = idText(params[spec.account]);
  const normalized = { ...params, [spec.account]: accountId };
  spec.validate(normalized, tenant);

  const query = new URLSearchParams(Object.entries(normalized).map(([key, value]) => [
    key, typeof value === 'string' ? value : JSON.stringify(value),
  ]));
  const request = { accountId, path: `/open_api/v3.0/${route}?${query}` };
  requests.set(request, {
    route, tenant, accountId, page: normalized.page, pageSize: normalized.page_size,
    projectIds: route === PROJECT ? new Set(normalized.filtering.ids.map(value => value.rawJSON)) : undefined,
    dimensions: normalized.dimensions?.slice(), metrics: normalized.metrics?.slice(),
  });
  return request;
}

function responseError() {
  return new TypeError('Invalid material response');
}

function scalar(value) {
  if (value !== null && typeof value === 'object' && !JSON.isRawJSON(value)) throw responseError();
  return value;
}

function pick(value, fields, nested = {}) {
  if (value === null) return null;
  if (!isObject(value)) throw responseError();
  const result = Object.create(null);
  for (const key of fields) {
    if (Object.hasOwn(value, key)) result[key] = scalar(value[key]);
  }
  for (const [key, project] of Object.entries(nested)) {
    if (Object.hasOwn(value, key)) result[key] = project(value[key]);
  }
  return result;
}

function rows(value, project) {
  if (value === null) return null;
  if (!Array.isArray(value)) throw responseError();
  return value.map(project);
}

function labelOf(value) {
  return typeof value === 'string' ? value.replace(/[\p{White_Space}\x1c-\x1f]/gu, '').toUpperCase() : '';
}

function configFields(value, allowed) {
  if (!Array.isArray(value)) return null;
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.field !== 'string') {
      result.push(null);
      continue;
    }
    if (!FIELD.test(entry.field)) continue;
    if (seen.has(entry.field)) result.push(null);
    seen.add(entry.field);
    if (allowed(entry)) result.push(entry);
  }
  return result;
}

function configConstraint(value, allowed) {
  if (value === null) return null;
  if (!Array.isArray(value)) return false;
  return value.filter(item => typeof item !== 'string' || allowed.has(item))
    .map(item => typeof item === 'string' ? item : null);
}

function configTopic(value) {
  const dimensions = configFields(value.dimensions, entry =>
    entry.field === IMAGE_MODE || MATERIAL_FIELD_LABELS.has(labelOf(entry.name)));
  const metrics = configFields(value.metrics, entry => CUSTOM_METRICS.includes(entry.field));
  const dimensionNames = new Set(dimensions?.filter(Boolean).map(entry => entry.field));
  const metricNames = new Set(CUSTOM_METRICS);
  const constraints = {
    exclusion_dims: list => configConstraint(list, dimensionNames),
    exclusion_metrics: list => configConstraint(list, metricNames),
  };
  return pick(value, ['data_topic'], {
    dimensions: () => dimensions?.map(entry => pick(entry, ['field', 'name'], {
      sort_able: sortable => sortable === true, ...constraints,
    })) ?? null,
    metrics: () => metrics?.map(entry => pick(entry, ['field'], constraints)) ?? null,
  });
}

function rememberConfig(query, list) {
  const key = `${query.tenant}:${query.accountId}`;
  materialConfigs.delete(key);
  if (!Array.isArray(list)) return;
  const topics = new Map();
  for (const topic of TOPICS) {
    const configs = list.filter(entry => entry.data_topic === topic);
    if (configs.length !== 1 || !Array.isArray(configs[0].dimensions) || configs[0].dimensions.includes(null)) continue;
    const dimensions = new Map(configs[0].dimensions.filter(entry => entry.field !== IMAGE_MODE)
      .map(entry => [labelOf(entry.name), entry]));
    const pairs = [];
    for (const label of MATERIAL_LABELS) {
      const id = dimensions.get(label + 'ID');
      const name = dimensions.get(label + '名称');
      if (id) pairs.push({ id: id.field, name: name?.field, sortable: id.sort_able === true });
    }
    if (pairs.length) topics.set(topic, pairs);
  }
  if (!topics.size) return;
  if (materialConfigs.size >= CONFIG_LIMIT) materialConfigs.delete(materialConfigs.keys().next().value);
  materialConfigs.set(key, { expires: performance.now() + CONFIG_TTL_MS, topics });
}

const BID_FIELDS = ['cpa_bid', 'deep_cpabid', 'bid'];
const PROMOTION_MATERIAL_LISTS = ['video_material_list', 'image_material_list', 'instant_play_material_list',
  'trial_play_material_list', 'carousel_material_list'];
const PROMOTION_MATERIALS = Object.fromEntries(PROMOTION_MATERIAL_LISTS.map(key => [key,
  items => rows(items, item => pick(item, [IMAGE_MODE]))]));
const promotionRow = item => pick(item, ['promotion_id', 'project_id', 'promotion_create_time', 'status_first',
  'materials_type', 'cpa_bid', 'bid'], { promotion_materials: value => pick(value, [], PROMOTION_MATERIALS) });
const projectRow = item => pick(item, ['project_id', 'project_create_time', 'status_first', 'bid_type',
  'marketing_goal', 'pricing', ...BID_FIELDS], { delivery_setting: value => pick(value, BID_FIELDS) });
const page = { page_info: value => pick(value, PAGE_FIELDS) };
const materialList = { material_list: value => rows(value, row => pick(row, ['material_id', 'stat_time_day', ...LOCAL_METRICS])) };
const defaultDimensions = ['material_id', ...FIXED_MATERIAL_FIELDS.map(({ name }) => name), IMAGE_MODE, 'stat_time_day',
  'cdp_project_id', 'cdp_promotion_id', 'ad_platform_cdp_promotion_bid'];

function listForRoute(value, route) {
  if (value === null) return null;
  if (!Array.isArray(value)) throw responseError();
  if (route === CONFIG) return value.filter(item => isObject(item) && TOPICS.includes(item.data_topic)).map(configTopic);
  if (route === PROMOTION) return value.map(promotionRow);
  if (route === PROJECT || route === STD_PROJECT) return value.map(projectRow);

  // Direct sanitizer callers can omit request context for the fixed response shapes.
  return value.flatMap(item => {
    if (isObject(item) && Object.hasOwn(item, 'data_topic')) {
      return TOPICS.includes(item.data_topic) ? [configTopic(item)] : [];
    }
    return [isObject(item) && Object.hasOwn(item, 'promotion_id') ? promotionRow(item) : projectRow(item)];
  });
}

function projectData(data, query) {
  const route = query?.route;
  const fields = {};
  if (route !== CONFIG) Object.assign(fields, page);
  if (!route || route === MATERIAL) Object.assign(fields, materialList);
  if (!route || route === CUSTOM) {
    const dimensions = query?.dimensions ?? defaultDimensions;
    const metrics = query?.metrics ?? CUSTOM_METRICS;
    fields.rows = value => rows(value, row => pick(row, [], {
      dimensions: value => pick(value, dimensions), metrics: value => pick(value, metrics),
    }));
    fields.total_metrics = value => pick(value, metrics);
  }
  if (route !== MATERIAL && route !== CUSTOM) fields.list = value => listForRoute(value, route);
  return pick(data, [], fields);
}

function verifyReturnedTargets(data, query) {
  const text = value => JSON.isRawJSON(value) ? value.rawJSON : value;
  const verifyAccount = value => {
    for (const field of ['advertiser_id', 'local_account_id']) {
      if (value && Object.hasOwn(value, field) && text(value[field]) !== query.accountId) throw responseError();
    }
  };
  verifyAccount(data);
  if (query.page !== undefined && data.page_info != null) {
    const info = data.page_info;
    if (text(info.page) !== String(query.page) ||
        info.page_size != null && text(info.page_size) !== String(query.pageSize)) throw responseError();
  }
  const ids = new Set();
  const records = query.route === CUSTOM ? data.rows : query.route === MATERIAL ? data.material_list : data.list;
  if (!Array.isArray(records)) return;
  if (query.pageSize && records.length > query.pageSize) throw responseError();
  for (const row of records) {
    verifyAccount(row);
    verifyAccount(row?.dimensions);
    if (query.projectIds) {
      const id = text(row?.project_id);
      if (!query.projectIds.has(id) || ids.has(id)) throw responseError();
      ids.add(id);
    }
  }
}

// Forward this string directly. Re-parsing it with ordinary JSON.parse would round IDs and decimals.
export function sanitizeMaterial(raw, request = undefined) {
  if (typeof raw !== 'string' || raw.length > RESPONSE_LIMIT || Buffer.byteLength(raw, 'utf8') > RESPONSE_LIMIT) {
    throw responseError();
  }
  let body;
  try {
    body = JSON.parse(raw, (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value);
  } catch {
    throw responseError();
  }
  if (!isObject(body) || !JSON.isRawJSON(body.code) || !/^-?(0|[1-9][0-9]*)$/.test(body.code.rawJSON)) {
    throw responseError();
  }
  if (body.code.rawJSON !== '0' && body.code.rawJSON !== '-0') return JSON.stringify({ code: body.code });
  if (!isObject(body.data)) throw responseError();

  const query = requests.get(request);
  if (query) verifyReturnedTargets(body.data, query);
  const data = projectData(body.data, query);
  if (query?.route === CONFIG && query.tenant) rememberConfig(query, data.list);
  return JSON.stringify({ code: body.code, data });
}
