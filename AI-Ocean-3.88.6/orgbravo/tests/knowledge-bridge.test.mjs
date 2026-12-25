import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { syncLiveKnowledge } from '../scripts/session-knowledge-bridge.mjs';
import { bridgeReview } from '../src/knowledge/bridge-evidence.mjs';
import { evidencePage } from '../src/knowledge/library.mjs';
import { openStore } from '../src/runtime/store.mjs';

const day='2026-01-03';
const timestamp=minute=>day+'T12:'+String(minute).padStart(2,'0')+':00Z';
const ms=minute=>Date.parse(timestamp(minute));
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'local-knowledge-fixture-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sourcePath=join(dir,'source.sqlite'), storePath=join(dir,'target.sqlite');
  const ledger=new DatabaseSync(sourcePath);
  t.after(()=>ledger.close());
  ledger.exec(`
    CREATE TABLE sessions(id PRIMARY KEY,anchor,accounts,zone,active);
    CREATE TABLE knowledge_session_meta(session_id PRIMARY KEY,goal,room_id,started_ms,closed_ms,clock_source);
    CREATE TABLE rounds(session_id,round_id,digest,result,PRIMARY KEY(session_id,round_id));
    CREATE TABLE knowledge_packets(session_id,round_id,reports_json,PRIMARY KEY(session_id,round_id));
    CREATE TABLE actions(sessionId,actionKey,accountId,projectId,materialId,field,fieldLabel,oldValue,newValue,reason,
      status,observed,note,createdAt,dispatchedAt,updatedAt,PRIMARY KEY(sessionId,actionKey));`);
  function start(id,goal,minute=1,anchor='测试主播') {
    ledger.prepare('INSERT INTO sessions VALUES(?,?,?,?,1)').run(id,anchor,'["01"]','UTC');
    ledger.prepare('INSERT INTO knowledge_session_meta VALUES(?,?,NULL,?,NULL,?)').run(id,goal,ms(minute),'start-command');
  }
  function end(id,minute=50) {
    ledger.prepare('UPDATE sessions SET active=0 WHERE id=?').run(id);
    ledger.prepare('UPDATE knowledge_session_meta SET closed_ms=? WHERE session_id=?').run(ms(minute),id);
  }
  function round(id,key,minute,spend,pay,{original=true,material=true}={}) {
    const raw={accountId:'01',day,updated:'01-03 12:'+String(minute-1).padStart(2,'0')+'更新',capturedAt:timestamp(minute),
      projects:[{id:'100',name:'测试项目',spend,pay,materialCount:1,materials:material?
        [{id:'10',name:'测试素材',spend:spend/2,pay}]:[]}]};
    ledger.prepare('INSERT INTO rounds VALUES(?,?,?,?)').run(id,key,'placeholder',JSON.stringify({totals:{spendYuan:spend,orders:pay}}));
    const packet=()=>ledger.prepare('INSERT INTO knowledge_packets VALUES(?,?,?)').run(id,key,JSON.stringify([raw]));
    if (original) packet();
    return packet;
  }
  function action(id,key,field='material-switch',status='verified') {
    ledger.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,key,'01','100',field==='material-switch'?'10':'',field,'开关','on','off','场内明确依据',status,
        status==='verified'?'off':null,null,timestamp(29),timestamp(30),timestamp(31));
  }
  function sync(id) { return syncLiveKnowledge({sourcePath,storePath,ledgerId:id}); }
  return {ledger,storePath,start,end,round,action,sync};
}

test('实盘收场记录原始素材、两侧同日观测和真实回执，开场仅引用同主播同目标已发布版本',t=>{
  const f=setup(t);
  f.start('one','直播付费');
  assert.deepEqual(f.sync('one').references,[]);
  f.round('one','r1',15,100,1);
  f.round('one','r2',40,160,3);
  f.action('one','switch');
  f.action('one','budget','budget','uncertain');
  f.end('one');
  const review=f.sync('one');
  assert.equal(review.status,'reviewed');
  assert.equal(review.recordedAtMs,ms(50));
  assert.equal(review.summary.liveLedger.roomSource,'synthetic-account-scope');
  assert.deepEqual(review.summary.liveLedger.actionsByStatus,{uncertain:1,verified:1});
  assert.equal(review.summary.receiptCount,0);
  assert.equal(review.summary.observationCount,2);
  const lesson=review.lessons.find(item=>item.topic==='live_action');
  assert.deepEqual(lesson.evidence.map(item=>item.kind),['live-actions','materials','materials']);
  assert.equal(lesson.comparison.deltaSpendFen,3000);
  assert.equal(lesson.comparison.deltaPaidCount,2);
  assert.equal(f.sync('one').revision,review.revision);
  const db=openStore(f.storePath,{readOnly:true});
  t.after(()=>db.close());
  for (const ref of lesson.evidence) assert.equal(evidencePage(db,{sessionId:'live-one',...ref}).rows.length,1);
  const receipts=evidencePage(db,{sessionId:'live-one',kind:'live-actions',limit:1});
  assert.equal(receipts.rows[0].reason,'场内明确依据');
  assert.equal(evidencePage(db,{sessionId:'live-one',kind:'live-actions',cursor:receipts.nextCursor}).rows.length,1);
  assert.throws(()=>evidencePage(db,{sessionId:'live-one',kind:'live-rounds',cursor:receipts.nextCursor}));
  f.start('same','直播付费',55);
  assert.equal(f.sync('same').references[0].revision,review.revision);
  f.start('other','引流',55);
  f.start('unknown',null,55);
  f.start('other-host','直播付费',55,'第二主播');
  for (const id of ['other','unknown','other-host']) assert.deepEqual(f.sync(id).references,[]);
  f.ledger.prepare("UPDATE actions SET status='verified', observed='off', updatedAt=? WHERE actionKey='budget'").run(timestamp(56));
  const late=f.sync('one');
  assert.equal(late.revision,review.revision+1);
  assert.equal(f.sync('same').references[0].revision,review.revision);
});

test('只有历史轮次汇总时诚实标注，原包重放后恢复快照与素材并保持幂等',t=>{
  const f=setup(t);
  f.start('archived',null);
  const recover=f.round('archived','old',20,10,1,{original:false});
  f.end('archived');
  assert.equal(f.sync('archived').summary.observationCount,0);
  const db=openStore(f.storePath,{readOnly:true});
  t.after(()=>db.close());
  const read=()=>evidencePage(db,{sessionId:'live-archived',kind:'live-rounds',roundKey:'old'}).rows[0];
  assert.match(read().observationNotes[0].detail,/未保存原始素材/);
  recover();
  const result=f.sync('archived');
  assert.equal(result.summary.observationCount,1);
  assert.equal(result.revision,2);
  assert.deepEqual(read().observationNotes,[]);
  assert.equal(f.sync('archived').revision,result.revision);
});

test('项目动作从索引读取项目指标，同一时刻两份观测不能用于前后对比',t=>{
  const f=setup(t);
  f.start('one','直播付费');
  f.round('one','r1',15,100,1);
  f.round('one','r2',40,160,3);
  f.action('one','budget','budget');
  f.end('one');
  f.sync('one');
  const db=openStore(f.storePath,{readOnly:true});
  t.after(()=>db.close());
  const indexed={prepare(sql) {
    assert.doesNotMatch(sql,/snapshot_json/u);
    return db.prepare(sql);
  }};
  const lesson=()=>bridgeReview(indexed,'live-one').lessons.find(item=>item.topic==='live_action');
  assert.deepEqual(lesson().evidence.map(item=>item.kind),['live-actions','ads','ads']);
  assert.equal(lesson().comparison.deltaSpendFen,6000);
  assert.equal(lesson().comparison.deltaPaidCount,2);
  f.round('one','r2-extra',40,170,4);
  f.sync('one');
  assert.equal(lesson().comparison,undefined);
  assert.deepEqual(lesson().evidence.map(item=>item.kind),['live-actions','ads']);
});

test('过滤列表没有操作对应素材时，复盘保留真实收据和缺项，且不计算绩效差值',t=>{
  const f=setup(t);
  f.start('one','直播付费');
  f.round('one','r1',15,100,1,{material:false});
  f.round('one','r2',40,160,3);
  f.action('one','switch');
  f.end('one');
  const lesson=f.sync('one').lessons.find(item=>item.topic==='live_action');
  assert.equal(lesson.comparison,undefined);
  assert.match(lesson.finding,/动作前缺少/);
  assert.deepEqual(lesson.evidence.map(item=>item.kind),['live-actions','observations','materials']);
});

test('不规范的原始素材保留轮次汇总，证据入口可查拒收原因和所属账户',t=>{
  const f=setup(t);
  f.start('partial','直播付费');
  f.round('partial','bad',20,10,1);
  const raw=JSON.parse(f.ledger.prepare('SELECT reports_json FROM knowledge_packets').get().reports_json);
  delete raw[0].projects[0].materialCount;
  f.ledger.prepare('UPDATE knowledge_packets SET reports_json=?').run(JSON.stringify(raw));
  f.end('partial');
  const result=f.sync('partial');
  assert.equal(result.summary.observationCount,0);
  assert.equal(result.summary.liveLedger.roundCount,1);
  const db=openStore(f.storePath,{readOnly:true});
  t.after(()=>db.close());
  const evidence=evidencePage(db,{sessionId:'live-partial',kind:'live-rounds',roundKey:'bad'}).rows[0];
  assert.equal(evidence.summary.totals.orders,1);
  assert.equal(evidence.observationNotes[0].accountId,'01');
  assert.match(evidence.observationNotes[0].reason,/计数/);
});

test('看板只读取同户已冻结的实盘证据摘要，旧引用经过二次核对', async t=>{
  const f=setup(t);
  const {dashboardKnowledge}=await import('../src/dashboard/knowledge.mjs');
  const oldPath=process.env.OCEANENGINE_KNOWLEDGE_DB;
  process.env.OCEANENGINE_KNOWLEDGE_DB=f.storePath;
  t.after(()=>{if (oldPath===undefined) delete process.env.OCEANENGINE_KNOWLEDGE_DB; else process.env.OCEANENGINE_KNOWLEDGE_DB=oldPath;});
  const cfg={id:'desk-next',anchor:'测试主播',goal:'直播付费',accountId:'01',status:'running'};
  assert.equal(dashboardKnowledge(cfg).status,'pending');
  f.start('mine',cfg.goal,1);
  f.round('mine','r1',12,100,1);
  f.action('mine','action-one');
  f.end('mine',20);
  f.sync('mine');
  for (let n=21;n<24;n++) {
    const id='other-'+n;
    f.start(id,cfg.goal,n);
    f.ledger.prepare('UPDATE sessions SET accounts=? WHERE id=?').run('["02"]',id);
    f.ledger.prepare('INSERT INTO rounds VALUES(?,?,?,?)').run(id,'r1','hash',JSON.stringify({totals:{orders:1,spendYuan:2}}));
    f.end(id,31);
    f.sync(id);
  }
  f.start('desk-next',cfg.goal,40);
  const refs=f.sync('desk-next').references;
  assert.deepEqual(refs.map(r=>r.sessionId),['live-mine']);
  const ready=dashboardKnowledge(cfg);
  assert.equal(ready.status,'ready');
  assert.equal(ready.review,null);
  const [ref]=ready.references;
  assert.equal(ref.sessionId,'live-mine');
  assert.equal(ref.revision,1);
  assert.ok(ref.lessons.some(l=>l.evidence.some(e=>e.actionKey==='action-one')));
  assert.doesNotMatch(JSON.stringify(ready),/场内明确依据|receipt_json|synthetic-account-scope/);
  // Simulate a frozen opening from before the account filter was introduced.
  const db=openStore(f.storePath);
  db.prepare('UPDATE sessions SET opening_refs=? WHERE id=?').run(JSON.stringify([
    {sessionId:'live-other-21',revision:1},{sessionId:'live-mine',revision:1}
  ]),'live-desk-next');
  db.close();
  assert.deepEqual(dashboardKnowledge(cfg),ready);
  assert.deepEqual(dashboardKnowledge({...cfg,accountId:'02'}).references,[]);
  assert.equal(dashboardKnowledge({...cfg,status:'stopped'}).status,'pending');
  f.end('desk-next',55);
  f.sync('desk-next');
  const {review}=dashboardKnowledge({...cfg,status:'stopped'});
  assert.equal(review.sessionId,'live-desk-next');
  assert.deepEqual(review.lessons,[]);
  assert.ok(review.coverageNotes.some(s=>s.includes('缺少广告采样')));
});

test('新增私有许可列永不进入知识库收据和证据导出',t=>{
  const f=setup(t);f.start('protected','出单');f.action('protected','toggle');
  f.ledger.exec("ALTER TABLE actions ADD COLUMN managedPermit TEXT; UPDATE actions SET managedPermit='SECRET-CAPABILITY'");
  f.end('protected');f.sync('protected');
  const db=openStore(f.storePath);t.after(()=>db.close());
  const raw=db.prepare("SELECT receipt_json FROM knowledge_live_actions WHERE session_id='live-protected'").get();
  assert.doesNotMatch(raw.receipt_json,/managedPermit|SECRET-CAPABILITY/);
  assert.equal(evidencePage(db,{sessionId:'live-protected',kind:'live-actions'}).rows[0].actionKey,'toggle');
});

test('知识桥对外的收场摘要只发广告证据版本，晚到账务不改变返回内容',async t=>{
  const f=setup(t);f.start('local-accounts','稳定出单');f.round('local-accounts','r1',12,100,1);f.end('local-accounts',20);
  const before=f.sync('local-accounts'),db=openStore(f.storePath);
  try {
    const {writeOrderEvent}=await import('../src/timeline/timeline.mjs');
    writeOrderEvent(db,{sessionId:'live-local-accounts',source:'private-source',eventId:'private-event',
      orderId:'opaque',eventType:'refunded',amountFen:778811,occurredAtMs:ms(19),receivedAtMs:ms(30)});
  } finally {db.close();}
  const after=f.sync('local-accounts');assert.deepEqual(after,before);
  assert.doesNotMatch(JSON.stringify(after),/private-source|private-event|refund|退款|778811|order_coverage|eventCount/iu);
});

test('旧知识收据只读回查同样隔离后来增加的私有许可列',t=>{
  const f=setup(t);f.start('old-proof','出单');f.action('old-proof','example');f.end('old-proof');f.sync('old-proof');
  const db=openStore(f.storePath);t.after(()=>db.close());
  db.prepare("UPDATE knowledge_live_actions SET receipt_json=json_set(receipt_json,'$.secretPermit','PRIVATE-PERMIT')").run();
  assert.doesNotMatch(JSON.stringify(evidencePage(db,{sessionId:'live-old-proof',kind:'live-actions'})),/secretPermit|PRIVATE-PERMIT/);
  assert.ok(db.prepare("SELECT 1 FROM knowledge_live_actions WHERE receipt_json LIKE '%PRIVATE-PERMIT%'").get(),'旧原始记录不改写');
});
