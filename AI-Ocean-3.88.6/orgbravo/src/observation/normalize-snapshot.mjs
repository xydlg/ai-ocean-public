function requireValue(condition, message) {
  if (!condition) throw new TypeError(message);
}

function isId(value) {
  return typeof value === 'string' && /^\d+$/u.test(value);
}

function count(value) {
  requireValue(Number.isSafeInteger(value) && value >= 0, '计数必须为非负安全整数');
  return value;
}

function amountFen(value) {
  if (value == null) return null;
  const message = '消耗必须是精确到分的非负金额';
  // At this magnitude cent values remain distinct doubles and multiplication
  // cannot round a cent to its neighbor. Verify the conversion without tolerances.
  if (typeof value === 'number' && value >= 0 && value < 1e12) {
    const fen = Math.round(value * 100) || 0;
    requireValue(fen / 100 === value, message);
    return fen;
  }
  const text = typeof value === 'number' ? String(value) : '';
  requireValue(/^\d+(?:\.\d{1,2})?$/u.test(text), message);
  const [yuan, fraction = ''] = text.split('.');
  return count(Number(yuan + fraction.padEnd(2, '0')));
}

const nullableCount = value => value == null ? null : count(value);

function metrics(row, legacy, includePayments) {
  const spendFen = amountFen(row.spend);
  const impressions = nullableCount(legacy ? row.shows : row.impr);
  const clicks = nullableCount(row.clicks);
  return includePayments
    ? {spendFen, impressions, clicks, paidCount: nullableCount(legacy ? row.paid : row.pay)}
    : {spendFen, impressions, clicks};
}

const funnelPeople = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数'];
const funnelRates = ['进房率','商品曝光率','商品点击率','点击支付率'];
const funnelFields = [...funnelPeople,...funnelRates];

function funnelValues(input) {
  if (input == null) return undefined;
  requireValue(typeof input === 'object' && !Array.isArray(input), '广告漏斗数据格式无效');
  const result = {};
  for (const name of funnelFields) {
    if (!Object.hasOwn(input,name)) continue;
    const value = input[name];
    if (value !== null) {
      if (funnelPeople.includes(name)) count(value);
      else requireValue(Number.isFinite(value) && value >= 0, '漏斗比率必须是非负有限小数');
    }
    result[name] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

function funnelColumns(input) {
  if (input == null) return undefined;
  requireValue(typeof input === 'object' && !Array.isArray(input), '漏斗列范围格式无效');
  const columns = {};
  for (const group of ['available','missing','added','derivable']) {
    if (!Object.hasOwn(input,group)) continue;
    const values = input[group];
    requireValue(Array.isArray(values) && values.every(value => typeof value === 'string'), '漏斗列清单格式无效');
    const known = group === 'derivable' ? funnelRates : funnelFields;
    columns[group] = known.filter(name => values.includes(name));
  }
  if (columns.available && columns.missing) {
    requireValue(!columns.available.some(name => columns.missing.includes(name)), '同一漏斗列同时标记为可读和缺失');
  }
  if (columns.available && columns.added) {
    requireValue(columns.added.every(name => columns.available.includes(name)), '补选漏斗列未标记为可读');
  }
  if (columns.missing && columns.derivable) {
    requireValue(columns.derivable.every(name => columns.missing.includes(name)), '推算漏斗列应属于平台缺列');
  }
  return Object.keys(columns).length ? columns : undefined;
}

function enabled(value) {
  requireValue(value == null || typeof value === 'boolean', '开关必须为布尔值或未记录');
  return value ?? null;
}

function checkUnique(rows) {
  requireValue(new Set(rows.map(row => row.id)).size === rows.length, '同一归属出现重复 ID');
  return rows;
}

// 对照本次同层级列表的汇总。缺户、跨日、时间新鲜度仍由场次层判定。
function reconcileList(summary, entities) {
  if (summary === null) return 'unavailable';
  let incomplete = false;
  for (const [field, expected] of Object.entries(summary)) {
    if (expected === null) {
      incomplete = true;
      continue;
    }
    let total = 0;
    for (let i = 0; i < entities.length; i++) {
      if (!(i in entities)) continue;
      const value = entities[i].metrics[field];
      if (value === null) {
        total = null;
        incomplete = true;
        break;
      }
      total += value;
    }
    if (total !== null && (!Number.isSafeInteger(total) || total !== expected)) return 'mismatch';
  }
  return incomplete ? 'incomplete' : 'matched';
}

function timestamp(value) {
  requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
    && Number.isFinite(Date.parse(value)), '采集时间必须为带时区的时间戳');
  return value;
}

function materialGroup(entity, legacy, accountId, includePayments, allowUnverified, allowApproximate) {
  const material = legacy ? entity.material : null;
  const totalCount = legacy ? material.totalCount : entity.materialCount;
  const observedAt = material?.readAt == null ? null : timestamp(material.readAt);
  const listed = legacy ? material.rows : entity.materials;
  requireValue(Array.isArray(listed), '缺少素材数组');
  if (allowUnverified && material.kind === 'unverified') {
    requireValue(totalCount === null && listed.length === 0 && material.allRows == null && material.summary == null &&
      observedAt !== null && typeof material.issue === 'string' && material.issue.trim(), '未核实的素材回执与数据范围冲突');
    return {coverage:'unverified', totalCount:null, observedAt, rows:[], issue:material.issue.trim().slice(0,360)};
  }
  if (legacy) requireValue(['table', 'empty', 'live'].includes(material.kind), '未知的旧版素材类型');
  if (legacy && material.kind === 'live') {
    requireValue(totalCount === null && listed.length === 0 && material.allRows == null, '仅直播间画面的素材范围冲突');
    return { coverage: 'live_only', totalCount: null, observedAt, rows: [] };
  }
  count(totalCount);
  if (legacy) requireValue((material.kind === 'empty') === (totalCount === 0), '素材类型与总数冲突');
  const hasAll = legacy && Array.isArray(material.allRows);
  const source = hasAll ? material.allRows : listed;
  const approximate = (legacy ? material.accuracy : entity.materialAccuracy) === 'approximate';
  const issue = legacy ? material.issue : entity.materialIssue;
  if (approximate) requireValue(allowApproximate && totalCount > 0 && source.length === totalCount &&
    (!legacy || material.kind === 'table' && hasAll && material.summary != null) &&
    typeof issue === 'string' && issue.trim(), '缺少同户当日全量素材参考回执');
  requireValue(listed.length <= totalCount && (!hasAll || source.length === totalCount), '素材行数与声明范围不符');
  function normalizeMaterial(row) {
    requireValue((row.accountId === undefined || row.accountId === accountId)
      && (row.projectId === undefined || row.projectId === (legacy ? entity.projectId : entity.id))
      && (row.unitId === undefined || (legacy && row.unitId === entity.id)), '素材归属与所在广告不符');
    requireValue(isId(row.id) || (row.id === null && row.name === '直播间画面'), '素材缺少完整 ID');
    return {
      id: row.id, name: row.name, status: row.status ?? null,
      enabled: enabled(legacy ? row.enabled : row.switchOn), metrics: metrics(row, legacy, includePayments),
    };
  }
  const rows = checkUnique(source.map(normalizeMaterial));
  if (approximate) requireValue(rows.every(row => Object.values(row.metrics).every(value => value !== null)),
    '参考素材明细仍缺少必要指标');
  if (hasAll) {
    const byId = new Map(rows.map(row => [row.id, row.metrics]));
    const selected = checkUnique(listed.map(normalizeMaterial));
    for (const {id, metrics: row} of selected) {
      const full = byId.get(id);
      requireValue(full && row.spendFen === full.spendFen && row.impressions === full.impressions &&
        row.clicks === full.clicks && row.paidCount === full.paidCount, '入选素材与同单元的全量明细不符');
    }
    if (material.summary != null) {
      const reconciliation = reconcileList(metrics(material.summary, true, includePayments), rows);
      requireValue(approximate ? reconciliation !== 'incomplete' : reconciliation !== 'mismatch',
        '全量素材指标与素材表汇总不符');
    }
  }
  let coverage = hasAll ? 'all' : 'selected';
  if (totalCount === 0) coverage = 'empty';
  return { coverage, totalCount, observedAt, rows, ...(approximate && {accuracy:'approximate',issue:issue.trim().slice(0,360)}) };
}

function normalizeEntity(row, legacy, accountId, minSpendFen, includePayments, includeMaterialPayments, allowUnverified, allowApproximate) {
  requireValue((row.accountId === undefined || row.accountId === accountId)
    && !(legacy ? 'materials' in row : 'material' in row || 'projectId' in row), '广告归属或层级不符');
  requireValue(isId(row.id) && (!legacy || isId(row.projectId)), '广告或所属项目缺少完整 ID');
  const type = legacy ? 'unit' : 'project';
  const projectId = legacy ? row.projectId : row.id;
  const settings = legacy
    ? [
      { ownerType: 'project', ownerId: projectId, budgetRaw: row.projectBudget ?? null, bidRaw: row.projectBid ?? null },
      { ownerType: 'unit', ownerId: row.id, budgetRaw: row.unitBudget ?? null, bidRaw: row.unitBid ?? null },
    ]
    : [{ ownerType: 'project', ownerId: row.id, budgetRaw: row.budget ?? null, bidRaw: row.bid ?? null }];
  const values = metrics(row, legacy, includePayments);
  const funnel = funnelValues(row.funnel);
  requireValue(values.spendFen !== null && values.spendFen >= minSpendFen, '广告消耗不符合本轮筛选范围');
  return {
    type, id: row.id, projectId, name: row.name, status: row.status ?? null,
    enabled: enabled(legacy ? row.enabled : row.switchOn), metrics: values, settings,
    materials: materialGroup(row, legacy, accountId, includeMaterialPayments, allowUnverified, allowApproximate), ...(funnel && {funnel}),
  };
}

let validatedTimeZone;

/** 归一化一次单户的原始采集报告。所有素材的指标都属于其所在的父广告。 */
export function normalizeSnapshot(raw, { edition, accountId, timeZone, observedAt, includePayments = true, includeMaterialPayments = includePayments, allowApproximateMaterials = false }) {
  const legacy = edition === 'legacy';
  requireValue(legacy || edition === 'zhiqing', '未知投放版本');
  requireValue(isId(accountId) && raw?.accountId === accountId, '户号必须为与采集报告一致的完整数字字符串');
  const source = legacy ? raw.units : raw.projects;
  requireValue(Array.isArray(source) && !(legacy ? 'projects' in raw : 'units' in raw), '报告与广告层级不符');
  if (legacy) requireValue(raw.edition === '旧版' && source.length === raw.totalCount, '旧版报告版本或总数不符');
  requireValue(typeof timeZone === 'string' && timeZone.length > 0, '需要时区');
  if (timeZone !== validatedTimeZone) {
    new Intl.DateTimeFormat('en', { timeZone });
    validatedTimeZone = timeZone;
  }
  timestamp(observedAt);
  const statDate = legacy ? raw.date : raw.day;
  const midnight = Date.parse(statDate + 'T00:00:00Z');
  requireValue(typeof statDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(statDate)
    && Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === statDate, '统计日无效');
  const minSpendFen = raw.spendFilterMinFen === undefined ? (raw.fullData === true ? 0 : 10) : count(raw.spendFilterMinFen);
  const allowUnverified = legacy && raw.fullData === true && minSpendFen === 10 && !includePayments && includeMaterialPayments;
  const allowApproximate = allowApproximateMaterials === true && raw.fullData === true && raw.spendFilterMinFen === 10 &&
    includePayments === false && includeMaterialPayments === true;
  const entities = checkUnique(source.map(row =>
    normalizeEntity(row, legacy, accountId, minSpendFen, includePayments, includeMaterialPayments, allowUnverified, allowApproximate)));
  const filteredSummary = legacy ? metrics(raw.summary, true, includePayments) : null;
  const columns = funnelColumns(raw.funnelColumns);
  const hasFunnel = columns !== undefined || entities.some(entity => entity.funnel !== undefined);
  const updates = raw.listUpdates;
  requireValue(updates == null || (Array.isArray(updates) && updates.every(v => typeof v === 'string')),
    '列表平台更新时间格式无效');
  const pageUpdates = legacy ? undefined : raw.pageUpdates;
  let platformUpdatedAt = raw.updated ?? null;
  if (pageUpdates !== undefined) {
    requireValue(Array.isArray(pageUpdates) && pageUpdates.length > 0 &&
      pageUpdates.every((row, index) => row?.page === index + 1 &&
        (typeof row.updated === 'string' || row.updated === null)), '项目分页更新时间格式无效');
    const complete = (raw.stats?.projectPages == null || raw.stats.projectPages === pageUpdates.length) &&
      source.every(row => row.projectPage == null || (Number.isSafeInteger(row.projectPage) &&
        row.projectPage >= 1 && row.projectPage <= pageUpdates.length));
    if (!complete || !pageUpdates.every(row => row.updated === platformUpdatedAt)) platformUpdatedAt = null;
  }
  return {
    schemaVersion: 2, edition, accountId, statDate, timeZone, observedAt,
    platformUpdatedAt, listReadAt: legacy && raw.listReadAt != null ? timestamp(raw.listReadAt) : null,
    coverage: { type: minSpendFen === 0 ? 'all' : 'minimum_spend', entityType: legacy ? 'unit' : 'project', minSpendFen },
    platformUpdates: [...new Set([raw.updated, ...(updates ?? []), ...(pageUpdates ?? []).map(row => row.updated)].filter(Boolean))],
    ...(pageUpdates !== undefined && {pageUpdates:pageUpdates.map(({page,updated}) => ({page,updated}))}),
    accountSpendFen: legacy ? amountFen(raw.accountSpend) : null,
    filteredSummary, listReconciliation: reconcileList(filteredSummary, entities), entities,
    ...(hasFunnel && {funnelRecorded:true}),
    ...(columns && {funnelColumns:columns}),
  };
}

/** The v1 digest covered exactly these properties, before collection retained the funnel. */
export function withoutFunnel(snapshot) {
  const {funnelRecorded:recorded, funnelColumns:columns, ...base} = snapshot;
  return {...base,schemaVersion:1,entities:base.entities.map(({funnel,...entity}) => entity)};
}
