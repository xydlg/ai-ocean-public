import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {openTeam, revoke} from './v3886-team-fixture.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 所有授权户都被隐藏时仍可全撤，预检和审计仅展示隐藏数量', {timeout: 60_000}, async t => {
    const f = await openTeam(t, company);
    await f.toggleLive(false);
    const {startClient} = await f.load('client');
    const client = await startClient({directory: join(f.directory, 'client'), port: 0, centerUrl: f.center.url,
      token: f.token, gptSource: 'local'});
    const failures = [], requests = [];
    let browser;
    try {
      browser = await chromium.launch({channel: 'chrome', headless: true, args: [
        '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
      const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 375, height: 870}, serviceWorkers: 'block'});
      page.setDefaultTimeout(12_000);
      page.on('pageerror', error => failures.push(error.message));
      page.on('request', req => {
        const {origin, pathname} = new URL(req.url());
        if (origin !== client.url) failures.push('非本机工作台请求');
        if (pathname !== '/api/workspace') return;
        const body = req.postDataJSON();
        if (body.domain === 'team' && body.request.action !== 'list') requests.push(body.request);
      });
      await page.goto(client.url);
      await page.locator('[data-page=management]').click();
      await page.locator('[data-page=team]').click();
      const panel = page.locator('#workspace-content');
      const button = name => panel.getByRole('button', {name, exact: true});
      await panel.locator('tbody tr').filter({hasText: 'desk'}).getByRole('button', {name: '分配权限'}).click();
      assert.equal(await panel.getByRole('checkbox').count(), 0);
      assert.ok(await button('收回全部权限').isEnabled());
      await button('收回全部权限').click();
      await button('预检权限').click();
      const confirmation = button('确认保存权限');
      await confirmation.waitFor();
      assert.ok(await confirmation.isDisabled());
      assert.match(await panel.innerText(), /收回全部.*隐藏户 3 户，变更后保留 0 户/u);
      assert.ok(f.ids.every(id => !JSON.stringify(requests).includes(id)));
      assert.equal(f.stored().bindings.length, 3);
      await panel.getByRole('checkbox', {name: /确认收回全部权限和主播绑定/u}).check();
      await confirmation.click();
      await panel.getByText('保存权限已完成。').waitFor();
      assert.deepEqual(requests, [{...revoke, action: 'preflight'}, revoke]);
      const policy = f.stored();
      for (const field of ['viewIds', 'controlIds', 'managedIds', 'bindings']) assert.deepEqual(policy[field], []);
      await panel.getByRole('button', {name: /^权限审计 /u}).click();
      await panel.getByRole('combobox', {name: '筛选权限审计'}).selectOption('收回全部权限');
      const rows = panel.locator('tbody tr');
      assert.equal(await rows.count(), 1);
      const text = await rows.innerText();
      assert.match(text, /隐藏户 3 户，变更后保留 0 户/u);
      assert.ok(f.ids.every(id => !text.includes(id)));
      assert.equal(await panel.evaluate(node => node.scrollWidth - node.clientWidth), 0);
      assert.deepEqual(failures, []);
    } finally {
      await browser?.close();
      await client.close();
    }
  });
}
