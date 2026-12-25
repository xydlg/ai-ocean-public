import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {digestOf} from '../src/dashboard/create-premium-model.mjs';
import {createPremiumPageAdapter as adapter} from '../src/dashboard/create-premium-page.mjs';

const req=createRequire(import.meta.url);let pw;
try{pw=req(process.env.PLAYWRIGHT_PATH||'playwright');}catch(e){if(process.env.PLAYWRIGHT_PATH||e.code!=='MODULE_NOT_FOUND')throw e;}
const base='https://ad.oceanengine.com/ad/web/std/manage?aadvid=0011';
const params={name:'任务甲',regions:[],genders:['女'],ages:[],bidMode:'percent',rate:'5',budgetMode:'limited',budgetFen:10000,parentBidFen:2000,parentBudgetFen:50000};
const intent=()=>({kind:'createPremium',edition:'standard',accountId:'0011',projectId:'0022',templateDigest:'a'.repeat(64),params,paramsDigest:digestOf(params),
  intentId:'test-fixture',before:{accountId:'0011',projectId:'0022',ids:['0900'],complete:true,readAt:Date.now()-1000,projectPage:1}});
const html=`<meta charset="UTF-8"><style>[hidden]{display:none!important}body{font-family:sans-serif}tr,td,.ovui-switch{min-height:12px} .ovui-switch{width:12px;height:12px}.ovui-switch i{display:block;width:9px;height:9px}</style>
<header class="navigator-ocean-navigator-user-account-info-description-default">ID：0011</header>
<main class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"><table><tbody><tr><td><span class="oc-promotion-product-adinfo-id-wrap">ID：0022</span><span class="oc-promotion-product-adinfo-more-info-text">素材</span></td><td>
<div class="setting-item"><span>出价</span><span>20.00 元</span></div><div class="setting-item"><span>预算</span><span>500.00 元</span></div></td>
<td><button data-auto-id="OCDropdownButton" aria-controls="menu">定向溢价</button><div id="menu" role="menu" hidden><button>新建任务</button><button>查看数据</button></div></td>
</tr></tbody></table></main>
<aside class="ovui-drawer" hidden><button data-auto-id="drawer-close-btn">×</button><span class="tag-text-info__text">项目ID：0022</span>
<div class="ovui-tabs__tab ovui-tabs__tab--active"><div data-e2e="project_detail_tab_control"><span class="drawer-tab">调控</span></div></div><div class="tab-content">
<div role="radiogroup"><label class="ovui-radio-item">素材起量</label><label class="ovui-radio-item ovui-radio-item--checked">定向溢价</label></div><div class="adjustTask">
<input readonly placeholder="请选择开始日期"><input readonly placeholder="请选择结束日期"><input placeholder="请输入任务名称或ID"><label data-auto-id="oc-select"><input aria-label="任务状态" readonly value="全部"></label>
<table><thead><tr><th>开关</th><th>任务名称和ID</th><th>任务状态</th><th>操作</th></tr></thead><tbody id="rows"></tbody></table>
<div class="ovui-pagination"><span class="ovui-page-total"></span><span class="ovui-page-select"><input value="20 条/页"></span><b class="ovui-page-turner__item--active">1</b></div></div></div></aside>
<section id="f" class="oriented-control" hidden><h2 id="title"></h2><p>项目ID：0022</p>
<div class="oc-row" aria-label="调控定向"><span>调控定向</span><div class="dimensions">
<label><input type="checkbox" value="regions">地域</label><label><input type="checkbox" value="genders">性别</label><label><input type="checkbox" value="ages">年龄</label></div>
<div role="group" aria-label="性别"><label><input type="checkbox">男</label><label><input type="checkbox">女</label></div></div>
<div class="oc-row" aria-label="调控出价"><span>调控出价</span><label class="ovui-radio-item">按百分比</label><label class="ovui-radio-item">按绝对值</label>
<div class="price-head"><span></span><span>当前项目设置</span><span>调控修改规则</span><span>调控任务设置</span></div>
<div class="table-row"><span>出价</span><span>20.00 元</span><div><span>增幅</span><label class="oc-row-input-number"><input id="rate"></label>%</div><span id="computed"></span></div></div>
<div class="oc-row" aria-label="调控日预算"><span>调控日预算</span><label class="ovui-radio-item">不限</label><label class="ovui-radio-item">设置预算</label><span class="ad-budget__input"><input id="budget"></span></div>
<div class="oc-row" aria-label="任务名称"><span>任务名称</span><textarea></textarea></div><footer><button id="cancel">取消</button><button id="ok">确定</button></footer></section>
<script>
const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
function rows(){return JSON.parse(sessionStorage.tasks||'[{"id":"0900","name":"旧任务"}]')}
function draw(){const list=rows();$('#rows').innerHTML=list.map(t=>'<tr><td class="td-switch"><div data-auto-id="oc-switch"><div class="ovui-switch" data-e2e="switch"><i class="ovui-switch__thumb--to-unchecked">-</i></div></div></td><td><span>'+t.name+'</span><p>任务ID：'+t.id+'</p></td><td>未生效</td><td><button class="oc-promotion-operation-action-item" data-id="'+t.id+'">编辑</button></td></tr>').join('');$('.ovui-page-total').textContent='共 '+list.length+' 条记录'}
function form(edit){$('#menu').hidden=true;$('#f').hidden=false;$('#title').textContent=edit?'编辑定向溢价调控任务':'新建定向溢价调控任务';const d=!!edit;
  all('#f input[type=checkbox]').forEach(el=>{el.checked=d && (el.value==='genders'||el.parentElement.textContent==='女')});
  $('.ovui-radio-item:is(#f label)').classList.add('ovui-radio-item--checked');
  tone('按百分比');tone(d?'设置预算':'不限');$('#rate').value=d?'5':'1';$('#budget').value=d?'100.00':'';
  $('#f textarea').value=edit?.name||'自动名称';calc();}
function tone(text){let el=all('#f .ovui-radio-item').find(n=>n.textContent===text);[...el.parentElement.querySelectorAll('.ovui-radio-item')].forEach(x=>x.classList.toggle('ovui-radio-item--checked',x===el));}
function calc(){$('#computed').textContent=(20*(1+(Number($('#rate').value)||0)/100)).toFixed(2)+' 元'}
$('.oc-promotion-product-adinfo-more-info-text').onclick=()=>{$('aside').hidden=false;draw();history.replaceState({},'','/ad/web/std/manage/std-drawer/tasks/0022/view?aadvid=0011')};
$('[data-auto-id=drawer-close-btn]').onclick=()=>{$('aside').hidden=true;history.replaceState({},'','/ad/web/std/manage?aadvid=0011')};
$('[data-auto-id=OCDropdownButton]').onmouseenter=()=>$('#menu').hidden=false;
$('#menu button').onclick=()=>form();$('#rows').onclick=e=>{if(e.target.dataset.id)form(rows().find(x=>x.id===e.target.dataset.id))};
$('#cancel').onclick=()=>$('#f').hidden=true;
$('#ok').onclick=()=>{sessionStorage.clicks=String(Number(sessionStorage.clicks||0)+1);
  if(sessionStorage.duplicate){const n=document.createElement('div');n.className='ovui-form-item__message';n.textContent='当前填写的调控信息和调控任务[0900]重复，请重新填写';$('#f').append(n);return;}
  sessionStorage.tasks=JSON.stringify([...rows(),{id:'0901',name:$('#f textarea').value}]);$('#f').hidden=true;};
all('#f .ovui-radio-item').forEach(el=>el.onclick=()=>tone(el.textContent));$('#rate').oninput=calc;
all('input[placeholder^="请选择"]').forEach(n=>n.value=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now()));draw()
</script>`;
async function browserCase(t) {
  const browser=await pw.chromium.launch({channel:'chrome',args:['--disable-background-networking']});t.after(()=>browser.close());
  const ctx=await browser.newContext({serviceWorkers:'block'});await ctx.route('**/*',r=>r.request().url().startsWith('https://ad.oceanengine.com/ad/web/std/manage')?r.fulfill({contentType:'text/html; charset=utf-8',body:html}):r.abort());
  const page=await ctx.newPage();await page.goto(base);return page;
}
const options={skip:!pw && '设置 PLAYWRIGHT_PATH 后运行本地合成页面',timeout:90_000};
test('真实 DOM 新建一次，独立刷新回查唯一新任务的具体配置，重启复核无新增点击',options,async t=>{
  const page=await browserCase(t),a=intent(),current=await adapter.readCurrent(page,a);assert.equal(current.observed,null);
  const prepared=await adapter.prepareDraft(page,a,{mode:'commit',current});assert.equal(prepared.ready,true,prepared.note);
  assert.equal(await page.evaluate(()=>sessionStorage.clicks),undefined);
  const grant={expiresAt:Date.now()+5000,validForMs:5000,pageClock:await page.evaluate(()=>({origin:performance.timeOrigin,start:performance.now()}))};
  assert.equal((await adapter.commitOnce(page,a,prepared,grant)).clicked,true);
  for(const read of [1,2]){
    const back=await adapter.readBack(page,structuredClone(a));assert.equal(back.verified,true,back.note);assert.equal(back.createdId,'0901');assert.equal(back.enabled,false);
    assert.equal(await page.evaluate(()=>sessionStorage.clicks),'1');
  }
});
test('页面变化、许可到期或平台判重都不能声称创建成功',options,async t=>{
  const page=await browserCase(t),a=intent(),current=await adapter.readCurrent(page,a);
  const p=await adapter.prepareDraft(page,a,{mode:'commit',current});assert.equal(p.ready,true,p.note);
  const pageClock=await page.evaluate(()=>({origin:performance.timeOrigin,start:performance.now()}));
  assert.equal((await adapter.commitOnce(page,a,p,{expiresAt:Date.now()-1,validForMs:1000,pageClock})).clicked,false);
  await page.locator('#f textarea').fill('人工另改');
  assert.equal((await adapter.commitOnce(page,a,p,{expiresAt:Date.now()+5000,validForMs:5000,pageClock})).clicked,false);
  assert.equal((await adapter.cancelDraft(page,a,p)).cleaned,false);
  assert.equal(await page.locator('#f textarea').inputValue(),'人工另改');
  await page.reload();await page.evaluate(()=>{sessionStorage.duplicate='1'});
  const p2=await adapter.prepareDraft(page,a,{current:await adapter.readCurrent(page,a),mode:'commit'});
  const g={expiresAt:Date.now()+5000,validForMs:5000,pageClock:await page.evaluate(()=>({origin:performance.timeOrigin,start:performance.now()}))};
  assert.equal((await adapter.commitOnce(page,a,p2,g)).clicked,true);
  const back=await adapter.readBack(page,a);assert.equal(back.verified,false);assert.match(back.note,/0900|判重/);
  assert.equal(back.duplicateId,'0900');assert.equal(back.duplicateDetected,true);
  assert.equal(await page.locator('#f').isVisible(),true,'必须先让原键账本保存判重，才能退出原弹层');
  const wrong=await adapter.readBack(page,{...a,duplicateDetected:true,duplicateId:'0999'});
  assert.equal(wrong.verified,false);assert.notEqual(wrong.absenceVerified,true);assert.equal(await page.locator('#f').isVisible(),true);
  const persisted={...a,duplicateDetected:true,duplicateId:back.duplicateId};
  const checked=await adapter.readBack(page,persisted);assert.equal(checked.verified,false);assert.equal(checked.absenceVerified,true,checked.note);
  assert.equal(checked.duplicateId,'0900');assert.equal(checked.duplicateTask.id,'0900');assert.equal(checked.duplicateTask.params.name,'旧任务');
  await page.evaluate(()=>{const tasks=JSON.parse(sessionStorage.tasks||'[{"id":"0900","name":"旧任务"}]');
    tasks.push({id:'0901',name:'任务甲'});sessionStorage.tasks=JSON.stringify(tasks);});
  const external=await adapter.readBack(page,persisted);assert.equal(external.verified,false);assert.equal(external.createdId,undefined);
  assert.notEqual(external.absenceVerified,true);
  assert.equal(await page.evaluate(()=>sessionStorage.clicks),'1');
});

test('现有溢价任务能经 read-form 获取完整模板，独立回读确证零新增；缺少完整表不提供零新增证明',options,async t=>{
  const page=await browserCase(t),a=intent();
  const {readInSpace}=await import('../support/oceanengine-ad-replicate-egolite/scripts/read-form.mjs');
  const api={listTaskSpaces:async()=>[{id:3,ownership:'agent'}],taskSpace:async()=>({tabs:async()=>[{label:'p1'}],page:()=>page})};
  const read=await readInSpace(api,{spaceId:3,page:'p1',account:a.accountId,projectId:a.projectId,taskId:'0900',level:'premium'});
  assert.equal(read.source.taskId,'0900');assert.equal(read.source.projectId,'0022');
  assert.deepEqual(Object.fromEntries(read.fields.map(f=>[f.key,f.value])),{...params,name:'旧任务'});
  assert.equal(await page.evaluate(()=>sessionStorage.clicks),undefined);
  const absence=await adapter.readBack(page,a);assert.equal(absence.verified,false);assert.equal(absence.observed,null);
  assert.equal(absence.absenceVerified,true);assert.equal(absence.noCreationVerified,true);
  await page.evaluate(()=>{sessionStorage.tasks=JSON.stringify([{id:'0902',name:'其他'}]);});
  const changed=await adapter.readBack(page,a);assert.equal(changed.verified,false);assert.notEqual(changed.absenceVerified,true);
});

test('新建后的首个表单节点被替换，或运营在相同值上接手，后续不得试填、保存或放弃他人草稿',options,async t=>{
  const page=await browserCase(t),a=intent(),current=await adapter.readCurrent(page,a);
  await page.evaluate(()=>document.querySelector('#menu button').addEventListener('click',()=>{
    queueMicrotask(()=>{const f=document.querySelector('#f');f.replaceWith(f.cloneNode(true));});
  },{once:true}));
  const p=await adapter.prepareDraft(page,a,{mode:'commit',current}).catch(e=>({ready:false,note:e.message}));
  assert.equal(p.ready,false);assert.equal(await page.locator('#f textarea').inputValue(),'自动名称');
  await page.reload();const pendingCurrent=await adapter.readCurrent(page,a);
  await page.evaluate(()=>{
    const b=document.querySelector('#menu button'),open=b.onclick;
    b.onclick=()=>{window.finishOpening=()=>open.call(b);};
  });
  const pending=adapter.prepareDraft(page,a,{mode:'commit',current:pendingCurrent}).catch(e=>({ready:false,note:e.message}));
  await page.waitForFunction(()=>typeof window.finishOpening==='function');
  await page.getByPlaceholder('输入项目ID或名称后回车搜索').click();
  await page.evaluate(()=>window.finishOpening());
  assert.equal((await pending).ready,false);assert.equal(await page.locator('#f textarea').inputValue(),'自动名称');
  await page.reload();const r=await adapter.prepareDraft(page,a,{mode:'commit',current:await adapter.readCurrent(page,a)});assert.equal(r.ready,true,r.note);
  await page.locator('#f textarea').click(); // A trusted takeover can leave every setting unchanged.
  const grant={expiresAt:Date.now()+5000,validForMs:5000,pageClock:await page.evaluate(()=>({origin:performance.timeOrigin,start:performance.now()}))};
  assert.equal((await adapter.commitOnce(page,a,r,grant)).clicked,false);assert.equal((await adapter.cancelDraft(page,a,r)).cleaned,false);
  assert.equal(await page.locator('#f').isVisible(),true);assert.equal(await page.evaluate(()=>sessionStorage.clicks),undefined);
});

test('从空地域右栏选择第一项，必须交叉核实左栏勾选和右栏已选；同名可选项不算回读',options,async t=>{
  const page=await browserCase(t),a=intent();
  a.params={...a.params,genders:[],regions:['浙江']};a.paramsDigest=digestOf(a.params);
  const current=await adapter.readCurrent(page,a);
  await page.evaluate(()=>{
    const box=document.createElement('div');box.innerHTML='<div class="left"><h5>项目已选地域</h5><ul><li><label><input type=checkbox id=zj>浙江</label></li></ul></div><div class="right"><h5>调控地域列表</h5><ul id=selectedRegion></ul></div>';
    document.querySelector('[aria-label=调控定向]').append(box);
    document.querySelector('#zj').addEventListener('change',e=>{document.querySelector('#selectedRegion').innerHTML=e.target.checked?'<li>浙江</li>':''});
  });
  const good=await adapter.prepareDraft(page,a,{mode:'draft',current});
  assert.equal(good.ready,true,good.note);assert.equal(await page.locator('#zj').isChecked(),true);
  assert.equal(await page.locator('#selectedRegion').innerText(),'浙江');assert.equal((await adapter.cancelDraft(page,a,good)).cleaned,true);
  const later=await adapter.readCurrent(page,a);
  // The right pane still says Zhejiang; the left now explicitly disagrees.
  const refusal=await adapter.prepareDraft(page,a,{mode:'draft',current:later});
  assert.equal(refusal.ready,false,'不能用左栏未勾选的同名候选、或有残留的右栏，冒充核实');
  assert.equal(await page.evaluate(()=>sessionStorage.clicks),undefined);
});

test('只有本次取消打开的原始放弃确认可点，同名确认被替换须保留现场',options,async t=>{
  const page=await browserCase(t),a=intent();
  for(const replace of [false,true]){
    const p=await adapter.prepareDraft(page,a,{mode:'draft',current:await adapter.readCurrent(page,a)});
    assert.equal(p.ready,true,p.note);
    await page.evaluate(replace=>{
      document.querySelector('#cancel').onclick=()=>{
        const modal=document.createElement('section');modal.className='ovui-modal';modal.setAttribute('role','alertdialog');
        modal.innerHTML='<p>关闭后未保存的设置将不会保留</p><button>确认关闭</button>';document.body.append(modal);
        modal.onclick=()=>{sessionStorage.discards=String(Number(sessionStorage.discards||0)+1);document.querySelector('#f').hidden=true;modal.remove();};
        if(replace)queueMicrotask(()=>{const copy=modal.cloneNode(true);copy.onclick=()=>{sessionStorage.foreignDiscard='1';};modal.replaceWith(copy);});
      };
    },replace);
    const result=await adapter.cancelDraft(page,a,p);
    assert.equal(result.cleaned,!replace,result.note);
    assert.equal(await page.evaluate(()=>sessionStorage.discards),'1');
    assert.equal(await page.evaluate(()=>sessionStorage.foreignDiscard),undefined);
    assert.equal(await page.getByRole('alertdialog').isVisible(),replace);
  }
});

test('绝对出价只在任务设置的元金额列试填，调控规则列中的同价输入不能冒充任务出价',options,async t=>{
  const page=await browserCase(t),a=intent();
  const {rate,budgetFen,...fixed}=a.params;a.params={...fixed,bidMode:'absolute',bidFen:2400,budgetMode:'unlimited'};a.paramsDigest=digestOf(a.params);
  for(const wrongColumn of [false,true]){
    const current=await adapter.readCurrent(page,a);
    await page.evaluate(wrong=>{
      const choice=[...document.querySelectorAll('#f .ovui-radio-item')].find(n=>n.textContent==='按绝对值');
      choice.addEventListener('click',()=>{
        const row=document.querySelector('#f .table-row'),field='<label class="oc-row-input-number"><input id=fixed></label> 元';
        row.children[2].innerHTML=wrong?field:'—';row.children[3].innerHTML=wrong?'—':field;
      },{once:true});
    },wrongColumn);
    const p=await adapter.prepareDraft(page,a,{mode:'draft',current});assert.equal(p.ready,!wrongColumn,p.note);
    if(!wrongColumn){assert.equal(p.preview.taskBidFen,2400);assert.equal(await page.locator('#fixed').inputValue(),'24.00');}
    assert.equal(await page.evaluate(()=>sessionStorage.clicks),undefined);
    if(!wrongColumn){assert.equal((await adapter.cancelDraft(page,a,p)).cleaned,true);await page.reload();}
  }
});
