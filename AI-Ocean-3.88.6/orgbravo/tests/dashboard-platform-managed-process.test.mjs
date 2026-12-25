import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync,chmodSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {ledger} from '../src/dashboard/ledger.mjs';
import {draftManagedAction,executeManagedAction} from '../src/dashboard/platform.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const require=createRequire(import.meta.url);
let pw;
try {pw=require.resolve(process.env.PLAYWRIGHT_PATH||'playwright');} catch(error){if(process.env.PLAYWRIGHT_PATH||error.code!=='MODULE_NOT_FOUND')throw error;}
async function fixture(t){
  const d=mkdtempSync(join(tmpdir(),'typed-ego-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
  const f=name=>join(d,name),set=(n,v='')=>writeFileSync(f(n),v);
  const python=execFileSync('python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  symlinkSync(python,f('python3'));symlinkSync(process.execPath,f('node'));
  copyFileSync(fileURLToPath(new URL('./fixtures/managed-bridge-ego.cjs',import.meta.url)),f('ego-browser'));chmodSync(f('ego-browser'),0o700);
  for(const [k,v] of Object.entries({MANAGED_BRIDGE_FIXTURE:d,PATH:d,CODEX_HOME:f('home'),AI_OCEAN_DASHBOARD_DIR:f('desk'),
    OCEANENGINE_KNOWLEDGE_DB:f('knowledge.sqlite3'),AI_OCEAN_MANAGED_CONFIRM:'budget.increase',PLAYWRIGHT_PATH:pw})){
    const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
  }
  set('amounts','{}');set('clicks');
  const a={accountId:'0011',projectId:'007',kind:'budget',edition:'standard',expectedFen:150000,targetFen:150900,effective:'now'};
  const ex=Date.now()+110000,offset=new Date().getUTCHours()<1?8:0;
  const s={id:'desk-local-001',accountId:a.accountId,planId:'local-plan',planAiMember:true,anchor:'离线预算',
    goal:'合成受控点击',revision:1,mode:'auto',projectIds:[],automaticProjectIds:[],observedProjectIds:[a.projectId],
    allowEnable:false,allowPause:false,timeZone:offset?'Etc/GMT-8':'UTC',policyGeneration:1,policyV1:{
      extraGrants:[{kind:'budget',direction:'increase',edition:'standard',accountId:a.accountId,projectId:a.projectId,
        minFen:100000,maxFen:200000,maxDeltaFen:5000,maxTotalDeltaFen:10000,maxCount:2,cooldownSec:0,expiresAt:ex,automatic:false}],
      budgetAllocation:{totalFen:200000,accounts:[{accountId:a.accountId,limitFen:200000}]}}};
  const ticks=Math.floor(Date.now()/60000)*60000-60000;
  await ledger.configure(s);
  for(const [i,at] of [ticks-60000,ticks].entries()){
    const local=new Date(at+offset*3600000).toISOString(),updated=local.slice(5,10)+' '+local.slice(11,16)+'更新';
    await ledger.record(s,{dashboardRevision:1,browserEvidenceDigest:'b'.repeat(64),roundId:'r'+i,errors:[],reports:[{
      accountId:s.accountId,day:local.slice(0,10),updated,capturedAt:new Date(at+1000).toISOString(),pageUpdates:[{page:1,updated}],
      projects:[{id:a.projectId,budget:1500,bid:45,switchOn:true,spend:100+i,pay:1,impr:100,clicks:2,materials:[]}]}]});
  }
  const lease=await openAccountSpace(s.accountId);
  try{await lease.save({spaceId:4,spaceName:'离线控制空间',retained:false});}finally{await lease.release();}
  const q={kind:'budget',expected:150000,target:150900,sessionId:s.id,accountId:a.accountId,projectId:a.projectId,
    key:'typed-budget',roundId:'r1',source:'confirm',revision:1,expiresAt:ex,proposalDigest:'e'.repeat(64)};
  const ack=[];
  const request={...s,sessionId:s.id,key:q.key,bookReq:q,action:a,checkAllowed:()=>true,onBrowserCommit:()=>clicked=>ack.push(clicked)};
  return {s,q,request,set,clear:n=>rmSync(f(n),{force:true}),clicks:()=>readFileSync(f('clicks'),'utf8').trim().split('\n').filter(Boolean),ack};
}
const options={skip:!pw&&'离线页面需要配置 Playwright 与 Chrome'};

test('默认 Ego 子进程、真实 Python 收据和离线 Chromium 可试填与单次提交，原键保留明确点击',options,async t=>{
  const f=await fixture(t);
  const draft=await draftManagedAction(f.request);
  assert.equal(draft.status,'draft',draft.note);
  assert.equal(draft.submitted,false);assert.equal(draft.preview.draftFen,150900);
  assert.deepEqual(f.clicks(),[]);
  await ledger.authorizeManaged(f.q);
  f.set('lose-read');
  const result=await executeManagedAction(f.request);
  assert.equal(result.status,'uncertain',result.note);assert.deepEqual(f.clicks(),['commit:007/budget']);
  assert.deepEqual(f.ack,[true]);assert.equal((await ledger.inspectManaged(f.q)).clicked,true);
  f.clear('lose-read');await ledger.revokeManaged({id:f.s.id,revision:1});
  const back=await executeManagedAction({...f.request,reconcileOnly:true,checkAllowed:()=>false});
  assert.deepEqual([back.status,back.observed,back.clicked],['verified',150900,true],back.note);
  assert.equal((await executeManagedAction(f.request)).clicked,true);
  assert.deepEqual(f.clicks(),['commit:007/budget']);
});

test('点击后执行进程退出，独立刷新按原键核实目标，不推断未知点击',options,async t=>{
  const f=await fixture(t);await ledger.authorizeManaged(f.q);f.set('crash-after-click');
  const lost=await executeManagedAction(f.request);
  assert.equal(lost.status,'uncertain',lost.note);assert.equal(lost.clicked,null);
  assert.deepEqual(f.clicks(),['commit:007/budget']);assert.deepEqual(f.ack,[]);
  const back=await executeManagedAction({...f.request,reconcileOnly:true});
  assert.deepEqual([back.status,back.observed,back.clicked],['verified',150900,null],back.note);
  assert.deepEqual(f.clicks(),['commit:007/budget']);
});
