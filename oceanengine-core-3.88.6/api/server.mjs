import {observeOutbound, upstreamHandler} from './outbound.mjs';
import {createServer} from 'node:http';
import {chmod, lstat, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {gateway, parseBody, privateText} from './gateway.mjs';
import {createRouter} from './router.mjs';
import {readQueryGrant} from './query-grant.mjs';
import {allowAccount, allowRange, inventory} from './scope.mjs';
import {tenants, requireApplication} from './applications.mjs';
import {queryRoles} from './query-policy.mjs';

const env = process.env;
const shadow = env.OE_QUERY_SHADOW === '1';
const suffix = tenant => (shadow ? 'shadow-' : '') + tenant;
const socketFor = tenant => '/run/oe-company-' + suffix(tenant) + '/backend.sock';
const credential = name => privateText(join(env.CREDENTIALS_DIRECTORY, name), true);

function listener(handler) {
  const server = createServer({maxHeaderSize: 8192, headersTimeout: 8000, requestTimeout: 15000}, handler);
  server.maxConnections = 64;
  server.keepAliveTimeout = 5000;
  server.setTimeout(125000, socket => socket.destroy());
  server.on('error', () => { console.error('query listener failed'); process.exit(1); });
  return server;
}

async function start() {
  const tenant = process.argv[2];
  const candidate = env.OE_CANDIDATE === '1';
  if (![env.OE_CANDIDATE, env.OE_QUERY_SHADOW].every(flag => [undefined, '0', '1'].includes(flag)) ||
      shadow !== candidate) throw new Error('invalid shadow configuration');
  if (tenant === 'front') {
    const port = Number(env.OE_QUERY_PORT);
    if (env.OE_QUERY_PORT !== (shadow ? '18775' : '8788')) throw new Error('invalid router configuration');
    const sockets = Object.fromEntries(tenants.map(key => [key, socketFor(key)]));
    const hashes = parseBody(await credential('routes.json'));
    listener(createRouter({sockets, hashes, candidate})).listen(port, '127.0.0.1');
    return;
  }

  const app = requireApplication(tenant, env.OE_APP_ID);
  if (env.OE_TENANT !== tenant) throw new Error('application mismatch');
  const keys = {};
  for (const role of queryRoles) {
    try { keys[role] = (await credential(role)).trim(); }
    catch (error) {
      if (role === 'report' || error.code !== 'ENOENT') throw error;
    }
  }
  const socket = socketFor(tenant);
  // The service manager creates the private runtime directory for this one worker.
  if (env.RUNTIME_DIRECTORY !== socket.slice(0, socket.lastIndexOf('/'))) throw new Error('runtime directory mismatch');
  try {
    if (!(await lstat(socket)).isSocket()) throw new Error('unexpected runtime file');
    await unlink(socket);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const directoryRoot = '/var/lib/oe-directory-' + suffix(tenant);
  const server = listener(upstreamHandler(tenant, 'query', gateway({tenant, keys, candidate, directoryRoot,
    grant: () => readQueryGrant(tenant, app), allowAccount, allowRange, inventory})));
  if (!candidate) observeOutbound(server, tenant, 'query');
  server.listen(socket, () => chmod(socket, 0o660).catch(() => process.exit(1)));
}
start().catch(() => { console.error('query configuration invalid'); process.exit(1); });
