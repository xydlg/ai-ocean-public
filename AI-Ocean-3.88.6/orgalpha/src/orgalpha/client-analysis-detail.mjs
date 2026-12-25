import { isAccountId } from './client-validation.mjs';

export const maxDetailAccounts = 12;
export class AnalysisDataError extends Error {
  status = 409;
}

const maxRows = 8;
const editions = ['standard', 'marketing'];
const groups = [...editions, 'tasks', 'materials'];
const materialIssues = new Map([
  ['materialsStandard', '智擎版素材不完整'],
  ['materialsMarketing', '标准版素材不完整'],
  ['materialsLimit', '素材报表限流'],
  ['materialsChanged', '素材总数变化'],
  ['materialsOrder', '素材排序异常'],
  ['materialsMetrics', '素材指标缺失'],
]);
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const toggle = value => typeof value === 'boolean' ? value : null;
const sameAccount = (row, id) => row && (row.company === undefined || row.company === 'orgalpha')
  && (row.accountId === undefined || row.accountId === id);
const objectId = row => isAccountId(row?.id) ? row.id : null;

function rememberNames(account, awemeId, names) {
  for (const group of groups) {
    for (const row of account.detail[group]) {
      if (!sameAccount(row, account.accountId) || row.awemeId != null && row.awemeId !== awemeId) continue;
      if (typeof row.name === 'string') names.add(row.name);
      // 脱敏器单独匹配七位及以上数字，四位以内保留为普通读数。
      for (const id of [row.id, row.projectId, row.adId]) {
        if (typeof id === 'string' && /^\d{5,6}$/u.test(id)) names.add(id);
      }
    }
  }
}

function disputedParents(account, awemeId) {
  const states = new Map(), disputed = new Set();
  for (const row of account.detail.marketing) {
    if (!sameAccount(row, account.accountId) || row.awemeId !== awemeId || !isAccountId(row.projectId)
        || typeof row.parentEnabled !== 'boolean') continue;
    if (states.has(row.projectId) && states.get(row.projectId) !== row.parentEnabled) disputed.add(row.projectId);
    states.set(row.projectId, row.parentEnabled);
  }
  return disputed;
}

function choose(rows, coverage) {
  coverage.truncated ||= rows.length > maxRows;
  return rows.sort((left, right) => (number(right.spendFen) ?? -1) - (number(left.spendFen) ?? -1)).slice(0, maxRows);
}

function metrics(row) {
  return { 当日消耗分: number(row.spendFen), 当日展示数: number(row.shows), 当日点击数: number(row.clicks), 当日平台归因付费次数: number(row.paid) };
}

function settings(row) {
  return { 开启: toggle(row.enabled), 预算分: number(row.budgetFen), 出价分: number(row.bidFen) };
}

function accountDetail(account, accountAlias, aliases, awemeId, references) {
  const detail = account.detail;
  const adAliases = { standard: new Map(), marketing: new Map() };
  const parentAliases = new Map();
  const disputed = disputedParents(account, awemeId);
  const times = account.metricsAt === undefined ? { 采集时间毫秒: account.detailAt } : {
    广告设置采集时间毫秒: detail.settingsAt, 广告指标采集时间毫秒: account.metricsAt,
    素材采集时间毫秒: account.analysisCore === true ? null : account.materialsAt,
  };
  const captured = { 广告户: accountAlias, ...times, 智擎项目: [], 标准单元: [], 定向溢价任务: [], 素材: [] };
  const coverage = { incomplete: disputed.size > 0, truncated: false };
  const inScope = row => sameAccount(row, account.accountId) && (row.awemeId == null || row.awemeId === awemeId);
  function uniqueRows(rows, keyOf) {
    const values = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (key === null) continue;
      const previous = values.get(key);
      if (previous !== undefined && (inScope(row) || inScope(previous))) coverage.incomplete = true;
      values.set(key, previous === undefined ? row : null);
    }
    return [...values.values()].filter(Boolean);
  }
  function reference(alias, edition, row, parentEnabled) {
    references.push({ alias, accountId: account.accountId, edition, id: row.id, projectId: row.projectId, enabled: toggle(row.enabled),
      ...(edition !== 'standard' && {parentEnabled: toggle(parentEnabled)}) });
  }
  for (const edition of editions) {
    const candidates = uniqueRows(detail[edition], objectId)
      .filter(row => sameAccount(row, account.accountId) && row.awemeId === awemeId && isAccountId(row.projectId)
        && (edition !== 'marketing' || !disputed.has(row.projectId))
        && ((edition === 'standard') === (row.id === row.projectId)));
    for (const row of choose(candidates, coverage)) {
      const group = edition === 'standard' ? '智擎项目' : '标准单元';
      const alias = aliases(group);
      reference(alias, edition, row, row.parentEnabled);
      adAliases[edition].set(row.id, { alias, projectId: row.projectId, enabled: row.enabled });
      if (edition === 'marketing' && !parentAliases.has(row.projectId)) parentAliases.set(row.projectId, aliases('标准项目'));
      captured[group].push({ 对象: alias, ...(edition === 'marketing' && {
        父项目: parentAliases.get(row.projectId), 父项目开启: toggle(row.parentEnabled),
      }), ...settings(row), ...metrics(row) });
    }
  }
  const tasks = uniqueRows(detail.tasks, objectId).filter(row => {
    if (!inScope(row)) return false;
    if (row.id !== row.projectId) return adAliases.standard.has(row.projectId);
    coverage.incomplete = true;
    return false;
  });
  captured.定向溢价任务 = choose(tasks, coverage).map(row => {
    const alias = aliases('溢价任务');
    reference(alias, 'task', row, adAliases.standard.get(row.projectId).enabled);
    return { 对象: alias, 父项目: adAliases.standard.get(row.projectId).alias,
      增幅百分比: Number.isFinite(row.rate) && row.rate >= 0 ? row.rate : null, ...settings(row), ...metrics(row) };
  });
  if (account.analysisCore === true) return { captured, ...coverage };

  function materialAd(row) {
    if (!inScope(row)) return undefined;
    if (row?.edition === 'standard' && (row.adId == null || row.adId === row.projectId)) return adAliases.standard.get(row.projectId);
    if (row?.edition === 'marketing') {
      const ad = adAliases.marketing.get(row.adId);
      if (ad?.projectId === row.projectId) return ad;
    }
    return undefined;
  }
  const materials = uniqueRows(detail.materials, row => {
    const ad = materialAd(row);
    return ad && isAccountId(row.id) ? `${ad.alias}/${row.id}` : null;
  });
  captured.素材 = choose(materials, coverage).map(row => ({
    对象: aliases('素材'), 所属广告: materialAd(row).alias, ...metrics(row),
  }));
  return { captured, ...coverage };
}

export function detailEligible(account, awemeId, freshDetail) {
  if (!linkedAccount(account, awemeId) || !freshDetail(account.detailAt)) return false;
  const { detail, detailIssues, detailAt, metricsAt, materialsAt, analysisCore, stale, detailPartial } = account;
  if (detail != null && (account.detailOmitted === true || detail.truncated || !sameAccount(detail, account.accountId))) return false;
  if (metricsAt === undefined && materialsAt === undefined && detailIssues === undefined && analysisCore === undefined
      && detail?.settingsAt === undefined && detail?.materialsAt === undefined && detail?.issues === undefined) {
    return stale === false && !detailPartial;
  }
  if (!freshDetail(metricsAt) || metricsAt < detailAt || !Array.isArray(detailIssues)) return false;
  if (materialsAt !== null && (!freshDetail(materialsAt) || materialsAt > metricsAt)) return false;
  if (analysisCore === true) {
    if (stale !== true || detailPartial !== true || number(account.costFen) === null || !freshDetail(account.costAt)
        || !detailIssues.length || detailIssues.length > materialIssues.size || new Set(detailIssues).size !== detailIssues.length
        || !detailIssues.every(issue => materialIssues.has(issue))) return false;
  } else if (stale !== false || detailPartial !== false || detailIssues.length || materialsAt === null) return false;
  if (account.detailOmitted === true) return detail == null;
  return !!detail && detail.partial === detailPartial && detail.settingsAt === detailAt
    && detail.materialsAt === materialsAt && (materialsAt !== null || !detail.materials?.length)
    && Array.isArray(detail.issues) && detail.issues.length === detailIssues.length
    && detail.issues.every((issue, index) => issue === detailIssues[index]);
}

export function linkedAccount(account, awemeId) {
  if (!isAccountId(account?.accountId) || account.valid === false || typeof awemeId !== 'string' ||
      !awemeId || !Array.isArray(account.awemes)) return false;
  const links = account.awemes.filter(aweme => aweme?.awemeId === awemeId);
  return links.length === 1 && links[0].valid !== false && sameAccount(account, account.accountId) && sameAccount(links[0], account.accountId);
}

export function captureDayDetail(accounts, awemeId, freshDetail) {
  return capture(accounts, awemeId, row => linkedAccount(row, awemeId) && row.stale === false
    && !row.analysisCore && !row.detailOmitted && !row.detail?.truncated && freshDetail(row.detailAt));
}

export function captureAnalysisDetail(accounts, awemeId, freshDetail) {
  return capture(accounts, awemeId, row => detailEligible(row, awemeId, freshDetail));
}

function capture(accounts, awemeId, eligible) {
  const counts = new Map();
  const aliases = group => {
    const ordinal = (counts.get(group) ?? 0) + 1;
    counts.set(group, ordinal);
    return `${group}${ordinal}`;
  };
  const rows = [];
  const references = [];
  const names = new Set();
  const warnings = [];
  let incomplete = false;
  let truncated = false;
  for (const [index, account] of accounts.entries()) {
    const { detail } = account;
    if (!eligible(account)
        || !sameAccount(detail, account.accountId) || !groups.every(key => Array.isArray(detail[key]))) {
      incomplete = true;
      continue;
    }
    rememberNames(account, awemeId, names);
    if (rows.length === maxDetailAccounts) {
      truncated = true;
      continue;
    }
    const alias = `广告户${index + 1}`;
    if (account.analysisCore === true) {
      warnings.push(`${alias}的${account.detailIssues.map(issue => materialIssues.get(issue)).join('、')}，本轮已省略该户素材`);
    } else incomplete ||= detail.partial !== false;
    const evidence = accountDetail(account, alias, aliases, awemeId, references);
    incomplete ||= evidence.incomplete;
    truncated ||= evidence.truncated;
    if (evidence.captured.智擎项目.length || evidence.captured.标准单元.length) rows.push(evidence.captured);
  }
  return { rows, references, names, incomplete, truncated, warnings };
}
