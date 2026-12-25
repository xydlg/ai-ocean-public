import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {readClientConfig} from '../src/orgbravo/client-config.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const cli = fileURLToPath(new URL('../scripts/orgbravo-import.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('../导入企业乙设备.command', import.meta.url));
const centerUrl = 'https://center.example.invalid/orgbravo/v2/';
const freshToken = () => randomBytes(32).toString('base64url');
const put = (path, value) => writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value :
  JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
const mode = async path => (await lstat(path)).mode & 0o7777;

async function fingerprint(path) {
  const {dev, ino, ctimeNs, mode, nlink, size} = await lstat(path, {bigint: true});
  return {dev, ino, ctimeNs, mode, nlink, size};
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-import-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, '投手 主目录');
  const source = join(root, "签发 '文件' $ (专用)");
  const path = join(source, 'client.json');
  const target = join(home, '.local', 'share', 'ai-ocean-public', '2.0', 'client.json');
  const bin = join(root, 'bin');
  for (const dir of [home, source, bin]) await mkdir(dir, {mode: 0o700});
  await symlink(process.execPath, join(bin, 'node'));
  const hidden = [root, centerUrl, new URL(centerUrl).hostname, 'center.example.invalid', 'centerUrl', 'token', 'profileId'];
  function issue() {
    const token = freshToken();
    hidden.push(token);
    return {centerUrl, token};
  }
  const config = issue();
  await put(path, config);
  const env = {HOME: home, TMPDIR: root, PATH: bin, LANG: 'en_US.UTF-8', AI_OCEAN_PUBLIC_20_CONFIG: path};
  async function run(command, args) {
    const child = spawn(command, args, {cwd: source, env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.ok(!hidden.some(value => (stdout + stderr).includes(value)), '输出含有设备私有字段或路径');
    assert.ok(code === 0 ? stderr === '' && stdout.trim() : code === 1 && stdout === '' && /^[^\n]{1,120}\n$/u.test(stderr),
      '导入命令的退出状态或输出格式异常');
    return {code, stdout, stderr};
  }
  const invoke = (...args) => run(process.execPath, [cli, ...args]);
  async function reject(...args) {
    const result = await invoke(...args);
    assert.equal(result.code, 1);
    return result.stderr;
  }
  async function fifo(file) {
    const child = spawn('python3', ['-ISB', '-c', 'import os,sys; os.mkfifo(sys.argv[1],0o600)', file],
      {cwd: root, env: {...env, PATH: process.env.PATH}, timeout: 5000, stdio: 'ignore'});
    assert.deepEqual(await once(child, 'close'), [0, null]);
  }
  return {root, home, source, path, target, config, hidden, issue, invoke, reject, fifo,
    launch: (...args) => run('/bin/zsh', ['-f', launcher, ...args])};
}

async function installed(target, config) {
  const directory = dirname(target);
  assert.equal(await mode(directory), 0o700);
  assert.deepEqual(await readdir(directory), ['client.json']);
  const stat = await lstat(target);
  assert.ok(stat.isFile());
  assert.equal(stat.nlink, 1);
  assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o7777, 0o600);
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(target, 'utf8')), config));
  assert.ok(isDeepStrictEqual(readClientConfig(target), {...config, directory: join(directory, 'orgbravo-client'),
    port: 4328, gptSource: 'local', profileId: null}));
}

test('macOS 真实 zsh 从明确指定的带空格路径导入，客户端可直接读回，源文件和已有配置均保持原样', async t => {
  const {home, source, path, target, launch, invoke, config} = await fixture(t);
  await chmod(path, 0o400);
  const original = await fingerprint(path);
  const result = await launch(path);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /已导入企业乙设备配置.*打开投放看板\.command/u);
  assert.deepEqual(await readdir(source), ['client.json']);
  assert.deepEqual(await fingerprint(path), original);
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(path, 'utf8')), config));
  let parent = home;
  for (const name of ['.local', 'share', 'ai-ocean-public', '2.0']) {
    assert.deepEqual(await readdir(parent), [name]);
    parent = join(parent, name);
    assert.equal(await mode(parent), 0o700);
  }
  await installed(target, config);
  const before = await fingerprint(target);
  const repeat = await invoke('--config', path);
  assert.equal(repeat.code, 0);
  assert.match(repeat.stdout, /已存在相同.*打开投放看板\.command/u);
  assert.equal((await launch(path, path)).code, 1);
  assert.deepEqual(await fingerprint(target), before);
  assert.deepEqual(await fingerprint(path), original);
});

test('仅接受帮助和显式绝对路径，缺文件时不使用当前目录的配置或环境变量', async t => {
  const {home, path, source, invoke, reject} = await fixture(t);
  const help = await invoke('--help');
  assert.equal(help.code, 0);
  assert.equal(help.stdout.split('\n', 1)[0], `企业乙 ${releaseVersion} 本机设备配置（兼容 2.0）`);
  assert.match(help.stdout, /--config .*client\.json/u);
  assert.match(help.stdout, /打开投放看板\.command/u);
  for (const args of [[], ['--config'], ['--help', path], ['--config', 'client.json'], ['--config', ''],
    ['--config=' + path], ['--config', path, '--config', path], ['--config', path, '--force'], [path],
    ['--config', source + '/./client.json'], ['--config', path + '\n'], ['--token', '无效参数']]) {
    assert.match(await reject(...args), /--config/u);
  }
  assert.match(await reject('--config', join(source, '缺失.json')), /未找到/u);
  assert.deepEqual(await readdir(home), []);
});

test('仅接受指定生产中心、完整签发值和两个唯一字段，拒绝附加登录设置与异常 JSON', async t => {
  const {home, path, config, hidden, reject} = await fixture(t);
  const {origin} = new URL(centerUrl);
  const invalidUrls = ['https://center.example.invalid:8443/orgbravo/v2/', 'https://untrusted.example.invalid/orgbravo/v2/',
    centerUrl.replace('https:', 'http:'), origin + '/', origin + ':443/orgbravo/v2/', origin + ':8443/orgbravo/v2/',
    origin + '.example.invalid/orgbravo/v2/', centerUrl.slice(0, -1), origin + '/other/../orgbravo/v2/',
    centerUrl.replace('https://', 'https://user:pass@'), centerUrl.replace('https://', 'https://@'),
    'http://center.example.invalid/orgbravo/v2/', 'https://center.example.invalid/',
    'https://user:pass@center.example.invalid/orgbravo/v2/', 'https://@center.example.invalid/orgbravo/v2/',
    'https://center.example.invalid/orgbravo/v2', 'https://center.example.invalid/other/../orgbravo/v2/',
    centerUrl + '?a=1', centerUrl + '#', centerUrl + '\n', 'https://HOST.example.invalid/orgbravo/v2/',
    'https://a..b/orgbravo/v2/', 'https://localhost/orgbravo/v2/', 'https://x.localhost/orgbravo/v2/',
    'https://127.0.0.8/orgbravo/v2/', 'https://127.1/orgbravo/v2/', 'https://2130706433/orgbravo/v2/',
    'https://[::1]/orgbravo/v2/', 'https://[::ffff:7f00:1]/orgbravo/v2/', 'https://0.0.0.0/orgbravo/v2/',
    'https://[::]/orgbravo/v2/', 'https://center.example.invalid:0/orgbravo/v2/'];
  const invalidTokens = [config.token.slice(1), config.token + '=', config.token.slice(0, 42) + 'B',
    config.token.slice(0, 42) + '/', randomBytes(33).toString('base64url')];
  hidden.push(...invalidTokens, 'user:pass');
  const invalid = [...invalidUrls.map(centerUrl => ({...config, centerUrl})),
    ...invalidTokens.map(token => ({...config, token})), {centerUrl}, {token: config.token}, {centerUrl, token: 0},
    {...config, gptSource: 'orgbravo'}, {...config, profileId: 'demo'}, {...config, port: 4328},
    {...config, EGO_BROWSER_BIN: 'none'}, {...config, storageBinding: 'legacy'}, {...config, __extra: null}, [config], null,
    JSON.stringify(config).replace('"token":', '"t\\u006fken":"other","token":'),
    JSON.stringify(config).replace('"centerUrl":', '"centerUrl":"other","centerUrl":'),
    JSON.stringify(config) + '{}', '\ufeff' + JSON.stringify(config), Buffer.from([0xff, 0xfe]),
    JSON.stringify(config) + ' '.repeat(16_385)];
  for (const value of invalid) {
    await put(path, value);
    await reject('--config', path);
  }
  assert.deepEqual(await readdir(home), []);
});

test('拒绝权限异常、硬链接、符号链接、可替换的父目录和命名管道，未创建本机配置', async t => {
  const {root, home, source, path, config, reject, fifo} = await fixture(t);
  for (const permission of [0o000, 0o200, 0o640, 0o644, 0o700, 0o1600]) {
    await chmod(path, permission);
    await reject('--config', path);
    assert.equal(await mode(path), permission);
  }
  await chmod(path, 0o600);
  const alternate = join(root, '替代.json');
  await link(path, alternate);
  await reject('--config', path);
  await reject('--config', alternate);
  await unlink(alternate);
  await symlink(path, alternate);
  await reject('--config', alternate);
  assert.equal(await readlink(alternate), path);
  const alias = join(root, '链接目录');
  await symlink(source, alias);
  await reject('--config', join(alias, 'client.json'));
  await chmod(source, 0o777);
  await reject('--config', path);
  await chmod(source, 0o700);
  await reject('--config', source);
  const pipe = join(root, '管道.json');
  await fifo(pipe);
  await reject('--config', pipe);
  assert.ok((await lstat(pipe)).isFIFO());
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(path, 'utf8')), config));
  assert.deepEqual(await readdir(home), []);
});

test('保留已有目录权限，拒绝目录链接、可写祖先和非 0700 的原 2.0 目录', async t => {
  const {home, root, path, config, target, reject, invoke} = await fixture(t);
  const outside = join(root, '其他目录');
  await mkdir(outside, {mode: 0o700});
  let parent = home;
  for (const name of ['.local', 'share', 'ai-ocean-public', '2.0']) {
    const dir = join(parent, name);
    await symlink(outside, dir);
    await reject('--config', path);
    assert.equal(await readlink(dir), outside);
    assert.deepEqual(await readdir(outside), []);
    await unlink(dir);
    await mkdir(dir, {mode: 0o700});
    const unsafe = name === '2.0' ? 0o755 : 0o770;
    await chmod(dir, unsafe);
    await reject('--config', path);
    assert.equal(await mode(dir), unsafe);
    assert.deepEqual(await readdir(dir), []);
    await chmod(dir, name === '2.0' ? 0o700 : 0o755);
    parent = dir;
  }
  assert.equal((await invoke('--config', path)).code, 0);
  await installed(target, config);
  for (const dir of [dirname(parent), dirname(dirname(parent)), join(home, '.local')]) assert.equal(await mode(dir), 0o755);
});

test('原路径已有不同签发、扩展配置、文件、链接或管道时原样保留，不改权限也不删除', async t => {
  const {root, target, path, issue, config, reject, invoke, fifo} = await fixture(t);
  const directory = dirname(target);
  await mkdir(directory, {recursive: true, mode: 0o700});
  async function retained() {
    const before = await fingerprint(target);
    assert.match(await reject('--config', path), /已保留原配置/u);
    assert.deepEqual(await fingerprint(target), before);
    assert.deepEqual(await readdir(directory), ['client.json']);
  }
  for (const value of [issue(), {...config, centerUrl: 'https://other.example.invalid/orgbravo/v2/'},
    {...config, port: 4328}, {...config, gptSource: 'orgbravo'}, '原有文件', '']) {
    await put(target, value);
    const contents = await readFile(target);
    await retained();
    assert.ok(contents.equals(await readFile(target)));
    await unlink(target);
  }
  await put(target, config);
  await chmod(target, 0o644);
  await retained();
  await chmod(target, 0o400);
  const original = await fingerprint(target);
  assert.equal((await invoke('--config', path)).code, 0);
  assert.deepEqual(await fingerprint(target), original);
  const other = join(root, '副本');
  await link(target, other);
  await retained();
  await unlink(target);
  for (const value of [other, join(root, '不存在')]) {
    await symlink(value, target);
    await retained();
    assert.equal(await readlink(target), value);
    await unlink(target);
  }
  await mkdir(target, {mode: 0o700});
  await retained();
  await rm(target, {recursive: true});
  await fifo(target);
  await retained();
  assert.ok((await lstat(target)).isFIFO());
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(other, 'utf8')), config));
});

test('多个设备并发导入只发布一个完整配置，重复导入相同签发不改动原文件，不遗留临时文件', async t => {
  const {root, issue, target, invoke} = await fixture(t);
  const devices = [];
  for (let i = 0; i < 8; i++) {
    const path = join(root, '设备' + i, 'client.json');
    const config = issue();
    await mkdir(dirname(path), {mode: 0o700});
    await put(path, config);
    devices.push({path, config, before: await fingerprint(path)});
  }
  const results = await Promise.all(devices.map(device => invoke('--config', device.path)));
  assert.deepEqual(results.map(row => row.code).sort(), [0, 1, 1, 1, 1, 1, 1, 1]);
  assert.ok(results.filter(row => row.code === 1).every(row => row.stderr.includes('已保留原配置')));
  const winner = devices[results.findIndex(row => row.code === 0)];
  await installed(target, winner.config);
  const before = await fingerprint(target);
  const repeated = await Promise.all(devices.map(() => invoke('--config', winner.path)));
  assert.ok(repeated.every(result => result.code === 0 && result.stdout.includes('已存在相同')));
  assert.deepEqual(await fingerprint(target), before);
  await installed(target, winner.config);
  for (const device of devices) assert.deepEqual(await fingerprint(device.path), device.before);
});
