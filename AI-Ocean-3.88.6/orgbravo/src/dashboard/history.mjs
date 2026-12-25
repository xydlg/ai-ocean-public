// Read the monitor's existing ledger directly. Calling its normal Python open_db()
// would create tables and upgrade an old ledger when the operator only wants to view it.
import { dashboardKnowledge } from './knowledge.mjs';
import { dateValue } from '../observation/api-daily.mjs';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const prefix = 'legacy:';
const maxRounds = 120;
const id = value => typeof value === 'string' && /^\d{1,180}$/.test(value);
const number = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const display = (v, n=220) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,n) : '';
const asSwitch = value => value === true || value === 'on' ? true : value === false || value === 'off' ? false : null;
const json = value => { try { return JSON.parse(value); } catch { return null; } };
const asArray = value => Array.isArray(value) ? value : [];
function validDay(value) {
  if (typeof value!=='string') return false;
  try { dateValue(value); return true; } catch { return false; }
}
const zonedTime = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
function textDate(value) {
  const match = typeof value==='string' && zonedTime.exec(value);
  if (!match || !validDay(match[1])) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}
const allowed = sid => typeof sid==='string' && sid.length > 0 && !sid.startsWith('desk-') && !sid.startsWith('control-once-');
function fen(value) {
  if (typeof value !== 'number' || !/^\d+(\.\d{1,2})?$/.test(String(value))) return null;
  const [whole,fraction=''] = String(value).split('.');
  return number(Number(whole + fraction.padEnd(2,'0')));
}
function read(fallback, fn) {
  const path = join(process.env.CODEX_HOME || join(homedir(),'.codex'),'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
  if (!existsSync(path)) return fallback;
  const db = new DatabaseSync(path,{ readOnly:true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=750; BEGIN');
    const schema = new Map();
    for (const table of ['sessions','rounds','knowledge_session_meta','knowledge_packets','actions']) {
      const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
      if (exists) schema.set(table,new Set(db.prepare('PRAGMA table_info('+table+')').all().map(row=>row.name)));
    }
    const has = (table,...cols) => cols.every(col=>schema.get(table)?.has(col));
    return has('sessions','id') ? fn(db,has) : fallback;
  } finally { db.close(); }
}
function summaryTime(accounts) {
  const stamps = accounts.map(a=>textDate(a.capturedAt)).filter(n=>n!==null);
  return stamps.length ? Math.max(...stamps) : null;
}
function show(db,has,row) {
  const accounts = asArray(json(row.accounts)).filter(id);
  const meta = has('knowledge_session_meta','session_id') ? db.prepare(
    'SELECT * FROM knowledge_session_meta WHERE session_id=?').get(row.id) : null;
  const recordedAt = number(meta?.started_ms);
  let createdAt = recordedAt;
  if (createdAt == null && has('rounds','session_id','result')) {
    // The earlier ledger only retained capture timestamps, not a session creation time.
    const rows = db.prepare('SELECT CASE WHEN length(result)<=4194304 THEN result END AS result FROM rounds WHERE session_id=? ORDER BY rowid LIMIT 5').iterate(row.id);
    for (const record of rows) {
      const valid = asArray(json(record.result)?.accounts).filter(account=>accounts.includes(account?.accountId));
      const times = valid.map(a=>textDate(a.capturedAt)).filter(v=>v!==null);
      if (times.length) { createdAt = Math.min(...times); break; }
    }
  }
  return {id:prefix+row.id, anchor:display(row.anchor), accountId:accounts.join(', '),accountIds:accounts,
    status:'stopped', mode:'observe', historical:true, ledgerActive:row.active===1,
    createdAt, createdAtSource:recordedAt!==null?'recorded':'first_capture',
    timeZone:display(row.zone,80) || null, goal:display(meta?.goal),
    firstOrderCostFen:number(row.first_cents), projectIds:[], allowEnable:false, allowPause:false };
}
export function historicalSessions({limit=50,excludeIds=[],accountIds}={}) {
  const max = Number.isSafeInteger(limit) ? Math.max(0,Math.min(200,limit)) : 50;
  const excluded = Array.from(excludeIds, value=>String(value).replace(/^legacy:/,''));
  return read([], (db,has)=>{
    const params=[JSON.stringify(excluded)];
    let scope='';
    if (accountIds!==undefined) {
      if (!has('sessions','accounts')) return [];
      const valid="CASE WHEN json_valid(accounts) THEN accounts ELSE '[]' END";
      scope=`AND json_type(${valid})='array' AND json_array_length(${valid})>0
        AND NOT EXISTS (SELECT 1 FROM json_each(${valid}) WHERE type<>'text' OR value NOT IN (SELECT value FROM json_each(?)))`;
      params.push(JSON.stringify(Array.from(accountIds).filter(id)));
    }
    return db.prepare(`SELECT * FROM sessions
      WHERE id NOT GLOB 'desk-*' AND id NOT GLOB 'control-once-*' AND id NOT IN (SELECT value FROM json_each(?))
      ${scope} ORDER BY rowid DESC LIMIT ?`).all(...params,max).map(row=>show(db,has,row));
  });
}

const funnelFields = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率'];
const metric = m => ({spendFen:fen(m?.spendYuan),paid:number(m?.orders),impressions:number(m?.impressions),clicks:number(m?.clicks)});
function material(m) {
  return {id:m.id, name:display(m.name),status:display(m.status) || null,enabled:asSwitch(m.switchOn),
    spendFen:fen(m.spend), paid:number(m.pay),impressions:number(m.impr),clicks:number(m.clicks)};
}
function details(db,has,sid,rid,accounts) {
  const packet = has('knowledge_packets','session_id','round_id','reports_json') ?
    db.prepare('SELECT CASE WHEN length(reports_json)<=8388608 THEN reports_json END AS packet FROM knowledge_packets WHERE session_id=? AND round_id=?').get(sid,rid) : null;
  const source = new Map();
  for (const a of asArray(json(packet?.packet))) {
    if (!accounts.some(known=>known.accountId===a?.accountId)) continue;
    for (const p of asArray(a.projects)) if (id(p?.id)) source.set(a.accountId+'/'+p.id,p);
  }
  return accounts.flatMap(a=>asArray(a.projects).filter(p=>id(p?.id)).map(p=>{
    const raw = source.get(a.accountId+'/'+p.id);
    const funnel = Object.fromEntries(funnelFields.filter(k=>Number.isFinite(raw?.funnel?.[k]) && raw.funnel[k]>=0).map(k=>[k,raw.funnel[k]]));
    return {id:p.id,accountId:a.accountId,name:display(p.name)||p.id,enabled:asSwitch(p.switchOn),status:display(raw?.status)||null,
      ...metric(p.dayTotals),budget:display(raw?.budget)||null,bid:display(raw?.bid)||null,
      materialCount:number(raw?.materialCount),materialsRecorded:Array.isArray(raw?.materials),
      materials:asArray(raw?.materials).filter(m=>m && (id(m.id)||(m.id===null && m.name==='直播间画面'))
        && (m.projectId===undefined || m.projectId===p.id) && (m.accountId===undefined || m.accountId===a.accountId)).map(material),
      funnel:Object.keys(funnel).length?funnel:null};
  }));
}
function platformClock(accounts,complete) {
  const unknown = {platformTime:null,platformAt:null};
  if (!complete) return unknown;
  let first,last;
  for (const {updatedAt} of accounts) {
    const at = textDate(updatedAt);
    if (at===null) return unknown;
    // Python's isoformat can distinguish two receipts inside one JS millisecond.
    const fraction = /\.(\d+)/u.exec(updatedAt)?.[1] ?? '';
    const time = {at, remainder:fraction.slice(3).replace(/0+$/u,''), label:updatedAt};
    if (!first || at<first.at || (at===first.at && time.remainder<first.remainder)) first=time;
    if (!last || at>last.at || (at===last.at && time.remainder>last.remainder)) last=time;
  }
  if (first.at===last.at && first.remainder===last.remainder) return {platformTime:first.label,platformAt:first.at};
  return {platformTime:first.label+' 至 '+last.label,platformAt:null};
}
function round(db,has,sid,session,record,includeDetails) {
  const body = json(record.result);
  const source = asArray(body?.accounts);
  const accounts = source.filter(a=>session.accountIds.includes(a?.accountId));
  const complete = accounts.length > 0 && source.length === accounts.length &&
    accounts.length === session.accountIds.length && new Set(accounts.map(a=>a.accountId)).size === accounts.length &&
    accounts.every(a=>a.status!=='error');
  const dates = new Set(accounts.map(a=>a.day));
  const validDates = [...dates].filter(validDay);
  // The ledger aggregates only accounts on the same day. Older saved totals may lack day labels.
  const hasTotals = complete && validDates.length<=1;
  const totals = metric(hasTotals ? body.dayTotals : null);
  const result = { id:record.round_id,at:summaryTime(accounts), ...platformClock(accounts,complete),
    statDate:complete && dates.size===1 ? validDates[0]??null : null, ...totals,
    deltaSpendFen:hasTotals?fen(body?.totals?.spendYuan):null,deltaPaid:hasTotals?number(body?.totals?.orders):null,
    projectCount:accounts.reduce((n,a)=>n+asArray(a.projects).length,0),analysisStatus:'none'};
  if (!complete || totals.spendFen===null) {
    result.error = '历史采样数据不完整，无法核实本轮各户合计';
  }
  if (includeDetails==='always' || (includeDetails==='firstValid' && !result.error)) {
    result.projects = details(db,has,sid,record.round_id,accounts);
  }
  return result;
}
const actionTitles = {'project-switch':'项目开关','material-switch':'素材开关',budget:'项目预算',bid:'项目出价',
  'premium-task-percent':'定向溢价增幅','premium-task-switch':'定向溢价开关'};
function actionRows(db,has,sid,session) {
  if (!has('actions','sessionId','projectId','accountId','field')) return [];
  const columns=['accountId','projectId','field','status','oldValue','newValue','observed','updatedAt','createdAt','materialId','roundId']
    .filter(name=>has('actions',name)).join(',');
  const rows = db.prepare(`SELECT rowid AS idx,${columns} FROM actions WHERE sessionId=?
    AND typeof(accountId)='text' AND accountId IN (SELECT value FROM json_each(?))
    AND field IN (SELECT value FROM json_each(?)) AND typeof(projectId)='text' AND length(projectId) BETWEEN 1 AND 180
    AND instr(projectId,char(0))=0 AND projectId NOT GLOB '*[^0-9]*' ORDER BY rowid DESC LIMIT 120`)
    .all(sid,JSON.stringify(session.accountIds),JSON.stringify(Object.keys(actionTitles)));
  return rows.map(a=>{
    const isSwitch = a.field.endsWith('-switch');
    const safeValue = v=>isSwitch ? asSwitch(v) : typeof v==='string' && /^\d{1,15}(?:\.\d{1,2})?$/.test(v)?v:null;
    const status = ['verified','prepared','dispatched','skipped','uncertain'].includes(a.status)?a.status:'unknown';
    const oldValue=safeValue(a.oldValue),newValue=safeValue(a.newValue),observedValue=safeValue(a.observed);
    return {id:'legacy-action-'+a.idx, at:textDate(a.updatedAt)??textDate(a.createdAt), accountId:a.accountId,projectId:a.projectId,
      field:a.field,fieldLabel:actionTitles[a.field],source:'historical',historical:true,status,
      targetId:id(a.materialId)||a.materialId==='live'?a.materialId:null,oldValue,newValue,observedValue,
      expected:isSwitch?oldValue:null,desired:isSwitch?newValue:null,observed:isSwitch?observedValue:null,
      note:actionTitles[a.field]+' · 历史收据',roundId:display(a.roundId) || null};
  });
}

function lookup(legacy, accountIds, fn) {
  if (typeof legacy!=='string' || !legacy.startsWith(prefix) || !allowed(legacy.slice(prefix.length))) return null;
  const sid = legacy.slice(prefix.length);
  return read(null,(db,has)=>{
    const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(sid);
    if (!row) return null;
    if (accountIds!==undefined) {
      const allowedIds=new Set(accountIds), ids=json(row.accounts);
      if (!Array.isArray(ids) || !ids.length || !ids.every(value=>id(value) && allowedIds.has(value))) return null;
    }
    return fn(db,has,sid,show(db,has,row));
  });
}
const roundsColumns = 'round_id, CASE WHEN length(result)<=4194304 THEN result END AS result';
export function historicalState(legacy,{accountIds}={}) {
  return lookup(legacy,accountIds,(db,has,sid,session)=>{
    const rounds = [];
    if (has('rounds','session_id','round_id','result')) {
      let detailed = false;
      for (const row of db.prepare('SELECT '+roundsColumns+' FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT ?').iterate(sid,maxRounds)) {
        const item = round(db,has,sid,session,row,detailed?null:'firstValid');
        if (item.projects) detailed=true;
        rounds.push(item);
      }
    }
    return {session,rounds,decisions:[],actions:actionRows(db,has,sid,session),
      knowledge:session.accountIds.length===1 ? dashboardKnowledge(session) : null};
  });
}
export function historicalRound(legacy,roundId,{accountIds}={}) {
  return lookup(legacy,accountIds,(db,has,sid,session)=>{
    if (typeof roundId!=='string' || !has('rounds','session_id','round_id','result')) return null;
    const row = db.prepare('SELECT '+roundsColumns+' FROM rounds WHERE session_id=? AND round_id=?').get(sid,roundId);
    return row ? round(db,has,sid,session,row,'always') : null;
  });
}
