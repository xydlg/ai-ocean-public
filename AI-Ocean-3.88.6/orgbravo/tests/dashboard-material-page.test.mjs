import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {describe, test} from 'node:test';
import {materialPageAdapter as adapter,readMaterialSupplement} from '../support/oceanengine-ad-monitor-egolite-02e/scripts/material-action-page.mjs';
import {managedPageAdapter,managedPageOperation} from '../src/dashboard/platform-managed-page.mjs';

const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (e) { if (process.env.LEGACY_TEST_JSDOM || e.code !== 'MODULE_NOT_FOUND') throw e; }
const accountId='000101', projectId='00000000000000000042', id='900719925474099312345';
const base={accountId,projectId,materialId:id,edition:'standard',kind:'materialSwitch',expectedEnabled:true,targetEnabled:false};
const digest='1'.repeat(64);
const confirmed={...base,source:'confirmed',lastMaterialConfirmed:true,lastMaterialDigest:digest,proposalDigest:digest};
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now());
const manage='https://ad.oceanengine.com/ad/web/std/manage';
const dates=day=>'<input readonly placeholder="请选择开始日期" value="'+day+'"><input readonly placeholder="请选择结束日期" value="'+day+'">';
const video=(key,on=true,extra={})=>({id:key,name:'视频'+key,on,...extra});
const live=(on,extra={})=>({id:null,name:'直播间画面',on,...extra});


function pager(total,size,no,last) {
  let items='';
  for (let n=1;n<=Math.max(1,Math.ceil(total/size));n++) items+='<li data-page="'+n+'" class="ovui-page-turner__item'+(n===no?' ovui-page-turner__item--active':'')+'">'+n+'</li>';
  return '<div class="ovui-pagination"><span class="ovui-page-total">共 '+total+' 条记录</span><label class="ovui-page-select"><input readonly value="'+
    size+' 条/页"></label><ul class="ovui-page-turner">'+items+'<li class="next'+(last?' ovui-page-turner__item--disabled':'')+
    '"><i class="ovui-page-turner__next-icon"></i></li></ul></div>';
}

// The sole external boundary is the controlled browser transport. Each reload
// creates a fresh JSDOM document from the independent platform record. No URL
// is fetched. A navigation shim implements the browser's native Location.reload.
function fixture(t, options={}) {
  const state={rows:[video(id),video('007',false),live(true)],size:10,no:1,screen:'drawer',host:manage,header:accountId,
    date:today,parent:projectId,routeParent:projectId,query:'',chip:'',updated:today.slice(5)+' 00:01更新',projects:[projectId],projectPage:1,projectSize:10,withStatus:true,
    ...options};
  const log=[];
  let dom;
  const url=()=>state.host+(state.screen==='list'?'':'/std-drawer/material/'+state.routeParent+'/1/video')+'?aadvid='+accountId+(state.params||'');
  function switchCell(row,i) {
    if(row.absent) return '<td class="td-switch"></td>';
    return '<td class="td-switch"><div data-auto-id="oc-switch"><div class="ovui-switch'+(row.on?' ovui-switch--checked':'')+
      (row.disabled?' ovui-switch--disabled':'')+'" data-e2e="switch" data-i="'+i+'">'+
      (!row.on||row.conflict?'<i class="ovui-switch__thumb--to-unchecked"></i>':'<i class="ovui-switch__thumb--to-checked"></i>')+'</div></div></td>';
  }
  function materialTable(){
    const ordinary=state.rows.filter(r=>r.id!==null), pinned=state.rows.filter(r=>r.id===null);
    const pages=Math.max(1,Math.ceil(ordinary.length/state.size));
    const rows=[...pinned,...ordinary.slice((state.no-1)*state.size,state.no*state.size)];
    const total=state.total??(ordinary.length+(state.includeLive?pinned.length:0));
    return '<div class="oc-promotion-data-overview-control-bar">'+dates(state.date)+'</div><section class="common-table-root"><button id="std-drawer-add-material-btn">添加素材</button>'+
      '<input placeholder="输入素材名称或ID后回车搜索" value="'+state.query+'">'+(state.chip?'<b class="oc-filter-echo-item">'+state.chip+'</b>':'')+
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">开关</th><th class="ovui-th">素材名称和ID</th><th>消耗(元)</th>'+
      (state.withReason?'<th>停投原因</th>':'')+(state.withStatus?'<th>素材状态</th>':'')+'</tr></thead></table></div>'+
      '<div class="ovui-table__body-wrapper"><table><tbody>'+rows.map(r=>'<tr>'+switchCell(r,state.rows.indexOf(r))+
      '<td><span>'+r.name+'</span>'+(r.id!==null?'\n<span>'+ (r.label??'素材ID：'+r.id)+'</span>':'')+'</td><td>0.00</td>'+
      (state.withReason?'<td>'+(r.reason||'--')+'</td>':'')+(state.withStatus?'<td>'+(r.status??(r.on?'投放中':'已暂停'))+'</td>':'')+'</tr>').join('')+
      '<tr class="ovui-t-summary"><td></td><td>共 '+total+' 项</td><td>0</td>'+(state.withReason?'<td></td>':'')+(state.withStatus?'<td></td>':'')+'</tr></tbody></table></div>'+
      pager(total,state.size,state.no,state.no>=pages)+'</section>';
  }
  function projectList() {
    const p=state.projectPage,z=state.projectSize,all=state.projects;
    return '<div class="oc-promotion-tool-bar">'+dates(state.date)+'</div><section class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索">'+
      '<div class="oc-row-cascader"><input readonly value="不限"></div><div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>'+
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">项目名称</th></tr></thead></table></div>'+
      '<div class="ovui-table__body-wrapper"><table><tbody>'+all.slice((p-1)*z,p*z).map(k=>'<tr><td>项目'+k+
        '\n<div class="oc-promotion-product-adinfo-id-wrap">ID：'+k+'</div><span class="oc-promotion-product-adinfo-more-info-text" data-k="'+k+'">素材</span></td></tr>').join('')+
      '</tbody></table></div>'+pager(all.length,z,p,p>=Math.ceil(all.length/z))+'</section>';
  }
  function html(){
    return '<header class="navigator-ocean-navigator-user-account-info-description-default">ID：'+state.header+'</header>'+
      (state.screen==='list'?projectList():'<div class="oc-promotion-tool-bar">'+state.updated+dates(state.date)+'</div><aside class="ovui-drawer" role="dialog"><span class="tag-text-info__text">项目ID：'+state.parent+
      '</span><div class="ovui-tabs__tab--active"><div data-e2e="project_detail_tab_material"><span class="drawer-tab">素材</span></div></div>'+materialTable()+'</aside>')+
      (state.extra||'');
  }
  function redraw(){dom.window.document.body.innerHTML=html();}
  function createDoc(){
    dom?.window.close();
    dom=new JSDOM(html(),{url:url(),runScripts:'outside-only'});
    const w=dom.window, d=w.document;
    Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent.trim();}});
    w.HTMLElement.prototype.getBoundingClientRect=function(){return this.closest('[hidden]')?{width:0,height:0}:{width:10,height:10};};
    d.addEventListener('click',({target})=>{
      const sw=target.closest('.ovui-switch');
      if (sw) {
        const r=state.rows[Number(sw.dataset.i)]; log.push('开关 '+(r.id??'直播间'));
        if(state.applyLag) {
          w.setTimeout(()=>{r.on=!r.on;redraw();},state.applyLag);
          return;
        }
        if (!state.rejectWrite) r.on=!r.on;
        if (state.optimisticOnly) sw.classList.toggle('ovui-switch--checked');
        else redraw();
      } else if(target.closest('li')) {
        const b=target.closest('li'), list=state.screen==='list', key=list?'projectPage':'no';
        state[key]=b.dataset.page?Number(b.dataset.page):state[key]+1;
        log.push((list?'项目页 ':'素材页 ')+state[key]); redraw();
      } else if(target.matches('.oc-promotion-product-adinfo-more-info-text')) {
        log.push('打开项目 '+target.dataset.k); state.screen='drawer'; state.parent=state.routeParent=target.dataset.k;
        w.history.replaceState({},'',url());redraw();
      } else log.push('意外控件 '+target.textContent);
    });
  }
  function reload(){
    log.push('刷新');state.no=1;createDoc();
    if(state.hydrateLag){
      dom.window.document.body.replaceChildren();
      dom.window.setTimeout(redraw,state.hydrateLag);
    }
  }
  function assign(address){
    assert.equal(address,manage+'?aadvid='+accountId+'&filter=%7B%7D');
    log.push('重入项目表');state.screen='list';state.params='';state.no=1;state.projectPage=1;createDoc();
  }
  createDoc();t.after(()=>dom.window.close());
  const page={url:async()=>dom.window.location.href,reload:async()=>reload(),
    evaluate:async(fn,args)=>{
      const w=dom.window, loc=w.location;
      const address={href:loc.href,origin:loc.origin,pathname:loc.pathname,search:loc.search,hash:loc.hash,reload,assign};
      const run=w.eval('(location => ('+fn.toString()+'))')(address);
      return structuredClone(await run(structuredClone(args)));
    },
    click:async selector=>{
      let nodes;
      const label=selector.match(/:text-is\("(\d+)"\)$/u)?.[1];
      if (label) nodes=[...dom.window.document.querySelectorAll(selector.split(':text-is')[0])].filter(el=>el.textContent===label);
      else nodes=[...dom.window.document.querySelectorAll(selector)];
      assert.equal(nodes.length,1,'翻页控件必须唯一');nodes[0].click();
    }};
  function grant(){const p=dom.window.performance;return {expiresAt:Date.now()+6000,validForMs:6000,pageClock:{origin:p.timeOrigin,start:p.now()}};}
  return {page,state,log,grant,redraw,document:()=>dom.window.document};
}
async function prepare(f,action=base,mode='commit'){
  const a=adapter,current=await a.readCurrent(f.page,action);
  return a.prepareDraft(f.page,action,{mode,current});
}
const toggleLog=f=>f.log.filter(x=>x.startsWith('开关'));
async function noWrite(f, action) {
  try {const p=await prepare(f,action);if(p.ready) assert.equal((await adapter.commitOnce(f.page,action,p,f.grant())).clicked,false);}
  catch (e) { if(e.name==='AssertionError')throw e;assert.match(e.message,/素材|项目|视频|人工|输入|开关|许可|筛选|搜索|智擎/u); }
  assert.deepEqual(toggleLog(f),[]);
}

describe('智擎素材开关（离线 DOM）',{skip:!JSDOM && '设置 LEGACY_TEST_JSDOM 可验证内存页面'},()=>{
  test('零消耗的唯一视频和固定直播画面都参与影响判断，独立刷新以平台实测值结案',async t=>{
    const a=adapter,f=fixture(t);
    const read=await a.readCurrent(f.page,base);
    assert.deepEqual([read.projectId,read.materialId,read.observed,read.enabledCount],[projectId,id,true,2]);
    const d=await a.prepareDraft(f.page,base,{mode:'draft',current:read});
    assert.ok(d.ready); assert.deepEqual(toggleLog(f),[]);
    assert.equal((await a.commitOnce(f.page,base,d,f.grant())).clicked,false);
    assert.equal((await a.cancelDraft(f.page,base,d)).cleaned,true);
    const p=await prepare(f);
    assert.ok(p.ready);assert.equal((await a.commitOnce(f.page,base,p,f.grant())).clicked,true);
    assert.equal((await a.commitOnce(f.page,base,p,f.grant())).clicked,false);
    const back=await a.readBack(f.page,base);
    assert.deepEqual([back.observed,back.verified],[false,true]);
    assert.deepEqual(f.log,['开关 '+id,'刷新']);
  });
  test('不把乐观成功提示或旧文档当作刷新回读',async t=>{
    const a=adapter,f=fixture(t,{rejectWrite:true,optimisticOnly:true});
    const p=await prepare(f);assert.equal((await a.commitOnce(f.page,base,p,f.grant())).clicked,true);
    const back=await a.readBack(f.page,base);
    assert.deepEqual([back.observed,back.verified],[true,false]);
    assert.equal(f.log.filter(x=>x==='刷新').length,1);
  });
  test('异步保存时先等待同一行回显，避免立即刷新打断提交，结案仍取新文档',async t=>{
    const f=fixture(t,{applyLag:150});
    const p=await prepare(f);
    assert.equal((await adapter.commitOnce(f.page,base,p,f.grant())).clicked,true);
    assert.equal((await adapter.readBack(f.page,base)).verified,true);
    assert.deepEqual(f.log,['开关 '+id,'刷新']);
  });
  test('项目与素材均可翻页，固定直播间重复出现时只计一次，定位到同页可投见证',async t=>{
    const a=adapter,f=fixture(t,{screen:'list',projects:['31',projectId],projectSize:1,size:1,
      rows:[video('32',false),video(id),live(true)],includeLive:true});
    const r=await a.readCurrent(f.page,base);
    assert.deepEqual([r.observed,r.enabledCount],[true,2]);
    const p=await a.prepareDraft(f.page,base,{mode:'commit',current:r});
    assert.ok(p.ready);assert.equal((await a.commitOnce(f.page,base,p,f.grant())).clicked,true);
    assert.ok(f.log.includes('项目页 2')&&f.log.includes('素材页 2'));assert.deepEqual(toggleLog(f),['开关 '+id]);
  });
  test('最后可投素材只接受同摘要逐笔专门确认，自动来源永不放行',async t=>{
    for(const action of [base,{...confirmed,source:'auto'},{...confirmed,lastMaterialConfirmed:false},
      {...confirmed,proposalDigest:'2'.repeat(64)},{...confirmed,lastMaterialDigest:''}]){
      const f=fixture(t,{rows:[video(id),live(false)]}); await noWrite(f,action);
    }
    const f=fixture(t,{rows:[video(id),live(false)]});const p=await prepare(f,confirmed);
    assert.ok(p.ready);assert.equal(p.preview.enabledCount,1);
    assert.equal((await adapter.commitOnce(f.page,confirmed,p,f.grant())).clicked,true);
  });
  test('准备后同页唯一见证暂停、标记冲突或翻页时，不以旧盘点为提交依据',async t=>{
    for(const change of ['暂停','未知','换页']){
      const f=fixture(t,{rows:[video(id),video('2')]});const p=await prepare(f);
      assert.ok(p.ready);
      const {document}=f,sibling=document().querySelector('[data-i="1"]');
      if(change==='暂停'){sibling.classList.remove('ovui-switch--checked');sibling.firstChild.className='ovui-switch__thumb--to-unchecked';}
      if(change==='未知')sibling.classList.add('ovui-switch--disabled');
      if(change==='换页')document().querySelector('.ovui-page-turner__item--active').textContent='2';
      assert.equal((await adapter.commitOnce(f.page,base,p,f.grant())).clicked,false);
      assert.deepEqual(toggleLog(f),[]);
    }
    const f=fixture(t,{size:1,rows:[video(id),video('222')]});
    assert.equal((await adapter.readCurrent(f.page,base)).enabledCount,2);
    await noWrite(f,base);
  });
  test('含糊的直播间和视频开关不会算作已停，单看入选素材或已知行数不足不能判断最后一条',async t=>{
    for(const adjacent of [live(true,{disabled:true}),video('078',true,{absent:true}),video('3',true,{conflict:true})]){
      const f=fixture(t,{rows:[video(id),adjacent]});
      const v=await adapter.readCurrent(f.page,base);assert.equal(v.enabledCount,null);
      await noWrite(f,confirmed);
    }
    await noWrite(fixture(t,{total:7}),confirmed);
    await noWrite(fixture(t,{rows:[video(id),live(false),live(false)]}),confirmed);
    await noWrite(fixture(t,{rows:[video(id),video('8',true,{name:'视频'+id})]}),confirmed);
  });
  test('素材状态明确不可投时不充当同页见证',async t=>{
    const f=fixture(t,{rows:[video(id,true,{status:'投放中'}),video('2',true,{status:'审核不通过'})],withStatus:true});
    await noWrite(f,base);
  });
  test('恢复必须有本对象已核实的停投原因，临提交原因变化时保持关闭',async t=>{
    const resume={...base,expectedEnabled:false,targetEnabled:true,assetEvidence:{stopReason:'运营暂停核素材'}};
    const options={rows:[video(id,false,{reason:'运营暂停核素材'})],withReason:true};
    await noWrite(fixture(t,options),{...resume,assetEvidence:{}});
    const f=fixture(t,options),p=await prepare(f,resume);assert.ok(p.ready);
    f.document().querySelector('tbody tr:first-child td:nth-child(4)').textContent='平台限制';
    assert.equal((await adapter.commitOnce(f.page,resume,p,f.grant())).clicked,false);assert.deepEqual(toggleLog(f),[]);
    const safe=fixture(t,options),yes=await prepare(safe,resume);assert.ok(yes.ready);
    assert.equal((await adapter.commitOnce(safe.page,resume,yes,safe.grant())).clicked,true);
  });
  test('缺失资格、仅开关已启用、停投限制和状态冲突都不能证明另一条可投，补证与两种准备模式一致',async t=>{
    for (const options of [
      {withStatus:false,rows:[video(id),video('9')]},
      {rows:[video(id),video('9',true,{status:'已启用'})]},
      {rows:[video(id),video('9',true,{status:'审核通过'})]},
      {rows:[video(id),live(true,{status:'--'})]},
      {rows:[video(id),live(true,{status:'开播待核'})]},
      {rows:[video(id),video('9',false,{status:'投放中'})]},
      {withReason:true,rows:[video(id),video('9',true,{status:'可投放',reason:'审核不通过'})]},
      {withReason:true,rows:[video(id),live(true,{status:'投放中',reason:'直播间不可投放'})]},
    ]) {
      const f=fixture(t,options),current=await adapter.readCurrent(f.page,confirmed);
      assert.deepEqual([current.enabledCount,current.lastMaterial],[null,null]);
      const extra=await readMaterialSupplement(f.page,base);
      assert.deepEqual([extra.enabledCount,extra.lastMaterial],[null,null]);
      for (const mode of ['draft','commit']) {
        const p=await adapter.prepareDraft(f.page,confirmed,{mode,current});
        assert.deepEqual([p.ready,p.preview.enabledCount,p.preview.lastMaterial],[false,null,null]);
        assert.match(p.note,/人工|待核/u);
      }
      assert.deepEqual(toggleLog(f),[]);
    }
  });
  test('最终许可返回前若直播画面出现停投限制，已准备动作和同摘要再次准备均不得点击',async t=>{
    const f=fixture(t,{withReason:true,rows:[video(id),live(true,{status:'可投放'})]});
    const p=await prepare(f,confirmed);assert.ok(p.ready);
    assert.deepEqual([p.preview.enabledCount,p.preview.lastMaterial],[2,false]);
    const pinned=f.document().querySelector('[data-i="1"]').closest('tr');
    assert.equal(pinned.cells[1].textContent,'直播间画面');
    pinned.cells[3].textContent='审核不通过';
    assert.equal((await adapter.commitOnce(f.page,confirmed,p,f.grant())).clicked,false);
    await noWrite(f,confirmed);
  });
  test('户号、父项目、日期、视频 ID 和筛选范围均须可唯一核实，不碰搜索或人工草稿',async t=>{
    for(const opts of [{header:'101'},{parent:'42'},{routeParent:'42'},{date:'1999-01-01'},
      {params:'&aadvid='+accountId},{params:'&filter=%7B%22limit%22%3A10%7D'},
      {rows:[video(id),video(id)]},{rows:[video(id,true,{label:'任务ID：'+id})]},
      {query:'人手正在查'},{chip:'仅入选素材'},{extra:'<div role="dialog"><input value="输入了一半"></div>'},
      {extra:'<div class="ovui-modal"><textarea>人工编辑</textarea></div>'}]){
      const f=fixture(t,opts);await noWrite(f,confirmed);
      await assert.rejects(adapter.readBack(f.page,base));assert.deepEqual(toggleLog(f),[]);
      if(opts.extra||opts.query||opts.header||opts.parent||opts.routeParent) assert.ok(!f.log.includes('刷新'));
    }
    for(const invalid of [{materialId:'live'},{taskId:id},{materialId:Number(id)},{kind:'premiumSwitch'},{edition:'marketing'},
      {targetEnabled:'off'},{direction:'enable'}]) await noWrite(fixture(t),{...base,...invalid});
  });
  test('同户采集结束后只从无编辑的已核实视频抽屉重进完整项目表，拒绝抢占人工输入',async t=>{
    const params='&filter='+encodeURIComponent(JSON.stringify({stat_cost:{type:4,value:['0.1']}}));
    const options={routeParent:'441',parent:'441',params};
    const f=fixture(t,options);
    assert.equal((await adapter.readCurrent(f.page,base)).observed,true);
    assert.deepEqual(f.log,['重入项目表','打开项目 '+projectId]);
    for(const patch of [{query:'保留我的搜索'},{extra:'<textarea>保留原稿</textarea>'},{header:'100'},{date:'2000-03-04'}]){
      const old=fixture(t,{...options,...patch});
      await assert.rejects(adapter.readCurrent(old.page,base));assert.deepEqual(old.log,[]);
    }
  });
  test('按 ID 补证只返回本对象及唯一实测更新时间，无时间、重复时间或跨日时不补证',async t=>{
    const a={kind:'materialSwitch',edition:'standard',accountId,projectId,materialId:id};
    const f=fixture(t,{rows:[video(id,false,{status:'停投原因：运营暂停'})],withStatus:true});
    const observed=await readMaterialSupplement(f.page,a);
    assert.deepEqual([observed.accountId,observed.projectId,observed.materialId,observed.name,observed.observed,observed.stopReason,
      observed.enabledCount,observed.day,observed.platformTime],[accountId,projectId,id,'视频'+id,false,'运营暂停',0,today,today.slice(5)+' 00:01更新']);
    assert.deepEqual(f.log,[]);
    for(const updated of ['',today.slice(5)+' 00:01更新 '+today.slice(5)+' 00:02更新','00-00 00:01更新']){
      const bad=fixture(t,{updated});await assert.rejects(readMaterialSupplement(bad.page,a),/时间|时点/u);
      assert.deepEqual(bad.log,[]);
    }
  });
  test('实际托管桥经固定模块分派，试填无许可，逐笔只点一次，新文档延迟渲染后独立核实',async t=>{
    const a=await managedPageAdapter('materialSwitch'), f=fixture(t,{hydrateLag:100});
    let permits=0;
    const ask=async ({observed})=>{
      assert.equal(observed,true);permits++;
      return {expiresAt:Date.now()+6000,validForMs:6000};
    };
    const run=operation=>managedPageOperation(f.page,operation,base,a,ask);
    const draft=await run('managedDraft');
    assert.equal(draft.status,'draft');assert.equal(draft.preview.enabledCount,2);
    assert.equal(permits,0);assert.deepEqual(f.log,[]);
    assert.equal((await run('managedCommit')).clicked,true);
    const back=await run('managedReadback');
    assert.deepEqual([back.observed,back.verified,permits],[false,true,1]);
    assert.deepEqual(f.log,['开关 '+id,'刷新']);
  });
  test('当前名称和停投原因须与证据一致；无页面原因只可引用已核实收据，平台限制不得恢复',async t=>{
    const resume={...base,expectedEnabled:false,targetEnabled:true,assetEvidence:{stopReason:'运营暂停'}};
    const receipt={...resume,assetEvidence:{...resume.assetEvidence,stopReceiptId:'receipt-1'}};
    await noWrite(fixture(t),{...base,assetEvidence:{name:'已改名'}});
    await noWrite(fixture(t,{rows:[video(id,false)]}),resume);
    await noWrite(fixture(t,{rows:[video(id,false,{status:'停投原因：用户另行关闭'})],withStatus:true}),resume);
    await noWrite(fixture(t,{rows:[video(id,false,{status:'审核不通过'})],withStatus:true}),receipt);
    const f=fixture(t,{rows:[video(id,false)]});
    const p=await prepare(f,receipt);assert.equal(p.ready,true);
    assert.equal((await adapter.commitOnce(f.page,receipt,p,f.grant())).clicked,true);
  });
  test('嵌套他行开关与冲突标记不能代替本行开关，项目日期不一致时不刷新',async t=>{
    const nested=fixture(t);
    const wrapper=nested.document().querySelector('td.td-switch');
    wrapper.innerHTML='<table><tbody><tr><td class="td-switch">'+wrapper.innerHTML+'</td></tr></tbody></table>';
    await noWrite(nested,base);
    const conflict=fixture(t);
    conflict.document().querySelector('[data-i="0"]').setAttribute('aria-checked','false');
    await noWrite(conflict,base);
    const stale=fixture(t);
    stale.document().querySelector('.oc-promotion-tool-bar input').value='1999-01-01';
    await assert.rejects(adapter.readBack(stale.page,base),/日期/u);
    assert.deepEqual(stale.log,[]);
  });
  test('同一 DOM 回合检验双时钟、原控件与人工改动，时钟无效或控件已替换时不点击',async t=>{
    for(const reason of ['超时','单调时钟超时','负差','不同文档','无限','换开关','人工操作','人工输入']){
      const f=fixture(t),p=await prepare(f),g=f.grant();assert.ok(p.ready);
      const sw=f.document().querySelector('[data-i="0"]');
      if(reason==='超时')g.expiresAt=Date.now()-1;
      if(reason==='单调时钟超时'){g.validForMs=1;g.pageClock.start=0;}
      if(reason==='负差')g.pageClock.start+=10_000;
      if(reason==='不同文档')g.pageClock.origin-=1;
      if(reason==='无限')g.validForMs=Number.POSITIVE_INFINITY;
      if(reason==='换开关')sw.replaceWith(sw.cloneNode(true));
      if(reason==='人工操作'){sw.classList.remove('ovui-switch--checked');sw.firstChild.className='ovui-switch__thumb--to-unchecked';}
      if(reason==='人工输入')f.document().querySelector('input[placeholder="输入素材名称或ID后回车搜索"]').value='保留';
      assert.equal((await adapter.commitOnce(f.page,base,p,g)).clicked,false);
      assert.deepEqual(toggleLog(f),[]);
    }
  });
});
