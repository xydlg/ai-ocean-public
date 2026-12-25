import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyShadowAction, listOpenShadowPlans, listShadowPlans, shadowSchema } from '../src/delivery/shadow.mjs';

function database(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, budget_limit_fen INTEGER);
    CREATE TABLE IF NOT EXISTS session_accounts(session_id TEXT, account_id TEXT, edition TEXT, PRIMARY KEY(session_id,account_id,edition));
  `);
  db.exec(shadowSchema);
  return db;
}

function seed(db) {
  db.exec(`INSERT INTO sessions VALUES ('s','shadow','running',10000),('other','shadow','running',10000),('read','read_only','running',10000);
    INSERT INTO session_accounts VALUES ('s','1001','legacy'),('s','1002','zhiqing'),('other','1001','legacy'),('read','1001','legacy')`);
}

const scope = {sessionId:'s',accountId:'1001',edition:'legacy'};
const create = {...scope,key:'seed',action:'create',planKey:'plan:one',
  template:{id:'t',revision:1,name:'模板',materialIds:['1'.repeat(19)]},budgetFen:6000,bidFen:300};
const change = (key, action, expected, value) => ({...scope, planKey:create.planKey,key,action,expected,value});

test('模板与计划独立按账户和版本归属，本地建投、调价、暂停的收据均可复读', t => {
  const db = database(t); seed(db);
  const made = applyShadowAction(db, create, {nowMs:1470});
  assert.equal(made.outcome, 'simulated');
  assert.deepEqual(made.after, {planKey:create.planKey,template:create.template,budgetFen:6000,bidFen:300,enabled:false});
  assert.equal(applyShadowAction(db, create).replayed, true);
  const saved = db.prepare('SELECT recorded_at_ms,request,account_id FROM shadow_receipts WHERE action_key=?').get(create.key);
  assert.equal(saved.recorded_at_ms,1470);
  assert.equal(saved.account_id,scope.accountId);
  assert.equal(JSON.parse(saved.request).budgetFen,create.budgetFen);
  assert.throws(() => applyShadowAction(db,{...create,bidFen:301}), /动作键/);
  const next = change('bid','set_bid',300,310);
  assert.equal(applyShadowAction(db,next).after.bidFen,310);
  assert.equal(applyShadowAction(db,change('stale','set_bid',300,320)).outcome,'conflict');
  assert.equal(applyShadowAction(db,change('same','set_bid',310,310)).outcome,'unchanged');
  applyShadowAction(db,change('on','set_enabled',false,true));
  assert.deepEqual(listOpenShadowPlans(db,{sessionId:'s'}),[{accountId:'1001',edition:'legacy',planKey:'plan:one'}]);
  assert.deepEqual(listOpenShadowPlans(db,{sessionId:'other'}),[]);
  assert.equal(listShadowPlans(db,scope)[0].bidFen,310);
  assert.deepEqual(listShadowPlans(db,{...scope,afterKey:'plan:one'}),[]);
  assert.equal(applyShadowAction(db,{...create,key:'duplicate-plan'}).outcome, 'conflict');
  const changedTemplate={...create.template,name:'另一份'};
  assert.equal(applyShadowAction(db,{...create,key:'another-template',planKey:'p2',template:changedTemplate}).reason,'template_revision_changed');
  assert.deepEqual(db.prepare('SELECT allocated_fen FROM shadow_allocations').get().allocated_fen,6000);
  assert.throws(() => applyShadowAction(db,{...create,edition:'zhiqing'}),/不匹配/);
  assert.throws(() => applyShadowAction(db,{...create,sessionId:'read'}),/模拟场次/);
});

test('预算按场次跨账户预留，拒绝超限，调降释放差额，相同键的旧收据不重新执行',t => {
  const db=database(t);seed(db);
  applyShadowAction(db,create);
  const second={...create,accountId:'1002',edition:'zhiqing',key:'second'};
  assert.equal(applyShadowAction(db,second).reason,'session_budget');
  assert.equal(applyShadowAction(db,change('reduce','set_budget',6000,4000)).outcome,'simulated');
  assert.equal(applyShadowAction(db,second).outcome,'blocked');
  assert.equal(applyShadowAction(db,{...second,key:'replanned'}).outcome,'simulated');
  assert.equal(applyShadowAction(db,change('raise','set_budget',4000,4001)).reason,'session_budget');
  assert.equal(db.prepare('SELECT allocated_fen FROM shadow_allocations').get().allocated_fen,10000);
  assert.equal(applyShadowAction(db,{...create,sessionId:'other'}).outcome,'simulated');
  for(const bad of [1.5,0,-1,Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>applyShadowAction(db,{...create,key:'bad',budgetFen:bad}),/整数/);
  }
});

test('收场只允许关闭模拟计划，开启清单包含所有账户且受批量上限约束',t => {
  const db=database(t);seed(db);
  db.exec("UPDATE sessions SET status='preparing' WHERE id='s'");
  applyShadowAction(db,create);
  assert.equal(applyShadowAction(db,change('too-early','set_enabled',false,true)).reason,'session_stage');
  db.exec("UPDATE sessions SET status='running' WHERE id='s'");
  applyShadowAction(db,change('start','set_enabled',false,true));
  applyShadowAction(db,{...create, accountId:'1002',edition:'zhiqing',budgetFen:3000,key:'other-account'});
  applyShadowAction(db,{...change('start-2','set_enabled',false,true), accountId:'1002',edition:'zhiqing'});
  db.exec("UPDATE sessions SET status='closing' WHERE id='s'");
  assert.equal(applyShadowAction(db,change('close-bid','set_bid',300,301)).outcome,'blocked');
  assert.equal(applyShadowAction(db,change('close-on','set_enabled',false,true)).outcome,'blocked');
  for(let i=0;i<2;i++) {
    const [open]=listOpenShadowPlans(db,{sessionId:'s',limit:1});
    assert.ok(open);
    assert.equal(applyShadowAction(db,{...change('end-'+i,'set_enabled',true,false),...open}).outcome,'simulated');
  }
  assert.deepEqual(listOpenShadowPlans(db,{sessionId:'s'}),[]);
  db.exec("UPDATE sessions SET status='closed' WHERE id='s'");
  assert.equal(applyShadowAction(db,change('end-0','set_enabled',true,false)).replayed,true);
  assert.equal(applyShadowAction(db,change('after-close','set_enabled',false,true)).outcome,'blocked');
});

test('外层任务回滚可撤回动作和预算，保存点失败不污染外层事务',t => {
  const db=database(t);seed(db);
  db.exec('BEGIN IMMEDIATE');
  applyShadowAction(db,create);
  assert.throws(()=>applyShadowAction(db,{...create,budgetFen:4000}),/动作键/);
  assert.equal(db.isTransaction,true);
  assert.equal(listShadowPlans(db,scope).length,1);
  db.exec('ROLLBACK');
  for(const table of ['shadow_plans','shadow_allocations','shadow_templates','shadow_receipts']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM '+table).get().c,0);
  }
  assert.equal(applyShadowAction(db,create).outcome,'simulated');
});

test('第二连接在写锁下无法超额占用，数据库重开后沿用原回执',t => {
  const directory=mkdtempSync(join(tmpdir(),'ai-shadow-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'shadow.db');
  const db=database(t,path);seed(db);const other=database(t,path);
  db.exec('BEGIN IMMEDIATE');
  applyShadowAction(db,create);
  other.exec('PRAGMA busy_timeout=1');
  const rival={...create,accountId:'1002',edition:'zhiqing',key:'second'};
  assert.throws(()=>applyShadowAction(other,rival),/locked/);
  db.exec('COMMIT');
  assert.equal(applyShadowAction(other,rival).outcome,'blocked');
  assert.equal(applyShadowAction(other,create).replayed,true);
  assert.equal(other.prepare('SELECT count(*) AS count FROM shadow_plans').get().count,1);
});
