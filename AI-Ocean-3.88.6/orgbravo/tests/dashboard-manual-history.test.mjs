import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {historicalManualReceipts, matchesHistoricalManualReceipt} from '../scripts/dashboard-manual-history.mjs';
import {importCompanyHistory} from '../src/dashboard/company-history.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const ledgerId='desk-history-fixture', accountId='0011', anchor='离线主播', projectId='022';
const opened=Date.parse('2026-01-02T01:00:00Z'), startedMs=opened+100, closedMs=opened+60_000;
const stamp=offset=>new Date(opened+offset).toISOString();
const onceId=key=>'control-once-'+createHash('sha256').update(key).digest('hex');

function show(db,id=ledgerId,config={}) {
  db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES (?,?,?,'stopped','observe',?)")
    .run(id,JSON.stringify({anchor,accountId,projectIds:[projectId],...config}),opened,opened);
}
function operation(db,id,{sid=ledgerId,pid=projectId,source='manual',at=opened+50,expected=1,desired=0}={}) {
  db.prepare(`INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note)
    VALUES (?,?,?,1,?,?,?,?,'unchanged','旧队列状态')`).run(id,sid,at,pid,expected,desired,source);
}

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'dashboard-single-history-'));
  const openedStores=new Set();
  function workspace(company) {
    const path=company ? join(directory,'companies',company) : directory;
    const store=openDashboard(path,{company});
    openedStores.add(store);
    return store;
  }
  function close(store) {
    store.close();
    openedStores.delete(store);
  }
  const source=new DatabaseSync(':memory:');
  t.after(()=>{
    for (const store of openedStores) store.close();
    source.close();
    rmSync(directory,{recursive:true,force:true});
  });
  // The archived ledger predates roundId, evidenceScope and dashboardSessionId.
  source.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,anchor TEXT,accounts TEXT,zone TEXT,active INTEGER);
    CREATE TABLE knowledge_session_meta(session_id TEXT PRIMARY KEY,started_ms INTEGER,closed_ms INTEGER);
    CREATE TABLE dashboard_config(session_id TEXT PRIMARY KEY,revision INTEGER);
    CREATE TABLE delivery_projects(session_id TEXT,account_id TEXT,project_id TEXT,limits_json TEXT,
      PRIMARY KEY(session_id,account_id,project_id));
    CREATE TABLE actions(sessionId TEXT,actionKey TEXT,accountId TEXT,projectId TEXT,materialId TEXT,field TEXT,
      fieldLabel TEXT,oldValue TEXT,newValue TEXT,reason TEXT,status TEXT,observed TEXT,note TEXT,
      createdAt TEXT,dispatchedAt TEXT,updatedAt TEXT,PRIMARY KEY(sessionId,actionKey));`);
  source.prepare("INSERT INTO sessions VALUES(?,?,?,'UTC',0)").run(ledgerId,anchor,JSON.stringify([accountId]));
  source.prepare('INSERT INTO knowledge_session_meta VALUES(?,?,?)').run(ledgerId,startedMs,closedMs);
  source.prepare('INSERT INTO dashboard_config VALUES(?,1)').run(ledgerId);
  source.prepare("INSERT INTO delivery_projects VALUES(?,?,?,'{}')").run(ledgerId,accountId,projectId);
  function receipt(id,fields={}, {parentId=onceId(id),parentAnchor=anchor,parentAccount=accountId}={}) {
    const raw={sessionId:parentId,actionKey:id,accountId,projectId,materialId:'',field:'project-switch',
      fieldLabel:'',oldValue:'on',newValue:'off',reason:'原始操作依据',status:'verified',observed:'off',note:'刷新回读',
      createdAt:stamp(200),dispatchedAt:stamp(300),updatedAt:stamp(400),...fields};
    source.prepare("INSERT INTO sessions VALUES(?,?,?,'UTC',0)").run(parentId,parentAnchor,JSON.stringify([parentAccount]));
    const names=Object.keys(raw);
    const insert=source.prepare('INSERT INTO actions ('+names.join(',')+') VALUES ('+names.map(()=>'?').join(',')+')');
    const {lastInsertRowid}=insert.run(...Object.values(raw));
    return {source_row:lastInsertRowid,...raw};
  }
  const options={dashboardDirectory:directory,ledgerId,accountId,anchor,startedMs,closedMs};
  const get=overrides=>Array.from(historicalManualReceipts(source,{...options,...overrides}),row=>({...row}));
  return {source,workspace,close,directory,receipt,get};
}

test('旧版看板与迁入公司库的同一操作仅回读一张原单笔，允许收场后补回读',t=>{
  const f=fixture(t), old=f.workspace();
  show(old.db);
  const key='manual-imported-action';
  operation(old.db,key);
  const original=f.receipt(key,{updatedAt:stamp(60_001)});
  f.close(old);
  const hash=()=>createHash('sha256').update(readFileSync(join(f.directory,'dashboard.sqlite3'))).digest('hex');
  const before=hash();
  assert.deepEqual(f.get(),[original]);
  const company=f.workspace('orgalpha');
  assert.deepEqual(importCompanyHistory(company.db,{
    sourceDirectory:f.directory,company:'orgalpha',owners:new Map([[accountId,'orgalpha']])
  }),{plans:0,shows:1});
  company.db.prepare("UPDATE operations SET status='uncertain',note='看板重启，等待核对' WHERE id=?").run(key);
  f.source.exec('PRAGMA query_only=ON');
  assert.deepEqual(f.get(),[original]);
  assert.deepEqual(f.get(),[original]);
  assert.equal(hash(),before);
});

test('错户错项目、独立/有新归属的单笔、伪父行及不相符时序均不会进入旧账归属',t=>{
  const f=fixture(t), {db}=f.workspace('orgbravo');
  show(db);
  show(db,'desk-elsewhere');
  f.source.exec('ALTER TABLE actions ADD COLUMN dashboardSessionId TEXT');
  f.receipt('manual-no-dashboard-row');
  operation(db,'manual-wrong-scene',{sid:'desk-elsewhere'});
  f.receipt('manual-wrong-scene');
  operation(db,'manual-not-manual',{source:'auto'});
  f.receipt('manual-not-manual');
  const invalid=[
    ['wrong-account',{accountId:'0022'}],['wrong-project',{projectId:'099'}],
    ['wrong-original',{oldValue:'off'}],['wrong-target',{newValue:'on'}],
    ['child',{materialId:'022'}],['wrong-field',{field:'budget'}],
    ['linked-elsewhere',{dashboardSessionId:'desk-other'}],['already-linked',{dashboardSessionId:ledgerId}],
    ['early',{createdAt:stamp(99)}],['late',{createdAt:stamp(60_001)}],
    ['late-dispatch',{dispatchedAt:stamp(60_001),updatedAt:stamp(60_002)}],
    ['no-timezone',{createdAt:'2026-01-02T01:00:01'}],['time-reversal',{updatedAt:stamp(100)}],
    ['unverified-object',{observed:'on'}],['wrong-key-parent',{},{parentId:onceId('another')}],
    ['wrong-anchor',{},{parentAnchor:'其他主播'}],['wrong-parent-account',{},{parentAccount:'22'}],
  ];
  for (const [name,fields,parent] of invalid) {
    operation(db,name);
    f.receipt(name,fields,parent);
  }
  operation(db,'before-queue',{at:opened+1000});
  f.receipt('before-queue');
  operation(db,'outside-inventory',{pid:'099'});
  f.receipt('outside-inventory',{projectId:'099'});
  // This ID has no descriptive prefix. The stored relation and exact object bind it.
  operation(db,'explicit-key');
  const original=f.receipt('explicit-key',{status:'uncertain',observed:'on'});
  assert.deepEqual(f.get(),[{...original,dashboardSessionId:null}]);
  assert.deepEqual(f.get({accountId:'11'}),[]);
  assert.deepEqual(f.get({anchor:'同名账户'}),[]);
  f.source.prepare('DELETE FROM delivery_projects WHERE session_id=?').run(ledgerId);
  assert.deepEqual(f.get(),[]);
  f.source.prepare("INSERT INTO delivery_projects VALUES(?,?,?,'{}')").run(ledgerId,accountId,projectId);
  f.source.prepare('UPDATE sessions SET active=1 WHERE id=?').run(ledgerId);
  assert.deepEqual(f.get(),[]);
  f.source.prepare('UPDATE sessions SET active=0 WHERE id=?').run(ledgerId);
  f.source.prepare('DELETE FROM dashboard_config WHERE session_id=?').run(ledgerId);
  assert.deepEqual(f.get(),[]);
});

test('另一家公司同键不同场时仅排除冲突键，两家公司声称同一场次则排除整场',t=>{
  const f=fixture(t), a=f.workspace('orgalpha'), b=f.workspace('orgbravo');
  show(a.db);
  show(b.db,'desk-second',{accountId:'0022'});
  operation(a.db,'manual-key-conflict');
  f.receipt('manual-key-conflict');
  operation(b.db,'manual-key-conflict',{sid:'desk-second'});
  operation(a.db,'manual-distinct');
  const valid=f.receipt('manual-distinct');
  assert.deepEqual(f.get(),[valid]);
  show(b.db);
  assert.deepEqual(f.get(),[]);
});

test('按场迭代多笔历史操作，兼容无轮次列的旧队列并排除过大的收据文本',t=>{
  const f=fixture(t),original=f.workspace(),{db}=original;
  show(db);
  for (let i=0;i<137;i++) {
    const key='manual-archive-'+i;
    operation(db,key);
    f.receipt(key);
  }
  operation(db,'manual-oversized');
  f.receipt('manual-oversized',{reason:'大'.repeat(8192)});
  db.exec(`DROP INDEX IF EXISTS operations_auto_round; DROP INDEX IF EXISTS review_independent_ops;
    ALTER TABLE operations DROP COLUMN round_id;`);
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='round_id'").get(),undefined);
  const receipts=f.get();
  assert.equal(receipts.length,137);
  assert.equal(new Set(receipts.map(r=>r.source_row)).size,137);
  assert.ok(receipts.every(r=>r.actionKey!=='manual-oversized'));
  // A writable startup should also upgrade that old queue before installing today's indexes.
  f.close(original);
  const upgraded=f.workspace().db;
  assert.equal(upgraded.prepare("SELECT count(*) AS n FROM operations WHERE round_id IS NULL").get().n,138);
  assert.equal(f.get().length,137);
});

test('无显式目录时不查历史，目录和库仅接受用户私有的看板数据',t=>{
  const f=fixture(t);
  assert.deepEqual(f.get({dashboardDirectory:null}),[]);
  assert.throws(()=>f.get({dashboardDirectory:'.'}),/绝对路径/u);
  assert.deepEqual(f.get(),[]);
  const store=f.workspace('orgbravo');
  f.close(store);
  symlinkSync(join(f.directory,'companies','orgbravo','dashboard.sqlite3'),join(f.directory,'dashboard.sqlite3'));
  assert.throws(()=>f.get());
});

test('恢复旧收据按操作主键取一笔，活跃场校验至当前时刻，关闭场保留迟到回读',t=>{
  const f=fixture(t), {db}=f.workspace('orgbravo');
  show(db);
  const check=actionKey=>matchesHistoricalManualReceipt(f.source,{dashboardDirectory:f.directory,ledgerId,actionKey});
  const key='manual-reconcile';
  operation(db,key);
  f.receipt(key);
  operation(db,'manual-unrelated');
  f.receipt('manual-unrelated');
  operation(db,'manual-late-update');
  f.receipt('manual-late-update',{updatedAt:stamp(60_005)});
  f.source.prepare('UPDATE sessions SET active=1 WHERE id=?').run(ledgerId);
  f.source.prepare('UPDATE knowledge_session_meta SET closed_ms=NULL WHERE session_id=?').run(ledgerId);
  t.mock.method(Date,'now',()=>opened+500);
  const plans=[], readKeys=[];
  const prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(sql,...rest) {
    const stmt=prepare.call(this,sql,...rest);
    if (sql.startsWith('SELECT id,at,pid,expected,desired FROM operations')) {
      const params=Array(sql.split('?').length-1).fill(null);
      plans.push(...prepare.call(this,'EXPLAIN QUERY PLAN '+sql).all(...params).map(row=>row.detail));
    }
    if (sql.startsWith('SELECT a.rowid AS source_row')) return {
      get(...args) {readKeys.push(args[2]);return stmt.get(...args);}
    };
    return stmt;
  });
  assert.equal(check(key),true);
  assert.deepEqual(readKeys,[key]);
  assert.ok(plans.length && plans.every(detail=>detail.includes('(id=?)')));
  assert.equal(check('manual-missing'),false);
  assert.equal(check('manual-late-update'),false);
  f.source.prepare('UPDATE sessions SET active=0 WHERE id=?').run(ledgerId);
  assert.equal(check(key),false);
  f.source.prepare('UPDATE knowledge_session_meta SET closed_ms=? WHERE session_id=?').run(closedMs,ledgerId);
  assert.equal(check('manual-late-update'),true);
});

test('Python 可在持有账本写事务时调用只读 CLI，命中与未命中只返回 matched',t=>{
  const f=fixture(t), {db}=f.workspace('orgalpha');
  show(db);
  const key='manual-awaiting-readback';
  operation(db,key);
  f.receipt(key,{status:'prepared',dispatchedAt:null,observed:null});
  f.source.prepare('UPDATE sessions SET active=1 WHERE id=?').run(ledgerId);
  f.source.prepare('UPDATE knowledge_session_meta SET closed_ms=NULL WHERE session_id=?').run(ledgerId);
  const path=join(f.directory,'sessions.sqlite3');
  f.source.prepare('VACUUM INTO ?').run(path);
  chmodSync(path,0o600);
  const tool=fileURLToPath(new URL('../scripts/dashboard-manual-history.mjs',import.meta.url));
  const check=(...args)=>spawnSync(process.execPath,[tool,...args],{cwd:f.directory,encoding:'utf8',timeout:5000});
  const proof=`import json, sqlite3, subprocess, sys
node, bridge, source, directory, sid, key = sys.argv[1:]
writer = sqlite3.connect(source)
try:
    writer.execute("BEGIN IMMEDIATE")
    results = []
    for request in (key, "manual-another"):
        run = subprocess.run([node, bridge, source, directory, sid, request], check=True,
                             capture_output=True, text=True, timeout=5)
        results.append(json.loads(run.stdout))
    print(json.dumps(results))
finally:
    writer.close()`;
  const writer=spawnSync('python3',['-IB','-c',proof,process.execPath,tool,path,f.directory,ledgerId,key],
    {cwd:f.directory,encoding:'utf8',timeout:12000});
  assert.equal(writer.status,0,writer.stderr);
  assert.deepEqual(JSON.parse(writer.stdout),[{matched:true},{matched:false}]);
  for (const args of [[path,f.directory,ledgerId],[path,'.',ledgerId,key],[join(f.directory,'absent.db'),f.directory,ledgerId,key]]) {
    const invalid=check(...args);
    assert.notEqual(invalid.status,0);
    assert.equal(invalid.stdout,'');
    assert.ok(invalid.stderr.trim());
  }
});
