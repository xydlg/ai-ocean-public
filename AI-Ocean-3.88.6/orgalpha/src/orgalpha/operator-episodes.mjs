import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {localSeries, observedStatus, unresolvedPause} from './decision-local.mjs';
import {operatorBarriers} from './operator-barriers.mjs';
import {episodeQuality, knownOperatorChange, operatorSequence, operatorStage, operatorWindowThrough,
  validOperatorChange} from './operator-reader.mjs';
import {adReadings, comparison, delayed, earlierBaseline, intersects, validAdRoom, validInterval} from './operator-window-ad.mjs';
import {isAccountId, isFingerprint, isTemplateId} from './server-config.mjs';

function changeOf(row, room) {
  if (!validInterval(row) || row.at < room.startedAt || row.until > room.endedAt || row.roomId !== room.roomId ||
      !room.accountIds.includes(row.accountId) || !isAccountId(row.targetId) || !isTemplateId(row.id) ||
      row.source === 'platform' && row.until !== row.at + 1000) return null;
  const {at, source, edition, action, previous, next, compound = false, rateBefore, rateAfter} = row;
  const change = {at, source, edition, action, previous, next, compound};
  if (rateBefore !== undefined || rateAfter !== undefined) Object.assign(change, {rateBefore, rateAfter});
  return validOperatorChange(change) ? change : null;
}

function uniqueEvents(room, source) {
  const unique = new Map();
  let complete = source.complete === true && source.ownerEvidence === undefined &&
    source.interference.every(row => validInterval(row) &&
      (!Object.hasOwn(row, 'requestHash') || isFingerprint(row.requestHash)));
  for (const event of source.events) {
    const change = changeOf(event, room);
    if (!change) {
      complete = false;
      continue;
    }
    if (!unique.has(event.id)) unique.set(event.id, {event, change});
    else if (!isDeepStrictEqual(unique.get(event.id)?.event, event)) {
      unique.set(event.id, null);
      complete = false;
    }
  }
  return {entries: [...unique.values()].filter(Boolean).sort((a, b) => a.change.at - b.change.at), complete};
}

export function operatorEvidenceBase({room, source, facts, at}) {
  if (!validAdRoom(room, at) || !Array.isArray(source?.events) || !source.events.length || source.events.length > 128 ||
      !Array.isArray(source.interference) || source.events.length + source.interference.length > 4096 ||
      source.ownerEvidence !== undefined && source.ownerEvidence !== 'historical' ||
      source.availableAt !== undefined && (!Number.isSafeInteger(source.availableAt) ||
        source.availableAt < room.endedAt || source.availableAt > at)) return null;
  const {entries, complete} = uniqueEvents(room, source);
  const {runs, correctionFrom, gaps, windowReliable, observable} = adReadings(room, facts);
  const local = complete && observable && localSeries(room, runs[0].points);
  const blocks = local ? source.interference.concat(local.blocks) : source.interference;
  if (local) runs[0].points = local.points;
  return {entries, complete, blocks, runs, correctionFrom: local ? room.endedAt : correctionFrom,
    gaps: local ? [] : gaps, reliable: complete && windowReliable, local: !!local};
}

export function windowStatus(item, base, group, blocks, peers, span) {
  const {before, after} = item;
  if (operatorWindowThrough(item) >= base.correctionFrom) return 'corrected';
  if (!base.reliable && !base.local || group.uncertain || item.late || base.gaps.some(gap => intersects(item, gap))) return 'uncertain';
  if (blocks.some(block => intersects(item, block)) ||
      peers.some(other => other !== item && intersects(item, other))) return 'interference';
  if (after && after.through - after.from < span) return 'partial';
  if (!before || !after) return 'missing';
  return before.spendFen || after.spendFen ? 'ready' : 'uncertain';
}

function groupEvents(entries, metadata) {
  const current = new Map(), groups = [];
  for (const {event, change} of entries) {
    const {at, source} = change;
    const target = event.accountId + '/' + event.edition + '/' + event.targetId;
    const operator = metadata?.byId.get(event.id)?.operator;
    const actor = operator ? JSON.stringify([source, event.accountId, operator]) : event.id;
    let group = current.get(actor);
    const sequence = group && operatorSequence([...group.changes, change]);
    if (!sequence || sequence === 'continuous' && group.target !== target) {
      group = {at, until: event.until, changes: [], ids: [], uncertain: false, target};
      current.set(actor, group);
      groups.push(group);
    }
    if (group.target !== target) group.target = null;
    group.until = Math.max(group.until, event.until);
    group.changes.push(change);
    group.ids.push(event.id);
    group.uncertain ||= delayed(event) || !knownOperatorChange(change);
  }
  return groups;
}

export function buildOperatorEpisodes(input) {
  const base = operatorEvidenceBase(input);
  if (!base) return [];
  const {room, source} = input;
  const groups = groupEvents(base.entries, source.sequenceMeta);
  const exclusions = [...source.events, ...base.blocks, ...base.gaps].sort((a, b) => a.at - b.at);
  const points = groups.map(group => base.runs.findLast(run => run.from <= group.at).points);
  const barriers = groups.map((group, i) => operatorBarriers(group, base.blocks, source.sequenceMeta, points[i], false));
  const episodes = groups.map(({ids, at, until, changes}) => ({
    id: createHash('sha256').update(JSON.stringify(['orgalpha', 'ad', 'room', 'episode-v1',
      room.roomId, room.binding, room.startedAt, room.anchorId, ids])).digest('hex'),
    at, until, stage: operatorStage(at, room.startedAt), changes, windows: [], corrected: false,
    complete: base.complete, ...unresolvedPause(changes, base.local),
    ...(source.ownerEvidence && {ownerEvidence: source.ownerEvidence}),
  }));
  for (const minutes of [3, 5, 10, 20, 30]) {
    const span = minutes * 60_000;
    const samples = groups.map((group, i) => {
      const sample = comparison(group, room, points[i], span);
      return sample.late ? {...sample, after: null, until: group.until} : sample;
    });
    for (const [i, item] of samples.entries()) {
      const {before, after} = item;
      const status = windowStatus(item, base, groups[i], barriers[i], samples, span);
      episodes[i].corrected ||= status === 'corrected';
      episodes[i].windows.push({minutes, before, after, status: observedStatus(status, base.local)});
    }
  }
  return episodes.map((episode, i) => {
    const value = {...episode, ...episodeQuality(episode.windows)};
    const baseline = earlierBaseline(value, room, points[i], exclusions);
    return baseline ? {...value, baseline} : value;
  });
}
