import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', start = Date.parse(day + 'T11:00:00+08:00');
const deviceId = 'local_38812', accountId = '3881201', accountIds = [accountId], awemeId = 'local_host_38812';
const roomId = '3881202', leaseId = '3881203', requestId = '3881204';
const ad = {id: '3881205', edition: 'standard'};
const target = {...ad, roomId, accountId, enabled: false};
const lease = {roomId, accountId, leaseId};
const project = {id: ad.id, projectId: ad.id, awemeId, enabled: true, spendFen: 2000, paid: 2, shows: 500, clicks: 20,
  budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 1200};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenter} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createSelection} = await load('selection');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {decisionEvidence, managedContext, managedObject, managedReadings} = await load('operations-evidence');
  const core = await load('ocean-core');
  const createCore = core.createOrgbravoCore ?? core.createOrgalphaCore;

  async function workspace(t, settingsAt = start) {
    const db = new DatabaseSync(':memory:'), source = new DatabaseSync(':memory:');
    const store = createCenterStore(db), origin = createCenterStore(source);
    let at = start, collecting, attempts = 0;
    const now = () => at;
    const reading = Promise.withResolvers(), resume = Promise.withResolvers();
    origin.directory([{accountId, name: '本地广告户'}], at);
    source.exec(`CREATE TABLE live(accountId TEXT PRIMARY KEY, roomId TEXT, awemeId TEXT, startedAt INTEGER,
      reportedSpendFen INTEGER, reportedPaid INTEGER) STRICT;
      CREATE TABLE orders(paidAt INTEGER PRIMARY KEY) STRICT`);
    source.prepare('INSERT INTO live VALUES(?,?,?,?,?,?)').run(accountId, roomId, awemeId, at - 600_000, 2000, 2);
    source.prepare('INSERT INTO orders VALUES(?),(?)').run(at - 1000, at - 2000);
    const count = source.prepare('SELECT count(*) AS n FROM orders WHERE paidAt>=? AND paidAt<?');
    function orders(queries, signal, cutoffs) {
      signal.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, i) => {
        const through = cutoffs?.[i];
        return {name, from, to, count: count.get(from, to ?? at).n, partial: false,
          ...(through != null && {basis: {through, count: count.get(from, through).n}})};
      })};
    }
    function record(detail) {
      origin.setDetail(accountId, at, JSON.stringify({standard: [project], marketing: [], tasks: [], materials: [],
        partial: false, issues: [], settingsAt: at, materialsAt: at, ...detail}));
    }
    record({settingsAt});
    const ocean = {
      directoryScope: () => new Set(accountIds),
      directory: () => source.prepare('SELECT accountId FROM live').all(),
      awemes: id => source.prepare("SELECT awemeId,'本地主播' AS name FROM live WHERE accountId=?").all(id),
      costs: () => source.prepare('SELECT accountId,reportedSpendFen AS spendFen FROM live').all(),
      rooms: id => source.prepare(`SELECT *,'3881206' AS anchorId,'本地主播' AS name,'LIVING' AS status,
        NULL AS endedAt FROM live WHERE accountId=?`).all(id),
      async detail(id) {
        const sample = origin.detail(id);
        if (collecting) {
          collecting.started.resolve(sample);
          await collecting.resume.promise;
        }
        return sample;
      },
    };
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const center = createCenter({db, now, ocean, selection,
      ...(company === 'orgbravo' ? {orders, orderNames: {[awemeId]: '本地主播'}} : {adScope: 'account'})});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = id => id === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: id, stopLossAccountIds: []};
    const {write} = createCore({socketPath: '/dev/null/38812.sock'});
    const deps = {db, now, write, snapshot: center.snapshot, async readDetail(id, date, identity, signal) {
      const sample = origin.detail(id);
      reading.resolve({id, date, identity});
      await resume.promise;
      signal.throwIfAborted();
      return sample;
    }};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, refresh: center.refresh, controlIdsFor: id => scopeFor(id).controlAccountIds});
    db.function('beforeDispatch', () => ++attempts);
    db.exec(`CREATE TEMP TRIGGER noDispatch BEFORE UPDATE OF state ON td_control_receipt
      WHEN NEW.state='pending' BEGIN SELECT beforeDispatch(); SELECT RAISE(ABORT,'禁止发送'); END`);
    t.after(async () => {
      resume.resolve();
      collecting?.resume.resolve();
      await ops.close();
      await safety.close();
      await center.close();
      const sent = db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n;
      source.close();
      db.close();
      assert.equal(sent, 0);
    });
    const view = () => center.snapshot(deviceId, accountIds);
    const select = enabled => selection.dispatch({deviceId, center, summary: view(), authorize: () => center.health().directoryReady,
      request: {action: 'save', version: selection.version(), awemeId, accountIds, enabled}});
    await center.tick();
    center.requestAwemeRefresh(accountIds);
    await center.tick();
    select(true);
    await center.tick();
    const send = body => ops.dispatch(deviceId, body);
    const claim = () => send({action: 'claimManaged', ...lease, targets: [{...ad, enable: false, pause: true}],
      durationMinutes: 2, maxActions: 1});
    async function prepare() {
      const current = view();
      const object = managedObject(current.accounts[0].detail, {...target, awemeId});
      const decision = decisionEvidence(managedContext(current, current.rooms[0]), managedReadings(object),
        target, leaseId, at + 120_000);
      await claim();
      const ticket = await send({action: 'prepare', source: 'managed', requestId, leaseId, target, decision});
      assert.equal(ticket.state, 'prepared');
      return ticket;
    }
    const receipt = () => db.prepare('SELECT state,step,sentAt,observedAt FROM td_control_receipt WHERE requestId=?').get(requestId);
    async function commit(change, denied = false) {
      const result = send({action: 'commit', requestId, confirmParentId: null});
      try {
        assert.partialDeepStrictEqual(await Promise.race([reading.promise, result]), {id: accountId, date: day, identity: target});
        assert.equal(receipt().state, 'checking');
        await change();
      } finally {
        resume.resolve();
      }
      if (denied) await assert.rejects(result, {status: 403});
      else assert.equal((await result).sentAt, null);
      assert.partialDeepStrictEqual(receipt(), {step: 0, sentAt: null, observedAt: null});
      const step = db.prepare('SELECT state,dispatchedAt FROM td_control_step WHERE requestId=?').get(requestId);
      assert.partialDeepStrictEqual(step, {state: 'unused', dispatchedAt: null});
      return attempts;
    }
    const refresh = () => center.refresh(deviceId, accountIds, accountIds, {verifiedManaged: true});
    async function duringCollection(request, change) {
      collecting = {started: Promise.withResolvers(), resume: Promise.withResolvers()};
      request();
      const tick = center.tick();
      try {
        const sample = await Promise.race([collecting.started.promise, tick]);
        assert.equal(sample.settingsAt, at);
        change();
      } finally {
        collecting.resume.resolve();
        await tick;
        collecting = null;
      }
      assert.equal(center.managedLoad().busy, 0);
    }
    return {store, center, policy, claim, prepare, commit, receipt, send, record, select, refresh, duringCollection,
      account: () => view().accounts[0], move: ms => { at += ms; }};
  }

  for (const [label, detail, elapsed, attempts] of [
    ['核实时间等于回读起点', {observedAt: start}, 1, 1],
    ['核实时间等于回读终点', {observedAt: start + 1}, 1, 1],
    ['核实时间早于回读起点一毫秒', {observedAt: start - 1}, 1, 0],
    ['核实时间晚于回读终点一毫秒', {observedAt: start + 2}, 1, 0],
    ['核实时间为空', {observedAt: null}, 1, 0],
    ['核实时间含小数', {observedAt: start + 0.5}, 1, 0],
    ['回读耗时不足二十五秒', {observedAt: start + 24_999}, 24_999, 1],
    ['回读耗时恰满二十五秒', {observedAt: start + 25_000}, 25_000, 0],
    ['设置时间为空', {settingsAt: null}, 1, 0],
    ['设置时间含小数', {settingsAt: start + 0.5}, 1, 0],
    ['设置时间晚于回读终点', {settingsAt: start + 2}, 1, 0],
    ['设置剩余九秒', {settingsAt: start - 110_000}, 1000, 1],
    ['设置剩余不足九秒', {settingsAt: start - 110_000}, 1001, 0],
    ['设置已满两分钟', {settingsAt: start - 110_000}, 10_000, 0],
    ['仅素材不完整', {partial: true, issues: ['materialsLimit']}, 1, 0],
    ['预算改变但开关相同', {standard: [{...project, budgetFen: 51_000}]}, 1, 0],
  ]) {
    test(company + ' 托管写前独立回读，' + label, async t => {
      const f = await workspace(t);
      await f.prepare();
      f.record(detail);
      assert.equal(await f.commit(() => f.move(elapsed)), attempts);
      assert.equal(f.receipt().state, 'skipped');
    });
  }

  for (const age of [89_999, 90_000, 120_000]) {
    test(company + ' 首次授权按设置年龄 ' + age + ' 毫秒判断，最新指标和素材不能替代设置', async t => {
      const f = await workspace(t, start - age);
      assert.partialDeepStrictEqual(f.account(), {detailAt: start - age, metricsAt: start, materialsAt: start});
      if (age < 90_000) assert.equal((await f.claim()).leaseUntil, start + 90_000);
      else await assert.rejects(f.claim(), {status: 409});
      assert.equal(f.receipt(), undefined);
    });
  }

  for (const [age, deadline] of [[80_000, 40_000], [0, 90_000]]) {
    test(company + ' 独立回读期间' + (age ? '原设置过期' : '托管租约到期') + '，新回读不能延长预备期限', async t => {
      const f = await workspace(t, start - age);
      const ticket = await f.prepare();
      assert.equal(ticket.expiresAt, start + deadline);
      f.move(deadline - 10_000);
      f.record({observedAt: start + deadline - 10_000});
      assert.equal(await f.commit(() => f.move(10_000)), 0);
      assert.equal(f.receipt().state, 'expired');
    });
  }

  for (const role of ['managedIds', 'controlIds']) {
    test(company + ' 独立回读期间撤销' + (role === 'managedIds' ? '托管' : '调控') + '权限，拒绝登记发送', async t => {
      const f = await workspace(t);
      await f.prepare();
      assert.equal(await f.commit(() => { f.policy[role] = []; }, true), 0);
      assert.equal(f.receipt().state, role === 'managedIds' ? 'skipped' : 'revoked');
    });
  }

  for (const request of [{action: 'cancel', requestId}, {action: 'releaseManaged', ...lease}]) {
    test(company + ' 写前回读期间' + (request.action === 'cancel' ? '取消请求' : '释放租约') + '，旧请求无法恢复', async t => {
      const f = await workspace(t);
      await f.prepare();
      assert.equal(await f.commit(() => f.send(request)), 0);
      assert.equal(f.receipt().state, 'revoked');
      const replay = f.send({action: 'commit', requestId, confirmParentId: null});
      if (request.action === 'cancel') assert.equal((await replay).state, 'cancelled');
      else await assert.rejects(replay, {status: 409});
      assert.partialDeepStrictEqual(f.receipt(), {state: 'revoked', sentAt: null, observedAt: null});
    });
  }

  for (const [label, changes, partial, attempts] of [
    ['同值重新核实', {}, false, 1],
    ['预算改变', {standard: [{...project, budgetFen: 51_000}]}, false, 0],
    ['设置时间回退一毫秒', {settingsAt: start - 1}, false, 0],
    ['缺失设置时间', {settingsAt: null}, true, 0],
    ['素材不完整', {partial: true, issues: ['materialsStandard']}, true, 0],
    ['声明完整但已截断', {truncated: true}, true, 0],
    ['声明完整但归属有误', {issues: ['standardOwner']}, true, 0],
  ]) {
    test(company + ' 独立回读在途时中心明细' + label + '，提交前重查中心且不覆盖新记录', async t => {
      const f = await workspace(t);
      await f.prepare();
      let latest;
      assert.equal(await f.commit(async () => {
        f.move(1000);
        f.record(changes);
        f.refresh();
        await f.center.tick();
        latest = f.store.detail(accountId);
        assert.equal(f.account().metricsAt, start + 1000);
        assert.equal(latest.standard[0].budgetFen, changes.standard?.[0].budgetFen ?? project.budgetFen);
        assert.equal(latest.partial, partial);
        assert.equal(latest.settingsAt, Object.hasOwn(changes, 'settingsAt') ? changes.settingsAt : start + 1000);
      }), attempts);
      assert.deepEqual(f.store.detail(accountId), latest);
    });
  }

  test(company + ' 写前回读和明细采集期间再次收到失效通知，旧结果不能清除新待办或用于调控', async t => {
    const f = await workspace(t);
    await f.prepare();
    const [{revision}] = f.store.accounts();
    const invalidate = () => f.center.invalidate({accountId});
    assert.equal(await f.commit(async () => {
      f.move(1000);
      f.record({standard: [{...project, bidFen: 1300}]});
      await f.duringCollection(invalidate, invalidate);
      assert.partialDeepStrictEqual(f.store.accounts()[0], {revision: revision + 2, pending: flags.detail});
      assert.equal(f.account().stale, true);
    }), 0);
    f.move(1000);
    f.record({standard: [{...project, bidFen: 1400}]});
    await f.center.tick();
    assert.equal(f.store.accounts()[0].pending, 0);
    assert.partialDeepStrictEqual(f.account(), {stale: false, detailAt: start + 2000});
    assert.equal(f.store.detail(accountId).standard[0].bidFen, 1400);
  });

  for (const change of ['选户撤销后重选', '目录失效', '新的写后刷新']) {
    test(company + ' 明细在途时' + change + '，迟到的设置和指标不得覆盖原记录或清除待办', async t => {
      const f = await workspace(t);
      const original = f.store.detail(accountId);
      const [{revision}] = f.store.accounts();
      f.move(1000);
      f.record({standard: [{...project, bidFen: 1300, clicks: 21}]});
      await f.duringCollection(f.refresh, () => {
        if (change === '选户撤销后重选') {
          f.select(false);
          f.select(true);
        } else if (change === '目录失效') {
          f.center.rejectDirectory(new Error('目录未核实'));
          assert.equal(f.center.health().directoryReady, false);
        } else f.refresh();
      });
      const [row] = f.store.accounts();
      assert.equal(row.revision, revision + (change === '新的写后刷新' ? 2 : 1));
      assert.equal(row.pending, flags.verifiedDetail);
      assert.equal(row.data.detail.at, start);
      assert.equal(row.data.detail.settingsAt, start);
      assert.deepEqual(f.store.detail(accountId), original);
      if (change !== '新的写后刷新') return;
      f.move(1000);
      f.record({standard: [{...project, bidFen: 1400, clicks: 22}]});
      await f.center.tick();
      assert.equal(f.store.accounts()[0].pending, 0);
      assert.partialDeepStrictEqual(f.account(), {detailAt: start + 2000, metricsAt: start + 2000});
      assert.partialDeepStrictEqual(f.store.detail(accountId).standard[0], {bidFen: 1400, clicks: 22});
    });
  }
}
