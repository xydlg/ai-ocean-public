import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {createContributionAccess} from './knowledge-access.mjs';
import {hasFields, isAccountId, maxAccounts} from './server-config.mjs';
import {createAgentStore} from './agent-store.mjs';
import {eventSchema, normalizeEvent} from './agent-event.mjs';
import {agentBaseline, agentOutcome, unconfirmedEnd} from './agent-outcome.mjs';
import {agentInsights} from './agent-insights.mjs';

const reject = status => Object.assign(new Error('团队经验请求未通过核验'), {status});
const minute = 60_000;
const matches = (room, event) => Array.isArray(room?.accountIds) && isDeepStrictEqual(room.accountIds.toSorted(), event.accountIds);
const excluded = status => ({status, through: null, spendFen: null, orders: null, costPerOrderFen: null});
const publicRow = row => ({...Object.fromEntries(Object.keys(eventSchema.properties)
  .filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])),
  deviceId: row.deviceId, receivedAt: row.receivedAt, outcome: row.outcome});
const pageSize = 40;

export function createAgentCenter({db, now, team, library, access}) {
  const contribution = createContributionAccess({db, now, team});
  const store = createAgentStore({db, now});

  function decisionRooms(full, rows) {
    const accountIds = full.accounts.map(row => row.accountId);
    const verified = library.activeRooms(full, accountIds);
    const missing = new Set(rows.map(row => row.roomId).filter(id => !verified.has(id)));
    const ended = new Map();
    if (!missing.size) return {verified, ended};
    for (const room of full.rooms) {
      if (room?.status === 'END' && missing.has(room.roomId)) ended.set(room.roomId, room);
    }
    if (!ended.size) return {verified, ended};
    const closing = rows.filter(row => ended.has(row.roomId));
    const scope = accountIds.length <= maxAccounts ? accountIds : null;
    const batches = scope ? [closing] : Map.groupBy(closing, row => row.accountIds.join(',')).values();
    for (const batch of batches) {
      const ids = new Set(batch.map(row => row.roomId));
      const {rooms} = library.evidence(full, scope ?? batch[0].accountIds, ids, session => session);
      for (const session of rooms) {
        if (session.status === 'END' && session.complete && matches(ended.get(session.roomId), session)) {
          verified.set(session.roomId, session);
        }
      }
    }
    return {verified, ended};
  }

  function record(full) {
    const rows = store.pending(1000);
    if (!rows.length) return;
    const at = now();
    const {verified, ended} = decisionRooms(full, rows);
    transaction(db, () => {
      for (const row of rows) {
        const proof = verified.get(row.roomId);
        const room = ended.get(row.roomId) ?? proof;
        let result;
        if (!row.baseline || !matches(room, row) || row.baseline.startedAt !== room.startedAt ||
            proof && proof.binding !== row.binding) result = excluded('unknown');
        else if (room.status === 'PAUSE') result = excluded('confounded');
        else if (room.reportRegressed || room.corrected || proof?.corrected) result = excluded('corrected');
        else if (!proof) result = unconfirmedEnd(row, room, at);
        else result = agentOutcome(row, room, at);
        if (result) store.settle(row.seq, result);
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
    const active = library.activeRooms(full, writer.accountIds);
    const room = active.get(event.roomId) ?? library.read(full, writer.accountIds).sessions.find(s => s.roomId === event.roomId);
    if (!matches(room, event) || previous && previous.binding !== room.binding) throw reject(403);
    if (event.at < room.startedAt) throw reject(400);
    if (event.referenceId) {
      const prior = store.find(grant.principal, event.referenceId);
      if (!prior || prior.binding !== room.binding || prior.roomId !== room.roomId) throw reject(409);
    }
    const baseline = event.kind === 'decision' && room.status === 'LIVING' && Math.abs(at - event.at) <= minute
      ? agentBaseline(room, event, at) : null;
    const {duplicate, row} = store.put({principal: grant.principal, deviceId: grant.id, event, binding: room.binding,
      baseline: baseline && {...baseline, startedAt: room.startedAt}});
    if (!duplicate && event.kind === 'decision' && !baseline) store.settle(row.seq, excluded('unknown'));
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
    const base = {admin, canRead, canContribute, contributionIds: writer.accountIds};
    if (!canContribute && !canRead) return {...base, rows: [], cards: [], models: [], truncated: false};
    const visible = [...new Set([...accountIds, ...writer.accountIds])];
    const rooms = library.activeRooms(full, visible);
    const {sessions} = library.read(full, visible);
    for (const session of sessions) if (!rooms.has(session.roomId)) rooms.set(session.roomId, session);
    const verified = row => {
      const room = rooms.get(row.roomId);
      if (!matches(room, row) || room.binding !== row.binding) return [];
      if (room.corrected || room.reportRegressed) return [{...row, outcome: excluded('corrected')}];
      return [row];
    };
    const raw = store.list({accountIds: writer.accountIds, principal: admin ? undefined : grant.principal,
      roomId, kind, before, limit: pageSize + 1});
    const rows = raw.slice(0, pageSize).flatMap(verified).map(publicRow);
    const candidates = store.list({accountIds, limit: 1000, kind: 'decision'});
    const selected = roomId && rooms.get(roomId);
    const sample = candidates.flatMap(verified).filter(row => (!roomId || selected?.binding === row.binding) &&
      rooms.get(row.roomId)?.mature);
    const {cards, models} = agentInsights(sample, now());
    return {...base, rows, cards: cards.slice(0, 100), models: models.slice(0, 100), asOf: now(),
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
    if (!full) throw reject(503);
    if (action === 'agentSubmit') return submit(full, writer, grant, request);
    if (action === 'agentResult') {
      if (!hasFields(request, ['action', 'id'], []) || typeof request.id !== 'string' ||
          !new RegExp(eventSchema.properties.id.pattern, 'u').test(request.id)) throw reject(400);
      const row = store.find(grant.principal, request.id);
      if (!row || !row.accountIds.every(id => writer.accountIds.includes(id))) throw reject(404);
      const room = library.activeRooms(full, writer.accountIds).get(row.roomId) ??
        library.read(full, writer.accountIds).sessions.find(item => item.roomId === row.roomId);
      if (!matches(room, row) || room.binding !== row.binding) throw reject(404);
      if (room.corrected || room.reportRegressed) row.outcome = excluded('corrected');
      return {row: publicRow(row)};
    }
    if (action !== 'agentOverview') throw reject(400);
    return view(full, writer, access.scope(grant, scope, allowedIds), grant, request);
  }
  function expertSources({grant,scope,allowedIds,summary}) {
    const writer=contribution.scope(grant,scope,allowedIds);
    const full=summary(scope);
    if (!writer.admin || !full || full.demo || full.company!=='orgbravo') throw reject(403);
    const rooms=new Map(library.read(full, writer.accountIds).sessions.map(s=>[s.roomId,s]));
    return store.list({accountIds:writer.accountIds,principal:grant.principal,kind:'experience',limit:512})
      .flatMap(row=>{
        const room=rooms.get(row.roomId);
        return matches(room,row) && room.binding===row.binding && room.status==='END' ?
          [{...row,eligible:room.mature===true && !room.corrected && !room.reportRegressed}] : [];
      });
  }

  function decisions(room) {
    const {accountIds, roomId, binding} = room;
    return store.list({accountIds, roomId, kind: 'decision', limit: 1000})
      .filter(row => row.binding === binding && matches(room, row));
  }
  return {record, dispatch, expertSources, describe: contribution.scope, decisions};
}
