import {createHash} from 'node:crypto';
import {captureApiSample} from './api-sample.mjs';
import {accountGapLabels} from './plan-evidence.mjs';
import {activityWindows,usesSavedAdProbe} from './activity-windows.mjs';
import {analysisEvidenceIssue,evidenceLifetimeMs} from './analysis-evidence.mjs';
import {eligibleEvidence,roundEvidence,analysisPrompt} from './observations.mjs';
import {basicReportTopics} from '../observation/api-daily.mjs';
import {adSwitchIdField} from '../observation/ad-switches.mjs';
import {detailTopicMatches} from '../observation/ad-detail-report.mjs';
import {sample} from './store.mjs';
import {safeBusinessInput} from './business-privacy.mjs';
import {readAmountEvidence} from './amount-actions.mjs';
import * as assets from './premium-actions.mjs';
import {sharingProof,currentSharedFrame,sharedSummaryFor,stillShared,recheckSharing,recheckRoundAccess,saveFrameUse,planInsightPermission,initPlanInsights} from './plan-insights.mjs';
import {transaction} from '../runtime/store.mjs';

const minute=60_000;
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const editions=['standard','marketing'];
const counts=['spendFen','impressions','clicks','conversions'];
const count=n=>Number.isSafeInteger(n) && n>=0;
const metrics=row=>counts.every(k=>count(row?.[k]));
const fresh=(at,now)=>count(at) && at<=now && now-at<minute;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const automaticProjects=s=>s.automaticProjectIds??s.projectIds;
export const usesManagedFusion=s=>s?.sampleSource!=='api' && (s?.dualSource===true || s?.projectIds?.length>0) &&
  s.aiOff!==true && (s.mode==='suggest' || s.mode==='auto');
export const usesDualCapture=s=>s?.dualSource===true || s?.continueDualCapture===true || usesManagedFusion(s);
export const fusionContext=' fusion 含本场同户 API 报表及浏览器实测。按版本、对象 ID、统计日、来源和时间分别解释。'
  +'standard 是智擎项目，marketing 是标准版单元；同 ID 不跨版关联。API conversions 是平台转化，浏览器 paid 是广告归因付费，不相加。'
  +'accountMetrics 是本户证据，金额单位为分。todaySpendFen 是北京时间今日账户消耗。observedSpendFen 只含保存排期后实际可比采集的差额，'
  +'managedSpendFen 只含这次 AI 接管后的可比差额。from 是实测观测基线，managedFrom 是接管时间，managedBaselineFrom 是接管后首个实测基线。'
  +'缺少可比点显示未知。同户日报可能含场外消耗，不承诺是本场实耗。浏览器入选对象监控增量不替代账户增量。'
  +'API sampledAt 是本机开始读取时刻，平台更新时间未知。各版各层独立，素材不可擅自归到广告。根据返回覆盖范围说明局限。'
  +'可选的 fusion.planSummary 是已获本场授权的脱敏跨户统计，slot 只是本轮序号。汇总仅供判断共性风险、收紧本户放量；不能给其他户、未授权对象提执行指令。'
  +'共同窗口只覆盖已观测同版对象，attributedPaid 为平台归因付费次数；lagConfirmed 为 false 时只描述已观察值。'
  +'只有当前两源均核实的本场智擎项目可提出启停。浏览器等价刷新仍保留实际读取时间；若有 comparisonWindow，其中列出账本已核实的两个原始平台观测点和近期增量。';

export function browserEvidenceDigest(full) {
  // Wall time advances even when the two pages return precisely the same evidence.
  const content=JSON.stringify([full.accountId,full.company,full.projects,full.browserEditions],
    (key,value)=>['capturedAt','materialObservedAt'].includes(key)?undefined:value);
  return createHash('sha256').update(content).digest('hex');
}

function identityMatches(row,scope,edition) {
  return row && Object.entries({source:'oceanengine-api',company:scope.company,accountId:scope.accountId,
    advertiserId:scope.accountId,planId:scope.planId,edition,statDate:scope.statDate,startDate:scope.statDate,endDate:scope.statDate})
    .every(([key,value])=>row[key]===undefined || row[key]===value);
}

function apiIssue(frame,scope,now,since) {
  if (!frame) return '等待该户本分钟的 API 报表';
  if (frame.source!=='oceanengine-api' || frame.company!==scope.company || frame.accountId!==scope.accountId ||
      (frame.advertiserId!==undefined && frame.advertiserId!==scope.accountId) ||
      (frame.planId??null)!==scope.planId || frame.reportEdition!=='both') return 'API 来源、公司、户号、排期或版别不匹配';
  if (!fresh(frame.sampledAt,now) || frame.sampledAt<since || frame.statDate!==day.format(now) ||
      frame.statDate!==day.format(frame.sampledAt)) return 'API 报表已过期、跨日或早于本场授权';
  if (frame.collectionStatus!=='ok') return '本轮两版 API 报表为空、缺失或读取失败';
  if (frame.completedAt!==undefined && (!count(frame.completedAt) || frame.completedAt<frame.sampledAt ||
      frame.completedAt>now || day.format(frame.completedAt)!==frame.statDate)) return 'API 报表完成时间无效或跨日';
  for (const edition of editions) {
    const group=frame.editionReports?.[edition], match={...scope,statDate:frame.statDate};
    if (!identityMatches(group,match,edition) || !['ok','empty'].includes(group.status) ||
        Object.keys(group.errors??{}).length || group.dailyDataTopic!==basicReportTopics[edition] ||
        (group.totals!==null && !metrics(group.totals))) return 'API 分版日报缺失、读取失败或报表主题不符';
    for (const level of ['ad','material']) {
      const report=group.apiReports?.[level];
      if (!identityMatches(report,match,edition) || (report.level!==undefined && report.level!==level) ||
          !detailTopicMatches(level,report.dataTopic,edition) ||
          (level==='ad' && report.idField!==adSwitchIdField(edition)) || !Array.isArray(report.rows) ||
          !report.rows.every(row=>identityMatches(row,match,edition) && /^\d+$/u.test(row.id) && typeof row.id==='string' && metrics(row))) {
        return 'API 广告或素材缺少同户同版的对象证据';
      }
    }
    for (const at of [group.dailyReadAt,group.adReadAt,group.materialReadAt]) {
      if (at!==undefined && (!count(at) || at<frame.sampledAt || at>now || day.format(at)!==frame.statDate)) return 'API 分版读取时间无效或跨日';
    }
  }
  return analysisEvidenceIssue(frame,frame.sampledAt,now);
}

function browserIssue(point,s,company,now,since,maxAge=minute) {
  if (!point) return '等待本场本分钟的浏览器采样完成';
  const readonly=s.dualSource===true && !(s.observedProjectIds??s.projectIds).length;
  if (point.source!==(readonly?'oceanengine-browser':undefined) || point.company!==company || point.accountId!==s.accountId ||
      point.reportEdition!=='both' || point.metricsEdition!=='standard') return '浏览器证据与本场公司、户号或版别不匹配';
  const issue=analysisEvidenceIssue(point,point.at,now);
  if (issue) return issue;
  const inWindow=at=>count(at) && at<=now && now-at<maxAge && at>=since;
  if (!inWindow(point.at) || point.statDate!==day.format(now)) return '浏览器采样已过期、跨日或早于本场授权';
  if (readonly && point.browserCollectionStatus!=='ok') return '等待两版浏览器观测完整返回';
  if (!readonly && !['ok','baseline','unchanged'].includes(point.collectionStatus)) return '智擎账本未核实同一平台时点和连续数据';
  for (const edition of editions) {
    const group=point.browserEditions?.[edition];
    if (!group || !['ok','empty'].includes(group.status) || group.statDate!==point.statDate ||
        !inWindow(group.capturedAt) ||
        (group.platformAt!=null && (group.platformAt>group.capturedAt || now-group.platformAt>evidenceLifetimeMs))) {
      return '等待当日两版完整、新鲜的浏览器观测';
    }
  }
  return null;
}

function matchedProject(frame,id) {
  const report=frame.editionReports.standard.apiReports.ad;
  return !report.ambiguousIds?.includes(id) && report.rows.filter(row=>row.id===id).length===1;
}

// The public report client normally enforces this on its HTTP boundary. Check it
// here as well before captureApiSample removes the per-request routing fields.
function scopedClient(client,accountId,checkDeadline) {
  function check(row,edition,date,level) {
    if (row?.source!=='oceanengine-api' || row.advertiserId!==accountId ||
        row.startDate!==date || row.endDate!==date || (level==='daily'
          ? row.edition!==edition || row.dataTopic!==basicReportTopics[edition]
          : row.level!==level || !detailTopicMatches(level,row.dataTopic,edition))) throw new Error('报表返回了其他来源、户号、日期或版别');
    return row;
  }
  return {
    async readReportRange(id,from,to,options) {
      checkDeadline();
      return check(await client.readReportRange(id,from,to,options),options.edition,from,'daily');
    },
    async readReportDetails(query,options) {
      checkDeadline();
      return check(await client.readReportDetails(query,options),query.edition,query.startDate,query.level);
    },
  };
}

// Whitelist the current account's numbers. Never forward a plan summary,
// another account's receipt, project grants, or arbitrary receipt properties.
function accountMetrics(s,frame) {
  const local=frame.accountObservation;
  const bound=local && frame.source==='oceanengine-api' && frame.planId!=null && local.planId===s.planId &&
    local.planId===frame.planId && local.at===frame.sampledAt && local.company===frame.company &&
    local.accountId===frame.accountId && frame.accountId===s.accountId;
  const number=n=>count(n)?n:null;
  const versions=Object.fromEntries(editions.map(ed=>{
    const g=frame.editionReports?.[ed],p=bound?local.versions?.[ed]:null;
    const scope={company:frame.company,planId:frame.planId,accountId:s.accountId,statDate:frame.statDate};
    const point=identityMatches(p,scope,ed) && (!p.scope || identityMatches(p.scope,scope,ed))?p:null;
    const current=frame.accountId===s.accountId && identityMatches(g,{company:frame.company,planId:frame.planId,
      accountId:s.accountId,statDate:frame.statDate},ed) && !g.errors?.daily && ['ok','partial'].includes(g.status);
    return [ed,{todaySpendFen:current?number(g.totals?.spendFen):null,
      observedSpendFen:number(point?.observedSpendFen),from:number(point?.from),
      managedSpendFen:bound && local.managedFrom===s.managedFrom?number(point?.managedSpendFen):null,
      managedBaselineFrom:bound && local.managedFrom===s.managedFrom?number(point?.managedBaselineFrom):null,
      sampledAt:number(frame.sampledAt),receivedAt:current?number(g.dailyReadAt??frame.completedAt):null,platformAt:null,
      comparable:point?.comparable===true,complete:point?.complete===true,fresh:point?.fresh===true,
      gaps:point?accountGapLabels(point.gapCodes):['未绑定本户排期增量证据']}];
  }));
  const points=Object.values(versions),known=key=>points.map(p=>p[key]).filter(count);
  const sum=key=>{const values=known(key);return values.length?number(values.reduce((a,b)=>a+b,0)):null;};
  const first=key=>known(key).length?Math.min(...known(key)):null;
  return {accountId:s.accountId,scope:'account',source:'oceanengine-api',statDate:frame.statDate,versions,
    from:first('from'),managedFrom:number(s.managedFrom),managedBaselineFrom:first('managedBaselineFrom'),
    todaySpendFen:sum('todaySpendFen'),observedSpendFen:sum('observedSpendFen'),managedSpendFen:sum('managedSpendFen'),
    platformAt:null,receivedAt:number(frame.completedAt),complete:points.every(p=>p.complete),fresh:points.every(p=>p.fresh)};
}

const pick=(obj,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(obj??{},k)).map(k=>[k,obj[k]]));
const reportKeys=['dataTopic','idField','sortField','page','pageSize','total','pagesRead','sampledRows','complete','stablePages'];
const idLabels={ad:/^(?:(?:广告|广告单元|推广单元|单元|广告计划|计划|推广|投放项目|项目|对象)\s?ID|编号)$/u,
  material:/^(?:(?:素材|素材库素材|对象)\s?ID|编号)$/u};
// Receipts can contain app-specific extensions. Re-project nested reports;
// neither extensions nor arbitrary fields on totals are part of model consent.
function assertModelRoundScope(r,s,company) {
  if (!r || r.error) return;
  const belongs=x=>x && (x.accountId==null || x.accountId===s.accountId) && (x.advertiserId==null || x.advertiserId===s.accountId) &&
    (x.company==null || x.company===company) && (x.planId==null || x.planId===(s.planId??r.planId)) &&
    (x.sid==null || x.sid===s.id) && (x.sessionId==null || x.sessionId===s.id);
  if (!belongs(r)) throw new Error('本户采样归属不符');
  const projects=rows=>!rows || Array.isArray(rows) && rows.every(row=>belongs(row) && (!row.materials ||
    Array.isArray(row.materials) && row.materials.every(belongs)));
  if (!projects(r.projects) || Object.values(r.browserEditions??{}).some(g=>!belongs(g) || !projects(g.projects))) throw new Error('浏览器对象不属于本户');
  for (const g of Object.values(r.editionReports??{single:r})) {
    if (!belongs(g) || g.totals && !belongs(g.totals) || Object.values(g.apiReports??{}).some(v=>
      !belongs(v) || !Array.isArray(v.rows) || !v.rows.every(belongs))) throw new Error('API 细项不属于本户');
  }
}
const funnelColumns=['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率'];
function cleanFunnel(view) {
  const trim=rows=>{
    for (const row of rows??[]) if (row.funnel) row.funnel=Object.fromEntries(funnelColumns
      .filter(k=>k.endsWith('率')?Number.isFinite(row.funnel[k]) && row.funnel[k]>=0 && row.funnel[k]<=1:count(row.funnel[k]))
      .map(k=>[k,row.funnel[k]]));
  };
  trim(view?.projects);
  if (view?.browserEditions) for (const [ed,g] of Object.entries(view.browserEditions)) {
    if (editions.includes(ed)) trim(g.projects);else delete view.browserEditions[ed];
  }
  return view;
}
export function accountRoundView(r,s,company) {
  assertModelRoundScope(r,s,company);
  const v=roundEvidence(r);
  if (!v || r.source!=='oceanengine-api') return cleanFunnel(v);
  const cleanReports=reports=>Object.fromEntries(Object.entries(reports??{}).filter(([k])=>k==='ad'||k==='material')
    .map(([k,report])=>[k,{...pick(report,reportKeys),...(typeof report.idLabel==='string' && idLabels[k].test(report.idLabel) && {idLabel:report.idLabel}),
      ...(report.ambiguousIds?.length && {ambiguousIds:report.ambiguousIds.filter(x=>typeof x==='string' && /^\d+$/u.test(x))}),
      rows:report.rows.map(row=>pick(row,['id',...counts]))}]));
  if (v.apiReports) v.apiReports=cleanReports(v.apiReports);
  if (v.editionReports) v.editionReports=Object.fromEntries(Object.entries(v.editionReports).filter(([ed])=>editions.includes(ed))
    .map(([ed,g])=>[ed,{...pick(g,['status','dailyDataTopic','dailyReadAt','adReadAt','materialReadAt']),
      totals:g.totals?pick(g.totals,counts):null,apiReports:cleanReports(g.apiReports),
      errors:Object.fromEntries(['daily','ad','material'].filter(k=>g.errors?.[k]).map(k=>[k,'该项读取失败']))}]));
  return v;
}

const roundSources=new WeakMap();
const observedId=v=>typeof v==='string' && /^\d{1,180}$/u.test(v);
const textStatus=v=>typeof v==='string' && v.length<=120?v:null;
const refsFor=(refs,accountId,projectId,objectId)=>Array.isArray(refs)?refs.slice(0,2).flatMap(v=>{
  if (typeof v==='string') return v.length<=160 && /^(?:round:|inventory:)/u.test(v)?[v]:[];
  if (!v || v.accountId!=null && v.accountId!==accountId || v.projectId!=null && v.projectId!==projectId ||
    v.taskId!=null && v.taskId!==objectId || v.materialId!=null && v.materialId!==objectId) return [];
  if (typeof v.sampleId==='string' && v.sampleId.length<=100 && count(v.platformAt) && count(v.capturedAt))
    return [{sampleId:v.sampleId,platformAt:v.platformAt,capturedAt:v.capturedAt}];
  return count(v.startedAt) && count(v.readAt)?[{startedAt:v.startedAt,readAt:v.readAt}]:[];
}):[];
function modelObjects(s,current,frame,now,visibleProjects,guidance) {
  // Only a real, scoped dual-source read may bind a DB. Never accept an
  // arbitrary caller's "actionEvidence" or "planSummary" extension.
  const ctx=roundSources.get(frame);
  if (!ctx || ctx.sid!==s.id || ctx.rev!==s.revision || current.id!==ctx.rid || frame.accountId!==s.accountId ||
      s.planId!==frame.planId || current.company!==frame.company || !s.planAiMember || !fresh(frame.sampledAt,now)) return null;
  const group=current.browserEditions?.standard;
  if (!['ok','empty'].includes(group?.status) || group.error || !count(group.capturedAt) || !fresh(group.capturedAt,now)) return null;
  const rows=group.projects??current.projects;
  if (!Array.isArray(rows)) return null;
  const grants=(s.policyV1?.extraGrants??[]).filter(g=>g.accountId===s.accountId && g.edition==='standard' && g.expiresAt>now);
  const preferred=new Set(grants.map(g=>g.projectId)),byId=new Map();
  for (const p of rows) if (p && observedId(p.id))
    byId.set(p.id,byId.has(p.id) || p.entityType==='unit' || p.accountId!=null && p.accountId!==s.accountId ||
      p.projectId!=null && p.projectId!==p.id?null:p);
  const original={...current,reportEdition:'standard'},projects=[];
  const objects=assets.managedAssetObjects(ctx.db,s,current,now);
  const observed=new Set(s.observedProjectIds??s.projectIds),extras=new Set();
  for (const v of objects) if (observed.has(v.projectId) && !byId.has(v.projectId)) extras.add(v.projectId);
  const parents=[...[...byId].filter(([id,row])=>observed.has(id) && row),...[...extras].map(id=>[id,null])]
    .filter(([id,row])=>row && matchedProject(frame,id) || objects.some(v=>v.projectId===id))
    .sort(([a],[b])=>Number(preferred.has(b))-Number(preferred.has(a)));
  for (const [projectId,p] of parents.slice(0,20)) {
    // Positive inventory can include zero-spend objects absent from one or
    // both performance reports. Show the inventory evidence strictly read-only.
    const matched=!!p && matchedProject(frame,projectId);
    function amount(kind) {
      if (!matched) return null;
      try {return readAmountEvidence({kind,edition:'standard',accountId:s.accountId,projectId},original).expectedFen;}
      catch {return null;}
    }
    const children=new Map(),tasks=[];
    for (const m of p?.materials??[]) {
      if (observedId(m?.id)) children.set(m.id,children.has(m.id) || (m.accountId!=null && m.accountId!==s.accountId) ||
        (m.projectId!=null && m.projectId!==projectId)?null:m);
    }
    const materials=new Map();
    for (const [id,m] of children) {
      if (!m || materials.size>=12 || m.name==='直播间画面') continue;
      materials.set(id,{materialId:id,enabled:typeof m.enabled==='boolean'?m.enabled:null,readOnly:true,refs:['round:'+current.id]});
    }
    for (const v of objects) {
      if (v.projectId!==projectId || v.accountId!=null && v.accountId!==s.accountId) continue;
      const refs=refsFor(v.refs,s.accountId,projectId,v.taskId??v.materialId);
      const enabled=typeof v.enabled==='boolean'?v.enabled:null;
      const readOnly=!matched || v.readOnly!==false || v.stable!==true || refs.length!==2 || enabled===null;
      if (v.kind==='material' && observedId(v.materialId) && v.taskId==null) {
        const prior=children.get(v.materialId);
        if (prior===null || typeof prior?.enabled==='boolean' && prior.enabled!==enabled) continue;
        materials.set(v.materialId,{materialId:v.materialId,enabled,readOnly,refs});
      } else if (v.kind==='premium' && observedId(v.taskId) && v.materialId==null) {
        const mode=['percent','absolute'].includes(v.pricingMode)?v.pricingMode:null;
        const rate=mode==='percent' && typeof v.rate==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(v.rate) && v.rate.length<=22?v.rate:null;
        const parentBidFen=count(v.parentBidFen)?v.parentBidFen:null,taskBidFen=count(v.taskBidFen)?v.taskBidFen:null;
        tasks.push({taskId:v.taskId,enabled,status:textStatus(v.status),pricingMode:mode,rate,parentBidFen,taskBidFen,
          readOnly:readOnly || !mode || parentBidFen===null || taskBidFen===null || mode==='percent' && rate===null,refs});
      }
    }
    projects.push({projectId,enabled:typeof p?.enabled==='boolean'?p.enabled:null,budgetFen:amount('budget'),bidFen:amount('bid'),
      ...(matched?{}:{readOnly:true,basis:'inventory'}),refs:p?['round:'+current.id]:[],
      materials:[...materials.values()].sort((a,b)=>Number(a.readOnly)-Number(b.readOnly)).slice(0,16),tasks});
  }
  const result={edition:'standard',roundId:current.id,platformAt:group.platformAt??null,projects,omittedProjects:parents.length-projects.length,
    coverage:'仅列本户本轮核对到的字段。未出现、只读、或旧值为空的对象不可提出对应类型化动作。'};
  if (s.mode==='suggest' && s.dualSource===true && current.source==='oceanengine-browser' && !automaticProjects(s).length &&
      guidance && count(guidance.version) && guidance.version>0 && guidance.version===s.guidanceVersion &&
      group.status==='ok' && !['incomplete','mismatch'].includes(group.listReconciliation) &&
      (group.edition==null || group.edition==='standard') && (group.entityType==null || group.entityType==='project')) {
    const options=[];
    for (const row of visibleProjects) {
      const source=byId.get(row.id);
      if (!source || typeof row.enabled!=='boolean' || row.enabled!==source.enabled ||
          (source.edition!=null && source.edition!=='standard') || (source.entityType!=null && source.entityType!=='project') ||
          !matchedProject(frame,row.id)) continue;
      options.push({projectId:row.id,enabled:row.enabled,action:row.enabled?'pause':'enable'});
      if (options.length===20) break;
    }
    if (options.length) result.shadowSwitchAdvice={edition:'standard',adviceOnly:true,projects:options};
  }
  while (Buffer.byteLength(JSON.stringify(result))>18_000 && result.projects.length) {result.projects.pop();result.omittedProjects++;}
  return result;
}
function assertTypedMatches(projection,proposals) {
  const bad=()=>{throw new Error('类型化提案的对象、父子关系或原值不在本轮模型可用证据中');};
  for (const a of proposals) {
    const ps=projection?.projects?.filter(p=>p.projectId===a.projectId);
    if (ps?.length!==1) bad();
    const [p]=ps;
    if (['budget','bid'].includes(a.kind)) {if (!count(p[a.kind+'Fen']) || p[a.kind+'Fen']!==a.expectedFen) bad();continue;}
    const material=a.kind==='materialSwitch';
    if (!material && !['premiumRate','premiumSwitch'].includes(a.kind)) bad();
    const key=material?'materialId':'taskId',items=(material?p.materials:p.tasks).filter(c=>c[key]===a[key]);
    if (items.length!==1 || items[0].readOnly!==false) bad();
    const t=items[0];
    if (a.kind==='premiumRate'? (t.pricingMode!=='percent' || t.rate===null || t.rate!==a.expectedRate):
      (typeof t.enabled!=='boolean' || t.enabled!==a.expectedEnabled)) bad();
  }
  return true;
}

export function managedPrompt(s,current,previous,recent,references,frame,basis,now,shared=null,operatorGuidance=null) {
  if (!s.accountId || frame.accountId!==s.accountId || s.planId!=null && frame.planId!=null && s.planId!==frame.planId || (s.company!=null && frame.company!==s.company) ||
      [current,previous].some(r=>r && ((r.accountId!=null && r.accountId!==s.accountId) ||
        (r.company!=null && r.company!==frame.company) || (r.planId!=null && s.planId!=null && r.planId!==s.planId)))) {
    throw new Error('融合输入的公司、户号或排期归属不符');
  }
  // Check nested identities before the ordinary prompt projection drops them.
  for (const point of [current,previous]) if (point) assertModelRoundScope(point,s,frame.company);
  const projectIds=automaticProjects(s);
  const input=JSON.parse(analysisPrompt({...s,projectIds},current,previous,recent,references,operatorGuidance));
  const groups=current.browserEditions;
  const readonly=current.source==='oceanengine-browser';
  const browser=readonly?input.current:roundEvidence({...current,source:'oceanengine-browser',browserEditions:{
    standard:{...groups.standard,projects:current.projects},marketing:groups.marketing}});
  for (const edition of editions) browser.browserEditions[edition].capturedAt=groups[edition].capturedAt;
  cleanFunnel(browser);cleanFunnel(input.current);cleanFunnel(input.previous);
  const api=accountRoundView({...frame,at:frame.sampledAt},s,frame.company);
  input.fusion={company:frame.company,accountId:s.accountId,sessionId:s.id,planId:s.planId??null,browserRoundId:current.id,
    accountMetrics:accountMetrics(s,frame),api:{...api,company:frame.company,accountId:s.accountId,planId:frame.planId??null},browser};
  const objects=modelObjects(s,current,frame,now,browser.browserEditions.standard.projects,operatorGuidance);
  if (objects) input.fusion.actionEvidence=objects;
  const summary=sharedSummaryFor(s,current,frame,shared,now);
  if (summary) input.fusion.planSummary=summary;
  // A read-only report has the same edition-grouped browser evidence in current.
  // Keep one copy of the rows when joining it to the API report.
  if (readonly) input.current={source:browser.source,at:browser.at,browserEvidence:'fusion.browser'};
  if (basis && basis.id===current.evidenceRoundId && current.browserEvidenceSince===basis.browserEvidenceSince &&
      current.browserEvidenceDigest===basis.browserEvidenceDigest && eligibleEvidence(s,basis,previous,now)) {
    input.fusion.comparisonWindow={fromRoundId:previous.id,toRoundId:basis.id,fromPlatformAt:previous.platformAt,
      toPlatformAt:basis.platformAt,recentSpendFen:basis.recentSpendFen,recentPaid:basis.recentPaid};
  }
  let payload=JSON.stringify(input);
  if (Buffer.byteLength(payload)>220_000) {
    // The exact managed Zhiqing rows are already present in current.projects.
    // Keep coverage and preferentially retain the rows that can inform a switch.
    const ids=new Set([...(s.observedProjectIds??[]),...projectIds]);
    for (const round of [input.current,input.previous]) if (round?.projects) round.projects=round.projects.filter(row=>ids.has(row.id));
    const zh=browser.browserEditions.standard;
    if (!readonly) {
      zh.projects=zh.projects.filter(row=>ids.has(row.id));
      zh.entitiesSampled=zh.projects.length;
    }
    payload=JSON.stringify(input);
    while (objects?.shadowSwitchAdvice && Buffer.byteLength(payload)>220_000) {
      const options=objects.shadowSwitchAdvice.projects;
      options.pop();
      if (!options.length) delete objects.shadowSwitchAdvice;
      payload=JSON.stringify(input);
    }
    while (Buffer.byteLength(payload)>220_000 && input.openingReferences?.length) {
      input.openingReferences.pop();
      payload=JSON.stringify(input);
    }
    while (objects?.projects.length && Buffer.byteLength(payload)>220_000) {
      objects.projects.pop();objects.omittedProjects++;
      payload=JSON.stringify(input);
    }
    if (Buffer.byteLength(payload)>220_000) throw new Error('本分钟两源证据超过模型输入上限');
  }
  const final=safeBusinessInput(JSON.parse(payload));
  if (objects) roundSources.get(frame).sent=final.fusion.actionEvidence;
  return JSON.stringify(final);
}

// A scheduled account read can also serve an independently authorized session.
// Its recipient must survive both the request start and completion checks.
export function accountReportReader(db,accountId,at,validAt=at) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_fusion_sources'").get()) return null;
  return db.prepare(`SELECT s.id AS sid,s.revision AS rev,json_extract(s.config,'$.accountId') AS accountId,w.company,
      coalesce(json_extract(s.config,'$.dualSource'),0) AS explicit,json_extract(s.config,'$.aiOff') AS aiOff
    FROM shows s JOIN managed_fusion_sources f ON f.sid=s.id AND f.rev=s.revision CROSS JOIN workspace_owner w
    WHERE w.id=1 AND s.status='running'
      AND (json_extract(s.config,'$.dualSource')=1 OR json_extract(s.config,'$.continueDualCapture')=1 OR
        (s.blocked IS NULL AND s.mode IN ('suggest','auto') AND json_array_length(s.config,'$.projectIds')>0))
      AND json_extract(s.config,'$.sampleSource')='browser'
      AND (json_extract(s.config,'$.dualSource')=1 OR json_extract(s.config,'$.continueDualCapture')=1 OR json_extract(s.config,'$.planId') IS NULL)
      AND (json_extract(s.config,'$.stopAtPlanEnd') IS NOT 1 OR EXISTS(SELECT 1 FROM plan_account_slots ps WHERE
        ps.plan_id=json_extract(s.config,'$.planId') AND ps.account_id=json_extract(s.config,'$.accountId') AND ps.ends_at>?))
      AND json_extract(s.config,'$.accountId')=?
      AND f.since<=? AND f.invalid_at<?`).get(validAt,accountId,at,at)??null;
}

export function recordAccountReport(db,reader,frame,completedAt) {
  if (!reader || frame?.source!=='oceanengine-api' || frame.reportEdition!=='both') return;
  const current=accountReportReader(db,reader.accountId,frame.sampledAt,completedAt);
  if (current?.sid!==reader.sid || (current.rev!==reader.rev && current.aiOff!==1) || current.company!==reader.company) return;
  const scoped={...frame,accountId:reader.accountId,company:reader.company,planId:null,completedAt};
  db.prepare(`UPDATE managed_fusion_sources SET attempted_at=?,data=?,issue=NULL WHERE sid=? AND rev=?
    AND (attempted_at IS NULL OR attempted_at<=?)`).run(frame.sampledAt,JSON.stringify(scoped),reader.sid,current.rev,frame.sampledAt);
}

export class ManagedFusion {
  constructor(db,{clock,latestApi}) {
    this.db=db;
    initPlanInsights(db);
    this.clock=clock;
    this.latestApi=latestApi;
    this.company=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
    db.exec(`CREATE TABLE IF NOT EXISTS managed_fusion_sources (
      sid TEXT PRIMARY KEY REFERENCES shows(id), rev INTEGER NOT NULL, since INTEGER NOT NULL,
      invalid_at INTEGER NOT NULL DEFAULT -1, attempted_at INTEGER, data TEXT, issue TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS managed_model_minutes (
      sid TEXT NOT NULL REFERENCES shows(id), minute INTEGER NOT NULL, rev INTEGER NOT NULL,
      round_id TEXT NOT NULL UNIQUE REFERENCES samples(id), api_at INTEGER NOT NULL, api_plan TEXT,
      api_digest TEXT NOT NULL, api_evidence TEXT NOT NULL, PRIMARY KEY(sid,minute), UNIQUE(sid,api_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS managed_fusion_gaps (
      sid TEXT NOT NULL REFERENCES shows(id), minute INTEGER NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY(sid,minute)
    ) STRICT`);
    db.exec(`UPDATE samples SET analysis='skipped',note='本分钟分析已领取，服务中断且未保存模型结果，不重复发送'
      WHERE analysis IN ('pending','running') AND id IN (SELECT round_id FROM managed_model_minutes)`);
    this.windows=activityWindows(db);
    this.grants=db.prepare('SELECT rev,since,attempted_at,invalid_at FROM managed_fusion_sources WHERE sid=?');
    this.state=db.prepare('SELECT * FROM managed_fusion_sources WHERE sid=?');
    this.activeJobs=db.prepare(`SELECT j.plan_id FROM plan_account_slots s JOIN plan_capture_jobs j USING(plan_id,account_id)
      WHERE s.account_id=? AND s.starts_at<=? AND s.ends_at>? LIMIT 2`);
    this.jobs=db.prepare('SELECT status,attempted_at,auth_state FROM plan_capture_jobs WHERE plan_id=? AND account_id=?');
    this.claims=db.prepare('SELECT sid,rev,api_at,api_digest,api_plan,round_id FROM managed_model_minutes WHERE round_id=?');
    this.newest=db.prepare('SELECT rowid AS sequence,* FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1');
  }

  grant(s,{keepCollection=false}={}) {
    const current=this.grants.get(s.id);
    if (current?.rev===s.revision) return current;
    if (current && keepCollection) {
      this.db.prepare('UPDATE managed_fusion_sources SET rev=? WHERE sid=?').run(s.revision,s.id);
      return this.grants.get(s.id);
    }
    this.db.prepare(`INSERT INTO managed_fusion_sources(sid,rev,since) VALUES(?,?,?)
      ON CONFLICT(sid) DO UPDATE SET rev=excluded.rev,since=excluded.since,data=NULL,attempted_at=NULL,issue=NULL
      WHERE rev<>excluded.rev`).run(s.id,s.revision,s.revision===1?s.createdAt:this.clock());
    return this.grants.get(s.id);
  }

  scope(s,now) {
    const account=s.accountId;
    const standalone=s.dualSource || s.continueDualCapture;
    const own={company:this.company,accountId:account,planId:null};
    if (s.planId && this.jobs.get(s.planId,account)) {
      const slot=this.windows.forPlan(s.planId,account);
      if (s.planAiMember && usesSavedAdProbe(slot?.capture_policy)) return {...own,planId:s.planId};
      if (!standalone || (slot && ((now>=slot.starts_at && now<slot.ends_at) ||
          this.windows.observation(slot,now,this.canProbe).status==='active'))) return {...own,planId:s.planId};
    }
    const scheduled=this.activeJobs.all(account,now,now);
    if (standalone && (scheduled.length>1 || (s.planId && scheduled.length))) {
      // Keep the explicit session's own account report. Overlapping plans never acquire each other's attribution.
      return {...own,shared:true};
    }
    if (scheduled.length>1) return {issue:'同户有多个同时采集的排期，请使用本场关联的排期'};
    // An unlinked show may reuse the unique account's inferred collection
    // window. The show retains its own authorization revision and expiry.
    let planId=scheduled[0]?.plan_id??null,probeDue=false;
    if (!planId && this.canProbe && this.latestApi) {
      const owner=this.windows.owner(account,now);
      if (owner && ['early','extended','handoff'].includes(owner.mode)) {
        const slot=this.windows.forPlan(owner.plan_id,account);
        if (this.windows.observation(slot,now,true).status==='active' && (!standalone || !s.planId || s.planId===owner.plan_id)) planId=owner.plan_id;
        else if (!s.planId || standalone) {
          const retry=this.db.prepare('SELECT next_at FROM plan_capture_limits WHERE scope=?').get('probe/'+account);
          probeDue=now>=(retry?.next_at??0);
        }
      }
    }
    return {company:this.company,accountId:account,planId,...(probeDue && {probeDue})};
  }

  since(state,accountId) {
    const revoked=this.db.prepare('SELECT revoked_at FROM plan_capture_revocations WHERE account_id=?').get(accountId);
    return Math.max(state.since,state.invalid_at+1,(revoked?.revoked_at??-1)+1);
  }

  rejectGrant(s,at,note) {
    this.db.prepare(`UPDATE managed_fusion_sources SET invalid_at=max(invalid_at,?),data=NULL,issue=? WHERE sid=? AND
      (rev=? OR (? IS NOT NULL AND attempted_at=? AND EXISTS(SELECT 1 FROM shows
        WHERE shows.id=managed_fusion_sources.sid AND status='running' AND json_extract(config,'$.aiOff')=1)))`)
      .run(at,note,s.id,s.revision,s.readStartedAt??null,s.readStartedAt??null);
  }

  async authorized(s,client,signal) {
    let allowed=false;
    try {
      if (this.company && typeof client?.accountAccess==='function') allowed=await client.accountAccess(s.accountId,{signal})==='authorized';
      else if (this.company && typeof client?.listReportAccounts==='function') {
        const list=await client.listReportAccounts({signal});
        allowed=list.advertisers?.filter(row=>row.advertiserId===s.accountId).length===1;
      }
    } catch (error) {signal.throwIfAborted();}
    signal.throwIfAborted();
    if (!allowed) this.rejectGrant(s,this.clock(),'公司和账户的报表权限尚未核实或已撤回');
    return allowed;
  }

  async collect(s,client,signal,withinWindow=()=>true) {
    const at=this.clock(),state=this.grant(s),scope=this.scope(s,at);
    if (!this.company || scope.planId || scope.shared || scope.probeDue || scope.issue || (state.attempted_at!=null && at<state.attempted_at+minute)) return;
    const rate=this.db.prepare("SELECT max(next_at) AS next FROM plan_capture_limits WHERE scope IN (?, '*')").get(s.accountId);
    if (at<rate.next) return;
    transaction(this.db,()=>{
      this.db.prepare(`INSERT INTO plan_capture_limits(scope,next_at) VALUES(?,?)
        ON CONFLICT(scope) DO UPDATE SET next_at=max(next_at,excluded.next_at)`).run(s.accountId,at+minute);
      this.db.prepare('UPDATE managed_fusion_sources SET attempted_at=?,data=NULL,issue=? WHERE sid=? AND rev=?')
        .run(at,'正在读取本场本分钟的 API 报表',s.id,s.revision);
    });
    let frame=null,issue;
    try {
      const reading={...s,readStartedAt:at};
      if (!await this.authorized(reading,client,signal)) return;
      if (!client?.readReportRange || !client?.readReportDetails) throw new Error('本场未配置两版 API 报表');
      const checkDeadline=()=>{if (!withinWindow()) throw new Error('本场采集排期已结束');};
      const raw=await captureApiSample(scopedClient(client,s.accountId,checkDeadline),{accountId:s.accountId,reportEdition:'both'},at,signal,{clock:this.clock});
      if (!withinWindow() || !await this.authorized(reading,client,signal) || !withinWindow()) return;
      frame={...raw,company:this.company,accountId:s.accountId,planId:null,completedAt:this.clock()};
    } catch (error) {
      signal.throwIfAborted();
      issue=String(error.message??'API 读取失败').slice(0,300);
      if (error.fatalAuth || [401,403].includes(error.status)) this.rejectGrant({...s,readStartedAt:at},this.clock(),issue);
    }
    this.db.prepare(`UPDATE managed_fusion_sources SET data=?,issue=? WHERE sid=? AND attempted_at=?
      AND EXISTS(SELECT 1 FROM shows WHERE shows.id=managed_fusion_sources.sid AND status='running' AND revision=managed_fusion_sources.rev AND
        ((revision=? AND (json_extract(config,'$.dualSource')=1 OR json_extract(config,'$.continueDualCapture')=1
          OR mode IN ('suggest','auto'))) OR json_extract(config,'$.aiOff')=1))`)
      .run(frame?JSON.stringify(frame):null,issue??null,s.id,at,s.revision);
  }

  status(s,browser,reading) {
    const now=this.clock();
    const view=(status,note=null)=>({status,note,sampledAt:null,completedAt:null,statDate:null,editionReports:{}});
    const browserView=view('waiting');
    if (browser) {
      browserView.status=browser.browserCollectionStatus??'error';
      Object.assign(browserView,{sampledAt:browser.sampledAt??browser.at,completedAt:browser.completedAt??browser.at,
        statDate:browser.statDate,note:browser.error??null});
      for (const edition of editions) {
        const g=browser.browserEditions?.[edition];
        if (g) browserView.editionReports[edition]={status:g.status,
          totals:count(g.projectCount)?{projectCount:g.projectCount,spendFen:g.spendFen??null,paid:g.paid??null,
            impressions:g.impressions??null,clicks:g.clicks??null}:null};
      }
      if (browserView.status==='ok' && !fresh(browserView.sampledAt,now)) browserView.status='stale';
    }
    if (reading?.sid===s.id && (reading.rev===s.revision || s.aiOff===true)) browserView.status='reading';
    if (s.blocked) Object.assign(browserView,{status:'error',note:s.blocked});
    const result={api:view('waiting'),browser:browserView};
    const state=this.state.get(s.id);
    if (!state || state.rev!==s.revision) return result;
    const scope=this.scope(s,now),since=this.since(state,s.accountId);
    if (scope.issue) {result.api=view('waiting',scope.issue);return result;}
    const job=scope.planId && this.jobs.get(scope.planId,s.accountId);
    const frame=job?this.latestApi?.(scope,now,{readOnly:true}):JSON.parse(state.data);
    if (frame && frame.source==='oceanengine-api' && frame.reportEdition==='both' && frame.accountId===s.accountId &&
        frame.company===this.company && (frame.planId??null)===scope.planId && frame.sampledAt>=since &&
        count(frame.sampledAt) && frame.sampledAt<=now && !job?.auth_state) {
      const api=result.api;
      Object.assign(api,{status:frame.collectionStatus,sampledAt:frame.sampledAt,completedAt:frame.completedAt??null,
        statDate:frame.statDate,note:frame.error??null});
      for (const edition of editions) {
        const g=frame.editionReports?.[edition];
        if (identityMatches(g,{...scope,statDate:frame.statDate},edition)) api.editionReports[edition]={
          status:g.status,totals:g.totals && Object.fromEntries(counts.map(key=>[key,g.totals[key]??null]))};
      }
      if (api.status==='ok' && (!fresh(api.sampledAt,now) || frame.statDate!==day.format(now))) api.status='stale';
    }
    if (job?.auth_state || job?.status==='forbidden') result.api=view('error','公司和账户的报表权限尚未核实或已撤回');
    else if (job?.status==='reading' || (!job && state.issue==='正在读取本场本分钟的 API 报表')) {
      result.api.status='reading';
      result.api.note='正在读取本场本分钟的 API 报表';
    } else if ((!job && state.issue) || (job?.status==='error' && !frame)) {
      result.api=view('error',state.issue??'本轮 API 报表读取失败');
    }
    return result;
  }

  sources(s,current,now=this.clock(),{withObservation=true,readOnly=false}={}) {
    const state=this.state.get(s.id);
    if (!state || state.rev!==s.revision) return {issue:'等待本场当前授权下的两源采样'};
    if (!this.company) return {issue:'尚未核实本场采样的公司归属'};
    const scope=this.scope(s,now);
    if (scope.issue) return scope;
    const frame=scope.planId ? this.latestApi?.(scope,now,{withObservation,readOnly}) : JSON.parse(state.data);
    const since=this.since(state,s.accountId);
    const issue=apiIssue(frame,scope,now,since) ?? browserIssue(current,s,this.company,now,since);
    if (issue) return {issue:!frame && !scope.planId && state.issue?state.issue:issue};
    const projectIds=automaticProjects(s);
    if (projectIds.length && !current.projects.some(p=>projectIds.includes(p.id) && matchedProject(frame,p.id))) {
      return {issue:'本户智擎项目未在两源同版报表同时出现'};
    }
    if (withObservation && s.planAiMember===true && frame.planId!=null && frame.planId===s.planId) {
      roundSources.set(frame,{db:this.db,sid:s.id,rev:s.revision,rid:current.id});
    }
    return {frame,scope,since};
  }

  pair(s,current) {
    const id=current.evidenceRoundId??current.id;
    const row=this.db.prepare('SELECT rowid AS sequence,* FROM samples WHERE sid=? AND id=? AND rev=? AND packet IS NULL').get(s.id,id,s.revision);
    if (!row) return {};
    const prior=this.db.prepare(`SELECT * FROM samples WHERE sid=? AND (at,rowid)<(?,?)
      ORDER BY at DESC,rowid DESC LIMIT 1`).get(s.id,row.at,row.sequence);
    return {basis:sample(row,true),previous:prior?.rev===s.revision && !prior.packet?sample(prior,true):null};
  }

  sentForMinute(s,at) {
    return !!this.db.prepare('SELECT 1 FROM managed_model_minutes WHERE sid=? AND minute=?')
      .get(s.id,Math.floor(at/minute));
  }
  usedReport(s,frame) {
    return !!this.db.prepare('SELECT 1 FROM managed_model_minutes WHERE sid=? AND api_at=?').get(s.id,frame.sampledAt);
  }
  usablePrevious(s,point,since) {
    return !!point && !browserIssue(point,s,this.company,this.clock(),since,evidenceLifetimeMs);
  }

  gap(s,reason) {
    const now=this.clock(),bucket=Math.floor(now/minute);
    this.db.prepare(`INSERT INTO managed_fusion_gaps(sid,minute,at,reason)
      SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM managed_model_minutes WHERE sid=? AND minute=?)
      ON CONFLICT(sid,minute) DO UPDATE SET at=excluded.at,reason=excluded.reason WHERE reason<>excluded.reason`)
      .run(s.id,bucket,now,reason,s.id,bucket);
  }

  preparePlanSummary(s,client,signal) {return sharingProof(this.db,s,client,signal,this.clock);}
  currentPlanSummary(s,current,frame,proof) {return currentSharedFrame(this.db,s,current,frame,proof,this.clock());}
  planSummaryCurrent(s,shared) {return stillShared(this.db,s,shared,this.clock());}
  recheckPlanSummary(s,shared,client,signal) {return recheckSharing(this.db,s,shared,client,signal,this.clock);}
  recheckRoundAccess(s,roundId,client,signal) {return recheckRoundAccess(this.db,s,roundId,client,signal,this.clock);}

  claim(s,row,frame,shared=null) {
    const at=this.clock(),bucket=Math.floor(at/minute);
    return transaction(this.db,()=>{
      const inserted=this.db.prepare(`INSERT INTO managed_model_minutes(sid,minute,rev,round_id,api_at,api_plan,api_digest,api_evidence)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(s.id,bucket,s.revision,row.id,frame.sampledAt,
        frame.planId??null,digest(frame.editionReports),JSON.stringify(accountRoundView({...frame,at:frame.sampledAt},s,frame.company))).changes;
      if (inserted) {
        saveFrameUse(this.db,s,row,frame,shared,at);
        const ctx=roundSources.get(frame);
        if (ctx?.sent && ctx.db===this.db && ctx.rev===s.revision && ctx.sid===s.id && ctx.rid===row.id)
          this.db.prepare('INSERT INTO plan_model_objects(round_id,sid,rev,projection) VALUES(?,?,?,?)')
            .run(row.id,s.id,s.revision,JSON.stringify(ctx.sent));
        this.db.prepare("UPDATE samples SET analysis='running',note='正在分析本分钟两源数据' WHERE id=?").run(row.id);
        this.db.prepare('DELETE FROM managed_fusion_gaps WHERE sid=? AND minute=?').run(s.id,bucket);
      }
      return !!inserted;
    });
  }

  validateTyped(s,current,proposals) {
    if (!proposals?.length) return true;
    const record=this.db.prepare('SELECT projection FROM plan_model_objects WHERE round_id=? AND sid=? AND rev=?')
      .get(current.id,s.id,s.revision);
    return assertTypedMatches(record && JSON.parse(record.projection),proposals);
  }

  canAct(s,op) {
    const now=this.clock(),claim=this.claims.get(op.round_id);
    if (!claim || claim.rev!==s.revision || claim.sid!==s.id || !fresh(claim.api_at,now) ||
        !planInsightPermission(this.db,s,op.round_id,Boolean(op.desired),now)) return false;
    const latest=this.newest.get(s.id);
    if (!latest || latest.packet || latest.rev!==claim.rev) return false;
    const live=sample(latest,true);
    const {frame,since}=this.sources(s,live,now,{withObservation:false});
    if (!frame || frame.sampledAt!==claim.api_at || (frame.planId??null)!==claim.api_plan ||
        digest(frame.editionReports)!==claim.api_digest || !matchedProject(frame,op.pid)) return false;
    const current=sample(this.db.prepare('SELECT * FROM samples WHERE sid=? AND id=?').get(s.id,claim.round_id),true);
    if (!current.evidenceRoundId || current.evidenceRoundId!==live.evidenceRoundId ||
        current.browserEvidenceSince!==live.browserEvidenceSince || current.browserEvidenceDigest!==live.browserEvidenceDigest) return false;
    const {basis,previous}=this.pair(s,current);
    if (!basis || !this.usablePrevious(s,previous,since) || !eligibleEvidence(s,basis,previous,now)) return false;
    const target=basis.projects.find(p=>p.id===op.pid),prior=previous.projects.find(p=>p.id===op.pid);
    return !!target && !!prior && typeof target.enabled==='boolean' && op.expected===Number(target.enabled) &&
      target.enabled===prior.enabled && [target.spendFen,prior.spendFen,target.paid,prior.paid].every(count) &&
      target.spendFen>=prior.spendFen && target.paid>=prior.paid;
  }
}
