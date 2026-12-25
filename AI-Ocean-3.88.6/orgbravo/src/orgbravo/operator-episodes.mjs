import {localSeries, observedStatus, unresolvedPause} from './decision-local.mjs';
import {operatorBarriers} from './operator-barriers.mjs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {delayed, intersects, matureReceipt, operatorComparison, operatorReadings, operatorSegment,
  operatorToleranceMs, validInterval, validOperatorRoom, validRequest} from './learning-operator-windows.mjs';
import {episodeQuality, knownOperatorChange, operatorSequence, operatorStage, operatorWindowThrough,
  validOperatorChange} from './operator-reader.mjs';
import {isAccountId, isTemplateId} from './server-config.mjs';

const minute = 60_000;
const horizons = [3, 5, 10, 20, 30];
const segment = row => row && {from: row.from, through: row.through, spendFen: row.spendFen, orders: row.orders};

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
    source.interference.every(row => validInterval(row) && validRequest(row));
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

function groupEvents(entries, metadata) {
  const current = new Map(), groups = [];
  for (const {event, change} of entries) {
    const {at, source} = change;
    const target = event.accountId + '/' + event.edition + '/' + event.targetId;
    const operator = metadata?.byId.get(event.id)?.operator;
    const actor = operator ? JSON.stringify([source, operator]) : event.id;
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

function comparison(group, room, points, span) {
  const {at, until} = group;
  const item = operatorComparison({at, until}, room, points, span);
  const end = points.at(-1);
  if (item.row.after || room.endedAt - until >= span || end?.through !== room.endedAt) return item;
  const start = points.find(point => point.firstAt >= until && point.through <= until + operatorToleranceMs);
  if (!start || start === end) return item;
  item.row.after = operatorSegment(start, end, end.through - start.through);
  item.until = end.through;
  return item;
}

function correctionFrom(room, runs) {
  const from = room.operatorCorrectionFrom;
  if (!room.corrected && !room.receiptCorrected && from === undefined) return Infinity;
  if (!runs || !Object.hasOwn(room, 'operatorCorrectionFrom') || !Number.isSafeInteger(from) ||
      from < room.startedAt || from > room.endedAt || runs.some(run => run.affectedAt < from)) return 0;
  return from;
}

function statusOf(item, group, comparisons, blocks, from, reliable, span) {
  if (operatorWindowThrough(item.row) >= from) return 'corrected';
  if (!reliable || group.uncertain) return 'uncertain';
  if (blocks.some(block => intersects(item, block)) ||
      comparisons.some(other => other !== item && intersects(item, other))) return 'interference';
  const {before, after} = item.row;
  if (after && after.durationMs < span) return 'partial';
  if (!before || !after) return 'missing';
  return before.spendFen || after.spendFen ? 'ready' : 'uncertain';
}

function archived(room, at) {
  return validOperatorRoom(room, at) && room.source === 'archive' && room.status === 'END' && room.endedAt !== null &&
    room.identified === true && room.complete === true && typeof room.binding === 'string' && !!room.binding &&
    Number.isSafeInteger(room.evidenceAt) && room.evidenceAt <= at &&
    [room.observedAt, room.ordersAt].every(value =>
      Number.isSafeInteger(value) && value >= room.endedAt && value <= room.evidenceAt);
}

export function operatorEvidenceBase({room, source, facts, at}) {
  if (!archived(room, at) || !Array.isArray(source?.events) || !source.events.length || source.events.length > 128 ||
      !Array.isArray(source.interference) || source.events.length + source.interference.length > 4096 ||
      source.ownerEvidence !== undefined && source.ownerEvidence !== 'historical' ||
      source.availableAt !== undefined && (!Number.isSafeInteger(source.availableAt) ||
        source.availableAt < room.endedAt || source.availableAt > at)) return null;
  const {entries, complete} = uniqueEvents(room, source);
  const blocks = [...source.interference];
  const runs = Array.isArray(facts) ? operatorReadings(room, facts, at, blocks) : null;
  const local = complete && runs?.length === 1 && localSeries(room, runs[0].points);
  const from = local ? room.endedAt : correctionFrom(room, runs);
  if (local) {
    blocks.push(...local.blocks);
    runs[0].points = local.points;
  }
  const last = runs?.at(-1);
  if (!local && room.receiptCorrected && from > 0 && last?.after < room.endedAt) {
    last.points.push({...room.paired, evidenceAt: room.evidenceAt});
  }
  const reliable = complete && !!runs && matureReceipt(room, at);
  return {entries, complete, blocks, runs, from, reliable, local: !!local};
}

export {comparison, horizons, segment, statusOf};

export function buildOperatorEpisodes(input) {
  const base = operatorEvidenceBase(input);
  if (!base) return [];
  const {room, source} = input;
  const {entries, complete, blocks, runs, from, reliable} = base;
  const groups = groupEvents(entries, source.sequenceMeta);
  const episodes = groups.map(({ids, at, until, changes}) => ({
    id: createHash('sha256').update(JSON.stringify([room.roomId, ids])).digest('hex'),
    at, until, stage: operatorStage(at, room.startedAt), changes, windows: [], corrected: false, complete,
    ...unresolvedPause(changes, base.local), ...(source.ownerEvidence && {ownerEvidence: source.ownerEvidence}),
  }));
  const points = groups.map(group => runs?.findLast(run => run.after < group.at)?.points ?? []);
  const barriers = groups.map((group, i) => operatorBarriers(group, blocks, source.sequenceMeta, points[i], false));
  for (const minutes of horizons) {
    const span = minutes * minute;
    const comparisons = groups.map((group, i) => comparison(group, room, points[i], span));
    for (const [i, item] of comparisons.entries()) {
      const status = statusOf(item, groups[i], comparisons, barriers[i], from, reliable, span);
      episodes[i].corrected ||= status === 'corrected';
      episodes[i].windows.push({minutes, before: segment(item.row.before), after: segment(item.row.after),
        status: observedStatus(status, base.local)});
    }
  }
  return episodes.map(episode => ({...episode, ...episodeQuality(episode.windows)}));
}
