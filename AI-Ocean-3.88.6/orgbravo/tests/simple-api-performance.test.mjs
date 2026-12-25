import assert from 'node:assert/strict';
import test from 'node:test';
import {apiPerformanceMetrics} from '../src/simple/api-performance.mjs';

test('广告成本按整数分四舍五入，点击率保留两个百分点小数位', () => {
  assert.deepEqual(apiPerformanceMetrics({spendFen:57336,impressions:1668,clicks:89,conversions:1}),
    {ctrPercent:5.34,cpcFen:644,cpmFen:34374});
  assert.deepEqual(apiPerformanceMetrics({spendFen:1,impressions:32,clicks:1,conversions:2}),
    {ctrPercent:3.13,cpcFen:1,cpmFen:31});
});

test('零值和未取得的数据分别处理，各指标仅使用自己的分子分母', () => {
  assert.deepEqual(apiPerformanceMetrics({spendFen:0,impressions:4,clicks:0,conversions:0}),
    {ctrPercent:0,cpcFen:null,cpmFen:0});
  assert.deepEqual(apiPerformanceMetrics({spendFen:0,impressions:null,clicks:3,conversions:1}),
    {ctrPercent:null,cpcFen:0,cpmFen:null});
  assert.deepEqual(apiPerformanceMetrics({spendFen:-1,impressions:10,clicks:1,conversions:1}),
    {ctrPercent:10,cpcFen:null,cpmFen:null});
  const unknown={ctrPercent:null,cpcFen:null,cpmFen:null};
  assert.deepEqual(apiPerformanceMetrics(null),unknown);
  assert.deepEqual(apiPerformanceMetrics({spendFen:'50',impressions:0,clicks:0,conversions:3.5}),unknown);
});

test('大整数汇总先缩放再除法，超出安全范围的派生金额保留未知', () => {
  const n=Number.MAX_SAFE_INTEGER;
  assert.deepEqual(apiPerformanceMetrics({spendFen:n,impressions:n,clicks:n,conversions:n}),
    {ctrPercent:100,cpcFen:1,cpmFen:1000});
  assert.equal(apiPerformanceMetrics({spendFen:n,impressions:1}).cpmFen,null);
});
