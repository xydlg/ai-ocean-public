import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {orderSnapshotSince} from '../distribution/orders.mjs';
import {validReportId} from '../observation/api-daily.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {label} from './ocean-data.mjs';
import {isAccountId} from './server-config.mjs';
import {count, currentRoomReceipt, recent, reportIdentities, roomEditionSpend, roomSpendSample} from './center-reports.mjs';
import {adPeakFor, dayMs, freshMs, liveAdPeaks} from './center-store.mjs';

const states = new Set(['LIVING', 'PAUSE', 'PREPARING', 'END']);
export const awemeTtlMs = 30 * 60_000;
const orderTtlMs = 10 * 60_000;
const orderRefreshMs = 80_000;
const closedRefreshMs = 3 * orderRefreshMs;
const orderBatchSize = 64;
const orderRoundMs = 1_000;
const maxOrderReserveMs = 10_000;
const maxPendingReports = 4096;
const time = value => count(value) && value <= 8_640_000_000_000_000;
const keyOf = ({name, from, to}) => JSON.stringify([name, from, to]);
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const invalid = () => new Error('直播场次回执无效');
const hasReportRegression = room => room.reportRegressed || count(room.reportPeakFen);
const selected = (account, id) => account.selectedAwemes === undefined || account.selectedAwemes.has(id) &&
  (!account.requestedAccountsByAweme || account.requestedAccountsByAweme.get(id)?.has(account.accountId));
export const hasAwemes = (data, now) => recent(data.awemes.at, now, awemeTtlMs) && !data.awemes.failures;
export const localSpendAt = Symbol('orgalpha.localSpendAt');

export function selectedIdentities(account) {
  const rows = reportIdentities(account);
  return account.selectedAwemes === undefined ? rows : rows.filter(row => selected(account, row.awemeId));
}

function requiredThrough({query, entries}) {
  if (query.to !== null || entries?.[0]?.account?.selectedAwemes === undefined) return query.to ?? query.from;
  return entries.reduce((since, {room}) => Math.max(since, room.liveSince ?? 0), query.from);
}

export function roomQuery(room, query, entries) {
  const request = {...query};
  if (room) Object.defineProperty(request, Symbol.for('orgalpha.orderRoom'), {value: room.roomId});
  // 关联户重新确认在播后需要新快照，实单仍从原开播时刻累计。
  const since = requiredThrough({query, entries});
  if (query.to === null && since > query.from) Object.defineProperty(request, orderSnapshotSince, {value: since});
  return request;
}

export function missingLinks(assignment, directory) {
  if (assignment?.source !== 'admin') return [];
  return assignment.accountIds.filter(accountId =>
    !assignment.awemeIds.some(id => directory.get(accountId)?.has(id)));
}

export function unrelatedDirectory(account, room, assignment, at, resolve) {
  if (!assignment || !assignment.orderName || !resolve) return false;
  const {data, accountId, addedAt} = account;
  const explicit = assignment.source === 'admin';
  if (explicit && assignment.accountIds.includes(accountId)) return false;
  if (!explicit && (!data.awemes.failures || !recent(data.awemes.at, at, awemeTtlMs) ||
      !time(addedAt) || data.awemes.at < addedAt || !time(data.awemes.checkedAt) ||
      data.awemes.checkedAt > at || data.awemes.at > data.awemes.checkedAt)) return false;
  if (data.rooms.rows.some(row => row.roomId === room.roomId || assignment.awemeIds.includes(row.awemeId))) return false;
  return !data.awemes.rows.some(identity => {
    if (assignment.awemeIds.includes(identity.awemeId)) return true;
    const owner = resolve({...identity, startedAt: room.startedAt}, at);
    return owner?.orderName === assignment.orderName ||
      assignment.orderAnchorId && owner?.orderAnchorId === assignment.orderAnchorId;
  });
}

function today(room, midnight) {
  if (room.endedAt !== null) return room.endedAt > midnight;
  if (room.status === 'END') return room.startedAt !== null && room.startedAt >= midnight;
  return room.status !== 'PREPARING' || room.startedAt === null || room.startedAt >= midnight;
}

export function roomRows(rows, account, at, includeMidnight) {
  return roomReport(rows, account, at, includeMidnight).rows;
}

export function roomReport(rows, account, at, includeMidnight) {
  if (!Array.isArray(rows) || rows.length > 4096 ||
      includeMidnight && rows.previousClosures !== undefined && !Array.isArray(rows.previousClosures)) throw invalid();
  const {data, accountId} = account;
  const failed = rows.failedManualAwemeIds;
  if (failed !== undefined && !Array.isArray(failed)) throw invalid();
  const missing = failed && new Set(failed);
  if (missing && (missing.size !== failed.length ||
      !Array.from(missing).every(id => account.manualAwemeIds?.has(id) && selected(account, id)))) throw invalid();
  const handles = new Map(reportIdentities(account).map(row => [row.awemeId, row.name]));
  const previous = new Map(data.rooms.rows.filter(room => selected(account, room.awemeId)).map(room => [room.roomId, room]));
  const reports = new Map(data.rooms.priorReports?.map(report => [report.roomId, report]));
  const adPeaks = liveAdPeaks(account, at);
  const midnight = beijingMidnight(beijingDay(at));
  const windows = new Map();
  function remember(room, observedAt) {
    const {roomId, anchorId, awemeId, startedAt, endedAt, name} = room;
    if (observedAt > at || !handles.has(awemeId) || !selected(account, awemeId)) return;
    if (!(endedAt > midnight - dayMs && endedAt <= midnight)) return;
    windows.set(roomId, {roomId, anchorId, awemeId, startedAt, endedAt, observedAt, name: label(name) ?? handles.get(awemeId)});
  }
  if (includeMidnight) {
    for (const room of data.rooms.orderWindows ?? []) remember(room, room.observedAt);
    if (!account.selectedAwemes) {
      for (const room of data.rooms.midnight ?? []) remember(room, room.observedAt);
      if (data.rooms.at < midnight) for (const room of data.rooms.rows) remember(room, room.observedAt);
    }
  }
  if (includeMidnight && rows.previousClosures?.length) {
    if (rows.length + rows.previousClosures.length > 4096 ||
        rows.previousClosures.some(row => row?.status !== 'END' || !time(row.endedAt) ||
          row.endedAt < midnight - dayMs || row.endedAt >= midnight)) throw invalid();
    rows = rows.concat(rows.previousClosures.filter(row => selected(account, row.awemeId)));
  }
  const result = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalid();
    const {roomId, anchorId, awemeId, startedAt, endedAt, status, reportedSpendFen, reportedPaid} = row;
    if (!validReportId(roomId) || anchorId !== null && !validReportId(anchorId) ||
        row.accountId !== undefined && row.accountId !== accountId || !handles.has(awemeId) || missing?.has(awemeId) ||
        !states.has(status) ||
        row.company !== undefined && row.company !== 'orgalpha' || reportedSpendFen !== undefined && !count(reportedSpendFen) ||
        reportedPaid !== undefined && !count(reportedPaid) ||
        startedAt !== null && (!time(startedAt) || startedAt > at) ||
        endedAt !== null && (status !== 'END' || !time(endedAt) || endedAt > at || endedAt <= startedAt)) throw invalid();
    if (!selected(account, awemeId)) continue;
    let prior = previous.get(roomId);
    const effectiveStart = account.selectedAwemes && status !== 'END' ? startedAt : startedAt ?? prior?.startedAt ?? null;
    const saved = reports.get(roomId) ?? (data.rooms.selection === account.selectionStamp ? prior?.priorReport : undefined);
    const baseline = saved && saved.anchorId === anchorId && saved.awemeId === awemeId &&
      saved.startedAt === effectiveStart ? saved : undefined;
    const boundary = includeMidnight && (account.selectedAwemes || account.pendingClosure) && endedAt !== null &&
      endedAt >= midnight - dayMs && endedAt <= midnight;
    const recorded = (boundary || status === 'END' && endedAt > midnight && !prior) && account.pendingClosure?.(account, row, at);
    // 平台下播时间精确到秒，中心观测时间精确到毫秒。
    const previousClose = boundary && (saved ? startedAt !== null && baseline && baseline.observedAt >= midnight - dayMs &&
      (baseline.endedAt ? baseline.endedAt === endedAt :
        Math.floor(baseline.observedAt / 1000) <= Math.floor(endedAt / 1000)) : recorded);
    if (!today(row, midnight) && !(includeMidnight && (endedAt === midnight || previousClose))) {
      // 未登记的昨日房间只作订单判重，不作为下播回执触发补账。
      if (includeMidnight) remember(row, at);
      continue;
    }
    if (prior && (prior.awemeId !== awemeId || prior.anchorId !== anchorId ||
        prior.startedAt !== null && startedAt !== null && prior.startedAt !== startedAt ||
        prior.endedAt !== null && endedAt !== null && prior.endedAt !== endedAt)) throw invalid();
    if (prior?.status === 'END' && status === 'LIVING' && !startedAt) continue;
    if (account.selectedAwemes && prior?.startedAt === null) prior = undefined;
    const name = label(row.name) ?? handles.get(awemeId);
    const room = {roomId, anchorId, awemeId, name, status, startedAt: effectiveStart,
      endedAt: endedAt ?? prior?.endedAt ?? null, observedAt: at, orders: prior?.orders ?? null};
    if ((status === 'PAUSE' || status === 'END') && room.endedAt === null) {
      const lastLiveAt = prior?.status === 'LIVING' && prior.startedAt ? prior.observedAt :
        prior?.lastLiveAt ?? baseline?.lastLiveAt;
      if (lastLiveAt != null) room.lastLiveAt = lastLiveAt;
      const lastOpenAt = prior?.status === 'PAUSE' ? prior.observedAt : prior?.lastOpenAt ?? baseline?.lastOpenAt;
      if (status === 'END' && lastOpenAt != null) room.lastOpenAt = lastOpenAt;
    }
    if (boundary && recorded?.seal) room.probeComplete = true;
    if (room.endedAt !== null && room.endedAt <= room.startedAt) throw invalid();
    const historical = adPeakFor(adPeaks, room);
    const previousReport = prior?.startedAt === effectiveStart ? prior : undefined;
    const last = previousReport?.reportedSpendFen ?? previousReport?.lastReportedSpendFen;
    const peak = Math.max(last ?? 0, previousReport?.reportPeakFen ?? 0, previousReport?.adPeakFen ?? 0,
      baseline?.peak ?? 0, historical?.fen ?? 0, recorded?.peakFen ?? 0);
    // 只有本轮返回有效金额时才沿用同户同场的峰值，漏报不补数、不续期。
    if (count(reportedSpendFen)) {
      room.reportedSpendFen = Math.max(reportedSpendFen, peak);
      if (reportedSpendFen < peak) room.rawReportedSpendFen = reportedSpendFen;
    } else if (count(last)) room.lastReportedSpendFen = Math.max(last, peak);
    else if (baseline) room.priorReport = baseline;
    if (prior?.hadPositiveSpend || peak > 0) room.hadPositiveSpend = true;
    const comparisonAt = prior?.observedAt ?? baseline?.observedAt;
    const comparisonFen = prior?.rawReportedSpendFen ?? last ?? baseline?.last;
    if (at < comparisonAt || at === comparisonAt && count(comparisonFen) && reportedSpendFen !== comparisonFen) {
      room.reportRegressed = true;
    }
    if (count(reportedPaid)) room.reportedPaid = reportedPaid;
    const paidPeak = Math.max(prior?.reportPeakPaid ?? 0, prior?.reportedPaid ?? 0, historical?.paid ?? 0);
    if (paidPeak > 0 && (!count(reportedPaid) || reportedPaid < paidPeak)) room.reportPeakPaid = paidPeak;
    if (historical?.at > at || historical?.at === at &&
        (count(historical.paid) && historical.paid !== reportedPaid ||
         count(historical.fen) && historical.fen !== room.reportedSpendFen) || prior?.observedAt === at &&
        (prior.paidConflict || count(prior.reportedPaid) && reportedPaid !== prior.reportedPaid)) {
      room.paidConflict = true;
    }
    if (room.orders?.basis && (!count(reportedSpendFen) || hasReportRegression(room) ||
        prior.endedAt !== null && last !== room.reportedSpendFen)) {
      room.orders = {...room.orders};
      delete room.orders.basis;
    }
    if (result.has(roomId) && !isDeepStrictEqual(result.get(roomId), room)) throw invalid();
    result.set(roomId, room);
  }
  for (const room of previous.values()) {
    if (room.status !== 'END' || !handles.has(room.awemeId) || !today(room, midnight)) continue;
    const current = result.get(room.roomId);
    if (current?.status === 'END') continue;
    const resumed = account.selectedAwemes && room.endedAt === null && current?.status === 'LIVING' &&
      current.anchorId && current.startedAt && current.observedAt > room.observedAt;
    if (!resumed) result.set(room.roomId, room);
  }
  if (windows.size) for (const id of result.keys()) windows.delete(id);
  if (result.size > 4096 || windows.size > 4096) throw invalid();
  return {rows: [...result.values()], ...(windows.size && {orderWindows: [...windows.values()]}),
    ...(failed?.length && {failedManualAwemeIds: [...failed]})};
}

function combine(entries) {
  const facts = entries.map(entry => entry.room);
  const latest = facts.reduce((a, b) => {
    if (a.status === 'END' && b.status !== 'END') return a;
    if (b.status === 'END' && a.status !== 'END') return b;
    return b.observedAt > a.observedAt ? b : a;
  });
  const {roomId, status, observedAt} = latest;
  let conflict = false;
  const unique = key => {
    const values = new Set(facts.map(row => row[key]).filter(value => value !== null));
    conflict ||= values.size > 1;
    return values.size === 1 ? [...values][0] : null;
  };
  const room = {roomId, anchorId: unique('anchorId'), awemeId: unique('awemeId'), name: unique('name'),
    status, startedAt: unique('startedAt'), endedAt: unique('endedAt'), observedAt};
  return {room, entries, conflict, mixed: facts.some(fact => fact.status !== status)};
}

export function orderName(room, names) {
  const value = names === undefined ? room.name :
    names && room.awemeId && Object.hasOwn(names, room.awemeId) ? names[room.awemeId] : null;
  if (typeof value !== 'string' || value.length > 120 || label(value) !== value) return null;
  if (names !== undefined && (!/\p{L}/u.test(value) || /[\p{Zl}\p{Zp}*＊﹡∗×●•…]/u.test(value))) return null;
  return value;
}

export function createOrderBinding({orderNames, orderAnchorIds}) {
  const names = orderNames === undefined ? undefined : {...orderNames};
  const byName = orderAnchorIds === undefined ? null : new Map();
  for (const [id, name] of Object.entries(orderAnchorIds ?? {})) {
    if (!isAccountId(id) || typeof name !== 'string' || byName.has(name)) {
      throw new Error('订单主播编号与完整姓名须一一对应');
    }
    byName.set(name, id);
  }
  return Object.freeze(room => {
    const name = orderName(room, names);
    return digest(['td-order-binding-v1', names === undefined, byName !== null, name, byName?.get(name) ?? null]);
  });
}

export function roomGroups(accounts, at, names, orderBinding) {
  return groupRooms(accounts, at, names, orderBinding, null);
}

export function createSnapshotGroups(names, orderBinding) {
  let current;
  return (accounts, at) => {
    if (!Object.isFrozen(accounts)) throw new TypeError('只读场次分组须使用冻结的账户列表');
    const revision = orderBinding?.version?.();
    if (current?.accounts === accounts && current.revision === revision && current.at <= at && at < current.until) {
      current.at = at;
      return current.groups;
    }
    const version = {accounts, at, revision};
    const groups = groupRooms(accounts, at, names, orderBinding, version);
    for (const group of groups) {
      for (const entry of group.entries) Object.freeze(entry);
      Object.freeze(group.entries);
      Object.freeze(group.room);
      if (group.overlapRooms) Object.freeze(group.overlapRooms);
      if (group.query) Object.freeze(group.query);
      Object.freeze(group);
    }
    version.groups = Object.freeze(groups);
    current = version;
    return version.groups;
  };
}

function requestedAccounts(accounts) {
  if (accounts[0]?.requestedAccountsByAweme) return accounts[0].requestedAccountsByAweme;
  let requested;
  for (const account of accounts) {
    const ids = account.requestedAwemes ?? account.selectedAwemes;
    if (ids === undefined) continue;
    requested ??= new Map();
    for (const id of ids) {
      if (!requested.has(id)) requested.set(id, new Set());
      requested.get(id).add(account.accountId);
    }
  }
  return requested;
}

function orderKeys(name, orderAnchorId) {
  const keys = name ? ['name:' + name] : [];
  if (orderAnchorId) keys.push('id:' + orderAnchorId);
  return keys;
}

function markOverlap({group}, other) {
  if (!group) return;
  group.overlap = true;
  group.query = null;
  if (group.room.status === 'END' && group.room.endedAt) {
    (group.overlapRooms ??= {})[other.roomId] = other;
  }
}

function streamKeys(room) {
  const keys = [];
  if (room.awemeId) keys.push('aweme:' + room.awemeId);
  if (room.anchorId) keys.push('anchor:' + room.anchorId);
  return keys;
}

function markAdConflict({group}) {
  if (group) group.adConflict = true;
}

// 订单主播冲突须在设备过滤前判定，防止不同设备分别计入同一笔订单。
function groupRooms(accounts, at, names, orderBinding, version) {
  const bind = orderBinding ?? createOrderBinding({orderNames: names, orderAnchorIds: undefined});
  const midnight = beijingMidnight(beijingDay(at));
  if (version) version.until = Math.min(midnight + dayMs, bind.nextChange?.(at) ?? Infinity);
  function observe(stamp, ttl) {
    if (!version || !count(stamp)) return;
    // 回拨后暂不可见的回执，在原观测时刻重新参与分组。
    const next = stamp > at ? stamp : stamp + ttl;
    if (next > at) version.until = Math.min(version.until, next);
  }
  const byRoom = new Map(), history = new Map(), byIdentity = new Map();
  const linkedCounts = new Map();
  const unchecked = new Map();
  const unknown = new Map();
  const present = new Map();
  const requested = requestedAccounts(accounts);
  function markUnchecked(identity, since) {
    const assignment = bind.resolve?.(identity, at);
    const name = bind.resolve ? assignment?.orderName : orderName(identity, names);
    for (const key of ['aweme:' + identity.awemeId, ...orderKeys(name, assignment?.orderAnchorId)]) {
      unchecked.set(key, Math.min(unchecked.get(key) ?? Infinity, since));
    }
  }
  function indexWindow(keys, window) {
    for (const key of keys) {
      if (!byIdentity.has(key)) byIdentity.set(key, []);
      byIdentity.get(key).push(window);
    }
  }
  for (const account of accounts) {
    const {data} = account;
    const wanted = account.requestedAwemes ?? account.selectedAwemes;
    if (wanted?.size === 0) continue;
    observe(data.awemes.at, awemeTtlMs);
    if (!hasAwemes(data, at) || wanted && data.awemes.limited) {
      unknown.set(account.accountId, account);
      if (wanted) for (const row of data.awemes.rows) if (wanted.has(row.awemeId)) markUnchecked(row, 0);
      continue;
    }
    const identities = selectedIdentities(account);
    const handles = new Set(identities.map(row => row.awemeId));
    present.set(account.accountId, handles);
    if (!requested) for (const id of handles) linkedCounts.set(id, (linkedCounts.get(id) ?? 0) + 1);
    observe(data.rooms.at, freshMs);
    if (!account.probeCovered && (data.rooms.failures || !recent(data.rooms.at, at, freshMs) || data.rooms.at < midnight)) {
      for (const identity of identities) markUnchecked(identity, 0);
    } else if (data.rooms.failedManualAwemeIds?.length) {
      const missing = new Set(data.rooms.failedManualAwemeIds);
      for (const identity of identities) if (missing.has(identity.awemeId)) markUnchecked(identity, 0);
    }
    // 历史回执只参与时间冲突核对。漏报期间不续期在播，复查期满仍保留已证实的重叠。
    function remember(room) {
      if (!handles.has(room.awemeId)) return;
      observe(room.observedAt, 0);
      if (room.observedAt > at) return;
      let until = room.endedAt;
      if (!until && room.lastLiveAt) {
        observe(room.lastLiveAt, freshMs);
        if (account.rechecking?.has(room.awemeId) && recent(room.lastLiveAt, at, freshMs)) {
          markUnchecked(room, room.startedAt ?? 0);
        }
      }
      if (!until && (room.lastOpenAt || room.lastLiveAt)) until = Math.max(room.lastOpenAt ?? 0, room.lastLiveAt ?? 0) + 1;
      if (!until || history.get(room.roomId)?.until >= until) return;
      history.set(room.roomId, {room, until});
    }
    data.rooms.orderWindows?.forEach(remember);
    data.rooms.midnight?.forEach(remember);
    data.rooms.priorReports?.forEach(remember);
    for (const room of data.rooms.rows) {
      if (!handles.has(room.awemeId)) continue;
      if (!today(room, midnight)) {
        remember(room);
        continue;
      }
      const closed = room.status === 'END';
      observe(room.observedAt, closed ? 0 : freshMs);
      if (room.observedAt > at) continue;
      if (!closed && (data.rooms.failures || room.observedAt < midnight ||
          !recent(room.observedAt, at, freshMs))) continue;
      if (!byRoom.has(room.roomId)) byRoom.set(room.roomId, []);
      byRoom.get(room.roomId).push({room, account});
    }
  }
  if (requested) {
    for (const [awemeId, ids] of requested) {
      if ([...ids].some(id => !present.get(id)?.has(awemeId))) markUnchecked({awemeId}, 0);
    }
  }
  const groups = [...byRoom.values()].map(combine);
  for (const {conflict, mixed, entries} of groups) {
    if (!conflict && !mixed) continue;
    for (const {room} of entries) markUnchecked(room, 0);
  }
  let earliest = Infinity;
  for (const group of groups) {
    const {room, conflict} = group;
    const ids = group.entries.map(({account}) => account.accountId);
    const assignment = bind.resolve?.({...room, accountIds: ids}, at);
    if (bind.resolve) group.binding = null;
    const name = bind.resolve ? assignment?.orderName : orderName(room, names);
    const keys = orderKeys(name, assignment?.orderAnchorId);
    const explicit = assignment?.source === 'admin';
    const unknownIds = [];
    const expected = requested?.get(room.awemeId);
    if (expected) {
      for (const id of expected) {
        if (unknown.has(id)) unknownIds.push(id);
        else if (!present.get(id)?.has(room.awemeId)) group.unlinked = true;
      }
    } else {
      for (const [id, account] of unknown) {
        if (!unrelatedDirectory(account, room, assignment, at, bind.resolve)) unknownIds.push(id);
      }
    }
    if (explicit) {
      group.assignment = assignment;
      if (!requested && missingLinks(assignment, present).some(id => !unknown.has(id))) group.unlinked = true;
      if (ids.some(id => !assignment.accountIds.includes(id))) group.outOfScope = true;
    }
    if (unknownIds.length) group.unknownIds = unknownIds;
    const missing = expected && (expected.size !== ids.length || ids.some(id => !expected.has(id)));
    if (new Set(ids).size !== ids.length || !requested && linkedCounts.get(room.awemeId) !== ids.length ||
        explicit && assignment.awemeIds.length === 1 && assignment.accountIds.length !== ids.length) group.adConflict = true;
    const changed = expected && room.status === 'END' && bind.matchesClosed?.(room, requested, group.entries) === false;
    const unverified = key => (unchecked.get(key) ?? Infinity) < (room.endedAt ?? Infinity);
    const coverageGap = !!missing || !!group.outOfScope || !!group.unlinked || !!unknownIds.length ||
      unverified('aweme:' + room.awemeId) || keys.some(unverified) || !!assignment?.awemeIds.some(id => unverified('aweme:' + id));
    group.incomplete = coverageGap || !!changed;
    if (coverageGap) group.issue = 'coverage';
    else if (!name) group.issue = 'binding';
    else if (changed) group.issue = 'closedMismatch';
    if (room.status === 'PREPARING') continue;
    earliest = Math.min(earliest, room.startedAt ?? 0);
    indexWindow([...keys, ...streamKeys(room)], {room, group, until: room.endedAt ?? Infinity});
    if (!name) continue;
    const lostCoverage = !expected && group.entries.some(entry => entry.room.orders?.coverage > group.entries.length);
    if (lostCoverage) group.issue = 'coverage';
    if (group.incomplete || conflict || lostCoverage || room.startedAt === null ||
        room.status === 'END' && room.endedAt === null) continue;
    group.query = {name, from: room.startedAt, to: room.endedAt};
  }
  for (const window of history.values()) {
    const {room} = window;
    if (window.until <= earliest || byRoom.has(room.roomId)) continue;
    const assignment = bind.resolve?.(room, at);
    const name = bind.resolve ? assignment?.orderName : orderName(room, names);
    indexWindow([...orderKeys(name, assignment?.orderAnchorId), ...streamKeys(room)], window);
  }
  for (const [key, matches] of byIdentity) {
    const mark = key.startsWith('aweme:') || key.startsWith('anchor:') ? markAdConflict : markOverlap;
    let furthest = null;
    matches.sort((a, b) => (a.room.startedAt ?? 0) - (b.room.startedAt ?? 0));
    for (const window of matches) {
      if (furthest && (window.room.startedAt ?? 0) < furthest.until) {
        mark(furthest, window.room);
        mark(window, furthest.room);
      }
      if (!furthest || window.until > furthest.until) furthest = window;
    }
  }
  for (const group of groups) {
    if (!group.query) continue;
    const {room, entries, query} = group;
    const accountIds = entries.map(({account}) => account.accountId).sort();
    const binding = bind({...room, accountIds});
    if (bind.resolve) group.binding = binding;
    group.key = digest(['td-room-orders-v2', room.roomId, room.awemeId, room.anchorId ?? null, room.startedAt,
      accountIds, keyOf(query), binding]);
    group.saved = group.entries.map(entry => entry.room.orders)
      .filter(order => order?.key === group.key && order.coverage === group.entries.length)
      .sort((a, b) => b.checkedAt - a.checkedAt)[0];
    if (requested && room.status === 'LIVING' && group.saved &&
        !entries.every(({room}) => sameOrderBatch(room.orders, group))) {
      group.saved = undefined;
    }
  }
  return groups;
}

function sameOrderBatch(orders, {saved, key, entries}) {
  return orders?.key === key && orders.coverage === entries.length && orders.checkedAt === saved.checkedAt &&
    orders.asOf === saved.asOf && orders.count === saved.count && orders.partial === saved.partial;
}

function confirmedSnapshot({saved, entries, key}, midnight, at) {
  return saved?.partial === false && saved.failures === 0 && count(saved.count) &&
    recent(saved.asOf, at, orderTtlMs) && saved.asOf >= midnight &&
    saved.refreshAt === saved.asOf + orderRefreshMs && saved.checkedAt >= saved.asOf &&
    saved.checkedAt <= at && saved.checkedAt < saved.refreshAt &&
    entries.every(({room}) => room.orders?.key === key && room.orders.checkedAt === saved.checkedAt);
}

function alignHistory(due, groups, midnight, at) {
  const stable = ({query, saved}) => saved && query.from < midnight && query.to > midnight &&
    saved.asOf - query.to >= orderRefreshMs && saved.retryAt === saved.asOf + closedRefreshMs;
  if (!due.some(stable)) return due;
  let refreshAt = 0;
  for (const group of groups) {
    if (group.query?.to !== null || group.room.status !== 'LIVING' || !confirmedSnapshot(group, midnight, at)) continue;
    refreshAt = Math.max(refreshAt, group.saved.refreshAt);
  }
  if (refreshAt <= at || refreshAt >= midnight + dayMs ||
      due.some(group => requiredThrough(group) > refreshAt - orderRefreshMs)) return due;
  // 旧快照补查历史也占一次扫描配额。只等到原复查时刻后一个周期以内的在播刷新。
  return due.filter(group => !stable(group) || !confirmedSnapshot(group, midnight, at) ||
    refreshAt > group.saved.retryAt + orderRefreshMs);
}

export function dueOrders(groups, at, renewAt) {
  const midnight = beijingMidnight(beijingDay(at));
  const eligible = groups.filter(group => {
    if (group.entries?.[0]?.account?.selectedAwemes === undefined) return true;
    const {room} = group;
    if (room.status === 'END') return !!room.anchorId && !!orderSamples(group, at);
    return room.status === 'LIVING' && room.endedAt === null && room.startedAt > 0;
  });
  const pending = eligible.filter(({query, saved}) => query &&
    (!saved || saved.checkedAt > at || saved.checkedAt < midnight || saved.retryAt <= at));
  const due = alignHistory(pending, eligible, midnight, at)
    .sort((a, b) => (a.saved?.checkedAt ?? 0) - (b.saved?.checkedAt ?? 0));
  if (!due.length) return due;
  if (due.length > orderBatchSize) {
    // 首批同时覆盖最早业务日和最新开下播时间，后续批次才能复用同一份快照。
    const earliest = due.reduce((a, b) => a.query.from <= b.query.from ? a : b);
    const latest = due.reduce((a, b) => requiredThrough(a) >= requiredThrough(b) ? a : b);
    const ordered = [...new Set([earliest, latest, ...due])];
    if (time(renewAt) && renewAt - at <= maxOrderReserveMs) {
      // 目录复核会作废跨批采样。只为新快照预留至最后一批在播，再留一轮余量。
      const lastLive = ordered.findLastIndex(group => group.query.to === null);
      const rounds = Math.ceil((lastLive + 1) / orderBatchSize) + 1;
      if (lastLive >= orderBatchSize && renewAt - at <= rounds * orderRoundMs &&
          !eligible.some(group => group.saved?.refreshAt > at && group.saved.asOf >= requiredThrough(latest) &&
            confirmedSnapshot(group, midnight, at))) return [];
    }
    return ordered.slice(0, orderBatchSize);
  }
  if (due.length === orderBatchSize) return due;
  // 新开播、下播触发新快照时，让其他在播场次共用本次观测时间。
  const through = Math.max(...due.map(({query}) => query.to ?? query.from));
  for (const group of eligible) {
    const {query, saved} = group;
    if (query?.to !== null || !saved?.refreshAt || saved.refreshAt <= saved.checkedAt || saved.failures || saved.retryAt <= at ||
        saved.checkedAt >= at || saved.asOf >= through || due.includes(group)) continue;
    due.push(group);
    if (due.length === orderBatchSize) break;
  }
  return due;
}

function retryTime(query, saved, asOf, refreshAt, at, partial) {
  const expiresAt = asOf + orderTtlMs;
  const same = saved?.asOf === asOf && !partial;
  const next = at + (query.to === null ? 30_000 : 60_000);
  if (!refreshAt) return same ? expiresAt : Math.min(next, expiresAt);
  if (refreshAt <= at) return at + 5_000;
  if (same && saved.retryAt === 0) return refreshAt;
  if (query.to !== null && !partial && asOf - query.to >= orderRefreshMs) return asOf + closedRefreshMs;
  return same ? refreshAt : Math.min(next, refreshAt);
}

export function saveOrders(store, groups, reply, at, samples) {
  if (groups.some(group => group.entries.some(({account, room}) => !selected(account, room.awemeId)))) return false;
  const {rows, asOf, partial} = reply ?? {};
  const refreshAt = count(asOf) && count(reply?.refreshAt) && reply.refreshAt === asOf + orderRefreshMs ?
    reply.refreshAt : null;
  const results = new Map();
  const valid = Array.isArray(rows) && rows.length === groups.length && recent(asOf, at, orderTtlMs) &&
    typeof partial === 'boolean';
  if (valid) for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !time(row.from) || row.to !== null && !time(row.to) ||
        typeof row.partial !== 'boolean' || !count(row.count) && !(row.partial && row.count === null)) continue;
    const key = keyOf(row);
    results.set(key, results.has(key) ? null : row);
  }
  const globalPartial = valid && partial && !rows.some(row => row?.partial === true);
  const reusable = valid && !partial && refreshAt > at && groups.every(group => {
    const row = results.get(keyOf(group.query));
    return row && !row.partial && asOf >= requiredThrough(group) && asOf >= (group.saved?.asOf ?? 0) &&
      (group.saved?.asOf !== asOf || group.saved.count === row.count);
  });
  const changed = new Set();
  for (const [index, group] of groups.entries()) {
    const {entries, key, saved, query} = group;
    const row = results.get(keyOf(query));
    const success = row && asOf >= requiredThrough(group) && asOf >= (saved?.asOf ?? 0) &&
      asOf >= (group.assignment?.recordedAt ?? 0);
    const failures = success ? 0 : Math.min(6, (saved?.failures ?? 0) + 1);
    const retryAt = success ? retryTime(query, saved, asOf, refreshAt, at, row.partial || globalPartial) :
      at + 5_000 * 2 ** (failures - 1);
    const orders = {key, checkedAt: at, retryAt, failures, coverage: entries.length,
      ...(success && refreshAt && {refreshAt}),
      asOf: success ? asOf : saved?.asOf ?? null, count: success ? row.count : saved?.count ?? null,
      partial: !success || row.partial || globalPartial};
    const sample = samples?.[index];
    const compatible = !sample?.stamp || reusable && sample.asOf === asOf && sample.stamp === sampleStamp(group, at);
    const pair = !orders.partial && compatible && pairOrders(group, sample, row, at, asOf);
    const signature = pair && basisSignature(pair, orders);
    for (const [i, {account, room}] of entries.entries()) {
      room.orders = orders;
      if (pair) {
        const {accountId, at, fen} = pair.rows[i];
        room.orders = {...orders, basis: {accountId, at, fen, count: pair.count, signature}};
      }
      changed.add(account);
    }
  }
  store.atomic(() => {
    for (const account of changed) store.save(account, 0);
  });
  return reusable;
}

function accountSpend(store, entry, room, at) {
  const {reportedSpendFen, lastReportedSpendFen} = entry.room;
  if (count(reportedSpendFen)) return {fen: reportedSpendFen, partial: false};
  const local = roomSpendSample(store, entry.account, room, at);
  // 本场累计与本地差分覆盖的时段可能重合，缺报时只保留两者中较大的已知金额。
  if (count(lastReportedSpendFen) && (local.fen === null || lastReportedSpendFen > local.fen)) {
    return {fen: lastReportedSpendFen, partial: true};
  }
  return local;
}

function reportedSpend({account, room}, session, at) {
  const {accountId, data} = account;
  const {reportedSpendFen: fen, observedAt} = room;
  if (!count(fen) || data.rooms.failures || data.rooms.at !== observedAt || !recent(observedAt, at, freshMs) ||
      room.anchorId !== session.anchorId || room.startedAt !== session.startedAt) return null;
  // 已有正消耗的日报缺行时，零值不能用于补足关联户日报。
  const {cost} = data;
  const missingDaily = cost?.value === null || cost?.failures || !recent(cost?.at, at, freshMs);
  if (fen === 0 && (room.hadPositiveSpend || missingDaily && (cost?.lastValue > 0 || count(cost?.changedAt)))) return null;
  return {accountId, fen, at: observedAt};
}

function summarizeSpend({room, entries}, rows, at, from, to) {
  if (!time(from) || to !== null && (!time(to) || to <= from) ||
      !rows.length || rows.length !== entries.length) return null;
  const closed = to !== null;
  let firstAt = Infinity, through = 0, spendFen = 0;
  const ids = new Set();
  for (const [index, sample] of rows.entries()) {
    if (!sample || !isAccountId(sample.accountId) || sample.accountId !== entries[index].account.accountId ||
        ids.has(sample.accountId) || !count(sample.fen) || !time(sample.at) || sample.at > at ||
        !closed && !recent(sample.at, at, freshMs) || sample.at < (to ?? from) ||
        sample.at > room.observedAt) return null;
    ids.add(sample.accountId);
    firstAt = Math.min(firstAt, sample.at);
    through = Math.max(through, sample.at);
    spendFen += sample.fen;
  }
  if (!count(spendFen) || !closed && through - firstAt > 60_000) return null;
  return {rows, firstAt: to ?? firstAt, through: to ?? through, spendFen};
}

function summarizeSamples(group, rows, at) {
  const {key, query} = group;
  if (!key || !query) return null;
  const summary = summarizeSpend(group, rows, at, query.from, query.to);
  return summary && {key, ...summary};
}

export function orderSamples(group, at) {
  const {entries, room, query} = group;
  if (!query || group.incomplete || group.conflict || group.mixed ||
      (query.to === null ? !['LIVING', 'PAUSE'].includes(room.status) : room.status !== 'END')) return null;
  const rows = entries.map(entry => {
    if (entry.room.endedAt !== room.endedAt || hasReportRegression(entry.room)) return null;
    return reportedSpend(entry, room, at);
  });
  return summarizeSamples(group, rows, at);
}

function matchesSamples(current, samples, closed) {
  return current && samples?.key === current.key && samples.rows.length === current.rows.length &&
    samples.rows.every(({accountId, at, fen}, index) => {
      const latest = current.rows[index];
      return latest.accountId === accountId && latest.at >= at &&
        (closed || latest.at === at ? latest.fen === fen : latest.fen >= fen);
    });
}

function sampleStamp(group, at) {
  const {entries, saved, key} = group;
  if (saved && (!confirmedSnapshot(group, beijingMidnight(beijingDay(at)), at) ||
      saved.basis && !verifiedBasis(group, orderSamples(group, at), at))) return null;
  const stamps = [];
  for (const {account, room: {orders}} of entries) {
    if (!time(account.addedAt) || account.addedAt > at) return null;
    if (saved || orders) {
      if (!saved || orders?.key !== key || orders.coverage !== entries.length || orders.partial !== false ||
          orders.failures !== 0 || !count(orders.count) || orders.count !== saved.count ||
          orders.asOf !== saved.asOf || orders.checkedAt !== saved.checkedAt ||
          orders.basis?.signature !== saved.basis?.signature) return null;
    }
    stamps.push([account.addedAt, account.data.awemes.at, orders?.asOf, orders?.checkedAt, orders?.basis?.signature]);
  }
  return digest(stamps);
}

// 订单快照可覆盖后续批次，但批次之间分户实报还会更新。只保留这一代尚未查询的原始采样。
export function createOrderSampling() {
  let pending;
  function observe(all, at, day, revision) {
    if (!pending) return;
    if (pending.day !== day || pending.revision !== revision || at < pending.checkedAt || at >= pending.refreshAt) {
      pending = undefined;
      return;
    }
    const retained = new Map();
    for (const group of all) {
      const sample = pending.waiting.get(group.key);
      if (sample && sample.stamp === sampleStamp(group, at) && matchesSamples(orderSamples(group, at), sample, false) &&
          summarizeSamples(group, sample.rows, at)) retained.set(group.key, sample);
    }
    if (retained.size) {
      pending.checkedAt = at;
      pending.waiting = retained;
    } else pending = undefined;
  }

  function begin(all, groups, at) {
    const reuse = pending && groups.every(group => requiredThrough(group) <= pending.asOf);
    const asOf = reuse ? pending.asOf : null;
    const waiting = reuse ? pending.waiting : new Map();
    pending = undefined;
    const samples = groups.map(group => {
      const current = orderSamples(group, at);
      const prior = waiting.get(group.key);
      waiting.delete(group.key);
      return prior && current?.through > asOf ? {...prior, asOf} : current;
    });
    if (!reuse) {
      const selected = new Set(groups);
      let remaining = maxPendingReports;
      for (const group of all) {
        if (group.query?.to !== null || selected.has(group) || group.entries.length > remaining ||
            group.saved?.retryAt >= at + orderRefreshMs) continue;
        const sample = orderSamples(group, at);
        const stamp = sample && sampleStamp(group, at);
        if (!stamp) continue;
        waiting.set(group.key, {...sample, stamp});
        remaining -= sample.rows.length;
        if (!remaining) break;
      }
    }
    return {samples, waiting, asOf, startedAt: at};
  }

  function confirm(batch, reply, current, at, day, revision) {
    const {waiting, asOf, startedAt} = batch;
    if (!waiting.size || (asOf === null ? reply.asOf < startedAt : reply.asOf !== asOf)) return;
    pending = {waiting, asOf: reply.asOf, refreshAt: reply.refreshAt, checkedAt: at, day, revision};
    observe(current, at, day, revision);
  }
  return {observe, begin, confirm, clear() { pending = undefined; }};
}

// 分户各存一份原始采样。整场摘要核对同一批回执，避免重复存储全部关联户。
function basisSignature(pair, orders) {
  return digest([orders.key, orders.asOf, orders.count, pair.count,
    pair.rows.map(({accountId, at, fen}) => [accountId, at, fen])]);
}

function verifiedBasis(group, current, at) {
  const {entries, query, saved} = group;
  const basis = saved?.basis;
  if (!current || !basis || !count(basis.count) || !count(saved.count) || basis.count > saved.count ||
      !recent(saved.asOf, at, orderTtlMs) || !time(saved.checkedAt) || saved.checkedAt < saved.asOf ||
      saved.checkedAt > at || !entries.every(({room: {orders}}) => sameOrderBatch(orders, group) &&
        orders.partial === false && orders.failures === 0 &&
        orders.basis?.count === basis.count && orders.basis.signature === basis.signature)) return null;
  const samples = summarizeSamples(group, entries.map(({room}) => room.orders.basis), at);
  if (!samples || samples.through > saved.asOf || !matchesSamples(current, samples, query.to !== null)) return null;
  const pair = {...samples, count: basis.count};
  return basisSignature(pair, saved) === basis.signature ? pair : null;
}

function pairOrders(group, samples, row, at, asOf) {
  if (!samples) return null;
  const {query, saved} = group;
  const closed = query.to !== null;
  const current = orderSamples(group, at);
  if (!matchesSamples(current, samples, closed) || !summarizeSamples(group, samples.rows, at)) return null;
  const same = saved?.asOf === asOf;
  if (count(saved?.count) && (row.count < saved.count || same && row.count !== saved.count)) return null;
  if (closed) return row.basis === undefined ? {...samples, count: row.count} : null;
  const {basis} = row;
  if (samples.through > asOf) {
    return same && basis === undefined ? verifiedBasis(group, current, at) : null;
  }
  if (!basis || typeof basis !== 'object' || Array.isArray(basis) || Object.keys(basis).length !== 2 ||
      !Object.hasOwn(basis, 'through') || !Object.hasOwn(basis, 'count') ||
      basis.through !== samples.through || !count(basis.count) || basis.count > row.count ||
      basis.through === query.from && basis.count !== 0 || basis.through === asOf && basis.count !== row.count) return null;
  const previous = verifiedBasis(group, current, at);
  if (previous && (samples.through < previous.through || basis.count < previous.count ||
      same && samples.through === previous.through && basis.count !== previous.count)) return null;
  return {...samples, count: basis.count};
}

export function visibleRooms(store, groups, allowed, names, at, enabled, policy) {
  const result = [];
  for (const group of groups) {
    if (group.conflict) continue;
    const entries = group.entries.filter(({account, room}) => allowed.has(account.accountId) && selected(account, room.awemeId));
    if (!entries.length) continue;
    const {room} = combine(entries);
    const {saved, query} = group;
    const whole = entries.length === group.entries.length;
    const matched = enabled && whole && query &&
      (group.assignment?.orderName ?? orderName(room, names)) === query.name &&
      room.startedAt === query.from && room.endedAt === query.to && recent(saved?.asOf, at, orderTtlMs) &&
      (room.status !== 'LIVING' || !entries.some(entry => entry.room.liveSince > saved.asOf));
    const ordersAt = matched ? saved.asOf : null;
    const orderCount = matched && !(saved.partial && saved.count === 0) ? saved.count : null;
    let partial = group.incomplete || group.mixed || orderCount === null || saved?.partial === true;
    let local = !partial && room.endedAt === null && ordersAt >= room.observedAt;
    let sessionSpendFen = null;
    if (room.status === 'LIVING') room.liveByAccount = [];
    const accountIds = [], spendByAccount = [], editionSpendByAccount = [], adSamples = [];
    let adEligible = whole && !group.incomplete && !group.mixed && !group.overlap && !group.adConflict &&
      group.issue !== 'coverage';
    for (const entry of entries) {
      accountIds.push(entry.account.accountId);
      if (hasReportRegression(entry.room)) room.reportRegressed = true;
      const current = hasAwemes(entry.account.data, at) && currentRoomReceipt(entry, room, at);
      if (current && room.liveByAccount) room.liveByAccount.push({accountId: entry.account.accountId, at: entry.room.observedAt});
      adEligible &&= current;
      const {reportedSpendFen: fen, rawReportedSpendFen: rawFen, reportedPaid: paid, observedAt} = entry.room;
      if (current && count(fen) && count(paid) && !hasReportRegression(entry.room) &&
          !count(entry.room.reportPeakPaid) && !count(entry.room.adPeakFen) && !entry.room.paidConflict) {
        adSamples.push({accountId: entry.account.accountId, at: observedAt, fen, paid, ...(rawFen !== undefined && {rawFen})});
      }
      if (room.status === 'PREPARING' && entry.account.selectedAwemes !== undefined) continue;
      const reported = reportedSpend(entry, room, at);
      if (reported) spendByAccount.push(reported);
      if (reported && !hasReportRegression(entry.room) && entry.room.endedAt === room.endedAt &&
          !group.mixed && hasAwemes(entry.account.data, at)) {
        const split = roomEditionSpend(store, entry.account, room, reported, at);
        if (split) editionSpendByAccount.push(split);
      }
      const spend = accountSpend(store, entry, room, at);
      local &&= spend.lastAt === room.observedAt && entry.room.observedAt === room.observedAt &&
        entry.room.startedAt === room.startedAt && entry.room.anchorId === room.anchorId &&
        !count(entry.room.lastReportedSpendFen) && !entry.room.priorReport && !entry.room.hadPositiveSpend;
      if (spend.fen !== null) sessionSpendFen = (sessionSpendFen ?? 0) + spend.fen;
      partial ||= spend.partial;
    }
    const unverifiedZero = group.incomplete && sessionSpendFen === 0 &&
      !entries.some(entry => entry.room.reportedSpendFen === 0);
    if (!count(sessionSpendFen) || unverifiedZero) {
      sessionSpendFen = null;
      partial = true;
    }
    const view = {...room, accountIds, spendByAccount, adSamples, adEligible,
      orderCount, ordersAt, sessionSpendFen, partial, costBasis: null};
    if (partial && room.status !== 'PREPARING') {
      const issue = !whole ? 'coverage' : group.mixed ? 'mixed' : group.overlap ? 'overlap' : group.issue;
      if (issue) view.dataIssue = issue;
      if (whole && !group.incomplete && !group.mixed && issue !== 'coverage' && !room.reportRegressed &&
          entries.every(entry => entry.room.endedAt === room.endedAt) &&
          summarizeSpend(group, spendByAccount, at, room.startedAt, room.endedAt)?.spendFen === sessionSpendFen) {
        view.spendComplete = true;
      }
    }
    if (local && !room.reportRegressed) Object.defineProperty(view, localSpendAt, {value: room.observedAt});
    if (editionSpendByAccount.length) view.editionSpendByAccount = editionSpendByAccount;
    if (matched && saved.partial === true) view.ordersPartial = true;
    if (group.binding !== undefined) {
      Object.defineProperty(view, Symbol.for('orgalpha.orderBinding'), {
        value: entries.length === group.entries.length ? group.binding : null,
      });
    }
    if (matched && !partial && saved.basis) {
      const pair = verifiedBasis(group, orderSamples(group, at), at);
      if (pair && count(sessionSpendFen - pair.spendFen)) {
        view.costBasis = {firstAt: pair.firstAt, through: pair.through, spendFen: pair.spendFen,
          orderCount: pair.count, unmatchedSpendFen: sessionSpendFen - pair.spendFen};
      }
    }
    result.push(view);
  }
  return result.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.roomId.localeCompare(b.roomId));
}
