import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {verifyService} from './02-windows-service.mjs';
import {pathToFileURL} from 'node:url';

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
const root = realpathSync(resolve(process.argv[2]));
const app = join(root, 'app');
const launcher = join(root, '企业甲投放工作台.exe');
const home = realpathSync(mkdtempSync(join(import.meta.dirname, '本机 测试-')));
const log = message => {
  console.log(message);
  appendFileSync(join(import.meta.dirname, 'native.log'), message + '\n');
};
const token = () => randomBytes(32).toString('base64url');
const run = (...args) => spawnSync(launcher, args, {cwd: home, windowsHide: true, encoding: 'utf8', timeout: 180000});
const load = path => import(pathToFileURL(join(app, path)));
const write = (file, data) => writeFileSync(file, JSON.stringify(data));
const resources = new AsyncDisposableStack();
resources.defer(() => rmSync(home, {recursive: true, force: true, maxRetries: 4}));
process.env.USERPROFILE = home;
process.env.HOME = home;
process.env.TEMP = home;
process.env.TMP = home;
assert.equal(homedir(), home);

async function test() {
  log('Node ' + process.version + ' ' + process.platform + ' ' + process.arch);
  const {releaseBuild} = await load('src/orgalpha/version.mjs');
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.deepEqual(JSON.parse(version.stdout), {company: 'orgalpha', build: releaseBuild, protocol: '2.0', port: 4329,
    platform: 'win32', arch: 'x64'});
  log('EXE 版本和架构正确');
  const {privateDirectory, openPrivateDb} = await load('src/runtime/private-db.mjs');
  const {readClientConfig, clientRoot, productionCenter} = await load('src/orgalpha/client-config.mjs');
  assert.throws(() => privateDirectory(home), /独占/u);
  const legacy = join(home, '.local/share/ai-ocean-public/2.0');
  mkdirSync(legacy, {recursive: true});
  const other = join(legacy, 'client.json');
  write(other, {centerUrl: productionCenter.replace('orgalpha', 'orgbravo'), token: token()});
  const existing = readFileSync(other);
  process.env.AI_OCEAN_PUBLIC_20_CONFIG = other;
  process.env.NODE_OPTIONS = '--invalid-test-option';
  const device = join(home, '企业甲 设备.json');
  const local = join(clientRoot(), 'client.json');
  assert.equal(run('--import', other).status, 1);
  assert.equal(existsSync(local), false);
  const auth = {centerUrl: productionCenter, token: token()};
  write(device, auth);
  const result = run('--import', device);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes(auth.token), false);
  assert.ok(readClientConfig().token === auth.token);
  assert.equal(readClientConfig().port, 4329);
  assert.equal(readClientConfig().gptSource, 'local');
  assert.equal(run('--import', device).status, 0);
  write(device, {...auth, token: token()});
  assert.equal(run('--import', device).status, 1);
  assert.ok(readClientConfig().token === auth.token);
  assert.equal(run('--bind-profile', '企业甲专用').status, 0);
  assert.equal(readClientConfig().profileId, '企业甲专用');
  assert.equal(run('--unbind-profile').status, 0);
  assert.equal(readClientConfig().profileId, null);
  delete process.env.NODE_OPTIONS;
  assert.deepEqual(readFileSync(other), existing);
  log('拒绝其他企业设备，独立导入、重复导入、保留原配置和档案绑定通过');
  linkSync(local, device + '.link');
  assert.throws(() => readClientConfig());
  unlinkSync(device + '.link');
  assert.equal(run('--private-storage', 'file', local).stdout, 'private');
  assert.equal(run('--private-storage', 'directory', clientRoot()).stdout, 'private');
  assert.equal(run('--private-storage', 'file', other).status, 1);
  const {directory} = readClientConfig();
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'probe.sqlite');
  try {
    db.exec('CREATE TABLE probe (v INTEGER); INSERT INTO probe VALUES (1)');
    assert.equal(db.prepare('SELECT v FROM probe').get().v, 1);
  } finally { db.close(); }
  log('ACL、硬链接拒绝及 SQLite 实际读写通过');
  await verifyService({home, launcher, load, local, other, existing, resources, log});
}

try {
  await test();
} catch (error) {
  log('失败 ' + error.stack);
  process.exitCode = 1;
} finally {
  await resources.disposeAsync();
}
if (!process.exitCode) log('PASS');
