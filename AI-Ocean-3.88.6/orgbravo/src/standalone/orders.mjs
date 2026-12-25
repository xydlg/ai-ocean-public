import {anchorOrderDay} from '../simple/anchor-orders-source.mjs';

const interval = 10 * 60_000;
const retry = 30_000;
const maxEntries = 2048, maxBatch = 64;
const midnight = day => Date.parse(day + 'T00:00:00+08:00');
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const key = ({name, from, to}) => JSON.stringify([name, from, to]);
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 120 &&
  name.trim() === name && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const unavailable = '业务订单查询暂不可用';
const denied = '业务订单查询授权未通过';

// Validate the complete batch before publishing any of it. The batch-level
// partial flag describes source health. Each name has its own conflict scope.
function checked(reply, slots, now) {
  if (!only(reply, ['asOf', 'partial', 'rows']) || !time(reply.asOf) || reply.asOf > now ||
      typeof reply.partial !== 'boolean' || !Array.isArray(reply.rows) || reply.rows.length !== slots.length) {
    throw new Error(unavailable);
  }
  const rows = new Map();
  for (const row of reply.rows) {
    if (!only(row, ['name', 'from', 'to', 'count', 'partial']) || typeof row.partial !== 'boolean' ||
        !(Number.isSafeInteger(row.count) && row.count >= 0 || row.partial && row.count === null) ||
        rows.has(key(row))) throw new Error(unavailable);
    rows.set(key(row), row);
  }
  return slots.map(slot => {
    const row = rows.get(key(slot.query));
    if (!row || reply.asOf < row.from || reply.asOf < (slot.data?.asOf ?? 0)) throw new Error(unavailable);
    return {asOf: reply.asOf, partial: row.partial, count: row.partial && !row.count ? null : row.count};
  });
}

/**
 * Synchronous view for center-workspace. state() queues missing windows without
 * waiting for HTTP. An open show has a stable null end, while a managed review
 * uses the exact business-time cutoff and the server's separate receipt asOf.
 */
export function createRemoteOrders({call, getAnchorNames = () => [], clock = Date.now} = {}) {
  if (typeof call !== 'function') throw new TypeError('缺少订单读取接口');
  const lifetime = new AbortController();
  const entries = new Map(), queued = new Set();
  const health = {};
  let closed = false, pending, timer, accessError;

  function matches(name, saved) {
    let names;
    try { names = getAnchorNames(); } catch { return 'unmatched'; }
    if (!Array.isArray(names) || !validName(name)) return 'unmatched';
    const count = names.filter(value => value === name).length;
    if (count > 1) return 'ambiguous';
    if (!count && !saved) return 'unmatched';
    return null;
  }

  function schedule() {
    clearTimeout(timer);
    if (closed) return;
    const now = clock(), day = anchorOrderDay(now);
    const tomorrow = midnight(day) + 86_400_000;
    const next = Math.min(tomorrow, health.next ?? now + interval);
    timer = setTimeout(start, Math.max(1, next - now));
    timer.unref();
  }

  function mark(slot, data, now, error) {
    if (data) slot.data = data;
    slot.error = error;
    slot.next = data && data.asOf + interval > now ? data.asOf + interval : now + retry;
    slot.day = anchorOrderDay(now);
  }

  async function read(slots) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(145_000)]);
    try {
      const reply = await call('orders', {queries: slots.map(({query}) => ({...query}))}, signal);
      signal.throwIfAborted();
      const now = clock();
      const rows = checked(reply, slots, now);
      if (anchorOrderDay(reply.asOf) !== anchorOrderDay(now)) {
        // A pre-midnight scan cannot initialize the next day's health.
        for (const slot of [...slots, health]) mark(slot, null, now, unavailable);
        return;
      }
      accessError = null;
      for (const [i, slot] of slots.entries()) mark(slot, rows[i], now, null);
      if (!health.data || reply.asOf >= health.data.asOf) {
        mark(health, {asOf: reply.asOf, partial: reply.partial, count: null}, now, null);
      }
    } catch (error) {
      if (closed) return;
      const now = clock();
      if ([401, 403].includes(error?.status)) {
        accessError = denied;
        entries.clear();
        queued.clear();
        health.data = null;
      }
      for (const slot of [...slots, health]) mark(slot, null, now, accessError ?? unavailable);
    } finally {
      for (const slot of slots) slot.loading = false;
    }
  }

  // Refresh the existing cumulative cutoffs together with any newly requested
  // cutoff. Never derive a count by subtracting two different receipt scans.
  function batches() {
    const groups = new Map();
    for (const slot of queued) groups.set(slot.group, []);
    for (const slot of entries.values()) {
      if (!groups.has(slot.group)) continue;
      if (!queued.has(slot) && (matches(slot.query.name, slot.saved) || clock() - slot.used > interval)) continue;
      slot.loading = true;
      groups.get(slot.group).push(slot);
    }
    queued.clear();
    const batches = [];
    let batch = [];
    for (const group of groups.values()) {
      if (batch.length && batch.length + group.length > maxBatch) {
        batches.push(batch);
        batch = [];
      }
      for (const slot of group) {
        if (batch.length === maxBatch) { batches.push(batch); batch = []; }
        batch.push(slot);
      }
    }
    if (batch.length) batches.push(batch);
    return batches;
  }

  function run() {
    if (pending) return pending;
    clearTimeout(timer);
    pending = Promise.resolve().then(async () => {
      if (closed) return;
      if (!queued.size) await read([]);
      while (!closed && queued.size) {
        for (const batch of batches()) {
          if (closed || accessError) break;
          await read(batch);
        }
      }
    }).finally(() => {
      pending = null;
      schedule();
    });
    return pending;
  }

  function queue(slot) {
    if (!slot.loading) {
      queued.add(slot);
      slot.loading = true;
    }
    return run();
  }

  function start() {
    if (closed) return Promise.resolve();
    if (pending) return pending;
    const now = clock(), today = anchorOrderDay(now);
    for (const [id, slot] of entries) {
      if (slot.daily && anchorOrderDay(slot.query.from) !== today ||
          matches(slot.query.name, slot.saved) || slot.used > now) {
        entries.delete(id);
      } else if (now - slot.used <= interval + retry) queue(slot);
    }
    return run();
  }

  function state(name, session) {
    const now = clock(), today = anchorOrderDay(now);
    const from = session ? session.startedAt : midnight(today);
    const to = session?.endedAt ?? null;
    const valid = time(from) && from <= now && (to === null || time(to) && from <= to && to <= now);
    const day = valid ? anchorOrderDay(from) : today;
    const empty = (status, error = null) => ({day, count: null, asOf: null, status, loading: false, partial: false, error});
    if (closed) return empty('closed');
    if (!valid) return empty('unavailable');
    const saved = to !== null && session?.orderAnchorName === name;
    if (name !== undefined) {
      const issue = matches(name, saved);
      if (issue) return empty(issue);
    }
    if (accessError && now < health.next) return empty('unavailable', accessError);
    if (accessError) {
      run();
      return {...empty('unavailable', accessError), loading: true};
    }

    let slot = health;
    if (name !== undefined) {
      const query = {name, from, to}, id = key(query);
      slot = entries.get(id);
      if (!slot) {
        // managedSample asks for the scan's own business cutoff. That is
        // precisely the active row, even if Date.now() has advanced since.
        const live = to !== null && entries.get(key({name, from, to: null}));
        if (live?.data?.asOf === to && !live.error && live.next > now) {
          slot = {...live, query, loading: false};
        } else {
          slot = {query, group: JSON.stringify([name, from])};
        }
        if (entries.size >= maxEntries) {
          const oldest = [...entries].find(([, entry]) => !entry.loading);
          if (!oldest) return empty('unavailable', unavailable);
          entries.delete(oldest[0]);
        }
      }
      entries.delete(id);
      entries.set(id, slot);
      slot.saved = saved;
      slot.daily = !session;
      slot.used = now;
    }
    const healthOnly = slot === health;
    const data = slot.data;
    const current = data && data.asOf <= now && anchorOrderDay(data.asOf) === today;
    if (!slot.next || now >= slot.next || slot.day !== today || data?.asOf > now) {
      if (healthOnly) run();
      else queue(slot);
    }
    const loading = healthOnly ? Boolean(pending) : slot.loading;
    if (!current) return {...empty(slot.error ? 'unavailable' : 'pending', slot.error), loading};
    const stale = Boolean(slot.error || now - data.asOf >= interval || to !== null && data.asOf < to);
    return {day, count: stale && data.count === 0 ? null : data.count, asOf: data.asOf,
      status: stale ? 'stale' : 'ready', loading, partial: data.partial, error: slot.error ?? null};
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    lifetime.abort();
    entries.clear();
    queued.clear();
    health.data = null;
    return pending ?? Promise.resolve();
  }

  return {start, state, close};
}
