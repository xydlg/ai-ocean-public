import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {projectReadDelay, projectReadQuotas, quotaHints, staggerRead} from '../api/control-read.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';
import {createOrgalphaReadThrottle} from '../gateway/src/orgalpha/ocean-transport.mjs';
import {oceanPaths} from '../gateway/src/orgalpha/ocean-data.mjs';

const runtime = await loadRuntime();
const readers = [
  ['orgbravo', runtime.oceanPaths, runtime.createOrgbravoReadThrottle],
  ['orgalpha', oceanPaths, createOrgalphaReadThrottle],
];
const directory = {type:'read', path:'directory', ids:['1']};

test('目录和项目读取开始时段互补，其他读取、空目录和写操作不进入错峰等待', () => {
  for (const [path, half] of [['directory',250], [oceanPaths.standard,536]]) {
    for (let at = 0; at < 4 * half; at++) {
      const offsets = readers.map(([t,p]) => projectReadDelay(t,{...directory,path},p,at));
      assert.equal(offsets.filter(n => n === 0).length, 1);
      assert.ok(Math.max(...offsets) <= half);
      for (const [t,p] of readers) {
        for (const type of ['control','write','status']) assert.equal(projectReadDelay(t,{type,path},p,at),0);
        for (const name of ['rooms','costs','report','marketing','parents','tools','audience']) {
          assert.equal(projectReadDelay(t,{...directory,path:p[name]},p,at),0);
        }
        assert.equal(projectReadDelay(t,{...directory,ids:[]},p,at),0);
      }
    }
  }
});

test('频控头仅输出限定枚举和数值，不带请求参数、响应正文或标识', () => {
  assert.deepEqual(quotaHints({'x-ratelimit-dimension':' DEVELOPER_QPM ','retry-after':'1','x-ratelimit-retryin':'2.5'},0),
    {dimension:'developer_qpm',retrySec:2.5});
  assert.deepEqual(quotaHints({'x-ratelimit-dimension':'unknown xyz', 'retry-after':'-22',
    'x-ratelimit-retryin':'not seconds','x-request-id':'private'},0), {dimension:'other',retrySec:null});
  assert.deepEqual(quotaHints({},0),{dimension:null,retrySec:null});
  assert.deepEqual(quotaHints({'retry-after':'0'},0),{dimension:null,retrySec:0});
  assert.deepEqual(quotaHints({'retry-after':new Date(6000).toUTCString()},1500),{dimension:null,retrySec:4.5});
});

test('两家正式限流器用真实文件读取验证授权三次、清单跨户、冷却及取消', async t => {
  await Promise.all(readers.map(async ([tenant,p,create]) => {
    const throttle = create(projectReadQuotas(tenant,p));
    const deadline = AbortSignal.timeout(9_000);
    const times = new Map([[p.grants,[]],[p.standard,[]],[p.report,[]]]);
    const read = async (path,op,accountId) => {
      await staggerRead(tenant,op,p,deadline);
      return throttle.run(path,deadline,async start => {
        const sent = start({deferUntilSent:true});
        times.get(path).push(performance.now());
        sent();
        const bytes = await readFile(new URL('../api/control-read.mjs',import.meta.url));
        assert.ok(bytes.length>0);
      },accountId);
    };
    assert.equal(throttle.intervalMs(p.grants),500);
    assert.equal(throttle.intervalMs(p.standard),1072);
    assert.equal(throttle.intervalMs(p.rooms),220);
    assert.equal(throttle.intervalMs(p.costs),220);
    assert.equal(throttle.intervalMs(p.report),tenant === 'orgalpha' ? 500 : 450);
    assert.equal(throttle.intervalMs(p.report,'1'),650);
    await Promise.all([
      (async () => {for (let i=0;i<3;i++) await read(p.grants,directory,null);})(),
      ...['1','2','3'].map(id => read(p.report,{type:'read',path:p.report,ids:[id]},id)),
      ...['1','2','3'].map(id => read(p.standard,{type:'read',path:p.standard,ids:[id]},id)),
    ]);
    for (const [path,ts] of times) {
      assert.equal(ts.length,3);
      const intervals=ts.slice(1).map((time,i)=>time-ts[i]);
      assert.ok(intervals.every(n=>n>=throttle.intervalMs(path)-1));
      t.diagnostic(tenant+' '+path+' '+intervals.map(n=>n.toFixed(1)).join(' '));
    }
    await assert.rejects(staggerRead(tenant,directory,p,AbortSignal.abort()),{name:'AbortError'});
    throttle.coolDown(15_000,p.standard,'1','readPath',40100);
    assert.throws(()=>throttle.check(p.standard,'2'),{kind:'cooldown'});
    for (const path of [p.grants,p.costs,p.rooms,p.report]) throttle.check(path,'1');
    const reports = times.get(p.report);
    if (tenant === 'orgalpha') assert.ok(reports[2] - reports[0] >= 999);
    throttle.coolDown(15_000,p.report,'1','report',40110);
    assert.throws(()=>throttle.check(p.report,'2'),{kind:'cooldown'});
    for (const path of [p.grants,p.costs,p.rooms,p.marketing]) throttle.check(path,'1');
    throttle.coolDown(15_000,p.grants,null,undefined,40100);
    assert.throws(()=>throttle.check(p.grants,null),{kind:'cooldown'});
  }));
});
