import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {createSession,openStore,recordObservation,transaction} from '../src/runtime/store.mjs';
import {enqueueJob} from '../src/runtime/jobs.mjs';
import {runNext} from '../src/runtime/worker.mjs';
import {getReview} from '../src/knowledge/library.mjs';
import {writeOrderEvent,writeSegment} from '../src/timeline/timeline.mjs';

const orders=Number(process.argv[2] ?? 30000), segments=10000, latePerKind=50, at=Date.UTC(2026,11,1);
const otherOrders=Number(process.argv[3] ?? 0);
const materialsPerProject=Number(process.argv[4] ?? 0), projects=100;
if (!Number.isInteger(materialsPerProject) || materialsPerProject<0 || materialsPerProject>1000) {
  throw new Error('每个项目的素材数须在 0 到 1000 之间');
}
if (![100,30000,100000].includes(orders) || !Number.isSafeInteger(otherOrders) || otherOrders<0 || otherOrders>200000) {
  throw new Error('本场订单量须为 100、30000 或 100000 笔，其他场次合计最多 200000 笔');
}
const sessionId='late-bench', source='shop', directory=mkdtempSync(join(tmpdir(),'ocean-late-review-'));
const db=openStore(join(directory,'store.sqlite'));
let now=at;
function run(kind,key,payload,target=sessionId) {
  enqueueJob(db,{sessionId:target,kind,key,payload,runAtMs:now});
  const result=runNext(db,{workerId:'bench',clock:()=>now});
  assert.equal(result.state,'done',result.error);
}
function report(times) {
  times.sort((a,b)=>a-b);
  return {samples:times.length,p50Ms:times[Math.ceil(times.length*.5)-1],p95Ms:times[Math.ceil(times.length*.95)-1]};
}
try {
  for (const [id,n] of [['a-other',Math.floor(otherOrders/2)],['z-other',Math.ceil(otherOrders/2)]]) {
    if (!n) continue;
    createSession(db,{id,anchor:'bench',roomId:'bench',timeZone:'UTC',mode:'readonly',
      startedAtMs:at,accounts:[{accountId:'3',edition:'zhiqing'}]});
    transaction(db,()=>{
      for (let i=0;i<n;i++) writeOrderEvent(db,{sessionId:id,source:id,orderId:String(i),eventId:String(i),
        eventType:'paid',occurredAtMs:at+i,receivedAtMs:at+i});
    });
  }
  createSession(db,{id:sessionId,anchor:'bench',roomId:'bench',timeZone:'UTC',mode:'readonly',
    startedAtMs:at,accounts:[{accountId:'1',edition:'zhiqing'}]});
  run('session.start','start',{});
  if (materialsPerProject) {
    const materials=Array.from({length:materialsPerProject},(_,i)=>({id:String(i),spend:i+1,pay:0}));
    recordObservation(db,{sessionId,accountId:'1',edition:'zhiqing',sampleKey:'snapshot',
      observedAt:new Date(at).toISOString(),raw:{accountId:'1',day:'2026-12-01',
        projects:Array.from({length:projects},(_,i)=>({id:String(i),spend:100,pay:1,materialCount:materials.length,materials}))}},
      {clock:()=>at});
  }
  transaction(db,()=>{
    for (let i=0;i<orders;i++) writeOrderEvent(db,{sessionId,source,orderId:String(i),eventId:String(i),
      eventType:'paid',occurredAtMs:at+Math.floor(i*21600000/orders),receivedAtMs:at+Math.floor(i*21600000/orders)});
    for (let i=0;i<segments;i++) writeSegment(db,{sessionId,source:'audio',segmentId:String(i),revision:1,
      startMs:at+i*2160,endMs:at+(i+1)*2160,text:'合成话术',isFinal:false,receivedAtMs:at+(i+1)*2160});
  });
  now=at+21600000;
  const closeStart=performance.now();
  run('session.close','close',{});
  const closeMs=performance.now()-closeStart,orderTimes=[],segmentTimes=[];
  for (let i=0;i<latePerKind;i++) {
    now+=1000;
    const begin=performance.now();
    run('order.event','refund-'+i,{source,orderId:String(i),eventId:'refund-'+i,
      eventType:'refunded',occurredAtMs:at+Math.floor(i*21600000/orders),receivedAtMs:now});
    const middle=performance.now();
    run('transcript.segment','revision-'+i,{source:'audio',segmentId:String(i),revision:2,
      startMs:at+i*2160,endMs:at+(i+1)*2160,text:'已修订',isFinal:true});
    orderTimes.push(middle-begin);
    segmentTimes.push(performance.now()-middle);
  }
  const last=getReview(db,sessionId);
  if (materialsPerProject) assert.equal(last.lessons.find(l=>l.topic==='material').evidence[0].materialId,String(materialsPerProject-1));
  assert.equal(last.revision,1+latePerKind*2);
  assert.deepEqual(last.summary.orders,{eventCount:orders+latePerKind,paidOrders:orders,refundedOrders:latePerKind,cancelledOrders:0});
  assert.equal(last.summary.transcriptCount,segments);
  assert.equal(last.summary.transcriptRevisionCount,segments+latePerKind);
  const hash=createHash('sha256');
  for (const row of db.prepare('SELECT * FROM session_reviews WHERE session_id=? ORDER BY revision').iterate(sessionId)) {
    hash.update(JSON.stringify(row)+'\n');
  }
  const active='active-bench';
  createSession(db,{id:active,anchor:'bench',roomId:'bench',timeZone:'UTC',mode:'readonly',
    startedAtMs:now,accounts:[{accountId:'2',edition:'zhiqing'}]});
  run('session.start','start',{},active);
  const ingestStart=performance.now(), cpuStart=process.cpuUsage();
  transaction(db,()=>{
    for (let i=0;i<30000;i++) writeOrderEvent(db,{sessionId:active,source,orderId:'next-'+i,eventId:'next-'+i,
      eventType:'paid',occurredAtMs:now+i,receivedAtMs:now+i});
  });
  const newSessionIngestMs=performance.now()-ingestStart, cpu=process.cpuUsage(cpuStart);
  now+=30000;
  const jobTimes=[];
  for (let i=0;i<500;i++) {
    now++;
    const start=performance.now(), id='worker-'+i;
    run('order.event',id,{source,orderId:id,eventId:id,eventType:'paid',occurredAtMs:now,receivedAtMs:now},active);
    jobTimes.push(performance.now()-start);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM timeline_order_events WHERE session_id=?').get(active).n,30500);
  console.log(JSON.stringify({orders,otherOrders,segments,materials:projects*materialsPerProject,latePerKind,warmup:0,closeMs,ordersWithReview:report(orderTimes),
    transcriptsWithReview:report(segmentTimes),revisions:last.revision,revisionsSha256:hash.digest('hex'),
    newSessionOrders:30000,newSessionIngestMs,newSessionIngestCpuMs:(cpu.user+cpu.system)/1000,
    newSessionOrderJobs:report(jobTimes)},null,2));
} finally { db.close(); rmSync(directory,{recursive:true,force:true}); }
