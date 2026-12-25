import {createExpertCatalog} from './expert-catalog.mjs';
import {sharedCardProof} from './experience-reader.mjs';
import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {createOperatorCatalog} from './operator-catalog.mjs';
import {createExperienceLibrary} from './experience-library.mjs';
import {validOperatorReasonRequest, validOperatorRequest} from './operator-reader.mjs';
import {createKnowledgeAccess} from './knowledge-access.mjs';
import {adRooms, adSessions} from './ad-knowledge.mjs';
import {createAgentCenter} from './agent-center.mjs';
import {createKnowledgeActivity} from './knowledge-activity.mjs';
import {createKnowledgeMirror} from './knowledge-mirror.mjs';
import {createKnowledgeRooms} from './knowledge-rooms.mjs';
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
const metric = {source: 'ad', scope: 'room'};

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

  function verified(owner, room, item) {
    if (!room?.mature || !learningKey) return false;
    const proof = sharedCardProof(learningKey(owner, room), room, item);
    return proof && sum(proof) === item.proof;
  }

  function publish({principal}, request, rooms) {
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
      if (sum(rows) !== digest || rows.some(item => !verified(principal, rooms.get(item.sourceRoomId), item))) throw reject(409);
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
        if (!verified(row.owner, room, item)) continue;
        const card = {...item};
        delete card.proof;
        const {anchorName, awemeId, accountIds} = room;
        const period = card.operator ? '投手操作后约 10 分钟' : '随后约 10 分钟';
        const text = period + (card.stance === 'within' ? '本场广告归因付费成本在目标内。' : '本场广告归因付费成本超标或有消耗无归因付费。');
        const id = sum([card.sourceRoomId, card.operator === true, card.stance, conditionFields.map(key => card.condition[key])]);
        if (!results.has(id)) results.set(id, {...card, ...metric, anchorName, awemeId, accountIds, text});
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
  const operators = createOperatorCatalog({db, now, activity, roster});
  const mirror = createKnowledgeMirror({db, now});
  createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const experience = sharedExperience(db, now, team, learningKey);
  const agents = createAgentCenter({db, now, team, access});

  const expert = createExpertCatalog({db,now,team,agents,detailDirectory});
  const reviews = createExperienceLibrary({db, now, operators, agents});

  function evidence({grant, scope, allowedIds, controlAccountIds, request, summary, ready}) {
    const admin = team.admin(grant, scope);
    if (team.byId(grant.id) !== grant || grant.suspended || grant.expiresAt !== null && grant.expiresAt <= now() ||
        !team.validBindings(grant) || grant.administrator && !admin || !isFingerprint(grant.principal)) throw reject(403);
    const visible = new Set(allowedIds), controls = new Set(controlAccountIds ?? []);
    const accountIds = (admin ? grant.accountIds : grant.controlAccountIds)
      .filter(id => visible.has(id) && scope.has(id) && (admin || controls.has(id)));
    if (!accountIds.length) throw reject(403);
    const {roomIds} = request;
    if (!hasFields(request, ['action', 'roomIds'], []) || !isAccountList(roomIds) ||
        !roomIds.length || roomIds.length > 8) throw reject(400);
    const full = ready && summary(scope);
    if (!full) throw reject(503);
    const permitted = new Set(accountIds), asOf = now(), rooms = [];
    for (const {session, facts, breaks} of operators.learning(full, accountIds, asOf, new Set(roomIds))) {
      const key = learningKey?.(grant.principal, session);
      if (!isFingerprint(key) || !collectingLogs && !activity.hasArchive(session, permitted)) continue;
      const source = activity.decisions(session, permitted, asOf);
      const events = [], blocks = [...source.interference, ...breaks];
      for (const event of source.events) {
        if (event.compound || event.source === 'managed') blocks.push({at: event.at, until: event.until});
        else events.push(event);
      }
      const {complete, windows, interference} = operatorEvidence({events, interference: blocks,
        complete: source.complete, at: asOf, facts, session});
      const {roomId, startedAt, endedAt, sessionSpendFen, orderCount, orderAnalysis} = session;
      const room = {roomId, learningKey: key, accountIds: session.accountIds, startedAt, endedAt, sessionSpendFen, orderCount, orderAnalysis};
      const result = {...room, complete, windows, interference: complete ? interference : [], ...(!complete && {uncertain: true})};
      rooms.push(Buffer.byteLength(JSON.stringify(result)) <= evidenceLimit ? result :
        {...room, complete: false, windows: [], interference: [], uncertain: true});
    }
    return {asOf, rooms};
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
    const full = summary(scope);
    if (!full) throw reject(503);
    if (['operatorLessons', 'operatorReason', 'sessionReviews', 'experiencePatterns'].includes(action)) {
      if (!ready || full.company !== 'orgalpha' || full.demo || full.health.ordersEnabled !== false) throw reject(503);
      if (action === 'operatorReason') {
        if (!validOperatorReasonRequest(request)) throw reject(400);
        return operators.annotate(full, accountIds, request);
      }
      if (action !== 'operatorLessons') return reviews(full, accountIds, admin, request);
      if (!validOperatorRequest(request)) throw reject(400);
      return operators.read({full, accountIds, admin, request});
    }
    if (action === 'permissions' || action === 'grant') return access.dispatch(grant, scope, request, full);
    if (!ready) throw reject(503);
    const asOf = now();
    const allowed = adRooms(db, full, accountIds, asOf);
    if (action === 'publish') return experience.publish(grant, request, allowed);
    if (action !== 'central' || !hasFields(request, ['action'], [])) throw reject(400);
    const rooms = adSessions(allowed, roster.label);
    const history = operators.learning(full, accountIds, asOf);
    const sessions = history.map(row => row.session);
    const ids = new Map(sessions.map(row => [row.binding, row.accountIds]));
    const patterns = learningPatterns(sessions, history.flatMap(row => row.breaks.length ? [] : row.facts))
      .map(({binding, ...row}) => ({...row, ...metric, accountIds: ids.get(binding)}));
    const cards = experience.read(sessions, scope);
    return {asOf, admin, ...metric, patterns, cards, rooms};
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
    operators.record(full);
    agents.record(full);
    expert.refresh();
  }
  function experimentRooms(full, accountIds) {
    return [...adRooms(db, full, accountIds, now(), {experiment: true}).values()];
  }
  return {dispatch, describe, record, sample: operators.sample, experimentRooms};
}
