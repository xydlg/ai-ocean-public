import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {serve} from '../../src/dashboard/server.mjs';

const require = createRequire(new URL('../', import.meta.url));
let playwrightPath;
try { playwrightPath = require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

export const browserSkip = !playwrightPath && '设置 PLAYWRIGHT_PATH 可运行浏览器验收';

export async function dashboardBrowserFixture(t, prefix, {beforeCleanup} = {}) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  let app, browser;
  t.after(async () => {
    beforeCleanup?.();
    try { await browser?.close(); } finally {
      try { await app?.close(); } finally { await rm(directory, {recursive: true, force: true}); }
    }
  });
  return {
    async start(options) {
      app = await serve({directory, port: 0, worker: false, includeHistory: false, ...options});
      return app;
    },
    async openPage(options, launch = {args: ['--disable-background-networking']}) {
      browser ??= await require(playwrightPath).chromium.launch({channel: 'chrome', ...launch});
      return browser.newPage(options);
    },
  };
}
