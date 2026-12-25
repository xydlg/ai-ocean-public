import assert from 'node:assert/strict';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {adviceStorage} from '../src/orgbravo/advice.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {backupKnowledge, restoreKnowledge} from '../src/orgbravo/knowledge-backup.mjs';
import {createKnowledgeMirror} from '../src/orgbravo/knowledge-mirror.mjs';
import {createKnowledgeSync, knowledgeRole} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {parseServerJson} from '../src/orgbravo/server-config.mjs';

const key = () => randomBytes(32).toString('hex');
const signal = new AbortController().signal;
const body = request => ({action: 'workspace', domain: 'knowledge', request});
const status = {action: 'mirrorStatus'};
const unconfirmed = {status: 409, code: 'MIRROR_INCOMPLETE'};

function database(t, filename = ':memory:') {
  const db = new DatabaseSync(filename);
  t.after(() => { if (db.isOpen) db.close(); });
  return db;
}

function fixture(t) {
  const db = database(t), center = database(t), scope = key(), requests = [];
  const grant = {administrator: true, principal: key()};
  const mirror = createKnowledgeMirror({db: center, now: Date.now});
  function send(request, active) {
    active.throwIfAborted();
    const encoded = Buffer.from(JSON.stringify(body(request)));
    assert.ok(encoded.length < 64 * 1024);
    requests.push(request);
    const data = mirror(grant, parseServerJson(encoded).request);
    assert.ok(Buffer.byteLength(JSON.stringify({ok: true, data})) < 64 * 1024);
    return data;
  }
  const options = {db, scope, send, signal};
  return {db, scope, grant, center, requests, mirror, options, store: createLearningStore(options)};
}

function compare(original, restored, store) {
  for (const table of ['learning_log', 'learning_latest']) {
    const before = original.prepare('SELECT * FROM ' + table + ' WHERE owner=? ORDER BY seq').all(store.digest('owner'));
    assert.deepEqual(restored.prepare('SELECT * FROM ' + table + ' ORDER BY seq').all(), before);
  }
}

function appendLegacyBatch({options, store, db}, id) {
  const hash = data => createHash('sha256').update(data).digest('hex');
  const head = options.send(status, signal), version = head.version + 1, rows = head.rows + 1;
  store.transaction(() => store.append('sample', id, {id}, version));
  const record = db.prepare('SELECT * FROM learning_log ORDER BY seq DESC LIMIT 1').get();
  const {seq, owner, kind, subject, binding, room, at, payload} = record;
  const entries = [[seq, kind, subject, binding, room, at, payload.length]];
  const header = adviceStorage(store.digest('mirror', 1)).seal([head.hash, rows, hash(payload)], version, entries);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  const data = Buffer.concat([size, header, payload]);
  options.send({action: 'mirrorPut', version, previous: head.hash, hash: hash(data), rows,
    size: data.length, offset: 0, data: data.toString('base64')}, signal);
  db.prepare('UPDATE learning_backup SET version=?,hash=?,rows=?,through=? WHERE owner=?')
    .run(version, hash(data), rows, seq, owner);
}

test('管理员初次备份全新空库或已初始化的无记录库仅查询状态，首份空场次目录可以正常提交', async t => {
  const {options, requests, center} = fixture(t);
  const empty = {version: 0, rows: 0, updatedAt: null, pending: false};
  assert.deepEqual(await backupKnowledge({...options, db: database(t)}), empty);
  const service = createLearning({...options, now: Date.now, demo: false});
  assert.deepEqual(await backupKnowledge(options), empty);
  assert.deepEqual(requests, [status, status]);
  assert.equal(center.prepare('SELECT count(*) AS n FROM td_knowledge_mirror').get().n, 0);
  const asOf = Date.now();
  service.observe({company: 'orgbravo', version: '2.0', asOf, rooms: [], watch: [], controlAccountIds: [],
    accounts: [{accountId: demoAccounts[0].accountId, costAt: asOf, costFen: 0, awemes: []}],
    health: {directoryReady: true, directoryAt: asOf, ordersEnabled: true}});
  const first = await backupKnowledge(options);
  assert.equal(first.version, 1);
  assert.equal(first.rows, 1);
  assert.equal(options.db.prepare('SELECT kind FROM learning_log').get().kind, 'directory');
  assert.deepEqual(await backupKnowledge(options), first);
});

test('显式封存最后完整版本，排除后续跨批的新增与检查点改写，追平后仍可正常恢复', async t => {
  const {store, requests, options, db} = fixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'td-archive-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'snapshot.sqlite');
  const copy = {...options, lastComplete: true, db: database(t, file)};
  await assert.rejects(restoreKnowledge(copy), unconfirmed);
  await assert.rejects(restoreKnowledge({...copy, lastComplete: 'true'}), {status: 400});
  store.transaction(() => store.checkpoint('confirmed', 'room', {asOf: 1}, 1));
  await backupKnowledge(options);
  store.transaction(() => {
    store.checkpoint('confirmed', 'room', {asOf: 2}, 2);
    store.append('sample', 'room', {id: 1}, 2);
  });
  const sealed = await backupKnowledge(options);
  const records = db.prepare('SELECT * FROM learning_log ORDER BY seq').all();
  const index = db.prepare('SELECT * FROM learning_latest ORDER BY seq').all();
  store.transaction(() => {
    store.checkpoint('confirmed', 'room', {asOf: 3}, 3);
    for (let i = 0; i < 2049; i++) store.append('sample', String(i), {i}, i + 3);
  });
  const tip = await backupKnowledge(options);
  assert.equal(tip.pending, true);
  assert.equal(tip.version, sealed.version + 16);
  assert.equal(tip.rows, 2049);
  await assert.rejects(restoreKnowledge({...options, db: copy.db}), unconfirmed);
  requests.length = 0;
  const result = await restoreKnowledge(copy);
  assert.deepEqual(result, {...sealed, updatedAt: null, readOnly: true,
    headVersion: tip.version, headRows: tip.rows, headUpdatedAt: tip.updatedAt, uploadVersion: null});
  assert.deepEqual(copy.db.prepare('SELECT * FROM learning_log ORDER BY seq').all(), records);
  assert.deepEqual(copy.db.prepare('SELECT * FROM learning_latest ORDER BY seq').all(), index);
  assert.equal(copy.db.prepare('SELECT count(*) AS n FROM learning_backup').get().n, 0);
  assert.equal(copy.db.prepare('SELECT count(*) AS n FROM learning_backup_proof').get().n, 0);
  assert.equal(createLearningStore(copy).get('confirmed', 'room').asOf, 2);
  assert.throws(() => copy.db.exec('DELETE FROM learning_log'), /readonly/u);
  copy.db.close();
  assert.ok(requests.every(row => ['mirrorRead', 'mirrorStatus'].includes(row.action)));
  const reads = requests.filter(row => row.action === 'mirrorRead');
  assert.ok(reads.length > 1);
  assert.equal(new Set(reads.map(row => row.version + '/' + row.offset)).size, reads.length);
  requests.length = 0;
  await assert.rejects(backupKnowledge({...options, db: database(t, file)}), {status: 409});
  assert.deepEqual(requests, []);
  const final = await backupKnowledge(options);
  assert.equal(final.pending, false);
  const restored = {...options, db: database(t)};
  assert.deepEqual(await restoreKnowledge(restored), final);
  compare(db, restored.db, store);
  assert.deepEqual(await backupKnowledge(restored), final);
  const current = {...options, db: database(t), lastComplete: true};
  assert.deepEqual(await restoreKnowledge(current), {...final, readOnly: true, headVersion: final.version,
    headRows: final.rows, headUpdatedAt: final.updatedAt, uploadVersion: null});
  compare(db, current.db, store);
});

test('显式封存期间中心提交新版本或目标库另有写入时拒绝发布，保留并发写入', async t => {
  const {store, options} = fixture(t);
  store.transaction(() => store.append('sample', 'one', {id: 1}, 1));
  await backupKnowledge(options);
  const target = {...options, db: database(t), lastComplete: true};
  const send = async (request, active) => {
    assert.equal(target.db.isTransaction, false);
    const reply = options.send(request, active);
    if (request.action === 'mirrorRead') {
      store.transaction(() => store.append('sample', 'two', {id: 2}, 2));
      await backupKnowledge(options);
    }
    return reply;
  };
  const changed = error => error.status === 409 && error.code === undefined;
  await assert.rejects(restoreKnowledge({...target, send}), changed);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM learning_log').get().n, 0);
  const local = createLearningStore(target);
  const inProgress = restoreKnowledge(target);
  local.transaction(() => local.append('sample', 'local', {id: 3}, 3));
  await assert.rejects(inProgress, changed);
  assert.deepEqual(local.list('sample'), [{id: 3}]);
  assert.equal(target.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='learning_backup_archive'").get(), undefined);
  assert.equal(target.db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name LIKE 'learning_restore%'").get(), undefined);
});

test('旧版无完整性标记的镜像须由原库核对，确认仅追加一行，混合版本恢复后无需重复提交', async t => {
  const source = fixture(t);
  const {options, center, requests, db, store} = source;
  await backupKnowledge(options);
  appendLegacyBatch(source, 'one');
  appendLegacyBatch(source, 'two');
  const target = {...options, db: database(t)};
  await assert.rejects(restoreKnowledge(target), {status: 409});
  await assert.rejects(restoreKnowledge({...target, lastComplete: true}), unconfirmed);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM learning_log').get().n, 0);
  const history = () => center.prepare('SELECT * FROM td_knowledge_mirror WHERE version<=2 ORDER BY version').all();
  const originals = history();
  const restoreData = center.prepare('UPDATE td_knowledge_mirror SET data=? WHERE version=2');
  const corrupt = Buffer.from(originals[1].data);
  corrupt[corrupt.length - 1] ^= 1;
  restoreData.run(corrupt);
  await assert.rejects(backupKnowledge(options), {status: 503});
  restoreData.run(originals[1].data);
  requests.length = 0;
  const upgraded = await backupKnowledge(options);
  assert.deepEqual([upgraded.version, upgraded.rows, upgraded.pending], [3, 2, false]);
  assert.equal(requests.filter(row => row.action === 'mirrorPut').length, 1);
  assert.deepEqual(history(), originals);
  assert.deepEqual(await restoreKnowledge(target), upgraded);
  compare(db, target.db, store);
  requests.length = 0;
  assert.deepEqual(await backupKnowledge(options), upgraded);
  assert.deepEqual(await backupKnowledge(target), upgraded);
  assert.deepEqual(requests, [status, status]);
});

test('旧版链头与本机记录不符时禁止确认，确有待发检查点时允许原库续传', async t => {
  const source = fixture(t);
  const {options, db, store} = source;
  await backupKnowledge(options);
  appendLegacyBatch(source, 'one');
  store.transaction(() => store.checkpoint('sample', 'one', {id: '本机修订'}, 2));
  db.exec('DELETE FROM learning_backup_changes');
  await assert.rejects(backupKnowledge(options), {status: 503});
  assert.equal(options.send(status, signal).version, 1);
  store.transaction(() => store.checkpoint('sample', 'one', {id: '再次修订'}, 3));
  const confirmed = await backupKnowledge(options);
  assert.deepEqual([confirmed.version, confirmed.rows], [2, 1]);
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(db, restored, store);
});

test('首份备份只收到部分分片时不能当成空快照恢复', async t => {
  const {options, store} = fixture(t);
  store.transaction(() => store.append('input', 'one', {text: 'X'.repeat(70_000)}, 1));
  const cancel = new AbortController();
  const send = (request, active) => {
    const reply = options.send(request, active);
    if (request.action === 'mirrorPut') cancel.abort();
    return reply;
  };
  await assert.rejects(backupKnowledge({...options, send, signal: cancel.signal}), {name: 'AbortError'});
  const target = {...options, db: database(t)};
  await assert.rejects(restoreKnowledge(target), {status: 409});
  await assert.rejects(restoreKnowledge({...target, lastComplete: true}), unconfirmed);
  const result = await backupKnowledge(options);
  assert.deepEqual(await restoreKnowledge(target), result);
  compare(options.db, target.db, store);
});

test('回环中心管理员首次采集后自动备份成功，同身份换空库时阻止覆盖并允许恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-first-knowledge-'));
  const at = Date.UTC(2026, 11, 15, 6), now = () => at;
  const token = key(), accountIds = demoAccounts.map(row => row.accountId);
  const devices = [{id: 'admin', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds, controlAccountIds: [], expiresAt: at + 86_400_000}];
  let center, source;
  t.after(async () => {
    await center?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
  });
  source = await startDemoSources({now, standalone: true, openedAt: at - 30 * 60_000});
  center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0, devices, now,
    ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    collectionAccountIds: accountIds, adminDeviceIds: ['admin'], requireManagedPolicy: true, intervalMs: 3_600_000});
  await center.center.tick();
  const connection = centerConnection(center.url, token);
  const scope = createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'learning', connection.url.href])).digest('hex');
  const active = AbortSignal.timeout(15_000);
  const view = await centerState(connection, active, 'summary');
  const role = knowledgeRole(view);
  assert.equal(role.admin, true);
  assert.ok(view.rooms.length > 0);
  const send = async (request, signal) => (await callCenter(connection, '/api/control', body(request), signal)).data;
  const db = database(t, join(directory, 'learning.sqlite'));
  const options = {db, scope, send, signal: active};
  const service = createLearning({db, scope, now, demo: false});
  assert.equal((await send(status, active)).version, 0);
  const sync = createKnowledgeSync({connection, scope, lifetime: active});
  sync.authorize(role);
  service.observe(view);
  sync.schedule({db, service});
  await sync.idle();
  const {backup} = await sync.request({action: 'central'}, view, active);
  const head = await send(status, active);
  assert.equal(backup.state, 'ready');
  assert.ok(head.rows > 1);
  assert.equal(head.rows, db.prepare('SELECT count(*) AS n FROM learning_log').get().n);
  assert.equal(backup.records, head.rows);
  assert.equal((await backupKnowledge(options)).version, head.version);
  const alternate = {...options, db: database(t)};
  await assert.rejects(backupKnowledge(alternate), {status: 409});
  assert.deepEqual(await send(status, active), head);
  assert.equal((await restoreKnowledge(alternate)).rows, head.rows);
  compare(db, alternate.db, createLearningStore(options));
  assert.equal((await backupKnowledge(alternate)).version, head.version);
});

test('仅上传本机当前范围的密文，增量覆盖同一时间的检查点修改，空库恢复全部版本和最新索引', async t => {
  const {db, scope, store, center, requests, options} = fixture(t);
  const other = createLearningStore({db, scope: key()});
  const note = '个人记录不可在中心明文出现', roomId = '999000720000000001', binding = store.digest('anchor', roomId);
  store.transaction(() => {
    store.append('annotation', roomId, {roomId, binding, note}, 10);
    other.append('card', 'private', {text: note}, 10);
    store.checkpoint('confirmed', roomId, {roomId, binding, asOf: 11}, 11);
    store.checkpoint('archiveDay', 'day', {asOf: 11}, 11);
    store.checkpoint('directory', 'current', {asOf: 11}, 11);
  });
  const first = await backupKnowledge(options);
  assert.equal(first.rows, 4);
  assert.equal(first.pending, false);
  const wire = JSON.stringify(requests);
  const raw = Buffer.from(center.prepare('SELECT data FROM td_knowledge_mirror').get().data);
  for (const secret of [scope, note, roomId, binding, store.digest('owner'), store.digest('knowledge', 1), 'annotation']) {
    assert.ok(!wire.includes(secret) && !raw.includes(secret));
  }
  const payload = db.prepare("SELECT payload FROM learning_log WHERE kind='annotation'").get().payload;
  assert.ok(raw.includes(payload));
  assert.equal(center.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger'").get().n, 0);
  assert.throws(() => store.transaction(() => {
    store.checkpoint('directory', 'current', {asOf: 21}, 11);
    throw new Error('取消本次写入');
  }), /取消本次写入/u);
  requests.length = 0;
  assert.deepEqual(await backupKnowledge(options), first);
  assert.deepEqual(requests, [status]);
  store.transaction(() => {
    store.checkpoint('confirmed', roomId, {roomId, binding, asOf: 20}, 11);
    store.checkpoint('confirmed', roomId, {roomId, binding, asOf: 21}, 11);
    store.checkpoint('archiveDay', 'day', {asOf: 22}, 11);
    store.checkpoint('directory', 'current', {asOf: 23}, 11);
    store.append('annotation', roomId, {roomId, binding, note: note + '修订'}, 23);
  });
  assert.equal(db.prepare('SELECT count(*) AS n FROM learning_backup_changes').get().n, 3);
  const second = await backupKnowledge(options);
  assert.equal(second.version, 2);
  assert.equal(second.rows, 5);
  assert.ok(!Buffer.from(center.prepare('SELECT data FROM td_knowledge_mirror WHERE version=2').get().data).includes(payload));
  const restored = database(t);
  const target = {...options, db: restored};
  assert.deepEqual(await restoreKnowledge(target), second);
  assert.equal(requests.filter(request => request.action === 'mirrorRead').length, 1);
  compare(db, restored, store);
  const copy = createLearningStore(target);
  assert.equal(copy.get('confirmed', roomId).asOf, 21);
  assert.deepEqual(copy.list('annotation', {versions: true}).map(item => item.note), [note + '修订', note]);
  assert.deepEqual(await backupKnowledge(target), second);
  await assert.rejects(restoreKnowledge(target), {status: 409});
  compare(db, restored, store);
  copy.transaction(() => copy.checkpoint('directory', 'current', {asOf: 30}, 30));
  const next = await backupKnowledge(target);
  assert.equal(next.rows, 5);
  assert.equal(next.version, 3);
});

test('最大日志经回环 HTTP 上传时断网，重新打开 SQLite 后按偏移续传，丢失提交回执仍可补齐新检查点', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-knowledge-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const filename = join(directory, 'learning.sqlite');
  const grant = {administrator: true, principal: key()};
  const center = database(t, join(directory, 'center.sqlite'));
  const mirror = createKnowledgeMirror({db: center, now: Date.now});
  const token = key(), packets = [], lengths = [];
  const http = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    lengths.push(raw.length);
    const {request} = parseServerJson(raw);
    const data = mirror(grant, request);
    if (request.action === 'mirrorPut' && request.version === 2) {
      packets.push(request.offset);
      if (request.offset === 0 || data.offset === request.size) return req.socket.destroy();
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({ok: true, data}));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  const connection = centerConnection('http://127.0.0.1:' + http.address().port, token);
  const send = async (request, active) => (await callCenter(connection, '/api/control', body(request), active)).data;
  const options = {db: database(t, filename), scope: key(), signal, send};
  const store = createLearningStore(options);
  store.transaction(() => store.checkpoint('directory', 'current', {asOf: 1}, 1));
  const first = await backupKnowledge(options);
  const text = 'T'.repeat(512 * 1024 - 28 - Buffer.byteLength(JSON.stringify({text: ''})));
  store.transaction(() => store.append('input', 'one', {text}, 2));
  await assert.rejects(backupKnowledge(options), {status: 502});
  options.db.close();
  const interrupted = mirror(grant, status);
  assert.equal(interrupted.version, 1);
  assert.ok(interrupted.upload.offset > 0);
  assert.throws(() => mirror(grant, {action: 'mirrorRead', version: 2, offset: 0}), {status: 409});
  assert.deepEqual(await restoreKnowledge({...options, db: database(t)}), first);
  options.db = database(t, filename);
  const reopened = createLearningStore(options);
  reopened.transaction(() => reopened.checkpoint('directory', 'current', {asOf: 3}, 3));
  await assert.rejects(backupKnowledge(options), {status: 502});
  assert.equal(packets[1], interrupted.upload.offset);
  assert.equal(mirror(grant, status).version, 2);
  const result = await backupKnowledge(options);
  assert.equal(result.rows, 2);
  assert.equal(result.version, 3);
  assert.equal(new Set(packets).size, packets.length);
  const restored = database(t);
  assert.deepEqual(await restoreKnowledge({...options, db: restored}), result);
  compare(options.db, restored, reopened);
  assert.ok(lengths.every(length => length < 64 * 1024));
});

test('不同管理员按主体隔离，重复分片幂等，两份本机库并发上传不会相互覆盖', async t => {
  const {store, options, requests, mirror, grant, center} = fixture(t);
  const other = {...options, db: database(t)};
  const otherStore = createLearningStore(other);
  store.transaction(() => store.append('card', 'one', {text: '原始内容'}, 1));
  otherStore.transaction(() => otherStore.append('card', 'one', {text: '另一个版本'}, 1));
  const attempts = await Promise.allSettled([backupKnowledge(options), backupKnowledge(other)]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(item => item.status === 'rejected').reason.status, 409);
  const head = mirror(grant, status);
  const packet = requests.find(item => item.hash === head.hash);
  const ack = mirror(grant, packet);
  assert.equal(ack.offset, packet.size);
  assert.deepEqual(mirror(grant, packet), ack);
  assert.equal(center.prepare('SELECT count(*) AS n FROM td_knowledge_mirror').get().n, 1);
  const alternate = {...grant, principal: key()};
  assert.equal(mirror(alternate, status).version, 0);
  const read = {action: 'mirrorRead', version: 1, offset: 0};
  assert.throws(() => mirror(alternate, read), {status: 409});
  assert.throws(() => mirror(alternate, {...read, principal: grant.principal}), {status: 400});
  for (const request of [read, packet, status]) {
    assert.throws(() => mirror({...grant, administrator: false}, request), {status: 403});
  }
  assert.throws(() => mirror(grant, {...packet, hash: key()}), {status: 409});
  assert.throws(() => mirror(grant, {...packet, data: 'A'.repeat(65536)}), {status: 400});
  assert.throws(() => mirror(grant, {...packet, version: 2, previous: key()}), {status: 409});
  assert.throws(() => mirror(grant, {...packet, scope: key()}), {status: 400});
  assert.deepEqual(mirror(grant, status), head);
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(attempts[0].status === 'fulfilled' ? options.db : other.db, restored, store);
});

test('原设备在分片上传时丢失，恢复库只能替换闲置的未完成批次，已完成版本永久禁止替换', async t => {
  const {store, options, requests, mirror, grant, center} = fixture(t);
  store.transaction(() => store.append('card', 'one', {text: '第一批'}, 1));
  const first = await backupKnowledge(options);
  const initial = requests.find(item => item.action === 'mirrorPut');
  store.transaction(() => store.append('input', 'large', {text: 'A'.repeat(100_000)}, 2));
  const cancel = new AbortController();
  const send = (request, active) => {
    const data = options.send(request, active);
    if (request.action === 'mirrorPut') cancel.abort();
    return data;
  };
  await assert.rejects(backupKnowledge({...options, send, signal: cancel.signal}), {name: 'AbortError'});
  const incomplete = mirror(grant, status).upload;
  const snapshot = await restoreKnowledge({...options, db: database(t), lastComplete: true});
  assert.deepEqual(snapshot, {...first, readOnly: true, headVersion: 1, headRows: 1,
    headUpdatedAt: first.updatedAt, uploadVersion: 2});
  const target = {...options, db: database(t)};
  assert.deepEqual(await restoreKnowledge(target), first);
  const copy = createLearningStore(target);
  copy.transaction(() => copy.append('card', 'two', {text: '恢复后新增'}, 3));
  await assert.rejects(backupKnowledge(target), {status: 409});
  assert.deepEqual(mirror(grant, status).upload, incomplete);
  center.exec('UPDATE td_knowledge_mirror SET updatedAt=updatedAt-1800001');
  assert.throws(() => mirror(grant, {...initial, hash: key()}), {status: 409});
  const next = await backupKnowledge(target);
  assert.equal(next.version, 2);
  assert.equal(next.rows, 2);
  assert.equal(mirror(grant, status).upload, null);
  await assert.rejects(backupKnowledge(options), {status: 409});
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(target.db, restored, copy);
});

test('上传每一批期间持续改写同一检查点，仍会迁移积压日志并保留下一轮的待发标记', async t => {
  const {store, options, db} = fixture(t);
  let revision = 0;
  function observe() {
    revision++;
    store.transaction(() => store.checkpoint('directory', 'current', {revision, value: 'X'.repeat(30_000)}, revision));
  }
  observe();
  await backupKnowledge(options);
  observe();
  store.transaction(() => {
    for (let i = 1; i <= 10; i++) store.append('input', String(i), {text: 'Y'.repeat(25_000)}, i);
  });
  const send = (request, active) => {
    const data = options.send(request, active);
    if (request.action === 'mirrorPut') observe();
    return data;
  };
  const first = await backupKnowledge({...options, send});
  assert.equal(first.rows, 11);
  assert.equal(first.pending, true);
  await assert.rejects(restoreKnowledge({...options, db: database(t)}), {status: 409});
  const next = await backupKnowledge(options);
  assert.equal(next.version, first.version + 1);
  assert.equal(next.pending, false);
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(db, restored, store);
});

test('同一事务的人工标注与样本跨批提交，重启后未追平的中心版本不能恢复，续传后可以完整恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-batch-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const grant = {administrator: true, principal: key()};
  const scope = key();
  function reopen() {
    const db = database(t, join(directory, 'local.sqlite'));
    const center = database(t, join(directory, 'center.sqlite'));
    const send = createKnowledgeMirror({db: center, now: Date.now}).bind(null, grant);
    return {db, center, scope, send, signal};
  }
  const original = reopen();
  const store = createLearningStore(original);
  store.transaction(() => {
    for (let i = 1; i < 16 * 128; i++) store.append('input', String(i), {i}, i);
  });
  const roomId = '999000720000000002';
  store.transaction(() => {
    store.append('annotation', roomId, {roomId, manual: true}, 3000);
    store.append('sample', roomId, {roomId, confounded: true}, 3000);
  });
  const partial = await backupKnowledge(original);
  assert.equal(partial.pending, true);
  assert.equal(partial.rows, 2048);
  assert.equal(original.send(status).upload, null);
  original.db.close();
  original.center.close();
  const resumed = reopen();
  const target = {...resumed, db: database(t)};
  await assert.rejects(restoreKnowledge(target), {status: 409});
  await assert.rejects(restoreKnowledge({...target, lastComplete: true}), unconfirmed);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM learning_log').get().n, 0);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM learning_latest').get().n, 0);
  assert.equal(target.db.prepare('SELECT version FROM learning_backup').get().version, 0);
  const complete = await backupKnowledge(resumed);
  assert.equal(complete.pending, false);
  assert.equal(complete.rows, 2049);
  assert.deepEqual(await restoreKnowledge(target), complete);
  compare(resumed.db, target.db, createLearningStore(resumed));
  assert.deepEqual(await backupKnowledge(target), complete);
});

test('每轮检查点变化超过分片上限时新增日志也能推进，压力解除后可以追平', async t => {
  const {store, options, db} = fixture(t);
  const value = 'Z'.repeat(27_500);
  const observe = at => store.transaction(() => {
    for (let i = 1; i <= 20; i++) store.checkpoint('confirmed', String(i), {value, at}, at);
  });
  observe(1);
  assert.equal((await backupKnowledge(options)).pending, true);
  assert.equal((await backupKnowledge(options)).pending, false);
  for (let at = 2; at <= 4; at++) {
    observe(at);
    store.transaction(() => store.append('input', String(at), {value, at}, at));
    const progress = await backupKnowledge(options);
    assert.equal(progress.rows, 19 + at);
    assert.equal(progress.pending, true);
  }
  assert.equal((await backupKnowledge(options)).pending, false);
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(db, restored, store);
});

test('错误密钥、篡改密文和恢复期间新增的本机记录均阻止恢复，损坏的本机日志不上传', async t => {
  const {store, options, center, db, mirror, grant} = fixture(t);
  store.transaction(() => store.append('card', 'one', {text: '第一批'}, 1));
  await backupKnowledge(options);
  store.transaction(() => store.append('card', 'two', {text: '第二批'}, 2));
  await backupKnowledge(options);
  const target = {...options, db: database(t)};
  await assert.rejects(restoreKnowledge({...target, scope: key()}), {status: 503});
  const local = createLearningStore(target);
  const restore = restoreKnowledge(target);
  local.transaction(() => local.append('card', 'local', {text: '本机正在写入'}, 1));
  await assert.rejects(restore, {status: 409});
  assert.deepEqual(local.list('card'), [{text: '本机正在写入'}]);
  db.exec('UPDATE learning_log SET payload=zeroblob(48) WHERE seq=2');
  await assert.rejects(backupKnowledge(options), {status: 503});
  assert.equal(mirror(grant, status).version, 2);
  const bytes = center.prepare('SELECT data FROM td_knowledge_mirror WHERE version=2').get().data;
  bytes[bytes.length - 1] ^= 1;
  const hash = createHash('sha256').update(bytes).digest('hex');
  center.prepare('UPDATE td_knowledge_mirror SET data=?,hash=? WHERE version=2').run(bytes, hash);
  const empty = database(t);
  await assert.rejects(restoreKnowledge({...options, db: empty}), {status: 503});
  await assert.rejects(restoreKnowledge({...options, db: empty, lastComplete: true}), {status: 503});
  assert.equal(empty.prepare('SELECT count(*) AS n FROM learning_log').get().n, 0);
  assert.equal(empty.prepare('SELECT count(*) AS n FROM learning_latest').get().n, 0);
  assert.equal(empty.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='learning_restore'").get(), undefined);
});

test('存量迁移每轮最多十六个分片，取消后保留进度，追平后仅核对状态', async t => {
  const {store, requests, options} = fixture(t);
  store.transaction(() => {
    for (let i = 1; i <= 2200; i++) store.append('sample', String(i), {i}, i);
  });
  const first = await backupKnowledge(options);
  assert.equal(first.pending, true);
  assert.equal(requests.filter(item => item.action === 'mirrorPut').length, 16);
  requests.length = 0;
  await assert.rejects(backupKnowledge({...options, signal: AbortSignal.abort()}), {name: 'AbortError'});
  assert.equal(requests.length, 0);
  const second = await backupKnowledge(options);
  assert.equal(second.rows, 2200);
  assert.equal(second.pending, false);
  assert.equal(requests[1].version, first.version + 1);
  requests.length = 0;
  assert.deepEqual(await backupKnowledge(options), second);
  assert.deepEqual(requests, [status]);
  const restored = database(t);
  await restoreKnowledge({...options, db: restored});
  compare(options.db, restored, store);
});
