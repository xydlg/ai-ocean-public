import assert from 'node:assert/strict';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {settlementTasks} from '../src/orgbravo/web/roster.js';
import {accounts, anchorId, day, dayMs, fixture, layout, midnight, now, options, recordInactive} from './orgbravo-directory-web-fixture.mjs';

const [a, b, c] = accounts;
const room = demoAccounts[2].host.roomId;

async function enter(page, target) {
  const center = target === 'settlement' ? 'duty' : 'management';
  await page.locator('#workspace-nav [data-page=' + center + ']').click();
  await page.locator('#workspace-subnav [data-page=' + target + ']').click();
  const root = page.locator('#workspace-content');
  await root.getByRole('heading', {name: target === 'settlement' ? '场次核算' : '订单绑定', exact: true}).waitFor();
  await root.getByText(/^版本 \d+/u).waitFor();
}

async function enterAudit(page) {
  await page.locator('#workspace-subnav [data-page=audit]').click();
  await page.locator('#workspace-audit-nav [data-page=rosterAudit]').click();
  const root = page.locator('#workspace-content');
  await root.getByRole('heading', {name: '订单绑定操作记录'}).waitFor();
  await root.getByText(/^版本 \d+/u).waitFor();
  assert.equal(await root.getByRole('button', {name: /新增绑定|订单候选|场次结算|诊断/u}).count(), 0);
}

async function unknownReadings(root) {
  const readings = root.locator('tbody tr').filter({hasText: room}).locator('td').nth(2);
  assert.deepEqual(await readings.locator('strong, p').allInnerTexts(), ['未知', '观测 未知', '实单未知', '实单更新 未知']);
}

test('名册从当日订单同步全号候选，手动核对抖音号与广告户，预览并保存、修改、解除', options, async t => {
  const {open, center} = await fixture(t);
  const {page, root, button, check, confirm, requests} = await open('admin', 1280);
  await enter(page, 'roster');
  assert.equal(await button(/审计记录|场次结算|诊断/u).count(), 0);
  await button(/^订单候选/u).click();
  await root.getByText('暂无订单候选记录').waitFor();
  await button('新增绑定').click();
  await root.getByLabel('订单主播 ID').fill(anchorId);
  await root.getByLabel('订单姓名').fill('合*');
  await root.getByLabel('主播展示名').fill('测试');
  await button('预览变更').click();
  assert.match(await root.innerText(), /掩码/u);
  await button('返回列表').click();
  await button('同步订单候选').click();
  await root.getByText(/当日 3 位/u).waitFor();
  assert.equal(await root.getByText('身份冲突', {exact: true}).filter({visible: true}).count(), 2);
  assert.equal(await button('选用候选').count(), 1);
  assert.doesNotMatch(await root.innerText(), /合\*|sample-order|sample-user/u);
  await layout(page);
  await root.getByRole('searchbox').fill(anchorId);
  assert.equal(await root.locator('tbody tr').count(), 1);
  await button('选用候选').click();
  assert.equal(await root.getByLabel('订单主播 ID').inputValue(), anchorId);
  assert.equal(await root.getByLabel('主播展示名').inputValue(), '');
  assert.equal(await root.locator('input:checked').count(), 0);
  await root.getByLabel('主播展示名').fill('合成<主播甲>');
  await check('抖音号 demo_chunhe').check();
  await root.getByText(/缺少关联户的抖音号/u).waitFor();
  await button('选中筛选结果').last().click();
  await root.getByLabel('生效时间（北京时间）').fill(day(midnight) + 'T00:10');
  await button('预览变更').click();
  for (const key of [a, b, anchorId, '合成<主播甲>', '00:10:00']) assert.ok((await root.innerText()).includes(key));
  assert.equal(requests.filter(row => row.request.action === 'save').length, 0);
  await confirm('保存绑定', 1);
  const [saved] = requests.filter(row => row.request.action === 'save');
  assert.deepEqual(saved, {domain: 'roster', request: {action: 'save', version: 0, orderAnchorId: anchorId,
    orderName: '合成甲', anchorName: '合成<主播甲>', awemeIds: ['demo_chunhe'], accountIds: [a, b], roomId: null,
    effectiveAt: midnight + 600_000, confirmed: true}});
  const entry = center.db.prepare('SELECT id,entry FROM td_roster_audit WHERE version=1').get();
  assert.equal(JSON.parse(entry.entry).orderAnchorId, anchorId);
  await button(/^主播绑定/u).click();
  const cells = root.locator('tbody tr').first().locator('td');
  for (const value of ['合成<主播甲>', '合成甲', anchorId]) assert.ok((await cells.first().innerText()).includes(value));
  assert.deepEqual((await cells.nth(2).innerText()).split('\n').slice(-2), [a, b]);
  await button('修改').click();
  await root.getByLabel('主播展示名').fill('合成新名');
  await button('预览变更').click();
  await confirm('保存绑定', 2);
  await button('解除').click();
  await button('预览解除').click();
  await confirm('解除绑定', 3);
  const remove = requests.find(row => row.request.action === 'remove').request;
  assert.deepEqual(remove, {action: 'remove', id: entry.id, version: 2, effectiveAt: remove.effectiveAt});
  assert.ok(Number.isSafeInteger(remove.effectiveAt));
  await enterAudit(page);
  assert.equal(await root.locator('tbody tr').count(), 3);
  assert.deepEqual(requests.filter(row => row.request.id).map(row => row.request.id), [entry.id, entry.id]);
  await layout(page);
});

test('失联绑定只显示原记录与当前可见关联，停用须独立确认且保留审计，普通设备隔离', options, async t => {
  const {open, center} = await fixture(t);
  const [partial, hidden] = recordInactive(center.db);
  const oldIdentity = /archived_|919100000000000001|旧展示名|原订单姓名|81420990000000000[01]/u;
  const {root, page, requests, button, confirm, pick} = await open('admin', 340);
  await enter(page, 'roster');
  await button(/^失联绑定 2$/u).click();
  const rows = root.locator('tbody tr');
  assert.equal(await rows.count(), 2);
  assert.equal(await button(/修改|新增|选用|同步/u).count(), 0);
  assert.doesNotMatch(await root.textContent(), oldIdentity);
  const visible = await rows.filter({hasText: partial}).innerText();
  for (const value of [b, 'demo_chunhe', '记录版本 1', day(midnight - dayMs)]) assert.ok(visible.includes(value));
  for (const value of [a, c]) assert.ok(!visible.includes(value));
  await pick('筛选失联绑定').selectOption('无可见关联');
  assert.equal(await rows.count(), 1);
  assert.ok((await rows.innerText()).includes(hidden));
  assert.doesNotMatch(await rows.innerText(), /demo_|99910200000000000/u);
  await button('停用').click();
  assert.ok((await root.innerText()).includes(hidden));
  assert.ok(await button('确认停用失联绑定').isDisabled());
  await button('返回核对').click();
  await pick('筛选失联绑定').selectOption('');
  await root.getByRole('searchbox').fill(partial);
  await button('停用').click();
  assert.ok((await root.innerText()).includes(partial));
  assert.doesNotMatch(await root.textContent(), oldIdentity);
  assert.equal(requests.filter(row => row.request.action === 'remove').length, 0);
  await layout(page);
  await confirm('停用失联绑定', 3);
  const changes = requests.filter(row => row.domain === 'roster' && row.request.action !== 'list');
  assert.equal(changes.length, 1);
  const {effectiveAt} = changes[0].request;
  assert.ok(Number.isSafeInteger(effectiveAt) && effectiveAt >= midnight);
  assert.deepEqual(changes[0], {domain: 'roster', request: {action: 'remove', version: 2, id: partial, effectiveAt, confirmed: true}});
  const history = center.db.prepare('SELECT action,version FROM td_roster_audit WHERE id=? ORDER BY version').all(partial);
  assert.deepEqual(history.map(row => [row.action, row.version]), [['save', 1], ['remove', 3]]);
  await root.getByRole('searchbox').clear();
  assert.equal(await rows.count(), 1);
  assert.ok((await rows.innerText()).includes(hidden));
  await button('停用').click();
  await confirm('停用失联绑定', 4);
  await root.getByText('暂无失联绑定记录').waitFor();
  await enterAudit(page);
  assert.equal(await rows.count(), 4);
  assert.doesNotMatch(await root.textContent(), oldIdentity);
  const reader = await open('viewer', 1120);
  await enter(reader.page, 'settlement');
  assert.equal(await reader.button(/失联|停用|绑定|审计/u).count(), 0);
  for (const value of [partial, hidden]) assert.ok(!(await reader.root.textContent()).includes(value));
  assert.equal(reader.requests.filter(row => row.domain === 'roster').length, 0);
});

test('跨日待核按本场修正与补查，普通设备仅可读结算和诊断，窄屏保留全号', options, async t => {
  const {open, center} = await fixture(t);
  const {root, button, confirm, requests, pick, page} = await open('admin', 390);
  await page.locator('#workspace-nav [data-page=duty]').click();
  await root.locator('.wb-inbox[aria-busy=false]').waitFor();
  await root.locator('.wb-ticket[data-kind=settlement]').filter({hasText: room}).click();
  await root.locator('.wb-ticket-panel').getByText(c, {exact: true}).waitFor();
  await button('查看本场核算').click();
  await root.getByText('仅查看房间 ' + room).waitFor();
  assert.ok(await page.locator('#workspace-subnav [data-page=settlement]:focus').isVisible());
  await button('清除房间筛选').click();
  assert.equal(await button(/主播绑定|新增绑定|订单候选|失联绑定|审计记录/u).count(), 0);
  await pick('筛选场次结算').selectOption('跨日待核');
  assert.match(await root.innerText(), /23:06:00/u);
  assert.match(await root.innerText(), /00:06:00/u);
  assert.match(await root.innerText(), /实单未知/u);
  await unknownReadings(root);
  await layout(page);
  await button('修正本场').click();
  assert.equal(await root.getByLabel('房间 ID', {exact: true}).inputValue(), room);
  await root.getByLabel('订单主播 ID').fill(anchorId);
  await root.getByLabel('订单姓名').fill('合成甲');
  await root.getByLabel('主播展示名').fill('合成甲本场');
  await layout(page);
  await button('预览变更').click();
  await confirm('保存绑定', 1);
  const save = requests.find(row => row.request.action === 'save').request;
  assert.deepEqual([save.roomId, save.awemeIds, save.accountIds, save.effectiveAt], [room, ['demo_yunfan'], [c], midnight - 54 * 60_000]);
  await button('补查').click();
  await confirm('补查本场', 2);
  assert.deepEqual(requests.find(row => row.request.action === 'repair'), {domain: 'settlement', request: {action: 'repair', version: 1, roomId: room}});
  assert.equal(center.db.prepare("SELECT id FROM td_roster_audit WHERE action='repair'").get().id, room);
  await root.getByText(/补查已提交/u).waitFor();
  await button('管理订单绑定').click();
  await button(/^主播绑定/u).waitFor();
  assert.match(await root.innerText(), /合成甲本场/u);
  await button('查看核算').click();
  await root.getByText('仅查看房间 ' + room).waitFor();
  assert.equal(await root.locator('tbody tr').count(), 1);
  await layout(page);
  await button('清除房间筛选').click();
  assert.equal(await root.locator('.roster-focus').count(), 0);
  const read = await open('viewer', 340);
  await enter(read.page, 'settlement');
  assert.ok((await read.root.innerText()).includes(room));
  assert.equal(await read.nav.getByRole('button', {name: '管理中心'}).count(), 0);
  assert.equal(await read.button(/补查|修正|新增|同步|绑定|审计/u).count(), 0);
  await layout(read.page);
  await read.button(/^诊断/u).click();
  assert.doesNotMatch(await read.root.textContent(), /合成甲本场|合成甲|订单候选/u);
  assert.equal(read.requests.filter(row => ['team', 'roster'].includes(row.domain)).length, 0);
  const reads = read.requests.filter(row => row.domain === 'settlement');
  assert.ok(reads.length > 0 && reads.every(row => row.request.action === 'list'));
});

test('补查中的旧零值及读数时间统一显示未知，不计入经营统计', options, async t => {
  const {open, center} = await fixture(t);
  const result = center.db.prepare("UPDATE td_settlement SET status='checking',sessionSpendFen=0,orderCount=0,ordersAt=observedAt WHERE roomId=?").run(room);
  assert.equal(result.changes, 1);
  const {root, page, button} = await open('admin', 1080);
  await enter(page, 'settlement');
  assert.match(await root.innerText(), /补查中 1 场/u);
  await unknownReadings(root);
  assert.ok(await button('补查').isDisabled());
  assert.ok(await button('修正本场').isDisabled());
  assert.deepEqual(await root.locator('dl dd').allInnerTexts(), ['0 场', '未知', '未知', '未知']);
});

function recordSessions(db, entries) {
  const {orderBinding} = createRoster({db, now, orderNames: {}, orderAnchorIds: {}, anchorLabels: {}});
  const archive = createSessionArchive({db, now, orderBinding});
  const at = now();
  const rooms = entries.map(([hostIndex, endedAt, sessionSpendFen, orderCount], i) => {
    const {host} = demoAccounts[hostIndex];
    const accountIds = demoAccounts.filter(row => row.host === host).map(row => row.accountId);
    return {...host, roomId: String(98910000000000000000n + BigInt(i)), status: 'END', partial: false,
      accountIds, startedAt: endedAt - 60_000, endedAt, observedAt: at, ordersAt: at, sessionSpendFen, orderCount,
      spendByAccount: accountIds.map((accountId, j) => ({accountId, fen: j ? 0 : sessionSpendFen, at})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
  });
  const snapshot = {company: 'orgbravo', version: '2.0', rooms, asOf: at,
    accounts: demoAccounts.map(({host, accountId}) => ({accountId, awemes: [host]})),
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: 3, awemes: 3, rooms: 3}}};
  archive.record(snapshot);
  archive.record(snapshot);
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_settlement WHERE status='verified'").get().n, entries.length);
}

test('场次统计按北京时间下播日和抖音号筛选，去重后按整场分值加权，零单与待核分列且不重复请求', options, async t => {
  const {center, open} = await fixture(t);
  recordSessions(center.db, [[0, midnight - 6 * dayMs, 1001, 2], [2, midnight - 6 * dayMs - 1, 2399, 0],
    [0, midnight - 29 * dayMs, 600, 1]]);
  const {root, button, pick, requests, page} = await open('viewer', 1260);
  await enter(page, 'settlement');
  const initial = requests.length;
  const [response] = await Promise.all([
    page.waitForResponse(reply => reply.url().endsWith('/api/workspace') &&
      reply.request().postDataJSON().domain === 'settlement'),
    button('刷新列表').click(),
  ]);
  await root.getByText(/^版本 \d+/u).waitFor();
  const {data} = await response.json();
  const operator = {deviceId: 'viewer', status: 'active', expiresAt: midnight + 14 * dayMs, viewIds: accounts};
  const tasks = scope => settlementTasks(data, {overview: {operator: scope}, now});
  assert.deepEqual(tasks(operator), [{roomId: room, accountIds: [c], title: 'demo_yunfan · 场次待核',
    detail: data.settlements.find(row => row.roomId === room).message, at: midnight + 360_000, checking: false}]);
  assert.deepEqual(tasks({...operator, viewIds: [a, b]}), []);
  assert.deepEqual(tasks({...operator, expiresAt: midnight}), []);
  assert.deepEqual(tasks({...operator, status: 'suspended'}), []);
  const stats = () => root.locator('dl dd').allInnerTexts();
  assert.deepEqual(await stats(), ['3 场', '¥40.00', '3 单', '¥13.33']);
  assert.match(await root.innerText(), /待核 1 场 · 补查中 0 场/u);
  await pick('下播日期范围').selectOption('7');
  assert.deepEqual(await stats(), ['1 场', '¥10.01', '2 单', '¥5.01']);
  assert.match(await root.innerText(), new RegExp(day(midnight - 6 * dayMs) + ' 至 ' + day(midnight)));
  await pick('筛选抖音号').selectOption('demo_yunfan');
  assert.deepEqual(await stats(), ['0 场', '未知', '未知', '未知']);
  await pick('下播日期范围').selectOption('30');
  assert.deepEqual(await stats(), ['1 场', '¥23.99', '0 单', '无实单']);
  await pick('筛选抖音号').selectOption('demo_chunhe');
  assert.deepEqual(await stats(), ['2 场', '¥16.01', '3 单', '¥5.34']);
  assert.deepEqual(requests.slice(initial).filter(row => row.domain === 'settlement'),
    [{domain: 'settlement', request: {action: 'list'}}]);
  await layout(page);
  await page.setViewportSize({width: 340, height: 760});
  await layout(page);
});

test('中心单日超过复核上限时明确标示截断，累计金额按整数分保留精度', options, async t => {
  const {center, open} = await fixture(t);
  recordSessions(center.db, Array.from({length: 513}, (_, i) =>
    [0, midnight - (i + 1) * 90_000, i < 2 ? Number.MAX_SAFE_INTEGER : 0, 1]));
  const {root, page} = await open('admin', 1080);
  await enter(page, 'settlement');
  assert.match(await root.innerText(), /结算清单已截断/u);
  assert.deepEqual(await root.locator('dl dd').allInnerTexts(),
    ['512 场', '¥180,143,985,094,819.82', '512 单', '¥351,843,720,888.32']);
  await layout(page);
});
