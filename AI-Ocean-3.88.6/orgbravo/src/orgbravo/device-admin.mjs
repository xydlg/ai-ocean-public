import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {AdminError, readConfig, readPrivate, requirePrivateParent, writeCandidate} from './admin-files.mjs';
import {hasFields, isAccountList, normalizeAdminDevices, normalizeAdminManagedGrants, normalizeDevices,
  normalizeStopLossAccounts} from './server-config.mjs';

const deviceLimit = 128 * 1024;
const issuedFields = ['id', 'tokenHash', 'accountIds', 'expiresAt'];

function verifyCandidate({devices, adminDeviceIds, adminManagedGrants, stopLossAccountIds, collectionAccountIds}, at) {
  let grants;
  try {
    grants = normalizeDevices(devices, true);
  } catch {
    throw new AdminError('设备记录无效、设备编号或授权凭据重复，或设备数量超过上限。');
  }
  try {
    const admins = normalizeAdminDevices(adminDeviceIds ?? [], grants, collectionAccountIds);
    normalizeAdminManagedGrants(adminManagedGrants ?? [], grants, admins, collectionAccountIds, at);
    normalizeStopLossAccounts(stopLossAccountIds ?? [], grants, collectionAccountIds);
  } catch {
    throw new AdminError('请核对管理员设备、逐场托管及独立暂停范围。');
  }
}

function verifyIssued(record, collection) {
  if (!hasFields(record, issuedFields, [])) throw new AdminError('新增设备只接受签发的只读设备记录。');
  if (!isAccountList(record.accountIds) || !record.accountIds.length || record.accountIds.some(id => !collection.has(id))) {
    throw new AdminError('设备授权户须为中心采集范围的非空子集。');
  }
}

function renewAdmin(record, expires) {
  if (record.controlAccountIds?.length) throw new AdminError('请先撤销管理员设备的调控权限。');
  const pattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u;
  const match = typeof expires === 'string' && pattern.exec(expires);
  if (!match) throw new AdminError('续期须指定带时区、精确到秒或毫秒的 ISO 8601 日期时间。');
  const calendar = match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z';
  const expiresAt = Date.parse(expires);
  if (!Number.isSafeInteger(expiresAt) || new Date(calendar).toISOString() !== calendar || expiresAt <= record.expiresAt) {
    throw new AdminError('续期日期须有效且晚于原到期时间。');
  }
  return {...record, expiresAt};
}

function controlDevice(record, collection, stopLoss, request) {
  if (typeof request.clear !== 'boolean' || request.clear && request.accounts !== null) {
    throw new AdminError('请明确指定调控户或撤销全部调控权限。');
  }
  const controlAccountIds = request.clear ? [] : request.accounts;
  const allowed = new Set(record.accountIds);
  if (!isAccountList(controlAccountIds) || !request.clear && !controlAccountIds.length ||
      controlAccountIds.some(id => !allowed.has(id) || !collection.has(id))) {
    throw new AdminError('调控户须为设备授权和中心采集范围内不重复的完整广告户 ID。');
  }
  const previous = new Set(record.controlAccountIds);
  if (controlAccountIds.some(id => !previous.has(id) && stopLoss.has(id))) {
    throw new AdminError('新增调控户会同时授予独立暂停权限，请先核对并移除该户的独立暂停配置。');
  }
  return {...record, controlAccountIds};
}

function replaceDevice(record, issued, collection, newId) {
  verifyIssued(issued, collection);
  if (issued.id !== newId) throw new AdminError('签发编号须与指定设备编号一致，换号须显式指定 --new-id。');
  if (typeof issued.tokenHash !== 'string' || issued.tokenHash.toLowerCase() === record.tokenHash.toLowerCase()) {
    throw new AdminError('换机须重新签发独立的设备令牌。');
  }
  const allowed = new Set(record.accountIds);
  if (issued.accountIds.some(id => !allowed.has(id))) throw new AdminError('换机不得扩大原设备授权范围。');
  return issued;
}

function change(config, record, issued, request) {
  const {devices, collectionAccountIds, adminDeviceIds, stopLossAccountIds} = config;
  const {action, id, newId} = request;
  const collection = new Set(collectionAccountIds);
  if (action === 'add') {
    verifyIssued(record, collection);
    devices.push(record);
    return;
  }
  const index = devices.findIndex(device => device.id === id);
  if (index < 0 || !isDeepStrictEqual(devices[index], record)) {
    throw new AdminError('指定设备与中心当前的完整授权记录不一致，请重新核对。');
  }
  const admin = adminDeviceIds?.includes(id);
  const managed = config.adminManagedGrants?.find(grant => grant.deviceId === id);
  if (managed && (action === 'revoke' || action === 'handover-admin' || action === 'control' && request.clear)) {
    config.adminManagedGrants = config.adminManagedGrants.filter(grant => grant !== managed);
  }
  if (action === 'revoke') {
    devices.splice(index, 1);
    if (admin) config.adminDeviceIds = adminDeviceIds.filter(value => value !== id);
    return;
  }
  if (action === 'control') {
    devices[index] = controlDevice(record, collection, new Set(stopLossAccountIds), request);
    return;
  }
  if (action === 'rotate') {
    if (admin) throw new AdminError('管理员换机须单独预检并执行 handover-admin。');
    devices[index] = replaceDevice(record, issued, collection, newId ?? id);
    return;
  }
  if (!admin) throw new AdminError('仅允许原管理员设备续期或交接管理员权限。');
  if (action === 'renew') {
    if (managed) throw new AdminError('请先撤销管理员设备的逐场托管授权。');
    devices[index] = renewAdmin(record, request.expires);
    return;
  }
  if (action !== 'handover-admin') throw new AdminError('设备授权操作无效。');
  devices[index] = replaceDevice(record, issued, collection, newId);
  if (issued.accountIds.length !== collection.size) throw new AdminError('新管理员须只读覆盖全部采集户。');
  config.adminDeviceIds = adminDeviceIds.map(value => value === id ? newId : value);
}

function activeStopLoss(config, at) {
  const controls = new Set();
  for (const device of config.devices) {
    if (device.expiresAt <= at) continue;
    for (const id of device.controlAccountIds ?? []) controls.add(id);
  }
  return config.stopLossAccountIds.filter(id => controls.has(id));
}

function handoverCode(inputs, candidate) {
  const files = Array.from(inputs, ([path, info]) => [path, info.dev, info.ino, info.ctimeNs, info.size].join('/'));
  return createHash('sha256').update('handover-admin\0').update(JSON.stringify([files, candidate])).digest('hex');
}

async function readDevice(path, inputs) {
  await requirePrivateParent(path);
  return readPrivate(path, deviceLimit, inputs);
}

export async function prepareDevice({configPath, output, request, now}) {
  const inputs = new Map();
  await requirePrivateParent(configPath);
  const config = await readConfig(configPath, inputs);
  if (!Object.hasOwn(config, 'collectionAccountIds')) {
    throw new AdminError('企业乙中心须显式配置 collectionAccountIds。');
  }
  const {action, recordPath, devicePath} = request;
  const handover = action === 'handover-admin';
  const replacing = action === 'rotate' || handover;
  const database = join(config.directory, 'orgbravo-v2.sqlite');
  const reserved = [config.directory, database, database + '-wal', database + '-shm', database + '-journal', config.orderTokenFile];
  const paths = [configPath, recordPath];
  if (replacing) paths.push(devicePath);
  if (output !== null) paths.push(output);
  if (new Set(paths).size !== paths.length || paths.some(path => reserved.includes(path))) {
    throw new AdminError('设备文件路径与中心其他文件冲突。');
  }
  const record = await readDevice(recordPath, inputs);
  const issued = replacing ? await readDevice(devicePath, inputs) : null;
  change(config, record, issued, request);
  const startedAt = now();
  function verifyExpiry(at) {
    if (!Number.isSafeInteger(at) || at <= 0 || at < startedAt) throw new AdminError('请核对中心当前时间。');
    if (action !== 'revoke' && (record.expiresAt <= at || issued && issued.expiresAt <= at)) {
      throw new AdminError('设备授权已过期。');
    }
  }
  verifyExpiry(startedAt);
  if (config.stopLossAccountIds) config.stopLossAccountIds = activeStopLoss(config, startedAt);
  verifyCandidate(config, startedAt);
  const result = {total: config.devices.length};
  if (handover) {
    const code = handoverCode(inputs, config);
    if (output === null) result.challenge = code;
    else if (request.confirm !== code) throw new AdminError('管理员交接预检已变化或确认码无效，请重新预检。');
  }
  await writeCandidate(config, output, inputs, () => {
    const current = now();
    verifyExpiry(current);
    if (config.stopLossAccountIds && activeStopLoss(config, current).length !== config.stopLossAccountIds.length) {
      throw new AdminError('独立暂停授权已过期，请重新核对。');
    }
  });
  return result;
}
