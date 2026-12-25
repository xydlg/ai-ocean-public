import assert from 'node:assert/strict';
import test from 'node:test';
import {freshCenter} from './v382-fresh-center.mjs';

const midnight = Date.parse('2026-12-22T00:00:00+08:00');
const start = midnight + 12 * 3600_000;

for (const company of ['orgbravo', 'orgalpha']) {
  const {managedReadiness} = await import('../' + company + '/src/' + company + '/web/desk.js');
  test(company + ' 在播、场次消耗、效果和设置按各户原时间预检，摘要省略明细不等同采集缺失', async t => {
    const f = await freshCenter(t, company, start, true);
    const {rooms: [room], asOf, accounts} = await f.detail(f.a);
    const rows = accounts.map(account => ({account, restriction: '', notice: ''}));
    const inspect = elapsed => managedReadiness({room, asOf, accounts: rows, now: start + elapsed, midnight, checks: []});
    assert.equal(accounts[1].detailOmitted, true);
    assert.equal(inspect(79_999).ready, 2);
    const near = inspect(80_000);
    assert.equal(near.ready, 1);
    assert.match(near.rows[0].reason, /在播.*需重核/u);
    assert.doesNotMatch(inspect(119_999).rows[0].reason, /已过期/u);
    const expired = inspect(120_000);
    assert.match(expired.rows[0].reason, /在播.*已过期/u);
    assert.doesNotMatch(expired.rows[1].reason, /已过期/u);
    assert.equal(expired.rows[0].expiredSettings, false);
    assert.deepEqual(expired.rows[0].times.map(item => item.seconds), [120, 110, 110, 120, 120, 110]);
    assert.match(inspect(130_000).summary, /1 户设置已过期/u);
    assert.equal(inspect(135_000).rows.every(row => row.expiredSettings), true);
    assert.deepEqual(f.receipts(), []);
  });

  test(company + ' 九户整场同时识别设置超时、归属与权限，更新效果和素材不延长设置时效', () => {
    const accountIds = Array.from({length: 9}, (_, i) => String(301 + i));
    const room = {accountIds, startedAt: start - 300_000, observedAt: start,
      spendByAccount: accountIds.map(accountId => ({accountId, at: start - 1000, fen: 200})),
      liveByAccount: accountIds.map(accountId => ({accountId, at: start}))};
    const accounts = accountIds.map((accountId, i) => ({account: {accountId, costFen: 300, costAt: start - 3000,
      detailAt: i === 8 ? start : start - 120_000, metricsAt: start - 2000, materialsAt: start - 4000,
      detail: null, detailOmitted: true, stale: false}, collectionOnly: i === 8, restriction: i === 8 ? '手动关联，仅采集' : '',
      notice: i === 0 ? '标准版单元归属待核实' : ''}));
    const checks = ['模型状态读取失败'];
    const state = managedReadiness({room, asOf: start, accounts, midnight, now: start, checks});
    assert.equal(state.total, 9);
    assert.equal(state.ready, 0);
    assert.match(state.summary, /8 户设置已过期.*1 户仅采集.*模型状态读取失败/u);
    assert.match(state.rows[0].reason, /归属待核实.*设置已过期/u);
    assert.match(state.rows[8].reason, /仅采集/u);
    assert.deepEqual(state.rows[1].times.map(item => item.seconds), [1, 2, 120, 0, 3, 4]);
  });

  test(company + ' 缺失日报与确认无行分开，未来、跨日、回执重复或明细不全不能显示就绪', () => {
    const room = {accountIds: ['1'], startedAt: start - 60_000, observedAt: start,
      spendByAccount: [{accountId: '1', at: start, fen: 0}], liveByAccount: [{accountId: '1', at: start}]};
    const account = {accountId: '1', costAt: start, costFen: 100, detailAt: start, metricsAt: start,
      detail: null, detailOmitted: true, stale: false};
    const inspect = (view, row) => managedReadiness({room: view, asOf: start, midnight, now: start, checks: [],
      accounts: [{account: row, restriction: '', notice: ''}]}).rows[0];
    assert.equal(inspect(room, account).status, 'ready');
    for (const changes of [{costAt: null, costFen: null}, {detailAt: null}, {detailPartial: true},
      {metricsAt: start + 1}, {detailAt: midnight - 1}, {stale: true}]) {
      assert.equal(inspect(room, {...account, ...changes}).status, 'review');
    }
    const noRecord = {...account, costAt: null, costFen: null, costQueriedAt: start, stale: true};
    assert.equal(inspect(room, noRecord).status, 'observe');
    assert.equal(inspect(room, {...noRecord, costQueriedAt: start - 120_000}).status, 'review');
    assert.equal(inspect({...room, liveByAccount: room.liveByAccount.concat(room.liveByAccount)}, account).status, 'review');
  });
}
