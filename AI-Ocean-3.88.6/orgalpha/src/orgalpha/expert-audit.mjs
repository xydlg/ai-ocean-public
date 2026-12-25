import {AsyncLocalStorage} from 'node:async_hooks';

const context = new AsyncLocalStorage();
const capacity = 100;
const events = new Map();
const logKind = 'expertAudit';
const reasons = new Set(['referenced', 'history_off', 'control', 'no_catalog', 'not_eligible', 'no_match',
  'reference_changed', 'unchanged']);
const models = new Set(['not_sent', 'failed', 'returned']);
const kinds = new Set(['managed', 'analysis', 'creation']);
const phases = new Set(['returned', 'skipped', 'failed']);
const outcomes = new Map([['hold', 'returned'], ['verified', 'returned'], ['unconfirmed', 'failed'],
  ['failed', 'failed'], ['skipped', 'skipped']]);
const actions = new Set(['observe', 'hold', 'enable', 'pause', 'adjust', 'budget', 'bid', 'create']);
const codes = new Set(['delay', 'scale', 'object', 'cooldown', 'budget', 'cost', 'restart', 'speed']);
const impactRules = new Set(['pace', 'delay', 'budget', 'cooldown', 'scale', 'cost', 'object', 'restart']);
const impactOutcomes = new Set(['checked', 'blocked', 'review']);
const impactActions = new Set(['hold', 'enable', 'adjust', 'pause', 'create']);
const statuses = new Set(['used', 'ignored', 'conflict', 'unknown']);
const bases = new Set(['cost', 'pace', 'delay', 'risk', 'data', 'none']);
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/u.test(value);
const field = (row, name) => Object.getOwnPropertyDescriptor(row, name)?.value;

export function copyExpertImpact(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const values = field(input, 'rules'), outcome = field(input, 'outcome');
    const initial = field(input, 'initial'), final = field(input, 'final');
    if (!Array.isArray(values) || !impactOutcomes.has(outcome) ||
        !impactActions.has(initial) || !impactActions.has(final)) return;
    const count = field(values, 'length');
    if (!Number.isInteger(count) || count < 1 || count > impactRules.size) return;
    const rules = [];
    for (let index = 0; index < count; index++) {
      const rule = field(values, index);
      if (!impactRules.has(rule) || rules.includes(rule)) return;
      rules.push(rule);
    }
    return {rules, outcome, initial, final};
  } catch {}
}

function copyUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const version = field(usage, 'version'), rows = field(usage, 'items');
  if (!hex(version, 64) || !Array.isArray(rows)) return null;
  const count = field(rows, 'length');
  if (!Number.isInteger(count) || count < 1 || count > 3) return null;
  const items = [];
  for (let index = 0; index < count; index++) {
    const row = field(rows, index);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const token = field(row, 'token'), code = field(row, 'code'), source = field(row, 'source');
    const status = field(row, 'status'), basis = field(row, 'basis');
    if (!hex(token, 16) || items.some(item => item.token === token) || !codes.has(code) ||
        !statuses.has(status) || !bases.has(basis) || status === 'used' && basis === 'none') return null;
    items.push({token, code, status, basis, ...(hex(source, 16) && {source})});
  }
  const proof = field(usage, 'proof');
  return {version, items, ...(hex(proof, 64) && {proof})};
}

export function withExpertAudit(select, run) {
  return context.run(select, run);
}

const ignore = () => {};

export function expertRecorder() {
  const select = context.getStore();
  if (!select) return recordLocal;
  try { return select()?.record ?? ignore; }
  catch { return ignore; }
}

export function recordExpert(input) {
  expertRecorder()(input);
}

function copyEvent(input, scoped, saved) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const kind = field(input, 'kind'), at = field(input, 'at'), phase = field(input, 'phase');
  if (!kinds.has(kind) || !phases.has(phase) || !Number.isSafeInteger(at) || at <= 0 || at > 8_640_000_000_000_000) return;
  const raw = field(input, 'usage'), usage = copyUsage(raw);
  const round = field(input, 'round'), reason = field(input, 'reason'), model = field(input, 'model');
  const detailed = hex(round, 16) && reasons.has(reason) && models.has(model);
  if (!usage && (!scoped || !detailed || raw !== null || reason === 'referenced')) return;
  const action = field(input, 'action'), outcome = field(input, 'outcome');
  const row = {kind, at, phase, action: actions.has(action) ? action : null, usage};
  if (detailed) Object.assign(row, {round, reason, model});
  if (kind === 'managed' && usage && (model === undefined || model === 'returned') &&
      (reason === undefined || reason === 'referenced')) {
    const impact = copyExpertImpact(field(input, 'impact'));
    if (impact) row.impact = impact;
  }
  if (detailed && usage && model === 'not_sent') {
    delete usage.proof;
    for (const item of usage.items) Object.assign(item, {status: 'unknown', basis: 'none'});
  }
  if (saved && hex(field(input, 'room'), 16)) row.room = field(input, 'room');
  if (outcome === 'blocked' && phase !== 'returned') row.outcome = outcome;
  const unconfirmed = saved && outcome === 'unconfirmed' && phase === 'returned';
  if (kind === 'analysis' || !unconfirmed && outcomes.get(outcome) !== phase) return row;
  const id = field(input, saved ? 'requestTail' : 'requestId');
  if (typeof id === 'string' && (saved ? /^[0-9]{8}$/u : /^[1-9][0-9]{8,31}$/u).test(id)) row.requestTail = id.slice(-8);
  row.outcome = outcome === 'verified' && !row.requestTail ? 'unconfirmed' : outcome;
  return row;
}

function eventKey({kind, phase, usage, round}) {
  if (!usage) return [kind, phase, round].join(':');
  const request = usage.proof ?? usage.items.map(item => item.token).sort().join(',');
  return [kind, phase, usage.version, request].join(':');
}

function remember(rows, key, row) {
  rows.set(key, row);
  if (rows.size > capacity) rows.delete(rows.keys().next().value);
}

function recordLocal(input) {
  try {
    const row = copyEvent(input, false, false);
    if (!row) return;
    const key = eventKey(row);
    if (!events.has(key)) remember(events, key, row);
  } catch {
    // 审计失败不影响投放，也不输出可能包含原文的异常。
  }
}

export function expertAuditAccess({health, controlAccountIds, accounts}) {
  return JSON.stringify([health.knowledgeAccountIds.toSorted(), controlAccountIds.toSorted(),
    accounts.map(row => row.accountId).sort()]);
}

export function createExpertAudit({store, access}) {
  if (typeof access !== 'string' || !access) throw new Error('专家经验审计缺少授权范围。');
  const binding = store?.digest(logKind, 'access', access);
  const recent = new Map(), pending = new Map();
  const memory = () => ({events: structuredClone([...recent.values()].reverse()), storage: 'memory'});
  let active = true;

  function save() {
    for (const [key, event] of pending) {
      const id = [binding, key];
      if (!store.get(logKind, id)) store.append(logKind, id, {binding, event}, event.at);
    }
  }

  function flush() {
    if (!pending.size) return;
    try {
      store.withoutLockWait(() => store.transaction(save));
      pending.clear();
    } catch {
      if (pending.size > capacity) pending.delete(pending.keys().next().value);
    }
  }

  function record(input) {
    if (!active) return;
    try {
      const row = copyEvent(input, true, false);
      if (!row) return;
      const key = eventKey(row);
      if (recent.has(key)) return flush();
      const roomId = field(input, 'roomId');
      if (store && typeof roomId === 'string' && /^[1-9][0-9]{0,31}$/u.test(roomId)) {
        row.room = store.digest(logKind, 'room', binding, roomId).slice(0, 16);
      }
      remember(recent, key, row);
      if (store) pending.set(key, row);
      flush();
    } catch {}
  }

  function read() {
    if (!active || !store) return memory();
    try {
      const rows = new Map();
      const entries = store.withoutLockWait(() => store.list(logKind, {binding, limit: capacity}));
      for (const entry of entries) {
        const row = entry.binding === binding && copyEvent(entry.event, true, true);
        if (row) rows.set(eventKey(row), row);
      }
      if (!pending.size) return {events: [...rows.values()], storage: 'local'};
      const unsaved = [...pending.values()].reverse().filter(row => !rows.has(eventKey(row)));
      return {events: structuredClone([...unsaved, ...rows.values()].slice(0, capacity)), storage: 'memory'};
    } catch { return memory(); }
  }

  const audit = {record, read, run: work => withExpertAudit(() => audit, work),
    clear() { active = false; recent.clear(); pending.clear(); }};
  return audit;
}

export function expertEvents() {
  return {events: structuredClone([...events.values()].reverse())};
}

export function clearExpertEvents() {
  events.clear();
}
