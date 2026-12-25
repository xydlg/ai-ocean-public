import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createAgentOutbox} from '../src/orgbravo/agent-outbox.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createKnowledgeCenter} from '../src/orgbravo/knowledge-center.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const {room, single, pair, stamp} = operatorScenario(Date.UTC(2026, 11, 1));
const accounts = demoAccounts.map(({accountId, name, host}) => ({accountId, name, awemes: [host]}));
const all = accounts.map(row => row.accountId);
const idle = {accepted: 0, duplicates: 0, deferred: 0, blocked: 0};
const empty = {pending: 0, blocked: 0, lastError: null};
const decision = () => ({id: randomUUID(), kind: 'decision', roomId: room.roomId, accountIds: pair, at: stamp(5),
  model: 'demo-v2', source: 'mcp', action: 'hold', reason: '等待同期订单。'});
const review = first => ({...decision(), kind: 'review', referenceId: first.id, at: stamp(6), reason: '同场复盘。'});

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'td-agent-dependency-'));
  const db = openPrivateDb(path, 'orgbravo-v2.sqlite');
  const handles = [db];
  t.after(() => {
    for (const handle of handles) if (handle.isOpen) handle.close();
    rmSync(path, {recursive: true, force: true});
  });
  let at = stamp(6);
  const now = () => at, scope = new Set(all);
  const state = {company: 'orgbravo', version: '2.0', accounts, asOf: at,
    rooms: [room, single].map(item => ({...item, status: 'LIVING', endedAt: null, observedAt: at})),
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at,
      directory: {accounts: all.length, rooms: all.length, awemes: all.length}}};
  createCenterStore(db).directory(demoAccounts, at);
  controlStore(db);
  const roster = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
  const device = {id: 'admin', tokenHash: randomBytes(32).toString('hex'), accountIds: all, expiresAt: at + dayMs};
  team.configure(normalizeDevices([device], true), ['admin'], state, []);
  const grant = team.byId('admin');
  const knowledge = createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
  const requests = [];
  function submit(event, ready, allowedIds) {
    requests.push(event);
    return knowledge.dispatch({grant, scope, allowedIds, summary: () => state, ready,
      request: {action: 'agentSubmit', event}});
  }
  const stored = db.prepare('SELECT event FROM td_knowledge_agent_events ORDER BY seq');
  function open(owner = grant.principal) {
    const local = openPrivateDb(path, 'agent-outbox.sqlite');
    handles.push(local);
    return {db: local, ...createAgentOutbox({db: local, scope: owner, now})};
  }
  return {open, requests, rows: () => stored.all().map(row => JSON.parse(row.event)), advance(ms) { at += ms; },
    send: event => submit(event, true, all), unavailable: event => submit(event, false, all),
    restricted: event => submit(event, true, pair.slice(1))};
}

function closeAsLegacy(q) {
  q.db.exec(`
    CREATE TABLE previous_outbox (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, payload BLOB NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, retryAt INTEGER DEFAULT 0, failedAt INTEGER, code INTEGER
    ) STRICT;
    INSERT INTO previous_outbox SELECT seq,owner,token,payload,failures,retryAt,failedAt,code FROM agent_outbox;
    DROP TABLE agent_outbox;
    ALTER TABLE previous_outbox RENAME TO agent_outbox;
  `);
  q.db.close();
}

test('前序退避跨重启，关联复盘不消耗上传限额，独立事件先发，确认后按原文补齐', async t => {
  const f = fixture(t), q = f.open();
  const first = decision(), second = review(first), third = review(second), other = decision();
  q.enqueue(first);
  assert.deepEqual(await q.flush(f.unavailable), {...idle, deferred: 1});
  for (const event of [second, third, other]) q.enqueue(event);
  assert.deepEqual(await q.flush(f.send, undefined, 1), {...idle, accepted: 1});
  assert.deepEqual(f.requests, [first, other]);
  assert.deepEqual(f.rows(), [other]);
  q.db.close();
  const resumed = f.open();
  f.advance(4999);
  assert.deepEqual(await resumed.flush(f.send), idle);
  assert.equal(resumed.status().pending, 3);
  assert.equal(resumed.status().blocked, 0);
  f.advance(1);
  assert.deepEqual(await resumed.flush(f.send), {...idle, accepted: 3});
  assert.deepEqual(f.requests, [first, other, first, second, third]);
  assert.deepEqual(f.rows(), [other, first, second, third]);
  assert.deepEqual(resumed.status(), empty);
});

test('同轮前序上传失败时不发送复盘，中心确认重复后放行，同库其他设备的同号记录不干扰', async t => {
  const f = fixture(t), q = f.open(), peer = f.open(randomBytes(32).toString('hex'));
  const first = decision(), second = review(first);
  peer.enqueue(first);
  q.enqueue(first);
  q.enqueue(second);
  assert.deepEqual(await q.flush(f.unavailable), {...idle, deferred: 1});
  assert.deepEqual(f.requests, [first]);
  assert.equal(f.send(first).accepted, true);
  f.advance(5000);
  assert.deepEqual(await q.flush(f.send), {...idle, accepted: 2, duplicates: 1});
  assert.deepEqual(f.rows(), [first, second]);
  assert.deepEqual(q.status(), empty);
  assert.deepEqual(peer.status(), {...empty, pending: 1});
});

for (const confirmed of [false, true]) {
  test(`旧版 409 复盘在前序${confirmed ? '已确认' : '仍退避'}时升级，保留原号、原文和去重记录`, async t => {
    const f = fixture(t), q = f.open();
    const first = decision(), second = {...review(first), expectedOrders: 0, requestId: randomUUID()};
    q.enqueue(first);
    assert.deepEqual(await q.flush(f.unavailable), {...idle, deferred: 1});
    q.enqueue(second);
    q.db.exec('UPDATE agent_outbox SET referenceToken=NULL');
    assert.deepEqual(await q.flush(f.send), {...idle, blocked: 1});
    assert.match(q.status().lastError, /409/u);
    if (confirmed) {
      f.advance(5000);
      assert.deepEqual(await q.flush(f.send), {...idle, accepted: 1});
    }
    closeAsLegacy(q);
    const upgraded = f.open();
    assert.deepEqual(upgraded.enqueue(second), {duplicate: true});
    assert.throws(() => upgraded.enqueue({...second, expectedOrders: 1}), {status: 409});
    upgraded.retryDenied(second.id);
    assert.equal(upgraded.status().pending, confirmed ? 1 : 2);
    assert.equal(upgraded.status().blocked, 0);
    if (!confirmed) {
      assert.deepEqual(await upgraded.flush(f.send), idle);
      f.advance(5000);
    }
    assert.deepEqual(await upgraded.flush(f.send), {...idle, accepted: confirmed ? 1 : 2});
    assert.deepEqual(f.requests, [first, second, first, second]);
    assert.deepEqual(f.rows(), [first, second]);
    assert.deepEqual(upgraded.status(), empty);
    assert.deepEqual(upgraded.enqueue(second), {duplicate: true});
    assert.deepEqual(await upgraded.flush(f.send), idle);
  });
}

test('旧库中有本机前序的 409 复盘只复核一次，同号冲突、跨场、未知引用与拒收均不误报成功', async t => {
  const f = fixture(t), q = f.open(), first = decision();
  q.enqueue(first);
  assert.deepEqual(await q.flush(f.send), {...idle, accepted: 1});
  const conflict = review(first), previous = {...conflict, reason: '中心已接收的另一条正文。'};
  assert.equal(f.send(previous).accepted, true);
  const mismatch = {...review(first), roomId: single.roomId, accountIds: single.accountIds};
  const unknown = review(decision()), denied = {...review(first), accountIds: pair.slice(1)};
  const plain = decision(), original = {...plain, reason: '已入库的原判断。'};
  assert.equal(f.send(original).accepted, true);
  const items = [conflict, mismatch, unknown, denied, plain];
  items.forEach(q.enqueue);
  assert.deepEqual(await q.flush(f.send), {...idle, blocked: items.length});
  assert.throws(() => q.retryDenied(unknown.id), {status: 409});
  closeAsLegacy(q);
  const upgraded = f.open();
  assert.deepEqual(await upgraded.flush(f.send), {...idle, blocked: 2});
  assert.deepEqual(f.requests, [first, previous, original, ...items, conflict, mismatch]);
  upgraded.db.close();
  const reopened = f.open();
  for (const item of [conflict, mismatch, unknown, plain]) {
    assert.deepEqual(reopened.enqueue(item), {duplicate: true});
    assert.throws(() => reopened.retryDenied(item.id), {status: 409});
  }
  assert.deepEqual(await reopened.flush(f.send), idle);
  assert.equal(reopened.status().pending, 0);
  assert.equal(reopened.status().blocked, items.length);
  assert.deepEqual(f.rows(), [first, previous, original]);
});

test('前序同号不同文被拒后，关联复盘不能挂到中心另一条判断或持续待传', async t => {
  const f = fixture(t), q = f.open();
  const first = decision(), previous = {...first, reason: '中心的原判断。'};
  const second = review(first), third = review(second), independent = decision();
  assert.equal(f.send(previous).accepted, true);
  for (const item of [first, second, third, independent]) q.enqueue(item);
  assert.deepEqual(await q.flush(f.send), {...idle, blocked: 1, accepted: 1});
  assert.deepEqual(f.requests, [previous, first, independent]);
  assert.deepEqual(f.rows(), [previous, independent]);
  assert.equal(q.status().pending, 0);
  assert.equal(q.status().blocked, 3);
  assert.match(q.status().lastError, /409/u);
  assert.deepEqual(await q.flush(f.send), idle);
});

test('前序被拒时复盘同步受阻，恢复权限后须先按原号重试前序', async t => {
  const f = fixture(t), q = f.open();
  const first = decision(), second = review(first);
  q.enqueue(first);
  q.enqueue(second);
  assert.deepEqual(await q.flush(f.restricted), {...idle, blocked: 1});
  assert.match(q.status().lastError, /403/u);
  assert.equal(q.status().blocked, 2);
  assert.equal(q.status().pending, 0);
  q.retryDenied(second.id);
  assert.deepEqual(await q.flush(f.send), idle);
  assert.deepEqual(q.enqueue(first), {duplicate: true});
  q.retryDenied(first.id);
  assert.equal(q.status().pending, 2);
  assert.equal(q.status().blocked, 0);
  assert.deepEqual(await q.flush(f.send), {...idle, accepted: 2});
  assert.deepEqual(f.requests, [first, first, second]);
  assert.deepEqual(f.rows(), [first, second]);
  assert.deepEqual(q.status(), empty);
});
