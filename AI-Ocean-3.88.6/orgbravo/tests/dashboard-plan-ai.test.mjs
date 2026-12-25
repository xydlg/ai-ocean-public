import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planGrants} from '../src/dashboard/plan-ai.mjs';
import {initManagedPolicy} from '../src/dashboard/managed-policy.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const accounts=['101','102'];
const grant=(accountId,projectIds=[])=>({accountId,projectIds,allowPause:projectIds.length>0,allowEnable:false});
const start=Date.parse('2026-12-03T02:00:00Z');
function fixture(t,company='orgalpha',createServices) {
  const directory=mkdtempSync(join(tmpdir(),'plan-ai-')),owned=openDashboard(directory,{company}),{db}=owned;
  const time={now:start};
  const clock=()=>time.now;
  const {close,...services}=createServices?.(db,clock)??{};
  const rows=new Map([['101',[{id:'71',name:'已核实智擎项目',enabled:true}]],['102',[]]]);
  const engine=new Dashboard({db,clock,platform:{},ledger:{},ai:{},readSettings:()=>({model:'offline',reasoningEffort:''}),
    reportClient:{accountAccess:async()=>'authorized',readReportDetails:async()=>{},readReportRange:async()=>{}},
    planCandidateReader:(_plan,account)=>rows.get(account)??[],...services});
  const ai=engine.planAI;
  const make=(ids=accounts,extra={})=>savePlan(db,{id:randomUUID(),anchor:'测试直播',douyinId:'测试号',accountIds:ids,
    startsAt:new Date(start+60_000).toISOString(),endsAt:new Date(start+600_000).toISOString(),capturePolicy:'enabledAds',...extra},start);
  async function apply(plan,mode,grants,extra={}) {
    const context=ai.contexts([plan]).get(plan.id);
    const data={mode,goal:'观察获客成本',backgroundConsent:true,expectedRevision:context.summary.revision,...(grants && {grants}),...extra};
    const verified=mode==='auto'?await ai.candidates(plan,context,planGrants(data,plan)):undefined;
    return ai.apply(plan.id,data,verified);
  }
  t.after(async()=>{await engine.stopWorker();await close?.();owned.close();rmSync(directory,{recursive:true,force:true});});
  return {db,engine,ai,rows,make,apply,time};
}

test('逐户投手经验归属本场目标，旧客户端保留当前卡，修改与撤回各有版本',async t=>{
  const {ai,db,engine,make,apply}=fixture(t),plan=make();
  const card={condition:'新增消耗而平台付费未回补',advice:'等待下一轮可比证据',exception:'来源缺失时先查采集',review:'回补后重查同窗付费'};
  const entry={accountId:accounts[0],card};
  const saved=await apply(plan,'suggest',null,{operatorGuidance:[entry]});
  const original=saved.accounts[0].operatorGuidance;
  assert.deepEqual(original,{version:1,...card});
  assert.equal(saved.accounts[1].operatorGuidance,null);
  assert.equal(saved.policyV1,null);
  assert.equal(saved.accounts[0].allowPause,false);
  assert.equal(saved.shareHistory,false);
  const again=await apply(plan,'suggest');
  assert.deepEqual(again.accounts[0].operatorGuidance,original);
  const edit={...entry,card:{...card,advice:'先核实是否换过素材'}};
  assert.throws(()=>ai.apply(plan.id,{mode:'suggest',backgroundConsent:true,expectedRevision:saved.revision,operatorGuidance:[edit]}),/已更新/);
  for (const bad of [[edit,edit],[{...edit,accountId:'999'}],[{...edit,card:{...card,condition:'计算本户净收入'}}],[{...edit,card:{...card,review:''}}]]) {
    await assert.rejects(apply(plan,'suggest',null,{operatorGuidance:bad}),/经验/);
  }
  assert.equal(ai.detail(plan).revision,again.revision);
  const revised=await apply(plan,'suggest',null,{operatorGuidance:[edit]});
  assert.equal(revised.accounts[0].operatorGuidance.version,3);
  const rows=()=>db.prepare('SELECT version,card FROM operator_guidance_versions WHERE plan_id=? ORDER BY version').all(plan.id);
  assert.deepEqual(JSON.parse(rows()[0].card),card);
  assert.throws(()=>db.prepare('UPDATE operator_guidance_versions SET card=NULL WHERE plan_id=? AND version=1').run(plan.id),/不可覆盖/);
  const cleared=await apply(plan,'suggest',null,{goal:'提高平台归因付费量'});
  assert.equal(cleared.accounts[0].operatorGuidance,null);
  assert.equal(rows().at(-1).card,null);
  await apply(plan,'suggest',null,{operatorGuidance:[entry]});
  engine.model=()=>null;
  const withdrawn=await apply(plan,'suggest',null,{operatorGuidance:[{accountId:accounts[0],card:null}]});
  assert.equal(withdrawn.accounts[0].operatorGuidance,null);
  await assert.rejects(apply(plan,'suggest',null,{operatorGuidance:[entry]}),/连接模型/);
  assert.deepEqual(rows().map(r=>r.version),[1,3,4,5,6]);
});

test('开播前可一次授予全户托管，零项目户继续分析，后续新清单须逐户确认',async t=>{
  const {db,ai,engine,rows,make,apply}=fixture(t),plan=make();
  assert.equal(ai.detail(plan).mode,'observe');
  assert.equal(db.prepare('SELECT count(*) AS n FROM shows').get().n,0);
  const grants=[grant('101',['71']),grant('102')];
  const opened=await apply(plan,'auto',grants);
  assert.equal(opened.mode,'auto');
  const members=ai.contexts([plan]).get(plan.id).shows;
  assert.equal(members.size,2);
  for (const s of members.values()) {
    assert.equal(s.planAiMember,true);assert.equal(s.stopAtPlanEnd,true);assert.equal(s.mode,'auto');
    assert.equal(engine.analysisDeadline(s),Date.parse(plan.endsAt));
  }
  assert.equal(members.get('102').allowPause,false);
  assert.deepEqual(members.get('102').projectIds,[]);
  rows.set('102',[{id:'72',name:'新智擎项目',enabled:false}]);
  assert.deepEqual(ai.detail(plan).accounts[1].automaticProjectIds,[]);
  await assert.rejects(apply(plan,'auto',[grant('101',['71']),grant('102',['71'])]),/户 102/);
  assert.equal(ai.detail(plan).revision,opened.revision);
  const added=await apply(plan,'auto',[grant('101',['71']),grant('102',['72'])]);
  assert.deepEqual(added.accounts[1].automaticProjectIds,['72']);
  rows.clear();
  const reduced=await apply(plan,'auto',[grant('101'),grant('102',['72'])]);
  assert.deepEqual(reduced.accounts[0].automaticProjectIds,[]);
  assert.deepEqual(reduced.accounts[1].automaticProjectIds,['72']);
  const off=await apply(plan,'observe');
  assert.equal(off.mode,'observe');assert.ok(off.revision!==added.revision);
  assert.equal(db.prepare("SELECT count(*) AS n FROM shows WHERE status='ending' AND mode='observe' AND json_extract(config,'$.aiOff')=1").get().n,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM plan_capture_jobs WHERE next_at IS NOT NULL").get().n,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
});

test('整场校验、失败回滚、过时许可和同户冲突保留原场，其他排期独立',async t=>{
  const {db,ai,make,apply,time}=fixture(t),a=make(),b=make(['101']),c=make(['103']);
  const old=ai.detail(a),grants=[grant('101',['71']),grant('102')];
  await assert.rejects(apply(a,'auto',[grant('101',['71'])]),/全部投放户/);
  await assert.rejects(apply(a,'auto',[grant('101'),grant('102')]),/至少/);
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON shows WHEN json_extract(NEW.config,'$.accountId')='102'
    BEGIN SELECT RAISE(ABORT,'fixture failure'); END`);
  await assert.rejects(apply(a,'auto',grants),/fixture failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shows').get().n,0);
  assert.equal(ai.detail(a).revision,old.revision);
  db.exec('DROP TRIGGER reject_second');
  await apply(a,'observe');
  assert.throws(()=>ai.apply(a.id,{mode:'suggest',goal:'旧请求',backgroundConsent:true,expectedRevision:old.revision}),/已更新/);
  await apply(a,'auto',grants);
  await assert.rejects(apply(b,'auto',[grant('101',['71'])]),/投放户 101 已由其他场次/);
  await apply(c,'suggest');await apply(b,'suggest');
  await apply(a,'observe');
  assert.equal(ai.detail(b).mode,'suggest');assert.equal(ai.detail(c).mode,'suggest');
  time.now=Date.parse(c.endsAt);
  assert.equal(ai.detail(c).mode,'observe');assert.equal(ai.detail(c).partial,true);
  assert.equal(ai.detail(c).canConfigure,false);
  await assert.rejects(apply(c,'suggest'),/结束时间/);
  ai.engine.expirePlanAI(c.id);
  assert.equal(ai.detail(c).partial,undefined);assert.equal(ai.detail(b).partial,true);
});

test('首次授权使用同场同户同版 API 明细及当前开关回执，拒绝混入的对象、过期和异户回执',async t=>{
  const {engine,ai,rows,make,apply,time}=fixture(t),plan=make(['101']);rows.clear();
  const frame={source:'oceanengine-api',accountId:'101',company:'orgalpha',planId:plan.id,reportEdition:'both',
    sampledAt:time.now,statDate:'2026-12-03',editionReports:{standard:{status:'ok',apiReports:{ad:{dataTopic:'STD_BASIC_DATA',
      idField:'cdp_project_id',rows:[{id:'91',name:'本户项目'},{id:'92',accountId:'102'},{id:'93',edition:'marketing'}]}}}}};
  engine.fusion.latestApi=()=>frame;
  const client=engine.reportClient;
  const receipt=query=>({source:'oceanengine-api',advertiserId:query.advertiserId,edition:'standard',idField:'cdp_project_id',
    rows:query.ids.map(id=>({id,enabled:true}))});
  client.readAdSwitches=async query=>{assert.deepEqual(query.ids,['91']);return receipt(query);};
  const candidates=()=>ai.candidates(plan,ai.contexts([plan]).get(plan.id));
  assert.deepEqual((await candidates()).get('101'),[{id:'91',name:'本户项目'}]);
  client.readAdSwitches=async query=>({...receipt(query),advertiserId:'102'});
  await assert.rejects(apply(plan,'auto',[grant('101',['91'])]),/无法核实/);
  client.readAdSwitches=async query=>receipt(query);
  time.now+=60_000;
  await assert.rejects(apply(plan,'auto',[grant('101',['91'])]),/项目已变化/);
  frame.sampledAt=time.now;
  frame.planId=randomUUID();
  await assert.rejects(apply(plan,'auto',[grant('101',['91'])]),/项目已变化/);
  frame.planId=plan.id;
  const opened=await apply(plan,'auto',[grant('101',['91'])]);
  assert.equal(opened.mode,'auto');
});

test('总览跨创建分页选取当前排期、开播前实测开启的户及最近待开播场',async t=>{
  const {db,make}=fixture(t);
  const {listPlans}=await import('../src/dashboard/plans.mjs');
  const live=make(['101'],{startsAt:new Date(start-60_000).toISOString()});
  const collecting=make(['102'],{startsAt:new Date(start+550_000).toISOString()});
  const near=make(['103']);
  for (let i=0;i<53;i++) make([String(1000+i)],{startsAt:new Date(start+200_000+i*1000).toISOString()});
  const slot=db.prepare('SELECT slot_id FROM plan_account_slots WHERE plan_id=?').get(collecting.id);
  db.prepare('INSERT INTO plan_ad_checks(slot_id,auth_generation,checked_at,observation) VALUES(?,0,?,?)')
    .run(slot.slot_id,start,JSON.stringify({status:'enabled'}));
  assert.ok(!listPlans(db,null).plans.some(p=>p.id===live.id));
  const overview=listPlans(db,null,{overviewAt:start});
  assert.equal(overview.nextBefore,null);
  assert.deepEqual(overview.plans.slice(0,3).map(p=>p.id),[live.id,collecting.id,near.id]);
  assert.equal(overview.plans.length,50);
});

test('整场从托管转监控原子撤回两户未提交的自动指令，保留已派发、人工和原键回执',async t=>{
  const {engine,db,ai,rows,make,apply}=fixture(t),plan=make();
  rows.set('102',[{id:'72',name:'第二户',enabled:true}]);
  await apply(plan,'auto',[grant('101',['71']),grant('102',['72'])]);
  const members=ai.contexts([plan]).get(plan.id).shows;
  for (const s of members.values()) {
    for (const [kind,status] of [['auto','queued'],['auto','running'],['manual','queued']]) {
      const id=[s.id,kind,status].join('-');
      db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES(?,?,?,?,?,0,?,?,?)")
        .run(id,s.id,engine.clock(),s.revision,id,kind,status,'fixture');
    }
  }
  db.prepare("UPDATE shows SET blocked='网络中断' WHERE id=?").run(members.get('102').id);
  const result=await apply(plan,'suggest');assert.equal(result.mode,'suggest');
  assert.deepEqual(result.blockedAccountIds,['102']);
  for (const s of members.values()) {
    const op=id=>db.prepare('SELECT status FROM operations WHERE id=?').get(s.id+id).status;
    assert.equal(op('-auto-queued'),'skipped');assert.equal(op('-auto-running'),'running');assert.equal(op('-manual-queued'),'queued');
    assert.equal(db.prepare("SELECT status FROM operation_events WHERE operation_id=? AND phase='result'").get(s.id+'-auto-queued').status,'skipped');
  }
});

test('本机项目授权保留前导零及完整 64 位，远端开关查询不接收这些本机标识',async t=>{
  const {rows,engine,make,apply,ai}=fixture(t),plan=make(['101']);
  const ids=['00012345678901234567','0'.repeat(62)+'12'];
  rows.set('101',ids.map(id=>({id,name:id,enabled:false})));
  let queries=0;
  engine.reportClient.readAdSwitches=async()=>{queries++;throw Error('仅有本机项目证据');};
  const candidate=await ai.candidates(plan,ai.contexts([plan]).get(plan.id));
  assert.deepEqual(candidate.get('101').map(row=>row.id),ids);
  await assert.rejects(apply(plan,'auto',[grant('101',['12345678901234567'])]),/项目已变化/);
  const managed=await apply(plan,'auto',[grant('101',ids)]);
  assert.deepEqual(managed.accounts[0].automaticProjectIds,ids);
  assert.deepEqual([...ai.contexts([plan]).get(plan.id).shows.values()][0].projectIds,ids);
  assert.equal(queries,0);
});

test('到期已交接但还未发送的收场复盘可由整场关闭一并撤回',async t=>{
  const {db,engine,ai,time,make,apply}=fixture(t),plan=make();
  await apply(plan,'suggest',undefined,{reviewConsent:true});
  time.now=Date.parse(plan.endsAt);
  engine.expirePlanAI(plan.id);
  const expired=ai.detail(plan);
  assert.equal(expired.partial,true);assert.equal(expired.pendingReviews,2);
  await apply(plan,'observe');
  assert.equal(ai.detail(plan).partial,undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM ai_reviews WHERE status='cancelled'").get().n,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM shows WHERE json_extract(config,'$.aiOff')=1").get().n,2);
});

test('纯降级保留两户原收场模型和人工许可，使原自动提交许可即时失效',async t=>{
  const {engine,db,ai,rows,make,apply}=fixture(t),plan=make();
  rows.set('102',[{id:'72',name:'乙项目',enabled:true}]);
  await apply(plan,'auto',[grant('101',['71']),grant('102',['72'])],{reviewConsent:true});
  engine.accountCaptureAllowed=()=>true;
  engine.fusion.canAct=()=>true;
  const shows=[...ai.contexts([plan]).get(plan.id).shows.values()];
  const permits=shows.map(s=>({sid:s.id,rev:s.revision,pid:s.projectIds[0],source:'auto',desired:0,expected:1}));
  assert.ok(permits.every(op=>engine.canExecute(op)));
  engine.readSettings=()=>({model:'',reasoningEffort:''});
  const result=await apply(plan,'suggest',undefined,{reviewConsent:true});
  assert.equal(result.mode,'suggest');
  assert.ok(permits.every(op=>!engine.canExecute(op)));
  for (const s of shows) {
    assert.equal(engine.need(s.id).manualRevision,s.revision);
    assert.deepEqual({...db.prepare('SELECT model,status FROM ai_reviews WHERE sid=?').get(s.id)},{model:'offline',status:'armed'});
  }
});

test('整场确认策略随权限版本原子生效，托管接管起点与策略修改、退出和重入分别记录',async t=>{
  const {db,engine,ai,time,make,apply}=fixture(t),plan=make(),grants=[grant('101',['71']),grant('102')];
  const policy={allowFrom:'scheduledStart',spendAlertFen:10000,review:{windowSec:300,lagSec:null}};
  const before=ai.detail(plan),first=await apply(plan,'auto',grants,{policyV1:policy});
  assert.deepEqual(first.policyV1,policy);
  assert.equal(first.policyGeneration,1);
  assert.equal(first.policyConfirmedAt,start);
  assert.equal(first.policyStatus.allowed,false);
  assert.match(first.policyStatus.reason,/开播/);
  const members=()=>[...ai.contexts([plan]).get(plan.id).shows.values()];
  assert.ok(members().every(s=>s.managedFrom===start && s.policyGeneration===1 && s.policyV1.review.lagSec===null));
  const nextPolicy={...policy,spendAlertFen:8000,review:{windowSec:120}};
  time.now+=1000;
  const next=await apply(plan,'auto',grants,{policyV1:nextPolicy});
  assert.ok(members().every(s=>s.managedFrom===start && s.revision===2 && s.policyV1.review.lagSec===null));
  assert.ok(next.policyGeneration>first.policyGeneration);
  assert.throws(()=>ai.apply(plan.id,{expectedRevision:first.revision,mode:'auto',grants,policyV1:policy}),{status:409});
  await assert.rejects(apply(plan,'auto',grants),{status:409});
  assert.equal(ai.detail(plan).revision,next.revision);
  assert.ok(before.revision!==next.revision);
  time.now+=1000;
  const downgraded=await apply(plan,'suggest');
  assert.deepEqual(downgraded.policyV1,next.policyV1);
  assert.ok(members().every(s=>s.mode==='suggest' && s.managedFrom===start));
  time.now+=1000;
  await apply(plan,'auto',grants,{policyV1:next.policyV1});
  assert.ok(members().every(s=>s.mode==='auto' && s.managedFrom===start+3000));
  const firstVersion=db.prepare('SELECT policy,confirmed_at FROM plan_policy_versions WHERE plan_id=? AND generation=?').get(plan.id,1);
  assert.deepEqual(JSON.parse(firstVersion.policy),policy);
  assert.equal(firstVersion.confirmed_at,start);
  engine.readSettings=()=>{throw Error('模型离线');};
  await apply(plan,'observe',undefined,{policyV1:'旧客户端残留表单'});
  assert.equal(ai.detail(plan).mode,'observe');
  assert.deepEqual(ai.detail(plan).policyV1,next.policyV1);
});

test('转人工保留选定的已有复盘，不再分析和派发，也不把在途回执改为结束',async t=>{
  const {db,engine,ai,make,apply}=fixture(t),plan=make(),grants=[grant('101',['71']),grant('102')];
  await apply(plan,'auto',grants,{reviewConsent:true,policyV1:{allowFrom:'confirmation'}});
  const context=ai.contexts([plan]).get(plan.id),s=context.shows.get('101');
  for (const status of ['queued','uncertain']) db.prepare(
    "INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES(?,?,?,?,?,0,'auto',?,'测试')"
  ).run(status,s.id,start,1,status,status);
  engine.readSettings=()=>{throw Error('离线交接不能读取模型');};
  db.exec('BEGIN IMMEDIATE');
  let ids;
  try {ids=ai.handoffMembers(context,{keepReview:true});db.exec('COMMIT');} catch(error) {db.exec('ROLLBACK');throw error;}
  ai.invalidate(ids);
  assert.equal(ids.length,2);
  assert.equal(engine.need(s.id).status,'ending');
  assert.equal(engine.need(s.id).mode,'observe');
  assert.equal(db.prepare("SELECT status FROM operations WHERE id='queued'").get().status,'skipped');
  assert.equal(db.prepare("SELECT status FROM operations WHERE id='uncertain'").get().status,'uncertain');
  assert.equal(engine.reviews.state(s.id).status,'armed');
  assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE source='close'").get().n,0);
  assert.equal(engine.canExecute({sid:s.id,rev:1,pid:'71',desired:0,source:'auto'}),false);
});

test('同号排期的初始许可版本在两家公司之间不可重放',t=>{
  const a=fixture(t),b=fixture(t,'orgbravo'),id=randomUUID(),pa=a.make(accounts,{id}),pb=b.make(accounts,{id});
  const expectedRevision=a.ai.detail(pa).revision;
  assert.throws(()=>b.ai.apply(pb.id,{expectedRevision,mode:'suggest',goal:'相同目标',backgroundConsent:true,
    policyV1:{allowFrom:'confirmation'}}),{status:409});
  assert.equal(b.ai.detail(pb).mode,'observe');
});

test('断网可用旧客户端逐户缩小托管清单，所有待启停立即失效，未撤方向不扩权',async t=>{
  const {db,ai,engine,make,apply}=fixture(t),plan=make(),grants=[{...grant('101',['71']),allowEnable:true},grant('102')];
  await apply(plan,'auto',grants,{policyV1:{spendAlertFen:2000}});
  const s=ai.contexts([plan]).get(plan.id).shows.get('101');
  db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('before-shrink',?,?,?,'71',1,'auto','queued','测试')")
    .run(s.id,start,s.revision);
  engine.readSettings=()=>{throw Error('离线缩小清单不能访问模型');};
  engine.planCandidateReader=()=>{throw Error('离线缩小清单不能读取候选');};
  const data={expectedRevision:ai.detail(plan).revision,mode:'auto',backgroundConsent:true,grants:[grant('101',['71']),grant('102')]};
  const reduced=ai.apply(plan.id,data);
  assert.equal(reduced.accounts[0].allowEnable,false);
  assert.equal(reduced.accounts[0].allowPause,true);
  assert.equal(reduced.policyV1.spendAlertFen,2000);
  assert.equal(db.prepare("SELECT status FROM operations WHERE id='before-shrink'").get().status,'skipped');
  assert.throws(()=>ai.apply(plan.id,{...data,expectedRevision:reduced.revision,grants}),{status:409});
});

test('独立场次离线缩小自动子集保留无关人工单笔与原收场清单',async t=>{
  const {engine,ai,make,db}=fixture(t),plan=make(['101'],{startsAt:new Date(start-60000).toISOString()});
  const {sessionId}=engine.start({planId:plan.id,accountId:'101',anchor:plan.anchor,goal:'观察获客成本',mode:'auto',
    backgroundConsent:true,allowEnable:true,allowPause:true,intervalSec:60,projectIds:['71','72'],timeZone:'Asia/Shanghai'});
  const opId=engine.manual({sessionId,projectId:'72',expected:true,enabled:false,key:'manual-before-reduction'}).id;
  engine.readSettings=()=>{throw Error('本地降权');};
  const detail=ai.apply(plan.id,{expectedRevision:ai.detail(plan).revision,mode:'auto',backgroundConsent:true,grants:[grant('101',['71'])]});
  assert.deepEqual(detail.accounts[0].automaticProjectIds,['71']);
  assert.deepEqual(engine.need(sessionId).projectIds,['71','72']);
  const op=db.prepare('SELECT * FROM operations WHERE id=?').get(opId);
  assert.equal(op.status,'queued');assert.equal(engine.canExecute(op),true);
});

test('排队时冻结原策略号供跨版本回读查证，不会套用后来的追评窗口',async t=>{
  const {engine,db,ai,make,apply}=fixture(t),plan=make(),grants=[grant('101',['71']),grant('102')];
  const first=await apply(plan,'auto',grants,{policyV1:{review:{windowSec:120,lagSec:0}}});
  const s=ai.contexts([plan]).get(plan.id).shows.get('101');
  engine.enqueue(s,{id:'first-action',pid:'71',expected:true,desired:false,source:'manual',reason:'本人确认'});
  const second=await apply(plan,'auto',grants,{policyV1:{review:{windowSec:180,lagSec:null}}});
  const op=db.prepare("SELECT * FROM operations WHERE id='first-action'").get();
  assert.equal(op.policy_generation,first.policyGeneration);
  assert.notEqual(op.policy_generation,second.policyGeneration);
});

test('浏览器使用相同绝对截止，账本提交耗时 5ms 仍可交付，真正过期则拒绝',async t=>{
  const accountId='101',projectId='71',minute=60_000;
  let scheduled;
  const {db,engine,ai,make,apply,time}=fixture(t,'orgalpha',(db,clock)=>{
    const upstream=managedReportClient({accountId,projectId,clock});
    const paid=()=>Math.floor((clock()-start)/minute);
    const spend=edition=>edition==='standard'?4500+100*paid():9200;
    const platformTime=()=>new Date(clock()+8*3600_000).toISOString();
    const reportClient={...upstream,
      async readReportRange(id,from,to,options) {
        const report=await upstream.readReportRange(id,from,to,options);
        report.totals.spendFen=report.days[0].spendFen=spend(options.edition);
        return report;
      },
      async readReportDetails(query,options) {
        const report=await upstream.readReportDetails(query,options);
        for (const row of report.rows) row.spendFen=spend(query.edition);
        return report;
      }};
    scheduled=planCapture(db,reportClient,ids=>assert.deepEqual(ids,[accountId]),clock,{readAdAvailability:({accountId:requested})=>{
      assert.equal(requested,accountId);
      return {source:'oceanengine-browser',accountId,statDate:platformTime().slice(0,10),readAt:clock(),
        status:'enabled',edition:'marketing',id:projectId,managedReadAt:clock(),
        managedCandidates:[{id:projectId,name:'智擎项目',enabled:false}]};
    }});
    let previous;
    return {reportClient,latestApi:scheduled.latestApi,accountCaptureAllowed:scheduled.accountCaptureAllowed,
      accountReadAllowed:scheduled.accountReadAllowed,planCandidateReader:scheduled.managedCandidates,close:scheduled.close,
      ai:{analyze:async()=>({summary:'按本户可比窗口判断',decisions:[{projectId,action:'enable',reason:'核对开启时效'}]})},
      platform:{capture({accountId:requested,browserEdition}) {
        assert.equal(requested,accountId);
        const iso=platformTime(),day=iso.slice(0,10),updated=iso.slice(5,10)+' '+iso.slice(11,16)+'更新';
        if (browserEdition==='legacy') {
          const metrics={spend:spend('marketing')/100,shows:5,clicks:1,paid:0};
          return {accountId,date:day,edition:'旧版',updated,totalCount:1,summary:metrics,
            units:[{id:projectId,projectId:'72',name:'标准版单元',enabled:true,...metrics,material:{kind:'empty',totalCount:0,rows:[]}}]};
        }
        assert.equal(browserEdition,'zhiqing');
        return {accountId,day,updated,pageUpdates:[{page:1,updated}],projects:[{id:projectId,name:'智擎项目',switchOn:false,
          spend:spend('standard')/100,pay:paid(),impr:30,clicks:2,materialCount:0,materials:[]}]};
      }},
      ledger:{configure(){},record(_s,packet) {
        const current=packet.reports[0]?.projects[0];
        if (!current) return {accounts:[{status:'error'}],recentDecisionReady:false};
        const comparable=previous && current.spend>=previous.spend && current.pay>=previous.pay;
        const recent=comparable && {spendYuan:current.spend-previous.spend,orders:current.pay-previous.pay};
        previous=current;
        return {accounts:[{status:comparable?'ok':'baseline'}],recentDecisionReady:!!comparable,...(recent && {recent})};
      }}};
  });
  const plan=make([accountId],{startsAt:new Date(start).toISOString()});
  const baseWall=Date.now(),deadline=start+2*minute;
  t.mock.method(Date,'now',()=>baseWall+(time.now-start));
  await scheduled.tick();
  await apply(plan,'auto',[{...grant(accountId,[projectId]),allowEnable:true}],{policyV1:{allowFrom:'confirmation',
    objective:'controlAttributedCost',targetCostFen:100,review:{windowSec:60,lagSec:0}}});
  const s=ai.contexts([plan]).get(plan.id).shows.get(accountId),signal=engine.shutdown.signal;
  await engine.browserStep(signal,engine.row(s.id));
  for (const at of [start,start+minute]) {
    time.now=at;
    await scheduled.tick();
    await engine.browserStep(signal,engine.row(s.id));
    await engine.fusionApiStep(signal);
    await engine.analyzeStep(signal);
  }
  const op=db.prepare('SELECT * FROM operations WHERE sid=?').get(s.id);
  assert.equal(op?.status,'queued',JSON.stringify(engine.state(s.id).decisions[0]));
  time.now=deadline-500;
  const permit=engine.executionPermission(op);
  assert.equal(permit.allowed,true,JSON.stringify(permit));
  assert.equal(permit.expiresAt,deadline);
  const absolute=engine.autoSubmissionDeadline(s,op,permit.expiresAt);
  assert.equal(absolute,baseWall+2*minute);
  engine.switchRequests.set(op,{permission:new AbortController()});
  time.now+=5;
  const delivered=engine.trackSwitchCommit(op,absolute,500);
  assert.equal(typeof delivered,'function');delivered(false);
  time.now=deadline;
  assert.throws(()=>engine.trackSwitchCommit(op,absolute,500),/失效/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND phase='dispatched'").get(op.id).n,1);
});

test('整场部分覆盖时详情列出实际逐户模式、缺席户与关闭状态',async t=>{
  const {db,ai,make,apply}=fixture(t),plan=make(),grants=[grant('101',['71']),grant('102')];
  await apply(plan,'auto',grants);
  db.prepare("UPDATE shows SET status='stopped',mode='observe',config=json_set(config,'$.aiOff',json('true')) WHERE json_extract(config,'$.accountId')='102'").run();
  const d=ai.detail(plan);
  assert.equal(d.partial,true);
  assert.deepEqual(d.accounts.map(({accountId,mode,aiOff})=>({accountId,mode,aiOff})),
    [{accountId:'101',mode:'auto',aiOff:false},{accountId:'102',mode:null,aiOff:false}]);
});

test('已启用整场策略并关闭 AI 后，独立创建和独立监控升级均不能绕过锁，旧缺快照托管也禁止发许可',async t=>{
  const {db,engine,ai,make,apply,time}=fixture(t),plan=make(['101']),g=[grant('101',['71'])];
  await apply(plan,'auto',g,{policyV1:{lockedProjects:[{accountId:'101',projectId:'71'}]}});
  const old=ai.contexts([plan]).get(plan.id).shows.get('101');
  await apply(plan,'observe');
  db.prepare("UPDATE shows SET status='stopped' WHERE id=?").run(old.id);
  time.now=start+60000;
  const params={planId:plan.id,accountId:'101',anchor:plan.anchor,goal:'独立监控',timeZone:'UTC',intervalSec:60,
    allowEnable:false,allowPause:true,projectIds:['71'],backgroundConsent:true};
  assert.throws(()=>engine.start({...params,mode:'auto'}),{status:409});
  const {sessionId}=engine.start({...params,mode:'observe'});
  assert.throws(()=>engine.mode({sessionId,mode:'auto',backgroundConsent:true}),{status:409});
  db.prepare("UPDATE shows SET mode='auto' WHERE id=?").run(sessionId);
  engine.fusion.canAct=()=>true;engine.accountCaptureAllowed=()=>true;
  const op={sid:sessionId,pid:'71',source:'auto',desired:0,rev:engine.need(sessionId).revision};
  assert.equal(engine.executionPermission(op).code,'policyVersion');
  assert.equal(engine.canExecute({...op,source:'manual'}),true);
  engine.mode({sessionId,mode:'observe'});
  assert.equal(engine.need(sessionId).mode,'observe');
});

test('交接后该户仍有未决原指令时新独立托管须等待，独立只读监控仍能开启',async t=>{
  const {db,engine,ai,make,apply,time}=fixture(t),plan=make(['101']),g=[grant('101',['71'])];
  await apply(plan,'auto',g);
  const old=ai.contexts([plan]).get(plan.id).shows.get('101');
  db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('pending-receipt',?,?,1,'71',0,'auto','uncertain','待核')")
    .run(old.id,start);
  await apply(plan,'observe');
  db.prepare("UPDATE shows SET status='stopped' WHERE id=?").run(old.id);
  time.now=start+60000;
  const data={accountId:'101',anchor:plan.anchor,goal:'独立观察',timeZone:'UTC',intervalSec:60,
    allowEnable:false,allowPause:true,projectIds:['71'],backgroundConsent:true,mode:'auto'};
  assert.throws(()=>engine.start(data),{status:409});
  const {sessionId}=engine.start({...data,mode:'observe',allowPause:false,projectIds:[]});
  assert.equal(engine.need(sessionId).mode,'observe');
});

test('本场显式跨户分享可单独离线撤回，关 AI 后恢复监控不会继承上一轮分享',async t=>{
  const {ai,engine,make,apply}=fixture(t),plan=make(),g=[grant('101',['71']),grant('102')];
  const policy={allowFrom:'confirmation',sharePlanSummary:true,spendAlertFen:60000};
  const first=await apply(plan,'auto',g,{policyV1:policy});
  assert.equal(first.policyV1.sharePlanSummary,true);
  assert.equal(first.sharePlanSummaryActive,true);
  const prior=ai.contexts([plan]).get(plan.id).shows.get('101');
  const remove={expectedRevision:first.revision,mode:'auto',backgroundConsent:true,grants:g,policyV1:{...policy,sharePlanSummary:false}};
  assert.equal(ai.isLocalDowngrade(ai.contexts([plan]).get(plan.id),remove),true);
  const read=engine.readSettings;
  engine.readSettings=()=>{throw Error('本地撤回分享不依赖模型');};
  const shrunk=ai.apply(plan.id,remove);
  assert.ok(shrunk.policyGeneration>first.policyGeneration);
  assert.equal(shrunk.policyV1.sharePlanSummary,false);
  assert.equal(shrunk.policyV1.spendAlertFen,60000);
  assert.equal(ai.policyMatches(prior),false);
  engine.readSettings=read;
  await apply(plan,'suggest',undefined,{policyV1:policy});
  assert.equal((await apply(plan,'observe')).sharePlanSummaryActive,false);
  const next=await apply(plan,'suggest');
  assert.equal(next.policyV1.sharePlanSummary,false);
});

test('越过整场关停确认直接操作成员无法产生仅关许可，旧账本 closing 状态不能独自授权',async t=>{
  const {ai,engine,db,make,apply}=fixture(t),plan=make(['101']);
  await apply(plan,'auto',[grant('101',['71'])]);
  const s=ai.contexts([plan]).get(plan.id).shows.get('101');
  assert.throws(()=>engine.stop({sessionId:s.id,closeProjects:true}),{status:409});
  db.prepare("UPDATE shows SET status='closing',revision=revision+1 WHERE id=?").run(s.id);
  const close={sid:s.id,rev:engine.need(s.id).revision,pid:'71',desired:0,source:'close'};
  assert.equal(engine.canExecute(close),false);
});

test('仅授权预算的父项目参与双源观测，不获得启停、独立单笔或旧关停权限，撤权保留原版本',async t=>{
  const {ai,engine,make,apply}=fixture(t),plan=make(['101']),g=[grant('101')];
  const budget={accountId:'101',projectId:'71',edition:'standard',kind:'budget',direction:'increase',expiresAt:start+500000,
    automatic:false,minFen:10000,maxFen:100000,maxDeltaFen:10000,maxTotalDeltaFen:30000,maxCount:3,cooldownSec:60};
  const policyV1={allowFrom:'confirmation',budgetAllocation:{totalFen:100000,accounts:[{accountId:'101',limitFen:100000}]},extraGrants:[budget]};
  const result=await apply(plan,'auto',g,{policyV1});
  const s=ai.contexts([plan]).get(plan.id).shows.get('101');
  assert.deepEqual(s.observedProjectIds,['71']);
  assert.deepEqual(result.accounts[0].automaticProjectIds,[]);
  assert.equal(engine.canExecute({sid:s.id,rev:s.revision,pid:'71',desired:1,expected:0,source:'auto'}),false);
  assert.throws(()=>engine.manual({sessionId:s.id,projectId:'71',enabled:false,expected:true,key:'budget-only'}));
  await assert.rejects(apply(make(['101']),'auto',[grant('101',['71'])]),{status:409});
  assert.equal(engine.managedPolicyPermission(s,{projectId:'71',roundId:'none',increase:true,expectedEnabled:true},start).allowed,false);
  // Removing the last extra grant can always keep watching locally, without a fabricated switch permission.
  engine.readSettings=()=>{throw Error('撤权不能调用模型');};
  const reduced=ai.apply(plan.id,{mode:'suggest',expectedRevision:result.revision,backgroundConsent:true,policyV1:{...policyV1,extraGrants:[]}});
  assert.equal(reduced.mode,'suggest');
  assert.ok(reduced.policyGeneration>result.policyGeneration);
  const revoked=[];
  engine.ledger.revokeManaged=async data=>{revoked.push(data);return {revokedThrough:data.revision};};
  await engine.waitForRevokedSubmission();
  assert.deepEqual(revoked.map(({id,revision})=>[id,revision]),[[s.id,s.revision]]);
  assert.equal(engine.managedPolicyPermission(s,{projectId:'71',roundId:'none',increase:false,expectedEnabled:true},start).allowed,false);
});

test('仅新增细粒度授权也须核对本户父项目，错误项目不得部分创建成员',async t=>{
  const {db,make,apply}=fixture(t),plan=make(['101','102']);
  const extraGrants=[{accountId:'102',projectId:'71',edition:'standard',kind:'materialSwitch',direction:'pause',materialId:'11',
    expiresAt:start+100000,automatic:false,maxCount:1,cooldownSec:30}];
  await assert.rejects(apply(plan,'auto',[grant('101'),grant('102')],{policyV1:{extraGrants}}),e=>e.status===409 && e.message.includes('102'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM shows').get().n,0);
});

test('旧净成交策略在普通编辑中保留，缺商户来源不允许新增该目标，降权仍本地可用',async t=>{
  const {db,ai,make,apply}=fixture(t),plan=make(['101']),g=[grant('101',['71'])];
  const legacy={allowFrom:'confirmation',objective:'netPayment',targetNetPaymentFen:100000};
  await assert.rejects(apply(plan,'auto',g,{policyV1:legacy}),/商户/);
  db.prepare("INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,'观察获客成本')").run(plan.id);
  db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,1,?,?,?)')
    .run(plan.id,start-1,JSON.stringify(legacy),'legacy-fixture');
  const updated=await apply(plan,'auto',g,{policyV1:{allowFrom:'confirmation',spendAlertFen:80000}});
  assert.equal(updated.policyV1.targetNetPaymentFen,100000);
  assert.equal(updated.policyV1.objective,'netPayment');
  assert.equal(updated.policyStatus.allowed,false);
  assert.match([updated.policyStatus.reason,...updated.policyStatus.warnings].join(' '),/暂不可用/);
  await assert.rejects(apply(plan,'auto',g,{policyV1:null}),{status:409});
  assert.equal((await apply(plan,'observe')).mode,'observe');
});

test('旧启停许可单独撤权按户等待账本水位；B 户失败不妨碍 A 户收到本户撤权',async t=>{
  const {db,engine,ai,rows,make,apply}=fixture(t),plan=make();
  rows.set('102',[{id:'72',enabled:false}]);
  await apply(plan,'auto',[grant('101',['71']),grant('102',['72'])]);
  const members=ai.contexts([plan]).get(plan.id).shows,A=members.get('101'),B=members.get('102');
  await apply(plan,'observe');
  const owed=()=>db.prepare('SELECT sid FROM managed_ledger_revocations ORDER BY sid').all().map(x=>x.sid);
  assert.deepEqual(owed().sort(),[A.id,B.id].sort());
  const calls=[];
  engine.ledger.revokeManaged=async ({id,revision})=>{calls.push(id);return {revokedThrough:id===B.id?revision-1:revision};};
  await assert.rejects(engine.waitForRevokedSubmission('102'),/撤权/);
  await engine.waitForRevokedSubmission('101');
  assert.deepEqual(calls,[B.id,A.id]);
  assert.deepEqual(owed(),[B.id]);
  engine.ledger.revokeManaged=async ({revision})=>({revokedThrough:revision});
  await engine.waitForRevokedSubmission('102');
  assert.deepEqual(owed(),[]);
});

test('同户同父的已点击或核实的类型化调整进入整场开启冷却和窗口，不混用其他项目及未点击测试',async t=>{
  const {db,engine,ai,make,apply,time}=fixture(t),plan=make(['101']);
  const policy={allowFrom:'confirmation',enableCooldownSec:60,minSamples:2};
  await apply(plan,'auto',[grant('101',['71'])],{policyV1:policy});
  const s=ai.contexts([plan]).get(plan.id).shows.get('101'),now=time.now;
  db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES('round',?,?,?,'{}','{}','done')").run(s.id,now,s.revision);
  const add=(key,pid,kind,status,clicked,at)=>{
    db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,at,expires_at,expected_revision,digest,action,evidence)
      VALUES(?,?,?,'101',?,?,'increase','round',?,?,?,'fixture','digest','{}','{}')`).run(key,plan.id,s.id,pid,kind,s.revision,now-60000,now+60000);
    db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,request_digest,source,at,updated_at,status,book,delta_fen,clicked)
      VALUES(?,?,?,'101',?,?,'increase','',?,?,'fixture','confirmed',?,?,?,'{}',0,?)`).run(key,plan.id,s.id,pid,kind,key,key,now-60000,at,status,clicked);
    db.prepare('INSERT INTO managed_action_events(action_id,at,phase) VALUES(?,?,?)').run(key,at,clicked?'clicked':status==='verified'?'readback':'not_clicked');
  };
  const evidence={complete:true,fresh:true,observedSpendFen:500,asOf:now,expiresAt:now+10000};
  const frame=()=>({evidence,plan,points:[]});
  add('other','72','bid','verified',1,now-100);
  add('noop','71','premiumSwitch','unchanged',0,now-200);
  assert.equal(engine.projectInputs(s,'71',true,'round',frame(),now).lastChangeAt,undefined);
  add('earlier','71','budget','verified',null,now-1000);
  assert.equal(engine.projectInputs(s,'71',true,'round',frame(),now).lastChangeAt,now-1000);
  add('latest','71','materialSwitch','verified',1,now-300);
  const input=engine.projectInputs(s,'71',true,'round',frame(),now);
  assert.equal(input.lastChangeAt,now-300);
  assert.equal(engine.policyPermission(s,{pid:'71',desired:true,expected:true,round_id:'round'},frame(),now).code,'cooldown');
});

test('某户账本撤权失败时，引擎仍等待该户已交付的浏览器许可结束后才向调用者返回错误',async t=>{
  const {engine,make,apply}=fixture(t),plan=make(['101']);
  await apply(plan,'auto',[grant('101',['71'])]);await apply(plan,'observe');
  const ledgerAttempt=Promise.withResolvers(),delivery=Promise.withResolvers();
  engine.ledger.revokeManaged=async()=>{ledgerAttempt.resolve();throw Error('测试账本离线');};
  engine.managedActions.waitForRevokedSubmission=id=>{assert.equal(id,'101');return delivery.promise;};
  let result;
  const finish=engine.waitForRevokedSubmission('101').then(()=>{result='success';},e=>{result=e;});
  try {
    await ledgerAttempt.promise;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(result,undefined,'已送浏览器的许可尚未返回时不得提前向 HTTP 返回撤权错误');
  } finally {delivery.resolve();}
  await finish;
  assert.match(result?.message??'',/账本离线/);
});

test('上一场已停止但旧账本版本仍未撤回，下一场同户不能获得新写许可；其他户照常',async t=>{
  const {db,ai,engine,make,apply,rows}=fixture(t),old=make(['101']);
  await apply(old,'auto',[grant('101',['71'])]);
  const s=ai.contexts([old]).get(old.id).shows.get('101');
  await apply(old,'observe');
  db.prepare("UPDATE shows SET status='stopped' WHERE id=?").run(s.id);
  const next=make(['101']);
  await assert.rejects(apply(next,'auto',[grant('101',['71'])]),/撤权/);
  rows.set('102',[{id:'72',enabled:true}]);
  assert.equal((await apply(make(['102']),'auto',[grant('102',['72'])])).mode,'auto');
  engine.ledger.revokeManaged=async ({revision})=>({revokedThrough:revision});
  await engine.waitForRevokedSubmission('101');
  assert.equal((await apply(next,'auto',[grant('101',['71'])])).mode,'auto');
});

test('M1 已同步的项目启停会员升级时重新登记既有版本并撤旧，不增加动作授权，重复打开不重置进度',async t=>{
  const {db,ai,engine,make,apply}=fixture(t),plan=make(['101']);
  await apply(plan,'auto',[grant('101',['71'])]);
  const old=ai.contexts([plan]).get(plan.id).shows.get('101');
  // Simulate M1 before the new trigger existed. The local row had already applied
  // revision 2 and has no typed grants. The original permissions stay identical.
  db.exec('DROP TRIGGER retire_plan_member_authority');
  db.prepare('UPDATE shows SET revision=2,applied=2 WHERE id=?').run(old.id);
  initManagedPolicy(db);
  const updated=engine.need(old.id);
  assert.equal(updated.revision,2);
  assert.equal(engine.row(old.id).applied,1);
  assert.deepEqual(updated.projectIds,old.projectIds);
  assert.equal(updated.policyV1?.extraGrants,undefined);
  assert.equal(db.prepare('SELECT revision FROM managed_ledger_revocations WHERE sid=?').get(old.id).revision,1);
  let cutoff;
  engine.ledger.revokeManaged=async ({revision})=>{cutoff=revision;return {revokedThrough:revision};};
  await engine.waitForRevokedSubmission('101');
  assert.equal(cutoff,1);
  db.prepare('UPDATE shows SET applied=2 WHERE id=?').run(old.id);
  initManagedPolicy(db);
  assert.equal(engine.row(old.id).applied,2);
  assert.equal(db.prepare('SELECT 1 FROM managed_ledger_revocations WHERE sid=?').get(old.id),undefined);
});

test('新经营目标拒绝退款衍生口径，明确归因付费可用，已存旧文本仍能关闭授权',async t=>{
  const {db,ai,engine,make,apply}=fixture(t),plan=make(['101']);
  await assert.rejects(apply(plan,'suggest',undefined,{goal:'按扣退后净单量加预算'}),/经营目标/);
  const standalone={accountId:'101',anchor:'离线主播',goal:'优先优化退款率',timeZone:'UTC',intervalSec:60,
    allowEnable:false,allowPause:false,projectIds:[],backgroundConsent:true,mode:'suggest'};
  assert.throws(()=>engine.start(standalone),/经营目标/);
  await apply(plan,'suggest',undefined,{goal:'观察平台归因付费'});
  const s=ai.contexts([plan]).get(plan.id).shows.get('101');
  db.prepare("UPDATE shows SET config=json_set(config,'$.goal',?) WHERE id=?").run('历史退款率目标',s.id);
  db.prepare('UPDATE live_plan_ai SET goal=? WHERE plan_id=?').run('历史退款率目标',plan.id);
  assert.equal((await apply(plan,'observe')).mode,'observe');
});

test('断开全局模型连接也会撤销关停中预留的问答与复盘，不推进独立关停版本',async t=>{
  const prior=process.env.AI_OCEAN_PLAN_SHUTDOWN;process.env.AI_OCEAN_PLAN_SHUTDOWN='1';
  t.after(()=>{if(prior==null) delete process.env.AI_OCEAN_PLAN_SHUTDOWN;else process.env.AI_OCEAN_PLAN_SHUTDOWN=prior;});
  const {ai,engine,make,apply}=fixture(t),plan=make(['101']);
  await apply(plan,'auto',[grant('101',['71'])],{reviewConsent:true});
  engine.checkAccounts=async ids=>{assert.deepEqual(ids,['101']);};
  engine.ledger.inventory=async s=>({accountId:s.accountId,revision:3,projectLimitsFen:{'71':{}}});
  const before=await engine.shutdownPlans.preview(plan.id),sid=before.members[0].sid;
  await engine.shutdownPlans.submit(plan.id,{requestKey:randomUUID(),expectedRevision:before.revision,digest:before.digest,expiresAt:start+100000,
    keepReview:true,members:[{accountId:'101',intent:'close',projectIds:['71']}]});
  const closing=engine.need(sid),generation=ai.contexts([plan]).get(plan.id).generation;
  assert.equal(closing.aiOff,false);assert.equal(engine.reviews.state(sid).status,'armed');
  engine.pauseAnalysis();
  assert.equal(engine.need(sid).aiOff,true);
  assert.equal(engine.reviews.state(sid).status,'cancelled');
  assert.equal(engine.need(sid).revision,closing.revision);
  assert.equal(ai.contexts([plan]).get(plan.id).generation,generation);
});
