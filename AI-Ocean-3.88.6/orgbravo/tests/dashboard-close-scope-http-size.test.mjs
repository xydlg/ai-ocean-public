import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const orgalpha='/company/orgalpha/api';
const orgbravo='/company/orgbravo/api';
const ordinaryLimit=32*1024;
const closeScopeLimit=1024*1024;
const accountId='900000000000000001';
const projectId='100';
const wideId=index=>'1'+String(index).padStart(179,'0');

async function fixture(t,unlisted=[]) {
  const directory=await mkdtemp(join(tmpdir(),'dashboard-close-scope-http-'));
  let app;
  t.after(async()=>{
    try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
  });
  const ai={status:async()=>({connected:false,sharing:false,pending:false}),
    cachedModels:async()=>['离线模型'],close(){}};
  const ledger={
    configure(){},
    closing:s=>({revision:s.revision}),
    proof:(_s,packet)=>({platformStopVerified:packet.complete}),
  };
  const platform={
    setEnabled:()=>({status:'unchanged',observed:false}),
    verifyStopped:({accountId,revision})=>({accountId,revision,capturedAt:new Date().toISOString(),
      projects:[{id:projectId,switch:'off'}],complete:false,unlistedProjectIds:unlisted,evidence:'模拟平台全页回读'}),
  };
  const client=id=>({listReportAccounts:async()=>({advertisers:[{advertiserId:id,name:'离线账户'}]})});
  const reportClients={orgalpha:client(accountId),orgbravo:client('900000000000000002')};
  const workspace=join(directory,'companies','orgalpha');
  let sessionId;
  if (unlisted.length) {
    const store=openDashboard(workspace,{company:'orgalpha'});
    try {
      const engine=new Dashboard({db:store.db,platform,ledger,ai});
      ({sessionId}=engine.start({anchor:'本机主播',goal:'核对收场清单',mode:'observe',accountId,
        timeZone:'Asia/Shanghai',intervalSec:300,allowEnable:false,allowPause:true,projectIds:[projectId]}));
      engine.stop({sessionId,closeProjects:true});
      for (let step=0;step<8 && !engine.need(sessionId).blocked;step++) await engine.browserStep(engine.shutdown.signal);
      assert.deepEqual(engine.need(sessionId).unlistedProjectIds,unlisted);
    } finally {store.close();}
  }
  app=await serve({port:0,directory,ai,platform,ledger,reportClients,worker:false,includeHistory:false});
  async function get(path) {
    const res=await fetch(app.url+path);
    assert.equal(res.status,200,path);
    return res.json();
  }
  async function post(path,csrf,raw,expected=200,headers={}) {
    const res=await fetch(app.url+path,{method:'POST',body:raw,
      ...(typeof raw!=='string' && {duplex:'half'}),
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,...headers}});
    const result=await res.json();
    assert.equal(res.status,expected,path+' '+JSON.stringify(result));
    return result;
  }
  return {get,post,workspace,sessionId};
}

function padded(json,bytes) {
  return json+' '.repeat(bytes-Buffer.byteLength(json));
}
async function* chunked(json) {
  const buffer=Buffer.from(json);
  for (let at=0;at<buffer.length;at+=16*1024) yield buffer.subarray(at,at+16*1024);
}

test('公司收场接口可确认 5000 个 180 位 ID，跨公司、无同源授权和超出项数的提交均不生效',async t=>{
  const ids=Array.from({length:5000},(_,index)=>wideId(index));
  const {get,post,workspace,sessionId}=await fixture(t,ids);
  const path=orgalpha+'/close-scope';
  const {csrf}=await get(orgalpha+'/settings');
  const {csrf:foreignCsrf}=await get(orgbravo+'/settings');
  const input={sessionId,otherProjectIds:ids};
  const body=JSON.stringify(input);
  assert.ok(Buffer.byteLength(body)>ordinaryLimit && Buffer.byteLength(body)<closeScopeLimit);
  await post(path,foreignCsrf,body,403);
  await post(path,csrf,body,403,{Origin:'https://example.invalid'});
  await post(path,csrf,JSON.stringify({...input,company:'orgbravo'}),403);
  await post(orgbravo+'/close-scope',foreignCsrf,body,404);
  await post(path,csrf,JSON.stringify({sessionId,otherProjectIds:[...ids,wideId(5000)]}),400);

  await post(path,csrf,chunked(padded(body,closeScopeLimit+1)),413);
  const pending=(await get(orgalpha+'/state?sessionId='+sessionId)).session;
  assert.equal(pending.status,'closing');
  assert.ok(pending.blocked);
  assert.deepEqual(pending.unlistedProjectIds,ids);

  assert.deepEqual(await post(path,csrf,chunked(padded(body,closeScopeLimit))),{ok:true});
  const db=new DatabaseSync(join(workspace,'dashboard.sqlite3'),{readOnly:true});
  try {
    const row=db.prepare('SELECT blocked,unlisted,stop_scope FROM shows WHERE id=?').get(sessionId);
    assert.equal(row.blocked,null);
    assert.deepEqual(JSON.parse(row.unlisted),[]);
    assert.deepEqual(JSON.parse(row.stop_scope),ids);
  } finally {db.close();}
});

test('5000 个 64 位数字 ID 可按页面使用的紧凑 JSON 提交',async t=>{
  const ids=Array.from({length:5000},(_,index)=>String(index+1).padStart(64,'0'));
  const {get,post,sessionId}=await fixture(t,ids);
  const {csrf}=await get(orgalpha+'/state');
  const body=JSON.stringify({sessionId,otherProjectIds:ids});
  assert.ok(Buffer.byteLength(body)>ordinaryLimit);
  assert.deepEqual(await post(orgalpha+'/close-scope',csrf,body),{ok:true});
  assert.deepEqual((await get(orgalpha+'/state')).session.unlistedProjectIds,[]);
});

test('共享设置、公司常规与近似收场路径保留 32 KiB 上限',async t=>{
  const {get,post}=await fixture(t);
  const {csrf:shared}=await get('/api/settings');
  const {csrf:company}=await get(orgalpha+'/state');
  const exact=padded(JSON.stringify({model:'离线模型'}),ordinaryLimit);
  assert.deepEqual(await post('/api/settings',shared,exact),{ok:true});
  assert.deepEqual(await post(orgalpha+'/settings',company,exact),{ok:true});
  const tooLarge=exact+' ';
  for (const [path,csrf] of [
    ['/api/settings',shared],[orgalpha+'/settings',company],[orgalpha+'/stop',company],
    [orgalpha+'/close-scope/',company],[orgalpha+'/close-scope-extra',company],
  ]) await post(path,csrf,tooLarge,413);
  await post(orgalpha+'/mode',company,chunked(tooLarge),413);
  await post('/api/close-scope',shared,tooLarge,404);
});
