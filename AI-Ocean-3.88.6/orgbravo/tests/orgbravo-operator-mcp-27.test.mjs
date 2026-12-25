import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, minute, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const day = 1440 * minute;
const name = 'list_operator_lessons';
const {roomId: referenceRoomId, awemeId} = demoAccounts[0].host;
const reference = {referenceRoomId, stage: 'opening'};
const strategies = {...reference, view: 'strategies', scope: 'personal'};
const sequences = {...reference, view: 'sequences'};
const script = join(import.meta.dirname, '../scripts/orgbravo-mcp.mjs');

async function connect(t, {directory, center, tokens}, device) {
  const home = await realpath(await mkdtemp(join(directory, 'mcp-')));
  const config = join(home, 'client.json'), token = tokens[device];
  await writeFile(config, JSON.stringify({centerUrl: center.url, token}), {mode: 0o600});
  const child = spawn(process.execPath, [script, '--config', config], {
    cwd: home, env: {HOME: home, TMPDIR: home}, timeout: 30_000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let stderr = '', id = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.ok(!stderr.includes(token));
  });

  const _meta = {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}};
  async function request(method, params) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params: {_meta, ...params}}) + '\n');
    const {value, done} = await lines.next();
    assert.ok(!done, stderr);
    assert.ok(!value.includes(token));
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  const {tools} = await request('tools/list', {});
  const tool = tools.find(row => row.name === name);
  async function query(args, failure) {
    const {content, structuredContent, isError} = await request('tools/call', {name, arguments: args});
    const [{text}] = content;
    if (failure) {
      assert.equal(isError, true);
      assert.match(text, failure);
      assert.equal(structuredContent, undefined);
      return;
    }
    assert.ok(!isError, text);
    assert.deepEqual(structuredContent, JSON.parse(text));
    assert.deepEqual(Object.keys(structuredContent).sort(), ['asOf', 'coverage', 'rows', 'total', 'truncated']);
    assert.doesNotMatch(text, /测试投手|测试单元|修改 出价|"(?:admin|sources|awemeId|anchorId|accountIds?|objectId|targetId|operator|deviceId|requestId|binding|seal)":/u);
    assert.ok(!text.includes(JSON.stringify(targetId)) && !demoAccounts.some(account => text.includes(account.accountId)));
    return structuredContent;
  }
  return {tool, query};
}

async function setup(t) {
  const scenario = operatorScenario(Math.floor(Date.now() / 1000) * 1000 - 3 * day);
  const local = await scenario.fixture(t, [], [[], []]);
  const start = beijingMidnight(beijingDay(local.now())) - 9 * day;
  const {record} = centerRecords(local.db, start);
  const history = createActivityStore(local.db);
  function add(n, accounts, readings) {
    const accountIds = accounts.map(item => item.accountId);
    const {awemeId, anchorId, name: anchorName} = accounts[0].host;
    const {view, firstAction} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName});
    for (const point of readings) record(view(n, ...point));
    const final = view(n, 55, 12000, 12), [room] = final.rooms;
    record(final);
    const second = '8100438';
    history.remember({...room, endedAt: null, status: 'LIVING'}, accountIds[0],
      {marketing: [targetId, second].map(id => ({id, awemeId}))}, room.startedAt + minute);
    const edits = ['出价: 380 -> 400', '出价: 400 -> 420', '预算: 1000 -> 1200'];
    const logs = edits.map((edit, index) => ({at: firstAction(n) + index * 6 * minute, operator: '测试投手',
      objectType: '单元', objectId: index === 2 ? second : targetId, objectName: '测试单元', title: '修改',
      changes: ['修改 ' + edit]}));
    for (const [i, id] of accountIds.entries()) {
      history.save(room, id, i ? [] : logs, {through: room.endedAt - 1, last: final.asOf, reconciled: final.asOf,
        status: 'ok', complete: true});
    }
  }
  const points = [[5, 1000, 1], [15, 3000, 3], [21, 4200, 4], [27, 5400, 6], [29, 5800, 6]];
  const own = demoAccounts.slice(0, 2);
  add(0, own, [...points, [39, 8300, 10]]);
  add(1, own, [...points, [39, 9600, 7]]);
  add(2, own, [[12, 2400, 2], ...points.slice(1), [32, 6700, 6]]);
  add(3, demoAccounts.slice(2), [...points, [39, 9600, 7]]);
  return {local, pair: scenario.pair};
}

test('MCP 公布四个只读视图，默认保留原操作归纳，拒绝混用参数和额外字段', async t => {
  const {local} = await setup(t);
  const {tool, query} = await connect(t, local, 'admin');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  const {properties, additionalProperties, required} = tool.inputSchema;
  assert.equal(additionalProperties, false);
  assert.deepEqual(required, []);
  assert.deepEqual(properties.view.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  assert.equal(properties.view.default, 'lessons');
  assert.deepEqual(Object.keys(properties).sort(), ['awemeId', 'kind', 'limit', 'offset', 'quality', 'referenceRoomId',
    'roomId', 'scope', 'stage', 'tier', 'view']);
  const original = await query(reference);
  assert.deepEqual((await query({...reference, view: 'lessons'})).rows, original.rows);
  assert.ok(original.rows.length && original.rows.every(row => !('strategy' in row)));
  const {rows} = await query({view: 'episodes', roomId: roomNumber(0)});
  assert.ok(rows.length > 1 && rows.every(row => !('objects' in row) && !('during' in row.windows[0])));
  for (const args of [{...strategies, quality: 'comparable'}, {view: 'strategies', roomId: roomNumber(0)},
    {...sequences, tier: 'stable'}, {...sequences, scope: 'personal'}, {...sequences, roomId: roomNumber(0)},
    {...sequences, awemeId}, {...strategies, strategy: 'scale'}, {...sequences, risk: 'adverse'},
    {...sequences, outcome: 'against'}, {...sequences, episodeId: rows[0].id}, {...sequences, limit: 51},
    {...strategies, offset: -1}, {...sequences, action: 'operatorReason'}, {...strategies, admin: true}]) {
    await query(args, /核对参数/u);
  }
});

test('MCP 按整套决策回查正反例、跨对象顺序和三段实测，短窗风险不计反例，翻页不漏组', async t => {
  const {local} = await setup(t);
  const {query} = await connect(t, local, 'admin');
  local.db.exec('PRAGMA query_only=ON');
  try {
    const page = await query(strategies);
    assert.partialDeepStrictEqual(page, {total: 1, coverage: {withLogs: 4, actions: 12, episodes: 4,
      comparable: 3, observed: 1, incomplete: 0}});
    const [card] = page.rows;
    assert.partialDeepStrictEqual(card, {scope: 'personal', strategy: 'scale', kind: 'mixed', stage: 'opening',
      episodes: 3, actions: 9, support: 1, against: 1, observed: 1, favorable: 1, adverse: 2});
    assert.deepEqual((await query({...strategies, tier: card.tier, kind: 'mixed'})).rows, [card]);
    const team = await query({...strategies, scope: 'team'});
    assert.partialDeepStrictEqual(team.rows, [{scope: 'team', anchors: 2, episodes: 4, support: 1, against: 2,
      favorable: 1, adverse: 3, observed: 1}]);
    const first = await query({...sequences, limit: 1});
    assert.equal(first.total, 4);
    assert.equal(first.truncated, true);
    assert.deepEqual(first.coverage, page.coverage);
    const rest = await query({...sequences, offset: first.rows.length});
    assert.equal(rest.truncated, false);
    const rows = [...first.rows, ...rest.rows];
    assert.deepEqual(rows, (await query(sequences)).rows);
    assert.equal(new Set(rows.map(row => row.id)).size, 4);
    for (const {episodeId, at, roomId, outcome} of team.rows[0].evidence) {
      const row = rows.find(item => item.id === episodeId);
      assert.partialDeepStrictEqual(row, {roomId, at, outcome, strategy: 'scale', objects: [1, 1, 2], linked: 0, created: 0});
      assert.equal(row.risk, outcome === 'support' ? 'favorable' : 'adverse');
      assert.deepEqual(row.changes.map(item => [item.at - at, item.action, item.previous, item.next]),
        [[0, 'bid', 38000, 40000], [6 * minute, 'bid', 40000, 42000], [12 * minute, 'budget', 100000, 120000]]);
    }
    const against = rows.find(item => item.roomId === roomNumber(1));
    const {at} = against;
    assert.equal(against.outcome, 'against');
    assert.deepEqual(against.checkpoints, [
      {step: 2, through: at + 5 * minute, spendFen: 1200, orders: 1},
      {step: 3, through: at + 11 * minute, spendFen: 2400, orders: 3},
    ]);
    assert.deepEqual(against.windows.find(item => item.minutes === against.primary), {minutes: 10, status: 'ready',
      before: {from: at - 11 * minute, through: at - minute, spendFen: 2000, orders: 2},
      during: {from: at - minute, through: at + 13 * minute, spendFen: 2800, orders: 3},
      after: {from: at + 13 * minute, through: at + 23 * minute, spendFen: 3800, orders: 1}});
    assert.deepEqual((await query({view: 'sequences', roomId: against.roomId})).rows, [against]);
    const short = await query({view: 'sequences', awemeId, quality: 'observed'});
    assert.partialDeepStrictEqual(short, {total: 1, rows: [{roomId: roomNumber(2), primary: 3,
      quality: 'observed', outcome: 'observed', risk: 'adverse'}]});
  } finally {
    local.db.exec('PRAGMA query_only=OFF');
  }
});

test('MCP 新视图须有知识库查看权，跨主播案例限定完整授权户组，缩权和撤权即时生效', async t => {
  const {local, pair} = await setup(t);
  const {query} = await connect(t, local, 'viewer');
  async function grant(action, accountIds) {
    const {version, operators} = await local.call('admin', {action: action === 'agentGrant' ? 'agentPermissions' : 'permissions'}, 200);
    const {deviceId, confirmation} = operators.find(row => row.deviceId === 'viewer');
    await local.call('admin', {action, deviceId, confirmation, accountIds, version}, 200);
  }
  await grant('agentGrant', pair);
  for (const request of [strategies, sequences]) await query(request, /权限/u);
  await grant('grant', pair);
  const personal = await query(strategies);
  assert.equal(personal.rows[0].episodes, 3);
  assert.deepEqual((await query({...strategies, scope: 'team'})).rows, []);
  const cases = await query(sequences);
  assert.equal(cases.total, 3);
  assert.ok(!JSON.stringify([personal, cases]).includes(roomNumber(3)));
  assert.deepEqual((await query({view: 'sequences', roomId: roomNumber(3)})).rows, []);
  await grant('grant', pair.slice(0, 1));
  for (const request of [strategies, sequences]) {
    assert.partialDeepStrictEqual(await query(request), {rows: [], total: 0, coverage: {sessions: 0, actions: 0, episodes: 0}});
  }
  await grant('grant', []);
  for (const request of [strategies, sequences]) await query(request, /权限/u);
});

test('MCP 新视图按本场开播前的可见时间筛选，后来补齐的场次仅在普通回查中可见', async t => {
  const scenario = operatorScenario(Math.floor(Date.now() / 1000) * 1000 - 3 * day);
  const local = await scenario.fixture(t, [], [[], []]);
  const start = Math.floor(local.now() / 1000) * 1000 - 2 * day;
  const {anchorId, name: anchorName} = demoAccounts[0].host;
  const {view, firstAction} = operatorStudy({start, accountIds: scenario.pair, anchorId, anchorName, awemeId});
  const {record, read} = centerRecords(local.db, start);
  const closed = view(0, 2 * 1440 - 25, 8500, 10);
  record(closed);
  assert.equal(read(closed.rooms[0], firstAction(0)).complete, true);
  const {query} = await connect(t, local, 'admin');
  for (const view of ['sequences', 'strategies']) {
    assert.equal((await query({view, awemeId})).total, 1);
    assert.partialDeepStrictEqual(await query({view, referenceRoomId}), {rows: [], total: 0, coverage: {actions: 0}});
  }
});
