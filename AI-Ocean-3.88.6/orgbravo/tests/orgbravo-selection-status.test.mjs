import assert from 'node:assert/strict';
import test from 'node:test';
import {accounts, fixture, options, selectionRequest, selectFromCatalog} from './orgbravo-directory-web-fixture.mjs';

const [paused, live, excluded] = accounts;
const row = (page, id) => page.locator('#detail-data tbody tr').filter({hasText: id});
const refresh = page => page.locator('#refresh');
const empty = page => page.locator('#room-empty');
const noWarnings = /消耗缺失|明细待采集|数据待核实|未开播/u;

async function openInactiveAccounts(page, visible) {
  assert.equal(await page.locator('#detail-data tbody tr').count(), 0);
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  assert.ok(await page.locator('#detail-empty').isVisible());
  assert.doesNotMatch(await page.locator('#detail-panel').innerText(), noWarnings);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  assert.deepEqual(await page.locator('#detail-account option').evaluateAll(rows => rows.map(row => row.value).sort()),
    visible.toSorted());
}

async function checkInactive(page, id, status) {
  await page.locator('#detail-account').selectOption(id);
  await page.locator('#table-context').getByText(status, {exact: true}).waitFor();
  await page.locator('#detail-empty').filter({hasText: status}).waitFor();
  assert.doesNotMatch(await page.locator('#detail-panel').innerText(), noWarnings);
  assert.ok(await refresh(page).isDisabled());
}

async function enable({root, check, button, page}, awemeId, id) {
  await root.locator('[data-aweme-id="' + awemeId + '"]').click();
  await check('抖音号 ' + awemeId).check();
  await check('广告户 ' + id).check();
  const [reply, state] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/workspace') &&
      response.request().postDataJSON().request.action === 'save'),
    page.waitForResponse(response => response.url().endsWith('/api/state')),
    button('保存当前抖音号').click(),
  ]);
  assert.equal(reply.status(), 200);
  assert.equal(state.status(), 200);
  const {data} = await reply.json();
  const visible = data.entries.filter(row => row.enabled).flatMap(row => row.accountIds);
  assert.deepEqual((await state.json()).accounts.map(row => row.accountId).sort(), [...new Set(visible)].sort());
  assert.deepEqual(data.entries.find(row => row.awemeId === awemeId), {awemeId, enabled: true, accountIds: [id]});
}

test('未选时仅管理员可从直播投放进入主播配置，投手看到联系管理员提示，待核实不误报未开播或缺数', options, async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const admin = await open('admin', 1440);
  const {page, nav} = admin;
  const viewer = await open('viewer', 360);
  await viewer.page.locator('#workspace-identity').getByText(/只读/u).waitFor({state: 'attached'});
  await empty(viewer.page).filter({hasText: '请联系管理员'}).waitFor();
  assert.equal(await empty(viewer.page).getByRole('button').count(), 0);
  assert.ok(await refresh(viewer.page).isDisabled());
  await viewer.nav.getByRole('button', {name: '值班中心'}).click();
  await viewer.page.locator('#workspace-subnav').getByRole('button', {name: '服务状态'}).click();
  await viewer.root.getByText(/暂无有效的广告户授权/u).waitFor();
  await viewer.root.getByText(/查看 0 户 · 手动调控 0 户 · 托管 0 户/u).waitFor();
  assert.equal(await viewer.nav.getByRole('button', {name: '主播配置'}).count(), 0);
  await selectionRequest(viewer.page, {action: 'catalog'}, 403);
  await selectionRequest(viewer.page, {action: 'discover', page: 1}, 403);
  const setup = empty(page).getByRole('button', {name: '前往主播配置'});
  await setup.waitFor();
  assert.match(await empty(page).innerText(), /监控清单为空，请在主播配置中添加抖音号/u);
  await page.locator('#open-desk').click();
  assert.ok(await page.locator('#room-accounts').isDisabled());
  assert.equal(await page.locator('#all-accounts').getAttribute('aria-pressed'), 'true');
  assert.ok(await refresh(page).isDisabled());
  const scopes = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/state')) scopes.push(request.headers()['x-orgbravo-detail']);
  });
  await openInactiveAccounts(page, []);
  await page.locator('#detail-empty').getByText('本设备暂无授权广告户。', {exact: true}).waitFor();
  assert.ok(await refresh(page).isDisabled());
  await page.locator('#back-overview').click();
  assert.equal(admin.requests.some(row => row.domain === 'selection'), false);
  const firstPage = page.waitForRequest(request => request.url().endsWith('/api/workspace') &&
    request.postDataJSON().domain === 'selection');
  await setup.click();
  await firstPage;
  await admin.root.getByText('暂无已配置的主播。', {exact: true}).waitFor();
  for (const name of ['添加主播', '核验关联户']) {
    assert.ok(await admin.button(name).isVisible());
    assert.ok(await admin.button(name).isEnabled());
  }
  assert.equal(await nav.locator('[aria-current="page"]').innerText(), '主播配置');
  assert.deepEqual(admin.requests.filter(row => row.domain === 'selection'),
    [{domain: 'selection', request: {action: 'discover', page: 1}}]);
  assert.deepEqual(await selectFromCatalog(page, 'demo_qiuyue', paused),
    {version: 1, entries: [{awemeId: 'demo_qiuyue', enabled: true, accountIds: [paused]}]});
  await page.reload();
  await nav.getByRole('button', {name: '主播配置'}).click();
  await admin.button('添加主播').waitFor();
  await admin.button('核验关联户').waitFor();
  await nav.getByRole('button', {name: '直播投放'}).click();
  await empty(page).filter({hasText: '等待开播或核实在播状态'}).waitFor();
  await page.locator('#open-desk').click();
  await openInactiveAccounts(page, [paused]);
  await checkInactive(page, paused, '等待开播或核实在播状态');
  assert.deepEqual([...new Set(scopes)], ['summary']);
  await nav.getByRole('button', {name: '值班中心'}).click();
  await page.locator('#workspace-subnav').getByRole('button', {name: '服务状态'}).click();
  await admin.root.getByText(/等待开播或核实在播状态/u).waitFor();
});

test('已选在播、已选暂停和未选广告户并存时只刷新在播户，保留在播缺数提示', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const admin = await open('admin', 1280);
  await selectFromCatalog(admin.page, 'demo_qiuyue', paused);
  await admin.page.reload();
  await admin.nav.getByRole('button', {name: '主播配置'}).click();
  await admin.button('核验关联户').click();
  await enable(admin, 'demo_chunhe', live);
  await center.center.tick();
  const {page} = await open('viewer', 1280);
  await page.locator('#room-grid .tag-live').getByText('在播', {exact: true}).waitFor();
  await page.locator('#workspace-summary').filter({hasText: '在播中有 1 场主播待核'}).waitFor();
  const current = page.locator('#room-grid .room-card').filter({hasText: '在播'});
  await current.getByText('主播待核', {exact: true}).waitFor();
  assert.match(await current.innerText(), /待核对主播与订单的对应关系 · 观测 \d{2}:\d{2}:\d{2}/u);
  assert.doesNotMatch(await current.innerText(), /部分数据|核算数据不完整/u);
  await page.locator('#room-grid .room-card').filter({hasText: '在播'}).click();
  await page.locator('#all-accounts').click();
  assert.deepEqual(await page.locator('#detail-data tbody td:first-child .entity-id').allTextContents(), [live]);
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  assert.equal(await page.locator('#refresh-count').innerText(), '1 户');
  const [request] = await Promise.all([page.waitForRequest('**/api/refresh'), refresh(page).click()]);
  assert.deepEqual(request.postDataJSON(), {accountIds: [live]});
  await page.locator('#operation-status').filter({hasText: '已请求刷新 1 个广告户'}).waitFor();
  await page.locator('#open-health').click();
  const summary = await page.locator('#health-local').innerText();
  assert.match(summary, /已核实在播 1 户 · 等待开播或核实 1 户 · 未纳入采集 0 户/u);
  assert.match(summary, /日报已查询 1 户，有金额 1 户，无记录 0 户/u);
  assert.doesNotMatch(summary, /待核实/u);
  await page.locator('#health-dialog').getByRole('button', {name: '关闭'}).click();
  await row(page, live).getByRole('button').click();
  await page.locator('#table-context').getByText('已核实在播', {exact: true}).waitFor();
  await page.locator('#detail-data').getByText('演示智擎项目·直播推广').waitFor();
  assert.ok(await refresh(page).isEnabled());
  await checkInactive(page, paused, '等待开播或核实在播状态');
  const visible = await page.locator('#detail-account option').evaluateAll(rows => rows.map(row => row.value).sort());
  assert.deepEqual(visible, [paused, live].sort());
  assert.equal(await page.locator('#detail-panel').getByText(excluded, {exact: false}).count(), 0);
});

test('旧模式不显示采集范围状态，全部授权户仍可请求刷新', options, async t => {
  const {open} = await fixture(t);
  const {page} = await open('admin', 1280);
  await page.locator('#room-grid .room-card').first().click();
  await page.locator('#all-accounts').click();
  assert.doesNotMatch(await page.locator('#detail-panel').innerText(), /已核实在播|等待开播|未纳入采集/u);
  const [request] = await Promise.all([page.waitForRequest('**/api/refresh'), refresh(page).click()]);
  assert.deepEqual(request.postDataJSON().accountIds.sort(), accounts.toSorted());
});
