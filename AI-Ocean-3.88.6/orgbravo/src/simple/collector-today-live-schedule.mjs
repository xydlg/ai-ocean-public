import {companies} from '../dashboard/company-accounts.mjs';

const activeHintMs = 60 * 60_000;
const dispatchOrder = ['active', 'preferred', 'active', 'ordinary'];

function compareAvailability(a, b) {
  return Number(Boolean(a.failures)) - Number(Boolean(b.failures));
}

function compareId(a, b) {
  return a.scope.accountId.localeCompare(b.scope.accountId);
}

function activeAccounts(entries, at) {
  const byRoom = new Map();
  for (const entry of entries) {
    const hint = entry.hint;
    if (!hint?.active || hint.lastActiveAt > at || at - hint.lastActiveAt >= activeHintMs) continue;
    for (const room of hint.activeRooms) {
      const key = entry.scope.company + '/' + room.roomId;
      const current = byRoom.get(key);
      if (!current || (compareAvailability(entry, current) ||
          current.hint.activeRooms.length - hint.activeRooms.length || compareId(entry, current)) < 0) {
        byRoom.set(key, entry);
      }
    }
  }
  return new Set(byRoom.values());
}

function preferredAccounts(entries, active) {
  const byHandle = new Map();
  for (const entry of entries) {
    if (!entry.hint?.handles.length) continue;
    const reported = new Set(entry.hint.reportedHandles);
    for (const handle of entry.hint.handles) {
      const key = entry.scope.company + '/' + handle;
      const candidate = {entry, reported: reported.has(handle), active: active.has(entry)};
      const current = byHandle.get(key);
      if (!current || (compareAvailability(entry, current.entry) ||
          Number(current.reported) - Number(candidate.reported) || Number(current.active) - Number(candidate.active) ||
          current.entry.hint.handles.length - entry.hint.handles.length || compareId(entry, current.entry)) < 0) {
        byHandle.set(key, candidate);
      }
    }
  }
  return new Set([...byHandle.values()].map(({entry}) => entry));
}

export function createTodayLiveSchedule({activeRefreshMs, refreshMs, ordinaryRefreshMs}) {
  const turns = new Map();
  const intervals = {active: activeRefreshMs, preferred: refreshMs, ordinary: ordinaryRefreshMs};

  function select(entries, at) {
    const active = activeAccounts(entries, at), preferred = preferredAccounts(entries, active);
    const next = new Map(companies.map(company => [company, new Map()]));
    for (const entry of entries) {
      const tier = active.has(entry) ? 'active' :
        preferred.has(entry) || entry.priorityUntil > at ? 'preferred' : 'ordinary';
      const due = !entry.failures && entry.hint?.observedAt != null
        ? entry.hint.observedAt + intervals[tier] : entry.dueAt;
      const queues = next.get(entry.scope.company);
      if (due < (queues.get(tier)?.due ?? Infinity)) queues.set(tier, {entry, due});
    }
    return next;
  }

  function pick(company, candidates, at) {
    const start = turns.get(company) ?? 0;
    // Reserve turns for directory and oldest-first scans even if active reads are overdue.
    for (let offset = 0; offset < dispatchOrder.length; offset++) {
      const index = (start + offset) % dispatchOrder.length;
      const candidate = candidates.get(dispatchOrder[index]);
      if (candidate?.due <= at) {
        turns.set(company, (index + 1) % dispatchOrder.length);
        return candidate.entry;
      }
    }
    return null;
  }

  return {select, pick};
}
