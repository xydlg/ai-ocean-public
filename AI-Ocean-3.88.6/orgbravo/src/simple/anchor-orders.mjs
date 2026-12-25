import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {AnchorOrderReadError, anchorOrderDay, readAnchorOrderWindow} from './anchor-orders-source.mjs';

const dayMs = 86_400_000;
const pollMs = 10 * 60_000;
const maxTokenBytes = 4098;
const midnight = day => Date.parse(`${day}T00:00:00+08:00`);
const orderErrors = {
  credential: '业务订单凭据文件或权限无效',
  access_denied: '业务订单查询授权未通过',
  request_rejected: '业务订单查询被拒绝',
  wrong_scope: '业务订单响应超出所选来源或商品范围',
  invalid_response: '业务订单响应格式无效',
  incomplete_response: '业务订单响应正文不完整',
  page_limit: '业务订单单页响应超过读取上限',
  window_limit: '业务订单超过查询窗口上限',
  page_drift: '业务订单分页持续变化，未采用本轮结果',
  rate_limited: '业务订单接口要求稍后再试',
  upstream_unavailable: '业务订单接口暂不可用',
};

function privateTokenFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
    [0o400, 0o600].includes(stat.mode & 0o7777) && stat.size > 0 && stat.size <= maxTokenBytes;
}

async function readToken(path) {
  let file;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error();
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!privateTokenFile(stat)) throw new Error();
    const {buffer, bytesRead} = await file.read(Buffer.alloc(stat.size + 1), 0, stat.size + 1, 0);
    const after = await file.stat();
    if (bytesRead !== stat.size || !privateTokenFile(after) || after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) {
      throw new Error();
    }
    const token = buffer.subarray(0, bytesRead).toString('latin1').replace(/\r?\n$/u, '');
    if (!token || token.length > 4096 || /[^!-~]/u.test(token)) throw new Error();
    return token;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new AnchorOrderReadError('credential');
  } finally {
    await file?.close().catch(() => { throw new AnchorOrderReadError('credential'); });
  }
}

/**
 * Display-only business orders from a single shared scan for the entire roster.
 * Supply current names including duplicates, without filtering by advertising account.
 * state(name, {startedAt, endedAt}) counts business times in [startedAt, endedAt).
 * state(name) uses the Beijing calendar day. Both return {day, count, asOf, status, loading, partial, error};
 * state() returns source health without any names or counts. asOf is UTC epoch ms.
 */
export function createAnchorOrders({directory, clock = Date.now,
  tokenFile = process.env.AI_OCEAN_101_ORDER_TOKEN_FILE || join(homedir(), '.config/ai-ocean-public/orgbravo-orders.token'),
  getAnchorNames = () => [], fetchImpl = globalThis.fetch, intervalMs = pollMs} = {}) {
  const path = tokenFile && directory && typeof tokenFile === 'string' && !isAbsolute(tokenFile)
    ? resolve(directory, tokenFile) : tokenFile;
  const lifetime = new AbortController();
  const interval = Number.isSafeInteger(intervalMs) && intervalMs > 0 && intervalMs <= dayMs ? intervalMs : pollMs;
  let closed = false;
  let configured = Boolean(path);
  let pending, pendingDay, timer, accessError;
  let queue = Promise.resolve();
  const today = {};
  const historical = new Map();

  function clearSnapshots() {
    for (const slot of [today, ...historical.values()]) {
      slot.snapshot = slot.failure = slot.lastAttempt = null;
    }
  }

  function enqueue(from, slot, currentDay) {
    if (slot.pending) return slot.pending;
    slot.queued = true;
    const work = async () => {
      slot.queued = false;
      if (!currentDay) from = slot.from;
      const asOf = clock();
      const day = anchorOrderDay(asOf);
      if (closed || currentDay && (currentDay !== day || asOf === from)) return;
      slot.lastAttempt = asOf;
      try {
        const token = await readToken(path);
        lifetime.signal.throwIfAborted();
        configured = token !== null;
        if (!configured) {
          clearSnapshots();
          accessError = null;
          return;
        }
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120_000)]);
        const between = await readAnchorOrderWindow({from, to: asOf, token, fetchImpl, signal});
        signal.throwIfAborted();
        if (currentDay && anchorOrderDay(clock()) !== currentDay) return;
        slot.snapshot = {from, asOf, between};
        slot.failure = accessError = null;
      } catch (error) {
        if (closed) return;
        const code = error instanceof AnchorOrderReadError ? error.code : 'upstream_unavailable';
        const message = orderErrors[code] ?? orderErrors.upstream_unavailable;
        if (code === 'credential' || code === 'access_denied') {
          clearSnapshots();
          accessError = message;
          configured = true;
        }
        slot.failure = {day, message};
      }
    };
    slot.pending = queue.then(work).finally(() => { slot.pending = null; });
    queue = slot.pending;
    return slot.pending;
  }

  function historyWindow(from, now) {
    if (closed || !configured || accessError) return {};
    for (const entry of historical.values()) {
      if (entry.from <= from && (entry.pending || entry.snapshot && !entry.failure && now - entry.lastAttempt < interval)) {
        return entry;
      }
    }
    const previous = historical.get(from);
    if (previous?.failure && now - previous.lastAttempt < interval) return previous;
    // Calls for a page of history arrive together. Widen a queued read to the
    // oldest start once, keeping current-day polling out of the history backlog.
    for (const entry of historical.values()) {
      if (entry.queued) {
        historical.delete(entry.from);
        entry.from = from;
        historical.set(from, entry);
        return entry;
      }
    }
    let slot = historical.get(from);
    if (!slot) {
      if (historical.size >= 32) {
        const available = [...historical].find(([, entry]) => !entry.pending);
        if (!available) return {};
        historical.delete(available[0]);
      }
      slot = {from};
      historical.set(from, slot);
    }
    if (slot.lastAttempt == null || now - slot.lastAttempt >= interval) {
      enqueue(from, slot);
    }
    return slot;
  }

  function schedule(day) {
    if (closed) return;
    const now = clock();
    const today = anchorOrderDay(now);
    const from = midnight(today);
    const wait = today !== day ? 1 : Math.min(interval, now === from ? 1000 : from + dayMs - now + 1);
    timer = setTimeout(start, wait);
    timer.unref();
  }

  function start() {
    if (closed || !path) return Promise.resolve();
    if (pending) return pending;
    clearTimeout(timer);
    const now = clock();
    const day = anchorOrderDay(now);
    pendingDay = day;
    // A repeat call refreshes immediately when idle. Calls during a scan share
    // its promise, and the recurring timer resets after it finishes.
    pending = enqueue(midnight(day), today, day).finally(() => {
      pending = pendingDay = null;
      schedule(day);
    });
    return pending;
  }

  function state(anchorName, session) {
    const now = clock();
    const todayDay = anchorOrderDay(now);
    const start = session ? session.startedAt : midnight(todayDay);
    const end = session?.endedAt ?? now;
    const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end <= now;
    const day = valid ? anchorOrderDay(start) : todayDay;
    const from = midnight(day);
    const slot = valid && day !== todayDay ? historyWindow(from, now) : today;
    const data = slot.snapshot;
    const coversStart = data && (slot === today ? data.from === from : data.from <= from);
    const current = valid && coversStart && data.asOf <= now && data.asOf >= start ? data : null;
    const error = accessError ?? (slot.failure?.day === todayDay ? slot.failure.message : null);
    const loading = Boolean(slot.pending && (slot !== today || pendingDay === todayDay));
    let count = null, partial = false, status = 'pending';
    if (closed) status = 'closed';
    else if (!configured) status = 'unconfigured';
    else if (current) {
      status = error || session?.endedAt != null && current.asOf < end ? 'stale' : 'ready';
      const summary = current.between(anchorName, start, Math.min(current.asOf, end));
      if (anchorName === undefined) partial = summary.partial;
      else {
        let matches;
        try {
          const names = getAnchorNames();
          if (Array.isArray(names) && typeof anchorName === 'string' && anchorName.trim()) {
            matches = names.filter(name => name === anchorName).length;
          }
        } catch {} // The roster must load successfully even for historical names.
        const savedName = session?.endedAt != null && session.orderAnchorName === anchorName;
        if (matches === 1 || matches === 0 && savedName) ({count, partial} = summary);
        else status = matches > 1 ? 'ambiguous' : 'unmatched';
      }
    } else if (error || !valid) status = 'unavailable';
    return {day, count, asOf: current?.asOf ?? null, status, loading, partial, error};
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    lifetime.abort();
    clearSnapshots();
    historical.clear();
    pendingDay = null;
    return queue;
  }

  return {start, state, close};
}
