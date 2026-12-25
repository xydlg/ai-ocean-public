import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard} from '../src/dashboard/store.mjs';
import {browserPlanMetrics} from '../src/dashboard/browser-plan-metrics.mjs';
import {summarize,summaryOnly} from '../src/dashboard/observations.mjs';

const accountId='90071992547409921',otherId='90071992547409922',zone='Asia/Shanghai';
const date=new Intl.DateTimeFormat('sv-SE',{timeZone:zone});
const unit=(id,spendFen,paid,projectId='42')=>({entityType:'unit',id,projectId,spendFen,paid});
function fixture(t,base='2026-12-01T12:00:00+08:00') {
  const dir=mkdtempSync(join(tmpdir(),'browser-plan-metrics-'));
  let store=openDashboard(dir), db=store.db;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  function reopen() {store.close();store=openDashboard(dir);db=store.db;}
  const stamp=minute=>Date.parse(base)+minute*60_000;
  const shows=[];
  function show(minute=0,id=accountId,sampleSource='browser',timeZone=zone) {
    const s={id:randomUUID(),created:stamp(minute),zone:timeZone,accountId:id,sampleSource};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)")
      .run(s.id,JSON.stringify({accountId:id,timeZone,sampleSource}),s.created,s.created);
    shows.push(s);
    return s;
  }
  function record(show,minute,projects,{at=minute,group={},packet=null,smartStatus='ok',legacy=true}={}) {
    const standard={status:smartStatus,projects:[],projectCount:0,spendFen:null,paid:null,platformAt:null};
    const marketing={status:'ok',listReconciliation:'matched',projectCount:projects.length,
      spendFen:projects.reduce((n,p)=>n+p.spendFen,0),paid:projects.reduce((n,p)=>n+p.paid,0),
      platformAt:stamp(minute),statDate:date.format(stamp(minute)),...group};
    const summary={source:'oceanengine-browser',reportEdition:'both',metricsEdition:'standard',
      browserCollectionStatus:smartStatus==='ok' && marketing.status==='ok'?'ok':'partial',
      browserEditions:{standard:{...standard},...(legacy && {marketing})}};
    delete summary.browserEditions.standard.projects;
    const data={...summary,projects:[],browserEditions:{standard,...(legacy && {marketing:{...marketing,projects}})}};
    return insert(show,at,data,summary,packet);
  }
  function insert(show,at,data,summary,packet=null) {
    const id=randomUUID();
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis) VALUES(?,?,?,1,?,?,?,'off')")
      .run(id,show.id,stamp(at),JSON.stringify(data),JSON.stringify(summary),packet);
    return id;
  }
  const metrics=(from=0,to=60,selected=shows)=>browserPlanMetrics(db,accountId,selected,stamp(from),stamp(to));
  return {get db(){return db;},stamp,show,record,insert,metrics,reopen};
}

function unknown(metrics) {
  assert.equal(metrics?.spendFen,null);
  assert.equal(metrics?.orders,null);
  assert.equal(metrics?.spendRateFenPerMinute,null);
}

test('同一标准版单元集合只按行累计计算，本场实测增量与最近窗口速率取各自基线',t=>{
  const f=fixture(t),s=f.show();
  f.record(s,0,[unit('100',300,2),unit('101',400,1)]);
  f.record(s,2,[unit('101',440,1),unit('100',400,3)]);
  f.record(s,5,[unit('100',460,3),unit('101',470,3)]);
  assert.deepEqual(f.metrics(0,5),{marketing:{spendFen:230,orders:3,measuredFrom:f.stamp(0),
    sampledAt:f.stamp(5),rateFrom:f.stamp(2),spendRateFenPerMinute:30}});
});

test('换单元 ID、同 ID 转移父项目与单行计数回退都重建基线，汇总增长不能掩盖断点',async t=>{
  const first=[unit('101',300,2),unit('102',300,2)];
  for (const [name,changed] of [
    ['集合替换',[unit('101',500,6),unit('103',450,4)]],
    ['所属项目改变',[unit('101',500,6,'88'),unit('102',450,4)]],
    ['消耗回退',[unit('101',100,3),unit('102',600,4)]],
    ['付费回退',[unit('101',500,0),unit('102',550,6)]],
  ]) await t.test(name,t=>{
    const f=fixture(t),s=f.show();
    f.record(s,0,first);f.record(s,1,changed);
    unknown(f.metrics().marketing);
    f.record(s,2,changed.map(row=>({...row,paid:row.paid+1,spendFen:row.spendFen+30})));
    const m=f.metrics().marketing;
    assert.deepEqual([m.spendFen,m.orders,m.measuredFrom,m.rateFrom,m.spendRateFenPerMinute],
      [60,2,f.stamp(1),f.stamp(1),60]);
  });
});

test('标准版缺测、部分失败或汇总不符时中断，智擎失败仍允许标准版使用自身完整读数',async t=>{
  for (const [status,listReconciliation] of [['error',null],['partial','mismatch'],['empty',null]]) {
    await t.test(status,t=>{
      const f=fixture(t),s=f.show();
      f.record(s,0,[unit('101',100,1)]);
      f.record(s,1,[unit('101',200,2)]);
      f.record(s,2,[],{group:{status,listReconciliation,spendFen:null,paid:null,platformAt:null}});
      unknown(f.metrics().marketing);
      f.record(s,3,[unit('101',900,5)]);
      unknown(f.metrics().marketing);
      f.record(s,4,[unit('101',920,5)],{smartStatus:'error'});
      const m=f.metrics().marketing;
      assert.deepEqual([m.spendFen,m.orders,m.measuredFrom,m.rateFrom],[20,0,f.stamp(3),f.stamp(3)]);
    });
  }
});

test('跨平台自然日后在新自然日内重建可比基线',t=>{
  const f=fixture(t,'2026-12-01T23:58:00+08:00'),s=f.show();
  f.record(s,0,[unit('101',800,4)]);
  f.record(s,1,[unit('101',900,5)]);
  f.record(s,2,[unit('101',1100,5)]);
  unknown(f.metrics().marketing);
  f.record(s,4,[unit('101',1200,7)]);
  const m=f.metrics().marketing;
  assert.deepEqual([m.spendFen,m.orders,m.measuredFrom,m.spendRateFenPerMinute],[100,2,f.stamp(2),50]);
});

test('相同平台更新时间无法证明零，两个推进时点的相等计数可以证明零',t=>{
  const f=fixture(t),s=f.show(),rows=[unit('101',100,2)];
  f.record(s,0,rows);
  f.record(s,0,rows,{at:1});
  unknown(f.metrics().marketing);
  f.record(s,2,rows);
  const m=f.metrics().marketing;
  assert.deepEqual([m.spendFen,m.orders,m.spendRateFenPerMinute],[0,0,0]);
});

test('忽略其他账户、API、未入账和排期外的点，仅取最新具有标准版观测的场次自身区间',t=>{
  const f=fixture(t),a=f.show(0),b=f.show(4),foreign=f.show(8,otherId),api=f.show(9,accountId,'api'),old=f.show(10);
  f.record(foreign,8,[unit('101',9999,999)]);
  f.record(api,9,[unit('101',9999,999)]);
  f.record(old,10,[],{legacy:false});
  f.record(old,11,[],{legacy:false});
  f.record(a,0,[unit('101',100,1)],{packet:'{}'});
  assert.deepEqual(f.metrics(),{});
  f.record(a,0,[unit('101',100,1)]);f.record(a,2,[unit('101',200,2)]);
  assert.equal(f.metrics().marketing.spendFen,100);
  f.record(b,4,[unit('101',900,10)]);
  unknown(f.metrics().marketing);
  f.record(b,5,[unit('101',920,11)]);
  f.record(b,6,[unit('101',4000,42)],{packet:'{}'});
  f.record(b,8,[unit('101',5000,50)]);
  const m=f.metrics(0,7).marketing;
  assert.deepEqual([m.spendFen,m.orders,m.measuredFrom,m.sampledAt],[20,1,f.stamp(4),f.stamp(5)]);
});

test('同一场次曾有标准版采样，最新轮次缺少版别记录时保留未知并阻止串接',t=>{
  const f=fixture(t),s=f.show();
  f.record(s,0,[unit('101',100,1)]);f.record(s,1,[unit('101',120,2)]);
  f.record(s,2,[],{legacy:false});
  unknown(f.metrics().marketing);
  f.record(s,3,[unit('101',190,4)]);
  unknown(f.metrics().marketing);
});

test('同时检查平台时间与本机入场时间，排期开始前的平台快照不能作为基线',t=>{
  const f=fixture(t),s=f.show(-2);
  f.record(s,-1,[unit('101',100,1)],{at:0});
  f.record(s,1,[unit('101',400,3)]);
  unknown(f.metrics().marketing);
  f.record(s,2,[unit('101',410,4)]);
  const m=f.metrics().marketing;
  assert.deepEqual([m.spendFen,m.orders,m.measuredFrom],[10,1,f.stamp(1)]);
});

test('历史配置缺失时区按 UTC 自然日取数，空字符串或无效时区保留本场未知',async t=>{
  const f=fixture(t,'2026-12-02T01:00:00+08:00'),s=f.show(0,accountId,'browser',null);
  const statDate='2026-12-01';
  f.record(s,0,[unit('101',100,2)],{group:{statDate}});
  f.record(s,1,[unit('101',125,3)],{group:{statDate}});
  assert.equal(f.metrics().marketing.spendFen,25);
  f.db.prepare("UPDATE shows SET config=json_remove(config,'$.timeZone') WHERE id=?").run(s.id);
  f.reopen();
  assert.equal(f.metrics().marketing.orders,1);
  for (const zone of ['','Bad/Zone']) await t.test(JSON.stringify(zone),t=>{
    const f=fixture(t),old=f.show(),latest=f.show(3,accountId,'browser',zone);
    f.record(old,0,[unit('101',100,1)]);f.record(old,1,[unit('101',140,2)]);
    f.record(latest,3,[unit('101',900,4)]);f.record(latest,4,[unit('101',910,5)]);
    unknown(f.metrics().marketing);
  });
});

test('生产归一化与裁去明细的摘要写入后重新打开数据库，只计算标准版同 ID 单元的真实增量',t=>{
  const f=fixture(t),s=f.show();
  for (const minute of [0,1]) {
    const at=f.stamp(minute),statDate=date.format(at),updated=minute?'12-01 12:01更新':'12-01 12:00更新';
    const session={accountId,timeZone:zone};
    const metrics={spend:2+minute,shows:80,clicks:6,paid:minute};
    const legacy={accountId,edition:'旧版',date:statDate,updated,totalCount:1,summary:metrics,units:[
      {id:'101',projectId:'51',name:'单元',...metrics,material:{kind:'table',totalCount:1,rows:[
        {id:'301',name:'同单元素材',...metrics}]}}]};
    const smart={accountId,day:statDate,updated,projects:[{id:'101',name:'智擎项目',materialCount:0,materials:[],
      spend:1000+10*minute,impr:3000,clicks:300,pay:60+10*minute}]};
    const full={source:'oceanengine-browser',metricsEdition:'standard',reportEdition:'both',collectionStatus:'ok',projects:[],
      browserEditions:{standard:{status:'ok',...summarize(smart,session,at)},marketing:summarize(legacy,session,at,'legacy')}};
    const summary=summaryOnly(full);
    assert.equal(Object.hasOwn(summary.browserEditions.marketing,'projects'),false);
    assert.equal(full.browserEditions.marketing.projects[0].materials[0].id,'301');
    f.insert(s,minute,full,summary);
  }
  f.reopen();
  const m=f.metrics().marketing;
  assert.deepEqual([m.spendFen,m.orders,m.spendRateFenPerMinute,m.measuredFrom],[100,1,100,f.stamp(0)]);
});

test('最新场次标准版原始记录超过取证预算时保留本场未知',t=>{
  const f=fixture(t),old=f.show(),latest=f.show(2);
  f.record(old,0,[unit('101',100,2)]);f.record(old,1,[unit('101',150,3)]);
  const id=f.record(latest,2,[unit('101',300,6)]);
  // Keep the JSON valid and let SQLite generate the payload within the temporary DB.
  const {bytes}=f.db.prepare("UPDATE samples SET data=json_set(data,'$.padding',printf('%.*c',32*1024*1024,'x')) WHERE id=? RETURNING octet_length(data) AS bytes").get(id);
  assert.ok(bytes>32*1024*1024);
  unknown(f.metrics().marketing);
});

test('最多从最近 256 轮的首个可比点起算，重复查询稳定，新轮入账后窗口前移',t=>{
  const f=fixture(t),s=f.show();
  f.db.exec('BEGIN');
  try {
    for (let i=0;i<260;i++) f.record(s,i,[unit('101',100+i,i)]);
    f.db.exec('COMMIT');
  } catch (error) { f.db.exec('ROLLBACK');throw error; }
  const m=f.metrics(0,300).marketing;
  assert.deepEqual([m.spendFen,m.orders,m.measuredFrom,m.sampledAt],[255,255,f.stamp(4),f.stamp(259)]);
  assert.deepEqual(f.metrics(0,300).marketing,m);
  f.record(s,260,[unit('101',370,263)]);
  const next=f.metrics(0,300).marketing;
  assert.deepEqual([next.spendFen,next.orders,next.measuredFrom,next.sampledAt,next.spendRateFenPerMinute],
    [265,258,f.stamp(5),f.stamp(260),11]);
});

test('逐行复核身份和汇总，素材层绝不补成单元或加入版内增量',async t=>{
  for (const [name,rows,group] of [
    ['重复单元',[unit('101',100,1),unit('101',120,1)],{}],
    ['缺行',[unit('101',120,1)],{projectCount:2}],
    ['消耗汇总矛盾',[unit('101',120,1)],{spendFen:200}],
    ['付费汇总矛盾',[unit('101',120,1)],{paid:5}],
    ['把素材当单元',[{...unit('101',120,1),entityType:'material'}],{}],
  ]) await t.test(name,t=>{
    const f=fixture(t),s=f.show();
    f.record(s,0,[unit('101',100,1)]);f.record(s,1,rows,{group});
    unknown(f.metrics().marketing);
  });
  const f=fixture(t),s=f.show();
  const withMaterial=(spend,materialSpend)=>({...unit('101',spend,1),materials:[{id:'991',spendFen:materialSpend,paid:2}]});
  f.record(s,0,[withMaterial(100,10000)]);f.record(s,1,[withMaterial(111,20000)]);
  const m=f.metrics().marketing;
  assert.deepEqual([m.spendFen,m.orders,m.spendRateFenPerMinute],[11,0,11]);
});

test('摘要与详细采集结果的时钟、归因付费、成功状态必须对应同一次读数', async t=>{
  for (const [field,value] of [['platformAt',0],['paid',99],['status','partial']]) {
    await t.test(field,t=>{
      const f=fixture(t),s=f.show();
      f.record(s,0,[unit('101',100,1)]);
      const sampleId=f.record(s,1,[unit('101',160,2)]);
      f.db.prepare('UPDATE samples SET data=json_set(data,?,?) WHERE id=?')
        .run('$.browserEditions.marketing.'+field,value,sampleId);
      unknown(f.metrics().marketing);
    });
  }
});

test('同一批历史轮次在不同排期分别验明归属，摘要或单元明细中的错户不能参与增量',t=>{
  const f=fixture(t),s=f.show(), good={id:'plan-a',company:'orgalpha'}, wrong={...good,id:'plan-b'};
  f.db.prepare('INSERT INTO workspace_owner VALUES(1,?)').run(good.company);
  const read=plan=>browserPlanMetrics(f.db,accountId,[s],f.stamp(0),f.stamp(8),plan);
  for (let i=0;i<2;i++) f.record(s,i,[unit('101',100+20*i,1+i)],{group:{planId:good.id}});
  assert.equal(read(good).marketing.spendFen,20);
  assert.deepEqual(read(wrong),{});
  assert.equal(read(good).marketing.spendFen,20);
  const bad=f.record(s,2,[unit('101',160,3)],{group:{planId:good.id}});
  f.db.prepare("UPDATE samples SET data=json_set(data,'$.browserEditions.marketing.accountId',?) WHERE id=?").run(otherId,bad);
  unknown(read(good).marketing);
});

test('旧监控未记录公司时沿用工作区归属，读取上下文不能覆盖已关联的排期或原始单元明细',t=>{
  const f=fixture(t),s=f.show(),p={id:'a',company:'orgalpha'},foreign={...p,id:'b'};
  f.db.prepare('INSERT INTO workspace_owner VALUES(1,?)').run(p.company);
  for (let i=0;i<2;i++) f.record(s,i,[unit('101',100+20*i,1+i)],{group:{company:p.company}});
  assert.equal(f.metrics().marketing.spendFen,20);
  const read=plan=>browserPlanMetrics(f.db,accountId,[s],f.stamp(0),f.stamp(8),plan);
  assert.deepEqual(read({...p,company:'orgbravo'}),{});
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.planId',?) WHERE id=?").run(p.id,s.id);
  assert.deepEqual(read(foreign),{});
  assert.equal(read(p).marketing.spendFen,20);
  const old=f.show();
  for (let i=0;i<2;i++) {
    const id=f.record(old,i,[unit('101',200+20*i,1+i)]);
    f.db.prepare("UPDATE samples SET data=json_set(data,'$.browserEditions.marketing.planId',?) WHERE id=?").run(p.id,id);
  }
  const readOld=plan=>browserPlanMetrics(f.db,accountId,[old],f.stamp(0),f.stamp(8),plan);
  assert.equal(readOld(p).marketing.spendFen,20);
  unknown(readOld(foreign).marketing);
  assert.equal(readOld(p).marketing.spendFen,20);
});
