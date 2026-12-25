import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

async function center(t, tenant, validMs = 180_000) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const {directoryAuthority} = await load('project-reads');
  const {renewManagedLease} = await load('managed');
  const {startCenter} = await load('server');
  const {callCenter} = await load('client-center');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const directory = await mkdtemp(join(tmpdir(), 'lease-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const now = Date.now;
  const source = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
  t.after(() => source.close());
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const [accountId] = accountIds;
  const {roomId, awemeId, name} = demoAccounts[0].host;
  const token = randomUUID();
  const device = {id: 'operator', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds, controlAccountIds: accountIds};
  const write = createLoopbackWriter({appId: protocol[tenant + 'AppId'], socketPath: join(directory, 'local.sock'),
    port: Number(new URL(source.url).port), now});
  const auth = {revision: tenant, expiresAt: now() + validMs};
  const status = {...auth, data: {ready: true, actions: ['disable'], controlAccountIds: accountIds, maxBudgetFen: 0, maxBidFen: 0}};
  let access;
  async function verify(ms) {
    const deadline = performance.now() + ms;
    const data = await source.ocean.directory();
    access = directoryAuthority({...auth, data}, status, null, deadline);
    return data;
  }
  const ocean = {...source.ocean, directory: () => verify(60_000)};
  const app = await startCenter({directory, devices: [device], collectionAccountIds: accountIds,
    ocean, write, canWrite: (id, target) => access.canWrite(id, target), readOceanExpiry: () => auth.expiresAt,
    ...(tenant === 'orgbravo' ? {orders: source.orders, orderNames: {[awemeId]: name}} : {adScope: 'account'})});
  t.after(() => app.close());
  await app.center.tick();
  const connection = {url: app.url, token};
  const send = (body, signal) => callCenter(connection, '/api/control', body, signal);
  const responses = [];
  const monitor = channel('http.server.response.finish');
  const port = Number(new URL(app.url).port);
  function record({request, response}) {
    if (request.socket.localPort === port && request.url === '/api/control') responses.push(response.statusCode);
  }
  monitor.subscribe(record);
  t.after(() => monitor.unsubscribe(record));
  return {app, tenant, get access() { return access; }, send, accountIds, accountId, roomId, device, responses,
    renew: job => renewManagedLease({send, now}, job), verify};
}

test('两家按真实时钟在目录写资格到期之前完成例行复核，原资格在 60 秒后失效', {timeout: 75_000}, async t => {
  const services = await Promise.all(['orgbravo', 'orgalpha'].map(tenant => center(t, tenant)));
  const first = services.map(({app}) => app.center.health().directoryAt);
  const original = services.map(({access}) => access);
  const jobs = await Promise.all(services.map((f, i) => claim(f, i === 0)));
  const deadline = Math.min(...original.map(access => access.until));
  await delay(30_000);
  for (const [i, f] of services.entries()) {
    const {result} = await f.renew(jobs[i]);
    const until = i === 0 ? result : result.leaseUntil;
    assert.ok(until > jobs[i].leaseUntil);
    jobs[i].leaseUntil = until;
  }
  while (performance.now() < deadline && services.some(({app}, i) => app.center.health().directoryAt === first[i])) {
    await delay(100);
  }
  const checkedAt = performance.now();
  for (const [i, {app, tenant, access, accountId}] of services.entries()) {
    const health = app.center.health();
    assert.ok(health.directoryReady);
    assert.ok(health.directoryAt > first[i], JSON.stringify({first: first[i], health}));
    assert.ok(checkedAt < original[i].until && access !== original[i] && access.canWrite(accountId));
    t.diagnostic(`${tenant} 目录复核间隔 ${health.directoryAt - first[i]} 毫秒`);
  }
  await delay(Math.max(...original.map(access => access.until)) - performance.now() + 50);
  for (const [i, f] of services.entries()) {
    assert.equal(original[i].canWrite(f.accountId), false);
    assert.ok(f.access.canWrite(f.accountId));
    const {result} = await f.renew(jobs[i]);
    assert.ok((i === 0 ? result : result.leaseUntil) > jobs[i].leaseUntil);
    assert.deepEqual(f.responses, [200, 200, 200]);
  }
});

async function claim(f, whole) {
  const {roomId, accountId, accountIds} = f;
  const lease = whole ? {roomId, accountIds, leaseId: '501'} : {roomId, accountId, leaseId: '502'};
  const command = whole ? {action: 'workspace', domain: 'safety', request: {action: 'startRoom', ...lease,
    targetCostFen: 3000, targetOrders: 100}} : {action: 'claimManaged', ...lease, durationMinutes: 5, maxActions: 1,
    targets: [{edition: 'marketing', id: '999107000000000001', enable: false, pause: true}]};
  const controller = new AbortController();
  const result = await f.send(command, controller.signal);
  const {leaseUntil} = whole ? result.data : result;
  return {lease, leaseUntil, at: Date.now(), controller, grant: whole ? command.request : command};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  for (const whole of [true, false]) {
    test(tenant + (whole ? '整场' : '单户') + '遇 503 只续原租约，权限失效时不写入，撤权后不重试', {timeout: 12_000}, async t => {
      const f = await center(t, tenant);
      const {app, accountId, roomId, responses, device} = f;
      const job = await claim(f, whole);
      const table = whole ? 'td_safety_room_lease' : 'td_managed_lease';
      const lease = () => app.db.prepare('SELECT leaseId,leaseUntil FROM ' + table + ' WHERE leaseUntil IS NOT NULL').all();
      const before = lease();
      await f.verify(500);
      await delay(520);
      const target = {roomId, accountId, edition: 'marketing', id: '999107000000000001', enabled: false};
      await assert.rejects(f.send({action: 'prepare', source: 'manual', requestId: '731', target}, job.controller.signal),
        {status: 503});
      const renewing = f.renew(job);
      await delay(250);
      assert.deepEqual(responses, [200, 503, 503]);
      assert.deepEqual(lease(), before);
      await f.verify(60_000);
      const {result} = await renewing;
      const until = whole ? result : result.leaseUntil;
      assert.ok(until > job.leaseUntil);
      assert.deepEqual(lease().map(row => [row.leaseId, row.leaseUntil]), [[job.lease.leaseId, until]]);
      assert.deepEqual(responses, [200, 503, 503, 200]);
      app.replaceDevices([{...device, controlAccountIds: []}]);
      await assert.rejects(f.renew(job), error => [401, 403, 409].includes(error.status));
      assert.equal(responses.length, 5);
      assert.equal(lease().length, 0);
      assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    });
  }
}

test('原租约剩余时间不足、已过期或主动停止时不再发起续租', {timeout: 10_000}, async t => {
  const f = await center(t, 'orgalpha');
  const job = await claim(f, false);
  await f.verify(500);
  await delay(520);
  await assert.rejects(f.renew({...job, leaseUntil: Date.now() + 800}), {status: 503});
  await assert.rejects(f.renew({...job, leaseUntil: Date.now()}), {status: 409});
  const pending = f.renew(job);
  await delay(200);
  job.controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await f.verify(60_000);
  await delay(1100);
  assert.deepEqual(f.responses, [200, 503, 503]);
  const {leaseUntil} = f.app.db.prepare('SELECT leaseUntil FROM td_managed_lease').get();
  assert.equal(leaseUntil, job.leaseUntil);
});

test('整场写资格连续失效十秒时不延长租约，恢复后只续原租约', {timeout: 25_000}, async t => {
  const f = await center(t, 'orgbravo');
  const job = await claim(f, true);
  await f.verify(500);
  await delay(520);
  const pending = f.renew(job);
  await delay(10_200);
  const leases = f.app.db.prepare('SELECT leaseId,leaseUntil FROM td_safety_room_lease');
  assert.deepEqual(leases.all().map(row => [row.leaseId, row.leaseUntil]), [[job.lease.leaseId, job.leaseUntil]]);
  assert.ok(f.responses.length >= 3 && f.responses.slice(1).every(code => code === 503));
  await f.verify(60_000);
  const {result} = await pending;
  assert.ok(result > job.leaseUntil);
  assert.deepEqual(leases.all().map(row => [row.leaseId, row.leaseUntil]), [[job.lease.leaseId, result]]);
  assert.equal(f.responses.filter(code => code === 200).length, 2);
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('上游授权过期时整场和单户续租均直接失败', {timeout: 30_000}, async t => {
  await Promise.all(['orgbravo', 'orgalpha'].map(async (tenant, index) => {
    const f = await center(t, tenant, 10_000);
    const job = await claim(f, index === 0);
    assert.equal(f.access.canWrite(f.accountId), true);
    await delay(f.access.expiresAt - Date.now() + 50);
    assert.equal(f.access.canWrite(f.accountId), false);
    await assert.rejects(f.renew(job), error => [401, 403, 409].includes(error.status));
    assert.equal(f.responses.length, 2);
    await f.app.center.tick();
    const table = index === 0 ? 'td_safety_room_lease' : 'td_managed_lease';
    assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE leaseUntil IS NOT NULL').get().n, 0);
  }));
});

test('两家整场和单户跨三轮目录刷新、两倍初始租期仍维持原租约，设备撤权后全部停止',
  {timeout: 230_000}, async t => {
    const sessions = await Promise.all(['orgbravo', 'orgalpha'].flatMap(tenant => [true, false].map(async whole => {
      const service = await center(t, tenant, 360_000);
      const job = await claim(service, whole);
      const table = whole ? 'td_safety_room_lease' : 'td_managed_lease';
      const active = service.app.db.prepare('SELECT leaseId,leaseUntil FROM ' + table + ' WHERE leaseUntil IS NOT NULL');
      const generations = new Set([service.app.center.health().directoryAt]);
      return {service, whole, job, active, generations, initial: job.leaseUntil};
    })));
    for (let cycle = 1; cycle <= 6; cycle++) {
      await delay(30_000);
      await Promise.all(sessions.map(async ({service, whole, job, active, generations}) => {
        const {result, sentAt} = await service.renew(job);
        const until = whole ? result : result.leaseUntil;
        assert.ok(sentAt < job.leaseUntil && until > job.leaseUntil);
        assert.deepEqual(active.all().map(row => [row.leaseId, row.leaseUntil]), [[job.lease.leaseId, until]]);
        job.leaseUntil = until;
        generations.add(service.app.center.health().directoryAt);
      }));
    }
    for (const {service, whole, job, active, generations, initial} of sessions) {
      assert.ok(Date.now() > initial && generations.size >= 4);
      assert.equal(service.responses.filter(code => code === 200).length, 7);
      assert.ok(service.responses.every(code => code === 200 || code === 503));
      service.app.replaceDevices([{...service.device, controlAccountIds: []}]);
      await assert.rejects(service.renew(job), error => [401, 403, 409].includes(error.status));
      assert.equal(active.all().length, 0);
      assert.equal(service.app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      t.diagnostic(service.tenant + (whole ? ' 整场' : ' 单户') + ' 续租 6 次，目录刷新 ' + (generations.size - 1) + ' 次');
    }
  });
