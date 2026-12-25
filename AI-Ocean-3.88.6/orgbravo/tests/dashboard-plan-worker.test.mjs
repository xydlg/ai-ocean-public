import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planActivity,saveDecisionFeedback} from '../src/dashboard/action-review.mjs';
import {captureApiSample} from '../src/dashboard/api-sample.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const day='2026-12-01',at=Date.parse(day+'T12:00:00+08:00'),minute=60_000;
const accounts=['101','102'];
const result={summary:'等待复核',decisions:[]};
async function fixture(t,operatorGuidance) {
  const dir=mkdtempSync(join(tmpdir(),'plan-worker-')),owned=openDashboard(dir,{company:'orgbravo'});
  const f={now:at,open:new Set(accounts),reads:[],models:[],configured:[],switchOn:true};
  const db=owned.db,frames=new Map();
  const plan=savePlan(db,{id:randomUUID(),anchor:'测试',douyinId:'host',accountIds:accounts,
    startsAt:new Date(at+2*minute).toISOString(),endsAt:new Date(at+10*minute).toISOString(),capturePolicy:'enabledAds'},at);
  const engine=new Dashboard({db,clock:()=>f.now,accountCaptureAllowed:(_id,account)=>f.open.has(account),
    readSettings:()=>({model:'offline',reasoningEffort:''}),
    latestApi:({planId,accountId})=>plan.id===planId?frames.get(accountId):null,
    ledger:{configure:async s=>{f.configured.push(s.accountId);await f.onConfigure?.(s);},record:async()=>({accounts:[{status:'ok'}]}),
      end:async()=>({outcome:'handed_off'})},
    ai:{analyze:async({input,signal,instructions})=>{const prompt=JSON.parse(input),{accountId,sessionId}=prompt.fusion;
      f.models.push({accountId,sessionId,prompt,signal,instructions});return await f.onModel?.(accountId,signal)??result;}},
    platform:{capture:async({browserEdition,accountId,signal})=>{
      f.reads.push({accountId,browserEdition});await f.onRead?.(accountId,signal);signal.throwIfAborted();
      return browserEdition==='legacy'?{accountId,date:day,edition:'旧版',totalCount:0,units:[],summary:{spend:0,shows:0,clicks:0,paid:0}}:
        {accountId,day,updated:'12-01 12:00更新',projects:[{id:'77',name:'项目',spend:2,impr:10,clicks:2,pay:0,switchOn:f.switchOn,
          budget:'不限',bid:1,materialCount:0,materials:[]}]};
    },setEnabled:async()=>assert.fail('未获明确的启停许可')},
    reportClient:{accountAccess:async(...args)=>await f.onAccess?.(...args)??'authorized',
      readReportRange:async()=>assert.fail('不得重复读取已关联排期的日报'),
      readReportDetails:async()=>assert.fail('不得重复读取已关联排期的明细')}});
  const data={expectedRevision:engine.planAI.detail(plan).revision,mode:'suggest',goal:'核对数据',backgroundConsent:true};
  engine.planAI.apply(plan.id,{...data,...(operatorGuidance && {operatorGuidance})});
  const shows=engine.planAI.contexts([plan]).get(plan.id).shows;
  for (const accountId of accounts) {
    const frame=await captureApiSample(managedReportClient({accountId,projectId:'77',clock:()=>f.now}),
      {accountId,reportEdition:'both'},at,engine.shutdown.signal,{clock:()=>f.now});
    frames.set(accountId,{...frame,company:plan.company,accountId,planId:plan.id,completedAt:f.now});
  }
  const signal=engine.shutdown.signal;
  t.after(async()=>{await engine.stopWorker();owned.close();rmSync(dir,{force:true,recursive:true});});
  return Object.assign(f,{engine,shows,plan,db,frames,browser:()=>engine.browserStep(signal),api:()=>engine.fusionApiStep(signal),
    analyze:()=>engine.analyzeStep(signal)});
}

test('仅在本户广告开启时配置和读取，先后取得两版，远期排期共享报告；某户关闭继续轮转其他户',async t=>{
  const f=await fixture(t);f.open.delete('102');
  for (let n=0;n<6;n++) await f.browser();
  assert.deepEqual(f.configured,['101']);assert.deepEqual(f.reads.map(x=>x.accountId),['101','101']);
  await f.api();await f.api();await f.analyze();await f.analyze();
  assert.deepEqual(f.models.map(x=>x.accountId),['101']);
  f.open.delete('101');f.open.add('102');
  for (let n=0;n<4;n++) await f.browser();
  assert.deepEqual(f.configured,['101','102']);assert.deepEqual(f.reads.map(x=>x.accountId),['101','101','102','102']);
  await f.analyze();await f.analyze();assert.deepEqual(f.models.map(x=>x.accountId),['101','102']);
  f.now=Date.parse(f.plan.endsAt);await f.browser();await f.browser();
  assert.ok(!f.db.prepare("SELECT 1 FROM shows WHERE status='running'").get());
  assert.equal(f.db.prepare('SELECT count(*) n FROM operations').get().n,0);
});

test('共享物理浏览器最多一项，同时送模型的两户可以单独撤回，各自保存所属结果',async t=>{
  const f=await fixture(t);
  for (let n=0;n<2;n++) await f.browser();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.onRead=async()=>{entered.resolve();await release.promise;};
  const physical=f.browser();
  await entered.promise;
  assert.equal(f.browser(),physical);assert.equal(f.reads.length,1);
  release.resolve();await physical;f.onRead=null;await f.browser();
  const first=Promise.withResolvers(),again=Promise.withResolvers();
  f.onModel=async()=>{first.resolve();await again.promise;return result;};
  const a=f.analyze();
  assert.equal(await Promise.race([first.promise.then(()=>true),a.then(()=>false)]),true);
  const b=f.analyze();
  while (f.models.length<2) await Promise.race([b.then(()=>assert.fail('第二户未取得分析机会')),new Promise(resolve=>setImmediate(resolve))]);
  const [left,right]=f.models;
  f.engine.block(f.shows.get(left.accountId),Error('本户浏览器交接'));
  assert.equal(left.signal.aborted,true);assert.equal(right.signal.aborted,false);
  again.resolve();await Promise.all([a,b]);
  assert.equal(f.engine.state(left.sessionId).decisions.length,0);
  assert.equal(f.engine.state(right.sessionId).decisions.length,1);
});

test('授权复核期间本户开关转为未知会阻止模型，另户收到独立结果；某户迟到的浏览器读数不能入库',async t=>{
  const f=await fixture(t);
  for (let n=0;n<4;n++) await f.browser();
  f.onAccess=async id=>{if (id==='101') f.open.delete(id);return 'authorized';};
  await f.analyze();await f.analyze();
  assert.deepEqual(f.models.map(x=>x.accountId),['102']);
  const sid=f.shows.get('102').id;
  const count=()=>f.db.prepare('SELECT count(*) n FROM samples WHERE sid=?').get(sid).n;
  f.now+=10_000;
  f.onRead=async id=>{f.open.delete(id);};
  await f.browser();await f.browser();
  assert.equal(count(),1);
});

test('浏览器配置错误仅标记实际选中的户，下一户可配置并继续采样',async t=>{
  const f=await fixture(t);
  const broken=f.engine.workerRow('test').id;
  f.onConfigure=async s=>{if(s.id===broken) throw Error('单户故障');};
  for (let i=0;i<5;i++) {
    f.engine.tick();
    await Promise.all([...f.engine.tasks.values()]);
  }
  const ok=[...f.shows.values()].find(s=>s.id!==broken);
  assert.equal(f.engine.need(broken).blocked,'单户故障');assert.equal(f.engine.need(ok.id).blocked,null);
  assert.ok(f.reads.some(item=>item.accountId===ok.accountId));
});

const card={condition:'项目连续两轮增加消耗',advice:'暂停本户项目七十七',exception:'开播第一轮继续观察',review:'下一分钟复查归因付费'};

test('整场逐户经验随融合请求发到所属户，采样结果记录实际版本，经验不授予项目开关',async t=>{
  const f=await fixture(t,[{accountId:'101',card}]);
  f.onModel=async()=>({summary:'继续观察本场数据',decisions:[{edition:'standard',projectId:'77',action:'hold',reason:'观察下一日内窗口'}]});
  for(let n=0;n<4;n++) await f.browser();
  await f.analyze();await f.analyze();
  assert.deepEqual(f.models.map(model=>model.accountId).sort(),accounts);
  const account=f.engine.planAI.detail(f.plan).accounts.find(item=>item.accountId==='101');
  const version=account.operatorGuidance.version;
  assert.ok(Number.isSafeInteger(version) && version>0);
  for(const {accountId,sessionId,prompt} of f.models) {
    const row=f.db.prepare('SELECT analysis,result FROM samples WHERE sid=? AND id=?').get(sessionId,prompt.fusion.browserRoundId);
    assert.equal(row.analysis,'done');const outcome=JSON.parse(row.result);
    if(accountId==='101') {
      assert.deepEqual(prompt.operatorGuidance,{version,...card});
      assert.equal(outcome.operatorGuidanceVersion,version);
    }else{
      assert.equal(Object.hasOwn(prompt,'operatorGuidance'),false);
      assert.equal(JSON.stringify(prompt).includes(card.advice),false);
      assert.equal(Object.hasOwn(outcome,'operatorGuidanceVersion'),false);
    }
    assert.equal(outcome.decisions[0].permission.allowed,false);
    assert.deepEqual(f.engine.need(sessionId).projectIds,[]);
  }
  f.engine.planAI.apply(f.plan.id,{mode:'suggest',backgroundConsent:true,goal:'核对数据',
    expectedRevision:f.engine.planAI.detail(f.plan).revision,operatorGuidance:[{accountId:'101',card:null}]});
  assert.equal(f.engine.planAI.detail(f.plan).accounts[0].operatorGuidance,null);
  const history=planActivity(f.db,f.plan,f.now).items;
  assert.deepEqual(history.find(x=>x.accountId==='101').operatorGuidance,{version,...card});
  assert.equal(Object.hasOwn(history.find(x=>x.accountId==='102'),'operatorGuidance'),false);
  await f.browser();await f.browser();
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,0);
});

test('模型尚在使用旧经验时修改本户版本，其迟到响应不保存也不进入执行队列',async t=>{
  const f=await fixture(t,[{accountId:'101',card}]);f.open.delete('102');
  for(let n=0;n<6;n++) await f.browser();
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  f.onModel=async()=>{entered.resolve();await resume.promise;return {summary:'旧经验的迟到结论',decisions:[]};};
  const running=Promise.all([f.analyze(),f.analyze()]);
  try{
    assert.equal(await Promise.race([entered.promise.then(()=>true),running.then(()=>false)]),true);
    const [request]=f.models;assert.equal(request.accountId,'101');
    const updated=f.engine.planAI.apply(f.plan.id,{expectedRevision:f.engine.planAI.detail(f.plan).revision,
      mode:'suggest',backgroundConsent:true,goal:'核对数据',operatorGuidance:[{accountId:'101',card:{...card,advice:'等待新的归因付费数据'}}]});
    const version=updated.accounts.find(item=>item.accountId==='101').operatorGuidance.version;
    assert.ok(version>request.prompt.operatorGuidance.version);
  }finally{resume.resolve();await running;}
  const [{sessionId,prompt}]=f.models;
  const row=f.db.prepare('SELECT analysis,result FROM samples WHERE sid=? AND id=?').get(sessionId,prompt.fusion.browserRoundId);
  assert.equal(row.analysis,'skipped');assert.equal(row.result,null);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,0);
});

function assertEmptyQueues(f) {
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,0);
}
test('监控时按模型实际看到的智擎项目和开关原值记录影子建议，可由投手采纳或否决',async t=>{
  for(const [enabled,action] of [[true,'pause'],[false,'enable']])await t.test(action,async t=>{
    const f=await fixture(t,[{accountId:'101',card}]);f.switchOn=enabled;
    f.onModel=async()=>({summary:'比较本户建议',decisions:[{edition:'standard',projectId:'77',action,reason:'对照本户经验'}]});
    for(let n=0;n<4;n++) await f.browser();
    await f.analyze();await f.analyze();assert.equal(f.models.length,2);
    for(const {accountId,sessionId,prompt,instructions} of f.models) {
      const row=f.db.prepare('SELECT analysis,result FROM samples WHERE sid=? AND id=?').get(sessionId,prompt.fusion.browserRoundId);
      const shadow=prompt.fusion.actionEvidence.shadowSwitchAdvice;
      if(accountId==='102') {
        assert.match(instructions,/action 仅限 hold、wait/u);
        assert.equal(shadow,undefined);assert.equal(row.analysis,'failed');assert.equal(row.result,null);continue;
      }
      assert.match(instructions,/shadowSwitchAdvice/u);assert.doesNotMatch(instructions,/action 仅限 hold、wait/u);
      assert.deepEqual(shadow,{edition:'standard',adviceOnly:true,projects:[{projectId:'77',enabled,action}]});
      assert.equal(row.analysis,'done');
      const decision=JSON.parse(row.result).decisions[0];
      assert.equal(decision.action,action);assert.equal(decision.permission.allowed,false);
      assert.equal(decision.permission.code,'shadowAdvice');
      const item=planActivity(f.db,f.plan,f.now).items.find(x=>x.roundId===prompt.fusion.browserRoundId);
      assert.equal(item.canFeedback,true);
      saveDecisionFeedback(f.db,f.plan,{decisionId:item.decisionId,outcome:'rejected',reason:'后续付费尚未成熟'},f.now);
    }
    await f.browser();await f.browser();assertEmptyQueues(f);
  });
});
test('只读影子名单拒绝不符的版本、动作、缺失证据和被裁剪的项目',async t=>{
  const cases=[
    {name:'另一投放版次',edition:'marketing',edit:({groups})=>{
      groups.marketing={...groups.marketing,status:'ok',projectCount:1,projects:[{...groups.standard.projects[0],entityType:'unit',projectId:'88'}]};
    }},
    {name:'当前方向无变化',action:'enable'},
    {name:'开关未知',prepare:f=>{f.switchOn=null;}},
    {name:'API项目歧义',edit:({report})=>{report.ambiguousIds=['77'];}},
    {name:'API同版项目缺失',edit:({report})=>{report.rows[0].id='78';}},
    {name:'浏览器重复项目',edit:({groups})=>{groups.standard.projects.push({...groups.standard.projects[0]});}},
    {name:'名单上限',optionCount:20,edit:({groups,report})=>{
      const ids=Array.from({length:20},(_,i)=>String(i+100));
      groups.standard.projects.unshift(...ids.map(id=>({...groups.standard.projects[0],id})));
      groups.standard.projectCount=groups.standard.projects.length;
      report.rows.push(...ids.map(id=>({...report.rows[0],id})));report.total=report.rows.length;
    }},
    {name:'浏览器明细被裁剪',browserOmits:true,edit:({groups})=>{
      const row=groups.standard.projects[0];
      groups.standard.projects.unshift(...Array.from({length:450},(_,i)=>({...row,id:String(100+i)})));
      groups.standard.projectCount=groups.standard.projects.length;
    }},
    {name:'托管中的只读户',prepare:f=>{
      f.engine.planCandidateReader=(_,account)=>account==='102'?[{id:'77',enabled:true}]:[];
      const grants=accounts.map(accountId=>({accountId,projectIds:accountId==='102'?['77']:[],allowEnable:false,allowPause:accountId==='102'}));
      f.engine.planAI.apply(f.plan.id,{expectedRevision:f.engine.planAI.detail(f.plan).revision,mode:'auto',goal:'核对数据',
        backgroundConsent:true,grants},new Map([['102',[{id:'77'}]]]));
    }},
  ];
  for(const scenario of cases) await t.test(scenario.name,async t=>{
    const f=await fixture(t,[{accountId:'101',card}]);f.open.delete('102');scenario.prepare?.(f);
    for(let n=0;n<6;n++) await f.browser();
    const report=f.frames.get('101').editionReports.standard.apiReports.ad;
    const sid=f.shows.get('101').id;
    const point=f.db.prepare('SELECT id,data FROM samples WHERE sid=?').get(sid);
    const data=JSON.parse(point.data),groups=data.browserEditions;
    scenario.edit?.({groups,report});
    f.db.prepare('UPDATE samples SET data=? WHERE id=?').run(JSON.stringify(data),point.id);
    const {edition='standard',action='pause'}=scenario;
    f.onModel=async()=>({summary:'复核',decisions:[{edition,action,projectId:'77',reason:'按经验核对'}]});
    await f.analyze();await f.analyze();assert.equal(f.models.length,1);
    const options=f.models[0].prompt.fusion.actionEvidence.shadowSwitchAdvice?.projects??[];
    if (scenario.optionCount) assert.equal(options.length,scenario.optionCount);
    if (scenario.browserOmits) assert.ok(!f.models[0].prompt.fusion.browser.browserEditions.standard.projects.some(p=>p.id==='77'));
    if (edition==='standard') assert.ok(!options.some(p=>p.projectId==='77' && p.action===action));
    const row=f.db.prepare('SELECT analysis,result FROM samples WHERE id=?').get(point.id);
    assert.equal(row.analysis,'failed');assert.equal(row.result,null);assertEmptyQueues(f);
  });
});
