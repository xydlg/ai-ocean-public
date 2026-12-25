import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {readBrowserAvailabilityList} from '../src/dashboard/ad-availability-page.mjs';
import {inventoryDay,normalizeTargetInventory,readInventorySpace,readTargetInventory,retainedTaskProjects} from '../src/dashboard/target-inventory.mjs';
import {taskPageBusyBeforeTurn} from '../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';

const request = {accountId:'000123',statDate:'2026-12-05'};
const start = Date.parse('2026-12-04T16:00:02Z');
const project = id => ({id,name:'项目 '+id});
const task = (id,enabled=true) => ({id,name:'人群 '+id,enabled,status:enabled?'进行中':'未生效'});

test('专用智擎标签接受平台生成的 UUID，逐项核实户号、查询参数和页面路径',async ()=>{
  const accountId='100',spaceName='专用盘点空间',entry={id:9,name:spaceName,ownership:'agent'};
  const base='https://ad.oceanengine.com/ad/web/std/manage?aadvid=100';
  const uuid='12345678-1234-4567-8123-123456789abc';
  const scope=async url=>readInventorySpace({listTaskSpaces:async()=>[entry],taskSpace:async()=>({
    spaceId:9,tabs:async()=>[{label:'p1',openedBy:'agent',url}],page:()=>({}),
  })},{accountId,spaceName,statDate:request.statDate},async()=>true);
  assert.equal(await scope(base+'&uuid='+uuid),true);
  const date='%2522'+request.statDate+'%2522';
  assert.equal(await scope(base+'&st='+date+'&et='+date),true);
  for (const address of [base+'&st='+date,base+'&st='+date+'&et='+date+'&et='+date,
    base+'&st='+date+'&et=%25222026-12-04%2522',base+'&uuid=opaque',base+'&uuid='+uuid+'&uuid='+uuid,base+'&next=other',
    base.replace('aadvid=100','aadvid=200')+'&uuid='+uuid,base.replace('/std/manage','/other')+'&uuid='+uuid]) {
    await assert.rejects(scope(address),/专用标签地址/u);
  }
});

function availabilityFixture(t,{total=1201,size=100,enabled=1201,edition='standard',speed=1}={}) {
  const real=Date.now,clockStart=real();
  t.mock.method(Date,'now',()=>start+(real()-clockStart)*speed);
  const state={page:1,total,enabled,sortKey:'ID',turnDelay:0,missingPage:0};
  const calls=[];
  const readers={[edition]:[
    ()=>{state.page=1;calls.push('首页');},
    ()=>{
      const first=(state.page-1)*size+1;
      const rows=Array.from({length:Math.max(0,Math.min(size,state.total-first+1))},(_,i)=>
        ({id:String(first+i),name:'广告 '+(first+i),enabled:first+i===state.enabled}));
      return {scopeKnown:true,busy:false,pagerKnown:true,page:state.page,size,total:state.total,sortKey:state.sortKey,
        rows:state.page===state.missingPage?[]:rows,hasNext:state.page*size<state.total,empty:state.total===0,
        updated:request.statDate.slice(5)+' 00:00更新'};
    },
    async (_page,_scope,n)=>{
      assert.ok(n===1 || Math.abs(state.page-n)===1);
      state.page=n;
      calls.push('第 '+n+' 页');
      if (state.turnDelay) await delay(state.turnDelay);
    },
  ]};
  return {state,calls,read:(cursor,budgetMs,previousEnabled)=>
    readBrowserAvailabilityList({}, {...request,edition,cursor,previousEnabled},{readers,budgetMs})};
}

test('两版均在下轮续到第 1201 个唯一开启广告，尾页与局部结果不判断全关',async t=>{
  for (const edition of ['standard','marketing']) await t.test(edition,async child=>{
    const f=availabilityFixture(child,{edition});
    const first=await f.read();
    assert.equal(first.rows.length,1200);
    assert.equal(first.rows.some(row=>row.enabled),false);
    assert.equal(first.complete,false);
    assert.equal(first.cursor.page,13);
    assert.equal(first.cursor.edition,edition);
    assert.equal(f.state.page,12);
    const tail=await f.read(first.cursor);
    assert.deepEqual(tail.rows.map(({id,enabled})=>[id,enabled]),[['1201',true]]);
    assert.equal(tail.complete,false);
    assert.equal(tail.cursor,null);
    assert.equal(f.calls.filter(call=>call==='首页').length,1);
  });
});

test('慢页耗尽当轮时间后保留下一页，下轮读取已加载的正确明细',async t=>{
  const f=availabilityFixture(t,{total:3,size:1,enabled:3});
  f.state.turnDelay=900;
  const first=await f.read(undefined,500);
  assert.deepEqual(first.rows.map(row=>row.id),['1']);
  assert.equal(first.cursor.page,2);
  assert.equal(first.complete,false);
  assert.equal(f.state.page,2);
  f.state.turnDelay=0;
  const tail=await f.read(first.cursor);
  assert.deepEqual(tail.rows.map(({id,enabled})=>[id,enabled]),[['2',false],['3',true]]);
  assert.equal(tail.cursor,null);
  assert.equal(tail.complete,false);
  assert.deepEqual(f.calls,['首页','第 2 页','第 3 页']);
});

test('同一页反复缺行时继续翻查，缺行与尾页均不当作本户完整覆盖',async t=>{
  const f=availabilityFixture(t,{total:3,size:1,enabled:3,speed:10});
  f.state.missingPage=2;
  const first=await f.read();
  assert.equal(first.cursor.page,2);
  assert.deepEqual(first.rows.map(row=>row.id),['1']);
  const tail=await f.read(first.cursor);
  assert.deepEqual(tail.rows.map(({id,enabled})=>[id,enabled]),[['3',true]]);
  assert.equal(tail.complete,false);
  assert.equal(tail.cursor,null);
  assert.deepEqual(f.calls,['首页','第 2 页','第 3 页']);
});

test('续查前发现总数变更时从首页重新取得完整证据',async t=>{
  const f=availabilityFixture(t,{total:3,size:1,enabled:3});
  f.state.turnDelay=900;
  const first=await f.read(undefined,500);
  assert.equal(first.cursor.page,2);
  f.state.total=1;
  f.state.turnDelay=0;
  const updated=await f.read(first.cursor);
  assert.deepEqual(updated.rows.map(({id,enabled})=>[id,enabled]),[['1',false]]);
  assert.equal(updated.complete,true);
  assert.equal(updated.cursor,null);
  assert.deepEqual(f.calls,['首页','第 2 页','首页']);
});

test('尾页发现开启后，回到首页前重新翻页确认准确对象，保留实际关闭读数',async t=>{
  const f=availabilityFixture(t);
  const head=await f.read();
  const tail=await f.read(head.cursor);
  const {id,page,readAt}=tail.rows[0];
  const prior={id,page,readAt,edition:'standard'};
  const before=f.calls.length;
  const verified=await f.read(null,undefined,prior);
  assert.deepEqual(f.calls.slice(before,before+3),['第 12 页','第 13 页','首页']);
  assert.equal(verified.rows.find(row=>row.id===id).enabled,true);
  assert.ok(verified.rows.find(row=>row.id===id).readAt>prior.readAt);
  assert.ok(verified.rows.length<=1200);
  const secondTail=await f.read(verified.cursor);
  f.state.enabled=null;
  const stopped=await f.read(secondTail.cursor,undefined,prior);
  assert.equal(stopped.rows.find(row=>row.id===id).enabled,false);
  assert.equal(stopped.complete,false);
});

function fixture(t,{projectPages,byProject={},adjust,deny=[],projectStart=1,readDetail,beforeTaskTurn}) {
  const real = Date.now, clockStart = real();
  // Keep both sides on one Beijing day and shorten waits for intentionally
  // stale pagers. The reader still polls independently changing snapshots.
  let offset=0;
  t.mock.method(Date,'now',() => start+offset+(real()-clockStart)*5);
  let projectPage=projectStart, parent=null, taskPage=1;
  const calls=[],taskCalls=[];
  function view(kind) {
    const pages=kind==='projects'?projectPages:byProject[parent];
    const page=kind==='projects'?projectPage:taskPage;
    const rows=pages[page-1], total=pages.flat().length;
    const model={scopeKnown:true,busy:false,pagerKnown:true,total,page,size:total?pages[0].length:null,
      hasNext:page<pages.length,rows,empty:!total,updated:null,sortKey:'id'};
    return adjust?.({kind,parent,page,model,calls}) ?? model;
  }
  const ops={
    prepareInventoryProjects(page,scope) {
      assert.deepEqual(scope,{accountId:request.accountId,day:request.statDate});
      calls.push('无筛选项目列表');
    },
    inspectInventoryProjects(_page,_scope,options) {
      assert.equal(parent,null);
      assert.deepEqual(options,{switches:true});
      return view('projects');
    },
    turnInventoryProjectPage(_page,_scope,n) {
      assert.ok(n===1 || n===projectPage+1);
      calls.push('项目页 '+n); projectPage=n;
    },
    openTargetTasks(_page,{projectId}) {
      taskCalls.push('打开任务抽屉');
      assert.ok(projectPages[projectPage-1].some(row=>row.id===projectId));
      if (deny.includes(projectId)) throw new Error('该项目无任务报表查看权限。');
      parent=projectId;
      taskPage=byProject[parent].length;
      calls.push('任务列表 '+projectId);
    },
    inspectTargetTasks(_page,{projectId}) {
      taskCalls.push('读任务抽屉');
      assert.equal(parent,projectId);
      return view('tasks');
    },
    turnTargetTaskPage(_page,{projectId},n,expectedPage) {
      taskCalls.push('翻任务页');
      assert.equal(parent,projectId);
      assert.ok(n===1 || n===taskPage+1);
      beforeTaskTurn?.({parent,page:taskPage,target:n,expectedPage});
      calls.push(projectId+' 的任务页 '+n); taskPage=n;
    },
    leaveTargetTasks(_page,{projectId}) {
      taskCalls.push('关闭任务抽屉');
      assert.ok(parent===null || parent===projectId);
      parent=null;
    },
  };
  if (readDetail) ops.readPremiumTaskDetail=(_page,scope,row,options)=>{
    taskCalls.push('读任务详情');
    calls.push('详情 '+row.id);
    return readDetail({scope,row,options,parent,taskPage,calls});
  };
  return {calls,taskCalls,advance(ms){offset+=ms;},async read(options={},page={}) {
    const raw=await readTargetInventory(page,{...request,...options},ops);
    return {raw,point:normalizeTargetInventory(raw,{...request,startedAt:start})};
  }};
}

const audience={regions:['华东'],genders:[],ages:['25–34']};
const settings={pricingMode:'percent',rate:'5.5',parentBidFen:10000,taskBidFen:10550,audience};
const detailOf=({scope,row})=>({accountId:scope.accountId,projectId:scope.projectId,taskId:row.id,
  name:row.name,enabled:row.enabled,status:row.status,...settings});

test('开播前盘点核实无筛选项目列表及每页开关，无需任务抽屉和任务详情',async t=>{
  const f=fixture(t,{projectPages:[[{...project('01'),enabled:true},{...project('02'),enabled:false}],
    [{...project('03'),enabled:true}]],byProject:{'01':[[task('91')]],'02':[[]],'03':[[]]},readDetail:detailOf});
  const {point}=await f.read({openingOnly:true,readPartialDetails:true});
  assert.deepEqual(f.calls,['无筛选项目列表','项目页 2']);
  assert.deepEqual(f.taskCalls,[]);
  assert.equal(point.projectComplete,true);
  assert.equal(point.projectCount,3);
  assert.equal(point.evidence.projectList.pagesRead,2);
  const {listReadAt,rows}=point.projectSwitches;
  assert.deepEqual(rows.map(({id,enabled})=>[id,enabled]),[['01',true],['02',false],['03',true]]);
  assert.ok(point.startedAt<=rows[0].readAt && rows[0].readAt===rows[1].readAt &&
    rows[1].readAt<rows[2].readAt && rows[2].readAt<=listReadAt && listReadAt<=point.readAt);
  assert.equal(point.targetTaskComplete,false);
  assert.equal(point.targetTaskCount,null);
  assert.ok(point.projects.every(row=>row.targetTasks.length===0 && row.targetTaskCount===null));
  assert.equal(retainedTaskProjects(point),null);
});

test('开播前翻页缺行时不发布开关，跨北京时间自然日时拒收整轮',async t=>{
  for (const crossedMidnight of [false,true]) await t.test(crossedMidnight?'跨日':'缺行',async child=>{
    const f=fixture(child,{projectPages:[[{...project('1'),enabled:true}],[{...project('2'),enabled:false}]],
      adjust:({kind,page,model})=>{
        if (kind!=='projects' || page!==2) return model;
        if (!crossedMidnight) return {...model,rows:[]};
        f.advance(24*60*60*1000);
        return model;
      }});
    if (crossedMidnight) await assert.rejects(f.read({openingOnly:true}),/跨越北京时间统计日/u);
    else {
      const {raw,point}=await f.read({openingOnly:true});
      assert.equal(point.projectComplete,false);
      assert.equal(point.projectCount,1);
      assert.equal(raw.projectSwitches,undefined);
      assert.equal(point.projectSwitches,undefined);
    }
    assert.deepEqual(f.calls,['无筛选项目列表','项目页 2']);
    assert.deepEqual(f.taskCalls,[]);
  });
});

test('复用全项目翻页取得开关和每页读取时点，任务缺口不影响已验证项目清单',async t=>{
  const f=fixture(t,{projectPages:[[{...project('01'),enabled:true},{...project('02'),enabled:false}],
    [{...project('03'),enabled:true}]],byProject:{'01':[[]],'02':[[]]},deny:['03'],
    adjust:({kind,page,model,calls})=>kind==='projects' && page===1 && calls.includes('任务列表 01')
      ? {...model,rows:model.rows.map(row=>row.id==='01'?{...row,enabled:false}:row)} : model});
  const {raw,point}=await f.read();
  assert.equal(point.projectComplete,true);
  assert.equal(point.targetTaskComplete,false);
  const {listReadAt,rows}=point.projectSwitches;
  assert.deepEqual(rows.map(({id,enabled})=>[id,enabled]),[['01',null],['02',false],['03',true]]);
  assert.equal(rows[0].readAt,rows[1].readAt);
  assert.ok(raw.startedAt <= rows[0].readAt && rows[0].readAt < rows[2].readAt && rows[2].readAt <= listReadAt);
  assert.ok(listReadAt < point.readAt);
  assert.deepEqual(f.calls.filter(call=>call.startsWith('项目页')),['项目页 2','项目页 1','项目页 2']);
  const badTime={...raw,projectSwitches:{listReadAt,rows:rows.map(row=>({...row,readAt:listReadAt+1}))}};
  assert.equal(normalizeTargetInventory(badTime,{...request,startedAt:start}).projectSwitches,undefined);
});

test('项目第二页缺行时不发布任何开场开关证据',async t=>{
  const f=fixture(t,{projectPages:[[{...project('1'),enabled:true}],[{...project('2'),enabled:true}]],
    byProject:{1:[[]]},adjust:({kind,page,model})=>kind==='projects' && page===2 ? {...model,rows:[]} : model});
  const {raw,point}=await f.read();
  assert.equal(point.projectComplete,false);
  assert.equal(point.projectCount,1);
  assert.equal(raw.projectSwitches,undefined);
  assert.equal(point.projectSwitches,undefined);
});

test('同一项目的开关在分页核实期间变化时只撤回它的开关依据',async t=>{
  let enabled=false;
  const f=fixture(t,{projectPages:[[project('1')]],byProject:{1:[[]]},
    adjust:({kind,model})=>{
      if (kind!=='projects') return model;
      enabled=!enabled;
      return {...model,rows:model.rows.map(row=>({...row,enabled}))};
    }});
  const {point}=await f.read();
  assert.equal(point.complete,true);
  assert.equal(point.projectCount,1);
  assert.deepEqual(point.projectSwitches.rows.map(({id,enabled})=>[id,enabled]),[['1',null]]);
});

test('工作台只补读完整且无父任务冲突的项目详情，整户不完整时保持不可用于调控',async t=>{
  const f=fixture(t,{projectPages:[[project('11'),project('12'),project('13'),project('14')]],
    byProject:{11:[[task('91')]],12:[[task('92')]],13:[[task('92')]]},deny:['14'],readDetail:detailOf});
  const legacy=await f.read();
  assert.ok(legacy.point.projects.every(p=>p.targetTasks.every(task=>task.detail===null)));
  const {point}=await f.read({readPartialDetails:true});
  assert.deepEqual(f.calls.filter(call=>call.startsWith('详情')),['详情 91']);
  assert.equal(point.projects[0].targetTasks[0].detail.rate,'5.5');
  assert.equal(point.projects[1].targetTasks[0].detail,null);
  assert.equal(point.projects[2].targetTasks[0].detail,null);
  assert.equal(point.projects[3].targetTaskCount,null);
  assert.equal(point.complete,false);
  assert.equal(retainedTaskProjects(point),null);
});

test('先盘完全部零消耗项目，再回到同户同父和原任务页；同名任务分别核实，详情失败不改变计数',async t=>{
  const seen=[];
  const same=id=>({...task(id,false),name:'同名',spend:0});
  const f=fixture(t,{projectPages:[[project('010')],[project('020')]],
    byProject:{'010':[[same('007')],[same('008')]],'020':[[same('009')]]},
    readDetail:input=>{
      const {scope,row,parent,taskPage,calls}=input;
      seen.push([scope.accountId,scope.day,parent,taskPage,row.id,calls.includes('任务列表 020')]);
      if (row.id==='008') throw Error('无法读取详情，cookie-secret');
      if (row.id==='009') return {...detailOf(input),pricingMode:'absolute',rate:null,taskBidFen:14500};
      return {...detailOf(input),untrusted:{cookie:'cookie-secret'}};
    }});
  const {raw,point}=await f.read();
  assert.deepEqual(seen,[['000123',request.statDate,'010',1,'007',true],['000123',request.statDate,'010',2,'008',true],
    ['000123',request.statDate,'020',1,'009',true]]);
  assert.equal(point.complete,true);assert.equal(point.unitCount,5);
  assert.equal(point.projects[0].targetTasks[0].enabled,false);
  assert.deepEqual(point.projects[0].targetTasks.map(row=>row.detail),[settings,null]);
  assert.deepEqual(point.projects[1].targetTasks[0].detail,{...settings,pricingMode:'absolute',rate:null,taskBidFen:14500});
  assert.doesNotMatch(JSON.stringify({raw,point}),/cookie-secret/u);
});

test('详情不接受错户、错父、错任务、素材 ID、变动状态、猜测单位或不受限的人群字段',async t=>{
  const invalid=[{accountId:'123'},{projectId:'1'},{taskId:'999'},{taskId:undefined,materialId:'4'},
    {enabled:false},{status:'已结束'},{name:'改名'},{rate:5.5},{rate:'5.5%'},{rate:'05.50'},
    {pricingMode:'absolute'},{parentBidFen:'10000'},{taskBidFen:1.5},{taskBidFen:10549},{audience:null},
    {audience:{...audience,regions:['大'.repeat(9000)]}},{audience:{...audience,arbitrary:'无关详情'}}];
  const {point}=await fixture(t,{projectPages:[[project('001')]],
    byProject:{'001':[invalid.map((_,i)=>task(String(i+1)))]},
    readDetail:input=>({...detailOf(input),...invalid[Number(input.row.id)-1]})}).read();
  assert.equal(point.complete,true);
  assert.deepEqual(point.projects[0].targetTasks.map(row=>row.detail),invalid.map(()=>null));
});

test('补读时同页另有任务替换了原 ID，保留先前实测数量，不把详情挂到旧任务',async t=>{
  const f=fixture(t,{projectPages:[[project('1')]],byProject:{1:[[task('11')]]},
    adjust:({kind,model,calls})=>kind==='tasks' && calls.filter(c=>c==='任务列表 1').length===2
      ? {...model,rows:[task('12')]} : model,readDetail:detailOf});
  const {point}=await f.read();
  assert.equal(point.complete,true);assert.equal(point.targetTaskCount,1);
  assert.equal(point.projects[0].targetTasks[0].detail,null);
  assert.equal(f.calls.some(c=>c.startsWith('详情 ')),false);
  assert.ok(point.evidence.detailScopeIssue);
});

test('同页编辑期间较早读取的任务已被人工改动，退出后不得沿用该任务详情',async t=>{
  const f=fixture(t,{projectPages:[[project('1')]],byProject:{1:[[task('11'),task('12')]]},
    adjust:({kind,model,calls})=>kind==='tasks' && calls.includes('详情 12')
      ? {...model,rows:[task('11',false),task('12')]} : model,readDetail:detailOf});
  const {point}=await f.read();
  assert.equal(point.complete,true);
  assert.deepEqual(point.projects[0].targetTasks.map(row=>row.detail),[null,settings]);
});

test('后页价格回读时任务被替换，只展示已经完成前后核验的第一页价格',async t=>{
  const f=fixture(t,{projectPages:[[project('1')]],byProject:{1:[[task('11')],[task('12')]]},
    adjust:({kind,page,model,calls})=>kind==='tasks' && page===2 && calls.includes('详情 12')
      ? {...model,rows:[task('13')]} : model,readDetail:detailOf});
  const {raw,point}=await f.read({readPartialDetails:true});
  const [first,second]=point.projects[0].targetTasks;
  assert.equal(first.pricing.rate,'5.5');
  assert.equal(raw.projects[0].targetTasks[1].pricing,undefined);
  assert.equal(second.pricing,undefined);
  assert.ok(second.detailIssue);
  assert.ok(point.evidence.detailScopeIssue);
  assert.deepEqual([first.detail,second.detail],[null,null]);
  assert.equal(retainedTaskProjects(point),null);
});

test('读价结束后的列表加载瞬态不丢弃本页已读报价', async t => {
  let checked = 0;
  const f = fixture(t, {projectPages:[[project('1')]], byProject:{1:[[task('11'),task('12')]]},
    adjust: ({kind,model,calls}) => kind === 'tasks' && calls.includes('详情 12') && ++checked === 1
      ? {scopeKnown:false,busy:true,reason:'任务报表正在加载'} : model,
    readDetail: detailOf});
  const {point} = await f.read({readPartialDetails:true});
  assert.equal(point.complete, true);
  assert.equal(point.evidence.detailScopeIssue, undefined);
  assert.deepEqual(point.projects[0].targetTasks.map(row => row.pricing?.rate), ['5.5','5.5']);
  assert.deepEqual(f.calls.filter(call => call.startsWith('详情 ')), ['详情 11','详情 12']);
});

test('读价后持续加载或换页仍保留计数并拒绝本页价格', async t => {
  for (const variant of ['持续加载','换页']) await t.test(variant, async sub => {
    let checked = 0;
    const f = fixture(sub, {projectPages:[[project('1')]], byProject:{1:[[task('11')]]},
      adjust: ({kind,model,calls}) => {
        if (kind !== 'tasks' || !calls.includes('详情 11')) return model;
        if (++checked === 1 || variant === '持续加载') return {scopeKnown:false,busy:true,reason:'任务报表正在加载'};
        return {...model,page:2};
      },
      readDetail: detailOf});
    const {point} = await f.read({readPartialDetails:true});
    assert.ok(checked > 1, variant);
    assert.equal(point.targetTaskCount, 1, variant);
    assert.ok(point.evidence.detailScopeIssue, variant);
    assert.equal(point.projects[0].targetTasks[0].pricing, undefined, variant);
    assert.deepEqual(f.calls.filter(call => call.startsWith('详情 ')), ['详情 11'], variant);
  });
});

test('任务盘点翻页只在加载后核回同页时提交一次导航', async t => {
  for (const variant of ['原页','持续加载','错户','换页']) await t.test(variant, async sub => {
    let attempts = 0, checked = 0;
    const f = fixture(sub, {projectPages:[[project('1')]], byProject:{1:[[task('11')],[task('12')]]},
      beforeTaskTurn: ({expectedPage}) => {
        if (++attempts === 1) throw Object.assign(new Error('任务报表正在加载'),{code:taskPageBusyBeforeTurn});
        if (attempts === 2) assert.deepEqual(expectedPage?.rows.map(row => row.id), ['12']);
      },
      adjust: ({kind,model}) => {
        if (kind !== 'tasks' || attempts !== 1) return model;
        if (++checked === 1 || variant === '持续加载') return {scopeKnown:false,busy:true,reason:'任务报表正在加载'};
        if (variant === '错户') return {scopeKnown:false,blocked:true,reason:'顶栏完整户号不符'};
        return variant === '换页' ? {...model,page:1} : model;
      }});
    const {point} = await f.read();
    assert.ok(checked > 1);
    assert.equal(point.complete, variant === '原页');
    assert.deepEqual(f.calls.filter(call => call.includes('任务页')),
      variant === '原页' ? ['1 的任务页 1','1 的任务页 2'] : []);
    assert.deepEqual(f.calls.filter(call => call.startsWith('任务列表')), ['任务列表 1']);
  });
});

test('任务翻页回执丢失后不重复导航', async t => {
  let requests = 0;
  const f = fixture(t, {projectPages:[[project('1')]], byProject:{1:[[task('11')],[task('12')]]},
    beforeTaskTurn: () => { requests++; throw new Error('翻页结果待核。'); }});
  const {point} = await f.read();
  assert.equal(requests, 1);
  assert.equal(point.complete, false);
  assert.match(point.projects[0].targetTaskEvidence.issue, /翻页结果待核/u);
});

test('报价回读允许成本保障徽标稍后出现，同页真实任务状态变更仍丢弃该项',async t=>{
  const f=fixture(t,{projectPages:[[project('1')]],byProject:{1:[[task('11'),task('12')]]},
    adjust:({kind,model,calls})=>kind==='tasks' && calls.includes('详情 12') ? {...model,
      rows:model.rows.map((row,i)=>({...row,status:i===0?row.status+'\n保':'已暂停\n保'}))} : model,readDetail:detailOf});
  const {point}=await f.read({readPartialDetails:true});
  const [first,second]=point.projects[0].targetTasks;
  assert.equal(first.pricing.rate,'5.5');
  assert.equal(second.pricing,undefined);
  assert.match(second.detailIssue,/任务状态.*已暂停/u);
});

test('补读达到单轮上限时仍保留所有任务 ID，窗口内能连续核对，下一窗口轮换到未读对象',async t=>{
  const rows=Array.from({length:45},(_,n)=>task(String(n+1)));
  const f=fixture(t,{projectPages:[[project('11')]],byProject:{11:[rows]},readDetail:detailOf});
  const observed=async()=>{
    const {point}=await f.read(),tasks=point.projects[0].targetTasks;
    assert.equal(point.targetTaskCount,45);assert.equal(point.complete,true);
    assert.ok(tasks.some(t=>t.detail===null));
    return tasks.filter(t=>t.detail).map(t=>t.id);
  };
  const first=await observed();assert.ok(first.length>0);
  assert.deepEqual(await observed(),first);
  f.advance(360_000);
  assert.equal(new Set([...first,...await observed()]).size,45);
});

test('采集浏览器报价读取全部45项，无人群回执时仅形成只读报价', async t=>{
  const rows=Array.from({length:45},(_,n)=>task(String(n+1)));
  const f=fixture(t,{projectPages:[[project('11')]],byProject:{11:[rows]},readDetail:args=>{
    const {audience,...pricing}=detailOf(args);
    assert.equal(args.options.pricingOnly,true);
    return pricing;
  }});
  const {point}=await f.read({readPartialDetails:true});
  assert.equal(point.projects[0].targetTasks.length,45);
  assert.ok(point.projects[0].targetTasks.every(row=>row.pricing?.rate==='5.5' && row.detail===null));
});

test('读价预算耗尽后从上次任务之后继续，已核实价格保留', async t=>{
  const rows=Array.from({length:5},(_,n)=>task(String(n+1)));
  let last,exhaust=true;
  const storage={evaluate:(_fn,arg)=>{if(Array.isArray(arg)){last=arg[1];return;}return last;}};
  const f=fixture(t,{projectPages:[[project('11')]],byProject:{11:[rows]},readDetail:args=>{
    if(exhaust) {exhaust=false;f.advance(115_000);}
    return detailOf(args);
  }});
  const first=await f.read({readPartialDetails:true},storage);
  assert.equal(last,'1');
  assert.ok(first.point.projects[0].targetTasks.slice(1).every(row=>row.detailIssue?.includes('时限')));
  f.calls.length=0;
  await f.read({readPartialDetails:true},storage);
  assert.equal(f.calls.find(call=>call.startsWith('详情 ')),'详情 2');
});

test('按父项目读遍任务各页，停用仍计入，两项目三任务四素材的投放单元为五',async t=>{
  const p='00012345678901234567', q='123456789012345678';
  const f=fixture(t,{projectStart:2,projectPages:[[project(p)],[project(q)]],
    byProject:{[p]:[[task('00041')],[task('410',false)]],[q]:[[task('42')]]},
    adjust:({model})=>({...model,premiumMaterialCount:4,materialBoostTasks:[1,2,3,4]})});
  const {point}=await f.read();
  assert.equal(point.source,'oceanengine-browser');
  assert.equal(point.edition,'zhiqing');
  assert.equal(point.statDate,inventoryDay(point.readAt));
  assert.ok(Number.isSafeInteger(point.readAt) && point.readAt>=start);
  assert.deepEqual([point.projectCount,point.targetTaskCount,point.unitCount,point.knownUnitCount,point.premiumMaterialCount],
    [2,3,5,5,null]);
  assert.deepEqual([point.projectComplete,point.targetTaskComplete,point.complete],[true,true,true]);
  assert.deepEqual(point.projects.map(row=>[row.id,row.page,row.targetTaskCount,row.targetTaskEvidence.pagesRead]),
    [[p,1,2,2],[q,2,1,1]]);
  assert.deepEqual(point.projects[0].targetTasks[1],{id:'410',projectId:p,page:2,name:'人群 410',status:'未生效',enabled:false});
  assert.equal(point.evidence.projectList.pagesRead,2);
  assert.ok(f.calls.includes('项目页 1') && f.calls.includes(p+' 的任务页 1'));
});

test('任务次页失效和其他父项目无权时保留可核实项目数、已知任务和缺口',async t=>{
  const f=fixture(t,{projectPages:[[project('1'),project('2')]],byProject:{1:[[task('01')],[task('02')]]},deny:['2'],
    adjust:({kind,page,model}) => kind==='tasks' && page===2 ? {...model,total:3} : model});
  const {point}=await f.read();
  assert.deepEqual([point.projectComplete,point.targetTaskComplete,point.projectCount,point.targetTaskCount,
    point.unitCount,point.knownUnitCount],[true,false,2,1,null,3]);
  assert.match(point.projects[0].targetTaskEvidence.issue,/变化|分页/u);
  assert.match(point.projects[1].targetTaskEvidence.issue,/权限/u);
  assert.deepEqual(point.projects.map(row=>row.targetTaskCount),[1,null]);
});

test('分页重复 ID 和不同父项目出现相同任务 ID 留下可回查冲突',async t=>{
  let moved=false;
  const f=fixture(t,{projectPages:[[project('1'),project('2')]],
    byProject:{1:[[task('721')],[task('722')]],2:[[task('721'),task('723')]]},
    adjust:({kind,parent,page,model})=>{
      // The initial last page is sound. Once the reader has seen page 1,
      // the pager advances but the table body keeps showing the same ID.
      if (kind==='tasks' && parent==='1' && page===1) moved=true;
      return kind==='tasks' && parent==='1' && page===2 && moved?{...model,rows:[task('721')]}:model;
    }});
  const {point}=await f.read();
  assert.equal(point.complete,false);
  assert.equal(point.targetTaskCount,1);
  assert.deepEqual(point.projects.map(row=>[row.targetTaskCount,row.targetTaskComplete]),[[null,false],[1,false]]);
  assert.deepEqual(point.evidence.taskParentConflicts,[{taskId:'721',projectIds:['1','2']}]);
  assert.match(point.projects[0].targetTaskEvidence.issue,/重复/u);
});

test('归一化任务只保留当日非负整数分，任务消耗更新不打断盘点',async t=>{
  let spendFen=10;
  const fixtureData=fixture(t,{projectPages:[[project('101')]],byProject:{'101':[[task('001')]]},
    adjust:({kind,model})=>kind==='tasks' ? {...model,rows:model.rows.map(row=>({...row,spendFen:++spendFen}))} : model});
  const {point,raw}=await fixtureData.read();
  assert.equal(point.complete,true);
  assert.ok(point.projects[0].targetTasks[0].spendFen>10);
  const record=raw.projects[0].targetTasks[0];
  for (const [amount,day,expected] of [[10,request.statDate,10],[11,request.statDate,11],
    [0,request.statDate,0],[11,'2026-12-04',undefined],[-1,request.statDate,undefined],
    ['11',request.statDate,undefined],[undefined,request.statDate,undefined]]) {
    Object.assign(record,{spendFen:amount,statDate:day});
    const result=normalizeTargetInventory(raw,{...request,startedAt:start});
    assert.equal(result.complete,true);
    assert.equal(result.projects[0].targetTasks[0].spendFen,expected);
  }
});

test('零项目、零任务与页面不可读分别返回实测零或未知',async t=>{
  await t.test('已核实全户无项目',async t=>{
    const {point}=await fixture(t,{projectPages:[[]]}).read();
    assert.deepEqual([point.projectCount,point.targetTaskCount,point.unitCount,point.complete],[0,0,0,true]);
  });
  await t.test('有项目、任务表证实为空',async t=>{
    const {point}=await fixture(t,{projectPages:[[project('1')]],byProject:{1:[[]]}}).read();
    assert.deepEqual([point.projectCount,point.targetTaskCount,point.unitCount,point.complete],[1,0,1,true]);
  });
  for (const patch of [{scopeKnown:false,reason:'账户、日期或无筛选范围未核实。'},
    {pagerKnown:false,reason:'缺少本表分页。'},{empty:false}]) {
    await t.test(JSON.stringify(patch),async t=>{
      const {point}=await fixture(t,{projectPages:[[]],adjust:({model})=>({...model,...patch})}).read();
      assert.deepEqual([point.projectCount,point.targetTaskCount,point.knownUnitCount,point.complete],[null,null,null,false]);
      assert.ok(point.evidence.issue);
    });
  }
});

test('回执拒绝错户、跨北京日、只有汇总没有明细以及冲突的父项目',async t=>{
  const {raw}=await fixture(t,{projectPages:[[project('01')]],byProject:{'01':[[task('02')]]}}).read();
  const verify=value=>normalizeTargetInventory(value,{...request,startedAt:start});
  assert.throws(()=>verify({...raw,accountId:'123'}),/本户/u);
  for (const patch of [{advertiserId:'123'},{edition:'marketing'},{source:'oceanengine-api'},{timeZone:'UTC'}]) {
    assert.throws(()=>verify({...raw,...patch}));
  }
  const p=raw.projects[0],r=p.targetTasks[0];
  assert.throws(()=>verify({...raw,projects:[{...p,accountId:'123'}]}));
  assert.throws(()=>verify({...raw,projects:[{...p,targetTasks:[{...r,accountId:'123'}]}]}));
  assert.throws(()=>verify({...raw,projects:[{...p,targetTasks:[{...r,materialId:r.id}]}]}));
  assert.throws(()=>verify({...raw,statDate:'2026-12-04'}),/统计日/u);
  assert.throws(()=>normalizeTargetInventory(raw,{...request,startedAt:start},Date.parse('2026-12-05T16:00:00Z')),/统计日/u);
  assert.throws(()=>verify({...raw,projects:[],projectCount:1,targetTaskCount:72}),/分页记录数/u);
  raw.projects[0].targetTasks[0].projectId='1';
  assert.throws(()=>verify(raw),/父项目/u);
});
