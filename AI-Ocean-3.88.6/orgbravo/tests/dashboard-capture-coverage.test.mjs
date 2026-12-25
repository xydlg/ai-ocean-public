import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {allowAction} from '../src/dashboard/managed-policy.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {attachPlanEvidence,buildPlanEvidence} from '../src/dashboard/plan-evidence.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const start=Date.parse('2026-12-07T21:00:00+08:00'),minute=60_000,accountId='001',company='orgbravo';
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const totals=spendFen=>({spendFen,impressions:10,clicks:1,conversions:0});
const topic={standard:'STD_BASIC_DATA',marketing:'BASIC_DATA'};
const split=(inside,outside)=>[['0009',inside],['0999',outside]];
const duplicate=[['0009',1000],['0009',1000]];

function scene(t) {
  const root=mkdtempSync(join(tmpdir(),'capture-coverage-')),sid=randomUUID();
  const f={now:start,marketing:[0,[]]};
  const client={
    readReportRange(_id,date,_end,{edition}) {
      const [amount]=f[edition];
      return {days:amount===null?[]:[{date}],dataTopic:topic[edition],totals:totals(amount)};
    },
    readReportDetails({edition,level,page}) {
      const ad=level==='ad',idField=ad?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const rows=ad?f[edition][1].map(([id,fen])=>({id,...totals(fen)})):[];
      return {page,pageSize:20,total:rows.length,rows:rows.slice((page-1)*20,page*20),idField,sortField:idField,
        dataTopic:ad?topic[edition]:'MATERIAL_DATA'};
    },
  };
  function open() {
    f.store=openDashboard(root,{company});f.db=f.store.db;
    f.capture=planCapture(f.db,client,()=>{},()=>f.now,{readAdAvailability:()=>({
      source:'oceanengine-browser',accountId,statDate:day.format(f.now),status:'enabled',edition:'standard',id:'0009',readAt:f.now
    })});
  }
  open();
  f.plan=savePlan(f.db,{id:randomUUID(),accountIds:[accountId],anchor:'离线归属',douyinId:'fixture',capturePolicy:'enabledAds',
    startsAt:new Date(start+minute).toISOString(),endsAt:new Date(start+6*60*minute).toISOString()},start);
  f.reopen=async()=>{await f.capture.close();f.store.close();open();};
  f.manage=(from=start,projectIds=['0009'],observedProjectIds)=>{
    const config={planId:f.plan.id,accountId,company,planAiMember:true,dualSource:true,managedFrom:from,projectIds,observedProjectIds};
    f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','auto',?)")
      .run(sid,JSON.stringify(config),from,from);
  };
  f.observe=ids=>f.db.prepare("UPDATE shows SET config=json_set(config,'$.observedProjectIds',json(?)) WHERE id=?")
    .run(JSON.stringify(ids),sid);
  f.read=()=>buildPlanEvidence(f.db,f.plan,f.now);
  f.tick=async (i,amount,rows)=>{
    f.now=start+i*minute;f.standard=[amount,rows];await f.capture.tick();
    if (f.db.prepare('SELECT 1 FROM shows WHERE id=?').get(sid)) {
      const statDate=day.format(f.now),group={status:'ok',statDate,capturedAt:f.now,platformAt:f.now,projects:[]};
      const raw=JSON.stringify({sessionId:sid,planId:f.plan.id,company,accountId,statDate,collectionStatus:'ok',
        browserEditions:{standard:group,marketing:group}});
      f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')")
        .run(randomUUID(),sid,f.now,raw,raw);
    }
    return f.read();
  };
  f.permission=kind=>allowAction({objective:'controlAttributedCost',targetCostFen:200,review:{windowSec:60,lagSec:0}},
    f.read(),{kind,summaryOnly:true,accountId,confirmedAt:start,startsAt:start,endsAt:start+6*60*minute},f.now);
  t.after(async()=>{await f.capture.close();f.store.close();rmSync(root,{recursive:true,force:true});});
  return f;
}

test('日报早于首份完整明细，恢复后仍保留真实金额和历史缺口，整场禁放量但不扩大暂停限制',async t=>{
  const f=scene(t);f.manage();
  const first=await f.tick(0,1000,duplicate);
  assert.equal(first.accounts[0].versions.standard.scope.adReportComplete,false);
  const next=await f.tick(1,1200,split(1000,200));
  assert.equal(next.observedSpendFen,200);
  assert.equal(next.managedSpendFen,200);
  assert.equal(next.fresh,true);
  assert.equal(next.accounts[0].versions.standard.scope.adReportComplete,true);
  assert.equal(next.complete,false);
  assert.ok(next.accounts[0].versions.standard.gapCodes.includes('attribution'));
  assert.equal(next.versions.marketing.complete,true);
  await f.reopen();
  await f.tick(2,1300,split(1100,200));
  assert.equal(f.permission('enable').code,'coverage');
  assert.equal(f.permission('pause').allowed,true);
  const [list]=attachPlanEvidence(f.db,[f.plan],f.now);
  assert.equal(list.evidence.complete,false);
  const frame=f.capture.latestApi({company,planId:f.plan.id,accountId},f.now,{withObservation:true});
  assert.ok(frame.accountObservation.versions.standard.gapCodes.includes('attribution'));
});

test('首份完整明细到达时同日未新增，之后可正常归属；中间缺报可用同日完整两端核实',async t=>{
  const f=scene(t);f.manage();
  await f.tick(0,1000,duplicate);
  const baseline=await f.tick(1,1000,split(800,200));
  assert.equal(baseline.accounts[0].versions.standard.scope.adReportComplete,true);
  assert.equal(baseline.complete,false,'首份完整明细只建立基线');
  assert.equal((await f.tick(2,1010,duplicate)).complete,false);
  await f.reopen();
  const restored=await f.tick(3,1020,split(820,200));
  assert.equal(restored.complete,true);
  assert.equal(restored.observedSpendFen,20);
  assert.equal(f.permission('enable').allowed,true);
  await f.tick(4,1040,duplicate);
  const mixed=await f.tick(5,1050,split(830,220));
  assert.ok(mixed.accounts[0].versions.standard.gapCodes.includes('mixed'));
  f.observe(['0009','0999']);
  assert.equal((await f.tick(6,1060,split(840,220))).complete,false,'补授权不能追认已知场外支出');
});

test('日报首笔之前的广告变动不计入本场，接管前缺失的正增量不能被接管基线覆盖',async t=>{
  const f=scene(t);
  await f.tick(0,null,split(800,100));
  await f.tick(1,1000,split(800,200));
  f.manage(start+2*minute);
  await f.tick(2,1010,split(810,200));
  const clean=await f.tick(3,1020,split(820,200));
  assert.equal(clean.accounts[0].versions.standard.from,start+minute);
  assert.equal(clean.complete,true);
  const g=scene(t);
  await g.tick(0,1000,duplicate);
  await g.tick(1,1100,split(900,200));
  g.manage(start+2*minute);
  await g.tick(2,1150,split(950,200));
  const gap=await g.tick(3,1170,split(970,200));
  assert.deepEqual([gap.observedSpendFen,gap.managedSpendFen],[170,20]);
  assert.equal(gap.complete,false);
});

test('接管前的场外增量也须核对，新增动作父项目属于观察清单，缩小清单后立即复核',async t=>{
  const f=scene(t);
  await f.tick(0,1000,split(800,200));
  await f.tick(1,1040,split(800,240));
  f.manage(start+2*minute,['0009'],['0009','0999']);
  await f.tick(2,1060,split(820,240));
  assert.equal((await f.tick(3,1070,split(830,240))).complete,true);
  f.observe(['0009']);
  assert.equal(f.permission('enable').code,'coverage');
  assert.ok(f.read().accounts[0].versions.standard.gapCodes.includes('mixed'));
  f.observe([]);
  assert.equal(f.read().complete,false);
  f.observe(['0009','0999']);
  assert.equal(f.read().complete,true,'临时收窄期间没有新的场外增量');
});

test('跨日重建项目基线，保留前一日末尾尚未核实的正增量，未新增的缺报不永久拦截',async t=>{
  for (const spent of [false,true]) {
    const f=scene(t);f.manage();
    await f.tick(178,1000,split(800,200));
    await f.tick(179,spent?1100:1000,duplicate);
    await f.reopen();
    assert.equal((await f.tick(180,500,split(100,400))).complete,false);
    const next=await f.tick(181,530,split(130,400));
    assert.equal(next.observedSpendFen,spent?130:30);
    assert.equal(next.complete,!spent);
  }
});

test('次日首轮缺明细须独立核对，当日回退及反弹不能借旧基线或抹掉缺口',async t=>{
  const f=scene(t);f.manage();
  await f.tick(178,1000,split(800,200));
  await f.tick(179,1100,split(900,200));
  await f.tick(180,500,duplicate);
  await f.tick(181,480,split(80,400));
  await f.tick(182,520,split(120,400));
  const gap=await f.tick(183,530,split(130,400));
  assert.equal(gap.observedSpendFen,130);
  assert.equal(gap.complete,false);
  assert.ok(gap.accounts[0].versions.standard.gapCodes.includes('attribution'));
});

test('同日报表短暂回退后恢复，场外项目回到原值不算新增；同号标准版单元独立核覆盖',async t=>{
  const f=scene(t);f.manage();
  f.marketing=[0,[['0999',0]]];
  await f.tick(0,1000,split(800,200));
  await f.tick(1,1100,split(900,200));
  assert.equal((await f.tick(2,1050,split(880,170))).complete,false);
  assert.equal((await f.tick(3,1100,split(900,200))).complete,false);
  f.marketing=[50,[['0999',50]]];
  assert.equal((await f.tick(4,1120,split(920,200))).complete,true);
  const g=scene(t);g.manage();
  g.marketing=[1000,duplicate];await g.tick(0,1000,split(800,200));
  g.marketing=[1050,split(800,250)];
  const e=await g.tick(1,1020,split(820,200));
  assert.equal(e.versions.standard.complete,true);
  assert.ok(e.accounts[0].versions.marketing.gapCodes.includes('attribution'));
  assert.equal(e.complete,false);
});

test('旧收据只有在历史项目增量可核对且起算点一致时才能继续使用',async t=>{
  for (const proof of ['matched','misaligned','contributorsOnly']) {
    const f=scene(t);f.manage();
    await f.tick(0,1000,split(800,200));
    await f.tick(1,1100,split(900,200));
    const usage={from:start,day:day.format(start),unknown:false,peaks:split(900,200),contributors:['0009']};
    if (proof!=='contributorsOnly') usage.standard={from:proof==='matched'?start:start+minute,at:start+minute,
      deltaFen:100,coveredFen:100,projectCoverageFen:100,valid:true,anchored:true,unknown:false,rollback:false,priorProjectGap:false};
    f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.projectUsage',json(?))").run(JSON.stringify(usage));
    assert.equal(f.read().versions.standard.complete,proof==='matched',proof);
    await f.reopen();
    const next=await f.tick(2,1150,split(950,200));
    assert.equal(next.observedSpendFen,150);
    assert.equal(next.versions.standard.complete,proof==='matched',proof);
  }
});

test('观察项目增量尚未覆盖日报或场外累计消失时待核，同日明细追平后恢复',async t=>{
  const f=scene(t);f.manage();
  await f.tick(0,1000,split(800,200));
  assert.equal((await f.tick(1,1040,split(810,200))).complete,false);
  assert.equal((await f.tick(2,1040,split(840,200))).complete,true);
  assert.equal((await f.tick(3,1060,[['0009',860]])).complete,false);
  assert.equal((await f.tick(4,1080,split(880,200))).complete,true);
});

test('首轮后新出现的场外正消耗和只授额外动作的项目分别核对',async t=>{
  const f=scene(t);f.manage(start,[],['0009']);
  await f.tick(0,800,[['0009',800]]);
  assert.equal((await f.tick(1,820,split(820,0))).complete,true);
  const next=await f.tick(2,830,split(820,10));
  assert.ok(next.accounts[0].versions.standard.gapCodes.includes('mixed'));
  assert.equal(next.complete,false);
});

test('项目明细先记消耗、日报还没追平时，保留实测金额并暂停放量资格',async t=>{
  const f=scene(t);f.manage();
  await f.tick(0,1000,split(800,200));
  const ahead=await f.tick(1,1000,split(1200,200));
  assert.equal(ahead.observedSpendFen,0,'日报实际返回的增量仍然是零');
  assert.ok(ahead.accounts[0].versions.standard.gapCodes.includes('attribution'));
  assert.equal(f.permission('enable').code,'coverage');
  assert.equal(f.permission('pause').allowed,true);
  await f.reopen();
  assert.equal((await f.tick(2,1250,split(1200,200))).complete,false,'追平一部分仍有差额');
  const caughtUp=await f.tick(3,1400,split(1200,200));
  assert.equal(caughtUp.observedSpendFen,400);
  assert.equal(f.permission('enable').allowed,true);
});

test('午夜前项目明细已增加但日报未变，次日匹配的增量不能冲销昨日差额',async t=>{
  const f=scene(t);f.manage();
  await f.tick(178,1000,split(800,200));
  await f.tick(179,1000,split(1200,200));
  await f.reopen();
  await f.tick(180,50,split(50,0));
  const next=await f.tick(181,80,split(80,0));
  assert.equal(next.observedSpendFen,30);
  assert.ok(next.accounts[0].versions.standard.gapCodes.includes('attribution'));
  assert.equal(f.permission('enable').code,'coverage');
});

test('旧收据的明细虽较晚但当时实测增量为零，可作下一笔的基线；旧混入标记仍保留',async t=>{
  const f=scene(t);f.manage();
  await f.tick(0,1000,duplicate);
  await f.tick(1,1000,split(800,200));
  const usage={from:start+minute,day:day.format(start),unknown:false,peaks:split(800,200),contributors:[]};
  f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.projectUsage',json(?))").run(JSON.stringify(usage));
  assert.equal((await f.tick(2,1040,split(840,200))).versions.standard.complete,true);
  f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.mixedAt',?)").run(start+minute);
  await f.reopen();
  assert.ok((await f.tick(3,1050,split(850,200))).accounts[0].versions.standard.gapCodes.includes('mixed'));
});

test('覆盖检查点与最新日报错位或贡献者记录损坏时拒绝放量，下一次采集仍可保留金额',async t=>{
  for (const [path,value] of [['$.projectUsage.standard.at',start],['$.projectUsage.contributors',{}]]) {
    const f=scene(t);f.manage();
    await f.tick(0,1000,split(800,200));
    await f.tick(1,1040,split(840,200));
    f.db.prepare('UPDATE plan_capture_jobs SET summary=json_set(summary,?,json(?))').run(path,JSON.stringify(value));
    assert.equal(f.permission('enable').code,'coverage');
    const e=await f.tick(2,1060,split(860,200));
    assert.equal(e.observedSpendFen,60);
    assert.equal(e.complete,false);
  }
});

test('新增观察项目首次出现时的正累计不能假设从零开始，明确读到零后可比较',async t=>{
  for (const known of [false,true]) {
    const f=scene(t);f.manage(start,['0009'],['0009','0999']);
    await f.tick(0,800,known?split(800,0):[['0009',800]]);
    assert.equal((await f.tick(1,850,split(800,50))).complete,known);
  }
});

test('更早版本只留最后一轮时，沿用该轮同户完整原始明细作基线；缺原件或错户不补造',async t=>{
  for (const source of ['valid','missing','foreign']) {
    const f=scene(t);f.manage();
    await f.tick(0,1000,split(800,200));
    f.db.exec(`DELETE FROM plan_capture_day_metrics;
      UPDATE plan_capture_jobs SET summary=json_remove(summary,'$.editionMetrics','$.projectUsage','$.managedWindow')`);
    if (source==='missing') f.db.exec('UPDATE plan_capture_jobs SET evidence=NULL');
    if (source==='foreign') f.db.exec("UPDATE plan_capture_jobs SET evidence=json_set(evidence,'$.standard.apiReports.ad.rows[0].accountId','1')");
    await f.reopen();
    const next=await f.tick(1,1040,split(840,200));
    assert.equal(next.observedSpendFen,40);
    assert.equal(next.complete,source==='valid');
  }
});

test('接管前已有清单外增量，接管后只有清单内消耗也不能据此放量',async t=>{
  const f=scene(t);
  await f.tick(0,1000,split(800,200));
  await f.tick(1,1040,split(800,240));
  f.manage(start+2*minute);
  await f.tick(2,1050,split(810,240));
  const next=await f.tick(3,1060,split(820,240));
  assert.deepEqual([next.observedSpendFen,next.managedSpendFen],[60,10]);
  assert.ok(next.accounts[0].versions.standard.gapCodes.includes('mixed'));
  assert.equal(f.permission('enable').code,'coverage');
});

test('广告行未记录消耗不能按零纳入基线，日报未新增时可重新取得完整基线',async t=>{
  const f=scene(t);f.manage();
  await f.tick(0,1000,split(800,null));
  const missing=await f.tick(1,1000,split(800,null));
  assert.equal(missing.complete,false);
  assert.ok(missing.accounts[0].versions.standard.gapCodes.includes('attribution'));
  await f.tick(2,1000,split(800,200));
  assert.equal((await f.tick(3,1040,split(840,200))).complete,true);
});

test('缺报期间已有新增，恢复前放宽清单不能追认原范围外的增量；原范围内的可正常补齐',async t=>{
  for (const outside of [false,true]) {
    const f=scene(t);f.manage();
    await f.tick(0,1000,split(800,200));
    await f.tick(1,1040,duplicate);
    await f.reopen();f.observe(['0009','0999']);
    const restored=await f.tick(2,1040,outside?split(800,240):split(840,200));
    assert.equal(restored.observedSpendFen,40);
    assert.equal(restored.complete,!outside);
    assert.equal((await f.tick(3,1050,outside?split(810,240):split(850,200))).complete,!outside);
  }
});

test('多轮更换零消耗行不会耗尽项目记录上限或永久拦截，已有正消耗基线仍可比',async t=>{
  const f=scene(t);f.manage();
  for (let i=0;i<4;i++) {
    const zeros=Array.from({length:99},(_,j)=>[String(1000+i*100+j),0]);
    await f.tick(i,800+i,[['0009',800+i],...zeros]);
  }
  assert.equal(f.permission('enable').allowed,true);
  const peaks=f.db.prepare("SELECT json_array_length(summary,'$.projectUsage.peaks.standard') AS n FROM plan_capture_jobs").get();
  assert.ok(peaks.n>=100 && peaks.n<=200);
});
