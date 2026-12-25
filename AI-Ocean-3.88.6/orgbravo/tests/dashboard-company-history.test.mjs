import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard} from '../src/dashboard/store.mjs';
import {importCompanyHistory} from '../src/dashboard/company-history.mjs';
import {listPlans,savePlan} from '../src/dashboard/plans.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {PlanClose} from '../src/dashboard/plan-close.mjs';
import {planActivity} from '../src/dashboard/action-review.mjs';

const owners=new Map([['11','orgbravo'],['22','orgalpha']]);
const company='orgbravo';
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'company-import-'));
  const sourceDirectory=join(dir,'old');
  const src=openDashboard(sourceDirectory), target=openDashboard(join(dir,'company'));
  t.after(()=>{target.close();rmSync(dir,{recursive:true,force:true});});
  const legacy=src.db;
  legacy.prepare("UPDATE settings SET model='old-private-model'").run();
  for (const [id,ids] of [['p1',['11']],['p2',['22']],['mixed',['11','22']],['unknown',['33']]]) {
    legacy.prepare('INSERT INTO delivery_plans(id,config) VALUES (?,?)').run(id,JSON.stringify({id,accountIds:ids}));
  }
  const show=legacy.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES (?,?,1,'stopped','observe',0)");
  for(const [s,id,planId] of [['a','11','p1'],['b','22','p2'],['orphan','33',null],['mixed-s','11','mixed']]) {
    show.run(s,JSON.stringify({accountId:id,planId}));
    const rid=s+'-round';
    legacy.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis,result) VALUES(?,?,1,1,'{}','{}',NULL,'done','{}')").run(rid,s);
    legacy.prepare("INSERT INTO ai_reviews(sid,model,status,result) VALUES(?,'model','done','{}')").run(s);
    legacy.prepare("INSERT INTO conversation(sid,id,at,model,question,answer,status,round_id) VALUES(?,'turn',1,'model','hello','published','done',?)").run(s,rid);
    legacy.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,round_id,status,note) VALUES(?,?,1,1,'1',0,'auto',?,'verified','ok')").run(s+'-op',s,rid);
  }
  for (const [p,id] of [['p1','11'],['p2','22']]) {
    legacy.prepare("INSERT INTO plan_daily VALUES(?,0,0,0,?)").run(p,JSON.stringify({accountId:id}));
    legacy.prepare("INSERT INTO plan_unit_counts VALUES(?,?,'legacy',1,NULL,1)").run(p,id);
    legacy.prepare("INSERT INTO plan_unit_inventory VALUES(?,?,'zhiqing',2,3,1)").run(p,id);
  }
  return {src,target,legacy,sourceDirectory,options:{company,owners,sourceDirectory}};
}

test('公司库按归属迁移整份历史证据，重复进入保持后续编辑；旧库不写入',t=>{
  const {src,legacy,target,sourceDirectory,options}=setup(t);
  legacy.exec('DROP TABLE plan_handoff_pending_archive');
  src.close();
  const hash=()=>createHash('sha256').update(readFileSync(join(sourceDirectory,'dashboard.sqlite3'))).digest('hex');
  const before=hash();
  assert.deepEqual(importCompanyHistory(target.db,options),{plans:1,shows:1});
  assert.deepEqual(target.db.prepare('SELECT id FROM shows').all().map(r=>r.id),['a']);
  assert.deepEqual(target.db.prepare('SELECT id FROM delivery_plans').all().map(r=>r.id),['p1']);
  assert.equal(listPlans(target.db,null).plans[0].company,company);
  for(const table of ['operations','ai_reviews','conversation','samples','plan_daily','plan_unit_counts','plan_unit_inventory']) {
    assert.equal(target.db.prepare('SELECT count(*) AS n FROM '+table).get().n,1);
  }
  assert.equal(target.db.prepare('SELECT model FROM settings').get().model,'');
  target.db.prepare("UPDATE operations SET note='new'").run();
  assert.deepEqual(importCompanyHistory(target.db,options),{plans:1,shows:1});
  assert.equal(target.db.prepare('SELECT note FROM operations').get().note,'new');
  assert.throws(()=>importCompanyHistory(target.db,{...options,company:'orgalpha'}),/归属/);
  assert.equal(hash(),before);
});

test('已完成交接的历史原键全量迁移，同编号重放完整而普通查看仍有界',async t=>{
  const {src,legacy,target,options}=setup(t);
  const id='22222222-2222-4222-8222-222222222222',accountId='11',closeId='large-handoff';
  savePlan(legacy,{id,accountIds:[accountId],anchor:'合成直播',douyinId:'fixture',autoCollect:false,
    startsAt:'2026-12-01T09:00:00Z',endsAt:'2026-12-01T10:00:00Z'});
  const saveShow=legacy.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,1,'stopped','observe',0)");
  for (const sid of ['latest-member','older-member']) saveShow.run(sid,JSON.stringify({accountId,planId:id}));
  const keys=Array.from({length:203},(_,i)=>({operationKey:'original-'+i,projectId:String(i+1),
    sid:i<200?'latest-member':'older-member',planId:id,status:'uncertain',source:'auto',at:203-i,
    queue:'switch',kind:'projectSwitch'}));
  const saveOperation=legacy.prepare(`INSERT INTO operations(id,sid,pid,status,source,at,rev,desired,note)
    VALUES(?,?,?,'verified','auto',?,1,0,'已核清原指令')`);
  for (const k of keys) saveOperation.run(k.operationKey,k.sid,k.projectId,k.at);
  legacy.prepare('INSERT INTO plan_closes VALUES(?,?,?,?,1,1000,0,1001)').run(closeId,id,'original','original-revision');
  const snapshot={accountId,sid:'latest-member',pending:keys.slice(0,200),pendingCount:203,pendingTruncated:true};
  legacy.prepare('INSERT INTO plan_close_members VALUES(?,?,?,?)').run(closeId,accountId,snapshot.sid,JSON.stringify(snapshot));
  legacy.prepare('INSERT INTO plan_handoff_pending_archive VALUES(?,?,?)').run(closeId,accountId,JSON.stringify(keys));
  src.close();importCompanyHistory(target.db,options);
  const engine=new Dashboard({db:target.db,platform:{},ledger:{}});
  const closes=new PlanClose(engine);
  const preview=closes.view(id).latest.members[0];
  assert.equal(preview.pending.length,200);assert.equal(preview.pendingCount,203);assert.equal(preview.pendingTruncated,true);
  const retry=await closes.handoff(id,{requestKey:'original',expectedRevision:'original-revision',keepReview:false});
  assert.equal(retry.close.id,closeId);
  assert.equal(retry.close.status,'handedOff');
  assert.deepEqual(retry.close.members[0].pending,keys);
  assert.equal(retry.close.members[0].pendingTruncated,false);
  assert.equal(target.db.prepare("SELECT count(*) AS n FROM operations WHERE status IN ('queued','running','uncertain')").get().n,0);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM plan_handoff_releases').get().n,0);
});

test('补充归档夹带其他户、其他排期或被过滤成员时，只保留已核实的普通历史预览',t=>{
  const {src,legacy,target,options}=setup(t);options.owners=new Map([...owners,['44',company]]);
  legacy.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run('another-plan',JSON.stringify({id:'another-plan',accountIds:['11']}));
  const saveShow=legacy.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,1,'stopped','observe',0)");
  saveShow.run('neighbor',JSON.stringify({planId:'p1',accountId:'44'}));
  saveShow.run('other-plan',JSON.stringify({planId:'another-plan',accountId:'11'}));
  const keys=Array.from({length:201},(_,i)=>({operationKey:'key-'+i,sid:'a',planId:'p1',status:'uncertain',queue:'switch'}));
  const save=legacy.prepare('INSERT INTO plan_closes VALUES(?,?,?, ?,1,1000,0,1001)');
  const saveMember=legacy.prepare('INSERT INTO plan_close_members VALUES(?,?,?,?)');
  const saveArchive=legacy.prepare('INSERT INTO plan_handoff_pending_archive VALUES(?,?,?)');
  for (const [name,last] of [['foreign',{sid:'b'}],['neighbor',{sid:'neighbor'}],['other-plan',{sid:'other-plan'}],['wrong-label',{planId:'another-plan'}]]) {
    save.run(name,'p1',name,'rev');
    saveMember.run(name,'11','a',JSON.stringify({accountId:'11',sid:'a',pending:keys.slice(0,200),pendingCount:201,pendingTruncated:true}));
    saveArchive.run(name,'11',JSON.stringify([...keys.slice(0,200),{...keys.at(-1),...last}]));
  }
  saveMember.run('foreign','22','b',JSON.stringify({accountId:'22',sid:'b'}));
  saveArchive.run('foreign','22',JSON.stringify(keys));
  src.close();importCompanyHistory(target.db,options);
  assert.deepEqual(target.db.prepare('SELECT DISTINCT account_id FROM plan_close_members').all().map(row=>row.account_id),['11']);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM plan_close_members').get().n,4);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM plan_handoff_pending_archive').get().n,0);
  assert.equal(target.db.prepare('PRAGMA foreign_key_check').get(),undefined);
});

test('持有旧调度器或遗留未决动作时禁止交接',t=>{
  const {src,legacy,target,options}=setup(t);
  try {
    assert.throws(()=>importCompanyHistory(target.db,options),/正在运行/);
    legacy.prepare("UPDATE operations SET status='uncertain' WHERE id='b-op'").run();
  } finally {src.close();}
  assert.throws(()=>importCompanyHistory(target.db,options),/待处理/);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM delivery_plans').get().n,0);
});

test('旧日报快照户号越界回滚全部迁移',t=>{
  const {src,legacy,target,options}=setup(t);
  legacy.prepare("UPDATE plan_daily SET snapshot=? WHERE plan_id='p1'").run(JSON.stringify({accountId:'22'}));
  src.close();
  assert.throws(()=>importCompanyHistory(target.db,options),/不一致/);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM delivery_plans').get().n,0);
  assert.equal(target.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='company_history_import'").get().n,0);
});

test('公司历史导入仅恢复本公司可追溯的原收据、冻结策略、已完成交接和反馈',t=>{
  const {src,legacy,target,options}=setup(t);
  for (const [plan,account,sid] of [['p1','11','a'],['p2','22','b']]) {
    legacy.prepare("INSERT INTO operation_events(operation_id,at,phase,status,observed) VALUES(?,2,'readback','observed',0)").run(sid+'-op');
    legacy.prepare('INSERT INTO live_plan_ai VALUES(?,1,?)').run(plan,'观察');
    legacy.prepare('INSERT INTO plan_policy_versions VALUES(?,1,1,?,?)').run(plan,'{"allowFrom":"scheduledStart"}','digest');
    legacy.prepare('INSERT INTO plan_closes VALUES(?,?,?,?,1,2,0,3)').run('close-'+plan,plan,'key','revision');
    legacy.prepare('INSERT INTO plan_close_members VALUES(?,?,?,?)').run('close-'+plan,account,sid,JSON.stringify({accountId:account,sid,enabledProjectIds:['1']}));
    legacy.prepare('INSERT INTO plan_close_alert_reads VALUES(?,?,3)').run(plan,'alert');
    legacy.prepare(`INSERT INTO decision_feedback VALUES(?,?,?,'rejected','人工核对',3)`).run(sid+'-decision',sid,sid+'-round');
    legacy.prepare(`INSERT INTO action_review_jobs(operation_key,op_id,sid,account_id,pid,rev,window_sec,lag_sec,effective_at,earliest_at,before_to,after_from,begins_at,observed_until,revision)
      VALUES(?,?,?,?, '1',1,60,0,2,1,2,2,2,60002,1)`).run(sid+'-key',sid+'-op',sid,account);
    legacy.prepare(`INSERT INTO action_reviews VALUES(?,60,1,?,4,'insufficient','{}')`).run(sid+'-key',sid+'-evidence');
    legacy.prepare("INSERT INTO action_review_ranges VALUES(?,1,'platform',2,60002,?)").run(sid,sid+'-key');
    legacy.prepare('INSERT INTO action_review_grants VALUES(?,?)').run(sid+'-op','{"windowSec":60,"lagSec":0}');
    legacy.prepare('INSERT INTO action_review_scope_ends VALUES(?,1,150,2)').run(sid);
  }
  legacy.exec("UPDATE samples SET rowid=101 WHERE id='a-round';UPDATE samples SET rowid=150 WHERE id='b-round';UPDATE action_review_jobs SET sealed_seq=150,sealed_at=2,next_at=1000,scan='{}'");
  src.close();importCompanyHistory(target.db,options);
  assert.equal(target.db.prepare("SELECT rowid FROM samples WHERE id='a-round'").get().rowid,101);
  assert.deepEqual(target.db.prepare('SELECT operation_id,observed FROM operation_events').all().map(r=>[r.operation_id,r.observed]),[['a-op',0]]);
  for (const [table,key,want] of [['live_plan_ai','plan_id','p1'],['plan_policy_versions','plan_id','p1'],['plan_closes','id','close-p1'],
    ['plan_close_members','sid','a'],['plan_close_alert_reads','plan_id','p1'],['decision_feedback','sid','a'],
    ['action_review_jobs','sid','a'],['action_reviews','evidence_id','a-evidence'],['action_review_ranges','sid','a'],['action_review_grants','op_id','a-op'],['action_review_scope_ends','sid','a']]) {
    assert.deepEqual(target.db.prepare(`SELECT ${key} AS id FROM ${table}`).all().map(r=>r.id),[want]);
  }
  assert.deepEqual({...target.db.prepare('SELECT sealed_seq,next_at,scan FROM action_review_jobs').get()},{sealed_seq:101,next_at:1000,scan:null});
  assert.equal(target.db.prepare('SELECT sealed_seq FROM action_review_scope_ends').get().sealed_seq,101);
  target.db.exec("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES('later','a',2,1,'{}','{}','off')");
  assert.ok(target.db.prepare("SELECT rowid FROM samples WHERE id='later'").get().rowid>101);
  assert.equal(target.db.prepare('PRAGMA foreign_key_check').get(),undefined);
});

test('清除策略的 null 版本原样保存，按历史归属保留本公司移出成员并隔离其他户，不阻断其余历史',t=>{
  const {src,legacy,target,options}=setup(t);options.owners=new Map([...options.owners,['44','orgbravo']]);
  const show=legacy.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,1,'stopped','observe',0)");
  show.run('past-own',JSON.stringify({planId:'p1',accountId:'44'}));show.run('past-other',JSON.stringify({planId:'p1',accountId:'22'}));
  legacy.prepare("UPDATE plan_daily SET snapshot=? WHERE plan_id='p1'").run(JSON.stringify({accountId:'44'}));
  const inventory=legacy.prepare("INSERT INTO plan_unit_inventory VALUES('p1',?,'zhiqing',2,3,1)");
  inventory.run('44');inventory.run('22');
  legacy.prepare("INSERT INTO live_plan_ai VALUES('p1',3,'目标')").run();
  const policy=legacy.prepare("INSERT INTO plan_policy_versions VALUES('p1',?,1,?,'digest')");
  policy.run(1,JSON.stringify({lockedProjects:[{accountId:'44',projectId:'111'}]}));policy.run(2,JSON.stringify({lockedProjects:[{accountId:'22',projectId:'222'}]}));policy.run(3,'null');
  legacy.prepare("INSERT INTO plan_closes VALUES('old-close','p1','key','rev',3,1,0,2)").run();
  const save=legacy.prepare("INSERT INTO plan_close_members VALUES('old-close',?,?,?)");
  for (const [accountId,sid] of [['44','past-own'],['22','past-other']]) save.run(accountId,sid,JSON.stringify({accountId,sid}));
  src.close();importCompanyHistory(target.db,options);
  assert.deepEqual(target.db.prepare('SELECT generation FROM plan_policy_versions ORDER BY generation').all().map(r=>r.generation),[1,3]);
  assert.equal(target.db.prepare('SELECT policy FROM plan_policy_versions WHERE generation=3').get().policy,'null');
  assert.deepEqual(target.db.prepare('SELECT account_id FROM plan_close_members').all().map(r=>r.account_id),['44']);
  assert.deepEqual(target.db.prepare('SELECT account_id FROM plan_unit_inventory ORDER BY account_id').all().map(r=>r.account_id),['11','44']);
  assert.equal(JSON.parse(target.db.prepare('SELECT snapshot FROM plan_daily').get().snapshot).accountId,'44');
  assert.equal(target.db.prepare("SELECT 1 FROM shows WHERE id='past-other'").get(),undefined);
});

test('按公司导入后可用原证据编号回查冻结修订，并保留同一收据的新修订',t=>{
  const {src,legacy,target,options}=setup(t);
  const plan={id:'11111111-1111-4111-8111-111111111111',company,accountIds:['11']};
  legacy.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run(plan.id,JSON.stringify(plan));
  const scope={planId:plan.id,company,accountId:'11',sessionId:'a'};
  legacy.prepare("UPDATE shows SET config=? WHERE id='a'").run(JSON.stringify(scope));
  legacy.prepare("UPDATE samples SET summary=?,result=? WHERE id='a-round'").run(JSON.stringify(scope),
    JSON.stringify({summary:'观察消耗',decisions:[{projectId:'1',action:'pause',reason:'本户有暂停判断'}]}));
  legacy.prepare("UPDATE operations SET observed=0 WHERE id='a-op'").run();
  legacy.prepare(`INSERT INTO action_review_jobs(operation_key,op_id,sid,account_id,pid,rev,window_sec,lag_sec,effective_at,
    earliest_at,before_to,after_from,begins_at,observed_until,revision)
    VALUES('original','a-op','a','11','1',1,60,0,2,1,2,2,2,60002,2)`).run();
  const write=legacy.prepare('INSERT INTO action_reviews VALUES(?,60,?,?,?,?,?)');
  for(const [revision,status] of [[1,'insufficient'],[2,'comparable']]) {
    const evidenceId='action-review:original:60:r'+revision;
    write.run('original',revision,evidenceId,4+revision,status,JSON.stringify({evidenceId,revision,status,evidenceRefs:['round:a-round']}));
  }
  src.close();importCompanyHistory(target.db,options);
  for(const [revision,status] of [[1,'insufficient'],[2,'comparable']]){
    const evidenceId='action-review:original:60:r'+revision;
    const [entry]=planActivity(target.db,plan,100,{evidenceId}).items;
    assert.deepEqual([entry.operation.id,entry.accountId,entry.review.evidenceId,entry.review.status,entry.review.evidenceRefs],
      ['a-op','11',evidenceId,status,['round:a-round']]);
  }
  assert.deepEqual(planActivity(target.db,{...plan,accountIds:['22']},100,{evidenceId:'action-review:original:60:r1'}).items,[]);
});

test('拆分公司库时检查附加授权与额度的所有户号，保留历史约束并关闭旧版本的可执行授权',t=>{
  const {src,legacy,target,options}=setup(t);
  const store=legacy.prepare('INSERT INTO plan_policy_versions VALUES(?,1,1,?,?)');
  for (const [id,policy] of [
    ['extra',{extraGrants:[{kind:'bid',accountId:'22',projectId:'123'}]}],
    ['allocation',{budgetAllocation:{totalFen:900,accounts:[{accountId:'22',limitFen:900}]}}],
    ['local',{objective:'netPayment',targetNetPaymentFen:8800,allowFrom:'scheduledStart',spendAlertFen:55000,
      lockedProjects:[{accountId:'11',projectId:'2'}],sharePlanSummary:true,extraGrants:[{kind:'bid',accountId:'11',projectId:'1'}]}],
  ]) {
    legacy.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run(id,JSON.stringify({id,accountIds:['11']}));
    legacy.prepare('INSERT INTO live_plan_ai VALUES(?,1,?)').run(id,'人工目标');
    store.run(id,JSON.stringify(policy),'historical-digest');
  }
  src.close();
  importCompanyHistory(target.db,options);
  assert.deepEqual(target.db.prepare("SELECT id FROM delivery_plans ORDER BY id").all().map(row=>row.id),['local','p1']);
  const versions=target.db.prepare("SELECT * FROM plan_policy_versions WHERE plan_id='local' ORDER BY generation").all();
  assert.equal(versions.length,2);
  assert.equal(versions[0].digest,'historical-digest');
  const current=JSON.parse(versions[1].policy);
  assert.deepEqual(current.extraGrants,[]);
  assert.equal(current.sharePlanSummary,false);
  assert.equal(current.targetNetPaymentFen,8800);
  assert.equal(current.spendAlertFen,55000);
  assert.deepEqual(current.lockedProjects,[{accountId:'11',projectId:'2'}]);
  assert.equal(target.db.prepare("SELECT generation FROM live_plan_ai WHERE plan_id='local'").get().generation,versions[1].generation);
  assert.deepEqual(importCompanyHistory(target.db,options),{plans:2,shows:1});
});

test('包含已共享整场摘要的旧轮次仅迁移本户原读数，派发收据保留原键，衍生文本不随归属变更外发',t=>{
  const {src,legacy,target,options}=setup(t);
  legacy.prepare("INSERT INTO plan_frames(id,plan_id,generation,minute,digest,at,scope_hash,refs,gaps,summary) VALUES('shared-frame','p1',1,1,'d',1,'s','[]','[]','{}')").run();
  legacy.prepare("INSERT INTO plan_frame_uses(round_id,sid,frame_id) VALUES('a-round','a','shared-frame')").run();
  const text='其他户的历史整场研判';
  legacy.prepare("UPDATE samples SET result=? WHERE id='a-round'").run(JSON.stringify({summary:text}));
  legacy.prepare("UPDATE operations SET note=? WHERE sid='a'").run(text);
  legacy.prepare("UPDATE conversation SET answer=? WHERE sid='a'").run(text);
  legacy.prepare("UPDATE ai_reviews SET result=? WHERE sid='a'").run(JSON.stringify({conclusion:text}));
  src.close();importCompanyHistory(target.db,options);
  assert.equal(target.db.prepare("SELECT result FROM samples WHERE id='a-round'").get().result,null);
  assert.equal(target.db.prepare("SELECT id FROM operations WHERE sid='a'").get().id,'a-op');
  assert.ok(!JSON.stringify(target.db.prepare("SELECT note FROM operations").all()).includes(text));
  assert.ok(!JSON.stringify(target.db.prepare("SELECT answer FROM conversation").all()).includes(text));
  assert.ok(!JSON.stringify(target.db.prepare("SELECT result FROM ai_reviews").all()).includes(text));
});

test('公司拆分保留本户已核实的逐笔收据及事件，不复制未确认提案、跨公司嵌套目标或可执行许可',t=>{
  const {src,legacy,target,options}=setup(t);options.owners=new Map([...owners,['44',company]]);
  const proposal=legacy.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,
    rev,generation,at,expires_at,expected_revision,digest,action,evidence) VALUES(?,'p1','a','11','7','budget','increase','a-round',
    1,1,1,20,'rev','digest',?,'{}')`);
  const action=legacy.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,
    request_key,request_digest,source,at,updated_at,status,book,delta_fen,clicked,observed) VALUES(?,'p1','a','11','7','budget',
    'increase','',?,?,'digest','confirmed',1,2,'verified','{}',0,1,'10000')`);
  for (const [key,details] of [['own',{accountId:'11',targetFen:10000}],['foreign',{accountId:'11',extra:{advertiserId:'22'}}],
    ['neighbor',{accountId:'11',before:{accountId:'44'}}],['wrongPlan',{planId:'p2',accountId:'11'}],['preview',{}]]) {
    proposal.run(key,JSON.stringify(details));
    if (key==='preview') continue;
    action.run('action-'+key,key,'request-'+key);
    legacy.prepare('INSERT INTO managed_action_events(action_id,at,phase,note) VALUES(?,2,?,?)').run('action-'+key,'readback','已核实');
  }
  legacy.prepare(`INSERT INTO managed_review_jobs(operation_key,op_id,sid,account_id,pid,rev,window_sec,lag_sec,
    effective_at,earliest_at,before_to,after_from,begins_at,observed_until,revision,sealed_seq,scan)
    VALUES('managed:action-own','action-own','a','11','7',1,60,0,2,1,2,2,2,60002,1,1000,'{}')`).run();
  legacy.prepare("INSERT INTO managed_reviews VALUES('managed:action-own',60,1,'evidence',4,'insufficient','{}')").run();
  legacy.prepare("INSERT INTO managed_review_ranges VALUES('a',1,'platform',2,60002,'managed:action-own')").run();
  src.close();importCompanyHistory(target.db,options);
  assert.deepEqual(target.db.prepare('SELECT id FROM managed_action_proposals').all().map(r=>r.id),['own']);
  const [entry]=target.db.prepare('SELECT * FROM managed_actions').all();
  assert.deepEqual([entry.id,entry.request_key,entry.status,entry.clicked,entry.revoked,entry.cancel_book,entry.recovery],
    ['action-own','request-own','verified',1,1,0,0]);
  assert.deepEqual(target.db.prepare('SELECT action_id,phase FROM managed_action_events').all().map(r=>[r.action_id,r.phase]),[['action-own','readback']]);
  const window=target.db.prepare('SELECT * FROM managed_review_jobs').get();
  assert.equal(window.op_id,entry.id);assert.equal(window.sid,'a');assert.equal(window.pid,'7');assert.equal(window.scan,null);
  assert.equal(window.sealed_seq,target.db.prepare('SELECT max(rowid) AS seq FROM samples').get().seq);
  assert.equal(target.db.prepare('SELECT evidence_id FROM managed_reviews').get().evidence_id,'evidence');
  assert.equal(target.db.prepare('SELECT operation_key FROM managed_review_ranges').get().operation_key,window.operation_key);
  assert.equal(target.db.prepare('PRAGMA foreign_key_check').get(),undefined);
});

test('源库尚有整场关停在途时，导入不写任何业务记录',t=>{
  const {src,legacy,target,options}=setup(t);
  legacy.prepare(`INSERT INTO plan_shutdowns(id,plan_id,request_key,payload,at,expires_at,generation,plan_revision)
    VALUES('batch','p1','key','{}',1,99,1,1)`).run();
  src.close();
  assert.throws(()=>importCompanyHistory(target.db,options),/待处理/u);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM delivery_plans').get().n,0);
});

test('分库仅保留原轮实际引用的本户经验，撤回或改目标后历史仍可查，再开监控使用新版本',t=>{
  const {src,legacy,target,options}=setup(t);
  const id='11111111-1111-4111-8111-111111111112',accountId='11',sid='guide-session',goal='观察平台成本';
  const plan=savePlan(legacy,{id,accountIds:[accountId],anchor:'合成主播',douyinId:'合成号',autoCollect:false,
    startsAt:'2026-12-01T09:00:00Z',endsAt:'2026-12-01T10:00:00Z'});
  const start=Date.parse(plan.startsAt),scope={company,planId:id,accountId,sessionId:sid};
  legacy.prepare('INSERT INTO live_plan_ai VALUES(?,5,?)').run(id,'更新后的目标');
  const card={condition:'成本上升',advice:'先等待',exception:'缺少观测',review:'下个成熟窗口'};
  const save=legacy.prepare('INSERT INTO operator_guidance_versions VALUES(?,?,?,?,?,?)');
  for (const [version,value,cardGoal,at] of [[1,card,goal,start],[2,{...card,advice:'从未送模型'},goal,start],
    [3,card,'另一目标',start],[4,{...card,raw:'不应迁移的文本'},goal,start],[5,card,goal,start+5000]]) {
    save.run(id,accountId,version,at,cardGoal,JSON.stringify(value));
  }
  save.run(id,'22',1,start,goal,JSON.stringify({...card,advice:'其他公司不能导入'}));
  const settings={...scope,planAiMember:true,goal,shareHistory:true,guidanceVersion:1};
  legacy.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
    .run(sid,JSON.stringify(settings),start,start);
  const sample=legacy.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES(?,?,?,1,'{}',?,'done',?)");
  for (const [rid,version] of [['seen',1],['same-again',1],['wrong-goal',3],['extra-field',4],['too-late',5],['missing',6]]) {
    sample.run(rid,sid,start+1000,JSON.stringify(scope),JSON.stringify({businessFactsVersion:1,summary:'观察',decisions:[],operatorGuidanceVersion:version}));
  }
  legacy.prepare("UPDATE shows SET status='closed',mode='observe',revision=2,config=json_set(config,'$.goal',?) WHERE id=?")
    .run('更新后的目标',sid);
  src.close();
  assert.deepEqual(importCompanyHistory(target.db,options),{plans:2,shows:2});
  const db=target.db;
  assert.deepEqual(db.prepare('SELECT account_id,version FROM operator_guidance_versions').all().map(r=>[r.account_id,r.version]),[[accountId,1]]);
  assert.deepEqual(db.prepare("SELECT id FROM samples WHERE json_type(result,'$.operatorGuidanceVersion') IS NOT NULL ORDER BY id").all().map(r=>r.id),
    ['same-again','seen']);
  assert.equal(db.prepare("SELECT config->>'$.guidanceVersion' AS v FROM shows WHERE id=?").get(sid).v,null);
  const engine=new Dashboard({db,clock:()=>start+3000,platform:{},ledger:{},ai:{},readSettings:()=>({model:'offline'}),
    reportClient:{accountAccess:async()=>'authorized',readReportDetails:async()=>{},readReportRange:async()=>{}}});
  const local=engine.planAI.need(id),before=engine.planAI.detail(local);
  assert.equal(before.accounts[0].operatorGuidance,null);
  assert.deepEqual(planActivity(db,local,start+2000).items.find(i=>i.roundId==='seen').operatorGuidance,{version:1,...card});
  assert.deepEqual(importCompanyHistory(db,options),{plans:2,shows:2});
  const active=engine.planAI.apply(id,{mode:'suggest',expectedRevision:before.revision,goal,backgroundConsent:true,operatorGuidance:[{accountId,card}]});
  assert.equal(active.accounts[0].operatorGuidance.version,6);
  assert.equal(db.prepare("SELECT json_type(result,'$.operatorGuidanceVersion') AS v FROM samples WHERE id='missing'").get().v,null);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
});

test('原库缺少投手经验表时保留已结束判断，只清除无法核对的引用',t=>{
  const {src,legacy,target,options}=setup(t);
  legacy.exec('DROP TABLE operator_guidance_versions');
  legacy.prepare("UPDATE samples SET result=? WHERE id='a-round'")
    .run(JSON.stringify({businessFactsVersion:1,summary:'保留判断',decisions:[],operatorGuidanceVersion:1}));
  src.close();importCompanyHistory(target.db,options);
  const row=target.db.prepare("SELECT result FROM samples WHERE id='a-round'").get();
  assert.deepEqual(JSON.parse(row.result),{businessFactsVersion:1,summary:'保留判断',decisions:[]});
});
