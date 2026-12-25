import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isPrivateFile, openPrivateDb, privateDirectory } from '../runtime/private-db.mjs';
import { hasFields, parseServerJson } from './client-validation.mjs';
import { releaseBuild, releaseProtocol } from './version.mjs';

export const defaultPort = 4329;
export const clientHost = '127.0.0.1';
export const identityPath = '/api/local/identity';
export const clientProtocol = releaseProtocol;

function installedBuild() {
  if (!import.meta.dirname.endsWith('/Contents/Resources/Desktop/src/orgalpha')) return releaseBuild;
  const plist = readFileSync(new URL('../../../../Info.plist', import.meta.url), 'utf8');
  const build = /<key>CFBundleVersion<\/key>\s*<string>((?:2\.8|3\.(?:[1-35]|8[0-8]))\.(?:0|[1-9]\d{0,3}))<\/string>/u.exec(plist);
  if (!build) throw new Error('无法识别企业甲客户端构建版本');
  return build[1];
}

export const clientBuild = installedBuild();
export const clientVersion = clientBuild.slice(0, clientBuild.lastIndexOf('.'));

export const productionCenter = 'https://center.example.invalid/orgalpha/v2/';
const isLoopback = url => url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
const reservedPorts = new Set([4328, 4338]);

function centerAddress(address) {
  if (address === productionCenter) return new URL(productionCenter);
  const url = typeof address === 'string' && URL.parse(address);
  if (!url || !isLoopback(url) || !['http:', 'https:'].includes(url.protocol) ||
      url.port === '0' || reservedPorts.has(Number(url.port)) ||
      ![url.origin, url.origin + '/', url.origin + '/orgalpha/v2/'].includes(address)) {
    throw new Error('仅支持企业甲生产中心完整地址或本机回环测试地址');
  }
  return url;
}

export function isIssuedToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(token) &&
    Buffer.from(token, 'base64url').toString('base64url') === token;
}

export function centerRequestBase({url, loopback}) {
  const checked = centerAddress(url instanceof URL ? url.href : url);
  if (loopback !== undefined && loopback !== isLoopback(checked)) throw new Error('设备绑定的中心地址已变化');
  return checked.href === productionCenter ? productionCenter : checked;
}

export function centerConnection(centerUrl, token, storageBinding) {
  if (storageBinding !== undefined) throw new Error('企业甲设备不支持迁移其他设备的数据绑定');
  if (centerUrl == null && token == null) return null;
  const url = centerAddress(centerUrl);
  const loopback = isLoopback(url);
  if (loopback ? typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)
      : !isIssuedToken(token)) {
    throw new Error('设备令牌格式无效');
  }
  return {url, token, loopback};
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
  if (reservedPorts.has(port)) throw new Error('该端口已为其他工作台保留，请使用企业甲默认端口 4329');
  return port;
}

export function localClientPort(origin) {
  if (typeof origin !== 'string') return null;
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(origin)?.[1]);
  return port > 0 && port <= 65535 && !reservedPorts.has(port) ? port : null;
}

export function isBrowserProfile(profileId) {
  return typeof profileId === 'string' && profileId.length > 0 && profileId.length <= 180 &&
    profileId.trim() === profileId && !/[\p{C}\p{Zl}\p{Zp}]/u.test(profileId);
}

export function clientOptions({ gptSource = 'local', profileId = null }) {
  if (gptSource !== 'local' && gptSource !== 'orgalpha') throw new Error('ChatGPT 登录来源须为 local 或 orgalpha');
  if (profileId !== null && !isBrowserProfile(profileId)) {
    throw new Error('本机浏览器配置编号无效');
  }
  return { gptSource, profileId };
}

export function deviceScope(connection, purpose) {
  return createHmac('sha256', connection.token)
    .update(JSON.stringify(['orgalpha', clientProtocol, purpose, connection.url.href])).digest('hex');
}

function buildProof(connection, directory, options, origin, nonce, build) {
  const context = ['AI-Ocean', 'orgalpha', clientProtocol, origin, realpathSync(directory), connection.url.href,
    options.gptSource, options.profileId, nonce];
  context.push(build);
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
  const builds = [clientBuild, '2.7.0', '2.2.1'];
  if (clientVersion > '2.8') builds.push('2.8.0');
  if (clientVersion > '3.1') builds.push('3.1.0');
  if (clientVersion > '3.2') builds.push('3.2.0');
  if (clientVersion > '3.3') builds.push('3.3.1', '3.3.0');
  if (clientVersion > '3.87') builds.push('3.87.0');
  if (clientVersion > '3.86') builds.push('3.86.0');
  if (clientVersion > '3.85') builds.push('3.85.1', '3.85.0');
  if (clientVersion > '3.84') builds.push('3.84.1', '3.84.0');
  if (clientVersion > '3.83') builds.push('3.83.1', '3.83.0');
  if (clientVersion > '3.82') builds.push('3.82.0');
  if (clientVersion > '3.81') builds.push('3.81.0');
  if (clientVersion > '3.80') builds.push('3.80.0');
  if (clientVersion > '3.5') builds.push('3.5.1', '3.5.0');
  for (let patch = Number(clientBuild.split('.')[2]) - 1; patch >= 0; patch--) builds.push(clientVersion + '.' + patch);
  const proofs = builds.map(build => [build, buildProof(connection, directory, options, origin, nonce, build)]);
  return new Promise(resolve => {
    const probe = request({ host: clientHost, port, method: 'HEAD', path: identityPath, agent: false,
      headers: { 'X-Orgalpha-Challenge': nonce }, signal: AbortSignal.timeout(2_000), maxHeaderSize: 4096 }, res => {
      const proof = res.headers['x-orgalpha-proof'];
      const valid = res.socket?.remoteAddress === clientHost && res.socket.remotePort === port
        && res.statusCode === 200 && !res.headers.location && res.headersDistinct['x-orgalpha-proof']?.length === 1
        && /^[0-9a-f]{64}$/u.test(proof);
      res.destroy();
      const match = valid && proofs.find(([, expected]) => timingSafeEqual(Buffer.from(expected), Buffer.from(proof)));
      resolve(match ? {build: match[0], url: match[0] === clientBuild ? origin : null} : null);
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

export function orgalphaSessionDirectory() {
  const root = clientRoot();
  const directory = join(root, 'orgalpha-gpt');
  const folder = join(directory, 'chatgpt');
  if (!privateDirectory(root) || !privateDirectory(directory) || !privateDirectory(folder)) return null;
  if (realpathSync(folder) !== folder) throw new Error('企业甲登录目录不能经过符号链接');
  const db = openPrivateDb(folder, 'session.sqlite', { readOnly: true });
  if (!db) return null;
  try {
    const selected = db.prepare(`SELECT 1 FROM local_host JOIN registrations ON client=selected
      WHERE local_host.id=1 AND session IS NOT NULL`).get();
    return selected ? directory : null;
  } finally { db.close(); }
}

export const clientRoot = () => join(homedir(), '.local', 'share', 'ai-ocean-public', 'orgalpha', clientProtocol);

function checkedDirectory(filename) {
  const root = clientRoot();
  const parent = dirname(filename);
  const shared = dirname(dirname(root));
  const path = relative(shared, parent);
  const managed = !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  if (managed && parent !== root) throw new Error('请使用企业甲专属设备目录');
  if (managed) {
    let current = homedir();
    for (const part of relative(current, root).split(sep)) {
      current = join(current, part);
      const entry = lstatSync(current, {throwIfNoEntry: false});
      if (!entry) break;
      if (!entry.isDirectory() || process.platform !== 'win32' &&
          (entry.uid !== process.getuid() || entry.mode & 0o022)) throw new Error('企业甲设备目录的路径或权限不安全');
    }
  }
  const directory = join(parent, 'orgalpha-client');
  if (lstatSync(parent, {throwIfNoEntry: false}) && realpathSync(parent) !== parent) {
    throw new Error('企业甲设备目录不能经过符号链接');
  }
  privateDirectory(directory);
  return directory;
}

export function readClientConfig(override) {
  const filename = override ? resolve(override) : join(clientRoot(), 'client.json');
  const directory = checkedDirectory(filename);
  const noLinks = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | noLinks | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return { directory, port: defaultPort };
    throw new Error('无法打开企业甲配置文件，请检查文件位置和权限', { cause: error });
  }
  let bytes;
  try {
    const capacity = 16 * 1024;
    const info = fstatSync(fd);
    if (!isPrivateFile(filename, info) || info.size > capacity ||
        process.platform !== 'win32' && ![0o400, 0o600].includes(info.mode & 0o7777)) {
      throw new Error('企业甲配置须为当前用户独占的普通文件，权限为 600 或 400');
    }
    bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    const current = lstatSync(filename, {throwIfNoEntry: false});
    if (!current || current.dev !== info.dev || current.ino !== info.ino || current.ctimeMs !== info.ctimeMs ||
        size !== info.size || !isPrivateFile(filename, current)) throw new Error('读取时企业甲配置已变化，请重试');
    let config;
    try { config = parseServerJson(bytes.subarray(0, size)); }
    catch { throw new Error('企业甲配置文件须为 UTF-8 JSON，大小上限为 16 KiB'); }
    if (!hasFields(config, ['centerUrl', 'token'], ['port', 'gptSource', 'profileId']) ||
        !centerConnection(config.centerUrl, config.token)) {
      throw new Error('请使用包含 centerUrl 和 token 的企业甲设备配置，检查是否有多余字段');
    }
    const {centerUrl, token, port = defaultPort} = config;
    listenPort(port);
    const center = new URL(centerUrl);
    if (port && center.hostname === clientHost && Number(center.port) === port) {
      throw new Error('本机工作台与测试中心不能使用相同的端口');
    }
    return {directory, centerUrl, token, port, ...clientOptions(config)};
  } finally {
    bytes?.fill(0);
    closeSync(fd);
  }
}
