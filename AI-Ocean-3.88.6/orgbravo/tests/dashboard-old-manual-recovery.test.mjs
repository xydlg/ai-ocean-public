import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {evidencePage,getReview} from '../src/knowledge/library.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const cli=join(root,'skills/oceanengine-ad-control-01/scripts/single_action.py');

test('独立 CLI 已派发，之后看板排入同键；待核原键仍可独立回读并释放字段',async t=>{
  const scratch=mkdtempSync(join(tmpdir(),'unlinked-manual-recovery-'));
  const paths={AI_OCEAN_DASHBOARD_DIR:join(scratch,'desk'),CODEX_HOME:join(scratch,'codex'),
    OCEANENGINE_KNOWLEDGE_DB:join(scratch,'knowledge.sqlite3'),OCEANENGINE_PROJECT_DIR:root};
  const original=Object.fromEntries(Object.keys(paths).map(name=>[name,process.env[name]]));
  Object.assign(process.env,paths);
  let store;
  t.after(()=>{
    store?.close();
    for (const [name,value] of Object.entries(original)) {
      if (value===undefined) delete process.env[name]; else process.env[name]=value;
    }
    rmSync(scratch,{recursive:true,force:true});
  });
  store=openDashboard(join(paths.AI_OCEAN_DASHBOARD_DIR,'companies','orgalpha'),{company:'orgalpha'});
  const anchor='离线开关',accountId='00115',projectId='00227',key='prior-pending-01';
  const receiptKey='manual-'+key, once='control-once-'+createHash('sha256').update(receiptKey).digest('hex');
  function single(command,id,...args) {
    const target=command==='inspect'?[]:['--account',accountId,'--project',projectId,'--field','project-switch'];
    const data=execFileSync('python3',['-B',cli,command,'--key',id,...target,...args],{
      cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:64*1024,
    });
    return JSON.parse(data).receipt;
  }
  let observed=true;
  const reads=[];
  const useAccount=(_scope,run)=>run(async(operation,fields)=>{
    reads.push(operation);
    assert.equal(operation,'read','已派发的原键只能回读');
    assert.equal(fields.projectId,projectId);
    return {observed,disabled:false};
  });
  const platform={setEnabled:request=>setEnabled(request,{useAccount})};
  const desk=new Dashboard({db:store.db,ledger,platform,ai:{}});
  const tick=()=>desk.browserStep(desk.shutdown.signal);
  const {sessionId}=desk.start({anchor,accountId,projectIds:[projectId],mode:'observe',goal:'复核独立单笔',
    timeZone:'UTC',intervalSec:3600,allowEnable:false,allowPause:false});
  await tick();

  const prepare=['--anchor',anchor,'--old','on','--new','off','--reason','独立单笔指令'];
  single('prepare',receiptKey,...prepare);
  const sent=single('dispatch',receiptKey,'--observed','on');
  assert.equal(sent.status,'dispatched');
  const prior=single('finish',receiptKey,'--status','uncertain','--note','独立指令的首次回读中断');
  desk.manual({sessionId,key,projectId,expected:true,enabled:false});
  const operation=()=>store.db.prepare('SELECT * FROM operations WHERE id=?').get(receiptKey);
  assert.ok(Date.parse(sent.dispatchedAt)<operation().at);
  await tick();
  assert.ok(['skipped','uncertain'].includes(operation().status));
  assert.match(operation().note,/归属|绑定/u);
  assert.equal(operation().observed,null);
  assert.deepEqual(reads,[]);
  assert.deepEqual(single('inspect',receiptKey),prior);
  assert.throws(()=>single('prepare','later-cli-key',...prepare),/待核实/u);

  const standalone={accountId,projectId,anchor,key:receiptKey,source:'manual',enabled:false,expected:true,reconcileOnly:true};
  assert.equal((await setEnabled(standalone,{useAccount})).status,'uncertain');
  observed=false;
  assert.equal((await setEnabled(standalone,{useAccount})).status,'verified');
  assert.equal((await setEnabled(standalone,{useAccount})).status,'verified');
  assert.deepEqual(reads,['read','read']);
  const settled=single('inspect',receiptKey);
  assert.deepEqual([settled.sessionId,settled.dashboardSessionId??null,settled.status,settled.observed,settled.dispatchedAt],
    [once,null,'verified','off',sent.dispatchedAt]);
  assert.equal(single('prepare','later-cli-key',...prepare).status,'prepared');
  single('finish','later-cli-key','--status','skipped','--note','已验证字段锁释放');

  desk.stop({sessionId,closeProjects:false});
  for (let i=0;i<3 && desk.need(sessionId).status==='ending';i++) await tick();
  assert.equal(desk.need(sessionId).status,'stopped');
  const knowledge=new DatabaseSync(paths.OCEANENGINE_KNOWLEDGE_DB,{readOnly:true});
  try {
    const liveId='live-'+sessionId;
    assert.equal(getReview(knowledge,liveId).summary.liveLedger.actionCount,0);
    assert.deepEqual(evidencePage(knowledge,{sessionId:liveId,kind:'live-actions',actionKey:receiptKey}).rows,[]);
  } finally {knowledge.close();}
});
