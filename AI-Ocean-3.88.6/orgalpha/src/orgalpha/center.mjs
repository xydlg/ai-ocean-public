import {validReportId} from '../observation/api-daily.mjs';
import {createOrderResolver} from './order-analysis.mjs';
import {createAdClosure} from './ad-closure.mjs';
import {nativeAdSamples} from './center-ad-samples.mjs';
import {createAdWindow, matchesWindowAccount} from './ad-window.mjs';
import {orderSettings} from './order-settings.mjs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {OceanAccessError, OceanAwemeChangeError, OceanDeadlineError, OceanGrantUnavailableError, oceanPaths} from './ocean-data.mjs';
import {OceanRateLimitError, OceanRequestTimeout} from './ocean-throttle.mjs';
import {directoryValidityMs as directoryMs} from './project-reads.mjs';
import {isTransientOceanRead, OceanApiError, verifyGrantReplacement} from './ocean-transport.mjs';
import {isAccountId, maxCollectionAccounts} from './server-config.mjs';
import {createCenterStore, detailPaths, flags, freshMs} from './center-store.mjs';
import {awemeRows, budgetCoverage, costRows, detailLimit, detailRows, directoryRows, missingMarketingLink, onlyMaterialsMissing, recent, recordDetail,
  reportIdentities, selectedDetail} from './center-reports.mjs';
import {collecting, createCenterSelection, selectedOrders, selectedProbes} from './center-selection.mjs';
import {awemeVerificationMs} from './selection.mjs';
import {roomBatches, roomCapacity} from './directory-coverage.mjs';
import {createPendingClosure} from './settlement.mjs';
import {createOrderBinding, createOrderSampling, createSnapshotGroups, dueOrders, hasAwemes, roomQuery, roomReport, saveOrders,
  visibleRooms} from './center-rooms.mjs';

const concurrency = 4;
const detailConcurrency = 2;
const costBatchSize = 50;
const roundMs = 1_000;
const detailBudgetMs = 24_000;
const materialRecheckMs = 30_000, materialReserveMs = 8_000;
const readSampleLimit = 32;
const managedDetailMs = 120_000, managedPriorityMs = 80_000;
const maxDetailAdvances = 2;
const awemeCacheMs = 5 * 60_000;
const awemeRefreshMs = 20 * 60_000;
const manualAwemeBatch = 4, manualAwemeConcurrency = 2;
const zeroDetailGapMs = 5_000;
const liveMs = 20_000, costMs = 30_000, watchedMs = 30_000, idleMs = 180_000, sharedMs = 240_000;
const selectedIdleMs = 60_000, alignedMs = 96_000;
const handlesPerRoomRequest = 10;
const activeDetailMs = 60_000, quietDetailMs = 240_000;
const maxRelatedAccounts = 32, smallGroup = 4;
const kinds = ['rooms', 'awemes', 'detail'];
const rank = {requested: 0, spending: 1, watched: 2, live: 3, zeroLive: 4, secondary: 5, related: 6, named: 7, rare: 8, idle: 9};
const refreshMask = flags.cost | flags.rooms | flags.detail;
const requestMask = kind => kind === 'detail' ? flags.detail | flags.watch | flags.verifiedDetail : flags[kind];
const partialLimit = result => result?.taskLimit ?? result?.materialLimit;
const forbidden = () => Object.assign(new Error('广告户超出当前设备的企业甲授权范围'), {statusCode: 403, status: 403});
const denied = error => [401, 403].includes(error?.statusCode ?? error?.status);
const rateCodes = new Set([429, 40100, 40110, 40130]);
const rateLimited = error => [error?.statusCode, error?.status, error?.code].some(code => rateCodes.has(Number(code)));
const waiting = (source, at) => source?.checkedAt <= at && source.retryAt > at;
const valid = (source, at, day) => source.day === day && !source.failures && recent(source.at, at, freshMs);
const coreAt = ({settingsAt, at}) => settingsAt === undefined ? at :
  Number.isSafeInteger(settingsAt) && settingsAt > 0 && settingsAt <= at ? settingsAt : null;
const recordedDetail = (detail, at, day) => detail.day === day && !detail.failures && Number.isSafeInteger(detail.at) &&
  detail.at >= 0 && detail.at <= at && detail.partial === false && detail.truncated === false;
const completeDetail = (detail, at, day) => recordedDetail(detail, at, day) && recent(coreAt(detail), at, freshMs) &&
  (detail.materialsAt === undefined || recent(detail.materialsAt, at, freshMs));
const detailExpiry = detail => Math.min(coreAt(detail), detail.materialsAt ?? detail.at) + freshMs;
const readPaths = {
  cost: new Set([oceanPaths.costs]),
  awemes: new Set([oceanPaths.awemes]),
  rooms: new Set([oceanPaths.rooms]),
  detail: new Set(detailPaths.filter(path => path !== oceanPaths.report)),
};
const requiredDetailPaths = [oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.report];

function limitScope(error, kind, size) {
  if (!(error instanceof OceanRateLimitError)) return null;
  const {code, cooldownPath, cooldownScope} = error;
  const account = cooldownScope === 'readAccount' || cooldownScope === 'reportAccount';
  if (account && (size !== 1 || kind === 'cost')) return null;
  if (error.kind === 'business') {
    if (account ? code !== 40130 : code !== 40100 && code !== 40110) return null;
  } else if (error.kind !== 'cooldown' || code !== 429) return null;
  if (cooldownScope === 'report' || cooldownScope === 'reportAccount') {
    return kind === 'detail' && (cooldownPath === undefined || cooldownPath === oceanPaths.report) ? cooldownScope : null;
  }
  if (cooldownScope !== 'readPath' && cooldownScope !== 'readAccount') return null;
  return readPaths[kind].has(cooldownPath) ? cooldownScope : null;
}

function deviceScope(deviceId, allowedIds) {
  if (typeof deviceId !== 'string' || !deviceId.length || deviceId.length > 128 ||
      !Array.isArray(allowedIds) || !Array.from(allowedIds).every(isAccountId)) throw forbidden();
  return {device: createHash('sha256').update(deviceId).digest('hex'), allowed: new Set(allowedIds)};
}

export function readFailure(prior, at, error) {
  const failures = Math.min(7, (prior.failures ?? 0) + 1);
  const retry = error?.retryAfterMs;
  const timeout = error instanceof OceanDeadlineError && !error.cancelled || error instanceof OceanRequestTimeout;
  const base = rateLimited(error) ? 30_000 : timeout ? 20_000 : 5_000;
  const delay = Math.max(Math.min(base * 2 ** (failures - 1), freshMs),
    Number.isSafeInteger(retry) && retry <= Number.MAX_SAFE_INTEGER - at ? retry : 0);
  const next = {...prior, checkedAt: at, failures, retryAt: at + delay};
  if (prior.day && (rateLimited(error) || isTransientOceanRead(error) ||
      error instanceof OceanApiError && error.kind === 'business' && [50000, 51010].includes(error.code))) next.transient = true;
  else delete next.transient;
  return next;
}

function nextThrottle(prior, at, error) {
  const last = recent(prior?.retryAt, at, freshMs) ? prior : {};
  const next = readFailure(last, at, error);
  if (waiting(prior, at)) {
    next.failures = prior.failures;
    next.retryAt = Math.max(prior.retryAt, next.retryAt);
  }
  return next;
}

function nextPathThrottle(prior, at, error) {
  if (!waiting(prior, at)) return nextThrottle(prior, at, error);
  const delay = error.retryAfterMs;
  if (!Number.isSafeInteger(delay) || delay > Number.MAX_SAFE_INTEGER - at || at + delay <= prior.retryAt) return prior;
  return {...prior, retryAt: at + delay};
}

function detailFailure(prior, at, error, path, shared) {
  const otherFailures = prior.otherFailures ?? (prior.limited || prior.reportLimited ? 0 : prior.failures ?? 0);
  const next = {...prior, otherFailures};
  delete next.transient;
  if (shared) Object.assign(next, {checkedAt: at, failures: 1, retryAt: shared.retryAt});
  else if (path) {
    const limit = nextPathThrottle(prior.accountFailures?.[path], at, error);
    Object.assign(next, limit);
    next.accountFailures = {...prior.accountFailures, [path]: limit};
  } else {
    Object.assign(next, readFailure({day: prior.day, failures: otherFailures}, at, error));
    next.otherFailures = next.failures;
  }
  next.retryAt = Math.max(prior.retryAt ?? 0, next.retryAt);
  return next;
}

function limited(source, at) {
  return (source.limited ?? source.reportLimited) && waiting(source, at);
}

function onlyStandardLimited(aggregate, paths, at) {
  const standard = paths.get(oceanPaths.standard);
  if (!waiting(standard, at) || standard.retryAt !== aggregate?.retryAt) return false;
  return !detailPaths.some(path => path !== oceanPaths.standard && waiting(paths.get(path), at));
}

function roomRetryAt(accountId, data, at, limits, cachedAwemes) {
  if (!limits.rooms && !limits.awemes && !data.rooms.limited && !data.awemes.limited) return 0;
  const rooms = data.rooms.limited ? data.rooms.retryAt : 0;
  const awemes = data.awemes.limited ? data.awemes.retryAt : 0;
  const auth = limits.awemes?.retryAt > at && !recent(cachedAwemes.get(accountId), at, awemeCacheMs);
  return Math.max(limits.rooms?.retryAt ?? 0, rooms ?? 0, awemes ?? 0, auth ? limits.awemes.retryAt : 0);
}

export function retainLimit(source, at) {
  if (!limited(source, at)) return {};
  const {checkedAt, retryAt, failures, accountFailures, otherFailures} = source;
  return {checkedAt, retryAt, failures, limited: true, accountFailures, otherFailures};
}

function activity(data, at, day) {
  const spent = valid(data.cost, at, day) && data.cost.value > 0;
  if (spent && recent(data.cost.changedAt, at, freshMs)) return rank.spending;
  if (valid(data.rooms, at, day) && data.rooms.rows.some(room => room.status !== 'END')) return rank.live;
  return spent ? rank.secondary : rank.idle;
}

function materialRoom(data, at, day, previous) {
  const {detail, cost, rooms} = data;
  const current = source => source.day === day && !source.failures && recent(source.at, at, managedDetailMs);
  if (detail.partial !== true || detail.truncated !== false || detail.checkedAt !== detail.at ||
      !current(detail) || detail.limited || detail.reportLimited || waiting(detail, at) ||
      !hasAwemes(data, at) || !current(rooms)) return;
  const spent = current(cost) && Number.isSafeInteger(cost.value) && cost.value > 0;
  return rooms.rows.find(room => room.status === 'LIVING' && room.endedAt === null &&
    room.startedAt > 0 && room.startedAt <= detail.at && recent(room.observedAt, at, managedDetailMs) &&
    data.awemes.rows.some(row => row.awemeId === room.awemeId) &&
    (spent || Number.isSafeInteger(room.reportedSpendFen) && room.reportedSpendFen > 0 &&
      !room.reportRegressed && room.reportPeakFen == null) &&
    (!previous || room.roomId === previous.roomId && room.awemeId === previous.awemeId &&
      room.anchorId === previous.anchorId && room.startedAt === previous.startedAt && room.observedAt >= previous.observedAt));
}

function hasSpend(data, at, day) {
  return spentToday(data.cost, day, at) || data.detail.day === day && data.detail.hadPositiveSpend ||
    data.rooms.rows.some(room => room.reportedSpendFen > 0 || room.hadPositiveSpend);
}

function spendStarted(data, at, day) {
  return data.detail.spendStarted || data.detail.noSpend && hasSpend(data, at, day);
}

function priority({pending, watched, data, accountId}, at, day, shared) {
  if (pending) return rank.requested;
  const level = activity(data, at, day);
  if (watched) return Math.min(level, rank.watched);
  if (data.rooms.day !== day && !data.rooms.failures && recent(data.rooms.at, at, freshMs) &&
      data.rooms.rows.some(room => room.status !== 'END')) return Math.min(level, rank.live);
  if (level !== rank.live || hasSpend(data, at, day)) return level;
  if (data.rooms.rows.every(room => room.status === 'END' || room.reportedSpendFen === 0)) return rank.zeroLive;
  for (const room of data.rooms.rows) {
    if (room.status === 'END') continue;
    const group = shared.get(room.roomId);
    if (!group || group.count <= concurrency || group.primary === accountId) return level;
  }
  return rank.secondary;
}

function selectedPriority(row, at, day, shared) {
  if (!row.requestedAwemes.size) return rank.idle;
  if (row.pending & flags.rooms) return rank.requested;
  if (!collecting(row, at, day)) return rank.secondary;
  const level = priority(row, at, day, shared);
  return row.managed ? Math.min(level, rank.watched) : level;
}

function priorityIds(managed, monitored) {
  return monitored ? new Set([...(managed ?? []), ...monitored]) : managed;
}

function protectedAccounts(accounts, managed) {
  if (!managed?.size) return managed;
  const rooms = new Set();
  for (const {accountId, liveAwemes, data} of accounts) {
    if (!managed.has(accountId)) continue;
    for (const room of data.rooms.rows) {
      if (room.status === 'LIVING' && liveAwemes.has(room.awemeId)) rooms.add(room.roomId);
    }
  }
  const ids = new Set(managed);
  for (const {accountId, data} of accounts) {
    if (data.awemes.rows.length > 1 &&
        data.rooms.rows.some(room => room.status === 'LIVING' && rooms.has(room.roomId))) ids.add(accountId);
  }
  return ids;
}

function detailIdentity({accountId, data, liveAwemes, selectedAwemes, selectionStamp}, version) {
  const live = data.rooms.rows.filter(room => room.status === 'LIVING' && (!liveAwemes || liveAwemes.has(room.awemeId)))
    .map(room => [room.awemeId, room.roomId, room.anchorId, room.startedAt])
    .sort((a, b) => a[1].localeCompare(b[1]));
  const awemeIds = data.awemes.rows.map(row => row.awemeId).sort();
  const scope = JSON.stringify([accountId, version, selectionStamp, awemeIds, selectedAwemes && [...selectedAwemes].sort(), live]);
  return {scope, awemeIds};
}

// 按八分钟核算，20 秒改为 32 或 48 秒，每批分别少 9 或 14 次。保留一轮余量。
function shareRoomReads(active, groups, free) {
  const byHandle = new Map();
  for (const item of active) {
    const {row} = item;
    if (row.watched || row.data.rooms.failedManualAwemeIds?.length ||
        row.data.rooms.failures || row.data.rooms.limited || row.data.rooms.rows.some(r => r.status === 'PREPARING')) continue;
    for (const id of row.liveAwemes) {
      const group = groups.get(id);
      if (!group || group.liveAt == null || group.rechecking || group.closed || row.data.rooms.at < group.liveAt) continue;
      if (!byHandle.has(id)) byHandle.set(id, []);
      byHandle.get(id).push(item);
    }
  }
  // 同户跨场会合并读取多个抖音号，整个关联组只按实际户数和批次数结算一次。
  const visited = new Set();
  let saved = 0;
  for (const first of active) {
    if (visited.has(first)) continue;
    const members = new Set([first]), handles = new Set();
    let batches = 0, needed = 0, complete = true;
    for (const item of members) {
      visited.add(item);
      const {row, extra} = item;
      batches += Math.ceil(row.selectedAwemes.size / handlesPerRoomRequest);
      needed += extra;
      for (const id of row.liveAwemes) {
        if (handles.has(id)) continue;
        handles.add(id);
        const linked = byHandle.get(id);
        if (!linked || linked.length !== groups.get(id)?.size) complete = false;
        for (const member of linked ?? []) members.add(member);
      }
    }
    if (!complete || members.size < 2 || needed <= 0) continue;
    const remaining = needed - Math.max(0, free);
    if (remaining <= 0) {
      free -= needed;
      continue;
    }
    const credit = remaining <= 8 * batches ? 8 : 13;
    if (remaining > credit * batches) continue;
    for (const {row} of members) row.roomInterval = credit === 8 ? 32_000 : 48_000;
    saved += credit * batches;
    free += credit * batches - needed;
  }
  return saved;
}

// 三份日报由每分钟一次改为每 96 秒一次。按实际页数核算清单与任务的额外读取。
function alignLive(accounts, groups, at, day) {
  const idle = [], active = [];
  for (const row of accounts) {
    row.aligned = false;
    row.roomInterval = liveMs;
    const {data: {detail, rooms}, selectedAwemes, liveAwemes} = row;
    if (row.removed || row.managed || row.pending || row.rechecking?.size || !selectedAwemes?.size) continue;
    if (!liveAwemes?.size) {
      if (row.watched || !valid(rooms, at, day) || rooms.failedManualAwemeIds?.length ||
          ![...selectedAwemes].every(id => {
            const g = groups.get(id);
            return g?.size === 1 && g.covered === 1 && !g.closed && !g.rechecking && g.liveAt == null &&
              !recent(g.endedAt, at, selectedIdleMs);
          })) continue;
      idle.push(row);
      continue;
    }
    const {pages, promotions} = detail.settingReads ?? {};
    if (!Number.isSafeInteger(pages) || pages < 3 || !valid(detail, at, day) ||
        detail.truncated || detail.partialLimited || detail.standardDeferred) continue;
    const owner = detail.partial && detail.issues?.length === 1 && detail.issues[0] === 'marketingOwner';
    if (detail.partial && !owner) continue;
    // 归属冲突时推广清单原本逐轮重读，不能把它当作四分钟缓存。
    const repeated = owner && Number.isSafeInteger(promotions) && promotions > 0 && promotions <= pages - 2 ? promotions : 0;
    const quiet = !!detail.noSpend;
    const extra = 3 * (pages + (quiet ? 3 : -3)) - (quiet ? 0 : 6 * repeated);
    active.push({row, quiet, extra});
  }
  active.sort((a, b) => a.quiet - b.quiet || a.extra - b.extra || a.row.accountId.localeCompare(b.row.accountId));
  const total = active.reduce((sum, item) => sum + item.extra, 0);
  const credits = total > 3 * idle.length ? shareRoomReads(active, groups, 3 * idle.length) : 0;
  let used = -credits;
  for (const {row, extra} of active) {
    if (used + extra > 3 * idle.length) continue;
    used += extra;
    row.aligned = true;
  }
  return new Set(idle.slice(0, Math.max(0, Math.ceil(used / 3))));
}

function detailPolicy(account, version, at, day) {
  const {data, pending, managed} = account, {detail} = data;
  const force = !!(pending & requestMask('detail')) || detail.day !== day || !!spendStarted(data, at, day);
  const alignSettings = !force && !managed && !!account.aligned;
  return {...detailIdentity(account, version), measureReads: true, force,
    forceSettings: !force && !!managed, alignSettings,
    ...(alignSettings && {materialsAfter: at + alignedMs - freshMs}),
    at, manualAwemeIds: account.manualAwemeIds};
}

function observedHandles(rooms, at, day) {
  if (rooms.day !== day || !(rooms.at <= at)) return new Set();
  const handles = new Set(rooms.observedHandles);
  for (const room of rooms.rows) {
    if (room.status !== 'END' || room.orders || room.reportedSpendFen > 0 || room.hadPositiveSpend) {
      handles.add(room.awemeId);
    }
  }
  return handles;
}

function discoveryOrder(accounts, names, at, day) {
  const counts = new Map(), observed = new Set(), openings = new Map();
  // 过期记录只提供排队线索，查询场次仍须通过本户的授权时效检查。
  for (const {data} of accounts) {
    const spent = spentToday(data.cost, day, at);
    for (const {awemeId} of data.awemes.rows) {
      counts.set(awemeId, (counts.get(awemeId) ?? 0) + 1);
      if (spent) observed.add(awemeId);
    }
    for (const handle of observedHandles(data.rooms, at, day)) observed.add(handle);
    if (data.rooms.day !== day) continue;
    for (const {awemeId, startedAt, status} of data.rooms.rows) {
      if (status === 'END' || !startedAt || startedAt > at) continue;
      openings.set(awemeId, Math.max(openings.get(awemeId) ?? 0, startedAt));
    }
  }
  return data => {
    let level = spentToday(data.cost, day, at) ? rank.secondary : rank.idle;
    let opening = 0;
    for (const {awemeId} of data.awemes.rows) {
      const count = counts.get(awemeId);
      if (count > maxRelatedAccounts) continue;
      opening = Math.max(opening, openings.get(awemeId) ?? 0);
      if (observed.has(awemeId)) level = Math.min(level, rank.related);
      else if (names && Object.hasOwn(names, awemeId)) level = Math.min(level, rank.named);
      else if (count <= smallGroup) level = Math.min(level, rank.rare);
    }
    return {level, opening};
  };
}

function spentToday(cost, day, at) {
  return cost.day === day && cost.at <= at && (cost.lastValue > 0 ||
    Number.isSafeInteger(cost.changedAt) && cost.changedAt <= at);
}

function due(account, kind, at, day, level, covered, standardLimited) {
  const {pending, data} = account;
  const source = data[kind];
  if (account.removed || waiting(source, at)) return false;
  if (kind === 'rooms' && (data.awemes.limited || !hasAwemes(data, at) ||
      !(account.selectedAwemes?.size ?? data.awemes.rows.length))) return false;
  if (pending & requestMask(kind)) return true;
  if (kind === 'detail' && level === rank.idle) return false;
  if (source.failures) return true;
  if (kind === 'awemes') return account.refreshAwemes || source.limited || !recent(source.at, at, awemeRefreshMs);
  if (kind === 'cost') return source.day !== day || !recent(source.at, at, costMs);
  if (kind === 'detail' && account.selectedAwemes) {
    const quiet = !account.managed && (level >= rank.zeroLive || source.noSpend);
    const settings = coreAt(source);
    const aligned = !account.managed && account.aligned;
    const metricsMs = aligned ? alignedMs : quiet ? quietDetailMs : activeDetailMs;
    const settingsMs = account.managed ? activeDetailMs : aligned ? alignedMs : quietDetailMs;
    if (source.day !== day || spendStarted(data, at, day) || source.partialLimited || source.standardDeferred && !standardLimited ||
        !recent(source.at, at, metricsMs) || settings != null && !recent(settings, at, settingsMs)) return true;
    // 转回低频轮询时，下一次指标和设置都可能晚于素材有效期。
    return !account.managed && recordedDetail(source, at, day) && source.materialsAt != null &&
      at - source.materialsAt >= quietDetailMs &&
      Math.min(source.at + metricsMs, (settings ?? source.at) + settingsMs) >= source.materialsAt + freshMs;
  }
  if (kind === 'rooms' && account.discovery.opening > source.at) return true;
  if (kind === 'rooms' && data.rooms.day === day && data.rooms.rows.length && level > rank.live) {
    return !recent(source.at, at, level === rank.zeroLive ? watchedMs : 40_000);
  }
  let interval = covered ? sharedMs : idleMs;
  if (level <= rank.live) interval = liveMs;
  if (level === rank.zeroLive && kind === 'rooms') interval = watchedMs;
  if (level === rank.watched && activity(data, at, day) > rank.live) interval = watchedMs;
  return source.day !== day || !recent(source.at, at, interval);
}

function sharedRooms(accounts, at, day) {
  const shared = new Map();
  for (const {accountId, data} of accounts) {
    if (!hasAwemes(data, at) || !valid(data.rooms, at, day)) continue;
    for (const {roomId, status, observedAt} of data.rooms.rows) {
      if (status === 'END' || !recent(observedAt, at, freshMs)) continue;
      const group = shared.get(roomId) ?? {primary: accountId, at: observedAt, count: 0};
      group.count++;
      if (observedAt > group.at) Object.assign(group, {primary: accountId, at: observedAt});
      shared.set(roomId, group);
    }
  }
  return shared;
}

function coverage(accounts, at, day) {
  const seen = new Set();
  for (const {data, removed, busy} of accounts) {
    if (removed || !hasAwemes(data, at)) continue;
    if (!(busy & flags.rooms) && (!valid(data.rooms, at, day) || !recent(data.rooms.at, at, idleMs))) continue;
    for (const row of data.awemes.rows) seen.add(row.awemeId);
  }
  return seen;
}

function idleUntilRenewal({pending, watched, data, discovery}, at, day, renewAt) {
  const {cost, awemes, rooms, detail} = data;
  return !pending && !watched && !detail.failures &&
    valid(cost, at, day) && (cost.value === 0 || cost.noRecord) &&
    hasAwemes(data, at) && !awemes.limited && recent(awemes.at, renewAt, awemeRefreshMs) &&
    valid(rooms, at, day) && !rooms.rows.length && discovery.opening <= rooms.at && recent(rooms.at, renewAt, idleMs);
}

function readP90(samples, at, day) {
  const durations = samples.filter(sample => sample.day === day && recent(sample.at, at, freshMs))
    .map(sample => sample.duration).sort((a, b) => a - b);
  return durations.length >= 4 ? durations[Math.ceil(durations.length * 0.9) - 1] : null;
}

export function collectionTiming(samples, at, day, renewAt, verificationMs, paths, previousDetailAt) {
  const detail = readP90(samples.detail, at, day);
  const reserveMs = detail === null ? 0 : Math.min(8_000, Math.max(3_000, detail + 250));
  const report = paths?.[oceanPaths.report];
  const detailMs = Math.min(detailBudgetMs, (detail ?? 5_000) + roundMs);
  const readyAt = at + Math.max(...detailPaths.map(path => paths?.[path]?.nextStartMs ?? 0));
  if (!report) return {renewAt, verificationMs, reserveMs, detailMs, readyAt, detailSlots: detailConcurrency, canStart: () => true};

  // 一户冷采需三份核心报表和两份素材。两户共用路径间隔，单户间隔只约束本户。
  const budget = detailBudgetMs - 2 * roundMs;
  const calls = 5;
  const detailSlots = (calls * detailConcurrency - 1) * report.intervalMs > budget ? 1 : detailConcurrency;
  const paced = Math.max((calls * detailSlots - 1) * report.intervalMs, (calls - 1) * report.baseAccountIntervalMs);
  const ready = {detail: at + Math.max(0, report.nextStartMs + Math.min(paced, budget) - budget)};
  const reserve = {detail: Math.min(detailBudgetMs, Math.max(3_000, detailMs, paced + roundMs))};
  const standard = paths[oceanPaths.standard];
  const spacing = standard?.baseIntervalMs > 0 ? Math.max(1200, standard.intervalMs) : 0;
  if (spacing && previousDetailAt <= at) ready.detail = Math.max(ready.detail, previousDetailAt + spacing);
  if (spacing && standard.nextStartMs > 0) {
    ready.detail = Math.max(ready.detail, at + standard.nextStartMs + spacing - standard.intervalMs);
  }
  const slow = new Set();
  for (const kind of ['cost', 'awemes', 'rooms']) {
    const path = paths[kind === 'cost' ? oceanPaths.costs : oceanPaths[kind]];
    ready[kind] = at + Math.max(0, path.nextStartMs - roundMs);
    if (path.intervalMs > roundMs) slow.add(kind);
    reserve[kind] = Math.min(12_000, Math.max(roundMs, (readP90(samples[kind], at, day) ?? 1_500) + 500));
  }
  const canStart = (kind, time, busy) => time >= ready[kind] &&
    (kind === 'detail' ? Math.max(time, at + report.nextStartMs) : time) + reserve[kind] <= renewAt &&
    !(busy && slow.has(kind));
  return {renewAt, verificationMs, detailSlots, reserveMs: reserve.detail, detailMs, readyAt, canStart,
    started(kind, time) {
      if (kind === 'detail' && spacing && Number.isSafeInteger(time)) ready.detail = Math.max(ready.detail, time + spacing);
      if (slow.has(kind)) ready[kind] = Infinity;
    }};
}

function detailProtection(at, timing, size) {
  const {renewAt, reserveMs, verificationMs, detailSlots} = timing;
  // 除在途明细外，为托管户之间的普通名额、目录复核及其前的停发窗口留出时间。
  const slots = size + Math.floor(size / maxDetailAdvances);
  const waves = 1 + Math.ceil(slots / detailSlots);
  const finish = at + Math.max(liveMs, waves * reserveMs + roundMs);
  return finish + (finish + reserveMs >= renewAt ? verificationMs + reserveMs : 0);
}

function waitingDetailDeadline(costs, at, day, timing, managedAccounts) {
  let deadline = Infinity;
  for (const row of costs) {
    if (!(row.busy & flags.cost) || row.started & (flags.detail | flags.awemes) || row.rank > rank.live || row.removed) continue;
    const {detail} = row.data;
    if (!recordedDetail(detail, at, day) || waiting(detail, at) || !hasAwemes(row.data, at) ||
        !valid(row.data.cost, at, day) || row.rank === rank.live && row.data.rooms.day !== day) continue;
    deadline = Math.min(deadline, detail.at + freshMs);
  }
  if (deadline > at + directoryMs) return Infinity;
  const size = managedAccounts(at).size;
  return size ? Math.max(deadline, detailProtection(at, timing, size)) : Infinity;
}

function selectDetail(original, candidates, managedAccounts, at, day, timing) {
  if (!candidates || !recordedDetail(original.data.detail, at, day)) return original;
  const managed = managedAccounts(at);
  if (!managed.size) return original;
  const protectedUntil = detailProtection(at, timing, managed.size);
  const deadline = original.data.detail.at + freshMs;
  let selected;
  for (const account of candidates) {
    const {detail, rooms} = account.data;
    if (selected && coreAt(detail) >= coreAt(selected.data.detail)) continue;
    const expiresAt = coreAt(detail) + managedDetailMs;
    if (expiresAt >= deadline && expiresAt > protectedUntil) continue;
    if (!managed.has(account.accountId) || !completeDetail(detail, at, day) ||
        !valid(rooms, at, day) || !rooms.rows.some(room => room.status === 'LIVING' && room.endedAt === null &&
          isAccountId(room.anchorId) && room.startedAt > 0 && room.startedAt <= coreAt(detail) &&
          recent(room.observedAt, at, managedDetailMs))) continue;
    selected = account;
  }
  return selected ?? original;
}

function evidenceDeadline({managed, data: {detail, rooms, cost}}, at, day) {
  if (!completeDetail(detail, at, day)) return managed ? 0 : Infinity;
  const expires = detailExpiry(detail);
  if (!managed) return expires;
  if (!valid(rooms, at, day) || !valid(cost, at, day)) return 0;
  return Math.min(expires, Math.min(coreAt(detail), detail.at, rooms.at, cost.at) + managedDetailMs);
}

function liveSpend({data, liveAwemes}, at, day) {
  const {rooms, detail} = data;
  if (valid(rooms, at, day) && rooms.rows.some(room => room.status === 'LIVING' && room.endedAt === null &&
      room.observedAt === rooms.at && liveAwemes.has(room.awemeId) && room.reportedSpendFen > 0 &&
      !room.reportRegressed && room.reportPeakFen == null)) return true;
  return recordedDetail(detail, at, day) && recent(detail.at, at, freshMs) &&
    detail.editionDailySpend?.some(item => liveAwemes.has(item.awemeId) && (item.standard > 0 || item.marketing > 0));
}

function detailOrder(task, leases, at, day, finish) {
  const [row] = task.batch;
  const expires = evidenceDeadline(row, at, day);
  const urgent = expires > at && expires <= finish && (row.managed || task.kind === 'detail');
  const activated = task.kind === 'detail' && spendStarted(row.data, at, day);
  const spent = row.managed && leases?.has(row.accountId) && (activated || liveSpend(row, at, day));
  const priority = spent && activated ? 0 : spent ? 1 : row.managed ? 2 : 3;
  return {urgent, activated, priority, expires};
}

function precedes(order, first) {
  if (order.urgent !== first.urgent) return order.urgent;
  if (order.urgent && order.expires !== first.expires) return order.expires < first.expires;
  return order.priority < first.priority || order.priority === first.priority && order.expires < first.expires;
}

function selectManaged(original, candidates, at, day, timing, queued, jobs, leases) {
  if (!candidates || jobs.detailAdvances >= maxDetailAdvances) {
    jobs.detailAdvances = 0;
    jobs.managedSkipped = false;
    return original;
  }
  const {renewAt, verificationMs, detailSlots, reserveMs, detailMs, readyAt} = timing;
  const start = Math.max(at, readyAt);
  const duration = Math.max(detailMs, reserveMs);
  const waves = Math.max(1, Math.ceil(queued / detailSlots));
  const before = Math.max(0, Math.floor((renewAt - start) / duration));
  const gap = waves <= before ? 0 : Math.max(0, renewAt + verificationMs - (start + before * duration));
  const finish = start + waves * duration + gap;
  const horizon = Math.max(finish, at + managedDetailMs - managedPriorityMs);
  const protectedFirst = original.batch[0].managed;
  let best = original, first = detailOrder(original, leases, at, day, finish), skipped = false;
  for (const task of candidates) {
    if (task === original) continue;
    const order = detailOrder(task, leases, at, day, finish);
    if (!task.batch[0].managed && (!order.urgent || original.kind !== 'detail' || original.base === rank.requested)) continue;
    if (!order.activated && order.expires > horizon &&
        !(protectedFirst && task.kind === original.kind && task.base === original.base)) continue;
    if (!precedes(order, first)) continue;
    if (!order.urgent && !jobs.managedSkipped && !protectedFirst && original.base === rank.requested && task.base !== rank.requested) {
      skipped = true;
      continue;
    }
    best = task;
    first = order;
  }
  jobs.managedSkipped = skipped && best === original;
  jobs.detailAdvances = best === original ? 0 : jobs.detailAdvances + 1;
  return best;
}

export function schedule(accounts, busy, at, day, names, timing, limits, detailLimits, cachedAwemes, managedAccounts, selected,
  monitoredAccounts) {
  const {renewAt, reserveMs, detailSlots, canStart} = timing;
  const quietReserve = selected && reserveMs ? reserveMs : detailBudgetMs;
  const large = accounts.length > costBatchSize;
  const activeLimit = large ? 2 * concurrency : concurrency;
  const capacity = {
    awemes: activeLimit, rooms: activeLimit, detail: activeLimit, manualAwemes: manualAwemeBatch,
    idleRooms: Math.max(4, Math.min(16, Math.ceil(accounts.length / 160))),
    idleAwemes: Math.max(8, Math.min(32, Math.ceil(accounts.length / 70))),
  };
  const shared = sharedRooms(accounts, at, day);
  const discover = selected ? () => ({level: rank.idle, opening: 0}) : discoveryOrder(accounts, names, at, day);
  const levelFor = selected ? selectedPriority : priority;
  const priorityAccounts = monitoredAccounts ?
    time => priorityIds(managedAccounts?.(time), monitoredAccounts(time)) : managedAccounts;
  function currentProtection(time) {
    const leases = managedAccounts?.(time);
    return {leases, ids: protectedAccounts(accounts, priorityIds(leases, monitoredAccounts?.(time)))};
  }
  const managed = selected && currentProtection(at);
  const quota = {awemes: 0, rooms: 0, detail: 0, idleAwemes: 0, idleRooms: 0, quietDetails: 0, manualAwemes: 0};
  for (const account of accounts) {
    if (managed) account.managed = !!managed.ids?.has(account.accountId);
    account.busy = busy.get(account.accountId) ?? 0;
    account.started = account.busy;
    account.rank = levelFor(account, at, day, shared);
    account.discovery = discover(account.data);
  }
  const costs = selected ? [] : accounts.filter(row => !(row.busy & flags.cost) && due(row, 'cost', at, day, row.rank, false))
    .sort((a, b) => a.rank - b.rank || (a.data.cost.checkedAt ?? -1) - (b.data.cost.checkedAt ?? -1));
  let offset = 0, recovering = null, retriedRoom = false, candidates;
  let filteredAt, idleCoverage;
  let zeroDetailBusy = !selected && accounts.some(row => row.rank === rank.zeroLive &&
    (row.busy & flags.detail || recent(row.data.detail.checkedAt, at, zeroDetailGapMs)));

  const canInterleave = large && costs.length > 0 &&
    costs.every(row => !row.pending && valid(row.data.cost, at, day)) &&
    accounts.every(row => row.rank > rank.live || hasAwemes(row.data, at));
  function takeCost() {
    const batch = costs.slice(offset, offset + costBatchSize);
    offset += costBatchSize;
    return {kind: 'cost', batch};
  }

  function next(time, jobs, orderAccounts) {
    const costBlocked = waiting(limits.cost, time) || !canStart('cost', time, jobs.cost);
    const standardLimited = selected && onlyStandardLimited(limits.detail, detailLimits, time);
    const probe = selected && selectedProbes(accounts, time, day, selectedIdleMs, liveMs,
      groups => alignLive(accounts, groups, time, day));
    const renewAwemes = row => !recent(row.data.awemes.at, time, awemeRefreshMs);
    const canReport = row => !(row.pending & flags.rooms) && !renewAwemes(row) && collecting(row, time, day) &&
      recent(row.data.rooms.at, time, row.roomInterval) && !probe(row);
    let reporting;
    if (selected && !costBlocked) {
      const batch = accounts.filter(row => !row.busy && !(row.started & flags.cost) && canReport(row) &&
        due(row, 'cost', time, day, row.rank, false))
        .sort((a, b) => a.rank - b.rank || (a.data.cost.checkedAt ?? -1) - (b.data.cost.checkedAt ?? -1));
      if (batch.length) {
        reporting = {kind: 'cost', batch: batch.slice(0, costBatchSize)};
        if (batch.length >= costBatchSize || batch.some(row => !(row.started & flags.rooms))) {
          return reporting;
        }
      }
    }
    const moreCosts = !costBlocked && offset < costs.length;
    if (moreCosts && (!canInterleave || jobs.cost < concurrency - detailSlots || jobs.detail >= detailSlots)) return takeCost();
    const waitingForCosts = large && !costBlocked && jobs.cost > 0 && costs.some(row => row.busy & flags.cost);
    if (idleCoverage && time < filteredAt) {
      candidates = accounts;
      idleCoverage = undefined;
    }
    if (!selected && large && !moreCosts && !waitingForCosts && !candidates) {
      filteredAt = time;
      const settled = offset >= costs.length && !jobs.cost;
      let available = capacity.idleAwemes - quota.idleAwemes;
      candidates = accounts.filter(account => {
        const {data, busy, started, removed, discovery} = account;
        if (busy || started & flags.awemes || removed) return true;
        // 目录复核前都不会到期的空场户仍参与同号覆盖，其他户按在途任务和回执逐次计算。
        if (settled && !(started & (flags.rooms | flags.detail)) && idleUntilRenewal(account, time, day, renewAt)) {
          idleCoverage ??= new Set();
          for (const row of data.awemes.rows) idleCoverage.add(row.awemeId);
          return false;
        }
        if (discovery.level !== rank.idle || data.awemes.checkedAt != null ||
            data.awemes.rows.length || priority(account, time, day, shared) !== rank.idle) return true;
        return available-- > 0;
      });
    }
    const eligible = candidates ?? accounts;
    const availableKinds = kinds.filter(kind => canStart(kind, time, jobs[kind]));
    const oldestDetail = selected && jobs.hotDetails >= concurrency;
    const seen = !selected && !moreCosts && !waitingForCosts && quota.idleRooms < capacity.idleRooms ? coverage(eligible, time, day) : null;
    const reserveRoom = recovering && !recovering.removed && !(recovering.started & flags.rooms) &&
      (recovering.busy & flags.awemes || hasAwemes(recovering.data, time) && recovering.data.awemes.rows.length);
    let choice, detailCandidates, managedCandidates, hasLeases, deferAfter, currentManaged, overdueRoom;
    let queuedDetails = jobs.detail;
    for (const account of eligible) {
      if (account.removed || (selected ? account.busy : account.busy & (flags.awemes | flags.cost))) continue;
      if (account.managed && jobs.detail < detailSlots && availableKinds.includes('detail') && canReport(account) &&
          due(account, 'detail', time, day, account.rank, false, standardLimited)) {
        currentManaged ??= currentProtection(time);
        account.managed = !!currentManaged.ids?.has(account.accountId);
      }
      const base = levelFor(account, time, day, shared);
      if ((moreCosts || waitingForCosts) && base > rank.live) continue;
      const {data} = account;
      for (const kind of availableKinds) {
        if (selected && !account.requestedAwemes.size && (kind !== 'awemes' || !account.refreshAwemes)) continue;
        if (orderAccounts.size && kind !== 'detail' && orderAccounts.has(account.accountId) && !(account.pending & flags.rooms)) continue;
        if (selected && kind === 'rooms' && renewAwemes(account)) continue;
        if (selected && kind === 'detail' && (!canReport(account) || reporting?.batch.includes(account))) continue;
        if (moreCosts && kind !== 'detail') continue;
        if (waiting(limits[kind], time) && !(kind === 'detail' && standardLimited)) continue;
        if (kind === 'awemes' && (limits.awemes?.retryAt > time ||
            data.awemes.limited && data.awemes.retryAt > time)) continue;
        // 授权缓存仅在本进程内有效，场次读取缓存未命中时会再次查询抖音号。
        if (kind === 'rooms' && roomRetryAt(account.accountId, data, time, limits, cachedAwemes) > time) continue;
        if (account.started & flags[kind] || kind === 'detail' && jobs.detail >= detailSlots) continue;
        if (kind === 'awemes' && account.busy) continue;
        if (kind !== 'awemes' && !hasAwemes(data, time)) continue;
        if (kind === 'detail' && base === rank.live && data.rooms.day !== day) continue;
        if (kind === 'detail' && base >= rank.zeroLive && time + quietReserve > renewAt) continue;
        // 复核会中止在途读取。托管期间，已过期的例行明细也等到复核后再读，原读数仍然失效。
        if (kind === 'detail' && !account.pending && time + reserveMs > renewAt &&
            recordedDetail(data.detail, time, day)) {
          if (recent(data.detail.at, renewAt, freshMs)) continue;
          if (priorityAccounts && (hasLeases ??= priorityAccounts(time).size > 0)) continue;
        }
        if (kind === 'detail' && (selected ? base >= rank.zeroLive && quota.quietDetails >= detailConcurrency :
          base === rank.zeroLive && accounts.length > concurrency && zeroDetailBusy)) continue;
        let level = kind === 'detail' ? base : Math.min(base, account.discovery.level);
        if (kind === 'awemes' && data.awemes.failures) level = Math.min(level, rank.secondary);
        const grouped = kind === 'rooms' && data.rooms.day === day && data.rooms.rows.length > 0;
        if (grouped) level = Math.min(level, rank.secondary);
        const idle = large && base === rank.idle && !grouped;
        const manual = kind === 'awemes' && account.refreshAwemes && (!account.required || !renewAwemes(account));
        if (manual && jobs.awemes >= manualAwemeConcurrency) continue;
        const bucket = manual ? 'manualAwemes' : idle && kind !== 'detail' ? (kind === 'rooms' ? 'idleRooms' : 'idleAwemes') : kind;
        const limit = capacity[bucket];
        if (quota[bucket] >= limit) continue;
        if (reserveRoom && bucket === 'idleRooms' && quota[bucket] === limit - 1 && account !== recovering) continue;
        // 其他户的读数只影响轮询顺序，每户仍独立查证自己的全部授权。
        const covered = !grouped && seen !== null && kind === 'rooms' && base === rank.idle &&
          data.awemes.rows.every(row => seen.has(row.awemeId) || idleCoverage?.has(row.awemeId));
        if (selected && kind === 'rooms') {
          if (waiting(data.rooms, time) || !probe(account)) continue;
          level = Math.min(level, rank.zeroLive) + probe.priority(account);
        } else if (!due(account, kind, time, day, base, covered, standardLimited)) continue;
        if (kind === 'detail' && waitingForCosts && canInterleave && priorityAccounts &&
            base > rank.requested && base <= rank.live && recent(data.detail.at, time, managedDetailMs) &&
            recordedDetail(data.detail, time, day)) {
          // 同户日报返回前无法参加明细排序，等待最多持续到本轮结束。
          deferAfter ??= waitingDetailDeadline(costs, time, day, timing, priorityAccounts);
          if (data.detail.at + managedDetailMs > deferAfter) continue;
        }
        if (kind === 'detail') {
          queuedDetails++;
          if (!selected && priorityAccounts && jobs.detailAdvances < maxDetailAdvances &&
              base > rank.requested && base <= rank.live && quota.detail + 1 < limit &&
              recent(coreAt(data.detail), time, managedDetailMs) && time - coreAt(data.detail) >= managedPriorityMs) {
            (detailCandidates ??= []).push(account);
          }
        }
        if (bucket === 'idleRooms' && !retriedRoom && data.rooms.failures === 1 && data.rooms.retryAt <= time) {
          level = Math.min(level, rank.secondary);
        }
        const checked = selected && kind === 'rooms' ? probe.deadline(account) : data[kind].checkedAt ?? -1;
        const oldest = kind === 'detail' && oldestDetail;
        const order = oldest || quota[bucket] === limit - 1 || manual && account.directRefresh ?
          rank.requested : 2 * level + Number(covered);
        // 同接口的后续请求仍在上游排队，优先并行不同路径。场次的公平份额跨轮累计。
        const firstGrant = kind === 'awemes' && base <= rank.live && !hasAwemes(data, time);
        const queued = large && kind !== 'detail' && jobs[kind] > 0 && !firstGrant;
        const fair = large && kind === 'rooms' && jobs.hotRooms >= concurrency && base > rank.live;
        const group = manual && base === rank.idle ? 5 : base === rank.requested || oldest ? 0 : 1 + 2 * Number(queued) + Number(!fair);
        const first = !choice || group < choice.group || group === choice.group &&
          (order < choice.order || order === choice.order && checked < choice.checked);
        const expiring = selected && kind === 'detail' && base > rank.requested && base <= rank.live &&
          detailExpiry(data.detail) <= time + activeDetailMs;
        const protect = selected && (account.managed || expiring) && !manual && quota[bucket] + 1 < limit;
        const lastRoom = selected && kind === 'rooms' && base > rank.live &&
          Math.max(account.selectedAt ?? 0, account.addedAt ?? 0, data.rooms.checkedAt ?? 0);
        const overdue = lastRoom > 0 && time - lastRoom >= managedDetailMs &&
          (!overdueRoom || lastRoom < overdueRoom.at);
        if (!first && !protect && !overdue) continue;
        const task = {kind, bucket, order, group, checked, base, batch: [account]};
        if (overdue) overdueRoom = {task, at: lastRoom};
        if (first) choice = task;
        if (protect) (managedCandidates ??= []).push(task);
      }
    }
    if (reporting && !jobs.rooms && choice?.kind !== 'rooms') return reporting;
    if (!choice) return moreCosts ? takeCost() : undefined;
    if (selected) {
      // 只重排已通过限流、授权、并发和到期检查的任务，保留公平轮次和每类末位名额。
      if (overdueRoom && choice.kind === 'rooms' && choice.bucket === overdueRoom.task.bucket &&
          (choice.base > rank.live || jobs.hotRooms >= concurrency)) choice = overdueRoom.task;
      const fair = oldestDetail && choice.kind === 'detail' || quota[choice.bucket] + 1 === capacity[choice.bucket];
      choice = selectManaged(choice, fair ? null : managedCandidates, time, day, timing, queuedDetails, jobs,
        (currentManaged ?? managed).leases);
    }
    quota[choice.bucket]++;
    if (choice.kind === 'detail') {
      if (selected) jobs.hotDetails = !oldestDetail && choice.base < rank.zeroLive ? jobs.hotDetails + 1 : 0;
      if (choice.base >= rank.zeroLive) {
        if (selected) quota.quietDetails++;
        else if (choice.base === rank.zeroLive) zeroDetailBusy = true;
      }
      const original = choice.batch[0];
      if (!selected) {
        if (choice.base > rank.requested && choice.base <= rank.live) {
          choice.batch[0] = selectDetail(original, detailCandidates, priorityAccounts, time, day, timing);
        }
        jobs.detailAdvances = choice.batch[0] === original ? 0 : jobs.detailAdvances + 1;
      }
    }
    const [row] = choice.batch;
    if (choice.bucket === 'idleRooms' && row.data.rooms.failures === 1) retriedRoom = true;
    if (choice.bucket === 'idleAwemes' && row.data.awemes.failures === 1 && !valid(row.data.rooms, time, day)) {
      recovering ??= row;
    }
    return choice;
  }
  return next;
}

function updateCost(store, account, day, at, value) {
  const {data, accountId} = account;
  const previous = data.cost.day === day ? data.cost.lastValue ?? 0 : 0;
  if (value != null) value = store.point(accountId, '', day, at, value);
  const changedAt = value > previous ? at : data.cost.day === day ? data.cost.changedAt : undefined;
  data.cost = {day, at, checkedAt: at, value: value ?? null, lastValue: value ?? previous, changedAt};
  // 缺行与有行但金额无效都没有可用金额，只有缺行能证明日报无记录。
  if (value === undefined) data.cost.noRecord = true;
}

function budgetEvidence({accountId, data, selectionStamp, selectedAwemes, manualAwemeIds, liveAwemes}) {
  const {awemes, detail} = data;
  const ids = values => values && [...values].sort();
  return createHash('sha256').update(JSON.stringify([accountId, detail.day, detail.at, detail.settingsAt,
    detail.budgetCoverage, awemes.scopeChangedAt, awemes.rows.map(row => row.awemeId).sort(),
    selectionStamp, ids(selectedAwemes), ids(manualAwemeIds), ids(liveAwemes)])).digest('hex');
}

export function updateAccount(store, account, kind, value, at, day, includeMidnight) {
  if (kind === 'cost') return updateCost(store, account, day, at, value);
  const {data, accountId} = account;
  const source = {at, checkedAt: at, day};
  if (kind === 'rooms' || kind === 'awemes') Object.assign(source, retainLimit(data[kind], at));
  if (kind === 'awemes') {
    const rows = awemeRows(value);
    if (value.some(row => row.accountId != null && row.accountId !== accountId ||
        row.company != null && row.company !== 'orgalpha')) throw new Error('抖音号授权归属错误');
    const prior = data.awemes;
    const failedAt = prior.failures || prior.limited ? prior.checkedAt : prior.failedAt;
    if (failedAt != null) {
      if (failedAt >= at) return;
      source.failedAt = failedAt;
    }
    const handles = new Set(rows.map(row => row.awemeId));
    const reassigned = handles.size !== data.awemes.rows.length || data.awemes.rows.some(row => !handles.has(row.awemeId));
    const changed = reassigned || account.selectedAwemes && !hasAwemes(data, at);
    const scopeChangedAt = reassigned && data.awemes.at != null ? at :
      data.awemes.scopeChangedAt ?? data.awemes.editionSince ?? 0;
    if (changed) {
      const {selection, priorReports, orderWindows, rows} = data.rooms;
      if (account.manualAwemeIds) for (const id of account.manualAwemeIds) handles.add(id);
      data.rooms = {...retainLimit(data.rooms, at), selection, rows: rows.filter(room => handles.has(room.awemeId)),
        priorReports: priorReports?.filter(room => handles.has(room.awemeId)),
        orderWindows: orderWindows?.filter(room => handles.has(room.awemeId))};
      data.detail = retainLimit(data.detail, at);
      store.clearDetail(accountId);
    }
    data.awemes = {...source, rows, scopeChangedAt, editionSince: changed ? at : data.awemes.editionSince};
    return;
  }
  if (kind === 'rooms') {
    const handles = observedHandles(data.rooms, at, day);
    data.rooms = {...source, ...roomReport(value, account, at, includeMidnight)};
    if (value.readPages) data.rooms.readPages = value.readPages;
    if (includeMidnight) {
      const midnight = beijingMidnight(day);
      const {rows} = data.rooms;
      const closed = rows.filter(row => row.endedAt !== null && row.endedAt <= midnight);
      if (closed.length) {
        data.rooms.midnight = closed;
        data.rooms.rows = rows.filter(row => row.endedAt === null || row.endedAt > midnight);
      }
    }
    if (handles.size) data.rooms.observedHandles = [...handles];
    return;
  }
  if (value?.accountId != null && value.accountId !== accountId ||
      value?.company != null && value.company !== 'orgalpha') throw new Error('广告明细归属错误');
  const full = detailRows(value, accountId, at);
  const detail = selectedDetail(full, account.liveAwemes, reportIdentities(account), at);
  const hadPositiveSpend = data.detail.day === day && data.detail.hadPositiveSpend ||
    ['standard', 'marketing', 'tasks', 'materials'].some(key => detail[key].some(row => row.spendFen > 0));
  const size = recordDetail(store, account, day, at, detail);
  const reads = value.settingReads ?? (data.detail.day === day ? data.detail.settingReads : null);
  if (reads && account.liveAwemes?.size && !size.truncated && !partialLimit(value)) source.settingReads = reads;
  if (value.settingReads && account.liveAwemes?.size) {
    console.info('在播设置核验', JSON.stringify({mode: account.managed ? 'managed' : account.aligned ? 'aligned' : 'regular',
      pages: reads.pages, promotions: reads.promotions, partial: detail.partial, previousAgeMs:
        data.detail.day === day && coreAt(data.detail) != null ? at - coreAt(data.detail) : null}));
  }
  source.budgetCoverage = value.truncated ? 'unknown' : budgetCoverage(full, detail);
  if (detail.issues) {
    const {settingsAt, materialsAt, issues} = detail;
    Object.assign(source, {settingsAt, materialsAt, issues});
    if (missingMarketingLink(detail)) source.ownerPending = true;
  }
  if (partialLimit(value)) {
    const {limited, retryAt, otherFailures, accountFailures} = data.detail;
    Object.assign(source, {partialLimited: true, limited, retryAt, otherFailures, accountFailures});
  }
  if (value.standardDeferred && detail.issues?.includes('standardList')) source.standardDeferred = true;
  if (value.readPlan) source.readPlan = {...value.readPlan};
  if (account.liveAwemes?.size && !detail.partial && !size.truncated) source.projectCount = detail.standard.length;
  data.detail = {...source, ...size, partial: detail.partial, hadPositiveSpend};
  if (source.budgetCoverage !== 'unknown') data.detail.budgetEvidence = budgetEvidence(account);
  if (account.selectedAwemes && !hasSpend(data, at, day) && (valid(data.cost, at, day) && data.cost.value === 0 ||
      data.rooms.rows.every(room => room.status === 'END' || room.reportedSpendFen === 0))) data.detail.noSpend = true;
}

function detailPriority(accounts, watch, at, day) {
  const watched = new Set(watch);
  const tiers = [[], [], []];
  for (const row of accounts) {
    const tier = watched.has(row.accountId) ? 0 : activity(row.data, at, day) <= rank.live ? 1 : 2;
    tiers[tier].push(row);
  }
  return tiers.flatMap(rows => {
    const pivot = Math.floor(at / 30_000) % Math.max(1, rows.length);
    return [...rows.slice(pivot), ...rows.slice(0, pivot)];
  });
}

function copyDetail(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyDetail);
  const copy = {...value};
  for (const key in copy) {
    const item = copy[key];
    if (item !== null && typeof item === 'object') copy[key] = copyDetail(item);
  }
  return copy;
}

function createWindowSource(store) {
  const entries = new Map(), limit = 2 * 1024 * 1024;
  let bytes = 0;

  function forget(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    bytes -= entry.bytes;
  }

  function metrics({id, projectId, awemeId, spendFen, paid}) {
    return {id, projectId, awemeId, spendFen, paid};
  }

  function read(account) {
    const {accountId, addedAt, data, liveAwemes, selectedAwemes, selectionStamp} = account;
    const authorized = reportIdentities(account);
    const scope = JSON.stringify([addedAt, data.detail.day, data.detail.at, data.awemes.scopeChangedAt,
      selectionStamp, selectedAwemes && [...selectedAwemes], liveAwemes && [...liveAwemes], authorized]);
    const stamp = store.detailVersion(accountId);
    const prior = entries.get(accountId);
    if (stamp && prior?.scope === scope && isDeepStrictEqual(stamp, prior.stamp)) {
      entries.delete(accountId);
      entries.set(accountId, prior);
      return prior;
    }
    if (stamp) forget(accountId);
    const saved = store.detail(accountId);
    const belongs = row => row && (row.company === undefined || row.company === 'orgalpha') &&
      (row.accountId === undefined || row.accountId === accountId);
    const validRow = row => belongs(row) && validReportId(row.id);
    if (!belongs(saved) || saved.truncated || saved.day !== undefined && saved.day !== data.detail.day ||
        !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(saved[key]) && saved[key].every(validRow))) {
      return {detail: null};
    }
    // 未启用选户时也须先核实项目、任务和全部素材的关联关系。
    const live = liveAwemes ?? new Set(authorized.map(row => row.awemeId));
    const checked = selectedDetail(saved, live, authorized, data.detail.at);
    if (checked.partial && !onlyMaterialsMissing(checked, data.detail.at) ||
        !liveAwemes && (checked.standard.length !== saved.standard.length || checked.marketing.length !== saved.marketing.length)) {
      return {detail: null};
    }
    if (!stamp || !checked.issues) return {detail: checked};
    if (!isDeepStrictEqual(stamp, store.detailVersion(accountId))) return {detail: null};
    const {partial, settingsAt, materialsAt, issues, standard, marketing} = checked;
    const detail = {partial, settingsAt, materialsAt, issues, standard: standard.map(metrics), marketing: marketing.map(metrics)};
    const size = Buffer.byteLength(scope) + Buffer.byteLength(JSON.stringify(detail));
    if (size > limit) return {detail};
    while (bytes + size > limit || entries.size >= maxCollectionAccounts) forget(entries.keys().next().value);
    const entry = {detail, stamp, scope, bytes: size};
    entries.set(accountId, entry);
    bytes += size;
    return entry;
  }

  function retain(ids) {
    for (const id of entries.keys()) if (!ids.has(id)) forget(id);
  }

  return {read, retain, stats: () => ({windowCacheEntries: entries.size, windowCacheBytes: bytes})};
}
function publicAccount(readDetail, account, at, day, budget, detailScope, costDeferred, managed) {
  const {accountId, name, data, pending} = account;
  const current = valid(data.cost, at, day);
  const costAt = current && Number.isSafeInteger(data.cost.value) ? data.cost.at : null;
  const noRecord = current && !costDeferred && !waiting(data.cost, at) && data.cost.at > 0 &&
    data.cost.value === null && data.cost.noRecord === true;
  const verified = hasAwemes(data, at) && (!account.selectedAwemes || !data.awemes.limited);
  const awemes = verified ? data.awemes.rows.map(row => ({...row})) : [];
  const known = valid(data.detail, at, day);
  const detailOmitted = known && detailScope !== undefined && detailScope !== accountId;
  let detail = null;
  let coverage = known ? 'unknown' : undefined;
  if (known && verified && !data.awemes.limited && completeDetail(data.detail, at, day) &&
      ['confirmed', 'incomplete'].includes(data.detail.budgetCoverage) &&
      data.detail.budgetEvidence === budgetEvidence(account)) coverage = data.detail.budgetCoverage;
  if (known && !detailOmitted) {
    const {bytes, truncated} = data.detail;
    budget.truncated ||= truncated || bytes > budget.available;
    if (bytes <= budget.available) {
      ({detail, coverage} = readDetail(account, coverage));
      budget.available -= bytes;
    }
  }
  const metricsAt = detail || detailOmitted ? data.detail.at : null;
  const detailAt = metricsAt === null ? null : coreAt(data.detail);
  const mismatch = detail !== null && (detail.settingsAt !== data.detail.settingsAt ||
    detail.materialsAt !== data.detail.materialsAt || !isDeepStrictEqual(detail.issues, data.detail.issues));
  const detailPartial = known && (mismatch || data.detail.partial === true || detail?.partial === true || data.detail.truncated === true);
  if (known && (!detail && !detailOmitted || detailPartial)) coverage = 'unknown';
  const refreshing = pending === flags.verifiedDetail && managed?.has(accountId);
  const incomplete = costAt === null || !verified || !!pending && !refreshing || !recent(detailAt, at, freshMs) ||
    data.detail.materialsAt != null && !recent(data.detail.materialsAt, at, freshMs) ||
    (account.selectedAwemes?.size ?? awemes.length) > 0 && !valid(data.rooms, at, day);
  const analysisCore = !incomplete && !mismatch && onlyMaterialsMissing(data.detail) &&
    (detailOmitted || onlyMaterialsMissing(detail, metricsAt));
  const evidence = metricsAt !== null && data.detail.issues && {metricsAt, materialsAt: data.detail.materialsAt,
    detailIssues: mismatch ? ['unknown'] : [...data.detail.issues], ...(analysisCore && {analysisCore})};
  const editions = data.detail.spendEditions;
  let spendEditions, editionDailySpend;
  if (verified && !mismatch && !data.detail.truncated && recent(detailAt, at, freshMs)) {
    const visible = account.liveAwemes ?? new Set(awemes.map(row => row.awemeId));
    if (Array.isArray(data.detail.editionDailySpend)) {
      editionDailySpend = data.detail.editionDailySpend.filter(row => visible.has(row.awemeId)).map(row => ({...row}));
    }
    if (Array.isArray(editions?.marketing) && Array.isArray(editions.standard)) {
      const marketing = editions.marketing.filter(id => visible.has(id));
      const standard = editions.standard.filter(id => visible.has(id));
      if (marketing.length || standard.length) spendEditions = {marketing, standard};
    }
  }
  const collectionStatus = account.liveAwemes?.size ? 'live' : account.requestedAwemes?.size ? 'waiting' : 'excluded';
  const retry = [data.detail, data.cost].find(row => row.failures && row.day === day && row.checkedAt <= at &&
    (row.limited || row.transient));
  return {accountId, name, awemes, ...(account.selectedAwemes && {collectionStatus}), costFen: costAt === null ? null : data.cost.value, costAt,
    ...(retry && (retry.limited ? {detailLimited: true} : {detailRetrying: true})),
    ...(known && data.detail.ownerPending && {detailOwnerPending: true}),
    ...(known && data.detail.readPlan && {[Symbol.for('ai-ocean.readPlan')]: {...data.detail.readPlan}}),
    ...(coverage && {budgetCoverage: coverage}),
    ...(spendEditions && {spendEditions}), ...(editionDailySpend?.length && {editionDailySpend}),
    ...(noRecord && {costQueriedAt: data.cost.at}), detailAt, detail, detailPartial, detailOmitted, ...evidence, stale: incomplete || detailPartial};
}

function requiresAwemes({requestedAwemes}) {
  return requestedAwemes === undefined || requestedAwemes.size > 0;
}

function progress(accounts, at, day, limits, selected) {
  const counts = {accounts: accounts.length, costs: 0, awemes: 0, rooms: 0, details: 0, pending: 0, retrying: 0};
  if (selected) Object.assign(counts, {required: 0, requiredAwemes: 0, requiredRooms: 0});
  let overdue = 0, checkingRoomIds;
  for (const account of accounts) {
    const {data, pending, addedAt, requestedAwemes, selectedAwemes, liveAwemes, probeCovered, selectedAt} = account;
    const required = requiresAwemes(account);
    const known = hasAwemes(data, at) && (!selectedAwemes || !data.awemes.limited);
    const expected = requestedAwemes === undefined || requestedAwemes.size > 0 && (!known || selectedAwemes.size > 0);
    const active = liveAwemes === undefined || liveAwemes.size > 0;
    const manualFailure = data.rooms.failedManualAwemeIds?.length;
    const covered = known && (!expected || !manualFailure && (probeCovered ||
      !(selectedAwemes?.size ?? data.awemes.rows.length) || valid(data.rooms, at, day)));
    if (selected && required) {
      counts.required++;
      if (known) counts.requiredAwemes++;
      if (known && (!selectedAwemes.size || account.roomsVerified && !manualFailure)) counts.requiredRooms++;
      if (expected && !account.roomsVerified) (checkingRoomIds ??= new Set()).add(account.accountId);
    }
    if (valid(data.cost, at, day) && Number.isSafeInteger(data.cost.value)) counts.costs++;
    if (known) counts.awemes++;
    if (covered) counts.rooms++;
    else if (expected && at - (data.rooms.at ?? account.priorProbeAt ?? Math.max(addedAt, selectedAt ?? 0)) >= freshMs) overdue++;
    if (completeDetail(data.detail, at, day)) counts.details++;
    if (expected && (active ? pending : pending & (flags.rooms | flags.awemes))) counts.pending++;
    if (required && data.awemes.failures || expected && (manualFailure || account.rechecking || !probeCovered && data.rooms.failures ||
        active && (data.cost.failures || data.detail.failures || data.detail.partialLimited || data.detail.standardDeferred))) counts.retrying++;
  }
  const collection = {};
  if (checkingRoomIds) Object.defineProperty(counts, 'checkingRoomIds', {value: checkingRoomIds});
  if (overdue) collection.rooms = {total: counts.required ?? counts.accounts, pending: overdue};
  for (const [kind, key] of [['cost', 'costs'], ['awemes', 'awemes'], ['rooms', 'rooms'], ['detail', 'details']]) {
    const relevant = accounts.filter(row => row.selectedAwemes === undefined || (kind === 'awemes' ?
      requiresAwemes(row) : kind === 'rooms' ? row.selectedAwemes.size && !row.probeCovered : row.liveAwemes.size));
    const throttled = waiting(limits[kind], at) ? relevant.length : relevant.filter(row => limited(row.data[kind], at)).length;
    if (throttled) collection[key] = {...collection[key], total: relevant.length, throttled};
  }
  return Object.keys(collection).length ? {directory: counts, degraded: true, collection} : {directory: counts};
}

const directoryPhaseMs = 12_000;

export function directoryRenewalAt(at, checkedAt, leadMs) {
  const period = directoryMs - leadMs;
  const due = (leadMs ? at : checkedAt) + period;
  if (period !== 50_000 || checkedAt < at) return due;
  // 按整轮核验起点错开两家，每轮最多提前 5 秒，不能延后原有续期时间。
  const drift = (at + period - directoryPhaseMs) % period;
  return due - Math.min(drift, 5_000, Math.max(0, due - checkedAt - leadMs));
}

export function orderUpdates(sent, current, groups) {
  let latest = groups;
  if (sent !== current) {
    const byRoom = new Map(current.map(group => [group.room.roomId, group]));
    latest = groups.map(group => byRoom.get(group.room.roomId));
    for (const [i, {key, entries}] of groups.entries()) {
      const group = latest[i];
      if (!group?.query || group.key !== key || group.entries.length !== entries.length) return null;
      for (const [j, {account}] of entries.entries()) {
        const row = group.entries[j].account;
        if (row.accountId !== account.accountId || row.addedAt !== account.addedAt ||
            row.selectedAt !== account.selectedAt || row.selectionStamp !== account.selectionStamp) return null;
      }
    }
  }
  const copies = new Map();
  function edit({account, room}) {
    const {data} = account, {rooms} = data;
    let copy = copies.get(account);
    if (!copy) {
      copy = {...account, data: {...data, rooms: {...rooms, rows: rooms.rows.slice()}}};
      copies.set(account, copy);
    }
    const entry = {...room};
    copy.data.rooms.rows[rooms.rows.indexOf(room)] = entry;
    return {account: copy, room: entry};
  }
  return latest.map(group => ({...group, entries: group.entries.map(edit)}));
}

export function createCenter({db, ocean, directoryLeadMs = 0, orders = null, nextOrderScanAt, managedAccounts, monitoredAccounts, now = Date.now, orderNames, orderAnchorIds, roster,
  adScope = 'unknown', roundBudgetMs = roundMs, selection = null, onOrderFailure, onReading}) {
  const store = createCenterStore(db);
  const names = orderNames === undefined ? undefined : {...orderNames};
  const orderBinding = roster?.orderBinding ?? createOrderBinding({orderNames: names, orderAnchorIds});
  const settings = orderSettings(db, adScope);
  const adClosure = !orders && createAdClosure({db, now, binding: orderBinding, scope: adScope, selection, settings});
  const resolver = createOrderResolver();
  const windows = createAdWindow(db);
  const windowSource = createWindowSource(store);
  const lastWindows = new Map();
  const selected = selection && createCenterSelection(selection, retainLimit,
    roster && orders ? createPendingClosure(db, roster.orderBinding) : adClosure?.pendingClosure);
  const orderSampling = createOrderSampling();
  const snapshotGroups = createSnapshotGroups(names, orderBinding);
  const lifetime = new AbortController();
  let selectionVersion = selection?.version();
  let capture = selected && new AbortController();
  let directory = {at: store.verifiedAt()}, ready = false, running = null, outstanding = 0;
  let directoryRevision = 0, watchRevision = 0;
  let unverifiedGrant;
  let throttle = store.throttle();
  const limits = store.readLimits();
  const detailLimits = store.detailLimits();
  for (const limit of detailLimits.values()) {
    if (!limits.detail || limits.detail.retryAt < limit.retryAt) limits.detail = limit;
  }
  let detailStreak = {successes: 0};
  let previousDetailAt;
  let roomStreak = {successes: 0};
  let nextMaterialRecheckAt = 0;
  const cachedAwemes = new Map();
  const refreshes = new Map();
  const detailReads = new Map();
  const awemeRefresh = new Map(), directRefresh = new Set();
  let requestedAt = null;
  let verificationBatch;
  const readSamples = {detail: [], cost: [], rooms: [], awemes: [], orders: []};
  function recordDuration(kind, at, day, duration, accountId, timeout) {
    if (!(duration > 0)) return;
    const samples = readSamples[kind];
    samples.push({at, day, duration, accountId, timeout});
    if (samples.length > readSampleLimit) samples.shift();
  }
  function recordOrderDuration(at, day, duration) {
    recordDuration('orders', at, day, duration, null, duration >= 30_000);
  }
  const busy = new Map(), jobs = new Set();
  const orderAccounts = new Set();
  const inFlight = {cost: 0, awemes: 0, rooms: 0, detail: 0, hotRooms: 0, hotDetails: 0, detailAdvances: 0};
  let readingOrders = false, backgroundError;
  const closed = () => lifetime.signal.aborted;
  const available = at => !closed() && ready && recent(directory.at, at, freshMs);
  const collectionScope = () => ocean.scopeVersion?.() ?? selected?.accountIds();
  const health = () => ({directoryReady: available(now()), directoryAt: directory.at ?? null,
    ordersEnabled: !!orders, throttled: waiting(throttle, now())});

  function awemeRefreshStatus() {
    const status = {pending: 0, running: 0, succeeded: 0, failed: 0, requestedAt};
    for (const [id, state] of awemeRefresh) {
      if (state === 'pending' && (busy.get(id) & flags.awemes)) status.running++;
      else status[state]++;
    }
    return status;
  }

  function requestAwemeRefresh(ids, {verifyTogether = false, discoveryFailures} = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > maxCollectionAccounts || !Array.from(ids).every(isAccountId)) {
      throw Object.assign(new Error('请指定要刷新的完整广告户号'), {statusCode: 400, status: 400});
    }
    const at = now();
    if (!available(at)) throw Object.assign(new Error('企业甲授权目录尚未就绪'), {statusCode: 503, status: 503});
    const targets = new Set(ids);
    const rows = store.snapshotAccounts().filter(row => targets.has(row.accountId));
    if (rows.length !== targets.size) throw forbidden();
    const {pending, running} = awemeRefreshStatus();
    if (!pending && !running) {
      awemeRefresh.clear();
      directRefresh.clear();
      requestedAt = at;
    }
    // 全量刷新可能长于保存时的授权有效期，允许单独复核已完成的户。
    const targeted = targets.size < awemeRefresh.size;
    for (const {accountId, data} of rows) {
      if (targeted) directRefresh.add(accountId);
      if (awemeRefresh.has(accountId) && (!targeted || awemeRefresh.get(accountId) === 'pending')) continue;
      const current = !(busy.get(accountId) & flags.awemes) && !data.awemes.limited && !data.awemes.failures &&
        recent(data.awemes.at, at, awemeVerificationMs) && data.awemes.at > (discoveryFailures?.get(accountId) ?? 0);
      awemeRefresh.set(accountId, current ? 'succeeded' : 'pending');
    }
    // 只为本次定向请求实际排队的户合并核验回执，不延长全量目录或命中缓存的授权。
    if (verifyTogether) {
      const queued = new Set(rows.filter(row => awemeRefresh.get(row.accountId) === 'pending').map(row => row.accountId));
      if (queued.size > 1) verificationBatch = {ids: queued, remaining: new Set(queued), startedAt: at};
    }
    return awemeRefreshStatus();
  }

  function awemeBatchAt(id, verifiedAt) {
    const batch = verificationBatch;
    if (batch?.finishedAt && batch.ids.has(id) && verifiedAt >= batch.startedAt && verifiedAt <= batch.finishedAt) {
      return batch.finishedAt;
    }
  }

  function finishAwemeRefresh(id, success) {
    if (awemeRefresh.get(id) === 'pending') awemeRefresh.set(id, success ? 'succeeded' : 'failed');
    if (!verificationBatch?.remaining.delete(id)) return;
    if (!success) verificationBatch = undefined;
    else if (!verificationBatch.remaining.size) verificationBatch.finishedAt = now();
  }

  function applyDirectory(rows, at) {
    const expected = ocean.directoryScope?.();
    store.directory(rows, at, expected);
    const confirmed = new Set(rows.map(row => row.accountId));
    windowSource.retain(confirmed);
    for (const id of refreshes.keys()) if (!confirmed.has(id)) refreshes.delete(id);
    for (const id of cachedAwemes.keys()) if (!confirmed.has(id)) cachedAwemes.delete(id);
    for (const id of awemeRefresh.keys()) if (!confirmed.has(id)) finishAwemeRefresh(id, false);
    return expected;
  }

  function selectionChanged() {
    if (!selected || closed()) return;
    const version = selection?.version();
    if (version === selectionVersion) return;
    selectionVersion = version;
    if (ready && !isDeepStrictEqual(directory.scope, collectionScope())) {
      directory.renewAt = 0;
      cachedAwemes.clear();
    }
    resolver.clear();
    windowSource.retain(selected.accountIds());
    const previous = capture;
    capture = new AbortController();
    orderSampling.clear();
    orderAccounts.clear();
    previous.abort();
  }

  const accountsAt = at => selected ? selected.accounts(store.snapshotAccounts(), at) : store.snapshotAccounts();
  function roomTiming(ids, stats, at) {
    const rate = stats?.paths[oceanPaths.rooms];
    if (!selected || !(rate?.intervalMs > 0) || !(rate.baseAccountIntervalMs > 0)) return;
    const day = beijingDay(at);
    const collecting = selected.accountIds();
    const samples = readSamples.rooms.filter(row => row.day === day && recent(row.at, at, freshMs) &&
      ids.has(row.accountId) && collecting.has(row.accountId)).sort((a, b) => a.duration - b.duration);
    const leased = managedAccounts?.(at) ?? new Set();
    const active = selection.activeAccountIds(at);
    const accounts = [];
    for (const row of accountsAt(at)) {
      const {accountId, data, requestedAwemes, pending} = row;
      if (!ids.has(accountId)) continue;
      const pace = rate.account?.(accountId);
      const until = Math.max(pace?.retryAt ?? 0, roomRetryAt(accountId, data, at, limits, cachedAwemes));
      const nextStartMs = Math.max(0, until - at, pace?.nextStartMs ?? 0);
      const intervalMs = pace?.intervalMs ?? rate.baseAccountIntervalMs;
      if (!requestedAwemes.size && !nextStartMs && intervalMs === rate.baseAccountIntervalMs) continue;
      const pendingCheck = active.has(accountId) || pending & (flags.verifiedDetail | flags.rooms);
      const kind = leased.has(accountId) ? 'managed' : pendingCheck ? 'pending' :
        row.liveAwemes.size ? 'live' : row.roomsVerified ? 'idle' : 'monitor';
      accounts.push({accountId, kind, pages: data.rooms.readPages ?? 0, nextStartMs, intervalMs});
    }
    const until = Math.max(stats.globalRetryAt ?? 0, rate.pathRetryAt ?? 0, throttle.retryAt ?? 0, limits.rooms?.retryAt ?? 0);
    return {batchSize: handlesPerRoomRequest, intervalMs: rate.intervalMs, accountIntervalMs: rate.baseAccountIntervalMs,
      nextStartMs: Math.max(until - at, rate.nextStartMs + (rate.queued ?? 0) * rate.intervalMs),
      durationMs: samples[Math.ceil(samples.length * 0.95) - 1]?.duration ?? 0,
      samples: samples.filter(row => !row.timeout).length, accounts};
  }
  function managedLoad(ids, stats) {
    const at = now(), day = beijingDay(at), direct = new Set(priorityIds(managedAccounts?.(at), monitoredAccounts?.(at)));
    const projected = direct.union(new Set(ids));
    const rows = selected && projected.size > direct.size && accountsAt(at);
    const required = rows ? protectedAccounts(rows, projected) : projected;
    const active = rows ? protectedAccounts(rows, direct) : direct;
    const projectCounts = new Map(), readPlans = new Map(), roomPages = new Map(), awemePages = new Map();
    let coverage, retryAt = Math.max(throttle.retryAt ?? 0, ...Object.values(limits).map(row => row.retryAt ?? 0));
    if (!rows && selected && ids) for (const id of ids) {
      const detail = store.data(id)?.detail;
      if (detail?.readPlan && detail.day === day) readPlans.set(id, {...detail.readPlan});
    }
    if (rows) {
      const timing = roomTiming(selected.accountIds(), stats ?? ocean.readStats?.(), at);
      if (timing) coverage = roomCapacity(selection.activeEntries(), timing);
      for (const {accountId, data, requestedAwemes, manualAwemeIds} of rows) {
        if (!required.has(accountId)) continue;
        const {detail, rooms, awemes} = data;
        const manual = manualAwemeIds?.size ?? 0;
        const {batches} = roomBatches(requestedAwemes.size - manual, manual, handlesPerRoomRequest);
        roomPages.set(accountId, Math.max(batches, rooms.readPages ?? 1));
        if (!recent(cachedAwemes.get(accountId), at, awemeCacheMs)) {
          awemePages.set(accountId, Math.max(1, Math.ceil(awemes.rows.length / 50)));
        }
        if (!active.has(accountId)) {
          for (const source of [detail, rooms, awemes, data.cost]) if (waiting(source, at)) retryAt = Math.max(retryAt, source.retryAt);
        }
        if (detail.readPlan && detail.day === day) readPlans.set(accountId, {...detail.readPlan});
        if (completeDetail(detail, at, day) && Number.isSafeInteger(detail.projectCount) && detail.projectCount >= 0) {
          projectCounts.set(accountId, detail.projectCount);
        }
      }
    }
    return {samples: readSamples.detail.map(sample => ({...sample})), busy: inFlight.detail, detailConcurrency, detailBudgetMs,
      orders: readSamples.orders.map(sample => ({...sample})), verificationMs: directory.duration ?? 0, active, projected: required,
      unverified: !!coverage && [...required].some(id => !active.has(id) && (!projectCounts.has(id) || !readPlans.has(id))),
      coverage, readPlans, roomPages, awemePages, projectCounts, retryAt};
  }
  const groupsAt = at => snapshotGroups(accountsAt(at), at);
  function requestSettlement(room) {
    for (const accountId of room.accountIds) {
      const data = store.data(accountId);
      const actual = data?.rooms.rows.find(row => row.roomId === room.roomId);
      if (actual?.orders) {
        actual.orders.retryAt = 0;
        store.save({accountId, data, revision: -1}, 0);
      }
      store.request(accountId, flags.rooms);
    }
  }
  function syncCandidates(signal) {
    if (!orders) throw new Error('订单读取未启用');
    const signals = [lifetime.signal, AbortSignal.timeout(25_000)];
    if (signal) signals.push(signal);
    return read(() => orders([], AbortSignal.any(signals), undefined, roster, 'sync'));
  }
  roster?.attach({available, ordersEnabled: !!orders, accounts: () => accountsAt(now()), groups: groupsAt, syncCandidates,
    summary: () => snapshot('orgalpha:settlement', store.snapshotAccounts().map(row => row.accountId), 'summary'),
    request: requestSettlement, changed: orderSampling.clear});

  function publicDetail(account, coverage) {
    const saved = store.publicDetail(account.accountId, copyDetail);
    const detail = selectedDetail(saved, account.liveAwemes, reportIdentities(account), account.data.detail.at);
    return {detail, coverage: coverage === 'confirmed' ? budgetCoverage(saved, detail) : coverage};
  }

  function usableDuringRefresh(account, rooms, at, day) {
    const {accountId, pending, addedAt, revision, data} = account;
    if (!pending || pending & ~refreshMask) return false;
    const issued = refreshes.get(accountId);
    if (!issued?.ordinary || issued.revision !== revision || issued.addedAt !== addedAt || issued.day !== day ||
        !recent(issued.at, at, managedDetailMs) || !completeDetail(data.detail, at, day) ||
        !recent(coreAt(data.detail), at, managedDetailMs) || !recent(data.cost.at, at, managedDetailMs)) return false;
    const live = rooms.filter(room => room.status === 'LIVING' && room.accountIds.includes(accountId));
    if (live.length !== 1 || !live[0].adEligible || !managedAccounts?.(at)?.has(accountId)) return false;
    const {scope} = detailIdentity(account, selection?.version());
    if (issued.scope !== createHash('sha256').update(scope).digest('hex')) return false;
    const {detail} = windowSource.read(account);
    return detail?.partial === false && detail.settingsAt === data.detail.settingsAt &&
      detail.materialsAt === data.detail.materialsAt && isDeepStrictEqual(detail.issues, data.detail.issues);
  }

  function snapshot(deviceId, allowedIds, detailScope, options) {
    const {device, allowed} = deviceScope(deviceId, allowedIds);
    const at = now();
    const batch = detailScope === 'summary' && options?.monitoringBatch === true;
    if (detailScope !== undefined && detailScope !== 'summary') {
      if (!isAccountId(detailScope)) {
        throw Object.assign(new Error('明细范围须为概要或单个完整广告户号'), {statusCode: 400, status: 400});
      }
      if (!allowed.has(detailScope) || available(at) && !store.exists(detailScope)) throw forbidden();
    }
    const state = {company: 'orgalpha', version: '2.0', asOf: null, accounts: [], rooms: [], watch: [],
      health: {...health(), detailTruncated: false}};
    if (!available(at)) return batch ? () => state : state;
    const all = accountsAt(at);
    const day = beijingDay(at), budget = {available: detailLimit, truncated: false};
    const watchedScope = selected ? allowed.intersection(selected.accountIds()) : allowed;
    state.watch = store.subscriptions(device, watchedScope);
    state.asOf = directory.at;
    const visible = all.filter(row => allowed.has(row.accountId));
    const policy = {...settings.read(), ordersEnabled: !!orders};
    state.rooms = visibleRooms(store, snapshotGroups(all, at), allowed, names, at, !!orders, policy);
    const managed = options?.monitoring === true ? new Set([detailScope]) :
      visible.some(row => row.pending === flags.verifiedDetail) ? managedAccounts?.(at) : null;
    Object.assign(state.health, progress(visible, at, day, limits, selected));
    const byId = new Map();
    const costDeferred = state.health.throttled || waiting(limits.cost, at);
    const ordered = detailScope === undefined ? detailPriority(visible, state.watch, at, day) : visible;
    for (const account of ordered) {
      // 普通刷新排队期间仍核对原明细，写后失效和强制刷新不得沿用。
      const current = usableDuringRefresh(account, state.rooms, at, day) ? {...account, pending: 0} : account;
      const row = publicAccount(publicDetail, current, at, day, budget, detailScope, costDeferred, managed);
      byId.set(row.accountId, row);
      state.asOf = Math.max(state.asOf, row.costAt ?? 0, row.costQueriedAt ?? 0, row.detailAt ?? 0,
        row.metricsAt ?? 0, row.materialsAt ?? 0);
    }
    state.accounts = visible.map(row => byId.get(row.accountId));
    if (selected) {
      state.monitoredAwemeIds = [...new Set(visible.flatMap(row => [...row.selectedAwemes]))].sort();
    }
    state.health.detailTruncated = budget.truncated;
    const sampling = options?.sampleAds === true && deviceId === 'orgalpha:timeline';
    const publish = sampling && !db.isTransaction;
    if (publish) {
      const current = new Set(state.rooms.map(row => row.roomId));
      resolver.retain(current);
      for (const id of lastWindows.keys()) if (!current.has(id)) lastWindows.delete(id);
    }
    let windowAccounts;
    function windowMetrics(room) {
      if (room.status !== 'LIVING' || !room.accountIds.every(id => matchesWindowAccount(byId.get(id), room))) return [];
      windowAccounts ??= new Map(visible.map(row => [row.accountId, row]));
      return room.accountIds.map(id => publicAccount(windowSource.read, windowAccounts.get(id), at, day,
        {available: detailLimit, truncated: false}, id, costDeferred, null));
    }
    for (const room of state.rooms) {
      const fingerprint = windows.identity(room);
      let previous = lastWindows.get(room.roomId);
      if (sampling && room.adEligible && (room.status === 'LIVING' || room.status === 'END')) {
        previous = {fingerprint, value: windows.measure(room, windowMetrics(room), at)};
        // 外层事务可能回滚，只记录需要复查的房间。
        lastWindows.set(room.roomId, publish ? previous : {recheck: true});
      } else if (room.adEligible && (previous?.recheck || db.isTransaction && previous?.fingerprint === fingerprint)) {
        previous = {fingerprint, value: windows.current(room, at)};
        if (!db.isTransaction) lastWindows.set(room.roomId, previous);
      }
      if (room.adEligible && previous?.fingerprint === fingerprint && previous.value &&
          (!room.endedAt || room.endedAt >= previous.value.through)) room.adWindow = previous.value;
      resolver.apply(room, policy, at, publish);
      delete room.adWindow;
      if (deviceId === 'orgalpha:timeline' && (sampling || options?.decisionCapture) && room.status === 'LIVING') {
        room[nativeAdSamples] = room.adSamples;
      }
      delete room.adSamples;
      state.asOf = Math.max(state.asOf, room.observedAt, room.ordersAt ?? 0, room.orderAnalysis.through ?? 0);
    }
    if (!batch) return state;
    const positions = new Map(visible.map(({accountId}, index) => [accountId, index]));
    return (accountId, monitoring) => {
      const index = positions.get(accountId);
      if (index === undefined || !allowed.has(accountId)) throw forbidden();
      const limit = {available: detailLimit, truncated: false};
      const account = publicAccount(publicDetail, visible[index], at, day, limit, accountId, costDeferred,
        monitoring ? new Set([accountId]) : managed);
      return {...state, accounts: state.accounts.with(index, account),
        health: {...state.health, detailTruncated: limit.truncated}};
    };
  }

  function currentDetailRead(id, at) {
    const reading = detailReads.get(id);
    if (reading && reading.directory === directoryRevision && reading.watches === watchRevision &&
        !reading.signal.aborted && reading.day === beijingDay(at) && recent(reading.policy.at, at, detailBudgetMs)) return reading;
  }

  function pendingRefresh(accountId, issued) {
    return issued && store.snapshotAccounts().some(row => row.accountId === accountId && row.addedAt === issued.addedAt &&
      row.revision === issued.revision && row.pending & issued.fields);
  }

  function joinRefresh(row, at, day, version) {
    const issued = refreshes.get(row.accountId);
    if (!issued || issued.revision !== row.revision + 1 || row.addedAt !== issued.addedAt || issued.day !== day ||
        !recent(issued.at, at, activeDetailMs) || !pendingRefresh(row.accountId, issued) ||
        createHash('sha256').update(detailIdentity(row, version).scope).digest('hex') !== issued.scope) return;
    row.revision = issued.revision;
    row.pending |= issued.fields;
  }

  function change(deviceId, allowedIds, accountIds, mask, coalesce) {
    const replace = mask === flags.watch;
    const {device, allowed} = deviceScope(deviceId, allowedIds);
    const at = now();
    if (!Array.isArray(accountIds) || !available(at) ||
        !Array.from(accountIds).every(id => allowed.has(id) && store.exists(id))) throw forbidden();
    const requested = new Set(accountIds);
    const targets = selected ? requested.intersection(selected.accountIds()) : requested;
    const merged = coalesce && !db.isTransaction ? new Map() : null;
    const protectedIds = merged && targets.size && monitoredAccounts ? new Set(monitoredAccounts(at)) : null;
    const scoped = selected || merged ? new Map(accountsAt(at).map(row => [row.accountId, row])) : null;
    const probes = new Set();
    const day = merged && beijingDay(at), version = merged && selection?.version();
    function enqueue(id, fields) {
      if (!merged) return store.request(id, fields);
      const account = scoped.get(id);
      if (!account) throw forbidden();
      const scope = createHash('sha256').update(detailIdentity(account, version).scope).digest('hex');
      const prior = refreshes.get(id);
      // 同一轮已完成的场次、日报无需重排。写后刷新、通知和选户变化必须使用新版本。
      const {pending, data} = account;
      const same = prior?.fields === fields && prior.scope === scope && prior.day === day && prior.at <= at &&
        ((pending & fields) === fields || recent(prior.at, at, activeDetailMs) &&
          (pending & flags.detail || completeDetail(data.detail, at, day)) ||
          pending === flags.detail && fields === refreshMask && valid(data.rooms, at, day) && valid(data.cost, at, day) &&
          recent(data.rooms.at, at, liveMs) && recent(data.cost.at, at, costMs));
      const issued = store.queueRefresh(id, fields, same && prior);
      if (issued) {
        const ordinary = fields === refreshMask && (pending === 0 || prior?.ordinary && prior.day === day &&
          prior.scope === scope && prior.addedAt === account.addedAt && prior.revision === account.revision);
        merged.set(id, {...issued, fields, scope, day, at, ordinary});
      }
    }
    store.atomic(() => {
      const previous = new Set(store.subscriptions(device, allowed));
      if (replace) {
        store.replace(device, targets);
        if ([...previous].some(id => !targets.has(id))) watchRevision++;
      }
      for (const id of targets) {
        const account = scoped?.get(id);
        if (selected && !account?.liveAwemes.size) {
          if (!replace && account && [...account.selectedAwemes].some(handle => !probes.has(handle))) {
            enqueue(id, flags.rooms);
            for (const handle of account.selectedAwemes) probes.add(handle);
          }
          continue;
        }
        // 独立风控持续核对日报和场次。明细排队本身不应使上次仍有效的证据失效。
        if (!replace || !previous.has(id)) enqueue(id, protectedIds?.has(id) ? flags.verifiedDetail : mask);
      }
    });
    if (merged) for (const [id, issued] of merged) {
      refreshes.set(id, issued);
      const reading = currentDetailRead(id, at);
      if (!(issued.fields & requestMask('detail')) || !reading || reading.account.addedAt !== issued.addedAt ||
          reading.account.revision + 1 !== issued.revision ||
          createHash('sha256').update(reading.policy.scope).digest('hex') !== issued.scope) continue;
      reading.refresh = issued;
    }
    return {ok: true};
  }

  function replaceGrants(grants) {
    if (closed() || !Array.isArray(grants)) throw forbidden();
    const scopes = new Map();
    for (const grant of grants) {
      const {device, allowed} = deviceScope(grant?.id, grant?.accountIds);
      if (scopes.has(device)) throw forbidden();
      scopes.set(device, allowed);
    }
    store.pruneSubscriptions(scopes);
    refreshes.clear();
    watchRevision++;
  }

  function invalidate({accountId}) {
    const at = now();
    if (!isAccountId(accountId) || !available(at)) throw forbidden();
    if (selected) {
      const data = store.data(accountId);
      if (!data) throw forbidden();
      if (!selected.project({accountId, data}, at, beijingDay(at)).liveAwemes.size) return {ok: true};
    }
    if (!store.request(accountId, flags.detail)) throw forbidden();
    return {ok: true};
  }

  async function read(operation, permitted) {
    if (closed() || outstanding >= concurrency) throw new Error('企业甲采集任务繁忙');
    outstanding++;
    const task = Promise.resolve().then(() => {
      lifetime.signal.throwIfAborted();
      if (permitted && !permitted()) throw forbidden();
      return operation();
    }).finally(() => { outstanding--; });
    let timer, cancel;
    const timeout = new Promise((_, reject) => {
      cancel = () => reject(new Error('企业甲采集已停止或超时'));
      timer = setTimeout(() => reject(Object.assign(new Error('企业甲采集已超时'), {status: 504})), 30_000);
      timer.unref();
      lifetime.signal.addEventListener('abort', cancel, {once: true});
    });
    try { return await Promise.race([task, timeout]); }
    finally {
      clearTimeout(timer);
      lifetime.signal.removeEventListener('abort', cancel);
    }
  }

  function backoff(error, at) {
    if (!rateLimited(error)) return;
    throttle = nextThrottle(throttle, at, error);
    store.defer(throttle);
  }

  function failDirectory(error, at) {
    ready = false;
    directoryRevision++;
    refreshes.clear();
    cachedAwemes.clear();
    backoff(error, at);
    directory = readFailure(directory, at, error);
    if (denied(error) || error instanceof OceanAccessError && !(error instanceof OceanGrantUnavailableError)) {
      const check = verifyGrantReplacement(error, lifetime.signal);
      if (!check) return;
      const pending = directory;
      unverifiedGrant = check.then(replaced => {
        if (replaced && !closed() && pending === directory) directory.retryAt = now();
      }).catch(error => { backgroundError ??= error; });
    }
  }

  async function syncDirectory() {
    const at = now();
    if (waiting(directory, at)) return;
    const scope = collectionScope();
    if (ready && directory.at <= at && at < directory.renewAt && isDeepStrictEqual(scope, directory.scope)) return;
    if (outstanding >= concurrency) return;
    const revision = ++directoryRevision;
    try {
      const entries = await read(() => ocean.directory());
      if (closed() || revision !== directoryRevision) return;
      const rows = directoryRows(entries);
      if (!rows.length || rows.length !== entries.length) throw new OceanGrantUnavailableError('企业甲采集目录无效');
      const checkedAt = now();
      const expected = applyDirectory(rows, checkedAt);
      const renewAt = directoryRenewalAt(at, checkedAt, directoryLeadMs);
      directory = {at: checkedAt, renewAt, scope, expected, duration: Math.max(0, checkedAt - at)};
      ready = true;
      ocean.publishDirectory?.();
    } catch (error) {
      if (!closed() && revision === directoryRevision) failDirectory(error, now());
      if (error?.code === 'ERR_SQLITE_ERROR') throw error;
    }
  }

  function handleFailure(error, accounts, kind, at, historical) {
    if ((error instanceof OceanAccessError || denied(error)) &&
        !(kind === 'awemes' && accounts[0]?.refreshAwemes && !accounts[0].required)) {
      failDirectory(error, at);
      return;
    }
    const source = kind === 'rooms' && error instanceof OceanRateLimitError &&
      error.cooldownPath === oceanPaths.awemes ? 'awemes' : kind;
    const scope = limitScope(error, source, accounts.length);
    if (!scope) {
      backoff(error, at);
      if (historical) return throttle.retryAt;
    }
    const path = scope && source === 'detail' ? error.cooldownPath ?? oceanPaths.report : null;
    const shared = scope === 'readPath' || scope === 'report';
    const priorLimit = path ? detailLimits.get(path) : limits[source];
    const next = shared && (path || source === 'rooms' ? nextPathThrottle(priorLimit, at, error) :
      nextThrottle(priorLimit, at, error));
    if (shared && kind === 'rooms' && priorLimit?.retryAt > next.retryAt) next.retryAt = priorLimit.retryAt;
    const aggregate = path && shared && limits.detail?.retryAt > next.retryAt ? limits.detail : next;
    store.atomic(() => {
      if (shared) {
        if (path) store.deferDetail(path, next);
        store.deferRead(source, aggregate);
      }
      for (const account of accounts) {
        if (historical && shared && source === 'rooms') continue;
        account.data = store.data(account.accountId);
        if (!account.data) {
          account.removed = true;
          continue;
        }
        if (source === 'awemes') cachedAwemes.delete(account.accountId);
        if (historical) {
          const prior = account.data[source];
          const limit = next || nextPathThrottle({...prior, failures: prior.otherFailures ?? prior.failures}, at, error);
          if (!next) prior.otherFailures = limit.failures;
          Object.assign(prior, {limited: true, checkedAt: at, retryAt: Math.max(prior.retryAt ?? 0, limit.retryAt)});
          store.save(account, 0);
          continue;
        }
        if (selected && kind === 'rooms') Object.assign(account, selected.project(account, at, beijingDay(at)));
        const prior = account.data[kind];
        if (kind === 'detail') account.data.detail = detailFailure(prior, at, error, path, next);
        else if (source === 'rooms' && shared) {
          account.data.rooms = {...prior, checkedAt: at, failures: 1, retryAt: Math.max(prior.retryAt ?? 0, next.retryAt)};
        } else account.data[kind] = readFailure(prior, at, error);
        if (selected && kind === 'rooms') account.data.rooms.selection = account.selectionStamp;
        account.data[kind].limited = !!scope;
        if (scope && source !== kind) {
          const {checkedAt, retryAt} = account.data[kind];
          const auth = account.data[source];
          Object.assign(auth, {checkedAt, retryAt: Math.max(auth.retryAt ?? 0, retryAt), limited: true});
        }
        store.save(account, 0);
      }
    });
    if (shared) {
      if (path) detailLimits.set(path, next);
      limits[source] = aggregate;
    }
    if (historical) return aggregate?.retryAt ?? accounts[0].data?.[source].retryAt;
  }

  function recoverRooms(streak, startedAt, at) {
    const limit = limits.rooms;
    if (!limit || streak !== roomStreak || startedAt < limit.retryAt) return;
    if (at < streak.at) streak.successes = 0;
    streak.at = at;
    if (++streak.successes !== 8) return;
    if (store.recoverRooms(limit, startedAt)) delete limits.rooms;
    else limits.rooms = store.readLimits().rooms;
    roomStreak = {successes: 0};
  }

  function recoverDetail(streak, startedAt) {
    if (streak !== detailStreak || !detailLimits.size || startedAt < limits.detail.retryAt) return;
    if (++streak.successes !== 8) return;
    const paths = requiredDetailPaths.filter(path => detailLimits.has(path));
    if (!paths.length) return;
    store.atomic(() => {
      for (const path of paths) store.recoverDetail(path, startedAt);
    });
    for (const path of paths) detailLimits.delete(path);
  }

  function readDetail(account, day, startedAt, scope, permitted, signal) {
    const {accountId, data} = account;
    const handles = signal && [...account.liveAwemes];
    const policy = signal && detailPolicy(account, selectionVersion, startedAt, day);
    if (policy?.forceSettings || policy?.force) {
      const reading = {account, policy, day, signal, directory: scope, watches: watchRevision};
      detailReads.set(accountId, reading);
      policy.forceMaterials = () => !!reading.refresh && currentDetailRead(accountId, now()) === reading &&
        pendingRefresh(accountId, reading.refresh);
    }
    if (policy) policy.standardLimit = {
      waiting: () => waiting(detailLimits.get(oceanPaths.standard), now()),
      defer(error) {
        if (error?.cooldownPath !== oceanPaths.standard || limitScope(error, 'detail', 1) !== 'readPath' ||
            !permitted()) throw error;
        // 立即登记共享路径退避，当前户继续读取能独立核实的明细。
        handleFailure(error, [], 'detail', now(), false);
      },
    };
    const room = materialRoom(data, startedAt, day, null);
    if (!room) return read(() => signal ? ocean.detail(accountId, day, undefined, signal, handles, policy) :
      ocean.detail(accountId, day), permitted);
    const revision = watchRevision;
    const latest = Math.min(directory.renewAt, startedAt + detailBudgetMs) - materialReserveMs;
    const deadline = performance.now() + detailBudgetMs - materialReserveMs;
    let active = true;
    function claimMaterialRecheck() {
      if (!active) return false;
      active = false;
      const at = now();
      if (permitted && !permitted() || !Number.isSafeInteger(at) || at < startedAt || at > latest || performance.now() > deadline ||
          at < nextMaterialRecheckAt || scope !== directoryRevision || revision !== watchRevision ||
          !available(at) || beijingDay(at) !== day || throttle.checkedAt > at || limits.detail?.checkedAt > at ||
          waiting(throttle, at) || waiting(limits.detail, at) || store.verifiedAt() !== directory.at) return false;
      const current = store.data(accountId);
      if (!current || current.detail.at !== data.detail.at || current.awemes.at !== data.awemes.at ||
          !materialRoom(current, at, day, room)) return false;
      nextMaterialRecheckAt = at + materialRecheckMs;
      return true;
    }
    return read(() => signal ? ocean.detail(accountId, day, claimMaterialRecheck, signal, handles, policy) :
      ocean.detail(accountId, day, claimMaterialRecheck), permitted).finally(() => { active = false; });
  }

  async function collect(accounts, kind, day) {
    const scope = directoryRevision, watches = watchRevision;
    const streak = kind === 'rooms' ? roomStreak : detailStreak;
    const startedAt = now();
    const [account] = accounts, {accountId, data} = account;
    const ids = accounts.map(row => row.accountId);
    const version = selectionVersion, signal = capture?.signal;
    const permitted = selected && (() => {
      const at = now();
      if (signal.aborted || version !== selection.version() || scope !== directoryRevision ||
          !available(at) || at < startedAt || beijingDay(at) !== day) return false;
      if (kind === 'awemes') return account.required || account.refreshAwemes && awemeRefresh.get(accountId) === 'pending';
      if (kind === 'rooms') return account.selectedAwemes.size > 0 && hasAwemes(data, at) && !data.awemes.limited;
      return accounts.every(row => collecting(row, at, day));
    });
    let result, complete = false;
    try {
      if (kind === 'cost') result = costRows(await read(() => signal ? ocean.costs(ids, day, signal) : ocean.costs(ids, day), permitted), ids);
      if (kind === 'awemes') result = await read(() => !account.required && ocean.refreshAwemes ?
        ocean.refreshAwemes(accountId) : ocean.awemes(accountId), permitted);
      if (kind === 'rooms') result = await read(() => selected ?
        ocean.rooms(accountId, [...account.selectedAwemes], day, signal, undefined, account.manualAwemeIds) :
        ocean.rooms(accountId, data.awemes.rows.map(row => row.awemeId), day), permitted);
      if (kind === 'detail') result = await readDetail(account, day, startedAt, scope, permitted, signal);
      const at = now();
      if (scope !== directoryRevision || !available(at) || beijingDay(at) !== day || permitted && !permitted()) return;
      if (selected && watches === watchRevision && (kind === 'rooms' || kind === 'cost') &&
          recent(startedAt, at, kind === 'rooms' ? liveMs : costMs)) {
        for (const row of accounts) joinRefresh(row, at, day, version);
      }
      const saved = store.atomic(() => {
        const limit = kind === 'detail' && partialLimit(result);
        if (limit) {
          const issue = result.taskLimit ? 'tasksReport' : 'materialsLimit';
          if (!(limit instanceof OceanRateLimitError) || result.partial !== true ||
              !Array.isArray(result.issues) || !result.issues.includes(issue)) throw limit;
          handleFailure(limit, accounts, kind, at, false);
        }
        if (kind === 'detail') {
          const reading = currentDetailRead(accountId, at);
          // 补采到达时若已复用旧素材，仍保留新版本，下一轮独立强刷。
          if (reading?.refresh &&
              result.settingsAt === startedAt && result.materialsAt === startedAt) account.revision = reading.refresh.revision;
          if (store.supersededDetail(account)) return false;
        }
        for (const row of accounts) {
          row.data = store.data(row.accountId);
          if (!row.data) {
            row.removed = true;
            continue;
          }
          if (selected && kind !== 'awemes') {
            Object.assign(row, selected.project(row, at, day));
            if (kind === 'rooms' ? !row.selectedAwemes.size : !collecting(row, at, day)) continue;
          }
          const previous = kind === 'rooms' && row.data.rooms;
          const value = kind === 'cost' ? result.get(row.accountId) : result;
          if (adClosure && kind === 'rooms' && !selected) row.pendingClosure = adClosure.pendingClosure;
          updateAccount(store, row, kind, value, at, day, !!orders || !!adClosure);
          if (selected && kind === 'rooms') selected.updated(row, previous, at, day);
          const empty = hasAwemes(row.data, at) && !row.data.awemes.rows.length && !row.manualAwemeIds?.size;
          const idle = selected && kind === 'rooms' && !row.liveAwemes.size;
          const mask = requestMask(kind) | (empty ? flags.rooms | flags.verifiedDetail : 0) |
            (idle ? refreshMask | flags.watch | flags.verifiedDetail : 0);
          store.save(row, mask);
          if (adClosure && kind === 'rooms' && selected) adClosure.capture([row], at);
          if (selected) {
            row.pending &= ~mask;
            if (kind === 'awemes') Object.assign(row, selected.project(row, at, day));
          }
        }
        return true;
      });
      if (!saved) return;
      if (!account.removed && (kind === 'detail' || kind === 'rooms' &&
          account.data.rooms.rows.some(room => room.status === 'PAUSE' || !orders && room.status === 'LIVING'))) {
        onReading?.(kind, accountId);
      }
      if (kind === 'awemes') {
        const verified = !account.removed && !account.data.awemes.limited && hasAwemes(account.data, at);
        if (verified && account.required) cachedAwemes.set(accountId, startedAt);
        finishAwemeRefresh(accountId, verified);
      }
      if (kind === 'rooms' && !account.removed && !result.failedManualAwemeIds?.length && at >= startedAt &&
          at < directory.renewAt && hasAwemes(account.data, at) && valid(account.data.rooms, at, day)) {
        complete = true;
        recoverRooms(streak, startedAt, at);
      }
      if (kind === 'detail' && !account.removed && at >= startedAt && completeDetail(account.data.detail, at, day)) {
        complete = true;
        recoverDetail(streak, startedAt);
      }
      if (!account.removed && at > startedAt && (complete || kind !== 'rooms' && (kind !== 'detail' || ocean.readStats))) {
        recordDuration(kind, at, day, at - startedAt, accountId, false);
      }
    } catch (error) {
      if (error?.code === 'ERR_SQLITE_ERROR') throw error;
      const failedAt = now();
      if (!signal?.aborted && !error?.cancelled && (error instanceof OceanDeadlineError ||
          error instanceof OceanRequestTimeout || error?.status === 504)) {
        recordDuration(kind, failedAt, day, Math.max(1, failedAt - startedAt), accountId, true);
      }
      if (scope === directoryRevision && available(now()) && (!permitted || permitted())) {
        const verify = (kind === 'detail' || kind === 'rooms') && error instanceof OceanAwemeChangeError ||
          kind === 'detail' && error instanceof OceanRateLimitError && error.cooldownPath === oceanPaths.awemes;
        handleFailure(error, accounts, verify ? 'awemes' : kind, now(), false);
        if (verify || kind === 'awemes') finishAwemeRefresh(accountId, false);
        if (selected) for (const row of accounts) {
          if (!row.removed) Object.assign(row, selected.project(row, now(), day));
        }
      }
    } finally {
      if (kind === 'detail') {
        detailReads.delete(accountId);
        if (!complete) detailStreak = {successes: 0};
      }
      if (kind === 'rooms' && !complete) roomStreak = {successes: 0};
    }
  }

  function track(task, finish) {
    const job = task.catch(error => { backgroundError ??= error; }).finally(() => {
      jobs.delete(job);
      finish();
    });
    jobs.add(job);
  }

  function start({batch, kind, base}, day) {
    const mask = flags[kind];
    for (const row of batch) {
      row.started |= mask;
      row.busy |= mask;
      busy.set(row.accountId, (busy.get(row.accountId) ?? 0) | mask);
    }
    inFlight[kind]++;
    if (kind === 'rooms') inFlight.hotRooms = base <= rank.live ? Math.min(concurrency, inFlight.hotRooms + 1) : 0;
    track(collect(batch, kind, day), () => {
      for (const row of batch) {
        row.busy &= ~mask;
        const rest = busy.get(row.accountId) & ~mask;
        if (rest) busy.set(row.accountId, rest);
        else busy.delete(row.accountId);
      }
      inFlight[kind]--;
    });
  }

  async function collectOrders(groups, queries, batch, day, sent) {
    const scope = directoryRevision, generation = roster?.version(), watches = watchRevision;
    const verifiedAt = store.verifiedAt();
    const version = selectionVersion, signal = capture?.signal;
    const permitted = selected && (() => !signal.aborted && version === selection.version() &&
      scope === directoryRevision && groups.every(group => selectedOrders(group, busy, now(), day)));
    const {samples} = batch;
    const cutoffs = samples.map((sample, i) => queries[i].to === null ? sample?.through ?? null : null);
    const reply = await read(() => roster ? orders(queries, signal, samples.some(Boolean) ? cutoffs : undefined, roster) :
      samples.some(Boolean) ? orders(queries, signal, cutoffs) : signal ? orders(queries, signal) : orders(queries),
    permitted).catch(error => {
      if (!lifetime.signal.aborted && !signal?.aborted) onOrderFailure?.(error?.status, queries);
      return null;
    });
    const at = now();
    if (!available(at) || scope !== directoryRevision || at < batch.startedAt || beijingDay(at) !== day ||
        signal?.aborted || watches !== watchRevision || reply?.company != null && reply.company !== 'orgalpha' ||
        Array.isArray(reply?.rows) && reply.rows.some(row => row?.company != null && row.company !== 'orgalpha')) return;
    const result = store.atomicSnapshot(rows => {
      if (generation !== roster?.version() || version !== selection?.version() ||
          !isDeepStrictEqual(directory.scope, collectionScope()) || verifiedAt !== store.verifiedAt()) return;
      recordOrderDuration(at, day, at - batch.startedAt);
      const current = snapshotGroups(selected ? selected.accounts(rows, at) : rows, at);
      const updated = orderUpdates(sent, current, groups);
      if (!updated || selected && !updated.every(group => selectedOrders(group, busy, at, day))) return;
      roster?.candidates(reply);
      return {current, reusable: saveOrders(store, updated, reply, at, samples)};
    });
    if (!result) return;
    if (result.reusable) orderSampling.confirm(batch, reply, result.current, at, day, scope);
    if (groups.some(group => group.query.to === null)) onReading?.('orders');
  }

  function startSettlement(at, day, join, timing) {
    const queue = adClosure || roster;
    if (!queue || limits.rooms?.retryAt > at || selected && join || !timing.canStart('rooms', at, inFlight.rooms)) return;
    const row = queue.due(at, selected?.requested());
    if (!row) return;
    const scope = directoryRevision, version = selectionVersion, signal = capture?.signal;
    const current = () => scope === directoryRevision && available(now()) && day === beijingDay(now()) &&
      !signal?.aborted && version === selection?.version();
    const io = {
      join, available: current,
      accounts: () => accountsAt(now()),
      groups: () => groupsAt(now()),
      async rooms(accountId, ids, date, verifyBoundary) {
        const start = now(), data = store.data(accountId);
        const projected = selected && data && selected.project({accountId, data}, start, day);
        const permitted = projected?.selectedAwemes;
        if (!data || !hasAwemes(data, start) || !ids.every(id => permitted ? permitted.has(id) :
          data.awemes.rows.some(item => item.awemeId === id))) {
          throw forbidden();
        }
        const until = Math.max(throttle.retryAt ?? 0, roomRetryAt(accountId, data, start, limits, cachedAwemes));
        if (until > start) return {retryAt: until};
        if (!timing.canStart('rooms', start, 0)) return {retryAt: timing.renewAt};
        try {
          const rows = await read(() => ocean.rooms(accountId, ids, date, signal, verifyBoundary, projected?.manualAwemeIds), current);
          if (rows.failedManualAwemeIds?.length) throw new Error('手选抖音号场次尚未核实');
          return {rows};
        } catch (error) {
          const time = now();
          if (!current()) throw error;
          roomStreak = {successes: 0};
          if (error instanceof OceanAccessError || denied(error)) failDirectory(error, time);
          else if (rateLimited(error)) {
            const retryAt = handleFailure(error, [{accountId, revision: -1}], 'rooms', time, true);
            if (retryAt > time) return {retryAt};
          }
          throw error;
        }
      },
      orders: queries => read(() => orders(queries, signal, undefined, roster), current),
      nextScanAt: (queries, time) => nextOrderScanAt?.(queries, time, roster) ?? time,
      candidates: roster?.candidates,
    };
    track(queue.recover(row, io), () => {});
  }

  function orderBatch(groups, at) {
    const due = dueOrders(groups, at, directory.renewAt);
    if (!due.length) return;
    const queries = due.map(({query, room, entries}) => roomQuery(roster ? room : null, query, entries));
    if (nextOrderScanAt?.(queries, at, roster) > at) {
      // 跨日补查可能需要额外扫描，在播仍可使用已覆盖当日的快照。
      if (!selected || !queries.some(query => query.to !== null)) return;
      const live = due.filter(group => group.query.to === null);
      const current = queries.filter(query => query.to === null);
      if (current.length && nextOrderScanAt(current, at, roster) <= at) return {groups: live, queries: current};
      return;
    }
    return {groups: due, queries};
  }

  function reserveOrders(batch) {
    orderAccounts.clear();
    if (!batch) return;
    for (const {entries} of batch.groups) {
      if (entries.some(({account}) => account.pending & flags.rooms)) continue;
      for (const {account} of entries) orderAccounts.add(account.accountId);
    }
  }

  function ordersReady() {
    if (!orderAccounts.size) return false;
    for (const [id, mask] of busy) if (mask & (flags.rooms | flags.awemes) && orderAccounts.has(id)) return false;
    return true;
  }

  function startOrders(at, day, timing) {
    const accounts = accountsAt(at);
    if (roster && accounts.some(row => row.data.rooms.midnight?.length)) roster.capture(accounts, [], at);
    const snapshot = snapshotGroups(accounts, at);
    const all = selected ? snapshot.filter(group => selectedOrders(group, busy, at, day)) : snapshot;
    orderSampling.observe(all, at, day, directoryRevision);
    const due = orderBatch(all, at);
    if (orderAccounts.size) reserveOrders(due);
    if (!due) return startSettlement(at, day, false, timing);
    const {groups, queries} = due;
    const batch = orderSampling.begin(all, groups, at);
    readingOrders = true;
    track(collectOrders(groups, queries, batch, day, snapshot), () => {
      readingOrders = false;
      orderAccounts.clear();
    });
    if (outstanding < concurrency) startSettlement(at, day, true, timing);
  }

  async function round() {
    if (roomStreak.successes && now() < roomStreak.at) roomStreak = {successes: 0};
    if (closed() || waiting(throttle, now())) return;
    await syncDirectory();
    selectionChanged();
    const at = now(), day = beijingDay(at);
    const {renewAt} = directory;
    // 核验期间可能再次改选。保留原目录供已有场次续约，待新户集合确认后再发起采集。
    if (!available(at) || at >= renewAt || waiting(throttle, at) || !isDeepStrictEqual(directory.scope, collectionScope())) return;
    const timing = collectionTiming(readSamples, at, day, renewAt, directory.duration, ocean.readStats?.().paths, previousDetailAt);
    const snapshot = accountsAt(at);
    // 同场轮询跨轮排队时，先让到期订单关联户的场次和授权请求收尾，实际核单前再查一遍完整性。
    if (selected && orders && !readingOrders && (orderAccounts.size || inFlight.rooms || inFlight.awemes)) {
      reserveOrders(orderBatch(snapshotGroups(snapshot, at), at));
    }
    if ((adClosure || roster && orders) && snapshot.some(row => row.data.rooms.day !== day && row.data.rooms.rows.length)) {
      if (adClosure) adClosure.capture(snapshot, at);
      else roster.capture(snapshot, [], at);
    }
    const accounts = [];
    for (const row of snapshot) {
      const refreshAwemes = awemeRefresh.get(row.accountId) === 'pending';
      const required = requiresAwemes(row);
      if (refreshAwemes || required) accounts.push({...row, required, refreshAwemes, directRefresh: directRefresh.has(row.accountId)});
    }
    const next = schedule(accounts, busy, at, day, roster?.names(at) ?? names, timing, limits, detailLimits,
      cachedAwemes, managedAccounts, selected, monitoredAccounts);
    const watches = watchRevision, version = selectionVersion;
    let ordered = readingOrders || !orders && !adClosure;
    const continuing = jobs.size > 0;
    // 慢请求跨轮仍占用并发名额和本户任务，其他户可使用已释放的名额。
    let timer, elapsed = false;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { elapsed = true; resolve(); }, roundBudgetMs);
    });
    try {
      while (!elapsed && !backgroundError && watches === watchRevision && version === selection?.version()) {
        const time = now();
        if (!available(time) || time >= renewAt || beijingDay(time) !== day || waiting(throttle, time)) break;
        if (!ordered && orders && outstanding < concurrency && (selected ? ordersReady() : continuing)) {
          startOrders(time, day, timing);
          ordered = true;
        }
        const task = outstanding < concurrency && next(time, inFlight, orderAccounts);
        if (task) {
          const startedAt = now();
          if (task.kind === 'detail') previousDetailAt = startedAt;
          timing.started?.(task.kind, startedAt);
          start(task, day);
          continue;
        }
        if (!ordered && outstanding < concurrency && jobs.size === inFlight.detail) {
          if (adClosure) startSettlement(time, day, false, timing);
          else startOrders(time, day, timing);
          ordered = true;
        }
        if (!jobs.size) break;
        await Promise.race([...jobs, deadline]);
      }
      if (roster && orders && available(now()) && version === selection?.version()) {
        const stamp = now();
        const rows = accountsAt(stamp);
        roster.capture(rows, snapshotGroups(rows, stamp), stamp);
      }
      if (adClosure && !selected && available(now())) {
        const stamp = now();
        adClosure.capture(accountsAt(stamp), stamp);
      }
      if (backgroundError) {
        const error = backgroundError;
        backgroundError = undefined;
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function tick() {
    running ??= round().finally(() => { running = null; });
    return running;
  }

  return {
    resources: () => ({...store.cacheStats(), ...windowSource.stats()}),
    settings, snapshot, health, tick, invalidate, replaceGrants, selectionChanged, requestAwemeRefresh, awemeRefreshStatus, awemeBatchAt,
    adClosure,
    rejectDirectory(error) {
      if (ready && !closed()) failDirectory(error, now());
    },
    watch: (deviceId, allowedIds, accountIds) => change(deviceId, allowedIds, accountIds, flags.watch),
    refresh: (deviceId, allowedIds, accountIds, options) =>
      change(deviceId, allowedIds, accountIds, options?.verifiedManaged === true ? flags.verifiedDetail : refreshMask,
        options?.coalesce === true && options.verifiedManaged !== true),
    managedLoad, roomTiming,
    close() {
      lifetime.abort();
      capture?.abort();
      orderSampling.clear();
      for (const id of awemeRefresh.keys()) finishAwemeRefresh(id, false);
      return Promise.allSettled([running, unverifiedGrant, ...jobs]);
    },
  };
}
