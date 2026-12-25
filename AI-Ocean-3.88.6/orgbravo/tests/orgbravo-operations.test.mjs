import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createControl} from '../src/orgbravo/control.mjs';
import {requireAccess} from '../src/orgbravo/control-evidence.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {decisionEvidence, isAmountGrant, isRateGrant, managedContext, managedObject, managedReadings} from '../src/orgbravo/operations-evidence.mjs';
import {createLeases} from '../src/orgbravo/operations-leases.mjs';
import {createSafety} from '../src/orgbravo/safety.mjs';
import {initialPolicy, scopeOf} from '../src/orgbravo/team-policy.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';

const accountId = '9111000000000000001', roomId = '9111000000000000002', anchorId = '9111000000000000003';
const projectId = '9111000000000000004', unitId = '9111000000000000005', siblingId = '9111000000000000006';
const smartId = '9111000000000000007', taskId = '9111000000000000008', awemeId = 'Synthetic_008';
const linkedId = '9111000000000000009';
const unit = {accountId, roomId, edition: 'marketing', id: unitId, enabled: true};
const project = {accountId, roomId, edition: 'standard', id: smartId, enabled: false};
const task = {accountId, roomId, edition: 'task', id: taskId, enabled: true};
const pauseTask = {...task, enabled: false};
const runningTask = {enabled: true, status: 'ADJUSTING', reasons: ['ENABLE']};
const rate = {accountId, roomId, edition: 'task', id: taskId, rate: 35};
const prepare = (requestId, target) => ({action: 'prepare', requestId, target, source: 'manual'});
const commit = requestId => ({action: 'commit', requestId, confirmParentId: null});
const confirm = requestId => ({...commit(requestId), confirmParentId: projectId});
const permit = requestId => ({action: 'permit', requestId, observed: true});
const cancel = requestId => ({action: 'cancel', requestId});
const review = requestId => ({action: 'review', requestId});
const history = {action: 'history', accountId};
const release = leaseId => ({action: 'releaseManaged', accountId, roomId, leaseId});
const renew = leaseId => ({...release(leaseId), action: 'renewManaged'});
const claim = (leaseId, target) => ({...release(leaseId), action: 'claimManaged', durationMinutes: 10, maxActions: 2,
  targets: [{edition: target.edition, id: target.id, enable: target.enabled, pause: !target.enabled}]});
const managed = (leaseId, requestId, target) => ({...prepare(requestId, target), source: 'managed', leaseId});
const adjust = (leaseId, from, to) => ({...claim(leaseId, task), maxActions: 1,
  targets: [{edition: 'task', id: taskId, rateLimit: {from, to}}]});

function initial(at) {
  const ad = {projectId, awemeId, enabled: false, parentEnabled: false, budgetMode: 'BUDGET_MODE_DAY',
    budgetFen: 50000, bidField: 'bid', bidFen: 250, spendFen: 10, paid: 1};
  return {
    orderCount: 2,
    rooms: [{roomId, awemeId, anchorId, startedAt: at - 60_000, endedAt: null, status: 'LIVING',
      name: '合成专场', reportedSpendFen: 100}],
    detail: {partial: false, materials: [],
      standard: [{id: smartId, projectId: smartId, awemeId, enabled: true, bidFen: 37500, bidField: 'cpa_bid',
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 90000, spendFen: 80, paid: 1}],
      marketing: [{id: unitId, ...ad}, {id: siblingId, ...ad}],
      tasks: [{id: taskId, projectId: smartId, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'],
        settingType: 'RATIO', cpaBidRate: 20, deepBidRate: null, cpaRateOnly: true,
        rate: 20, budgetMode: 'BUDGET_MODE_SET', budgetFen: 60000, bidFen: 45000, spendFen: 50, paid: 1}]},
  };
}

async function lab(t, initialValues) {
  const root = mkdtempSync(join(tmpdir(), 'td-operations-'));
  const db = new DatabaseSync(join(root, 'center.sqlite'));
  const platform = new DatabaseSync(join(root, 'platform.sqlite'));
  const sessions = new Set(), gates = new Set(), failures = [], scopes = [];
  let time = Date.UTC(2026, 0, 1, 17, 20);
  const now = () => time;
  platform.exec(`CREATE TABLE source(body TEXT);
    CREATE TABLE authorization(deviceId TEXT, accountId TEXT, PRIMARY KEY(deviceId,accountId));
    CREATE TABLE events(kind TEXT, body TEXT);`);
  const {taskRunning, ...values} = initialValues ?? {};
  const seed = initial(time);
  if (taskRunning) Object.assign(seed.detail.tasks[0], runningTask);
  platform.prepare('INSERT INTO source VALUES(?)').run(JSON.stringify({...seed, ...values}));
  const grant = platform.prepare('INSERT INTO authorization VALUES(?,?)');
  for (const device of ['one', 'two']) grant.run(device, accountId);
  const controlIdsFor = device => platform.prepare('SELECT accountId FROM authorization WHERE deviceId=?')
    .all(device).map(row => row.accountId);
  const data = () => JSON.parse(platform.prepare('SELECT body FROM source').get().body);
  const update = platform.prepare('UPDATE source SET body=?');
  function change(edit) {
    const value = data();
    edit(value.detail, value.rooms, value);
    update.run(JSON.stringify(value));
  }
  const event = platform.prepare('INSERT INTO events VALUES(?,?)');
  const events = () => platform.prepare('SELECT kind FROM events ORDER BY rowid').all().map(row => row.kind);
  const writes = () => platform.prepare("SELECT body FROM events WHERE kind!='详情' ORDER BY rowid")
    .all().map(row => JSON.parse(row.body));

  function hold(kind) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), closed = Promise.withResolvers();
    gates.add({kind, entered, release, closed});
    return {ready: entered.promise, resume: release.resolve, closed: closed.promise};
  }
  async function pause(kind, res) {
    const gate = [...gates].find(item => item.kind === kind && !item.busy);
    if (!gate) return;
    gate.busy = true;
    res.once('close', gate.closed.resolve);
    gate.entered.resolve();
    await gate.release.promise;
    gates.delete(gate);
  }
  const outcomes = [];
  function execute(body) {
    const {layer, edition, id, enabled, rate, budgetFen, bidFen} = body;
    assert.equal(body.accountId, accountId);
    const fields = budgetFen !== undefined ? ['budgetFen', 'budgetMode'] :
      bidFen !== undefined ? ['bidFen', 'bidField'] : [rate === undefined ? 'enabled' : 'rate'];
    assert.deepEqual(Object.keys(body).sort(), ['accountId', 'edition', 'id', 'layer', 'projectId', ...fields].sort());
    assert.equal(id, {task: taskId, standard: smartId, marketing: unitId}[edition]);
    assert.equal(body.projectId, edition === 'marketing' ? projectId : smartId);
    change(detail => {
      const row = detail[edition === 'task' ? 'tasks' : edition][0];
      if (edition !== 'marketing' || layer !== 'project') {
        assert.equal(layer, {task: 'task', standard: 'project', marketing: 'promotion'}[edition]);
      }
      if (budgetFen !== undefined || bidFen !== undefined) {
        assert.equal(body[fields[1]], row[fields[1]]);
        row[fields[0]] = body[fields[0]];
      } else if (edition === 'standard') {
        row.enabled = enabled;
      } else if (layer === 'project') {
        assert.equal(detail.marketing[0].enabled, true);
        assert.equal(detail.marketing[1].enabled, false);
        assert.equal(enabled, true);
        for (const row of detail.marketing) row.parentEnabled = enabled;
      } else if (layer === 'promotion') {
        detail.marketing[0].enabled = enabled;
      } else if (rate !== undefined) {
        assert.ok(Number.isInteger(rate) && rate >= 5 && rate <= 50);
        detail.tasks[0].rate = detail.tasks[0].cpaBidRate = rate;
        detail.tasks[0].bidFen = detail.standard[0].bidFen * (100 + rate) / 100;
      } else {
        Object.assign(detail.tasks[0], {enabled, status: enabled ? 'ADJUSTING' : 'UNADJUSTED',
          reasons: enabled ? [] : ['DISABLE']});
      }
    });
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const send = value => res.end(JSON.stringify(value));
      if (req.method === 'GET') {
        if (url.pathname === '/directory') return send(controlIdsFor('two').map(accountId => ({accountId, company: 'orgbravo'})));
        if (url.pathname === '/costs') return send(url.searchParams.getAll('id').map(accountId => ({accountId, spendFen: data().dailyFen ?? 100})));
        if (url.pathname === '/awemes') return send([{awemeId}]);
        if (url.pathname === '/rooms') return send(data().rooms);
        if (url.pathname === '/orders') {
          const {orderCount, orderPartial, asOf, omitBasis, basisCount} = data();
          const queries = JSON.parse(url.searchParams.get('queries'));
          const cutoffs = JSON.parse(url.searchParams.get('cutoffs'));
          return send({asOf: asOf ?? now(), partial: !!orderPartial,
            rows: queries.map((query, i) => {
              const through = cutoffs?.[i];
              const paired = !omitBasis && !orderPartial && through != null && through <= (asOf ?? now());
              return {...query, partial: !!orderPartial, count: orderCount,
                ...(paired && {basis: {through, count: basisCount ?? orderCount}})};
            })});
        }
        const scoped = url.pathname === '/control';
        if (!scoped) assert.equal(url.pathname, '/detail');
        assert.ok(controlIdsFor('two').includes(url.searchParams.get('accountId')));
        assert.equal(url.searchParams.get('day'), beijingDay(now()));
        if (scoped) scopes.push(Object.fromEntries(url.searchParams));
        event.run('详情', null);
        await pause('详情', res);
        const {detail} = data();
        if (scoped) {
          if (url.searchParams.get('edition') === 'marketing') detail.standard = detail.tasks = [];
          else detail.marketing = [];
          for (const item of [...detail.standard, ...detail.marketing, ...detail.tasks]) {
            Object.assign(item, {spendFen: null, shows: null, clicks: null, paid: null});
          }
        }
        return send(detail);
      }
      assert.equal(req.method, 'POST');
      assert.equal(url.pathname, '/submit');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      event.run(body.layer, raw);
      const outcome = outcomes.shift();
      if (!['拒绝', '未生效'].includes(outcome)) execute(body);
      await pause(body.layer, res);
      if (outcome === '断线') return res.destroy();
      return send({ok: outcome !== '拒绝'});
    } catch (error) {
      failures.push(error);
      res.writeHead(422).end();
    }
  });
  let center;
  t.after(async () => {
    for (const gate of gates) gate.release.resolve();
    for (const session of sessions) await session.close();
    await center?.close();
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await done;
    platform.close();
    db.close();
    rmSync(root, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(path, options) {
    const response = await fetch(origin + path, {...options, redirect: 'error'});
    assert.equal(response.status, 200);
    return response.json();
  }
  const ocean = {
    directory: () => request('/directory'), costs: ids => request('/costs?' + new URLSearchParams(ids.map(id => ['id', id]))),
    awemes: () => request('/awemes'), rooms: () => request('/rooms'),
    detail: (id, day) => request('/detail?' + new URLSearchParams({accountId: id, day})),
  };
  const orders = (queries, signal, cutoffs) => request('/orders?' + new URLSearchParams({
    queries: JSON.stringify(queries), cutoffs: JSON.stringify(cutoffs ?? null)}), {signal});
  center = createCenter({db, now, ocean, orders});
  await center.tick();
  assert.equal(center.snapshot('one', [accountId], accountId).accounts[0].stale, false);
  platform.exec('DELETE FROM events');
  const write = ({signal, ...input}) => request('/submit', {signal, method: 'POST', body: JSON.stringify(input)});
  function readDetail(accountId, day, identity, signal) {
    assert.ok(signal instanceof AbortSignal);
    const {id, edition, projectId, roomId, anchorId, awemeId} = identity;
    const params = new URLSearchParams({accountId, day, id, edition, projectId, roomId, anchorId, awemeId});
    return request('/control?' + params, {signal});
  }
  function open(device, api, projectPolicy) {
    const connection = new DatabaseSync(join(root, 'center.sqlite'));
    const services = {db: connection, now, snapshot: center.snapshot, readDetail, write: api ? write : null};
    function scopeFor(deviceId) {
      const ids = controlIdsFor(deviceId);
      const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
      return {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: deviceId};
    }
    const safety = projectPolicy && createSafety({...services, scopeFor, projectPolicy});
    const operations = createOperations({...services, safety, refresh: center.refresh, controlIdsFor});
    const session = {
      funds: body => safety.dispatch(device, body),
      request: body => operations.dispatch(device, body),
      managedAccounts: operations.managedAccounts,
      changes: () => connection.prepare('SELECT total_changes() AS n').get().n,
      async close() {
        await operations.close();
        await safety?.close();
        connection.close();
        sessions.delete(session);
      },
    };
    sessions.add(session);
    return session;
  }
  async function refresh() {
    center.refresh('one', [accountId], [accountId]);
    await center.tick();
  }
  return {db, center, now, data, write, open, change, events, writes, hold, refresh, outcomes, root, origin, scopes, controlIdsFor,
    link: () => grant.run('two', linkedId), includeLinked: () => grant.run('one', linkedId),
    advance: ms => { time += ms; },
    revoke: () => platform.prepare('DELETE FROM authorization WHERE deviceId=?').run('one'),
    allow: () => grant.run('one', accountId)};
}

test('正式操作严格限定字段、完整编号、来源、设备和控制户，预演与正式操作共用排他锁', async t => {
  const f = await lab(t);
  const one = f.open('one', true).request, two = f.open('two', true).request;
  const first = prepare('91000000000000000000000000000001', unit);
  for (const body of [null, {action: 'preview'}, {action: 'delete'}, {...first, source: 'auto'},
    {...first, requestId: '01'}, {...first, requestId: '1'.repeat(33)}, {...first, accountId},
    ...[{...unit, accountId: 1}, {...unit, id: '2.1'}, {...unit, roomId: '0'}, {...unit, enabled: 1},
      {...task, budgetFen: 1}, {...task, rate: 35}, {...rate, rate: 0}, {...rate, rate: 1.1}, {...rate, rate: '3'},
      {...rate, edition: 'marketing'}].map(target => ({...first, target})),
    {...prepare('9', rate), source: 'managed'}, {...commit('1'), confirmParentId: 7}, {...permit('1'), observed: 1},
    {...review('1'), enabled: true}, {...cancel('1'), accountId}, {...history, deviceId: 'one'}]) {
    await assert.rejects(one(body), {status: 400});
  }
  await assert.rejects(one({...first, source: 'managed'}), {status: 400});
  await assert.rejects(one(claim('1', unit)), {status: 409});
  await assert.rejects(one(prepare('1', {...task, accountId: '2'})), {status: 403});
  await assert.rejects(f.open('three', true).request(first), {status: 403});
  await assert.rejects(f.open('one', false).request(first), {status: 503});
  assert.deepEqual(await one(history), {ok: true, rows: []});
  const receipt = await one(first);
  assert.deepEqual(receipt, {ok: true, requestId: first.requestId, state: 'prepared', route: 'api', target: unit, projectId,
    previous: false, parentRequired: true, expiresAt: f.now() + 90_000, message: receipt.message, source: 'manual',
    activation: {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50000, bidField: 'bid', bidFen: 250, pricing: null,
      settingType: null, rate: null, cpaBidRate: null, deepBidRate: null, cpaRateOnly: null, parentDeliveryType: null,
      parentBudgetMode: null, parentBudgetFen: null, parentBidField: null, parentBidFen: null}, policyVersion: undefined,
    createdAt: f.now(), sentAt: null, observedAt: null});
  assert.match(receipt.message, /父项目/);
  assert.deepEqual(await one(first), receipt);
  await assert.rejects(one({...first, target: project}), {status: 409});
  await assert.rejects(two(prepare('2', project)), {status: 409});
  assert.deepEqual((await two(history)).rows, []);
  for (const body of [first, review(first.requestId), cancel(first.requestId), confirm(first.requestId)]) {
    await assert.rejects(two(body), {status: 403});
  }
  const preview = createControl({db: f.db, now: f.now, snapshot: f.center.snapshot});
  const response = await preview.dispatch('two', [accountId], {action: 'preview', ...task});
  preview.close();
  assert.equal(response.executable, false);
  assert.match(response.message, /已有调控授权/);
  assert.equal((await one(cancel(first.requestId))).state, 'cancelled');
  assert.equal((await one(confirm(first.requestId))).state, 'cancelled');
  await two(prepare('2', project));
  f.advance(90_000);
  assert.equal((await two(commit('2'))).state, 'expired');
  assert.deepEqual(f.events(), []);
});

test('标准版先开单元并独立回读，再开已明确确认的父项目，暂停只改单元', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  await send(prepare('1', unit));
  for (const body of [commit('1'), {...commit('1'), confirmParentId: smartId}, permit('1')]) {
    await assert.rejects(send(body), {status: 400});
  }
  assert.deepEqual(f.events(), []);
  const result = await send(confirm('1'));
  assert.equal(result.state, 'verified');
  assert.equal(result.observedAt, f.now());
  assert.deepEqual(f.events(), ['详情', 'promotion', '详情', 'project', '详情']);
  assert.deepEqual(f.writes(), ['promotion', 'project'].map(layer => ({
    accountId, edition: 'marketing', projectId, id: unitId, layer, enabled: true,
  })));
  assert.deepEqual(await send(confirm('1')), result);
  assert.deepEqual(await send(review('1')), result);
  await f.refresh();
  assert.equal((await send(prepare('2', unit))).state, 'unchanged');
  const stop = {...unit, enabled: false};
  await send(claim('101', stop));
  const prepared = await send(managed('101', '3', stop));
  assert.equal(prepared.previous, true);
  assert.equal(prepared.parentRequired, false);
  await assert.rejects(send(confirm('3')), {status: 400});
  const stopped = await send(commit('3'));
  assert.equal(stopped.source, 'managed');
  assert.equal(stopped.state, 'verified');
  assert.deepEqual(f.writes().map(row => row.layer), ['promotion', 'project', 'promotion']);
  assert.ok(f.data().detail.marketing.every(row => row.parentEnabled && !row.enabled));
  assert.deepEqual((await send(history)).rows.map(row => row.requestId), ['3', '2', '1']);
});

test('投放类型不支持开启父项目时提前拒绝联动，保留单独暂停单元的能力', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  f.change(detail => {
    for (const item of detail.marketing) item.parentDeliveryType = 'DURATION';
  });
  await f.refresh();
  await assert.rejects(send(prepare('1', unit)), /不支持开启标准版父项目/);
  assert.deepEqual(f.writes(), []);
  f.change(detail => { detail.marketing[0].enabled = true; });
  await f.refresh();
  await send(prepare('2', {...unit, enabled: false}));
  assert.equal((await send(commit('2'))).state, 'verified');
  assert.deepEqual(f.writes().map(row => row.layer), ['promotion']);
});

test('目标、兄弟开关、父项目、抖音号或在播证据变化时，提交前停止', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  const edits = [
    d => { d.marketing[0].enabled = true; },
    d => { d.marketing[1].enabled = true; },
    d => { d.marketing[1].id = '9'; },
    d => { d.marketing[0].parentEnabled = true; },
    d => { d.marketing[0].parentDeliveryType = 'DURATION'; },
    d => { d.marketing[0].awemeId = 'Different'; },
    d => { d.marketing[0].accountId = '9'; },
    d => { d.marketing[0].company = 'other'; },
    d => { d.marketing.push({...d.marketing[0]}); },
    d => { d.marketing[1].enabled = null; },
    d => { d.partial = true; },
    d => { delete d.materials; },
    d => { d.observedAt = f.now() - 1; },
  ];
  for (const [i, edit] of edits.entries()) {
    const key = String(i + 1);
    await send(prepare(key, unit));
    f.change(edit);
    assert.equal((await send(confirm(key))).state, 'failed');
    f.change(detail => {
      Object.assign(detail, initial(f.now()).detail);
      delete detail.observedAt;
    });
  }
  await send(prepare('20', unit));
  f.change((_, rooms) => { rooms[0].status = 'END'; rooms[0].endedAt = f.now(); });
  await f.refresh();
  assert.equal((await send(confirm('20'))).state, 'failed');
  await assert.rejects(send(prepare('21', task)), /在播/);
  assert.deepEqual(f.writes(), []);
});

test('人工调幅仅修改已核实的百分比，开关、预算和项目基价保持原值，启停授权只控制开关', async t => {
  const f = await lab(t, {taskRunning: true});
  const send = f.open('one', true).request;
  const original = f.data().detail.tasks[0];
  const start = await send(prepare('1', rate));
  assert.equal(start.previous, 20);
  assert.equal(start.parentRequired, false);
  assert.equal((await send(commit('1'))).state, 'verified');
  assert.deepEqual(f.writes(), [{accountId, edition: 'task', projectId: smartId, id: taskId, layer: 'task', rate: 35}]);
  assert.deepEqual(f.data().detail.tasks[0], {...original, rate: 35, cpaBidRate: 35, bidFen: 50625});
  await f.refresh();
  assert.equal((await send(prepare('2', rate))).state, 'unchanged');
  await assert.rejects(send(claim('101', task)), {status: 409, message: /整场放量授权/u});
  await send(claim('101', pauseTask));
  await assert.rejects(send(managed('101', '3', {...rate, rate: 32})), {status: 409});
  await send(managed('101', '3', pauseTask));
  assert.equal((await send(commit('3'))).state, 'verified');
  await send(release('101'));
  assert.deepEqual(f.writes()[1], {accountId, edition: 'task', projectId: smartId, id: taskId, layer: 'task', enabled: false});
  await f.refresh();
  assert.equal((await send(prepare('4', {...rate, rate: 20}))).previous, 35);
  f.change(d => { d.tasks[0].settingType = 'ABSOLUTE'; });
  assert.equal((await send(commit('4'))).state, 'failed');
  for (const patch of [{settingType: null}, {settingType: 'ABSOLUTE'}, {deepBidRate: 12}, {cpaBidRate: null},
    {cpaBidRate: 18}, {rate: 22.5, cpaBidRate: 22.5}, {enabled: null}, {status: 'TERMINAL'}, {reasons: ['ADJUST_DELETED']}]) {
    f.change(d => { d.tasks[0] = {...original, ...patch}; });
    await f.refresh();
    await assert.rejects(send(prepare('5', rate)), {status: 400});
  }
  assert.equal(f.writes().length, 2);
});

test('智擎只走 API，拒绝旧许可，提交在途或重启后始终只按原请求核实一次', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const first = f.open('one', true), send = first.request, other = f.open('two', true).request;
  await assert.rejects(f.open('one', false).request(prepare('1', project)), {status: 503});
  const receipt = await send(prepare('1', project));
  assert.equal(receipt.route, 'api');
  assert.equal(receipt.previous, true);
  await assert.rejects(send(permit('1')), {status: 400});
  f.change(d => { d.standard[0].enabled = false; });
  assert.equal((await send(commit('1'))).state, 'failed');
  assert.deepEqual(f.writes(), []);
  f.change(d => { d.standard[0].enabled = true; });
  await send(prepare('2', project));
  f.outcomes.push('断线');
  const gate = f.hold('详情');
  const submission = send(commit('2'));
  await gate.ready;
  await assert.rejects(send(commit('2')), {status: 409});
  gate.resume();
  const issued = await submission;
  assert.equal(issued.state, 'pending');
  const stored = f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get('2');
  assert.equal(stored.state, 'pending');
  assert.equal(stored.step, 1);
  for (const row of [await send(commit('2')), (await send(history)).rows[0]]) {
    assert.equal(row.state, 'pending');
    assert.equal(row.route, 'api');
    assert.equal(Object.hasOwn(row, 'permitUntil'), false);
  }
  await first.close();
  f.advance(100_000);
  await f.refresh();
  await assert.rejects(other(prepare('3', task)), {status: 409});
  const restored = f.open('one', false).request;
  f.change(d => { d.tasks[0].enabled = true; });
  assert.equal((await restored(review('2'))).state, 'pending');
  f.change(d => { d.tasks[0].enabled = false; });
  assert.equal((await restored(review('2'))).state, 'verified');
  await assert.rejects(restored(permit('2')), {status: 400});
  assert.deepEqual(f.writes(), [{accountId, edition: 'standard', id: smartId, layer: 'project', projectId: smartId, enabled: false}]);
});

test('旧智擎浏览器未决回执保留来源，重启后只读复核，禁止重新许可或切换通道重发', async t => {
  const f = await lab(t);
  const first = f.open('one', true);
  await first.request(prepare('1', project));
  f.db.prepare(`UPDATE td_control_receipt SET plan=json_remove(plan,'$.route'), state='pending',
    step=1, sentAt=?, reviewAfter=? WHERE requestId='1'`).run(f.now(), f.now() + 4000);
  await first.close();
  const send = f.open('one', true).request;
  assert.equal((await send(history)).rows[0].route, 'browser');
  await assert.rejects(send(permit('1')), {status: 400});
  assert.equal((await send(commit('1'))).state, 'pending');
  f.change(d => { d.standard[0].enabled = false; });
  assert.equal((await send(review('1'))).state, 'pending');
  f.advance(4000);
  assert.equal((await send(review('1'))).state, 'verified');
  assert.equal((await send(history)).rows[0].route, 'browser');
  assert.deepEqual(f.writes(), []);
});

test('提交前在途取消、撤权、到期和关闭均终止确认，其他设备不能冒用或恢复原授权', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const session = f.open('one', true), send = session.request;
  const peer = f.open('two', true).request;
  const begin = async key => {
    await send(prepare(key, task));
    const gate = f.hold('详情');
    const pending = send(commit(key));
    await gate.ready;
    await assert.rejects(peer(cancel(key)), {status: 403});
    await assert.rejects(peer(prepare('9', project)), {status: 409});
    return {pending, gate};
  };
  const first = await begin('1');
  assert.equal((await send(cancel('1'))).state, 'cancelled');
  assert.equal((await first.pending).state, 'cancelled');
  first.gate.resume();
  const second = await begin('2');
  f.revoke();
  second.gate.resume();
  await assert.rejects(second.pending, {status: 403});
  await assert.rejects(send(history), {status: 403});
  f.allow();
  assert.equal((await send(commit('2'))).state, 'cancelled');
  const third = await begin('3');
  f.advance(90_000);
  third.gate.resume();
  assert.equal((await third.pending).state, 'expired');
  const fourth = await begin('4');
  await session.close();
  assert.equal((await fourth.pending).state, 'cancelled');
  fourth.gate.resume();
  await assert.rejects(send(history), {status: 503});
  const restored = f.open('one', true).request;
  assert.equal((await restored(commit('4'))).state, 'cancelled');
  assert.deepEqual(f.writes(), []);
});

test('撤权优先于在途确认和未决户锁，原设备收到 403，仍有权限的设备按户锁返回 409', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const send = f.open('one', true).request, peer = f.open('two', true).request;
  await send(prepare('1', unit));
  const gate = f.hold('详情');
  const pending = assert.rejects(send(confirm('1')), {status: 403});
  await gate.ready;
  f.revoke();
  await assert.rejects(send(prepare('2', unit)), {status: 403});
  await pending;
  await gate.closed;
  gate.resume();
  for (const command of [prepare('1', unit), confirm('1'), cancel('1'), review('1'), history, claim('100', task)]) {
    await assert.rejects(send(command), {status: 403});
  }
  assert.deepEqual(f.writes(), []);
  assert.equal((await peer(prepare('2', unit))).state, 'prepared');
  assert.equal((await peer(cancel('2'))).state, 'cancelled');
  f.allow();
  assert.equal((await send(review('1'))).state, 'cancelled');
  f.outcomes.push('断线');
  await send(prepare('3', task));
  assert.equal((await send(commit('3'))).state, 'pending');
  f.revoke();
  for (const command of [prepare('4', task), prepare('3', task), commit('3'), review('3'), history, claim('101', task)]) {
    await assert.rejects(send(command), {status: 403});
  }
  await assert.rejects(peer(prepare('4', task)), {status: 409});
  f.allow();
  await assert.rejects(send(prepare('4', task)), {status: 409});
  assert.equal((await send(review('3'))).state, 'verified');
  assert.equal(f.writes().length, 1);
});

test('首层发送后取消、撤权或关闭保留未决回执，复核只核实单元且永不续开父项目', {timeout: 10_000}, async t => {
  for (const action of ['取消', '撤权', '关闭']) {
    const f = await lab(t);
    const first = f.open('one', true), send = first.request;
    await send(prepare('1', unit));
    const gate = f.hold('promotion');
    const pending = send(confirm('1'));
    await gate.ready;
    assert.equal((await send(confirm('1'))).state, 'pending');
    assert.equal((await send(review('1'))).state, 'pending');
    if (action === '取消') assert.equal((await send(cancel('1'))).state, 'pending');
    if (action === '撤权') f.revoke();
    if (action === '关闭') await first.close();
    gate.resume();
    if (action === '撤权') {
      await assert.rejects(pending, {status: 403});
      f.allow();
    } else {
      assert.equal((await pending).state, 'pending');
    }
    if (action !== '关闭') await first.close();
    const restored = f.open('one', true).request;
    assert.equal((await restored(review('1'))).state, 'partial');
    assert.equal((await restored(confirm('1'))).state, 'partial');
    assert.deepEqual(f.writes().map(w => w.layer), ['promotion']);
    assert.equal(f.data().detail.marketing[0].parentEnabled, false);
  }
});

test('断线或回读冲突阻止重发，重开后仅可按原请求和原归属复核，结束场次仍可只读核实', async t => {
  const f = await lab(t);
  const first = f.open('one', true), send = first.request;
  f.outcomes.push('断线');
  await send(prepare('1', task));
  const pending = await send(commit('1'));
  assert.equal(pending.state, 'pending');
  assert.equal(pending.sentAt, f.now());
  assert.deepEqual(f.events(), ['详情', 'task']);
  assert.deepEqual(await send(commit('1')), pending);
  await first.close();
  f.advance(180_000);
  f.change((d, rooms) => {
    rooms[0].status = 'END';
    rooms[0].endedAt = f.now();
    d.standard[0].awemeId = 'Synthetic_009';
  });
  await f.refresh();
  const restored = f.open('one', false).request;
  assert.equal((await restored(review('1'))).state, 'pending');
  f.change(d => { d.standard[0].awemeId = awemeId; d.tasks[0].enabled = false; });
  assert.equal((await restored(review('1'))).state, 'pending');
  f.change(d => { d.tasks[0].enabled = true; });
  const receipt = await restored(review('1'));
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.observedAt, f.now());
  assert.equal(receipt.previous, false);
  assert.equal((await restored(commit('1'))).state, 'verified');
  assert.equal(f.writes().length, 1);
});

test('明确拒绝且原值未变才结束失败，平台回执与读数冲突保留未决，兄弟变化阻断父级提交', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  f.outcomes.push('拒绝', '未生效');
  await send(prepare('1', task));
  assert.equal((await send(commit('1'))).state, 'failed');
  await f.refresh();
  await send(prepare('2', task));
  assert.equal((await send(commit('2'))).state, 'pending');
  assert.equal((await send(review('2'))).state, 'pending');
  f.change(d => { Object.assign(d.tasks[0], {enabled: true, status: 'ADJUSTING', reasons: []}); });
  assert.equal((await send(review('2'))).state, 'verified');
  await f.refresh();
  await send(prepare('3', unit));
  const gate = f.hold('promotion');
  const pending = send(confirm('3'));
  await gate.ready;
  f.change(d => { d.marketing[1].enabled = true; });
  gate.resume();
  assert.equal((await pending).state, 'pending');
  assert.equal((await send(review('3'))).state, 'pending');
  f.change(d => { d.marketing[1].enabled = false; });
  assert.equal((await send(review('3'))).state, 'partial');
  await f.refresh();
  const onlyParent = await send(prepare('4', unit));
  assert.equal(onlyParent.parentRequired, true);
  assert.equal(onlyParent.previous, true);
  await assert.rejects(send(commit('4')), {status: 400});
  assert.equal((await send(confirm('4'))).state, 'verified');
  assert.deepEqual(f.writes().map(w => w.layer), ['task', 'task', 'promotion', 'project']);
});

test('无明确的任务自身开关时拒绝启停和调价，过期或跨场的明细不能提交', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  const original = f.data().detail.tasks[0];
  for (const patch of [{enabled: null}, {enabled: true, reasons: ['PROJECT_PAUSED']},
    {enabled: true, reasons: ['DISABLE']}, {enabled: true, status: 'UNKNOWN', reasons: []},
    {status: 'UNKNOWN'}, {status: null, reasons: null}, {enabled: true, status: 'UNKNOWN', reasons: ['ENABLE']},
    {reasons: ['DISABLE', 'PROJECT_COMPLETED']}, {reasons: ['DISABLE', 'PROJECT_TERMINATED']},
    {reasons: ['DISABLE_BY_QUOTA']}, {reasons: ['DISABLE', 'ENABLE']}, {reasons: 'DISABLE'}]) {
    f.change(d => { d.tasks[0] = {...original, ...patch}; });
    await f.refresh();
    await assert.rejects(send(prepare('1', rate)), {status: 400});
    await assert.rejects(send(prepare('1', task)), {status: 400});
  }
  f.change(d => { d.tasks[0] = original; });
  await f.refresh();
  f.advance(120_000);
  await assert.rejects(send(prepare('2', project)), /过期/);
  await f.refresh();
  await send(prepare('2', project));
  f.change((_, rooms) => { rooms[0].roomId = '9111000000000000099'; });
  await f.refresh();
  const changed = await send(commit('2'));
  assert.equal(changed.state, 'failed');
  assert.equal(Object.hasOwn(changed, 'permitUntil'), false);
  assert.deepEqual(f.writes(), []);
});

test('明确拒绝调价时先回读，原值未变释放户锁，读数冲突按原请求复核', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  f.outcomes.push('拒绝', '拒绝');
  await send(prepare('1', rate));
  assert.equal((await send(commit('1'))).state, 'failed');
  assert.deepEqual(f.events(), ['详情', 'task', '详情']);
  assert.equal(f.data().detail.tasks[0].rate, 20);
  await f.refresh();
  await send(prepare('2', rate));
  const gate = f.hold('task');
  const pending = send(commit('2'));
  await gate.ready;
  f.change(d => { d.tasks[0].rate = d.tasks[0].cpaBidRate = rate.rate; });
  gate.resume();
  assert.equal((await pending).state, 'pending');
  assert.equal((await send(review('2'))).state, 'pending');
  f.change(d => { d.tasks[0].bidFen = 50625; d.tasks[0].budgetFen++; });
  assert.equal((await send(review('2'))).state, 'pending');
  f.change(d => { d.tasks[0].budgetFen--; });
  assert.equal((await send(review('2'))).state, 'verified');
  assert.equal(f.writes().length, 2);
});

test('独立读数在北京时间跨日后作废，写前原值及父项目出价必须仍与预留一致', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  await send(prepare('1', rate));
  f.change(d => { d.standard[0].bidFen = 2700; });
  assert.equal((await send(commit('1'))).state, 'failed');
  f.advance(22 * 3_600_000 + 39 * 60_000 + 59_000);
  await f.center.tick();
  await f.refresh();
  await send(prepare('2', task));
  const gate = f.hold('详情');
  const pending = send(commit('2'));
  await gate.ready;
  f.advance(1_000);
  gate.resume();
  assert.equal((await pending).state, 'failed');
  assert.deepEqual(f.writes(), []);
});

test('托管写入后进程立即退出，重启废止租约，SQLite 保留原请求，复核始终只提交一次', {timeout: 10_000}, async t => {
  const f = await lab(t, {taskRunning: true});
  const script = `
    import {DatabaseSync} from 'node:sqlite';
    import {join} from 'node:path';
    import {createCenter} from './src/orgbravo/center.mjs';
    import {createOperations} from './src/orgbravo/operations.mjs';
    process.once('message', async ({root, origin, time, lease, reserve, submit}) => {
      const db = new DatabaseSync(join(root, 'center.sqlite'));
      const grants = new DatabaseSync(join(root, 'platform.sqlite'), {readOnly: true});
      const allowed = grants.prepare('SELECT accountId FROM authorization WHERE deviceId=?');
      const now = () => time;
      const get = async path => (await fetch(origin + path, {redirect: 'error'})).json();
      const ocean = {
        directory: () => get('/directory'), costs: ids => get('/costs?' + new URLSearchParams(ids.map(id => ['id', id]))),
        awemes: () => get('/awemes'), rooms: () => get('/rooms'),
        detail: (accountId, day) => get('/detail?' + new URLSearchParams({accountId, day})),
      };
      const orders = (queries, signal, cutoffs) => get('/orders?' + new URLSearchParams({
        queries: JSON.stringify(queries), cutoffs: JSON.stringify(cutoffs ?? null)}));
      const center = createCenter({db, now, ocean, orders});
      await center.tick();
      const operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh,
        readDetail: ocean.detail, controlIdsFor: id => allowed.all(id).map(row => row.accountId),
        async write({signal, ...input}) {
          const reply = await fetch(origin + '/submit', {method: 'POST', body: JSON.stringify(input), signal, redirect: 'error'});
          if ((await reply.json()).ok) process.exit(77);
          throw new Error('合成写入失败');
        }});
      await operations.dispatch('one', lease);
      await operations.dispatch('one', reserve);
      await operations.dispatch('one', submit);
      process.exit(78);
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: new URL('..', import.meta.url), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 5_000,
  });
  const exit = once(child, 'exit');
  const lease = claim('901', pauseTask);
  child.send({root: f.root, origin: f.origin, time: f.now(), lease, reserve: managed('901', '1', pauseTask), submit: commit('1')});
  assert.deepEqual(await exit, [77, null]);
  const reopened = f.open('one', true);
  assert.deepEqual(reopened.managedAccounts('one', f.now()), new Set());
  const restored = reopened.request;
  const [lost] = (await restored(history)).rows;
  assert.equal(lost.state, 'pending');
  assert.equal(lost.source, 'managed');
  await assert.rejects(restored(renew('901')), {status: 409});
  assert.equal(lost.sentAt, f.now());
  assert.equal(lost.observedAt, null);
  assert.equal((await restored(commit('1'))).state, 'pending');
  await assert.rejects(f.open('two', true).request(prepare('2', unit)), {status: 409});
  const index = f.events().length;
  f.advance(10_000);
  assert.equal((await restored(review('1'))).state, 'verified');
  assert.deepEqual(f.events().slice(index), ['详情']);
  await f.refresh();
  await assert.rejects(restored(lease), {status: 409});
  assert.equal((await restored(claim('902', pauseTask))).leaseId, '902');
  assert.equal(f.writes().length, 1);
});

test('人工调幅按产品范围核实原增幅和目标，仅容忍原读数的浮点误差，逐项复核浅层出价模式', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  const original = f.data().detail.tasks[0];
  for (const value of [4, 51, 7.000000000000001, '30', 17.5, null, 0.3]) {
    await assert.rejects(send(prepare('1', {...rate, rate: value})), {status: 400});
  }
  for (const patch of [{cpaRateOnly: false}, {cpaRateOnly: undefined}, {cpaRateOnly: 1},
    ...[4, 51, 7.000000001].map(rate => ({rate, cpaBidRate: rate}))]) {
    f.change(d => { d.tasks[0] = {...original, ...patch}; });
    await f.refresh();
    await assert.rejects(send(prepare('1', rate)), {status: 400});
  }
  f.change(d => { d.tasks[0] = {...original, rate: 7.000000000000001, cpaBidRate: 7.000000000000001, bidFen: 40125}; });
  await f.refresh();
  const next = {...rate, rate: 30};
  assert.equal((await send(prepare('1', next))).previous, 7);
  assert.deepEqual(f.writes(), []);
  f.change(d => { d.tasks[0].cpaRateOnly = false; });
  assert.equal((await send(commit('1'))).state, 'failed');
  assert.deepEqual(f.writes(), []);
  f.change(d => { d.tasks[0] = original; });
  await f.refresh();
  for (const [key, previous, value, bidFen] of [['2', 20, 30, 48750], ['3', 30, 5, 39375],
    ['4', 5, 50, 56250], ['5', 50, 20, 45000]]) {
    const receipt = await send(prepare(key, {...rate, rate: value}));
    assert.equal(receipt.previous, previous);
    assert.equal(receipt.state, 'prepared');
    assert.equal((await send(commit(key))).state, 'verified');
    assert.deepEqual(f.writes().at(-1), {accountId, edition: 'task', projectId: smartId, id: taskId, layer: 'task', rate: value});
    assert.deepEqual(f.data().detail.tasks[0], {...original, rate: value, cpaBidRate: value, bidFen});
    await f.refresh();
  }
  assert.equal(f.writes().length, 4);
});

async function pricingLab(t, orderCount) {
  const f = await lab(t, {orderCount});
  f.change((detail, rooms, source) => {
    Object.assign(rooms[0], {name: '合成专场', reportedSpendFen: 100});
    source.orderCount = orderCount;
    Object.assign(detail.standard[0], {spendFen: 100, budgetFen: 90000});
    Object.assign(detail.tasks[0], {enabled: true, status: 'ADJUSTING', reasons: [], spendFen: 50, paid: 2});
  });
  await f.refresh();
  const view = f.center.snapshot('one', [accountId], accountId);
  assert.equal(view.rooms[0].orderCount, orderCount);
  assert.equal(view.rooms[0].partial, false);
  assert.deepEqual(view.rooms[0].costBasis, {firstAt: f.now(), through: f.now(), spendFen: 100,
    orderCount, unmatchedSpendFen: 0});
  return f;
}

test('调幅须核对原价与基价，原价按分取整，目标价出现零点几分或计算超限均拒绝', async t => {
  const f = await pricingLab(t, 1);
  const send = f.open('one', true).request;
  const next = {...rate, rate: 25};
  for (const [base, price] of [[null, 45000], [0, 0], [37500, null], [37500, 45001], [37500, 45000.5],
    [37501, 45001], [100_000_000_000_000, 120_000_000_000_000], [37500, Number.MAX_SAFE_INTEGER + 1]]) {
    f.change(d => { d.standard[0].bidFen = base; d.tasks[0].bidFen = price; });
    await f.refresh();
    await assert.rejects(send(prepare('1', next)), {status: 400});
    await assert.rejects(send(adjust('200', 20, 25)), {status: 409});
  }
  f.change(d => { d.standard[0].bidFen = 1020;
    Object.assign(d.tasks[0], {rate: 12, cpaBidRate: 12, bidFen: 1142}); });
  await f.refresh();
  await assert.rejects(send(prepare('1', {...rate, rate: 13})), {status: 400});
  await assert.rejects(send(adjust('200', 12, 13)), {status: 409});
  assert.equal((await send(prepare('1', next))).previous, 12);
  assert.equal((await send(commit('1'))).state, 'verified');
  assert.equal(f.data().detail.tasks[0].bidFen, 1275);
  assert.equal(f.writes().length, 1);
});

test('单次调幅只接受单个严格互斥的任务授权，原值与精确目标相差 1 至 5 个百分点', async t => {
  const f = await pricingLab(t, 2);
  const send = f.open('one', true).request;
  const body = adjust('201', 20, 25);
  const [item] = body.targets;
  const bad = [null, {edition: 'task', id: taskId}, {...item, id: 123}, {...item, id: '1'.repeat(33)},
    {...item, id: '00'}, {...item, enable: false}, {...item, pause: true}, {...item, edition: 'standard'},
    {...item, rate: 25}, {...item, rateLimit: {from: 20, to: 25, bidFen: 1}},
    ...[[20, 20], [4, 9], [46, 51], [20, 14], [20, 26], [20, 20.5], ['20', 25], [20, '25'], [20, null]]
      .map(([from, to]) => ({...item, rateLimit: {from, to}}))];
  for (const entry of bad) {
    assert.equal(isRateGrant(entry), false);
    await assert.rejects(send({...body, targets: [entry]}), {status: 400});
  }
  for (const [from, to] of [[5, 6], [45, 50], [50, 45], [10, 5]]) {
    assert.equal(isRateGrant({...item, rateLimit: {from, to}}), true);
  }
  const [toggle] = claim('201', task).targets;
  for (const input of [{...body, maxActions: 2}, {...body, targets: [item, item]},
    {...body, targets: [item, toggle]}, {...body, targets: [toggle, item]}]) {
    await assert.rejects(send(input), {status: 400});
  }
  await assert.rejects(send(adjust('201', 21, 25)), {status: 409});
  await assert.rejects(f.open('one', false).request(body), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('调幅租约限定设备、户、场次、任务、源值与唯一目标，禁止借用启停权限或改为人工', async t => {
  const f = await pricingLab(t, 2);
  const one = f.open('one', true).request, two = f.open('two', true).request;
  const next = {...rate, rate: 15};
  const reserve = managed('202', '1', next);
  await assert.rejects(one(adjust('202', 20, 25)), {status: 409, message: /整场放量授权/u});
  await one(adjust('202', 20, 15));
  await one(renew('202'));
  await assert.rejects(two(reserve), {status: 409});
  await assert.rejects(one({...reserve, target: {...next, accountId: linkedId}}), {status: 403});
  for (const target of [task, {...task, enabled: false}, {...next, roomId: '456'}, {...next, id: '123'},
    {...next, rate: 21}, {...next, rate: 19}, {...next, rate: 20}]) {
    await assert.rejects(one({...reserve, target}), {status: 409});
  }
  await assert.rejects(one(prepare('1', next)), {status: 409});
  await assert.rejects(one({...reserve, source: 'manual'}), {status: 400});
  const received = await one(reserve);
  assert.deepEqual(received.target, next);
  assert.equal(received.source, 'managed');
  assert.equal(received.previous, 20);
  assert.equal(received.parentRequired, false);
  assert.equal(received.state, 'prepared');
  assert.deepEqual(await one(reserve), received);
  await assert.rejects(one({...reserve, requestId: '2'}), {status: 409});
  await assert.rejects(one(prepare('1', next)), {status: 409});
  await assert.rejects(two(commit('1')), {status: 403});
  await assert.rejects(one(permit('1')), {status: 400});
  await assert.rejects(one(confirm('1')), {status: 400});
  assert.deepEqual(f.writes(), []);
  const submitted = await one(commit('1'));
  assert.equal(submitted.state, 'verified');
  assert.deepEqual(await one(commit('1')), submitted);
  assert.deepEqual(await one(reserve), submitted);
  assert.deepEqual((await one(history)).rows, [submitted]);
  await assert.rejects(one({...reserve, requestId: '3'}), {status: 409});
  await one(release('202'));
  assert.deepEqual(f.writes(), [{accountId, edition: 'task', id: taskId, projectId: smartId, layer: 'task', rate: 15}]);
  assert.equal(f.data().detail.tasks[0].bidFen, 43125);
  assert.equal(f.scopes.length, 2);
});

test('任务与项目必须都已开启，核验日指标、预算、实单和消耗时点，零单仅可授权下调', async t => {
  const f = await pricingLab(t, 0);
  const send = f.open('one', true).request;
  const original = f.data().detail;
  const decrease = adjust('203', 20, 15);
  await assert.rejects(send(adjust('203', 20, 21)), {status: 409});
  for (const edit of [d => { d.standard[0].enabled = false; },
    d => { Object.assign(d.tasks[0], {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']}); },
    d => { d.tasks[0].paid = null; }, d => { d.tasks[0].spendFen = null; },
    d => { d.standard[0].spendFen = null; }, d => { d.tasks[0].budgetFen = null; },
    d => { d.tasks[0].budgetFen = 50; }, d => { d.standard[0].budgetFen = 100; },
    d => { d.tasks[0].cpaRateOnly = false; }, d => { d.tasks[0].deepBidRate = 5; }]) {
    f.change(d => { Object.assign(d, structuredClone(original)); edit(d); });
    await f.refresh();
    await assert.rejects(send(decrease), {status: 409});
  }
  f.change(d => { Object.assign(d, original); });
  await f.refresh();
  await send(decrease);
  await send(managed('203', '1', {...rate, rate: 15}));
  assert.equal((await send(commit('1'))).state, 'verified');
  assert.equal(f.data().detail.tasks[0].bidFen, 43125);
  await send(release('203'));
  f.advance(120_000);
  f.change((_, rooms, source) => {
    rooms[0].reportedSpendFen += 10;
    source.orderCount = 3;
    source.asOf = f.now() - 1;
  });
  await f.refresh();
  assert.equal(f.center.snapshot('one', [accountId], accountId).rooms[0].orderCount, 3);
  await assert.rejects(send(adjust('204', 15, 20)), {status: 409});
  assert.equal(f.writes().length, 1);
});

test('单次调幅取消后不可换号，续期、预留和独立回读分别核验原价与项目归属', async t => {
  const f = await pricingLab(t, 2);
  const send = f.open('one', true).request;
  const next = {...rate, rate: 15};
  const original = f.data().detail;
  const reset = async () => { f.change(d => { Object.assign(d, original); }); await f.refresh(); };
  const reprice = d => { d.standard[0].bidFen = 38000; d.tasks[0].bidFen = 45600; };
  await send(adjust('205', 20, 15));
  await send(managed('205', '1', next));
  assert.equal((await send(cancel('1'))).state, 'cancelled');
  await assert.rejects(send(managed('205', '2', next)), {status: 409});
  await send(adjust('206', 20, 15));
  f.change(reprice);
  await f.refresh();
  await assert.rejects(send(renew('206')), {status: 409});
  await reset();
  await send(adjust('207', 20, 15));
  f.change(d => { d.standard[0].id = d.standard[0].projectId = d.tasks[0].projectId = '777'; });
  await f.refresh();
  await assert.rejects(send(managed('207', '3', next)), {status: 409});
  await reset();
  for (const [i, edit] of [reprice, d => { d.tasks[0].bidFen++; },
    d => { Object.assign(d.tasks[0], {rate: 21, cpaBidRate: 21, bidFen: 45375}); },
    d => { d.tasks[0].cpaRateOnly = false; }].entries()) {
    const lease = String(208 + i), requestId = String(4 + i);
    await send(adjust(lease, 20, 15));
    await send(managed(lease, requestId, next));
    f.change(edit);
    assert.equal((await send(commit(requestId))).state, 'failed');
    await reset();
    await assert.rejects(send(managed(lease, '100', next)), {status: 409});
  }
  assert.deepEqual(f.writes(), []);
});

async function growthLab(t) {
  const {detail} = initial(0);
  detail.marketing = [];
  const f = await lab(t, {detail});
  f.advance(60_000);
  const accountIds = [accountId], scope = {roomId, accountIds, leaseId: '8100'};
  const versions = {policyVersion: '78'.repeat(32), settingsVersion: '79'.repeat(32)};
  const caps = {maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000};
  const policy = {...versions, actions: ['disable', 'budgetFen', 'rate'], maxBudgetFen: 100000, maxBidFen: 50000,
    managedLimits: {budgetFen: {...caps, maxValueFen: 100000, maxIncreaseBps: 1000}}};
  const growth = {...versions, ...caps, mode: 'first', maxRoomSpendFen: 52500, maxAccountRiskFen: 52500,
    allowEnable: false, allowBid: false, allowRate: false, expiresAt: f.now() + 40 * 60_000};
  const session = f.open('one', true, policy);
  const {request: send, funds} = session;
  const goal = {targetCostFen: 5000, targetOrders: 50};
  for (let minute = 0; minute <= 10; minute++) {
    if (minute) f.advance(60_000);
    const spendFen = 38000 + minute * 1000;
    f.change((detail, rooms, source) => {
      Object.assign(source, {dailyFen: spendFen, orderCount: 10 + minute});
      Object.assign(rooms[0], {reportedSpendFen: spendFen, reportedPaid: source.orderCount});
      Object.assign(detail.standard[0], {spendFen, paid: source.orderCount, budgetFen: 50000, shows: 25000 + minute * 100});
    });
    await f.center.tick();
    await f.refresh();
    const sample = f.center.snapshot('one', accountIds, accountId);
    assert.equal(sample.rooms[0].costBasis.spendFen, spendFen);
    const lease = await funds(minute ? {action: 'renewRoom', ...scope} : {action: 'startRoom', ...scope, ...goal, growth});
    assert.equal(lease.leaseId, scope.leaseId);
    if (!minute) assert.deepEqual(lease.growth, growth);
    if (minute === 10) assert.ok(lease.strategyHistory.length >= 3);
  }
  const single = amountClaim('810', project, 'budgetFen', 50000, 52500);
  const claimUp = {...single, roomLeaseId: scope.leaseId, durationMinutes: 2};
  const view = f.center.snapshot('one', accountIds, accountId);
  const target = amountTarget(project, 'budgetFen', 52500);
  const readings = managedReadings(managedObject(view.accounts[0].detail, {...target, awemeId}));
  const decision = decisionEvidence(managedContext(view, view.rooms[0]), readings, target, single.leaseId, f.now() + 90_000);
  const reserve = {...managed(single.leaseId, '1', target), decision};
  await assert.rejects(send(single), {status: 409});
  return {...f, send, claimUp, reserve, stopRoom: () => funds({action: 'stopRoom', ...scope})};
}

test('整场双窗口核实后仅按项目额度与原授权上调预算，独立回读且重复提交不重发', async t => {
  const f = await growthLab(t);
  await assert.rejects(f.send({...f.claimUp, targets: [{edition: 'standard', id: smartId,
    budgetLimit: {from: 50000, to: 52501}}]}), {status: 409});
  await f.send(f.claimUp);
  await f.send(renew('810'));
  assert.equal((await f.send(f.reserve)).state, 'prepared');
  const plan = JSON.parse(f.db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get('1').plan);
  assert.equal(plan.growthIncreaseFen, 2500);
  assert.equal(plan.growthAuthorization.leaseId, f.claimUp.roomLeaseId);
  const result = await f.send(commit('1'));
  assert.equal(result.state, 'verified');
  assert.deepEqual(await f.send(commit('1')), result);
  assert.deepEqual(await f.send(review('1')), result);
  assert.equal(f.scopes.length, 2);
  assert.deepEqual(f.writes(), [{accountId, edition: 'standard', id: smartId, projectId: smartId, layer: 'project',
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 52500}]);
});

test('上调在申请、续租、预留和写前均核对分户实报与配对实单，调低和人工调幅仍可独立操作', async t => {
  for (const stage of ['申请', '续租', '预留', '写前']) {
    const f = await growthLab(t);
    const {send, claimUp, reserve} = f;
    if (stage !== '申请') await send(claimUp);
    if (stage === '写前') await send(reserve);
    f.advance(30_000);
    f.change((_, rooms, source) => { source.omitBasis = true; });
    await f.refresh();
    const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
    assert.equal(room.costBasis, null);
    assert.deepEqual([room.sessionSpendFen, room.orderCount, room.partial, room.ordersAt], [48000, 20, false, f.now()]);
    if (stage === '申请') await assert.rejects(send(claimUp), {status: 409});
    if (stage === '续租') await assert.rejects(send(renew('810')), {status: 409});
    if (stage === '预留') await assert.rejects(send(reserve), {status: 409});
    if (stage === '写前') {
      await assert.rejects(send(commit('1')), {status: 409});
      const receipt = await send(review('1'));
      assert.equal(receipt.state, 'cancelled');
      assert.equal(receipt.sentAt, null);
      assert.deepEqual(await send(review('1')), receipt);
      await assert.rejects(send(commit('1')), {status: 409});
    }
    await assert.rejects(send(renew('810')), {status: 409});
    assert.deepEqual(f.writes(), []);
    await f.stopRoom();
    f.change(detail => { Object.assign(detail.tasks[0], runningTask); });
    await f.refresh();
    await send(adjust('811', 20, 15));
    await send(managed('811', '2', {...rate, rate: 15}));
    assert.equal((await send(commit('2'))).state, 'verified');
    await send(release('811'));
    await f.refresh();
    await send(prepare('3', {...rate, rate: 20}));
    assert.equal((await send(commit('3'))).state, 'verified');
    assert.deepEqual(f.writes().map(row => row.rate), [15, 20]);
  }
});

test('核算后出现新增消耗、实单未配对、分户实报缺失或控制范围缺户时禁止托管上调', async t => {
  for (const mode of ['新增消耗', '零配对', '缺分户实报', '缺控制户']) {
    const f = await pricingLab(t, mode === '零配对' ? 0 : 2);
    const send = f.open('one', true).request;
    if (mode === '缺控制户') {
      f.link();
      f.advance(60_001);
    } else if (mode === '零配对') {
      f.advance(29_999);
      await f.refresh();
      f.advance(1);
      f.change((_, rooms, source) => { source.orderCount = 2; source.basisCount = 0; });
    } else {
      f.advance(1_000);
      f.change((_, rooms) => {
        if (mode === '新增消耗') rooms[0].reportedSpendFen++;
        else delete rooms[0].reportedSpendFen;
      });
    }
    if (mode === '零配对') await f.center.tick();
    else await f.refresh();
    const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
    if (mode === '新增消耗') {
      assert.equal(room.costBasis.unmatchedSpendFen, 1);
      assert.equal(room.costBasis.orderCount, 2);
    }
    if (mode === '零配对') {
      assert.equal(room.orderCount, 2);
      assert.equal(room.costBasis.orderCount, 0);
      assert.equal(room.costBasis.unmatchedSpendFen, 0);
    }
    if (mode === '缺分户实报') assert.deepEqual(room.spendByAccount, []);
    if (mode === '缺控制户') {
      const [complete] = f.center.snapshot('two', [accountId, linkedId], accountId).rooms;
      assert.deepEqual(complete.accountIds.toSorted(), [accountId, linkedId]);
      assert.equal(complete.costBasis.orderCount, 2);
      assert.equal(room.costBasis, null);
    }
    await assert.rejects(send(adjust('813', 20, 25)), {status: 409}, mode);
    assert.deepEqual((await send(history)).rows, []);
    assert.deepEqual(f.writes(), []);
  }
});

async function switchLab(t, target, omitBasis, source) {
  const f = await lab(t, {omitBasis});
  f.change(d => {
    d.standard[0].enabled = target.edition !== 'standard';
    for (const item of d.marketing) item.parentEnabled = true;
    if (source === 'managed') {
      const row = d[target.edition === 'task' ? 'tasks' : target.edition][0];
      Object.assign(row, target.edition === 'task' ? runningTask : {enabled: true});
    }
  });
  await f.refresh();
  const session = f.open('one', true);
  const send = session.request;
  await assert.rejects(send(claim('814', target)), {status: 409, message: /整场放量授权/u});
  await assert.rejects(send(renew('814')), {status: 409});
  const command = commit('1');
  if (source === 'manual') return {...f, send, command, reserve: prepare('1', target)};
  const stop = {...target, enabled: false};
  await send(claim('815', stop));
  await send(renew('815'));
  return {...f, send, command, reserve: managed('815', '1', stop)};
}

test('三类开关允许声明方向，缺少配对核算时拒绝托管开启，不影响人工开启和托管暂停', async t => {
  for (const target of [task, unit, {...project, enabled: true}]) {
    const f = await switchLab(t, target, true, 'manual');
    const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
    assert.equal(room.costBasis, null);
    assert.equal(room.partial, false);
    await assert.rejects(f.send(managed('814', '1', target)), {status: 409});
    await assert.rejects(f.send(renew('814')), {status: 409});
    assert.deepEqual((await f.send(history)).rows, []);
    assert.equal((await f.send(prepare('2', target))).state, 'prepared');
    assert.equal((await f.send(cancel('2'))).state, 'cancelled');
    assert.deepEqual(f.writes(), []);
  }
  const f = await switchLab(t, task, true, 'manual');
  await f.send(claim('815', project));
  await f.send(managed('815', '3', project));
  assert.equal((await f.send(commit('3'))).state, 'verified');
  assert.equal(f.writes().length, 1);
});

test('三类托管暂停在独立回读期间复核明细、整场和核算，只接受业务读数不变的后续采样',
  {timeout: 15_000}, async t => {
    for (const target of [task, unit, {...project, enabled: true}]) {
      for (const mode of ['明细变化', '整场变化', '采样回退', '采样前进']) {
        const f = await switchLab(t, target, false, 'managed');
        const earlierAt = f.now();
        const earlier = f.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountId).data;
        f.advance(30_000);
        await f.refresh();
        assert.equal((await f.send(f.reserve)).state, 'prepared');
        f.advance(10_000);
        const gate = f.hold('详情');
        const pending = f.send(f.command);
        await gate.ready;
        if (mode === '采样回退') {
          f.db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?').run(earlier, accountId);
        } else {
          f.advance(20_000);
          f.change((d, rooms, source) => {
            if (mode === '明细变化') d[target.edition === 'task' ? 'tasks' : target.edition][0].spendFen++;
            if (mode === '整场变化') source.orderCount++;
          });
          await f.refresh();
        }
        const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
        assert.equal(room.costBasis.orderCount, mode === '整场变化' ? 3 : 2);
        assert.equal(room.costBasis.through, mode === '采样回退' ? earlierAt : f.now());
        gate.resume();
        const receipt = await pending;
        if (mode === '采样前进') {
          assert.equal(receipt.state, 'verified');
          assert.equal(receipt.sentAt, f.now());
          assert.equal(f.writes().length, 1);
          assert.equal(receipt.route, 'api');
        } else {
          assert.equal(receipt.state, 'cancelled');
          assert.equal(receipt.sentAt, null);
          assert.equal(Object.hasOwn(receipt, 'permitUntil'), false);
          assert.deepEqual(await f.send(review('1')), receipt);
          await assert.rejects(f.send(f.command), {status: 409});
          await assert.rejects(f.send({...f.reserve, requestId: '2'}), {status: 409});
          assert.deepEqual(f.writes(), []);
        }
      }
    }
  });

test('托管暂停在独立回读超过 25 秒后拒绝发送，复核保留失败回执', async t => {
  const f = await switchLab(t, task, false, 'managed');
  assert.equal((await f.send(f.reserve)).state, 'prepared');
  const gate = f.hold('详情');
  const pending = f.send(f.command);
  await gate.ready;
  f.advance(25_001);
  gate.resume();
  const receipt = await pending;
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.sentAt, null);
  assert.deepEqual(await f.send(review('1')), receipt);
  assert.deepEqual(f.writes(), []);
});

test('人工开启首次回读按目标及智擎父项目核验实际配置，开关与经营快照未变时也不得使用旧配置',
  {timeout: 15_000}, async t => {
    const start = {...project, enabled: true};
    const fields = [[unit, 'marketing', 'budgetFen', 1000], [unit, 'marketing', 'bidFen', 5],
      [start, 'standard', 'bidFen', 37499], [start, 'standard', 'budgetFen', 18000],
      [task, 'standard', 'bidFen', 37501], [task, 'standard', 'budgetFen', 78000],
      [task, 'tasks', 'bidFen', 45001], [task, 'tasks', 'budgetFen', 15001],
      [task, 'tasks', 'budgetMode', 'BUDGET_MODE_INFINITE'], [task, 'tasks', 'settingType', 'ABSOLUTE'],
      [task, 'tasks', 'rate', 19], [task, 'tasks', 'cpaBidRate', 19], [task, 'tasks', 'deepBidRate', 5],
      [task, 'tasks', 'cpaRateOnly', false]];
    for (const [target, kind, key, value] of fields) {
      const f = await switchLab(t, target, false, 'manual');
      await f.send(f.reserve);
      const stored = f.db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get('1').plan;
      assert.doesNotMatch(stored, /audience|materials|reasons|targetCostFen|targetOrders/u);
      const gate = f.hold('详情');
      const pending = f.send(f.command);
      await gate.ready;
      f.change(d => { d[kind][0][key] = value; });
      const cached = f.center.snapshot('one', [accountId], accountId).accounts[0].detail;
      assert.notEqual(cached[kind][0][key], value);
      gate.resume();
      const result = await pending;
      assert.equal(result.state, 'failed', kind + '.' + key);
      assert.match(result.message, /请刷新后重新确认/u);
      assert.equal(result.sentAt, null);
      assert.equal(Object.hasOwn(result, 'permitUntil'), false);
      assert.deepEqual(await f.send(review('1')), result);
      await assert.rejects(f.send(renew('814')), {status: 409});
      assert.deepEqual(await f.send(f.command), result);
      await assert.rejects(f.send(managed('814', '1', target)), {status: 409});
      assert.equal(f.scopes.length, 1);
      assert.deepEqual(f.writes(), []);
    }
  });

test('配对单量变化、经营指标前进或独立回读的增幅不一致均阻断托管调幅，只有采样时间前进时可提交一次', async t => {
  for (const mode of ['配对单量', '当日新增消耗', '独立回读', '仅采样前进']) {
    const f = await pricingLab(t, 2);
    const send = f.open('one', true).request;
    f.advance(29_999);
    await f.refresh();
    f.advance(1);
    f.change((_, rooms, source) => { source.orderCount = 3; source.basisCount = 2; });
    await f.center.tick();
    const room = () => f.center.snapshot('one', [accountId], accountId).rooms[0];
    assert.deepEqual([room().orderCount, room().costBasis.orderCount], [3, 2]);
    await send(adjust('817', 20, 15));
    await send(managed('817', '1', {...rate, rate: 15}));
    f.advance(10_000);
    const gate = f.hold('详情');
    const pending = send(commit('1'));
    await gate.ready;
    if (mode === '独立回读') {
      f.change(d => { d.tasks[0].rate = 22; });
    } else {
      f.advance(19_999);
      f.change((d, rooms, source) => {
        if (mode === '当日新增消耗') d.tasks[0].spendFen++;
        if (mode === '配对单量') source.basisCount = 3;
      });
      await f.refresh();
      f.advance(1);
      await f.center.tick();
      assert.equal(room().orderCount, 3);
      assert.equal(room().costBasis.orderCount, mode === '配对单量' ? 3 : 2);
    }
    gate.resume();
    const result = await pending;
    if (mode === '仅采样前进') {
      assert.equal(result.state, 'verified');
      assert.deepEqual(f.writes().map(row => row.rate), [15]);
      assert.equal(f.scopes.length, 2);
    } else {
      assert.equal(result.state, mode === '独立回读' ? 'failed' : 'cancelled');
      assert.equal(result.sentAt, null);
      await assert.rejects(send(renew('817')), {status: 409});
      await assert.rejects(send(commit('1')), {status: 409});
      assert.deepEqual(f.writes(), []);
    }
    assert.deepEqual(await send(review('1')), result);
  }
});

test('分户存档金额差一分、签名与来源不符时不使用订单总数申请托管上调', async t => {
  const f = await pricingLab(t, 2);
  const send = f.open('one', true).request;
  const data = JSON.parse(f.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountId).data);
  const [sample] = data.rooms.rows;
  assert.equal(sample.orders.basis.fen, 100);
  sample.orders.basis.fen--;
  f.db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?').run(JSON.stringify(data), accountId);
  const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
  assert.deepEqual([room.sessionSpendFen, room.orderCount, room.partial, room.costBasis], [100, 2, false, null]);
  await assert.rejects(send(adjust('818', 20, 25)), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('分户配对采样满 120 秒，即使订单仍在时限内且最新实报同额也不得托管开启', async t => {
  const f = await lab(t);
  f.advance(29_999);
  await f.refresh();
  f.advance(1);
  await f.center.tick();
  const asOf = f.now();
  f.change((_, rooms, source) => { source.asOf = asOf; });
  f.advance(119_999);
  await f.refresh();
  const [room] = f.center.snapshot('one', [accountId], accountId).rooms;
  assert.equal(room.ordersAt, asOf);
  assert.equal(room.spendByAccount[0].at, f.now());
  assert.deepEqual(room.costBasis, {firstAt: f.now() - 120_000, through: f.now() - 120_000,
    spendFen: 100, orderCount: 2, unmatchedSpendFen: 0});
  const send = f.open('one', true).request;
  await assert.rejects(send(claim('819', task)), {status: 409, message: /整场放量授权/u});
  await assert.rejects(send(managed('819', '1', task)), {status: 409});
  await assert.rejects(send(renew('819')), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('同一设备有两个控制户且对象编号相同时，单次调幅仍限原始广告户，失去完整场次数据时撤销', async t => {
  const f = await pricingLab(t, 2);
  f.link();
  f.advance(60_001);
  await f.center.tick();
  await f.refresh();
  const send = f.open('two', true).request;
  const next = {...rate, rate: 15};
  const view = f.center.snapshot('two', [accountId, linkedId], linkedId);
  assert.deepEqual(view.rooms[0].accountIds.toSorted(), [accountId, linkedId]);
  assert.equal(view.accounts.find(row => row.accountId === linkedId).detail.tasks[0].id, next.id);
  await send(adjust('214', 20, 15));
  await assert.rejects(send(managed('214', '1', {...next, accountId: linkedId})), {status: 409});
  await assert.rejects(send({...renew('214'), accountId: linkedId}), {status: 409});
  await assert.rejects(send({...release('214'), accountId: linkedId}), {status: 409});
  await assert.rejects(send(prepare('2', {...next, accountId: linkedId})), {status: 409});
  assert.equal((await send(managed('214', '1', next))).state, 'prepared');
  f.advance(30_000);
  f.change((_, rooms, source) => { source.orderPartial = true; rooms[0].reportedSpendFen++; });
  await f.refresh();
  await assert.rejects(send(renew('214')), {status: 409});
  assert.equal((await send(review('1'))).state, 'cancelled');
  assert.deepEqual(f.writes(), []);
});

test('调幅续租保留最新指标，写前回读期间本场消耗或实单变化、日指标回退、预算耗尽、撤权均不送出', {timeout: 10_000}, async t => {
  for (const change of ['回退', '预算', '消耗', '实单', '撤权']) {
    const f = await pricingLab(t, 2);
    const send = f.open('one', true).request;
    const next = {...rate, rate: 15};
    await send(adjust('215', 20, 15));
    f.advance(30_000);
    f.change((d, rooms, source) => {
      d.tasks[0].spendFen = 70;
      rooms[0].reportedSpendFen = 150;
      source.orderCount = 3;
    });
    await f.refresh();
    assert.equal(f.center.snapshot('one', [accountId], accountId).accounts[0].detail.tasks[0].spendFen, 70);
    await send(renew('215'));
    assert.equal((await send(managed('215', '1', next))).state, 'prepared');
    f.advance(10_000);
    const gate = f.hold('详情');
    const pending = send(commit('1'));
    await gate.ready;
    if (change === '撤权') {
      f.revoke();
      await assert.rejects(pending, {status: 403});
      await gate.closed;
      f.allow();
      gate.resume();
    } else {
      f.advance(20_000);
      f.change((d, rooms, source) => {
        if (change === '消耗') rooms[0].reportedSpendFen++;
        if (change === '实单') source.orderCount++;
        if (change === '预算') d.tasks[0].spendFen = d.tasks[0].budgetFen;
        if (change === '回退') d.tasks[0].spendFen--;
      });
      await f.refresh();
      const sample = f.center.snapshot('one', [accountId], accountId);
      const [observed] = sample.rooms;
      const [observedTask] = sample.accounts[0].detail.tasks;
      assert.equal(observedTask.deductibleSpendFen ?? observedTask.spendFen, f.data().detail.tasks[0].spendFen);
      assert.equal(observed.ordersAt, f.now());
      assert.equal(observed.orderCount, change === '实单' ? 4 : 3);
      assert.equal(observed.sessionSpendFen, change === '消耗' ? 151 : 150);
      gate.resume();
      assert.equal((await pending).state, 'cancelled', change);
    }
    await assert.rejects(send(managed('215', '2', next)), {status: 409});
    assert.equal((await send(review('1'))).state, 'cancelled');
    assert.deepEqual(f.writes(), []);
  }
});

test('调幅回读的任务价格或项目基价不符时持续锁户，重启仅复核原请求，旧授权不影响新操作', {timeout: 10_000}, async t => {
  const f = await pricingLab(t, 2);
  const session = f.open('one', true), send = session.request, peer = f.open('two', true).request;
  const next = {...rate, rate: 15};
  await send(adjust('212', 20, 15));
  await send(managed('212', '1', next));
  const gate = f.hold('task');
  const pending = send(commit('1'));
  await gate.ready;
  f.change(d => { d.tasks[0].bidFen--; });
  gate.resume();
  assert.equal((await pending).state, 'pending');
  await assert.rejects(send(renew('212')), {status: 409});
  await session.close();
  const restored = f.open('one', true).request;
  assert.equal((await restored(review('1'))).state, 'pending');
  assert.equal((await restored(commit('1'))).state, 'pending');
  f.change(d => { d.standard[0].bidFen = 38000; d.tasks[0].bidFen = 43700; });
  await f.refresh();
  assert.equal((await restored(review('1'))).state, 'pending');
  await assert.rejects(peer(prepare('2', task)), {status: 409});
  await assert.rejects(peer(adjust('213', 15, 10)), {status: 409});
  f.change(d => { d.standard[0].bidFen = 37500; d.tasks[0].bidFen = 43125; });
  assert.equal((await restored(review('1'))).state, 'verified');
  f.advance(120_000);
  await f.refresh();
  await peer(adjust('213', 15, 10));
  assert.equal((await restored(cancel('1'))).state, 'verified');
  await assert.rejects(restored(release('212')), {status: 409});
  assert.equal((await peer(renew('213'))).leaseId, '213');
  await peer(release('213'));
  assert.equal(f.writes().length, 1);
});

test('托管申请严格校验白名单、方向和期限，禁止未持有租约的调控和网页字段', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  const body = claim('1001', pauseTask);
  const [entry] = body.targets;
  for (const input of [{...body, roomId: 1}, {...body, accountId: '0'}, {...body, leaseId: '1'.repeat(33)},
    {...body, maxActions: 11}, {...body, maxActions: 0}, {...body, durationMinutes: 121},
    {...body, durationMinutes: 0.5}, {...body, targets: []}, {...body, targets: [entry, entry]},
    {...body, targets: [{...entry, pause: false}]}, {...body, targets: [{...entry, pause: 1}]},
    {...body, targets: [{...entry, rate: 30}]}, {...body, targets: [{...entry, edition: 'project'}]},
    {...body, targets: [{...entry, id: 888}]}, {...body, model: 'test'}, {...renew('1001'), maxActions: 9},
    {...release('1001'), targets: []}, {...prepare('1', task), leaseId: '1001'}, {...commit('1'), leaseId: '1001'},
    {...prepare('1', task), source: 'managed'}, managed('1001', '1', {...rate, enabled: true})]) {
    await assert.rejects(send(input), {status: 400});
  }
  await assert.rejects(send(managed('1001', '1', rate)), {status: 409});
  await assert.rejects(send(managed('1001', '1', task)), {status: 409});
  await assert.rejects(send(claim('1002', unit)), {status: 409});
  await assert.rejects(send({...body, targets: [{...entry, id: '123'}]}), {status: 409});
  assert.deepEqual(await send(body), {ok: true, roomId, accountId, leaseId: '1001', leaseUntil: f.now() + 90_000});
  for (const input of [body, managed('1001', '1', task), managed('1001', '1', project),
    managed('1001', '1', {...task, id: '777'}), managed('1001', '1', {...task, roomId: '8'}),
    managed('1002', '1', task), prepare('1', task)]) await assert.rejects(send(input), {status: 409});
  assert.deepEqual(await send(history), {ok: true, rows: []});
  assert.deepEqual(f.writes(), []);
});

test('托管按同户和同场分别排他，不同数据库独立，取消预留及停止后才允许其他设备申请', async t => {
  const f = await lab(t, {taskRunning: true});
  f.link();
  f.includeLinked();
  f.advance(60_001);
  await f.center.tick();
  const one = f.open('one', true).request, two = f.open('two', true).request;
  const other = await lab(t, {taskRunning: true});
  const independent = other.open('one', true).request;
  const linked = {...claim('2002', project), accountId: linkedId};
  const linkedManual = prepare('2', {...project, accountId: linkedId});
  await one(prepare('1', project));
  await assert.rejects(two(linked), {status: 409});
  await one(cancel('1'));
  assert.equal((await two(linkedManual)).state, 'prepared');
  await assert.rejects(one(claim('2001', pauseTask)), {status: 409});
  await two(cancel('2'));
  await one(claim('2001', pauseTask));
  await independent(claim('2001', pauseTask));
  assert.equal((await two(linkedManual)).state, 'cancelled');
  for (const input of [linked, {...linkedManual, requestId: '3'}, claim('2002', pauseTask), renew('2001'), release('2001'),
    managed('2001', '11', pauseTask)]) await assert.rejects(two(input), {status: 409});
  const ready = await one(managed('2001', '12', pauseTask));
  assert.equal(ready.source, 'managed');
  assert.equal(Object.hasOwn(ready, 'leaseId'), false);
  assert.equal(JSON.stringify(await one(history)).includes('leaseId'), false);
  assert.deepEqual(await one(release('2001')), {ok: true, roomId, accountId, leaseId: '2001', leaseUntil: null});
  assert.equal((await one(review('12'))).state, 'cancelled');
  await assert.rejects(one(commit('12')), {status: 409});
  await assert.rejects(one(claim('2001', pauseTask)), {status: 409});
  assert.equal((await two(linked)).accountId, linkedId);
  await assert.rejects(one(claim('2003', project)), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('调度查询仅返回当前实例和设备已核实且仍有控制权的租约，不修改租约、预留或采集请求', async t => {
  const f = await lab(t, {taskRunning: true});
  const session = f.open('one', true), other = f.open('one', true), peer = f.open('two', true);
  const current = () => session.managedAccounts('one', f.now());
  const empty = new Set(), granted = new Set([accountId]);
  assert.deepEqual(current(), empty);
  await assert.rejects(session.request(claim('3001', unit)), {status: 409});
  assert.deepEqual(current(), empty);
  await session.request(prepare('11', pauseTask));
  assert.deepEqual(current(), empty);
  await session.request(cancel('11'));
  const claimResult = await session.request(claim('3002', pauseTask));
  await session.request(managed('3002', '12', pauseTask));
  const state = () => ({
    changes: session.changes(),
    lease: f.db.prepare('SELECT * FROM td_managed_lease WHERE leaseId=?').get('3002'),
    ticket: f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get('12'),
    queue: f.db.prepare('SELECT pending,revision FROM td_center_account WHERE accountId=?').get(accountId),
  });
  const before = state();
  assert.equal(before.ticket.state, 'granted');
  assert.equal(before.lease.leaseUntil, claimResult.leaseUntil);
  assert.deepEqual(current(), granted);
  const detached = current();
  detached.clear();
  detached.add(linkedId);
  assert.deepEqual(current(), granted);
  assert.deepEqual(other.managedAccounts('one', f.now()), empty);
  assert.deepEqual(peer.managedAccounts('one', f.now()), empty);
  assert.deepEqual(peer.managedAccounts('two', f.now()), empty);
  assert.deepEqual(session.managedAccounts('two', f.now()), empty);
  assert.deepEqual(session.managedAccounts(null, f.now()), empty);
  for (const time of [undefined, NaN, String(f.now()), f.now() - 1, claimResult.leaseUntil]) {
    assert.deepEqual(session.managedAccounts('one', time), empty);
  }
  assert.deepEqual(state(), before);
  f.revoke();
  assert.deepEqual(current(), empty);
  assert.deepEqual(state(), before);
  await assert.rejects(session.request(renew('3002')), {status: 403});
  f.allow();
  assert.deepEqual(current(), empty);
  assert.equal((await session.request(review('12'))).state, 'cancelled');
  assert.deepEqual(f.events(), []);
});

test('调度查询按续期后的有效区间筛选，释放、回拨、用户时限、租约到期和关闭均停止优先', async t => {
  const f = await lab(t, {taskRunning: true});
  const session = f.open('one', true);
  const send = session.request, start = f.now();
  const list = at => session.managedAccounts('one', at);
  const granted = new Set([accountId]), empty = new Set();
  await send({...claim('3101', pauseTask), durationMinutes: 2});
  assert.deepEqual(list(start), granted);
  assert.deepEqual(list(start + 89_999), granted);
  assert.deepEqual(list(start + 90_000), empty);
  f.advance(30_000);
  assert.equal((await send(renew('3101'))).leaseUntil, start + 120_000);
  assert.deepEqual(list(start + 29_999), empty);
  assert.deepEqual(list(start + 90_000), granted);
  f.advance(30_000);
  assert.equal((await send(renew('3101'))).leaseUntil, start + 120_000);
  assert.deepEqual(list(start + 119_999), granted);
  assert.deepEqual(list(start + 120_000), empty);
  await send(release('3101'));
  assert.deepEqual(list(f.now()), empty);
  await send(claim('3102', project));
  assert.deepEqual(list(f.now()), granted);
  f.advance(-1);
  assert.deepEqual(list(f.now()), empty);
  await assert.rejects(send(renew('3102')), {status: 409});
  f.advance(1);
  assert.deepEqual(list(f.now()), empty);
  await send(claim('3103', pauseTask));
  const before = session.changes();
  f.advance(90_000);
  assert.deepEqual(list(f.now()), empty);
  assert.equal(session.changes(), before);
  await assert.rejects(send(renew('3103')), {status: 409});
  assert.deepEqual(f.events(), []);
  await f.refresh();
  await send(claim('3104', project));
  assert.deepEqual(list(f.now()), granted);
  const closing = session.close();
  assert.deepEqual(list(f.now()), empty);
  await closing;
  assert.deepEqual(list(f.now()), empty);
  const reopened = f.open('one', true);
  assert.deepEqual(reopened.managedAccounts('one', f.now()), empty);
  assert.deepEqual(f.writes(), []);
});

test('首次托管明细须小于 90 秒，旧客户端仅可申请暂停与下调，明细新鲜也不可上调', async t => {
  const f = await pricingLab(t, 2);
  const session = f.open('one', true), send = session.request;
  const at = f.now();
  const initial = f.events();
  const queue = f.db.prepare('SELECT pending,revision FROM td_center_account WHERE accountId=?');
  const before = queue.get(accountId);
  const stored = f.db.prepare('SELECT renewedAt,leaseUntil FROM td_managed_lease WHERE leaseId=?');
  let n = 3200;
  for (const age of [0, 79_999, 80_000, 89_999, 90_000, 115_227, 119_999, 120_000]) {
    f.advance(at + age - f.now());
    const view = f.center.snapshot('one', [accountId], accountId);
    assert.equal(view.accounts[0].detailAt, at);
    assert.equal(view.accounts[0].stale, false);
    for (const body of [claim(String(++n), project), adjust(String(++n), 20, 25), adjust(String(++n), 20, 15)]) {
      const {leaseId} = body;
      if (age < 90_000 && body.targets[0].rateLimit?.to === 25) {
        await assert.rejects(send(body), {status: 409, message: /整场放量授权/u});
        assert.equal(stored.get(leaseId), undefined);
      } else if (age < 90_000) {
        const leaseUntil = f.now() + 90_000;
        assert.deepEqual(await send(body), {ok: true, leaseId, accountId, roomId, leaseUntil});
        assert.deepEqual({...stored.get(leaseId)}, {renewedAt: f.now(), leaseUntil});
        await send(release(leaseId));
      } else {
        await assert.rejects(send(body), {status: 409, ...(age < 120_000 && {message: /明细.*90 秒/u})});
        assert.equal(stored.get(leaseId), undefined);
      }
      assert.deepEqual(session.managedAccounts('one', f.now()), new Set());
    }
  }
  assert.deepEqual((await send(history)).rows, []);
  assert.deepEqual(queue.get(accountId), before);
  assert.deepEqual(f.events(), initial);
  assert.deepEqual(f.writes(), []);
});

test('核验时明细未满 90 秒，等待 SQLite 写锁跨过门槛时仍禁止首次授权', {timeout: 8_000}, async t => {
  const f = await lab(t);
  const {db, center} = f;
  db.exec('PRAGMA busy_timeout=3000');
  const store = operationsStore(db);
  let start;
  const now = () => f.now() + (start === undefined ? 0 : Math.floor(performance.now() - start));
  const leases = createLeases({db, store, now, snapshot: center.snapshot, write: f.write,
    access(deviceId, id) {
      const ids = f.controlIdsFor(deviceId);
      requireAccess(deviceId, ids, id);
      return ids;
    }});
  const script = `
    import {DatabaseSync} from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.once('message', () => setTimeout(() => {
      db.exec('COMMIT');
      db.close();
      process.disconnect();
    }, 750));
    process.send('locked');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, join(f.root, 'center.sqlite')],
    {stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 4_000});
  const exit = once(child, 'exit');
  try {
    assert.deepEqual(await once(child, 'message'), ['locked', undefined]);
    const detailAt = center.snapshot('one', [accountId], accountId).accounts[0].detailAt;
    f.advance(89_500);
    start = performance.now();
    child.send('release');
    assert.ok(now() - detailAt < 90_000);
    assert.throws(() => leases.dispatch('one', claim('3239', project)), {status: 409, message: /明细.*90 秒/u});
    assert.ok(now() - detailAt >= 90_000);
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
    assert.deepEqual(f.events(), []);
    assert.deepEqual(await exit, [0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    leases.close();
  }
});

test('目标户明细时点在未来、缺失、非整数或类型错误时拒绝首次托管且无租约残留', async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  const update = f.db.prepare("UPDATE td_center_account SET data=json_set(data,'$.detail.at',?) WHERE accountId=?");
  for (const stamp of [f.now() + 1, null, f.now() - 0.5, String(f.now()), 0, -1]) {
    assert.equal(update.run(stamp, accountId).changes, 1);
    await assert.rejects(send(claim('3240', task)), {status: 409});
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  }
  assert.deepEqual(f.events(), []);
  assert.deepEqual((await send(history)).rows, []);
});

test('同场多户同一任务编号仅按申请户完整 ID 核对明细时刻，不借用另一户的较新读数', async t => {
  const f = await pricingLab(t, 2);
  f.link();
  f.advance(60_001);
  await f.center.tick();
  f.advance(10_000);
  await f.refresh();
  f.advance(80_000);
  const ids = [accountId, linkedId];
  const view = f.center.snapshot('two', ids, linkedId);
  assert.deepEqual(view.accounts.map(row => [row.accountId, f.now() - row.detailAt]), [[accountId, 80_000], [linkedId, 90_000]]);
  assert.deepEqual(view.rooms[0].accountIds.toSorted(), ids);
  assert.equal(view.accounts[1].detail.tasks[0].id, taskId);
  const send = f.open('two', true).request;
  await assert.rejects(send({...adjust('3241', 20, 15), accountId: linkedId}), {status: 409, message: /明细.*90 秒/u});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  assert.equal((await send(adjust('3242', 20, 15))).accountId, accountId);
  await send(release('3242'));
  assert.deepEqual(f.writes(), []);
});

test('续租沿用 120 秒核验，明细在 90 秒至 119999 毫秒仍可续期，满 120 秒立即停止', async t => {
  const f = await lab(t, {taskRunning: true});
  const session = f.open('one', true), send = session.request;
  const start = f.now();
  f.advance(80_000);
  await send(claim('3243', pauseTask));
  for (const age of [90_000, 115_227, 119_999]) {
    f.advance(start + age - f.now());
    assert.equal((await send(renew('3243'))).leaseUntil, f.now() + 90_000);
    assert.deepEqual(session.managedAccounts('one', f.now()), new Set([accountId]));
  }
  f.advance(1);
  await assert.rejects(send(renew('3243')), {status: 409});
  assert.deepEqual(session.managedAccounts('one', f.now()), new Set());
  assert.equal(f.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE leaseId=?').get('3243').leaseUntil, null);
  assert.deepEqual(f.events(), []);
});

test('租约每 30 秒续期，始终受用户时限约束，超期、重启、撤权和下播均不可恢复原租约', async t => {
  const f = await lab(t, {taskRunning: true});
  const session = f.open('one', true);
  const send = session.request;
  const start = f.now();
  await send({...claim('301', pauseTask), durationMinutes: 2});
  for (let i = 1; i <= 3; i++) {
    f.advance(30_000);
    assert.equal((await send(renew('301'))).leaseUntil, start + 120_000);
  }
  const prepared = await send(managed('301', '1', pauseTask));
  assert.equal(prepared.expiresAt, start + 120_000);
  f.advance(30_000);
  await f.refresh();
  for (const input of [renew('301'), claim('301', pauseTask), commit('1')]) await assert.rejects(send(input), {status: 409});
  assert.equal((await send(review('1'))).state, 'expired');
  await send(claim('302', pauseTask));
  f.advance(90_000);
  await assert.rejects(send(renew('302')), {status: 409});
  await assert.rejects(send(claim('303', pauseTask)), {status: 409, message: /明细.*90 秒/u});
  await f.refresh();
  await send(claim('303', pauseTask));
  await session.close();
  const restored = f.open('one', true).request;
  await assert.rejects(restored(renew('303')), {status: 409});
  await restored(claim('304', pauseTask));
  f.revoke();
  await assert.rejects(restored(renew('304')), {status: 403});
  f.allow();
  await assert.rejects(restored(renew('304')), {status: 409});
  await restored(claim('305', pauseTask));
  f.change((_, rooms) => { rooms[0].status = 'END'; rooms[0].endedAt = f.now(); });
  await f.refresh();
  await assert.rejects(restored(renew('305')), {status: 409});
  await assert.rejects(restored(managed('305', '2', pauseTask)), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('换场后其他设备可及时申请新场托管或人工操作，旧租约和未发出的确认同时撤销', async t => {
  for (const mode of ['托管', '人工']) {
    const f = await lab(t, {taskRunning: true});
    const one = f.open('one', true).request, two = f.open('two', true).request;
    await one(claim('401', pauseTask));
    await one(managed('401', '1', pauseTask));
    const nextRoom = '9111000000000000201';
    f.advance(1_000);
    f.change((_, rooms) => {
      rooms[0].status = 'END';
      rooms[0].endedAt = f.now();
      rooms.push({...rooms[0], roomId: nextRoom, startedAt: f.now(), status: 'LIVING', endedAt: null});
    });
    await f.refresh();
    if (mode === '托管') {
      assert.equal((await two({...claim('402', pauseTask), roomId: nextRoom})).leaseId, '402');
    } else {
      assert.equal((await two(prepare('2', {...pauseTask, roomId: nextRoom}))).state, 'prepared');
    }
    assert.equal((await one(review('1'))).state, 'cancelled');
    await assert.rejects(one(renew('401')), {status: 409});
    await assert.rejects(one(commit('1')), {status: 409});
    assert.deepEqual(f.writes(), []);
  }
});

test('已落盘的托管发送按户和场次跨设备限频，拒绝双向授权、总次数、取消和重复请求分别核算', async t => {
  const f = await lab(t, {taskRunning: true});
  const one = f.open('one', true).request, two = f.open('two', true).request;
  const stop = project;
  await one(claim('501', pauseTask));
  await one(managed('501', '1', pauseTask));
  assert.equal((await one(commit('1'))).state, 'verified');
  await one(release('501'));
  await f.refresh();
  const mixed = claim('502', task);
  mixed.targets[0].pause = true;
  await assert.rejects(two(mixed), {status: 409, message: /整场放量授权/u});
  const next = {...claim('502', stop), maxActions: 1};
  await two(next);
  for (const ms of [30_000, 30_000, 30_000, 29_999]) {
    f.advance(ms);
    await f.refresh();
    await two(renew('502'));
    await assert.rejects(two(managed('502', '2', stop)), /120 秒/);
  }
  f.advance(1);
  assert.equal((await two(managed('502', '2', stop))).state, 'prepared');
  assert.equal((await two(cancel('2'))).state, 'cancelled');
  await two(managed('502', '3', stop));
  assert.equal((await two(commit('3'))).state, 'verified');
  assert.equal((await two(commit('3'))).state, 'verified');
  for (let i = 0; i < 4; i++) {
    f.advance(30_000);
    await f.refresh();
    await two(renew('502'));
  }
  await assert.rejects(two(managed('502', '4', stop)), /次数上限/);
  await two(release('502'));
  assert.deepEqual(f.writes().map(row => [row.id, row.enabled]), [[taskId, false], [smartId, false]]);
  assert.equal((await one(prepare('5', {...project, enabled: true}))).state, 'prepared');
});

test('停止托管或撤权时立即中断独立回读，不再提交，不回退经营采集', {timeout: 10_000}, async t => {
  const f = await lab(t, {taskRunning: true});
  const send = f.open('one', true).request;
  for (const [leaseId, key, target, command] of [['601', '1', project, commit], ['602', '2', pauseTask, commit],
    ['603', '3', pauseTask, commit]]) {
    await send(claim(leaseId, target));
    await send(managed(leaseId, key, target));
    const gate = f.hold('详情');
    const running = send(command(key));
    await gate.ready;
    if (key === '3') {
      f.revoke();
      await assert.rejects(running, {status: 403});
      f.allow();
    } else {
      await send(release(leaseId));
      const result = await running;
      assert.equal(result.state, 'cancelled');
      assert.equal(Object.hasOwn(result, 'permitUntil'), false);
    }
    await gate.closed;
    gate.resume();
    await assert.rejects(send(command(key)), {status: 409});
    assert.equal((await send(review(key))).state, 'cancelled');
  }
  assert.deepEqual(f.scopes, [project, task, task].map(({id, edition}) => ({
    accountId, day: '2026-01-02', id, edition, projectId: smartId, roomId, anchorId, awemeId,
  })));
  assert.deepEqual(f.events(), ['详情', '详情', '详情']);
  assert.deepEqual(f.writes(), []);
});

test('托管发送后停用保留独立户锁，未决可按旧请求复核，复核不需要续租', {timeout: 10_000}, async t => {
  const f = await lab(t, {taskRunning: true});
  const one = f.open('one', true).request, two = f.open('two', true).request;
  await one(claim('701', pauseTask));
  await one(managed('701', '1', pauseTask));
  const gate = f.hold('task');
  const sending = one(commit('1'));
  await gate.ready;
  await one(release('701'));
  assert.equal((await sending).state, 'pending');
  gate.resume();
  await f.refresh();
  await assert.rejects(two(claim('702', project)), {status: 409});
  await assert.rejects(two(prepare('2', project)), {status: 409});
  assert.equal((await one(history)).rows[0].state, 'pending');
  assert.equal((await one(commit('1'))).state, 'pending');
  assert.equal((await one(cancel('1'))).state, 'pending');
  assert.equal((await one(review('1'))).state, 'verified');
  await f.refresh();
  assert.equal((await two(prepare('2', project))).state, 'prepared');
  assert.equal(f.writes().length, 1);
  assert.equal(f.scopes.length, 2);
});

test('托管提交期限不得超过租约，回读时已过期或下播均不会发送', {timeout: 10_000}, async t => {
  const f = await lab(t);
  const send = f.open('one', true).request;
  await send({...claim('801', project), durationMinutes: 1});
  f.advance(58_000);
  const granted = await send(managed('801', '1', project));
  assert.equal(granted.expiresAt, f.now() + 2_000);
  const issued = await send(commit('1'));
  assert.equal(issued.state, 'verified');
  assert.deepEqual(await send(commit('1')), issued);
  f.advance(2_000);
  assert.equal((await send(review('1'))).state, 'verified');
  f.change(d => { d.standard[0].enabled = true; });
  f.advance(120_000);
  await f.refresh();
  for (const [id, key] of [['802', '2'], ['803', '3']]) {
    await send(claim(id, project));
    await send(managed(id, key, project));
    const gate = f.hold('详情');
    const pending = send(commit(key));
    await gate.ready;
    if (key === '2') {
      f.advance(90_000);
    } else {
      f.change((_, rooms) => { rooms[0].status = 'END'; rooms[0].endedAt = f.now(); });
      await f.refresh();
      await gate.closed;
    }
    gate.resume();
    const result = await pending;
    assert.equal(result.state, key === '2' ? 'expired' : 'cancelled');
    assert.equal(result.sentAt, null);
    assert.equal(Object.hasOwn(result, 'permitUntil'), false);
    await assert.rejects(send(renew(id)), {status: 409});
    await f.refresh();
  }
  assert.equal(f.writes().length, 1);
});

async function amountLab(t, orderCount) {
  const f = await pricingLab(t, orderCount);
  f.change(d => {
    Object.assign(d.standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid', budgetFen: 90000});
    for (const item of d.marketing) item.parentEnabled = true;
    Object.assign(d.marketing[0], {enabled: true, budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 40000,
      parentDeliveryType: 'NORMAL', bidField: 'bid', bidFen: 250});
    Object.assign(d.tasks[0], {settingType: 'ABSOLUTE', cpaRateOnly: false, cpaBidRate: null, rate: null,
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 60000, bidField: 'cpa_bid'});
  });
  await f.refresh();
  return f;
}

const amountTarget = ({edition, id}, field, value) => ({accountId, roomId, edition, id, [field]: value});
const amountClaim = (leaseId, {edition, id}, field, from, to) => ({...release(leaseId), action: 'claimManaged',
  durationMinutes: 5, maxActions: 1, targets: [{edition, id, [field === 'budgetFen' ? 'budgetLimit' : 'bidLimit']: {from, to}}]});

test('旧客户端在单次调整发送及回读期间续租，只返回原期限，不打断操作或允许第二笔', {timeout: 10_000}, async t => {
  for (const field of ['rate', 'budgetFen', 'bidFen']) {
    const f = field === 'rate' ? await pricingLab(t, 2) : await amountLab(t, 2);
    const send = f.open('one', true).request;
    const from = f.data().detail.tasks[0][field], to = from - 1;
    const command = field === 'rate' ? adjust('201', from, to) : amountClaim('201', task, field, from, to);
    const next = amountTarget(task, field, to);
    const at = f.now(), claimed = await send(command);
    f.advance(29_000);
    await send(managed('201', '1', next));
    const write = f.hold('task');
    const result = send(commit('1'));
    await write.ready;
    f.advance(1_000);
    assert.deepEqual(await send(renew('201')), claimed);
    const read = f.hold('详情');
    write.resume();
    await read.ready;
    f.advance(12_000);
    assert.deepEqual(await send(renew('201')), claimed);
    const stored = f.db.prepare('SELECT renewedAt,leaseUntil FROM td_managed_lease WHERE leaseId=?').get('201');
    assert.deepEqual({...stored}, {renewedAt: at, leaseUntil: at + 90_000});
    await assert.rejects(send(managed('201', '2', next)), {status: 409});
    read.resume();
    assert.equal((await result).state, 'verified');
    assert.equal(f.writes().length, 1);
    assert.equal(f.writes()[0][field], to);
    await assert.rejects(send(renew('201')), {status: 409});
  }
});

test('旧客户端在途心跳不改变单次调幅的原到期时间、主动释放和撤权处理', {timeout: 10_000}, async t => {
  for (const reason of ['到期', '释放', '撤权']) {
    const f = await pricingLab(t, 2);
    const send = f.open('one', true).request;
    const claimed = await send({...adjust('202', 20, 15), durationMinutes: 1});
    f.advance(29_000);
    await send(managed('202', '1', {...rate, rate: 15}));
    const write = f.hold('task');
    const result = send(commit('1'));
    await write.ready;
    f.advance(1_000);
    assert.deepEqual(await send(renew('202')), claimed);
    if (reason === '撤权') {
      f.revoke();
      await Promise.all([assert.rejects(result, {status: 403}), assert.rejects(send(renew('202')), {status: 403})]);
      f.allow();
    } else {
      if (reason === '到期') f.advance(30_000);
      else assert.equal((await send(release('202'))).leaseUntil, null);
      await assert.rejects(send(renew('202')), {status: 409});
      assert.equal((await result).state, 'pending');
    }
    await write.closed;
    write.resume();
    assert.equal(f.writes().length, 1);
    assert.equal((await send(history)).rows[0].state, 'pending');
    assert.equal((await send(review('1'))).state, 'verified');
    assert.equal(f.writes().length, 1);
  }
});

test('三类对象均按原模式单独修改预算或出价，提交、历史回执与独立回读精确到分', async t => {
  const f = await amountLab(t, 2);
  const send = f.open('one', true).request;
  let seq = 0;
  for (const [ad, layer, key] of [[project, 'project', 'standard'], [unit, 'promotion', 'marketing'], [task, 'task', 'tasks']]) {
    for (const [field, mode] of [['budgetFen', 'budgetMode'], ['bidFen', 'bidField']]) {
      const original = f.data().detail[key][0], value = original[field] + 1;
      const target = amountTarget(ad, field, value);
      const requestId = String(++seq);
      const prepared = await send(prepare(requestId, target));
      assert.equal(prepared.state, 'prepared');
      assert.equal(prepared.route, 'api');
      assert.equal(prepared.previous, original[field]);
      assert.equal(prepared.parentRequired, false);
      await assert.rejects(send(confirm(requestId)), {status: 400});
      const verified = await send(commit(requestId));
      assert.equal(verified.state, 'verified');
      assert.deepEqual(await send(commit(requestId)), verified);
      assert.deepEqual((await send(history)).rows[0], verified);
      assert.deepEqual(f.writes().at(-1), {id: ad.id, edition: ad.edition, projectId: original.projectId,
        accountId, layer, [field]: value, [mode]: original[mode]});
      assert.deepEqual(f.data().detail[key][0], {...original, [field]: value});
      await f.refresh();
      assert.equal((await send(prepare(String(++seq), target))).state, 'unchanged');
    }
  }
  assert.equal(f.writes().length, 6);
});

test('金额拒绝混合操作、外部模式、无效分值、不可编辑的目标、按时长投放和缺少出价依据的任务', async t => {
  const f = await amountLab(t, 2);
  const send = f.open('one', true).request;
  for (const field of ['budgetFen', 'bidFen']) {
    const target = amountTarget(task, field, 55555);
    for (const patch of [{enabled: false}, {rate: 10}, {budgetFen: 55555, bidFen: 55555},
      {budgetMode: 'BUDGET_MODE_SET'}, {bidField: 'cpa_bid'},
      ...[null, 0, -1, 1.01, '12345', 2 ** 46 * 100, Number.MAX_SAFE_INTEGER + 1].map(value => ({[field]: value}))]) {
      await assert.rejects(send(prepare('1', {...target, ...patch})), {status: 400});
    }
  }
  await assert.rejects(send(prepare('1', rate)), {status: 400});
  const preset = f.data().detail;
  for (const [ad, field, value, patch] of [
    [project, 'budgetFen', 80000, {budgetMode: 'BUDGET_MODE_INFINITE'}],
    [project, 'bidFen', 500, {bidField: 'deep_bid'}],
    [unit, 'budgetFen', 80000, {parentDeliveryType: 'DURATION'}],
    [unit, 'bidFen', 300, {bidField: null}],
    [task, 'budgetFen', 9999, {bidFen: 500}],
    [task, 'budgetFen', 90001, {}],
    [task, 'budgetFen', 44999, {}],
    [task, 'bidFen', 60001, {}],
    [task, 'bidFen', 50000, {settingType: 'RATIO'}],
    [task, 'bidFen', 50000, {cpaBidRate: 20}],
    [task, 'budgetFen', 50000, {deepBidRate: 20}],
    [task, 'bidFen', 50000, {bidField: null}],
  ]) {
    f.change(d => {
      Object.assign(d, structuredClone(preset));
      Object.assign(d[ad.edition === 'task' ? 'tasks' : ad.edition][0], patch);
    });
    await f.refresh();
    await assert.rejects(send(prepare('1', amountTarget(ad, field, value))), {status: 400});
  }
  f.change(d => {
    Object.assign(d.tasks[0], {settingType: 'RATIO', cpaRateOnly: true, rate: 20, cpaBidRate: 20});
  });
  await f.refresh();
  await assert.rejects(send(prepare('1', amountTarget(task, 'bidFen', 45001))), {status: 400});
  assert.deepEqual(f.writes(), []);
  await send(prepare('1', amountTarget(task, 'budgetFen', 50000)));
  assert.equal((await send(commit('1'))).state, 'verified');
  assert.equal(f.data().detail.tasks[0].rate, 20);
});

test('金额授权限定唯一对象、原值、目标值与动作，启停授权和调幅授权不得用于改价', async t => {
  const f = await amountLab(t, 2);
  const send = f.open('one', true).request;
  const body = amountClaim('100', task, 'bidFen', 45000, 44999);
  const [grant] = body.targets;
  const next = amountTarget(task, 'bidFen', 44999);
  assert.equal(isAmountGrant(grant), true);
  for (const patch of [{enable: true}, {pause: true}, {rateLimit: {from: 20, to: 21}},
    {budgetLimit: grant.bidLimit}, {bidLimit: {from: 1, to: 3, max: 9}}, {id: '00'},
    ...[[0, 1], [1, 1], ['1', 2], [0.5, 2], [1, Number.MAX_SAFE_INTEGER + 1]].map(([from, to]) => ({bidLimit: {from, to}}))]) {
    const entry = {...grant, ...patch};
    assert.equal(isAmountGrant(entry), false);
    await assert.rejects(send({...body, targets: [entry]}), {status: 400});
  }
  await assert.rejects(send({...body, maxActions: 2}), {status: 400});
  await assert.rejects(send({...body, targets: [grant, grant]}), {status: 400});
  await assert.rejects(send(amountClaim('100', task, 'bidFen', 44998, 44999)), {status: 409});
  await send(claim('99', {...task, enabled: false}));
  await assert.rejects(send(managed('99', '1', next)), {status: 409});
  await send(release('99'));
  await send(body);
  await send(renew('100'));
  for (const entry of [task, {...task, enabled: false}, rate, {...next, bidFen: 45002},
    amountTarget(task, 'budgetFen', 45001), amountTarget(project, 'bidFen', 44999)]) {
    await assert.rejects(send(managed('100', '1', entry)), {status: 409});
  }
  await send(managed('100', '1', next));
  assert.equal((await send(cancel('1'))).state, 'cancelled');
  await assert.rejects(send(managed('100', '2', next)), {status: 409});
  assert.deepEqual(f.writes(), []);
  f.change(d => { Object.assign(d.tasks[0], {settingType: 'RATIO', bidField: null, cpaRateOnly: true, cpaBidRate: 20, rate: 20}); });
  await f.refresh();
  await send(adjust('101', 20, 19));
  await assert.rejects(send(managed('101', '2', amountTarget(task, 'budgetFen', 55000))), {status: 409});
  assert.deepEqual(f.writes(), []);
});

test('托管金额须严格单次执行，增量需有配对实单，降低预算仍核对消耗', async t => {
  for (const [ad, field, from, to] of [[project, 'budgetFen', 90000, 89999], [unit, 'bidFen', 250, 249],
    [task, 'bidFen', 45000, 44999]]) {
    const f = await amountLab(t, 2);
    const send = f.open('one', true).request;
    const command = managed('100', '1', amountTarget(ad, field, to));
    await assert.rejects(send(amountClaim('100', ad, field, from, from + 1)), {status: 409, message: /整场放量授权/u});
    await send(amountClaim('100', ad, field, from, to));
    await send(renew('100'));
    assert.equal((await send(command)).previous, from);
    assert.equal((await send(commit('1'))).state, 'verified');
    assert.equal((await send(command)).state, 'verified');
    await assert.rejects(send({...command, requestId: '2'}), {status: 409});
    await assert.rejects(send(renew('100')), {status: 409});
    assert.equal(f.writes().length, 1);
  }
  const f = await amountLab(t, 0);
  const send = f.open('one', true).request;
  await assert.rejects(send(amountClaim('100', unit, 'budgetFen', 40000, 40001)), {status: 409});
  await assert.rejects(send(amountClaim('100', unit, 'budgetFen', 40000, 10)), {status: 409});
  await send(amountClaim('100', unit, 'budgetFen', 40000, 39999));
  await send(managed('100', '1', amountTarget(unit, 'budgetFen', 39999)));
  assert.equal((await send(commit('1'))).state, 'verified');
});

test('金额提交前再次核对父项目、原值及模式，回读冲突仅按原请求核实，禁止重发', async t => {
  const f = await amountLab(t, 2);
  const send = f.open('one', true).request;
  const target = amountTarget(task, 'bidFen', 45001);
  const preset = f.data().detail;
  for (const [i, edit] of [d => { d.standard[0].bidFen++; }, d => { d.tasks[0].budgetFen++; },
    d => { d.tasks[0].bidFen++; }, d => { d.tasks[0].settingType = 'RATIO'; }].entries()) {
    const id = String(i + 1);
    await send(prepare(id, target));
    f.change(edit);
    assert.equal((await send(commit(id))).state, 'failed');
    f.change(d => { Object.assign(d, preset); });
  }
  assert.deepEqual(f.writes(), []);
  await send(prepare('5', target));
  f.outcomes.push('未生效');
  assert.equal((await send(commit('5'))).state, 'pending');
  f.change(d => { d.tasks[0].bidFen = 45001; d.standard[0].budgetFen++; });
  assert.equal((await send(review('5'))).state, 'pending');
  assert.equal((await send(commit('5'))).state, 'pending');
  f.change(d => { d.standard[0].budgetFen--; });
  assert.equal((await send(review('5'))).state, 'verified');
  assert.equal(f.writes().length, 1);
});
