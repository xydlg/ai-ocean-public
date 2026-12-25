import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readScheduleStatus } from '../scripts/round-schedule.mjs';
import { runScheduledRounds } from '../scripts/round.mjs';
import { executeStep } from '../../oceanengine-ad-monitor-egolite/scripts/ego-step.mjs';

async function harness(t) {
  const home = await mkdtemp(join(tmpdir(),'round-schedule-'));
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async()=>{
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    await rm(home,{recursive:true,force:true});
  });
  const config = {active:true,stopping:false,accountIds:['101','202'],anchor:'测试主播',timeZone:'UTC'};
  const packets = new Map(), reads = [], released = [], options = [];
  async function state(command,id,packet) {
    if (command === 'get') return config;
    assert.equal(command,'record');
    if (packets.has(packet.roundId)) assert.deepEqual(packets.get(packet.roundId),packet);
    packets.set(packet.roundId,packet);
    return {sessionId:id,roundId:packet.roundId};
  }
  const request = {
    sessionId:'offline-session',intervalSeconds:1,pollMs:20,state,emit:()=>{},
    makeReader(opts) {
      options.push(opts);
      let account;
      return {
        async readRound({accountId}) {account=accountId;reads.push(account);return {accountId,projects:[]};},
        async releaseScheduled() {released.push(account);},
        async finish() {throw new Error('定时等待前应释放本次租约，不得交接其他空间');},
      };
    },
  };
  return {home,request,config,state,packets,reads,released,options,
    status:()=>readScheduleStatus(request.sessionId)};
}

test('同场互斥；两户锁均在轮间归还。重启跳过错过的点，关停后无需 stdin', async t=>{
  const f = await harness(t);
  let now = 100; let checkedDuplicate;
  const ctl = new AbortController();
  await runScheduledRounds({...f.request,clock:()=>now,signal:ctl.signal,emit(event) {
    if (event.type === 'round') {
      assert.deepEqual(f.released,['101','202']);
      checkedDuplicate = assert.rejects(runScheduledRounds(f.request),/已有定时采样进程/);
      ctl.abort();
    }
  }});
  await checkedDuplicate;
  assert.equal(f.status().status,'stopped');
  assert.equal(f.status().nextDueMs,1100);
  assert.equal(f.status().lastRoundId,[...f.packets.keys()][0]);
  now=10650;
  await runScheduledRounds({...f.request,clock:()=>now,emit(event) {
    if (event.type === 'round') {
      now=14650; // 模拟本轮耗时跨过多个采样点。
      f.config.stopping=true;
    }
  }});
  assert.equal(f.status().lastSlotMs,10100);
  assert.equal(f.status().nextDueMs,15100);
  assert.equal(f.status().status,'ended');
  assert.equal(f.packets.size,2);
  assert.ok(f.options.every(opts=>opts.scheduledRead && !opts.resumeControl));
});

test('验证码持久暂停，重启不打开浏览器；只向指定户和空间传一次明确交回',async t=>{
  const f = await harness(t);
  let challenged=true;
  const challengeReader = opts=>{
    const reader = f.request.makeReader(opts);
    const read = reader.readRound;
    reader.readRound=async args=>{
      if (challenged && args.accountId==='101') {
        const e = new Error('验证码');e.code='EGO_LOGIN_REQUIRED';e.spaceId=9;throw e;
      }
      return read(args);
    };
    return reader;
  };
  const options={...f.request,makeReader:challengeReader};
  assert.equal(await runScheduledRounds(options),2);
  assert.deepEqual(f.status().pauseReason,{code:'EGO_LOGIN_REQUIRED',accountId:'101',spaceId:9});
  assert.equal(f.status().lastCompleteAtMs,null);
  const count=f.options.length;
  assert.equal(await runScheduledRounds(options),2);
  assert.equal(f.options.length,count);
  await assert.rejects(runScheduledRounds({...options,resume:true,binding:{accountId:'202',spaceId:9,resumeControl:true}}),/与暂停记录一致/);
  challenged=false;
  const ctl=new AbortController();
  await runScheduledRounds({...options,resume:true,binding:{accountId:'101',spaceId:9,resumeControl:true},signal:ctl.signal,
    emit(e){if(e.type==='round' && f.packets.size>=3) ctl.abort();}});
  assert.equal(f.options.filter(opts=>opts.resumeControl).length,1);
  assert.ok(f.status().lastCompleteAtMs);
});

test('账本提交后丢失响应使用同一轮原包补记，下个采样点前不重新读取',async t=>{
  const f=await harness(t);
  await assert.rejects(runScheduledRounds({...f.request,clock:()=>100,state:async (cmd,...args)=>{
    const result=await f.state(cmd,...args);
    if(cmd==='record') throw new Error('中断');
    return result;
  }}),/中断/);
  assert.equal(f.status().status,'failed');
  const priorReads=f.reads.length;
  const ctl=new AbortController();
  await runScheduledRounds({...f.request,clock:()=>500,signal:ctl.signal,state:async(cmd,...args)=>{
    const result=await f.state(cmd,...args);
    if(cmd==='record') ctl.abort();
    return result;
  }});
  assert.equal(f.reads.length,priorReads);
  assert.equal(f.packets.size,1);
  assert.equal(f.status().lastRoundId,[...f.packets.keys()][0]);
});

test('正在读页时响应本场收场，取消后不取得下一户的页面',async t=>{
  const f=await harness(t);
  let gotAbort=false;
  await runScheduledRounds({...f.request,makeReader:()=>({
    async readRound({signal}) {
      f.config.stopping=true;
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>{gotAbort=true;reject(signal.reason);},{once:true}));
    },
  })});
  assert.equal(gotAbort,true);
  assert.equal(f.status().status,'ended');
  assert.equal(f.packets.size,0);
});

test('已保留的用户工作区在定时读取时不自动 claim 或 takeOver',async t=>{
  const f=await harness(t);
  const name='测试空间';
  for(const ownership of ['user','agentDelegatedToUser']) {
    const dir=await mkdtemp(join(f.home,'ego-'));
    const entries=[{id:9,name,ownership}];
    let acquired=false;
    const fail=async()=>{acquired=true;throw new Error('意外接管');};
    await executeStep({listTaskSpaces:async()=>entries,claimTaskSpace:fail,takeOverTaskSpace:fail,taskSpace:fail},
      {action:'read',directory:dir,spaceId:9,spaceName:name,preferredName:name,accountId:'101',
        registered:true,retained:true,scheduledRead:true});
    const result=JSON.parse(await readFile(join(dir,'result.json'),'utf8'));
    assert.equal(acquired,false);
    assert.equal(result.code,'EGO_USER_CONTROL');
  }
});

test('独立进程的同场锁在硬退出后释放，查看状态及重启均无需浏览器或标准输入', async t=>{
  const {spawn,execFileSync}=await import('node:child_process');
  const {createInterface}=await import('node:readline');
  const {once}=await import('node:events');
  const {fileURLToPath}=await import('node:url');
  const f=await harness(t);
  const moduleUrl=new URL('../scripts/round.mjs',import.meta.url);
  const code=`
    import {runScheduledRounds} from ${JSON.stringify(moduleUrl.href)};
    await runScheduledRounds({sessionId:'offline-session',intervalSeconds:60,
      state:async()=>({active:true,accountIds:['101']}),
      makeReader:()=>({readRound:async()=>{console.log('locked'); await new Promise(()=>{});}})});
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','inherit']});
  const exit=once(child,'exit');
  const lines=createInterface({input:child.stdout});
  t.after(()=>{lines.close();if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');});
  const [line]=await Promise.race([once(lines,'line'),exit.then(()=>{throw new Error('采样进程过早退出');})]);
  assert.equal(line,'locked');
  const query=()=>JSON.parse(execFileSync(process.execPath,[fileURLToPath(moduleUrl),'--session',f.request.sessionId,'--schedule-status']));
  assert.equal(query().running,true);
  await assert.rejects(runScheduledRounds(f.request),/已有定时采样进程/);
  child.kill('SIGKILL');
  await exit;
  assert.equal(query().running,false);
  f.config.active=false;
  assert.equal(await runScheduledRounds({...f.request,intervalSeconds:60}),0);
  assert.deepEqual(f.reads,[]);
  assert.equal(query().status,'ended');
});
