import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {attachLivePlanRows,liveBroadcast,liveTodaySpend} from '../src/dashboard/web/live-wall.mjs';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}

const id='00000000-0000-4000-8000-000000007007',accountId='00017';
const firstReadAt=Date.parse('2026-12-04T06:30:00Z');
const zone='Asia/Shanghai';
const reportDay=new Intl.DateTimeFormat('sv-SE',{timeZone:zone});
const time=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const files=new URL('../src/dashboard/web/',import.meta.url);
const assets=new Set(['style.css','live-wall.css','app.js','api-reports.mjs','live-wall.mjs']);

function snapshot(readAt,targetTaskCount,complete=true) {
  const statDate=reportDay.format(readAt);
  const ad=(dataTopic,idField,total)=>({status:'ok',apiReports:{ad:{dataTopic,idField,total,sampledRows:total,complete:true}}});
  const account={accountId,inventories:{zhiqing:{edition:'zhiqing',accountId,projectCount:2,premiumMaterialCount:4}}};
  const capture={accountId,readAt,status:'ok',statDate,reportEdition:'both',editionReports:{
    marketing:ad('BASIC_DATA','cdp_promotion_id',6),standard:ad('STD_BASIC_DATA','cdp_project_id',2),
  }};
  capture.browserInventory={
    accountId,company:'orgbravo',edition:'zhiqing',source:'oceanengine-browser',status:complete?'ok':'partial',statDate,readAt,
    projectCount:2,targetTaskCount,projectComplete:true,targetTaskComplete:complete,complete,
  };
  const activity={source:'oceanengine-api',status:'active',readAt,evidence:[{accountId,edition:'standard',
    id:'901',readAt,enabled:true,deltaSpendFen:7}]};
  capture.captureStartsAt=firstReadAt;
  return attachLivePlanRows({id,company:'orgbravo',anchor:'双源验收主播',douyinId:'offline-room',status:'live',
    startsAt:new Date(firstReadAt+600_000).toISOString(),endsAt:new Date(firstReadAt+3_600_000).toISOString(),
    adActivity:activity,captureStartsAt:firstReadAt,
    autoCollect:true,accountIds:[accountId],accounts:[account],scheduledCapture:{enabled:true,accounts:[capture]},
    wall:{samples:[],actions:[]}},{now:readAt});
}

function checkBreakdown(text) {
  assert.match(text,/项目\s*2\b/u);
  assert.match(text,/定向溢价任务\s*3\b/u);
  assert.match(text,/溢价素材\s*4（单列）/u);
}

test('提前或延播只使用本户的实测窗口；缓存中已过期的广告证据不显示开播',()=>{
  const job=snapshot(firstReadAt,3),reading=job.scheduledCapture.accounts[0];
  const report=spendFen=>({status:'ok',totals:{spendFen}});
  reading.editionReports={marketing:report(5),standard:report(7)};
  assert.deepEqual(liveTodaySpend(job,firstReadAt),{marketing:5,standard:7,total:12});
  const extra='00018';
  job.accountIds.push(extra);
  job.scheduledCapture.accounts.push({...reading,accountId:extra,captureStartsAt:Date.parse(job.startsAt)});
  assert.deepEqual(liveTodaySpend(job,firstReadAt),{marketing:null,standard:null,total:null});
  assert.match(liveBroadcast(job,firstReadAt).note,/提前开播.*901.*0\.07/u);
  assert.equal(liveBroadcast(job,firstReadAt+120_000).status,'upcoming');
  job.startsAt=new Date(firstReadAt-120_000).toISOString();
  job.endsAt=new Date(firstReadAt-1000).toISOString();
  assert.match(liveBroadcast(job,firstReadAt).note,/延长采集.*901/u);
  job.adActivity.evidence[0].accountId='999';
  assert.equal(liveBroadcast(job,firstReadAt).status,'ended');
});

test('桌面投流台和大屏采用同一盘点，项目加定向任务，溢价素材单列，零任务与未知可区分',{
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行页面回归',timeout:25_000,
},async t=>{
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:zone,serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(4500);
  const origin='http://127.0.0.1:44731',unexpected=[];
  let plan=snapshot(firstReadAt,3);
  await page.clock.setFixedTime(new Date(firstReadAt));
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if (url.origin!==origin || request.method()!=='GET') {
      unexpected.push([request.method(),request.url()]);
      return route.abort();
    }
    const path=url.pathname,name=path.slice(1);
    if (path==='/company/orgbravo/') return route.fulfill({contentType:'text/html',body:await readFile(new URL('index.html',files))});
    if (assets.has(name)) return route.fulfill({contentType:name.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(name,files))});
    if (path==='/favicon.ico') return route.fulfill({status:204});
    if (/^\/company\/(?:orgbravo|orgalpha)\/api\/state$/u.test(path)) return route.fulfill({json:{
      csrf:'offline',session:null,sessions:[],rounds:[],decisions:[],actions:[],settings:{},connection:{connected:false},models:[],
    }});
    if (path==='/company/orgalpha/api/live-plans') return route.fulfill({json:{plans:[],nextBefore:null}});
    if (path==='/company/orgbravo/api/live-plans') {
      const {accounts,wall,...summary}=plan;
      return route.fulfill({json:{plans:[summary],nextBefore:null}});
    }
    if (path==='/company/orgbravo/api/live-plans/'+id) return route.fulfill({json:{plan}});
    unexpected.push([request.method(),path]);
    return route.fulfill({status:404,json:{error:'离线夹具未提供此路径'}});
  });
  await page.goto(origin+'/company/orgbravo/?source=browser#live-plans');
  const table=page.getByRole('table',{name:'直播投流台分版指标'});
  const smart=table.getByRole('row').filter({has:page.getByRole('rowheader',{name:/^智擎版/u})}).locator('.live-inventory');
  const firstValue=cell=>cell.evaluate(el=>el.firstChild.textContent.trim());
  await smart.waitFor();
  const broadcast=table.locator('.live-status');
  assert.match(await broadcast.innerText(),/开播中[\s\S]*提前开播.*API 核实.*智擎版项目 901.*0\.07/u);
  assert.equal(await firstValue(smart),'5');
  const disclosure=smart.getByText('盘点明细',{exact:true});
  await disclosure.click();
  checkBreakdown(await smart.innerText());
  const listSource=await smart.getAttribute('title');
  assert.match(listSource,/定向溢价任务取自浏览器/u);
  assert.ok(listSource.includes(time.format(firstReadAt)),listSource);
  assert.equal(await firstValue(table.locator('.live-total .live-inventory')),'11');
  const opener=table.getByRole('link',{name:'双源验收主播的大屏详情'});
  await opener.focus();
  const originalLink=await opener.elementHandle();
  plan=snapshot(firstReadAt+1000,3);
  await page.clock.setFixedTime(new Date(firstReadAt+1000));
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(stamp=>document.querySelector('.live-edition:last-child .live-inventory')?.title.includes(stamp),
    time.format(firstReadAt+1000));
  assert.equal(await originalLink.evaluate(link=>link.isConnected && link===document.activeElement),true);
  checkBreakdown(await smart.innerText());
  await opener.click();
  const inventory=page.locator('.lw-inventory');
  await inventory.waitFor();
  assert.match(await page.locator('.lw-heading').innerText(),/开播中[\s\S]*提前开播.*智擎版项目 901.*0\.07/u);
  const displayed=await inventory.innerText();
  assert.match(displayed,/智擎版\s*[：:]?\s*5(?:\D|$)/u);
  checkBreakdown(displayed);
  assert.match(displayed,/定向溢价任务取自浏览器/u);
  assert.ok(displayed.includes(time.format(firstReadAt+1000)),displayed);

  const back=page.locator('.lw-nav-inner').getByRole('link',{name:'直播投流台',exact:true});
  plan=snapshot(firstReadAt+10_000,null,false);
  await page.clock.setFixedTime(new Date(firstReadAt+10_000));
  await back.click();
  await smart.waitFor();
  assert.match(await firstValue(smart),/待核|未核|未知/u);
  await disclosure.click();
  assert.match(await smart.innerText(),/定向溢价任务 待核/u);
  plan=snapshot(firstReadAt+20_000,1,false);
  await page.clock.setFixedTime(new Date(firstReadAt+20_000));
  const refresh=page.getByRole('button',{name:'刷新数据'});
  await refresh.click();
  await smart.getByText(/定向溢价任务 至少 1/u).waitFor();
  assert.match(await firstValue(smart),/已知 3.*定向溢价任务待核/u);
  assert.match(await smart.getAttribute('title'),/项目、定向溢价任务取自浏览器/u);

  plan=snapshot(firstReadAt+30_000,0);
  await page.clock.setFixedTime(new Date(firstReadAt+30_000));
  await refresh.click();
  await page.waitForFunction(()=>document.querySelector('.live-edition:last-child .live-inventory')?.firstChild?.textContent.trim()==='2');
  assert.equal(await firstValue(smart),'2');
  assert.match(await smart.innerText(),/定向溢价任务 0/u);
  assert.deepEqual(unexpected,[]);
});
