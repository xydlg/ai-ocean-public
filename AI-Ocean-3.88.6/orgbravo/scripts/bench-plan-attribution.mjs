import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {transaction} from '../src/runtime/transaction.mjs';

const start=Date.UTC(2026,0,1),hour=3_600_000,company='orgalpha';
const id='00000000-0000-4000-8000-000000000001';
const accounts=Array.from({length:16},(_,i)=>String(i+1));
const iso=ms=>new Date(ms).toISOString();
const warmup=3,iterations=15;
async function measure(work,expected) {
  const times=[];
  let sha256;
  for (let i=0;i<warmup+iterations;i++) {
    const t=performance.now();
    const row=await work();
    const elapsed=performance.now()-t;
    assert.deepEqual([row.accounts.length,row.spendFen,row.orders],expected);
    const hash=createHash('sha256').update(JSON.stringify(row)).digest('hex');
    if (sha256!==undefined) assert.equal(hash,sha256);
    sha256=hash;
    if (i>=warmup) times.push(elapsed);
  }
  times.sort((a,b)=>a-b);
  return {sha256,p50Ms:times[Math.ceil(iterations*0.5)-1],p95Ms:times[Math.ceil(iterations*0.95)-1]};
}
async function benchmark(otherPlans,monitorsPerAccount=1) {
  const dir=mkdtempSync(join(tmpdir(),'plan-attribution-'));
  const sameAccount=monitorsPerAccount>1,accountIds=sameAccount?accounts.slice(0,1):accounts;
  const monitors=monitorsPerAccount*accountIds.length, expected=[accountIds.length,100*monitors,monitors];
  let store,app;
  try {
    store=openDashboard(join(dir,'companies',company),{company});
    const {db}=store;
    const plan=savePlan(db,{id,anchor:'合成场次',douyinId:'test',startsAt:iso(start),endsAt:iso(start+hour),
      accountIds,autoCollect:false,company});
    transaction(db,()=>{
      const other=db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)');
      for (let i=0;i<otherPlans;i++) {
        const offset=i%180-90;
        const at=start+(sameAccount && offset>=0?offset+1:offset)*24*hour;
        const key='10000000-0000-4000-8000-'+String(i).padStart(12,'0');
        other.run(key,JSON.stringify({id:key,anchor:'其他场次',accountIds:sameAccount?accountIds:[String(1000+i%100)],autoCollect:false,
          startsAt:iso(at),endsAt:iso(at+hour)}));
      }
      const show=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',0)");
      const sample=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,'{}',?,'off')");
      for (let n=0;n<monitors;n++) {
        const accountId=accountIds[n%accountIds.length],sid='unlinked-'+n;
        const created=start+Math.floor(n/accountIds.length)*30_000;
        show.run(sid,JSON.stringify({anchor:plan.anchor,accountId,timeZone:'UTC'}),created);
        for (let i=0;i<2;i++) {
          const at=created+i*(sameAccount?10_000:60_000);
          sample.run(sid+'/'+i,sid,at,JSON.stringify({platformAt:at,statDate:'2026-01-01',collectionStatus:i?'ok':'baseline',
            spendFen:100*i,paid:i,deltaSpendFen:100*i,deltaPaid:i,recentSpendFen:100*i}));
        }
      }
    });
    const metrics=await measure(()=>enrichLivePlans(db,[plan],start+hour)[0],expected);
    store.close();
    store=null;
    app=await serve({directory:dir,port:0,worker:false,includeHistory:false,reportClients:{},platform:{},ledger:{},
      ai:{status:async()=>({connected:false,sharing:false}),close(){}}});
    const url=app.url+'/company/'+company+'/api/live-plans/'+id;
    const http=await measure(async()=>{
      const response=await fetch(url);
      assert.equal(response.status,200);
      return (await response.json()).plan;
    },expected);
    return {otherPlans,accounts:accountIds.length,monitorsPerAccount,metrics,http};
  } finally {
    try {await app?.close();store?.close();}
    finally {rmSync(dir,{recursive:true,force:true});}
  }
}
console.log(JSON.stringify({node:process.version,warmup,iterations,
  results:[await benchmark(0),await benchmark(12000),await benchmark(12000,100)]},null,2));
