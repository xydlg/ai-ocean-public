import {indexSharedVersions,sharedReviewAt} from './shared-versions.mjs';
import { buildReview, reviewEvidence } from './review.mjs';
import { bridgeReview, bridgeEvidence } from './bridge-evidence.mjs';
import { cachedReviewOrders } from './order-summary.mjs';
import { transaction } from '../runtime/transaction.mjs';

export const knowledgeSchema = `
  ALTER TABLE sessions ADD COLUMN goal TEXT;
  ALTER TABLE sessions ADD COLUMN opening_refs TEXT;
  ALTER TABLE observations ADD COLUMN has_funnel INTEGER NOT NULL DEFAULT 0 CHECK(has_funnel IN (0,1));
  CREATE INDEX observations_funnel ON observations(session_id) WHERE has_funnel=1;
  CREATE INDEX sessions_for_recall ON sessions(anchor, goal, mode, started_at_ms DESC, id)
    WHERE goal IS NOT NULL AND status='closed';
  CREATE TABLE session_reviews (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    revision INTEGER NOT NULL CHECK(revision >= 1),
    recorded_at_ms INTEGER NOT NULL,
    has_evidence INTEGER NOT NULL CHECK(has_evidence IN (0,1)),
    document TEXT NOT NULL,
    PRIMARY KEY(session_id,revision)
  ) STRICT;
  CREATE INDEX review_at_opening ON session_reviews(session_id,recorded_at_ms DESC,revision DESC);
`;

// Each revision preserves exactly the findings shown to a later session.
function unpack(row) {
  return { sessionId:row.session_id, revision:row.revision, recordedAtMs:row.recorded_at_ms,
    ...JSON.parse(row.document) };
}

export function getReview(db, sessionId, revision) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('请提供场次 ID');
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new Error('复盘版本必须是正整数');
  }
  const row = revision === undefined
    ? db.prepare('SELECT * FROM session_reviews WHERE session_id=? ORDER BY revision DESC LIMIT 1').get(sessionId)
    : db.prepare('SELECT * FROM session_reviews WHERE session_id=? AND revision=?').get(sessionId,revision);
  if (!row) throw new Error('本场尚无该复盘，请核对场次、收场任务和版本');
  return unpack(row);
}

/** Caller commits the review and the change that caused it in the same local transaction. */
export function saveReview(db, sessionId, nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('复盘时间无效');
  if (!db.isTransaction) return transaction(db,()=>saveReview(db,sessionId,nowMs));
  const session = db.prepare('SELECT status,anchor,mode,goal FROM sessions WHERE id=?').get(sessionId);
  if (session?.status !== 'closed') throw new Error('只有已收场的场次可以生成复盘');
  const last = db.prepare('SELECT * FROM session_reviews WHERE session_id=? ORDER BY revision DESC LIMIT 1').get(sessionId);
  const core = buildReview(db,sessionId,last ? cachedReviewOrders(db,sessionId) : undefined);
  const live = bridgeReview(db,sessionId);
  if (live) {
    core.summary.liveLedger = live.summary;
    core.lessons = [...live.lessons, ...core.lessons];
  }
  const covered = core.lessons.some(lesson => lesson.evidence.length > 0);
  const document = JSON.stringify({ anchor:session.anchor, goal:session.goal, mode:session.mode, ...core });
  if (last?.document === document) {indexSharedVersions(db,sessionId);return unpack(last);}
  const revision = (last?.revision ?? 0) + 1;
  const recordedAtMs = Math.max(last?.recorded_at_ms ?? 0, nowMs);
  db.prepare('INSERT INTO session_reviews VALUES(?,?,?,?,?)').run(sessionId,revision,recordedAtMs,Number(covered),document);
  indexSharedVersions(db,sessionId);
  return { sessionId, revision, recordedAtMs, anchor:session.anchor, goal:session.goal, mode:session.mode, ...core };
}

export function openingReferences(db, sessionId) {
  const session = db.prepare('SELECT opening_refs FROM sessions WHERE id=?').get(sessionId);
  if (!session) throw new Error('场次不存在');
  return JSON.parse(session.opening_refs ?? '[]').map(ref => sharedReviewAt(db,ref.sessionId,ref.revision)).filter(Boolean);
}

/** Freeze references on first open, including an empty match, for deterministic retries. */
export function captureOpening(db, sessionId, {liveAccountId} = {}) {
  const session = db.prepare('SELECT anchor,goal,mode,started_at_ms,opening_refs FROM sessions WHERE id=?').get(sessionId);
  if (!session) throw new Error('场次不存在');
  if (session.opening_refs !== null) return openingReferences(db,sessionId);
  // Dashboard analysis is authorized for a single live account. Match before
  // LIMIT so newer sessions from other accounts cannot hide an eligible review.
  const scope = liveAccountId === undefined ? '' : `AND EXISTS (
    SELECT 1 FROM knowledge_live_sources k WHERE k.session_id=s.id)
    AND EXISTS (SELECT 1 FROM session_accounts a WHERE a.session_id=s.id AND a.account_id=? AND a.edition='zhiqing')
    AND NOT EXISTS (SELECT 1 FROM session_accounts a WHERE a.session_id=s.id AND a.account_id<>?)`;
  const refs=[];
  const candidates = session.goal === null ? [] : db.prepare(`
    SELECT s.id AS sessionId, r.revision
    FROM sessions s JOIN session_reviews r ON r.session_id=s.id AND r.revision=(
      SELECT v.revision FROM session_reviews v
      WHERE v.session_id=s.id AND v.recorded_at_ms<=?
      ORDER BY v.recorded_at_ms DESC,v.revision DESC LIMIT 1)
    WHERE s.anchor=? AND s.goal=? AND s.mode=? AND s.status='closed' AND s.started_at_ms<=? AND s.id<>?
      AND r.has_evidence=1 ${scope}
    ORDER BY s.started_at_ms DESC,s.id
  `).iterate(session.started_at_ms,session.anchor,session.goal,session.mode,session.started_at_ms,sessionId,
    ...(liveAccountId === undefined ? [] : [liveAccountId,liveAccountId]));
  for (const ref of candidates) {
    indexSharedVersions(db,ref.sessionId);
    const view=sharedReviewAt(db,ref.sessionId,ref.revision);
    if (view) refs.push({sessionId:ref.sessionId,revision:view.revision});
    if (refs.length===3) break;
  }
  db.prepare('UPDATE sessions SET opening_refs=? WHERE id=?').run(JSON.stringify(refs),sessionId);
  return refs.map(ref => sharedReviewAt(db,ref.sessionId,ref.revision)).filter(Boolean);
}

export function evidencePage(db, query) {
  if (!['live-actions','live-rounds'].includes(query.kind)) return reviewEvidence(db,query);
  if (typeof query.sessionId !== 'string' || !db.prepare('SELECT 1 FROM sessions WHERE id=?').get(query.sessionId)) {
    throw new Error('未知场次');
  }
  return bridgeEvidence(db,query);
}
