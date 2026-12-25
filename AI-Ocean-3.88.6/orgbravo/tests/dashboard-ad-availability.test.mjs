import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {getPlan,savePlan,updatePlan,deletePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {readAccountAvailability} from '../src/dashboard/ad-availability.mjs';

const minute=60_000;
const day=24*60*minute;
const at=Date.parse('2026-12-01T03:00:00Z');
const total={spendFen:0,clicks:0,impressions:0,conversions:0};
const receipt=(accountId,status,readAt)=>({source:'oceanengine-browser',accountId,status,readAt,
  statDate:new Date(readAt+8*60*minute).toISOString().slice(0,10),complete:status==='disabled',
  ...(status==='enabled' && {edition:'standard',id:'123'}),managedReadAt:readAt,
  managedCandidates:status==='enabled'?[{id:'123',enabled:true,name:'未上报的零消耗项目'}]:[]});
const report=(q,ids=[])=>({source:'oceanengine-api',...q,pageSize:20,startDate:q.startDate,endDate:q.endDate,
  rows:ids.map(id=>({id,...total})),page:1,total:ids.length,sortField:'stat_cost',
  idField:q.edition==='standard'?'cdp_project_id':'cdp_promotion_id',dataTopic:q.edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'});

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'enabled-ad-checks-'));
  const f={now:at,calls:[],states:{},inventory:[],access:()=>{}};
  const client={
    async readReportRange(id,from,to,options){
      f.calls.push([id,options.edition,'daily']);
      return await f.onDaily?.(id,from,options)??{days:[{date:from}],totals:total};
    },
    readReportDetails(q){f.calls.push([q.advertiserId,q.edition,q.level]);return f.onDetail?.(q)??report(q);},
    readAdSwitches(){throw Error('empty report');},
    accountAccess:id=>f.accountAccess?.(id)??'authorized',
  };
  f.client=client;
  const collect=async({accountId,signal})=>{
    f.inventory.push(accountId);
    const override=await f.onInventory?.(accountId,signal);
    return {accountId,source:'oceanengine-browser',edition:'zhiqing',complete:true,
      readAt:f.now,statDate:new Date(f.now+8*60*minute).toISOString().slice(0,10),projectCount:1,targetTaskCount:0,...override};
  };
  function open(){
    f.store=openDashboard(directory,{company:'orgbravo'});
    f.db=f.store.db;
    f.worker=planCapture(f.db,client,(ids,options)=>f.access(ids,options),()=>f.now,{captureInventory:collect,
      readAdAvailability:async({accountId,signal,cursors})=>{
        f.calls.push([accountId,'both','switch']);
        return await f.onProbe?.(accountId,signal,cursors)??receipt(accountId,f.states[accountId]??'unknown',f.now);
      }});
  }
  open();
  f.add=(ids,starts=at+7*day,ends=starts+60*minute,capturePolicy='enabledAds')=>savePlan(f.db,{id:randomUUID(),anchor:'A',douyinId:'host',
    accountIds:ids,startsAt:new Date(starts).toISOString(),endsAt:new Date(ends).toISOString(),capturePolicy},f.now);
  f.byId=p=>new Map(f.worker.enrich([getPlan(f.db,p.id)])[0].scheduledCapture.accounts.map(a=>[a.accountId,a]));
  f.reopen=async()=>{await f.worker.close();f.store.close();open();};
  t.after(async()=>{await f.worker.close();f.store.close();rmSync(directory,{recursive:true,force:true});});
  return f;
}

test('保存远期排期即逐户检查；仅已开启账户首轮双版取数并盘点，同户重叠排期共享且零消耗有效',async t=>{
  const f=fixture(t),a=f.add(['11','22','33']),b=f.add(['11','33']);
  f.states={'11':'enabled','22':'disabled','33':'unknown'};
  assert.deepEqual(savePlan(f.db,a,at+1000),a);
  assert.throws(()=>savePlan(f.db,{...a,capturePolicy:undefined},at+1000),{status:409});
  assert.equal(f.worker.accountCaptureAllowed(a.id,'11'),false);
  await f.worker.tickBrowser();assert.deepEqual(f.inventory,[]);
  await Promise.all([f.worker.tick(),f.worker.tick()]);await f.worker.tickBrowser();
  for (const p of [a,b]) {
    const accounts=f.byId(p), on=accounts.get('11');
    assert.equal(on.adAvailability.status,'enabled');assert.equal(on.adAvailability.id,'123');
    assert.equal(on.readAt,at);assert.equal(on.editionReports.standard.totals.spendFen,0);
    assert.equal(f.worker.latestApi({company:'orgbravo',planId:p.id,accountId:'11'}).readAt,at);
    assert.equal(on.browserInventory.projectCount,1);assert.equal(accounts.get('33').readAt,null);
  }
  assert.deepEqual(f.inventory,['11']);
  assert.equal(f.worker.accountCaptureAllowed(a.id,'11'),true);
  assert.equal(f.worker.accountCaptureAllowed(a.id,'22'),false);
  assert.equal(f.worker.accountCaptureAllowed(a.id,'11',at+2*minute),false);
  assert.equal(f.byId(a).get('22').adAvailability.status,'disabled');
  assert.equal(f.calls.filter(x=>x[2]==='switch').length,3);
  assert.deepEqual(f.worker.managedCandidates(a.id,'11'),[{id:'123',enabled:true,name:'未上报的零消耗项目'}]);
  assert.deepEqual(f.worker.managedCandidates(a.id,'11',at+2*minute),[]);
  assert.deepEqual(f.calls.filter(x=>x[2]==='daily').map(x=>x[0]),['11','11']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM shows').get().n,0);
  const count=f.calls.length;
  await f.reopen();await f.worker.tick();assert.equal(f.calls.length,count);
  f.now+=minute;f.states={'11':'disabled','22':'enabled','33':'unknown'};
  await f.worker.tick();await f.worker.tickBrowser();
  assert.deepEqual(f.inventory,['11','22']);assert.equal(f.byId(a).get('11').readAt,at);
  assert.equal(f.worker.latestApi({company:'orgbravo',planId:a.id,accountId:'11'}),null);
  assert.equal(f.byId(a).get('22').readAt,f.now);
});

test('编辑的新增户立即检测、移除户不再检测，到期和删除均停止，即使原广告一直开启',async t=>{
  const f=fixture(t),p=f.add(['11'],at+minute,at+3*minute);
  f.states={'11':'enabled','22':'enabled'};
  await f.worker.tick();
  f.now+=1000;
  const edited=updatePlan(f.db,p.id,{...p,accountIds:['22']},f.now);
  await f.worker.tick();assert.deepEqual([...f.byId(p).keys()],['22']);
  assert.equal(f.byId(p).get('22').readAt,f.now);
  const b=f.add(['33']);deletePlan(f.db,b.id,{revision:1});
  f.now=at+2*minute;await f.worker.tick();
  const n=f.calls.length;
  f.now=at+3*minute;await f.worker.tick();await f.worker.tickBrowser();
  f.now+=minute;await f.worker.tick();
  assert.equal(f.calls.length,n);assert.deepEqual(f.inventory,[]);
  assert.equal(f.byId(edited).get('22').nextAt,null);
});

test('新策略只在排期前按开关入场，排期内双版数据和浏览器独立采集全关及待核的户',async t=>{
  const f=fixture(t),start=at+minute,end=start+2*minute;
  const p=f.add(['11','22','33'],start,end,'scheduled');
  const scope=accountId=>({company:p.company,planId:p.id,accountId});
  f.states={'11':'disabled','22':'unknown','33':'enabled'};
  f.onDaily=(id,from)=>id==='22'?{days:[]}:undefined;
  f.onDetail=q=>{
    if (q.advertiserId==='22' && q.level==='material') throw Error('模拟素材接口缺失');
  };
  f.onInventory=id=>id==='22'?{complete:false,projectCount:null,targetTaskCount:null}:undefined;
  await f.worker.tick();
  await f.worker.tickBrowser();
  assert.deepEqual(f.inventory,['33']);
  assert.deepEqual(f.calls.filter(call=>call[2]==='daily').map(call=>call[0]),['33','33']);
  assert.equal(f.worker.accountReadAllowed(p.id,'11'),false);
  assert.equal(f.worker.accountReadAllowed(p.id,'33'),true);
  assert.equal(f.worker.accountCaptureAllowed(p.id,'33'),true);
  assert.equal(f.worker.latestApi(scope('11'),at,{readOnly:true}),null);

  f.now=start;
  f.states['33']='disabled';
  await Promise.all([f.worker.tick(),f.worker.tickBrowser()]);
  await f.worker.tickBrowser();
  const items=f.byId(p);
  assert.equal(items.get('11').adAvailability.status,'disabled');
  assert.equal(items.get('22').adAvailability.status,'unknown');
  assert.equal(items.get('33').adAvailability.status,'disabled');
  for (const id of p.accountIds) {
    assert.equal(items.get(id).readAt,start);
    assert.equal(f.worker.accountReadAllowed(p.id,id),true);
    assert.equal(f.worker.accountCaptureAllowed(p.id,id),false);
    assert.equal(f.worker.latestApi(scope(id)),null);
    assert.equal(f.worker.latestApi(scope(id),start,{readOnly:true}).readAt,start);
  }
  assert.equal(f.worker.latestApi({...scope('11'),company:'orgalpha'},start,{readOnly:true}),null);
  for (const edition of ['standard','marketing']) {
    const off=items.get('11').editionReports[edition],unknown=items.get('22').editionReports[edition];
    assert.equal(off.totals.spendFen,0);
    assert.equal(off.adCount,0);
    assert.equal(off.materialCount,0);
    assert.equal(unknown.totals,null);
    assert.equal(unknown.materialCount,null);
  }
  assert.deepEqual([items.get('11').browserInventory.projectCount,items.get('11').browserInventory.targetTaskCount],[1,0]);
  assert.deepEqual([items.get('22').browserInventory.projectCount,items.get('22').browserInventory.targetTaskCount],[null,null]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM shows').get().n,0);

  f.now=start+minute;
  await f.worker.tick();
  assert.equal(f.byId(p).get('11').editionMetrics.standard.spendFen,0);
  assert.equal(f.byId(p).get('22').editionMetrics.standard.spendFen,null);
  const reads=f.calls.length,browserReads=f.inventory.length;
  f.now=end;
  await Promise.all([f.worker.tick(),f.worker.tickBrowser()]);
  assert.deepEqual([f.calls.length,f.inventory.length],[reads,browserReads]);
  assert.equal(f.worker.accountReadAllowed(p.id,'11'),false);
  assert.equal(f.worker.latestApi(scope('11'),end,{readOnly:true}),null);
  assert.equal(f.byId(p).get('11').editionMetrics.standard.spendFen,0);
});

test('排期内先发布 API 和浏览器盘点，只有同一轮另行确认开启后才允许继续检查写权限',async t=>{
  const f=fixture(t),p=f.add(['11'],at,at+3*minute,'scheduled');
  const scope={company:p.company,planId:p.id,accountId:'11'};
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.onProbe=async()=>{
    entered.resolve();
    await release.promise;
    return receipt('11','enabled',f.now);
  };
  const work=f.worker.tick();
  try {
    await entered.promise;
    await f.worker.tickBrowser();
    assert.equal(f.byId(p).get('11').editionReports.standard.totals.spendFen,0);
    assert.equal(f.byId(p).get('11').browserInventory.projectCount,1);
    assert.equal(f.worker.latestApi(scope,at,{readOnly:true}).readAt,at);
    assert.equal(f.worker.latestApi(scope),null);
    assert.equal(f.worker.accountCaptureAllowed(p.id,'11'),false);
  } finally {release.resolve();await work;}
  assert.equal(f.worker.latestApi(scope).readAt,at);
  assert.equal(f.worker.accountCaptureAllowed(p.id,'11'),true);

  const nextCheck=Promise.withResolvers(),finish=Promise.withResolvers();
  f.now=at+minute;
  f.onProbe=async()=>{
    nextCheck.resolve();
    await finish.promise;
    return receipt('11','unknown',f.now);
  };
  const next=f.worker.tick();
  try {
    await nextCheck.promise;
    assert.equal(f.byId(p).get('11').adAvailability.status,'enabled');
    assert.equal(f.worker.latestApi(scope,f.now,{readOnly:true}).readAt,f.now);
    assert.equal(f.worker.latestApi(scope),null);
    assert.equal(f.worker.accountCaptureAllowed(p.id,'11'),false);
  } finally {finish.resolve();await next;}
  assert.equal(f.byId(p).get('11').adAvailability.status,'unknown');
});

test('预定开播边界终止在途的开关探测，随后按同户的一分钟节奏采集全关户',async t=>{
  const f=fixture(t),start=at+45_000,p=f.add(['11'],start,start+minute,'scheduled');
  const probe=Promise.withResolvers();
  f.onProbe=async(id,signal)=>{
    probe.resolve(signal);
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    signal.throwIfAborted();
  };
  const pending=f.worker.tick();
  const signal=await probe.promise;
  f.now=start;
  await f.worker.tick();
  await pending;
  assert.equal(signal.aborted,true);
  assert.equal(f.byId(p).get('11').readAt,null);
  await f.worker.tickBrowser();
  assert.equal(f.byId(p).get('11').browserInventory.readAt,start);
  f.onProbe=null;
  f.states['11']='disabled';
  f.now=at+minute;
  await f.worker.tick();
  assert.equal(f.byId(p).get('11').readAt,at+minute);
  assert.equal(f.byId(p).get('11').adAvailability.status,'disabled');
});

test('全关场次在三种模式下都按排期取数，只有已同意的两种模式分析，明确托管范围也不能首开',async t=>{
  const f=fixture(t),p=f.add(['11'],at,at+5*minute,'scheduled'),models=[],browserReads=[];
  const dayAt=time=>new Date(time+8*60*minute).toISOString();
  f.onDaily=(id,from,{edition})=>({days:[{date:from}],totals:{...total,spendFen:edition==='standard'?40:0},
    dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'});
  f.onDetail=q=>{
    if (q.level==='material') return {...report(q),idField:'material_id',sortField:'material_id',
      dataTopic:q.edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA'};
    if (q.edition==='marketing') return report(q);
    return {...report(q,['123']),rows:[{id:'123',...total,spendFen:40}]};
  };
  f.onProbe=accountId=>({...receipt(accountId,'disabled',f.now),managedCandidates:[{id:'123',enabled:false,name:'关闭的项目'}]});
  const engine=new Dashboard({db:f.db,clock:()=>f.now,reportClient:f.client,checkAccounts:(...args)=>f.access(...args),
    accountReadAllowed:f.worker.accountReadAllowed,accountCaptureAllowed:f.worker.accountCaptureAllowed,
    latestApi:f.worker.latestApi,planCandidateReader:f.worker.managedCandidates,readSettings:()=>({model:'offline',reasoningEffort:''}),
    ai:{analyze:async({input})=>{
      models.push(JSON.parse(input).fusion);
      return {summary:'等待有效归因付费',decisions:[{edition:'standard',projectId:'123',action:'hold',reason:'先观察'}]};
    }},
    ledger:{configure:async()=>{},record:async()=>({accounts:[{status:'ok'}]}),end:async()=>({outcome:'handed_off'})},
    platform:{capture:async({accountId,browserEdition})=>{
      browserReads.push(browserEdition);
      const iso=dayAt(f.now),date=iso.slice(0,10);
      return browserEdition==='legacy'?{accountId,date,edition:'旧版',totalCount:0,units:[],summary:{spend:0,shows:0,clicks:0,paid:0}}:
        {accountId,day:date,updated:iso.slice(5,10)+' '+iso.slice(11,16)+'更新',
          projects:[{id:'123',name:'关闭的项目',spend:0.4,impr:0,clicks:0,pay:0,switchOn:false,budget:'不限',bid:1,
            materialCount:0,materials:[]}]};
    },setEnabled:async()=>assert.fail('全关盘点不能授予开启许可')}});
  const signal=engine.shutdown.signal;
  t.after(()=>engine.stopWorker());
  const change=(mode,extra={},candidates)=>engine.planAI.apply(p.id,{expectedRevision:engine.planAI.detail(p).revision,
    mode,goal:'核对归因付费',backgroundConsent:true,...extra},candidates);
  async function cycle() {
    await Promise.all([f.worker.tick(),f.worker.tickBrowser()]);
    await engine.browserStep(signal);
    await engine.browserStep(signal);
    await engine.analyzeStep(signal);
    assert.equal(f.byId(p).get('11').editionReports.standard.totals.spendFen,40);
    assert.equal(f.byId(p).get('11').browserInventory.readAt,f.now);
    assert.equal(f.db.prepare('SELECT count(*) n FROM operations').get().n,0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM managed_actions').get().n,0);
  }
  await cycle();
  assert.equal(engine.planAI.detail(p).mode,'observe');
  assert.deepEqual([models.length,browserReads.length],[0,0]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM shows').get().n,0);

  f.now+=minute;
  assert.equal(change('suggest').mode,'suggest');
  await cycle();
  const analysisRows=()=>JSON.stringify(f.db.prepare('SELECT analysis,note FROM samples ORDER BY at').all());
  assert.equal(models.length,1,analysisRows());
  assert.equal(models[0].browser.browserEditions.standard.paid,0);
  assert.equal(models[0].api.editionReports.standard.totals.conversions,0);

  f.now+=minute;
  const grant={accountId:'11',projectIds:['123'],allowEnable:true,allowPause:false};
  assert.equal(change('auto',{grants:[grant]},new Map([['11',[{id:'123'}]]])).mode,'auto');
  await cycle();
  assert.equal(models.length,2,analysisRows());
  const member=engine.planAI.contexts([p]).get(p.id).shows.get('11');
  const permission=engine.executionPermission({sid:member.id,rev:member.revision,pid:'123',source:'auto',
    expected:0,desired:1,round_id:models[1].browserRoundId});
  assert.equal(permission.allowed,false);
  assert.equal(engine.readAllowed(member),true);
  assert.equal(engine.captureAllowed(member),false);

  f.now+=minute;
  assert.equal(change('observe').mode,'observe');
  await cycle();
  assert.equal(models.length,2);
});

test('报表先入库时，后续确认撤权或归属待核仍立即隐藏本户数据',async t=>{
  for (const condition of ['revoked','unverified']) await t.test(condition,async t=>{
    const f=fixture(t),p=f.add(['11'],at,at+4*minute,'scheduled');
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const scope={company:p.company,planId:p.id,accountId:'11'};
    f.onProbe=async()=>{
      entered.resolve();
      await release.promise;
      if (condition==='unverified') {
        throw Object.assign(new Error('模拟开关探测发现归属待核'),{status:403,code:'ACCOUNT_SCOPE_UNVERIFIED'});
      }
      return receipt('11','enabled',f.now);
    };
    const pending=f.worker.tick();
    try {
      await entered.promise;
      await f.worker.tickBrowser();
      assert.equal(f.byId(p).get('11').readAt,at);
      assert.equal(f.byId(p).get('11').browserInventory.readAt,at);
      f.now+=1;
      f.access=(_,{fresh})=>{
        assert.equal(fresh,true);
        throw Object.assign(new Error('模拟归属变化'),{status:403});
      };
      f.accountAccess=()=>condition;
    } finally {release.resolve();await pending;}
    const hidden=f.byId(p).get('11');
    assert.equal(hidden.authorizationStatus,condition);
    assert.equal(hidden.readAt,null);
    assert.equal(hidden.browserInventory.readAt,null);
    assert.equal(f.worker.latestApi(scope,f.now,{readOnly:true}),null);
    assert.equal(f.worker.accountReadAllowed(p.id,'11'),false);
    assert.equal(f.worker.accountCaptureAllowed(p.id,'11'),false);
    if (condition==='revoked') {
      const counts=[f.calls.length,f.inventory.length];
      f.now+=2*minute;
      await Promise.all([f.worker.tick(),f.worker.tickBrowser()]);
      assert.deepEqual([f.calls.length,f.inventory.length],counts);
    }
  });
});

test('整场策略拒绝新设旧经营目标，普通编辑保留原值，明确改用平台归因后才换版',async t=>{
  const oldTargets=[['controlFirstOrderCost','targetCostFen'],['netPayment','targetNetPaymentFen']];
  for (const [objective,targetField] of oldTargets) await t.test(objective,async t=>{
    const f=fixture(t),p=f.add(['11'],at,at+5*minute,'scheduled');
    const engine=new Dashboard({db:f.db,clock:()=>f.now,reportClient:f.client,platform:{},ledger:{},ai:{},
      readSettings:()=>({model:'offline',reasoningEffort:''})});
    t.after(()=>engine.stopWorker());
    const live=()=>engine.planAI.detail(p);
    const save=policyV1=>engine.planAI.apply(p.id,{mode:'suggest',goal:'核对经营目标',backgroundConsent:true,
      expectedRevision:live().revision,policyV1});
    const legacy={allowFrom:'confirmation',objective,[targetField]:1200};
    assert.throws(()=>save(legacy),{status:400});
    assert.equal(live().policyV1,null);
    assert.equal(f.db.prepare('SELECT count(*) n FROM shows').get().n,0);
    f.db.prepare("INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,'核对经营目标')").run(p.id);
    f.db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,1,?,?,?)')
      .run(p.id,at-1,JSON.stringify(legacy),'offline-history');

    const edited=save({allowFrom:'confirmation',spendAlertFen:8000});
    assert.deepEqual(edited.policyV1,{...legacy,spendAlertFen:8000});
    assert.equal(edited.policyStatus.allowed,false);
    assert.throws(()=>save({...legacy,[targetField]:2400}),{status:400});
    assert.throws(()=>save(null),{status:409});
    const [other,otherField]=oldTargets.find(([name])=>name!==objective);
    assert.throws(()=>save({objective:other,[otherField]:1200}),{status:400});
    assert.equal(live().revision,edited.revision);

    const next={allowFrom:'confirmation',objective:'controlAttributedCost',targetCostFen:2550};
    assert.deepEqual(save(next).policyV1,next);
    assert.throws(()=>save(legacy),{status:400});
    assert.deepEqual(live().policyV1,next);
  });
});

test('旧报表服务只能用已上报广告的同户开关证明开启；无记录、越界或其他版本均保持待核',async()=>{
  const signal=new AbortController().signal,edition='standard',account='11';
  const run=(data,patch={},state=true)=>readAccountAvailability({reports:{
    readReportDetails:async q=>({...report(q,q.edition===edition?data:[]),...patch}),
    readAdSwitches:async q=>({source:'oceanengine-api',advertiserId:account,edition:q.edition,
      idField:'cdp_project_id',rows:q.ids.map(id=>({id,enabled:state}))}),
  },accountId:account,at,clock:()=>at,signal});
  assert.equal((await run(['123'])).status,'enabled');
  assert.equal((await run(['00123'])).status,'unknown');
  for (const result of [await run([]),await run(['123'],{},false),await run(['123'],{advertiserId:'22'}),
    await run(['123'],{dataTopic:'BASIC_DATA'}),await run(['123'],{startDate:'2026-01-01'})]) {
    assert.equal(result.status,'unknown');assert.equal(result.id,undefined);
  }
});

test('本机浏览器回执验证来源、公司、户、版、时间和完整性，缺失时仅能用 API 证明开启',async()=>{
  const original=receipt('11','enabled',at);
  const read=(raw)=>readAccountAvailability({reports:{readReportDetails:async()=>{throw Error('unavailable');}},
    readBrowser:async()=>raw,accountId:'11',company:'orgbravo',at,clock:()=>at,signal:new AbortController().signal});
  assert.equal((await read(original)).status,'enabled');
  const exact=await read({...original,id:'00123',managedCandidates:[{id:'00123',name:'前导零项目',enabled:true}]});
  assert.equal(exact.status,'enabled');assert.equal(exact.id,'00123');
  assert.deepEqual(exact.managedCandidates,[{id:'00123',name:'前导零项目',enabled:true}]);
  assert.equal((await read(receipt('11','disabled',at))).status,'disabled');
  for (const patch of [{source:'other'},{accountId:'12'},{advertiserId:'12'},{company:'orgalpha'},{edition:'both'},
    {status:'disabled',complete:false},{status:'disabled',complete:true},{readAt:at-1},{readAt:at+1},{id:null},{statDate:'2026-12-02'}]) {
    const response=await read({...original,...patch});
    assert.equal(response.status,'unknown');assert.equal(response.readAt,null);assert.equal(response.managedCandidates,undefined);
  }
});

test('场次级多户授权范围对旧排期和新排期均生效，任何成员运行中禁止扩户',async t=>{
  const f=fixture(t);
  for (const capturePolicy of [undefined,'enabledAds','scheduled']) {
    const p=savePlan(f.db,{id:randomUUID(),anchor:'A',douyinId:'host',accountIds:['11','22'],
      startsAt:new Date(at+day).toISOString(),endsAt:new Date(at+2*day).toISOString(),capturePolicy},at);
    for (const accountId of p.accountIds) {
      f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
        .run(randomUUID(),JSON.stringify({planId:p.id,accountId,planAiMember:true}),at,at);
    }
    for (const patch of [{accountIds:['11','22','33']},{accountIds:['11']},{douyinId:'different'},
      {startsAt:new Date(at+day+minute).toISOString()},{anchor:'B'}]) {
      assert.throws(()=>updatePlan(f.db,p.id,{...p,...patch},at+1000),{status:409});
    }
    f.db.prepare("UPDATE shows SET status='ended' WHERE json_extract(config,'$.planId')=?").run(p.id);
    assert.equal(updatePlan(f.db,p.id,{...p,accountIds:['22','33']},at+1000).revision,2);
  }
});

test('本户探测在途时，新保存的户和旧排期独立读取；删除只取消该户探测',async t=>{
  const f=fixture(t),a=f.add(['11']);
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),seen=Promise.withResolvers();
  let probing;
  f.onProbe=async(id,signal)=>{
    if (id==='11') {
      probing=signal;entered.resolve();
      await new Promise(resolve=>{signal.addEventListener('abort',resolve,{once:true});release.promise.then(resolve);});
      signal.throwIfAborted();
    }
    if (id==='22') seen.resolve();
  };
  f.states={'11':'enabled','22':'enabled'};
  const run=f.worker.tick();
  try {
    await entered.promise;
    const b=f.add(['22']);
    const c=savePlan(f.db,{id:randomUUID(),anchor:'旧排期',douyinId:'original',accountIds:['33'],
      startsAt:new Date(at).toISOString(),endsAt:new Date(at+minute).toISOString()},at);
    assert.equal(f.worker.tick(),run);
    await Promise.race([seen.promise,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('其他户没有获得读取机会')),1200);timer.unref();})]);
    for(let n=0;n<20 && (!f.byId(b).get('22').readAt || !f.byId(c).get('33').readAt);n++) await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.byId(b).get('22').readAt,at);assert.equal(f.byId(c).get('33').readAt,at);
    assert.equal(f.calls.filter(([id,,kind])=>id==='11' && kind==='switch').length,1);
    deletePlan(f.db,a.id,{revision:1});f.worker.cancelUnusedRead();assert.equal(probing.aborted,true);
  } finally {release.resolve();await run;}
});

test('完整候选与单次授权独立，后返回的智擎候选按自己的读取时刻到期',async t=>{
  const f=fixture(t),p=f.add(['11']);
  const rows=Array.from({length:1200},(_,i)=>({id:String(i+1),name:'智擎项目',enabled:false}));
  f.onProbe=()=>{
    f.now=at+5000;
    return {...receipt('11','enabled',at),edition:'marketing',id:'7001',completedAt:f.now,managedReadAt:f.now,managedCandidates:rows};
  };
  await f.worker.tick();
  assert.equal(f.worker.managedCandidates(p.id,'11').length,1200);
  f.now=at+2*minute;
  assert.equal(f.worker.accountCaptureAllowed(p.id,'11'),false);
  assert.equal(f.worker.managedCandidates(p.id,'11').length,1200);
  f.now+=5000;assert.deepEqual(f.worker.managedCandidates(p.id,'11'),[]);
});

test('服务关闭同时取消两户在途开关探测，并等释放后才完成，未入队的户不再启动',async t=>{
  const f=fixture(t),signals=new Map(),entered=Promise.withResolvers();
  f.add(['11','22','33']);
  f.onProbe=async(id,signal)=>{
    signals.set(id,signal);
    if (signals.size===2) entered.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    signal.throwIfAborted();
  };
  const run=f.worker.tick();
  await entered.promise;await f.worker.close();await run;
  assert.deepEqual([...signals.keys()].sort(),['11','22']);
  assert.ok([...signals.values()].every(signal=>signal.aborted));
  assert.equal(f.db.prepare('SELECT count(*) n FROM plan_ad_checks').get().n,0);
});

const pageCursor=(accountId,edition,when,page=13)=>({accountId,edition,statDate:new Date(when+8*60*minute).toISOString().slice(0,10),
  at:when,page,total:1201,size:100,sortKey:'s'.repeat(43),previousIdsKey:'i'.repeat(43)});

test('双版分开续页，重启与单轮读取故障后继续找到第 1201 个零消耗项目，空尾页不能证明全关',async t=>{
  const f=fixture(t),p=f.add(['11','22']);
  const standard=pageCursor('11','standard',at),marketing=pageCursor('11','marketing',at,2);
  let step=0;
  f.onProbe=(id,_signal,cursors)=>{
    if (id==='22') {assert.deepEqual(cursors,{});return receipt(id,'unknown',f.now);}
    if (step===0) {
      assert.deepEqual(cursors,{});
      return {...receipt(id,'unknown',f.now),cursors:{standard,marketing}};
    }
    assert.deepEqual(cursors,{standard,marketing});
    if (step===1) throw Error('本轮浏览器超时');
    if (step===2) {
      // An inconsistent negative carrying an unfinished edition stays unknown.
      return {...receipt(id,'disabled',f.now),cursors:{standard:{...standard,accountId:'22',at:f.now}}};
    }
    const first=(cursors.standard.page-1)*cursors.standard.size+1;
    assert.equal(first,1201);
    return {...receipt(id,'enabled',f.now),id:String(first),cursors:{standard:null,marketing:null}};
  };
  await f.worker.tick();assert.equal(f.byId(p).get('11').adAvailability.status,'unknown');
  assert.equal(f.byId(p).get('11').adAvailability.browserCursors,undefined);
  await f.reopen();
  for (step=1;step<=3;step++) {
    f.now+=minute;await f.worker.tick();
    const row=f.byId(p).get('11');
    if (step<3) {assert.equal(row.adAvailability.status,'unknown');assert.equal(row.readAt,null);}
    else {assert.equal(row.adAvailability.id,'1201');assert.equal(row.editionReports.standard.totals.spendFen,0);}
  }
});

test('游标不跨越北京日期、重新授权或重新加入的排期范围',async t=>{
  const f=fixture(t),p=f.add(['11']);
  f.now=Date.parse('2026-12-01T15:59:00Z');
  const inputs=[];
  f.onProbe=(id,_signal,cursors)=>{
    inputs.push(cursors);
    return {...receipt(id,'unknown',f.now),cursors:{standard:pageCursor(id,'standard',f.now)}};
  };
  await f.worker.tick();
  f.now+=minute;await f.worker.tick();
  assert.deepEqual(inputs,[{},{}]);
  f.now+=minute;await f.worker.tick();
  assert.equal(inputs.at(-1).standard.page,13);
  const removed=updatePlan(f.db,p.id,{...p,accountIds:['22']},f.now);
  updatePlan(f.db,p.id,{...removed,accountIds:['11']},f.now);
  f.now+=minute;await f.worker.tick();
  assert.deepEqual(inputs.at(-1),{});
  f.access=()=>{throw Object.assign(Error('confirmed revoke'),{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});};
  f.accountAccess=()=>'revoked';
  f.now+=minute;await f.worker.tick();
  assert.equal(f.byId(p).get('11').authorizationStatus,'revoked');
  f.access=()=>{};f.accountAccess=()=>'authorized';f.add(['11']);
  f.now+=minute;await f.worker.tick();assert.deepEqual(inputs.at(-1),{});
});

test('主播变更导致原 slot 作废时，不把旧范围在途的游标和开关证据写入新范围',async t=>{
  const f=fixture(t),p=f.add(['11']),started=Promise.withResolvers(),release=Promise.withResolvers();
  f.onProbe=async id=>{
    started.resolve();await release.promise;
    return {...receipt(id,'enabled',f.now),cursors:{standard:pageCursor(id,'standard',f.now)}};
  };
  const run=f.worker.tick();await started.promise;
  updatePlan(f.db,p.id,{...p,anchor:'新主播'},f.now);
  release.resolve();await run;
  const row=f.byId(p).get('11');
  assert.equal(row.adAvailability.status,'unknown');assert.equal(row.readAt,null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM plan_ad_checks').get().n,0);
  f.onProbe=(id,_signal,cursors)=>{
    assert.deepEqual(cursors,{});return receipt(id,'disabled',f.now);
  };
  f.now+=minute;await f.worker.tick();assert.equal(f.byId(p).get('11').adAvailability.status,'disabled');
});

test('本轮从尾页继续，即使返回空尾页并清除游标也要另起一轮完整验证才能报全关',async()=>{
  const check=previous=>readAccountAvailability({reports:{readReportDetails:async()=>{throw Error('offline');}},
    readBrowser:async()=>({...receipt('11','disabled',at),cursors:{standard:null,marketing:null}}),
    company:'orgbravo',accountId:'11',at,clock:()=>at,previous,signal:new AbortController().signal});
  const tail=await check({browserCursors:{standard:pageCursor('11','standard',at-minute)}});
  assert.equal(tail.status,'unknown');assert.deepEqual(tail.browserCursors,{});
  assert.equal((await check(tail)).status,'disabled');
});

test('部分页未见原零消耗项目时重新按精确 ID 核实，关闭、异常或失权均不延用开启读时',async()=>{
  const previous={...receipt('11','enabled',at-minute),enabledPage:13};
  const hint={edition:'standard',id:'123',readAt:at-minute,page:13};
  const query={advertiserId:'11',edition:'standard',ids:['123']};
  const states={source:'oceanengine-api',advertiserId:'11',edition:'standard',idField:'cdp_project_id'};
  async function run(state,reported=false) {
    const requests=[];
    const response=await readAccountAvailability({accountId:'11',at,clock:()=>at+10,signal:new AbortController().signal,
      previous,readBrowser:async options=>{
        assert.deepEqual(options.previousEnabled,hint);
        return {...receipt('11','unknown',at),completedAt:at+1};
      },reports:{readReportDetails:async q=>report(q,reported && q.edition==='standard'?['123']:[]),readAdSwitches:async q=>{
        requests.push(q);
        if (state instanceof Error) throw state;
        return requests.length===1?state:{...states,rows:[{id:'123',enabled:true}]};
      }}});
    assert.deepEqual(requests[0],query);
    return response;
  }
  const on=await run({...states,rows:[{id:'123',enabled:true}]});
  assert.equal(on.status,'enabled');assert.equal(on.source,'oceanengine-api');assert.equal(on.readAt,at+10);assert.equal(on.id,'123');
  const off=await run({...states,rows:[{id:'123',enabled:false}]},true);
  assert.equal(off.status,'unknown');assert.equal(off.lastEnabled,undefined);
  for (const state of [{...states,rows:[]},{...states,advertiserId:'22',rows:[{id:'123',enabled:true}]},Error('offline')]) {
    const retry=await run(state);
    assert.equal(retry.status,'unknown');assert.deepEqual(retry.lastEnabled,hint);assert.equal(retry.id,undefined);
  }
  await assert.rejects(run(Object.assign(Error('denied'),{status:403})),{status:403});
});

test('本机按原始前导零 ID 及页码复查，仅当前读数能继续采集，隔日和撤权后不再定位',async()=>{
  const previous={...receipt('11','enabled',at-minute),id:'00123',enabledPage:13};
  const hint={edition:'standard',id:'00123',readAt:at-minute,page:13};
  async function run(observed,prior=previous,cursorAfter=-1,want=hint) {
    const requests=[],inputs=[];
    const result=await readAccountAvailability({accountId:'11',at,clock:()=>at+15,signal:new AbortController().signal,
      previous:prior,cursorAfter,readBrowser:async({previousEnabled})=>{
        inputs.push(previousEnabled);
        return {...receipt('11','unknown',at),completedAt:at+10,previousEnabledObservation:observed};
      },reports:{readReportDetails:async q=>report(q),readAdSwitches:async q=>{requests.push(q);}}});
    assert.deepEqual(inputs,[want??undefined]);assert.deepEqual(requests,[]);
    return result;
  }
  const fresh={edition:'standard',id:'00123',enabled:true,page:13,readAt:at+6};
  const on=await run(fresh);
  assert.equal(on.status,'enabled');assert.equal(on.readAt,at+6);assert.equal(on.enabledPage,13);assert.equal(on.id,'00123');
  assert.equal((await run({...fresh,enabled:false})).lastEnabled,undefined);
  for (const sample of [undefined,{...fresh,readAt:at-1},{...fresh,readAt:at+11},{...fresh,edition:'marketing'},{...fresh,id:'123'}]) {
    const retry=await run(sample);assert.equal(retry.status,'unknown');assert.deepEqual(retry.lastEnabled,hint);
  }
  const retry=await run(undefined);
  assert.equal((await run(fresh,retry)).status,'enabled');
  for (const prior of [{...previous,accountId:'22'},{...previous,readAt:at-day},{...previous,source:'other'}]) {
    assert.equal((await run(fresh,prior,-1,null)).status,'unknown');
  }
  assert.equal((await run(fresh,previous,at-1,null)).status,'unknown');
});
