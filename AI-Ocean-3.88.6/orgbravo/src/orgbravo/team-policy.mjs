import {handle} from './ocean-data.mjs';
import {devicePrincipal, hasFields, isAccountList, maxAccounts} from './server-config.mjs';

const roles = ['view', 'control', 'managed'];
const required = ['action', 'version', 'deviceId', 'name', 'expiresAt', ...roles.map(role => role + 'Ids')];
const optional = ['revokeAll', ...roles.map(role => role + 'AwemeIds')];
const oneWeek = 7 * 86_400_000;
const unique = values => [...new Set(values)];
const intersect = (ids, allowed) => ids.filter(id => allowed.has(id));
const deadline = (a, b) => a == null ? b : b == null ? a : Math.min(a, b);

export function teamError(status, publicMessage) {
  return Object.assign(new Error(publicMessage), {status, publicMessage});
}

export function deviceLimit(device, collection, adminManagedIds) {
  const maxViewIds = collection ? intersect(device.accountIds, collection) : [...device.accountIds];
  const maxControlIds = intersect(adminManagedIds ?? device.controlAccountIds, new Set(maxViewIds));
  return {deviceId: device.id, principal: devicePrincipal(device), maxViewIds, maxControlIds, deviceExpiresAt: device.expiresAt};
}

export function selectedLimit(limit, policy, pairs, business) {
  if (!pairs && !business) return limit;
  const blocked = new Set(), hidden = new Set();
  const bindings = policy.principal === limit.principal ? policy.bindings : [];
  for (const {role, accountId, awemeId} of bindings) {
    const visible = business?.get(accountId);
    if (business && (visible?.size !== 1 || !visible.has(awemeId))) {
      if (role === 'view') hidden.add(accountId);
      blocked.add(accountId);
    }
    const selected = pairs?.get(accountId);
    if (pairs && (selected?.size !== 1 || !selected.has(awemeId))) blocked.add(accountId);
  }
  const maxViewIds = business ? limit.maxViewIds.filter(id => business.get(id)?.size && !hidden.has(id)) : limit.maxViewIds;
  const maxControlIds = limit.maxControlIds.filter(id => !blocked.has(id) && (!business || business.get(id)?.size) &&
    (!pairs || pairs.get(id)?.size));
  return {...limit, maxViewIds, maxControlIds};
}

export function initialPolicy(limit, requireManagedPolicy) {
  const {deviceId, principal, maxViewIds, maxControlIds} = limit;
  return {deviceId, principal, name: deviceId, suspended: false, expiresAt: null,
    viewIds: maxViewIds, controlIds: maxControlIds, managedIds: requireManagedPolicy ? [] : maxControlIds, bindings: []};
}

export function scopeOf(limit, policy, owners) {
  const {deviceId, principal, maxViewIds, maxControlIds, deviceExpiresAt} = limit;
  const suspended = policy.suspended || policy.principal !== principal;
  const expiresAt = deadline(policy.expiresAt, deviceExpiresAt);
  const blocked = new Set();
  for (const {role, accountId, awemeId} of policy.bindings) {
    if (owners.get(accountId) !== awemeId) blocked.add(role + ':' + accountId);
  }
  const available = (role, ids, allowed) => ids.filter(id => allowed.has(id) && !blocked.has(role + ':' + id));
  const accountIds = available('view', policy.viewIds, new Set(maxViewIds));
  const writable = new Set(intersect(accountIds, new Set(maxControlIds)));
  const controlAccountIds = available('control', policy.controlIds, writable);
  const managedAccountIds = available('managed', policy.managedIds, new Set(controlAccountIds));
  return {id: deviceId, principal, name: policy.name, suspended, expiresAt, deviceExpiresAt,
    accountIds, controlAccountIds, managedAccountIds};
}

export function operator(grant, at) {
  const {id: deviceId, name, expiresAt, suspended, accountIds, controlAccountIds, managedAccountIds, requiresPolicy} = grant;
  const expired = expiresAt !== null && expiresAt <= at;
  const status = expired ? 'expired' : suspended ? 'suspended' : 'active';
  return {deviceId, name, status, expiresAt, expiring: !expired && expiresAt !== null && expiresAt - at <= oneWeek,
    viewIds: [...accountIds], controlIds: [...controlAccountIds], managedIds: [...managedAccountIds], requiresPolicy};
}

export function anchorDirectory(summary, label, business) {
  const anchors = new Map(), owners = new Map(), accounts = new Set();
  for (const {accountId, awemes} of summary.accounts) {
    if (awemes.length === 1 && awemes[0].valid !== false) owners.set(accountId, awemes[0].awemeId);
    const selected = business?.get(accountId);
    if (business && !selected?.size) continue;
    accounts.add(accountId);
    for (const row of awemes) {
      if (row.valid === false || selected && !selected.has(row.awemeId)) continue;
      const {awemeId} = row;
      if (!anchors.has(awemeId)) {
        const name = label({...row, accountIds: [accountId]}) ?? row.name ?? awemeId;
        anchors.set(awemeId, {awemeId, name, accountIds: []});
      }
      anchors.get(awemeId).accountIds.push(accountId);
    }
  }
  const coverage = summary.health?.directory;
  const complete = coverage?.accounts === summary.accounts.length && (!business || accounts.size === business.size) &&
    (coverage.awemes === coverage.accounts || !!business && coverage.required === business.size &&
      coverage.requiredAwemes === coverage.required);
  return {anchors, owners, complete, accounts};
}

function ensureSubset(ids, available) {
  const allowed = new Set(available);
  if (ids.some(id => !allowed.has(id))) throw teamError(403, '分配范围超出设备授权或上一级权限');
}

export function checkLimit(limit, policy, at) {
  ensureSubset(policy.viewIds, limit.maxViewIds);
  ensureSubset(policy.controlIds, limit.maxControlIds);
  ensureSubset(policy.controlIds, policy.viewIds);
  ensureSubset(policy.managedIds, policy.controlIds);
  const {expiresAt} = policy;
  if (limit.deviceExpiresAt !== null && (limit.deviceExpiresAt <= at || expiresAt > limit.deviceExpiresAt) ||
      expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= at || expiresAt > 8_640_000_000_000_000)) {
    throw teamError(400, '授权到期时间须在设备有效期内');
  }
}

export function proposedPolicy(request, limit, directory, prior, at, pairs, business) {
  if (!hasFields(request, required, optional) ||
      Object.hasOwn(request, 'revokeAll') && typeof request.revokeAll !== 'boolean' ||
      typeof request.name !== 'string' || !request.name || request.name.length > 64 ||
      request.name.trim() !== request.name || /[\p{C}\p{Zl}\p{Zp}]/u.test(request.name)) {
    throw teamError(400, '请核对投手名称和权限字段');
  }
  const policy = {...initialPolicy(limit, true), name: request.name, expiresAt: request.expiresAt};
  if (request.revokeAll) policy.suspended = prior.suspended || prior.principal !== limit.principal;
  for (const role of roles) {
    const ids = request[role + 'Ids'], field = role + 'AwemeIds';
    const awemes = Object.hasOwn(request, field) ? request[field] : [];
    if (!isAccountList(ids) || !Array.isArray(awemes) || awemes.length > maxAccounts ||
        new Set(awemes).size !== awemes.length || !awemes.every(handle)) {
      throw teamError(400, '请核对完整广告户号与抖音号');
    }
    if (request.revokeAll && (ids.length || awemes.length)) throw teamError(400, '收回全部权限时不能同时授权');
    const selected = new Set(ids);
    if (awemes.length && !directory.complete) {
      throw teamError(409, '按主播分配前，请在采集范围更新全部抖音号授权');
    }
    for (const awemeId of awemes) {
      const anchor = directory.anchors.get(awemeId);
      if (!anchor) throw teamError(409, '主播关联户已变化，请刷新后再分配');
      for (const accountId of anchor.accountIds) {
        if (selected.has(accountId)) continue;
        if (directory.owners.get(accountId) !== awemeId || business && business.get(accountId)?.size !== 1) {
          throw teamError(409, '多个主播共用广告户，请按户明确授权');
        }
        selected.add(accountId);
        policy.bindings.push({role, accountId, awemeId});
      }
    }
    policy[role + 'Ids'] = [...selected];
  }
  checkLimit(limit, policy, at);
  if (policy.viewIds.some(id => !directory.accounts.has(id))) {
    throw teamError(409, '广告户目录已变化，请刷新后再分配');
  }
  for (const binding of prior.bindings) {
    const {role, accountId, awemeId} = binding;
    if (prior.principal !== limit.principal || !request[role + 'Ids'].includes(accountId)) continue;
    if (directory.owners.get(accountId) !== awemeId) throw teamError(409, '主播关联户已变化，请刷新后再分配');
    policy.bindings.push(binding);
  }
  if (pairs || business) ensureSubset(policy.controlIds, selectedLimit(limit, policy, pairs, business).maxControlIds);
  return policy;
}

export function handoverPolicy(source, receiver, limit, at) {
  const next = {...source, name: receiver.name, deviceId: limit.deviceId, principal: limit.principal,
    expiresAt: deadline(source.expiresAt, limit.deviceExpiresAt), suspended: false};
  checkLimit(limit, next, at);
  return next;
}

export function coverage(rooms, candidate, business) {
  const gaps = [];
  for (const {roomId, status, awemeId, accountIds: linked} of rooms) {
    const accountIds = business ? linked.filter(id => business.get(id)?.has(awemeId)) : linked;
    if (status !== 'LIVING' || !accountIds.some(id => candidate.viewIds.includes(id))) continue;
    const row = {roomId};
    for (const role of roles) {
      const field = role + 'Ids';
      const requested = new Set(candidate[field]);
      row[field] = accountIds.some(id => requested.has(id)) ? unique(accountIds.filter(id => !requested.has(id))) : [];
    }
    if (roles.some(role => row[role + 'Ids'].length)) gaps.push(row);
  }
  return gaps;
}
