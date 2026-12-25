import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {companies} from '../dashboard/company-accounts.mjs';

const earliestMs = Date.UTC(2000, 0, 1);
const timestamp = value => Number.isSafeInteger(value) && value >= earliestMs && value <= 8_640_000_000_000_000;
const recent = (at, now) => at <= now && now - at <= evidenceLifetimeMs;
const platformId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);
const handleId = value => typeof value === 'string' && /^[^\p{White_Space}\p{C}]{1,128}$/u.test(value);
const accountKey = ({company, accountId}) => company + '/' + accountId;
const snapshotFields = ['version', 'company', 'accountId', 'observedAt', 'status', 'identities', 'rooms'];
const states = {LIVING: 'living', END: 'ended', PAUSE: 'paused', PREPARING: 'preparing'};
const evidence = Symbol('officialLiveEvent');
const officialReceipts = new WeakSet();
const matchesScope = (scope, company, accountId) => scope === undefined ||
  scope?.company === company && scope.accountId === accountId;

export function parseOfficialAnchorIdentity(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith('aweme:') && handleId(value.slice(6))) return {handle: value.slice(6), anchorId: null};
  if (value.startsWith('ocean-anchor:') && platformId(value.slice(13))) return {handle: null, anchorId: value.slice(13)};
  return null;
}

function fields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function canonicalList(rows, normalize) {
  if (!Array.isArray(rows) || rows.length > 4096) return null;
  const items = new Map();
  for (const row of rows) {
    const item = normalize(row);
    if (!item) return null;
    items.set(JSON.stringify(item), item);
  }
  return [...items.keys()].sort().map(key => items.get(key));
}

function validateLiveSnapshot(value, scope, allowMissingStart) {
  if (!fields(value, snapshotFields)) return null;
  const {version, company, accountId, observedAt, status} = value;
  if (version !== 1 || !companies.includes(company) || !platformId(accountId) || !timestamp(observedAt) ||
      !['ok', 'unknown'].includes(status) || !matchesScope(scope, company, accountId)) return null;

  const identities = canonicalList(value.identities, row => {
    if (!fields(row, ['handle', 'anchorId'])) return null;
    const {handle, anchorId} = row;
    return handleId(handle) && (anchorId === null || platformId(anchorId)) ? {handle, anchorId} : null;
  });
  const rooms = canonicalList(value.rooms, row => {
    if (!fields(row, ['handle', 'anchorId', 'roomId', 'state', 'startedAt', 'endedAt'])) return null;
    const {handle, anchorId, roomId, state, startedAt, endedAt} = row;
    const validStart = startedAt === null ? allowMissingStart : timestamp(startedAt) && startedAt <= observedAt;
    if ((handle !== null && !handleId(handle)) || !platformId(anchorId) || !platformId(roomId) ||
        typeof state !== 'string' || !Object.hasOwn(states, state) || !validStart ||
        (endedAt !== null && (state !== 'END' || !timestamp(endedAt) || endedAt > observedAt ||
          (startedAt !== null && endedAt <= startedAt)))) return null;
    return {handle, anchorId, roomId, state, startedAt, endedAt};
  });
  if (!identities || !rooms || (status === 'unknown' && (identities.length || rooms.length))) return null;
  return {version, company, accountId, observedAt, status, identities, rooms};
}

/** Official evidence for the session observer requires the actual start of every room. */
export function validateOfficialLiveSnapshot(value, scope) {
  return validateLiveSnapshot(value, scope, false);
}

/** Keep a verified snapshot for repeated reads by the center workspace. */
export function retainOfficialLiveSnapshot(value, scope) {
  // Reuse only canonical copies created here. Scope and freshness still belong to each read.
  if (officialReceipts.has(value)) return matchesScope(scope, value.company, value.accountId) ? value : null;
  const snapshot = validateOfficialLiveSnapshot(value, scope);
  if (!snapshot) return null;
  for (const row of snapshot.identities) Object.freeze(row);
  for (const row of snapshot.rooms) Object.freeze(row);
  Object.freeze(snapshot.identities);
  Object.freeze(snapshot.rooms);
  officialReceipts.add(Object.freeze(snapshot));
  return snapshot;
}

/** The read-only Today view can show official rooms whose start was not reported. */
export function validateTodayLiveSnapshot(value, scope) {
  return validateLiveSnapshot(value, scope, true);
}

function accountSnapshots(anchor, snapshots, now) {
  const scopes = new Map((anchor?.accounts ?? []).map(account => [accountKey(account), account]));
  const bindings = new Map((anchor?.bindings ?? []).map(binding => [accountKey(binding), binding.boundAt]));
  const latest = new Map();
  for (const value of snapshots) {
    const snapshot = officialReceipts.has(value) ? value : validateOfficialLiveSnapshot(value);
    if (!snapshot || !recent(snapshot.observedAt, now)) continue;
    const key = accountKey(snapshot);
    if (!scopes.has(key)) continue;
    const boundAt = bindings.get(key) ?? scopes.get(key).boundAt ?? null;
    if (boundAt !== null && snapshot.observedAt < boundAt) continue;
    const prior = latest.get(key);
    if (prior?.snapshot.observedAt > snapshot.observedAt) continue;
    if (prior?.snapshot.observedAt === snapshot.observedAt) {
      if (prior.snapshot !== snapshot && JSON.stringify(prior.snapshot) !== JSON.stringify(snapshot)) prior.conflict = true;
    } else latest.set(key, {snapshot, boundAt, conflict: false});
  }
  return [...latest.keys()].sort().map(key => latest.get(key));
}

const completeReadings = scoped => scoped.filter(({snapshot, conflict}) => !conflict && snapshot.status === 'ok');

function directory(readings) {
  const byHandle = new Map(), byAnchor = new Map(), scopes = new Map();
  function link(handle, anchorId) {
    if (handle === null || anchorId === null) return;
    if (!byHandle.has(handle)) byHandle.set(handle, new Set());
    if (!byAnchor.has(anchorId)) byAnchor.set(anchorId, new Set());
    byHandle.get(handle).add(anchorId);
    byAnchor.get(anchorId).add(handle);
  }
  for (const {snapshot: {company, accountId, identities, rooms}} of readings) {
    for (const {handle, anchorId} of identities) {
      if (!scopes.has(handle)) scopes.set(handle, []);
      scopes.get(handle).push({company, accountId});
      link(handle, anchorId);
    }
    for (const {handle, anchorId} of rooms) link(handle, anchorId);
  }
  function ambiguous(handle, anchorId) {
    return (byHandle.get(handle)?.size ?? 0) > 1 || (byAnchor.get(anchorId)?.size ?? 0) > 1;
  }
  function anchorFor(handle) {
    return byHandle.get(handle)?.values().next().value ?? null;
  }
  const candidates = () => [...scopes.keys()].sort().flatMap(handle => {
    const anchorId = anchorFor(handle);
    if (ambiguous(handle, anchorId)) return [];
    const accounts = [...new Map(scopes.get(handle).map(account => [accountKey(account), account])).values()];
    return [{handle, anchorId, accounts}];
  });
  return {ambiguous, anchorFor, handleFor: anchorId => byAnchor.get(anchorId)?.values().next().value ?? null, candidates};
}

/** Check alias collisions using the currently authorized advertisers' fresh identity proofs. */
export function officialIdentityConflicts({anchors, snapshots = [], now}) {
  const conflicts = new Set();
  if (!timestamp(now)) return conflicts;
  const configured = [];
  for (const row of anchors) {
    const target = parseOfficialAnchorIdentity(row.platformAnchorId);
    if (target && typeof row.id === 'string') configured.push({id: row.id, target});
  }
  if (configured.length < 2) return conflicts;
  const idsByHandle = new Map();
  for (const {target: {handle}} of configured) if (handle !== null) idsByHandle.set(handle, new Set());
  if (idsByHandle.size) {
    const accounts = anchors.flatMap(row => {
      const bindings = new Map((row.bindings ?? []).map(binding => [accountKey(binding), binding.boundAt]));
      return row.accounts.map(account => ({...account, boundAt: bindings.get(accountKey(account)) ?? account.boundAt}));
    });
    // A configured handle can link to multiple numeric IDs, including through room rows.
    for (const {snapshot} of completeReadings(accountSnapshots({accounts}, snapshots, now))) {
      for (const rows of [snapshot.identities, snapshot.rooms]) {
        for (const {handle, anchorId} of rows) if (anchorId !== null) idsByHandle.get(handle)?.add(anchorId);
      }
    }
  }
  const owners = new Map();
  for (const {id, target} of configured) {
    const ids = target.anchorId === null ? idsByHandle.get(target.handle) : [target.anchorId];
    for (const anchorId of ids) {
      if (!owners.has(anchorId)) owners.set(anchorId, new Set());
      owners.get(anchorId).add(id);
    }
  }
  for (const assigned of owners.values()) if (assigned.size > 1) {
    for (const id of assigned) conflicts.add(id);
  }
  return conflicts;
}

function mergeRoom(readings) {
  const statesAt = new Map();
  let latest = readings[0], lastOpen = -Infinity, firstEnd = Infinity, reportedEnd = null;
  for (const row of readings) {
    if (row.startedAt !== latest.startedAt) return null;
    const previous = statesAt.get(row.observedAt);
    if (previous && (previous.state !== row.state || previous.endedAt !== row.endedAt)) return null;
    statesAt.set(row.observedAt, row);
    if (row.observedAt > latest.observedAt) latest = row;
    if (row.state !== 'END') lastOpen = Math.max(lastOpen, row.observedAt);
    else {
      firstEnd = Math.min(firstEnd, row.observedAt);
      if (row.endedAt !== null) {
        if (reportedEnd !== null && reportedEnd !== row.endedAt) return null;
        reportedEnd = row.endedAt;
      }
    }
  }
  if (lastOpen >= Math.min(firstEnd, reportedEnd ?? Infinity)) return null;
  return {...latest, withinBinding: readings.some(row => row.endedAt === latest.endedAt &&
    timestamp(row.boundAt) && row.boundAt <= row.startedAt)};
}

function roomTimeline(readings, target, anchorId) {
  const groups = new Map(), foreign = new Set();
  let covered = false;
  for (const {snapshot, boundAt} of readings) {
    const authorized = snapshot.identities.some(identity => target.handle === null ?
      identity.anchorId === anchorId : identity.handle === target.handle);
    if (authorized) covered = true;
    for (const room of snapshot.rooms) {
      if (room.anchorId !== anchorId) {
        foreign.add(room.roomId);
        continue;
      }
      if (target.handle !== null && !authorized) continue;
      covered = true;
      if (!groups.has(room.roomId)) groups.set(room.roomId, []);
      groups.get(room.roomId).push({...room, observedAt: snapshot.observedAt, scope: accountKey(snapshot), boundAt});
    }
  }
  const rooms = [];
  for (const [roomId, sightings] of groups) {
    const room = mergeRoom(sightings);
    if (!room || foreign.has(roomId)) return null;
    rooms.push(room);
  }
  rooms.sort((a, b) => a.startedAt - b.startedAt);
  const open = rooms.filter(room => room.state !== 'END');
  const ongoing = open[0] ?? null;
  const ended = rooms.filter(room => room.endedAt !== null);
  if (open.length > 1 || (ongoing && rooms.at(-1) !== ongoing) ||
      ended.some((room, index) => (ended[index + 1] && room.endedAt > ended[index + 1].startedAt) ||
        (ongoing && room.endedAt > ongoing.startedAt))) return null;
  return {covered, rooms, ongoing, ended};
}

function eventFor(room, anchor) {
  const event = {anchorIdentity: anchor.platformAnchorId, platformSessionId: room.roomId,
    startedAt: room.startedAt, endedAt: room.endedAt, observedAt: room.observedAt};
  const origin = Object.freeze({anchorId: anchor.id, scope: room.scope, boundAt: room.boundAt});
  return Object.freeze(Object.defineProperty(event, evidence, {value: origin}));
}

/** Candidate choices for an explicitly confirmed spend session, from this anchor's own advertisers. */
export function currentRoomChoices({anchor, snapshots, now}) {
  if (anchor.platformAnchorId || anchor.activeSession?.startSource !== 'spend' ||
      !timestamp(anchor.activeSession.spendDetectedAt)) return [];
  const scoped = accountSnapshots(anchor, snapshots, now);
  if (scoped.some(item => item.conflict)) return [];
  const ready = completeReadings(scoped);
  const {handleFor, ambiguous} = directory(ready);
  const groups = new Map();
  for (const {snapshot, boundAt} of ready) {
    const authorized = new Set(snapshot.identities.map(identity => identity.handle));
    for (const room of snapshot.rooms) {
      const handle = room.handle ?? handleFor(room.anchorId);
      if (!groups.has(room.roomId)) groups.set(room.roomId, []);
      groups.get(room.roomId).push({...room, handle, authorized: authorized.has(handle),
        observedAt: snapshot.observedAt, boundAt});
    }
  }
  const choices = [], openCounts = new Map();
  for (const rows of groups.values()) {
    const merged = mergeRoom(rows);
    if (!merged || rows.some(row => row.anchorId !== merged.anchorId)) return [];
    if (merged.state === 'END') continue;
    openCounts.set(merged.anchorId, (openCounts.get(merged.anchorId) ?? 0) + 1);
    if (merged.state !== 'LIVING' || !merged.handle || ambiguous(merged.handle, merged.anchorId) ||
        !rows.some(row => row.authorized && row.handle === merged.handle) ||
        merged.startedAt > anchor.activeSession.spendDetectedAt || merged.observedAt < anchor.activeSession.spendDetectedAt) continue;
    choices.push({roomId: merged.roomId, handle: merged.handle, anchorId: merged.anchorId, startedAt: merged.startedAt});
  }
  return choices.filter(room => openCounts.get(room.anchorId) === 1).sort((a, b) => b.startedAt - a.startedAt);
}

export function isOfficialLiveEvent(event, anchor, now) {
  if (typeof anchor?.id !== 'string' || !Object.hasOwn(event ?? {}, evidence) ||
      event[evidence].anchorId !== anchor.id || event.anchorIdentity !== anchor.platformAnchorId ||
      !timestamp(now) || !recent(event.observedAt, now)) return false;
  const {scope, boundAt} = event[evidence];
  const account = anchor.accounts.find(account => accountKey(account) === scope);
  const binding = anchor.bindings?.find(binding => accountKey(binding) === scope);
  return Boolean(account && (binding?.boundAt ?? account.boundAt ?? null) === boundAt);
}

/** Decide from the latest fresh replies for this anchor's bound advertiser accounts. */
export function decideOfficialLiveRooms({anchor, snapshots = [], now}) {
  const scoped = timestamp(now) ? accountSnapshots(anchor, snapshots, now) : [];
  const ready = completeReadings(scoped);
  const {ambiguous, anchorFor, handleFor, candidates} = directory(ready);
  const observedAt = scoped.reduce((latest, {snapshot}) => Math.max(latest, snapshot.observedAt), 0) || null;
  const result = {events: [], conflict: false, state: 'unknown', roomId: null, observedAt, reason: null, candidates: candidates()};
  const target = parseOfficialAnchorIdentity(anchor?.platformAnchorId);
  if (!target) return {...result, state: 'unconfigured', reason: '待确认官方抖音号'};
  if (scoped.some(entry => entry.conflict)) return {...result, conflict: true, reason: '同一读取时点的官方回执有冲突'};
  if (!ready.length) return {...result, reason: observedAt ? '官方场次读取待核实' : '等待近期官方场次读取'};

  const anchorId = target.anchorId ?? anchorFor(target.handle);
  if (ambiguous(target.handle ?? handleFor(anchorId), anchorId)) {
    return {...result, conflict: true, reason: '官方抖音号与主播 ID 的对应关系有冲突'};
  }
  const timeline = roomTimeline(ready, target, anchorId);
  if (!timeline) return {...result, conflict: true, reason: '官方房间的归属或开下播时间有冲突'};
  if (!timeline.covered) return {...result, reason: '当前抖音号的广告户授权待核实'};

  const {rooms, ongoing, ended} = timeline;
  const active = anchor.activeSession;
  const sameId = active?.platformSessionId ? rooms.find(room => room.roomId === active.platformSessionId) : null;
  if (sameId && sameId.startedAt !== active.startedAt) {
    return {...result, conflict: true, reason: '官方开播时间与当前场次有冲突'};
  }
  const inferred = active?.startSource === 'spend' && !active.platformSessionId;
  const current = room => sameId === room || (active && !active.platformSessionId && (inferred ?
    room.state !== 'END' || (room.endedAt !== null && room.endedAt >= active.startedAt) : room.startedAt === active.startedAt));
  const closesCurrent = ended.some(current);
  const events = ended.filter(room => current(room) ||
    (room.withinBinding && recent(room.endedAt, now) && (!active || room.endedAt <= active.startedAt)))
    .map(room => eventFor(room, anchor));
  if (ongoing?.state === 'LIVING' && (!active || inferred || closesCurrent)) events.push(eventFor(ongoing, anchor));
  result.events = events;

  const activeReading = active && rooms.find(current);
  if (active && (!activeReading || (activeReading.state === 'END' && activeReading.endedAt === null))) {
    return {...result, reason: '当前场次的官方房间或下播时间待核实'};
  }
  const latest = ongoing ?? activeReading ?? rooms.at(-1);
  if (!latest || (latest.endedAt !== null && !activeReading && !recent(latest.endedAt, now))) {
    return {...result, state: 'idle'};
  }
  if (latest.state === 'END' && latest.endedAt === null) {
    return {...result, observedAt: latest.observedAt, reason: '官方下播时间待核实'};
  }
  return {...result, state: states[latest.state], roomId: latest.roomId, observedAt: latest.observedAt};
}
