import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {startCenter} from '../src/orgalpha/server.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {clientVersion} from '../src/orgalpha/client-config.mjs';
import {demoAccounts, demoActivity, demoAnchorLabels, startDemoSources} from './orgalpha-demo-data.mjs';

export async function startOrgalphaDemo({now: clock = Date.now} = {}) {
  const current = Math.floor(clock() / 1000) * 1000;
  const openedAt = current - 30 * 60_000;
  let sampleAt = openedAt;
  const now = () => sampleAt ?? clock();
  const directory = await mkdtemp(join(tmpdir(), 'orgalpha-demo-'));
  const accountIds = demoAccounts.map(({accountId}) => accountId);
  const token = randomBytes(32).toString('base64url');
  const devices = [{id: 'orgalpha-demo', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds}];
  let sources;
  let center;
  let client;
  let closing;
  function close() {
    return closing ??= (async () => {
      const errors = [];
      for (const resource of [client, center, sources]) {
        try { await resource?.close(); }
        catch (error) { errors.push(error); }
      }
      await rm(directory, {recursive: true, force: true, maxRetries: 4, retryDelay: 50});
      if (errors.length) throw new AggregateError(errors, '演示服务关闭失败');
    })();
  }
  try {
    sources = await startDemoSources({now, openedAt, standalone: true});
    center = await startCenter({
      directory: join(directory, 'center'), port: 0, host: '127.0.0.1', devices, collectionAccountIds: accountIds, anchorLabels: demoAnchorLabels,
      ocean: sources.ocean, orders: null, adminDeviceIds: [devices[0].id], adScope: 'account', spiTasks: [], now, intervalMs: 1500,
    });
    await center.center.tick();
    center.center.watch(devices[0].id, accountIds, accountIds);
    while (sampleAt < current) {
      sampleAt += 60_000;
      await center.center.tick();
    }
    sampleAt = null;
    await center.center.tick();
    client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url, token, now, demo: true, demoActivity});
    return {url: client.url, directory, close};
  } catch (error) {
    await close();
    throw error;
  }
}

async function chromiumPath() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('请先安装 Google Chrome 或 Chromium，再打开演示。');
}

async function runDemo({noOpen, desk}) {
  const ending = new AbortController();
  const stop = () => ending.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  let demo;
  let browser;
  let browserClosed;
  let input;
  try {
    const chromium = noOpen ? null : await chromiumPath();
    demo = await startOrgalphaDemo();
    if (ending.signal.aborted) return;
    input = createInterface({input: process.stdin, terminal: false});
    input.once('line', stop);
    input.once('close', stop);
    if (chromium) {
      browser = spawn(chromium, [
        '--user-data-dir=' + join(demo.directory, 'browser'), '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--disable-sync', '--disable-breakpad', '--disable-crash-reporter',
        '--disable-component-update', '--disable-extensions', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ...(desk ? ['--window-size=1512,982'] : []), '--app=' + demo.url + (desk ? '/#desk' : ''),
      ], {stdio: 'ignore'});
      browserClosed = new Promise((done, fail) => {
        browser.once('error', fail);
        browser.once('close', code => {
          if (code && !ending.signal.aborted) fail(new Error('演示浏览器异常退出。'));
          else done();
        });
      });
    }
    console.log(`企业甲 ${clientVersion} 离线演示 · 合成数据 ${demo.url}`);
    console.log('在当前终端按回车结束演示并关闭演示浏览器。');
    const stopped = new Promise(done => ending.signal.addEventListener('abort', done, {once: true}));
    await (browserClosed ? Promise.race([stopped, browserClosed]) : stopped);
  } finally {
    input?.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGTERM');
      await Promise.race([browserClosed.catch(() => {}), delay(1500)]);
      if (browser.exitCode === null && browser.signalCode === null) {
        browser.kill('SIGKILL');
        await browserClosed.catch(() => {});
      }
    }
    try { await demo?.close(); }
    finally { for (const signal of signals) process.off(signal, stop); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.length === 1 && !['--no-open', '--desk'].includes(args[0])) {
    console.error('演示启动器支持参数 --no-open 或 --desk。');
    process.exitCode = 1;
  } else {
    try { await runDemo({noOpen: args[0] === '--no-open', desk: args[0] === '--desk'}); }
    catch (error) {
      console.error(`企业甲 ${clientVersion} 演示启动或关闭失败。${error.message}`);
      process.exitCode = 1;
    }
  }
}
