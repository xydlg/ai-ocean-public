import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import test from 'node:test';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {openPrivateDb} from '../src/dashboard/store.mjs';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {createControl} from '../src/simple/control.mjs';
import {proofFor} from '../src/simple/modes.mjs';
import {switchReadings} from './helpers/simple-switch-readings.mjs';

const account = {company: 'orgalpha', accountId: '810000001'};
const other = {company: 'orgbravo', accountId: '810000002'};
const projectId = '0008';
const scope = {projectIds: [projectId], allowEnable: true, allowPause: true};
const decision = {projectId, action: 'pause', reason: '同户连续归因付费仍需复核'};
const rawKey = Symbol.for('ai-ocean.simple.rawStandard');
const minute = 60_000;
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const allowed = () => true;

function localDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-ai-control-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function isolateLedger(t, directory) {
  const codexFixtures = join(directory, 'fixture-codex'), knowledge = join(directory, 'fixture-facts.sqlite3');
  for (const [name, value] of Object.entries({CODEX_HOME: codexFixtures, OCEANENGINE_KNOWLEDGE_DB: knowledge})) {
    const prior = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
  }
  return join(codexFixtures, 'oceanengine-ad-monitor-public/0.2e/sessions.sqlite3');
}

function switchFrame(owner, platformAt, spend) {
  const local = new Date(platformAt + 8 * 3600_000).toISOString();
  const updated = local.slice(5, 10) + ' ' + local.slice(11, 16) + '更新';
  const day = local.slice(0, 10), capturedAt = platformAt + 1000;
  const raw = {...owner, day, updated, capturedAt: new Date(capturedAt).toISOString(),
    pageUpdates: [{page: 1, updated}], projects: [{id: projectId, name: '本地项目', switchOn: true,
      spend, pay: 0, impr: 150, clicks: 6, budget: '300元', bid: 30, materials: [], materialCount: 0}]};
  const frame = {...owner, statDate: day, browserEditions: {standard: {capturedAt, status: 'ok',
    projects: [{id: projectId, enabled: true, spendFen: spend * 100, paid: 0}]}}};
  Object.defineProperty(frame, rawKey, {value: raw});
  return frame;
}

test('升级旧 SQLite 收据时只按原户、场次和键独立回读，不回收另一主播的授权', async t => {
  const directory = localDirectory(t);
  const db = openPrivateDb(directory, 'simple-control.sqlite3');
  db.exec(`CREATE TABLE grants(id TEXT PRIMARY KEY);
    CREATE TABLE switch_receipts(id TEXT PRIMARY KEY,company TEXT NOT NULL,account_id TEXT NOT NULL,
      request TEXT NOT NULL,status TEXT NOT NULL)`);
  const request = {key: 'old-unsettled', sessionId: 'old-session', accountId: account.accountId, projectId, enabled: false};
  db.prepare('INSERT INTO switch_receipts VALUES(?,?,?,?,?)')
    .run(request.key, account.company, account.accountId, JSON.stringify(request), 'uncertain');
  db.close();
  const seen = [], released = [];
  const book = {configure: async () => {}, end: async ({id}) => released.push(id), record: async () => ({})};
  const submit = async payload => {
    seen.push(payload);
    return {status: 'verified', observed: false};
  };
  const a = createControl({directory, anchorId: 'anchor-a', book, submit});
  const b = createControl({directory, anchorId: 'anchor-b', book, submit});
  try {
    const now = Date.now() - minute;
    const a1 = await a.open(account, scope, now), a2 = await a.open(other, scope, now);
    const b1 = await b.open(other, scope, now);
    assert.equal(await a.reconcile(other, undefined, allowed), null);
    assert.equal(await a.reconcile({...account, company: other.company}, undefined, allowed), null);
    assert.equal((await a.reconcile(account, undefined, () => false)).status, 'uncertain');
    assert.deepEqual(seen, []);
    assert.equal((await a.reconcile(account, undefined, allowed)).status, 'verified');
    assert.equal(await a.reconcile(account, undefined, allowed), null);
    assert.deepEqual(seen, [{...request, signal: undefined, reconcileOnly: true}]);
    await a.release(a1);
    assert.deepEqual(released, [a1.id]);
    await a.release();
    assert.deepEqual(released, [a1.id, a2.id]);
    assert.ok(await b.record(b1, switchFrame(other, now, 20)));
  } finally {
    a.close();
    b.close();
  }
});

test('重开后按原键独立回读，换绑后仍需核实同户授权且隐藏原主播的回执明细', async t => {
  const directory = localDirectory(t);
  const submitted = [];
  const book = {configure: async () => {}, end: async () => {}};
  const submit = async request => {
    submitted.push(request);
    return request.reconcileOnly ? {status: 'verified', observed: false} : {status: 'uncertain'};
  };
  const anchorId = 'anchor-a';
  const first = createControl({directory, anchorId, book, submit});
  const signal = new AbortController().signal;
  const now = Date.now();
  try {
    const grant = await first.open(account, scope, now);
    const result = await first.apply({grant, window: {roundId: 'original-window'}, decision, expected: true,
      expiresAt: now + minute, signal, checkAllowed: allowed, checkReportAccess: allowed});
    assert.equal(result.status, 'uncertain');
  } finally {
    first.close();
  }
  const second = createControl({directory, anchorId, book, submit});
  const newOwner = createControl({directory, anchorId: 'anchor-b', book, submit});
  try {
    await second.release();
    assert.deepEqual(await newOwner.reconcile(account, signal), {
      status: 'uncertain', note: '本户还有待核实的项目开关收据',
    });
    assert.equal((await newOwner.reconcile(account, signal, () => false)).status, 'uncertain');
    assert.equal(submitted.length, 1);
    const recovered = await newOwner.reconcile(account, signal, allowed);
    assert.deepEqual(recovered, {status: 'verified', note: '本户上一条开关已按原请求完成回读'});
    assert.equal(submitted.length, 2);
    assert.equal(submitted[1].key, submitted[0].key);
    assert.equal(submitted[1].sessionId, submitted[0].sessionId);
    assert.equal(submitted[1].reconcileOnly, true);
    assert.equal(submitted[1].onBrowserCommit, undefined);
    assert.equal(await second.reconcile(account, signal, allowed), null);
  } finally {
    second.close();
    newOwner.close();
  }
});

test('新旧开关收据均可在当前核实的房间按原键回读，房间收据缺少当前绑定时保留待核', async t => {
  const directory = localDirectory(t);
  const submitted = [];
  const book = {configure:async()=>{},end:async()=>{}};
  const submit = async request => {
    submitted.push(request);
    return request.reconcileOnly ? {status:'verified',observed:false} : {status:'uncertain'};
  };
  const anchorId = 'anchor-old', newId = 'anchor-new';
  const writer = createControl({directory,anchorId,book,submit});
  const reader = createControl({directory,anchorId:newId,book,submit});
  const fromRoom = {...account,anchorId,anchor:'原主播'};
  const currentRoom = {...account,anchorId:newId,anchor:'当前主播'};
  const now = Date.now();
  try {
    const grant = await writer.open(account,scope,now);
    for (const [index,roomBrowser] of [undefined,fromRoom].entries()) {
      const start = submitted.length;
      assert.equal((await writer.apply({grant,window:{roundId:'round-'+index},decision,expected:true,
        expiresAt:now+minute,checkAllowed:allowed,checkReportAccess:allowed,roomBrowser})).status,'uncertain');
      if (roomBrowser) assert.equal((await reader.reconcile(account,undefined,allowed)).status,'uncertain');
      assert.equal((await reader.reconcile(account,undefined,allowed,fromRoom)).status,'uncertain');
      assert.equal(submitted.length,start+1);
      assert.equal((await reader.reconcile(account,undefined,allowed,currentRoom)).status,'verified');
      const [sent,recovered] = submitted.slice(start);
      const {permissionSignal,checkAllowed,checkReportAccess,onBrowserCommit,...stored} = sent;
      assert.deepEqual(recovered,{...stored,roomBrowser:currentRoom,reconcileOnly:true});
    }
  } finally {
    writer.close();
    reader.close();
  }
});

test('本户原操作正在到达平台时，另一个授权不能提早回读并释放待核收据', async t => {
  const directory = localDirectory(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const submit = async request => {
    assert.equal(request.reconcileOnly, undefined);
    entered.resolve();
    await release.promise;
    return {status: 'verified', observed: false};
  };
  const book = {configure: async () => {}, end: async () => {}};
  const a = createControl({directory, anchorId: 'old-owner', book, submit});
  const b = createControl({directory, anchorId: 'new-owner', book, submit});
  const now = Date.now(), signal = new AbortController().signal;
  let applying;
  try {
    const grant = await a.open(account, scope, now);
    applying = a.apply({grant, window: {roundId: 'original-window'}, decision, expected: true,
      expiresAt: now + minute, signal, checkAllowed: allowed, checkReportAccess: allowed});
    await entered.promise;
    assert.equal((await b.reconcile(account, signal, allowed)).status, 'uncertain');
    release.resolve();
    assert.equal((await applying).status, 'verified');
    assert.equal(await b.reconcile(account, signal, allowed), null);
  } finally {
    release.resolve();
    await applying?.catch(() => {});
    a.close();
    b.close();
  }
});

test('真实平台账本以离线页面夹具完成开关，丢失回执后按原键核实，无重复点击', async t => {
  const now = Date.now(), origin = Math.floor(now / minute) * minute - minute;
  if (calendar.format(origin - minute) !== calendar.format(now)) {
    t.skip('北京时间刚跨日，等待同日可比的两个平台分钟');
    return;
  }
  const directory = localDirectory(t);
  const ledgerPath = isolateLedger(t, directory);
  const page = {enabled: true, clicks: 0, loseReadback: true};
  const useAccount = (request, run) => {
    assert.equal(request.accountId, account.accountId);
    return run(async (operation, fields) => {
      assert.equal(fields.projectId, projectId);
      if (operation === 'read') {
        if (page.clicks && page.loseReadback) throw new Error('离线夹具丢失回执');
        return {observed: page.enabled, disabled: false};
      }
      assert.equal(operation, 'click');
      assert.equal(fields.expected, page.enabled);
      assert.ok(fields.validForMs > 0);
      page.enabled = !page.enabled;
      page.clicks++;
      return {clicked: true};
    });
  };
  const keys = [];
  const submit = request => {
    keys.push({key: request.key, reconciliation: request.reconcileOnly === true});
    return setEnabled(request, {useAccount});
  };
  const signal = new AbortController().signal;
  const options = {directory, anchorId: 'actual-ledger', submit};
  const control = createControl(options);
  try {
    const grant = await control.open(account, scope, origin - minute);
    const baseline = await control.record(grant, switchFrame(account, origin - minute, 31), signal);
    assert.equal(baseline.roundId, null);
    const window = await control.record(grant, switchFrame(account, origin, 34), signal);
    assert.ok(window.roundId, '真实账本建立同户连续观测');
    assert.deepEqual(window.switchProjects, [projectId]);
    const args = {grant, window, decision, expected: true, expiresAt: now + minute,
      signal, checkAllowed: allowed, checkReportAccess: allowed};
    const first = await control.apply(args);
    assert.equal(first.status, 'uncertain', first.note);
    assert.equal(page.clicks, 1);

    page.loseReadback = false;
    const restarted = createControl(options);
    try {
      await restarted.release();
      const reread = await restarted.reconcile(account, signal, allowed);
      assert.equal(reread.status, 'verified', reread.note);
      assert.equal(reread.projectId, projectId);
      assert.equal(await restarted.reconcile(account, signal, allowed), null);
    } finally {
      restarted.close();
    }
    assert.deepEqual(keys, [{key: keys[0].key, reconciliation: false}, {key: keys[0].key, reconciliation: true}]);
    assert.equal(page.clicks, 1);
    const db = new DatabaseSync(ledgerPath, {readOnly: true});
    try {
      const receipt = db.prepare('SELECT accountId,projectId,actionKey,status,observed,dispatchedAt FROM actions').get();
      assert.deepEqual([receipt.accountId, receipt.projectId, receipt.actionKey, receipt.status, receipt.observed],
        [account.accountId, projectId, keys[0].key, 'verified', 'off']);
      assert.ok(receipt.dispatchedAt);
    } finally {
      db.close();
    }
  } finally {
    control.close();
  }
});

test('1.01 同户两源采集进入主播托管，真实账本派发并按原键回读暂停结果', async t => {
  const wall = Date.now(), start = Math.floor(wall / minute) * minute - 3 * minute + 1000;
  if (calendar.format(start) !== calendar.format(wall)) {
    t.skip('北京时间刚跨日，等待同日可比的两个平台分钟');
    return;
  }
  const directory = localDirectory(t), ledgerPath = isolateLedger(t, directory);
  const anchorId = 'switch-01', clocks = new Set(), inputs = [], issued = [];
  const page = {enabled: true, clicks: 0, lostReadback: true};
  let now = start;
  const capture = (fields = {}) => switchReadings({scope: account, projectId, at: now, ...fields});
  const context = {id: anchorId, name: '离线主播', activeSession: {id: 'current-show', startedAt: start - minute},
    openingProjects: [{...account, projectIds: [projectId]}], accounts: [await capture()],
    managedPolicy: {allowEnable: false, allowPause: true, targetCostFen: null, spendAlertFen: null},
    metrics: {todaySpendFen: 3100, sessionSpendFen: 1000, sessionPaid: 5, costPerOrderFen: 200, partial: false}};
  const submit = request => {
    issued.push(request);
    return setEnabled(request, {useAccount: async (selected, run) => {
      assert.equal(selected.accountId, account.accountId);
      return run(async (op, fields) => {
        assert.equal(op, 'read');
        assert.equal(fields.projectId, projectId);
        if (page.clicks && page.lostReadback) throw new Error('离线夹具丢失回读');
        return {observed: page.enabled, disabled: false};
      }, async (fields, commit) => {
        assert.deepEqual(fields, {projectId, expected: true});
        let clicked = false;
        await commit((deadline, validForMs) => {
          assert.ok(Date.now() < deadline && deadline <= selected.expiresAt);
          assert.ok(validForMs > 0);
          page.enabled = false;
          page.clicks++;
          clicked = true;
        });
        return {clicked, observed: page.enabled};
      });
    }});
  };
  const options = {directory, anchorId, submit};
  const control = createControl(options);
  const engine = createAnchorAI({id: anchorId, directory, control, getContext: () => context, getModel: () => 'fixture',
    checkAccess: allowed, clock: () => now, schedule(callback) {
      clocks.add(callback);
      return callback;
    },
    unschedule: timer => clocks.delete(timer),
    ai: {analyze: async request => {
      const input = JSON.parse(request.input);
      inputs.push(input);
      return {summary: '消耗与展点继续变化，核对本户项目开关', decisions: inputs.length === 1 ? [] :
        [{...account, projectId, action: 'pause', reason: '同户智擎项目的消耗与展点持续上升'}]};
    }},
  });
  const idle = async () => {
    const timeout = AbortSignal.timeout(30_000);
    while (engine.state().running) await delay(10, null, {signal: timeout});
    return engine.state();
  };
  try {
    await engine.setMode({mode: 'managed'});
    const initial = await idle();
    assert.equal(inputs.length, 1, initial.error);
    assert.deepEqual(inputs[0].accounts[0].actionableProjectIds, []);
    assert.equal(issued.length, 0);
    now = Math.max(start + 2 * minute, Date.now());
    context.accounts = [await capture({spendFen: 3420, impressions: 170, clicks: 9, approximateMaterials: true})];
    assert.equal(clocks.size, 1);
    const [tick] = clocks;
    clocks.delete(tick);
    tick();
    const state = await idle();
    assert.equal(inputs.length, 2, state.error);
    assert.deepEqual(inputs[1].accounts[0].actionableProjectIds, [projectId], state.error);
    assert.equal(inputs[1].metrics.sessionPaid, 5);
    const captured = context.accounts[0].browser;
    assert.equal(captured.browserEditions.standard.status, 'partial');
    assert.equal(inputs[1].accounts[0].browser.browserEditions.standard.projects[0].materialAccuracy, 'approximate');
    assert.equal(captured[rawKey].projects[0].materials[0].pay, 2);
    assert.equal(Object.hasOwn(captured[rawKey].projects[0], 'pay'), false);
    assert.equal(Object.hasOwn(inputs[1].accounts[0].browser.browserEditions.standard.projects[0], 'paid'), false);
    assert.equal(state.lastAnalysis.actions[0].status, 'uncertain');
    assert.equal(page.clicks, 1);
    await engine.close();
    page.lostReadback = false;
    const restarted = createControl(options);
    try {
      assert.equal((await restarted.reconcile(account, undefined, () => false)).status, 'uncertain');
      assert.equal((await restarted.reconcile(account, undefined, allowed)).status, 'verified');
      assert.equal(await restarted.reconcile(account, undefined, allowed), null);
    } finally {
      restarted.close();
    }
    assert.deepEqual(issued.map(r => [r.key, r.reconcileOnly === true]), [[issued[0].key, false], [issued[0].key, true]]);
    assert.equal(page.clicks, 1);
    const db = new DatabaseSync(ledgerPath, {readOnly: true});
    try {
      const receipt = db.prepare('SELECT status, observed, roundId FROM actions WHERE actionKey=?').get(issued[0].key);
      assert.equal(receipt.status, 'verified');
      assert.equal(receipt.observed, 'off');
      const {result} = db.prepare('SELECT result FROM rounds WHERE round_id=?').get(receipt.roundId);
      const evidence = JSON.parse(result);
      assert.equal(evidence.recentDecisionReady, false);
      assert.equal(evidence.totals.orders, null);
      assert.equal(evidence.totals.costPerOrderYuan, null);
      assert.deepEqual(evidence.simpleSwitchPoint.projects, {
        [projectId]: {switchOn: true, spendFen: 3420, impressions: 170, clicks: 9},
      });
      assert.equal(db.prepare('SELECT count(*) AS packets FROM knowledge_packets WHERE round_id=?').get(receipt.roundId).packets, 0);
    } finally {
      db.close();
    }
  } finally {
    await engine.close();
  }
});

test('配置超时或回包丢失复用本户原授权键，关闭只撤回一个授权', async t => {
  const directory = localDirectory(t), anchorId = 'retrying-host';
  const seen = [], ended = [];
  let failing = true;
  const book = {
    async configure(grant) {
      seen.push(structuredClone(grant));
      if (failing) throw new Error('模拟授权已提交但响应丢失');
    },
    async end(grant) { ended.push(grant.id); },
  };
  const options = {directory, anchorId, book};
  let control = createControl(options);
  const at = Date.now();
  try {
    await assert.rejects(control.open(account, scope, at), /响应丢失/u);
    control.close();
    control = createControl(options);
    for (let i = 1; i <= 4; i++) {
      await assert.rejects(control.open(account, scope, at + i * minute), /响应丢失/u);
    }
    assert.equal(new Set(seen.map(grant => grant.id)).size, 1);
    assert.ok(seen.every(grant => grant.createdAt === at));
    failing = false;
    assert.equal((await control.open(account, scope, at + 5 * minute)).id, seen[0].id);
    assert.equal((await control.open(account, scope, at + 6 * minute)).id, seen[0].id);
    assert.equal(seen.length, 6);
    await control.release();

    failing = true;
    await assert.rejects(control.open(account, scope, at + 7 * minute), /响应丢失/u);
    await assert.rejects(control.open(account, scope, at + 8 * minute), /响应丢失/u);
    assert.equal(seen[6].id, seen[7].id);
    assert.notEqual(seen[6].id, seen[0].id);
    await control.release();
    await control.release();
    assert.deepEqual(ended, [seen[0].id, seen[6].id]);
  } finally {
    control.close();
  }
});

test('同户配置失败后改授权范围，先撤回原键，撤权失败时暂停配置新键', async t => {
  const directory = localDirectory(t), seen = [], ended = [];
  let failEnd = true;
  const control = createControl({directory, anchorId: 'changing-host', book: {
    async configure(grant) {
      seen.push(grant);
      if (grant.allowEnable) throw new Error('模拟配置超时');
    },
    async end(grant) {
      ended.push(grant.id);
      if (failEnd) throw new Error('模拟撤权超时');
    },
  }});
  try {
    const at = Date.now(), pauseOnly = {...scope, allowEnable: false};
    await assert.rejects(control.open(account, scope, at), /配置超时/u);
    await assert.rejects(control.open(account, pauseOnly, at), /撤权超时/u);
    assert.equal(seen.length, 1);
    failEnd = false;
    const next = await control.open(account, pauseOnly, at + 1);
    assert.notEqual(next.id, seen[0].id);
    assert.equal(next.allowEnable, false);
    assert.deepEqual(ended, [seen[0].id, seen[0].id]);
    await control.release();
    assert.deepEqual(ended, [seen[0].id, seen[0].id, next.id]);
  } finally {
    control.close();
  }
});

test('配置仍在进行时交接，等原键结果后只撤回该键', async t => {
  const directory = localDirectory(t);
  const started = Promise.withResolvers(), response = Promise.withResolvers(), ended = [];
  const control = createControl({directory, anchorId: 'releasing-host', book: {
    async configure(grant) {
      started.resolve(grant.id);
      return response.promise;
    },
    async end(grant) { ended.push(grant.id); },
  }});
  try {
    const opening = control.open(account, scope, Date.now());
    const pendingId = await started.promise;
    const closing = control.release();
    assert.deepEqual(ended, []);
    response.reject(new Error('模拟配置反馈丢失'));
    await assert.rejects(opening, /反馈丢失/u);
    await closing;
    await control.release();
    assert.deepEqual(ended, [pendingId]);
  } finally {
    control.close();
  }
});

const recoverInNewProcess = String.raw`
  import assert from 'node:assert/strict';
  const [controlUrl, platformUrl, options] = process.argv.slice(1);
  const {directory, anchorId, account} = JSON.parse(options);
  const {createControl} = await import(controlUrl);
  const {setEnabled} = await import(platformUrl);
  let reads = 0, original;
  const submit = request => {
    assert.equal(request.reconcileOnly, true);
    original = request;
    return setEnabled({...request, knownClicked: false}, {useAccount: async (_req, read) => read(async operation => {
      assert.equal(operation, 'read');
      reads++;
      return {observed: true, disabled: false};
    }, () => assert.fail('原键恢复不得进入浏览器提交阶段'))});
  };
  const control = createControl({directory, anchorId, submit});
  try {
    await control.release();
    const first = await control.reconcile(account, undefined, () => true);
    const repeated = await control.reconcile(account, undefined, () => true);
    const replay = await submit(original);
    process.stdout.write(JSON.stringify({first, repeated, replay, reads}));
  } finally { control.close(); }
`;

test('普通自动开关跨进程读取原键，明确未点击可结案，缺少反馈继续待核', async t => {
  for (const browserAcknowledged of [true, false]) await t.test(browserAcknowledged ? '浏览器明确未点击' : '许可交付后回执丢失', async t => {
    const wall = Date.now(), start = Math.floor(wall / minute) * minute - 2 * minute + 1000;
    if (calendar.format(start) !== calendar.format(wall)) {
      t.skip('北京时间刚跨日，等待同日可比的两个平台分钟');
      return;
    }
    const directory = localDirectory(t), anchorId = 'retrying-switch', ledgerPath = isolateLedger(t, directory);
    let issued, browserGrants = 0, reads = 0;
    const submit = request => {
      issued = request;
      return setEnabled(request, {useAccount: async (_req, run) => run(async operation => {
        assert.equal(operation, 'read');
        if (++reads > 1) throw new Error('模拟首次独立回读失败');
        return {observed: true, disabled: false};
      }, async (fields, commit) => {
        assert.equal(fields.expected, true);
        await commit(() => { browserGrants++; });
        if (!browserAcknowledged) throw new Error('提交许可交付后连接丢失');
        return {clicked: false, observed: true};
      })});
    };
    const control = createControl({directory, anchorId, submit});
    try {
      const grant = await control.open(account, scope, start);
      const capture = at => switchReadings({scope: account, projectId, at});
      assert.equal((await control.record(grant, (await capture(start)).browser)).roundId, null);
      const window = await control.record(grant, (await capture(start + minute)).browser);
      const result = await control.apply({grant, window, decision, expected: true, expiresAt: window.expiresAt,
        checkAllowed: allowed, checkReportAccess: allowed});
      assert.equal(result.status, 'uncertain', result.note);
      assert.equal(browserGrants, 1);
      assert.equal(reads, browserAcknowledged ? 2 : 1);
    } finally {
      control.close();
    }
    const db = new DatabaseSync(ledgerPath, {readOnly: true});
    try {
      const ack = db.prepare('SELECT clicked FROM browser_switch_acknowledgments WHERE session_id=? AND action_key=?')
        .get(issued.sessionId, issued.key);
      assert.equal(ack?.clicked, browserAcknowledged ? 0 : undefined);
      const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', recoverInNewProcess,
        new URL('../src/simple/control.mjs', import.meta.url).href, new URL('../src/dashboard/platform.mjs', import.meta.url).href,
        JSON.stringify({directory, anchorId, account})], {timeout: 30_000});
      const result = JSON.parse(stdout);
      const status = browserAcknowledged ? 'skipped' : 'uncertain';
      assert.equal(result.first.status, status, result.first.note);
      assert.equal(result.repeated?.status ?? null, browserAcknowledged ? null : 'uncertain');
      assert.equal(result.replay.status, status, result.replay.note);
      assert.equal(result.reads, browserAcknowledged ? 1 : 3);
      const receipt = db.prepare('SELECT status,observed,dispatchedAt FROM actions WHERE actionKey=?').get(issued.key);
      assert.deepEqual([receipt.status, receipt.observed], [status, 'on']);
      assert.ok(receipt.dispatchedAt);
    } finally {
      db.close();
    }
  });
});

test('1.01 账本拦截回拨、未授权方向、错误原值、过期或撤权，并让同一窗口只开启一次', async t => {
  const wall = Date.now(), start = Math.floor(wall / minute) * minute - 4 * minute + 1000;
  if (calendar.format(start) !== calendar.format(wall)) {
    t.skip('北京时间刚跨日，等待同日可比的两个平台分钟');
    return;
  }
  const directory = localDirectory(t);
  isolateLedger(t, directory);
  const page = {enabled: false, clicks: 0};
  let reportAccess = true, window;
  function submit(request) {
    return setEnabled(request, {useAccount: async (_request, run) => run(async (operation, fields) => {
      assert.equal(operation, 'read');
      assert.equal(fields.projectId, projectId);
      return {observed: page.enabled, disabled: false};
    }, async (_fields, commit) => {
      if (request.key === 'revoked-at-ready') reportAccess = false;
      let clicked = false;
      await commit(deadline => {
        assert.ok(deadline <= window.expiresAt);
        page.enabled = request.enabled;
        page.clicks++;
        clicked = true;
      });
      return {clicked, observed: page.enabled};
    })});
  }
  const control = createControl({directory, anchorId: 'enable-only', submit});
  const historical = createControl({directory, submit});
  const capture = (at, fields = {}) => switchReadings({scope: account, projectId, at, enabled: false, ...fields});
  try {
    const grant = await control.open(account, {...scope, allowPause: false}, start);
    const first = await capture(start);
    const historicalGrant = await historical.open(other, scope, start);
    const historicalReading = await switchReadings({scope: other, projectId, at: start});
    await assert.rejects(historical.record(historicalGrant, historicalReading.browser), /需要项目级订单证据/u);
    await assert.rejects(ledger.record(historicalGrant, {roundId: 'unsupported-window', dashboardRevision: 1,
      simpleSwitchObservation: {company: other.company}, reports: [], errors: []}), /缺少对应版本/u);
    assert.equal((await control.record(grant, first.browser)).roundId, null);
    const regressed = await capture(start + minute, {impressions: 149});
    assert.equal((await control.record(grant, regressed.browser)).roundId, null);
    const current = await capture(start + 2 * minute, {spendFen: 3450, clicks: 8});
    window = await control.record(grant, current.browser);
    assert.deepEqual(window.switchProjects, [projectId]);
    assert.match(window.roundId, /^simple-switch-round-/u);
    const previous = await control.record(grant, first.browser);
    assert.equal(previous.roundId, null, '重放早期原快照不能恢复旧窗口');
    const equal = await capture(start + 2 * minute + 1000, {spendFen: 3450, clicks: 8});
    const echo = await control.record(grant, equal.browser);
    assert.equal(echo.roundId, window.roundId);
    assert.equal(echo.expiresAt, window.expiresAt);
    assert.deepEqual(echo.switchProjects, [projectId]);

    const request = {sessionId: grant.id, revision: grant.revision, ...account, projectId, source: 'auto',
      browserEdition: 'zhiqing', roundId: window.roundId, expiresAt: window.expiresAt, enabled: true, expected: false,
      reason: '本户智擎项目复核', checkAllowed: allowed, checkReportAccess: () => reportAccess};
    const expired = await submit({...request, key: 'expired-before-ready', expiresAt: Date.now() - 1});
    assert.equal(expired.status, 'skipped');
    assert.match(expired.note, /许可已失效/u);
    const revoked = await submit({...request, key: 'revoked-at-ready'});
    assert.equal(revoked.status, 'skipped');
    assert.match(revoked.note, /报表权限已变化/u);
    reportAccess = true;
    page.enabled = true;
    const wrongDirection = await submit({...request, key: 'denied-pause', enabled: false, expected: true});
    assert.equal(wrongDirection.status, 'skipped');
    assert.match(wrongDirection.note, /未获得.*授权/u);
    const wrongExpected = await submit({...request, key: 'wrong-switch-before', expected: true});
    assert.equal(wrongExpected.status, 'skipped');
    assert.match(wrongExpected.note, /仅证明原户智擎项目在连续观测中的开关原值/u);
    assert.equal(page.clicks, 0);
    page.enabled = false;
    const at = Date.now();
    const {api} = await capture(at, {spendFen: 3450, clicks: 8});
    const proof = proofFor({...equal, api}, projectId, grant, at, grant.createdAt);
    assert.equal(proof?.expected, false);
    const apply = {grant, window: echo, decision: {...decision, action: 'enable'}, expected: proof.expected,
      expiresAt: Math.min(proof.expiresAt, echo.expiresAt), checkAllowed: allowed, checkReportAccess: allowed};
    const applied = await control.apply(apply);
    assert.equal(applied.status, 'verified', applied.note);
    assert.equal((await control.apply(apply)).status, 'skipped');
    assert.equal(page.clicks, 1);
    assert.equal(page.enabled, true);

    const disputed = await capture(start + 3 * minute, {enabled: true});
    disputed.browser[rawKey].pageUpdates.push({page: 2, updated: null});
    assert.equal((await control.record(grant, disputed.browser)).roundId, null);
    assert.equal((await control.record(grant, equal.browser)).roundId, null, '平台时钟失效后不能重放原窗口');
    page.enabled = false;
    const retired = await submit({...request, key: 'old-window-after-clock-conflict'});
    assert.equal(retired.status, 'skipped');
    assert.match(retired.note, /缺少本场当前授权下的新鲜连续观测/u);
    assert.equal(page.clicks, 1);
  } finally {
    historical.close();
    control.close();
  }
});
