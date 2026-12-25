import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {createCreationDriver} from './creation-driver.mjs';
import {createCreationStore} from './creation-center-store.mjs';
import {label} from './ocean-data.mjs';
import {conflict} from './operations-leases.mjs';
import {denied, positive} from './safety-common.mjs';
import {isAccountId} from './server-config.mjs';

const changed = () => conflict('创建授权、模板、资金上限或在播证据已变化，请重新核对。');
const scope = ({roomId, accountId, edition}) => ({roomId, accountId, edition});
const matches = (device, request, grant, at) => grant.deviceId === device.id &&
  grant.devicePrincipal === device.principal && grant.issuedAt <= at && at < grant.expiresAt &&
  grant.accountId === request.accountId && grant.roomId === request.roomId && grant.edition === request.edition;
const affordable = ({budgetFen, bidFen}, grant, remaining) => positive(budgetFen) &&
  budgetFen <= Math.min(remaining, grant.maxBudgetFen) &&
  (bidFen === null ? grant.maxBidFen === null : positive(bidFen) && bidFen <= grant.maxBidFen);

function existingIds(detail, accountId) {
  const valid = row => row && (row.company === undefined || row.company === 'orgbravo') &&
    (row.accountId === undefined || row.accountId === accountId);
  if (!valid(detail) || ![detail.standard, detail.marketing, detail.tasks, detail.materials].every(Array.isArray)) {
    throw changed();
  }
  const ids = new Set();
  for (const row of [...detail.standard, ...detail.marketing, ...detail.tasks]) {
    if (!valid(row) || !isAccountId(row.id) || !isAccountId(row.projectId)) throw changed();
    ids.add(row.id);
    ids.add(row.projectId);
  }
  return [...ids].sort();
}

export function createCreationCenter({db, directory, now, safety, allowed, grants}) {
  const store = createCreationStore(db, now);
  const driver = createCreationDriver({directory: join(directory, 'creation'), now});

  function access(device, request, signal) {
    signal.throwIfAborted();
    if (!allowed(device, request)) denied();
    safety.permission(device.principal, request.accountId, device.administrator ? 'admin' : 'managed');
  }

  function evidence(device, request, except) {
    const policy = safety.checkCreation(device.principal, request);
    const {state, detail} = policy;
    const {identity, counters} = state;
    if (identity.roomLeaseId !== request.roomLeaseId || identity.ids.some(id => !device.controlAccountIds.includes(id))) denied();
    const remaining = store.remaining(request, policy, except);
    const original = existingIds(detail, request.accountId);
    const basis = {identity, original, orders: counters.orders, totalOrders: counters.totalOrders,
      roomSpendFen: state.roomSpendFen, accountSpendFen: state.accountSpendFen};
    return {basis, remaining, expiresAt: policy.expiresAt};
  }

  function verify(device, request, signal, grant, template, basis) {
    access(device, request, signal);
    const at = now();
    if (!grants().includes(grant) || !matches(device, request, grant, at)) denied();
    const current = evidence(device, request, request.requestId);
    if (at < grant.issuedAt || at >= current.expiresAt || !isDeepStrictEqual(current.basis, basis) ||
        !affordable(template, grant, current.remaining)) throw changed();
  }

  async function catalog(device, request, signal) {
    const at = now();
    const candidates = grants().filter(grant => matches(device, request, grant, at) && store.available(grant));
    if (!candidates.length) return [];
    const {basis} = evidence(device, request, null);
    const {awemeId, startedAt} = basis.identity;
    const approved = candidates.filter(grant => grant.awemeId === awemeId && grant.issuedAt >= startedAt);
    if (!approved.length) return [];
    const cards = await driver.list({...scope(request), awemeId, signal});
    access(device, request, signal);
    const current = evidence(device, request, null);
    if (!isDeepStrictEqual(basis, current.basis)) throw changed();
    const entries = [];
    for (const grant of approved) {
      if (!grants().includes(grant) || !matches(device, request, grant, now()) || !store.available(grant)) continue;
      const card = cards.find(row => row.templateId === grant.templateId && row.fingerprint === grant.fingerprint);
      if (!card || !affordable(card, grant, current.remaining)) continue;
      const {templateId, fingerprint, budgetFen, bidFen} = card;
      const name = label(card.name)?.slice(0, 128) || templateId;
      const expiresAt = Math.min(current.expiresAt, grant.expiresAt, device.expiresAt ?? Infinity);
      entries.push({grant, basis, name, expiresAt, template: {templateId, fingerprint, budgetFen, bidFen, awemeId}});
    }
    return entries;
  }

  async function run(device, request, signal, row, approval) {
    const {requestId, plan: encoded} = row;
    const reviewing = !approval;
    const plan = JSON.parse(encoded);
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const release = safety.enter(requestId, controller, reviewing);
    const guard = () => verify(device, request, active, approval.grant, plan.template, approval.basis);
    const watch = setInterval(() => {
      try {
        access(device, request, active);
        if (!reviewing && (now() < row.createdAt || now() >= row.expiresAt ||
            !grants().includes(approval.grant))) controller.abort();
      } catch { controller.abort(); }
    }, 200);
    let result;
    try {
      const input = {...plan.identity, ...plan.template, requestId, signal: active};
      result = reviewing ? await driver.review({...input, confirmProjectOnly(projectId, budgetFen, observedAt) {
        access(device, request, active);
        return store.confirmProjectOnly(row, plan, projectId, budgetFen, observedAt);
      }}) : await driver.execute({...input,
        checkActive() { guard(); return now() < row.expiresAt; },
        beforeSubmit: event => store.permit(row, plan, event, guard)});
    } finally {
      clearInterval(watch);
      try { store.finish(requestId, plan, result, active.aborted, reviewing); }
      finally { release(); }
    }
    const receipt = store.ticket(requestId);
    safety.recordCreation(device.principal, receipt, reviewing);
    return receipt;
  }

  async function dispatch(device, request, signal) {
    access(device, request, signal);
    const {operation, requestId} = request;
    const principal = device.principal;
    if (operation === 'reconcile') return store.reconcile(device, request);
    if (operation === 'list') {
      let templates = [];
      try {
        if (!device.administrator) templates = (await catalog(device, request, signal)).slice(0, 100)
          .map(({template, name, expiresAt}) => ({...template, name, expiresAt}));
      } catch (error) {
        if (error.status !== 409) throw error;
      }
      return {ok: true, templates, rows: store.rows(device, request)};
    }
    const previous = store.lookup(device, request);
    if (previous) {
      if (operation === 'review' && previous.state === 'pending' && !safety.busy(requestId)) {
        return run(device, request, signal, previous, null);
      }
      return store.receipt(previous);
    }
    if (operation !== 'create') denied();
    safety.expire();
    let entries;
    try { entries = await catalog(device, request, signal); }
    catch (error) {
      const existing = store.lookup(device, request);
      if (existing) return store.receipt(existing);
      throw error;
    }
    const existing = store.lookup(device, request);
    if (existing) return store.receipt(existing);
    const approval = entries.find(({template}) => template.templateId === request.templateId &&
      template.fingerprint === request.fingerprint);
    if (!approval) denied();
    const {grant, template, basis, expiresAt} = approval;
    verify(device, request, signal, grant, template, basis);
    const {anchorId, startedAt, awemeId} = basis.identity;
    const target = scope(request);
    const identity = {company: 'orgbravo', ...target, anchorId, startedAt, awemeId};
    const layers = request.edition === 'standard' ? ['project'] : ['project', 'promotion'];
    const plan = {source: 'managed', target, identity, grantId: grant.grantId, template, layers, original: basis.original};
    if (request.roomLeaseId) plan.roomLeaseId = request.roomLeaseId;
    const row = store.reserve(principal, requestId, plan, Math.min(expiresAt, now() + 90_000));
    return run(device, request, signal, row, approval);
  }

  return {dispatch};
}
