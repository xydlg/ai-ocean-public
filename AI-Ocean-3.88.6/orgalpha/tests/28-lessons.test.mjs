import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {adLearningBasis} from '../src/orgalpha/ad-learning.mjs';
import {desktopEvent} from '../src/orgalpha/agent-desktop.mjs';
import {validOperatorEvidence} from '../src/orgalpha/learning-operator-windows.mjs';
import {accounting} from '../src/orgalpha/server-orders.mjs';
import assert from 'node:assert/strict';
import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createSessionArchive} from '../src/orgalpha/archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../src/orgalpha/center-store.mjs';
import {controlStore} from '../src/orgalpha/control-store.mjs';
import {sharedCardProof, validExperiencePatterns, validSessionReviews} from '../src/orgalpha/experience-reader.mjs';
import {createKnowledgeCenter} from '../src/orgalpha/knowledge-center.mjs';
import {validOperatorLessons, validOperatorReasonResult} from '../src/orgalpha/operator-reader.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createPersonal, personalActivity} from '../src/orgalpha/personal.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {createTeam} from '../src/orgalpha/team.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-07T08:00:00+08:00');
const accountIds = ['32001', '32002'];
const settings = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80};
const awemeId = 'test_fen';
const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));

function book(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start, rooms = [];
  const now = () => at;
  const summary = () => ({company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms,
    health: {ordersEnabled: false, directoryReady: true, directoryAt: at,
      knowledge: {admin: true, local: true, read: true, revision: 'a'.repeat(64)}}});
  createCenterStore(db).directory(accounts, at);
  controlStore(db);
  const activity = createActivityStore(db);
  const roster = createRoster({db, now});
  const team = createTeam({db, now, label: roster.label});
  const byId = new Map(['admin', 'reader'].map(id => [id, {id, accountIds, controlAccountIds: [],
    expiresAt: null, tokenHash: randomBytes(32).toString('hex')}]));
  team.configure({byId}, ['admin'], null, []);
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const archive = createAdArchive(db);
  const secret = randomBytes(32);
  const learningKey = (principal, room) => {
    const identity = accounting.learningIdentity({principal, room, at: now()});
    return identity && createHmac('sha256', secret).update(JSON.stringify(identity)).digest('hex');
  };
  const center = createKnowledgeCenter({db, now, team, roster, collectingLogs: true, learningKey});
  const scope = new Set(accountIds);
  const call = (request, device = 'admin', allowedIds = accountIds) =>
    center.dispatch({grant: team.byId(device), scope, allowedIds, ready: true, request, summary});
  const grant = ids => {
    const {version, operators} = call({action: 'permissions'});
    const {deviceId, confirmation} = operators.find(row => row.deviceId === 'reader');
    call({action: 'grant', accountIds: ids, version, deviceId, confirmation});
  };
  function record(room, time) {
    at = time;
    rooms = [room];
    if (room.status === 'END') archive.record(rooms, at);
    center.record(summary());
  }
  function add(index, {live = false, zero = false, improved = true, targetCount = 80, logs = true, decision = false, pauseAt = null} = {}) {
    const startedAt = start + index * day;
    const roomId = String(51000 + index);
    const room = {company: 'orgalpha', roomId, awemeId, anchorId: '40009', accountIds, startedAt,
      endedAt: null, status: 'LIVING', adEligible: true, dataIssue: 'binding', partial: true};
    const report = (elapsed, end) => {
      const paid = zero ? 0 : elapsed + (improved ? Math.max(0, elapsed - 41) : 0);
      const fen = 150 * elapsed + (improved ? 0 : 300 * Math.max(0, elapsed - 41));
      const observedAt = startedAt + (elapsed + (end ? 16 : 0)) * minute;
      const sample = {...room, observedAt, adSamples: accountIds.map(accountId => ({accountId, at: observedAt, fen, paid}))};
      if (end) Object.assign(sample, {status: 'END', endedAt: startedAt + elapsed * minute});
      return {...sample, orderAnalysis: resolveOrderAnalysis(sample, {...settings, targetCount}, observedAt)};
    };
    if (live) {
      const sample = report(40, false);
      record(sample, sample.observedAt);
      return sample;
    }
    if (logs) for (const id of accountIds) {
      activity.remember(room, id, {marketing: [{id: '61002', projectId: '61000', awemeId}]}, startedAt + minute);
    }
    for (let n = 1; n < 80; n++) {
      const sample = report(n, false);
      if (n === pauseAt) sample.status = 'PAUSE';
      record(sample, sample.observedAt);
      if (decision && n === 10) call({action: 'agentSubmit', event: {id: randomUUID(), kind: 'decision',
        roomId, accountIds, at, model: 'history', action: 'observe', reason: '核对归因付费次数'}});
    }
    const end = report(80, true);
    if (logs) for (const [i, id] of accountIds.entries()) {
      const changes = [{at: startedAt + 40 * minute, operator: '测试投手', objectType: '单元', objectId: '61002',
        objectName: '测试单元', title: '修改', changes: ['出价: 45 -> 48']}];
      activity.save(end, id, i ? [] : changes, {status: 'ok', through: end.endedAt - 1,
        last: end.observedAt, reconciled: end.observedAt});
    }
    record(end, end.observedAt);
    return end;
  }
  function read(request) {
    const page = JSON.parse(JSON.stringify(call(request)));
    const validate = request.action === 'operatorLessons' ? validOperatorLessons :
      request.action === 'sessionReviews' ? validSessionReviews : validExperiencePatterns;
    assert.ok(validate(page, request, summary(), at), JSON.stringify({request, page}).slice(0, 2500));
    assert.doesNotMatch(JSON.stringify(page), /企业乙|实单|元\/单|测试投手|测试单元|"(?:orderCount|orders|targetOrders|targetId|objectId|binding|seal)"/u);
    assert.equal(validate(page, request, {...summary(), company: 'orgbravo'}, at), false);
    assert.equal(validate({...page, source: 'crm'}, request, summary(), at), false);
    return page;
  }
  return {db, add, call, grant, summary, now, record, read};
}

test('四个视图、标注版本和授权独立，收尾标注同步到决策与操作归纳', t => {
  const {read, add, now, call, grant} = book(t);
  const {roomId} = add(0);
  const lookup = view => ({action: 'operatorLessons', view});
  for (const view of ['sequences', 'strategies', 'episodes', 'lessons']) {
    const page = read(lookup(view));
    assert.equal(page.total, 1);
    assert.equal(page.coverage.comparable, 1);
    assert.equal(call(lookup(view), 'admin', accountIds.slice(0, 1)).total, 0);
  }
  const [item] = read(lookup('episodes')).rows;
  assert.equal(item.windows[2].after.payments, 20);
  assert.equal(read({action: 'operatorLessons'}).rows[0].support, 1);
  assert.equal(read(lookup('lessons')).rows[0].evidence[0].episodeId, item.id);
  const request = {action: 'operatorReason', roomId, episodeId: item.id, code: 'closing', updatedAt: 0};
  assert.throws(() => call(lookup('episodes'), 'reader'), {status: 403});
  grant(accountIds);
  assert.equal(call(lookup('episodes'), 'reader').total, 1);
  assert.throws(() => call(request, 'reader'), {status: 403});
  assert.throws(() => call({...request, code: 'manual'}), {status: 400});
  const result = call(request);
  assert.equal(validOperatorReasonResult(result, request, now()), true);
  assert.deepEqual(call(request), result);
  assert.throws(() => call({...request, code: 'scale'}), {status: 409});
  assert.equal(read(lookup('sequences')).rows[0].strategy, 'closing');
  assert.equal(read(lookup('episodes')).rows[0].reason.code, 'closing');
  for (const view of ['lessons', 'strategies']) assert.equal(read(lookup(view)).rows[0].tier, 'observation');
  assert.equal(read({action: 'experiencePatterns', kind: 'actionCost'}).total, 0);
  grant([]);
  assert.throws(() => call(lookup('lessons'), 'reader'), {status: 403});
});

test('逐场按同户组与目标验证后续独立场次，阶段和操作分别计票，引用时不带未来订正', t => {
  const {add, call, read, record, now, summary} = book(t);
  const first = add(0, {decision: true});
  for (let n = 1; n < 4; n++) add(n);
  add(4, {targetCount: 1000, improved: false});
  const {roomId: referenceRoomId} = add(5, {live: true});
  const query = {action: 'sessionReviews', referenceRoomId};
  const page = read(query);
  assert.equal(page.total, 4);
  const row = page.rows.at(-1);
  assert.partialDeepStrictEqual(row, {roomId: first.roomId, payments: 119, sessionSpendFen: 12000,
    validation: {status: 'validated', support: 3, against: 0, supportRoomIds: ['51003', '51002', '51001']}});
  assert.equal(row.stages.length, 2);
  assert.match(row.aiSummary, /成本达标 1/u);
  const request = {action: 'experiencePatterns', referenceRoomId};
  const patterns = read(request);
  for (const kind of ['actionCost', 'actionPace', 'openingCost']) {
    const card = patterns.rows.find(item => item.kind === kind);
    assert.partialDeepStrictEqual(card, {support: 4, against: 0, tier: 'reference'});
  }
  assert.equal(read({...request, limit: 1}).truncated, true);
  assert.equal(read({...query, status: 'validated'}).total, 1);
  assert.equal(call(query, 'admin', accountIds.slice(0, 1)).total, 0);
  const altered = structuredClone(page);
  altered.rows[0].payments++;
  assert.equal(validSessionReviews(altered, query, summary(), now()), false);
  assert.throws(() => call({...query, roomId: first.roomId}), {status: 400});
  const revised = {...first, observedAt: now(), orderAnalysis: {...first.orderAnalysis, count: 0, costFen: null}};
  record(revised, now());
  const corrected = read({action: 'sessionReviews', roomId: first.roomId}).rows[0];
  assert.equal(corrected.validation.status, 'observation');
  assert.equal(corrected.costFen, null);
  assert.equal(read({action: 'experiencePatterns', kind: 'openingCost'}).rows[0].support, 3);
});

test('无投手日志仍可核实整场，归因付费为零时不算成本，观测窗、缺户及其他来源不能引用', t => {
  const {read, add, record, now} = book(t);
  const first = add(0, {logs: false, zero: true});
  const live = add(1, {live: true});
  const request = {action: 'sessionReviews', referenceRoomId: live.roomId};
  assert.partialDeepStrictEqual(read(request), {total: 1, rows: [{roomId: first.roomId, payments: 0, costFen: null}]});
  for (const patch of [{covered: 1}, {source: 'crm'}, {scope: 'window'}, {targetCount: 81}]) {
    record({...live, orderAnalysis: {...live.orderAnalysis, ...patch}}, now());
    assert.equal(read(request).total, 0);
  }
});

test('投手窗口和共享卡片使用同一广告归因读数，拒绝过期证明和跨户复用', t => {
  const {call, add, now} = book(t);
  const room = add(0), roomId = room.roomId;
  const query = {action: 'operatorEvidence', roomIds: [roomId]};
  const report = call(query);
  assert.equal(report.rooms.length, 1);
  const row = report.rooms[0];
  assert.ok(row.complete);
  assert.equal(row.windows.length, 1);
  assert.equal(row.windows[0].status, 'ready');
  const {windows, complete, interference} = row;
  assert.ok(validOperatorEvidence({windows, complete, interference}, {...room, mature: true, orderCount: row.orderCount,
    ordersAt: now(), sessionSpendFen: row.sessionSpendFen, partial: false}, now()));
  assert.equal(row.orderAnalysis.count, row.orderCount);
  assert.equal(row.orderAnalysis.spendFen, row.sessionSpendFen);
  assert.deepEqual(call(query, 'admin', accountIds.slice(0, 1)).rooms, []);
  assert.throws(() => call(query, 'reader'), {status: 403});
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const card = {sourceRoomId: roomId, updatedAt: now(), stance: 'within', score: 85, status: 'active',
    support: 3, against: 0, condition: {action: 'observe', stage: 'opening', band: 'within', product: '',
      promotion: false, targetCostFen: 200, targetOrders: 80, edition: 'room'}};
  const values = sharedCardProof(row.learningKey, {...room, mature: true}, card);
  assert.ok(values);
  card.proof = hash(values);
  function publish(item) {
    return call({action: 'publish', part: 1, version: 1, digest: hash([item]), cards: [item], last: true});
  }
  assert.throws(() => publish({...card, proof: hash('失效')}), {status: 409});
  assert.throws(() => publish({...card, condition: {...card.condition, targetOrders: 81}}), {status: 409});
  assert.ok(publish(card).complete);
  const central = call({action: 'central'});
  assert.equal(central.cards.length, 1);
  assert.equal(central.cards[0].source, 'ad');
  assert.equal(central.patterns[0].orders, row.orderAnalysis.count);
  assert.equal(central.patterns[0].spendFen, row.orderAnalysis.spendFen);
  assert.deepEqual(call({action: 'central'}, 'admin', accountIds.slice(0, 1)).cards, []);
  assert.doesNotMatch(JSON.stringify(central), /实单|learningKey|"proof"/u);
});

test('桌面贡献仅采用已核实的本场同期广告数据，提交时不写入企业订单字段', t => {
  const {call, add, now} = book(t);
  const room = add(0, {live: true}), binding = randomBytes(32).toString('hex');
  const paired = adLearningBasis(room, now());
  const session = {...room, binding, identified: true, complete: true, manual: false, paired, sourceMetric: 'ad', scope: 'room'};
  const decision = {id: randomUUID(), roomId: room.roomId, binding, model: 'local', kind: 'analysis',
    action: 'observe', initialAction: 'observe', phase: 'observed', edition: 'room', accountId: null,
    targetId: null, requestId: null, previous: null, next: null, at: now(), decidedAt: now(), recordedAt: now(),
    judgedAt: now(), reason: '记录归因付费次数', initialReason: null, targetCostFen: 200, targetOrders: 80};
  const event = desktopEvent(decision, session);
  assert.match(event.reason, /本场广告归因付费/u);
  assert.ok(!('targetOrders' in event) && !('expectedOrders' in event));
  assert.ok(call({action: 'agentSubmit', event}).accepted);
  assert.equal(call({action: 'agentResult', id: event.id}).row.baseline.source, 'ad');
  for (const patch of [{company: 'orgbravo'}, {scope: 'window'}, {sourceMetric: 'crm'}, {corrected: true},
    {paired: {...paired, orderCount: 0}}, {orderAnalysis: {...room.orderAnalysis, covered: 1}}]) {
    assert.equal(desktopEvent(decision, {...session, ...patch}), null);
  }
  assert.equal(desktopEvent({...decision, targetOrders: 25}, session), null);
});

test('隔离 MCP stdio 声明 17 个工具，经验查询默认操作归纳，非法筛选在本机拒绝', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '28-lessons-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'client.json');
  await writeFile(file, JSON.stringify({centerUrl: 'http://127.0.0.1:39443', token: randomBytes(32).toString('base64url')}), {mode: 0o600});
  const _meta = {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}};
  const methods = ['list_operator_lessons', 'list_experience_patterns', 'list_session_reviews'].map(name => 'orgalpha_' + name);
  const frames = [{id: 1, method: 'tools/list', params: {_meta}}, ...methods.map((name, i) => ({
    id: 2 + i, method: 'tools/call', params: {_meta, name, arguments: {limit: 0}},
  }))];
  const proc = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/orgalpha-mcp.mjs'), '--config', file],
    {cwd: dir, env: {HOME: dir, USERPROFILE: dir, TMPDIR: dir}, timeout: 10_000, encoding: 'utf8',
      input: frames.map(frame => JSON.stringify({jsonrpc: '2.0', ...frame}) + '\n').join('')});
  assert.equal(proc.status, 0, proc.stderr);
  const results = proc.stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.equal(results.length, 4);
  const {tools} = results[0].result;
  assert.equal(tools.length, 17);
  const skill = await readFile(new URL('../skills/orgalpha-experience/SKILL.md', import.meta.url), 'utf8');
  assert.deepEqual(new Set(skill.match(/\borgalpha_[a-z_]+\b/gu)), new Set(tools.map(row => row.name)));
  for (const name of methods) assert.equal(tools.find(row => row.name === name).annotations.readOnlyHint, true);
  const {properties, required} = tools.find(row => row.name === methods[0]).inputSchema;
  assert.deepEqual(required, []);
  assert.equal(properties.view.default, 'lessons');
  assert.deepEqual(properties.view.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  for (const result of results.slice(1)) {
    assert.equal(result.result.isError, true);
    assert.match(result.result.content[0].text, /请按工具说明核对参数/u);
  }
});

test('直播短暂停顿影响操作时窗时不计入归纳或阶段验证', t => {
  const {add, read, call} = book(t);
  const {roomId} = add(0, {pauseAt: 42});
  for (const view of ['sequences', 'episodes']) {
    const page = read({action: 'operatorLessons', view});
    assert.equal(page.total, 1);
    assert.ok(page.rows[0].windows.every(row => row.status === 'interference'));
    assert.equal(page.coverage.comparable, 0);
  }
  const [review] = read({action: 'sessionReviews'}).rows;
  assert.equal(review.stages.length, 0);
  assert.match(review.limitations.join(''), /中断/u);
  assert.equal(read({action: 'experiencePatterns', kind: 'actionCost'}).total, 0);
  const [row] = call({action: 'operatorEvidence', roomIds: [roomId]}).rooms;
  assert.equal(row.windows[0].status, 'confounded');
});

test('升级旧个人记录保留原文，知识库撤权后隐藏单独的开场参考与投手经验', async t => {
  const {db, add, now, summary} = book(t);
  const room = add(0, {live: true});
  const scope = randomBytes(32).toString('hex');
  const key = values => createHmac('sha256', scope).update(JSON.stringify(values)).digest('hex');
  const anchor = key(['anchor', room.anchorId, room.awemeId]);
  const access = key(['history', anchor, room.roomId, room.startedAt, accountIds]);
  db.exec(`CREATE TABLE personal_history (
    access TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, orderCount INTEGER, sessionSpendFen INTEGER,
    partial INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(access, at)
  ) STRICT`);
  const save = db.prepare('INSERT INTO personal_history VALUES(?,?,?,?,?,?,?)');
  const notices = ['开场参考', '投手经验', '开场［已隐藏］考'];
  for (const [i, notice] of notices.entries()) {
    save.run(access, now() - i, '本场分析。\n\n' + notice + ' · 仅限授权查看。', 10, 10000, 0, key([i]));
  }
  const lifetime = new AbortController();
  const service = createPersonal({db, now, scope, lifetime: lifetime.signal});
  await service.close();
  assert.equal(db.prepare('SELECT count(*) AS n FROM personal_history WHERE paidCount IS NULL AND orderCount=10').get().n, 3);
  const state = summary();
  const activity = () => personalActivity(db, scope, state, room.roomId, now()).map(row => row.reason);
  assert.equal(activity().length, 3);
  assert.ok(activity().every(row => row.includes('仅限授权查看')));
  Object.assign(state.health.knowledge, {admin: false, read: false});
  state.controlAccountIds = accountIds;
  assert.deepEqual(activity(), notices.map(() => '本场分析。'));
});
