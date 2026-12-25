import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openSharedSettings} from '../src/dashboard/shared-settings.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {captureOpening} from '../src/knowledge/library.mjs';
import {createSession,openStore} from '../src/runtime/store.mjs';
import {writeOrderEvent} from '../src/timeline/timeline.mjs';

const company='orgalpha',account='0010509',project='00071',sid='desk-privacy-fixture';
const id='00000000-0000-4000-8000-000000007008',before='00000000-0000-4000-8000-000000007009';
const anchor='本地两场复盘',goal='观察归因付费',now=1796608800000,minute=60000;
const iso=n=>new Date(n).toISOString();
const directoryFor=accountIds=>({async listReportAccounts(){return {advertisers:accountIds.map(advertiserId=>({advertiserId}))};},
  async accountAccess(a){return accountIds.includes(a)?'authorized':'revoked';}});
function legacyKnowledge(directory,marker) {
  const path=join(directory,'fixture-knowledge.sqlite3'),db=openStore(path),past='live-desk-previous',current='live-'+sid;
  try {
    for(const [id,startedAtMs] of [[past,now-180*minute],[current,now-60*minute]]) {
      createSession(db,{id,startedAtMs,roomId:'fixture-room',anchor,goal,timeZone:'Asia/Shanghai',mode:'readonly',
        accounts:[{accountId:account,edition:'zhiqing'}]});
      db.prepare('INSERT INTO knowledge_live_sources(session_id,ledger_id,clock_source,room_source) VALUES(?,?,?,?)')
        .run(id,id.replace(/^live-/,''),'ledger','test-room');
    }
    assert.equal(writeOrderEvent(db,{sessionId:past,source:'fixture-private-shop',eventId:'fixture-private-event',
      orderId:'fixture-private-order',eventType:'refunded',occurredAtMs:now-170*minute,receivedAtMs:now-169*minute,amountFen:marker}),'inserted');
    const archived={anchor,goal,mode:'readonly',summary:{refundFen:marker,netPaymentFen:marker+1},
      lessons:[{topic:'ad_observation',title:'本户广告读数',finding:'本户广告有采样',nextCheck:'复核本场',evidence:[
        {kind:'ads',accountId:account,edition:'zhiqing',entityId:project,sampleKey:'safe-historical-ad'}]},
      {topic:'orders',title:'旧商户退款金额 '+marker,finding:'按历史净成交 '+(marker+1),evidence:[
        {kind:'orders',eventId:'fixture-private-event',orderId:'fixture-private-order'}]}]};
    db.prepare("UPDATE sessions SET status='closed' WHERE id=?").run(past);
    db.prepare('INSERT INTO session_reviews(session_id,revision,recorded_at_ms,has_evidence,document) VALUES(?,1,?,1,?)')
      .run(past,now-120*minute,JSON.stringify(archived));
    const refs=captureOpening(db,current,{liveAccountId:account});assert.ok(refs.some(x=>x.sessionId===past));
  } finally{db.close();}
  return path;
}
function seed(directory,marker,select=[id,before],pendingReview=false) {
  const store=openDashboard(join(directory,'companies',company),{company}),{db}=store;
  try {
    db.exec('UPDATE settings SET shared_connection=1');
    for (const [planId,session,created,end] of [[before,'desk-previous',now-180*minute,now-120*minute],[id,sid,now-60*minute,now+60*minute]]) {
      if (!select.includes(planId)) continue;
      savePlan(db,{id:planId,anchor,douyinId:'fixture',accountIds:[account],startsAt:iso(created),endsAt:iso(end),capturePolicy:'enabledAds'},created);
      const config={planId,planAiMember:true,anchor,goal,timeZone:'Asia/Shanghai',accountId:account,sampleSource:'browser',dualSource:true,
        intervalSec:10,projectIds:[],allowEnable:false,allowPause:false,shareHistory:true,backgroundConsent:true};
      db.prepare('INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,?,?,?)').run(session,JSON.stringify(config),created,planId===id?'running':'stopped','suggest',created);
      const note='旧商户退款金额 '+marker+' 分';
      const result={summary:note,completedAt:created+3*minute,decisions:[{edition:'standard',projectId:project,action:'hold',reason:note}]};
      const group=(n,paid)=>({statDate:iso(created).slice(0,10),platformAt:created+n*minute,platformTime:'12:00更新',
        status:'ok',spendFen:n*1000,paid,impressions:n*11,clicks:n,projectCount:1,
        projects:[{id:project,enabled:true,paid,spendFen:n*1000,materials:[]}],collectionNotes:[note]});
      for (const [n,paid] of [[1,2],[2,5]]) {
        const data={source:'oceanengine-browser',accountId:account,planId,company,sampledAt:created+n*minute,visibleAt:created+n*minute+800,
          browserEditions:{standard:group(n,paid),marketing:{...group(n,0),projectCount:0,projects:[]}},refundFen:marker,netPaymentFen:marker+1};
        const round=planId===id && n===2?'round-current':session+'-'+n;
        db.prepare('INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES(?,?,?,1,?,?,?,?)')
          .run(round,session,created+n*minute,JSON.stringify(data),JSON.stringify(data),'done',n===2?JSON.stringify(result):null);
      }
      const review={summary:note,findings:[{text:note,evidenceIds:['round:round-current']}],gaps:[],nextPlan:[{text:note,evidenceIds:['round:round-current']}]};
      if(pendingReview && planId===before) db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES(?,'offline','pending')").run(session);
      else db.prepare("INSERT INTO ai_reviews(sid,model,status,requested_at,completed_at,result) VALUES(?,'offline','done',?,?,?)")
        .run(session,created+3*minute,created+4*minute,JSON.stringify(review));
    }
    if (select.includes(id)) db.prepare("INSERT INTO conversation(sid,id,at,model,question,answer,status,round_id) VALUES(?,'old-chat',?,'offline',?,?,'done','round-current')")
      .run(sid,now-5*minute,'旧金额依据是什么？','按历史净成交 '+(marker+1)+' 分调整。');
  } finally {store.close();}
}

async function fixture(t,marker,initial,pendingReview=false) {
  const directory=mkdtempSync(join(tmpdir(),'full-privacy-'));
  seed(directory,marker,initial,pendingReview);
  const shared=openSharedSettings(directory);
  try {shared.save('offline');} finally {shared.close();}
  const inferences=[];
  const ai={status:async()=>({connected:true,sharing:true}),cachedModels:async()=>['offline'],models:async()=>['offline'],close(){},
    async analyze({input,instructions}) {
      inferences.push({input,instructions});const e=JSON.parse(input).evidence;
      return e ? {summary:'只复核了可见平台读数',findings:[{text:'本户有归因窗口',evidenceIds:[e[0].evidenceId]}],gaps:[],nextPlan:[]}
        : {answer:'本户可查归因付费。'};
    }};
  const open=()=>serve({directory,port:0,worker:false,includeHistory:false,ai,platform:{},
    reportClients:{orgalpha:directoryFor([account]),orgbravo:directoryFor([])}});
  let app=await open();
  t.after(async()=>{try {await app.close();} finally {rmSync(directory,{force:true,recursive:true});}});
  const call=async(route,body,owner=company,token)=>{
    const url=new URL('/company/'+owner+'/api/'+route,app.url);assert.equal(url.hostname,'127.0.0.1');
    const headers={Connection:'close'};if(body!==undefined) Object.assign(headers,{'Content-Type':'application/json',
      'X-CSRF-Token':token??(await call('state?tokenOnly=1',undefined,owner)).data.csrf});
    const r=await fetch(url,{method:body===undefined?'GET':'POST',redirect:'error',headers,
      ...(body!==undefined && {body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000)});
    return {status:r.status,data:await r.json()};
  };
  const ok=async(...args)=>{const r=await call(...args);assert.equal(r.status,200,JSON.stringify(r));return r.data;};
  return {directory,inferences,call,ok,async addCurrent(){await app.close();seed(directory,marker,[id]);app=await open();},
    async closeReview(){
      await app.close();
      const store=openDashboard(join(directory,'companies',company),{company});
      const engine=new Dashboard({db:store.db,ledger,platform:{},ai});
      try {
        await engine.reviews.step(engine.shutdown.signal);await engine.reviews.step(engine.shutdown.signal);
        return store.db.prepare("SELECT status,evidence,result FROM ai_reviews WHERE sid='desk-previous'").get();
      } finally {await engine.stopWorker();store.close();app=await open();}
    }};
}
function checked(value,marker) {
  const json=JSON.stringify(value);
  for (const text of [String(marker),String(marker+1),'旧商户退款金额','按历史净成交','refundFen','netPaymentFen']) {
    assert.ok(!json.includes(text),'历史账务泄露到模型或复盘：'+text);
  }
}
test('同一运营问题遇到两份不同退款历史时，实际发给模型的业务输入一致且仍含本户归因付费',async t=>{
  t.mock.method(Date,'now',()=>now);
  const payloads=[],prior=process.env.OCEANENGINE_KNOWLEDGE_DB;
  t.after(()=>{if(prior===undefined)delete process.env.OCEANENGINE_KNOWLEDGE_DB;else process.env.OCEANENGINE_KNOWLEDGE_DB=prior;});
  for (const marker of [87240931,69948527]) {
    const f=await fixture(t,marker);
    const path=legacyKnowledge(f.directory,marker);process.env.OCEANENGINE_KNOWLEDGE_DB=path;
    const question={sessionId:sid,key:'ask-normal',consent:true,includeHistory:true,question:'本户归因付费数据如何？'};
    await f.ok('conversation',question);await f.ok('conversation',question);
    assert.equal(f.inferences.length,1,'同键问答不应重复发模型请求');
    const input=JSON.parse(f.inferences[0].input);
    checked(input,marker);assert.ok(input.facts.rounds.some(r=>r.data?.browserEditions?.standard?.paid===5));
    assert.ok(input.facts.references.some(r=>r.lessons?.some(l=>l.evidence?.some(e=>e.sampleKey==='safe-historical-ad'))),
      '共享开关已开时必须真的读取合资格历史，不可用丢弃全部历史掩盖账务泄露');
    assert.doesNotMatch(JSON.stringify(input),/fixture-private-(?:shop|event|order)/u);
    const facts=openStore(path,{readOnly:true});
    try{const raw=facts.prepare("SELECT event_type,amount_fen FROM timeline_order_events WHERE event_id='fixture-private-event'").get();
      assert.deepEqual([raw.event_type,raw.amount_fen],['refunded',marker]);}finally{facts.close();}
    payloads.push(input);
    const db=new DatabaseSync(join(f.directory,'companies',company,'dashboard.sqlite3'),{readOnly:true});
    try {assert.equal(JSON.parse(db.prepare("SELECT data FROM samples WHERE id='round-current'").get().data).refundFen,marker);}
    finally {db.close();}
  }
  assert.deepEqual(payloads[0],payloads[1],'改变本地旧退款或派生净额不得改变 AI 判断依据');
});

test('经营回放按可见时刻截断，平台归因和商户出单分列，历史归档在重试与跨公司访问时不扩大共享',async t=>{
  let clock=now-100*minute;t.mock.method(Date,'now',()=>clock);
  const marker=92018472,f=await fixture(t,marker,[before]),past='live-plans/'+before+'/business',here='live-plans/'+id+'/business';
  const archived=await f.ok(past+'/archive',{requestKey:'archive-first-plan'});
  assert.deepEqual(await f.ok(past+'/archive',{requestKey:'archive-first-plan'}),archived);
  clock=now;await f.addCurrent();
  const summary=await f.ok(here);checked(summary,marker);
  assert.equal(summary.merchantOrders,null,'缺少商户接口时不能把平台归因冒充实际出单');
  assert.equal(summary.platformAttributedPaid,3,'同窗归因付费由 2 增至 5，本场增量为 3');
  const gap=await f.ok(here+'?basis=merchantOrders');assert.equal(gap.merchantOrders,null);assert.ok(gap.gaps.length);
  const early=await f.ok(here+'/replay?asOf='+(now-60*minute+100));
  assert.equal(early.metrics.decisionCount,0);assert.equal(early.platformAttributedPaid,null);
  const late=await f.ok(here+'/replay?asOf='+now);checked(late,marker);
  assert.ok(late.metrics.decisionCount>=1,'同场服务端判断完成后才可回放该决策');
  const history=await f.ok(here+'/history');checked(history,marker);
  assert.ok(history.references.some(x=>x.planId===before && x.revision===archived.revision),'本场开场前已冻结的同户同目标引用应可回查');
  const held=await f.ok(here+'/evaluation?referencePlanId='+before);checked(held,marker);
  assert.equal(held.reference.planId,before);assert.equal(held.holdout.planId,id);assert.equal(held.causalLift,null);
  const invalid=await f.call(here+'/evaluation?referencePlanId='+id);assert.ok([400,409].includes(invalid.status));
  assert.equal((await f.call(here,undefined,'orgbravo')).status,404);
  assert.equal((await f.call(here+'/archive',{requestKey:'cross'},company,'wrong-token')).status,403);
  assert.equal((await f.call(here+'/sync',{})).status,404);
  assert.equal(f.inferences.length,0,'复盘/回放/评估查询不应额外调用模型');
});

test('旧轮次含原退款说明时，收场工作线程仅发送清洗后的归因证据，后续重启不会重发',async t=>{
  t.mock.method(Date,'now',()=>now);
  const marker=82749163,f=await fixture(t,marker,[before],true);
  const r=await f.closeReview();assert.equal(r.status,'done',JSON.stringify(r));
  assert.equal(f.inferences.length,1);
  const input=JSON.parse(f.inferences[0].input);checked(input,marker);
  assert.deepEqual(JSON.parse(r.evidence),input);
  assert.ok(input.evidence.some(e=>e.evidenceId.startsWith('round:') && e.browserEditions?.standard?.paid===5));
  assert.ok(JSON.parse(r.result).findings[0].evidenceIds.every(id=>input.evidence.some(e=>e.evidenceId===id)));
  const repeat=await f.closeReview();assert.deepEqual(r,repeat);assert.equal(f.inferences.length,1);
});
