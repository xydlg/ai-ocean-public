import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {syncLiveKnowledge} from '../scripts/session-knowledge-bridge.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {evidencePage} from '../src/knowledge/library.mjs';
import {openStore} from '../src/runtime/store.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const program=join(root,'skills/oceanengine-ad-control-01/scripts/single_action.py');
const accountId='00101',projectId='00202',anchor='收据测试',goal='核实本场付费';
const session=(id,account=accountId)=>({id,accountId:account,anchor,goal,projectIds:[projectId],timeZone:'UTC',
  mode:'observe',revision:1,allowEnable:false,allowPause:false});
const request=(key,sid,extra={})=>({key,accountId,projectId,sessionId:sid,anchor,source:'manual',
  expected:false,enabled:true,checkAllowed:()=>true,...extra});

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'manual-knowledge-'));
  const paths={CODEX_HOME:directory,OCEANENGINE_KNOWLEDGE_DB:join(directory,'knowledge.db'),
    OCEANENGINE_PROJECT_DIR:root,AI_OCEAN_DASHBOARD_DIR:join(directory,'dashboard')};
  const before=Object.fromEntries(Object.keys(paths).map(name=>[name,process.env[name]]));
  Object.assign(process.env,paths);
  t.after(()=>{
    for (const [name,value] of Object.entries(before)) {
      if (value===undefined) delete process.env[name]; else process.env[name]=value;
    }
    rmSync(directory,{recursive:true,force:true});
  });
  const sourcePath=join(directory,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3'), storePath=paths.OCEANENGINE_KNOWLEDGE_DB;
  const query=(path,fn)=>{
    const db=new DatabaseSync(path,{readOnly:true});
    try {return fn(db);} finally {db.close();}
  };
  return {
    source:fn=>query(sourcePath,fn),
    page(id,filters={}) {
      const db=openStore(storePath,{readOnly:true});
      try {return evidencePage(db,{sessionId:'live-'+id,kind:'live-actions',...filters});} finally {db.close();}
    },
    sync:ledgerId=>syncLiveKnowledge({sourcePath,storePath,ledgerId,dashboardDirectory:paths.AI_OCEAN_DASHBOARD_DIR}),
    single(args) {
      return JSON.parse(execFileSync('python3',['-B',program,...args],{encoding:'utf8',timeout:15_000}));
    },
  };
}

function page(initial) {
  let state=initial;
  const events=[];
  return {events,useAccount:async(_request,run)=>run(async(op,{expected})=>{
    events.push(op);
    if (op==='read') return {observed:state,disabled:false};
    assert.equal(op,'click');
    assert.equal(state,expected);
    state=!state;
    return {clicked:true};
  })};
}

test('看板人工单笔保留独立父行、原键和归属；无关联与错户错场不得混入下场事实',async t=>{
  const f=fixture(t), a=session('desk-origin-A'), b=session('desk-origin-B'), c=session('desk-origin-C','00999');
  const key='manual-distinct-key', once='control-once-'+createHash('sha256').update(key).digest('hex');
  await ledger.configure(a);
  const ui=page(false);
  const manual=request(key,a.id);
  assert.equal((await setEnabled(manual,ui)).status,'verified');
  assert.equal((await setEnabled(manual,ui)).status,'verified');
  assert.deepEqual(ui.events,['read','click','read']);
  const receipt=f.single(['inspect','--key',key]).receipt;
  assert.deepEqual([receipt.sessionId,receipt.dashboardSessionId,receipt.status,receipt.observed],[once,a.id,'verified','on']);
  assert.equal(f.source(db=>db.prepare('SELECT count(*) AS n FROM action_scope WHERE sessionId IN (?,?)').get(once,a.id).n),0);

  const unrelated=request('manual-unrelated',undefined,{expected:true,enabled:false});
  assert.equal((await setEnabled(unrelated,ui)).status,'verified');
  const badUI=page(false);
  for (const [suffix,fields] of [['account',{accountId:'999'}],['project',{projectId:'222'}],['scene',{sessionId:b.id}],['anchor',{anchor:'另一主播'}]]) {
    const invalid=request('manual-invalid-'+suffix,a.id,fields);
    assert.notEqual((await setEnabled(invalid,badUI)).status,'verified');
    assert.equal(f.source(db=>db.prepare('SELECT count(*) AS n FROM actions WHERE actionKey=?').get(invalid.key).n),0);
  }
  assert.equal(badUI.events.includes('click'),false);
  const ended=(await ledger.end(a,false)).knowledge;
  assert.equal(ended.status,'reviewed');
  assert.deepEqual(ended.summary.liveLedger.actionsByStatus,{verified:1});
  assert.deepEqual(f.sync(a.id),ended);
  const row=f.page(a.id).rows[0];
  assert.deepEqual([row.actionKey,row.sessionId,row.dashboardSessionId,row.authorizationSource,row.status,row.observed],
    [key,once,a.id,'manual','verified','on']);
  assert.equal('browserPermit' in row,false);
  assert.equal(f.page(a.id,{actionKey:unrelated.key}).rows.length,0);
  const ref=ended.lessons.find(lesson=>lesson.topic==='live_action').evidence[0];
  assert.deepEqual(ref,{kind:'live-actions',actionKey:key,receiptSessionId:once});
  assert.deepEqual(f.page(a.id,{actionKey:ref.actionKey,receiptSessionId:ref.receiptSessionId}).rows,[row]);

  const opening=(await ledger.configure(b)).knowledge;
  assert.ok(opening.references.some(ref=>ref.sessionId==='live-'+a.id && ref.revision===ended.revision));
  await assert.rejects(setEnabled(request(key,b.id),badUI),/不一致|归属/u);
  assert.equal((await ledger.end(b,false)).knowledge.summary.liveLedger.actionCount,0);
  assert.deepEqual((await ledger.configure(c)).knowledge.references,[]);
  assert.equal((await ledger.end(c,false)).knowledge.summary.liveLedger.actionCount,0);
});

test('同一操作键的场次收据与手动单笔能分别回查、翻页与重放',async t=>{
  const f=fixture(t), s=session('desk-two-parents'),key='same-request-key',ui=page(false);
  await ledger.configure(s);
  assert.equal((await setEnabled(request(key,s.id),ui)).status,'verified');
  await ledger.closing(s);
  assert.equal((await setEnabled(request(key,s.id,{source:'close',expected:true,enabled:false}),ui)).status,'verified');
  const review=(await ledger.end(s,false)).knowledge;
  assert.deepEqual(review.summary.liveLedger.actionsByStatus,{verified:2});
  const first=f.page(s.id,{actionKey:key,limit:1}),second=f.page(s.id,{actionKey:key,limit:1,cursor:first.nextCursor});
  assert.deepEqual([first.rows[0].actionKey,second.rows[0].actionKey],[key,key]);
  assert.notEqual(first.rows[0].sessionId,second.rows[0].sessionId);
  assert.equal(second.nextCursor,null);
  for (const receipt of [first.rows[0],second.rows[0]]) {
    assert.deepEqual(f.page(s.id,{actionKey:key,receiptSessionId:receipt.sessionId}).rows,[receipt]);
  }
  assert.deepEqual(f.sync(s.id),review);
});
