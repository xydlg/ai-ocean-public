import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {readMaterialEvidence} from '../src/dashboard/material-actions.mjs';

const now=Date.parse('2026-12-06T06:05:00Z'), day='2026-12-06', company='orgbravo';
const ids={planId:'test-plan',accountId:'00123',sessionId:'test-show',revision:4,roundId:'r2',now};
const action={kind:'materialSwitch',edition:'standard',accountId:ids.accountId,projectId:'00011',materialId:'00077',
  expectedEnabled:true,targetEnabled:false};
const material=(on=true,over={})=>({id:action.materialId,name:'唯一视频',enabled:on,status:null,...over});
const project=(rows,over={})=>({id:action.projectId,name:'父项目',materialCount:200,
  materials:[...Array.from({length:16},(_,i)=>({id:String(i+700),name:'其他'+i,enabled:false})),...rows],...over});

function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE workspace_owner(id INTEGER,company TEXT);
    CREATE TABLE shows(id TEXT,revision INTEGER,status TEXT,config TEXT,blocked TEXT);
    CREATE TABLE samples(id TEXT PRIMARY KEY,sid TEXT,at INTEGER,rev INTEGER,data TEXT,summary TEXT,packet TEXT);
    CREATE INDEX samples_show ON samples(sid,at DESC);`);
  db.prepare('INSERT INTO workspace_owner VALUES(1,?)').run(company);
  db.prepare("INSERT INTO shows VALUES(?,?, 'running',?,NULL)").run(ids.sessionId,ids.revision,JSON.stringify({
    company,accountId:ids.accountId,planId:ids.planId,planAiMember:true,dualSource:true}));
  function put(id,at,platformAt,projects=[project([material()])],opts={}) {
    const standard={status:'ok',platformAt,statDate:day,capturedAt:at,ledgerStatus:id==='r1'?'baseline':'ok',...opts.group};
    const row={accountId:ids.accountId,company,reportEdition:'both',metricsEdition:'standard',browserEditions:{standard},projects,
      collectionStatus:standard.ledgerStatus,platformAt,statDate:day,sampledAt:at,completedAt:at,...opts.data};
    db.prepare('INSERT OR REPLACE INTO samples VALUES(?,?,?,?,?,?,?)').run(id,ids.sessionId,at,opts.rev??ids.revision,
      JSON.stringify(row),JSON.stringify({evidenceRoundId:opts.origin??id}),opts.staged?'{}':null);
  }
  put('r1',now-90_000,now-120_000);
  put('r2',now-25_000,now-60_000);
  return {db,put};
}

test('素材依据取本户原始智擎明细，两次不同平台时点均命中截取给模型以外的视频',t=>{
  const {db}=setup(t);
  const e=readMaterialEvidence(db,ids,action);
  assert.equal(e.kind,'materialSwitch');assert.equal(e.materialId,'00077');assert.equal(e.observed,true);
  assert.deepEqual(e.refs.map(ref=>ref.sampleId),['r1','r2']);
  assert.equal(e.enabledCount,null,'入选素材不足整表，不能断言只剩一条');
});

test('同一 ID 并非不同父项目间的证据，不从入选素材缺席、重复或失败推断已暂停',t=>{
  const {db,put}=setup(t);
  for (const [projects,opts] of [
    [[project([]),project([material()],{id:'00012'})],{}],
    [[project([material(),material()])],{}],[[project([material()]),project([material()])],{}],
    [[project([material(false)])],{}],[[project([material()])],{group:{status:'error'}}],
    [[project([material()],{accountId:'999'})],{}],[[project([material()],{edition:'marketing'})],{}],
    [[project([material()],{projectId:'999'})],{}],[[project([material(true,{taskId:action.materialId})])],{}],
    [[project([material()])],{rev:2}],[[project([material()])],{staged:true}],
  ]) {
    put('r2',now-25_000,now-60_000,projects,opts);
    assert.throws(()=>readMaterialEvidence(db,ids,action));
  }
});

test('同一平台时点的重复读取不算两轮，跨日、过期、变更范围、错类型均阻断',t=>{
  const {db,put}=setup(t);
  put('r1',now-90_000,now-60_000);
  assert.throws(()=>readMaterialEvidence(db,ids,action));
  put('r1',now-90_000,now-120_000);
  for (const [scope,update] of [[{planId:'其他排期'},{}],[{revision:3},{}],[{roundId:'stale'},{}],
    [{now:now+360_001},{}],[{},{materialId:'live'}],[{},{taskId:'00077'}],[{},{edition:'marketing'}]]) {
    assert.throws(()=>readMaterialEvidence(db,{...ids,...scope},{...action,...update}));
  }
  put('r2',now-25_000,now-60_000,[project([material()])],{group:{statDate:'2026-12-05'}});
  assert.throws(()=>readMaterialEvidence(db,ids,action));
});

test('实测全量才给在投数量。素材恢复只接受两轮一致可核实的停用原因，不能用模型文案或单纯关态',t=>{
  const {db,put}=setup(t), restore={...action,expectedEnabled:false,targetEnabled:true,stopReason:'模型编造'};
  const fill=(status)=>{
    const rows=[project([material(false,{status})],{materialCount:17})];
    put('r1',now-90_000,now-120_000,rows);
    put('r2',now-25_000,now-60_000,rows);
  };
  for (const state of [null,'已暂停','审核不通过']) {
    fill(state);
    assert.throws(()=>readMaterialEvidence(db,ids,restore),/停投原因|恢复|审核/u);
  }
  fill('停投原因：运营手动暂停');
  const e=readMaterialEvidence(db,ids,restore);
  assert.match(e.stopReason,/运营手动暂停/u);
  assert.equal(e.enabledCount,0);
});

test('低消耗素材只按本场本户有效授权补证，分别保留业绩与控制读数，按两次已核实的平台时刻核旧值',async t=>{
  const {collectMaterialRoundSupplement}=await import('../src/dashboard/material-actions.mjs');
  const {db,put}=setup(t), local=at=>new Intl.DateTimeFormat('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Shanghai'}).format(at);
  const grant={kind:'materialSwitch',edition:'standard',accountId:ids.accountId,projectId:action.projectId,
    materialId:action.materialId,direction:'pause',expiresAt:now+60000};
  const req={accountId:ids.accountId,planAiMember:true,status:'running',mode:'auto',policyV1:{extraGrants:[
    {...grant,accountId:'9',materialId:'123'},{...grant,expiresAt:now-999_999},{...grant,projectId:'052',materialId:'002'},grant,grant]}};
  let calls=0;
  for (const [id,at,pt] of [['r1',now-90_000,now-120_000],['r2',now-25_000,now-60_000]]) {
    const platformTime='12-06 '+local(pt)+'更新';
    const raw={accountId:ids.accountId,day,updated:platformTime,pageUpdates:[{page:1,updated:platformTime}],listUpdates:[platformTime],
      projects:[{id:action.projectId,projectPage:1,materials:[],materialCount:200}]};
    const out=await collectMaterialRoundSupplement(raw,req,async(a,signal)=>{
      ++calls;assert.equal(a.materialId,grant.materialId);assert.ok(!signal.aborted);
      return {accountId:a.accountId,projectId:a.projectId,materialId:a.materialId,day,platformTime,
        name:'低消耗视频',observed:true,status:'投放中',enabledCount:2,secret:'不要保留'};
    },()=>at);
    assert.deepEqual(raw.projects[0].materials,[]);assert.deepEqual(out.projects[0].materials,[]);
    const [cm]=out.projects[0].controlMaterials;
    assert.equal(cm.enabled,true);assert.equal(cm.secret,undefined);assert.equal(cm.materialId,action.materialId);
    put(id,at,pt,[project([],{controlMaterials:[cm]})],{group:{platformTime}});
  }
  assert.equal(calls,2);
  const ev=readMaterialEvidence(db,ids,action);assert.equal(ev.name,'低消耗视频');assert.equal(ev.enabledCount,2);
  assert.equal(ev.refs.every(r=>r.source==='material-drawer'),true);
});

test('补证不能跳过权限、类型、对象或平台时间，不可凭早一页的时钟补入证据',async()=>{
  const {collectMaterialRoundSupplement}=await import('../src/dashboard/material-actions.mjs');
  const platformTime='12-06 14:04更新',raw={accountId:ids.accountId,day,updated:platformTime,listUpdates:[platformTime],
    pageUpdates:[{page:1,updated:platformTime}],projects:[{id:action.projectId,materials:[]}]};
  const grant={kind:'materialSwitch',edition:'standard',accountId:ids.accountId,projectId:action.projectId,
    materialId:action.materialId,direction:'pause',expiresAt:now+60000};
  const request={accountId:ids.accountId,planAiMember:true,status:'running',mode:'auto',policyV1:{extraGrants:[grant]}};
  let reads=0;
  for (const patch of [{mode:'suggest'},{aiOff:true},{planAiMember:false},{policyV1:{extraGrants:[{...grant,kind:'premiumSwitch',taskId:action.materialId}]}},
    {policyV1:{extraGrants:[{...grant,expiresAt:now}]}}]) {
    await collectMaterialRoundSupplement(raw,{...request,...patch},async()=>{++reads;},()=>now);
  }
  assert.equal(reads,0);
  for (const invalid of [{accountId:'9'},{projectId:'9'},{materialId:'9'},{taskId:action.materialId},{platformTime:'12-06 14:03更新'},
    {day:'2026-12-04'},{observed:null},{enabledCount:'0'}]) {
    const out=await collectMaterialRoundSupplement(raw,request,async()=>({accountId:ids.accountId,projectId:action.projectId,
      materialId:action.materialId,day,platformTime,name:'视频',observed:true,enabledCount:2,...invalid}),()=>now);
    assert.equal(out.projects[0].controlMaterials?.length??0,0);
  }
});

test('补读与同轮原素材行冲突，或同一父项目补读重复，不得择优确认开关',t=>{
  const {db,put}=setup(t),platformTime='12-06 14:04更新';
  const cm={accountId:ids.accountId,projectId:action.projectId,materialId:action.materialId,day,platformTime,
    name:'唯一视频',enabled:false,enabledCount:2};
  for (const controlMaterials of [[cm],[{...cm,enabled:true},{...cm,enabled:true}]]) {
    put('r2',now-25_000,now-60_000,[project([material()],{controlMaterials})],{group:{platformTime}});
    assert.throws(()=>readMaterialEvidence(db,ids,action),/冲突|不唯一|重复/u);
  }
});

test('模型仅获本户、本排期实际子对象；零消耗父项目的定向任务用一对盘点，缺详情标为观察，且不外发人群或名称',async t=>{
  const {managedAssetObjects}=await import('../src/dashboard/premium-actions.mjs');
  const {db,put}=setup(t);
  const cfg={accountId:ids.accountId,company,planId:ids.planId,planAiMember:true,dualSource:true,observedProjectIds:[action.projectId,'0777'],
    policyV1:{extraGrants:[{kind:'materialSwitch',edition:'standard',accountId:ids.accountId,projectId:action.projectId,
      materialId:action.materialId,direction:'pause',expiresAt:now+60_000}]}};
  db.prepare('UPDATE shows SET config=? WHERE id=?').run(JSON.stringify(cfg),ids.sessionId);
  const s={...cfg,id:ids.sessionId,status:'running',mode:'auto',revision:ids.revision,aiOff:false};
  const f=(at,pt,sample)=>{
    const tag='12-06 14:'+pt+'更新',p=project([],{controlMaterials:[{accountId:cfg.accountId,projectId:action.projectId,
      materialId:action.materialId,name:'敏感素材名',enabled:true,enabledCount:2,day,platformTime:tag,status:null,stopReason:null}]});
    put(sample,at,now-(pt==='03'?120000:60000),[p],{group:{platformTime:tag}});
    return p;
  };
  f(now-90_000,'03','r1');const p=f(now-25_000,'04','r2');
  const current={id:'r2',accountId:cfg.accountId,company,projects:[p]};
  const detail={pricingMode:'percent',rate:'5',parentBidFen:100,taskBidFen:105,audience:{regions:['不外发的人群'],ages:[],genders:[]}};
  const tasks=[{id:'03',projectId:'0777',page:1,name:'私有任务',enabled:false,status:'未生效',detail},
    {id:'04',projectId:'0777',page:1,name:'待核私有名',enabled:true,status:'生效中',detail:null}];
  let reads=0;
  const fetch=(_db,q)=>{
    ++reads;assert.equal(q.planId,cfg.planId);assert.equal(q.accountId,cfg.accountId);
    return [now-45_000,now-5000].map(at=>({accountId:q.accountId,startedAt:at-100,readAt:at,statDate:day,projects:[
      {id:'0777',page:1,targetTaskComplete:true,targetTasks:tasks},{id:'0999',page:1,targetTaskComplete:true,
        targetTasks:[{...tasks[0],projectId:'0999',id:'88888888'}]}]}));
  };
  const out=managedAssetObjects(db,s,current,now,fetch);
  assert.equal(reads,1);assert.ok(out.length<=12);
  assert.deepEqual(out.map(x=>x.kind).sort(),['material','premium','premium']);
  assert.equal(out.find(x=>x.taskId==='03').stable,true);assert.equal(out.find(x=>x.taskId==='03').rate,'5');
  assert.equal(out.find(x=>x.taskId==='04').readOnly,true);assert.equal(out.find(x=>x.taskId==='04').stable,false);
  assert.equal(out.find(x=>x.materialId===action.materialId).refs.length,2);
  assert.doesNotMatch(JSON.stringify(out),/不外发的人群|私有|敏感素材名|88888888|extraGrants|stopReason/u);
  assert.deepEqual(managedAssetObjects(db,{...s,aiOff:true},current,now,fetch),[]);
  assert.deepEqual(managedAssetObjects(db,s,{...current,accountId:'75'},now,fetch),[]);
  assert.equal(reads,1);
});

test('恢复引用上次真正点击且核实的同素材收据；其后观测到人工重开或原键不明时不沿用停因',t=>{
  const {db,put}=setup(t),restore={...action,expectedEnabled:false,targetEnabled:true};
  const off=[project([material(false,{status:'已暂停'})])];
  put('r1',now-90_000,now-120_000,off);put('r2',now-25_000,now-60_000,off);
  db.exec(`CREATE TABLE managed_action_proposals(id TEXT,sid TEXT,plan_id TEXT,action TEXT);
    CREATE TABLE managed_actions(id TEXT,plan_id TEXT,sid TEXT,account_id TEXT,project_id TEXT,child_id TEXT,kind TEXT,
    proposal_id TEXT,direction TEXT,status TEXT,clicked INTEGER,observed TEXT,dispatched_at INTEGER,updated_at INTEGER);`);
  db.prepare('INSERT INTO managed_action_proposals VALUES(?,?,?,?)').run('q',ids.sessionId,ids.planId,JSON.stringify({reason:'运营暂停低效视频'}));
  db.prepare('INSERT INTO managed_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('original',ids.planId,ids.sessionId,ids.accountId,
    action.projectId,action.materialId,'materialSwitch','q','pause','verified',1,'false',now-170000,now-150000);
  assert.equal(readMaterialEvidence(db,ids,restore).stopReceiptId,'original');
  db.exec('UPDATE managed_actions SET clicked=NULL');
  assert.throws(()=>readMaterialEvidence(db,ids,restore),/停投原因/u);
  db.exec('UPDATE managed_actions SET clicked=1');
  put('manual',now-125000,now-130000,[project([material(true)])]);
  assert.throws(()=>readMaterialEvidence(db,ids,restore),/停投原因|未连续|开启|人工/u);
});
test('全量业绩行里的开关开启也不能证明该素材有可投资格',t=>{
  const {db,put}=setup(t);
  const counted=[project([material(),material(true,{id:'200',name:'审核未通过',status:'审核不通过'})],{materialCount:18})];
  put('r1',now-90_000,now-120_000,counted);put('r2',now-25_000,now-60_000,counted);
  assert.equal(readMaterialEvidence(db,ids,action).enabledCount,null);
});

test('已在业绩列表的授权暂停目标同样补全可投数量，已达目标的关闭素材不占下一次补读时段',async()=>{
  const {collectMaterialRoundSupplement}=await import('../src/dashboard/material-actions.mjs');
  const platformTime='12-06 14:04更新',raw={accountId:ids.accountId,day,updated:platformTime,listUpdates:[platformTime],
    pageUpdates:[{page:1,updated:platformTime}],projects:[{id:action.projectId,materials:[{id:'001',switchOn:false},{id:'002',switchOn:true}]}]};
  const base={kind:'materialSwitch',edition:'standard',accountId:ids.accountId,projectId:action.projectId,
    direction:'pause',expiresAt:now+60_000};
  const req={accountId:ids.accountId,planAiMember:true,status:'running',mode:'auto',policyV1:{extraGrants:[
    {...base,materialId:'001'},{...base,materialId:'002'}]}};
  const out=await collectMaterialRoundSupplement(raw,req,async a=>({accountId:a.accountId,projectId:a.projectId,materialId:a.materialId,
    name:'在投视频',observed:true,enabledCount:1,day,platformTime}),()=>now);
  assert.deepEqual(out.projects[0].controlMaterials?.map(m=>[m.materialId,m.enabledCount]),[['002',1]]);
  const bad=[{...raw.projects[0],accountId:'99'},{...raw.projects[0],edition:'marketing'},
    {...raw.projects[0],materials:[{id:'001',switchOn:false},{id:'002',switchOn:true,taskId:'002'}]}];
  for (const p of bad) {
    let reads=0;
    const v=await collectMaterialRoundSupplement({...raw,projects:[p]},req,async()=>{reads++;},()=>now);
    assert.equal(reads,0);assert.equal(v.projects[0].controlMaterials,undefined);
  }
});
