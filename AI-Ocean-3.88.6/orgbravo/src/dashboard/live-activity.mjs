import {operation} from './store.mjs';

const limit=60;
const minuteMs=60_000;
const newest=(a,b)=>b.at-a.at;
const recentActivity=(a,b)=>(b.updatedAt??b.at)-(a.updatedAt??a.at);
const bool=value=>value===1 || value===true ? true : value===0 || value===false ? false : null;
const switchTarget=action=>action==='enable' ? true : action==='pause' ? false : null;
const operationStates=new Set(['queued','running','verified','unchanged','skipped','failed','uncertain']);
const analysisNotes={
  off:'本轮未启动后台分析',pending:'本轮等待后台分析',running:'正在分析本轮采样',
  failed:'本轮分析失败',skipped:'本轮分析已跳过',unknown:'本轮未记录可核实的分析结果',
};

function mergeNewest(list, additions,order=newest) {
  if (!additions.length) return;
  list.push(...additions);
  list.sort(order);
  if (list.length>limit) list.length=limit;
}

const record=value=>value!==null && typeof value==='object' && !Array.isArray(value);
function matchesScope(item,scope) {
  return record(item) && (item.accountId==null || item.accountId===scope.accountId) &&
    (item.advertiserId==null || item.advertiserId===scope.accountId) &&
    (item.sid==null || item.sid===scope.sessionId) && (item.sessionId==null || item.sessionId===scope.sessionId) &&
    (item.planId==null || item.planId===scope.planId) && (item.company==null || item.company===scope.company);
}
export function sampleInScope(point,scope) {
  if (!matchesScope(point,scope)) return false;
  for (const editions of [point.editionReports,point.browserEditions]) {
    if (editions!=null && !(record(editions) && Object.values(editions).every(item=>matchesScope(item,scope)))) return false;
  }
  return true;
}

function reportedResult(value) {
  let result;
  try { result=JSON.parse(value); } catch { return null; }
  return typeof result?.summary==='string' && Array.isArray(result.decisions) &&
    (result.proposals===undefined || Array.isArray(result.proposals)) ? result : null;
}

// A recheck can finish after its plan. Its original key determines ownership.
// Keep the initial submission evidence and recent checks, even after many retries.
function eventReader(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operation_events'").get()) return null;
  const read=db.prepare(`SELECT selected.value AS operationId,e.at,e.phase,e.status,e.note,e.observed
    FROM json_each(?) AS selected CROSS JOIN operation_events e ON e.sequence IN (
      SELECT sequence FROM (SELECT sequence FROM operation_events WHERE operation_id=selected.value AND (at IS NULL OR at<=?)
        ORDER BY sequence LIMIT 8)
      UNION ALL SELECT sequence FROM (SELECT sequence FROM operation_events WHERE operation_id=selected.value AND (at IS NULL OR at<=?)
        ORDER BY sequence DESC LIMIT 13)
      UNION ALL SELECT sequence FROM (SELECT sequence FROM operation_events WHERE operation_id=selected.value AND phase='precheck'
        AND status='observed' AND observed IS NOT NULL AND (at IS NULL OR at<=?) ORDER BY sequence LIMIT 1)
      UNION ALL SELECT sequence FROM (SELECT sequence FROM operation_events WHERE operation_id=selected.value AND phase='browser'
        AND status IN ('clicked','not_clicked') AND (at IS NULL OR at<=?) ORDER BY sequence LIMIT 1)
      UNION ALL SELECT sequence FROM (SELECT sequence FROM operation_events WHERE operation_id=selected.value AND phase='readback'
        AND status='observed' AND observed IS NOT NULL AND (at IS NULL OR at<=?) ORDER BY sequence DESC LIMIT 1)
    ) ORDER BY e.sequence`);
  return (ids,now)=>{
    const histories=new Map();
    for (const {operationId,observed,...event} of read.iterate(JSON.stringify(ids),now,now,now,now,now)) {
      if (!histories.has(operationId)) histories.set(operationId,[]);
      histories.get(operationId).push({...event,observed:bool(observed)});
    }
    return histories;
  };
}

function fusionEvidence(row,point,scope,start,end) {
  if (row.modelMinute==null || !scope.company || scope.collectionSource!=='browser' ||
      point.source!=null || (point.reportEdition!=null && point.reportEdition!=='both') ||
      (point.metricsEdition!=null && point.metricsEdition!=='standard') ||
      (row.apiPlan!=null && row.apiPlan!==scope.planId) || row.at<Math.max(start,scope.created) || row.apiAt<scope.created) return null;
  // The engine records a minute, not the instant it contacted the model. Both
  // readings had to be available and less than one minute old at that point.
  const earliest=Math.max(row.at,row.apiAt,row.modelMinute*minuteMs);
  if (earliest>end || earliest>=(row.modelMinute+1)*minuteMs || earliest-Math.min(row.at,row.apiAt)>=minuteMs) return null;
  return {analysisSource:'fusion',apiSampledAt:row.apiAt,browserSampledAt:row.at};
}

function visibleOutcome(action,last,future) {
  let status=future ? last?.status??'unknown' : action.status;
  const observed=future ? last?.observed??null : action.observed;
  if (future && ['precheck','dispatched','browser','readback'].includes(last?.phase)) status='running';
  if (!operationStates.has(status)) status='unknown';
  if (['verified','unchanged'].includes(status) && (observed===null || observed!==action.desired)) status='uncertain';
  return {status,observed,note:future ? last?.note??null : action.note};
}

function operationActivity(entry,round,history) {
  const {collectionSource,future,revision,...action}=entry;
  const truncated=history.length>20;
  const events=truncated ? history.slice(0,8).concat(history.slice(-12)) : history;
  const {status,observed,note}=visibleOutcome(action,history.at(-1),future);
  const compatible=round && round.sid===action.sessionId && round.rev===revision && round.at<=action.at;
  const decision=compatible && action.source==='auto' && round.scope.collectionSource==='browser' &&
    round.result?.decisions.find(d=>d?.projectId===action.projectId && (!d.edition || d.edition==='standard') &&
      switchTarget(d.action)===action.desired);
  const reason=events.find(event=>event.phase==='queued')?.note || decision?.reason || (!future && status==='queued' && action.note) || null;
  const old=history.find(event=>event.phase==='precheck' && event.status==='observed' && typeof event.observed==='boolean');
  const browser=history.find(event=>event.phase==='browser' && ['clicked','not_clicked'].includes(event.status));
  const readback=history.findLast(event=>event.phase==='readback' && event.status==='observed' && typeof event.observed==='boolean');
  const fusion=decision && round.fusion && round.fusion.apiSampledAt<=action.at && round.modelMinute*minuteMs<=action.at ? round.fusion : null;
  return {...action,roundId:compatible?action.roundId:null,kind:'operation',edition:'standard',collectionSource,...fusion,status,observed,reason,events,
    note,oldObserved:old?.observed??null,browserClick:browser?.status??null,
    readbackObserved:readback?.observed??null,readbackAt:readback?.at??null,...(truncated && {eventsTruncated:true})};
}

function decisionEdition(decision,point,collectionSource) {
  if (decision.edition!=null) return ['standard','marketing'].includes(decision.edition)?decision.edition:null;
  if (collectionSource==='browser' && point.source!=='oceanengine-browser') return 'standard';
  return ['standard','marketing'].includes(point.reportEdition) ? point.reportEdition : null;
}

function analysisActivities(round,record,matched,remaining) {
  const {id,at,scope,summary:point,analysis,note}=round;
  const {sessionId,accountId,collectionSource}=scope;
  const result=record?.result;
  const base={at,sessionId,accountId,roundId:id,source:'ai',collectionSource};
  const fusion=record?.fusion;
  const analysisItem=(status,reason)=>({...base,...fusion,id:'analysis:'+id,kind:'analysis',status,reason,
    source:status==='off'?collectionSource:'ai',collectionStatus:point.error?'error':point.collectionStatus});
  if (analysis!=='done' || !result) {
    const status=Object.hasOwn(analysisNotes,analysis)?analysis:'unknown';
    const noData=point.empty || point.collectionStatus==='empty' || point.browserCollectionStatus==='empty';
    const reason=note || point.error || (noData && status==='off'?'本轮无可分析的数据':analysisNotes[status]);
    return [analysisItem(status,reason)];
  }
  if (!result.decisions.length && !result.proposals?.length) return [analysisItem('no_action',result.summary)];
  const items=[];
  for (const d of result.decisions) {
    if (!d?.projectId) continue;
    const edition=decisionEdition(d,point,collectionSource);
    const desired=switchTarget(d.action);
    // Only a switch request for this edition, show, round, project and direction
    // supersedes its originating suggestion. A manual switch is independent.
    if (collectionSource==='browser' && edition==='standard' && desired!==null &&
        matched.has(JSON.stringify([sessionId,id,d.projectId,desired]))) continue;
    const adReport=point.editionReports?.[edition]?.apiReports?.ad ?? point.apiReports?.ad;
    const status=desired!==null?'suggested':['hold','wait'].includes(d.action)?'no_action':'unknown';
    items.push({...base,...(edition==='standard' && fusion),
      id:'decision:'+id+':'+edition+':'+d.projectId,kind:'decision',edition,projectId:d.projectId,
      action:d.action,status,desired,expected:null,reason:d.reason,
      ...(collectionSource==='api' && {objectLabel:adReport?.idLabel || '广告报表对象'})});
    if (items.length===remaining) return items;
  }
  for (const [index,p] of (result.proposals??[]).entries()) {
    if (!p) continue;
    const edition=p.edition==null || p.edition==='standard'?'standard':null;
    items.push({...base,...(edition==='standard' && fusion),id:'proposal:'+id+':'+index,kind:'proposal',edition,projectId:p.projectId,
      action:p.kind,status:'suggested',expected:null,target:p.target,reason:p.reason,reviewWhen:p.reviewWhen});
    if (items.length===remaining) break;
  }
  return items;
}

// Read settings only for displayed browser suggestions and only from their own
// round and edition. Keep potentially large material lists inside SQLite.
function attachOriginals(query,items,rounds) {
  const groups=new Map();
  for (const item of items) {
    if (item.collectionSource!=='browser' || !item.projectId || !item.edition) continue;
    const key=JSON.stringify([item.roundId,item.edition]);
    if (!groups.has(key)) {
      const {scope,summary}=rounds.get(item.roundId);
      if (summary.source!=='oceanengine-browser' && item.edition!=='standard') continue;
      const path=summary.source==='oceanengine-browser'?'$.browserEditions.'+item.edition:'$';
      const {sessionId,accountId,planId,company}=scope;
      groups.set(key,{id:item.roundId,edition:item.edition,path,ids:new Set(),
        scope:{sid:sessionId,sessionId,accountId,advertiserId:accountId,planId,company}});
    }
    groups.get(key).ids.add(item.projectId);
  }
  if (!groups.size) return;
  const requests=Array.from(groups.values(),group=>({...group,ids:[...group.ids]}));
  const settings=new Map();
  for (const row of query.iterate(JSON.stringify(requests))) {
    const key=JSON.stringify([row.roundId,row.edition,row.pid]);
    settings.set(key,settings.has(key)?null:row);
  }
  for (const item of items) {
    const saved=settings.get(JSON.stringify([item.roundId,item.edition,item.projectId]));
    if (!saved) continue;
    if (item.kind==='decision') item.expected=saved.switchType==='true'?true:saved.switchType==='false'?false:null;
    if (item.kind==='proposal') item.expected=item.action==='budget'?saved.budget:item.action==='bid'?saved.bid:null;
  }
}

const wallQueries=new WeakMap();
export function wallReader(db) {
  let cached=wallQueries.get(db);
  if (!cached) {
    cached={schema:db.prepare('PRAGMA main.schema_version')};
    wallQueries.set(db,cached);
  }
  // Old workspaces install optional evidence tables lazily, including from another connection.
  const version=cached.schema.get().schema_version;
  if (cached.version!==version) {
    cached.read=prepareWall(db);
    cached.version=version;
  }
  return cached.read;
}

function prepareWall(db) {
  const owner=db.prepare('SELECT company FROM workspace_owner WHERE id=1');
  const sampleRows=db.prepare(`SELECT id,at,summary,analysis,note FROM samples WHERE sid=? AND at BETWEEN ? AND ?
    AND packet IS NULL ORDER BY at DESC,rowid DESC`);
  const operationRows=db.prepare(`SELECT * FROM operations WHERE sid=? AND at BETWEEN ? AND ?
    ORDER BY at DESC,rowid DESC LIMIT ?`);
  const readEvents=eventReader(db);
  const hasUpdates=readEvents && db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='activity_at'").get();
  const updatedRows=hasUpdates && db.prepare(`SELECT * FROM operations WHERE sid=? AND at BETWEEN ? AND ?
    AND activity_at BETWEEN ? AND ? ORDER BY activity_at DESC,rowid DESC LIMIT ?`);
  // Normally empty. If the wall clock moved backwards, a later stored outcome
  // must not be projected onto an earlier view of the same operation.
  const futureRows=hasUpdates && db.prepare(`SELECT o.*,(SELECT max(e.at) FROM operation_events e
    WHERE e.operation_id=o.id AND e.at<=?) AS visible_at FROM operations o
    WHERE sid=? AND o.at BETWEEN ? AND ? AND activity_at>?
    ORDER BY coalesce(visible_at,o.at) DESC,o.rowid DESC LIMIT ?`);
  const table=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const hasMinutes=!!table.get('managed_model_minutes');
  const minuteFields=hasMinutes?',m.minute AS modelMinute,m.api_at AS apiAt,m.api_plan AS apiPlan':'';
  const resultRows=db.prepare(`SELECT s.id,s.sid,s.at,s.rev,s.summary,s.analysis,s.result ${minuteFields}
    FROM json_each(?) AS selected CROSS JOIN samples s ON s.id=selected.value
    ${hasMinutes?'LEFT JOIN managed_model_minutes m ON m.round_id=s.id AND m.sid=s.sid AND m.rev=s.rev':''}
    WHERE s.at BETWEEN ? AND ? AND s.packet IS NULL`);
  const gapRows=table.get('managed_fusion_gaps') && db.prepare(`SELECT g.minute,g.at AS gapAt,g.reason
    ${hasMinutes?',s.at,s.summary'+minuteFields:''} FROM managed_fusion_gaps g
    ${hasMinutes?`LEFT JOIN managed_model_minutes m ON m.sid=g.sid AND m.minute=g.minute
      LEFT JOIN samples s ON s.id=m.round_id AND s.sid=m.sid AND s.rev=m.rev AND s.packet IS NULL`:''}
    WHERE g.sid=? AND g.minute BETWEEN ? AND ? AND g.at BETWEEN ? AND ? AND g.minute=CAST(g.at/60000 AS INTEGER)
    ORDER BY g.minute DESC LIMIT ?`);
  const links=db.prepare(`SELECT o.sid,o.round_id,o.pid,o.desired FROM json_each(?) AS selected
    CROSS JOIN operations o ON o.round_id=selected.value AND o.source='auto' AND o.round_id IS NOT NULL
    JOIN samples s ON s.id=o.round_id AND s.sid=o.sid AND s.rev=o.rev AND s.at<=o.at WHERE o.at BETWEEN ? AND ?`);
  const originals=db.prepare(`WITH requested AS MATERIALIZED (
    SELECT s.id,request.value AS request,jsonb(s.data) AS full FROM json_each(?) AS request
    CROSS JOIN samples s ON s.id=request.value->>'$.id'
  ), editions AS MATERIALIZED (
    SELECT *,jsonb_extract(full,request->>'$.path') AS version FROM requested
  ), eligible AS MATERIALIZED (
    SELECT * FROM editions WHERE NOT EXISTS (SELECT 1 FROM json_each(request,'$.scope') field
      WHERE coalesce(json_extract(full,'$.'||field.key),field.value) IS NOT field.value
        OR coalesce(json_extract(version,'$.'||field.key),field.value) IS NOT field.value)
  ) SELECT eligible.id AS roundId,request->>'$.edition' AS edition,p.value->>'$.id' AS pid,
    json_type(p.value,'$.enabled') AS switchType,p.value->>'$.budget' AS budget,p.value->>'$.bid' AS bid
    FROM eligible CROSS JOIN jsonb_each(version,'$.projects') AS p
    WHERE p.type='object' AND p.value->>'$.id' IN (SELECT value FROM json_each(request,'$.ids'))`);
  return (plan,shows,start,end,now)=>{
    const wall={samples:[],actions:[],activity:[]};
    const company=owner.get()?.company??null;
    if (start>end || plan.company!=null && plan.company!==company) return wall;
    const scopes=new Map(),samples=[],actions=[],recentOperations=[],gaps=[];
    for (const [accountId,runs] of shows) for (const show of runs) {
      if (show.accountId!==accountId || show.company!=null && show.company!==company) continue;
      const collectionSource=show.sampleSource==='api'?'api':'browser';
      const scope={sessionId:show.id,accountId,planId:plan.id,company,collectionSource,created:Math.max(show.created,show.windowStart??start)};
      scopes.set(show.id,scope);
      const args=[show.id,Math.max(start,scope.created),end,limit];
      if (gapRows && company && collectionSource==='browser') {
        const since=args[1];
        const missing=[];
        for (const row of gapRows.iterate(show.id,Math.floor(since/minuteMs),Math.floor(end/minuteMs),since,end,limit)) {
          if (row.summary) {
            const point=JSON.parse(row.summary);
            if (sampleInScope(point,scope) && fusionEvidence(row,point,scope,start,end)) continue;
          }
          missing.push({id:'fusion-gap:'+show.id+':'+row.minute,kind:'analysis',source:'fusion',collectionSource:'fusion',
            status:'missing_evidence',at:row.gapAt,reason:row.reason,sessionId:show.id,accountId});
        }
        mergeNewest(gaps,missing);
      }
      // Earlier monitors win equal-time ties. Once the wall is full, a later
      // monitor can only contribute rows strictly newer than the current cutoff.
      const since=samples.length===limit?Math.max(args[1],samples.at(-1).at+1):args[1];
      const visible=[];
      for (const row of sampleRows.iterate(show.id,since,end)) {
        const summary=JSON.parse(row.summary);
        if (!sampleInScope(summary,scope)) continue;
        visible.push({...row,scope,summary});
        if (visible.length===limit) break;
      }
      mergeNewest(samples,visible);
      const queued=operationRows.all(...args);
      if (!queued.length) continue; // Updates and rechecks have this same submission window.
      const actionView=row=>({...operation(row),expected:bool(row.expected),desired:bool(row.desired),
        observed:bool(row.observed),accountId,sessionId:show.id});
      mergeNewest(actions,queued.map(row=>({...actionView(row),...(row.activity_at>now && {future:true})})));
      const updated=updatedRows ? updatedRows.all(show.id,args[1],end,args[1],now,limit) : [];
      const future=futureRows ? futureRows.all(now,show.id,args[1],end,now,limit) : [];
      const candidates=new Map();
      for (const row of [...queued,...updated,...future]) {
        const ahead=row.activity_at>now;
        const effective=ahead ? row.visible_at : row.activity_at;
        candidates.set(row.id,{...actionView(row),collectionSource,revision:row.rev,future:ahead,...(effective>row.at && {updatedAt:effective})});
      }
      mergeNewest(recentOperations,[...candidates.values()],recentActivity);
    }
    wall.samples=samples.map(({id,at,scope,summary})=>{
      const {collectionStatus,error,platformAt,recentSpendFen,recentPaid,reportEdition}=summary;
      return {id,at,accountId:scope.accountId,source:scope.collectionSource,status:error?'error':collectionStatus,
        platformAt,recentSpendFen,recentPaid,reportEdition};
    });
    const resultIds=new Set(samples.filter(row=>row.analysis==='done' || (hasMinutes && row.analysis!=='off')).map(row=>row.id));
    for (const row of recentOperations) if (row.roundId) resultIds.add(row.roundId);
    const results=new Map();
    for (const row of resultRows.iterate(JSON.stringify([...resultIds]),start,end)) {
      const scope=scopes.get(row.sid);
      const point=JSON.parse(row.summary);
      if (!scope || row.at<scope.created || !sampleInScope(point,scope)) continue;
      const result=row.analysis==='done' && row.result ? reportedResult(row.result) : null;
      const fusion=fusionEvidence(row,point,scope,start,end);
      results.set(row.id,{sid:row.sid,rev:row.rev,at:row.at,scope,result,fusion,modelMinute:row.modelMinute});
    }
    const matched=new Set();
    for (const row of links.iterate(JSON.stringify([...results.keys()]),start,end)) {
      matched.add(JSON.stringify([row.sid,row.round_id,row.pid,bool(row.desired)]));
    }
    const historyIds=new Set(recentOperations.map(row=>row.id));
    for (const action of actions) if (action.future) historyIds.add(action.id);
    const history=readEvents?.([...historyIds],now)??new Map();
    wall.actions=actions.map(action=>{
      if (!action.future) return action;
      const {future,...request}=action;
      return {...request,...visibleOutcome(request,history.get(request.id)?.at(-1),future)};
    });
    const executions=recentOperations.map(row=>operationActivity(row,results.get(row.roundId),history.get(row.id)??[]));
    const judgments=[];
    const gapByMinute=new Map(gaps.map(gap=>[gap.id,gap]));
    const newerRoundAt=new Map();
    for (const round of samples) {
      const sid=round.scope.sessionId,newerAt=newerRoundAt.get(sid);
      newerRoundAt.set(sid,round.at);
      if (round.analysis==='pending' || round.analysis==='skipped') {
        const bucket=Math.floor(round.at/minuteMs),prefix='fusion-gap:'+sid+':';
        const gap=gapByMinute.get(prefix+bucket),next=gapByMinute.get(prefix+(bucket+1));
        if ((gap && (round.note===gap.reason || round.analysis==='pending' && round.note==='等待本分钟两源数据')) ||
            (next && next.at-round.at<minuteMs && (newerAt==null || next.at<newerAt) && round.note===next.reason)) continue;
      }
      judgments.push(...analysisActivities(round,results.get(round.id),matched,limit-judgments.length));
      if (judgments.length===limit) break;
    }
    mergeNewest(judgments,gaps);
    attachOriginals(originals,judgments,new Map(samples.map(round=>[round.id,round])));
    wall.activity=executions.concat(judgments).sort(recentActivity);
    return wall;
  };
}
