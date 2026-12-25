import assert from 'node:assert/strict';
import test from 'node:test';
import { renderLegacyReport } from '../scripts/legacy-report.mjs';

const scope = { accountName: '示例户', timeZone: 'Asia/Taipei' };
const time = '2025-06-26T12:01:02.000Z';
const metrics = { spend: 100, shows: 2, clicks: 1, paid: 0 };
function example() {
  const row = { ...metrics, name: 'a|b', id: '3', enabled: false, status: null };
  const material = { kind: 'table', totalCount: 1, summary: metrics, allRows: [row], rows: [], readAt: time };
  const unit = { ...metrics, id: '1', projectId: '2', name: '测试', enabled: null, material };
  return { units: [unit], totalCount: 1, summary: metrics, updated: '06-26 20:01更新', date: '2025-06-26',
    accountId: '4', accountSpend: null, listReadAt: time, timing: { totalMs: 1500, firstPageMs: 100, materialsMs: 1400 } };
}

test('展示恰好100元零付费的完整素材并按口径标记，保留未记录和时区', () => {
  const result = renderLegacyReport(example(), scope);
  assert.ok(result.includes('a\\|b | 3 | 关 | 未记录 | 100.00 | 2 | 1 | 0 | 否'));
  assert.ok(result.includes('共 1 条素材明细，其中 0 条'));
  assert.ok(result.includes('20:01:02'));
  assert.ok(result.includes('账户栏日消耗（元）未记录'));
});

test('拒绝缺行、素材汇总或单元汇总错误、必需指标缺失', () => {
  for (const alter of [
    r => { r.units[0].material.allRows = []; },
    r => { r.units[0].material.summary = { ...metrics, clicks: 3 }; },
    r => { r.summary = { ...metrics, shows: 1 }; },
    r => { r.units[0].shows = null; },
  ]) {
    const r = example();
    alter(r);
    assert.throws(() => renderLegacyReport(r, scope));
  }
});

test('区分没有明细可读的直播与显式空表', () => {
  const r = example();
  for (const [kind, note] of [['live', '素材级指标未记录'], ['empty', '显示 0 条记录']]) {
    r.units[0].material = { kind, readAt: time, rows: [], totalCount: kind === 'live' ? null : 0 };
    assert.ok(renderLegacyReport(r, scope).includes(note));
  }
});

test('五维四率位于对应单元与素材之间，空账户仍列出配置和可推算指标', async () => {
  const { readFunnelRow, formatFunnel } = await import('../../oceanengine-ad-monitor-egolite/scripts/funnel-columns.mjs');
  const r = example();
  r.funnelColumns = {available:['商品曝光人数','商品点击人数'], missing:['商品点击率'], added:[], derivable:['商品点击率']};
  r.units[0].funnel = readFunnelRow(r.funnelColumns.available,['3','0']);
  const report = renderLegacyReport(r,{...scope,formatFunnel});
  const start = report.indexOf('## 测试');
  assert.ok(start >= 0);
  const pos = report.indexOf(formatFunnel(r.units[0].funnel,r.funnelColumns),start);
  assert.ok(pos > start && pos < report.indexOf('| 素材名称',start));
  r.units = [];
  r.totalCount = 0;
  r.summary = {spend:0, shows:0, clicks:0, paid:0};
  const empty = renderLegacyReport(r,{...scope,formatFunnel});
  assert.ok(empty.includes('平台缺列 商品点击率'));
  assert.ok(empty.includes('可由人数计算 商品点击率'));
});

test('入选计数相同而归属或指标不一致时拒绝报告', () => {
  for (const change of [{ id: '4' }, { clicks: 4 }]) {
    const r = example();
    const m = r.units[0].material;
    m.allRows[0].paid = 1;
    m.summary = { ...m.summary, paid: 1 };
    m.rows = [{ ...m.allRows[0], ...change }];
    assert.throws(() => renderLegacyReport(r, scope), /入选素材明细不符/);
  }
});
