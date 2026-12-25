import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync,constants } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { policySchema } from '../src/delivery/evaluate.mjs';
import { shadowSchema } from '../src/delivery/shadow.mjs';
import { enqueueJob, jobsSchema } from '../src/runtime/jobs.mjs';
import { createSession, openStore, recordObservation } from '../src/runtime/store.mjs';
import { getReview,saveReview } from '../src/knowledge/library.mjs';
import { buildReview } from '../src/knowledge/review.mjs';
import { requestClose, runNext } from '../src/runtime/worker.mjs';
import { timelineSchema,writeOrderEvent } from '../src/timeline/timeline.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const epoch = Date.parse('2026-06-01T12:00:00Z');
const account = {accountId:'901', edition:'zhiqing'};

function databasePath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ad-knowledge-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return join(dir, 'knowledge.sqlite');
}

function config(id, startedAtMs, changes = {}) {
  return {id, anchor:'测试主播甲', goal:'首单成本', roomId:'测试直播间', timeZone:'UTC',
    mode:'readonly', startedAtMs, accounts:[account], ...changes};
}

function command(path, name, data) {
  const result = spawnSync(process.execPath, [cli, name, path], {
    input:JSON.stringify(data), encoding:'utf8', timeout:8_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || 'CLI 退出码 ' + result.status);
  return JSON.parse(result.stdout);
}

async function consumeWithCli(path, until) {
  const child = spawn(process.execPath, [cli, 'work', path], {stdio:['ignore','pipe','pipe']});
  const closed = once(child, 'close');
  const lines = createInterface({input:child.stdout});
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8_000);
  try {
    for await (const line of lines) {
      const row = JSON.parse(line);
      assert.equal(row.state, 'done', row.error);
      if (row.kind === until) {
        child.kill('SIGTERM');
        assert.deepEqual(await closed, [0,null], errors);
        return row;
      }
    }
    assert.fail('工作进程提前退出，预期任务 ' + until + ' ' + errors);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

function enqueueAndRun(db, sessionId, at, kind, key, payload = {}) {
  enqueueJob(db, {sessionId, kind, key, payload, runAtMs:at});
  const result = runNext(db, {workerId:'knowledge-test', clock:() => at});
  assert.equal(result?.kind, kind);
  assert.equal(result.state, 'done', result.error);
  return result;
}

function begin(db, input) {
  createSession(db, input);
  return enqueueAndRun(db, input.id, input.startedAtMs, 'session.start', 'start');
}

function close(db, sessionId, at) {
  const clock = () => at;
  requestClose(db, {sessionId, key:'close', requestedAtMs:at}, {clock});
  const result = runNext(db, {workerId:'knowledge-test', clock});
  assert.equal(result?.kind, 'session.close');
  assert.equal(result.state, 'done', result.error);
}

function pay(db, sessionId, at, n) {
  enqueueAndRun(db, sessionId, at, 'order.event', 'payment-'+n, {
    source:'测试商户', eventId:sessionId+'-paid-'+n, orderId:sessionId+'-order-'+n,
    eventType:'paid', occurredAtMs:at, amountFen:9900,
  });
}

function drain(db, at) {
  for (let i=0; i<20; i++) {
    const job = runNext(db, {workerId:'knowledge-test', clock:() => at});
    if (job === null) return;
    assert.equal(job.state, 'done', job.error);
  }
  assert.fail('该回放样本的待办任务未排空');
}

function recordMaterial(db,sessionId,key,minute,materialId) {
  const at=epoch+minute*60000;
  recordObservation(db,{sessionId,...account,sampleKey:key,observedAt:new Date(at).toISOString(),
    raw:{accountId:account.accountId,day:'2026-06-01',projects:[{id:'41',spend:5,pay:1,
      materialCount:1,materials:[{id:materialId,spend:5,pay:1}]}]}},{clock:()=>at});
}

test('收场补单沿用原采样的素材结论，换轮及事务回滚都重新核对证据', t => {
  const db=openStore(databasePath(t));
  t.after(()=>db.close());
  const sessionId='material-review';
  begin(db,config(sessionId,epoch));
  const material=review=>review.lessons.find(lesson=>lesson.topic==='material').evidence[0];
  recordMaterial(db,sessionId,'one',1,'51');
  close(db,sessionId,epoch+120000);
  db.exec('BEGIN');
  try { material(buildReview(db,sessionId)).materialId='changed-by-reader'; }
  finally { db.exec('ROLLBACK'); }
  db.setAuthorizer((op,table,column)=>op===constants.SQLITE_READ && table==='observations' && column==='snapshot_json'
    ? constants.SQLITE_DENY : constants.SQLITE_OK);
  try {
    pay(db,sessionId,epoch+150000,1);
    const review=getReview(db,sessionId);
    assert.equal(review.summary.orders.paidOrders,1);
    assert.equal(material(review).materialId,'51');
  } finally { db.setAuthorizer(null); }
  db.exec('BEGIN');
  try {
    recordMaterial(db,sessionId,'two',3,'52');
    assert.equal(material(getReview(db,sessionId)).materialId,'52');
  } finally { db.exec('ROLLBACK'); }
  assert.equal(material(buildReview(db,sessionId)).materialId,'51');
  recordMaterial(db,sessionId,'two',3,'53');
  assert.equal(material(getReview(db,sessionId)).materialId,'53');
});

test('独立读取在另一个连接删除采样时仍使用同一版采样标识和内容', t => {
  const path=databasePath(t), db=openStore(path), writer=openStore(path);
  t.after(()=>{ writer.close(); db.close(); });
  const sessionId='standalone-review';
  createSession(db,config(sessionId,epoch));
  recordMaterial(db,sessionId,'one',1,'51');
  // Commit the competing write immediately after SQLite returns the selected sample.
  const reader={isTransaction:false,prepare(sql) {
    const query=db.prepare(sql);
    return {get(...args) {
      const row=query.get(...args);
      if (row?.sampleKey==='one') writer.exec('BEGIN IMMEDIATE; DELETE FROM observation_entities; DELETE FROM observations; COMMIT');
      return row;
    }};
  }};
  const evidence=buildReview(reader,sessionId).lessons.find(lesson=>lesson.topic==='material').evidence[0];
  assert.deepEqual([evidence.sampleKey,evidence.materialId],['one','51']);
  assert.equal(buildReview(db,sessionId).summary.observationCount,0);
});

test('正式 CLI 开场、采集、收场、复盘，并按原广告追溯素材和跨页订单', async t => {
  const path = databasePath(t);
  const source = config('cli-session', epoch);
  const scope = {sessionId:source.id};
  command(path, 'session', source);
  command(path, 'enqueue', {...scope, kind:'session.start', key:'start', payload:{}, runAtMs:epoch});
  const opened = await consumeWithCli(path,'session.start');
  assert.deepEqual(opened.openingReferences, []);
  const observed = {...scope, ...account, sampleKey:'round-1', observedAt:new Date(epoch + 60_000).toISOString(),
    raw:{accountId:account.accountId, day:'2026-06-01', updated:'06-01 12:01更新',
      funnelColumns:{available:['进入直播间人数'],missing:['进房率'],added:[],derivable:[]}, projects:[
      {id:'501', name:'测试计划', switchOn:true, spend:180, impr:2000, clicks:86, pay:2, materialCount:1,
        funnel:{'进入直播间人数':37,'进房率':null},
        materials:[{id:'601', name:'测试视频', switchOn:true, spend:120, impr:1300, clicks:60, pay:1}]},
    ]}};
  assert.equal(command(path, 'observe', observed).created, true);
  assert.equal(command(path, 'observe', observed).created, false);
  for (const id of ['one', 'two']) {
    command(path, 'enqueue', {...scope, kind:'order.event', key:id, runAtMs:epoch, payload:{
      source:'测试商户', eventId:id, orderId:id, eventType:'paid', occurredAtMs:epoch+5, amountFen:3000,
    }});
  }
  const request = {...scope, key:'close', requestedAtMs:epoch+90_000};
  command(path, 'close', request);
  await consumeWithCli(path, 'session.close');
  const review = command(path, 'review', scope);
  assert.equal(review.sessionId, source.id);
  assert.equal(review.summary.observationCount, 1);
  assert.equal(review.summary.funnelObservationCount, 1);
  assert.equal(review.summary.orders.paidOrders, 2);
  assert.equal(review.summary.receiptCount, 0);
  assert.ok(review.lessons.some(lesson => lesson.evidence?.length));
  assert.equal(command(path, 'close', request).created, false);
  assert.deepEqual(command(path, 'review', scope), review);
  const samples = command(path, 'review-evidence', {...scope, kind:'observations'});
  assert.equal(samples.rows.length, 1);
  const adScope = {...scope, ...account, sampleKey:'round-1'};
  const ads = command(path,'review-evidence', {...adScope, kind:'ads'});
  const materials = command(path,'review-evidence', {...adScope, entityId:'501', kind:'materials'});
  assert.equal(ads.rows[0].id, '501');
  assert.deepEqual(ads.rows[0].funnel, {'进入直播间人数':37,'进房率':null});
  assert.deepEqual(ads.funnelColumns, observed.raw.funnelColumns);
  assert.equal(materials.rows[0].id, '601');
  assert.equal(materials.rows[0].metrics.spendFen,12000);
  assert.equal(materials.coverage.type,'selected');
  assert.throws(() => command(path,'review-evidence', {...adScope, accountId:'902', kind:'ads'}));
  const query = {...scope, kind:'orders', limit:1};
  const first = command(path, 'review-evidence', query);
  assert.equal(first.rows.length, 1);
  assert.ok(first.nextCursor);
  const second = command(path, 'review-evidence', {...query, cursor:first.nextCursor});
  assert.equal(second.rows.length, 1);
  assert.deepEqual([first.rows[0].eventId,second.rows[0].eventId].sort(), ['one','two']);
  assert.equal(second.nextCursor, null);
  assert.throws(() => command(path, 'review-evidence', {...scope, kind:'actions', cursor:first.nextCursor}));
});

function shareableSample(db,sessionId,at) {
  return recordObservation(db,{sessionId,...account,sampleKey:'shareable',observedAt:new Date(at).toISOString(),
    raw:{accountId:account.accountId,day:'2026-06-01',projects:[{id:'41',spend:5,pay:1,materialCount:0,materials:[]}]}},{clock:()=>at});
}

test('开场仅带入开场前已结束的同主播同目标场次，重放保持首次引用', t => {
  const path = databasePath(t);
  const db = openStore(path);
  t.after(() => db.close());
  let at = epoch;
  for (const [id,changes] of [['older-match',{}],['eligible-a',{}],['other-anchor',{anchor:'测试主播乙'}],
    ['other-goal',{goal:'关键点击'}],['without-goal',{goal:undefined}],['eligible-b',{}],['eligible-c',{}]]) {
    begin(db, config(id, at, changes));
    pay(db, id, at+1, 1);
    shareableSample(db,id,at+1);
    close(db, id, at+2);
    at += 100;
  }
  begin(db, config('no-evidence',at));
  close(db, 'no-evidence',at+1);
  at += 100;
  begin(db, config('shadow-evidence',at,{mode:'shadow'}));
  pay(db, 'shadow-evidence',at+1,1);
  close(db, 'shadow-evidence',at+2);
  at += 100;
  begin(db, config('still-running', at));
  pay(db, 'still-running', at+1, 1);
  const next = config('next', at+100);
  const futureId = 'closed-after-next-start';
  begin(db, config(futureId, at+10));
  pay(db, futureId, at+11, 1);
  close(db, futureId, next.startedAtMs+1);
  const {openingReferences} = begin(db, next);
  assert.deepEqual(openingReferences.map(item => item.sessionId).sort(), ['eligible-a','eligible-b','eligible-c']);
  assert.ok(openingReferences.every(item => item.goal === next.goal && item.mode === 'readonly' &&
    !Object.hasOwn(item.summary,'orders') && item.lessons.length > 0 && Number.isInteger(item.revision)));
  assert.deepEqual(command(path, 'status', {sessionId:next.id}).openingReferences, openingReferences);
  assert.throws(() => createSession(db, {...next, goal:'另一个目标'}), /冲突/);
  assert.throws(() => createSession(db, config('bad',at,{goal:{label:'首单成本'}})));
  assert.equal(createSession(db, next).created, false);
  const noGoal = begin(db, config('unspecified', next.startedAtMs+5, {goal:undefined}));
  assert.deepEqual(noGoal.openingReferences, []);
});

test('空场不生成经验，收场后到达的支付修订历史复盘，不回写已开场的引用', t => {
  const path = databasePath(t);
  const db = openStore(path);
  t.after(() => db.close());
  const empty = config('empty', epoch);
  begin(db, empty);
  close(db, empty.id, epoch+1);
  const blank = command(path, 'review', {sessionId:empty.id});
  assert.deepEqual(blank.lessons, []);
  assert.equal(blank.summary.observationCount, 0);
  assert.equal(blank.summary.orders.eventCount, 0);

  const source = config('history', epoch+10);
  begin(db, source);
  pay(db, source.id, epoch+11, 1);
  shareableSample(db,source.id,epoch+11);
  close(db, source.id, epoch+12);
  const prior = command(path, 'review', {sessionId:source.id});
  const next = config('already-open', epoch+20);
  const initial = begin(db, next).openingReferences;
  assert.equal(initial.find(row => row.sessionId === source.id).revision, prior.revision);

  const late = {source:'测试商户', eventId:'late', orderId:'late', eventType:'paid',
    occurredAtMs:epoch+11, amountFen:5500};
  enqueueAndRun(db, source.id, epoch+30, 'order.event', 'late-arrival', late);
  const revised = command(path, 'review', {sessionId:source.id});
  assert.ok(revised.revision > prior.revision);
  assert.equal(revised.summary.orders.paidOrders, 2);
  assert.deepEqual(command(path,'review',{sessionId:source.id,revision:prior.revision}),prior);
  enqueueAndRun(db, source.id, epoch+31, 'order.event', 'repeat-late-event', late);
  assert.equal(command(path, 'review', {sessionId:source.id}).revision, revised.revision);
  const replay = enqueueAndRun(db, next.id, epoch+32, 'session.start', 'repeat-start');
  assert.deepEqual(replay.openingReferences, initial);
  assert.deepEqual(command(path, 'status', {sessionId:next.id}).openingReferences, initial);
  const later = begin(db, config('later', epoch+50)).openingReferences;
  assert.deepEqual(later.find(row => row.sessionId === source.id),initial.find(row => row.sessionId === source.id),
    '仅后台账务变化不会改变分享版、时间或排序');
});

test('迟到订单和话术每次提交的复盘与完整重算一致，跨商户、同时间和旧库按同一规则处理',t=>{
  const path=databasePath(t),db=openStore(path),sid='late';
  t.after(()=>db.close());
  begin(db,config(sid,epoch));
  pay(db,sid,epoch+1,0);
  close(db,sid,epoch+1);
  let revision=1;
  function check() {
    const stored=getReview(db,sid), full=buildReview(db,sid);
    assert.equal(stored.revision,revision);
    assert.equal(JSON.stringify({summary:stored.summary,lessons:stored.lessons}),JSON.stringify(full));
  }
  // An ordinary first close leaves the same layout as an older v2 database.
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'review_order_*'").get(),undefined);
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.equal(saveReview(db,sid,epoch+2).revision,revision);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'review_order_*'").get().n,4);
  } finally { db.exec('ROLLBACK'); }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'review_order_*'").get(),undefined);
  const event=(source,eventId,eventType,receivedAtMs)=>({source,eventId,eventType,receivedAtMs,
    orderId:'same-order-number',occurredAtMs:epoch});
  const orders=[
    event('B','z','paid',epoch+4),event('B','y','paid',epoch+3),event('A','y','refunded',epoch+4),
    event('A','x','cancelled',epoch+4),event('A','w','paid',epoch+2),event('B','v','refunded',epoch+4),
  ];
  for (const row of orders) {
    enqueueAndRun(db,sid,epoch+10,'order.event','order-'+row.eventId+row.source,row);
    revision++; check();
  }
  assert.deepEqual(getReview(db,sid).lessons.at(-1).evidence.at(-1),{kind:'orders',source:'A',eventId:'x'});
  for (const [i,isFinal] of [false,true].entries()) {
    db.setAuthorizer((op,table,column)=>op===constants.SQLITE_READ && table==='timeline_order_events' && column && column!=='session_id'
      ? constants.SQLITE_DENY : constants.SQLITE_OK);
    try {
      enqueueAndRun(db,sid,epoch+12,'transcript.segment','seg-'+i,{source:'asr',segmentId:'one',revision:i,
        startMs:epoch,endMs:epoch+1,text:'晚到的转录',isFinal});
    } finally { db.setAuthorizer(null); }
    revision++; check();
  }
  enqueueAndRun(db,sid,epoch+13,'order.event','duplicate',orders[0]);
  check();
  assert.equal(saveReview(db,sid,epoch+13).revision,revision);
  // A failed publication rolls the inserted event and its derived counts back before retrying.
  db.exec("CREATE TRIGGER stop_late_review BEFORE INSERT ON session_reviews BEGIN SELECT RAISE(ABORT,'test refusal'); END");
  const later=event('C','later','paid',epoch+20);
  enqueueJob(db,{sessionId:sid,kind:'order.event',key:'rollback',payload:later,runAtMs:epoch+20});
  assert.equal(runNext(db,{workerId:'test',clock:()=>epoch+20}).state,'queued');
  check();
  assert.equal(db.prepare("SELECT 1 FROM timeline_order_events WHERE source='C'").get(),undefined);
  db.exec('DROP TRIGGER stop_late_review');
  assert.equal(runNext(db,{workerId:'test',clock:()=>epoch+2000}).state,'done');
  revision++; check();
  // Older writers on another connection go through the same SQLite triggers.
  const old=new DatabaseSync(path);
  try {
    old.prepare("UPDATE timeline_order_events SET event_type='click' WHERE source='C' AND event_id='later'").run();
    saveReview(db,sid,epoch+3000); revision++; check();
    old.prepare("DELETE FROM timeline_order_events WHERE source='C' AND event_id='later'").run();
    saveReview(db,sid,epoch+3001); revision++; check();
    old.prepare("INSERT OR REPLACE INTO timeline_order_events SELECT session_id,source,event_id,order_id,'click',occurred_at_ms,received_at_ms,amount_fen FROM timeline_order_events WHERE source='A' AND event_id='x'").run();
    saveReview(db,sid,epoch+3002); revision++; check();
    createSession(db,config('other',epoch));
    old.prepare("INSERT OR REPLACE INTO timeline_order_events SELECT 'other',source,event_id,'another-order',event_type,occurred_at_ms,received_at_ms,amount_fen FROM timeline_order_events WHERE source='A' AND event_id='x'").run();
    saveReview(db,sid,epoch+3003); revision++; check();
    old.prepare("DELETE FROM timeline_order_events WHERE session_id='other'").run();
    createSession(db,config('before-late',epoch));
    old.prepare("INSERT OR REPLACE INTO timeline_order_events SELECT 'before-late',source,event_id,'older-order',event_type,occurred_at_ms,received_at_ms,amount_fen FROM timeline_order_events WHERE source='A' AND event_id='w'").run();
    saveReview(db,sid,epoch+3004); revision++; check();
    writeOrderEvent(old,{sessionId:sid,...event('A','old-writer','cancelled',epoch+3500)});
    saveReview(db,sid,epoch+3500); revision++; check();
  } finally {old.close();}
});

test('影子止损经验可回查同一计划的前后两轮、策略决定与关闭收据', t => {
  const path = databasePath(t);
  const db = openStore(path);
  t.after(() => db.close());
  const session = config('shadow-history',epoch,{mode:'shadow',budgetLimitFen:80_000});
  const scope = {sessionId:session.id};
  begin(db,session);
  enqueueAndRun(db,session.id,epoch,'delivery.launch','launch',{
    ...account, planKey:'primary', template:{id:'template',revision:1,name:'测试模板'},
    budgetFen:30_000,bidFen:1000,policy:{refEntityId:'501',policyVersion:'test-v1',
      stopLossFen:5_000,maxAgeMs:180_000},
  });
  for (const [sampleKey,minute,spend] of [['baseline',1,100],['after',2,180]]) {
    const at = epoch + minute*60_000 + 5_000;
    recordObservation(db,{...scope,...account,sampleKey,observedAt:new Date(at).toISOString(),
      raw:{accountId:account.accountId,day:'2026-06-01',updated:'06-01 12:0'+minute+'更新',
        projects:[{id:'501',name:'测试计划',switchOn:true,spend,impr:3000,clicks:100,pay:0,
          materialCount:0,materials:[]}]},
    },{clock:()=>at});
    drain(db,at);
  }
  close(db, session.id, epoch+180_000);
  drain(db, epoch+180_000);
  const review = command(path,'review',scope);
  assert.equal(review.summary.decisionCount,2);
  const lesson = review.lessons.find(row => row.topic === 'stop_loss');
  assert.ok(lesson);
  const snapshots = lesson.evidence.filter(row => row.kind === 'observations');
  assert.deepEqual(snapshots.map(row => row.sampleKey).sort(),['after','baseline']);
  for (const reference of lesson.evidence) {
    const page = command(path,'review-evidence',{...scope,...reference});
    assert.equal(page.rows.length,1);
    const row = page.rows[0];
    if (reference.kind === 'decisions') {
      assert.equal(row.reason,'zero_new_platform_paid');
      assert.equal(row.deltaSpendFen,8000);
      assert.equal(row.deltaPaidCount,0);
    }
    if (reference.kind === 'actions') {
      assert.deepEqual([row.mode,row.outcome,row.before.enabled,row.after.enabled],['shadow','simulated',true,false]);
    }
  }
  assert.ok(lesson.evidence.some(row => row.kind === 'decisions'));
  assert.ok(lesson.evidence.some(row => row.kind === 'actions'));
});

// 保存 v1 的场次与观测表定义，使迁移用例从原有表结构启动。
const versionOneSessionSchema = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL, anchor TEXT NOT NULL, time_zone TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('readonly','shadow')),
    status TEXT NOT NULL CHECK(status IN ('preparing','running','closing','closed')),
    started_at_ms INTEGER NOT NULL, budget_limit_fen INTEGER NOT NULL CHECK(budget_limit_fen >= 0)
  ) STRICT;
  CREATE TABLE session_accounts (
    session_id TEXT NOT NULL REFERENCES sessions(id), account_id TEXT NOT NULL,
    edition TEXT NOT NULL CHECK(edition IN ('legacy','zhiqing')),
    PRIMARY KEY(session_id,account_id), UNIQUE(session_id,account_id,edition)
  ) STRICT;
  CREATE TABLE observations (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, sample_key TEXT NOT NULL,
    observed_ms INTEGER NOT NULL, ingested_ms INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL,
    stat_date TEXT NOT NULL, platform_updated TEXT, platform_updates_json TEXT NOT NULL,
    reconciliation TEXT NOT NULL, time_zone TEXT NOT NULL,
    PRIMARY KEY(session_id,account_id,edition,sample_key),
    FOREIGN KEY(session_id,account_id,edition) REFERENCES session_accounts(session_id,account_id,edition)
  ) STRICT;
  CREATE INDEX observations_by_time ON observations(session_id,account_id,edition,observed_ms DESC,sample_key DESC);
  CREATE TABLE observation_entities (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, sample_key TEXT NOT NULL,
    entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, spend_fen INTEGER, paid_count INTEGER, enabled INTEGER,
    PRIMARY KEY(session_id,account_id,edition,sample_key,entity_id),
    FOREIGN KEY(session_id,account_id,edition,sample_key) REFERENCES observations(session_id,account_id,edition,sample_key)
  ) STRICT;
`;
test('旧库只读查询不触发迁移，首次写入后恢复旧场，无目标的历史场次不自动匹配', t => {
  const path = databasePath(t);
  const old = config('v1-closed',epoch,{goal:undefined});
  const observedAt = new Date(epoch).toISOString();
  const key = {sessionId:old.id,...account,sampleKey:'v1-round'};
  const metrics = {spendFen:1200,impressions:100,clicks:4,paidCount:1};
  const v1Snapshot = {schemaVersion:1,edition:account.edition,accountId:account.accountId,statDate:'2026-06-01',
    timeZone:old.timeZone,observedAt,platformUpdatedAt:null,listReadAt:null,
    coverage:{type:'minimum_spend',entityType:'project',minSpendFen:10},platformUpdates:[],accountSpendFen:null,
    filteredSummary:null,listReconciliation:'unavailable',entities:[{type:'project',id:'501',projectId:'501',name:'旧计划',
      status:null,enabled:true,metrics,settings:[{ownerType:'project',ownerId:'501',budgetRaw:null,bidRaw:null}],
      materials:{coverage:'empty',totalCount:0,observedAt:null,rows:[]}}]};
  const originalJson = JSON.stringify(v1Snapshot);
  const raw = {accountId:account.accountId,day:v1Snapshot.statDate,projects:[
    {id:'501',name:'旧计划',switchOn:true,spend:12,impr:100,clicks:4,pay:1,materialCount:0,materials:[]}]};
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec([versionOneSessionSchema, jobsSchema, shadowSchema, timelineSchema, policySchema].join('\n'));
    legacy.exec('PRAGMA application_id=0x41444f50; PRAGMA user_version=1');
    legacy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)').run(old.id,old.roomId,old.anchor,old.timeZone,
      old.mode,'closed',old.startedAtMs,0);
    legacy.prepare('INSERT INTO session_accounts VALUES (?,?,?)').run(old.id,account.accountId,account.edition);
    legacy.prepare('INSERT INTO timeline_order_events VALUES (?,?,?,?,?,?,?,?)').run(
      old.id,'旧来源','payment-1','order-1','paid',epoch+1,epoch+1,8000);
    const v1Digest = createHash('sha256').update(originalJson).digest('hex');
    legacy.prepare('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      old.id,account.accountId,account.edition,key.sampleKey,epoch,epoch,v1Digest,originalJson,
      v1Snapshot.statDate,null,'[]','unavailable',old.timeZone);
    legacy.prepare('INSERT INTO observation_entities VALUES(?,?,?,?,?,?,?,?,?)').run(
      old.id,account.accountId,account.edition,key.sampleKey,'501','project',1200,1,1);
  } finally { legacy.close(); }

  assert.equal(command(path,'status',{sessionId:old.id}).status, 'closed');
  const inspect = new DatabaseSync(path, {readOnly:true});
  try { assert.equal(inspect.prepare('PRAGMA user_version').get().user_version,1); }
  finally { inspect.close(); }

  const db = openStore(path);
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);
  assert.equal(createSession(db,old).created,false);
  // 升级后空闲 worker 可以消费旧场的补建任务。
  const now = Date.now() + 1_000;
  drain(db, now);
  const result = command(path,'review',{sessionId:old.id});
  assert.equal(result.summary.orders.paidOrders,1);
  assert.equal(result.summary.funnelObservationCount,0);
  const ingest = packet => recordObservation(db,{...key,observedAt,raw:packet},{clock:()=>now+2});
  assert.equal(ingest(raw).created,false);
  assert.equal(command(path,'review',{sessionId:old.id}).revision,result.revision);
  const withFunnel = {...raw,projects:[{...raw.projects[0],funnel:{'进入直播间人数':3}}]};
  assert.throws(() => ingest({...withFunnel,projects:[{...withFunnel.projects[0],spend:13}]}), /观测内容冲突/);
  assert.equal(ingest(withFunnel).enriched,true);
  assert.equal(ingest(withFunnel).created,false);
  assert.throws(() => ingest({...withFunnel,projects:[{...withFunnel.projects[0],funnel:{'进入直播间人数':4}}]}), /观测内容冲突/);
  const after = command(path,'review',{sessionId:old.id});
  assert.ok(after.revision > result.revision);
  assert.equal(after.summary.funnelObservationCount,1);
  assert.equal(command(path,'review',{sessionId:old.id,revision:result.revision}).summary.funnelObservationCount,0);
  const ad = command(path,'review-evidence',{...key,kind:'ads'}).rows[0];
  assert.deepEqual(ad.metrics,metrics);
  assert.deepEqual(ad.funnel,{'进入直播间人数':3});
  const freshKey = {...key,sampleKey:'new-format'};
  recordObservation(db,{...freshKey,observedAt,raw},{clock:()=>now+3});
  assert.throws(() => recordObservation(db,{...freshKey,observedAt,raw:withFunnel},{clock:()=>now+4}), /观测内容冲突/);
  const started = begin(db,config('after-migration',now+100));
  assert.deepEqual(started.openingReferences,[]);
});

test('历史退款、原始订单和仅由它们产生的修订均不改变开场参考；原始事件仍可本机查阅',t=>{
  const db=openStore(databasePath(t));t.after(()=>db.close());
  const source='public-slice';
  begin(db,config(source,epoch));recordMaterial(db,source,'one',1,'51');close(db,source,epoch+120000);
  const before=begin(db,config('before-private',epoch+130000)).openingReferences.find(x=>x.sessionId===source);
  assert.ok(before);
  const event={source:'private-shop',orderId:'private-order',eventId:'private-change',amountFen:73911,eventType:'refunded',occurredAtMs:epoch+2000};
  enqueueAndRun(db,source,epoch+150000,'order.event','private-change',event);
  const after=begin(db,config('after-private',epoch+180000)).openingReferences.find(x=>x.sessionId===source);
  assert.deepEqual(after,before);assert.doesNotMatch(JSON.stringify(after),/73911|private-change|refunded|退款|order_coverage|"orders"|eventCount/iu);
  assert.equal(db.prepare("SELECT amount_fen FROM timeline_order_events WHERE event_id='private-change'").get().amount_fen,73911);
});

test('旧广告主题和任意缺口文字不会把未标明来源的旧经营数字变成新知识',async t=>{
  const {sharingDocument}=await import('../src/knowledge/business-privacy.mjs');
  const fake=n=>({anchor:'合成主播',goal:'归因',mode:'readonly',summary:{accountCount:1,observationCount:1,
    coverageNotes:['参考旧指标 '+n]},lessons:[{topic:'ad_observation',title:'遗留数值 '+n,finding:'旧业绩 '+n,
    nextCheck:'使用 '+n,evidence:[{kind:'ads',accountId:'1',sampleKey:'r1',entityId:'7'}]}]});
  const a=sharingDocument(fake(625801)),b=sharingDocument(fake(625802));
  assert.doesNotMatch(JSON.stringify(a),/625801/);assert.deepEqual(a,b);
});
