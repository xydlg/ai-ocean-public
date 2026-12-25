import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const midnight = Date.parse('2026-12-22T00:00:00+08:00');
const start = midnight + 12 * 3600_000;
const clock = at => new Date(at + 8 * 3600_000).toISOString().slice(11, 19);

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name);
  const {decisionProgress, managedReadiness, sharedAccounts} = await load('web/desk.js');
  const inspect = ({accounts, rooms: [room], asOf}, extra) => managedReadiness({room, asOf, now: asOf, midnight,
    clock, checks: [], accounts: accounts.map(account => ({account})), ...extra});

  async function livePair(t, root) {
    const {createCenter} = await import(root + company + '/src/' + company + '/center.mjs');
    const {createSelection} = await import(root + company + '/src/' + company + '/selection.mjs');
    const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
    let at = start;
    const now = () => at;
    const calls = [];
    const db = new DatabaseSync(':memory:');
    const source = await startDemoSources({now, openedAt: start - 600_000, standalone: true,
      observe(path) { calls.push(path); }});
    assert.equal(new URL(source.url).hostname, '127.0.0.1');
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const center = createCenter({db, now, selection, ocean: source.ocean, roundBudgetMs: 5_000,
      ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    t.after(async () => {
      await center.close();
      await source.close();
      db.close();
    });
    const ids = demoAccounts.slice(0, 2).map(row => row.accountId);
    const summary = () => center.snapshot('admin', ids, 'summary');
    await center.tick();
    center.requestAwemeRefresh(ids);
    await center.tick();
    selection.dispatch({deviceId: 'admin', center, summary: summary(), authorize: () => center.health().directoryReady,
      request: {action: 'save', version: selection.version(), awemeId: demoAccounts[0].host.awemeId,
        enabled: true, accountIds: ids}});
    for (let elapsed = 0; elapsed <= 120_000; elapsed += 10_000) {
      at = start + elapsed;
      await center.tick();
    }
    return {result: summary(), calls, at};
  }

  test(company + ' 普通监控双户在第二分钟内实查效果与设置，预检不触发采集', async t => {
    const {result, calls, at} = await livePair(t, '../');
    const stamp = start + 100_000;
    assert.deepEqual(result.accounts.map(row => [row.metricsAt, row.detailAt]), [[stamp, stamp], [stamp, stamp]]);
    const before = calls.length;
    const data = inspect(result, {mode: 'monitor'});
    assert.match(data.samples, /效果指标 2\/2 户.*广告设置 2\/2 户/u);
    assert.match(data.state, /普通监控.*不自动调控/u);
    for (const row of data.rows) assert.deepEqual(row.times.slice(1, 3).map(time => time.seconds), [20, 20]);
    const expired = inspect(result, {mode: 'monitor', now: at + 100_000});
    assert.equal(expired.ready, 0);
    assert.match(expired.samples, /效果指标 0\/2 户.*广告设置 0\/2 户/u);
    assert.equal(calls.length, before);
  });

  test(company + ' 3.87 普通监控回执两个在播户设置均满两分钟时指标仍新鲜，预检不触发采集', async t => {
    const {result, calls, at} = await livePair(t, '../../AI-Ocean-3.87/');
    assert.deepEqual(result.accounts.map(row => [row.metricsAt, row.detailAt]), [[at, start], [at, start]]);
    const before = calls.length;
    const data = inspect(result, {mode: 'monitor'});
    assert.match(data.samples, /效果指标 2\/2 户.*广告设置 0\/2 户/u);
    assert.match(data.state, /普通监控.*不自动调控/u);
    assert.equal(data.ready, 0);
    assert.equal(data.progress, null);
    assert.match(data.summary, /2 户设置已过期/u);
    for (const row of data.rows) {
      assert.deepEqual(row.times.slice(1, 3).map(time => time.seconds), [0, 120]);
      assert.match(row.reason, /设置已过期/u);
      assert.doesNotMatch(row.reason, /效果|限流|异常/u);
    }
    for (let i = 0; i < 120; i++) {
      const next = inspect(result, {mode: 'analysis', now: at + i * 1000});
      assert.match(next.state, /定期分析.*只提供建议/u);
    }
    assert.match(inspect(result, {mode: 'monitor', now: at + 120_000}).samples, /效果指标 0\/2 户/u);
    assert.equal(calls.length, before);
  });

  test(company + ' 跨场共用户仅在本机另一场已托管时标记占用，归属、权限和 GPT 阻断分别显示', async t => {
    const f = await managedWorkspace(t, company);
    const view = f.view();
    const [room] = view.rooms;
    const [account] = view.accounts;
    const other = {roomId: '390', status: 'LIVING', endedAt: null, accountIds: [account.accountId]};
    assert.equal(sharedAccounts(room, [room, {...other, status: 'END'}], new Map()).size, 0);
    const active = new Map([[other.roomId, {source: 'personal', accountIds: other.accountIds}]]);
    const read = options => inspect(view, {mode: 'monitor', checks: ['GPT 未连接'],
      accounts: [{account, sharing: sharedAccounts(room, [room, other], active).get(account.accountId), ...options}]});
    const visible = read();
    assert.match(visible.sharing, /1 户跨场共用.*一次只能托管一场/u);
    assert.doesNotMatch(visible.summary, /占用/u);
    assert.equal(visible.ready, 1);
    active.set(other.roomId, {source: 'managed', accountIds: other.accountIds});
    const blocked = read({restriction: '只读，无调控权限', ownership: true, notice: '标准版单元归属待核实'});
    assert.equal(blocked.ready, 0);
    assert.match(blocked.summary, /归属待核实.*本机另场托管占用.*无托管权限.*GPT 未连接/u);
    assert.match(blocked.rows[0].reason, /无调控权限.*占用.*标准版单元归属待核实/u);
    assert.equal(read().ready, 0);
    active.clear();
    assert.equal(read().ready, 1);
  });

  test(company + ' 已获整场授权且设置过期时显示预热，等待不计作有效判断', {timeout: 8_000}, async t => {
    const f = await managedWorkspace(t, company, {detailAge: 120_000});
    await f.start();
    const session = await f.until(row => row.decisionStatus.phase === 'waiting');
    const data = inspect(f.view(), {mode: 'managed', job: session, session, now: f.origin + 1000});
    assert.match(data.state, /托管预热.*暂不可调控/u);
    assert.match(data.progress.elapsed, /已启动 1 秒.*尚无有效判断.*12:05:00/u);
    assert.match(data.summary, /设置已过期/u);
    assert.equal(data.ready, 0);
    assert.equal(f.requests.length, 0);
  });

  test(company + ' 根据整场回执计算距上次判断的时间，读数过期或连接异常不显示可判断', {timeout: 8_000}, async t => {
    const f = await managedWorkspace(t, company, {delayed: true});
    await f.start();
    const session = await f.until(() => f.requests.length === 1);
    const view = f.view();
    const read = extra => inspect(view, {mode: 'managed', job: session, session, ...extra});
    assert.match(read().state, /可判断.*分析.*提交前仍须核验/u);
    assert.match(read().progress.elapsed, /尚无有效判断/u);
    assert.match(read({session: {...session, growth: {mode: 'shadow'}}}).state, /影子观察.*不提交调控/u);
    assert.match(read({session: null}).state, /进度待核实/u);
    assert.match(read({checks: ['GPT 状态读取失败']}).state, /暂不可调控/u);
    assert.match(read({now: f.origin + 120_000}).state, /暂不可调控/u);
    assert.match(read({now: f.origin + 300_000}).state, /已到判断期限.*核实/u);
    assert.equal(f.reply(), true);
    const decided = await f.until(row => row.decisionStatus.phase === 'decided');
    const {progress} = read({session: decided, now: f.origin + 19_500});
    assert.match(progress.elapsed, /距上次有效判断 19 秒.*维持.*12:05:00/u);
    assert.match(progress.record, /本轮已判断.*12:00:00.*维持/u);
    assert.equal(decided.actions, 0);
    assert.equal(decisionProgress(decided, f.origin - 1, clock), null);
    for (const invalid of [{phase: 'unsupported'}, {lastDecision: null}, {deadlineAt: f.origin + 300_001}]) {
      const damaged = {...decided, decisionStatus: {...decided.decisionStatus, ...invalid}};
      assert.equal(decisionProgress(damaged, f.origin, clock), null);
    }
  });

  test(company + ' 只读素材缺口和已停止的真实回执不显示判断完成时间', {timeout: 8_000}, async t => {
    const f = await managedWorkspace(t, company);
    f.collect(0, {issue: 'materialsMarketing'});
    await f.start();
    const session = await f.until(row => row.decisionStatus.phase === 'readOnly');
    const data = inspect(f.view(), {mode: 'managed', job: session, session});
    assert.match(data.state, /只读.*暂不可调控/u);
    assert.equal(data.ready, 0);
    assert.match(data.progress.elapsed, /尚无有效判断/u);
    await f.desk.stopRoom(session.roomId);
    const stopped = await f.status();
    const progress = decisionProgress(stopped, f.origin, clock);
    assert.match(progress.record, /判断已结束.*尚无有效判断/u);
    assert.doesNotMatch(progress.record, /判断期限|上次有效判断/u);
    assert.equal(inspect(f.view(), {mode: 'monitor', session: stopped}).progress, null);
    assert.equal(f.requests.length, 0);
  });

  test(company + ' 读数未变经复核后更新判断时间，明确沿用上次判断且没有调控动作', {timeout: 10_000}, async t => {
    const f = await managedWorkspace(t, company);
    await f.start();
    await f.until(row => row.decisionStatus.lastDecision === 'hold');
    await f.advance(60_000);
    await f.advance(120_000);
    const session = await f.until(row => row.decisionStatus.lastDecision === 'unchanged');
    const data = inspect(f.view(), {mode: 'managed', job: session, session, now: f.origin + 121_000});
    assert.match(data.progress.elapsed, /距上次有效判断 1 秒.*沿用上次判断.*12:07:00/u);
    assert.match(data.progress.record, /上次有效判断 12:02:00/u);
    assert.equal(f.requests.length, 1);
    assert.equal(session.actions, 0);
  });
}
