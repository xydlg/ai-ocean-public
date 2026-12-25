import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {isId} from './managed-action-policy.mjs';

const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
export const assetDay=at=>day.format(at);
const millis=at=>Number.isSafeInteger(at) && at>=0;
const no=text=>{throw Object.assign(new Error(text),{status:409});};
const unique=(rows,predicate)=>{const found=Array.isArray(rows)?rows.filter(predicate):[];return found.length===1?found[0]:null;};
const boundRow=(r,accountId,projectId)=>r && (r.accountId===undefined || r.accountId===accountId) &&
  (r.advertiserId===undefined || r.advertiserId===accountId) && (r.projectId===undefined || r.projectId===projectId) &&
  (r.edition===undefined || ['standard','zhiqing','智擎版'].includes(r.edition)) && r.entityType!=='unit' && !Object.hasOwn(r,'taskId');
const boundVideo=(r,accountId,projectId,materialId)=>boundRow(r,accountId,projectId) &&
  (r.materialId===undefined || r.materialId===materialId);

// Called only with service-built actions. Evidence never grants a direction or a new object.
export function checkAssetIdentity(scope,a,kinds) {
  if (!a || !kinds.includes(a.kind) || a.edition!=='standard' || !isId(a.accountId) || a.accountId!==scope.accountId ||
      !isId(a.projectId) || (scope.projectId!==undefined && a.projectId!==scope.projectId) || !millis(scope.now))
    no('动作未绑定本户智擎项目或核验时刻');
  const material=a.kind==='materialSwitch';
  if (!isId(a[material?'materialId':'taskId']) || Object.hasOwn(a,material?'taskId':'materialId'))
    no('须绑定同一父项目下唯一的素材或定向任务 ID，不可混用');
  if (a.kind!=='premiumRate' && (typeof a.expectedEnabled!=='boolean' || typeof a.targetEnabled!=='boolean' ||
      a.expectedEnabled===a.targetEnabled)) no('须明确不同的开关原值与目标值');
}

// Bind to the currently registered show and the original completed browser sample.
// A newer repeated read may keep the proposal alive only when both source digests and
// the server's *original* valid evidence window still match; it never extends the lifetime.
export function assetRoundScope(db,scope) {
  const owner=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  const show=db.prepare('SELECT config,revision,status,blocked FROM shows WHERE id=?').get(scope.sessionId);
  const cfg=show && JSON.parse(show.config);
  if (!owner || !cfg || cfg.planAiMember!==true || cfg.planId!==scope.planId || cfg.accountId!==scope.accountId ||
      (cfg.company!=null && cfg.company!==owner) || !Number.isSafeInteger(scope.revision) || show.revision!==scope.revision ||
      show.blocked || show.status!=='running' || cfg.aiOff===true || !millis(scope.now))
    no('当前排期、本户场次、授权版本或归属已变化');
  const columns="id,rev,at,packet IS NOT NULL AS staged,json_extract(summary,'$.evidenceRoundId') AS origin,"+
    "json_extract(summary,'$.browserEvidenceDigest') AS digest,json_extract(data,'$.accountId') AS account,"+
    "json_extract(data,'$.company') AS company";
  const current=db.prepare('SELECT '+columns+' FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1').get(scope.sessionId);
  const origin=db.prepare('SELECT '+columns+' FROM samples WHERE sid=? AND id=?').get(scope.sessionId,scope.roundId);
  for (const row of [origin,current]) {
    if (!row || row.rev!==scope.revision || row.staged || row.company!==owner || row.account!==scope.accountId ||
        !millis(row.at) || row.at>scope.now || scope.now-row.at>=evidenceLifetimeMs) no('本户决策轮次未完成、过期或归属已变化');
  }
  if (current.id!==origin.id && (!origin.origin || origin.origin!==current.origin || !origin.digest || origin.digest!==current.digest))
    no('新的浏览器观测已取代原轮次');
  return {owner,origin,cfg};
}

const refusal=/审核|违规|封禁|删除|下架|无权|欠费|过期|拒绝|限制|失效/u;
function observedStopReason(m) {
  const raw=(typeof m.status==='string'?m.status:'').trim();
  if (refusal.test(raw) || (m.stopReason && refusal.test(m.stopReason))) no('素材状态存在审核或投放限制，恢复交人工核对');
  // A label stating only the field's current boolean value cannot explain a stop.
  const reason=m.stopReason??/^(?:停投|关停|暂停)原因\s*[:：]\s*(.{1,160})$/u.exec(raw)?.[1] ??
    (/^(?:运营|用户|人工|手动)(?:手动)?(?:关闭|暂停|停投)$/u.test(raw)?raw:null);
  return reason && !/^(?:已?暂停|已?关闭|已?关停|未投放|停投|未知|其他|[-–—])$/u.test(reason) ? reason : null;
}

function verifiedPause(db,scope,a,before) {
  // Only a verified, actually clicked pause in this live show can supply a
  // recorded cause. An unchanged/skipped/reconciled-without-click receipt cannot.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_actions'").get()) return null;
  const latest=db.prepare(`SELECT m.id,m.direction,m.status,m.clicked,m.observed,m.updated_at,
    json_extract(p.action,'$.reason') AS reason FROM managed_actions m
    JOIN managed_action_proposals p ON p.id=m.proposal_id AND p.sid=m.sid AND p.plan_id=m.plan_id
    WHERE m.plan_id=? AND m.sid=? AND m.account_id=? AND m.project_id=? AND m.child_id=? AND m.kind='materialSwitch'
      AND (m.dispatched_at IS NOT NULL OR m.status IN ('running','uncertain','verified','unchanged'))
    ORDER BY m.updated_at DESC,m.rowid DESC LIMIT 1`).get(scope.planId,scope.sessionId,scope.accountId,a.projectId,a.materialId);
  if (latest?.direction!=='pause' || latest.status!=='verified' || latest.clicked!==1 || latest.observed!=='false' ||
      !millis(latest.updated_at) || latest.updated_at>before || typeof latest.reason!=='string' || !latest.reason.trim()) return null;
  const company=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  const since=db.prepare(`SELECT id,rev,at,data,packet IS NOT NULL AS staged FROM samples WHERE sid=? AND at>=? AND at<=?
    ORDER BY at,rowid LIMIT 41`).iterate(scope.sessionId,latest.updated_at,before);
  let n=0;
  try {
    // A later observed re-enable, a sampling gap, or too long an untraceable
    // history breaks attribution to this receipt. A current on-page reason
    // can still be independently used instead.
    if (scope.now-latest.updated_at>evidenceLifetimeMs) return null;
    for (const row of since) {
      if (++n>40) return null;
      materialPoint(row,scope,a,company);
    }
  } catch {return null;}
  return {reason:latest.reason.trim().slice(0,200),receipt:latest.id};
}

function materialPoint(row,scope,a,owner,full=JSON.parse(row.data)) {
  const group=full.browserEditions?.standard, currentDay=assetDay(scope.now);
  if (row.rev!==scope.revision || row.staged || !millis(row.at) || row.at>scope.now || full.accountId!==a.accountId ||
      full.company!==owner || full.error || full.source==='oceanengine-api' || full.metricsEdition!=='standard' ||
      !group || group.error || group.status!=='ok' || !['baseline','ok','unchanged'].includes(group.ledgerStatus??full.collectionStatus) ||
      group.statDate!==currentDay || !millis(group.platformAt) || assetDay(group.platformAt)!==currentDay ||
      !millis(group.capturedAt) || group.platformAt>group.capturedAt || group.capturedAt>row.at ||
      scope.now-group.platformAt>evidenceLifetimeMs || (full.sampledAt!=null && (!millis(full.sampledAt) || full.sampledAt>group.capturedAt)))
    no('目标素材缺少同日新鲜、有效的智擎浏览器观测');
  const list=Array.isArray(group.projects)?group.projects:full.projects;
  const p=unique(list,it=>it.id===a.projectId);
  if (!boundRow(p,a.accountId,a.projectId)) no('原始素材的父项目缺失、重复或标注了别的户号或版别');
  const rawRows=p?.materials?.filter(it=>it.id===a.materialId)??[];
  const targeted=p?.controlMaterials?.filter(it=>it.materialId===a.materialId)??[];
  if (rawRows.length>1 || targeted.length>1) no('目标素材的同父原始行或补证重复');
  const extra=targeted.length && cleanSupplement({...targeted[0],observed:targeted[0].enabled},a,currentDay,group.platformTime);
  if (targeted.length && !extra) no('素材补证的户号、父项目、平台时刻或实测值不符');
  const ordinary=rawRows[0];
  if (ordinary && !boundVideo(ordinary,a.accountId,a.projectId,a.materialId)) no('原始素材行的户号、父项目或子对象类型相互矛盾');
  if (extra && ordinary && (ordinary.name!==extra.name || (ordinary.enabled!==null && ordinary.enabled!==extra.enabled)))
    no('同轮素材业绩行与抽屉补证冲突');
  const m=extra?{...extra,id:extra.materialId}:ordinary;
  if (!m || typeof m.enabled!=='boolean' || m.enabled!==a.expectedEnabled ||
      (m.projectId!==undefined && m.projectId!==a.projectId) || (m.accountId!==undefined && m.accountId!==a.accountId) ||
      typeof m.name!=='string' || !m.name.trim() || m.name.trim()==='直播间画面')
    no('同户同父项目两轮须唯一命中视频及实测旧值，未入选需只读补证');
  const rows=p.materials;
  const all=Number.isSafeInteger(p.materialCount) && p.materialCount===rows.length &&
    new Set(rows.map(item=>item.id)).size===rows.length &&
    rows.every(item=>typeof item.enabled==='boolean' && (isId(item.id) || item.id===null && item.name==='直播间画面'));
  return {id:row.id,at:row.at,platformAt:group.platformAt,capturedAt:group.capturedAt,observed:m.enabled,
    name:m.name.trim().slice(0,180),status:typeof m.status==='string'?m.status.slice(0,180):null,
    source:extra?'material-drawer':'performance-table',stopReason:a.targetEnabled?observedStopReason(m):null,
    // Reading all switch values does not certify that every enabled row can serve.
    enabledCount:extra?extra.enabledCount:all && rows.every(item=>item.enabled===false)?0:null};
}

function materialWindow(db,scope,origin) {
  return db.prepare(`SELECT id,rev,at,data,packet IS NOT NULL AS staged FROM samples
    WHERE sid=? AND at>=? AND (at<? OR at=? AND rowid<=(SELECT rowid FROM samples WHERE id=?))
    ORDER BY at DESC,rowid DESC LIMIT 40`).iterate(scope.sessionId,scope.now-evidenceLifetimeMs,origin.at,origin.at,origin.id);
}

export function readMaterialEvidence(db,scope,action) {
  checkAssetIdentity(scope,action,['materialSwitch']);
  const {owner,origin}=assetRoundScope(db,scope), {accountId,projectId,materialId}=action;
  // Iterate instead of buffering the whole report history. Never look through a
  // broken or different revision to find a convenient older pair.
  const rows=materialWindow(db,scope,origin);
  let latest,prior;
  for (const row of rows) {
    const p=materialPoint(row,scope,action,owner);
    if (!latest) {latest=p;continue;}
    if (p.at>latest.at || p.platformAt>latest.platformAt || p.capturedAt>latest.capturedAt ||
        p.name!==latest.name || p.stopReason!==latest.stopReason)
      no('素材的身份、停投原因或观测时序已变化');
    if (p.platformAt!==latest.platformAt) {prior=p;break;}
    if (p.status!==latest.status || p.enabledCount!==latest.enabledCount) no('相同平台时点返回了不同的素材状态');
  }
  if (!latest || !prior) no('须有两个不同平台时点的同父素材证据');
  const stop=action.targetEnabled && !latest.stopReason ? verifiedPause(db,scope,action,prior.capturedAt) : null;
  if (action.targetEnabled && !latest.stopReason && !stop) no('缺少实测或已核实原收据中的停投原因，不能恢复素材');
  return {kind:action.kind,accountId,projectId,materialId,name:latest.name,status:latest.status,observed:latest.observed,
    stopReason:latest.stopReason??stop?.reason??null,...(stop && {stopReceiptId:stop.receipt}),
    enabledCount:latest.enabledCount,refs:[prior,latest].map(p=>({source:p.source,sampleId:p.id,platformAt:p.platformAt,capturedAt:p.capturedAt}))};
}

export {materialPageAdapter} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/material-action-page.mjs';

const smallText=(s,max)=>typeof s==='string' && s.trim()===s && !!s && s.length<=max;
function cleanSupplement(v,a,statDate,platformTime) {
  if (!v || v.accountId!==a.accountId || v.projectId!==a.projectId || v.materialId!==a.materialId ||
      Object.hasOwn(v,'taskId') || v.day!==statDate || v.platformTime!==platformTime ||
      typeof v.observed!=='boolean' || !smallText(v.name,180) || v.name==='直播间画面' ||
      v.enabledCount!==null && (!Number.isSafeInteger(v.enabledCount) || v.enabledCount<0 || v.enabledCount>20_000) ||
      v.status!=null && !smallText(v.status,180) || v.stopReason!=null && !smallText(v.stopReason,180)) return null;
  return {accountId:a.accountId,projectId:a.projectId,materialId:a.materialId,name:v.name,enabled:v.observed,
    enabledCount:v.enabledCount,status:v.status??null,stopReason:v.stopReason??null,day:statDate,platformTime};
}

// Do not change the performance sample or assume the page is exclusive. The
// caller releases its read lease before acquiring one for this distinct read.
// These observations carry no synthetic metrics, and are never added to spend.
export async function collectMaterialRoundSupplement(raw,request,read,clock=Date.now) {
  const now=clock(), sig=request.signal;
  sig?.throwIfAborted();
  if (!raw?.projects || !Array.isArray(raw.projects)) return raw;
  // Only this pass can add targeted observations to a new capture.
  const projects=raw.projects.map(p=>{
    if (!Object.hasOwn(p,'controlMaterials')) return p;
    const {controlMaterials,...rest}=p;return rest;
  });
  const clean=projects.some((p,i)=>p!==raw.projects[i])?{...raw,projects}:raw;
  const grants=request.policyV1?.extraGrants;
  if (request.planAiMember!==true || request.aiOff===true || request.mode!=='auto' || request.status!=='running' ||
      request.blocked || !isId(request.accountId) || raw.accountId!==request.accountId || raw.units!==undefined ||
      (raw.edition!==undefined && !['智擎版','standard','zhiqing'].includes(raw.edition)) || typeof read!=='function' ||
      !Array.isArray(grants) || grants.length>2000 || raw.day!==assetDay(now) ||
      typeof raw.updated!=='string' || !/^\d\d-\d\d\s\d\d:\d\d更新$/u.test(raw.updated) ||
      !raw.updated.startsWith(raw.day.slice(5)) || raw.listUpdates?.length!==1 || raw.listUpdates[0]!==raw.updated ||
      !Array.isArray(raw.pageUpdates) || !raw.pageUpdates.length || !raw.pageUpdates.every(x=>x.updated===raw.updated)) return clean;
  const wanted=new Map(), candidates=new Map();
  for (let index=0;index<projects.length;index++) {
    const p=projects[index];
    if (wanted.has(p.id)) wanted.set(p.id,null);else wanted.set(p.id,{p,index});
  }
  for (const g of grants) {
    const hit=wanted.get(g?.projectId);
    if (!hit || !boundRow(hit.p,request.accountId,g.projectId) || g.kind!=='materialSwitch' || !isId(g.materialId) || g.taskId!==undefined || g.accountId!==request.accountId ||
        g.edition!=='standard' || !['enable','pause'].includes(g.direction) || !millis(g.expiresAt) || g.expiresAt<=now ||
        !Array.isArray(hit.p.materials)) continue;
    const matching=hit.p.materials.filter(m=>m.id===g.materialId);
    // Performance reads can establish the switch, never the last deliverable
    // material or its initial stop reason. Supplement present targets too,
    // except when this granted direction is already satisfied.
    if (matching.length>1 || matching.length===1 && (!boundVideo(matching[0],request.accountId,g.projectId,g.materialId) ||
        matching[0].switchOn===(g.direction==='enable'))) continue;
    const key=g.projectId+'/'+g.materialId;
    if (!candidates.has(key) || candidates.get(key).expiresAt<g.expiresAt)
      candidates.set(key,{...hit,expiresAt:g.expiresAt,action:{kind:g.kind,edition:'standard',accountId:g.accountId,
        projectId:g.projectId,materialId:g.materialId,statDate:raw.day}});
  }
  if (!candidates.size) return clean;
  // Limit account occupancy. Rotate targets in three-minute blocks, so the same
  // group can be seen at two *different platform minutes*, even with larger lists.
  const ordered=[...candidates].sort(([a],[b])=>a.localeCompare(b,'en')).map(([,v])=>v);
  const batch=4, offset=(Math.floor(now/180_000)%Math.ceil(ordered.length/batch))*batch;
  const budget=AbortSignal.timeout(25_000), signal=sig?AbortSignal.any([sig,budget]):budget;
  for (const {index,action,expiresAt} of ordered.slice(offset,offset+batch)) {
    if (signal.aborted || assetDay(clock())!==raw.day) break;
    if (clock()>=expiresAt) continue;
    try {
      const value=await read(action,signal);
      const m=cleanSupplement(value,action,raw.day,raw.updated);
      if (!m || signal.aborted || clock()>=expiresAt) continue;
      const p=projects[index];
      projects[index]={...p,controlMaterials:[...(p.controlMaterials??[]),m]};
    } catch {
      // Ordinary sample remains usable. An unavailable target must not become a
      // false zero or inherit an earlier supplemental value.
      if (signal.aborted) break;
    }
  }
  sig?.throwIfAborted();
  return {...clean,projects};
}

// Read the two material rounds once for the bounded model projection. No
// per-object queries over report history and no raw material names in the result.
export function modelMaterialObjects(db,scope,{cfg,origin,owner},limit=12) {
  const candidates=new Map();
  for (const g of cfg.policyV1?.extraGrants??[]) {
    if (candidates.size>=limit) break;
    if (g?.kind!=='materialSwitch' || g.edition!=='standard' || g.accountId!==scope.accountId ||
        !isId(g.projectId) || !isId(g.materialId) || !millis(g.expiresAt) || g.expiresAt<=scope.now ||
        !['enable','pause'].includes(g.direction)) continue;
    const a={kind:g.kind,accountId:g.accountId,edition:'standard',projectId:g.projectId,materialId:g.materialId,
      targetEnabled:g.direction==='enable',expectedEnabled:g.direction==='pause'};
    candidates.set([a.projectId,a.materialId,a.targetEnabled].join('/'),{a});
  }
  if (!candidates.size) return [];
  for (const row of materialWindow(db,scope,origin)) {
    const full=JSON.parse(row.data);
    for (const c of candidates.values()) {
      if (c.done) continue;
      try {
        const p=materialPoint(row,scope,c.a,owner,full),latest=c.latest;
        if (!latest) {c.latest=p;continue;}
        if (p.platformAt>latest.platformAt || p.capturedAt>latest.capturedAt || p.name!==latest.name ||
            p.stopReason!==latest.stopReason || p.platformAt===latest.platformAt && (p.status!==latest.status || p.enabledCount!==latest.enabledCount)) {
          c.done=true;continue;
        }
        if (p.platformAt!==latest.platformAt) {c.prior=p;c.done=true;}
      } catch {c.done=true;}
    }
    if ([...candidates.values()].every(c=>c.done)) break;
  }
  return [...candidates.values()].filter(c=>c.latest).map(({a,latest,prior})=>{
    const stable=!!prior && (!a.targetEnabled || !!latest.stopReason || !!verifiedPause(db,scope,a,prior.capturedAt));
    return {kind:'material',projectId:a.projectId,materialId:a.materialId,enabled:latest.observed,
      stable,readOnly:!stable,refs:[prior,latest].filter(Boolean).map(p=>({sampleId:p.id,platformAt:p.platformAt,capturedAt:p.capturedAt}))};
  });
}
