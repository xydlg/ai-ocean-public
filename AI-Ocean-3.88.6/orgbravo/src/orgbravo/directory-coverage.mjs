export function directoryComplete(directory, total) {
  if (directory?.accounts !== total || !Number.isSafeInteger(total) || total < 0) return false;
  const {awemes, rooms, required, requiredAwemes, requiredRooms} = directory;
  if (required === undefined && requiredAwemes === undefined && requiredRooms === undefined) {
    return awemes === total && rooms === total;
  }
  return Number.isSafeInteger(required) && required >= 0 && requiredAwemes === required && requiredRooms === required &&
    Number.isSafeInteger(rooms) && Number.isSafeInteger(awemes) && required <= rooms && rooms <= awemes && awemes <= total;
}

export function comparableScope(row) {
  return row?.spendCoverage === 'confirmed' && row.orderScope === 'anchorRoom' && row.spendScope === 'selectedAccounts' &&
    (row.company === undefined || row.company === 'orgbravo') && row.sourceMetric !== 'ad' &&
    row.identified !== false && !row.ordersPartial && !row.partial && !row.reportRegressed &&
    !row.conflict && !row.mixed && !row.incomplete && !row.overlap && !row.pendingInterference &&
    !row.sourceUnknown && !row.withdrawn && !row.dataIssue;
}

export function comparableClosing(row) {
  if (!comparableScope(row) || row.status !== 'END' || row.complete !== true) return false;
  const {startedAt, endedAt, ordersAt, observedAt, paired, orderCount, sessionSpendFen} = row;
  return [startedAt, endedAt, ordersAt, observedAt, orderCount, sessionSpendFen].every(n => Number.isSafeInteger(n) && n >= 0) &&
    startedAt > 0 && startedAt < endedAt && endedAt <= Math.min(ordersAt, observedAt) &&
    paired?.firstAt === endedAt && paired.through === endedAt && paired.unmatchedSpendFen === 0 &&
    paired.orderCount === orderCount && paired.spendFen === sessionSpendFen;
}

export function accountLiveAt(room, accountId) {
  const {observedAt, accountIds, liveByAccount, spendByAccount} = room;
  // 旧快照的分户消耗与在播回执同源。只有单户场次的整场时间可直接归于本户。
  const rows = liveByAccount === undefined ? spendByAccount : liveByAccount;
  const single = liveByAccount === undefined && accountIds.length === 1 && accountIds[0] === accountId;
  if (single && (rows === undefined || Array.isArray(rows) && !rows.length)) return observedAt;
  if (!Array.isArray(rows)) return null;
  const matches = rows.filter(row => row?.accountId === accountId);
  return matches.length === 1 ? matches[0].at : null;
}

const dataHoldReasons = {
  limited: '巨量报表正在限流',
  retrying: '巨量报表暂时未能读取',
  partial: '巨量广告明细不完整',
};

export function validDataHold(value, at) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 &&
    Object.hasOwn(value, 'since') && Number.isSafeInteger(value.since) && value.since > 0 &&
    Number.isSafeInteger(at) && value.since <= at && at <= 8.64e15 && Object.hasOwn(value, 'reason') &&
    typeof value.reason === 'string' && Object.hasOwn(dataHoldReasons, value.reason);
}

export function dataHoldText(hold) {
  return dataHoldReasons[hold.reason] + '，已暂停分析和调控，数据恢复并通过核验后自动继续。';
}

export function managedDetailConflict(account) {
  const {detail, detailIssues, detailOwnerPending} = account;
  return [detailIssues, detail?.issues].some(issues => issues !== undefined && (!Array.isArray(issues) ||
    issues.some(code => ['unknown', 'invalidTime', 'truncated', 'standardOwner', 'tasksOwner', 'materialsDuplicate'].includes(code) ||
      code === 'marketingOwner' && detailOwnerPending !== true)));
}

export function managedDataIssue(view, room) {
  if (!Array.isArray(room?.accountIds) || !room.accountIds.length || !Array.isArray(view?.accounts)) return null;
  const ids = new Set(room.accountIds);
  let issue = view.health?.throttled ? 'limited' : null;
  for (const row of view.accounts) {
    if (!ids.delete(row?.accountId)) continue;
    if (managedDetailConflict(row)) return null;
    if (row.detailLimited === true) issue = 'limited';
    else if (row.detailRetrying === true) issue ??= 'retrying';
    else if (row.detailPartial || row.detail?.partial || row.detailIssues?.length || row.detail?.issues?.length) issue ??= 'partial';
  }
  return ids.size ? null : issue;
}

export function controlSampleTimes(room, account, asOf, at, day) {
  const {accountId, detailAt} = account;
  const {startedAt, observedAt} = room;
  const liveAt = accountLiveAt(room, accountId);
  if (![liveAt, detailAt, observedAt, asOf, at].every(time => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15) ||
      liveAt > observedAt || observedAt > asOf || detailAt > asOf || asOf > at) return null;
  const firstAt = Math.min(liveAt, detailAt);
  const midnight = Date.parse(`${day(firstAt)}T00:00:00+08:00`) + 86_400_000;
  const expiresAt = Math.min(firstAt + 120_000, midnight);
  if (firstAt < startedAt || !(midnight > at)) return null;
  return {liveAt, expiresAt};
}

export function controlTimes(room, account, asOf, at, day) {
  const times = controlSampleTimes(room, account, asOf, at, day);
  return times?.expiresAt > at ? times : null;
}

export function editionDailySpend(detail, authorized, validId) {
  if (!authorized.length || detail.truncated || detail.partial && !detail.issues?.length ||
      detail.issues?.some(code => ['unknown', 'invalidTime', 'truncated'].includes(code))) return [];
  const owners = new Set(authorized.filter(row => row.valid !== false).map(row => row.awemeId));
  if (new Set(authorized.map(row => row.awemeId)).size !== authorized.length) return [];
  const sole = authorized.length === 1 ? authorized[0].awemeId : null;
  function totals(kind) {
    if (!Array.isArray(detail[kind]) || detail.issues?.some(code => code.startsWith(kind))) return;
    const seen = new Set(), sums = new Map();
    for (const row of detail[kind]) {
      if (!validId(row?.id) || seen.has(row.id)) return;
      seen.add(row.id);
      if (row.spendFen === 0) continue;
      const owner = row.awemeId ?? sole;
      if (!owner || !validId(row.projectId) || (kind === 'standard') !== (row.id === row.projectId)) return;
      if (!owners.has(owner)) continue;
      const prior = sums.get(owner);
      if (prior === null) continue;
      const valid = Number.isSafeInteger(row.spendFen) && row.spendFen > 0;
      const sum = valid ? (prior ?? 0) + row.spendFen : null;
      sums.set(owner, Number.isSafeInteger(sum) ? sum : null);
    }
    return sums;
  }
  const marketing = totals('marketing'), standard = totals('standard');
  const read = (rows, id) => !rows ? null : rows.has(id) ? rows.get(id) : 0;
  return [...owners].map(awemeId => ({awemeId, marketing: read(marketing, awemeId), standard: read(standard, awemeId)}));
}

export function spendEditions(totals) {
  const spending = kind => totals.filter(row => row[kind] > 0).map(row => row.awemeId);
  const marketing = spending('marketing'), standard = spending('standard');
  if (marketing.length || standard.length) return {marketing, standard};
}

export function roomBatches(linked, manual, size) {
  const batches = Math.ceil(linked / size) + Math.ceil(manual / size);
  const singles = n => n - Number(n % size === 1);
  return {batches, fallback: batches + singles(linked) + singles(manual)};
}

export const samplingNotice = '场次采样不足，暂缓新增托管，请等待采集后再试。';
export const evidenceNotice = '预计可读取核心指标，但完整托管证据无法按时采齐，暂缓新增托管。';

export function roomCapacity(entries, timing) {
  const {batchSize, intervalMs, accountIntervalMs, nextStartMs, durationMs, samples} = timing;
  const accounts = new Map(timing.accounts.map(row => [row.accountId, row]));
  const selected = new Map();
  for (const {enabled, accountIds, manualAccountIds} of entries) {
    if (!enabled) continue;
    const manual = new Set(manualAccountIds);
    for (const id of accountIds) {
      const row = selected.get(id) ?? {manual: 0, linked: 0};
      if (manual.has(id)) row.manual++;
      else row.linked++;
      selected.set(id, row);
    }
  }
  const counts = {pending: 0, managed: 0, live: 0, monitor: 0, idle: 0};
  const priority = Object.keys(counts);
  const rows = [...selected].map(([id, {linked, manual}]) => {
    const account = accounts.get(id);
    const kind = account?.kind ?? 'monitor';
    const {batches, fallback} = roomBatches(linked, manual, batchSize);
    const pages = Math.max(batches, account?.pages ?? 0);
    counts[kind]++;
    return {account, kind, pages, fallback: Math.max(pages, fallback)};
  }).sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind));
  let requests = 0, repeats = 0, fallback = 0, overdue = 0, estimatedMs = 0, fallbackMs = 0;
  const deadline = 120_000;
  for (const row of rows) {
    const {account, kind, pages} = row;
    const interval = Math.max(intervalMs, account?.intervalMs ?? accountIntervalMs);
    const finish = (prior, n) => Math.max(nextStartMs + prior * intervalMs, account?.nextStartMs ?? 0) +
      Math.max(durationMs, (n - 1) * interval);
    const elapsed = finish(requests, pages);
    if (elapsed >= deadline) overdue++;
    estimatedMs = Math.max(estimatedMs, elapsed);
    fallbackMs = Math.max(fallbackMs, finish(fallback, row.fallback));
    requests += pages;
    fallback += row.fallback;
    if (kind === 'managed' || kind === 'live' || kind === 'pending') repeats += 5 * pages;
  }
  const insufficient = samples < 4;
  const overloaded = requests + repeats > 0 && nextStartMs + (requests + repeats - 1) * intervalMs + durationMs >= deadline;
  return {counts, requests, estimatedMs, fallbackMs, overdue, insufficient, overloaded,
    degraded: insufficient || overloaded};
}

export function roomCapacityText(entries, timing) {
  if (!timing) return '中心未提供场次采集容量，暂时无法估算覆盖时间。';
  const {counts, requests, estimatedMs, fallbackMs, overdue, insufficient, overloaded} = roomCapacity(entries, timing);
  if (!requests) return '保存后没有需要采集场次的广告户。';
  const seconds = ms => Math.ceil(ms / 10) / 100;
  const estimate = estimatedMs ? '约需 ' + seconds(estimatedMs) + ' 秒' : '可立即发起查询';
  const label = '预计首轮覆盖' + estimate + '，' + overdue + ' 户达到或超过 120 秒。';
  const fallback = fallbackMs > estimatedMs ? '逐号补查时预计 ' + seconds(fallbackMs) + ' 秒。' : '';
  const kinds = '待核 ' + counts.pending + ' 户、已授权托管 ' + counts.managed + ' 户、其他在播 ' + counts.live +
    ' 户、仅监控 ' + counts.monitor + ' 户、空闲 ' + counts.idle + ' 户。';
  const warning = insufficient ? '采样不足，按当前限速估算，暂停新增托管。' :
    overloaded ? '保留在播复核后容量不足，暂停新增托管。' : '';
  return label + fallback + kinds + warning;
}
