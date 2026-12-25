import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {probeDashboardHealth} from '../scripts/dashboard-launch-check.mjs';
import {renderLaunchAgent,runWatchdogSample} from '../scripts/dashboard-watchdog.mjs';

const exec=promisify(execFile);
const script=fileURLToPath(new URL('../scripts/dashboard-watchdog.mjs',import.meta.url));
const previous={application:'AI-Ocean Dashboard',dualSourceSessions:true,
  aiModeSwitching:true,livePlanAiModes:true,managedDeliveryM1:true,managedDeliveryFull:true,attributedCostGate:true};
const current=JSON.stringify({...previous,sharedEvidenceDeadline:true});
const old=JSON.stringify(previous);

function fixture(t) {
  const requests=[];
  let reply=response=>response.end(current);
  const service=createServer((request,response)=>{
    requests.push([request.method,request.url]);
    reply(response);
  });
  async function stop() {
    if (!service.listening) return;
    const closed=new Promise((resolve,reject)=>service.close(error=>error?reject(error):resolve()));
    service.closeAllConnections();
    await closed;
  }
  t.after(stop);
  return {
    requests,stop,
    reply: handler=>{reply=handler;},
    async start(port=0) {
      await new Promise((resolve,reject)=>{
        service.once('error',reject);
        service.listen(port,'127.0.0.1',()=>{
          service.off('error',reject);
          resolve();
        });
      });
      return service.address().port;
    }
  };
}

async function scratch(t) {
  const directory=await mkdtemp(join(tmpdir(),'dashboard-watchdog-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return directory;
}

async function cli(args,env=process.env) {
  try {
    return {code:0,...await exec(process.execPath,[script,...args],{env,timeout:5000})};
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return {code:error.code,stdout:error.stdout,stderr:error.stderr};
  }
}

async function parsePlist(xml) {
  const {stdout}=await exec('python3',['-ISB','-c',
    'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.argv[1].encode())))',xml]);
  return JSON.parse(stdout);
}

test('健康探测只读本机接口并识别当前版、旧版、其他服务和超时',async t=>{
  const server=fixture(t);
  const port=await server.start();
  assert.deepEqual(await probeDashboardHealth(port),{status:'ready'});
  for (const [body,status] of [
    [old,'old'],['{"application":"different","example":"private"}','wrong-service'],
    ['{','invalid-response'],['x'.repeat(8193),'invalid-response']
  ]) {
    server.reply(response=>response.end(body));
    assert.deepEqual(await probeDashboardHealth(port),{status});
  }
  server.reply(response=>{response.writeHead(302,{Location:'/other'});response.end(current);});
  assert.deepEqual(await probeDashboardHealth(port),{status:'http-error',httpStatus:302});
  server.reply(response=>{response.writeHead(503);response.end(current);});
  assert.deepEqual(await probeDashboardHealth(port),{status:'http-error',httpStatus:503});
  server.reply(response=>response.write('{'));
  assert.deepEqual(await probeDashboardHealth(port),{status:'timeout'});
  await server.stop();
  assert.deepEqual(await probeDashboardHealth(port),{status:'free'});
  assert.deepEqual(server.requests,Array.from({length:8},()=>['GET','/api/health']));
});

test('分次启动的采样在连续停机后只告警一次，健康恢复清零并允许下一轮告警',async t=>{
  const stateDirectory=await scratch(t);
  const server=fixture(t);
  const port=await server.start();
  const portArgs=['--port',String(port)];
  const tick=async()=>{
    const result=await cli(['tick',...portArgs,'--state-dir',stateDirectory]);
    assert.equal(result.code,0,result.stderr);
    assert.equal(result.stderr,'');
    return result.stdout;
  };
  const stateFile=join(stateDirectory,'state.json');
  const healthy=await cli(['check',...portArgs]);
  assert.equal(healthy.code,0);
  assert.match(healthy.stdout,/健康检查通过/u);
  await assert.rejects(readFile(stateFile),{code:'ENOENT'});
  assert.equal(await tick(),'');

  await server.stop();
  assert.equal(await tick(),'');
  assert.equal(await tick(),'');
  const down=await cli(['check',...portArgs]);
  assert.equal(down.code,1);
  assert.match(down.stdout,/连接被拒绝/u);
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')),{port,failures:2});
  assert.match(await tick(),/连续 3 次失败.*端口没有监听者/u);
  assert.equal(await tick(),'');

  server.reply(response=>response.end(old));
  await server.start(port);
  assert.equal(await tick(),'');
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')),{port,failures:3});
  server.reply(response=>response.end(current));
  assert.match(await tick(),/健康检查已恢复/u);
  assert.equal(await tick(),'');
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')),{port,failures:0});

  server.reply(response=>response.end('{"application":"another service"}'));
  assert.equal(await tick(),'');
  assert.equal(await tick(),'');
  assert.match(await tick(),/连续 3 次失败.*应用标识.*不符/u);
});

test('仅持久化的状态转换调用通知夹具，通知失败不重复告警，端口切换重新计数',async t=>{
  const stateDirectory=await scratch(t);
  const stateFile=join(stateDirectory,'state.json');
  await writeFile(stateFile,'{ partial');
  const server=fixture(t);
  const port=await server.start();
  const otherServer=fixture(t);
  const otherPort=await otherServer.start();
  server.reply(response=>{response.writeHead(503);response.end('private response fixture');});
  const notifications=[],events=[],errors=[],persistedFailures=[];
  const options={port,stateDirectory,log:message=>events.push(message),warn:message=>errors.push(message),
    notify:async message=>{
      notifications.push(message);
      persistedFailures.push(JSON.parse(await readFile(stateFile,'utf8')).failures);
      if (notifications.length===1) throw new Error('synthetic notifier error');
    }};
  await runWatchdogSample(options);
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')),{port,failures:1});
  await runWatchdogSample(options);
  await runWatchdogSample(options);
  await runWatchdogSample(options);
  assert.equal(notifications.length,1);
  assert.match(notifications[0],/HTTP 503/u);
  assert.doesNotMatch(notifications[0],/private response fixture/u);
  assert.equal(events.length,1);
  assert.equal(errors.length,1);
  assert.match(errors[0],/通知命令执行失败/u);

  server.reply(response=>response.end(current));
  await runWatchdogSample(options);
  assert.equal(notifications.length,2);
  assert.match(notifications[1],/已恢复/u);
  assert.deepEqual(persistedFailures,[3,0]);
  assert.equal(events.length,2);
  assert.equal(errors.length,1);

  await writeFile(stateFile,JSON.stringify({port,failures:3}));
  otherServer.reply(response=>response.end(old));
  await runWatchdogSample({...options,port:otherPort});
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')),{port:otherPort,failures:1});
  otherServer.reply(response=>response.end(current));
  await runWatchdogSample({...options,port:otherPort});
  assert.equal(events.length,2);
  assert.equal(notifications.length,2);
});

test('LaunchAgent 预览使用单一标签和绝对路径，支持特殊字符、端口优先级和通知选项',async()=>{
  const stateDirectory='/private/tmp/看板 & <状态> "甲"';
  const nodePath='/private/tmp/Node 24 & Tools/node';
  const scriptPath="/private/tmp/投放 '看板'/dashboard-watchdog.mjs";
  const config=await parsePlist(renderLaunchAgent({port:65535,notify:true,nodePath,scriptPath,stateDirectory}));
  assert.deepEqual(config,{
    Label:'com.ai-ocean.dashboard-watchdog',
    ProgramArguments:[nodePath,scriptPath,'tick','--port','65535','--state-dir',stateDirectory,'--notify'],
    LimitLoadToSessionType:'Aqua',RunAtLoad:true,StartInterval:30,Umask:63,
    StandardOutPath:join(stateDirectory,'events.log'),StandardErrorPath:join(stateDirectory,'errors.log')
  });
  const env={...process.env};
  delete env.AI_OCEAN_PORT;
  const defaults=await cli(['preview'],env);
  assert.equal(defaults.code,0,defaults.stderr);
  const defaultConfig=await parsePlist(defaults.stdout);
  assert.deepEqual(defaultConfig.ProgramArguments,[process.execPath,script,'tick','--port','4317','--state-dir',
    join(homedir(),'Library','Application Support','AI-Ocean','dashboard-watchdog')]);
  const configured=await cli(['preview'],{...env,AI_OCEAN_PORT:'4318'});
  assert.equal((await parsePlist(configured.stdout)).ProgramArguments[4],'4318');
  const explicit=await cli(['preview','--port','4319','--notify'],{...env,AI_OCEAN_PORT:'invalid'});
  assert.equal(explicit.code,0,explicit.stderr);
  const explicitConfig=await parsePlist(explicit.stdout);
  assert.equal(explicitConfig.ProgramArguments[4],'4319');
  assert.equal(explicitConfig.ProgramArguments.at(-1),'--notify');
  for (const invalid of ['0','65536','0x10','1.5','']) {
    const result=await cli(['preview','--port',invalid],env);
    assert.equal(result.code,2);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/端口应为 1 至 65535/u);
  }
});
