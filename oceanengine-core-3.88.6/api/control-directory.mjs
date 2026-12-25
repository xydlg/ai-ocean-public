import {verifySelectedAccounts} from './control-accounts.mjs';

const directoryTTL = 60_000;
const readOnly = Object.freeze({ready: true, controlAccountIds: Object.freeze([]), actions: Object.freeze([]),
  maxBudgetFen: 0, maxBidFen: 0});

function requireCurrent(valid) {
  if (!valid) throw Object.assign(new Error('账户核验已失效'), {status: 503, kind: 'unavailable'});
}

export function createControlDirectory(tenant, sourcePriority) {
  let snapshot, pending;

  function clear(scope) {
    if (scope && scope !== snapshot) return;
    snapshot = undefined;
    pending = undefined;
  }

  function current(scope, auth, policy) {
    if (!scope || scope.policy !== policy || scope.revision !== auth.revision || scope.expiresAt !== auth.expiresAt ||
        auth.expiresAt <= Date.now() || performance.now() >= scope.until) return false;
    if (!scope.once) return scope === snapshot;
    return !scope.anchor || current(scope.anchor, auth, policy);
  }

  function begin(policy, ids, legacy) {
    if (pending?.policy === policy && pending.legacy === legacy && pending.ids.length === ids.length &&
        ids.every((id, i) => pending.ids[i] === id)) return pending;
    snapshot = undefined;
    pending = {policy, ids, legacy};
    return pending;
  }

  function prepare(op, policy) {
    if (op.path !== 'directory') return;
    const legacy = !policy.policyVersion || !Object.hasOwn(op.params, 'accountIds');
    op.refresh = begin(policy, legacy ? policy.collectionAccountIds : op.ids, legacy);
  }

  async function verify(ids, context) {
    const {auth, policy, get, unchanged, signal, legacyAccounts} = context;
    const until = performance.now() + directoryTTL;
    const accounts = legacyAccounts ? await legacyAccounts() :
      ids.length ? await verifySelectedAccounts({get}, tenant, ids, sourcePriority) : [];
    await unchanged();
    signal.throwIfAborted();
    requireCurrent(performance.now() < until && auth.expiresAt > Date.now());
    return {accounts, ids: new Set(accounts.map(row => row.accountId)), ...auth, policy, until};
  }

  async function refresh(request, context) {
    if (!request.loading) {
      requireCurrent(request === pending);
      request.loading = verify(request.ids, context).then(result => {
        requireCurrent(request === pending);
        snapshot = {...result, legacy: request.legacy};
        return snapshot;
      }).finally(() => { if (request === pending) pending = undefined; });
    }
    const result = await request.loading;
    context.signal.throwIfAborted();
    requireCurrent(current(result, context.auth, context.policy));
    return result;
  }

  async function access(op, context) {
    const {policy, auth} = context;
    if (op.refresh) return refresh(op.refresh, context);
    const project = Boolean(policy.policyVersion);
    const writing = op.type === 'control' || op.type === 'write';
    const valid = current(snapshot, auth, policy);
    if (writing && (project || tenant === 'orgbravo')) requireCurrent(valid && snapshot.ids.size);
    if (!project) return valid ? snapshot : refresh(begin(policy, policy.collectionAccountIds, true), context);
    if (op.path !== 'candidateDirectory') {
      if (valid && op.ids.every(id => snapshot.ids.has(id))) return snapshot;
      if (!valid && snapshot?.policy === policy && op.ids.every(id => snapshot.ids.has(id))) {
        return refresh(begin(policy, [...snapshot.ids], snapshot.legacy), context);
      }
      if (!writing && pending?.loading && pending.policy === policy && op.ids.every(id => pending.ids.includes(id))) {
        return refresh(pending, context);
      }
    }
    op.independent = true;
    const anchor = writing ? snapshot : undefined;
    const result = await verify(op.ids, context);
    const scope = {...result, once: true, anchor};
    requireCurrent(current(scope, auth, policy));
    return scope;
  }

  function limits(auth, policy, allowed) {
    if (!allowed || policy.collectionPaused || !current(snapshot, auth, policy) || !snapshot.ids.size ||
        !policy.actions.length || snapshot.legacy && snapshot.ids.size !== policy.collectionAccountIds.length) {
      return readOnly;
    }
    const controlAccountIds = snapshot.legacy ? policy.controlAccountIds : [...snapshot.ids];
    if (!controlAccountIds.length) return readOnly;
    const {actions, maxBudgetFen, maxBidFen} = policy;
    return {ready: true, controlAccountIds, actions, maxBudgetFen, maxBidFen};
  }

  return {prepare, access, current, clear, limits};
}
