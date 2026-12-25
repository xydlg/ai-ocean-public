import assert from 'node:assert/strict';
import test from 'node:test';
import {readAdActivity,adActivityFreshnessMs} from '../src/dashboard/ad-activity.mjs';

const start=Date.parse('2026-12-04T08:00:00Z'),minute=60_000;
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const accountId='11111111111111111111',ad='90000000000000000001',other='90000000000000000002';
const fields={marketing:'cdp_promotion_id',standard:'cdp_project_id'};
function group(edition,amounts) {
  const rows=amounts.map(([id,spendFen])=>({id,spendFen}));
  return {status:'ok',errors:{},totals:{spendFen:999_999},apiReports:{
    ad:{dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA',idField:fields[edition],
      rows,total:rows.length,sampledRows:rows.length,complete:true},
    material:{rows:[{id:ad,spendFen:999_999}]},
  }};
}
function reports(marketing=[],standard=[]) {return {marketing:group('marketing',marketing),standard:group('standard',standard)};}
function reply({advertiserId,edition,ids},enabled=()=>true) {
  return {source:'oceanengine-api',advertiserId,edition,idField:fields[edition],rows:ids.map(id=>({id,enabled:enabled(id)}))};
}
const client={readAdSwitches:async query=>reply(query)};
const capture=(at,editionReports,previous,options={})=>readAdActivity(options.client ?? client,{accountId,statDate:day.format(at),
  at,clock:()=>at,editionReports,previous,...options});

test('两轮广告明细与开启状态必须同时落在本户、本版本和同一个完整广告 ID 上',async()=>{
  const calls=[];
  const client={readAdSwitches:async(query,{signal})=>{
    assert.equal(query.advertiserId,accountId);assert.ok(signal instanceof AbortSignal);
    calls.push(query);
    return reply(query,id=>query.edition==='standard' && id===ad);
  }};
  const amounts=(a,b,c)=>reports([[ad,a]],[[ad,b],[other,c]]);
  const first=await capture(start,amounts(100,500,5000),null,{client});
  assert.equal(first.status,'unknown');assert.deepEqual(first.evidence,[]);
  const next=await capture(start+minute,amounts(110,500,5020),first.baseline,{client});
  assert.equal(next.status,'inactive','另一版的消耗和已暂停广告的消耗都不能归给开启广告');
  const current=amounts(110,503,5020);current.standard.adReadAt=start+2*minute+100;
  const at=start+2*minute;
  const measured=await capture(at,current,next.baseline,{client,clock:()=>at+150});
  assert.equal(measured.status,'active');
  assert.deepEqual(measured.evidence,[{edition:'standard',id:ad,idField:fields.standard,enabled:true,fromAt:start+minute,
    spendReadAt:at+100,readAt:at+150,fromSpendFen:500,spendFen:503,deltaSpendFen:3}]);
  assert.equal(calls.length,6);
  assert.deepEqual(calls.find(call=>call.edition==='standard').ids,[ad,other]);
});

test('部分明细仍可证明已读单条广告开启且有增量，未读全或开关缺失保留未知',async()=>{
  const first=await capture(start,reports([[ad,10],[other,10]]));
  const partial=reports([[ad,12],[other,18]]);
  Object.assign(partial.marketing.apiReports.ad,{complete:false,total:101,ambiguousIds:[other]});
  const at=start+minute;
  const measured=await capture(at,partial,first.baseline);
  assert.equal(measured.status,'active');assert.deepEqual(measured.evidence.map(r=>r.id),[ad]);
  assert.match(measured.issues.marketing,/未完整/u);
  const switchedPause=await capture(at,partial,first.baseline,{client:{readAdSwitches:query=>reply(query,()=>false)}});
  assert.equal(switchedPause.status,'unknown');
  const missing=await capture(at,reports([[ad,12],[other,10]]),first.baseline,{client:{readAdSwitches:query=>
    ({...reply(query),rows:[{id:other,enabled:true}]})}});
  assert.equal(missing.status,'unknown');assert.match(missing.reason,/开关无法核实/u);
  const duplicate=reports([[ad,12],[ad,22],[other,10]]);
  const observed=await capture(at,duplicate,first.baseline);
  assert.equal(observed.status,'unknown');assert.deepEqual(observed.evidence,[]);
});

test('同日累计值回撤与反弹，包含读取中断或对象暂时离开报告的情况',async()=>{
  for (const gap of ['无','缺报','缺行']) {
    let at=start;
    let point=await capture(at,reports([[ad,100]]));
    if (gap!=='无') {
      at+=minute;
      const frame=gap==='缺行'?reports():{standard:group('standard',[])};
      point=await capture(at,frame,point.baseline);
      assert.equal(point.status,'unknown');
    }
    for (const amount of [80,85,100]) {
      at+=minute;point=await capture(at,reports([[ad,amount]]),point.baseline);
      assert.equal(point.status,'unknown');assert.deepEqual(point.evidence,[]);
    }
    at+=minute;point=await capture(at,reports([[ad,101]]),point.baseline);
    assert.equal(point.status,'active');assert.equal(point.evidence[0].deltaSpendFen,1);
  }
});

test('换户、自然日变化、非递增时间或陈旧基线时，有开启也只能重新建基线',async()=>{
  const same=async at=>capture(at,reports([[ad,5]]));
  const first=await same(start);
  for (const [at,previous] of [[start+minute,{...first.baseline,accountId:'21'}],
    [start+minute,{...first.baseline,source:'browser'}],[start+adActivityFreshnessMs+1,first.baseline],
    [start,first.baseline],[start-1,first.baseline]]) {
    const point=await capture(at,reports([[ad,800]]),previous);
    assert.equal(point.status,'unknown');assert.deepEqual(point.evidence,[]);
  }
  const midnight=Date.parse('2026-12-04T16:00:00Z');
  const yesterday=await same(midnight-minute);
  const after=await capture(midnight,reports([[ad,55]]),yesterday.baseline);
  assert.equal(after.statDate,'2026-12-05');assert.equal(after.status,'unknown');
  const prior=await same(midnight-2*minute);
  const crossing=await capture(midnight-minute,reports([[ad,55]]),prior.baseline,{clock:()=>midnight});
  assert.equal(crossing.status,'unknown');assert.deepEqual(crossing.evidence,[]);
});

test('日报或错层级、错户、错自然日及错版本广告不能提供活动证据',async()=>{
  const first=await capture(start,reports([[ad,10]]));
  for (const mismatch of [{dataTopic:'STD_BASIC_DATA'},{idField:'cdp_project_id'},{level:'material'},
    {source:'other'},{advertiserId:'99'},{startDate:'2026-01-01'},{edition:'standard'}]) {
    const current=reports([[ad,50]]);
    Object.assign(current.marketing.apiReports.ad,mismatch);
    const measured=await capture(start+minute,current,first.baseline);
    assert.equal(measured.status,'unknown');assert.deepEqual(measured.evidence,[]);
  }
  const daily=reports([[ad,10]]);delete daily.marketing.apiReports.ad;
  daily.marketing.totals.spendFen+=100;daily.marketing.apiReports.material.rows[0].spendFen+=100;
  assert.equal((await capture(start+minute,daily,first.baseline)).status,'unknown');
});

test('状态服务未升级、限频、超时及错误或重复状态响应保留缺口',async()=>{
  const first=await capture(start,reports([[ad,0],[other,100]]));
  const run=readAdSwitches=>capture(start+minute,reports([[ad,3],[other,100]]),first.baseline,{client:{readAdSwitches}});
  for (const input of [{status:404,expected:/尚未提供/u},{status:422,expected:/未提供/u},
    {status:429,expected:/限频/u},{status:504,expected:/超时/u}]) {
    const measured=await run(async()=>{throw Object.assign(new Error(),{status:input.status});});
    assert.equal(measured.status,'unknown');assert.match(measured.reason,input.expected);
  }
  for (const wrong of [{advertiserId:'999'},{source:'manual'},{edition:'standard'},{idField:fields.standard},
    {rows:[{id:'99',enabled:true}]},{rows:[{id:ad,enabled:true},{id:ad,enabled:true}]},
    {rows:[{id:ad,enabled:'ENABLE'}]}]) {
    const measured=await run(async query=>({...reply(query),...wrong}));
    assert.equal(measured.status,'unknown');assert.deepEqual(measured.evidence,[]);
  }
  const legacy=await run(undefined);
  assert.equal(legacy.status,'unknown');assert.match(legacy.reason,/未配置/u);
});

test('双版完整空表不请求开关，首轮等待基线，次轮没有符合条件的广告',async()=>{
  const client={readAdSwitches:()=>assert.fail('空广告明细不发开关请求')};
  const first=await capture(start,reports(),null,{client});
  assert.equal(first.status,'unknown');
  assert.equal((await capture(start+minute,reports(),first.baseline,{client})).status,'inactive');
});

test('另一版读取确认较晚时，先前的开关响应也须在可比窗口内',async()=>{
  const first=await capture(start,reports([[ad,10]],[[ad,10]]));
  let now=start+minute;
  const client={readAdSwitches:async query=>{
    if (query.edition==='marketing') {
      await new Promise(resolve=>setImmediate(resolve));
      now=start+adActivityFreshnessMs+1;
    }
    return reply(query);
  }};
  const point=await capture(now,reports([[ad,10]],[[ad,11]]),first.baseline,{client,clock:()=>now});
  assert.equal(point.status,'unknown');assert.match(point.reason,/近期窗口|过期/u);assert.deepEqual(point.evidence,[]);
});

test('认证不明、撤权及主动取消均传播，取消在途另一版本并等待释放',async()=>{
  for (const error of [Object.assign(new Error('权限'),{status:403}),Object.assign(new Error('凭据'),{fatalAuth:true,status:503})]) {
    let cancelled=false;
    const client={readAdSwitches:async(query,{signal})=>{
      if (query.edition==='standard') throw error;
      await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>setImmediate(()=>{cancelled=true;reject(signal.reason);}),{once:true}));
    }};
    await assert.rejects(()=>capture(start,reports([[ad,1]],[[ad,1]]),null,{client}),err=>err===error);
    assert.ok(cancelled);
  }
  const stop=new AbortController();stop.abort();
  await assert.rejects(capture(start,reports([[ad,1]]),null,{signal:stop.signal}),{name:'AbortError'});
});

function largeAccount(total,enabledIndex) {
  const f={round:0,pages:[],switchSizes:[],changePage:null,stableHead:true,enabled:true};
  const id=i=>String(9_000_000_000_000_000_000n+BigInt(i));
  const row=i=>({id:id(i),spendFen:1000+(i===enabledIndex?f.round:0)});
  const client={
    readAdSwitches:async query=>{
      assert.equal(query.edition,'marketing');assert.ok(query.ids.length<=100);
      f.switchSizes.push(query.ids.length);return reply(query,objectId=>f.enabled && objectId===id(enabledIndex));
    },
    readReportDetails:async query=>{
      const {advertiserId,edition,startDate,endDate,level,page}=query;
      f.pages.push(page);
      const offset=(page-1)*20;
      const result={source:'oceanengine-api',advertiserId,edition,startDate,endDate,level,page,pageSize:20,total,
        rows:Array.from({length:Math.min(20,total-offset)},(_,i)=>row(offset+i)),dataTopic:'BASIC_DATA',
        idField:fields.marketing,sortField:fields.marketing};
      return f.changePage?f.changePage(result):result;
    },
  };
  f.tick=async(previous,options={})=>{
    f.pages=[];f.switchSizes=[];
    const frame=reports();
    Object.assign(frame.marketing.apiReports.ad,{rows:Array.from({length:100},(_,i)=>row(i)),total,sampledRows:100,
      complete:false,stablePages:f.stableHead,page:1,pagesRead:5,pageSize:20,sortField:fields.marketing});
    const point=await capture(start+f.round*minute,frame,previous,{client,...options});
    assert.equal(frame.marketing.apiReports.ad.rows.length,100,'扩展行只用于活动核查');
    f.round++;
    return point;
  };
  f.id=id;
  return f;
}

test('唯一开启且有新增消耗的广告在第六页，扩展证据按完整字符串 ID 关联并分批查开关',async()=>{
  const f=largeAccount(113,105);
  const first=await f.tick();assert.deepEqual(f.pages,[6]);assert.equal(first.status,'unknown');
  const next=await f.tick(JSON.parse(JSON.stringify(first.baseline)));
  assert.equal(next.status,'active');assert.equal(next.evidence[0].id,f.id(105));
  assert.deepEqual(f.switchSizes,[100,13]);
  assert.deepEqual(next.coverage.marketing,{total:113,fromPage:6,toPage:6,pagesRead:1,maxQueryablePage:1000,
    sampledRows:113,complete:true});
  const quiet=largeAccount(113,-1);
  const base=await quiet.tick();assert.equal((await quiet.tick(base.baseline)).status,'inactive');
  quiet.stableHead=false;
  assert.equal((await quiet.tick(base.baseline)).status,'unknown','前五页曾变动时不可给出完整阴性');
});

test('325条广告时连续跟踪已活跃的第17页，其余页成对轮转，核实暂停后释放固定页',async()=>{
  const f=largeAccount(325,324);
  const expected=[[6,7,8,9,10],[6,7,8,9,10],[11,12,13,14,15],[11,12,13,14,15],[16,17],[16,17],
    [17,6,7,8,9],[17,6,7,8,9],[17,10,11,12,13],[17,10,11,12,13],[14,15,16,17]];
  let previous;
  for (let round=0;round<expected.length;round++) {
    if (round===9) f.enabled=false;
    const point=await f.tick(previous);
    assert.deepEqual(f.pages,expected[round]);assert.equal(point.coverage.marketing.complete,false);
    assert.ok(point.baseline.editions.marketing.rows.length<=200);
    const active=round>=5 && round<9;
    assert.equal(point.status,active?'active':'unknown');
    if (active) {
      assert.equal(point.evidence[0].id,f.id(324));
      assert.equal(point.evidence[0].fromAt,start+(round-1)*minute);
      assert.equal(point.evidence[0].deltaSpendFen,1);
      assert.equal(point.baseline.editions.marketing.tail.pinnedPage,17);
    } else {
      assert.deepEqual(point.evidence,[]);
      assert.equal(point.baseline.editions.marketing.tail.pinnedPage,undefined);
    }
    previous=JSON.parse(JSON.stringify(point.baseline));
  }
});

test('扩展广告页换户、日期、版别、总数或排序时，页内正例不可使用，跨页重复 ID 也不保留头部副本',async()=>{
  for (const change of [result=>({...result,advertiserId:'999'}),result=>({...result,endDate:'2026-12-03'}),
    result=>({...result,dataTopic:'STD_BASIC_DATA'}),result=>({...result,total:result.total-1}),
    result=>({...result,rows:result.rows.toReversed()})]) {
    const f=largeAccount(113,103),initial=await f.tick();f.changePage=change;
    const next=await f.tick(initial.baseline);
    assert.equal(next.status,'unknown');assert.deepEqual(next.evidence,[]);assert.equal(next.coverage.marketing.complete,false);
  }
  const f=largeAccount(113,3),initial=await f.tick();
  f.changePage=page=>({...page,rows:[{id:f.id(3),spendFen:10},...page.rows.slice(1)]});
  const next=await f.tick(initial.baseline);
  assert.equal(next.status,'unknown');assert.deepEqual(next.evidence,[]);
  assert.ok(!next.baseline.editions.marketing.rows.some(row=>row.id===f.id(3)));
});

test('尾页限频写入独立退避，重启不提前重试，尾页撤权则整轮抛出',async()=>{
  const f=largeAccount(113,105),initial=await f.tick();
  f.changePage=()=>{throw Object.assign(new Error('限频'),{status:429,retryAfter:180});};
  const limited=await f.tick(initial.baseline);
  assert.equal(limited.status,'unknown');assert.match(limited.reason,/限频/u);
  const backoff=await f.tick(JSON.parse(JSON.stringify(limited.baseline)));
  assert.deepEqual(f.pages,[]);assert.match(backoff.reason,/重试/u);
  f.round=4;
  const revoked=Object.assign(new Error('撤权'),{status:403});f.changePage=()=>{throw revoked;};
  await assert.rejects(f.tick(backoff.baseline),error=>error===revoked);
});
