const editions = {marketing: '标准版', standard: '智擎版'};
const reports = {daily: '账户日报', ad: '广告明细', material: '素材明细'};
const cached = new WeakMap();
const browserViews = new WeakMap();
const basicMetrics = {spendFen:'消耗', impressions:'展示数', clicks:'点击数'};
const list = value => Array.isArray(value) ? value : [];
const count = value => Number.isSafeInteger(value) && value >= 0;
const sensitive = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+|\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|cookie|csrf)\b["']?\s*[:=])/iu;
const projectName = row => row.name ? `${row.name}（${row.id}）` : row.id;
export const materialRule = Object.freeze({minSpendExclusiveFen: 1000, minPaidCount: 1});

function reportCoverage(report) {
  const read = report.sampledRows ?? report.rows?.length;
  const coverage = count(read) && count(report.total) ? `已读 ${read} / ${report.total} 条` : '';
  const duplicates = list(report.ambiguousIds).length;
  let reason;
  if (duplicates) {
    const overlap = `分页出现 ${duplicates} 个重复 ID`;
    reason = report.coverageIssue?.startsWith('翻页期间平台总数') ? report.coverageIssue + '，' + overlap : overlap;
  }
  else if (report.coverageIssue) reason = report.coverageIssue;
  else if (coverage && read !== report.total) reason = '分页明细数量与平台总数不符';
  else reason = '分页结果未通过一致性校验';
  return [reason, coverage].filter(Boolean).join('，');
}

function apiHealth(group, add, edition) {
  let hasRows = ['spendFen', 'impressions', 'clicks', 'conversions'].some(field => count(group.totals?.[field]));
  let verified = hasRows || (group.totals === null && count(group.dailyReadAt) && !group.errors?.daily);
  if (!verified && !group.errors?.daily) add(reports.daily, '未取得可核实的日报回执');
  for (const [level, label] of Object.entries(reports)) {
    if (edition === 'standard' && level === 'material' && list(group.skippedReports).includes('material') &&
        !group.apiReports?.material && !group.errors?.material) continue;
    const report = group.apiReports?.[level];
    const error = group.errors?.[level];
    if (error) add(label, error);
    if (level === 'daily') continue;
    if (!report) {
      if (!error) add(label, '未取得报表');
      continue;
    }
    const rows = Array.isArray(report.rows) ? report.rows.length : null;
    const complete = report.complete ?? (report.page === 1 && count(rows) && rows === report.total);
    hasRows ||= rows > 0;
    verified ||= hasRows || (complete === true && rows === 0 && report.total === 0);
    if (error) continue;
    if (rows === null || !count(report.total)) add(label, '未取得明细行或平台总数回执');
    else if (!complete || rows !== report.total) add(label, reportCoverage(report));
  }
  return {verified, hasRows};
}

// Older rounds marked a whole edition partial solely for unavailable live funnel columns.
// Normalize the displayed edition and account health without changing the stored receipt.
export function browserEditionView(group) {
  if (!group || group.status === 'error') return group;
  if (browserViews.has(group)) return browserViews.get(group);
  const notes = new Set(list(group.collectionNotes));
  const hadFunnelNote = notes.delete('平台缺少部分直播漏斗列');
  for (const row of list(group.projects)) {
    const materials = list(row.materials);
    const liveOnly = row.materialCoverage === 'live_only' || row.materialCoverage === 'live';
    const hasSelection = Object.hasOwn(row, 'materialSelection');
    if (row.materialAccuracy === 'approximate') notes.add(`${projectName(row)} · 素材参考读数 · ${row.materialIssue}`);
    if (row.materialCoverage === 'unverified') {
      notes.add(`${projectName(row)} · ${row.materialIssue || '本轮素材明细未通过核对'}`);
    } else if (hasSelection) {
      const {scannedCount, selectedCount, minSpendExclusiveFen, minPaidCount} = row.materialSelection ?? {};
      if (!Array.isArray(row.materials) || !count(row.materialCount) || !count(scannedCount) || !count(selectedCount) ||
          minSpendExclusiveFen !== materialRule.minSpendExclusiveFen || minPaidCount !== materialRule.minPaidCount) {
        notes.add(`${projectName(row)} · 未核实素材扫描或筛选回执`);
      } else {
        if (scannedCount !== row.materialCount) {
          notes.add(`${projectName(row)} · 素材已核对 ${scannedCount} / ${row.materialCount} 条`);
        }
        if (materials.length !== selectedCount || selectedCount > scannedCount) {
          notes.add(`${projectName(row)} · 素材筛选条数不符，核对 ${scannedCount} 条，预计入选 ${selectedCount} 条，已返回 ${materials.length} 条`);
        }
      }
    } else if (!Array.isArray(row.materials) || (!count(row.materialCount) && !liveOnly)) {
      notes.add(`${projectName(row)} · 未核实素材列表或总数`);
    } else if (count(row.materialCount) && materials.length !== row.materialCount) {
      notes.delete('部分素材行数未与平台总数对齐');
      notes.add(`${projectName(row)} · 素材明细已读 ${materials.length} / ${row.materialCount} 条`);
    }
    const missing = [], incompleteMaterials = [];
    for (const [metric, label] of Object.entries(basicMetrics)) {
      if (!count(row[metric])) missing.push(label);
      const absent = materials.filter(material => !count(material[metric]));
      if (absent.length) incompleteMaterials.push(label + '（' + absent.length + ' 条）');
    }
    if (hasSelection) {
      const absent = materials.filter(material => !count(material.paid)).length;
      if (absent) incompleteMaterials.push('付费次数（' + absent + ' 条）');
    }
    if (missing.length) notes.add(`${projectName(row)} · 广告缺少${missing.join('、')}`);
    if (incompleteMaterials.length) notes.add(`${projectName(row)} · 素材缺少${incompleteMaterials.join('、')}`);
  }
  let status = group.status;
  if (notes.size) status = 'partial';
  else if (status === 'partial' && hadFunnelNote) status = group.projectCount === 0 ? 'empty' : 'ok';
  const result = {...group, status, collectionNotes:[...notes]};
  browserViews.set(group, result);
  browserViews.set(result, result);
  return result;
}

function browserHealth(group, add) {
  const projects = list(group.projects);
  for (const note of list(group.collectionNotes)) add('广告采集', note);
  const hasRows = projects.length > 0 || (count(group.projectCount) && group.projectCount > 0);
  if (group.error) add('广告采集', group.error);
  return {verified: hasRows || (group.projectCount === 0 && ['ok', 'empty'].includes(group.status)), hasRows};
}

// A partial live read can be shown for reference while its strict receipt remains available to consumers.
export function browserReferenceUsable(frame, health = collectionHealth(frame)) {
  if (!frame?.browserEditions || health.status !== 'partial' || frame.error) return false;
  const scopeFailure = /授权|权限|登录|安全验证|归属|跨日|跨越|统计日.*(?:不符|变化)|日期.*(?:不符|变化)|(?:户号|账户|企业|网址|ID).*(?:不符|不匹配|不一致|变化|冲突)|错户/u;
  if (health.issues.some(reason => scopeFailure.test(reason))) return false;
  const observed = Object.values(frame.browserEditions).some(group =>
    list(group?.projects).some(project => count(project.spendFen))) ||
    list(frame.inventory?.projects).some(project => list(project.targetTasks).some(task =>
      hasPricing(task.pricing) || hasPricing(task.detail)));
  return observed && health.issues.every(reason => /素材|定向溢价任务|列表|加载|超时|广告缺少/u.test(reason));
}

function hasPricing(detail) {
  if (detail?.pricingMode === 'absolute') return count(detail.taskBidFen) && detail.taskBidFen > 0;
  // The inventory reader verifies decimal percentages against the platform's bid.
  return detail?.pricingMode === 'percent' && typeof detail.rate === 'string' && /^\d+(?:\.\d+)?$/u.test(detail.rate);
}

function inventoryHealth(inventory, add) {
  const section = '智擎版 · 定向溢价任务盘点';
  const details = inventory?.evidence;
  const projects = list(inventory?.projects);
  const reasons = new Set();
  for (const row of projects) {
    const reason = row.targetTaskEvidence?.issue;
    if (reason) {
      reasons.add(reason);
      add(section, `项目 ${projectName(row)} · ${reason}`);
    }
    const tasks = list(row.targetTasks);
    if (count(row.targetTaskCount) && tasks.length !== row.targetTaskCount) {
      add(section, `项目 ${projectName(row)} · 任务明细已读 ${tasks.length} / ${row.targetTaskCount} 条`);
    }
    const missingByReason = new Map();
    for (const task of tasks) {
      if (hasPricing(task.pricing) || hasPricing(task.detail)) continue;
      const why = task.detailIssue || '缺少已核实的溢价比例或固定出价';
      if (!missingByReason.has(why)) missingByReason.set(why, []);
      missingByReason.get(why).push(task.id);
    }
    for (const [why, ids] of missingByReason) {
      const label = ids.slice(0, 5).join('、') + (ids.length > 5 ? ' 等' : '');
      add(section, `项目 ${projectName(row)} · ${ids.length} 个任务（任务 ID ${label}）· ${why}`);
    }
  }
  for (const reason of [inventory?.error, details?.projectList?.issue, details?.issue, details?.detailScopeIssue]) {
    if (reason && !reasons.has(reason)) {
      reasons.add(reason);
      add(section, reason);
    }
  }
  if (!inventory?.complete && !reasons.size) add(section, '尚未核实完整的项目与任务清单');
  const hasRows = projects.length > 0 || inventory?.projectCount > 0 || inventory?.targetTaskCount > 0;
  const verified = hasRows || inventory?.complete === true || inventory?.projectComplete === true;
  return {verified, hasRows};
}

// Derive diagnostics on the Mac as well as at collection time so frames replayed
// from an earlier Ubuntu collector have the same availability semantics.
export function collectionHealth(frame) {
  if (!frame || typeof frame !== 'object') return {status: null, issues: []};
  if (cached.has(frame)) return cached.get(frame);
  const issues = new Set();
  const add = (part, reason) => {
    if (typeof reason !== 'string' || !reason.trim()) return;
    const line = reason.trim().split('\n', 1)[0];
    const firstSecret = line.search(sensitive);
    const safe = firstSecret < 0 ? line : line.slice(0, firstSecret) + '［凭据已隐藏］';
    issues.add(`${part} · ${safe.slice(0, 360)}`);
  };
  let verified = false, hasRows = false;
  const observe = result => { verified ||= result.verified; hasRows ||= result.hasRows; };
  const api = frame.source === 'oceanengine-api' || Boolean(frame.editionReports);
  const groups = api ? frame.editionReports : frame.browserEditions;
  for (const [edition, label] of Object.entries(editions)) {
    if (!api && frame.pendingEdition === edition) continue;
    if (api && frame.reportEdition && frame.reportEdition !== 'both' && edition !== frame.reportEdition) continue;
    const group = api ? groups?.[edition] : browserEditionView(groups?.[edition]);
    if (!group) {
      add(label, '未取得版本回执');
      continue;
    }
    const before = issues.size;
    const issue = (part, reason) => add(label + ' · ' + part, reason);
    observe(api ? apiHealth(group, issue, edition) : browserHealth(group, issue));
    if (issues.size === before && ['partial', 'error'].includes(group.status)) {
      add(label, group.error || (group.status === 'error' ? '读取失败' : '部分数据未通过完整性校验'));
    }
  }
  if (!api) observe(inventoryHealth(frame.inventory, add));
  if (!issues.size && frame.error) add('采集', frame.error);
  if (!verified && !issues.size) add('采集', '尚未取得可核实的数据');
  const status = !verified ? 'error' : issues.size ? 'partial' : hasRows ? 'ok' : 'empty';
  const health = {status, issues: [...issues]};
  cached.set(frame, health);
  return health;
}
