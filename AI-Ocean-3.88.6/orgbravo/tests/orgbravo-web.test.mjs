import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {monitoredAwemes, readAwemeWatch, saveAwemeWatch} from '../src/orgbravo/aweme-watch.mjs';
import {deviceScope} from '../src/orgbravo/client-config.mjs';
import {createDecisionLog} from '../src/orgbravo/decisions.mjs';
import {preflightManaged} from '../src/orgbravo/client-center.mjs';
import {createDeskOperations, withInspection} from '../src/orgbravo/desk-ops.mjs';
import {createOperationObservations} from '../src/orgbravo/operations-observation.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {inspectManaged, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {createRoomModes} from '../src/orgbravo/room-modes.mjs';
import {createSafety} from '../src/orgbravo/safety.mjs';
import {createPersonal} from '../src/orgbravo/personal.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }
const options = {skip: !chromium && '设置 PLAYWRIGHT_PATH 运行浏览器集成验收', timeout: 45_000};

let browser;
test.before(async () => {
  if (!chromium) return;
  browser = await chromium.launch({channel: 'chrome', headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
});
test.after(async () => browser?.close());


const at = Date.parse('2026-12-12T00:38:20+08:00');
const ids = {
  a: '90071992547409930001', b: '90071992547409930002', c: '90071992547409930003',
  living: '80000000000000040007', ended: '80000000000000040008', paused: '80000000000000040009',
  anchor: '80000000000000040010', otherAnchor: '80000000000000040011',
  project: '80000000000000040012', parent: '80000000000000040013', unit: '80000000000000040014',
  task: '80000000000000040015', areaTask: '80000000000000040016', material: '80000000000000040017',
  material2: '80000000000000040018', city: '80000000000000040019',
};
const aweme = 'sample_a2026';
const metrics = {spendFen: 1540, shows: 2000, clicks: 19, paid: 0};
const project = {
  id: ids.project, projectId: ids.project, name: '示例甲智擎项目', awemeId: aweme, enabled: true,
  status: 'PROJECT_STATUS_ENABLE', budgetFen: 50000, bidFen: 2100, ...metrics,
};
const unit = {
  id: ids.unit, projectId: ids.parent, name: '示例甲标准单元', awemeId: aweme, enabled: true, parentEnabled: false,
  status: 'PROMOTION_STATUS_ENABLE', budgetFen: 9050, bidFen: 0, ...metrics,
};
const task = {
  id: ids.task, projectId: ids.project, name: '年龄溢价', enabled: false, status: 'TERMINAL', reasons: ['DISABLE_BY_QUOTA'],
  rate: 20.5, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 24150, bidFen: 2450,
  audience: {type: 'AGE', ages: ['AGE_25_34', 'AGE_55_ABOVE']}, ...metrics, spendFen: 89999,
};
const accounts = [
  {accountId: ids.a, name: '示例甲 · 一号广告户', awemes: [{awemeId: aweme, name: '示例甲'}], costFen: 897654,
    costAt: at - 1000, detailAt: at - 3000, stale: false, detail: {standard: [project], marketing: [unit], tasks: [task,
      {...task, id: ids.areaTask, name: '地域溢价', enabled: null, reasons: null, spendFen: null,
        audience: {type: 'DISTRICT', district: '某地', cities: [ids.city], geolocations: ['精确位置夹具']}}],
    materials: [{id: ids.material, edition: 'standard', projectId: ids.project, adId: ids.project, ...metrics},
      {id: ids.material2, edition: 'marketing', projectId: ids.parent, adId: ids.unit, ...metrics}], partial: false}},
  {accountId: ids.b, name: '示例甲 · 二号广告户', awemes: [{awemeId: aweme, name: '示例甲'}], costFen: null,
    costAt: null, detailAt: at - 180_000, stale: true,
    detail: {standard: [], marketing: [], tasks: [], materials: [], partial: true}},
  {accountId: ids.c, name: '示例乙 · 一号广告户', awemes: [{awemeId: 'sample_b13', name: '示例乙'}],
    costFen: 0, costAt: at, detailAt: null, detail: null, stale: true},
];
const live = {
  spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
  roomId: ids.living, anchorId: ids.anchor, name: '示例甲', awemeId: aweme, status: 'LIVING',
  startedAt: Date.parse('2026-12-11T23:54:00+08:00'), endedAt: null,
  accountIds: [ids.a, ids.b], observedAt: at - 2000, orderCount: 4, ordersAt: at - 7 * 60_000,
  sessionSpendFen: 12345, partial: false,
};
const ended = {...live, roomId: ids.ended, status: 'END', accountIds: [ids.a],
  startedAt: Date.parse('2026-12-11T20:00:00+08:00'), endedAt: Date.parse('2026-12-11T21:00:00+08:00'),
  orderCount: 0, sessionSpendFen: 0};
const paused = {...live, roomId: ids.paused, anchorId: ids.otherAnchor, name: '示例乙', awemeId: 'sample_b13',
  status: 'PAUSE', accountIds: [ids.c], startedAt: at - 60_000, orderCount: 2, sessionSpendFen: 1000, partial: true};
const reportedPaused = {...paused, spendByAccount: [{accountId: ids.c, fen: 1000, at: paused.observedAt}]};
const reportedLive = {...live, spendByAccount: [
  {accountId: ids.a, fen: 10_000, at: live.observedAt}, {accountId: ids.b, fen: 2345, at: live.observedAt},
]};
const health = {directoryReady: true, directoryAt: at - 6000, ordersEnabled: true, throttled: false,
  spi: {configuredTasks: 2, pending: 0, retrying: 1, lastReceivedAt: at - 500, lastCompletedAt: null, closed: false}};
const resources = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']],
  ['/creation.js', ['creation.js', 'text/javascript']], ['/creation.css', ['creation.css', 'text/css']],
  ['/archive.js', ['archive.js', 'text/javascript']], ['/archive.css', ['archive.css', 'text/css']],
  ['/strategy.js', ['strategy.js', 'text/javascript']], ['/strategy.css', ['strategy.css', 'text/css']],
  ['/directory-coverage.mjs', ['../directory-coverage.mjs', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']], ['/desk.js', ['desk.js', 'text/javascript']], ['/desk.css', ['desk.css', 'text/css']],
  ['/insights.js', ['insights.js', 'text/javascript']], ['/insights.css', ['insights.css', 'text/css']]]);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function localOperations({db, directory, origin, get, set, demo, extraAccounts, connection, whole}) {
  const startedAt = Date.now() - 120_000;
  const serverNow = () => Date.now() + (get('serverAhead') ?? 0);
  const record = (key, body) => db.prepare('INSERT INTO event VALUES(?,?)').run(key, JSON.stringify(body));
  const grants = () => get('grants');
  const ratio = {...task, budgetFen: 70000, budgetMode: 'BUDGET_MODE_SET', status: 'ADJUSTING', reasons: [], enabled: true, settingType: 'RATIO',
    rate: 20, cpaBidRate: 20, deepBidRate: null, cpaRateOnly: true, spendFen: 254, bidFen: 45000};
  const initial = {partial: false, standard: [{...project, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 90000, bidFen: 37500}], marketing: [{...unit, status: 'PROMOTION_STATUS_DISABLE', enabled: false, bidField: 'bid', pricing: 'PRICING_CPC', bidFen: 1001}],
    tasks: [ratio, {...ratio, id: ids.areaTask, name: '地域溢价', settingType: 'ABSOLUTE', cpaRateOnly: false}], materials: []};
  const other = {...initial, standard: [{...project, awemeId: 'sample_b13'}], tasks: [], marketing: []};
  set('grants', whole ? [ids.a, ids.b, ids.c] : [ids.a, ids.b]);
  if (whole) {
    set('room', pairedRoom(Date.now(), 12345, 4));
  }
  set('connected', true);
  set('detail', initial);
  const extras = Array.from({length: extraAccounts}, (_, index) => ({
    accountId: String(8800000000000000000n + BigInt(index)), name: '同名合成广告户',
    awemes: index === 1 ? [{awemeId: 'offline_anchor', name: '未开播昵称', anchorName: '主播丙'}] : [], stale: true,
    detail: null, costFen: null, detailAt: null, costAt: null,
  }));
  function state(scope) {
    const now = get('snapshotAt') ?? serverNow();
    const room = {...live, startedAt, anchorName: '主播甲', accountIds: [ids.a, ids.c], observedAt: now, ordersAt: now,
      ...get('room')};
    const next = {...room, roomId: ids.paused, anchorId: ids.otherAnchor, anchorName: '主播乙', awemeId: 'sample_b13',
      accountIds: [ids.b], spendByAccount: [], trend: [], ...get('secondRoom')};
    if (room.liveByAccount === undefined && room.spendByAccount === undefined) {
      room.liveByAccount = room.accountIds.map(accountId => ({accountId, at: room.observedAt}));
    }
    const entries = [ids.a, ids.c, ids.b].map(id => {
      const detail = id === ids.b ? other : get('detail');
      return {accountId: id, name: '同名合成广告户', costFen: 18000, costAt: now, detailAt: now, stale: false,
        awemes: [{name: '示例甲', anchorName: id === ids.b ? next.anchorName : room.anchorName, awemeId: id === ids.b ? 'sample_b13' : aweme}],
        detail: id === scope || scope === undefined ? detail : null, detailOmitted: scope !== undefined && id !== scope, detailPartial: detail.partial,
        ...(id === ids.a && get('account')), ...(id === ids.c && get('otherAccount'))};
    });
    const reports = get('extraReports');
    const additional = reports ? extras.map((row, index) => ({...row, ...reports[index]})) : extras;
    return {company: 'orgbravo', version: '2.0', asOf: now, health: {...health, directoryAt: now, managedAccountIds: grants(), ...get('health')},
      accounts: [...entries, ...additional], rooms: [room, next], controlAccountIds: grants(), watch: [], demo};
  }
  if (demo) return {state, close: async () => {}};
  const options = {
    db, now: serverNow, snapshot: (_device, _ids, scope) => state(scope), controlIdsFor: grants,
    refresh: (_device, _ids, selected) => record('refresh', selected),
    readDetail: async id => {
      record('read', {id});
      return get('detail');
    },
    write: async ({signal, ...input}) => {
      signal.throwIfAborted();
      record('write', input);
      const data = get('detail');
      const row = (input.edition === 'task' ? data.tasks : data.marketing).find(row => row.id === input.id);
      if (input.layer === 'project') row.parentEnabled = input.enabled;
      else if (Object.hasOwn(input, 'rate')) {
        row.rate = row.cpaBidRate = input.rate;
        row.bidFen = data.standard.find(item => item.id === row.projectId).bidFen * (100 + input.rate) / 100;
      } else {
        row.enabled = input.enabled;
        if (input.edition === 'task') row.reasons = [input.enabled ? 'ENABLE' : 'DISABLE'];
      }
      set(get('deferred') ? 'submitted' : 'detail', data);
      return {ok: true};
    },
  };
  const safety = whole && createSafety({...options, scopeFor: operatorId => ({operatorId, accountIds: [ids.a, ids.b, ids.c],
    controlAccountIds: grants(), managedAccountIds: grants(), adminAccountIds: [], stopLossAccountIds: [], requiresPolicy: true})});
  const center = createOperations({...options, ...(whole && {safety})});
  const observations = createOperationObservations(db);
  const lifecycle = new AbortController();
  const decisionScope = createHmac('sha256', randomBytes(32)).update(JSON.stringify(['orgbravo', '2.0', 'decisions', origin])).digest('hex');
  let decisionDb, decisions;
  function decisionLog() {
    decisionDb ??= new DatabaseSync(join(directory, 'decisions.sqlite'));
    decisions ??= createDecisionLog({db: decisionDb, scope: decisionScope, now: serverNow});
    return decisions;
  }
  function closeDecisions() {
    decisionDb?.close();
    decisions = decisionDb = null;
  }
  const deskOptions = {now: serverNow, profileId: null, lifetime: lifecycle.signal,
    preflight: (accountId, previous, signal) => preflightManaged(connection, accountId, previous, serverNow, signal),
    recordDecision: event => decisionLog().record(event),
    readState: async scope => state(scope),
    send: async body => {
      record('center', body);
      if (body.action === 'workspace') {
        assert.equal(body.domain, 'safety');
        return {ok: true, data: await safety.dispatch('local-test', body.request)};
      }
      return center.dispatch('local-test', body);
    },
    chat: async ({model, input}) => {
      const evidence = JSON.parse(input);
      record('analysis', {model, evidence});
      if (evidence.广告户) return {text: JSON.stringify(get('decision') ?? {action: 'hold'})};
      if (evidence.当日授权对象[0]?.允许单次调幅) {
        assert.equal(evidence.当日授权对象.length, 1);
        return {text: JSON.stringify({action: 'adjust', index: 1})};
      }
      const index = evidence.当日授权对象.findIndex(item => item.类型 === '定向溢价任务' && item.允许暂停);
      return {text: JSON.stringify(index < 0 ? {action: 'hold'} : {action: 'pause', index: index + 1})};
    },
  };
  let desk = createDeskOperations(deskOptions);
  let personal;
  const modes = createRoomModes({now: serverNow, readState: deskOptions.readState,
    services: () => ({desk, personal}), lifetime: lifecycle.signal});
  async function dispatch(path, body, caller) {
    if (path === '/api/decisions') {
      assert.deepEqual(Object.keys(body), ['roomId']);
      return decisionLog().read(state('summary'), body.roomId);
    }
    if (path === '/api/personal') {
      personal ??= createPersonal({db, now: serverNow, scope: 'orgbravo-local-synthetic', lifetime: lifecycle.signal,
        readState: async scope => state(scope), submitAnalysis: async () => assert.fail('未授权定期分析')});
      return personal.dispatch(body, lifecycle.signal);
    }
    if (path === '/api/modes') return modes.request(body, caller);
    if (path === '/api/managed') return modes.dispatch('managed', body, AbortSignal.any([caller, lifecycle.signal]),
      signal => desk.managed(body, signal));
    if (body.action === 'confirm') {
      const row = db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(body.requestId);
      assert.ok(['marketing', 'task'].includes(JSON.parse(row.plan).target.edition));
    }
    return desk.operation(body, lifecycle.signal);
  }
  async function restartDesk() {
    await desk.close();
    closeDecisions();
    desk = createDeskOperations(deskOptions);
  }
  const inspect = (body, prior) => {
    const grant = managedRequest(body);
    const snapshot = state(body.accountId);
    const now = serverNow();
    if (body.targets?.some(target => target.rateLimit?.to > target.rateLimit?.from)) {
      grant.accountIds = [ids.a, ids.c];
      grant.growth = {mode: 'continuous', allowBid: false, allowRate: true, allowEnable: false,
        policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64), expiresAt: now + 60000,
        maxRoomSpendFen: 100000, maxAccountRiskFen: 50000, maxIncreaseFen: 5000,
        maxRoomIncreaseFen: 20000, maxAccountIncreaseFen: 10000};
    }
    return inspectManaged(snapshot, grant, now, prior);
  };
  return {state, observations, dispatch, inspect, now: serverNow, stats: () => desk.stats(), restartDesk, async close() {
    lifecycle.abort();
    await personal?.close();
    await desk.close();
    closeDecisions();
    await center.close();
    if (safety) await safety.close();
  }};
}

async function fixture(t, {width, height, demo, extraRooms, legacy = false, controls, extraAccounts, whole = false}) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-web-'));
  const db = new DatabaseSync(join(directory, 'device.sqlite'));
  db.exec(`CREATE TABLE event(path TEXT, body TEXT NOT NULL);
    CREATE TABLE setting(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const events = path => db.prepare('SELECT body FROM event WHERE path = ? ORDER BY rowid').all(path).map(row => JSON.parse(row.body));
  const set = (name, value) => db.prepare('INSERT OR REPLACE INTO setting(key, value) VALUES(?, ?)').run(name, JSON.stringify(value));
  const get = name => JSON.parse(db.prepare('SELECT value FROM setting WHERE key = ?').get(name)?.value ?? 'null');
  let service;
  const errors = [];
  const external = [];
  const stateReads = [];
  const connection = {token: randomBytes(32).toString('hex')};
  let context, origin, stateGate;
  const respond = (res, status, body) => {
    const lead = get('leadHeader');
    if (status === 200 && lead !== null) res.setHeader('X-Orgbravo-Clock-Lead-Ms', lead);
    return res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(body));
  };
  const reject = (res, status, error) => respond(res, status, {error});
  const modelNames = ['fixture-mini', 'fixture-main'];

  function snapshot(scope) {
    if (service) {
      const data = service.state(scope);
      if (!demo) data.health.desktop ??= service.stats();
      if (!demo && scope !== 'summary') {
        const managed = new Set(get('managedIds') ?? data.controlAccountIds);
        service.observations.attach(data, managed, undefined, service.now());
      }
      return data;
    }
    assert.ok(scope === 'summary' || [ids.a, ids.b, ids.c].includes(scope));
    const revoked = get('revoked');
    const ready = get('directoryReady') !== false;
    const granted = accounts.filter(account => account.accountId !== revoked);
    const summary = account => ({...account, detail: null, detailPartial: account.detail?.partial === true, detailOmitted: account.detail !== null});
    const scoped = granted.map(account => legacy || account.accountId === scope ? account : summary(account));
    const currentRooms = [ended, reportedLive, reportedPaused, ...extraRooms].map(room => ({...room,
      spendByAccount: room.spendByAccount?.filter(row => row.accountId !== revoked),
      accountIds: room.accountIds.filter(id => id !== revoked)})).filter(room => room.accountIds.length);
    return {company: 'orgbravo', version: '2.0', asOf: ready ? at : null,
      accounts: ready ? scoped : [], rooms: ready ? currentRooms : [], watch: [],
      health: {...health, directoryReady: ready}, ...(demo && {demo: true})};
  }

  const watchOptions = data => ({directory, scope: deviceScope(connection, 'aweme-watch'),
    monitoredAwemes: monitoredAwemes(data, get('monitored') ?? undefined)});
  const watch = () => readAwemeWatch(watchOptions(snapshot('summary'))).watchAwemeIds;

  async function respondState(res, scope, data) {
    if (stateGate?.scope === scope && !stateGate.held) {
      stateGate.held = true;
      stateGate.started.resolve();
      await stateGate.finish.promise;
    }
    if (!res.destroyed) return respond(res, 200, data);
  }

  async function inspectPage({accountId, edition, id, projectId, signal, recheck}) {
    await recheck(signal);
    const isolated = await browser.newContext({serviceWorkers: 'block'});
    isolated.on('request', request => { if (!request.url().startsWith(`${origin}/`)) external.push(request.url()); });
    try {
      const sheet = await isolated.newPage();
      await sheet.goto(origin + '/inspection-source');
      const {identity, readings} = await sheet.locator('main').evaluate(node => {
        const numeric = key => {
          const value = node.querySelector('#' + key).valueAsNumber;
          return Number.isFinite(value) ? value : null;
        };
        return {identity: {...node.dataset}, readings: {
          enabled: node.querySelector('input[type=checkbox]')?.checked ?? null,
          rate: numeric('rate'), parentBidFen: numeric('parent'), taskBidFen: numeric('task'),
        }};
      });
      assert.deepEqual(identity, {accountId, edition, id, projectId});
      return readings;
    } finally {
      await isolated.close();
    }
  }

  async function serve(req, res) {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const path = new URL(req.url, origin).pathname;
    if (path.startsWith('/local-center/')) {
      assert.ok(service && !demo && req.headers.authorization === 'Bearer ' + connection.token);
      assert.equal(req.headers.origin, undefined);
      if (path === '/local-center/api/refresh') {
        assert.equal(req.method, 'POST');
        const parts = [];
        for await (const part of req) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        assert.deepEqual(body, {accountIds: [ids.a]});
        db.prepare('INSERT INTO event VALUES(?,?)').run(path, JSON.stringify(body));
        return respond(res, 200, {ok: true});
      }
      assert.equal(path, '/local-center/api/state');
      assert.equal(req.method, 'GET');
      const id = req.headers['x-orgbravo-detail'];
      assert.ok(whole ? [ids.a, ids.b, ids.c].includes(id) : id === ids.a);
      const snapshot = service.state(id);
      const {detailAt} = snapshot.accounts.find(row => row.accountId === id);
      db.prepare('INSERT INTO event VALUES(?,?)').run(path, JSON.stringify({id, detailAt}));
      return respond(res, 200, snapshot);
    }
    if (req.method === 'GET') {
      if (resources.has(path)) {
        const [name, type] = resources.get(path);
        const file = await readFile(new URL(`../src/orgbravo/web/${name}`, import.meta.url));
        return res.writeHead(200, {'Content-Type': `${type}; charset=utf-8`}).end(file);
      }
      if (path === '/favicon.ico') return res.writeHead(204).end();
      if (path === '/inspection-source' && service && !demo) {
        const {accountId, edition, id, enabled, rate, parentBidFen, taskBidFen} = get('inspectionPage');
        db.prepare('INSERT INTO event VALUES(?,?)').run(path, JSON.stringify({accountId, edition, id}));
        const toggle = enabled === null ? '' : `<input type="checkbox" disabled ${enabled ? 'checked' : ''}>`;
        return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(`<!doctype html>
          <main data-account-id="${accountId}" data-edition="${edition}" data-id="${id}" data-project-id="${ids.project}">
          ${toggle}<input type="number" readonly id="rate" value="${rate ?? ''}">
          <input type="number" readonly id="parent" value="${parentBidFen ?? ''}">
          <input type="number" readonly id="task" value="${taskBidFen ?? ''}"></main>`);
      }
      if (path === '/api/state') {
        const scope = req.headers['x-orgbravo-detail'];
        if (whole) res.setHeader('X-Orgbravo-Modes', '1');
        stateReads.push(scope);
        assert.equal(req.headers.authorization, undefined);
        if (get('status')) return reject(res, get('status'), '中心连接测试异常');
        if (get('revoked') === scope) return reject(res, 403, '所选广告户已撤权');
        const data = snapshot(scope);
        if (!legacy) {
          const options = watchOptions(data);
          data.monitoredAwemes = options.monitoredAwemes;
          Object.assign(data, readAwemeWatch(options));
        }
        return respondState(res, scope, data);
      }
      if (path === '/api/gpt') {
        if (get('gptUnavailable')) return reject(res, 503, '本机 GPT 测试暂不可用');
        const connected = !demo && get('connected') === true;
        return respond(res, 200, {connected, pending: !connected && !!get('pendingLogin'), loginId: get('pendingLogin'), models: connected ? modelNames : [], ...(demo && {demo: true}),
          ...(service && !demo && {shared: true})});
      }
      if (path === '/local-login' && !demo) {
        set('connected', true);
        return res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'}).end('合成登录完成');
      }
      return reject(res, 404, '未知测试页面');
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.origin, origin);
    assert.equal(req.headers['sec-fetch-site'], 'same-origin');
    assert.equal(req.headers['x-orgbravo'], '2.0');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers.authorization, undefined);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    db.prepare('INSERT INTO event(path, body) VALUES(?, ?)').run(path, JSON.stringify(body));
    if (service && path === '/api/inspection') {
      assert.equal(demo, false);
      assert.equal(get('health')?.desktop?.inspection, true);
      assert.deepEqual(Object.keys(body).sort(), ['accountId', 'edition', 'id', 'roomId']);
      try {
        const result = await withInspection({body, profileId: '隔离合成页面', now: service.now,
          readState: async scope => service.state(scope), signal: AbortSignal.timeout(60_000)}, inspectPage);
        if (stateGate?.scope === 'inspection' && !stateGate.held) {
          stateGate.held = true;
          stateGate.started.resolve();
          await stateGate.finish.promise;
        }
        if (!res.destroyed) return respond(res, 200, result);
        return;
      } catch (error) {
        if (stateGate?.scope === 'inspection' && !stateGate.held) stateGate.started.reject(error);
        if (error.status) return reject(res, error.status, error.message);
        throw error;
      }
    }
    if (service && ['/api/modes', '/api/operation', '/api/managed', '/api/personal', '/api/decisions'].includes(path)) {
      assert.equal(demo, false);
      const caller = new AbortController();
      res.once('close', () => caller.abort());
      const gate = path === '/api/managed' && body.action === 'start' && !stateGate?.held &&
        ['managed-start', 'managed-reply'].includes(stateGate?.scope) ? stateGate : null;
      const wait = async () => {
        gate.held = true;
        res.once('close', () => gate.closed.resolve());
        gate.started.resolve(body);
        await Promise.race([gate.finish.promise, gate.closed.promise]);
        return res.destroyed;
      };
      try {
        if (gate?.scope === 'managed-start' && await wait()) return;
        const result = await service.dispatch(path, body, caller.signal);
        if (gate?.scope === 'managed-reply' && await wait()) return;
        if (res.destroyed) return;
        return respond(res, 200, result);
      } catch (error) {
        if (error.status) return reject(res, error.status, error.message);
        throw error;
      }
    }
    if (path === '/api/watch') {
      assert.deepEqual(Object.keys(body).sort(), ['awemeIds', 'version']);
      try {
        return respond(res, 200, saveAwemeWatch({...watchOptions(snapshot('summary')), body}));
      } catch (error) {
        if (error.status) return reject(res, error.status, error.message);
        throw error;
      }
    }
    if (path === '/api/refresh') {
      const selected = body.accountIds;
      assert.deepEqual(Object.keys(body), ['accountIds']);
      const allowed = service ? service.state('summary').accounts.map(row => row.accountId) : [ids.a, ids.b, ids.c];
      assert.ok(Array.isArray(selected) && selected.every(id => allowed.includes(id)));
      return respond(res, 200, {ok: true});
    }
    if (path === '/api/control') {
      assert.deepEqual(Object.keys(body).sort(), ['accountId', 'action', 'edition', 'enabled', 'id', 'roomId']);
      assert.equal(body.action, 'preview');
      assert.equal(typeof body.enabled, 'boolean');
      assert.equal(body.roomId, ids.living);
      assert.equal(body.accountId, ids.a);
      const objects = {standard: ids.project, marketing: ids.unit, task: ids.task};
      assert.equal(body.id, objects[body.edition]);
      return respond(res, 200, {ok: true, route: 'api', executable: false, message: '合成预演结果，等待核实父项目开关。'});
    }
    assert.equal(demo, false);
    if (path === '/api/gpt/login') {
      set('pendingLogin', 'demo-login');
      return respond(res, 200, {loginId: 'demo-login', url: `${origin}/local-login`});
    }
    if (path === '/api/gpt/logout') {
      set('connected', false);
      set('pendingLogin', null);
      return respond(res, 200, {ok: true});
    }
    return reject(res, 404, '未知测试操作');
  }

  const server = createServer((req, res) => void serve(req, res).catch(error => {
    errors.push(error.message);
    if (!res.headersSent) reject(res, 500, '测试服务异常');
    else res.destroy();
  }));
  t.after(async () => {
    stateGate?.finish.resolve();
    try {
      await context?.close();
    } finally {
      if (server.listening) {
        const closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await closing;
      }
      if (service) await service.close();
      db.close();
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  });
  await new Promise((resolve, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  connection.url = new URL('/local-center/', origin);
  service = controls && localOperations({db, directory, origin, get, set, demo, extraAccounts, connection, whole});
  context = await browser.newContext({viewport: {width, height}, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block'});
  context.setDefaultTimeout(6000);
  context.on('request', request => { if (!request.url().startsWith(`${origin}/`)) external.push(request.url()); });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /content security policy/iu.test(message.text())) errors.push(message.text());
  });
  await page.goto(origin);
  await page.locator('#connection-label').getByText(demo ? '演示数据已载入' : '中心已连接', {exact: true}).waitFor();
  const hold = scope => {
    stateGate = {scope, held: false, started: Promise.withResolvers(), finish: Promise.withResolvers(), closed: Promise.withResolvers()};
    return stateGate;
  };
  return {context, page, events, set, get, watch, inspect: service?.inspect, stateReads, hold, restartDesk: service?.restartDesk};
}

const card = (page, name) => page.locator('#room-grid').getByRole('button', {name});
const liveCard = page => card(page, /示例甲.*在播/u);
const endedCard = page => card(page, /示例甲.*已下播/u);
const deskCard = (page, id) => page.locator(`#desk-room .room-item[data-room-id="${id}"] > div.room-card`);

async function assertAccountList(page, accountIds) {
  const table = page.locator('#detail-data');
  assert.equal(await table.isVisible(), accountIds.length > 0);
  assert.deepEqual(await table.locator('tbody tr td:first-child .entity-id').allTextContents(), accountIds);
  if (accountIds.length) assert.deepEqual(await table.locator('thead th').allTextContents(), ['广告户', '本场消耗', '版本', '当日累计']);
  else assert.ok(await page.locator('#detail-empty').isVisible());
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
}

async function expandSpend(page) {
  const fold = page.locator('#detail-spend-toggle');
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
}

async function assertOverview(page) {
  await page.locator('#live-overview').getByRole('heading', {name: '直播总览'}).waitFor();
  assert.ok(await page.locator('#live-desk').isHidden());
  assert.ok(await page.locator('#room-insights').isHidden());
  assert.ok(await page.locator('.work-grid').isHidden());
}

async function assertSummary(page, coverage, metrics) {
  assert.equal(await page.locator('#overview-coverage').innerText(), coverage);
  assert.deepEqual(await page.locator('.overview-summary dd').allTextContents(), metrics);
}

async function backToOverview(page) {
  await page.locator('#back-overview').click();
  await assertOverview(page);
}

async function assertDesk(page, id) {
  await deskCard(page, id).waitFor();
  assert.ok(await page.locator('#live-overview').isHidden());
  assert.ok(await page.locator('#live-desk .work-grid').isVisible());
  assert.equal(await page.locator('#desk-room .room-item').count(), 1);
  assert.ok(await page.locator('#desk-room .room-mode-panel').isVisible());
  assert.equal(await page.locator('#desk-switch').inputValue(), id);
}

async function openRoom(page, id) {
  await page.locator(`#room-grid .room-item[data-room-id="${id}"] > button.room-card`).click();
  await assertDesk(page, id);
}

async function switchRoom(page, id) {
  await page.locator('#desk-switch').selectOption(id);
  await assertDesk(page, id);
}

async function deskFixture(t, size) {
  const result = await fixture(t, size);
  await openRoom(result.page, ids.living);
  return result;
}

async function launchGoals(page, price, orders) {
  await page.locator('#desk-room [data-room-mode="managed"]').click();
  const manager = page.locator('#room-goal-dialog');
  await manager.waitFor();
  assert.deepEqual(await manager.locator('input,select,textarea').evaluateAll(nodes => nodes.map(node => node.id)),
    ['room-goal-cost', 'room-goal-orders']);
  await manager.locator('#room-goal-cost').fill(price);
  await manager.locator('#room-goal-orders').fill(orders);
  return {manager, start: action(manager, '确定')};
}

async function startWholeRoom(page) {
  const {manager, start} = await launchGoals(page, '41.07', '12');
  const request = page.waitForRequest(req => req.url().endsWith('/api/managed') && req.postDataJSON().action === 'start');
  const sentAt = performance.now();
  await start.click();
  assert.deepEqual((await request).postDataJSON(), {action: 'start', roomId: ids.living, accountIds: [ids.a, ids.c],
    model: 'fixture-mini', targetCostFen: 4107, targetOrders: 12});
  assert.ok(await start.isDisabled());
  return {manager, start, sentAt};
}

async function openRecords(page) {
  await page.locator('#open-managed').click();
  const manager = page.locator('#managed-dialog');
  await manager.locator('#managed-status:enabled').waitFor();
  assert.equal(await manager.locator('input,select,textarea').count(), 0);
  return manager;
}

function legacyRequest(target) {
  return {action: 'start', accountId: ids.a, roomId: ids.living, model: 'fixture-main', targetCostFen: 4107,
    targetOrders: 12, maxActions: 1, durationMinutes: 30, targets: [target]};
}

const adjust = to => legacyRequest({edition: 'task', id: ids.task, rateLimit: {from: 20, to}});

async function legacyStart(page, input, denied = false) {
  const result = await page.evaluate(async body => {
    const response = await fetch('/api/managed', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
      body: JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  }, input);
  if (denied) {
    assert.equal(result.status, 409);
    assert.match(result.body.error, /单户托管仅支持暂停或下调/u);
    return;
  }
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.sessions[0].state, 'running');
}

test('托管记录只读展示旧版金额授权且可停止，不再提供对象、出价、预算或启停授权入口', options, async t => {
  const {page, events, set, get, inspect} = await deskFixture(t, {...mobile, width: 320});
  const detail = get('detail');
  Object.assign(detail.standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'});
  Object.assign(detail.marketing[0], {budgetMode: 'BUDGET_MODE_TOTAL', bidField: 'bid', bidFen: 1001});
  set('detail', detail);
  for (const to of [1540, 50000, 0, 40012.3, 50001]) {
    const budget = {edition: 'standard', id: ids.project, budgetLimit: {from: 50000, to}};
    assert.throws(() => inspect(legacyRequest(budget)), error => [400, 409].includes(error.status));
  }
  const request = legacyRequest({edition: 'standard', id: ids.project, bidLimit: {from: 37500, to: 37001}});
  await legacyStart(page, request);
  const manager = await openRecords(page);
  await manager.getByText('托管中', {exact: true}).waitFor();
  assert.equal(await manager.getByRole('button', {name: /单次|启动|预算|启停|调幅|出价/u}).count(), 0);
  await fits(manager);
  assert.deepEqual(events('/api/managed').filter(row => row.action === 'start'), [request]);
  await action(manager, '停止托管').click();
  await manager.getByText('已停止', {exact: true}).waitFor();
  assert.deepEqual(events('write'), []);
  assert.deepEqual(events('/api/inspection'), []);
});

test('企业乙托管启动等待本户明细真实刷新超过 20 秒，核验前不申请，页面不额外请求刷新', options, async t => {
  const {page, events, set} = await deskFixture(t, mobile);
  const detailAt = Date.now() - 112_000;
  set('account', {detailAt});
  const sentAt = performance.now();
  const launch = legacyStart(page, legacyRequest({edition: 'marketing', id: ids.unit, enable: false, pause: true}));
  const manager = await openRecords(page);
  await fits(manager);
  await new Promise(resolve => setTimeout(resolve, 20_300));
  assert.ok(performance.now() - sentAt > 20_000);
  assert.ok(Date.now() - detailAt > 120_000);
  assert.deepEqual(events('/local-center/api/refresh'), [{accountIds: [ids.a]}]);
  const waiting = events('/local-center/api/state');
  assert.ok(waiting.length > 1 && waiting.every(row => row.id === ids.a && row.detailAt === detailAt));
  assert.deepEqual(events('/api/refresh'), []);
  assert.deepEqual(events('center'), []);
  assert.deepEqual(events('analysis'), []);
  assert.equal(await manager.getByRole('article').count(), 0);
  set('account', {});
  await launch;
  await action(manager, '刷新状态').click();
  await manager.getByText('托管中', {exact: true}).waitFor();
  assert.ok(await manager.locator('#managed-message').isHidden());
  const updated = events('/local-center/api/state').at(-1);
  assert.equal(updated.id, ids.a);
  assert.ok(updated.detailAt > detailAt && Date.now() - updated.detailAt < 80_000);
  assert.equal(events('center').filter(row => row.action === 'claimManaged').length, 1);
  await action(manager, '停止托管').click();
  await manager.getByText('已停止', {exact: true}).waitFor();
  assert.deepEqual(events('/api/managed').map(row => row.action), ['start', 'status', 'status', 'stop']);
  assert.deepEqual(events('/local-center/api/refresh'), [{accountIds: [ids.a]}]);
  assert.deepEqual(events('/api/refresh'), []);
  assert.deepEqual(events('write'), []);
});

for (const changed of [false, true]) {
  test(changed ? '托管已受理但回执未到时场次变更，返回总览提示待核实且不重复启动' :
    '托管启动回执未到时重载，按本机状态核实且不重复启动', options, async t => {
    const {page, events, set, get, hold} = await deskFixture(t, {...desktop, whole: true});
    const pending = hold('managed-reply');
    const {manager} = await startWholeRoom(page);
    await pending.started.promise;
    const launches = () => events('center').filter(row => row.request?.action === 'startRoom');
    assert.equal(launches().length, 1);
    assert.ok(await manager.locator('#room-goal-cancel').isDisabled());
    const room = get('room');
    if (changed) set('room', {...room, awemeId: 'reassigned'});
    else await page.reload();
    await pending.closed.promise;
    await assertOverview(page);
    assert.ok(await manager.isHidden());
    if (changed) {
      await page.locator('#operation-status').getByText(/原场次已不可用.*启动结果待核实.*避免重复启动/u).waitFor();
      assert.equal(await page.locator('#desk-room').textContent(), '');
      await t.waitFor(() => events('center').some(row => row.request?.action === 'stopRoom'));
      set('room', room);
      await tick(page);
      await assertOverview(page);
    }
    await openRoom(page, ids.living);
    assert.equal(await page.locator('#managed-sessions article').count(), 0);
    const status = page.waitForResponse(reply => reply.url().endsWith('/api/managed') &&
      reply.request().postDataJSON().action === 'status');
    const records = await openRecords(page);
    const {sessions} = await (await status).json();
    const runId = sessions[0]?.runId;
    assert.ok(await records.locator('#managed-message').isHidden());
    if (changed) {
      assert.deepEqual(sessions, []);
      await records.getByText('本机暂无托管记录。').waitFor();
      assert.equal(await action(records, '停止托管').count(), 0);
    } else {
      assert.match(runId, /^[1-9]\d{0,31}$/u);
      await records.getByText('托管中', {exact: true}).waitFor();
      await action(records, '停止托管').click();
      await records.getByText('已停止', {exact: true}).waitFor();
    }
    assert.deepEqual(events('/api/managed').filter(row => row.action !== 'status').map(row => row.action), ['start']);
    assert.deepEqual(events('/api/modes').filter(row => row.action === 'stop'), changed ? [] : [{action: 'stop', roomId: ids.living, runId}]);
    assert.equal(events('center').filter(row => row.request?.action === 'stopRoom').length, 1);
    assert.equal(launches().length, 1);
    assert.deepEqual(events('/local-center/api/refresh'), []);
    assert.deepEqual(events('write'), []);
  });
}

for (const lostConnection of [false, true]) {
  test(lostConnection ? '整场托管申请时中心断线，恢复连接后不重提' :
    '整场托管申请时单户撤权中止等待，切场后不显示原户回执', options, async t => {
    const {page, events, set, hold} = await deskFixture(t, {...desktop, whole: true});
    const pending = hold('managed-start');
    const {manager, start} = await startWholeRoom(page);
    await pending.started.promise;
    if (lostConnection) set('status', 503);
    else set('grants', [ids.a, ids.b]);
    await pending.closed.promise;
    assert.ok(await start.isDisabled());
    if (await manager.isVisible()) await manager.locator('#room-goal-cancel').click();
    if (lostConnection) {
      await page.getByText('中心已断连', {exact: true}).waitFor();
      set('status', null);
      await action(page, '重新连接').click();
      await page.getByText('中心已连接', {exact: true}).waitFor();
    } else {
      assert.ok(await page.locator('#desk-room [data-room-mode="managed"]').isDisabled());
      await switchRoom(page, ids.paused);
    }
    assert.equal(await manager.locator('#room-goal-context').textContent(), '');
    assert.equal(await manager.locator('#room-goal-cost').inputValue(), '');
    const records = await openRecords(page);
    await records.getByText('本机暂无托管记录。', {exact: true}).waitFor();
    assert.equal(await records.getByRole('article').count(), 0);
    assert.deepEqual(events('/api/managed').map(row => row.action), ['start', 'status']);
    assert.deepEqual(events('center'), []);
    assert.deepEqual(events('analysis'), []);
    assert.deepEqual(events('write'), []);
  });
}

test('整场托管启动满 60 秒仍未收到回执时提示核实状态，禁止自动重提', {...options, timeout: 85_000}, async t => {
  const {page, events, hold} = await deskFixture(t, {...desktop, whole: true});
  const pending = hold('managed-start');
  const {manager, start, sentAt} = await startWholeRoom(page);
  await pending.started.promise;
  await manager.getByText(/超时|启动结果待核实/u).waitFor({timeout: 66_000});
  const elapsed = performance.now() - sentAt;
  assert.ok(elapsed >= 60_000 && elapsed < 65_000, String(elapsed));
  await pending.closed.promise;
  assert.ok(await start.isDisabled());
  assert.equal(await manager.locator('input:disabled').count(), 2);
  assert.deepEqual(events('/api/managed').map(row => row.action), ['start']);
  await manager.locator('#room-goal-cancel').click();
  const records = await openRecords(page);
  await records.getByText('本机暂无托管记录。', {exact: true}).waitFor();
  assert.deepEqual(events('/api/managed').map(row => row.action), ['start', 'status']);
  assert.deepEqual(events('center'), []);
  assert.deepEqual(events('write'), []);
});

for (const paired of [false, true]) {
  test(paired ? '整场核算完整且有放量授权时允许调幅，单户旧授权仍不能开启' :
    '旧快照只显示同期成本，旧授权模型不得开启或上调', options, async t => {
    const {page, events, set, get, inspect} = await fixture(t, {...mobile, width: 320});
    set('grants', [ids.a, ids.b, ids.c]);
    const room = pairedRoom(Date.now(), 12345, 4);
    if (!paired) delete room.costBasis;
    set('room', room);
    const detail = get('detail');
    detail.marketing[0].parentEnabled = true;
    set('detail', detail);
    await tick(page);
    await card(page, /主播甲/u).getByText('¥30.86', {exact: true}).waitFor();
    await openRoom(page, ids.living);
    if (paired) assert.ok(inspect(adjust(25)).objects[0].允许单次调幅);
    else assert.throws(() => inspect(adjust(25)), {status: 409});
    assert.ok(inspect(adjust(15)).objects[0].允许单次调幅);
    const request = legacyRequest({edition: 'marketing', id: ids.unit, enable: true, pause: false});
    await legacyStart(page, request, true);
    const manager = await openRecords(page);
    await fits(manager);
    await manager.getByText('本机暂无托管记录。').waitFor();
    assert.deepEqual(events('/api/managed').filter(body => body.action === 'start'), [request]);
    assert.deepEqual(events('analysis'), []);
    assert.deepEqual(events('center').filter(row => ['prepare', 'commit', 'permit'].includes(row.action)), []);
    assert.deepEqual(events('write'), []);
  });
}

test('企业乙托管上调逐户核对消耗和时效，原始整数分超过目标、核算零单或出现新增消耗均阻止申请', options, async t => {
  const {page, events, set, inspect} = await deskFixture(t, desktop);
  const startedAt = Date.now() - 300_000;
  set('grants', [ids.a, ids.b, ids.c]);
  const manager = await openRecords(page);
  await manager.getByText('本机暂无托管记录。').waitFor();
  const now = Date.now();
  const room = {...pairedRoom(now, 12345, 4), startedAt, ordersAt: now};
  const recent = {...room.costBasis, firstAt: now - 3000, through: now - 1000};
  const reports = room.spendByAccount;
  for (const fields of [
    {costBasis: null},
    {spendByAccount: [reports[0]]},
    {spendByAccount: [reports[0], reports[0]]},
    {spendByAccount: [reports[0], {...reports[1], fen: reports[1].fen - 1}]},
    {spendByAccount: [reports[0], {...reports[1], at: now - 120_000}]},
    {costBasis: {...recent, orderCount: 0}},
    {costBasis: {...recent, orderCount: 3}},
    {costBasis: {...recent, spendFen: 12344, unmatchedSpendFen: 1}},
    {costBasis: {...recent, firstAt: now - 120_000, through: now - 119_000}},
    {costBasis: {...recent, through: now + 1}},
    {costBasis: {...recent, spendFen: 12344}},
    {reportRegressed: true},
  ]) {
    set('room', {...room, ...fields});
    assert.throws(() => inspect(adjust(25)), {status: 409}, JSON.stringify(fields));
  }
  set('room', room);
  assert.throws(() => inspect({...adjust(25), targetCostFen: 3086}), {status: 409});
  assert.ok(inspect({...adjust(25), targetCostFen: 3087}).objects[0].允许单次调幅);
  set('grants', [ids.a, ids.b]);
  assert.throws(() => inspect(adjust(25)), /所有|全部关联广告户/u);
  assert.ok(inspect(adjust(15)).objects[0].允许单次调幅);
  assert.equal(await manager.locator('input,select').count(), 0);
  assert.deepEqual(events('/api/managed'), [{action: 'status'}]);
  assert.deepEqual(events('center'), []);
  assert.deepEqual(events('analysis'), []);
  assert.deepEqual(events('write'), []);
});

test('旧版单次上调的采样满 120 秒后失效，核算恢复不自动授权', options, async t => {
  const {page, events, set, inspect} = await deskFixture(t, mobile);
  const startedAt = Date.now() - 300_000;
  set('grants', [ids.a, ids.b, ids.c]);
  const manager = await openRecords(page);
  const now = Date.now(), firstAt = now - 115_000;
  const room = {...pairedRoom(now, 12344, 4), startedAt};
  set('room', {...room, costBasis: {...room.costBasis, firstAt, through: firstAt}});
  const request = {...adjust(25), targetCostFen: 3086};
  assert.ok(inspect(request).objects[0].允许单次调幅);
  await t.waitFor(() => assert.throws(() => inspect(request), {status: 409}), {timeout: 8000});
  assert.ok(Date.now() >= firstAt + 120_000);
  set('room', room);
  assert.ok(inspect(request).objects[0].允许单次调幅);
  await manager.getByText('本机暂无托管记录。').waitFor();
  await fits(manager);
  assert.deepEqual(events('/api/managed'), [{action: 'status'}]);
  assert.deepEqual(events('center'), []);
  assert.deepEqual(events('write'), []);
});

test('企业乙窗口只采纳本机响应头的提前量，校准后核对场次与授权截止，其他窗口和无头旧版独立', options, async t => {
  const {page, context, events, set} = await deskFixture(t, desktop);
  const archive = page.locator('#open-archive');
  const formal = action(page, '正式启停 示例甲智擎项目');
  set('serverAhead', 1986);
  set('health', {leadMs: 5000, clockLeadMs: 5000});
  await tab(page, '智擎项目');
  await action(page, '预演启停 示例甲智擎项目').waitFor();
  assert.equal(await formal.count(), 0);
  assert.ok(await archive.isDisabled());
  set('leadHeader', '1986');
  await tick(page);
  await formal.waitFor();
  assert.ok(await archive.isEnabled());
  const dialog = page.locator('#operation-dialog');
  await formal.click();
  await dialog.getByRole('radio', {name: '暂停'}).check();
  const response = page.waitForResponse(res => res.url().endsWith('/api/operation'));
  await action(dialog, '核对调控').click();
  const ticket = await (await response).json();
  assert.equal(ticket.state, 'prepared');
  assert.equal(ticket.expiresAt - ticket.createdAt, 90_000);
  const expected = new Date(ticket.expiresAt + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  await dialog.getByText(expected, {exact: true}).waitFor();
  assert.ok(await action(dialog, '确认执行').isDisabled());
  await action(dialog, '取消授权').click();
  await dialog.getByText('已取消', {exact: true}).waitFor();
  await closeDialog(dialog);
  await backToOverview(page);
  assert.ok(await action(page, '场次复盘').isEnabled());
  const other = await context.newPage();
  set('leadHeader', null);
  await other.goto(page.url());
  await other.locator('#connection-label').getByText('中心已连接').waitFor();
  assert.ok(await action(other, '场次复盘').isDisabled());
  await other.close();
  assert.deepEqual(events('/api/operation').map(row => row.action), ['prepare', 'cancel']);
  assert.deepEqual(events('/api/archive'), []);
  assert.deepEqual(events('write'), []);
});

test('企业乙时间头仅接收 0 至 5000 的唯一十进制整数，异常时间中止读取，已准备请求不重发', options, async t => {
  const {page, events, set} = await fixture(t, desktop);
  for (const value of ['5001', '-1', '1.5', '1e3', '0001', ['1986', '1986']]) {
    set('leadHeader', value);
    await page.reload();
    await page.locator('#connection-message').getByText(/时间校准异常/u).waitFor();
    assert.ok(await action(page, '场次复盘').isDisabled());
    assert.equal(await action(page, '托管记录').count(), 0);
    assert.ok(await page.locator('#control-tools').evaluate(node => node.hidden));
  }
  set('leadHeader', '0');
  await page.reload();
  await page.locator('#connection-label').getByText('中心已连接').waitFor();
  await openRoom(page, ids.living);
  set('serverAhead', 5000);
  set('leadHeader', '5000');
  await tab(page, '智擎项目');
  await action(page, '正式启停 示例甲智擎项目').click();
  assert.ok(await page.locator('#open-archive').isEnabled());
  const dialog = page.locator('#operation-dialog');
  await dialog.getByRole('radio', {name: '暂停'}).check();
  set('leadHeader', null);
  await action(dialog, '核对调控').click();
  await dialog.getByText(/时间校准异常/u).waitFor();
  assert.equal(await action(dialog, '确认执行').count(), 0);
  assert.equal(await action(dialog, '核对调控').count(), 0);
  set('leadHeader', '5000');
  await closeDialog(dialog);
  await action(page, '调控历史').click();
  const history = page.locator('#history-dialog');
  await history.getByText(new RegExp(events('center')[0].requestId, 'u')).waitFor();
  await action(history, '取消授权').click();
  await history.getByText('已取消', {exact: true}).waitFor();
  assert.deepEqual(events('center').map(row => row.action), ['prepare', 'history', 'cancel']);
  assert.deepEqual(events('write'), []);
});

test('企业乙调控历史按校准时间移除过期授权，不主动调用调控或发送取消请求', options, async t => {
  const {page, events, set} = await deskFixture(t, desktop);
  await tab(page, '智擎项目');
  await action(page, '正式启停 示例甲智擎项目').click();
  const dialog = page.locator('#operation-dialog');
  await dialog.getByRole('radio', {name: '暂停'}).check();
  set('serverAhead', -82_000);
  const response = page.waitForResponse(res => res.url().endsWith('/api/operation'));
  await action(dialog, '核对调控').click();
  const ticket = await (await response).json();
  assert.equal(ticket.state, 'prepared');
  await dialog.getByText('待确认', {exact: true}).waitFor();
  await closeDialog(dialog);
  set('serverAhead', 5000);
  set('leadHeader', '5000');
  await action(page, '调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史 · 全部授权场次', exact: true});
  await history.getByText(new RegExp(ticket.requestId, 'u')).waitFor();
  const account = history.getByLabel('历史广告户');
  assert.ok(await account.isEnabled());
  assert.deepEqual(await account.locator('option').evaluateAll(items => items.map(item => item.value)), [ids.a, ids.b]);
  await action(history, '取消授权').waitFor();
  await history.getByText('已过期', {exact: true}).waitFor();
  const at = Date.now();
  assert.ok(at + 5000 >= ticket.expiresAt && at < ticket.expiresAt);
  assert.doesNotMatch(await history.innerText(), /等待本机确认/u);
  assert.equal(await action(history, '取消授权').count(), 0);
  assert.deepEqual(events('/api/operation').map(row => row.action), ['prepare', 'history']);
  set('serverAhead', 0);
  set('leadHeader', '0');
  await closeDialog(history);
  const reread = page.waitForResponse(res => res.url().endsWith('/api/operation'));
  await action(page, '调控历史').click();
  const [row] = (await (await reread).json()).rows;
  assert.equal(row.requestId, ticket.requestId);
  assert.equal(row.state, 'prepared');
  await history.getByText('已过期', {exact: true}).waitFor();
  assert.ok(Date.now() < ticket.expiresAt);
  assert.equal(await action(history, '取消授权').count(), 0);
  assert.deepEqual(events('/api/operation').map(item => item.action), ['prepare', 'history', 'history']);
  assert.deepEqual(events('write'), []);
});

test('企业乙总览按筛选汇总和刷新，切场与返回保留筛选、焦点，空结果仍能查看全部广告户', options, async t => {
  const {page, events, stateReads} = await fixture(t, {width: 320, height: 720, demo: false, extraRooms: []});
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  await assertOverview(page);
  const grid = page.locator('#room-grid');
  const search = page.getByRole('searchbox', {name: '筛选直播场次'});
  const status = page.getByRole('group', {name: '直播状态'});
  const livingFilter = status.getByRole('button', {name: '开播'});
  const endedFilter = status.getByRole('button', {name: '下播'});
  const open = page.locator('#open-desk');
  const roomIds = () => grid.locator('.room-item').evaluateAll(items => items.map(item => item.dataset.roomId));
  assert.deepEqual(await roomIds(), [ids.living, ids.paused, ids.ended]);
  assert.deepEqual(await grid.locator('.room-entry .tag').allTextContents(), ['只读', '只读', '只读']);
  assert.equal(await grid.locator('.room-mode-panel, input, [data-room-mode], [data-room-create]').count(), 0);
  assert.deepEqual(await page.locator('.overview-summary dt').allTextContents(), ['在播场次', '核算消耗', '核算实单', '实单成本']);
  await assertSummary(page, '当前筛选 3 场 · 可核算 1 场', ['1', '¥0.00', '0', '—']);
  await fits(page.locator('html'));
  await livingFilter.click();
  assert.deepEqual(await roomIds(), [ids.living]);
  await assertSummary(page, '当前筛选 1 场 · 可核算 0 场', ['1', '—', '—', '—']);
  await search.fill('示例甲');
  await open.click();
  await assertDesk(page, ids.living);
  assert.ok(await page.locator('#desk-title').evaluate(node => node === document.activeElement));
  await fits(page.locator('html'));
  await switchRoom(page, ids.ended);
  assert.equal(await page.locator('#room-context').count(), 0);
  await assertAccountList(page, []);
  await backToOverview(page);
  assert.ok(await open.evaluate(node => node === document.activeElement));
  assert.equal(await search.inputValue(), '示例甲');
  assert.equal(await livingFilter.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await roomIds(), [ids.living]);
  await assertSummary(page, '当前筛选 1 场 · 可核算 0 场', ['1', '—', '—', '—']);
  await search.fill('示例乙');
  await endedFilter.click();
  await page.getByText('没有符合筛选条件的场次。').waitFor();
  await assertSummary(page, '当前筛选 0 场 · 可核算 0 场', ['0', '—', '—', '—']);
  assert.ok(await page.locator('#refresh').isDisabled());
  await open.click();
  assert.ok(await page.locator('#live-desk').isVisible());
  assert.equal(await page.locator('#desk-room .room-item').count(), 0);
  assert.equal(await page.locator('#desk-switch').inputValue(), '');
  assert.equal(await page.locator('#all-accounts').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('#room-accounts').isDisabled());
  await assertAccountList(page, [ids.a]);
  assert.equal(await page.locator('#detail-data tbody td.table-num:not(:last-child)').innerText(), '—');
  await backToOverview(page);
  assert.deepEqual(posts, []);
  assert.deepEqual(stateReads, ['summary']);
  await search.clear();
  await tick(page);
  await endedFilter.click();
  await tick(page);
  assert.deepEqual(events('/api/refresh'), [{accountIds: [ids.a]}, {accountIds: [ids.a, ids.b, ids.c]}]);
  assert.deepEqual(posts, ['/api/refresh', '/api/refresh']);
});

test('企业乙正在查看的场次撤权时清空工作台，恢复可见后仍须重新选场', options, async t => {
  const {page, events, set} = await fixture(t, {width: 1280, height: 800, demo: false, extraRooms: []});
  await openRoom(page, ids.paused);
  assert.ok(await page.locator('#analyze').isDisabled());
  await assertAccountList(page, [ids.c]);
  assert.deepEqual(await page.locator('#detail-data tbody td.table-num').allTextContents(), ['¥10.00', '整户 ¥0.00']);
  set('revoked', ids.c);
  await tick(page);
  await assertOverview(page);
  assert.ok(await page.locator('#rooms-title').evaluate(node => document.activeElement === node));
  assert.equal(await card(page, /示例乙/u).count(), 0);
  await liveCard(page).waitFor();
  for (const id of ['desk-room', 'desk-switch', 'detail-data', 'detail-account', 'table-context', 'room-insights']) {
    assert.equal(await page.locator('#' + id).textContent(), '', id);
  }
  assert.equal(await page.locator('#room-goal-cost').inputValue(), '');
  set('revoked', null);
  await tick(page);
  await assertOverview(page);
  await card(page, /示例乙/u).waitFor();
  assert.deepEqual(events('/api/refresh'), [{accountIds: [ids.c]}, {accountIds: [ids.a, ids.b]}]);
  assertReadOnlyInspection(events);
});

test('企业乙桌面场次、精确户号筛选、同号多场去重关注与设备保存', options, async t => {
  const {page, events, watch} = await fixture(t, {width: 1440, height: 900, demo: false, extraRooms: []});
  await assertOverview(page);
  await page.getByText('北京时间 2026-12-12', {exact: true}).waitFor();
  await liveCard(page).getByText('跨日', {exact: true}).waitFor();
  await liveCard(page).getByText('开播 23:54:00', {exact: true}).waitFor();
  await endedCard(page).getByText('下播 21:00:00', {exact: true}).waitFor();
  await liveCard(page).getByText('¥123.45', {exact: true}).waitFor();
  await liveCard(page).getByText('等待同步', {exact: true}).waitFor();
  assert.doesNotMatch(await liveCard(page).innerText(), /¥30\.86/u);
  await endedCard(page).getByText('无实单', {exact: true}).waitFor();
  await endedCard(page).getByText('¥0.00', {exact: true}).waitFor();
  await card(page, /示例乙.*暂停/u).getByText('待核实', {exact: true}).waitFor();
  const layout = await page.evaluate(() => {
    const top = selector => document.querySelector(selector).getBoundingClientRect().top;
    const columns = getComputedStyle(document.querySelector('#room-grid')).gridTemplateColumns.split(' ').filter(value => value !== '0px');
    const stats = [...document.querySelectorAll('#room-grid .room-stats')].map(node => node.getBoundingClientRect().top);
    return {toolbar: ['#all-rooms', '#room-search', '#room-status', '#open-watch'].map(top), columns: columns.length, stats};
  });
  assert.ok(Math.max(...layout.toolbar) - Math.min(...layout.toolbar) <= 4, JSON.stringify(layout.toolbar));
  assert.equal(layout.columns, 3);
  assert.equal(layout.stats.length, 3);
  assert.ok(Math.max(...layout.stats) - Math.min(...layout.stats) <= 1, JSON.stringify(layout.stats));
  const search = page.getByRole('searchbox', {name: '筛选直播场次'});
  await search.fill(ids.b.slice(0, -1));
  await page.getByText('没有符合筛选条件的场次。').waitFor();
  await search.fill(ids.b);
  assert.equal(await page.locator('#room-grid button').count(), 1);
  await search.fill('@SAMPLE_A2026');
  assert.equal(await page.locator('#room-grid button').count(), 2);
  await search.fill('示例乙');
  await card(page, /示例乙.*暂停/u).waitFor();
  assert.equal(await liveCard(page).count(), 0);
  await search.clear();
  const endedFilter = page.getByRole('group', {name: '直播状态'}).getByRole('button', {name: '下播'});
  await endedFilter.click();
  await endedCard(page).waitFor();
  assert.equal(await liveCard(page).count(), 0);
  await endedFilter.click();
  await liveCard(page).click();
  await assertDesk(page, ids.living);
  assert.equal(await deskCard(page, ids.living).locator('.room-metric-value').first().getAttribute('title'), '实单更新 2026-12-12 00:31:20');
  await assertAccountList(page, [ids.a, ids.b]);
  await page.getByRole('button', {name: '全部授权户'}).click();
  await assertAccountList(page, [ids.a]);
  await tab(page, '智擎项目');
  const picker = page.locator('#detail-account');
  assert.deepEqual(await picker.locator('option').allTextContents(), [accounts[0].name, accounts[2].name, accounts[1].name]);
  await picker.selectOption(ids.b);
  await page.locator('#table-context').getByText('消耗缺失', {exact: true}).waitFor();
  await backToOverview(page);
  await page.getByRole('button', {name: '管理关注'}).click();
  const dialog = page.getByRole('dialog', {name: '管理个人关注'});
  assert.equal(await dialog.getByRole('checkbox').count(), 2);
  const first = dialog.getByRole('checkbox', {name: /示例甲.*sample_a2026.*在播/u});
  await first.check();
  await dialog.getByRole('searchbox').fill('sample_b13');
  await dialog.getByRole('button', {name: '选择筛选结果'}).click();
  await dialog.getByText('已选 2 个抖音号', {exact: true}).waitFor();
  await dialog.getByRole('button', {name: '保存关注'}).click();
  await page.getByText('已关注 2 个抖音号。').waitFor();
  assert.deepEqual(watch(), [aweme, paused.awemeId]);
  await page.getByRole('button', {name: '个人关注 3'}).click();
  await card(page, /示例乙.*暂停/u).waitFor();
  await action(page, '管理关注').click();
  await dialog.getByRole('checkbox', {name: /sample_b13/u}).uncheck();
  await action(dialog, '保存关注').click();
  await page.getByText('已关注 1 个抖音号。').waitFor();
  await page.getByRole('button', {name: '个人关注 2'}).click();
  assert.equal(await card(page, /示例乙/u).count(), 0);
  await endedCard(page).waitFor();
  await liveCard(page).waitFor();
  await openRoom(page, ids.living);
  await backToOverview(page);
  assert.equal(await page.locator('#watched-rooms').getAttribute('aria-pressed'), 'true');
  await endedCard(page).waitFor();
  assert.equal(await card(page, /示例乙/u).count(), 0);
  await page.reload();
  await page.getByRole('button', {name: '个人关注 2'}).click();
  await page.getByRole('button', {name: '管理关注'}).click();
  await dialog.getByRole('button', {name: '取消全部关注'}).click();
  await page.getByText('请先添加关注的抖音号。').waitFor();
  assert.deepEqual(events('/api/watch'), [{awemeIds: [aweme, paused.awemeId], version: 0},
    {awemeIds: [aweme], version: 1}, {awemeIds: [], version: 2}]);
  assert.deepEqual(watch(), []);
});

test('个人关注草稿可放弃，监控范围缩小时移除失效项并阻止覆盖保存', options, async t => {
  const {context, page, set, events, watch} = await fixture(t, {width: 390, height: 844, demo: false, extraRooms: []});
  const dialog = page.getByRole('dialog', {name: '管理个人关注'});
  const open = action(page, '管理关注');
  const save = action(dialog, '保存关注');
  await open.click();
  await action(dialog, '选择筛选结果').click();
  await dialog.getByText('已选 2 个抖音号').waitFor();
  await fits(dialog);
  await closeDialog(dialog);
  await open.click();
  assert.equal(await dialog.getByRole('checkbox', {checked: true}).count(), 0);
  await dialog.getByRole('checkbox', {name: /sample_b13/u}).check();
  await context.setOffline(true);
  await page.getByText('中心已断连', {exact: true}).waitFor();
  assert.ok(await save.isDisabled());
  set('monitored', [aweme]);
  await context.setOffline(false);
  await dialog.getByText('关注或监控清单已变化，请关闭后重新打开。').waitFor();
  assert.equal(await dialog.getByRole('checkbox', {name: /sample_b13/u}).count(), 0);
  assert.ok(await save.isDisabled());
  assert.deepEqual(events('/api/watch'), []);
  await closeDialog(dialog);
  assert.equal(await card(page, /示例乙/u).count(), 0);
  assert.equal(await page.locator('#room-grid .room-item').count(), 2);
  await open.click();
  await action(dialog, '选择筛选结果').click();
  await save.click();
  await page.getByText('已关注 1 个抖音号。').waitFor();
  assert.deepEqual(watch(), [aweme]);
  assert.deepEqual(events('/api/watch'), [{awemeIds: [aweme], version: 0}]);
});

test('企业乙两版明细、定向人群、素材和三类启停预演', options, async t => {
  const {page, events} = await deskFixture(t, {width: 1440, height: 900, demo: false, extraRooms: []});
  await page.getByRole('tab', {name: '智擎项目'}).click();
  let table = page.getByRole('table', {name: '智擎项目'});
  await table.getByText(ids.project, {exact: true}).waitFor();
  await table.getByText('¥500.00').waitFor();
  await table.getByText('¥21.00').waitFor();
  const verifyPreview = async (name, direction, route) => {
    await table.getByRole('button', {name: `预演启停 ${name}`}).click();
    const preview = page.getByRole('dialog', {name: '预演启停'});
    await preview.getByRole('radio', {name: direction, exact: true}).check();
    await preview.getByRole('button', {name: '查看预演'}).click();
    await preview.getByText('未执行', {exact: true}).waitFor();
    await preview.getByText(route, {exact: true}).waitFor();
    await preview.getByText('合成预演结果，等待核实父项目开关。').waitFor();
    await preview.getByRole('button', {name: '关闭', exact: true}).click();
  };
  await verifyPreview('示例甲智擎项目', '关闭', 'API');
  await page.getByRole('tab', {name: '智擎项目'}).press('ArrowRight');
  table = page.getByRole('table', {name: '标准版单元'});
  await table.getByText(ids.parent).waitFor();
  await table.getByText(ids.unit).waitFor();
  await table.getByText('开启', {exact: true}).waitFor();
  await table.getByText('关闭', {exact: true}).waitFor();
  await table.getByText('¥0.00', {exact: true}).waitFor();
  await verifyPreview('示例甲标准单元', '开启', 'API');
  assert.equal(await page.getByRole('tab', {name: '定向溢价'}).count(), 0);
  await page.getByRole('tab', {name: '标准版单元'}).press('ArrowLeft');
  table = page.getByRole('table', {name: '智擎项目'});
  const roomReadout = deskCard(page, ids.living).locator('.room-stats');
  await roomReadout.getByText('¥123.45', {exact: true}).waitFor();
  await table.getByText('¥899.99', {exact: true}).waitFor();
  await table.getByText('额度限制关闭').waitFor();
  await table.getByText('20.5%', {exact: true}).first().waitFor();
  await table.getByText(/25–34 岁/u).waitFor();
  await expandSpend(page);
  await table.getByText(new RegExp(ids.city, 'u')).waitFor();
  assert.equal(await table.getByText('精确位置夹具').count(), 0);
  const idLines = await table.getByText(ids.task, {exact: true}).evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  });
  assert.equal(idLines, 1);
  assert.equal(await page.getByLabel('当前广告户').locator('option:checked').textContent(), accounts[0].name);
  assert.equal(await page.locator('#detail-account-id').textContent(), ids.a);
  const overflow = await table.evaluate(node => node.parentElement.scrollWidth > node.parentElement.clientWidth + 1);
  assert.equal(await page.getByText('左右滚动查看其余列').isVisible(), overflow);
  const priorities = await table.locator('[data-task-id="' + ids.task + '"]').evaluate(node => {
    const scroll = node.closest('#detail-data').getBoundingClientRect();
    return [...node.querySelectorAll('.entity-id, .task-metrics .task-field, .task-facts .task-field:first-child')]
      .map(field => [field.querySelector('.muted')?.textContent ?? field.textContent,
        field.getBoundingClientRect().left >= scroll.left && field.getBoundingClientRect().right <= scroll.right]);
  });
  assert.deepEqual(priorities, [[ids.task, true], ['溢价比例', true], ['任务开关', true], ['当日消耗', true], ['出价', true]]);
  await verifyPreview('年龄溢价', '开启', 'API');
  await page.getByRole('tab', {name: '素材'}).click();
  table = page.getByRole('table', {name: '素材'});
  await table.getByText(ids.material, {exact: true}).waitFor();
  await table.getByText(ids.material2, {exact: true}).waitFor();
  await table.getByText('标准版', {exact: true}).waitFor();
  assert.equal(await table.getByRole('button').count(), 0);
  assert.deepEqual(events('/api/control'), [
    {action: 'preview', roomId: ids.living, accountId: ids.a, edition: 'standard', id: ids.project, enabled: false},
    {action: 'preview', roomId: ids.living, accountId: ids.a, edition: 'marketing', id: ids.unit, enabled: true},
    {action: 'preview', roomId: ids.living, accountId: ids.a, edition: 'task', id: ids.task, enabled: true},
  ]);
  await page.getByLabel('当前广告户').selectOption(ids.b);
  await page.getByText('当前批次尚未读取到素材记录。').waitFor();
  await page.getByText('部分明细', {exact: true}).waitFor();
  await page.getByRole('button', {name: /请求刷新/u}).click();
  await page.getByText(/已请求刷新 1 个广告户/u).waitFor();
  assert.deepEqual(events('/api/refresh'), [{accountIds: [ids.b]}]);
});

test('企业乙未附带明细的概要、按户读取、旧响应竞争及撤权处理', options, async t => {
  const {context, page, stateReads, hold, set} = await deskFixture(t, {width: 1300, height: 810, demo: false, extraRooms: []});
  assert.deepEqual(stateReads, ['summary']);
  await assertAccountList(page, [ids.a, ids.b]);
  assert.deepEqual(await page.locator('#detail-data tbody tr').last().locator('td.table-num').allTextContents(), ['¥23.45', '未知']);
  const delayed = hold(ids.a);
  await page.getByRole('tab', {name: '标准版单元'}).click();
  await delayed.started.promise;
  await page.getByText('正在读取此广告户明细…', {exact: true}).waitFor();
  await page.getByLabel('当前广告户').selectOption(ids.b);
  const status = page.locator('#table-context');
  await status.getByText('明细更新 2026-12-12 00:35:20', {exact: true}).waitFor();
  await status.getByText('部分明细', {exact: true}).waitFor();
  assert.equal(await status.getByText('明细待采集').count(), 0);
  await page.getByText('当前批次尚未读取到标准版单元记录。').waitFor();
  delayed.finish.resolve();
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await page.getByText('当前批次尚未读取到智擎项目记录。').waitFor();
  assert.deepEqual(stateReads, ['summary', ids.a, ids.b]);
  assert.equal(await page.getByText(ids.project, {exact: true}).count(), 0);
  const nextSummary = page.waitForResponse(response => response.request().headers()['x-orgbravo-detail'] === 'summary');
  await page.getByRole('tab', {name: '广告户列表'}).click();
  const summary = await nextSummary;
  assert.equal(summary.status(), 200);
  assert.deepEqual(stateReads, ['summary', ids.a, ids.b, 'summary']);
  set('revoked', ids.b);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await assertOverview(page);
  await openRoom(page, ids.living);
  await assertAccountList(page, [ids.a]);
  assert.equal(await page.getByText(ids.b, {exact: true}).count(), 0);
  assert.equal(await page.locator(`#detail-account option[value="${ids.b}"]`).count(), 0);
  assert.deepEqual(stateReads.slice(-2), [ids.b, 'summary']);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await page.getByRole('button', {name: '预演启停 示例甲智擎项目'}).click();
  const preview = page.getByRole('dialog', {name: '预演启停'});
  await preview.getByText(ids.a, {exact: true}).waitFor();
  await context.setOffline(true);
  await page.getByText('中心已断连', {exact: true}).waitFor();
  set('revoked', ids.a);
  await context.setOffline(false);
  await preview.waitFor({state: 'hidden'});
  await assertOverview(page);
  await openRoom(page, ids.living);
  await assertAccountList(page, [ids.b]);
  assert.equal(await page.locator('#preview-context').textContent(), '');
  assert.equal(await page.locator('#preview-object').textContent(), '');
  assert.equal(await page.getByText(ids.a, {exact: true}).count(), 0);
});

test('企业乙本机 GPT 与场次范围、中心断连重连及 SPI 健康', options, async t => {
  const {page, events, set} = await deskFixture(t, {width: 1300, height: 810, demo: false, extraRooms: []});
  await page.getByRole('button', {name: '服务状态'}).click();
  const healthDialog = page.getByRole('dialog', {name: '服务状态'});
  await healthDialog.getByRole('heading', {name: 'SPI 回调'}).waitFor();
  await healthDialog.getByText('配置任务数', {exact: true}).waitFor();
  await healthDialog.getByText('最近接收', {exact: true}).waitFor();
  await healthDialog.getByRole('button', {name: '关闭', exact: true}).click();
  const popupEvent = page.waitForEvent('popup', {timeout: 2500}).catch(() => null);
  await page.getByRole('button', {name: '连接 GPT', exact: true}).click();
  let popup = await popupEvent;
  if (!popup) {
    const fallback = page.waitForEvent('popup');
    await page.getByRole('link', {name: '打开登录页'}).click();
    popup = await fallback;
  }
  await popup.getByText('合成登录完成').waitFor();
  await popup.close();
  await page.locator('#gpt-status').getByText('已连接', {exact: true}).waitFor();
  assert.equal(await page.locator('#gpt-model,#analysis-selected,#goal').count(), 0);
  assert.ok(await page.locator('#analyze').isDisabled());
  await switchRoom(page, ids.ended);
  assert.ok(await page.locator('#analyze').isDisabled());
  await switchRoom(page, ids.living);
  assert.deepEqual(events('/api/analyze'), []);
  assert.deepEqual(events('/api/control'), []);
  set('revoked', ids.c);
  await tick(page);
  set('revoked', null);
  assert.ok(await page.locator('#analysis-references').isHidden());
  await page.getByRole('button', {name: '断开 GPT', exact: true}).click();
  await page.locator('#gpt-status').getByText('未连接', {exact: true}).waitFor();
  assert.deepEqual(events('/api/gpt/login'), [{}]);
  assert.deepEqual(events('/api/gpt/logout'), [{}]);
  set('status', 503);
  await page.getByRole('button', {name: /请求刷新/u}).click();
  await page.getByText('中心已断连', {exact: true}).waitFor();
  await deskCard(page, ids.living).getByText('¥123.45', {exact: true}).waitFor();
  await page.getByText(/当前显示 2026-12-12 00:38:20 的快照/u).waitFor();
  assert.equal(await page.getByRole('button', {name: /请求刷新/u}).isDisabled(), true);
  set('status', null);
  await page.getByRole('button', {name: '重新连接'}).click();
  await page.getByText('中心已重新连接。', {exact: true}).waitFor();
  assert.deepEqual(events('/api/refresh'), [{accountIds: [ids.a, ids.b]}, {accountIds: [ids.a, ids.b]}]);
  set('status', 403);
  await page.getByRole('button', {name: /请求刷新/u}).click();
  await page.getByText('暂无可用场次数据。').waitFor();
  await assertOverview(page);
  assert.equal(await liveCard(page).count(), 0);
  set('status', null);
  set('directoryReady', false);
  await page.getByRole('button', {name: '重新连接'}).click();
  await page.getByText('中心正在核实广告户目录，请稍后重新读取。').waitFor();
  set('directoryReady', true);
  await page.getByRole('button', {name: '重新读取'}).click();
  await liveCard(page).waitFor();
});

test('企业乙窄屏隔离演示、场次滚动和固定明细对象列', options, async t => {
  const extraRooms = Array.from({length: 10}, (_, index) => ({...paused, roomId: `700000000000040020${index}`,
    name: `合成场次 ${index + 1}`, status: 'PREPARING', observedAt: at, startedAt: null, orderCount: null, sessionSpendFen: null}));
  extraRooms[0].anchorName = '主播甲';
  extraRooms[0].name = '乙一';
  extraRooms[1].name = '很长的直播间昵称'.repeat(5);
  const {page, events} = await fixture(t, {width: 390, height: 844, demo: true, extraRooms, legacy: true});
  await page.getByText('离线演示 · 合成数据', {exact: true}).waitFor();
  await assertOverview(page);
  const grid = page.locator('#room-grid');
  const title = grid.getByText('主播甲 · 乙一', {exact: true});
  const longTitle = grid.getByText(extraRooms[1].name, {exact: true});
  for (const [width, height] of [[1580, 728], [1440, 900], [320, 720], [390, 844]]) {
    await page.setViewportSize({width, height});
    assert.ok(await grid.evaluate(node => node.scrollHeight <= node.clientHeight + 1 && getComputedStyle(node).overflowY === 'visible'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight &&
      document.documentElement.scrollWidth <= window.innerWidth));
    assert.ok(await title.evaluate(node => getComputedStyle(node).whiteSpace === 'nowrap' && node.scrollWidth <= node.clientWidth));
    assert.ok(await longTitle.evaluate(node => getComputedStyle(node).textOverflow === 'ellipsis' && node.scrollWidth > node.clientWidth));
    assert.equal(await longTitle.getAttribute('title'), extraRooms[1].name);
  }
  const preparing = card(page, /合成场次 10.*准备中/u);
  await preparing.scrollIntoViewIfNeeded();
  await preparing.focus();
  const top = await page.evaluate(() => window.scrollY);
  assert.ok(top > 0);
  await preparing.press('Enter');
  await assertDesk(page, extraRooms.at(-1).roomId);
  await backToOverview(page);
  assert.ok(await preparing.evaluate(node => document.activeElement === node));
  assert.equal(await page.evaluate(() => window.scrollY), top);
  await page.locator('#room-status').getByRole('button', {name: '开播'}).click();
  assert.deepEqual(await grid.locator('.room-item').evaluateAll(rows => rows.map(row => row.dataset.roomId)), [ids.living]);
  await liveCard(page).press('Enter');
  await assertDesk(page, ids.living);
  await page.getByText('演示已停用 GPT 登录和分析。').waitFor();
  assert.equal(await page.getByRole('button', {name: '连接 GPT', exact: true}).isDisabled(), true);
  assert.ok(await page.locator('#analyze').isDisabled());
  assert.equal(await page.locator('#goal,#gpt-model').count(), 0);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  const preview = page.getByRole('dialog', {name: '预演启停'});
  await page.getByRole('button', {name: '预演启停 示例甲智擎项目'}).click();
  await preview.getByRole('radio', {name: '关闭', exact: true}).check();
  await preview.getByRole('button', {name: '查看预演'}).click();
  await preview.getByText('未执行', {exact: true}).waitFor();
  await preview.getByRole('button', {name: '关闭', exact: true}).click();
  const region = page.getByRole('region', {name: '智擎项目数据'});
  await page.getByText('左右滚动查看其余列').waitFor();
  const leftBefore = (await region.getByText(ids.task, {exact: true}).boundingBox()).x;
  await region.evaluate(node => { node.scrollLeft = 500; });
  const scroll = await region.evaluate(node => node.scrollLeft);
  const leftAfter = (await region.getByText(ids.task, {exact: true}).boundingBox()).x;
  assert.ok(scroll >= 400);
  assert.ok(Math.abs(leftBefore - leftAfter) <= 1, `${leftBefore} → ${leftAfter}`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(events('/api/gpt/login'), []);
  assert.deepEqual(events('/api/gpt/logout'), []);
  assert.deepEqual(events('/api/analyze'), []);
  assert.equal(events('/api/control').length, 1);
});

const desktop = {width: 1440, height: 900, demo: false, controls: true, extraAccounts: 0};
const mobile = {...desktop, width: 390, height: 844};
const tab = (page, name) => page.getByRole('tab', {name}).click();
const action = (region, name) => region.getByRole('button', {name, exact: true});
const closeDialog = dialog => action(dialog, '关闭').click();
const fits = async region => assert.ok(await region.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
const tick = async page => {
  const refresh = page.waitForResponse(response => response.url().endsWith('/api/state'));
  await page.getByRole('button', {name: /请求刷新/u}).click();
  await refresh;
  await page.locator('#refresh:enabled').waitFor();
};

const inspectionHealth = {desktop: {browser: null, prepared: 0, pending: 0, inspection: true}};
function assertReadOnlyInspection(events) {
  for (const key of ['/api/operation', '/api/control', '/api/managed', '/api/decisions', '/api/personal',
    '/api/analyze', 'analysis', 'center', 'write']) assert.deepEqual(events(key), []);
}

test('企业乙页面核对仅按需读取一个已授权项目，确认一次后核对开关，读取权限撤销后清除结果', options, async t => {
  const {page, events, set, hold} = await deskFixture(t, desktop);
  const entry = action(page, '页面核对 示例甲智擎项目');
  const dialog = page.locator('#inspection-dialog');
  const submit = dialog.locator('#inspection-submit');
  const result = dialog.locator('#inspection-result');
  await tab(page, '智擎项目');
  await action(page, '预演启停 示例甲智擎项目').waitFor();
  assert.equal(await entry.count(), 0);
  set('health', inspectionHealth);
  await tick(page);
  await entry.waitFor();
  await tab(page, '标准版单元');
  await action(page, '预演启停 示例甲标准单元').waitFor();
  assert.equal(await page.getByRole('button', {name: /页面核对/u}).count(), 0);
  await tab(page, '智擎项目');
  await page.locator('#detail-account').selectOption(ids.c);
  await entry.waitFor();
  assert.equal(await action(page, '正式启停 示例甲智擎项目').count(), 0);
  const object = {accountId: ids.c, edition: 'standard', id: ids.project};
  set('inspectionPage', {...object, enabled: true});
  await entry.click();
  const content = await dialog.innerText();
  for (const field of [ids.living, ids.c, ids.project, aweme, '单次只读', '不会改变广告', '最长 60 秒']) assert.ok(content.includes(field));
  assert.ok(!content.includes(ids.task));
  await submit.dispatchEvent('click');
  await closeDialog(dialog);
  assert.deepEqual(events('/api/inspection'), []);
  assert.deepEqual(events('/inspection-source'), []);
  await entry.click();
  const held = hold('inspection');
  const response = page.waitForResponse(res => res.url().endsWith('/api/inspection'));
  await submit.click();
  await held.started.promise;
  assert.ok(await submit.isDisabled());
  assert.ok(await submit.isHidden());
  await submit.dispatchEvent('click');
  held.finish.resolve();
  const body = await (await response).json();
  assert.equal(body.comparison, 'match');
  await result.locator('tbody').waitFor();
  assert.deepEqual(await result.locator('tbody td').allTextContents(), ['项目开关一致', '开启', '开启']);
  const beijing = new Date(body.checkedAt + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  assert.equal(await result.locator('.inspection-time').innerText(), '北京时间 ' + beijing);
  await fits(dialog);
  set('room', {accountIds: [ids.a]});
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await result.textContent(), '');
  assert.equal(await dialog.locator('#inspection-context').textContent(), '');
  assert.equal(await page.locator('#detail-account').inputValue(), ids.a);
  assert.deepEqual(events('/api/inspection'), [{...object, roomId: ids.living}]);
  assert.deepEqual(events('/inspection-source'), [object]);
  assertReadOnlyInspection(events);
});

test('企业乙手机页面核对逐项展示任务差异与缺失，关闭清空，数据过期、限流与重复提交均不重新读取页面', options, async t => {
  const {page, events, get, set, hold} = await deskFixture(t, mobile);
  const object = {accountId: ids.a, edition: 'task', id: ids.task};
  const target = {...object, roomId: ids.living};
  const original = get('detail');
  const entry = action(page, '页面核对 年龄溢价');
  const dialog = page.locator('#inspection-dialog');
  const submit = action(dialog, '确认使用本机浏览器核对');
  const result = dialog.locator('#inspection-result');
  const checkLayout = async () => {
    await fits(dialog);
    await fits(result);
    assert.ok(await dialog.evaluate(node => node.querySelector('table').getBoundingClientRect().bottom <=
      node.querySelector('footer').getBoundingClientRect().top));
  };
  set('health', inspectionHealth);
  set('inspectionPage', {...object, enabled: false, rate: 30, parentBidFen: null, taskBidFen: 48750});
  await tab(page, '智擎项目');
  await entry.click();
  for (const id of [ids.a, ids.living, ids.project, ids.task]) assert.ok((await dialog.innerText()).includes(id));
  assert.equal(await result.textContent(), '');
  assert.deepEqual(events('/api/inspection'), []);
  await submit.click();
  await result.locator('tbody').waitFor();
  assert.equal(await result.locator('.control-toolbar .tag').innerText(), '存在差异');
  assert.equal(await result.locator('tr.different').count(), 3);
  assert.deepEqual(await result.locator('tbody td').allTextContents(), [
    '任务开关存在差异', '开启', '关闭', '溢价比例存在差异', '20%', '30%',
    '项目基价读数缺失', '¥375.00', '未知', '任务出价存在差异', '¥450.00', '¥487.50']);
  await checkLayout();
  await action(dialog, '完成').click();
  await result.locator('table').waitFor({state: 'detached'});
  await action(page, '修改比例 年龄溢价').click();
  const manual = page.locator('#operation-dialog');
  await manual.getByText('20%', {exact: true}).waitFor();
  assert.doesNotMatch(await manual.textContent(), /487\.50/u);
  await closeDialog(manual);
  await page.setViewportSize({width: 320, height: 568});
  set('inspectionPage', {...object, enabled: true, rate: null, parentBidFen: 37500, taskBidFen: 45000});
  await entry.click();
  await submit.click();
  await result.locator('tbody').waitFor();
  assert.equal(await result.locator('.control-toolbar .tag').innerText(), '读数缺失');
  assert.deepEqual(await result.locator('tr.partial td').allTextContents(), ['溢价比例读数缺失', '20%', '未知']);
  await checkLayout();
  await closeDialog(dialog);
  await page.setViewportSize({width: mobile.width, height: mobile.height});
  const late = hold('inspection');
  await entry.click();
  await submit.click();
  await late.started.promise;
  const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith('/api/inspection'));
  await closeDialog(dialog);
  await aborted;
  await entry.click();
  late.finish.resolve();
  set('health', {...inspectionHealth, collection: {detail: {throttled: true}}});
  await submit.click();
  await dialog.getByText(/当前限流/u).waitFor();
  assert.equal(await result.textContent(), '');
  assert.equal(await submit.count(), 0);
  await closeDialog(dialog);
  await tick(page);
  assert.equal(await entry.count(), 0);
  set('health', {...inspectionHealth, directoryAt: Date.now() - 300_001});
  await tick(page);
  assert.equal(await entry.count(), 0);
  set('health', inspectionHealth);
  set('room', {partial: true});
  await tick(page);
  assert.equal(await entry.count(), 0);
  set('room', {});
  set('account', {awemes: [{awemeId: 'other'}]});
  await tick(page);
  assert.equal(await entry.count(), 0);
  await action(page, '预演启停 年龄溢价').waitFor();
  assert.deepEqual(get('detail'), original);
  assert.deepEqual(events('/api/inspection'), [target, target, target, target]);
  assert.deepEqual(events('/inspection-source'), [object, object, object]);
  assertReadOnlyInspection(events);
});

test('企业乙页面核对拒绝确认后才读到的变更值，未核实原任务归属时不显示入口', options, async t => {
  const {page, events, get, set} = await deskFixture(t, desktop);
  const object = {accountId: ids.a, edition: 'task', id: ids.task};
  const entry = action(page, '页面核对 年龄溢价');
  const dialog = page.locator('#inspection-dialog');
  set('health', inspectionHealth);
  set('inspectionPage', {...object, enabled: true, rate: 30, parentBidFen: 37500, taskBidFen: 48750});
  await tab(page, '智擎项目');
  await entry.click();
  const detail = get('detail');
  Object.assign(detail.tasks[0], {rate: 30, cpaBidRate: 30, bidFen: 48750});
  set('detail', detail);
  const response = page.waitForResponse(res => res.url().endsWith('/api/inspection'));
  await action(dialog, '确认使用本机浏览器核对').click();
  assert.equal((await (await response).json()).comparison, 'match');
  await dialog.getByText(/与所选对象或当前读数不符/u).waitFor();
  assert.equal(await dialog.locator('#inspection-result').textContent(), '');
  assert.doesNotMatch(await dialog.textContent(), /30%|487\.50/u);
  await closeDialog(dialog);
  set('detail', {...detail, tasks: [...detail.tasks, detail.tasks[0]]});
  await tick(page);
  assert.equal(await entry.count(), 0);
  await action(page, '页面核对 地域溢价').waitFor();
  set('detail', {...detail, standard: [...detail.standard, detail.standard[0]]});
  await tick(page);
  assert.equal(await page.getByRole('button', {name: /页面核对/u}).count(), 0);
  assert.deepEqual(events('/api/inspection'), [{...object, roomId: ids.living}]);
  assert.deepEqual(events('/inspection-source'), [object]);
  assertReadOnlyInspection(events);
});

test('企业乙服务状态按需展示本机队列、待核与待确认，区分未使用和异常，隐去身份字段', options, async t => {
  const {page, events, set} = await fixture(t, mobile);
  const archive = action(page, '场次复盘');
  assert.ok(await archive.isEnabled());
  const dialog = page.getByRole('dialog', {name: '服务状态'});
  const queue = dialog.locator('#health-queue');
  const readEntry = label => queue.locator('div').filter({has: page.getByText(label, {exact: true})}).locator('dd').innerText();
  await action(page, '服务状态').click();
  assert.doesNotMatch(await queue.innerText(), /浏览器/u);
  await closeDialog(dialog);
  set('health', inspectionHealth);
  await tick(page);
  await action(page, '服务状态').click();
  assert.equal(await readEntry('页面核对'), '按需只读');
  assert.equal(await readEntry('本机浏览器'), '尚未使用');
  assert.equal(await readEntry('待确认'), '0');
  assert.equal(await readEntry('待核实'), '0');
  await closeDialog(dialog);
  const browser = {running: 2, capacity: 2, queued: 3, completed: 8, failed: 1, oldestWaitMs: 1642,
    p95WaitMs: 1210, p95RunMs: 2204, userName: '合成浏览器身份'};
  set('health', {desktop: {browser, pending: 5, prepared: 2, profileId: '合成本机身份'},
    deviceId: '合成设备身份', error: '合成错误身份', spi: {user: '合成登录身份', status: '合成状态身份'}});
  await tick(page);
  await action(page, '服务状态').click();
  assert.doesNotMatch(await dialog.textContent(), /身份/u);
  for (const [field, value] of [['本机浏览器', '排队中 · 有失败记录'], ['待确认', '2'], ['待核实', '5'],
    ['执行中 / 并发上限', '2 / 2'], ['排队数', '3'], ['最长等待', '1,642 毫秒'], ['完成次数', '8'],
    ['失败次数', '1'], ['等待时长 P95', '1,210 毫秒'], ['执行时长 P95', '2,204 毫秒']]) {
    assert.equal(await readEntry(field), value);
  }
  await fits(dialog);
  await closeDialog(dialog);
  set('health', {desktop: {browser: {...browser, running: 3}, pending: -1, prepared: 0}});
  await tick(page);
  await action(page, '服务状态').click();
  assert.equal(await readEntry('本机浏览器'), '统计异常');
  assert.equal(await readEntry('待核实'), '统计异常');
  await closeDialog(dialog);
  set('health', {collectorError: true});
  await tick(page);
  assert.ok(await archive.isDisabled());
  set('health', {});
  await tick(page);
  assert.ok(await archive.isEnabled());
  await card(page, /主播乙/u).click();
  await assertDesk(page, ids.paused);
  await backToOverview(page);
  assert.ok(await archive.isEnabled());
  for (const path of ['/api/archive', '/api/personal', '/api/operation', '/api/managed', 'center', 'write']) assert.deepEqual(events(path), []);
});

test('工作台从手机单列切回双列时不沿用手机顶部高度，投放明细位置保持稳定', options, async t => {
  const tablet = {...desktop, width: 768, height: 727};
  const {page} = await deskFixture(t, tablet);
  const layout = () => page.evaluate(() => {
    const board = document.getElementById('desk-board');
    const offset = board.style.getPropertyValue('--desk-offset');
    const top = node => node.getBoundingClientRect().top + window.scrollY;
    return {offset, board: top(board), tools: top(document.getElementById('desk-tools'))};
  });
  const rendered = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await rendered();
  const before = await layout();
  await page.setViewportSize({width: 390, height: tablet.height});
  await rendered();
  const narrow = await layout();
  assert.ok(narrow.board > before.board);
  assert.equal(narrow.offset, before.offset);
  await page.setViewportSize({width: tablet.width, height: tablet.height});
  const first = await layout();
  await rendered();
  assert.deepEqual(first, before);
  assert.deepEqual(await layout(), before);
});

test('同场自动刷新时趋势、核算和核对权限变化不移动明细，也不保留失效读数与入口', options, async t => {
  const {page, set, get, events} = await deskFixture(t, {...desktop, width: 1302, height: 727});
  const now = Date.now();
  set('health', inspectionHealth);
  const room = {sessionSpendFen: 341051, orderCount: 12, observedAt: now, ordersAt: now,
    trend: [{at: now, sessionSpendFen: 341051, orderCount: 12, partial: false}]};
  set('room', room);
  await tab(page, '智擎项目');
  const inspect = action(page, '页面核对 示例甲智擎项目');
  await inspect.waitFor();
  const region = page.locator('#detail-data');
  const layout = () => region.evaluate(node => {
    const top = selector => document.querySelector(selector).getBoundingClientRect().top;
    return {scroll: [window.scrollY, node.scrollLeft, node.scrollTop],
      sections: ['#desk-room', '#room-insights', '.work-grid', '.detail-tabs', '#detail-data'].map(top),
      columns: [...node.querySelectorAll('th')].map(th => [th.offsetLeft, th.offsetWidth])};
  });
  const measure = async () => {
    const sizes = [];
    for (const width of [320, 390, 768, 1024, 1302]) {
      await page.setViewportSize({width, height: 727});
      await region.evaluate(node => { window.scrollTo(0, 40); node.scrollLeft = 30; });
      await fits(page.locator('html'));
      sizes.push(await layout());
    }
    return sizes;
  };
  const cost = deskCard(page, ids.living).locator('.room-metric-value').last();
  assert.match(await cost.getAttribute('title'), /核算截止/u);
  await page.locator('.insight-plot').waitFor();
  const sizes = await measure();
  const detail = get('detail');
  detail.standard[0].spendFen = 1234567;
  detail.standard[0].shows = 1234567;
  set('detail', detail);
  set('health', {});
  set('room', {...room, costBasis: null, trend: []});
  await region.getByText('¥12,345.67', {exact: true}).waitFor({timeout: 16_000});
  assert.equal(await inspect.count(), 0);
  assert.equal(await page.locator('.room-cutoff').filter({hasText: '核算截止'}).count(), 0);
  assert.doesNotMatch(await cost.getAttribute('title') ?? '', /核算截止/u);
  assert.ok(await page.locator('.insight-plot').isHidden());
  assert.deepEqual(await layout(), sizes.at(-1));
  assert.deepEqual(await measure(), sizes);
  set('health', inspectionHealth);
  set('room', {...room, trend: [{...room.trend[0], partial: true}]});
  await inspect.waitFor({timeout: 16_000});
  assert.match(await cost.getAttribute('title'), /核算截止/u);
  assert.ok(await page.locator('.insight-plot').isVisible());
  const history = page.locator('.insight-legend .tag-info');
  assert.ok(await history.isVisible());
  assert.equal(await history.textContent(), '历史有缺口');
  assert.match(await history.getAttribute('title'), /本场汇总完整/u);
  assert.equal(await page.locator('.insight-plot .insight-break').count(), 1);
  assert.deepEqual(await layout(), sizes.at(-1));
  assert.deepEqual(await measure(), sizes);
  assertReadOnlyInspection(events);
});

test('标准版单元和素材排序变化后仍能在原位置阅读同一条明细', options, async t => {
  const {page, get, set, events} = await deskFixture(t, desktop);
  const detail = get('detail');
  const region = page.locator('#detail-data');
  for (const [field, sample] of [['marketing', unit], ['materials', accounts[0].detail.materials[0]]]) {
    detail[field] = Array.from({length: 40}, (_, index) => ({...sample, id: sample.id + index, spendFen: 4000 - index}));
  }
  set('detail', detail);
  for (const [name, field] of [['标准版单元', 'marketing'], ['素材', 'materials']]) {
    await tab(page, name);
    const rows = detail[field];
    const reading = region.getByText(rows[12].id, {exact: true});
    await reading.evaluate(cell => {
      const table = cell.closest('table');
      table.parentElement.scrollTop = cell.closest('tr').offsetTop - table.tHead.offsetHeight + 2;
      table.parentElement.scrollLeft = 40;
    });
    const offset = () => reading.evaluate(cell => {
      const box = cell.closest('.table-scroll');
      return [cell.closest('tr').offsetTop - box.scrollTop, box.scrollLeft];
    });
    const before = await offset();
    assert.ok(before[0] > 0 && before[0] < 80);
    rows.at(-1).spendFen = 123456;
    set('detail', detail);
    await tick(page);
    await region.getByText('¥1,234.56', {exact: true}).waitFor();
    assert.equal(await region.locator('tbody tr:first-child .entity-id').first().textContent(), rows.at(-1).id);
    assert.deepEqual(await offset(), before);
  }
  assertReadOnlyInspection(events);
});

async function trendWorkspace(t, size) {
  const {page, set, hold, stateReads} = await deskFixture(t, size);
  const writes = [];
  page.on('request', request => {
    if (request.method() !== 'GET') writes.push(request.url());
  });
  t.after(() => assert.deepEqual(writes, []));
  const panel = page.locator('#room-insights');
  const plot = panel.locator('.insight-plot');
  const empty = panel.getByText('本场暂无趋势采样', {exact: true});
  async function loseTrend(status, change) {
    const now = Date.now();
    const previousAt = now - 61_000;
    set('grants', [ids.a, ids.b]);
    set('health', {directoryAt: previousAt});
    set('room', {status, trend: [{at: now - 60_000, sessionSpendFen: 11333, orderCount: 3, partial: false}]});
    await tab(page, '智擎项目');
    await panel.getByText('消耗 ¥113.33', {exact: true}).waitFor();
    assert.match(await plot.getAttribute('aria-valuetext'), /实单 3 单/u);
    assert.ok(await plot.locator('svg > *').count() > 0);
    set('health', {directoryAt: change.unchanged ? previousAt : now - 1000, ...change.health});
    set('grants', change.grants ?? [ids.b, ids.a]);
    set('room', {status, accountIds: [ids.c, ids.a], ...change.room});
    await tab(page, '广告户列表');
    if (change.room?.anchorId || change.room?.awemeId) {
      await assertOverview(page);
      assert.equal(await panel.textContent(), '');
      await openRoom(page, ids.living);
      assert.equal(await page.locator('#room-goal-cost').inputValue(), '');
    }
    await empty.waitFor();
    assert.ok(await plot.isHidden());
    assert.equal(await plot.locator('svg > *').count(), 0);
    for (const attr of ['title', 'aria-valuetext', 'aria-valuenow']) assert.equal(await plot.getAttribute(attr), null);
    assert.doesNotMatch(await panel.textContent(), /113\.33|实单 3 单/u);
  }
  async function nextPoll() {
    const response = await page.waitForResponse(res => res.url().endsWith('/api/state'), {timeout: 16_000});
    assert.equal(response.status(), 200);
    assert.equal(response.request().method(), 'GET');
    await response.finished();
    return page.evaluate(() => {
      const reads = performance.getEntriesByName(new URL('/api/state', location.href).href);
      return reads.at(-1).startTime - reads.at(-2).responseEnd;
    });
  }
  return {page, panel, empty, set, hold, stateReads, loseTrend, nextPoll};
}

test('企业乙在播场次目录更新后先彻底清空旧趋势，两秒后仅按原范围读取一次新趋势', options, async t => {
  const {panel, set, stateReads, loseTrend, nextPoll} = await trendWorkspace(t, mobile);
  await loseTrend('LIVING', {});
  assert.deepEqual(stateReads, ['summary', ids.a, 'summary']);
  set('room', {trend: [{at: Date.now(), sessionSpendFen: 12345, orderCount: 4, partial: false}]});
  const delay = await nextPoll();
  assert.ok(delay >= 1990 && delay < 4500, String(delay));
  await panel.getByText('消耗 ¥123.45', {exact: true}).waitFor();
  assert.match(await panel.getByRole('slider').getAttribute('aria-valuetext'), /实单 4 单/u);
  assert.equal(await panel.getByRole('slider').getAttribute('aria-valuemax'), '1');
  assert.deepEqual(stateReads, ['summary', ids.a, 'summary', 'summary']);
});

test('企业乙暂停场次趋势持续缺失时仅提前一次，读取未完成时不并发，下一轮恢复十秒', options, async t => {
  const {set, hold, stateReads, empty, loseTrend, nextPoll} = await trendWorkspace(t, desktop);
  await loseTrend('PAUSE', {room: {trend: []}});
  set('health', {});
  const delayed = hold('summary');
  await delayed.started.promise;
  await new Promise(resolve => setTimeout(resolve, 2200));
  assert.deepEqual(stateReads, ['summary', ids.a, 'summary', 'summary']);
  assert.ok(await empty.isVisible());
  const response = nextPoll();
  delayed.finish.resolve();
  const first = await response;
  assert.ok(first >= 1990 && first < 4500, String(first));
  const second = await nextPoll();
  assert.ok(second >= 9990 && second < 15_000, String(second));
  assert.ok(await empty.isVisible());
  assert.deepEqual(stateReads, ['summary', ids.a, 'summary', 'summary', 'summary']);
});

test('企业乙趋势清空后切场取消提前读取，按原周期更新当前场次', options, async t => {
  const {page, panel, empty, set, stateReads, loseTrend, nextPoll} = await trendWorkspace(t, mobile);
  await loseTrend('LIVING', {});
  await switchRoom(page, ids.paused);
  await panel.getByText('主播乙', {exact: true}).waitFor();
  set('room', {trend: [{at: Date.now(), sessionSpendFen: 12345, orderCount: 4, partial: false}]});
  const delay = await nextPoll();
  assert.ok(delay >= 9990 && delay < 15_000, String(delay));
  assert.ok(await empty.isVisible());
  assert.doesNotMatch(await panel.textContent(), /123\.45|主播甲/u);
  assert.deepEqual(stateReads, ['summary', ids.a, 'summary', 'summary']);
});

for (const [identity, room] of [['主播 ID', {anchorId: ids.otherAnchor}], ['抖音号', {awemeId: 'reassigned'}]]) {
  test(`企业乙同房间${identity}变化时返回总览，重新进入后清除旧趋势且不提前读取`, options, async t => {
    const {page, stateReads, loseTrend} = await trendWorkspace(t, desktop);
    assert.ok(await page.locator('#room-goal-dialog').isHidden());
    await loseTrend('LIVING', {room});
    await new Promise(resolve => setTimeout(resolve, 2450));
    assert.deepEqual(stateReads, ['summary', ids.a, 'summary']);
  });
}

test('企业乙趋势缺失但目录未变、关联户或授权变化、采集异常或限流时不提前读取', options, async t => {
  const {stateReads, loseTrend} = await trendWorkspace(t, desktop);
  const expected = ['summary'];
  for (const change of [
    {unchanged: true}, {room: {accountIds: [ids.a]}}, {grants: [ids.b]}, {health: {throttled: true}},
    {health: {collection: {rooms: {throttled: 1}}}}, {health: {collectorError: true}}, {health: {timelineError: true}},
  ]) {
    await loseTrend('LIVING', change);
    expected.push(ids.a, 'summary');
    await new Promise(resolve => setTimeout(resolve, 2450));
    assert.deepEqual(stateReads, expected, JSON.stringify(change));
  }
});

test('企业乙场次趋势与个人目标按需加载，分析覆盖全部关联户，自动更新保留输入焦点', options, async t => {
  const {page, events, set} = await deskFixture(t, mobile);
  set('room', {trend: [{at: Date.now() - 60_000, sessionSpendFen: 11500, orderCount: 3, partial: false},
    {at: Date.now(), sessionSpendFen: 12345, orderCount: 4, partial: false}]});
  await tick(page);
  const panel = page.locator('#room-insights');
  await panel.getByText('消耗 ¥123.45', {exact: true}).waitFor();
  await panel.getByRole('slider').press('Home');
  await panel.getByText('实单 3 单', {exact: true}).waitFor();
  assert.deepEqual(events('/api/personal'), []);
  assert.equal(await page.locator('#analysis-selected,#analysis-choices,#goal,#gpt-model').count(), 0);
  await action(panel, '个人目标与只读分析').click();
  await page.locator('#analysis-context').getByText(/2 个关联户/u).waitFor();
  const cost = panel.getByLabel('目标实单成本（元/单）');
  await cost.fill('21.56');
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api/state'), {timeout: 16_000});
  set('room', {trend: [{at: Date.now(), sessionSpendFen: 12346, orderCount: 5, partial: false}]});
  await refreshed;
  await panel.getByText('实单 5 单', {exact: true}).waitFor();
  assert.equal(await cost.inputValue(), '21.56');
  assert.ok(await cost.evaluate(node => document.activeElement === node));
  assert.deepEqual(events('/api/personal'), [{action: 'get', roomId: ids.living}]);
  await fits(page.locator('html'));
  await switchRoom(page, ids.paused);
  await panel.getByText('本场暂无趋势采样').waitFor();
  assert.ok(await page.locator('#insight-personal').isHidden());
  await switchRoom(page, ids.living);
  assert.ok(await page.locator('#room-goal-dialog').isHidden());
  assert.deepEqual(events('/api/personal'), [{action: 'get', roomId: ids.living}]);
  assert.deepEqual(events('/api/analyze'), []);
  assert.deepEqual(events('/api/managed'), []);
  assert.deepEqual(events('/api/operation'), []);
});

test('企业乙智擎授权可按原请求取消，标准版开启须另行确认父项目，中心独立核实两层开关', options, async t => {
  const {page, events, get} = await deskFixture(t, desktop);
  const dialog = page.getByRole('dialog', {name: '正式启停'});
  await tab(page, '智擎项目');
  await action(page, '正式启停 示例甲智擎项目').click();
  assert.equal(await dialog.locator('input:checked').count(), 0);
  assert.ok(await action(dialog, '核对调控').isDisabled());
  await dialog.getByRole('radio', {name: '暂停'}).check();
  await action(dialog, '核对调控').click();
  await dialog.getByText('中心 API', {exact: true}).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /浏览器|档案/u);
  await dialog.getByText('开启 → 关闭', {exact: true}).waitFor();
  assert.ok(await action(dialog, '确认执行').isDisabled());
  const first = events('center')[0];
  assert.match(first.requestId, /^[1-9]\d{0,31}$/u);
  await closeDialog(dialog);
  await action(page, '调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史'});
  await history.getByText(new RegExp(first.requestId, 'u')).waitFor();
  assert.equal(await action(history, '确认执行').count(), 0);
  await action(history, '取消授权').click();
  await history.getByText('已取消', {exact: true}).waitFor();
  await closeDialog(history);
  await tab(page, '标准版单元');
  await action(page, '正式启停 示例甲标准单元').click();
  await dialog.getByRole('radio', {name: '开启'}).check();
  await action(dialog, '核对调控').click();
  await dialog.getByText('关闭 → 开启', {exact: true}).waitFor();
  const text = await dialog.innerText();
  for (const value of ['主播甲', '示例甲', ids.a, ids.living, ids.unit, ids.parent, '确认截止', '北京时间', '实际消耗', '¥90.50']) {
    assert.ok(text.includes(value), value);
  }
  const confirm = action(dialog, '确认执行');
  assert.equal(await dialog.getByRole('checkbox', {checked: true}).count(), 0);
  await dialog.getByRole('checkbox', {name: /接受资金影响/u}).check();
  assert.ok(await confirm.isDisabled());
  assert.deepEqual(events('write'), []);
  await dialog.getByRole('checkbox', {name: new RegExp(ids.parent, 'u')}).check();
  await confirm.click();
  await dialog.getByText('已核实', {exact: true}).waitFor();
  assert.equal(await confirm.count(), 0);
  const id = events('center').find(item => item.target?.edition === 'marketing').requestId;
  assert.deepEqual(events('/api/operation'), [
    {action: 'prepare', target: {roomId: ids.living, accountId: ids.a, edition: 'standard', id: ids.project, enabled: false}},
    {action: 'history', accountId: ids.a}, {action: 'cancel', requestId: first.requestId},
    {action: 'prepare', target: {roomId: ids.living, accountId: ids.a, edition: 'marketing', id: ids.unit, enabled: true}},
    {action: 'confirm', requestId: id, confirmParentId: ids.parent},
  ]);
  assert.deepEqual(events('write').map(row => row.layer), ['promotion', 'project']);
  assert.ok(get('detail').marketing[0].enabled && get('detail').marketing[0].parentEnabled);
  assert.equal(events('read').length, 3);
  assert.deepEqual(events('/api/control'), []);
  assert.deepEqual(events('/api/managed'), []);
});

test('企业乙手机端仅按已核实的比例模式调控，未决跨刷新按原请求复核，不重发', options, async t => {
  const {page, events, set, get} = await deskFixture(t, mobile);
  set('deferred', true);
  await tab(page, '智擎项目');
  await action(page, '修改比例 年龄溢价').click();
  assert.equal(await page.locator('#detail-data .row-actions button').filter({hasText: '修改比例'}).count(), 1);
  const dialog = page.getByRole('dialog', {name: '修改定向溢价比例'});
  await dialog.getByText('20%', {exact: true}).waitFor();
  await dialog.getByText('¥375.00', {exact: true}).waitFor();
  await dialog.getByText('¥450.00', {exact: true}).waitFor();
  await fits(dialog);
  const input = dialog.getByLabel('目标溢价比例（%）');
  for (const invalid of ['20', '25.5', '1e2', '0', '-30', '4', '51', '7.000000000000001']) {
    await input.fill(invalid);
    assert.ok(await action(dialog, '核对调控').isDisabled());
  }
  for (const boundary of ['5', '50']) {
    await input.fill(boundary);
    assert.ok(await action(dialog, '核对调控').isEnabled());
  }
  await input.fill('30');
  await dialog.getByText(/按当前项目基价计算，新出价为 ¥487\.50。/u).waitFor();
  assert.deepEqual(events('/api/operation'), []);
  await input.fill('35');
  await action(dialog, '核对调控').click();
  await dialog.getByText('20% → 35%', {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('checkbox').count(), 1);
  await dialog.getByRole('checkbox').check();
  await action(dialog, '确认执行').click();
  await dialog.getByText('未决', {exact: true}).waitFor();
  assert.equal(await action(dialog, '确认执行').count(), 0);
  assert.equal(await action(dialog, '取消授权').count(), 0);
  const {requestId} = events('center')[0];
  await action(dialog, '只读复核').click();
  await action(dialog, '只读复核').waitFor();
  await page.reload();
  await openRoom(page, ids.living);
  await action(page, '调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史'});
  await history.getByText('未决', {exact: true}).waitFor();
  assert.equal(await history.getByText('操作前后的场次变化', {exact: true}).count(), 0);
  await fits(history);
  set('detail', get('submitted'));
  await action(history, '只读复核').click();
  await history.getByText('已核实', {exact: true}).waitFor();
  await history.getByText('操作前后的场次变化', {exact: true}).waitFor();
  await history.getByText(/近两小时的趋势采样有缺口/u).waitFor();
  assert.equal(await history.locator('.insight-change-column').count(), 0);
  assert.equal(await action(history, '只读复核').count(), 0);
  const target = {accountId: ids.a, roomId: ids.living, edition: 'task', id: ids.task, rate: 35};
  assert.deepEqual(events('/api/operation'), [{action: 'prepare', target}, {action: 'confirm', requestId, confirmParentId: null},
    {action: 'review', requestId}, {action: 'history', accountId: ids.a}, {action: 'review', requestId}]);
  assert.deepEqual(events('write'), [{accountId: ids.a, id: ids.task, edition: 'task', projectId: ids.project, layer: 'task', rate: 35}]);
  assert.deepEqual(events('/api/control'), []);
});

test('整场托管只收两项目标，关联户和广告完整进入首轮，两场可独立停止并核对回执', options, async t => {
  const {page, events, set, get} = await deskFixture(t, {...mobile, whole: true});
  await page.getByText('使用企业乙共享登录。').waitFor();
  assert.equal(await action(page, '断开 GPT').count(), 0);
  assert.equal(await action(page, '连接 GPT').count(), 0);
  const second = pairedRoom(Date.now(), 1200, 1);
  second.spendByAccount = [{accountId: ids.b, at: second.ordersAt, fen: 1200}];
  set('secondRoom', second);
  set('decision', {action: 'pause', index: 3});
  const {manager, start} = await launchGoals(page, '41.07', '12');
  await manager.getByText(/全部 2 个关联户/u).waitFor();
  await manager.getByText(/启停.*调幅.*预算.*出价.*新建/u).waitFor();
  await fits(manager);
  for (const [id, invalid, valid] of [['orders', '4.5', '12'], ['cost', '41.075', '41.07'], ['orders', '-1', '12']]) {
    const field = manager.locator('#room-goal-' + id);
    await field.fill(invalid);
    assert.ok(await start.isDisabled());
    await field.fill(valid);
    assert.ok(await start.isEnabled());
  }
  await start.dispatchEvent('click');
  assert.deepEqual(events('/api/managed'), []);
  const response = page.waitForResponse(reply => reply.url().endsWith('/api/managed'));
  await start.click();
  const result = await response;
  assert.equal(result.status(), 200, await result.text());
  const {sessions: [{runId}]} = await result.json();
  assert.match(runId, /^[1-9]\d{0,31}$/u);
  await manager.waitFor({state: 'hidden'});
  assert.deepEqual(events('/api/managed').find(row => row.action === 'start'), {action: 'start', roomId: ids.living,
    accountIds: [ids.a, ids.c], model: 'fixture-mini', targetCostFen: 4107, targetOrders: 12});
  await t.waitFor(() => assert.equal(events('analysis').length, 1), {timeout: 5000});
  const evidence = events('analysis')[0].evidence;
  assert.deepEqual(evidence.广告户.map(row => row.本场消耗分), get('room').spendByAccount.map(row => row.fen));
  assert.deepEqual(evidence.广告户.map(row => row.当日广告.length), [4, 4]);
  assert.ok(!JSON.stringify(evidence).includes(ids.task));
  await t.waitFor(() => assert.equal(events('write').length, 1), {timeout: 5000});
  assert.deepEqual(events('write'), [{accountId: ids.a, id: ids.task, edition: 'task', projectId: ids.project, layer: 'task', enabled: false}]);
  await page.locator('#desk-room [data-room-mode="managed"][aria-pressed="true"]').click();
  const records = page.locator('#managed-dialog');
  await records.getByText(/已操作 1 次/u).waitFor();
  assert.equal(await records.locator('input,select,textarea').count(), 0);
  await closeDialog(records);
  await switchRoom(page, ids.paused);
  set('decision', {action: 'hold'});
  const next = await launchGoals(page, '45', '10');
  const nextReply = page.waitForResponse(reply => reply.url().endsWith('/api/managed') &&
    reply.request().postDataJSON().action === 'start');
  await next.start.click();
  const {sessions} = await (await nextReply).json();
  const otherRunId = sessions.find(row => row.roomId === ids.paused).runId;
  assert.match(otherRunId, /^[1-9]\d{0,31}$/u);
  assert.notEqual(otherRunId, runId);
  await manager.waitFor({state: 'hidden'});
  await openRecords(page);
  await records.getByText('托管中', {exact: true}).nth(1).waitFor();
  await fits(records);
  const first = records.getByRole('article').filter({hasText: ids.a});
  await action(first, '停止托管').click();
  await first.getByText('已停止', {exact: true}).waitFor();
  assert.equal(await records.getByText('托管中', {exact: true}).count(), 1);
  await action(first, '调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史'});
  await history.getByText('已核实', {exact: true}).waitFor();
  await history.getByText(/托管 · 中心 API/u).waitFor();
  const picker = history.locator('#history-account');
  assert.deepEqual(await picker.locator('option').evaluateAll(items => items.map(item => item.value).filter(Boolean)), [ids.a, ids.c]);
  const readOther = page.waitForResponse(reply => reply.url().endsWith('/api/operation') && reply.request().postDataJSON().accountId === ids.c);
  await picker.selectOption(ids.c);
  assert.deepEqual((await readOther).request().postDataJSON(), {action: 'history', accountId: ids.c});
  assert.equal(await picker.inputValue(), ids.c);
  await history.getByText('已核实', {exact: true}).waitFor({state: 'hidden'});
  await picker.selectOption(ids.a);
  await history.getByText('已核实', {exact: true}).waitFor();
  await closeDialog(history);
  await action(records, '停止托管').click();
  await records.getByText('已停止', {exact: true}).nth(1).waitFor();
  assert.deepEqual(events('/api/modes').filter(row => row.action === 'stop'), [
    {action: 'stop', roomId: ids.living, runId}, {action: 'stop', roomId: ids.paused, runId: otherRunId}]);
  assert.equal(events('/api/managed').filter(row => row.action === 'start').length, 2);
  assert.equal(events('write').length, 1);
  await closeDialog(records);
  await fits(page.locator('html'));
});

test('企业乙 304 户日报已查询 304 户、4 户有金额和 300 户无记录，列表只显示正消耗且保留逐户核实入口', options, async t => {
  const {page, set, events} = await fixture(t, {...desktop, width: 1920, height: 1080, extraAccounts: 301});
  const query = at - 5000;
  const empty = {costFen: null, costAt: null, costQueriedAt: query, stale: true};
  set('snapshotAt', at);
  set('room', {startedAt: at - 120_000, spendByAccount: [{accountId: ids.c, fen: 0, at}]});
  set('health', {directory: {accounts: 304, costs: 4, awemes: 30, rooms: 30,
    required: 25, requiredAwemes: 25, requiredRooms: 25}});
  set('extraReports', Array.from({length: 301}, (_, index) => index < 2 ? {costFen: 1 + index, costAt: at} : empty));
  set('account', {costFen: 0});
  set('otherAccount', empty);
  await tick(page);
  await openRoom(page, ids.living);
  const table = page.getByRole('table', {name: '广告户列表'});
  const status = page.locator('#table-context');
  const picker = page.locator('#detail-account');
  await assertAccountList(page, []);
  await tab(page, '智擎项目');
  await picker.selectOption(ids.a);
  await status.getByText('日报更新 2026-12-12 00:38:20', {exact: true}).waitFor();
  assert.doesNotMatch(await status.innerText(), /消耗缺失|日报无记录/u);
  await picker.selectOption(ids.c);
  await status.getByText('查询 2026-12-12 00:38:15', {exact: true}).waitFor();
  await status.getByText('日报无记录', {exact: true}).waitFor();
  assert.doesNotMatch(await status.innerText(), /消耗缺失|过期/u);
  await action(page, '预演启停 示例甲智擎项目').waitFor();
  assert.equal(await action(page, '正式启停 示例甲智擎项目').count(), 0);
  await tab(page, '广告户');
  await action(page, '全部授权户').click();
  await assertAccountList(page, [ids.b, '8800000000000000001', '8800000000000000000']);
  assert.deepEqual(await table.locator('tbody tr td.table-num:not(:last-child)').allTextContents(), ['—', '—', '—']);
  assert.deepEqual(await table.locator('tbody tr td:nth-child(4)').allTextContents(), ['¥180.00', '¥0.02', '¥0.01']);
  await page.getByRole('searchbox', {name: '筛选明细广告户'}).fill(ids.c);
  await assertAccountList(page, []);
  await tab(page, '智擎项目');
  assert.equal(await picker.locator('option').count(), 1);
  assert.equal(await picker.inputValue(), ids.c);
  await status.getByText('日报无记录', {exact: true}).waitFor();
  await action(page, '服务状态').click();
  const dialog = page.getByRole('dialog', {name: '服务状态'});
  await dialog.getByText('可读 304 户，可调控 2 户', {exact: true}).waitFor();
  await dialog.getByText('日报已查询 304 户，有金额 4 户，无记录 300 户', {exact: true}).waitFor();
  await dialog.locator('#health-center').getByText('广告户目录 / 日报有金额户数', {exact: true}).waitFor();
  for (const label of ['需核验户数', '其中已核验抖音号', '其中已覆盖场次']) {
    const entry = dialog.locator('#health-center dl > div').filter({hasText: '广告户目录 / ' + label});
    assert.equal(await entry.locator('dd').innerText(), '25');
  }
  await fits(dialog);
  await closeDialog(dialog);
  set('otherAccount', {costFen: null, costAt: null, stale: true});
  set('grants', []);
  await tick(page);
  await status.getByText('消耗缺失', {exact: true}).waitFor();
  assert.doesNotMatch(await status.innerText(), /日报无记录|查询 /u);
  await action(page, '服务状态').click();
  await dialog.getByText('可读 304 户，可调控 0 户', {exact: true}).waitFor();
  await dialog.getByText('日报已查询 303 户，有金额 4 户，无记录 299 户，待核实 1 户', {exact: true}).waitFor();
  assert.deepEqual(events('/api/inspection'), []);
  assertReadOnlyInspection(events);
});

test('企业乙日报查询时间严格按快照与北京日核实，旧数据、过期时间和互相冲突的字段保留原读数', options, async t => {
  const {page, set, events} = await fixture(t, mobile);
  const midnight = Date.parse('2026-12-12T00:00:10+08:00');
  const empty = {costFen: null, costAt: null, stale: true};
  const status = page.locator('#table-context');
  set('snapshotAt', midnight);
  set('room', {startedAt: midnight - 120_000, spendByAccount: [
    {accountId: ids.a, fen: 12000, at: midnight}, {accountId: ids.c, fen: 345, at: midnight},
  ]});
  set('account', {costFen: 0, costQueriedAt: midnight, detail: null, detailAt: null, detailOmitted: false});
  await tick(page);
  await openRoom(page, ids.living);
  await tab(page, '智擎项目');
  await page.locator('#detail-account').selectOption(ids.c);
  for (const fields of [{}, {costQueriedAt: null}, {costQueriedAt: 0}, {costQueriedAt: String(midnight)},
    {costQueriedAt: midnight + 1}, {costQueriedAt: midnight - 0.5}, {costQueriedAt: midnight - 10_001}]) {
    set('otherAccount', {...empty, ...fields});
    await tick(page);
    assert.match(await status.innerText(), /日报更新 未记录/u);
    assert.match(await status.innerText(), /消耗缺失/u);
    assert.doesNotMatch(await status.innerText(), /日报无记录|查询 /u);
  }
  set('otherAccount', {...empty, costQueriedAt: midnight, costAt: midnight - 1});
  await tick(page);
  assert.match(await status.innerText(), /日报更新 2026-12-12 00:00:09/u);
  assert.doesNotMatch(await status.innerText(), /日报无记录|查询 /u);
  set('otherAccount', {...empty, costQueriedAt: midnight});
  await tick(page);
  assert.match(await status.innerText(), /查询 2026-12-12 00:00:10/u);
  assert.match(await status.innerText(), /日报无记录/u);
  await tab(page, '广告户列表');
  await assertAccountList(page, [ids.a, ids.c]);
  const rows = page.locator('#detail-data tbody tr');
  assert.deepEqual(await rows.locator('td.table-edition').allTextContents(), ['待核实', '标准版', '智擎版']);
  assert.deepEqual(await rows.locator('td:last-child').allTextContents(), ['整户 ¥0.00', '¥15.40', '¥15.40']);
  assert.equal(await rows.nth(1).locator('td.table-num').first().getAttribute('rowspan'), '2');
  assert.match(await rows.nth(1).innerText(), /合计 ¥3\.45/u);
  set('otherAccount', {...empty, costQueriedAt: midnight, detail: null, detailAt: null, detailOmitted: false});
  await tick(page);
  await assertAccountList(page, [ids.a, ids.c]);
  assert.deepEqual(await page.locator('#detail-data tbody td:nth-child(4)').allTextContents(), ['整户 ¥0.00', '未知']);
  await tab(page, '智擎项目');
  assert.equal(await page.locator('#detail-account').inputValue(), ids.c);
  await action(page, '服务状态').click();
  const dialog = page.getByRole('dialog', {name: '服务状态'});
  await dialog.getByText('日报已查询 3 户，有金额 2 户，无记录 1 户', {exact: true}).waitFor();
  await fits(dialog);
  await closeDialog(dialog);
  set('snapshotAt', midnight + 300_000);
  await tick(page);
  assert.match(await status.innerText(), /消耗缺失/u);
  assert.doesNotMatch(await status.innerText(), /日报无记录|查询 /u);
  await action(page, '服务状态').click();
  assert.doesNotMatch(await dialog.innerText(), /日报已查询/u);
  assert.deepEqual(events('/api/inspection'), []);
  assertReadOnlyInspection(events);
});

test('跨日直播在总览和工作台显示开播时长，消耗与实单分时更新先显示参考成本，同步后恢复核算', options, async t => {
  const {page, set, events} = await fixture(t, {...desktop, width: 1302, height: 814});
  const selected = card(page, /sample_a2026/u);
  const clock = selected.locator('.room-duration');
  const initial = await clock.innerText();
  assert.match(initial, /^开播时长 \d{2}:\d{2}:\d{2}$/u);
  await page.waitForFunction(({id, value}) =>
    document.querySelector(`#room-grid [data-room-id="${id}"] .room-duration`).textContent > value,
  {id: ids.living, value: initial}, {timeout: 3500});
  const startedAt = Date.parse('2024-04-08T22:00:00+08:00');
  const asOf = Date.parse('2024-04-09T00:15:30+08:00');
  const room = {startedAt, sessionSpendFen: 420_500, orderCount: 20, ordersAt: asOf - 45_000, costBasis: null,
    spendByAccount: [{accountId: ids.a, fen: 420_500, at: asOf - 2000}, {accountId: ids.c, fen: 0, at: asOf}]};
  set('snapshotAt', asOf);
  set('room', room);
  await tick(page);
  await page.locator('#room-search').fill(aweme);
  const checkCard = async card => {
    await card.getByText('跨日', {exact: true}).waitFor();
    assert.equal(await card.locator('.room-duration').innerText(), '开播时长 02:15:30');
    assert.deepEqual(await card.locator('.room-metric-label').allTextContents(), ['最新实单', '最新消耗', '参考成本']);
    assert.deepEqual(await card.locator('.room-metric-value').allTextContents(), ['20', '¥4,205.00', '¥210.25']);
    assert.equal(await card.locator('.room-cutoff').filter({hasText: '核算截止'}).count(), 0);
    await fits(card);
  };
  await checkCard(selected);
  await assertSummary(page, '当前筛选 1 场 · 可核算 0 场 · 1 场仅供参考', ['1', '¥4,205.00', '20', '¥210.25']);
  await openRoom(page, ids.living);
  const current = deskCard(page, ids.living);
  await checkCard(current);
  await page.setViewportSize({width: 320, height: 700});
  await checkCard(current);
  await fits(page.locator('html'));
  set('room', {...room, ordersAt: asOf, costBasis: {firstAt: asOf - 2000, through: asOf,
    spendFen: 420_500, orderCount: 20, unmatchedSpendFen: 0}});
  await tick(page);
  await current.getByText('实单成本', {exact: true}).waitFor();
  assert.equal(await current.locator('.room-metric-value').last().innerText(), '¥210.25');
  await backToOverview(page);
  await assertSummary(page, '当前筛选 1 场 · 可核算 1 场', ['1', '¥4,205.00', '20', '¥210.25']);
  await fits(page.locator('html'));
  assertReadOnlyInspection(events);
});

test('企业乙实单成本使用跨日共同截止，最新消耗和订单独立显示，实时核对时间、分户合计和可见范围', options, async t => {
  const {page, set, events} = await fixture(t, {...desktop, width: 1920, height: 1080});
  const now = Date.parse('2026-12-12T00:00:35+08:00');
  const through = now - 60_000, firstAt = through - 60_000;
  const costBasis = {firstAt, through, spendFen: 10001, orderCount: 2, unmatchedSpendFen: 3200};
  const reports = [{accountId: ids.a, fen: 8201, at: now - 2000}, {accountId: ids.c, fen: 5000, at: now}];
  const overview = card(page, /sample_a2026/u);
  const current = deskCard(page, ids.living);
  const readings = current.locator('.room-metric-value');
  const costTitle = () => readings.last().getAttribute('title');
  const room = {startedAt: now - 240_000, sessionSpendFen: 13201, orderCount: 7, ordersAt: now - 40_000,
    costBasis, spendByAccount: reports};
  set('snapshotAt', now);
  const show = async fields => {
    set('room', {...room, ...fields});
    await tick(page);
  };
  await show({});
  await assertSummary(page, '当前筛选 2 场 · 可核算 1 场', ['2', '¥100.01', '2', '¥50.01']);
  set('secondRoom', {...pairedRoom(now, 99, 1), spendByAccount: [{accountId: ids.b, fen: 99, at: now}]});
  await show({});
  await assertSummary(page, '当前筛选 2 场 · 可核算 2 场', ['2', '¥101.00', '3', '¥33.67']);
  set('secondRoom', {});
  await show({});
  const assertReadings = async entry => {
    assert.deepEqual(await entry.locator('.room-metric-label').allTextContents(), ['最新实单', '最新消耗', '实单成本']);
    assert.deepEqual(await entry.locator('.room-metric-value').allTextContents(), ['7', '¥132.01', '¥50.01']);
    await entry.getByText(entry === overview ? '核算截止 23:59:35' : '核算截止 2026-12-11 23:59:35', {exact: true}).waitFor();
    await entry.getByText('跨日', {exact: true}).waitFor();
    await fits(entry);
  };
  await assertReadings(overview);
  await overview.click();
  await assertReadings(current);
  assert.equal(await readings.first().getAttribute('title'), '实单更新 2026-12-11 23:59:55');
  assert.equal(await readings.nth(1).getAttribute('title'), '场次观测 2026-12-12 00:00:35');
  assert.equal(await costTitle(),
    '核算截止 2026-12-11 23:59:35 · 核算消耗 ¥100.01 · 核算实单 2 单 · 核算后新增消耗 ¥32.00 · 分户采样时间差 60 秒');
  await fits(page.locator('.detail'));
  await page.setViewportSize({width: 320, height: 620});
  await fits(page.locator('html'));
  await fits(current);
  await fits(page.locator('.detail'));
  await backToOverview(page);
  await fits(page.locator('html'));
  await assertReadings(overview);
  await overview.click();
  await show({status: 'PAUSE'});
  assert.deepEqual(await readings.allTextContents(), ['7', '¥132.01', '¥50.01']);
  await show({costBasis: {...costBasis, orderCount: 0}});
  assert.deepEqual(await readings.allTextContents(), ['7', '¥132.01', '核算时 0 单']);
  assert.match(await costTitle(), /核算实单 0 单/u);
  await page.setViewportSize({width: 1280, height: 850});
  const invalid = [
    {mixed: true}, {conflict: true}, {incomplete: true}, {reportRegressed: true}, {anchorId: null},
    {partial: true}, {startedAt: firstAt + 1}, {ordersAt: through - 1}, {ordersAt: now + 1},
    {observedAt: through - 1}, {ordersAt: through}, {orderCount: 1}, {sessionSpendFen: 13200},
    {costBasis: null, ordersAt: now}, {costBasis: undefined}, {spendByAccount: undefined}, {spendByAccount: []},
    {spendByAccount: [reports[0], reports[0]]}, {spendByAccount: [reports[0], {...reports[1], fen: 4999}]},
    {spendByAccount: [reports[0], {...reports[1], extra: '多余字段'}]},
    {spendByAccount: [{...reports[0], at: now - 60_001}, reports[1]]},
    {spendByAccount: [{...reports[0], at: firstAt - 1}, reports[1]]},
    {spendByAccount: [{...reports[0], at: now + 1}, reports[1]]},
    {spendByAccount: [reports[0], {...reports[1], accountId: ids.b}]}, {accountIds: [ids.a, ids.b]},
    {accountIds: [ids.a, ids.a]}, {accountIds: [ids.a, '8111111111111111111']},
    ...[{firstAt: firstAt - 1}, {firstAt: through + 1}, {firstAt: 0}, {through: '0'}, {orderCount: 2.5},
      {orderCount: -1}, {orderCount: 8}, {spendFen: 10000}, {spendFen: Number.MAX_SAFE_INTEGER + 1},
      {unmatchedSpendFen: -1}, {unmatchedSpendFen: null}, {extra: '多余字段'}].map(fields => ({costBasis: {...costBasis, ...fields}})),
  ];
  for (const fields of invalid) {
    const changed = 'anchorId' in fields || 'startedAt' in fields;
    await show(fields);
    if (changed) {
      await assertOverview(page);
      await overview.getByText('等待同步', {exact: true}).waitFor();
      await overview.click();
    }
    assert.equal(await readings.last().innerText(), fields.partial ? '待核实' : '等待同步', JSON.stringify(fields));
    assert.equal(await current.locator('.room-cutoff').filter({hasText: '核算截止'}).count(), 0);
    assert.doesNotMatch(await costTitle() ?? '', /核算截止/u);
    assert.doesNotMatch(await current.innerText() + await costTitle(), /¥50\.01|¥32\.00|8111111111111111111|多余字段/u);
    if (changed) {
      await show({});
      await assertOverview(page);
      await overview.click();
    }
  }
  await show({costBasis: {...costBasis, firstAt: through - 5100}});
  assert.match(await costTitle(), /分户采样时间差 5\.1 秒/u);
  set('secondRoom', {anchorId: ids.anchor});
  await show({});
  assert.equal(await readings.last().innerText(), '等待同步');
  set('secondRoom', {});
  set('health', {directoryAt: now - 300_000});
  await show({});
  assert.equal(await readings.last().innerText(), '等待同步');
  set('health', {});
  set('otherAccount', {awemes: []});
  await show({});
  assert.equal(await readings.last().innerText(), '等待同步');
  assert.doesNotMatch(await costTitle() ?? '', /核算截止/u);
  assert.deepEqual(events('/api/inspection'), []);
  assertReadOnlyInspection(events);
});

test('企业乙实单成本核对完结整场的最终金额与分母，零单不除，临界大额精确到分', options, async t => {
  const {page, set, events} = await fixture(t, mobile);
  const endedAt = at - 90_000;
  const total = Number.MAX_SAFE_INTEGER - 1;
  const fields = {firstAt: endedAt, through: endedAt, spendFen: total, orderCount: 1, unmatchedSpendFen: 0};
  const room = {startedAt: at - 360_000, endedAt, status: 'END', sessionSpendFen: total, orderCount: 1,
    ordersAt: at - 40_000, spendByAccount: [{accountId: ids.a, fen: total, at}, {accountId: ids.c, fen: 0, at}]};
  set('snapshotAt', at);
  const current = card(page, /sample_a2026/u);
  const values = deskCard(page, ids.living).locator('.room-metric-value');
  set('room', {...room, costBasis: fields});
  await tick(page);
  const expected = ['1', '¥90,071,992,547,409.90', '¥90,071,992,547,409.90'];
  assert.deepEqual(await current.locator('.room-metric-value').allTextContents(), expected);
  await fits(page.locator('html'));
  await current.click();
  assert.deepEqual(await values.allTextContents(), expected);
  assert.match(await values.last().getAttribute('title'), /核算截止 2026-12-12 00:36:50.*核算后新增消耗 ¥0\.00/u);
  await fits(page.locator('html'));
  for (const change of [{through: endedAt + 1}, {firstAt: endedAt - 1}, {orderCount: 0},
    {spendFen: total - 10, unmatchedSpendFen: 10}]) {
    set('room', {...room, costBasis: {...fields, ...change}});
    await tick(page);
    assert.equal(await values.last().innerText(), '等待同步');
  }
  set('room', {...room, orderCount: 0, costBasis: {...fields, orderCount: 0}});
  await tick(page);
  assert.equal(await values.last().innerText(), '无实单');
  assert.deepEqual(events('/api/inspection'), []);
  assertReadOnlyInspection(events);
});

test('企业乙房间详情按订单来源与主播信息提示缺失原因，昵称下仍展示明确实单和成本', options, async t => {
  const {page, set, events} = await fixture(t, mobile);
  const room = {anchorName: null, orderCount: null, ordersAt: null, partial: true, accountIds: [ids.a]};
  const current = deskCard(page, ids.living);
  const orderTitle = () => current.locator('.room-metric-value').first().getAttribute('title');
  set('room', room);
  await tick(page);
  await card(page, /sample_a2026/u).getByText('订单未知', {exact: true}).waitFor();
  await openRoom(page, ids.living);
  await current.getByText('订单未知', {exact: true}).waitFor();
  assert.equal(await orderTitle(), '订单未知 · 待核对主播对应关系');
  set('health', {ordersEnabled: false});
  await tick(page);
  assert.equal(await orderTitle(), '订单未知 · 订单服务未启用');
  set('health', {ordersEnabled: true});
  set('room', {...room, anchorName: '主播甲'});
  await tick(page);
  assert.equal(await orderTitle(), '订单未知 · 待核对订单数据');
  const aligned = Date.now();
  set('snapshotAt', aligned);
  set('room', {...room, orderCount: 4, ordersAt: aligned, sessionSpendFen: 12344, partial: false});
  await tick(page);
  assert.match(await current.locator('.room-title').innerText(), /示例甲/u);
  assert.match(await orderTitle(), /实单更新/u);
  assert.deepEqual(await current.locator('.room-metric-value').allTextContents(), ['4', '¥123.44', '¥30.86']);
  assert.doesNotMatch(await current.innerText() + await orderTitle(), /订单未知|无实单|待核对/u);
  await fits(page.locator('html'));
  assert.deepEqual(events('/api/inspection'), []);
  assertReadOnlyInspection(events);
});

test('共用广告户缺少当前抖音号的分版日报时，场次保留本场消耗且当日累计显示未知', options, async t => {
  const {page, set} = await deskFixture(t, desktop);
  const awemes = [{awemeId: aweme}, {awemeId: 'sample_b13'}];
  const other = {awemeId: 'sample_b13', marketing: 8000, standard: 0};
  const account = {awemes, costFen: 10000};
  set('room', {sessionSpendFen: 2000, spendByAccount: [
    {accountId: ids.a, fen: 2000, at: Date.now()}, {accountId: ids.c, fen: 0, at: Date.now()},
  ]});
  const cells = page.locator('#detail-data tbody tr').filter({hasText: ids.a}).locator('td.table-num');
  for (const editionDailySpend of [undefined, [other]]) {
    set('account', {...account, editionDailySpend});
    await tick(page);
    assert.deepEqual(await cells.allTextContents(), ['¥20.00', '未知']);
  }
  set('account', {...account, awemes: [awemes[0]]});
  await tick(page);
  assert.deepEqual(await cells.allTextContents(), ['¥20.00', '整户 ¥100.00']);
  set('account', {...account, editionDailySpend: [other, {awemeId: aweme, marketing: 0, standard: 0}]});
  await tick(page);
  assert.equal(await cells.last().innerText(), '¥0.00');
  set('account', {...account, editionDailySpend: [other, {awemeId: aweme, marketing: 2000, standard: 0}]});
  await tick(page);
  assert.equal(await cells.last().innerText(), '¥20.00');
  await action(page, '全部授权户').click();
  assert.equal(await cells.last().innerText(), '¥100.00');
});

test('企业乙本场消耗与当日累计分列，托管仅对同场官方零消耗且缺日报的非操作户补足证据', options, async t => {
  const {page, set, events, inspect} = await deskFixture(t, desktop);
  const now = Date.now();
  const paid = {accountId: ids.a, fen: 12345, at: now}, zero = {accountId: ids.c, fen: 0, at: now};
  const room = {spendByAccount: [paid, zero]};
  const absent = {stale: true, costAt: null, costFen: null, detailAt: null, detailOmitted: false};
  set('otherAccount', {...absent, detail: null});
  set('room', room);
  await tick(page);
  const table = page.getByRole('table', {name: '广告户列表'});
  await assertAccountList(page, [ids.a]);
  const row = id => table.locator('tbody tr').filter({hasText: id});
  assert.deepEqual(await row(ids.a).locator('td.table-num').allTextContents(), ['¥123.45', '整户 ¥180.00']);
  await tab(page, '智擎项目');
  await page.locator('#detail-account').selectOption(ids.c);
  const status = page.locator('#table-context');
  await status.getByText('明细待采集').waitFor();
  assert.doesNotMatch(await status.innerText(), /过期/u);
  set('otherAccount', absent);
  await tab(page, '广告户列表');
  await switchRoom(page, ids.paused);
  await assertAccountList(page, []);
  await action(page, '全部授权户').click();
  await assertAccountList(page, [ids.a, ids.b]);
  assert.deepEqual(await row(ids.b).locator('td.table-num').allTextContents(), ['未知', '¥180.00']);
  await switchRoom(page, ids.living);
  const manager = await openRecords(page);
  const request = legacyRequest({edition: 'marketing', id: ids.unit, enable: false, pause: true});
  for (const [invalid, other, main] of [
    [{spendByAccount: []}], [{spendByAccount: [zero]}], [{spendByAccount: [zero, zero]}],
    [{spendByAccount: [paid, {...zero, accountId: ids.b}]}],
    [{spendByAccount: [paid, {...zero, at: now - 120_000}]}], [{spendByAccount: [paid, {...zero, at: now + 60_000}]}],
    [{spendByAccount: [paid, {...zero, fen: null}]}], [{sessionSpendFen: 12346, spendByAccount: [paid, {...zero, fen: 1}]}],
    [{...room, sessionSpendFen: 12344}], [{...room, partial: true}],
    [room, {...absent, awemes: [{awemeId: aweme}, {awemeId: aweme}]}],
    [room, {...absent, costFen: 1}], [room, {...absent, costAt: now}],
    [{sessionSpendFen: 0, spendByAccount: [{...paid, fen: 0}, zero]}, absent, {costAt: null, costFen: null}],
  ]) {
    set('room', invalid);
    set('otherAccount', other ?? absent);
    set('account', main ?? {});
    assert.throws(() => inspect(request), {status: 409}, JSON.stringify([invalid, other, main]));
  }
  assert.deepEqual(events('/api/managed'), [{action: 'status'}]);
  set('account', {});
  set('room', room);
  set('otherAccount', absent);
  assert.equal(inspect(request).baseline.dailyReports.get(ids.c).costFen, null);
  await legacyStart(page, request);
  await action(manager, '刷新状态').click();
  await manager.getByText('托管中', {exact: true}).waitFor();
  await action(manager, '停止托管').click();
  await manager.getByText('已停止', {exact: true}).waitFor();
  set('room', {spendByAccount: [{...paid, fen: 12344}, {...zero, fen: 1}]});
  set('otherAccount', {});
  const initial = inspect(request).baseline;
  set('room', room);
  set('otherAccount', absent);
  assert.throws(() => inspect(request, initial), {status: 409});
  assert.equal(await manager.locator('#managed-targets input,#managed-start').count(), 0);
  assert.equal(events('/api/managed').filter(body => body.action === 'start').length, 1);
  assert.deepEqual(events('write'), []);
});

test('企业乙大屏 304 户同名筛选、映射姓名与昵称、未开播抖音号关注、切场与按户调控权限', options, async t => {
  const {page, events, set, watch} = await fixture(t, {...desktop, width: 1920, height: 1080, extraAccounts: 301});
  const now = Date.now();
  set('room', {spendByAccount: [{accountId: ids.a, fen: 12345, at: now}, {accountId: ids.c, fen: 0, at: now}]});
  set('secondRoom', {spendByAccount: [{accountId: ids.b, fen: 12345, at: now}]});
  await tick(page);
  const search = page.getByRole('searchbox', {name: '筛选直播场次'});
  await search.fill('示例甲');
  assert.equal(await page.locator('#room-grid button').count(), 2);
  await search.fill('播乙');
  await card(page, /主播乙.*示例甲/u).waitFor();
  assert.equal(await page.locator('#room-grid button').count(), 1);
  await page.locator('#open-desk').click();
  await assertDesk(page, ids.paused);
  await assertAccountList(page, [ids.b]);
  await backToOverview(page);
  assert.equal(await search.inputValue(), '播乙');
  await search.fill('主播甲');
  await openRoom(page, ids.living);
  await assertAccountList(page, [ids.a]);
  await action(page, '全部授权户').click();
  await assertAccountList(page, [ids.a, ids.c, ids.b]);
  assert.deepEqual(await page.locator('#detail-data tbody td.table-num:not(:last-child)').allTextContents(), ['¥123.45', '¥0.00', '—']);
  const filter = page.getByRole('searchbox', {name: '筛选明细广告户'});
  await filter.fill('主播丙');
  await assertAccountList(page, []);
  await tab(page, '智擎项目');
  const select = page.getByLabel('当前广告户', {exact: true});
  assert.equal(await select.inputValue(), '8800000000000000001');
  await filter.clear();
  assert.equal(await select.locator('option').count(), 304);
  for (const [query, id] of [['未开播昵称', '8800000000000000001'], ['offline_anchor', '8800000000000000001'],
    ['8800000000000000300', '8800000000000000300']]) {
    await filter.fill(query);
    assert.equal(await select.locator('option').count(), 1);
    assert.equal(await select.inputValue(), id);
  }
  await page.locator('#table-context').getByText('明细待采集', {exact: true}).waitFor();
  await backToOverview(page);
  await action(page, '管理关注').click();
  const watchDialog = page.getByRole('dialog', {name: '管理个人关注'});
  const watchSearch = watchDialog.getByRole('searchbox');
  assert.equal(await watchDialog.getByRole('checkbox').count(), 3);
  await watchSearch.fill('示例甲');
  assert.equal(await watchDialog.getByRole('checkbox').count(), 2);
  await watchSearch.fill('主播甲');
  assert.equal(await watchDialog.getByRole('checkbox').count(), 1);
  await watchDialog.getByRole('checkbox', {name: /示例甲.*主播甲.*sample_a2026/u}).check();
  await watchSearch.fill('8800000000000000300');
  await watchDialog.getByText('没有符合条件的抖音号。').waitFor();
  assert.ok(await action(watchDialog, '选择筛选结果').isDisabled());
  await watchSearch.fill('主播丙');
  await watchDialog.getByRole('checkbox', {name: /未开播昵称.*offline_anchor.*未在播/u}).waitFor();
  await action(watchDialog, '选择筛选结果').click();
  await watchSearch.fill('@OFFLINE_ANCHOR');
  assert.equal(await watchDialog.getByRole('checkbox', {checked: true}).count(), 1);
  await action(watchDialog, '保存关注').click();
  await page.getByText('已关注 2 个抖音号。').waitFor();
  assert.deepEqual(watch().sort(), ['offline_anchor', aweme]);
  await page.getByRole('button', {name: '个人关注 1'}).waitFor();
  await action(page, '管理关注').click();
  await action(watchDialog, '仅看已选').click();
  await watchDialog.getByText('已选 2 个抖音号', {exact: true}).waitFor();
  assert.equal(await watchDialog.getByRole('checkbox', {checked: true}).count(), 2);
  assert.equal(await watchDialog.getByRole('checkbox').count(), 2);
  await action(watchDialog, '仅看已选').click();
  await action(watchDialog, '清空选择').click();
  await watchDialog.getByRole('searchbox').fill('主播乙');
  await action(watchDialog, '选择筛选结果').click();
  await action(watchDialog, '保存关注').click();
  await page.getByText('已关注 1 个抖音号。').waitFor();
  assert.deepEqual(watch(), [paused.awemeId]);
  await openRoom(page, ids.living);
  await action(page, '场次关联户').click();
  await tab(page, '智擎项目');
  assert.deepEqual(await select.locator('option').allTextContents(), [ids.a, ids.c].map(id => '同名合成广告户 · ' + id));
  await select.selectOption(ids.c);
  await page.locator('#control-access').getByText('只读', {exact: true}).waitFor();
  assert.equal(await action(page, '正式启停 示例甲智擎项目').count(), 0);
  await switchRoom(page, ids.paused);
  await action(page, '正式启停 示例甲智擎项目').waitFor();
  assert.equal(await select.inputValue(), ids.b);
  set('secondRoom', {anchorName: null, orderCount: null, ordersAt: null, partial: true});
  await tick(page);
  await deskCard(page, ids.paused).getByText('订单未知').waitFor();
  await backToOverview(page);
  assert.equal(await search.inputValue(), '主播甲');
  await search.clear();
  await card(page, /示例甲.*sample_b13/u).getByText('订单未知').waitFor();
  assert.deepEqual(events('/api/operation'), []);
  assert.deepEqual(events('/api/managed'), []);
  await fits(page.locator('html'));
});

test('企业乙撤权、下播、过期和缺失读数阻止调控，未提交的原授权失效', options, async t => {
  const {page, events, get, set} = await deskFixture(t, desktop);
  await tab(page, '智擎项目');
  const edit = action(page, '修改比例 年龄溢价');
  await edit.waitFor();
  const detail = get('detail');
  for (const [key, change] of [['account', {stale: true}], ['account', {detailAt: Date.now() - 180_000}],
    ['room', {status: 'END', endedAt: Date.now()}], ['room', {observedAt: Date.now() - 180_000}],
    ['health', {detailTruncated: true}], ['account', {detailPartial: true}]]) {
    set(key, change);
    await tick(page);
    await edit.waitFor({state: 'hidden'});
    assert.equal(await page.getByRole('button', {name: /正式启停/u}).count(), 0);
    set(key, null);
  }
  for (const patch of [{cpaBidRate: 9}, {deepBidRate: 12}, {settingType: null}, {status: 'DELETED'},
    {cpaRateOnly: false}, {cpaRateOnly: undefined}, {rate: 4, cpaBidRate: 4}, {rate: 51, cpaBidRate: 51},
    {rate: 7.001, cpaBidRate: 7.001},
    {status: null}, {status: 'UNKNOWN', reasons: ['ENABLE']}, {reasons: ['PROJECT_DELETED']},
    {reasons: ['PROJECT_TERMINATED']}, {reasons: ['PROJECT_COMPLETED']},
    {reasons: ['DISABLE_BY_QUOTA']}, {enabled: false, reasons: []}, {reasons: ['ENABLE', 'DISABLE']}]) {
    set('detail', {...detail, tasks: [{...detail.tasks[0], ...patch}]});
    await tick(page);
    assert.equal(await edit.count(), 0);
    if (patch.reasons?.includes('PROJECT_COMPLETED')) await page.locator('#detail-data').getByText('父项目已完成').waitFor();
  }
  set('detail', detail);
  await tick(page);
  await edit.click();
  const dialog = page.getByRole('dialog', {name: '修改定向溢价比例'});
  await dialog.getByLabel('目标溢价比例（%）').fill('45');
  const prepared = page.waitForResponse(response => response.url().endsWith('/api/operation'));
  await action(dialog, '核对调控').click();
  const ticket = await (await prepared).json();
  assert.equal(ticket.state, 'prepared', JSON.stringify(ticket));
  await dialog.getByText('待确认', {exact: true}).waitFor();
  assert.ok(await dialog.getByRole('checkbox').isVisible(), await dialog.innerText());
  await dialog.getByRole('checkbox').check();
  set('grants', []);
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await page.locator('#operation-context').innerText(), '');
  assert.equal(await action(page, '托管记录').count(), 0);
  assert.equal(await edit.count(), 0);
  assert.deepEqual(events('/api/operation').map(row => row.action), ['prepare']);
  assert.deepEqual(events('write'), []);
});

test('企业乙演示快照即使附带控制户号也只显示预演', options, async t => {
  const {page, events, set} = await fixture(t, {...mobile, demo: true});
  assert.ok(await action(page, '场次复盘').isEnabled());
  assert.deepEqual(events('/api/archive'), []);
  set('health', inspectionHealth);
  await openRoom(page, ids.living);
  await tab(page, '智擎项目');
  await action(page, '预演启停 年龄溢价').waitFor();
  assert.equal(await page.getByRole('button', {name: /页面核对/u}).count(), 0);
  assert.deepEqual(events('/api/inspection'), []);
  assert.deepEqual(events('/inspection-source'), []);
  assert.equal(await page.getByRole('button', {name: /托管记录|正式启停|修改比例|调控历史/u}).count(), 0);
  assert.deepEqual(events('/api/operation'), []);
  assert.deepEqual(events('/api/managed'), []);
  assert.deepEqual(events('/api/personal'), []);
  assert.equal(await action(page, '个人目标与只读分析').count(), 0);
  assert.deepEqual(events('/api/decisions'), []);
  assert.equal(await action(page, '托管决策记录').count(), 0);
  await action(page, '服务状态').click();
  await page.locator('#health-local').getByText('可读 3 户，可调控 0 户', {exact: true}).waitFor();
  assert.ok(await page.locator('#health-desktop').isHidden());
  await closeDialog(page.getByRole('dialog', {name: '服务状态'}));
  await fits(page.locator('html'));
});

test('企业乙确认时原始比例变化会中止授权，按原请求检查取消记录，手动取消同样不写广告', options, async t => {
  const {page, events, get, set} = await deskFixture(t, desktop);
  await tab(page, '智擎项目');
  await action(page, '正式启停 年龄溢价').click();
  const toggle = page.getByRole('dialog', {name: '正式启停'});
  await toggle.getByRole('radio', {name: '暂停'}).check();
  await action(toggle, '核对调控').click();
  await action(toggle, '取消授权').click();
  await toggle.getByText('已取消', {exact: true}).waitFor();
  await closeDialog(toggle);
  await action(page, '修改比例 年龄溢价').click();
  const dialog = page.getByRole('dialog', {name: '修改定向溢价比例'});
  await dialog.getByLabel('目标溢价比例（%）').fill('32');
  await action(dialog, '核对调控').click();
  await dialog.getByRole('checkbox').check();
  const detail = get('detail');
  detail.tasks[0].rate = detail.tasks[0].cpaBidRate = 21;
  detail.tasks[0].bidFen = 45375;
  set('detail', detail);
  await action(dialog, '确认执行').click();
  await dialog.getByText(/已变化，请核对原请求/u).waitFor();
  assert.equal(await action(dialog, '确认执行').count(), 0);
  await action(dialog, '查看调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史'});
  await history.getByText('已取消', {exact: true}).nth(1).waitFor();
  assert.deepEqual(events('/api/operation').map(row => row.action), ['prepare', 'cancel', 'prepare', 'confirm', 'history']);
  assert.deepEqual(events('center').map(row => row.action), ['prepare', 'cancel', 'prepare', 'cancel', 'history']);
  assert.deepEqual(events('write'), []);
});

test('企业乙按整数读取溢价浮点尾差，手工确认边界值仅传百分数并保持原开关和预算', options, async t => {
  const {page, events, get, set} = await deskFixture(t, desktop);
  const detail = get('detail');
  const original = detail.tasks[0];
  original.cpaBidRate = original.rate = 7.000000000000001;
  original.bidFen = 40125;
  set('detail', detail);
  await tab(page, '智擎项目');
  for (const [previous, rate] of [[7, 5], [5, 50], [50, 30]]) {
    await action(page, '修改比例 年龄溢价').click();
    const dialog = page.getByRole('dialog', {name: '修改定向溢价比例'});
    await dialog.getByText(previous + '%', {exact: true}).waitFor();
    await dialog.getByLabel('目标溢价比例（%）').fill(String(rate));
    await action(dialog, '核对调控').click();
    await dialog.getByText(`${previous}% → ${rate}%`, {exact: true}).waitFor();
    assert.ok(await action(dialog, '确认执行').isDisabled());
    await dialog.getByRole('checkbox').check();
    const synced = page.waitForResponse(response => response.url().endsWith('/api/state'));
    await action(dialog, '确认执行').click();
    await dialog.getByText('已核实', {exact: true}).waitFor();
    await synced;
    await closeDialog(dialog);
    await page.getByRole('row').filter({hasText: ids.task}).getByText(rate + '%', {exact: true}).waitFor();
    assert.deepEqual(get('detail').tasks[0], {...original, rate, cpaBidRate: rate, bidFen: 375 * (100 + rate)});
  }
  assert.deepEqual(events('/api/operation').filter(row => row.action === 'prepare'), [5, 50, 30].map(rate =>
    ({action: 'prepare', target: {accountId: ids.a, roomId: ids.living, id: ids.task, edition: 'task', rate}})));
  assert.deepEqual(events('write'), [5, 50, 30].map(rate =>
    ({accountId: ids.a, id: ids.task, projectId: ids.project, edition: 'task', layer: 'task', rate})));
});

test('企业乙人工调幅逐项核价，原价取整、目标必须整分，回读出价或项目基价变化保持未决', options, async t => {
  const {page, get, set, events} = await deskFixture(t, desktop);
  const detail = get('detail');
  const prices = (base, bid) => ({...detail, standard: [{...detail.standard[0], bidFen: base}],
    tasks: [{...detail.tasks[0], bidFen: bid}]});
  await tab(page, '智擎项目');
  const edit = action(page, '修改比例 年龄溢价');
  await edit.waitFor();
  for (const [base, bid] of [[37500, 45001], [0, 45000], [37500, null], [null, 45000],
    [6_000_000_000_000_000, 7_200_000_000_000_000]]) {
    set('detail', prices(base, bid));
    await tick(page);
    await page.getByText('原出价待核实，禁止调幅').waitFor();
    assert.equal(await edit.count(), 0);
    assert.equal(await action(page, '正式启停 年龄溢价').count(), 1);
  }
  set('detail', prices(37504, 45005));
  set('deferred', true);
  await tick(page);
  await edit.click();
  const dialog = page.getByRole('dialog', {name: '修改定向溢价比例'});
  await dialog.getByText('¥450.05', {exact: true}).waitFor();
  const input = dialog.getByLabel('目标溢价比例（%）');
  await input.fill('21');
  await dialog.getByText(/目标计算出价须为安全范围内的整数分/u).waitFor();
  assert.ok(await action(dialog, '核对调控').isDisabled());
  assert.deepEqual(events('/api/operation'), []);
  await input.fill('25');
  await dialog.getByText(/新出价为 ¥468\.80/u).waitFor();
  await action(dialog, '核对调控').click();
  await dialog.getByRole('checkbox').check();
  await action(dialog, '确认执行').click();
  await dialog.getByText('未决', {exact: true}).waitFor();
  const submitted = get('submitted');
  for (const [base, bid, state] of [[37504, 46881, 'pending'], [38000, 47500, 'pending'], [37504, 46880, 'verified']]) {
    const changed = structuredClone(submitted);
    changed.standard[0].bidFen = base;
    changed.tasks[0].bidFen = bid;
    set('detail', changed);
    const reply = page.waitForResponse(response => response.url().endsWith('/api/operation'));
    await action(dialog, '只读复核').click();
    assert.equal((await (await reply).json()).state, state);
    await dialog.getByText(state === 'verified' ? '已核实' : '未决', {exact: true}).waitFor();
  }
  assert.deepEqual(events('write'), [{accountId: ids.a, edition: 'task', projectId: ids.project, id: ids.task, layer: 'task', rate: 25}]);
  assert.deepEqual(events('/api/operation').map(body => body.action), ['prepare', 'confirm', 'review', 'review', 'review']);
});

function pairedRoom(through, spendFen, orderCount) {
  const other = Math.floor(spendFen / 4);
  return {observedAt: through, ordersAt: through, sessionSpendFen: spendFen, orderCount,
    spendByAccount: [{accountId: ids.a, at: through, fen: spendFen - other}, {accountId: ids.c, at: through, fen: other}],
    costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
}

test('企业乙工作台仅主动展开时读取本机托管决策，重启保留记录，切场、撤权及关联户变化清空原内容', options, async t => {
  const {page, set, events, restartDesk} = await deskFixture(t, mobile);
  set('serverAhead', 1986);
  set('leadHeader', '1986');
  await tick(page);
  const panel = page.locator('#room-insights');
  const toggle = action(panel, '托管决策记录');
  const list = panel.getByRole('region', {name: '本场托管决策记录'});
  const entries = list.getByRole('article');
  const empty = panel.getByText('本机近 7 天暂无该场次的托管决策记录。', {exact: true});
  const requests = () => events('/api/decisions');
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(requests(), []);
  await legacyStart(page, adjust(15));
  const manager = await openRecords(page);
  await manager.getByRole('article').waitFor();
  await action(manager, '刷新状态').click();
  await manager.getByText('已停止', {exact: true}).waitFor();
  await closeDialog(manager);
  const {requestId} = events('center').find(row => row.action === 'prepare');
  assert.deepEqual(requests(), []);
  const show = async () => {
    await toggle.click();
    await list.getByText(`请求号 ${requestId}`, {exact: true}).waitFor();
    assert.equal(await entries.count(), 2);
    await entries.first().getByText('结果待核实', {exact: true}).waitFor();
    await entries.first().getByText(/按原请求号复核，勿重复提交/u).waitFor();
    await entries.last().getByText('提交前决策', {exact: true}).waitFor();
    for (const line of [`广告户 ${ids.a}`, `智擎定向溢价任务 ${ids.task}`, '调整溢价 20% → 15%',
      '当时目标 · 实单成本 ¥41.07/单 · 出单 12 单', '决策依据 · 本场消耗 ¥123.45 · 实单 4 单']) {
      assert.equal(await list.getByText(line, {exact: true}).count(), 2, line);
    }
    assert.equal(await list.locator('input, button, a').count(), 0);
    assert.doesNotMatch(await list.innerText(), /fixture-main|主播甲|示例甲|指令原文/u);
    await fits(list);
  };
  const cleared = async () => {
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await panel.locator('#insight-decisions article').count(), 0);
    assert.ok(!(await panel.textContent()).includes(requestId));
  };
  await show();
  await tick(page);
  assert.equal(await entries.count(), 2);
  assert.deepEqual(requests(), [{roomId: ids.living}]);
  const commands = events('center');
  const managed = events('/api/managed');
  await restartDesk();
  await page.reload();
  await openRoom(page, ids.living);
  await toggle.waitFor();
  await cleared();
  assert.deepEqual(requests(), [{roomId: ids.living}]);
  await show();
  await switchRoom(page, ids.paused);
  await cleared();
  await toggle.click();
  await empty.waitFor();
  await switchRoom(page, ids.living);
  await cleared();
  await show();
  set('grants', [ids.b]);
  await tick(page);
  assert.equal(await toggle.count(), 0);
  assert.equal(await panel.locator('#insight-decisions').count(), 0);
  assert.ok(!(await panel.textContent()).includes(requestId));
  set('grants', [ids.a, ids.b]);
  await tick(page);
  await cleared();
  await show();
  set('room', {accountIds: [ids.a]});
  await tick(page);
  await cleared();
  await toggle.click();
  await empty.waitFor();
  set('account', {awemes: []});
  await tick(page);
  assert.equal(await toggle.count(), 0);
  assert.equal(await panel.locator('#insight-decisions').count(), 0);
  assert.deepEqual(requests(), [ids.living, ids.living, ids.paused, ids.living, ids.living, ids.living].map(roomId => ({roomId})));
  assert.deepEqual(events('/api/personal'), []);
  assert.deepEqual(events('/api/operation'), []);
  assert.deepEqual(events('/api/managed'), managed);
  assert.deepEqual(events('center'), commands);
  assert.deepEqual(events('write'), [{accountId: ids.a, edition: 'task', projectId: ids.project, id: ids.task, layer: 'task', rate: 15}]);
});

test('手机端保留旧版单次调幅记录，模型仅选匿名方案，调幅一次后停止并按原请求核实', options, async t => {
  const {page, events, get, set, inspect} = await deskFixture(t, mobile);
  set('grants', [ids.a, ids.b, ids.c]);
  const reported = pairedRoom(Date.now(), 12345, 4);
  set('room', {...reported, trend: [{at: Date.now() - 60_000, sessionSpendFen: 10980, orderCount: 3, partial: false}]});
  await tick(page);
  for (const invalid of [20, 14, 26, 5, 51, 20.5, '2e1', 0]) assert.throws(() => inspect(adjust(invalid)), {status: 400});
  assert.throws(() => inspect({...adjust(25), targetCostFen: 3000}), {status: 409});
  assert.ok(inspect({...adjust(15), targetCostFen: 3000}).objects[0].允许单次调幅);
  assert.deepEqual(events('/api/managed'), []);
  await legacyStart(page, adjust(25), true);
  await legacyStart(page, adjust(15));
  const manager = await openRecords(page);
  await page.setViewportSize({width: 320, height: 720});
  await fits(manager);
  await fits(page.locator('html'));
  const record = manager.getByRole('article').filter({hasText: ids.a});
  await record.waitFor();
  await action(manager, '刷新状态').click();
  await record.getByText('已停止', {exact: true}).waitFor();
  await record.getByText(/已操作 1 \/ 1 次/u).waitFor();
  const target = {edition: 'task', id: ids.task, rateLimit: {from: 20, to: 15}};
  assert.deepEqual(events('/api/managed').filter(row => row.action === 'start').slice(1), [{action: 'start', roomId: ids.living,
    accountId: ids.a, model: 'fixture-main', targetCostFen: 4107, targetOrders: 12, maxActions: 1, durationMinutes: 30, targets: [target]}]);
  const commands = events('center');
  assert.deepEqual(commands.filter(row => row.action === 'claimManaged').map(row => [row.targets, row.maxActions]), [[[target], 1]]);
  assert.deepEqual(commands.filter(row => row.action === 'prepare').map(row => [row.source, row.target]),
    [['managed', {accountId: ids.a, roomId: ids.living, id: ids.task, edition: 'task', rate: 15}]]);
  assert.equal(commands.filter(row => row.action === 'commit').length, 1);
  assert.deepEqual(events('/api/operation'), []);
  assert.deepEqual(events('write'), [{accountId: ids.a, edition: 'task', projectId: ids.project, id: ids.task, layer: 'task', rate: 15}]);
  assert.equal(get('detail').tasks[0].bidFen, 43125);
  assert.equal(get('detail').tasks[0].enabled, true);
  const decisions = events('analysis');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].evidence.当日授权对象[0].允许单次调幅, true);
  assert.equal(decisions[0].evidence.核算截止时间毫秒, reported.costBasis.through);
  assert.equal(decisions[0].evidence.核算实单数, 4);
  assert.equal(decisions[0].evidence.核算消耗分, 12345);
  assert.equal(decisions[0].evidence.核算后新增消耗分, 0);
  for (const text of [ids.a, ids.task, ids.project, 'rateLimit', '允许开启', '允许暂停', '目标比例']) {
    assert.ok(!JSON.stringify(decisions).includes(text));
  }
  await action(record, '调控历史').click();
  const history = page.getByRole('dialog', {name: '调控历史'});
  await history.getByText('已核实', {exact: true}).waitFor();
  await history.getByText(/20% → 15%/u).waitFor();
  const effect = history.locator('.insight-change');
  await effect.getByText('调幅后观察 · 观察中', {exact: true}).waitFor();
  assert.match(await effect.innerText(), /观察截止 .*（北京时间）.*回读用时/u);
  assert.match(await effect.innerText(), /等待回读和数据覆盖后再判断。整场变化不能归因于单次调控。/u);
  assert.equal(await effect.locator('.insight-change-column').count(), 6);
  await fits(history);
  set('managedIds', []);
  await page.reload();
  await openRoom(page, ids.living);
  const reopened = await openRecords(page);
  await action(reopened.getByRole('article').filter({hasText: ids.a}), '调控历史').click();
  await history.getByText('缺少对应的场次观察数据，暂不判断效果。', {exact: true}).waitFor();
  assert.equal(await effect.count(), 0);
  assert.deepEqual(events('/api/operation'), [{action: 'history', accountId: ids.a}, {action: 'history', accountId: ids.a}]);
  assert.deepEqual(events('/api/personal'), []);
  await fits(history);
});

test('旧授权调幅仍核对开关、预算、整分和实单同步，大屏无法从托管记录重新提交', options, async t => {
  const {page, events, set, get, inspect} = await deskFixture(t, {...desktop, width: 1920, height: 1080});
  set('grants', [ids.a, ids.b, ids.c]);
  const manager = await openRecords(page);
  const original = get('detail');
  const update = (room, parentChange, taskChange) => {
    set('room', {...pairedRoom(Date.now(), room.sessionSpendFen ?? 12345, room.orderCount ?? 4), ...room});
    set('detail', {...original, standard: [{...original.standard[0], ...parentChange}], tasks: [{...original.tasks[0], ...taskChange}]});
  };
  for (const [parentChange, taskChange] of [[{enabled: false}, {}], [{}, {enabled: false, reasons: ['DISABLE']}],
    [{budgetFen: 1540}, {}], [{spendFen: null}, {}], [{}, {spendFen: null}], [{}, {paid: null}],
    [{}, {budgetFen: null}], [{}, {budgetFen: 254}], [{}, {bidFen: 45001}], [{}, {cpaRateOnly: false}]]) {
    update({}, parentChange, taskChange);
    assert.throws(() => inspect(adjust(25)), {status: 409}, JSON.stringify([parentChange, taskChange]));
  }
  update({}, {bidFen: 37504}, {bidFen: 45005});
  assert.throws(() => inspect(adjust(21)), {status: 409});
  assert.ok(inspect(adjust(25)).objects[0].允许单次调幅);
  update({orderCount: 0, sessionSpendFen: 0}, {}, {});
  assert.throws(() => inspect(adjust(25)), {status: 409});
  assert.ok(inspect(adjust(15)).objects[0].允许单次调幅);
  update({ordersAt: Date.now() - 2000}, {}, {});
  assert.throws(() => inspect(adjust(25)), {status: 409});
  update({}, {}, {});
  assert.ok(inspect(adjust(25)).objects[0].允许单次调幅);
  await fits(manager);
  update({}, {bidFen: 38000}, {bidFen: 45600});
  assert.equal(await manager.locator('#managed-rate-task,#managed-consent,#managed-start').count(), 0);
  assert.equal(await manager.getByRole('button', {name: /启动|调幅/u}).count(), 0);
  assert.deepEqual(events('/api/managed'), [{action: 'status'}]);
  assert.deepEqual(events('write'), []);
});
