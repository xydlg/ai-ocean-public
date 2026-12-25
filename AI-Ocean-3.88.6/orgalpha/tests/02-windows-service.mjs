import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const token = () => randomBytes(32).toString('base64url');

export async function verifyService({home, launcher, load, local, other, existing, resources, log}) {
  const {releaseVersion} = await load('src/orgalpha/version.mjs');
  const {inspectClient, readClientConfig} = await load('src/orgalpha/client-config.mjs');
  const {startClient} = await load('src/orgalpha/client.mjs');
  const peer = await startClient({directory: join(home, 'local-peer'), port: 0});
  resources.defer(peer.close);
  const endpoint = {centerUrl: peer.url, token: token(), gptSource: 'local'};
  writeFileSync(local, JSON.stringify(endpoint));
  const native = spawn(launcher, ['--no-browser'], {cwd: home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  const done = once(native, 'exit');
  let output = '', errors = '';
  native.stdout.setEncoding('utf8').on('data', value => { output += value; });
  native.stderr.setEncoding('utf8').on('data', value => { errors += value; });
  resources.defer(async () => {
    if (native.exitCode === null && !native.killed) native.kill();
    await done;
  });
  const url = 'http://127.0.0.1:4329';
  for (let n = 0; n < 180 && native.exitCode === null && !output.includes(url); n++) await wait(1000);
  assert.ok(output.includes(url), errors || 'Windows EXE 未能启动看板');
  log('已启动企业甲 EXE，监听 4329');
  async function read(path) {
    try {
      const res = await fetch(url + path, {headers: {connection: 'close'}, signal: AbortSignal.timeout(60000)});
      assert.equal(res.status, 200);
      return await res.text();
    } catch (error) {
      log('HTTP ' + path + ' ' + (error.cause?.code ?? error.name) + ' EXE 退出码 ' + native.exitCode + ' ' + errors);
      throw error;
    }
  }
  assert.ok((await read('/')).includes(`<title>企业甲 ${releaseVersion} 投放工作台 · Windows</title>`));
  assert.equal((await inspectClient(readClientConfig()))?.url, url);
  assert.equal(await inspectClient({...readClientConfig(), token: token()}), null);
  log('页面、正确身份和错误身份校验通过');
  const again = await promisify(execFile)(launcher, ['--no-browser'], {cwd: home, windowsHide: true, timeout: 180000});
  assert.equal(again.stdout.trim(), url);
  assert.equal(native.exitCode, null);
  assert.equal((await inspectClient(readClientConfig()))?.url, url);
  log('第二次启动返回相同地址，首个进程身份仍有效');
  assert.equal(JSON.parse(await read('/api/gpt')).connected, false);
  assert.deepEqual(readFileSync(other), existing);
  log('个人 GPT 状态和并装隔离通过');
  native.kill();
  await done;
  for (let i = 0; i < 15 && await inspectClient(readClientConfig()); i++) await wait(500);
  assert.equal(await inspectClient(readClientConfig()), null);
  await assert.rejects(fetch(url, {signal: AbortSignal.timeout(10000)}), error => error.cause?.code === 'ECONNREFUSED');
  log('退出后子进程及端口已释放');
}

if (import.meta.main) {
  assert.equal(process.platform, 'win32');
  const root = realpathSync(resolve(process.argv[2]));
  const launcher = join(root, '企业甲投放工作台.exe');
  const load = path => import(pathToFileURL(join(root, 'app', path)));
  const home = realpathSync(mkdtempSync(join(import.meta.dirname, '服务测试-')));
  const log = message => appendFileSync(join(import.meta.dirname, 'service.log'), message + '\n');
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(home, {recursive: true, force: true, maxRetries: 5}));
  process.env.HOME = process.env.USERPROFILE = process.env.TEMP = process.env.TMP = home;
  assert.equal(homedir(), home);
  try {
    log('服务复核 ' + process.version);
    const {deviceCommand} = await load('scripts/orgalpha-win-import.mjs');
    const {clientRoot, productionCenter} = await load('src/orgalpha/client-config.mjs');
    const otherRoot = join(home, '.local/share/ai-ocean-public/2.0');
    mkdirSync(otherRoot, {recursive: true});
    const other = join(otherRoot, 'client.json');
    const existing = Buffer.from(JSON.stringify({centerUrl: productionCenter.replace('orgalpha', 'orgbravo'), token: token()}));
    writeFileSync(other, existing);
    process.env.AI_OCEAN_PUBLIC_20_CONFIG = other;
    const device = join(home, '设备.json');
    writeFileSync(device, JSON.stringify({centerUrl: productionCenter, token: token()}));
    assert.equal((await deviceCommand(['--config', device])).state, 'imported');
    const local = join(clientRoot(), 'client.json');
    await verifyService({home, launcher, load, local, other, existing, resources, log});
  } catch (error) {
    log('失败 ' + error.stack);
    process.exitCode = 1;
  } finally { await resources.disposeAsync(); }
  if (!process.exitCode) log('PASS');
}
