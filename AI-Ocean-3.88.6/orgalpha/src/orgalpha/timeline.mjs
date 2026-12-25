import {createHash} from 'node:crypto';
import {validReportId} from '../observation/api-daily.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {count, recent} from './center-reports.mjs';
import {localSpendAt} from './center-rooms.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {officialSamples, validatedCostBasis} from './cost-basis.mjs';
import {directoryComplete} from './directory-coverage.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId} from './server-config.mjs';

const minute = 60_000;
const interval = 5 * minute;
const windowMs = 25 * interval;
const retention = 2 * dayMs;
const maxPoints = 4096;
const maxRooms = 512;
const observationFields = ['anchorId', 'status', 'endedAt', 'observedAt', 'ordersAt', 'orderCount', 'sessionSpendFen', 'partial'];

function scopeOf(room, accounts, midnight, asOf, at, orderBinding) {
  const {roomId, anchorId, awemeId, startedAt, endedAt, observedAt, status, accountIds} = room;
  if (!validReportId(roomId) || anchorId != null && !validReportId(anchorId) ||
      !handle(awemeId) || !count(startedAt) || !count(observedAt) ||
      startedAt > observedAt || observedAt > asOf || typeof room.partial !== 'boolean' ||
      room.sessionSpendFen !== null && !count(room.sessionSpendFen) ||
      room.orderCount !== null && !count(room.orderCount)) return null;
  if (status === 'END') {
    if (!count(endedAt) || endedAt <= startedAt || endedAt <= midnight || endedAt > observedAt) return null;
  } else if (!['LIVING', 'PAUSE'].includes(status) || endedAt !== null ||
      observedAt < midnight || !recent(observedAt, at, freshMs)) return null;
  if (!Array.isArray(accountIds) || !accountIds.length || new Set(accountIds).size !== accountIds.length ||
      !accountIds.every(id => accounts.get(id)?.has(awemeId))) return null;
  const binding = orderBinding === undefined ? 'standalone' : orderBinding(room);
  if (orderBinding !== undefined && (typeof binding !== 'string' || !/^[a-f0-9]{64}$/u.test(binding))) return null;
  const identity = ['orgalpha:timeline:2', roomId, anchorId ?? null, awemeId, startedAt, [...accountIds].sort(), binding];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function sessions(state, at, orderBinding) {
  const {health, asOf} = state;
  const result = new Map();
  if (state.company !== 'orgalpha' || state.demo || health?.directoryReady !== true || health.collectorError ||
      !recent(health.directoryAt, at, freshMs) || !recent(asOf, at, freshMs)) return result;
  const accounts = new Map();
  for (const {accountId, awemes} of state.accounts) {
    if (!isAccountId(accountId) || accounts.has(accountId) || !Array.isArray(awemes)) return result;
    accounts.set(accountId, new Set(awemes.filter(row => row.valid !== false).map(row => row.awemeId)));
  }
  const complete = directoryComplete(health.directory, accounts.size);
  const midnight = beijingMidnight(beijingDay(at));
  const seen = new Set();
  for (const room of state.rooms) {
    if (seen.has(room.roomId)) {
      result.delete(room.roomId);
      continue;
    }
    seen.add(room.roomId);
    const scope = scopeOf(room, accounts, midnight, asOf, at, orderBinding);
    if (!scope) continue;
    // 中心只在本场归属已核实且全部关联户可见时提供实单观测时间。
    const orders = health.ordersEnabled === true && count(room.ordersAt) && room.ordersAt >= (room.endedAt ?? room.startedAt) &&
      room.ordersAt <= asOf;
    if (!orders && (!complete || room.orderCount !== null)) continue;
    result.set(room.roomId, {room, scope, orders});
  }
  return result;
}

function updatedSessions(full, state, at, orderBinding) {
  if (!full || full.health?.directoryAt !== state.health.directoryAt || full.asOf < state.asOf ||
      full.health.ordersEnabled !== state.health.ordersEnabled || !Array.isArray(full.rooms) ||
      !Array.isArray(full.accounts) || full.health.directory?.accounts !== full.accounts.length) return new Map();
  return sessions(full, at, orderBinding);
}

function canRecheck(recorded, room, ordersEnabled, at) {
  if (room.observedAt <= recorded.observedAt || recorded.anchorId !== room.anchorId ||
      !recent(recorded.observedAt, at, freshMs) || !recent(recorded.latest?.at, at, freshMs) ||
      recorded.latest.at > recorded.observedAt || recorded.ordersEnabled !== ordersEnabled) return false;
  if (ordersEnabled === false) return recorded.ordersAt === null && room.ordersAt === null;
  return recorded.orders && room.ordersAt >= recorded.ordersAt;
}

function observations(room, previous, now) {
  if (previous?.at > room.observedAt) return [];
  const {sessionSpendFen, endedAt} = room;
  const at = endedAt ?? room.observedAt;
  const local = room.spendByAccount?.length === 0 && room[localSpendAt] === at;
  // 新订单身份尚无消耗差分时，首笔实单仅按自身截止时间记录。
  if (local && !previous && sessionSpendFen === null && room.ordersAt > at) {
    return [{at: room.ordersAt, sessionSpendFen: null, orderCount: room.orderCount, incomplete: true}];
  }
  const direct = endedAt === null && room.ordersAt === at;
  const reports = direct && room.spendByAccount !== undefined ? officialSamples(room, now) : null;
  const aligned = direct && (local || room.spendByAccount === undefined || reports?.through === at && at - reports.firstAt <= minute);
  const orderCount = endedAt !== null || aligned ? room.orderCount : null;
  const current = {at, sessionSpendFen, orderCount,
    incomplete: room.partial || room.ordersPartial || room.reportRegressed || sessionSpendFen === null || orderCount === null};
  if (endedAt !== null) return [current];
  const due = [];
  const basis = room.costBasis && !room.ordersPartial && validatedCostBasis(room, now);
  if (basis && (!previous || basis.through <= previous.at || basis.through - previous.at >= minute)) {
    due.push({at: basis.through, sessionSpendFen: basis.spendFen, orderCount: basis.orderCount, incomplete: false});
  }
  const latestAt = Math.max(previous?.at ?? -Infinity, due[0]?.at ?? -Infinity);
  if (at === latestAt) {
    if (basis?.through !== at && previous?.partial && !current.incomplete) due.push(current);
    return due;
  }
  // 实单扫描比消耗采样慢，已有近期配对时等待下轮核算，避免每轮都制造缺口。
  if (at - latestAt >= minute && (!basis || !current.incomplete || at - latestAt >= 2 * minute)) due.push(current);
  return due;
}

function sample({at, sessionSpendFen, orderCount, incomplete}, previous, scope, retained) {
  const elapsed = previous ? at - previous.at : Infinity;
  // 同刻补报或迟报下播会替换末点，采集中断须按替换后仍保留的上一点判断。
  const prior = elapsed < minute && !incomplete && (elapsed !== 0 || previous.partial) ?
    retained.get(scope, at - minute) : previous;
  const partial = Number(incomplete || !!prior && at - prior.at >= 2 * minute);
  if (elapsed === 0 && previous.sessionSpendFen === sessionSpendFen &&
      previous.orderCount === orderCount && previous.partial === partial) return null;
  return {at, sessionSpendFen, orderCount, partial};
}

function trend(rows, orders, startedAt) {
  const points = [];
  let last;
  for (const row of rows) {
    const bucket = row === rows[0] ? -1 : Math.ceil((row.at - startedAt) / interval);
    const previous = bucket === last ? points.pop() : null;
    const partial = !!row.partial || !orders || !!previous?.partial;
    points.push({at: row.at, sessionSpendFen: row.sessionSpendFen,
      orderCount: orders ? row.orderCount : null, partial});
    last = bucket;
  }
  return points;
}

// 图表保留缺口两侧的真实端点，操作对照仍使用整段标记缺口的五分钟汇总。
function chartTrend(rows, points, orders) {
  const ends = new Set(points.map(point => point.at));
  return rows.filter((row, i) => ends.has(row.at) || row.partial !== rows[i - 1]?.partial ||
    row.partial !== rows[i + 1]?.partial).map(({at, sessionSpendFen, orderCount, partial}) => orders ?
    {at, sessionSpendFen, orderCount, partial: !!partial} :
    {at, sessionSpendFen, orderCount: null, partial: true, spendComplete: !partial});
}

export function createTimeline({db, now, orderBinding}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_timeline (
      scope TEXT NOT NULL, at INTEGER NOT NULL, sessionSpendFen INTEGER, orderCount INTEGER,
      partial INTEGER NOT NULL, PRIMARY KEY(scope, at)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_timeline_by_time ON td_timeline(at);
    CREATE TABLE IF NOT EXISTS td_timeline_revision (version INTEGER PRIMARY KEY);
  `);
  // 旧采样没有保存实单截止时间，保留数值供回查，但不能直接参与操作对照。
  transaction(db, () => {
    if (db.prepare('INSERT OR IGNORE INTO td_timeline_revision VALUES(1)').run().changes) {
      db.exec('UPDATE td_timeline SET partial=1 WHERE partial=0');
    }
  });
  const latest = db.prepare(`SELECT at, sessionSpendFen, orderCount, partial FROM td_timeline
    WHERE scope=? ORDER BY at DESC LIMIT 1`);
  const retained = db.prepare('SELECT at FROM td_timeline WHERE scope=? AND at<=? ORDER BY at DESC LIMIT 1');
  const recorded = db.prepare('SELECT at, sessionSpendFen, orderCount, partial FROM td_timeline WHERE scope=? AND at=?');
  const revise = db.prepare('UPDATE td_timeline SET sessionSpendFen=?, orderCount=?, partial=? WHERE scope=? AND at=?');
  const write = db.prepare('INSERT INTO td_timeline VALUES(?,?,?,?,?)');
  const removeAfter = db.prepare('DELETE FROM td_timeline WHERE scope=? AND at>?');
  const expire = db.prepare('DELETE FROM td_timeline WHERE at<?');
  const read = db.prepare(`SELECT at, sessionSpendFen, orderCount, partial FROM td_timeline
    WHERE scope=? AND at BETWEEN ? AND ? ORDER BY at LIMIT ?`);
  let current = new Map(), cleanedAt = null;

  function record(state) {
    const at = now();
    const prior = current;
    current = new Map();
    const active = new Map();
    const changes = [];
    for (const [id, {room, scope, orders}] of sessions(state, at, orderBinding)) {
      const old = prior.get(id);
      let previous = old?.scope === scope ? old.latest : latest.get(scope);
      for (const reading of observations(room, previous, at)) {
        if (room.endedAt === null && reading.at < previous?.at) {
          const saved = recorded.get(scope, reading.at);
          if (!saved) continue;
          const point = sample(reading, saved, scope, retained);
          if (point) changes.push({scope, point, revision: true});
          continue;
        }
        const point = sample(reading, previous, scope, retained);
        if (!point) continue;
        changes.push({scope, point, previous});
        previous = point;
      }
      active.set(id, {scope, orders, latest: previous, directoryAt: state.health.directoryAt,
        ordersEnabled: state.health.ordersEnabled, ordersAt: room.ordersAt, anchorId: room.anchorId,
        observedAt: room.observedAt, endedAt: room.endedAt, status: room.status});
    }
    const clean = cleanedAt === null || at - cleanedAt >= interval;
    if (changes.length || clean) transaction(db, () => {
      if (clean) expire.run(at - retention);
      for (const {scope, point, previous, revision} of changes) {
        if (revision) {
          revise.run(point.sessionSpendFen, point.orderCount, point.partial, scope, point.at);
          continue;
        }
        // 迟报的下播时间可能早于末次在播观测，终值须与保留的采样至少间隔一分钟。
        if (previous && point.at - previous.at < minute) removeAfter.run(scope, point.at - minute);
        write.run(scope, point.at, point.sessionSpendFen, point.orderCount, point.partial);
      }
    });
    if (clean) cleanedAt = at;
    current = active;
  }

  function attach(state, readFull) {
    for (const room of state.rooms) {
      delete room.trend;
      delete room.chartTrend;
    }
    const at = now();
    const visible = sessions(state, at, orderBinding);
    const charts = [];
    let updated;
    let remaining = maxPoints, rooms = 0;
    const ordered = [...visible.values()].sort((a, b) => Number(a.room.status === 'END') - Number(b.room.status === 'END'));
    for (const {room, scope, orders} of ordered) {
      if (rooms >= maxRooms || remaining === 0) break;
      const recorded = current.get(room.roomId);
      if (recorded?.scope !== scope || recorded.directoryAt !== state.health.directoryAt ||
          recorded.endedAt !== room.endedAt || recorded.status !== room.status || recorded.orders !== orders) continue;
      if (recorded.observedAt !== room.observedAt) {
        if (typeof readFull !== 'function' || !canRecheck(recorded, room, state.health.ordersEnabled, at)) continue;
        // 分户采集可先于整轮记录完成。当前全量快照仅核对归属，历史仍截止于已落盘的采样。
        updated ??= updatedSessions(readFull(), state, at, orderBinding);
        const proof = updated.get(room.roomId);
        if (proof?.scope !== scope || proof.orders !== orders ||
            !observationFields.every(field => proof.room[field] === room[field])) continue;
      }
      rooms++;
      const orderOnly = orders && recorded.latest.sessionSpendFen === null && recorded.latest.at === room.ordersAt;
      const to = Math.min(recorded.latest.at, room.endedAt ?? (orderOnly ? room.ordersAt : room.observedAt));
      const rows = read.all(scope, to - windowMs, to, windowMs / minute + 1);
      const points = trend(rows, orders, room.startedAt);
      if (points.length > remaining) break;
      if (!points.length) continue;
      room.trend = points;
      remaining -= points.length;
      const spendOnly = !orders && state.health.ordersEnabled === true && room.endedAt === null &&
        room.spendComplete === true && !room.dataIssue && !room.reportRegressed && rows.some(row => !row.partial);
      if (orderBinding && (spendOnly || orders && rows.length > points.length && points.some(point => point.partial))) {
        charts.push({room, rows, orders});
      }
    }
    for (const {room, rows, orders} of charts) {
      if (remaining < room.trend.length) continue;
      const samples = chartTrend(rows, room.trend, orders);
      if (orders && samples.length === room.trend.length || samples.length > remaining) continue;
      room.chartTrend = samples;
      remaining -= samples.length;
    }
    return state;
  }

  return {record, attach};
}
