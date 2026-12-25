import {createHash} from 'node:crypto';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {companies} from '../src/dashboard/company-accounts.mjs';
import {openPrivateDb, privateDirectory} from '../src/runtime/private-db.mjs';

export function dashboardDirectoryForDatabase(path) {
  const workspace=dirname(path), parent=dirname(workspace);
  return basename(parent)==='companies' && companies.includes(basename(workspace)) ? dirname(parent) : workspace;
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function readWorkspace(directory, company, ledgerId, singleKey) {
  const db=openPrivateDb(directory,'dashboard.sqlite3',{readOnly:true});
  if (!db) return null;
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; BEGIN');
    if (db.prepare('PRAGMA application_id').get().application_id!==1095320644) {
      throw new Error('历史收据归属库不属于 AI-Ocean 看板');
    }
    const owner=hasTable(db,'workspace_owner') && db.prepare('SELECT company FROM workspace_owner WHERE id=1').get();
    const imported=hasTable(db,'company_history_import') && db.prepare('SELECT company FROM company_history_import LIMIT 1').get();
    if ((owner && owner.company!==company) || (imported && imported.company!==company)) {
      throw new Error('历史收据看板库的公司归属与目录不一致');
    }
    // Pre-split dashboards may predate the operation queue.
    if (!hasTable(db,'operations') || !hasTable(db,'shows')) {
      db.close();
      return null;
    }
    const show=db.prepare(`SELECT created,
      CASE WHEN octet_length(config)<=65536 THEN CASE WHEN json_valid(config) THEN config END END AS config
      FROM shows WHERE id=?`).get(ledgerId);
    if (show) show.config=JSON.parse(show.config);
    const hasRound=db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='round_id'").get();
    const manual="source='manual'"+(hasRound?' AND round_id IS NULL':'');
    const sameOperation=db.prepare(`SELECT (sid=? AND at=? AND pid=? AND expected=? AND desired=?
      AND ${manual}) AS matches FROM operations WHERE id=?`);
    const keys=db.prepare(`SELECT id,at,pid,expected,desired FROM operations WHERE ${singleKey?'id=? AND ':''}sid=? AND ${manual}
      AND expected IN (0,1) AND desired IN (0,1) AND at BETWEEN ? AND ?
      AND typeof(id)='text' AND octet_length(id) BETWEEN 1 AND 720 AND typeof(pid)='text' AND octet_length(pid) BETWEEN 1 AND 64`);
    return {db,company,show,sameOperation,keys};
  } catch (error) {
    db.close();
    throw error;
  }
}

function timestamp(value) {
  return typeof value==='string' && value.length<=64 && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/u.test(value)
    ? Date.parse(value) : NaN;
}

function withinShow(receipt, queuedAt, startedMs, closedMs, active) {
  const created=timestamp(receipt.createdAt), updated=timestamp(receipt.updatedAt);
  if (!(created>=queuedAt && created>=startedMs && created<=closedMs && updated>=created) ||
      (active && updated>closedMs)) return false;
  if (receipt.dispatchedAt==null) return ['prepared','skipped'].includes(receipt.status);
  const dispatched=timestamp(receipt.dispatchedAt);
  return dispatched>=created && dispatched<=closedMs && dispatched<=updated &&
    ['dispatched','uncertain','skipped','verified'].includes(receipt.status) &&
    (receipt.status!=='verified' || receipt.observed===receipt.newValue);
}

// A pre-link single action has no show ID. The dashboard's stored operation
// binds the original key to a show. An imported pre-split copy is the same claim.
function* matchingReceipts(source,{dashboardDirectory,ledgerId,accountId,anchor,startedMs,closedMs},active,actionKey) {
  if (dashboardDirectory==null || dashboardDirectory==='') return;
  if (!isAbsolute(dashboardDirectory)) throw new TypeError('请提供看板数据根目录的绝对路径');
  if (!Number.isSafeInteger(startedMs) || !Number.isSafeInteger(closedMs) || startedMs>closedMs ||
      !['dashboard_config','sessions','delivery_projects','actions'].every(name=>hasTable(source,name))) return;
  const owned=source.prepare(`SELECT 1 FROM dashboard_config d JOIN sessions s ON s.id=d.session_id
    WHERE d.session_id=? AND s.active=? AND s.anchor=? AND json_array_length(s.accounts)=1 AND json_type(s.accounts,'$[0]')='text'
      AND json_extract(s.accounts,'$[0]')=?`).get(ledgerId,active,anchor,accountId);
  if (!owned || !privateDirectory(dashboardDirectory)) return;

  const directories=[[dashboardDirectory,null]], workspaces=[];
  const parent=join(dashboardDirectory,'companies');
  if (privateDirectory(parent)) for (const company of companies) {
    const dir=join(parent,company);
    if (privateDirectory(dir)) directories.push([dir,company]);
  }
  try {
    for (const [directory,company] of directories) {
      const store=readWorkspace(directory,company,ledgerId,actionKey!==undefined);
      if (store) workspaces.push(store);
    }
    const copies=workspaces.filter(w=>w.show);
    if (!copies.length || copies.filter(w=>w.company).length>1) return;
    const opened=copies[0].show.created;
    if (!Number.isSafeInteger(opened) || opened>closedMs || copies.some(({show:{config,created}})=>
      created!==opened || config?.anchor!==anchor || config.accountId!==accountId ||
      (config.sampleSource!=null && config.sampleSource!=='browser') ||
      (config.projectIds!==undefined && !Array.isArray(config.projectIds)))) return;
    const columns=new Set(source.prepare("PRAGMA table_info(actions)").all().map(row=>row.name));
    const unlinked=['dashboardSessionId','roundId','evidenceScope'].filter(name=>columns.has(name))
      .map(name=>'AND a.'+name+' IS NULL').join(' ');
    const readReceipt=source.prepare(`SELECT a.rowid AS source_row,a.* FROM actions a
      JOIN sessions once_scope ON once_scope.id=a.sessionId
      JOIN delivery_projects p ON p.session_id=? AND p.account_id=a.accountId AND p.project_id=a.projectId
      WHERE a.sessionId=? AND a.actionKey=? AND a.accountId=? AND a.projectId=? AND a.field='project-switch'
        AND a.materialId='' AND a.oldValue=? AND a.newValue=? AND once_scope.anchor=?
        AND json_array_length(once_scope.accounts)=1 AND json_type(once_scope.accounts,'$[0]')='text'
        AND json_extract(once_scope.accounts,'$[0]')=a.accountId
        AND octet_length(a.reason)<=8192 AND coalesce(octet_length(a.note),0)<=8192 AND octet_length(a.fieldLabel)<=720
        AND octet_length(a.createdAt)<=64 AND coalesce(octet_length(a.dispatchedAt),0)<=64 AND octet_length(a.updatedAt)<=64
        AND octet_length(a.status)<=16 AND (a.observed IS NULL OR a.observed IN ('on','off')) ${unlinked}`);
    const params=actionKey===undefined?[ledgerId,opened,closedMs]:[actionKey,ledgerId,opened,closedMs];
    for (const [storeIndex,store] of workspaces.entries()) {
      if (!store.show) continue;
      for (const op of store.keys.iterate(...params)) {
        if (!Number.isSafeInteger(op.at) || !/^\d+$/u.test(op.pid) ||
            copies.some(w=>w.show.config.projectIds && !w.show.config.projectIds.includes(op.pid))) continue;
        // Check every other private workspace by primary key. A different show
        // or object makes the key ambiguous. Read identical copies just once.
        const ambiguousOrSeen=workspaces.some((other,index)=>{
          if (other===store) return false;
          const duplicate=other.sameOperation.get(ledgerId,op.at,op.pid,op.expected,op.desired,op.id);
          return duplicate && (!duplicate.matches || index<storeIndex);
        });
        if (ambiguousOrSeen) continue;
        const onceId='control-once-'+createHash('sha256').update(op.id).digest('hex');
        const receipt=readReceipt.get(ledgerId,onceId,op.id,accountId,op.pid,op.expected?'on':'off',
          op.desired?'on':'off',anchor);
        if (receipt && withinShow(receipt,op.at,startedMs,closedMs,active)) yield receipt;
      }
    }
  } finally {
    for (const {db} of workspaces) db.close();
  }
}

export function* historicalManualReceipts(source,scope) {
  yield* matchingReceipts(source,scope,0);
}

// Reconciliation can run before settlement. It proves the original association
// for one existing receipt, independent of whether a new dispatch is authorized.
export function matchesHistoricalManualReceipt(source,{dashboardDirectory,ledgerId,actionKey}) {
  if (!isAbsolute(dashboardDirectory) || ![ledgerId,actionKey].every(id=>
    typeof id==='string' && id.length>0 && id.trim()===id && [...id].length<=180 && !/[\p{C}]/u.test(id))) {
    throw new TypeError('请提供绝对看板目录、完整原场次及操作键');
  }
  if (!hasTable(source,'knowledge_session_meta') || !hasTable(source,'sessions')) return false;
  const row=source.prepare(`SELECT s.active,s.anchor,json_extract(s.accounts,'$[0]') AS accountId,
    m.started_ms AS startedMs,m.closed_ms AS closedMs FROM sessions s
    JOIN knowledge_session_meta m ON m.session_id=s.id WHERE s.id=? AND json_array_length(s.accounts)=1
    AND json_type(s.accounts,'$[0]')='text'`).get(ledgerId);
  if (!row || ![0,1].includes(row.active) || (row.active===1 && row.closedMs!==null)) return false;
  const scope={...row,dashboardDirectory,ledgerId,closedMs:row.active===1?Date.now():row.closedMs};
  for (const receipt of matchingReceipts(source,scope,row.active,actionKey)) {
    return receipt.actionKey===actionKey;
  }
  return false;
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))) {
  let source;
  try {
    const [sourcePath,dashboardDirectory,ledgerId,actionKey]=process.argv.slice(2);
    if (process.argv.length!==6 || !isAbsolute(sourcePath) || !isAbsolute(dashboardDirectory)) {
      throw new TypeError('请提供账本绝对路径、看板根目录绝对路径、场次 ID 及原操作键');
    }
    const directory=dirname(sourcePath);
    if (privateDirectory(directory)) source=openPrivateDb(directory,basename(sourcePath),{readOnly:true});
    if (!source) throw new Error('找不到原始场次账本');
    source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; BEGIN');
    console.log(JSON.stringify({matched:matchesHistoricalManualReceipt(source,{dashboardDirectory,ledgerId,actionKey})}));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  } finally {
    source?.close();
  }
}
