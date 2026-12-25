import {createHash} from 'node:crypto';
import {buildPlanInsights} from './plan-insights.mjs';
import {getPlan} from './plans.mjs';
import {readTransaction,transaction} from '../runtime/transaction.mjs';
import {count,describe,judgmentsForPhase,phases,readBusinessEvidence} from './business-evidence.mjs';
import {permittedBusinessText} from './business-privacy.mjs';

const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const bases=['platformAttributedPaid','merchantOrders'];
const hash=s=>createHash('sha256').update(s).digest('hex');
const num=n=>typeof n==='string' && /^\d{1,16}$/u.test(n)?Number(n):n;
function fields(obj,list) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj) || Object.keys(obj).some(k=>!list.includes(k)))fail('经营查询参数无效');
}
export function initBusinessFeedback(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS business_reviews (
    seq INTEGER PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES delivery_plans(id),revision INTEGER NOT NULL,
    anchor TEXT NOT NULL,goal TEXT NOT NULL,ends_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,
    digest TEXT NOT NULL,document TEXT NOT NULL,UNIQUE(plan_id,revision)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS business_reviews_lookup ON business_reviews(anchor,goal,ends_at DESC,plan_id,revision DESC);
  CREATE TABLE IF NOT EXISTS business_archive_keys (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id),request_key TEXT NOT NULL,seq INTEGER NOT NULL REFERENCES business_reviews(seq),
    PRIMARY KEY(plan_id,request_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS business_openings (
    sid TEXT PRIMARY KEY REFERENCES shows(id),plan_id TEXT NOT NULL REFERENCES delivery_plans(id),
    account_id TEXT NOT NULL,opened_at INTEGER NOT NULL,max_seq INTEGER NOT NULL,plan TEXT NOT NULL,goal TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS business_openings_plan ON business_openings(plan_id,opened_at);
  CREATE TRIGGER IF NOT EXISTS business_on_open AFTER INSERT ON shows
    WHEN NEW.config->>'$.planId' IS NOT NULL BEGIN
    INSERT INTO business_openings
      SELECT NEW.id,p.id,NEW.config->>'$.accountId',NEW.created,coalesce((SELECT max(seq) FROM business_reviews),0),
        p.config,NEW.config->>'$.goal' FROM delivery_plans p WHERE p.id=NEW.config->>'$.planId'
        AND NEW.config->>'$.accountId' IN (SELECT value FROM json_each(p.config,'$.accountIds')); END;
  CREATE TABLE IF NOT EXISTS business_round_contexts (
    sid TEXT NOT NULL REFERENCES shows(id),rev INTEGER NOT NULL,plan_rev INTEGER NOT NULL,
    known_at INTEGER NOT NULL,plan TEXT NOT NULL,goal TEXT,PRIMARY KEY(sid,rev,plan_rev)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS business_context_at ON business_round_contexts(sid,known_at DESC,rev DESC,plan_rev DESC);
  CREATE TABLE IF NOT EXISTS business_local_evaluation (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id),account_id TEXT NOT NULL,sid TEXT NOT NULL REFERENCES shows(id),
    goal TEXT NOT NULL,settled_at INTEGER NOT NULL,PRIMARY KEY(plan_id,account_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS business_round_conflicts (round_id TEXT PRIMARY KEY REFERENCES samples(id),
    intervals TEXT NOT NULL DEFAULT 'null') STRICT;
  CREATE INDEX IF NOT EXISTS business_feedback_round ON decision_feedback(sid,round_id,at);
  CREATE TRIGGER IF NOT EXISTS business_reviews_immutable BEFORE UPDATE ON business_reviews
    BEGIN SELECT RAISE(ABORT,'经营复盘版本不可覆盖');END`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('business_round_conflicts') WHERE name='intervals'").get()) {
    db.exec("ALTER TABLE business_round_conflicts ADD COLUMN intervals TEXT NOT NULL DEFAULT 'null'; DROP TRIGGER IF EXISTS business_on_round");
  }
  // A published browser minute can precede capture. Freeze the *possible* conflicting
  // ranges, then intersect them with the two actual platform clocks during replay.
  db.exec(`CREATE TRIGGER IF NOT EXISTS business_legacy_open BEFORE INSERT ON samples
    WHEN NOT EXISTS(SELECT 1 FROM business_openings WHERE sid=NEW.sid) BEGIN
      INSERT INTO business_openings
        SELECT s.id,p.id,s.config->>'$.accountId',NEW.at,0,p.config,s.config->>'$.goal'
        FROM shows s JOIN delivery_plans p ON p.id=s.config->>'$.planId'
        WHERE s.id=NEW.sid AND s.status='running' AND NEW.at>=s.created
          AND s.config->>'$.accountId' IN (SELECT value FROM json_each(p.config,'$.accountIds')); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS business_capture_context AFTER INSERT ON samples BEGIN
    INSERT INTO business_round_contexts(sid,rev,plan_rev,known_at,plan,goal)
      SELECT s.id,s.revision,coalesce(p.config->>'$.revision',1),NEW.at,
        json_object('anchor',p.config->>'$.anchor','startsAt',p.config->>'$.startsAt','endsAt',p.config->>'$.endsAt',
          'accountIds',json_extract(p.config,'$.accountIds')),s.config->>'$.goal'
      FROM shows s JOIN business_openings o ON o.sid=s.id AND o.opened_at<=NEW.at
      JOIN delivery_plans p ON p.id=o.plan_id AND p.config->>'$.deletedAt' IS NULL
      WHERE s.id=NEW.sid AND s.revision=NEW.rev AND s.config->>'$.planId'=p.id
        AND s.config->>'$.accountId'=o.account_id AND s.status='running'
      ON CONFLICT(sid,rev,plan_rev) DO NOTHING; END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS business_round_coverage AFTER INSERT ON samples BEGIN
    INSERT INTO business_round_conflicts(round_id,intervals)
    SELECT NEW.id,CASE WHEN count(*)>128 THEN 'null' ELSE json_group_array(json_array(start,finish)) END
    FROM (SELECT coalesce(p.config->>'$.captureFrom',o.starts_at) AS start,o.ends_at AS finish
      FROM business_openings b JOIN plan_account_slots o ON o.account_id=b.account_id
      JOIN delivery_plans p ON p.id=o.plan_id
      WHERE b.sid=NEW.sid AND b.plan_id<>o.plan_id AND o.ends_at>NEW.at-720000
        AND coalesce(p.config->>'$.captureFrom',o.starts_at)<=NEW.at LIMIT 129)
    HAVING count(*)>0; END`);
}

function planAndMembers(db,id,at) {
  const plan=getPlan(db,id);if(!plan)fail('本公司直播场次不存在',404);
  const members=db.prepare(`SELECT s.id AS sid,s.created,s.status,s.mode,s.config->>'$.planId' AS planId,s.config->>'$.accountId' AS accountId,
    s.config->>'$.goal' AS goal,s.config->>'$.anchor' AS anchor,s.config->>'$.shareHistory' AS shareHistory,
    s.config->>'$.aiOff' AS aiOff,s.config->>'$.sampleSource' AS sampleSource,o.max_seq AS ceiling,o.opened_at AS openedAt,
    o.plan AS openingPlan,o.goal AS openingGoal,coalesce(j.auth_after,-1,r.revoked_at) AS jobCutoff,
    coalesce(r.revoked_at,-1) AS revokedAt,j.auth_generation AS authGeneration,r.generation AS revokedGeneration,
    j.auth_state AS authState
    FROM shows s LEFT JOIN business_openings o ON o.sid=s.id AND o.plan_id=s.config->>'$.planId' AND o.account_id=s.config->>'$.accountId'
    LEFT JOIN plan_capture_jobs j ON j.plan_id=s.config->>'$.planId' AND j.account_id=s.config->>'$.accountId'
    LEFT JOIN plan_capture_revocations r ON r.account_id=s.config->>'$.accountId'
    WHERE s.config->>'$.planId'=? AND s.created<=?
      AND (s.config->>'$.company' IS NULL OR s.config->>'$.company' IS ?)
      AND s.config->>'$.accountId' IN (SELECT value FROM json_each(?)) ORDER BY s.created,s.id`)
    .all(plan.id,at,plan.company,JSON.stringify(plan.accountIds)).filter(m=>m.anchor==null || m.anchor===plan.anchor)
    .map(m=>({...m,denied:!!m.authState || m.revokedGeneration!=null && (m.authGeneration??-1)<m.revokedGeneration,
      cutoff:Math.max(m.jobCutoff??-1,m.revokedAt??-1)+1}));
  const goal=db.prepare('SELECT goal FROM live_plan_ai WHERE plan_id=?').get(id)?.goal??members.at(-1)?.goal??'';
  return {plan,members,goal:permittedBusinessText(goal)?goal:''};
}
function options(p,q,keys=[]) {
  fields(q,['phase','basis','accountId',...keys]);
  const phase=q.phase??'all',basis=q.basis??bases[0];
  if(!phases.includes(phase)||!bases.includes(basis))fail('阶段或经营口径不可用');
  if(q.accountId!==undefined && !p.accountIds.includes(q.accountId))fail('该账户不在本排期范围',403);
  return {phase,basis,accounts:q.accountId!==undefined?[q.accountId]:p.accountIds};
}
function view(db,id,q,clock,replay,engine) {
  const asOf=replay?num(q.asOf):clock;
  if(!count(asOf) || asOf>clock)fail('回放截止时刻必须已经发生，以 UTC 毫秒表示');
  const ctx=planAndMembers(db,id,asOf);
  let {plan,members,goal}=ctx;
  const {phase,basis,accounts}=options(plan,q,replay?['asOf']:[]);
  let scope=accounts,gap;
  if(replay) {
    const lookup=db.prepare('SELECT known_at AS at,plan,goal FROM business_round_contexts WHERE sid=? AND known_at<=? ORDER BY known_at DESC,rev DESC,plan_rev DESC LIMIT 1');
    const known=members.filter(m=>m.openingPlan!=null && m.openedAt<=asOf).map(m=>{
      const v=lookup.get(m.sid,asOf);
      return v?{...m,contextAt:v.at,openingPlan:v.plan,openingGoal:v.goal}:{...m,contextAt:m.openedAt};
    });
    const opening=known.reduce((latest,m)=>!latest || m.contextAt>latest.contextAt?m:latest,null);
    if(!opening) {scope=[];members=[];plan={...plan,anchor:null};goal='';gap='当时未保存排期的开场范围。';}
    else {
      const saved=JSON.parse(opening.openingPlan);
      // Apply the current local authorization as well as the scope known then.
      scope=accounts.filter(a=>saved.accountIds.includes(a));
      plan={...plan,anchor:saved.anchor,startsAt:saved.startsAt,endsAt:saved.endsAt};
      goal=permittedBusinessText(opening.openingGoal)?opening.openingGoal:'';
      members=known.filter(m=>m.created<=asOf && JSON.parse(m.openingPlan).anchor===plan.anchor);
    }
  }
  const data=readBusinessEvidence(db,plan,members,scope,asOf,{goal,replay}),out=describe(plan,data[phase],asOf,goal,phase,basis);
  if(gap)out.gaps.push(gap);
  if(replay)out.gaps.push('旧采样或判断缺少可见时间时不进入该时点回放。');
  // M1's current evidence can annotate a current view. It never enters a replay,
  // a frozen prior reference, or the cost of the matched browser windows.
  if(!replay && phase==='all' && basis===bases[0] && q.accountId===undefined && engine?.planEvidence) {
    const live=buildPlanInsights(db,plan,asOf);
    out.currentCommonWindow={commonWindow:live.commonWindow??null,platformAttributedPaid:live.platformAttributedPaid,
      attributedSpendFen:live.attributedSpendFen,attributedCostFen:live.attributedCostFen,mature:live.mature,complete:live.complete,
      gaps:live.gaps.slice(0,8)};
    out.currentObservations=(live?.accounts??[]).filter(a=>scope.includes(a.accountId)).map(a=>({accountId:a.accountId,
      todaySpendFen:a.todaySpendFen??null,observedSpendFen:a.observedSpendFen??null,managedSpendFen:a.managedSpendFen??null,
      complete:a.complete===true,fresh:a.fresh===true,asOf:a.asOf??null,contributionBps:a.contributionBps??null}));
  }
  return out;
}
function archivedInfo(row) {
  return {planId:row.plan_id,revision:row.revision,recordedAt:row.recorded_at};
}
function publicProjection(account) {
  // Free operator text may refer to another account. Archive the measured reason
  // locally, but share only a category and its count with a later session/model.
  return {...account,evidence:account.evidence.map(({reason,...x})=>x),
    rejections:account.rejections.length?[{reason:'人工否决（原因留在原场核对）',count:account.rejections.reduce((n,x)=>n+x.count,0)}]:[]};
}
function grants(members,accounts) {
  const latest=new Map(members.map(m=>[m.accountId,m]));
  return accounts.filter(id=>{const m=latest.get(id);return m && m.status==='running' && !m.denied && m.shareHistory===1 && !m.aiOff &&
    ['suggest','auto'].includes(m.mode) && m.openedAt!=null;});
}
function retrieve(db,ctx,args,now,idFilter,local=false) {
  const {plan,members,goal}=ctx,{accounts,phase,basis}=options(plan,args,['anchor','goal','limit']);
  for (const k of ['anchor','goal'])if (args[k]!==undefined && (typeof args[k]!=='string' || args[k].length>180)) fail('检索文本无效');
  const limit=num(args.limit??12);if(!Number.isInteger(limit) || limit<1 || limit>50)fail('历史结果限 1 至 50 场');
  const empty=g=>({references:[],gaps:[g]});
  if(basis==='merchantOrders')return empty('商户实际出单尚未接入，没有该口径的历史。');
  if(!goal || (args.goal!==undefined && args.goal!==goal) || (args.anchor!==undefined && args.anchor!==plan.anchor))return empty('没有匹配的主播或经营目标。');
  const permitted=now<Date.parse(plan.endsAt)?grants(members.filter(m=>m.goal===goal),accounts):[];
  let localOnly=false;
  if(local && !permitted.length && Date.parse(plan.endsAt)<=now && !members.some(m=>['running','ending','closing'].includes(m.status))) {
    for(const m of members)if(accounts.includes(m.accountId) && m.goal===goal && !m.denied && m.openedAt!=null &&
        db.prepare('SELECT 1 FROM business_local_evaluation WHERE plan_id=? AND account_id=? AND sid=? AND goal=? AND settled_at<=?')
          .get(plan.id,m.accountId,m.sid,goal,now))permitted.push(m.accountId);
    localOnly=permitted.length>0;
  }
  if(!permitted.length)return empty('本场尚未允许使用相关投放户的历史摘要，或该授权已撤回。');
  // Each reauthorization/restart of a show retains the plan's initial opening boundary.
  const opening=db.prepare('SELECT opened_at,max_seq FROM business_openings WHERE plan_id=? ORDER BY opened_at,max_seq LIMIT 1').get(plan.id);
  if(!opening)return empty('原场没有冻结开场范围。');
  const rows=db.prepare(`SELECT b.* FROM business_reviews b JOIN delivery_plans p ON p.id=b.plan_id
    WHERE p.config->>'$.deletedAt' IS NULL AND b.plan_id<>:id AND b.anchor=:anchor AND b.goal=:goal
      AND b.ends_at<=:opening AND b.recorded_at<=:opening AND b.seq<=:seq
      AND b.seq=(SELECT max(v.seq) FROM business_reviews v WHERE v.plan_id=b.plan_id AND v.seq<=:seq AND v.recorded_at<=:opening)
      ${idFilter?'AND b.plan_id=:rid':''}
      AND EXISTS(SELECT 1 FROM json_each(b.document,'$.all') a WHERE a.value->>'$.accountId' IN (SELECT value FROM json_each(:allowed))
        AND a.value->>'$.accountId' IN (SELECT value FROM json_each(p.config,'$.accountIds')))
    ORDER BY b.ends_at DESC,b.plan_id LIMIT :limit`).all({id:plan.id,anchor:plan.anchor,goal,opening:Math.min(opening.opened_at,now),
      seq:opening.max_seq,allowed:JSON.stringify(permitted),limit,...(idFilter?{rid:idFilter}:{})});
  const references=[];
  for(const row of rows) {
    const source=planAndMembers(db,row.plan_id,now);
    if(source.plan.anchor!==row.anchor || source.goal!==row.goal)continue;
    const allowed=new Set(permitted.filter(a=>source.plan.accountIds.includes(a) && !source.members.some(m=>m.accountId===a && m.denied)));
    const slice=JSON.parse(row.document)[phase].filter(a=>allowed.has(a.accountId)).map(publicProjection);
    if(!slice.length)continue;
    const summary=describe(source.plan,slice,row.recorded_at,row.goal,phase,basis);
    references.push({...archivedInfo(row),anchor:row.anchor,goal:row.goal,accounts:slice.map(a=>a.accountId),summary});
  }
  return {references,...(localOnly && {localOnly}),gaps:references.length?[]:['开场前没有已归档且符合本户、主播及目标的场次。']};
}

export class BusinessFeedback {
  constructor(engine) {this.engine=engine;this.db=engine.db;this.clock=engine.clock??Date.now;}
  summary(id,q={}) {return readTransaction(this.db,()=>view(this.db,id,q,this.clock(),false,this.engine));}
  replay(id,q={}) {return readTransaction(this.db,()=>view(this.db,id,q,this.clock(),true));}
  history(id,q={}) {return readTransaction(this.db,()=>{const at=this.clock();return retrieve(this.db,planAndMembers(this.db,id,at),q,at,undefined,true);});}
  archive(id,body) {
    fields(body,['requestKey']);const key=body.requestKey;
    if(typeof key!=='string' || !/^[a-zA-Z0-9_:.\-]{1,180}$/u.test(key))fail('归档请求键无效');
    const db=this.db,now=this.clock();
    // Freeze the evidence in one read transaction. The following write performs
    // compare-and-swap and publishes only bounded projections, with no external I/O.
    const staged=readTransaction(db,()=>{
      const ctx=planAndMembers(db,id,now);
      const old=db.prepare('SELECT b.* FROM business_archive_keys k JOIN business_reviews b USING(seq) WHERE k.plan_id=? AND k.request_key=?').get(id,key);
      if(old)return {existing:archivedInfo(old)};
      if(now<Date.parse(ctx.plan.endsAt) || ctx.members.some(m=>['running','ending','closing'].includes(m.status)))
        fail('本场尚未结束，请先完成收场或人工交接',409);
      const snapshots=readBusinessEvidence(db,ctx.plan,ctx.members,ctx.plan.accountIds,now,{goal:ctx.goal});
      for(const group of Object.values(snapshots))for(const a of group)a.evidence=a.evidence.slice(0,12);
      const doc=JSON.stringify(snapshots),digest=hash(JSON.stringify([ctx.plan.anchor,ctx.goal,ctx.plan.endsAt,doc]));
      return {plan:ctx.plan,goal:ctx.goal,doc,digest,dataVersion:db.prepare('PRAGMA data_version').get().data_version};
    });
    if(staged.existing)return staged.existing;
    return transaction(db,()=>{
      let row=db.prepare('SELECT b.* FROM business_archive_keys k JOIN business_reviews b USING(seq) WHERE k.plan_id=? AND k.request_key=?').get(id,key);
      if(row)return archivedInfo(row);
      if(db.prepare('PRAGMA data_version').get().data_version!==staged.dataVersion)fail('归档期间证据已由其他连接更新，请按原键重试',409);
      row=db.prepare('SELECT * FROM business_reviews WHERE plan_id=? ORDER BY revision DESC LIMIT 1').get(id);
      if(!row || row.digest!==staged.digest) {
        const rev=(row?.revision??0)+1;
        const result=db.prepare('INSERT INTO business_reviews(plan_id,revision,anchor,goal,ends_at,recorded_at,digest,document) VALUES(?,?,?,?,?,?,?,?)')
          .run(id,rev,staged.plan.anchor,staged.goal,Date.parse(staged.plan.endsAt),Math.max(row?.recorded_at??0,now),staged.digest,staged.doc);
        row=db.prepare('SELECT * FROM business_reviews WHERE seq=?').get(result.lastInsertRowid);
      }
      db.prepare('INSERT INTO business_archive_keys VALUES(?,?,?)').run(id,key,row.seq);
      return archivedInfo(row);
    });
  }
  evaluate(id,q={}) {
    return readTransaction(this.db,()=>{
      const now=this.clock(),ctx=planAndMembers(this.db,id,now),{referencePlanId,...opts}=q;
      if(typeof referencePlanId!=='string' || !/^[\da-f-]{36}$/iu.test(referencePlanId) || referencePlanId===id)fail('留出评估须选不同的完整排期');
      const {phase,basis,accounts}=options(ctx.plan,opts);
      if(basis!=='platformAttributedPaid')fail('该经营口径没有可评估的已核实来源',409);
      const prior=retrieve(this.db,ctx,opts,now,referencePlanId,true).references[0];
      if(!prior)fail('参照场次不在本场已冻结并允许分享的历史范围内',403);
      const scope=accounts.filter(a=>prior.accounts.includes(a));
      const data=readBusinessEvidence(this.db,ctx.plan,ctx.members,scope,now,{goal:ctx.goal,replay:true,suppressPending:true});
      const reference=prior.summary,holdout=describe(ctx.plan,data[phase],now,ctx.goal,phase,basis,reference.metricsEdition);
      const metric=x=>({accountCoverageRate:x.metrics.accountCoverageRate,coveredAccounts:x.metrics.coveredAccounts,totalAccounts:x.metrics.totalAccounts,
        decisionDelayMs:x.metrics.decisionDelayMs,attributedCostFen:x.attributedCostFen,decisionCount:x.metrics.decisionCount,
        verifiedPauses:x.metrics.verifiedPauses,comparablePauses:x.metrics.comparablePauses,pausesWithLaterPaid:x.metrics.pausesWithLaterPaid,
        falsePauseCount:null,rejections:x.metrics.rejections});
      const ended=Date.parse(ctx.plan.endsAt)<=now && !ctx.members.some(m=>['running','ending','closing'].includes(m.status));
      return {holdout,reference:{...reference,revision:prior.revision},metrics:{holdout:metric(holdout),reference:metric(reference)},
        holdoutComplete:ended,causalLift:null,gaps:[...(ended?[]:['留出场次尚未收场，当前是阶段结果。']),
          '整场划分，参照仅用开场时可见的历史版本。各场窗口、投放和人工干预可能不同，没有可比干预对照，不据此推断收益。']};
    });
  }
}

// Called in the release transaction before live permissions are cleared. This
// narrow local comparison grant is never consumed by a model, worker or executor.
export function settleBusinessSharing(db,planId,expired,at) {
  if (!db.isTransaction) return transaction(db,()=>settleBusinessSharing(db,planId,expired,at));
  if(expired!==true) {
    db.prepare('DELETE FROM business_local_evaluation WHERE plan_id=?').run(planId);return;
  }
  const {plan,members,goal}=planAndMembers(db,planId,at);
  if(!goal || !count(at) || at<Date.parse(plan.endsAt))return;
  const put=db.prepare('INSERT INTO business_local_evaluation VALUES(?,?,?,?,?) ON CONFLICT(plan_id,account_id) DO NOTHING');
  const latest=new Map(members.map(m=>[m.accountId,m]));
  for(const account of grants(members,plan.accountIds)) {
    const m=latest.get(account);
    if(m.status==='running' && m.goal===goal && m.openedAt!=null)put.run(planId,account,m.sid,goal,at);
  }
}

// This is the sole model-facing business history projection. The model may receive
// only its own account, no merchant or operator records, and no evidence from its future.
export function sharedBusinessReferences(db,session,now=Date.now()) {
  if(session.shareHistory!==true || !session.planId || !session.id || !session.accountId ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='business_openings'").get())return [];
  if(!count(now))return [];
  const ctx=planAndMembers(db,session.planId,now),member=ctx.members.find(m=>m.sid===session.id);
  if(!member || now>=Date.parse(ctx.plan.endsAt) || member.status!=='running' || ctx.plan.anchor!==session.anchor || ctx.goal!==session.goal || member.accountId!==session.accountId ||
    member.shareHistory!==1 || member.aiOff || member.denied || !['suggest','auto'].includes(member.mode) ||
    session.id!==ctx.members.findLast(m=>m.accountId===member.accountId)?.sid)return [];
  const history=retrieve(db,ctx,{accountId:session.accountId,limit:3},now);
  const phase=now<Date.parse(ctx.plan.startsAt)?'prelive':'live';
  return history.references.map(r=>{
    const counts=judgmentsForPhase(r.summary.accounts.find(a=>a.accountId===session.accountId),phase);
    const notes=['仅比较原场本户已覆盖的同口径观测，商户出单未知。'];
    if(counts.length)notes.push('采纳与否决次数仅反映投手对当时建议的评价。执行、效果和本场权限须分别核实。');
    return {sessionId:'plan-'+r.planId,revision:r.revision,recordedAtMs:r.recordedAt,
      businessSummary:{basis:r.summary.basis,metricsEdition:r.summary.metricsEdition,accountId:session.accountId,phase:'all',
        comparableWindows:r.summary.metrics.comparableWindows,attributedSpendFen:r.summary.attributedSpendFen,
        platformAttributedPaid:r.summary.platformAttributedPaid,attributedCostFen:r.summary.attributedCostFen,
        ...(counts.length && {operatorJudgments:{phase,counts}}),notes}};
  });
}
