import {randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {createPrivateFile} from '../src/personal/storage.mjs';
import {privateDirectory} from '../src/runtime/private-db.mjs';
import {clientRoot, inspectClient, isBrowserProfile, isIssuedToken, productionCenter, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {hasFields, parseServerJson} from '../src/orgalpha/client-validation.mjs';

class DeviceError extends Error {}

const info = path => lstatSync(path, {throwIfNoEntry: false, bigint: true});
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs && a.size === b.size && b.nlink === 1n;
const invalid = () => new DeviceError('请选择企业甲管理员为本机签发的原始 client.json 文件。');
const changed = () => new DeviceError('配置文件已变化，请重新核对。');

function readJson(path, original) {
  if (!original?.isFile() || original.nlink !== 1n || original.size > 16 * 1024) throw invalid();
  const bytes = Buffer.alloc(Number(original.size) + 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(original, fstatSync(fd, {bigint: true}))) throw changed();
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== Number(original.size) || !sameFile(original, fstatSync(fd, {bigint: true})) ||
        !sameFile(original, info(path))) throw changed();
    try { return parseServerJson(bytes.subarray(0, offset)); }
    catch { throw invalid(); }
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

function readIssued(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
  const issued = readJson(path, info(path));
  if (!hasFields(issued, ['centerUrl', 'token'], []) || issued.centerUrl !== productionCenter ||
      !isIssuedToken(issued.token)) throw invalid();
  return issued;
}

function publish(filename, next, previous) {
  const temp = filename + '.' + randomUUID();
  const fd = process.platform === 'win32' ? createPrivateFile(temp) : openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const staged = readClientConfig(temp);
    if (staged.gptSource !== 'local' || staged.token !== next.token || staged.centerUrl !== next.centerUrl ||
        staged.profileId !== (next.profileId ?? null)) throw changed();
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
  const bind = flag === '--bind-profile' && args.length === 2;
  if (!install && !bind && !(args.length === 1 && ['--personal-gpt', '--unbind-profile'].includes(flag))) throw invalid();
  if (bind && !isBrowserProfile(value)) throw new DeviceError('企业甲浏览器档案编号无效。');
  try {
    const issued = install ? readIssued(value) : null;
    const directory = clientRoot();
    const filename = join(directory, 'client.json');
    const previous = info(filename);
    const current = readClientConfig();
    if (!install) {
      if (!previous || !current.token) throw new DeviceError('请先导入本机的企业甲设备配置。');
      const next = {...readJson(filename, previous), gptSource: 'local'};
      if (bind) next.profileId = value;
      if (flag === '--unbind-profile') delete next.profileId;
      if (current.gptSource !== next.gptSource || current.profileId !== (next.profileId ?? null)) {
        if (await inspectClient({...current, gptSource: 'local'})) throw new DeviceError('请先退出企业甲工作台再更改设置。');
        if (!privateDirectory(directory)) throw changed();
        publish(filename, next, previous);
      }
      return {state: 'configured'};
    }
    if (previous) {
      if (current.centerUrl === issued.centerUrl && current.token === issued.token) return {state: 'unchanged'};
      throw new DeviceError('本机已有其他设备配置，已保留原配置。');
    }
    privateDirectory(directory, {create: true});
    publish(filename, {...issued, gptSource: 'local'}, null);
    return {state: 'imported', message: '已导入企业甲设备配置。'};
  } catch (error) {
    if (error instanceof DeviceError) throw error;
    throw new DeviceError('无法更新企业甲设备配置，请检查所选文件和本机目录权限。');
  }
}
