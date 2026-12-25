import {randomUUID} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {actionCapabilities,fail,fields,isCount,isDigest,isId,isKey,projectBudgetCaps,targetOf,typedProposal,validateAllocation} from './managed-action-policy.mjs';
import {accountHold,actionView,budgetAvailability,checkHeldAllocation,hash,initManagedActions,note,pending} from './managed-action-store.mjs';
import {collectEvidence,draftEvidence,grantAndLimits,modelRound,sameEvidence} from './managed-action-evidence.mjs';
import {maxClickWindowMs} from './platform-page.mjs';
import {digestOf,premiumParams} from './create-premium-model.mjs';
import {managedRequest} from './ledger.mjs';
import {ManagedCancellations} from './managed-action-cancellations.mjs';
import {managedReviews,recordManagedReview} from './action-review.mjs';

export {budgetAvailability,initManagedActions};
const conflict=message=>fail(message,409),clockUs=()=>Number(process.hrtime.bigint()/1000n);
const runLeaseMs=120_000;
// Same-key readback only. A stored ordinal lets another worker resume the
// schedule without resetting it. Zero retains the existing midnight contract.
const readRetryDelays=[5_000,15_000,45_000];
const ok=(condition,why)=>{if (!condition) conflict(why);};
const message=e=>note(e);
const query=(db,sql,...args)=>db.prepare(sql).get(...args);
const childOf=a=>a.materialId??a.taskId??a.templateDigest??'';
const money=a=>a.kind==='budget' || a.kind==='bid';
const liveStates=['queued','running','uncertain'];
const sqlProposal='SELECT * FROM managed_action_proposals WHERE plan_id=? AND id=?';
const sqlAction='SELECT * FROM managed_actions WHERE plan_id=? AND request_key=?';
const trusted=fn=>{try{return {allowed:true,...fn()};}catch(e){return {allowed:false,reason:message(e)};}};
function validateBody(data,{confirm=false}={}) {
  fields(data,['expectedRevision','digest',...(confirm?['requestKey','lastMaterialDigest']:[])]);
  if (!isDigest(data.digest) || typeof data.expectedRevision!=='string' || !data.expectedRevision || data.expectedRevision.length>180 ||
      confirm && (!isKey(data.requestKey) || data.lastMaterialDigest!==undefined && !isDigest(data.lastMaterialDigest))) fail('须携带原预览摘要、排期版本及有效请求键');
}
function frozenView(p) {
  return {proposalId:p.id,planId:p.plan_id,accountId:p.account_id,projectId:p.project_id,kind:p.kind,direction:p.direction,
    roundId:p.round_id,expiresAt:p.expires_at,at:p.at,digest:p.digest,expectedRevision:p.expected_revision,
    sessionRevision:p.rev,policyGeneration:p.generation,proposal:JSON.parse(p.action),issue:p.issue};
}
function attachEvidence(a,e) {
  return {...a,...(e.assetEvidence && {assetEvidence:e.assetEvidence}),...(e.premiumImpact && {premiumImpact:e.premiumImpact,bidEffects:e.bidEffects}),
    ...(a.kind==='bid' && e.bidTerms && {bidTerms:e.bidTerms}),
    ...(isCount(e.projectPage) && {projectPage:e.projectPage})};
}
export class ManagedActions {
  constructor(engine) {
    this.engine=engine;this.db=engine.db;this.running=new Map();this.cancellations=new ManagedCancellations(engine);
  }
  plan(id) {
    const p=this.engine.planAI.need(id);
    if (!p?.id || !['orgalpha','orgbravo'].includes(p.company)) fail('未核实当前公司的排期',404);
    return p;
  }
  version(plan) {return this.engine.planAI.contexts([plan]).get(plan.id).summary.revision;}
  proposal(planId,id) {
    const p=isKey(id) && query(this.db,sqlProposal,planId,id);
    if (!p) fail('本排期无此动作提案',404);
    return p;
  }
  row(planId,key) {
    const row=isKey(key) && query(this.db,sqlAction,planId,key);
    if (!row) fail('本排期无此逐笔指令',404);
    return row;
  }
  detail(planId,key) {
    const plan=this.plan(planId),row=this.row(plan.id,key);
    const events=this.db.prepare('SELECT at,phase,note FROM managed_action_events WHERE action_id=? ORDER BY sequence DESC LIMIT 60').all(row.id).reverse();
    return {...this.reviewed(plan.id,[row])[0],events};
  }
  reviewed(planId,rows) {
    const reviews=managedReviews(this.db,planId,rows.map(r=>r.id),this.engine.clock());
    return rows.map(row=>({...actionView(row),...(reviews.has(row.id) && {review:reviews.get(row.id)})}));
  }
  list(planId,{limit=30,cursor}={}) {
    const plan=this.plan(planId);
    if (typeof limit==='string' && /^\d{1,3}$/u.test(limit)) limit=Number(limit);
    if (!Number.isSafeInteger(limit) || limit<1 || limit>100) fail('每页动作数量须为 1 至 100');
    let pBefore=null,aBefore=null;
    if (cursor!=null && cursor!=='') {
      if (typeof cursor!=='string' || cursor.length>120) fail('动作列表游标无效');
      let parts;try{parts=JSON.parse(Buffer.from(cursor,'base64url').toString());}catch{fail('动作列表游标无效');}
      if(!Array.isArray(parts) || parts.length!==3 || parts[0]!==plan.id || !parts.slice(1).every(isCount)) fail('动作列表游标不属于该排期');
      [,pBefore,aBefore]=parts;
    }
    const page=(table,before)=>this.db.prepare('SELECT rowid AS seq,* FROM '+table+' WHERE plan_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?')
      .all(plan.id,before,before,limit+1);
    const proposals=page('managed_action_proposals',pBefore),actions=page('managed_actions',aBefore);
    const next=rows=>rows.length>limit?rows[limit-1].seq:0;
    return {proposals:proposals.slice(0,limit).map(frozenView),actions:this.reviewed(plan.id,actions.slice(0,limit)),
      capabilities:actionCapabilities(),nextCursor:next(proposals)||next(actions)?
        Buffer.from(JSON.stringify([plan.id,next(proposals),next(actions)])).toString('base64url'):null};
  }
  hasPending(planId,exceptId=null) {
    return !!query(this.db,`SELECT 1 FROM managed_actions WHERE plan_id=? AND status IN ${pending} AND id IS NOT ? LIMIT 1`,planId,exceptId);
  }
  accountConflict(aid,_pid,exceptId=null) {
    return !!query(this.db,`SELECT 1 FROM managed_actions WHERE account_id=? AND status IN ${pending} AND id IS NOT ? LIMIT 1`,aid,exceptId);
  }
  legacyConflict(aid) {
    return !!query(this.db,`SELECT 1 FROM shows s JOIN operations o ON o.sid=s.id WHERE
      json_extract(s.config,'$.accountId')=? AND o.status IN ${pending} LIMIT 1`,aid);
  }
  assertPolicyChange(planId,oldPolicy,newPolicy) {
    if (!newPolicy?.budgetAllocation) return;
    // A pure reduction can always revoke. Original holds survive in action rows until settled.
    const oldCaps=projectBudgetCaps(oldPolicy?.extraGrants),newCaps=projectBudgetCaps(newPolicy.extraGrants);
    const oldAccounts=new Map(oldPolicy?.budgetAllocation?.accounts?.map(x=>[x.accountId,x.limitFen]));
    if (oldPolicy?.budgetAllocation && newPolicy.budgetAllocation.totalFen<=oldPolicy.budgetAllocation.totalFen &&
        newPolicy.budgetAllocation.accounts.every(x=>x.limitFen<=(oldAccounts.get(x.accountId)??0)) &&
        [...newCaps].every(([k,n])=>n<=(oldCaps.get(k)??0))) return;
    checkHeldAllocation(this.db,planId,newPolicy);
  }
  recordDecision(s,current,decision) {
    const proposals=decision?.typedProposals;
    if (!proposals?.length || !s?.planAiMember || !s.planId) return [];
    if (!Array.isArray(proposals) || proposals.length>10) fail('类型化提案数量无效');
    return transaction(this.db,()=>{
      const ids=[];
      for (const raw of proposals) {
        const a=typedProposal(raw),row=this.freeze(s,current,a);
        ids.push(row.id);
        // Keep the proposed action visible even if execution is denied.
        const permission=this.permission(row,'auto');
        if (permission.allowed) {
          const data={requestKey:'auto-'+row.digest,digest:row.digest,expectedRevision:row.expected_revision};
          try{this.enqueue(row,data,'auto');}catch(e){if (!e.status) throw e;}
        }
      }
      if (ids.length) decision.proposalIds=ids;
      return ids;
    });
  }
  recordCreation(s,current,raw) {
    const plan=this.plan(s.planId);
    if (raw?.kind!=='createPremium' || raw.company!==plan.company || raw.planId!==plan.id || raw.accountId!==s.accountId ||
        raw.edition!=='standard' || raw.direction!=='create' ||
        !raw.params || !raw.before || raw.before.accountId!==s.accountId || raw.before.projectId!==raw.projectId || raw.before.complete!==true ||
        !Array.isArray(raw.before.ids) || raw.before.ids.length>20000 || !raw.before.ids.every(isId) ||
        new Set(raw.before.ids).size!==raw.before.ids.length) fail('创建意图与本户、项目或完整前清单不符');
    const {before,kind,intentId,paramsDigest,templateDigest,projectId,reason,reviewWhen}=raw;
    const params=premiumParams(raw.params);
    ok(digestOf(params)===paramsDigest,'创建参数与原意图摘要不一致');
    const a={...typedProposal({kind,intentId,paramsDigest,templateDigest,projectId,reason,reviewWhen},{allowCreate:true}),params,before};
    if (Buffer.byteLength(JSON.stringify(a))>512000) fail('创建意图清单超出可验证上限');
    return transaction(this.db,()=>this.freeze(s,current,a).id);
  }
  freeze(s,current,proposal) {
    const active=this.engine.need(s.id),plan=this.plan(s.planId);
    ok(active.revision===s.revision && active.planAiMember && active.planId===plan.id && active.accountId===s.accountId &&
      plan.accountIds.includes(s.accountId) && active.status==='running' && !active.aiOff && active.mode!=='observe','来源场次或授权版本已变');
    const r=modelRound(this.db,active,current.id),now=this.engine.clock();
    ok(r.company===plan.company && r.accountId===s.accountId,'本轮实测与公司排期不符');
    const action={...proposal,edition:'standard',accountId:s.accountId,direction:targetOf(proposal).direction};
    const expectedRevision=this.version(plan);
    const key=[plan.company,plan.id,s.id,s.revision,s.policyGeneration??null,expectedRevision,r.id,action];
    const id='prop-'+hash(key);
    const existing=query(this.db,sqlProposal,plan.id,id);
    if (existing) return existing;
    let evidence={},issue=null;
    try{evidence=collectEvidence(this.engine,active,r.id,action,plan,now);}catch(e){issue=message(e);}
    const expiresAt=Math.min(Date.parse(plan.endsAt),r.at+60_000,evidence.expiresAt??Infinity);
    ok(isCount(expiresAt),'提案有效期缺少排期或原始样本');
    const digest=hash([...key,expiresAt,evidence,issue]);
    this.db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,generation,
      at,expires_at,expected_revision,digest,action,evidence,issue) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,plan.id,s.id,s.accountId,
      action.projectId,action.kind,action.direction,r.id,s.revision,s.policyGeneration??null,now,expiresAt,expectedRevision,digest,
      JSON.stringify(action),JSON.stringify(evidence),issue);
    return this.proposal(plan.id,id);
  }
  fresh(p) {
    const s=this.engine.need(p.sid),plan=this.plan(p.plan_id),now=this.engine.clock();
    ok(!this.engine.shutdown?.signal.aborted && now>=p.at && now<p.expires_at && s.planId===plan.id && s.accountId===p.account_id &&
      plan.accountIds.includes(s.accountId) && s.revision===p.rev && (s.policyGeneration??null)===p.generation &&
      this.version(plan)===p.expected_revision && !this.engine.shutdownPlans?.active(plan.id),'提案或原授权已过期、已交接或版本已更新');
    return {s,plan,now};
  }
  permission(p,source,exceptId=null,lastMaterial=false) {
    return trusted(()=>{
      const {s,plan,now}=this.fresh(p),a=JSON.parse(p.action);
      const {direction}=targetOf(a);
      ok(direction===a.direction && direction===p.direction,'冻结动作的目标值与授权方向不符');
      ok(s.planAiMember && s.status==='running' && !s.aiOff && !s.blocked && s.mode==='auto' && s.policyV1 &&
        this.engine.planAI.policyMatches(s) && this.engine.captureAllowed(s) && (s.observedProjectIds??s.projectIds).includes(a.projectId),
        '本户已撤权、停止托管或未登记该智擎项目');
      const caps=actionCapabilities().find(c=>c.kind===a.kind && c.direction===direction);
      ok(caps?.confirmed && (source!=='auto' || caps.automatic),'此动作和方向尚未独立开放');
      ok(typeof this.engine.platform?.executeManagedAction==='function' && typeof this.engine.ledger?.authorizeManaged==='function',
        '当前执行器或最终许可账本不可用');
      ok(!this.accountConflict(s.accountId,null,exceptId) && !this.legacyConflict(s.accountId) &&
        !this.engine.shutdownPlans?.accountActive(s.accountId),'本户已有未决动作或正在关停，须先按原键核对');
      validateAllocation(s.policyV1.budgetAllocation,s.policyV1.extraGrants??[],plan);
      const grant=grantAndLimits(this.db,s,a,plan,now,exceptId);
      ok(source!=='auto' || grant.automatic && a.kind!=='createPremium','此动作只限运营逐笔确认');
      ok(!p.issue,p.issue??'冻结证据待补');
      const evidence=collectEvidence(this.engine,s,p.round_id,a,plan,now);
      const original=JSON.parse(p.evidence);
      ok(sameEvidence(original,evidence),'已冻结的原值、来源、范围或父子对象证据已变化，须重提');
      const last=evidence.assetEvidence?.enabledCount===1 && a.kind==='materialSwitch' && a.direction==='pause';
      ok(!last || source==='confirmed' && lastMaterial,'暂停最后可投素材需要单独确认影响');
      const m=this.engine.managedPolicyPermission(s,{projectId:a.projectId,roundId:p.round_id,
        expectedEnabled:evidence.expectedEnabled,increase:['enable','increase','create'].includes(direction),exceptId},now);
      if (!m.allowed) return {allowed:false,code:m.code,reason:m.reason??'本场风险约束尚未通过',resumeWhen:m.resumeWhen};
      const expiresAt=Math.min(p.expires_at,grant.expiresAt,m.expiresAt??Infinity);
      ok(now<expiresAt,'提交授权已过期');
      return {reason:'已核对本户对象、两轮证据和独立方向权限',expiresAt,evidence:original,grant};
    });
  }
  preview(planId,id) {
    const p=this.proposal(this.plan(planId).id,id),a=JSON.parse(p.action);
    const ev=JSON.parse(p.evidence);
    const requiresLast=a.kind==='materialSwitch' && a.direction==='pause' && ev.assetEvidence?.enabledCount===1;
    // Preview can enable the risk-confirmation form. Only enqueue consumes a
    // matching opt-in digest. All other permissions still apply to this preview.
    const permission=this.permission(p,'confirmed',null,requiresLast),draft=trusted(()=>{
      const {s,plan,now}=this.fresh(p);
      ok(typeof this.engine.platform?.draftManagedAction==='function','本机无草稿执行器');
      draftEvidence(this.engine,s,p,plan,now);
    });
    const existing=query(this.db,'SELECT * FROM managed_actions WHERE proposal_id=?',id);
    return {...frozenView(p),evidence:ev,canDraft:draft.allowed && !existing,draftIssue:draft.reason,
      permission:{allowed:permission.allowed,reason:permission.allowed && requiresLast?'须另外确认暂停最后一条可投视频的影响':permission.reason,
        ...(permission.code && {code:permission.code}),...(permission.resumeWhen && {resumeWhen:permission.resumeWhen})},
      requiresLastMaterialConfirmation:requiresLast,
      ...(existing && {action:this.reviewed(planId,[existing])[0]})};
  }
  async access(s,signal,roundId=null) {
    signal?.throwIfAborted();
    const e=this.engine;
    // The engine makes one fresh directory lookup for a single account or the
    // entire shared round. Read-only replay needs only the operating account.
    const allowed=roundId===null?await e.writerAccountAccess?.(s,signal):await e.autoReportAccess?.(s,roundId,signal);
    if (allowed!==true) fail('当前公司尚未核实该户或本轮共享来源的报表权限',403);
    signal?.throwIfAborted();return true;
  }
  async draft(planId,id,data,{signal}={}) {
    validateBody(data);
    const p=this.proposal(this.plan(planId).id,id);
    ok(data.expectedRevision===p.expected_revision && data.digest===p.digest,'草稿预览已变化');
    const allowed=()=>{
      const {s,plan,now}=this.fresh(p);
      ok(!this.accountConflict(s.accountId) && !this.legacyConflict(s.accountId) && !query(this.db,'SELECT 1 FROM managed_actions WHERE proposal_id=?',id),
        '本户有在途动作或此提案已经处理');
      const latest=draftEvidence(this.engine,s,p,plan,now);
      return {s,plan,latest};
    };
    const {s,plan}=allowed();
    signal??=this.engine.shutdown.signal;
    await this.access(s,signal,p.round_id);const {latest}=allowed();
    if (typeof this.engine.platform?.draftManagedAction!=='function') conflict('本机未配置金额草稿适配器');
    const result=await this.engine.platform.draftManagedAction({sessionId:s.id,accountId:s.accountId,company:plan.company,
      projectId:p.project_id,kind:p.kind,planId:plan.id,timeZone:s.timeZone,signal,browserEdition:'zhiqing',
      action:{...attachEvidence(JSON.parse(p.action),JSON.parse(p.evidence)),...latest},checkReportAccess:x=>this.access(s,x,p.round_id),expiresAt:p.expires_at,
      checkAllowed:()=>trusted(allowed).allowed});
    ok(result?.submitted===false && ['draft','skipped','handoff'].includes(result.status),'金额试填未返回可核实的未提交状态，须人工核对');
    return result;
  }
  confirm(planId,id,data) {
    validateBody(data,{confirm:true});
    return transaction(this.db,()=>{
      const p=this.proposal(this.plan(planId).id,id);
      return this.enqueue(p,data,'confirmed');
    });
  }
  enqueue(p,data,source) {
    const digest=hash([p.id,data.digest,data.expectedRevision,data.lastMaterialDigest??null,source]);
    const old=query(this.db,sqlAction,p.plan_id,data.requestKey);
    if (old) {
      ok(old.request_digest===digest,'请求键已用于另一确认内容');
      return actionView(old);
    }
    ok(data.expectedRevision===p.expected_revision && data.digest===p.digest,'请刷新本场提案，重新确认原值、范围及风险');
    ok(!query(this.db,'SELECT 1 FROM managed_actions WHERE proposal_id=?',p.id),'这项提案已有逐笔请求，原键待核，不得换键重发');
    const a=JSON.parse(p.action),last=data.lastMaterialDigest!==undefined;
    ok(!last || (data.lastMaterialDigest===p.digest && source==='confirmed' && a.kind==='materialSwitch' && a.direction==='pause' &&
      JSON.parse(p.evidence).assetEvidence?.enabledCount===1),'末条素材确认须绑定本次已核实的影响及原摘要');
    const perm=this.permission(p,source,null,last);ok(perm.allowed,perm.reason);
    const id='managed-'+hash([p.plan_id,data.requestKey]),now=this.engine.clock();
    const {expected,target}=targetOf(a),s=this.engine.need(p.sid),ev=perm.evidence;
    const book=managedRequest({action:attachEvidence(a,ev),sessionId:p.sid,key:id,revision:p.rev,accountId:p.account_id,
      source,roundId:ev.evidenceRoundId,proposalDigest:p.digest,expiresAt:perm.expiresAt,...(last && {lastMaterialDigest:data.lastMaterialDigest})});
    const hold=p.kind==='budget'?JSON.stringify(accountHold(s.policyV1,p.account_id)):null;
    this.db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,
      request_digest,source,at,updated_at,status,book,hold,delta_fen,last_material) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(
      id,p.plan_id,p.sid,p.account_id,p.project_id,p.kind,p.direction,childOf(a),p.id,data.requestKey,digest,source,now,now,
      JSON.stringify(book),hold,money(a)?Math.abs(target-expected):0,Number(last));
    this.event(id,'queued','已按本场确认内容预占，尚未向平台派发');
    return actionView(this.row(p.plan_id,data.requestKey));
  }
  event(id,phase,text) {this.db.prepare('INSERT INTO managed_action_events(action_id,at,phase,note) VALUES(?,?,?,?)').run(id,this.engine.clock(),phase,text==null?null:note(text));}
  cancel(planId,key) {
    const plan=this.plan(planId);
    const result=transaction(this.db,()=>{
      const row=this.row(plan.id,key);
      if (liveStates.includes(row.status) && !row.revoked) this.revokeRow(row,'运营已撤回本笔授权');
      return actionView(this.row(plan.id,key));
    });
    this.running.get(result.id)?.abort();return result;
  }
  revokeRow(row,reason) {
    this.db.prepare(`UPDATE managed_actions SET revoked=1,updated_at=?,note=?,cancel_book=CASE WHEN status='queued' THEN 0 ELSE 1 END,
      recheck_at=CASE WHEN read_retry>0 THEN NULL ELSE recheck_at END,read_retry=0,
      status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END WHERE id=?`).run(this.engine.clock(),reason,row.id);
    this.event(row.id,'revoked',reason);
  }
  invalidate() {
    const rows=this.db.prepare(`SELECT * FROM managed_actions WHERE status IN ${pending} AND revoked=0`).all();
    for(const item of rows) transaction(this.db,()=>{
      const row=this.row(item.plan_id,item.request_key);
      if (!liveStates.includes(row.status) || row.revoked) return;
      const p=this.proposal(row.plan_id,row.proposal_id);
      if (!this.permission(p,row.source,row.id,!!row.last_material).allowed) {
        // Once delivery has ended, old write evidence need not stay fresh to
        // inspect the original receipt under the still-active reading scope.
        const deliveryEnded=row.dispatched_at!=null && (row.delivery_us==null || row.delivery_us<=clockUs());
        if (deliveryEnded && (row.read_retry>0 || row.status==='running') && this.autoReadAllowed(row,p,this.engine.clock())) return;
        this.revokeRow(row,'本场授权、范围或证据已失效，不再交付新许可');this.running.get(row.id)?.abort();
      }
    });
  }
  reconcile(planId,key) {
    const plan=this.plan(planId);
    return transaction(this.db,()=>{
      const row=this.row(plan.id,key);
      if (row.status==='uncertain') {
        if (!row.recovery) {
          this.db.prepare('UPDATE managed_actions SET recovery=1 WHERE id=?').run(row.id);
          this.event(row.id,'recheck','只读核实原键，无新提交');
        }
      } else if (row.status==='running' || row.status==='queued') conflict('该指令尚在处理，不能重发');
      return actionView(row);
    });
  }
  async flushCancellations(strict=false,aid=null) {
    if(strict) await this.cancellations.flush(aid);else this.cancellations.kick(aid);
  }
  async waitForRevokedSubmission(aid=null) {
    if(aid!==null && !isId(aid)) fail('仅能等待指定完整户号的在途许可');
    let failure;
    try{await this.flushCancellations(true,aid);}catch(e){failure=e;}
    // A competing worker records the monotonic deadline under the same SQLite writer lock used
    // by revoke. On host reboot, all old browser processes are gone. Bound the grace to one window.
    const row=query(this.db,'SELECT max(delivery_us) AS until FROM managed_actions WHERE revoked=1 AND delivery_us IS NOT NULL AND (? IS NULL OR account_id=?)',aid,aid);
    const ms=Math.min(maxClickWindowMs+1,Math.max(0,Math.ceil(((row.until??0)-clockUs())/1000)));
    if(ms) await new Promise(resolve=>setTimeout(resolve,ms));
    if(failure) throw failure;
  }
  claim(aid,onlyRead) {
    const now=this.engine.clock(),scope=aid===null?'':' AND account_id=?',args=aid===null?[]:[aid];
    // Keep idle polling out of SQLite write transactions. Recheck under the
    // short writer lock below, including the account and recovery-only filter.
    const ready=`(status='uncertain' AND (recovery=1 OR recheck_at<=?) AND (delivery_us IS NULL OR delivery_us<=? OR delivery_us>?))`;
    const steady=clockUs(),bounds=[now,steady,steady+maxClickWindowMs*1000+1000];
    const due=onlyRead?ready:"(status='queued' OR "+ready+")";
    const expired="(status='running' AND (lease_until<=? OR lease_until>?))";
    if(!query(this.db,`SELECT 1 FROM managed_actions WHERE status IN ${pending} AND (${due} OR ${expired})${scope} LIMIT 1`,
      ...bounds,now,now+runLeaseMs,...args))return null;
    return transaction(this.db,()=>{
      this.db.prepare(`UPDATE managed_actions SET status='uncertain',recovery=1,owner=NULL,revoked=1,cancel_book=1,note='进程中断，按原键核实'
        WHERE ${expired}${scope}`).run(now,now+runLeaseMs,...args);
      const row=query(this.db,`SELECT * FROM managed_actions WHERE status IN ${pending} AND ${due}${scope}
        ORDER BY recovery DESC,at,rowid LIMIT 1`,...bounds,...args);
      if(!row) return null;
      const token=randomUUID(),replay=row.status==='uncertain';
      this.db.prepare("UPDATE managed_actions SET status='running',owner=?,lease_until=?,recovery=0,updated_at=? WHERE id=?").run(token,now+runLeaseMs,now,row.id);
      this.event(row.id,replay?'recheck':'precheck',null);return {row,p:this.proposal(row.plan_id,row.proposal_id),token,replay};
    });
  }
  workerStep(signal=this.engine.shutdown.signal,{accountId=null,reconcileOnly=false}={}) {
    if(accountId!==null && !isId(accountId) || typeof reconcileOnly!=='boolean') fail('动作调度范围无效');
    if(signal.aborted) return false;
    this.cancellations.kick(accountId);
    const claim=this.claim(accountId,reconcileOnly);if(!claim) return false;
    return this.perform(claim,signal);
  }
  autoReadAllowed(row,p,now,due=now) {
    if(row.source!=='auto' || row.revoked || row.dispatched_at==null) return false;
    const s=this.engine.need(row.sid),plan=this.plan(row.plan_id);
    return s.planId===plan.id && s.accountId===row.account_id && plan.accountIds.includes(s.accountId) &&
      s.revision===p.rev && (s.policyGeneration??null)===p.generation && s.planAiMember && s.status==='running' &&
      s.mode==='auto' && !s.aiOff && !s.blocked && now>=row.dispatched_at && due<Date.parse(plan.endsAt) &&
      (s.observedProjectIds??s.projectIds).includes(row.project_id) && this.engine.planAI.policyMatches(s) &&
      !this.engine.shutdownPlans?.active(plan.id) && !this.engine.shutdownPlans?.accountActive(s.accountId) && this.engine.captureAllowed(s);
  }
  async perform(claim,signal) {
    const {row,p,token,replay}=claim,ctl=new AbortController();
    this.running.set(row.id,ctl);
    const s=this.engine.need(row.sid),book=JSON.parse(row.book),a=JSON.parse(p.action),evidence=JSON.parse(p.evidence);
    const action={...attachEvidence(a,evidence),proposalDigest:p.digest,source:row.source,...(row.last_material &&
      {lastMaterialConfirmed:true,lastMaterialDigest:p.digest})};
    const read=()=>query(this.db,'SELECT * FROM managed_actions WHERE id=?',row.id);
    const permit=()=>{
      const live=read();
      ok(!replay && !ctl.signal.aborted && !signal.aborted && !live.revoked && live.owner===token && live.status==='running' &&
        live.lease_until>this.engine.clock() && this.engine.clock()<book.expiresAt,'原键已撤销、过期或更换执行者');
      const answer=this.permission(p,row.source,row.id,!!row.last_material);ok(answer.allowed,answer.reason);return answer;
    };
    const checkAllowed=()=>trusted(permit).allowed;
    const onBrowserCommit=(deadline,validForMs)=>transaction(this.db,()=>{
      const check=permit(),now=this.engine.clock(),remaining=deadline-Date.now();
      // The bridge pairs the absolute deadline with the floor-rounded,
      // shorter monotonic grant. A stale or mismatched pair must not commit.
      ok(Number.isSafeInteger(deadline) && isCount(validForMs) && validForMs>0 && validForMs<=maxClickWindowMs &&
        remaining>0 && remaining<=validForMs && remaining<=Math.min(check.expiresAt,book.expiresAt)-now,
        '浏览器提交窗口超出本次授权或证据有效期');
      ok(this.db.prepare(`UPDATE managed_actions SET dispatched_at=?,updated_at=?,delivery_us=?
        WHERE id=? AND status='running' AND owner=? AND revoked=0 AND dispatched_at IS NULL`).run(
        now,now,clockUs()+validForMs*1000+1,row.id,token).changes===1,'本笔许可已交付或失效');
      this.event(row.id,'dispatched','一次性许可已交付，等待点击和独立回读');
      return clicked=>{
        if(typeof clicked!=='boolean' || !this.db.isOpen) return;
        transaction(this.db,()=>{
          if(this.db.prepare('UPDATE managed_actions SET clicked=?,delivery_us=NULL WHERE id=? AND clicked IS NULL AND owner=?')
            .run(Number(clicked),row.id,token).changes) this.event(row.id,clicked?'clicked':'not_clicked',null);
        });
      };
    });
    const timedRead=replay && row.read_retry>0 && !row.recovery;
    const checkTimedRead=()=>{
      if(!timedRead) return;
      const live=read();
      ok(live.owner===token && this.autoReadAllowed(live,p,this.engine.clock()),'本场自动复核范围已结束，保留原键待核');
    };
    const checkReportAccess=async requestSignal=>{
      checkTimedRead();await this.access(s,requestSignal,replay?null:p.round_id);checkTimedRead();
      return true;
    };
    let result,entered=false,authorized=false;
    try {
      const authSignal=AbortSignal.any([signal,ctl.signal]);
      if(!replay) {
        permit();await this.access(s,authSignal,p.round_id);permit();
        await this.engine.ledger.configure(s,authSignal);permit();
        authorized=true;await this.engine.ledger.authorizeManaged(book,authSignal);permit();
      }else await checkReportAccess(timedRead?authSignal:signal);
      entered=true;
      result=await this.engine.platform.executeManagedAction({company:this.plan(row.plan_id).company,planId:row.plan_id,sessionId:s.id,
        accountId:row.account_id,projectId:row.project_id,key:row.id,timeZone:s.timeZone,action,proposal:action,kind:a.kind,
        direction:a.direction,browserEdition:'zhiqing',source:row.source,revision:p.rev,generation:p.generation,
        policyGeneration:p.generation,proposalDigest:p.digest,roundId:book.roundId,expiresAt:book.expiresAt,bookReq:book,signal:timedRead?authSignal:signal,
        permissionSignal:ctl.signal,reconcileOnly:replay,knownDispatched:row.dispatched_at!=null,knownDispatchedAt:row.dispatched_at,
        knownClicked:row.clicked==null?null:!!row.clicked,
        checkAllowed,checkReportAccess,onBrowserCommit});
      ok(['verified','unchanged','skipped','uncertain'].includes(result?.status),'平台未返回已知的结果阶段');
      const recorded=read();
      if (recorded.clicked!=null && typeof result.clicked==='boolean') ok(result.clicked===!!recorded.clicked,'原键两处点击记录矛盾，保留待核');
      const steady=clockUs();
      if (result.status!=='uncertain' && recorded.clicked==null && typeof result.clicked!=='boolean' &&
          recorded.delivery_us>steady && recorded.delivery_us<=steady+maxClickWindowMs*1000+1000)
        conflict('浏览器交付窗口尚未收束，也未得到原键点击结果，保留待核');
      if (recorded.dispatched_at!=null && result.status==='skipped') {
        const noCreation=a.kind==='createPremium' && result.observed===null && result.absenceVerified===true && result.createdId==null;
        const duplicate=noCreation && result.duplicateDetected===true && isId(result.duplicateId) && a.before.ids.includes(result.duplicateId);
        ok(duplicate || result.clicked===false && recorded.clicked!==1 && (a.kind==='createPremium'?noCreation:result.observed!=null),
          '已有交付记录，尚未完整核实未点击或原任务判重和无新增，保留待核');
      }
      if (['verified','unchanged'].includes(result.status)) {
        const matches=a.kind==='createPremium'?isId(result.createdId) && result.createdId===result.observed:
          result.observed===book.target;
        ok(matches,'平台独立回读没有核实本笔目标');
        if (!replay && result.status==='verified') ok(read().dispatched_at!==null,'没有浏览器交付记录，不能标为已执行');
        if (result.clicked===false && result.status==='verified') result={...result,status:'unchanged'};
      }
    }catch(e){result={status:replay || entered?'uncertain':'skipped',note:message(e)};}
    finally{if(this.running.get(row.id)===ctl) this.running.delete(row.id);}
    transaction(this.db,()=>{
      const live=read();
      if(live.owner!==token) return; // Another lease now owns the read-only reconciliation.
      const {status}=result;
      const clicked=typeof result.clicked==='boolean' && (replay || live.dispatched_at!==null || result.clicked===false)?Number(result.clicked):null;
      const observed=result.observed==null?null:JSON.stringify(result.observed);
      const noteText=note(result.note??(status==='verified'?'已回读到目标值，点击证据单列':'本笔结果已登记'));
      // A platform notice defers the original budget key to its Beijing midnight
      // and takes precedence over the ordinary short retries.
      const day=86_400_000,now=this.engine.clock(),sent=live.dispatched_at;
      const midnight=isCount(sent)?sent+day-(sent+8*3_600_000)%day:null;
      let recheckAt=status==='uncertain' && a.kind==='budget' && midnight!==null && midnight>now &&
        (result.recheckAt===midnight || live.read_retry===0 && live.recheck_at===midnight) ? midnight : null;
      let readRetry=0;
      if(status==='uncertain' && recheckAt===null && (!replay || live.read_retry>0) && live.read_retry<readRetryDelays.length) {
        const next=now+readRetryDelays[live.read_retry];
        if(this.autoReadAllowed(live,p,now,next)) {
          readRetry=live.read_retry+1;
          recheckAt=next;
        }
      }
      const steady=clockUs(),clearWindow=live.delivery_us!=null && (clicked!==null || live.clicked!=null ||
        live.delivery_us<=steady || live.delivery_us>steady+maxClickWindowMs*1000+1000);
      this.db.prepare(`UPDATE managed_actions SET status=?,owner=NULL,lease_until=NULL,updated_at=?,clicked=coalesce(clicked,?),observed=?,recheck_at=?,read_retry=?,
        note=?,cancel_book=CASE WHEN ? THEN 1 ELSE cancel_book END,delivery_us=CASE WHEN ? THEN NULL ELSE delivery_us END WHERE id=?`).run(
        status,now,clicked,observed,recheckAt,readRetry,noteText,Number(authorized && !entered),Number(clearWindow),row.id);
      this.event(row.id,replay?'readback':'result',noteText);
      if(status==='verified') recordManagedReview(this.db,row.id,this.engine.clock());
    });
    return true;
  }
}

