import {spawnSync} from 'node:child_process';
import {closeSync, constants, fstatSync, lstatSync, openSync} from 'node:fs';
import {resolve} from 'node:path';

const launcher = resolve(import.meta.dirname, '../../../企业甲投放工作台.exe');
const unsafe = () => new Error('个人连接数据必须由当前系统用户独占，请检查目录和文件权限');

function checkWindows(path, kind) {
  const result = spawnSync(launcher, ['--private-storage', kind, resolve(path)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024, timeout: 60000
  });
  if (result.error || result.status !== 0 || result.stdout !== 'private') throw unsafe();
}

export function privateDirectory(directory) {
  checkWindows(directory, 'directory');
  if (!lstatSync(directory).isDirectory()) throw unsafe();
  return directory;
}

function openChecked(filename, readOnly) {
  const file = lstatSync(filename, {bigint: true});
  if (!file.isFile() || file.nlink !== 1n) throw unsafe();
  const fd = openSync(filename, readOnly ? constants.O_RDONLY : constants.O_RDWR);
  try {
    checkWindows(filename, 'file');
    const opened = fstatSync(fd, {bigint: true});
    const current = lstatSync(filename, {bigint: true});
    for (const entry of [opened, current]) {
      if (!entry.isFile() || entry.nlink !== 1n || entry.dev !== file.dev || entry.ino !== file.ino) throw unsafe();
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function createPrivateFile(filename) {
  checkWindows(filename, 'new-file');
  return openChecked(filename, false);
}

export function privateFile(filename, {readOnly = false} = {}) {
  const create = !readOnly && !lstatSync(filename, {throwIfNoEntry: false});
  closeSync(create ? createPrivateFile(filename) : openChecked(filename, readOnly));
  return filename;
}
