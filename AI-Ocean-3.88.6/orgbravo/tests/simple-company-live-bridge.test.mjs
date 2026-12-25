import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCollectorBridge} from '../src/simple/collector-bridge.mjs';

test('企业场次一次传完 333 户，超帧才二分，兼容旧端点并保持企业边界', async t => {
  const company = 'orgalpha';
  const accounts = Array.from({length: 333}, (_, i) => ({company, accountId: String(10000 + i)}));
  const companyPath = '/v1/company-today-live-rooms';
  const previousPath = '/v1/today-live-rooms';
  const seen = [];
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let mode = 'normal';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push({path: req.url, body});
    if (mode === 'switch' && body.company === company) {
      entered.resolve();
      await resume.promise;
    }
    const count = body.accounts.length;
    const status = req.url === companyPath ? (
      mode === 'legacy' ? 404 : mode === 'forbidden' ? 403 : mode === 'limited' && count > 170 ? 413 : 200
    ) : 200;
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(status === 200 ? {total: count, pending: count, failed: 0, snapshots: [], names: []} : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const directory = await mkdtemp(join(tmpdir(), 'company-live-bridge-'));
  const keyFile = join(directory, 'fixture.key');
  let bridge;
  t.after(async () => {
    await bridge?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, {force: true, recursive: true});
  });
  await writeFile(keyFile, 'af'.repeat(32), {mode: 0o600});
  bridge = createCollectorBridge({directory, keyFile, endpoint: 'http://127.0.0.1:' + server.address().port,
    onFrame: () => assert.fail('企业场次读取触发了绑定报表')});
  const query = () => bridge.todayLiveRooms(accounts, AbortSignal.timeout(5000), company);
  const receipt = await query();
  assert.deepEqual(receipt, {snapshots: [], nicknames: new Map(), failed: 0});
  const [initial] = seen.splice(0);
  assert.equal(initial.path, companyPath);
  assert.equal(initial.body.company, company);
  const ordered = initial.body.accounts;
  assert.deepEqual(ordered.map(account => account.accountId).sort(), accounts.map(account => account.accountId).sort());
  assert.ok(accounts.findIndex(account => account.accountId === ordered[7].accountId) > 250);

  mode = 'limited';
  await query();
  const split = seen.splice(0);
  assert.deepEqual(split.map(({path, body}) => [path, body.company, body.accounts.length]),
    [[companyPath, company, 333], [companyPath, company, 167], [companyPath, company, 166]]);
  assert.deepEqual(split.slice(1).flatMap(({body}) => body.accounts), ordered);

  mode = 'legacy';
  await query();
  const legacy = seen.splice(0);
  assert.deepEqual(legacy.map(({path, body}) => [path, body.accounts.length]),
    [[companyPath, 333], [previousPath, 128], [previousPath, 128], [previousPath, 77]]);
  assert.deepEqual(legacy.slice(1).flatMap(({body}) => body.accounts), accounts);

  mode = 'forbidden';
  await assert.rejects(query, {status: 403});
  assert.deepEqual(seen.splice(0).map(({path}) => path), [companyPath]);
  await assert.rejects(bridge.todayLiveRooms(accounts, AbortSignal.timeout(5000), 'orgbravo'), {status: 400});
  assert.equal(seen.length, 0);

  mode = 'switch';
  const first = query();
  try {
    await entered.promise;
    const other = [{company: 'orgbravo', accountId: '43000'}];
    await bridge.todayLiveRooms(other, AbortSignal.timeout(3000), 'orgbravo');
    assert.deepEqual(seen.map(({body}) => body.company), [company, 'orgbravo']);
  } finally {
    resume.resolve();
    await first;
  }
});
