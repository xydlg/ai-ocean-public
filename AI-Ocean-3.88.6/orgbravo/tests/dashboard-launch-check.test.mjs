import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {promisify} from 'node:util';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const run=promisify(execFile);
const check=fileURLToPath(new URL('../scripts/dashboard-launch-check.mjs',import.meta.url));
const previous={application:'AI-Ocean Dashboard',dualSourceSessions:true,aiModeSwitching:true,
  livePlanAiModes:true,managedDeliveryM1:true,managedDeliveryFull:true,attributedCostGate:true};
const current={...previous,sharedEvidenceDeadline:true};

async function probe(port,wait=false) {
  try {
    const result=await run(process.execPath,[check,String(port),...(wait?['--wait']:[])],{timeout:12_000});
    return {code:0,stderr:result.stderr};
  } catch (error) {
    if (typeof error.code!=='number') throw error;
    return {code:error.code,stderr:error.stderr};
  }
}

test('启动检查按 JSON 能力重用新版，旧后台及其他占用者均不会报告端口可启动',async t=>{
  let code=200,body='',requests=0;
  const service=createServer((req,res)=>{
    assert.equal(req.method,'GET');
    assert.equal(req.url,'/api/health');
    requests++;
    res.writeHead(code);
    res.end(body);
  });
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  t.after(()=>{if(service.listening) return new Promise(resolve=>service.close(resolve));});
  const {port}=service.address();
  body=JSON.stringify({...current,extra:'未来兼容字段'},null,2);
  assert.equal((await probe(port)).code,0);
  for (const capability of ['dualSourceSessions','aiModeSwitching','livePlanAiModes',
    'managedDeliveryM1','managedDeliveryFull','attributedCostGate','sharedEvidenceDeadline']) {
    for (const flag of [undefined,false,'true']) {
      body=JSON.stringify({...current,[capability]:flag});
      const result=await probe(port);
      assert.equal(result.code,1);
      assert.match(result.stderr,/旧版.*正常退出旧后台/u);
    }
  }
  for (const [status,data] of [[200,'{'],[200,'x'.repeat(10_000)],[200,'{"another":"application"}'],
    [503,JSON.stringify(current)]]) {
    code=status;body=data;
    const result=await probe(port);
    assert.equal(result.code,1);
    assert.match(result.stderr,/端口.*已在使用/u);
  }
  assert.equal(requests,26);
  await new Promise(resolve=>service.close(resolve));
  assert.equal((await probe(port)).code,3);
});

test('健康请求超时的监听者占用端口，启动等待中出现旧后台则立即提示',async t=>{
  let reply=false;
  const service=createServer((req,res)=>{
    assert.equal(req.url,'/api/health');
    if (reply) res.end(JSON.stringify(previous));
  });
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  t.after(()=>new Promise(resolve=>{service.closeAllConnections();service.close(resolve);}));
  const {port}=service.address();
  assert.equal((await probe(port)).code,1);
  await new Promise(resolve=>service.close(resolve));
  const waiting=probe(port,true);
  reply=true;
  service.listen(port,'127.0.0.1');
  const result=await waiting;
  assert.equal(result.code,1);
  assert.match(result.stderr,/旧版/u);
  assert.equal(service.listening,true);
});
