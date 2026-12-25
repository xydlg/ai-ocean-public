import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {planDaily} from '../src/dashboard/plan-daily.mjs';
import {deletePlan,savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const minute=60_000;
const totals={spendFen:713,impressions:480,clicks:32,conversions:4};

function fixture(t, start='2026-12-02T01:00:00Z') {
  const root=mkdtempSync(join(tmpdir(),'plan-daily-')), store=openDashboard(root);
  const f={db:store.db,now:Date.parse(start),calls:[],read:()=>totals};
  f.add=(accountIds=['123'],startAt=f.now)=>savePlan(f.db,{
    id:randomUUID(),anchor:'测试主播',douyinId:'test',accountIds,
    startsAt:new Date(startAt).toISOString(), endsAt:new Date(startAt+60*minute).toISOString(),
  });
  f.plan=f.add();
  f.open=()=>planDaily(f.db,(accountId,date,{signal})=>{
    f.calls.push({accountId,date,signal});
    return f.read();
  },()=>f.now);
  f.feed=f.open();
  f.view=(p=f.plan)=>f.feed.enrich([p])[0].daily;
  t.after(async()=>{
    await f.feed.close();
    store.close();
    rmSync(root,{recursive:true,force:true});
  });
  return f;
}

test('仅为明确启用的单户场次取日报，重复启用与并发 tick 合并，不写场次增量或投放操作',async t=>{
  const f=fixture(t), other=f.add(['456']);
  await f.feed.tick();
  assert.equal(f.view(),undefined);
  assert.equal(f.calls.length,0);
  assert.throws(()=>f.feed.toggle(randomUUID(),true),{status:404});
  assert.throws(()=>f.feed.toggle(f.plan.id,'true'));
  for (const plan of [f.add(['123','456']),f.add(['0001']),f.add(['123'],f.now+minute)]) {
    assert.throws(()=>f.feed.toggle(plan.id,true));
  }
  f.feed.toggle(f.plan.id,true);
  const first=f.feed.tick();
  f.feed.toggle(f.plan.id,true);
  assert.throws(()=>f.feed.toggle(other.id,true),{status:409});
  await Promise.all([first,f.feed.tick()]);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].accountId,'123');
  assert.equal(f.calls[0].date,'2026-12-02');
  assert.deepEqual(f.view(),{accountId:'123',date:'2026-12-02',totals,readAt:f.now,status:'ok',enabled:true});
  assert.equal(f.view(other),undefined);
  f.now+=minute-1;
  await f.feed.tick();
  assert.equal(f.calls.length,1);
  f.now++;
  f.read=()=>null;
  await f.feed.tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.view().status,'empty');
  assert.equal(f.view().totals,null);
  for(const table of ['shows','samples','operations']) assert.equal(f.db.prepare('SELECT count(*) n FROM '+table).get().n,0);
});

test('失败保留最近成功值及采集时刻，延长重试间隔，连续三次失败后停止',async t=>{
  const f=fixture(t), at=f.now;
  f.feed.toggle(f.plan.id,true);
  await f.feed.tick();
  f.read=()=>{throw new Error('private-response')};
  for(const n of [1,2,3,4,8]){
    f.now=at+n*minute;
    await f.feed.tick();
    assert.equal(f.calls.length,n===1?2:n<4?3:4);
    assert.deepEqual(f.view(),{accountId:'123',date:'2026-12-02',totals,readAt:at,status:'error',enabled:n<4});
  }
  f.feed.toggle(f.plan.id,true);
  f.read=()=>totals;
  await f.feed.tick();
  assert.equal(f.view().status,'ok');
  assert.equal(f.view().readAt,f.now);
});

test('暂停后立即启用另一户，旧请求的迟到结果不能恢复原户或串入新户',async t=>{
  const f=fixture(t), other=f.add(['456']), pending=Promise.withResolvers();
  f.read=()=>pending.promise;
  f.feed.toggle(f.plan.id,true);
  const first=f.feed.tick();
  try {
    f.feed.toggle(f.plan.id,false);
    f.feed.toggle(f.plan.id,false);
    assert(f.calls[0].signal.aborted);
    f.feed.toggle(other.id,true);
  } finally {pending.resolve(totals)}
  await first;
  assert.equal(f.view().status,'paused');
  assert.equal(f.view().totals,null);
  assert.equal(f.view(other).totals,null);
  f.read=()=>totals;
  await f.feed.tick();
  assert.equal(f.calls[1].accountId,'456');
  assert.equal(f.view(other).status,'ok');
});

test('退出工作进程取消在途读取，恢复遵守预约时刻，排期结束时拒绝迟到结果和再次启用',async t=>{
  const f=fixture(t);
  f.feed.toggle(f.plan.id,true);
  const first=f.feed.tick();
  await f.feed.close();
  await first;
  assert(f.calls[0].signal.aborted);
  assert.equal(f.view().totals,null);
  f.feed=f.open();
  await f.feed.tick();
  assert.equal(f.calls.length,1);
  f.now+=minute;
  await f.feed.tick();
  const at=f.now;
  assert.equal(f.view().status,'ok');
  f.now=Date.parse(f.plan.endsAt)-1;
  f.read=()=>null;
  const last=f.feed.tick();
  f.now++;
  await last;
  assert.equal(f.view().status,'ended');
  assert.equal(f.view().enabled,false);
  assert.equal(f.view().readAt,at);
  assert.deepEqual(f.view().totals,totals);
  await f.feed.tick();
  assert.equal(f.calls.length,3);
  assert.throws(()=>f.feed.toggle(f.plan.id,true));
});

test('删除有在途日报的场次，保留上次读数，另一户可立即启用',async t=>{
  const f=fixture(t), other=f.add(['456']);
  f.feed.toggle(f.plan.id,true);
  await f.feed.tick();
  f.now+=minute;
  const held=Promise.withResolvers();
  f.read=()=>held.promise;
  const pending=f.feed.tick();
  try {
    deletePlan(f.db,f.plan.id,{revision:f.plan.revision});
    f.feed.cancelRead(f.plan.id);
    assert(f.calls.at(-1).signal.aborted);
    f.feed.toggle(other.id,true);
  } finally {held.resolve({...totals,spendFen:999});await pending;}
  assert.equal(f.view().enabled,false);assert.deepEqual(f.view().totals,totals);
  assert.equal(f.view(other).enabled,true);assert.equal(f.view(other).totals,null);
  f.read=()=>totals;await f.feed.tick();
  assert.equal(f.calls.at(-1).accountId,'456');assert.equal(f.view(other).status,'ok');
});

test('按平台时区跨日清空旧值，丢弃跨零点返回的昨日数据',async t=>{
  const f=fixture(t,'2026-12-02T15:58:30Z');
  f.feed.toggle(f.plan.id,true);
  await f.feed.tick();
  assert.equal(f.view().date,'2026-12-02');
  f.now+=minute;
  const beforeMidnight=f.feed.tick();
  f.now+=minute/2;
  await beforeMidnight;
  assert.deepEqual(f.view(),{accountId:'123',date:'2026-12-03',totals:null,status:'loading',readAt:null,enabled:true});
  f.now+=minute/2;
  const today={spendFen:0,impressions:0,clicks:0,conversions:0};
  f.read=()=>today;
  await f.feed.tick();
  assert.deepEqual(f.calls.map(call=>call.date),['2026-12-02','2026-12-02','2026-12-03']);
  assert.equal(f.view().status,'ok');
  assert.deepEqual(f.view().totals,today);
});
