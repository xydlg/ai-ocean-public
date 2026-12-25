import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, statfs, writeFile} from 'node:fs/promises';
import {get} from 'node:https';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {privateDirectory} from '../src/runtime/private-db.mjs';
import {centerConnection, centerRequestBase, clientBuild, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {buildPattern, channelFor, extractUpdate, maxManifest, publicKeyModule, verifyManifest} from './orgalpha-update-package.mjs';
import {updatePublicKey} from './orgalpha-update-key.mjs';
import {applyUpgrade, buildOrder, canReplaceApplication, checkUpgrade} from './orgalpha-upgrade.mjs';

const checkInterval = 30 * 60_000;
const retryInterval = 3 * 60_000;
const run = promisify(execFile);
const privateOptions = {flag: 'wx', mode: 0o600, flush: true};
const invalid = () => new Error('在线更新未通过核验。');
const verify = bytes => verifyManifest(bytes, updatePublicKey, Date.now());
const newer = (build, current) => channelFor(build) === channelFor(current) && buildOrder(build) > buildOrder(current);

async function directoryFor(home) {
  const root = join(home, '.local/share/ai-ocean-public/orgalpha/2.0');
  if (await realpath(root) !== root || !privateDirectory(root)) throw invalid();
  const cache = join(root, 'mac-updates');
  privateDirectory(cache, {create: true});
  return cache;
}

async function localFile(path, limit) {
  const row = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!row) return null;
  if (!row.isFile() || row.size > limit || row.nlink !== 1 || row.uid !== process.getuid() || row.mode & 0o077) throw invalid();
  return readFile(path, {flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK});
}

async function save(cache, name, bytes) {
  const temp = await mkdtemp(join(cache, '.save-'));
  try {
    const path = join(temp, name);
    await writeFile(path, bytes, privateOptions);
    await rename(path, join(cache, name));
  } finally { await rm(temp, {recursive: true, force: true}); }
}

export async function skipBuild(home, build) {
  if (buildPattern.test(build)) await save(await directoryFor(home), 'skipped', build);
}

async function download(connection, filename, type, limit, timeout) {
  const url = new URL('/orgalpha/mac/' + filename, centerRequestBase(connection));
  if (url.protocol !== 'https:') throw invalid();
  const signal = AbortSignal.timeout(timeout);
  const response = await new Promise((resolve, reject) => {
    get(url, {signal, agent: false, rejectUnauthorized: true,
      headers: {Authorization: 'Bearer ' + connection.token, Accept: type, 'Accept-Encoding': 'identity'}},
      resolve).once('error', reject);
  });
  try {
    const headers = response.headers;
    const size = Number(headers['content-length']);
    if (response.statusCode !== 200 || headers.location || headers['content-encoding'] || headers['content-range'] ||
        response.headersDistinct['content-type']?.length !== 1 || headers['content-type'].split(';')[0] !== type ||
        !Number.isSafeInteger(size) || size < 1 || size > limit) throw invalid();
    const chunks = [];
    let length = 0;
    for await (const part of response) {
      length += part.length;
      if (length > size) throw invalid();
      chunks.push(part);
    }
    if (!response.complete || length !== size) throw invalid();
    return Buffer.concat(chunks, size);
  } finally { response.destroy(); }
}

function prepared(cache, build) {
  const directory = join(cache, 'ready');
  const {application} = channelFor(build);
  return {directory, candidate: join(directory, application), receipt: join(directory, 'latest.json')};
}

async function verifyPin(candidate) {
  const path = join(candidate, 'Contents/Resources/Desktop/scripts/orgalpha-update-key.mjs');
  const pinned = publicKeyModule(updatePublicKey);
  if (await realpath(path) !== path || !(await localFile(path, pinned.length))?.equals(pinned)) throw invalid();
}

async function staged(current, {directory, candidate, receipt}, bytes) {
  if (!privateDirectory(directory) || !(await localFile(receipt, maxManifest))?.equals(bytes)) return false;
  const manifest = verify(bytes);
  const release = checkUpgrade({current, candidate, sha256: manifest.sha256});
  await verifyPin(candidate);
  return release.available === manifest.build;
}

async function stage(current, cache, connection, bytes, manifest) {
  const paths = prepared(cache, manifest.build);
  if (await staged(current, paths, bytes).catch(() => false)) return;
  const space = await statfs(cache);
  if (space.bavail * space.bsize < 768 * 1024 * 1024) throw invalid();
  const zipName = 'Orgalpha-' + manifest.build + '-macOS-arm64.zip';
  const archive = await download(connection, zipName, 'application/zip', manifest.size, 240_000);
  if (archive.length !== manifest.size || createHash('sha256').update(archive).digest('hex') !== manifest.zipSha256) throw invalid();
  const temp = await mkdtemp(join(cache, '.download-'));
  try {
    const zip = join(temp, zipName);
    const unpack = join(temp, 'unpack');
    await mkdir(unpack, {mode: 0o700});
    await writeFile(zip, archive, privateOptions);
    await verifyPin(await extractUpdate({current, zip, directory: unpack, manifest}));
    await writeFile(join(unpack, 'latest.json'), bytes, privateOptions);
    await rm(paths.directory, {recursive: true, force: true});
    await rename(unpack, paths.directory);
  } finally { await rm(temp, {recursive: true, force: true}); }
}

export async function prepareDownload({current, build: local, config, home, manual}) {
  if (!updatePublicKey) throw invalid();
  const connection = centerConnection(config.centerUrl, config.token, config.storageBinding);
  if (!connection || !buildPattern.test(local)) throw invalid();
  const channel = channelFor(local);
  const bytes = await download(connection, channel.manifest, 'application/json', maxManifest, 20_000);
  const manifest = verify(bytes);
  if (channel.target !== manifest.target) throw invalid();
  const {build, notes} = manifest;
  if (build === local) return {update: 'current', build, notes};
  if (!newer(build, local)) return {update: 'current', build: local};
  const cache = await directoryFor(home);
  if (!manual && (await localFile(join(cache, 'skipped'), 32))?.toString() === build) {
    return {update: 'skipped', build, notes};
  }
  if (!canReplaceApplication(current)) return {update: 'location', build, notes};
  await stage(current, cache, connection, bytes, manifest);
  return {update: 'ready', build, notes};
}

export async function installDownload(current, home, build) {
  if (!newer(build, clientBuild)) throw invalid();
  const cache = await directoryFor(home);
  const {candidate, directory, receipt} = prepared(cache, build);
  if (!privateDirectory(directory)) throw invalid();
  const manifest = verify(await localFile(receipt, maxManifest));
  if (build !== manifest.build ||
      checkUpgrade({current, candidate, sha256: manifest.sha256}).available !== build) throw invalid();
  await verifyPin(candidate);
  // 安装失败或回退后，须等新版本或用户手动重试，防止重启循环。
  await skipBuild(home, build);
  const result = applyUpgrade({current, candidate, sha256: manifest.sha256});
  await rm(directory, {recursive: true, force: true}).catch(() => {});
  return result;
}

async function check(manual, signal) {
  const args = [import.meta.filename, manual ? '--retry' : '--check'];
  const {stdout} = await run(process.execPath, args, {signal, timeout: 360_000, maxBuffer: 4096});
  const result = JSON.parse(stdout);
  if (!['ready', 'skipped', 'current', 'location'].includes(result.update) || !buildPattern.test(result.build)) throw invalid();
  return result;
}

export function onlineUpdates(client, notify, signal) {
  let automatic, busy = false, installing = false, pending = false, manual = false, timer;
  const schedule = delay => {
    clearTimeout(timer);
    if (!signal.aborted) timer = setTimeout(() => request(false), delay).unref();
  };
  async function poll() {
    if (busy || installing || signal.aborted || automatic === undefined) return;
    busy = true;
    let delay = checkInterval;
    try {
      while (pending && !signal.aborted) {
        pending = false;
        const retry = manual;
        manual = false;
        notify({update: 'checking'});
        const result = await check(retry, signal);
        if (signal.aborted || pending) continue;
        if (result.update !== 'ready' || !(automatic || retry)) {
          if (result.update === 'location') delay = null;
          notify(result);
          continue;
        }
        const idle = await client.prepareUpdate();
        if (signal.aborted) return;
        if (!idle || pending || !(automatic || retry)) {
          client.cancelUpdate();
          delay = retryInterval;
          if (!pending) notify({...result, update: automatic || retry ? 'busy' : 'ready'});
          continue;
        }
        installing = true;
        notify({...result, update: 'install'});
        return;
      }
    } catch {
      if (!signal.aborted) {
        client.cancelUpdate();
        installing = false;
        notify({update: 'error'});
        delay = retryInterval;
      }
    } finally {
      busy = false;
      if (!installing && (pending || delay !== null)) schedule(pending ? 1 : delay);
    }
  }
  function request(retry) {
    clearTimeout(timer);
    if (installing || signal.aborted) return;
    pending = true;
    manual ||= retry;
    void poll();
  }
  signal.addEventListener('abort', () => clearTimeout(timer), {once: true});
  return command => {
    if (command === 'C' && installing) {
      client.cancelUpdate();
      installing = false;
      schedule(retryInterval);
    } else if (command === '+' || command === '-') {
      const first = automatic === undefined;
      automatic = command === '+';
      if (first || automatic) request(false);
    } else if (command === '!' || command === 'I') request(command === 'I');
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const current = resolve(import.meta.dirname, '../../../..');
  try {
    if (process.execPath !== join(current, 'Contents/Helpers/node') || !current.endsWith('.app') ||
        process.argv.length !== 3 || !['--check', '--retry'].includes(process.argv[2])) throw invalid();
    const result = await prepareDownload({current, build: clientBuild, config: readClientConfig(),
      home: process.env.HOME, manual: process.argv[2] === '--retry'});
    console.log(JSON.stringify(result));
  } catch { process.exitCode = 1; }
}
