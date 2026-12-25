import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createAdWindow} from '../src/orgalpha/ad-window.mjs';
import {updateAccount} from '../src/orgalpha/center.mjs';
import {roomGroups, visibleRooms} from '../src/orgalpha/center-rooms.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgalpha/center-store.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {testOutput} from './test-output.mjs';

const start = Date.parse('2026-12-17T10:03:01+08:00');
const minute = 60_000;
const first = '1000000000000010', second = '1000000000000011';
const identity = {awemeId: 'dd_10', name: '本地测试'};
const room = {roomId: '90071992547409931', anchorId: '90071992547409932', ...identity,
  status: 'LIVING', startedAt: start - minute, endedAt: null};
const live = (observedAt, accountIds = [first]) => ({...room, accountIds, adEligible: true, observedAt});
const expected = (from, through, spendFen, count, total = 1) => ({from, through, spendFen, count, covered: total, total});

function detail(at, fen, paid) {
  const row = {awemeId: identity.awemeId, enabled: true, shows: 200, clicks: 30, spendFen: fen, paid};
  return {settingsAt: at, materialsAt: at, issues: [], partial: false,
    standard: [{...row, id: '101', projectId: '101'}],
    marketing: [{...row, id: '201', projectId: '202', parentEnabled: true}],
    tasks: [{...row, id: '301', projectId: '101'}],
    materials: [{...row, id: '401', edition: 'marketing', projectId: '202', adId: '201'}]};
}

function account(at, fen, paid, accountId = first) {
  return {accountId, awemes: [identity], metricsAt: at, detailAt: at, materialsAt: at, detailIssues: [],
    detailPartial: false, stale: false, detailOmitted: false, detail: detail(at, fen, paid)};
}

function memory(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return createAdWindow(db).measure;
}

function ingest(db, at, fen, paid) {
  const day = beijingDay(at);
  const store = createCenterStore(db);
  store.directory([{accountId: first, name: '本地测试户'}], at);
  const [row] = store.accounts();
  const update = (kind, data) => updateAccount(store, row, kind, data, at, day, false);
  store.atomic(() => {
    update('awemes', [identity]);
    update('rooms', [room]);
    update('cost', 9999999);
    row.liveAwemes = new Set([identity.awemeId]);
    update('detail', detail(at, fen, paid));
    store.save(row, flags.rooms | flags.cost | flags.detail | flags.awemes);
  });
  const records = store.snapshotAccounts();
  const groups = roomGroups(records, at);
  const [view] = visibleRooms(store, groups, new Set([first]), undefined, at, false);
  assert.equal(view.adEligible, true);
  const accounts = records.map(({accountId, data}) => ({
    accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.settingsAt,
    metricsAt: data.detail.at, detailPartial: data.detail.partial, detailIssues: data.detail.issues,
    materialsAt: data.detail.materialsAt, stale: false, detailOmitted: false, costFen: data.cost.value,
  }));
  return {view, accounts};
}

test('中心实际明细入库再重开，仅按智擎项目与标准单元取增量，不重复累加任务、素材、日总额', t => {
  const root = join(testOutput, '10');
  mkdirSync(root, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(root, 'window-'));
  const path = join(dir, 'center.sqlite');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  let db = new DatabaseSync(path);
  const base = ingest(db, start, 805, 6);
  assert.equal(createAdWindow(db).measure(base.view, base.accounts, start), null);
  db.close();
  db = new DatabaseSync(path);
  t.after(() => db.close());
  const {measure} = createAdWindow(db);
  const at = start + minute;
  const {view, accounts} = ingest(db, at, 955, 9);
  const verified = expected(start, at, 300, 6);
  const adWindow = measure(view, accounts, at);
  assert.deepEqual(adWindow, verified);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  assert.deepEqual(measure(view, accounts, at + 1), verified);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
  const settings = {mode: 'auto', adScope: 'unknown', targetCostFen: 50, targetCount: 999};
  const analysis = resolveOrderAnalysis({...view, adWindow}, settings, at);
  assert.equal(analysis.scope, 'window');
  assert.equal(analysis.source, 'ad');
  assert.equal(analysis.costFen, 50);
  assert.equal(analysis.targetCount, null);
  assert.equal(analysis.targetCostFen, null);
  assert.equal(view.orderCount, null);
  assert.equal(view.costBasis, null);
  const end = {...view, status: 'END', endedAt: at, observedAt: at + 500};
  const later = [account(at + 500, 4500, 70)];
  assert.deepEqual(measure(end, later, at + 500), verified);
  assert.equal(measure({...end, endedAt: at - 1}, later, at + 500), null);
  const archive = createAdArchive(db);
  const orderAnalysis = resolveOrderAnalysis({...end, adWindow}, settings, at + 500);
  archive.record([{...end, orderAnalysis}], at + 500);
  assert.deepEqual(archive.read(beijingDay(at), [first], at + 500).rows[0].orderAnalysis, orderAnalysis);
});

test('多户共同完成采样才推进同一观测期，部分刷新不重计，设置缓存时间不冒充指标时间', t => {
  const measure = memory(t);
  const t1 = start + minute, t2 = t1 + minute;
  const ids = [first, second];
  const a = account(start - 10_000, 10, 3), b = account(start, 20, 2, second);
  const c = account(t1 - 8_000, 50, 4), d = account(t1, 30, 3, second);
  c.detailAt = c.detail.settingsAt = start - 10_000;
  const e = account(t2 - 5_000, 60, 4), f = account(t2, 60, 6, second);
  assert.equal(measure(live(start, ids), [b, a], start), null);
  assert.equal(measure(live(t1, ids), [c, b], t1), null);
  const initial = expected(start, t1, 100, 4, 2);
  assert.deepEqual(measure(live(t1, ids.toReversed()), [c, d, account(t1, 999, 15, '888')], t1), initial);
  assert.deepEqual(measure(live(t2, ids), [d, e], t2), initial);
  assert.deepEqual(measure(live(t2, ids), [e, f], t2), expected(start, t2, 180, 10, 2));
  assert.equal(measure(live(t2, ids), [e], t2), null);
  assert.equal(measure(live(t2, ids), [e, f], t2), null);
});

test('单版明确零次、同额和迟到回传可核实，纯素材缺失沿用中心核准的广告指标', t => {
  const measure = memory(t);
  const read = (at, fen, paid) => {
    const a = account(at, fen, paid);
    a.detail.marketing = [];
    a.detail.standard[0].awemeId = null;
    a.analysisCore = a.stale = a.detailPartial = a.detail.partial = true;
    a.detailIssues = a.detail.issues = ['materialsLimit'];
    a.materialsAt = a.detail.materialsAt = null;
    a.detail.materials = [];
    return measure(live(at), [a], at);
  };
  assert.equal(read(start, 80, 1), null);
  assert.deepEqual(read(start + 1, 90, 1), expected(start, start + 1, 10, 0));
  assert.deepEqual(read(start + 2, 90, 1), expected(start, start + 2, 10, 0));
  assert.deepEqual(read(start + 3, 90, 2), expected(start, start + 3, 10, 1));
});

test('单个对象消耗回退保留窗口和最高值，付费次数回退仍须重新建基线', t => {
  for (const field of ['paid', 'spendFen']) {
    const measure = memory(t);
    const read = (n, value) => {
      const at = start + n;
      const a = account(at, 100 + n, 100 + n);
      a.detail.standard[0][field] = value;
      return measure(live(at), [a], at);
    };
    assert.equal(read(0, 99), null);
    assert.deepEqual(read(1, 100), expected(start, start + 1, 2, 2));
    if (field === 'paid') {
      assert.equal(read(2, 99), null);
      assert.equal(read(3, 99), null);
      assert.equal(read(4, 100), null);
      assert.deepEqual(read(5, 101), expected(start + 4, start + 5, 2, 2));
    } else {
      assert.deepEqual(read(2, 99), expected(start, start + 2, 3, 4));
      assert.deepEqual(read(3, 0), expected(start, start + 3, 4, 6));
      assert.deepEqual(read(4, 100), expected(start, start + 4, 5, 8));
      assert.deepEqual(read(5, 101), expected(start, start + 5, 7, 10));
    }
  }
});

test('同一时刻矛盾、乱序重放、明细新增或消失都不能产生虚假增量', t => {
  const measure = memory(t);
  const read = (n, amount, add) => {
    const at = start + n;
    const a = account(at, amount, amount);
    if (add) a.detail.marketing.push({...a.detail.marketing[0], id: '203'});
    return measure(live(at), [a], at);
  };
  assert.equal(read(0, 10), null);
  assert.deepEqual(read(1, 11), expected(start, start + 1, 2, 2));
  assert.equal(read(0, 12), null);
  assert.equal(read(1, 12), null);
  assert.equal(read(2, 13), null);
  assert.equal(read(3, 14, true), null);
  assert.deepEqual(read(4, 15, true), expected(start + 3, start + 4, 3, 3));
  assert.equal(read(5, 16), null);
  assert.deepEqual(read(6, 17), expected(start + 5, start + 6, 2, 2));
});

test('缺项、共户、重复、来源或归属不明、日值无效和溢出均不核算', t => {
  const at = start + minute;
  for (const invalidate of [
    a => a.awemes.push({awemeId: '另一个号'}), a => a.awemes = [], a => a.awemes = [{...identity, valid: false}],
    a => a.company = 'other', a => a.detail.company = 'other', a => a.detail.standard[0].accountId = second,
    a => a.detail.marketing[0].awemeId = '其他号', a => a.detail.standard[0].projectId = '999',
    a => a.detail.marketing[0].projectId = '101', a => a.detail.marketing[0].projectId = '201',
    a => a.detail.standard.push(a.detail.standard[0]), a => a.detail.marketing = null,
    a => a.detail.standard = a.detail.marketing = [], a => a.detail.truncated = true, a => a.stale = true,
    a => a.detailOmitted = true, a => a.detailPartial = true, a => a.detail.issues = ['marketingOwner'],
    a => a.detail.standard[0].paid = null, a => a.detail.marketing[0].spendFen = -1,
    a => a.detail.standard[0].paid = 1.5, a => a.detail.standard[0].spendFen = Number.MAX_SAFE_INTEGER,
    a => a.metricsAt = at + 1, a => a.metricsAt = null, a => a.detailAt = at - freshMs,
  ]) {
    const measure = memory(t);
    assert.equal(measure(live(start), [account(start, 1, 0)], start), null);
    const a = account(at, 2, 1);
    invalidate(a);
    assert.equal(measure(live(at), [a], at), null, String(invalidate));
  }
});

test('只有完整、无重叠并在核实的直播时段内才可出结果，缺户后须新读数', t => {
  const measure = memory(t);
  const at = start + minute;
  const a = account(at, 9, 9);
  assert.equal(measure(live(start), [account(start, 1, 0)], start), null);
  for (const patch of [{adEligible: false}, {adConflict: true}, {overlap: true}, {mixed: true},
    {company: 'other'}, {reportRegressed: true}, {demo: true}, {accountIds: [first, first]},
    {observedAt: at + 1}, {status: 'PREPARING'}, {status: 'END'}, {endedAt: at - 2}]) {
    assert.equal(measure({...live(at), ...patch}, [a], at), null);
  }
  assert.equal(measure(live(at - 1), [a], at), null);
  assert.deepEqual(measure(live(at), [a], at), expected(start, at, 16, 18));
  assert.equal(measure(live(at), [a, a], at), null);
  assert.equal(measure(live(at), [a], at), null);
  assert.equal(measure(live(at + 1), [account(at + 1, 10, 10)], at + 1), null);
  assert.deepEqual(measure(live(at + 2), [account(at + 2, 11, 11)], at + 2), expected(at + 1, at + 2, 2, 2));
});

test('连续两场、变更户组和北京时间跨日分别建立基线，超龄和漏采不补零', t => {
  const measure = memory(t);
  const midnight = Date.parse('2026-12-18T00:00:00+08:00');
  const read = (at, amount, patch = {}, stamp = at) => measure({...live(at), ...patch},
    (patch.accountIds ?? [first]).map(id => account(stamp, amount, amount, id)), at);
  assert.equal(read(start, 1), null);
  assert.equal(read(start + freshMs, 2), null);
  assert.deepEqual(read(start + freshMs + 1, 3), expected(start + freshMs, start + freshMs + 1, 2, 2));
  const change = {accountIds: [first, second]};
  assert.equal(read(start + freshMs + 2, 4, change), null);
  assert.equal(read(start + freshMs + 3, 5), null);
  const next = {roomId: '501', startedAt: midnight - minute};
  assert.equal(read(midnight - 5, 19, next, midnight - minute - 1), null);
  assert.equal(read(midnight - 4, 20, next), null);
  assert.deepEqual(read(midnight - 1, 21, next), expected(midnight - 4, midnight - 1, 2, 2));
  assert.equal(read(midnight, 22, next, midnight - 1), null);
  assert.equal(read(midnight, 0, next), null);
  assert.deepEqual(read(midnight + 1, 5, next), expected(midnight, midnight + 1, 10, 10));
  assert.equal(read(midnight + freshMs + 1, 5, next, midnight + 1), null);
});

test('户组切换期间缺失新户明细，切回原户组不能恢复旧基线', t => {
  const measure = memory(t);
  assert.equal(measure(live(start), [account(start, 1, 1)], start), null);
  assert.deepEqual(measure(live(start + 1), [account(start + 1, 4, 2)], start + 1),
    expected(start, start + 1, 6, 2));
  assert.equal(measure(live(start + 2, [first, second]), [account(start + 2, 5, 3)], start + 2), null);
  assert.equal(measure(live(start + 3), [account(start + 3, 6, 3)], start + 3), null);
  assert.deepEqual(measure(live(start + 4), [account(start + 4, 7, 5)], start + 4),
    expected(start + 3, start + 4, 2, 4));
});

test('多户跨轮无交集、相差超过一分钟或只刷新部分户时不拼接新旧读数', t => {
  const measure = memory(t);
  const read = (left, right, value) => {
    const a = account(start + left, value, value);
    const b = account(start + right, value, value, second);
    const at = Math.max(a.metricsAt, b.metricsAt);
    return measure(live(at, [first, second]), [a, b], at);
  };
  assert.equal(read(0, minute, 1), null);
  assert.equal(read(minute + 1, 2 * minute + 2, 2), null);
  assert.deepEqual(read(2 * minute + 1, 2 * minute + 2, 2),
    expected(start + minute, start + 2 * minute + 2, 4, 4, 2));
  assert.equal(read(2 * minute, 2 * minute + 3, 3), null);
});
