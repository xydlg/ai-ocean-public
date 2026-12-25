import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const accountId='900000000000101',day='2026-12-02',objectId='2209';
const counts={spend:37.52,paid:7,shows:413,clicks:19};
const legacy={accountId,date:day,edition:'旧版',updated:'12-02 11:59 更新',totalCount:1,summary:counts,
  units:[{id:objectId,projectId:'111',...counts,material:{kind:'live',totalCount:null,rows:[]}}]};
const zhiqing={accountId,day,updated:'12-02 12:00 更新',projects:[{id:objectId,spend:1.25,pay:0,impr:34,clicks:0,
  switchOn:true,materialCount:0,materials:[]}]};
const draft={action:'复核标准版单元归因付费',condition:'本场同口径数据更新后',metric:'标准版单元消耗与归因付费次数'};

function fixture(t,{managed=false,nextPlan=[draft]}={}) {
  const dir=mkdtempSync(join(tmpdir(),'browser-review-evidence-')),store=openDashboard(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const db=store.db;
  let now=Date.parse(day+'T12:01:00+08:00'),sources;
  const ai={status:async()=>({connected:true,sharing:true}),analyze:t.mock.fn(async req=>{
    const {evidence}=JSON.parse(req.input);
    if (!evidence) return {summary:'本轮继续观察',decisions:[]};
    return {summary:'已归档',findings:[{text:'记录本轮依据',evidenceIds:[evidence[0].evidenceId]}],gaps:[],nextPlan};
  })};
  const platform={capture:async({browserEdition})=>{
    const source=sources[browserEdition];
    if (source instanceof Error) throw source;
    return source;
  }};
  const ledger={knowledge:()=>({status:'ready',review:null,references:[]}),record:async(_s,packet)=>packet.reports.length
    ? {accounts:[{status:'ok'}],totals:{spendYuan:0.75,orders:0},recent:{spendYuan:0.25,orders:0}}
    : {accounts:[{status:'error'}],issues:packet.errors.map(row=>row.error)}};
  const desk=new Dashboard({db,platform,ledger,ai,clock:()=>now});
  desk.setModel('offline-test');
  const config={mode:managed?'auto':'suggest',anchor:'测试主播',accountId,goal:'核对浏览器归因',
    timeZone:'Asia/Shanghai',intervalSec:60,projectIds:managed?[objectId]:[],allowPause:managed,allowEnable:false,
    reviewConsent:true,backgroundConsent:true};
  let {sessionId:sid}=desk.start(config);
  function end() {
    desk.stop({sessionId:sid,closeProjects:false});
    desk.recordEnd(desk.need(sid),{outcome:'handed_off'});
  }
  return {
    desk,ai,get sid(){return sid;},end,
    next(patch={}) {
      now+=60_000;
      sid=desk.start({...config,...patch}).sessionId;
      return desk.need(sid);
    },
    advance(ms) {now+=ms;},
    async capture(reads={zhiqing,legacy}) {
      sources=reads;
      now+=60_000;
      await desk.capture(desk.need(sid),desk.shutdown.signal);
      return db.prepare('SELECT id FROM samples WHERE sid=? AND at=?').get(sid,now).id;
    },
    insert(id,summary,packet=null) {
      db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis) VALUES(?,?,?,1,'{}',?,?,'off')")
        .run(id,sid,++now,JSON.stringify(summary),packet);
    },
    async finish() {
      end();
      await desk.reviews.step(desk.shutdown.signal);
      assert.equal(desk.reviews.state(sid).status,'done',desk.reviews.state(sid).note);
      assert.equal(ai.analyze.mock.callCount(),1);
      const {input}=ai.analyze.mock.calls[0].arguments[0];
      assert.equal(db.prepare('SELECT evidence FROM ai_reviews WHERE sid=?').get(sid).evidence,input);
      return {input,...JSON.parse(input)};
    },
  };
}

test('浏览器只读及授权托管的收场请求均含逐版累计、各自时钟和独立智擎账本增量',async t=>{
  for (const managed of [false,true]) await t.test(managed?'已授权托管':'双版建议',async t=>{
    const f=fixture(t,{managed}),id=await f.capture();
    const {coverage,evidence:[round]}=await f.finish();
    assert.equal(round.evidenceId,'round:'+id);
    assert.equal(round.reportEdition,'both');
    const {standard,marketing}=round.browserEditions;
    assert.deepEqual([marketing.versionLabel,marketing.entityType,marketing.status,marketing.projectCount],['标准版','unit','ok',1]);
    assert.deepEqual([marketing.spendFen,marketing.paid,marketing.impressions,marketing.clicks],[3752,7,413,19]);
    assert.equal(marketing.statDate,day);
    assert.equal(marketing.listReconciliation,'matched');
    assert.equal(marketing.platformAt,Date.parse(day+'T11:59:00+08:00'));
    assert.deepEqual([standard.entityType,standard.spendFen,standard.paid,standard.impressions,standard.clicks],
      ['project',125,0,34,0]);
    assert.equal(standard.platformAt,Date.parse(day+'T12:00:00+08:00'));
    assert.equal(round.metricsEdition,'standard');
    assert.deepEqual([round.deltaSpendFen,round.deltaPaid,round.recentSpendFen,round.recentPaid],[75,0,25,0]);
    assert.equal(marketing.deltaPaid,undefined);
    assert.equal(standard.projects,undefined);
    assert.equal(round.conversions,undefined);
    assert.match(coverage,/广告归因付费次数/u);
  });
});

test('托管场保留单版失败时的另一版，区分整轮失败、空表与单项缺失',async t=>{
  const f=fixture(t,{managed:true});
  const smartFailed=await f.capture({zhiqing:new Error('智擎页不可用'),legacy});
  const unitFailed=await f.capture({zhiqing,legacy:new Error('标准版页不可用')});
  const failed=await f.capture({zhiqing:new Error('智擎页不可用'),legacy:new Error('标准版页不可用')});
  const empty=await f.capture({zhiqing,legacy:{...legacy,units:[],totalCount:0,summary:{spend:0,paid:0,shows:0,clicks:0}}});
  const incomplete=await f.capture({zhiqing,legacy:{...legacy,units:[{...legacy.units[0],paid:null}]}});
  const {evidence}=await f.finish(),byId=new Map(evidence.map(row=>[row.id,row]));
  for (const [id,bad,good] of [[smartFailed,'standard','marketing'],[unitFailed,'marketing','standard']]) {
    const round=byId.get(id),groups=round.browserEditions;
    assert.deepEqual([round.status,round.failed],['partial',0]);
    assert.deepEqual([groups[bad].status,groups[bad].paid,groups[bad].spendFen,groups[bad].projectCount],['error',null,null,null]);
    assert.match(groups[bad].error,/页不可用/u);
    assert.equal(groups[good].spendFen,good==='marketing'?3752:125);
  }
  assert.deepEqual([byId.get(failed).status,byId.get(failed).failed],['error',1]);
  const noUnits=byId.get(empty).browserEditions.marketing;
  assert.deepEqual([noUnits.status,noUnits.projectCount,noUnits.spendFen,noUnits.paid],['empty',0,null,null]);
  const partial=byId.get(incomplete).browserEditions.marketing;
  assert.deepEqual([partial.status,partial.listReconciliation,partial.paid,partial.spendFen],['partial','incomplete',null,3752]);
  assert.match(partial.collectionNotes.join(' '),/未完整/u);
});

test('单版历史仅解释为智擎，双版缺组不借用顶层累计，尚未入账的轮次不进复盘',async t=>{
  const f=fixture(t);
  f.insert('single',{statDate:day,spendFen:860,paid:0,deltaSpendFen:120,deltaPaid:0});
  f.insert('missing',{reportEdition:'both',collectionStatus:'ok',spendFen:9999,paid:99,browserEditions:{standard:{status:'ok',spendFen:666,paid:3}}});
  f.insert('pending',{statDate:day,spendFen:9999,paid:99},'{}');
  const {evidence}=await f.finish();
  assert.deepEqual(evidence.map(row=>row.id),['missing','single']);
  const [missing,single]=evidence;
  assert.equal(single.reportEdition,'standard');
  assert.deepEqual(Object.keys(single.browserEditions),['standard']);
  assert.deepEqual([single.browserEditions.standard.spendFen,single.browserEditions.standard.paid,single.deltaPaid],[860,0,0]);
  assert.equal(missing.status,'partial');
  assert.equal(missing.browserEditions.standard.spendFen,666);
  assert.deepEqual([missing.browserEditions.marketing.status,missing.browserEditions.marketing.spendFen,missing.browserEditions.marketing.paid],
    ['missing',null,null]);
});

test('有大批明细、冗长缺口和额外业务字段的历史摘要仍仅发送最近 12 轮有限证据',async t=>{
  const f=fixture(t);
  const verbose='平台缺列'.repeat(1500);
  const group={status:'partial',spendFen:3752,paid:7,collectionNotes:[verbose,verbose,verbose,verbose],
    operatorSecret:'PRIVATE_DETAIL',projects:[{name:'PRIVATE_DETAIL',details:verbose}]};
  for (let i=0;i<14;i++) f.insert(String(i),{reportEdition:'both',browserEditions:{standard:{status:'error',error:verbose},marketing:group}});
  const {evidence,input}=await f.finish();
  assert.equal(evidence.length,12);
  assert.equal(evidence[0].id,'13');
  assert.equal(evidence.at(-1).id,'2');
  assert.ok(evidence.every(row=>row.browserEditions.marketing.paid===7 && row.browserEditions.standard.error));
  assert.ok(Buffer.byteLength(input)<120_000);
  assert.doesNotMatch(input,/PRIVATE_DETAIL|operatorSecret|projects/u);
});

test('标准版独立成功的下场草案可按归档源追溯，开场参考去重并按本次历史分享授权进入模型',async t=>{
  const f=fixture(t),prior=f.sid;
  const id=await f.capture({zhiqing:new Error('智擎页未返回'),legacy});
  await f.finish();
  const next=f.next();
  const reference=f.desk.reviews.knowledge(next).references;
  assert.equal(reference.length,1);
  assert.equal(reference[0].sessionId,prior);
  assert.deepEqual(reference[0].aiPlanDraft.nextPlan,[draft]);
  assert.deepEqual(reference[0].browserEvidence,{evidenceId:'round:'+id,edition:'marketing',statDate:day,
    platformAt:Date.parse(day+'T11:59:00+08:00'),projectCount:1,spendFen:3752,paid:7});
  for (const other of [{accountId:'900000000000102'},{anchor:'另一主播'},{goal:'另一目标'},{sampleSource:'api',reportEdition:'both'}]) {
    assert.deepEqual(f.desk.reviews.knowledge({...next,...other}).references,[]);
  }
  await f.capture();await f.desk.analyzeStep(f.desk.shutdown.signal);
  const lastInput=()=>JSON.parse(f.ai.analyze.mock.calls.at(-1).arguments[0].input);
  assert.equal(lastInput().openingReferences,undefined);
  f.desk.mode({sessionId:next.id,mode:'suggest',backgroundConsent:true,shareHistory:true});
  await f.capture();await f.desk.analyzeStep(f.desk.shutdown.signal);
  assert.deepEqual(lastInput().openingReferences,reference);
  const fact={sessionId:'live-'+prior,revision:2,lessons:[{title:'保留事实复盘'}]};
  f.desk.ledger.knowledge=()=>({status:'ready',review:null,references:[fact]});
  const merged=f.desk.reviews.knowledge(next).references;
  assert.equal(merged.length,1);
  assert.deepEqual(merged[0],{...fact,browserEvidence:reference[0].browserEvidence,aiPlanDraft:reference[0].aiPlanDraft});
});

test('混合事实与标准版草案按原场开场时间取最近三场，旧场晚修订不会前移',async t=>{
  const f=fixture(t),prior=f.sid,opened=f.desk.need(prior).createdAt;
  const at=minute=>opened+(minute-200)*60_000;
  await f.capture({zhiqing:new Error('智擎页未返回'),legacy});
  await f.finish();
  const db=f.desk.db,{config}=db.prepare('SELECT config FROM shows WHERE id=?').get(prior);
  const past=db.prepare("INSERT INTO shows(id,config,created,next_at,status,mode) VALUES(?,?,?,?,'stopped','observe')");
  past.run('desk-early',config,at(100),at(100));
  past.run('desk-latest',config,at(600),at(600));
  const early={sessionId:'live-desk-early',revision:5,startedAtMs:at(650),recordedAtMs:at(700)};
  const middle={sessionId:'live-older-ledger',revision:3,startedAtMs:at(400),recordedAtMs:at(440)};
  const latest={sessionId:'live-desk-latest',revision:2,recordedAtMs:at(640)};
  f.desk.ledger.knowledge=()=>({status:'ready',review:null,references:[latest,middle,early]});
  f.advance(598*60_000);
  const next=f.next();
  assert.equal(next.createdAt,at(800));
  const {references}=f.desk.reviews.knowledge(next);
  assert.deepEqual(references.map(row=>[row.sessionId,row.revision]),[[latest.sessionId,2],[middle.sessionId,3],[prior,1]]);
  assert.deepEqual(references[2].aiPlanDraft.nextPlan,[draft]);
});

test('开场之后才完成的标准版复盘保留在原场，下一场开场时的参考冻结',async t=>{
  const f=fixture(t),prior=f.sid;
  await f.capture({zhiqing:new Error('智擎页未返回'),legacy});
  f.end();
  const next=f.next({shareHistory:true});
  f.advance(1);
  await f.desk.reviews.step(f.desk.shutdown.signal);
  assert.equal(f.desk.reviews.state(prior).status,'done');
  assert.deepEqual(f.desk.reviews.knowledge(next).references,[]);
  await f.capture();await f.desk.analyzeStep(f.desk.shutdown.signal);
  assert.deepEqual(JSON.parse(f.ai.analyze.mock.calls.at(-1).arguments[0].input).openingReferences,[]);
});

test('标准版独立开场参考需匹配归档时实际发送的同场轮次和指标',async t=>{
  for (const gap of ['别场轮次','存档读数不一致','轮次晚于归档']) await t.test(gap,async t=>{
    const f=fixture(t),id=await f.capture({zhiqing:new Error('智擎页未返回'),legacy});
    await f.finish();
    const next=f.next();
    if (gap==='别场轮次') f.desk.db.prepare('UPDATE samples SET sid=? WHERE id=?').run(next.id,id);
    else if (gap==='轮次晚于归档') f.desk.db.prepare('UPDATE samples SET at=? WHERE id=?').run(next.createdAt,id);
    else f.desk.db.prepare("UPDATE samples SET summary=json_set(summary,'$.browserEditions.marketing.paid',8) WHERE id=?").run(id);
    assert.deepEqual(f.desk.reviews.knowledge(next).references,[]);
  });
});

test('无标准版实测或无下场计划的浏览器归档不能补充开场参考',async t=>{
  const empty={...legacy,units:[],totalCount:0,summary:{spend:0,paid:0,shows:0,clicks:0}};
  const cases=[
    ['两版均失败',{zhiqing:new Error('智擎读取失败'),legacy:new Error('标准版读取失败')},[draft]],
    ['标准版为空表',{zhiqing:new Error('智擎读取失败'),legacy:empty},[draft]],
    ['标准版列表汇总不符',{zhiqing:new Error('智擎读取失败'),legacy:{...legacy,summary:{...counts,paid:999}}},[draft]],
    ['没有下场计划',{zhiqing:new Error('智擎读取失败'),legacy},[]],
  ];
  for (const [label,reads,nextPlan] of cases) await t.test(label,async t=>{
    const f=fixture(t,{nextPlan});
    await f.capture(reads);
    const {evidence}=await f.finish();
    assert.equal(evidence.length,1);
    assert.deepEqual(f.desk.reviews.knowledge(f.next()).references,[]);
  });
});
