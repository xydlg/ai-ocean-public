import test,{before,after,describe} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {amountPageAdapter as adapter,readAmountEvidence} from '../src/dashboard/amount-actions.mjs';
import {summarize} from '../src/dashboard/observations.mjs';
import {managedPageAdapter,managedPageOperation} from '../src/dashboard/platform-managed-page.mjs';
const require=createRequire(import.meta.url);
let pw;
try { pw=require(process.env.PLAYWRIGHT_PATH||'playwright'); }catch(error){if(process.env.PLAYWRIGHT_PATH||error.code!=='MODULE_NOT_FOUND')throw error;}
const html=await readFile(new URL('./fixtures/amount-editor.html',import.meta.url),'utf8');
const base={kind:'budget',edition:'standard',accountId:'0011',projectId:'007',expectedFen:150000,targetFen:150900,effective:'now'};
describe('独立工作页金额草稿与单次提交（离线 Chromium）',{skip:!pw&&'需配置 Playwright 与 Chrome'},()=>{
  let browser;
  before(async()=>{browser=await pw.chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});});
  after(async()=>{await browser?.close();});
  async function fixture(t,config={}) {
    const context=await browser.newContext({offline:true,serviceWorkers:'block'});
    t.after(()=>context.close());
    const url='https://ad.oceanengine.com/ad/web/std/manage?aadvid=0011';
    await context.route('**/*',route=>route.request().url()===url
      ?route.fulfill({contentType:'text/html; charset=utf-8',body:html}):route.abort());
    const page=await context.newPage();page.setDefaultNavigationTimeout(20000);page.setDefaultTimeout(15000);
    await page.addInitScript(x=>{if(!sessionStorage.config)sessionStorage.config=JSON.stringify(x);},config);
    await page.goto(url,{waitUntil:'domcontentloaded'});
    const log=()=>page.evaluate(()=>JSON.parse(sessionStorage.events||'[]'));
    const prep=async (mode='draft',action=base)=>{
      const current=await adapter.readCurrent(page,action);
      return adapter.prepareDraft(page,action,{current,mode});
    };
    const grant=async()=>({expiresAt:Date.now()+7000,validForMs:7000,
      pageClock:await page.evaluate(()=>({origin:performance.timeOrigin,start:performance.now()}))});
    return {page,log,prep,grant};
  }

  test('试填能显示口径，确认与自动都不能把任意现场口径追认为已授权',async t=>{
    const {page,prep,grant,log}=await fixture(t),now=Date.now();
    const expected={optimizationGoal:'首次付费',pricingBasis:'目标转化出价',stepFen:5};
    const impact={accountId:base.accountId,projectId:base.projectId,complete:true,startedAt:now,readAt:now,tasks:[]};
    const a={...base,kind:'bid',expectedFen:4500,targetFen:4600,premiumImpact:impact};
    const trial=await prep('draft',a);assert.deepEqual(trial.preview.bidTerms,expected);
    assert.equal((await adapter.cancelDraft(page,a,trial)).cleaned,true);
    for(const source of ['confirm','auto']){
      for(const t0 of [null,{...expected,optimizationGoal:'点击',pricingBasis:'按点击出价',stepFen:10}]){
        const unsafe={...a,source,...(t0 && {bidTerms:t0})}, d=await prep('commit',unsafe);
        assert.equal(d.ready,false);assert.equal((await adapter.commitOnce(page,unsafe,d,await grant())).clicked,false);
        assert.equal((await adapter.cancelDraft(page,unsafe,d)).cleaned,true);
      }
    }
    assert.ok(!(await log()).some(x=>x.startsWith('commit:')));
  });

  test('仅可给同项目预算明确写明的次日生效排一次原键复查，未知延时保持待核',async t=>{
    const {page}=await fixture(t);
    for(const [label,next] of [['项目日预算次日生效','nextBeijingDay'],['设置待生效',undefined],['其他字段明日生效',undefined]]){
      await page.evaluate(notice=>{sessionStorage.config=JSON.stringify({rowNotice:notice});sessionStorage.saved=JSON.stringify({'007/budget':'1509.00'});},label);
      const b=await adapter.readBack(page,base);
      assert.deepEqual([b.observed,b.verified,b.deferred],[150900,false,next]);
    }
  });
  test('同一行含多个完整项目 ID 时拒绝读取或编辑任何金额',async t=>{
    const {page,prep,log}=await fixture(t);
    await page.locator('tbody tr').nth(1).locator('td').first().evaluate(cell=>
      cell.insertAdjacentHTML('beforeend','<span class="oc-promotion-product-adinfo-id-wrap">ID：070</span>'));
    await assert.rejects(prep('commit'));
    assert.deepEqual(await log(),[]);
  });

  test('出价口径可按真实表头绑定同一行，列证据与设置冲突时不提交',async t=>{
    for(const conflict of [false,true]){
      const {page,prep,grant,log}=await fixture(t,{bidColumns:true,showBidFacts:conflict,goal:'另一优化事件'});
      const now=Date.now(),bid={...base,kind:'bid',expectedFen:4500,targetFen:4600,bidTerms:{optimizationGoal:'首次付费',pricingBasis:'目标转化出价',stepFen:5},
        premiumImpact:{accountId:base.accountId,projectId:base.projectId,complete:true,startedAt:now,readAt:now,tasks:[]}};
      const d=await prep('commit',bid);
      assert.equal(d.ready,!conflict);
      if(!conflict)assert.equal(d.before.bidTerms.optimizationGoal,'首次付费');
      assert.equal((await adapter.commitOnce(page,bid,d,await grant())).clicked,!conflict);
      if(conflict)assert.equal((await adapter.cancelDraft(page,bid,d)).cleaned,true);
      assert.equal((await log()).filter(e=>e.startsWith('commit:')).length,conflict?0:1);
    }
  });

  test('明确试填只回显平台校验；草稿即便带着有效时间窗也不能提交',async t=>{
    const {page,log,prep,grant}=await fixture(t);
    assert.equal((await adapter.readCurrent(page,base)).observed,150000);
    assert.deepEqual(await log(),[]);
    const d=await prep();
    assert.equal(d.preview.submitted,false);
    assert.equal(d.preview.draftFen,150900);
    assert.equal(d.preview.platformValid,true);
    assert.equal(d.preview.effectiveMode,'立即生效');
    assert.equal(await page.locator('.edit-budget input').inputValue(),'1509.00');
    assert.equal((await adapter.commitOnce(page,base,d,await grant())).clicked,false);
    assert.deepEqual(await log(),['open:007/budget','fill:007/budget']);
    assert.equal((await adapter.cancelDraft(page,base,d)).cleaned,true);
    assert.equal(await page.locator('.edit-budget').count(),0);
    assert.equal((await adapter.readBack(page,base)).observed,150000);
  });

  test('同弹层只提交一次；只有独立刷新后真实回读的目标值算核实',async t=>{
    const {page,log,prep,grant}=await fixture(t);
    const d=await prep('commit');
    assert.equal(d.ready,true);const allowed=await grant();
    assert.equal((await adapter.commitOnce(page,base,d,allowed)).clicked,true);
    assert.equal((await adapter.commitOnce(page,base,d,allowed)).clicked,false);
    assert.equal((await adapter.readCurrent(page,base)).observed,150000);
    const back=await adapter.readBack(page,base);
    assert.deepEqual([back.observed,back.verified],[150900,true]);
    assert.deepEqual(await log(),['open:007/budget','fill:007/budget','commit:007/budget']);
  });

  test('提交后的延时标记或独立回读不符均不能核实',async t=>{
    const {page,prep,grant}=await fixture(t,{ignore:true});
    const d=await prep('commit');assert.equal((await adapter.commitOnce(page,base,d,await grant())).clicked,true);
    assert.equal((await adapter.readBack(page,base)).verified,false);
    await page.evaluate(()=>{sessionStorage.config=JSON.stringify({rowNotice:'调整次日生效'});sessionStorage.saved=JSON.stringify({'007/budget':'1509.00'});});
    assert.equal((await adapter.readBack(page,base)).verified,false);
  });

  for(const takeover of ['人工改变草稿','弹层被替换','项目行原值变化','点击前新增其他弹窗']){
    test(takeover+'时既不点击确定也不清理人工现场',async t=>{
      const {page,log,prep,grant}=await fixture(t);
      const d=await prep('commit');
      await page.evaluate(why=>{const el=document.querySelector('.edit-budget');
        if(why==='人工改变草稿')el.querySelector('input').value='2000.00';
        if(why==='弹层被替换')el.replaceWith(el.cloneNode(true));
        if(why==='项目行原值变化')document.querySelectorAll('[data-field="budget"]')[1].children[1].textContent='1502.00 元';
        if(why==='点击前新增其他弹窗')document.body.insertAdjacentHTML('beforeend','<div role="dialog">人工复核</div>');
      },takeover);
      assert.equal((await adapter.commitOnce(page,base,d,await grant())).clicked,false);
      assert.equal((await adapter.cancelDraft(page,base,d)).cleaned,false);
      assert.deepEqual(await log(),['open:007/budget','fill:007/budget']);
      assert.equal(await page.locator('.edit-budget').count(),1);
    });
  }

  test('双时钟失效或提案被替换时不允许消耗原弹层',async t=>{
    const {page,prep,log,grant}=await fixture(t);
    const d=await prep('commit'),allowed=await grant();
    for(const bad of [{...allowed,expiresAt:Date.now()-1},{...allowed,pageClock:{...allowed.pageClock,origin:1}},
      {...allowed,validForMs:0},{...allowed,validForMs:3600000}]){
      assert.equal((await adapter.commitOnce(page,base,d,bad)).clicked,false);
    }
    assert.equal((await adapter.commitOnce(page,{...base,targetFen:172000},d,allowed)).clicked,false);
    assert.equal((await adapter.cancelDraft(page,base,d)).cleaned,true);
    assert.ok(!(await log()).some(e=>e.startsWith('commit')));
  });

  test('线上同一桥的草稿分支不索要许可，拒绝后原弹层已清理，原键回读不再提交',async t=>{
    const {page,log}=await fixture(t),real=await managedPageAdapter('budget');
    const trial=await managedPageOperation(page,'managedDraft',base,real,()=>{assert.fail('试填申请了许可')});
    assert.equal(trial.submitted,false);assert.equal(trial.cleanup.cleaned,true);
    assert.equal(trial.preview.draftFen,150900);assert.deepEqual(await log(),['open:007/budget','fill:007/budget','discard:007/budget']);
    const denied=await managedPageOperation(page,'managedCommit',base,real,async()=>null);
    assert.equal(denied.clicked,false);assert.equal(await page.locator('.edit-budget').count(),0);
    const check=await managedPageOperation(page,'managedReadback',base,real,()=>{assert.fail('恢复回读申请了许可')});
    assert.equal(check.verified,false);assert.equal(check.observed,150000);
    assert.ok(!(await log()).some(x=>x.startsWith('commit')));
  });

  test('刷新只读项目行仍可对账；显示目标但待次日生效的原值不能宣称已达目标',async t=>{
    const {page}=await fixture(t);
    await page.evaluate(()=>{sessionStorage.saved=JSON.stringify({'007/budget':'1509.00'});sessionStorage.config=JSON.stringify({hidePencil:true});});
    const back=await adapter.readBack(page,base);
    assert.deepEqual([back.verified,back.observed],[true,150900]);
    await page.evaluate(()=>{sessionStorage.config=JSON.stringify({rowNotice:'次日生效'});});await page.reload();
    const observed=await adapter.readCurrent(page,base);
    assert.equal(observed.observed,150900);assert.equal(observed.verified,false);
  });

  test('本户原始快照第 3 页的提示能驱动试填、提交和独立刷新，同名近似 ID 不命中',async t=>{
    const {page,log,grant}=await fixture(t,{paged:true});
    const s={accountId:'0011',timeZone:'Asia/Shanghai'},day='2026-12-07',at=Date.parse(day+'T08:00:00Z');
    const row=(id,projectPage)=>({id,projectPage,name:'同名项目',switchOn:true,budget:1500,bid:45,spend:0.25,impr:1,clicks:1,pay:0,materials:[],materialCount:0});
    const raw={accountId:s.accountId,day,projects:[row('7',1),row('0071',2),row('007',3)],stats:{projectPages:3}};
    const round={...summarize(raw,s,at),accountId:s.accountId};
    const observed=readAmountEvidence(base,round);
    assert.equal(observed.projectPage,3);
    const a={...base,...observed};
    const trial=await managedPageOperation(page,'managedDraft',a,adapter,()=>assert.fail('试填不能申请提交许可'));
    assert.equal(trial.status,'draft');assert.equal(trial.preview.oldFen,150000);
    await page.reload();await assert.rejects(adapter.readCurrent(page,{...a,projectPage:2}));
    await page.reload();
    const applied=await managedPageOperation(page,'managedCommit',a,adapter,grant);
    assert.equal(applied.clicked,true);
    const back=await managedPageOperation(page,'managedReadback',a,adapter);
    assert.equal(back.verified,true);assert.equal(back.observed,150900);
    assert.deepEqual((await log()).filter(e=>e.startsWith('open:')||e.startsWith('commit:')),
      ['open:007/budget','open:007/budget','commit:007/budget']);
    assert.ok((await log()).filter(e=>e==='page:3').length>=3);
  });

  test('北京时间跨日后原日预算许可不能点击，仍可安全取消本次草稿',async t=>{
    const midnight=Date.UTC(2026,11,8,16),{page,prep,log,grant}=await fixture(t);
    await page.evaluate(t=>{Date.now=()=>t-1200;},midnight);
    const d=await prep('commit'),allowed={...await grant(),expiresAt:midnight+4000};
    await page.evaluate(t=>{Date.now=()=>t+1;},midnight);
    assert.equal((await adapter.commitOnce(page,base,d,allowed)).clicked,false);
    assert.equal((await adapter.cancelDraft(page,base,d)).cleaned,true);
    assert.ok(!(await log()).some(e=>e.startsWith('commit')));
  });

  test('不碰既有人工草稿，错户与单位不明确也不能试填',async t=>{
    const {page,prep,log}=await fixture(t);
    for(const a of [{...base,accountId:'11'},{...base,targetFen:null},{...base,targetFen:'1509元'}])await assert.rejects(prep('draft',a));
    assert.deepEqual(await log(),[]);
    await page.locator('[data-field="bid"] iconpark-icon').first().evaluate(e=>e.click());
    await page.locator('.edit-bid input').fill('41.25');
    await assert.rejects(prep('draft',base));await assert.rejects(adapter.readBack(page,base));
    assert.equal(await page.locator('.edit-bid input').inputValue(),'41.25');
  });

  for(const config of [{budgetMode:'不限预算'},{effective:'次日生效'},{rowNotice:'共享预算'},{invalid:true}]){
    test('平台不放行立即指定预算时不能提交 '+JSON.stringify(config),async t=>{
      const {page,prep,log,grant}=await fixture(t,config);
      const d=await prep('commit');
      assert.equal(d.ready,false);
      assert.equal((await adapter.commitOnce(page,base,d,await grant())).clicked,false);
      assert.equal((await adapter.cancelDraft(page,base,d)).cleaned,true);
      assert.ok(!(await log()).some(e=>e.startsWith('commit')));
    });
  }

  test('出价独立核实本项目计价依据、步长和完整任务随动影响',async t=>{
    const {page,prep,grant}=await fixture(t);
    const impact={accountId:base.accountId,projectId:base.projectId,complete:true,startedAt:Date.now(),readAt:Date.now(),tasks:[{taskId:'02',pricingMode:'percent',rate:'10',enabled:true,status:'投放中',parentBidFen:4500,taskBidFen:4950}]};
    const bid={...base,kind:'bid',expectedFen:4500,targetFen:4600,premiumImpact:impact,bidTerms:{optimizationGoal:'首次付费',pricingBasis:'目标转化出价',stepFen:5}};
    for(const data of [null,{...impact,complete:false}]){
      const d=await prep('commit',{...bid,premiumImpact:data});
      assert.equal(d.ready,false);assert.equal((await adapter.cancelDraft(page,{...bid,premiumImpact:data},d)).cleaned,true);
    }
    const offStep={...bid,targetFen:4603,premiumImpact:{...impact,tasks:[]}}, bad=await prep('commit',offStep);assert.equal(bad.ready,false);
    await adapter.cancelDraft(page,offStep,bad);
    const d=await prep('commit',bid);assert.equal(d.ready,true);
    assert.equal(d.preview.stepFen,5);
    assert.equal(d.preview.impact[0].newEffectiveFen,5060);
    assert.equal((await adapter.commitOnce(page,bid,d,await grant())).clicked,true);
    assert.equal((await adapter.readBack(page,{...bid,bidTerms:undefined})).verified,false,'缺原键冻结的计价口径须待核');
    const frozen={...bid,bidTerms:d.before.bidTerms};
    const back=await adapter.readBack(page,frozen);assert.deepEqual([back.observed,back.verified],[4600,true]);
    await page.evaluate(()=>{sessionStorage.config=JSON.stringify({goal:'另一个优化目标'});});
    assert.equal((await adapter.readBack(page,frozen)).verified,false);
  });
});
