import assert from 'node:assert/strict';
import test from 'node:test';
import * as policy from '../src/dashboard/managed-policy.mjs';

const plan={accountIds:['001','002']},now=1_000_000;
const evidence={complete:true,fresh:true,asOf:now-1000,expiresAt:now+5000,observedSpendFen:3000,todaySpendFen:900000,managedSpendFen:10,gaps:[]};
const action={kind:'enable',accountId:'001',projectId:'0007',startsAt:now-120000,confirmedAt:now-120000,endsAt:now+20000};
const check=(config,ev=evidence,act=action,at=now)=>policy.allowAction(policy.validatePolicy(config,plan),ev,act,at);
const confirmed={objective:'controlAttributedCost',targetCostFen:200,review:{windowSec:60,lagSec:0}};
const atTarget={...action,windows:[{from:now-60000,to:now,spendFen:200,paid:1}]};

test('策略输入严格限定字段、金额口径和锁定对象，保留未知回传而不填经营阈值',()=>{
  assert.deepEqual(policy.validatePolicy({},plan),{allowFrom:'scheduledStart'});
  assert.deepEqual(policy.validatePolicy({review:{windowSec:120},lockedProjects:[{accountId:'001',projectId:'0007'}]},plan),
    {allowFrom:'scheduledStart',review:{windowSec:120,lagSec:null},lockedProjects:[{accountId:'001',projectId:'0007'}]});
  for (const config of [
    [],'bad',{unknown:true},{spendAlertFen:0},{spendAlertFen:'500'},{spendAlertFen:4.5},{spendAlertFen:2**53},
    {allowFrom:'yesterday'},{sharePlanSummary:true},{extraGrants:[{kind:'bid'}]},
    {review:{windowSec:0}},{review:{windowSec:30}},{review:{windowSec:61}},{review:{windowSec:60,lagSec:-1}},{review:{windowSec:60,lagSec:'0'}},
    {minSamples:1},{consecutiveWindows:20},{enableCooldownSec:-1},{objective:'goal'},
    {targetCostFen:100},{objective:'netPayment',targetCostFen:100},{objective:'controlFirstOrderCost',targetNetPaymentFen:100},
    {lockedProjects:[{accountId:'3',projectId:'0007'}]},{lockedProjects:[{accountId:'001',projectId:7}]},
  ]) assert.throws(()=>policy.validatePolicy(config,plan),{status:400},JSON.stringify(config));
});

test('整场约束使用本场可比增量，自然日累计或接管以来消耗均不能替代，缺口、触线和过期禁开启',()=>{
  const config={...confirmed,spendAlertFen:3001};
  assert.equal(check(config,evidence,atTarget).allowed,true);
  assert.equal(check(config,evidence,atTarget).expiresAt,now+5000);
  for (const [field,value] of [['complete',false],['fresh',false],['observedSpendFen',null],['expiresAt',now],['asOf',now+1]]) {
    const result=check(config,{...evidence,[field]:value},atTarget);
    assert.equal(result.allowed,false,field);assert.ok(result.reason && result.resumeWhen);
  }
  assert.equal(check({spendAlertFen:3000}).code,'spendAlert');
  const pause=check({spendAlertFen:3000},{...evidence,fresh:false},{...action,kind:'pause'});
  assert.equal(pause.allowed,true);assert.ok(pause.warnings.some(s=>s.includes('警戒')));
  assert.equal(check(config,evidence,{...action,kind:'budget'}).allowed,false);
});

test('确认前或排期开播前不自动启停，人工锁定不跨户，开启冷却不拦已有暂停方向',()=>{
  for (const kind of ['pause','enable']) {
    const future={...atTarget,kind,startsAt:now+5000};
    assert.equal(check({},evidence,future).code,'beforeStart');
    assert.equal(check({...confirmed,allowFrom:'confirmation'},evidence,future).allowed,true);
    assert.equal(check({allowFrom:'confirmation'},evidence,{...future,confirmedAt:now+1}).allowed,false);
    assert.equal(check({},evidence,{...action,kind,endsAt:now}).allowed,false);
  }
  const locked={lockedProjects:[{accountId:'002',projectId:'0007'}]};
  assert.equal(check({...confirmed,...locked},evidence,atTarget).allowed,true);
  assert.equal(check(locked,evidence,{...action,kind:'pause',accountId:'002'}).code,'locked');
  assert.equal(check({enableCooldownSec:10},evidence,{...action,lastChangeAt:now-9000}).code,'cooldown');
  assert.equal(check({enableCooldownSec:10},evidence,{...action,kind:'pause',lastChangeAt:now-9000}).allowed,true);
  assert.equal(check({},evidence,{...action,pending:true}).allowed,false);
});

test('放量要求同项目连续可比的成熟窗口全部达标，旧首单和净成交目标保持限制',()=>{
  const config={objective:'controlAttributedCost',targetCostFen:200,zeroPaidSpendFen:500,consecutiveWindows:2,minSamples:3,
    review:{windowSec:60,lagSec:0}};
  const wins=[{from:now-12000,to:now-2000,spendFen:400,paid:1},{from:now-22000,to:now-12000,spendFen:300,paid:1}];
  const op={...action,windows:wins};
  assert.equal(check(config,evidence,op).code,'costTarget');
  const mixed={...op,windows:[{...wins[0],spendFen:170},wins[1]]};
  assert.equal(check(config,evidence,mixed).code,'costTarget');
  assert.equal(check(config,evidence,{...mixed,windows:mixed.windows.map((w,i)=>({...w,spendFen:i?170:300}))}).code,'costTarget');
  const good={...op,windows:[{...wins[0],spendFen:170},{...wins[1],spendFen:200}]};
  assert.equal(check(config,evidence,good).allowed,true);
  assert.equal(check(config,evidence,{...op,windows:[wins[0]]}).allowed,false);
  assert.equal(check({...config,review:{windowSec:60}},evidence,good).code,'lagUnknown');
  assert.equal(check({...config,review:{windowSec:60,lagSec:15}},evidence,good).allowed,false);
  assert.equal(check({zeroPaidSpendFen:500,review:{windowSec:60,lagSec:0}},evidence,
    {...op,windows:[{...wins[0],paid:0,spendFen:500}]}).code,'zeroPaid');
  assert.equal(check({objective:'controlFirstOrderCost',targetCostFen:200},evidence,good).code,'objectiveEvidence');
  assert.equal(check({objective:'netPayment',targetNetPaymentFen:200},evidence,good).code,'objectiveEvidence');
});

test('未配置可核实目标或回传延迟的旧场仍保留暂停；零归因付费及零消耗增量均不提供放量成本',()=>{
  for (const config of [{},{objective:'controlAttributedCost'},{review:{windowSec:60,lagSec:0}}]) {
    assert.equal(check(config,evidence,atTarget).code,'costGoalMissing');
    assert.equal(check(config,evidence,{...atTarget,summaryOnly:true}).code,'costGoalMissing');
    assert.equal(check(config,evidence,{...atTarget,kind:'pause'}).allowed,true);
  }
  assert.equal(policy.allowAction(null,null,action,now).code,'costGoalMissing');
  assert.equal(policy.allowAction(null,null,{...action,kind:'pause'},now).allowed,true);
  assert.equal(check({...confirmed,review:{windowSec:60}},evidence,{...action,summaryOnly:true}).code,'lagUnknown');
  assert.equal(check({objective:'controlFirstOrderCost'},evidence,atTarget).code,'objectiveEvidence');
  for (const counter of [{paid:0},{spendFen:0}]) {
    const result=check(confirmed,evidence,{...atTarget,windows:[{...atTarget.windows[0],...counter}]});
    assert.equal(result.code,'costUnknown');
    assert.match(result.reason,/尚无可比成本/u);
  }
  const fractional={...atTarget.windows[0],spendFen:601,paid:3};
  assert.equal(check(confirmed,evidence,{...atTarget,windows:[fractional]}).code,'costTarget');
});

test('持续采集时跳过未成熟的新窗口，使用最近已成熟的连续窗口，缺失或混合未知不放量',()=>{
  const config={objective:'controlAttributedCost',targetCostFen:200,consecutiveWindows:2,review:{windowSec:60,lagSec:25}};
  const windows=[
    {from:now-11000,to:now-1000,spendFen:800,paid:1},
    {from:now-21000,to:now-11000,spendFen:800,paid:1},
    {from:now-31000,to:now-21000,spendFen:800,paid:1},
    {from:now-41000,to:now-31000,spendFen:150,paid:1},
    {from:now-51000,to:now-41000,spendFen:195,paid:1}
  ];
  assert.equal(check(config,evidence,{...action,windows}).allowed,true);
  const unknown=windows.map((w,i)=>i===3?{...w,spendFen:300,paid:0}:i===4?{...w,spendFen:410}:w);
  assert.equal(check(config,evidence,{...action,windows:unknown}).allowed,false);
  const gap=windows.map((w,i)=>i===3?{...w,from:w.from+1}:w);
  assert.equal(check(config,evidence,{...action,windows:gap}).allowed,false);
  assert.equal(check(config,evidence,{...action,windows:windows.map((w,i)=>i===3?{...w,paid:-1}:w)}).allowed,false);
});

test('分享摘要只接受真实公司排期的显式布尔选择，默认未授予',()=>{
  const p={...plan,company:'orgalpha',id:'00000000-0000-4000-8000-000000007013'};
  assert.equal(policy.validatePolicy({sharePlanSummary:true},p).sharePlanSummary,true);
  assert.equal(policy.validatePolicy({},p).sharePlanSummary,undefined);
  assert.throws(()=>policy.validatePolicy({sharePlanSummary:1},p),{status:400});
  assert.throws(()=>policy.validatePolicy({sharePlanSummary:true},{...p,company:null}),{status:400});
});
