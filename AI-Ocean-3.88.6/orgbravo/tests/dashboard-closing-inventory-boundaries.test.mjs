import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {browserStep,readSwitch} from '../src/dashboard/platform-page.mjs';
import {verifyStopped} from '../src/dashboard/platform.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {captureProjectReadback} from '../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';

const accountId='801', managed='000042';
const ids=(start,count,width=1)=>Array.from({length:count},(_,i)=>String(start+i).padStart(width,'0'));

function localBrowser(accountId,managed,timeZone,inventory,pageSize=500) {
  const calendar=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  const url='https://ad.oceanengine.com/ad/web/std/manage?aadvid='+accountId+'&filter=%7B%7D';
  let pageNumber=1;
  const page={
    url:async()=>url,
    reload:async()=>{pageNumber=1;},
    click:async selector=>{
      assert.match(selector,/page-turner.*next-icon/u);
      pageNumber++;
    },
    evaluate:async(fn,args)=>{
      if (fn.name==='landing') return true;
      const all=inventory.ids??[managed,...inventory.others];
      const current=all.slice((pageNumber-1)*pageSize,pageNumber*pageSize);
      if (fn.name==='inspectOrClick') {
        assert.equal(args.click,false);
        assert.ok(current.includes(args.projectId),'开关必须位于当前页');
        return {observed:false,disabled:false,clicked:false};
      }
      assert.equal(fn.name,'tableSnapshot');
      const wanted=new Set(args.readbackIds);
      const rows=current.map(id=>wanted.has(id)?{id,switchOn:false}:{id});
      const date=calendar.format(Date.now());
      return {account:accountId,url,scopeKnown:true,busy:false,pagerKnown:true,items:[],search:'',status:'不限',
        start:date,end:date,page:pageNumber,hasNext:pageNumber*pageSize<all.length,total:all.length,size:pageSize,
        updated:'12:00更新',sortKey:'[]',rows};
    },
  };
  const space={id:7,name:'离线清单页',ownership:'agent'};
  const browser={listTaskSpaces:async()=>[space],taskSpace:async()=>({
    tabs:async()=>[{url,label:'p1',openedBy:'agent'}],page:()=>page,
  })};
  return {browser,space,page};
}

function scanClock(t) {
  const start=Date.parse('2026-12-04T06:00:00Z');
  let elapsed=0;
  const advance=ms=>{elapsed+=ms;};
  t.mock.method(Date,'now',()=>start+elapsed);
  const wait=t.mock.method(timers,'setTimeout',async ms=>advance(ms));
  syncBuiltinESMExports();
  t.after(()=>{wait.mock.restore();syncBuiltinESMExports();});
  return {advance,elapsed:()=>elapsed};
}

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dashboard-closing-scope-'));
  const dashboardDirectory=join(dir,'dashboard');
  const env={CODEX_HOME:join(dir,'home'),OCEANENGINE_KNOWLEDGE_DB:join(dir,'knowledge.sqlite3'),
    AI_OCEAN_DASHBOARD_DIR:dashboardDirectory};
  for (const [key,value] of Object.entries(env)) {
    const before=process.env[key];
    process.env[key]=value;
    t.after(()=>{ if (before===undefined) delete process.env[key]; else process.env[key]=before; });
  }
  const store=openDashboard(dashboardDirectory);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const timeZone=new Date().getUTCHours()===23?'Asia/Taipei':'UTC';
  const config={accountId,anchor:'离线清单',goal:'核实本场项目关停',timeZone,intervalSec:60,
    mode:'observe',allowEnable:false,allowPause:false,projectIds:[managed]};
  const inventory={others:[]}, scopes=[];
  const {browser,space}=localBrowser(accountId,managed,timeZone,inventory);
  const platform={
    async setEnabled({projectId,source,enabled}) {
      assert.deepEqual([projectId,source,enabled],[managed,'close',false]);
      return {status:'unchanged',observed:false};
    },
    verifyStopped(input) {
      scopes.push(input.otherProjectIds);
      return verifyStopped(input,(request,run)=>run((operation,fields)=>
        browserStep(browser,{...request,...fields,operation,spaceId:space.id,spaceName:space.name})));
    },
  };
  const dashboard=new Dashboard({db:store.db,platform,ledger,ai:{}});
  const tick=()=>dashboard.browserStep(dashboard.shutdown.signal);
  async function until(condition) {
    for (let i=0;i<8 && !condition();i++) await tick();
    assert.ok(condition(),'应在这几步内完成独立回读');
  }
  async function beginClosing(others) {
    inventory.others=others;
    const {sessionId}=dashboard.start(config);
    await tick();
    dashboard.stop({sessionId,closeProjects:true});
    const session=()=>dashboard.need(sessionId);
    const blocked=()=>!!session().blocked;
    await until(blocked);
    return {session,sessionId,blocked,confirm:otherProjectIds=>dashboard.confirmOther({sessionId,otherProjectIds})};
  }
  return {dashboard,config,beginClosing,inventory,scopes,until,dir,space};
}

test('开场保持最多 100 项、每个完整 ID 最多 64 位',t=>{
  const {dashboard,config}=fixture(t);
  for (const projectIds of [ids(1,101),['1'.repeat(65)],['1','1']]) {
    assert.throws(()=>dashboard.start({...config,projectIds}),/最多 100 项/u);
  }
  const projectIds=ids(1,100,64);
  const {sessionId}=dashboard.start({...config,projectIds});
  assert.deepEqual(dashboard.need(sessionId).projectIds,projectIds);
});

test('100 与 101 项场外清单须逐项匹配当前回读，重复、缺项、替换或过期均被拒绝',async t=>{
  const f=fixture(t), first=ids(200,100,18), superseded=ids(400,101,18), latest=ids(600,101,18);
  const {session,sessionId,blocked,confirm}=await f.beginClosing(first);
  assert.deepEqual(session().unlistedProjectIds,first);
  for (const wrong of [[],first.slice(1),[...first.slice(1),first[1]],[...first.slice(1),managed],
    [...first.slice(1),'999'],[...first.slice(1),'1'.repeat(181)],[...first.slice(1),123]]) {
    assert.throws(()=>confirm(wrong),/项目清单|核对/u);
  }
  assert.deepEqual(session().unlistedProjectIds,first);
  confirm([...first].reverse());
  assert.throws(()=>confirm(first),/核对/u);
  f.inventory.others=[...first,...superseded];
  await f.until(blocked);
  assert.deepEqual(session().unlistedProjectIds,superseded);
  f.dashboard.resume({sessionId});
  assert.throws(()=>confirm(superseded),/核对/u);
  f.inventory.others=[...first,...latest];
  await f.until(blocked);
  assert.deepEqual(session().unlistedProjectIds,latest);
  assert.throws(()=>confirm(superseded),/核对/u);
  confirm(latest);
  await f.until(()=>session().status==='closed');
  assert.deepEqual(new Set(f.scopes.at(-1)),new Set([...first,...latest]));
  assert.throws(()=>confirm(latest),/核对/u);
});

test('旧的待核记录混入本场或此前已确认的 ID 时不能据此更改归属',t=>{
  const {dashboard,config}=fixture(t);
  const {sessionId}=dashboard.start(config);
  dashboard.stop({sessionId,closeProjects:true});
  const previous='000102';
  for (const otherProjectIds of [[managed],[previous]]) {
    dashboard.db.prepare('UPDATE shows SET blocked=?,unlisted=?,stop_scope=? WHERE id=?')
      .run('归属待核',JSON.stringify(otherProjectIds),JSON.stringify([previous]),sessionId);
    assert.throws(()=>dashboard.confirmOther({sessionId,otherProjectIds}),/核对/u);
    assert.deepEqual(dashboard.need(sessionId).unlistedProjectIds,otherProjectIds);
    assert.deepEqual(JSON.parse(dashboard.row(sessionId).stop_scope),[previous]);
  }
});

test('5000 个 180 位场外 ID 按批确认，跨批保留归属后由独立全量回读与真实账本结算',async t=>{
  const f=fixture(t), others=ids(1,5001,180);
  const {session,blocked,confirm}=await f.beginClosing(others);
  const batch=session().unlistedProjectIds;
  assert.equal(batch.length,5000);
  assert.ok(batch.every((id,index)=>id===others[index]));
  assert.throws(()=>confirm(others),/最多 5000 项/u);
  confirm(batch);
  await f.until(blocked);
  const last=session().unlistedProjectIds;
  assert.deepEqual(last,others.slice(5000));
  assert.throws(()=>confirm([batch[0]]),/核对/u);
  confirm(last);
  await f.until(()=>session().status==='closed');
  assert.deepEqual(f.scopes.map(scope=>scope.length),[0,5000,5001]);
  assert.ok(f.scopes.at(-1).every((id,index)=>id===others[index]));
});

test('默认浏览器适配器通过 stdin 完整传送 915 kB 清单，读回 5000 个 180 位场外 ID',async t=>{
  const {dir,space,config:{timeZone}}=fixture(t);
  const others=ids(1,5000,180);
  others[others.length-1]='9'.repeat(180);
  assert.equal(Buffer.byteLength(JSON.stringify(others)),915001);
  const lease=await openAccountSpace(accountId);
  try { await lease.save({spaceId:space.id,spaceName:space.name,retained:false}); }
  finally { await lease.release(); }

  // Run the actual program supplied to the CLI; only its task space and page are simulated.
  const cli=`#!/usr/bin/env node
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
assert.deepEqual(process.argv.slice(2),['nodejs']);
const program=readFileSync(0,'utf8');
assert.ok(Buffer.byteLength(program)>=915001);
const others=(${ids.toString()})(1,5000,180);
others[others.length-1]='9'.repeat(180);
const {browser}=(${localBrowser.toString()})(${JSON.stringify(accountId)},${JSON.stringify(managed)},${JSON.stringify(timeZone)},{others},5001);
const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
new AsyncFunction('listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace',program)(browser.listTaskSpaces,browser.taskSpace)
  .catch(error=>{console.error(error);process.exitCode=1;});
`;
  writeFileSync(join(dir,'ego-browser'),cli,{mode:0o700});
  const before=process.env.PATH;
  const python=execFileSync('python3',['-I','-c','import sys; print(sys.executable)'],{encoding:'utf8'}).trim();
  symlinkSync(python,join(dir,'python3'));
  symlinkSync(process.execPath,join(dir,'node'));
  process.env.PATH=dir;
  t.after(()=>{process.env.PATH=before;});
  const proof=await verifyStopped({accountId,timeZone,revision:1,projectIds:[managed],otherProjectIds:others});
  assert.deepEqual(proof.unlistedProjectIds,[]);
  assert.equal(proof.complete,true);
  assert.match(proof.evidence,/5001 个项目/u);
  assert.deepEqual(proof.projects,[{id:managed,switch:'off'}]);
});

test('每页 10 项可定位第 5001 行与第 5101 行的本场项目',async t=>{
  for (const [outside,inside] of [[5000,1],[5001,100]]) await t.test(`场外 ${outside} 项，场内 ${inside} 项`,async t=>{
    const clock=scanClock(t), projects=ids(1,inside,18);
    const all=[...ids(100_001,outside,18),...projects], target=projects.at(-1);
    const {page}=localBrowser(accountId,target,'UTC',{ids:all},10);
    const next=page.click;
    let turns=0;
    t.mock.method(page,'click',async(...args)=>{turns++;clock.advance(100);return next(...args);});
    const result=await readSwitch(page,{accountId,projectId:target,day:'2026-12-04'});
    assert.equal(result.observed,false);
    assert.equal(turns,Math.ceil(all.length/10)-1);
    assert.ok(clock.elapsed()>60_000 && clock.elapsed()<120_000);
  });
});

test('两遍独立核验 511 页均在各自时限内，覆盖清单与末页的 100 个本场项目',async t=>{
  const clock=scanClock(t), outside=ids(100_001,5001,18), projects=ids(1,100,18);
  const {page}=localBrowser(accountId,projects.at(-1),'UTC',{ids:[...outside,...projects]},10);
  const next=page.click, reload=page.reload, passStarts=[];
  let turns=0;
  t.mock.method(page,'reload',async()=>{passStarts.push(clock.elapsed());return reload();});
  t.mock.method(page,'click',async(...args)=>{turns++;clock.advance(100);return next(...args);});
  const proof=await captureProjectReadback(page,{accountId,timeZone:'UTC',revision:1,projectIds:projects,otherProjectIds:outside});
  assert.equal(proof.complete,true,proof.evidence);
  assert.deepEqual(proof.projects,projects.map(id=>({id,switch:'off'})));
  assert.deepEqual(proof.unlistedProjectIds,[]);
  assert.match(proof.evidence,/两次独立刷新后逐页复核 511 页、5101 个项目/u);
  assert.equal(passStarts.length,2);
  assert.equal(turns,1020);
  assert.ok(passStarts[1]<120_000 && clock.elapsed()-passStarts[1]<120_000 && clock.elapsed()>120_000);
});

test('单项目定位拒绝变动的总数、错误分页、跨页重复和超时的开关读数',async t=>{
  for (const issue of ['总数变化','末页仍可翻页','跨页重复','开关超时']) await t.test(issue,async t=>{
    const clock=scanClock(t);
    const {page}=localBrowser(accountId,managed,'UTC',{ids:['23',managed]},1);
    const read=page.evaluate, next=page.click;
    let turns=0;
    t.mock.method(page,'click',async(...args)=>{turns++;return next(...args);});
    t.mock.method(page,'evaluate',async(fn,args)=>{
      const v=await read(fn,args);
      if (issue==='开关超时' && fn.name==='inspectOrClick') clock.advance(120_000);
      if (v.page!==2) return v;
      if (issue==='总数变化') return {...v,total:3,hasNext:true};
      if (issue==='末页仍可翻页') return {...v,hasNext:true};
      if (issue==='跨页重复') return {...v,rows:[{id:'23'}]};
      return v;
    });
    await assert.rejects(readSwitch(page,{accountId,projectId:managed,day:'2026-12-04'}),/变化|稳定|120 秒/u);
    assert.equal(turns,1);
  });
});

test('第二遍切页或末页稳定读数超过本遍时限时保留未完成回读',async t=>{
  for (const late of ['切页','末次取数']) await t.test(late,async t=>{
    const clock=scanClock(t);
    const {page}=localBrowser(accountId,managed,'UTC',{ids:['23',managed]},1);
    const read=page.evaluate, next=page.click, reload=page.reload;
    let pass=0, lastPageReads=0;
    t.mock.method(page,'reload',async()=>{pass++;return reload();});
    t.mock.method(page,'click',async(...args)=>{
      if (pass===2 && late==='切页') clock.advance(120_000);
      return next(...args);
    });
    t.mock.method(page,'evaluate',async(fn,args)=>{
      const v=await read(fn,args);
      if (pass===2 && late==='末次取数' && v.page===2 && ++lastPageReads===2) clock.advance(120_000);
      return v;
    });
    const proof=await captureProjectReadback(page,{accountId,timeZone:'UTC',revision:1,projectIds:[managed],otherProjectIds:['23']});
    assert.equal(pass,2);
    assert.equal(proof.complete,false);
    assert.match(proof.evidence,/120 秒/u);
  });
});

test('浏览器一直没有响应时，页稳定等待及整遍回读均会在截止时返回',async t=>{
  for (const proof of [false,true]) for (const stalled of ['刷新','页读数']) {
    await t.test((proof?'停投证明':'项目定位')+' / '+stalled,async t=>{
      t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-04T06:00:00Z')});
      const {page}=localBrowser(accountId,managed,'UTC',{ids:[managed]},10);
      const entered=Promise.withResolvers(), pending=()=>{entered.resolve();return new Promise(()=>{});};
      const reload=page.reload, read=page.evaluate;
      let refreshed=false;
      t.mock.method(page,'reload',()=>{refreshed=true;return stalled==='刷新'?pending():reload();});
      t.mock.method(page,'evaluate',(fn,args)=>refreshed && fn.name==='tableSnapshot'?pending():read(fn,args));
      const outcome=proof
        ?captureProjectReadback(page,{accountId,timeZone:'UTC',revision:1,projectIds:[managed]})
        :readSwitch(page,{accountId,projectId:managed,day:'2026-12-04'}).catch(error=>error);
      await entered.promise;
      t.mock.timers.tick(stalled==='刷新'?120_000:8000);
      const result=await outcome;
      if (proof) assert.equal(result.complete,false);
      else assert.ok(result instanceof Error);
      assert.match(proof?result.evidence:result.message,stalled==='刷新'?/120 秒/u:/稳定/u);
    });
  }
});
