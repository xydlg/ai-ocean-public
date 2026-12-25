import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {analysisRedactor} from './advice.mjs';
import {validGoal} from './learning-evidence.mjs';
import {amountAction, cardEvidence, cardRelations, changeFields, conditionKey, latestSamples, scoreCard, scoreCardRooms,
  validChange, validOpening} from './learning-policy.mjs';
import {candidateSources, newCardLimit} from './learning-review.mjs';
import {hasFields} from './client-validation.mjs';

const actionFields = ['action', 'id', 'version'];
const bodyFields = ['text', 'stance', 'condition'];
const conditionFields = ['accountId', 'edition', 'action', 'stage', 'band', 'product', 'promotion', 'targetCostFen', 'targetOrders'];
const editions = {
  observe: ['room'], hold: ['standard', 'marketing', 'task', 'mixed'], create: ['standard', 'marketing'],
  adjust: ['task'], enable: ['standard', 'marketing', 'task'], pause: ['standard', 'marketing', 'task'],
  budget: ['standard', 'marketing', 'task'], bid: ['standard', 'marketing', 'task'],
};
const invalid = () => clientError(400, '请核对经验内容、预期方向、适用对象和经营条件。');
const changed = () => clientError(409, '这条经验已发生变化，请刷新后重新核对版本。');

export function learningText(value, session, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || required && !value.trim() ||
      analysisRedactor(session, [], [], [])(value) !== value.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) {
    throw clientError(400, '请核对文字长度，避免填写身份信息、网址、凭据或长编号。');
  }
  return value.trim();
}

function fields(body, session, controls) {
  const {condition, stance} = body;
  if (!hasFields(condition, conditionFields, ['weekGroup', 'openingPeriod', ...changeFields]) || !validOpening(condition) ||
      !validChange(condition) ||
      !['within', 'over'].includes(stance) ||
      !Object.hasOwn(editions, condition.action) || !editions[condition.action].includes(condition.edition) ||
      !['opening', 'steady', 'late'].includes(condition.stage) || !['zero', 'within', 'over', 'unknown'].includes(condition.band) ||
      !validGoal(condition) || typeof condition.promotion !== 'boolean') throw invalid();
  if (condition.accountId === null ? condition.action !== 'observe' :
    !session.accountIds.includes(condition.accountId) || !controls.has(condition.accountId)) throw invalid();
  const product = learningText(condition.product, session, 40);
  return {text: learningText(body.text, session, 180, true), stance, condition: {...condition, product, binding: session.binding}};
}

function create(store, session, content, origin, at) {
  const id = randomUUID();
  const row = {...content, id, version: 1, createdAt: at, updatedAt: at, origin, mode: 'auto', sourceRoomId: session.roomId,
    changeReason: content.changeReason ?? (content.operator ? '下播后从可核实的操作记录与后续整场窗口提取。' :
      origin === 'auto' ? '下播后从可核实的预测窗口提取。' : '人工登记为待验证的经验。'),
    accountIds: session.accountIds, awemeId: session.awemeId, anchorId: session.anchorId};
  return store.append('card', id, row, at);
}

function revise(store, card, change, at) {
  const next = {...card, ...change, updatedAt: at, version: card.version + 1};
  if (!change.validationStart) delete next.validationStart;
  if (!change.awaitingEvidence) delete next.awaitingEvidence;
  if (!change.sourceInvalid) delete next.sourceInvalid;
  if (!change.sourceLogRequired) delete next.sourceLogRequired;
  if (at < card.updatedAt) throw changed();
  return store.append('card', card.id, next, at);
}

function identical(a, b) {
  return a.stance === b.stance && isDeepStrictEqual(a.condition, b.condition);
}

function sameProposal(card, proposal) {
  return !!card.operator === !!proposal.operator && identical(card, proposal);
}

function automaticSource(store, card) {
  if (card.origin === 'auto') return card;
  if (card.autoSource !== undefined) return card.autoSource;
  if (card.version === 1 || card.splitFrom) return null;
  return store.list('card', {id: card.id, versions: true}).find(row => row.origin === 'auto' &&
    row.sourceRoomId === card.sourceRoomId && row.condition.binding === card.condition.binding);
}

function refreshText(store, card, proposal, at) {
  if (card.origin !== 'auto' || card.text === proposal.text) return card;
  return revise(store, card, {text: proposal.text,
    validationStart: card.validationStart ?? {at: card.updatedAt, version: card.version},
    changeReason: '已按最新来源窗口订正正文，适用条件和判断方向未变，沿用有效验证。'}, at);
}

export function recheckSavedSources({store, session, samples, invalid, coverage, at}) {
  const cards = store.list('card', {roomId: session.roomId, binding: session.binding})
    .filter(card => !card.supersededBy && card.mode !== 'archived' && (card.origin === 'auto' || card.mode === 'auto'));
  if (!cards.length) return;
  const proposals = candidateSources({session, samples});
  for (const card of cards) {
    const source = automaticSource(store, card);
    if (!source) continue;
    const index = proposals.findIndex(row => sameProposal(source, row));
    const proposal = proposals[index];
    const affected = invalid.some(row => !!row.operator === !!source.operator &&
      conditionKey(row) === conditionKey(source.condition) && row.targetCostFen === source.condition.targetCostFen &&
      row.targetOrders === source.condition.targetOrders);
    if (card.mode === 'paused') {
      if (!proposal || !affected && index < newCardLimit || card.awaitingEvidence || session.manualMark ||
          coverage === 'incomplete' || (card.operator || card.sourceLogRequired) && coverage !== 'complete' ||
          !card.sourceInvalid && card.changeReason !== insufficientSource) continue;
      const previous = store.list('card', {id: card.id, versions: true, limit: 2})[1];
      if (previous?.origin !== 'auto' || previous.mode !== 'auto' || !sameProposal(previous, proposal)) continue;
      revise(store, card, {mode: 'auto', text: proposal.text,
        validationStart: previous.validationStart ?? {at: previous.updatedAt, version: previous.version},
        changeReason: '已复核完整来源，保留同一判断的有效验证。'}, at);
    } else if (proposal) refreshText(store, card, proposal, at);
    else if (affected) revise(store, card, {mode: 'paused', sourceInvalid: true,
      ...(coverage === 'complete' && {sourceLogRequired: true}),
      changeReason: '来源窗口判断前累计消耗为零，无法确认当时成本达标，已暂停引用。'}, at);
  }
}

export function recheckInterruptedSources({store, session, samples, remaining, at}) {
  const before = candidateSources({session, samples});
  if (!before.length) return;
  const after = candidateSources({session, samples: remaining});
  for (const card of store.list('card', {roomId: session.roomId, binding: session.binding})) {
    if (card.mode !== 'auto' || card.operator) continue;
    const source = automaticSource(store, card);
    if (!source || !before.some(row => sameProposal(source, row))) continue;
    const current = after.find(row => sameProposal(source, row));
    if (!current) {
      revise(store, card, {mode: 'paused', sourceInvalid: true,
        changeReason: '来源窗口存在直播暂停或操作归因不清，等待其他场次提供同条件的有效窗口。'}, at);
    } else refreshText(store, card, current, at);
  }
}

const insufficientSource = '来源场次发生订正或干扰，原证据已不足，等待重新验证。';

function sourcePause(card, session, coverage) {
  const mode = 'paused';
  if (coverage === 'incomplete' && !session.corrected && !session.manualMark) {
    return {mode, awaitingEvidence: true, changeReason: '来源场次的操作记录暂不完整，补齐后自动核对。'};
  }
  if (card.origin === 'manual') return {mode, sourceInvalid: true, changeReason: insufficientSource};
  const sameContext = ['product', 'promotion', 'targetCostFen', 'targetOrders'].every(key => session[key] === card.condition[key]);
  if (sameContext && !session.manualMark) {
    if (coverage === 'complete') return {mode, sourceInvalid: true, sourceLogRequired: true,
      changeReason: '来源证据已失效，等待其他场次的完整操作记录和有效窗口。'};
    if (session.corrected) return {mode, sourceInvalid: true, changeReason: '来源证据已失效，等待其他场次提供同条件的有效窗口。'};
  }
  return {mode, changeReason: insufficientSource};
}

function canReplace(card, session, coverage) {
  return card.origin === 'auto' && card.mode === 'paused' && card.sourceInvalid === true && !card.awaitingEvidence &&
    card.sourceRoomId !== session.roomId && session.startedAt > card.updatedAt && coverage !== 'incomplete' &&
    (!card.sourceLogRequired || coverage === 'complete');
}

export function deriveCards({store, session, samples, at, includeOperators, coverage, validationSamples}) {
  if (!session.identified || session.status !== 'END') return;
  const proposals = session.manualMark ? [] :
    candidateSources({session, samples: includeOperators === false ? samples.filter(row => !row.operator) : samples});
  const existing = store.list('card', {binding: session.binding})
    .filter(card => !card.supersededBy || card.sourceRoomId === session.roomId);
  const linked = new Set();
  for (const [index, card] of existing.entries()) {
    if (card.sourceRoomId !== session.roomId || card.operator && includeOperators === false) continue;
    const source = automaticSource(store, card);
    if (!source) continue;
    const proposal = proposals.find(item => sameProposal(source, item));
    if (proposal) linked.add(proposal);
    const pending = card.mode === 'paused' && card.awaitingEvidence;
    if (card.mode !== 'auto' && !pending) continue;
    if (proposal) {
      if (!pending) existing[index] = refreshText(store, card, proposal, at);
      else if (coverage === 'complete') existing[index] = revise(store, card,
        {mode: 'auto', text: card.origin === 'auto' ? proposal.text : card.text,
          changeReason: '来源操作记录已补齐，按新版本重新验证。'}, at);
      continue;
    }
    if (pending && coverage !== 'complete' && !session.corrected && !session.manualMark) continue;
    existing[index] = revise(store, card, sourcePause(card, session, coverage), at);
  }
  let validation;
  function validatingOpposite(card, proposal) {
    if (!proposal.operator || !card.operator || card.mode !== 'auto' ||
        card.stance === proposal.stance || !isDeepStrictEqual(card.condition, proposal.condition)) return false;
    if (!validationSamples) return true;
    validation ??= validationSamples();
    const {status} = scoreCard({card, samples: validation, at});
    return !['paused', 'archived'].includes(status);
  }
  for (const proposal of proposals.slice(0, newCardLimit)) {
    if (linked.has(proposal)) continue;
    const matches = existing.filter(card => sameProposal(card, proposal));
    if (!matches.every(card => canReplace(card, session, coverage)) ||
        existing.some(card => validatingOpposite(card, proposal))) continue;
    const next = create(store, session, proposal, 'auto', at);
    for (const card of matches) revise(store, card, {mode: 'archived', supersededBy: next.id,
      changeReason: '其他场次已重新提炼同一判断，原经验停止验证。'}, at);
    existing.push(next);
  }
}

export function changeCard({store, body, sessionFor, writeSession, controls, cardAccess, at, history}) {
  const {action, id, version} = body;
  const editing = ['edit', 'create', 'split'].includes(action);
  const required = action === 'create' ? ['action', 'roomId'] : actionFields;
  const extra = action === 'merge' ? ['otherId', 'otherVersion'] : editing ? bodyFields : [];
  if (!hasFields(body, [...required, ...extra], action === 'create' ? ['roomToken'] : [])) throw invalid();
  function current(key, expected) {
    if (typeof key !== 'string' || key.length !== 36 || !Number.isSafeInteger(expected)) throw invalid();
    const saved = store.get('card', key);
    if (!saved || saved.version !== expected || saved.condition.accountId !== null && !controls.has(saved.condition.accountId)) throw changed();
    const source = sessionFor(saved.sourceRoomId);
    if (!source.identified || source.binding !== saved.condition.binding ||
        (cardAccess ? !cardAccess(saved, source) : saved.operator)) throw changed();
    if (saved.supersededBy) throw clientError(409, '该判断已由其他场次重新提炼，请查看新经验。');
    return saved;
  }
  const card = action === 'create' ? null : current(id, version);
  if (editing) {
    const session = card ? sessionFor(card.sourceRoomId) : writeSession(body);
    if (!session.identified) throw clientError(409, '本场缺少已核实的主播身份，仅可查看和复盘。');
    const content = fields(body, session, controls);
    const restricted = card ? card.condition.accountId : session.accountId;
    if (restricted && restricted !== content.condition.accountId) throw invalid();
    if (store.list('card', {binding: session.binding}).some(item => !item.supersededBy && item.id !== id &&
        !!item.operator === !!card?.operator && identical(item, content) && item.text === content.text)) {
      throw clientError(409, '同一适用范围已有这条经验，请查看原版本。');
    }
    if (!card) return create(store, session, content, 'manual', at);
    if (action === 'split') {
      if (isDeepStrictEqual(card.condition, content.condition)) throw clientError(400, '拆分时请至少改变一个适用条件。');
      return create(store, session, {...content, ...(card.operator && {operator: true}), splitFrom: {id, version},
        changeReason: '从原经验第 ' + version + ' 版拆分适用条件，单独验证。'}, 'manual', at);
    }
    if (card.text === content.text && identical(card, content)) throw clientError(409, '经验内容尚未改变。');
    const source = automaticSource(store, card);
    const autoSource = source ? {version: source.version, condition: source.condition, stance: source.stance,
      ...(source.operator && {operator: true})} : null;
    return revise(store, card, {...content, origin: 'manual', autoSource,
      ...(card.awaitingEvidence && {awaitingEvidence: true}), ...(card.sourceInvalid && {sourceInvalid: true}),
      changeReason: card.sourceInvalid ? '已更新人工判断，原始证据已失效，恢复后须重新验证。' :
        '人工更新经验或适用条件，按新版本验证。'}, at);
  }
  if (action === 'merge') {
    const other = current(body.otherId, body.otherVersion);
    if (card.id === other.id || !!card.operator !== !!other.operator || !identical(card, other) ||
        card.mode !== 'auto' || other.mode !== 'auto') throw invalid();
    revise(store, other, {mode: 'archived', mergedInto: id, changeReason: '已合并到同条件同方向的经验。'}, at);
    return revise(store, card, {merged: [...new Set([...(card.merged ?? []), other.id])],
      changeReason: '保留本条判断，合并同条件同方向的经验后重新验证。'}, at);
  }
  const mode = {archive: 'archived', pause: 'paused', restore: 'auto'}[action];
  if (!mode || card.mode === mode && mode !== 'auto') throw changed();
  if (action === 'restore' && card.awaitingEvidence) throw clientError(409, '来源操作记录待补齐，核实后将自动复核。');
  if (action === 'restore' && !validChange(card.condition)) {
    throw clientError(409, amountAction(card.condition.action) ? '请先编辑经验，补齐调整前后金额再验证。' :
      '请先编辑经验，补齐调幅方向和幅度后再验证。');
  }
  if (action === 'restore' && card.mode === 'auto') {
    const {samples, utilities} = history(card.condition.binding);
    const {status} = scoreCard({card, samples, utilities, at});
    if (!['paused', 'watch', 'archived'].includes(status)) throw changed();
  }
  const changeReason = {archive: '人工归档，保留原始证据。', pause: '人工暂停引用。', restore: '人工恢复，按新版本重新验证。'}[action];
  return revise(store, card, {mode, mergedInto: null, changeReason}, at);
}

export function contributionPriority(card, role) {
  if (role === 'against') return card.operator ? 6 : 5;
  if (role === 'source') return card.operator ? 4 : 2;
  if (role === 'support') return card.operator ? 3 : 1;
  return 0;
}

function addContribution(counts, roomId, card, role, priorities) {
  const row = counts.get(roomId) ?? {source: 0, support: 0, against: 0};
  const prior = priorities.get(roomId) ?? 0;
  const weight = contributionPriority(card, role);
  if (weight > prior || weight === prior && card.id < row.id) {
    row.id = card.id;
    priorities.set(roomId, weight);
  }
  row[role]++;
  counts.set(roomId, row);
}

export function scoredCards({cards, samples, at, utilities, contributionCounts}) {
  const byCondition = Map.groupBy(latestSamples(samples, at, null).values(), conditionKey);
  const priorities = contributionCounts && new Map();
  const rows = cards.map(card => {
    const visible = byCondition.get(conditionKey(card.condition)) ?? [];
    const rooms = cardEvidence({card, visible, at});
    if (contributionCounts) {
      addContribution(contributionCounts, card.sourceRoomId, card, 'source', priorities);
      for (const room of rooms) addContribution(contributionCounts, room.id, card, room.support ? 'support' : 'against', priorities);
    }
    return {...card, ...scoreCardRooms({card, rooms, at, utilities})};
  });
  const running = rows.filter(card => !['paused', 'archived'].includes(card.status));
  const relations = cardRelations(running);
  const valid = new Set(running.filter(card => card.eligible).map(card => card.id));
  for (const row of rows) {
    const links = relations.get(row.id) ?? {conflicts: [], duplicates: []};
    Object.assign(row, links);
    if (row.eligible && links.conflicts.some(id => valid.has(id))) {
      row.eligible = false;
      row.reason = '存在已验证且条件重叠的相反经验，重叠范围内暂停引用。';
    }
  }
  return rows;
}
