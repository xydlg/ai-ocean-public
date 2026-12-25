import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as drain} from 'node:timers/promises';
import test from 'node:test';

const origin = Date.parse('2026-12-22T12:00:00+08:00');
const reason = '复核本机演练场次';
const options = {timeout: 12_000};

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const load = part => import(`../${company}/src/${company}/${part}.mjs`);
  const {startCenter} = await load('server');
  const {createProjectReads} = await load('project-reads');
  const {oceanPaths} = await load('ocean-data');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import(`../${company}/scripts/${company}-demo-data.mjs`);
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const pair = {accountId: accountIds[0], roomId: demoAccounts[0].host.roomId};
  const action = type => ({action: type, reason, ...(type !== 'emergency' && pair)});

  async function setup(t, expiresAt = origin + 600_000) {
    let at = origin, gate, closed = false;
    const now = () => at;
    const directory = await mkdtemp(join(tmpdir(), 'safety-directory-'));
    const paths = [];
    const source = await startDemoSources({now, openedAt: origin - 600_000, standalone: true, observe: path => paths.push(path)});
    const ocean = {...source.ocean, async directory() {
      if (gate) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return source.ocean.directory();
    }};
    const token = randomUUID(), reader = randomUUID();
    const devices = [{id: 'admin', tokenHash: hash('sha256', token), accountIds, expiresAt},
      {id: 'reader', tokenHash: hash('sha256', reader), accountIds}];
    const app = await startCenter({directory, port: 0, now, ocean, devices, collectionAccountIds: accountIds,
      adminDeviceIds: ['admin'], canWrite: createProjectReads({shadow: true}).canWrite, intervalMs: 3_600_000,
      ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    const incoming = channel('http.server.request.start');
    let requests = 0, arrival;
    function onStart({request}) {
      if (request.socket.localPort !== Number(new URL(app.url).port) || request.url !== '/api/control') return;
      requests++;
      if (arrival) request.once('end', arrival.resolve);
    }
    incoming.subscribe(onStart);
    t.after(async () => {
      incoming.unsubscribe(onStart);
      gate?.release.resolve();
      await app.close();
      if (!closed) await source.close();
      await rm(directory, {recursive: true, force: true});
    });
    await app.center.tick();
    const post = async (request, key, signal) => {
      const response = await fetch(app.url + '/api/control', {method: 'POST', signal, redirect: 'error',
        headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'workspace', domain: 'safety', request})});
      await response.text();
      return response.status;
    };
    assert.equal(await post({action: 'list'}, token, t.signal), 200);
    const events = () => app.db.prepare("SELECT action,accountId FROM td_safety_event WHERE action IN ('takeover','resume','emergency') ORDER BY seq").all()
      .map(row => [row.action, row.accountId]);
    const blocks = () => app.db.prepare('SELECT code,accountId FROM td_safety_block ORDER BY accountId').all()
      .map(row => [row.code, row.accountId]);
    const writes = () => app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
    const state = () => ({events: events(), blocks: blocks(), writes: writes()});
    async function during(type, key = token) {
      const before = state(), count = requests, start = paths.length;
      gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
      at += 50_000;
      const round = app.center.tick();
      await gate.started.promise;
      assert.equal(app.center.health().directoryReady, true);
      arrival = Promise.withResolvers();
      const body = action(type);
      if (type === 'resume') Object.assign(body,
        app.db.prepare('SELECT eventId,version FROM td_safety_block_version WHERE accountId=?').get(pair.accountId));
      const result = post(body, key, t.signal);
      await arrival.promise;
      arrival = undefined;
      await drain();
      assert.deepEqual(state(), before);
      async function publish() {
        gate.release.resolve();
        await round;
        gate = undefined;
        assert.equal(requests, count + 1);
        for (const path of [oceanPaths.grants, oceanPaths.enterprise, oceanPaths.advertiser]) {
          assert.equal(paths.slice(start).filter(value => value === path).length, closed ? 0 : 1, path);
        }
      }
      return {result, publish, before};
    }
    return {during, state, reader, reads: () => paths.toSorted(),
      async collect() { at += 50_000; await app.center.tick(); },
      expire: () => { at = expiresAt; },
      revoke: () => app.replaceDevices(devices, null, {adminDeviceIds: [], stopLossAccountIds: []}),
      remove: () => app.replaceDevices(devices.slice(1)),
      fail: async () => { await source.close(); closed = true; }};
  }

  test(name + ' 目录复核期间接管、恢复和紧急停止各只提交一次，发布后按当前权限落库', options, async t => {
    const f = await setup(t), baseline = await setup(t);
    const events = [];
    for (const type of ['takeover', 'resume', 'emergency']) {
      const {result, publish} = await f.during(type);
      await publish();
      assert.equal(await result, 200);
      await baseline.collect();
      assert.deepEqual(f.reads(), baseline.reads());
      const affected = (type === 'emergency' ? accountIds : [pair.accountId]).map(id => [type, id]);
      events.push(...affected);
      assert.deepEqual(f.state(), {events, blocks: type === 'resume' ? [] : affected, writes: 0});
    }
  });

  for (const [change, title, expected] of [['revoke', '撤销管理员', 401], ['remove', '移除设备', 401],
    ['expire', '设备过期', 401], ['fail', '目录读取失败', 503]]) {
    test(name + ' 接管等待期间' + title + '，拒绝原请求且不产生接管记录', options, async t => {
      const f = await setup(t, origin + 55_000);
      const {result, publish, before} = await f.during('takeover');
      await f[change]();
      await publish();
      assert.equal(await result, expected);
      assert.deepEqual(f.state(), before);
    });
  }

  test(name + ' 非管理员直接拒绝，发布超时后紧急停止不补发', options, async t => {
    const f = await setup(t);
    const denied = await f.during('takeover', f.reader);
    assert.equal(await denied.result, 403);
    await denied.publish();
    const late = await f.during('emergency');
    assert.equal(await late.result, 503);
    await late.publish();
    assert.deepEqual(f.state(), denied.before);
  });
}
