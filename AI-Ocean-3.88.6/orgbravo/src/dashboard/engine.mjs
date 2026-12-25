import {safeBusinessInput,permittedBusinessText} from './business-privacy.mjs';
import {LivePlanAI,planAiStartsAt} from './plan-ai.mjs';
import {PlanShutdown} from './plan-shutdown.mjs';
import {ManagedActions} from './managed-actions.mjs';
import {CreateIntents} from './create-intent.mjs';
import {planInsightDeadline} from './plan-insights.mjs';
import {allowAction,assessProjectLimits,projectPolicyWindows,readPolicyPoints} from './managed-policy.mjs';
import {buildPlanEvidence} from './plan-evidence.mjs';
import {processActionReviews,recordActionReview} from './action-review.mjs';
import {AIReviews} from './ai-review.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {show,sample,operation} from './store.mjs';
import {summarize,summaryOnly,analysisInstructions,browserEditionsAnalysisInstructions,shadowSwitchInstructions,apiAnalysisInstructions,analysisPrompt,validateDecision} from './observations.mjs';
import {captureApiSample} from './api-sample.mjs';
import {ManagedFusion,automaticProjects,browserEvidenceDigest,fusionContext,managedPrompt,usesDualCapture,usesManagedFusion} from './managed-fusion.mjs';
import {guidanceInstructions} from './operator-guidance.mjs';
import {analysisEvidenceIssue,evidenceLifetimeMs} from './analysis-evidence.mjs';
import {appendOperationEvent,initOperationEvents} from './operation-events.mjs';
import {transaction} from '../runtime/store.mjs';
import {getPlan} from './plans.mjs';
import {listUnitCounts} from './live-units.mjs';
import {maxClickWindowMs} from './platform-page.mjs';

const digits = /^\d{1,64}$/u;
const modes = ['observe','suggest','auto'];
const displayOnly='本分钟分析已领取，本次浏览器更新仅上屏';
const planInsightExpired='本轮整场判断、覆盖或分享授权已变化，需重新观测';
const reportDate = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const message = e => String(e?.message || '操作失败').slice(0,650);
const json = JSON.stringify;
// Shared by processes on this machine and unaffected by wall-clock corrections.
const steadyUs = () => Number(process.hrtime.bigint()/1000n);
// Earlier shows use their saved revision until the first AI-only change.
const keepManualRevision = "json_set(config,'$.manualRevision',coalesce(json_extract(config,'$.manualRevision'),revision))";
function requireThat(condition, text) { if (!condition) throw new Error(text); }
const conflict=text=>Object.assign(new Error(text),{status:409});
function validText(input, min, max) { return typeof input==='string' && input.trim().length>=min && input.length<=max; }
function ledgerLabel(input, max) {
  if (typeof input !== 'string') return false;
  const trimmed=input.trim();
  return trimmed.length>0 && [...trimmed].length<=max && !/[\p{C}\p{Z}]/u.test(trimmed.replaceAll(' ',''));
}
function projectList(list, limit=100, pattern=digits) {
  requireThat(Array.isArray(list) && list.length<=limit &&
    list.findIndex(id=>typeof id!=='string' || !pattern.test(id))===-1 &&
    new Set(list).size===list.length, `项目清单需要互不重复的完整数字 ID，最多 ${limit} 项`);
  return list;
}

function browserFailure(error) {
  return {status:'error',error:message(error),projects:[],projectCount:null,
    spendFen:null,paid:null,impressions:null,clicks:null,platformAt:null};
}

const observedProjects=s=>s.observedProjectIds??s.projectIds;
const closeKey=(grant,s,pid)=>'close-'+createHash('sha256').update(json([grant.closeId,s.id,s.accountId,pid])).digest('hex');

function sameProjects(first,second) {
  return first.length===second.length && first.every(id=>second.includes(id));
}

function setBrowserCoverage(full) {
  const groups=Object.values(full.browserEditions);
  const empty=groups.every(g=>!g.projectCount);
  if (groups.every(g=>g.status==='error')) full.browserCollectionStatus='error';
  else if (groups.some(g=>['partial','error'].includes(g.status))) full.browserCollectionStatus='partial';
  else full.browserCollectionStatus=empty?'empty':'ok';
  if (full.source==='oceanengine-browser') {
    full.empty=empty;
    if (full.browserCollectionStatus==='error') full.error??='两版均未取得可用数据';
    if (full.browserCollectionStatus!=='ok' || !full.collectionStatus) full.collectionStatus=full.browserCollectionStatus;
  }
}

export class Dashboard {
  constructor({db,platform,ledger,ai,reportClient,checkAccounts,readSettings,latestApi,accountCaptureAllowed,accountReadAllowed,planCandidateReader,clock=Date.now}) {
    Object.assign(this,{db,platform,ledger:ledger?.forDashboard?.(db.location())??ledger,ai,reportClient,clock});
    this.checkAccounts=checkAccounts;
    this.accountCaptureAllowed=accountCaptureAllowed;
    this.accountReadAllowed=accountReadAllowed;
    this.planCandidateReader=planCandidateReader;
    this.readSettings=readSettings ?? (()=>db.prepare('SELECT model,reasoning_effort AS reasoningEffort FROM settings WHERE id=1').get());
    this.reviews = new AIReviews({db,ai,clock,need:id=>this.need(id),readKnowledge:s=>s.sampleSource==='api'?null:this.ledger.knowledge?.(s)});
    this.tasks = new Map();
    this.nextWorker=new Map();
    this.accountWork={analysis:new Map(),fusion:new Map()};
    db.exec("CREATE INDEX IF NOT EXISTS active_show_worker ON shows(id) WHERE status IN ('running','closing','ending')");
    this.activeWorker=db.prepare(`SELECT * FROM shows WHERE status IN ('running','closing','ending') AND id>?
      AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`);
    this.latestSampleId=db.prepare('SELECT id FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1');
    // The first predicate matches the pending_operation partial index, keeping
    // settled receipts out of the browser worker's idle poll.
    this.nextOperation=db.prepare(`SELECT o.* FROM operations o JOIN shows s ON s.id=o.sid
      WHERE o.status IN ('queued','running','uncertain') AND (o.status='queued' OR (o.status='uncertain' AND o.recovery IN (1,2)))
      AND (s.blocked IS NULL OR (s.status IN ('stopped','closed') AND o.status='uncertain' AND o.recovery=2))
      AND (o.sid=? OR s.status NOT IN ('running','ending','closing'))
      ORDER BY o.recovery DESC,o.rowid LIMIT 1`);
    this.switchRequests = new Map();
    this.shutdown = new AbortController();
    this.fusion = new ManagedFusion(db,{clock,latestApi});
    this.fusion.canProbe=typeof reportClient?.readAdSwitches==='function';
    this.planAI=new LivePlanAI(this);
    this.shutdownPlans=new PlanShutdown(this);
    this.managedActions=new ManagedActions(this);
    this.createIntents=new CreateIntents(this);
    this.revoking=db.prepare('SELECT sid,revision FROM managed_ledger_revocations WHERE next_at<=? ORDER BY next_at,sid LIMIT 1');
    this.revokingAccount=db.prepare(`SELECT q.sid,q.revision FROM managed_ledger_revocations q JOIN shows s ON s.id=q.sid
      WHERE s.config->>'$.accountId'=? AND q.next_at<=? ORDER BY q.next_at,q.sid LIMIT 1`);
    this.revocationTasks=new Map();
    this.retired=db.prepare('SELECT 1 FROM managed_ledger_revocations WHERE sid=?');
    initOperationEvents(db);
    db.exec(`CREATE INDEX IF NOT EXISTS recent_switch_changes ON operation_events(at,operation_id)
      WHERE (phase='browser' AND status='clicked') OR (phase IN ('result','recheck') AND status='verified');
      CREATE INDEX IF NOT EXISTS recent_managed_changes ON managed_action_events(at,action_id)
      WHERE phase IN ('clicked','result','readback');
      CREATE TABLE IF NOT EXISTS browser_submissions (
      operation_id TEXT PRIMARY KEY REFERENCES operations(id), expires_us INTEGER NOT NULL
    ) STRICT`);
    const now=steadyUs();
    db.prepare('DELETE FROM browser_submissions WHERE expires_us<=?').run(now);
    // A reboot resets the monotonic clock and also ends every old browser worker.
    db.prepare('UPDATE browser_submissions SET expires_us=? WHERE expires_us>?').run(now+maxClickWindowMs*1000,now+maxClickWindowMs*1000);
    const outstanding=db.prepare('SELECT o.*,b.expires_us FROM browser_submissions b JOIN operations o ON o.id=b.operation_id').all();
    for (const op of outstanding) {
      const action={permission:new AbortController(),delivery:null,finished:true};
      this.switchRequests.set(op,action);
      this.awaitSwitchDelivery(op,action,Math.max(0,Math.ceil((op.expires_us-steadyUs())/1000)));
    }
    this.invalidateSwitches();
  }

  row(id) { return this.db.prepare('SELECT * FROM shows WHERE id=?').get(id); }
  activeRow() { return this.db.prepare("SELECT * FROM shows WHERE status IN ('running','ending','closing') LIMIT 1").get(); }
  need(id) {
    requireThat(typeof id==='string','缺少场次 ID');
    const s=show(this.row(id));
    if (!s) throw Object.assign(new Error('当前公司工作区没有此场次'),{status:/^desk-[0-9a-f-]{36}$/iu.test(id)?404:400});
    return s;
  }
  model() { return this.readSettings().model; }
  reasoningEffort() { return this.readSettings().reasoningEffort; }
  invalidateSwitches() {
    this.managedActions?.invalidate();
    for (const [op,{permission}] of this.switchRequests) {
      if (!this.canExecute(op)) permission.abort(new Error('这次操作的场次、对象、时效或授权已变化。'));
    }
  }
  async waitForRevokedSubmission(accountId=null) {
    const pending=[];
    for (const [op,action] of this.switchRequests) {
      if (action.permission.signal.aborted && action.delivery && (!accountId || this.need(op.sid).accountId===accountId)) pending.push(action.delivery);
    }
    // Another Dashboard may already have delivered a permit. Revoke and submit both
    // hold the company writer lock. Once revoked, no new delivery can be inserted.
    const rows=this.db.prepare(`SELECT o.*,b.expires_us FROM browser_submissions b JOIN operations o ON o.id=b.operation_id
      JOIN shows s ON s.id=o.sid WHERE b.expires_us>? AND (? IS NULL OR s.config->>'$.accountId'=?)`).all(steadyUs(),accountId,accountId);
    for (const op of rows) if (!this.canExecute(op) && ![...this.switchRequests.keys()].some(k=>k.id===op.id)) {
      const remaining=Math.min(maxClickWindowMs+1,Math.ceil((op.expires_us-steadyUs())/1000));
      if (remaining>0) pending.push(new Promise(resolve=>setTimeout(resolve,remaining)));
    }
    pending.push(this.flushManagedRevocations(true,accountId),this.managedActions.waitForRevokedSubmission(accountId));
    const failed=(await Promise.allSettled(pending)).find(r=>r.status==='rejected');
    if (failed) throw failed.reason;
  }
  async flushManagedRevocations(wait=false,accountId=null) {
    // Serialize only the same session cutoff. A broken ledger for a different
    // account cannot stall this member's explicit withdrawal or close.
    const due=this.clock();
    const row=accountId?this.revokingAccount.get(accountId,wait?Number.MAX_SAFE_INTEGER:due):this.revoking.get(wait?Number.MAX_SAFE_INTEGER:due);
    if (!row) return;
    if (this.shutdown.signal.aborted) {
      if (wait) throw new Error('服务退出，账本撤权仍待核实');
      return;
    }
    if (!wait) return this.revokeVersion(row);
    const rows=this.db.prepare(`SELECT q.sid,q.revision FROM managed_ledger_revocations q JOIN shows s ON s.id=q.sid
      WHERE ? IS NULL OR s.config->>'$.accountId'=? ORDER BY q.sid`).all(accountId,accountId);
    const queue=rows.values();let failure;
    const drain=async()=>{
      for (const cutoff of queue) {
        try {await this.revokeVersion(cutoff);}
        catch(error) {failure??=error;}
      }
    };
    await Promise.all(Array.from({length:Math.min(3,rows.length)},drain));
    if (failure) throw failure;
  }
  revokeVersion(row) {
    const key=row.sid+'/'+row.revision,prior=this.revocationTasks.get(key);
    if (prior) return prior;
    const work=(async()=>{
      try {
        const ack=await this.ledger.revokeManaged({id:row.sid,revision:row.revision},this.shutdown.signal);
        if (!Number.isSafeInteger(ack?.revokedThrough) || ack.revokedThrough<row.revision) throw new Error('未取得原版本撤权回执');
        this.db.prepare('DELETE FROM managed_ledger_revocations WHERE sid=? AND revision=?').run(row.sid,row.revision);
      } catch (error) {
        this.db.prepare('UPDATE managed_ledger_revocations SET issue=?,next_at=? WHERE sid=? AND revision=?')
          .run(message(error),this.clock()+10000,row.sid,row.revision);
        throw new Error('本机已停止该版本的新动作，场次账本撤权仍待核实。'+message(error));
      }
    })().finally(()=>this.revocationTasks.delete(key));
    this.revocationTasks.set(key,work);
    return work;
  }
  trackSwitchCommit(op, deadline, validForMs=deadline-Date.now()) {
    const action=this.switchRequests.get(op);
    // The company writer lock orders this last local decision with all revocations,
    // including a different process changing the member during the Python commit.
    transaction(this.db,()=>{
      const permission=this.executionPermission(op);
      // The adapter fixes this wall-clock deadline *before* the ledger commit.
      // Its original monotonic duration still fences the entire outstanding
      // delivery across a wall-clock adjustment or a service restart.
      const policyNow=this.clock(),wallNow=this.clock===Date.now?policyNow:Date.now(),remaining=deadline-wallNow;
      const pastLimit=(op.source==='auto' && permission.policyGeneration!=null || op.source==='close' && this.need(op.sid).planAiMember) && permission.expiresAt!=null &&
        (!Number.isSafeInteger(deadline) || remaining<=0 || remaining>permission.expiresAt-policyNow);
      if (action && (!permission.allowed || pastLimit)) action.denied=permission.allowed?'提交截止已超出最新有效证据窗口':permission.reason;
      if (!action || action.permission.signal.aborted || action.delivery || !permission.allowed ||
          pastLimit ||
          !Number.isSafeInteger(validForMs) || validForMs<=0 || validForMs>maxClickWindowMs) throw new Error('这次浏览器提交许可已经失效。');
      const now=steadyUs();
      this.db.prepare('DELETE FROM browser_submissions WHERE expires_us<=?').run(now);
      this.db.prepare('INSERT INTO browser_submissions(operation_id,expires_us) VALUES(?,?)')
        .run(op.id,now+validForMs*1000+1);
      appendOperationEvent(this.db,op.id,this.clock(),'dispatched','dispatched');
    });
    action.dispatched=true;
    return this.awaitSwitchDelivery(op,action,validForMs);
  }
  awaitSwitchDelivery(op,action,windowMs) {
    const {promise,resolve}=Promise.withResolvers();
    action.delivery=promise;
    const release=()=>{
      clearTimeout(timer);
      action.delivery=null;
      if (action.finished) this.switchRequests.delete(op);
      resolve();
    };
    const timer=setTimeout(release,windowMs);
    let acknowledged=false;
    return clicked=>{
      if (acknowledged) return;
      acknowledged=true;
      release();
      if (this.db.isOpen) transaction(this.db,()=>{
        if (typeof clicked==='boolean') appendOperationEvent(this.db,op.id,this.clock(),'browser',clicked?'clicked':'not_clicked');
        this.db.prepare('DELETE FROM browser_submissions WHERE operation_id=?').run(op.id);
      });
    };
  }
  invalidateModel() {
    this.db.prepare(`UPDATE shows SET config=${keepManualRevision},revision=revision+1 WHERE status='running' AND mode!='observe'`).run();
    for (const row of this.db.prepare("SELECT * FROM shows WHERE status='running' AND mode!='observe'").all()) {
      const active=show(row);
      if (usesDualCapture(active)) this.fusion.grant(active);
    }
    this.abortAnalysis();
    this.invalidateSwitches();
  }
  abortAnalysis({sessionId,keepCollection=false}={}) {
    for (const lane of keepCollection?['analysis']:['analysis','fusion']) {
      for (const [sid,work] of this.accountWork[lane]) {
        if (!sessionId || sessionId===sid) work.controller.abort();
      }
    }
    if (!keepCollection && sessionId && this.readSession===sessionId) this.readRequest?.abort();
  }
  captureAllowed(s,check=this.accountCaptureAllowed) {
    if (!s?.planAiMember) return true;
    return s.status==='running' && !s.aiOff && this.clock()<this.analysisDeadline(s) &&
      check?.(s.planId,s.accountId,this.clock())===true;
  }
  readAllowed(s) {
    return this.captureAllowed(s,this.accountReadAllowed);
  }
  workerRow(lane,busy=[]) {
    const exclude=json(busy);
    const last=this.nextWorker.get(lane)??'';
    const row=this.activeWorker.get(last,exclude) || (last && this.activeWorker.get('',exclude));
    if (row) this.nextWorker.set(lane,row.id);
    return row;
  }
  accountStep(lane,signal,run,blockErrors) {
    const workers=this.accountWork[lane];
    if (signal.aborted || workers.size>=2) return Promise.resolve();
    const row=this.workerRow(lane,[...workers.keys()]);
    if (!row) return Promise.resolve();
    const s=show(row),controller=new AbortController();
    const work={controller,s};
    workers.set(s.id,work);
    work.promise=run(s,controller).catch(error=>{
      if (signal.aborted || controller.signal.aborted) return;
      if (blockErrors) this.block(s,error);
      else throw error;
    }).finally(()=>workers.delete(s.id));
    return work.promise;
  }
  setModel(model,reasoningEffort='') {
    requireThat(validText(model,1,180),'请选择可用的模型');
    requireThat(typeof reasoningEffort==='string' && /^[a-z0-9_-]{0,64}$/u.test(reasoningEffort),'推理强度格式无效');
    transaction(this.db,()=>{
      const saved=this.db.prepare('UPDATE settings SET model=?,reasoning_effort=? WHERE id=1 AND (model<>? OR reasoning_effort<>?)')
        .run(model,reasoningEffort,model,reasoningEffort).changes;
      if (saved) this.invalidateModel();
    });
  }
  analysisDeadline(s) {
    if (!s.planId) return Infinity;
    const plan=getPlan(this.db,s.planId);
    return plan && this.clock()>=planAiStartsAt(plan,s.planAiMember===true) ? Date.parse(plan.endsAt) : -Infinity;
  }
  expirePlanAI(planId) { return this.planAI.release(planId,{expired:true}); }
  pausePlanAI(planId,{reason}={}) { return this.planAI.release(planId,{reason}); }
  expireAnalysis(s) {
    if (s?.status==='running' && s.mode!=='observe' && this.clock()>=this.analysisDeadline(s)) {
      if (s.planAiMember) this.expirePlanAI(s.planId);
      else this.mode({sessionId:s.id,mode:'observe'},{scheduleExpired:true});
      return true;
    }
    return false;
  }
  validateMode(data) {
    requireThat(data.aiOff===undefined || typeof data.aiOff==='boolean','AI 关闭标记无效');
    requireThat(data.aiOff!==true || data.mode==='observe','关闭 AI 时只能选择继续采集');
    requireThat(data.reviewConsent===undefined || typeof data.reviewConsent==='boolean', '收场复盘授权设置无效');
    requireThat(data.reviewConsent!==true || data.mode!=='observe','请在 AI 模式单独勾选收场复盘');
    requireThat(modes.includes(data.mode),'未知场次模式');
    requireThat(data.sampleSource!=='api' || data.mode!=='auto','API 场次支持只读采样与 AI 建议');
    if (data.mode!=='observe') requireThat(data.backgroundConsent===true && this.model(),'请先选择 ChatGPT 模型并授权本场后台分析');
    if (data.mode!=='observe') requireThat(this.clock()<this.analysisDeadline(data),'直播排期已结束，请重新登记场次');
    requireThat(data.shareHistory===undefined || typeof data.shareHistory==='boolean','历史复盘分享设置无效');
    if (data.mode==='auto' && !(data.planAiMember && !automaticProjects(data).length && !data.allowEnable && !data.allowPause)) requireThat(automaticProjects(data).length && (data.allowEnable || data.allowPause),'自动执行需要指定项目及允许的开关方向');
  }
  start(data,{planAiMember=false,snapshot}={}) {
    if (!planAiMember && data.mode==='auto') this.planAI.assertIndependentAuto(data.planId);
    if (!planAiMember) requireThat(!this.activeRow(),'请先结束当前场次');
    requireThat(ledgerLabel(data.anchor,80) && ledgerLabel(data.goal,180),'请填写单行主播名称及经营目标（最多 180 个可打印字符）');
    requireThat(permittedBusinessText(data.goal),'经营目标不能使用未获准的账务口径');
    requireThat(typeof data.accountId==='string' && digits.test(data.accountId),'请填写完整数字户号');
    requireThat(typeof data.timeZone==='string' && data.timeZone.length<=80,'请填写有效时区');
    const timeZone=new Intl.DateTimeFormat('en',{timeZone:data.timeZone}).resolvedOptions().timeZone;
    requireThat(!/^[+-]/u.test(timeZone),'场次账本需要命名时区，例如 Asia/Taipei');
    const sampleSource=data.sampleSource===undefined?'browser':data.sampleSource;
    requireThat(['browser','api'].includes(sampleSource),'请选择有效采样来源');
    const api=sampleSource==='api', dualSource=data.dualSource===true;
    requireThat(data.dualSource===undefined || typeof data.dualSource==='boolean','双源采集标记无效');
    requireThat(!dualSource || (!api && data.intervalSec===10),'双源场次需要浏览器采样，每轮完成后间隔 10 秒');
    if (dualSource) requireThat(this.fusion.company && (this.reportClient?.accountAccess || this.reportClient?.listReportAccounts) &&
      typeof this.reportClient?.readReportRange==='function' && typeof this.reportClient?.readReportDetails==='function',
      '当前公司尚未配置可核实户号授权的双源报表服务');
    const reportEdition=data.reportEdition===undefined?'both':data.reportEdition;
    if (api) {
      requireThat(['both','standard','marketing'].includes(reportEdition),'请选择有效报表版本');
      requireThat(typeof this.reportClient?.readReportRange==='function' && typeof this.reportClient?.readReportDetails==='function','当前公司尚未配置 API 报表服务');
    }
    const minInterval=api?60:1;
    requireThat(Number.isInteger(data.intervalSec) && data.intervalSec>=minInterval && data.intervalSec<=86400,`采集间隔为 ${minInterval} 至 86400 秒`);
    requireThat(typeof data.allowEnable==='boolean' && typeof data.allowPause==='boolean','请明确允许的启停方向');
    const ids=projectList(data.projectIds);
    requireThat(!api || (!ids.length && !data.allowEnable && !data.allowPause),'API 场次只读，请清空广告操作授权清单和启停权限');
    requireThat(data.firstOrderCostFen==null || (Number.isSafeInteger(data.firstOrderCostFen) && data.firstOrderCostFen>0),'首单成本须为正数（分）');
    this.validateMode({...data,planAiMember,projectIds:ids,automaticProjectIds:undefined});
    const id='desk-'+randomUUID(), at=this.clock();
    let planId;
    if (data.planId !== undefined) {
      const plan=getPlan(this.db,data.planId);
      requireThat(plan,'关联的直播场次不存在');
      requireThat(plan.anchor===data.anchor.trim() && plan.accountIds.includes(data.accountId),'主播或投放户与直播场次不符');
      requireThat(planAiStartsAt(plan,planAiMember)<=at && at<Date.parse(plan.endsAt),'请在该场直播的排期内开始监控');
      if (!planAiMember && !api && (ids.length || data.allowEnable || data.allowPause)) {
        const inventory=listUnitCounts(this.db,plan.id).filter(row=>row.accountId===data.accountId);
        requireThat(!inventory.length || inventory.some(row=>row.edition==='zhiqing'),'标准版单元仅支持只读取数，操作需要智擎项目授权');
      }
      planId=plan.id;
    }
    if (data.stopAtPlanEnd!==undefined) {
      requireThat(typeof data.stopAtPlanEnd==='boolean' && (!data.stopAtPlanEnd ||
        (planId && (planAiMember || (api || data.mode==='observe') && !ids.length && !data.allowEnable && !data.allowPause))),
        '限时采样仅支持关联直播排期、没有操作权限的观察场次');
    }
    const cfg={anchor:data.anchor.trim(),accountId:data.accountId,goal:data.goal.trim(),timeZone,sampleSource,...(api?{reportEdition}:{browserEdition:'both'}),
      ...(dualSource && {dualSource:true}),...(planAiMember && {planAiMember:true,...snapshot}),...(data.mode==='auto' && {managedFrom:at}),
      ...(data.stopAtPlanEnd && {stopAtPlanEnd:true}),...(data.aiOff===true && {aiOff:true,aiOffRevision:1}),
      intervalSec:data.intervalSec,firstOrderCostFen:data.firstOrderCostFen??null,projectIds:ids,
      allowEnable:data.allowEnable,allowPause:data.allowPause,shareHistory:data.mode!=='observe' && data.shareHistory===true,...(planId && {planId})};
    const insert=()=>{
      if (!planAiMember && data.mode==='auto') {
        this.planAI.assertIndependentAuto(planId);
        this.planAI.checkWriters(null,[{accountId:data.accountId,projectIds:ids}]);
      }
      this.db.prepare('INSERT INTO shows (id,config,created,status,mode,next_at) VALUES(?,?,?,\'running\',?,?)')
        .run(id,json(cfg),at,data.mode,at);
      if (usesDualCapture({...cfg,mode:data.mode})) this.fusion.grant(this.need(id));
      if (data.reviewConsent===true) this.reviews.authorize(id,this.model(),this.reasoningEffort());
    };
    if (planAiMember) insert(); // The plan owns the enclosing all-account transaction.
    else transaction(this.db,insert);
    return {sessionId:id};
  }
  managedCandidates(s,detailed) {
    const now=this.clock();
    if (s?.status!=='running' || s.sampleSource==='api' || s.blocked || now>=this.analysisDeadline(s)) return [];
    const row=this.db.prepare(`SELECT id,at,rev,packet IS NOT NULL AS staged FROM samples
      WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1`).get(s.id);
    if (!row || row.rev!==s.revision || row.staged || row.at<s.createdAt || row.at>now || now-row.at>evidenceLifetimeMs) return [];
    const point=detailed?.id===row.id?detailed:JSON.parse(this.db.prepare('SELECT data FROM samples WHERE id=?').get(row.id).data);
    const group=point.browserEditions?.standard;
    if (point.accountId!==s.accountId || point.company!==(this.fusion.company??null) ||
        point.metricsEdition!=='standard' || !['baseline','ok','unchanged'].includes(group?.ledgerStatus??point.collectionStatus) ||
        (group && group.status!=='ok')) return [];
    const evidence=group??point, at=evidence.capturedAt??row.at;
    if (evidence.statDate!==reportDate.format(now) || at<s.createdAt || at>row.at || now-at>evidenceLifetimeMs ||
        (evidence.platformAt!=null && (evidence.platformAt>at || now-evidence.platformAt>evidenceLifetimeMs))) return [];
    const projects=group?.projects??point.projects;
    if (!Array.isArray(projects) || projects.length!==evidence.projectCount || new Set(projects.map(item=>item.id)).size!==projects.length) return [];
    return projects.filter(item=>typeof item.id==='string' && digits.test(item.id) && typeof item.enabled==='boolean')
      .map(({id,name})=>({id,name:typeof name==='string' && name.trim()?name.slice(0,180):id}));
  }
  mode(data,{scheduleExpired=false,receivedRevision}={}) {
    const explicitOff=data.aiOff===true;
    const changed=transaction(this.db,()=>{
      const s=this.need(data.sessionId);
      if (s.planAiMember) throw conflict('请在直播投流台调整本场全部投放户的权限');
      if (data.mode==='auto') this.planAI.assertIndependentAuto(s.planId);
      requireThat(s.status==='running','只能修改运行中的场次');
      const hasScope=['projectIds','allowEnable','allowPause'].some(key=>Object.hasOwn(data,key));
      if (explicitOff || hasScope || data.expectedRevision!==undefined) {
        requireThat(Number.isSafeInteger(data.expectedRevision) && data.expectedRevision>0,'请刷新场次后确认当前版本');
      }
      if (hasScope) {
        requireThat(data.mode==='auto' && s.sampleSource!=='api','只有浏览器场次可以授权自动执行');
        requireThat(typeof data.allowEnable==='boolean' && typeof data.allowPause==='boolean','请明确允许的启停方向');
      }
      const selected=hasScope?projectList(data.projectIds):automaticProjects(s);
      const allowEnable=hasScope?data.allowEnable:s.allowEnable, allowPause=hasScope?data.allowPause:s.allowPause;
      const scopeChanged=!sameProjects(selected,automaticProjects(s)) || s.allowEnable!==allowEnable || s.allowPause!==allowPause;
      const aiOff=data.mode==='observe' && (s.aiOff===true || explicitOff);
      const shareHistory=data.mode!=='observe' && data.shareHistory===true;
      const reviewArmed=this.reviews.state(s.id)?.status==='armed';
      const reviewChanged=!scheduleExpired && reviewArmed!==(data.reviewConsent===true);
      const shouldUpdate=s.mode!==data.mode || aiOff!==(s.aiOff===true) || shareHistory!==(s.shareHistory===true) || scopeChanged || reviewChanged;
      const expected=data.expectedRevision??receivedRevision??s.revision;
      this.validateMode({...s,mode:data.mode,aiOff:data.aiOff,backgroundConsent:data.backgroundConsent,shareHistory:data.shareHistory,
        reviewConsent:data.reviewConsent,automaticProjectIds:selected,allowEnable,allowPause});
      if (receivedRevision!==undefined && receivedRevision!==s.revision && expected===s.revision) {
        throw conflict('场次设置已更新，请刷新后重新确认');
      }
      if (expected!==s.revision) {
        if (!shouldUpdate && expected===s.revision-1) return false;
        throw conflict('场次设置已更新，请刷新后重新确认');
      }
      if (hasScope && scopeChanged) {
        if (automaticProjects(s).length && (s.allowEnable || s.allowPause)) {
          throw conflict('本场已有完整的自动授权，请沿用已确认的项目和方向');
        }
        const current=new Set(this.managedCandidates(s).map(item=>item.id));
        if (selected.some(id=>!current.has(id))) throw conflict('可托管的本户智擎项目已变化，请等待最新浏览器采样后重新选择');
      }
      if (data.mode==='auto' && !s.planAiMember) {
        this.planAI.checkWriters(null,[{accountId:s.accountId,projectIds:selected}],s.id);
      }
      const projectIds=projectList([...new Set([...s.projectIds,...selected])]);
      if (!scheduleExpired) {
        if (data.reviewConsent===true) this.reviews.authorize(s.id,this.model(),this.reasoningEffort());
        else this.reviews.cancel(s.id);
      }
      if (!shouldUpdate) return false;
      const config={shareHistory,projectIds,allowEnable,allowPause,...(s.mode!=='auto' && data.mode==='auto' && {managedFrom:this.clock()}),...(s.aiOff!==undefined || explicitOff?{aiOff}:{}),
        ...(explicitOff && !s.aiOff && {aiOffRevision:s.revision+1}),
        ...(explicitOff && usesDualCapture(s) && !s.dualSource && {continueDualCapture:true}),
        ...(scopeChanged && {automaticProjectIds:sameProjects(selected,projectIds)?null:selected})};
      this.db.prepare(`UPDATE shows SET mode=?,config=json_patch(${keepManualRevision},?),revision=revision+1 WHERE id=?`)
        .run(data.mode,json(config),s.id);
      const next=this.need(s.id);
      if (usesDualCapture(next)) this.fusion.grant(next,{keepCollection:explicitOff});
      if (explicitOff) {
        this.db.prepare("UPDATE samples SET analysis='skipped',note='本场已关闭 AI' WHERE sid=? AND analysis IN ('pending','running')").run(s.id);
        const queued=this.db.prepare("SELECT * FROM operations WHERE sid=? AND source='auto' AND status='queued'").all(s.id);
        for (const op of queued) {
          this.db.prepare("UPDATE operations SET status='skipped',note='本场已关闭 AI' WHERE id=?").run(op.id);
          appendOperationEvent(this.db,op.id,this.clock(),'result','skipped','本场已关闭 AI');
        }
      }
      return true;
    });
    if (changed) {
      this.abortAnalysis({sessionId:data.sessionId,keepCollection:explicitOff});
      this.invalidateSwitches();
    }
  }
  pauseAnalysis() {
    for (const {planId} of this.db.prepare(`SELECT json_extract(config,'$.planId') AS planId FROM shows
      WHERE status='running' AND json_extract(config,'$.planAiMember')=1
      UNION SELECT plan_id FROM plan_shutdowns WHERE finished_at IS NULL`).all()) this.pausePlanAI(planId);
    this.reviews.cancelAll();
    this.db.prepare(`UPDATE shows SET mode='observe',config=json_set(${keepManualRevision},'$.shareHistory',json('false')),revision=revision+1 WHERE status='running' AND mode!='observe'`).run();
    this.abortAnalysis();
    this.invalidateSwitches();
  }
  changeReportEdition({sessionId,reportEdition,backgroundConsent}) {
    const s=this.need(sessionId);
    requireThat(s.sampleSource==='api' && s.status==='running' && ['observe','suggest'].includes(s.mode),
      '只能修改运行中 API 采样场次的报表版本');
    requireThat(['both','standard','marketing'].includes(reportEdition),'请选择有效报表版本');
    if (s.reportEdition===reportEdition) return;
    requireThat(s.mode!=='suggest' || s.reportEdition==='both' || backgroundConsent===true,
      '请同意将新增版本的数据用于本场后台 AI 分析');
    transaction(this.db,()=>{
      this.db.prepare("UPDATE shows SET config=json_set(config,'$.reportEdition',?),revision=revision+1 WHERE id=?")
        .run(reportEdition,s.id);
      this.db.prepare("UPDATE samples SET analysis='skipped',note='本场报表版本已经变更' WHERE sid=? AND analysis='pending'").run(s.id);
    });
    if (this.readSession===s.id) this.readRequest?.abort();
    this.abortAnalysis({sessionId:s.id});
  }
  stop({sessionId,closeProjects}) {
    const s=this.need(sessionId);
    if (s.shutdownId) throw conflict('请在原关停批次内明确撤销或转交本户');
    if (closeProjects && s.planAiMember) throw conflict('请在直播投流台确认整场关停清单');
    requireThat(typeof closeProjects==='boolean','请明确选择结束监控或下播关停');
    requireThat(!closeProjects || s.sampleSource!=='api','API 场次只读，仅支持结束采样');
    if (closeProjects && ['closed','closing'].includes(s.status) || !closeProjects && ['stopped','ending'].includes(s.status)) return;
    requireThat(['running','closing'].includes(s.status),'该场已经结束');
    requireThat(!closeProjects || s.projectIds.length,'本场未指定可关停的项目');
    this.db.prepare("UPDATE shows SET status=?,mode='observe',revision=revision+1,config=json_remove(config,'$.manualRevision'),blocked=NULL,handback=0 WHERE id=?")
      .run(closeProjects?'closing':'ending',s.id);
    this.abortAnalysis({sessionId:s.id});
    this.invalidateSwitches();
  }
  sampleNow(id) {
    const s=this.need(id);
    requireThat(s.status==='running' && !s.blocked,'请先恢复场次或处理接管提示');
    const at=this.clock();
    if (s.dualSource===true) requireThat(this.readSession!==s.id && at>=s.nextAt,'请在本轮浏览器采集完成 10 秒后刷新');
    if (s.sampleSource==='api') {
      // A reserved next_at survives process restarts, including a failed or unfinished read.
      requireThat(this.readSession!==s.id && at>=s.nextAt-s.intervalSec*1000+60_000,'API 每 60 秒最多读取一次，请等待下轮采样');
    }
    this.db.prepare('UPDATE shows SET next_at=? WHERE id=?').run(at,s.id);
  }
  resume({sessionId,spaceId}) {
    const s=this.need(sessionId);
    if (s.shutdownId || s.planAiMember && s.status==='closing') throw conflict('请按整场关停批次核对原指令');
    requireThat(s.blocked && ['running','closing','ending'].includes(s.status),'当前场次无需恢复');
    requireThat(spaceId==null || (Number.isSafeInteger(spaceId) && spaceId>0),'请输入已交回的正确空间编号');
    const space=spaceId??s.spaceId;
    this.db.prepare('UPDATE shows SET blocked=NULL,next_at=?,space_id=?,handback=?,unlisted=\'[]\' WHERE id=?')
      .run(this.clock(),space,space!=null?1:0,s.id);
    if (s.status==='closing') {
      this.db.prepare("UPDATE operations SET recovery=1 WHERE sid=? AND status='uncertain'").run(s.id);
      this.queueClosing(s,true);
    }
  }
  confirmOther({sessionId,otherProjectIds}) {
    const ids=projectList(otherProjectIds,5000,/^\d{1,180}$/u);
    transaction(this.db,()=>{
      const s=this.need(sessionId), pending=new Set(s.unlistedProjectIds);
      if (s.shutdownId || s.planAiMember) throw conflict('请在整场关停批次内核对场外项目');
      const previous=JSON.parse(this.row(s.id).stop_scope);
      const known=new Set([...s.projectIds,...previous]);
      requireThat(s.status==='closing' && s.blocked && ids.length && ids.length===s.unlistedProjectIds.length &&
        ids.every(id=>pending.has(id) && !known.has(id)),'请核对本次全量回读列出的全部场外项目');
      this.db.prepare("UPDATE shows SET blocked=NULL,unlisted='[]',stop_scope=? WHERE id=?")
        .run(json(previous.concat(ids)),s.id);
    });
  }
  enqueue(s,request) {
    if (!this.db.isTransaction) return transaction(this.db,()=>this.enqueue(this.need(s.id),request));
    const {id,pid,desired,expected,source,roundId=null,reason}=request;
    requireThat(s.sampleSource!=='api','API 场次只读，不能操作广告');
    const old=this.db.prepare('SELECT * FROM operations WHERE id=?').get(id);
    if (old) {
      requireThat(old.sid===s.id && old.pid===pid && !!old.desired===desired && old.expected===(expected==null?null:+expected) && old.source===source,
        '同一请求键已绑定其他操作');
      return operation(old);
    }
    if (this.managedActions?.accountConflict(s.accountId)) throw conflict('本户仍有待核实的新动作，请按原指令核实');
    if (this.shutdownPlans?.accountActive(s.accountId) && !(source==='close' && s.shutdownId)) throw conflict('本户正在核对整场关停');
    requireThat(!this.db.prepare("SELECT 1 FROM operations WHERE sid=? AND pid=? AND status IN ('queued','running','uncertain')").get(s.id,pid),'该项目有待处理或待核实操作');
    this.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note,policy_generation) VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)")
      .run(id,s.id,this.clock(),source==='manual'?(s.manualRevision??s.revision):s.revision,pid,expected==null?null:+expected,+desired,source,roundId,reason,s.policyV1?(s.policyGeneration??null):null);
    return {id,status:'queued'};
  }
  manual({sessionId,projectId,enabled,expected,key,edition,browserEdition}) {
    const s=this.need(sessionId);
    requireThat(s.sampleSource!=='api','API 场次只读，不能操作广告');
    requireThat((edition===undefined || ['standard','zhiqing'].includes(edition)) &&
      (browserEdition===undefined || browserEdition==='zhiqing'),'只有智擎项目可执行开关操作');
    requireThat(typeof key==='string' && /^[a-zA-Z0-9_-]{8,120}$/.test(key) && typeof enabled==='boolean' && typeof expected==='boolean','指令缺少有效请求键或开关状态');
    const id='manual-'+key;
    requireThat(s.projectIds.includes(projectId),'项目不在本场管理清单');
    requireThat(s.status==='running' && !s.blocked || this.db.prepare('SELECT 1 FROM operations WHERE id=?').get(id),'场次暂停或已经结束');
    return this.enqueue(s,{id,pid:projectId,desired:enabled,expected,source:'manual',reason:'看板单笔开关指令'});
  }
  reconcile({sessionId,key}) {
    const s=this.need(sessionId);
    // 2 is an explicit retry of just this read-only receipt on a blocked,
    // finished show. The show itself stays stopped and cannot acquire a permit.
    const recovery=s.blocked && ['stopped','closed'].includes(s.status)?2:1;
    const update=this.db.prepare("UPDATE operations SET recovery=? WHERE sid=? AND id=? AND status='uncertain'").run(recovery,sessionId,key);
    requireThat(update.changes,'该指令无需待核回读');
  }
  queueClosing(s,retry=false) {
    const batch=s.planAiMember?this.shutdownPlans?.closeGrant(s):null;
    if (s.planAiMember && (!batch || this.shutdownPlans.readOnly(s))) return;
    for (const pid of batch?.projectIds??s.projectIds) {
      if (batch && !this.executionPermission({sid:s.id,rev:s.revision,pid,desired:0,source:'close'}).allowed) continue;
      const latest=this.db.prepare("SELECT * FROM operations WHERE sid=? AND pid=? ORDER BY rowid DESC LIMIT 1").get(s.id,pid);
      if (latest && (['queued','running','uncertain'].includes(latest.status) || (!retry && latest.source==='close'))) continue;
      this.enqueue(s,{id:batch?closeKey(batch,s,pid):'close-'+randomUUID(),pid,desired:false,expected:null,source:'close',reason:'下播并关闭本场指定项目'});
    }
  }
  sessions() {
    return this.db.prepare('SELECT * FROM shows ORDER BY created DESC,rowid LIMIT 80').all().map(show);
  }
  state(id) {
    const sessions=this.sessions();
    const s=id ? this.need(id) : sessions[0];
    if (!s) return {sessions,session:null,rounds:[],decisions:[],actions:[],managedCandidates:[]};
    const rows=this.db.prepare('SELECT id,at,rev,summary,analysis,note,model,reasoning_effort FROM samples WHERE sid=? AND packet IS NULL ORDER BY at DESC,rowid DESC LIMIT 120').all(s.id);
    const rounds=rows.map(r=>sample(r));
    const firstGood=rounds.findIndex(r=>!r.error || r.browserCollectionStatus==='partial');
    if (firstGood>=0) rounds[firstGood]=this.detail(s.id,rounds[firstGood].id);
    const gap=usesManagedFusion(s) && this.db.prepare('SELECT at,reason FROM managed_fusion_gaps WHERE sid=? AND minute=?')
      .get(s.id,Math.floor(this.clock()/60_000));
    const browserStatus=rows[0]?.rev===s.revision || s.status==='running' && s.aiOff===true ? rounds[0]:null;
    return {sessions,session:s,rounds,managedCandidates:this.managedCandidates(s,firstGood===0?rounds[0]:undefined),...(s.dualSource===true && {dualSourceStatus:this.fusion.status(s,browserStatus,this.browserReading)}),...(gap && {fusionWait:gap}),aiReview:this.reviews.state(s.id),knowledge:this.reviews.knowledge(s),
      decisions:this.db.prepare('SELECT id AS roundId,at,model,reasoning_effort,result FROM samples WHERE sid=? AND result IS NOT NULL ORDER BY at DESC,rowid DESC LIMIT 120')
        .all(s.id).map(({result,reasoning_effort,...row})=>({...row,
          ...(reasoning_effort && {reasoningEffort:reasoning_effort}),...JSON.parse(result)})),
      actions:this.db.prepare('SELECT * FROM operations WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 200').all(s.id).map(operation)};
  }
  detail(sid,id) {
    const row=this.db.prepare('SELECT * FROM samples WHERE sid=? AND id=? AND packet IS NULL').get(sid,id);
    requireThat(row,'采样记录不存在'); return sample(row,true);
  }
  latestPair(sid) {
    return this.db.prepare('SELECT * FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 2').all(sid).map(r=>sample(r,true));
  }
  block(s,error) {
    const space=Number.isSafeInteger(error?.spaceId)?error.spaceId:null;
    const updated=this.db.prepare(`UPDATE shows SET blocked=?,space_id=coalesce(?,space_id),
      config=json_remove(config,'$.manualRevision'),
      revision=revision+CASE WHEN status='running' THEN 1 ELSE 0 END WHERE id=? AND revision=?`)
      .run(message(error),space,s.id,s.revision);
    if (updated.changes && s.status==='running') this.abortAnalysis({sessionId:s.id});
    if (updated.changes) this.invalidateSwitches();
  }
  sampleAnalysis(s,revision,point,at) {
    if (s.status!=='running' || s.revision!==revision || s.blocked || !this.readAllowed(s)) {
      return {analysis:'off',note:'该轮后台分析授权已变化'};
    }
    if (s.mode!=='suggest' && (s.mode!=='auto' || s.sampleSource==='api')) {
      return {analysis:'off',note:'本场仅采集，未启用后台分析'};
    }
    const now=this.clock();
    if (now>=this.analysisDeadline(s)) return {analysis:'skipped',note:'该轮后台分析授权已到期'};
    if (s.sampleSource==='api' && point.statDate!==reportDate.format(now)) return {analysis:'skipped',note:'报表日期已结束'};
    const note=analysisEvidenceIssue(point,at,now);
    if (usesManagedFusion(s) && note) this.fusion.gap(s,note);
    if (!note && usesManagedFusion(s) && this.fusion.sentForMinute(s,now)) return {analysis:'off',note:displayOnly};
    return {analysis:note?'skipped':'pending',note:note??(usesManagedFusion(s)?'等待本分钟两源数据':null)};
  }
  async flushPacket(row,s,signal) {
    const result=await this.ledger.record(s,JSON.parse(row.packet),signal);
    const full=JSON.parse(row.data);
    const ledgerStatus=result.accounts?.[0]?.status??null;
    full.collectionNotes=(result.issues??[]).map(text=>String(text).slice(0,400)).slice(0,10);
    full.collectionStatus=ledgerStatus;
    if (full.browserEditions) {
      const zh=full.browserEditions.standard;
      if (ledgerStatus==='error' && zh.status!=='error') {
        full.browserEditions.standard=browserFailure(new Error(full.collectionNotes.join('；') || '智擎项目数据校验失败'));
        for (const field of ['projectCount','spendFen','paid','impressions','clicks','platformTime','platformAt']) full[field]=null;
        full.projects=[];
      }
      full.browserEditions.standard.ledgerStatus=ledgerStatus;
      if (full.source!=='oceanengine-browser' && full.browserEditions.standard.error) full.error=full.browserEditions.standard.error;
      setBrowserCoverage(full);
    } else if (ledgerStatus==='error' && !full.error) {
      full.error=full.collectionNotes.join('；') || '平台数据校验失败';
    }
    full.recentReady=result.recentDecisionReady===true;
    full.recentSpendFen=result.recent?.spendYuan==null ? null : Math.round(result.recent.spendYuan*100);
    full.recentPaid=result.recent?.orders??null;
    full.deltaPaid=result.totals?.orders??null;
    full.deltaSpendFen=result.totals?.spendYuan==null ? null : Math.round(result.totals.spendYuan*100);
    if (full.browserEvidenceDigest) {
      const prior=this.db.prepare(`SELECT id,rev,summary FROM samples WHERE sid=? AND id<>? AND packet IS NULL
        ORDER BY at DESC,rowid DESC LIMIT 1`).get(s.id,row.id);
      const last=prior?.rev===row.rev?JSON.parse(prior.summary):null;
      full.browserEvidenceSince=last?.browserEvidenceDigest===full.browserEvidenceDigest ? last.browserEvidenceSince : row.id;
      full.evidenceRoundId=Object.hasOwn(result,'dashboardEvidenceRoundId')?result.dashboardEvidenceRoundId:
        full.recentReady?row.id:null;
    }
    const active=this.need(s.id);
    full.visibleAt=this.clock();
    const {analysis,note}=this.sampleAnalysis(active,row.rev,full,row.at);
    this.db.prepare('UPDATE samples SET packet=NULL,data=?,summary=?,analysis=?,note=? WHERE id=?')
      .run(json(full),json(summaryOnly(full)),analysis,note,row.id);
    if (usesDualCapture(active)) {
      this.db.prepare("UPDATE shows SET next_at=? WHERE id=? AND revision=? AND status='running'")
        .run(this.clock()+10_000,s.id,active.aiOff===true?active.revision:row.rev);
      this.invalidateSwitches();
    }
  }
  async readBrowserEditions(s,signal,handback) {
    const browserEditions={};
    let raw,captureError;
    const managed=observedProjects(s).length>0;
    const versions=[['standard','zhiqing'],['marketing','legacy']];
    // Observe the read-only unit list first in a managed show. Time spent on it
    // must not age the Zhiqing evidence used for the subsequent control check.
    for (const [key,edition] of managed?versions.reverse():versions) {
      signal.throwIfAborted();
      if (!this.readAllowed(this.need(s.id))) throw new Error('本户采集范围或读取时效已变化');
      try {
        const request=edition==='legacy'?{accountId:s.accountId,timeZone:s.timeZone}:
          {...s,projectIds:observedProjects(s),spaceId:s.spaceId??undefined,resumeControl:handback};
        const read=await this.platform.capture({...request,browserEdition:edition,signal});
        signal.throwIfAborted();
        const at=this.clock(), report={...read,capturedAt:new Date(at).toISOString()};
        const point=summarize(report,s,at,edition);
        browserEditions[key]={status:point.projectCount?'ok':'empty',...point,capturedAt:at};
        if (edition==='zhiqing') raw=report;
      } catch (error) {
        signal.throwIfAborted();
        // Losing company authorization invalidates both editions, even if one already returned.
        if (error.fatalAuth || [401,403].includes(error.status)) throw error;
        browserEditions[key]=browserFailure(error);
        if (edition==='zhiqing') captureError=error;
      }
    }
    // Existing schedule and ledger readers use the original Zhiqing-only counters.
    // Units and materials stay in their own edition and never enter the project ledger.
    const zh=browserEditions.standard;
    const full={...(managed?{}:{source:'oceanengine-browser'}),reportEdition:'both',metricsEdition:'standard',browserEditions,
      projects:managed?zh.projects:[],projectCount:zh.projectCount,spendFen:zh.spendFen,paid:zh.paid,clicks:zh.clicks,
      impressions:zh.impressions,platformTime:zh.platformTime??null,platformAt:zh.platformAt,
      statDate:zh.statDate??browserEditions.marketing.statDate??null};
    if (managed) {
      // The unqualified project list is exclusively Zhiqing evidence for the
      // established operation ledger and model. Store it exactly once.
      delete zh.projects;
      if (zh.error) full.error=zh.error;
    }
    setBrowserCoverage(full);
    return {full,raw,captureError};
  }
  async capture(s,signal) {
    const row=this.row(s.id),id=randomUUID();
    const atStart=this.clock();
    const api=s.sampleSource==='api',managed=usesManagedFusion(s),dualCapture=usesDualCapture(s),dual=s.browserEdition==='both' || dualCapture;
    const period=dualCapture?10_000:s.intervalSec*1000;
    this.db.prepare('UPDATE shows SET next_at=?,handback=0 WHERE id=?')
      .run(atStart+period,s.id);
    let raw, full, captureError;
    if (s.dualSource===true) this.browserReading={sid:s.id,rev:s.revision,at:atStart};
    if (api || dual) {this.readRequest=new AbortController();this.readSession=s.id;}
    const readSignal=this.readRequest?AbortSignal.any([signal,this.readRequest.signal]):signal;
    try {
      if (api) full=await captureApiSample(this.reportClient,s,atStart,readSignal);
      else if (dual) ({raw,full,captureError}=await this.readBrowserEditions(s,readSignal,!!row.handback));
      else {
        raw=await this.platform.capture({...s,signal,spaceId:s.spaceId??undefined,resumeControl:!!row.handback});
        raw={...raw,capturedAt:new Date(this.clock()).toISOString()};
        full=summarize(raw,s,this.clock());
      }
      readSignal.throwIfAborted();
      if (Number.isSafeInteger(raw?.workspace?.spaceId)) {
        this.db.prepare('UPDATE shows SET space_id=? WHERE id=?').run(raw.workspace.spaceId,s.id);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (this.readRequest?.signal.aborted) return;
      captureError=error;
      full={projects:[],projectCount:api?null:0,error:message(error),spendFen:null,paid:null,impressions:null,clicks:null,
        ...(api && {source:'oceanengine-api',reportEdition:s.reportEdition,statDate:reportDate.format(atStart),sampledAt:atStart,
          platformAt:null,platformTime:null,conversions:null,collectionStatus:'error',empty:true,apiReports:{}})};
      if (dual) {
        full={...full,...(!observedProjects(s).length && {source:'oceanengine-browser'}),reportEdition:'both',metricsEdition:'standard',
          projectCount:null,empty:true,collectionStatus:'error',browserCollectionStatus:'error',
          browserEditions:{standard:browserFailure(error),marketing:browserFailure(error)}};
      }
      if (api) {
        const versions=s.reportEdition==='both'?['standard','marketing']:[s.reportEdition];
        const reason='本轮报表未采用。'+full.error;
        full.editionReports=Object.fromEntries(versions.map(edition=>[edition,{
          status:'error',totals:null,apiReports:{},errors:{daily:reason,ad:reason,material:reason},
        }]));
      }
    } finally {
      if (api || dual) {this.readRequest=null;this.readSession=null;}
      this.browserReading=null;
    }
    const at=this.clock();
    if (!dualCapture && at>=atStart+period) {
      // Skip elapsed ticks instead of launching a burst after a slow read.
      const next=atStart+(Math.floor((at-atStart)/period)+1)*period;
      this.db.prepare('UPDATE shows SET next_at=? WHERE id=? AND next_at=?').run(next,s.id,atStart+period);
    }
    const active=this.need(s.id);
    if (s.planAiMember && (!this.readAllowed(active) || active.revision!==s.revision)) return;
    const offCapture=!api && active.aiOff===true && active.status==='running' && !active.blocked && sameProjects(s.projectIds,active.projectIds);
    if (s.dualSource===true && active.revision!==s.revision && !offCapture) return;
    if (dual && (active.status!=='running' || (s.stopAtPlanEnd && at>=this.analysisDeadline(s)))) return;
    let packet=null,analysis='off',note=null;
    if (api) {
      if (active.status!=='running' || active.reportEdition!==s.reportEdition || (s.stopAtPlanEnd && at>=this.analysisDeadline(s))) return;
      ({analysis,note}=this.sampleAnalysis(active,s.revision,full,at));
    } else {
      Object.assign(full,{accountId:s.accountId,company:this.fusion.company??null,metricsEdition:'standard'});
      if (s.dualSource===true) Object.assign(full,{sampledAt:atStart,completedAt:at});
      if (managed && observedProjects(s).length) {
        full.browserEvidenceDigest=browserEvidenceDigest(full);
      }
      packet=json({roundId:id,reports:captureError?[]:[raw],errors:captureError?[{accountId:s.accountId,error:message(captureError)}]:[],
        ...(managed && observedProjects(s).length>0 && {dashboardRevision:s.revision,browserEvidenceDigest:full.browserEvidenceDigest})});
    }
    const {model,reasoningEffort}=this.readSettings();
    this.db.prepare(`INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis,note,model,reasoning_effort)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,s.id,at,s.revision,json(full),json(summaryOnly(full)),packet,analysis,note,model,reasoningEffort);
    if (api) return;
    await this.flushPacket(this.db.prepare('SELECT * FROM samples WHERE id=?').get(id),s,signal);
    if (captureError && (!dual || observedProjects(s).length || full.browserEditions.marketing.status==='error') && /^EGO_/.test(captureError.code??'')) this.block(s,captureError);
  }
  planEvidence(plan,at) {return buildPlanEvidence(this.db,plan,at);}
  policyFrame(s,now) {
    if (!s.policyV1) return null;
    const plan=getPlan(this.db,s.planId);
    return {plan,evidence:plan?this.planEvidence(plan,now):null};
  }
  projectInputs(s,pid,expected,roundId,frame,now) {
    const p=s.policyV1;
    if (!p || !(p.enableCooldownSec || p.minSamples || p.consecutiveWindows || p.targetCostFen || p.zeroPaidSpendFen || p.targetNetPaymentFen)) return {};
    // A known click invalidates comparisons across it, including other local
    // sessions for this account in the plan. Queue times and no-ops do not.
    const since=now-Math.max((p.enableCooldownSec??0)*1000,(p.review?.lagSec??0)*1000+
      (Math.max(p.minSamples??2,p.consecutiveWindows??1)+2)*evidenceLifetimeMs);
    frame.lastChanges??=new Map(this.db.prepare(`SELECT pid,max(at) AS at FROM (
      SELECT o.pid,ev.at FROM shows m JOIN operations o ON o.sid=m.id JOIN operation_events ev ON ev.operation_id=o.id
        WHERE m.config->>'$.accountId'=? AND ((ev.phase='browser' AND ev.status='clicked')
          OR (ev.phase IN ('result','recheck') AND ev.status='verified'))
        AND ev.at>=?
      UNION ALL
      SELECT a.project_id AS pid,ev.at FROM managed_actions a JOIN managed_action_events ev ON ev.action_id=a.id
        WHERE a.account_id=? AND ev.at>=? AND ev.phase IN ('clicked','result','readback') AND
          (ev.phase='clicked' OR a.clicked=1 OR (a.status='verified' AND a.clicked IS NOT 0))
      ) GROUP BY pid`).all(s.accountId,since,s.accountId,since).map(v=>[v.pid,v.at]));
    if (!frame.points && (p.minSamples || p.consecutiveWindows || p.targetCostFen || p.zeroPaidSpendFen)) {
      const state=this.fusion.grants.get(s.id);
      frame.points=state?.rev===s.revision?readPolicyPoints(this.db,s,roundId,this.fusion.company,
        Math.max(s.policyConfirmedAt,s.managedFrom??s.createdAt,this.fusion.since(state,s.accountId)),now):[];
    }
    return {windows:projectPolicyWindows(frame.points??[],pid,expected),lastChangeAt:frame.lastChanges.get(pid)};
  }
  projectWarnings(s,current,frame,now) {
    const p=s.policyV1;
    if (!p || !(p.targetCostFen || p.zeroPaidSpendFen || p.targetNetPaymentFen)) return [];
    const warnings=[],projects=current.browserEditions?.standard?.projects??current.projects??[];
    const seen=new Set();
    for (const project of projects) {
      if (project.enabled!==true || seen.has(project.id)) continue;
      seen.add(project.id);
      const v=assessProjectLimits(p,this.projectInputs(s,project.id,true,current.id,frame,now),now);
      if (v.code==='ok') continue;
      const refs=new Set(v.windows.flatMap(w=>[w.fromRoundId,w.toRoundId]));
      if (!refs.size) refs.add(current.id);
      warnings.push({projectId:project.id,edition:'standard',code:v.code,reason:v.reason,resumeWhen:v.resumeWhen,
        asOf:v.windows[0]?.to??current.platformAt??current.at,evidenceRefs:[...refs].map(id=>'round:'+id),
        requiresHuman:s.mode!=='auto' || !s.allowPause || !automaticProjects(s).includes(project.id) ||
          (p.lockedProjects??[]).some(r=>r.accountId===s.accountId && r.projectId===project.id),
        revision:s.revision,policyGeneration:s.policyGeneration});
    }
    return warnings;
  }
  policyPermission(s,op,frame,now,sharedDeadline=Infinity) {
    const p=s.policyV1;
    const action={kind:op.desired?'enable':'pause',projectId:op.pid,accountId:s.accountId,
      confirmedAt:s.policyConfirmedAt,startsAt:Date.parse(frame?.plan?.startsAt),
      endsAt:Math.min(Date.parse(frame?.plan?.endsAt),sharedDeadline)};
    if (p && op.desired) {
      action.pending=this.planAI.hasPending(s.planId,op.id);
      Object.assign(action,this.projectInputs(s,op.pid,op.expected,op.round_id,frame,now));
    }
    const e=frame?.evidence,verdict=allowAction(p,e,action,now);
    if (p && e) verdict.evidence={asOf:e.asOf,from:e.from,observedSpendFen:e.observedSpendFen,
      complete:e.complete,fresh:e.fresh,gaps:e.gaps?.slice(0,8)};
    return verdict;
  }
  managedPolicyPermission(s,{projectId,roundId,increase,expectedEnabled,exceptId},now=this.clock()) {
    const member=this.need(s.id),plan=member.planId && getPlan(this.db,member.planId);
    const denied=reason=>({allowed:false,code:'authority',reason,revision:member.revision,expiresAt:null});
    if (this.shutdown.signal.aborted || member.revision!==s.revision || !member.planAiMember || member.status!=='running' ||
        member.blocked || member.mode!=='auto' || member.aiOff || !plan || plan.company!==this.fusion.company ||
        !plan.accountIds.includes(member.accountId) || !member.policyV1 || !this.planAI.policyMatches(member) ||
        this.retired.get(member.id) || this.shutdownPlans?.active(plan.id) || !this.captureAllowed(member) ||
        !observedProjects(member).includes(projectId) || typeof increase!=='boolean')
      return denied('本场动作授权、账户范围、时效或证据已变化');
    const sharedDeadline=planInsightDeadline(this.db,member,roundId,increase,now);
    if (sharedDeadline===null) return denied(planInsightExpired);
    const frame=this.policyFrame(member,now);
    return this.policyPermission(member,{id:exceptId,pid:projectId,desired:increase,expected:expectedEnabled,round_id:roundId},frame,now,sharedDeadline);
  }
  executionPermission(op,knownFrame) {
    const s=this.need(op.sid),now=this.clock();
    const base={allowed:false,code:'authority',asOf:null,expiresAt:null,resumeWhen:null,warnings:[],
      revision:s.revision,policyGeneration:s.policyGeneration??null};
    const deny=(reason,extra)=>({...base,...extra,allowed:false,reason});
    if (this.shutdown.signal.aborted) return deny('服务正在退出');
    const revision=op.source==='manual'?(s.manualRevision??s.revision):s.revision;
    if (this.managedActions?.accountConflict(s.accountId)) return deny('本户已有未决动作，请按原键核实');
    if (s.sampleSource==='api' || s.blocked || revision!==op.rev) return deny('当前场次只读、已暂停或该轮权限版本已失效');
    if (!s.projectIds.includes(op.pid)) return deny('项目不在本户授权清单，需人工处理');
    if (op.source==='close') {
      if (s.status!=='closing' || op.desired) return deny('本场不在仅关流程内');
      if (s.planAiMember) {
        const permission=this.shutdownPlans?.permission(s,op,now);
        if (!permission?.allowed) return deny(permission?.reason??'本户缺少整场关停批次许可');
        const g=permission.closeGrant;
        if (!g || g.closeId!==s.shutdownId || g.revision!==s.revision || g.accountId!==s.accountId ||
            !g.projectIds?.includes(op.pid) || op.id && op.id!==closeKey(g,s,op.pid) ||
            !Number.isSafeInteger(permission.expiresAt) || permission.expiresAt>g.expiresAt || now>=permission.expiresAt)
          return deny('批次、操作键或仅关授权截止时间不一致');
        return {...base,...permission};
      }
      return {...base,allowed:true,reason:'按原收场清单核对'};
    }
    if (s.status!=='running' || this.shutdownPlans?.accountActive(s.accountId)) return deny('场次已结束或正在交接');
    if (op.source==='manual') return {...base,allowed:true,reason:'已核对本次单笔确认'};
    if (op.source==='auto' && this.retired.get(s.id)) return deny('上次托管授权的账本撤权仍待核实');
    if (op.source!=='auto' || s.aiOff===true || s.mode!=='auto' || now>=this.analysisDeadline(s)) return deny('本场未授予有效托管权限，仅保留建议');
    if (!this.planAI.policyMatches(s)) return deny('整场策略与本户权限快照不一致，请在直播投流台重新确认',{code:'policyVersion'});
    if (!automaticProjects(s).includes(op.pid) || !(op.desired?s.allowEnable:s.allowPause))
      return deny(op.desired?'本户未授权开启该项目，需人工处理':'本户未授权暂停该项目，需人工处理');
    const sharedDeadline=s.planAiMember && op.desired?planInsightDeadline(this.db,s,op.round_id,true,now):Infinity;
    if (sharedDeadline===null) return deny(planInsightExpired,{code:'projectEvidence'});
    const policy=this.policyPermission(s,op,knownFrame??this.policyFrame(s,now),now,sharedDeadline);
    if (!policy.allowed) return {...base,...policy};
    if (!this.captureAllowed(s) || !this.fusion.canAct(s,op)) return deny('本户智擎项目双源、连续读数或开关证据待核',
      {...policy,code:'projectEvidence',resumeWhen:'取得本户最新双源及两轮有效项目证据'});
    return {...base,...policy,allowed:true,reason:'本场约束和本户项目授权、双源证据已核实'};
  }
  canExecute(op) {
    const verdict=this.executionPermission(op),request=this.switchRequests.get(op);
    if (request && !verdict.allowed) request.denied=verdict.reason;
    return verdict.allowed;
  }
  autoSubmissionDeadline(s,op,policyDeadline) {
    const round=this.db.prepare("SELECT at,json_extract(summary,'$.platformAt') AS platformAt FROM samples WHERE sid=? AND id=?")
      .get(s.id,op.round_id);
    if (!Number.isSafeInteger(round?.platformAt)) return 0;
    const claim=this.fusion.claims.get(op.round_id);
    if (!claim) return 0;
    const expires=Math.min(this.analysisDeadline(s),Math.min(round.at,round.platformAt)+evidenceLifetimeMs,claim.api_at+60_000,policyDeadline??Infinity);
    return Date.now()+Math.max(0,expires-this.clock());
  }
  settleOperation(op,phase,result,expectedStatus=null) {
    const note=result.note==null?null:String(result.note).slice(0,650);
    const observed=typeof result.observed==='boolean'?Number(result.observed):null;
    transaction(this.db,()=>{
      const changed=this.db.prepare('UPDATE operations SET status=?,note=?,observed=? WHERE id=? AND (? IS NULL OR status=?)')
        .run(result.status,note??op.note,observed,op.id,expectedStatus,expectedStatus);
      if (!changed.changes) return;
      const at=this.clock();
      appendOperationEvent(this.db,op.id,at,phase,result.status,note,observed);
      recordActionReview(this.db,{...op,status:result.status,observed},at);
      if (phase==='recheck' && op.recovery===2 && ['verified','unchanged'].includes(result.status))
        this.db.prepare(`UPDATE shows SET blocked=NULL WHERE id=? AND status IN ('stopped','closed')
          AND NOT EXISTS(SELECT 1 FROM operations WHERE sid=shows.id AND status IN ('uncertain','running'))`).run(op.sid);
    });
  }
  async writerAccountAccess(s,signal) {
    try {
      signal.throwIfAborted();
      if (this.checkAccounts) {
        const checked=await this.checkAccounts([s.accountId],{signal,fresh:true});
        signal.throwIfAborted();return checked!==false;
      }
      if (this.reportClient?.checkSharedAccounts) return await this.reportClient.checkSharedAccounts([s.accountId],{signal})===true && !signal.aborted;
      return await this.fusion.authorized(s,this.reportClient,signal);
    } catch {signal.throwIfAborted();return false;}
  }
  async autoReportAccess(s,roundId,signal) {
    // A shared frame's source set includes the destination account. Check that
    // whole set once per authority decision, and persist any directory failure.
    const shared=s.planAiMember && roundId && this.db.prepare('SELECT 1 FROM plan_frame_uses WHERE round_id=?').get(roundId);
    const allowed=shared?await this.fusion.recheckRoundAccess(s,roundId,this.reportClient,signal):await this.writerAccountAccess(s,signal);
    if (!allowed) this.fusion.rejectGrant(s,this.clock(),'公司或本轮来源账户的报表权限尚未核实或已撤回');
    return allowed;
  }
  async batchAccountAccess(s,signal,replay=false) {
    const plan=getPlan(this.db,s.planId);
    if (!plan || plan.company!==this.fusion.company || (replay?this.shutdownPlans.closeGrant(s)?.accountId!==s.accountId:!plan.accountIds.includes(s.accountId))) return false;
    return this.writerAccountAccess(s,signal);
  }
  async execute(op,signal) {
    const s=this.need(op.sid), replay=op.status==='uncertain';
    const needsReportAccess=!replay && op.source==='auto' && this.captureAllowed(s) && s.status==='running' && s.mode==='auto' && s.revision===op.rev;
    const batchClose=op.source==='close' && s.planAiMember;
    const checkWriter=!replay && !!this.checkAccounts && ['manual','close'].includes(op.source);
    const reportAccess=batchClose?await this.batchAccountAccess(s,signal,replay):needsReportAccess?await this.autoReportAccess(s,op.round_id,signal):
      !checkWriter || await this.writerAccountAccess(s,signal);
    if (this.db.prepare('SELECT status FROM operations WHERE id=?').get(op.id)?.status!==op.status) return;
    if (replay && (!reportAccess || s.sampleSource==='api')) {
      const note='本次未能核实原指令的广告户或浏览器回读范围，原键的回读仍待核实。';
      transaction(this.db,()=>{
        const changed=this.db.prepare("UPDATE operations SET recovery=0,note=? WHERE id=? AND status='uncertain' AND recovery=?")
          .run(note,op.id,op.recovery);
        if (changed.changes) appendOperationEvent(this.db,op.id,this.clock(),'recheck','uncertain',note);
      });
      return;
    }
    const permissionCheck=!replay && this.executionPermission(op);
    if (!replay && (!reportAccess || !permissionCheck.allowed)) {
      const reason=!reportAccess?'本次未能核实广告户的公司或报表授权':permissionCheck.reason;
      this.settleOperation(op,'result',{status:'skipped',note:reason+'，项目开关指令未发给浏览器。'},op.status);
      return;
    }
    const claimed=transaction(this.db,()=>{
      if (!this.db.prepare("UPDATE operations SET status='running',recovery=0 WHERE id=? AND status=? AND recovery=?")
        .run(op.id,op.status,op.recovery).changes) return false;
      if (replay) {
        // A legacy receipt (or an interrupted first attempt) has no recorded
        // completion time. Preserve it before starting the read-only recovery.
        const receipt=this.db.prepare("SELECT phase,status FROM operation_events WHERE operation_id=? AND phase IN ('result','recheck') ORDER BY sequence DESC LIMIT 1").get(op.id);
        if (!receipt) appendOperationEvent(this.db,op.id,null,'result',op.status,op.note,op.observed);
        else if (receipt.status==='running') appendOperationEvent(this.db,op.id,null,'recheck',op.status,op.note);
        appendOperationEvent(this.db,op.id,this.clock(),'recheck','running');
      }
      return true;
    });
    if (!claimed) return;
    const permission=new AbortController(), action={permission,delivery:null,finished:false};
    if (!replay) this.switchRequests.set(op,action);
    let result;
    try {
      const proof=op.source==='auto' && this.db.prepare("SELECT json_extract(summary,'$.evidenceRoundId') AS id FROM samples WHERE id=? AND sid=?")
        .get(op.round_id,s.id);
      const closeGrant=op.source==='close' && s.planAiMember ? this.shutdownPlans?.closeGrant(s) : null;
      if (op.source==='close' && s.planAiMember && !closeGrant) throw new Error('找不到原批次关停许可，请按原键核实');
      let known={};
      if (closeGrant && replay) {
        const events=this.db.prepare(`SELECT EXISTS(SELECT 1 FROM operation_events WHERE operation_id=? AND phase='dispatched') AS dispatched,
          (SELECT status FROM operation_events WHERE operation_id=? AND phase='browser' AND status IN ('clicked','not_clicked')
            ORDER BY sequence DESC LIMIT 1) AS click`).get(op.id,op.id);
        known={knownDispatched:!!events.dispatched,knownClicked:events.click==null?null:events.click==='clicked'};
      }
      result=await this.platform.setEnabled({...s,...(closeGrant && {closeGrant,revision:replay?closeGrant.revision:s.revision,expiresAt:closeGrant.expiresAt}),...known,browserEdition:'zhiqing',sessionId:s.id,projectId:op.pid,enabled:!!op.desired,
        expected:op.expected==null?null:!!op.expected,key:op.id,source:op.source,reason:op.note,roundId:proof?.id??op.round_id,
        ...(closeGrant && !replay && {checkReportAccess:permissionSignal=>this.batchAccountAccess(s,permissionSignal)}),
        ...(!closeGrant && checkWriter && {checkReportAccess:permissionSignal=>this.writerAccountAccess(s,permissionSignal)}),
        ...(op.source==='manual' && {dashboardDatabasePath:this.db.location(),operationQueuedAt:op.at}),
        ...(!replay && op.source==='auto' && {expiresAt:this.autoSubmissionDeadline(s,op,permissionCheck.expiresAt),
          checkReportAccess:permissionSignal=>this.autoReportAccess(s,op.round_id,permissionSignal)}),
        signal,permissionSignal:permission.signal,reconcileOnly:replay,checkAllowed:()=>!permission.signal.aborted && this.canExecute(op),
        onBrowserObservation:(phase,observed)=>appendOperationEvent(this.db,op.id,this.clock(),phase,'observed',null,observed),
        onBrowserCommit:(deadline,validForMs)=>this.trackSwitchCommit(op,deadline,validForMs)});
      requireThat(['verified','unchanged','skipped','uncertain'].includes(result?.status),'执行器没有返回可辨认的收据');
      if (/^EGO_/.test(result.code??'')) this.block(op.source==='manual' && this.canExecute(op)?this.need(op.sid):s,Object.assign(new Error(result.note),{spaceId:result.spaceId}));
      if (['verified','unchanged'].includes(result.status)) requireThat(result.observed===!!op.desired,'回读值尚未确认目标状态');
    } catch (error) {
      if (/^EGO_/.test(error.code??'')) this.block(op.source==='manual' && this.canExecute(op)?this.need(op.sid):s,error);
      const rejectedKey=!replay && op.source==='manual' && error.code==='MANUAL_RECEIPT_SCOPE';
      result={status:rejectedKey?'skipped':'uncertain',note:message(error)};
    } finally {
      action.finished=true;
      if (!action.delivery) this.switchRequests.delete(op);
    }
    if (!replay && op.source==='auto' && action.denied && ['skipped','uncertain'].includes(result.status)) {
      result={...result,note:(action.dispatched?'原许可已交付，随后核对到':'提交前复核：')+action.denied+(result.note?'。'+result.note:'')};
    }
    this.settleOperation(op,replay?'recheck':'result',result);
  }

  recordEnd(s,result) {
    const verified=result?.outcome==='verified_stopped' && result.platformStopVerified===true;
    requireThat(verified || ['handed_off','readonly'].includes(result?.outcome),'账本未返回有效的最终场次结果');
    transaction(this.db,()=>{
      if (this.shutdownPlans && !this.shutdownPlans.recordEnd(s,result)) return;
      this.db.prepare("UPDATE shows SET status=?,blocked=NULL,unlisted='[]',handback=0 WHERE id=? AND status IN ('closing','ending')")
        .run(verified?'closed':'stopped',s.id);
      this.reviews.settled(s.id);
    });
  }
  async finishClosing(s,idx,signal) {
    const row=this.row(s.id);
    if (row.status!=='closing' || row.revision!==s.revision) return;
    if (!this.shutdownPlans?.readOnly(s)) this.queueClosing(s);
    if (this.db.prepare("SELECT 1 FROM operations WHERE sid=? AND status='queued'").get(s.id)) return;
    const batch=s.shutdownId && this.shutdownPlans.closeGrant(s);
    if (s.planAiMember && !batch) throw new Error('缺少本批次的核实清单');
    const proof=await this.platform.verifyStopped({...s,...(batch && {projectIds:batch.projectIds,closeGrant:batch}),browserEdition:'zhiqing',revision:idx.revision,
      otherProjectIds:JSON.parse(row.stop_scope),signal});
    if (this.need(s.id).status!=='closing' || this.need(s.id).revision!==s.revision) return;
    if (batch) {
      // The company adapter checks access before opening the platform. The
      // directory can change during the sweep, before its packet is persisted.
      const allowed=await this.batchAccountAccess(s,signal);
      const current=this.need(s.id);
      if (current.status!=='closing' || current.revision!==s.revision) return;
      if (!allowed) throw new Error('全量回读完成后未能重新核实本户公司归属，等待原批次复核');
      if (!this.shutdownPlans.recordReadback(s,proof)) return;
    }
    const scoped=batch?{...s,closeGrant:batch}:s;
    const done=await this.ledger.proof(scoped,proof,signal);
    if (this.need(s.id).status!=='closing' || this.need(s.id).revision!==s.revision) return;
    if (batch && this.shutdownPlans.member(s)?.sync_revision!==null) return;
    if (done.platformStopVerified) {
      this.recordEnd(s,await this.ledger.end(scoped,true,signal)); return;
    }
    const note=proof.unlistedProjectIds?.length ? '全量回读发现清单外项目，请核对其场次归属'
      : '仍有开启、状态未知或未决收据的项目，请核查后继续';
    this.db.prepare('UPDATE shows SET blocked=?,unlisted=? WHERE id=?')
      .run(note,json(proof.unlistedProjectIds??[]),s.id);
  }
  browserStep(signal,row) {
    if (!this.browserWork) this.browserWork=this.runBrowserStep(signal,row??this.workerRow('browser'))
      .finally(()=>{this.browserWork=null;});
    return this.browserWork;
  }
  async runBrowserStep(signal,row) {
    row=row && this.row(row.id);
    const s=show(row);
    if (s?.shutdownId && await this.shutdownPlans.beforeWorker(s,signal)) return;
    if (s?.planAiMember && s.status==='closing' && !s.shutdownId) {
      if (!s.blocked) this.block(s,new Error('缺少已确认的整场关停批次，请人工核对'));
      return;
    }
    if (s?.planAiMember && this.expireAnalysis(s)) return;
    if (s?.stopAtPlanEnd && s.status==='running' && this.clock()>=this.analysisDeadline(s)) {
      this.stop({sessionId:s.id,closeProjects:false});
      return;
    }
    if (this.expireAnalysis(s)) return;
    if (s?.sampleSource==='api' && s.status!=='running') return this.recordEnd(s,{outcome:'readonly'});
    let closingInventory;
    if (s && s.sampleSource!=='api' && !s.blocked && (s.status!=='running' || this.readAllowed(s))) {
      // The operator can hand back even a legacy configuration the ledger never accepted.
      if (s.status==='ending' && !row.applied) {
        this.recordEnd(s,await this.ledger.end(s,false,signal,{allowMissing:true}));
        return;
      }
      const configuring=row.applied!==s.revision;
      if (configuring && !s.shutdownId && (s.status==='running' || !row.applied)) await this.ledger.configure(s,signal);
      if (s.status==='closing') {
        const batch=s.shutdownId && this.shutdownPlans.closeGrant(s);
        if (s.planAiMember && !batch) throw new Error('无法核对本户冻结的关停批次');
        closingInventory=batch && this.shutdownPlans.readOnly(s)?await this.ledger.closingReadonly({...s,closeGrant:batch},signal):
          await this.ledger.closing(batch?{...s,closeGrant:batch}:s,signal);
        if (!closingInventory) throw new Error('本户缺少账本清单，请按原批次核对');
        if (closingInventory.outcome) return this.recordEnd(s,closingInventory);
        if (batch && closingInventory.revision!==batch.inventoryRevision) throw new Error('历史清单版本已变化，须人工核实本批冻结范围');
      }
      if (this.need(s.id).revision!==s.revision) return;
      if (configuring) {
        this.db.prepare('UPDATE shows SET applied=? WHERE id=? AND revision=?').run(s.revision,s.id,s.revision);
        return;
      }
      const staged=this.db.prepare('SELECT * FROM samples WHERE sid=? AND packet IS NOT NULL ORDER BY at LIMIT 1').get(s.id);
      if (staged) return this.flushPacket(staged,s,signal);
      if (s.status==='ending') {
        this.recordEnd(s,await this.ledger.end(s,false,signal));
        return;
      }
    }
    if (s?.status==='closing' && row.handback && !s.blocked) {
      this.db.prepare('UPDATE shows SET handback=0 WHERE id=?').run(s.id);
      await this.platform.capture({...s,browserEdition:'zhiqing',spaceId:s.spaceId,resumeControl:true,signal});
    }
    const op=this.nextOperation.get(s?.id??null);
    if (op) {
      try {await this.execute(op,signal);}
      catch (error) {throw Object.assign(error,{workerSession:this.need(op.sid)});}
      return;
    }
    const managedWork=this.managedActions.workerStep(signal);
    if (managedWork && await managedWork) return;
    if (!s || s.blocked) return;
    if (s.status==='closing') return this.finishClosing(s,closingInventory,signal);
    if (s.status==='running' && s.nextAt<=this.clock() && this.readAllowed(s)) return this.capture(s,signal);
  }
  fusionApiStep(signal,blockErrors=false) {
    return this.accountStep('fusion',signal,async(s,controller)=>{
      const within=()=>this.readAllowed(s) && (!s.stopAtPlanEnd || this.clock()<this.analysisDeadline(s));
      if (s.status!=='running' || !usesDualCapture(s) || !within() ||
          (s.blocked && !s.dualSource && !s.continueDualCapture) ||
          (!s.dualSource && !s.continueDualCapture && this.clock()>=this.analysisDeadline(s))) return;
      const reading=AbortSignal.any([signal,controller.signal]);
      await this.fusion.collect(s,this.reportClient,reading,within);
    },blockErrors);
  }
  analyzeStep(signal,blockErrors=false) {
    return this.accountStep('analysis',signal,(s,controller)=>this.runAnalysis(signal,s,controller),blockErrors);
  }
  async runAnalysis(signal,active,consent) {
    let row=this.db.prepare("SELECT rowid AS sequence,* FROM samples WHERE sid=? AND analysis='pending' ORDER BY at DESC,rowid DESC LIMIT 1").get(active.id);
    if (!row) {
      const now=this.clock();
      if (active?.status!=='running' || active.blocked || !this.readAllowed(active) || !usesManagedFusion(active) || now>=this.analysisDeadline(active)) return;
      const latest=this.db.prepare(`SELECT at,rev,analysis,packet IS NOT NULL AS staged FROM samples
        WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1`).get(active.id);
      if (!latest || latest.staged || latest.rev!==active.revision || now-latest.at>=60_000) {
        this.fusion.gap(active,'等待本场本分钟的浏览器采样完成');
        return;
      }
      // A new API minute may arrive while a switch or the next browser read is
      // still in progress. Use the latest unanalysed, completed physical read.
      if (latest.analysis!=='off' || Math.floor(latest.at/60_000)>=Math.floor(now/60_000) ||
          this.fusion.sentForMinute(active,now)) return;
      row=this.fusion.newest.get(active.id);
    }
    const s=this.need(row.sid);
    // Retain all observations and coalesce waiting requests to the newest evidence.
    this.db.prepare("UPDATE samples SET analysis='skipped',note='已有更新采样' WHERE sid=? AND analysis='pending' AND id<>?")
      .run(s.id,row.id);
    const done=(state,note)=>this.db.prepare('UPDATE samples SET analysis=?,note=? WHERE id=? AND (analysis<>? OR note IS NOT ?)')
      .run(state,note,row.id,state,note);
    if (this.expireAnalysis(s) || !this.readAllowed(s) || s.aiOff===true || s.mode==='observe' || s.status!=='running' || s.blocked || s.revision!==row.rev) return done('skipped','该轮后台分析授权已结束');
    if (this.latestSampleId.get(s.id)?.id!==row.id) {
      return done('skipped','已有更新采样');
    }
    const current=sample(row,true);
    const issue=analysisEvidenceIssue(current,row.at,this.clock());
    if (issue) return done('skipped',issue);
    const browserGroups=current.source==='oceanengine-browser';
    const fused=usesManagedFusion(s);
    const priorRow=fused?null:this.db.prepare('SELECT * FROM samples WHERE sid=? AND (at,rowid)<(?,?) ORDER BY at DESC,rowid DESC LIMIT 1')
      .get(s.id,row.at,row.sequence);
    const previous=sample(priorRow,true);
    const api=s.sampleSource==='api';
    const recent=this.db.prepare('SELECT * FROM operations WHERE sid=? ORDER BY rowid DESC LIMIT 12').all(s.id).map(operation);
    const repeated=api?'同日账户、广告与素材的 API 读数均未变化':
      browserGroups?'两版平台时间、项目、单元与素材读数均未变化':'平台时间、项目与素材读数均未变化';
    const comparable=!fused && previous && priorRow?.rev===row.rev && previous.model===current.model && previous.reasoningEffort===current.reasoningEffort &&
      (previous.analysisStatus==='done' || previous.analysisText===repeated);
    if (api && current.statDate!==reportDate.format(this.clock())) return done('skipped','报表日期已结束');
    if (comparable && browserGroups && previous.browserEditions) {
      // Collection timestamps and ledger status do not change the platform readings.
      const platformValues=(key,value)=>['capturedAt','materialObservedAt','ledgerStatus'].includes(key)?undefined:value;
      if (json(current.browserEditions,platformValues)===json(previous.browserEditions,platformValues)) return done('skipped',repeated);
    }
    if (!fused && comparable && (api
      ? current.source===previous.source && current.statDate===previous.statDate && current.reportEdition===previous.reportEdition &&
        ['spendFen','impressions','clicks','conversions'].every(key=>current[key]===previous[key]) &&
        json(current.editionReports??current.apiReports)===json(previous.editionReports??previous.apiReports)
      : !browserGroups && current.collectionStatus==='unchanged' && current.platformAt===previous.platformAt && json(current.projects)===json(previous.projects) &&
        !recent.some(action=>action.at>=previous.at))) {
      return done('skipped',repeated);
    }
    let frame;
    if (fused) {
      if (this.fusion.sentForMinute(s,this.clock())) return done('off',displayOnly);
      const recentSources=this.fusion.sources(s,current,this.clock(),{readOnly:true});
      if (recentSources.issue) {
        this.fusion.gap(s,recentSources.issue);
        return done('pending',recentSources.issue);
      }
      frame=recentSources.frame;
      if (this.fusion.usedReport(s,frame)) return done('pending','等待本分钟的新 API 报表');
    } else done('running','正在分析');
    try {
      const timeout=AbortSignal.any([signal,consent.signal,AbortSignal.timeout(90_000)]);
      const history=member=>member.shareHistory===true ? this.reviews.knowledge(member)?.references??[] : [];
      let input,guidance,shared=null;
      if (fused) {
        if (!await this.fusion.authorized(s,this.reportClient,timeout)) {
          const reason='公司或账户权限待核，本分钟未送模型';
          this.fusion.gap(s,reason);
          return done('skipped',reason);
        }
        const candidate=s.planAiMember && s.policyV1?.sharePlanSummary===true?
          await this.fusion.preparePlanSummary(s,this.reportClient,timeout):null;
        const active=this.need(s.id);
        timeout.throwIfAborted();
        if (active.status!=='running' || active.blocked || !this.readAllowed(active) || active.revision!==row.rev || !usesManagedFusion(active) ||
            this.clock()>=this.analysisDeadline(active) || this.model()!==row.model || this.reasoningEffort()!==row.reasoning_effort) {
          return done('skipped','本分钟模型或场次授权已变化');
        }
        if (this.latestSampleId.get(s.id)?.id!==row.id) return done('skipped','浏览器已有更新，重新汇合');
        const latest=this.fusion.sources(s,current,this.clock(),{readOnly:true});
        if (latest.issue) {this.fusion.gap(s,latest.issue);return done('pending',latest.issue);}
        const pair=this.fusion.pair(s,current);
        const priorEvidence=this.fusion.usablePrevious(s,pair.previous,latest.since)?pair.previous:null;
        frame=latest.frame;
        shared=candidate && this.fusion.currentPlanSummary(s,current,frame,candidate);
        guidance=this.planAI.guidance.current(active);
        input=managedPrompt(active,current,priorEvidence,recent,history(active),frame,pair.basis,this.clock(),shared,guidance);
        if (!this.fusion.claim(s,row,frame,shared)) return done('skipped','本分钟或这份 API 报表已有分析请求');
      } else {
        guidance=this.planAI.guidance.current(s);
        input=analysisPrompt(s,current,previous,recent,history(s),guidance);
      }
      // Old goals and free-text knowledge may contain historical accounting even
      // when the current observation was already projected to attribution fields.
      const modelFacts=safeBusinessInput(JSON.parse(input));
      const shadowAdvice=modelFacts.fusion?.actionEvidence?.shadowSwitchAdvice;
      const browserInstructions=shadowAdvice?shadowSwitchInstructions:browserEditionsAnalysisInstructions;
      const response=await this.ai.analyze({model:row.model,...(row.reasoning_effort && {reasoningEffort:row.reasoning_effort}),
        instructions:(api?apiAnalysisInstructions:browserGroups?browserInstructions:analysisInstructions)+(fused?fusionContext:'')+(guidance?guidanceInstructions:''),input:json(modelFacts),signal:timeout});
      if (api || browserGroups || s.planAiMember) timeout.throwIfAborted();
      const screened=safeBusinessInput(response);
      if (json(screened)!==json(response)) return done('skipped','模型判断使用了本场未授权的经营口径');
      const decision=validateDecision(screened,current,automaticProjects(s),shadowAdvice);
      if (fused && decision.typedProposals?.length) this.fusion.validateTyped(s,current,decision.typedProposals);
      const sharedOK=!shared || await this.fusion.recheckPlanSummary(s,shared,this.reportClient,timeout);
      const stillGranted=fused && !timeout.aborted && s.mode==='auto' && await this.fusion.authorized(s,this.reportClient,timeout);
      transaction(this.db,()=>{
        const active=this.need(s.id);
        if (active.aiOff===true || row.rev<(active.aiOffRevision??0) || (s.planAiMember && (!this.readAllowed(active) || active.revision!==row.rev))) return done('skipped','本场已关闭 AI');
        if (!sharedOK || shared && !this.fusion.planSummaryCurrent(s,shared)) return done('skipped','本场跨户摘要的授权已变化');
        decision.completedAt=this.clock();
        decision.businessFactsVersion=1;
        decision.usedOpeningHistory=Boolean(modelFacts.openingReferences?.length);
        if (modelFacts.operatorGuidance) decision.operatorGuidanceVersion=modelFacts.operatorGuidance.version;
        const saveActions=()=>{
          if (decision.typedProposals?.length && fused && (s.mode!=='auto' || stillGranted) && active.planAiMember && active.status==='running' && !active.blocked &&
              active.revision===row.rev && this.planAI.policyMatches(active) && this.captureAllowed(active) && this.clock()<this.analysisDeadline(active))
            this.managedActions.recordDecision(active,current,decision);
        };
        const info=(code,reason)=>({allowed:false,code,reason,revision:row.rev,policyGeneration:s.policyGeneration??null,
          asOf:row.at,expiresAt:null,resumeWhen:null,warnings:[]});
        const frame=this.policyFrame(active,this.clock());
        if (frame) {
          const at=this.clock();
          decision.projectWarnings=this.projectWarnings(active,current,frame,at);
          decision.policyStatus={...allowAction(s.policyV1,frame.evidence,{kind:'enable',summaryOnly:true,
            startsAt:Date.parse(frame.plan?.startsAt),endsAt:Date.parse(frame.plan?.endsAt),confirmedAt:s.policyConfirmedAt,
            pending:this.planAI.hasPending(s.planId)},at),revision:row.rev,policyGeneration:s.policyGeneration};
          if (!s.allowPause && decision.policyStatus.warnings.length)
            decision.policyStatus.warnings.push('本户没有暂停权限，仍在投放的项目请人工复核');
        }
        for (const d of decision.decisions) d.permission=shadowAdvice && ['enable','pause'].includes(d.action)?
          info('shadowAdvice','投手经验影子判断，仅记录供复核'):info('advice',
          s.mode==='auto' && !automaticProjects(s).length?'本户未授权项目启停，仅保留判断，需调整时交接人工':
          s.mode==='suggest' || api?'监控模式仅保留建议':'本轮判断未提出启停，不提交操作');
        const warningsByProject=new Map(decision.projectWarnings?.map(w=>[w.projectId,w])??[]);
        const attachWarning=d=>{
          const w=d.edition==='marketing'?null:warningsByProject.get(d.projectId);
          if (w) d.permission.warnings.push(w.reason+(w.requiresHuman?'；本户此项目需人工处置':''));
        };
        if (api || browserGroups) {
          decision.decisions.forEach(attachWarning);
          if ((active.mode!=='suggest' && !(s.planAiMember && active.mode==='auto' && !s.projectIds.length)) || active.status!=='running' || active.revision!==row.rev ||
              this.clock()>=this.analysisDeadline(active) || (api && current.statDate!==reportDate.format(this.clock()))) {
            return done('skipped','该轮后台分析授权或报表日期已结束');
          }
          saveActions();
          this.db.prepare("UPDATE samples SET analysis='done',note=?,result=? WHERE id=?")
            .run(api?'API 报表分析完成':fused?'本分钟两源只读分析完成':'双版浏览器只读分析完成',json(decision),row.id);
          return;
        }
        const notes=[];
        for (const d of decision.decisions) {
          if (!['pause','enable'].includes(d.action)) continue;
          const enabled=d.action==='enable', p=current.projects.find(item=>item.id===d.projectId);
          d.permission=!stillGranted?info('advice',s.mode==='auto'?'本户报表权限未核实，仅保留建议':'监控模式仅保留建议'):
            typeof p.enabled!=='boolean'?info('projectEvidence','项目开关现值待核，仅保留建议'):
            this.executionPermission({sid:s.id,rev:row.rev,pid:p.id,source:'auto',expected:Number(p.enabled),desired:Number(enabled),round_id:row.id},frame);
          if (!d.permission.allowed) {
            notes.push(p.id+' 仅保留建议：'+d.permission.reason); continue;
          }
          try {
            this.enqueue(s,{id:'ai-'+row.id+'-'+p.id,pid:p.id,expected:p.enabled,desired:enabled,source:'auto',roundId:row.id,reason:d.reason});
          } catch (error) {
            d.permission={...d.permission,allowed:false,code:'queue',reason:message(error)};
            notes.push(p.id+' '+message(error));
          }
        }
        decision.decisions.forEach(attachWarning);
        saveActions();
        this.db.prepare("UPDATE samples SET analysis='done',note=?,result=? WHERE id=?")
          .run(notes.join('；') || (fused?'本分钟两源分析完成':'分析完成'),json(decision),row.id);
      });
    } catch (error) {
      if (signal.aborted && fused && this.fusion.claims.get(row.id)) done('skipped','本分钟分析已领取，服务中断且未保存模型结果，不重复发送');
      else if (signal.aborted) done('pending','服务退出，恢复后继续');
      else if (consent.signal.aborted) done('skipped','本轮分析授权已变更');
      else if (error.reauthenticate || [429,401,403].includes(error.status) || error.oauth==='invalid_grant' || error.code==='invalid_grant') {
        if (s.planAiMember) {
          const reason=error.status===429?'模型服务限流':'模型服务拒绝当前账户授权';
          if (this.need(s.id).revision===row.rev) this.pausePlanAI(s.planId,{reason});
          return done('failed',reason);
        }
        transaction(this.db,()=>{
          const changed=this.db.prepare(`UPDATE shows SET mode='observe',config=json_set(${keepManualRevision},'$.shareHistory',json('false')),revision=revision+1 WHERE id=? AND revision=? AND status='running' AND mode!='observe'`)
            .run(s.id,row.rev).changes;
          if (changed) {
            this.reviews.cancel(s.id);
            this.invalidateSwitches();
          }
          const reason=error.status===429 ? '模型服务限流' : '模型服务拒绝当前账户授权';
          const resume=error.status===429 ? '稍后在场次模式中恢复 AI 分析。' : '请核对模型权限或重新登录，再在场次模式中恢复 AI 分析。';
          done('failed',changed ? reason+'，已切换为只采集。'+resume : reason+'；本轮场次配置已经更新。');
        });
      } else done('failed',message(error));
    }
  }

  tick() {
    if (this.shutdown.signal.aborted) return;
    // Stop outstanding member work as soon as its last confirmed open receipt
    // expires. Other accounts retain their requests and independent deadlines.
    for (const workers of Object.values(this.accountWork)) for (const {s,controller} of workers.values()) {
      if (s.planAiMember && !this.readAllowed(s)) controller.abort();
    }
    if (this.readSession && !this.readAllowed(this.need(this.readSession))) this.readRequest?.abort();
    this.invalidateSwitches();
    const signal=this.shutdown.signal;
    const launch=(key,fn,owner)=>{
      if (this.tasks.has(key)) return;
      const task=fn().catch(error=>{
        if (!signal.aborted && (error?.workerSession || owner)) this.block(error.workerSession??owner,error);
      }).finally(()=>this.tasks.delete(key));
      this.tasks.set(key,task);
    };
    if (!this.tasks.has('browser')) {
      const row=this.workerRow('browser');
      launch('browser',()=>this.browserStep(signal,row),show(row));
    }
    launch('revoke',()=>this.flushManagedRevocations());
    launch('scheduled-close',()=>this.shutdownPlans.scheduled.tick(signal));
    void this.fusionApiStep(signal,true);
    void this.analyzeStep(signal,true);
    processActionReviews(this.db,this.clock());
    launch('review',()=>this.reviews.step(signal));
  }
  async stopWorker() {
    this.shutdown.abort(new Error('看板服务正在关闭'));
    await Promise.allSettled([this.browserWork,...this.revocationTasks.values(),...this.tasks.values(),...Object.values(this.accountWork).flatMap(
      workers=>[...workers.values()].map(work=>work.promise))]);
  }
}
