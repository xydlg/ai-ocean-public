import {readFileSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, dirname} from 'node:path';
import {pathToFileURL} from 'node:url';

const [tenant, app, digest, build] = process.argv.slice(2);
const source = join(app, 'Contents/Resources/Desktop');
const load = file => import(pathToFileURL(join(source, file)));
const {inspect} = await load('scripts/' + tenant + '-upgrade.mjs');
const {clientBuild, clientProtocol, readClientConfig, inspectClient, centerConnection} =
  await load('src/' + tenant + '/client-config.mjs');
const info = inspect(app);
if (realpathSync(app) !== app || info.sha256 !== digest || info.build !== build ||
    clientBuild !== build || clientProtocol !== '2.0') throw new Error('监督应用凭证不符');
const installed = dirname(app) === join(homedir(), 'Applications');
let checked = false;
if (installed) {
  const {legacyClientStatus, localRecordsIdle} = await load('src/' + tenant + '/update-idle.mjs');
  const config = readClientConfig();
  const connection = centerConnection(config.centerUrl, config.token, config.storageBinding);
  const service = await inspectClient(config);
  if (service?.build !== build || service.url !== 'http://127.0.0.1:' + config.port ||
      !localRecordsIdle(config.directory, connection, Date.now())) throw new Error('监督客户端未就绪');
  const state = await legacyClientStatus(service.url);
  if (!state.idle || state.unknown !== false || state.operations !== false || state.automatic !== false ||
      state.live !== false) throw new Error('监督端仍有在途操作或无法证明空闲');
  checked = true;
}
const version = readFileSync(join(source, 'src', tenant, 'version.mjs'), 'utf8');
if (!version.includes("export const releaseBuild = '" + build + "';")) throw new Error('构建号变化');
console.log(JSON.stringify({build, tenant, idleVerified: checked, installed}));
