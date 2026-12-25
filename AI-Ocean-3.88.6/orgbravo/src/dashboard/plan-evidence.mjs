// Read-only projection of existing account receipts. A plan can observe an
// account without owning every ad in it. No advertising permission comes from
// this projection; policy must also check the original per-project evidence.
import {completeAdReport,latestDailyReports,scheduledEditionEvidence,scopedCaptureSummary} from './capture-deltas.mjs';
import {enrichLivePlans} from './live-metrics.mjs';
import {liveTodayReport} from './web/live-wall.mjs';
import {sampleInScope} from './live-activity.mjs';
import {wideOffsetPlans} from './plans.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';

const editions=['standard','marketing'],label={standard:'智擎版',marketing:'标准版'};
const gapLabels={authorization:'账户授权已撤回或待核',daily:'缺当日账户日报',interrupted:'授权曾中断，恢复前的本场消耗无法核对',
  ads:'广告明细覆盖不完整或对象有重复',monitor:'仅有监控入选对象，无法覆盖整户',noBaseline:'缺排期采集基线',
  first:'只有基线，缺第二笔可比日报',window:'本轮不可比，日报回退、跨日或采样中断',takeover:'接管后缺可比基线或后续读数',
  attribution:'本场日报与广告明细无法核对增量，归属待核，禁止放量',overlap:'同户排期观测时段重叠，消耗无法唯一归属',mixed:'整户日报含其他有消耗项目，归属未核实',
  browserStale:'浏览器读数已过期',browserMissing:'浏览器本轮证据缺失或不完整',stale:'当前 API 数据不足或已过期'};
export const accountGapLabels=codes=>Array.isArray(codes)?codes.filter(k=>Object.hasOwn(gapLabels,k)).map(k=>gapLabels[k]):[];
const minute=60_000,dayMs=86400000,day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const count=n=>Number.isSafeInteger(n) && n>=0;
const stamp=n=>count(n) && Number.isFinite(new Date(n).getTime());
const min=values=>values.filter(count).reduce((a,b)=>a===null?b:Math.min(a,b),null);
const max=values=>values.filter(count).reduce((a,b)=>a===null?b:Math.max(a,b),null);
const sum=values=>{
  const known=values.filter(count);
  if (!known.length) return null;
  const amount=known.reduce((a,b)=>a+b,0);
  return count(amount)?amount:null;
};
const fields=['todaySpendFen','observedSpendFen','managedSpendFen'];
const unique=list=>[...new Set(list)];
const prepared=new WeakMap();
function readers(db) {
  if (prepared.has(db)) return prepared.get(db);
  // All joins start at the requested page and its *current* bindings. Do not
  // load raw ad/material bodies, historical samples, or other companies.
  const plans=db.prepare(`SELECT p.id,p.config,w.company,d.snapshot AS daily,
    CASE WHEN :raw THEN EXISTS(SELECT 1 FROM shows h WHERE json_extract(h.config,'$.planId')=p.id
      AND json_extract(h.config,'$.planAiMember') IS NOT 1) OR EXISTS(SELECT 1 FROM shows h WHERE
      json_extract(h.config,'$.anchor')=json_extract(p.config,'$.anchor') AND json_extract(h.config,'$.planId') IS NULL AND h.created<=:at) END AS legacy
    FROM delivery_plans p
    LEFT JOIN workspace_owner w ON w.id=1 LEFT JOIN plan_daily d ON d.plan_id=p.id
    WHERE p.id IN (SELECT value FROM json_each(:ids)) AND json_extract(p.config,'$.deletedAt') IS NULL`);
  const start=`coalesce(json_extract(p.config,'$.captureFrom'),min(s.starts_at,coalesce(act.first_capture,s.starts_at)))`;
  const end='max(s.ends_at,coalesce(act.last_capture+1,s.ends_at))';
  const cutoff=`min(:at+1,${end})`;
  const optionalStart=(other,activity)=>`coalesce(json_extract(q.config,'$.captureFrom'),min(${other}.starts_at,coalesce(${activity}.first_capture,${other}.starts_at)))`;
  const captureJoin=other=>`LEFT JOIN delivery_plans q INDEXED BY delivery_plans_capture_from ON q.id=${other}.plan_id AND json_extract(q.config,'$.captureFrom') IS NOT NULL`;
  const jobs=db.prepare(`SELECT p.id AS planId,a.value AS accountId,(SELECT company FROM workspace_owner WHERE id=1) AS company,j.status,j.attempted_at,
      max(coalesce(j.auth_after,-1),coalesce(r.revoked_at,-1),coalesce(dg.changed_at,-1)) AS cutoff,
      j.auth_state IS NOT NULL OR j.status='forbidden' OR coalesce(dg.missing,0)=1 OR coalesce(j.auth_generation,0)<>coalesce(r.generation,0) AS denied,
      CASE WHEN j.auth_state IS NULL AND j.status<>'forbidden' AND j.auth_generation=coalesce(r.generation,0) THEN json_remove(j.summary,'$.projectUsage.peaks') END AS summary,
      ar.sampled_at,ar.received_at,${start} AS start,${end} AS end,
      (EXISTS(SELECT 1 FROM plan_account_slots other ${captureJoin('other')}
        LEFT JOIN plan_ad_activity oa ON oa.slot_id=other.slot_id
        WHERE other.account_id=a.value AND other.plan_id<>p.id AND other.ends_at>${start}
          AND ${optionalStart('other','oa')}<${cutoff})
       OR EXISTS(SELECT 1 FROM plan_ad_activity late INDEXED BY plan_activity_last_capture
        CROSS JOIN plan_account_slots past ON past.slot_id=late.slot_id ${captureJoin('past')}
        WHERE late.last_capture>=${start} AND past.ends_at<=${start} AND ${start}<=:at
          AND past.account_id=a.value AND past.plan_id<>p.id AND ${optionalStart('past','late')}<${cutoff})) AS overlap,
      m.id AS sid,m.created,m.mode,m.status AS memberStatus,m.revision AS rev,m.blocked,
      coalesce(json_extract(m.config,'$.observedProjectIds'),json_extract(m.config,'$.projectIds'),'[]') AS observedProjectIds,
      json_extract(m.config,'$.managedFrom') AS managedFrom,json_extract(m.config,'$.dualSource') AS dual,
      b.id AS roundId,b.rev AS sampleRev,b.at AS browserAt,b.summary AS browser
    FROM delivery_plans p CROSS JOIN json_each(p.config,'$.accountIds') a
    LEFT JOIN plan_account_slots s ON s.plan_id=p.id AND s.account_id=a.value
    LEFT JOIN plan_directory_gaps dg ON dg.slot_id=s.slot_id
    LEFT JOIN plan_capture_jobs j ON j.plan_id=p.id AND j.account_id=a.value
    LEFT JOIN plan_capture_revocations r ON r.account_id=a.value
    LEFT JOIN plan_api_rounds ar ON ar.slot_id=s.slot_id AND ar.auth_generation=j.auth_generation
    LEFT JOIN plan_ad_activity act ON act.slot_id=s.slot_id AND act.auth_generation=j.auth_generation
      AND act.round_at>coalesce(j.auth_after,-1)
    LEFT JOIN shows m ON m.id=(SELECT h.id FROM shows h WHERE json_extract(h.config,'$.planId')=p.id
      AND json_extract(h.config,'$.accountId')=a.value AND json_extract(h.config,'$.planAiMember')=1 AND h.created<=:at
      AND (json_extract(h.config,'$.company') IS NULL OR json_extract(h.config,'$.company')=(SELECT company FROM workspace_owner WHERE id=1))
      ORDER BY (h.status='running') DESC,h.created DESC,h.rowid DESC LIMIT 1)
    LEFT JOIN samples b ON b.rowid=(SELECT rowid FROM samples WHERE sid=m.id AND at<=:at AND packet IS NULL
      ORDER BY at DESC,rowid DESC LIMIT 1)
    WHERE p.id IN (SELECT value FROM json_each(:ids)) AND (:account IS NULL OR a.value=:account)`);
  const read={plans,jobs};prepared.set(db,read);return read;
}
function scopeFor(plan,row,at) {
  const start=row?.start??plan.captureFrom??Date.parse(plan.startsAt),end=row?.end??Date.parse(plan.endsAt);
  return {planId:plan.id,accountId:row.accountId,company:plan.company,start:Math.max(start,row.cutoff+1),end,asOf:at};
}
function aggregate(parts) {
  const gaps=unique(parts.flatMap(x=>x.gaps));
  const amounts=Object.fromEntries(fields.map(k=>[k,sum(parts.map(p=>p[k]))]));
  const overflow=fields.some(k=>amounts[k]===null && parts.some(x=>count(x[k])));
  if (overflow) gaps.push('金额合计超过可精确表示的范围');
  return {...amounts,from:min(parts.map(x=>x.from)),fromLatest:max(parts.map(x=>x.fromLatest??x.from)),
    managedFrom:min(parts.map(x=>x.managedFrom)),managedBaselineFrom:min(parts.map(x=>x.managedBaselineFrom)),
    asOf:min(parts.map(x=>x.asOf)),expiresAt:min(parts.map(x=>x.expiresAt)),
    complete:!overflow && parts.length>0 && parts.every(x=>x.complete),fresh:parts.length>0 && parts.every(x=>x.fresh),
    gaps};
}
function browserStatus(row,scope) {
  if (!row.sid || row.denied || (row.memberStatus!=='running' || !['auto','suggest'].includes(row.mode))) return null;
  const at=scope.asOf;
  const missing={roundId:null,receivedAt:null,platformAt:null,expiresAt:null,complete:false,fresh:false};
  if (!row.browser || row.sampleRev!==row.rev || row.blocked || row.browserAt<Math.max(scope.start,row.created,row.mode==='auto'?(row.managedFrom??0):0))
    return missing;
  const point=JSON.parse(row.browser);
  if (!sampleInScope(point,{...scope,sessionId:row.sid}) || point.error || point.accountId!==scope.accountId ||
      point.company!==scope.company || (point.source!=null && point.source!=='oceanengine-browser') ||
      !['ok','baseline','unchanged','empty'].includes(point.collectionStatus) || point.statDate!==day.format(row.browserAt)) return missing;
  const groups=editions.map(e=>point.browserEditions?.[e]);
  const complete=groups.every(g=>g && ['ok','empty'].includes(g.status) && !g.error && g.statDate===point.statDate &&
    stamp(g.capturedAt) && g.capturedAt>=scope.start && g.capturedAt<=row.browserAt &&
    (g.platformAt==null || stamp(g.platformAt) && g.platformAt<=g.capturedAt));
  const platformAt=min(groups.map(g=>g?.platformAt));
  const expiresAt=complete?Math.min(row.browserAt+minute,...groups.map(g=>g.capturedAt+minute),platformAt===null?Infinity:platformAt+evidenceLifetimeMs):null;
  return {roundId:row.roundId,receivedAt:row.browserAt,platformAt,expiresAt,complete,
    fresh:complete && at<expiresAt && point.statDate===day.format(at)};
}
function manualDays(plan,account,row,scope) {
  // Use the wall's original parser for historic BASIC_DATA and independent
  // manual reads. Each candidate is one account/source, never a displayed sum.
  const days={};
  for (const [source,reading] of [['manual-daily',plan.accountIds.length===1?plan.daily:null],['manual-api',account?.apiReading]]) {
    if (!reading || !stamp(reading.readAt) || reading.readAt<scope.start || reading.readAt>scope.asOf ||
        (reading.accountId!==undefined && reading.accountId!==scope.accountId)) continue;
    const p={id:plan.id,company:scope.company,startsAt:plan.startsAt,endsAt:plan.endsAt,status:plan.status,
      capturePolicy:plan.capturePolicy,captureStartsAt:row.start,accountIds:[scope.accountId],
      ...(source==='manual-daily'?{daily:reading}:{accounts:[{accountId:scope.accountId,apiReading:reading}]})};
    const report=liveTodayReport(p,scope.asOf);
    for (const v of editions) {
      const at=reading.editionReports?.[v]?.dailyReadAt??reading.readAt;
      const receivedAt=source==='manual-api'?account?.apiReceivedAt??null:reading.readAt;
      if (!count(report[v].spendFen) || !stamp(at) || at<reading.readAt || at>=scope.end || at>scope.asOf ||
          (receivedAt!=null && (at>receivedAt || receivedAt>scope.asOf)) || day.format(at)!==day.format(scope.asOf) ||
          at<(days[v]?.at??-1)) continue;
      days[v]={amount:report[v].spendFen,at,receivedAt,source};
    }
  }
  return days;
}

function accountEvidence(plan,row,account,at,wide) {
  const scope=scopeFor(plan,row,at);
  const snapshot=!row.denied && scopedCaptureSummary(row.receipt,scope,row.attempted_at);
  const report=snapshot && !(row.sampled_at===snapshot.readAt && row.received_at>at) ? snapshot : null;
  const member=row.sid?{id:row.sid,observedProjectIds:JSON.parse(row.observedProjectIds??'[]'),managedFrom:count(row.managedFrom)?row.managedFrom:null}:null;
  const daily=latestDailyReports(scope,report),manual=row.denied?{}:manualDays(plan,account,row,scope);
  const browser=browserStatus(row,scope),versions={};
  const afterGap=row.cutoff>=(row.start??plan.captureFrom??Date.parse(plan.startsAt));
  const ambiguous=row.overlap || wide.some(w=>w.id!==plan.id && w.accounts.includes(row.accountId) && w.start<scope.end &&
    w.start<=at && w.end>scope.start);
  for (const edition of editions) {
    const g=report?.editionReports?.[edition];
    const denied=row.denied || g?.status==='forbidden' || account?.apiReading?.status==='forbidden' ||
      account?.apiReading?.editionReports?.[edition]?.status==='forbidden';
    const m=scheduledEditionEvidence(denied?null:report,scope,edition,member,denied?{}:daily);
    const fallback=edition==='standard'?account:account?.browserEditionMetrics?.[edition];
    const monitor=!denied && m.observedSpendFen===null && count(fallback?.spendFen) && count(fallback.measuredFrom) &&
      fallback.measuredFrom>=scope.start && fallback.sampledAt>fallback.measuredFrom && fallback.sampledAt<=at && fallback.sampledAt<scope.end;
    const useManual=!denied && manual[edition] && manual[edition].at>(m.dailyReadAt??-1);
    const todaySpendFen=useManual?manual[edition].amount:m.todaySpendFen, observedSpendFen=monitor?fallback.spendFen:m.observedSpendFen;
    const from=monitor?fallback.measuredFrom:m.from, asOf=monitor?fallback.sampledAt:m.sampledAt;
    const todayAt=useManual?manual[edition].at:m.dailyReadAt;
    const source=monitor?'oceanengine-browser':m.from!==null||m.dailyReadAt!==null?'oceanengine-api':useManual?manual[edition].source:null;
    const adComplete=completeAdReport(g,edition,scope);
    const completeRound=m.accepted && !['forbidden','error','missed','cancelled'].includes(row.status) &&
      report?.statDate===day.format(at) && count(m.dailyReadAt) && (!report.receivedAt || report.receivedAt<=at);
    const expiresAt=min([count(asOf)?asOf+minute:null,browser?.expiresAt,scope.end,at+dayMs-(at+8*3600000)%dayMs]);
    const fresh=!!(!denied && completeRound && stamp(asOf) && at<expiresAt && (!browser || browser.fresh));
    const gaps=[];
    if (denied) gaps.push('authorization');
    else {
      if (todaySpendFen===null) gaps.push('daily');
      if (afterGap) gaps.push('interrupted');
      if (!adComplete) gaps.push('ads');
      if (monitor) gaps.push('monitor');
      if (m.observedSpendFen===null) gaps.push(m.from===null?'noBaseline':'first');
      else if (!m.comparable) gaps.push('window');
      if (member?.managedFrom!=null && m.managedSpendFen===null) gaps.push('takeover');
      if (ambiguous) gaps.push('overlap');
      if (m.attributionGap) gaps.push(m.attributionGap);
      if (browser && !browser.fresh) gaps.push(browser.complete?'browserStale':'browserMissing');
      if (!fresh && (!browser || browser.fresh)) gaps.push('stale');
    }
    const complete=!!(!denied && completeRound && m.comparable && adComplete && !afterGap && !monitor && !ambiguous && !m.attributionGap &&
      (member?.managedFrom==null || m.managedSpendFen!==null) && (!browser || browser.fresh));
    const refs=[];
    if (m.sampledAt!==null) refs.push('day-metric:'+plan.id+':'+row.accountId+':'+edition+':'+day.format(m.sampledAt));
    if (todayAt!=null && !denied) refs.push((useManual?manual[edition].source:'daily')+':'+plan.id+':'+row.accountId+':'+edition+':'+todayAt);
    if (useManual && manual[edition].source==='manual-api' && account.apiRoundId) refs.push('round:'+account.apiRoundId);
    if (monitor) refs.push(...(fallback.refs??account.monitorRefs??[]));
    const orders=monitor && count(fallback.orders)?fallback.orders:null;
    const receivedAt=useManual && source===manual[edition].source?manual[edition].receivedAt:monitor?fallback.receivedAt??account.monitorReceivedAt??account.browserReading?.readAt??null:
      row.received_at<=at && row.sampled_at===m.sampledAt?row.received_at:
      g?.dailyReadAt===m.dailyReadAt?m.dailyReadAt:null;
    versions[edition]={edition,source,scope:{level:monitor?(edition==='standard'?'selected-projects':'selected-units'):'account',accountId:row.accountId,
      ...(g?.apiReports?.ad && !denied && {reportedAds:g.apiReports.ad.sampledRows??null,adReportComplete:adComplete})},
      todaySpendFen,todayAt,todayReceivedAt:useManual?manual[edition].receivedAt:m.dailyReadAt,todaySource:todayAt===null?null:useManual?manual[edition].source:'oceanengine-api',
      observedSpendFen,managedSpendFen:m.managedSpendFen,managedFrom:denied?null:member?.managedFrom??null,managedBaselineFrom:m.managedBaselineFrom,
      from,asOf:asOf??todayAt,receivedAt:denied?null:receivedAt,platformAt:monitor?asOf:null,refs,
      comparable:monitor || m.comparable,orders,costPerOrderFen:orders>0?Math.round(observedSpendFen/orders):null,
      complete,fresh,expiresAt:asOf===null?null:expiresAt,gapCodes:gaps,gaps:accountGapLabels(gaps).map(s=>row.accountId+' '+label[edition]+' '+s)};
  }
  return {...aggregate(Object.values(versions)),accountId:row.accountId,versions,browser};
}

export function attachPlanEvidence(db,plans,at=Date.now(),{detail=false}={}) {
  if (!plans.length) return [];
  if (!stamp(at)) throw new TypeError('证据核对时间无效');
  const read=readers(db),ids=JSON.stringify(plans.map(p=>p.id)),wide=wideOffsetPlans(db);
  const raw=Number(plans.some(p=>!Array.isArray(p.accounts)));
  const meta=new Map(read.plans.all({ids,raw,at}).map(row=>[row.id,row]));
  const jobs=Map.groupBy(read.jobs.all({ids,at,account:null}).map(j=>({...j,receipt:JSON.parse(j.summary)})),r=>r.planId);
  const inputs=new Map(),needMonitors=[];
  for (const p of plans) {
    const row=meta.get(p.id);
    if (!row || (p.company!==undefined && p.company!==row.company)) continue;
    const plan={...p,...JSON.parse(row.config),company:row.company,...(row.daily && {daily:JSON.parse(row.daily)})};
    inputs.set(p.id,plan);
    // The live HTTP route has already read monitor metrics. Policy checks on a
    // bare plan with valid scheduler counters need no historical browser scan.
    if (!Array.isArray(plan.accounts) && (row.legacy || jobs.get(p.id)?.some(j=>!j.denied && j.sid &&
        editions.some(ed=>!count(j.receipt?.editionMetrics?.[ed]?.spendFen))))) needMonitors.push(plan);
  }
  if (needMonitors.length) for (const plan of enrichLivePlans(db,needMonitors,at)) inputs.set(plan.id,plan);
  return plans.map(p=>{
    const plan=inputs.get(p.id),versions={},accounts=[];
    if (plan) {
      const monitors=new Map((plan.accounts??[]).map(a=>[a.accountId,a]));
      const bindings=new Map((jobs.get(p.id)??[]).map(j=>[j.accountId,j]));
      for (const id of new Set(plan.accountIds)) {
        const job=bindings.get(id);if (job) accounts.push(accountEvidence(plan,job,monitors.get(id),at,wide));
      }
    }
    for (const ed of editions) versions[ed]=aggregate(accounts.map(a=>a.versions[ed]));
    const evidence={...aggregate(accounts),versions,accountCount:accounts.length,
      coveredAccounts:accounts.filter(a=>a.complete).length,accounts:detail?accounts:[]};
    if (!plan || !accounts.length) evidence.gaps.push('无可核实的本公司排期或绑定投放户');
    for (const item of [evidence,...Object.values(versions)]) {
      item.gapCount=item.gaps.length;
      if (!detail && item.gapCount>8) item.gaps=[...item.gaps.slice(0,8),'另有 '+(item.gapCount-8)+' 项缺口，请查看分户详情'];
    }
    return {...p,evidence};
  });
}
export function buildPlanEvidence(db,plan,at=Date.now()) {
  return attachPlanEvidence(db,[plan],at,{detail:true})[0].evidence;
}

// Model input may use only the scheduler receipt for its bound account. The
// same projection supplies coverage issues without reading other account rows
// or introducing an independently collected monitor's data into the prompt.
export function accountCaptureObservation(db,{company,planId,accountId},sampledAt,at) {
  const row=readers(db).jobs.get({ids:JSON.stringify([planId]),at,account:accountId});
  if (!row || row.company!==company || row.denied || !stamp(row.start) || !stamp(row.end)) return null;
  row.receipt=JSON.parse(row.summary);
  if (row.receipt?.readAt!==sampledAt || row.received_at>at) return null;
  const plan={company,id:planId,accountIds:[accountId]};
  const account=accountEvidence(plan,row,null,at,wideOffsetPlans(db));
  return {company,planId,accountId,at:sampledAt,managedFrom:account.managedFrom,versions:account.versions};
}
