import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes, webcrypto} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createSpi} from '../src/orgbravo/spi.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const path = '/bridge/public/spi/oceanengine/orgbravo/';
const account = '9223372036854775700';
const otherAccount = '9223372036854775701';
const project = '9223372036854775710';
const otherProject = '9223372036854775711';
const promotion = '9223372036854775712';
const material = '9223372036854775713';
const schedule = '9223372036854775720';
const anotherSchedule = '9223372036854775721';
const initialMs = Date.UTC(2026, 11, 12, 5, 20, 0);
const minute = 60_000;
const day = 24 * 60 * minute;

const labels = [
  'status.stdproject.realtime', 'settings.stdproject.realtime', 'report.stdproject.activeprogram',
  'report.stdschedule.activeprogram', 'report.stdmaterial.activeprogram', 'status.project.material.realtime',
  'status.project.realtime', 'status.promotion.realtime', 'settings.project.realtime', 'settings.promotion.realtime',
  'report.project.activeprogram', 'report.promotion.activeprogram', 'report.material.activeprogram',
  'status.material.ad.realtime',
];
const num = value => JSON.rawJSON(String(value));

function task(service, ordinal, accountIds) {
  return {id: String(9900000000000000000n + BigInt(ordinal)), service, accountIds, secret: randomBytes(16).toString('hex')};
}

const tasks = labels.map((service, index) => task(service, index, [account]));
const alternate = task('status.stdproject.realtime', 200, [otherAccount]);
const allTasks = [...tasks, alternate];
const taskFor = service => tasks.find(task => task.service === service);

function messageFor(task, data, patch, now = initialMs) {
  return {
    message_id: 'synthetic-event-01', subscribe_task_id: num(task.id), service_label: task.service,
    timestamp: now, publish_time: now - 1000, nonce: num('9223372036854775807'), data, ...patch,
  };
}

const statusData = {
  account_id: num(account), account_type: 'ADVERTISER', event: 'PROJECT_STATUS_CHANGE',
  content: {project_ids: [num(project)], status_first: 'PROJECT_STATUS_ENABLE', status_second: []},
};

const authDetails = {app_id: num(appId), account_relation: {core_user_ids: [num(otherAccount)]}};
const advertised = {advertiser_ids: [num(account)], account_relation: {agent_ids: [num(otherAccount)]}};

async function signature(raw, secret) {
  const key = await webcrypto.subtle.importKey(
    'raw', Buffer.from(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign'],
  );
  return Buffer.from(await webcrypto.subtle.sign('HMAC', key, Buffer.from(raw))).toString('hex');
}

async function send(origin, task, body, secret = task.secret) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return fetch(origin + path, {
    method: 'POST', body: raw,
    headers: {'Content-Type': 'application/json; charset=UTF-8', 'X-Open-Signature': await signature(raw, secret)},
  });
}

async function expectReply(response, status) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/u);
  const payload = await response.json();
  assert.equal(payload.BaseResp.StatusCode, status);
  return payload;
}

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-spi-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return join(directory, 'inbox.sqlite');
}

async function start(file, subscriptions, now) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS invalidations (
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      project_ids TEXT NOT NULL,
      task_ids TEXT NOT NULL
    ) STRICT
  `);
  const write = db.prepare('INSERT INTO invalidations VALUES (?, ?, ?, ?)');
  const read = db.prepare('SELECT * FROM invalidations ORDER BY rowid');
  const spi = createSpi({
    db, appId, tasks: subscriptions, now,
    invalidate({accountId, kind, projectIds, taskIds}) {
      write.run(accountId, kind, JSON.stringify(projectIds), JSON.stringify(taskIds));
    },
  });
  const server = createServer(spi.handle);
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  return {
    db, spi, origin: `http://127.0.0.1:${server.address().port}`,
    rows: () => read.all().map(({account_id, kind, project_ids, task_ids}) => ({
      accountId: account_id, kind, projectIds: JSON.parse(project_ids), taskIds: JSON.parse(task_ids),
    })),
    async close() {
      spi.close();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      db.close();
    },
  };
}

async function fixture(t, subscriptions, now) {
  const app = await start(await sandbox(t), subscriptions, now);
  t.after(() => app.close());
  return app;
}

test('地址挑战支持 GET、POST 查询和 POST 请求体，原样返回超长随机数', async t => {
  const {origin, spi} = await fixture(t, [], () => initialMs);
  const challenge = '9223372036854775807';
  for (const method of ['GET', 'POST']) {
    const response = await fetch(origin + path + '?event=verify_webhook&challenge=' + challenge, {method});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), `{"BaseResp":{"StatusCode":200,"StatusMessage":"ok"},"challenge":${challenge}}`);
  }
  const response = await fetch(origin + path, {
    method: 'POST',
    body: `{"event":"verify_webhook","challenge":${challenge}}`,
    headers: {'Content-Type': 'application/json'},
  });
  assert.equal(await response.text(), `{"BaseResp":{"StatusCode":200,"StatusMessage":"ok"},"challenge":${challenge}}`);
  await expectReply(await fetch(origin + path + '?event=verify_webhook&challenge=1&challenge=2'), 400);
  await expectReply(await fetch(origin + path + '?event=verify_webhook&challenge=1e2'), 400);
  await expectReply(await fetch(origin + path.slice(0, -1) + '?event=verify_webhook&challenge=1'), 404);
  await expectReply(await fetch(origin + path, {method: 'DELETE'}), 405);
  assert.equal(spi.health().pending, 0);
});

test('按原始 UTF-8 字节验签，拒绝篡改、重复字段、越权和签名重用', async t => {
  const {origin, spi, rows} = await fixture(t, allTasks, () => initialMs);
  const task = tasks[0];
  const body = messageFor(task, {...statusData, label: '投放中'}, authDetails);
  const raw = JSON.stringify(body, null, 2) + '\n';
  const rawSignature = await signature(raw, task.secret);
  const compactResponse = await fetch(origin + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: {'Content-Type': 'application/json', 'X-Open-Signature': rawSignature},
  });
  await expectReply(compactResponse, 401);
  await expectReply(await send(origin, task, raw, alternate.secret), 401);

  const duplicatedHeader = await new Promise((resolve, reject) => {
    const req = request(origin + path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Open-Signature': [rawSignature, rawSignature]},
    }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end(raw);
  });
  assert.equal(duplicatedHeader, 401);

  const oversized = await new Promise((resolve, reject) => {
    const req = request(origin + path, {
      method: 'POST', headers: {'Content-Type': 'application/json', 'Content-Length': 1024 * 1024 + 1},
    }, res => {
      res.resume();
      res.once('end', () => {
        resolve(res.statusCode);
        req.destroy();
      });
    });
    req.once('error', reject);
    req.flushHeaders();
  });
  assert.equal(oversized, 413);
  const escapedDuplicate = raw.replace('"subscribe_task_id":', `"subscr\\u0069be_task_id": "${task.id}", "subscribe_task_id":`);
  await expectReply(await send(origin, task, escapedDuplicate), 400);
  const inner = JSON.stringify(statusData).replace('"account_id":', `"account_id":"${otherAccount}","account_id":`);
  await expectReply(await send(origin, task, messageFor(task, inner, authDetails)), 400);
  await expectReply(await send(origin, task, {...body, subscribe_task_id: num(alternate.id)}), 401);
  await expectReply(await send(origin, task, {...body, service_label: 'settings.stdproject.realtime'}), 403);
  await expectReply(await send(origin, task, {...body, app_id: num(otherAccount)}), 403);
  await expectReply(await send(origin, task, {...body, data: {...statusData, account_id: num(otherAccount)}}), 403);
  await expectReply(await send(origin, task, {...body, data: {...statusData, account_type: 'AGENT'}}), 403);
  await expectReply(await send(origin, task, {...body, advertiser_ids: [num(otherAccount)]}), 403);
  await expectReply(await send(origin, task, {...body, data: {...statusData, event: 'UNRELATED'}}), 400);
  await expectReply(await send(origin, task, raw.replace(project, '9e18')), 400);
  await expectReply(await send(origin, task, {...body, timestamp: Math.trunc(initialMs / 1000)}), 400);
  await expectReply(await send(origin, task, {...body, timestamp: initialMs - 5 * minute - 1}), 400);
  await expectReply(await send(origin, task, {...body, timestamp: initialMs + 5 * minute + 1}), 400);
  await expectReply(await send(origin, task, {...body, publish_time: initialMs + 5 * minute + 1}), 400);
  await expectReply(await send(origin, task, {...body, publish_time: initialMs - 8 * day}), 400);
  assert.equal(spi.health().pending, 0);

  await expectReply(await send(origin, task, raw), 200);
  await expectReply(await send(origin, task, {...body, message_id: 'new-id-same-nonce'}), 409);
  await expectReply(await send(origin, task, {...body, nonce: 21}), 200);
  await expectReply(await send(origin, task, {...body, nonce: 21, message_id: 'new-id-on-retry-nonce'}), 409);
  await expectReply(await send(origin, task, {
    ...body, nonce: 22, data: {...statusData, content: {project_ids: [num(otherProject)]}},
  }), 409);
  await expectReply(await send(origin, task, raw), 200);
  assert.deepEqual(await spi.drain(), {processed: 1, failed: 0});
  assert.deepEqual(rows(), [{accountId: account, kind: 'standard', projectIds: [project], taskIds: []}]);
  assert.equal(spi.health().lastCompletedAt, initialMs);
});

test('按服务逐项核对智擎项目、标准版项目和单元、定向溢价任务、素材的事件字段和版别', async t => {
  const {origin, spi, db, rows} = await fixture(t, allTasks, () => initialMs);
  const advertiser = {account_id: num(account), account_type: 'ADVERTISER'};
  const actor = {user_id: num(account)};
  const report = {app_id: num(appId), core_user_id: num(otherAccount)};
  const cases = [
    ['standard', statusData, {...authDetails, publish_time: Math.trunc(initialMs / 1000)}],
    ['standard', {...advertiser, content: {project_ids: [num(project)], landing_type: 'SHOP'}}, authDetails],
    ['standard', {...actor, event: 'PROJECT', content: {project_ids: [num(project)]}}, advertised],
    ['tasks', {...actor, event: 'SCHEDULE', content: {project_id: num(project), schedule_ids: [num(schedule)]}}, advertised],
    ['materials', {...actor, content: {material_ids: [num(material)]}}, advertised],
    ['materials', JSON.stringify({...advertiser, content: {project_id: num(project), add_material_infos: [
      {material_id: material, material_type: 'IMAGE'},
    ], remove_material_infos: []}}), authDetails],
    ['marketing', {...actor, event: 'PROJECT_STATUS_CHANGE', content: {project_ids: [num(otherProject)]}}, advertised],
    ['marketing', {...actor, event: 'PROMOTION_STATUS_CHANGE', content: {promotion_ids: [num(promotion)]}}, advertised],
    ['marketing', {...advertiser, content: {project_id: [num(otherProject)]}}, authDetails],
    ['marketing', {...advertiser, content: {promotion_id: [num(promotion)]}}, authDetails],
    ['marketing', {...report, project_ids: [num(otherProject)]}, advertised],
    ['marketing', {...report, promotion_ids: [num(promotion)]}, advertised],
    ['materials', {...report, material_ids: [num(material)]}, advertised],
    ['materials', {...actor, event: 'CREATE', content: {material_ids: [num(material)], material_type: 'image'}}, advertised],
  ];
  const event = db.prepare('SELECT kind FROM orgbravo_spi_inbox WHERE service = ?');
  for (const [index, [kind, data, extra]] of cases.entries()) {
    const task = tasks[index];
    await expectReply(await send(origin, task, messageFor(task, data, extra)), 200);
    assert.equal(event.get(task.service).kind, kind, task.service);
  }
  const projectReport = taskFor('report.stdproject.activeprogram');
  const [, data] = cases[2];
  await expectReply(await send(origin, projectReport, messageFor(projectReport, data, {
    advertiser_ids: [num(account), num(otherAccount)], message_id: 'multi-account-report',
  })), 400);
  await expectReply(await send(origin, projectReport, messageFor(projectReport, {
    ...data, user_id: num(otherAccount),
  }, advertised)), 403);
  assert.deepEqual(await spi.drain(), {processed: cases.length, failed: 0});
  const byKind = Object.fromEntries(rows().map(row => [row.kind, row]));
  assert.deepEqual(byKind, {
    standard: {accountId: account, kind: 'standard', projectIds: [project], taskIds: []},
    tasks: {accountId: account, kind: 'tasks', projectIds: [project], taskIds: [schedule]},
    marketing: {accountId: account, kind: 'marketing', projectIds: [], taskIds: []},
    materials: {accountId: account, kind: 'materials', projectIds: [], taskIds: []},
  });
});

test('并发投递合并同户同类消息，跨任务的消息编号及重放窗口相互独立', async t => {
  const {origin, spi, rows} = await fixture(t, allTasks, () => initialMs);
  const status = tasks[0];
  const report = taskFor('report.stdschedule.activeprogram');
  const second = messageFor(status, {...statusData, content: {project_ids: [num(otherProject), num(project)]}}, {
    ...authDetails, nonce: 2, message_id: 'also-pending',
  });
  const reports = [schedule, anotherSchedule].map((id, index) => messageFor(report, {
    user_id: num(account), event: 'SCHEDULE', content: {project_id: num(project), schedule_ids: [num(id)]},
  }, {...advertised, message_id: 'schedule-' + index, nonce: index}));
  const responses = await Promise.all([
    ...Array.from({length: 6}, () => send(origin, status, messageFor(status, statusData, authDetails))),
    send(origin, status, second),
    send(origin, alternate, messageFor(alternate, {...statusData, account_id: num(otherAccount)}, authDetails)),
    ...reports.map(message => send(origin, report, message)),
  ]);
  for (const response of responses) await expectReply(response, 200);
  assert.equal(spi.health().pending, 5);
  const results = await Promise.all([spi.drain(), spi.drain(), spi.drain()]);
  assert.deepEqual(results, Array.from({length: 3}, () => ({processed: 5, failed: 0})));
  const batch = rows();
  assert.equal(batch.length, 3);
  assert.deepEqual(new Set(batch.find(x => x.accountId === account && x.kind === 'standard').projectIds),
    new Set([project, otherProject]));
  assert.deepEqual(batch.find(x => x.accountId === otherAccount).projectIds, [project]);
  assert.deepEqual(new Set(batch.find(x => x.kind === 'tasks').taskIds), new Set([schedule, anotherSchedule]));
});

test('消息写入失败返回可重试响应，已发送的请求可完整重投', async t => {
  const file = await sandbox(t);
  const writer = await start(file, tasks, () => initialMs);
  const lock = new DatabaseSync(file);
  t.after(async () => {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
    await writer.close();
  });
  const subscription = tasks[0];
  const body = messageFor(subscription, statusData, authDetails);
  lock.exec('BEGIN IMMEDIATE');
  await expectReply(await send(writer.origin, subscription, body), 503);
  assert.equal(writer.spi.health().pending, 0);
  lock.exec('ROLLBACK');
  await expectReply(await send(writer.origin, subscription, body), 200);
  assert.deepEqual(await writer.spi.drain(), {processed: 1, failed: 0});
  assert.equal(writer.rows().length, 1);
});

test('入列失败通过 SQLite 保存重试时间，重新打开后可恢复且其他账户继续入列', async t => {
  const file = await sandbox(t);
  let at = initialMs;
  const clock = () => at;
  let app = await start(file, allTasks, clock);
  t.after(() => app.close());
  app.db.exec(`
    CREATE TRIGGER queue_full AFTER INSERT ON invalidations
    WHEN NEW.account_id = '${account}'
    BEGIN SELECT RAISE(FAIL, '队列暂时不可写'); END;
  `);
  await expectReply(await send(app.origin, tasks[0], messageFor(tasks[0], statusData, authDetails)), 200);
  await expectReply(await send(app.origin, alternate, messageFor(alternate, {
    ...statusData, account_id: num(otherAccount),
  }, authDetails)), 200);
  assert.deepEqual(await app.spi.drain(), {processed: 1, failed: 1});
  assert.equal(app.spi.health().lastErrorAt, at);
  assert.equal(app.spi.health().retrying, 1);
  assert.deepEqual(app.rows().map(x => x.accountId), [otherAccount]);
  await app.close();

  app = await start(file, allTasks, clock);
  app.db.exec('DROP TRIGGER queue_full');
  at += 999;
  assert.deepEqual(await app.spi.drain(), {processed: 0, failed: 0});
  assert.equal(app.spi.health().pending, 1);
  at++;
  assert.deepEqual(await app.spi.drain(), {processed: 1, failed: 0});
  assert.deepEqual(app.rows().map(x => x.accountId), [otherAccount, account]);
  assert.equal(app.spi.health().pending, 0);
});

test('中心确认接收后进程被终止，重启从 SQLite 恢复并保留去重记录', async t => {
  const file = await sandbox(t);
  const serverModule = new URL('../src/orgbravo/spi.mjs', import.meta.url);
  const script = `
    import {createServer} from 'node:http';
    import {DatabaseSync} from 'node:sqlite';
    import {createSpi} from ${JSON.stringify(serverModule.href)};
    process.once('message', ({file, task, appId, time}) => {
      const db = new DatabaseSync(file);
      const spi = createSpi({db, appId, tasks: [task], now: () => time, invalidate() { process.exit(22); }});
      const server = createServer((req, res) => {
        res.once('finish', () => process.kill(process.pid, 'SIGKILL'));
        void spi.handle(req, res);
      });
      server.listen(0, '127.0.0.1', () => process.send(server.address().port));
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  const subscription = tasks[0];
  child.send({file, task: subscription, appId, time: initialMs});
  const port = await Promise.race([
    once(child, 'message').then(([port]) => port),
    exit.then(() => { throw new Error('临时回调进程提前退出'); }),
  ]);
  const body = messageFor(subscription, statusData, authDetails);
  await expectReply(await send(`http://127.0.0.1:${port}`, subscription, body), 200);
  assert.deepEqual(await exit, [null, 'SIGKILL']);

  const recovered = await start(file, [subscription], () => initialMs);
  t.after(() => recovered.close());
  assert.equal(recovered.spi.health().pending, 1);
  assert.deepEqual(await recovered.spi.drain(), {processed: 1, failed: 0});
  await expectReply(await send(recovered.origin, subscription, body), 200);
  assert.deepEqual(await recovered.spi.drain(), {processed: 0, failed: 0});
  assert.deepEqual(recovered.rows(), [{accountId: account, kind: 'standard', projectIds: [project], taskIds: []}]);
});

test('重启后旧队列中版别倒置的记录按订阅服务派发，保留原消息去重记录', async t => {
  const file = await sandbox(t);
  const subscription = tasks[0];
  const body = messageFor(subscription, statusData, authDetails);
  const app = await start(file, [subscription], () => initialMs);
  try {
    await expectReply(await send(app.origin, subscription, body), 200);
    const changes = app.db.prepare("UPDATE orgbravo_spi_inbox SET kind = 'marketing' WHERE completed_at IS NULL").run();
    assert.equal(changes.changes, 1);
  } finally {
    await app.close();
  }
  const reopened = await start(file, [subscription], () => initialMs);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.spi.drain(), {processed: 1, failed: 0});
  await expectReply(await send(reopened.origin, subscription, body), 200);
  assert.deepEqual(await reopened.spi.drain(), {processed: 0, failed: 0});
  assert.deepEqual(reopened.rows(), [{accountId: account, kind: 'standard', projectIds: [project], taskIds: []}]);
});

test('重新打开时检查当前订阅授权，到期清理消息和随机数记录', async t => {
  const file = await sandbox(t);
  let at = initialMs;
  const clock = () => at;
  const subscription = tasks[0];
  const body = messageFor(subscription, statusData, authDetails);
  const app = await start(file, [subscription], clock);
  try {
    await expectReply(await send(app.origin, subscription, body), 200);
  } finally {
    await app.close();
  }
  const reopened = await start(file, [{...subscription, accountIds: [otherAccount]}], clock);
  t.after(() => reopened.close());
  assert.equal(reopened.spi.health().pending, 1);
  assert.deepEqual(await reopened.spi.drain(), {processed: 0, failed: 0});
  await expectReply(await send(reopened.origin, subscription, body), 403);
  assert.equal(reopened.rows().length, 0);
  assert.equal(reopened.spi.health().pending, 0);

  at += 8 * day;
  assert.deepEqual(await reopened.spi.drain(), {processed: 0, failed: 0});
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM orgbravo_spi_inbox').get().n, 0);
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM orgbravo_spi_nonces').get().n, 0);
  assert.equal(reopened.spi.health().lastReceivedAt, null);
});

test('空闲时自动入列，并拒绝复用订阅任务密钥', async t => {
  const subscription = tasks[0];
  const {origin, spi, db, rows} = await fixture(t, [subscription], Date.now);
  assert.throws(() => createSpi({
    db, appId, tasks: [subscription, {...alternate, secret: subscription.secret}], now: Date.now, invalidate() {},
  }), /独立验证密钥/u);
  await expectReply(await send(origin, subscription, messageFor(subscription, statusData, authDetails, Date.now())), 200);
  const deadline = performance.now() + 3000;
  while (spi.health().pending && performance.now() < deadline) await wait(20);
  assert.equal(rows().length, 1);
  assert.equal(spi.health().pending, 0);
});
