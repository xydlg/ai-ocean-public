import assert from 'node:assert/strict';
import test from 'node:test';
import {createWallDemo, DEMO_PLAN, wallFrame} from '../src/dashboard/web/wall-demo.mjs';

test('场次演示可重复回放，使用所选场次编号、开始时间和独立的采样数据', () => {
  const prepared = createWallDemo();
  assert.equal(prepared.planId, DEMO_PLAN.id);
  assert.deepEqual(prepared, createWallDemo());
  const other = createWallDemo({...DEMO_PLAN, id: 'another-plan'});
  assert.notDeepEqual(prepared.samples, other.samples);
  const nextDay = createWallDemo({...DEMO_PLAN,
    startsAt: '2026-12-02T20:00:00+08:00', endsAt: '2026-12-02T21:00:00+08:00'});
  assert.equal(nextDay.startMs - prepared.startMs, 86_400_000);
  for (const records of [nextDay.samples, nextDay.transcript, nextDay.actions]) {
    for (const row of records) assert.equal(row.at, nextDay.startMs + row.offset * 1000);
  }
});

test('逐轮新增消耗、出单可逐项加总，成本与消耗速率使用对应时间段', () => {
  const {samples} = createWallDemo();
  const first = samples[0];
  assert.deepEqual([first.offset, first.orders, first.spendFen], [0, 0, 0]);
  assert.equal(first.costPerOrderFen, null);
  assert.equal(first.spendRateFenPerMinute, null);
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1], row = samples[i];
    assert.ok(row.at > prev.at);
    assert.equal(row.orders, prev.orders + row.newOrders);
    assert.equal(row.spendFen, prev.spendFen + row.spendDeltaFen);
    assert.equal(row.costPerOrderFen, Math.round(row.spendFen / row.orders));
    assert.equal(row.spendRateFenPerMinute, row.spendDeltaFen * 60_000 / (row.at - prev.at));
  }
});

test('采样、逐字稿和人工/AI 操作按播放位置可重建，不泄露后续记录', () => {
  const demo = createWallDemo(), initial = wallFrame(demo);
  assert.equal(initial.offset, demo.initialOffset);
  assert.ok(initial.samples.length > 2 && initial.transcript.length > 2);
  assert.deepEqual(new Set(initial.actions.map(row => row.source)), new Set(['ai','human']));
  assert.ok(initial.actions.every(row => row.title && row.target && row.before && row.after && row.actor));
  const [first, second] = demo.transcript;
  const earlier = wallFrame(demo, second.offset - 0.001);
  assert.deepEqual(earlier.transcript, [first]);
  assert.deepEqual(wallFrame(demo, second.offset).transcript, [first, second]);
  assert.equal(earlier.sample, demo.samples.filter(row => row.at <= earlier.at).at(-1));
  assert.deepEqual(wallFrame(demo, Infinity).actions, demo.actions);
  assert.deepEqual(wallFrame(demo, -15), wallFrame(demo, 0));
  assert.deepEqual(initial, wallFrame(demo, demo.initialOffset));
});

test('短排期内的所有事件有界，合并同一毫秒的采样且避免除零', () => {
  const startMs = Date.parse(DEMO_PLAN.startsAt);
  for (const length of [59_000, 750, 3, 1]) {
    const demo = createWallDemo({...DEMO_PLAN, endsAt: new Date(startMs + length).toISOString()});
    assert.equal(demo.duration * 1000, length);
    assert.equal(demo.samples.at(-1).at, startMs + length);
    assert.equal(new Set(demo.samples.map(row => row.at)).size, demo.samples.length);
    for (const row of [...demo.samples, ...demo.transcript, ...demo.actions]) {
      assert.ok(row.at >= startMs && row.at <= startMs + length);
      assert.ok(row.offset >= 0 && row.offset <= demo.duration);
    }
    assert.ok(demo.samples.slice(1).every(row => Number.isFinite(row.spendRateFenPerMinute)));
  }
  assert.throws(() => createWallDemo({...DEMO_PLAN, endsAt: DEMO_PLAN.startsAt}), RangeError);
});
