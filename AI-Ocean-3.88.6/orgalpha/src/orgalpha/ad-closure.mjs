import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {createAdArchive, decodeAdArchive} from './ad-archive.mjs';
import {adClosureStats, checkpointAt, checkpoints, maturityMs} from './ad-closure-stats.mjs';
import {consistentRoomSpend} from './center-ad-samples.mjs';
import {count, currentRoomReceipt, recent, reportIdentities} from './center-reports.mjs';
import {hasAwemes} from './center-rooms.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {resolveOrderAnalysis} from './order-analysis.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const midnight = at => beijingMidnight(beijingDay(at));
const cutoff = at => midnight(at) - 29 * dayMs;
const sameAccounts = (ids, set) => set?.size === ids.length && ids.every(id => set.has(id));
const sameSession = (a, b) => a.roomId === b.roomId && a.startedAt === b.startedAt &&
  a.anchorId === b.anchorId && a.awemeId === b.awemeId;
const overlaps = (room, other) => room.roomId !== other.roomId && other.status !== 'PREPARING' &&
  (other.anchorId === room.anchorId || other.awemeId === room.awemeId) &&
  (other.startedAt ?? 0) < (room.endedAt ?? Infinity) && (other.endedAt ?? Infinity) > room.startedAt;
const eligible = (account, at) => hasAwemes(account.data, at) && !account.data.awemes.limited;
const reportable = (account, awemeId, at) => eligible(account, at) &&
  (!account.selectedAwemes || account.selectedAwemes.has(awemeId)) &&
  reportIdentities(account).some(row => row.awemeId === awemeId);
const observed = room => room.status === 'END' && room.endedAt > room.startedAt;
const complete = row => !row.conflictAt && row.endedAt !== null && row.latest?.firstAt >= row.endedAt + maturityMs;
const retryDelay = failures => Math.min(3_600_000, 30_000 * 2 ** Math.min(7, failures));
const invalid = () => new Error('原场广告回执尚未核实');

function visible(row, allowed, handles) {
  return row.accountIds.every(id => allowed.has(id) && (!handles ||
    (handles instanceof Map ? handles.get(id) : handles)?.has(row.awemeId)));
}

function byHandle(pairs) {
  const result = new Map();
  for (const [accountId, handles] of pairs) {
    for (const id of handles) {
      if (!result.has(id)) result.set(id, new Set());
      result.get(id).add(accountId);
    }
  }
  return result;
}

function fullDirectory(accounts, at) {
  if (!accounts.every(account => eligible(account, at))) return new Map();
  return byHandle(accounts.map(account => [account.accountId, reportIdentities(account).map(item => item.awemeId)]));
}

function schedule(row) {
  if (!row.endedAt) return midnight(row.at) + dayMs;
  if (!row.latest) return row.endedAt;
  const elapsed = row.latest.firstAt - row.endedAt;
  const next = checkpoints.find(minutes => elapsed < minutes * 60_000);
  return next ? row.endedAt + next * 60_000 : null;
}

function compatible(row, room) {
  if (!sameSession(row, room)) return false;
  if (row.endedAt !== null) return row.endedAt === room.endedAt && observed(room);
  return !observed(room) || Math.floor((row.live?.observedAt ?? 0) / 1000) <= Math.floor(room.endedAt / 1000);
}

function partFor(previous, room, at) {
  const fen = room.reportedSpendFen, paid = room.reportedPaid;
  const rawFen = room.rawReportedSpendFen ?? fen;
  if (previous?.at >= at) return;
  const peakFen = Math.max(previous?.peakFen ?? 0, room.adPeakFen ?? 0, room.reportPeakFen ?? 0, fen ?? 0);
  const peakPaid = Math.max(previous?.peakPaid ?? 0, room.reportPeakPaid ?? 0, paid ?? 0);
  const valid = count(fen) && count(rawFen) && rawFen <= fen && count(paid) && count(peakFen) && paid >= peakPaid &&
    !room.reportRegressed && !room.paidConflict;
  return {at, peakFen, peakPaid, status: room.status, ...(valid && {rawFen, fen: peakFen, paid})};
}

function aggregate(row, at) {
  const status = row.endedAt ? 'END' : 'LIVING';
  const previous = row.endedAt ? row.latest : row.live;
  const since = Math.max(row.endedAt ?? row.startedAt, midnight(at));
  const adSamples = [];
  for (const accountId of row.accountIds) {
    const part = row.parts[accountId];
    if (part?.status !== status || !count(part.fen) || !count(part.paid) ||
        !recent(part.at, at, freshMs) || part.at <= previous?.observedAt || part.at <= row.conflictAt || part.at < since) return;
    if (row.scope === 'room' && row.accountIds.length > 1 && !count(part.rawFen)) return;
    adSamples.push({accountId, at: part.at, fen: part.fen, paid: part.paid, rawFen: part.rawFen ?? part.fen});
  }
  const firstAt = Math.min(...adSamples.map(item => item.at));
  const observedAt = Math.max(...adSamples.map(item => item.at));
  if (row.endedAt && checkpointAt(firstAt - row.endedAt) !== checkpointAt(observedAt - row.endedAt)) return;
  const {roomId, anchorId, awemeId, accountIds, startedAt, endedAt, scope: adScope, targetCostFen, targetCount, mode} = row;
  const room = {company: 'orgalpha', roomId, awemeId, anchorId, accountIds, startedAt, endedAt, status, observedAt,
    adEligible: true, adSamples};
  if (endedAt && adScope === 'room' && !consistentRoomSpend(adSamples)) return {room, conflict: true};
  const policy = {adScope, mode, targetCostFen, targetCount, ordersEnabled: false};
  const analysis = resolveOrderAnalysis(room, policy, at);
  if (analysis.source !== 'ad' || analysis.scope !== 'room') return;
  const {spendFen, count: paid} = analysis;
  const point = {firstAt, observedAt, spendFen, paid};
  return {point, room: {...room, orderAnalysis: analysis, sessionSpendFen: spendFen}};
}

export function createAdClosure({db, now, binding, scope, selection, settings}) {
  db.exec(`CREATE TABLE IF NOT EXISTS dd_ad_closure (
    roomId TEXT PRIMARY KEY, endedAt INTEGER, at INTEGER NOT NULL, nextAt INTEGER, payload TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS dd_ad_closure_due ON dd_ad_closure(nextAt, roomId) WHERE nextAt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS dd_ad_closure_end ON dd_ad_closure(endedAt,roomId);
  CREATE TABLE IF NOT EXISTS dd_ad_closure_sample (
    roomId TEXT NOT NULL REFERENCES dd_ad_closure ON DELETE CASCADE, observedAt INTEGER NOT NULL,
    firstAt INTEGER NOT NULL, spendFen INTEGER NOT NULL, paid INTEGER NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(roomId, observedAt)
  ) STRICT, WITHOUT ROWID`);
  const archive = createAdArchive(db);
  const active = db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? ORDER BY revision DESC LIMIT 1');
  const read = db.prepare('SELECT payload FROM dd_ad_closure WHERE roomId=?');
  const write = db.prepare(`INSERT INTO dd_ad_closure VALUES(?,?,?,?,?) ON CONFLICT(roomId) DO UPDATE SET
    endedAt=excluded.endedAt,at=excluded.at,nextAt=excluded.nextAt,payload=excluded.payload`);
  const dueRows = db.prepare(`SELECT payload FROM dd_ad_closure WHERE nextAt<=? AND coalesce(endedAt,at)<=?
    AND coalesce(endedAt,at)>=? AND at<=? ORDER BY nextAt,roomId`);
  const rows = db.prepare(`SELECT payload FROM dd_ad_closure WHERE endedAt>=? AND at<=?
    ORDER BY endedAt DESC,roomId`);
  const expire = db.prepare('DELETE FROM dd_ad_closure WHERE coalesce(endedAt,at)<?');
  const append = db.prepare('INSERT INTO dd_ad_closure_sample VALUES(?,?,?,?,?,?)');
  const samples = db.prepare(`SELECT firstAt,observedAt,spendFen,paid,revision FROM dd_ad_closure_sample
    WHERE roomId=? AND observedAt<=? ORDER BY observedAt`);
  const load = id => JSON.parse(read.get(id)?.payload ?? 'null');
  const selected = selection?.cached(() => byHandle(selection.pairs()));
  let running = false, cleaned, summaries;

  function save(row) {
    write.run(row.roomId, row.endedAt, row.at, row.nextAt, JSON.stringify(row));
    if (row.endedAt !== null) summaries?.dirty.add(row.roomId);
  }

  function authorized(row, requested) {
    if (row.scope !== scope || !row.stamp || binding(row) !== row.stamp ||
        requested && !sameAccounts(row.accountIds, requested.get(row.awemeId))) return false;
    if (!selection) return row.selectedAt === null;
    if (!row.selectedAt || !sameAccounts(row.accountIds, selected().get(row.awemeId))) return false;
    return row.accountIds.every((id, i) => {
      const since = selection.since(id);
      return since === row.selectedAt[i] ||
        selection.continuous(id, row.selectedAt[i], since, new Set([row.awemeId])).has(row.awemeId);
    });
  }

  function initialize(room, ids) {
    const {roomId, awemeId, anchorId, startedAt, name} = room;
    const accountIds = [...ids].sort();
    const {mode, targetCostFen, targetCount} = settings.read(room);
    const identity = {roomId, awemeId, anchorId, accountIds, startedAt, name};
    const key = ['orgalpha', 'ad', 'room', awemeId, accountIds, targetCostFen, targetCount];
    return {...identity, scope, mode, targetCostFen, targetCount, stamp: binding(identity),
      binding: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
      selectedAt: selection ? accountIds.map(selection.since) : null, parts: {}, endedAt: null, at: 0,
      attempts: 0, failures: 0, live: null, liveReadings: 0, initial: null, latest: null,
      firstIncreaseAt: null, points: {}, readings: 0, revision: 0};
  }

  function pendingClosure(account, room, at) {
    const row = load(room.roomId);
    if (!row || row.at > at || !row.accountIds.includes(account.accountId) || !compatible(row, room) ||
        !authorized(row, account.requestedAccountsByAweme)) return;
    const verified = complete(row);
    return {observedAt: row.at, peakFen: row.parts[account.accountId]?.peakFen, status: verified ? 'verified' : 'pending', seal: verified ? row.binding : null};
  }

  function archivePrevious(room, at) {
    const prior = active.get(room.roomId);
    if (prior) {
      const other = decodeAdArchive(prior);
      if (!other || !sameSession(room, other) || room.endedAt !== other.endedAt ||
          !sameAccounts(room.accountIds, new Set(other.accountIds)) || prior.recordedAt > at ||
          other.observedAt > room.observedAt || other.orderAnalysis.source !== 'ad' ||
          other.orderAnalysis.scope === 'room' && (other.orderAnalysis.spendFen > room.sessionSpendFen ||
            other.orderAnalysis.count > room.orderAnalysis.count)) return;
    }
    archive.record([{...room, anchorName: binding.label?.(room) ?? null}], at);
    const saved = active.get(room.roomId);
    const current = saved?.active && decodeAdArchive(saved);
    return current?.observedAt === room.observedAt && current.orderAnalysis.count === room.orderAnalysis.count &&
      current.orderAnalysis.spendFen === room.sessionSpendFen;
  }

  function commit(row, at) {
    const result = aggregate(row, at);
    let reading;
    if (result?.conflict) {
      const {room} = result;
      const prior = active.get(room.roomId);
      const saved = prior?.active && decodeAdArchive(prior);
      if (saved && sameSession(room, saved) && saved.endedAt === room.endedAt &&
          saved.observedAt <= room.observedAt && sameAccounts(row.accountIds, new Set(saved.accountIds))) {
        archive.record([{...room, adConflict: true}], at);
      }
      row.conflictAt = room.observedAt;
      const planned = schedule(row);
      row.nextAt = planned === null ? null : Math.max(planned, at + retryDelay(row.failures++));
      save(row);
      return result;
    }
    if (result && !row.endedAt) {
      row.live = result.point;
      row.liveReadings++;
    } else if (result) {
      const {point, room} = result;
      const last = row.latest;
      const changed = !!last && (last.paid !== point.paid || last.spendFen !== point.spendFen);
      const minutes = checkpointAt(point.firstAt - row.endedAt);
      if (changed || row.conflictAt || row.readings < 2 || !row.points[minutes]) {
        if (row.endedAt <= midnight(at) && !archivePrevious(room, at)) return;
        if (changed) row.revision++;
        row.readings++;
        reading = point;
        row.initial ??= point;
        row.points[minutes] ??= point;
        if (point.paid > row.initial.paid) row.firstIncreaseAt ??= point.observedAt;
      }
      row.latest = point;
      delete row.conflictAt;
      row.failures = 0;
    }
    const planned = schedule(row);
    if (result || !row.failures) row.nextAt = planned;
    save(row);
    if (reading) append.run(row.roomId, reading.observedAt, reading.firstAt, reading.spendFen, reading.paid, row.revision);
    return result;
  }

  function collect(row, id, room, at) {
    if (!compatible(row, room)) return false;
    const part = partFor(row.parts[id], room, at);
    if (!part) return false;
    row.parts[id] = part;
    row.at = Math.max(row.at, at);
    if (observed(room)) row.endedAt = room.endedAt;
    return true;
  }

  function capture(accounts, at) {
    const requested = selected?.() ?? fullDirectory(accounts, at);
    const changed = new Map();
    transaction(db, () => {
      const since = cutoff(at);
      if (cleaned !== since) expire.run(since);
      for (const account of accounts) {
        const {accountId, data: {rooms}} = account;
        if (account.selectedAwemes && rooms.selection !== account.selectionStamp) continue;
        const facts = rooms.midnight ? rooms.rows.concat(rooms.midnight) : rooms.rows;
        for (const room of facts) {
          const {roomId, awemeId, observedAt} = room;
          const ids = requested.get(awemeId);
          if (!currentRoomReceipt({account, room}, room, at) || !ids?.has(accountId) ||
              !isAccountList([...ids]) || !reportable(account, awemeId, at) || facts.some(other => overlaps(room, other)) ||
              room.demo || room.company !== undefined && room.company !== 'orgalpha' ||
              room.accountId !== undefined && room.accountId !== accountId) continue;
          const row = changed.get(roomId) ?? load(roomId) ?? initialize(room, ids);
          if (row.at > at || !authorized(row, requested) || !collect(row, accountId, room, observedAt)) continue;
          changed.set(roomId, row);
        }
      }
      for (const row of changed.values()) commit(row, at);
    });
    cleaned = cutoff(at);
  }

  function due(at, requested) {
    if (running) return null;
    for (const {payload} of dueRows.iterate(at, midnight(at), cutoff(at), at)) {
      const row = JSON.parse(payload);
      if (row.mode !== 'crm' && (scope !== 'unknown' || row.accountIds.length === 1) && authorized(row, requested)) return row;
    }
    return null;
  }

  function assertCurrent(io, row, since) {
    const at = now();
    if (!io.available() || at < since || beijingDay(at) !== beijingDay(since)) throw invalid();
    const accounts = io.accounts();
    const requested = selected?.() ?? fullDirectory(accounts, at);
    if (!authorized(row, requested)) throw invalid();
    const owners = new Map(accounts.map(account => [account.accountId, account]));
    for (const id of row.accountIds) {
      const owner = owners.get(id);
      if (!owner || !reportable(owner, row.awemeId, at)) throw invalid();
    }
  }

  function recheck(rows, row, accountId, at) {
    if (!Array.isArray(rows) || rows.length > 4096 || rows.failedManualAwemeIds?.length) throw invalid();
    const reports = rows.filter(room => room?.roomId === row.roomId);
    if (reports.length !== 1) throw invalid();
    const [room] = reports;
    if (!observed(room) || !count(room.endedAt) || room.endedAt > midnight(at) ||
        rows.some(other => !isAccountId(other?.roomId) || other.awemeId !== row.awemeId || overlaps(room, other)) ||
        room.demo || room.company !== undefined && room.company !== 'orgalpha' ||
        room.accountId !== undefined && room.accountId !== accountId ||
        room.observedAt !== undefined && room.observedAt !== at ||
        !collect(row, accountId, room, at)) throw invalid();
  }

  async function recover(item, io) {
    if (running) return;
    const start = now(), row = load(item.roomId);
    if (!row || row.nextAt === null || row.nextAt > start || (row.endedAt ?? row.at) > midnight(start) ||
        row.at > start || row.at !== item.at || row.nextAt !== item.nextAt) return;
    running = true;
    let retry;
    try {
      assertCurrent(io, row, start);
      const date = beijingDay(row.endedAt ?? row.at);
      const boundary = !row.endedAt || row.endedAt === beijingMidnight(date) + dayMs - 1000;
      for (const id of row.accountIds) {
        const {rows, retryAt} = await io.rooms(id, [row.awemeId], date, boundary);
        assertCurrent(io, row, start);
        if (retryAt) {
          retry = retryAt;
          throw invalid();
        }
        recheck(rows, row, id, now());
      }
      transaction(db, () => {
        const current = load(item.roomId);
        if (current?.at !== item.at || current.nextAt !== item.nextAt) return;
        row.attempts++;
        if (!commit(row, now())) throw invalid();
      });
    } catch (error) {
      if (error?.code === 'ERR_SQLITE_ERROR') throw error;
      const current = load(item.roomId);
      if (current?.at !== item.at || current.nextAt !== item.nextAt) return;
      current.attempts++;
      const delay = retryDelay(current.failures++);
      current.nextAt = retry > now() ? retry : now() + delay;
      save(current);
    } finally {
      running = false;
    }
  }

  function list(allowed, at, authorizedAwemes) {
    const ids = new Set(allowed);
    const result = [];
    for (const {payload} of rows.iterate(cutoff(at), at)) {
      const row = JSON.parse(payload);
      if (!visible(row, ids, authorizedAwemes) || !authorized(row, selected?.())) continue;
      const {roomId, awemeId, anchorId, accountIds, startedAt, endedAt, binding, scope, targetCostFen, targetCount,
        live, liveReadings, attempts, nextAt, revision} = row;
      const latest = row.conflictAt ? null : row.latest;
      const mature = complete(row);
      const readings = samples.all(roomId, at).map(point => ({...point, delayMs: point.observedAt - endedAt}));
      result.push({company: 'orgalpha', roomId, awemeId, anchorId, accountIds, startedAt, endedAt, day: beijingDay(endedAt),
        binding, scope, targetCostFen, targetCount, status: mature ? 'verified' : 'pending', mature, revision,
        corrected: revision > 0, firstAt: latest?.firstAt ?? null, observedAt: latest?.observedAt ?? null,
        spendFen: latest?.spendFen ?? null, paid: latest?.paid ?? null, attempts, nextAt, live, liveReadings, samples: readings});
    }
    return result;
  }

  function stats(allowed, at, handles) {
    const since = cutoff(at), version = selection?.version(), roster = binding.version?.();
    const ids = new Set(allowed);
    let cache = summaries;
    function store(row) {
      if (!row || row.endedAt < since) return;
      if (row.at > at) {
        cache.until = Math.min(cache.until, row.at);
        return;
      }
      if (!authorized(row, selected?.())) return;
      delete row.parts;
      cache.data.set(row.roomId, row);
    }
    if (!cache || db.isTransaction || cache.since !== since || cache.at > at || at >= cache.until ||
        cache.version !== version || cache.roster !== roster) {
      cache = {since, at, version, roster, until: binding.nextChange?.(at) ?? Infinity, data: new Map(), dirty: new Set()};
      for (const {payload} of rows.iterate(since, Number.MAX_SAFE_INTEGER)) store(JSON.parse(payload));
      if (!db.isTransaction) summaries = cache;
    } else {
      for (const id of cache.dirty) {
        cache.data.delete(id);
        store(load(id));
      }
      cache.dirty.clear();
      cache.at = at;
    }
    return adClosureStats([...cache.data.values()].filter(row => visible(row, ids, handles)), at);
  }

  return {pendingClosure, capture, due, recover, list, stats};
}
