import {readLiveRoomSocket} from './live-room-socket.mjs';
import {validateOfficialLiveSnapshot} from './official-live-rooms.mjs';

export async function readOfficialRooms({company, accountId, signal, today = false}) {
  if (!['orgbravo', 'orgalpha'].includes(company) || typeof accountId !== 'string' || !/^[1-9]\d{0,19}$/u.test(accountId)) {
    throw new Error('直播查询账户无效');
  }
  const request = today ? {operation: 'today-live-rooms', accountId} : {accountId};
  return readLiveRoomSocket(company, request, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), '直播回执超出大小限制');
}

export function createCollectorLiveRooms({store, verify, read, onRead, clock, intervalMs, maxConcurrent, signal}) {
  const targets = new Map(), running = new Map();
  let timer;

  function latest(bindingId) {
    const entry = targets.get(bindingId);
    if (!entry?.snapshot || store.current(entry.binding)?.access !== 'authorized') return null;
    return entry.snapshot;
  }

  function schedule() {
    clearTimeout(timer);
    if (signal.aborted || running.size >= maxConcurrent) return;
    const queued = [...targets.values()].filter(entry => !running.has(entry.binding.bindingId))
      .sort((a, b) => a.dueAt - b.dueAt);
    if (!queued.length) return;
    timer = setTimeout(() => {
      for (const entry of queued) {
        if (running.size >= maxConcurrent || entry.dueAt > clock()) break;
        const {bindingId} = entry.binding;
        const binding = store.get(bindingId);
        if (!binding) continue;
        if (entry.binding.authEpoch !== binding.authEpoch) entry.snapshot = null;
        entry.binding = binding;
        const controller = new AbortController();
        const stop = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(90_000)]);
        const task = (async () => {
          if (!await verify(binding)) { entry.snapshot = null; return; }
          stop.throwIfAborted();
          const {company, accountId} = binding;
          const startedAt = clock();
          let value;
          try { value = validateOfficialLiveSnapshot(await read({company, accountId, signal: stop}), binding); }
          catch { stop.throwIfAborted(); }
          if (!value || value.observedAt > clock() || clock() - value.observedAt > 360_000) {
            value = {version: 1, company, accountId, observedAt: clock(), status: 'unknown', identities: [], rooms: []};
          }
          if (!await verify(binding)) { entry.snapshot = null; return; }
          stop.throwIfAborted();
          if (store.current(binding)?.access === 'authorized' && targets.get(bindingId) === entry) {
            entry.snapshot = value;
            if (value.status === 'ok' && value.observedAt >= startedAt) {
              try { onRead?.(value, startedAt); } catch {}
            }
          }
        })().catch(() => {
          if (targets.get(bindingId) === entry) entry.snapshot = null;
        }).finally(() => {
          running.delete(bindingId);
          entry.dueAt = clock() + intervalMs;
          schedule();
        });
        running.set(bindingId, {controller, task});
      }
      schedule();
    }, Math.max(1, Math.min(60_000, queued[0].dueAt - clock())));
  }

  return {
    latest,
    reconcile(bindings) {
      const ids = new Set(bindings.map(row => row.bindingId));
      for (const id of targets.keys()) {
        if (!ids.has(id)) { targets.delete(id); running.get(id)?.controller.abort(); }
      }
      for (const binding of bindings) {
        if (!targets.has(binding.bindingId)) targets.set(binding.bindingId, {binding, dueAt: clock(), snapshot: null});
      }
      schedule();
    },
    async close() {
      clearTimeout(timer);
      for (const job of running.values()) job.controller.abort();
      await Promise.allSettled([...running.values()].map(job => job.task));
    },
  };
}
