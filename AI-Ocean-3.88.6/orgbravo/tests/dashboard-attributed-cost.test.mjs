import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {browserEvidenceDigest} from '../src/dashboard/managed-fusion.mjs';
import {allowAction,assessProjectLimits,projectPolicyWindows,readPolicyPoints} from '../src/dashboard/managed-policy.mjs';
import {analysisInstructions,analysisPrompt,apiAnalysisInstructions} from '../src/dashboard/observations.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {buildPlanInsights,planInsightPermission} from '../src/dashboard/plan-insights.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const now=Date.parse('2026-12-07T17:05:00+08:00'),statDate='2026-12-07',minute=60_000;
const accountId='001',projectId='071',company='orgbravo',sid='current-session',planId='current-plan';
const policy={allowFrom:'confirmation',objective:'controlAttributedCost',targetCostFen:150,review:{windowSec:60,lagSec:0}};
const action={kind:'enable',projectId,accountId,confirmedAt:now-3*minute,startsAt:now-2*minute,endsAt:now+minute};
const evidence={complete:true,fresh:true,asOf:now,expiresAt:now+minute,observedSpendFen:400};

function setup(t) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE samples(id TEXT PRIMARY KEY,sid TEXT,at INTEGER,rev INTEGER,packet TEXT,summary TEXT,data TEXT)');
  t.after(()=>db.close());
  const state={id:sid,accountId,planId,projectIds:[projectId],policyV1:policy,revision:1};
  const makeRound=(at,spendFen,paid)=>({accountId,company,planId,statDate,reportEdition:'both',metricsEdition:'standard',
    collectionStatus:'ok',recentReady:true,visibleAt:at,platformAt:at,browserEditions:{
      standard:{status:'ok',capturedAt:at,platformAt:at,statDate},
    },projects:[{id:projectId,enabled:false,spendFen,paid,materials:[]}]});
  const prior=makeRound(now-2*minute,1000,5),current=makeRound(now-minute,1300,7);
  const statement=db.prepare('INSERT INTO samples VALUES(?,?,?,?,?,?,?)');
  function insert(id,r,options={}) {
    const json=JSON.stringify(r);
    statement.run(id,options.sid??sid,r.platformAt,options.rev??1,options.packet??null,json,json);
  }
  function windows(roundId='current',asOf=now) {
    return projectPolicyWindows(readPolicyPoints(db,state,roundId,company,action.confirmedAt,asOf),projectId,false);
  }
  return {db,state,prior,current,insert,windows};
}

test('按原轮、同户同智擎项目的两个浏览器时点重算归因成本，晚到样本不补原轮',t=>{
  const f=setup(t);
  f.insert('prior',f.prior);
  f.insert('current',f.current);
  const later={...f.current,platformAt:now,visibleAt:now,browserEditions:{standard:{status:'ok',capturedAt:now,platformAt:now,statDate}},
    projects:[{...f.current.projects[0],spendFen:1600,paid:7}]};
  f.insert('later',later);
  const windows=f.windows();
  assert.deepEqual(windows,[{from:now-2*minute,to:now-minute,spendFen:300,paid:2,fromRoundId:'prior',toRoundId:'current'}]);
  assert.equal(allowAction(policy,evidence,{...action,windows},now).allowed,true);
  assert.equal(allowAction(policy,evidence,{...action,windows:f.windows('later')},now).code,'costUnknown');
});

test('同号项目也无法借 API 转化、错户或错版、晚到记录或不合法的付费计数放量',async t=>{
  for (const [name,change] of [
    ['API',r=>r.source='oceanengine-api'],
    ['转换计数和账务字段',r=>{delete r.projects[0].paid;Object.assign(r.projects[0],{conversions:900,convert_cnt:900,firstOrderCount:20,refundCount:0});}],
    ['另户同号项目',r=>r.projects[0].accountId='002'],
    ['另排期同号项目',r=>r.projects[0].planId='different-plan'],
    ['其他来源的项目行',r=>r.projects[0].source='oceanengine-api'],
    ['同号标准版单元',r=>r.projects[0].entityType='unit'],
    ['歧义项目行',r=>r.projects.push({...r.projects[0]})],
    ['跨日平台统计',r=>r.browserEditions.standard.statDate='2026-12-06'],
    ['采样后才可见',r=>r.visibleAt=now+1],
    ['布尔计数',r=>r.projects[0].paid=true],
    ['小数计数',r=>r.projects[0].paid=7.5],
  ]) await t.test(name,t=>{
    const f=setup(t);
    f.insert('prior',f.prior);change(f.current);f.insert('current',f.current);
    assert.deepEqual(f.windows(),[]);
    assert.equal(allowAction(policy,evidence,{...action,windows:f.windows()},now).code,'samples');
  });
});

test('回传延迟按已确认的秒数生效，尚未独立结算的轮次及旧权限轮次不能作为端点',async t=>{
  for (const [name,options] of [['尚未结算',{packet:'{}'}],['旧权限',{rev:2}],['另一场次相同项目',{sid:'different-session'}]]) {
    await t.test(name,t=>{
      const f=setup(t);
      f.insert('prior',f.prior);f.insert('current',f.current,options);
      assert.deepEqual(f.windows(),[]);
    });
  }
  const f=setup(t);
  f.insert('prior',f.prior);f.insert('current',f.current);
  const delayed={...policy,review:{windowSec:60,lagSec:61}},op={...action,windows:f.windows()};
  assert.equal(allowAction(delayed,evidence,op,now).code,'samples');
  assert.equal(allowAction(delayed,evidence,op,now+1000).allowed,true);
  assert.equal(allowAction(delayed,evidence,{...op,lastChangeAt:now-2*minute},now+1000).code,'samples');
});

test('读数与分析可继续，模型只收到确认的归因成本配置及原始平台数据',t=>{
  const f=setup(t),s={...f.state,goal:'核对直播投放',firstOrderCostFen:1000};
  const unconfigured=JSON.parse(analysisPrompt({...s,policyV1:{objective:'controlFirstOrderCost',targetCostFen:1000}},f.current,f.prior,[]));
  assert.equal(unconfigured.attributedCostPolicy.targetCostFen,null);
  assert.equal(unconfigured.attributedCostPolicy.lagSec,null);
  assert.equal(unconfigured.firstOrderCostFen,undefined);
  assert.equal(unconfigured.current.projects[0].paid,7);
  const configured=JSON.parse(analysisPrompt(s,f.current,f.prior,[]));
  assert.deepEqual(configured.attributedCostPolicy,{targetCostFen:150,lagSec:0,minSamples:2,consecutiveWindows:1});
  assert.match(analysisInstructions,/尚无可比成本/u);
  assert.match(apiAnalysisInstructions,/涉及放量时给出 wait/u);
});

test('旧无策略场次的项目自动开启被挡，暂停及明确人工单笔仍走原授权',async ()=>{
  const {Dashboard}=await import('../src/dashboard/engine.mjs');
  const session={id:sid,accountId,revision:1,status:'running',mode:'auto',projectIds:[projectId],allowEnable:true,allowPause:true};
  const desk=Object.assign(Object.create(Dashboard.prototype),{
    need:()=>session,clock:()=>now,shutdown:new AbortController(),retired:new Map(),captureAllowed:()=>true,
    analysisDeadline:()=>now+minute,planAI:{policyMatches:()=>true},fusion:{canAct:()=>true},
  });
  const op={sid,rev:1,pid:projectId,source:'auto',expected:0,desired:1,round_id:'current'};
  assert.equal(desk.executionPermission(op).code,'costGoalMissing');
  assert.equal(desk.executionPermission({...op,desired:0,expected:1}).allowed,true);
  assert.equal(desk.executionPermission({...op,source:'manual'}).allowed,true);
});

test('项目开启入口用原样本通过归因目标；同父项目已核实变动后原窗口失去资格',async t=>{
  const {Dashboard}=await import('../src/dashboard/engine.mjs');
  const f=setup(t),state={...f.state,status:'running',mode:'auto',allowEnable:true,policyConfirmedAt:action.confirmedAt,
    createdAt:action.confirmedAt,managedFrom:action.confirmedAt};
  f.insert('prior',f.prior);f.insert('current',f.current);
  f.db.exec(`CREATE TABLE shows(id TEXT PRIMARY KEY,config TEXT);
    CREATE TABLE operations(id TEXT PRIMARY KEY,sid TEXT,pid TEXT);
    CREATE TABLE operation_events(operation_id TEXT,at INTEGER,phase TEXT,status TEXT);
    CREATE TABLE managed_actions(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT,status TEXT,clicked INTEGER);
    CREATE TABLE managed_action_events(action_id TEXT,at INTEGER,phase TEXT);`);
  const plan={startsAt:new Date(action.startsAt).toISOString(),endsAt:new Date(action.endsAt).toISOString()};
  const desk=Object.assign(Object.create(Dashboard.prototype),{
    db:f.db,need:()=>state,clock:()=>now,shutdown:new AbortController(),retired:new Map(),captureAllowed:()=>true,
    analysisDeadline:()=>now+minute,policyFrame:()=>({plan,evidence}),planAI:{policyMatches:()=>true,hasPending:()=>false},
    fusion:{canAct:()=>true,company,grants:new Map([[sid,{rev:state.revision}]]),since:()=>action.confirmedAt},
  });
  const op={sid,rev:1,pid:projectId,source:'auto',expected:0,desired:1,round_id:'current'};
  assert.equal(desk.executionPermission(op).allowed,true);
  f.db.prepare('INSERT INTO managed_actions VALUES(?,?,?,?,1)').run('newer-bid',accountId,projectId,'verified');
  f.db.prepare("INSERT INTO managed_action_events VALUES(?,?,'clicked')").run('newer-bid',now-minute);
  assert.equal(desk.executionPermission(op).code,'samples');
});

function setupInsights(t,settings,{enabled=true}={}) {
  const dir=mkdtempSync(join(tmpdir(),'attributed-plan-')),{db,close}=openDashboard(dir,{company});
  const start=now-30*minute,accountIds=[accountId,'002'];
  const plan=savePlan(db,{id:randomUUID(),accountIds,anchor:'离线主播',douyinId:'离线场次',capturePolicy:'enabledAds',
    startsAt:new Date(start).toISOString(),endsAt:new Date(now+10*minute).toISOString()},start);
  db.prepare('INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,?)').run(plan.id,'归因成本');
  db.prepare('INSERT INTO plan_policy_versions VALUES(?,1,?,?,?)').run(plan.id,start,JSON.stringify(settings),'local-test');
  const insertShow=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','auto',?)");
  const members=accountIds.map(accountId=>{
    const sid=randomUUID();
    insertShow.run(sid,JSON.stringify({company,accountId,planId:plan.id,planAiMember:true,dualSource:true,projectIds:[projectId],
      allowEnable:true,allowPause:true,policyGeneration:1,policyConfirmedAt:start,policyV1:settings}),start,start);
    return {sid,accountId};
  });
  let clock,spend;
  const totals=edition=>({spendFen:edition==='standard'?spend:0,impressions:100,clicks:10,conversions:0});
  const capture=planCapture(db,{
    readReportRange(_account,from,_to,{edition}) {
      return {days:[{date:from}],totals:totals(edition),dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
    },
    readReportDetails({edition,level,page}) {
      const ad=level==='ad',idField=ad?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      return {page,pageSize:20,total:1,rows:[{id:projectId,...totals(edition)}],sortField:idField,idField,
        dataTopic:edition==='standard'?(ad?'STD_BASIC_DATA':'STD_MATERIAL_DATA'):(ad?'BASIC_DATA':'MATERIAL_DATA')};
    },
  },()=>{},()=>clock,{readAdAvailability:({accountId})=>({
    source:'oceanengine-browser',accountId,statDate,status:'enabled',edition:'standard',id:projectId,readAt:clock,
  })});
  t.after(async()=>{await capture.close();close();rmSync(dir,{recursive:true,force:true});});
  const insertSample=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')");
  return {
    db,plan,members,capture,
    async sample(at,spendFen,paid,budget='50.00元',selected=accountIds) {
      clock=at;spend=spendFen;
      for (const {sid,accountId} of members.filter(m=>selected.includes(m.accountId))) {
        const id=randomUUID();
        const project={id:projectId,edition:'standard',enabled,spendFen,paid,budget,materials:[]};
        const stamp={statDate,capturedAt:at,platformAt:at};
        const point={id,at,company,accountId,planId:plan.id,statDate,platformAt:at,collectionStatus:'ok',
          reportEdition:'both',metricsEdition:'standard',recentReady:true,projects:[project],browserEditions:{
            standard:{...stamp,status:'ok',projectCount:1,projects:[project]},
            marketing:{...stamp,status:'empty',projectCount:0,projects:[]},
          }};
        const data=JSON.stringify({...point,evidenceRoundId:id,browserEvidenceSince:id,browserEvidenceDigest:browserEvidenceDigest(point)});
        insertSample.run(id,sid,at,data,data);
      }
      await capture.tick();
    },
    view:()=>buildPlanInsights(db,plan,clock),
  };
}

test('零消耗窗口的归因补报不产生零成本，也不作为下一窗口的跨户恶化基线',async t=>{
  const f=setupInsights(t,policy);
  await f.sample(now-2*minute,5000,5);
  await f.sample(now-minute,5000,6);
  const backfill=f.view();
  assert.equal(backfill.complete,true,JSON.stringify(backfill.gaps));
  assert.equal(backfill.platformAttributedPaid,2);
  assert.equal(backfill.attributedSpendFen,0);
  await f.sample(now,5100,7);
  const active=f.view();
  assert.equal(active.attributedCostMeetsTarget,true);
  assert.equal(active.attributedCostFen,100);
  assert.deepEqual({
    backfillCost:backfill.attributedCostFen,
    accountCosts:backfill.accounts.map(a=>a.window?.costFen),
    commonDecline:active.diagnostics.some(d=>d.kind==='common'),
    disposition:active.disposition,
  },{backfillCost:null,accountCosts:[null,null],commonDecline:false,disposition:'maintain'});
});

test('15 分钟归因等待使用成熟成本窗和当前日预算原值，额度以当前项目为准',async t=>{
  const budgetGrant={kind:'budget',direction:'increase',edition:'standard',accountId,projectId,automatic:false,
    minFen:1000,maxFen:6500,maxDeltaFen:1000,maxTotalDeltaFen:5000,maxCount:2,cooldownSec:60,expiresAt:now+5*minute};
  const f=setupInsights(t,{...policy,review:{windowSec:600,lagSec:900},extraGrants:[budgetGrant],
    budgetAllocation:{totalFen:10000,accounts:[{accountId,limitFen:10000}]}});
  for (let age=16;age>=0;age--) await f.sample(now-age*minute,5000+(16-age)*100,21-age,'61.00元');
  const result=f.view();
  assert.equal(result.complete,true,JSON.stringify(result.gaps));
  assert.deepEqual([result.commonWindow.from,result.commonWindow.to],[now-16*minute,now-15*minute]);
  assert.equal(result.attributedCostMeetsTarget,true);
  assert.equal(result.budget.availableFen,400);
  assert.equal(result.budget.bottleneck,true);
  await f.sample(now+minute,6700,22,'70.00元');
  assert.deepEqual([f.view().budget.availableFen,f.view().budget.bottleneck],[0,false]);
  await f.sample(now+2*minute,6800,23,null);
  assert.equal(f.view().budget.availableFen,null);
});

test('整场共同成本窗口在其自身截止时停止支持放量，新旧冻结共享轮均核对该时刻',async t=>{
  const {Dashboard}=await import('../src/dashboard/engine.mjs');
  const settings={...policy,sharePlanSummary:true,review:{windowSec:60,lagSec:900}};
  const f=setupInsights(t,settings,{enabled:false}),{db,plan,capture}=f;
  const at=now+45_000,expiresAt=now+minute;
  for (let age=21;age>=1;age--) {
    // Both accounts share the first two endpoints. Thereafter each still has
    // valid individual windows, but the two platform clocks are out of phase.
    const selected=age>=20?plan.accountIds:[plan.accountIds[age%2]];
    await f.sample(now-age*minute,5000+(21-age)*100,21-age,'100.00元',selected);
  }
  await f.sample(at,7100,21,'100.00元');
  let clock=at;
  const desk=new Dashboard({db,clock:()=>clock,latestApi:capture.latestApi,accountCaptureAllowed:capture.accountCaptureAllowed});
  const {fusion}=desk,members=f.members.map(({sid})=>desk.need(sid));
  for (const member of members) fusion.grant(member);
  const [s]=members;
  const recent=db.prepare('SELECT id,data FROM samples WHERE sid=? ORDER BY at DESC LIMIT 2').all(s.id);
  const current=JSON.parse(recent[0].data);
  const available=fusion.sources(s,current,at);
  assert.ok(available.frame,available.issue);
  const api=available.frame;
  const proof=await fusion.preparePlanSummary(s,{checkSharedAccounts:async()=>true},desk.shutdown.signal);
  const frame=fusion.currentPlanSummary(s,current,api,proof);
  assert.ok(frame && fusion.claim(s,current,api,frame),JSON.stringify(f.view().gaps));
  const saved=db.prepare('SELECT frame_id FROM plan_frame_uses WHERE round_id=?').get(current.id);
  db.prepare(`INSERT INTO plan_frames(id,plan_id,generation,minute,digest,at,scope_hash,refs,gaps,summary)
    SELECT 'frozen-before-fix',plan_id,generation,minute,'old',at,scope_hash,refs,gaps,
      json_set(summary,'$.expiresAt',?) FROM plan_frames WHERE id=?`).run(at+minute,saved.frame_id);
  db.prepare("INSERT INTO plan_frame_uses(round_id,sid,frame_id) VALUES(?,?,'frozen-before-fix')").run(recent[1].id,s.id);
  const own=projectPolicyWindows(readPolicyPoints(db,s,current.id,company,s.policyConfirmedAt,expiresAt),projectId,false);
  assert.equal(assessProjectLimits(settings,{windows:own},expiresAt).code,'ok');
  const view=f.view();
  assert.equal(view.commonWindow.to,now-20*minute);
  assert.equal(view.attributedCostMeetsTarget,true);
  const rounds=[current.id,recent[1].id];
  assert.equal(view.expiresAt,expiresAt);
  const permits=at=>rounds.map(roundId=>desk.managedPolicyPermission(s,{projectId,roundId,increase:true,expectedEnabled:false},at));
  assert.deepEqual(permits(expiresAt-1).map(p=>[p.allowed,p.expiresAt]),[[true,expiresAt],[true,expiresAt]]);
  assert.deepEqual(permits(expiresAt).map(p=>p.allowed),[false,false]);
  assert.equal(planInsightPermission(db,s,current.id,false,expiresAt),true);

  const op={sid:s.id,rev:s.revision,id:'shared-window-switch',source:'auto',pid:projectId,expected:0,desired:1,round_id:current.id};
  db.prepare(`INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note)
    VALUES(?,?,?,?,?,?,?,?,?,'queued','已登记开启')`).run(op.id,op.sid,at,op.rev,op.pid,op.expected,op.desired,op.source,op.round_id);
  desk.switchRequests.set(op,{permission:new AbortController()});
  t.mock.method(Date,'now',()=>clock);
  clock=expiresAt-1;
  const switchPermit=desk.executionPermission(op);
  assert.equal(switchPermit.allowed,true,JSON.stringify(switchPermit));
  assert.equal(switchPermit.expiresAt,expiresAt);
  assert.equal(desk.autoSubmissionDeadline(s,op,switchPermit.expiresAt),expiresAt);
  assert.throws(()=>desk.trackSwitchCommit(op,expiresAt+1,2),/许可已经失效/u);
  const acknowledge=desk.trackSwitchCommit(op,expiresAt,1);
  acknowledge(false);
  clock=expiresAt;
  assert.equal(desk.executionPermission(op).allowed,false);
  assert.throws(()=>desk.trackSwitchCommit(op,expiresAt+1,1),/许可已经失效/u);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND phase='dispatched'").get(op.id).n,1);
});
