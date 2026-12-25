import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createOutboundLog} from '../../oceanengine-core-3.88.6/api/outbound.mjs';
import {traced as gatewayTrace, activeTrace as gatewayActive} from '../../oceanengine-core-3.88.6/api/request-trace.mjs';

test('同一广告户进程内匿名键一致，计数区分排队拒绝、重试和出站，日志无原始参数', () => {
  const result = [];
  const recorder = createOutboundLog('orgalpha', 'control', item => result.push(item));
  const account = '123456789123456789', path = 'v3.0/report/custom/get/';
  for (let i = 0; i < 41; i++) recorder.write({path, account, attempt: 1, at: i, waitMs: 12.7});
  recorder.write({account, path, attempt: 2, kind: 'cooldown', scope: 'reportAccount', code: 40130, headers: {
    'x-ratelimit-dimension': 'advertiser_qpm', 'retry-after': '15', 'access-token': 'private'
  }});
  recorder.write({path: path + '?token=private', account: 'private', kind: 'private'});
  recorder.flush();
  assert.deepEqual(result.map(item => item.events.length), [20,20,3]);
  const events = result.flatMap(item => item.events);
  assert.equal(events.filter(e => e.outbound).length,41);
  assert.equal(new Set(events.map(e => e.n)).size,43);
  assert.equal(new Set(events.slice(0,42).map(e => e.account)).size,1);
  assert.equal(events[41].attempt,2);
  assert.equal(events[41].dimension,'advertiser_qpm');
  assert.equal(events[41].retryAfterMs,15000);
  assert.ok(!JSON.stringify(result).includes(account));
  assert.doesNotMatch(JSON.stringify(result),/private|token/);
});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../'+tenant+'/src/'+tenant+'/'+name+'.mjs');
  const {createReportReads,reportBatch} = await load('project-reads');
  const {oceanPaths, OceanDeadlineError} = await load('ocean-data');
  const {traced,traceHeaders,activeTrace} = await load('request-trace');

  test(tenant + ' 同一授权同一轮只合并相同普通报表页，每个读取者独立取消，旧轮结果不复用', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE reads(id INTEGER PRIMARY KEY, path TEXT) STRICT');
    const insert = db.prepare('INSERT INTO reads(path) VALUES (?) RETURNING id');
    const share = createReportReads(), path = oceanPaths.report;
    const p = {advertiser_id:'12345678', page:1};
    const batch = policy => reportBatch({at:10,force:false,scope:'a',awemeIds:['主播'],...policy},
      '2026-12-24', new Set(['主播']), new Set());
    const first = new AbortController(), live = t.signal;
    async function loadPage(signal) {
      signal.throwIfAborted();
      const {id} = insert.get(path);
      const data = await readFile(import.meta.filename, {signal});
      return {id,rows:[data.byteLength]};
    }
    const request = (scope, signal, params=p, name=path) => share(scope, name, params, signal, loadPage);
    const a = request(batch(), first.signal), b = request(batch(),live), c = request(batch(),live);
    first.abort();
    await assert.rejects(a, OceanDeadlineError);
    const [left,right] = await Promise.all([b,c]);
    assert.equal(right.id,1);
    assert.deepEqual(left,right);
    assert.notStrictEqual(left.rows,right.rows);
    assert.equal((await request(batch(),live)).id,2);
    for (const next of [batch({at:11}), batch({scope:'b'}), batch({force:true}), batch({forceSettings:true}),
      batch({alignSettings:true}), batch({awemeIds:['另一位']})]) {
      const [one,two] = await Promise.all([request(batch(),live),request(next,live)]);
      assert.notEqual(one.id,two.id);
    }
    assert.equal(batch({forceSettings:true}),null);
    const separate = await Promise.all([request(batch(),live),request(batch(),live,{...p,page:2}),
      request(batch(),live,p,oceanPaths.standard),request(batch(),live,p,oceanPaths.standard)]);
    assert.equal(new Set(separate.map(item => item.id)).size,4);
    const interrupted = new AbortController();
    const early = share(batch(), path, p, interrupted.signal, signal => {
      interrupted.abort();
      return loadPage(signal);
    });
    await assert.rejects(early, OceanDeadlineError);
    const cancelBoth = new AbortController();
    const active = [request(batch(),cancelBoth.signal),request(batch(),cancelBoth.signal)];
    cancelBoth.abort();
    await Promise.all(active.map(pending => assert.rejects(pending,OceanDeadlineError)));
    assert.ok((await request(batch(),live)).id > separate.at(-1).id);
  });

  test(tenant + ' 真实回环 HTTP 三段并发请求编号隔离，客户端不接纳外部指定编号', async t => {
    async function start(trace, stage, next) {
      const server = createServer(trace(stage,tenant,'3.88.6',async (req,res) => {
        const own = (stage === 'control' ? gatewayActive : activeTrace)().traceId;
        const seen = next ? await (await fetch(next,{headers:traceHeaders(), signal:t.signal})).json() : [];
        res.end(JSON.stringify([own,...seen]));
      }));
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      t.after(() => {server.closeAllConnections();server.close();});
      return 'http://127.0.0.1:'+server.address().port+'/api/state';
    }
    const gateway = await start(gatewayTrace,'control');
    const center = await start(traced,'center',gateway);
    const client = await start(traced,'client',center);
    const batches = await Promise.all(Array.from({length:8},async () => {
      const response = await fetch(client, {headers:{'x-ocean-trace':'b'.repeat(32)}});
      const ids = await response.json();
      assert.equal(ids.length,3);
      assert.equal(new Set(ids).size,1);
      assert.match(ids[0],/^[a-f0-9]{32}$/u);
      assert.notEqual(ids[0],'b'.repeat(32));
      assert.equal(ids[0],response.headers.get('x-ocean-trace'));
      return ids[0];
    }));
    assert.equal(new Set(batches).size,8);
    assert.equal(activeTrace(),null);
  });
}
