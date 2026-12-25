import {chmodSync,lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {privateDirectory, windowsPrivateFile} from '../runtime/private-db.mjs';

const windows = process.platform === 'win32';

export function acquireSqliteOwner(path, invalidFile) {
  // On POSIX, let SQLite manage all opens of the lock file. Closing an
  // unrelated file descriptor could drop a lock already held by this process.
  const file=lstatSync(path,{throwIfNoEntry:false});
  if (windows) windowsPrivateFile(path);
  else if (file && (!file.isFile() || file.uid!==process.getuid() || file.nlink!==1)) {
    throw new Error(invalidFile);
  }

  let owner;
  try {
    owner=new DatabaseSync(path,{timeout:0});
    if (!windows && (!file || (file.mode & 0o077))) chmodSync(path,0o600);
    owner.exec('BEGIN IMMEDIATE');
  } catch (error) {
    owner?.close();
    throw error;
  }

  return ()=>{
    if (!owner) return;
    // Closing rolls back the transaction and keeps the inode for future owners.
    owner.close();
    owner=undefined;
  };
}

export function acquireDashboardOwner(directory) {
  directory=resolve(directory);
  if (windows) privateDirectory(directory,{create:true});
  else mkdirSync(directory,{recursive:true,mode:0o700});
  const root=realpathSync(directory);
  if (!windows && !privateDirectory(root)) throw new Error('请为看板选择仅当前用户可访问的数据目录');
  try {
    return acquireSqliteOwner(join(root,'dashboard-owner.sqlite3'), '看板进程锁必须是当前用户独占的普通文件');
  } catch (error) {
    if ((error.errcode & 0xff)===5) throw new Error('该数据目录已有看板进程运行',{cause:error});
    throw error;
  }
}
