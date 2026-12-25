import {staleMs} from './learning-policy.mjs';
import {sequenceFields, strategyFields, validDuring, validSequence, validStrategy} from './operator-sequence-reader.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {experienceScopes, experienceText, experienceTiers, experienceTime, knowledgeRole, readExperiencePage,
  samePerson} from './experience-reader.mjs';
import {handle, hasFields, isAccountId, isAccountList, isFingerprint} from './client-validation.mjs';

const isAmountFen = n => Number.isSafeInteger(n) && n > 0 && n / 100 < 2 ** 46;
export const operatorPageSize = 20;
export const operatorPageLimit = 50;
export const operatorKinds = Object.freeze(['bidUp', 'bidDown', 'budgetUp', 'budgetDown', 'enable', 'pause',
  'rateUp', 'rateDown', 'mixed']);
export const operatorStages = Object.freeze(['opening', 'steady', 'late']);
export const operatorTiers = Object.freeze(['observation', ...experienceTiers]);
export const operatorQualities = Object.freeze(['comparable', 'observed', 'incomplete']);

const minute = 60_000;
const shortGap = 90_000;
const shortSpan = 5 * minute;
const sequenceGap = 7 * minute;
const sequenceSpan = 10 * minute;
const minutes = [3, 5, 10, 20, 30];
const priority = [10, 20, 30, 5, 3];
const windowKeys = minutes.map(String);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const rate = value => positive(value) && value <= 99;
const reasons = ['unknown', 'scale', 'control', 'stopLoss', 'test', 'recover', 'closing', 'other'];
const coverageFields = ['sessions', 'mature', 'withLogs', 'actions', 'episodes', ...operatorQualities];
const changeFields = ['at', 'source', 'edition', 'action', 'previous', 'next', 'compound'];
const rateFields = ['rateBefore', 'rateAfter'];
const lessonFields = ['id', 'anchorName', 'scope', 'kind', 'stage', 'tier', 'title', 'summary', 'nextCheck', 'caution',
  'episodes', 'actions', 'support', 'against', 'observed', 'days', 'anchors', 'lastAt', 'evidence'];
const evidenceFields = ['roomId', 'episodeId', 'at', 'outcome'];
const episodeFields = ['id', 'roomId', 'anchorName', 'kind', 'at', 'until', 'stage', 'changes', 'windows', 'primary',
  'quality', 'corrected', 'complete'];
const segmentFields = ['from', 'through', 'spendFen', 'payments'];
const windowFields = ['minutes', 'before', 'after', 'status'];
const isCases = view => view === 'episodes' || view === 'sequences';
const optional = ['replay', 'view', 'referenceRoomId', 'roomId', 'awemeId', 'scope', 'kind', 'stage', 'tier', 'quality', 'limit', 'offset'];
const filters = [['kind', operatorKinds], ['stage', operatorStages], ['scope', experienceScopes],
  ['tier', operatorTiers], ['quality', operatorQualities]];

export function knowledgeAccounts(view) {
  const role = knowledgeRole(view);
  if (!role?.read || view.company !== 'orgalpha' || view.version !== '2.0' || !Array.isArray(view.accounts)) return null;
  const visible = view.accounts.map(row => row?.accountId);
  if (!isAccountList(visible)) return null;
  const ids = role.admin && !Object.hasOwn(view.health, 'knowledgeAccountIds') ? visible : view.health.knowledgeAccountIds;
  if (!isAccountList(ids) || !ids.length) return null;
  const directory = new Set(visible);
  return ids.every(id => directory.has(id)) ? new Set(ids.toSorted()) : null;
}

export function coversKnowledge(accounts, accountIds) {
  return !!accounts && isAccountList(accountIds) && accountIds.length > 0 && accountIds.every(id => accounts.has(id));
}

export function validOperatorRequest(request) {
  if (!hasFields(request, ['action'], optional) || request.action !== 'operatorLessons' ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(request))) return false;
  const has = key => Object.hasOwn(request, key);
  const episodes = isCases(request.view);
  return (!has('replay') || request.replay === 32) &&
    (!has('view') || episodes || request.view === 'lessons' || request.view === 'strategies') &&
    (!has('referenceRoomId') || isAccountId(request.referenceRoomId)) &&
    (!has('roomId') || episodes && !has('referenceRoomId') && isAccountId(request.roomId)) &&
    (!has('awemeId') || !has('referenceRoomId') && !has('roomId') && !!handle(request.awemeId)) &&
    (episodes ? !has('scope') && !has('tier') : !has('quality')) &&
    (!has('limit') || positive(request.limit) && request.limit <= operatorPageLimit) &&
    (!has('offset') || count(request.offset)) &&
    filters.every(([key, values]) => !has(key) || values.includes(request[key]));
}

export function validOperatorReasonCode(code) {
  return reasons.includes(code);
}

export function validOperatorReasonRequest(request) {
  return hasFields(request, ['action', 'roomId', 'episodeId', 'updatedAt', 'code'], []) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(request)) && request.action === 'operatorReason' &&
    isAccountId(request.roomId) && isFingerprint(request.episodeId) && validOperatorReasonCode(request.code) &&
    (request.updatedAt === 0 || experienceTime(request.updatedAt));
}

function validReason(reason, asOf) {
  return hasFields(reason, ['code', 'updatedAt'], []) && validOperatorReasonCode(reason.code) &&
    experienceTime(reason.updatedAt) && reason.updatedAt <= asOf;
}

export function validOperatorReasonResult(data, request, at) {
  return hasFields(data, ['roomId', 'episodeId', 'reason'], []) && data.roomId === request.roomId &&
    data.episodeId === request.episodeId && validReason(data.reason, at) && data.reason.code === request.code &&
    data.reason.updatedAt >= request.updatedAt;
}

export function operatorStage(at, startedAt) {
  const elapsed = at - startedAt;
  return elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
}

export function operatorKind({changes}) {
  const kinds = new Set();
  for (const {action, previous, next} of changes) {
    if (action === 'enable' || action === 'pause') kinds.add(action);
    else kinds.add((action === 'adjust' ? 'rate' : action) + (next > previous ? 'Up' : 'Down'));
  }
  return kinds.size === 1 ? kinds.values().next().value : 'mixed';
}

export function operatorPath({changes, kind, objects}, strategy) {
  const path = [];
  for (const change of changes) {
    let name = operatorKind({changes: [change]});
    if (change.compound) name += change.rateAfter > change.rateBefore ? '+rateUp' : '+rateDown';
    if (name !== path.at(-1)) path.push(name);
  }
  const coordinated = kind === 'mixed' && (strategy === 'scale' || strategy === 'control') &&
    changes.every(c => (c.action === 'bid' || c.action === 'budget') && !c.compound) &&
    new Set(objects).size === 1 && changes.at(-1).at - changes[0].at <= shortGap;
  return {path, coordinated, pattern: coordinated ? 'bid+budget' : path};
}

export function rateOperatorVotes(votes, eligible, hasSupport) {
  const n = votes.length, support = votes.filter(v => v.support).length, against = n - support;
  const recentMisses = n >= 2 && !votes[0].support && !votes[1].support;
  let tier = 'observation';
  if (n === 1 && !(against && hasSupport)) tier = 'single';
  else if (n && (support <= against || recentMisses)) tier = 'disputed';
  else if (eligible && n >= 5 && support * 5 >= n * 4 && new Set(votes.map(v => v.day)).size >= 2) tier = 'stable';
  else if (eligible && n >= 3 && support * 10 >= n * 7) tier = 'reference';
  else if (n) tier = 'emerging';
  return {support, against, tier, recentMisses};
}

export function episodeQuality(windows) {
  const ranked = windows.toSorted((a, b) => priority.indexOf(a.minutes) - priority.indexOf(b.minutes));
  const window = ranked.find(row => row.status === 'ready') ?? ranked.find(row => row.before && row.after) ??
    ranked.find(row => row.before || row.after);
  const primary = window?.minutes ?? null;
  const quality = window?.status === 'ready' && primary >= 10 ? 'comparable' :
    window?.before && window.after ? 'observed' : 'incomplete';
  return {primary, quality};
}

export function validOperatorChange(change) {
  if (!hasFields(change, changeFields, change?.compound === true ? rateFields : [])) return false;
  const {at, source, edition, action, previous, next, compound, rateBefore, rateAfter} = change;
  if (!experienceTime(at) || !['platform', 'manual', 'managed'].includes(source) || source === 'platform' && at % 1000 ||
      !['standard', 'marketing', 'marketingProject', 'project', 'task'].includes(edition) ||
      (edition === 'project' || edition === 'marketingProject') && source !== 'platform' ||
      typeof compound !== 'boolean' || previous === next) return false;
  if (compound && (source !== 'platform' || edition !== 'task' || action !== 'bid' ||
      !rate(rateBefore) || !rate(rateAfter) || rateBefore === rateAfter)) return false;
  if (action === 'enable') return previous === false && next === true;
  if (action === 'pause') return previous === true && next === false;
  if (action === 'adjust') return edition === 'task' && rate(previous) && rate(next);
  return (action === 'bid' || action === 'budget') && isAmountFen(previous) && isAmountFen(next);
}

export function knownOperatorChange(change) {
  if (change.edition === 'project') return false;
  if (change.edition === 'marketingProject') return validOperatorChange(change);
  if (!change.compound) return true;
  if (!validOperatorChange(change)) return false;
  const {previous, next, rateBefore, rateAfter} = change;
  // 两次任务出价须能从同一笔项目出价按增幅四舍五入到分。
  const factor = BigInt(100 + rateBefore);
  const base = (BigInt(previous) * 100n + factor / 2n) / factor;
  const bid = rate => (base * BigInt(100 + rate) + 50n) / 100n;
  return bid(rateBefore) === BigInt(previous) && bid(rateAfter) === BigInt(next);
}

export function operatorSequence(changes) {
  const first = changes[0], span = changes.at(-1).at - first.at;
  if (span > sequenceSpan) return null;
  let short = span <= shortSpan;
  for (let i = 1; i < changes.length; i++) {
    const gap = changes[i].at - changes[i - 1].at;
    if (gap < 0 || gap > sequenceGap || changes[i].source !== first.source) return null;
    if (gap > shortGap) short = false;
  }
  if (short) return 'short';
  // 沿用旧项目的短间隔分组，补全版别不能合并已有的操作组及标注。
  if (first.edition === 'marketingProject') return null;
  const last = new Map(), up = first.next > first.previous;
  for (const change of changes) {
    const {action, edition, previous, next, at} = change;
    if (!['bid', 'budget', 'adjust'].includes(action) || edition !== first.edition ||
        (next > previous) !== up || !knownOperatorChange(change)) return null;
    const prior = last.get(action);
    if (prior) {
      if (at - prior.at > sequenceGap || previous !== prior.next || change.compound !== prior.compound ||
          change.compound && change.rateBefore !== prior.rateAfter) return null;
    } else if (last.size && (action === 'adjust' || first.action === 'adjust' ||
        at - last.get(first.action).at > shortGap)) return null;
    last.set(action, change);
  }
  return 'continuous';
}

export function operatorWindowThrough({before, after}) {
  return after?.through ?? before?.through ?? 0;
}

function validWindowCounts({windows, comparable, observed}) {
  return minutes.every(n => count(windows[n]) && windows[n] <= (n >= 10 ? comparable : comparable + observed)) &&
    comparable <= windows[10] + windows[20] + windows[30];
}

function validCoverage(coverage) {
  if (!hasFields(coverage, [...coverageFields, 'windows'], []) || !coverageFields.every(key => count(coverage[key])) ||
      !hasFields(coverage.windows, windowKeys, [])) return false;
  const {sessions, mature, withLogs, actions, episodes, comparable, observed, incomplete} = coverage;
  return sessions >= mature && mature >= withLogs && withLogs <= episodes && episodes <= actions && actions <= 128 * withLogs &&
    episodes === comparable + observed + incomplete && validWindowCounts(coverage);
}

function validSegment(segment, room, span, allowShort) {
  if (!hasFields(segment, segmentFields, [])) return false;
  const {from, through, spendFen, payments} = segment;
  const duration = through - from;
  return experienceTime(from) && experienceTime(through) && from >= room.startedAt && through <= room.endedAt &&
    count(spendFen) && count(payments) && duration > 0 && duration <= span + 2 * minute &&
    (duration >= span || allowShort && through === room.endedAt);
}

function validWindow(window, expected, episode, room, certain, sequence) {
  if (!hasFields(window, sequence ? [...windowFields, 'during'] : windowFields, []) || window.minutes !== expected) return false;
  const {before, after, status} = window;
  const span = expected * minute;
  if (before !== null && (!validSegment(before, room, span, false) || before.through > episode.at ||
      episode.at - before.through > 2 * minute)) return false;
  if (after !== null && (!validSegment(after, room, span, true) || after.from < episode.until ||
      after.from - episode.until > (sequence ? 3 : 2) * minute)) return false;
  if (sequence && (!validDuring(window) || after && after.from - episode.until > 2 * minute &&
      !['uncertain', 'corrected'].includes(status))) return false;
  if (status === 'corrected') return episode.corrected;
  if (!certain) return status === 'uncertain';
  if (status === 'interference' || status === 'uncertain') return true;
  if (after && after.through - after.from < span) return status === 'partial';
  if (!before || !after) return status === 'missing';
  return status === 'ready' && (before.spendFen > 0 || after.spendFen > 0);
}

export function operatorBaselineDistance(a, b) {
  if (!a.spendFen || !b.spendFen || (a.payments === 0) !== (b.payments === 0)) return Infinity;
  const ratio = (a.through - a.from) / (b.through - b.from);
  const spend = Math.abs(Math.log(a.spendFen / b.spendFen / ratio));
  const pace = a.payments ? Math.abs(Math.log(a.payments / b.payments / ratio)) : 0;
  return spend > Math.log(1.5) || pace > Math.log(1.5) ? Infinity : spend + pace;
}

function validBaseline({baseline, primary, quality, stage, windows}, room) {
  if (!hasFields(baseline, ['minutes', 'before', 'after'], []) || quality !== 'comparable' ||
      baseline.minutes !== primary) return false;
  const {before, after} = baseline;
  const actual = windows.find(row => row.minutes === primary).before;
  return validSegment(before, room, primary * minute, false) && validSegment(after, room, primary * minute, false) &&
    before.through === after.from && after.through <= actual.from && operatorStage(before.from, room.startedAt) === stage &&
    Number.isFinite(operatorBaselineDistance(before, actual));
}

export function validOperatorEpisode(row, room, sequence) {
  const {at, until, changes, corrected, complete, windows} = row;
  if (!room || !experienceTime(at) || !experienceTime(until) || at < room.startedAt || at >= until ||
      until > room.endedAt || operatorStage(at, room.startedAt) !== row.stage || typeof corrected !== 'boolean' ||
      typeof complete !== 'boolean' || !Array.isArray(changes) || changes.length > 128 || changes[0]?.at !== at ||
      !Array.isArray(windows) || windows.length !== minutes.length) return false;
  if (Object.hasOwn(row, 'ownerEvidence') && (row.ownerEvidence !== 'historical' || complete ||
      Object.hasOwn(row, 'baseline'))) return false;
  const source = changes[0].source;
  let certain = complete;
  for (const change of changes) {
    if (!validOperatorChange(change) || change.at >= until) return false;
    if (!knownOperatorChange(change)) certain = false;
  }
  const previous = changes.at(-1).at;
  if (!sequence && !operatorSequence(changes)) return false;
  if (source === 'platform' && until !== previous + 1000) return false;
  if (until - 1 - previous > 2 * minute) certain = false;
  if (operatorKind(row) !== row.kind ||
      !minutes.every((n, i) => validWindow(windows[i], n, row, room, certain, sequence)) ||
      corrected !== windows.some(window => window.status === 'corrected')) return false;
  const {primary, quality} = episodeQuality(windows);
  return row.primary === primary && row.quality === quality && (!sequence || validSequence(row, room)) &&
    (!Object.hasOwn(row, 'baseline') || validBaseline(row, room));
}

function validTier(row, coverage, strategy) {
  if (strategy && !validStrategy(row)) return false;
  const {episodes, actions, support, against, observed, days, anchors, tier, scope, anchorName} = row;
  if (![episodes, actions, days, anchors].every(positive) || ![support, against, observed].every(count)) return false;
  const joint = Object.hasOwn(row, 'jointDirection');
  if (joint && (row.kind !== 'mixed' || !['up', 'down'].includes(row.jointDirection) || actions < 2 * episodes)) return false;
  const votes = support + against, counted = episodes - observed;
  if (episodes > coverage.episodes || actions < episodes || actions > coverage.actions ||
      counted > coverage.comparable || votes > counted || !!votes !== !!counted || votes > days * anchors ||
      Math.max(days, anchors, votes) > Math.min(coverage.withLogs, episodes) ||
      (scope === 'personal' ? anchors !== 1 : anchors < 2 || anchorName !== '团队')) return false;
  if (!votes) return tier === 'observation';
  if (!strategy && row.kind === 'mixed' && !joint) return false;
  if (tier === 'single') return votes === 1;
  if (tier === 'emerging') return support >= 2 && support > against;
  if (tier === 'reference') return votes >= 3 && support / votes >= 0.7;
  if (tier === 'stable') return votes >= 5 && days >= 2 && support / votes >= 0.8;
  return tier === 'disputed' && against > 0;
}

function validLesson(row, page, seen, used) {
  const {evidence, lastAt, scope, support, against, observed, episodes} = row;
  if (!experienceText(row.title, 100) || !experienceText(row.summary, 1024) ||
      !experienceText(row.nextCheck, 256) || !experienceText(row.caution, 1024) ||
      !Array.isArray(evidence) || evidence.length !== Math.min(episodes, 8) || lastAt !== evidence[0]?.at) return false;
  let latest = lastAt, person = page.reference, observations = 0;
  const anchors = new Set(), days = new Set(), sides = new Set(), votes = new Map();
  for (const item of evidence) {
    if (!hasFields(item, evidenceFields, []) || !isFingerprint(item.episodeId) || seen.has(item.episodeId) ||
        !experienceTime(item.at) || item.at > latest || !['support', 'against', 'observed'].includes(item.outcome)) return false;
    const room = page.sources.get(item.roomId);
    if (!room || item.at < room.startedAt || item.at >= room.endedAt ||
        operatorStage(item.at, room.startedAt) !== row.stage) return false;
    const first = page.sources.get(evidence[0].roomId);
    if (first.targetCostFen !== room.targetCostFen || first.targetCount !== room.targetCount) return false;
    person ??= room;
    if (scope === 'personal' && !samePerson(person, room)) return false;
    latest = item.at;
    const day = beijingDay(room.startedAt);
    seen.add(item.episodeId);
    used.add(item.roomId);
    days.add(day);
    anchors.add(room.anchorId);
    sides.add(item.outcome);
    if (item.outcome === 'observed') {
      observations++;
      continue;
    }
    if (room.endedAt - item.at <= 10 * minute) return false;
    const key = room.anchorId + '/' + day;
    votes.set(key, votes.get(key) !== false && item.outcome === 'support');
  }
  const omitted = episodes - evidence.length;
  if (anchors.size > row.anchors || anchors.size + omitted < row.anchors || scope === 'team' && anchors.size < 2 ||
      days.size > row.days || days.size + omitted < row.days || observations > observed || observations + omitted < observed ||
      !!observed !== sides.has('observed') || support && !sides.has('support') || !!against !== sides.has('against') ||
      row.tier === 'single' && sides.has('against') && sides.has('support')) return false;
  const counterexamples = [...votes.values()].filter(value => !value).length;
  return counterexamples <= against && counterexamples + omitted >= against && votes.size <= support + against &&
    support + against <= votes.size + omitted - (observed - observations);
}

function conflictingWindows(row, other, sequence) {
  return row.windows.some((window, i) => {
    const peer = other.windows[i];
    if (window.status !== 'ready' && peer.status !== 'ready') return false;
    if (sequence && (window.status !== 'ready' || peer.status !== 'ready')) {
      const [sample, action] = window.status === 'ready' ? [window, other] : [peer, row];
      return sample.before.from < action.until && action.at < sample.after.through;
    }
    return (window.before?.from ?? row.at) < (peer.after?.through ?? other.until) &&
      (peer.before?.from ?? other.at) < (window.after?.through ?? row.until);
  });
}

function validEpisodes({rows, coverage, total}, request, page, used) {
  const sequence = request.view === 'sequences';
  const expected = request.quality ? coverage[request.quality] : coverage.episodes;
  if (total > expected || !request.referenceRoomId && !request.kind && !request.stage && total !== expected) return false;
  const remaining = {...coverage, windows: {...coverage.windows}};
  const byRoom = new Map();
  for (const row of rows) {
    const room = page.sources.get(row.roomId);
    if (!validOperatorEpisode(row, room, sequence) || --remaining[row.quality] < 0) return false;
    if (Object.hasOwn(row, 'reason') && !validReason(row.reason, room.availableAt)) return false;
    remaining.actions -= row.changes.length;
    const range = byRoom.get(room) ?? {clean: -1, corrected: Infinity, rows: [], ownerEvidence: row.ownerEvidence};
    if (range.ownerEvidence !== row.ownerEvidence) return false;
    for (const window of row.windows) {
      if (window.status === 'ready') remaining.windows[window.minutes]--;
      const through = operatorWindowThrough(window);
      if (window.status === 'corrected') range.corrected = Math.min(range.corrected, through);
      else range.clean = Math.max(range.clean, through);
    }
    if (range.clean >= range.corrected || range.rows.some(other => conflictingWindows(row, other, sequence))) return false;
    range.rows.push(row);
    byRoom.set(room, range);
    used.add(row.roomId);
  }
  const omitted = coverage.episodes - rows.length;
  return remaining.actions >= omitted && remaining.actions <= 128 * omitted &&
    coverage.withLogs - used.size <= omitted && validWindowCounts(remaining);
}

function validLessons({rows, coverage, total}, request, page, used) {
  const maximum = request.scope || request.awemeId ? coverage.episodes : coverage.episodes + Math.floor(coverage.episodes / 2);
  if (total > maximum || request.awemeId && request.scope === 'team' && total > 0) return false;
  const groups = new Map(experienceScopes.map(scope => [scope, {episodes: 0, actions: 0, counted: 0, seen: new Set()}]));
  for (const row of rows) {
    const group = groups.get(row.scope);
    if (request.awemeId && row.scope !== 'personal' || !validTier(row, coverage, request.view === 'strategies') ||
        !validLesson(row, page, group.seen, used)) return false;
    group.episodes += row.episodes;
    group.actions += row.actions;
    group.counted += row.episodes - row.observed;
    if (group.episodes > coverage.episodes || group.counted > coverage.comparable ||
        coverage.actions - group.actions < coverage.episodes - group.episodes) return false;
  }
  if (!request.referenceRoomId && request.scope !== 'team' && !request.kind && !request.stage && !request.tier &&
      rows.length === total) {
    const personal = groups.get('personal');
    return personal.episodes === coverage.episodes && personal.actions === coverage.actions;
  }
  return true;
}

function validStudy(row) {
  const item = row.study;
  if (!item || !row.complete || row.ownerEvidence || ['managed', 'closing'].includes(row.strategy) ||
      !hasFields(item, ['level'], ['control', 'phase', 'effect']) ||
      !['path', 'watch', 'positive', 'negative', 'neutral', 'conflict'].includes(item.level)) return false;
  if (item.level === 'positive' && row.outcome !== 'support' || item.level === 'negative' && row.outcome !== 'against') return false;
  const fields = Object.keys(item).filter(key => key !== 'level');
  return fields.length > 0 && fields.every(key => experienceText(item[key], 360) &&
    !/[a-zA-Z@<>]|\d{11}/u.test(item[key]));
}

export function validOperatorLessons(data, request, view, at, minimumAsOf = view?.asOf, original) {
  if (!validOperatorRequest(request) || !validCoverage(data?.coverage)) return false;
  const page = readExperiencePage({data, request, view, at, minimumAsOf, pageSize: operatorPageSize});
  if (!page || page.sources.size > data.coverage.withLogs || request.roomId && data.coverage.sessions > 1) return false;
  if (original && (!page.reference || page.reference.startedAt !== original.startedAt ||
      !samePerson(page.reference, original) || page.reference.roomId !== original.roomId ||
      page.reference.accountIds.toSorted().join() !== original.accountIds.toSorted().join())) return false;
  for (const room of page.sources.values()) {
    if (page.reference && page.reference.startedAt - room.endedAt > staleMs) return false;
    if (request.roomId && room.roomId !== request.roomId || request.awemeId && room.awemeId !== request.awemeId) return false;
  }
  const episodes = isCases(request.view);
  const required = request.view === 'sequences' ? [...episodeFields, ...sequenceFields] :
    request.view === 'strategies' ? [...lessonFields, ...strategyFields] : episodes ? episodeFields : lessonFields;
  const allowed = request.view === 'sequences' ? ['baseline', 'ownerEvidence', 'checkpoints', 'reason', 'study'] :
    episodes ? ['baseline', 'reason', 'ownerEvidence'] : request.view === 'strategies' ? ['jointDirection', 'contrast'] : ['jointDirection'];
  const ids = new Set(), used = new Set();
  for (const row of data.rows) {
    if (Object.hasOwn(row, 'study') && !validStudy(row) ||
        Object.hasOwn(row, 'contrast') && (!experienceText(row.contrast, 160) ||
          !row.summary?.includes?.('场景复核｜') || !/^改善路径[一-龥、→…]+，走弱路径[一-龥、→…]+。$/u.test(row.contrast))) return false;
    if (!hasFields(row, required, allowed) || !isFingerprint(row.id) || ids.has(row.id) || !experienceText(row.anchorName, 120) ||
        filters.some(([key, values]) => required.includes(key) && (!values.includes(row[key]) ||
          request[key] && request[key] !== row[key]))) return false;
    ids.add(row.id);
  }
  const validate = episodes ? validEpisodes : validLessons;
  return validate(data, request, page, used) && used.size === page.sources.size;
}
