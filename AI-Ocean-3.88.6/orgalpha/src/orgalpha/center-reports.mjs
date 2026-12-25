import {validReportId} from '../observation/api-daily.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {handle, label} from './ocean-data.mjs';
import {isKnownPricing, marketingOwnerCounts} from './ocean-detail.mjs';
import {detailIssues} from './ocean-detail-cache.mjs';
import {isAccountId} from './server-config.mjs';
import {editionDailySpend, spendEditions} from './directory-coverage.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {marketingSiblings} from './control-evidence.mjs';

export const count = value => Number.isSafeInteger(value) && value >= 0;
export const recent = (at, now, ttl) => count(at) && at <= now && now - at < ttl;
export const detailLimit = 12 * 1024 * 1024;
const number = value => count(value) ? value : null;
const id = value => validReportId(value) ? value : null;
const toggle = value => typeof value === 'boolean' ? value : null;
const rate = value => value === null || Number.isFinite(value) ? value : undefined;
const bidField = value => ['bid', 'cpa_bid'].includes(value) ? value : null;
const invalid = () => new Error('企业甲采集数据无效');

export function directoryRows(rows) {
  if (!Array.isArray(rows) || rows.length > 4096) throw invalid();
  const accounts = new Map();
  for (const row of rows) {
    if (!isAccountId(row?.accountId) || row.company != null && row.company !== 'orgalpha') throw invalid();
    accounts.set(row.accountId, {accountId: row.accountId, name: label(row.name)});
  }
  return [...accounts.values()];
}

export function costRows(rows, ids) {
  if (!Array.isArray(rows) || rows.length > ids.length) throw invalid();
  const costs = new Map();
  for (const row of rows) {
    if (!ids.includes(row?.accountId) || costs.has(row.accountId) ||
        row.company != null && row.company !== 'orgalpha') throw invalid();
    costs.set(row.accountId, number(row.spendFen));
  }
  return costs;
}

export function awemeRows(rows) {
  if (!Array.isArray(rows) || rows.length > 1200) throw invalid();
  const awemes = new Map();
  for (const row of rows) {
    const awemeId = handle(row?.awemeId);
    if (!awemeId) throw invalid();
    const existing = awemes.get(awemeId), name = label(row.name);
    awemes.set(awemeId, {awemeId, name: existing && existing.name !== name ? null : name});
  }
  return [...awemes.values()];
}

function metrics(row) {
  return {spendFen: number(row.spendFen), shows: number(row.shows), clicks: number(row.clicks), paid: number(row.paid)};
}

function ad(row) {
  return {id: row.id, projectId: id(row.projectId), name: label(row.name), enabled: toggle(row.enabled),
    status: label(row.status), budgetFen: number(row.budgetFen), bidFen: number(row.bidFen),
    ...(Object.hasOwn(row, 'budgetMode') && {budgetMode: label(row.budgetMode)}),
    ...(Object.hasOwn(row, 'bidField') && {bidField: bidField(row.bidField)}),
    ...metrics(row)};
}

function labels(value) {
  if (!Array.isArray(value)) return label(value);
  return value.map(label).filter(Boolean);
}

function audience(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return labels(value);
  const type = label(value.type);
  if (!type) return null;
  if (type === 'AGE') return {type, ages: labels(value.ages)};
  if (type === 'GENDER') return {type, gender: label(value.gender)};
  if (type === 'DISTRICT') return {type, district: label(value.district), locationType: label(value.locationType),
    cities: Array.isArray(value.cities) ? value.cities.filter(validReportId) : null};
  return {type};
}

const materialIssues = new Set(detailIssues.filter(code => code.startsWith('materials')));
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;

function mark(detail, issue) {
  detail.partial = true;
  if (detail.issues && !detail.issues.includes(issue)) detail.issues.push(issue);
}

function validTime(value, at) {
  return timestamp(value) && (at === undefined || timestamp(at) && value <= at && beijingDay(value) === beijingDay(at));
}

function validIssues(issues) {
  if (!Array.isArray(issues) || issues.length > detailIssues.length) return false;
  const unique = new Set(issues);
  return unique.size === issues.length && [...unique].every(code => detailIssues.includes(code));
}

function detailEvidence(body, at) {
  const result = {partial: body?.partial !== false};
  if (!body || !['settingsAt', 'materialsAt', 'issues'].some(key => Object.hasOwn(body, key))) return result;
  const known = validIssues(body.issues);
  result.issues = known ? [...body.issues] : [];
  if (!known || body.partial !== (result.issues.length > 0)) mark(result, 'unknown');
  if (result.issues.includes('materialsDuplicate') && !result.issues.some(code =>
    code === 'standardOwner' || code === 'marketingOwner')) mark(result, 'unknown');
  if (body.truncated) mark(result, 'truncated');
  for (const key of ['settingsAt', 'materialsAt']) {
    const time = body[key];
    result[key] = validTime(time, at) ? time : null;
    if (result[key] !== null) continue;
    const absent = time === null && result.issues.some(code => materialIssues.has(code) === (key === 'materialsAt'));
    if (!absent || key === 'materialsAt' && body.materials?.length) mark(result, 'invalidTime');
  }
  return result;
}

export function onlyMaterialsMissing(detail, at = detail?.at) {
  return detail?.partial === true && !detail.truncated && validIssues(detail.issues) && detail.issues.length > 0 &&
    detail.issues.every(code => materialIssues.has(code) && code !== 'materialsDuplicate') && validTime(detail.settingsAt, at) &&
    (detail.materialsAt === null && !detail.materials?.length || validTime(detail.materialsAt, at));
}

export function detailRows(body, accountId, at) {
  if (body?.accountId != null && body.accountId !== accountId ||
      body?.company != null && body.company !== 'orgalpha') throw invalid();
  const result = detailEvidence(body, at);
  for (const kind of ['standard', 'marketing', 'tasks', 'materials']) {
    const rows = body?.[kind];
    if (!Array.isArray(rows) || rows.length > 20_000) throw invalid();
    result[kind] = rows.map(row => {
      if (!id(row?.id) || row.accountId != null && row.accountId !== accountId ||
          row.company != null && row.company !== 'orgalpha') throw invalid();
      const awemeId = handle(row.awemeId);
      if (row.awemeId != null && !awemeId) throw invalid();
      const identity = awemeId ? {awemeId} : {};
      if (kind === 'materials') {
        if (result.issues && row.adId != null && !id(row.adId)) mark(result, 'unknown');
        return {id: row.id, edition: label(row.edition), projectId: id(row.projectId),
          adId: id(row.adId), ...identity, ...metrics(row)};
      }
      if (kind === 'tasks') {
        if (result.issues && [row.spendFen, row.shows, row.clicks, row.paid].some(value =>
          value != null && !count(value))) mark(result, 'tasksReport');
        return {...ad(row), ...identity, rate: Number.isFinite(row.rate) ? row.rate : null,
          settingType: ['RATIO', 'ABSOLUTE'].includes(row.settingType) ? row.settingType : null,
          cpaBidRate: rate(row.cpaBidRate), deepBidRate: rate(row.deepBidRate), cpaRateOnly: toggle(row.cpaRateOnly),
          reasons: labels(row.reasons), budgetMode: label(row.budgetMode), audience: audience(row.audience)};
      }
      return {...ad(row), awemeId, ...(kind === 'marketing' && {parentEnabled: toggle(row.parentEnabled),
        ...(row.pricing === null || isKnownPricing(row.pricing) ? {pricing: row.pricing} : {}),
        ...(Object.hasOwn(row, 'parentStatus') && {parentStatus: label(row.parentStatus)}),
        ...(Object.hasOwn(row, 'parentBudgetMode') && {parentBudgetMode: label(row.parentBudgetMode)}),
        ...(Object.hasOwn(row, 'parentBudgetFen') && {parentBudgetFen: number(row.parentBudgetFen)}),
        ...(Object.hasOwn(row, 'parentBidField') && {parentBidField: bidField(row.parentBidField)}),
        ...(Object.hasOwn(row, 'parentBidFen') && {parentBidFen: number(row.parentBidFen)}),
        ...(Object.hasOwn(row, 'parentDeliveryType') && {parentDeliveryType: label(row.parentDeliveryType)})})};
    });
  }
  if (body[marketingOwnerCounts]) Object.defineProperty(result, marketingOwnerCounts, {value: body[marketingOwnerCounts]});
  return result;
}

function checkCore(result, kind, row) {
  if (typeof row.enabled !== 'boolean') mark(result, kind + 'List');
  if (kind === 'marketing' && typeof row.parentEnabled !== 'boolean') mark(result, 'marketingParents');
  const values = [row.spendFen, row.shows, row.clicks, row.paid];
  if (kind === 'tasks' && values.every(value => value === null)) return;
  if (!values.every(count)) mark(result, kind + 'Report');
}

function withSiblings(detail, siblings) {
  if (siblings.length) Object.defineProperty(detail, marketingSiblings, {value: siblings});
  return detail;
}

export function reportIdentities({data, manualAwemeIds, selectedAwemes}) {
  const {rows} = data.awemes;
  if (!manualAwemeIds?.size) return rows;
  const identities = new Map(rows.map(row => [row.awemeId, row]));
  for (const awemeId of manualAwemeIds) {
    if (selectedAwemes.has(awemeId)) {
      identities.set(awemeId, {awemeId, name: identities.get(awemeId)?.name ?? null, manual: true});
    }
  }
  return [...identities.values()];
}

function linkedParent(row, tasks, projects, units, owner) {
  const marketing = !tasks && row.edition === 'marketing';
  const parent = marketing ? units.get(row.adId) : projects.get(row.projectId);
  if (!parent || !row.projectId || (parent.projectId ?? (marketing ? null : parent.id)) !== row.projectId ||
      !tasks && !marketing && (row.edition !== 'standard' || row.adId != null && row.adId !== row.projectId) ||
      Object.hasOwn(row, 'awemeId') && row.awemeId !== owner(parent)) return null;
  return parent;
}

export function selectedDetail(detail, liveAwemes, authorized, at) {
  if (!detail) return detail;
  if (liveAwemes === undefined) {
    if (!Object.hasOwn(detail, 'marketingSiblings')) return detail;
    const {marketingSiblings: siblings, ...visible} = detail;
    return withSiblings(visible, siblings);
  }
  const owners = new Set(authorized.map(row => row.awemeId));
  const sole = authorized.length === 1 && !authorized[0].manual ? authorized[0].awemeId : null;
  const result = detailEvidence(detail, at);
  const counts = {...detail[marketingOwnerCounts]};
  const countReason = key => { counts[key] = (counts[key] ?? 0) + 1; };
  const owner = row => row.awemeId ?? sole;
  const visible = row => row && owners.has(owner(row)) && liveAwemes.has(owner(row));
  if (result.issues && (owners.size !== authorized.length || [...liveAwemes].some(id => !owners.has(id)))) {
    mark(result, 'unknown');
  }
  function ads(edition) {
    const found = new Map();
    for (const row of detail[edition]) {
      const duplicate = found.has(row.id);
      const wrongProject = result.issues && (!id(row.projectId) || (edition === 'standard') !== (row.id === row.projectId));
      const awemeId = owner(row);
      const unresolved = edition === 'marketing' ? !owners.has(awemeId) :
        row.spendFen !== 0 && (result.issues ? !owners.has(awemeId) : !awemeId);
      if (duplicate || wrongProject || unresolved) {
        mark(result, edition + 'Owner');
        if (edition === 'marketing') {
          if (duplicate) countReason('duplicateUnit');
          else if (!wrongProject) countReason(awemeId ? 'outsideAuthorization' : 'missingOwner');
          else if (row.projectId !== null || !detail[marketingOwnerCounts]) countReason('invalidProject');
        }
      }
      found.set(row.id, duplicate || wrongProject ? null : row);
    }
    result[edition] = [...found.values()].filter(visible);
    if (result.issues) for (const row of result[edition]) checkCore(result, edition, row);
    return found;
  }
  const projects = ads('standard'), units = ads('marketing');
  function children(rows, tasks) {
    const seen = new Set();
    return rows.filter(row => {
      const marketing = !tasks && row.edition === 'marketing';
      const parent = linkedParent(row, tasks, projects, units, owner);
      if (result.issues) {
        const key = tasks ? row.id : [row.edition, row.adId ?? row.projectId, row.id].join('/');
        if (!parent || seen.has(key) || tasks && row.id === row.projectId ||
            !owners.has(owner(parent)) && row.spendFen > 0) {
          mark(result, tasks ? 'tasksOwner' : marketing ? 'marketingOwner' : 'standardOwner');
          if (marketing) countReason(!parent ? 'materialMismatch' : seen.has(key) ? 'duplicateMaterial' : 'materialSpend');
          return false;
        }
        seen.add(key);
        if (tasks && visible(parent)) checkCore(result, 'tasks', row);
      }
      return visible(parent);
    });
  }
  result.tasks = children(detail.tasks, true);
  result.materials = children(detail.materials, false);
  if (Object.keys(counts).length) Object.defineProperty(result, marketingOwnerCounts, {value: counts});
  const parents = new Set(result.marketing.map(row => row.projectId));
  const siblings = (detail.marketingSiblings ?? detail[marketingSiblings] ?? []).filter(row => parents.has(row.projectId));
  for (const row of detail.marketing) {
    if (!parents.has(row.projectId) || visible(row)) continue;
    const {id, projectId, enabled, parentEnabled} = row;
    siblings.push({id, projectId, enabled, parentEnabled});
  }
  return withSiblings(result, siblings);
}

const editions = ['marketing', 'standard'];
const regressedSpend = Symbol('regressedSpend');

export function budgetCoverage(full, visible) {
  if (full?.partial !== false || visible?.partial !== false || full.truncated || visible.truncated ||
      visible[regressedSpend]) return 'unknown';
  let coverage = 'confirmed';
  const parents = new Map();
  for (const edition of editions) {
    const all = full[edition], selected = visible[edition];
    const siblings = edition === 'marketing' ? full.marketingSiblings ?? full[marketingSiblings] ?? [] : [];
    if (![all, selected, siblings].every(Array.isArray)) return 'unknown';
    const seen = new Set(), included = new Set(selected);
    if (included.size !== selected.length) return 'unknown';
    for (const row of siblings.length ? all.concat(siblings) : all) {
      if (!id(row?.id) || seen.has(row.id) || !id(row.projectId) || typeof row.enabled !== 'boolean' ||
          (edition === 'standard') !== (row.id === row.projectId)) return 'unknown';
      seen.add(row.id);
      const retained = included.delete(row);
      const parent = edition === 'marketing' ? row.parentEnabled : true;
      if (edition === 'marketing') {
        if (typeof parent !== 'boolean' || parents.has(row.projectId) && parents.get(row.projectId) !== parent) return 'unknown';
        parents.set(row.projectId, parent);
      }
      if (row.enabled && parent && !retained) coverage = 'incomplete';
    }
    if (included.size) return 'unknown';
  }
  return coverage;
}

const editionScope = ({data, selectedAt}, awemeId, edition) =>
  [edition, selectedAt, data.awemes.editionSince, awemeId].join(' ');
const completePair = row => count(row?.marketing) && count(row.standard);

function recordEditions(store, account, day, at, detail) {
  const {data, accountId, liveAwemes} = account;
  if (data.awemes.failures || data.awemes.limited) return [];
  const visible = liveAwemes ?? new Set(data.rooms.rows.map(row => row.awemeId));
  if (!liveAwemes) {
    const sole = data.awemes.rows.length === 1 ? data.awemes.rows[0].awemeId : null;
    for (const edition of editions) for (const row of detail[edition]) visible.add(row.awemeId ?? sole);
  }
  const rows = editionDailySpend(detail, reportIdentities(account), validReportId)
    .filter(row => visible.has(row.awemeId));
  const previous = new Map(data.detail.editionDailySpend?.filter(completePair).map(row => [row.awemeId, row]));
  for (const row of rows) {
    if (!completePair(row)) continue;
    const prior = previous.get(row.awemeId);
    const continuous = !data.detail.failures && !!prior;
    for (const edition of editions) {
      const scope = editionScope(account, row.awemeId, edition);
      row[edition] = store.point(accountId, scope, day, at, row[edition], {continuous});
      if (data.detail.budgetCoverage === 'confirmed' && data.detail.day === day &&
          data.detail.at < at && prior?.[edition] <= row[edition]) continue;
      const {closing} = store.window(accountId, scope, day, at, at);
      if (closing?.lastAt !== at || closing.peak !== row[edition]) detail[regressedSpend] = true;
    }
  }
  return rows;
}

// 解绑后整户日报仍包含原授权号的消耗，跨授权变更的场次继续按号差分。
function crossesAuthorization(awemes, room) {
  return room.startedAt != null && room.startedAt < (awemes.scopeChangedAt ?? awemes.editionSince);
}

const lastChecks = new Map();

const pendingLinks = new Set(['missingProjectId', 'missingParent', 'missingOwner', 'materialsUnverified',
  'materialMismatch', 'deletedZero', 'deletedMaterialsZero']);

export function missingMarketingLink(detail) {
  const counts = detail[marketingOwnerCounts];
  return detail.issues?.includes('marketingOwner') && !!counts &&
    ['missingProjectId', 'missingParent', 'missingOwner', 'materialsUnverified'].some(key => counts[key] > 0) &&
    Object.keys(counts).every(key => pendingLinks.has(key));
}

function logMarketingCheck(account, detail, at) {
  const counts = detail[marketingOwnerCounts];
  const blocked = detail.issues?.includes('marketingOwner') === true;
  if (!counts && !blocked) return;
  const {accountId, liveAwemes} = account;
  const last = lastChecks.get(accountId);
  const summary = JSON.stringify({blocked, live: liveAwemes?.size, counts: counts ?? {upstream: 1}});
  if (last && recent(last.at, at, last.summary === summary ? 600_000 : 60_000)) return;
  lastChecks.set(accountId, {at, summary});
  if (lastChecks.size > 512) lastChecks.delete(lastChecks.keys().next().value);
  console.info('标准版归属核验', summary);
}

function storedRows(store, account, day, at, detail) {
  if (detail.partial && !onlyMaterialsMissing(detail, at) || detail.truncated ||
      detail.settingsAt !== undefined && !recent(detail.settingsAt, at, freshMs)) return;
  const {accountId, data} = account;
  if (data.detailPeaks?.at > at) {
    detail[regressedSpend] = true;
    return;
  }
  const saved = data.detailPeaks?.day === day ? data.detailPeaks : null;
  const amounts = saved?.amounts ? {...saved.amounts} : saved ? store.detailAmounts(accountId, saved) : {};
  let increased = false;
  const authorized = reportIdentities(account);
  const sole = authorized.length === 1 && !authorized[0].manual ? authorized[0].awemeId : null;
  const owners = new Set(authorized.map(row => row.awemeId));
  const owner = row => row.awemeId ?? sole;
  const stored = {...detail};
  function collect(source) {
    if (!source) return;
    const projects = new Map(), units = new Map();
    for (const kind of ['standard', 'marketing', 'tasks', 'materials']) {
      const parents = kind === 'standard' ? projects : kind === 'marketing' ? units : null;
      for (const [index, row] of source[kind].entries()) {
        if (parents) parents.set(row.id, parents.has(row.id) ? null : row);
        if (!count(row.spendFen) || !row.projectId) continue;
        const root = parents ? row : linkedParent(row, kind === 'tasks', projects, units, owner);
        if (!root || !owners.has(owner(root))) continue;
        const key = [kind, owner(root), row.edition, row.projectId, row.adId, row.id].join('/');
        const peak = amounts[key] ?? 0;
        if (!count(peak)) throw invalid();
        if (row.spendFen > peak) {
          amounts[key] = row.spendFen;
          increased = true;
        }
        if (source !== detail || row.spendFen >= peak) continue;
        if (stored[kind] === detail[kind]) stored[kind] = detail[kind].slice();
        stored[kind][index] = {...row, spendFen: peak,
          ...(kind === 'materials' ? {rawSpendFen: row.spendFen} : {deductibleSpendFen: row.spendFen})};
      }
    }
  }
  if (!saved && data.detail.day === day && data.detail.at < at && !data.detail.partial && !data.detail.truncated) {
    collect(store.detail(accountId));
  }
  collect(detail);
  return {stored, commit() {
    if (increased || saved?.amounts) data.detailPeaks = {day, at, amounts};
    else if (saved) data.detailPeaks = {day, at};
    else if (data.detailPeaks) data.detailPeaks = undefined;
  }};
}

// 对象峰值仅用于对象本身。分版、分号按本轮原始行汇总后分别取峰值，避免将不同时刻的峰值相加。
export function recordDetail(store, account, day, at, detail) {
  const peaks = storedRows(store, account, day, at, detail);
  const stored = peaks?.stored ?? detail;
  const serialize = () => JSON.stringify({...stored, marketingSiblings: detail[marketingSiblings]});
  let json = serialize();
  let bytes = Buffer.byteLength(json);
  const truncated = bytes > detailLimit;
  if (truncated) {
    mark(detail, 'truncated');
    stored.partial = true;
    stored.issues = detail.issues;
    for (const field of ['materials', 'tasks', 'marketing', 'standard']) {
      while (bytes > detailLimit && stored[field].length) {
        stored[field] = stored[field].slice(0, Math.floor(stored[field].length / 2));
        json = serialize();
        bytes = Buffer.byteLength(json);
      }
    }
  }
  const {accountId, data} = account;
  store.setDetail(accountId, at, json);
  if (!truncated) peaks?.commit();
  logMarketingCheck(account, detail, at);
  const size = {bytes, truncated};
  if (truncated || detail.settingsAt !== undefined && !recent(detail.settingsAt, at, freshMs)) return size;
  size.editionDailySpend = recordEditions(store, account, day, at, detail);
  size.spendEditions = spendEditions(size.editionDailySpend);
  const identities = reportIdentities(account);
  if (identities.length < 2 && !account.manualAwemeIds?.size &&
      !data.rooms.rows.some(room => crossesAuthorization(data.awemes, room))) return size;
  if (detail.partial && (!account.selectedAwemes || !onlyMaterialsMissing(detail, at))) return size;
  const sums = new Map(), seen = new Set();
  for (const kind of ['standard', 'marketing']) {
    for (const row of detail[kind]) {
      const key = kind + '/' + row.id;
      if (seen.has(key) || row.spendFen === null || !row.awemeId && row.spendFen !== 0) return size;
      seen.add(key);
      sums.set(row.awemeId, (sums.get(row.awemeId) ?? 0) + row.spendFen);
    }
  }
  for (const {awemeId} of identities) {
    if (account.selectedAwemes !== undefined && !account.selectedAwemes.has(awemeId)) continue;
    const fen = sums.get(awemeId);
    if (count(fen)) store.point(accountId, awemeId, day, at, fen);
  }
  return size;
}

function segment(store, accountId, scope, day, from, to, reset, closed) {
  const {previous, opening, closing} = store.window(accountId, scope, day, from, to);
  if (!opening || !closing) return {fen: null, partial: true};
  const start = Math.max(from, opening.at), end = Math.min(to, closing.lastAt);
  const covered = reset || start === from || start - from <= freshMs &&
    (opening.fen === 0 || previous && opening.at - previous.lastAt <= freshMs && previous.fen === opening.fen);
  if (!covered && start === end) return {fen: null, partial: true, lastAt: closing.lastAt};
  const partial = !covered || start - from > freshMs || to - end > (closed ? 0 : freshMs) ||
    closing.gaps !== opening.gaps || opening.fen < opening.peak || closing.fen < closing.peak;
  return {fen: closing.peak - (reset ? 0 : opening.peak), partial, lastAt: closing.lastAt,
    firstAt: start, lastFen: closing.fen};
}

function overlaps(room, other) {
  return room.roomId !== other.roomId && other.status !== 'PREPARING' &&
    (other.startedAt ?? 0) < (room.endedAt ?? Infinity) && (other.endedAt ?? Infinity) > room.startedAt;
}

export function currentRoomReceipt({account, room}, session, at) {
  const {rooms, awemes} = account.data;
  if (!isAccountId(account.accountId) || account.roomsVerified === false || awemes.limited ||
      rooms.failures || rooms.limited || rooms.failedManualAwemeIds?.includes(room.awemeId) ||
      rooms.at !== room.observedAt || !recent(room.observedAt, at, freshMs)) return false;
  if (!validReportId(room.roomId) || room.roomId !== session.roomId || !validReportId(room.anchorId) ||
      !handle(room.awemeId) || !timestamp(room.startedAt) ||
      room.anchorId !== session.anchorId || room.awemeId !== session.awemeId || room.status !== session.status ||
      room.startedAt !== session.startedAt || room.endedAt !== session.endedAt) return false;
  if (room.status === 'END') return room.endedAt > room.startedAt && room.endedAt <= room.observedAt;
  return (room.status === 'LIVING' || room.status === 'PAUSE') && room.endedAt === null && room.startedAt <= room.observedAt;
}

export function roomEditionSpend(store, account, room, reported, now) {
  const {accountId, data} = account;
  const {awemeId, startedAt, endedAt} = room;
  const end = endedAt ?? now;
  const midnight = beijingMidnight(beijingDay(now));
  if (!startedAt || startedAt > end || startedAt < midnight - 2 * dayMs || room.status === 'PREPARING' ||
      room.status === 'END' && !endedAt || !awemeId || data.rooms.rows.some(other =>
        overlaps(room, other) && (!other.awemeId || other.awemeId === awemeId))) return;
  const source = data.detail;
  const current = source?.editionDailySpend?.find(row => row.awemeId === awemeId);
  if (!endedAt && (!completePair(current) || source.failures || source.truncated || source.day !== beijingDay(now) ||
      !recent(source.at, now, freshMs) || !recent(source.settingsAt ?? source.at, now, freshMs))) return;
  const result = {accountId, marketing: 0, standard: 0};
  for (const edition of editions) {
    const scope = editionScope(account, awemeId, edition);
    let previous;
    for (let day = beijingMidnight(beijingDay(startedAt)); day <= end; day += dayMs) {
      if (day === endedAt) break;
      const right = Math.min(day + dayMs - 1, end);
      const part = segment(store, accountId, scope, beijingDay(day), Math.max(day, startedAt), right, day > startedAt, false);
      if (part.partial || part.lastAt > right || previous && part.firstAt - previous.lastAt > freshMs) return;
      result[edition] += part.fen;
      previous = part;
    }
    if (!endedAt && (previous?.lastAt !== source.at || previous.lastFen !== current[edition])) return;
  }
  if (count(result.marketing) && count(result.standard) && result.marketing + result.standard === reported.fen) return result;
}

export function roomSpend(store, account, room, now) {
  const {fen, partial} = roomSpendSample(store, account, room, now);
  return {fen, partial};
}

export function roomSpendSample(store, account, room, now) {
  const {accountId, addedAt, data} = account;
  const unknown = {fen: null, partial: true};
  if (account.selectedAwemes !== undefined && !account.selectedAwemes.has(room.awemeId)) return unknown;
  if (room.startedAt === null || room.status === 'PREPARING' || room.status === 'END' && !room.endedAt) return unknown;
  const scoped = data.awemes.rows.length > 1 || account.manualAwemeIds?.size ||
    crossesAuthorization(data.awemes, room);
  const scope = scoped ? room.awemeId : '';
  if (scope === null || data.rooms.rows.some(other =>
    overlaps(room, other) && (!scope || !other.awemeId || other.awemeId === scope))) return unknown;
  const end = room.endedAt ?? now;
  const from = Math.max(addedAt, room.startedAt, beijingMidnight(beijingDay(now)) - 2 * dayMs);
  if (from > end) return unknown;
  let partial = from !== room.startedAt, fen = null, lastAt;
  for (let day = beijingMidnight(beijingDay(from)); day <= end; day += dayMs) {
    if (end === day && room.endedAt !== null) break;
    const right = Math.min(day + dayMs - 1, end);
    const part = segment(store, accountId, scope, beijingDay(day), Math.max(day, room.startedAt), right,
      day > from, right < end || room.endedAt !== null);
    if (part.fen !== null) fen = (fen ?? 0) + part.fen;
    partial ||= part.partial;
    lastAt = part.lastAt;
  }
  if (room.endedAt === null) {
    const source = scope ? data.detail : data.cost;
    const expired = scope && source.settingsAt !== undefined && !recent(source.settingsAt, now, freshMs);
    const missing = !!scope && lastAt !== source.at ||
      source.partial === true && !(scope && account.selectedAwemes && onlyMaterialsMissing(source));
    const invalidSource = !!source.failures || source.value === null || expired || missing || !recent(source.at, now, freshMs) ||
      source.day !== beijingDay(now);
    partial ||= invalidSource;
    if (invalidSource || lastAt !== source.at || scope && source.settingsAt !== undefined && source.settingsAt !== lastAt) {
      lastAt = undefined;
    }
  }
  return {fen: number(fen), partial: partial || !count(fen), lastAt};
}
