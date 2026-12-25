import {createHash} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {createConnection} from 'node:net';
import {createOceanThrottle, retryDelay} from './ocean-throttle.mjs';
import {deliverySocket, grantVersion, isOceanReadDenied, readBounded, socketTarget, validOceanGrant} from './ocean-transport.mjs';
import {isAmountFen, isTaskRate} from './operations-evidence.mjs';
import {hasFields, isAccountId, isPort, parseServerJson} from './server-config.mjs';
import {orgalphaAppId} from './spi-protocol.mjs';

const factoryKeys = ['appId', 'socketPath', 'now'];
const inputKeys = ['accountId', 'edition', 'projectId', 'id', 'layer', 'signal'];
const rateCodes = new Set([40100, 40110, 40130]);
const throttleOptions = {concurrency: 3, pathIntervalMs: 220, waitMs: 1_000, queueLimit: 12};
const productionThrottle = createOceanThrottle(throttleOptions);
const responseLimit = 64 * 1024;
const int64Id = value => isAccountId(value) && BigInt(value) <= 9223372036854775807n;

export const controlRoutes = Object.freeze({
  projectStatus: 'project/status/update',
  promotionStatus: 'promotion/status/update',
  taskStatus: 'oc_project/tools_audience/status/update',
  standardEdit: 'std_project/update',
  promotionBudget: 'promotion/budget/update',
  promotionBid: 'promotion/bid/update',
  taskEdit: 'oc_project/tools_audience/update',
});

function yuan(fen) {
  if (!isAmountFen(fen)) throw new TypeError('金额须为可精确换算的正整数分');
  const digits = String(fen).padStart(3, '0');
  return JSON.rawJSON(digits.slice(0, -2) + '.' + digits.slice(-2));
}

function updateFields(input) {
  const {edition, enabled, rate, budgetFen, budgetMode, bidFen, bidField} = input;
  const task = edition === 'task';
  if (hasFields(input, [...inputKeys, 'enabled'], []) && typeof enabled === 'boolean') {
    return {opt_status: enabled ? 'ENABLE' : 'DISABLE'};
  }
  if (hasFields(input, [...inputKeys, 'rate'], []) && task && isTaskRate(rate)) {
    return {delivery_setting: {cpa_bid_rate: rate}};
  }
  if (hasFields(input, [...inputKeys, 'budgetFen', 'budgetMode'], [])) {
    const budget = yuan(budgetFen);
    const valid = task ? budgetMode === 'BUDGET_MODE_SET' && budgetFen >= 10_000 :
      ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(budgetMode);
    if (!valid) throw new TypeError('预算金额或预算模式无效');
    return {budget_mode: budgetMode, budget};
  }
  if (hasFields(input, [...inputKeys, 'bidFen', 'bidField'], [])) {
    const bid = yuan(bidFen);
    if (task && bidField === 'cpa_bid') return {delivery_setting: {cpa_bid: bid}};
    if (!task && ['bid', 'cpa_bid'].includes(bidField)) {
      return edition === 'marketing' ? {bid} : {[bidField]: bid};
    }
  }
  throw new TypeError('单次调控只能指定一个对象和一种有效操作');
}

export function controlRequest(input) {
  const {accountId, edition, projectId, id, layer, signal} = input ?? {};
  if (![accountId, projectId, id].every(int64Id) || (edition === 'standard') !== (projectId === id) ||
      !(signal instanceof AbortSignal)) throw new TypeError('调控参数无效');
  const fields = updateFields(input);
  const status = Object.hasOwn(fields, 'opt_status');
  const target = layer === 'project' ? projectId : id;
  const rawId = JSON.rawJSON(target);
  const job = (route, key, payload) => ({
    path: '/open_api/v3.0/' + route + '/', accountId, id: target, signal, key,
    body: JSON.stringify({advertiser_id: JSON.rawJSON(accountId), ...payload}),
  });
  if (edition === 'task' && layer === 'task') {
    if (status) return job(controlRoutes.taskStatus, 'schedule', {data: [{schedule_ids: [rawId], ...fields}]});
    return job(controlRoutes.taskEdit, 'taskEdit', {schedule_id: rawId, ...fields});
  }
  if (edition === 'marketing' && layer === 'promotion') {
    const route = status ? controlRoutes.promotionStatus :
      Object.hasOwn(fields, 'budget') ? controlRoutes.promotionBudget : controlRoutes.promotionBid;
    return job(route, 'promotion', {data: [{promotion_id: rawId, ...fields}]});
  }
  if (layer === 'project' && (edition === 'standard' || edition === 'marketing' && fields.opt_status === 'ENABLE')) {
    if (status) return job(controlRoutes.projectStatus, 'project', {data: [{project_id: rawId, ...fields}]});
    return job(controlRoutes.standardEdit, 'standardEdit', {project_id: rawId, ...fields});
  }
  throw new TypeError('调控对象与操作层级不符');
}

function exactJson(bytes) {
  // 先拒绝重复字段，再从原始数字文本读取 int64，避免相邻 ID 舍入成同一个值。
  parseServerJson(bytes);
  return JSON.parse(bytes.toString('utf8'), function (key, value, context) {
    if (typeof value !== 'number') return value;
    if (key.endsWith('_id') && key !== 'request_id' || Array.isArray(this)) {
      if (!int64Id(context.source)) throw new Error();
      return context.source;
    }
    if (!Number.isSafeInteger(value) || context.source !== String(value)) throw new Error();
    return value;
  });
}

async function grantFor({socketPath, appId, now}, deadline) {
  const path = await socketTarget(socketPath);
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2_000)]);
  signal.throwIfAborted();
  const socket = createConnection({path, signal});
  const grant = exactJson(await readBounded(socket, 16_384));
  if (!validOceanGrant(grant, appId, now())) throw new Error();
  return grant;
}

function receipt(envelope, {accountId, id, key}) {
  const matches = value => !Object.hasOwn(value, 'advertiser_id') || value.advertiser_id === accountId;
  const data = envelope?.data;
  if (!hasFields(envelope, ['code', 'request_id', 'data'], ['message', 'advertiser_id']) ||
      envelope.code !== 0 || typeof envelope.request_id !== 'string' || !/^[\w.-]{1,128}$/u.test(envelope.request_id) ||
      Object.hasOwn(envelope, 'message') && typeof envelope.message !== 'string' || !matches(envelope)) throw new Error();
  if (key === 'standardEdit') {
    const optional = ['advertiser_id', 'error_keywords_list', 'supplementary_agreement_info', 'task_id'];
    if (!hasFields(data, ['project_id'], optional) || !matches(data) || data.project_id !== id) throw new Error();
    const errors = data.error_keywords_list ?? [];
    if (!Array.isArray(errors) || errors.length ||
        Object.hasOwn(data, 'task_id') && !int64Id(data.task_id) ||
        Object.hasOwn(data, 'supplementary_agreement_info') && data.supplementary_agreement_info !== '') throw new Error();
    return {ok: true};
  }
  if (key === 'taskEdit') {
    // 任务编辑成功时 data 可为空对象，由中心按原任务独立回读。
    if (!hasFields(data, [], ['advertiser_id', 'schedule_id']) || !matches(data) ||
        Object.hasOwn(data, 'schedule_id') && data.schedule_id !== id ||
        envelope.message !== undefined && !/^(?:OK|SUCCESS)$/iu.test(envelope.message)) throw new Error();
    return {ok: true};
  }
  const failures = key === 'schedule' ? 'error_list' : 'errors';
  const ids = key + '_ids';
  if (!hasFields(data, [], [ids, failures, 'advertiser_id']) || !matches(data)) throw new Error();
  const accepted = Object.hasOwn(data, ids) ? data[ids] : [];
  const errors = Object.hasOwn(data, failures) ? data[failures] : [];
  // 单任务启停成功时可能只返回空错误列表，中心仍须按原任务 ID 独立回读。
  if (key === 'schedule' && envelope.message === 'OK' && !Object.hasOwn(envelope, 'advertiser_id') &&
      hasFields(data, ['error_list'], []) && Array.isArray(errors) && errors.length === 0) return {ok: true};
  if (!Array.isArray(accepted) || !Array.isArray(errors) || accepted.length + errors.length !== 1) throw new Error();
  if (accepted[0] === id) return {ok: true};
  const error = errors[0];
  if (hasFields(error, [key + '_id', 'error_message'], ['advertiser_id']) && matches(error) &&
      error[key + '_id'] === id && typeof error.error_message === 'string' && error.error_message.trim()) {
    return {ok: false};
  }
  throw new Error();
}

export function controlReceipt(bytes, job, coolDown, authorization) {
  const envelope = exactJson(bytes);
  if (rateCodes.has(envelope?.code)) coolDown();
  if (isOceanReadDenied(envelope)) authorization?.deny();
  const result = receipt(envelope, job);
  const implicit = job.key === 'taskEdit' && !envelope.data.schedule_id ||
    job.key === 'schedule' && result.ok && !envelope.data.schedule_ids?.length;
  authorization?.capture({requestId: envelope.request_id, code: envelope.code, accepted: result.ok, objectId: job.id,
    responseHash: createHash('sha256').update(bytes).digest('hex'), ...(implicit && {implicit: true})});
  return result;
}

async function post(config, port, throttle, job, deadline, markStart, grant, authorization) {
  const send = port === null ? httpsRequest : httpRequest;
  const origin = port === null ? 'https://api.oceanengine.com' : 'http://127.0.0.1:' + port;
  const headers = {
    Accept: 'application/json', 'Accept-Encoding': 'identity', 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(job.body), 'Access-Token': grant.access_token,
  };
  const at = config.now();
  if (!validOceanGrant(grant, config.appId, at)) return {ok: false};
  const remaining = grant.access_token_expires_at - at;
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(Math.min(remaining, 6_000))]);
  throttle.check();
  signal.throwIfAborted();
  markStart();
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      send(origin + job.path, {method: 'POST', headers, signal, agent: false, rejectUnauthorized: true}, resolve)
        .once('finish', () => authorization?.delivered()).once('error', reject).end(job.body);
    });
    const {statusCode, headers: reply} = response;
    if (statusCode === 401 || statusCode === 403) authorization?.deny();
    const coolDown = () => throttle.coolDown(retryDelay(reply['retry-after']));
    if (statusCode === 429) coolDown();
    if (statusCode !== 200 || reply['content-encoding'] && reply['content-encoding'] !== 'identity' ||
        Number(reply['content-length']) > responseLimit) throw new Error();
    const bytes = await readBounded(response, responseLimit);
    if (!response.complete || bytes.includes(grant.access_token)) throw new Error();
    const result = controlReceipt(bytes, job, coolDown, authorization);
    if (!validOceanGrant(grant, config.appId, config.now()) || signal.aborted) throw new Error();
    return result;
  } finally {
    response?.destroy();
  }
}

function createWriter({appId, socketPath, now}, port, throttle) {
  if (appId !== orgalphaAppId || typeof now !== 'function' || typeof socketPath !== 'string' ||
      (port === null) !== (socketPath === deliverySocket)) throw new TypeError('调控须使用企业甲应用及指定交付套接字');
  const config = {appId, socketPath, now};
  return async function write(input, authorization) {
    const job = controlRequest(input);
    if (port === null && (typeof authorization?.check !== 'function' || typeof authorization.deny !== 'function' ||
        typeof authorization.capture !== 'function' || typeof authorization.beforeSend !== 'function' ||
        typeof authorization.delivered !== 'function' ||
        !Number.isSafeInteger(authorization.deadlineAt))) {
      throw new TypeError('缺少企业甲调控授权');
    }
    const deadline = AbortSignal.any([job.signal, AbortSignal.timeout(8_000)]);
    let submitted = false;
    try {
      return await throttle.run(job.path, deadline, async markStart => {
        if (port === null) await authorization.check();
        const grant = await grantFor(config, deadline);
        if (port === null) {
          const {revision, expiresAt} = grantVersion(grant, authorization.salt);
          if (revision !== authorization.revision || expiresAt !== authorization.expiresAt) {
            authorization.deny();
            return {ok: false};
          }
        }
        return post(config, port, throttle, job, deadline, () => {
          markStart();
          if (port === null) {
            authorization.beforeSend();
            if (now() >= Math.min(authorization.deadlineAt, grant.access_token_expires_at)) {
              throw new Error('企业甲调控授权已过期');
            }
          }
          deadline.throwIfAborted();
          submitted = true;
        }, grant, authorization);
      });
    } catch {
      if (!submitted) return {ok: false};
      throw new Error('巨量引擎调控回执待核，请按原请求只读复核');
    }
  };
}

export function createOrgalphaWriter(options) {
  if (!hasFields(options, factoryKeys, [])) throw new TypeError('企业甲调控配置字段无效');
  return createWriter(options, null, productionThrottle);
}

export function createLoopbackWriter(options) {
  const port = options?.port;
  if (!hasFields(options, [...factoryKeys, 'port'], []) || !isPort(port) || !port) {
    throw new TypeError('本机回环调控测试配置无效');
  }
  return createWriter(options, port, createOceanThrottle(throttleOptions));
}
