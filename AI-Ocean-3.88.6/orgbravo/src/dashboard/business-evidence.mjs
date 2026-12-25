// Local read-only projections. No model, browser, merchant account or operation queue is used.
import {createHash} from 'node:crypto';
import {sampleInScope} from './live-activity.mjs';
import {managedReviews,scopedActionReviewFacts} from './action-review.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {permittedBusinessText} from './business-privacy.mjs';

export const phases=['all','prelive','live','postlive'];
const editions=['standard','marketing'],day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const feedbackActions=new Set(['wait','hold','enable','pause','budget','bid','create','materialSwitch','premiumSwitch','premiumRate','createPremium']);
export const count=n=>Number.isSafeInteger(n) && n>=0;
const parse=s=>{try{return JSON.parse(s);}catch{return null;}};
const maxFacts=120,scanLimit=24000;
const datePhase=(t,p)=>t<Date.parse(p.startsAt)?'prelive':t<Date.parse(p.endsAt)?'live':'postlive';
const scopes=(p,t,fn)=>{fn('all');fn(datePhase(t,p));};
const clip=(s,n)=>typeof s==='string'?s.slice(0,n):null;
function values() {
  return {byEdition:{},decisions:0,wait:0,hold:0,latency:0n,timed:0,pauses:0,mature:0,later:0,parentReviews:0,
    rejection:new Map(),judgments:new Map(),evidence:[],gaps:new Set(),reviews:{}};
}
const zeroBuckets=()=>Object.fromEntries(phases.map(k=>[k,values()]));
function gap(b,p,t,v){scopes(p,t,k=>b[k].gaps.add(v));}
function addEvidence(s,e) {
  // Input can arrive out of order. Keep a bounded list of the most recently visible evidence.
  const a=s.evidence;let i=a.length;
  while(i>0 && (a[i-1].at<e.at || (a[i-1].at===e.at && a[i-1].evidenceId>e.evidenceId)))i--;
  if (i<maxFacts) {a.splice(i,0,e);if(a.length>maxFacts)a.pop();}
}
const precise=n=>n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(n):null;
const ratio=(n,d)=>d?precise((n*2n+d)/(2n*d)):null;
function groupAt(q,ed,readRows,member,r) {
  if (q.source!=null && q.source!=='oceanengine-browser' || q.error && !q.browserEditions ||
      (q.reportEdition && q.reportEdition!=='both' && q.reportEdition!==ed && !q.browserEditions)) return null;
  const g=q.browserEditions?.[ed]??(ed==='standard' && !q.browserEditions && q.reportEdition!=='both'?q:null);
  if (!g || g.error || !['ok','baseline','unchanged'].includes(g.status??g.collectionStatus??q.collectionStatus) ||
      ['incomplete','mismatch'].includes(g.listReconciliation) || !count(g.platformAt) || g.platformAt>r.at ||
      r.at-g.platformAt>evidenceLifetimeMs || g.platformAt<Math.max(member.created,member.openedAt) || g.statDate!==day.format(g.platformAt) ||
      !count(g.paid) || !count(g.spendFen)) return null;
  const rows=readRows(ed);
  if (!Array.isArray(rows) || !rows.length || rows.length>500 ||
      (g.projectCount!=null && g.projectCount!==rows.length)) return null;
  const objects=new Map();let paid=0n,spend=0n;
  for(const [id,amount,n,account,kind] of rows) {
    if(typeof id!=='string' || !/^\d{1,64}$/u.test(id) || objects.has(id) || (account!=null && account!==member.accountId) ||
      (kind!=null && kind!==(ed==='standard'?'project':'unit')) || !count(amount) || !count(n)) return null;
    objects.set(id,[amount,n]);paid+=BigInt(n);spend+=BigInt(amount);
  }
  if(paid!==BigInt(g.paid) || spend!==BigInt(g.spendFen))return null;
  return {t:g.platformAt,day:g.statDate,rid:r.id,rev:r.rev,visible:r.visible,objects,spend:g.spendFen,paid:g.paid};
}
function sameSet(previous,next) {
  if(previous.objects.size!==next.objects.size)return false;
  for(const [id,[cost,paid]] of previous.objects) {
    const v=next.objects.get(id);if (!v || cost>v[0] || paid>v[1])return false;
  }
  return true;
}
function accept(b,p,ed,prior,point,windows) {
  if (!prior || prior.t===point.t)return;
  if([prior,point].some(p=>p.overlaps===null || p.overlaps.some(([from,to])=>from<point.t && to>prior.t))) {
    gap(b,p,point.t,'同户实际采集区间与本窗口重叠，已排除归属不明的消耗和归因付费。');return;
  }
  if(point.rev!==prior.rev || point.day!==prior.day || point.t<=prior.t || point.t-prior.t>evidenceLifetimeMs ||
    !sameSet(prior,point)) {
    gap(b,p,point.t,'存在跨日、对象变化、计数回退、重叠或超时的窗口，已排除。');return;
  }
  windows.push({ed,series:ed+'|'+point.rev+'|'+point.day,spend:point.spend-prior.spend,paid:point.paid-prior.paid,
    from:prior.t,to:point.t,at:Math.max(point.visible,prior.visible),rid:point.rid,previous:prior.rid});
}
function addWindows(b,p,windows,unsafe,used) {
  for(const w of windows) {
    if(unsafe.has(w.series))continue;
    if(used[w.ed]>w.from){gap(b,p,w.to,'同一户版有重复或重叠观测，已排除重复窗口。');continue;}
    const stage=datePhase(w.to-1,p),keys=['all',...(datePhase(w.from,p)===stage?[stage]:[])];
    for(const key of keys) {
      const s=b[key],window=s.byEdition[w.ed]??={spend:0n,paid:0n,windows:0,from:w.from,to:w.to};
      window.windows++;
      window.spend+=BigInt(w.spend);
      window.paid+=BigInt(w.paid);
      window.from=Math.min(window.from,w.from);
      window.to=Math.max(window.to,w.to);
      addEvidence(s,{kind:'window',edition:w.ed,evidenceId:'round:'+w.rid,fromRef:'round:'+w.previous,from:w.from,to:w.to,
        at:w.at,paid:w.paid,spendFen:w.spend});
    }
    used[w.ed]=w.to;
  }
}

function groupsArray(path) {
  // SQLite projects individual counters. Material rows, raw notes and account settings stay on disk.
  return `(SELECT json_group_array(json_array(id,spend,n,a,kind)) FROM (
    SELECT v.value->>'$.id' AS id,v.value->>'$.spendFen' AS spend,v.value->>'$.paid' AS n,
      v.value->>'$.accountId' AS a,v.value->>'$.entityType' AS kind FROM jsonb_each(body,${path}) v WHERE v.type='object' LIMIT 501))`;
}
function browserCounters(db) {
  return db.prepare(`WITH observation AS MATERIALIZED (
      SELECT jsonb(r.data) AS body,(SELECT intervals FROM business_round_conflicts WHERE round_id=r.id) AS overlaps
      FROM samples r WHERE r.id=?
    ) SELECT overlaps,
    ${groupsArray("CASE WHEN json_type(body,'$.browserEditions.standard.projects')='array' THEN '$.browserEditions.standard.projects' ELSE '$.projects' END")} AS standard,
    ${groupsArray("'$.browserEditions.marketing.projects'")} AS marketing FROM observation`);
}
const budgetWarning='本次查询达到记录上限，数值仅覆盖已核实的片段。';
function originalJudgmentPhase(saved,goal,anchor,accountId,completed) {
  const plan=parse(saved);
  if(!goal || plan?.goal!==goal || plan.anchor!==anchor || !Array.isArray(plan.accountIds) || !plan.accountIds.includes(accountId) ||
      !(Date.parse(plan.startsAt)<Date.parse(plan.endsAt)))return null;
  return datePhase(completed,plan);
}
function eventParts(p,m,r,q,b,clock,goal,feedback,usedFrames,currentOnly) {
  if (!r.result || r.analysis!=='done')return;
  const model=parse(r.result);if(!Array.isArray(model?.decisions) || model.decisions.length>200)return;
  const completed=model.completedAt;
  if (!count(completed) || completed<r.visible) {
    if(currentOnly)gap(b,p,r.at,'旧判断没有可核实的完成时刻，决策延迟未知。');
    return;
  }
  if(completed>clock)return;
  const stage=datePhase(completed,p);
  const feedbackRows=feedback.all(r.rev,r.at,m.sid,r.id,clock);
  const shared=usedFrames?.get(r.id);
  for(const [kind,parts] of [['decision',model.decisions],['proposal',Array.isArray(model.proposals)?model.proposals.slice(0,10):[]]]) {
    for(const [idx,d] of parts.entries()) {
      if (!d || !sampleInScope(d,{accountId:m.accountId,company:p.company,planId:p.id,sessionId:m.sid}))continue;
      const ed=d.edition??(kind==='proposal' || (!q.source && m.sampleSource!=='api')?'standard':
        ['standard','marketing'].includes(q.reportEdition)?q.reportEdition:null);
      const rawAction=d.action??d.kind;
      const safe=!shared && (!d.reason || permittedBusinessText(d.reason)) &&
        (!d.expectedEffect || permittedBusinessText(d.expectedEffect)) && (!d.reviewWhen || permittedBusinessText(d.reviewWhen)) &&
        (!d.permission?.reason || permittedBusinessText(d.permission.reason));
      const action=safe && feedbackActions.has(rawAction)?rawAction:null;
      const ref='decision:'+r.id+':'+kind+':'+idx;
      for (const phase of ['all',stage]) {
        const s=b[phase];s.decisions++;s.latency+=BigInt(completed-r.visible);s.timed++;
        if(action==='wait')s.wait++;if(action==='hold')s.hold++;
        addEvidence(s,{kind,edition:ed,evidenceId:ref,at:completed,action});
      }
      if(!safe || !ed)continue;
      const id=Buffer.from(JSON.stringify([p.company,p.id,m.sid,r.id,kind,idx,ed,d.projectId??null,rawAction??null])).toString('base64url');
      const f=feedbackRows.find(v=>v.decision_id===id);
      if(!f || !['adopted','rejected'].includes(f.outcome) || f.at<completed)continue;
      const reason=permittedBusinessText(f.reason)?clip(f.reason,160):null;
      if(!reason)continue;
      // The plan may change its goal or schedule before the operator records feedback.
      const originalPhase=originalJudgmentPhase(f.context,goal,p.anchor,m.accountId,completed);
      if(originalPhase && action && editions.includes(ed)) {
        const key=[originalPhase,ed,action].join('|');
        for(const phase of ['all',originalPhase]) {
          const rows=b[phase].judgments;
          if(!rows.has(key))rows.set(key,{phase:originalPhase,edition:ed,action,adopted:0,rejected:0});
          rows.get(key)[f.outcome]++;
        }
      }
      if(f.outcome!=='rejected')continue;
      scopes(p,f.at,phase=>{const s=b[phase];s.rejection.set(reason,(s.rejection.get(reason)??0)+1);
        addEvidence(s,{kind:'feedback',evidenceId:ref,at:f.at,outcome:'rejected',reason});});
    }
  }
}

function reviewRows(db) {
  // The latest revision *available at cutoff*, never the job's current head.
  return db.prepare(`SELECT o.id,o.sid,o.rev,o.round_id,o.source,o.desired,j.pid,j.account_id,j.next_at,r.status AS reviewStatus,r.result,r.at
    FROM action_review_jobs j JOIN operations o ON o.id=j.op_id JOIN action_reviews r ON r.operation_key=j.operation_key
      AND r.window_sec=j.window_sec AND r.revision=(SELECT a.revision FROM action_reviews a
        WHERE a.operation_key=j.operation_key AND a.window_sec=j.window_sec AND a.at<=? ORDER BY a.revision DESC LIMIT 1)
    WHERE j.sid=? AND j.effective_at<=? ORDER BY j.effective_at,j.operation_key LIMIT ?`);
}
function gatherReviews(db,query,b,p,m,asOf,limit,visible,suppressPending) {
  const rows=query.all(asOf,m.sid,asOf,limit+1);
  if(rows.length>limit)b.all.gaps.add(budgetWarning);
  let manual;
  const matchesReceipt=row=>{
    manual??=new Map(db.prepare(`SELECT f.value AS receipt FROM ai_reviews a,json_each(a.evidence,'$.evidence') f
      WHERE a.sid=? AND a.completed_at<=? AND a.status='done' AND a.evidence->>'$.sessionId'=a.sid
        AND a.evidence->>'$.businessFactsVersion'=1 AND f.value->>'$.source'='manual'
        AND f.value->>'$.status'='verified' AND f.value->>'$.evidenceId'='receipt:'||(f.value->>'$.id') LIMIT 20`)
      .all(m.sid,asOf).map(r=>parse(r.receipt)).filter(Boolean).map(r=>[r.id,r]));
    const proof=manual.get(row.id);
    return proof && proof.projectId===row.pid && proof.desired===row.desired && proof.observed===row.desired &&
      proof.receiptSessionId==='control-once-'+createHash('sha256').update(row.id).digest('hex');
  };
  for(const row of rows.slice(0,limit)) {
    // A standalone manual receipt may only be shared when matched by the pre-existing ledger/AI-review flow.
    if (row.account_id!==m.accountId || (row.round_id && !visible.has(row.round_id)))continue;
    if(row.source==='manual' && !matchesReceipt(row)) {
      gap(b,p,row.at,'本场原人工收据尚无可见的归属和回读证明。');continue;
    }
    if(suppressPending && row.next_at!=null && row.reviewStatus==='comparable') {
      gap(b,p,row.at,'该动作窗口已被唤醒重算，旧的可比较结果暂不参与统计。');continue;
    }
    const [fact]=scopedActionReviewFacts(db,m.sid,[row]);if(!fact || !Array.isArray(fact.evidenceRefs))continue;
    if(fact.evidenceRefs.some(ref=>!ref.startsWith('round:') || !visible.has(ref.slice(6))))continue;
    if(!['waiting','insufficient','comparable','confounded'].includes(fact.status) || !count(fact.effectiveAt) ||
      !count(fact.recordedAt) || fact.recordedAt>asOf)continue;
    scopes(p,fact.effectiveAt,k=>{
      const s=b[k];s.reviews[fact.status]=(s.reviews[fact.status]??0)+1;
      if(row.desired===0) {
        s.pauses++;
        if(fact.status==='comparable' && count(fact.after?.paid)){s.mature++;if(fact.after.paid>0)s.later++;}
      }
      addEvidence(s,{kind:'review',evidenceId:fact.evidenceId,revision:fact.revision,status:fact.status,at:fact.recordedAt,
        operationKey:row.id,action:fact.action,from:fact.before?.from??null,to:fact.after?.to??null,afterPaid:fact.after?.paid??null});
    });
  }
  return Math.min(rows.length,limit);
}

function parentReviewRows(db) {
  const tables=db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
    AND name IN ('managed_review_jobs','managed_reviews','managed_actions','managed_action_proposals')`).get();
  if(tables.n!==4)return null;
  return db.prepare(`SELECT j.op_id AS id,p.round_id AS roundId,j.effective_at AS effectiveAt
    FROM managed_review_jobs j JOIN managed_actions a ON a.id=j.op_id AND a.sid=j.sid AND a.account_id=j.account_id
    JOIN managed_action_proposals p ON p.id=a.proposal_id
    WHERE a.plan_id=? AND j.sid=? AND j.account_id=? AND j.effective_at<=?
    ORDER BY j.effective_at DESC,j.op_id LIMIT ?`);
}
function gatherParentReviews(db,query,b,p,m,asOf,limit,visible,suppressPending) {
  if(!query)return 0;
  const rows=query.all(p.id,m.sid,m.accountId,asOf,limit+1);
  if(rows.length>limit)b.all.gaps.add(budgetWarning);
  const candidates=rows.slice(0,limit).filter(row=>visible.has(row.roundId));
  if(!candidates.length)return Math.min(rows.length,limit);
  const reviews=managedReviews(db,p.id,candidates.map(row=>row.id),asOf,{replay:!suppressPending});
  for(const row of candidates) {
    const fact=reviews.get(row.id);
    if(!fact)continue;
    // An unpublished waiting state identifies a pending recalculation.
    if(fact.status==='waiting' && !fact.evidenceId) {
      gap(b,p,row.effectiveAt,'父项目追评正在重新核对窗口，旧的可比结果暂不参与统计。');
      continue;
    }
    const refs=fact.evidenceRefs.map(ref=>ref.slice(6));
    if(!count(fact.recordedAt) || !fact.evidenceId || refs.some(id=>!visible.has(id)))continue;
    const at=Math.max(fact.recordedAt,visible.get(row.roundId),...refs.map(id=>visible.get(id)));
    scopes(p,row.effectiveAt,k=>{
      const s=b[k];s.parentReviews++;
      addEvidence(s,{kind:'parentReview',scope:'parentProject',edition:'standard',evidenceId:fact.evidenceId,
        revision:fact.revision,status:fact.status,at,operationKey:row.id,action:fact.kind,projectId:fact.projectId,
        from:fact.before?.from??null,to:fact.after?.to??null,afterPaid:fact.after?.paid??null});
    });
  }
  return Math.min(rows.length,limit);
}

export function readBusinessEvidence(db,p,members,accounts,asOf,{goal,replay=false,suppressPending=!replay}={}) {
  // Most API, invalid and out-of-scope rows only need their summary. Load the
  // full browser counters in the same read snapshot once a group can use them.
  const rs=db.prepare(`SELECT id,sid,rev,at,summary,result,analysis FROM samples
    WHERE sid=? AND at BETWEEN ? AND ? AND packet IS NULL ORDER BY at,rowid LIMIT ?`);
  const counters=browserCounters(db),feedback=db.prepare(`SELECT f.decision_id,f.outcome,f.at,f.reason,
    (SELECT json_set(c.plan,'$.goal',c.goal) FROM business_round_contexts c WHERE c.sid=f.sid AND c.rev=? AND c.known_at<=?
      ORDER BY c.known_at DESC,c.plan_rev DESC LIMIT 1) AS context
    FROM decision_feedback f WHERE f.sid=? AND f.round_id=? AND f.at<=?`),
    rq=reviewRows(db),frames=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='plan_frame_uses'").get() && db.prepare('SELECT 1 FROM plan_frame_uses WHERE round_id=?');
  const parents=parentReviewRows(db);
  const out=new Map(accounts.map(a=>[a,zeroBuckets()])),uses=new Map();
  let left=scanLimit,reviewsLeft=2000,parentReviewsLeft=2000;
  for(const m of members) {
    if(!out.has(m.accountId) || m.created>asOf)continue;
    const b=out.get(m.accountId),used=uses.get(m.accountId)??{};uses.set(m.accountId,used);
    if(!left){for(const k of phases)b[k].gaps.add(budgetWarning);continue;}
    const chains={},windows=[],unsafe=new Set(),visible=new Map(),readable=!m.denied && m.cutoff<=asOf;
    if (!readable) {for(const k of phases)b[k].gaps.add('本户授权或历史归属待核。');continue;}
    const flush=ed=>{const s=chains[ed];if(s?.pending && !s.conflict) {
      accept(b,p,ed,s.prior,s.pending,windows);s.prior=s.pending;
    } else if(s)s.prior=null;};
    for(const r of rs.iterate(m.sid,Math.max(m.created,m.cutoff),asOf,left+1)) {
      if (!left) {for(const k of phases)b[k].gaps.add(budgetWarning);break;}left--;
      const q=parse(r.summary);if(!sampleInScope(q,{accountId:m.accountId,company:p.company,planId:p.id,sessionId:m.sid}))continue;
      if (q.accountId!==m.accountId)continue;
      r.visible=q.visibleAt??(q.source==='oceanengine-api'?r.at:replay?null:r.at);
      if(!count(r.visible) || r.visible<r.at || r.visible>asOf)continue;
      visible.set(r.id,r.visible);
      eventParts(p,m,r,q,b,asOf,goal,feedback,frames,!replay);
      if(q.source==='oceanengine-api')continue;
      if(m.openedAt==null || r.at<m.openedAt) {
        gap(b,p,r.at,'该轮缺少当时冻结的采集范围，无法核实经营归属。');continue;
      }
      let detail;
      const readRows=ed=>parse((detail??=counters.get(r.id))[ed]);
      for(const ed of editions) {
        const point=groupAt(q,ed,readRows,m,r);
        const s=chains[ed]??=( {prior:null,pending:null,conflict:false} );
        if(!point) {flush(ed);s.pending=null;s.prior=null;s.conflict=false;
          continue;}
        point.overlaps=detail.overlaps==null?[]:parse(detail.overlaps);
        if(s.pending && point.rev===s.pending.rev && point.day===s.pending.day && point.t<s.pending.t) {
          unsafe.add(ed+'|'+point.rev+'|'+point.day);gap(b,p,r.at,'同一采样序列的平台时刻回退，该日该版归属待核。');
        }
        if (s.pending?.t===point.t) {
          if (s.pending.rev!==point.rev || !sameSet(s.pending,point) || !sameSet(point,s.pending)) {
            s.conflict=true;gap(b,p,r.at,'同一平台时刻的读数冲突，已排除。');
          }
          continue;
        }
        flush(ed);s.pending=point;s.conflict=false;
      }
    }
    for(const ed of editions)flush(ed);
    addWindows(b,p,windows,unsafe,used);
    reviewsLeft-=gatherReviews(db,rq,b,p,m,asOf,reviewsLeft,visible,suppressPending);
    parentReviewsLeft-=gatherParentReviews(db,parents,b,p,m,asOf,Math.min(100,parentReviewsLeft),visible,suppressPending);
  }
  return Object.fromEntries(phases.map(k=>[k,accounts.map(accountId=>finish(accountId,out.get(accountId)[k]))]));
}
function finish(accountId,s) {
  const editions=Object.keys(s.byEdition).sort();
  if(!editions.length)s.gaps.add('没有同来源、同对象、同日且可比的归因窗口。');
  if(editions.length<2)s.gaps.add('两版归因窗口未全部覆盖。');
  const byEdition=Object.fromEntries(Object.entries(s.byEdition).map(([ed,e])=>[ed,{attributedSpendFen:precise(e.spend),
    platformAttributedPaid:precise(e.paid),attributedCostFen:ratio(e.spend,e.paid),windows:e.windows,from:e.from,to:e.to}]));
  return {accountId,byEdition,editions,
    ...(s.judgments.size && {operatorJudgments:[...s.judgments.keys()].sort().map(key=>s.judgments.get(key))}),
    decisionCount:s.decisions,wait:s.wait,hold:s.hold,timed:s.timed,delaySumMs:precise(s.latency),verifiedPauses:s.pauses,
    comparablePauses:s.mature,pausesWithLaterPaid:s.mature?s.later:null,reviews:s.reviews,parentProjectReviewCount:s.parentReviews,
    rejections:[...s.rejection].sort((a,b)=>b[1]-a[1] || (a[0]<b[0]?-1:1)).slice(0,50).map(([reason,count])=>({reason,count})),
    evidence:s.evidence,gaps:[...s.gaps]};
}
export function judgmentsForPhase(account,phase) {
  if(!Array.isArray(account?.operatorJudgments))return [];
  return account.operatorJudgments.filter(r=>r?.phase===phase && editions.includes(r.edition) && feedbackActions.has(r.action) &&
      count(r.adopted) && count(r.rejected) && (r.adopted>0 || r.rejected>0))
    .slice(0,editions.length*feedbackActions.size).map(({edition,action,adopted,rejected})=>({edition,action,adopted,rejected}));
}
export function describe(p,accounts,asOf,goal,phase,basis,requestedEdition=null) {
  // The two editions have different reporting entities. A whole-plan number
  // stays in one edition; other observed editions remain available per account.
  const metricsEdition=requestedEdition??editions.reduce((best,ed)=>{
    const n=accounts.filter(a=>a.byEdition?.[ed]?.windows>0).length;
    return n>(best?.n??0)?{ed,n}:best;
  },null)?.ed??null;
  accounts=accounts.map(a=>{
    const selected=a.byEdition?.[metricsEdition]??{attributedSpendFen:null,platformAttributedPaid:null,attributedCostFen:null,
      windows:0,from:null,to:null};
    return {...a,...selected};
  });
  const ev=accounts.flatMap(a=>a.evidence.map(e=>({...e,accountId:a.accountId}))).sort((a,b)=>b.at-a.at).slice(0,maxFacts);
  const reasons=new Map();
  for (const a of accounts) for (const {reason,count} of a.rejections)reasons.set(reason,(reasons.get(reason)??0)+count);
  const measured=accounts.filter(a=>count(a.attributedSpendFen) && count(a.platformAttributedPaid));
  const sum=(rows,key)=>rows.reduce((n,a)=>n+BigInt(a[key]??0),0n);
  const spend=sum(measured,'attributedSpendFen'),paid=sum(measured,'platformAttributedPaid'),timed=sum(accounts,'timed'),mature=sum(accounts,'comparablePauses');
  const metrics={coveredAccounts:measured.length,totalAccounts:accounts.length,
    accountCoverageRate:accounts.length?measured.length/accounts.length:null,comparableWindows:precise(sum(accounts,'windows')),
    decisionCount:precise(sum(accounts,'decisionCount')),wait:precise(sum(accounts,'wait')),hold:precise(sum(accounts,'hold')),
    decisionDelayMs:accounts.every(a=>count(a.delaySumMs))?ratio(sum(accounts,'delaySumMs'),timed):null,
    verifiedPauses:precise(sum(accounts,'verifiedPauses')),comparablePauses:precise(mature),pausesWithLaterPaid:mature?precise(sum(accounts,'pausesWithLaterPaid')):null,
    parentProjectReviewCount:precise(sum(accounts,'parentProjectReviewCount')),falsePauseCount:null,rejections:[...reasons].sort((a,b)=>b[1]-a[1]).slice(0,30).map(([reason,count])=>({reason,count}))};
  const gaps=[...new Set(accounts.flatMap(a=>a.gaps)),'商户实际出单接口未接入。平台归因付费次数仅覆盖可比采样片段。'];
  if(metricsEdition)gaps.push('经营总数只计'+(metricsEdition==='standard'?'智擎版项目':'标准版单元')+'的已观测区间。各版分别保留，不能跨版相加。');
  if(metrics.verifiedPauses)gaps.push('暂停后新增归因可来自延迟回传，无法据此判定误停。');
  return {planId:p.id,anchor:p.anchor,goal,asOf,phase,basis,metricsEdition,platformAttributedPaid:measured.length?precise(paid):null,
    attributedSpendFen:measured.length?precise(spend):null,attributedCostFen:measured.length?ratio(spend,paid):null,
    merchantOrders:null,metrics,accounts:accounts.map(({evidence,timed,delaySumMs,...a})=>({...a,decisionDelayMs:timed?Math.round(delaySumMs/timed):null})),gaps,evidence:ev};
}
