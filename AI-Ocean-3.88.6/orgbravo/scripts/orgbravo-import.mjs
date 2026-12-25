import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {centerConnection, clientOptions, clientVersion, deviceScope, listenPort, migrateStorage, productionCenter, readClientConfig} from '../src/orgbravo/client-config.mjs';
import {hasFields, isAccountList, parseServerJson} from '../src/orgbravo/server-config.mjs';

const usage = `企业乙 ${clientVersion} 本机设备配置（兼容 2.0）
node scripts/orgbravo-import.mjs --config /绝对路径/client.json
node scripts/orgbravo-import.mjs --renew /绝对路径/client.json [--confirm 确认码]
node scripts/orgbravo-import.mjs --bind-profile 浏览器档案编号
node scripts/orgbravo-import.mjs --unbind-profile
node scripts/orgbravo-import.mjs --personal-gpt
node scripts/orgbravo-import.mjs --help
请选择管理员为本机签发的私有配置文件，权限须为 0600 或 0400。已有配置将保留。
换证或修复时先核对提示，再追加 --confirm 和确认码。仅在中心只读校验成功后替换。
导入成功后请双击“打开投放看板.command”。`;
const filename = 'client.json';
const uid = BigInt(process.getuid());
const maxBytes = 16 * 1024;
// macOS 的 O_NOFOLLOW_ANY 同时检查祖先目录，与 O_NOFOLLOW 互斥。
const noLinks = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
const info = path => lstatSync(path, {bigint: true, throwIfNoEntry: false});
const sameNode = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const sameFile = (a, b) => sameNode(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs &&
  a.size === b.size && a.nlink === b.nlink && a.mode === b.mode && a.uid === b.uid;
const absolute = path => typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && path !== '/' &&
  resolve(path) === path && !/[\p{C}\p{Zl}\p{Zp}]/u.test(path);

class ImportError extends Error {}

const changed = () => new ImportError('导入期间文件或目录发生变化，请重新核对。');
const unsafe = () => new ImportError('目录的属主、权限或路径不安全。请检查目录和符号链接。');
const conflict = () => new ImportError('本机已有其他配置或受保护的文件，已保留原配置，未导入。');

function decode(bytes, localCenter) {
  const invalid = () => new ImportError('设备配置格式无效，请选择管理员为本机签发的原始 client.json。');
  let issued;
  try { issued = parseServerJson(bytes); }
  catch { throw invalid(); }
  if (!hasFields(issued, ['centerUrl', 'token'], [])) throw invalid();
  if (issued.centerUrl !== productionCenter && !(localCenter && issued.centerUrl === localCenter)) {
    throw new ImportError('设备配置的中心地址不受支持，请选择管理员为本机签发的生产配置。');
  }
  const {token} = issued;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token) throw invalid();
  return issued;
}

function readPrivate(path, decodeFile) {
  const original = info(path);
  if (!original) throw new ImportError('未找到所选的设备配置文件。');
  if (!original.isFile() || original.uid !== uid || original.nlink !== 1n ||
      ![0o400n, 0o600n].includes(original.mode & 0o7777n) || original.size > maxBytes) {
    throw new ImportError('请选择当前用户独占、权限为 0600 或 0400 的普通配置文件，大小上限为 16 KiB。');
  }
  const bytes = Buffer.alloc(Number(original.size) + 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noLinks);
  try {
    if (!sameFile(original, fstatSync(fd, {bigint: true}))) throw changed();
    let size = 0;
    while (size < bytes.length) {
      const amount = readSync(fd, bytes, size, bytes.length - size, size);
      if (!amount) break;
      size += amount;
    }
    if (size !== Number(original.size) || !sameFile(original, fstatSync(fd, {bigint: true})) ||
        !sameFile(original, info(path))) throw changed();
    return {original, config: decodeFile(bytes.subarray(0, size))};
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

function readIssued(path) {
  return readPrivate(path, bytes => decode(bytes, null));
}

function ancestors(directory) {
  const parents = new Map();
  let path = '/';
  for (const name of directory.split('/').filter(Boolean)) {
    path = join(path, name);
    const entry = info(path);
    const sticky = entry?.uid === 0n && (entry.mode & 0o1000n);
    if (!entry?.isDirectory() || entry.uid !== uid && entry.uid !== 0n || !sticky && (entry.mode & 0o022n)) throw unsafe();
    parents.set(path, entry);
  }
  return parents;
}

function checkParents(parents) {
  for (const [path, entry] of parents) {
    const current = info(path);
    if (!sameNode(entry, current) || entry.uid !== current.uid || entry.mode !== current.mode) throw changed();
  }
}

function enterDestination() {
  const home = homedir();
  if (!absolute(home) || home !== process.env.HOME) throw unsafe();
  const parents = ancestors(home);
  const root = parents.get(home);
  if (root?.uid !== uid || (root.mode & 0o022n)) throw unsafe();
  // 后续创建和发布只用当前目录中的单个名称，祖先目录被替换时不会将写入重定向。
  process.chdir(home);
  if (!sameNode(root, info('.'))) throw changed();
  let path = home;
  for (const name of ['.local', 'share', 'ai-ocean-public', '2.0']) {
    try { mkdirSync(name, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const entry = info(name);
    if (!entry?.isDirectory() || entry.uid !== uid || (entry.mode & 0o022n) ||
        name === '2.0' && (entry.mode & 0o7777n) !== 0o700n) throw unsafe();
    path = join(path, name);
    parents.set(path, entry);
    process.chdir(name);
    if (!sameNode(entry, info('.'))) throw changed();
    checkParents(parents);
  }
  return parents;
}

function sameDevice(first, second) {
  return first.centerUrl === second.centerUrl && first.token === second.token;
}

function existing(config) {
  let prior;
  try { prior = readIssued(filename).config; }
  catch { throw conflict(); }
  if (!sameDevice(prior, config)) throw conflict();
  return '本机已存在相同的企业乙设备配置。';
}

function publish(config, verify) {
  verify();
  if (info(filename)) return existing(config);
  const temporary = '.orgbravo-import-' + randomUUID();
  const fd = openSync(temporary, 'wx', 0o600);
  let created;
  try {
    created = fstatSync(fd, {bigint: true});
    writeFileSync(fd, JSON.stringify(config, null, 2) + '\n');
    fsyncSync(fd);
    const staged = readIssued(temporary);
    if (!sameNode(created, staged.original) || (staged.original.mode & 0o7777n) !== 0o600n ||
        !sameDevice(staged.config, config)) throw changed();
    verify();
    if (!sameFile(staged.original, info(temporary))) throw changed();
    try { linkSync(temporary, filename); }
    catch (error) {
      if (error.code === 'EEXIST') return existing(config);
      throw error;
    }
  } finally {
    try {
      if (sameNode(created, info(temporary))) unlinkSync(temporary);
    } finally { closeSync(fd); }
  }
  const installed = readIssued(filename);
  if (!sameNode(created, installed.original) || (installed.original.mode & 0o7777n) !== 0o600n ||
      !sameDevice(installed.config, config)) throw changed();
  return '已导入企业乙设备配置。';
}

function localConfig(bytes) {
  try { return parseServerJson(bytes); }
  catch { return null; }
}

function installed() {
  const {original, config} = readPrivate(filename, localConfig);
  const localCenter = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(config?.centerUrl) &&
    URL.canParse(config.centerUrl) ? config.centerUrl : null;
  return {original, config, localCenter};
}

function confirmation(before, after) {
  const stamp = file => [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size, file.mode].join('/');
  return createHash('sha256').update(stamp(before) + ':' + stamp(after)).digest('hex');
}

function replace(config, previous, verify) {
  const lock = '.orgbravo-settings.lock';
  const temporary = '.orgbravo-settings-' + randomUUID();
  verify();
  try { mkdirSync(lock, {mode: 0o700}); }
  catch { throw new ImportError('本机正在更新配置，请稍后重新核对。'); }
  let created;
  try {
    if (!sameFile(previous, info(filename))) throw changed();
    const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      created = fstatSync(fd, {bigint: true});
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const staged = readPrivate(temporary, content => content.equals(bytes));
    if (!staged.config || !sameNode(created, staged.original)) throw changed();
    verify();
    if (!sameFile(staged.original, info(temporary)) || !sameFile(previous, info(filename))) throw changed();
    renameSync(temporary, filename);
  } finally {
    if (created && sameNode(created, info(temporary))) unlinkSync(temporary);
    rmdirSync(lock);
  }
}

export function migrateInstalledDevice(expected) {
  const directory = process.cwd();
  if (active) throw changed();
  try {
    const destination = enterDestination();
    const {config, original} = installed();
    if (!config || !sameDevice(config, expected) || config.storageBinding !== expected.storageBinding) throw changed();
    const next = migrateStorage(config);
    if (next === config) return;
    const before = centerConnection(config.centerUrl, config.token);
    const after = centerConnection(next.centerUrl, next.token, next.storageBinding);
    if (!Object.keys(after.storageKeys).every(key => after.storageKeys[key] === deviceScope(before, key))) throw changed();
    replace(next, original, () => checkParents(destination));
  } finally { process.chdir(directory); }
}

export async function verifyDevice({centerUrl, token}) {
  const {centerState} = await import('../src/orgbravo/client-center.mjs');
  const {createCenterClock} = await import('../src/orgbravo/center-time.mjs');
  try {
    const connection = centerConnection(centerUrl, token);
    connection.clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
    const state = await centerState(connection, AbortSignal.timeout(10_000), 'summary');
    if (state.demo || !isAccountList(state.accounts.map(row => row.accountId)) ||
        state.accounts.some(row => row.company !== undefined && row.company !== 'orgbravo')) throw new Error();
    return {accounts: state.accounts.length};
  } catch (error) {
    const reason = error.status === 401 || error.status === 403 ? '中心拒绝了新设备授权。' : '中心只读验证失败，请核对中心地址和网络。';
    throw new ImportError(reason + '已保留原配置。', {cause: error});
  }
}

async function renew(path, code) {
  const parents = ancestors(dirname(path));
  const destination = enterDestination();
  const prior = installed();
  const {config, original} = readPrivate(path, bytes => decode(bytes, prior.localCenter));
  const previous = prior.config;
  const next = {...config};
  const origin = typeof previous?.centerUrl === 'string' && URL.parse(previous.centerUrl)?.origin;
  if (origin && origin !== new URL(config.centerUrl).origin) {
    throw new ImportError('新授权的中心地址与本机记录不同，已保留原配置。');
  }
  const keepBinding = previous?.token === config.token && previous.storageBinding !== undefined;
  let repair = false;
  try {
    if (!centerConnection(previous?.centerUrl, previous?.token, previous?.storageBinding)) repair = true;
  } catch {
    if (keepBinding) throw new ImportError('本机设备数据绑定校验失败，已保留原配置。');
    repair = true;
  }
  if (keepBinding) next.storageBinding = previous.storageBinding;
  for (const key of ['port', 'gptSource', 'profileId']) {
    if (!Object.hasOwn(previous ?? {}, key)) continue;
    try {
      next[key] = key === 'port' ? listenPort(previous.port) : clientOptions({[key]: previous[key]})[key];
    } catch { repair = true; }
  }
  const challenge = confirmation(prior.original, original);
  if (!repair && sameDevice(previous, config) && code === undefined) return {state: 'unchanged'};
  if (code === undefined) return {state: 'confirm', action: repair ? 'repair' : 'renew', challenge};
  if (code !== challenge) throw changed();
  function verify() {
    checkParents(destination);
    checkParents(parents);
    if (!sameFile(original, info(path)) || !sameFile(prior.original, info(filename))) throw changed();
  }
  verify();
  await verifyDevice(config);
  replace(next, prior.original, verify);
  return {state: 'renewed'};
}

async function settings(flag, value) {
  const destination = enterDestination();
  const {original, config} = installed();
  if (!readClientConfig(filename).token) throw conflict();
  if (flag === '--personal-gpt') config.gptSource = 'local';
  else {
    const profileId = flag === '--unbind-profile' ? null : value;
    try { config.profileId = clientOptions({profileId}).profileId; }
    catch { throw new ImportError('浏览器档案编号无效，请核对后重试。'); }
  }
  replace(config, original, () => checkParents(destination));
  return {state: 'configured'};
}

async function execute(args) {
  const [flag, path, confirm, code] = args;
  if (flag === '--renew' && absolute(path) && (args.length === 2 ||
      args.length === 4 && confirm === '--confirm' && /^[a-f0-9]{64}$/u.test(code))) {
    return renew(path, code);
  }
  if (args.length === 2 && flag === '--bind-profile' ||
      args.length === 1 && ['--unbind-profile', '--personal-gpt'].includes(flag)) {
    return settings(flag, path);
  }
  if (args.length !== 2 || flag !== '--config' || !absolute(path)) {
    throw new ImportError('请使用 --config 指定配置文件的绝对路径，或使用 --help 查看用法。');
  }
  const parents = ancestors(dirname(path));
  const {config, original} = readIssued(path);
  const destination = enterDestination();
  const message = publish(config, () => {
    checkParents(destination);
    checkParents(parents);
    if (!sameFile(original, info(path))) throw changed();
  });
  checkParents(destination);
  return {state: 'imported', message};
}

let active = false;
export async function deviceCommand(args) {
  if (active) throw changed();
  const directory = process.cwd();
  active = true;
  try { return await execute(args); }
  finally {
    active = false;
    process.chdir(directory);
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const result = await deviceCommand(args);
  if (result.state === 'imported') return console.log(result.message + '请双击“打开投放看板.command”。');
  if (result.state === 'configured') {
    const flag = args[0];
    return console.log(flag === '--personal-gpt' ? '已选择个人登录。请重新打开工作台，点击“连接 GPT”。' :
      '已保存浏览器档案设置。请重新打开工作台。');
  }
  if (result.state === 'confirm') {
    const action = result.action === 'repair' ? '修复损坏的配置' : '替换现有设备授权';
    return console.log('即将' + action + '。核对后在原命令末尾追加 --confirm ' + result.challenge);
  }
  if (result.state === 'unchanged') return console.log('本机已存在相同的企业乙设备配置。');
  return console.log('中心只读验证通过，已更新设备配置。请重新打开工作台。');
}

if (import.meta.main) {
  process.umask(0o077);
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof ImportError ? error.message : '导入失败，请检查设备配置文件和本机目录权限。');
    process.exitCode = 1;
  }
}
