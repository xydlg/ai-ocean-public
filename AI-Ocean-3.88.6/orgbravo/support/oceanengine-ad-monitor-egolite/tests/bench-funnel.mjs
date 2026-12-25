import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pageFunnelReader } from '../scripts/funnel-columns.mjs';
import { parseTable } from '../scripts/zhiqing-tables.mjs';

// node support/oceanengine-ad-monitor-egolite/tests/bench-funnel.mjs /path/to/baseline-checkout
const [baseline] = process.argv.slice(2);
if (!baseline) throw new Error('请传入优化前的源码目录。');
const previous = name => import(pathToFileURL(resolve(baseline, 'support/oceanengine-ad-monitor-egolite/scripts', name)));
const { readFunnelRow } = await previous('funnel-columns.mjs');
const { parseTable: previousTable } = await previous('zhiqing-tables.mjs');

const heads = ['项目名称','投放设置','项目状态','消耗(元)','展示数','点击数','付费次数',
  '直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率',
  ...Array.from({length:24}, (_, i) => '其他指标' + i)];
const pages = Array.from({length:20}, (_, page) => ({
  heads: heads.slice(),
  records: Array.from({length:50}, (_, row) => ({
    cells: [['项目','ID: ' + (page * 50 + row)], ['预算 12 元 出价 1 元'], ['投放中'],
      ...heads.slice(3).map((name, col) => [name.includes('率') ? '12.5%' : String(100 + row + col)])],
  })),
}));

function measure(name, before, after) {
  assert.deepEqual(after(), before());
  for (let i = 0; i < 2; i++) {
    before();
    after();
  }
  const oldTimes = [], newTimes = [];
  const methods = [[before, oldTimes], [after, newTimes]];
  for (let i = 0; i < 9; i++) {
    for (const [run, times] of methods) {
      const start = performance.now();
      run();
      times.push(performance.now() - start);
    }
    methods.reverse();
  }
  const median = times => times.sort((a,b) => a-b)[Math.floor(times.length / 2)];
  const beforeMs = median(oldTimes), afterMs = median(newTimes);
  console.log(JSON.stringify({name, pages:pages.length, rowsPerPage:50, columns:heads.length, beforeMs, afterMs, speedup:beforeMs / afterMs}));
}

measure('全部项目字段及漏斗', () => pages.map(page => previousTable(page, 'projects', readFunnelRow)), () => pages.map(page => {
  const read = pageFunnelReader(page.heads);
  return parseTable(page, 'projects', (_, cells) => read(cells));
}));
measure('漏斗行', () => pages.map(page => page.records.map(({cells}) => readFunnelRow(page.heads, cells))), () => pages.map(page => {
  const read = pageFunnelReader(page.heads);
  return page.records.map(({cells}) => read(cells));
}));
