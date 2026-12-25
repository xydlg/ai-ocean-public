import { openPrivateDb, privateDirectory } from '../runtime/private-db.mjs';
import { clientError } from './client-analysis.mjs';
import { handle, label } from './client-validation.mjs';
import { isAccountList } from './client-validation.mjs';

const stale = () => clientError(409, '广告户授权、关联或主播配置已变更，请重新读取后再设置。');

function directoryLinks(overview, state, catalog) {
  const { health, asOf } = state;
  const accounts = catalog ?? state.accounts;
  if (state.company !== 'orgalpha' || overview.serviceIssue || health.directoryReady !== true ||
      !Number.isSafeInteger(asOf) || !Number.isSafeInteger(health.directoryAt) ||
      Math.abs(overview.asOf - asOf) >= 300_000 || health.directoryAt > asOf || asOf - health.directoryAt >= 300_000 ||
      !isAccountList(accounts.map(account => account.accountId))) {
    throw clientError(503, '授权目录尚未就绪，请刷新后重试。');
  }
  const visible = catalog && overview.admin && overview.operator.status === 'active' ? null : new Set(overview.operator.viewIds);
  const links = new Map(), authorized = new Map();
  for (const { accountId, name, awemes } of accounts) {
    if (visible && !visible.has(accountId)) continue;
    authorized.set(accountId, { accountId, name: label(name) || accountId });
    if (!Array.isArray(awemes)) continue;
    for (const link of awemes) {
      if (!handle(link?.awemeId) || link.valid === false) continue;
      const group = links.get(link.awemeId) ?? { ids: new Set() };
      if (group.ids.has(accountId)) throw stale();
      group.ids.add(accountId);
      group.name ||= label(link.name);
      links.set(link.awemeId, group);
    }
  }
  return { links, authorized };
}

function legacyRecords(directory, scope) {
  const db = openPrivateDb(directory, 'preferences.sqlite', { readOnly: true });
  try {
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='aweme_preferences'").get()) return [];
    return db.prepare('SELECT aweme_id, day FROM aweme_preferences WHERE scope=? ORDER BY ordinal').all(scope);
  } finally { db?.close(); }
}

export function configuredAwemeIds(directory, scope) {
  const records = legacyRecords(directory, scope);
  if (records.some(row => row.day)) return records.map(row => row.aweme_id);
}

export function validManualAccounts({ accountIds, manualAccountIds }) {
  if (manualAccountIds === undefined) return true;
  const selected = new Set(accountIds);
  return isAccountList(manualAccountIds) && manualAccountIds.length > 0 && manualAccountIds.every(id => selected.has(id));
}

export function validControlAccounts({ enabled, accountIds, manualAccountIds, controlAccountIds }) {
  if (controlAccountIds === undefined) return true;
  if (!isAccountList(controlAccountIds)) return false;
  const selected = new Set(accountIds), manual = new Set(manualAccountIds);
  return controlAccountIds.every(id => enabled === true && selected.has(id) && !manual.has(id));
}

export function monitorChange({ state, overview, selection, request, catalog }) {
  const { awemeId, enabled, version } = request;
  if (!selection || selection.version !== version || !handle(awemeId) || typeof enabled !== 'boolean' ||
      !isAccountList(request.accountIds) || !request.accountIds.length || !validManualAccounts(request) ||
      !validControlAccounts(request)) throw stale();
  const { links, authorized } = directoryLinks(overview, state, catalog);
  const group = links.get(awemeId);
  const existing = selection.entries.find(item => item.awemeId === awemeId);
  if (!enabled && !existing) throw stale();
  const accountIds = request.accountIds.toSorted();
  const change = { action: 'save', version, awemeId, enabled, accountIds };
  const previous = new Set(existing?.manualAccountIds);
  const explicit = new Set(request.manualAccountIds);
  if (request.controlAccountIds) {
    if (request.controlAccountIds.some(id => previous.has(id) || !group?.ids.has(id))) throw stale();
    change.controlAccountIds = request.controlAccountIds.toSorted();
  }
  if (!enabled && existing.enabled) {
    const current = new Set(existing.accountIds);
    if (accountIds.length !== current.size || accountIds.some(id => !current.has(id)) ||
        [...explicit].some(id => !previous.has(id))) throw stale();
    return { ...change, ...(previous.size && { manualAccountIds: existing.manualAccountIds }) };
  }
  if (!group || accountIds.some(id => !authorized.has(id))) throw stale();
  const manualAccountIds = [];
  for (const id of accountIds) {
    if (previous.has(id)) {
      manualAccountIds.push(id);
      continue;
    }
    if (group.ids.has(id)) {
      if (explicit.has(id)) throw stale();
      continue;
    }
    if (!explicit.has(id)) throw clientError(409, '所选广告户的关联已失效，请重新核验或明确勾选未关联户。');
    manualAccountIds.push(id);
  }
  return { ...change, ...(manualAccountIds.length && { manualAccountIds }) };
}

function controlScope(selection, controls, entries) {
  if (!controls) return null;
  if (controls.version !== selection?.version) throw stale();
  const byAnchor = new Map();
  for (const { awemeId, accountIds } of controls.entries) {
    const row = entries.get(awemeId);
    if (!row || byAnchor.has(awemeId) || !validControlAccounts({ ...row, controlAccountIds: accountIds })) throw stale();
    byAnchor.set(awemeId, accountIds);
  }
  if (byAnchor.size !== entries.size) throw stale();
  return byAnchor;
}

export function preferences({ directory, scope, state, overview, request, selection, controls, catalog }) {
  if (!overview.admin || overview.operator.status !== 'active' || state.demo ||
      overview.operator.expiresAt !== null && overview.operator.expiresAt <= state.asOf) {
    throw clientError(403, '需要有效的管理员权限。');
  }
  if (request.action !== 'list' && (request.action !== 'monitor' || !selection)) throw stale();
  if (!privateDirectory(directory)) throw clientError(503, '本机配置目录不可用。');
  const { links, authorized } = directoryLinks(overview, state, catalog);
  const records = legacyRecords(directory, scope);
  const entries = new Map(selection?.entries.map(entry => [entry.awemeId, entry]));
  const scopeByAnchor = controlScope(selection, controls, entries);
  const ids = new Set([...records.map(row => row.aweme_id), ...entries.keys()]);
  const rows = [], candidates = [];
  for (const awemeId of ids) {
    const group = links.get(awemeId), entry = entries.get(awemeId);
    if (!group && !entry) continue;
    const accounts = Array.from(group?.ids ?? [], id => authorized.get(id));
    const monitorIds = entry?.accountIds ?? [], manualAccountIds = entry?.manualAccountIds ?? [];
    const manual = new Set(manualAccountIds);
    const enabled = entry?.enabled ?? false;
    const count = enabled ? monitorIds.filter(id => group && authorized.has(id) && (group.ids.has(id) || manual.has(id))).length : 0;
    const collection = selection ? { enabled, selectedCount: enabled ? monitorIds.length : 0, count } : null;
    const controlAccountIds = scopeByAnchor?.get(awemeId)?.filter(id => group?.ids.has(id)) ?? [];
    if (request.awemeId === awemeId && request.controlAccountIds) {
      const expected = new Set(request.controlAccountIds);
      if (!scopeByAnchor || controlAccountIds.length !== expected.size || controlAccountIds.some(id => !expected.has(id))) {
        throw clientError(409, '保存后的调控范围与本次选择不一致，请重新读取并核对。');
      }
    }
    rows.push({ awemeId, name: group?.name || awemeId, accounts, monitorIds, manualAccountIds, collection,
      ...(scopeByAnchor && { controlAccountIds }) });
  }
  if (selection) for (const [awemeId, group] of links) {
    if (!ids.has(awemeId)) candidates.push({ awemeId, name: group.name || awemeId, accountIds: [...group.ids] });
  }
  return { rows, candidates, accounts: [...authorized.values()], canManage: !!selection,
    ...(selection?.roomTiming && {roomTiming: selection.roomTiming}),
    canSetControls: !!scopeByAnchor, version: selection?.version ?? null };
}
