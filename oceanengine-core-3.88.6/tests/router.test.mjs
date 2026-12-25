import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import registry from '../config/applications.json' with {type: 'json'};
import {tenants} from '../api/applications.mjs';
import {createAccountScope} from '../api/scope.mjs';
import {readDelivery, gateway} from '../api/gateway.mjs';
import {createRouter} from '../api/router.mjs';

const keys = Object.fromEntries(tenants.map(t => [t, randomBytes(32).toString('hex')]));
const hashes = Object.fromEntries(tenants.map(t => [t, createHash('sha256').update(keys[t]).digest('hex')]));
const day = '2026-12-15';
const dd = '9007199254740993001', td = '9007199254740993002';
const daily = id => '/v2/orgalpha/daily?advertiserId=' + id + '&startDate=' + day + '&endDate=' + day;
const query = id => JSON.stringify({route: 'report/custom/get/', day, params: {
  advertiser_id: id, data_topic: 'BASIC_DATA', dimensions: ['stat_time_day'], metrics: ['game_pay_count', 'stat_cost'],
  filters: [], order_by: [{field: 'stat_cost', type: 'DESC'}], page: 1, page_size: 100,
  start_time: day + ' 00:00:00', end_time: day + ' 23:59:59',
}}).replace('"' + id + '"', id);

test('不沿用跨企业角色，不接受相同密钥、相同套接字或旧 AI 凭据', () => {
  const sockets = {orgalpha: '/tmp/dd.sock', orgbravo: '/tmp/td.sock'};
  assert.throws(() => createRouter({sockets, hashes: {...hashes, ai: 'a'.repeat(64)}}));
  assert.throws(() => createRouter({sockets, hashes: {...hashes, orgalpha: hashes.orgbravo}}));
  assert.throws(() => createRouter({sockets: {...sockets, orgalpha: sockets.orgbravo}, hashes}));
  assert.throws(() => gateway({tenant: 'orgbravo', keys: {ai: keys.orgalpha, report: keys.orgbravo}}));
});

test('客户经回环前置和两个独立 Unix 后端读取，失效名单、跨企业、重复字段和单侧断开按预期处理', async t => {
  const root = await mkdtemp('/tmp/oe-router-');
  const snapshotPath = join(root, 'accounts.json');
  const sockets = {}, servers = [];
  t.after(async () => {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise(resolve => s.close(resolve))));
    await rm(root, {recursive: true, force: true});
  });
  const publish = age => writeFile(snapshotPath, JSON.stringify({version: 1, generatedAtMs: Date.now() - age,
    accounts: {orgalpha: {[dd]: [[null, null]]}, orgbravo: {[td]: [[null, null]]}}}));
  await publish(0);
  for (const tenant of tenants) {
    sockets[tenant] = join(root, tenant + '.sock');
    const grantPath = join(root, tenant + '.json');
    await writeFile(grantPath, '{}', {mode: 0o600});
    const backend = createServer(gateway({tenant, keys: {report: keys[tenant]}, ...createAccountScope({snapshotPath}),
      grant: () => readDelivery(grantPath, registry[tenant].appId)}));
    servers.push(backend.listen(sockets[tenant]));
    await once(backend, 'listening');
  }
  const front = createServer(createRouter({sockets, hashes}));
  servers.push(front.listen(0, '127.0.0.1'));
  await once(front, 'listening');
  async function status(path, key, body) {
    const response = await fetch('http://127.0.0.1:' + front.address().port + path, {
      method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(2500),
      headers: {'content-type': 'application/json', authorization: 'Bearer ' + key},
    });
    const result = await response.json();
    assert.equal(result.code, -1);
    return response.status;
  }
  const internal = '/internal/v2/orgbravo/query';
  assert.equal(await status('/v1/accounts', keys.orgbravo), 410);
  assert.equal(await status('/v2/orgbravo/accounts', keys.orgbravo), 403);
  assert.equal(await status(daily(dd), keys.orgbravo), 403);
  assert.equal(await status(daily(dd), keys.orgalpha), 503);
  assert.equal(await status(daily(td), keys.orgalpha), 403);
  assert.equal(await status(daily(dd) + '&edition=unknown', keys.orgalpha), 400);
  assert.equal(await status(internal, keys.orgalpha, query(td)), 401);
  assert.equal(await status(internal, keys.orgbravo, query(td).replace('{', '{"d\\u0061y":"x",')), 400);
  assert.equal(await status(internal, keys.orgbravo, query(dd)), 403);
  assert.equal(await status(internal, keys.orgbravo, query(td)), 503);
  await new Promise(resolve => servers[0].close(resolve));
  assert.equal(await status(daily(td), keys.orgalpha), 503);
  assert.equal(await status(internal, keys.orgbravo, query(dd)), 403);
  await publish(90_000);
  assert.equal(await status(internal, keys.orgbravo, query(td)), 403);
});
