import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {allowAction} from '../src/dashboard/managed-policy.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {buildPlanEvidence} from '../src/dashboard/plan-evidence.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const minute=60_000, start=Date.parse('2026-12-07T23:56:00+08:00');
const accountId='001', company='orgbravo', sharedId='0009';
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const topics={standard:'STD_BASIC_DATA',marketing:'BASIC_DATA'};
const totals=spendFen=>({spendFen,impressions:20,clicks:2,conversions:0});
const reading=(dailyFen,detailFen=dailyFen)=>({dailyFen,rows:[[sharedId,detailFen]]});

function scene(t,projectIds=[sharedId]) {
  const directory=mkdtempSync(join(tmpdir(),'marketing-reconciliation-'));
  const sid=randomUUID(), end=start+60*minute;
  const f={now:start,readings:{standard:reading(1000),marketing:reading(1000)}};
  const client={
    readReportRange(_id,date,_end,{edition}) {
      const {dailyFen}=f.readings[edition];
      return {days:dailyFen===null?[]:[{date}],totals:totals(dailyFen),dataTopic:topics[edition]};
    },
    readReportDetails({edition,level,page}) {
      const ad=level==='ad', idField=ad?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const {rows,total=rows.length}=ad?f.readings[edition]:{rows:[]};
      return {page,pageSize:20,total,idField,sortField:idField,dataTopic:ad?topics[edition]:'MATERIAL_DATA',
        rows:rows.slice((page-1)*20,page*20).map(([id,fen])=>({id,...totals(fen)}))};
    },
  };
  function open() {
    f.store=openDashboard(directory,{company});
    f.db=f.store.db;
    f.capture=planCapture(f.db,client,()=>{},()=>f.now,{readAdAvailability:()=>({
      source:'oceanengine-browser',accountId,statDate:day.format(f.now),status:'enabled',edition:'standard',id:sharedId,readAt:f.now,
    })});
  }
  open();
  const plan=savePlan(f.db,{id:randomUUID(),accountIds:[accountId],anchor:'离线测试',douyinId:'fixture',
    capturePolicy:'enabledAds',startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString()},start);
  const config={planId:plan.id,accountId,company,planAiMember:true,dualSource:true,managedFrom:start,projectIds};
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','auto',?)")
    .run(sid,JSON.stringify(config),start,start);
  f.evidence=()=>buildPlanEvidence(f.db,plan,f.now);
  f.permission=(spendAlertFen=300,kind='enable')=>allowAction({
    spendAlertFen,objective:'controlAttributedCost',targetCostFen:200,review:{windowSec:60,lagSec:0},
  },f.evidence(),{
    kind,summaryOnly:true,accountId,confirmedAt:start,startsAt:start,endsAt:end,
  },f.now);
  f.tick=async (offset,readings)=>{
    f.now=start+offset*minute;
    Object.assign(f.readings,readings);
    await f.capture.tick();
    const statDate=day.format(f.now);
    const group={status:'ok',statDate,capturedAt:f.now,platformAt:f.now,projects:[]};
    const browser=JSON.stringify({sessionId:sid,planId:plan.id,company,accountId,statDate,collectionStatus:'ok',
      browserEditions:{standard:group,marketing:group}});
    f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')")
      .run(randomUUID(),sid,f.now,browser,browser);
    return f.evidence();
  };
  f.reopen=async()=>{await f.capture.close();f.store.close();open();};
  t.after(async()=>{await f.capture.close();f.store.close();rmSync(directory,{recursive:true,force:true});});
  return f;
}

test('标准版同一单元先增加 400 分时拦住放量，日报追平后警戒线接管',async t=>{
  const f=scene(t);
  await f.tick(0);
  const ahead=await f.tick(1,{marketing:reading(1000,1400)});
  const v=ahead.accounts[0].versions.marketing;
  assert.equal(v.scope.adReportComplete,true);
  assert.equal(ahead.observedSpendFen,0);
  assert.equal(ahead.managedSpendFen,0);
  assert.equal(ahead.fresh,true);
  assert.equal(ahead.versions.standard.complete,true);
  assert.equal(f.permission().code,'coverage');
  assert.equal(ahead.complete,false);
  assert.ok(v.gapCodes.includes('attribution'));
  assert.equal(f.permission(300,'pause').allowed,true);

  await f.reopen();
  assert.equal((await f.tick(2,{marketing:reading(1250,1400)})).complete,false);
  const matched=await f.tick(3,{marketing:reading(1400)});
  assert.equal(matched.observedSpendFen,400);
  assert.equal(matched.complete,true);
  assert.equal(f.permission().code,'spendAlert');
  assert.equal(f.permission(500).allowed,true);
});

test('日报先到账时，两个版别同号对象的反向差额不能相互抵销',async t=>{
  const f=scene(t);
  await f.tick(0);
  const mismatch=await f.tick(1,{standard:reading(1100,1000),marketing:reading(1000,1100)});
  assert.equal(mismatch.observedSpendFen,100);
  for (const edition of Object.keys(topics)) {
    const v=mismatch.accounts[0].versions[edition];
    assert.equal(v.scope.adReportComplete,true);
    assert.ok(v.gapCodes.includes('attribution'),edition);
  }
  assert.equal(f.permission().code,'coverage');
  await f.tick(2,{standard:reading(1100),marketing:reading(1200,1100)});
  assert.equal(f.permission(500).code,'coverage','标准版日报领先时同样暂缓放量');
  const matched=await f.tick(3,{marketing:reading(1200)});
  assert.equal(matched.observedSpendFen,300);
  assert.equal(f.permission(500).allowed,true);
});

test('标准版按整户核对多个单元，智擎版同样的场外项目仍触发归属缺口',async t=>{
  const f=scene(t);
  const breakdown=detailFen=>({dailyFen:1000+detailFen,rows:[[sharedId,1000],['0010',detailFen]]});
  await f.tick(0,{standard:breakdown(0),marketing:breakdown(0)});
  const matched=await f.tick(1,{standard:breakdown(60),marketing:breakdown(60)});
  assert.equal(matched.observedSpendFen,120);
  assert.equal(matched.versions.marketing.complete,true);
  assert.ok(matched.accounts[0].versions.standard.gapCodes.includes('mixed'));
  assert.equal(f.permission().code,'coverage');
});

test('智擎版没有项目观察名单时也须核对金额',async t=>{
  const f=scene(t,[]);
  await f.tick(0);
  const ahead=await f.tick(1,{standard:reading(1000,1040)});
  assert.deepEqual(ahead.accounts[0].versions.standard.gapCodes,['attribution']);
  assert.equal(f.permission().code,'coverage');
  await f.tick(2,{standard:reading(1040)});
  assert.equal(f.permission().allowed,true);
});

test('漏页和跨页重复都不能参与金额核对，同日完整两端仍可恢复',async t=>{
  const rows=[[sharedId,1000],...Array.from({length:20},(_,i)=>[String(100+i),0])];
  for (const badRows of [{rows:rows.slice(0,-1),total:21},{rows:[...rows.slice(0,-1),rows[19]]}]) {
    const f=scene(t);
    await f.tick(0,{marketing:{dailyFen:1000,rows}});
    const gap=await f.tick(1,{marketing:{dailyFen:1100,...badRows}});
    assert.equal(gap.accounts[0].versions.marketing.scope.adReportComplete,false);
    assert.equal(f.permission().code,'coverage');
    await f.reopen();
    const restored=await f.tick(2,{marketing:{dailyFen:1150,rows:[[sharedId,1150],...rows.slice(1)]}});
    assert.equal(restored.observedSpendFen,150);
    assert.equal(f.permission().allowed,true);
  }
});

test('北京时间跨日分段，昨日未核对的差额不能用今天已追平的读数填补',async t=>{
  for (const tail of ['matched','ahead','dailyMissing','adsMissing']) {
    const f=scene(t);
    if (tail==='adsMissing') {
      await f.tick(1);
      await f.tick(2,{marketing:reading(1000,1400)});
      await f.tick(3,{marketing:{...reading(1400),total:2}});
    } else {
      await f.tick(2);
      await f.tick(3,{marketing:tail==='dailyMissing'?reading(null,1400):reading(1000,tail==='ahead'?1400:1000)});
    }
    await f.reopen();
    const first=await f.tick(4,{standard:reading(40),marketing:reading(70)});
    assert.equal(first.complete,false);
    const next=await f.tick(5,{marketing:reading(90)});
    assert.equal(next.observedSpendFen,tail==='adsMissing'?420:20,tail);
    assert.equal(next.versions.standard.complete,true);
    assert.equal(next.versions.marketing.complete,tail==='matched',tail);
    assert.equal(f.permission(500).allowed,tail==='matched',tail);
  }
});

test('标准版新增正额单元若缺同窗起点，不能用已配对单元的等额增量遮住它',async t=>{
  const f=scene(t);
  await f.tick(0);
  const next=await f.tick(1,{marketing:{dailyFen:1050,rows:[[sharedId,1050],['0010',50]]}});
  assert.equal(next.observedSpendFen,50);
  assert.equal(next.accounts[0].versions.marketing.scope.adReportComplete,true);
  assert.equal(f.permission().code,'coverage');
});

test('标准版一个单元回退时，不能抵掉另一个单元的新增消耗',async t=>{
  const f=scene(t);
  const split=(dailyFen,first,second)=>({dailyFen,rows:[[sharedId,first],['0010',second]]});
  await f.tick(0,{marketing:split(1000,600,400)});
  await f.tick(1,{marketing:split(1000,650,350)});
  assert.equal(f.permission().code,'coverage');
  const caughtUp=await f.tick(2,{marketing:split(1050,650,400)});
  assert.equal(caughtUp.observedSpendFen,50);
  assert.equal(f.permission().allowed,true);
});

test('旧存档只有分页元数据时保留日报实测金额，正增量缺乏原始起点不能事后补造',async t=>{
  const f=scene(t);
  await f.tick(0);
  await f.tick(1,{marketing:reading(1050)});
  const metadataOnly={from:start,at:f.now,deltaFen:50,coveredFen:50,anchored:true,valid:true,unknown:false};
  f.db.prepare("UPDATE plan_capture_jobs SET evidence=NULL,summary=json_set(summary,'$.projectUsage.marketing',json(?))")
    .run(JSON.stringify(metadataOnly));
  assert.equal(f.evidence().observedSpendFen,50);
  assert.equal(f.permission().code,'coverage');
  await f.reopen();
  assert.equal((await f.tick(2,{marketing:reading(1070)})).observedSpendFen,70);
  assert.equal(f.permission().code,'coverage');
});

test('升级前只留下首个基线时，仅同户同日的原始单元明细可作为对账起点',async t=>{
  for (const source of ['original','missing','foreign']) {
    const f=scene(t);
    await f.tick(0);
    const metadataOnly={from:start,at:start,deltaFen:0,coveredFen:0,anchored:true,valid:true,unknown:false};
    f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.projectUsage.marketing',json(?))")
      .run(JSON.stringify(metadataOnly));
    if (source==='missing') f.db.exec('UPDATE plan_capture_jobs SET evidence=NULL');
    if (source==='foreign') f.db.exec("UPDATE plan_capture_jobs SET evidence=json_set(evidence,'$.marketing.apiReports.ad.rows[0].accountId','1')");
    await f.reopen();
    const next=await f.tick(1,{marketing:reading(1100)});
    assert.equal(next.observedSpendFen,100);
    assert.equal(f.permission().allowed,source==='original',source);
  }
});

test('旧基线缺明细且日报持平时，下一份有效明细可建立新基线，须等后续可比读数',async t=>{
  const f=scene(t);
  await f.tick(0,{marketing:{...reading(1000),total:2}});
  const anchored=await f.tick(1,{marketing:reading(1000)});
  assert.equal(anchored.observedSpendFen,0);
  assert.equal(f.permission().code,'coverage');
  const compared=await f.tick(2,{marketing:reading(1040)});
  assert.equal(compared.observedSpendFen,40);
  assert.equal(f.permission().allowed,true);
});

test('两版对象基线各自有上限，批次换入零消耗行不会误报为新增消耗',async t=>{
  const f=scene(t);
  for (let i=0;i<4;i++) {
    const version={dailyFen:1000+i,rows:[[sharedId,1000+i],...Array.from({length:99},(_,j)=>[String(1000+i*100+j),0])]};
    await f.tick(i,{standard:version,marketing:version});
  }
  assert.equal(f.evidence().observedSpendFen,6);
  assert.equal(f.permission().allowed,true);
  const counts=f.db.prepare(`SELECT json_array_length(summary,'$.projectUsage.peaks.standard') AS standard,
    json_array_length(summary,'$.projectUsage.peaks.marketing') AS marketing FROM plan_capture_jobs`).get();
  assert.ok(counts.standard>=100 && counts.standard<=200);
  assert.ok(counts.marketing>=100 && counts.marketing<=200);
});
