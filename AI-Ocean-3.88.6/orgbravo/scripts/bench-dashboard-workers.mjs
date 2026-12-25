import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath,pathToFileURL} from 'node:url';

const [sourceRoot,...extra]=process.argv.slice(2);
if (extra.length) throw new Error('可指定一个待测源码目录。');
const root=sourceRoot?resolve(sourceRoot):fileURLToPath(new URL('..',import.meta.url));
const fromSource=file=>import(pathToFileURL(join(root,file)));
const {Dashboard}=await fromSource('src/dashboard/engine.mjs');
const {openDashboard}=await fromSource('src/dashboard/store.mjs');
const {transaction}=await fromSource('src/runtime/transaction.mjs');

const warmup=10,runs=101;
const now=Date.UTC(2026,11,1),day=86_400_000;

async function measure(work) {
  const times=[];
  for (let i=0;i<warmup+runs;i++) {
    const start=performance.now();
    await work();
    if (i>=warmup) times.push(performance.now()-start);
  }
  times.sort((a,b)=>a-b);
  return {p50Ms:times[Math.ceil(runs*.5)-1],p95Ms:times[Math.ceil(runs*.95)-1]};
}

async function operationPoll(archivedDays,accountCount=1,receiptsPerAccountDay=48) {
  const dir=mkdtempSync(join(tmpdir(),'ai-ocean-operation-poll-'));
  let store,engine;
  try {
    store=openDashboard(dir,{company:'orgalpha'});
    const {db}=store;
    const show=db.prepare('INSERT INTO shows(id,config,created,status,mode,next_at,applied) VALUES(?,?,?,?,?,?,1)');
    const op=db.prepare(`INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note)
      VALUES(?,?,?,1,?,1,0,'manual','verified','')`);
    const configs=Array.from({length:accountCount},(_,i)=>JSON.stringify({anchor:'离线基准',accountId:String(101+i),
      sampleSource:'browser',projectIds:[],timeZone:'Asia/Shanghai'}));
    transaction(db,()=>{
      show.run('current',configs[0],now,'running','observe',now+60_000);
      for (let i=0;i<archivedDays;i++) {
        const opened=now-(i+1)*day;
        for (const [account,config] of configs.entries()) {
          const sid='archive-'+i+'-'+account;
          show.run(sid,config,opened,'stopped','observe',0);
          for (let j=0;j<receiptsPerAccountDay;j++) op.run(sid+'/'+j,sid,opened+j*60_000,String(j+1));
        }
      }
    });
    // Inject no I/O adapters. The active show is waiting for its next sample,
    // and historical verified receipts must never dispatch work.
    engine=new Dashboard({db,clock:()=>now,ledger:{},platform:{},ai:{}});
    let workerPolls=0,dispatchedOperations=0;
    const execute=engine.execute.bind(engine);
    engine.execute=(...args)=>{dispatchedOperations++;return execute(...args);};
    const timing=await measure(()=>{
      workerPolls++;
      return engine.browserStep(engine.shutdown.signal);
    });
    const archive=db.prepare(`SELECT count(*) AS archivedShows,count(DISTINCT json_extract(config,'$.accountId')) AS archivedAccounts
      FROM shows WHERE status='stopped'`).get();
    assert.equal(archive.archivedShows,archivedDays*accountCount);
    assert.equal(archive.archivedAccounts,archivedDays?accountCount:0);
    const archivedReceipts=archive.archivedShows*receiptsPerAccountDay;
    assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE status='verified'").get().n,archivedReceipts);
    assert.equal(db.prepare('SELECT count(*) AS n FROM samples').get().n,0);
    assert.equal(workerPolls,warmup+runs);
    assert.equal(dispatchedOperations,0);
    return {archivedDays,...archive,receiptsPerAccountDay,archivedReceipts,workerPolls,dispatchedOperations,...timing};
  } finally {
    try {await engine?.stopWorker();store?.close();}
    finally {rmSync(dir,{recursive:true,force:true});}
  }
}

async function analysisWaitingForApi() {
  const dir=mkdtempSync(join(tmpdir(),'ai-ocean-analysis-poll-'));
  let store,engine;
  try {
    store=openDashboard(dir,{company:'orgalpha'});
    const {db}=store,sid='current',accountId='101';
    engine=new Dashboard({db,clock:()=>now,ledger:{},platform:{},ai:{}});
    const config={anchor:'离线基准',accountId,sampleSource:'browser',dualSource:true,projectIds:['1']};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(sid,JSON.stringify(config),now-20_000,now+10_000);
    engine.fusion.grant(engine.need(sid));
    const projects=Array.from({length:100},(_,i)=>({id:String(i+1),enabled:true,spendFen:100,paid:1,
      materials:Array.from({length:20},(_,j)=>({id:String(j+1),spendFen:5,paid:0,impressions:30,clicks:1}))}));
    const insert=db.prepare("INSERT INTO samples(id,sid,rev,at,data,summary,analysis) VALUES(?,?,1,?,?,'{}',?)");
    let sampleBytes;
    for (const [id,at,analysis] of [['previous',now-10_000,'off'],['latest',now,'pending']]) {
      const data=JSON.stringify({sampledAt:at,platformAt:at,projects});
      sampleBytes=Buffer.byteLength(data);
      insert.run(id,sid,at,data,analysis);
    }
    const timing=await measure(()=>engine.analyzeStep(engine.shutdown.signal));
    const latest=db.prepare("SELECT analysis,note FROM samples WHERE id='latest'").get();
    assert.deepEqual({...latest},{analysis:'pending',note:'等待该户本分钟的 API 报表'});
    assert.equal(db.prepare('SELECT count(*) AS n FROM managed_fusion_gaps').get().n,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM managed_model_minutes').get().n,0);
    return {projects:projects.length,materialsPerProject:20,sampleBytes,...timing};
  } finally {
    try {await engine?.stopWorker();store?.close();}
    finally {rmSync(dir,{recursive:true,force:true});}
  }
}

const operationPolls=[];
for (const days of [0,30,365]) operationPolls.push(await operationPoll(days));
operationPolls.push(await operationPoll(365,50,10));
console.log(JSON.stringify({node:process.version,warmup,runs,operationPolls,analysisWaitingForApi:await analysisWaitingForApi()},null,2));
