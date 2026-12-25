import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}

test('桌面大屏在真实页面容器内按视口分配三栏高度，长记录内部滚动；手机自然滚动', {
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行布局回归',timeout:20_000,
},async t=>{
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1469,height:735}});
  const files=new URL('../src/dashboard/web/',import.meta.url);
  const origin='http://offline.test',id='00000000-0000-4000-8000-000000007010',accountId='001',at=Date.now();
  const samples=Array.from({length:50},(_,i)=>({accountId,at:at-i*60000,status:'ok',source:'api',scheduled:true}));
  const plan={id,company:'orgbravo',status:'live',anchor:'布局回归主播',douyinId:'offline',accountIds:[accountId],accounts:[{accountId}],
    startsAt:new Date(at-3600000).toISOString(),endsAt:new Date(at+3600000).toISOString(),wall:{samples,actions:
      samples.map(s=>({accountId,at:s.at,source:'manual',status:'verified',projectId:'123'}))}};
  const assets=new Set(['app.js','api-reports.mjs','context-report.mjs','live-wall.mjs','live-wall.css','style.css']);
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url()),name=url.pathname.slice(1);
    if (url.origin!==origin) return route.abort();
    if (url.pathname==='/company/orgbravo/') return route.fulfill({contentType:'text/html',body:await readFile(new URL('index.html',files))});
    if (assets.has(name)) return route.fulfill({contentType:name.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(name,files))});
    if (url.pathname.endsWith('/api/live-plans/'+id)) return route.fulfill({json:{plan}});
    if (url.pathname.endsWith('/api/state')) return route.fulfill({json:{csrf:'fixture',sessions:[],session:null,rounds:[],decisions:[],
      actions:[],settings:{},connection:{connected:false},models:[],modelEfforts:{}}});
    return route.fulfill({status:404,json:{error:'无此测试资源'}});
  });
  await page.goto(origin+'/company/orgbravo/?source=browser#live-plans/'+id);
  await page.locator('.lw-center').waitFor();
  const layout=()=>page.evaluate(()=>{
    const bounds=el=>el.getBoundingClientRect();
    const log=document.querySelector('.lw-logs .lw-scroll');
    log.scrollTop=20;
    const kpis=bounds(document.querySelector('.lw-kpis')),trend=bounds(document.querySelector('.lw-trend'));
    return {width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight,
      panelBottom:Math.max(...[...document.querySelectorAll('.lw-panel')].map(el=>bounds(el).bottom)),
      chartBelowKpis:trend.top>=kpis.bottom,logScroll:log.scrollTop,feedbackBottom:bounds(document.querySelector('.live-feedback')).bottom};
  });
  for (const warning of [false,true]) {
    if (warning) await page.evaluate(()=>{
      const error=document.querySelector('#network-error');
      error.textContent='连接失败，保留上次读数。';error.hidden=false;
      document.querySelector('.live-feedback').textContent='刷新失败，可重试。';
      document.querySelector('.live-refresh-status').textContent='刷新失败';
    });
    const desktop=await layout();
    assert.deepEqual([desktop.width,desktop.height],[1469,735]);
    assert.ok(desktop.panelBottom<=735 && desktop.feedbackBottom<=735);
    assert.ok(desktop.chartBelowKpis);
    assert.equal(desktop.logScroll,20);
  }
  await page.setViewportSize({width:390,height:844});
  const phone=await layout();
  assert.ok(phone.width<=390 && phone.height>844);
  assert.ok(phone.chartBelowKpis);
});
