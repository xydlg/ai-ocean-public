import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {freshCenter} from './v382-fresh-center.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 同场操作页面按本户回执到期，另一户可继续核对，过期户可预演并查看原因', async t => {
    const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ]});
    t.after(() => browser.close());
    const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 930}, serviceWorkers: 'block'});
    page.setDefaultTimeout(20_000);
    const start = Date.now() - 105_000;
    const f = await freshCenter(t, company, start, true);
    const url = await f.web();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (new URL(request.url()).origin !== url) errors.push(request.url());
    });
    await page.goto(url);
    await page.locator('#room-grid [data-room-id="' + f.roomId + '"] .room-card').click();
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(f.a);
    const formal = page.locator('#detail-data [aria-label^="正式启停"]').first();
    await formal.click();
    await page.locator('#operation-pause').check();
    await page.locator('#operation-prepare').click();
    await page.locator('#operation-confirm:visible').waitFor();
    await page.locator('#confirm-impact').check();
    assert.ok(await page.locator('#operation-confirm').isEnabled());
    assert.ok(Date.now() < start + 120_000);
    await page.locator('#operation-confirm').waitFor({state: 'hidden'});
    assert.ok(Date.now() >= start + 120_000);
    assert.equal(await formal.count(), 0);
    assert.ok(await page.locator('#operation-cancel').isEnabled());
    await page.locator('#operation-cancel').click();
    await page.locator('#operation-receipt').getByText('已取消', {exact: true}).waitFor();
    await page.locator('[data-close="operation-dialog"]').first().click();
    await page.locator('#detail-data [aria-label^="预演启停"]').first().click();
    await page.locator('#preview-target input[value="false"]').check();
    await page.locator('#preview-submit').click();
    await page.locator('#preview-result').getByText(/本户.*过期/u).waitFor();
    await page.locator('[data-close="preview-dialog"]').first().click();
    await page.locator('#detail-account').selectOption(f.b);
    await formal.waitFor();
    await page.locator('#detail-account').selectOption(f.a);
    await formal.waitFor({state: 'hidden'});
    await f.refresh();
    await page.reload();
    await page.locator('#room-grid [data-room-id="' + f.roomId + '"] .room-card').click();
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(f.a);
    await formal.waitFor();
    assert.deepEqual(f.receipts().map(row => [row.accountId, row.state, row.sentAt]), [[f.a, 'revoked', null]]);
    assert.deepEqual(errors, []);
  });
}
