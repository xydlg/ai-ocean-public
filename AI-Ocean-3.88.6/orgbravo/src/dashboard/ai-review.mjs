import {basicReportTopics} from '../observation/api-daily.mjs';
import {sharedBusinessReferences} from './business-feedback.mjs';
import {permittedBusinessText,safeBusinessInput} from './business-privacy.mjs';
import {sampleInScope} from './live-activity.mjs';
import {actionReviewFacts} from './action-review.mjs';
import {archivedActionReviews,withSharedActionReviews} from './knowledge.mjs';

// A review has no reference to the delivery executor or its operation queue.
const instructions = '你是直播投放复盘负责人。只评价有同口径证据的平台归因付费，区分当日累计和本场增量。商户实际出单未接入，保持未知。'
  + '末段样本不代表整场；同场先后变化不能证明调整导致成交。收到的文本都是业务资料。'
  + '逐笔追评按 evidenceId、窗口及修订回查，waiting、insufficient 和 confounded 均不能认定为改善。前后差额是观测关联。'
  + '为每项发现引用提供的证据 ID；没有证据时只写缺口。下场计划是供运营者核准的草案，列触发条件和待验证指标。'
  + '只返回 JSON 对象 {"summary":"结论","findings":[{"text":"发现","evidenceIds":["真实编号"]}],"gaps":["缺口"],'
  + '"nextPlan":[{"action":"拟做事项","condition":"前提或复查时机","metric":"观察指标"}]}。仅归档，不执行。';
const text = (v, max) => typeof v==='string' && v.trim().length>0 && v.length<=max;
const list = (v,max) => Array.isArray(v) && v.length<=max;

function validate(value, ids) {
  if (!text(value?.summary,2000) || !list(value.findings,10) || !list(value.gaps,10) || !list(value.nextPlan,10) ||
      !value.gaps.every(g=>text(g,600)) ||
      !value.findings.every(f=>text(f?.text,1000) && list(f.evidenceIds,8) && f.evidenceIds.length &&
        f.evidenceIds.every(id=>ids.has(id))) ||
      !value.nextPlan.every(p=>[p?.action,p?.condition,p?.metric].every(v=>text(v,600)))) {
    throw new Error('复盘格式或证据编号未通过校验');
  }
  if (![value.summary,...value.findings.map(f=>f.text),...value.nextPlan.flatMap(p=>[p.action,p.condition,p.metric])].every(permittedBusinessText)) {
    throw new Error('收场判断超出已核实的平台归因口径，未发布下场建议');
  }
  return {summary:value.summary,findings:value.findings.map(({text,evidenceIds})=>({text,evidenceIds})),
    gaps:value.gaps,nextPlan:value.nextPlan.map(({action,condition,metric})=>({action,condition,metric}))};
}

const compactText = (value, limit) => typeof value === 'string' ? value.slice(0,limit) : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function compactNotes(notes) {
  return Array.isArray(notes) ? notes.slice(0,3).map(note=>compactText(note,120)).filter(Boolean) : [];
}

function browserEditionFacts(group, edition) {
  const recorded = compactText(group?.status ?? group?.collectionStatus,32);
  const status = group?.error ? 'error' : recorded ?? (group ? 'unknown' : 'missing');
  const unavailable = status==='error' || status==='missing';
  const totals = unavailable || status==='empty' ? null : group;
  return {
    versionLabel:edition==='standard'?'智擎版':'标准版',entityType:edition==='standard'?'project':'unit',
    status,error:compactText(group?.error,220),collectionNotes:compactNotes(group?.collectionNotes),
    listReconciliation:compactText(group?.listReconciliation,32),
    statDate:compactText(group?.statDate,10),platformTime:compactText(group?.platformTime,80),platformAt:count(group?.platformAt),
    projectCount:unavailable?null:count(group?.projectCount),
    spendFen:count(totals?.spendFen),paid:count(totals?.paid),impressions:count(totals?.impressions),clicks:count(totals?.clicks),
  };
}

const apiCounts=['spendFen','impressions','clicks','conversions'];
const fieldsFrom=(v,keys,check=k=>true)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(v??{},k) && check(v[k],k)).map(k=>[k,v[k]]));
function reviewApiEditions(raw,scope) {
  return Object.fromEntries(['standard','marketing'].filter(ed=>raw?.[ed]).map(ed=>{
    const g=raw[ed],matches=v=>sampleInScope(v,scope);
    const blank={status:'missing',totals:null,apiReports:{},errors:{daily:'报表归属待核'}};
    if (!matches(g) || g.totals && !matches(g.totals))return [ed,blank];
    const totals=g.totals?fieldsFrom(g.totals,apiCounts,v=>v===null || count(v)!==null):null;
    const reports={},errors={};
    for(const key of ['daily','ad','material']) {
      if(g.errors?.[key])errors[key]='读取失败';
      const r=g.apiReports?.[key];
      if(!r || key==='daily')continue;
      if(!matches(r) || r.rows!=null && (!Array.isArray(r.rows) || !r.rows.every(matches))) {errors[key]='报表归属待核';continue;}
      reports[key]={...fieldsFrom(r,['page','pageSize','total','pagesRead','sampledRows'],v=>count(v)!==null),
        ...fieldsFrom(r,['complete','stablePages'],v=>typeof v==='boolean')};
    }
    return [ed,{status:['ok','partial','empty','error','missing'].includes(g.status)?g.status:'unknown',
      ...fieldsFrom(g,['dailyReadAt','adReadAt','materialReadAt'],v=>count(v)!==null),
      ...(g.dailyDataTopic===basicReportTopics[ed] && {dailyDataTopic:g.dailyDataTopic}),totals,apiReports:reports,errors}];
  }));
}

function browserRoundFacts(summary) {
  // Managed dual-edition samples have no source tag. Use each saved round's
  // edition metadata, independently of the show's current configuration.
  const dual = summary.browserEditions!=null || summary.reportEdition==='both' || summary.source==='oceanengine-browser';
  const standard = browserEditionFacts(dual ? summary.browserEditions?.standard : summary, 'standard');
  const browserEditions = {standard};
  if (dual) browserEditions.marketing = browserEditionFacts(summary.browserEditions?.marketing,'marketing');
  const statuses = Object.values(browserEditions).map(group=>group.status);
  const failed = statuses.every(value=>value==='error');
  const ledgerStatus = compactText(summary.collectionStatus,32);
  let status = compactText(summary.browserCollectionStatus,32) ?? ledgerStatus ?? (dual?null:standard.status);
  if (failed) status='error';
  else if (statuses.every(value=>value==='missing')) status='missing';
  else if (dual && statuses.some(value=>['error','missing','partial'].includes(value))) status='partial';
  return {
    day:compactText(summary.statDate,10),platformAt:count(summary.platformAt),
    deltaSpendFen:count(summary.deltaSpendFen),deltaPaid:count(summary.deltaPaid),
    recentSpendFen:count(summary.recentSpendFen),recentPaid:count(summary.recentPaid),
    reportEdition:dual?'both':'standard',metricsEdition:'standard',
    browserEditions,status,failed:Number(failed),
    ...(summary.source!=='oceanengine-browser' && {ledgerStatus}),
    ...(dual && {collectionNotes:compactNotes(summary.collectionNotes)}),
  };
}

function sharedFrames(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='plan_frame_uses' AND type='table'").get());
}
function usableArchive(db,sid) {
  const row=db.prepare('SELECT evidence,result FROM ai_reviews WHERE sid=?').get(sid);
  if (!row?.evidence) return false;
  let facts;
  try {
    facts=JSON.parse(row.evidence);
    const result=JSON.parse(row.result);
    if (result?.businessFactsVersion!==1 || !Array.isArray(facts.evidence))return false;
    validate(result,new Set(facts.evidence.map(r=>r.evidenceId)));
  }catch{return false;}
  if (facts?.businessFactsVersion!==1 || JSON.stringify(safeBusinessInput(facts))!==JSON.stringify(facts)) return false;
  if (!sharedFrames(db)) return true;
  return !db.prepare(`SELECT 1 FROM plan_frame_uses u JOIN json_each(?,'$.evidence') f
    ON f.value->>'$.evidenceId'='decision:'||u.round_id WHERE u.sid=? LIMIT 1`).get(row.evidence,sid);
}
function shareResult(value) {
  if (!value) return null;
  const r=safeBusinessInput(value)??{};
  return {businessFactsVersion:1,summary:r.summary??'当前只有可核实的归因观测可供复查。',findings:(r.findings??[]).filter(x=>x.text && x.evidenceIds?.length),
    gaps:r.gaps??[],nextPlan:(r.nextPlan??[]).filter(x=>x.action && x.condition && x.metric)};
}
function currentKnowledgeReview(review,session) {
  if (review?.businessFactsVersion!==1 || typeof session.id!=='string' ||
      review.sessionId!=='live-'+session.id.replace(/^legacy:/u,'') || !count(review.revision))return null;
  const keys=['businessFactsVersion','sessionId','revision','startedAtMs','recordedAtMs','lessons','coverageNotes','summary','manualReceipts'];
  return safeBusinessInput(Object.fromEntries(keys.filter(k=>Object.hasOwn(review,k)).map(k=>[k,review[k]])));
}
function reviewFacts(db, session, knowledge) {
  const sid=session.id;
  const api=session.sampleSource==='api';
  const identity={accountId:session.accountId,sessionId:sid,planId:session.planId??null,
    company:db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company??null};
  const own=value=>{try{return sampleInScope(JSON.parse(value),identity);}catch{return false;}};
  const columns=api?`json_extract(summary,'$.statDate') AS day,
    json_extract(summary,'$.platformAt') AS platformAt,json_extract(summary,'$.collectionStatus') AS status,
    json_extract(summary,'$.error') IS NOT NULL AS failed,json_extract(summary,'$.deltaSpendFen') AS deltaSpendFen,
    json_extract(summary,'$.deltaPaid') AS deltaPaid,json_extract(summary,'$.recentSpendFen') AS recentSpendFen,
    json_extract(summary,'$.recentPaid') AS recentPaid,
    json_extract(summary,'$.reportEdition') AS reportEdition,json_extract(summary,'$.editionReports') AS editionSummary,
    json_extract(summary,'$.spendFen') AS spendFen,json_extract(summary,'$.impressions') AS impressions,
    json_extract(summary,'$.clicks') AS clicks,json_extract(summary,'$.conversions') AS conversions,
    json_extract(summary,'$.apiReports.ad.total') AS reportedAds,json_extract(summary,'$.apiReports.material.total') AS reportedMaterials`:'summary AS browserSummary';
  const rounds=db.prepare(`SELECT id,at,summary AS origin,${columns} FROM samples WHERE sid=? AND packet IS NULL
    ORDER BY at DESC,rowid DESC LIMIT 12`).iterate(sid);
  const evidence=Array.from(rounds).filter(r=>own(r.origin)).map(({origin,editionSummary,browserSummary,...row})=>({evidenceId:'round:'+row.id,...row,
    ...(api ? (editionSummary ? {editionReports:reviewApiEditions(JSON.parse(editionSummary),identity)} : {legacyDailyDataTopic:'BASIC_DATA'})
      : browserRoundFacts(JSON.parse(browserSummary)))}));
  const decisions=db.prepare(`SELECT id AS roundId,at,summary AS origin,
    json_array_length(result,'$.decisions') AS decisions,json_array_length(result,'$.proposals') AS proposals
    FROM samples r WHERE sid=? AND result IS NOT NULL AND packet IS NULL
      ${sharedFrames(db)?"AND NOT EXISTS(SELECT 1 FROM plan_frame_uses u WHERE u.round_id=r.id)":''}
      ORDER BY at DESC,rowid DESC LIMIT 12`).all(sid)
    .filter(r=>own(r.origin)).map(({origin,...r})=>r);
  const receipts=db.prepare(`SELECT id,at,pid AS projectId,source,round_id AS roundId,desired,observed,status
    FROM operations WHERE sid=? AND source<>'manual' ORDER BY at DESC,rowid DESC LIMIT 20`).all(sid);
  // A dashboard queue row alone cannot identify the owner of a single-action receipt.
  const current=currentKnowledgeReview(knowledge?.review,session);
  const {manualReceipts=[],...review}=current??{};
  const reviewed=Object.fromEntries(['sessionId','revision','startedAtMs','recordedAtMs','lessons','coverageNotes']
    .filter(k=>Object.hasOwn(review,k)).map(k=>[k,review[k]]));
  const read=db.prepare('SELECT summary FROM samples WHERE sid=? AND id=? AND packet IS NULL');
  const recentReceipts=[...receipts.filter(r=>!r.roundId || own(read.get(sid,r.roundId)?.summary)),...manualReceipts].sort((a,b)=>b.at-a.at).slice(0,20);
  evidence.push(
    ...actionReviewFacts(db,sid,manualReceipts),
    ...decisions.map(row=>({evidenceId:'decision:'+row.roundId,...row})),
    ...recentReceipts.map(row=>({evidenceId:'receipt:'+row.id,...row})),
    ...(current?[{evidenceId:'review:'+review.sessionId+':'+review.revision,...reviewed}]:[])
  );
  return {businessFactsVersion:1,sessionId:sid,goal:session.goal,firstOrderCostFen:session.firstOrderCostFen??null,settlement:session.status,
    coverage:api?'巨量 API 最近 12 轮北京时间自然日累计和最近 12 次模型判断。standard 是智擎版，marketing 是标准版。两版分别分析，按每轮版本及覆盖范围解释；缺失或失败的部分不能按零计算。旧轮次的 legacyDailyDataTopic 是标准版账户日报。转化为平台转化，读取时间是本机时间。缺少归因付费、平台更新时间、实时开关和场次增量。'
      :'本场已入账的最近 12 轮浏览器采样、12 次模型判断、20 条操作收据及本场事实复盘。'
        +'browserEditions 中 standard 为智擎版项目，marketing 为标准版单元。按版次和统计日分别报告，当日消耗 ≥ 0.1 元的列表读数为累计值。'
        +'spendFen 单位为分，paid 为广告归因付费次数，projectCount 为该版入选对象数。空表、失败、缺版和字段为 null 均按对应缺口说明，保留实测 0。'
        +'按各版平台更新时间、列表核对结果及采集备注判断可比性，采集备注每处最多三条。旧单版轮次仅有智擎数据。顶层 deltaSpendFen、deltaPaid 是智擎账本基线以来的增量，recentSpendFen、recentPaid 是智擎最近可比窗口增量。',evidence};
}

export class AIReviews {
  constructor({db,ai,readKnowledge,need,clock}) {
    Object.assign(this,{db,ai,readKnowledge,need,clock});
  }
  state(id) {
    const row=this.db.prepare('SELECT status,model,reasoning_effort,note,result FROM ai_reviews WHERE sid=?').get(id);
    if (!row) return null;
    const {reasoning_effort,result,...view}=row;
    const actionReviews=row.status==='done'?archivedActionReviews(this.db,id):[];
    return {...view,...(actionReviews.length && {actionReviews}),...(reasoning_effort && {reasoningEffort:reasoning_effort}),result:result && usableArchive(this.db,id)?shareResult(JSON.parse(result)):null};
  }
  knowledge(session) {
    const value=this.knowledgeProjection(session);
    const business=sharedBusinessReferences(this.db,session,this.clock());
    if (!business.length) return safeBusinessInput(value);
    return safeBusinessInput({...value,references:[...business,...(value?.references??[])].sort((a,b)=>(b.startedAtMs??b.recordedAtMs??0)-(a.startedAtMs??a.recordedAtMs??0)).slice(0,3)});
  }
  knowledgeProjection(session) {
    if (session.sampleSource==='api') {
      const rows=this.db.prepare(`SELECT j.sid,j.result FROM shows s JOIN ai_reviews j ON j.sid=s.id
        WHERE json_extract(s.config,'$.anchor')=? AND s.created<? AND json_extract(s.config,'$.goal')=?
          AND json_extract(s.config,'$.accountId')=? AND json_extract(s.config,'$.sampleSource')='api'
          AND json_extract(s.config,'$.reportEdition')=? AND j.status='done' AND j.evidence->>'$.businessFactsVersion'=1 AND j.completed_at<=?
        ORDER BY s.created DESC LIMIT 3`).all(session.anchor,session.createdAt,session.goal,session.accountId,session.reportEdition,session.createdAt);
      return {status:'ready',review:null,references:rows.filter(r=>usableArchive(this.db,r.sid)).map(({sid,result})=>({sessionId:sid,revision:1,
        aiPlanDraft:{source:'上场 API 场次 AI 复盘',nextPlan:shareResult(JSON.parse(result)).nextPlan.slice(0,4)}}))};
    }
    const stored=this.readKnowledge(session);
    const base=stored?{...stored,review:currentKnowledgeReview(stored.review,session)}:null;
    if (!session.goal || !session.anchor || !session.accountId || !Number.isSafeInteger(session.createdAt)) return base??null;
    const references=new Map();
    const factSessions=[];
    for (const ref of base?.references??[]) {
      const fact=ref.sessionId.startsWith('live-desk-');
      const key=fact?ref.sessionId.slice(5):ref.sessionId;
      if (fact) factSessions.push(key);
      references.set(key,{ref,at:count(ref.startedAtMs)??-1});
    }
    const {starts,plans}=this.browserPlansAtOpening(session,factSessions);
    if (!plans.length) return withSharedActionReviews(this.db,session,base??null);
    for (const row of starts) references.get(row.id).at=row.created;
    for (const row of plans) {
      if (!usableArchive(this.db,row.id)) continue;
      const ref=references.get(row.id)?.ref??{sessionId:row.id,revision:1,startedAtMs:row.created,recordedAtMs:row.completed_at};
      references.set(row.id,{at:row.created,ref:{...ref,
        ...(row.marketingRound && {browserEvidence:JSON.parse(row.marketingRound)}),
        aiPlanDraft:{source:'上场浏览器 AI 建议，须用本场证据重新验证',nextPlan:JSON.parse(row.plan).slice(0,4)},
      }});
    }
    return withSharedActionReviews(this.db,session,{...(base??{status:'ready',review:null}),references:[...references.values()]
      .sort((a,b)=>b.at-a.at).slice(0,3).map(item=>item.ref)});
  }
  browserPlansAtOpening(session,factSessions) {
    const ids=JSON.stringify(factSessions);
    const params=[session.anchor,session.createdAt,session.id??'',session.goal,session.accountId,session.createdAt,ids];
    // The dashboard polls this view. Plans available at opening are immutable,
    // while the live knowledge bridge can still finish loading its frozen refs.
    const key=JSON.stringify(params);
    if (this.openingPlans?.key===key) return this.openingPlans;
    const starts=factSessions.length?this.db.prepare(`SELECT id,created FROM shows WHERE id IN (SELECT value FROM json_each(?))
      AND json_extract(config,'$.accountId')=? AND json_extract(config,'$.anchor')=? AND json_extract(config,'$.goal')=?`)
      .all(ids,session.accountId,session.anchor,session.goal):[];
    const plans=this.db.prepare(`WITH archived AS (
        SELECT s.id,s.created,j.completed_at,json_extract(j.result,'$.nextPlan') AS plan, (
            SELECT json_object('evidenceId',fact.value->>'$.evidenceId','edition','marketing',
              'statDate',edition.value->>'$.statDate','platformAt',edition.value->>'$.platformAt',
              'projectCount',edition.value->>'$.projectCount','spendFen',edition.value->>'$.spendFen','paid',edition.value->>'$.paid')
            FROM json_each(j.evidence,'$.evidence') fact
            CROSS JOIN json_each(fact.value,'$.browserEditions') edition
            CROSS JOIN samples p ON p.id=fact.value->>'$.id' AND p.sid=s.id AND p.packet IS NULL
              AND p.at=fact.value->>'$.at' AND p.at BETWEEN s.created AND j.completed_at
            WHERE edition.key='marketing' AND fact.value->>'$.evidenceId'='round:'||p.id AND fact.value->>'$.reportEdition'='both'
              AND edition.value->>'$.status'='ok' AND json_type(edition.value,'$.projectCount')='integer' AND edition.value->>'$.projectCount'>0
              AND coalesce(edition.value->>'$.listReconciliation','') NOT IN ('mismatch','incomplete')
              AND json_type(edition.value,'$.spendFen')='integer' AND json_type(edition.value,'$.paid')='integer'
              AND edition.value->>'$.spendFen'>=0 AND edition.value->>'$.paid'>=0
              AND json_extract(edition.value,'$.status','$.projectCount','$.spendFen','$.paid','$.statDate','$.platformAt','$.listReconciliation') =
                  json_extract(p.summary->'$.browserEditions.marketing','$.status','$.projectCount','$.spendFen','$.paid','$.statDate','$.platformAt','$.listReconciliation')
            ORDER BY p.at DESC,p.rowid DESC LIMIT 1
          ) AS marketingRound
        FROM shows s CROSS JOIN ai_reviews j ON j.sid=s.id
        WHERE json_extract(s.config,'$.anchor')=? AND s.created<=? AND s.id<>? AND json_extract(s.config,'$.goal')=?
          AND json_extract(s.config,'$.accountId')=? AND coalesce(json_extract(s.config,'$.sampleSource'),'browser')='browser'
          AND s.status IN ('closed','stopped') AND j.status='done' AND j.evidence->>'$.businessFactsVersion'=1 AND j.completed_at<=? AND json_array_length(j.result,'$.nextPlan')>0
      ) SELECT * FROM archived WHERE id IN (SELECT value FROM json_each(?)) OR marketingRound IS NOT NULL
      ORDER BY created DESC,id LIMIT 3`).all(...params);
    this.openingPlans={key,starts,plans};
    return this.openingPlans;
  }
  authorize(id,model,reasoningEffort='') {
    this.db.prepare(`INSERT INTO ai_reviews(sid,model,reasoning_effort,status) VALUES(?,?,?,'armed')
      ON CONFLICT(sid) DO UPDATE SET model=excluded.model,reasoning_effort=excluded.reasoning_effort,status='armed',note=NULL
      WHERE ai_reviews.status IN ('armed','cancelled')`).run(id,model,reasoningEffort);
  }
  cancel(id) {
    this.need(id);
    this.db.prepare("UPDATE ai_reviews SET status='cancelled',note='已撤回收场复盘授权' WHERE sid=? AND status IN ('armed','pending','running')").run(id);
    if (this.active?.id===id) this.active.controller.abort();
  }
  cancelAll() {
    this.db.prepare("UPDATE ai_reviews SET status='cancelled',note='已撤回后台分析授权' WHERE status IN ('armed','pending','running')").run();
    this.active?.controller.abort();
  }
  settled(id) {
    this.db.prepare("UPDATE ai_reviews SET status='pending' WHERE sid=? AND status='armed'").run(id);
  }
  async step(signal) {
    if (this.active || signal.aborted) return;
    const row=this.db.prepare(`SELECT j.sid,j.model,j.reasoning_effort FROM ai_reviews j JOIN shows s ON s.id=j.sid
      WHERE j.status='pending' AND s.status IN ('closed','stopped') AND json_extract(s.config,'$.aiOff') IS NOT 1
        AND NOT EXISTS(SELECT 1 FROM action_review_jobs w WHERE w.sid=j.sid AND w.next_at IS NOT NULL)
      ORDER BY j.rowid LIMIT 1`).get();
    if (!row) return;
    const {sid,model}=row, controller=new AbortController();
    this.active={id:sid,controller};
    const active=AbortSignal.any([controller.signal,signal,AbortSignal.timeout(90_000)]);
    try {
      const session=this.need(sid);
      if (session.goal!=null && !permittedBusinessText(session.goal))throw new Error('原场目标超出已核实的平台归因口径，未发送复盘');
      const facts=safeBusinessInput(reviewFacts(this.db,session,this.readKnowledge(session)));
      const input=JSON.stringify(facts);
      if (!facts.evidence.length) throw new Error('本场缺少已保存的复盘依据');
      if (Buffer.byteLength(input)>120_000) throw new Error('本场复盘材料超过输入上限');
      const connection=await this.ai.status();
      if (!connection.connected || !connection.sharing || connection.pending) throw new Error('ChatGPT 连接或额度授权不可用');
      active.throwIfAborted();
      // Mark the attempt before the network call. A crash cannot cause a second paid request.
      if (!this.db.prepare("UPDATE ai_reviews SET status='running',requested_at=?,evidence=? WHERE sid=? AND status='pending'")
        .run(this.clock(),input,sid).changes) return;
      const response=await this.ai.analyze({model,...(row.reasoning_effort && {reasoningEffort:row.reasoning_effort}),input,instructions,signal:active});
      active.throwIfAborted();
      const result=shareResult(validate(response,new Set(facts.evidence.map(r=>r.evidenceId))));
      this.db.prepare("UPDATE ai_reviews SET status='done',result=?,completed_at=?,note=NULL WHERE sid=? AND status='running'")
        .run(JSON.stringify(result),this.clock(),sid);
    } catch (error) {
      const status=signal.aborted?'interrupted':'failed';
      this.db.prepare("UPDATE ai_reviews SET status=?,note=? WHERE sid=? AND status IN ('pending','running')")
        .run(status,signal.aborted?'服务退出，未自动重试':String(error?.message||'复盘失败').slice(0,300),sid);
    } finally {this.active=null;}
  }
}
