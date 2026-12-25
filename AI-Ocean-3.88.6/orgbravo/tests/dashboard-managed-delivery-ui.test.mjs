import assert from 'node:assert/strict';
import test from 'node:test';
import {writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fixture,options as baseOptions,plan,now,a,b,projectId} from './helpers/managed-ui-fixture.mjs';

const options={...baseOptions,timeout:60000};
async function screenshot(t,page,name){
  const file=join(tmpdir(),'managed-delivery-'+name+'.png');
  const png=await page.screenshot({animations:'disabled'});assert.ok(png.length>10000);
  await writeFile(file,png);t.diagnostic('合成操作截图 '+file);
}
const digest='a'.repeat(64),rid='proposal-1',tpl='c'.repeat(64);
const projection={proposalId:rid,accountId:a,projectId,kind:'budget',direction:'increase',digest,expectedRevision:'rev-9',
  expiresAt:now+600000,proposal:{kind:'budget',projectId,expectedFen:80000,targetFen:90000,effective:'now',reason:'预算不足',reviewWhen:'十五分钟后核对'},
  canDraft:true,permission:{allowed:true,reason:'本场逐笔授权'}};
async function setup(t,handlers={},width=1440) {
  const f=await fixture(t,async q=>{
    const h=handlers[(q.post?'POST ':'GET ')+q.part];
    if (!h) return false;
    if (typeof h==='function') await h(q);else await q.ok(h);
    return true;
  });
  f.p.managedDeliveryFull=true;
  f.page.setDefaultTimeout(8000);
  await f.page.setViewportSize({width,height:width<500?844:960});
  f.open=async(name)=>{
    await f.goto('live-plans/'+plan.id);await f.page.locator('.live-feedback').filter({hasNotText:'正在读取直播场次'}).waitFor({state:'attached'});
    const button=f.page.getByRole('button',{name,exact:true});
    try{await button.click();}catch(error){const state=await button.evaluate(el=>{const {x,y,width,height}=el.getBoundingClientRect(),hit=document.elementFromPoint(x+width/2,y+height/2);
      return {hidden:document.hidden,rect:[x,y,width,height],visibility:getComputedStyle(el).visibility,display:getComputedStyle(el).display,hit:hit?.closest('button')?.textContent,modal:document.querySelector('dialog')?.open,disabled:el.disabled};}).catch(()=>null);t.diagnostic(JSON.stringify({control:name,state,errors:f.errors}));throw error;}
    return f.page.getByRole('dialog');
  };
  return f;
}
test('旧净成交约束可见且不可被普通保存解除，新计划无此决策选项',options,async t=>{
  const f=await setup(t);f.mode.policyV1={allowFrom:'confirmation',objective:'netPayment',targetNetPaymentFen:80000};
  const dialog=await f.open('托管');
  assert.equal(await dialog.locator('option[value="netPayment"]').count(),0);
  await dialog.getByText(/旧净成交目标暂不可用/u).waitFor();
  assert.equal(await dialog.getByLabel('启用本场额外约束').isDisabled(),true);
  await dialog.getByLabel(/^同意后台/u).check();await dialog.getByRole('button',{name:'保存授权设置'}).click();
  await dialog.waitFor({state:'hidden'});assert.equal(f.writes.at(-1).data.policyV1.targetNetPaymentFen,80000);
  assert.equal(f.writes.at(-1).data.policyV1.objective,'netPayment');
  f.mode.policyV1=null;await f.page.getByRole('button',{name:'托管',exact:true}).click();
  assert.equal(await dialog.locator('option[value="netPayment"],input[name="targetNetPaymentFen"]').count(),0);
});
test('仅额外授权允许指定素材暂停，方向、父项目和子对象隔离，不附送项目启停或自动执行',options,async t=>{
  const f=await setup(t);Object.assign(f.mode.accounts[0],{automaticProjectIds:[],allowPause:false});
  const d=await f.open('托管');await d.getByLabel('启用本场额外约束').check();
  await d.getByRole('button',{name:'添加动作授权'}).click();
  const row=d.locator('[data-extra-grant]');await row.getByLabel('户号',{exact:true}).selectOption(a);
  await row.getByLabel('智擎项目',{exact:true}).selectOption(projectId);await row.getByLabel('动作',{exact:true}).selectOption('materialSwitch');
  await row.getByLabel('方向',{exact:true}).selectOption('pause');await row.getByLabel('素材 ID').fill('000700');
  await row.getByLabel('授权截止').fill('2026-12-07T10:00');await row.getByLabel('最多次数').fill('2');
  await row.getByLabel('冷却秒数').fill('60');assert.equal(await row.getByLabel('允许自动执行').isChecked(),false);
  await d.getByLabel(/^同意后台/u).check();await d.getByRole('button',{name:'保存授权设置'}).click();await d.waitFor({state:'hidden'});
  const w=f.writes.at(-1);assert.equal(w.owner,'orgbravo');assert.equal(w.csrf,'local-orgbravo');
  assert.deepEqual(w.data.policyV1.extraGrants,[{accountId:a,edition:'standard',projectId,kind:'materialSwitch',direction:'pause',materialId:'000700',expiresAt:Date.parse('2026-12-07T10:00:00+08:00'),automatic:false,maxCount:2,cooldownSec:60}]);
  assert.ok(w.data.grants.every(g=>!g.projectIds.length && !g.allowEnable && !g.allowPause));assert.deepEqual(f.errors,[]);
});
test('试填与确认分别操作，回执丢失原键重试，排队和回读待核均不显示平台成功',options,async t=>{
  let lost=true;const f=await setup(t,{
    'GET actions':{proposals:[projection],actions:[],capabilities:{}},['GET actions/'+rid+'/preview']:projection,
    ['POST actions/'+rid+'/draft']:{status:'draft',submitted:false,preview:{submitted:false,oldFen:80000,targetFen:90000,draftFen:90000,platformValid:true,cleanup:'cancelled'}},
    ['POST actions/'+rid+'/confirm']:async({route,ok,data})=>{if(lost){lost=false;return route.abort('failed');}await ok({proposalId:rid,requestKey:data.requestKey,accountId:a,projectId,kind:'budget',status:'queued'});},
  });
  const d=await f.open('逐笔动作');await d.getByRole('button',{name:'核对提案'}).click();
  await d.getByRole('button',{name:'试填金额草稿'}).click();await d.getByText(/草稿未提交/u).first().waitFor();
  assert.equal(f.writes.length,1);await d.getByRole('button',{name:'逐笔确认'}).click();
  await d.getByLabel('已核对本笔对象、原值和目标').check();
  const submit=d.getByRole('button',{name:'确认提交本笔'});await submit.click();await d.getByRole('alert').filter({hasText:/原请求键/u}).waitFor();
  await submit.click();await d.getByText(/已排队/u).first().waitFor();
  const [draft,w1,w2]=f.writes;assert.deepEqual(draft.data,{expectedRevision:'rev-9',digest});assert.deepEqual(w1.data,w2.data);
  assert.deepEqual(Object.keys(w1.data).sort(),['digest','expectedRevision','requestKey']);assert.deepEqual(f.errors,[]);
});
test('整场关停默认逐户交接，预览不写入，混合结果逐户保留，复核只用原键',options,async t=>{
  const preview={planId:plan.id,revision:'rev-9',digest,asOf:now,enabled:true,latest:null,members:[
    {accountId:a,sid:'s1',canClose:true,projectIds:[projectId],ledgerProjectIds:[projectId],uncoveredEditions:['marketing']},
    {accountId:b,sid:null,canClose:false,reason:'清单缺失',projectIds:[],ledgerProjectIds:[],uncoveredEditions:['marketing']}]};
  let key;const receipt=()=>({planId:plan.id,requestKey:key,id:'batch-1',status:'partial',verifiedStopped:false,currentAllOff:null,
    at:now,expiresAt:now+600000,members:[{
      accountId:a,sid:'s1',intent:'close',status:'uncertain',projectIds:[projectId],
      pending:[{operationKey:'original-1',queue:'switch',projectId,status:'uncertain'}],
      blockers:[
        {operationKey:'managed-1',queue:'managed',kind:'bid',planId:plan.id,sid:'s1',projectId,status:'uncertain'},
        {operationKey:'managed-1',queue:'managed',planId:'00000000-0000-4000-8000-000000007012',sid:'other',projectId,status:'uncertain'},
      ],
      lastReadback:{accountId:a,capturedAt:new Date(now).toISOString(),revision:45,complete:true,projects:[{id:projectId,switch:'on'}]},
      reason:'回读未返回',uncoveredEditions:['marketing'],
    },{accountId:b,projectIds:[],intent:'handoff',status:'handedOff',pending:[],uncoveredEditions:['marketing']}]});
  const f=await setup(t,{'GET close-preview':preview,'POST close':async({ok,data})=>{key=data.requestKey;await ok(receipt());}});
  const d=await f.open('下播关停');assert.equal(await d.locator('[value=close]:checked').count(),0);
  const row=d.locator('[data-close-account]').filter({hasText:a});await row.getByLabel('关停本户清单').check();
  await d.getByLabel('关停授权截止').fill('2026-12-07T09:40');
  await d.getByLabel('撤回已有预约复盘').check();await d.getByLabel('已逐户核对完整项目清单及未覆盖范围').check();
  await d.getByRole('button',{name:'按清单关停'}).click();await d.getByText('回读未返回',{exact:false}).first().waitFor();
  assert.equal(await d.evaluate(el=>el.scrollTop),0,'新回执应从批次标题和风险提示开始');
  await screenshot(t,f.page,'mixed-batch');const text=await d.innerText();assert.match(text,/部分/u);assert.ok(text.includes(a)&&text.includes(b)&&text.includes('标准版'));assert.doesNotMatch(text,/全部广告已关闭/u);
  assert.deepEqual(f.writes[0].data.members,[{accountId:a,intent:'close',projectIds:[projectId]},{accountId:b,intent:'handoff',projectIds:[]}]);
  const calls=[];await f.page.route('**/closes/'+key+'/recheck',route=>{calls.push(route.request().postDataJSON());return route.fulfill({json:receipt()});});
  const operations=d.getByRole('button',{name:'按原指令复核'});assert.equal(await operations.count(),2);assert.equal(await d.getByRole('link',{name:'到原排期核对'}).count(),1);
  await d.getByText(projectId+' · 开启',{exact:true}).waitFor();
  for(const [i,queue,k] of [[0,'switch','original-1'],[1,'managed','managed-1']]){
    await Promise.all([f.page.waitForResponse('**/closes/'+key+'/recheck'),operations.nth(i).click()]);assert.deepEqual(calls[i],{accountId:a,operationKey:k,queue});}
  assert.deepEqual(f.errors,[]);
});
const summary={planId:plan.id,anchor:'早场测试',goal:'观察平台归因',asOf:now,phase:'all',basis:'platformAttributedPaid',
  platformAttributedPaid:0,merchantOrders:null,attributedSpendFen:9000,attributedCostFen:null,metricsEdition:'standard',
  accounts:[{accountId:a,platformAttributedPaid:0,byEdition:{standard:{windows:1,from:now-300000,to:now,platformAttributedPaid:0,attributedSpendFen:9000,attributedCostFen:null},marketing:{windows:1,from:now-300000,to:now,platformAttributedPaid:3,attributedSpendFen:12000,attributedCostFen:4000}}},{accountId:b,platformAttributedPaid:null}],metrics:{coveredAccounts:1,totalAccounts:2,decisionCount:1},gaps:['B 户未取得同窗证据'],evidence:[]};
test('手机回看按当时可见时间查询，平台零与商户未接入分别显示，历史检索和留出评估不提交写入',options,async t=>{
  const prior='old-plan-1',live={...summary,currentCommonWindow:{commonWindow:{from:now-300000,to:now},platformAttributedPaid:7,attributedSpendFen:8400,attributedCostFen:1200,mature:false,complete:true,gaps:[]}};
  const f=await setup(t,{'GET business':live,'GET business/replay':async({url,ok})=>ok({...live,asOf:Number(url.searchParams.get('asOf'))}),'GET business/history':{references:[{planId:prior,revision:2,anchor:'早场测试',goal:'观察平台归因',recordedAt:now-86400000,summary}],gaps:[]},
    'GET business/evaluation':{reference:{planId:prior,metrics:{rejections:[{reason:'需先核对原值',count:2}]}},holdout:summary,metrics:{coveredAccounts:1},causalLift:null,gaps:['样本不构成对照']}},390);
  const d=await f.open('经营复盘');await d.getByText('商户实际出单').first().waitFor();
  assert.match(await d.innerText(),/商户实际出单\s*未接入/u);await d.getByRole('heading',{name:'当前共同窗口'}).waitFor();await d.getByText('分户与引用证据',{exact:true}).click();await d.getByText('标准版单元',{exact:true}).first().waitFor();await d.getByText('分户与引用证据',{exact:true}).click();
  await d.getByLabel('回放时点').fill('2026-12-07T09:25');await d.getByRole('button',{name:'按时点回放'}).click();
  await d.getByText(/截至该时点/u).waitFor();assert.equal(await d.getByRole('heading',{name:'当前共同窗口'}).count(),0);assert.ok(f.queries.some(q=>new URLSearchParams(q).get('asOf')===String(now-300000)));
  await d.getByRole('button',{name:'检索历史复盘'}).click();await d.getByRole('button',{name:'与本场作留出对照'}).click();
  await d.getByText('样本不构成对照').waitFor();await d.getByText(/需先核对原值/u).waitFor();assert.ok(f.queries.some(q=>new URLSearchParams(q).get('referencePlanId')===prior));
  assert.deepEqual(f.writes,[]);assert.deepEqual(f.errors,[]);assert.ok(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
});
test('整场建议呈现真实时间交集、覆盖缺口与风险，未分享摘要时不触发写入',options,async t=>{
  const f=await setup(t,{'GET insights':{insights:{asOf:now,remainingSec:600,complete:false,commonWindow:null,disposition:'investigate',reasons:['尚无共同时段'],gaps:['智擎缺一个端点'],
    accounts:[{accountId:a,complete:true,fresh:true,observedSpendFen:12000,contributionBps:null,window:null,gaps:[]}],risk:{remainingAlertFen:0},budget:{authorizedFen:null,availableFen:null},diagnostics:[{kind:'material',accountId:a,projectId,materialId:'0070',reason:'同父素材异常',refs:['src:1']}],refs:['src:1']}}});
  const d=await f.open('整场判断');for(const v of ['尚无共同时段','智擎缺一个端点','同父素材异常','0070','src:1']) await d.getByText(v,{exact:false}).first().waitFor();
  assert.deepEqual(f.writes,[]);assert.deepEqual(f.errors,[]);
});
test('模板学习与差异核对不会创建对象，冻结清单可查并单独确认，未核实的意图保留原编号',options,async t=>{
  const template={name:'早场受众',templateDigest:tpl,version:1,accountId:a,layers:['premium'],missing:[]};
  const intent={planId:plan.id,intentId:'intent-1',intentKey:'business-1',accountId:a,projectId,templateDigest:tpl,status:'previewed',expectedRevision:'rev-9',digest,before:{ids:['001'],complete:true,readAt:now},
    checklist:['已核对父项目范围'],params:{name:'早场任务',rate:'5'},authorityInherited:false};
  const capture={source:{version:'zhiqing',level:'premium',accountId:a,projectId},fields:[]};
  const f=await setup(t,{'GET actions':{proposals:[],actions:[],capabilities:[{kind:'createPremium',direction:'create',confirmed:true,automatic:false}]},'GET templates':{templates:[template]},'GET create-intents':{intents:[]},'POST templates/diff':{templateDigest:tpl,verdict:'differences',layers:[],missing:['受众地域待核']},'POST templates/learn':template,
    'POST create-intents/preview':async({data,ok})=>{intent.intentKey=data.intentKey;await ok(intent);},'GET create-intents/intent-1':intent,
    'POST create-intents/intent-1/confirm':async({ok,data})=>ok({...intent,status:'uncertain',requestKey:data.requestKey,note:'尚无唯一新任务'})});
  f.mode.policyV1={extraGrants:[{kind:'createPremium',direction:'create',edition:'standard',accountId:a,projectId,templateDigest:tpl,expiresAt:now+600000}]};
  const d=await f.open('模板与创建');await d.getByRole('button',{name:'学习模板'}).click();
  await d.getByLabel('模板名称').fill('早场受众');await d.getByLabel('来源户号').selectOption(a);await d.getByLabel('读取记录 JSON').fill(JSON.stringify([capture]));
  await d.getByRole('button',{name:'保存模板版本'}).click();await d.getByRole('button',{name:'核对模板差异'}).click();
  await d.getByLabel('目标页读取记录 JSON').fill(JSON.stringify([capture]));await d.getByRole('button',{name:'读取差异'}).click();await d.getByText(/受众地域待核/u).waitFor();
  await d.getByRole('button',{name:'返回模板列表'}).click();await d.getByRole('button',{name:'预览创建意图'}).click();
  await d.getByLabel('目标户号').selectOption(a);await d.getByLabel('父项目 ID').fill(projectId);await d.getByRole('button',{name:'冻结本次清单'}).click();
  await d.getByText('已核对父项目范围').waitFor();assert.ok(!f.writes.some(w=>w.path.endsWith('/confirm')));
  await d.getByLabel('已核对目标、模板和创建范围').check();await d.getByRole('button',{name:'确认本次创建'}).click();
  await d.getByText(/尚无唯一新任务/u).waitFor();assert.equal(f.writes.at(-1).data.digest,digest);assert.deepEqual(f.errors,[]);
});
test('排期已改绑后可回查冻结的原关停成员，实时预览仍必须与当前户集合完全一致',options,async t=>{
  const key='historical-1',preview={planId:plan.id,revision:'new-rev',digest,enabled:false,asOf:now,latest:{requestKey:key},members:[{accountId:a,projectIds:[],canClose:false}]};
  const batch={planId:plan.id,requestKey:key,id:'earlier-batch',finishedAt:now-10000,status:'partial',verifiedStopped:false,members:[
    {accountId:a,intent:'close',projectIds:[projectId],status:'verified',verifiedAt:now-60000,pending:[]},{accountId:b,intent:'handoff',projectIds:[],status:'handedOff',pending:[]}]};
  const f=await setup(t,{'GET close-preview':preview,['GET closes/'+key]:batch});f.p.accountIds=[a];
  const d=await f.open('下播关停');await d.getByRole('button',{name:'查询原批次'}).click();await d.getByText(/已移出当前排期/u).waitFor();
  assert.match(await d.innerText(),new RegExp(b));assert.equal(await d.getByRole('button',{name:'本户交接人工'}).count(),0);
  batch.members[1].accountId=a;await d.getByRole('button',{name:'刷新本批回执'}).click();await d.getByRole('alert').waitFor();
  preview.members=[{accountId:b,projectIds:[],canClose:false}];await d.getByRole('button',{name:'返回关停预览'}).click();
  await d.getByRole('alert').waitFor();assert.deepEqual(f.writes,[]);
});
test('最后可投视频有独立条件许可才开放额外确认，提交绑定所见摘要，服务端能力按 confirmed 和 automatic 分列',options,async t=>{
  const p={...projection,kind:'materialSwitch',direction:'pause',canDraft:false,permission:{allowed:false,reason:'本户最后可投视频须单独确认'},requiresLastMaterialConfirmation:true,
    proposal:{kind:'materialSwitch',direction:'pause',materialId:'00701',projectId,expectedEnabled:true,targetEnabled:false,reason:'人工复查'}};
  let writes=0;const f=await setup(t,{'GET actions':{proposals:[p],actions:[],capabilities:[{kind:'materialSwitch',direction:'pause',confirmed:true,automatic:false}]},['GET actions/'+rid+'/preview']:p,
    ['POST actions/'+rid+'/confirm']:async({data,ok})=>{writes++;assert.equal(data.lastMaterialDigest,digest);return ok({proposalId:rid,requestKey:data.requestKey,accountId:a,projectId,kind:p.kind,status:'queued'});}});
  const d=await f.open('逐笔动作');await d.getByText('服务端动作放行范围').click();assert.match(await d.innerText(),/逐笔已放行.*自动关闭/u);
  await d.getByRole('button',{name:'核对提案'}).click();assert.equal(await d.getByRole('button',{name:'逐笔确认'}).isDisabled(),true);
  p.permission={allowed:true,reason:'其余条件满足，需单独确认影响'};await d.getByRole('button',{name:'返回逐笔动作'}).click();await d.getByRole('button',{name:'核对提案'}).click();
  await d.getByRole('button',{name:'逐笔确认'}).click();await d.getByLabel('已核对本笔对象、原值和目标').check();
  const submit=d.getByRole('button',{name:'确认提交本笔'});await submit.click();assert.equal(writes,0);
  await d.getByLabel(/最后一条可投视频/u).check();await screenshot(t,f.page,'last-material-confirmation');await submit.click();await d.getByText(/已排队/u).waitFor();assert.equal(writes,1);
});
test('出价试填在确认前列出父价与关联任务条件有效出价变化、平台步长和交接原因',options,async t=>{
  const effects=[{taskId:'00122',enabled:true,status:'开启，未生效',oldTaskFen:1050,newTaskFen:1155,oldEffectiveFen:1050,newEffectiveFen:1155,premiumApplies:true}];
  const p={...projection,kind:'bid',proposal:{kind:'bid',direction:'increase',projectId,expectedFen:1000,targetFen:1100,effective:'now'},evidence:{bidEffects:effects,bidTerms:{optimizationGoal:'原冻结目标',pricingBasis:'原按转化出价',stepFen:1}}};
  const f=await setup(t,{'GET actions':{proposals:[p],actions:[],capabilities:[]},['GET actions/'+rid+'/preview']:p,
    ['POST actions/'+rid+'/draft']:{status:'handoff',submitted:false,note:'其他人改动了弹层，保留现场',preview:{submitted:false,oldFen:1000,targetFen:1100,draftFen:1100,platformValid:true,
      bidTerms:{optimizationGoal:'归因付费',pricingBasis:'每次转化',stepFen:5},impact:effects,impactCount:1}}});
  const d=await f.open('逐笔动作');await d.getByRole('button',{name:'核对提案'}).click();await d.getByText(/00122/u).first().waitFor();
  await d.getByRole('button',{name:'试填金额草稿'}).click();
  for(const v of ['原冻结目标','原按转化出价','每次转化','¥0.05','¥0.01','¥10.50','¥11.55','保留现场','任务生效且受众匹配时采用溢价','开启，未生效'])await d.getByText(v,{exact:false}).first().waitFor();
  assert.equal(await d.getByRole('button',{name:'逐笔确认'}).isDisabled(),true);assert.equal(f.writes.length,1);
});
test('判断请求慢于主体排期时，补入判断记录保留运营按钮节点、焦点和点击',options,async t=>{
  let arrive,finish;const arrived=new Promise(ok=>{arrive=ok;}),ready=new Promise(ok=>{finish=ok;});
  const f=await setup(t,{'GET activity':async({ok})=>{arrive();await ready;await ok({planId:plan.id,items:[]});},'GET actions':{proposals:[],actions:[],capabilities:[]}});
  await f.goto('live-plans/'+plan.id);await arrived;
  const el=f.page.getByRole('button',{name:'逐笔动作',exact:true});await el.focus();
  await el.evaluate(n=>{window.oldControl=n;});finish();
  await f.page.getByLabel('逐笔判断与追评').waitFor();
  assert.equal(await el.evaluate(n=>n===window.oldControl && n===document.activeElement),true);
  await el.click();await f.page.getByRole('heading',{name:'操作回执'}).waitFor();
});
test('监控界面逐户记录完整投手经验，目标、权限与其他户保持本次选择',options,async t=>{
  const f=await setup(t);
  f.mode.mode=f.p.aiMode.mode='suggest';
  for (const account of f.mode.accounts) Object.assign(account,{mode:'suggest',operatorGuidance:null});
  const d=await f.open('监控');
  await d.getByText('逐户投手经验',{exact:true}).click();
  const group=d.locator('[data-guidance-account]').first();
  const card={condition:'素材刚换过',advice:'先保持',exception:'广告已下线',review:'等两轮可比消耗'};
  await group.getByLabel('什么时候适用').fill(card.condition);
  await d.getByLabel(/^同意后台/u).check();
  const save=d.getByRole('button',{name:'保存授权设置'});await save.click();
  await d.getByText(/请完整填写户号/u).waitFor();assert.equal(f.writes.length,0);
  await group.getByLabel('你会怎样判断').fill(card.advice);
  await group.getByLabel('哪些情况例外').fill(card.exception);
  await group.getByLabel('何时复查、看什么').fill(card.review);
  await save.click();await d.waitFor({state:'hidden'});
  assert.deepEqual(f.writes[0].data.operatorGuidance,[{accountId:a,card}]);
  assert.equal(f.writes[0].data.shareHistory,false);assert.equal(Object.hasOwn(f.writes[0].data,'grants'),false);
});

test('监控模式只改变同场摘要分享，既有未接入口径、金额及监控权限不被删除',options,async t=>{
  const f=await setup(t);const old={allowFrom:'scheduledStart',objective:'netPayment',targetNetPaymentFen:50000,spendAlertFen:80000,sharePlanSummary:false,extraGrants:[]};
  f.mode.mode=f.p.aiMode.mode='suggest';f.mode.accounts.forEach(a=>a.mode='suggest');f.mode.policyV1=old;
  const d=await f.open('监控');const sharing=d.getByLabel('允许本场已核实的同主体户分享脱敏摘要');
  assert.equal(await sharing.isChecked(),false);await sharing.check();await d.getByLabel(/^同意后台/u).check();await d.getByRole('button',{name:'保存授权设置'}).click();await d.waitFor({state:'hidden'});
  assert.deepEqual(f.writes[0].data.policyV1,{...old,sharePlanSummary:true});assert.equal(Object.hasOwn(f.writes[0].data,'grants'),false);
  await f.page.getByRole('button',{name:'监控',exact:true}).click();await sharing.uncheck();await d.getByLabel(/^同意后台/u).check();await d.getByRole('button',{name:'保存授权设置'}).click();
  await d.waitFor({state:'hidden'});assert.deepEqual(f.writes.at(-1).data.policyV1,old);
});
test('同页重复归档在明确回执后换新键，丢失回执时沿原键重试',options,async t=>{
  let lost=true,conflict=true;const keys=new Map();
  const f=await setup(t,{'GET business':summary,'POST business/archive':async({data,ok,route})=>{
    if(!keys.has(data.requestKey))keys.set(data.requestKey,keys.size+1);
    if(lost){lost=false;return route.abort('failed');}if(conflict){conflict=false;return route.fulfill({status:409,json:{error:'归档期间证据更新'}});}return ok({planId:plan.id,revision:keys.get(data.requestKey),recordedAt:now});}});
  f.p.status='ended';const d=await f.open('经营复盘');
  await d.getByRole('button',{name:'冻结本场复盘'}).click();await d.getByRole('button',{name:'确认归档'}).click();
  await d.getByRole('alert').filter({hasText:/原请求键/u}).waitFor();await d.getByRole('button',{name:'确认归档'}).click();
  await d.getByRole('alert').filter({hasText:/归档期间证据更新/u}).waitFor();await d.getByRole('button',{name:'确认归档'}).click();
  await d.getByText(/已冻结归档版本 1/u).waitFor();await d.getByRole('button',{name:'冻结本场复盘'}).click();await d.getByRole('button',{name:'确认归档'}).click();
  await d.getByText(/已冻结归档版本 2/u).waitFor();assert.equal(f.writes[0].data.requestKey,f.writes[1].data.requestKey);assert.equal(f.writes[0].data.requestKey,f.writes[2].data.requestKey);assert.notEqual(f.writes[0].data.requestKey,f.writes[3].data.requestKey);
});
test('关停回执普通刷新仅 GET，转本户只读需要另确认，交接户重试结算不会附送停派授权',options,async t=>{
  const key='current-batch',first={accountId:a,intent:'close',status:'closing',projectIds:[projectId],pending:[],readOnly:false},
    second={accountId:b,intent:'handoff',status:'ending',projectIds:[],pending:[]};
  const batch={id:'batch-x',planId:plan.id,requestKey:key,status:'processing',members:[first,second]};
  const p={planId:plan.id,revision:'rev-9',digest,enabled:false,asOf:now,members:[a,b].map(accountId=>({accountId,canClose:false,projectIds:[]})),latest:{requestKey:key}};
  const f=await setup(t,{'GET close-preview':p,['GET closes/'+key]:batch,['POST closes/'+key+'/recheck']:async({ok,data})=>{if(data.accountId===a)first.readOnly=true;await ok(batch);}});
  const d=await f.open('下播关停');await d.getByRole('button',{name:'查询原批次'}).click();
  await d.getByRole('button',{name:'刷新本批回执'}).click();await d.getByRole('button',{name:'只读核验本户'}).click();
  assert.deepEqual(f.writes,[]);await d.getByLabel('停止本批本户后续点击并只读核验').check();await d.getByRole('button',{name:'确认只读核验'}).click();
  await d.getByRole('button',{name:'重试结算'}).click();await d.getByRole('button',{name:'确认重试结算'}).click();
  assert.deepEqual(f.writes.map(w=>w.data),[{accountId:a,stopDispatch:true},{accountId:b}]);
});
test('交接里的新动作待核沿排期动作原键复核，不串到项目开关或其他排期',options,async t=>{
  const key='money-old-key';let found=false;const f=await setup(t,{['POST actions/'+key+'/reconcile']:async({ok,data})=>{found=true;assert.deepEqual(data,{});await ok({planId:plan.id,requestKey:key,accountId:a,projectId,status:'uncertain'});}});
  f.handoff.members[0].pending=[{operationKey:key,queue:'managed',kind:'bid',sid:'local',accountId:a,planId:plan.id,projectId,status:'uncertain'}];
  await f.goto('live-plans/'+plan.id);await f.page.getByRole('button',{name:'按原键只读复核'}).click();
  await f.page.getByText(/已请求按原指令只读复核/u).waitFor();assert.equal(found,true);assert.equal(f.writes.at(-1).path,'live-plans/'+plan.id+'/actions/'+key+'/reconcile');
});
test('逐笔回执只展示绑定父项目的同期观察，交接回执逐户标明仍待账本确认',options,async t=>{
  const row={requestKey:'req-1',proposalId:rid,kind:'premiumRate',accountId:a,projectId,status:'verified',clicked:true,observed:'7',
    review:{scope:'parentProject',kind:'premiumRate',projectId,evidenceId:'parent-review-1',revision:2,status:'comparable',reason:'同窗可比',
      before:{spendFen:10200,paid:0},after:{spendFen:8100,paid:1},windowSec:300,lagSec:60,observedUntil:now,dueAt:now}};
  const f=await setup(t,{'GET actions':{proposals:[],actions:[row],capabilities:[]}});f.handoff.latest={id:'old-handoff',status:'releasing',at:now,members:[
    {...f.handoff.members[0],releaseStatus:'pending',releaseIssue:'账本失联，人工核对',nextRetryAt:now+60000},{...f.handoff.members[1],releaseStatus:'confirmed'}]};
  const d=await f.open('逐笔动作');await d.getByText(/父项目同期观察/u).first().waitFor();await d.getByText(/不能据此推断素材或任务本身效果/u).waitFor();
  assert.ok((await d.innerText()).includes('parent-review-1'));
  await d.getByRole('button',{name:'关闭弹窗'}).click();await f.page.locator('summary').filter({hasText:'最近交接'}).click();await f.page.getByText(/账本失联，人工核对/u).waitFor();assert.deepEqual(f.writes,[]);
});
test('自然结束后的本机对照可独立撤回，按后台当前版本关闭并刷新引用，不触碰广告',options,async t=>{
  const endMode={planId:plan.id,mode:'observe',revision:'ended-2',accounts:[a,b].map(accountId=>({accountId,mode:null,aiOff:true}))};
  let local=true;const f=await setup(t,{'GET business':summary,'GET mode':endMode,'GET business/history':async({ok})=>ok({references:[],localOnly:local,gaps:['无可比样本']}),
    'POST mode':async({ok,data})=>{assert.deepEqual(data,{expectedRevision:'ended-2',mode:'observe'});local=false;return ok({...endMode,revision:'ended-3'});}});
  f.p.status='ended';const d=await f.open('经营复盘');await d.getByRole('button',{name:'检索历史复盘'}).click();await d.getByRole('button',{name:'撤回本机历史比较'}).click();
  assert.deepEqual(f.writes,[]);await d.getByLabel('确认撤回本机历史比较').check();await d.getByRole('button',{name:'确认撤回比较'}).click();
  await d.getByText(/本机历史比较已撤回/u).waitFor();assert.equal(await d.getByRole('button',{name:'撤回本机历史比较'}).count(),0);assert.equal(f.writes.length,1);
});
test('已签出价口径与草稿独立，缺少冻结口径时草稿校验通过也不能确认',options,async t=>{
  const q={...projection,kind:'bid',proposal:{projectId,kind:'bid',expectedFen:600,targetFen:625,effective:'now'},evidence:{bidEffects:[]}};
  const dft={status:'draft',submitted:false,preview:{kind:'bid',submitted:false,oldFen:600,targetFen:625,draftFen:625,platformValid:true,bidTerms:{optimizationGoal:'本次页面',pricingBasis:'当前计价',stepFen:5},impact:[],impactCount:0}};
  const f=await setup(t,{'GET actions':{proposals:[q],actions:[],capabilities:[]},['GET actions/'+rid+'/preview']:q,['POST actions/'+rid+'/draft']:dft});
  const d=await f.open('逐笔动作');await d.getByRole('button',{name:'核对提案'}).click();await d.getByRole('button',{name:'试填金额草稿'}).click();
  await d.getByText('当前计价').waitFor();assert.equal(await d.getByRole('button',{name:'逐笔确认'}).isDisabled(),true);
  q.evidence.bidTerms={optimizationGoal:'原轮优化目标',pricingBasis:'冻结计价',stepFen:1};
  await d.getByRole('button',{name:'返回逐笔动作'}).click();await d.getByRole('button',{name:'核对提案'}).click();await d.getByRole('button',{name:'试填金额草稿'}).click();await d.getByText('当前计价').waitFor();
  await d.getByRole('button',{name:'逐笔确认'}).click();await d.getByText('冻结计价').waitFor();await d.getByText('当前计价').waitFor();assert.equal(f.writes.length,2);
});
test('逐笔调幅确认沿用冻结父价、目标任务金额和差额，保留原开关与未生效状态',options,async t=>{
  const p={...projection,kind:'premiumRate',direction:'decrease',canDraft:false,proposal:{kind:'premiumRate',projectId,taskId:'0073',expectedRate:'10',targetRate:'5',direction:'decrease'},evidence:{assetEvidence:{
    kind:'premiumRate',taskId:'0073',enabled:false,status:'未生效',pricingMode:'percent',rate:'10',parentBidFen:1000,taskBidFen:1100,projectedTaskBidFen:1050,deltaTaskBidFen:-50}}};
  const f=await setup(t,{'GET actions':{proposals:[p],actions:[],capabilities:[]},['GET actions/'+rid+'/preview']:p});
  const d=await f.open('逐笔动作');await d.getByRole('button',{name:'核对提案'}).click();
  const checkPrices=async()=>{
    await d.getByText('按父价预计目标任务价',{exact:true}).waitFor();
    const text=await d.innerText();
    for(const value of ['¥10.00','¥11.00','¥10.50','−¥0.50','未生效','不会重新开启'])assert.ok(text.includes(value),value);
  };
  await checkPrices();
  await d.getByRole('button',{name:'逐笔确认'}).click();
  await d.getByRole('heading',{name:'确认本笔实盘意图'}).waitFor();
  await checkPrices();
  assert.deepEqual(f.writes,[]);
});
test('旧版模板从原版别识别可恢复的父项目，仅为原业务键核对子单元',options,async t=>{
  const template={accountId:a,name:'旧版子单元',version:2,templateDigest:tpl,layers:['project','ad'],editions:['legacy']};
  const f=await setup(t,{'GET actions':{actions:[],proposals:[],capabilities:[]},'GET templates':{templates:[template]},'GET create-intents':{intents:[]},
    'POST templates/diff':async({ok,data})=>{assert.equal(data.legacyIntentKey,'legacy001');assert.equal(data.targetParentId,projectId);
      await ok({templateDigest:tpl,status:'unverified',layers:[],legacyRecovery:{parentProjectId:projectId,next:'childDraftOnly',parentCreationAllowed:false,platformWrite:false}});}});
  const d=await f.open('模板与创建');await d.getByRole('button',{name:'核对模板差异'}).click();await d.getByLabel('目标页读取记录 JSON').fill('{"fields":[]}');
  await d.getByLabel('旧版业务意图键（可选）').fill('legacy001');await d.getByLabel('已核实的旧版父项目 ID（可选）').fill(projectId);
  await d.getByRole('button',{name:'读取差异'}).click();await d.getByText(/仅继续核对子单元草稿/u).waitFor();assert.equal(f.writes.length,1);
});
test('整批历史成功只认含原目标全量回读的逐户证明，不能说明现在仍关闭',options,async t=>{
  const key='historical-proof',asOf=now-5000;const p={planId:plan.id,revision:'rev-9',digest,enabled:false,latest:{requestKey:key},members:[a,b].map(accountId=>({accountId,projectIds:[]}))};
  const proof={accountId:a,readbackAt:new Date(asOf).toISOString(),completeReadback:true,readbackAfterActions:true,projectSwitches:{[projectId]:'off'}};
  const historic=(operationKey)=>({operationKey,queue:'managed',kind:'bid',planId:plan.id,projectId,status:'uncertain'});
  const m={accountId:a,projectIds:[projectId],intent:'close',status:'verified',verifiedAt:asOf,proof,pending:[],pendingAtSubmit:[historic('original-at-submit')]},
    batch={id:'batch',requestKey:key,planId:plan.id,status:'verified',finishedAt:now,verifiedStopped:true,members:[m,{
      accountId:b,projectIds:[],registeredProjectIds:['0051'],intent:'handoff',status:'handedOff',pending:[],pendingAtEnd:[historic('original-at-end')],
    }]};
  const f=await setup(t,{'GET close-preview':p,['GET closes/'+key]:batch});const d=await f.open('下播关停');await d.getByRole('button',{name:'查询原批次'}).click();
  await d.getByText(/指定范围已逐户核实关停/u).waitFor();assert.match(await d.innerText(),/不证明广告此刻仍全部关闭/u);
  await d.getByText('交接时登记的智擎项目',{exact:true}).waitFor();await d.getByText('0051',{exact:true}).waitFor();
  await d.getByText('提交时待核快照',{exact:true}).click();await d.getByText(/original-at-submit/u).waitFor();
  await d.getByText('本户结算时待核快照',{exact:true}).click();await d.getByText(/original-at-end/u).waitFor();
  assert.equal(await d.getByRole('button',{name:'按原指令复核'}).count(),0);
  proof.projectSwitches[projectId]='unknown';await d.getByRole('button',{name:'刷新本批回执'}).click();await d.getByText(/尚不能确认指定范围全部关停/u).waitFor();assert.deepEqual(f.writes,[]);
});
test('查询时点与回执不符时拒绝把当前记录标为历史回放',options,async t=>{
  const f=await setup(t,{'GET business':summary,'GET business/replay':summary});const d=await f.open('经营复盘');
  await d.getByLabel('回放时点').fill('2026-12-07T09:25');await d.getByRole('button',{name:'按时点回放'}).click();
  await d.getByRole('alert').filter({hasText:/回放时点/u}).waitFor();assert.equal(await d.getByText('截至该时点的记录').count(),0);assert.deepEqual(f.writes,[]);
});
