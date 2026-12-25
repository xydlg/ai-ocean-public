import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {renderLiveWall} from '../src/dashboard/web/live-wall.mjs';

const id='00000000-0000-4000-8000-000000007011';
const at=Date.parse('2026-12-01T10:05:00Z');
const accountId='001';
const account={accountId,unitCount:null,inventory:null,inventories:{},spendFen:null,orders:null};
const plan={id,company:'orgbravo',anchor:'验收主播',douyinId:'测试直播间',status:'ended',
  startsAt:'2026-12-01T10:00:00Z',endsAt:'2026-12-01T11:00:00Z',accountIds:[accountId],accounts:[account],
  accountCount:1,spendFen:null,orders:null,unitInventoryVersion:3,unitCount:null,wall:{samples:[],actions:[]}};
const aggregationRows={
  total:{measuredFrom:null,measuredFromMin:at,measuredFromMax:at+60000,periodText:'各读数分别起算于 10:05 至 10:06',spendFen:12345,orders:3,costPerOrderFen:4115,spendRateFenPerMinute:127,accountCount:1,unitCount:null,unitLabel:'已知 4，定向溢价任务待核'},
  marketing:{measuredFrom:at+60000,spendFen:0,orders:0,costPerOrderFen:null,spendRateFenPerMinute:0,accountCount:1,unitCount:0,unitLabel:'',statusKey:'ok',statusText:'已采样'},
  standard:{measuredFrom:at,spendFen:12345,orders:3,costPerOrderFen:4115,spendRateFenPerMinute:127,accountCount:1,unitCount:null,unitLabel:'已知 4，定向溢价任务待核',statusKey:'partial',statusText:'部分读取'},
};
const options={now:at};
const reading={accountId,readAt:at,statDate:'2026-12-01',status:'partial',reportEdition:'both',editionReports:{
  standard:{status:'partial',totals:{spendFen:12345,clicks:0,impressions:220,conversions:null},errors:{material:'上游测试超时'},
    apiReports:{ad:{sampledRows:20,total:50,complete:false}}},
  marketing:{status:'empty',totals:null,errors:{},apiReports:{ad:{sampledRows:0,total:0,complete:true}}},
}};
const sampled={...plan,status:'live',scheduledCapture:{enabled:true,accounts:[reading]},wall:{
  samples:[{at,accountId,source:'api',scheduled:true,status:'partial'}],
  actions:[{at,accountId,projectId:'901',source:'manual',status:'uncertain',desired:false,expected:true,observed:null,note:'<img src=invalid>'},
    {at,accountId,projectId:'902',source:'auto',status:'verified',desired:false,expected:true,observed:false}],
}};

test('大屏首栏区分消耗口径和趋势空态，未知数据用横线展示',()=>{
  const html=renderLiveWall(plan,options);
  assert.match(html,/排期已结束<\/p>/u);
  assert.doesNotMatch(html,/class="lw-state"/u);
  assert.match(renderLiveWall({...plan,status:'upcoming'},options),/data-status="upcoming">待开播<\/span>/u);
  assert.match(html,/逐户证据/u);
  assert.match(html,/暂无本场广告操作记录/u);
  const kpis=html.match(/<dl class="lw-kpis"[^>]*>([\s\S]*?)<\/dl>/u)?.[1] ?? '';
  assert.deepEqual([...kpis.matchAll(/<dd[^>]*>([^<]+)<\/dd>/gu)].map(m=>m[1]),['—','—','—','—','—','—']);
  assert.match(html,/暂无可比采样/u);
  assert.doesNotMatch(html,/投放户明细|\/accounts\b|账户与采样|最近采样|lw-summary-table|演示|模拟|coffee|<video|<img|逐字稿|¥0\.00/u);
});

test('大屏展示开播状态和操作回执，逐户采样详情不出现在操作栏',()=>{
  const html=renderLiveWall(sampled,options);
  assert.match(html,/data-status="live">开播中<\/span>/u);
  for (const text of ['人工操作','AI 操作','待核实','回读 未记录','回读 关闭','&lt;img src=invalid&gt;']) {
    assert.ok(html.includes(text),text);
  }
  assert.doesNotMatch(html,/<img|上游测试超时|排期自动采样 · 智擎版/u);
});

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch(error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}

test('投流台保留分版指标和大屏入口，旧明细链接返回所属排期的大屏', {
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:35_000,
},async t=>{
  const files=new URL('../src/dashboard/web/',import.meta.url);
  const assets=new Set(['app.js','api-reports.mjs','context-report.mjs','live-wall.mjs','live-wall.css','style.css']);
  const origin='http://127.0.0.1:44972';
  for (const width of [1440,390]) await t.test(String(width),async t=>{
    const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width,height:840}});
    page.setDefaultTimeout(4500);
    await page.clock.setFixedTime(new Date(Date.parse(sampled.startsAt)-1));
    const requests=[],writes=[],errors=[];
    let oldBackend=false,rateChanged=false,planStatus='upcoming';
    const changedRates={
      total:{...aggregationRows.total,spendRateFenPerMinute:null,rateReason:'缺少标准版可比速率'},
      marketing:{...aggregationRows.marketing,spendRateFenPerMinute:null,statusKey:'baseline'},
      standard:{...aggregationRows.standard,spendRateFenPerMinute:0.4},
    };
    const {wall,scheduledCapture,unitInventoryVersion,...legacyPlan}=sampled;
    legacyPlan.unitCount=19;
    legacyPlan.daily={accountId,enabled:true,date:'2026-12-01',readAt:at,status:'ok',totals:{spendFen:50,impressions:3,clicks:1,conversions:17}};
    legacyPlan.accounts=[{accountId,spendFen:1200,orders:2,unitCount:19,
      inventory:{accountId,edition:'zhiqing',revision:1,projectCount:2,premiumCount:17,unitCount:19}}];
    const {accounts:legacyAccounts,...legacySummary}=legacyPlan;
    legacySummary.projectDaily={projectCount:legacyAccounts[0].inventory.projectCount};
    const dailyReading={...reading,status:'ok',editionReports:{
      marketing:{status:'ok',totals:{spendFen:0}},standard:{status:'ok',totals:{spendFen:45678}},
    }};
    const old='/company/orgbravo/?source=browser#live-plans/demo'+(width===390?'/accounts':'');
    await page.route('**/*',async route=>{
      const request=route.request(), {origin:site,pathname}=new URL(request.url());
      requests.push(pathname);
      if (request.method()!=='GET') writes.push([request.method(),pathname]);
      if (site!==origin) return route.abort();
      if (pathname==='/' || /^\/company\/(?:orgbravo|orgalpha)\/$/u.test(pathname)) {
        return route.fulfill({contentType:'text/html',body:await readFile(new URL('index.html',files))});
      }
      if (width===390 && pathname==='/live-wall.mjs') {
        // The cached module still renders the wall, with no row aggregation exports.
        const module=await readFile(new URL('live-wall.mjs',files),'utf8');
        return route.fulfill({contentType:'text/javascript',body:module.replace('export const broadcastLabels','const broadcastLabels')
          .replace(/export function (liveTodaySpend|liveRateText|liveRateHint|livePlanRows|liveAccountRows|attachLivePlanRows)\(/gu,'function $1(')});
      }
      if (assets.has(pathname.slice(1))) return route.fulfill({
        contentType:pathname.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(pathname.slice(1),files))});
      const api=/^\/company\/(orgbravo|orgalpha)\/api\/(.+)$/u.exec(pathname);
      if (api?.[2]==='state') return route.fulfill({json:{csrf:'fixture-token',sessions:[],session:null,rounds:[],decisions:[],
        actions:[],settings:{},connection:{connected:false},models:[],modelEfforts:{}}});
      if (api?.[2]==='live-plans') {
        const summary=oldBackend?legacySummary:{...sampled,status:planStatus,accounts:undefined,wall:undefined,
          scheduledCapture:{enabled:true,accounts:[dailyReading]},aggregationRows:rateChanged?changedRates:aggregationRows};
        return route.fulfill({json:{plans:api[1]==='orgbravo'?[summary]:[],nextBefore:null}});
      }
      if (api?.[1]==='orgbravo' && api[2]==='live-plans/'+id) {
        const current={...account,aggregationRows};
        return route.fulfill({json:{plan:oldBackend?legacyPlan:{...sampled,status:planStatus,accounts:[current],aggregationRows,
          scheduledCapture:{enabled:true,accounts:[dailyReading]}}}});
      }
      return route.fulfill({status:404,json:{error:'未配置的离线请求'}});
    });
    page.on('pageerror',error=>errors.push(error.message));
    try {
      await page.goto(origin+old);
      const table=page.getByRole('table',{name:'直播投流台分版指标'});
      const rows=table.locator('tbody tr');
      await rows.nth(2).waitFor();
      assert.equal(await rows.count(),3);
      assert.equal(page.url(),origin+'/company/orgbravo/?source=browser#live-plans');
      assert.deepEqual(await table.getByRole('columnheader').allTextContents(),[
        '主播 / 版本','抖音号','直播排期','状态','今日账户消耗','本场观测增量','AI 接管以来增量','消耗速率 元/分钟','本场新增付费','每单成本','投放户','投放单元','操作',
      ]);
      assert.deepEqual(await rows.first().locator('.live-period time').evaluateAll(times=>times.map(el=>el.dateTime)),[sampled.startsAt,sampled.endsAt]);
      assert.match(await rows.first().getByRole('rowheader').innerText(),/验收主播[\s\S]*企业乙[\s\S]*合计/u);
      const statusCell=table.locator('.live-status');
      assert.equal(await statusCell.getAttribute('rowspan'),'3');
      const wallLink=rows.first().getByRole('link',{name:'验收主播的大屏详情'});
      assert.equal(await wallLink.evaluate(link=>link.closest('td').rowSpan),3);
      assert.equal(await statusCell.innerText(),'待开播');
      assert.equal(await rows.first().locator('.live-sample-note').innerText(),'开播后自动采样');
      planStatus='live';
      await page.clock.setFixedTime(new Date(at+60_000));
      await page.getByRole('button',{name:'刷新数据'}).click();
      await statusCell.getByText('开播中',{exact:true}).waitFor();
      const today=table.getByRole('columnheader',{name:'今日账户消耗',exact:true});
      assert.match(await today.getAttribute('title'),/北京时间今天 0 点.*最近.*采样/u);
      const expected=[
        [width===390?'—':'¥456.78','—','—','1.27','3','¥41.15','1','已知 4，定向溢价任务待核'],
        [width===390?'—':'¥0.00','—','—','0.00','0','—','1','0'],
        [width===390?'—':'¥456.78','—','—','1.27','3','¥41.15','1','已知 4，定向溢价任务待核'],
      ];
      for (const [index,cells] of expected.entries()) {
        assert.deepEqual(await rows.nth(index).locator('td.num').evaluateAll(cells=>cells.map(cell=>cell.firstChild.textContent)),cells);
        assert.doesNotMatch(await rows.nth(index).innerText(),/起算/u);
      }
      assert.match(await rows.first().locator('.live-sample-note').innerText(),/排期自动采样 · 已采样/u);
      assert.match(await page.locator('.live-content > .scroll-note').innerText(),/北京时间今天 0 点.*同一来源、同一可比窗口/u);
      assert.match(await table.getByRole('columnheader',{name:'每单成本'}).getAttribute('title'),/同一数据来源.*新增归因付费次数/u);
      assert.equal(await table.locator('.live-daily').count(),0);
      for (const [i,label,reading] of [[1,'标准版','已采样'],[2,'智擎版','部分读取']]) {
        const row=rows.nth(i);
        assert.equal(await row.getByRole('rowheader').innerText(),label+'\n'+reading);
        assert.deepEqual(await row.locator('td').evaluateAll(cells=>cells.slice(0,2).map(cell=>cell.textContent)),['','']);
      }
      assert.equal(await table.getByRole('link',{name:/投放户明细/u}).count(),0);
      assert.equal(await table.locator('a[href$="/accounts"]').count(),0);
      assert.equal(requests.filter(path=>/^\/company\/[^/]+\/api\/live-plans\//u.test(path)).length,0);
      if (width===390) {
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.ok(await table.evaluate(el=>el.parentElement.scrollWidth>el.parentElement.clientWidth));
      }
      if (width===1440) {
        const rateHeader=table.getByRole('columnheader',{name:/消耗速率/u});
        for (const desktop of [1440,1024]) {
          await page.setViewportSize({width:desktop,height:840});
          assert.ok(await rateHeader.evaluate(header=>{
            const rect=header.getBoundingClientRect();
            return header.contains(document.elementFromPoint(rect.right-2,rect.y+rect.height/2));
          }),desktop+' 桌面应直接可见速率列');
        }
        await page.setViewportSize({width,height:840});
      }
      dailyReading.status='forbidden';
      dailyReading.authorizationStatus='unverified';
      dailyReading.nextAt=at+120_000;
      await page.getByRole('button',{name:'刷新数据'}).click();
      const sampleNote=rows.first().locator('.live-sample-note');
      await sampleNote.getByText(/报表授权待复核 · 下次复核/u).waitFor();
      assert.doesNotMatch(await sampleNote.innerText(),/账户授权失效/u);
      dailyReading.status='ok';
      delete dailyReading.authorizationStatus;
      delete dailyReading.nextAt;
      rateChanged=true;
      if (width===1440) {
        planStatus='ended';
        await page.clock.setFixedTime(new Date(sampled.endsAt));
      }
      await page.getByRole('button',{name:'刷新数据'}).click();
      await rows.first().getByText('缺少标准版可比速率',{exact:true}).waitFor();
      assert.deepEqual(await rows.locator('.live-rate').allTextContents(),[
        '缺少标准版可比速率',width===1440?'排期内缺少可比读数':'等待两次可比采样','<0.01',
      ]);
      assert.equal(await statusCell.innerText(),planStatus==='ended'?'—':'开播中');
      if (planStatus==='ended') assert.match(await table.locator('.live-period').innerText(),/排期已结束/u);
      await wallLink.click();
      await page.locator('.lw-logs').waitFor();
      assert.equal(page.url(),origin+'/company/orgbravo/?source=browser#live-plans/'+id);
      assert.equal(await page.getByRole('link',{name:'投放户明细',exact:true}).count(),0);
      if (planStatus==='ended') assert.match(await page.locator('.lw-heading p').innerText(),/排期已结束/u);
      else assert.equal(await page.locator('.lw-state').innerText(),'开播中');
      assert.match(await page.locator('.lw-center').innerText(),/逐户证据/u);
      const metrics=page.locator('.lw-metrics');
      assert.equal(await page.locator('.lw-workspace table').count(),0);
      assert.deepEqual(await metrics.locator('.lw-kpis dt').allTextContents(),['今日账户消耗','本场观测增量','AI 接管以来增量','展示','点击','消耗速率 元/分钟']);
      assert.deepEqual(await metrics.locator('.lw-kpis dd').allTextContents(),['¥456.78','—','—','—','—','1.27']);
      assert.ok(await metrics.locator('.lw-trend').isVisible());
      assert.equal(await page.locator('.lw-logs').getByText('AI 操作',{exact:true}).count(),1);
      const rects=await page.locator('.lw-columns > section').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().x));
      if (width>1000) assert.ok(rects[0]<rects[1] && rects[1]<rects[2]);
      else assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.locator('.lw-nav-inner').getByRole('link',{name:'直播投流台',exact:true}).click();
      await wallLink.waitFor();
      const listUrl=page.url();
      const wallUrl=origin+'/company/orgbravo/?source=api#live-plans/'+id;
      await page.goto(wallUrl+'/accounts');
      await page.waitForURL(wallUrl);
      await page.locator('.lw-heading').getByRole('heading',{name:plan.anchor,exact:true}).waitFor();
      assert.equal(await page.title(),'大屏详情 · AI-Ocean');
      await page.goBack();
      await wallLink.waitFor();
      assert.equal(page.url(),listUrl);
      if (width===1440) {
        oldBackend=true;
        await page.reload();
        await table.getByRole('rowheader',{name:/^智擎版/u}).waitFor();
        assert.doesNotMatch(await table.innerText(),/起算/u);
        assert.deepEqual(await rows.evaluateAll(items=>items.map(row=>row.querySelector('td.num').textContent)),['—','¥0.50','—']);
        const inventoryText=await rows.first().locator('td.live-inventory').innerText();
        assert.match(inventoryText,/2.*待核/u);
        assert.doesNotMatch(inventoryText,/19/u);
        assert.equal(await rows.nth(2).locator('td.num').nth(4).innerText(),'—');
        await wallLink.click();
        await page.locator('.lw-kpis').waitFor();
        assert.equal(await page.locator('.lw-kpis dd').first().innerText(),'—');
        assert.match(await page.locator('.lw-logs').innerText(),/服务升级后刷新/u);
      }
      assert.ok(!requests.some(path=>/wall-demo|\/media\/|\/api\/live-plans\/demo/u.test(path)));
      assert.deepEqual(writes,[]);
      assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
});
