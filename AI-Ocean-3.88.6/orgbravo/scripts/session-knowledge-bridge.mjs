import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createSession, openStore, recordObservation, transaction } from '../src/runtime/store.mjs';
import {publicReceipt} from '../src/knowledge/bridge-evidence.mjs';
import {sharedReviewAt} from '../src/knowledge/shared-versions.mjs';
import {safeBusinessInput} from '../src/knowledge/business-privacy.mjs';
import { captureOpening, saveReview } from '../src/knowledge/library.mjs';
import { historicalManualReceipts } from './dashboard-manual-history.mjs';

function tableExists(db,name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

// Page only IDs and fetch each original report separately. A packet may be large.
function* ledgerRows(source,table,column,id,after=0) {
  const ceiling = source.prepare(`SELECT MAX(rowid) AS last FROM ${table} WHERE ${column}=?`).get(id).last;
  const query = source.prepare(`SELECT rowid AS source_row,* FROM ${table}
    WHERE ${column}=? AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`);
  while (after<ceiling) {
    const rows=query.all(id,after,ceiling,table==='rounds' ? 1 : 100);
    if (!rows.length) break;
    after=rows.at(-1).source_row;
    yield* rows;
  }
}

function bump(db,sessionId) {
  db.prepare('UPDATE knowledge_live_sources SET evidence_version=evidence_version+1 WHERE session_id=?').run(sessionId);
}

function saveRound(db, row, packet, sessionId, accountIds) {
  const notes = [];
  if (!packet) notes.push({detail:'历史轮次仅留存项目汇总，未保存原始素材'});
  else for (const raw of JSON.parse(packet.reports_json)) {
    if (!accountIds.has(raw.accountId)) throw new Error('轮次数据中出现未绑定的账户');
    try {
      recordObservation(db,{sessionId,accountId:raw.accountId,edition:'zhiqing',sampleKey:row.round_id,
        observedAt:raw.capturedAt,raw},{deferClosedReview:true});
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      notes.push({accountId:raw.accountId,detail:'素材或广告明细未入统一快照',reason:error.message});
    }
  }
  transaction(db,()=>{
    const result=db.prepare(`INSERT INTO knowledge_live_rounds
      (session_id,source_row,round_key,summary_json,observation_notes,has_packet) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session_id,round_key) DO UPDATE SET observation_notes=excluded.observation_notes, has_packet=1
      WHERE knowledge_live_rounds.has_packet=0 AND excluded.has_packet=1`)
      .run(sessionId,row.source_row,row.round_id,row.result,JSON.stringify(notes),Number(Boolean(packet)));
    if (result.changes) bump(db,sessionId);
  });
}

function importRounds(db,source,id,sessionId,accountIds) {
  const readPacket = tableExists(source,'knowledge_packets') &&
    source.prepare('SELECT reports_json FROM knowledge_packets WHERE session_id=? AND round_id=?');
  // Recover an older summary if the original, digest-verified packet has since been replayed.
  if (readPacket) {
    const oldRow=source.prepare('SELECT rowid AS source_row,* FROM rounds WHERE session_id=? AND round_id=?');
    let after=0;
    const missing=db.prepare(`SELECT source_row,round_key FROM knowledge_live_rounds
      WHERE session_id=? AND has_packet=0 AND source_row>? ORDER BY source_row LIMIT 100`);
    for (let rows; (rows=missing.all(sessionId,after)).length; after=rows.at(-1).source_row) {
      for (const row of rows) {
        const packet=readPacket.get(id,row.round_key);
        if (packet) saveRound(db,oldRow.get(id,row.round_key),packet,sessionId,accountIds);
      }
    }
  }
  const last = db.prepare('SELECT COALESCE(MAX(source_row),0) AS n FROM knowledge_live_rounds WHERE session_id=?').get(sessionId).n;
  for (const row of ledgerRows(source,'rounds','session_id',id,last)) {
    saveRound(db,row,readPacket && readPacket.get(id,row.round_id),sessionId,accountIds);
  }
}

function* actionRows(source,id,{accountId,anchor,...history}) {
  yield* ledgerRows(source,'actions','sessionId',id);
  if (!accountId || !tableExists(source,'dashboard_config') || !tableExists(source,'delivery_projects') ||
      !source.prepare('SELECT 1 FROM dashboard_config WHERE session_id=?').get(id)) return;
  if (source.prepare("SELECT 1 FROM pragma_table_info('actions') WHERE name='dashboardSessionId'").get()) {
    const owned=source.prepare(`SELECT 1 FROM delivery_projects p JOIN sessions s ON s.id=?
      WHERE p.session_id=? AND p.account_id=? AND p.project_id=? AND s.anchor=?
        AND json_array_length(s.accounts)=1 AND json_extract(s.accounts,'$[0]')=p.account_id`);
    for (const row of ledgerRows(source,'actions','dashboardSessionId',id)) {
      const onceId='control-once-'+createHash('sha256').update(row.actionKey).digest('hex');
      if (row.sessionId!==onceId || row.accountId!==accountId || row.field!=='project-switch' ||
          row.materialId!=='' || row.roundId!=null || row.evidenceScope!=null ||
          !owned.get(onceId,id,accountId,row.projectId,anchor)) continue;
      yield row;
    }
  }
  yield* historicalManualReceipts(source,{ledgerId:id,accountId,anchor,...history});
}

function importActions(db,source,id,sessionId,accounts,context) {
  if (!tableExists(source,'actions')) return 0;
  let latestUpdate=0;
  const occupied=db.prepare('SELECT 1 FROM knowledge_live_actions WHERE session_id=? AND action_key=? AND source_row<>?');
  const upsert=db.prepare(`INSERT INTO knowledge_live_actions VALUES(?,?,?,?,?)
    ON CONFLICT(session_id,source_row) DO UPDATE SET status=excluded.status,receipt_json=excluded.receipt_json
    WHERE knowledge_live_actions.receipt_json<>excluded.receipt_json AND
      json_extract(knowledge_live_actions.receipt_json,'$.updatedAt')<=json_extract(excluded.receipt_json,'$.updatedAt')
      AND CASE knowledge_live_actions.status
        WHEN 'verified' THEN excluded.status='verified'
        WHEN 'skipped' THEN excluded.status='skipped'
        WHEN 'uncertain' THEN excluded.status IN ('uncertain','verified','skipped')
        WHEN 'dispatched' THEN excluded.status<>'prepared'
        ELSE 1 END`);
  for (const row of actionRows(source,id,context)) {
    const {source_row}=row;
    const receipt=publicReceipt(row);
    if (!accounts.has(receipt.accountId)) throw new Error('收据归属与本场账户范围冲突');
    if (receipt.sessionId!==id) {
      receipt.dashboardSessionId=id;
      receipt.authorizationSource='manual';
    }
    if (receipt.field.startsWith('premium-task-')) {
      receipt.taskId=receipt.materialId;
      receipt.materialId='';
    }
    const at=Date.parse(receipt.updatedAt);
    if (!Number.isSafeInteger(at)) throw new Error('收据更新时间无效');
    latestUpdate=Math.max(latestUpdate,at);
    transaction(db,()=>{
      // A scene and a single-action parent can have the same business key. NUL
      // cannot occur in a CLI argument. The public receipt always keeps the original key.
      const key=occupied.get(sessionId,receipt.actionKey,source_row) ? '\0'+receipt.actionKey : receipt.actionKey;
      const updated=upsert.run(sessionId,source_row,key,receipt.status,JSON.stringify(receipt));
      if (updated.changes) bump(db,sessionId);
    });
  }
  return latestUpdate;
}

export function syncLiveKnowledge({sourcePath,storePath,ledgerId,dashboardDirectory}) {
  if (!ledgerId || resolve(sourcePath)===resolve(storePath)) throw new TypeError('请指定独立的场次账本、知识库和场次');
  const source=new DatabaseSync(sourcePath,{readOnly:true});
  let db;
  try {
    source.exec('PRAGMA busy_timeout=5000');
    const row=source.prepare(`SELECT s.anchor,s.accounts,s.zone,s.active,m.goal,m.room_id,m.started_ms,m.closed_ms,m.clock_source
      FROM sessions s JOIN knowledge_session_meta m ON m.session_id=s.id WHERE s.id=?`).get(ledgerId);
    if (!row) throw new Error('场次没有知识库接入信息，请从场次组件运行同步');
    const endClock=tableExists(source,'knowledge_close_clocks') &&
      source.prepare('SELECT clock_source FROM knowledge_close_clocks WHERE session_id=?').get(ledgerId)?.clock_source;
    const accounts=JSON.parse(row.accounts);
    const sessionId='live-'+ledgerId;
    const scopeHash=createHash('sha256').update(JSON.stringify([row.anchor,[...accounts].sort()])).digest('hex');
    const roomId=row.room_id ?? 'local-scope-'+scopeHash;
    mkdirSync(dirname(resolve(storePath)),{recursive:true,mode:0o700});
    db=openStore(storePath);
    createSession(db,{id:sessionId,roomId,anchor:row.anchor,goal:row.goal,timeZone:row.zone,startedAtMs:row.started_ms,
      mode:'readonly',accounts:accounts.map(accountId=>({accountId,edition:'zhiqing'}))});
    const references=transaction(db,()=>{
      db.prepare(`INSERT INTO knowledge_live_sources(session_id,ledger_id,clock_source,room_source,close_clock_source) VALUES(?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET close_clock_source=COALESCE(knowledge_live_sources.close_clock_source,excluded.close_clock_source)`)
        .run(sessionId,ledgerId,row.clock_source,row.room_id===null?'synthetic-account-scope':'operator-room-id',
          row.active?null:(endClock || 'legacy-unspecified'));
      const dashboardAccount = ledgerId.startsWith('desk-') && accounts.length === 1 ? accounts[0] : undefined;
      const refs=captureOpening(db,sessionId,{liveAccountId:dashboardAccount});
      db.prepare("UPDATE sessions SET status='running' WHERE id=? AND status='preparing'").run(sessionId);
      return refs;
    });
    if (row.active) return {status:'ready',sessionId,references};
    if (!Number.isSafeInteger(row.closed_ms)) throw new Error('本场缺少稳定收场时间');
    const accountIds=new Set(accounts);
    importRounds(db,source,ledgerId,sessionId,accountIds);
    const latestUpdate=importActions(db,source,ledgerId,sessionId,accountIds,{
      accountId:accounts.length===1?accounts[0]:null,anchor:row.anchor,startedMs:row.started_ms,
      closedMs:row.closed_ms,dashboardDirectory,
    });
    const closingEvidence=tableExists(source,'delivery_lifecycle')
      ? source.prepare('SELECT result_json FROM delivery_lifecycle WHERE session_id=?').get(ledgerId)?.result_json
      : null;
    const review=transaction(db,()=>{
      if (closingEvidence) {
        db.exec(`CREATE TABLE IF NOT EXISTS knowledge_live_settlements (
          session_id TEXT PRIMARY KEY REFERENCES knowledge_live_sources(session_id), result_json TEXT NOT NULL
        ) STRICT`);
        db.prepare('INSERT INTO knowledge_live_settlements VALUES(?,?) ON CONFLICT(session_id) DO NOTHING')
          .run(sessionId,closingEvidence);
      }
      const previous=db.prepare('SELECT 1 FROM session_reviews WHERE session_id=? LIMIT 1').get(sessionId);
      db.prepare("UPDATE sessions SET status='closed' WHERE id=?").run(sessionId);
      // A late finalized receipt cannot be known at an earlier opening.
      return saveReview(db,sessionId,previous ? Date.now() : Math.max(row.closed_ms,latestUpdate));
    });
    const shared=sharedReviewAt(db,sessionId,review.revision,{includeEmpty:true});
    const {revision,recordedAtMs,summary,lessons}=shared;
    // Local handoff proof is available to the closing operator. It isn't part of a later
    // opening reference. Only fields from the established settlement contract are relayed.
    const raw=review.summary.liveLedger?.deliveryAtClose;
    if(raw && summary.liveLedger) {
      const pick=(o,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(o,k)).map(k=>[k,o[k]]));
      const proof=pick(raw,['outcome','reason','platformStopVerified']);
      if(Array.isArray(raw.accounts))proof.accounts=raw.accounts.map(a=>pick(a,['accountId','projectCount','completeReadback','freshReadback',
        'readbackAfterActions','revision','pendingProjectIds','readbackAt','evidence','projectSwitches','unlistedProjectIds','verified']));
      if(Array.isArray(raw.pendingActions))proof.pendingActions=raw.pendingActions.map(a=>pick(a,['sessionId','actionKey','projectId','status','accountId']));
      summary.liveLedger.deliveryAtClose=safeBusinessInput(proof);
    }
    return {status:'reviewed',sessionId,revision,recordedAtMs,summary,lessons};
  } finally {
    source.close();
    db?.close();
  }
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))) {
  process.umask(0o077);
  const [sourcePath,storePath,ledgerId,dashboardDirectory]=process.argv.slice(2);
  try { console.log(JSON.stringify(syncLiveKnowledge({sourcePath,storePath,ledgerId,dashboardDirectory}))); }
  catch (error) { console.error(error.message); process.exitCode=1; }
}
