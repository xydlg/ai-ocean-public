import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {scoredCards} from './learning-cards.mjs';
import {cardEvidence, cardRelation, latestSamples, matchCondition, sampleStance, scoreCardRooms, separateWindows,
  usableLearningSample, validationAt, validatesVersion, validGoal} from './learning-policy.mjs';
import {createLearningLookup, replayLearning} from './learning-replay.mjs';
import {canSourceCard} from './learning-evidence.mjs';

const pageSize = 20;
const invalid = () => clientError(400, '请核对经验版本和起始位置。');
const unavailable = () => clientError(403, '当前经验版本不可见，请刷新后核对。');

function currentCards(cards, at) {
  const versions = new Map();
  for (const row of cards) {
    if (row.updatedAt > at || row.version <= versions.get(row.id)?.version) continue;
    versions.set(row.id, row);
  }
  return [...versions.values()];
}

function windowRecord(row, support) {
  const {id, at, through, durationMs, availableAt, spendFen, orders, targetCostFen, targetOrders} = row;
  const {operator, operatorId, operatorAt, operatorSource} = row;
  return {id, at, through: through ?? null, durationMs: durationMs ?? null, availableAt, spendFen, orders,
    targetCostFen, targetOrders, support, ...(operator && {operator, operatorId, operatorAt, operatorSource})};
}

function sourceEvidence(card, samples) {
  const {condition, sourceRoomId} = card;
  const cutoff = card.validationStart ? card.updatedAt : card.createdAt;
  const visible = latestSamples(samples.filter(row => row.roomId === sourceRoomId), cutoff, condition.binding);
  const matching = [...visible.values()].filter(row => usableLearningSample(row) && sampleStance(row) &&
    canSourceCard(row) &&
    !!row.operator === !!card.operator && matchCondition(condition, row) &&
    condition.targetCostFen === row.targetCostFen && condition.targetOrders === row.targetOrders);
  if (matching.some(row => sampleStance(row) !== card.stance)) return [];
  return separateWindows(matching);
}

function displayedEvidence(rows, selectedId) {
  if (rows.length <= 4) return rows;
  const selected = rows.find(row => row.id === selectedId);
  const evidence = rows.slice(0, 4);
  if (selected && !evidence.includes(selected)) evidence[evidence.length - 1] = selected;
  if (evidence.every(row => row.support === evidence[0].support)) {
    const opposite = rows.find(row => row.support !== evidence[0].support);
    if (opposite) evidence[evidence.findLastIndex(row => row !== selected)] = opposite;
  }
  return evidence.sort((a, b) => b.at - a.at);
}

function origin(card, samples, selectedId) {
  const auto = card?.origin === 'auto' && (card.version === 1 || card.validationStart);
  const rows = auto ? sourceEvidence(card, samples) : [];
  const reason = !auto ? '本场是经验的登记来源，未用于独立验证。' : rows.length ?
    '本场提供候选经验的来源窗口，不计入独立验证。' : '保留来源场次，现有记录无法还原当时的候选窗口。';
  const evidence = displayedEvidence(rows.reverse().map(row => windowRecord(row, null)), selectedId);
  return {reason: card?.validationStart ? card.changeReason : reason, windowCount: rows.length, evidence};
}

function validation(room, selectedId) {
  const {hits, misses, support} = room;
  const votes = [...hits.map(row => windowRecord(row, true)), ...misses.map(row => windowRecord(row, false))];
  votes.sort((a, b) => b.at - a.at);
  const evidence = displayedEvidence(votes, selectedId);
  const result = support ? '计为 1 场支持' : hits.length === misses.length ? '平票，计为 1 场反例' : '计为 1 场反例';
  const reason = `按经验目标核对，支持窗口 ${hits.length} 个，反例窗口 ${misses.length} 个，${result}。`;
  return {reason, windowCount: votes.length, evidence};
}

function withdrawal(rows, previous) {
  const reason = rows.some(row => row.confounded) ? '窗口存在干扰或核算依据已改变' :
    rows.some(row => !row.mature) ? '窗口结果尚未成熟' :
      rows.some(row => row.spendFen === 0) ? '订正后窗口没有新增消耗' : '订正后缺少一致、可比的窗口';
  return {...validation(previous), reason: reason + '，已撤回本场验证。以下为撤回前的依据。'};
}

function validationCard(card) {
  return card.validationStart ? {...card, updatedAt: validationAt(card)} : card;
}

function roomChanges(card, samples, points, asOf) {
  card = validationCard(card);
  const visible = new Map(), changes = [];
  let previous = null, mature = false;
  const byTime = Map.groupBy(samples, row => row.availableAt);
  for (const at of [...byTime.keys()].sort((a, b) => a - b)) {
    if (!Number.isSafeInteger(at) || at > asOf || at <= card.updatedAt) continue;
    const batch = byTime.get(at);
    mature ||= batch.some(row => row.mature);
    if (!mature) continue;
    for (const [id, row] of latestSamples(batch, at, card.condition.binding)) visible.set(id, row);
    const [room] = cardEvidence({card, visible, at});
    if (!room && !previous) continue;
    const utility = room?.sameTarget && !card.operator && points.length ? replayLearning({points, samples: [...visible.values()],
      cards: [], at}).utilities.find(row => row.cardId === card.id && validatesVersion(card, row.version)) : null;
    const current = room ? {room, utility} : null;
    if (isDeepStrictEqual(previous, current)) continue;
    const kind = !room ? 'withdrawn' : previous ? 'revised' : changes.length ? 'restored' : 'validated';
    changes.push({kind, at, roomId: room?.id ?? previous.room.id, batch, current, previous});
    previous = current;
  }
  return changes;
}

function noContribution(session, samples) {
  if (!session.identified) return '本场主播身份未核实，仅保留场次复盘。';
  if (session.status !== 'END') return '本场尚未结束，下播且实单回传完成后再验证。';
  if (!session.complete) return '整场消耗与企业乙实单未对齐。';
  if (!session.mature) return '实单仍在回传期，暂不计入验证。';
  if (!validGoal(session)) return '本场缺少可比的目标成本或目标单量。';
  if (!samples.length) return '本场未记录可核对的后续窗口，保留整场复盘。';
  if (samples.every(row => row.confounded)) return '现有窗口均存在干扰或核算依据已改变，暂不验证。';
  if (samples.every(row => row.spendFen === 0 || row.confounded)) return '可核对的窗口没有新增消耗，暂不评价成本。';
  return '现有窗口未形成新候选，也未验证其他场次的同条件经验。';
}

function forecastsFor(points, samples, cards, restored) {
  if (!points.some(point => point.prediction === undefined)) return points;
  const lookup = createLearningLookup({samples, cards, indexed: true});
  return points.toSorted((a, b) => a.startedAt - b.startedAt).map(point => point.prediction === undefined ?
    {...point, prediction: restored?.get(point) ?? lookup(point)?.prediction ?? null} : point);
}

function contribution(item, {version, text, status, score, eligible, condition, stance, operator, lessonKind}) {
  return {...item, version, text, status, score, eligible, stance, lessonKind, targetCostFen: condition.targetCostFen,
    targetOrders: condition.targetOrders, operator: !!operator};
}

export function roomContributions({session, at, samples, cards, points, utilities, restored, selectedId}) {
  const contributions = [];
  if (!session.identified) return {contributions, contributionReason: noContribution(session, [])};
  const {binding, roomId} = session;
  const own = samples.filter(row => row.roomId === roomId && row.binding === binding && row.availableAt <= at);
  const permitted = cards.filter(card => card.condition.binding === binding && card.updatedAt <= at);
  const current = currentCards(permitted, at);
  const versions = Map.groupBy(permitted, row => row.id);
  const related = [];
  let forecasts;
  function impact(card, until) {
    forecasts ??= forecastsFor(points ?? [], samples, permitted, restored);
    const changes = validationChanges(card, until, samples, forecasts);
    const last = changes.findLast(row => row.roomId === roomId);
    if (!last) return null;
    const state = new Map();
    let simultaneous = false;
    for (const row of changes) {
      if (row.at > last.at) break;
      if (row.at < last.at) update(state, row.roomId, row.current);
      else if (row.roomId !== roomId) simultaneous = true;
    }
    const {before, after, delta} = changeScores(card, state, last);
    return {kind: last.kind, at: last.at, before: before.score, after: after.score, delta, simultaneous};
  }
  for (const card of current) {
    const rows = versions.get(card.id);
    if (card.sourceRoomId === roomId) {
      const source = card.validationStart ? card : rows.find(row => row.version === 1);
      const proof = origin(source, own, selectedId);
      if (card !== source && proof.windowCount) proof.reason += '所列为初版来源窗口，当前版本已更新。';
      related.push({id: card.id, role: 'source', ...proof});
      continue;
    }
    if (session.startedAt <= validationAt(card)) {
      rows.sort((a, b) => b.version - a.version);
      const i = rows.findIndex(row => validationAt(row) < session.startedAt);
      if (i < 1) continue;
      const replacedAt = rows[i - 1].updatedAt;
      const prior = rows[i];
      const last = roomChanges(prior, own, [], replacedAt - 1).at(-1);
      if (!last) continue;
      const change = impact(prior, replacedAt - 1);
      const scored = versionSnapshot(prior, replacedAt, replacedAt - 1, permitted, samples, forecasts, utilities);
      const proof = last.current ? validation(last.current.room) : withdrawal(last.batch, last.previous.room);
      proof.reason = '该版本已替换，以下为旧版的验证依据，不计入现行版本。' + proof.reason;
      contributions.push(contribution({id: prior.id, role: 'previous', change, ...proof}, scored));
      continue;
    }
    const last = roomChanges(card, own, [], at).at(-1);
    if (!last) continue;
    const room = last.current?.room;
    const proof = room ? validation(room, selectedId) : withdrawal(last.batch, last.previous.room);
    related.push({id: card.id, role: room ? room.support ? 'support' : 'against' : 'withdrawn', change: impact(card, at), ...proof});
  }
  if (!related.length && !contributions.length) {
    return {contributions, contributionReason: noContribution(session, [...latestSamples(own, at, binding).values()])};
  }
  if (!related.length) return {contributions, contributionReason: null};
  const ids = new Set(related.map(row => row.id));
  const direct = current.filter(row => ids.has(row.id));
  const pool = current.filter(row => ids.has(row.id) || direct.some(other => cardRelation(row, other) === 'conflicts'));
  const scored = scoredCards({cards: pool, samples, at, utilities});
  const index = new Map(scored.map(row => [row.id, row]));
  for (const item of related) contributions.push(contribution(item, index.get(item.id)));
  return {contributions, contributionReason: null};
}

function summary(card, state, at) {
  const rooms = [], utilities = [];
  for (const {room, utility} of state.values()) {
    rooms.push(room);
    if (utility) utilities.push(utility);
  }
  const {score, status, support, against, independent, reason} = scoreCardRooms({card: validationCard(card), rooms, at, utilities});
  return {score, status, support, against, independent, reason};
}

function update(state, roomId, change) {
  if (change) state.set(roomId, change);
  else state.delete(roomId);
}

function changeScores(card, state, {roomId, at, current, previous}) {
  const before = summary(card, state, at);
  update(state, roomId, current);
  const after = summary(card, state, at);
  update(state, roomId, previous);
  const delta = before.score === null || after.score === null ? null : after.score - before.score;
  return {before, after, delta};
}

function eventRecord(card, state, change, simultaneous, previousScore) {
  const {kind, at, roomId, current, previous, batch} = change;
  const {before, after, delta} = changeScores(card, state, change);
  const proof = current ? validation(current.room) : withdrawal(batch, previous.room);
  if (simultaneous) proof.reason += '多场证据同时入库，这里仅比较纳入本场前后的评分。';
  const aged = Number.isFinite(previousScore) && Number.isFinite(before.score) && previousScore !== before.score;
  return {kind, at, roomId, before, after, delta, ...aged && {previousScore}, ...proof};
}

function validationChanges(card, asOf, samples, points) {
  const byRoom = rows => Map.groupBy(rows.filter(row => row.binding === card.condition.binding &&
    row.startedAt > validationAt(card) && row.roomId !== card.sourceRoomId), row => row.roomId);
  const windows = byRoom(samples);
  const forecasts = byRoom(points.filter(row => row.prediction?.cards?.some(item =>
    item.id === card.id && validatesVersion(card, item.version))));
  const changes = [];
  for (const [roomId, rows] of windows) {
    changes.push(...roomChanges(card, rows, forecasts.get(roomId) ?? [], asOf));
  }
  return changes.sort((a, b) => a.at - b.at || a.roomId.localeCompare(b.roomId));
}

function timeline(card, asOf, offset, samples, points) {
  const state = new Map(), events = [];
  const changes = validationChanges(card, asOf, samples, points).filter(row => {
    if (row.at > card.updatedAt) return true;
    update(state, row.roomId, row.current);
    return false;
  });
  const total = changes.length + 1, end = total - offset, start = Math.max(0, end - pageSize);
  if (start === 0 && end > 0) {
    const initial = card.version === 1 || card.validationStart ? origin(card, samples) :
      {reason: card.changeReason, windowCount: 0, evidence: []};
    events.push({kind: card.version === 1 ? 'source' : 'version', at: card.updatedAt,
      roomId: card.sourceRoomId, before: null, after: summary(card, state, card.updatedAt), delta: null, ...initial});
  }
  let i = 1, previousAt = card.updatedAt;
  for (const batch of Map.groupBy(changes, row => row.at).values()) {
    if (i >= end) break;
    const previousScore = i + batch.length > start && state.size ? summary(card, state, previousAt).score : null;
    for (const change of batch) {
      if (i >= start && i < end) events.push(eventRecord(card, state, change, batch.length > 1, previousScore));
      i++;
    }
    for (const change of batch) update(state, change.roomId, change.current);
    previousAt = batch[0].at;
  }
  return {version: card.version, asOf, reconstructed: true, total, offset,
    nextOffset: start > 0 ? offset + pageSize : null, events: events.reverse()};
}

function versionSnapshot(card, replacedAt, asOf, cards, samples, points, utilities) {
  const peers = card.mode === 'auto' ? currentCards(cards, asOf).filter(row =>
    row.id !== card.id && row.mode === 'auto' && cardRelation(card, row)) : [];
  const pool = [card, ...peers];
  const start = pool.reduce((time, row) => Math.min(time, validationAt(row)), validationAt(card));
  const windows = samples.filter(row => row.startedAt > start && row.availableAt <= asOf);
  const deltas = replacedAt === null ? utilities : replayLearning({samples: windows, cards: [], at: asOf,
    points: points.filter(row => row.startedAt > start && row.at <= asOf)}).utilities;
  const [scored] = scoredCards({cards: pool, samples: windows, at: asOf, utilities: deltas});
  return {...scored, replacedAt, eligible: replacedAt === null && scored.eligible};
}

export function cardLifecycle({cards, points, samples, utilities, restored, id, version, offset = 0, at}) {
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1) ||
      !Number.isSafeInteger(offset) || offset < 0) throw invalid();
  const rows = cards.filter(row => row.id === id && row.updatedAt <= at).sort((a, b) => b.version - a.version);
  const selected = version ?? rows[0]?.version;
  if (!rows.some(row => row.version === selected)) throw unavailable();
  const forecasts = forecastsFor(points, samples, cards, restored);
  let lifecycle;
  const versions = rows.map((card, i) => {
    const replacedAt = i ? rows[i - 1].updatedAt : null;
    const asOf = replacedAt === null ? at : Math.max(card.updatedAt, replacedAt - 1);
    if (card.version === selected) lifecycle = timeline(card, asOf, offset, samples, forecasts);
    return versionSnapshot(card, replacedAt, asOf, cards, samples, forecasts, utilities);
  });
  return {versions, lifecycle};
}
