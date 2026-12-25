import {transaction} from '../runtime/transaction.mjs';
import {planAiStartsAt} from './plan-ai.mjs';
import {getPlan} from './plans.mjs';

const retryDelay=10_000;
const validKey=key=>typeof key==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(key);
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const disabled='服务尚未放行整场关停';
const expired='已超过预约关停的授权截止';
const changed='本场托管、排期或清单已经变化，请重新核对后预约';
const tooEarly='预约执行时刻早于本场关停授权起点';
const invalidated=reason=>({status:'invalidated',reason});

export function scheduledCloseWindow(plan,{policyV1,policyConfirmedAt}) {
  const captureFrom=planAiStartsAt(plan),plannedStart=Date.parse(plan.startsAt),expiresBy=Date.parse(plan.endsAt);
  const allowFrom=policyV1?.allowFrom??'scheduledStart';
  const confirmedAt=policyV1==null?captureFrom:policyConfirmedAt;
  if (![captureFrom,plannedStart,confirmedAt,expiresBy].every(Number.isSafeInteger) ||
      !['scheduledStart','confirmation'].includes(allowFrom) ||
      policyV1!=null && (confirmedAt<0 || plannedStart<0)) return null;
  const earliestAt=Math.max(captureFrom,confirmedAt,allowFrom==='scheduledStart'?plannedStart:captureFrom);
  return earliestAt<expiresBy?{earliestAt,expiresBy}:null;
}

export function initScheduledClose(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS scheduled_plan_shutdowns(
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id),request_key TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),at INTEGER NOT NULL,run_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,next_at INTEGER NOT NULL,status_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('scheduled','launched','revoked','expired','invalidated')),
    reason TEXT,batch_id TEXT UNIQUE REFERENCES plan_shutdowns(id),PRIMARY KEY(plan_id,request_key),
    CHECK(at<run_at AND run_at<expires_at),CHECK((status='launched')=(batch_id IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_scheduled_shutdown ON scheduled_plan_shutdowns(plan_id) WHERE status='scheduled';
  CREATE INDEX IF NOT EXISTS due_scheduled_shutdown ON scheduled_plan_shutdowns(next_at,plan_id) WHERE status='scheduled';
  CREATE INDEX IF NOT EXISTS recent_scheduled_shutdown ON scheduled_plan_shutdowns(plan_id,at);`);
}

export class ScheduledClose {
  constructor(stop,normalize,enabled) {
    this.stop=stop;
    this.db=stop.db;
    this.ai=stop.ai;
    this.engine=stop.engine;
    this.normalize=normalize;
    this.enabled=enabled;
    this.byKey=this.db.prepare('SELECT * FROM scheduled_plan_shutdowns WHERE plan_id=? AND request_key=?');
    this.latest=this.db.prepare(`SELECT request_key AS requestKey,status FROM scheduled_plan_shutdowns
      WHERE plan_id=? ORDER BY at DESC,rowid DESC LIMIT 1`);
    this.pending=this.db.prepare("SELECT * FROM scheduled_plan_shutdowns WHERE plan_id=? AND status='scheduled'");
    this.activeBatch=this.db.prepare(`SELECT s.id FROM plan_shutdowns b JOIN scheduled_plan_shutdowns r ON r.batch_id=b.id
      JOIN delivery_plans p ON p.id=b.plan_id JOIN live_plan_ai a ON a.plan_id=b.plan_id
      JOIN plan_shutdown_members m ON m.close_id=b.id JOIN shows s ON s.id=m.sid
      WHERE b.plan_id=? AND b.finished_at IS NULL AND b.at<=? AND b.expires_at>?
        AND p.config->>'$.deletedAt' IS NULL AND coalesce(p.config->>'$.revision',1)=b.plan_revision AND a.generation=b.generation
        AND m.intent='close' AND m.done_at IS NULL AND m.revoked_at IS NULL AND m.read_only=0
        AND s.status='closing' AND s.mode='auto' AND s.revision=m.revision AND s.config->>'$.aiOff' IS NOT 1
        AND s.config->>'$.shutdownId'=b.id AND s.config->>'$.planAiMember'=1
        AND s.config->>'$.planId'=b.plan_id AND s.config->>'$.accountId'=m.account_id`);
    this.due=this.db.prepare(`SELECT * FROM scheduled_plan_shutdowns WHERE status='scheduled' AND next_at<=? AND run_at<=?
      ORDER BY next_at,plan_id LIMIT 1`);
    this.anyPending=this.db.prepare("SELECT 1 FROM scheduled_plan_shutdowns WHERE status='scheduled' LIMIT 1");
    this.finish=this.db.prepare(`UPDATE scheduled_plan_shutdowns SET status=?,status_at=?,reason=?,batch_id=?
      WHERE plan_id=? AND request_key=? AND status='scheduled'`);
    this.defer=this.db.prepare(`UPDATE scheduled_plan_shutdowns SET next_at=?,status_at=?,reason=?
      WHERE plan_id=? AND request_key=? AND status='scheduled'`);
  }
  active(id) {
    if (!this.enabled() || this.engine.shutdown.signal.aborted) return false;
    const now=this.engine.clock();
    return this.activeBatch.all(id,now,now).some(({id:sid})=>{
      const s=this.engine.need(sid),member=this.stop.member(s);
      return !!member && this.stop.scheduledModeValid(s,member,now);
    });
  }
  isManaged(plan,s) {
    return !!plan.company && plan.company===this.engine.fusion.company && s?.planAiMember===true &&
      s.planId===plan.id && (s.company==null || s.company===plan.company) && s.mode==='auto' && !s.aiOff && this.ai.policyMatches(s);
  }
  contextReason(plan,ctx) {
    if (!this.enabled()) return disabled;
    if (this.stop.active(plan.id)) return '本场有进行中的关停或交接';
    if (!ctx.summary.canConfigure || ctx.summary.mode!=='auto' ||
        !plan.accountIds.every(id=>ctx.shows.get(id)?.accountId===id && this.isManaged(plan,ctx.shows.get(id))))
      return '预约关停需要本场托管与逐户授权仍然有效';
    return null;
  }
  pendingOutcome(row,now,plan,ctx) {
    if (row?.status!=='scheduled') return null;
    if (!this.enabled()) return invalidated(disabled);
    if (now>=row.expires_at) return {status:'expired',reason:expired};
    if (plan===undefined) plan=getPlan(this.db,row.plan_id);
    if (!plan) return invalidated('原排期已删除');
    ctx??=this.ai.contexts([plan]).get(plan.id);
    if (JSON.parse(row.payload).expectedRevision!==ctx.summary.revision) return invalidated(changed);
    const window=scheduledCloseWindow(plan,ctx);
    if (!window || row.expires_at>window.expiresBy) return invalidated(changed);
    return row.run_at<window.earliestAt?invalidated(tooEarly):null;
  }
  settlePending(row,outcome,now) {
    this.finish.run(outcome.status,outcome.status==='expired'?row.expires_at:now,outcome.reason,null,row.plan_id,row.request_key);
  }
  checkPending(plan,ctx,now,{replace=false}={}) {
    const pending=this.pending.get(plan.id);
    if (!pending) return;
    const outcome=this.pendingOutcome(pending,now,plan,ctx);
    if (!outcome) fail(409,'本场已有预约，请查询或撤回原预约');
    if (replace) this.settlePending(pending,outcome,now);
  }
  preview(plan,ctx,members) {
    const pending=this.pending.get(plan.id),now=this.engine.clock(),outcome=this.pendingOutcome(pending,now,plan,ctx);
    const window=scheduledCloseWindow(plan,ctx);
    const reason=this.contextReason(plan,ctx) ?? (pending && !outcome?'本场已有未触发的预约，请查询或撤回原预约':null) ??
      (!window?'本场关停授权时间待核实':null) ??
      (!members.some(m=>m.canClose && !m.blocked)?'没有完整且可操作的关停清单':null);
    const latest=pending?{requestKey:pending.request_key,status:outcome?.status??pending.status}:this.latest.get(plan.id)??null;
    return {available:!reason,earliestAt:window?.earliestAt??null,expiresBy:window?.expiresBy??null,reason,latest};
  }
  validate(plan,cmd,now,{registering=false}={}) {
    if (!plan) fail(404,'原排期已删除');
    const ctx=this.ai.contexts([plan]).get(plan.id);
    this.ai.assertRevision(ctx,cmd);
    const reason=this.contextReason(plan,ctx);
    if (reason) fail(409,reason);
    const window=scheduledCloseWindow(plan,ctx);
    if (!window) fail(409,'本场关停授权时间待核实');
    if (cmd.runAt<window.earliestAt) fail(409,tooEarly);
    if (cmd.expiresAt>window.expiresBy || (registering?cmd.runAt<=now:cmd.runAt>now) || now>=cmd.expiresAt)
      fail(409,'预约时刻和授权截止须在本场托管有效窗口内');
    for (const {intent,accountId} of cmd.members) {
      const s=ctx.shows.get(accountId);
      if (intent==='close' && (!s || s.blocked)) fail(409,'关停户未处于可用托管状态，请按原场次核对');
    }
    return ctx;
  }
  requireUnusedKey(id,key) {
    if (this.stop.byKey.get(id,key) || this.stop.handoffs.byKey.get(id,key)) fail(409,'该请求键已用于其他关停或交接');
  }
  row(id,key) {
    if (!validKey(key)) fail(400,'预约请求键格式无效');
    const row=this.byKey.get(id,key);
    if (!row) fail(404,'本排期没有此关停预约');
    return row;
  }
  describe(row) {
    const cmd=JSON.parse(row.payload),batchRow=row.batch_id && this.stop.byKey.get(row.plan_id,row.request_key);
    const batch=batchRow && batchRow.id===row.batch_id?this.stop.describe(batchRow):null;
    // Receipt queries reflect local authority and preserve its recorded update time.
    const outcome=this.pendingOutcome(row,this.engine.clock()),status=outcome?.status??row.status;
    return {planId:row.plan_id,requestKey:row.request_key,at:row.at,runAt:row.run_at,expiresAt:row.expires_at,
      revision:cmd.expectedRevision,digest:cmd.digest,keepReview:cmd.keepReview,members:cmd.members,
      status,statusAt:outcome?.status==='expired'?row.expires_at:row.status_at,reason:outcome?.reason??row.reason,
      retryAt:status==='scheduled' && row.reason?Math.max(row.next_at,row.run_at):null,batch};
  }
  detail(id,key) {return this.describe(this.row(id,key));}
  async submit(id,data) {
    const plan=this.ai.need(id),cmd=this.normalize(data),key=cmd.requestKey;
    if (Object.hasOwn(data,'company') && data.company!==plan.company) fail(403,'公司与本场不一致');
    const payload=JSON.stringify(cmd);
    const replay=()=>{
      const row=this.byKey.get(plan.id,key);
      if (row && row.payload!==payload) fail(409,'该预约请求键已绑定其他确认内容');
      return row;
    };
    const known=replay();
    if (known) return this.describe(known);
    const now=this.engine.clock(),ctx=this.validate(plan,cmd,now,{registering:true});
    this.requireUnusedKey(plan.id,key);
    this.checkPending(plan,ctx,now);
    const signal=this.engine.shutdown.signal;
    let view;
    try {
      await this.stop.checkCloseAccounts(cmd,signal);
      view=await this.stop.preview(plan.id,{signal});
    } catch (error) {
      const stored=replay();
      if (stored) return this.describe(stored);
      throw error;
    }
    const row=transaction(this.db,()=>{
      const stored=replay();
      if (stored) return stored;
      signal.throwIfAborted();
      const current=this.ai.need(plan.id),now=this.engine.clock();
      const ctx=this.validate(current,cmd,now,{registering:true});
      this.stop.confirmView(current,ctx,cmd,view,now);
      this.requireUnusedKey(current.id,key);
      this.checkPending(current,ctx,now,{replace:true});
      this.db.prepare(`INSERT INTO scheduled_plan_shutdowns(plan_id,request_key,payload,at,run_at,expires_at,next_at,status_at,status)
        VALUES(?,?,?,?,?,?,?,?,'scheduled')`).run(current.id,key,payload,now,cmd.runAt,cmd.expiresAt,cmd.runAt,now);
      return this.row(current.id,key);
    });
    return this.describe(row);
  }
  async revoke(id,key,data) {
    if (!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).some(k=>k!=='company')) fail(400,'撤回按原预约键处理');
    if (Object.hasOwn(data,'company') && data.company!==this.engine.fusion.company) fail(403,'公司与本场不一致');
    const row=transaction(this.db,()=>{
      const row=this.row(id,key),now=this.engine.clock();
      if (row.status==='scheduled') this.settlePending(row,this.pendingOutcome(row,now)??{status:'revoked',reason:'运营已撤回预约关停'},now);
      return row;
    });
    const batch=row.batch_id && this.stop.byKey.get(id,key);
    if (batch && batch.id===row.batch_id && batch.finished_at===null) await this.stop.revoke(id,key,{});
    return this.detail(id,key);
  }
  async tick(signal=this.engine.shutdown.signal) {
    if (signal.aborted || this.engine.shutdown.signal.aborted) return;
    const now=this.engine.clock();
    if (!this.enabled()) {
      if (this.anyPending.get()) this.db.prepare(`UPDATE scheduled_plan_shutdowns SET status='invalidated',status_at=?,reason=?
        WHERE status='scheduled'`).run(now,disabled);
      return;
    }
    const row=this.due.get(now,now);
    if (!row) return;
    if (now>=row.expires_at) {
      this.settlePending(row,{status:'expired',reason:expired},now);
      return;
    }
    const checking=AbortSignal.any([signal,this.engine.shutdown.signal,AbortSignal.timeout(Math.min(120_000,row.expires_at-now))]);
    const cmd=JSON.parse(row.payload),id=row.plan_id,key=row.request_key;
    let activated;
    try {
      this.validate(getPlan(this.db,id),cmd,now);
      this.requireUnusedKey(id,key);
      await this.stop.checkCloseAccounts(cmd,checking);
      const view=await this.stop.preview(id,{signal:checking});
      const targets=new Set(cmd.members.filter(m=>m.intent==='close').map(m=>m.accountId));
      if (view.members.some(m=>targets.has(m.accountId) && m.inventoryRevision===null)) throw new Error('账本盘点待核');
      activated=transaction(this.db,()=>{
        const current=this.row(id,key),now=this.engine.clock();
        if (current.status!=='scheduled' || now<current.run_at) return;
        checking.throwIfAborted();
        const plan=getPlan(this.db,id),ctx=this.validate(plan,cmd,now);
        this.requireUnusedKey(id,key);
        const batch=this.stop.activateConfirmed(plan,ctx,cmd,view,now);
        const change=this.finish.run('launched',now,null,batch.batchId,id,key);
        if (!change.changes) throw new Error('原预约已被更新');
        return batch;
      });
    } catch (error) {
      if (signal.aborted || this.engine.shutdown.signal.aborted) return;
      const now=this.engine.clock(),current=this.byKey.get(id,key);
      if (current?.status!=='scheduled') return;
      const outcome=this.pendingOutcome(current,now);
      if (outcome) this.settlePending(current,outcome,now);
      else if (error?.status===401 || error?.status===403) this.finish.run('invalidated',now,'最新权限未核实本批关停户，请人工复核',null,id,key);
      else if ([400,404,409].includes(error?.status)) this.finish.run('invalidated',now,error.message===tooEarly?tooEarly:changed,null,id,key);
      else this.defer.run(Math.min(Math.max(now+retryDelay,current.run_at),current.expires_at),now,'预约核对暂未完成，将在授权窗口内重试',id,key);
    }
    if (activated?.affected.length) this.ai.invalidate(activated.affected);
  }
}
