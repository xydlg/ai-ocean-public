import {hash, randomUUID} from 'node:crypto';
import {companies} from '../dashboard/company-accounts.mjs';
import {fail, isCount, isDigest, isId} from '../dashboard/managed-action-policy.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {compareManagedEvidence} from './managed-evidence.mjs';
import {managedForecast, businessText as permittedText} from './managed-round-context.mjs';

const json = JSON.stringify;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const key = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(value);
const actionsByName = {enable: '开启', pause: '暂停', create_closed: '按模板建关闭广告'};
const editions = {standard: '智擎版', marketing: '标准版'};
const verified = 'verified';
const finalOutcomes = new Set([verified, 'skipped', 'unchanged', 'failed']);
const possibleStatuses = new Set([...finalOutcomes, 'dispatching', 'pending', 'uncertain', 'awaiting_readback',
  'ready', 'blocked', 'unsafe', 'enabled']);

function businessText(value, max) {
  if (!permittedText(value, max)) {
    fail('经营文字须在长度限制内，且不得包含凭据、私人地址或逐笔账务');
  }
  return value.trim();
}

function scopeKey(scope) {
  if (!key(scope?.anchorId) || !companies.includes(scope.company) || !isId(scope.accountId)) fail('需要完整的主播、企业和广告户范围');
  return json([scope.anchorId, scope.company, scope.accountId]);
}

function sessionTime(input) {
  if (!key(input?.sessionId) || !isCount(input.at)) fail('需要有效的场次与时间');
}

function evidenceOf(input) {
  if (!object(input) || typeof input.complete !== 'boolean') fail('需要主播场次聚合证据');
  const result = {};
  for (const field of ['asOf', 'spendFen', 'orders']) {
    if (!(input[field] == null || isCount(input[field]))) fail('场次证据中的时间、分或单数无效');
    result[field] = input[field] ?? null;
  }
  for (const field of ['from','controlledSpendFen','otherSpendFen','orderAsOf','orderScanAsOf','targetCostFen','targetOrderCount',
    'costPerOrderFen','remainingOrders']) {
    if (!(field in input)) continue;
    if (!(input[field] == null || isCount(input[field]))) fail('场次证据统计值无效');
    result[field] = input[field] ?? null;
  }
  for (const field of ['scope','scopeKey','anchorId','sessionId','spendBasis','orderBasis','orderMaturity','costStatus','orderStatus']) {
    if (field in input) result[field] = input[field] == null ? null : businessText(input[field], field === 'scopeKey' ? 65536 : 256);
  }
  if (input.coverage != null) {
    result.coverage = {};
    for (const field of ['from','to','ordersFrom','ordersTo','orderScanAsOf']) {
      if (input.coverage[field] != null && !isCount(input.coverage[field])) fail('整场覆盖窗口无效');
      result.coverage[field] = input.coverage[field] ?? null;
    }
  } else if ('coverage' in input) result.coverage = null;
  if (input.latestOrderProgress != null) {
    const {asOf, orders, orderStatus, remainingOrders} = input.latestOrderProgress;
    if (!isCount(asOf) || !isCount(orders) || !['unknown','met','above','below'].includes(orderStatus) ||
        remainingOrders !== null && !isCount(remainingOrders)) fail('最新订单进度无效');
    result.latestOrderProgress = {asOf, orders, orderStatus, remainingOrders};
  }
  if (input.orderWindows != null) {
    if (!Array.isArray(input.orderWindows) || input.orderWindows.length > 2048) fail('订单统计窗口数量无效');
    result.orderWindows = input.orderWindows.map(row => {
      if (!isCount(row?.to) || !isCount(row.asOf) || row.count !== null && !isCount(row.count)) fail('订单统计窗口无效');
      return {to: row.to, asOf: row.asOf, count: row.count};
    }).sort((a,b) => a.to - b.to);
  }
  result.complete = input.complete;
  result.note = input.note ? businessText(input.note, 1600) : '主播场次整场观察';
  return result;
}

function sameObservation(left, right) {
  return ['asOf','scopeKey','complete','orders','spendFen','otherSpendFen','controlledSpendFen','orderMaturity']
    .every(field => left[field] === right[field]) &&
    json(left.latestOrderProgress) === json(right.latestOrderProgress) && left.orderAsOf === right.orderAsOf &&
    ['from','to','ordersFrom','ordersTo'].every(field => left.coverage?.[field] === right.coverage?.[field]);
}

function decisionContextOf(input) {
  if (input == null) return null;
  if (!isCount(input.targetCostFen) || !input.targetCostFen || !isCount(input.targetOrderCount) || !input.targetOrderCount ||
      !referencesOk(input.offeredReferences) || !Array.isArray(input.offeredCases) || input.offeredCases.length > 16 ||
      !input.offeredCases.every(row => key(row?.id) && key(row.sessionId))) fail('本轮经营目标或检索来源无效');
  return {targetCostFen: input.targetCostFen, targetOrderCount: input.targetOrderCount,
    ...(input.model != null && {model: businessText(input.model, 256)}), promptVersion: businessText(input.promptVersion, 128),
    offeredReferences: input.offeredReferences.map(({id, version}) => ({id, version})),
    offeredCases: input.offeredCases.map(({id, sessionId}) => ({id, sessionId}))};
}

function referencesOk(refs) {
  return Array.isArray(refs) && refs.length <= 16 && refs.every(ref =>
    key(ref?.id) && Number.isSafeInteger(ref.version) && ref.version > 0) && new Set(refs.map(ref => ref.id)).size === refs.length;
}

function intentions(input) {
  if (!Array.isArray(input) || input.length > 200) fail('决策动作数量无效');
  const keys = new Set();
  return input.map(item => {
    if (!Object.hasOwn(editions, item?.edition) || !Object.hasOwn(actionsByName, item.action) ||
        !key(item.key) || keys.has(item.key)) fail('动作版别、类型或原键无效');
    keys.add(item.key);
    const {edition, action, key: original} = item;
    const result = {edition, action, key: original};
    if (item.evidenceKey !== undefined) {
      if (action !== 'create_closed' || !isDigest(item.evidenceKey)) fail('建单原依据键无效');
      result.evidenceKey = item.evidenceKey;
    }
    if (action === 'create_closed') {
      result.templateId = businessText(item.templateId, 160);
      if (item.templateRevision != null) result.templateRevision = isCount(item.templateRevision) ? item.templateRevision : businessText(item.templateRevision, 256);
    } else {
      if (!isId(item.adId) || item.projectId != null && !isId(item.projectId)) fail('需要完整广告或项目 ID');
      result.adId = item.adId;
      if (item.projectId != null) result.projectId = item.projectId;
    }
    if (item.reason != null) result.reason = businessText(item.reason, 1000);
    return result;
  });
}

const schema = `
  CREATE TABLE IF NOT EXISTS decisions (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL, at INTEGER NOT NULL, overlap INTEGER NOT NULL DEFAULT 0, last_dispatch INTEGER,
    intent TEXT NOT NULL, frozen_refs TEXT NOT NULL, UNIQUE(scope,id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS decision_window ON decisions(scope,session_id,at DESC,seq DESC);
  CREATE TABLE IF NOT EXISTS observations (
    seq INTEGER PRIMARY KEY, decision INTEGER NOT NULL REFERENCES decisions(seq), at INTEGER NOT NULL,
    evidence TEXT NOT NULL, review TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS observation_window ON observations(decision,seq DESC);
  CREATE TABLE IF NOT EXISTS outcomes (
    seq INTEGER PRIMARY KEY, decision INTEGER NOT NULL REFERENCES decisions(seq), action_key TEXT NOT NULL,
    status TEXT NOT NULL, at INTEGER NOT NULL, request_id TEXT, detail TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS outcome_key ON outcomes(decision,action_key,seq DESC);
  CREATE TABLE IF NOT EXISTS cards (
    scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL,
    text TEXT NOT NULL, active INTEGER NOT NULL, source TEXT NOT NULL,
    source_case TEXT, source_session TEXT, source_observation INTEGER REFERENCES observations(seq),
    origins TEXT NOT NULL, author TEXT NOT NULL,
    PRIMARY KEY(id,version), FOREIGN KEY(scope,source_case) REFERENCES decisions(scope,id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS cards_by_scope ON cards(scope,id,version DESC);
  CREATE TABLE IF NOT EXISTS card_heads (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL,
    UNIQUE(scope,id), FOREIGN KEY(id,version) REFERENCES cards(id,version)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS recent_cards ON card_heads(scope,at DESC);
  CREATE INDEX IF NOT EXISTS card_page ON card_heads(scope,seq DESC);
  CREATE TRIGGER IF NOT EXISTS publish_version AFTER INSERT ON cards BEGIN
    INSERT INTO card_heads(scope,id,version,at) VALUES(new.scope,new.id,new.version,new.at)
      ON CONFLICT(scope,id) DO UPDATE SET version=new.version,at=new.at;
  END;
  CREATE TABLE IF NOT EXISTS sessions (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, session_id TEXT NOT NULL, tracked INTEGER NOT NULL REFERENCES decisions(seq),
    observed INTEGER REFERENCES observations(seq), observed_at INTEGER, UNIQUE(scope,session_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_by_scope ON sessions(scope,seq DESC);
  CREATE INDEX IF NOT EXISTS observed_sessions ON sessions(scope,observed_at DESC) WHERE observed IS NOT NULL;
  CREATE TABLE IF NOT EXISTS pending_actions (
    scope TEXT NOT NULL, decision INTEGER NOT NULL REFERENCES decisions(seq), action_key TEXT NOT NULL, action TEXT NOT NULL,
    PRIMARY KEY(scope,decision,action_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS samples (
    scope TEXT NOT NULL, card TEXT NOT NULL, session TEXT NOT NULL, decision INTEGER NOT NULL REFERENCES decisions(seq),
    observation INTEGER NOT NULL REFERENCES observations(seq), PRIMARY KEY(scope,card,session)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS recent_samples ON samples(scope,card,observation DESC);
  CREATE INDEX IF NOT EXISTS case_page ON decisions(scope,seq DESC);

`;

function cardView(row) {
  return {id: row.id, version: row.version, text: row.text, active: Boolean(row.active), source: row.source,
    at: row.at, ...(row.source_case && {sourceCaseId: row.source_case, sourceSessionId: row.source_session,
      sourceObservation: row.source_observation, sourceCases: JSON.parse(row.origins),
      sourceSessionIds: JSON.parse(row.origins).map(entry => entry.sessionId)}), author: row.author};
}

function receiptView(row) {
  return {...JSON.parse(row.detail), status: row.status, at: row.at, ...(row.request_id && {requestId: row.request_id})};
}

const observedNote = '主播整场同期变化，企业乙实单覆盖整场；单个账户或动作的贡献未知。';
const currentCards = `SELECT h.seq,c.* FROM card_heads h JOIN cards c ON c.id=h.id AND c.version=h.version WHERE h.scope=?`;

/**
 * All reads and writes are scoped to (anchorId,company,accountId).
 * list() returns original decisions, frozen reference texts, action.outcome and review revisions.
 * context() returns only current cards and aggregate summaries, one per other observed session.
 * Automatic cards point to a fixed sourceCaseId, sourceSessionId and sourceObservation.
 */
export function createManagedLearning({directory, clock = Date.now}) {
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'managed-learning.sqlite3');
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    transaction(db, () => db.exec(schema));
  } catch (error) { db.close(); throw error; }

  const find = db.prepare('SELECT * FROM decisions WHERE scope=? AND id=?');
  const tracked = db.prepare('SELECT d.* FROM sessions s JOIN decisions d ON d.seq=s.tracked WHERE s.scope=? AND s.session_id=?');
  const currentCard = db.prepare('SELECT * FROM cards WHERE scope=? AND id=? ORDER BY version DESC LIMIT 1');
  const insertCard = db.prepare('INSERT INTO cards VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  const lastObservation = db.prepare('SELECT * FROM observations WHERE decision=? ORDER BY seq DESC LIMIT 1');
  const allOutcomes = db.prepare('SELECT * FROM outcomes WHERE decision=? ORDER BY seq');
  const lastOutcome = db.prepare('SELECT * FROM outcomes WHERE decision=? AND action_key=? ORDER BY seq DESC LIMIT 1');

  function validRefs(scope, refs) {
    return referencesOk(refs) && refs.every(({id, version}) => {
      const current = currentCard.get(scope, id);
      return current?.active === 1 && current.version === version;
    });
  }

  function saveCard(inputScope, input) {
    const scope = scopeKey(inputScope);
    if (!object(input) || !isCount(input.baseVersion) || typeof input.active !== 'boolean' ||
        (input.id === undefined ? input.baseVersion !== 0 : !key(input.id))) fail('经验卡编号、基础版本或生效状态无效');
    const {baseVersion, active} = input, id = input.id ?? randomUUID();
    const text = businessText(input.text, 2000);
    return transaction(db, () => {
      const current = currentCard.get(scope, id);
      if ((current?.version ?? 0) !== baseVersion || !current && (id.startsWith('auto-') ||
          db.prepare('SELECT 1 FROM cards WHERE id=?').get(id))) fail('经验版本或所属范围已变化，请刷新后重试', 409);
      if (current && current.text === text && Boolean(current.active) === active) return cardView(current);
      insertCard.run(scope, id, baseVersion + 1, clock(), text, Number(active), current?.source ?? 'manual',
        current?.source_case ?? null, current?.source_session ?? null, current?.source_observation ?? null, current?.origins ?? '[]', 'manual');
      return cardView(currentCard.get(scope, id));
    });
  }

  function receipts(row) {
    return new Map(allOutcomes.all(row.seq).map(item => [item.action_key, receiptView(item)]));
  }

  function present(row) {
    const {summary, evidence, actions, forecast, decisionContext} = JSON.parse(row.intent);
    const results = receipts(row);
    const observations = db.prepare('SELECT * FROM observations WHERE decision=? ORDER BY seq DESC LIMIT 8').all(row.seq).reverse().map(item =>
      ({id: item.seq, at: item.at, evidence: JSON.parse(item.evidence), ...JSON.parse(item.review)}));
    return {id: row.id, sessionId: row.session_id, at: row.at, summary, evidence, references: JSON.parse(row.frozen_refs),
      actions: actions.map(action => {
        const outcome = results.get(action.key) ?? null;
        return {...action, ...(outcome && {status: outcome.status, ...(outcome.requestId && {requestId: outcome.requestId}),
          ...(outcome.projectId && {projectId: outcome.projectId}), ...(outcome.promotionId && {promotionId: outcome.promotionId})}), outcome};
      }), ...(forecast && {forecast}),
      ...(decisionContext && {decisionContext}), observations, review: observations.at(-1) ?? null};
  }

  const recentSamples = db.prepare(`SELECT d.id,d.session_id AS sessionId,o.seq AS observationId,o.review,o.evidence
    FROM samples s JOIN decisions d ON d.seq=s.decision JOIN observations o ON o.seq=s.observation
    WHERE s.scope=? AND s.card=? ORDER BY s.observation DESC LIMIT 6`);

  function candidate(row, observation, at) {
    if (!observation) return;
    const review = JSON.parse(observation.review);
    const {actions} = JSON.parse(row.intent);
    const results = receipts(row);
    if (!actions.every(action => results.get(action.key)?.status === verified)) return;
    const kinds = [...new Set(actions.map(item => editions[item.edition] + actionsByName[item.action]))].sort();
    const id = 'auto-' + hash('sha256', json([row.scope, kinds]));
    const old = currentCard.get(row.scope, id);
    if (old?.author === 'manual') return;
    if (review.status === 'observed' && !review.overlap) {
      const last = old && JSON.parse(old.origins).find(item => item.sessionId === row.session_id);
      if (last && last.id === row.id && last.asOf === JSON.parse(observation.evidence).asOf &&
          last.deltaSpendFen === review.deltaSpendFen && last.deltaOrders === review.deltaOrders) return;
      db.prepare(`INSERT INTO samples VALUES(?,?,?,?,?) ON CONFLICT(scope,card,session) DO UPDATE SET
        decision=excluded.decision,observation=excluded.observation WHERE excluded.observation>=samples.observation`)
        .run(row.scope, id, row.session_id, row.seq, observation.seq);
    } else {
      const removed = db.prepare('DELETE FROM samples WHERE scope=? AND card=? AND session=? AND decision=?')
        .run(row.scope, id, row.session_id, row.seq);
      if (!removed.changes) return;
    }
    const origins = recentSamples.all(row.scope, id).map(item => {
      const {deltaSpendFen, deltaOrders} = JSON.parse(item.review);
      return {id: item.id, sessionId: item.sessionId, observationId: item.observationId,
        asOf: JSON.parse(item.evidence).asOf, deltaSpendFen, deltaOrders};
    });
    const active = origins.length > 0;
    if (!active && !old) return;
    const refs = active ? origins : JSON.parse(old.origins);
    if (old && old.origins === json(refs) && old.active === Number(active)) return;
    const first = refs[0], increased = origins.filter(item => item.deltaOrders > 0).length;
    const text = active ? `历史场次记录了${kinds.join('、') || '维持投放'}。最近 ${origins.length} 个独立场次中，${increased} 场整场实单增加，${origins.length - increased} 场未增加。最近一场消耗变化 ${first.deltaSpendFen} 分，企业乙实单变化 ${first.deltaOrders} 单。单个动作贡献待核。`
      : '来源场次的证据已订正，等待可比的整场观察。';
    insertCard.run(row.scope, id, (old?.version ?? 0) + 1, at, text, Number(active), 'automatic',
      first.id, first.sessionId, first.observationId, json(refs), 'automatic');
  }

  // Hold rounds retain the preceding action as the observation subject. A real subsequent
  // action starts a new window and explicitly marks an unresolved overlap.
  function appendObservation(row, evidence, at, {closing = false} = {}) {
    const previous = lastObservation.get(row.seq);
    if (previous?.at > at) return;
    const intent = JSON.parse(row.intent);
    const comparison = compareManagedEvidence(intent.evidence, evidence);
    const review = comparison.status === 'observed' && evidence.asOf <= (row.last_dispatch ?? row.at)
      ? {status: 'pending', deltaSpendFen: null, deltaOrders: null, note: '等待业务截止推进到本轮派发之后'}
      : comparison;
    const oldReview = previous && JSON.parse(previous.review);
    const oldEvidence = previous && JSON.parse(previous.evidence);
    if (oldReview?.status === 'observed' && (evidence.asOf == null || evidence.asOf < oldEvidence.asOf ||
        !evidence.complete && evidence.asOf !== oldEvidence.asOf)) return;
    if (closing && review.status !== 'observed' && intent.actions.length) {
      Object.assign(review, {status: 'incomparable', deltaSpendFen: null, deltaOrders: null, overlap: true,
        note: '后续动作与本轮共用未成熟的整场窗口，无法独立评价'});
    }
    if (row.overlap) {
      review.overlap = true;
      review.note += ' 此整场窗口与此前的调控重叠。';
    }
    const encoded = json(evidence);
    if (previous && previous.review === json(review) && sameObservation(oldEvidence, evidence)) return;
    const saved = db.prepare('INSERT INTO observations(decision,at,evidence,review) VALUES(?,?,?,?)')
      .run(row.seq, at, encoded, json(review));
    if (review.status === 'observed') {
      db.prepare('UPDATE sessions SET observed=?,observed_at=? WHERE scope=? AND session_id=?')
        .run(saved.lastInsertRowid, at, row.scope, row.session_id);
    } else if (previous) {
      db.prepare('UPDATE sessions SET observed=NULL,observed_at=NULL WHERE scope=? AND session_id=? AND observed=?')
        .run(row.scope, row.session_id, previous.seq);
    }
    candidate(row, lastObservation.get(row.seq), at);
  }

  function checkedEvidence(scope, input) {
    const evidence = evidenceOf(input.evidence);
    if ((evidence.sessionId != null && evidence.sessionId !== input.sessionId) ||
        (evidence.anchorId != null && evidence.anchorId !== scope.anchorId)) fail('整场证据与主播或本场不符');
    return evidence;
  }

  function record(inputScope, input) {
    const scope = scopeKey(inputScope);
    sessionTime(input);
    if (!key(input.id) || !referencesOk(input.references)) fail('决策编号或经验引用格式无效');
    const evidence = checkedEvidence(inputScope, input);
    const refs = input.references.map(({id, version}) => ({id, version}));
    let forecast;
    try { forecast = managedForecast(input); }
    catch { fail('预期与复查条件格式无效'); }
    if (forecast?.reviewWhen) businessText(forecast.reviewWhen, 1000);
    const decisionContext = decisionContextOf(input.decisionContext);
    const intent = json({summary: businessText(input.summary, 6000), evidence, references: refs,
      actions: intentions(input.actions), ...(decisionContext && {decisionContext}), ...(forecast && {forecast})});
    return transaction(db, () => {
      const existing = find.get(scope, input.id);
      if (existing) {
        if (existing.intent !== intent || existing.at !== input.at || existing.session_id !== input.sessionId) {
          fail('同一决策编号已记录不同内容', 409);
        }
        return present(existing);
      }
      if (!validRefs(scope, refs)) fail('经验引用已变更或不属于本范围，请重新判断', 409);
      if (decisionContext) {
        const offered = decisionContext.offeredReferences;
        if (!refs.every(ref => offered.some(item => item.id === ref.id && item.version === ref.version)) ||
            !offered.every(ref => db.prepare('SELECT 1 FROM cards WHERE scope=? AND id=? AND version=?')
              .get(scope, ref.id, ref.version)) || !decisionContext.offeredCases.every(item =>
              item.sessionId !== input.sessionId && find.get(scope, item.id)?.session_id === item.sessionId)) {
          fail('检索来源与本轮提供范围不符', 409);
        }
      }
      const frozen = refs.map(ref => cardView(currentCard.get(scope, ref.id)));
      if (frozen.some(card => card.at > input.at || card.sourceSessionIds?.includes(input.sessionId))) {
        fail('经验不属于此前可参考的其他场次', 409);
      }
      const previous = tracked.get(scope, input.sessionId);
      const actions = JSON.parse(intent).actions;
      if (previous && input.at >= previous.at) appendObservation(previous, evidence, input.at);
      const inserted = db.prepare('INSERT INTO decisions(scope,id,session_id,at,intent,frozen_refs) VALUES(?,?,?,?,?,?)')
        .run(scope, input.id, input.sessionId, input.at, intent, json(frozen));
      if (!previous) db.prepare('INSERT INTO sessions(scope,session_id,tracked) VALUES(?,?,?)')
        .run(scope, input.sessionId, inserted.lastInsertRowid);
      for (const action of actions) db.prepare('INSERT INTO pending_actions VALUES(?,?,?,?)')
        .run(scope, inserted.lastInsertRowid, action.key, json(action));
      return present(find.get(scope, input.id));
    });
  }

  function startActionWindow(row, status, at) {
    if (!['dispatching', 'verified', 'uncertain', 'awaiting_readback', 'unsafe'].includes(status)) return;
    if (status === 'dispatching') {
      db.prepare('UPDATE decisions SET last_dispatch=max(coalesce(last_dispatch,at),?) WHERE seq=?').run(at, row.seq);
      row.last_dispatch = Math.max(row.last_dispatch ?? row.at, at);
    }
    const previous = tracked.get(row.scope, row.session_id);
    if (previous.seq === row.seq || row.at < previous.at || row.at === previous.at && row.seq < previous.seq) return;
    const intent = JSON.parse(row.intent), previousKeys = JSON.parse(previous.intent).actions.map(action => action.key);
    if (previousKeys.length === intent.actions.length && intent.actions.every(action => previousKeys.includes(action.key))) return;
    appendObservation(previous, intent.evidence, at, {closing: true});
    const marked = lastObservation.get(previous.seq);
    const review = marked && JSON.parse(marked.review);
    if (review?.overlap && review.status === 'incomparable') {
      db.prepare('UPDATE decisions SET overlap=1 WHERE seq=?').run(row.seq);
      row.overlap = 1;
    }
    db.prepare('UPDATE sessions SET tracked=? WHERE scope=? AND session_id=?').run(row.seq, row.scope, row.session_id);
  }

  function outcome(inputScope, input) {
    const scope = scopeKey(inputScope);
    if (!key(input?.id) || !key(input.key) || !possibleStatuses.has(input.status) || !isCount(input.at) ||
        input.requestId != null && !key(input.requestId)) fail('动作回执无效');
    return transaction(db, () => {
      const row = find.get(scope, input.id);
      const action = row && JSON.parse(row.intent).actions.find(action => action.key === input.key);
      if (!action) fail('找不到本范围内的决策原键', 404);
      const old = lastOutcome.get(row.seq, input.key);
      if (old?.request_id && input.requestId && old.request_id !== input.requestId) fail('原动作回执的请求编号冲突', 409);
      const requestId = input.requestId ?? old?.request_id ?? null;
      const detail = old ? JSON.parse(old.detail) : {};
      for (const field of ['projectId', 'promotionId']) {
        if (input[field] == null) continue;
        if (!isId(input[field])) fail('回执需要完整的平台对象 ID');
        const expected = detail[field] ?? action[field] ?? (field === 'promotionId' && action.edition === 'marketing' ? action.adId : undefined);
        if (expected && input[field] !== expected) fail('对象编号与原动作回执不符', 409);
        detail[field] = input[field];
      }
      if (input.partial !== undefined) {
        if (typeof input.partial !== 'boolean') fail('部分执行状态无效');
        detail.partial = input.partial;
      }
      if (input.note != null) detail.note = businessText(input.note, 1000);
      const encoded = json(detail);
      if (old && old.status === input.status && old.request_id === requestId && old.detail === encoded) return receiptView(old);
      if (input.at < (old?.at ?? row.at) || old && finalOutcomes.has(old.status) && old.status !== input.status) {
        fail('原动作已收到更新或最终回执', 409);
      }
      db.prepare('INSERT INTO outcomes(decision,action_key,status,at,request_id,detail) VALUES(?,?,?,?,?,?)')
        .run(row.seq, input.key, input.status, input.at, requestId, encoded);
      if (finalOutcomes.has(input.status)) db.prepare('DELETE FROM pending_actions WHERE scope=? AND decision=? AND action_key=?')
        .run(scope, row.seq, input.key);
      else db.prepare('UPDATE pending_actions SET action=? WHERE scope=? AND decision=? AND action_key=?').run(
        json({...action, ...detail, status: input.status, ...(requestId && {requestId})}), scope, row.seq, input.key);
      startActionWindow(row, input.status, input.at);
      const observed = lastObservation.get(row.seq);
      if (observed && row.last_dispatch != null && JSON.parse(observed.review).status === 'observed' &&
          JSON.parse(observed.evidence).asOf <= row.last_dispatch) {
        appendObservation(row, JSON.parse(observed.evidence), input.at);
      } else candidate(row, observed, input.at);
      return receiptView(lastOutcome.get(row.seq, input.key));
    });
  }

  function observe(inputScope, input) {
    const scope = scopeKey(inputScope);
    sessionTime(input);
    const evidence = checkedEvidence(inputScope, input);
    return transaction(db, () => {
      const latest = tracked.get(scope, input.sessionId);
      if (!latest || latest.at > input.at) return null;
      appendObservation(latest, evidence, input.at);
      return present(latest);
    });
  }

  function context(inputScope, input) {
    const scope = scopeKey(inputScope);
    sessionTime(input);
    return readTransaction(db, () => {
      const cards = db.prepare(currentCards + ` AND c.active=1 AND c.at<=? AND NOT EXISTS (
          SELECT 1 FROM json_each(c.origins) WHERE json_extract(value,'$.sessionId')=?)
        ORDER BY h.at DESC,h.seq DESC LIMIT 8`).all(scope, input.at, input.sessionId).map(cardView);
      const rows = db.prepare(`SELECT d.*,o.review FROM sessions s JOIN observations o ON o.seq=s.observed
        JOIN decisions d ON d.seq=o.decision WHERE s.scope=? AND s.session_id<>? AND s.observed IS NOT NULL AND s.observed_at<=?
        ORDER BY s.observed_at DESC,s.seq DESC LIMIT 6`).all(scope, input.sessionId, input.at);
      const cases = rows.map(row => {
        const {evidence, actions, forecast} = JSON.parse(row.intent), review = JSON.parse(row.review);
        const references = JSON.parse(row.frozen_refs).map(({id, version, source, sourceSessionId, sourceSessionIds}) =>
          ({id, version, source, ...(sourceSessionId && {sourceSessionId, sourceSessionIds})}));
        const statuses = new Map(allOutcomes.all(row.seq).filter(item => item.at <= input.at).map(item => [item.action_key, item.status]));
        const choices = [...new Set(actions.map(item => editions[item.edition] + actionsByName[item.action]))];
        const summary = `该轮记录了${choices.join('、') || '维持投放'}，随后整场消耗变化 ${review.deltaSpendFen} 分、企业乙实单变化 ${review.deltaOrders} 单。`;
        return {id: row.id, sessionId: row.session_id, at: row.at, summary,
          evidence: {asOf: evidence.asOf, spendFen: evidence.spendFen, orders: evidence.orders,
            complete: evidence.complete, note: '主播场次整场聚合'}, references, ...(forecast && {forecast}),
          actionCount: actions.length, actions: actions.slice(0, 8).map(({edition, action, key}) =>
            ({edition, action, status: statuses.get(key) ?? 'pending'})),
          review: {status: 'observed', deltaSpendFen: review.deltaSpendFen, deltaOrders: review.deltaOrders, ...(review.overlap && {overlap: true}), note: review.overlap ? observedNote + ' 同期有其他动作。' : observedNote}};
      });
      return {cards, cases};
    });
  }

  function pendingActions(inputScope) {
    return db.prepare(`SELECT d.id,d.session_id AS sessionId,p.action FROM pending_actions p JOIN decisions d ON d.seq=p.decision
      WHERE p.scope=? ORDER BY p.decision,p.action_key`).all(scopeKey(inputScope)).map(row => ({...row, action: JSON.parse(row.action)}));
  }

  function reviewSessions(inputScope, {before = Number.MAX_SAFE_INTEGER, limit = 30} = {}) {
    if (!isCount(before) || !isCount(limit) || !limit || limit > 100) fail('回补场次分页无效');
    const rows = db.prepare(`SELECT s.seq,s.session_id AS sessionId,d.id AS caseId,
      json_extract(d.intent,'$.evidence.asOf') AS baselineAsOf,
      coalesce(json_extract(d.intent,'$.decisionContext.targetCostFen'),json_extract(d.intent,'$.evidence.targetCostFen')) AS targetCostFen,
      coalesce(json_extract(d.intent,'$.decisionContext.targetOrderCount'),json_extract(d.intent,'$.evidence.targetOrderCount')) AS targetOrderCount,
      json_extract(d.intent,'$.evidence.coverage.from') AS coverageFrom,json_extract(d.intent,'$.evidence.coverage.to') AS coverageTo
      FROM sessions s JOIN decisions d ON d.seq=s.tracked WHERE s.scope=? AND s.seq<? ORDER BY s.seq DESC LIMIT ?`)
      .all(scopeKey(inputScope), before, limit + 1);
    const page = rows.slice(0, limit);
    return {sessions: page.map(({seq, ...row}) => row), nextBefore: rows.length > limit ? page.at(-1).seq : null};
  }

  function list(inputScope, {before, limit = 30} = {}) {
    const scope = scopeKey(inputScope);
    if (!isCount(limit) || !limit || limit > 100 || before != null &&
        (!object(before) || !isCount(before.cards) || !isCount(before.cases))) fail('经验列表分页无效');
    return readTransaction(db, () => {
      const cardRows = db.prepare(currentCards +
        ' AND h.seq<? ORDER BY h.seq DESC LIMIT ?').all(scope, before?.cards ?? Number.MAX_SAFE_INTEGER, limit + 1);
      const caseRows = db.prepare('SELECT * FROM decisions WHERE scope=? AND seq<? ORDER BY seq DESC LIMIT ?')
        .all(scope, before?.cases ?? Number.MAX_SAFE_INTEGER, limit + 1);
      const cards = cardRows.slice(0, limit), cases = caseRows.slice(0, limit);
      return {cards: cards.map(cardView), cases: cases.map(present), ...(cardRows.length > limit || caseRows.length > limit ?
        {nextBefore: {cards: cardRows.length > limit ? cards.at(-1).seq : 0, cases: caseRows.length > limit ? cases.at(-1).seq : 0}} : {})};
    });
  }

  function reviewCutoffs(inputScope, sessionId) {
    if (!key(sessionId)) fail('场次编号无效');
    const row = tracked.get(scopeKey(inputScope), sessionId);
    if (!row) return [];
    const {asOf, coverage} = JSON.parse(row.intent).evidence;
    return [...new Set([asOf, coverage?.from, coverage?.to].filter(isCount))];
  }

  return {context, record, outcome, observe, save: saveCard, list, pending: pendingActions, pendingActions, reviewSessions, reviewCutoffs,
    getCard(scope, id, version) {
      const scoped = scopeKey(scope);
      const row = version === undefined ? currentCard.get(scoped, id)
        : db.prepare('SELECT * FROM cards WHERE scope=? AND id=? AND version=?').get(scoped, id, version);
      return row ? cardView(row) : null;
    },
    getObservation(scope, caseId, observationId) {
      const row = db.prepare(`SELECT o.* FROM decisions d JOIN observations o ON o.decision=d.seq
        WHERE d.scope=? AND d.id=? AND o.seq=?`).get(scopeKey(scope), caseId, observationId);
      return row ? {id: row.seq, at: row.at, evidence: JSON.parse(row.evidence), ...JSON.parse(row.review)} : null;
    },
    getCase(scope, id) {
      return readTransaction(db, () => { const row = find.get(scopeKey(scope), id); return row ? present(row) : null; });
    },
    valid: (scope, refs) => readTransaction(db, () => validRefs(scopeKey(scope), refs)),
    close: () => db.close()};
}
