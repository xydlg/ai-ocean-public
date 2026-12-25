import assert from 'node:assert/strict';
import {chmod,link,mkdtemp,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {createSessionObserver} from '../src/simple/center-sessions.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {verifiedLiveEvent} from '../src/simple/live-session.mjs';

const at=Date.parse('2026-12-08T00:02:00+08:00');
const day='2026-12-08';
const scope={company:'orgalpha',accountId:'123456789123456789'};
const session={...scope,anchorIdentity:'douyin:example_actor_12',platformSessionId:'7654321098765432109',
  startedAt:at-3*60*60_000,endedAt:null,platformAt:at-10_000};
const resolveEvent=(frame,now=at)=>verifiedLiveEvent(frame,{now});

function fixture(t,{liveSessionFile=null,mayRead=()=>true,beforeCapture=()=>{},clock=()=>at}={}) {
  const clients=Object.fromEntries(['orgalpha','orgbravo'].map(company=>[company,{
    checkSharedAccounts:async ([accountId])=>mayRead({company,accountId}),
  }]));
  const counts={spend:21.09,clicks:7};
  const funnel={'直播间曝光人数':23,'进入直播间人数':3};
  const input={fullData:true,spendFilterMinFen:10,updated:'12-08 00:01更新',liveSession:session};
  const platform={
    captureInventory:async({accountId,statDate})=>({accountId,statDate,complete:true,projects:[]}),
    capture:async({accountId,browserEdition})=>{
      beforeCapture(browserEdition);
      if (browserEdition==='legacy') return {...input,accountId,date:day,edition:'旧版',totalCount:1,
        summary:{...counts,shows:123,paid:1},units:[{id:'202',projectId:'501',...counts,shows:123,paid:1,
          enabled:true,funnel,material:{kind:'live',totalCount:null,rows:[]}}]};
      return {...input,accountId,day,projects:[{id:'101',switchOn:true,funnel,...counts,impr:123,pay:1,
        materialCount:1,materials:[{id:null,name:'直播间画面',switchOn:true,...counts,impr:123,pay:1}]}]};
    },
  };
  const service=createDataSources({clients,platform,clock,liveSessionFile});
  t.after(()=>service.close());
  return service;
}

async function localSnapshot(t) {
  const directory=await mkdtemp(join(tmpdir(),'ai-ocean-live-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'sessions.json');
  async function publish(records) {
    const staged=join(directory,'sessions.next');
    await writeFile(staged,JSON.stringify({version:1,records}),{mode:0o600,flag:'wx'});
    await rename(staged,file);
  }
  return {directory,file,publish};
}

test('两版浏览器的广告开关、素材、漏斗及更新时间不能证明实际场次',async t=>{
  const service=fixture(t);
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'ok');
  for (const group of Object.values(frame.browserEditions)) {
    assert.equal(group.projects[0].enabled,true);
    assert.equal(group.projects[0].spendFen,2109);
    assert.equal(group.projects[0].funnel['进入直播间人数'],3);
    assert.equal(typeof group.platformAt,'number');
  }
  assert.equal(frame.browserEditions.marketing.projects[0].materialCoverage,'live_only');
  assert.equal(frame.browserEditions.standard.projects[0].materials[0].id,null);
  assert.equal(resolveEvent({...frame,liveSession:session,plannedStartAt:at-60_000,plannedEndAt:at+60_000}),null);
  assert.equal(resolveEvent({...frame,source:'oceanengine-api',liveSession:session}),null);
});

test('只从私有本地记录接受证据，对象展开保留证据且 JSON 重放不能恢复',async t=>{
  const {file,publish}=await localSnapshot(t);
  await publish([{...session,extra:'原始字段只留在来源文件'}]);
  const service=fixture(t,{liveSessionFile:file});
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.statDate,day);
  assert.deepEqual(resolveEvent(frame),session);
  assert.deepEqual(resolveEvent({...frame}),session);
  assert.equal(resolveEvent({...frame,accountId:'42'}),null);
  assert.equal(resolveEvent({...frame,company:'orgbravo'}),null);
  assert.equal(resolveEvent({...frame,source:'oceanengine-api'}),null);
  assert.equal(Object.isFrozen(resolveEvent(frame)),true);
  const json=JSON.stringify(frame);
  assert.ok(!json.includes(session.platformSessionId));
  assert.ok(!json.includes(session.anchorIdentity));
  assert.equal(resolveEvent({...JSON.parse(json),liveSession:session}),null);
});

test('同主播多个户和跨企业记录按本轮完整企业及户号分别读取',async t=>{
  const {file,publish}=await localSnapshot(t);
  const sameAnchor={...session,accountId:'999999999999999999'};
  const otherCompany={...session,company:'orgbravo',anchorIdentity:'douyin:another_actor',platformSessionId:'222222222222222222'};
  await publish([otherCompany,session,sameAnchor]);
  const service=fixture(t,{liveSessionFile:file});
  const scopes=[scope,sameAnchor,otherCompany,{...scope,accountId:'123456789123456788'}];
  const frames=await Promise.all(scopes.map(row=>service.captureBrowser(row)));
  assert.deepEqual(frames.map(frame=>resolveEvent(frame)),[session,sameAnchor,otherCompany,null]);
});

test('独立平台时间控制证据有效期，支持跨北京时间自然日开播',async t=>{
  const {file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  const current={...session,platformAt:at-6*60_000};
  assert.equal(new Date(current.startedAt+8*60*60_000).toISOString().slice(0,10),'2026-12-07');
  await publish([current]);
  const frame=await service.captureBrowser(scope);
  assert.deepEqual(resolveEvent(frame),current);
  assert.equal(resolveEvent(frame,at+1),null);
  assert.equal(resolveEvent(frame,at-1),null);
  await publish([{...current,platformAt:current.platformAt-1}]);
  const stale=await service.captureBrowser(scope);
  assert.equal(stale.collectionStatus,'ok');
  assert.equal(resolveEvent(stale),null);
  await publish([{...current,platformAt:at+1}]);
  assert.equal(resolveEvent(await service.captureBrowser(scope),at+30_000),null);
});

test('同场重复及乱序记录保持真实下播时间，下一场保留自己的完整 ID',async t=>{
  const {file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  const live={...session,platformAt:at-60*60_000};
  const ended={...session,endedAt:at-30*60_000};
  await publish([ended,live,ended]);
  assert.deepEqual(resolveEvent(await service.captureBrowser(scope)),ended);
  await publish([live,{...ended,platformAt:ended.platformAt-1},ended]);
  assert.deepEqual(resolveEvent(await service.captureBrowser(scope)),ended);
  const next={...session,platformSessionId:'7654321098765432110',startedAt:at-40_000,platformAt:at-5_000};
  await publish([next]);
  assert.deepEqual(resolveEvent(await service.captureBrowser(scope)),next);
  // Replaying the old end still names only the old session. Deduplication and
  // matching the active session are responsibilities of the lifecycle consumer.
  await publish([ended]);
  assert.deepEqual(resolveEvent(await service.captureBrowser(scope)),ended);
});

test('竞争场次、主播冲突和已结束场次的反向状态都回到人工',async t=>{
  const {file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  const ended={...session,endedAt:at-20_000};
  for (const records of [
    [session,{...session,platformSessionId:'7654321098765432110'}],
    [session,{...session,anchorIdentity:'douyin:another_actor'}],
    [session,{...session,startedAt:session.startedAt+1}],
    [ended,{...ended,endedAt:ended.endedAt-1}],
    [ended,{...session,platformAt:ended.platformAt+1}],
    [{...session,platformAt:ended.platformAt+1},ended],
  ]) {
    await publish(records);
    assert.equal(resolveEvent(await service.captureBrowser(scope)),null,JSON.stringify(records));
  }
});

test('不完整的标识、隐含状态、秒级时间和无效时序均不进入生命周期',async t=>{
  const {file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  for (const invalid of [
    {anchorIdentity:undefined},{anchorIdentity:'主播 昵称'},{platformSessionId:'7654321…'},
    {platformSessionId:7654321098765432000},{endedAt:undefined},{endedAt:'2026-12-08T00:00:00+08:00'},
    {startedAt:Math.floor(session.startedAt/1000)},{platformAt:undefined},{platformAt:session.startedAt-1},
    {endedAt:session.startedAt},{endedAt:session.platformAt+1},
  ]) {
    await publish([{...session,...invalid}]);
    assert.equal(resolveEvent(await service.captureBrowser(scope)),null,JSON.stringify(invalid));
  }
});

test('记录不可用时浏览器仍正常发布广告读数',async t=>{
  const {directory,file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  let frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'ok');
  assert.equal(resolveEvent(frame),null);
  await writeFile(file,'{不完整',{mode:0o600});
  assert.equal(resolveEvent(await service.captureBrowser(scope)),null);
  await writeFile(file,JSON.stringify({version:2,records:[session]}));
  assert.equal(resolveEvent(await service.captureBrowser(scope)),null);
  await writeFile(file,Buffer.alloc(1024*1024+1));
  assert.equal(resolveEvent(await service.captureBrowser(scope)),null);
  await publish([session]);
  const alias=join(directory,'alias');
  await symlink(file,alias);
  assert.equal(resolveEvent(await fixture(t,{liveSessionFile:alias}).captureBrowser(scope)),null);
  const hard=join(directory,'hard');
  await link(file,hard);
  assert.equal(resolveEvent(await service.captureBrowser(scope)),null);
  await rm(hard);
  await chmod(file,0o644);
  frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'ok');
  assert.equal(resolveEvent(frame),null);
  await chmod(file,0o400);
  assert.deepEqual(resolveEvent(await service.captureBrowser(scope)),session);
});

test('授权在领取记录后撤销时不返回浏览器帧和场次证据',async t=>{
  const {file,publish}=await localSnapshot(t);
  await publish([session]);
  let accessChecks=0;
  const service=fixture(t,{liveSessionFile:file,mayRead:()=>++accessChecks<=4});
  await assert.rejects(service.captureBrowser(scope),{status:403});
  assert.equal(accessChecks,5);
});

function projectInventoryFrame(rows,listReadAt,{statDate=day,completedAt=listReadAt+1000}={}) {
  const sampledAt=Math.min(listReadAt,...rows.map(row=>row.readAt))-1000;
  return {...scope,source:'oceanengine-browser',statDate,sampledAt,completedAt,inventory:{
    ...scope,source:'oceanengine-browser',edition:'zhiqing',timeZone:'Asia/Shanghai',statDate,startedAt:sampledAt,readAt:completedAt,
    complete:false,projectComplete:true,projectCount:rows.length,projects:rows.map(({id})=>({id})),
    evidence:{projectList:{complete:true,total:rows.length}},projectSwitches:{listReadAt,rows},
  }};
}

test('完整盘点中开启的项目可在业绩列表为空时入场，开播后读取保持原场清单',async t=>{
  const {directory}=await localSnapshot(t);
  let now=at-30_000;
  const clock=()=>now;
  const ledger=createAnchorLedger({directory,clock});
  t.after(()=>ledger.close());
  const observer=createSessionObserver({ledger,clock,endMode:()=>{}});
  const {id,revision}=ledger.save({name:'低消耗场次',accounts:[scope]});
  now=at;
  const openingFrame=projectInventoryFrame([{id:'11',enabled:true,readAt:at-5000},
    {id:'12',enabled:false,readAt:at-4000},{id:'13',enabled:null,readAt:at-4000}],at-3000);
  openingFrame.browserEditions={standard:{status:'empty',statDate:day,platformAt:at-4000,capturedAt:at-2000,projects:[]}};
  observer.observe(openingFrame);
  const openingProjects=observer.opening([scope],now);
  assert.deepEqual(openingProjects,[{...scope,projectIds:['11']}]);
  ledger.start({id,revision,openingProjects});

  now=at+10_000;
  observer.observe(projectInventoryFrame([{id:'14',enabled:true,readAt:at+2000}],at+3000));
  assert.deepEqual(observer.opening([scope],now),[{...scope,projectIds:['14']}]);
  assert.deepEqual(ledger.getOpening(id),[{...scope,projectIds:['11']}]);
});

test('开场开关排除错户、缺页、晚于开场、过期及跨日证据',()=>{
  const opened=at+9*60*60_000;
  const row=(readAt)=>({id:'111',enabled:true,readAt});
  const sample=()=>projectInventoryFrame([row(opened-5000)],opened-3000);
  const wrongAccount=sample(),wrongCompany=sample(),partial=sample(),badPages=sample(),futureRow=sample();
  wrongAccount.inventory.accountId='123456789';
  wrongCompany.inventory.company='orgbravo';
  partial.inventory.projectComplete=false;
  badPages.inventory.evidence.projectList.complete=false;
  futureRow.inventory.projectSwitches.rows[0].readAt=opened+1000;
  const afterOpening=projectInventoryFrame([row(opened-1000),{id:'222',enabled:true,readAt:opened+1000}],opened+1000);
  const stale=projectInventoryFrame([row(opened-7*60_000)],opened-5*60_000);
  const yesterday=projectInventoryFrame([row(at-181_000)],at-180_000,{statDate:'2026-12-07'});
  for (const frame of [wrongAccount,wrongCompany,partial,badPages,futureRow,afterOpening,stale]) {
    const observer=createSessionObserver({clock:()=>opened+10_000});
    observer.observe(frame);
    assert.deepEqual(observer.opening([scope],opened),[{...scope,projectIds:[]}]);
  }
  const acrossMidnight=createSessionObserver({clock:()=>at});
  acrossMidnight.observe(yesterday);
  assert.deepEqual(acrossMidnight.opening([scope],at),[{...scope,projectIds:[]}]);

  const readBeforeOpening=createSessionObserver({clock:()=>opened+10_000});
  readBeforeOpening.observe(projectInventoryFrame([row(opened-5000)],opened-3000,{completedAt:opened+5000}));
  assert.deepEqual(readBeforeOpening.opening([scope],opened),[{...scope,projectIds:['111']}]);

  const legacy=createSessionObserver({clock:()=>opened});
  legacy.observe({...scope,source:'oceanengine-browser',completedAt:opened-1000,statDate:day,
    browserEditions:{standard:{status:'partial',platformAt:opened-2000,projects:[{id:'123',enabled:true}]}}});
  assert.deepEqual(legacy.opening([scope],opened),[{...scope,projectIds:['123']}]);
});

test('开场按实际开关读取时间处理两路冲突和延迟，一致的全量清单排除后来消失的项目',()=>{
  const observer=createSessionObserver({clock:()=>at});
  const row=(id,enabled,offset)=>({id,enabled,readAt:at-offset});
  observer.observe(projectInventoryFrame([row('11',true,30_000),row('12',false,30_000),row('13',true,20_000),
    row('14',true,10_000),row('15',false,20_000)],at-8000));
  function performance(readAt,projects) {
    observer.observe({...scope,source:'oceanengine-browser',statDate:day,completedAt:readAt+1000,
      browserEditions:{standard:{status:projects.length?'ok':'empty',capturedAt:readAt,platformAt:readAt-2000,projects}}});
  }
  performance(at-10_000,[{id:'13',enabled:false},{id:'14',enabled:false},{id:'15',enabled:true}]);
  performance(at-25_000,[{id:'12',enabled:true},{id:'13',enabled:true}]);
  observer.observe(projectInventoryFrame([row('12',true,45_000),row('13',true,45_000)],at-40_000));
  assert.deepEqual(observer.opening([scope],at),[{...scope,projectIds:['11','15']}]);
  performance(at-7000,[]);
  assert.deepEqual(observer.opening([scope],at),[{...scope,projectIds:['11']}]);

  observer.observe(projectInventoryFrame([row('11',true,5000)],at-4000));
  assert.deepEqual(observer.opening([scope],at),[{...scope,projectIds:['11']}]);
  observer.forgetAccount(scope);
  assert.deepEqual(observer.opening([scope],at),[{...scope,projectIds:[]}]);
});

test('业绩回退只为范围一致的智擎项目保留开场开关，兼容省略范围字段的旧回执',()=>{
  const conflicts=[{company:'orgbravo'},{accountId:'123'},{advertiserId:'123'},{edition:'marketing'},
    {statDate:'2026-12-07'},{day:'2026-12-07'},{source:'oceanengine-api'}];
  const frame={...scope,source:'oceanengine-browser',statDate:day,completedAt:at-1000};
  const group={status:'ok',platformAt:at-2000,projects:[{id:'101',enabled:true}]};
  const observe=standard=>{
    const observer=createSessionObserver({clock:()=>at});
    observer.observe({...frame,browserEditions:{standard}});
    return observer.opening([scope],at)[0].projectIds;
  };
  for (const fields of conflicts) assert.deepEqual(observe({...group,...fields}),[]);
  const mixed=conflicts.map((fields,i)=>({id:String(200+i),enabled:true,...fields}));
  assert.deepEqual(observe({...group,...scope,edition:'standard',projects:[...group.projects,...mixed,
    {id:'102',enabled:true,...scope,advertiserId:scope.accountId,edition:'智擎版'}]}),['101','102']);
});

test('采样帧贯通场次协调，旧场下播不会结束已开启的新场',async t=>{
  const {file,publish}=await localSnapshot(t);
  const service=fixture(t,{liveSessionFile:file});
  const oldEnd={...session,endedAt:at-60_000};
  const next={...session,platformSessionId:'7654321098765432110',startedAt:at-30_000};
  const starts=[],ends=[],modeEnds=[];
  let activeSession=null;
  const ledger={
    start({platformSessionId,startedAt}) {
      activeSession={id:`session-${starts.length+1}`,platformSessionId,startedAt};
      starts.push({platformSessionId,startedAt});
    },
    end({sessionId,platformSessionId,endedAt}) {
      assert.equal(sessionId,activeSession.id);
      ends.push({platformSessionId,endedAt});
      activeSession=null;
    },
  };
  const observer=createSessionObserver({ledger,clock:()=>at,endMode:id=>modeEnds.push(id)});
  const anchor={id:'fixture-anchor',revision:1,accounts:[scope],platformAnchorId:session.anchorIdentity};
  const observe=frame=>observer.observe(frame,{...anchor,activeSession});

  await publish([session]);
  const live=await service.captureBrowser(scope);
  observe({...JSON.parse(JSON.stringify(live)),liveSession:session});
  assert.equal(activeSession,null);
  observer.observe(live,{...anchor,platformAnchorId:'douyin:other_actor',activeSession});
  assert.equal(activeSession,null);
  observe(live);
  observe(live);
  await publish([oldEnd]);
  const ended=await service.captureBrowser(scope);
  observe(ended);
  await publish([next]);
  observe(await service.captureBrowser(scope));
  observe(ended);

  assert.deepEqual(starts,[session,next].map(({platformSessionId,startedAt})=>({platformSessionId,startedAt})));
  assert.deepEqual(ends,[{platformSessionId:session.platformSessionId,endedAt:oldEnd.endedAt}]);
  assert.deepEqual(modeEnds,[anchor.id]);
  assert.equal(activeSession.platformSessionId,next.platformSessionId);
});

test('可信平台下播仅关闭开播时点一致的人工场次，冲突和重送不会关闭下一场',async t=>{
  const {directory,file,publish}=await localSnapshot(t);
  let now=at;
  const clock=()=>now;
  const ledger=createAnchorLedger({directory,clock});
  t.after(()=>ledger.close());
  const source=fixture(t,{liveSessionFile:file,clock});
  const modeEnds=[];
  const observer=createSessionObserver({ledger,clock,endMode:id=>modeEnds.push(id)});
  const {id,revision}=ledger.save({name:'人工登记',accounts:[scope],platformAnchorId:session.anchorIdentity});
  const opened=ledger.start({id,revision});
  const sessionId=opened.activeSession.id;
  const current=()=>ledger.get(id,{historyLimit:0}).activeSession;

  for (let m=0;m<=10;m++) {
    now=at+m*60_000;
    const standard={status:'ok',dailyReadAt:now,totals:{spendFen:1000}};
    const marketing={status:'ok',dailyReadAt:now,totals:{spendFen:0}};
    ledger.record({...scope,source:'oceanengine-api',statDate:day,sampledAt:now,completedAt:now,
      editionReports:{standard,marketing}}, {spendStart:{id,opening:()=>[]}});
  }
  assert.equal(current().spendIdle.status,'pending_end');
  now=at+12*60_000;
  const end={...session,startedAt:at,endedAt:now-60_000,platformAt:now-1000};
  const observe=async records=>{
    await publish(records);
    observer.observe(await source.captureBrowser(scope),ledger.roster()[0]);
  };
  await observe([{...end,startedAt:end.startedAt-1}]);
  assert.match(observer.notice(id),/请核实开下播/u);
  await observe([{...end,anchorIdentity:'douyin:another_actor'}]);
  await observe([end,{...end,endedAt:end.endedAt+1}]);
  assert.equal(current().id,sessionId);
  assert.equal(current().startSource,'manual');
  assert.deepEqual(modeEnds,[]);

  await observe([end]);
  assert.equal(current(),null);
  assert.equal(observer.notice(id),null);
  const [closed]=ledger.history({id}).sessions;
  assert.deepEqual([closed.id,closed.startedAt,closed.endedAt,closed.platformSessionId],
    [sessionId,end.startedAt,end.endedAt,end.platformSessionId]);
  assert.deepEqual(modeEnds,[id]);

  await observe([end]);
  const next=ledger.start({id,revision:ledger.get(id).revision});
  await observe([end]);
  now+=2*60_000;
  await observe([{...end,startedAt:next.activeSession.startedAt,endedAt:now-1000,platformAt:now}]);
  assert.equal(current().id,next.activeSession.id);
  assert.match(observer.notice(id),/请核实开下播/u);
  assert.deepEqual(modeEnds,[id]);
  assert.deepEqual(ledger.history({id}).sessions.map(entry=>entry.id),[sessionId]);
});
