import manifest from '../tools/inputs.json' with {type:'json'};
import {isUtf8} from 'node:buffer';
import {constants} from 'node:fs';
import {lstat, mkdir, open, realpath, rmdir, unlink} from 'node:fs/promises';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const directoryMode = 0o700;
const fileMode = 0o600;
const maxSourceBytes = 2 * 1024 * 1024;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;
const credential = /\b(?:access_?token|refresh_?token|token(?:Hash)?|client_?secret|password|api_?key|authorization)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/iu;
const localModule = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|\bnew URL\(\s*)["'](\.{1,2}\/[^"'\s]+\.m?js)["']/gu;

const desktopSources = manifest.Desktop;
const importedModule = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"?]+)['"]/gu;

const validationSources = [
  'src/orgalpha/server-config.mjs',
  'src/orgalpha/ocean-data.mjs',
  'src/orgalpha/spi-protocol.mjs',
  'src/observation/api-daily.mjs',
];

function desktopContent(path, bytes) {
  if (!/\.m?js$/u.test(path)) return bytes;
  return Buffer.from(bytes.toString().replaceAll(/from '(\.\/|\.\.\/src\/orgalpha\/)(?:server-config|ocean-data)\.mjs'/gu,
    "from '$1client-validation.mjs'"));
}

function collectDesktopImports(names, path, bytes) {
  if (!/\.m?js$/u.test(path)) return;
  for (const [, specifier] of bytes.toString().matchAll(importedModule)) {
    const dependency = join(dirname(path), specifier).replaceAll(sep, '/');
    if (names.has(dependency)) continue;
    if (!/^(?:src|support)\/.+\.m?js$/u.test(dependency) || manifest.Center.includes(dependency) ||
        validationSources.includes(dependency)) {
      throw new Error('Desktop 引用了未允许的模块，请检查 ' + path + ' → ' + dependency);
    }
    names.add(dependency);
  }
}

function checkScope(path, text) {
  const type = path.endsWith('.example') ? '部署样例' : '分发源文件';
  let source = path === 'deploy/orgalpha-v2/ai-ocean-orgalpha-v2.service'
    ? text.replace(/^(InaccessiblePaths=.*) -\/run\/oe-delivery-orgalpha\.sock$/mu, '$1') : text;
  if (/企业乙|orgbravo/iu.test(source)) throw new Error(type + '包含其他企业标识，请检查 ' + path);
  if (path === 'src/orgalpha/spi-protocol.mjs') {
    const declaration = /^export const orgalphaAppId = '9000000000000101';$/mu;
    if (!declaration.test(source)) throw new Error(type + '中的企业甲应用编号未经核实，请检查 ' + path);
    source = source.replace(declaration, '');
  }
  for (const [id] of source.matchAll(/\b[1-9]\d{14,31}\b/gu)) {
    if (id === '9007199254740991' || id === '9223372036854775807') continue;
    if (path === 'scripts/orgalpha-demo-data.mjs' && /^99910[1-4]0{11}[1-3]$/u.test(id)) continue;
    throw new Error(type + '含未核实的长编号，请检查 ' + path);
  }
}

export async function readSources(additional, prepare) {
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const paths = new Set(desktopSources);
  const sources = new Map();
  async function load(path) {
    if (sources.has(path)) return;
    if (resolve(root, path) !== root + sep + path.replaceAll('/', sep) || path.includes('\\')) {
      throw new Error('发布文件路径无效');
    }
    const bytes = await readSource(root, path);
    const text = bytes.toString();
    if (!isUtf8(bytes) || bytes.includes(0) || privateKey.test(text) || credential.test(text)) {
      throw new Error('分发源文件含二进制内容或疑似凭据，请检查 ' + path);
    }
    sources.set(path, bytes);
  }
  for (const path of paths) {
    await load(path);
    collectDesktopImports(paths, path, desktopContent(path, sources.get(path)));
  }
  for (const path of [...validationSources, ...additional]) await load(path);
  prepare?.(sources);
  for (const [path, bytes] of sources) {
    const text = bytes.toString();
    checkScope(path, text);
    if (!path.startsWith('src/orgalpha/') && !path.startsWith('scripts/orgalpha-')) continue;
    for (const [, specifier] of text.matchAll(localModule)) {
      if (!sources.has(join(dirname(path), specifier).replaceAll(sep, '/'))) throw new Error('分发源文件引用了清单外的模块，请检查 ' + path);
    }
  }
  return sources;
}

export async function desktopFiles(sources) {
  const files = [];
  const names = new Set(desktopSources);
  for (const name of names) {
    const bytes = desktopContent(name, sources.get(name));
    collectDesktopImports(names, name, bytes);
    files.push([name, bytes]);
  }
  return files;
}

async function readSource(root, relative) {
  const filename = join(root, relative);
  let file;
  try {
    if (await realpath(filename) !== filename) throw new Error();
    const expected = await lstat(filename);
    if (!expected.isFile() || expected.nlink !== 1) throw new Error();
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.dev !== expected.dev || before.ino !== expected.ino || before.nlink !== 1 ||
        before.size === 0 || before.size > maxSourceBytes) throw new Error();
    const buffer = Buffer.alloc(before.size + 1);
    const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    if (bytesRead !== before.size || after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error();
    return buffer.subarray(0, bytesRead);
  } catch {
    throw new Error(`无法读取分发源文件 ${relative}。请检查文件、符号链接和大小。`);
  } finally {
    await file?.close();
  }
}

function packageDirectories(files) {
  const directories = new Set();
  for (const [filename] of files) {
    for (let parent = dirname(filename); parent !== '.'; parent = dirname(parent)) directories.add(parent);
  }
  return [...directories].sort();
}

export async function writeRelease(path, files) {
  const output = resolve(path);
  let directory;
  try {
    directory = join(await realpath(dirname(output)), basename(output));
    await mkdir(directory, {mode: directoryMode});
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('输出路径已存在，请指定新目录。', {cause: error});
    throw new Error('无法新建输出目录，请检查父目录和写入权限。', {cause: error});
  }
  const cleanup = [() => rmdir(directory)];
  try {
    for (const relative of packageDirectories(files)) {
      const subdirectory = join(directory, relative);
      await mkdir(subdirectory, {mode: directoryMode});
      cleanup.push(() => rmdir(subdirectory));
    }
    for (const [relative, contents] of files) {
      const filename = join(directory, relative);
      const file = await open(filename, 'wx', relative.endsWith('.command') ? directoryMode : fileMode);
      cleanup.push(() => unlink(filename));
      try {
        await file.writeFile(contents);
      } finally {
        await file.close();
      }
    }
  } catch {
    let cleaned = true;
    for (const remove of cleanup.reverse()) {
      try { await remove(); }
      catch { cleaned = false; }
    }
    throw new Error(cleaned ? '写入分发文件失败，本次输出已清理。' : '写入分发文件失败，输出目录有文件未能清理。');
  }
}

