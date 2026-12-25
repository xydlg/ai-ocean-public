import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { bridgeReview } from '../src/knowledge/bridge-evidence.mjs';
import { claimJob, enqueueJob, finishJob, jobsSchema } from '../src/runtime/jobs.mjs';
import { createSession, openStore, recordObservation, transaction } from '../src/runtime/store.mjs';
import { alignOrder, eventsForSegment, timelineSchema, writeOrderEvent, writeSegment } from '../src/timeline/timeline.mjs';

// 只用本次创建的临时数据库。单连接合成负载，所有查询结果在计时后核对。
const runAt = 1790000000000;
const sessionId = 'bench';
const round = (n, places = 3) => Number(n.toFixed(places));
function latency(samples) {
  const sorted = samples.toSorted((a,b) => a-b);
  const pct = fraction => round(sorted[Math.ceil(sorted.length*fraction)-1],4);
  return { samples:sorted.length, p50Ms:pct(0.5), p95Ms:pct(0.95), p99Ms:pct(0.99) };
}
function benchQueue(db) {
  const historical = 20000, pending = 1000;
  transaction(db, () => {
    const history = db.prepare(`INSERT INTO jobs
      (session_id,job_key,kind,payload_json,scheduled_at_ms,available_at_ms,max_attempts,attempt,state)
      VALUES(?,?,'fixture','{}',0,0,1,1,'done')`);
    for(let i=0;i<historical;i++) history.run(sessionId,'history-'+i);
    for(let i=0;i<pending;i++) {
      enqueueJob(db,{sessionId,key:'ready-'+i,kind:'fixture',payload:{i},runAtMs:runAt});
    }
  });
  const times=[], began=performance.now();
  for(let i=0;i<pending;i++){
    const t=performance.now();
    const job=transaction(db,()=>claimJob(db,{nowMs:runAt,workerId:'bench-worker',leaseMs:30000}));
    assert.ok(job);
    transaction(db,()=>finishJob(db,{...job,nowMs:runAt+1}));
    times.push(performance.now()-t);
  }
  const duration=performance.now()-began;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='done'").get().n,historical+pending);
  return { historical, pending, workers:1, commitsPerClaimAndFinish:2, warmup:0,
    ...latency(times), totalMs:round(duration), jobsPerSecond:round(pending*1000/duration,1) };
}

function benchTimeline(db) {
  const events=30000, batchSize=100, warmup=100, samples=5000;
  const source='bench-oms', transcriptSource='bench-asr';
  const batchTimes=[], began=performance.now();
  for(let offset=0;offset<events;offset+=batchSize){
    const t=performance.now();
    transaction(db,()=>{
      for(let i=offset;i<offset+batchSize;i++){
        const at=runAt+i*1000;
        if(i%3===0) writeSegment(db,{sessionId,source:transcriptSource,segmentId:String(i/3),revision:1,
          startMs:at,endMs:at+2500,text:'合成话术',isFinal:true});
        writeOrderEvent(db,{sessionId,source,orderId:String(i),eventId:String(i),
          eventType:'paid',occurredAtMs:at+600,amountFen:1000});
      }
    });
    batchTimes.push(performance.now()-t);
  }
  const ingestDuration=performance.now()-began;
  const forward=[], reverse=[];
  const queryStart=performance.now();
  for(let n=0;n<warmup+samples;n++){
    const i=(n*29)%events, t=performance.now();
    const a=alignOrder(db,{sessionId,source,orderId:String(i),eventType:'paid',transcriptSource});
    const middle=performance.now();
    const b=eventsForSegment(db,{sessionId,source:transcriptSource,segmentId:String(Math.floor(i/3)),
      orderSource:source,eventType:'paid'});
    const end=performance.now();
    assert.equal(a.status,i%3===2?'gap':'matched'); assert.equal(b.events.length,2);
    if(n>=warmup) {forward.push(middle-t); reverse.push(end-middle);}
  }
  return { events, segments:events/3, eventsPerBatch:batchSize, commits:events/batchSize,
    ingest:{totalMs:round(ingestDuration), factsPerSecond:round((events+events/3)*1000/ingestDuration,1), batch:latency(batchTimes)},
    queries:{warmupEach:warmup, orderToSegment:latency(forward), segmentToEvents:latency(reverse),
      totalMsIncludingWarmup:round(performance.now()-queryStart)} };
}

// Reuse the 10,000 ordinary sentences and 30,000 orders from benchTimeline.
function benchSegmentOverlap(db) {
  const warmup=12,samples=101;
  const source='bench-asr', event={sessionId,source:'bench-oms',eventType:'paid',transcriptSource:source};
  function measure(expected) {
    const times=[];
    for (let n=0;n<warmup+samples;n++) {
      const i=22000+(n*67)%7000;
      const start=performance.now();
      const result=alignOrder(db,{...event,orderId:String(i)});
      const elapsed=performance.now()-start;
      const expectedIds=expected(i);
      assert.deepEqual(result.candidates.map(row=>row.segmentId),expectedIds.slice(0,100));
      assert.equal(result.truncated,expectedIds.length>100);
      if (n>=warmup) times.push(elapsed);
    }
    return latency(times);
  }
  const ordinaryIds=i=>i%3===2?[]:[String(Math.floor(i/3))];
  const ordinary=measure(ordinaryIds);
  const long={sessionId,source,segmentId:'long',revision:1,isFinal:true,startMs:runAt-60_000_000,
    endMs:runAt+15_000_000,text:'超长话术'};
  writeSegment(db,long);
  const expiredOutlier=measure(ordinaryIds);
  writeSegment(db,{...long,revision:2,endMs:runAt+30_000_000});
  const coveringOutlier=measure(i=>['long',...ordinaryIds(i)]);
  const denseIds=Array.from({length:256},(_,i)=>'dense-'+String(i).padStart(3,'0'));
  transaction(db,()=>{
    for (const segmentId of denseIds) writeSegment(db,{...long,segmentId,startMs:runAt,endMs:runAt+30_000_000});
  });
  const dense=measure(i=>['long',...denseIds,...ordinaryIds(i)]);
  transaction(db,()=>{
    for (const segmentId of denseIds) writeSegment(db,{...long,segmentId,revision:2,startMs:runAt});
  });
  const manyExpired=measure(i=>['long',...ordinaryIds(i)]);
  return {ordinarySentences:10000,denseOverlaps:denseIds.length,warmup,ordinary,expiredOutlier,coveringOutlier,dense,manyExpired};
}

// 订单来源只保留整秒时，批量补录可能使很多事件共享同一业务时间。
function benchDenseOrderPage(db) {
  const events=20000, limit=10, warmup=20, samples=100;
  const source='bulk-orders', transcript='bulk-audio';
  const id=i=>String(i).padStart(5,'0');
  transaction(db,()=>{
    writeSegment(db,{sessionId,source:transcript,segmentId:'bulk',revision:1,startMs:runAt,
      endMs:runAt+1000,text:'批量订单窗口',isFinal:true});
    for (let i=0;i<events;i++) writeOrderEvent(db,{sessionId,source,orderId:id(i),eventId:id(i),
      eventType:'paid',occurredAtMs:runAt});
  });
  const query={sessionId,source:transcript,segmentId:'bulk',orderSource:source,eventType:'paid',limit};
  const {nextCursor}=eventsForSegment(db,query);
  const times=[];
  for (let i=0;i<warmup+samples;i++) {
    const after=events/2+(i*37)%(events/2-limit-1);
    const cursor={...nextCursor,eventId:id(after)};
    const start=performance.now();
    const page=eventsForSegment(db,{...query,cursor});
    const elapsed=performance.now()-start;
    assert.equal(page.events[0].eventId,id(after+1));
    assert.equal(page.nextCursor.eventId,id(after+limit));
    if (i>=warmup) times.push(elapsed);
  }
  return {eventsAtSameTimestamp:events,limit,warmup,...latency(times)};
}

function benchProjectReview(file) {
  const projects=100, materialsPerProject=100, warmup=5, samples=30;
  const db=openStore(file);
  try {
    const account={accountId:'01',edition:'zhiqing'};
    const at=Date.parse('2026-01-01T12:00:00Z');
    createSession(db,{id:sessionId,roomId:'bench',anchor:'bench',timeZone:'UTC',
      mode:'readonly',startedAtMs:at,accounts:[account]});
    db.prepare('INSERT INTO knowledge_live_sources(session_id,ledger_id,clock_source,room_source) VALUES(?,?,?,?)')
      .run(sessionId,'bench','fixture','fixture');
    const materials=Array.from({length:materialsPerProject},(_,i)=>({id:String(i),spend:1,pay:0}));
    for (const minute of [1,3]) {
      const raw={accountId:account.accountId,day:'2026-01-01',updated:'01-01 12:0'+minute+'更新',
        projects:Array.from({length:projects},(_,i)=>({id:String(i),spend:100+minute,pay:minute,
          materialCount:materials.length,materials}))};
      recordObservation(db,{sessionId,...account,sampleKey:String(minute),observedAt:new Date(at+minute*60000).toISOString(),raw});
    }
    const receipt={...account,actionKey:'switch',projectId:'99',field:'project-switch',
      oldValue:'on',newValue:'off',observed:'off',dispatchedAt:new Date(at+120000).toISOString()};
    db.prepare('INSERT INTO knowledge_live_actions VALUES(?,?,?,?,?)').run(sessionId,1,'switch','verified',JSON.stringify(receipt));
    const times=[];
    for (let i=0;i<warmup+samples;i++) {
      const start=performance.now();
      const result=bridgeReview(db,sessionId);
      const elapsed=performance.now()-start;
      assert.equal(result.lessons[0].comparison.deltaSpendFen,200);
      assert.equal(result.lessons[0].comparison.deltaPaidCount,2);
      if (i>=warmup) times.push(elapsed);
    }
    return {snapshots:2,projectsPerSnapshot:projects,materialsPerProject,warmup,...latency(times)};
  } finally { db.close(); }
}

const directory=mkdtempSync(join(tmpdir(),'ad-foundation-bench-'));
const file=join(directory,'bench.sqlite');
let db;
try {
  db=new DatabaseSync(file);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('bench');`);
  db.exec(jobsSchema);
  db.exec(timelineSchema);
  const environment={os:platform()+' '+release(),arch:arch(),cpu:cpus()[0]?.model,
    node:process.version,sqlite:db.prepare('SELECT sqlite_version() AS version').get().version,
    connections:1,journal:db.prepare('PRAGMA journal_mode').get().journal_mode,
    synchronous:db.prepare('PRAGMA synchronous').get().synchronous};
  assert.equal(environment.journal,'wal'); assert.equal(environment.synchronous,2);
  const queue=benchQueue(db), timeline=benchTimeline(db), denseOrderPage=benchDenseOrderPage(db), segmentOverlap=benchSegmentOverlap(db);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const projectReview=benchProjectReview(join(directory,'review.sqlite'));
  console.log(JSON.stringify({environment,queue,timeline,denseOrderPage,segmentOverlap,projectReview,databaseBytesAfterCheckpoint:statSync(file).size},null,2));
} finally {
  try { db?.close(); }
  finally { rmSync(directory,{recursive:true,force:true}); }
}
