// A plan close is an independent, expiring off-only grant. M1 handoff receipts
// have no such authority and are recovered separately.
import {createHash,randomUUID} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {PlanClose} from './plan-close.mjs';
import {getPlan} from './plans.mjs';
import {ScheduledClose,initScheduledClose,scheduledCloseWindow} from './scheduled-close.mjs';
import {appendOperationEvent} from './operation-events.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const digits=(id,n=64)=>typeof id==='string' && id.length<=n && /^\d+$/u.test(id);
const validKey=k=>typeof k==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(k);
const plain=o=>o!==null && typeof o==='object' && !Array.isArray(o);
const shape=(o,keys)=>plain(o) && Object.keys(o).every(k=>keys.includes(k));
const ids=(list,n=100,len=64)=>Array.isArray(list) && list.length<=n && list.every(id=>digits(id,len)) && new Set(list).size===list.length;
const sorted=list=>[...list].sort();
const json=JSON.stringify;
const hash=v=>createHash('sha256').update(json(v)).digest('hex');
const same=(a,b)=>Array.isArray(a) && Array.isArray(b) && a.length===b.length && json(sorted(a))===json(sorted(b));
const enabled=()=>process.env.AI_OCEAN_PLAN_SHUTDOWN==='1';
const uncoveredEditions=['marketing'];
const open="('queued','running','uncertain')";
const notice='仅核实逐户确认的智擎项目。每户核实时间是历史记录；标准版单元、场外项目和交接户仍可能投放。';
const pendingReadback='已记录本户开关回读，仍有未决原指令，核实后才能结算';
const assertCompany=(plan,input)=>{if (Object.hasOwn(input,'company') && input.company!==plan.company) fail(403,'公司与本场不一致');};

export function initPlanShutdown(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_shutdowns(
    id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES delivery_plans(id),request_key TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
    generation INTEGER NOT NULL,plan_revision INTEGER NOT NULL,finished_at INTEGER,UNIQUE(plan_id,request_key)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_shutdown ON plan_shutdowns(plan_id) WHERE finished_at IS NULL;
  CREATE INDEX IF NOT EXISTS recent_plan_shutdown ON plan_shutdowns(plan_id,at DESC);
  CREATE TABLE IF NOT EXISTS plan_shutdown_members(
    close_id TEXT NOT NULL REFERENCES plan_shutdowns(id),account_id TEXT NOT NULL,sid TEXT,intent TEXT NOT NULL CHECK(intent IN ('handoff','close')),
    revision INTEGER NOT NULL,snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),sync_revision INTEGER,next_sync INTEGER NOT NULL DEFAULT 0,
    read_only INTEGER NOT NULL DEFAULT 0,revoke_kind TEXT,revoked_at INTEGER,done_at INTEGER,
    last_readback TEXT,pending_at_end TEXT,last_unlisted TEXT NOT NULL DEFAULT '[]',excluded TEXT NOT NULL DEFAULT '[]',
    outcome TEXT,verified_at INTEGER,proof TEXT CHECK(proof IS NULL OR json_valid(proof)),reason TEXT,
    PRIMARY KEY(close_id,account_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS shutdown_member_sid ON plan_shutdown_members(sid,close_id);
  CREATE INDEX IF NOT EXISTS active_shutdown_account ON plan_shutdown_members(account_id) WHERE done_at IS NULL;`);
  const columns=new Set(db.prepare('PRAGMA table_info(plan_shutdown_members)').all().map(r=>r.name));
  for (const [name,type] of [['last_readback','TEXT'],['pending_at_end','TEXT'],['last_unlisted',"TEXT NOT NULL DEFAULT '[]'"],['excluded',"TEXT NOT NULL DEFAULT '[]'"]]) {
    if (!columns.has(name)) db.exec('ALTER TABLE plan_shutdown_members ADD COLUMN '+name+' '+type);
  }
  initScheduledClose(db);
}

function normalize(data,scheduled=false) {
  const fields=['expectedRevision','digest','requestKey','expiresAt','keepReview','members','company'];
  if (scheduled) fields.push('runAt');
  if (!shape(data,fields) ||
      !validKey(data.requestKey) || typeof data.expectedRevision!=='string' || !data.expectedRevision || data.expectedRevision.length>256 ||
      typeof data.digest!=='string' || !/^[a-f\d]{64}$/u.test(data.digest) || !Number.isSafeInteger(data.expiresAt) ||
      data.expiresAt<=0 || data.expiresAt>8640000000000000 || typeof data.keepReview!=='boolean' ||
      !Array.isArray(data.members) || !data.members.length || data.members.length>100) fail(400,'请提交预览版本、清单摘要、请求编号、明确截止及逐户意图');
  const members=data.members.map(m=>{
    if (!shape(m,['accountId','intent','projectIds']) || !digits(m.accountId) || !ids(m.projectIds) ||
        !['handoff','close'].includes(m.intent) || (m.intent==='close')!==Boolean(m.projectIds.length)) fail(400,'每户须确认完整关停项目，或交接并清空关停清单');
    return {accountId:m.accountId,intent:m.intent,projectIds:sorted(m.projectIds)};
  }).sort((a,b)=>a.accountId<b.accountId?-1:1);
  if (new Set(members.map(m=>m.accountId)).size!==members.length || !members.some(m=>m.intent==='close')) fail(400,'关停须有明确的目标户且各户不能重复，纯交接请使用人工交接');
  if (scheduled && (!Number.isSafeInteger(data.runAt) || data.runAt<=0 || data.runAt>=data.expiresAt)) fail(400,'请选择早于关停授权截止的预约执行时刻');
  return {requestKey:data.requestKey,expectedRevision:data.expectedRevision,digest:data.digest,expiresAt:data.expiresAt,keepReview:data.keepReview,members,
    ...(scheduled && {runAt:data.runAt})};
}

export class PlanShutdown {
  constructor(engine) {
    this.engine=engine;this.db=engine.db;this.ai=engine.planAI;this.handoffs=new PlanClose(engine);
    const q=sql=>this.db.prepare(sql);
    this.byKey=q('SELECT * FROM plan_shutdowns WHERE plan_id=? AND request_key=?');
    this.mRows=q('SELECT * FROM plan_shutdown_members WHERE close_id=? ORDER BY account_id');
    this.mBySid=q(`SELECT m.*,b.plan_id,b.at,b.expires_at,b.finished_at,b.generation,b.plan_revision,b.payload->>'$.runAt' AS scheduled_for FROM plan_shutdown_members m
      JOIN plan_shutdowns b ON b.id=m.close_id WHERE m.sid=? AND m.close_id=? AND m.account_id=? AND b.plan_id=?`);
    this.mByAid=q('SELECT * FROM plan_shutdown_members WHERE close_id=? AND account_id=?');
    this.pending=q(`SELECT id AS operationKey,pid AS projectId,source,status FROM operations WHERE sid=? AND status IN ${open} ORDER BY rowid`);
    this.collision=q(`SELECT 1 FROM shows s JOIN operations o ON o.sid=s.id WHERE json_extract(s.config,'$.accountId')=?
      AND o.status IN ${open} AND o.id IS NOT ? AND (o.sid<>? OR o.source<>'close' OR o.status IN ('running','uncertain')) LIMIT 1`);
    this.scheduled=new ScheduledClose(this,data=>normalize(data,true),enabled);
  }
  active(id) {return !!this.db.prepare('SELECT 1 FROM plan_shutdowns WHERE plan_id=? AND finished_at IS NULL').get(id) || !!this.handoffs.releasing.get(id);}
  accountActive(id) {return !!this.db.prepare('SELECT 1 FROM plan_shutdown_members WHERE account_id=? AND done_at IS NULL').get(id) ||
    !!this.db.prepare(`SELECT 1 FROM plan_close_members m JOIN plan_closes c ON c.id=m.close_id JOIN shows s ON s.id=m.sid
      LEFT JOIN plan_handoff_releases r ON r.close_id=m.close_id AND r.account_id=m.account_id
      WHERE c.finished_at IS NULL AND m.account_id=? AND s.config->>'$.planAiMember'=1 AND r.confirmed_at IS NULL LIMIT 1`).get(id);}
  member(s) {return s?.shutdownId?this.mBySid.get(s.id,s.shutdownId,s.accountId,s.planId):null;}
  batch(id,key) {
    const plan=this.ai.need(id);
    if (!validKey(key)) fail(400,'关停批次编号格式无效');
    const row=this.byKey.get(plan.id,key);if (!row) fail(404,'本排期没有此关停批次');
    return row;
  }
  async preview(id,{signal=this.engine.shutdown.signal}={}) {
    signal.throwIfAborted();
    const plan=this.ai.need(id),ctx=this.ai.contexts([plan]).get(plan.id),now=this.engine.clock(),out=new Map();
    const observations=new Map(this.handoffs.members(plan,ctx,now).map(m=>[m.accountId,m]));
    const queue=plan.accountIds.values();
    const read=async()=>{
      for (const accountId of queue) {
        const s=ctx.shows.get(accountId),owns=s?.planAiMember===true && s.planId===plan.id && s.accountId===accountId;
        const projectIds=sorted(s?.automaticProjectIds??s?.projectIds??[]),ob=observations.get(accountId);
        let reason=null,ledgerProjectIds=null,inventoryRevision=null;
        if (!owns || s.sampleSource==='api') reason='本户无运行中的本场智擎管理清单，可交接人工';
        else {
          try {
            const inv=await this.engine.ledger.inventory(s,signal);
            if (inv?.accountId===accountId && Number.isSafeInteger(inv.revision) && inv.revision>0 && plain(inv.projectLimitsFen) &&
                ids(Object.keys(inv.projectLimitsFen),5000,180)) {
              ledgerProjectIds=sorted(Object.keys(inv.projectLimitsFen));inventoryRevision=inv.revision;
            }
          } catch { /* A failed local inventory read never grants a close. */ }
          if (!projectIds.length) reason='本户当前零项目，不计入已核实关停';
          else if (ledgerProjectIds===null) reason='未取得本场账本登记，请核实后再关停';
          else if (!ids(projectIds) || !same(projectIds,s.projectIds) || !same(projectIds,ledgerProjectIds)) reason='当前清单与账本历史登记不一致，请逐项人工核实';
        }
        out.set(accountId,{accountId,sid:s?.id??null,sessionRevision:s?.revision??null,projectIds,ledgerProjectIds,inventoryRevision,
          canClose:!reason && enabled(),reason:reason??(!enabled()?'服务尚未独立放行整场关停':null),
          lockedProjectIds:sorted(ob?.lockedProjectIds??[]),outOfScopeProjectIds:ob?.outOfScopeProjectIds??[],
          enabledProjectIds:ob?.enabledProjectIds??[],enabledUnitIds:ob?.enabledUnitIds??[],projects:ob?.projects??[],units:ob?.units??[],
          asOf:ob?.asOf??null,pending:ob?.pending??[],pendingCount:ob?.pendingCount??0,pendingTruncated:!!ob?.pendingTruncated,uncoveredEditions,blocked:s?.blocked??null});
      }
    };
    await Promise.all(Array.from({length:Math.min(3,plan.accountIds.length)},read));
    signal.throwIfAborted();
    const after=this.ai.need(id),current=this.ai.contexts([after]).get(after.id);
    if (current.summary.revision!==ctx.summary.revision) fail(409,'清单读取期间排期或授权已变化，请刷新');
    const members=sorted(plan.accountIds).map(a=>out.get(a));
    const digest=hash([plan.company,plan.id,ctx.summary.revision,members.map(m=>[m.accountId,m.sid,m.sessionRevision,m.projectIds,m.ledgerProjectIds,m.inventoryRevision,m.lockedProjectIds])]);
    const latest=this.db.prepare('SELECT id,request_key AS requestKey,finished_at AS finishedAt FROM plan_shutdowns WHERE plan_id=? ORDER BY at DESC,rowid DESC LIMIT 1').get(plan.id)??null;
    return {planId:plan.id,revision:ctx.summary.revision,digest,asOf:now,enabled:enabled(),members,latest,notice,
      scheduling:this.scheduled.preview(after,current,members)};
  }
  detail(id,key) {
    return this.describe(this.batch(id,key));
  }
  describe(row) {
    const now=this.engine.clock(),members=this.mRows.all(row.id).map(m=>{
      const cfg=JSON.parse(m.snapshot),s=m.sid && this.engine.row(m.sid);
      const live=s && m.done_at===null,frozen=cfg.pending??[];
      const outstanding=this.handoffs.pending.all(row.plan_id,m.account_id),keyOf=o=>json([o.sid,o.queue,o.operationKey]);
      const frozenKeys=new Set(frozen.map(keyOf)),pending=outstanding.filter(o=>o.sid===m.sid || frozenKeys.has(keyOf(o)));
      const blockers=m.done_at===null?this.blockers(m):[];
      const {unlisted,excluded}=this.ownership(m,live?s:null);
      const status=m.outcome??(m.revoke_kind?'releasing':m.intent==='handoff'?'ending':m.sync_revision!==null?'draining':
        now>=row.expires_at?'expired':s?.blocked || pending.some(x=>x.status==='uncertain')?'blocked':'closing');
      return {...cfg,intent:m.intent,accountId:m.account_id,sid:m.sid,status,reason:s?.blocked??m.reason??null,
        revokedAt:m.revoked_at,revocation:m.revoke_kind,verifiedAt:m.verified_at,readOnly:!!m.read_only,pending,
        pendingCount:outstanding.length>200?null:pending.length,pendingTruncated:outstanding.length>200,pendingCountAtSubmit:frozen.length,pendingAtSubmit:frozen,pendingAtEnd:m.pending_at_end?JSON.parse(m.pending_at_end):null,blockers,unlistedProjectIds:unlisted,excludedProjectIds:excluded,lastReadback:m.last_readback?JSON.parse(m.last_readback):null,proof:m.proof?JSON.parse(m.proof):null};
    });
    const targets=members.filter(m=>m.intent==='close'),verified=!!targets.length && targets.every(m=>m.status==='verified');
    const status=row.finished_at===null?'processing':verified?'verified':'partial';
    return {planId:row.plan_id,id:row.id,requestKey:row.request_key,at:row.at,expiresAt:row.expires_at,status,finishedAt:row.finished_at,
      verifiedStopped:verified,currentAllOff:null,notice,members};
  }
  blockers(m) {
    const a=m.account_id;
    return [...this.db.prepare(`SELECT o.id AS operationKey,o.pid AS projectId,o.sid,o.source,o.status,'switch' AS queue,'projectSwitch' AS kind,
      s.config->>'$.planId' AS planId FROM shows s JOIN operations o ON o.sid=s.id WHERE s.config->>'$.accountId'=? AND o.status IN ${open}
      AND (o.sid IS NOT ? OR o.source<>'close' OR o.status IN ('running','uncertain')) ORDER BY o.at DESC LIMIT 201`).all(a,m.sid),
      ...this.db.prepare(`SELECT request_key AS operationKey,project_id AS projectId,sid,source,status,'managed' AS queue,kind,plan_id AS planId
        FROM managed_actions WHERE account_id=? AND status IN ${open}`).all(a)];
  }
  hasUnsettled(m) {
    return !!(this.pending.get(m.sid) || this.collision.get(m.account_id,null,m.sid) ||
      this.engine.managedActions?.accountConflict(m.account_id));
  }
  skipQueued(sid,reason,source=null) {
    for (const op of this.db.prepare("SELECT id FROM operations WHERE sid=? AND status='queued' AND (? IS NULL OR source=?)").all(sid,source,source)) {
      this.db.prepare("UPDATE operations SET status='skipped',note=? WHERE id=?").run(reason,op.id);
      appendOperationEvent(this.db,op.id,this.engine.clock(),'result','skipped',reason);
    }
  }
  async checkCloseAccounts(cmd,signal) {
    if (typeof this.engine.checkAccounts!=='function') fail(403,'无法核实关停户的公司归属');
    signal.throwIfAborted();
    if (await this.engine.checkAccounts(cmd.members.filter(m=>m.intent==='close').map(m=>m.accountId),{signal,fresh:true})===false)
      fail(403,'最新目录未确认本批关停户的公司归属');
    signal.throwIfAborted();
  }
  confirmView(plan,ctx,cmd,view,now) {
    this.ai.assertRevision(ctx,cmd);
    if (view.digest!==cmd.digest || view.revision!==cmd.expectedRevision || !enabled() || now>=cmd.expiresAt) fail(409,'确认范围、放行状态或授权截止已变化，请刷新重核');
    if (this.active(plan.id)) fail(409,'本场已有进行中的关停或交接，请查看原批次');
    if (!same(plan.accountIds,cmd.members.map(x=>x.accountId))) fail(409,'必须逐户确认本排期全部绑定户');
    const preview=new Map(view.members.map(m=>[m.accountId,m]));
    for (const m of cmd.members) if (m.intent==='close') {
      const seen=preview.get(m.accountId),s=ctx.shows.get(m.accountId);
      if (!s?.planAiMember || !seen?.canClose || !same(m.projectIds,seen.ledgerProjectIds) || !same(m.projectIds,s.projectIds) ||
          !same(m.projectIds,s.automaticProjectIds??s.projectIds)) fail(409,'户 '+m.accountId+' 的确认范围与当前清单或历史登记不一致');
    }
    return preview;
  }
  activateConfirmed(plan,ctx,cmd,view,now) {
    if (!this.db.isTransaction) throw new Error('关停批次必须在确认事务中登记');
    const preview=this.confirmView(plan,ctx,cmd,view,now),scheduled=cmd.runAt!==undefined;
    const handoff=new Map(ctx.shows),batchId=randomUUID();
    for (const m of cmd.members) if (m.intent==='close') handoff.delete(m.accountId);
    const pendingAtSubmit=new Map(cmd.members.map(({accountId})=>[accountId,this.handoffs.pending.freeze(plan.id,accountId)]));
    this.db.prepare('INSERT INTO plan_shutdowns(id,plan_id,request_key,payload,at,expires_at,generation,plan_revision) VALUES(?,?,?,?,?,?,?,?)')
      .run(batchId,plan.id,cmd.requestKey,json(cmd),now,cmd.expiresAt,ctx.generation+1,plan.revision);
    // Release normal work on handoff accounts. Status 'closing' fences it on the other
    // accounts. Scheduled targets retain their mode so an ordinary AI withdrawal also stops this batch.
    const affected=this.ai.releaseMembers({...ctx,shows:handoff},{keepReview:cmd.keepReview,reason:'整场收场已撤回普通托管权限'});
    for (const m of cmd.members) {
      const s=ctx.shows.get(m.accountId),seen=preview.get(m.accountId),owned=s?.planAiMember===true;
      const why='独立收场授权已替换普通调控，原未决须按原键核对';
      if (m.intent==='close') {
        const changed=this.db.prepare(`UPDATE shows SET status='closing',mode=?,revision=revision+1,
          config=json_patch(config,?),handback=0,unlisted='[]',stop_scope='[]'
          WHERE id=? AND status='running' AND revision=?`).run(scheduled?'auto':'observe',
            json({aiOff:!scheduled && !(cmd.keepReview && s.reviewConsent),aiOffRevision:s.revision+1,shareHistory:false}),s.id,s.revision);
        if (!changed.changes) fail(409,'本户托管授权已更新，请重新核对关停清单');
        this.db.prepare("UPDATE samples SET analysis='skipped',note=? WHERE sid=? AND analysis IN ('pending','running')").run(why,s.id);
        if (!cmd.keepReview) this.engine.reviews.cancel(s.id);
        affected.push(s.id);
      }
      if (owned) {
        this.db.prepare("UPDATE shows SET config=json_set(json_remove(config,'$.manualRevision'),'$.shutdownId',?) WHERE id=?").run(batchId,s.id);
        this.skipQueued(s.id,why);
      }
      const pending=pendingAtSubmit.get(m.accountId);
      // Missing or independent members carry no batch rights. Their standalone monitors stay live.
      const snapshot={...seen,pending,pendingCount:pending.length,pendingTruncated:false,registeredProjectIds:seen.projectIds,projectIds:m.projectIds};
      this.db.prepare(`INSERT INTO plan_shutdown_members(close_id,account_id,sid,intent,revision,snapshot,sync_revision,done_at,outcome,reason)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(batchId,m.accountId,s?.id??null,m.intent,owned?s.revision+1:0,json(snapshot),
          owned?s.revision:null,owned?null:now,owned?null:'handedOff',seen.reason);
    }
    return {batchId,affected};
  }
  async submit(id,data) {
    const plan=this.ai.need(id);if (plain(data)) assertCompany(plan,data);
    const cmd=normalize(data),payload=json(cmd),key=cmd.requestKey;
    const replay=()=>{
      const sameKey=this.byKey.get(plan.id,key);
      if (this.scheduled.byKey.get(plan.id,key)) fail(409,'该编号已用于预约关停，请按原预约键查询');
      if (!sameKey && this.handoffs.byKey.get(plan.id,key)) fail(409,'该编号已用于不能改动广告的人工交接');
      if (sameKey && sameKey.payload!==payload) fail(409,'同一关停请求编号已用于其他确认内容');
      return !!sameKey;
    };
    if (replay()) return this.detail(id,key);
    if (!enabled()) fail(409,'服务尚未独立放行整场关停');
    let view;
    try {
      const signal=this.engine.shutdown.signal;
      await this.checkCloseAccounts(cmd,signal);
      if (!replay()) view=await this.preview(id,{signal});
    } catch (err) {if (!replay()) throw err;}
    let affected=[];
    transaction(this.db,()=>{
      if (replay()) return;
      const current=this.ai.need(id),ctx=this.ai.contexts([current]).get(current.id),now=this.engine.clock();
      ({affected}=this.activateConfirmed(current,ctx,cmd,view,now));
    });
    if (affected.length) this.ai.invalidate(affected);
    return this.detail(id,key);
  }
  closeGrant(s) {
    const m=this.member(s);
    if (!m || m.intent!=='close') return null;
    const frozen=JSON.parse(m.snapshot);
    return {closeId:m.close_id,revision:m.revision,accountId:m.account_id,projectIds:frozen.projectIds,inventoryRevision:frozen.inventoryRevision,expiresAt:m.expires_at};
  }
  scheduledModeValid(s,m,now) {
    if (m.scheduled_for===null) return true;
    const plan=getPlan(this.db,m.plan_id);
    if (!plan || plan.revision!==m.plan_revision || !plan.accountIds.includes(m.account_id) || !this.scheduled.isManaged(plan,s)) return false;
    const window=scheduledCloseWindow(plan,s);
    return !!window && Number.isSafeInteger(m.scheduled_for) && m.scheduled_for>=window.earliestAt &&
      m.at>=m.scheduled_for && now>=m.at && m.expires_at<=window.expiresBy && now<m.expires_at;
  }
  readOnly(s) {
    if (!s?.shutdownId) return false;
    const m=this.member(s),now=this.engine.clock();
    return !m || m.intent!=='close' || !!m.read_only || m.done_at!==null || m.revoked_at!==null || m.sync_revision!==null ||
      !enabled() || now>=m.expires_at || !this.scheduledModeValid(s,m,now);
  }
  permission(s,op,now=this.engine.clock()) {
    const deny=reason=>({allowed:false,reason,expiresAt:null,closeGrant:null});
    const m=this.member(s),live=m && this.engine.need(s.id),grant=m && this.closeGrant(s);
    if (!grant || !live || !live.planAiMember || live.shutdownId!==m.close_id || live.accountId!==m.account_id || live.planId!==m.plan_id ||
        !enabled() || this.engine.shutdown.signal.aborted || live.status!=='closing' || live.blocked || m.done_at!==null ||
        m.finished_at!==null || m.revoked_at!==null || m.read_only || m.sync_revision!==null) return deny('本户没有可派发的独立关停许可');
    if (!Number.isSafeInteger(now) || now<m.at || now>=m.expires_at) return deny('本批独立关停授权已到期或系统时间已回拨');
    if (!this.scheduledModeValid(live,m,now)) return deny('本场托管或预约有效窗口已变化，不能派发预约关停');
    const plan=this.ai.need(m.plan_id),gen=this.db.prepare('SELECT generation FROM live_plan_ai WHERE plan_id=?').get(plan.id)?.generation;
    if (plan.revision!==m.plan_revision || !plan.accountIds.includes(m.account_id) || gen!==m.generation ||
        live.revision!==m.revision || s.revision!==m.revision || op.rev!==m.revision || op.sid!==s.id ||
        op.source!=='close' || ![false,0].includes(op.desired) || !grant.projectIds.includes(op.pid) ||
        !same(live.projectIds,grant.projectIds) || !same(live.automaticProjectIds??live.projectIds,grant.projectIds))
      return deny('当前户、项目、仅关方向或版本与冻结清单不一致');
    if (this.collision.get(m.account_id,op.id??null,m.sid) || this.engine.managedActions?.accountConflict(m.account_id))
      return deny('本户还有未决操作，请先按原键复核');
    return {allowed:true,reason:'已核对本批户、项目、版本和仅关截止',expiresAt:m.expires_at,closeGrant:grant};
  }
  async syncRevocation(s,m,signal) {
    if (m.sync_revision===null) return true;
    // Invalidate the Python version before waiting for an already-delivered
    // browser permit. A crash can repeat the cutoff, never rearm the old version.
    try {
      const result=await this.engine.ledger.revokeManaged({id:s.id,revision:m.sync_revision,
        ...(m.intent==='close' && (m.revoked_at!==null || m.read_only) && m.sync_revision>=m.revision && {closeId:m.close_id})},signal);
      if (!Number.isSafeInteger(result?.revokedThrough) || result.revokedThrough<m.sync_revision) throw new Error('未取得账本撤权版本回执');
      await this.engine.waitForRevokedSubmission(s.accountId);
      this.db.prepare(`UPDATE plan_shutdown_members SET sync_revision=NULL,next_sync=0,reason=CASE WHEN revoked_at IS NULL THEN NULL ELSE reason END
        WHERE close_id=? AND account_id=? AND sync_revision=? AND done_at IS NULL`).run(m.close_id,m.account_id,m.sync_revision);
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      this.db.prepare(`UPDATE plan_shutdown_members SET reason=?,next_sync=? WHERE close_id=? AND account_id=? AND sync_revision=? AND done_at IS NULL`)
        .run('账本撤权或在途许可仍待核。'+String(error?.message??error).slice(0,260),this.engine.clock()+10000,m.close_id,m.account_id,m.sync_revision);
      return false;
    }
  }
  retire(m,kind,detail) {
    if (m.done_at!==null || m.intent!=='close' || m.revoked_at!==null) return false;
    const s=this.engine.need(m.sid);
    if (s.shutdownId!==m.close_id || s.accountId!==m.account_id || s.status!=='closing') fail(409,'场次与原关停批次不一致，请保留原键核实');
    const now=this.engine.clock(),reason=detail??(kind==='expired'?'独立关停授权已到期，停止新点击':kind==='revoked'?'运营已撤销本户本批仅关授权':'运营已转交人工');
    this.db.prepare(`UPDATE plan_shutdown_members SET revoked_at=?,revoke_kind=?,sync_revision=revision,next_sync=0,reason=?,read_only=1
      WHERE close_id=? AND account_id=?`).run(now,kind,reason,m.close_id,m.account_id);
    this.db.prepare(`UPDATE shows SET status='ending',mode='observe',revision=revision+1,blocked=NULL,handback=0,
      config=json_remove(config,'$.manualRevision') WHERE id=? AND revision=?`).run(s.id,s.revision);
    this.saveOwnership(s);this.skipQueued(s.id,reason);return true;
  }
  async beforeWorker(s,signal) {
    if (!s?.shutdownId) return false;
    const m=this.member(s);
    if (!m) {if (!s.blocked) this.engine.block(s,new Error('原关停清单缺失，请人工核实'));return true;}
    const live=this.engine.need(s.id);
    if (s.revision!==live.revision || s.status!==live.status) return true;
    if (m.done_at!==null) return false;
    const now=this.engine.clock();
    const expired=now>=m.expires_at || now<m.at;
    const lostMode=m.intent==='close' && !this.scheduledModeValid(live,m,now);
    if (m.intent==='close' && !m.revoke_kind && (!enabled() || expired || lostMode)) {
      const reason=!expired && lostMode?'本场托管或预约有效窗口已变化，停止新关停点击':undefined;
      if (transaction(this.db,()=>this.retire(m,enabled() && expired?'expired':'revoked',reason))) this.ai.invalidate([s.id]);
      await this.syncRevocation(this.engine.need(s.id),this.member(s),signal);
      return true;
    }
    if (m.sync_revision!==null) {
      if (m.next_sync<=now) await this.syncRevocation(s,m,signal);
      return true;
    }
    if (s.status==='closing') {
      // An unresolved older operation blocks new closes, but must not starve its
      // own read-only restart/reconcile path (including a blocked live session).
      const replay=this.db.prepare(`SELECT o.* FROM operations o JOIN shows q ON q.id=o.sid WHERE q.config->>'$.accountId'=?
        AND o.status='uncertain' AND o.recovery IN (1,2) ORDER BY o.rowid LIMIT 1`).get(s.accountId);
      if (replay) {await this.engine.execute(replay,signal);return true;}
      if (this.engine.managedActions?.accountConflict(m.account_id)) {
        const worked=await this.engine.managedActions.workerStep(signal,{accountId:m.account_id,reconcileOnly:true});
        if (worked || !m.read_only || this.engine.need(s.id).revision!==s.revision) return true;
      }
      // In read-only mode a pending receipt still blocks settlement, but an
      // independent sweep can show which projects are still running.
      if (!m.read_only && this.collision.get(m.account_id,null,m.sid)) return true;
      if (s.blocked===pendingReadback && !this.hasUnsettled(m)) {
        this.db.prepare("UPDATE shows SET blocked=NULL WHERE id=? AND status='closing' AND revision=? AND blocked=?")
          .run(s.id,s.revision,pendingReadback);
        return true;
      }
      // The immutable version is also checked by Python when authorizing,
      // consuming and settling. Catch a changed inventory before enqueue.
      if (!m.read_only && !s.blocked) {
        const inv=await this.engine.ledger.inventory(s,signal),freeze=this.closeGrant(s);
        if (this.engine.need(s.id).revision!==s.revision) return true;
        if (!inv || inv.accountId!==s.accountId || inv.revision!==freeze.inventoryRevision ||
            !plain(inv.projectLimitsFen) || !same(Object.keys(inv.projectLimitsFen),freeze.projectIds)) {
          this.engine.block(s,new Error('关停清单或账本盘点版本已变化，请按原批次核实或交接人工'));return true;
        }
      }
    }
    return false;
  }
  operator(id,key,data,allowed,optionalAccount=false) {
    const b=this.batch(id,key);
    if (!shape(data,[...allowed,'company']) || !(optionalAccount && !Object.hasOwn(data,'accountId')) && !digits(data.accountId)) fail(400,'请指定批次内的完整户号及本操作所需字段');
    assertCompany(this.ai.need(id),data);
    const m=data.accountId?this.mByAid.get(b.id,data.accountId):null;
    if (data.accountId && !m) fail(404,'原关停批次没有此户');
    return {b,m};
  }
  async withdraw(id,key,data,kind) {
    const {b,m}=this.operator(id,key,data,['accountId'],kind==='revoked');
    const ids=transaction(this.db,()=> (m?[m]:this.mRows.all(b.id)).filter(row=>this.retire(row,kind)).map(row=>row.sid));
    if (ids.length) this.ai.invalidate(ids);
    // Re-playing a withdrawal also retries its outstanding ledger acknowledgement.
    for (const row of (m?[this.mByAid.get(b.id,m.account_id)]:this.mRows.all(b.id))) if (row.intent==='close' && row.revoked_at!==null && row.sync_revision!==null)
      await this.syncRevocation(this.engine.need(row.sid),row,this.engine.shutdown.signal);
    return this.detail(id,key);
  }
  revoke(id,key,data) {return this.withdraw(id,key,data,'revoked');}
  handoff(id,key,data) {return this.withdraw(id,key,data,'handedOff');}
  async recheck(id,key,data) {
    const {m,b}=this.operator(id,key,data,['accountId','operationKey','queue','stopDispatch']);
    if (Object.hasOwn(data,'stopDispatch') && data.stopDispatch!==true ||
        Object.hasOwn(data,'queue') && !['switch','managed'].includes(data.queue)) fail(400,'复核确认或原指令队列无效');
    if (Object.hasOwn(data,'operationKey')) {
      if (typeof data.operationKey!=='string' || !data.operationKey.length || data.operationKey.length>256 || data.stopDispatch) fail(400,'未决指令编号或复核范围无效');
      const bound=this.db.prepare(`SELECT o.sid,o.status FROM operations o JOIN shows s ON s.id=o.sid
        WHERE o.id=? AND s.config->>'$.accountId'=? AND s.config->>'$.planId'=?`).get(data.operationKey,m.account_id,b.plan_id);
      const managed=this.db.prepare('SELECT sid,status FROM managed_actions WHERE plan_id=? AND request_key=? AND account_id=?').get(b.plan_id,data.operationKey,m.account_id);
      if (managed && bound && !data.queue) fail(409,'两个队列均有此编号，请明确原指令队列');
      const typed=data.queue==='managed' || !data.queue && !!managed,op=typed?managed:bound;
      if (!op) fail(404,'本排期和本户没有此原指令');
      const original=JSON.parse(m.snapshot).pending??[];
      if (op.sid!==m.sid && !original.some(p=>p.sid===op.sid && p.queue===(typed?'managed':'switch') && p.operationKey===data.operationKey)) fail(404,'不是本批冻结的未决原指令');
      if (op.status==='uncertain') {
        if (typed) this.engine.managedActions.reconcile(b.plan_id,data.operationKey);
        else this.engine.reconcile({sessionId:op.sid,key:data.operationKey});
      } else if (['queued','running'].includes(op.status)) fail(409,'该指令尚在处理中，请查看原收据');
    } else if (m.done_at===null && m.sid) {
      const s=this.engine.need(m.sid);
      if (s.shutdownId!==m.close_id) fail(409,'未能核对本户冻结场次');
      if (s.status==='ending') {
        // Only the local ledger settlement is retried. No browser or write grant
        // is restored, including for the original handoff-only members.
        this.db.prepare("UPDATE shows SET blocked=NULL,handback=0 WHERE id=? AND status='ending' AND revision=?").run(s.id,s.revision);
        if (m.sync_revision!==null) await this.syncRevocation(s,m,this.engine.shutdown.signal);
      } else if (s.status==='closing') {
        if (!m.read_only && data.stopDispatch!==true) fail(409,'全量只读核验会停止本批本户之后的新点击，请明确确认');
        transaction(this.db,()=>{
          if (!m.read_only) this.db.prepare('UPDATE plan_shutdown_members SET read_only=1,sync_revision=revision,next_sync=0 WHERE close_id=? AND account_id=?').run(m.close_id,m.account_id);
          this.skipQueued(s.id,'运营确认仅回读，不再派发本批新点击','close');
          this.db.prepare("UPDATE shows SET blocked=NULL,handback=0 WHERE id=? AND unlisted='[]'").run(s.id);
        });
        this.engine.invalidateSwitches();
        const active=this.member(s);if (active.sync_revision!==null) await this.syncRevocation(s,active,this.engine.shutdown.signal);
      }
    }
    return this.detail(id,key);
  }
  scope(id,key,data) {
    const {m}=this.operator(id,key,data,['accountId','otherProjectIds']);
    if (!ids(data.otherProjectIds,5000,180) || !data.otherProjectIds.length) fail(400,'请逐项列出本次实读待核的场外项目');
    transaction(this.db,()=>{
      if (!m.sid || m.intent!=='close') fail(409,'此户没有本批关停清单');
      const s=this.engine.need(m.sid),row=this.engine.row(s.id),listed=JSON.parse(m.snapshot).projectIds,previous=JSON.parse(row.stop_scope);
      if (data.otherProjectIds.some(p=>listed.includes(p))) fail(409,'本批目标不能确认为场外项目');
      if (s.shutdownId===m.close_id && data.otherProjectIds.every(p=>previous.includes(p))) return;
      if (s.shutdownId!==m.close_id || m.done_at!==null || m.revoked_at!==null || s.status!=='closing' || !s.blocked || !same(data.otherProjectIds,this.ownership(m,row).unlisted))
        fail(409,'请按原批次核对此次全量回读列出的每个场外项目');
      this.db.prepare("UPDATE shows SET stop_scope=?,unlisted='[]',blocked=NULL,handback=0 WHERE id=?")
        .run(json(sorted(new Set([...previous,...data.otherProjectIds]))),s.id);
      this.db.prepare('UPDATE plan_shutdown_members SET read_only=1,sync_revision=revision,next_sync=0 WHERE close_id=? AND account_id=?').run(m.close_id,m.account_id);
      this.saveOwnership(s);
      this.skipQueued(s.id,'场外归属已核对，仅继续全量回读','close');
    });
    return this.detail(id,key);
  }
  ownership(m,row) {
    const excluded=sorted(new Set([...JSON.parse(m.excluded),...(row?JSON.parse(row.stop_scope):[])])),known=new Set(excluded);
    const unlisted=sorted(new Set([...JSON.parse(m.last_unlisted),...(row?JSON.parse(row.unlisted):[])])).filter(id=>!known.has(id));
    return {unlisted,excluded};
  }
  saveOwnership(s) {
    const m=this.member(s),{unlisted,excluded}=this.ownership(m,this.engine.row(s.id));
    this.db.prepare('UPDATE plan_shutdown_members SET last_unlisted=?,excluded=? WHERE close_id=? AND account_id=? AND done_at IS NULL')
      .run(json(unlisted),json(excluded),s.shutdownId,s.accountId);
  }
  recordReadback(s,packet) {
    const m=this.member(s),grant=this.closeGrant(s),now=this.engine.clock(),at=Date.parse(packet?.capturedAt);
    if (!m || m.done_at!==null || m.sync_revision!==null || m.intent!=='close' ||
        s.status!=='closing' || this.engine.need(s.id).revision!==s.revision) return false;
    if (packet?.accountId!==s.accountId || packet.revision!==grant.inventoryRevision || !Number.isSafeInteger(at) || at<m.at || at>now ||
        typeof packet.complete!=='boolean' || !ids(packet.unlistedProjectIds??[],5000,180) || !Array.isArray(packet.projects) ||
        (packet.complete && packet.unlistedProjectIds?.length) || !ids(packet.projects.map(p=>p?.id)) || !packet.projects.every(p=>grant.projectIds.includes(p.id) && ['on','off','unknown'].includes(p.switch)) ||
        (packet.unlistedProjectIds??[]).some(p=>grant.projectIds.includes(p))) fail(409,'本次停投回读范围、版本或时间与冻结清单不符');
    const stored={accountId:s.accountId,revision:packet.revision,capturedAt:packet.capturedAt,complete:packet.complete,
      projects:packet.projects.map(({id,switch:state})=>({id,switch:state})),unlistedProjectIds:packet.unlistedProjectIds??[]};
    if (m.last_readback && Date.parse(JSON.parse(m.last_readback).capturedAt)>at) fail(409,'关停回读时间早于该户已有证明');
    const prior=this.ownership(m,this.engine.row(s.id)),excluded=new Set(prior.excluded),current=new Set(stored.unlistedProjectIds);
    const unlisted=sorted(new Set([...prior.unlisted,...current])).filter(id=>!excluded.has(id)),needsScope=prior.unlisted.some(id=>!current.has(id));
    const readyForLedger=transaction(this.db,()=>{
      const pending=this.hasUnsettled(m);
      this.db.prepare('UPDATE plan_shutdown_members SET last_readback=?,last_unlisted=? WHERE close_id=? AND account_id=?')
        .run(json(stored),json(unlisted),m.close_id,m.account_id);
      if (needsScope || pending) {
        const reason=unlisted.length?'仍有场外项目未确认归属，请逐项核对':pendingReadback;
        this.db.prepare("UPDATE shows SET unlisted=?,blocked=? WHERE id=? AND status='closing' AND revision=?")
          .run(json(unlisted),reason,s.id,s.revision);
      }
      return !pending;
    });
    // A later sweep can stop seeing a zero-spend project. Its absence is not
    // an ownership decision and cannot be sent on to Python as a complete proof.
    if (needsScope) fail(409,'先前观察到的场外项目尚未确认归属');
    return readyForLedger;
  }
  recordEnd(s,result) {
    if (!s?.shutdownId) return true;
    const m=this.member(s),live=this.engine.need(s.id);
    if (!m || m.done_at!==null || m.sync_revision!==null || live.shutdownId!==m.close_id ||
        live.status!==s.status || live.revision!==s.revision) return false;
    const now=this.engine.clock(),snapshot=JSON.parse(m.snapshot);
    let outcome=m.revoke_kind??'handedOff',verifiedAt=null,proof=null;
    if (result?.outcome==='verified_stopped') {
      const a=result.accounts?.length===1 && result.accounts[0],at=Date.parse(a?.readbackAt);
      if (this.ownership(m,this.engine.row(s.id)).unlisted.length) fail(409,'仍有场外项目未确认归属，不得确认为已关停');
      const issued=this.db.prepare(`SELECT max(e.at) AS at FROM operations o JOIN operation_events e ON e.operation_id=o.id
        WHERE o.sid=? AND e.phase IN ('dispatched','browser') AND e.status IN ('dispatched','clicked')`).get(s.id).at;
      if (m.intent!=='close' || result.platformStopVerified!==true || !Array.isArray(result.pendingActions) || result.pendingActions.length ||
          !a || a.accountId!==m.account_id || a.revision!==snapshot.inventoryRevision || a.verified!==true || a.completeReadback!==true ||
          a.freshReadback!==true || a.readbackAfterActions!==true || !Number.isSafeInteger(at) || at<m.at || at>now ||
          (issued!==null && at<=issued) || !Array.isArray(a.pendingProjectIds) || a.pendingProjectIds.length ||
          !Array.isArray(a.unlistedProjectIds) || a.unlistedProjectIds.length || !plain(a.projectSwitches) ||
          !same(Object.keys(a.projectSwitches),snapshot.projectIds) || a.projectCount!==snapshot.projectIds.length ||
          !Object.values(a.projectSwitches).every(x=>x==='off') || this.hasUnsettled(m)) fail(409,'缺少晚于实际操作的完整逐户关停证明，或仍有未决收据');
      verifiedAt=at;outcome='verified';
      proof={accountId:m.account_id,revision:a.revision,projectSwitches:a.projectSwitches,readbackAt:a.readbackAt,
        completeReadback:true,readbackAfterActions:true,evidence:typeof a.evidence==='string'?a.evidence.slice(0,1000):null};
    } else if (!['handed_off','readonly'].includes(result?.outcome)) fail(409,'账本没有可确认的终态');
    transaction(this.db,()=>{
      this.saveOwnership(s);
      this.db.prepare(`UPDATE plan_shutdown_members SET done_at=?,outcome=?,verified_at=?,proof=?,pending_at_end=?,sync_revision=NULL
        WHERE close_id=? AND account_id=?`).run(now,outcome,verifiedAt,proof?json(proof):null,json(this.handoffs.pending.freeze(m.plan_id,m.account_id)),m.close_id,m.account_id);
      this.db.prepare(`UPDATE plan_shutdowns SET finished_at=max(at,?) WHERE id=? AND finished_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM plan_shutdown_members WHERE close_id=? AND done_at IS NULL)`).run(now,m.close_id,m.close_id);
    });
    return true;
  }
}
