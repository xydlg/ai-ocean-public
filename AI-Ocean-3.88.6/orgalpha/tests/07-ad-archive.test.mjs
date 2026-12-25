import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {orderReading} from '../src/orgalpha/web/insights.js';
import {testOutput} from './test-output.mjs';

const day = '2026-12-17';
const midnight = Date.parse(day + 'T00:00:00+08:00');
const dayMs = 86_400_000;
const now = midnight + 180_000;
const accounts = ['108', '103'];
const policy = {mode: 'auto', adScope: 'account', targetCostFen: 3000, targetCount: 10};

function archiveFor(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return createAdArchive(db);
}

function ended(roomId, endedAt, accountIds, paid) {
  return {roomId, awemeId: 'orgalpha_test', anchorName: '复盘测试', anchorId: '808', accountIds,
    startedAt: endedAt - 3_600_000, endedAt, observedAt: now, status: 'END', partial: true,
    sessionSpendFen: accountIds.length * 3000, orderCount: null, ordersAt: null, adEligible: true,
    adSamples: accountIds.map(accountId => ({accountId, paid, fen: 3000, at: now}))};
}

function analyzed(room, at) {
  return {...room, orderAnalysis: resolveOrderAnalysis(room, policy, at)};
}

test('跨午夜连播按北京时间下播日归档，缺少任一关联户时整场不可见', t => {
  const archive = archiveFor(t);
  const previous = analyzed(ended('1001', midnight - 1, accounts, 1), now);
  const current = analyzed(ended('1002', midnight, accounts, 0), now);
  const later = analyzed(ended('1003', midnight + 60_000, ['108'], 3), now);
  archive.record([previous, current, later], now);
  assert.deepEqual(archive.read('2026-12-16', ['103'], now), {day: '2026-12-16', asOf: now, truncated: false, rows: []});
  assert.deepEqual(archive.read('2026-12-16', accounts, now).rows.map(r => r.roomId), ['1001']);
  assert.deepEqual(archive.read(day, ['108'], now).rows.map(r => r.roomId), ['1003']);
  const {rows} = archive.read(day, accounts.toReversed(), now);
  assert.deepEqual(rows.map(r => r.roomId), ['1003', '1002']);
  assert.deepEqual(rows[1].orderAnalysis, current.orderAnalysis);
  assert.deepEqual(rows[1].accountIds, accounts);
  assert.equal(rows[1].orderAnalysis.count, 0);
  assert.equal(rows[1].orderAnalysis.costFen, null);
  assert.equal(rows[1].ordersAt, null);
  assert.equal(rows[1].orderCount, null);
  assert.deepEqual(archive.read(day, [], now).rows, []);
  assert.throws(() => archive.read(day, ['108', '108'], now), {status: 503});
});

test('观测期只采用核算区间的增量，企业实单为零时保留零单', t => {
  const archive = archiveFor(t);
  const room = ended('2001', midnight + 120_000, accounts, 9);
  const window = {from: midnight + 1000, through: midnight + 80_000, spendFen: 751, count: 2, covered: 2, total: 2};
  const observed = analyzed({...room, adSamples: [], adWindow: window}, now);
  const crm = analyzed({...room, roomId: '2002', partial: false, ordersAt: now, orderCount: 0,
    spendByAccount: room.adSamples.map(({accountId, fen, at}) => ({accountId, fen, at})),
    costBasis: {firstAt: room.endedAt, through: room.endedAt, spendFen: 6000, orderCount: 0, unmatchedSpendFen: 0}}, now);
  archive.record([observed, crm], now);
  const {rows} = archive.read(day, accounts, now);
  assert.equal(rows.length, 2);
  const a = orderReading(rows[0], now, 2);
  assert.deepEqual([a.scope, a.source, a.from, a.through, a.spendFen, a.count, a.costFen],
    ['window', 'ad', window.from, window.through, 751, 2, 376]);
  assert.equal(rows[0].sessionSpendFen, 6000);
  assert.equal(rows[0].orderCount, null);
  const b = orderReading(rows[1], now, 2);
  assert.deepEqual([b.scope, b.source, b.spendFen, b.count, b.costFen], ['room', 'crm', 6000, 0, null]);
  assert.deepEqual([rows[1].ordersAt, rows[1].orderCount], [now, 0]);
});

test('固定广告来源保留原始实单，恢复自动选择后只按最新实单核算并标出订正', t => {
  const archive = archiveFor(t);
  const room = ended('2101', midnight, accounts, 3);
  Object.assign(room, {partial: false, ordersAt: now, orderCount: 8,
    spendByAccount: room.adSamples.map(({accountId, at, fen}) => ({accountId, at, fen})),
    costBasis: {firstAt: midnight, through: midnight, spendFen: 6000, orderCount: 8, unmatchedSpendFen: 0}});
  const ad = {...room, orderAnalysis: resolveOrderAnalysis(room, {...policy, mode: 'ad'}, now)};
  archive.record([ad], now);
  const [before] = archive.read(day, accounts, now).rows;
  assert.deepEqual([before.orderAnalysis.source, before.orderAnalysis.count, before.orderCount, before.ordersAt],
    ['ad', 6, 8, now]);
  archive.record([analyzed(room, now + 1)], now + 1);
  const after = archive.read(day, accounts, now + 1).rows;
  assert.equal(after.length, 1);
  assert.deepEqual([after[0].orderAnalysis.source, after[0].orderAnalysis.count, after[0].orderAnalysis.costFen],
    ['crm', 8, 750]);
  assert.match(after[0].orderAnalysis.reason, /下播后订正/u);
});

test('下播后补记只留一条可见记录，保留原始核算依据，重启与过期快照不回退', t => {
  const root = join(testOutput, '07');
  mkdirSync(root, {recursive: true});
  const work = mkdtempSync(join(root, 'archive-'));
  const file = join(work, 'archive.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(work, {recursive: true, force: true});
  });
  const archive = createAdArchive(db);
  const room = ended('3001', midnight, accounts, 1);
  const initial = analyzed(room, now);
  archive.record([initial], now);
  archive.record([initial], now);
  const at = now + dayMs;
  const updated = analyzed({...room, observedAt: at, adSamples: room.adSamples.map(row => ({...row, at, paid: 3}))}, at);
  archive.record([updated], at);
  archive.record([updated], at);
  archive.record([initial], at + 1);
  const stale = analyzed(updated, at + 300_000);
  assert.equal(stale.orderAnalysis.source, 'none');
  archive.record([stale], at + 300_000);
  db.close();
  db = new DatabaseSync(file);
  const saved = createAdArchive(db).read(day, accounts, at + 300_001).rows;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].observedAt, at);
  assert.equal(saved[0].orderAnalysis.count, 6);
  assert.match(saved[0].orderAnalysis.reason, /下播后订正/u);
  const receipts = db.prepare('SELECT payload FROM dd_ad_archive ORDER BY revision').all();
  assert.deepEqual(receipts.map(row => JSON.parse(row.payload).orderAnalysis), [initial.orderAnalysis, updated.orderAnalysis]);
});

test('拒绝重复房间、跨企业、未下播、报表回退、户组缩减和覆盖不足的快照', t => {
  const archive = archiveFor(t);
  const room = analyzed(ended('4001', midnight, accounts, 5), now);
  const insufficient = {...room.orderAnalysis, covered: 1};
  archive.record([room, room, {...room, roomId: '4002', company: 'other'}, {...room, roomId: '4003', status: 'LIVING'},
    {...room, roomId: '4004', reportRegressed: true}, {...room, roomId: '4005', orderAnalysis: insufficient},
    {...room, roomId: '4006', dataIssue: 'coverage'}, {...room, roomId: '4007', observedAt: now + 1},
    {...room, roomId: '4008', accountIds: ['103', '103']}, {...room, roomId: '4009', demo: true}], now);
  assert.deepEqual(archive.read(day, accounts, now).rows, []);
  archive.record([room], now);
  archive.record([analyzed(ended('4001', midnight, ['103'], 5), now)], now + 1);
  assert.deepEqual(archive.read(day, accounts, now + 1).rows, []);
  archive.record([room], now + 2);
  assert.equal(archive.read(day, accounts, now + 2).rows.length, 1);
  assert.deepEqual(archive.read(day, ['103'], now + 2).rows, []);
});

test('按可见场次截断，保留最近三十个北京时间自然日', t => {
  const archive = archiveFor(t);
  const list = Array.from({length: 513}, (_, i) => analyzed(ended(String(5000 + i), midnight + i,
    i === 512 ? accounts : ['103'], 1), now));
  archive.record(list, now);
  const restricted = archive.read(day, ['103'], now);
  assert.equal(restricted.truncated, false);
  assert.equal(restricted.rows.length, 512);
  assert.equal(restricted.rows[0].roomId, '5511');
  const all = archive.read(day, accounts, midnight + 30 * dayMs - 1);
  assert.equal(all.truncated, true);
  assert.equal(all.rows.length, 512);
  assert.equal(all.rows[0].roomId, '5512');
  assert.equal(all.rows.at(-1).roomId, '5001');
  assert.throws(() => archive.read(day, accounts, midnight + 30 * dayMs), {status: 400});
  assert.throws(() => archive.read('2026-12-18', accounts, now), {status: 400});
  assert.throws(() => archive.read('2026-11-31', accounts, now), {status: 400});
  archive.record([], midnight + 30 * dayMs);
  assert.deepEqual(archive.read(day, accounts, now).rows, []);
});
