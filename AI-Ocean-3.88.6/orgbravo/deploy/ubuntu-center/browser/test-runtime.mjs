import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const service = join(root, 'service.mjs');
const playwright = process.env.AI_OCEAN_BROWSER_PLAYWRIGHT || '/opt/ai-ocean-center/browser-runtime/node_modules/playwright';
export const hasTestBrowser = Boolean(process.env.AI_OCEAN_BROWSER_PLAYWRIGHT || existsSync(playwright));

function replaceEnvironment(values) {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(values, key)) delete process.env[key];
  }
  Object.assign(process.env, values);
}

export async function startTestBrowser(t, options = {}) {
  const original = {...process.env};
  const executable = original.AI_OCEAN_BROWSER_EXECUTABLE ?? createRequire(import.meta.url)(playwright).chromium.executablePath();
  const temp = mkdtempSync('/tmp/ao-playwright-');
  const dir = join(temp, 'service');

  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      const [code, signal] = await exit;
      if (code !== 0 || signal) throw new Error('专用浏览器没有正常退出。' + (signal ?? code));
    } finally { clearTimeout(timer); }
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      replaceEnvironment(original);
      rmSync(temp, {recursive:true, force:true, maxRetries:3});
    }
  });
  // Resolve the installed browser first. No personal home, credentials, CLI
  // fallback, proxy settings or existing profile are passed to the children.
  symlinkSync(process.execPath, join(temp, 'node'));
  symlinkSync('/usr/bin/python3', join(temp, 'python3'));
  replaceEnvironment({PATH:join(root, 'bin') + ':' + temp, HOME:temp, TMPDIR:temp, CODEX_HOME:join(temp, 'codex'),
    LANG:'en_US.UTF-8', AI_OCEAN_BROWSER_OFFLINE:'1', AI_OCEAN_BROWSER_DIR:dir, AI_OCEAN_BROWSER_PLAYWRIGHT:playwright,
    AI_OCEAN_BROWSER_EXECUTABLE:executable, AI_OCEAN_BROWSER_TIMEOUT_MS:String(options.timeout ?? 15_000),
    AI_OCEAN_BROWSER_PROFILE_ID:'offline-chromium'});
  async function start() {
    child = spawn(process.execPath, [service, 'serve'], {stdio:['ignore','pipe','pipe']});
    let diagnostics = '';
    child.stderr.on('data', chunk => { diagnostics += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('启动专用浏览器超时。' + diagnostics)), 35_000);
      child.once('exit', () => { clearTimeout(timer); reject(new Error('专用浏览器意外退出。' + diagnostics)); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.stdout.on('data', chunk => {
        if (chunk.toString().includes('AI_OCEAN_BROWSER_READY')) { clearTimeout(timer); resolve(); }
      });
    });
  }
  await start();
  function worker(source, {stdin = true} = {}) {
    const result = execute(join(root, 'bin', 'ego-browser'), stdin ? ['nodejs'] : ['nodejs','-e',source],
      {timeout:20_000, maxBuffer:4 * 1024 * 1024});
    if (stdin) result.child.stdin.end(source);
    return result;
  }
  return {dir, worker, run:async (...args) => (await worker(...args)).stdout,
    manage:(...args) => execute(process.execPath, [service, ...args], {timeout:10_000}),
    start, stop, restart:async () => { await stop(); await start(); }};
}
