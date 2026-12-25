import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startCenter} from '../src/orgalpha/server.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {demoAccounts,demoAnchorLabels,startDemoSources} from '../scripts/orgalpha-demo-data.mjs';

test('两台设备通过本机 HTTP 和中心持久化订单策略，验证归档、权限和只读限制', async t => {
  const dir = await mkdtemp(join(tmpdir(),'orgalpha-e2e-'));
  const accountIds = demoAccounts.map(a=>a.accountId);
  const tokens = [0,1].map(()=>randomBytes(32).toString('base64url'));
  const devices = tokens.map((token,i)=>({id:'reader-'+i,tokenHash:createHash('sha256').update(token).digest('hex'),
    accountIds: i ? accountIds.slice(0,1) : accountIds}));
  const now = () => Date.UTC(2026,11,17,6,30)+Math.round(performance.now());
  const sources = await startDemoSources({now,openedAt:now()-1800000,standalone:true});
  const settings = {directory:join(dir,'center'), devices, adminDeviceIds:[devices[0].id], adScope:'account',
    collectionAccountIds:accountIds,anchorLabels:demoAnchorLabels,now,ocean:sources.ocean,orders:null,intervalMs:60000};
  const close = [sources];
  t.after(async()=>{ for(const service of close.reverse()) await service.close();await rm(dir,{recursive:true,force:true}); });
  let center = await startCenter(settings);
  close.push(center);
  await center.center.tick();
  center.center.watch(devices[0].id,accountIds,accountIds);
  await center.center.tick();
  const urls = [];
  for(const [i,token] of tokens.entries()){
    const client=await startClient({directory:join(dir,devices[i].id),port:0,centerUrl:center.url,token,now,gptSource:'local'});
    close.push(client);urls.push(client.url);
  }
  const api=async(i,path,body,status=200)=>{
    const response=await fetch(urls[i]+'/api/'+path,body?{method:'POST',headers:{Origin:urls[i],'X-Orgalpha':'2.0','Content-Type':'application/json'},body:JSON.stringify(body)}:{});
    const data=await response.json();assert.equal(response.status,status,data.error||path);return data;
  };
  const action='order-settings';
  assert.equal((await api(0,action)).canEdit,true);
  assert.equal((await api(1,action)).canEdit,false);
  const state=await api(0,'state');
  assert.deepEqual(state.controlAccountIds,[]);
  const living=r=>r.rooms.find(a=>a.status==='LIVING');
  assert.equal(living(state).orderAnalysis.mode,'auto');
  assert.equal(living(state).orderAnalysis.source,'ad');
  assert.equal(living(state).orderCount,null);
  const member=await api(1,'state');
  assert.equal(living(member).orderAnalysis.source,'none');
  const day=beijingDay(now());
  assert.equal((await api(0,'archive',{day})).rows.at(0).orderAnalysis.source,'ad');
  assert.deepEqual((await api(1,'archive',{day})).rows,[]);
  const dto={mode:'crm',targetCount:36,targetCostFen:1800};
  await api(1,action,dto,403);
  await api(0,action,{...dto,targetCount:-1},400);
  await api(0,action,dto);
  assert.equal(living(await api(0,'state')).orderAnalysis.source,'none');
  await api(0,action,{...dto,mode:'ad'});
  assert.equal(living(await api(0,'state')).orderAnalysis.targetCostFen,1800);
  await api(0,'control',{action:'commit'},403);
  const result=await fetch(center.url+'/api/control',{method:'POST',headers:{Authorization:'Bearer '+tokens[0],'Content-Type':'application/json'},body:JSON.stringify({action:'commit'})});
  assert.equal(result.status,403);
  while(close.length>1) await close.pop().close();
  center=await startCenter(settings);close.push(center);
  assert.deepEqual(center.center.settings.read(),{...dto,mode:'ad',adScope:'account'});
});
