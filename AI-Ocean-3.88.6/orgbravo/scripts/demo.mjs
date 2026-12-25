import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listOpenShadowPlans } from '../src/delivery/shadow.mjs';
import { enqueueJob } from '../src/runtime/jobs.mjs';
import { createSession, openStore, recordObservation } from '../src/runtime/store.mjs';
import { requestClose, runNext } from '../src/runtime/worker.mjs';
import { alignOrder, orderSummary } from '../src/timeline/timeline.mjs';

/** 合成的一场直播。按固定时钟回放，重开文件连接后继续处理已入库任务。 */
export function runDemo() {
  const directory = mkdtempSync(join(tmpdir(),'ad-operations-demo-'));
  const path = join(directory,'shadow.sqlite');
  const startedAtMs = Date.parse('2026-01-09T04:00:00Z');
  const sessionId = 'demo-session', accountId = '10001', edition = 'zhiqing';
  const scope = {sessionId,accountId,edition};
  let now = startedAtMs;
  const clock = () => now;
  let db;
  const submit = (key,kind,payload) => enqueueJob(db,{sessionId,key,kind,payload,runAtMs:now});
  const drain = () => {
    const outcomes = [];
    for (let count=0; count<100; count++) {
      const row = runNext(db,{workerId:'demo-worker',clock});
      if (!row) return outcomes;
      if (row.state !== 'done') throw new Error(row.error ?? row.state);
      outcomes.push(row.outcome ?? row.kind);
    }
    throw new Error('演示任务数超出预期');
  };
  function observe(sampleKey, minute, spend) {
    now = startedAtMs + minute*60_000 + 5000;
    const updated = '01-09 12:' + String(minute).padStart(2,'0') + '更新';
    return recordObservation(db,{...scope,sampleKey,observedAt:new Date(now).toISOString(),
      raw:{accountId,day:'2026-01-09',updated,projects:[{id:'501',name:'用于模拟评估的样本项目',
        switchOn:true,spend,impr:5000,clicks:100,pay:0,materialCount:0,materials:[]}]}
    },{clock});
  }
  try {
    db = openStore(path);
    createSession(db,{id:sessionId,roomId:'demo-room',anchor:'演示主播',timeZone:'Asia/Taipei',
      mode:'shadow',startedAtMs,budgetLimitFen:100_000,accounts:[{accountId,edition}]});
    submit('start','session.start',{});
    const plan = {accountId,edition,template:{id:'model-template',revision:1,name:'模拟直播模板'},budgetFen:30_000,bidFen:4_000};
    submit('launch-main','delivery.launch',{...plan,planKey:'main',policy:{
      refEntityId:'501',policyVersion:'demo-zero-paid-v1',stopLossFen:5_000,maxAgeMs:180_000}});
    submit('launch-secondary','delivery.launch',{...plan,planKey:'secondary'});
    drain();
    observe('sample-1',1,100);
    const first = drain();
    observe('sample-2',2,170);
    const paid = {source:'demo-shop',eventId:'paid-1',orderId:'order-1',eventType:'paid',
      occurredAtMs:startedAtMs+70_000,amountFen:9900};
    submit('receive-payment','order.event',paid);
    submit('receive-payment-again','order.event',paid);
    submit('receive-click','order.event',{...paid,eventId:'click-1',eventType:'click',amountFen:null,occurredAtMs:startedAtMs+20_000});
    for (const [i,words] of ['今天讲两个用途','现在演示第二个用途'].entries()) {
      submit('segment-'+i,'transcript.segment',{source:'demo-asr',segmentId:'sentence-'+i,revision:1,
        startMs:startedAtMs+i*60_000,endMs:startedAtMs+(i+1)*60_000,text:words,isFinal:true});
    }
    db.close();
    db = undefined;
    db = openStore(path);
    const recovered = drain();
    const byEvent = eventType => {
      const result = alignOrder(db,{sessionId,source:'demo-shop',orderId:'order-1',eventType,transcriptSource:'demo-asr'});
      return {status:result.status,words:result.candidates.map(c=>c.text)};
    };
    const openBeforeClose = listOpenShadowPlans(db,{sessionId}).map(p=>p.planKey);
    requestClose(db,{sessionId,key:'close-demo',requestedAtMs:now},{clock});
    drain();
    return {mode:'shadow',first,recovered,orders:orderSummary(db,{sessionId,source:'demo-shop'}),
      click:byEvent('click'),payment:byEvent('paid'),openBeforeClose,
      openAfterClose:listOpenShadowPlans(db,{sessionId}).length,
      status:db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId).status};
  } finally {
    db?.close();
    rmSync(directory,{recursive:true,force:true});
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  console.log(JSON.stringify(runDemo(),null,2));
}
