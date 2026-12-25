import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {serve} from '../src/dashboard/server.mjs';
import {normalizeTargetInventory} from '../src/dashboard/target-inventory.mjs';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}

const now=Date.parse('2026-12-04T05:00:00Z'),day='2026-12-04';
const samples={
  '10101':{company:'orgbravo',units:1,projects:2,tasks:3},
  '10102':{company:'orgbravo',units:2,projects:0,tasks:0},
  '20201':{company:'orgalpha',units:3,projects:1,tasks:1},
};

// Each gate controls the actual adapter promise. HTTP reads of the other
// source must see its committed result before this gate is released.
function gate() {
  const release=Promise.withResolvers(),signals=[];
  async function wait(signal) {
    signal.throwIfAborted();
    signals.push(signal);
    const stopped=Promise.withResolvers();
    const abort=()=>stopped.reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    try {await Promise.race([release.promise,stopped.promise]);}
    finally {signal.removeEventListener('abort',abort);}
  }
  return {signals,wait,release:release.resolve};
}

async function until(read,ready,message) {
  const deadline=performance.now()+8_000;
  do {
    const result=await read();
    if (ready(result)) return result;
    await delay(20);
  } while (performance.now()<deadline);
  assert.fail(message);
}

function planInput(company,accountIds,id=randomUUID()) {
  return {id,company,anchor:'离线验收',douyinId:'fixture',accountIds,
    startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+600_000).toISOString()};
}

function browserReceipt(accountId,startedAt,readAt) {
  const sample=samples[accountId];
  const page=total=>({total,pageSize:20,pagesRead:1,complete:true,issue:null});
  const projects=Array.from({length:sample.projects},(_,index)=>{
    const targetTasks=index===0?Array.from({length:sample.tasks},(_,i)=>({id:String(501+i),page:1})):[];
    return {id:String(100+index),page:1,targetTasks,targetTaskEvidence:page(targetTasks.length)};
  });
  return normalizeTargetInventory({accountId,statDate:day,startedAt,readAt,projects,projectEvidence:page(projects.length)},
    {accountId,statDate:day,startedAt},readAt);
}

async function fixture(t,{apiGates={},browserGates={},adState={},availability={},reportTotals,scopeChecks}={}) {
  let clock=now;
  t.mock.method(Date,'now',()=>clock);
  const directory=mkdtempSync(join(tmpdir(),'dual-capture-http-'));
  const forbidden=[],apiCalls=[],browserCalls=[],clients={};
  const owners=new Map(Object.entries(samples).map(([id,sample])=>[id,sample.company]));
  const disallow=method=>()=>{forbidden.push(method);throw new Error('双源只读排期调用了 '+method);};
  for (const company of ['orgbravo','orgalpha']) {
    const authorized=id=>owners.get(id)===company;
    clients[company]={
      listReportAccounts:async()=>({advertisers:[...owners.keys()].filter(authorized).map(advertiserId=>({advertiserId}))}),
      accountAccess:async id=>authorized(id)?'authorized':'revoked',
      ...scopeChecks,
      async readReportRange(accountId,from,to,{edition,signal}) {
        assert.ok(authorized(accountId));
        assert.deepEqual([from,to],[day,day]);
        apiCalls.push([company,accountId,edition,'daily']);
        await apiGates[accountId]?.wait(signal);
        const totals=reportTotals??{spendFen:1200,impressions:60,clicks:7,conversions:0};
        return {days:[{date:from,...totals}],totals,dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
      },
      async readReportDetails({advertiserId,edition,level,page}) {
        if (!authorized(advertiserId)) throw Object.assign(new Error('模拟户已移出原公司'),{status:403});
        apiCalls.push([company,advertiserId,edition,level]);
        const smart=edition==='standard',ad=level==='ad';
        const idField=ad?(smart?'cdp_project_id':'cdp_promotion_id'):'material_id';
        const dataTopic=ad?(smart?'STD_BASIC_DATA':'BASIC_DATA'):(smart?'STD_MATERIAL_DATA':'MATERIAL_DATA');
        const total=ad?(smart?samples[advertiserId].projects:samples[advertiserId].units):1;
        const rows=Array.from({length:total},(_,n)=>{
          const id=String(100+n);
          return {id,spendFen:(ad?adState[edition]?.[id]?.spendFen:null) ?? 10};
        });
        return {rows,total,page,pageSize:20,idField,sortField:idField,dataTopic};
      },
      async readAdSwitches({advertiserId,edition,ids},{signal}) {
        signal.throwIfAborted();
        if (!authorized(advertiserId)) throw Object.assign(new Error('模拟户已移出原公司'),{status:403});
        return {source:'oceanengine-api',advertiserId,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
          rows:ids.map(id=>({id,enabled:adState[edition]?.[id]?.enabled ?? false}))};
      },
    };
  }
  const platform={
    async readAdAvailability({accountId}) {
      const status=availability[accountId]??'unknown';
      return {source:'oceanengine-browser',accountId,readAt:clock,statDate:day,status,complete:status==='disabled'};
    },
    async captureInventory({accountId,timeZone,signal}) {
      const startedAt=clock;
      browserCalls.push(accountId);
      assert.equal(timeZone,'Asia/Shanghai');
      assert.ok(Object.hasOwn(samples,accountId));
      await browserGates[accountId]?.wait(signal);
      return browserReceipt(accountId,startedAt,clock);
    },
    capture:disallow('capture'),setEnabled:disallow('setEnabled'),verifyStopped:disallow('verifyStopped'),
  };
  const options={directory,port:0,worker:true,includeHistory:false,reportClients:clients,platform,
    ai:{status:async()=>({connected:true,sharing:true}),cachedModels:async()=>['offline-model'],
      modelEfforts:()=>({'offline-model':['low']}),analyze:disallow('analyze'),close(){}},
    ledger:{configure:disallow('configure'),record:disallow('record')}};
  let app;
  t.after(async()=>{
    for (const held of [...Object.values(apiGates),...Object.values(browserGates)]) held.release();
    try {await app?.close();}
    finally {rmSync(directory,{recursive:true,force:true});}
    assert.deepEqual(forbidden,[]);
  });
  app=await serve(options);
  const csrf=new Map();
  async function request(company,path,data,expected=200) {
    const url=new URL('/company/'+company+'/api/'+path,app.url);
    assert.equal(url.hostname,'127.0.0.1');
    const headers={Connection:'close'};
    if (data!==undefined) {
      if (!csrf.has(company)) csrf.set(company,(await request(company,'settings')).csrf);
      Object.assign(headers,{'Content-Type':'application/json','X-CSRF-Token':csrf.get(company)});
    }
    const res=await fetch(url,{method:data===undefined?'GET':'POST',headers,redirect:'error',
      body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
    const result=await res.json();
    assert.equal(res.status,expected,JSON.stringify(result).slice(0,550));
    return result;
  }
  const detail=async plan=>(await request(plan.company,'live-plans/'+plan.id)).plan;
  const list=async company=>(await request(company,'live-plans')).plans;
  async function restartWithoutWorkers() {
    await app.close();
    csrf.clear();
    app=await serve({...options,worker:false});
  }
  function reassign(accountId,company,milliseconds=31_000) {
    owners.set(accountId,company);
    clock+=milliseconds;
  }
  return {request,detail,list,apiCalls,browserCalls,get url(){return app.url;},close:()=>app.close(),restartWithoutWorkers,reassign,
    advance(milliseconds){clock+=milliseconds;}};
}

test('公司允许本户读取但禁止新分享和执行时，关闭模式仍可双源采集，开启托管被拒',async t=>{
  const reads=[],writes=[];
  const f=await fixture(t,{scopeChecks:{
    async checkReadAccounts(ids){reads.push(...ids);return ids.every(id=>id==='10101');},
    async checkSharedAccounts(ids){writes.push(...ids);return false;},
  }});
  const p={...planInput('orgbravo',['10101']),capturePolicy:'scheduled'};
  await f.request(p.company,'plans',p);
  const view=await until(()=>f.detail(p),plan=>plan.scheduledCapture.accounts[0].status==='ok' &&
    plan.scheduledCapture.accounts[0].browserInventory?.readAt===now,'已授权的报表与浏览器应正常采集');
  assert.ok(reads.length>0 && reads.every(id=>id==='10101'));
  assert.deepEqual(writes,[]);
  await f.request(p.company,'live-plans/'+p.id+'/mode',{mode:'auto',backgroundConsent:true,goal:'归因成本',
    expectedRevision:view.aiMode.revision,grants:[{accountId:'10101',projectIds:['100'],allowEnable:false,allowPause:true}]},403);
  assert.deepEqual(writes,['10101']);
  assert.equal((await f.detail(p)).aiMode.mode,'observe');
});

test('浏览器盘点未结束时两户两版 API 已入库，浏览器完成后列表与大屏合并同一份单元数',async t=>{
  const browser=gate(),f=await fixture(t,{browserGates:{'10101':browser}});
  const p=planInput('orgbravo',['10101','10102']);
  await f.request(p.company,'plans',p);
  await f.request(p.company,'live-plans/'+p.id+'/units',{
    accountId:'10101',edition:'zhiqing',projectCount:2,premiumMaterialCount:4,
  });
  const first=await until(()=>f.detail(p),view=>browser.signals.length>0 &&
    view.scheduledCapture.accounts.find(job=>job.accountId==='10102')?.browserInventory?.readAt===now &&
    view.scheduledCapture.accounts.every(job=>job.status==='ok'),'浏览器挂起时，两户的 API 结果应独立提交');
  assert.deepEqual(first.scheduledCapture.accounts.map(job=>job.editionReports.marketing.totals.spendFen),[1200,1200]);
  assert.equal(first.aggregationRows.standard.unitCount,null);
  f.advance(9_999);
  await f.request(p.company,'plans',p);
  assert.equal(f.browserCalls.filter(id=>id==='10102').length,1);
  f.advance(1);
  const next=await until(()=>f.detail(p),plan=>plan.scheduledCapture.accounts.find(job=>job.accountId==='10102')
    ?.browserInventory?.readAt===now+10_000,'慢户仍在盘点时，另一户完成后满 10 秒应自动再次提交');
  assert.equal(next.scheduledCapture.accounts.find(job=>job.accountId==='10101').browserInventory.readAt,null);
  browser.release();
  const view=await until(()=>f.detail(p),plan=>plan.aggregationRows.standard.unitCount===5,'完整盘点应得到 2 个项目和 3 个定向任务');
  const rows=view.aggregationRows;
  assert.equal(rows.marketing.unitCount,3);
  assert.equal(rows.total.unitCount,8);
  assert.equal(rows.total.accountCount,2);
  assert.deepEqual([rows.standard.unitBreakdown.projectCount,rows.standard.unitBreakdown.targetTaskCount,
    rows.standard.unitBreakdown.premiumMaterialCount],[2,3,4]);
  assert.deepEqual(view.accounts.map(a=>[a.accountId,a.aggregationRows.standard.unitCount]),[['10101',5],['10102',0]]);
  for (const job of view.scheduledCapture.accounts) {
    const inventory=job.browserInventory;
    assert.deepEqual([inventory.accountId,inventory.statDate,inventory.readAt,inventory.complete],[job.accountId,day,now+10_000,true]);
  }
  const [listed]=await f.list(p.company);
  assert.deepEqual(listed.aggregationRows,view.aggregationRows);
  assert.deepEqual(listed.scheduledCapture,view.scheduledCapture);
  assert.deepEqual((await f.detail(p)).aggregationRows,listed.aggregationRows);
  assert.equal(f.apiCalls.length,12);
  assert.deepEqual(f.browserCalls.toSorted(),['10101','10102','10102']);
  await f.restartWithoutWorkers();
  assert.deepEqual((await f.detail(p)).aggregationRows,rows);
});

test('API 挂起时浏览器盘点先提交，两公司相同场次编号仍按户隔离',async t=>{
  const api=gate(),f=await fixture(t,{apiGates:{'10101':api}});
  const p=planInput('orgbravo',['10101']),peer=planInput('orgalpha',['20201'],p.id);
  await f.request(p.company,'plans',planInput(p.company,peer.accountIds),403);
  await Promise.all([f.request(p.company,'plans',p),f.request(peer.company,'plans',peer)]);
  const measured=await until(()=>f.detail(p),plan=>api.signals.length>0 && plan.aggregationRows.standard.unitCount===5,
    '同户 API 挂起时浏览器仍应完成盘点');
  assert.equal(measured.scheduledCapture.accounts[0].readAt,null);
  const other=await until(()=>f.detail(peer),plan=>plan.aggregationRows.standard.unitCount===2 &&
    plan.scheduledCapture.accounts[0].status==='ok','另一公司的排期应独立完成两种采样');
  for (const view of [measured,other]) {
    const [listed]=await f.list(view.company);
    assert.deepEqual(listed.accountIds,view.accountIds);
    assert.deepEqual(listed.aggregationRows,view.aggregationRows);
    assert.deepEqual(listed.scheduledCapture,view.scheduledCapture);
  }
  api.release();
  const both=await until(()=>f.detail(p),plan=>plan.scheduledCapture.accounts[0].status==='ok','恢复的 API 应补齐原户报表');
  assert.equal(both.aggregationRows.total.unitCount,6);
  assert.equal(other.aggregationRows.total.unitCount,5);
  assert.ok(f.apiCalls.every(([company,accountId])=>samples[accountId].company===company));
  assert.deepEqual(f.browserCalls.toSorted(),['10101','20201']);
});

test('新增重叠排期立即撤销本户两源写回，其他户照常采集，解除冲突后继续',async t=>{
  const api=gate(),browser=gate(),f=await fixture(t,{apiGates:{'10101':api},browserGates:{'10101':browser}});
  const p={...planInput('orgbravo',['10101','10102']),capturePolicy:'scheduled'};
  await f.request(p.company,'plans',p);
  await until(()=>f.detail(p),view=>api.signals.length>0 && browser.signals.length>0 &&
    view.scheduledCapture.accounts[1].browserInventory.readAt===now,'等待本户两源在途及另一户完成');
  const other={...planInput(p.company,['10101']),capturePolicy:p.capturePolicy};
  await f.request(p.company,'plans',other);
  await until(()=>f.detail(p),view=>view.scheduledCapture.accounts[0].collectionConflict &&
    api.signals.every(signal=>signal.aborted) && browser.signals.every(signal=>signal.aborted),'冲突后取消本户两条在途读取');
  for (const view of await Promise.all([f.detail(p),f.detail(other)])) {
    const row=view.scheduledCapture.accounts[0];
    assert.equal(row.collectionConflict,true);
    assert.equal(row.readAt,null);
    assert.equal(row.nextAt,null);
    assert.equal(row.adAvailability.status,'unknown');
    assert.equal(row.browserInventory.readAt,null);
    assert.equal(row.browserInventory.nextAt,null);
  }
  assert.equal((await f.detail(p)).scheduledCapture.accounts[1].readAt,now);
  await f.request(p.company,'plans/'+other.id+'/delete',{company:p.company,revision:1});
  api.release();browser.release();
  f.advance(60_001);
  await f.request(p.company,'plans',p);
  await until(()=>f.detail(p),view=>view.scheduledCapture.accounts.every(row=>row.readAt===now+60_001 &&
    row.browserInventory.readAt===now+60_001),'解除冲突后两源取得新的本户回执');
});

test('新建排期在目录缓存未到期时也拒绝已转移户的迟回报表和盘点',async t=>{
  const api=gate(),browser=gate(),f=await fixture(t,{apiGates:{'10101':api},browserGates:{'10101':browser}});
  const p={...planInput('orgbravo',['10101','10102']),capturePolicy:'scheduled'};
  await f.request(p.company,'plans',p);
  await until(()=>f.detail(p),view=>api.signals.length>0 && browser.signals.length>0 &&
    view.scheduledCapture.accounts[1].readAt===now,'等待两源在途和未变账户完成');
  f.reassign('10101','orgalpha',1000);
  api.release();browser.release();
  const withdrawn=await until(()=>f.detail(p),view=>view.scheduledCapture.accounts[0].authorizationStatus==='revoked',
    '过期的账户目录不能授权迟回数据');
  const [former,other]=withdrawn.scheduledCapture.accounts;
  assert.equal(former.readAt,null);
  assert.equal(former.browserInventory.readAt,null);
  assert.equal(other.readAt,now);
  assert.equal(other.browserInventory.readAt,now);
});

test('临时库重开后，桌面 Chrome 从实际列表和详情接口显示 5 个智擎单元及 4 个溢价素材',{
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:30_000,
},async t=>{
  const f=await fixture(t),p=planInput('orgbravo',['10101']);
  await f.request(p.company,'plans',p);
  await f.request(p.company,'live-plans/'+p.id+'/units',{
    accountId:'10101',edition:'zhiqing',projectCount:2,premiumMaterialCount:4,
  });
  await until(()=>f.detail(p),plan=>plan.aggregationRows.standard.unitCount===5 &&
    plan.aggregationRows.marketing.unitCount===1,'等待模拟适配器的两个来源都已写入临时库');
  await f.restartWithoutWorkers();

  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  try {
    const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
    const page=await context.newPage(),unexpected=[],errors=[];
    page.setDefaultTimeout(5_000);
    page.on('pageerror',error=>errors.push(error.message));
    await context.route('**/*',route=>{
      const url=new URL(route.request().url());
      if (url.origin===f.url) return route.continue();
      unexpected.push(url.origin);
      return route.abort();
    });
    await page.clock.setFixedTime(new Date(now));
    const path='/company/'+p.company+'/api/live-plans';
    const [list]=await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname===path),
      page.goto(f.url+'/company/'+p.company+'/?source=browser#live-plans')]);
    assert.equal(list.status(),200);
    const [listed]=(await list.json()).plans;
    const table=page.getByRole('table',{name:'直播投流台分版指标'});
    const smart=table.getByRole('row').filter({has:page.getByRole('rowheader',{name:/^智擎版/u})}).locator('.live-inventory');
    assert.equal(await smart.evaluate(cell=>cell.firstChild.textContent.trim()),'5');
    const breakdown=/项目\s*2\b[\s\S]*定向溢价任务\s*3\b[\s\S]*溢价素材\s*4（单列）/u;
    const disclosure=smart.getByText('盘点明细',{exact:true});
    assert.doesNotMatch(await smart.innerText(),breakdown);
    await disclosure.click();
    assert.match(await smart.innerText(),breakdown);
    const receipt=listed.scheduledCapture.accounts[0].browserInventory;
    assert.deepEqual([receipt.source,receipt.projectComplete,receipt.targetTaskComplete,receipt.readAt],
      ['oceanengine-browser',true,true,now]);

    const [refreshed]=await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname===path),
      page.getByRole('button',{name:'刷新数据'}).click()]);
    assert.equal(refreshed.status(),200);
    await page.locator('.live-refresh-status[data-phase="success"]').waitFor();
    assert.match(await smart.innerText(),breakdown);
    await disclosure.click();
    assert.doesNotMatch(await smart.innerText(),breakdown);
    await disclosure.click();
    assert.match(await smart.innerText(),breakdown);

    const [detail]=await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname===path+'/'+p.id),
      table.getByRole('link',{name:p.anchor+'的大屏详情'}).click()]);
    assert.equal(detail.status(),200);
    assert.deepEqual((await detail.json()).plan.aggregationRows,listed.aggregationRows);
    const wall=await page.locator('.lw-inventory').innerText();
    assert.match(wall,/智擎版\s*5\b/u);
    assert.match(wall,breakdown);
    assert.match(wall,/定向溢价任务取自浏览器/u);
    assert.deepEqual(unexpected,[]);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('看板表单默认选择按排期取数，AI 关闭且全部广告关闭时展示实测零和未知付费',{
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:30_000,
},async t=>{
  const f=await fixture(t,{availability:{'10102':'disabled'},reportTotals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  try {
    const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===f.url?route.continue():route.abort());
    const page=await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.clock.setFixedTime(new Date(now));
    const path='/company/orgbravo/';
    await page.goto(f.url+path+'#new-delivery');
    const form=page.locator('#plan-form');
    await form.locator('[name="anchor"]').fill('全关取数验收');
    await form.locator('[name="douyinId"]').fill('offline');
    await form.locator('[name="accountId"]').fill('10102');
    await form.locator('[name="planDay"]').fill(day);
    await form.locator('[name="startClock"]').fill('13:00');
    await form.locator('[name="endClock"]').fill('13:10');
    const [saved]=await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname===path+'api/plans' &&
      res.request().method()==='POST'),form.getByRole('button',{name:'保存场次'}).click()]);
    const {plan}=await saved.json();
    assert.equal(saved.status(),200);
    assert.equal(plan.capturePolicy,'scheduled');
    assert.equal(plan.captureFrom,now);
    const view=await until(()=>f.detail(plan),view=>view.scheduledCapture.accounts[0].adAvailability.status==='disabled' &&
      view.scheduledCapture.accounts[0].browserInventory.complete,'等待关闭户的两源数据');
    assert.equal(view.aiMode.mode,'observe');
    assert.equal(view.scheduledCapture.accounts[0].editionReports.standard.totals.spendFen,0);
    assert.equal(view.aggregationRows.standard.unitCount,0);
    assert.equal(view.aggregationRows.total.orders,null);
    await page.goto(f.url+path+'#live-plans');
    const table=page.getByRole('table',{name:'直播投流台分版指标'});
    await table.getByText('广告均未开启', {exact:false}).waitFor();
    const smart=table.getByRole('row').filter({has:page.getByRole('rowheader',{name:/^智擎版/u})}).locator('.live-inventory');
    assert.equal(await smart.evaluate(cell=>cell.firstChild.textContent.trim()),'0');
    assert.equal(await table.getByRole('button',{name:'关闭',exact:true,pressed:true}).count(),1);
    await table.getByRole('link',{name:'全关取数验收的大屏详情'}).click();
    const [check]=await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname===path+'api/live-plans/'+plan.id+'/opening'),
      page.getByRole('button',{name:'开场核验',exact:true}).click()]);
    assert.equal((await check.json()).canSubmit,false);
    await page.getByRole('dialog').getByText('受阻',{exact:true}).waitFor();
  } finally {await browser.close();}
});

test('盘点期间广告户转到另一家公司，迟到的浏览器和报表响应不能写入原场次指标',async t=>{
  const api=gate(),browser=gate(),f=await fixture(t,{apiGates:{'10101':api},browserGates:{'10101':browser}});
  const p=planInput('orgbravo',['10101']);
  await f.request(p.company,'plans',p);
  await until(()=>[api.signals.length,browser.signals.length],counts=>counts.every(n=>n>0),'两个来源先按原公司开始读取');
  f.reassign('10101','orgalpha');
  browser.release();
  api.release();
  const revoked=await until(()=>f.detail(p),plan=>plan.scheduledCapture.accounts[0].authorizationStatus==='revoked',
    '公司归属变化应结束原排期采样');
  const [listed]=await f.list(p.company);
  await f.restartWithoutWorkers();
  for (const view of [revoked,listed,await f.detail(p)]) {
    const [job]=view.scheduledCapture.accounts;
    assert.equal(job.readAt,null);
    assert.deepEqual(job.editionReports,{});
    assert.equal(view.aggregationRows.standard.unitCount,null);
    assert.equal(view.aggregationRows.total.unitCount,null);
  }
  assert.deepEqual(await f.list('orgalpha'),[]);
  assert.deepEqual(f.browserCalls,['10101']);
});

test('排期外同一广告开启并新增消耗才提前开播，同户出现重叠场次后两视图撤回归属',async t=>{
  const adState={standard:{100:{enabled:true,spendFen:10},101:{enabled:false,spendFen:10}}};
  const f=await fixture(t,{adState}),p={...planInput('orgbravo',['10101']),startsAt:new Date(now+360_000).toISOString()};
  await f.request(p.company,'plans',p);
  const observe=at=>until(()=>f.detail(p),plan=>plan.adActivity?.readAt===at,'等待本轮 API 核实广告开关和消耗');
  const baseline=await observe(now);
  assert.equal(baseline.status,'upcoming');
  assert.equal(baseline.adActivity.status,'unknown');
  f.advance(60_000);
  adState.standard[101].spendFen=200;
  await f.request(p.company,'plans',p);
  const quiet=await observe(now+60_000);
  assert.equal(quiet.status,'upcoming');
  assert.equal(quiet.adActivity.status,'inactive');
  assert.deepEqual(f.browserCalls,[]);

  f.advance(60_000);
  adState.standard[100].spendFen=17;
  await f.request(p.company,'plans',p);
  const live=await observe(now+120_000);
  const [listed]=await f.list(p.company);
  assert.equal(live.status,'live');
  assert.equal(listed.status,'live');
  assert.deepEqual(listed.adActivity,live.adActivity);
  assert.equal(live.adActivity.status,'active');
  assert.deepEqual(live.adActivity.evidence.map(({accountId,edition,id,enabled,deltaSpendFen})=>
    [accountId,edition,id,enabled,deltaSpendFen]),[['10101','standard','100',true,7]]);
  await until(()=>f.detail(p),plan=>plan.aggregationRows.standard.unitCount===5,'提前开播后应采集本户浏览器盘点');

  await f.request(p.company,'plans',{...p,id:randomUUID(),anchor:'同户另一场'});
  const plans=await f.list(p.company);
  assert.equal(plans.length,2);
  for (const plan of [...plans,await f.detail(p)]) {
    assert.equal(plan.status,'upcoming');
    assert.equal(plan.adActivity.status,'unknown');
    assert.deepEqual(plan.adActivity.evidence,[]);
  }
});

for (const action of ['删除排期','关闭服务']) test(action+'会取消已进入适配器的两种采集',async t=>{
  const api=gate(),browser=gate(),f=await fixture(t,{apiGates:{'10101':api},browserGates:{'10101':browser}});
  const p=planInput('orgbravo',['10101']);
  const {plan}=await f.request(p.company,'plans',p);
  await until(()=>[api.signals.length,browser.signals.length],counts=>counts.every(n=>n>0),'两个适配器均应收到读取请求');
  let closing;
  if (action==='删除排期') {
    await f.request(p.company,'plans/'+p.id+'/delete',{company:p.company,revision:plan.revision});
    assert.deepEqual(await f.list(p.company),[]);
    await f.request(p.company,'live-plans/'+p.id,undefined,404);
  } else {
    closing=f.close();
    assert.equal(f.close(),closing);
  }
  await until(()=>[...api.signals,...browser.signals],signals=>signals.every(s=>s.aborted),action+'后仍有读取未取消');
  await closing;
  if (action==='关闭服务') {
    await f.restartWithoutWorkers();
    const after=await f.detail(p);
    assert.equal(after.scheduledCapture.accounts[0].readAt,null);
    assert.equal(after.aggregationRows.standard.unitCount,null);
  }
});
