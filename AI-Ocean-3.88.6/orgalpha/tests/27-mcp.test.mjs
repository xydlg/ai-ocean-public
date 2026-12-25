import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {centerConnection} from '../src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {testOutput} from './test-output.mjs';

const root = join(testOutput, 'mcp');
const script = join(import.meta.dirname, '../scripts/orgalpha-mcp.mjs');
const name = 'orgalpha_list_operator_lessons';
const ids = demoAccounts.map(row => row.accountId);
const pair = ids.slice(0, 2);
const {roomId: referenceRoomId, awemeId} = demoAccounts[0].host;
const sequences = {view: 'sequences', referenceRoomId, stage: 'opening'};
const strategies = {...sequences, view: 'strategies', scope: 'personal'};
const minute = 60_000;

async function local(t) {
  await mkdir(root, {recursive: true, mode: 0o700});
  const home = await mkdtemp(join(root, 'local-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(home, {recursive: true, force: true}));
  const secrets = new Map(['admin', 'reader'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...secrets].map(([id, token]) => ({
    id, accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex'),
  }));
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 18 * minute;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  resources.defer(sources.close);
  const service = await startCenter({directory: join(home, 'center'), port: 0, host: '127.0.0.1',
    devices, adminDeviceIds: ['admin'], collectionAccountIds: ids, adScope: 'account', ocean: sources.ocean,
    anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(service.close);
  await service.center.tick();
  service.center.watch('admin', ids, ids);
  await service.center.tick();
  const connection = centerConnection(service.url, secrets.get('admin'));
  const traffic = [];
  const requests = channel('http.server.request.start');
  const port = Number(new URL(service.url).port);
  const observe = ({request}) => {
    if (request.socket.localPort === port) traffic.push(request.method + ' ' + request.url);
  };
  requests.subscribe(observe);
  resources.defer(() => requests.unsubscribe(observe));

  async function workspace(domain, request) {
    const response = await callCenter(connection, '/api/control', {action: 'workspace', domain, request}, AbortSignal.timeout(5000));
    return response.data;
  }
  async function grant(action, accountIds) {
    const {version, operators} = await workspace('knowledge', {action: action === 'agentGrant' ? 'agentPermissions' : 'permissions'});
    const {deviceId, confirmation} = operators.find(row => row.deviceId === 'reader');
    await workspace('knowledge', {action, deviceId, confirmation, version, accountIds});
  }
  async function connect(id) {
    const directory = join(home, id);
    await mkdir(directory, {mode: 0o700});
    const token = secrets.get(id), config = join(directory, 'client.json');
    await writeFile(config, JSON.stringify({centerUrl: service.url, token}), {mode: 0o600});
    const child = spawn(process.execPath, [script, '--config', config], {cwd: directory,
      env: {HOME: directory, USERPROFILE: directory, TMPDIR: directory}, timeout: 30_000, killSignal: 'SIGKILL'});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    const closed = once(child, 'close');
    let errors = '', serial = 0;
    child.stderr.setEncoding('utf8').on('data', data => { errors += data; });
    resources.defer(async () => {
      child.stdin.end();
      const exit = await closed;
      assert.ok(!errors.includes(token));
      assert.deepEqual(exit, [0, null], errors);
      assert.deepEqual(await readdir(directory), ['client.json']);
    });
    const _meta = {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}};
    async function request(method, params) {
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++serial, method, params: {_meta, ...params}}) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      assert.ok(!line.value.includes(token));
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, serial);
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    const {tools} = await request('tools/list', {});
    async function call(tool, args, failure) {
      const result = await request('tools/call', {name: tool, arguments: args});
      const text = result.content[0].text;
      if (failure) {
        assert.equal(result.isError, true);
        assert.match(text, failure);
        assert.equal(result.structuredContent, undefined);
        return;
      }
      assert.ok(!result.isError, text);
      assert.deepEqual(result.structuredContent, JSON.parse(text));
      if (tool === name) {
        assert.deepEqual(Object.keys(result.structuredContent).sort(),
          ['asOf', 'coverage', 'rows', 'scope', 'source', 'total', 'truncated']);
        assert.partialDeepStrictEqual(result.structuredContent, {source: 'ad', scope: 'room'});
        assert.doesNotMatch(text, /"(?:orders|admin|sources|awemeId|anchorId|accountIds?|operator|objectId|targetId|deviceId|binding|seal)":|元\/单|实单|测试投手|测试单元/u);
        assert.ok(ids.every(accountId => !text.includes(accountId)));
      }
      return result.structuredContent;
    }
    return {tools, call, query: (args, failure) => call(name, args, failure)};
  }
  return {connect, traffic, grant, workspace, service, openedAt, connection};
}

async function recordHistory({service, openedAt, connection, workspace}) {
  const targets = {targetCostFen: 2200, targetCount: 24};
  await workspace('orderSettings', {action: 'save', mode: 'ad', ...targets});
  await service.center.tick();
  const {accounts, health} = await centerState(connection, AbortSignal.timeout(5000), 'summary');
  const {db} = service;
  const archive = createAdArchive(db), logs = createActivityStore(db);
  let at;
  const now = () => at;
  const roster = createRoster({db, now, anchorLabels: demoAnchorLabels});
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  function add(roomId, days, accountIds, improved, goal, late) {
    const {host} = demoAccounts.find(row => row.accountId === accountIds[0]);
    const startedAt = openedAt - days * 86_400_000;
    const endedAt = startedAt + 45 * minute;
    const checkedAt = late ? openedAt + minute : endedAt + 16 * minute;
    const room = {company: 'orgalpha', roomId, anchorId: host.anchorId, awemeId: host.awemeId, anchorName: host.name,
      accountIds, startedAt, endedAt: null, status: 'LIVING', adEligible: true};
    const objects = ['7665212', '7665213'];
    logs.remember(room, accountIds[0], {marketing: objects.map(id => ({id, awemeId: host.awemeId}))}, startedAt + minute);
    const edits = ['修改 出价: 20 -> 22', '修改 出价: 22 -> 24', '修改 预算: 700 -> 800'];
    const actions = edits.map((edit, i) => ({at: startedAt + (12 + 4 * i) * minute + 30_000,
      operator: '测试投手', title: '修改', objectType: '单元', objectId: i === 2 ? objects[1] : objects[0],
      objectName: '测试单元', changes: [edit]}));
    function record(m, closed) {
      at = closed ? checkedAt : startedAt + m * minute;
      const count = m <= 22 ? Math.floor(m / 5) : 4 + Math.floor((m - 22) / (improved ? 2 : 10));
      const sample = {...room, observedAt: at, adSamples: accountIds.map((accountId, i) =>
        ({accountId, at, fen: i ? 0 : m * 300, paid: i ? 0 : count}))};
      if (closed) {
        Object.assign(sample, {status: 'END', endedAt});
        for (const [i, id] of accountIds.entries()) {
          logs.save(sample, id, i ? [] : actions, {status: 'ok', through: endedAt - 1, last: at, reconciled: at});
        }
      }
      sample.orderAnalysis = resolveOrderAnalysis(sample, {mode: 'ad', adScope: 'account', ...goal}, at);
      assert.equal(sample.orderAnalysis.source, 'ad');
      if (closed) archive.record([sample], at);
      catalog.record({company: 'orgalpha', asOf: at, health: {...health, directoryAt: at}, accounts, rooms: [sample]});
    }
    for (let m = 0; m <= 44; m += 2) record(m, false);
    record(45, true);
  }
  add('7665301', 6, pair, true, targets, false);
  add('7665302', 5, pair, false, targets, false);
  add('7665303', 4, ids.slice(2), false, targets, false);
  add('7665304', 3, pair, true, {...targets, targetCount: 32}, false);
  add('7665305', 2, pair, true, targets, true);
}

test('企业甲 MCP 提供四种只读投手视图，缺省查操作归纳，非法参数在联网前拒绝', async t => {
  const {connect, traffic} = await local(t);
  const {tools, call, query} = await connect('admin');
  const skill = await readFile(new URL('../skills/orgalpha-experience/SKILL.md', import.meta.url), 'utf8');
  assert.equal(tools.length, 17);
  for (const name of ['orgalpha_list_session_reviews','orgalpha_list_experience_patterns']) {
    assert.ok(tools.some(row => row.name === name));
  }
  assert.equal(new Set(tools.map(row => row.name)).size, 17);
  assert.deepEqual(new Set(skill.match(/\borgalpha_[a-z_]+\b/gu)), new Set(tools.map(row => row.name)));
  const tool = tools.find(row => row.name === name);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  const {properties, required, additionalProperties} = tool.inputSchema;
  assert.equal(additionalProperties, false);
  assert.deepEqual(required, []);
  assert.deepEqual(properties.view.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  assert.equal(properties.view.default, 'lessons');
  assert.deepEqual(Object.keys(properties).sort(), ['awemeId', 'kind', 'limit', 'offset', 'quality', 'referenceRoomId',
    'roomId', 'scope', 'stage', 'tier', 'view']);
  assert.deepEqual(properties.limit, {type: 'integer', minimum: 1, maximum: 50, default: 20});
  for (const args of [{view: 'unknown'}, {view: 'episodes', scope: 'personal'}, {view: 'lessons', quality: 'ready'}, {view: null}, {view: 'strategies', roomId: '12'},
    {...strategies, quality: 'comparable'}, {...sequences, scope: 'personal'}, {...sequences, tier: 'stable'},
    {...sequences, roomId: '12'}, {...sequences, awemeId}, {view: 'sequences', roomId: '12', awemeId},
    {view: 'sequences', roomId: '01'}, {...strategies, referenceRoomId: 12}, {view: 'strategies', awemeId: ' '},
    {...strategies, kind: 'decision'}, {...sequences, stage: 'middle'}, {...strategies, tier: 'any'},
    {...sequences, quality: 'ready'}, {...strategies, scope: 'room'}, {...sequences, source: 'ad'},
    {...sequences, limit: 0}, {...strategies, limit: 51}, {...sequences, offset: -1}, {...sequences, offset: 0.5},
    {...strategies, offset: Number.MAX_SAFE_INTEGER + 1}, {...sequences, risk: 'adverse'}, {...strategies, strategy: 'scale'},
    {...sequences, outcome: 'against'}, {...sequences, episodeId: '123'}, {...strategies, admin: true},
    {...sequences, action: 'grant'}, {...sequences, accountIds: pair}]) await query(args, /参数/u);
  await call('orgalpha_list_contributions', {kind: 'mixed'}, /参数/u);
  assert.deepEqual(traffic, []);
  assert.deepEqual((await call('orgalpha_list_contributions', {kind: 'decision'})).rows, []);
  assert.deepEqual(traffic, ['POST /api/control']);
});

test('独立贡献权限不授予决策查看权，知识库授权和撤销无需重启 MCP', async t => {
  const {connect, traffic, grant} = await local(t);
  const {query} = await connect('reader');
  await grant('agentGrant', ids);
  traffic.length = 0;
  for (const request of [strategies, sequences]) await query(request, /权限/u);
  assert.deepEqual(traffic, ['GET /api/state', 'GET /api/state']);
  await grant('grant', pair);
  traffic.length = 0;
  for (const request of [strategies, sequences]) {
    assert.partialDeepStrictEqual(await query(request), {total: 0, truncated: false, rows: []});
  }
  assert.deepEqual(traffic, ['GET /api/state', 'POST /api/control', 'GET /api/state', 'POST /api/control']);
  await grant('grant', []);
  traffic.length = 0;
  for (const request of [strategies, sequences]) await query(request, /权限/u);
  assert.deepEqual(traffic, ['GET /api/state', 'GET /api/state']);
});

test('按本场目标和开播前证据分查同主播与团队，回放正反例、三段归因读数与逐笔累计，分页不漏组', async t => {
  const work = await local(t);
  await recordHistory(work);
  const {query} = await work.connect('admin');
  const {db} = work.service;
  db.exec('PRAGMA query_only=ON');
  try {
    const page = await query(strategies);
    assert.partialDeepStrictEqual(page, {total: 1, coverage: {withLogs: 3, actions: 9, comparable: 3, episodes: 3}});
    const raw = await work.workspace('knowledge', {action: 'operatorLessons', replay: 32, ...strategies});
    assert.equal(Object.hasOwn(raw, 'ok'), false);
    assert.equal(raw.sources.length, 2);
    for (const source of raw.sources) {
      assert.partialDeepStrictEqual(source, {targetCostFen: 2200, targetCount: 24, anchorId: demoAccounts[0].host.anchorId});
      assert.ok(source.availableAt < work.openedAt);
    }
    assert.deepEqual(page.rows, raw.rows);
    const [personal] = page.rows;
    assert.partialDeepStrictEqual(personal, {scope: 'personal', kind: 'mixed', strategy: 'scale', stage: 'opening',
      support: 1, against: 1, favorable: 1, adverse: 1, episodes: 2, actions: 6});
    assert.match(personal.summary, /广告归因付费次数.*元\/次/u);
    assert.deepEqual((await query({...strategies, kind: 'mixed', tier: personal.tier})).rows, [personal]);
    const [team] = (await query({...strategies, scope: 'team'})).rows;
    assert.partialDeepStrictEqual(team, {scope: 'team', anchors: 2, episodes: 3, support: 1, against: 2});
    const first = await query({...sequences, limit: 1});
    assert.partialDeepStrictEqual(first, {total: 3, truncated: true, coverage: page.coverage});
    const rest = await query({...sequences, offset: first.rows.length});
    assert.equal(rest.truncated, false);
    const rows = [...first.rows, ...rest.rows];
    assert.deepEqual(rows, (await query({...sequences, kind: 'mixed', quality: 'comparable'})).rows);
    assert.deepEqual(rows.map(row => row.roomId).sort(), ['7665301', '7665302', '7665303']);
    assert.equal(team.evidence.length, 3);
    for (const {episodeId, roomId, at, outcome} of team.evidence) {
      const row = rows.find(item => item.id === episodeId);
      assert.partialDeepStrictEqual(row, {roomId, at, outcome, strategy: 'scale', objects: [1, 1, 2], primary: 10});
      assert.deepEqual(row.changes.map(item => [item.action, item.previous, item.next]),
        [['bid', 2000, 2200], ['bid', 2200, 2400], ['budget', 70000, 80000]]);
      assert.equal(row.risk, outcome === 'support' ? 'favorable' : 'adverse');
      const through = at - 30_000;
      assert.deepEqual(row.checkpoints, [
        {step: 2, through: through + 4 * minute, spendFen: 1200, payments: 1},
        {step: 3, through: through + 8 * minute, spendFen: 2400, payments: 2},
      ]);
      assert.deepEqual(row.windows.find(w => w.minutes === row.primary), {minutes: 10, status: 'ready',
        before: {from: through - 10 * minute, through, spendFen: 3000, payments: 2},
        during: {from: through, through: through + 10 * minute, spendFen: 3000, payments: 2},
        after: {from: through + 10 * minute, through: through + 20 * minute, spendFen: 3000,
          payments: outcome === 'support' ? 5 : 1}});
    }
    assert.equal((await query({view: 'sequences', awemeId})).total, 4);
    for (const roomId of ['7665304', '7665305']) {
      assert.partialDeepStrictEqual(await query({view: 'sequences', roomId}), {total: 1, rows: [{roomId}]});
    }
  } finally { db.exec('PRAGMA query_only=OFF'); }
  const reader = await work.connect('reader');
  await work.grant('grant', pair);
  assert.equal((await reader.query(sequences)).total, 2);
  assert.deepEqual((await reader.query({...strategies, scope: 'team'})).rows, []);
  assert.deepEqual((await reader.query({view: 'sequences', roomId: '7665303'})).rows, []);
  await work.grant('grant', pair.slice(0, 1));
  for (const request of [strategies, sequences]) {
    assert.partialDeepStrictEqual(await reader.query(request), {total: 0, rows: [], coverage: {episodes: 0, actions: 0}});
  }
  await work.workspace('orderSettings', {action: 'save', mode: 'ad', targetCostFen: 2200, targetCount: 32});
  await work.service.center.tick();
  assert.deepEqual((await query(sequences)).rows.map(row => row.roomId), ['7665304']);
});
