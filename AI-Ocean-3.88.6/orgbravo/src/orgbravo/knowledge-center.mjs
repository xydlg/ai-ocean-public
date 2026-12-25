import {createExpertCatalog} from './expert-catalog.mjs';
import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {createKnowledgeAccess} from './knowledge-access.mjs';
import {createAgentCenter} from './agent-center.mjs';
import {createKnowledgeActivity} from './knowledge-activity.mjs';
import {createKnowledgeMirror} from './knowledge-mirror.mjs';
import {createKnowledgeRooms} from './knowledge-rooms.mjs';
import {createExperienceLibrary} from './experience-library.mjs';
import {operatorEvidence} from './learning-operator-windows.mjs';
import {learningPatterns} from './learning-patterns.mjs';
import {amountAction, changeFields, validChange} from './learning-policy.mjs';
import {isAmountFen} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, isFingerprint} from './server-config.mjs';

const reject = status => Object.assign(new Error('知识库请求未通过核验'), {status});
const sum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0;
// 本机单条学习记录上限 512 KiB，需预留补齐窗口和落库字段的空间。
const evidenceLimit = 448 * 1024;
const cardFields = ['sourceRoomId', 'proof', 'updatedAt', 'stance', 'score', 'status', 'support', 'against', 'condition'];
const conditions = ['action', 'stage', 'band', 'product', 'promotion', 'targetCostFen', 'targetOrders', 'edition'];
const optionalConditions = [...changeFields, 'weekGroup', 'openingPeriod'];
const conditionFields = [...conditions, ...optionalConditions];
const asRoom = ({roomId, anchorName, awemeId, startedAt, endedAt, accountIds, sessionSpendFen, orderCount, mature}) =>
  ({roomId, anchorName, awemeId, startedAt, endedAt, accountIds, sessionSpendFen, orderCount, mature});

function validShare(card, at) {
  if (!hasFields(card, cardFields, ['operator']) || !isAccountId(card.sourceRoomId) || !isFingerprint(card.proof) ||
      !count(card.updatedAt) || !card.updatedAt || card.updatedAt > at + 300_000 ||
      !['within', 'over'].includes(card.stance) || !['active', 'trusted'].includes(card.status) ||
      !count(card.score) || card.score > 100 || !count(card.support) || card.support < 3 || !count(card.against) ||
      !hasFields(card.condition, conditions, optionalConditions)) return false;
  const {action, stage, band, product, promotion, targetCostFen, targetOrders, edition,
    weekGroup, openingPeriod} = card.condition;
  if (Object.hasOwn(card, 'operator') && (card.operator !== true || band === 'unknown' ||
      !['enable', 'pause', 'adjust', 'budget', 'bid'].includes(action) ||
      !['standard', 'marketing', 'task'].includes(edition) ||
      amountAction(action) && (!isAmountFen(card.condition.previousFen) || !isAmountFen(card.condition.nextFen)))) return false;
  return ['observe', 'hold', 'enable', 'pause', 'adjust', 'budget', 'bid', 'create'].includes(action) &&
    ['standard', 'marketing', 'task', 'mixed', 'room'].includes(edition) &&
    validChange(card.condition) && ['opening', 'steady', 'late'].includes(stage) &&
    ['within', 'over', 'zero', 'unknown'].includes(band) &&
    (weekGroup === undefined || ['weekday', 'weekend'].includes(weekGroup)) &&
    (openingPeriod === undefined || ['night', 'morning', 'afternoon', 'evening'].includes(openingPeriod)) &&
    typeof product === 'string' && product.length <= 40 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(product) &&
    typeof promotion === 'boolean' && count(targetCostFen) && count(targetOrders) && targetCostFen > 0 && targetOrders > 0 &&
    Number.isSafeInteger(targetCostFen * targetOrders);
}

function sharedExperience(db, now, team, learningKey) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_cards (
    owner TEXT NOT NULL, part INTEGER NOT NULL, version INTEGER NOT NULL,
    digest TEXT NOT NULL, at INTEGER NOT NULL, cards TEXT NOT NULL,
    PRIMARY KEY(owner,part)
  ) STRICT, WITHOUT ROWID`);
  const get = db.prepare('SELECT * FROM td_knowledge_cards WHERE owner=? AND part=?');
  const remove = db.prepare('DELETE FROM td_knowledge_cards WHERE owner=? AND part>=?');
  const save = db.prepare('INSERT OR REPLACE INTO td_knowledge_cards VALUES(?,?,?,?,?,?)');
  const published = db.prepare('SELECT * FROM td_knowledge_cards WHERE part=0 ORDER BY at DESC');

  function publish({principal}, request) {
    const {part, version, digest, cards, last} = request;
    const at = now();
    if (!hasFields(request, ['action', 'part', 'version', 'digest', 'cards', 'last'], []) ||
        !count(part) || part < 1 || part > 32 || !count(version) || !isFingerprint(digest) || typeof last !== 'boolean' ||
        !Array.isArray(cards) || cards.length > 32 || !cards.every(row => validShare(row, at))) throw reject(400);
    return transaction(db, () => {
      const current = get.get(principal, 0);
      if (current?.version > version) throw reject(409);
      if (current?.version === version && current.digest === digest && current.at <= at &&
          at - current.at < 3_600_000) return {complete: true};
      if (part === 1) remove.run(principal, 1);
      if (part > 1 && get.get(principal, part - 1)?.digest !== digest) throw reject(409);
      save.run(principal, part, version, digest, at, JSON.stringify(cards));
      if (!last) return {complete: false};
      const rows = [];
      for (let i = 1; i <= part; i++) {
        const page = get.get(principal, i);
        if (page?.digest !== digest || page.version !== version) throw reject(409);
        rows.push(...JSON.parse(page.cards));
      }
      if (sum(rows) !== digest) throw reject(409);
      save.run(principal, 0, version, digest, at, JSON.stringify(rows));
      remove.run(principal, 1);
      return {complete: true};
    });
  }

  function read(sessions, scope) {
    const rooms = new Map(sessions.filter(room => room.mature).map(room => [room.roomId, room]));
    const results = new Map(), at = now();
    for (const row of published.iterate()) {
      const owner = team.byPrincipal(row.owner);
      if (!owner || !team.admin(owner, scope) || row.at > at || at - row.at > 86_400_000) continue;
      for (const item of JSON.parse(row.cards)) {
        const room = rooms.get(item.sourceRoomId);
        if (!room || !validShare(item, at)) continue;
        const key = learningKey(row.owner, room);
        if (!key || item.proof !== sum([key, room.roomId, room.accountIds.toSorted(), room.startedAt, room.endedAt,
          room.sessionSpendFen, room.orderCount])) continue;
        const card = {...item};
        delete card.proof;
        const {anchorName, awemeId, accountIds} = room;
        const period = card.operator ? '投手操作后约 10 分钟' : '随后约 10 分钟';
        const text = period + (card.stance === 'within' ? '整场实单成本在目标内。' : '整场实单成本超标或有消耗无实单。');
        const id = sum([card.sourceRoomId, card.operator === true, card.stance, conditionFields.map(key => card.condition[key])]);
        if (!results.has(id)) results.set(id, {...card, anchorName, awemeId, accountIds, text});
        if (results.size >= 1024) return [...results.values()];
      }
    }
    return [...results.values()];
  }

  return {publish, read};
}

export function createKnowledgeCenter({db, now, team, roster, learningKey, collectingLogs, detailDirectory}) {
  const access = createKnowledgeAccess({db, now, team});
  const activity = createKnowledgeActivity({db});
  const mirror = createKnowledgeMirror({db, now});
  const library = createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const experience = sharedExperience(db, now, team, learningKey);
  const agents = createAgentCenter({db, now, team, library, access});
  const expert = createExpertCatalog({db,now,team,agents,orderBinding:roster.orderBinding,detailDirectory});
  const reviews = createExperienceLibrary({db, now, library, roster, activity, agents});

  function evidence({grant, scope, allowedIds, controlAccountIds, request, summary, ready}) {
    const admin = team.admin(grant, scope);
    if (team.byId(grant.id) !== grant || grant.suspended || grant.expiresAt !== null && grant.expiresAt <= now() ||
        !team.validBindings(grant) || grant.administrator && !admin || !isFingerprint(grant.principal)) throw reject(403);
    const visible = new Set(allowedIds), controls = new Set(controlAccountIds);
    const accountIds = (admin ? grant.accountIds : grant.controlAccountIds)
      .filter(id => visible.has(id) && scope.has(id) && (admin || controls.has(id)));
    if (!accountIds.length) throw reject(403);
    const {roomIds} = request;
    if (!hasFields(request, ['action', 'roomIds'], []) || !isAccountList(roomIds) ||
        !roomIds.length || roomIds.length > 8) throw reject(400);
    const full = ready && summary(scope);
    if (!full) throw reject(503);
    const permitted = new Set(accountIds);
    return library.evidence(full, accountIds, roomIds, (session, readings, at) => {
      const key = learningKey(grant.principal, session), orderBinding = roster.orderBinding(session);
      if (!isFingerprint(key) || !isFingerprint(orderBinding)) return;
      const identity = {...session, orderBinding};
      if (!collectingLogs && !activity.hasArchive(identity, permitted)) return;
      const source = activity.read(identity, permitted, at);
      const facts = source.complete || source.events.length ? readings() : [];
      const {complete, windows, interference} = operatorEvidence({...source, at, facts: facts ?? [],
        session: facts ? session : {...session, corrected: true}});
      const {roomId, startedAt, endedAt, sessionSpendFen, orderCount} = session;
      const room = {roomId, learningKey: key, accountIds: session.accountIds, startedAt, endedAt, sessionSpendFen, orderCount};
      const result = {...room, complete, windows, interference: complete ? interference : [], ...(!complete && {uncertain: true})};
      return Buffer.byteLength(JSON.stringify(result)) <= evidenceLimit ? result :
        {...room, complete: false, windows: [], interference: [], uncertain: true};
    });
  }

  function dispatch(context) {
    const {grant, scope, allowedIds, request, summary, ready} = context;
    if (request.action === 'expertStatus' || request.action === 'expertPublish') {
      return expert.publish(context,access.scope(grant,scope,allowedIds));
    }
    if (request.action.startsWith('agent')) return agents.dispatch(context);
    if (request.action === 'operatorEvidence') return evidence(context);
    const {admin, accountIds} = access.scope(grant, scope, allowedIds);
    const {action} = request;
    if (!accountIds.length || !admin && !['central', 'sessionReviews', 'experiencePatterns', 'operatorLessons'].includes(action)) throw reject(403);
    if (action.startsWith('mirror')) return mirror(grant, request);
    if (action === 'publish') return experience.publish(grant, request);
    const full = summary(scope);
    if (!full) throw reject(503);
    if (action === 'permissions' || action === 'grant') return access.dispatch(grant, scope, request, full);
    if (action === 'operatorReason') {
      if (!admin) throw reject(403);
      if (!ready || !full.health.ordersEnabled) throw reject(503);
      return reviews.operatorReason(full, accountIds, request);
    }
    if (action === 'sessionReviews' || action === 'experiencePatterns' || action === 'operatorLessons') {
      if (!ready || !full.health.ordersEnabled) throw reject(503);
      if (action === 'operatorLessons') return reviews.operatorLessons(full, accountIds, admin, request);
      if (action === 'experiencePatterns') return reviews.patterns(full, accountIds, admin, request);
      return reviews.read(full, accountIds, admin, request);
    }
    if (action !== 'central' || !hasFields(request, ['action'], [])) throw reject(400);
    if (!ready || !full.health.ordersEnabled) throw reject(503);
    const {sessions, facts} = library.read(full, accountIds);
    const ids = new Map(sessions.map(row => [row.binding, row.accountIds]));
    const patterns = learningPatterns(sessions, facts).map(({binding, ...row}) => ({...row, accountIds: ids.get(binding)}));
    const cards = experience.read(sessions, scope);
    return {asOf: now(), admin, patterns, cards, rooms: sessions.map(asRoom)};
  }

  function describe(grant, scope, allowedIds) {
    const {admin, accountIds, revision} = access.scope(grant, scope, allowedIds);
    const writer = agents.describe(grant, scope, allowedIds);
    const role={admin, read: accountIds.length > 0, revision, knowledgeAccountIds: accountIds, agentContribution: writer.accountIds};
    try {
      const data=expert.snapshot(scope,accountIds);
      if (data) role.expert=data;
    } catch { /* A broken publication cannot disable real-time collection. */ }
    return role;
  }

  function record(full) {
    const changed = library.record(full);
    agents.record(full);
    expert.refresh();
    if (changed !== undefined) reviews.record(full, changed);
  }
  function experimentRooms(full, accountIds) {
    const {sessions} = library.reviewSessions(full, accountIds);
    const active = library.activeRooms(full, accountIds);
    return sessions.concat([...active.values()]);
  }
  return {dispatch, describe, record, sample: library.sample, experimentRooms};
}
