import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDashboard} from '../src/dashboard/store.mjs';
import {initOperationEvents,appendOperationEvent} from '../src/dashboard/operation-events.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {DatabaseSync} from 'node:sqlite';
import {ManagedFusion} from '../src/dashboard/managed-fusion.mjs';
import {renderLiveWall} from '../src/dashboard/web/live-wall.mjs';

const start=Date.parse('2026-12-04T00:00:00Z');
const at=seconds=>start+seconds*1000;
const iso=seconds=>new Date(at(seconds)).toISOString();
const json=JSON.stringify;

function fixture(t,{events=true,company='orgalpha'}={}) {
  const dir=mkdtempSync(join(tmpdir(),'wall-activity-'));
  const store=openDashboard(dir,{company}),db=store.db;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  if (events) initOperationEvents(db);
  else {
    // openDashboard now installs review and receipt tables together. Recreate the
    // pre-receipt layout only in this empty, isolated legacy fixture.
    db.exec(`DROP TRIGGER IF EXISTS operation_event_on_queue;
      DROP TRIGGER IF EXISTS operation_event_legacy_queue;
      DROP INDEX IF EXISTS operations_recent_activity;
      DROP TABLE IF EXISTS operation_events;`);
    if (db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='activity_at'").get()) {
      db.exec('ALTER TABLE operations DROP COLUMN activity_at');
    }
  }
  const plan=(fields={})=>savePlan(db,{id:randomUUID(),accountIds:['001'],anchor:'甲',douyinId:'anchor',
    startsAt:iso(0),endsAt:iso(120),autoCollect:false,...fields});
  function show(fields={},second=0) {
    const id=randomUUID();
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)")
      .run(id,json({anchor:'甲',accountId:'001',...fields}),at(second),at(second));
    return id;
  }
  function sample(sid,second,{analysis='off',note=null,summary={},data=summary,result=null,packet=null}={}) {
    const id=randomUUID();
    db.prepare('INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis,note,result) VALUES(?,?,?,1,?,?,?,?,?,?)')
      .run(id,sid,at(second),json(data),json(summary),packet,analysis,note,result==null?null:json(result));
    return id;
  }
  function op(sid,second,{round=null,source='manual',pid='501',expected=true,desired=false,status='verified',observed=false,note='原键回执'}={}) {
    const id=randomUUID();
    db.prepare('INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note,observed) VALUES(?,?,?,1,?,?,?,?,?,?,?,?)')
      .run(id,sid,at(second),pid,expected==null?null:Number(expected),Number(desired),source,round,status,note,observed==null?null:Number(observed));
    return id;
  }
  const wall=(plan,second=120)=>enrichLivePlans(db,[plan],at(second),{detail:true})[0].wall;
  return {plan,show,sample,op,wall,db};
}

function fusionHistory(db) {
  let now=start;
  const ledger=new ManagedFusion(db,{clock:()=>now});
  return {
    gap(sid,second,reason) {
      now=at(second);
      ledger.gap({id:sid},reason);
    },
    claim(sid,second,round,apiSecond,{planId=null,revision=1,analysis='done'}={}) {
      now=at(second);
      const frame={source:'oceanengine-api',sampledAt:at(apiSecond),editionReports:{},planId};
      assert.equal(ledger.claim({id:sid,revision},{id:round},frame),true);
      db.prepare('UPDATE samples SET analysis=?,note=NULL WHERE id=?').run(analysis,round);
    },
  };
}

test('同轮启停合并原指令与实页证据，期后只读复核归原键，保留建议、原值和草案',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  const round=f.sample(sid,2,{analysis:'done',result:{summary:'建议复查',
    decisions:[{projectId:'501',action:'pause',reason:'最近付费不足'},{projectId:'502',action:'enable',reason:'可尝试开启'},
      {projectId:'503',action:'hold',reason:'成本稳定'}],
    proposals:[{kind:'budget',projectId:'502',target:'250 元',reason:'预算建议',reviewWhen:'下一轮'},
      {kind:'bid',projectId:'502',target:'8 元',reason:'出价建议',reviewWhen:'下一轮'},
      {kind:'create',projectId:null,target:'另建草稿',reason:'拓展素材',reviewWhen:'人工确认'}]},
    data:{projects:[{id:'501',enabled:true},{id:'502',enabled:false,budget:'200 元',bid:0},{id:'503',enabled:true}]}});
  const id=f.op(sid,3,{source:'auto',round,status:'queued',observed:null,note:'最近付费不足'});
  const event=(second,phase,status,value=null,note=null)=>appendOperationEvent(f.db,id,at(second),phase,status,note,value);
  event(3.1,'precheck','observed',true);
  event(3.2,'dispatched','dispatched');
  event(3.3,'browser','clicked');
  event(3.4,'readback','observed',true);
  event(4,'result','uncertain',true,'平台仍返回开启');
  event(128,'recheck','running');
  event(129,'readback','observed',false);
  event(130,'recheck','verified',false,'按原键重新读取');
  f.db.prepare("UPDATE operations SET status='verified',observed=0,note='按原键重新读取' WHERE id=?").run(id);
  const earlier=f.wall(p,100),before=earlier.activity.find(r=>r.id===id);
  assert.deepEqual([before.status,before.observed,before.readbackObserved,before.note],['uncertain',true,true,'平台仍返回开启']);
  const legacy=earlier.actions.find(r=>r.id===id);
  assert.deepEqual([legacy.status,legacy.observed,legacy.note],[before.status,before.observed,before.note]);
  const detail=enrichLivePlans(f.db,[p],at(150),{detail:true})[0],{activity,actions}=detail.wall,[op]=activity;
  assert.deepEqual([op.kind,op.source,op.status,op.at,op.oldObserved,op.desired,op.browserClick,op.reason,op.readbackObserved,op.readbackAt],
    ['operation','auto','verified',at(3),true,false,'clicked','最近付费不足',false,at(129)]);
  assert.deepEqual(op.events.map(e=>e.phase),['queued','precheck','dispatched','browser','readback','result','recheck','readback','recheck']);
  assert.equal(actions.length,1);
  assert.deepEqual(activity.filter(r=>r.kind==='decision').map(r=>[r.projectId,r.status,r.expected,r.desired]),[
    ['502','suggested',false,true],['503','no_action',true,null]]);
  assert.deepEqual(activity.filter(r=>r.kind==='proposal').map(r=>[r.action,r.expected,r.target,r.reviewWhen]),[
    ['budget','200 元','250 元','下一轮'],['bid',0,'8 元','下一轮'],['create',null,'另建草稿','人工确认']]);
  assert.equal(activity.every(r=>r.sessionId===sid && r.roundId===round && r.accountId==='001'),true);
  const html=renderLiveWall(detail,{now:at(150)});
  for (const label of ['浏览器已点击','独立回读 关闭','原键重新读取','仅建议','出价草案']) assert.ok(html.includes(label),label);
  const cards=html.split('<li class="lw-action">').slice(1);
  const submitted=cards.find(card=>card.includes('项目 501</p>'));
  const suggested=cards.find(card=>card.includes('<h3>仅建议开启 · 未执行</h3>'));
  assert.match(submitted,/浏览器已点击/u);
  assert.doesNotMatch(submitted,/仅建议/u);
  assert.match(suggested,/户号 001 · 智擎版 项目 502 · 浏览器采样/u);
  assert.doesNotMatch(suggested,/请求键|提交许可已签发|浏览器已点击/u);
  assert.deepEqual(f.wall(f.plan({startsAt:iso(120),endsAt:iso(200)}),150).activity,[]);
});

test('同号双版实体取各自采样原值，API 行保留报表维度名，不从浏览器借值',t=>{
  const f=fixture(t),p=f.plan(),smart=f.show({planId:p.id}),api=f.show({planId:p.id,sampleSource:'api'});
  f.sample(smart,1,{analysis:'done',summary:{source:'oceanengine-browser',browserEditions:{standard:{status:'ok'},marketing:{status:'ok'}}},
    data:{browserEditions:{standard:{projects:[{id:'42',enabled:true}]},marketing:{projects:[{id:'42',enabled:false}]}}},
    result:{summary:'双版观察',decisions:['standard','marketing'].map(edition=>({projectId:'42',edition,action:'wait',reason:'继续观察'}))}});
  f.sample(api,2,{analysis:'done',summary:{source:'oceanengine-api',reportEdition:'marketing',apiReports:{ad:{idLabel:'报表广告ID'}}},
    data:{projects:[{id:'42',enabled:true}]},result:{summary:'API 建议',decisions:[{projectId:'42',action:'pause',reason:'仅有报表'}]}});
  const items=f.wall(p).activity;
  assert.deepEqual(items.map(r=>[r.collectionSource,r.edition,r.projectId,r.expected,r.status]),[
    ['api','marketing','42',null,'suggested'],['browser','standard','42',true,'no_action'],['browser','marketing','42',false,'no_action']]);
  assert.equal(items[0].objectLabel,'报表广告ID');
});

test('观察、空报表、重复、撤权、模型失败和无操作分别保留，未入账轮次留在队列',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  for (const [index,state] of [
    {},{summary:{empty:true}},{summary:{error:'读取超时'}},{analysis:'skipped',note:'同一平台读数'},
    {analysis:'skipped',note:'本场授权已撤回'},{analysis:'failed',note:'模型服务限流'},
    {analysis:'done',result:{summary:'本轮维持现状',decisions:[]}},{analysis:'pending'},{analysis:'running'},
    {analysis:'done'},{analysis:'pending',packet:'{}'}].entries()) f.sample(sid,index,state);
  const rows=f.wall(p).activity.reverse();
  assert.deepEqual(rows.map(r=>r.status),['off','off','off','skipped','skipped','failed','no_action','pending','running','unknown']);
  assert.deepEqual(rows.map(r=>r.reason).slice(1,7),['本轮无可分析的数据','读取超时','同一平台读数','本场授权已撤回','模型服务限流','本轮维持现状']);
  assert.equal(rows[2].source,'browser');assert.equal(rows[2].collectionStatus,'error');
  assert.equal(rows.every(r=>r.kind==='analysis'),true);
});

test('原始收据、决策归属和排期边界严格隔离，旧库没有点击或独立回读证据时保持未知',t=>{
  const f=fixture(t,{events:false}),p=f.plan(),other=f.plan({anchor:'乙'}),sid=f.show({planId:p.id},4);
  const decision={summary:'',decisions:[{projectId:'501',action:'pause',reason:'应保留的原轮理由'}]};
  const rid=f.sample(sid,6,{analysis:'done',result:decision});
  for (const foreign of [f.show({planId:other.id}),f.show({planId:p.id,accountId:'002'}),f.show({planId:p.id,company:'orgbravo'}),f.show({})]) {
    f.sample(foreign,8,{analysis:'done',result:{...decision,summary:'他场判断'}});
    f.op(foreign,9,{round:rid,source:'auto',note:'不属于本场'});
  }
  const out=f.show({planId:other.id});
  const badRound=f.sample(out,7,{analysis:'done',result:{summary:'他场',decisions:[{projectId:'700',action:'pause',reason:'他场机密'}]}});
  f.op(sid,10,{round:badRound,pid:'700',source:'auto'});
  f.op(sid,11,{round:rid,source:'manual'}); // An independent manual request cannot claim the suggestion.
  f.op(sid,12,{round:rid,source:'auto',desired:true,observed:true}); // Neither can the opposite direction.
  const auto=f.op(sid,13,{round:rid,source:'auto'});
  f.sample(sid,119,{analysis:'done',result:decision,summary:{accountId:'002'}});
  f.sample(sid,119,{analysis:'done',result:decision,summary:{company:'orgbravo'}});
  f.sample(sid,119,{analysis:'done',result:decision,summary:{planId:other.id}});
  f.op(sid,120,{note:'结束边界'});f.op(sid,3,{note:'场次创建前'});
  const events=f.wall(p,180).activity;
  assert.deepEqual(events.map(r=>r.at),[at(13),at(12),at(11),at(10)]);
  const own=events.find(r=>r.id===auto);
  assert.deepEqual([own.reason,own.browserClick,own.oldObserved,own.readbackObserved,own.events],
    ['应保留的原轮理由',null,null,null,[]]);
  assert.equal(events.find(r=>r.at===at(10)).reason,null);
  assert.equal(events.find(r=>r.at===at(10)).roundId,null);
  assert.equal(events.find(r=>r.at===at(12)).reason,null);
  assert.deepEqual(f.wall({...p,company:'orgbravo'}),{samples:[],actions:[],activity:[]});
  const otherCompany=fixture(t,{company:'orgbravo'}),otherPlan=otherCompany.plan({id:p.id});
  assert.deepEqual(otherCompany.wall(otherPlan).activity,[]);
});

test('频繁采样不冲掉本场实际操作，超过展示上限的原指令也不会变为一条未执行建议',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  const round=f.sample(sid,1,{analysis:'done',result:{summary:'',decisions:[{projectId:'501',action:'pause',reason:'原请求'}]}});
  const first=f.op(sid,2,{round,source:'auto',status:'uncertain',observed:null});
  for (let i=0;i<60;i++) f.op(sid,3+i*.01,{pid:String(600+i)});
  assert.deepEqual(f.wall(p,4).activity.map(r=>r.kind),Array(60).fill('operation'));
  for (let i=0;i<110;i++) f.sample(sid,5+i,{});
  const rows=f.wall(p).activity;
  assert.equal(rows.length,120);
  assert.equal(rows.filter(r=>r.kind==='operation').length,60);
  assert.equal(rows.filter(r=>r.kind==='analysis').length,60);
  appendOperationEvent(f.db,first,at(121),'readback','observed',null,false);
  appendOperationEvent(f.db,first,at(122),'recheck','verified','原键期后复核',false);
  f.db.prepare("UPDATE operations SET status='verified',observed=0 WHERE id=?").run(first);
  const recent=f.wall(p,125);
  assert.equal(recent.actions.some(r=>r.id===first),false);
  assert.deepEqual([recent.activity[0].id,recent.activity[0].at,recent.activity[0].updatedAt,recent.activity[0].readbackObserved],
    [first,at(2),at(122),false]);
});

test('大量复核失败后的最后一次真实回读和首笔原值保留，未知的回执时间显示为空',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  const key=f.op(sid,2,{status:'uncertain',observed:null});
  appendOperationEvent(f.db,key,null,'result','uncertain','旧回执无本机时间');
  appendOperationEvent(f.db,key,at(3),'precheck','observed',null,true);
  appendOperationEvent(f.db,key,at(3),'dispatched','dispatched');
  appendOperationEvent(f.db,key,at(3),'browser','clicked');
  for (let i=4;i<42;i++) {
    appendOperationEvent(f.db,key,at(i),'recheck','running');
    if (i===18) appendOperationEvent(f.db,key,at(i),'readback','observed',null,true);
    appendOperationEvent(f.db,key,at(i),'recheck','uncertain','回执未核实');
  }
  const [row]=f.wall(p,90).activity;
  assert.equal(row.eventsTruncated,true);assert.equal(row.events.length,20);
  assert.equal(row.events.some(event=>event.phase==='readback'),false);
  assert.equal(row.events[0].at,null);
  assert.deepEqual([row.oldObserved,row.browserClick,row.observed,row.readbackObserved,row.readbackAt,row.updatedAt],
    [true,'clicked',null,true,at(18),at(41)]);
  const [earlier]=f.wall(p,12).activity;
  assert.equal(earlier.readbackObserved,null);
  assert.equal(earlier.updatedAt,at(12));
});

test('原轮明细显式归属冲突或同版 ID 重复时，仍保留判断并将原值留空',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  const result={summary:'等待',decisions:[{projectId:'501',action:'pause',reason:'核实原值'}]};
  for (const [i,data] of [{company:'orgbravo',projects:[{id:'501',enabled:true}]},
    {accountId:'002',projects:[{id:'501',enabled:true}]},
    {projects:[{id:'501',enabled:true},{id:'501',enabled:false}]}].entries()) {
    f.sample(sid,i,{analysis:'done',data,result});
  }
  assert.deepEqual(f.wall(p).activity.map(r=>[r.status,r.expected]),Array(3).fill(['suggested',null]));
});

test('只给原轮原授权领取的 AI 记录挂双源时间，已派发与仅建议各保留一次',t=>{
  const f=fixture(t),p=f.plan({endsAt:iso(260)}),sid=f.show({planId:p.id}),ledger=fusionHistory(f.db);
  const summary={company:'orgalpha',accountId:'001',metricsEdition:'standard',reportEdition:'both',
    browserEditions:{standard:{status:'ok'},marketing:{status:'empty'}}};
  const result={summary:'双源复核',decisions:[{projectId:'501',action:'pause',reason:'持续观察'},
    {projectId:'502',action:'enable',reason:'仅供建议'}],proposals:[{kind:'bid',projectId:'502',target:'8 元',reason:'草案'}]};
  const sent=f.sample(sid,3,{analysis:'pending',summary,result});
  ledger.claim(sid,6,sent,2,{planId:p.id});
  const auto=f.op(sid,9,{source:'auto',round:sent}),manual=f.op(sid,10,{round:sent});
  // A fresh browser round from the previous minute can legitimately be claimed in this one.
  const noAction=f.sample(sid,59,{analysis:'pending',summary,result:{summary:'本轮继续观察',decisions:[]}});
  ledger.claim(sid,64,noAction,61);
  const failed=f.sample(sid,123,{analysis:'pending',summary});
  ledger.claim(sid,125,failed,120,{analysis:'failed'});
  const unsent=f.sample(sid,190,{analysis:'done',summary,result});
  const rows=f.wall(p,220).activity;
  const fused=rows.filter(r=>r.analysisSource==='fusion');
  assert.deepEqual(fused.map(r=>[r.kind,r.status,r.apiSampledAt,r.browserSampledAt]),[
    ['analysis','failed',at(120),at(123)],['analysis','no_action',at(61),at(59)],
    ['operation','verified',at(2),at(3)],['decision','suggested',at(2),at(3)],['proposal','suggested',at(2),at(3)]]);
  assert.equal(fused.find(r=>r.kind==='operation').id,auto);
  assert.equal(fused.find(r=>r.kind==='decision').projectId,'502');
  assert.equal(rows.some(r=>r.roundId===sent && r.kind==='decision' && r.projectId==='501'),false);
  for (const row of rows.filter(r=>r.id===manual || r.roundId===unsent)) {
    assert.deepEqual([row.analysisSource,row.apiSampledAt,row.browserSampledAt],[undefined,undefined,undefined]);
  }
  assert.equal(fused.some(r=>'api_evidence' in r || 'editionReports' in r),false);
});

test('同户其他排期、异版采样、异授权和异场领取均不作为本场融合证据',t=>{
  const f=fixture(t),p=f.plan({endsAt:iso(500)}),other=f.plan({anchor:'乙'}),sid=f.show({planId:p.id});
  const foreign=f.show({planId:other.id}),ledger=fusionHistory(f.db);
  const result={summary:'保留本轮已存判断',decisions:[{projectId:'501',action:'pause',reason:'已记录'}]};
  const wrongPlan=f.sample(sid,5,{analysis:'pending',result});
  ledger.claim(sid,6,wrongPlan,4,{planId:other.id});
  const wrongAuth=f.sample(sid,65,{analysis:'pending',result});
  ledger.claim(sid,66,wrongAuth,64,{revision:2});
  const oldApi=f.sample(sid,125,{analysis:'pending',result});
  ledger.claim(sid,126,oldApi,61);
  const wrongEdition=f.sample(sid,185,{analysis:'pending',result,summary:{reportEdition:'marketing'}});
  ledger.claim(sid,186,wrongEdition,184);
  const wrongShow=f.sample(sid,245,{analysis:'pending',result});
  ledger.claim(foreign,246,wrongShow,244);
  const own=f.sample(sid,305,{analysis:'pending',result});
  ledger.claim(sid,306,own,304,{planId:p.id});
  const wrongRequest=f.op(sid,307,{round:own,source:'auto'});
  f.db.prepare('UPDATE operations SET rev=2 WHERE id=?').run(wrongRequest);
  const foreignEdition=f.sample(sid,365,{analysis:'pending',data:{projects:[{id:'501',enabled:true}]},
    result:{...result,decisions:[{...result.decisions[0],edition:'marketing'}]}});
  ledger.claim(sid,366,foreignEdition,364,{planId:p.id});
  const rows=f.wall(p,400).activity;
  assert.deepEqual(rows.filter(r=>r.analysisSource==='fusion').map(r=>[r.roundId,r.kind,r.status]),[[own,'decision','suggested']]);
  assert.equal(rows.filter(r=>r.kind==='decision').length,7);
  assert.equal(rows.find(r=>r.roundId===foreignEdition).expected,null);
  const request=rows.find(r=>r.id===wrongRequest);
  assert.deepEqual([request.roundId,request.analysisSource],[null,undefined]);
});

test('未取得双源的分钟凭持久缺口展示，重复原因合并、已领取分钟与其他场次隔离',t=>{
  const f=fixture(t),p=f.plan({endsAt:iso(240)}),other=f.plan({anchor:'乙'}),sid=f.show({planId:p.id});
  const ledger=fusionHistory(f.db),apiReason='等待该户本分钟的 API 报表',browserReason='等待本场本分钟的浏览器采样完成';
  ledger.gap(sid,5,browserReason);
  ledger.gap(sid,8,browserReason);
  const pending=f.sample(sid,66,{analysis:'pending',note:'等待本分钟两源数据'});
  f.sample(sid,67,{analysis:'skipped',note:apiReason});
  const revoked=f.sample(sid,69,{analysis:'skipped',note:'该轮后台分析授权已结束'});
  ledger.gap(sid,68,browserReason);
  ledger.gap(sid,70,apiReason);
  const cross=f.show({planId:p.id});
  f.sample(cross,59,{analysis:'pending',note:apiReason});
  ledger.gap(cross,62,apiReason);
  ledger.gap(sid,122,apiReason);
  const sent=f.sample(sid,123,{analysis:'pending',result:{summary:'继续观察',decisions:[]}});
  ledger.claim(sid,125,sent,121,{planId:p.id});
  // A partially restored ledger may still contain a gap from before the claim.
  f.db.prepare('INSERT INTO managed_fusion_gaps(sid,minute,at,reason) VALUES(?,?,?,?)')
    .run(sid,Math.floor(at(122)/60000),at(122),apiReason);
  for (const foreign of [f.show({planId:other.id}),f.show({planId:p.id,company:'orgbravo'}),f.show({planId:p.id,accountId:'002'}),
    f.show({planId:p.id,sampleSource:'api'})]) ledger.gap(foreign,190,'其他归属');
  ledger.gap(sid,240,'本排期结束边界');
  const wall=f.wall(p,280),gaps=wall.activity.filter(r=>r.status==='missing_evidence');
  assert.deepEqual(gaps.map(r=>[r.at,r.reason,r.sessionId,r.accountId,r.kind,r.source,r.collectionSource]),[
    [at(70),apiReason,sid,'001','analysis','fusion','fusion'],[at(62),apiReason,cross,'001','analysis','fusion','fusion'],
    [at(5),browserReason,sid,'001','analysis','fusion','fusion']]);
  assert.equal(gaps.every(r=>r.roundId==null && r.apiSampledAt==null && r.browserSampledAt==null),true);
  assert.deepEqual(wall.activity.filter(r=>r.status!=='missing_evidence').map(r=>[r.roundId,r.status]),[
    [sent,'no_action'],[revoked,'skipped']]);
  assert.ok(wall.samples.some(r=>r.id===pending));
});

test('采样墙在核对归属之后取最近 60 条，同刻保留入库顺序',t=>{
  const f=fixture(t),p=f.plan(),sid=f.show({planId:p.id});
  const valid=Array.from({length:62},()=>f.sample(sid,1,{summary:{accountId:'001'}}));
  for (let i=0;i<65;i++) f.sample(sid,2,{summary:i%2?{company:'orgbravo'}:
    {editionReports:{standard:{advertiserId:'002'}}}});
  f.sample(sid,3,{summary:null});
  f.sample(sid,4,{summary:{browserEditions:{marketing:'x'}}});
  f.sample(sid,5,{summary:{editionReports:[]}});
  assert.deepEqual(f.wall(p).samples.map(row=>row.id),valid.reverse().slice(0,60));
});

test('旧库缺少回执表时仍可读，另一连接补建表和更新归属后立即生效',t=>{
  const f=fixture(t,{events:false}),p=f.plan(),sid=f.show({planId:p.id});
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operation_events'").get(),undefined);
  f.db.exec('ALTER TABLE operations ADD COLUMN activity_at INTEGER');
  const key=f.op(sid,1);
  const [row]=f.wall(p).activity;
  assert.deepEqual([row.id,row.kind,row.events,row.browserClick,row.readbackAt],[key,'operation',[],null,null]);
  const peer=new DatabaseSync(f.db.prepare('PRAGMA database_list').get().file);
  try {
    initOperationEvents(peer);
    appendOperationEvent(peer,key,at(2),'readback','observed',null,false);
    assert.equal(f.wall(p).activity[0].readbackAt,at(2));
    peer.prepare("UPDATE workspace_owner SET company='orgbravo' WHERE id=1").run();
    assert.deepEqual(f.wall(p),{samples:[],actions:[],activity:[]});
  } finally {peer.close();}
});
