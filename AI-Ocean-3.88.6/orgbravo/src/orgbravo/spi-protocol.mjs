import {createHmac, timingSafeEqual} from 'node:crypto';

export const spiPath = '/bridge/public/spi/oceanengine/orgbravo/';
export const orgbravoAppId = '9000000000000102';
export const replayWindowMs = 5 * 60_000;
export const maxBodyBytes = 1024 * 1024;

const typedAccount = {account: 'account_id', app: 'root'};
const eventAccount = {account: 'user_id'};
const reportAccount = {account: 'user_id', topAccount: true};
const marketingReport = {topAccount: true, app: 'data'};

const services = new Map([
  ['status.stdproject.realtime', {...typedAccount, kind: 'standard', event: 'PROJECT_STATUS_CHANGE', ids: 'project_ids'}],
  ['settings.stdproject.realtime', {...typedAccount, kind: 'standard', ids: 'project_ids'}],
  ['report.stdproject.activeprogram', {...reportAccount, kind: 'standard', event: 'PROJECT', ids: 'project_ids'}],
  ['report.stdschedule.activeprogram', {...reportAccount, kind: 'tasks', event: 'SCHEDULE', ids: 'schedule_ids'}],
  ['report.stdmaterial.activeprogram', {...reportAccount, kind: 'materials', ids: 'material_ids'}],
  ['status.project.material.realtime', {...typedAccount, kind: 'materials', project: true}],
  ['status.project.realtime', {...eventAccount, kind: 'marketing', event: 'PROJECT_STATUS_CHANGE', ids: 'project_ids'}],
  ['status.promotion.realtime', {...eventAccount, kind: 'marketing', event: 'PROMOTION_STATUS_CHANGE', ids: 'promotion_ids'}],
  ['settings.project.realtime', {...typedAccount, kind: 'marketing', ids: 'project_id'}],
  ['settings.promotion.realtime', {...typedAccount, kind: 'marketing', ids: 'promotion_id'}],
  ['report.project.activeprogram', {...marketingReport, kind: 'marketing', ids: 'project_ids'}],
  ['report.promotion.activeprogram', {...marketingReport, kind: 'marketing', ids: 'promotion_ids'}],
  ['report.material.activeprogram', {...marketingReport, kind: 'materials', ids: 'material_ids'}],
  ['status.material.ad.realtime', {...eventAccount, kind: 'materials', event: ['CREATE', 'DELETE'], ids: 'material_ids'}],
]);

export const spiServices = Object.freeze([...services.keys()]);

export class SpiRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const invalid = () => new SpiRequestError(400, '订阅消息格式无效');
const denied = () => new SpiRequestError(403, '订阅消息超出授权范围');
const noSignature = () => new SpiRequestError(401, '订阅消息签名无效');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDecimalId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/u.test(value);

function readId(value) {
  const id = typeof value === 'bigint' ? String(value) : value;
  if (!isDecimalId(id)) throw invalid();
  return id;
}

function readIds(values) {
  if (!Array.isArray(values) || values.length > 4096) throw invalid();
  return [...new Set(values.map(readId))];
}

export function configureTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length > 512) throw new TypeError('订阅任务配置无效');
  const byId = new Map();
  const secrets = new Set();
  for (const task of tasks) {
    if (!isRecord(task) || !isDecimalId(task.id) || byId.has(task.id) || !services.has(task.service) ||
        typeof task.secret !== 'string' || !task.secret.length || task.secret.length > 4096 ||
        !Array.isArray(task.accountIds) || !task.accountIds.length || task.accountIds.length > 1024 ||
        !Array.from(task.accountIds).every(isDecimalId)) {
      throw new TypeError('订阅任务授权配置无效');
    }
    const accounts = new Set(task.accountIds);
    if (accounts.size !== task.accountIds.length) throw new TypeError('订阅任务广告户重复');
    const secret = Buffer.from(task.secret, 'utf8');
    const secretKey = secret.toString('hex');
    if (secrets.has(secretKey)) throw new TypeError('订阅任务须使用独立验证密钥');
    secrets.add(secretKey);
    byId.set(task.id, {service: task.service, kind: services.get(task.service).kind, secret, accounts});
  }
  return byId;
}

function checkKeys(json) {
  const containerKeys = [];
  const tokens = /("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/gu;
  for (const [token, key] of json.matchAll(tokens)) {
    if (key !== undefined) {
      const keys = containerKeys.at(-1);
      const name = JSON.parse(key);
      if (!keys || keys.has(name)) throw invalid();
      keys.add(name);
    } else if (token === '{' || token === '[') {
      if (containerKeys.length === 64) throw invalid();
      containerKeys.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      containerKeys.pop();
    }
  }
}

export function parseSpiJson(json) {
  try {
    const result = JSON.parse(json, (_key, value, context) => {
      if (typeof value === 'number' && /^-?(?:0|[1-9][0-9]{0,31})$/u.test(context.source)) {
        return context.source === '-0' ? JSON.rawJSON('-0') : BigInt(context.source);
      }
      return value;
    });
    checkKeys(json);
    if (isRecord(result)) return result;
  } catch {
    throw invalid();
  }
  throw invalid();
}

export function challengeValue(value, query) {
  const decimal = /^-?(?:0|[1-9][0-9]{0,31})$/u;
  if (query && typeof value === 'string' && decimal.test(value)) return JSON.rawJSON(value);
  if (typeof value === 'bigint') return JSON.rawJSON(String(value));
  if (typeof value === 'string' && decimal.test(value)) return value;
  if (JSON.isRawJSON(value)) return value;
  throw new SpiRequestError(400, '地址验证随机数无效');
}

function readTimestamp(value, allowSeconds) {
  const decimal = readId(value);
  if (allowSeconds && decimal.length === 10) return Number(decimal) * 1000;
  if (decimal.length === 13) return Number(decimal);
  throw invalid();
}

function identifyAccount(spec, message, data) {
  const advertised = Object.hasOwn(message, 'advertiser_ids') ? readIds(message.advertiser_ids) : [];
  if (Object.hasOwn(message, 'advertiser_ids') && message.advertiser_ids.length !== 1) throw invalid();
  if (spec.topAccount && advertised.length !== 1) throw invalid();
  const accountId = spec.account ? readId(data[spec.account]) : advertised[0];
  for (const claimed of [
    ...advertised,
    ...['account_id', 'user_id'].filter(key => Object.hasOwn(data, key)).map(key => readId(data[key])),
  ]) {
    if (claimed !== accountId) throw denied();
  }
  if (spec.account === 'account_id' && data.account_type !== 'ADVERTISER') throw denied();
  return accountId;
}

function identifyScope(spec, data) {
  const content = spec.app === 'data' ? data : data.content;
  if (!isRecord(content)) throw invalid();
  if (spec.event && ![].concat(spec.event).includes(data.event)) throw invalid();

  const ids = spec.ids ? readIds(content[spec.ids]) : [];
  let projectIds = ['project_id', 'project_ids'].includes(spec.ids) ? ids : [];
  const taskIds = spec.ids === 'schedule_ids' ? ids : [];
  if (spec.project || spec.kind === 'tasks') projectIds = [readId(content.project_id)];
  if (spec.ids === 'material_ids' && Object.hasOwn(content, 'project_id')) {
    projectIds = [readId(content.project_id)];
  }
  if (spec.ids === 'material_ids' && Object.hasOwn(content, 'project_ids')) {
    projectIds = [...new Set([...projectIds, ...readIds(content.project_ids)])];
  }
  return {projectIds, taskIds, ids};
}

export function authenticateEvent(message, raw, signatures, appId, tasks, now) {
  const subscribeId = readId(message.subscribe_task_id);
  const task = tasks.get(subscribeId);
  if (!task || signatures.length !== 1 || !/^[0-9a-f]{64}$/u.test(signatures[0])) throw noSignature();
  const mac = createHmac('sha256', task.secret).update(raw).digest();
  if (!timingSafeEqual(mac, Buffer.from(signatures[0], 'hex'))) throw noSignature();
  if (message.service_label !== task.service) throw denied();
  const spec = services.get(task.service);
  const data = typeof message.data === 'string' ? parseSpiJson(message.data) : message.data;
  if (!isRecord(data)) throw invalid();
  if ((spec.app === 'root' || Object.hasOwn(message, 'app_id')) && readId(message.app_id) !== appId) throw denied();
  if ((spec.app === 'data' || Object.hasOwn(data, 'app_id')) && readId(data.app_id) !== appId) throw denied();

  const accountId = identifyAccount(spec, message, data);
  if (!task.accounts.has(accountId)) throw denied();

  const timestamp = readTimestamp(message.timestamp, false);
  const publishedAt = readTimestamp(message.publish_time, true);
  if (Math.abs(timestamp - now) > replayWindowMs || publishedAt > timestamp + replayWindowMs) {
    throw new SpiRequestError(400, '订阅消息时间超出有效范围');
  }
  const nonce = typeof message.nonce === 'bigint' ? String(message.nonce) : message.nonce;
  const messageId = typeof message.message_id === 'bigint' ? String(message.message_id) : message.message_id;
  if (typeof nonce !== 'string' || !/^-?(?:0|[1-9][0-9]{0,31})$/u.test(nonce) ||
      typeof messageId !== 'string' || !/^[^\p{C}\s]{1,256}$/u.test(messageId)) throw invalid();

  const {projectIds, taskIds, ids} = identifyScope(spec, data);
  return {
    subscribeId, service: task.service, accountId, kind: spec.kind, messageId, timestamp, nonce,
    publishedAt, projectIds, taskIds, ids,
  };
}
