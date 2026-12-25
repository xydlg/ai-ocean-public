import {DatabaseSync} from 'node:sqlite';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';

const windows = process.platform === 'win32';
const require = createRequire(import.meta.url);

function windowsDirectory(directory, create) {
  if (!lstatSync(directory, {throwIfNoEntry: false})) {
    if (!create) return false;
    const parent = dirname(directory);
    if (parent !== directory && !lstatSync(parent, {throwIfNoEntry: false})) windowsDirectory(parent, true);
  }
  require('../personal/storage.mjs').privateDirectory(directory);
  return true;
}

export function privateDirectory(directory,{create=false}={}) {
  if (windows) return windowsDirectory(resolve(directory), create);
  if (create) mkdirSync(directory,{recursive:true,mode:0o700});
  const dir=lstatSync(directory,{throwIfNoEntry:false});
  if (!dir) return false;
  if (!dir.isDirectory() || dir.uid!==process.getuid() || (dir.mode & 0o077)) {
    throw new Error('请为看板选择仅当前用户可访问的数据目录');
  }
  return true;
}

export function windowsPrivateFile(filename, options) {
  return require('../personal/storage.mjs').privateFile(filename, options);
}

export function isPrivateFile(filename, info, {singleLink = true} = {}) {
  if (!info.isFile() || ((windows || singleLink) && info.nlink !== 1)) return false;
  if (!windows) return info.uid === process.getuid() && !(info.mode & 0o077);
  // Windows is missing O_NOFOLLOW. Compare the opened object with the path
  // whose ACL and reparse-point status are checked by personal storage.
  const current = lstatSync(filename, {throwIfNoEntry: false});
  if (!current?.isFile() || current.dev !== info.dev || current.ino !== info.ino) return false;
  windowsPrivateFile(filename, {readOnly: true});
  return true;
}

export function openPrivateDb(directory,name,{readOnly=false}={}) {
  const path = join(directory, name);
  if (windows) {
    if (readOnly && !lstatSync(path, {throwIfNoEntry: false})) return null;
    if (!privateDirectory(dirname(path))) throw new Error('看板数据库目录不存在');
    windowsPrivateFile(path, {readOnly});
    return new DatabaseSync(path, {readOnly});
  }
  const access=readOnly ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT;
  let fd;
  try { fd=openSync(path,access | constants.O_NOFOLLOW | constants.O_NONBLOCK,0o600); }
  catch (error) {
    if (readOnly && error.code==='ENOENT') return null;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (!isPrivateFile(path, file)) {
      throw new Error('看板数据库必须是当前用户独占的普通文件');
    }
  } finally { closeSync(fd); }
  return new DatabaseSync(path,{readOnly});
}
