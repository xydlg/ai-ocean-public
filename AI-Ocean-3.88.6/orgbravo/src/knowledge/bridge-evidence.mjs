import { platformTime } from '../delivery/evaluate.mjs';
import { adjacentSample } from './review.mjs';

// Mirrors only the selected session in the local operating ledger. Real actions
// retain their original receipt status, independently from the shadow executor.
export const bridgeSchema = `
  CREATE TABLE IF NOT EXISTS knowledge_live_sources (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), ledger_id TEXT NOT NULL UNIQUE,
    clock_source TEXT NOT NULL, room_source TEXT NOT NULL, close_clock_source TEXT, evidence_version INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS knowledge_live_rounds (
    session_id TEXT NOT NULL REFERENCES knowledge_live_sources(session_id),
    source_row INTEGER NOT NULL, round_key TEXT NOT NULL, summary_json TEXT NOT NULL,
    observation_notes TEXT NOT NULL, has_packet INTEGER NOT NULL, PRIMARY KEY(session_id,round_key), UNIQUE(session_id,source_row)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS knowledge_live_actions (
    session_id TEXT NOT NULL REFERENCES knowledge_live_sources(session_id),
    source_row INTEGER NOT NULL, action_key TEXT NOT NULL, status TEXT NOT NULL, receipt_json TEXT NOT NULL,
    PRIMARY KEY(session_id,action_key), UNIQUE(session_id,source_row)
  ) STRICT;
`;

function hasSourceTable(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_live_sources'").get());
}

export function bridgeReview(db, sessionId) {
  if (!hasSourceTable(db)) return null;
  const source = db.prepare(`SELECT ledger_id AS ledgerId, clock_source AS clockSource,
    room_source AS roomSource, close_clock_source AS closeClockSource, evidence_version AS evidenceVersion FROM knowledge_live_sources WHERE session_id=?`).get(sessionId);
  if (!source) return null;
  const roundCount = db.prepare('SELECT COUNT(*) AS n FROM knowledge_live_rounds WHERE session_id=?').get(sessionId).n;
  const statuses = db.prepare('SELECT status,COUNT(*) AS n FROM knowledge_live_actions WHERE session_id=? GROUP BY status').all(sessionId);
  const latest = db.prepare(`SELECT round_key,summary_json FROM knowledge_live_rounds
    WHERE session_id=? ORDER BY source_row DESC LIMIT 1`).get(sessionId);
  const last = latest ? JSON.parse(latest.summary_json) : null;
  const summary = {...source,source:'live-ledger',roundCount,
    actionCount:statuses.reduce((n,row)=>n+row.n,0),
    actionsByStatus:Object.fromEntries(statuses.map(row=>[row.status,row.n])),
    lastRound:last ? {roundKey:latest.round_key,coverage:last.coverage??null,totals:last.totals??null,
      dayTotals:last.dayTotals??null,recent:last.recent??null,issues:last.issues??[]} : null};
  const manualReceipts=db.prepare(`SELECT json_extract(receipt_json,'$.actionKey') AS id,
    json_extract(receipt_json,'$.sessionId') AS receiptSessionId,json_extract(receipt_json,'$.projectId') AS projectId,
    json_extract(receipt_json,'$.updatedAt') AS updatedAt,json_extract(receipt_json,'$.newValue')='on' AS desired,
    CASE json_extract(receipt_json,'$.observed') WHEN 'on' THEN 1 WHEN 'off' THEN 0 END AS observed,status
    FROM knowledge_live_actions WHERE session_id=? AND json_extract(receipt_json,'$.authorizationSource')='manual'
    ORDER BY source_row DESC LIMIT 20`).all(sessionId);
  if (manualReceipts.length) summary.manualReceipts=manualReceipts.map(({updatedAt,...row})=>({
    ...row,at:Date.parse(updatedAt),source:'manual',roundId:null,
  }));
  const hasSettlements = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_live_settlements' AND type='table'").get();
  const closingEvidence = hasSettlements &&
    db.prepare('SELECT result_json FROM knowledge_live_settlements WHERE session_id=?').get(sessionId);
  summary.deliveryAtClose = closingEvidence ? JSON.parse(closingEvidence.result_json)
    : {outcome:'legacy_ended',platformStopVerified:false};
  const lessons = [];
  if (last?.totals?.orders != null && last.totals.spendYuan != null) {
    lessons.push({topic:'live_result',title:'回看接管以来的广告归因表现',
      finding:`末轮可信接管区间消耗 ${last.totals.spendYuan} 元，平台归因付费 ${last.totals.orders} 次。`,
      nextCheck:'核对新场采集起点、账户覆盖及回传延迟，再按相同口径比较。',
      evidence:[{kind:'live-rounds',roundKey:latest.round_key}]});
  }
  const verified = db.prepare(`SELECT receipt_json FROM knowledge_live_actions WHERE session_id=? AND status='verified'
    ORDER BY json_extract(receipt_json,'$.dispatchedAt') DESC,source_row DESC LIMIT 1`).get(sessionId);
  if (verified) {
    const action = JSON.parse(verified.receipt_json);
    lessons.push(actionLesson(db,sessionId,action));
  }
  return {summary,lessons};
}

function nearbyTarget(db,sessionId,action,at,before) {
  const {accountId,projectId,materialId}=action;
  const edition='zhiqing';
  const row=adjacentSample(db,sessionId,{accountId,edition,recordedAtMs:at},projectId,before);
  if (!row) return null;
  const evidence={kind:'observations',accountId,edition,sampleKey:row.sampleKey};
  let metrics=row.entityId ? {spendFen:row.spendFen,paidCount:row.paidCount} : null;
  if (materialId && metrics) {
    const snapshot=db.prepare(`SELECT snapshot_json FROM observations
      WHERE session_id=? AND account_id=? AND edition=? AND sample_key=?`).get(sessionId,accountId,edition,row.sampleKey);
    const ad=JSON.parse(snapshot.snapshot_json).entities.find(item=>item.id===projectId);
    metrics=ad?.materials.rows.find(item=>item.id===materialId)?.metrics;
  }
  if (metrics) {
    evidence.kind=action.materialId?'materials':'ads';
    evidence.entityId=action.projectId;
    if (action.materialId) evidence.materialId=action.materialId;
  }
  const platformMs=platformTime({...row,platformUpdates:JSON.parse(row.updates)},row.observedAtMs,row.observedAtMs);
  return {evidence,statDate:row.statDate,platformMs,observedMs:row.observedAtMs,metrics};
}

function actionLesson(db,sessionId,action) {
  const label=action.fieldLabel || action.field;
  const scope=action.taskId?'定向溢价任务 '+action.taskId:action.materialId?'素材 '+action.materialId:'项目 '+action.projectId;
  const manual=action.authorizationSource==='manual';
  const sameKey=manual || db.prepare('SELECT 1 FROM knowledge_live_actions WHERE session_id=? AND action_key=char(0)||?')
    .get(sessionId,action.actionKey);
  const lesson={topic:'live_action',title:manual?'复核最近一次已回读的人工单笔调控':'复核最近一次已回读的真实调控',
    finding:`${scope} 的${label}由 ${action.oldValue} 调至 ${action.newValue}，平台回读 ${action.observed}。`,
    nextCheck:'核对当时的操作依据、后续成熟回传及同场其他变化，再评估下场是否适用。',
    evidence:[{kind:'live-actions',actionKey:action.actionKey,...(sameKey && {receiptSessionId:action.sessionId})}]};
  if (action.taskId) {
    lesson.finding+='项目汇总不能单独反映该溢价任务的表现。';
    return lesson;
  }
  const at=Date.parse(action.dispatchedAt);
  const before=Number.isFinite(at) && nearbyTarget(db,sessionId,action,at,true);
  const after=Number.isFinite(at) && nearbyTarget(db,sessionId,action,at,false);
  if (before) lesson.evidence.push(before.evidence);
  if (after) lesson.evidence.push(after.evidence);
  const valid=sample=>sample && sample.platformMs!==null && sample.platformMs<=sample.observedMs &&
    Number.isSafeInteger(sample.metrics?.spendFen) && Number.isSafeInteger(sample.metrics?.paidCount);
  if (!valid(before) || !valid(after) || before.observedMs>=at || before.statDate!==after.statDate ||
      before.platformMs>=at || after.platformMs<=at || after.metrics.spendFen<before.metrics.spendFen ||
      after.metrics.paidCount<before.metrics.paidCount) {
    const missing=(!before?.metrics && !after?.metrics)?'动作两侧':!before?.metrics?'动作前':!after?.metrics?'动作后':'动作两侧';
    lesson.finding+=missing+'缺少指标和回传时间可比的同日对象观测。';
    return lesson;
  }
  const deltaSpendFen=after.metrics.spendFen-before.metrics.spendFen;
  const deltaPaidCount=after.metrics.paidCount-before.metrics.paidCount;
  lesson.comparison={beforeSampleKey:before.evidence.sampleKey,afterSampleKey:after.evidence.sampleKey,
    beforePlatformMs:before.platformMs,afterPlatformMs:after.platformMs,clockSource:'project-list-update',deltaSpendFen,deltaPaidCount};
  if (action.materialId) lesson.finding+='素材取同日两轮明细，回传时间来自所在项目列表。';
  lesson.finding+=`两轮读数之间，该对象累计消耗增加 ${(deltaSpendFen/100).toFixed(2)} 元，归因付费增加 ${deltaPaidCount} 次。区间覆盖了动作前后的投放，不能单独归因于这次调整。`;
  return lesson;
}

// The source ledger can add private execution grants without extending the knowledge contract.
export function publicReceipt(value,{linked=false}={}) {
  const fields=['sessionId','actionKey','accountId','projectId','materialId','field','fieldLabel',
    'oldValue','newValue','reason','status','observed','note','createdAt','dispatchedAt','updatedAt','roundId',
    ...(linked?['taskId','dashboardSessionId','authorizationSource']:[])];
  return Object.fromEntries(fields.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]));
}

export function bridgeEvidence(db, {sessionId,kind,limit=30,cursor=null,...filters}) {
  const actions = kind === 'live-actions';
  if (!actions && kind !== 'live-rounds') throw new TypeError('未知的实盘证据类型');
  const keyName = actions ? 'actionKey' : 'roundKey';
  const key = filters[keyName];
  const parent = filters.receiptSessionId;
  if (Object.keys(filters).some(name=>name!==keyName && !(actions && name==='receiptSessionId')) ||
      [key,parent].some(value=>value!==undefined && (typeof value!=='string'||!value))) {
    throw new TypeError('实盘证据筛选字段无效');
  }
  const scope = JSON.stringify([sessionId,kind,key??null,...(parent?[parent]:[])]);
  if (!Number.isInteger(limit) || limit<1 || limit>100 ||
      (cursor!==null && (cursor.scope!==scope || !Number.isSafeInteger(cursor.after) || cursor.after<1))) {
    throw new TypeError('实盘证据分页参数无效');
  }
  const response = {sessionId,kind,rows:[],nextCursor:null};
  if (!hasSourceTable(db)) return response;
  const table = actions ? 'knowledge_live_actions' : 'knowledge_live_rounds';
  const keyClause = !key?'':actions?' AND action_key IN (?,char(0)||?)':' AND round_key=?';
  const query = `SELECT * FROM ${table} WHERE session_id=? AND source_row>?${keyClause}
    ${parent?" AND json_extract(receipt_json,'$.sessionId')=?":''}
    ORDER BY source_row LIMIT ?`;
  const rows = db.prepare(query).all(sessionId,cursor?.after??0,...(key?(actions?[key,key]:[key]):[]),...(parent?[parent]:[]),limit+1);
  response.rows = rows.slice(0,limit).map(row => actions ? {...publicReceipt(JSON.parse(row.receipt_json),{linked:true}),source:'live-ledger'}
    : {roundKey:row.round_key,summary:JSON.parse(row.summary_json),observationNotes:JSON.parse(row.observation_notes),source:'live-ledger'});
  if (rows.length>limit) response.nextCursor = {scope,after:rows[limit-1].source_row};
  return response;
}
