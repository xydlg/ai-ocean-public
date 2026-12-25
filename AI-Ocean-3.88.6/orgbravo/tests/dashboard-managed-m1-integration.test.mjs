import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmodSync,mkdtempSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openSharedSettings} from '../src/dashboard/shared-settings.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const A='51000000000000101',B='52000000000000202',ids=[A,B];
const projects={[A]:'810001',[B]:'920002'},company='orgalpha',minute=60_000;
const savedAt=Date.parse('2026-12-07T02:00:00Z');
const policy={allowFrom:'confirmation',review:{windowSec:60,lagSec:121}};
const attributedCostPolicy={...policy,objective:'controlAttributedCost',targetCostFen:100};

async function fixture(t,{startMinute=0,aEnabled=true,aPaidByMinute=()=>0}={}) {
  const root=mkdtempSync(join(tmpdir(),'m1-integration-')),id=randomUUID();
  const control={now:savedAt,spendA:300000,intent:'hold',intentB:'hold',offlineB:false};
  const enabled={[A]:aEnabled,[B]:true},prompts=[],attempts=[],clicks=[],lastRound=new Map();
  t.mock.method(Date,'now',()=>control.now);
  function connected(accountId) {
    assert.ok(ids.includes(accountId));
    if (control.offlineB && accountId===B) throw new Error('模拟 B 户取数中断');
  }
  const sources=new Map(ids.map(accountId=>[accountId,managedReportClient({accountId,projectId:projects[accountId]})]));
  // A's daily total includes 10 yuan in marketing. Each B edition has a
  // constant 10 yuan of earlier spend, so its observed increase is exactly zero.
  const spend=(accountId,edition)=>accountId===A && edition==='standard'?control.spendA-1000:1000;
  const client={
    listReportAccounts:async()=>({advertisers:ids.map(advertiserId=>({advertiserId}))}),
    accountAccess:async accountId=>ids.includes(accountId)?'authorized':'revoked',
    async readReportRange(accountId,from,to,opts) {
      connected(accountId);
      const r=await sources.get(accountId).readReportRange(accountId,from,to,opts);
      r.totals.spendFen=r.days[0].spendFen=spend(accountId,opts.edition);
      return r;
    },
    async readReportDetails(query,opts) {
      connected(query.advertiserId);
      const r=await sources.get(query.advertiserId).readReportDetails(query,opts);
      for (const row of r.rows) row.spendFen=spend(query.advertiserId,query.edition);
      return r;
    },
    async readAdSwitches({advertiserId,edition,ids}) {
      connected(advertiserId);
      return {source:'oceanengine-api',advertiserId,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
        rows:ids.map(id=>({id,enabled:edition==='marketing' || enabled[advertiserId]}))};
    },
  };
  const beijing=()=>new Date(control.now+8*60*minute).toISOString();
  const platform={
    async readAdAvailability({accountId}) {
      connected(accountId);
      // A marketing unit stays enabled even when the Zhiqing project is off.
      return {source:'oceanengine-browser',accountId,statDate:beijing().slice(0,10),readAt:control.now,
        status:'enabled',edition:'marketing',id:projects[accountId],managedReadAt:control.now,
        managedCandidates:[{id:projects[accountId],name:'智擎项目',enabled:enabled[accountId]}]};
    },
    async capture({accountId,browserEdition}) {
      connected(accountId);
      const iso=beijing(),day=iso.slice(0,10),updated=iso.slice(5,10)+' '+iso.slice(11,16)+'更新',id=projects[accountId];
      if (browserEdition==='legacy') {
        const m={spend:spend(accountId,'marketing')/100,shows:5,clicks:1,paid:0};
        return {accountId,date:day,edition:'旧版',updated,totalCount:1,summary:m,
          units:[{id,projectId:'710001',name:'同编号的标准版单元',enabled:true,...m,material:{kind:'empty',totalCount:0,rows:[]}}]};
      }
      assert.equal(browserEdition,'zhiqing');
      return {accountId,day,updated,pageUpdates:[{page:1,updated}],projects:[{id,name:'智擎项目',switchOn:enabled[accountId],
        spend:spend(accountId,'standard')/100,impr:160,clicks:16,
        pay:accountId===A?aPaidByMinute(Math.floor((control.now-savedAt)/minute)):0,materialCount:0,materials:[]}]};
    },
    async setEnabled(r) {
      const {key,accountId,projectId}=r;
      attempts.push({key,accountId,projectId,reconcileOnly:r.reconcileOnly});
      assert.equal(r.browserEdition,'zhiqing');assert.equal(projectId,projects[accountId]);
      if (!r.reconcileOnly) {
        control.beforeCommit?.(r);
        if ((r.checkReportAccess && !await r.checkReportAccess(r.permissionSignal)) || !r.checkAllowed()) return {status:'skipped'};
        r.onBrowserObservation('precheck',enabled[accountId]);
        assert.equal(r.expected,enabled[accountId]);assert.notEqual(r.enabled,enabled[accountId]);
        const acknowledged=r.onBrowserCommit(control.now+100,100);
        enabled[accountId]=r.enabled;clicks.push([accountId,key,r.enabled]);
        acknowledged(true);
        if (control.loseReadback) {
          control.loseReadback();delete control.loseReadback;
          return {status:'uncertain',note:'点击后读数中断'};
        }
      }
      r.onBrowserObservation('readback',enabled[accountId]);
      return {status:'verified',observed:enabled[accountId]};
    },
  };
  const ai={
    status:async()=>({connected:true,sharing:true}),cachedModels:async()=>['offline'],close(){},
    async analyze({input}) {
      const frame=JSON.parse(input),{accountId,browserRoundId}=frame.fusion;
      const action=accountId===A?control.intent:control.intentB;
      prompts.push({accountId,input});
      return {summary:'复核本户项目',decisions:[{edition:'standard',projectId:projects[accountId],action,
        reason:accountId===A?'按本户项目证据判断':'无项目授权，提醒人工关注开启的项目',
        evidenceRefs:['round:'+browserRoundId],expectedEffect:'观察后续可比消耗',reviewWhen:'下一成熟窗口'}]};
    },
  };
  const cutoffs=new Map();
  const ledger={
    async configure(s) {assert.ok(s.revision>(cutoffs.get(s.id)??0),'撤销过的原版本不能重新开通');},
    async revokeManaged({id,revision}) {
      assert.ok(id && Number.isSafeInteger(revision) && revision>0);
      const revokedThrough=Math.max(cutoffs.get(id)??0,revision);
      cutoffs.set(id,revokedThrough);
      return {revokedThrough};
    },
    end:async()=>({outcome:'handed_off'}),
    async record(s,packet) {
      const current=packet.reports[0]?.projects[0],prior=lastRound.get(s.id);
      if (!current) return {accounts:[{status:'error'}],recentDecisionReady:false};
      lastRound.set(s.id,{at:control.now,spend:current.spend});
      const comparable=prior && control.now>prior.at && current.spend>=prior.spend;
      return {accounts:[{status:comparable?'ok':'baseline'}],recentDecisionReady:!!comparable,
        ...(comparable && {recent:{spendYuan:current.spend-prior.spend,orders:0}})};
    },
  };
  let http,csrf;
  const opts={directory:root,port:0,worker:false,includeHistory:false,ai,platform,ledger,
    reportClients:{[company]:client,orgbravo:{listReportAccounts:async()=>({advertisers:[]})}}};
  async function stopHttp() {await http?.close();http=null;csrf=null;}
  t.after(async()=>{try {await stopHttp();} finally {rmSync(root,{recursive:true,force:true});}});
  async function request(path,data,expected=200) {
    http??=await serve(opts);
    const url=new URL('/company/'+company+'/api/'+path,http.url);
    assert.equal(url.hostname,'127.0.0.1');
    const headers={Connection:'close'};
    if (data!==undefined) {
      csrf??=(await request('state?tokenOnly=1')).csrf;
      Object.assign(headers,{'Content-Type':'application/json','X-CSRF-Token':csrf});
    }
    const r=await fetch(url,{method:data===undefined?'GET':'POST',headers,redirect:'error',
      body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
    const body=await r.json();assert.equal(r.status,expected,path+' '+JSON.stringify(body).slice(0,650));
    return body;
  }
  const route=(suffix='',data,expected=200)=>request('live-plans/'+id+suffix,data,expected);
  async function authorize({allowEnable=false,policyV1=policy}={},expected=200) {
    const {revision}=await route('/mode');
    return route('/mode',{mode:'auto',backgroundConsent:true,goal:'控制本场归因成本',expectedRevision:revision,policyV1,
      grants:[{accountId:A,projectIds:[projects[A]],allowPause:true,allowEnable},
        {accountId:B,projectIds:[],allowPause:false,allowEnable:false}]},expected);
  }
  function at(n,spendFen=300000+n*100) {control.now=savedAt+n*minute;control.spendA=spendFen;}
  // Alternate ownership of one on-disk company database. HTTP always uses the
  // real service; the worker phase drives its real queues without wall-clock polling.
  async function work(fn) {
    await stopHttp();
    const store=openDashboard(join(root,'companies',company),{company}),prefs=openSharedSettings(root);
    const sched=planCapture(store.db,client,async checked=>{assert.ok(checked.every(id=>ids.includes(id)));},
      Date.now,{readAdAvailability:platform.readAdAvailability});
    const desk=new Dashboard({db:store.db,ai,platform,ledger,reportClient:client,checkAccounts:control.checkWriter,readSettings:prefs.read,
      latestApi:sched.latestApi,accountCaptureAllowed:sched.accountCaptureAllowed,planCandidateReader:sched.managedCandidates});
    const signal=desk.shutdown.signal;
    async function round(readAccounts=ids) {
      await sched.tick();
      const members=desk.sessions().filter(s=>s.status==='running');
      for (const s of members.filter(s=>readAccounts.includes(s.accountId))) {
        if (desk.row(s.id).applied!==s.revision) await desk.browserStep(signal,desk.row(s.id));
        await desk.browserStep(signal,desk.row(s.id));
      }
      for (const _ of members) {await desk.fusionApiStep(signal);await desk.analyzeStep(signal);}
    }
    function interruptAfterClick() {
      // Capture the durable state between the browser's click acknowledgement
      // and the dashboard's final receipt. The stand-in page keeps the click.
      const checkpoint=join(root,'interrupted.sqlite3'),target=store.db.location();
      control.loseReadback=()=>{store.db.prepare('VACUUM INTO ?').run(checkpoint);chmodSync(checkpoint,0o600);};
      return ()=>{assert.equal(store.db.isOpen,false);renameSync(checkpoint,target);};
    }
    try {return await fn({desk,sched,round,interruptAfterClick,step:()=>desk.browserStep(signal)});}
    finally {await desk.stopWorker();await sched.close();store.close();prefs.close();}
  }
  await request('settings',{model:'offline'});
  await request('plans',{id,anchor:'离线两户直播',douyinId:'fixture',accountIds:ids,capturePolicy:'enabledAds',
    startsAt:new Date(savedAt+startMinute*minute).toISOString(),endsAt:new Date(savedAt+40*minute).toISOString()});
  return {at,authorize,work,route,request,control,clicks,attempts,prompts,enabled};
}

test('保存后开播前建立逐户逐版基线，接管后列表和详情仍分别给出今日、本场及托管增量',async t=>{
  const f=await fixture(t,{startMinute:4});
  await f.work(async({sched})=>{
    f.at(1,300000);await sched.tick();
    f.at(2,380000);await sched.tick();
  });
  const early=(await f.route()).plan.evidence;
  assert.ok(early,'开播前的详情须带已采集的排期证据');
  assert.deepEqual([early.from,early.todaySpendFen,early.observedSpendFen,early.managedSpendFen],
    [savedAt+minute,382000,80000,null],'接管以前的 800 元属于本场观测，不属于 AI 托管');
  f.control.now+=10_000;const takeover=f.control.now;
  await f.authorize();
  await f.work(async({round})=>{
    f.at(3,380000);await round(); // First complete post-consent baseline, still before scheduled start.
    f.at(4,420000);await round();
    f.at(5,500000);await round();
  });
  const {plan}=await f.route(),{plans:[listed]}=await f.request('live-plans');
  for (const p of [plan,listed]) {
    assert.ok(p.evidence,'两种 HTTP 视图均须带出 evidence');
    const e=p.evidence;
    assert.deepEqual([e.todaySpendFen,e.observedSpendFen,e.managedSpendFen],[502000,200000,120000]);
    assert.deepEqual([e.from,e.managedFrom],[savedAt+minute,takeover]);
  }
  const accounts=plan.evidence.accounts;
  const a=accounts.find(a=>a.accountId===A);
  assert.equal(a.todaySpendFen,500000);assert.equal(a.versions.standard.observedSpendFen,200000);
  assert.equal(accounts.find(a=>a.accountId===B).observedSpendFen,0,'有前后两次相同读数的户仍应显示实测零增量');
  assert.deepEqual(f.clicks,[]);
});

test('两户只授 A 暂停，触线仍等模型；丢回读后交接和重试保留旧指令及 B 户风险',async t=>{
  const f=await fixture(t);
  await f.work(({sched})=>sched.tick());
  const granted=await f.authorize({policyV1:{...policy,spendAlertFen:1}});
  const {key,restart}=await f.work(async({desk,round,step,interruptAfterClick})=>{
    await round();f.at(1);await round();
    assert.deepEqual(desk.sessions().flatMap(s=>desk.state(s.id).actions),[],'已触线且两轮可比，模型保持时不能派发暂停');
    f.control.intent=f.control.intentB='pause';const restart=interruptAfterClick();
    f.at(2);await round();
    const a=desk.state(desk.sessions().find(s=>s.accountId===A).id),[op]=a.actions;
    assert.deepEqual(desk.state(desk.sessions().find(s=>s.accountId===B).id).actions,[],
      '即便模型也为 B 提出暂停，B 的智擎项目不能进入操作队列');
    assert.equal(op?.status,'queued','达到警戒线后，A 的正当暂停仍须能入队。'+JSON.stringify({
      note:a.rounds[0]?.analysisText,gap:a.fusionWait,decision:a.decisions[0],status:a.dualSourceStatus,ready:a.rounds[0]?.recentReady}));
    for (let i=0;i<2;i++) await step();
    assert.deepEqual(f.clicks,[[A,op.id,false]]);assert.equal(f.enabled[B],true);
    return {key:op.id,restart};
  });
  restart();
  for (const accountId of ids) {
    const own=f.prompts.filter(p=>p.accountId===accountId),other=accountId===A?B:A;
    assert.ok(own.length>=2,'两户都应在本户数据有效时收到分析');
    assert.ok(own.every(({input})=>!input.includes(other) && !input.includes(JSON.stringify(projects[other]))),'逐户模型不得收到其他户号或项目');
  }
  f.control.offlineB=true;f.at(7);
  await f.work(({sched})=>sched.tick());
  const preview=await f.route('/handoff'),a=preview.members.find(m=>m.accountId===A),b=preview.members.find(m=>m.accountId===B);
  assert.ok(a.pending.some(p=>p.operationKey===key && p.status==='uncertain'));
  assert.ok(b.uncovered && b.gaps.length,'B 断流后交接清单须保留未覆盖风险');
  const form={expectedRevision:preview.revision,requestKey:randomUUID(),keepReview:false};
  const receipt=(await f.route('/handoff',form)).close;
  assert.ok(receipt?.id);assert.equal(f.enabled[B],true);
  assert.equal((await f.route('/mode?mode=suggest')).mode,'observe');
  await f.work(async({step})=>{for (let i=0;i<8;i++) await step();});
  assert.deepEqual(f.attempts.map(r=>[r.key,r.reconcileOnly]),[[key,false],[key,true]],'重启和交接之后只读原键一次');
  assert.deepEqual(f.clicks,[[A,key,false]]);assert.equal(f.enabled[B],true);
  const retry=await f.route('/handoff',form);
  assert.deepEqual(retry.close,receipt,'旧请求重试应返回原冻结清单，不得按当前回读重写历史');
  assert.equal(retry.latest.id,receipt.id);
  const {items}=await f.route('/activity');
  const traced=items.find(item=>item.operation?.id===key);
  assert.ok(traced,'交接后的排期仍能追溯真实暂停');
  assert.equal(traced.accountId,A);assert.equal(traced.projectId,projects[A]);
  assert.deepEqual([traced.operation.status,traced.operation.clicked,traced.operation.observed],['verified',true,false]);
  assert.equal(traced.permission.allowed,true);assert.ok(Number.isInteger(granted.policyGeneration));
  assert.equal(traced.permission.policyGeneration??traced.permission.revision,granted.policyGeneration);
  assert.ok(traced.evidenceRefs.includes('round:'+traced.roundId));
  assert.ok(items.some(item=>item.accountId===B && item.action==='hold' && item.operation===null),'未授权户的历史建议仍可查');
  // A lost HTTP response can be retried after a new operator has taken over.
  f.control.offlineB=false;f.control.intent='hold';f.at(9);
  await f.work(({sched})=>sched.tick());
  const next=await f.authorize();
  assert.ok(next.policyGeneration>granted.policyGeneration);
  assert.deepEqual((await f.route('/handoff',form)).close,receipt);
  const current=await f.route('/mode?mode=suggest');
  assert.equal(current.revision,next.revision);assert.equal(current.mode,'auto','重放旧交接不能撤销新托管');
  const old=(await f.route('/activity')).items.find(item=>item.operation?.id===key);
  assert.equal(old?.permission.policyGeneration,granted.policyGeneration,'历史记录必须保留动作当时的策略版本');
});

test('A 仅有暂停权时不能开启，另授开启后仍因 B 缺数被拦截；补齐 B 后同一项目可开启',async t=>{
  const f=await fixture(t,{aEnabled:false,aPaidByMinute:n=>Math.min(n,8)});
  await f.work(({sched})=>sched.tick());
  const pauseOnly=await f.authorize({policyV1:attributedCostPolicy});
  assert.deepEqual(pauseOnly.policyV1?.review,{windowSec:60,lagSec:121},'窗口用整分钟，回传延迟保留秒');
  await f.authorize({allowEnable:true,policyV1:{...attributedCostPolicy,review:{windowSec:90,lagSec:121}}},400);
  assert.equal((await f.route('/mode')).revision,pauseOnly.revision,'非法窗口不能让扩大开启权限的请求部分生效');
  f.control.intent='enable';
  await f.work(async({round})=>{await round();f.at(1);await round();});
  const first=(await f.route('/activity')).items.find(row=>row.accountId===A && row.action==='enable' && row.at===savedAt+minute);
  assert.equal(first?.permission.allowed,false,'数据齐全时仍受 A 的暂停方向约束');
  assert.match(first.permission.reason,/未授权开启/);
  assert.equal(first.operation,null);assert.deepEqual(f.attempts,[]);
  const grants=await f.authorize({allowEnable:true,policyV1:attributedCostPolicy});
  f.control.intent='hold';
  await f.work(async({round})=>{f.at(2);await round();f.at(3);await round();});
  f.control.offlineB=true;f.control.intent='enable';
  await f.work(async({round})=>{f.at(4);await round();});
  const {plan}=await f.route(),{items}=await f.route('/activity');
  assert.equal(plan.evidence.complete,false,'全场应标记为部分覆盖');
  const blocked=items.find(row=>row.accountId===A && row.action==='enable' && row.at===savedAt+4*minute);
  assert.ok(blocked && blocked.permission.allowed===false && blocked.permission.reason,'A 的开启建议须留下具体拦截原因');
  assert.equal(blocked.permission.code,'coverage');
  assert.equal(blocked.permission.policyGeneration,grants.policyGeneration);
  assert.equal(blocked.operation,null);assert.deepEqual(f.attempts,[]);
  f.control.offlineB=false;f.control.intent='hold';
  await f.work(async({round,step})=>{
    for (let n=5;n<=7;n++) {f.at(n);await round();}
    f.control.intent='enable';f.at(8);await round();
    for (let i=0;i<2;i++) await step();
  });
  const activity=await f.route('/activity'),allowed=activity.items.find(row=>row.accountId===A && row.operation?.status==='verified');
  assert.ok(allowed && allowed.permission.allowed && allowed.action==='enable','数据恢复后，原授权允许该开启动作。'+
    JSON.stringify(activity.items.find(row=>row.accountId===A && row.action==='enable')?.permission));
  assert.deepEqual(f.clicks,[[A,allowed.operation.id,true]]);
  assert.ok(allowed.review?.evidenceId,'有点击与独立回读的动作应登记后评');
  assert.equal(allowed.review.status,'waiting','回传延迟未结束，不应提前给出经营效果');
  // A's platform updates on whole minutes. The two comparison windows are
  // [7,8] and [8,9]; the second matures at minute 11 plus one second.
  f.control.intent='hold';
  await f.work(async({round,desk})=>{
    f.at(9,301100);await round();
    f.control.now=savedAt+11*minute+999;desk.tick();
  });
  const review=async()=>(await f.route('/activity')).items.find(row=>row.operation?.id===allowed.operation.id).review;
  assert.equal((await review()).status,'waiting','121 秒回传延迟还差 1 毫秒');
  f.control.now++;
  await f.work(({desk})=>desk.tick());
  const mature=await review();
  assert.equal(mature.status,'comparable',mature.reason);
  assert.deepEqual([mature.before.spendFen,mature.after.spendFen,mature.after.paid,mature.after.costFen],[100,300,0,null]);
  assert.deepEqual([mature.before.paid,mature.before.costFen],[1,100]);
  assert.ok(mature.revision>allowed.review.revision);
  const archived=await f.route('/activity?evidenceId='+encodeURIComponent(allowed.review.evidenceId));
  assert.deepEqual(archived.items.map(x=>x.review),[allowed.review],'旧证据引用仍能回查到当时的等待结论');
  assert.deepEqual(f.clicks,[[A,allowed.operation.id,true]],'追评成熟不会追加广告动作');
});

test('开启已入队，浏览器准备提交时只有 B 的浏览器读数过期，原许可立即失效',async t=>{
  const f=await fixture(t,{aEnabled:false,aPaidByMinute:n=>n});
  f.control.now+=15_000; // Each account API samples at :15; browser captures run independently.
  await f.work(({sched})=>sched.tick());
  await f.authorize({allowEnable:true,policyV1:{...attributedCostPolicy,review:{windowSec:60,lagSec:0}}});
  const observed={};
  await f.work(async({desk,round})=>{
    await round();
    f.at(1);f.control.now+=15_000;await round();
    f.at(2);f.control.now+=5_000;await round([B]);
    f.control.now+=10_000;f.control.intent='enable';await round([A]);
    const s=desk.sessions().find(s=>s.accountId===A),view=desk.state(s.id),[op]=view.actions;
    assert.equal(op?.status,'queued','B 的读数只比 A 早 10 秒时，应能领取正常开启指令。'+
      JSON.stringify(view.decisions[0]?.decisions[0]?.permission));
    f.control.beforeCommit=request=>{
      observed.before=request.checkAllowed();
      observed.expiresAt=request.expiresAt;
      f.control.now=savedAt+3*minute+6_000;
      observed.local=desk.fusion.canAct(s,{round_id:op.roundId,pid:op.projectId,expected:Number(op.expected)});
      observed.after=request.checkAllowed();
    };
    await desk.browserStep(desk.shutdown.signal,desk.row(s.id));
    assert.equal(desk.state(s.id).actions[0].status,'skipped');
  });
  assert.equal(observed.before,true);assert.equal(observed.local,true,'A 自己的项目、来源、有效期仍然满足原提交检查');
  assert.equal(observed.after,false,'最终许可必须重新核对整场时效');
  assert.ok(observed.expiresAt>savedAt+2*minute+15_000 && observed.expiresAt<=savedAt+3*minute+5_000,
    '发给浏览器的许可不能超过 B 读数的有效时间');
  assert.deepEqual(f.clicks,[]);assert.equal(f.enabled[A],false);
});

test('未分享摘要的原启停在派发和最终提交分别读取本户最新目录，准备期间撤权不产生点击',async t=>{
  const f=await fixture(t);await f.work(({sched})=>sched.tick());
  await f.authorize({policyV1:{allowFrom:'confirmation'}});
  let available=true;const checks=[];
  f.control.checkWriter=async (accounts,{signal,fresh})=>{
    assert.equal(fresh,true);assert.deepEqual(accounts,[A]);signal.throwIfAborted();
    checks.push(available);if(!available) throw Error('模拟最新目录已撤回此户');
  };
  await f.work(async({desk,round,step})=>{
    await round();f.control.intent='pause';f.at(1);await round();
    const sid=desk.sessions().find(s=>s.accountId===A).id;
    assert.equal(desk.state(sid).actions[0]?.status,'queued');
    f.control.beforeCommit=()=>{available=false;};
    for(let i=0;i<3 && desk.state(sid).actions[0].status==='queued';i++) await step();
    assert.equal(desk.state(sid).actions[0].status,'skipped');
    assert.deepEqual(checks,[true,false]);
    assert.deepEqual(f.clicks,[]);
  });
});
