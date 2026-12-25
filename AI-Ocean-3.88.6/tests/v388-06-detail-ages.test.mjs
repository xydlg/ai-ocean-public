import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', midnight = Date.parse(day + 'T00:00:00+08:00'), now = midnight + 12 * 3600_000;
const accountId = '3880601', awemeId = 'local_38806', startedAt = now - 600_000;

for (const company of ['orgbravo', 'orgalpha']) {
  const root = new URL(`../${company}/src/${company}/`, import.meta.url);
  const load = name => import(new URL(name + '.mjs', root));
  const {createCenterStore, flags} = await load('center-store');
  const {createCenter, updateAccount} = await load('center');
  const {createOcean} = await load('ocean');
  const {createCoreRead} = await load('ocean-transport');
  const {controlTimes} = await load('directory-coverage');
  const {beijingDay} = await load('../simple/today-live-rooms-time');
  const app = await readFile(new URL('web/app.js', root), 'utf8');
  const readout = app.match(/^function detailAges\([\s\S]+?^\}/mu)[0];
  const {detailAges} = await import('data:text/javascript,' + encodeURIComponent('export ' + readout));

  async function fixture(t) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory([{accountId, name: '本地广告户'}], now);
    const [initial] = store.accounts();
    updateAccount(store, initial, 'awemes', [{awemeId, name: '本地主播'}], now, day);
    updateAccount(store, initial, 'rooms', [], now, day, false);
    updateAccount(store, initial, 'cost', 0, now, day);
    store.save(initial, 0);
    const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, ocean, now: () => now, adScope: 'account'});
    t.after(async () => {
      await center.close();
      db.close();
      assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
    });
    await center.tick();
    return (settingsAt, metricsAt, materialsAt, issues) => {
      const [account] = store.accounts();
      const room = {roomId: '3880602', anchorId: '3880603', awemeId, startedAt, status: 'LIVING',
        endedAt: null, reportedSpendFen: 100, reportedPaid: 1};
      const project = {id: '3880604', projectId: '3880604', awemeId, enabled: true, spendFen: 100,
        shows: 50, clicks: 10, paid: 1, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 5000, bidFen: 200, bidField: 'cpa_bid'};
      updateAccount(store, account, 'rooms', [room], now, day, false);
      updateAccount(store, account, 'cost', 100, now, day);
      updateAccount(store, account, 'detail', {settingsAt, materialsAt, standard: [project], marketing: [], tasks: [],
        materials: [], issues, partial: issues.length > 0}, metricsAt, day);
      store.save(account, flags.rooms | flags.cost | flags.detail);
      return scope => center.snapshot('local', [accountId], scope);
    };
  }

  test(company + ' 广告户列表和展开明细按同一原始时间计时，配置满 120 秒即过期，效果更新不续期', async t => {
    const collect = await fixture(t);
    const snapshot = collect(now - 119_999, now - 5000, now - 240_000, []);
    for (const scope of ['summary', accountId]) {
      const {accounts: [row], rooms: [room], asOf} = snapshot(scope);
      assert.equal(row.detailOmitted, scope === 'summary');
      assert.equal(row.stale, false);
      const before = structuredClone(row);
      assert.deepEqual(detailAges(row, asOf, now, midnight, room.startedAt),
        {text: '效果 5 秒前 · 配置 119 秒前 · 素材 240 秒前', blocked: false});
      assert.ok(controlTimes(room, row, asOf, now, beijingDay));
      const expired = detailAges(row, asOf, now + 1, midnight, room.startedAt);
      assert.equal(expired.text, '效果 5 秒前 · 配置已过期（采于 120 秒前） · 素材 240 秒前 · 暂不可调控');
      assert.equal(expired.blocked, true);
      assert.equal(controlTimes(room, row, asOf, now + 1, beijingDay), null);
      assert.deepEqual(row, before);
    }
    const {accounts: [row], asOf} = collect(now - 120_000, now, now, [])('summary');
    assert.match(detailAges(row, asOf, now, midnight, startedAt).text, /效果 0 秒前 · 配置已过期.*素材 0 秒前 · 暂不可调控/u);
  });

  test(company + ' 素材单独按五分钟判定，缺失、异常、跨日和开播前采样分开标明', async t => {
    const collect = await fixture(t);
    const inspect = row => detailAges(row, now, now, midnight, startedAt);
    const {accounts: [row]} = collect(now, now, now - 299_999, [])(accountId);
    assert.equal(inspect(row).blocked, false);
    assert.match(detailAges(row, now, now + 1, midnight, startedAt).text, /素材已过期（采于 300 秒前） · 暂不可调控/u);
    const {accounts: [missing]} = collect(now, now, null, ['materialsMarketing'])(accountId);
    assert.equal(missing.analysisCore, true);
    assert.match(inspect(missing).text, /素材缺失 · 暂不可调控/u);
    const summary = {...row, detail: null, detailOmitted: true};
    for (const [changes, expected] of [
      [{detailAt: null}, '配置缺失'], [{metricsAt: null}, '效果缺失'], [{metricsAt: now + 1}, '效果时间待核实'],
      [{detailAt: midnight - 1}, '配置已跨日'], [{detailAt: startedAt - 1}, '配置采于开播前'],
      [{detail: {...row.detail, settingsAt: now - 1}}, '配置时间待核实'],
      [{detailPartial: true}, '暂不可调控'], [{stale: true}, '暂不可调控'],
    ]) {
      const status = inspect({...summary, ...changes});
      assert.equal(status.blocked, true);
      assert.ok(status.text.includes(expected), status.text);
    }
    const legacy = inspect({detailAt: now, stale: false, detailOmitted: true});
    assert.equal(legacy.text, '明细 0 秒前 · 未提供分项时间');
  });
}
