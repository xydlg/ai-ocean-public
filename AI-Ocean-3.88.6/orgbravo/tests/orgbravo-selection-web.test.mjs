import assert from 'node:assert/strict';
import test from 'node:test';
import {accounts, fixture, options, selectionRequest as post, selectFromCatalog} from './orgbravo-directory-web-fixture.mjs';

const [shared, second, other] = accounts;
const spring = 'demo_chunhe', autumn = 'demo_qiuyue', cloud = 'demo_yunfan';
const primary = {awemeId: spring, enabled: true, accountIds: [shared, second]};
const secondary = {awemeId: autumn, enabled: true, accountIds: [shared]};
const third = {awemeId: cloud, enabled: true, accountIds: [other]};
const save = '保存当前抖音号';
const list = {action: 'list'};

async function openAssociations({nav, root, button, requests}) {
  const item = nav.getByRole('button', {name: '主播配置', exact: true});
  const before = requests.length;
  const reads = () => requests.slice(before).filter(row => ['preferences', 'selection'].includes(row.domain));
  await item.click();
  await root.getByRole('heading', {name: '主播配置', exact: true}).waitFor();
  assert.equal(await nav.getByRole('button', {name: '采集范围'}).count(), 0);
  await root.locator('.pref-empty:visible, .pref-table:visible').waitFor();
  const preferences = {domain: 'preferences', request: list};
  const discovery = {domain: 'selection', request: {action: 'discover', page: 1}};
  assert.deepEqual(reads(), [preferences, discovery]);
  assert.doesNotMatch(await root.innerText(), /[¥￥]|主户消耗|分户消耗/u);
  await button('核验关联户').click();
  await root.locator('.td-selection .selection-version').filter({hasText: /^版本 \d+/u}).waitFor();
  assert.deepEqual(reads(), [preferences, discovery, {domain: 'selection', request: {action: 'catalog'}}]);
  assert.equal(await item.getAttribute('aria-current'), 'page');
}

async function editor(open, width, initial) {
  const admin = await open('admin', width);
  const {page, root, button, check, requests} = admin;
  const saved = await post(page, list, 200);
  if (!saved.version) {
    assert.deepEqual(saved.entries, []);
    await selectFromCatalog(page, initial.awemeId, initial.accountIds[0]);
    await page.reload();
  }
  assert.deepEqual(await post(page, list, 200), {version: 1, entries: [initial]});
  const from = requests.length;
  const person = id => root.locator('button[data-aweme-id="' + id + '"]');
  const enabled = id => check('抖音号 ' + id);
  const account = id => check('广告户 ' + id);
  const saves = () => requests.slice(from).filter(row => row.domain === 'selection' && row.request.action === 'save').map(row => row.request);
  const revision = value => root.getByText(new RegExp('^版本 ' + value + '(?:\\D|$)', 'u')).waitFor();
  const status = root.locator('.selection-status[role="status"]');
  async function load(version) {
    await openAssociations(admin);
    await revision(version);
    await person(spring).waitFor();
  }
  async function verify(entry) {
    await person(entry.awemeId).click();
    assert.equal(await enabled(entry.awemeId).isChecked(), entry.enabled);
    for (const id of entry.accountIds) assert.ok(await account(id).isChecked());
    assert.equal(await root.getByRole('checkbox', {name: /^广告户 /u, checked: true}).count(), entry.accountIds.length);
  }
  const visible = entries => new Set(entries.filter(item => item.enabled).flatMap(item => item.accountIds));
  async function submit(control, version, entry, expected) {
    const prior = visible((await post(page, list, 200)).entries);
    const before = saves().length;
    const [response] = await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/workspace') &&
        res.request().postDataJSON().domain === 'selection' && res.request().postDataJSON().request.action === 'save'),
      control.dblclick(),
    ]);
    const result = await response.json();
    assert.equal(response.status(), expected, result.error);
    if (expected === 200) {
      assert.equal(result.ok, true);
      assert.equal(result.data.version, version + 1);
      const active = visible(result.data.entries);
      if (active.size !== prior.size || !active.isSubsetOf(prior)) {
        await admin.nav.locator('[aria-current="page"]').filter({hasText: '直播投放'}).waitFor();
        await load(version + 1);
        await verify(entry);
      } else {
        await revision(version + 1);
        await status.filter({hasText: '已保存'}).waitFor();
      }
      assert.deepEqual(await post(page, list, 200), result.data);
    } else {
      await status.filter({hasText: '重新加载'}).waitFor();
      assert.match(await status.innerText(), /版本/u);
      assert.ok(await button(save).isDisabled());
    }
    const posted = saves().slice(before).map(row => ({...row, accountIds: row.accountIds.toSorted()}));
    assert.deepEqual(posted, [{action: 'save', version, ...entry}]);
  }
  await load(1);
  return {page, root, button, person, enabled, account, saves, submit, load, revision, verify, requests};
}

const refreshes = requests => requests.filter(row => row.domain === 'selection' && row.request.action === 'refresh')
  .map(row => row.request);

function ageAuthorization(center, accountId, minutes) {
  const update = center.db.prepare(`UPDATE td_center_account SET data=json_set(data,
    '$.awemes.at',json_extract(data,'$.awemes.at')-?) WHERE accountId=?`);
  assert.equal(update.run(minutes * 60_000, accountId).changes, 1);
}

async function fits(root) {
  const size = await root.locator('.td-selection').evaluate(panel => {
    const doc = panel.ownerDocument.documentElement;
    return [doc.scrollWidth - doc.clientWidth, panel.scrollWidth - panel.clientWidth];
  });
  assert.deepEqual(size, [0, 0]);
}

test('管理员从完整授权目录搜号搜户，逐号启用、保存并刷新回读，停采和清空互不影响共用户', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const {page, root, button, person, enabled, account, saves, submit, load, verify, requests} = await editor(open, 1440, third);
  const findPerson = root.getByRole('searchbox', {name: '搜索抖音号'});
  const findAccount = root.getByRole('searchbox', {name: '筛选广告户'});
  const people = () => root.locator('button[data-aweme-id]:visible').evaluateAll(rows => rows.map(row => row.dataset.awemeId).sort());
  assert.deepEqual(await people(), [spring, autumn, cloud]);
  assert.deepEqual(await post(page, list, 200), {version: 1, entries: [third]});
  for (const id of [spring, autumn, cloud]) assert.ok((await person(id).innerText()).includes(id));
  await fits(root);
  for (const [text, expected] of [['秋月', [autumn]], [cloud, [cloud]], ['协投', [spring]], [shared, [spring, autumn]]]) {
    await findPerson.fill(text);
    assert.deepEqual(await people(), expected);
  }
  await findPerson.clear();
  await person(spring).click();
  assert.ok(!await enabled(spring).isChecked());
  assert.ok(await account(shared).isDisabled());
  assert.ok(await account(second).isDisabled());
  assert.equal(await account(other).count(), 0);
  await enabled(spring).check();
  assert.ok(await button(save).isDisabled());
  await findAccount.fill('协投');
  assert.equal(await account(shared).count(), 0);
  await account(second).check();
  await findAccount.fill(shared);
  assert.equal(await account(second).count(), 0);
  await button('选中筛选结果').click();
  await findAccount.clear();
  await verify(primary);
  await person(autumn).click();
  assert.equal(await account(second).count(), 0);
  assert.ok(!await enabled(autumn).isChecked());
  assert.ok(!await account(shared).isChecked());
  await enabled(autumn).check();
  await account(shared).check();
  assert.deepEqual(saves(), []);
  await submit(button(save), 1, secondary, 200);
  assert.deepEqual(await post(page, list, 200), {version: 2, entries: [secondary, third]});
  await page.locator('#workspace-nav').getByRole('button', {name: '直播投放'}).click();
  await load(2);
  await verify(primary);
  await submit(button(save), 2, primary, 200);
  await page.reload();
  await load(3);
  await verify(primary);
  assert.match(await root.locator('.selection-summary').innerText(), /已启用 3 个抖音号 · 3 个有效监控户/u);
  await enabled(spring).uncheck();
  assert.ok(await account(shared).isDisabled());
  const stopped = {...primary, enabled: false};
  await submit(button(save), 3, stopped, 200);
  await page.reload();
  await load(4);
  await verify(stopped);
  await enabled(spring).check();
  await submit(button(save), 4, primary, 200);
  await verify(secondary);
  await button('清空选择').click();
  assert.ok(!await enabled(autumn).isChecked());
  assert.ok(!await account(shared).isChecked());
  await button(save).click();
  await button('取消').click();
  assert.equal(saves().length, 4);
  assert.deepEqual(await post(page, list, 200), {version: 5, entries: [primary, secondary, third]});
  await button(save).click();
  const cleared = {awemeId: autumn, enabled: false, accountIds: []};
  await submit(button('确认清空'), 5, cleared, 200);
  assert.deepEqual(await post(page, list, 200), {version: 6, entries: [primary, third]});
  await page.reload();
  await load(6);
  await verify(cleared);
  await verify(primary);
  assert.equal(saves().length, 5);
  assert.deepEqual(refreshes(requests), []);
  await button('返回主播配置').click();
  await root.locator('.pref-table').getByText(spring, {exact: true}).waitFor();
  assert.deepEqual(await root.locator('.pref-table tbody tr').evaluateAll(rows => rows.map(row => row.dataset.awemeId)), [spring, cloud]);
  assert.deepEqual(await root.locator('.pref-monitor').allTextContents(), ['已启用', '已启用']);
  const audit = center.db.prepare('SELECT version, actorId, awemeId FROM td_selection_audit ORDER BY version').all();
  assert.deepEqual(audit.map(row => [row.version, row.actorId, row.awemeId]),
    [cloud, autumn, spring, spring, spring, autumn].map((id, index) => [index + 1, 'admin', id]));
});

test('核验关联户保留手选监控户，允许取消、暂停和恢复，保存仅提交仍勾选的手选户', options, async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const {page, root, button, person, enabled, account, submit, revision, verify, load, requests} = await editor(open, 340, third);
  const initial = {...secondary, accountIds: [second, other], manualAccountIds: [second, other]};
  await post(page, {action: 'save', version: 1, ...initial}, 200);
  await page.reload();
  await load(2);
  await button('重新加载').click();
  await revision(2);
  await verify(initial);
  assert.match(await root.locator('.selection-summary').innerText(), /已启用 2 个抖音号 · 2 个有效监控户/u);
  assert.doesNotMatch(await person(autumn).innerText(), /待核实/u);
  assert.equal(await root.locator('.selection-account').getByText('未关联', {exact: true}).count(), 2);
  assert.ok(await button('移除失效关联').isHidden());
  assert.match(await root.locator('.form-message').innerText(), /主播配置.*户设置/u);
  await fits(root);
  await account(second).uncheck();
  await account(second).check();
  await account(second).uncheck();
  const onlyManual = {...initial, accountIds: [other], manualAccountIds: [other]};
  await submit(button(save), 2, onlyManual, 200);
  await enabled(autumn).uncheck();
  await submit(button(save), 3, {...onlyManual, enabled: false}, 200);
  await enabled(autumn).check();
  await account(shared).check();
  const mixed = {...onlyManual, accountIds: [shared, other]};
  await submit(button(save), 4, mixed, 200);
  assert.deepEqual(await post(page, list, 200), {version: 5, entries: [mixed, third]});
  await account(other).uncheck();
  await submit(button(save), 5, {...secondary, manualAccountIds: []}, 200);
  assert.deepEqual(await post(page, list, 200), {version: 6, entries: [secondary, third]});
  assert.equal(await account(other).count(), 0);
  assert.deepEqual(refreshes(requests), []);
});

test('移除失效关联只移除已失效的关联户，保留仍获授权的手选监控户', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const {page, root, button, person, account, submit, revision, verify, load} = await editor(open, 1280, third);
  const mixed = {...primary, accountIds: [shared, other], manualAccountIds: [other]};
  await post(page, {action: 'save', version: 1, ...mixed}, 200);
  await page.reload();
  await load(2);
  const unlink = center.db.prepare("UPDATE td_center_account SET data=json_set(data,'$.awemes.rows',json_array()) WHERE accountId=?");
  assert.equal(unlink.run(shared).changes, 1);
  await button('重新加载').click();
  await revision(2);
  await verify(mixed);
  assert.match(await person(spring).innerText(), /1 待核实/u);
  await button('移除失效关联').click();
  assert.ok(!await account(shared).isChecked());
  assert.ok(await account(other).isChecked());
  const remaining = {...mixed, accountIds: [other]};
  await submit(button(save), 2, remaining, 200);
  assert.deepEqual(await post(page, list, 200), {version: 3, entries: [remaining, third]});
  assert.equal(unlink.run(second).changes, 1);
  await button('重新加载').click();
  await root.getByText('请先核验此抖音号的关联户。', {exact: true}).waitFor();
  assert.match(await root.locator('.selection-summary').innerText(), /1 个有效监控户/u);
  assert.ok(await account(other).isChecked());
  assert.ok(await button('移除失效关联').isHidden());
});

test('空目录能按账户名核验指定户，更新全部目录只提交一次并保留草稿和筛选', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true, refreshAwemes: false});
  const admin = await open('admin', 340);
  const {page, root, button, check, requests} = admin;
  const initial = await post(page, {action: 'catalog'}, 200);
  assert.deepEqual(initial.entries, []);
  assert.deepEqual(initial.accounts.map(row => row.accountId), accounts);
  assert.ok(initial.accounts.every(row => !row.awemes.length && row.verifiedAt === null));
  const queued = await post(page, {action: 'refresh', accountIds: [other]}, 200);
  assert.equal(queued.refresh.pending, 1);
  await center.center.tick();
  await selectFromCatalog(page, cloud, other);
  await page.reload();
  await openAssociations(admin);
  const progress = root.locator('.selection-progress');
  const find = root.getByRole('searchbox', {name: '查找指定广告户'});
  const people = root.locator('button[data-aweme-id]');
  assert.deepEqual(await people.evaluateAll(rows => rows.map(row => row.dataset.awemeId)), [cloud]);
  await root.getByText('按广告户查找和核验', {exact: true}).click();
  await find.fill('协投');
  assert.equal(await root.getByRole('combobox', {name: '指定广告户'}).inputValue(), second);
  await root.locator('.selection-lookup').getByText(/尚未核验/u).waitFor();
  await fits(root);
  await button('核验指定户').dblclick();
  await progress.filter({hasText: '排队 1 户'}).waitFor();
  assert.ok(await button('更新全部目录').isDisabled());
  assert.deepEqual(refreshes(requests), [{action: 'refresh', accountIds: [other]}, {action: 'refresh', accountIds: [second]}]);
  await center.center.tick();
  await root.locator('button[data-aweme-id="' + spring + '"]').waitFor();
  assert.equal(await people.count(), 2);
  await check('抖音号 ' + spring).check();
  await check('广告户 ' + second).check();
  await button('仅看已选').click();
  const filter = root.getByRole('searchbox', {name: '筛选广告户'});
  await filter.fill(second);
  await button('更新全部目录').dblclick();
  await progress.filter({hasText: '正在核验'}).waitFor();
  assert.ok(await button(save).isDisabled());
  await center.center.tick();
  await progress.filter({hasText: '成功 3 户'}).waitFor();
  await root.locator('button[data-aweme-id="' + autumn + '"]').waitFor();
  assert.deepEqual(refreshes(requests), [{action: 'refresh', accountIds: [other]}, {action: 'refresh', accountIds: [second]}, {action: 'refresh', all: true}]);
  assert.equal(await find.inputValue(), '协投');
  assert.equal(await filter.inputValue(), second);
  assert.equal(await button('仅看已选').getAttribute('aria-pressed'), 'true');
  assert.ok(await check('广告户 ' + second).isChecked());
  assert.equal(await people.count(), 3);
  assert.ok(await button(save).isEnabled());
  assert.equal(center.db.prepare('SELECT count(*) AS total FROM td_selection_audit').get().total, 1);
  await fits(root);
});

test('搜索历史候选，新增过期关联和重新启用超过一分钟的关联均自动核验，须单独保存', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  ageAuthorization(center, shared, 31);
  const {root, page, load, button, person, enabled, account, submit, saves, requests} = await editor(open, 1280, third);
  const progress = root.locator('.selection-progress');
  const find = root.getByRole('searchbox', {name: '搜索抖音号'});
  await find.fill('秋月');
  await person(autumn).click();
  await root.locator('.selection-account').getByText('已过期', {exact: true}).waitFor();
  await root.locator('.selection-account').getByText(/上次核验 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/u).waitFor();
  assert.deepEqual(refreshes(requests), []);
  await enabled(autumn).check();
  await account(shared).check();
  await progress.filter({hasText: '排队 1 户'}).waitFor();
  assert.ok(await button(save).isDisabled());
  assert.ok(await button('核验广告户 ' + shared).isDisabled());
  assert.deepEqual(refreshes(requests), [{action: 'refresh', accountIds: [shared]}]);
  await center.center.tick();
  await root.locator('.selection-account').getByText('已过期', {exact: true}).waitFor({state: 'hidden'});
  assert.deepEqual(saves(), []);
  assert.equal(await find.inputValue(), '秋月');
  assert.ok(await account(shared).isChecked());
  await submit(button(save), 1, secondary, 200);
  await enabled(autumn).uncheck();
  await submit(button(save), 2, {...secondary, enabled: false}, 200);
  ageAuthorization(center, shared, 2);
  await page.reload();
  await load(3);
  await enabled(autumn).check();
  await progress.filter({hasText: '排队 1 户'}).waitFor();
  assert.ok(await button(save).isDisabled());
  await center.center.tick();
  await progress.filter({hasText: '成功 1 户'}).waitFor();
  assert.deepEqual(refreshes(requests), Array.from({length: 2}, () => ({action: 'refresh', accountIds: [shared]})));
  assert.equal(saves().length, 2);
  await submit(button(save), 3, secondary, 200);
});

test('全量核验期间新增选户，结束时仅补查已超时的新增户，保留全量结果并等待保存', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const {root, button, enabled, account, submit, saves, requests} = await editor(open, 1280, third);
  ageAuthorization(center, other, 31);
  const progress = root.locator('.selection-progress');
  await button('更新全部目录').click();
  await progress.filter({hasText: '排队 1 户'}).waitFor();
  await enabled(spring).check();
  await account(shared).check();
  await account(second).check();
  assert.deepEqual(refreshes(requests), [{action: 'refresh', all: true}]);
  ageAuthorization(center, shared, 2);
  await center.center.tick();
  await root.locator('.selection-last-batch').filter({hasText: '成功 3 户'}).waitFor();
  await progress.filter({hasText: '排队 1 户'}).waitFor();
  assert.deepEqual(refreshes(requests), [{action: 'refresh', all: true}, {action: 'refresh', accountIds: [shared]}]);
  assert.ok(await button(save).isDisabled());
  await center.center.tick();
  await progress.filter({hasText: '成功 1 户'}).waitFor();
  assert.deepEqual(saves(), []);
  await submit(button(save), 1, primary, 200);
});

test('保存抵达中心时核验超时，只跟进中心发起的核验，保留勾选且不重发保存', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const {root, button, enabled, account, submit, saves, requests} = await editor(open, 1280, third);
  await enabled(autumn).check();
  await account(shared).check();
  ageAuthorization(center, shared, 2);
  await button(save).dblclick();
  await root.locator('.selection-status').filter({hasText: '中心正在核验'}).waitFor();
  assert.equal(saves().length, 1);
  assert.ok(await button(save).isDisabled());
  assert.equal(center.center.awemeRefreshStatus().pending, 1);
  await center.center.tick();
  await root.locator('.selection-progress').filter({hasText: '成功 1 户'}).waitFor();
  await root.locator('.selection-status').filter({hasText: '未保存'}).waitFor();
  assert.equal(saves().length, 1);
  assert.deepEqual(refreshes(requests), []);
  assert.ok(await account(shared).isChecked());
  assert.equal(center.db.prepare('SELECT count(*) AS total FROM td_selection_audit').get().total, 1);
  await submit(button(save), 1, secondary, 200);
});

test('目录自动更新保留浏览位置、勾选和两栏键盘焦点，清空关联须重新确认', options, async t => {
  const {open, center} = await fixture(t, {liveSelection: true});
  const {page, root, button, person, enabled, account, submit, saves} = await editor(open, 340, secondary);
  await page.setViewportSize({width: 340, height: 480});
  await person(spring).click();
  await enabled(spring).check();
  await account(shared).check();
  const list = root.locator('.selection-left .selection-list');
  const rename = center.db.prepare('UPDATE td_center_account SET name=? WHERE accountId=?');
  async function refresh(label, control) {
    await control.focus();
    const top = await list.evaluate(node => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    assert.ok(top > 0);
    assert.equal(rename.run(label, shared).changes, 1);
    await root.getByText(label, {exact: true}).waitFor({timeout: 20_000});
    assert.equal(await list.evaluate(node => node.scrollTop), top);
    assert.ok(await control.evaluate(node => node.matches(':focus')));
    assert.equal(await person(spring).getAttribute('aria-pressed'), 'true');
  }
  await refresh('春禾主投更新', account(shared));
  assert.ok(await account(shared).isChecked());
  await submit(button(save), 1, {...primary, accountIds: [shared]}, 200);
  await button('清空选择').click();
  await button(save).click();
  await button('确认清空').waitFor();
  await refresh('春禾主投更名', person(spring));
  assert.ok(await button('确认清空').isHidden());
  assert.equal(saves().length, 1);
});

test('两端并发保存拒绝旧版本，窄屏重新加载保留双方选户，须再次保存才生效', options, async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const wide = await editor(open, 1280, secondary);
  const narrow = await editor(open, 340, secondary);
  for (const [device, accountId] of [[wide, shared], [narrow, second]]) {
    await device.person(spring).click();
    await device.enabled(spring).check();
    await device.account(accountId).check();
  }
  await fits(narrow.root);
  const first = {...primary, accountIds: [shared]};
  await wide.submit(wide.button(save), 1, first, 200);
  await narrow.submit(narrow.button(save), 1, {...primary, accountIds: [second]}, 409);
  await narrow.button('重新加载').click();
  await narrow.revision(2);
  await narrow.verify(primary);
  assert.deepEqual(await post(narrow.page, list, 200), {version: 2, entries: [first, secondary]});
  await narrow.submit(narrow.button(save), 2, primary, 200);
  assert.deepEqual(await post(wide.page, list, 200), {version: 3, entries: [primary, secondary]});
});

test('普通设备无采集范围入口，直接读取或保存均被拒绝，管理员提交未关联户须明确手选', options, async t => {
  const {open} = await fixture(t, {liveSelection: true});
  const {page} = await open('admin', 1280);
  await page.locator('#workspace-identity').getByText(/管理员/u).waitFor();
  const initial = {version: 1, entries: [secondary]};
  assert.deepEqual(await post(page, {action: 'save', version: 0, ...secondary}, 200), initial);
  const reader = await open('morning', 1280);
  await reader.page.locator('#workspace-identity').getByText(/可申请托管/u).waitFor();
  await post(reader.page, {action: 'save', version: 1, ...secondary, controlAccountIds: [shared]}, 403);
  const saved = initial;
  assert.deepEqual(await post(page, {action: 'save', version: 1, ...secondary, controlAccountIds: [shared]}, 200), saved);
  for (const [deviceId, role] of [['viewer', /只读/u], ['morning', /可申请托管/u]]) {
    const user = await open(deviceId, 1280);
    await user.page.locator('#workspace-identity').getByText(role).waitFor();
    assert.equal(await user.nav.getByRole('button', {name: /采集范围|主播配置/u}).count(), 0);
    assert.equal(user.requests.some(row => ['selection', 'preferences'].includes(row.domain)), false);
    await post(user.page, list, 403);
    await post(user.page, {action: 'catalog'}, 403);
    await post(user.page, {action: 'status'}, 403);
    await post(user.page, {action: 'refresh', all: true}, 403);
    await post(user.page, {action: 'refresh', accountIds: [shared]}, 403);
    await post(user.page, {action: 'save', version: saved.version, ...primary}, 403);
  }
  await post(page, {action: 'save', version: saved.version, ...secondary, accountIds: [second]}, 403);
  await post(page, {action: 'save', version: saved.version, ...secondary, accountIds: []}, 400);
  assert.deepEqual(await post(page, list, 200), saved);
});
