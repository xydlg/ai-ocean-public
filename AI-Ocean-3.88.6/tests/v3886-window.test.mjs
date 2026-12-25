import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {constants, DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-24', start = Date.parse(day + 'T12:00:00+08:00');
const load = (tenant, name) => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');

function checkRead(db, expected, run) {
  let read = false;
  db.setAuthorizer((code, table, field) => {
    if (code === constants.SQLITE_READ && table === 'td_center_detail' && field === 'detail') read = true;
    return constants.SQLITE_OK;
  });
  try {
    const result = run();
    assert.equal(read, expected);
    return result;
  } finally {
    db.setAuthorizer(null);
  }
}

async function open(t, tenant, size, width) {
  const {createCenter, updateAccount} = await load(tenant, 'center');
  const {createCenterStore, flags} = await load(tenant, 'center-store');
  const {createOcean} = await load(tenant, 'ocean');
  const {createCoreRead} = await load(tenant, 'ocean-transport');
  const dir = mkdtempSync(join(tmpdir(), 'ocean-window-'));
  const file = join(dir, 'center.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  const store = createCenterStore(db);
  const ids = Array.from({length: size}, (_, i) => String(3886100 + i));
  store.directory(ids.map(accountId => ({accountId, name: accountId})), start - 1000);
  let at = start;
  function collect(step, count, siblings) {
    at = start + step * 10_000;
    store.atomic(() => {
      for (const [i, row] of store.accounts().entries()) {
        const awemeId = 'live_' + i, hidden = 'inactive_' + i;
        const metrics = {awemeId, spendFen: 100 + step, shows: 100, clicks: 10, paid: 1 + step, enabled: true};
        updateAccount(store, row, 'awemes', siblings ? [{awemeId}, {awemeId: hidden}] : [{awemeId}], at, day);
        updateAccount(store, row, 'rooms', [{roomId: String(3886200 + i), anchorId: String(3886300 + i),
          awemeId, startedAt: start - 1000, status: 'LIVING', endedAt: null, reportedSpendFen: metrics.spendFen}], at, day, false);
        updateAccount(store, row, 'cost', metrics.spendFen, at, day);
        const project = {...metrics, id: '101', projectId: '101'};
        const unit = {...metrics, id: '201', projectId: '200', parentEnabled: true};
        if (siblings) row.liveAwemes = new Set([awemeId]);
        updateAccount(store, row, 'detail', {
          standard: [project], marketing: siblings ? [unit, {...unit, id: '202', awemeId: hidden}] : [],
          tasks: [{...metrics, id: '102', projectId: '101', audience: {type: 'AGE', ages: ['18-24']}, reasons: ['年龄']}],
          materials: Array.from({length: count}, (_, n) => ({...metrics, edition: 'standard', id: String(1000000 + n),
            projectId: '101', adId: '101'})),
          partial: false, settingsAt: at, materialsAt: at, issues: [],
        }, at, day);
        store.save(row, flags.cost | flags.rooms | flags.detail | flags.awemes);
      }
    });
  }
  collect(0, width);
  const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
  const center = createCenter({db, ocean, now: () => at, adScope: 'account'});
  t.after(async () => {
    await center.close();
    db.close();
    rmSync(dir, {recursive: true, force: true});
    assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
  });
  await center.tick();
  const sample = (allowed = ids) => center.snapshot('orgalpha:timeline', allowed, 'summary', {sampleAds: true});
  function changeDetail(id, change) {
    store.atomic(() => {
      const row = store.accounts().find(item => item.accountId === id);
      const detail = store.detail(id);
      change(detail);
      updateAccount(store, row, 'detail', detail, at, day);
      store.save(row, flags.detail);
    });
  }
  return {db, file, store, center, ids, collect, sample, changeDetail};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 公开明细逐次独立，保留预算核验和隐藏同级单元，回滚和异连接同毫秒更新不会串值', async t => {
    const {db, file, center, ids, collect} = await open(t, tenant, 1, 2);
    const {marketingSiblings, switches} = await load(tenant, 'control-evidence');
    const [id] = ids;
    const read = () => center.snapshot('viewer', ids, id).accounts[0];
    assert.equal(checkRead(db, false, () => center.snapshot('viewer', ids, 'summary')).accounts[0].detail, null);
    const initial = checkRead(db, true, read);
    assert.equal(initial.budgetCoverage, 'confirmed');
    initial.detail.tasks[0].audience.ages.push('改写');
    initial.detail.tasks[0].reasons[0] = '改写';
    initial.detail.materials[0].spendFen = 0;
    initial.detail.issues.push('unknown');
    initial.editionDailySpend[0].standard = 0;
    const next = checkRead(db, false, read);
    assert.deepEqual(next.detail.tasks[0].audience.ages, ['18-24']);
    assert.deepEqual(next.detail.tasks[0].reasons, ['年龄']);
    assert.equal(next.detail.materials[0].spendFen, 100);
    assert.deepEqual(next.detail.issues, []);
    assert.equal(next.editionDailySpend[0].standard, 100);
    assert.throws(() => center.snapshot('viewer', [], id), {status: 403});
    collect(1, 2, true);
    const batch = center.snapshot('viewer', ids, 'summary', {monitoringBatch: true});
    const detail = batch(id).accounts[0].detail;
    assert.equal(detail.marketing.length, 1);
    assert.equal(JSON.stringify(detail).includes('marketingSiblings'), false);
    detail[marketingSiblings][0].enabled = false;
    detail.marketing[0].enabled = false;
    const target = {accountId: id, edition: 'marketing', id: '201', awemeId: 'live_0'};
    const actual = switches(checkRead(db, false, () => batch(id)).accounts[0].detail, target);
    assert.equal(actual.enabled, true);
    assert.deepEqual(actual.related, [['202', true]]);
    const sql = "UPDATE td_center_detail SET detail=json_set(detail,'$.standard[0].paid',?) WHERE accountId=?";
    db.exec('BEGIN');
    db.prepare(sql).run(37, id);
    assert.equal(read().detail.standard[0].paid, 37);
    db.exec('ROLLBACK');
    assert.equal(read().detail.standard[0].paid, 2);
    using other = new DatabaseSync(file);
    other.prepare(sql).run(51, id);
    assert.equal(checkRead(db, true, read).detail.standard[0].paid, 51);
  });
}

test('企业甲 8 户顺序采样跨过 8 MiB 后仍命中，冷户先读、热户交错、撤户时只返回授权范围', async t => {
  const {db, store, center, ids, collect, sample} = await open(t, 'orgalpha', 8, 2500);
  const total = () => store.snapshotAccounts().reduce((n, row) => n + row.data.detail.bytes, 0);
  const hot = ids.at(-1);
  assert.ok(total() < 8 * 1024 * 1024);
  assert.equal(checkRead(db, true, sample).rooms.length, 8);
  checkRead(db, false, sample);
  collect(1, 9500);
  assert.ok(total() > 8 * 1024 * 1024);
  for (const id of ids.slice(0, -1)) center.snapshot('viewer', [id], id);
  const current = checkRead(db, true, sample);
  assert.ok(current.accounts.every(row => row.detailOmitted && row.detail === null));
  assert.equal(current.rooms.length, 8);
  const {windowCacheEntries, windowCacheBytes} = center.resources();
  assert.equal(windowCacheEntries, 8);
  assert.ok(windowCacheBytes > 0 && windowCacheBytes < 8192);
  for (const room of current.rooms) {
    assert.partialDeepStrictEqual(room.orderAnalysis, {scope: 'window', from: start, through: start + 10_000, count: 1});
  }
  for (const allowed of [[hot], ids, [ids[0], hot], ids]) {
    const snapshot = checkRead(db, false, () => sample(allowed));
    assert.deepEqual(snapshot.accounts.map(row => row.accountId), allowed);
    assert.ok(snapshot.rooms.every(room => room.orderAnalysis.scope === 'window'));
  }
  store.revoke(hot);
  assert.throws(() => center.snapshot('viewer', ids, hot), {status: 403});
  assert.deepEqual(sample([hot]).accounts, []);
  assert.equal(sample().rooms.length, 7);
});

test('企业甲同毫秒重写的异常素材必须中断窗口，事务回滚后只沿用已提交读数', async t => {
  const {db, file, center, ids, collect, sample} = await open(t, 'orgalpha', 1, 3);
  const scope = () => sample().rooms[0].orderAnalysis.scope;
  const view = () => center.snapshot('viewer', ids, 'summary').rooms[0].orderAnalysis.scope;
  assert.equal(scope(), 'none');
  collect(1, 3);
  assert.equal(scope(), 'window');
  const sql = 'UPDATE td_center_detail SET detail=json_set(detail,?,?) WHERE accountId=?';
  for (const [field, value] of [['projectId', '888'], ['id', '1000000'], ['awemeId', 'moved'],
    ['accountId', '3886123'], ['company', 'orgbravo']]) {
    db.exec('BEGIN');
    assert.equal(view(), 'window');
    db.prepare(sql).run('$.materials[2].' + field, value, ids[0]);
    assert.equal(scope(), 'none', field);
    assert.equal(view(), 'none');
    db.exec('ROLLBACK');
    assert.equal(view(), 'window');
    assert.equal(checkRead(db, false, scope), 'window');
  }
  using other = new DatabaseSync(file);
  other.prepare(sql).run('$.materials[2].id', '1000000', ids[0]);
  assert.equal(checkRead(db, true, scope), 'none');
  collect(2, 3);
  assert.equal(scope(), 'none');
  collect(3, 3);
  assert.equal(scope(), 'window');
});

test('企业甲事务内普通查看跟随本次采样，提交后可见，撤销后恢复，无额外写入', async t => {
  const {db, center, ids, collect, sample} = await open(t, 'orgalpha', 1, 2);
  const writes = db.prepare('SELECT total_changes() AS n');
  function count() {
    const before = writes.get().n;
    const {orderAnalysis} = center.snapshot('viewer', ids, 'summary').rooms[0];
    assert.equal(writes.get().n, before);
    return orderAnalysis.count;
  }
  sample();
  collect(1, 2);
  assert.equal(sample().rooms[0].orderAnalysis.count, 1);
  for (const finish of ['ROLLBACK', 'COMMIT']) {
    db.exec('BEGIN');
    assert.equal(count(), 1);
    collect(2, 2);
    assert.equal(sample().rooms[0].orderAnalysis.count, 2);
    assert.equal(count(), 2);
    db.exec(finish);
    assert.equal(count(), finish === 'ROLLBACK' ? 1 : 2);
  }
  db.exec('BEGIN');
  db.prepare("UPDATE td_center_detail SET detail=json_set(detail,'$.materials[1].id','1000000')").run();
  assert.equal(sample().rooms[0].orderAnalysis.scope, 'none');
  assert.equal(count(), null);
  db.exec('COMMIT');
  assert.equal(count(), null);
});

test('企业甲窗口可复用第 65 户，超出 2 MiB 时淘汰最久未访问的户', async t => {
  const {db, center, ids, sample, changeDetail} = await open(t, 'orgalpha', 65, 1);
  assert.equal(sample().rooms.length, 65);
  assert.equal(center.resources().windowCacheEntries, 65);
  checkRead(db, false, sample);
  const [a, b, c, d] = ids;
  for (const id of [a, b, c, d]) {
    changeDetail(id, detail => {
      const [first] = detail.standard;
      for (let i = 0; i < 8000; i++) {
        const projectId = String(100000 + i);
        detail.standard.push({...first, id: projectId, projectId});
      }
    });
  }
  for (const id of [a, b, c]) checkRead(db, true, () => sample([id]));
  checkRead(db, false, () => sample([a]));
  checkRead(db, true, () => sample([d]));
  const {windowCacheEntries, windowCacheBytes} = center.resources();
  assert.equal(windowCacheEntries, 3);
  assert.ok(windowCacheBytes <= 2 * 1024 * 1024);
  checkRead(db, false, () => sample([a, c, d]));
  checkRead(db, true, () => sample([b]));
});

test('企业甲旧版明细没有分项时间和完整性证据时不缓存，仍可逐次核实有效窗口', async t => {
  const {db, center, ids, sample, collect, changeDetail} = await open(t, 'orgalpha', 1, 3);
  const legacy = detail => {
    delete detail.settingsAt;
    delete detail.materialsAt;
    delete detail.issues;
  };
  changeDetail(ids[0], legacy);
  assert.equal(checkRead(db, true, sample).rooms[0].orderAnalysis.scope, 'none');
  collect(1, 3);
  changeDetail(ids[0], legacy);
  assert.equal(checkRead(db, true, sample).rooms[0].orderAnalysis.scope, 'window');
  assert.equal(checkRead(db, true, sample).rooms[0].orderAnalysis.scope, 'window');
  assert.equal(center.resources().windowCacheEntries, 0);
});
