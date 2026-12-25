import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

async function deniedState(tenant, root) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const api = await load('ocean');
  const spi = await load('spi-protocol');
  const get = api[tenant === 'orgbravo' ? 'createOrgbravoGet' : 'createOrgalphaGet'](
    {socketPath: join(root, 'unused.sock'), appId: spi[tenant + 'AppId']});
  const collectionAccountIds = ['90000000000301'];
  const center = await startCenter({directory: join(root, 'center'), port: 0, devices: [], collectionAccountIds,
    intervalMs: 3_600_000, ocean: api.createOcean({get, collectionAccountIds})});
  try {
    assert.equal(new URL(center.url).hostname, '127.0.0.1');
    const client = await startClient({directory: join(root, 'client'), centerUrl: center.url, port: 0,
      gptSource: 'local', token: process.env.G08_LOCAL_TOKEN});
    try {
      assert.equal(new URL(client.url).hostname, '127.0.0.1');
      const response = await fetch(client.url + '/api/state', {redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: {Origin: client.url, ['X-' + tenant]: '2.0', ['X-' + tenant + '-Detail']: 'summary',
          'x-ocean-trace': 'f'.repeat(32)}});
      await response.arrayBuffer();
      assert.equal(response.status, 401);
      const trace = response.headers.get('x-ocean-trace');
      assert.notEqual(trace, 'f'.repeat(32));
      assert.match(trace, /^[a-f0-9]{32}$/u);
      console.log('selected=' + trace);
    } finally { await client.close(); }
  } finally { await center.close(); }
}

if (process.argv[2] === 'denied-state') {
  await deniedState(process.argv[3], process.argv[4]);
} else {
  for (const tenant of ['orgbravo', 'orgalpha']) {
    test(tenant + ' 真实工作台与中心的拒绝日志可按请求关联，缺少网关证据时不推断送达或消耗', t => {
      const root = mkdtempSync(join(realpathSync(tmpdir()), 'g08-'));
      t.after(() => rmSync(root, {recursive: true, force: true}));
      const token = randomUUID();
      const child = spawnSync(process.execPath, [import.meta.filename, 'denied-state', tenant, root],
        {env: {...process.env, G08_LOCAL_TOKEN: token}, encoding: 'utf8', timeout: 60_000});
      assert.equal(child.status, 0, child.stderr);
      const selected = child.stdout.match(/^selected=([a-f0-9]{32})$/mu)[1];
      assert.doesNotMatch(child.stdout, /"stage":"client"/u);
      assert.match(child.stderr, /"stage":"client"/u);
      const traces = child.stdout + '\n' + child.stderr;
      assert.equal(traces.includes(token), false);
      assert.doesNotMatch(traces, /90000000000301|authorization|deviceId|accountId/iu);
      const log = join(root, 'traces.log');
      writeFileSync(log, traces.split('\n').map(line => '# ' + line).join('\n'));
      const report = company => spawnSync('python3', ['-IB', resolve(import.meta.dirname, '../tools/operations.py'),
        'trace', '--tenant', company, '--trace-id', selected, log], {encoding: 'utf8', timeout: 20_000});
      const result = report(tenant);
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      assert.deepEqual(data.stages.map(row => [row.stage, row.status, row.errorKind, row.outbound]),
        [['client', 401, 'rejected', false], ['center', 401, 'rejected', false]]);
      assert.deepEqual(data.missingStages, ['gateway']);
      assert.equal(data.upstreamAttempted, null);
      assert.equal(data.platformSpend, 'unknown');
      assert.equal(data.autoRetry, false);
      assert.equal(report(tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo').status, 1);
    });
  }
}
