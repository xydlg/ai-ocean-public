import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {openStore} from '../runtime/store.mjs';
import {sharedReviewAt} from '../knowledge/shared-versions.mjs';
import {safeBusinessInput} from './business-privacy.mjs';
import {scopedActionReviewFacts} from './action-review.mjs';

// Forward only findings generated from aggregate observations and real platform receipts.
// Order events, transcripts, receipt notes, operator names and raw packets stay in the store.
const topics = new Set(['live_result','live_action','ad_observation','material']);
const keys = ['kind','accountId','edition','entityId','materialId','roundKey','sampleKey','actionKey','receiptSessionId'];
const clip = (s, limit) => typeof s === 'string' ? s.slice(0,limit) : '';
function digest(db,row,current=false) {
  const view=sharedReviewAt(db,row.session_id,row.revision,{includeEmpty:current});
  if (!view && !current) return null;
  const lessons=(view?.lessons??[]).filter(lesson=>topics.has(lesson.topic)).slice(0,4).map(lesson=>({
    topic:lesson.topic,title:clip(lesson.title,100),finding:clip(lesson.finding,650),nextCheck:clip(lesson.nextCheck,300),
    evidence:lesson.evidence.slice(0,3).map(ref=>Object.fromEntries(keys
      .filter(k=>typeof ref[k]==='string' && ref[k].length<=256).map(k=>[k,ref[k]])))
  }));
  if (!view && !row.manual_receipts) return null;
  const totals=view?.summary??{};
  const summary=Object.fromEntries(['startedAtMs','accountCount','observationCount','funnelObservationCount','observedAccountCount',
    'inconsistentObservationCount','decisionCount','receiptCount'].filter(k=>Number.isSafeInteger(totals[k]) && totals[k]>=0).map(k=>[k,totals[k]]));
  return safeBusinessInput({...(current && {businessFactsVersion:1,summary}),sessionId:row.session_id,revision:view?.revision??1,startedAtMs:row.started_at_ms,
    recordedAtMs:view?.recordedAtMs??row.started_at_ms,lessons,
    ...(current && row.manual_receipts && {manualReceipts:JSON.parse(row.manual_receipts).slice(0,20).map(m=>
      Object.fromEntries(['id','receiptSessionId','projectId','at','desired','observed','status','source','roundId']
        .filter(k=>Object.hasOwn(m,k)).map(k=>[k,m[k]])))}),
    coverageNotes:(view?.summary.coverageNotes??[]).slice(0,8).map(note=>clip(note,200))});
}

export function dashboardKnowledge(s) {
  const result = {status:'pending',references:[],review:null};
  const path = process.env.OCEANENGINE_KNOWLEDGE_DB ||
    join(process.env.CODEX_HOME || join(homedir(),'.codex'),'oceanengine-ad-monitor-public','knowledge.sqlite3');
  if (!existsSync(path)) return result;
  let db;
  try {
    db = openStore(path,{readOnly:true});
    db.exec('PRAGMA busy_timeout=150; PRAGMA query_only=ON; BEGIN');
    const sid = 'live-'+s.id.replace(/^legacy:/,'');
    const current = db.prepare('SELECT opening_refs,status,started_at_ms FROM sessions WHERE id=? AND anchor=? AND goal=?')
      .get(sid,s.anchor,s.goal);
    if (!current || current.opening_refs === null) return result;
    // Recheck frozen references from older installations that matched across accounts.
    const validScope = db.prepare(`SELECT 1 FROM knowledge_live_sources k JOIN sessions s ON k.session_id=s.id
      WHERE s.id=? AND s.anchor=? AND s.goal=? AND s.mode='readonly'
      AND EXISTS (SELECT 1 FROM session_accounts a WHERE a.session_id=s.id AND a.account_id=? AND a.edition='zhiqing')
      AND NOT EXISTS (SELECT 1 FROM session_accounts a WHERE a.session_id=s.id AND a.account_id<>?)`);
    const inScope = id => !!validScope.get(id,s.anchor,s.goal,s.accountId,s.accountId);
    if (!inScope(sid)) return result;
    const projection = `SELECT session_id,revision,recorded_at_ms,started_at_ms,
      json_extract(document,'$.lessons') AS lessons, json_extract(document,'$.summary.coverageNotes') AS coverage,
      json_extract(document,'$.summary.liveLedger.manualReceipts') AS manual_receipts
      FROM session_reviews JOIN sessions ON sessions.id=session_reviews.session_id WHERE session_id=?`;
    const frozen = db.prepare(projection+' AND revision=? AND recorded_at_ms<=?');
    for (const ref of JSON.parse(current.opening_refs).slice(0,3)) {
      if (!inScope(ref.sessionId)) continue;
      const row = frozen.get(ref.sessionId,ref.revision,current.started_at_ms);
      if (row) {const ref=digest(db,row);if (ref) result.references.push(ref);}
    }
    if (current.status === 'closed') {
      const row = db.prepare(projection+' ORDER BY revision DESC LIMIT 1').get(sid);
      if (row) result.review = digest(db,row,true);
    }
    if (result.review || !['closed','stopped'].includes(s.status)) result.status='ready';
    return result;
  } catch {
    // A pending or outdated knowledge store must not interrupt sampling or platform readback.
    return {status:'unavailable',references:[],review:null};
  } finally { db?.close(); }
}

// Return only this company's saved revision that was actually supplied to the
// authorized closing review. A later correction must not rewrite an archived finding.
export function archivedActionReviews(db,sid) {
  const rows=db.prepare(`SELECT a.result,o.id,o.sid,o.rev,o.round_id,o.source,o.pid,o.desired,j.account_id
    FROM ai_reviews m CROSS JOIN json_each(m.evidence,'$.evidence') f
    JOIN action_reviews a ON a.evidence_id=f.value->>'$.evidenceId'
    JOIN action_review_jobs j USING(operation_key) JOIN operations o ON o.id=j.op_id
    WHERE m.sid=? AND m.status='done' AND j.sid=m.sid AND o.sid=m.sid
      AND f.value->>'$.source'=o.source AND f.value->>'$.operationKey'=o.id
      AND f.value->>'$.projectId'=o.pid AND f.value->>'$.accountId'=j.account_id
    ORDER BY j.effective_at DESC,o.id LIMIT 12`).all(sid);
  return scopedActionReviewFacts(db,sid,rows);
}

export function withSharedActionReviews(db,session,knowledge) {
  if (session.shareHistory!==true || !knowledge?.references?.length || !session.accountId || !session.goal ||
      !session.anchor || !Number.isSafeInteger(session.createdAt)) return knowledge;
  const inScope=db.prepare(`SELECT 1 FROM shows s JOIN ai_reviews m ON m.sid=s.id
    WHERE s.id=? AND s.id<>? AND s.status IN ('stopped','closed') AND m.status='done'
      AND s.created<=? AND m.completed_at BETWEEN s.created AND ?
      AND json_extract(s.config,'$.accountId')=? AND json_extract(s.config,'$.anchor')=?
      AND json_extract(s.config,'$.goal')=? AND coalesce(json_extract(s.config,'$.sampleSource'),'browser')='browser'`);
  return {...knowledge,references:knowledge.references.slice(0,3).map(ref=>{
    const sid=ref.sessionId?.replace(/^live-/u,'');
    if (!sid || !inScope.get(sid,session.id??'',session.createdAt,session.createdAt,session.accountId,session.anchor,session.goal)) return ref;
    const results=archivedActionReviews(db,sid).slice(0,3);
    return results.length?{...ref,actionReviews:results}:ref;
  })};
}
