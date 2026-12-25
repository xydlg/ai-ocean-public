import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {capture as captureProjectList,captureInventory,draftManagedAction,executeManagedAction,setEnabled,verifyStopped} from '../src/dashboard/platform.mjs';
import {matchCreatedPremium} from '../src/dashboard/create-premium-model.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openSharedSettings} from '../src/dashboard/shared-settings.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const company='orgalpha',A='810000000000501',B='810000000000502',accounts=[A,B],project={[A]:'71051',[B]:'71052'};
const minute=60_000,iso=t=>new Date(t).toISOString();
const originalTerms={optimizationGoal:'本户平台付费',pricingBasis:'按转化出价',stepFen:1};
const changedTerms={optimizationGoal:'点击',pricingBasis:'按点击出价',stepFen:10};
const owned=ids=>({advertisers:ids.map(advertiserId=>({advertiserId}))});
function isolatedEnv(t,values) {
  for (const [key,value] of Object.entries(values)) {
    const prior=process.env[key];
    if(value===null) delete process.env[key];else process.env[key]=value;
    t.after(()=>{if(prior===undefined) delete process.env[key];else process.env[key]=prior;});
  }
}
async function fixture(t,{env={},accountIds=accounts,capturePolicy='enabledAds'}={}) {
  const dir=mkdtempSync(join(tmpdir(),'full-desk-')),home=join(dir,'codex'),database=join(dir,'companies',company,'dashboard.sqlite3'),id=randomUUID();
  const ledgerDatabase=join(home,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
  isolatedEnv(t,{CODEX_HOME:home,AI_OCEAN_DASHBOARD_DIR:dir,OCEANENGINE_KNOWLEDGE_DB:join(dir,'knowledge.sqlite3'),
    AI_OCEAN_MANAGED_CONFIRM:null,AI_OCEAN_MANAGED_AUTO:null,AI_OCEAN_PLAN_SHUTDOWN:null,...env});
  const real=Date.now.bind(Date);
  // Real Python receipts verify the current Beijing reporting day. At midnight there
  // are no four same-day historical minutes yet. Wait once instead of fabricating them.
  const day=24*60*minute,within=(real()+8*60*minute)%day,history=3*minute+1000;
  const delay=within<history?history-within:within>=day-minute?day-within+history:0;
  if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
  const base=real()-3*minute;
  const ctl={now:base,enabled:{[A]:true,[B]:true},inventoryOffline:null,dropReadback:null,budgetFen:80000,
    writes:[],prompts:[],typed:[],taskIds:['00017'],materials:['00771','00772'],bidFen:400,materialOn:true,taskOn:true,rate:'5',
    sampleTerms:{...originalTerms},pageTerms:{...originalTerms},bidSupplementReads:[],sharedChecks:[]};
  t.mock.method(Date,'now',()=>ctl.followWall?real():ctl.now);
  const assertAccount=ids=>{if(!ids.every(a=>accountIds.includes(a)))throw Object.assign(Error('未核实该户'),{status:403});};
  const reports=new Map(accountIds.map(a=>[a,managedReportClient({accountId:a,projectId:project[a]})]));
  const directoryAllows=id=>accountIds.includes(id) && id!==ctl.revokedAccount;
  const client={async listReportAccounts(){return owned(accountIds.filter(directoryAllows));},
    async accountAccess(id){return directoryAllows(id)?'authorized':'revoked';},
    async checkSharedAccounts(ids,{signal}={}){
      signal?.throwIfAborted();assertAccount(ids);
      ctl.sharedChecks.push({ids:[...ids],revoked:ctl.revokedAccount??null});
      return ids.every(directoryAllows);
    },
    async readReportRange(accountId,from,to,opts){assertAccount([accountId]);return reports.get(accountId).readReportRange(accountId,from,to,opts);},
    async readReportDetails(q,opts){assertAccount([q.advertiserId]);return reports.get(q.advertiserId).readReportDetails(q,opts);},
    async readAdSwitches({advertiserId,edition,ids}){
      assertAccount([advertiserId]);return {source:'oceanengine-api',advertiserId,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
        rows:ids.map(id=>({id,enabled:edition==='marketing'||ctl.enabled[advertiserId]}))};
    }};
  const beijing=n=>iso(n+8*60*minute);
  // Mutable external page state. A successful effect must originate at the production
  // bridge's callback after the real Python ledger reserves and consumes the ticket.
  const vals={
    budget:['budgetFen','targetFen'],bid:['bidFen','targetFen'],materialSwitch:['materialOn','targetEnabled'],
    premiumSwitch:['taskOn','targetEnabled'],premiumRate:['rate','targetRate'],
  };
  const usePage=async(request,run)=>{
    const {accountId:a,action:x}=request;assert.equal(a,A);assert.equal(x.projectId,project[A]);
    if(x.kind==='materialSwitch')assert.equal(x.materialId,ctl.materials[0]);
    if(['premiumRate','premiumSwitch'].includes(x.kind))assert.equal(x.taskId,ctl.taskIds[0]);
    const pair=vals[x.kind],read=()=>pair?ctl[pair[0]]:null;
    return run(async(operation,fields)=>{
      assert.equal(fields.action.kind,x.kind);
      if(operation==='managedDraft')return {status:'draft',submitted:false,oldFen:read(),targetFen:x.targetFen};
      assert.equal(operation,'managedReadback');
      if(x.kind==='bid')assert.deepEqual(fields.action.bidTerms,ctl.pageTerms,'独立回读必须使用账本保存的提交前计价口径');
      if(x.kind==='createPremium'){
        const got=matchCreatedPremium(x,ctl.newTaskSnapshot,ctl.newTaskDetail);
        return got;
      }
      return {observed:read(),verified:true};
    },async(_fields,commit,options)=>{
      assert.equal(options.operation,'managedCommit');
      let clicked=false;
      ctl.whenPageReady?.(x);
      await commit(deadline=>{
        assert.ok(Date.now()<deadline);
        if(pair)ctl[pair[0]]=x[pair[1]];
        else {
          assert.equal(x.kind,'createPremium');assert.deepEqual(x.before.ids,ctl.taskIds);
          const newId='74099',p=x.params;ctl.taskIds.push(newId);
          ctl.newTaskSnapshot={accountId:a,projectId:x.projectId,complete:true,ids:[...ctl.taskIds],readAt:x.before.readAt+2};
          ctl.newTaskDetail={accountId:a,projectId:x.projectId,id:newId,name:p.name,params:{...p,parentBidFen:ctl.bidFen,parentBudgetFen:ctl.budgetFen},
            enabled:true,status:'进行中',
            pricingMode:p.bidMode,rate:p.rate,parentBidFen:400,taskBidFen:420,parentBudgetFen:80000,
            audience:{regions:p.regions,genders:p.genders,ages:p.ages},budget:{mode:p.budgetMode,amountFen:p.budgetFen}};
        }
        ctl.writes.push({kind:x.kind,a,pid:x.projectId,key:request.key});clicked=true;
      },request.signal,{observed:read(),...(x.kind==='bid' && ctl.pageTerms && {before:{bidTerms:ctl.pageTerms}})});
      return {clicked,observed:read()};
    });
  };
  const platform={
    draftManagedAction:r=>draftManagedAction(r,{useAccount:usePage}),
    executeManagedAction:r=>executeManagedAction(r,{useAccount:usePage}),
    async readAdAvailability({accountId}) {
      assertAccount([accountId]);return {source:'oceanengine-browser',accountId,statDate:beijing(ctl.now).slice(0,10),
        readAt:ctl.now,status:'enabled',edition:'marketing',id:project[accountId],managedReadAt:ctl.now,
        managedCandidates:[{id:project[accountId],name:'夹具项目',enabled:ctl.enabled[accountId]}]};
    },
    async capture(request) {
      const {accountId,browserEdition}=request;
      assertAccount([accountId]);const p=project[accountId],when=beijing(ctl.now),day=when.slice(0,10),updated=when.slice(5,10)+' '+when.slice(11,16)+'更新';
      if(browserEdition==='legacy') {
        const m={spend:92,shows:4400,clicks:95,paid:0};
        return {accountId,date:day,edition:'旧版',updated,totalCount:1,summary:m,
          units:[{id:p,projectId:'31001',name:'同号标准版',enabled:true,...m,material:{kind:'empty',totalCount:0,rows:[]}}]};
      }
      const rounds=Math.floor((ctl.now-base)/minute),income=100+rounds;
      const raw={accountId,day,updated,listUpdates:[updated],pageUpdates:[{page:1,updated}],projects:[{id:p,page:1,name:'本户智擎项目',switchOn:ctl.enabled[accountId],
        spend:income,impr:2000,clicks:42,pay:3+rounds,budget:(ctl.budgetFen/100)+'元',bid:(ctl.bidFen/100)+'元',
        materialCount:2,materials:ctl.materials.map((id,i)=>({id,name:'本户独立视频'+i,type:'video',switchOn:i===0?ctl.materialOn:true,spend:income/2,impr:1000,clicks:21,pay:1}))}]};
      if(!request.policyV1?.extraGrants?.some(g=>g.kind==='bid'))return raw;
      // The regular collector releases the primary reader and requests each authorized bid row.
      // Only these two external page reads are simulated. The supplement validates the scope and price.
      return captureProjectList(request,()=>({readRound:async()=>raw,releaseScheduled:async()=>{}}),undefined,undefined,
        async(_request,a)=>{
          assert.deepEqual([a.accountId,a.projectId,a.kind,a.expectedFen],[accountId,p,'bid',ctl.bidFen]);
          ctl.bidSupplementReads.push(ctl.now);
          if(!ctl.sampleTerms)throw Error('本户原项目行没有明确的优化目标、计价口径和步长');
          return {accountId,projectId:p,edition:'standard',field:'bid',observedFen:ctl.bidFen,bidTerms:{...ctl.sampleTerms}};
        });
    },
    captureInventory:r=>captureInventory(r,async({accountId,statDate,startedAt})=>{
      assertAccount([accountId]);const p=project[accountId];
      const proof=total=>({total,pageSize:20,pagesRead:1,complete:true,issue:null});
      return {accountId,statDate,startedAt,readAt:ctl.now,projectEvidence:proof(1),projects:[{id:p,page:1,name:'本户项目',
        targetTaskEvidence:proof(ctl.taskIds.length),targetTasks:ctl.taskIds.map(id=>({id,projectId:p,page:1,name:'已登记任务',
          enabled:ctl.taskOn,status:'进行中',detail:{accountId,projectId:p,taskId:id,page:1,name:'已登记任务',status:'进行中',enabled:ctl.taskOn,
            pricingMode:'percent',rate:ctl.rate,parentBidFen:ctl.bidFen,taskBidFen:Math.round(ctl.bidFen*(1+Number(ctl.rate)/100)),
            audience:{regions:['华东'],genders:[],ages:[]},budget:{mode:'limited',amountFen:15000}}}))}]};
    }),
    async setEnabled(request) {
      assertAccount([request.accountId]);const a=request.accountId;
      return setEnabled(request,{useAccount:async(_,run)=>run(async(method,fields)=>{
        assert.equal(fields.projectId,project[a]);
        assert.equal(method,'read');
        if(ctl.dropReadback===a && !ctl.enabled[a]) throw Error('模拟点击后失联');
        return {disabled:false,observed:ctl.enabled[a]};
      },async(fields,commit)=>{
        let clicked=false;
        await commit(deadline=>{
          assert.ok(Date.now()<deadline);assert.equal(fields.projectId,project[a]);assert.equal(ctl.enabled[a],fields.expected);
          ctl.enabled[a]=!ctl.enabled[a];clicked=true;ctl.writes.push({kind:'projectSwitch',a,pid:fields.projectId,key:request.key,observed:ctl.enabled[a]});
        },request.signal);
        return {clicked};
      })});
    },
    async verifyStopped(request) {
      const a=request.accountId;assertAccount([a]);
      return verifyStopped(request,async(_,run)=>run(async(method,scope)=>{
        assert.equal(method,'verify');assert.deepEqual(scope.projectIds,[project[a]]);
        if(ctl.dropReadback===a && !ctl.enabled[a] || ctl.inventoryOffline===a) throw Error('本户全量回读中断');
        return {accountId:a,revision:scope.revision,projects:[{id:project[a],switch:ctl.enabled[a]?'on':'off'}],
          complete:true,capturedAt:iso(real()),unlistedProjectIds:[],evidence:'模拟外部页的本户全量实测'};
      }));
    },
  };
  const ai={status:async()=>({connected:true,sharing:true}),cachedModels:async()=>['offline'],models:async()=>['offline'],close(){},
    async analyze({input}) {
      const frame=JSON.parse(input),a=frame.fusion?.accountId;assertAccount([a]);
      ctl.prompts.push({a,frame,at:ctl.now});
      await ctl.onModel?.(a);
      if(ctl.modelReply)return ctl.modelReply(a,frame);
      return {summary:'按本户最新读数复核',decisions:[{edition:'standard',projectId:project[a],action:'hold',reason:'保持本轮状态'}],
        ...(a===A && ctl.typed.length && {typedProposals:ctl.typed}),...(a===A && ctl.textProposal && {proposals:[ctl.textProposal]})};
    }};
  let http;
  const opts={directory:dir,worker:false,port:0,includeHistory:false,ai,platform,ledger,
    reportClients:{orgalpha:client,orgbravo:{listReportAccounts:async()=>owned([])}}};
  async function closeHttp(){if(http){await http.close();http=null;}}
  t.after(async()=>{try {await closeHttp();} finally {rmSync(dir,{recursive:true,force:true});}});
  async function call(route,data,owner=company,token) {
    http??=await serve(opts);const url=new URL('/company/'+owner+'/api/'+route,http.url);assert.equal(url.hostname,'127.0.0.1');
    const headers={Connection:'close'};if(data!==undefined) Object.assign(headers,{'Content-Type':'application/json',
      'X-CSRF-Token':token??(await call('state?tokenOnly=1',undefined,owner)).body.csrf});
    const r=await fetch(url,{method:data===undefined?'GET':'POST',headers,redirect:'error',
      ...(data!==undefined && {body:JSON.stringify(data)}),signal:AbortSignal.timeout(20_000)});
    return {status:r.status,body:await r.json()};
  }
  const route=(name,data,owner,token)=>call('live-plans/'+id+'/'+name,data,owner,token);
  const ok=async(...args)=>{const r=await route(...args);assert.equal(r.status,200,args[0]+' '+JSON.stringify(r.body));return r.body;};
  const checkAccounts=async ids=>{assertAccount(ids);
    if(!ids.every(directoryAllows))throw Object.assign(Error('模拟公司目录已撤回此户'),{status:403});
  };
  let lastInventoryAt=null;
  async function work(fn) {
    await closeHttp();const store=openDashboard(join(dir,'companies',company),{company}),prefs=openSharedSettings(dir);
    const schedule=planCapture(store.db,client,checkAccounts,Date.now,{readAdAvailability:platform.readAdAvailability,captureInventory:platform.captureInventory});
    const engine=new Dashboard({db:store.db,ai,platform,ledger,reportClient:client,readSettings:prefs.read,clock:Date.now,checkAccounts,
      latestApi:schedule.latestApi,accountCaptureAllowed:schedule.accountCaptureAllowed,accountReadAllowed:schedule.accountReadAllowed,
      planCandidateReader:schedule.managedCandidates});
    const signal=engine.shutdown.signal;
    try {return await fn({db:store.db,engine,schedule,signal,async round(){
      // Performance analysis runs by the minute. Inventory has its own ten-second
      // schedule, and a missed interval invalidates an earlier task observation.
      const at=ctl.now;
      try {
        for(let next=lastInventoryAt==null?at:lastInventoryAt+10_000;next<at;next+=10_000){
          ctl.now=next;await schedule.tickBrowser();
        }
      } finally {ctl.now=at;}
      await schedule.tick();await schedule.tickBrowser();
      lastInventoryAt=at;
      for (const member of engine.sessions().filter(s=>s.status==='running')) {
        if(engine.row(member.id).applied!==member.revision) await engine.browserStep(signal,engine.row(member.id));
        await engine.browserStep(signal,engine.row(member.id));
      }
      ctl.beforeAnalysis?.(store.db);
      for (const _ of accountIds) {await engine.fusionApiStep(signal);await engine.analyzeStep(signal);}
    }});} finally {await engine.stopWorker();await schedule.close();prefs.close();store.close();}
  }
  function receipts(){
    if(!existsSync(ledgerDatabase))return [];
    const db=new DatabaseSync(ledgerDatabase,{readOnly:true});
    try{return db.prepare('SELECT sessionId,actionKey,accountId,projectId,field,status,dispatchedAt FROM actions').all();}finally{db.close();}
  }
  function binding(key){
    const db=new DatabaseSync(ledgerDatabase,{readOnly:true});
    try {const row=db.prepare('SELECT descriptor FROM dashboard_action_intents WHERE action_key=?').get(key);
      assert.ok(row,'Python 未保存本次动作绑定');return JSON.parse(row.descriptor);
    } finally{db.close();}
  }
  const setTime=n=>{ctl.now=n===3?real():base+n*minute;};
  const grants=accountIds.map(a=>({accountId:a,projectIds:[project[a]],allowPause:true,allowEnable:false}));
  async function authorize(policy={},overrides={}) {
    const m=await ok('mode');
    return ok('mode',{expectedRevision:m.revision,mode:'auto',backgroundConsent:true,goal:'观察可比窗口归因付费',grants,
      policyV1:{allowFrom:'confirmation',...policy},...overrides});
  }
  assert.equal((await call('settings',{model:'offline'})).status,200);
  const p=await call('plans',{id,anchor:'整场离线验收',douyinId:'fixture',accountIds,capturePolicy,
    startsAt:iso(base-minute),endsAt:iso(base+60*minute)});assert.equal(p.status,200,JSON.stringify(p.body));
  await work(({schedule})=>schedule.tick());
  return {dir,database,ledgerDatabase,id,ctl,ok,route,call,work,authorize,setTime,real,base,receipts,binding,platform,closeHttp};
}

const frozenClose=(view,expiry,closed=accounts)=>({requestKey:randomUUID(),expectedRevision:view.revision,digest:view.digest,
  expiresAt:expiry,keepReview:false,members:view.members.map(m=>({accountId:m.accountId,
    intent:closed.includes(m.accountId)?'close':'handoff',projectIds:closed.includes(m.accountId)?m.projectIds:[]}))});

test('默认不会把原启停权限继承为整场关停或新动作权限，即使运营给出有效范围也不能提交',async t=>{
  const f=await fixture(t);await f.authorize();await f.work(async({engine,signal})=>{
    for(const s of engine.sessions())await engine.browserStep(signal,engine.row(s.id));
  });
  const preview=await f.ok('close-preview');
  assert.equal(preview.enabled,false);assert.equal(preview.members.length,2);
  const request=frozenClose(preview,f.real()+10*minute);
  const disabled=await f.route('close',request);
  assert.ok([403,409].includes(disabled.status),JSON.stringify(disabled));
  const actions=await f.ok('actions');assert.deepEqual(actions.actions,[]);assert.deepEqual(actions.proposals,[]);
  assert.deepEqual(new Set(actions.capabilities.map(c=>c.kind)),new Set(['budget','bid','materialSwitch','premiumSwitch','premiumRate','createPremium']));
  assert.ok(actions.capabilities.every(c=>!c.confirmed && !c.automatic));
  assert.deepEqual((await f.ok('create-intents')).intents,[]);
  assert.equal((await f.route('close',request,company,'wrong')).status,403);
  assert.equal((await f.route('close-preview',undefined,'orgbravo')).status,404);
  assert.deepEqual(f.receipts(),[]);assert.deepEqual(f.ctl.writes,[]);
});

test('两户整场关停在点击后回读中断，原键重启只回读，逐户实际证明齐全才完成',async t=>{
  const f=await fixture(t,{env:{AI_OCEAN_PLAN_SHUTDOWN:'1'}});await f.authorize();
  await f.work(async({engine,signal})=>{for(const s of engine.sessions())await engine.browserStep(signal,engine.row(s.id));});
  // The closure proof is observed asynchronously. Its receipt must be later than
  // the actual click and no later than the worker's clock when it settles.
  f.ctl.now=f.real();f.ctl.followWall=true;
  const preview=await f.ok('close-preview');assert.equal(preview.enabled,true);
  assert.ok(preview.members.every(m=>m.canClose),JSON.stringify(preview.members));
  const data=frozenClose(preview,f.real()+10*minute);const submitted=await f.ok('close',data);
  assert.equal(submitted.requestKey,data.requestKey);assert.equal(submitted.verifiedStopped,false);
  const same=await f.ok('close',data);assert.equal(same.id,submitted.id);
  assert.equal((await f.route('close',{...data,keepReview:true})).status,409);
  const members=submitted.members;f.ctl.dropReadback=B;
  async function steps(target,n) {await f.work(async({engine})=>{
    const m=members.find(m=>m.accountId===target);
    for(let i=0;i<n;i++) {
      f.ctl.now=f.real();engine.tick();await Promise.all([...engine.tasks.values()]);
      const s=engine.need(m.sid);if(s.status==='closed' || s.blocked)break;
    }
  });}
  await steps(A,16);await steps(B,16);
  const detail='closes/'+data.requestKey,partial=await f.ok(detail);
  assert.equal(partial.verifiedStopped,false);
  if(!partial.members.find(m=>m.accountId===A).verifiedAt) {
    const db=new DatabaseSync(f.database,{readOnly:true});
    try {assert.fail(JSON.stringify({members:partial.members.map(m=>[m.accountId,m.status,m.reason,m.pending]),writes:f.ctl.writes,
      receipts:f.receipts(),operations:db.prepare('SELECT id,status,note,observed FROM operations').all()}));} finally {db.close();}
  }
  const b=partial.members.find(m=>m.accountId===B);assert.equal(b.verifiedAt,null);
  const writes=f.ctl.writes.map(x=>[x.a,x.observed]).sort();assert.deepEqual(writes,[[A,false],[B,false]],JSON.stringify(partial.members));
  assert.equal(f.receipts().filter(r=>r.dispatchedAt!=null).length,2);
  await f.closeHttp();const restarted=await f.ok(detail);
  assert.equal(restarted.id,submitted.id);assert.equal(restarted.verifiedStopped,false);
  const key=f.ctl.writes.find(w=>w.a===B).key;assert.ok(b.pending.some(p=>p.operationKey===key));
  f.ctl.dropReadback=null;await f.ok(detail+'/recheck',{accountId:B,operationKey:key});
  await steps(B,6);
  let done=await f.ok(detail);
  if (!done.verifiedStopped) {await f.ok(detail+'/recheck',{accountId:B});await steps(B,6);done=await f.ok(detail);}
  assert.equal(done.verifiedStopped,true,JSON.stringify(done.members));assert.equal(done.currentAllOff,null);
  assert.ok(done.members.every(m=>m.verifiedAt && m.uncoveredEditions.includes('marketing')));
  assert.equal(f.ctl.writes.length,2);assert.deepEqual(f.receipts().map(r=>r.actionKey).sort(),f.ctl.writes.map(w=>w.key).sort());
});

const variants=[
  {kind:'budget',direction:'decrease',proposal:{expectedFen:80000,targetFen:70000,effective:'now'},
    bounds:{minFen:50000,maxFen:100000,maxDeltaFen:20000,maxTotalDeltaFen:30000},observed:70000},
  {kind:'bid',direction:'decrease',proposal:{expectedFen:400,targetFen:360,effective:'now'},
    bounds:{minFen:200,maxFen:600,maxDeltaFen:100,maxTotalDeltaFen:200},observed:360},
  {kind:'materialSwitch',direction:'pause',proposal:{materialId:'00771',expectedEnabled:true,targetEnabled:false},bounds:{materialId:'00771'},observed:false},
  {kind:'premiumSwitch',direction:'pause',proposal:{taskId:'00017',expectedEnabled:true,targetEnabled:false},bounds:{taskId:'00017'},observed:false},
  {kind:'premiumRate',direction:'decrease',proposal:{taskId:'00017',expectedRate:'5',targetRate:'4.25'},bounds:{taskId:'00017',minRate:'2',maxRate:'8'},observed:'4.25'},
  {kind:'createPremium',direction:'create',observed:'74099'},
];
function premiumCapture() {
  const params={name:'验收任务',regions:['华东'],genders:[],ages:[],bidMode:'percent',rate:'5',budgetMode:'limited',budgetFen:15000,parentBidFen:400,parentBudgetFen:80000};
  return {source:{version:'zhiqing',level:'premium',accountId:A,projectId:project[A],formMode:'edit'},
    fields:Object.entries(params).map(([key,value])=>({key,field:key,value})),
    coverage:{fields:'complete',titles:'not_applicable',videos:'not_applicable'}};
}
for(const v of variants) test('逐笔 '+v.kind+' 从公司确认到真实 Python 派发与独立回读，同键重试无第二次外部变化',async t=>{
  const f=await fixture(t,{accountIds:[A],env:{AI_OCEAN_MANAGED_CONFIRM:v.kind+'.'+v.direction}});
  let template;
  if (v.kind==='createPremium') {
    const learning={accountId:A,name:'固定父项目任务模板',captures:[premiumCapture()]};
    template=await f.ok('templates/learn',learning);
    assert.deepEqual(await f.ok('templates/learn',learning),template);assert.equal(template.version,1);
    const diff=await f.ok('templates/diff',{templateDigest:template.templateDigest,captures:learning.captures,contentOnly:true});assert.equal(diff.status,'matched');
  }
  const g={accountId:A,projectId:project[A],edition:'standard',kind:v.kind,direction:v.direction,automatic:false,
    expiresAt:f.real()+10*minute,maxCount:2,cooldownSec:0,...v.bounds,...(template && {templateDigest:template.templateDigest})};
  const grants=[{accountId:A,projectIds:[],allowEnable:false,allowPause:false}];
  const policy={extraGrants:[g],review:{windowSec:60,lagSec:30},
    ...(v.kind==='createPremium' && {objective:'controlAttributedCost',targetCostFen:100}),
    ...(v.kind==='budget' && {budgetAllocation:{totalFen:100000,accounts:[{accountId:A,limitFen:100000}]}})};
  const authorized=await f.authorize(policy,{grants});
  assert.deepEqual(authorized.accounts[0].automaticProjectIds,[],'仅具额外动作权限，不应授予项目开关');
  const capabilities=(await f.ok('actions')).capabilities;
  assert.deepEqual(capabilities.filter(c=>c.confirmed).map(c=>[c.kind,c.direction]),[[v.kind,v.direction]]);
  assert.ok(!capabilities.some(c=>c.automatic));
  await f.work(async({round,db})=>{
    for(let i=0;i<=3;i++) {
      f.setTime(i);
      if (i===3 && v.proposal) f.ctl.typed=[{kind:v.kind,projectId:project[A],reason:'基于本户两轮数据',reviewWhen:'复查下一窗口',...v.proposal}];
      await round();
    }
    assert.ok(f.ctl.prompts.length>0,'未进入模型。'+JSON.stringify(db.prepare('SELECT analysis,note,summary FROM samples ORDER BY at DESC LIMIT 1').get()).slice(0,1000));
  });
  const before=await f.ok('actions');assert.deepEqual(before.actions,[],'仅模型提案不可派发');
  const key=randomUUID();
  let post,data;
  if (template) {
    const query={intentKey:'business-once',accountId:A,projectId:project[A],templateDigest:template.templateDigest};
    const [i,j]=await Promise.all([f.ok('create-intents/preview',query),f.ok('create-intents/preview',query)]);
    assert.equal(i.intentId,j.intentId);assert.deepEqual(i.before.ids,['00017']);assert.equal(i.authorityInherited,false);
    assert.equal((await f.route('create-intents/preview',{...query,overrides:{premium:{rate:'8'}}})).status,409);
    post='create-intents/'+i.intentId+'/confirm';data={digest:i.digest,expectedRevision:i.expectedRevision,requestKey:key};
  } else {
    const proposal=before.proposals.find(p=>p.kind===v.kind);assert.ok(proposal,v.kind+' 未沿实际模型链形成提案。'+JSON.stringify(before));
    const endpoint='actions/'+proposal.proposalId;
    const p=await f.ok(endpoint+'/preview');assert.equal(p.accountId,A);assert.equal(p.projectId,project[A]);
    assert.equal(p.permission.allowed,true,JSON.stringify(p));
    if(v.kind==='bid'){
      assert.ok(new Set(f.ctl.bidSupplementReads).size>=2,'必须经过两次各自独立的本户页面补采');
      assert.deepEqual(p.evidence.bidTerms,originalTerms,'计价口径必须出现在确认前冻结的证据中');
    }
    const bind={digest:p.digest,expectedRevision:p.expectedRevision};
    if (['budget','bid'].includes(v.kind)) {
      const draft=await f.ok(endpoint+'/draft',bind);assert.equal(draft.submitted,false);
      assert.equal(draft.status,'draft');assert.deepEqual(f.receipts(),[],'试填不得取得实盘收据');
    }
    post=endpoint+'/confirm';data={...bind,requestKey:key};
  }
  await f.ok(post,data);await f.ok(post,data);
  const conflicting=await f.route(post,{...data,digest:'0'.repeat(64)});assert.equal(conflicting.status,409);
  assert.deepEqual(f.ctl.writes,[]);
  f.ctl.followWall=true;
  await f.work(async({engine,signal})=>{
    for(let i=0;i<4;i++)await engine.browserStep(signal);
  });
  const list=await f.ok('actions'),action=list.actions.find(x=>x.requestKey===key);
  assert.equal(action?.status,'verified',JSON.stringify(action));assert.equal(action.clicked,true);
  assert.equal(action.observed,v.observed);
  const review=action.review;assert.ok(review,'已核实的本次点击缺少父项目追评。'+JSON.stringify(action));
  assert.deepEqual([review.scope,review.projectId,review.kind,review.status,review.windowSec,review.lagSec],
    ['parentProject',project[A],v.kind,'waiting',60,30]);
  assert.deepEqual(await f.work(({engine})=>engine.managedActions.detail(f.id,key).review),review);
  // The API requestKey resolves to one company action. Its immutable ID is the Python/bridge actionKey.
  assert.ok(action.id);assert.deepEqual(f.ctl.writes,[{kind:v.kind,a:A,pid:project[A],key:action.id}]);
  const receipt=f.receipts().filter(r=>r.actionKey===action.id);
  assert.equal(receipt.length,1);assert.equal(receipt[0].status,'verified');assert.ok(receipt[0].dispatchedAt);
  assert.deepEqual([receipt[0].accountId,receipt[0].projectId],[A,project[A]]);
  const bound=f.binding(action.id);assert.equal(bound.kind,v.kind);assert.equal(bound.source,'confirm');
  const frozen=list.proposals.find(p=>p.proposalId===action.proposalId);assert.equal(bound.proposalDigest,frozen.digest);
  if (v.kind==='createPremium') {
    assert.equal(bound.target,frozen.proposal.paramsDigest);assert.equal(bound.templateDigest,template.templateDigest);
    assert.deepEqual(bound.before.ids,['00017']);assert.equal(bound.before.complete,true);assert.equal(action.createdId,'74099');
  } else {
    assert.equal(bound.target,v.observed);assert.equal(bound.expected,v.proposal.expectedEnabled??v.proposal.expectedRate??v.proposal.expectedFen);
    if(v.kind==='materialSwitch')assert.equal(bound.materialId,'00771');
    if(v.kind==='bid')assert.deepEqual(bound.bidTerms,originalTerms,'账本发放许可前须绑定原口径');
    if(v.kind.startsWith('premium')){
      assert.equal(bound.taskId,'00017');assert.equal(bound.assetEvidence.accountId,A);assert.equal(bound.assetEvidence.projectId,project[A]);
      assert.equal(bound.assetEvidence.refs.length,2);assert.ok(bound.assetEvidence.readAts[0]<bound.assetEvidence.readAts[1]);
      if(v.kind==='premiumRate'){assert.equal(bound.assetEvidence.parentBidFen,400);assert.equal(bound.assetEvidence.pricingMode,'percent');}
    }
  }
  await f.closeHttp();await f.ok(post,data);
  assert.equal((await f.ok('actions')).actions.filter(x=>x.requestKey===key).length,1);
  assert.equal(f.receipts().filter(r=>r.actionKey===action.id).length,1);assert.equal(f.ctl.writes.length,1);
});

test('同意跨户时在已有单户请求附冻结摘要，撤回后下一轮恢复本户输入',async t=>{
  const f=await fixture(t);
  await f.authorize({sharePlanSummary:true});
  await f.work(async({round})=>{for(let i=0;i<=2;i++){f.setTime(i);await round();}});
  const shared=f.ctl.prompts.filter(r=>r.frame.fusion.planSummary);assert.ok(shared.some(p=>p.a===A) && shared.some(p=>p.a===B));
  for (const {a,frame} of shared) {
    const other=a===A?B:A,payload=JSON.stringify(frame);
    assert.ok(!payload.includes(other) && !payload.includes('"'+project[other]+'"'),'跨户摘要不能传其他户标识和项目 ID');
  }
  const groups=new Set(f.ctl.prompts.map(p=>p.a+'/'+Math.floor(p.at/minute)));
  assert.equal(groups.size,f.ctl.prompts.length,'同户同分钟只能发一笔后台分析');
  const result=await f.ok('insights'),info=result.insights??result;
  assert.deepEqual(new Set(info.accounts.map(a=>a.accountId)),new Set(accounts));
  const n=f.ctl.prompts.length;const prior=(await f.ok('mode')).revision;
  const after=await f.authorize({sharePlanSummary:false});assert.notEqual(prior,after.revision);
  await f.work(async({round})=>{f.setTime(3);await round();});
  assert.ok(f.ctl.prompts.length>n);assert.ok(f.ctl.prompts.slice(n).every(p=>!p.frame.fusion.planSummary));
  assert.deepEqual(f.ctl.writes,[]);
});

test('自动分析遇到旧账务时仍可判断本户归因，模型如用退款作暂停依据则不得排队或派发',async t=>{
  const f=await fixture(t,{accountIds:[A]}),marker=94172853;
  await f.authorize();
  // Reproduce both known M1 raw fields and sample notes copied from historical attachments.
  // Keep canonical capture IDs, platform times, edition rows and cumulative observations unchanged.
  f.ctl.beforeAnalysis=db=>{
    const row=db.prepare('SELECT id,data,summary FROM samples ORDER BY at DESC,rowid DESC LIMIT 1').get();assert.ok(row);
    const annotate=json=>{const x=JSON.parse(json);
      x.refundFen=marker;x.netPaymentFen=marker+1;x.collectionNotes=['旧商户退款金额 '+marker+' 分'];
      if(x.browserEditions?.standard)x.browserEditions.standard.collectionNotes=x.collectionNotes;
      return JSON.stringify(x);
    };
    db.prepare('UPDATE samples SET data=?,summary=? WHERE id=?').run(annotate(row.data),annotate(row.summary),row.id);
  };
  await f.work(async({round,db})=>{
    for(let i=0;i<4;i++) {
      f.setTime(i);
      if(i===3)f.ctl.modelReply=a=>({summary:'建议暂停',decisions:[{edition:'standard',projectId:project[a],action:'pause',reason:'按旧退款 '+marker+' 分暂停'}]});
      await round();
    }
    const rows=db.prepare('SELECT data,analysis,note,result FROM samples ORDER BY at').all();
    assert.ok(rows.some(r=>r.analysis==='done' && JSON.parse(r.result)?.decisions.some(d=>d.action==='hold')));
    assert.equal(rows.at(-1).analysis,'skipped',JSON.stringify(rows.map(({analysis,note})=>({analysis,note}))));
    assert.equal(rows.at(-1).result,null);assert.match(rows.at(-1).note,/经营口径|未授权/u);
    assert.equal(JSON.parse(rows.at(-1).data).refundFen,marker);
    assert.equal(db.prepare('SELECT count(*) n FROM operations').get().n,0);
  });
  assert.ok(f.ctl.prompts.length>=2);assert.ok(f.ctl.prompts.some(r=>r.frame.fusion.browser.browserEditions.standard.paid>0));
  for(const {frame} of f.ctl.prompts)for(const value of ['refundFen','netPaymentFen',String(marker),String(marker+1),'旧商户退款金额'])
    assert.ok(!JSON.stringify(frame).includes(value),value+' 进入了自动判断的模型输入');
  assert.deepEqual(f.ctl.writes,[]);assert.deepEqual(f.receipts(),[]);
});

for(const removeAuto of [false,true])test(removeAuto
  ?'自动预算已排队后撤掉该方向的自动开关，正常 worker 不写页面、不发账本许可'
  :'自动预算只有两个动作开关与本场自动授权齐备，实际模型结果才经正常 worker 写入并取得原键核实',async t=>{
  const cap='budget.decrease',v=variants.find(x=>x.kind==='budget');
  const f=await fixture(t,{accountIds:[A],env:{AI_OCEAN_MANAGED_CONFIRM:cap,AI_OCEAN_MANAGED_AUTO:cap}});
  const grant={accountId:A,projectId:project[A],edition:'standard',kind:v.kind,direction:v.direction,
    automatic:true,expiresAt:f.real()+10*minute,maxCount:1,cooldownSec:0,...v.bounds};
  const grants=[{accountId:A,projectIds:[],allowEnable:false,allowPause:false}];
  await f.authorize({extraGrants:[grant],budgetAllocation:{totalFen:100000,accounts:[{accountId:A,limitFen:100000}]}},{grants});
  await f.work(async({round})=>{
    for(let i=0;i<=3;i++){f.setTime(i);
      if(i===3)f.ctl.typed=[{kind:v.kind,projectId:project[A],reason:'降低本户预算',reviewWhen:'下一窗口复核',...v.proposal}];
      await round();
    }
  });
  const q=await f.ok('actions'),p=q.proposals.find(p=>p.kind===v.kind);
  assert.ok(p,JSON.stringify(q));assert.equal(q.actions.length,1,JSON.stringify(q));
  const [queued]=q.actions;assert.equal(queued.proposalId,p.proposalId);assert.equal(queued.source,'auto');
  assert.equal(queued.status,'queued');assert.deepEqual(f.ctl.writes,[]);assert.deepEqual(f.receipts(),[]);
  assert.ok(q.capabilities.find(x=>x.kind===v.kind && x.direction===v.direction)?.automatic);
  if(removeAuto)delete process.env.AI_OCEAN_MANAGED_AUTO;
  f.ctl.followWall=true;
  await f.work(async({engine})=>{for(let i=0;i<3;i++){engine.tick();await Promise.all([...engine.tasks.values()]);}});
  const [out]=(await f.ok('actions')).actions;
  assert.equal(out.id,queued.id);assert.equal(out.requestKey,queued.requestKey);
  if(removeAuto) {
    assert.equal(out.status,'cancelled',JSON.stringify(out));assert.equal(out.revoked,true);assert.equal(out.dispatchedAt,null);
    assert.deepEqual(f.receipts(),[]);assert.deepEqual(f.ctl.writes,[]);
  } else {
    assert.equal(out.status,'verified',JSON.stringify(out));assert.equal(out.observed,70000);assert.equal(out.clicked,true);
    assert.deepEqual(f.ctl.writes,[{kind:'budget',a:A,pid:project[A],key:out.id}]);
    assert.equal(f.binding(out.id).source,'auto');assert.equal(f.binding(out.id).proposalDigest,p.digest);
    const [r]=f.receipts();assert.equal(r.actionKey,out.id);assert.equal(r.status,'verified');assert.ok(r.dispatchedAt);
  }
  await f.closeHttp();const again=await f.ok('actions');assert.equal(again.actions.length,1);assert.deepEqual(again.actions[0],out);
});

test('跨户摘要产生的预算已排队，提交页面就绪时另一来源户的目录权限撤回，本户也不能点击',async t=>{
  const cap='budget.decrease',v=variants.find(x=>x.kind==='budget');
  const f=await fixture(t,{env:{AI_OCEAN_MANAGED_CONFIRM:cap,AI_OCEAN_MANAGED_AUTO:cap}});
  await f.authorize({sharePlanSummary:true,extraGrants:[{accountId:A,projectId:project[A],edition:'standard',kind:v.kind,direction:v.direction,
    automatic:true,expiresAt:f.real()+10*minute,maxCount:1,cooldownSec:0,...v.bounds}],
    budgetAllocation:{totalFen:100000,accounts:[{accountId:A,limitFen:100000}]}});
  await f.work(async({round})=>{
    for(let i=0;i<=3;i++){f.setTime(i);
      if(i===3)f.ctl.typed=[{kind:v.kind,projectId:project[A],reason:'本户预算与整场同窗比较',reviewWhen:'下一窗口复核',...v.proposal}];
      await round();
    }
  });
  const q=await f.ok('actions'),p=q.proposals.find(x=>x.kind===v.kind),[queued]=q.actions;
  assert.ok(queued && p,'须先有可执行的自动预算和冻结提案。'+JSON.stringify(q));
  assert.ok(f.ctl.prompts.some(x=>x.a===A && x.frame.fusion.planSummary && x.frame.fusion.browserRoundId===p.roundId),
    '动作须来自确实发过跨户摘要的模型请求');
  assert.equal(queued.source,'auto');assert.equal(queued.status,'queued');assert.deepEqual(f.ctl.writes,[]);
  f.ctl.whenPageReady=()=>{f.ctl.revokedAccount=B;};
  f.ctl.followWall=true;
  await f.work(async({engine,signal})=>{await engine.browserStep(signal);});
  assert.equal(f.ctl.revokedAccount,B,'必须到达准备就绪与最终提交之间的边界');
  assert.ok(f.ctl.sharedChecks.some(r=>r.revoked===B && r.ids.includes(A) && r.ids.includes(B)),
    '提交前须调用公司目录的整组核验，不能只查仍有权限的执行户');
  const [out]=(await f.ok('actions')).actions;assert.equal(out.id,queued.id);
  assert.equal(out.dispatchedAt,null,JSON.stringify(out));assert.equal(out.clicked,false,JSON.stringify(out));
  assert.deepEqual(f.ctl.writes,[]);assert.ok(f.receipts().every(r=>r.dispatchedAt==null));
  await f.closeHttp();const old=(await f.ok('actions')).actions.find(x=>x.id===queued.id);
  assert.equal(old.status,'skipped');assert.equal(old.dispatchedAt,null);
});

for(const scenario of ['confirmed-changed','auto-changed','unknown','rounds-disagree','auto-unchanged'])test(
  scenario==='auto-unchanged'?'自动出价匹配两轮冻结口径与最终页面，经正常 worker 和 Python 核实一次':
    '出价计价口径 '+scenario+' 在数值原价仍相同时不能派发',async t=>{
  const v=variants.find(k=>k.kind==='bid'),automatic=scenario!=='confirmed-changed',cap='bid.decrease';
  const f=await fixture(t,{accountIds:[A],env:{AI_OCEAN_MANAGED_CONFIRM:cap,...(automatic && {AI_OCEAN_MANAGED_AUTO:cap})}});
  if(scenario==='unknown')f.ctl.sampleTerms=null;
  await f.authorize({extraGrants:[{accountId:A,projectId:project[A],edition:'standard',kind:v.kind,direction:v.direction,automatic,
    expiresAt:f.real()+10*minute,maxCount:1,cooldownSec:0,...v.bounds}]},
    {grants:[{accountId:A,projectIds:[],allowEnable:false,allowPause:false}]});
  await f.work(async({round})=>{
    for(let i=0;i<=3;i++){f.setTime(i);
      if(i===3 && scenario==='rounds-disagree')f.ctl.sampleTerms=changedTerms;
      if(i===3)f.ctl.typed=[{kind:v.kind,projectId:project[A],reason:'依两轮出价调低',reviewWhen:'下一窗口复核',...v.proposal}];
      await round();
    }
  });
  assert.ok(f.ctl.prompts.some(x=>x.at===f.ctl.now && x.a===A),'须确实送出并收到本户最后一轮模型结果');
  const q=await f.ok('actions'),p=q.proposals.find(p=>p.kind===v.kind);
  if(scenario==='unknown' || scenario==='rounds-disagree'){
    if(p) {
      const preview=await f.ok('actions/'+p.proposalId+'/preview');
      assert.equal(preview.permission.allowed,false,'没有两轮可信口径不能逐笔确认');
      assert.equal((await f.route('actions/'+p.proposalId+'/confirm',{expectedRevision:preview.expectedRevision,digest:preview.digest,requestKey:randomUUID()})).status,409);
    }
    assert.deepEqual(q.actions,[],'实际模型的建议不能给缺少计价口径的出价产生自动许可');
  } else {
    assert.ok(p,'应先冻结原口径的真实模型提案');
    const endpoint='actions/'+p.proposalId,preview=await f.ok(endpoint+'/preview');
    assert.deepEqual(preview.evidence.bidTerms,originalTerms,'确认前须能回查同一可信的优化目标、计价依据和步长');
    if(!automatic) {
      await f.ok(endpoint+'/confirm',{digest:preview.digest,expectedRevision:preview.expectedRevision,requestKey:randomUUID()});
    }
    const [queued]=(await f.ok('actions')).actions;assert.equal(queued.status,'queued');assert.equal(queued.source,automatic?'auto':'confirmed');
    let readyCount=0;
    f.ctl.whenPageReady=()=>{readyCount++;if(scenario!=='auto-unchanged')f.ctl.pageTerms=changedTerms;};
    f.ctl.followWall=true;
    await f.work(async({engine})=>{engine.tick();await Promise.all([...engine.tasks.values()]);});
    assert.equal(readyCount,1,'须实际到达该会话的最终提交前页面');
    const [out]=(await f.ok('actions')).actions;assert.equal(out.id,queued.id);
    if(scenario==='auto-unchanged'){
      assert.equal(out.status,'verified',JSON.stringify(out));assert.equal(out.clicked,true);assert.equal(out.observed,v.observed);
      assert.equal(f.binding(out.id).source,'auto');assert.deepEqual(f.binding(out.id).bidTerms,originalTerms);
      assert.equal(f.ctl.bidFen,v.observed);assert.deepEqual(f.ctl.writes,[{kind:'bid',a:A,pid:project[A],key:out.id}]);
      assert.equal(f.receipts().filter(r=>r.actionKey===out.id && r.dispatchedAt && r.status==='verified').length,1);
      return;
    }
    assert.equal(out.status,'skipped',JSON.stringify(out));assert.equal(out.clicked,false);assert.equal(out.dispatchedAt,null);
  }
  assert.equal(f.ctl.bidFen,400);assert.deepEqual(f.ctl.writes,[]);assert.ok(f.receipts().every(r=>r.dispatchedAt==null));
});

test('同一 scheduled 排期从只采集、分析到按户托管暂停，关闭 AI 使原键预约到点失效',async t=>{
  const f=await fixture(t,{capturePolicy:'scheduled',env:{AI_OCEAN_PLAN_SHUTDOWN:'1'}});
  const initial=await f.ok('mode');
  assert.equal(initial.mode,'observe');
  assert.equal((await f.call('plans/'+f.id)).body.plan.capturePolicy,'scheduled');
  await f.work(async({db,round})=>{
    await round();
    const api=db.prepare(`SELECT s.account_id,r.status,r.evidence FROM plan_account_slots s JOIN plan_api_rounds r USING(slot_id)
      WHERE s.plan_id=? ORDER BY s.account_id`).all(f.id);
    assert.deepEqual(api.map(r=>[r.account_id,r.status,...Object.keys(JSON.parse(r.evidence)).sort()]),
      accounts.map(a=>[a,'ok','marketing','standard']));
    assert.deepEqual(db.prepare("SELECT account_id FROM plan_browser_receipts WHERE plan_id=? AND status='ok' ORDER BY account_id")
      .all(f.id).map(r=>r.account_id),accounts);
  });
  const opening=await f.ok('opening?accountId='+A+'&projectId='+project[A]+'&trigger=scheduled');
  assert.deepEqual([opening.mode,opening.trigger.status,opening.inventoryStatus,opening.canSubmit],
    ['observe','scheduleReached','hasEnabled',false]);
  assert.deepEqual([f.ctl.prompts,f.ctl.writes,f.receipts()],[[],[],[]]);

  const goal='观察可比窗口归因付费';
  const reply=(a,action)=>({summary:'核对本户平台归因付费',decisions:[{edition:'standard',projectId:project[a],action,
    reason:action==='pause'?'本户归因付费成本需核对，建议暂停':'等待本户可比窗口'}]});
  const suggest=await f.ok('mode',{expectedRevision:initial.revision,mode:'suggest',backgroundConsent:true,goal,
    operatorGuidance:[{accountId:A,card:{condition:'同窗归因成本超目标',advice:'核对本户暂停建议',exception:'缺读数时继续观察',review:'下一分钟复查'}}]});
  assert.equal(suggest.mode,'suggest');
  f.ctl.modelReply=(a,frame)=>reply(a,frame.fusion.actionEvidence?.shadowSwitchAdvice?.projects.some(x=>x.projectId===project[a] && x.action==='pause')
    ?'pause':'hold');
  await f.work(async({db,round})=>{
    await round();
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,0);
  });
  const shadow=(await f.ok('activity')).items.find(x=>x.accountId===A && x.action==='pause');
  assert.ok(shadow,'分析模式应保留智擎项目暂停建议');
  assert.deepEqual([shadow.projectId,shadow.permission.code,shadow.permission.allowed,shadow.operation],
    [project[A],'shadowAdvice',false,null]);
  assert.deepEqual([f.ctl.writes,f.receipts()],[[],[]]);

  const targetCostFen=80;
  const auto=await f.authorize({objective:'controlAttributedCost',targetCostFen,review:{windowSec:60,lagSec:0}},
    {grants:accounts.map(accountId=>({accountId,projectIds:[project[accountId]],allowPause:accountId===A,allowEnable:accountId===B}))});
  assert.equal(auto.mode,'auto');
  assert.notEqual(auto.revision,suggest.revision);
  f.ctl.modelReply=(a,frame)=>{
    const current=frame.current?.projects?.find(p=>p.id===project[a]);
    const previous=frame.previous?.projects?.find(p=>p.id===project[a]);
    const target=frame.attributedCostPolicy.targetCostFen;
    if(f.ctl.now<f.base+3*minute || !frame.fusion.comparisonWindow || !target || !current || !previous) return reply(a,'hold');
    const paid=current.paid-previous.paid,spend=current.spendFen-previous.spendFen;
    return reply(a,paid>0 && spend>paid*target?'pause':'hold');
  };
  const queued=await f.work(async({db,round})=>{
    for(let i=1;i<=3;i++){f.setTime(i);await round();}
    return db.prepare('SELECT id,pid,source,status,expected,desired FROM operations').all();
  });
  const activity=(await f.ok('activity')).items;
  const b=activity.find(x=>x.accountId===B && x.action==='pause');
  assert.ok(b,JSON.stringify(activity.map(x=>[x.accountId,x.action,x.permission.code])));
  assert.equal(b.permission.allowed,false);
  assert.match(b.permission.reason,/未授权暂停/u);
  const a=activity.find(x=>x.accountId===A && x.action==='pause' && x.permission.allowed===true);
  assert.ok(a,JSON.stringify(activity.map(x=>[x.accountId,x.action,x.permission])));
  assert.match(a.permission.warnings.join(' '),/归因每单成本超过目标/u);
  const prompt=f.ctl.prompts.find(p=>p.frame.fusion.browserRoundId===a.roundId);
  assert.equal(prompt?.frame.attributedCostPolicy.targetCostFen,targetCostFen);
  assert.equal(queued.length,1,JSON.stringify(queued));
  const [op]=queued;
  assert.deepEqual([op.pid,op.source,op.status,op.expected,op.desired],[project[A],'auto','queued',1,0]);
  assert.deepEqual([f.ctl.writes,f.receipts()],[[],[]]);

  const tick=async({engine})=>{
    for(let i=0;i<4;i++){engine.tick();await Promise.all([...engine.tasks.values()]);}
  };
  f.ctl.followWall=true;
  await f.work(tick);
  f.ctl.now=f.real();f.ctl.followWall=false;
  const settled=(await f.ok('activity')).items.find(x=>x.operation?.id===op.id)?.operation;
  assert.ok(settled,JSON.stringify(f.receipts()));
  assert.deepEqual([settled.status,settled.clicked,settled.observed],['verified',true,false],JSON.stringify(settled));
  const writes=[{kind:'projectSwitch',a:A,pid:project[A],key:op.id,observed:false}];
  const receipts=f.receipts();
  assert.equal(receipts.length,1);
  assert.deepEqual([receipts[0].actionKey,receipts[0].accountId,receipts[0].projectId,receipts[0].status],[op.id,A,project[A],'verified']);
  assert.ok(receipts[0].dispatchedAt);
  assert.deepEqual(f.ctl.writes,writes);

  const preview=await f.ok('close-preview');
  assert.equal(preview.scheduling.available,true,JSON.stringify(preview.scheduling));
  const cmd={...frozenClose(preview,f.ctl.now+2*minute,[B]),runAt:f.ctl.now+minute};
  const receiptPath='close-schedules/'+cmd.requestKey;
  const scheduled=await f.ok('close-schedule',cmd);
  assert.deepEqual([scheduled.requestKey,scheduled.status,scheduled.batch,scheduled.members],
    [cmd.requestKey,'scheduled',null,cmd.members]);
  assert.deepEqual(await f.ok('close-schedule',cmd),scheduled);
  assert.equal((await f.route('close-schedule',{...cmd,runAt:cmd.runAt+1})).status,409);
  assert.deepEqual(f.ctl.writes,writes);

  assert.equal((await f.ok('mode',{expectedRevision:preview.revision,mode:'observe'})).mode,'observe');
  const book=new DatabaseSync(f.ledgerDatabase,{readOnly:true});
  try {
    const revoked=book.prepare('SELECT revoked_through FROM dashboard_managed_scope WHERE sid=?');
    for(const {sid,sessionRevision} of preview.members) assert.ok(revoked.get(sid)?.revoked_through>=sessionRevision);
  } finally {book.close();}
  const modelCalls=f.ctl.prompts.length;
  f.ctl.now=cmd.runAt;
  await f.work(async work=>{
    await tick(work);
    await work.round();
    const {db}=work;
    assert.equal(db.prepare('SELECT count(*) AS n FROM plan_shutdowns WHERE plan_id=?').get(f.id).n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE source='close'").get().n,0);
    assert.deepEqual(db.prepare('SELECT r.sampled_at FROM plan_api_rounds r JOIN plan_account_slots s USING(slot_id) WHERE s.plan_id=?')
      .all(f.id).map(r=>r.sampled_at),accounts.map(()=>cmd.runAt));
  });
  const withdrawn=await f.ok(receiptPath);
  assert.deepEqual([withdrawn.requestKey,withdrawn.status,withdrawn.batch],[cmd.requestKey,'invalidated',null]);
  assert.deepEqual(await f.ok('close-schedule',cmd),withdrawn);
  assert.equal(f.ctl.enabled[B],true);
  assert.equal(f.ctl.prompts.length,modelCalls);
  assert.deepEqual(f.ctl.writes,writes);
  assert.deepEqual(f.receipts(),receipts);
});
