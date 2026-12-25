import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {publish} from '../api/directory/snapshot.mjs';
import {materialAccess, projectAccess} from '../api/library/policy.mjs';
import {createUploadHandler} from '../api/library/upload.mjs';

const advertiser = '9007199254740993101';
const other = '9007199254740993102';
const job = '9007199254740993103';
const next = '9007199254740993104';
const requestId = 'dd-video-' + job;
const filename = '测试 视频.mp4';
const prefix = '/internal/v2/orgalpha/material';
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const video = randomBytes(1024 * 1024 + 17);

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'library-upload-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const policy = {readAccountIds: []};
  await publish(root, 'orgalpha', [advertiser, other]);
  const legacy = materialAccess(policy, root);
  const secret = randomUUID();
  const dbPath = join(root, 'uploads', 'receipts.sqlite');
  const catalog = new DatabaseSync(join(root, 'catalog.sqlite'));
  t.after(() => catalog.close());
  catalog.exec('CREATE TABLE videos (account TEXT, digest TEXT, material TEXT, video TEXT, name TEXT)');
  const insert = catalog.prepare('INSERT INTO videos VALUES (?,?,?,?,?)');
  const state = {reads: 0, writes: 0, pageSize: 100, root, dbPath};
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  state.store = async (account, bytes, name) => {
    const digest = md5(bytes);
    const id = String(9007199254740993111n + BigInt(catalog.prepare('SELECT count(*) n FROM videos').get().n));
    const videoId = 'v_' + id;
    await writeFile(join(root, videoId), bytes, {flag: 'wx'});
    insert.run(account, digest, id, videoId, name);
    return {advertiser_id: account, material_id: JSON.rawJSON(id), id: videoId, video_signature: digest};
  };

  const origin = await listen(t, async (req, res) => {
    try {
      assert.ok(req.headers['access-token'] === secret);
      assert.ok(!req.headers.authorization);
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET') {
        state.reads++;
        assert.equal(url.pathname, '/open_api/2/file/video/get/');
        const query = url.searchParams;
        assert.equal(query.get('advertiser_id'), advertiser);
        const {start_time, end_time} = JSON.parse(query.get('filtering'));
        assert.equal(Date.parse(end_time) - Date.parse(start_time), 7 * 86400000);
        assert.equal(query.get('page_size'), '100');
        const page = Number(query.get('page'));
        const rows = catalog.prepare('SELECT * FROM videos WHERE account=? ORDER BY material').all(query.get('advertiser_id'));
        const list = rows.slice((page - 1) * state.pageSize, page * state.pageSize).map(row => ({
          advertiser_id: row.account, material_id: JSON.rawJSON(row.material), video_id: row.video,
          video_siganture: row.digest.toUpperCase(), filename: row.name,
        }));
        if (state.revoke) await publish(root, 'orgalpha', [other]);
        if (state.cutRead) return res.destroy();
        const page_info = {page, total_page: Math.ceil(rows.length / state.pageSize), total_number: rows.length};
        res.end(JSON.stringify({code: 0, data: {video_list: list, page_info}}));
        return;
      }
      state.writes++;
      assert.equal(req.method, 'POST');
      assert.equal(url.pathname, '/open_api/2/file/video/ad/');
      const db = new DatabaseSync(dbPath, {readOnly: true});
      try {
        assert.equal(db.prepare('SELECT status FROM uploads WHERE requestId=?').get(requestId).status, 'UNCERTAIN');
      } finally {
        db.close();
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, Number(req.headers['content-length']));
      const form = await new Response(bytes, {headers: req.headers}).formData();
      assert.deepEqual([...form.keys()].sort(), ['advertiser_id', 'upload_type', 'video_file', 'video_signature']);
      assert.equal(form.get('advertiser_id'), advertiser);
      assert.equal(form.get('upload_type'), 'UPLOAD_BY_FILE');
      const file = form.get('video_file');
      assert.equal(file.name, filename);
      assert.equal(file.type, 'video/mp4');
      const content = Buffer.from(await file.arrayBuffer());
      assert.equal(form.get('video_signature'), md5(content));
      if (state.cutWrite) return res.destroy();
      const ids = await state.store(form.get('advertiser_id'), content, file.name);
      if (state.omitSignature) delete ids.video_signature;
      if (state.mismatchSignature) ids.video_signature = md5(Buffer.from('other'));
      if (state.holdResponse) {
        state.received?.();
        return;
      }
      res.end(JSON.stringify({code: 0, data: {material: ids}, extra: 'omit'}));
    } catch (error) {
      errors.push(error.message);
      res.destroy();
    }
  });
  state.startProcess = async () => {
    const child = fork(new URL('./fixtures/library-upload-process.mjs', import.meta.url), [], {execArgv: []});
    t.after(() => { if (child.exitCode == null && !child.killed) child.kill('SIGKILL'); });
    const ready = once(child, 'message');
    child.send({stateDir: root, policy, origin, secret});
    const [port] = await ready;
    return {child, client: connect('http://127.0.0.1:' + port)};
  };
  state.start = async ({timeoutMs = 5000, project = false} = {}) => {
    const {authorize} = project ? projectAccess(root) : legacy;
    const handler = createUploadHandler({stateDir: root, project, authorize, getToken: async () => secret, origin, timeoutMs});
    return connect(await listen(t, handler));
  };
  function connect(address) {
    async function call(path, options) {
      const res = await fetch(address + prefix + path, options);
      return {http: res.status, ...await res.json()};
    }
    return {
      get: (id = requestId, headers = {}) => call('/uploads/' + id, {headers}),
      post: (headers = {}, body = video) => call('/upload', {method: 'POST', body, headers: {
        'content-type': 'video/mp4', 'x-request-id': requestId, 'x-job-id': job, 'x-advertiser-id': advertiser,
        'x-file-md5': md5(body), 'x-file-name': encodeURIComponent(filename), ...headers,
      }}),
    };
  }
  return state;
}

const uncertain = {http: 202, code: -1, data: {status: 'UNCERTAIN'}};
const denied = {http: 403, code: -1, data: {status: 'FAILED'}};
const firstMaterial = '9007199254740993111';

function receipt(material_id, confirmed_at) {
  return {http: 200, code: 0, data: {status: 'SUCCEEDED', advertiser_id: advertiser,
    material_id, video_id: 'v_' + material_id, source: confirmed_at === null ? 'MATCHED' : 'UPLOADED', confirmed_at}};
}

function uploaded(state, startedAt) {
  const db = new DatabaseSync(state.dbPath, {readOnly: true});
  try {
    const {confirmed_at} = db.prepare('SELECT confirmed_at FROM upload_confirmations WHERE requestId=?').get(requestId);
    const at = Date.parse(confirmed_at);
    assert.ok(startedAt <= at && at <= Date.now());
    assert.equal(confirmed_at, new Date(at).toISOString());
    return receipt(firstMaterial, confirmed_at);
  } finally {
    db.close();
  }
}

const matched = receipt(firstMaterial, null);

test('真实 HTTP 分块校验、multipart 传输、落盘后回执重放和跨请求冲突', async t => {
  const state = await setup(t);
  const client = await state.start();
  const startedAt = Date.now();
  const result = await client.post();
  const success = uploaded(state, startedAt);
  assert.deepEqual(result, success);
  const received = await readFile(join(state.root, success.data.video_id));
  assert.ok(received.equals(video));
  const second = await state.start();
  assert.deepEqual(await second.get(), success);
  assert.deepEqual(await second.post(), success);
  for (const headers of [
    {'x-request-id': 'another'}, {'x-job-id': next}, {'x-advertiser-id': other},
    {'x-job-id': next, 'x-request-id': 'another'},
  ]) assert.deepEqual(await second.post(headers), {http: 409, code: -1, data: {status: 'FAILED'}});
  assert.equal((await second.post({}, randomBytes(64))).http, 409);
  assert.equal((await second.get(requestId, {'x-job-id': next})).http, 403);
  assert.equal(state.writes, 1);
  assert.equal(state.reads, 1);
  assert.deepEqual(await readdir(join(state.root, 'uploads')), ['receipts.sqlite']);
  assert.equal((await stat(state.dbPath)).mode & 0o777, 0o600);
  const ledger = await readFile(state.dbPath);
  assert.ok(!ledger.includes(Buffer.from(filename)) && !ledger.includes(video.subarray(0, 1024)));
  await publish(state.root, 'orgalpha', [other]);
  assert.equal((await second.get()).http, 403);
});

test('同一账户跨页按摘要查重，忽略同名异内容和其他账户', async t => {
  const state = await setup(t);
  state.pageSize = 1;
  await state.store(advertiser, randomBytes(16), filename);
  await state.store(other, video, filename);
  await state.store(advertiser, video, 'different.mp4');
  const client = await state.start();
  const result = await client.post();
  assert.deepEqual(result, receipt('9007199254740993113', null));
  assert.equal(state.reads, 2);
  assert.equal(state.writes, 0);
});

for (const [key, reason] of [['omitSignature', '缺少摘要'], ['mismatchSignature', '摘要不一致']]) {
  test('直接上传回执' + reason + '时保留未确认状态，只能按文件查重恢复', async t => {
    const state = await setup(t);
    state[key] = true;
    const client = await state.start();
    assert.deepEqual(await client.post(), uncertain);
    assert.deepEqual(await client.get(), matched);
    assert.deepEqual(await client.post(), matched);
    assert.equal(state.writes, 1);
    assert.equal(state.reads, 2);
  });
}

test('签名冲突或查重中断禁止写入', async t => {
  const state = await setup(t);
  const client = await state.start();
  state.cutRead = true;
  assert.equal((await client.post()).http, 502);
  state.cutRead = false;
  await state.store(advertiser, video, filename);
  await state.store(advertiser, video, 'copy.mp4');
  assert.equal((await client.post()).http, 502);
  assert.equal(state.writes, 0);
});

test('查重期间撤销目录权限后，写前复核必须拒绝', async t => {
  const state = await setup(t);
  state.revoke = true;
  const client = await state.start();
  assert.equal((await client.post()).http, 403);
  assert.equal(state.reads, 1);
  assert.equal(state.writes, 0);
});

test('写入连接断开，重启后只查重，无结果也不重发', async t => {
  const state = await setup(t);
  state.cutWrite = true;
  const first = await state.start();
  assert.deepEqual(await first.post(), uncertain);
  const second = await state.start();
  assert.deepEqual(await second.post(), uncertain);
  assert.deepEqual(await second.get(), uncertain);
  assert.equal(state.writes, 1);
  assert.equal(state.reads, 3);
});

test('真实超时后重启，按已入库文件核对回执', async t => {
  const state = await setup(t);
  state.holdResponse = true;
  const first = await state.start({timeoutMs: 300});
  assert.deepEqual(await first.post(), uncertain);
  const second = await state.start();
  assert.deepEqual(await second.get(), matched);
  assert.deepEqual(await second.post(), matched);
  assert.equal(state.writes, 1);
  assert.equal(state.reads, 2);
});

test('写入已完成而回执尚未返回时强制结束进程，新进程只查重', {timeout: 10_000}, async t => {
  const state = await setup(t);
  state.holdResponse = true;
  const received = new Promise(resolve => { state.received = resolve; });
  const first = await state.startProcess();
  const interrupted = assert.rejects(first.client.post(), /fetch failed/);
  await received;
  const exited = once(first.child, 'exit');
  first.child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await interrupted;
  const second = await state.startProcess();
  assert.deepEqual(await second.client.post(), matched);
  assert.deepEqual(await second.client.get(), matched);
  assert.equal(state.writes, 1);
  assert.equal(state.reads, 2);
  assert.deepEqual(await readdir(join(state.root, 'uploads')), ['receipts.sqlite']);
});

test('多实例并发竞争同一回执只发一次写入', async t => {
  const state = await setup(t);
  const clients = await Promise.all([state.start(), state.start(), state.start()]);
  const startedAt = Date.now();
  const replies = await Promise.all(clients.map(client => client.post()));
  assert.equal(state.writes, 1);
  const success = uploaded(state, startedAt);
  assert.ok(replies.some(r => r.data.source === 'UPLOADED'));
  for (const reply of replies) {
    const expected = reply.data.status === 'UNCERTAIN' ? uncertain : reply.data.source === 'MATCHED' ? matched : success;
    assert.deepEqual(reply, expected);
  }
  assert.deepEqual(await clients[0].get(), success);
});

test('拒绝伪造摘要、危险文件名、非法请求号、越权任务并保持零出站', async t => {
  const state = await setup(t);
  const client = await state.start();
  for (const headers of [
    {'x-file-name': 'x%0D%0Az.mp4'}, {'x-file-name': '..%2Fx.mp4'}, {'x-file-name': '%FF'},
    {'x-file-name': '%22file'}, {'x-file-md5': 'f'.repeat(32)}, {'x-request-id': 'a'.repeat(97)},
    {'x-request-id': 'bad/one'}, {'x-request-id': 'x.y'}, {'x-job-id': 'abc'},
  ]) assert.equal((await client.post(headers)).http, 400);
  assert.equal((await client.post({'content-type': 'text/plain'})).http, 415);
  const project = await state.start({project: true});
  assert.deepEqual(await project.post({'x-job-id': '88'}), denied);
  assert.deepEqual(await project.post(), {http: 400, code: -1, data: {status: 'FAILED'}});
  assert.deepEqual(await project.post({'x-media-id': '7', 'x-media-version': 'v1',
    'x-approval-sha256': createHash('sha256').update(video).digest('hex'),
    'x-approval-expires-at': String(Date.now() - 1)}), denied);
  assert.equal((await client.post({'x-advertiser-id': '42'})).http, 403);
  assert.equal((await client.get('bad%2Fid')).http, 400);
  assert.equal((await client.get()).http, 404);
  assert.equal(state.writes + state.reads, 0);
});

test('回执路径为符号链接时拒绝读写，不触碰目标文件', async t => {
  const state = await setup(t);
  const target = join(state.root, 'untouched');
  await mkdir(join(state.root, 'uploads'), {mode: 0o700});
  await writeFile(target, 'unchanged', {mode: 0o600});
  await symlink(target, state.dbPath);
  const client = await state.start();
  assert.equal((await client.post()).http, 503);
  assert.equal((await client.get()).http, 503);
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
  assert.equal(state.writes + state.reads, 0);
});

test('回执拒绝其他任务，目录撤权后查询和重提均不再访问平台', async t => {
  const state = await setup(t);
  state.cutWrite = true;
  const client = await state.start();
  assert.deepEqual(await client.post(), uncertain);
  assert.deepEqual(await client.get(requestId, {'x-job-id': next}), denied);
  assert.deepEqual(await client.post({'x-job-id': next}), {http: 409, code: -1, data: {status: 'FAILED'}});
  const project = await state.start({project: true});
  assert.deepEqual(await project.post({'x-job-id': next}), denied);
  await publish(state.root, 'orgalpha', [other]);
  assert.deepEqual(await client.get(), denied);
  assert.deepEqual(await client.post(), denied);
  assert.equal(state.reads, 1);
  assert.equal(state.writes, 1);
});
