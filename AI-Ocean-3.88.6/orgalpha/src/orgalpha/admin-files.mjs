import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link, lstat, open, realpath, unlink} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {isPrivatePath, parseServerJson, readServerConfig} from './server-config.mjs';

const configLimit = 512 * 1024;

export class AdminError extends Error {}

function sameFile(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.ctimeNs === second.ctimeNs;
}

async function checkInputs(inputs) {
  for (const [path, initial] of inputs) {
    if (!sameFile(initial, await lstat(path, {bigint: true}))) {
      throw new AdminError('校验期间输入文件已变化，请重新核对。');
    }
  }
}

export async function readPrivate(path, limit, inputs) {
  if (!isPrivatePath(path) || await realpath(path) !== path) throw new AdminError('请使用无符号链接的绝对路径。');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({bigint: true});
    if (!info.isFile() || info.nlink !== 1n || ![0n, BigInt(process.getuid())].includes(info.uid) ||
        ![0o400n, 0o600n].includes(info.mode & 0o7777n) || info.size < 1n || info.size > limit) {
      throw new AdminError('请检查输入文件的属主、大小、硬链接及 0400 或 0600 权限。');
    }
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let total = 0;
    while (total < bytes.length) {
      const {bytesRead} = await file.read(bytes, total, bytes.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== Number(info.size) || !sameFile(info, await file.stat({bigint: true}))) {
      throw new AdminError('读取期间输入文件已变化，请重新核对。');
    }
    inputs.set(path, info);
    try {
      return parseServerJson(bytes.subarray(0, total));
    } catch {
      throw new AdminError('输入文件须为有效的 UTF-8 JSON，字段不得重复。');
    } finally {
      bytes.fill(0);
    }
  } finally {
    await file.close();
  }
}

export async function publish(path, contents, inputs, candidate, verify) {
  if (!isPrivatePath(path)) throw new AdminError('输出文件须使用规范的绝对路径。');
  const directory = dirname(path);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700 ||
      await realpath(directory) !== directory) {
    throw new AdminError('输出目录须归当前用户所有，权限为 0700，路径不得含符号链接。');
  }
  const temporary = join(directory, '.orgalpha-admin-' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    if (candidate) await readServerConfig(temporary);
    await checkInputs(inputs);
    verify?.();
    // 同目录硬链接仅能创建新名称，避免并发发布覆盖已有文件。
    await link(temporary, path);
  } catch (error) {
    if (error.code === 'EEXIST') throw new AdminError('输出路径已存在，请指定新文件。');
    throw error;
  } finally {
    await unlink(temporary);
  }
}

export async function requirePrivateParent(path) {
  if (!isPrivatePath(path)) throw new AdminError('请使用无符号链接的绝对路径。');
  const directory = dirname(path);
  const info = await lstat(directory);
  if (!info.isDirectory() || ![0, process.getuid()].includes(info.uid) || (info.mode & 0o077) ||
      await realpath(directory) !== directory) {
    throw new AdminError('输入文件须存放在仅属主可访问的私有目录。');
  }
}

export async function readConfig(configPath, inputs) {
  const config = await readPrivate(configPath, configLimit, inputs);
  try {
    await readServerConfig(configPath);
  } catch {
    throw new AdminError('现有配置未通过企业甲中心校验。');
  }
  return config;
}

export async function writeCandidate(config, output, inputs, verify) {
  const contents = JSON.stringify(config) + '\n';
  if (Buffer.byteLength(contents) > configLimit) throw new AdminError('候选配置超过企业甲中心 512 KiB 上限。');
  if (output === null) {
    await checkInputs(inputs);
    verify?.();
    return;
  }
  if (output === config.orderTokenFile) throw new AdminError('输出路径与中心其他文件冲突。');
  await publish(output, contents, inputs, true, verify);
}
