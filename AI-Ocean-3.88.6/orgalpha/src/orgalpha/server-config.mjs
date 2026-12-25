import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute, parse, resolve} from 'node:path';
import {handle, oceanLogPaths, oceanPaths, oceanReadPaths} from './ocean-data.mjs';
import {configureTasks} from './spi-protocol.mjs';

const maxConfigBytes = 512 * 1024;
const maxDevices = 1024;
const maxTasks = 512;
export const maxAccounts = 1024;
export const maxCollectionAccounts = 4096;

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isAccountId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/u.test(value);
export const isAccountList = value => Array.isArray(value) && value.length <= maxAccounts &&
  Array.from(value).every(isAccountId) && new Set(value).size === value.length;
export function isCollectionAccountList(value) {
  if (!Array.isArray(value) || value.length > maxCollectionAccounts) return false;
  const ids = new Set();
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return false;
    const id = value[i];
    if (!isAccountId(id) || ids.has(id)) return false;
    ids.add(id);
  }
  return true;
}
export const isPort = value => Number.isInteger(value) && value >= 0 && value <= 65_535;
export const isInterval = value => Number.isInteger(value) && value >= 1 && value <= 3_600_000;
const isTimestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const isDeviceId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
const isOrderName = value => typeof value === 'string' && value.length > 0 && value.length <= 120 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
export const isPrivatePath = value => typeof value === 'string' && value.length <= 4096 && isAbsolute(value) &&
  resolve(value) === value && value !== parse(value).root && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);

export function hasFields(value, required, optional) {
  return isRecord(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function parseServerJson(bytes) {
  const json = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  const value = JSON.parse(json);
  const containers = [];
  const tokens = /("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/gu;
  for (const [token, key] of json.matchAll(tokens)) {
    if (key !== undefined) {
      const keys = containers.at(-1);
      const name = JSON.parse(key);
      if (keys.has(name)) throw new Error('JSON 字段重复');
      keys.add(name);
    } else if (token === '{' || token === '[') {
      if (containers.length >= 64) throw new Error('JSON 嵌套层数超出上限');
      containers.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      containers.pop();
    }
  }
  return value;
}

export function normalizeDevices(devices, requireExpiry) {
  if (!Array.isArray(devices) || devices.length > maxDevices) throw new Error('设备配置无效');
  const byId = new Map();
  const byTokenHash = new Map();
  for (const device of devices) {
    if (!hasFields(device, ['id', 'tokenHash', 'accountIds'], ['expiresAt', 'controlAccountIds']) ||
        !isDeviceId(device.id) || typeof device.tokenHash !== 'string' || !/^[a-f0-9]{64}$/iu.test(device.tokenHash) ||
        !isAccountList(device.accountIds) ||
        ((requireExpiry || Object.hasOwn(device, 'expiresAt')) && !isTimestamp(device.expiresAt))) {
      throw new Error('设备授权配置无效');
    }
    const {id, accountIds, expiresAt = null} = device;
    const controlAccountIds = Object.hasOwn(device, 'controlAccountIds') ? device.controlAccountIds : [];
    const accounts = new Set(accountIds);
    if (!isAccountList(controlAccountIds) || controlAccountIds.some(accountId => !accounts.has(accountId))) {
      throw new Error('设备调控户须为已授权广告户的子集');
    }
    const tokenHash = device.tokenHash.toLowerCase();
    if (byId.has(id) || byTokenHash.has(tokenHash)) throw new Error('设备编号或令牌摘要重复');
    const grant = {id, tokenHash, accountIds: [...accountIds], controlAccountIds: [...controlAccountIds], expiresAt};
    byId.set(id, grant);
    byTokenHash.set(tokenHash, grant);
  }
  return {byId, byTokenHash};
}

export function normalizeAdminDevices(ids, devices, collection) {
  if (!Array.isArray(ids) || ids.length > devices.byId.size || new Set(ids).size !== ids.length) {
    throw new Error('企业甲管理员名单无效');
  }
  if (!ids.length) return [];
  if (!isCollectionAccountList(collection)) throw new Error('管理员须明确指定采集范围');
  const required = collection;
  for (const id of ids) {
    const allowed = new Set(devices.byId.get(id)?.accountIds);
    if (!isDeviceId(id) || !required.length || required.some(accountId => !allowed.has(accountId))) {
      throw new Error('企业甲管理员须为已配置且可查看全部采集户的设备');
    }
  }
  return [...ids];
}

export const devicePrincipal = device => createHash('sha256').update(device.id + ':' + device.tokenHash).digest('hex');

export function normalizeAdminManagedGrants(value, devices, admins, collection, at) {
  if (!Array.isArray(value) || value.length > admins.length) throw new Error('企业甲管理员托管授权列表无效');
  if (!value.length) return [];
  const available = new Set(admins);
  const collected = collection && new Set(collection);
  return Array.from(value, grant => {
    if (!hasFields(grant, ['deviceId', 'devicePrincipal', 'accountIds'], ['restoredAt', 'manualAccountIds']) ||
        Object.hasOwn(grant, 'restoredAt') && !isTimestamp(grant.restoredAt) || !available.delete(grant.deviceId) ||
        !isAccountList(grant.accountIds) || !grant.accountIds.length) throw new Error('企业甲管理员托管授权无效');
    const device = devices.byId.get(grant.deviceId);
    if (!device || !isTimestamp(device.expiresAt) || grant.devicePrincipal !== devicePrincipal(device)) {
      throw new Error('企业甲管理员托管授权须与有效设备身份一致');
    }
    const visible = new Set(device.accountIds);
    if (grant.accountIds.some(id => !visible.has(id) || collected && !collected.has(id))) {
      throw new Error('企业甲管理员托管户须在可见和采集范围内');
    }
    const result = {...grant, accountIds: Object.freeze([...grant.accountIds])};
    if (Object.hasOwn(grant, 'manualAccountIds')) {
      const manual = grant.manualAccountIds;
      const permitted = new Set(grant.accountIds);
      if (!isAccountList(manual) || manual.length !== permitted.size || manual.some(id => !permitted.has(id))) {
        throw new Error('企业甲管理员手动调控须明确授权且与本设备托管户范围一致');
      }
      result.manualAccountIds = Object.freeze([...manual]);
    }
    return Object.freeze(result);
  }).filter(grant => devices.byId.get(grant.deviceId).expiresAt > at);
}

export function normalizeStopLossAccounts(ids, devices, collection, adminManaged = []) {
  if (!isCollectionAccountList(ids)) throw new Error('独立暂停户号配置无效');
  if (!ids.length) return [];
  const controls = new Set([...devices.byId.values()].flatMap(device => device.controlAccountIds));
  for (const grant of adminManaged) {
    for (const id of grant.manualAccountIds ?? []) controls.add(id);
  }
  const allowed = collection ? new Set(collection) : controls;
  if (ids.some(id => !controls.has(id) || !allowed.has(id))) {
    throw new Error('独立暂停户须在采集和设备调控范围内');
  }
  return [...ids];
}

export const isTemplateId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(value);
export const isFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const positiveFen = value => Number.isSafeInteger(value) && value > 0;
const creationFields = ['grantId', 'deviceId', 'devicePrincipal', 'roomId', 'accountId', 'edition', 'awemeId',
  'templateId', 'fingerprint', 'maxBudgetFen', 'maxBidFen', 'issuedAt', 'expiresAt'];

export function normalizeCreationGrants(value) {
  if (!Array.isArray(value) || value.length > maxAccounts) throw new Error('企业甲创建授权列表无效');
  const ids = new Set(), scopes = new Set();
  return Array.from(value, grant => {
    if (!hasFields(grant, creationFields, []) || !isDeviceId(grant.grantId) || !isDeviceId(grant.deviceId) ||
        !isFingerprint(grant.devicePrincipal) || !isAccountId(grant.roomId) || !isAccountId(grant.accountId) ||
        !['standard', 'marketing'].includes(grant.edition) || !handle(grant.awemeId) ||
        !isTemplateId(grant.templateId) || !isFingerprint(grant.fingerprint) || !positiveFen(grant.maxBudgetFen) ||
        grant.maxBidFen !== null && !positiveFen(grant.maxBidFen) ||
        !isTimestamp(grant.issuedAt) || !isTimestamp(grant.expiresAt) || grant.expiresAt <= grant.issuedAt ||
        grant.expiresAt - grant.issuedAt > 120 * 60_000) throw new Error('企业甲关闭创建授权无效');
    const key = JSON.stringify([grant.devicePrincipal, grant.roomId, grant.accountId, grant.edition, grant.templateId]);
    if (ids.has(grant.grantId) || scopes.has(key)) throw new Error('企业甲创建授权编号或模板范围重复');
    ids.add(grant.grantId);
    scopes.add(key);
    return Object.freeze({...grant});
  });
}

export function normalizeSpiTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length > maxTasks) throw new Error('消息任务配置无效');
  const normalized = Array.from(tasks, task => {
    if (!hasFields(task, ['id', 'service', 'secret', 'accountIds'], []) ||
        !isAccountList(task.accountIds)) throw new Error('消息任务授权配置无效');
    return {...task, accountIds: [...task.accountIds]};
  });
  for (const task of configureTasks(normalized).values()) task.secret.fill(0);
  return normalized;
}

const singleAccountPaths = new Set([
  oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.tools, oceanPaths.audience,
  oceanPaths.rooms, oceanPaths.awemes, oceanPaths.report, oceanPaths.reportConfig, ...Object.values(oceanLogPaths),
]);
const pathQuotaFields = ['qps', 'qpm'];
const singleAccountQuotaFields = [...pathQuotaFields, 'accountQps', 'accountQpm'];

export function normalizeOceanReadQuotas(value) {
  if (value === undefined) return undefined;
  if (!hasFields(value, [], oceanReadPaths) || !Object.keys(value).length) {
    throw new TypeError('巨量引擎只读配额须按已支持的接口路径配置');
  }
  const normalized = {};
  for (const [path, quota] of Object.entries(value)) {
    const fields = singleAccountPaths.has(path) ? singleAccountQuotaFields : pathQuotaFields;
    if (!hasFields(quota, [], fields)) throw new TypeError('巨量引擎只读配额维度无效，接口为 ' + path);
    const entries = Object.entries(quota);
    if (!entries.length || entries.some(([, limit]) => !Number.isSafeInteger(limit) || limit < 1)) {
      throw new TypeError('巨量引擎只读配额须填写正整数，接口为 ' + path);
    }
    normalized[path] = Object.freeze(Object.fromEntries(entries));
  }
  return Object.freeze(normalized);
}

export function checkOceanReadQuotas(value) {
  const quotas = normalizeOceanReadQuotas(value);
  const report = quotas?.[oceanPaths.report];
  // 首次读齐两版、任务和两版素材要等四个间隔。留三成余量后，15 次/分至少需 24 秒，超过素材的 23 秒期限。
  const minimum = 16;
  for (const field of ['qpm', 'accountQpm']) {
    if (report?.[field] < minimum) {
      throw new TypeError('巨量引擎只读配额过低，' + oceanPaths.report + ' 的 ' + field +
        ' 至少需 ' + minimum + ' 次/分钟才能在采集期限内读齐报表');
    }
  }
  return quotas;
}

export function normalizeOrderNames(value) {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('订单主播映射配置无效');
  const entries = Object.entries(value);
  if (entries.length > maxAccounts || entries.some(([id, name]) => !handle(id) || !isOrderName(name))) {
    throw new Error('订单主播映射配置无效');
  }
  return Object.freeze(Object.assign(Object.create(null), Object.fromEntries(entries)));
}

function validateOrderAnchorIds(value, names, tokenFile) {
  if (value === undefined) return undefined;
  if (!tokenFile || !isRecord(value)) throw new Error('订单主播编号映射须使用有效配置和订单凭据');
  const available = new Set(Object.values(names ?? {}));
  for (const [id, name] of Object.entries(value)) {
    if (!isAccountId(id) || !available.delete(name) || !/\p{L}/u.test(name) || /[*＊﹡∗×●•…]/u.test(name)) {
      throw new Error('订单主播编号须与已配置的完整业务姓名一一对应');
    }
  }
  return Object.freeze(value);
}

export function validateConfig(config) {
  const optional = ['intervalMs', 'spiTasks', 'orderTokenFile', 'orderNames', 'orderAnchorIds', 'anchorLabels',
    'collectionAccountIds', 'adminDeviceIds', 'adminManagedGrants', 'stopLossAccountIds', 'creationGrants', 'oceanReadQuotas'];
  if (!hasFields(config, ['directory', 'port', 'devices'], optional) ||
      !isPrivatePath(config.directory) || !isPort(config.port) || config.port === 0 ||
      Object.hasOwn(config, 'intervalMs') && !isInterval(config.intervalMs) ||
      Object.hasOwn(config, 'collectionAccountIds') && !isCollectionAccountList(config.collectionAccountIds) ||
      Object.hasOwn(config, 'orderTokenFile') && !isPrivatePath(config.orderTokenFile)) {
    throw new Error('企业甲中心配置字段无效');
  }
  const {devices, spiTasks = [], intervalMs = 1_000, orderTokenFile = null, directory, port,
    collectionAccountIds, adminDeviceIds: admins = [], adminManagedGrants = [], stopLossAccountIds: stopLoss = [],
    creationGrants = []} = config;
  const normalized = normalizeDevices(devices, true);
  const adminDeviceIds = normalizeAdminDevices(admins, normalized, collectionAccountIds);
  const grants = normalizeAdminManagedGrants(adminManagedGrants, normalized, adminDeviceIds, collectionAccountIds, Date.now());
  const stopLossAccountIds = normalizeStopLossAccounts(stopLoss, normalized, collectionAccountIds, grants);
  const orderNames = normalizeOrderNames(config.orderNames);
  const orderAnchorIds = validateOrderAnchorIds(config.orderAnchorIds, orderNames, orderTokenFile);
  return {directory, port, intervalMs, devices, adminDeviceIds, stopLossAccountIds,
    oceanReadQuotas: checkOceanReadQuotas(config.oceanReadQuotas),
    adminManagedGrants: grants,
    creationGrants: normalizeCreationGrants(creationGrants),
    spiTasks: normalizeSpiTasks(spiTasks), orderTokenFile,
    orderNames, orderAnchorIds, anchorLabels: normalizeOrderNames(config.anchorLabels), collectionAccountIds};
}

function isPrivateInput(stat, maxBytes) {
  return stat.isFile() && [0, process.getuid()].includes(stat.uid) && stat.nlink === 1 &&
    [0o400, 0o600].includes(stat.mode & 0o7777) && stat.size > 0 && stat.size <= maxBytes;
}

export async function checkOrderCredential(path) {
  if (path === null) return;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!isPrivateInput(await file.stat(), 4098)) throw new Error();
  } catch {
    throw new Error('订单凭据文件无法读取或权限无效');
  } finally {
    await file?.close();
  }
}

export async function readServerConfig(path) {
  if (!isPrivatePath(path)) throw new Error('配置文件必须使用规范的绝对路径');
  let file, config;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!isPrivateInput(before, maxConfigBytes)) throw new Error();
    const bytes = Buffer.alloc(before.size + 1);
    let total = 0;
    for (;;) {
      const {bytesRead} = await file.read(bytes, total, bytes.length - total, total);
      total += bytesRead;
      if (bytesRead === 0 || total === bytes.length) break;
    }
    const after = await file.stat();
    if (!isPrivateInput(after, maxConfigBytes) || total !== before.size || after.size !== before.size ||
        after.ctimeMs !== before.ctimeMs) throw new Error();
    config = parseServerJson(bytes.subarray(0, total));
  } catch {
    throw new Error('企业甲中心配置文件无法读取或权限无效');
  } finally {
    await file?.close();
  }
  return validateConfig(config);
}
