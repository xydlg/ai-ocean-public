import {execFile} from 'node:child_process';
import {createHash, createPublicKey, verify} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, readdir, realpath, unlink, writeFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {promisify} from 'node:util';
import {checkUpgrade} from './orgbravo-upgrade.mjs';

export const application = '企业乙投放工作台 2.1.app';
export const target = 'orgbravo-2.1-macOS-arm64';
export const buildPattern = /^2\.[12345678]\.(?:0|[1-9]\d{0,3})$/u;
const channels = {
  '2.1': Object.freeze({application, target, manifest: 'latest.json'}),
  '2.2': Object.freeze({application: '企业乙投放工作台 2.2.app', target: 'orgbravo-2.2-macOS-arm64', manifest: 'latest-2.2.json'}),
  '2.3': Object.freeze({application: '企业乙投放工作台 2.3.app', target: 'orgbravo-2.3-macOS-arm64', manifest: 'latest-2.3.json'}),
  '2.4': Object.freeze({application: '企业乙投放工作台 2.4.app', target: 'orgbravo-2.4-macOS-arm64', manifest: 'latest-2.4.json'}),
  '2.5': Object.freeze({application: '企业乙投放工作台 2.5.app', target: 'orgbravo-2.5-macOS-arm64', manifest: 'latest-2.5.json'}),
  '2.6': Object.freeze({application: '企业乙投放工作台 2.6.app', target: 'orgbravo-2.6-macOS-arm64', manifest: 'latest-2.6.json'}),
  '2.7': Object.freeze({application: '企业乙投放工作台 2.7.app', target: 'orgbravo-2.7-macOS-arm64', manifest: 'latest-2.7.json'}),
  '2.8': Object.freeze({application: '企业乙投放工作台 2.8.app', target: 'orgbravo-2.8-macOS-arm64', manifest: 'latest-2.8.json'}),
};
export const maxManifest = 16 * 1024;
export const maxZip = 96 * 1024 * 1024;
const run = promisify(execFile);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const invalid = () => new Error('更新清单格式、有效期或签名验证失败。');
const damaged = () => new Error('更新包大小、摘要或目录结构验证失败。');

export function channelFor(build) {
  if (typeof build !== 'string' || !buildPattern.test(build)) throw invalid();
  return channels[build.slice(0, 3)];
}

export function verifyManifest(bytes, publicKey, now) {
  if (!(bytes instanceof Uint8Array) || bytes.length > maxManifest || !Number.isSafeInteger(now)) throw invalid();
  const raw = Buffer.from(bytes);
  const {target: platform, build, notes, sha256, zipSha256, size, publishedAt, signature} = JSON.parse(raw.toString('utf8'));
  const {target} = channelFor(build);
  if (platform !== target ||
      typeof notes !== 'string' || Buffer.byteLength(notes) > 512 || /[\p{C}\p{Zl}\p{Zp}]/u.test(notes) ||
      !digest(sha256) || !digest(zipSha256) || !Number.isSafeInteger(size) || size < 1 || size > maxZip ||
      !Number.isSafeInteger(publishedAt) || publishedAt > now + 300_000 || publishedAt < now - 365 * 86_400_000 ||
      typeof signature !== 'string') throw invalid();
  const manifest = {target, build, notes, sha256, zipSha256, size, publishedAt};
  const sig = Buffer.from(signature, 'base64');
  if (sig.length !== 64 || sig.toString('base64') !== signature ||
      !raw.equals(Buffer.from(JSON.stringify({...manifest, signature})))) throw invalid();
  const key = createPublicKey({key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der'});
  if (key.asymmetricKeyType !== 'ed25519' || key.export({type: 'spki', format: 'der'}).toString('base64') !== publicKey ||
      !verify(null, Buffer.from(JSON.stringify(manifest)), key, sig)) throw invalid();
  return Object.freeze(manifest);
}

function checkEntries(list, application) {
  const names = new Set();
  let total = 0;
  for (const line of list.trimEnd().split('\n')) {
    const row = /^([d-])\S+\s+\d+\s+\d+\s+\d+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+(.+)$/u.exec(line);
    if (!row) throw damaged();
    const [, type, size, path] = row;
    const name = path.replace(/\/$/u, '');
    const parts = name.split('/');
    total += Number(size);
    if (parts[0] !== application || parts.length > 17 || parts.some(part => !part || part.startsWith('.')) ||
        /[\\\p{C}\p{Zl}\p{Zp}]/u.test(path) || names.has(name) || names.size >= 2048 ||
        (type === 'd') !== path.endsWith('/') || Number(size) > 128 * 1024 * 1024 || total > 256 * 1024 * 1024) throw damaged();
    names.add(name);
  }
}

export async function unpackArchive(zip, directory, build, expected) {
  const {application} = channelFor(build);
  const folder = await lstat(directory);
  if (!isAbsolute(directory) || await realpath(directory) !== directory || !folder.isDirectory() ||
      folder.uid !== process.getuid() || folder.mode & 0o077 || (await readdir(directory)).length ||
      !isAbsolute(zip) || await realpath(zip) !== zip) throw damaged();
  const file = await open(zip, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const row = await file.stat();
    if (!row.isFile() || row.nlink !== 1 || row.size < 4 || row.size > maxZip ||
        expected && row.size !== expected.size) throw damaged();
    bytes = await file.readFile();
    if (bytes.length !== row.size || bytes.readUInt32LE(0) !== 0x04034b50) throw damaged();
  } finally { await file.close(); }
  const zipSha256 = createHash('sha256').update(bytes).digest('hex');
  if (expected && expected.zipSha256 !== zipSha256) throw damaged();
  const archive = join(directory, '.archive.zip');
  const options = {cwd: directory, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: {PATH: '/usr/bin:/bin', LC_ALL: 'en_US.UTF-8'}};
  await writeFile(archive, bytes, {flag: 'wx', mode: 0o600});
  try {
    const {stdout} = await run('/usr/bin/tar', ['-tvf', archive, '--numeric-owner'], options);
    checkEntries(stdout, application);
    await run('/usr/bin/tar', ['-xkf', archive, '--no-same-owner', '--no-acls'], options);
  } finally { await unlink(archive); }
  const entries = await readdir(directory);
  if (entries.length !== 1 || entries[0] !== application) throw damaged();
  return {candidate: join(directory, application), zipSha256, size: bytes.length};
}

export async function extractUpdate({current, zip, directory, manifest}) {
  if (!manifest || !digest(manifest.sha256)) throw invalid();
  const {candidate} = await unpackArchive(zip, directory, manifest.build, manifest);
  const result = checkUpgrade({current, candidate, sha256: manifest.sha256});
  if (result.available !== manifest.build) throw damaged();
  return candidate;
}
