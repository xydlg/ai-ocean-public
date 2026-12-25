import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {openDashboard} from '../src/dashboard/store.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {transaction} from '../src/runtime/store.mjs';

// Six hours of ten-second browser observations. Only the first observation has a model decision.
const rounds=2160, interval=10_000, start=Date.UTC(2026,11,1);
const directory=mkdtempSync(join(tmpdir(),'ai-ocean-state-bench-'));
const company='orgalpha', sid='bench-show', accountId='1111111111';
const ai={status:async()=>({connected:false,sharing:false}),close(){}};
const deps={platform:{},ledger:{},ai};
async function measure(run) {
  for (let i=0;i<10;i++) await run();
  const durations=[];
  for (let i=0;i<100;i++) {
    const begin=performance.now();
    await run();
    durations.push(performance.now()-begin);
  }
  durations.sort((a,b)=>a-b);
  return {p50Ms:+durations[49].toFixed(4),p95Ms:+durations[94].toFixed(4)};
}

let store,app;
try {
  store=openDashboard(join(directory,'companies',company),{company});
  const db=store.db;
  const config={anchor:'基准',accountId,projectIds:[],sampleSource:'browser',timeZone:'Asia/Shanghai'};
  db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at,applied) VALUES (?,?,?,'running','observe',?,1)")
    .run(sid,JSON.stringify(config),start,start+rounds*interval);
  const insert=db.prepare('INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES(?,?,?,1,?,?,?,?)');
  const projects=Array.from({length:15},(_,i)=>({id:String(i+1),name:'基准项目',enabled:true,spendFen:100,paid:1}));
  transaction(db,()=>{
    const archive=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',0)");
    for (let i=1;i<=365;i++) archive.run('archive-'+i,JSON.stringify(config),start-i*86_400_000);
    for (let i=0;i<rounds;i++) {
      const at=start+i*interval;
      const summary={accountId,collectionStatus:'ok',projectCount:projects.length,platformAt:at,spendFen:1500,paid:15};
      insert.run('sample-'+i,sid,at,JSON.stringify({...summary,projects}),JSON.stringify(summary),
        i?'off':'done',i?null:JSON.stringify({summary:'基准判断',decisions:[]}));
    }
  });

  const engine=new Dashboard({db,...deps,clock:()=>start+rounds*interval-1});
  const idleBrowser=await measure(()=>engine.browserStep(engine.shutdown.signal));
  const localState=await measure(()=>engine.state(sid));
  await engine.stopWorker();
  store.close();
  store=null;

  app=await serve({directory,port:0,...deps,worker:false,includeHistory:false,reportClients:{}});
  const url=app.url+'/company/'+company+'/api/state?sessionId='+sid;
  async function readState() {
    const response=await fetch(url);
    assert.equal(response.status,200);
    return response.json();
  }
  const httpState=await measure(readState);
  const state=await readState();
  assert.equal(state.sessions.length,80);
  assert.equal(state.sessions[0].id,sid);
  assert.equal(state.rounds.length,120);
  assert.equal(state.rounds[0].id,'sample-'+(rounds-1));
  assert.deepEqual(state.rounds[0].projects,projects);
  assert.deepEqual(state.decisions.map(row=>row.roundId),['sample-0']);
  assert.deepEqual(state.actions,[]);
  console.log(JSON.stringify({node:process.version,archivedShows:365,rounds,projectsPerRound:projects.length,warmup:10,
    measurements:100,idleBrowser,localState,httpState},null,2));
} finally {
  try {await app?.close();store?.close();}
  finally {rmSync(directory,{recursive:true,force:true});}
}
