import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {createContributionAccess} from './knowledge-access.mjs';
import {hasFields, isAccountId} from './server-config.mjs';
import {createAgentStore} from './agent-store.mjs';
import {eventSchema, normalizeEvent} from './agent-event.mjs';
import {agentBaseline, agentOutcome} from './agent-outcome.mjs';
import {adRooms} from './ad-knowledge.mjs';
import {agentInsights} from './agent-insights.mjs';

const reject = status => Object.assign(new Error('团队经验请求未通过核验'), {status});
const minute = 60_000;
const matches = (room, event) => Array.isArray(room?.accountIds) && isDeepStrictEqual(room.accountIds.toSorted(), event.accountIds) &&
  (event.baseline?.source !== 'ad' || event.baseline.startedAt === room.startedAt &&
    (event.baseline.anchorId === undefined || event.baseline.anchorId === room.anchorId));
const adExcluded = status => ({source: 'ad', scope: 'window', status, from: null, through: null,
  spendFen: null, count: null, costFen: null});
const publicBaseline = ({anchorId, ...baseline}) => baseline;
const publicRow = row => ({...Object.fromEntries(Object.keys(eventSchema.properties)
  .filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])),
  deviceId: row.deviceId, receivedAt: row.receivedAt, outcome: row.outcome,
  ...(row.baseline?.source === 'ad' && {baseline: publicBaseline(row.baseline)})});
const pageSize = 40;

function revised(room, row) {
  if (room.corrected || room.reportRegressed) return true;
  const b = row.baseline, a = room.orderAnalysis;
  if (b?.source !== 'ad') return false;
  const o = row.outcome;
  return b.from !== room.startedAt || a?.source !== 'ad' || a.scope !== 'room' ||
    a.through < (o?.through ?? b.through) || a.spendFen - b.spendFen < (o?.spendFen ?? 0) ||
    a.count - b.count < (o?.count ?? 0);
}

export function createAgentCenter({db, now, team, access}) {
  const contribution = createContributionAccess({db, now, team});
  const store = createAgentStore({db, now});

  const visibleRooms = (full, ids, at) => adRooms(db, full, ids, at, {requireAnchor: true});

  function record(full) {
    if (full?.company !== 'orgalpha' || full.demo || full.health?.ordersEnabled !== false) return;
    const rows = store.pending(1000);
    if (!rows.length) return;
    const at = now();
    const rooms = visibleRooms(full, full.accounts.map(row => row.accountId), at);
    transaction(db, () => {
      for (const row of rows) {
        const room = rooms.get(row.roomId);
        const valid = matches(room, row) && room.binding === row.binding;
        const outcome = agentOutcome(row, valid ? room : null, at);
        if (outcome) store.settle(row.seq, outcome);
      }
    });
  }

  function submit(full, writer, grant, request) {
    if (!hasFields(request, ['action', 'event'], [])) throw reject(400);
    const event = normalizeEvent(request.event);
    if (!event.accountIds.every(id => writer.accountIds.includes(id))) throw reject(403);
    const previous = store.find(grant.principal, event.id);
    const at = now();
    if (event.at > at + 5 * minute) throw reject(400);
    const room = visibleRooms(full, writer.accountIds, at).get(event.roomId);
    if (!matches(room, event) || previous && (!matches(room, previous) || previous.binding !== room.binding)) throw reject(403);
    if (event.at < room.startedAt) throw reject(400);
    if (event.targetOrders !== undefined || event.expectedOrders !== undefined ||
        event.targetCostFen !== undefined && event.targetCostFen !== room.orderAnalysis.targetCostFen ||
        event.source === 'desktop' && /实单|目标单量/u.test(event.reason)) throw reject(409);
    if (event.referenceId) {
      const prior = store.find(grant.principal, event.referenceId);
      if (!prior || prior.binding !== room.binding || prior.roomId !== room.roomId || !matches(room, prior)) throw reject(409);
    }
    const baseline = event.kind === 'decision' && room.status === 'LIVING' && Math.abs(at - event.at) <= minute
      ? agentBaseline(room, event, at) : null;
    const {duplicate, row} = store.put({principal: grant.principal, deviceId: grant.id, event, binding: room.binding,
      baseline: baseline && {...baseline, startedAt: room.startedAt, anchorId: room.anchorId}});
    if (!duplicate && event.kind === 'decision' && !baseline) store.settle(row.seq, adExcluded('unknown'));
    return {accepted: true, duplicate, id: row.id, receivedAt: row.receivedAt};
  }

  function view(full, writer, reader, grant, request) {
    const {roomId, kind, before} = request;
    if (!hasFields(request, ['action'], ['roomId', 'kind', 'before']) ||
        roomId !== undefined && !isAccountId(roomId) ||
        kind !== undefined && !['decision', 'review', 'experience'].includes(kind) ||
        before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) throw reject(400);
    const {admin, accountIds} = reader;
    const canContribute = writer.accountIds.length > 0, canRead = accountIds.length > 0;
    const base = {admin, canRead, canContribute, contributionIds: writer.accountIds, source: 'ad', scope: 'room'};
    const asOf = now();
    const empty = {...base, rows: [], cards: [], models: [], asOf, sampleSize: 0, truncated: false, nextBefore: null};
    if (!canContribute && !canRead) return empty;
    const visible = [...new Set([...accountIds, ...writer.accountIds])];
    const rooms = visibleRooms(full, visible, asOf);
    const selected = rooms.get(roomId);
    if (roomId !== undefined && !selected) return empty;
    const verified = row => {
      const room = rooms.get(row.roomId);
      if (!matches(room, row) || room.binding !== row.binding) return [];
      if (revised(room, row)) return [{...row, outcome: adExcluded('corrected')}];
      return [{...row, anchorId: room.anchorId, endedAt: room.endedAt}];
    };
    const raw = store.list({accountIds: writer.accountIds, principal: admin ? undefined : grant.principal,
      roomId, kind, before, limit: pageSize + 1});
    const rows = raw.slice(0, pageSize).flatMap(verified).map(publicRow);
    const candidates = store.list({accountIds, limit: 1000, kind: 'decision'});
    const sample = candidates.flatMap(verified).filter(row => row.endedAt && rooms.get(row.roomId).mature &&
      (!selected || selected.binding === row.binding && selected.anchorId === row.anchorId));
    const {cards, models} = agentInsights(sample, asOf, 'ad');
    return {...base, rows, cards: cards.slice(0, 100), models: models.slice(0, 100), asOf,
      sampleSize: sample.length, truncated: candidates.length === 1000 || cards.length > 100 || models.length > 100 || raw.length > pageSize,
      nextBefore: raw.length > pageSize ? raw[pageSize - 1].seq : null};
  }

  function dispatch({grant, scope, allowedIds, request, summary, ready}) {
    const writer = contribution.scope(grant, scope, allowedIds);
    const {action} = request;
    if (action === 'agentPermissions' || action === 'agentGrant') {
      if (!writer.admin) throw reject(403);
      return contribution.dispatch(grant, scope,
        {...request, action: action === 'agentPermissions' ? 'permissions' : 'grant'}, summary(scope));
    }
    if (!ready) throw reject(503);
    const full = summary(scope);
    if (full?.company !== 'orgalpha' || full.demo || full.health?.ordersEnabled !== false) throw reject(503);
    if (action === 'agentSubmit') return submit(full, writer, grant, request);
    if (action === 'agentResult') {
      if (!hasFields(request, ['action', 'id'], []) || typeof request.id !== 'string' ||
          !new RegExp(eventSchema.properties.id.pattern, 'u').test(request.id)) throw reject(400);
      const row = store.find(grant.principal, request.id);
      if (!row || !row.accountIds.every(id => writer.accountIds.includes(id))) throw reject(404);
      const room = visibleRooms(full, writer.accountIds, now()).get(row.roomId);
      if (!matches(room, row) || room.binding !== row.binding) throw reject(404);
      if (revised(room, row)) row.outcome = adExcluded('corrected');
      return {source: 'ad', scope: 'room', row: publicRow(row)};
    }
    if (action !== 'agentOverview') throw reject(400);
    return view(full, writer, access.scope(grant, scope, allowedIds), grant, request);
  }
  function expertSources({grant,scope,allowedIds,summary}) {
    const writer=contribution.scope(grant,scope,allowedIds);
    const full=summary(scope);
    if (!writer.admin || !full || full.demo || full.company!=='orgalpha') throw reject(403);
    const rooms=visibleRooms(full,writer.accountIds,now());
    return store.list({accountIds:writer.accountIds,principal:grant.principal,kind:'experience',limit:512})
      .flatMap(row=>{
        const room=rooms.get(row.roomId);
        return matches(room,row) && room.binding===row.binding && room.status==='END' ?
          [{...row,eligible:room.mature===true && !room.corrected && !room.reportRegressed}] : [];
      });
  }

  function decisions(room) {
    const {roomId, accountIds} = room;
    return store.list({roomId, accountIds, kind: 'decision', limit: 1000})
      .filter(row => matches(room, row));
  }
  return {record, dispatch, expertSources, decisions, describe: contribution.scope};
}
