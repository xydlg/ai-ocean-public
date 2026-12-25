import assert from 'node:assert/strict';
import test from 'node:test';
import {browserSkip, dashboardBrowserFixture} from './helpers/dashboard-browser-fixture.mjs';

const options={skip:browserSkip,timeout:30_000};

async function startBrowser(t,controlled=false) {
  const accountId='90071992547409931',sharedId='90071992547409932',parentId='90071992547409933';
  const materialId='90071992547409934';
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now());
  const project={id:sharedId,name:'智擎验收项目',switchOn:true,budget:'900 元',bid:'19 元',
    spend:299,impr:171,clicks:17,pay:1,materialCount:1,materials:[{
      id:materialId,name:'智擎验收素材',switchOn:true,spend:200,impr:90,clicks:10,pay:1,
    }]};
  const unit={id:sharedId,name:'标准验收单元',enabled:false,projectId:parentId,projectBudget:'800 元',projectBid:'18 元',
    unitBudget:'700 元',unitBid:'17 元',spend:166,shows:101,clicks:0,paid:0,material:{kind:'table',totalCount:1,
      rows:[{id:materialId,name:'标准验收素材',enabled:false,spend:101,paid:0,shows:null,clicks:0}]}};
  const live={...unit,id:'701',name:'直播间画面单元',spend:3,shows:0,clicks:0,paid:0,material:{kind:'live',totalCount:null,rows:[]}};
  const empty={...live,id:'702',name:'空素材单元',material:{kind:'empty',totalCount:0,rows:[]}};
  const snapshots={
    zhiqing:{accountId,day,projects:[project]},
    legacy:{accountId,date:day,edition:'旧版',totalCount:3,units:[unit,live,empty],summary:{spend:172,shows:101,clicks:0,paid:0}},
  };
  let failedEdition;
  const capture=t.mock.fn(async args=>{
    assert.equal(args.accountId,accountId);
    assert.ok(Object.hasOwn(snapshots,args.browserEdition));
    if (args.browserEdition===failedEdition) throw new Error(failedEdition==='legacy'?'标准版单元表暂不可用':'智擎项目表暂不可用');
    return snapshots[args.browserEdition];
  });
  const forbidden=t.mock.fn(()=>{throw new Error('误调用平台执行器、外部模型或 API 报表');});
  const fixture=await dashboardBrowserFixture(t,'ocean-browser-editions-ui-');
  const app=await fixture.start({worker:true,
    ai:{status:async()=>({connected:false}),analyze:forbidden,close(){}},
    ledger:{configure:async()=>{},record:async(_s,packet)=>({accounts:[{status:packet.errors.length?'error':'ok'}],totals:{spendYuan:37,orders:2}}),knowledge:()=>null},
    platform:{capture,setEnabled:forbidden,verifyStopped:forbidden},
    reportClients:{orgalpha:{listReportAccounts:async()=>({advertisers:[{advertiserId:accountId}]}),
      readReportRange:forbidden,readReportDetails:forbidden}}});
  const url=app.url+'/company/orgalpha';
  const {csrf}=await (await fetch(url+'/api/state')).json();
  async function post(path,body) {
    const res=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
    const response=await res.json();
    assert.equal(res.status,200,JSON.stringify(response));
    return response;
  }
  const {sessionId}=await post('/api/start',{sampleSource:'browser',anchor:'双版验收',goal:'核对分版明细',accountId,timeZone:'Asia/Shanghai',
    mode:'observe',intervalSec:600,projectIds:controlled?[sharedId]:[],allowEnable:false,allowPause:false});

  const page=await fixture.openPage();
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.setDefaultTimeout(8_000);
  await page.goto(url+'/?source=browser#projects');
  const group=name=>page.locator('section').filter({has:page.getByRole('heading',{name,exact:true})});
  const smart=group('智擎版 · 项目与素材'),standard=group('标准版 · 单元与素材');
  const card=(group,name)=>group.locator('article').filter({has:page.getByRole('heading',{name,exact:true})});
  const projectCard=card(smart,project.name),unitCard=card(standard,unit.name);
  await projectCard.waitFor();
  await unitCard.waitFor();
  t.after(()=>{
    assert.equal(forbidden.mock.callCount(),0);
    assert.deepEqual(pageErrors,[]);
  });
  return {page,group,card,smart,standard,projectCard,unitCard,project,unit,live,empty,sharedId,parentId,materialId,capture,
    async sampleWithFailure(edition) {failedEdition=edition;await post('/api/sample',{sessionId});}};
}
test('浏览器只读开场后分别展示同 ID 项目和单元、两层预算及其素材，零值与缺数可辨',options,async t=>{
  const {page,card,smart,standard,projectCard,unitCard,project,unit,live,empty,sharedId,parentId,materialId,capture}=await startBrowser(t);
  assert.match(await projectCard.innerText(),new RegExp('项目\\s+'+sharedId));
  assert.match(await unitCard.innerText(),new RegExp('单元\\s+'+sharedId+'\\s*· 所属项目 '+parentId));
  assert.deepEqual(await unitCard.locator('dl dt').allTextContents(),['今日消耗','付费 / 展示 / 点击','单元预算 / 出价','项目预算 / 出价']);
  assert.deepEqual(await unitCard.locator('dl dd').allTextContents(),['¥166.00','0 / 101 / 0','700 元 / 17 元','800 元 / 18 元']);
  assert.equal(await smart.getByText(unit.name,{exact:true}).count(),0);
  assert.equal(await standard.getByText(project.name,{exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:/暂停项目|开启项目/}).count(),0);

  const smartMaterial=projectCard.getByRole('row').filter({hasText:'智擎验收素材'});
  const standardMaterial=unitCard.getByRole('row').filter({hasText:'标准验收素材'});
  // Native details dispatches toggle asynchronously. Wait for that event before
  // asking the application to rebuild the cards by changing the display filter.
  await Promise.all([
    projectCard.locator('details').evaluate(el=>new Promise(resolve=>el.addEventListener('toggle',()=>resolve(),{once:true}))),
    projectCard.getByText(/素材明细/u).click(),
  ]);
  await smartMaterial.waitFor();
  assert.equal(await standardMaterial.isVisible(),false);
  const version=page.getByLabel('显示版本');
  await version.selectOption('marketing');
  await version.selectOption('both');
  assert.equal(await smartMaterial.isVisible(),true);
  assert.equal(await standardMaterial.isVisible(),false,'页面重绘后展开状态仍按版本和 ID 隔离');
  await unitCard.getByText(/素材明细/u).click();
  await standardMaterial.waitFor();
  assert.deepEqual((await standardMaterial.getByRole('cell').allTextContents()).slice(2),['¥101.00','0','—','0']);
  assert.match(await standardMaterial.innerText(),new RegExp(materialId));
  assert.match(await smartMaterial.innerText(),new RegExp(materialId));
  await projectCard.getByText(/素材明细/u).click();
  assert.equal(await standardMaterial.isVisible(),true);

  assert.match(await card(standard,live.name).locator('summary').innerText(),/未记录/u);
  assert.match(await card(standard,empty.name).locator('summary').innerText(),/0/u);
  assert.deepEqual(capture.mock.calls.map(call=>call.arguments[0].browserEdition),['zhiqing','legacy']);
});

test('受控场次从双版采样，仅智擎授权项目可操作，标准版读取失败时保留智擎增量及项目',options,async t=>{
  const {page,group,smart,standard,projectCard,unitCard,sharedId,sampleWithFailure}=await startBrowser(t,true);
  const pause=projectCard.getByRole('button',{name:'暂停项目'});
  await pause.waitFor();
  assert.equal(await pause.getAttribute('data-project'),sharedId);
  assert.equal(await unitCard.getByRole('button').count(),0);
  const deltas=group('智擎版 · 本场增量');
  assert.deepEqual(await deltas.locator('dd strong').allTextContents(),['¥37.00','2','¥18.50']);
  await pause.click();
  const confirmation=page.getByRole('dialog');
  await confirmation.getByText(new RegExp('智擎验收项目.*'+sharedId)).waitFor();
  assert.equal(await confirmation.getByText(/标准验收单元/u).count(),0);
  await confirmation.getByRole('button',{name:'取消'}).click();

  await page.getByLabel('显示版本').selectOption('marketing');
  assert.equal(await deltas.count(),0);
  assert.equal(await page.getByRole('button',{name:/暂停项目|开启项目/}).count(),0);
  await page.getByLabel('显示版本').selectOption('both');
  await sampleWithFailure('legacy');
  await standard.getByText(/标准版单元表暂不可用/u).waitFor();
  assert.equal(await standard.getByRole('heading',{name:'标准验收单元'}).count(),0);
  assert.equal(await smart.getByRole('button',{name:'暂停项目'}).isVisible(),true);
  assert.deepEqual(await deltas.locator('dd strong').allTextContents(),['¥37.00','2','¥18.50']);
  const picker=page.getByLabel('采样轮次');
  await picker.selectOption({index:2});
  await unitCard.waitFor();
  assert.equal(await smart.getByRole('button',{name:/暂停项目|开启项目/}).count(),0,'查看历史轮次时保持只读');
  await picker.selectOption('');
  await sampleWithFailure('zhiqing');
  await smart.getByText(/智擎项目表暂不可用/u).waitFor();
  await unitCard.waitFor();
  assert.equal(await page.getByRole('button',{name:/暂停项目|开启项目/}).count(),0,'智擎读取失败时，同 ID 的标准版单元无法提供操作入口');
  assert.equal(await deltas.count(),0);
  await page.getByRole('link',{name:'判断与操作'}).click();
  const history=group('采样与分析状态');
  await history.getByText('部分读取',{exact:true}).first().waitFor();
  assert.match(await history.locator('tbody tr').first().innerText(),/部分读取/u);
});
