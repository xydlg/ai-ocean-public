import assert from 'node:assert/strict';
import test from 'node:test';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', timeStyle: 'medium'}).format;
const midnight = Date.parse('2026-12-22T00:00:00+08:00');

for (const company of ['orgbravo', 'orgalpha']) {
  const {managedReadiness} = await import('../' + company + '/src/' + company + '/web/desk.js');
  const inspect = ({rooms: [room], accounts, asOf}, now, session) => managedReadiness({
    room, accounts: accounts.map(account => ({account})), now, asOf, midnight, checks: [], clock,
    mode: session ? 'managed' : 'monitor', session, job: session,
  });

  test(company + ' 分开更新效果和设置，按最早关键读数倒计时，满 120 秒过期', async t => {
    const f = await managedWorkspace(t, company);
    const [prior] = f.view().accounts;
    f.collect(65_000);
    const view = f.view(), [account] = view.accounts;
    const cached = {...account, detailAt: prior.detailAt, detail: {...account.detail, settingsAt: prior.detail.settingsAt}};
    const data = {...view, accounts: [cached]};
    const before = structuredClone(data);
    for (const [ms, left, ready] of [[65_000, 55, 1], [80_000, 40, 0], [119_999, 1, 0], [120_000, 0, 0], [121_000, 0, 0]]) {
      const result = inspect(data, f.origin + ms);
      const [row] = result.rows;
      assert.equal(result.ready, ready);
      assert.deepEqual(row.times.slice(1, 3).map(time => time.seconds), [Math.floor((ms - 65_000) / 1000), Math.floor(ms / 1000)]);
      assert.equal(row.oldestLabel, '设置');
      assert.equal(row.oldestAt, prior.detailAt);
      assert.equal(row.remainingSeconds, left);
      assert.equal(result.remainingSeconds, left);
      if (left === 0) {
        assert.match(row.validity, /已过期.*剩余 0 秒/u);
        assert.match(row.reason, /设置已过期/u);
        assert.doesNotMatch(row.reason, /效果已过期/u);
      }
    }
    assert.deepEqual(data, before);
    const daily = inspect({...view, accounts: [{...account, costAt: prior.costAt}]}, view.asOf);
    assert.equal(daily.rows[0].oldestLabel, '日报');
    assert.equal(daily.remainingSeconds, 55);
    const materials = inspect({...view, accounts: [{...account, materialsAt: prior.materialsAt,
      detail: {...account.detail, materialsAt: prior.detail.materialsAt}}]}, view.asOf);
    assert.equal(materials.remainingSeconds, 120);
    assert.deepEqual([f.reads.length, f.requests.length, f.commands.length], [0, 0, 0]);
  });

  test(company + ' 北京时间临近零点时剩余时间封顶，跨日后旧快照不可用', async t => {
    const f = await managedWorkspace(t, company);
    const tomorrow = midnight + 24 * 3600_000;
    f.collect(tomorrow - f.origin - 1000);
    const view = f.view();
    const last = inspect(view, tomorrow - 1);
    assert.equal(last.remainingSeconds, 1);
    assert.match(last.validity, /不足 1 秒/u);
    assert.equal(last.ready, 0);
    assert.match(last.rows[0].reason, /跨日/u);
    const next = managedReadiness({room: view.rooms[0], accounts: view.accounts.map(account => ({account})),
      asOf: view.asOf, now: tomorrow, midnight: tomorrow, checks: [], mode: 'monitor'});
    assert.equal(next.remainingSeconds, null);
    assert.equal(next.ready, 0);
    assert.match(next.rows[0].reason, /设置已跨日/u);
  });

  test(company + ' 预热仅显示真实回执中的下轮检查时间，到点后不推算后续时间', {timeout: 8000}, async t => {
    const f = await managedWorkspace(t, company, {detailAge: 120_000});
    await f.start();
    const session = await f.until(row => row.decisionStatus.phase === 'waiting');
    const view = f.view(), next = session.nextAt;
    assert.ok(next > f.now());
    const waiting = inspect(view, f.now(), session);
    assert.match(waiting.state, /托管预热.*暂不可调控/u);
    assert.ok(waiting.progress.elapsed.includes('下一轮检查 ' + clock(next)));
    assert.equal(waiting.remainingSeconds, 0);
    for (const nextAt of [null, f.now(), session.decisionStatus.deadlineAt, next + 0.5]) {
      assert.doesNotMatch(inspect(view, f.now(), {...session, nextAt}).progress.elapsed, /预计|下一轮/u);
    }
    assert.doesNotMatch(inspect(view, next, session).progress.elapsed, /预计|下一轮/u);
    assert.equal(f.requests.length, 0);
  });

  test(company + ' 分析截止时间不当作下轮检查，缺读、时间矛盾、过期或关联户不全时不能提示可判断', {timeout: 8000}, async t => {
    const f = await managedWorkspace(t, company, {delayed: true});
    await f.start();
    const session = await f.until(() => f.requests.length === 1);
    const view = f.view(), [account] = view.accounts;
    const active = inspect(view, f.now(), session);
    assert.match(active.state, /可判断/u);
    assert.doesNotMatch(active.progress.elapsed, /预计|下一轮/u);
    const expired = inspect(view, f.now() + 120_000, session);
    assert.equal(expired.remainingSeconds, 0);
    assert.match(expired.state, /暂不可调控/u);
    for (const accounts of [[], [{...account, metricsAt: null}], [{...account, detailAt: null}],
      [{...account, detailAt: view.asOf + 1}], [{...account, detail: {...account.detail, settingsAt: null}}]]) {
      const invalid = inspect({...view, accounts}, f.now(), session);
      assert.equal(invalid.remainingSeconds, null);
      assert.match(invalid.validity, /待核实/u);
      assert.doesNotMatch(invalid.state, /可判断|可提交|提交前仍须核验/u);
    }
    assert.equal(f.reply(), true);
    const decided = await f.until(row => row.decisionStatus.phase === 'decided');
    assert.ok(inspect(view, f.now(), decided).progress.elapsed.includes('下一轮检查 ' + clock(decided.nextAt)));
    assert.equal(f.requests.length, 1);
  });
}
