import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const request={source:'manual',key:'manual-first-request',projectId:'00071',accountId:'3100',anchor:'离线项目',
  timeZone:'UTC',enabled:false,expected:true,checkAllowed:()=>true};

// The CLI executes the adapter's actual program and private socket protocol.
// Page methods operate exclusively on files in this test's temporary directory.
async function runLocalBrowser() {
  const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
  const wait=require('node:timers/promises').setTimeout;
  const file=name=>path.join(process.env.SWITCH_FIXTURE,name);
  const read=name=>fs.readFileSync(file(name),'utf8');
  const account='3100',project='00071',url='https://ad.oceanengine.com/ad/web/std/manage?aadvid='+account+'&filter=%7B%7D';
  // Execute the actual synchronous DOM guard on a local table and switch.
  const element=(props={})=>({getBoundingClientRect:()=>({width:10,height:10}),querySelectorAll:()=>[],...props});
  const control=element({classList:{contains:()=>read('state')==='on'},closest:()=>null,
    querySelector:()=>read('state')==='off'?element():null,click:()=>{
      fs.appendFileSync(file('clicks'),'click\n');
      fs.writeFileSync(file('state'),read('state')==='on'?'off':'on');
    }});
  const row=element({querySelectorAll:()=>[control]});
  const marker=element({innerText:'ID：'+project,closest:()=>row});
  const header=element({innerText:'ID：'+account});
  const day=new Date().toISOString().slice(0,10);
  const values={'input[placeholder="输入项目ID或名称后回车搜索"]':'','.oc-row-cascader input[readonly]':'不限',
    'input[placeholder="请选择开始日期"]':day,'input[placeholder="请选择结束日期"]':day};
  const table=element({querySelectorAll:sel=>sel==='.oc-promotion-product-adinfo-id-wrap'?[marker]:
    Object.hasOwn(values,sel)?[element({value:values[sel]})]:[]});
  globalThis.location={href:url};
  globalThis.getComputedStyle=()=>({visibility:'visible'});
  async function pause(stage) {
    if (!fs.existsSync(file('hold-'+stage))) return;
    fs.writeFileSync(file('entered-'+stage),'');
    const end=Date.now()+5000;
    while (fs.existsSync(file('hold-'+stage)) && Date.now()<end) await wait(10);
  }
  let refreshed=false;
  const page={url:async()=>url,reload:async()=>{refreshed=true;},evaluate:async(fn,args)=>{
    if (fn.name==='landing') {if(fs.existsSync(file('lose-next-read')))throw Error('模拟第一次批次回读失败');return true;}
    if (fn.name==='tableSnapshot') {
      const day=new Date().toISOString().slice(0,10);
      return {url,account,scopeKnown:true,busy:false,pagerKnown:true,start:day,end:day,search:'',status:'不限',items:[],
        total:1,size:10,page:1,hasNext:false,rows:[{id:project}],updated:'09:00更新'};
    }
    assert.equal(fn.name,'inspectOrClick');
    assert.equal(args.accountId,account);
    assert.equal(args.projectId,project);
    globalThis.document={querySelectorAll:sel=>[args.rootSelector,'.oc-promotion-tool-bar'].includes(sel)?[table]:
      sel==='.navigator-ocean-navigator-user-account-info-description-default'?[header]:[]};
    if (args.click) {
      if (fs.existsSync(file('clock-back'))) {
        Date.now=()=>args.expiresAt-60_000;
        Object.defineProperty(performance,'now',{value:()=>args.pageClock.start+args.validForMs});
      }
      const effect=fn(args);
      if (effect.clicked) {
        await pause('after');
        if (fs.existsSync(file('drop'))) throw new Error('本地页面丢失点击回执');
      }
      return effect;
    }
    if (!refreshed) await pause('before');
    return fn(args);
  }};
  assert.deepEqual(process.argv.slice(2),['nodejs']);
  const sdk={listTaskSpaces:async()=>[{id:9,name:'本地测试',ownership:'agent'}],
    taskSpace:async()=>({tabs:async()=>[{url,label:'p1',openedBy:'agent'}],page:()=>page})};
  const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
  await new AsyncFunction('listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace',fs.readFileSync(0,'utf8'))(sdk.listTaskSpaces,sdk.taskSpace);
}

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'desk-commit-'));
  const python=execFileSync('python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  symlinkSync(python,join(dir,'python3'));
  symlinkSync(process.execPath,join(dir,'node'));
  writeFileSync(join(dir,'ego-browser'),'#!/usr/bin/env node\n('+runLocalBrowser.toString()+')().catch(e=>{console.error(e);process.exitCode=1;});',{mode:0o700});
  for (const [key,value] of Object.entries({SWITCH_FIXTURE:dir,CODEX_HOME:join(dir,'home'),
    OCEANENGINE_KNOWLEDGE_DB:join(dir,'knowledge.sqlite3'),AI_OCEAN_DASHBOARD_DIR:join(dir,'desk'),PATH:dir})) {
    const old=process.env[key]; process.env[key]=value;
    t.after(()=>{if (old===undefined) delete process.env[key]; else process.env[key]=old;});
  }
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=name=>join(dir,name);
  const set=(name,value='')=>writeFileSync(file(name),value);
  const clear=name=>rmSync(file(name),{force:true});
  set('state','on'); set('clicks');
  const lease=await openAccountSpace(request.accountId);
  try { await lease.save({spaceId:9,spaceName:'本地测试',retained:false}); } finally { await lease.release(); }
  const receipt=(key=request.key)=>{
    const path=join(process.env.CODEX_HOME,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
    if (!existsSync(path)) return;
    const db=new DatabaseSync(path,{readOnly:true});
    try {return db.prepare('SELECT * FROM actions WHERE actionKey=?').get(key);} finally {db.close();}
  };
  const entered=async stage=>{
    const end=Date.now()+5000;
    while (!existsSync(file('entered-'+stage)) && Date.now()<end) await delay(10);
    assert.ok(existsSync(file('entered-'+stage)),'模拟页面需到达 '+stage);
  };
  return {set,clear,receipt,entered,clicks:()=>readFileSync(file('clicks'),'utf8').trim().split('\n').filter(Boolean).length};
}

test('页面已打开但尚未交付点击许可时，撤权可安全结案并释放原字段',async t=>{
  const f=await fixture(t), permission=new AbortController();
  f.set('hold-before');
  const processing=setEnabled({...request,permissionSignal:permission.signal});
  await f.entered('before');
  assert.equal(f.receipt().dispatchedAt,null);
  permission.abort(new Error('测试撤回权限'));
  assert.equal((await processing).status,'skipped');
  f.clear('hold-before');
  assert.equal(f.receipt().status,'skipped');
  assert.equal(f.receipt().dispatchedAt,null);
  assert.equal((await setEnabled(request)).status,'skipped');
  assert.equal(f.clicks(),0);
  assert.equal((await setEnabled({...request,key:'manual-next-request'})).status,'verified');
  assert.equal(f.clicks(),1);
});

test('真实账本已校验一次性标识、最终提交前撤权时，保留原键跳过记录',async t=>{
  const f=await fixture(t);
  const result=await setEnabled({...request,checkAllowed:()=>{
    const row=f.receipt();
    if (row?.browserPermit) {
      assert.equal(row.status,'prepared');
      assert.equal(row.dispatchedAt,null);
      return false;
    }
    return true;
  }});
  assert.equal(result.status,'skipped');
  const row=f.receipt();
  assert.equal(row.status,'skipped');
  assert.equal(row.browserPermit,null);
  assert.equal(row.dispatchedAt,null);
  assert.equal(row.observed,null);
  assert.equal((await setEnabled(request)).status,'skipped');
  assert.equal(f.clicks(),0);
});

test('最终提交后撤权与回执丢失只允许原键回读，直到状态核实',async t=>{
  const f=await fixture(t), permission=new AbortController();
  f.set('hold-after'); f.set('drop');
  const processing=setEnabled({...request,permissionSignal:permission.signal});
  await f.entered('after');
  assert.ok(f.receipt().dispatchedAt);
  assert.equal(f.receipt().browserPermit,null);
  permission.abort(new Error('已撤回未来点击'));
  f.clear('hold-after');
  assert.equal((await processing).status,'uncertain');
  const clicks=f.clicks();
  assert.equal(clicks,1);
  f.set('state','on');
  assert.equal((await setEnabled({...request,key:'manual-another-request'})).status,'skipped');
  assert.equal((await setEnabled({...request,permissionSignal:permission.signal,reconcileOnly:true})).status,'uncertain');
  f.set('state','off');
  assert.equal((await setEnabled({...request,permissionSignal:permission.signal,reconcileOnly:true})).status,'verified');
  assert.equal(f.clicks(),clicks);
});

test('已绑定看板场次的终态人工收据拒绝同户同项目的跨场原键',async t=>{
  const f=await fixture(t);
  const id='desk-00000000-0000-4000-8000-000000000101';
  await ledger.configure({...request,id,projectIds:[request.projectId],revision:1,mode:'observe',goal:'离线核对来源'});
  assert.equal((await setEnabled({...request,sessionId:id})).status,'verified');
  assert.equal(f.receipt().dashboardSessionId,id);
  await assert.rejects(setEnabled({...request,sessionId:'desk-00000000-0000-4000-8000-000000000102'}),/不一致/u);
  assert.equal(f.clicks(),1);
});

test('系统墙钟回拨时，原页面同步点击仍受经过时间的硬截止限制',async t=>{
  const f=await fixture(t);
  f.set('clock-back');
  const result=await setEnabled(request);
  assert.equal(result.status,'skipped');
  assert.ok(f.receipt().dispatchedAt);
  assert.equal(f.clicks(),0);
});

test('重启遇到仍未交付的保留许可，在无浏览器回执时也能按原键释放',async t=>{
  const f=await fixture(t);
  const script=fileURLToPath(new URL('../skills/oceanengine-ad-control-01/scripts/single_action.py',import.meta.url));
  const args=['--key',request.key,'--account',request.accountId,'--project',request.projectId,'--field','project-switch'];
  for (const [cmd,...extra] of [
    ['prepare','--old','on','--new','off','--reason','测试重启','--anchor',request.anchor],
    ['dispatch','--observed','on','--browser-permit','00000000-0000-4000-8000-000000007014'],
  ]) execFileSync('python3',['-B',script,cmd,...args,...extra]);
  assert.ok(f.receipt().browserPermit);
  const noBrowser={useAccount:(_req,run)=>run(()=>assert.fail('恢复准备态不应启动浏览器'))};
  assert.equal((await setEnabled({...request,reconcileOnly:true},noBrowser)).status,'skipped');
  assert.equal(f.receipt().dispatchedAt,null);
  assert.equal(f.receipt().browserPermit,null);
  assert.equal(f.clicks(),0);
});

async function planCloseFixture(t) {
  const f=await fixture(t),id='desk-closing-test',accountId=request.accountId,projectId=request.projectId;
  const prev=process.env.AI_OCEAN_PLAN_SHUTDOWN;process.env.AI_OCEAN_PLAN_SHUTDOWN='1';
  t.after(()=>{if(prev===undefined)delete process.env.AI_OCEAN_PLAN_SHUTDOWN;else process.env.AI_OCEAN_PLAN_SHUTDOWN=prev;});
  const s={id,anchor:'隔离关停',goal:'验证批次许可',accountId,planId:'test-plan',planAiMember:true,timeZone:'UTC',
    projectIds:[projectId],automaticProjectIds:[],observedProjectIds:[projectId],mode:'observe',revision:1,
    allowEnable:false,allowPause:false,policyV1:{extraGrants:[]}};
  await ledger.configure(s);
  const closeGrant={closeId:'explicit-batch',accountId,projectIds:[projectId],inventoryRevision:(await ledger.inventory(s)).revision,revision:2,expiresAt:Date.now()+90000};
  await ledger.closing({...s,revision:2,closeGrant});
  const q={...request,...s,key:'batch-op',projectId,sessionId:id,source:'close',enabled:false,expected:null,revision:2,closeGrant,
    expiresAt:closeGrant.expiresAt,onBrowserCommit:()=>clicked=>{if(clicked===false)f.set('lose-next-read');}};
  return {f,q};
}
for(const reopened of [true,false])test('批次明确未点击后首次回读失败，原键恢复 '+(reopened?'仍开':'已被人工关闭'),async t=>{
  const {f,q}=await planCloseFixture(t);
  f.set('clock-back'); // stale elapsed time inside the page, after a valid grant arrived
  const first=await setEnabled(q);
  assert.equal(first.status,'uncertain',first.note);assert.equal(f.clicks(),0);
  const receipt=await ledger.inspectManaged(ledger.closeRequest(q,true));
  assert.equal(receipt.clicked,false);assert.ok(receipt.dispatchedAt);
  f.clear('lose-next-read');f.set('state',reopened?'on':'off');
  await ledger.revokeManaged({id:q.sessionId,revision:q.revision,closeId:q.closeGrant.closeId});
  const recovery={...q,reconcileOnly:true,checkAllowed:()=>false};
  const result=await setEnabled(recovery);
  assert.equal(result.status,reopened?'skipped':'unchanged',result.note);
  assert.equal((await setEnabled(recovery)).status,result.status);
  assert.equal(f.clicks(),0);
});
