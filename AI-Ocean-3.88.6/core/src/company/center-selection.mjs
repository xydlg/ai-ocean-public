import {randomUUID} from 'node:crypto';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {count, recent} from './center-reports.mjs';
import {awemeTtlMs, hasAwemes, orderSamples} from './center-rooms.mjs';
import {dayMs, flags, freshMs, staleSelection} from './center-store.mjs';

const empty = new Set();
const coverageMs = 120_000;

function observed(data, at, day) {
  const {rooms} = data;
  return hasAwemes(data, at) && !data.awemes.limited && rooms.day === day && !rooms.failures && !rooms.limited &&
    rooms.at === rooms.checkedAt && recent(rooms.at, at, freshMs);
}

function living(room, source) {
  return room.status === 'LIVING' && room.endedAt === null && room.observedAt === source.at &&
    room.startedAt > 0 && room.startedAt <= room.observedAt;
}

export function collecting(account, at, day) {
  return account.liveAwemes.size > 0 && observed(account.data, at, day);
}

function priorReports(rooms, selected) {
  if (!selected.size) return;
  const reports = new Map();
  for (const row of rooms.priorReports ?? []) if (selected.has(row.awemeId)) reports.set(row.roomId, row);
  for (const row of rooms.midnight ? rooms.rows.concat(rooms.midnight) : rooms.rows) {
    const {roomId, anchorId, awemeId, name, startedAt, observedAt} = row;
    if (!selected.has(awemeId) || !anchorId || !startedAt) continue;
    const closed = row.status === 'END' && row.endedAt > startedAt && row.endedAt <= observedAt;
    if (!closed && (row.endedAt !== null || !['LIVING', 'PAUSE'].includes(row.status))) continue;
    const last = row.reportedSpendFen ?? row.lastReportedSpendFen;
    const report = !count(last) && row.priorReport ? {...row.priorReport, name: name ?? row.priorReport.name, observedAt} :
      {roomId, anchorId, awemeId, name, startedAt, observedAt, last, peak: row.reportPeakFen ?? last};
    if (living(row, rooms)) report.lastLiveAt = observedAt;
    else if (!closed && row.lastLiveAt) report.lastLiveAt = row.lastLiveAt;
    if (!closed && row.status === 'PAUSE') report.lastOpenAt = observedAt;
    if (closed) report.endedAt = row.endedAt;
    reports.set(roomId, report);
  }
  return reports.size ? [...reports.values()] : undefined;
}

function projectionExpiry(rows, projected, at, day) {
  let until = beijingMidnight(day) + dayMs;
  function observe(stamp, ttl) {
    if (!count(stamp)) return;
    const next = stamp > at ? stamp : stamp + ttl;
    if (next > at) until = Math.min(until, next);
  }
  function limit(source) {
    if (!(source.limited ?? source.reportLimited)) return;
    observe(source.checkedAt, 0);
    observe(source.retryAt, 0);
  }
  for (const [i, {data}] of rows.entries()) {
    limit(data.rooms);
    limit(data.cost);
    limit(data.detail);
    const row = projected[i];
    if (!row.requestedAwemes.size) continue;
    observe(data.awemes.at, awemeTtlMs);
    observe(data.rooms.at, freshMs);
    observe(data.rooms.at, coverageMs);
    observe(data.rooms.firstProbeAt, coverageMs);
    const {rooms} = row.data;
    for (const room of rooms.priorReports ?? []) observe(room.lastLiveAt, freshMs);
    for (const room of rooms.rows) if (room.status === 'END') observe(room.lastLiveAt, freshMs);
  }
  return until;
}

// 每个进程先重新探测场次。只在同一户的选择未变且连续确认同一场在播时沿用实时读数。
export function createCenterSelection(selection, retainLimit, pendingClosure) {
  const session = randomUUID();
  const settings = selection.cached(() => {
    const pairs = selection.pairs(), accountsByAweme = new Map(), changes = new Map();
    for (const [id, handles] of pairs) {
      changes.set(id, selection.since(id));
      for (const handle of handles) {
        if (!accountsByAweme.has(handle)) accountsByAweme.set(handle, new Set());
        accountsByAweme.get(handle).add(id);
      }
    }
    return {pairs, accountIds: new Set(pairs.keys()), accountsByAweme, changes, manual: selection.manualPairs()};
  });

  function retainedAwemes(accountId, rooms, selected, selectedAt) {
    if (!selected.size || !selectedAt || typeof rooms.selection !== 'string') return empty;
    const previousAt = Number(/\/([1-9]\d*)$/u.exec(rooms.selection)?.[1]);
    if (previousAt === selectedAt) return selected;
    if (!Number.isSafeInteger(previousAt) || previousAt > selectedAt) return empty;
    return selection.continuous(accountId, previousAt, selectedAt, selected);
  }

  function project(row, at, day, scope) {
    const {accountId, data} = row;
    const requestedAwemes = scope.pairs.get(accountId) ?? empty;
    const manualAwemeIds = scope.manual.get(accountId);
    const selectedAwemes = new Set(), liveAwemes = new Set();
    if (requestedAwemes.size && hasAwemes(data, at) && !data.awemes.limited) {
      for (const {awemeId} of data.awemes.rows) if (requestedAwemes.has(awemeId)) selectedAwemes.add(awemeId);
      if (manualAwemeIds) for (const id of manualAwemeIds) if (requestedAwemes.has(id)) selectedAwemes.add(id);
    }
    const selectedAt = scope.changes.get(accountId);
    const stamp = session + '/' + selectedAt;
    const current = selectedAwemes.size && data.rooms.selection === stamp;
    const verified = current && observed(data, at, day);
    // 跨进程只沿用同一选户范围的完整回执时间来判断断采，场次仍须重新探测。
    let priorProbeAt = !current && selectedAwemes.size && selectedAt > 0 &&
      typeof data.rooms.selection === 'string' && data.rooms.selection.length === stamp.length &&
      data.rooms.selection.endsWith('/' + selectedAt) &&
      data.rooms.at >= Math.max(row.addedAt, selectedAt) && observed(data, at, day) &&
      !data.rooms.failedManualAwemeIds?.length ? data.rooms.at : undefined;
    if (verified) for (const room of data.rooms.rows) {
      if (selectedAwemes.has(room.awemeId) && living(room, data.rooms) &&
          !data.rooms.failedManualAwemeIds?.includes(room.awemeId)) liveAwemes.add(room.awemeId);
    }
    const retained = current ? selectedAwemes : retainedAwemes(accountId, data.rooms, selectedAwemes, selectedAt);
    const rooms = verified ? data.rooms : {
      ...(current ? data.rooms : retainLimit(data.rooms, at)),
      rows: data.rooms.rows.filter(room => room.status === 'END' && retained.has(room.awemeId)),
      orderWindows: data.rooms.orderWindows?.filter(room => retained.has(room.awemeId)),
      priorReports: priorReports(data.rooms, retained),
    };
    // 缺报仅提高复查优先级，不续期在播、投放或订单凭据。
    let rechecking;
    function missing(room) {
      if (!room.endedAt && recent(room.lastLiveAt, at, freshMs) &&
          selectedAwemes.has(room.awemeId) && !liveAwemes.has(room.awemeId)) {
        if (room.lastLiveAt !== data.rooms.at) priorProbeAt = undefined;
        (rechecking ??= new Set()).add(room.awemeId);
      }
    }
    rooms.priorReports?.forEach(missing);
    for (const room of rooms.rows) if (room.status === 'END') missing(room);
    const view = liveAwemes.size ? data : {...data, rooms, cost: retainLimit(data.cost, at), detail: retainLimit(data.detail, at)};
    if (!current && requestedAwemes.size && data.liveAdPeaks?.length) {
      const continuous = new Map([[selectedAt, requestedAwemes]]);
      view.liveAdPeaks = data.liveAdPeaks.filter(peak => {
        const since = peak.selectedAt;
        if (!Number.isSafeInteger(since) || since > selectedAt) return false;
        if (!continuous.has(since)) continuous.set(since, selection.continuous(accountId, since, selectedAt, requestedAwemes));
        return continuous.get(since).has(peak.awemeId);
      }).map(peak => ({...peak, selectedAt}));
    }
    return {...row, data: view, requestedAwemes, selectedAwemes, manualAwemeIds, liveAwemes,
      roomsVerified: !!verified, priorProbeAt, selectedAt, selectionStamp: stamp,
      requestedAccountsByAweme: scope.accountsByAweme, pendingClosure, rechecking};
  }

  let snapshot;
  function accounts(rows, at) {
    const scope = settings();
    if (snapshot?.rows === rows && snapshot.scope === scope && snapshot.at <= at && at < snapshot.until) {
      snapshot.at = at;
      return snapshot.projected;
    }
    const day = beijingDay(at), frozen = Object.isFrozen(rows);
    const projected = rows.map(row => project(row, at, day, scope));
    const {groups} = probeGroups(projected, at, day);
    for (const row of projected) {
      const {rooms} = row.data;
      const received = rooms.day === day && rooms.at != null;
      row.probeCovered = row.selectedAwemes.size > 0 && !rooms.failures && !rooms.limited &&
        !rooms.failedManualAwemeIds?.length && (!received || row.roomsVerified) &&
        [...row.selectedAwemes].every(id => {
          const group = groups.get(id);
          if (!group || group.liveAt != null || group.rechecking) return false;
          return recent(received ? rooms.at : group.first, at, coverageMs);
        });
      if (frozen) Object.freeze(row);
    }
    if (frozen) snapshot = {rows, scope, at, until: projectionExpiry(rows, projected, at, day), projected: Object.freeze(projected)};
    return projected;
  }

  function updated(row, previous, at, day) {
    const scope = settings();
    if (row.selectedAt !== scope.changes.get(row.accountId)) throw staleSelection();
    const {rooms} = row.data;
    if (previous) {
      rooms.selection = row.selectionStamp;
      if (previous.selection === row.selectionStamp && previous.day === day && previous.at <= at) {
        rooms.firstProbeAt = previous.firstProbeAt ?? previous.at;
      } else {
        rooms.firstProbeAt = at;
        if (pendingClosure) for (const room of rooms.rows) {
          if (room.status !== 'END' || !room.endedAt || room.observedAt !== at) continue;
          const saved = pendingClosure(row, room, at);
          if (saved?.status === 'pending' && !saved.seal) room.pendingSince = saved.observedAt;
        }
      }
      const reports = previous.selection === row.selectionStamp ?
        priorReports(previous, row.selectedAwemes) : previous.priorReports;
      if (reports?.length) {
        // 缺场仅保留逐房比较依据，不能用同号另一场抵销，也不延长实时读数的有效期。
        const seen = new Map(rooms.rows.map(room => [room.roomId, room]));
        const since = beijingMidnight(day) - dayMs;
        const closed = new Map(rooms.midnight?.map(room => [room.roomId, room]));
        for (const room of rooms.orderWindows ?? []) if (room.endedAt) closed.set(room.roomId, room);
        const missing = [];
        for (const report of reports) {
          if (report.observedAt < since || report.observedAt > at) continue;
          const current = seen.get(report.roomId);
          if (current && (current.startedAt !== null || current.awemeId !== report.awemeId ||
              current.anchorId !== report.anchorId)) continue;
          const end = closed.get(report.roomId);
          if (!end || end.awemeId !== report.awemeId || end.anchorId !== report.anchorId || end.startedAt !== report.startedAt ||
              Math.floor(end.endedAt / 1000) < Math.floor(report.lastLiveAt / 1000)) missing.push(report);
          else if (end.endedAt < since + dayMs) missing.push({...report, endedAt: end.endedAt,
            observedAt: end.observedAt, peak: end.reportPeakFen ?? end.reportedSpendFen ?? report.peak});
        }
        if (missing.length) rooms.priorReports = missing.slice(-4096);
      }
      const prior = new Map(previous.rows.filter(room => living(room, previous)).map(room => [room.roomId, room]));
      const live = rooms.rows.filter(room => living(room, rooms));
      for (const room of live) {
        const before = prior.get(room.roomId);
        room.liveSince = before?.liveSince ?? before?.observedAt ?? at;
        if (room.reportedSpendFen > 0 && (before?.reportedSpendFen ?? before?.lastReportedSpendFen) === 0) {
          row.data.detail.spendStarted = true;
        }
      }
      if (prior.size !== live.length || live.some(room => !prior.has(room.roomId))) {
        row.data.cost = retainLimit(row.data.cost, at);
        row.data.detail = retainLimit(row.data.detail, at);
        for (const room of live) if (!prior.has(room.roomId)) room.orders = null;
      }
    }
    Object.assign(row, project(row, at, day, scope));
  }

  return {accounts, updated, accountIds: () => settings().accountIds, requested: () => settings().accountsByAweme,
    project: (row, at, day) => project(row, at, day, settings())};
}

function probeGroups(accounts, at, day) {
  const groups = new Map(), candidates = [], midnight = beijingMidnight(day);
  for (const account of accounts) {
    const {selectedAwemes, data, busy, removed, started} = account;
    if (removed || !selectedAwemes.size || !hasAwemes(data, at) || data.awemes.limited) continue;
    const {rooms} = data;
    const verified = observed(data, at, day), reading = !!(busy & flags.rooms);
    const ready = !busy && !(started & flags.rooms) && !(rooms.checkedAt <= at && rooms.retryAt > at);
    const stamp = verified ? rooms.at : -1;
    const failed = verified && rooms.failedManualAwemeIds ? new Set(rooms.failedManualAwemeIds) : empty;
    if (ready) candidates.push({account, stamp});
    for (const id of selectedAwemes) {
      let group = groups.get(id);
      if (!group) {
        group = {size: 0, covered: 0, first: Infinity, last: -Infinity, oldest: Infinity};
        groups.set(id, group);
      }
      if (account.rechecking?.has(id)) group.rechecking = true;
      if (failed.has(id)) continue;
      group.size++;
      if (verified || reading) group.covered++;
      if (reading) group.reading = true;
      if (verified) {
        group.first = Math.min(group.first, rooms.firstProbeAt ?? rooms.at);
        group.last = Math.max(group.last, rooms.at);
      }
      if (ready && (stamp < group.oldest || stamp === group.oldest &&
          selectedAwemes.size > group.next.selectedAwemes.size)) {
        group.oldest = stamp;
        group.next = account;
      }
    }
    for (const room of rooms.rows) {
      if (!selectedAwemes.has(room.awemeId) || failed.has(room.awemeId)) continue;
      const group = groups.get(room.awemeId);
      if (verified && room.status === 'END' && room.endedAt > midnight && room.observedAt === rooms.at) {
        group.endedAt = Math.max(group.endedAt ?? 0, room.endedAt);
        if (room.pendingSince != null) group.pendingSince = Math.min(group.pendingSince ?? Infinity, room.pendingSince);
        if (midnight + dayMs - at <= coverageMs) group.closed = true;
      }
      if (!verified || !living(room, rooms)) continue;
      const openings = group.openings ??= new Map();
      openings.set(room.roomId, Math.min(openings.get(room.roomId) ?? Infinity, room.liveSince ?? room.observedAt));
    }
    for (const room of rooms.midnight ?? []) {
      if (!room.probeComplete && room.endedAt <= midnight && selectedAwemes.has(room.awemeId)) {
        groups.get(room.awemeId).closed = true;
      }
    }
  }
  for (const group of groups.values()) {
    // 同轮新登记的历史场次仍按普通节奏轮查，恢复启动前待核实的结算时才加急。
    if (group.pendingSince < group.first) group.closed = true;
    if (!group.openings) continue;
    for (const stamp of group.openings.values()) group.liveAt = Math.max(group.liveAt ?? 0, stamp);
  }
  return {groups, candidates};
}

export function selectedProbes(accounts, at, day, idleMs, liveInterval, reserve) {
  const {groups, candidates} = probeGroups(accounts, at, day);
  const idle = reserve?.(groups);
  const due = new Map();
  function plan(account, priority, readyAt, expiresAt) {
    if (readyAt > at) return;
    const deadline = expiresAt ?? readyAt;
    const prior = due.get(account);
    if (!prior || priority < prior.priority || priority === prior.priority && deadline < prior.deadline) {
      due.set(account, {priority, deadline});
    }
  }
  for (const group of groups.values()) {
    if (recent(group.endedAt, at, idleMs)) group.closed = true;
    if (!group.next || group.liveAt != null || group.rechecking) continue;
    if (!group.reading) {
      const interval = !group.closed && !group.rechecking && idle?.has(group.next) ? 105_000 : idleMs;
      plan(group.next, 1, Math.max(0, group.last + interval));
    }
    // 首轮按已查和在途户数摊开。合查的在播号不断刷新本户，也不能推迟其他户的首查。
    if (group.oldest < 0) {
      plan(group.next, 2, group.first + Math.floor(coverageMs * group.covered / group.size), group.first + coverageMs);
    } else if (!group.reading && group.covered === group.size) {
      const nextSlot = Math.max(group.oldest + liveInterval, group.last + Math.ceil(coverageMs / group.size));
      plan(group.next, 2, nextSlot, group.oldest + coverageMs);
    }
  }
  for (const {account, stamp} of candidates) {
    const {selectedAwemes, data, pending} = account;
    const {rooms} = data;
    if (pending & flags.rooms || rooms.failures) plan(account, 0, rooms.retryAt ?? 0);
    if (stamp >= 0 && rooms.failedManualAwemeIds?.length) plan(account, 1, stamp + idleMs);
    if (stamp >= 0) plan(account, 2, stamp + coverageMs);
    for (const id of selectedAwemes) {
      const group = groups.get(id);
      if (group.liveAt != null) {
        // 只对早于本场首次发现的回执立即补查。空回执不能代替在播证据，也不重复触发扩查。
        const interval = reserve && !account.managed && !account.pending && !group.rechecking
          ? account.roomInterval ?? liveInterval : liveInterval;
        plan(account, 0, stamp < group.liveAt ? group.liveAt : stamp + interval);
        continue;
      }
      if (group.rechecking) {
        const previous = stamp < 0 ? group.first : stamp;
        plan(account, 0, Number.isFinite(previous) ? previous + liveInterval : 0);
      }
      if (group.closed) {
        const end = group.endedAt ?? 0;
        plan(account, 0, stamp < end ? end : stamp + coverageMs);
      }
    }
  }
  const probe = account => due.has(account);
  probe.priority = account => due.get(account)?.priority ?? 3;
  probe.deadline = account => due.get(account)?.deadline ?? Infinity;
  return probe;
}

export function selectedOrders(group, busy, at, day) {
  if (group.mixed || group.entries.some(({account, room}) =>
    busy.get(account.accountId) & (flags.awemes | flags.rooms) || account.pending & flags.rooms ||
    account.data.rooms.failedManualAwemeIds?.includes(room.awemeId))) return false;
  if (group.room.status === 'END') {
    return !!group.room.anchorId && !!orderSamples(group, at) && group.entries.every(({account, room}) =>
      account.selectedAwemes.has(room.awemeId) && observed(account.data, at, day));
  }
  return group.room.status === 'LIVING' && group.room.endedAt === null && group.entries.every(({account, room}) =>
    collecting(account, at, day) && account.liveAwemes.has(room.awemeId) && living(room, account.data.rooms));
}
