import {isDeepStrictEqual} from 'node:util';
import {cardRelations, scoreCard, separateWindows, validGoal} from './learning-policy.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const actions = ['observe', 'hold', 'enable', 'pause', 'adjust', 'budget', 'bid', 'create'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => count(value) && value <= 8_640_000_000_000_000;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const direction = row => row.outcome.status === 'within' ? 'within' : 'over';
const windowStart = row => row.baseline?.through === undefined ? row.at : row.baseline.through;
const windowKey = row => JSON.stringify([windowStart(row), row.outcome.through]);

function decisions(rows, at) {
  const seen = new Map();
  for (const row of rows) {
    if (row?.kind !== 'decision' || typeof row.id !== 'string' || !row.id || !isAccountId(row.roomId) ||
        !timestamp(row.at) || row.at > at || !timestamp(row.receivedAt) || row.receivedAt > at) continue;
    const key = JSON.stringify([row.principal, row.id]);
    if (!seen.has(key)) seen.set(key, row);
    else if (!isDeepStrictEqual(seen.get(key), row)) seen.set(key, null);
  }
  return [...seen.values()].filter(Boolean);
}

function measured(row, at) {
  const {outcome, targetCostFen} = row;
  const start = windowStart(row);
  if (!timestamp(start) || !timestamp(outcome?.through) || outcome.through > at ||
      outcome.through <= Math.max(start, row.at, row.receivedAt) ||
      !count(outcome.spendFen) || !outcome.spendFen || !count(outcome.orders)) return false;
  if (!outcome.orders) return outcome.status === 'zero';
  if (!count(targetCostFen) || !targetCostFen) return false;
  return outcome.status === (outcome.spendFen <= targetCostFen * outcome.orders ? 'within' : 'over');
}

function comparable(row) {
  return typeof row.binding === 'string' && row.binding.trim() && isAccountList(row.accountIds) && row.accountIds.length &&
    validGoal(row) && actions.includes(row.action) && ['opening', 'steady', 'late'].includes(row.baseline?.stage) &&
    ['zero', 'within', 'over'].includes(row.baseline.band);
}

function roomWindows(rows) {
  const windows = [];
  for (const [id, batch] of Map.groupBy(rows, windowKey)) {
    const {outcome} = batch[0], through = windowStart(batch[0]);
    if (batch.some(row => row.outcome.spendFen !== outcome.spendFen || row.outcome.orders !== outcome.orders)) continue;
    windows.push({id, at: through, through, durationMs: outcome.through - through, outcome});
  }
  return separateWindows(windows);
}

function candidates(rows, firstSeen, at) {
  const {binding, accountIds, action, baseline: {stage, band}, targetCostFen, targetOrders} = rows[0];
  // 动作只限定决策记录的可比范围。没有执行凭据和变更参数，只评估整场观察。
  const condition = {binding: JSON.stringify([binding, accountIds.toSorted(), action]), action: 'observe', edition: 'room',
    accountId: null, product: '', promotion: false, stage, band, targetCostFen, targetOrders};
  const sources = new Map(), samples = [];
  for (const [roomId, room] of Map.groupBy(rows, row => row.roomId)) {
    const windows = roomWindows(room);
    if (!windows.length) continue;
    const startedAt = firstSeen.get(roomId), endedAt = windows.at(-1).outcome.through;
    for (const {id, through, outcome} of windows) {
      samples.push({...condition, id, roomId, startedAt, endedAt, availableAt: endedAt, at: through,
        mature: true, confounded: false, spendFen: outcome.spendFen, orders: outcome.orders});
    }
    const stance = direction(room[0]);
    if (room.some(row => direction(row) !== stance)) continue;
    const prior = sources.get(stance);
    if (!prior || endedAt < prior.updatedAt || endedAt === prior.updatedAt && roomId < prior.sourceRoomId) {
      sources.set(stance, {condition, stance, id: roomId + JSON.stringify(condition), sourceRoomId: roomId,
        version: 1, createdAt: endedAt, updatedAt: endedAt, origin: 'auto', mode: 'auto'});
    }
  }
  const result = [];
  for (const card of sources.values()) {
    const {eligible, support, against, status} = scoreCard({card, samples, at});
    if (eligible) result.push({...card, accountIds: accountIds.toSorted(), action, support, against, status});
  }
  return result;
}

function summary({sourceRoomId, accountIds, action, condition, support, against, stance, status}) {
  const {stage, band, targetCostFen, targetOrders} = condition;
  const prediction = stance === 'within' ? '预计整场后续观察期的实单成本不超过目标' :
    '整场后续观察期存在实单成本超标或有消耗却零单的风险';
  const text = `相同条件下，${prediction}。后续独立场次中有 ${support} 场支持，${against} 场反例。仅反映历史关联。`;
  return {sourceRoomId, accountIds, action, stage, band, targetCostFen, targetOrders, support, against, stance, status, text};
}

function validatedCards(rows, firstSeen, at) {
  const groups = Map.groupBy(rows, row => JSON.stringify([row.binding, row.accountIds.toSorted(), row.action,
    row.baseline.stage, row.baseline.band, row.targetCostFen, row.targetOrders]));
  const cards = [];
  for (const group of groups.values()) {
    if (group.length >= 4) cards.push(...candidates(group, firstSeen, at));
  }
  const relations = cardRelations(cards);
  return cards.filter(card => !relations.get(card.id).conflicts.length)
    .sort((a, b) => a.createdAt - b.createdAt || compare(a.id, b.id)).map(summary);
}

export function agentInsights(rows, at, source = 'crm') {
  if (!Array.isArray(rows) || !timestamp(at)) return {cards: [], models: []};
  if (source === 'ad') return adInsights(decisions(rows, at));
  const groups = new Map(), samples = [], firstSeen = new Map();
  for (const row of decisions(rows, at)) {
    if (row.baseline?.source === 'ad' || row.outcome?.source === 'ad') continue;
    const start = [row.baseline?.startedAt, row.baseline?.through, row.at].find(timestamp);
    firstSeen.set(row.roomId, Math.min(firstSeen.get(row.roomId) ?? start, start, row.at, row.receivedAt));
    const model = typeof row.model === 'string' ? row.model : '';
    if (!groups.has(model)) groups.set(model, {model, decisions: 0, evaluated: 0, within: 0, over: 0, zero: 0, rooms: new Set()});
    const group = groups.get(model);
    group.decisions++;
    group.rooms.add(row.roomId);
    if (!measured(row, at)) continue;
    group.evaluated++;
    group[row.outcome.status]++;
    if (comparable(row)) samples.push(row);
  }
  let unnamed = 0;
  const models = [...groups.values()].sort((a, b) => compare(a.model, b.model)).map(group => {
    const model = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(group.model) && !group.model.includes('://')
      ? group.model : `未标识模型 ${++unnamed}`;
    return {...group, model, rooms: group.rooms.size};
  });
  return {cards: validatedCards(samples, firstSeen, at), models};
}

function adInsights(rows) {
  const groups = new Map(), samples = [], cards = [];
  for (const row of rows) {
    const {baseline: b, outcome: o, model, roomId, endedAt} = row;
    if (b?.source !== 'ad' || b.scope !== 'room' || b.from !== b.startedAt ||
        !timestamp(endedAt) || !timestamp(b.through) || b.through > row.receivedAt ||
        !isAccountList(row.accountIds) || !row.accountIds.length || !row.binding) continue;
    const {targetCostFen, targetCount} = b;
    const key = JSON.stringify([model, targetCostFen, targetCount]);
    if (!groups.has(key)) groups.set(key, {model, source: 'ad', scope: 'window', targetCostFen, targetCount,
      decisions: 0, evaluated: 0, within: 0, over: 0, zero: 0, rooms: new Set()});
    const group = groups.get(key);
    group.decisions++;
    group.rooms.add(roomId);
    if (o?.source !== 'ad' || o.scope !== 'window' || o.from !== b.through ||
        !timestamp(o.through) || o.through > endedAt || o.through <= Math.max(row.at, row.receivedAt) ||
        o.through - o.from < 600_000 || o.through - o.from > 720_000 ||
        o.targetCostFen !== targetCostFen || o.targetCount !== targetCount ||
        !count(o.spendFen) || !o.spendFen || !count(o.count) ||
        !count(targetCostFen) || !targetCostFen) continue;
    const status = !o.count ? 'zero' : BigInt(o.spendFen) <= BigInt(targetCostFen) * BigInt(o.count) ? 'within' : 'over';
    if (status !== o.status) continue;
    group.evaluated++;
    group[status]++;
    if (isAccountId(row.anchorId) && ['within','over','zero'].includes(b.band)) samples.push(row);
  }
  const comparable = row => JSON.stringify([row.anchorId, row.binding, row.accountIds.toSorted(), row.action,
    row.baseline.stage, row.baseline.band, row.baseline.targetCostFen, row.baseline.targetCount]);
  for (const batch of Map.groupBy(samples, comparable).values()) {
    const rooms = [];
    for (const records of Map.groupBy(batch, row => row.roomId).values()) {
      if (records.every(row => direction(row) === direction(records[0]))) rooms.push(records[0]);
    }
    rooms.sort((a, b) => a.endedAt - b.endedAt || compare(a.roomId, b.roomId));
    if (rooms.length < 4) continue;
    const [first, ...later] = rooms;
    const stance = direction(first), independent = later.filter(row => row.baseline.startedAt > first.endedAt);
    const support = independent.filter(row => direction(row) === stance).length, against = independent.length - support;
    if (support < 3 || support / independent.length < 0.6 || independent.slice(-2).every(row => direction(row) !== stance)) continue;
    const {stage, band, targetCostFen, targetCount} = first.baseline;
    const result = stance === 'within' ? '付费成本在目标内' : '付费成本超标或有消耗但未见新增付费';
    cards.push({source: 'ad', scope: 'window', sourceRoomId: first.roomId, accountIds: first.accountIds,
      action: first.action, stage, band, targetCostFen, targetCount, support, against, stance, status: 'active',
      text: `决策后约 10 分钟内，广告归因${result}。后续独立场次中有 ${support} 场支持，${against} 场反例。仅反映历史关联。`});
  }
  const models = [...groups.values()].map(group => ({...group, rooms: group.rooms.size}));
  return {cards, models};
}
