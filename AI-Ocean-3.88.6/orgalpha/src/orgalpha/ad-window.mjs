import {isDeepStrictEqual} from 'node:util';
import {validReportId} from '../observation/api-daily.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {count, onlyMaterialsMissing, recent} from './center-reports.mjs';
import {freshMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountList} from './server-config.mjs';

const maxSampleSpanMs = 60_000;
const timestamp = value => count(value) && value > 0 && value <= 8_640_000_000_000_000;
const clear = issues => issues === undefined || Array.isArray(issues) && issues.length === 0;
const belongs = (row, id) => row && (row.company === undefined || row.company === 'orgalpha') &&
  (row.accountId === undefined || row.accountId === id);

function eligible(room, now) {
  if (room?.adEligible !== true || room.company !== undefined && room.company !== 'orgalpha' ||
      room.demo || room.conflict || room.adConflict || room.overlap || room.incomplete || room.mixed ||
      room.reportRegressed || room.dataIssue && room.dataIssue !== 'binding') return false;
  const {roomId, anchorId, awemeId, accountIds, startedAt, observedAt, endedAt, status} = room;
  if (!validReportId(roomId) || !validReportId(anchorId) || !handle(awemeId) ||
      !isAccountList(accountIds) || !accountIds.length || !timestamp(now) || !timestamp(startedAt) ||
      !recent(observedAt, now, freshMs) || observedAt < startedAt) return false;
  if (status === 'END') return timestamp(endedAt) && startedAt < endedAt && endedAt <= observedAt;
  return status === 'LIVING' && endedAt === null;
}

export function matchesWindowAccount(account, room) {
  const {accountId, awemes} = account;
  return belongs(account, accountId) && Array.isArray(awemes) && awemes.length === 1 &&
    belongs(awemes[0], accountId) && awemes[0].valid !== false && awemes[0].awemeId === room.awemeId;
}

function accountSample(account, room, day, now) {
  const {accountId, awemes, detail, detailAt, metricsAt = detailAt, detailIssues} = account;
  if (!matchesWindowAccount(account, room) || !belongs(detail, accountId) || account.detailOmitted || detail.truncated ||
      !recent(metricsAt, now, freshMs) || metricsAt < room.startedAt || beijingDay(metricsAt) !== day ||
      !recent(detailAt, now, freshMs) || detailAt > metricsAt || beijingDay(detailAt) !== day ||
      detail.settingsAt !== undefined && (detail.settingsAt !== detailAt || account.metricsAt === undefined) ||
      detail.day !== undefined && detail.day !== day) return null;
  if (account.analysisCore === true) {
    if (!onlyMaterialsMissing(detail, metricsAt) || !account.detailPartial ||
        !isDeepStrictEqual(detailIssues, detail.issues)) return null;
  } else if (account.stale || account.detailPartial || detail.partial !== false ||
      !clear(detail.issues) || !clear(detailIssues)) return null;

  const objects = {};
  const projects = new Set();
  let spendFen = 0, paid = 0;
  for (const kind of ['standard', 'marketing']) {
    if (!Array.isArray(detail[kind])) return null;
    const ids = new Set();
    for (const row of detail[kind]) {
      if (!belongs(row, accountId) || !validReportId(row.id) || !validReportId(row.projectId) ||
          ids.has(row.id) || (row.awemeId ?? awemes[0].awemeId) !== room.awemeId ||
          (kind === 'standard') !== (row.projectId === row.id) || projects.has(row.projectId) ||
          !count(row.spendFen) || !count(row.paid)) return null;
      if (kind === 'standard') projects.add(row.projectId);
      ids.add(row.id);
      objects[[kind, row.projectId, row.id].join('/')] = [row.spendFen, row.paid];
      spendFen += row.spendFen;
      paid += row.paid;
    }
  }
  if (!Object.keys(objects).length || !count(spendFen) || !count(paid)) return null;
  return {at: metricsAt, objects, spendFen, paid};
}

function sample(room, accounts, day, now) {
  if (!Array.isArray(accounts)) return null;
  const required = new Set(room.accountIds);
  const rows = {};
  let firstAt = Infinity, through = 0, spendFen = 0, paid = 0;
  for (const account of accounts) {
    const id = account?.accountId;
    if (!required.has(id)) continue;
    if (rows[id]) return null;
    const point = accountSample(account, room, day, now);
    if (!point) return null;
    rows[id] = {at: point.at, objects: point.objects};
    firstAt = Math.min(firstAt, point.at);
    through = Math.max(through, point.at);
    spendFen += point.spendFen;
    paid += point.paid;
  }
  if (Object.keys(rows).length !== required.size || !count(spendFen) || !count(paid)) return null;
  return {firstAt, through, rows};
}

function interrupt(state, at) {
  state.opening = null;
  state.closing = null;
  state.blockedAt = Math.max(state.blockedAt, at);
}

function compare(state, point) {
  let reset = false, regressed = false;
  for (const [id, {at, objects}] of Object.entries(point.rows)) {
    const prior = state.rows?.[id];
    if (!prior) continue;
    if (at < prior.at) return false;
    const keys = Object.keys(objects);
    const changed = keys.length !== Object.keys(prior.objects).length || keys.some(key => !prior.objects[key]);
    reset ||= changed || at - prior.at >= freshMs;
    regressed ||= changed && at === prior.at;
    for (const key of keys) {
      const previous = prior.objects[key];
      if (!previous) continue;
      const [fen, paid] = objects[key];
      regressed ||= paid < previous[1] || at === prior.at && (fen !== previous[0] || paid !== previous[1]);
      objects[key] = [Math.max(fen, previous[0]), Math.max(paid, previous[1])];
    }
  }
  state.rows = point.rows;
  if (regressed) interrupt(state, point.through);
  else if (reset) interrupt(state, point.firstAt - 1);
  return true;
}

function advance(state, point, room) {
  const {firstAt, through, rows} = point;
  if (through > room.observedAt || through - firstAt > maxSampleSpanMs || firstAt <= state.blockedAt) return;
  const {opening, closing} = state;
  if (!opening) {
    state.opening = {through, rows};
    return;
  }
  // 每轮以最后一户的指标采集时间为共同截止，下一轮所有户都须越过该截止。
  if (firstAt <= (closing?.through ?? opening.through)) return;
  let spendFen = 0, paid = 0;
  for (const [id, {objects}] of Object.entries(rows)) {
    const baseline = opening.rows[id].objects;
    for (const [key, [fen, times]] of Object.entries(objects)) {
      spendFen += fen - baseline[key][0];
      paid += times - baseline[key][1];
    }
  }
  state.closing = {firstAt, through, spendFen, count: paid};
}

function result(state, room, now) {
  const {opening, closing} = state;
  if (!closing || closing.through > (room.endedAt ?? room.observedAt) || !recent(closing.firstAt, now, freshMs) ||
      !count(closing.spendFen) || !count(closing.count)) return null;
  const total = room.accountIds.length;
  return {from: opening.through, through: closing.through, spendFen: closing.spendFen, count: closing.count,
    covered: total, total};
}

function windowIdentity(room) {
  return JSON.stringify(['orgalpha', room.anchorId, room.awemeId, room.startedAt, room.accountIds.toSorted()]);
}

export function createAdWindow(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dd_ad_window (
      roomId TEXT PRIMARY KEY, day TEXT NOT NULL, identity TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS dd_ad_window_day ON dd_ad_window(day);
  `);
  const load = db.prepare('SELECT * FROM dd_ad_window WHERE roomId=?');
  const save = db.prepare('INSERT OR REPLACE INTO dd_ad_window VALUES(?,?,?,?,?)');
  const purge = db.prepare('DELETE FROM dd_ad_window WHERE day<?');

  function current(room, now) {
    if (!eligible(room, now)) return null;
    const stored = load.get(room.roomId);
    if (stored?.day !== beijingDay(now) || stored.at > now || stored.identity !== windowIdentity(room)) return null;
    return result(JSON.parse(stored.data), room, now);
  }

  function measure(room, accounts, now) {
    if (!eligible(room, now)) return null;
    const day = beijingDay(now);
    const identity = windowIdentity(room);
    const point = room.status === 'LIVING' && sample(room, accounts, day, now);
    return transaction(db, () => {
      const stored = load.get(room.roomId);
      if (stored?.at > now) return null;
      const previous = stored?.day === day && stored.identity === identity ? stored.data : null;
      const state = previous ? JSON.parse(previous) : {blockedAt: 0};
      if (room.status === 'END') return result(state, room, now);
      if (point) {
        if (!compare(state, point)) return null;
        advance(state, point, room);
      } else {
        if (stored?.day !== day || previous && !state.opening) return null;
        interrupt(state, now);
      }
      const data = JSON.stringify(state);
      if (data !== previous) {
        purge.run(day);
        save.run(room.roomId, day, identity, now, data);
      }
      return result(state, room, now);
    });
  }

  return {measure, current, identity: windowIdentity};
}
