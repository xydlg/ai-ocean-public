import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const company='orgbravo',accountId='7000102',projectId='90022';
const start=Date.parse('2026-12-04T02:00:00Z'),minute=60_000;

async function fixture(t,{linked=true,planStart=start,planEnd=start+4*minute,mode='suggest',autoCollect=true,policyV1,direction='pause',candidateIds=[projectId]}={}) {
  const root=mkdtempSync(join(tmpdir(),'managed-source-scope-'));
  const store=openDashboard(root,{company}),db=store.db;
  let now=start;
  const model=[], lookups=[], clicks=[],state={authorized:true,enabled:direction==='pause'};
  const upstream=managedReportClient({accountId,projectId,clock:()=>now});
  const client={...upstream,
    accountAccess:async()=>state.authorized?'authorized':'revoked',
    async readReportDetails(q,options) {
      const report=await upstream.readReportDetails(q,options);
      for (const row of report.rows) row.spendFen+=Math.floor((now-start)/minute);
      return state.breakReport?.(report)??report;
    },
    async readAdSwitches({advertiserId,edition,ids}) {
      return {source:'oceanengine-api',advertiserId,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
        rows:ids.map(id=>({id,enabled:true}))};
    }};
  const scheduled=planCapture(db,client,async ids=>{assert.deepEqual(ids,[accountId]);},()=>now);
  function schedule(from=planStart,to=planEnd,enabled=autoCollect) {
    return savePlan(db,{id:randomUUID(),anchor:'本场主播',douyinId:'local',startsAt:new Date(from).toISOString(),
      endsAt:new Date(to).toISOString(),accountIds:[accountId],autoCollect:enabled});
  }
  const plan=schedule();
  const desk=new Dashboard({db,clock:()=>now,reportClient:client,
    accountCaptureAllowed:()=>true,planCandidateReader:()=>candidateIds.map(id=>({id,name:'本场项目',enabled:state.enabled})),
    latestApi(scope,at) {
      lookups.push(scope);
      const report=scheduled.latestApi(scope,at);
      return report && state.edit?state.edit(report):report;
    },
    platform:{
      async capture({browserEdition}) {
        const at=new Date(now+(policyV1?8*3600_000:0)).toISOString(),day=at.slice(0,10),updated=at.slice(5,10)+' '+at.slice(11,16)+'更新';
        if (browserEdition==='legacy') return {accountId,date:day,edition:'旧版',updated,totalCount:0,units:[],
          summary:{spend:0,shows:0,clicks:0,paid:0}};
        return {accountId:state.browserAccount??accountId,day:state.browserDay??day,updated,pageUpdates:[{page:1,updated}],
          projects:[{id:projectId,name:'本场项目',switchOn:state.enabled,spend:11+(now-start)/minute,impr:30,clicks:2,
            pay:0,materials:[],materialCount:0,...state.projectFields},...(state.otherProjects??[])]};
      },
      async setEnabled(request) {
        await state.beforeSubmit?.(request);
        if (!request.checkAllowed()) return {status:'skipped'};
        clicks.push(request.key);
        return {status:'verified',observed:request.enabled};
      }},
    ai:{async analyze({input}) {
      model.push(JSON.parse(input));
      await state.onModel?.();
      return {summary:'按证据评估',...(state.typed && {typedProposals:state.typed}),decisions:state.noProposals?[]:[{projectId,action:state.action??direction,reason:'模拟核验'}]};
    }},
    ledger:{async configure(){},async record(_s,packet) {
      return {accounts:[{status:packet.reports.length?(now===start?'baseline':'ok'):'error'}],recentDecisionReady:now>start};
    }}});
  t.after(async()=>{await desk.stopWorker();await scheduled.close();store.close();rmSync(root,{recursive:true,force:true});});
  desk.setModel('fixture-model');
  let sessionId;
  if (policyV1) {
    desk.planAI.apply(plan.id,{expectedRevision:desk.planAI.detail(plan).revision,goal:'复核当日归因付费',mode:'auto',backgroundConsent:true,policyV1,
      grants:[{accountId,projectIds:[projectId],allowPause:direction==='pause',allowEnable:direction==='enable'}]},new Map([[accountId,candidateIds.map(id=>({id}))]]));
    sessionId=desk.planAI.contexts([plan]).get(plan.id).shows.get(accountId).id;
  } else ({sessionId}=desk.start({...(linked && {planId:plan.id}),accountId,anchor:'本场主播',goal:'复核当日归因付费',
    timeZone:'UTC',projectIds:[projectId],allowPause:true,allowEnable:false,backgroundConsent:true,intervalSec:75,mode}));
  const signal=desk.shutdown.signal;
  await desk.browserStep(signal);
  function view() {return desk.state(sessionId);}
  async function cycle({api=true,browser=true}={}) {
    if (api) await scheduled.tick();
    await desk.fusionApiStep(signal);
    if (browser) await desk.browserStep(signal);
    await desk.analyzeStep(signal);
  }
  return {desk,db,plan,model,client,state,sessionId,signal,view,cycle,clicks,lookups,schedule,scheduled,
    setTime:time=>{now=time;}};
}

test('排期关联及普通未挂排期的托管都复用同公司同户的本分钟完整报表',async t=>{
  for (const linked of [true,false]) await t.test(linked?'排期入口':'普通托管入口',async t=>{
    const f=await fixture(t,{linked});
    await f.cycle({api:false});
    assert.deepEqual(f.model,[]);
    assert.deepEqual(f.client.calls,[],'排期负责该户时只等结果，即使首次 API 仍未开始');
    assert.match(f.view().rounds[0].analysisText,/API/u);
    await f.cycle({browser:false});
    assert.equal(f.model.length,1);
    assert.equal(f.client.calls.length,6);
    assert.equal(f.model[0].fusion.api.planId,f.plan.id);
    assert.equal(f.model[0].fusion.api.editionReports.standard.apiReports.ad.rows[0].id,projectId);
    assert.equal(f.model[0].fusion.api.editionReports.standard.totals.conversions,13);
    assert.equal(f.model[0].current.projects[0].paid,0);
    assert.ok(f.lookups.every(s=>s.company===company && s.accountId===accountId && s.planId===f.plan.id));
    f.setTime(start+minute);
    await f.cycle();
    assert.equal(f.client.calls.length,12);
    assert.equal(f.model.length,2);
    assert.deepEqual(f.view().actions,[]);
    assert.deepEqual(f.clicks,[]);
  });
});

test('同户唯一且实测提前开播的非关联场次可复用分钟报表，远期或归属有歧义时不借排期数据',async t=>{
  const early=await fixture(t,{linked:false,planStart:start+2*minute});
  await early.desk.fusionApiStep(early.signal);
  assert.deepEqual(early.client.calls,[],'未归场的探测即将读取同户广告，两条 worker 共用本次请求');
  await early.cycle();
  assert.equal(early.model.length,1);
  assert.equal(early.model[0].fusion.api.planId,null,'未达提前开播条件，完整读数只归独立授权的本场托管');
  early.setTime(start+minute);
  await early.cycle();
  assert.equal(early.model.length,2);
  assert.equal(early.model[1].fusion.api.planId,early.plan.id);
  const dimensions=(f,at)=>f.client.calls.filter(c=>c.at===at).map(c=>c.edition+'/'+c.level).sort();
  const all=['marketing/ad','marketing/daily','marketing/material','standard/ad','standard/daily','standard/material'];
  assert.deepEqual(dimensions(early,start),all);
  assert.deepEqual(dimensions(early,start+minute),all);
  const plain=await fixture(t,{linked:false,planStart:start+2*minute,mode:'observe'});
  await plain.cycle();
  assert.deepEqual(dimensions(plain,start),['marketing/ad','standard/ad']);
  plain.setTime(start+minute);await plain.cycle();
  assert.deepEqual(dimensions(plain,start+minute),all);
  assert.deepEqual(plain.model,[]);
  const distant=await fixture(t,{linked:false,planStart:start+3*86_400_000,planEnd:start+3*86_400_000+minute});
  await distant.cycle();
  assert.equal(distant.model[0].fusion.api.planId,null);
  assert.deepEqual(distant.lookups,[]);
  const overlap=await fixture(t,{linked:false});
  overlap.schedule();
  await overlap.cycle();
  assert.equal(overlap.model.length,0);
  assert.equal(overlap.client.calls.length,6,'重叠排期同户合读；独立场次不另发一轮');
  assert.match(overlap.view().rounds[0].analysisText,/多个.*排期/u);
});

test('分版身份、来源、时钟与完整性不符时留下缺口，恢复后的同分钟合法样本才送模型',async t=>{
  const f=await fixture(t,{mode:'auto'});
  const changes=[
    ['公司',r=>({...r,company:'orgalpha'})],['户号',r=>({...r,accountId:'7000999'})],
    ['报表原户号',r=>({...r,advertiserId:'7000999'})],['读取失败',r=>({...r,collectionStatus:'error'})],
    ['排期',r=>({...r,planId:randomUUID()})],['来源',r=>({...r,source:'oceanengine-browser'})],
    ['昨日',r=>({...r,statDate:'2026-12-03'})],['过时',r=>({...r,sampledAt:start-minute})],
    ['未来',r=>({...r,sampledAt:start+1000})],['完成早于采样',r=>({...r,completedAt:start-1})],
    ['缺源',()=>null],['缺另一版',r=>({...r,editionReports:{standard:r.editionReports.standard}})],
    ['错版单元 ID',r=>{r.editionReports.standard.apiReports.ad.idField='cdp_promotion_id';return r;}],
    ['本场项目只在标准版',r=>{r.editionReports.standard.apiReports.ad.rows[0].id='999';return r;}],
    ['明细错户',r=>{r.editionReports.standard.apiReports.ad.rows[0].accountId='999';return r;}],
  ];
  await f.scheduled.tick();
  for (const [name,edit] of changes) {
    f.state.edit=edit;
    await f.cycle({api:false});
    assert.equal(f.model.length,0,name);
    assert.ok(f.view().fusionWait?.reason,name);
    assert.deepEqual(f.clicks,[],name);
    assert.deepEqual(f.view().actions,[],name);
  }
  delete f.state.edit;
  await f.cycle({api:false,browser:false});
  assert.equal(f.model.length,1);
  assert.equal(f.client.calls.length,6);
  assert.equal(f.view().fusionWait,undefined);
  assert.deepEqual(f.view().actions,[]);
});

test('直接取报表按响应来源核户，浏览器错户或昨日时无法以本场 API 代填',async t=>{
  const f=await fixture(t,{autoCollect:false,linked:false,mode:'auto'});
  f.state.breakReport=r=>({...r,advertiserId:'9000099'});
  await f.cycle();
  assert.equal(f.model.length,0);
  assert.match(f.view().rounds[0].analysisText,/API/u);
  delete f.state.breakReport;
  f.state.browserAccount='123456';
  f.setTime(start+minute);await f.cycle();
  f.state.browserAccount=accountId;
  f.state.browserDay='2026-12-03';
  f.setTime(start+2*minute);await f.cycle();
  assert.equal(f.model.length,0);
  assert.deepEqual(f.view().actions,[]);
  assert.deepEqual(f.clicks,[]);
});

test('模型等待中撤销报表授权，随后恢复也需两轮新的本场项目证据',async t=>{
  const f=await fixture(t,{mode:'auto'});
  await f.cycle();
  f.setTime(start+minute);
  f.state.onModel=()=>{f.state.authorized=false;};
  await f.cycle();
  assert.equal(f.model.length,2);
  assert.deepEqual(f.view().actions,[]);
  f.state.authorized=true;delete f.state.onModel;
  f.setTime(start+minute+12_000);
  await f.cycle({api:false,browser:false});
  assert.equal(f.model.length,2);
  f.setTime(start+2*minute);await f.cycle();
  assert.equal(f.model.length,3);
  assert.deepEqual(f.clicks,[]);
  assert.equal(f.model[2].previous,null);
  assert.deepEqual(f.view().actions,[]);
  f.setTime(start+3*minute);await f.cycle();
  assert.equal(f.view().actions[0]?.status,'queued');
  f.state.authorized=false;
  await f.desk.browserStep(f.signal);
  assert.equal(f.view().actions[0]?.status,'skipped');
  assert.deepEqual(f.clicks,[]);
});

test('启停提案、项目风险分开记录，只有暂停权限也能收到零付费提醒；保持或空提案均零调控',async t=>{
  for (const noProposals of [false,true]) await t.test(noProposals?'无提案':'保持',async t=>{
    const f=await fixture(t,{policyV1:{zeroPaidSpendFen:100,review:{windowSec:60,lagSec:0}}});
    f.state.noProposals=noProposals;f.state.action='hold';
    await f.cycle();
    f.setTime(start+minute);await f.cycle();
    const latest=f.view().decisions[0];assert.ok(latest,f.view().rounds[0]?.analysisText);
    const warning=latest.projectWarnings?.find(w=>w.code==='zeroPaid');
    assert.equal(warning?.projectId,projectId,JSON.stringify(latest));
    assert.deepEqual(warning.evidenceRefs.length,2);
    if (!noProposals) assert.ok(latest.decisions[0].permission.warnings.some(s=>s.includes('零归因付费')));
    assert.deepEqual(f.view().actions,[]);assert.deepEqual(f.clicks,[]);
    assert.doesNotMatch(JSON.stringify(f.model),/projectWarnings|policyStatus|policyGeneration/);
  });
});

test('当前模型提出开启且本户证据成立时，浏览器就绪前出现同户重叠排期便撤回许可，零点击',async t=>{
  const f=await fixture(t,{direction:'enable',policyV1:{allowFrom:'confirmation',objective:'controlAttributedCost',
    targetCostFen:1,review:{windowSec:60,lagSec:0}}});
  // The common detail fixture advances one fen per minute. This scenario
  // starts with reconciled evidence and introduces only the competing plan.
  let deltaFen=0;
  const readRange=f.client.readReportRange;
  f.client.readReportRange=async(...args)=>{
    const report=await readRange(...args);
    report.totals.spendFen+=deltaFen;
    report.days[0].spendFen+=deltaFen;
    return report;
  };
  f.state.projectFields={spend:45};
  await f.cycle();
  deltaFen=1;f.state.projectFields={spend:45.01,pay:1};
  f.setTime(start+minute);await f.cycle();
  assert.deepEqual(f.model.map(frame=>{
    const api=frame.fusion.api.editionReports.standard;
    return [api.totals.spendFen,api.apiReports.ad.rows[0].spendFen,frame.current.projects[0].spendFen];
  }),[[4500,4500,4500],[4501,4501,4501]]);
  assert.deepEqual(f.model.map(frame=>frame.current.projects[0].paid),[0,1]);
  const latest=f.view().decisions[0];assert.ok(latest,f.view().rounds[0]?.analysisText);
  assert.ok(latest.decisions[0].permission.allowed,JSON.stringify(latest));
  const [op]=f.view().actions;assert.equal(op.status,'queued');
  let checkedOverlap=false;
  f.state.beforeSubmit=request=>{
    assert.equal(request.checkAllowed(),true);
    f.schedule();
    assert.equal(request.checkAllowed(),false);
    checkedOverlap=true;
  };
  await f.desk.browserStep(f.signal);
  assert.equal(checkedOverlap,true);
  assert.equal(f.view().actions[0].status,'skipped');
  assert.match(f.view().actions[0].note,/归属|覆盖|基线/);
  assert.deepEqual(f.clicks,[]);
});

test('模型返回前收紧策略，该轮不得登记旧判断或排队，项目也不能自动继承新权限',async t=>{
  const f=await fixture(t,{policyV1:{allowFrom:'confirmation'}});await f.cycle();
  f.setTime(start+minute);
  f.state.onModel=()=>{
    f.desk.planAI.apply(f.plan.id,{mode:'auto',expectedRevision:f.desk.planAI.detail(f.plan).revision,goal:'复核当日归因付费',
      backgroundConsent:true,policyV1:{lockedProjects:[{accountId,projectId}]},grants:[{accountId,projectIds:[projectId],allowPause:true,allowEnable:false}]});
  };
  await f.cycle();
  assert.equal(f.model.length,2);
  assert.equal(f.view().rounds[0].analysisStatus,'skipped');
  assert.deepEqual(f.view().actions,[]); assert.deepEqual(f.clicks,[]);
});

test('回传滞后超过采样间隔时仍以已成熟的原始项目窗口预警，不把新到账读数倒推给旧窗',async t=>{
  const f=await fixture(t,{policyV1:{zeroPaidSpendFen:100,review:{windowSec:60,lagSec:90}}});
  f.state.action='hold';
  for (let i=0;i<=3;i++) {f.setTime(start+i*minute);await f.cycle();}
  const latest=f.view().decisions[0],warning=latest.projectWarnings.find(w=>w.code==='zeroPaid');
  assert.equal(warning?.asOf,start+minute,JSON.stringify(latest.projectWarnings));
  const endpoints=warning.evidenceRefs.map(ref=>f.db.prepare('SELECT at FROM samples WHERE id=?').get(ref.slice(6)).at).sort();
  assert.deepEqual(endpoints,[start,start+minute]);
  assert.deepEqual(f.view().actions,[]);
});

test('实际融合请求只给本户本轮可追溯的金额、同父素材及溢价任务；模型猜错任务或原值不能保存提案',async t=>{
  const silentParent='009943',g={accountId,projectId,kind:'premiumRate',edition:'standard',direction:'increase',taskId:'00774',
    minRate:'0',maxRate:'10',cooldownSec:60,maxCount:2,automatic:false,expiresAt:start+4*minute};
  const f=await fixture(t,{candidateIds:[projectId,silentParent],policyV1:{allowFrom:'confirmation',
    extraGrants:[g,{...g,projectId:silentParent,taskId:'00884'}]}});
  f.state.projectFields={budget:'200元',bid:'10元',materials:[{id:'2288',name:'本户视频',switchOn:true,spend:2,impr:30,clicks:2,pay:1}],materialCount:1};
  const outside='009988';
  f.state.otherProjects=[{id:outside,name:'本户未绑定项目',budget:'8元',bid:'1元',switchOn:true,spend:1,impr:20,clicks:1,pay:0,materials:[],materialCount:0}];
  f.state.edit=frame=>{
    const r=frame.editionReports.standard.apiReports.ad;
    r.rows.push({...r.rows[0],id:outside});r.total=r.sampledRows=r.rows.length;
    return frame;
  };
  f.state.noProposals=true;await f.cycle();
  const slot=f.db.prepare('SELECT slot_id FROM plan_account_slots WHERE plan_id=? AND account_id=?').get(f.plan.id,accountId);
  const task={id:'00774',projectId,name:'本机名称不外发',enabled:true,status:'已生效',page:1,
    detail:{pricingMode:'percent',rate:'5',parentBidFen:1000,taskBidFen:1050,audience:{regions:['仅本机测试地域'],ages:['不限'],genders:['不限']}}};
  const projects=[{id:projectId,targetTaskComplete:true,targetTasks:[task]},
    {id:silentParent,targetTaskComplete:true,targetTasks:[{...task,id:'00884',projectId:silentParent}]}],day='2026-12-04';
  function inventory(when){
    f.db.prepare(`INSERT OR REPLACE INTO plan_browser_accounts(account_id,generation,attempted_at,next_at,failures) VALUES(?,0,?,?,0)`)
      .run(accountId,when-1000,when+10_000);
    f.db.prepare(`INSERT OR REPLACE INTO plan_browser_receipts(plan_id,account_id,generation,attempted_at,completed_at,status,snapshot)
      VALUES(?,?,0,?,?,'ok',?)`).run(f.plan.id,accountId,when-1000,when,JSON.stringify({readAt:when}));
    f.db.prepare('INSERT INTO plan_browser_task_evidence VALUES(?,?,0,?,?,?, ?,?)')
      .run(slot.slot_id,company,when-1000,when-1000,when,day,JSON.stringify(projects));
  }
  inventory(start+1000);inventory(start+minute-1000);
  const good={kind:'premiumRate',projectId,taskId:'00774',expectedRate:'5',targetRate:'6',reason:'核对同户任务',reviewWhen:'下一轮'};
  f.state.typed=[good];f.setTime(start+minute);await f.cycle();
  const request=f.model.at(-1),pack=request.fusion.actionEvidence;
  assert.ok(pack,'真实引擎请求必须包含智擎原值和盘点投影');
  assert.ok(request.fusion.api.editionReports.standard.apiReports.ad.rows.some(p=>p.id===outside));
  assert.ok(!pack.projects.some(p=>p.projectId===outside),'整户报表出现的未绑定项目不能变成可提案对象');
  const parent=pack.projects.find(p=>p.projectId===projectId),observed=parent.tasks.find(t=>t.taskId==='00774');
  assert.deepEqual([parent.budgetFen,parent.bidFen,parent.materials[0].materialId,parent.materials[0].enabled],[20000,1000,'2288',true]);
  assert.deepEqual([observed.enabled,observed.rate,observed.pricingMode,observed.parentBidFen,observed.taskBidFen],[true,'5','percent',1000,1050]);
  assert.equal(observed.refs.length,2);assert.doesNotMatch(JSON.stringify(pack),/本机名称不外发|仅本机测试地域|audience/);
  const inventoryOnly=pack.projects.find(p=>p.projectId===silentParent);
  assert.equal(inventoryOnly?.tasks[0]?.taskId,'00884');
  assert.equal(inventoryOnly.tasks[0].readOnly,true);assert.equal(inventoryOnly.budgetFen,null);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_action_proposals').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,0,'新输入不能授予写权限');
  const s=f.desk.need(f.sessionId),round={id:request.fusion.browserRoundId};
  for(const wrong of [{...good,expectedRate:'6'},{...good,taskId:'2288'},{...good,projectId:'9911'},{...good,projectId:silentParent,taskId:'00884'},
    {kind:'materialSwitch',projectId,materialId:'00774',expectedEnabled:true,targetEnabled:false}])
    assert.throws(()=>f.desk.fusion.validateTyped(s,round,[wrong]),/原值|本轮|对象/);
  f.state.typed=[{...good,taskId:'2288'}];f.setTime(start+2*minute);await f.cycle();
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_action_proposals').get().n,1);
  assert.ok(f.view().rounds[0].analysisStatus==='failed' || f.view().rounds[0].analysisStatus==='skipped');
});
