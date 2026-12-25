import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {accounts, fixture, now, options} from './orgbravo-directory-web-fixture.mjs';

async function systemMaintenance(page) {
  await page.locator('#workspace-nav').getByRole('button', {name: '管理中心'}).click();
  await page.locator('#workspace-subnav').getByRole('button', {name: '系统维护'}).click();
  await page.locator('#workspace-content').getByRole('heading', {name: '系统维护'}).waitFor();
}

async function serviceStatus(page) {
  await page.locator('#workspace-nav').getByRole('button', {name: '值班中心'}).click();
  await page.locator('#workspace-subnav').getByRole('button', {name: '服务状态'}).click();
  await page.locator('#workspace-content').getByRole('heading', {name: '服务状态'}).waitFor();
}

test('值班待处理只显示可见告警，管理员二次确认后保留异常直到中心复查恢复', options, async t => {
  const {center, open} = await fixture(t);
  const id = randomUUID(), at = now();
  const add = center.db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)');
  add.run(id, 'collection_stalled', JSON.stringify([accounts[0]]), at, at);
  add.run(randomUUID(), 'disk_low', '[]', at, at);
  const viewer = await open('viewer', 380);
  const admin = await open('admin', 1120);
  for (const client of [viewer, admin]) {
    const {nav, root} = client;
    await nav.locator('#workspace-identity').filter({hasText: client === viewer ? '只读' : '管理员'}).waitFor({state: 'attached'});
    await nav.getByRole('button', {name: '值班中心'}).click();
    const filter = root.locator('.wb-filters button[aria-pressed]').filter({hasText: /^服务告警/u});
    await filter.click();
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    const tickets = root.locator('.wb-ticket[data-kind=maintenance]');
    await tickets.filter({hasText: '采集数据超过五分钟未更新'}).click();
    const panel = root.locator('.wb-ticket-panel');
    const alert = panel.locator('.mt-alert');
    await alert.getByText('涉及广告户 ' + accounts[0]).waitFor();
    assert.equal(await alert.count(), 1);
    assert.equal(await tickets.count(), client === viewer ? 1 : 2);
    assert.doesNotMatch(await panel.innerText(), /中心磁盘可用空间不足|备份与恢复|本机环境/u);
    if (client === viewer) {
      await alert.getByText('待管理员确认').waitFor();
      assert.equal(await alert.getByRole('button').count(), 0);
      assert.doesNotMatch(await root.innerText(), /中心磁盘可用空间不足/u);
    }
  }
  const panel = admin.root.locator('.wb-ticket-panel');
  const confirm = panel.getByRole('button', {name: '确认告警'});
  const submissions = () => admin.requests.filter(row => row.domain === 'maintenance' && row.request.action === 'ack');
  await confirm.click();
  await panel.getByText('确认仅记录已知悉，异常仍需处理。').waitFor();
  await panel.getByRole('button', {name: '取消', exact: true}).click();
  assert.deepEqual(submissions(), []);
  await confirm.click();
  await panel.getByRole('button', {name: '确认知悉'}).click();
  await panel.locator('.mt-alert').getByText('已确认', {exact: true}).waitFor();
  assert.deepEqual(submissions(), [{domain: 'maintenance', request: {action: 'ack', id}}]);
  const alerts = admin.root.locator('.wb-ticket[data-kind=maintenance]');
  await alerts.filter({hasText: '采集数据超过五分钟未更新'}).filter({hasText: '已确认'}).waitFor();
  await viewer.root.getByRole('button', {name: '刷新待办'}).click();
  await viewer.root.locator('.wb-ticket-panel .mt-alert').getByText('已确认', {exact: true}).waitFor();
  center.db.prepare('UPDATE td_maintenance_alert SET resolvedAt=? WHERE id=?').run(now(), id);
  await panel.getByRole('button', {name: '重新检查'}).click();
  await panel.getByText('该告警已不在当前列表中。').waitFor();
  assert.equal(await panel.locator('.mt-alert').count(), 0);
  assert.equal(await alerts.filter({hasText: '采集数据超过五分钟未更新'}).count(), 0);
  assert.equal(await alerts.count(), 1);
  assert.equal(submissions().length, 1);
});

test('值班长列表滚动时仍可查看详情，刷新和切页保留筛选、页码和选中告警', options, async t => {
  const {center, open} = await fixture(t);
  const add = center.db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)');
  const at = now();
  for (const code of ['api_failures', 'rate_limited', 'ocean_expiring', 'disk_low', 'memory_high', 'resources_failed', 'backup_failed']) {
    add.run(randomUUID(), code, '[]', at, at);
  }
  for (let mask = 1; mask < 8; mask++) {
    const scope = accounts.filter((_, index) => mask & (1 << index));
    for (const code of ['collection_stalled', 'order_abnormal']) {
      add.run(randomUUID(), code, JSON.stringify(scope), at - mask * 1000, at - mask * 1000);
    }
  }
  const {page, nav, root, button, requests} = await open('admin', 1280);
  await nav.locator('#workspace-identity').filter({hasText: '管理员'}).waitFor();
  const duty = nav.getByRole('button', {name: '值班中心'});
  await duty.click();
  const ready = root.locator('.wb-inbox[aria-busy=false]');
  await ready.waitFor();
  const filter = button('服务告警 21');
  await filter.click();
  const alerts = root.locator('.wb-ticket[data-kind=maintenance]');
  const reads = () => requests.filter(row => row.domain === 'maintenance');
  const before = reads().length;
  assert.equal(await alerts.count(), 20);
  await alerts.last().click();
  const evidence = root.locator('.wb-ticket-panel .mt-alert');
  const box = await evidence.boundingBox();
  const top = await page.locator('.topbar').boundingBox();
  assert.ok(box.y >= top.y + top.height && box.y + box.height <= page.viewportSize().height);
  await button('下一页').click();
  assert.equal(await alerts.count(), 1);
  assert.equal(reads().length, before);
  const message = await evidence.innerText();
  for (const leave of [false, true]) {
    if (leave) await page.locator('#workspace-subnav [data-page=settlement]').click();
    await (leave ? duty : button('刷新待办')).click();
    await ready.waitFor();
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    assert.equal(await alerts.count(), 1);
    assert.equal(await alerts.getAttribute('aria-pressed'), 'true');
    assert.equal(await evidence.innerText(), message);
  }
  await button('上一页').click();
  assert.equal(await alerts.count(), 20);
  assert.ok(reads().every(row => row.request.action === 'list'));
});

test('维护页只向管理员显示分接口限流和冷却，窄窗口只在表格内滚动', options, async t => {
  const throttle = createOrgbravoReadThrottle();
  const {open} = await fixture(t, {readStats: throttle.readStats});
  throttle.coolDown(60_000, oceanPaths.standard, accounts[0], 'readPath', 40100);
  assert.throws(() => throttle.check(oceanPaths.standard, accounts[1]), {code: 429});
  const admin = await open('admin', 710);
  await systemMaintenance(admin.page);
  const row = admin.root.locator('.mt-reads tbody tr').filter({hasText: '智擎项目清单'});
  await row.getByText(/系统 40100/u).waitFor();
  await row.getByText(/等待至/u).waitFor();
  await row.getByText('默认间隔').waitFor();
  await admin.root.getByText(/尚未配置应用配额/u).waitFor();
  assert.deepEqual((await row.locator('td').allTextContents()).slice(1, 5), ['0', '0', '1', '1']);
  const section = admin.root.locator('.mt-reads');
  assert.equal(await section.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  const viewer = await open('viewer', 1080);
  await serviceStatus(viewer.page);
  assert.ok(await viewer.nav.locator('[data-page=management]').isHidden());
  assert.ok(await viewer.page.locator('#workspace-subnav [data-page=maintenance]').isHidden());
  await viewer.root.getByText('本机环境').waitFor();
  assert.equal(await viewer.root.locator('.mt-reads').count(), 0);
});

test('维护页每分钟静默复查，告警时间更新时保留列表位置和按钮焦点', {...options, timeout: 90_000}, async t => {
  const {center, open} = await fixture(t);
  const at = now() - 120_000;
  const add = center.db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)');
  for (const [index, code] of ['rate_limited', 'api_failures', 'disk_low', 'memory_high', 'backup_failed'].entries()) {
    add.run(randomUUID(), code, '[]', at + index, at + index);
  }
  for (const account of accounts) add.run(randomUUID(), 'collection_stalled', JSON.stringify([account]), at, at);
  const {page, root, requests} = await open('admin', 1120);
  await systemMaintenance(page);
  const list = root.locator('.mt-list');
  const row = list.locator('article').filter({hasText: accounts[0]});
  const button = row.getByRole('button', {name: '确认告警'});
  await button.focus();
  const position = await list.evaluate(element => {
    element.ownerDocument.activeElement.scrollIntoView({block: 'center'});
    return element.scrollTop;
  });
  assert.ok(position > 0);
  const changes = await root.evaluateHandle(element => {
    const doc = element.ownerDocument;
    const records = [];
    const observer = new doc.defaultView.MutationObserver(items => records.push(...items));
    observer.observe(element.querySelector('.mt-status'), {childList: true, subtree: true, characterData: true});
    observer.observe(doc.activeElement, {attributeFilter: ['disabled']});
    return {list: element.querySelector('.mt-list'), button: doc.activeElement, records};
  });
  const before = requests.length;
  const started = performance.now();
  const updated = at + 60_000;
  center.db.prepare('UPDATE td_maintenance_alert SET lastAt=?').run(updated);
  const time = new Date(updated + 28_800_000).toISOString().slice(11, 19);
  await row.locator('.mt-times').getByText(new RegExp(time + '$')).waitFor({timeout: 75_000});
  assert.ok(performance.now() - started > 50_000);
  assert.deepEqual(requests.slice(before).filter(({domain}) => domain === 'local' || domain === 'maintenance')
    .map(({domain, request}) => domain + '.' + request.action).sort(), ['local.check', 'maintenance.list']);
  assert.deepEqual(await changes.evaluate(({list, button, records}) => ({
    connected: list.isConnected, focused: button === button.ownerDocument.activeElement,
    position: list.scrollTop, mutations: records.length,
  })), {connected: true, focused: true, position, mutations: 0});
  await button.click();
  await row.getByRole('button', {name: '确认知悉'}).click();
  await root.getByText('已确认告警。').waitFor();
  assert.equal(requests.filter(input => input.request.action === 'ack').length, 1);
});

test('确认前告警已恢复时提示待核实，手动重新检查后移除失效操作', options, async t => {
  const {center, open} = await fixture(t);
  const id = randomUUID(), at = now();
  center.db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)')
    .run(id, 'disk_low', '[]', at, at);
  const {page, root, button, requests} = await open('admin', 1120);
  await serviceStatus(page);
  const row = root.locator('article').filter({hasText: '中心磁盘可用空间不足'});
  await row.getByRole('button', {name: '确认告警'}).click();
  center.db.prepare('UPDATE td_maintenance_alert SET resolvedAt=? WHERE id=?').run(now(), id);
  await button('确认知悉').click();
  await root.getByText('告警确认结果待核实，请重新检查，避免重复提交。').waitFor();
  assert.equal(await row.count(), 0);
  await button('重新检查').click();
  await root.getByText('当前授权范围内暂无服务告警。').waitFor();
  assert.equal(await root.locator('.mt-status').textContent(), '');
  assert.deepEqual(requests.filter(input => input.request.action === 'ack'), [{domain: 'maintenance', request: {action: 'ack', id}}]);
});
