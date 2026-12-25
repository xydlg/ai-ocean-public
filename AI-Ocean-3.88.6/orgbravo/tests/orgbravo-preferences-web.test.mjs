import assert from 'node:assert/strict';
import test from 'node:test';
import {accounts, fixture, options} from './orgbravo-directory-web-fixture.mjs';

const awemeId = 'demo_chunhe';
const [first, second, other] = accounts;
const values = items => items.map(item => item.value);

async function openPreferences({nav, root}) {
  const entry = nav.getByRole('button', {name: '主播配置', exact: true});
  await entry.waitFor();
  await entry.click();
  await root.getByRole('heading', {name: '主播配置'}).waitFor();
}

async function confirmMonitoring({page, root, button, requests}, caption, version, enabled, accountIds) {
  const dialog = root.locator('dialog[open]').last();
  assert.match(await dialog.innerText(), /抖音号 demo_chunhe/u);
  const writes = () => requests.filter(row => row.domain === 'preferences' && row.request.action === 'monitor');
  assert.equal(writes().length, version);
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/workspace') &&
      res.request().postDataJSON().request.action === 'monitor'),
    button(caption).dblclick(),
  ]);
  const result = await response.json();
  assert.equal(response.status(), 200, result.error);
  assert.equal(result.ok, true);
  await dialog.waitFor({state: 'hidden'});
  await root.locator('.pref-monitor').getByText(enabled ? '已启用' : '已暂停', {exact: true}).waitFor();
  assert.equal(writes().length, version + 1);
  const manualAccountIds = accountIds.includes(other) ? [other] : [];
  assert.deepEqual(writes().at(-1).request, {action: 'monitor', awemeId, enabled, accountIds, version,
    ...(manualAccountIds.length && {manualAccountIds})});
  const [saved] = result.data.rows;
  assert.deepEqual(saved.monitorIds, accountIds);
  assert.deepEqual(saved.manualAccountIds, manualAccountIds);
  assert.equal(saved.collection.enabled, enabled);
}

test('管理员添加主播只采集勾选户，暂停和恢复保留未关联监控户并同步到投手的个人关注', options, async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const admin = await open('admin', 1280);
  const {page, root, button} = admin;
  await openPreferences(admin);
  await root.getByText(/暂无已配置的主播/u).waitFor();
  await button('添加主播').click();
  const search = root.getByRole('searchbox', {name: '搜索昵称或抖音号'});
  await search.fill('春禾');
  const candidate = root.locator('button.pref-choice');
  assert.equal(await candidate.count(), 1);
  assert.match(await candidate.innerText(), /2 个关联户/u);
  await search.fill(awemeId);
  await candidate.click();
  const account = id => root.getByRole('checkbox', {name: new RegExp(id)});
  const checked = () => root.getByRole('checkbox', {checked: true}).evaluateAll(values);
  assert.ok(await button('确认添加').isDisabled());
  await account(first).check();
  await root.getByRole('dialog', {name: '添加主播并开启监控'}).getByRole('button', {name: '取消'}).click();
  await candidate.click();
  assert.deepEqual(await checked(), []);
  await account(second).check();
  await confirmMonitoring(admin, '确认添加', 0, true, [second]);

  const row = root.locator('tr[data-aweme-id="' + awemeId + '"]');
  assert.equal(await row.locator('.pref-related').innerText(), '2');
  assert.equal(await row.locator('.pref-ref').count(), 1);
  assert.match(await row.locator('.pref-identity').innerText(), /春禾.*demo_chunhe/su);
  await button('户设置').click();
  assert.deepEqual(await checked(), [second]);
  assert.ok(await button('保存设置').isDisabled());
  await account(second).uncheck();
  assert.ok(await button('保存设置').isDisabled());
  await account(second).check();
  const find = root.getByRole('searchbox', {name: '搜索账户名称或户号'});
  await find.fill('云帆');
  assert.deepEqual(await root.getByRole('checkbox').evaluateAll(values), [other]);
  await account(other).check();
  await find.fill(second);
  assert.deepEqual(await checked(), [second]);
  await find.clear();
  assert.deepEqual(await checked(), [second, other]);
  assert.match(await root.locator('.pref-feedback').innerText(), /已选 2 户，其中 1 户未关联.*只读监控/su);
  assert.doesNotMatch(await root.innerHTML(), /主户|同步关联|消耗|排名|[¥￥]|\d{4}-\d{2}-\d{2}/u);
  await confirmMonitoring(admin, '保存设置', 1, true, [second, other]);
  const saved = row.getByRole('button', {name: new RegExp(other + '.*未关联')});
  await saved.waitFor();
  await page.reload();
  await openPreferences(admin);
  await saved.waitFor();
  const filter = root.getByRole('searchbox', {name: '搜索昵称、抖音号或广告户'});
  await filter.fill(other);
  await saved.click();
  assert.deepEqual(await checked(), [second, other]);
  await button('取消').click();
  await filter.clear();

  const operator = await open('morning', 390);
  await operator.nav.locator('[aria-current="page"]').waitFor();
  assert.ok(await operator.nav.locator('[data-page="preferences"]').isHidden());
  assert.ok(!operator.requests.some(row => row.domain === 'preferences'));
  await operator.page.getByRole('button', {name: '管理关注'}).click();
  const watch = operator.page.locator('#watch-dialog');
  const choice = watch.getByRole('checkbox', {name: /demo_chunhe/u});
  assert.deepEqual(await watch.getByRole('checkbox').evaluateAll(items => items.map(item => item.value)), [awemeId]);
  await choice.check();
  await watch.getByRole('button', {name: '保存关注'}).click();
  await operator.page.getByText('已关注 1 个抖音号。').waitFor();
  await operator.page.getByRole('button', {name: '管理关注'}).click();
  await watch.getByRole('checkbox', {checked: true}).waitFor();

  await page.setViewportSize({width: 360, height: 800});
  assert.equal(await root.evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await button('暂停监控').click();
  await confirmMonitoring(admin, '确认暂停', 2, false, [second, other]);
  await saved.waitFor();
  await button('户设置').click();
  assert.deepEqual(await checked(), [second, other]);
  assert.equal(await root.getByRole('dialog').evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await account(second).uncheck();
  await account(first).check();
  await confirmMonitoring(admin, '保存设置', 3, false, [first, other]);
  await watch.getByText(/没有可关注的抖音号/u).waitFor({timeout: 16_000});
  assert.equal(await watch.getByRole('checkbox').count(), 0);
  assert.ok(await watch.getByRole('button', {name: '保存关注'}).isDisabled());
  await button('恢复监控').click();
  await confirmMonitoring(admin, '确认恢复', 4, true, [first, other]);
  await saved.waitFor();
  await choice.waitFor({timeout: 16_000});
  await watch.getByRole('button', {name: '关闭'}).click();
  await operator.page.getByRole('button', {name: '管理关注'}).click();
  assert.ok(await choice.isChecked());
  assert.equal(await watch.getByRole('checkbox').count(), 1);
});

test('关联户优先，授权核验期间保留选择，重试后按原范围生效', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const admin = await open('admin', 360);
  const {root, button, requests} = admin;
  await openPreferences(admin);
  await button('添加主播').click();
  await root.locator('button.pref-choice').filter({hasText: 'demo_yunfan'}).click();
  const checks = root.getByRole('checkbox');
  const checked = () => root.getByRole('checkbox', {checked: true}).evaluateAll(values);
  assert.deepEqual(await checks.evaluateAll(values), [other, first, second]);
  await checks.first().check();
  await checks.last().check();
  const old = center.db.prepare(`UPDATE td_center_account SET data=json_set(data,
    '$.awemes.at',json_extract(data,'$.awemes.at')-120000) WHERE accountId=?`);
  assert.equal(old.run(other).changes, 1);
  await button('确认添加').click();
  await root.getByRole('alert').filter({hasText: '核验授权'}).waitFor();
  assert.deepEqual(await checked(), [other, second]);
  await center.center.tick();
  await button('确认添加').click();
  await root.locator('.pref-monitor').getByText('已启用').waitFor();
  const writes = requests.filter(row => row.domain === 'preferences' && row.request.action === 'monitor');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  await button('户设置').click();
  assert.deepEqual(await checked(), [other, second]);
});

test('未开启中心选户的设备只读显示主播配置', options, async t => {
  const {open} = await fixture(t);
  const admin = await open('admin', 360);
  await openPreferences(admin);
  await admin.root.getByText('当前中心仅支持查看主播配置。').waitFor();
  for (const name of ['添加主播', '户设置', '恢复监控', '暂停监控']) assert.ok(await admin.button(name).isHidden());
  assert.deepEqual(admin.requests.filter(row => row.domain === 'preferences'), [{domain: 'preferences', request: {action: 'list'}}]);
});

test('原关联失效时须主动重新勾选，才会转为只读监控户', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const admin = await open('admin', 1280);
  const {root, button, requests} = admin;
  await openPreferences(admin);
  await button('添加主播').click();
  await root.locator('button.pref-choice').filter({hasText: awemeId}).click();
  const check = root.getByRole('checkbox', {name: new RegExp(first)});
  await check.check();
  await confirmMonitoring(admin, '确认添加', 0, true, [first]);
  const unlink = center.db.prepare("UPDATE td_center_account SET data=json_set(data,'$.awemes.rows',json_array()) WHERE accountId=?");
  assert.equal(unlink.run(first).changes, 1);
  await button('重新读取').click();
  await root.locator('.pref-monitor').getByText('待核验').waitFor();
  await button('户设置').click();
  assert.ok(await check.isChecked());
  assert.ok(await button('保存设置').isDisabled());
  await check.uncheck();
  await check.check();
  await button('保存设置').click();
  await root.locator('.pref-monitor').getByText('已启用').waitFor();
  const writes = requests.filter(row => row.domain === 'preferences' && row.request.action === 'monitor');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].request, {action: 'monitor', awemeId, version: 1, enabled: true,
    accountIds: [first], manualAccountIds: [first]});
});
