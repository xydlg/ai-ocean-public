import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import os from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';

const windows = process.platform === 'win32';
const unsafe = () => new Error('个人连接数据必须由当前系统用户独占，请检查目录和文件权限');
const invalid = () => new Error('本机设备会话无效，请重新获取邀请');

// Windows mode bits do not represent an ACL. Create directories with a protected,
// inheritable DACL from the start, and check existing objects without changing
// ownership or permissions. Only fixed PowerShell code runs, never any user input.
const aclScript = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:AI_OCEAN_STORAGE_PATH
$dir = $env:AI_OCEAN_STORAGE_KIND -eq 'directory'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [System.Security.Principal.SecurityIdentifier]
$full = [System.Security.AccessControl.FileSystemRights]::FullControl
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$reparse = [System.IO.FileAttributes]::ReparsePoint
for ($p = [System.IO.Directory]::GetParent($path); $null -ne $p; $p = $p.Parent) {
  if (!$p.Exists -or ($p.Attributes -band $reparse)) { exit 1 }
}
if ($dir) {
  $item = [System.IO.DirectoryInfo]::new($path)
  if (!$item.Exists) {
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, $full, $inherit, 'None', 'Allow'))
    $item.Create($acl)
  }
} else {
  $item = [System.IO.FileInfo]::new($path)
}
$item.Refresh()
if (!$item.Exists -or ($item.Attributes -band $reparse)) { exit 1 }
$acl = $item.GetAccessControl()
$rules = $acl.GetAccessRules($true, $true, $sidType)
if (!$acl.GetOwner($sidType).Equals($sid) -or $rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if (!$rule.IdentityReference.Equals($sid) -or $rule.AccessControlType -ne 'Allow' -or
    $rule.FileSystemRights -ne $full -or $rule.PropagationFlags -ne 'None') { exit 1 }
if ($dir -and (!$acl.AreAccessRulesProtected -or $rule.InheritanceFlags -ne $inherit)) { exit 1 }
[Console]::Write('private')
exit 0
`;

function checkWindows(path, kind) {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/iu.test(root) || !/^[a-z]:\\/iu.test(resolve(path))) throw unsafe();
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(aclScript, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024, timeout: 10_000,
    env: {...process.env, AI_OCEAN_STORAGE_PATH: resolve(path), AI_OCEAN_STORAGE_KIND: kind}
  });
  if (result.error || result.status !== 0 || result.stdout !== 'private') throw unsafe();
}

function checkOwner(info) {
  if (!windows && (info.uid !== process.getuid() || info.mode & 0o077)) throw unsafe();
}

export function privateDirectory(directory) {
  if (windows) checkWindows(directory, 'directory');
  else mkdirSync(directory, {recursive: true, mode: 0o700});
  const info = lstatSync(directory);
  if (!info.isDirectory()) throw unsafe();
  checkOwner(info);
  return directory;
}

export function personalDirectory() {
  // userInfo reads the OS account record. homedir() also accepts HOME/USERPROFILE.
  const home = os.userInfo().homedir;
  if (!home || !isAbsolute(home)) throw unsafe();
  return privateDirectory(join(home, '.ai-ocean-public-personal'));
}

function openPrivate(filename, flags) {
  const existing = lstatSync(filename, {throwIfNoEntry: false});
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw unsafe();
  const fd = openSync(filename, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw unsafe();
    if (windows) checkWindows(filename, 'file');
    else checkOwner(info);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Called inside a checked private directory, before opening a SQLite database.
export function privateFile(filename, {readOnly = false} = {}) {
  closeSync(openPrivate(filename, readOnly ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT));
  return filename;
}

function sessionData(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      typeof value.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.id) ||
      typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.token) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) throw invalid();
  return {id: value.id, token: value.token, expiresAt: value.expiresAt};
}

const sessionPath = directory => join(directory, 'device-session.json');

export function loadSession(directory) {
  const path = sessionPath(privateDirectory(directory));
  let fd;
  try { fd = openPrivate(path, constants.O_RDONLY); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    if (fstatSync(fd).size > 512) throw invalid();
    return sessionData(JSON.parse(readFileSync(fd, 'utf8')));
  } catch { throw invalid(); }
  finally { closeSync(fd); }
}

export function saveSession(directory, session) {
  const body = JSON.stringify(sessionData(session));
  const path = sessionPath(privateDirectory(directory));
  if (lstatSync(path, {throwIfNoEntry: false})) closeSync(openPrivate(path, constants.O_RDONLY));
  const temp = path + '.' + randomUUID();
  const fd = openPrivate(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

// Compare and remove under the client's per-invitation process lock.
export function clearSession(directory, expectedToken) {
  const session = loadSession(directory);
  if (!session || session.token !== expectedToken) return false;
  unlinkSync(sessionPath(directory));
  return true;
}
