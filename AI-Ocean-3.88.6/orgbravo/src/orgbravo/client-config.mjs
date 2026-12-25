import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isPrivateFile, openPrivateDb, privateDirectory } from '../runtime/private-db.mjs';
import { adviceStorage } from './advice.mjs';
import { hasFields, isFingerprint, parseServerJson } from './server-config.mjs';
import { releaseBuild, releaseProtocol } from './version.mjs';

export const defaultPort = 4328;
export const clientHost = '127.0.0.1';
export const identityPath = '/api/local/identity';
export const clientProtocol = releaseProtocol;

function installedBuild() {
  if (!import.meta.dirname.endsWith('/Contents/Resources/Desktop/src/orgbravo')) return releaseBuild;
  const plist = readFileSync(new URL('../../../../Info.plist', import.meta.url), 'utf8');
  const build = /<key>CFBundleVersion<\/key>\s*<string>(2\.0\.[02]|(?:2\.[1-8]|3\.(?:[1-35]|8[0-8]))\.(?:0|[1-9]\d{0,3}))<\/string>/u.exec(plist);
  if (!build) throw new Error('无法识别企业乙客户端构建版本');
  return build[1];
}

export const clientBuild = installedBuild();
export const clientVersion = clientBuild.startsWith('2.0.') ? clientBuild : clientBuild.slice(0, clientBuild.lastIndexOf('.'));

export const productionCenter = 'https://center.example.invalid/orgbravo/v2/';
const storagePurposes = ['personal', 'learning', 'decisions', 'preferences', 'aweme-watch', 'creation'];
// 只认可已签发设备的地址指纹，禁止把任意其他中心的设备令牌发往生产环境。
const previousIssuer = '7f4d872d1002cd37112fe36669756024e954c865e993ba21592b289d53577e03';
const previousDevice = url => createHash('sha256').update(url.href).digest('hex') === previousIssuer;
const isLoopback = url => url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
const storageVault = token => adviceStorage(createHmac('sha256', token).update('orgbravo/storage-binding/v1').digest());

export function migrateStorage(config) {
  const connection = centerConnection(config.centerUrl, config.token, config.storageBinding);
  if (!connection || !previousDevice(connection.url)) return config;
  const keys = Object.fromEntries(storagePurposes.map(purpose => [purpose, deviceScope(connection, purpose)]));
  const storageBinding = storageVault(config.token).seal(productionCenter, 1, keys).toString('base64url');
  return {...config, centerUrl: productionCenter, storageBinding};
}

export function centerRequestBase(connection) {
  const {url} = typeof connection.url === 'string' ? centerConnection(connection.url, connection.token) : connection;
  if (isLoopback(url)) return url;
  if (url.href !== productionCenter && !previousDevice(url)) throw new Error('设备未绑定企业乙生产中心');
  return productionCenter;
}

export function centerConnection(centerUrl, token, storageBinding) {
  if (centerUrl == null && token == null) return null;
  const addressError = () => new Error('中心地址须为 HTTPS 根地址或 /orgbravo/v2/ 地址，回环测试可使用 HTTP');
  const match = typeof centerUrl === 'string' && /^(?:https|http):\/\/([^/?#@\\\s]+)(?:\/(?:orgbravo\/v2\/?)?)?$/u.exec(centerUrl);
  if (!match) throw addressError();
  let url;
  try { url = new URL(centerUrl); } catch { throw addressError(); }
  const loopback = isLoopback(url);
  if (url.protocol !== 'https:' && !loopback) throw addressError();
  if (url.pathname === '/orgbravo/v2') url.pathname = '/orgbravo/v2/';
  if (typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
    throw new Error('设备令牌格式无效');
  }
  const connection = { url, token, loopback };
  if (storageBinding !== undefined) {
    try {
      if (url.href !== productionCenter || typeof storageBinding !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,2048}$/u.test(storageBinding)) throw addressError();
      const data = Buffer.from(storageBinding, 'base64url');
      if (data.toString('base64url') !== storageBinding) throw addressError();
      const keys = storageVault(token).open(productionCenter, 1, data);
      if (!hasFields(keys, storagePurposes, []) || !Object.values(keys).every(isFingerprint)) throw addressError();
      Object.defineProperty(connection, 'storageKeys', {value: Object.freeze(keys)});
    } catch { throw new Error('本机设备数据绑定校验失败，请检查设备配置'); }
  }
  return connection;
}

export function demoDirectory(directory) {
  const root = realpathSync(tmpdir());
  const target = join(realpathSync(dirname(directory)), basename(directory));
  const path = relative(root, target);
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
    throw new Error('离线演示须使用临时目录');
  }
  return target;
}

export function listenPort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('本机端口必须为 0 至 65535 的整数');
  return port;
}

export function clientOptions({ gptSource = 'local', profileId = null }) {
  if (gptSource !== 'local' && gptSource !== 'orgbravo') throw new Error('ChatGPT 登录来源须为 local 或 orgbravo');
  if (profileId !== null && (typeof profileId !== 'string' || !profileId || profileId.length > 180
      || profileId.trim() !== profileId || /[\p{C}\p{Zl}\p{Zp}]/u.test(profileId))) {
    throw new Error('本机浏览器配置编号无效');
  }
  return { gptSource, profileId };
}

export function deviceScope(connection, purpose) {
  if (connection.storageKeys && Object.hasOwn(connection.storageKeys, purpose)) return connection.storageKeys[purpose];
  return createHmac('sha256', connection.token)
    .update(JSON.stringify(['orgbravo', clientProtocol, purpose, connection.url.href])).digest('hex');
}

function buildProof(connection, directory, options, origin, nonce, build) {
  const context = ['AI-Ocean', 'orgbravo', clientProtocol, origin, realpathSync(directory), connection.url.href,
    options.gptSource, options.profileId, nonce];
  if (connection.storageKeys) context.push(connection.storageKeys.learning);
  if (build) context.push(build);
  return createHmac('sha256', connection.token).update(JSON.stringify(context)).digest('hex');
}

export function clientProof(connection, directory, options, origin, nonce) {
  return buildProof(connection, directory, options, origin, nonce, clientBuild);
}

function probeClient(config) {
  const { directory, centerUrl, token, port } = config;
  const connection = centerConnection(centerUrl, token, config.storageBinding);
  if (!connection || config.demo || !listenPort(port) || !privateDirectory(directory)) return null;
  const origin = `http://${clientHost}:${port}`;
  const nonce = randomBytes(32).toString('hex');
  const options = clientOptions(config);
  const builds = new Set([clientBuild, '2.0.2', '2.0.0', null]);
  function addPatches(version, last) {
    for (let patch = last; patch >= 0; patch--) builds.add(version + '.' + patch);
  }
  for (const [version, last] of [['3.87', 0], ['3.86', 0], ['3.85', 1], ['3.84', 1], ['3.83', 1], ['3.82', 0], ['3.81', 0], ['3.80', 0], ['3.5', 1], ['3.3', 1], ['3.2', 0], ['3.1', 0], ['2.8', 0], ['2.7', 1], ['2.6', 2], ['2.5', 1], ['2.4', 1], ['2.3', 1], ['2.2', 2], ['2.1', 33]]) {
    if (version < clientVersion) addPatches(version, last);
  }
  if (!clientBuild.startsWith('2.0.')) addPatches(clientVersion, Number(clientBuild.split('.')[2]) - 1);
  const proofs = Array.from(builds, build => [build, buildProof(connection, directory, options, origin, nonce, build)]);
  return new Promise(resolve => {
    const probe = request({ host: clientHost, port, method: 'HEAD', path: identityPath, agent: false,
      headers: { 'X-Orgbravo-Challenge': nonce }, signal: AbortSignal.timeout(2_000), maxHeaderSize: 4096 }, res => {
      const proof = res.headers['x-orgbravo-proof'];
      const valid = res.socket?.remoteAddress === clientHost && res.socket.remotePort === port
        && res.statusCode === 200 && !res.headers.location && res.headersDistinct['x-orgbravo-proof']?.length === 1
        && /^[0-9a-f]{64}$/u.test(proof);
      res.destroy();
      const match = valid && proofs.find(([, expected]) => timingSafeEqual(Buffer.from(expected), Buffer.from(proof)));
      resolve(match ? {build: match[0] ?? '2.0', url: match[0] === clientBuild ? origin : null} : null);
    });
    probe.once('error', () => resolve(null));
    probe.once('close', () => resolve(null));
    probe.end();
  });
}

export async function inspectClient(config) {
  try { return await probeClient(config); }
  catch { return null; }
}

export async function existingClient(config) {
  return (await inspectClient(config))?.url ?? null;
}

export function orgbravoSessionDirectory() {
  const root = join(realpathSync(homedir()), '.local', 'share', 'ai-ocean-public', 'dashboard', 'companies');
  const directory = join(root, 'orgbravo');
  const folder = join(directory, 'chatgpt');
  if (!privateDirectory(root) || !privateDirectory(directory) || !privateDirectory(folder)) return null;
  if (realpathSync(folder) !== folder) throw new Error('企业乙登录目录不能经过符号链接');
  const db = openPrivateDb(folder, 'session.sqlite', { readOnly: true });
  if (!db) return null;
  try {
    const selected = db.prepare(`SELECT 1 FROM local_host JOIN registrations ON client=selected
      WHERE local_host.id=1 AND session IS NOT NULL`).get();
    return selected ? directory : null;
  } finally { db.close(); }
}

export function readClientConfig(override) {
  const root = join(homedir(), '.local', 'share', 'ai-ocean-public', '2.0');
  const filename = override ? resolve(override) : join(root, 'client.json');
  const directory = join(override ? dirname(filename) : root, 'orgbravo-client');
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return { directory, port: defaultPort };
    throw new Error('无法打开 2.0 配置文件，请检查文件位置和权限', { cause: error });
  }
  try {
    const capacity = 16 * 1024;
    const info = fstatSync(fd);
    if (!isPrivateFile(filename, info) || info.size > capacity) {
      throw new Error('2.0 配置须为当前用户独占的普通文件，权限建议设为 600');
    }
    const bytes = Buffer.alloc(capacity + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    let config;
    try {
      if (size > capacity) throw new Error();
      config = parseServerJson(bytes.subarray(0, size));
    } catch {
      throw new Error('2.0 配置文件须为 UTF-8 JSON，大小上限为 16 KiB');
    }
    if (!config || Array.isArray(config) || typeof config !== 'object' || !centerConnection(config.centerUrl, config.token, config.storageBinding)) {
      throw new Error('2.0 配置须包含中心地址 centerUrl 与设备令牌 token');
    }
    const { centerUrl, token, port = defaultPort } = config;
    const result = { directory, centerUrl, token, port: listenPort(port), ...clientOptions(config) };
    if (config.storageBinding !== undefined) result.storageBinding = config.storageBinding;
    return result;
  } finally {
    closeSync(fd);
  }
}
