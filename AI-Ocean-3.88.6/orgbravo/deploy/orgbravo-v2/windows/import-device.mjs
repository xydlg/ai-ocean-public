import {randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {createRequire} from 'node:module';
import {isAbsolute, join} from 'node:path';
import {isPrivateFile, privateDirectory} from '../src/runtime/private-db.mjs';
import {clientOptions, inspectClient, productionCenter, readClientConfig} from '../src/orgbravo/client-config.mjs';
import {hasFields, parseServerJson} from '../src/orgbravo/client-validation.mjs';

class DeviceError extends Error {}

const reserveWindowsFile = process.platform === 'win32' ? createRequire(import.meta.url)('../src/personal/storage.mjs').reserveWindowsFile : null;
const info = path => lstatSync(path, {throwIfNoEntry: false, bigint: true});
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs && a.size === b.size && b.nlink === 1n;
const invalid = () => new DeviceError('请选择管理员为本机签发的原始 client.json 文件。');
const changed = () => new DeviceError('配置文件已变化，请重新核对。');

function readJson(path, original) {
  const limit = 16 * 1024;
  if (!original?.isFile() || original.nlink !== 1n || original.size > limit) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(original, fstatSync(fd, {bigint: true}))) throw changed();
    const bytes = Buffer.alloc(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw changed();
      offset += count;
    }
    if (!sameFile(original, info(path))) throw changed();
    try { return parseServerJson(bytes); }
    catch { throw invalid(); }
  } finally { closeSync(fd); }
}

function readIssued(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
  const issued = readJson(path, info(path));
  if (!hasFields(issued, ['centerUrl', 'token'], []) || issued.centerUrl !== productionCenter ||
      typeof issued.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(issued.token) ||
      Buffer.from(issued.token, 'base64url').toString('base64url') !== issued.token) throw invalid();
  return issued;
}

function publish(filename, next, previous) {
  const temp = filename + '.' + randomUUID();
  reserveWindowsFile?.(temp);
  const fd = openSync(temp, reserveWindowsFile ? 'r+' : 'wx', 0o600);
  try {
    try {
      const file = fstatSync(fd);
      if (file.size !== 0 || !isPrivateFile(temp, file)) throw changed();
      writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const staged = readClientConfig(temp);
    const settings = clientOptions(next);
    if (staged.token !== next.token || staged.centerUrl !== next.centerUrl || staged.storageBinding !== next.storageBinding ||
        staged.gptSource !== settings.gptSource || staged.profileId !== settings.profileId ||
        next.port !== undefined && staged.port !== next.port) throw changed();
    if (previous) {
      if (!sameFile(previous, info(filename))) throw changed();
      renameSync(temp, filename);
    } else {
      linkSync(temp, filename);
    }
  } finally {
    if (info(temp)) unlinkSync(temp);
  }
}

export async function deviceCommand(args) {
  const [flag, value] = args;
  const install = flag === '--config' && args.length === 2;
  const personal = flag === '--personal-gpt' && args.length === 1;
  const bind = flag === '--bind-profile' && args.length === 2;
  const unbind = flag === '--unbind-profile' && args.length === 1;
  if (!install && !personal && !bind && !unbind) {
    if (flag !== '--bind-profile' && flag !== '--unbind-profile') throw invalid();
    throw new DeviceError('请使用 --bind-profile 加本机档案编号绑定，或使用 --unbind-profile 解除绑定。');
  }
  if (bind) {
    try { clientOptions({profileId: value ?? ''}); }
    catch { throw new DeviceError('企业乙浏览器档案编号无效，请核对后重试。'); }
  }
  try {
    const issued = install ? readIssued(value) : null;
    const directory = join(homedir(), '.local', 'share', 'ai-ocean-public', '2.0');
    const filename = join(directory, 'client.json');
    const exists = privateDirectory(directory, {create: install});
    const previous = exists && info(filename);
    if (install && !previous) {
      publish(filename, {...issued, gptSource: 'local'}, null);
      return {state: 'imported', message: '已导入企业乙设备配置。'};
    }
    if (!previous) throw new DeviceError('请先导入本机的企业乙设备配置。');
    const current = readClientConfig(filename);
    if (install) {
      if (current.centerUrl === issued.centerUrl && current.token === issued.token) return {state: 'unchanged'};
      throw new DeviceError('本机已有其他设备配置，已保留原配置。');
    }
    const unchanged = personal ? current.gptSource === 'local' : current.profileId === (bind ? value : null);
    if (unchanged) return {state: 'configured'};
    if (await inspectClient({...current, gptSource: 'local'}) ||
        current.gptSource !== 'local' && await inspectClient(current)) {
      throw new DeviceError('请先退出企业乙工作台，再更改本机设置。');
    }
    if (!privateDirectory(directory)) throw changed();
    const next = readJson(filename, previous);
    if (personal) next.gptSource = 'local';
    if (bind) next.profileId = value;
    if (unbind) delete next.profileId;
    publish(filename, next, previous);
    return {state: 'configured'};
  } catch (error) {
    if (error instanceof DeviceError) throw error;
    throw new DeviceError('无法更新企业乙设备配置，请检查所选文件和本机目录权限。');
  }
}
