import assert from 'node:assert/strict';
import test from 'node:test';
import {liveRateTrend} from '../src/dashboard/web/live-wall.mjs';

const midnight=Date.parse('2026-12-03T16:00:00Z'),minute=60_000;
function plan(id) {
  return {id,company:'orgbravo',status:'live',accountIds:['001'],
    startsAt:new Date(midnight-10*minute).toISOString(),endsAt:new Date(midnight+120*minute).toISOString()};
}
function sample(p,from,to,rate) {
  return {...p,aggregationRows:{total:{rateFrom:from,sampledAt:to,spendRateFenPerMinute:rate}},
    wall:{samples:[{at:to}]}};
}
const point=(at,spendRateFenPerMinute)=>({at,spendRateFenPerMinute});

test('大屏按采样时间累积合计速率，保留零、实际间隔和读取中断，刷新去重',()=>{
  const p=plan('rates'),now=midnight+8*minute;
  const first=sample(p,midnight,midnight+minute,0);
  const a=point(midnight+minute,0),b=point(midnight+2*minute,42);
  assert.deepEqual(liveRateTrend(first,now),[a]);
  assert.deepEqual(liveRateTrend(first,now),[a]);
  assert.deepEqual(liveRateTrend(sample(p,a.at,b.at,42),now),[a,b]);
  assert.deepEqual(liveRateTrend(sample(p,a.at,b.at,81),now),[a,point(b.at,81)]);
  const missing=sample(p,null,midnight+3*minute,null);
  assert.deepEqual(liveRateTrend(missing,now),[a,point(b.at,81),point(midnight+3*minute,null)]);
  assert.deepEqual(liveRateTrend(sample(p,midnight+3*minute,now,34),now).at(-1),point(now,34));
  assert.deepEqual(liveRateTrend(first,now).at(-1),point(now,34));
});

test('大屏仅接受排期内同日可核实窗口，跨日和漏轮断线',()=>{
  const p=plan('days'),now=midnight+10*minute;
  assert.deepEqual(liveRateTrend(sample(p,midnight-minute,midnight,40),now),[]);
  assert.deepEqual(liveRateTrend(sample(p,now,now+60,40),now),[]);
  assert.deepEqual(liveRateTrend(sample(p,now,now,0),now),[]);
  const a=point(midnight-minute,12);
  liveRateTrend(sample(p,midnight-2*minute,a.at,12),now);
  const b=point(midnight+minute,40);
  assert.deepEqual(liveRateTrend(sample(p,midnight,b.at,40),now),[a,point(midnight,null),b]);
  const c=point(midnight+4*minute,7);
  assert.deepEqual(liveRateTrend(sample(p,midnight+2*minute,c.at,7),now),[a,point(midnight,null),b,point(midnight+2*minute,null),c]);
});

test('大屏历史按归属、排期、账户范围隔离，任一版失权清空旧曲线',()=>{
  const p=plan('scoped'),now=midnight+minute;
  const sampled=sample(p,midnight,now,12);
  liveRateTrend(sampled,now);
  for (const change of [{company:'orgalpha'},{id:'other'},{accountIds:['002']}]) {
    assert.deepEqual(liveRateTrend({...p,...change},now),[]);
  }
  assert.deepEqual(liveRateTrend({...sampled,scheduledCapture:{accounts:[{accountId:'001',
    editionReports:{marketing:{status:'forbidden'}}}]}},now),[]);
  assert.deepEqual(liveRateTrend(p,now),[]);
});

test('页签刷新恢复有限历史，只在新点时写入，缓存受场次与读数上限约束',async t=>{
  const memory=new Map();let writes=0;
  const previous=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{sessionStorage:{
    setItem(key,value){writes++;memory.set(key,value);},getItem(key){return memory.get(key) ?? null;}}}});
  t.after(()=>previous?Object.defineProperty(globalThis,'window',previous):delete globalThis.window);
  const {liveRateTrend:record}=await import('../src/dashboard/web/live-wall.mjs?initial');
  const p=plan('bounded'),now=midnight+110*minute;
  for (let i=0;i<70;i++) record(sample(p,midnight+i*minute,midnight+(i+1)*minute,i),now);
  const last=sample(p,midnight+69*minute,midnight+70*minute,69);
  const {liveRateTrend:restored}=await import('../src/dashboard/web/live-wall.mjs?reloaded');
  assert.equal(restored(last,now).length,60);
  assert.deepEqual(restored(last,now).at(0),point(midnight+11*minute,10));
  assert.equal(writes,70);
  for (let i=0;i<8;i++) restored({...last,id:'new-'+i},now);
  assert.deepEqual(restored(p,now),[]);
});

test('无关账户或公司的失权不清除本场趋势，本场撤权边界永久移除旧点',()=>{
  const p=plan('cutoff'),now=midnight+4*minute,at=midnight+minute;
  const current=sample(p,midnight,at,12);
  assert.deepEqual(liveRateTrend(current,now),[point(at,12)]);
  for (const foreign of [{accountId:'002',status:'forbidden'},
    {accountId:'001',company:'orgalpha',status:'forbidden'},
    {accountId:'001',editionReports:{marketing:{accountId:'002',status:'forbidden'}}}]) {
    assert.deepEqual(liveRateTrend({...p,scheduledCapture:{accounts:[foreign]}},now),[point(at,12)]);
  }
  assert.deepEqual(liveRateTrend({...p,scheduledCapture:{accounts:[{accountId:'001',authorizationAfter:at}]}},now),[]);
  assert.deepEqual(liveRateTrend(p,now),[]);
  assert.deepEqual(liveRateTrend(current,now),[]);
  assert.deepEqual(liveRateTrend(sample(p,at+minute,now,7),now),[point(now,7)]);
});

test('水位提高后移除起点在撤权前的缓存，同一响应中两端均晚于水位的新速率仍可重建',()=>{
  const cutoff=midnight+minute,now=midnight+4*minute;
  const scope={scheduledCapture:{accounts:[{accountId:'001',authorizationAfter:cutoff}]}};
  for (const recover of [false,true]) {
    const p=plan('overlap-'+recover);
    const old=sample(p,midnight,midnight+2*minute,44);
    assert.deepEqual(liveRateTrend(old,now),[point(midnight+2*minute,44)]);
    const current=recover?sample(p,cutoff+minute,now,0):old;
    const expected=recover?[point(now,0)]:[];
    assert.deepEqual(liveRateTrend({...current,...scope},now),expected);
    assert.deepEqual(liveRateTrend(old,now),expected);
  }
});

test('缺少服务端水位的失权按本户首次观察隔离迟到数据，刷新或重复失权不移动水位',async t=>{
  const memory=new Map(),previous=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{sessionStorage:{
    getItem:key=>memory.get(key),setItem:(key,value)=>memory.set(key,value)}}});
  t.after(()=>previous?Object.defineProperty(globalThis,'window',previous):delete globalThis.window);
  const {liveRateTrend:record}=await import('../src/dashboard/web/live-wall.mjs?deny-first');
  const p={...plan('without-watermark'),accountIds:['001','002']},firstDenied=midnight+3*minute;
  const old=sample(p,midnight+minute,firstDenied,27);
  const denied={...p,scheduledCapture:{accounts:[{accountId:'001',authorizationAfter:midnight},
    {accountId:'002',editionReports:{marketing:{status:'forbidden'}}}]}};
  assert.deepEqual(record(old,firstDenied),[point(firstDenied,27)]);
  assert.deepEqual(record(denied,firstDenied),[]);
  const {liveRateTrend:restored}=await import('../src/dashboard/web/live-wall.mjs?deny-reload');
  assert.deepEqual(restored(old,firstDenied+minute),[]);
  assert.deepEqual(restored(denied,firstDenied+3*minute),[]);
  assert.deepEqual(restored(sample(p,firstDenied,firstDenied+minute,99),firstDenied+3*minute),[]);
  const fresh=sample(p,firstDenied+minute,firstDenied+2*minute,8);
  assert.deepEqual(restored(fresh,firstDenied+3*minute),[point(firstDenied+2*minute,8)]);
  // A fresh receipt ends the first denial. The next un-timestamped denial
  // starts a new fence for the same account.
  assert.deepEqual(restored(denied,firstDenied+4*minute),[]);
  assert.deepEqual(restored(fresh,firstDenied+4*minute),[]);
  // A verified first read also ends the denial before two comparable points exist.
  const readAt=firstDenied+5*minute;
  assert.deepEqual(restored({...p,scheduledCapture:{accounts:[{accountId:'002',status:'ok',readAt}]}},readAt),[]);
  assert.deepEqual(restored(denied,readAt+2*minute),[]);
  assert.deepEqual(restored(sample(p,readAt,readAt+minute,66),readAt+2*minute),[]);
});

test('明确服务端撤权水位不被稍后的重复拒绝轮询推迟',()=>{
  const p=plan('server-watermark'),cutoff=midnight+minute,now=midnight+6*minute;
  const denied={accountId:'001',status:'forbidden'};
  assert.deepEqual(liveRateTrend({...p,scheduledCapture:{accounts:[{...denied,authorizationAfter:cutoff}]}},now),[]);
  assert.deepEqual(liveRateTrend({...p,scheduledCapture:{accounts:[denied]}},now+minute),[]);
  const fresh=sample(p,cutoff+minute,cutoff+2*minute,14);
  assert.deepEqual(liveRateTrend(fresh,now+2*minute),[point(cutoff+2*minute,14)]);
});
