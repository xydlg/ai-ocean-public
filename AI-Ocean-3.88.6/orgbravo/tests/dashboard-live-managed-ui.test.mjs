import assert from 'node:assert/strict';
import test from 'node:test';
import {renderLiveWall,handoffRecords} from '../src/dashboard/web/live-wall.mjs';
import {fixture as isolatedPage,playwright,options,plan,now,from,managedFrom,effectAt,accountIds,a,b,projectId,decision,suggestion,preview} from './helpers/managed-ui-fixture.mjs';

let browser;
test.before(async()=>{if(playwright)browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});});
test.after(()=>browser?.close());
const fixture=t=>isolatedPage(t,undefined,browser);

test('大屏把日报、本场与接管读数分开，保留开播前基线、部分覆盖、实测零与未知',()=>{
  const html=renderLiveWall(plan,{now});
  const metrics=[...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/gu)].map(m=>[m[1],m[2]]);
  for (const pair of [['今日账户消耗','¥5,000.00'],['本场观测增量','¥2,000.00'],['AI 接管以来增量','¥50.00']]) assert.ok(metrics.some(m=>m[0]===pair[0] && m[1]===pair[1]),pair.join(' '));
  assert.match(html,/部分覆盖/u);assert.ok(html.includes(b+' 标准版缺少基线'));assert.match(html,/round:e1/u);
  assert.ok(html.includes(new Date(from).toISOString()));
});
test('只有项目风险提醒也显示本户原因、整场警告和恢复条件，没有反馈与执行指令',()=>{
  const warning={...suggestion,action:'warning',reason:'零付费阈值已到，请人工核实',permission:{allowed:false,reason:'未授权暂停',
    warnings:['本项目的回传仍有缺口'],resumeWhen:'等待本户下一有效轮'},policyStatus:{warnings:['全场证据不齐，禁止新增放量']},canFeedback:false};
  const html=renderLiveWall(plan,{now,activity:{items:[warning]}});
  const block=html.split('aria-label="逐笔判断与追评">')[1].split('</ol>')[0];
  for(const s of ['项目风险提醒','零付费阈值已到，请人工核实','全场证据不齐，禁止新增放量','本项目的回传仍有缺口','等待本户下一有效轮']) assert.ok(block.includes(s),s);
  assert.doesNotMatch(block,/data-ui="plan-feedback"|原指令|浏览器已点击/u);
});
test('交接分别展示两版最后实测值及其时间，标准版单独开启、历史快照和独立预约均可区分',()=>{
  const past=now-86400000,projectAt=now-60000,unitAt=now-120000;
  const member={...preview.members[0],enabledProjectIds:[],enabledUnitIds:['00999'],projects:[{id:projectId,enabled:false,asOf:projectAt,source:'operation-readback'}],
    units:[{id:'00999',enabled:true,asOf:unitAt,source:'oceanengine-browser'}],reviews:[{sid:'older-plan',status:'armed',inScope:true},{sid:'separate',status:'pending',inScope:false}]};
  const html=handoffRecords({...preview,members:[member],latest:{id:'past-close',at:past,keepReview:false,members:[{...member,units:[{id:'00999',enabled:true,asOf:past,source:'oceanengine-api'}],outcome:'本场 AI 已撤权'}]}},{preview:true});
  assert.ok(html.includes('标准版单元'));assert.ok(html.includes('智擎项目'));assert.ok(html.includes('00999'));
  for (const at of [projectAt,unitAt,past]) assert.ok(html.includes(new Date(at).toISOString()),String(at));
  for (const term of ['独立监控','separate','older-plan','交接时快照','独立回读']) assert.ok(html.includes(term),term);
  const receipt={id:'close-open',at:past,members:[],keepReview:true};
  const releasing=handoffRecords({...preview,latest:{...receipt,status:'releasing'}});
  assert.match(releasing,/等待在途许可/u);assert.doesNotMatch(releasing,/已完成交接/u);
  const done=handoffRecords({...preview,latest:{...receipt,status:'handedOff',finishedAt:now-500}});
  assert.match(done,/已完成交接/u);assert.ok(done.includes(new Date(now-500).toISOString()));
  const history=handoffRecords({...preview,members:[{...member,enabledUnitIds:['00999'],units:[{id:'00999',enabled:true,asOf:unitAt,source:'availability-history',historical:true}],
    modelIssue:{roundId:'model-failed-2',at:now-33000,reason:'模型连接失效'}}]},{preview:true});
  assert.match(history,/曾开启，当前待核/u);assert.ok(history.includes('model-failed-2'));
  assert.ok(history.includes(new Date(now-33000).toISOString()));
});
test('同户独立预约不纳入撤回，旧托管轮次即使不是最新 sid 仍须显式选择去留',options,async t=>{
  const f=await fixture(t),{page}=f;
  for(const member of f.handoff.members) {member.reviewStatus=null;member.reviews=[];}
  f.handoff.members[0].reviews=[{sid:'separate',inScope:false,status:'armed'}];
  await f.goto('live-plans/'+plan.id);const dialog=page.getByRole('dialog'),open=page.getByRole('button',{name:'结束托管',exact:true});
  await open.click();await dialog.getByText(/separate/u).waitFor();assert.equal(await dialog.getByRole('radio').count(),0);
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  f.handoff.members[0].reviews.push({sid:'old-plan-managed',inScope:true,status:'pending'});
  await open.click();await dialog.getByRole('button',{name:'确认交接人工'}).click();
  assert.deepEqual(f.writes,[]);await dialog.getByLabel('撤回已有预约复盘').check();
  await dialog.getByRole('button',{name:'确认交接人工'}).click();await dialog.waitFor({state:'hidden'});
  assert.equal(f.writes[0].data.keepReview,false);assert.deepEqual(f.errors,[]);
});
test('已移出的历史户仅在服务明确标注时列入交接，拒收重复、漏户或来历不明的额外行',options,async t=>{
  const f=await fixture(t),{page}=f;
  const historical={accountId:'003999',bound:false,sid:'prior-sid',asOf:from,enabledUnitIds:['00642'],reviews:[{sid:'prior-sid',status:'pending',inScope:true}]};
  f.handoff.members.push(historical);
  await f.goto('live-plans/'+plan.id);const open=page.getByRole('button',{name:'结束托管',exact:true}),dialog=page.getByRole('dialog');
  await open.click();await dialog.getByText(/已移出/u).first().waitFor();assert.ok((await dialog.innerText()).includes('003999'));
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  for (const bad of [[preview.members[0],preview.members[1],{...historical,bound:true}],
    [preview.members[0],preview.members[0],historical],[preview.members[0],historical]]) {
    f.handoff.members=bad;
    await open.click();await page.locator('#notice').filter({hasText:/清单与本场投放户不一致/u}).waitFor();
    assert.equal(await dialog.isVisible(),false);
  }
  assert.deepEqual(f.writes,[]);
});
test('大屏可只读核对此刻逐户范围、整场策略版本与恢复条件',options,async t=>{
  const f=await fixture(t),{page}=f;
  f.mode.policyV1={allowFrom:'scheduledStart',spendAlertFen:100000};f.mode.policyConfirmedAt=from;
  f.mode.policyStatus={allowed:false,reason:'证据覆盖不完整',asOf:now,expiresAt:now+60000,resumeWhen:'等待 B 户的完整读数',policyGeneration:9};
  await f.goto('live-plans/'+plan.id);await page.getByRole('button',{name:'查看本场授权'}).click();
  const dialog=page.getByRole('dialog');await dialog.getByText(/等待 B 户的完整读数/u).waitFor();
  const text=await dialog.innerText();for(const s of [a,b,projectId,'仅建议','暂停','¥1,000.00']) assert.ok(text.includes(s),s);
  assert.equal(await dialog.locator('dt').filter({hasText:'策略版本'}).locator('+ dd').innerText(),'9');
  assert.deepEqual(f.writes,[]);
});
test('整场 partial 不覆盖逐户模式，旧记录缺少分户模式时显式待核；旧授权提示可在预定开播前生效',options,async t=>{
  const f=await fixture(t),{page}=f;
  Object.assign(f.p.aiMode,{mode:'observe',partial:true});Object.assign(f.mode,{mode:'observe',partial:true});
  f.mode.accounts[1].mode=null;
  await f.goto('live-plans/'+plan.id);const open=page.getByRole('button',{name:'查看本场授权'}),dialog=page.getByRole('dialog');
  await open.click();let first=dialog.locator('.item').filter({hasText:a}),second=dialog.locator('.item').filter({hasText:b});
  assert.match(await first.innerText(),/已授权智擎项目.*允许暂停/u);assert.match(await second.innerText(),/无运行中的本场 AI/u);
  assert.match(await dialog.innerText(),/预定开播前生效/u);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  delete f.mode.accounts[0].mode;delete f.mode.accounts[0].aiOff;await open.click();
  assert.match(await first.innerText(),/运行模式待核/u);assert.doesNotMatch(await first.innerText(),/AI 已关闭|已授权智擎项目/u);assert.deepEqual(f.writes,[]);
});
test('已确认未点击且允许反馈的跳过项能登记意见；判断查询故障仍可独立预览交接',options,async t=>{
  const f=await fixture(t),{page}=f;
  f.items[1].operation={id:'skipped',status:'skipped',clicked:false};
  await f.goto('live-plans/'+plan.id);
  const logs=page.locator('.lw-logs'),dialog=page.getByRole('dialog');
  await logs.getByRole('button',{name:'记录人工意见'}).click();
  await dialog.getByLabel('处理意见').selectOption('adopted');await dialog.getByLabel('原因').fill('人工已读，未改平台开关');
  await dialog.getByRole('button',{name:'保存意见'}).click();await dialog.waitFor({state:'hidden'});
  f.flags.activityFailure=true;await page.getByRole('button',{name:'刷新数据'}).click();
  await logs.getByText(/模拟判断服务未就绪/u).waitFor();
  await page.getByRole('button',{name:'结束托管'}).click();await dialog.getByRole('button',{name:'确认交接人工'}).waitFor();
  assert.equal(f.writes.length,1);
});
test('历史复盘可按冻结证据编号查回该版追评，查看不提交反馈或重发原指令',options,async t=>{
  const f=await fixture(t),{page}=f;
  const s={id:'local',accountId:a,anchor:'已交接',status:'stopped',planId:plan.id,planAiMember:true,mode:'observe',projectIds:[],createdAt:from};
  const ref='action-review:auto%3Afixture:900:r2';f.items[0].review.evidenceId=ref;
  Object.assign(f.state,{session:s,sessions:[s],aiReview:{status:'done',actionReviews:[{...f.items[0].review,accountId:a,projectId,operationKey:'archived:op',action:'pause'}],
    result:{summary:'测试摘要',findings:[{text:'观察到新增消耗变化',evidenceIds:[ref]}],gaps:[],nextPlan:[]}}});
  await f.goto('activity');
  await page.getByText('复盘引用的动作追评',{exact:true}).waitFor();
  await page.locator('details summary').filter({hasText:projectId}).click();await page.getByText(/归档引用.*action-review/u).first().waitFor();
  await page.getByRole('button',{name:/查看追评/u}).click();
  const dialog=page.getByRole('dialog');await dialog.getByText(/同长窗口/u).waitFor();
  assert.ok((await dialog.innerText()).includes(ref));assert.ok(f.queries.some(q=>new URLSearchParams(q).get('evidenceId')===ref));
  assert.deepEqual(f.writes,[]);assert.deepEqual(f.errors,[]);
});
test('权限版本冲突保留未提交表单供核对，不再次提交过期授权',options,async t=>{
  const f=await fixture(t),{page}=f;
  await f.goto('live-plans/'+plan.id);await page.getByRole('button',{name:'托管',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('本场经营目标',{exact:true}).fill('未提交的不同目标');
  await dialog.getByRole('checkbox',{name:/^同意后台/u}).check();
  f.flags.staleMode=true;const save=dialog.getByRole('button',{name:'保存授权设置'});
  await save.click();await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.getByLabel('本场经营目标',{exact:true}).inputValue(),'未提交的不同目标');assert.ok(await save.isDisabled());assert.equal(f.writes.length,1);
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
});
test('三个视图读取同一证据，列表无逐户请求，大屏可沿判断核对权限、回读与追评并记录意见',options,async t=>{
  const f=await fixture(t),{page}=f;
  await f.goto('overview');await page.getByRole('heading',{name:plan.anchor}).waitFor();
  for (const text of ['¥5,000.00','¥2,000.00','¥50.00','部分覆盖']) assert.ok((await page.locator('#page').innerText()).includes(text),text);
  await page.getByRole('link',{name:'直播投流台',exact:true}).click();
  const total=page.locator('.live-total');await total.waitFor();
  for (const text of ['¥5,000.00','¥2,000.00','¥50.00']) assert.ok((await total.innerText()).includes(text),text);
  assert.equal(f.reads.some(path=>path.endsWith('/activity')||path.endsWith('/handoff')),false);
  await total.getByRole('link',{name:plan.anchor+'的大屏详情'}).click();
  const logs=page.locator('.lw-logs');
  await logs.getByText(/本户无暂停授权，请人工核查/u).first().waitFor();
  const facts=await logs.innerText();for (const s of ['已授权暂停','已点击','op:001','十五分钟后复查','可比较','review:1:2','¥200.00','¥0.00']) assert.ok(facts.includes(s),s);
  await logs.getByRole('button',{name:'记录人工意见'}).click();
  const dialog=page.getByRole('dialog');await dialog.getByLabel('处理意见').selectOption('rejected');
  await dialog.getByLabel('原因').fill('等 B 户取得有效样本');await dialog.getByRole('button',{name:'保存意见'}).click();
  await dialog.waitFor({state:'hidden'});await logs.getByText(/等 B 户取得有效样本/u).waitFor();
  assert.deepEqual(f.writes.map(w=>w.data),[{decisionId:'decision:2',outcome:'rejected',reason:'等 B 户取得有效样本'}]);
  f.flags.deny=true;await page.getByRole('button',{name:'刷新数据'}).click();
  await logs.waitFor({state:'detached'});assert.ok(!(await page.locator('#page').innerText()).includes('round:e1'));
  assert.deepEqual(f.errors,[]);
});
test('1440 与 390 像素下模式文字不折行，盘点列可读，展开缺口可看完整户号，金额和大屏入口均可到达',options,async t=>{
  const f=await fixture(t),{page}=f;
  await f.goto('live-plans');
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:900});
    const row=page.locator('.live-total'),wrap=page.locator('.live-list');await row.getByText('¥5,000.00').waitFor();
    await wrap.evaluate(el=>el.scrollLeft=0);
    const lineCount=el=>{const r=document.createRange();r.selectNodeContents(el);return new Set(Array.from(r.getClientRects(),s=>Math.round(s.top))).size;};
    for (const name of ['关闭','监控','托管']) assert.equal(await row.getByRole('button',{name,exact:true}).evaluate(lineCount),1,name+' '+width);
    assert.ok(await row.locator('.live-inventory').evaluate(el=>el.clientWidth>=102));
    const details=row.locator('details.live-coverage');await details.locator('summary').click();
    const id=details.getByText(b,{exact:true});await id.waitFor();assert.equal(await id.evaluate(lineCount),1);
    await details.locator('summary').click();
    const link=row.getByRole('link',{name:plan.anchor+'的大屏详情'});await link.scrollIntoViewIfNeeded();
    assert.ok(await link.evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
});
test('托管表单按分提交可选约束，刷新不覆盖草稿，关闭独立于阈值和模型',options,async t=>{
  const f=await fixture(t),{page}=f;
  await f.goto('live-plans/'+plan.id);
  const modes=page.getByRole('group',{name:'本场 AI 模式'});
  await modes.getByRole('button',{name:'托管'}).click();
  const dialog=page.getByRole('dialog');await dialog.getByLabel('启用本场额外约束').check();
  await dialog.getByLabel('本场消耗警戒线（元）').fill('123.45');
  await dialog.getByLabel('允许执行的起点').selectOption('confirmation');
  const windowSize=dialog.getByLabel('观察窗口（秒）');
  await windowSize.fill('61');assert.equal(await windowSize.evaluate(el=>el.checkValidity()),false);
  await windowSize.fill('900');await dialog.getByLabel('回传延迟（秒）').fill('0');
  await dialog.getByLabel('人工锁定 '+a+' / '+projectId).check();
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  assert.equal(await dialog.getByLabel('本场消耗警戒线（元）').inputValue(),'123.45');
  assert.match(await dialog.innerText(),/暂停仍需 AI 判断/u);
  await dialog.getByRole('checkbox',{name:/^同意后台/u}).check();await dialog.getByRole('button',{name:'保存授权设置'}).click();
  await dialog.waitFor({state:'hidden'});
  const [{owner,csrf,data}]=f.writes;
  assert.equal(owner,'orgbravo');assert.equal(csrf,'local-orgbravo');assert.equal(data.expectedRevision,'rev-9');
  assert.deepEqual(data.policyV1,{allowFrom:'confirmation',spendAlertFen:12345,review:{windowSec:900,lagSec:0},lockedProjects:[{accountId:a,projectId}]});
  assert.deepEqual(data.grants,[{accountId:a,projectIds:[projectId],allowEnable:false,allowPause:true},{accountId:b,projectIds:[],allowEnable:false,allowPause:false}]);
  await modes.getByRole('button',{name:'托管'}).click();assert.equal(await dialog.getByLabel('本场消耗警戒线（元）').inputValue(),'123.45');
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  await modes.getByRole('button',{name:'关闭',exact:true}).click();
  await modes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
  assert.deepEqual(f.writes.at(-1).data,{mode:'observe',expectedRevision:'rev-9x'});assert.deepEqual(f.errors,[]);
});
test('下播预览只读，必须选择预约去留；重试沿用交接键，已读仍保留未决原键',options,async t=>{
  const f=await fixture(t),{page}=f;
  await f.goto('live-plans/'+plan.id);
  await page.getByRole('button',{name:'结束托管'}).click();
  const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'确认交接人工'}).waitFor();
  const text=await dialog.innerText();for (const s of [a,b,projectId,'9003','缺少 B 户盘点','op:pending','休眠','关停指定项目']) assert.ok(text.includes(s),s);
  await dialog.getByRole('button',{name:'确认交接人工'}).click();assert.deepEqual(f.writes,[]);
  await dialog.getByLabel('保留已有预约复盘').check();f.flags.failHandoff=true;
  await dialog.getByRole('button',{name:'确认交接人工'}).click();await dialog.getByRole('alert').waitFor();
  await dialog.getByRole('button',{name:'确认交接人工'}).click();
  await dialog.waitFor({state:'hidden'});const [first,next]=f.writes;
  assert.deepEqual(first,next);assert.equal(first.path,'live-plans/'+plan.id+'/handoff');
  assert.deepEqual(Object.keys(first.data).sort(),['expectedRevision','keepReview','requestKey']);
  assert.equal(first.data.expectedRevision,'rev-9');assert.equal(first.data.keepReview,true);
  assert.match(first.data.requestKey,/^[a-f\d-]{36}$/u);
  await page.getByRole('button',{name:'标为已读'}).click();
  await page.locator('.lw-center').getByText(/已读/u).first().waitFor();
  const center=await page.locator('.lw-center').innerText();for(const s of ['op:pending','原指令回读待核','交接']) assert.ok(center.includes(s),s);
  assert.ok(!center.includes('广告已关停'));assert.deepEqual(f.errors,[]);
});
