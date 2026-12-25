import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {learningOpening} from './learning-policy.mjs';
import {validOrderView} from './client-order.mjs';
import {handle, hasFields, isAccountId, isAccountList, isFingerprint, maxAccounts} from './client-validation.mjs';

export const experiencePageSize = 50;
export const experiencePageLimit = 100;
export const experienceScopes = Object.freeze(['personal', 'team']);
export const experienceTiers = Object.freeze(['single', 'emerging', 'reference', 'stable', 'disputed']);
export const experienceKinds = Object.freeze(['adjacentCost', 'adjacentPace', 'recovery', 'spendPace', 'openingCost',
  'lateCost', 'actionCost', 'actionPace']);

const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => positive(value) && value <= 8_640_000_000_000_000;
const filters = [['scope', experienceScopes], ['tier', experienceTiers], ['kind', experienceKinds]];
const minute = 60_000;
const fresh = (value, at) => timestamp(value) && value <= at && at - value < 5 * minute;
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
const rowFields = ['id', 'scope', 'anchorName', 'kind', 'tier', 'title', 'summary', 'nextCheck', 'caution', 'support',
  'against', 'days', 'anchors', 'lastAt', 'evidence'];
const actionFields = ['action', 'minutes', 'direction', 'edition'];
const sourceFields = ['roomId', 'anchorId', 'awemeId', 'accountIds', 'startedAt', 'endedAt', 'availableAt', 'targetCostFen', 'targetCount'];

const target = value => value === null || positive(value) && value <= 1_000_000_000;

const evidenceFields = ['roomIds', 'at', 'anchorName', 'support', 'detail'];
const minutes = [10, 20, 30];

export function validExperienceRequest(request) {
  if (!hasFields(request, ['action'], ['referenceRoomId', 'scope', 'tier', 'kind', 'limit', 'offset', 'replay']) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(request)) || request.action !== 'experiencePatterns') return false;
  return (!Object.hasOwn(request, 'replay') || request.replay === 32) &&
    (!Object.hasOwn(request, 'referenceRoomId') || isAccountId(request.referenceRoomId)) &&
    (!Object.hasOwn(request, 'limit') || positive(request.limit) && request.limit <= experiencePageLimit) &&
    (!Object.hasOwn(request, 'offset') || count(request.offset)) &&
    filters.every(([key, values]) => !Object.hasOwn(request, key) || values.includes(request[key]));
}

export function knowledgeRole(state) {
  const role = state?.health?.knowledge;
  if (state?.demo || !state?.health?.directoryReady || state.health.collectorError ||
      !hasFields(role, ['admin', 'read', 'local', 'revision'], []) || !isFingerprint(role.revision) ||
      ![role.admin, role.read, role.local].every(value => typeof value === 'boolean') ||
      role.admin && (!role.local || !role.read)) return null;
  return role;
}

function validCoverage(coverage) {
  if (!hasFields(coverage, ['sessions', 'mature', 'groups', 'operators', 'windows'], [])) return false;
  const {sessions, mature, groups, operators, windows} = coverage;
  return count(sessions) && [mature, groups, operators].every(n => count(n) && n <= sessions) &&
    groups <= mature && !!mature === !!groups &&
    hasFields(windows, ['10', '20', '30'], []) && minutes.every(n =>
      count(windows[n]) && (!windows[n] || operators > 0 && mature > 0));
}

function authorizedAccounts(view) {
  if (!Array.isArray(view.accounts) || !view.accounts.length || view.accounts.length > maxAccounts) return null;
  const accounts = new Map();
  for (const row of view.accounts) {
    if (!isAccountId(row?.accountId) || accounts.has(row.accountId) || !Array.isArray(row.awemes) ||
        row.company !== undefined && row.company !== 'orgalpha' || row.awemes.length > 1200) return null;
    const handles = new Set();
    for (const item of row.awemes) {
      if (!handle(item?.awemeId) || handles.has(item.awemeId) || item.valid === false ||
          item.company !== undefined && item.company !== 'orgalpha' ||
          item.accountId !== undefined && item.accountId !== row.accountId) return null;
      handles.add(item.awemeId);
    }
    accounts.set(row.accountId, handles);
  }
  if (Object.hasOwn(view.health, 'knowledgeAccountIds')) {
    const ids = view.health.knowledgeAccountIds;
    if (!isAccountList(ids) || !ids.length || !ids.every(id => accounts.has(id))) return null;
    return new Map(ids.map(id => [id, accounts.get(id)]));
  }
  return accounts;
}

function linked({accountIds, awemeId}, accounts) {
  return isAccountList(accountIds) && accountIds.length > 0 && accountIds.every(id => accounts.get(id)?.has(awemeId));
}

function activeReference(view, accounts, roomId, at) {
  const [room, duplicate] = view.rooms.filter(row => row?.roomId === roomId);
  if (!room || duplicate || !['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null ||
      room.orderAnalysis?.source !== 'ad' || room.orderAnalysis.scope !== 'room' ||
      room.adEligible === false || room.adConflict || room.overlap || room.reportRegressed || room.corrected ||
      room.incomplete || !validOrderView(room, view.asOf, false) || !fresh(room.orderAnalysis.through, at) ||
      room.orderAnalysis.covered !== room.accountIds?.length || room.orderAnalysis.total !== room.accountIds?.length ||
      room.demo || room.mixed || room.conflict || room.company !== undefined && room.company !== 'orgalpha' ||
      !isAccountId(room.anchorId) || !timestamp(room.startedAt) || room.startedAt > room.observedAt ||
      !fresh(room.observedAt, at) || room.observedAt > view.asOf || !linked(room, accounts)) return null;
  return room;
}

const samePerson = (a, b) => a.anchorId === b.anchorId && a.awemeId === b.awemeId;

export {samePerson, text as experienceText, timestamp as experienceTime};

function readSources(data, accounts, reference, current) {
  const sources = new Map();
  const groups = new Set();
  const anchors = new Map(), handles = new Map();
  for (const room of current) {
    if (!isAccountId(room?.anchorId) || !handle(room.awemeId)) continue;
    anchors.set(room.awemeId, room.anchorId);
    handles.set(room.anchorId, room.awemeId);
  }
  for (const row of data.sources) {
    if (!hasFields(row, sourceFields, []) || !isAccountId(row.roomId) || sources.has(row.roomId) ||
        !isAccountId(row.anchorId) || !linked(row, accounts) || !timestamp(row.startedAt) ||
        anchors.has(row.awemeId) && anchors.get(row.awemeId) !== row.anchorId ||
        handles.has(row.anchorId) && handles.get(row.anchorId) !== row.awemeId ||
        !timestamp(row.endedAt) || !timestamp(row.availableAt) ||
        row.startedAt >= row.endedAt || row.endedAt + 15 * minute > row.availableAt || row.availableAt > data.asOf ||
        !target(row.targetCostFen) || !target(row.targetCount) ||
        reference && (samePerson(row, reference) && row.accountIds.toSorted().join() !== reference.accountIds.toSorted().join() ||
          row.targetCostFen !== reference.orderAnalysis.targetCostFen ||
          row.targetCount !== reference.orderAnalysis.targetCount || row.roomId === reference.roomId || row.availableAt >= reference.startedAt)) return null;
    const group = row.accountIds.toSorted().join();
    groups.add(JSON.stringify([row.anchorId, row.awemeId, group]));
    sources.set(row.roomId, {...row, group});
  }
  if (data.coverage.groups !== undefined && groups.size > data.coverage.groups) return null;
  for (const room of current) {
    const source = sources.get(room?.roomId);
    if (source && (room.status !== 'END' || room.company !== undefined && room.company !== 'orgalpha' ||
        room.orderAnalysis?.source !== 'ad' || room.orderAnalysis.scope !== 'room' ||
        room.orderAnalysis.targetCostFen !== source.targetCostFen || room.orderAnalysis.targetCount !== source.targetCount ||
        !samePerson(source, room) || room.startedAt !== source.startedAt ||
        room.endedAt !== source.endedAt || !isAccountList(room.accountIds) || room.accountIds.toSorted().join() !== source.group)) {
      return null;
    }
  }
  return sources;
}

// 共享任一主播开播日的比较只计一票，避免跨日重开或连续日对照重复计入同一批场次。
export function experienceVotes(rows) {
  const owners = new Map();
  for (const {anchorId, day, firstDay, support} of rows) {
    const end = anchorId + '/' + day, start = anchorId + '/' + firstDay;
    const unit = owners.get(end) ?? owners.get(start) ?? {anchorId, day, keys: new Set(), support: true};
    const other = owners.get(start);
    if (other && unit !== other) {
      unit.support &&= other.support;
      if (other.day > unit.day) unit.day = other.day;
      for (const key of other.keys) {
        unit.keys.add(key);
        owners.set(key, unit);
      }
    }
    unit.support &&= support;
    unit.keys.add(start).add(end);
    owners.set(start, unit).set(end, unit);
  }
  return [...new Set(owners.values())];
}

function validTier({support, against, days, anchors, tier, scope, anchorName}, coverage) {
  if (!count(support) || !count(against)) return false;
  const votes = support + against;
  if (!positive(votes) || votes > coverage.mature || !positive(days) || days > votes ||
      !positive(anchors) || anchors > votes || anchors > coverage.groups || votes > days * anchors ||
      (scope === 'personal' ? anchors !== 1 : anchors < 2 || anchorName !== '团队')) return false;
  if (tier === 'single') return votes === 1;
  if (tier === 'emerging') return support >= 2 && support > against;
  if (tier === 'reference') return votes >= 3 && support / votes >= 0.7;
  if (tier === 'stable') return votes >= 5 && days >= 2 && support / votes >= 0.8;
  return tier === 'disputed' && against > 0;
}

function validAction({action, direction, edition, minutes: n, support, against, evidence}, coverage) {
  if (!minutes.includes(n) || coverage.windows[n] < support + against || !Array.isArray(evidence) ||
      coverage.windows[n] < evidence.length || !['standard', 'marketing', 'marketingProject', 'task'].includes(edition) ||
      !['increase', 'decrease'].includes(direction)) return false;
  if (action === 'enable') return direction === 'increase';
  if (action === 'pause') return direction === 'decrease';
  return action === 'adjust' && edition === 'task' || action === 'budget' || action === 'bid';
}

function comparable({kind, action, minutes}, rooms, at) {
  const [first, second] = rooms;
  if (action) return rooms.length === 1 && at - minutes * minute >= first.startedAt && at + minutes * minute <= first.endedAt;
  if (at !== rooms.at(-1).endedAt) return false;
  if (kind === 'openingCost' || kind === 'lateCost') {
    return rooms.length === 1 && at - first.startedAt > (kind === 'openingCost' ? 30 : 120) * minute;
  }
  if (kind !== 'spendPace') return rooms.length === 2 && second.startedAt - first.endedAt <= 15 * minute;
  const opening = learningOpening(first.startedAt);
  const days = new Set();
  for (const {startedAt} of rooms) {
    const period = learningOpening(startedAt);
    if (period.weekGroup !== opening.weekGroup || period.openingPeriod !== opening.openingPeriod) return false;
    days.add(beijingDay(startedAt));
  }
  return days.size === 2;
}

function validEvidence(row, sources, reference, used) {
  const {evidence, lastAt, support, against} = row;
  if (!Array.isArray(evidence) || evidence.length < Math.min(20, support + against) || evidence.length > 20 ||
      !timestamp(lastAt) || lastAt !== evidence[0]?.at) return false;
  let previous = lastAt, person = reference;
  let goals;
  const anchors = new Set(), seen = new Set(), sides = new Set(), samples = [];
  for (const item of evidence) {
    if (!hasFields(item, evidenceFields, []) || typeof item.support !== 'boolean' || !timestamp(item.at) ||
        item.at > previous || !text(item.anchorName, 120) || !text(item.detail, 1024) ||
        !isAccountList(item.roomIds) || !item.roomIds.length || item.roomIds.length > 512) return false;
    previous = item.at;
    const rooms = item.roomIds.map(id => sources.get(id));
    const [first] = rooms;
    if (!first || rooms.some((room, i) => !room || !samePerson(first, room) || room.group !== first.group ||
        room.targetCostFen !== first.targetCostFen || room.targetCount !== first.targetCount ||
        i > 0 && rooms[i - 1].endedAt > room.startedAt) || !comparable(row, rooms, item.at)) return false;
    goals ??= first;
    if (goals.targetCostFen !== first.targetCostFen || goals.targetCount !== first.targetCount) return false;
    person ??= first;
    if (row.scope === 'personal' && (!samePerson(first, person) || item.anchorName !== row.anchorName)) return false;
    const key = rooms.at(-1).roomId + '/' + item.at;
    if (seen.has(key)) return false;
    seen.add(key);
    sides.add(item.support);
    anchors.add(first.anchorId);
    samples.push({anchorId: first.anchorId, day: beijingDay(rooms.at(-1).startedAt),
      firstDay: beijingDay(first.startedAt), support: item.support});
    for (const room of rooms) used.add(room.roomId);
  }
  if (support && !sides.has(true) || !!against !== sides.has(false) || row.tier === 'single' && sides.size !== 1) return false;
  if (evidence.length === 20) return anchors.size <= row.anchors;
  const votes = experienceVotes(samples);
  return anchors.size === row.anchors && new Set(votes.map(vote => vote.day)).size === row.days &&
    votes.length === support + against && votes.filter(vote => vote.support).length === support;
}

export function readExperiencePage({data, request, view, at, minimumAsOf, pageSize}) {
  const role = knowledgeRole(view);
  if (!role?.read || view.company !== 'orgalpha' || view.version !== '2.0' ||
      view.health.directoryReady !== true || view.health.ordersEnabled !== false ||
      !timestamp(at) || !fresh(view.asOf, at) || !fresh(view.health.directoryAt, at) || view.health.directoryAt > view.asOf ||
      !Array.isArray(view.rooms) || view.rooms.length > 65_536 ||
      !hasFields(data, ['asOf', 'admin', 'total', 'truncated', 'coverage', 'rows', 'sources', 'source', 'scope'], ['ok']) ||
      data.source !== 'ad' || data.scope !== 'room' || Object.hasOwn(data, 'ok') && data.ok !== true || role.admin !== data.admin ||
      !fresh(data.asOf, at) || !timestamp(minimumAsOf) || data.asOf < minimumAsOf ||
      !count(data.total)) return null;
  const {coverage, total, rows, truncated} = data;
  const {limit = pageSize, offset = 0, referenceRoomId} = request;
  const remaining = Math.max(0, total - offset);
  if (!Array.isArray(rows) || rows.length !== Math.min(remaining, limit) ||
      truncated !== (remaining > limit) || !Array.isArray(data.sources) ||
      data.sources.length > 65_536 || data.sources.length > coverage.mature ||
      total && !coverage.mature) return null;
  const accounts = authorizedAccounts(view);
  if (!accounts) return null;
  const reference = referenceRoomId && activeReference(view, accounts, referenceRoomId, at);
  if (referenceRoomId && (coverage.sessions !== coverage.mature || !reference && coverage.sessions)) return null;
  const sources = readSources(data, accounts, reference, view.rooms);
  return sources && {sources, reference};
}

export function validExperiencePatterns(data, request, view, at, minimumAsOf = view?.asOf) {
  if (!validExperienceRequest(request) || !validCoverage(data?.coverage)) return false;
  const page = readExperiencePage({data, request, view, at, minimumAsOf, pageSize: experiencePageSize});
  if (!page) return false;
  const {sources, reference} = page;
  const {rows, coverage} = data;
  const ids = new Set(), used = new Set();
  for (const row of rows) {
    const action = row?.kind === 'actionCost' || row?.kind === 'actionPace';
    if (!hasFields(row, rowFields, action ? actionFields : []) || !isFingerprint(row.id) || ids.has(row.id) ||
        filters.some(([key, values]) => !values.includes(row[key]) || request[key] && request[key] !== row[key]) ||
        !text(row.anchorName, 120) || !text(row.title, 100) || !text(row.summary, 1024) ||
        !text(row.nextCheck, 256) || !text(row.caution, 1024) || !validTier(row, coverage) ||
        action && !validAction(row, coverage) || !validEvidence(row, sources, reference, used)) return false;
    ids.add(row.id);
  }
  return used.size === sources.size;
}

export const reviewStates = Object.freeze(['observation', 'candidate', 'preliminary', 'validated', 'disputed']);
export const reviewPageLimit = 256;

export function validSessionReviewRequest(request) {
  if (!hasFields(request, ['action'], ['roomId', 'awemeId', 'referenceRoomId', 'status', 'offset', 'limit']) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(request)) || request.action !== 'sessionReviews') return false;
  const has = key => Object.hasOwn(request, key);
  return (!has('roomId') || isAccountId(request.roomId) && !has('referenceRoomId')) &&
    (!has('referenceRoomId') || isAccountId(request.referenceRoomId)) &&
    (!has('awemeId') || !!handle(request.awemeId)) && (!has('status') || reviewStates.includes(request.status)) &&
    (!has('offset') || count(request.offset)) && (!has('limit') || positive(request.limit) && request.limit <= reviewPageLimit);
}

function validValidation(value, row) {
  if (!hasFields(value, ['status', 'claim', 'reason', 'support', 'against', 'supportRoomIds', 'againstRoomIds'], []) ||
      !reviewStates.includes(value.status) || !text(value.reason, 512) || !count(value.support) || !count(value.against)) return false;
  const {status, claim, support, against, supportRoomIds, againstRoomIds} = value;
  if (!isAccountList(supportRoomIds) || !isAccountList(againstRoomIds) ||
      supportRoomIds.length !== Math.min(50, support) || againstRoomIds.length !== Math.min(50, against) ||
      !isAccountList([row.roomId, ...supportRoomIds, ...againstRoomIds])) return false;
  if (status === 'observation') return !support && !against && claim === '';
  if (!row.mature || row.corrected || !row.sessionSpendFen || !text(claim, 512)) return false;
  if (status === 'candidate') return !support && !against;
  if (status === 'disputed') return against > 0;
  return support > against && (status !== 'validated' || support >= 3);
}

const reviewFields = ['roomId', 'anchorId', 'awemeId', 'anchorName', 'accountIds', 'startedAt', 'endedAt', 'availableAt',
  'sessionSpendFen', 'payments', 'orderAnalysis', 'costFen', 'mature', 'corrected', 'summary', 'lesson', 'nextCheck',
  'stages', 'operatorSummary', 'aiSummary', 'limitations', 'validation'];

export function validSessionReviews(data, request, view, at, minimumAsOf = view?.asOf) {
  const role = knowledgeRole(view);
  if (!validSessionReviewRequest(request) || !role?.read || view.company !== 'orgalpha' || view.version !== '2.0' ||
      view.health.ordersEnabled !== false || !timestamp(at) || !fresh(view.asOf, at) || !fresh(view.health.directoryAt, at) ||
      view.health.directoryAt > view.asOf || !Array.isArray(view.rooms) || !timestamp(minimumAsOf) ||
      !hasFields(data, ['source', 'scope', 'admin', 'asOf', 'total', 'rows', 'truncated'], ['ok']) ||
      data.source !== 'ad' || data.scope !== 'room' || role.admin !== data.admin || Object.hasOwn(data, 'ok') && data.ok !== true ||
      !fresh(data.asOf, at) || data.asOf < minimumAsOf || !count(data.total) || !Array.isArray(data.rows)) return false;
  const {offset = 0, limit = reviewPageLimit, referenceRoomId} = request;
  const remaining = Math.max(0, data.total - offset);
  if (data.rows.length !== Math.min(remaining, limit) || data.truncated !== (remaining > limit)) return false;
  const accounts = authorizedAccounts(view);
  if (!accounts) return false;
  const reference = referenceRoomId && activeReference(view, accounts, referenceRoomId, at);
  if (referenceRoomId && !reference && data.total) return false;
  const ids = new Set();
  for (const row of data.rows) {
    if (!hasFields(row, reviewFields, []) || !isAccountId(row.roomId) || ids.has(row.roomId) ||
        !isAccountId(row.anchorId) || !linked(row, accounts) || !text(row.anchorName, 120) ||
        !validOrderView(row, data.asOf, true) || row.orderAnalysis.source !== 'ad' || row.orderAnalysis.scope !== 'room' ||
        row.orderAnalysis.spendFen !== row.sessionSpendFen || row.orderAnalysis.count !== row.payments ||
        !timestamp(row.availableAt) || row.availableAt < row.endedAt || row.availableAt > data.asOf ||
        typeof row.mature !== 'boolean' || typeof row.corrected !== 'boolean' ||
        row.mature && (row.corrected || row.availableAt < row.endedAt + 15 * minute) ||
        row.costFen !== (row.mature ? row.orderAnalysis.costFen : null) ||
        ![row.summary, row.lesson, row.nextCheck, row.operatorSummary, row.aiSummary].every(value => text(value, 2048)) ||
        ![row.stages, row.limitations].every(list => Array.isArray(list) && list.length <= 20 && list.every(s => text(s, 1024))) ||
        !validValidation(row.validation, row) || request.roomId && request.roomId !== row.roomId ||
        request.awemeId && request.awemeId !== row.awemeId || request.status && request.status !== row.validation.status ||
        reference && (!samePerson(row, reference) || !row.mature || row.roomId === reference.roomId ||
          row.availableAt >= reference.startedAt || row.accountIds.toSorted().join() !== reference.accountIds.toSorted().join() ||
          row.orderAnalysis.targetCostFen !== reference.orderAnalysis.targetCostFen ||
          row.orderAnalysis.targetCount !== reference.orderAnalysis.targetCount)) return false;
    for (const item of view.rooms) {
      if (item?.roomId !== row.roomId) {
        if (item?.awemeId === row.awemeId && item.anchorId && item.anchorId !== row.anchorId ||
            item?.anchorId === row.anchorId && item.awemeId !== row.awemeId) return false;
        continue;
      }
      const a = item.orderAnalysis;
      if (item.status !== 'END' || item.company !== undefined && item.company !== 'orgalpha' ||
          !samePerson(row, item) || item.demo || item.adConflict || item.reportRegressed || item.overlap ||
          item.conflict || item.mixed || item.incomplete || item.adEligible === false ||
          item.startedAt !== row.startedAt || item.endedAt !== row.endedAt ||
          !isAccountList(item.accountIds) || row.accountIds.toSorted().join() !== item.accountIds.toSorted().join() ||
          ['source', 'scope', 'count', 'spendFen', 'targetCostFen', 'targetCount', 'from', 'through', 'covered', 'total']
            .some(key => a?.[key] !== row.orderAnalysis[key])) return false;
    }
    ids.add(row.roomId);
  }
  return true;
}

export function sharedCardProof(key, room, card) {
  const a = room?.orderAnalysis;
  if (!isFingerprint(key) || room?.mature !== true || room.corrected || room.demo || room.status !== 'END' ||
      room.company !== undefined && room.company !== 'orgalpha' || room.roomId !== card?.sourceRoomId ||
      !isAccountList(room.accountIds) || !room.accountIds.length || a?.source !== 'ad' || a.scope !== 'room' ||
      !validOrderView(room, room.observedAt, true) || !positive(a.targetCostFen) || !positive(a.targetCount) ||
      card.condition?.targetCostFen !== a.targetCostFen || card.condition?.targetOrders !== a.targetCount) return null;
  return ['orgalpha', 'ad', 'room', key, room.roomId, room.accountIds.toSorted(), room.startedAt, room.endedAt,
    a.spendFen, a.count, a.targetCostFen, a.targetCount];
}
