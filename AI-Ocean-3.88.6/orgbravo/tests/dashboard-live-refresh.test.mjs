import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch(error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}
const options={skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:60_000};
const files=new URL('../src/dashboard/web/',import.meta.url);
const origin='http://refresh.test';
const id='90130000-1234-4aaa-bbbb-000000000001';
const moment=Date.parse('2026-12-03T08:20:00Z');
const state={csrf:'offline',sessions:[],session:null,rounds:[],decisions:[],actions:[],settings:{},connection:{},models:[],modelEfforts:{}};
function plan(anchor) {
  return {id,anchor,douyinId:'test',status:'live',accountIds:['11'],accounts:[{accountId:'11',inventories:{}}],
    startsAt:'2026-12-03T08:00:00Z',endsAt:'2026-12-03T10:00:00Z',accountCount:1,wall:{samples:[],
      actions:Array.from({length:30},(_,i)=>({projectId:String(100+i),accountId:'11',source:'manual',at:moment-i*60_000,status:'verified'}))}};
}
async function fixture(t,hash='live-plans') {
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1100,height:680},timezoneId:'Asia/Taipei'});
  page.setDefaultTimeout(15_000);
  await page.clock.setFixedTime(new Date(moment));
  // Drive the existing five-second poll explicitly to reproduce superseded reads.
  await page.addInitScript(()=>{
    const interval=window.setInterval;
    window.setInterval=(fn,ms,...args)=>{
      if (ms===5000) {window.pollLiveForTest=()=>fn(...args);return 0;}
      return interval(fn,ms,...args);
    };
  });
  const calls=[],unexpected=[],errors=[];
  const controls={read:null,anchor:'初值'};
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    const api=/^\/company\/(orgbravo|orgalpha)\/api\/(.+)$/u.exec(url.pathname);
    if (url.origin===origin && req.method()==='GET') {
      if (url.pathname==='/company/orgbravo/') return route.fulfill({contentType:'text/html',body:await readFile(new URL('index.html',files))});
      if (/^\/(?:app\.js|(?:api-reports|live-wall|context-report)\.mjs|(?:live-wall|style)\.css)$/u.test(url.pathname)) {
        return route.fulfill({contentType:url.pathname.endsWith('css')?'text/css':'text/javascript',
          body:await readFile(new URL(url.pathname.slice(1),files))});
      }
      if (api?.[2]==='state') return route.fulfill({json:state});
      if (api && (api[2]==='live-plans' || api[2]==='live-plans/'+id)) {
        const before=url.searchParams.get('before'),owner=api[1],detail=api[2]!=='live-plans';
        calls.push({before,owner,detail});
        const finished=Promise.withResolvers();
        try {
          const payload=await controls.read?.({before,owner,detail},finished.promise);
          const data=plan(owner+(before?'第二页':'')+controls.anchor);
          await route.fulfill(payload ?? {json:detail?{plan:data}:{plans:[data],nextBefore:before?null:17}});
        } finally {finished.resolve();}
        return;
      }
      if (url.pathname==='/favicon.ico') return route.fulfill({status:204,body:''});
    }
    unexpected.push(req.method()+' '+url.pathname);return route.abort();
  });
  await page.goto(origin+'/company/orgbravo/#'+hash,{waitUntil:'domcontentloaded'});
  const button=page.getByRole('button',{name:'刷新数据',exact:true}), status=page.locator('#live-refresh-status');
  if (hash==='live-plans') {
    for (const owner of ['orgbravo','orgalpha']) await page.getByRole('link',{name:owner+'初值的大屏详情',exact:true}).waitFor();
  } else await page.getByRole('heading',{name:'orgbravo初值',exact:true}).waitFor();
  t.after(()=>{assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);});
  return {page,button,status,calls,controls};
}
function pauseReads(t,controls,owners=['orgbravo','orgalpha']) {
  const entered=Promise.withResolvers(), released=Promise.withResolvers();
  const seen=new Set(), responses=[];
  t.after(()=>released.resolve());
  controls.read=async({owner},finished)=>{
    seen.add(owner);
    responses.push(finished);
    if (owners.every(company=>seen.has(company))) entered.resolve();
    await released.promise;
  };
  return {entered:entered.promise,async release() {
    released.resolve();
    await Promise.all(responses);
  }};
}
async function assertWallContrast(status) {
  const [text,background]=await status.evaluate(el=>[getComputedStyle(el).color,getComputedStyle(el.closest('.lw-nav')).backgroundColor]);
  const luminance=color=>color.match(/[\d.]+/gu).slice(0,3).map(Number).reduce((sum,component,i)=>{
    const value=component/255, linear=value<=.04045?value/12.92:((value+.055)/1.055)**2.4;
    return sum+linear*[.2126,.7152,.0722][i];
  },0);
  assert.equal(background,'rgb(255, 255, 255)');
  const ratio=(luminance(background)+.05)/(luminance(text)+.05);
  assert.ok(ratio>=4.5,`${text} 在大屏背景上的文字对比度为 ${ratio}`);
}

test('投流台和大屏共用刷新状态、实际完成时间和只读请求，重按去重并保留焦点与滚动',options,async t=>{
  for (const hash of ['live-plans','live-plans/'+id]) await t.test(hash,async t=>{
    const {page,button,status,calls,controls}=await fixture(t,hash);
    const owners=hash==='live-plans'?['orgbravo','orgalpha']:['orgbravo'];
    const scroll=page.locator(hash.endsWith(id)?'.lw-logs .lw-scroll':'.table-wrap').first();
    const offset=await scroll.evaluate(el=>{el.scrollTo(130,115);return [el.scrollLeft,el.scrollTop];});
    const before=calls.length, held=pauseReads(t,controls,owners);
    await button.click();await held.entered;
    assert.equal(await status.innerText(),'正在刷新…');
    assert.equal(await status.getAttribute('role'),'status');assert.equal(await status.getAttribute('aria-live'),'polite');
    assert.equal(await button.getAttribute('aria-busy'),'true');
    assert.equal(await button.evaluate(el=>getComputedStyle(el,'::before').animationName),'live-refresh-spin');
    if (hash.endsWith(id)) {
      assert(offset[1]>0);
      await assertWallContrast(status);
    }
    await button.evaluate(el=>el.click());
    await page.clock.setFixedTime(new Date(moment+13_000));
    controls.anchor='新值';await held.release();
    await status.getByText(/已刷新.*16:20:13/u).waitFor();
    if (hash.endsWith(id)) await assertWallContrast(status);
    assert.equal(calls.length-before,hash==='live-plans'?2:1);
    assert.equal(await button.evaluate(el=>document.activeElement===el),true);
    assert.deepEqual(await scroll.evaluate(el=>[el.scrollLeft,el.scrollTop]),offset);
    controls.read=null;
    await button.click();
    await status.getByText(/已刷新.*当前页数据无变化/u).waitFor();
    assert.equal(await button.getAttribute('aria-busy'),'false');
    await page.emulateMedia({reducedMotion:'reduce'});
    const again=pauseReads(t,controls,owners);await button.click();await again.entered;
    assert.equal(await button.evaluate(el=>getComputedStyle(el,'::before').animationName),'none');
    await again.release();await status.getByText(/已刷新/u).waitFor();
    if (hash.endsWith(id)) {
      controls.read=()=>({status:503,json:{error:'报表暂不可用'}});
      await button.click();await status.getByText(/刷新失败.*报表暂不可用/u).waitFor();
      await assertWallContrast(status);
    }
  });
});

test('大屏自动轮询在新可比采样到达后更新速率并将首点连成线',options,async t=>{
  const {page,controls}=await fixture(t,'live-plans/'+id);
  const chart=page.locator('.lw-trend');
  await chart.getByText('暂无可比采样',{exact:true}).waitFor();
  let tEnd=moment-60_000,rate=150;
  controls.read=()=>{
    const data=plan('折线更新');
    data.company='orgbravo';
    data.aggregationRows={total:{rateFrom:tEnd-60_000,sampledAt:tEnd,spendRateFenPerMinute:rate}};
    return {json:{plan:data}};
  };
  await page.evaluate(()=>window.pollLiveForTest());
  await chart.locator('svg circle').first().waitFor();
  assert.equal(await page.locator('.lw-kpis dd').last().innerText(),'1.50');
  tEnd=moment;rate=375;
  await page.evaluate(()=>window.pollLiveForTest());
  await chart.locator('svg circle').nth(1).waitFor();
  assert.equal(await page.locator('.lw-kpis dd').last().innerText(),'3.75');
  assert.match(await chart.locator('.lw-trend-line').first().getAttribute('d'),/M.*L/u);
});

test('当前页部分失败保留该公司旧行并显示另一公司的新读数，全部失败保留数据和分页',options,async t=>{
  const {page,button,status,controls,calls}=await fixture(t);
  await page.getByRole('button',{name:'下一页'}).click();
  await page.getByText('第 2 页',{exact:true}).waitFor();
  const before=calls.length;
  controls.anchor='更新';
  controls.read=({owner})=>owner==='orgbravo'?{status:503,json:{error:'目录暂不可用'}}:undefined;
  await button.click();
  await status.getByText(/部分刷新.*企业乙读取失败/u).waitFor();
  const content=page.locator('.live-content');
  await content.getByRole('link',{name:'orgbravo第二页初值的大屏详情'}).waitFor();
  await content.getByRole('link',{name:'orgalpha第二页更新的大屏详情'}).waitFor();
  assert.deepEqual(calls.slice(before).map(c=>c.before),['17','17']);
  controls.read=()=>({status:503,json:{error:'测试离线'}});
  await button.click();await status.getByText(/刷新失败/u).waitFor();
  assert.equal(await content.getByRole('link',{name:'orgbravo第二页初值的大屏详情'}).count(),1);
  assert.equal(await content.getByRole('link',{name:'orgalpha第二页更新的大屏详情'}).count(),1);
  await page.getByText('第 2 页',{exact:true}).waitFor();
  controls.read=null;
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await status.getByText(/已刷新/u).waitFor();
  await content.getByRole('link',{name:'orgbravo第二页更新的大屏详情'}).waitFor();
});

test('手动刷新替换未完成的轮询，迟到结果和旧路由状态均不覆盖当前页面',options,async t=>{
  const {page,button,status,controls}=await fixture(t);
  const poll=pauseReads(t,controls);
  await page.evaluate(()=>window.pollLiveForTest());await poll.entered;
  const manual=pauseReads(t,controls);await button.click();await manual.entered;
  assert.equal(await status.innerText(),'正在刷新…');
  controls.anchor='人工刷新';await manual.release();await status.getByText(/已刷新/u).waitFor();
  const table=page.getByRole('table',{name:'直播投流台分版指标'});
  await table.getByRole('link',{name:'orgbravo人工刷新的大屏详情'}).waitFor();
  controls.anchor='过期数据';await poll.release();
  const leaving=pauseReads(t,controls);await button.click();await leaving.entered;
  controls.read=null;controls.anchor='新路由';
  await page.getByRole('link',{name:'orgbravo人工刷新的大屏详情'}).click();
  await page.getByRole('heading',{name:'orgbravo新路由'}).waitFor();
  controls.anchor='过期数据';await leaving.release();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
  assert.equal(await status.textContent(),'');
  assert.equal(await button.getAttribute('aria-busy'),'false');
  assert.equal(await page.locator('.live-content').getByText(/过期数据/u).count(),0);
});

test('公司撤权立即清除旧行，另一家公司仍可完成刷新和翻页',options,async t=>{
  const {page,button,status,controls,calls}=await fixture(t);
  const link=name=>page.getByRole('link',{name:name+'的大屏详情',exact:true});
  const sibling=pauseReads(t,controls,['orgalpha']);
  const readSibling=controls.read;
  controls.read=(request,finished)=>request.owner==='orgbravo'
    ? {status:403,json:{error:'该公司权限已撤回'}}
    : readSibling(request,finished);
  try {
    await button.click();
    await sibling.entered;
    await link('orgbravo初值').waitFor({state:'detached'});
    assert.equal(await status.innerText(),'正在刷新…');
    assert.ok(await link('orgalpha初值').isVisible());
    controls.anchor='可用';
  } finally {await sibling.release();}
  await status.getByText(/部分刷新.*企业乙读取失败/u).waitFor();
  await link('orgalpha可用').waitFor();
  controls.read=({owner})=>owner==='orgbravo'?{status:503,json:{error:'临时离线'}}:undefined;
  await button.click();await status.getByText(/部分刷新/u).waitFor();
  assert.equal(await link('orgbravo初值').count(),0);
  const before=calls.length;
  await page.getByRole('button',{name:'下一页'}).click();
  await link('orgalpha第二页可用').waitFor();
  assert.deepEqual(calls.slice(before),[{before:'17',owner:'orgalpha',detail:false}]);
});

test('详情暂时失败保留实测数据，401 或已移除的 404 清除内容，重试成功才重新显示',options,async t=>{
  const {page,button,status,controls}=await fixture(t,'live-plans/'+id);
  const anchor=page.getByRole('heading',{name:'orgbravo初值'});
  controls.read=()=>({status:503,json:{error:'暂时离线'}});
  await button.click();await status.getByText(/刷新失败/u).waitFor();
  assert.ok(await anchor.isVisible());
  for (const code of [401,404]) {
    controls.read=()=>({status:code,json:{error:code===401?'权限失效':'排期已移除'}});
    await button.click();await status.getByText(/刷新失败/u).waitFor();
    assert.equal(await anchor.count(),0);
    assert.equal(await page.locator('.lw-metrics').count(),0);
    controls.read=null;
    await page.getByRole('button',{name:'重试',exact:true}).click();
    await status.getByText(/已刷新/u).waitFor();
    assert.ok(await anchor.isVisible());
  }
});
