import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {serve} from '../src/dashboard/server.mjs';

const A='90071992547409931001',B='90071992547409931002',project='90071992547409931111';
const localSeed=(db,id,accountId,sid,at,extra={})=>db.prepare(`INSERT INTO shows(id,config,created,status,mode,next_at,blocked)
  VALUES(?,?,?,'running','auto',?,?)`).run(sid,JSON.stringify({company:'orgalpha',accountId,planId:id,anchor:'交接测试',goal:'现有项目',
    planAiMember:true,stopAtPlanEnd:true,dualSource:true,sampleSource:'browser',intervalSec:10,timeZone:'Asia/Shanghai',
    projectIds:accountId===A?[project]:[],allowPause:accountId===A,allowEnable:false,...extra}),at-1000,at+60_000,accountId===B?'浏览器工作区待核':null);

async function fixture(t,{expired=false,sameIdElsewhere=false,revoke}={}) {
  const directory=mkdtempSync(join(tmpdir(),'m1-handoff-')),id=randomUUID(),at=Date.now()-3000;
  const path=join(directory,'companies','orgalpha'),owned=openDashboard(path,{company:'orgalpha'}),{db}=owned;
  const startsAt=new Date(at-60_000).toISOString(),endsAt=new Date(expired?at+1000:at+600_000).toISOString();
  savePlan(db,{id,anchor:'交接测试',douyinId:'测试',accountIds:[A,B],startsAt,endsAt,capturePolicy:'enabledAds'},at-60_000);
  db.exec('UPDATE settings SET shared_connection=1');
  localSeed(db,id,A,'sa',at,{policyV1:{lockedProjects:[{accountId:A,projectId:project},{accountId:B,projectId:'52'}]}});
  localSeed(db,id,B,'sb',at);
  db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES('sa','offline','armed')").run();
  const op=db.prepare(`INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note) VALUES(?,'sa',?,1,?,1,0,'auto',?,?)`);
  op.run('original-key',at,project,'uncertain','待核');op.run('queued-key',at,'711','queued','待派发');
  const slot=db.prepare('SELECT slot_id FROM plan_account_slots WHERE plan_id=? AND account_id=?').get(id,A).slot_id;
  db.prepare('INSERT INTO plan_ad_checks VALUES(?,0,?,?)').run(slot,at,JSON.stringify({source:'oceanengine-browser',accountId:A,status:'enabled',edition:'standard',id:project,readAt:at}));
  db.prepare('INSERT INTO plan_ad_candidates VALUES(?,0,?,?)').run(slot,at,JSON.stringify([{id:project,enabled:true},{id:'712',enabled:true},{id:'713',enabled:false}]));
  owned.close();
  if (sameIdElsewhere) {
    const other=openDashboard(join(directory,'companies','orgbravo'),{company:'orgbravo'});
    try {savePlan(other.db,{id,anchor:'另一公司',douyinId:'测试',accountIds:['991'],startsAt,endsAt},at);} finally {other.close();}
  }
  const calls=[];
  const client={async listReportAccounts(){calls.push('accounts');throw new Error('账户目录已离线');}};
  const opts={directory,port:0,worker:false,includeHistory:false,reportClients:{orgalpha:client,orgbravo:client},
    ai:{async status(){calls.push('model');throw new Error('模型已离线');},close(){}},ledger:{async revokeManaged(scope){return revoke?revoke(scope):{revokedThrough:scope.revision};}},platform:{async setEnabled(){calls.push('switch');throw new Error('交接禁止开关广告');}}};
  let app=await serve(opts);const reader=new DatabaseSync(join(path,'dashboard.sqlite3'));
  t.after(async()=>{reader.close();await app.close();rmSync(directory,{recursive:true,force:true});});
  const read=async(path,opt)=>{const r=await fetch(app.url+path,opt);return {status:r.status,body:await r.json()};};
  const token=async(c)=>(await read(`/company/${c}/api/state?tokenOnly=1`)).body.csrf;
  const url=(route,c)=>`/company/${c}/api/live-plans/${id}`+(route?'/'+route:'');
  const get=(route='handoff',c='orgalpha')=>read(url(route,c));
  const post=async(route,data,c='orgalpha',csrf)=>read(url(route,c),{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf??await token(c)},body:JSON.stringify(data)});
  return {directory,id,at,get,post,read,db:reader,calls,async restart(){await app.close();app=await serve(opts);}};
}

const expectOK=r=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
const input=revision=>({requestKey:randomUUID(),expectedRevision:revision,keepReview:true});

test('只读交接预览显示智擎开关、锁、清单外和原键，缺户不作已关，按公司和已读状态持久展示',async t=>{
  const f=await fixture(t),preview=expectOK(await f.get());
  assert.equal(preview.latest,null);assert.match(preview.notice,/休眠|离线/u);
  const [a,b]=preview.members;assert.equal(a.accountId,A);assert.deepEqual(a.enabledProjectIds,[project,'712']);
  assert.deepEqual(a.lockedProjectIds,[project]);assert.ok(a.outOfScopeProjectIds.includes('712'));assert.equal(a.asOf,f.at);
  assert.ok(a.pending.some(p=>p.operationKey==='original-key' && p.projectId===project && p.sid==='sa' && p.status==='uncertain'));
  assert.equal(b.accountId,B);assert.equal(b.uncovered,true);assert.equal(b.asOf,null);assert.deepEqual(b.enabledProjectIds,[]);
  const alert=preview.alerts.find(x=>x.accountId===A && x.message.includes('original-key'));assert.ok(alert);assert.equal(alert.readAt,null);
  assert.equal((await f.post('handoff/ack',{alertKey:alert.key},'orgalpha','wrong')).status,403);
  assert.equal((await f.get('handoff','orgbravo')).status,404);
  assert.equal((await f.post('handoff/ack',{alertKey:alert.key,company:'orgbravo'})).status,403);
  assert.equal((await f.post('handoff/ack',{alertKey:'wrong'})).status,404);
  const ack=expectOK(await f.post('handoff/ack',{alertKey:alert.key}));assert.ok(ack.alerts.find(x=>x.key===alert.key).readAt);
  await f.restart();const persisted=expectOK(await f.get());assert.ok(persisted.alerts.find(x=>x.key===alert.key).readAt);
  assert.ok(persisted.members[0].pending.some(p=>p.operationKey==='original-key'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,2);assert.deepEqual(f.calls,[]);
});

test('断网交接本地逐户撤权，留原预约和未决，取消队列；重复、冲突和重启不再写或授权',async t=>{
  const f=await fixture(t),draft=expectOK(await f.get()),data=input(draft.revision);
  assert.equal((await f.post('handoff',{...data,expectedRevision:'stale'})).status,409);
  assert.equal((await f.post('handoff',{...data,keepReview:null})).status,400);
  assert.equal((await f.post('handoff',{...data,closeProjects:true})).status,400);
  const [one,two]=await Promise.all([f.post('handoff',data),f.post('handoff',data)]);
  const result=expectOK(one);assert.equal(expectOK(two).close.id,result.close.id);assert.equal(result.latest.id,result.close.id);
  assert.equal(result.close.keepReview,true);assert.equal(result.close.members.length,2);assert.equal(result.close.members[1].blocked,'浏览器工作区待核');
  assert.ok(result.close.members[0].enabledProjectIds.includes(project));assert.ok(result.close.members[0].authorityUntil>=f.at);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM shows WHERE mode='observe' AND status='ending'").get().n,2);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM operations").get().n,2);
  assert.equal(f.db.prepare("SELECT status FROM operations WHERE id='queued-key'").get().status,'skipped');
  assert.equal(f.db.prepare("SELECT status FROM operations WHERE id='original-key'").get().status,'uncertain');
  assert.deepEqual(f.db.prepare('SELECT sid,status FROM ai_reviews').all().map(x=>[x.sid,x.status]),[['sa','armed']]);
  assert.equal((await f.post('handoff',{...data,keepReview:false})).status,409);
  assert.equal((await f.post('handoff',{...data,requestKey:randomUUID()})).status,409);
  const summaries=expectOK(await f.read('/company/orgalpha/api/live-plans')).plans;assert.equal(summaries[0].accounts,undefined);
  assert.ok(summaries[0].evidence);assert.equal(summaries[0].handoffSummary.pendingCount,1);assert.equal(summaries[0].handoffSummary.latestAt,result.close.at);
  await f.restart();const again=expectOK(await f.post('handoff',data));assert.deepEqual(again.close,result.close);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_closes').get().n,1);assert.deepEqual(f.calls,[]);
});

test('到期后原预约仅按显式选择撤回，空缺账户仍留交接风险，普通关闭保留既有语义',async t=>{
  const f=await fixture(t,{expired:true});
  f.db.exec("UPDATE shows SET status='stopped',mode='observe';UPDATE ai_reviews SET status='pending'");
  const pre=expectOK(await f.get()),data={...input(pre.revision),keepReview:false};
  assert.equal(pre.members.find(m=>m.accountId===A).reviewStatus,'pending');
  const result=expectOK(await f.post('handoff',data));assert.equal(result.close.members.find(m=>m.accountId===A).reviewStatus,'cancelled');
  assert.ok(result.close.members.find(m=>m.accountId===B).uncovered);assert.equal(f.db.prepare("SELECT status FROM operations WHERE id='original-key'").get().status,'uncertain');
  const mode=expectOK(await f.get('mode?mode=suggest'));
  expectOK(await f.post('mode',{expectedRevision:mode.revision,mode:'observe'}));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,2);assert.deepEqual(f.calls,[]);
});

test('公司范围的活动和反馈接口复用本排期并拒绝越权与无效的反馈对象',async t=>{
  const f=await fixture(t),activity=expectOK(await f.get('activity'));
  assert.ok(Array.isArray(activity.items));assert.equal((await f.get('activity','orgbravo')).status,404);
  assert.equal((await f.post('feedback',{company:'orgbravo',decisionId:'made-up'})).status,403);
  const result=await f.post('feedback',{outcome:'rejected',reason:'人工判断',decisionId:'made-up'});
  assert.ok([400,404,409].includes(result.status));assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,2);
  assert.deepEqual(f.calls,[]);
});

test('服务重启后交接在旧浏览器许可到期前保持进行中并拒绝并发的新交接，原操作只待核',async t=>{
  const f=await fixture(t);
  f.db.exec("UPDATE operations SET status='running' WHERE id='original-key'");
  const expiresUs=Number(process.hrtime.bigint()/1000n)+1_200_000;
  f.db.prepare('INSERT INTO browser_submissions VALUES(?,?)').run('original-key',expiresUs);
  await f.restart();const pre=expectOK(await f.get()),promise=f.post('handoff',input(pre.revision));
  let after;
  for (let i=0;i<80;i++) {
    after=expectOK(await f.get());if (after.latest) break;
    await new Promise(done=>setTimeout(done,2));
  }
  assert.equal(after.latest?.status,'releasing');assert.equal(after.members[0].sessionStatus,'ending');
  assert.equal((await f.post('handoff',input(after.revision))).status,409);
  const result=expectOK(await promise);assert.equal(result.close.status,'handedOff');
  assert.ok(Number(process.hrtime.bigint()/1000n)>=expiresUs);assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_closes').get().n,1);
  assert.equal(f.db.prepare("SELECT status FROM operations WHERE id='original-key'").get().status,'uncertain');assert.deepEqual(f.calls,[]);
});

test('采集或模型失败保留最近可信的逐户开关，不从其他户、另一版或稍后的时钟补读',async t=>{
  const f=await fixture(t),{db,at}=f;
  db.exec('DELETE FROM plan_ad_checks');
  const store=db.prepare('INSERT INTO samples(id,sid,at,rev,data,summary,analysis,note) VALUES(?,?,?,?,?,?,?,?)');
  const statDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(at);
  const good={accountId:A,company:'orgalpha',metricsEdition:'standard',statDate,projectCount:1,collectionStatus:'ok',
    projects:[{id:project,enabled:true}],browserEditions:{standard:{status:'ok',ledgerStatus:'ok',projectCount:1,capturedAt:at},
      marketing:{status:'ok',projectCount:1,capturedAt:at,projects:[{id:'888',enabled:true}]}}};
  const add=(id,time,p,analysis='off',note=null)=>store.run(id,'sa',time,1,JSON.stringify(p),JSON.stringify({...p,projects:undefined}),analysis,note);
  add('good',at,good);
  add('other-account',at+1,{...good,accountId:B,projects:[{id:'777',enabled:true}]});
  add('failed',at+2,{...good,projectCount:0,projects:[],browserEditions:undefined,error:'读取中断',collectionStatus:'error'},'failed','模型不可用，请核对授权');
  const m=expectOK(await f.get()).members[0];assert.deepEqual(m.enabledProjectIds,[project]);assert.deepEqual(m.enabledUnitIds,['888']);
  assert.equal(m.asOf,at);assert.ok(m.gaps.some(g=>g.includes('模型不可用')));assert.equal(m.uncovered,true);
});

test('原键重放的 result 时间不能覆盖更新的开关实测，确认后的单元回读带对象时间',async t=>{
  const f=await fixture(t),{db,at}=f;
  const record=db.prepare('INSERT INTO operation_events(operation_id,at,phase,status,observed) VALUES(?,?,?,?,?)');
  record.run('original-key',at-200,'readback','observed',0);record.run('original-key',at+1,'result','verified',0);
  let m=expectOK(await f.get()).members[0];assert.ok(m.enabledProjectIds.includes(project));
  assert.equal(m.projects.find(p=>p.id===project).asOf,at);
  record.run('original-key',at+2,'readback','observed',0);
  m=expectOK(await f.get()).members[0];assert.ok(!m.enabledProjectIds.includes(project));
  assert.deepEqual(m.projects.find(p=>p.id===project),{id:project,enabled:false,source:'operation-readback',asOf:at+2});
});

test('同场交接后重新授权，保留本户上一轮仍开启的项目和标准版单元，并接收旧原键的晚到回读',async t=>{
  const f=await fixture(t),{db,id,at}=f;
  db.exec("DELETE FROM plan_ad_checks;UPDATE shows SET status='stopped',mode='observe' WHERE id='sa'");
  localSeed(db,id,A,'sa-new',at+990,{projectIds:['713']});
  const add=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')");
  const read=(sid,capturedAt,projectIds,marketing)=>{
    const scope={company:'orgalpha',accountId:A,planId:id,source:'oceanengine-browser',metricsEdition:'standard',projectCount:projectIds.length};
    const standard={capturedAt,status:'partial',projectCount:projectIds.length};
    const summary={...scope,browserEditions:{standard,marketing}};
    const data={...summary,projects:projectIds.map(id=>({id,enabled:true}))};
    add.run(sid+'-round',sid,capturedAt,JSON.stringify(data),JSON.stringify(summary));
  };
  read('sa',at-20,[project,'712'],{capturedAt:at-20,status:'ok',projectCount:1,projects:[{id:'888',enabled:true}]});
  read('sa-new',at,['713'],{status:'error'});
  const preview=expectOK(await f.get()),member=preview.members[0];
  assert.equal(member.sid,'sa-new');
  assert.deepEqual([...member.enabledProjectIds].sort(),['712','713',project].sort());
  assert.deepEqual(member.enabledUnitIds,['888']);
  assert.ok(member.projects.find(p=>p.id==='712').historical);
  assert.ok(member.outOfScopeProjectIds.includes('712'));
  assert.ok(member.pending.some(p=>p.sid==='sa' && p.operationKey==='original-key'));

  const event=db.prepare("INSERT INTO operation_events(operation_id,at,phase,status,observed) VALUES('original-key',?,'readback','observed',?)");
  event.run(at+1,0);
  event.run(at-30,1); // Delayed event with an older physical observation.
  event.run(at+600000,1); // A future timestamp is outside the current receipt.
  const form=input(preview.revision),receipt=expectOK(await f.post('handoff',form)).close;
  assert.deepEqual([...receipt.members[0].enabledProjectIds].sort(),['712','713']);
  assert.deepEqual(receipt.members[0].projects.find(p=>p.id===project),{id:project,enabled:false,source:'operation-readback',asOf:at+1});
  await f.restart();
  assert.deepEqual(expectOK(await f.post('handoff',form)).close,receipt);
});

test('人工交接仅撤本场实际可撤的各轮预约，单独结束的独立场次保留原预约及各自 sid',async t=>{
  const f=await fixture(t),{db,at,id}=f;
  const old=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)"),book=db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES(?,'offline','pending')");
  for (const [sid,planAiMember] of [['older-auto',true],['independent',false]]) {
    old.run(sid,JSON.stringify({planId:id,accountId:A,planAiMember,projectIds:[]}),at-2000,at);book.run(sid);
  }
  const pre=expectOK(await f.get()),a=pre.members[0],bySid=m=>Object.fromEntries(m.reviews.map(r=>[r.sid,[r.status,r.inScope]]));
  assert.deepEqual(bySid(a),{sa:['armed',true],'older-auto':['pending',true],independent:['pending',false]});
  const receipt=expectOK(await f.post('handoff',{...input(pre.revision),keepReview:false})).close;
  assert.deepEqual(bySid(receipt.members[0]),{sa:['cancelled',true],'older-auto':['cancelled',true],independent:['pending',false]});
  assert.equal(db.prepare("SELECT status FROM ai_reviews WHERE sid='independent'").get().status,'pending');
});

test('旧轮的模型停权原因跨只读采样、已读和重启可见，再次故障生成独立的提醒',async t=>{
  const f=await fixture(t),{db,at}=f;
  const add=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,note) VALUES(?,'sa',?,1,'{}','{}',?,?)");
  const reason='模型服务限流，已切换为只采集。稍后在场次模式中恢复 AI 分析。';
  add.run('fail-1',at,'failed',reason);add.run('display-only',at+1,'off','只展示');
  const alert=v=>v.alerts.find(r=>r.accountId===A && r.message.includes('模型服务限流'));
  const one=alert(expectOK(await f.get()));assert.ok(one);expectOK(await f.post('handoff/ack',{alertKey:one.key}));
  await f.restart();assert.ok(alert(expectOK(await f.get())).readAt);
  add.run('fail-2',at+2,'failed',reason);const two=alert(expectOK(await f.get()));assert.notEqual(two.key,one.key);assert.equal(two.readAt,null);
  add.run('ok',at+3,'done',null);assert.equal(alert(expectOK(await f.get())),undefined);
});

test('中断的探测按本户原读数时间提示曾开启，后来的实际关闭优先，撤权后不带出旧线索',async t=>{
  const f=await fixture(t),{db,at,id}=f;
  db.exec('DELETE FROM plan_ad_candidates');
  const update=db.prepare('UPDATE plan_ad_checks SET observation=? WHERE slot_id=(SELECT slot_id FROM plan_account_slots WHERE plan_id=? AND account_id=?)');
  update.run(JSON.stringify({source:'oceanengine-api',accountId:A,readAt:null,status:'unknown',lastEnabled:{edition:'standard',id:project,readAt:at-100}}),id,A);
  let m=expectOK(await f.get()).members[0];assert.deepEqual(m.enabledProjectIds,[project]);assert.equal(m.projects[0].asOf,at-100);assert.equal(m.projects[0].historical,true);
  db.prepare("INSERT INTO operation_events(operation_id,at,phase,status,observed) VALUES('original-key',?,'readback','observed',0)").run(at);
  m=expectOK(await f.get()).members[0];assert.deepEqual(m.enabledProjectIds,[]);assert.equal(m.projects[0].asOf,at);
  db.prepare('INSERT INTO plan_capture_revocations VALUES(?,1,?)').run(A,at+1);
  m=expectOK(await f.get()).members[0];assert.deepEqual(m.projects,[]);assert.equal(m.asOf,null);assert.ok(m.pending.length);
});

test('历史样本明细损坏时标为缺口，仍可在本地撤权并保存交接',async t=>{
  const f=await fixture(t),{db,at}=f;db.exec('DELETE FROM plan_ad_checks');
  const summary=JSON.stringify({company:'orgalpha',accountId:A,metricsEdition:'standard',projectCount:1,collectionStatus:'ok'});
  db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES('broken','sa',?,1,'{',?,'off')").run(at,summary);
  const pre=expectOK(await f.get());assert.equal(pre.members[0].uncovered,true);
  const receipt=expectOK(await f.post('handoff',input(pre.revision)));assert.equal(receipt.close.members.length,2);assert.deepEqual(f.calls,[]);
});

test('重新核实账户归属后的新授权段不得恢复旧开关或旧回读，仍按原键保留未决',async t=>{
  const f=await fixture(t),{db,at,id}=f;
  db.prepare('INSERT INTO plan_capture_revocations VALUES(?,1,?)').run(A,at+1);
  db.prepare('UPDATE plan_capture_jobs SET auth_generation=1,auth_after=NULL WHERE plan_id=? AND account_id=?').run(id,A);
  db.prepare("INSERT INTO operation_events(operation_id,at,phase,status,observed) VALUES('original-key',?,'readback','observed',1)").run(at);
  const m=expectOK(await f.get()).members[0];assert.equal(m.asOf,null);assert.deepEqual(m.enabledProjectIds,[]);assert.ok(m.pending.some(p=>p.operationKey==='original-key'));
});

test('后一个成员保存失败回滚全部交接、撤权和跳过队列，同编号可安全重试',async t=>{
  const f=await fixture(t),{db}=f,pre=expectOK(await f.get()),form=input(pre.revision);
  db.exec(`CREATE TRIGGER fixture_member_unavailable BEFORE INSERT ON plan_close_members WHEN NEW.account_id='${B}'
    BEGIN SELECT RAISE(ABORT,'模拟交接记录不可用'); END`);
  assert.notEqual((await f.post('handoff',form)).status,200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM shows WHERE status='running' AND mode='auto'").get().n,2);
  assert.equal(db.prepare("SELECT status FROM operations WHERE id='queued-key'").get().status,'queued');
  assert.equal(db.prepare('SELECT count(*) AS n FROM plan_closes').get().n,0);
  assert.equal(expectOK(await f.get()).revision,pre.revision);
  db.exec('DROP TRIGGER fixture_member_unavailable');assert.equal(expectOK(await f.post('handoff',form)).close.members.length,2);
});

test('相同排期编号在两家公司的交接、复盘和已读状态相互隔离',async t=>{
  const f=await fixture(t,{sameIdElsewhere:true});
  const home=expectOK(await f.get()),other=expectOK(await f.get('handoff','orgbravo')),form=input(home.revision);
  assert.deepEqual(other.members.map(m=>m.accountId),['991']);assert.ok(other.members.every(m=>m.pending.length===0));
  assert.equal((await f.post('handoff',form,'orgbravo')).status,409);
  assert.equal((await f.post('handoff/ack',{alertKey:home.alerts[0].key},'orgbravo')).status,404);
  assert.equal(expectOK(await f.post('handoff',form)).close.members.length,2);assert.equal(expectOK(await f.get('handoff','orgbravo')).latest,null);
});

test('一版失读时交接和冻结清单保留该版原时刻的开启对象，较新全关实读与撤权优先',async t=>{
  const f=await fixture(t),{db,at,id}=f;
  db.exec('DELETE FROM plan_ad_checks');
  const store=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,'sa',?,1,?,?,'off')");
  function add(key,time,standard,marketing) {
    const packet={accountId:A,company:'orgalpha',planId:id,metricsEdition:'standard',projectCount:standard.projectCount,
      projects:standard.projects??[],browserEditions:{standard,marketing}};
    store.run(key,time,JSON.stringify(packet),JSON.stringify({...packet,projects:undefined}));
  }
  add('both',at-11000,{status:'ok',projectCount:1,capturedAt:at-11000,projects:[{id:project,enabled:true}]},
    {status:'ok',projectCount:1,capturedAt:at-11100,projects:[{id:'888',enabled:true}]});
  add('partial',at-1000,{status:'ok',projectCount:1,capturedAt:at-1000,projects:[{id:project,enabled:false}]},
    {status:'error',error:'读取标准版中断',projects:[],projectCount:null});
  // Both observations fall inside this grant and this session's lifetime.
  db.prepare("UPDATE shows SET created=? WHERE id='sa'").run(at-15000);
  const pre=expectOK(await f.get()),m=pre.members.find(x=>x.accountId===A);
  assert.deepEqual(m.enabledUnitIds,['888']);assert.equal(m.units[0].asOf,at-11100);assert.equal(m.units[0].historical,true);
  assert.deepEqual(m.enabledProjectIds,[]);assert.equal(m.projects[0].asOf,at-1000);
  const receipt=expectOK(await f.post('handoff',input(pre.revision))).close.members[0];
  assert.deepEqual(receipt.units,m.units);
  const slot=db.prepare('SELECT slot_id FROM plan_account_slots WHERE plan_id=? AND account_id=?').get(id,A).slot_id;
  db.prepare('INSERT INTO plan_ad_checks VALUES(?,0,?,?)').run(slot,at,JSON.stringify({accountId:A,source:'oceanengine-browser',status:'disabled',readAt:at}));
  const off=expectOK(await f.get()).members[0];
  assert.deepEqual(off.enabledUnitIds,[]);assert.equal(off.units[0].asOf,at);assert.equal(off.units[0].enabled,false);
  db.prepare('INSERT INTO plan_capture_revocations VALUES(?,1,?)').run(A,at+1);
  assert.deepEqual(expectOK(await f.get()).members[0].units,[]);
});

function seedTypedPending({db,id,at}) {
  db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES('typed-round','sa',?,1,'{}','{}','off')").run(at);
  db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,at,expires_at,
    expected_revision,digest,action,evidence) VALUES('typed-proposal',?,'sa',?,?,'budget','increase','typed-round',1,?,?,'v','d','{}','{}')`).run(id,A,project,at,at+50000);
  db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,request_digest,source,
    at,updated_at,status,book,delta_fen,revoked) VALUES('typed-id',?,'sa',?,?,'budget','increase','','typed-proposal','original-key','d','confirmed',
      ?,?,'uncertain','{}',10,1)`).run(id,A,project,at,at);
}

test('交接预览、统计和冻结记录保留类型化未决原键，和同名开关键分别标明队列',async t=>{
  const f=await fixture(t),{db,id,at}=f;
  seedTypedPending(f);
  const pre=expectOK(await f.get()),rows=pre.members[0].pending.filter(p=>p.operationKey==='original-key');
  assert.deepEqual(rows.map(x=>x.queue).sort(),['managed','switch']);
  assert.equal(rows.find(x=>x.queue==='managed').kind,'budget');
  assert.equal(expectOK(await f.read('/company/orgalpha/api/live-plans')).plans[0].handoffSummary.pendingCount,3);
  const receipt=expectOK(await f.post('handoff',input(pre.revision))).close;
  assert.deepEqual(receipt.members[0].pending.filter(p=>p.operationKey==='original-key').map(p=>p.queue).sort(),['managed','switch']);
  assert.equal(receipt.members[0].pending.find(p=>p.queue==='managed').planId,id);
});

test('两队列长清单在大屏有界，原交接收据保留全部原键且重启仍可查',async t=>{
  const f=await fixture(t),{db,at}=f;seedTypedPending(f);
  const add=db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES(?,'sa',?,1,?,0,'manual','uncertain','待核')");
  for(let i=0;i<205;i++) add.run('pending-key-'+i,at+i+1,String(1000+i));
  const pre=expectOK(await f.get()),member=pre.members[0];
  assert.equal(member.pending.length,200);assert.ok(member.pending.some(x=>x.queue==='managed' && x.operationKey==='original-key'));
  const form=input(pre.revision),first=expectOK(await f.post('handoff',form)).close;
  // The old, undispatched queued switch is cancelled by handoff.
  assert.equal(first.members[0].pending.length,207);
  assert.equal(new Set(first.members[0].pending.map(x=>x.queue+'/'+x.operationKey)).size,207);
  assert.equal(expectOK(await f.get()).latest.members[0].pending.length,200);
  await f.restart();const {expectedRevision,requestKey,keepReview}=expectOK(await f.get()).latest;
  assert.deepEqual(expectOK(await f.post('handoff',{expectedRevision,requestKey,keepReview})).close.members[0].pending,first.members[0].pending);
});

test('冻结成员分户恢复撤权，单户失败仍可重启查看两公司；原请求重试只补未确认户',async t=>{
  const calls=[];let failB=true;
  const f=await fixture(t,{sameIdElsewhere:true,revoke:async ({id,revision})=>{calls.push(id);if(id==='sb' && failB) throw Error('B 的本地账本暂不可读');return {revokedThrough:revision};}});
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.projectIds',json('[\"884\"]'),'$.allowPause',json('true')) WHERE id='sb'").run();
  const p=expectOK(await f.get()),payload=input(p.revision);
  const r=expectOK(await f.post('handoff',payload));assert.equal(r.close.status,'releasing');
  assert.equal(r.close.members[0].releaseStatus,'confirmed');assert.equal(r.close.members[1].releaseStatus,'pending');
  assert.match(r.close.members[1].releaseIssue,/账本|撤权/);assert.ok(r.close.members[1].nextRetryAt>0);
  const countA=calls.filter(x=>x==='sa').length;
  await f.restart();assert.equal(expectOK(await f.get()).latest.status,'releasing');assert.equal(expectOK(await f.get('handoff','orgbravo')).latest,null);
  assert.equal((await f.post('handoff',input(expectOK(await f.get()).revision))).status,409);
  failB=false;const done=expectOK(await f.post('handoff',payload));assert.equal(done.close.status,'handedOff');
  assert.equal(calls.filter(x=>x==='sa').length,countA);assert.equal(done.close.members[1].releaseStatus,'confirmed');
});

test('逐户撤权均已确认、批次终态写回前中断，重启只补结案且不再等待或撤权',async t=>{
  const revokes=[],f=await fixture(t,{revoke:r=>{revokes.push(r.id);return {revokedThrough:r.revision};}});
  const form=input(expectOK(await f.get()).revision);
  const done=expectOK(await f.post('handoff',form)).close,before=[...revokes];
  assert.equal(done.status,'handedOff');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_handoff_releases WHERE close_id=? AND confirmed_at IS NULL').get(done.id).n,0);
  // Restore the durable boundary after the last member acknowledgement but
  // before the separate transaction that writes the batch terminal timestamp.
  f.db.prepare('UPDATE plan_closes SET finished_at=NULL WHERE id=?').run(done.id);
  await f.restart();
  const recovered=expectOK(await f.get()).latest;
  assert.equal(recovered.id,done.id);assert.equal(recovered.status,'handedOff');assert.deepEqual(revokes,before);
});

test('长期单版部分读取保留每个对象的最后实测，重复预览不重扫整场大样本',async t=>{
  const f=await fixture(t),{db,at}=f,first=at-24000;
  db.exec('DELETE FROM plan_ad_checks');db.prepare("UPDATE shows SET created=? WHERE id='sa'").run(first-100);
  const add=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,'sa',?,1,?,?,'off')"),filler='x'.repeat(32000);
  function sample(i,pid,at,enabled=true) {
    const summary={accountId:A,company:'orgalpha',metricsEdition:'standard',projectCount:1,collectionStatus:'partial',
      browserEditions:{marketing:{status:'partial',projectCount:1,capturedAt:at},standard:{status:'error',error:'暂不可读'}}};
    return [String(i),at,JSON.stringify({...summary,browserEditions:{...summary.browserEditions,
      marketing:{...summary.browserEditions.marketing,projects:[{id:pid,enabled,materials:filler}]}}}),JSON.stringify(summary)];
  }
  db.exec('BEGIN');try {for(let i=0;i<1200;i++) add.run(...sample(i,i===0?'778':'779',first+i));db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
  const timed=async()=>{const start=performance.now(),response=expectOK(await f.get());return {ms:performance.now()-start,m:response.members[0]};};
  const cold=await timed();assert.deepEqual(cold.m.enabledUnitIds.sort(),['778','779']);assert.equal(cold.m.units.find(p=>p.id==='778').asOf,first);
  const warm=[];for(let i=0;i<5;i++)warm.push((await timed()).ms);warm.sort((a,b)=>a-b);
  t.diagnostic('同户 1,200 轮、约 38 MB；首次预览 '+Math.round(cold.ms)+' ms，重复预览中位 '+Math.round(warm[2])+' ms');
  assert.ok(warm[2]<Math.max(100,cold.ms*0.55),'重复预览应只读增量投影');
  add.run(...sample('late','778',at,false));assert.deepEqual((await timed()).m.enabledUnitIds,['779']);
  db.prepare("DELETE FROM samples WHERE id='late'").run();assert.deepEqual((await timed()).m.enabledUnitIds.sort(),['778','779']);
});
