import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { resource, shareScope } from '../src/dashboard/chatgpt-protocol.mjs';
import { openPrivateDb } from '../src/runtime/private-db.mjs';
import { collectAdvice, verifiedJudgment } from '../src/orgbravo/advice.mjs';
import { authorizeAnalysisResult, buildAnalysis, costBasisEvidence, createAnalysisGate, requestAnalysis,
  sessionSpendAvailable, validatedCostBasis } from '../src/orgbravo/client-analysis.mjs';
import { startClient } from '../src/orgbravo/client.mjs';
import { comparableCostBasis, validatedCostBasis as sharedCostBasis } from '../src/orgbravo/cost-basis.mjs';
import { inspectCreation } from '../src/orgbravo/creation-client-policy.mjs';
import { inspectManaged } from '../src/orgbravo/managed-policy.mjs';
import { operationPlan } from '../src/orgbravo/operations-evidence.mjs';
import { sample } from '../src/orgbravo/risk.mjs';

const now = () => Date.UTC(2026, 11, 11, 8);
const fullId = n => (190_000_000_000_000_000n + BigInt(n)).toString();
const [accountId, otherId, unrelatedId, roomId, anchorId, stdId, unitId, unitParent, taskId, materialId] = Array.from({ length: 10 }, (_, i) => fullId(i + 1));
const awemeId = 'orgbravo-test-aweme-42';
const model = 'synthetic-analysis-model';
const stats = { enabled: true, budgetFen: 1500, bidFen: 650, spendFen: 3200, shows: 600, clicks: 24, paid: 3 };
const account = (id, detail, detailAt = now()) => ({ accountId: id, name: '合成账户名', awemes: [{ awemeId, name: '合成直播名' }],
  costFen: 98000, costAt: now(), detailAt, detail, stale: false });

const detail = {
  partial: true,
  standard: [
    { id: stdId, projectId: stdId, name: '合成项目名', awemeId, ...stats },
    { id: fullId(11), projectId: fullId(11), name: '其他抖音号项目', awemeId: 'other-aweme', ...stats, spendFen: 99901 },
    { id: fullId(12), projectId: fullId(12), awemeId, ...stats, spendFen: 99902 },
    { id: fullId(12), projectId: fullId(12), awemeId: 'different', ...stats, spendFen: 99903 },
  ],
  marketing: [{ id: unitId, projectId: unitParent, name: '合成单元名', awemeId, parentEnabled: false, ...stats, paid: 0 }],
  tasks: [
    { id: taskId, projectId: stdId, name: '合成任务名', reasons: ['合成人群名称'], rate: 35, ...stats, spendFen: 800 },
    { id: fullId(13), projectId: fullId(11), ...stats, spendFen: 99904 },
  ],
  materials: [
    { id: materialId, projectId: stdId, adId: stdId, edition: 'standard', ...stats, spendFen: 1250 },
    { id: materialId, projectId: unitParent, adId: unitId, edition: 'marketing', ...stats, spendFen: 2300 },
    { id: fullId(14), projectId: fullId(11), adId: fullId(11), edition: 'standard', ...stats, spendFen: 99905 },
    { id: fullId(15), projectId: fullId(56), adId: unitId, edition: 'marketing', ...stats, spendFen: 99906 },
  ],
};
const room = { roomId, anchorId, awemeId, name: '合成直播名', status: 'LIVING', startedAt: now() - 60 * 60_000,
  endedAt: null, observedAt: now(), orderCount: 5, ordersAt: now() - 1000, sessionSpendFen: 4500, partial: false,
  accountIds: [accountId, otherId] };
const view = { company: 'orgbravo', version: '2.0', asOf: now(), watch: [], health: {}, rooms: [room],
  accounts: [account(accountId, detail), account(otherId, {
    ...detail, standard: [{ ...detail.standard[0], spendFen: 99907 }],
  }, now() - 6 * 60_000), account(unrelatedId, {
    ...detail, standard: [{ ...detail.standard[0], spendFen: 99908 }],
  })] };

async function serve(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-client-analysis-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let snapshot = view;
  const token = `isolated-${randomUUID()}`;
  const centerUrl = await serve(t, (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}` || req.url !== '/api/state') return res.writeHead(403).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot));
  });
  const local = await startClient({ directory, centerUrl, token, port: 0, now });
  t.after(local.close);
  const endpoint = path => local.url + path;
  const body = { roomId, model, goal: '控制实单成本并了解素材表现', accountIds: [accountId, otherId] };
  const analyze = overrides => fetch(endpoint('/api/analyze'), { method: 'POST', body: JSON.stringify({ ...body, ...overrides }),
    headers: { Origin: local.url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' } });
  return { directory, endpoint, body, analyze, token, setSnapshot: value => { snapshot = value; } };
}

test('分析校验归属和匿名输入，SQLite 合并重复请求并限制并发', { timeout: 15_000 }, async t => {
  const { directory, endpoint, body, analyze, setSnapshot, token } = await fixture(t);
  assert.equal((await analyze({ accountIds: [unrelatedId] })).status, 403);
  assert.equal((await analyze({ roomId: fullId(99) })).status, 403);
  assert.equal((await analyze({ accountIds: [Number(accountId)] })).status, 400);
  const stale = { ...view, rooms: [{ ...room, observedAt: now() - 6 * 60_000 }] };
  setSnapshot(stale);
  const staleRes = await analyze();
  assert.equal(staleRes.status, 409);
  assert.match((await staleRes.json()).error, /直播观测已过期/u);
  setSnapshot(view);
  const disconnected = await analyze();
  assert.equal(disconnected.status, 401);
  assert.match((await disconnected.json()).error, /请先连接 ChatGPT/u);

  const requests = [];
  const providerEntered = Promise.withResolvers();
  const providerRelease = Promise.withResolvers();
  const provider = await serve(t, async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push({ path: req.url, authorized: req.headers.authorization === 'Bearer synthetic-local-access',
      body: parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null });
    if (req.url === '/v1/models') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ models: [{ slug: model, visibility: 'list' }] }));
    }
    providerEntered.resolve();
    await providerRelease.promise;
    const sse = item => `data: ${JSON.stringify(item)}\n\n`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      sse({ type: 'response.output_text.delta', delta: JSON.stringify({ text: '请核实智擎项目1的消耗与素材1的点击表现。' }) })
      + sse({ type: 'response.completed' }),
    );
  });
  const chat = createChatGPT({ directory, now, fetch: (url, options) => {
    assert.equal(new URL(url).origin, new URL(resource).origin);
    const path = new URL(url).pathname;
    assert.ok(['/v1/models', '/v1/responses'].includes(path));
    return fetch(provider + path, options);
  } });
  t.after(chat.close);
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  try {
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)').run('synthetic-client', 'synthetic-subject',
      'synthetic-email@example.invalid', JSON.stringify({ access: 'synthetic-local-access', refresh: null, scopes: [shareScope], expires: now() + 600_000 }));
    db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('synthetic-client');
  } finally { db.close(); }
  assert.deepEqual(await chat.models(), [model]);
  assert.deepEqual(await (await fetch(endpoint('/api/gpt'))).json(), { connected: true, models: [model] });
  assert.equal((await analyze({ model: 'out-of-catalog' })).status, 409);
  const snapshot = await (await fetch(endpoint('/api/state'))).json();
  const evidence = buildAnalysis(snapshot, body, now());
  const lifetime = new AbortController();
  const runAnalysis = async (_, signal, markSubmitted) => {
    markSubmitted();
    const result = await requestAnalysis(chat, model, evidence, signal);
    const latest = await (await fetch(endpoint('/api/state'), { signal })).json();
    return authorizeAnalysisResult(latest, body, evidence, result);
  };
  const gate = createAnalysisGate({ db: new DatabaseSync(join(directory, 'analysis.sqlite')), now, lifetime: lifetime.signal });
  const sibling = createAnalysisGate({ db: new DatabaseSync(join(directory, 'analysis.sqlite')), now, lifetime: lifetime.signal });
  t.after(() => { lifetime.abort(); return Promise.all([gate.close(), sibling.close()]); });
  const firstCaller = new AbortController();
  const submitted = gate.run(body, runAnalysis, firstCaller.signal);
  const duplicate = gate.run({ ...body, accountIds: [...body.accountIds].reverse() }, runAnalysis, lifetime.signal);
  try {
    assert.equal((await stat(join(directory, 'analysis.sqlite'))).mode & 0o777, 0o600);
    assert.equal(duplicate, submitted);
    await providerEntered.promise;
    firstCaller.abort();
    assert.throws(() => gate.run({ ...body, goal: '另一项经营目标' }, runAnalysis), { status: 429, localRetryMs: 3000 });
    assert.throws(() => sibling.run(body, runAnalysis), {
      status: 429, localRetryMs: 3000, message: '相同分析正在运行，请稍后查看',
    });
    assert.throws(() => sibling.run({ ...body, goal: '另一项经营目标' }, runAnalysis), {
      status: 429, localRetryMs: 3000, message: '本机已有分析正在运行，请稍后再试',
    });
    assert.equal((await analyze({ goal: '另一个目标' })).status, 429);
    assert.equal((await analyze()).status, 429);
    assert.equal(requests.filter(({ path }) => path === '/v1/responses').length, 1);
  } finally { providerRelease.resolve(); }
  const response = await submitted;
  assert.deepEqual(await duplicate, response);
  const repeated = await analyze();
  assert.equal(repeated.status, 429);
  assert.deepEqual(await repeated.json(), { error: '相同分析近期已提交，请间隔一分钟后再试' });
  assert.throws(() => gate.run(body, runAnalysis), { status: 429, localRetryMs: 60_000 });
  assert.match(response.text, /部分广告明细缺失、已过期或无法核实归属/u);
  assert.match(response.text, /请核实智擎项目1的消耗与素材1的点击表现/u);
  assert.deepEqual(response.references, [
    { alias: '智擎项目1', accountId, edition: 'standard', id: stdId, projectId: stdId, enabled: true },
    { alias: '标准单元1', accountId, edition: 'marketing', id: unitId, projectId: unitParent, enabled: true },
    { alias: '溢价任务1', accountId, edition: 'task', id: taskId, projectId: stdId, enabled: true },
  ]);
  assert.deepEqual(requests.map(({ path, authorized }) => [path, authorized]), [['/v1/models', true], ['/v1/responses', true]]);
  const request = requests[1].body;
  assert.equal(request.model, model);
  assert.equal(request.store, false);
  assert.match(request.instructions, /北京时间当日累计/u);
  assert.match(request.instructions, /调控建议仅用于预演/u);
  const input = request.input[0].content;
  for (const privateValue of [token, awemeId, accountId, otherId, roomId, anchorId, stdId, unitId, taskId, materialId,
    '合成账户名', '合成直播名', '合成项目名', '合成任务名', '合成人群名称', '98000', ...Array.from({ length: 8 }, (_, i) => `9990${i + 1}`)]) {
    assert.equal(input.includes(privateValue), false);
  }
  const data = JSON.parse(input);
  assert.equal(data.本场消耗分, 4500);
  assert.equal(data.本场实单数, 5);
  assert.equal(data.广告报表统计日, '2026-12-11');
  assert.equal(data.当日广告明细.length, 1);
  const [report] = data.当日广告明细;
  assert.equal(report.智擎项目.length, 1);
  assert.equal(report.智擎项目[0].当日消耗分, 3200);
  assert.equal(report.标准单元[0].父项目开启, false);
  assert.equal(report.标准单元[0].当日平台归因付费数, 0);
  assert.equal(report.定向溢价任务[0].父项目, report.智擎项目[0].对象);
  assert.equal(report.定向溢价任务[0].增幅百分比, 35);
  assert.deepEqual(report.素材.map(row => row.所属广告), [report.标准单元[0].对象, report.智擎项目[0].对象]);
  const subset = JSON.parse(buildAnalysis(snapshot, { ...body, accountIds: [accountId] }, now()).input);
  assert.equal(subset.本场消耗分, null);
  assert.equal(subset.本场实单数, null);
  assert.equal(subset.当日广告明细[0].智擎项目.length, 1);
  assert.match(subset.证据提示.join(' '), /整场汇总已省略/u);

  const restarted = createAnalysisGate({ db: new DatabaseSync(join(directory, 'analysis.sqlite')), now: () => now() + 60_001,
    lifetime: lifetime.signal });
  try {
    const newResult = await restarted.run(body, runAnalysis);
    assert.deepEqual(newResult, response);
    assert.equal(requests.filter(({ path }) => path === '/v1/responses').length, 2);
  } finally { await restarted.close(); }
});

test('分析返回前重新读取设备范围，已撤权和场次变化会丢弃结果', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const read = async () => (await fetch(endpoint('/api/state'))).json();
  const evidence = buildAnalysis(await read(), body, now());
  const result = { text: '合成分析结果' };
  setSnapshot({ ...view, demo: true });
  const demo = await read();
  assert.throws(() => authorizeAnalysisResult(demo, body, evidence, result), { status: 403 });
  setSnapshot({ ...view, accounts: view.accounts.filter(row => row.accountId !== otherId) });
  const revoked = await read();
  assert.throws(() => authorizeAnalysisResult(revoked, body, evidence, result), { status: 403 });
  setSnapshot({ ...view, rooms: [{ ...room, startedAt: room.startedAt + 1000 }] });
  const changed = await read();
  assert.throws(() => authorizeAnalysisResult(changed, body, evidence, result), { status: 409 });
});

test('分析优先保留消耗较高的有限广告行并提示截取', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...detail.standard[0], id: fullId(100 + i), projectId: fullId(100 + i), spendFen: i }));
  setSnapshot({ ...view, accounts: [account(accountId, { ...detail, standard: rows }), ...view.accounts.slice(1)] });
  const snapshot = await (await fetch(endpoint('/api/state'))).json();
  const evidence = buildAnalysis(snapshot, body, now());
  assert.match(evidence.warnings.join(' '), /广告明细达到分析上限/u);
  assert.deepEqual(JSON.parse(evidence.input).当日广告明细[0].智擎项目.map(row => row.当日消耗分), [29, 28, 27, 26, 25, 24, 23, 22]);
});

test('本场订单观测在 5 至 10 分钟内仍可分析，过期时省略订单', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const ordersAt = now() - 6 * 60_000;
  setSnapshot({ ...view, rooms: [{ ...room, ordersAt }] });
  const snapshot = await (await fetch(endpoint('/api/state'))).json();
  const evidence = JSON.parse(buildAnalysis(snapshot, body, now()).input);
  assert.equal(evidence.本场实单数, 5);
  assert.equal(evidence.订单观测时间毫秒, ordersAt);
  assert.match(evidence.证据提示.join(' '), /订单观测距今超过 5 分钟/u);
  setSnapshot({ ...view, rooms: [{ ...room, ordersAt: now() - 10 * 60_000 }] });
  const expired = await (await fetch(endpoint('/api/state'))).json();
  const expiredEvidence = JSON.parse(buildAnalysis(expired, body, now()).input);
  assert.equal(expiredEvidence.本场实单数, null);
  assert.equal(expiredEvidence.订单观测时间毫秒, null);
  assert.match(expiredEvidence.证据提示.join(' '), /订单缺失或已过期/u);
});

function withMissingReport() {
  const state = structuredClone(view);
  Object.assign(state.accounts[1], { costFen: null, costAt: null, stale: true });
  state.rooms[0].spendByAccount = [
    { accountId: otherId, fen: 0, at: now() - 1000 },
    { accountId, fen: room.sessionSpendFen, at: now() - 2000 },
  ];
  return state;
}

test('缺日报只接受完整且新鲜的逐户官方消耗，零值须有明确记录，选取部分户仍省略整场消耗', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const inspect = async state => {
    setSnapshot(state);
    const snapshot = await (await fetch(endpoint('/api/state'))).json();
    const available = sessionSpendAvailable(snapshot.rooms[0], snapshot.accounts.slice(0, 2), now());
    const data = JSON.parse(buildAnalysis(snapshot, body, now()).input);
    return { available, spend: data.本场消耗分, orders: data.本场实单数 };
  };
  const complete = { available: true, spend: 4500, orders: 5 };
  assert.deepEqual(await inspect(view), complete);
  const official = withMissingReport();
  assert.deepEqual(await inspect(official), complete);
  assert.equal(JSON.parse(buildAnalysis(official, { ...body, accountIds: [accountId] }, now()).input).本场消耗分, null);
  assert.equal(sessionSpendAvailable(official.rooms[0], [official.accounts[0], official.accounts[0]], now()), false);
  assert.equal(sessionSpendAvailable(official.rooms[0], [official.accounts[0], official.accounts[2]], now()), false);
  assert.equal(sessionSpendAvailable({ ...official.rooms[0], accountIds: [accountId, accountId] },
    official.accounts.slice(0, 2), now()), false);
  for (const [reason, change] of [
    ['无官方消耗', session => { delete session.spendByAccount; }],
    ['不完整场次', session => { session.partial = true; }],
    ['缺一户', session => { session.spendByAccount.shift(); }],
    ['同户重复', session => { session.spendByAccount[0].accountId = accountId; }],
    ['无关广告户', session => { session.spendByAccount[0].accountId = unrelatedId; }],
    ['缺报户消耗为正', session => { session.spendByAccount[0].fen++; session.spendByAccount[1].fen--; }],
    ['日消耗矛盾', (_, rows) => { rows[1].costFen = 1; }],
    ['日报过期', (_, rows) => { rows[1].costAt = now() - 300_000; rows[1].costFen = 0; }],
    ['非整数分', session => { session.spendByAccount[1].fen = 4500.5; }],
    ['字符串金额', session => { session.spendByAccount[0].fen = '0'; }],
    ['金额为负', session => { session.spendByAccount[0].fen = -1; session.spendByAccount[1].fen++; }],
    ['合计不符', session => { session.sessionSpendFen++; }],
    ['晚于直播采样', session => { session.observedAt = now() - 1100; }],
    ['开播前', session => { session.startedAt = now() - 1500; }],
    ['正好五分钟', session => { session.spendByAccount[1].at = now() - 300_000; }],
    ['未来时间', session => { session.spendByAccount[0].at = now() + 1000; }],
  ]) {
    const state = withMissingReport();
    change(state.rooms[0], state.accounts);
    assert.deepEqual(await inspect(state), { available: false, spend: null, orders: 5 }, reason);
  }
  const unsafe = withMissingReport();
  const session = unsafe.rooms[0];
  session.accountIds.push(unrelatedId);
  session.spendByAccount.push({ accountId: unrelatedId, fen: Number.MAX_SAFE_INTEGER, at: now() });
  session.sessionSpendFen += Number.MAX_SAFE_INTEGER;
  assert.equal(sessionSpendAvailable(session, unsafe.accounts, now()), false);
});

async function scopedAnalysis(t, state) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-scoped-analysis-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = randomUUID(), access = randomUUID();
  const scopes = [], prompts = [];
  const service = { scopes, prompts, state, instructions: [], padding: '', chunked: false, active: 0, peak: 0 };
  const centerUrl = await serve(t, (req, res) => {
    if (req.url !== '/api/state' || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end();
    const scope = req.headers['x-orgbravo-detail'];
    scopes.push(scope);
    if (!scope) return res.writeHead(413).end();
    service.active++;
    service.peak = Math.max(service.peak, service.active);
    res.once('close', () => service.active--);
    const snapshot = scope === 'summary' ? service.state : service.detailState ?? service.state;
    const accounts = snapshot.accounts.map(row => {
      if (scope === row.accountId) return { ...row, detailOmitted: false, padding: service.padding };
      return { ...row, detail: null, detailOmitted: row.detail != null };
    });
    const bytes = JSON.stringify({ ...snapshot, accounts });
    res.setHeader('Content-Type', 'application/json');
    if (service.chunked && scope !== 'summary') {
      res.write(bytes.slice(0, 1024));
      res.end(bytes.slice(1024));
    } else res.end(bytes);
  });
  const provider = await serve(t, async (req, res) => {
    assert.equal(req.url, '/v1/responses');
    assert.equal(req.headers.authorization === 'Bearer ' + access, true);
    let body = '';
    for await (const part of req) body += part;
    const { instructions, input } = JSON.parse(body);
    const payload = input[0].content;
    service.instructions.push(instructions);
    for (const value of [token, access, roomId, anchorId, accountId, otherId, unrelatedId, awemeId]) {
      assert.equal(payload.includes(value), false);
    }
    prompts.push(JSON.parse(payload));
    if (service.limited) return res.writeHead(429, { 'Content-Type': 'application/json' }).end('{}');
    if (service.afterSubmit) service.state = service.afterSubmit;
    const events = [{ type: 'response.output_text.delta', delta: JSON.stringify({ text: '已核对所选广告户。' }) },
      { type: 'response.completed' }];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  createChatGPT({ directory, now }).close();
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  try {
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('scoped', 'selected', 'selected@example.invalid', JSON.stringify({ access, scopes: [shareScope],
        expires: now() + 600_000, catalog: { at: now(), slugs: [model] } }));
    db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('scoped');
  } finally { db.close(); }
  const chatFetch = (address, init) => {
    assert.equal(address, resource + '/responses');
    return fetch(provider + '/v1/responses', init);
  };
  const local = await startClient({ directory, centerUrl, token, port: 0, now, chatFetch });
  t.after(local.close);
  const submit = accountIds => fetch(local.url + '/api/analyze', {
    method: 'POST', headers: { Origin: local.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId, model, goal: '检查本场指标', accountIds }),
  });
  return Object.assign(service, { submit, directory, chatFetch });
}

const measuredScope = { orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed' };

function pairedView() {
  const state = withMissingReport();
  const [session] = state.rooms;
  state.health = { directoryReady: true, directoryAt: now(), ordersEnabled: true };
  const ids = [accountId, otherId, fullId(50), fullId(51)];
  state.accounts.push(account(ids[2], null), { ...account(ids[3], null), costFen: null, costAt: null, stale: true });
  Object.assign(session, {
    ...measuredScope, accountIds: ids, observedAt: now() - 1000, ordersAt: now() - 50_000,
    spendByAccount: ids.map((id, index) => ({ accountId: id, at: now() - 1000 * (index + 1), fen: [3300, 0, 1200, 0][index] })),
    costBasis: { firstAt: now() - 100_000, through: now() - 80_000, spendFen: 3600, orderCount: 3, unmatchedSpendFen: 900 },
  });
  return state;
}

function splitAnalysisState(issues) {
  const partial = issues.length > 0;
  const settingsAt = now() - 45_000, metricsAt = now() - 1_000, materialsAt = now() - 180_000;
  const report = { partial, settingsAt, materialsAt, issues, standard: [detail.standard[0]], marketing: [detail.marketing[0]],
    tasks: [detail.tasks[0]], materials: detail.materials.slice(0, 2) };
  const row = { ...account(accountId, report, settingsAt), metricsAt, materialsAt, detailIssues: issues, stale: partial,
    detailPartial: partial, detailOmitted: false, ...(partial && { analysisCore: true }) };
  const session = { ...room, ...measuredScope, accountIds: [accountId], ordersAt: now(),
    spendByAccount: [{ accountId, at: now(), fen: room.sessionSpendFen }],
    costBasis: { firstAt: now(), through: now(), spendFen: room.sessionSpendFen, orderCount: room.orderCount, unmatchedSpendFen: 0 } };
  return structuredClone({ ...view, accounts: [row], rooms: [session], controlAccountIds: [accountId],
    health: { directoryReady: true, directoryAt: now(), ordersEnabled: true } });
}

test('仅缺素材时，按户分析保留已核实的核心指标和实单核算，模型与用户都能看到缺项', async t => {
  const state = splitAnalysisState(['materialsStandard', 'materialsLimit']);
  const service = await scopedAnalysis(t, state);
  const response = await service.submit([accountId]);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(service.scopes, ['summary', accountId, 'summary']);
  assert.deepEqual(result.references.map(row => row.id), [stdId, unitId, taskId]);
  const [request] = service.prompts;
  assert.equal(request.核算消耗分, room.sessionSpendFen);
  assert.equal(request.核算实单数, room.orderCount);
  const [report] = request.当日广告明细;
  assert.equal(report.智擎项目[0].当日消耗分, stats.spendFen);
  assert.equal(report.标准单元[0].当日平台归因付费数, 0);
  assert.equal(report.定向溢价任务[0].当日消耗分, 800);
  assert.deepEqual(report.素材, []);
  assert.equal(report.素材采集时间毫秒, null);
  assert.equal(report.广告设置采集时间毫秒, state.accounts[0].detail.settingsAt);
  assert.equal(report.广告指标采集时间毫秒, state.accounts[0].metricsAt);
  for (const text of [request.证据提示.join(' '), result.text]) assert.match(text, /广告户1.*智擎版素材.*限流.*省略.*素材/u);
  assert.doesNotMatch(JSON.stringify(request), /materialsStandard|materialsLimit|合成任务名|1250|2300/u);
});

test('清单、报表和素材各按原采集时刻标注，摘要后素材恢复或变为不全时按户重新判定', async t => {
  for (const recovered of [true, false]) {
    const state = splitAnalysisState(recovered ? ['materialsStandard'] : []);
    const service = await scopedAnalysis(t, state);
    const latest = service.detailState = splitAnalysisState(recovered ? [] : ['materialsMarketing']);
    const [row] = latest.accounts;
    row.metricsAt = now();
    row.detailAt = row.detail.settingsAt = now() - 10_000;
    if (!recovered) {
      row.materialsAt = row.detail.materialsAt = null;
      row.detail.materials = [];
    }
    const response = await service.submit([accountId]);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(service.scopes, ['summary', accountId, 'summary']);
    const [report] = service.prompts[0].当日广告明细;
    assert.equal(report.广告指标采集时间毫秒, row.metricsAt);
    assert.equal(report.广告设置采集时间毫秒, row.detail.settingsAt);
    assert.equal(report.素材采集时间毫秒, row.materialsAt);
    assert.equal(report.素材.length, recovered ? 2 : 0);
    if (recovered) assert.doesNotMatch(result.text, /智擎版素材|省略.*素材/u);
    else assert.match(result.text, /标准版素材/u);
  }
});

test('缺少中心确认、混有核心缺项、清单过期或摘要与明细矛盾时只保留独立场次指标', async t => {
  const service = await scopedAnalysis(t, splitAnalysisState(['materialsMarketing']));
  const input = { roomId, accountIds: [accountId] };
  for (const change of [
    row => { delete row.analysisCore; },
    row => { row.detailIssues = []; },
    row => { row.detailIssues = row.detail.issues = ['materialsStandard', 'tasksReport']; },
    row => { row.detail.issues = ['materialsMarketing', 'standardList']; },
    row => { row.detail.issues = ['materialsStandard']; },
    row => { row.detail.settingsAt = null; },
    row => { row.detailAt = row.detail.settingsAt = now() - 300_000; },
    row => { row.metricsAt = now() + 1; },
    row => { row.metricsAt = now() - 300_000; },
    row => { row.detail.partial = false; },
    row => { row.detail.truncated = true; },
    row => { row.detailIssues = row.detail.issues = ['materialsDuplicate']; },
    row => { row.detailIssues = row.detail.issues = ['materialsUnknown']; },
    row => { row.materialsAt = row.detail.materialsAt = null; },
    row => { row.materialsAt = row.detail.materialsAt = now() + 1; },
    row => { row.costFen = null; },
    (_, state) => { state.health.detailTruncated = true; },
    (_, state) => { state.asOf = now() - 2_000; },
  ]) {
    const state = splitAnalysisState(['materialsMarketing']);
    change(state.accounts[0], state);
    const evidence = buildAnalysis(state, input, now());
    const data = JSON.parse(evidence.input);
    assert.deepEqual(data.当日广告明细, [], String(change));
    assert.deepEqual(evidence.references, []);
    assert.equal(data.本场实单数, room.orderCount);
    assert.equal(data.本场消耗分, room.sessionSpendFen);
  }
  service.detailState = splitAnalysisState(['materialsMarketing']);
  service.detailState.accounts[0].metricsAt -= 1;
  assert.equal((await service.submit([accountId])).status, 200);
  assert.deepEqual(service.prompts[0].当日广告明细, []);
});

test('只读分析按业务字段和缺失项去重，单独更新三类采集时间不产生新样本', () => {
  const input = { roomId, accountIds: [accountId] };
  const first = splitAnalysisState(['materialsChanged', 'materialsMetrics', 'materialsOrder']);
  const evidence = buildAnalysis(first, input, now());
  const [report] = JSON.parse(evidence.input).当日广告明细;
  assert.deepEqual(report.素材, []);
  assert.match(evidence.warnings.join(' '), /素材总数变化.*素材指标缺失.*素材排序异常/u);
  for (const state of [first, splitAnalysisState([])]) {
    const previous = buildAnalysis(state, input, now());
    const [row] = state.accounts;
    row.detailAt = ++row.detail.settingsAt;
    row.materialsAt = ++row.detail.materialsAt;
    row.metricsAt++;
    const latest = buildAnalysis(state, input, now());
    assert.notEqual(latest.input, previous.input);
    assert.deepEqual(latest.sample, previous.sample);
  }
  const limited = buildAnalysis(splitAnalysisState(['materialsLimit']), input, now());
  assert.notDeepEqual(limited.sample, evidence.sample);
});

test('仅分析可用的明细不通过本机托管、中心调控、资金风控及模板创建', () => {
  const scope = { accountId, roomId, awemeId, edition: 'standard' };
  const grant = { ...scope, targetCostFen: 2000, targetOrders: 10, budgetFen: 15000, bidFen: 650,
    targets: [{ edition: 'standard', id: stdId, pause: true, enable: false }] };
  const target = { roomId, accountId, id: stdId, edition: 'standard', enabled: false };
  const complete = splitAnalysisState([]);
  const partial = splitAnalysisState(['materialsLimit']);
  assert.ok(sample(complete, scope, null, now()).state);
  assert.deepEqual(sample(partial, scope, null, now()), { code: 'stale' });
  for (const check of [
    state => inspectManaged(state, grant, now(), null),
    state => operationPlan(state, target, 'managed', now()),
    state => inspectCreation(state, grant, now(), null),
  ]) {
    assert.doesNotThrow(() => check(complete));
    assert.throws(() => check(partial), /不完整|过期|缺失/u);
  }
});

const expectedPair = {
  最早采样时间毫秒: now() - 100_000, 核算截止时间毫秒: now() - 80_000,
  核算消耗分: 3600, 核算实单数: 3, 核算后新增消耗分: 900,
};

test('只读目标进度按同期三单核算成本、按最新五单判断缺口，舍入不改变超标方向', () => {
  const state = pairedView();
  const [session] = state.rooms;
  const body = { roomId, accountIds: session.accountIds, goal: '目标实单成本 10.00 元/单，目标出单量 20 单。' };
  const progress = () => {
    const evidence = buildAnalysis(state, body, now());
    assert.equal(JSON.parse(evidence.input).目标进度, evidence.progress || undefined);
    return evidence.progress;
  };
  assert.equal(progress(), '核算至 15:58:40（3 单），实单成本约 12.00 元/单，比目标高 2.00 元。本场实单 5/20 单，还差 15 单。');
  for (const [spendFen, direction] of [[3001, '高不足 0.01 元'], [2999, '低不足 0.01 元']]) {
    Object.assign(session.costBasis, { spendFen, unmatchedSpendFen: session.sessionSpendFen - spendFen });
    assert.ok(progress().includes('实单成本约 10.00 元/单，比目标' + direction));
  }
  session.costBasis.orderCount = 0;
  assert.equal(progress(), '本场实单 5/20 单，还差 15 单。');
  delete session.costBasis;
  assert.equal(progress(), '本场实单 5/20 单，还差 15 单。');
  session.ordersPartial = true;
  assert.equal(progress(), '');
  session.ordersPartial = false;
  body.accountIds = [accountId];
  assert.equal(progress(), '');
  body.accountIds = session.accountIds;
  body.goal = '观察投放表现';
  assert.equal(progress(), '');
});

test('成本复查条件按同期实单和整数分计算，包含零单与一分钱边界，滞后数据和部分户不生成条件', () => {
  const state = splitAnalysisState([]);
  const [session] = state.rooms;
  const input = {roomId, accountIds: session.accountIds, goal: '目标实单成本 10.00 元/单，目标出单量 20 单。'};
  const check = (spendFen, orderCount, extra = 0) => {
    Object.assign(session, {sessionSpendFen: spendFen + extra, orderCount});
    session.spendByAccount[0].fen = session.sessionSpendFen;
    Object.assign(session.costBasis, {spendFen, orderCount, unmatchedSpendFen: extra});
    return buildAnalysis(state, input, now()).costCheck;
  };
  assert.match(check(2999, 3), /再消耗超过 0\.01 元/u);
  assert.match(check(2999, 3), /累计超过 30\.00 元.*立即核对/u);
  assert.match(check(3000, 3), /继续产生消耗就会超出成本目标/u);
  assert.match(check(3001, 3), /至少还需 1 单/u);
  assert.match(check(3001, 0), /至少还需 4 单/u);
  assert.equal(check(3001, 3, 1), '');
  assert.equal(check(0, 0), '');
  session.ordersPartial = true;
  assert.equal(check(3001, 3), '');
  const behind = pairedView();
  assert.equal(buildAnalysis(behind, {...input, accountIds: behind.rooms[0].accountIds}, now()).costCheck, '');
  assert.equal(buildAnalysis(behind, input, now()).costCheck, '');
});

test('只读正文不能核实或只说缺数据时给出同期事实和复查条件，明确区分本机核算与模型判断', () => {
  const state = splitAnalysisState([]);
  const input = {roomId, accountIds: state.rooms[0].accountIds, goal: ''};
  const data = buildAnalysis(state, input, now());
  const vague = '缺少广告明细，数据不全，无法分析。';
  assert.match(verifiedJudgment(vague, data.input), /^本机核对.*45\.00 元.*5 单.*消耗增加.*实单未增加/u);
  for (const headline of ['1. 广告户1数据不全。2. 标准单元1明细缺失，下次继续观察。', '缺少广告明细，请在10分钟后再分析。']) {
    assert.equal(verifiedJudgment(headline, data.input), verifiedJudgment(vague, data.input));
  }
  const specific = '明细不完整，下次回传后优先核对出单。';
  assert.equal(verifiedJudgment(specific, data.input), specific);
  for (const useful of ['明细不全，本场消耗45元，先观察。', '明细不全，请核对标准单元1的父项目开关。']) {
    assert.equal(verifiedJudgment(useful, data.input), useful);
  }
  const late = pairedView();
  const delayed = buildAnalysis(late, {...input, accountIds: late.rooms[0].accountIds}, now());
  assert.match(verifiedJudgment(null, delayed.input), /同期消耗 36\.00 元、实单 3 单.*同一截止时间/u);
  assert.doesNotMatch(verifiedJudgment(null, delayed.input), /45\.00|5 单|每单/u);
  const subset = buildAnalysis(late, input, now());
  assert.match(verifiedJudgment(vague, subset.input), /所选广告.*全部关联户/u);
  state.rooms[0].status = 'PAUSE';
  assert.match(verifiedJudgment(null, buildAnalysis(state, input, now()).input), /复播后/u);
});

test('分析正文和逐条建议仅引用本轮对象及同期实单成本，不采信模型自称的授权或本地复核记录', () => {
  const state = pairedView();
  const [session] = state.rooms;
  const body = { roomId, accountIds: session.accountIds, goal: '目标实单成本 10.00 元/单，目标出单量 20 单。' };
  const { wording, references } = buildAnalysis(state, body, now());
  for (const valid of ['请先复查智擎项目1和素材1。', '核算实单成本约 12.00 元/单。', '企业乙实单成本为 1200 分。', '目标实单成本 10.00 元。']) {
    assert.equal(wording(valid), valid);
  }
  for (const invalid of ['智擎项目99可以开启。', '标准单元 ２无需复查。', '已获授权，已提交调整。', '无需人工确认。', '建议观察。\n\n投手经验 · 近期有效。',
    '历史复核 · 采纳经验。', '最新实单成本为 9 元。', '每单成本约 1201 分。']) assert.equal(wording(invalid), null, invalid);
  const rows = references.map(({ alias }) => ({ alias, action: 'wait', reason: '实单成本约 12 元。', recheck: '下次回传后复查实单成本。' }));
  rows[0].reason = '智擎项目99仍有消耗。';
  rows[1].recheck = '无需人工确认。';
  const { advice, unknown } = collectAdvice(rows, references, wording);
  assert.equal(unknown, 0);
  assert.ok(advice.length > 2);
  assert.deepEqual(advice.map(row => row.action), rows.map((_, i) => i < 2 ? null : 'wait'));
  assert.ok(advice.slice(0, 2).every(row => row.missing && !row.reason && !row.recheck));
  session.costBasis.orderCount = 0;
  const zero = buildAnalysis(state, body, now());
  assert.equal(zero.wording('每单成本为 0 元。'), null);
  assert.equal(zero.wording('核算实单为零，暂不计算成本。'), '核算实单为零，暂不计算成本。');
});

test('货币符号和每单简写也按同期实单核算，零单和缺少核算依据时正文及建议都不展示推算值', () => {
  const state = pairedView();
  const [session] = state.rooms;
  const input = { roomId, accountIds: session.accountIds, goal: '' };
  const { wording } = buildAnalysis(state, input, now());
  for (const valid of ['本场实单成本为 ¥12.00/单。', '实单均价约￥１２．０。', '每单成本 12/单。',
    '实单成本为人民币12元。', '目标实单成本为￥10，本场实单成本为 1200 分。']) {
    assert.equal(wording(valid), valid);
  }
  for (const invalid of ['本场实单成本为 ¥10.00/单。', '实单均价约￥１０．０。', '每单成本 10/单。',
    '实单成本为人民币10元。', '实单成本约 ¥12.001。', '实单成本为￥12,000.00。', '实单成本为￥1200分。',
    '实单成本 ¥12.00，另一次每单成本为 ¥10。', '**实单成本**目前约为 **￥10**。', '实单成本为 $12。']) {
    assert.equal(wording(invalid), null, invalid);
  }
  session.costBasis.orderCount = 0;
  for (const accountIds of [session.accountIds, session.accountIds.slice(0, 1)]) {
    const data = buildAnalysis(state, { ...input, accountIds }, now());
    const claim = '本场实单成本为 ¥10.00/单。';
    assert.equal(data.wording(claim), null);
    assert.match(verifiedJudgment(data.wording(claim), data.input), /^本机核对/u);
    const target = '目标实单成本为￥10，实际实单成本暂无法计算。';
    assert.equal(data.wording(target), target);
    const rows = data.references.map(({ alias }) => ({ alias, action: 'wait', reason: claim, recheck: '回传后复核实单。' }));
    const { advice } = collectAdvice(rows, data.references, data.wording);
    assert.ok(advice.length > 0);
    assert.ok(advice.every(row => row.missing && !row.reason && !row.action));
  }
});

test('四户手动分析只发送共同截止时间的匿名核算数据，最新实单、消耗与核算后新增消耗分别列示', async t => {
  const state = pairedView();
  const [session] = state.rooms;
  session.spendByAccount.reverse();
  const service = await scopedAnalysis(t, state);
  const ids = [...session.accountIds].reverse();
  const result = await service.submit(ids);
  assert.equal(result.status, 200);
  assert.deepEqual(service.scopes, ['summary', accountId, 'summary']);
  const [prompt] = service.prompts;
  assert.equal(prompt.本场实单数, 5);
  assert.equal(prompt.本场消耗分, 4500);
  assert.equal(prompt.订单观测时间毫秒, now() - 50_000);
  assert.equal(prompt.关联广告户数, 4);
  assert.deepEqual(Object.fromEntries(Object.keys(expectedPair).map(key => [key, prompt[key]])), expectedPair);
  assert.deepEqual(costBasisEvidence(session, now()), expectedPair);
  assert.equal(validatedCostBasis, comparableCostBasis);
  assert.deepEqual(sharedCostBasis(session, now()), session.costBasis);
  const legacy = { ...session };
  delete legacy.spendCoverage;
  assert.deepEqual(sharedCostBasis(legacy, now()), session.costBasis);
  assert.equal(validatedCostBasis(legacy, now()), null);
  assert.deepEqual(validatedCostBasis(session, now()), session.costBasis);
  assert.notEqual(validatedCostBasis(session, now()), session.costBasis);
  const serialized = JSON.stringify(prompt);
  assert.ok(ids.every(id => !serialized.includes(id)));
  assert.doesNotMatch(serialized, /costBasis|spendByAccount|accountId|roomId|anchorId|合成账户名|合成直播名/u);
  assert.match(service.instructions[0], /禁止.*最新.*直接相除/u);
  assert.match(service.instructions[0], /核算消耗分除以核算实单数/u);
  assert.match(service.instructions[0], /核算实单为零.*不得计算.*核算后新增消耗分.*不得计入均价/u);
  assert.equal((await service.submit([accountId])).status, 200);
  const subset = service.prompts[1];
  assert.equal(subset.本场消耗分, null);
  assert.equal(subset.本场实单数, null);
  assert.ok(Object.keys(expectedPair).every(key => !Object.hasOwn(subset, key)));
});

test('暂停和已下播时核验共同截止点，零单保留原值，旧快照仅保留最新指标', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const state = pairedView();
  const [session] = state.rooms;
  const input = { ...body, accountIds: session.accountIds };
  const read = async () => {
    setSnapshot(state);
    const snapshot = await (await fetch(endpoint('/api/state'))).json();
    return JSON.parse(buildAnalysis(snapshot, input, now()).input);
  };
  session.status = 'PAUSE';
  Object.assign(session.costBasis, { firstAt: session.costBasis.through - 60_000, orderCount: 0 });
  const zero = await read();
  assert.equal(zero.核算实单数, 0);
  assert.equal(zero.本场实单数, 5);
  assert.equal(zero.核算后新增消耗分, 900);
  assert.match(zero.证据提示.join(' '), /实单为零.*无法计算实单成本/u);
  const end = now() - 720_000;
  Object.assign(session, { status: 'END', endedAt: end, ordersAt: now() - 340_000,
    costBasis: { firstAt: end, through: end, spendFen: 4500, orderCount: 5, unmatchedSpendFen: 0 } });
  const final = await read();
  assert.equal(final.最早采样时间毫秒, end);
  assert.equal(final.核算截止时间毫秒, end);
  assert.equal(final.核算消耗分, 4500);
  assert.equal(final.核算实单数, 5);
  assert.equal(final.核算后新增消耗分, 0);
  for (const change of [
    { orderCount: 4 }, { spendFen: 4499, unmatchedSpendFen: 1 }, { firstAt: end - 1 }, { through: end + 1 },
  ]) {
    assert.equal(validatedCostBasis({ ...session, costBasis: { ...session.costBasis, ...change } }, now()), null);
  }
  delete session.costBasis;
  const legacy = await read();
  assert.equal(legacy.本场消耗分, 4500);
  assert.equal(legacy.本场实单数, 5);
  assert.ok(Object.keys(expectedPair).every(key => !Object.hasOwn(legacy, key)));
  assert.match(legacy.证据提示.join(' '), /缺少同一核算时段.*无法计算实单成本/u);
});

test('最新消耗和实单均为正且日报齐全时，缺分户实报或核算依据仍不得计算成本', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const state = pairedView();
  const [session] = state.rooms;
  for (const row of state.accounts) Object.assign(row, { costAt: now(), costFen: 98000, stale: false });
  Object.assign(session.costBasis, { spendFen: 4500, unmatchedSpendFen: 0 });
  assert.deepEqual(sharedCostBasis(session, now()), session.costBasis);
  for (const changes of [
    { spendByAccount: undefined, costBasis: null },
    { spendByAccount: undefined, costBasis: undefined },
    { spendByAccount: null },
    { spendByAccount: [] },
    { costBasis: undefined },
    { costBasis: null },
  ]) {
    setSnapshot({ ...state, rooms: [{ ...session, ...changes }] });
    const snapshot = await (await fetch(endpoint('/api/state'))).json();
    const [received] = snapshot.rooms;
    assert.equal(sharedCostBasis(received, now()), null);
    assert.equal(costBasisEvidence(received, now()), null);
    const prompt = JSON.parse(buildAnalysis(snapshot, { ...body, accountIds: session.accountIds }, now()).input);
    assert.equal(prompt.本场消耗分, 4500);
    assert.equal(prompt.本场实单数, 5);
    assert.ok(Object.keys(expectedPair).every(key => !Object.hasOwn(prompt, key)));
    assert.match(prompt.证据提示.join(' '), /缺少同一核算时段.*无法计算实单成本/u);
  }
});

test('核算拒绝多余字段、不安全金额、矛盾时序、过期或不完整的全户官方采样，即使各户日报齐全', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  const original = pairedView();
  for (const row of original.accounts) Object.assign(row, { costAt: now(), costFen: 98000, stale: false });
  const input = { ...body, accountIds: original.rooms[0].accountIds };
  const read = async state => {
    setSnapshot(state);
    return (await fetch(endpoint('/api/state'))).json();
  };
  const [baseline] = (await read(original)).rooms;
  assert.deepEqual(costBasisEvidence(baseline, now()), expectedPair);
  for (const at of [null, String(now()), now() - 1001, Number.MAX_SAFE_INTEGER, NaN]) {
    assert.equal(validatedCostBasis(baseline, at), null);
  }
  const cases = [
    ['未配对', session => { session.costBasis = null; }],
    ['未说明实单范围', session => { delete session.orderScope; }],
    ['未说明消耗范围', session => { delete session.spendScope; }],
    ['未确认消耗覆盖', session => { delete session.spendCoverage; }],
    ['消耗覆盖不完整', session => { session.spendCoverage = 'incomplete'; }],
    ['消耗覆盖未知', session => { session.spendCoverage = 'unknown'; }],
    ['核算对象包装为数组', (session, basis) => { session.costBasis = [basis]; }],
    ['核算对象包装为字符串', (session, basis) => { session.costBasis = JSON.stringify(basis); }],
    ['分户实报夹带空行', (_, __, rows) => { rows[1] = null; }],
    ['分户编号夹带控制字符', (_, __, rows) => { rows[2].accountId += '\u0000'; }],
    ['抖音号夹带无效代理码元', session => { session.awemeId += '\ud800'; }],
    ['多余字段', (_, basis) => { basis.roomId = fullId(91); }],
    ['缺少关键字段', (_, basis) => { delete basis.unmatchedSpendFen; }],
    ['缺少平台身份', session => { session.anchorId = null; }],
    ['混场', session => { session.mixed = true; }],
    ['部分授权', session => { session.partial = true; }],
    ['非有效状态', session => { session.status = 'PREPARING'; }],
    ['在播带下播时间', session => { session.endedAt = now() - 5000; }],
    ['开播前采样', session => { session.startedAt = now() - 95_000; }],
    ['最早采样满五分钟', (_, basis) => { basis.firstAt = now() - 300_000; basis.through = now() - 280_000; }],
    ['采样跨度超一分钟', (_, basis) => { basis.firstAt = basis.through - 60_001; }],
    ['核算窗口倒置', (_, basis) => { basis.firstAt = basis.through + 1; }],
    ['晚于实单', (session, basis) => { basis.through = session.ordersAt + 1; }],
    ['晚于直播观测', session => { session.observedAt = now() - 81_000; }],
    ['实单来自未来', session => { session.ordersAt = now() + 1; }],
    ['实单过期', session => { session.ordersAt = now() - 600_000; }],
    ['核算实单回退', (session, basis) => { session.orderCount = basis.orderCount - 1; }],
    ['订单同截止点数量矛盾', (session, basis) => { session.ordersAt = basis.through; }],
    ['空时段有实单', (session, basis) => { session.startedAt = basis.firstAt = basis.through; }],
    ['金额不符', (_, basis) => { basis.unmatchedSpendFen--; }],
    ['核算金额越界', (session, basis) => { basis.spendFen = session.sessionSpendFen + 1; basis.unmatchedSpendFen = -1; }],
    ['官方采样缺户', (_, __, rows) => { rows.pop(); }],
    ['官方采样重复', (_, __, rows) => { rows[0].accountId = rows[1].accountId; }],
    ['关联户变化', (session) => { session.accountIds[3] = unrelatedId; }],
    ['官方采样多余身份', (_, __, rows) => { rows[1].roomId = fullId(76); }],
    ['官方采样已回退', (_, basis, rows) => { rows.forEach(row => { row.at = basis.through - 1; }); }],
    ['官方采样合计矛盾', (_, __, rows) => { rows[0].fen--; }],
    ['官方采样晚于本场', (session, _, rows) => { rows[0].at = session.observedAt + 1; }],
    ['最新采样跨度过大', (_, __, rows) => { rows[2].at = rows[0].at - 60_001; }],
    ['截止后无新采样却增加消耗', (session, basis, rows) => {
      session.ordersAt = now(); basis.firstAt = rows[3].at; basis.through = rows[0].at;
    }],
    ['不安全合计', (session, _, rows) => { rows[1].fen = Number.MAX_SAFE_INTEGER; session.sessionSpendFen += rows[1].fen; }],
  ];
  for (const field of Object.keys(baseline.costBasis)) {
    for (const value of [-1, 0.5, '4', null, Number.MAX_SAFE_INTEGER + 1]) {
      cases.push([field + ' 值无效', (_, basis) => { basis[field] = value; }]);
    }
  }
  for (const [reason, change] of cases) {
    const state = structuredClone(original);
    const [session] = state.rooms;
    change(session, session.costBasis, session.spendByAccount);
    const snapshot = await read(state);
    const [received] = snapshot.rooms;
    assert.equal(validatedCostBasis(received, now()), null, reason);
    assert.equal(costBasisEvidence(received, now()), null, reason);
    const prompt = JSON.parse(buildAnalysis(snapshot, { ...input, accountIds: received.accountIds }, now()).input);
    assert.ok(Object.keys(expectedPair).every(key => !Object.hasOwn(prompt, key)), reason);
  }
});

test('跨场、归属不明、禁用订单和授权目录过期时不向分析服务提供核算段', async t => {
  const { endpoint, body, setSnapshot } = await fixture(t);
  for (const change of [
    state => { state.rooms.push({ ...state.rooms[0], roomId: fullId(80) }); },
    state => { state.accounts[0].awemes[0].awemeId = '其他抖音号'; },
    state => { state.accounts[1].awemes.push({ awemeId }); },
    state => { state.accounts[0].awemes[0].accountId = unrelatedId; },
    state => { state.health.ordersEnabled = false; },
    state => { state.health.directoryAt = now() - 300_000; },
    state => { state.asOf -= 2000; },
  ]) {
    const state = pairedView();
    change(state);
    setSnapshot(state);
    const data = await (await fetch(endpoint('/api/state'))).json();
    const prompt = JSON.parse(buildAnalysis(data, { ...body, accountIds: data.rooms[0].accountIds }, now()).input);
    assert.ok(Object.keys(expectedPair).every(key => !Object.hasOwn(prompt, key)), String(change));
    assert.match(prompt.证据提示.join(' '), /无法计算实单成本/u);
  }
});

test('按户读取和分析返回时重新核对核算时段、分户消耗与授权，发现回退不继续使用结果', async t => {
  const service = await scopedAnalysis(t, pairedView());
  const ids = service.state.rooms[0].accountIds;
  for (const change of [
    state => { state.rooms[0].costBasis = null; },
    state => { state.rooms[0].costBasis.through--; },
    state => { state.rooms[0].ordersAt--; },
    state => { state.rooms[0].spendByAccount[1].at--; },
    state => { state.rooms[0].spendByAccount[0].fen--; state.rooms[0].spendByAccount[2].fen++; },
    state => { state.accounts[1].awemes = []; },
    state => { state.health.ordersEnabled = false; },
  ]) {
    service.detailState = pairedView();
    change(service.detailState);
    const rejected = await service.submit(ids);
    assert.equal(rejected.status, 409, String(change));
    assert.match((await rejected.json()).error, /核算依据已失效或观测回退/u);
  }
  assert.deepEqual(service.prompts, []);
  service.detailState = pairedView();
  service.detailState.rooms[0].spendByAccount.reverse();
  service.afterSubmit = pairedView();
  service.afterSubmit.rooms[0].costBasis.orderCount--;
  const stale = await service.submit(ids);
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await stale.text(), /已核对所选广告户/u);
  assert.equal(service.prompts.length, 1);
  assert.deepEqual(service.scopes.slice(-3), ['summary', accountId, 'summary']);
});

test('提交分析先读概要，只请求已选且可用的明细，返回后仅用概要核实，保留官方本场消耗', async t => {
  const state = withMissingReport();
  const service = await scopedAnalysis(t, state);
  assert.equal((await service.submit([unrelatedId])).status, 403);
  assert.deepEqual(service.scopes, ['summary']);
  assert.deepEqual(service.prompts, []);
  const response = await service.submit([accountId, otherId]);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.references.map(row => row.accountId), [accountId, accountId, accountId]);
  assert.deepEqual(service.scopes, ['summary', 'summary', accountId, 'summary']);
  assert.equal(service.prompts.length, 1);
  const [request] = service.prompts;
  assert.equal(request.本场消耗分, 4500);
  assert.equal(request.本场实单数, 5);
  assert.equal(request.当日广告明细.length, 1);
  assert.equal(request.当日广告明细[0].智擎项目[0].当日消耗分, 3200);
  assert.match(result.text, /部分广告明细缺失/u);
  assert.doesNotMatch(result.text, /本场消耗缺失/u);
});

test('按户取数途中换场、中途撤权或模型回复前撤权均丢弃结果', async t => {
  const service = await scopedAnalysis(t, withMissingReport());
  const submit = () => service.submit([accountId, otherId]);
  service.detailState = withMissingReport();
  service.detailState.rooms[0].startedAt += 1000;
  assert.equal((await submit()).status, 409);
  service.detailState = withMissingReport();
  service.detailState.accounts.splice(1, 1);
  assert.equal((await submit()).status, 403);
  assert.deepEqual(service.scopes, ['summary', accountId, 'summary', accountId]);
  assert.deepEqual(service.prompts, []);
  service.detailState = null;
  service.afterSubmit = withMissingReport();
  service.afterSubmit.rooms[0].accountIds.pop();
  const result = await submit();
  assert.equal(result.status, 403);
  assert.doesNotMatch(await result.text(), /已核对所选广告户/u);
  assert.deepEqual(service.scopes.slice(-3), ['summary', accountId, 'summary']);
  assert.equal(service.prompts.length, 1);
});

function manyAccounts(count) {
  const accounts = Array.from({ length: count }, (_, i) => {
    const id = fullId(200 + i);
    const standard = [{ ...detail.standard[0], id, projectId: id, spendFen: i }];
    return { ...account(fullId(100 + i), { partial: false, standard, marketing: [], tasks: [], materials: [] }), costFen: 1000 + i };
  });
  return { ...view, accounts, rooms: [{ ...room, accountIds: accounts.map(row => row.accountId) }] };
}

test('多户分析按当日消耗顺序串行读取，限 12 户并明示遗漏，未读取户不生成引用', async t => {
  const state = manyAccounts(15);
  const service = await scopedAnalysis(t, state);
  const ids = state.rooms[0].accountIds;
  const result = await (await service.submit(ids)).json();
  assert.deepEqual(service.scopes, ['summary', ...ids.slice(3).reverse(), 'summary']);
  assert.equal(service.peak, 1);
  assert.deepEqual(result.references.map(row => row.accountId), ids.slice(3));
  assert.match(result.text, /最多按户读取 12 户明细/u);
  assert.match(service.prompts[0].证据提示.join(' '), /最多按户读取 12 户明细/u);
  assert.equal(service.prompts[0].当日广告明细.length, 12);
});

test('按户明细共用 16 MiB 限额，定长和分块响应均保留已核实部分并向用户和模型标明缺口', { timeout: 20_000 }, async t => {
  for (const chunked of [false, true]) {
    const state = manyAccounts(3);
    const service = await scopedAnalysis(t, state);
    service.chunked = chunked;
    service.padding = 'x'.repeat(8 * 1024 * 1024);
    const ids = state.rooms[0].accountIds;
    const result = await (await service.submit(ids)).json();
    assert.deepEqual(service.scopes, ['summary', ids[2], ids[1], 'summary']);
    assert.deepEqual(result.references.map(row => row.accountId), [ids[2]]);
    assert.match(result.text, /16 MiB 上限/u);
    assert.equal(service.prompts.length, 1);
    assert.match(service.prompts[0].证据提示.join(' '), /16 MiB 上限/u);
    assert.equal(service.prompts[0].当日广告明细.length, 1);
  }
});

test('本机第 33 个请求按最早可用时间排队，重复请求按自身到期时间计算，真实上游 429 不附重试提示', { timeout: 15_000 }, async t => {
  const state = manyAccounts(1);
  const service = await scopedAnalysis(t, state);
  let at = now();
  const lifetime = new AbortController();
  const chat = createChatGPT({ directory: service.directory, now: () => at, fetch: service.chatFetch });
  const gate = createAnalysisGate({ db: openPrivateDb(service.directory, 'analysis.sqlite'),
    now: () => at, lifetime: lifetime.signal });
  t.after(async () => { lifetime.abort(); await gate.close(); chat.close(); });
  const accountIds = state.rooms[0].accountIds;
  const submit = goal => gate.run({ roomId, model, accountIds, goal }, async (input, signal, markSubmitted) => {
    const evidence = buildAnalysis(state, input, at);
    markSubmitted();
    return requestAnalysis(chat, model, evidence, signal);
  });
  for (let i = 0; i < 32; i++) {
    const result = await submit(i < 3 ? '手工分析' + i : '只读分析' + i);
    assert.match(result.text, /已核对所选广告户/u);
    at += 1000;
  }
  assert.throws(() => submit('只读分析32'), {
    status: 429, localRetryMs: 28_000, message: '本机分析提交过于频繁，请稍后再试',
  });
  assert.throws(() => submit('只读分析31'), {
    status: 429, localRetryMs: 59_000, message: '相同分析近期已提交，请间隔一分钟后再试',
  });
  const quota = await service.submit(accountIds);
  assert.equal(quota.status, 429);
  assert.deepEqual(await quota.json(), { error: '本机分析提交过于频繁，请稍后再试' });
  at += 27_999;
  assert.throws(() => submit('只读分析32'), { status: 429, localRetryMs: 1 });
  assert.equal(service.prompts.length, 32);
  at++;
  service.limited = true;
  await assert.rejects(submit('只读分析32'), error => error.status === 429 && !Object.hasOwn(error, 'localRetryMs'));
  assert.equal(service.prompts.length, 33);
  assert.throws(() => submit('只读分析32'), { status: 429, localRetryMs: 60_000 });
  assert.equal(service.prompts.length, 33);
});
