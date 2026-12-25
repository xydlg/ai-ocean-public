import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseTable } from '../scripts/zhiqing-tables.mjs';
import { writeReport } from '../scripts/report.mjs';
import { publishReport } from '../scripts/report-file.mjs';

const extraHeads = ['直播间曝光人数', '进入直播间人数', '进房率'];
const heads = ['项目名称', '投放设置', '消耗(元)', extraHeads[0], '展示数', '点击数', extraHeads[1], '付费次数', extraHeads[2]];
const project = {
  heads,
  records: [{ cells: [['操作'], ['测试', 'ID: 70001'], ['预算 88 元', '出价 9 元'], ['22'], ['100'], ['500'], ['29'], ['0'], ['1'], ['0.00%']] }],
};

test('同一页复用列位置，新一页独立校验换序、同义重复及平台空值', async () => {
  const { pageFunnelReader } = await import('../scripts/funnel-columns.mjs');
  const read = pageFunnelReader(['直播间曝光人数', '直播间进入人数']);
  assert.equal(read(['10','2'])['进房率'], 0.2);
  assert.equal(read(['20','0'])['进房率'], 0);
  const next = pageFunnelReader(['进房人数', '直播间曝光人数', '进房率']);
  const reordered = next(['8', '10', '--']);
  assert.equal(reordered['进入直播间人数'], 8);
  assert.equal(reordered['进房率'], null);
  assert.throws(() => pageFunnelReader(['进房人数','直播间进入人数'])(['1','1']), /匹配到多列/u);
});

test('报表发布保持私有文件权限，完整替换 PNG 与文本，发布失败清理临时文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'report-publish-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const directory = join(root, 'private');
  const path = join(directory, 'report');
  await publishReport(path, '读取完成', 0o700);
  assert.equal(await readFile(path, 'utf8'), '读取完成');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const bytes = Buffer.from([137,80,78,71,0,255]);
  await publishReport(path, bytes);
  assert.deepEqual(await readFile(path), bytes);
  const occupied = join(directory, 'occupied');
  await mkdir(occupied);
  await assert.rejects(publishReport(occupied, bytes));
  assert.deepEqual((await readdir(directory)).sort(), ['occupied','report']);
});

test('广告模式按表头对齐同一行五维四率，保留零值，普通模式和素材不采集', async () => {
  const { readFunnelRow } = await import('../scripts/funnel-columns.mjs');
  const [row] = parseTable(project, 'projects', readFunnelRow).rows;
  assert.equal(row.impr, 500);
  assert.equal(row.funnel['直播间曝光人数'], 100);
  assert.equal(row.funnel['进入直播间人数'], 0);
  assert.equal(row.funnel['进房率'], 0);
  assert.equal(row.funnel['商品点击人数'], null);
  assert.ok(!Object.hasOwn(parseTable(project, 'projects').rows[0], 'funnel'));
  const materials = { heads: ['素材名称和ID', '消耗(元)', '展示数', '点击数', '付费次数', '进房率'],
    records: [{ cells: [['视频', '素材ID: 1234'], ['1'], ['2'], ['3'], ['4'], ['2%']] }] };
  assert.ok(!Object.hasOwn(parseTable(materials, 'materials', readFunnelRow).rows[0], 'funnel'));
});

test('智擎广告报告显示本轮列覆盖、推算及项目值；无广告时保留覆盖，历史报告沿用原展示', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-funnel-report-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { readFunnelRow, formatFunnel } = await import('../scripts/funnel-columns.mjs');
  const [row] = parseTable(project, 'projects', readFunnelRow).rows;
  const funnelColumns = { available: extraHeads, added: ['直播间曝光人数'], missing: ['商品点击人数'], derivable: ['商品曝光率'] };
  const render = async report => {
    const { path } = await writeReport({ accountId: '10001', day: '2030-04-12', ...report }, { directory });
    return readFile(path, 'utf8');
  };
  const html = await render({ funnelColumns, projects: [{ ...row, materials: [] }] });
  const formatted = formatFunnel(row.funnel, funnelColumns);
  assert.ok(html.includes(formatted));
  assert.ok(html.indexOf(formatted) < html.indexOf('广告下的素材'));
  const empty = await render({ funnelColumns, projects: [] });
  assert.match(empty, /本轮补选 直播间曝光人数/u);
  assert.match(empty, /可按相邻人数推算 商品曝光率/u);
  assert.match(empty, /缺少 商品点击人数/u);
  assert.match(empty, /广告为 0 条/u);
  assert.doesNotMatch(await render({ projects: [] }), /广告五维四率/u);
});
