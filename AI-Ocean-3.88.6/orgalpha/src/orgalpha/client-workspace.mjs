import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { clientError } from './client-analysis.mjs';
import { callCenter } from './client-center.mjs';
import { deviceScope } from './client-config.mjs';
import { monitorChange, preferences, validControlAccounts, validManualAccounts } from './preferences.mjs';
import { handle, label } from './client-validation.mjs';
import { hasFields, isAccountId, isAccountList, isFingerprint, isRecord, maxAccounts } from './client-validation.mjs';

const invalid = () => clientError(400, '请核对工作区、操作类型和请求参数');
const invalidReply = () => clientError(502, '中心返回的工作区数据无效');
const device = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const clean = value => typeof value === 'string' && value.length > 0 && value.trim() === value
  && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const roles = ['viewIds', 'controlIds', 'managedIds'];
const teamFields = ['version', 'deviceId'];
const assignment = [...teamFields, 'name', 'expiresAt', ...roles];
const anchors = ['viewAwemeIds', 'controlAwemeIds', 'managedAwemeIds'];
const binding = ['version', 'orderAnchorId', 'orderName', 'anchorName', 'accountIds', 'awemeIds', 'effectiveAt', 'confirmed'];
const intervention = ['roomId', 'accountId', 'reason'];
const independent = ['accountId', 'roomId', 'edition', 'id', 'projectId', 'budgetFen', 'limitFen', 'durationMinutes', 'enabled'];
const discoveryPageSize = 50;
const discoveryLimit = 4096;
const discoveryMaxAge = 45 * 60_000 + 1000;
const fields = new Map([
  ['overview.read', []],
  ['local.check', []],
  ['preferences.list', []],
  ['preferences.monitor', ['awemeId', 'enabled', 'version', 'accountIds']],
  ['limits.read', []],
  ['limits.save', ['version', 'manual']],
  ['team.list', []],
  ['team.preflight', assignment],
  ['team.save', assignment],
  ['team.suspend', teamFields],
  ['team.resume', teamFields],
  ['team.handover', [...teamFields, 'toDeviceId']],
  ['selection.list', []],
  ['selection.controls', []],
  ['selection.catalog', []],
  ['selection.discover', ['page']],
  ['selection.status', []],
  ['selection.refresh', ['accountIds']],
  ['selection.save', ['version', 'awemeId', 'enabled', 'accountIds']],
  ['roster.list', []],
  ['roster.sync', []],
  ['roster.save', binding],
  ['roster.remove', ['version', 'id', 'effectiveAt']],
  ['settlement.list', []],
  ['settlement.repair', ['version', 'roomId']],
  ['maintenance.list', []],
  ['maintenance.ack', ['id']],
  ['safety.list', []],
  ['safety.configure', ['accountId', 'roomId', 'roomLimitFen', 'accountLimitFen', 'maxCostFen', 'noOrderMinutes', 'durationMinutes']],
  ['safety.grant', independent],
  ['safety.trial', independent],
  ['safety.stopTrial', ['trialId']],
  ['safety.revoke', ['grantId']],
  ['safety.takeover', intervention],
  ['safety.resume', [...intervention, 'eventId', 'version']],
  ['safety.emergency', ['reason']],
  ['safety.inspect', ['requestId']],
  ['safety.resolve', ['requestId', 'reviewId', 'reason']],
]);
const optional = new Map([
  ['preferences.monitor', ['manualAccountIds', 'controlAccountIds']],
  ['selection.discover', ['version']],
  ['selection.save', ['manualAccountIds', 'controlAccountIds']],
  ['team.preflight', [...anchors, 'revokeAll']], ['team.save', [...anchors, 'revokeAll']],
  ['roster.save', ['id', 'roomId']], ['roster.remove', ['confirmed']],
  ['safety.configure', ['noOrderSpendFen']],
  ['safety.grant', ['leadFen']],
  ['safety.resolve', ['officialRecord', 'disposition']],
]);

const limitKinds = ['budgetFen', 'bidFen'];
const limitFields = ['maxValueFen', 'maxIncreaseBps', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen'];
const exclusionFields = ['short', 'watch', 'adverse', 'interference', 'closing', 'managed', 'coverage', 'invalid'];
const sampleCount = n => Number.isSafeInteger(n) && n >= 0;

function validLimitEvidence(row, changes) {
  if (!hasFields(row, ['version', 'accountDays', 'manual', 'platform', 'positive', 'neutral', 'excluded'], []) ||
      !isFingerprint(row.version) || !hasFields(row.excluded, exclusionFields, [])) return false;
  const {accountDays, manual, platform, positive, neutral, excluded} = row;
  return [accountDays, manual, platform, positive, neutral, ...Object.values(excluded)].every(sampleCount) &&
    manual + platform === changes && positive + neutral === changes && accountDays <= changes &&
    (changes === 0 || accountDays > 0);
}

function validLimits(value, partial) {
  return hasFields(value, [], limitKinds) && Object.values(value).every(row =>
    hasFields(row, partial ? [] : limitFields, partial ? limitFields : []) && Object.keys(row).length > 0 &&
    Object.entries(row).every(([key, amount]) => Number.isSafeInteger(amount) && amount > 0 &&
      (key !== 'maxIncreaseBps' || amount <= 10_000)));
}

export function validLimitReply(data, request) {
  if (!hasFields(data, ['version', 'asOf', 'days', 'defaults', 'manual', 'effective', 'samples'], ['bounds', 'evidence', 'manualLimits', 'fundAccountMode']) ||
      Object.hasOwn(data, 'fundAccountMode') && (data.fundAccountMode !== 'listed' || !data.manualLimits) ||
      Object.hasOwn(data, 'manualLimits') && (!data.bounds || !validLimits(data.manualLimits, false)) ||
      !isFingerprint(data.version) || !timestamp(data.asOf) || data.days !== 60 ||
      !validLimits(data.defaults, false) || !validLimits(data.manual, true) || !hasFields(data.samples, limitKinds, []) ||
      request.action === 'save' && !isDeepStrictEqual(data.manual, request.manual)) return false;
  if (Object.hasOwn(data, 'bounds') && !hasFields(data.bounds, limitKinds, [])) return false;
  if (Object.hasOwn(data, 'evidence') && (!data.bounds || !hasFields(data.evidence, limitKinds, []))) return false;
  const effective = {};
  for (const kind of limitKinds) {
    const sample = data.samples[kind];
    if (!hasFields(sample, ['rooms', 'changes'], []) || !Object.values(sample).every(sampleCount) ||
        data.evidence && !validLimitEvidence(data.evidence[kind], sample.changes)) return false;
    const cap = data.bounds ? data.bounds[kind] : {};
    if (cap === null) continue;
    if (!hasFields(cap, [], limitFields)) return false;
    const complete = Object.keys(cap).length === limitFields.length;
    if (Object.keys(cap).length && (!complete && !hasFields(cap, ['maxValueFen'], []) ||
        !validLimits({[kind]: cap}, true))) return false;
    if (data.bounds && !complete) continue;
    const merged = {...(complete ? cap : data.defaults[kind]), ...data.manual[kind]};
    if (Object.keys(merged).length !== limitFields.length) continue;
    for (const key of Object.keys(cap)) merged[key] = Math.min(cap[key], merged[key]);
    effective[kind] = merged;
  }
  return isDeepStrictEqual(data.effective, effective);
}

function validField(key, value) {
  if (key === 'officialRecord') return typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value) && /[a-z0-9]/iu.test(value);
  if (key === 'disposition') return ['executed', 'notExecuted'].includes(value);
  if (key === 'version') return Number.isSafeInteger(value) && value >= 0;
  if (key === 'deviceId' || key === 'toDeviceId') return device(value);
  if (key === 'expiresAt') return value === null || timestamp(value);
  if (key === 'effectiveAt') return timestamp(value);
  if (key === 'confirmed') return value === true;
  if (key === 'revokeAll') return typeof value === 'boolean';
  if (key === 'eventId') return typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
  if (key === 'enabled') return value === false;
  if (key === 'edition') return ['standard', 'marketing', 'task'].includes(value);
  if (key.endsWith('Fen')) return Number.isSafeInteger(value) && value > 0;
  if (key.endsWith('Minutes')) return Number.isInteger(value) && value > 0 && value <= 120;
  if (key === 'grantId' || key === 'reviewId' || key === 'trialId') return typeof value === 'string' && /^[a-f0-9-]{36}$/u.test(value);
  if (key === 'awemeId') return !!handle(value);
  if (['accountIds', 'manualAccountIds', 'controlAccountIds', ...roles].includes(key)) return isAccountList(value);
  if (key === 'awemeIds' || anchors.includes(key)) {
    return Array.isArray(value) && value.length <= maxAccounts && value.every(handle) && new Set(value).size === value.length;
  }
  if (key.endsWith('Id')) return isAccountId(value);
  return clean(value) && value.length <= 160;
}

function validate(body, headers) {
  if (headers['sec-fetch-site'] && headers['sec-fetch-site'][0] !== 'same-origin') {
    throw clientError(403, '仅允许本机同源页面访问工作区');
  }
  if (Object.keys(headers).some(key => key.startsWith('x-') && key !== 'x-orgalpha'
      || ['authorization', 'proxy-authorization', 'forwarded', 'cookie'].includes(key))) throw invalid();
  if (!hasFields(body, ['domain', 'request'], [])) throw invalid();
  const { domain, request } = body;
  if (typeof domain !== 'string' || !isRecord(request) || typeof request.action !== 'string') throw invalid();
  const operation = domain + '.' + request.action;
  if (operation === 'selection.refresh' && request.all === true && hasFields(request, ['action', 'all'], [])) return;
  const required = fields.get(operation);
  if (!required || !hasFields(request, ['action', ...required], optional.get(operation) ?? [])) throw invalid();
  if (operation === 'selection.discover') {
    const { page } = request;
    if (!Number.isSafeInteger(page) || page < 1 || page > Math.ceil(discoveryLimit / discoveryPageSize) ||
        (page === 1 ? Object.hasOwn(request, 'version') : !isFingerprint(request.version))) throw invalid();
    return;
  }
  if (operation === 'limits.save') {
    if (!isFingerprint(request.version) || !validLimits(request.manual, true)) throw invalid();
    return;
  }
  if (['safety.grant', 'safety.trial'].includes(operation) && (!isAccountId(request.id) ||
      (request.edition === 'standard') !== (request.id === request.projectId))) throw invalid();
  if (operation === 'safety.trial' && (request.enabled !== true || request.durationMinutes < 2 ||
      request.budgetFen > request.limitFen)) throw invalid();
  if (operation === 'safety.resume' && request.version < 1) throw invalid();
  if (operation === 'safety.resolve' && (Object.hasOwn(request, 'officialRecord') !== Object.hasOwn(request, 'disposition') ||
      request.officialRecord === request.requestId)) throw invalid();
  if (operation === 'safety.grant' && (request.durationMinutes < 2 || request.leadFen >= request.limitFen)) throw invalid();
  if (request.revokeAll && [...roles, ...anchors].some(key => request[key]?.length)) throw invalid();
  for (const [key, value] of Object.entries(request)) {
    if (operation === 'safety.trial' && key === 'enabled' || key === 'leadFen' && value === 0) continue;
    if (['selection.save', 'preferences.monitor'].includes(operation) && key === 'enabled' && typeof value === 'boolean') continue;
    if (key === 'roomId' && domain === 'roster' && value === null) continue;
    if (!validField(key, value)) throw invalid();
  }
  if (operation === 'preferences.monitor' || operation === 'selection.save' && request.manualAccountIds?.length) {
    if (!validManualAccounts(request)) throw invalid();
  }
  if (request.controlAccountIds && !validControlAccounts(request)) throw invalid();
  if ((operation === 'selection.save' && request.enabled || operation === 'preferences.monitor') && !request.accountIds.length) {
    throw clientError(400, '开启采集前请至少选择一个已授权广告户');
  }
  if (operation === 'selection.refresh' && !request.accountIds.length) throw invalid();
}

function validRefresh(refresh) {
  const counts = ['pending', 'running', 'succeeded', 'failed'];
  if (!hasFields(refresh, [...counts, 'requestedAt'], []) ||
      !counts.every(key => Number.isSafeInteger(refresh[key]) && refresh[key] >= 0)) return false;
  return timestamp(refresh.requestedAt) || refresh.requestedAt === null && counts.every(key => refresh[key] === 0);
}

function validAwemes({ verifiedAt, awemes }, action) {
  if (!Array.isArray(awemes) || awemes.length > 1200 ||
      (verifiedAt === null ? awemes.length > 0 : !timestamp(verifiedAt))) return false;
  const catalog = action === 'catalog';
  const keys = catalog ? ['awemeId', 'name', 'valid'] : ['awemeId', 'name'];
  const handles = new Set();
  for (const link of awemes) {
    if (!hasFields(link, keys, []) || !handle(link.awemeId) || handles.has(link.awemeId) ||
        label(link.name) !== link.name || (catalog ? typeof link.valid !== 'boolean' : link.name === null)) return false;
    handles.add(link.awemeId);
  }
  return true;
}

function validCatalog(accounts) {
  if (!Array.isArray(accounts) || !isAccountList(accounts.map(row => row?.accountId))) return false;
  for (const row of accounts) {
    if (!hasFields(row, ['accountId', 'name', 'verifiedAt', 'awemes'], ['batchAt']) || label(row.name) !== row.name ||
        row.batchAt !== undefined && (!timestamp(row.batchAt) || !row.verifiedAt || row.batchAt <= row.verifiedAt) ||
        !validAwemes(row, 'catalog')) return false;
  }
  return true;
}

const discoveryName = value => typeof value === 'string' && label(value) === value;
const discoveryFields = ['accountId', 'name', 'previousName', 'inProject', 'changedAt', 'verifiedAt', 'failed', 'awemes'];

export function validDiscoveryReply(data, request) {
  if (!hasFields(data, ['tenant', 'version', 'page', 'total', 'generatedAt', 'expiresAt', 'accounts'], [])) return false;
  const { tenant, version, page, total, generatedAt, expiresAt, accounts } = data;
  if (tenant !== 'orgalpha' || !isFingerprint(version) || page !== request.page ||
      page > 1 && version !== request.version || !Number.isSafeInteger(total) || total < 0 || total > discoveryLimit ||
      !timestamp(generatedAt) || !timestamp(expiresAt) || expiresAt <= generatedAt ||
      expiresAt - generatedAt > discoveryMaxAge) return false;
  const remaining = total - (page - 1) * discoveryPageSize;
  if (page > 1 && remaining <= 0 || !Array.isArray(accounts) || accounts.length !== Math.min(discoveryPageSize, remaining) ||
      !isAccountList(accounts.map(row => row?.accountId))) return false;
  for (const row of accounts) {
    if (!hasFields(row, discoveryFields, []) || !discoveryName(row.name) ||
        row.previousName !== null && !discoveryName(row.previousName) ||
        typeof row.inProject !== 'boolean' || typeof row.failed !== 'boolean' ||
        row.changedAt !== null && (!timestamp(row.changedAt) || row.changedAt > generatedAt) ||
        !validAwemes(row, 'discover')) return false;
  }
  return true;
}

function validRoomTiming(timing, accounts) {
  const numbers = ['batchSize', 'intervalMs', 'accountIntervalMs', 'nextStartMs', 'durationMs', 'samples'];
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  if (!hasFields(timing, [...numbers, 'accounts'], []) || !numbers.every(key => valid(timing[key])) ||
      ![4, 10].includes(timing.batchSize) || !timing.intervalMs || !timing.accountIntervalMs ||
      !Array.isArray(timing.accounts) || timing.accounts.length > accounts.length) return false;
  const ids = new Set(accounts.map(row => row.accountId));
  return timing.accounts.every(row =>
    hasFields(row, ['accountId', 'kind', 'pages', 'nextStartMs', 'intervalMs'], []) && ids.delete(row.accountId) &&
    ['pending', 'managed', 'live', 'monitor', 'idle'].includes(row.kind) &&
    valid(row.pages) && valid(row.nextStartMs) && valid(row.intervalMs) && row.intervalMs > 0);
}

function validSelection(data, request) {
  if (request.action === 'discover') return validDiscoveryReply(data, request);
  if (request.action === 'refresh' || request.action === 'status') {
    return hasFields(data, ['refresh'], []) && validRefresh(data.refresh);
  }
  const catalog = request.action === 'catalog';
  const keys = catalog ? ['version', 'entries', 'accounts', 'refresh'] : ['version', 'entries'];
  if (!hasFields(data, keys, catalog ? ['roomTiming'] : []) || !validField('version', data.version) ||
      !Array.isArray(data.entries)) return false;
  const entries = new Map();
  for (const row of data.entries) {
    if (!handle(row?.awemeId) || entries.has(row.awemeId) || !isAccountList(row.accountIds)) return false;
    if (request.action === 'controls') {
      if (!hasFields(row, ['awemeId', 'accountIds'], [])) return false;
    } else if (!hasFields(row, ['awemeId', 'enabled', 'accountIds'], ['manualAccountIds']) ||
        typeof row.enabled !== 'boolean' || !row.accountIds.length || !validManualAccounts(row)) return false;
    entries.set(row.awemeId, row);
  }
  if (request.action === 'list' || request.action === 'controls') return true;
  if (catalog) return validRefresh(data.refresh) && validCatalog(data.accounts) &&
    (!Object.hasOwn(data, 'roomTiming') || validRoomTiming(data.roomTiming, data.accounts));
  if (data.version !== request.version && data.version !== request.version + 1) return false;
  const saved = entries.get(request.awemeId);
  if (!request.accountIds.length) return !saved;
  const requested = new Set(request.accountIds);
  if (request.manualAccountIds) {
    const manual = new Set(request.manualAccountIds);
    const received = saved?.manualAccountIds ?? [];
    if (received.length !== manual.size || !received.every(id => manual.has(id))) return false;
  }
  return saved?.enabled === request.enabled && saved.accountIds.length === requested.size &&
    saved.accountIds.every(id => requested.has(id));
}

function validOperator(operator) {
  if (!hasFields(operator, ['deviceId', 'name', 'status', 'expiresAt', 'expiring', ...roles], ['requiresPolicy'])
      || !device(operator.deviceId) || !clean(operator.name) || !['active', 'suspended', 'expired'].includes(operator.status)
      || !validField('expiresAt', operator.expiresAt) || typeof operator.expiring !== 'boolean'
      || operator.requiresPolicy !== undefined && typeof operator.requiresPolicy !== 'boolean'
      || !roles.every(key => isAccountList(operator[key]))) return false;
  const view = new Set(operator.viewIds), control = new Set(operator.controlIds);
  return operator.controlIds.every(id => view.has(id)) && operator.managedIds.every(id => control.has(id));
}

function checkReply(value, token) {
  if (typeof value === 'string' && (value === token || value.includes('Bearer ' + token)
      || token.length >= 16 && value.includes(token))) throw invalidReply();
  if (typeof value === 'number' && !Number.isFinite(value)) throw invalidReply();
  if (value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (token.length >= 16 && key.includes(token) ||
        /^(?:__proto__|prototype|constructor|authorization|cookie|headers|profileId|principal|token|tokenHash|accessToken|refreshToken|secret)$/iu.test(key)) {
      throw invalidReply();
    }
    checkReply(item, token);
  }
}

async function centerRequest(connection, domain, request, signal, timing) {
  const body = { action: 'workspace', domain, request };
  const result = await callCenter(connection, '/api/control', body, signal, undefined, undefined, timing);
  const { data } = result;
  checkReply(data, connection.token);
  if (domain === 'limits' && !validLimitReply(data, request)) throw invalidReply();
  if (domain === 'selection' && !validSelection(data, request)) throw invalidReply();
  if (domain === 'overview' && (!hasFields(data, ['release', 'admin', 'asOf', 'operator'], ['serviceIssue'])
      || Object.hasOwn(data, 'serviceIssue') && !['directory', 'collector', 'expired'].includes(data.serviceIssue)
      || data.release !== '2.1' || typeof data.admin !== 'boolean' || !timestamp(data.asOf)
      || !validOperator(data.operator) || data.admin && data.operator.status !== 'active')) {
    throw invalidReply();
  }
  return result;
}

async function browserAvailable(signal) {
  for (const directory of new Set(process.env.PATH?.split(delimiter))) {
    signal.throwIfAborted();
    if (!isAbsolute(directory)) continue;
    const file = join(directory, 'ego-browser');
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return true;
    } catch { continue; }
  }
  return false;
}

export function createClientWorkspace({ connection, profileId, gptConnected, directory, readState }) {
  async function check(signal) {
    const timing = { clockReady: false };
    const center = connection && centerRequest(connection, 'overview', { action: 'read' }, signal, timing)
      .then(({ data }) => data.operator.status === 'active')
      .catch(() => false);
    const [available, connected, ready] = await Promise.all([browserAvailable(signal), gptConnected().catch(() => false), center]);
    signal.throwIfAborted();
    return { release: '2.1', profileConfigured: profileId !== null, browserAvailable: available,
      centerReady: ready === true, gptConnected: connected, clockReady: timing.clockReady };
  }

  async function dispatch(body, signal, headers) {
    signal.throwIfAborted();
    validate(body, headers);
    const { domain, request } = body;
    if (domain === 'local') return { ok: true, data: await check(signal) };
    if (!connection) throw clientError(503, '请先配置企业甲中心地址和设备令牌');
    if (domain === 'preferences') return { ok: true, data: await localPreferences(request, signal) };
    return centerRequest(connection, domain, request, signal, undefined);
  }

  async function localPreferences(request, signal) {
    const { data } = await centerRequest(connection, 'overview', { action: 'read' }, signal, undefined);
    if (!data.admin || data.operator.expiresAt !== null && data.operator.expiresAt <= data.asOf) {
      throw clientError(403, '仅管理员可以管理主播配置');
    }
    const state = await readState('summary', signal);
    signal.throwIfAborted();
    const context = { directory, scope: deviceScope(connection, 'preferences'), overview: data, state, request };
    if (state.demo || data.operator.expiresAt !== null && data.operator.expiresAt <= state.asOf) {
      throw clientError(403, '需要有效的管理员权限。');
    }
    const unified = Number.isSafeInteger(state.health.selectedAccountCount);
    if (unified || Array.isArray(state.monitoredAwemeIds) || state.accounts.some(row => row.collectionStatus !== undefined)) {
      const selected = await centerRequest(connection, 'selection', { action: 'catalog' }, signal);
      context.selection = selected.data;
      context.catalog = selected.data.accounts;
    }
    if (request.action === 'monitor') {
      const change = monitorChange(context);
      if (change.controlAccountIds) {
        if (unified) throw clientError(400, '调控权限由团队分配，请在团队设置中核对。');
        const current = await centerRequest(connection, 'selection', { action: 'controls' }, signal);
        if (current.data.version !== change.version) throw clientError(409, '主播配置已变更，请重新读取。');
      }
      try {
        const saved = await centerRequest(connection, 'selection', change, signal);
        context.selection = {...saved.data, roomTiming: context.selection.roomTiming};
      } catch (error) {
        if (error.status === 400 && change.controlAccountIds) {
          throw clientError(400, '中心未接受调控设置，请核对中心版本及所选广告户。');
        }
        if (error.status === 400 && change.manualAccountIds?.length) {
          throw clientError(400, '中心未接受未关联户设置，请核对中心是否已升级。本次勾选已保留。');
        }
        throw error;
      }
    }
    if (context.selection && !unified) {
      try {
        const controls = await centerRequest(connection, 'selection', { action: 'controls' }, signal);
        context.controls = controls.data;
      } catch (error) {
        if (![400, 404].includes(error.status) || request.controlAccountIds) throw error;
      }
    }
    signal.throwIfAborted();
    return preferences(context);
  }

  return { dispatch };
}
