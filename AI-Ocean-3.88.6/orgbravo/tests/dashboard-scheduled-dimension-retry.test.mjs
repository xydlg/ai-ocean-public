import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {basicReportTopics} from '../src/observation/api-daily.mjs';

const minute=60_000, start=Date.parse('2026-12-04T01:00:00Z');
const ids=['11','22'], editions=['standard','marketing'], levels=['daily','ad','material'];
const totals={spendFen:100,impressions:40,clicks:4,conversions:1};
const httpError=(status,message,options={})=>Object.assign(new Error(message),{status,...options});

function fixture(t,{edition:badEdition,level:badLevel,page:badPage}) {
  const directory=mkdtempSync(join(tmpdir(),'scheduled-dimension-retry-'));
  const f={now:start,calls:[],allowed:new Set(ids),unsupported:true};
  const bad=call=>call.id===ids[0] && call.edition===badEdition && call.level===badLevel;
  function request(id,edition,level,page=1) {
    const call={id,edition,level,page,at:f.now};
    f.calls.push(call);
    f.onRequest?.(call);
    if (f.unsupported && bad(call) && page===badPage) throw httpError(422,'模拟维度暂不支持');
  }
  const client={
    readReportRange(id,date,_to,{edition}) {
      request(id,edition,'daily');
      const measured={...totals,spendFen:100+Math.floor((f.now-start)/minute)};
      return {days:[{date,...measured}],totals:measured,dataTopic:basicReportTopics[edition]};
    },
    readReportDetails({advertiserId:id,edition,level,page}) {
      request(id,edition,level,page);
      const total=bad({id,edition,level}) && badPage===2?21:1;
      const offset=(page-1)*20;
      const rows=Array.from({length:Math.min(20,total-offset)},(_,i)=>({id:String(1000+offset+i),...totals}));
      const idField=level==='material'?'material_id':edition==='standard'?'cdp_project_id':'cdp_promotion_id';
      const dataTopic=level==='ad'?basicReportTopics[edition]:edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA';
      return {dataTopic,idField,idLabel:'编号',sortField:idField,page,pageSize:20,total,rows};
    },
  };
  function open() {
    f.store=openDashboard(directory,{company:'orgbravo'});
    f.scheduler=planCapture(f.store.db,client,accounts=>{
      if (accounts.some(id=>!f.allowed.has(id))) throw httpError(403,'模拟目录已确认移除此户',{code:'ACCOUNT_NOT_AUTHORIZED'});
    },()=>f.now);
  }
  async function close() {
    await f.scheduler.close();
    f.store.close();
  }
  open();
  t.after(async()=>{try {await close();} finally {rmSync(directory,{recursive:true,force:true});}});
  const plan=savePlan(f.store.db,{id:randomUUID(),anchor:'模拟主播',douyinId:'local',accountIds:ids,
    startsAt:new Date(start).toISOString(),endsAt:new Date(start+3*60*minute).toISOString()});
  f.reopen=async()=>{await close();open();};
  f.tick=async at=>{
    f.now=at;
    const before=f.calls.length;
    await f.scheduler.tick();
    return f.calls.slice(before);
  };
  f.accounts=()=>f.scheduler.enrich([plan])[0].scheduledCapture.accounts;
  f.bad=bad;
  return f;
}

for (const scenario of [{label:'智擎版素材首页',edition:'standard',level:'material',page:1},
  {label:'标准版广告第二页',edition:'marketing',level:'ad',page:2}]) {
  test(`${scenario.label}持续 422 仅退避该户该维度，恢复后按分钟读取`,async t=>{
    const f=fixture(t,scenario), failedRounds=[];
    let recovered=false;
    for (let round=0;round<120;round++) {
      if (round===1) await f.reopen();
      const calls=await f.tick(start+round*minute);
      for (const id of ids) for (const edition of editions) for (const level of levels) {
        if (f.bad({id,edition,level})) continue;
        const firstPages=calls.filter(c=>c.id===id && c.edition===edition && c.level===level && c.page===1);
        assert.equal(firstPages.length,1,`第 ${round} 分钟 ${id}/${edition}/${level} 应读取一次`);
      }
      const [affected,healthy]=f.accounts();
      assert.equal(healthy.status,'ok');
      assert.equal(affected.editionReports[scenario.edition].totals.spendFen,100+round);
      assert.equal(affected.editionMetrics[scenario.edition].spendRateFenPerMinute,round===0?null:1);
      const attempted=calls.filter(f.bad);
      if (f.unsupported) {
        assert.equal(affected.status,'partial');
        assert.equal(affected.editionReports[scenario.edition].status,'partial');
        if (round===1) assert.deepEqual(attempted,[],'重启后退避期间不重读第一页');
        if (attempted.length) {
          assert.equal(attempted.at(-1).page,scenario.page);
          if (failedRounds.length) assert.ok(round-failedRounds.at(-1)>1,'持续失败的明细不应每分钟重试');
          failedRounds.push(round);
          if (failedRounds.length===3) f.unsupported=false;
        }
      } else if (attempted.length) {
        assert.equal(affected.status,'ok');
        assert.equal(affected.editionReports[scenario.edition].apiReports[scenario.level].complete,true);
        const next=await f.tick(f.now+minute);
        assert.ok(next.some(call=>f.bad(call) && call.page===scenario.page),'成功后下分钟应正常读取该维度');
        recovered=true;
        break;
      }
    }
    assert.equal(failedRounds[0],0);
    assert.equal(failedRounds.length,3);
    assert.ok(recovered,'失败维度在排期内重新探测并恢复');
  });
}

test('单维度退避期间其他维度的 429 仍覆盖整家公司，窗口结束后先复核账户授权',async t=>{
  const f=fixture(t,{edition:'marketing',level:'material',page:1});
  await f.tick(start);
  const limitedAt=start+minute, retryAfter=310;
  let limited=false;
  f.onRequest=call=>{
    if (call.id==='11' && call.edition==='standard' && call.level==='daily') {
      limited=true;
      throw httpError(429,'模拟公司限频',{retryAfter});
    }
  };
  await f.tick(limitedAt);
  assert.ok(limited,'单维度退避时健康日报应仍按时发出请求');
  const resume=limitedAt+retryAfter*1000;
  assert.ok(f.accounts().every(row=>row.nextAt>=resume));
  await f.reopen();
  f.onRequest=null;
  f.allowed.delete('11');
  assert.deepEqual(await f.tick(resume-1),[]);
  const resumed=await f.tick(resume);
  assert.ok(resumed.length>0 && resumed.every(call=>call.id==='22'),'窗口内撤权的账户不能再发出报表请求');
  const [revoked,active]=f.accounts();
  assert.equal(revoked.status,'forbidden');
  assert.equal(revoked.nextAt,null);
  assert.deepEqual(revoked.editionReports,{});
  assert.equal(active.status,'ok');
  f.allowed.add('11');
  await f.reopen();
  const later=await f.tick(resume+30*minute);
  assert.ok(later.length>0 && later.every(call=>call.id==='22'));
  assert.equal(f.accounts()[0].status,'forbidden');
});

test('同轮广告 422 后素材触发短 429，限频到期仍保留广告自身的退避',async t=>{
  const f=fixture(t,{edition:'marketing',level:'ad',page:1});
  f.onRequest=({id,edition,level})=>{
    if (id==='11' && edition==='marketing' && level==='material') throw httpError(429,'模拟短限频',{retryAfter:30});
  };
  const first=await f.tick(start);
  assert.ok(first.some(f.bad));
  assert.ok(first.some(c=>c.id==='11' && c.edition==='marketing' && c.level==='material'));
  f.onRequest=null;
  assert.deepEqual(await f.tick(start+29_999),[]);
  const next=await f.tick(start+minute);
  assert.ok(next.some(c=>c.id==='11' && c.level==='daily'),'未限频的日报应恢复');
  assert.ok(next.some(c=>c.id==='11' && c.edition==='marketing' && c.level==='material'),'收到 429 的维度应恢复');
  assert.deepEqual(next.filter(f.bad),[],'刚失败的广告维度还有自己的退避时间');
});
