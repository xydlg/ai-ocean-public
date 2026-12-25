import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as unixServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accountIds = ['9100000000000000011', '9100000000000000012', '9100000000000000013'];
const projectId = '9100000000000000021', org = '9100000000000000031';
const company = '示例乙企业有限公司';
const device = 'api-lab';
const roomId = id => String(BigInt(id) + 100n);
const awemeId = id => 'Offline_' + id;
const raw = JSON.rawJSON;

test('多户同编号智擎项目只走 API，独立回读、断线复核、重复确认拦截及逐户恢复', {timeout: 30_000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'td-api-'));
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  const site = new DatabaseSync(join(root, 'site.sqlite'));
  site.exec(`CREATE TABLE project(accountId TEXT PRIMARY KEY, projectId TEXT, enabled INTEGER) STRICT;
    CREATE TABLE writes(accountId TEXT, enabled INTEGER) STRICT;
    CREATE TABLE reads(accountId TEXT, enabled INTEGER) STRICT;
    CREATE TABLE refresh(accountId TEXT) STRICT;`);
  for (const id of accountIds) site.prepare('INSERT INTO project VALUES(?,?,0)').run(id, projectId);
  const projects = () => site.prepare('SELECT * FROM project ORDER BY accountId').all();
  const initial = projects();
  const writes = () => site.prepare('SELECT count(*) AS n FROM writes').get().n;
  const reads = id => site.prepare('SELECT enabled FROM reads WHERE accountId=? ORDER BY rowid').all(id).map(row => row.enabled);
  const startedAt = Date.now() - 10_000;
  const token = randomBytes(28).toString('hex');
  const socketPath = join(root, 's');
  const broker = unixServer(socket => {
    socket.on('error', () => {});
    socket.end(JSON.stringify({app_id: raw(appId), access_token: token, access_token_expires_at: Date.now() + 60_000}));
  });
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const arrivals = new Set(), errors = [];
  let disconnect = false, control;
  const api = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      assert.ok(url.pathname.startsWith('/open_api/'));
      const path = url.pathname.slice('/open_api/'.length);
      const params = url.searchParams;
      assert.ok((path === oceanPaths.grants ? params.get('access_token') : req.headers['access-token']) === token);
      const ok = data => res.end(JSON.stringify({code: 0, request_id: 'local-api', message: 'OK', data}));
      if (req.method === 'POST') {
        assert.equal(path, 'v3.0/project/status/update/');
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text, (key, value, context) => key.endsWith('_id') ? context.source : value);
        const id = body.advertiser_id, status = body.data[0].opt_status;
        assert.ok(accountIds.includes(id) && ['ENABLE', 'DISABLE'].includes(status));
        assert.deepEqual(body, {advertiser_id: id, data: [{project_id: projectId, opt_status: status}]});
        const enabled = Number(status === 'ENABLE');
        assert.equal(site.prepare(`UPDATE project SET enabled=? WHERE accountId=? AND projectId=? AND enabled<>?`)
          .run(enabled, id, projectId, enabled).changes, 1);
        site.prepare('INSERT INTO writes VALUES(?,?)').run(id, enabled);
        if (disconnect) return res.destroy();
        return ok({project_ids: [raw(projectId)], errors: []});
      }
      assert.equal(req.method, 'GET');
      if (path === oceanPaths.grants) return ok({list: [{account_id: raw(org), account_name: company,
        account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true}]});
      if (path === oceanPaths.enterprise) {
        assert.equal(params.get('enterprise_organization_id'), org);
        return ok({accounts: projects().map(({accountId}) => ({account_id: raw(accountId), name: '隔离户' + accountId}))});
      }
      if (path === oceanPaths.advertiser) {
        const ids = JSON.parse(params.get('advertiser_ids'));
        assert.ok(ids.every(id => accountIds.includes(id)));
        return ok(ids.map(id => ({id: raw(id), company})));
      }
      const id = params.get('advertiser_id');
      assert.ok(accountIds.includes(id));
      const page = list => ok({advertiser_id: raw(id), list,
        page_info: {page: 1, page_size: 100, total_number: list.length, total_page: list.length}});
      if (path === oceanPaths.audience) {
        assert.equal(params.get('filtering'), '{"project_id":' + projectId + ',"first_status":"ALL_INCLUDE_DELETED"}');
        return page([]);
      }
      assert.equal(path, oceanPaths.standard);
      arrivals.add(id);
      if (arrivals.size === accountIds.length) ready.resolve();
      await release.promise;
      const {enabled} = site.prepare('SELECT enabled FROM project WHERE accountId=? AND projectId=?').get(id, projectId);
      site.prepare('INSERT INTO reads VALUES(?,?)').run(id, enabled);
      page([{advertiser_id: raw(id), project_id: raw(projectId), aweme_id: awemeId(id), opt_status: enabled ? 'ENABLE' : 'DISABLE'}]);
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  t.after(async () => {
    release.resolve();
    await control?.close();
    api.closeAllConnections();
    await Promise.all([api, broker].map(server => new Promise(resolve => server.close(resolve))));
    db.close();
    site.close();
    await rm(root, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  broker.listen(socketPath);
  await once(broker, 'listening');
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const port = api.address().port;
  const get = createOceanTransport({appId, socketPath, root: 'http://127.0.0.1:' + port + '/open_api/',
    apiTimeoutMs: 5_000, grantTimeoutMs: 2_000, maxResponseBytes: 1024 * 1024, onIssue: null, throttle: null});
  const ocean = createOcean({get});
  const ids = (await ocean.directory()).map(row => row.accountId);
  assert.deepEqual(ids.sort(), accountIds);
  function snapshot() {
    const asOf = Date.now();
    return {company: 'orgbravo', version: '2.0', asOf,
      accounts: projects().map(({accountId, enabled}) => ({accountId, awemes: [{awemeId: awemeId(accountId)}],
        detailAt: asOf, stale: false, detail: {partial: false, marketing: [], tasks: [], materials: [],
          standard: [{id: projectId, projectId, awemeId: awemeId(accountId), enabled: Boolean(enabled)}]}})),
      rooms: ids.map(id => ({roomId: roomId(id), awemeId: awemeId(id), anchorId: id,
        status: 'LIVING', startedAt, endedAt: null, observedAt: asOf, accountIds: [id]}))};
  }
  const refresh = (_device, _scope, targets) => site.prepare('INSERT INTO refresh VALUES(?)').run(targets[0]);
  const open = () => createOperations({db, now: Date.now, snapshot, refresh, controlIdsFor: id => id === device ? ids : [],
    readDetail: ocean.controlDetail, write: createLoopbackWriter({appId, socketPath, now: Date.now, port})});
  control = open();
  const send = body => control.dispatch(device, body);
  const commit = requestId => send({action: 'commit', requestId, confirmParentId: null});
  const prepare = (requestId, accountId, enabled) => send({action: 'prepare', source: 'manual', requestId,
    target: {accountId, enabled, roomId: roomId(accountId), edition: 'standard', id: projectId}});
  async function submit(requestId, accountId, enabled) {
    const ticket = await prepare(requestId, accountId, enabled);
    assert.equal(ticket.route, 'api');
    assert.equal(ticket.previous, !enabled);
    return commit(requestId);
  }

  const opening = Promise.all(ids.map((id, index) => submit(String(100 + index), id, true)));
  await Promise.race([ready.promise, opening.then(() => assert.fail('三户并行读取未就绪'))]);
  await assert.rejects(prepare('150', ids[0], false), {status: 409});
  await assert.rejects(commit('100'), {status: 409});
  await assert.rejects(send({action: 'permit', requestId: '100', observed: false}), {status: 400});
  assert.equal(writes(), 0);
  release.resolve();
  assert.deepEqual((await opening).map(row => row.state), ['verified', 'verified', 'verified']);
  assert.equal(writes(), 3);
  assert.ok(projects().every(row => row.enabled === 1));
  const restored = await Promise.all(initial.map((row, index) => submit(String(200 + index), row.accountId, Boolean(row.enabled))));
  assert.ok(restored.every(row => row.state === 'verified'));
  assert.deepEqual(projects(), initial);
  for (const id of ids) assert.deepEqual(reads(id), [0, 1, 1, 0]);

  disconnect = true;
  const pending = await submit('300', ids[0], true);
  disconnect = false;
  assert.equal(pending.state, 'pending');
  assert.equal(writes(), 7);
  assert.equal((await commit('300')).state, 'pending');
  await control.close();
  control = open();
  await assert.rejects(prepare('301', ids[0], false), {status: 409});
  assert.equal((await send({action: 'review', requestId: '300'})).state, 'verified');
  assert.equal((await commit('300')).state, 'verified');
  assert.equal(writes(), 7);
  assert.equal((await submit('301', ids[0], Boolean(initial[0].enabled))).state, 'verified');
  assert.deepEqual(reads(ids[0]).slice(4), [0, 1, 1, 0]);
  assert.deepEqual(projects(), initial);
  assert.equal(writes(), 8);
  assert.equal(site.prepare('SELECT count(*) AS n FROM refresh').get().n, 9);
});
