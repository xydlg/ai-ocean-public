import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const changes = [
  ['src/orgalpha/client-workspace.mjs', [
    ['async function browserAvailable(signal)', 'export async function browserExecutable(signal)'],
    ["join(directory, 'ego-browser')", "join(directory, 'ego-browser.exe')"],
    ['await access(file, constants.X_OK);\n      return true;', 'await access(file, constants.X_OK);\n      return file;'],
    ['[browserAvailable(signal),', '[browserExecutable(signal),'],
    ['browserAvailable: available,', 'browserAvailable: Boolean(available),'],
  ]],
  ['src/orgalpha/desktop-browser.mjs', [
    ["import {spawn} from 'node:child_process';", `import {spawn} from 'node:child_process';
import {browserExecutable} from './client-workspace.mjs';`],
    ['const diagnostics = new Map([', `const diagnostics = new Map([
  ['命令缺失', '未检测到 ego-browser.exe，请安装并加入 PATH 后重启看板。'],`],
    ['function invoke(action, request, signal, recordChild) {', `async function invoke(action, request, signal, recordChild) {
  const executable = await browserExecutable(signal);
  if (!executable) throw new BrowserFailure('命令缺失');`],
    ["'LOGNAME', 'CODEX_HOME']", `'LOGNAME',
    'SystemRoot', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)']`],
    ["if (process.platform !== 'win32') env.CODEX_HOME =", "env.CODEX_HOME ="],
    ["spawn('ego-browser', ['nodejs'], {detached: true,", "spawn(executable, ['nodejs'], {windowsHide: true,"],
    [`try { process.kill(-child.pid, 'SIGKILL'); }
      catch (cause) { if (cause.code !== 'ESRCH') child.kill('SIGKILL'); }`, "child.kill('SIGKILL');"],
  ]],
  ['support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs', [
    ["const standalone = () => process.env.AI_OCEAN_STANDALONE === '1';",
      "const standalone = () => process.platform === 'win32' || process.env.AI_OCEAN_STANDALONE === '1';"],
    [`  if (standalone() && !process.env.CODEX_HOME) throw new Error('缺少独立软件的工作区目录。');
  const config = process.env.CODEX_HOME || join(homedir(), '.codex');
  const directory = resolve(config, 'oceanengine-ad-monitor-public', 'ego-spaces');`,
    `  const {clientRoot} = await import('../../../src/orgalpha/client-config.mjs');
  const directory = join(clientRoot(), 'orgalpha-client', 'orgalpha-browser', 'ego-spaces');`],
  ]],
];

export async function adaptBrowser(root) {
  const files = [];
  for (const [name, edits] of changes) {
    const path = join(root, name);
    let source = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
    for (const [from, to] of edits) {
      const start = source.indexOf(from);
      if (start < 0 || start !== source.lastIndexOf(from)) {
        throw new Error('Windows 浏览器适配与源文件不匹配，请检查 ' + name + ' 中的 ' + from.split('\n')[0]);
      }
      source = source.replace(from, to);
    }
    files.push([path, source]);
  }
  for (const [path, source] of files) await writeFile(path, source);
}
