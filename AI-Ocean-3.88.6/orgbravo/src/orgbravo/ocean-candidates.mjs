import {OceanAccessError, checkReadLimit, label, requireId} from './ocean-data.mjs';
import {readAwemes} from './ocean-live.mjs';
import {directoryValidityMs} from './project-reads.mjs';
import {isCollectionAccountList} from './server-config.mjs';

export function createCandidateReads({allowed, readAccounts, get, readBudgetMs, scopeVersion}) {
  const candidates = new Map(), batches = new Map();
  const invalid = () => new OceanAccessError('企业乙候选目录未完整核实');
  const outside = () => new OceanAccessError('广告户超出企业乙候选范围');

  function budget(signal) {
    const timeout = AbortSignal.timeout(readBudgetMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  function current(id) {
    const entry = candidates.get(id);
    if (entry?.until > performance.now() && entry.version === scopeVersion?.()) return entry;
  }

  async function verify(ids, deadline, attempt) {
    checkReadLimit(deadline);
    if (!ids.length) return [];
    if (attempt.version !== scopeVersion?.()) throw invalid();
    const until = performance.now() + directoryValidityMs;
    const rows = await readAccounts(ids, deadline);
    checkReadLimit(deadline);
    const received = new Set(rows.map(row => row.accountId));
    if (attempt.version !== scopeVersion?.() || received.size !== ids.length || rows.length !== ids.length ||
        ids.some(id => !received.has(id) || candidates.get(id) !== attempt)) throw invalid();
    for (const {accountId, name} of rows) {
      const value = label(name);
      candidates.set(accountId, {until, version: attempt.version, name: value && value !== accountId ? value : undefined});
    }
    return rows.map(row => ({...row}));
  }

  async function candidateDirectory(accountIds = allowed && [...allowed], signal) {
    if (!allowed || !isCollectionAccountList(accountIds) || accountIds.some(id => !allowed.has(id))) throw outside();
    const attempt = {version: scopeVersion?.()};
    for (const id of accountIds) candidates.set(id, attempt);
    return verify([...accountIds], budget(signal), attempt);
  }

  async function linked(accountId, batch) {
    if (!current(accountId)) {
      batch.ids.push(accountId);
      candidates.set(accountId, batch.attempt);
      await batch.directory;
    }
    const entry = current(accountId);
    if (!entry) throw invalid();
    try {
      const rows = await readAwemes((path, params) => {
        if (current(accountId) !== entry) throw invalid();
        return get(path, params, batch.deadline);
      }, accountId);
      checkReadLimit(batch.deadline);
      if (current(accountId) !== entry) throw invalid();
      return rows;
    } catch (error) {
      if (candidates.get(accountId) === entry && !batch.deadline.aborted) candidates.delete(accountId);
      throw error;
    }
  }

  async function candidateAwemes(accountId, signal) {
    requireId(accountId);
    if (!allowed?.has(accountId)) throw outside();
    if (signal) checkReadLimit(signal);
    let batch = batches.get(signal);
    if (!batch) {
      batch = {ids: [], reads: new Map(), attempt: {version: scopeVersion?.()}, deadline: budget(signal)};
      batches.set(signal, batch);
      batch.directory = Promise.resolve().then(() => {
        batches.delete(signal);
        if (batch.ids.length) return verify(batch.ids, batch.deadline, batch.attempt);
      });
    }
    if (!batch.reads.has(accountId)) batch.reads.set(accountId, linked(accountId, batch));
    return (await batch.reads.get(accountId)).map(row => ({...row}));
  }

  return {candidateDirectory, candidateAwemes, candidateName: id => current(id)?.name};
}
