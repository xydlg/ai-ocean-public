import {createHash} from 'node:crypto';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {buildSessionReview, reviewHypothesis} from './experience-review.mjs';
import {buildActionEvidence} from './experience-actions.mjs';
import {createExperienceCatalog} from './experience-catalog.mjs';
import {validExperienceRequest} from './experience-reader.mjs';
import {createOperatorCatalog, createReviewCache} from './operator-catalog.mjs';
import {validOperatorReasonRequest, validOperatorRequest} from './operator-reader.mjs';
import {validateSessionReviews} from './experience-validation.mjs';
import {staleMs} from './learning-policy.mjs';
import {historicalEvidence} from './learning-operator-windows.mjs';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isAccountList} from './server-config.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const states = ['observation', 'candidate', 'preliminary', 'validated', 'disputed'];
const invalid = () => Object.assign(new Error('请核对逐场复盘的筛选和分页参数'), {status: 400});
const pageSize = 256;
const checksum = ({roomId, binding, seal, createdAt, updatedAt, payload}) =>
  hash([roomId, binding, seal, createdAt, updatedAt, payload]);

function query(request) {
  const {roomId, awemeId, referenceRoomId, status, offset = 0, limit = pageSize} = request;
  if (!hasFields(request, ['action'], ['roomId', 'awemeId', 'referenceRoomId', 'status', 'offset', 'limit']) ||
      roomId !== undefined && (!isAccountId(roomId) || referenceRoomId !== undefined) ||
      referenceRoomId !== undefined && !isAccountId(referenceRoomId) ||
      awemeId !== undefined && !handle(awemeId) || status !== undefined && !states.includes(status) ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > pageSize) throw invalid();
  return {roomId, awemeId, referenceRoomId, status, offset, limit};
}

function publish(room, validation) {
  const {roomId, awemeId, anchorName, accountIds, startedAt, endedAt, sessionSpendFen, orderCount,
    mature, corrected, summary, lesson, nextCheck, stages, operatorSummary, aiSummary, limitations, costFen} = room;
  return {roomId, awemeId, anchorName, accountIds: [...accountIds], startedAt, endedAt, sessionSpendFen, orderCount, mature, corrected,
    summary, lesson, nextCheck, stages, operatorSummary, aiSummary, limitations, costFen, validation: {...validation,
      supportRoomIds: validation.supportRoomIds.slice(0, 50), againstRoomIds: validation.againstRoomIds.slice(0, 50)}};
}

function pendingReader(db, roster) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const selection = exists.get('td_selection') && db.prepare('SELECT enabled,accountIds FROM td_selection WHERE awemeId=?');
  const rechecked = exists.get('td_knowledge_rechecks') ?
    ' OR EXISTS (SELECT 1 FROM td_knowledge_rechecks x WHERE x.roomId=td_settlement.roomId AND x.seal=td_settlement.seal)' : '';
  const pending = exists.get('td_settlement') && db.prepare(`SELECT roomId,awemeId,anchorId,accountIds,startedAt,endedAt,stamp
    FROM td_settlement WHERE (status IN ('pending','checking')${rechecked}) AND startedAt>0 AND endedAt>startedAt
    AND endedAt<=? AND observedAt<=? ORDER BY endedAt DESC,roomId`);
  return (full, allowed, admin, at, filters) => {
    if (!pending) return [];
    const accounts = new Map(full.accounts.map(row => [row.accountId, new Set(row.awemes.map(item => item.awemeId))]));
    const active = new Set(full.rooms.filter(room => room && room.status !== 'END').map(room => room.roomId));
    const rows = [];
    for (const item of pending.iterate(Math.min(at, filters.latest ?? at), at)) {
      const {roomId, awemeId, startedAt, endedAt} = item;
      if (active.has(roomId) || !isAccountId(roomId) || !handle(awemeId) ||
          filters.roomId && filters.roomId !== roomId || filters.awemeId && filters.awemeId !== awemeId) continue;
      let accountIds;
      try { accountIds = JSON.parse(item.accountIds); } catch { continue; }
      if (!isAccountList(accountIds) || !accountIds.length || !accountIds.every(id => allowed.has(id) &&
          accounts.has(id) && (admin || accounts.get(id).has(awemeId)))) continue;
      accountIds.sort();
      const group = selection?.get(awemeId);
      const pendingReason = selection && (!group?.enabled || group.accountIds !== JSON.stringify(accountIds)) ? 'scope' : 'receipt';
      const identity = {...item, accountIds};
      const anchorName = item.stamp && item.stamp === roster.orderBinding(identity) ? roster.label(identity) : null;
      const binding = hash(['pending', roomId, awemeId, item.anchorId, item.stamp, accountIds, startedAt, endedAt]);
      rows.push({roomId, awemeId, anchorId: item.anchorId, anchorName, accountIds, startedAt, endedAt,
        binding, seal: hash([binding, pendingReason]),
        status: 'END', pendingReason, complete: false, identified: false, mature: false, corrected: false,
        sessionSpendFen: null, orderCount: null, ordersAt: null, observedAt: null});
    }
    return rows;
  };
}

export function createExperienceLibrary({db, now, library, roster, activity, agents}) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_reviews (
    roomId TEXT PRIMARY KEY, binding TEXT NOT NULL, seal TEXT NOT NULL,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const get = db.prepare('SELECT * FROM td_knowledge_reviews WHERE roomId=?');
  const save = db.prepare(`INSERT OR REPLACE INTO td_knowledge_reviews VALUES(?,?,?,?,?,?,?)`);
  const pending = pendingReader(db, roster);
  const cached = createReviewCache(12 * 1024 * 1024);
  const catalog = createExperienceCatalog(db, cached);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  db.exec(`CREATE INDEX IF NOT EXISTS td_review_overlap_anchor ON td_session_archive(anchorId,endedAt,startedAt,roomId) WHERE active=1;
    CREATE INDEX IF NOT EXISTS td_review_overlap_aweme ON td_session_archive(awemeId,endedAt,startedAt,roomId) WHERE active=1`);
  if (exists.get('td_knowledge_agent_events')) db.exec(`CREATE INDEX IF NOT EXISTS td_review_room_kind
    ON td_knowledge_agent_events(roomId,kind,seq)`);
  let logs, events;
  const hasActivity = roomId => !!logs?.get(roomId);
  const decisions = room => events?.get(room.roomId) ? agents.decisions(room) : [];
  const operators = createOperatorCatalog({db, library, activity, roster, hasActivity});
  let lastScan;

  function generate(room, previous, at, input, decisions, counts) {
    const {operator, actions, episodes, hasOperatorLogs} = input;
    const review = buildSessionReview({room: {...room, episodes}, previous, operator, decisions, at});
    if (counts) {
      const details = [counts.bid && `调价 ${counts.bid} 笔`, counts.budget && `预算调整 ${counts.budget} 笔`].filter(Boolean);
      const examples = counts.examples.slice(0, 8).map(({at, action, previous, next}) => {
        const time = new Date(at + 8 * 3_600_000).toISOString().slice(11, 19);
        return `${time} ${action === 'bid' ? '出价' : '预算'} ${previous / 100} → ${next / 100} 元`;
      });
      review.operatorSummary = `原户组时段内有 ${counts.logs} 条平台日志。` +
        (details.length ? `含${details.join('、')}候选。归属或效果待核，不计入验证。` : '暂无能单独评价的调控操作。') +
        (!room.complete && examples.length ? `北京时间${examples.join('，')}。` : '');
    }
    return {...review, actions, hasOperatorLogs};
  }

  function operations(room, at, cutoff, logged) {
    if (!room.complete || !logged) return {actions: [], hasOperatorLogs: false};
    const orderBinding = roster.orderBinding(room);
    const source = activity.read({...room, orderBinding}, new Set(room.accountIds), at);
    const facts = source.events.length ? library.history(room) : [];
    const episodes = source.events.length ? operators.reviewEpisodes(room, at, cutoff) : [];
    const revision = hash([room, source, facts, episodes]);
    return cached('activity/' + room.roomId, revision, () => {
      const complete = facts !== null && source.complete;
      const operator = historicalEvidence({...source, session: room, at, facts: facts ?? [], complete});
      const actions = buildActionEvidence({room: {...room, episodes}, source, facts: facts ?? [], complete, at});
      return {operator, episodes, actions, hasOperatorLogs: operator.windows.length > 0};
    });
  }

  function history(full, accountIds, admin, at, filters, includePending) {
    if (!logs && exists.get('td_activity_session')) logs = db.prepare('SELECT 1 FROM td_activity_session WHERE roomId=? LIMIT 1');
    if (!events && exists.get('td_knowledge_agent_events')) {
      events = db.prepare("SELECT 1 FROM td_knowledge_agent_events WHERE roomId=? AND kind='decision' LIMIT 1");
    }
    const {sessions, facts} = library.reviewSessions(full, accountIds, filters);
    if (includePending) {
      const known = new Set(sessions.map(row => row.roomId));
      for (const row of pending(full, new Set(accountIds), admin, at, filters)) {
        if (!known.has(row.roomId)) sessions.push(row);
      }
    }
    const readings = Map.groupBy(facts, row => row.roomId);
    function samples(room) {
      if (filters.stages === false && !readings.has(room.roomId)) {
        const stages = library.reviewStages(room);
        readings.set(room.roomId, stages.length ? stages : undefined);
      }
      return readings.get(room.roomId);
    }
    return {sessions, samples};
  }

  function timeline(full, accountIds, admin, at, filters, includePending) {
    const {sessions, samples} = history(full, accountIds, admin, at, filters, includePending);
    const order = (a, b) => a.endedAt - b.endedAt || a.roomId.localeCompare(b.roomId);
    sessions.sort(order);
    const available = row => Math.max(row.ordersAt, row.observedAt, row.recheckedAt ?? 0);
    const mature = sessions.filter(row => row.mature && row.complete).sort((a, b) => available(a) - available(b));
    const latest = new Map(), previous = new Map();
    let next = 0;
    for (const room of sessions.toSorted((a, b) => a.startedAt - b.startedAt)) {
      while (next < mature.length && available(mature[next]) < room.startedAt) {
        const candidate = mature[next++], prior = latest.get(candidate.binding);
        if (!prior || order(prior, candidate) < 0) latest.set(candidate.binding, candidate);
      }
      const prior = latest.get(room.binding);
      if (prior) previous.set(room.roomId, prior);
    }
    return {sessions, samples, previous};
  }

  function review(room, context, at, cutoff, writes) {
    const {roomId, binding, seal} = room;
    const facts = context.samples(room);
    const prior = context.previous.get(roomId);
    const saved = (writes || room.retained) && get.get(roomId);
    const intact = saved && saved.digest === checksum(saved) && saved.createdAt <= saved.updatedAt && saved.updatedAt <= at;
    const stored = intact && saved.binding === binding && saved.seal === seal && JSON.parse(saved.payload);
    let source;
    if (writes || room.retained) {
      context.notes ??= operators.notes(cutoff);
      source = hash(['td-review-v2', context.notes.room(roomId), room.corrected, prior?.seal, facts]);
      if (room.retained && room.complete && stored) {
        const previous = stored.revision ? source : hash(['3.2-kb', context.notes.latest, room.corrected, prior?.seal, facts]);
        if (stored.source === previous) return stored.review;
      }
    }
    const logged = hasActivity(roomId);
    const input = operations(room, at, cutoff, logged);
    const choices = room.complete ? decisions(room) : [];
    const counts = logged && !room.retained && (!room.complete || !input.hasOperatorLogs) ? activity.candidates(room, at) : null;
    const revision = hash([room, prior?.seal, facts, choices, input, counts]);
    if (stored?.revision === revision && (!writes || stored.source === source)) return stored.review;
    const result = cached('review/' + roomId, revision, () =>
      generate({...room, facts: facts ?? []}, prior ? [prior] : [], at, input, choices, counts));
    if (writes && (room.complete || !intact)) {
      const payload = JSON.stringify({source, revision, review: result});
      const createdAt = intact ? saved.createdAt : at;
      const digest = checksum({roomId, binding, seal, createdAt, updatedAt: at, payload});
      writes.push([roomId, binding, seal, createdAt, at, payload, digest]);
    }
    return result;
  }

  function hypothesis(room, context, at, predict) {
    if (!room.complete || !room.mature || !room.sessionSpendFen) return null;
    const prior = predict && context.previous.get(room.roomId);
    const facts = context.samples(room);
    if (!predict && (!facts || room.corrected)) return null;
    const choices = predict ? decisions(room) : undefined;
    const revision = hash([room, facts, prior?.seal, choices]);
    return cached((predict ? 'claim/' : 'stages/') + room.roomId, revision, () =>
      reviewHypothesis({room: {...room, facts}, previous: predict ? prior ? [prior] : [] : undefined, decisions: choices, at}));
  }

  function record(full, changed) {
    const at = now();
    if (!changed && lastScan <= at && at - lastScan < 30_000) return;
    const writes = [];
    const context = timeline(full, full.accounts.map(row => row.accountId), true, at, {}, true);
    const sessions = context.sessions.map(room => ({...room, ...review(room, context, at, at + 1, writes)}));
    transaction(db, () => {
      for (const values of writes) save.run(...values);
      catalog.record(sessions, at);
      operators.record(sessions, at);
    });
    lastScan = at;
  }

  function read(full, accountIds, admin, request) {
    const {roomId, awemeId, referenceRoomId, status, offset, limit} = query(request);
    const reuse = !db.isTransaction;
    return readTransaction(db, () => {
      const asOf = now();
      const reference = referenceRoomId && library.activeRooms(full, accountIds).get(referenceRoomId);
      if (referenceRoomId && !reference) return {asOf, admin, rows: [], total: 0, truncated: false};
      const cutoff = reference?.startedAt ?? asOf + 1;
      const filters = {reuse, roomId, awemeId, group: true, stages: false, ...(reference && {binding: reference.binding, awemeId: reference.awemeId,
        latest: cutoff - 1, mature: true})};
      const context = timeline(full, accountIds, admin, asOf, filters, !reference);
      let selected = context.sessions.filter(row => (!roomId || row.roomId === roomId) && (!awemeId || row.awemeId === awemeId));
      if (status) {
        const samples = context.sessions.map(room => ({...room, hypothesis: room.retained ?
          review(room, context, asOf, cutoff).hypothesis : hypothesis(room, context, asOf, true)}));
        const results = validateSessionReviews(samples, asOf, {limit: 0});
        selected = selected.filter(row => results.get(row.roomId)?.status === status);
      }
      const page = selected.reverse().slice(offset, offset + limit);
      if (!page.length) return {asOf, admin, rows: [], total: selected.length, truncated: false};
      const targets = new Set(page.map(row => row.roomId));
      const groups = new Set(page.map(row => row.binding));
      const included = new Map(page.map(room => [room.roomId, {...room, ...review(room, context, asOf, cutoff)}]));
      const stages = page.some(room => ['opening', 'steady'].includes(included.get(room.roomId).hypothesis?.from));
      const samples = context.sessions.filter(room => groups.has(room.binding)).map(room =>
        included.get(room.roomId) ?? (stages ? {...room, hypothesis: hypothesis(room, context, asOf, false)} : room));
      operators.decorate(samples, asOf, reference, targets);
      const results = validateSessionReviews(samples, asOf, {targets, limit: 50});
      const rows = page.map(row => publish(included.get(row.roomId), results.get(row.roomId)));
      return {asOf, admin, rows, total: selected.length, truncated: offset + rows.length < selected.length};
    });
  }

  function patterns(full, accountIds, admin, request) {
    if (!validExperienceRequest(request)) {
      throw Object.assign(new Error('请核对归纳经验的筛选和分页参数'), {status: 400});
    }
    const reuse = !db.isTransaction;
    return readTransaction(db, () => {
      const asOf = now();
      const reference = request.referenceRoomId ? library.activeRooms(full, accountIds).get(request.referenceRoomId) : null;
      const sessions = [];
      if (!request.referenceRoomId || reference) {
        const cutoff = reference?.startedAt ?? asOf + 1;
        const stages = !request.kind || ['openingCost', 'lateCost'].includes(request.kind);
        const context = timeline(full, accountIds, admin, asOf, {reuse, latest: cutoff - 1, stages: false}, true);
        for (const room of context.sessions) {
          if (reference && (!room.mature || Math.max(room.observedAt, room.ordersAt, room.recheckedAt ?? 0) >= cutoff)) {
            sessions.push(room);
            continue;
          }
          if (room.retained) {
            sessions.push({...room, ...review(room, context, asOf, cutoff)});
            continue;
          }
          const {actions, hasOperatorLogs} = operations(room, asOf, cutoff, hasActivity(room.roomId));
          sessions.push({...room, actions, hasOperatorLogs, hypothesis: stages && hypothesis(room, context, asOf, false)});
        }
      }
      return catalog.read({sessions, reference, asOf, request, admin});
    });
  }

  function operatorLessons(full, accountIds, admin, request) {
    if (!validOperatorRequest(request)) {
      throw Object.assign(new Error('请核对投手实战的筛选和分页参数'), {status: 400});
    }
    const reuse = !db.isTransaction;
    return readTransaction(db, () => {
      const asOf = now();
      const reference = request.referenceRoomId ? library.activeRooms(full, accountIds).get(request.referenceRoomId) : null;
      const filters = {reuse, roomId: request.roomId, awemeId: request.awemeId, stages: false,
        ...(reference && {earliest: reference.startedAt - staleMs, latest: reference.startedAt - 1, mature: true})};
      const sessions = request.referenceRoomId && !reference ? [] : history(full, accountIds, admin, asOf, filters, !reference).sessions;
      return operators.read({sessions, reference, asOf, request, admin});
    });
  }

  function operatorReason(full, accountIds, request) {
    if (!validOperatorReasonRequest(request)) {
      throw Object.assign(new Error('请核对投手案例与复盘标注'), {status: 400});
    }
    return transaction(db, () => {
      const at = now();
      const {sessions} = history(full, accountIds, true, at, {roomId: request.roomId, stages: false}, false);
      return operators.annotate(sessions.find(row => row.roomId === request.roomId), request, at);
    });
  }

  return {record, read, patterns, operatorLessons, operatorReason};
}
