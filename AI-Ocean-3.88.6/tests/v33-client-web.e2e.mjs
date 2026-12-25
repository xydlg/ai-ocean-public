import assert from 'node:assert/strict';
import test from 'node:test';
import {accounts, fixture, selectFromCatalog} from '../orgbravo/tests/orgbravo-directory-web-fixture.mjs';

test('管理员从核验目录选择广告户，撤销、保存、移除和恢复均使用同一名单', async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const {page, root, nav, button, check, requests} = await open('admin', 360);
  const [a, b, unrelated] = accounts;
  const awemeId = 'demo_chunhe';
  const first = await selectFromCatalog(page, 'demo_yunfan', unrelated);
  assert.equal(first.version, 1);
  await page.reload();
  const enabledBox = check('抖音号 ' + awemeId);
  const account = id => check('广告户 ' + id);
  const writes = () => requests.filter(row => row.domain === 'selection' && row.request.action === 'save' && row.request.awemeId === awemeId);
  const save = button('保存当前抖音号');
  async function commit(version, enabled, accountIds) {
    const saved = page.waitForResponse(response => response.url().endsWith('/api/workspace') &&
      response.request().postDataJSON().request.action === 'save');
    await save.click();
    const response = await saved;
    const result = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(result));
    assert.equal(result.data.version, version + 1);
    await nav.locator('[aria-current="page"]').filter({hasText: '直播投放'}).waitFor();
    await configure();
    assert.equal(await enabledBox.isChecked(), enabled);
    for (const id of [a, b]) assert.equal(await account(id).isChecked(), accountIds.includes(id));
    const sent = writes().at(-1).request;
    assert.deepEqual({...sent, accountIds: sent.accountIds.toSorted()}, {action: 'save', version, awemeId, enabled, accountIds});
    assert.equal(writes().length, version);
    assert.equal(await root.getByRole('switch', {name: /允许调控/u}).count(), 0);
  }
  async function configure() {
    await nav.getByRole('button', {name: '主播配置', exact: true}).click();
    await button('核验关联户').click();
    await root.locator('button[data-aweme-id="' + awemeId + '"]').click();
  }
  await configure();
  assert.ok(requests.some(row => row.domain === 'selection' && row.request.action === 'catalog'));
  assert.ok(await account(a).isDisabled());
  assert.equal(await account(unrelated).count(), 0);
  await enabledBox.check();
  await account(a).check();
  assert.ok(await save.isEnabled());
  assert.equal(await root.locator('.td-selection').evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await button('撤销修改').click();
  assert.ok(!await enabledBox.isChecked());
  assert.ok(!await account(a).isChecked());
  assert.equal(writes().length, 0);
  await enabledBox.check();
  await account(a).check();
  await commit(1, true, [a]);
  await page.setViewportSize({width: 1280, height: 800});
  assert.ok(await account(a).isChecked());
  await account(b).check();
  await commit(2, true, [a, b]);
  await account(a).uncheck();
  await commit(3, true, [b]);
  await account(a).check();
  await commit(4, true, [a, b]);
  await enabledBox.uncheck();
  await commit(5, false, [a, b]);
  assert.ok(await account(a).isDisabled());
  await enabledBox.check();
  await commit(6, true, [a, b]);
  assert.ok(await account(a).isChecked());
  assert.ok(await account(b).isChecked());
  assert.ok(writes().every(row => !Object.hasOwn(row.request, 'controlAccountIds')));
});
