import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const usage = `Node.js 24，使用中心服务用户运行
node preflight.mjs --release /发布包/Center --config /私有目录/project-policy.json
  [--expect-accounts 数量] [--order-token-file /本次单元/订单凭据]
  [--offline] [--directory] [--sample 序号] [--orders]
默认仅校验本机，--offline 禁止联网参数。--directory 核验核心服务状态及企业乙候选目录，不变更业务目录。
--sample 按候选清单序号（从 1 开始）抽查已启用户的双版日报和一个已启用且授权的抖音号。
--orders 独立查询最近一秒的订单接口，仅核验授权和响应。外部凭据路径只对本次检查生效。
退出码 0 通过，2 参数或运行环境，3 配置或文件，4 企业乙核心服务，5 巨量目录，6 抽查，7 订单接口。`;
const result = {};
let exitCode = 2, reason = '参数无效，请查看 --help';
function stage(code, message) {
  exitCode = code;
  reason = message;
}
function requireCheck(ok, message) {
  if (!ok) {
    reason = message;
    throw new Error();
  }
}

function options() {
  const string = {type: 'string'}, flag = {type: 'boolean'};
  const {values, tokens} = parseArgs({tokens: true, options: {
    release: string, config: string, 'order-token-file': string, 'expect-accounts': string,
    directory: flag, sample: string, orders: flag, offline: flag, help: flag,
  }});
  if (values.help && tokens.length === 1) return null;
  const paths = [values.release, values.config];
  if (values['order-token-file'] !== undefined) paths.push(values['order-token-file']);
  requireCheck(!values.help && tokens.length === Object.keys(values).length &&
    paths.every(path => path && isAbsolute(path)) &&
    !(values.offline && (values.directory || values.sample !== undefined || values.orders)), reason);
  for (const key of ['expect-accounts', 'sample']) {
    if (values[key] === undefined) continue;
    requireCheck(/^[1-9]\d*$/u.test(values[key]) && Number.isSafeInteger(Number(values[key])), reason);
    values[key] = Number(values[key]);
  }
  return values;
}

function checkScope(config, args) {
  const scope = new Set(config.collectionAccountIds);
  const now = Date.now();
  const active = config.devices.filter(device => device.expiresAt > now);
  const admins = active.filter(device => config.adminDeviceIds.includes(device.id));
  Object.assign(result, {
    configured: scope.size, activeDevices: active.length, expiredDevices: config.devices.length - active.length,
    activeAdmins: admins.length, controlDevices: active.filter(device => device.controlAccountIds?.length).length,
    managedGrants: config.adminManagedGrants.length, creationGrants: config.creationGrants.length,
    stopLossAccounts: config.stopLossAccountIds.length, spiTasks: config.spiTasks.length,
  });
  requireCheck(!result.creationGrants, '企业乙中心未启用广告创建，请移除创建授权');
  requireCheck(!result.stopLossAccounts, '企业乙核心暂不支持独立暂停，请核对独立暂停配置');
  requireCheck(scope.size > 0, '缺少明确的候选清单');
  requireCheck(!args['expect-accounts'] || scope.size === args['expect-accounts'], '候选清单数量与预期不符');
  requireCheck(active.length && (!config.adminDeviceIds.length || admins.length), '缺少有效设备或已配置的管理员均已过期');
  requireCheck(active.every(device => device.accountIds.length && device.accountIds.every(id => scope.has(id))),
    '有效设备的授权户为空或超出候选清单');
  requireCheck(!args.sample || args.sample <= scope.size, '抽查序号超出候选清单');
  return scope;
}

async function readCredential(path, probe, load) {
  const {checkOrderCredential, isPrivatePath} = await load('orgbravo/server-config');
  requireCheck(isPrivatePath(path) && await realpath(path) === path, '订单凭据路径无效');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(4099);
  try {
    const before = await file.stat({bigint: true});
    await checkOrderCredential(path);
    const checked = await lstat(path, {bigint: true});
    const unchanged = info => before.dev === info.dev && before.ino === info.ino && before.ctimeNs === info.ctimeNs;
    requireCheck(unchanged(checked), '订单凭据在校验期间已变更');
    const {bytesRead} = await file.read(bytes, 0, bytes.length, 0);
    const token = bytes.toString('latin1', 0, bytesRead).replace(/\r?\n$/u, '');
    requireCheck(BigInt(bytesRead) === before.size && unchanged(await file.stat({bigint: true})) &&
      /^[!-~]{1,4096}$/u.test(token), '订单凭据格式无效或已变更');
    return probe ? token : null;
  } finally {
    bytes.fill(0);
    await file.close();
  }
}

async function checkOrders(load, token) {
  stage(7, '订单接口请求失败或响应无效');
  const {readAnchorOrderWindow, AnchorOrderReadError} = await load('simple/anchor-orders-source');
  let requested = false;
  async function fetchOnce(url, options) {
    if (requested) throw new AnchorOrderReadError('request_rejected');
    requested = true;
    const response = await fetch(url, options);
    if ([401, 403].includes(response.status)) reason = '订单接口拒绝授权';
    if (response.status === 429) reason = '订单接口已限流';
    return response;
  }
  const to = Date.now();
  await readAnchorOrderWindow({from: to - 1000, to, token, signal: AbortSignal.timeout(12_000), fetchImpl: fetchOnce});
  result.orders = true;
}

async function checkOcean(load, config, scope, sample) {
  stage(4, '企业乙核心套接字不可用或授权已过期');
  const {createOrgbravoCore, coreSocket} = await load('orgbravo/ocean-core');
  const socket = await lstat(coreSocket);
  requireCheck(socket.isSocket() && !(socket.mode & 0o007), '企业乙核心套接字类型或权限无效');
  const options = {oceanReadQuotas: config.oceanReadQuotas, projectPolicy: config.projectPolicy};
  const {readCandidateAccounts, status} = createOrgbravoCore(options);
  const {data} = await status();
  result.coreReady = true;
  stage(5, '巨量授权、企业乙候选目录或开户主体核验失败');
  const authorized = new Set((await readCandidateAccounts([...scope])).map(row => row.accountId));
  result.authorized = authorized.size;
  result.writable = data.controlAccountIds.length;
  result.missing = scope.difference(authorized).size;
  result.extra = authorized.difference(scope).size;
  requireCheck(!result.missing && !result.extra, '候选清单与企业乙核心已核实目录不一致');
  if (!sample) return;
  stage(6, '抽查户未启用或当前主播配置不可读');
  const {openPrivateDb} = await load('runtime/private-db');
  const {beijingDay} = await load('simple/today-live-rooms-time');
  const {fetchDailyReport} = await load('observation/api-daily');
  const {readAwemes, readRooms} = await load('orgbravo/ocean-live');
  const advertiserId = config.collectionAccountIds[sample - 1], day = beijingDay(Date.now());
  const db = openPrivateDb(config.directory, 'orgbravo-v2.sqlite', {readOnly: true});
  requireCheck(db, reason);
  try {
    const query = db.prepare(`SELECT awemeId FROM td_selection, json_each(accountIds) AS account
      WHERE enabled=1 AND account.value=?`);
    const revision = db.prepare('SELECT coalesce(max(version),0) AS version FROM td_selection_audit');
    const scopeVersion = () => revision.get().version;
    const version = scopeVersion();
    const enabled = new Set(query.all(advertiserId).map(row => row.awemeId));
    requireCheck(enabled.size, reason);
    const businessAccountIds = () => version === scopeVersion() ? [advertiserId] : [];
    const {get} = createOrgbravoCore({...options, businessAccountIds, scopeVersion});
    for (const edition of ['standard', 'marketing']) {
      stage(6, edition === 'standard' ? '智擎版日报读取失败' : '标准版日报读取失败');
      const report = await fetchDailyReport({get}, {advertiserId, startDate: day, endDate: day, edition});
      result[edition + 'ReportDays'] = report.days.length;
    }
    stage(6, '抖音号授权读取失败');
    const identity = (await readAwemes(get, advertiserId)).find(row => enabled.has(row.awemeId));
    requireCheck(identity, '抽查户没有已启用且授权的抖音号，未能核验直播接口');
    stage(6, '直播接口读取失败');
    result.rooms = (await readRooms(get, advertiserId, [identity], day)).length;
    requireCheck(version === scopeVersion(), '抽查期间主播配置已变化');
  } finally { db.close(); }
}

async function main() {
  const args = options();
  if (!args) return console.log(usage);
  stage(2, '请使用 Node.js 24 和完整的 Center 发布目录');
  requireCheck(process.versions.node.split('.')[0] === '24', reason);
  const root = await realpath(args.release);
  const load = name => import(pathToFileURL(join(root, 'src', name + '.mjs')));
  const {loadProject} = await load('orgbravo/project-policy');
  const {privateFolder} = await load('orgbravo/maintenance-backup');
  stage(3, '配置文件路径、权限或内容无效');
  requireCheck(await realpath(args.config) === args.config, reason);
  const {parsed,projectPolicy} = loadProject(args.config);
  const config = {...parsed,projectPolicy};
  const scope = checkScope(config, args);
  stage(3, '中心数据目录须为服务用户所有的独立 0700 目录');
  privateFolder(config.directory);
  stage(3, '订单凭据不可用，请检查服务用户、路径和文件权限');
  requireCheck(config.orderTokenFile, '中心未配置订单凭据');
  const override = args['order-token-file'];
  const token = await readCredential(override ?? config.orderTokenFile, args.orders, load);
  result.orderCredential = override ? 'external' : 'configured';
  if (projectPolicy.collectionPaused && (args.directory || args.sample || args.orders)) {
    throw new Error('停采期间禁止触发外部读取');
  }
  result.paused = projectPolicy.collectionPaused;
  if (args.directory || args.sample) await checkOcean(load, config, scope, args.sample);
  if (args.orders) await checkOrders(load, token);
  console.log(JSON.stringify({ok: true, ...result}));
}

if (import.meta.main) await main().catch(error => {
  if (error?.statusCode === 429) reason = '巨量接口已限流';
  console.error(JSON.stringify({ok: false, ...result, reason}));
  process.exitCode = exitCode;
});
