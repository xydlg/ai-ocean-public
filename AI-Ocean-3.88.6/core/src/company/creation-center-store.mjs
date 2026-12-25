import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {controlStore} from './control-store.mjs';
import {conflict, operationExclusion} from './operations-leases.mjs';
import {count, denied, positive} from './safety-common.mjs';
import {hasFields, isAccountId} from './server-config.mjs';

const messages = {
  pending: '创建结果待核实，请按原请求复核，切勿重复提交。',
  unsafe: '高风险，独立回读发现新广告开启，请立即按新 ID 人工核查并暂停，勿重复提交。',
  failed: '本次创建在提交前已停止，原授权已失效。',
  notCreated: '已核实本次创建失败，未生成新项目，原授权已失效。',
  verified: '已按新 ID 独立回读，确认广告关闭。',
  projectOnly: '仅创建了关闭的父项目，已独立核实项目下无单元，单元未提交，原请求已结案。',
};

function creationTicket(row, interrupted) {
  const {requestId, createdAt, sentAt, observedAt} = row;
  const {target, template} = JSON.parse(row.plan);
  const {projectId = null, promotionId = null, enabled = null, firstSentAt} = JSON.parse(row.observed) ?? {};
  const state = row.state === 'partial' ? 'projectOnly' : row.state === 'verified' ? 'verified' :
    interrupted || ['checking', 'granted', 'pending'].includes(row.state) ? 'pending' : 'failed';
  return {ok: true, requestId, ...target, ...template, createdAt, sentAt: firstSentAt ?? sentAt, observedAt, state,
    projectId, promotionId, enabled: ['verified', 'projectOnly'].includes(state) ? false : enabled,
    message: messages[enabled ? 'unsafe' : state === 'failed' && sentAt !== null ? 'notCreated' : state]};
}

function matchesPlan(row, plan) {
  if (!row?.owner.startsWith('creation:') || !isDeepStrictEqual(JSON.parse(row.plan), plan)) return false;
  const {target, layers, template, original} = plan;
  return positive(template?.budgetFen) && Array.isArray(original) && Array.isArray(layers) && layers[0] === 'project' &&
    (target?.edition === 'standard' && layers.length === 1 ||
      target?.edition === 'marketing' && layers.length === 2 && layers[1] === 'promotion');
}

function dispatched(row, at) {
  return count(at) && count(row.sentAt) && row.createdAt <= row.sentAt && row.sentAt < row.expiresAt && row.sentAt <= at;
}

function uncreated(item, layer, createStatus) {
  return isDeepStrictEqual(item, {layer, createStatus, id: null, enabled: null, verifiedAt: null, budgetFen: null});
}

function closed(item, layer, id, budgetFen, sentAt, at) {
  const verifiedAt = item?.verifiedAt;
  return count(verifiedAt) && verifiedAt >= sentAt && verifiedAt <= at &&
    isDeepStrictEqual(item, {layer, id, createStatus: 'received', enabled: false, verifiedAt, budgetFen});
}

function confirmedFailure(row, plan, result) {
  return row.step === 1 && row.observed === null && row.observedAt === null &&
    result.state === 'failed' && result.projectId === null && result.promotionId === null && result.enabled === null &&
    plan.layers.every((layer, i) => uncreated(result.layers[i], layer, i === 0 ? 'failed' : 'ready'));
}

export function createCreationStore(db, now) {
  const owner = 'creation:' + randomUUID();
  const store = controlStore(db);
  const exclusion = operationExclusion(db);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS td_creation_grant
    ON td_control_receipt(json_extract(plan,'$.grantId')) WHERE owner GLOB 'creation:*';
    CREATE INDEX IF NOT EXISTS td_creation_room
    ON td_control_receipt(json_extract(plan,'$.identity.roomId'),accountId) WHERE owner GLOB 'creation:*';`);
  const used = db.prepare(`SELECT 1 FROM td_control_receipt WHERE owner GLOB 'creation:*'
    AND json_extract(plan,'$.grantId')=?`);
  const history = db.prepare(`SELECT * FROM td_control_receipt WHERE owner GLOB 'creation:*'
    AND (deviceId=? OR ?) AND accountId=? AND json_extract(plan,'$.identity.roomId')=?
    AND json_extract(plan,'$.identity.edition')=? ORDER BY createdAt DESC,rowid DESC LIMIT 100`);
  const reserved = db.prepare(`SELECT accountId,json_extract(plan,'$.template.budgetFen') AS budget
    FROM td_control_receipt WHERE owner GLOB 'creation:*' AND sentAt IS NOT NULL AND state<>'skipped'
    AND json_extract(plan,'$.identity.roomId')=? AND requestId<>?`);
  const previous = db.prepare(`SELECT 1 FROM td_control_receipt WHERE owner GLOB 'creation:*'
    AND accountId=? AND requestId<>? AND observed IS NOT NULL AND
    (json_extract(observed,'$.projectId')=? OR json_extract(observed,'$.promotionId')=?)`);
  const save = db.prepare(`UPDATE td_control_receipt SET observed=?,observedAt=?
    WHERE requestId=? AND owner GLOB 'creation:*' AND state='pending'`);
  const seal = db.prepare(`INSERT INTO td_control_receipt(requestId,deviceId,accountId,owner,plan,createdAt,expiresAt,state)
    VALUES(?,?,?,'creation-missing',?,?,?,'skipped')`);
  const restores = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_maintenance_restore'").get() ?
    db.prepare('SELECT at FROM td_maintenance_restore ORDER BY at DESC').all().map(row => row.at) : [];
  const restoredAt = restores[0] ?? null;

  function receipt(row) {
    // 恢复时撤销的预留可能在快照之后已提交，不能用撤销记录证明未提交。
    return creationTicket(row, row.state === 'revoked' && restores.includes(row.revokedAt));
  }

  function lookup(device, request) {
    const row = store.get(request.requestId);
    if (!row) return null;
    if (!row.owner.startsWith('creation:') || row.accountId !== request.accountId ||
        row.deviceId !== device.principal && !device.administrator) denied();
    const {target, template, roomLeaseId} = JSON.parse(row.plan);
    if (Object.keys(target).some(key => target[key] !== request[key]) ||
        request.operation === 'create' && roomLeaseId !== request.roomLeaseId ||
        ['create', 'reconcile'].includes(request.operation) && (request.templateId !== template.templateId ||
          request.fingerprint !== template.fingerprint)) throw conflict('该请求号已用于其他操作。');
    return row;
  }

  function reconcile(device, request) {
    const {requestId, accountId, approvedAt} = request;
    const at = now();
    const row = store.get(requestId);
    if (row && row.owner !== 'creation-missing') return receipt(lookup(device, request));
    if (row) {
      if (row.deviceId !== device.principal || row.accountId !== accountId) denied();
      if (!isDeepStrictEqual(JSON.parse(row.plan), request)) throw conflict('该请求号已用于其他操作。');
    } else {
      if (at - approvedAt < 120_000 || restoredAt !== null && approvedAt <= restoredAt + 5000) {
        throw conflict('中心暂无法确认该请求未受理。');
      }
      // 与创建预留共用请求号，防止仍在读取模板的迟到请求继续提交。
      seal.run(requestId, device.principal, accountId, JSON.stringify(request), at, at);
    }
    return {...request, ok: true, state: 'notAccepted'};
  }

  function available(grant) {
    return (restoredAt === null || grant.issuedAt > restoredAt) && !used.get(grant.grantId);
  }

  function remaining(target, {roomRemaining, accountRemaining}, except) {
    exclusion.free(target, except);
    exclusion.checkInterval(target, now(), except);
    for (const row of reserved.iterate(target.roomId, except ?? '')) {
      roomRemaining -= row.budget;
      if (row.accountId === target.accountId) accountRemaining -= row.budget;
    }
    return Math.min(roomRemaining, accountRemaining);
  }

  function reserve(deviceId, requestId, plan, expiresAt) {
    const at = now();
    if (at >= expiresAt || used.get(plan.grantId)) throw conflict('创建授权已失效。');
    store.reserve(requestId, deviceId, owner, plan, at, expiresAt);
    if (!store.claim(requestId, owner, at)) throw conflict('创建预留已失效。');
    return store.get(requestId);
  }

  function fresh(row, plan, id) {
    return isAccountId(id) && !plan.original.includes(id) &&
      !previous.get(row.accountId, row.requestId, id, id);
  }

  function permit(row, plan, event, guard) {
    const current = store.get(row.requestId);
    if (current?.owner !== owner || !matchesPlan(current, plan) || current.observed !== null) return false;
    const {step} = current;
    const at = now();
    if (step >= plan.layers.length || event.requestId !== row.requestId || event.layer !== plan.layers[step] ||
        step === 0 && event.parentId !== null || step === 1 && !fresh(current, plan, event.parentId) ||
        at < (current.sentAt ?? current.createdAt) || at >= current.expiresAt || current.revokedAt !== null) return false;
    return store.send(row.requestId, owner, step, at, current.expiresAt, () => {
      guard();
      if (step === 1) save.run(JSON.stringify({projectId: event.parentId, firstSentAt: current.sentAt}), null, row.requestId);
    });
  }

  function confirmProjectOnly(row, plan, projectId, budgetFen, observedAt) {
    const current = store.get(row.requestId);
    const prior = JSON.parse(current.observed);
    return current.state === 'pending' && current.step === 1 && current.plan === row.plan && matchesPlan(current, plan) &&
      plan.target.edition === 'marketing' && plan.layers.length === 2 && budgetFen === plan.template.budgetFen &&
      fresh(current, plan, projectId) && (!prior?.projectId || prior.projectId === projectId) && !prior?.promotionId &&
      dispatched(current, observedAt) && observedAt >= current.observedAt && observedAt <= now();
  }

  function finish(requestId, plan, result, interrupted, reviewing) {
    const row = store.get(requestId);
    if (!matchesPlan(row, plan)) return;
    if (row.state === 'checking') store.settle(requestId, 0, 'skipped', null);
    if (row.state !== 'pending' || !result) return;
    const at = now();
    if (!dispatched(row, at)) return;
    const layers = Array.isArray(result.layers) ? result.layers : [];
    const complete = !interrupted && layers.length === plan.layers.length &&
      hasFields(result, ['state', 'projectId', 'promotionId', 'enabled', 'layers'], ['reason']);
    if (complete && confirmedFailure(row, plan, result)) {
      store.settle(requestId, 1, 'skipped', {observedAt: at, value: {createStatus: 'failed'}});
      return;
    }
    const prior = JSON.parse(row.observed);
    const {projectId, promotionId} = result;
    if (!fresh(row, plan, projectId) || prior?.projectId && prior.projectId !== projectId ||
        prior?.promotionId && prior.promotionId !== promotionId ||
        promotionId != null && (row.step !== 2 || projectId === promotionId || !fresh(row, plan, promotionId))) return;
    const value = {projectId, promotionId: promotionId ?? null, firstSentAt: prior?.firstSentAt};
    const [parent, child] = layers;
    const unsafe = result.enabled === true || layers.some(layer => layer?.enabled === true);
    const first = row.step === 1 ? row.sentAt : prior?.firstSentAt;
    const projectClosed = complete && !unsafe && result.enabled === false &&
      count(first) && first >= row.createdAt && first <= row.sentAt &&
      closed(parent, 'project', projectId, plan.template.budgetFen, Math.max(first, row.observedAt ?? first), at);
    if (projectClosed && reviewing && result.state === 'projectOnly' && promotionId === null &&
        uncreated(child, 'promotion', 'failed') &&
        confirmProjectOnly(row, plan, projectId, parent.budgetFen, parent.verifiedAt)) {
      store.settle(requestId, 1, 'partial', {observedAt: parent.verifiedAt, value});
      return;
    }
    if (projectClosed && result.state === 'verified' && row.step === plan.layers.length &&
        (row.step === 1 ? promotionId === null : prior?.projectId === projectId && promotionId &&
          closed(child, 'promotion', promotionId, null, Math.max(row.sentAt, parent.verifiedAt), at))) {
      store.settle(requestId, row.step, 'verified', {observedAt: at, value});
      return;
    }
    if (prior?.enabled || unsafe) value.enabled = true;
    save.run(JSON.stringify(value), unsafe ? Math.max(at, row.observedAt ?? at) : row.observedAt, requestId);
  }

  return {available, lookup, remaining, permit, finish, confirmProjectOnly, receipt,
    reconcile: (device, request) => transaction(db, () => reconcile(device, request)),
    rows: (device, {accountId, roomId, edition}) =>
      history.all(device.principal, Number(device.administrator), accountId, roomId, edition).map(receipt),
    reserve: (deviceId, requestId, plan, expiresAt) => transaction(db, () => reserve(deviceId, requestId, plan, expiresAt)),
    ticket: requestId => receipt(store.get(requestId))};
}
