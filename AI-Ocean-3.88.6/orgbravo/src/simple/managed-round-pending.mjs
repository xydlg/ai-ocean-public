import {digits} from './modes.mjs';
import {readManagedReceiptFacts, readManagedReceipts} from './managed-round-receipts.mjs';
import {businessText} from './managed-round-context.mjs';

export const finalStatuses = new Set(['verified', 'unchanged', 'skipped', 'failed']);
export const receiptStatuses = new Set([...finalStatuses, 'uncertain', 'pending', 'awaiting_readback', 'ready', 'blocked', 'unsafe', 'enabled']);
const knownRequest = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(value);
const partialNotes = new Set(['单元已开启，父项目未取得许可；该广告仍未投放。',
  '按原键确认单元已开启、父项目许可未发出；该广告仍未投放。']);

function openActions(learning, scope) {
  // New stores can query outstanding keys directly without materializing historical observations.
  if (typeof learning.pendingActions === 'function') return learning.pendingActions(scope);
  return learning.list(scope).cases.flatMap(({id, sessionId, actions}) => actions
    .filter(action => !finalStatuses.has(action.outcome?.status))
    .map(action => ({id, sessionId, action: {...action, ...action.outcome}})));
}

export function reconcileManagedReceipts(learning, directory, scope, at, roundIndex) {
  const pending = openActions(learning, scope);
  const limit = 200, start = pending.length ? roundIndex * limit % pending.length : 0;
  const page = pending.length <= limit ? pending :
    pending.slice(start, start + limit).concat(pending.slice(0, Math.max(0, start + limit - pending.length)));
  const {receipts, absent} = readManagedReceiptFacts(directory, scope, page);
  const missing = new Set(absent.map(row => JSON.stringify([row.id, row.key])));
  const resolved = new Set();
  for (const receipt of receipts) {
    learning.outcome(scope, {...receipt, at});
    resolved.add(JSON.stringify([receipt.id, receipt.key]));
  }
  return pending.flatMap(row => {
    const pair = JSON.stringify([row.id, row.action.key]);
    if (resolved.has(pair)) return [];
    // This fact is valid for one read transaction. It is never saved as a write outcome.
    return [missing.has(pair) && row.action.status === 'dispatching' ? {...row, sourceAbsent: true} : row];
  });
}

export function reusableIntent(pending, sessionId, {action, subject, edition}, catalogKey) {
  return pending.find(row => {
    const old = row.action;
    if (row.sessionId !== sessionId || old.action !== action || old.edition !== edition) return false;
    if (action === 'create_closed') return old.templateId === subject.id && old.templateRevision === subject.revision &&
      (row.sourceAbsent || catalogKey === old.key);
    return row.sourceAbsent && old.adId === subject.id && (old.projectId ?? old.adId) === subject.projectId;
  })?.action;
}

export function awaitingOriginal(pending, intent, resumableKey, sessionId) {
  // An intent alone has never acquired dispatch permission. A busy lock is also pre-dispatch.
  // Original switch reconciliation and the template catalog arbitrate account/edition-wide contention.
  return pending.some(({action, sourceAbsent, sessionId: owner}) => {
    if (sourceAbsent && (owner !== sessionId || action.key === intent.key || action.action !== intent.action)) return false;
    if (!['dispatching', 'uncertain', 'awaiting_readback', 'unsafe'].includes(action.status) || action.edition !== intent.edition) return false;
    if (intent.action !== 'create_closed') return action.adId === intent.adId;
    return action.action === 'create_closed' && action.templateId === intent.templateId && action.key !== resumableKey;
  });
}

export function completedOriginals(directory, scope, sessionId, id, plans, previous) {
  const entries = plans.map(({intent}) => ({id, sessionId, action: intent}));
  const matches = new Map();
  if (previous?.sessionId === sessionId) {
    for (const row of previous.actions ?? []) {
      if (row.company === scope.company && row.accountId === scope.accountId && row.key &&
          ['verified', 'unchanged'].includes(row.status)) matches.set(row.key, row);
    }
  }
  for (const receipt of readManagedReceipts(directory, scope, entries)) matches.set(receipt.key, receipt);
  return matches;
}

export function receiptFields(intent, value) {
  if (!receiptStatuses.has(value?.status)) return {status: 'uncertain', note: '执行结果待核，参见本户原请求回执'};
  const {status, note, projectId, promotionId, requestId} = value;
  const partial = status === 'skipped' && intent.edition === 'marketing' && intent.action === 'enable' && partialNotes.has(note);
  return {status, ...(businessText(note, 500) && {note}), ...(partial && {partial: true}),
    ...(digits(projectId) && {projectId}), ...(digits(promotionId) && {promotionId}),
    ...(knownRequest(requestId) && {requestId})};
}

export function settlePreviousCreation({learning, scope, sessionId, id, intent, outcome: value, outstanding, at}) {
  if (intent.action !== 'create_closed' || !value?.requestId) return null;
  const {requestId, status} = value;
  const same = requestId === intent.key;
  if (same && !outstanding.some(row => row.sessionId === sessionId && row.action.key === requestId && row.action.status)) return null;
  const identity = {...scope, sessionId, edition: intent.edition, templateId: intent.templateId, templateRevision: intent.templateRevision};
  const unknown = {status: 'uncertain', note: '建单返回的请求身份或结果待按原键复核'};
  const fields = Object.entries(identity);
  if (!/^auto-create-[0-9a-f]{64}$/u.test(requestId) || !receiptStatuses.has(status) ||
      fields.some(([k, expected]) => value[k] !== undefined && value[k] !== expected) ||
      (value.purpose !== undefined && value.purpose !== 'production') ||
      (status === 'verified' && (!digits(value.projectId) || (intent.edition === 'marketing' &&
        (!digits(value.promotionId) || value.projectId === value.promotionId))))) return unknown;
  const candidates = same ? outstanding : learning ? openActions(learning, scope) : [];
  const matches = candidates.filter(row => row.id !== id && row.sessionId === sessionId && row.action.key === requestId &&
    row.action.action === intent.action && row.action.edition === intent.edition && row.action.templateId === intent.templateId &&
    row.action.templateRevision === intent.templateRevision);
  if (matches.length === 1) {
    learning.outcome(scope, {id: matches[0].id, key: requestId, at, ...receiptFields(intent, value)});
  } else if (matches.length || !fields.every(([k, expected]) => value[k] === expected) || value.purpose !== 'production') {
    return unknown;
  }
  return {status: 'skipped', requestId, note: '本轮沿原键核实或续建，结果见原建单回执'};
}
