import {transaction} from '../runtime/transaction.mjs';
import {directoryRows} from './center-reports.mjs';
import {label} from './ocean-data.mjs';

export function businessDirectory(candidates, getSelection, getDb) {
  let selectedScope, names, unnamed, update, pending;
  let retryAt = 0;
  const version = () => getSelection()?.version();
  function current() {
    const selection = getSelection();
    if (!selection) return {ids: candidates};
    selectedScope ??= selection.cached(() => {
      const pairs = selection.pairs();
      for (const id of pairs.keys()) if (!candidates.has(id)) pairs.delete(id);
      return {pairs, ids: new Set(pairs.keys())};
    });
    return selectedScope();
  }
  const ids = () => current().ids;
  const pairs = () => current().pairs;
  function writeName(accountId, name) {
    if (!name || name === accountId) return;
    update ??= getDb().prepare('UPDATE td_center_account SET name=? WHERE accountId=? AND name IS NOT ?');
    update.run(name, accountId, name);
  }
  function saveName(accountId, name) {
    if (candidates.has(accountId) && !ids().has(accountId)) writeName(accountId, label(name));
  }
  async function fillNames(ocean, signal, authorize) {
    unnamed ??= getDb().prepare("SELECT accountId FROM td_center_account WHERE name IS NULL OR name='' OR name=accountId");
    const selected = ids();
    const missing = new Set(unnamed.all().map(row => row.accountId).filter(id => candidates.has(id) && !selected.has(id)));
    if (!missing.size) return;
    retryAt = performance.now() + 60_000;
    let rows;
    try {
      const result = await ocean.candidateDirectory([...missing], signal);
      if (result.length !== missing.size) return;
      rows = directoryRows(result);
    } catch {
      return;
    }
    if (signal.aborted || !authorize() || rows.length !== missing.size || rows.some(row => !missing.has(row.accountId))) return;
    const enabled = ids();
    transaction(getDb(), () => {
      for (const {accountId, name} of rows) if (!enabled.has(accountId)) writeName(accountId, name);
    });
  }
  function ensureNames(ocean, signal, authorize) {
    if (pending || performance.now() < retryAt) return pending;
    pending = fillNames(ocean, signal, authorize).finally(() => { pending = null; });
    return pending;
  }
  function withCandidates(rows) {
    const selected = ids();
    const actual = new Map(rows.map(row => [row.accountId, row]));
    if (actual.size !== selected.size || rows.length !== selected.size ||
        rows.some(row => !selected.has(row.accountId))) throw new Error('选户核验结果与当前主播配置不符');
    names ??= getDb().prepare('SELECT accountId,name FROM td_center_account');
    const saved = new Map(names.all().map(row => [row.accountId, row.name]));
    return [...candidates].map(accountId => actual.get(accountId) ?? {accountId, name: saved.get(accountId) || accountId});
  }
  function room(row) {
    const map = pairs();
    return !map || row?.accountIds?.length && row.accountIds.every(id => map.get(id)?.has(row.awemeId));
  }
  function filter(state) {
    if (!state || !getSelection()) return state;
    const map = pairs();
    const accounts = state.accounts.filter(account => map.has(account.accountId)).map(account => {
      const selected = map.get(account.accountId);
      return {...account, awemes: account.awemes.filter(row => selected.has(row.awemeId))};
    });
    return {...state, accounts, rooms: state.rooms.filter(row =>
      row.accountIds.length && row.accountIds.every(id => map.get(id)?.has(row.awemeId)))};
  }
  return {version, ids, pairs, withCandidates, ensureNames, saveName, filter, room};
}
