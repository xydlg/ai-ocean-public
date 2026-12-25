import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {AnchorOrderReadError, anchorOrderDay, readAnchorOrderWindow} from '../simple/anchor-orders-source.mjs';

const scanWindowMs = 10 * 60_000;
const maxQueries = 64;
const maxScans = 8;
export const orgbravoSnapshotTtlMs = 80_000;
export const orderSnapshotSince = Symbol('orderSnapshotSince');
// Bound the number of upstream 31-day ranges even when every page is empty.
const maxSpan = 64 * 31 * 86_400_000;
const error = status => Object.assign(new Error(status === 400 ? '业务订单查询参数无效' :
  status === 429 ? '业务订单查询繁忙，请稍后重试' : '业务订单暂不可用'), {status});
const at = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const midnight = value => Math.max(0, Date.parse(anchorOrderDay(value) + 'T00:00:00+08:00'));
const fields = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

function validate(body, now) {
  if (!fields(body, ['queries']) || !Array.isArray(body.queries) || body.queries.length > maxQueries) throw error(400);
  // Copy the exact approved fields before waiting on another caller's scan.
  const queries = [];
  let from = midnight(now), requiredThrough = from;
  for (const query of body.queries) {
    if (!fields(query, ['name', 'from', 'to'])) throw error(400);
    const {name, from: start, to} = query;
    if (typeof name !== 'string' || !name || name.length > 120 || name.trim() !== name ||
        /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) || !at(start) || start > now ||
        to !== null && (!at(to) || to < start || to > now)) throw error(400);
    const since = query[orderSnapshotSince];
    if (since !== undefined && (to !== null || !at(since) || since < start || since > now)) throw error(400);
    queries.push({name, from: start, to});
    from = Math.min(from, start);
    requiredThrough = Math.max(requiredThrough, to ?? since ?? start);
  }
  if (now - midnight(from) > maxSpan) throw error(400);
  return {queries, from: midnight(from), requiredThrough};
}

export function copyOrderCutoffs(values, length) {
  if (values === undefined) return undefined;
  try {
    if (!Array.isArray(values) || values.length !== length) throw error(400);
    return Array.from({length}, (_, index) => {
      const value = Object.getOwnPropertyDescriptor(values, index)?.value;
      return at(value) ? value : null;
    });
  } catch {
    throw error(400);
  }
}

// A systemd credential may be owned by root and made readable to the service
// user. Never fall back to a desktop HOME or accept a request-supplied path.
async function credential(path) {
  let file;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw error(503);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || ![0, process.getuid()].includes(before.uid) ||
        ![0o400, 0o600].includes(before.mode & 0o7777) || !before.size || before.size > 4098) throw error(503);
    const {buffer, bytesRead} = await file.read(Buffer.alloc(before.size + 1), 0, before.size + 1, 0);
    const after = await file.stat();
    const token = buffer.subarray(0, bytesRead).toString('latin1').replace(/\r?\n$/u, '');
    if (bytesRead !== before.size || after.ctimeMs !== before.ctimeMs || after.size !== before.size ||
        !token || token.length > 4096 || /[^!-~]/u.test(token)) throw error(503);
    return token;
  } catch {
    throw error(503);
  } finally {
    await file?.close().catch(() => { throw error(503); });
  }
}

function summarize({queries, cutoffs, rooms}, {today, current, history, asOf}) {
  // asOf is the received-time watermark, not the requested business cutoff.
  // Never subtract totals gathered by separate scans, even across midnight.
  const rows = queries.map(({name, from, to}, index) => {
    const between = from >= today ? current : history;
    const {count, partial, orderDelay} = between(name, from, to ?? asOf, rooms?.[index], to);
    const row = {name, from, to, count, partial};
    Object.defineProperty(row, 'orderDelay', {value: orderDelay ?? null});
    const through = cutoffs?.[index];
    if (to !== null || through == null || through < from || through > asOf ||
        partial || !Number.isSafeInteger(count) || count < 0) return row;
    const basis = through === asOf ? row : between(name, from, through, rooms?.[index]);
    if (!basis.partial && Number.isSafeInteger(basis.count) && basis.count >= 0 && basis.count <= count) {
      row.basis = {through, count: basis.count};
    }
    return row;
  });
  const {partial, unassignedPayments} = current(undefined, today, asOf);
  const result = {asOf, partial, rows};
  if (unassignedPayments) Object.defineProperty(result, 'unassignedPayments', {value: unassignedPayments});
  if (current.candidates) {
    const candidates = queries.some(row => row.from < today) ? history.candidates : current.candidates;
    Object.defineProperty(result, 'candidates', {value: candidates});
  }
  return result;
}

function failure(cause) {
  if (cause instanceof AnchorOrderReadError) {
    if (cause.code === 'rate_limited') return error(429);
    if (cause.code === 'access_denied') return error(503);
  }
  return error(502);
}

export function createOrderReads({clock = Date.now, fetchImpl = globalThis.fetch,
  tokenFile = process.env.AI_OCEAN_101_ORDER_TOKEN_FILE, snapshotTtlMs = scanWindowMs, anchorDirectory} = {}) {
  if (!Number.isSafeInteger(snapshotTtlMs) || snapshotTtlMs < 1 || snapshotTtlMs > scanWindowMs) throw error(400);
  const waiting = new Set();
  let closed = false, running, controller, credentialId;
  let snapshot, attempts = [];

  const activeAttempts = now => attempts.filter(start => start <= now && now - start < scanWindowMs);
  const currentSnapshot = (now, today) => snapshot && snapshot.today === today &&
    snapshot.asOf <= now && now - snapshot.asOf < snapshotTtlMs;
  const covered = request => snapshot.from <= request.from && snapshot.asOf >= request.requiredThrough;

  function nextScanAt(queries, now, candidates) {
    if (closed) throw error(503);
    if (!at(now) || !queries?.length && !(candidates && anchorDirectory?.lookup)) throw error(400);
    const request = validate({queries}, now);
    if (snapshotTtlMs !== orgbravoSnapshotTtlMs || currentSnapshot(now, midnight(now)) && covered(request)) return now;
    if (candidates && waiting.size) return now;
    const starts = activeAttempts(now);
    let next = now;
    // 每个旧请求释放名额前，保留后续在播按原周期刷新所需的扫描次数。
    for (const [i, start] of starts.entries()) {
      const remaining = maxScans - starts.length + i;
      next = Math.max(next, start + scanWindowMs - remaining * snapshotTtlMs);
    }
    return next;
  }

  function finish(task, cause, value) {
    if (!waiting.delete(task)) return;
    task.signal?.removeEventListener('abort', task.cancel);
    if (cause) task.reject(cause);
    else task.resolve(value);
  }

  async function drain() {
    while (waiting.size) {
      let token;
      try {
        token = await credential(tokenFile);
      } catch {
        snapshot = undefined;
        for (const task of waiting) finish(task, error(503));
        continue;
      }
      if (!waiting.size) break;
      const hash = createHash('sha256').update(token).digest('hex');
      if (hash !== credentialId) {
        snapshot = undefined;
        credentialId = hash;
      }
      const now = clock();
      const today = midnight(now);
      if (!currentSnapshot(now, today)) snapshot = undefined;
      attempts = activeAttempts(now);
      // The newest compatible scan also covers narrower history queries.
      // A newly opened show must never read a zero from before its start.
      for (const task of waiting) {
        if (snapshot && covered(task)) {
          finish(task, null, summarize(task, snapshot));
        }
      }
      if (!waiting.size) continue;

      // At most one scan at a time. Coalesce simultaneous history pages into
      // one window from the oldest Beijing day through one actual cutoff.
      const batch = [...waiting];
      const from = Math.min(...batch.map(task => task.from));
      if (attempts.length >= maxScans || now <= today || batch.some(task => task.requiredThrough > now)) {
        for (const task of batch) finish(task, error(attempts.length >= maxScans ? 429 : 503));
        continue;
      }
      attempts.push(now);
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      try {
        // Extend the latest scan at its existing cutoff when possible. Never
        // fall back to an older wide scan after refreshing a narrow one.
        const reuse = snapshot && batch.every(task => task.requiredThrough <= snapshot.asOf);
        const asOf = reuse ? snapshot.asOf : now;
        const read = start => readAnchorOrderWindow({from: start, to: asOf, fetchImpl, token, signal, anchorDirectory});
        async function publish(scan) {
          // Revocation or rotation during a long scan invalidates even the
          // in-flight result. Never disclose the token in a transport error.
          if (await credential(tokenFile) !== token) throw error(503);
          signal.throwIfAborted();
          const completed = clock();
          if (completed < now || completed - asOf >= snapshotTtlMs || midnight(completed) !== today) throw error(503);
          snapshot = scan;
          for (const task of batch) {
            if (waiting.has(task) && task.from >= scan.from) finish(task, null, summarize(task, scan));
          }
        }
        // The original dashboard maintains a separate today index. Older
        // reports of the same order may conflict with today's observation.
        // Use the same receipt cutoff for both indices in a mixed batch.
        const current = reuse ? snapshot.current : await read(today);
        if (!reuse) await publish({today, asOf, from: today, current});
        if (from < today && batch.some(task => waiting.has(task))) {
          const history = await read(from);
          await publish({today, asOf, from, current, history});
        }
      } catch (cause) {
        const rejected = cause?.status === 503 ? error(503) : failure(cause);
        if (rejected.status === 503) snapshot = undefined;
        for (const task of batch) finish(task, rejected);
      } finally {
        controller = null;
      }
    }
  }

  function schedule() {
    if (running) return;
    running = drain().catch(() => {
      for (const task of waiting) finish(task, error(503));
    }).finally(() => {
      running = null;
      if (waiting.size) schedule();
    });
  }

  async function handleWithCutoffs(body, signal, values) {
    if (closed) throw error(503);
    signal?.throwIfAborted();
    const request = validate(body, clock());
    if (anchorDirectory?.room) request.rooms = body.queries.map(anchorDirectory.room);
    const cutoffs = copyOrderCutoffs(values, request.queries.length);
    if (waiting.size >= 128) throw error(429);
    return new Promise((resolve, reject) => {
      const task = {...request, cutoffs, signal, resolve, reject, cancel() {
        finish(task, new DOMException('请求已取消', 'AbortError'));
        if (!waiting.size) controller?.abort();
      }};
      waiting.add(task);
      signal?.addEventListener('abort', task.cancel, {once: true});
      schedule();
    });
  }

  function replaceDirectory(directory) {
    if (closed) throw error(503);
    if (anchorDirectory === directory) return;
    controller?.abort();
    for (const task of waiting) finish(task, error(503));
    snapshot = undefined;
    anchorDirectory = directory;
  }

  function close() {
    closed = true;
    snapshot = undefined;
    controller?.abort();
    for (const task of waiting) finish(task, error(503));
    return running ?? Promise.resolve();
  }

  function handle(body, signal) {
    return handleWithCutoffs(body, signal);
  }

  return {handle, handleWithCutoffs, nextScanAt, replaceDirectory, close};
}
