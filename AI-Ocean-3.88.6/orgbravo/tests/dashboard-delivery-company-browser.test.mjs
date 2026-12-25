import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {options,playwright} from './helpers/managed-ui-fixture.mjs';

test('真实公司 HTTP、静态模块和 SQLite 驱动整场判断、关停、动作放行与经营页，桌面和手机可读', {...options,timeout:60000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'delivery-ui-')),owner='orgalpha',id=randomUUID(),endedId=randomUUID(),accountIds=['0006101','0006102'],now=Date.now();
  const catalog=accounts=>({listReportAccounts:async()=>({advertisers:accounts.map(advertiserId=>({advertiserId}))})});
  const store=openDashboard(join(root,'companies',owner),{company:owner});
  try {savePlan(store.db,{id,anchor:'离线联合验收',douyinId:'fixture',accountIds,capturePolicy:'enabledAds',autoCollect:true,
    startsAt:new Date(now-600000).toISOString(),endsAt:new Date(now+1800000).toISOString()},now);
    savePlan(store.db,{id:endedId,anchor:'已结束的离线测试场',douyinId:'archive-fixture',accountIds,capturePolicy:'enabledAds',autoCollect:true,
      startsAt:new Date(now-7200000).toISOString(),endsAt:new Date(now-3600000).toISOString()},now-86400000);}
  finally {store.close();}
  const app=await serve({port:0,directory:root,worker:false,includeHistory:false,
    reportClients:{orgalpha:catalog(accountIds),orgbravo:catalog([])},ledger:{},platform:{},ai:{cachedModels:async()=>[],status:async()=>({connected:false,sharing:false}),close(){}}});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});t.after(()=>browser.close());
  let page,d;const errors=[],writes=[],failed=[],reads=[];
  async function visit(viewport){page=await browser.newPage({viewport,timezoneId:'Asia/Shanghai'});page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.url().includes('/api/live-plans/')){reads.push(r.url());if(r.status()>=400)failed.push(r.status()+' '+r.url());}});
  page.on('request',r=>{if(r.method()==='POST')writes.push(r.url());});
  await page.route('**/*',r=>new URL(r.request().url()).origin===new URL(app.url).origin?r.continue():r.abort());
  await page.goto(app.url+'/company/'+owner+'/#live-plans/'+id);
  d=page.getByRole('dialog');}
  await visit({width:1440,height:900});
  async function open(title,ready){await page.getByRole('button',{name:title,exact:true}).click();await d.getByText(ready,{exact:false}).first().waitFor();}
  async function close(){await d.getByRole('button',{name:'关闭弹窗'}).click();await d.waitFor({state:'hidden'});}
  async function shot(name) {
    await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
    const b=await page.screenshot({animations:'disabled'});assert.deepEqual([...b.subarray(1,4)],[80,78,71]);assert.ok(b.length>10000);
    const file=join(tmpdir(),'managed-delivery-'+name+'.png');await writeFile(file,b);
    t.diagnostic('Chromium 合成页面截图 '+name+' '+createHash('sha256').update(b).digest('hex')+' '+file);
  }
  await page.getByRole('group',{name:'本场运营'}).waitFor();await page.getByLabel('逐笔判断与追评').waitFor();
  await shot('desktop');
  await open('整场判断','分户贡献');assert.ok((await d.innerText()).includes(accountIds[1]));await close();
  await open('逐笔动作','暂无结构化提案');await d.getByText('服务端动作放行范围').click();assert.match(await d.innerText(),/逐笔关闭.*自动关闭/u);await close();
  await open('下播关停','服务端尚未放行');assert.equal(await d.getByRole('button',{name:'按清单关停'}).isDisabled(),true);await close();
  await open('模板与创建','暂无已学习版本');await close();
  await page.context().close();await visit({width:390,height:844});await page.getByLabel('逐笔判断与追评').waitFor();await open('经营复盘','本场经营摘要');
  assert.match(await d.innerText(),/商户实际出单\s*未接入/u);assert.ok(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await shot('mobile');
  for(const part of ['insights','actions','close-preview','templates','create-intents','business'])assert.ok(reads.some(s=>new URL(s).pathname.endsWith('/'+part)),part);
  assert.deepEqual(failed,[]);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  await close();await page.goto(app.url+'/company/'+owner+'/#live-plans/'+endedId);await page.getByLabel('逐笔判断与追评').waitFor();
  await open('经营复盘','本场经营摘要');const receipts=[];
  for(let attempt=0;attempt<2;attempt++){
    await d.getByRole('button',{name:'冻结本场复盘'}).click();
    const [ack]=await Promise.all([page.waitForResponse(res=>res.url().endsWith('/'+endedId+'/business/archive')&&res.request().method()==='POST'),d.getByRole('button',{name:'确认归档'}).click()]);
    assert.equal(ack.status(),200);const data=await ack.json();assert.equal(data.planId,endedId);assert.equal(data.revision,1);
    receipts.push(ack.request().postDataJSON().requestKey);await d.getByText(/已冻结归档版本 1/u).waitFor();await d.getByText('本场经营摘要',{exact:true}).waitFor();
  }
  assert.equal(new Set(receipts).size,2);assert.equal(writes.length,2);assert.deepEqual(failed,[]);assert.deepEqual(errors,[]);
});
