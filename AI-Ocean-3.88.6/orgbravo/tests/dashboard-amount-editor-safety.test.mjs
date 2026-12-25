import test,{describe} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {amountPageAdapter as adapter,readBidSupplement} from '../src/dashboard/amount-actions.mjs';
const require=createRequire(import.meta.url);
let JSDOM;
try{({JSDOM}=require(process.env.LEGACY_TEST_JSDOM||'jsdom'));}catch(e){if(process.env.LEGACY_TEST_JSDOM || e.code!=='MODULE_NOT_FOUND')throw e;}
const html=await readFile(new URL('./fixtures/amount-editor.html',import.meta.url),'utf8');
const b={kind:'budget',accountId:'0011',projectId:'007',edition:'standard',expectedFen:150000,targetFen:150900,effective:'now'};
const terms={optimizationGoal:'首次付费',pricingBasis:'目标转化出价',stepFen:5};
function bid(){
  const now=Date.now();return {...b,kind:'bid',expectedFen:4500,targetFen:4600,bidTerms:terms,
    premiumImpact:{accountId:b.accountId,projectId:b.projectId,complete:true,startedAt:now,readAt:now,tasks:[]}};
}
function fixture(t,config={}){
  const dom=new JSDOM(html,{url:'https://ad.oceanengine.com/ad/web/std/manage?aadvid=0011',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,doc=w.document,proto=w.HTMLElement.prototype;
  Object.defineProperty(proto,'innerText',{get(){return this.textContent;},set(v){this.textContent=v;}});
  proto.getBoundingClientRect=function(){return {left:0,top:0,width:100,height:10};};
  doc.elementFromPoint=()=>doc.body;
  w.sessionStorage.config=JSON.stringify(config);w.eval(doc.querySelector('script').textContent);
  const page={evaluate:(f,x)=>w.eval('('+f.toString()+')')(x),hover:async selector=>{
    const line=doc.evaluate(selector.slice(6),doc,null,w.XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue;
    line.querySelector('iconpark-icon').style.visibility='visible';
  }};
  const prep=async a=>adapter.prepareDraft(page,a,{mode:'commit',current:await adapter.readCurrent(page,a)});
  const grant=()=>({pageClock:{origin:w.performance.timeOrigin,start:w.performance.now()},validForMs:7000,expiresAt:Date.now()+7000});
  return {page,doc,prep,grant,events:()=>JSON.parse(w.sessionStorage.events||'[]')};
}
describe('项目金额编辑器的单位、作用范围与生效方式（内存 DOM）',{skip:!JSDOM&&'需配置 jsdom'},()=>{
  for(const [kind,config] of [['budget',{hint:'本项目参与共享预算，修改后影响同组全部项目'}],
    ['bid',{hint:'本次出价调整将于次日生效'}],['budget',{hint:'输入单位：万元'}],
    ['budget',{unit:''}],['bid',{noTiming:true}],['budget',{unit:'分',hint:'输入单位：元'}],
    ['budget',{unit:'',hint:'结算单位：元'}],['bid',{hint:'优化目标：点击'}],['bid',{hint:'本次调整的生效时间：以平台确认为准'}],
    ['budget',{hint:'本次预算变更将在审核结束后的工作周内生效'}]]){
    test(kind+' 草稿不填入有歧义的金额 '+JSON.stringify(config),async t=>{
      const {page,prep,grant,events}=fixture(t,config),a=kind==='budget'?b:bid();
      const d=await prep(a);
      assert.equal(d.ready,false);assert.equal(d.preview.platformValid,false);
      assert.ok(events().every(x=>!x.startsWith('fill:')),'金额单位、范围或时效不明不能填入数值');
      assert.equal((await adapter.commitOnce(page,a,d,grant())).clicked,false);
      assert.equal((await adapter.cancelDraft(page,a,d)).cleaned,true);
    });
  }
  test('同一弹层外层的许可后说明与预算范围冲突，也不能点击',async t=>{
    const {page,doc,prep,grant,events}=fixture(t),d=await prep(b);assert.equal(d.ready,true);
    const permit=grant(),hint=doc.createElement('div');hint.textContent='本项目参与共享预算，修改后影响同组全部项目';
    doc.querySelector('#project-popover-tel .ovui-popover').append(hint);
    assert.equal((await adapter.commitOnce(page,b,d,permit)).clicked,false);
    assert.ok(events().every(x=>!x.startsWith('commit:')));
  });
  test('最后核对发现共享预算时当前提交机会结束，即使提示移除也不重试',async t=>{
    const {page,doc,prep,grant,events}=fixture(t),d=await prep(b);assert.equal(d.ready,true);
    const permit=grant(),hint=doc.createElement('div');hint.textContent='本项目参与共享预算，调整影响同组全部项目';
    doc.querySelector('.edit-budget').append(hint);
    assert.equal((await adapter.commitOnce(page,b,d,permit)).clicked,false);
    hint.remove();
    assert.equal((await adapter.commitOnce(page,b,d,permit)).clicked,false);
    assert.equal((await adapter.cancelDraft(page,b,d)).cleaned,true);
    assert.ok(events().every(x=>!x.startsWith('commit:')));
  });
  test('元输入框的调价幅度建议可带百分号，明示的出价条款必须与冻结值一致',async t=>{
    const {page,doc,prep,grant,events}=fixture(t,{hint:'建议本次调整幅度在 5% 以内'}),a=bid(),d=await prep(a);
    assert.equal(d.ready,true);const permit=grant();
    const hint=doc.createElement('div');hint.innerHTML='<span>计价口径</span><span>按点击出价</span>';
    doc.querySelector('.edit-bid').append(hint);
    assert.equal((await adapter.commitOnce(page,a,d,permit)).clicked,false);
    assert.ok(events().every(x=>!x.startsWith('commit:')));
  });
  for(const [kind,notice] of [['budget','本项目参与共享预算，修改后影响同组全部项目'],
    ['bid','本次出价调整将于次日生效'],['budget','输入单位：万元']]){
    test('许可发出后在普通可见 div 新增提示也必须拦截 '+notice,async t=>{
      const {page,doc,prep,grant,events}=fixture(t),a=kind==='budget'?b:bid();
      const d=await prep(a);assert.equal(d.ready,true);
      const permit=grant(),el=doc.createElement('div');el.textContent=notice;doc.querySelector('.edit-'+kind).append(el);
      assert.equal((await adapter.commitOnce(page,a,d,permit)).clicked,false);
      assert.ok(events().every(x=>!x.startsWith('commit:')));
    });
  }
  test('只读同一轮列表补得真实出价口径，错日期、错父价、错平台时间都不能沿用',async t=>{
    const {page,events}=fixture(t);
    const a={kind:'bid',accountId:b.accountId,projectId:b.projectId,edition:'standard',expectedFen:4500,statDate:'2026-12-07',platformUpdated:'12-07 16:00更新'};
    const r=await readBidSupplement(page,a);
    assert.deepEqual(JSON.parse(JSON.stringify(r.bidTerms)),terms);assert.equal(r.observedFen,4500);
    for(const p of [{expectedFen:4600},{statDate:'2026-12-08'},{platformUpdated:'12-07 15:59更新'}])
      await assert.rejects(readBidSupplement(page,{...a,...p}));
    assert.deepEqual(events(),[]);
  });
  test('仅在编辑器明确展示口径时可核对草稿；不得由单次试填取得提交资格',async t=>{
    const {page,prep,grant,events}=fixture(t,{showBidFacts:false,hint:'优化目标：首次付费 计价口径：目标转化出价 出价步长：0.05 元'});
    const a=bid();delete a.bidTerms;
    const d=await adapter.prepareDraft(page,a,{mode:'draft',current:await adapter.readCurrent(page,a)});
    assert.deepEqual(JSON.parse(JSON.stringify(d.preview.bidTerms)),terms);assert.equal(d.preview.platformValid,true);
    assert.equal((await adapter.commitOnce(page,a,d,grant())).clicked,false);
    assert.equal((await adapter.cancelDraft(page,a,d)).cleaned,true);
    const attempt=await prep(a);
    assert.equal(attempt.ready,false);assert.equal((await adapter.commitOnce(page,a,attempt,grant())).clicked,false);
    assert.ok(events().every(e=>!e.startsWith('commit:')));
  });
});
