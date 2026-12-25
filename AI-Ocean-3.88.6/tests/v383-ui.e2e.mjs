import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {freshCenter} from './v382-fresh-center.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 工作台逐户预检复用现有快照，过期不得打开正式写入，更新不打断当前操作', async t => {
    const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ]});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 1366, height: 900}, locale: 'zh-CN', serviceWorkers: 'block'});
    page.setDefaultTimeout(18_000);
    const f = await freshCenter(t, company, Date.now() - 140_000, true);
    const url = await f.web();
    const errors = [], states = [], refreshes = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const {origin, pathname} = new URL(request.url());
      if (origin !== url) errors.push('非本机请求');
      if (pathname === '/api/state') states.push(Date.now());
      if (pathname === '/api/refresh') refreshes.push(request.postDataJSON());
      if (['/api/operation', '/api/analyze', '/api/gpt/login'].includes(pathname) ||
          pathname === '/api/managed' && request.postDataJSON().action !== 'status') errors.push(pathname);
    });
    await page.goto(url);
    await page.locator('#room-grid [data-room-id="' + f.roomId + '"] .room-card').click();
    await page.locator('#desk-room [data-room-mode="monitor"][aria-pressed="true"]').waitFor();
    const panel = page.locator('#desk-readiness');
    await panel.locator('summary').click();
    const first = panel.locator('li').filter({hasText: f.a});
    await first.waitFor();
    assert.equal(await panel.locator('li').count(), 2);
    assert.match(await panel.innerText(), /数据就绪 0\/2 户.*2 户设置已过期.*GPT 未连接/su);
    for (const label of ['在播', '消耗', '日报', '效果', '设置', '素材']) {
      assert.match(await first.locator('.readiness-times').innerText(), new RegExp(label + ' \\d+ 秒', 'u'));
    }
    assert.match(await first.locator('.readiness-reason').innerText(), /设置.*过期/u);
    const before = states.length;
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({width, height: 900});
      const overflow = await panel.evaluate(node => [node, ...node.querySelectorAll('summary, ul, li, span, div')]
        .filter(item => item.clientWidth && item.scrollWidth > item.clientWidth + 1).map(item => item.className));
      assert.deepEqual(overflow, [], '宽度 ' + width);
    }
    await panel.locator('summary').click();
    await panel.locator('summary').click();
    assert.equal(states.length, before);
    await page.setViewportSize({width: 1366, height: 900});
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(f.a);
    await page.locator('#detail-data [aria-label^="预演启停"]').first().waitFor();
    assert.equal(await page.locator('#detail-data [aria-label^="正式启停"]').count(), 0);
    const pending = page.locator('#single-review');
    if (company === 'orgalpha') {
      await page.locator('#detail-data [aria-label^="准备单户托管"]').first().click();
      await pending.getByText(/等待本户在播/u).waitFor();
      assert.equal(await pending.locator('#single-review-choices button').count(), 0);
      assert.ok(await page.locator('#operation-dialog').isHidden());
      assert.ok(await page.locator('#room-goal-dialog').isHidden());
      assert.deepEqual(refreshes, []);
      const [queued] = await Promise.all([page.waitForResponse(async reply => reply.url() === url + '/api/state' &&
        (await reply.json()).accounts.some(row => row.accountId === f.a && row.stale)), page.locator('#refresh').click()]);
      assert.equal(queued.status(), 200);
      await pending.getByText(/等待本户在播/u).waitFor();
      assert.equal(await pending.locator('#single-review-choices button').count(), 0);
    }
    await f.refresh();
    await first.locator('.readiness-reason').getByText('数据就绪').waitFor();
    assert.ok(await panel.evaluate(node => node.open));
    assert.equal(await page.locator('#detail-account').inputValue(), f.a);
    if (company === 'orgalpha') {
      await pending.getByRole('button', {name: '核对启停'}).click();
      await page.locator('#operation-pause').check();
      assert.ok(await page.locator('#operation-prepare').isHidden());
      assert.ok(await page.locator('#operation-confirm').isHidden());
      await page.locator('#operation-manage').click();
      await page.locator('#room-goal-dialog[open]').waitFor();
      assert.match(await page.locator('#room-goal-context').innerText(), new RegExp(f.a, 'u'));
      assert.ok(!(await page.locator('#room-goal-context').innerText()).includes(f.b));
      assert.ok(await page.locator('#room-goal-start').isDisabled());
      await page.locator('#room-goal-cancel').click();
    }
    await page.locator('#back-overview').click();
    assert.equal(await panel.locator('li').count(), 0);
    assert.deepEqual(f.receipts(), []);
    assert.deepEqual(refreshes, company === 'orgalpha' ? [{accountIds: [f.a]}] : []);
    assert.deepEqual(errors, []);
  });
}
