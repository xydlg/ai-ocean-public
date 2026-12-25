import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {accountKey, counter} from './collector-protocol.mjs';
import {validateTodayLiveSnapshot} from './official-live-rooms.mjs';
import {beijingDay, beijingMidnight, todayLiveRoomsTtlMs} from './today-live-rooms-time.mjs';

const active = state => state === 'LIVING' || state === 'PAUSE';
const roomStates = new Set(['PREPARING', 'LIVING', 'PAUSE', 'END']);
const overviewStatuses = new Set(['ready', 'pending', 'failed', 'denied', 'unverified']);
const platformId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);
const platformTime = value => Number.isSafeInteger(value) && value >= Date.UTC(2000, 0, 1);
const authorizedReading = status => status !== 'denied' && status !== 'unverified';

function noteRoomIdentity(evidence, {roomId, anchorId}, handle) {
  if (!evidence) return;
  if (!evidence.has(roomId)) evidence.set(roomId, []);
  evidence.get(roomId).push({anchorId, handle});
}

function latestReads(accounts, snapshots, now, earliest) {
  const entries = new Map();
  for (const {company, accountId, boundAt} of accounts) {
    if (!companies.includes(company) || typeof accountId !== 'string' || !/^\d{1,64}$/u.test(accountId) ||
        (boundAt != null && !counter(boundAt))) continue;
    const account = {company, accountId};
    const key = accountKey(account);
    const floor = Math.max(boundAt ?? 0, earliest);
    if (!entries.has(key) || entries.get(key).floor < floor) {
      entries.set(key, {account, floor, snapshot: null, conflict: false, invalid: false});
    }
  }

  for (const value of snapshots) {
    if (typeof value?.company !== 'string' || typeof value.accountId !== 'string') continue;
    const entry = entries.get(accountKey(value));
    if (!entry || value.observedAt < entry.floor || value.observedAt < entry.snapshot?.observedAt) continue;
    const snapshot = validateTodayLiveSnapshot(value, entry.account);
    if (!snapshot || snapshot.observedAt > now) {
      entry.invalid = true;
      continue;
    }
    if (snapshot.observedAt === entry.snapshot?.observedAt) {
      entry.conflict ||= JSON.stringify(snapshot) !== JSON.stringify(entry.snapshot);
    } else {
      entry.snapshot = snapshot;
      entry.conflict = false;
    }
  }
  return entries;
}

function verifiedHandles({identities, rooms}) {
  if (!identities.length && rooms.length) return null;
  const authorized = new Set(identities.map(row => row.handle));
  const anchors = new Map(), handles = new Map();
  function link({handle, anchorId}) {
    if (handle === null || anchorId === null) return true;
    if (!authorized.has(handle) || (anchors.has(handle) && anchors.get(handle) !== anchorId) ||
        (handles.has(anchorId) && handles.get(anchorId) !== handle)) return false;
    anchors.set(handle, anchorId);
    handles.set(anchorId, handle);
    return true;
  }
  // A verified batch can report a numeric anchor ID without disambiguating its authorized handles.
  return identities.every(link) && rooms.every(link) ? handles : null;
}

function noteDisputedIdentities(evidence, snapshot, midnight) {
  if (!evidence) return;
  const byHandle = new Map(), byAnchor = new Map();
  const authorized = new Set(snapshot.identities.map(row => row.handle));
  for (const {anchorId, handle} of [...snapshot.identities, ...snapshot.rooms]) {
    if (anchorId === null || !authorized.has(handle)) continue;
    if (!byHandle.has(handle)) byHandle.set(handle, new Set());
    if (!byAnchor.has(anchorId)) byAnchor.set(anchorId, new Set());
    byHandle.get(handle).add(anchorId);
    byAnchor.get(anchorId).add(handle);
  }
  for (const room of snapshot.rooms) {
    if (!((room.startedAt ?? 0) >= midnight || (room.endedAt ?? 0) > midnight || active(room.state))) continue;
    const handles = byAnchor.get(room.anchorId);
    const anchors = byHandle.get(room.handle);
    if (handles?.size > 1) for (const handle of handles) noteRoomIdentity(evidence, room, handle);
    if (anchors?.size > 1) for (const anchorId of anchors) {
      noteRoomIdentity(evidence, {roomId: room.roomId, anchorId}, room.handle);
    }
  }
}

function verifiedNickname(nicknames, key) {
  const value = nicknames?.get(key);
  return typeof value === 'string' && value === value.trim() && /^[^\p{C}]{1,128}$/u.test(value) ? value : null;
}

function mergeRoom(rows, midnight, nicknames, includeObservation = false) {
  const {roomId, anchorId} = rows[0].room;
  let startedAt = null, firstActivityAt = Infinity;
  let observedAt = 0, state, stateConflict = false, activeToday = false, hasEnd = false;
  const ends = new Set(), handles = new Set(), accounts = new Map();
  for (const {room, handle, at, key, account, firstActivity, lastActive} of rows) {
    if (room.anchorId !== anchorId) return null;
    if (room.startedAt !== null) {
      if (startedAt !== null && room.startedAt !== startedAt) return null;
      startedAt = room.startedAt;
    }
    if (room.state !== 'PREPARING') firstActivityAt = Math.min(firstActivityAt, firstActivity ?? at);
    if (at > observedAt) {
      observedAt = at;
      state = room.state;
      stateConflict = false;
    } else if (at === observedAt && state !== room.state) stateConflict = true;
    if (room.state === 'END') hasEnd = true;
    if ((lastActive ?? (active(room.state) ? at : 0)) >= midnight) activeToday = true;
    if (room.endedAt !== null) ends.add(room.endedAt);
    if (handle !== null) handles.add(handle);
    accounts.set(key, account);
  }
  const endTimes = [...ends];
  if (startedAt !== null && (startedAt > firstActivityAt || endTimes.some(at => at <= startedAt))) return null;
  if (stateConflict || ends.size > 1 || (hasEnd && state !== 'END')) state = 'UNKNOWN';

  // A room occupies [startedAt, endedAt). An end exactly at midnight belongs to the previous day.
  // Observing END today without a finish time does not establish that a room crossed midnight.
  if ((startedAt === null || startedAt < midnight) && (endTimes.some(at => at <= midnight) ||
      !(ends.size || active(state) || (state !== 'PREPARING' && activeToday)))) return null;
  const endedAt = state === 'END' && ends.size === 1 ? endTimes[0] : null;
  const handle = handles.size === 1 ? handles.values().next().value : null;
  const reportedNames = new Set(), directoryNames = new Set();
  for (const row of rows) {
    const reported = row.nickname ?? verifiedNickname(nicknames, `${row.key}/ocean-anchor:${anchorId}`);
    if (reported !== null) reportedNames.add(reported);
    if (handle !== null && row.handle === handle) {
      const directory = verifiedNickname(nicknames, `${row.key}/${handle}`);
      if (directory !== null) directoryNames.add(directory);
    }
  }
  const names = reportedNames.size ? reportedNames : directoryNames;
  const nickname = names.size === 1 ? names.values().next().value : null;
  return {roomId, anchorId, handle, nickname, startedAt, endedAt, state, accounts: [...accounts.values()],
    ...(includeObservation && {observedAt})};
}

export function todayLiveRoomCandidate({startedAt, endedAt, lastActiveAt}, midnight) {
  return (startedAt ?? 0) >= midnight || (endedAt ?? 0) > midnight || (lastActiveAt ?? 0) >= midnight;
}

/**
 * Convert one verified official reply into per-advertiser room evidence. A numeric anchor
 * without a resolved handle is allowed only if the advertiser returned authorized handles.
 */
export function officialTodayLiveRoomSources(snapshot, nicknames) {
  const handles = snapshot.status === 'ok' && verifiedHandles(snapshot);
  if (!handles) return null;
  const sources = new Map();
  const key = accountKey(snapshot);
  for (const room of snapshot.rooms) {
    const {roomId, anchorId, state} = room;
    const observedAt = snapshot.observedAt;
    const row = {...room, accountId: snapshot.accountId, handle: room.handle ?? handles.get(anchorId) ?? null,
      nickname: verifiedNickname(nicknames, `${key}/ocean-anchor:${anchorId}`), observedAt,
      firstActivityAt: state === 'PREPARING' ? null : observedAt, lastActiveAt: active(state) ? observedAt : null};
    const merged = mergeTodayLiveRoomSource(sources.get(roomId), row);
    if (!merged) return null;
    sources.set(roomId, merged);
  }
  return [...sources.values()];
}

/** Retain compatible facts from two sightings of one room by the same advertiser. */
export function mergeTodayLiveRoomSource(first, second) {
  if (!first) return second;
  if (first.observedAt > second.observedAt) [first, second] = [second, first];
  if (first.accountId !== second.accountId || first.roomId !== second.roomId || first.anchorId !== second.anchorId ||
      (first.handle !== null && second.handle !== null && first.handle !== second.handle) ||
      (first.startedAt !== null && second.startedAt !== null && first.startedAt !== second.startedAt) ||
      (first.endedAt !== null && second.endedAt !== null && first.endedAt !== second.endedAt) ||
      (first.observedAt === second.observedAt && first.state !== second.state) ||
      (first.state === 'END' && second.state !== 'END') ||
      (first.state !== 'PREPARING' && second.state === 'PREPARING')) return null;
  const startedAt = second.startedAt ?? first.startedAt;
  const endedAt = second.endedAt ?? first.endedAt;
  const firstActivityAt = first.firstActivityAt !== null && second.firstActivityAt !== null ?
    Math.min(first.firstActivityAt, second.firstActivityAt) : first.firstActivityAt ?? second.firstActivityAt;
  const lastActiveAt = Math.max(first.lastActiveAt ?? 0, second.lastActiveAt ?? 0) || null;
  if ((firstActivityAt !== null && startedAt > firstActivityAt) ||
      (endedAt !== null && (endedAt <= startedAt || (lastActiveAt !== null && endedAt <= lastActiveAt)))) return null;
  const nickname = first.observedAt !== second.observedAt || first.nickname === null || second.nickname === null ||
    first.nickname === second.nickname ? second.nickname ?? first.nickname : null;
  return {...second, handle: second.handle ?? first.handle, nickname, startedAt, endedAt, firstActivityAt, lastActiveAt};
}

function fields(value, names, optional = []) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    names.every(name => Object.hasOwn(value, name)) && Object.keys(value).every(name => names.includes(name) || optional.includes(name));
}

function timeOnDay(at, midnight, now) {
  return platformTime(at) && at >= midnight && at < midnight + 86_400_000 && at <= now;
}

const sourceFields = ['accountId', 'roomId', 'anchorId', 'handle', 'nickname', 'startedAt', 'endedAt', 'state', 'observedAt',
  'firstActivityAt', 'lastActiveAt'];
const overviewAccountFields = ['accountId', 'status', 'observedAt'];

export function validateTodayLiveRoomSource(value, {date, now}) {
  const midnight = beijingMidnight(date);
  if (!fields(value, sourceFields)) return null;
  const {accountId, roomId, anchorId, handle, nickname, startedAt, endedAt, state, observedAt,
    firstActivityAt, lastActiveAt} = value;
  if (![accountId, roomId, anchorId].every(platformId) || !roomStates.has(state) ||
      !timeOnDay(observedAt, midnight, now) ||
      (handle !== null && (typeof handle !== 'string' || !/^[^\p{White_Space}\p{C}]{1,128}$/u.test(handle))) ||
      (nickname !== null && (typeof nickname !== 'string' || nickname !== nickname.trim() || !/^[^\p{C}]{1,128}$/u.test(nickname))) ||
      (startedAt !== null && (!platformTime(startedAt) || startedAt > observedAt)) ||
      (endedAt !== null && (state !== 'END' || !platformTime(endedAt) || endedAt > observedAt || endedAt <= startedAt)) ||
      (state === 'PREPARING' ? firstActivityAt !== null : !timeOnDay(firstActivityAt, midnight, observedAt)) ||
      (firstActivityAt !== null && startedAt > firstActivityAt) ||
      (active(state) ? lastActiveAt !== observedAt : lastActiveAt !== null &&
        (state !== 'END' || !timeOnDay(lastActiveAt, midnight, observedAt - 1))) ||
      (lastActiveAt !== null && (lastActiveAt < firstActivityAt || (endedAt !== null && lastActiveAt >= endedAt)))) return null;
  return {accountId, roomId, anchorId, handle, nickname, startedAt, endedAt, state, observedAt, firstActivityAt, lastActiveAt};
}

export function validateTodayLiveOverviewAccount(value, {date, now}) {
  if (!fields(value, overviewAccountFields, ['authorizedSince'])) return null;
  const {accountId, status, observedAt, authorizedSince} = value;
  if (!platformId(accountId) || !overviewStatuses.has(status) ||
      (observedAt !== null && (!authorizedReading(status) || !timeOnDay(observedAt, beijingMidnight(date), now))) ||
      (status === 'ready' && observedAt === null) ||
      (Object.hasOwn(value, 'authorizedSince') && (!authorizedReading(status) || !counter(authorizedSince) ||
        authorizedSince > now || (observedAt !== null && observedAt < authorizedSince)))) return null;
  return {accountId, status, observedAt, ...(authorizedSince !== undefined && {authorizedSince})};
}

/** Today coverage describes the collector's reads. Room evidence can outlive those reads. */
export function summarizeTodayLiveOverview({company, accounts = [], sources = [], now, identityEvidence}) {
  const date = beijingDay(now), midnight = beijingMidnight(date);
  const coverage = {total: 0, ready: 0, pending: 0, failed: 0};
  const current = new Map(), reported = new Map(), sourcesByAccount = new Map();
  let observedAt = null, roomDataIncomplete = false;
  if (companies.includes(company)) for (const value of accounts) {
    const receipt = validateTodayLiveOverviewAccount(value, {date, now});
    if (!receipt) continue;
    if (reported.has(receipt.accountId)) reported.set(receipt.accountId, null);
    else reported.set(receipt.accountId, receipt);
  }
  for (const receipt of reported.values()) {
    coverage.total++;
    if (!receipt || !authorizedReading(receipt.status)) {
      coverage.failed++;
      continue;
    }
    const {accountId, status, observedAt: accountedAt} = receipt;
    coverage[status === 'ready' && now - accountedAt >= todayLiveRoomsTtlMs ? 'pending' : status]++;
    current.set(accountId, receipt);
    if (accountedAt !== null) observedAt = Math.max(observedAt ?? 0, accountedAt);
  }
  function add(source, scope) {
    const floor = scope.authorizedSince ?? 0;
    if (source.observedAt < floor || (source.firstActivityAt !== null && source.firstActivityAt < floor)) return;
    noteRoomIdentity(identityEvidence, source, source.handle);
    if (!sourcesByAccount.has(source.accountId)) sourcesByAccount.set(source.accountId, new Map());
    const history = sourcesByAccount.get(source.accountId);
    const previous = history.get(source.roomId);
    if (previous === null) return;
    const merged = mergeTodayLiveRoomSource(previous, source);
    if (!merged && [previous, source].some(value => todayLiveRoomCandidate(value, midnight))) roomDataIncomplete = true;
    history.set(source.roomId, merged);
  }
  for (const value of sources) {
    const scope = current.get(value?.accountId);
    if (!scope) continue;
    const source = validateTodayLiveRoomSource(value, {date, now});
    if (source) add(source, scope);
  }
  const byRoom = new Map();
  for (const [accountId, history] of [...sourcesByAccount].sort(([left], [right]) => left.localeCompare(right))) {
    const account = {company, accountId}, key = accountKey(account);
    for (const room of history.values()) {
      if (room === null) continue;
      if (!byRoom.has(room.roomId)) byRoom.set(room.roomId, []);
      byRoom.get(room.roomId).push({room, key, account, handle: room.handle, nickname: room.nickname, at: room.observedAt,
        firstActivity: room.firstActivityAt, lastActive: room.lastActiveAt});
    }
  }
  const rooms = [];
  for (const rows of byRoom.values()) {
    if (!rows.some(({room}) => todayLiveRoomCandidate(room, midnight))) continue;
    const room = mergeRoom(rows, midnight, null, true);
    if (room) rooms.push(room);
    else roomDataIncomplete = true;
  }
  rooms.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.roomId.localeCompare(b.roomId));
  return {scope: 'authorized', date, observedAt, coverage, rooms, ...(roomDataIncomplete && {roomDataIncomplete})};
}

/** Project today's official rooms using only the accounts authorized for this view. */
export function summarizeTodayLiveRooms({accounts = [], snapshots = [], now, scope = 'bound', nicknames, identityEvidence}) {
  const date = beijingDay(now);
  const midnight = beijingMidnight(date);
  const allAuthorized = scope === 'authorized';
  const entries = latestReads(accounts, snapshots, now, allAuthorized ? midnight : 0);
  const coverage = {total: entries.size, ready: 0, pending: 0, failed: 0};
  const sources = new Map();
  const ready = [];
  let observedAt = null;
  for (const key of [...entries.keys()].sort()) {
    const {account, snapshot, conflict, invalid} = entries.get(key);
    if (!snapshot) {
      coverage[invalid ? 'failed' : 'pending']++;
      continue;
    }
    observedAt = Math.max(observedAt ?? 0, snapshot.observedAt);
    const age = now - snapshot.observedAt;
    const fresh = allAuthorized ? age < todayLiveRoomsTtlMs : age <= evidenceLifetimeMs;
    const handles = !conflict && snapshot.status === 'ok' && fresh && verifiedHandles(snapshot);
    if (!handles) {
      if (!conflict && snapshot.status === 'ok' && fresh) noteDisputedIdentities(identityEvidence, snapshot, midnight);
      coverage.failed++;
      continue;
    }
    coverage.ready++;
    ready.push({key, account, snapshot, handles});
    // Most rooms from the provider's lookback have already ended before today.
    for (const room of snapshot.rooms) {
      if (((room.startedAt ?? 0) >= midnight || (room.endedAt ?? 0) > midnight || active(room.state)) && !sources.has(room.roomId)) {
        sources.set(room.roomId, []);
      }
    }
  }
  // Keep competing sightings of a candidate even when they report an earlier end.
  for (const {key, account, snapshot, handles} of ready) {
    for (const room of snapshot.rooms) {
      const rows = sources.get(room.roomId);
      if (rows) {
        const handle = room.handle ?? handles.get(room.anchorId) ?? null;
        noteRoomIdentity(identityEvidence, room, handle);
        rows.push({room, handle, at: snapshot.observedAt, key, account});
      }
    }
  }
  const rooms = [];
  const verifiedNames = nicknames instanceof Map ? nicknames : null;
  for (const rows of sources.values()) {
    const room = mergeRoom(rows, midnight, verifiedNames);
    if (room) rooms.push(room);
  }
  rooms.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.roomId.localeCompare(b.roomId));
  return {scope, date, observedAt, coverage, rooms};
}
