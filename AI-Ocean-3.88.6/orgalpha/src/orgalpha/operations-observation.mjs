import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adManagementBasis} from './ad-management.mjs';
import {verifiedRoomAnalysis} from './client-order.mjs';
import {observationLimits, observationMs} from './managed-observation.mjs';
import {matches, readEvidence} from './operations-evidence.mjs';
import {chargeAt, countsAsAttributable, initializeReceiptState} from './receipt-state.mjs';
import {direction} from './risk.mjs';

const metric = n => Number.isSafeInteger(n) && n >= 0;
const reading = n => metric(n) ? n : null;
const time = n => metric(n) && n > 0 && n <= 8.64e15;
const adFields = ['adSpendFen', 'paid', 'shows', 'clicks'];
const roomFields = ['spendFen', 'count'];
const fingerprint = room => createHash('sha256').update(JSON.stringify(room.accountIds.toSorted())).digest('hex');

function adjustment({target}) {
  if (typeof target.enabled === 'boolean') return [target.enabled ? 'enable' : 'pause', 'enabled'];
  if (Object.hasOwn(target, 'rate')) return ['adjust', 'rate'];
  return Object.hasOwn(target, 'budgetFen') ? ['budget', 'budgetFen'] : ['bid', 'bidFen'];
}

function paired(view, room, at) {
  if (view.health.collectorError || view.health.throttled || room.corrected || room.overlap || room.ordersPartial) return null;
  const basis = room.status === 'END' && view.health.ordersEnabled === false ?
    verifiedRoomAnalysis(room, view.asOf, at) : adManagementBasis(view, room, at);
  if (!basis) return null;
  return {firstAt: basis.firstAt ?? basis.through, through: basis.through, reportedAt: basis.through,
    spendFen: basis.spendFen, count: basis.count};
}

function adReading(view, account, identity, at) {
  const {detail, detailAt, metricsAt = detailAt} = account;
  if (!detail || account.stale !== false || account.detailOmitted || account.detailPartial || detail.partial !== false ||
      detail.truncated || !time(detailAt) || detailAt < identity.startedAt || !time(metricsAt) || metricsAt < detailAt ||
      metricsAt > view.asOf || metricsAt > at || beijingDay(detailAt) !== beijingDay(metricsAt)) return {};
  let observed;
  try { observed = readEvidence(detail, identity); }
  catch { return {}; }
  if (observed.projectId !== identity.projectId) return {};
  const ad = detail[identity.edition === 'task' ? 'tasks' : identity.edition].find(item => item.id === identity.id);
  return {ad, observed, data: {adAt: metricsAt, settingsAt: detailAt, adSpendFen: reading(ad.spendFen),
    paid: reading(ad.paid), shows: reading(ad.shows), clicks: reading(ad.clicks)}};
}

function outcome(before, after, until, at, interference) {
  const delta = {};
  const sameDay = time(before?.adAt) && time(after?.adAt) && beijingDay(before.adAt) === beijingDay(after.adAt);
  let regressed = false;
  for (const key of [...adFields, ...roomFields]) {
    const comparable = metric(before?.[key]) && metric(after?.[key]) && (sameDay || roomFields.includes(key));
    if (comparable && after[key] < before[key]) regressed = true;
    delta[key] = comparable && after[key] >= before[key] ? after[key] - before[key] : null;
  }
  const times = [after.firstAt, after.through, after.reportedAt, after.adAt, after.settingsAt];
  const through = times.every(n => time(n) && n <= at) ? Math.min(...times) : null;
  const covered = !regressed && through >= until &&
    [after?.adSpendFen, after?.paid, after?.spendFen, after?.count].every(metric);
  const delayMs = through === null ? null : Math.max(0, Math.min(at, until) - through);
  const coverageDelayMs = covered ? Math.max(...times) - until : null;
  const missing = !sameDay || Object.values(delta).some(n => n === null);
  return {after, delta, covered, delayMs, coverageDelayMs, missing, interference: interference || regressed};
}

export function createOperationObservations(db) {
  initializeReceiptState(db);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('td_control_receipt') WHERE name='managedEffect'").get()) {
    db.exec('ALTER TABLE td_control_receipt ADD COLUMN managedEffect TEXT');
  }
  const managed = `owner GLOB 'operations:*' AND json_extract(plan,'$.source')='managed' AND sentAt IS NOT NULL`;
  const unfinished = `${managed} AND state='verified' AND json_extract(managedEffect,'$.after') IS NULL`;
  db.exec(`CREATE INDEX IF NOT EXISTS td_observation_room ON td_control_receipt(json_extract(plan,'$.identity.roomId'),sentAt)
      WHERE state IN ('verified','partial','pending') AND sentAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS td_observation_unfinished ON td_control_receipt(observedAt) WHERE ${unfinished};`);
  const due = db.prepare(`SELECT accountId,observedAt,json_extract(plan,'$.identity.roomId') AS roomId,
      json_extract(plan,'$.identity.startedAt') AS startedAt,json_type(plan,'$.target.budgetFen') AS budget,
      json_extract(plan,'$.observation.growth') AS growth
    FROM td_control_receipt WHERE ${unfinished} AND observedAt<=? AND sentAt>=?`);
  const receipts = db.prepare(`SELECT requestId,plan,state,step,createdAt,${chargeAt} AS sentAt,observedAt,observed,managedEffect,
      ${countsAsAttributable} AS attributable
    FROM td_control_receipt WHERE ${managed} AND accountId=? AND json_extract(plan,'$.identity.roomId')=?
      AND state IN ('verified','pending') ORDER BY sentAt DESC`);
  const other = db.prepare(`SELECT max(r.state<>'pending' OR s.state IS 'verified') AS confirmed,
      max(r.state='pending') AS pending FROM td_control_receipt r
    LEFT JOIN td_control_step s ON s.requestId=r.requestId AND s.step<=r.step AND s.dispatchedAt IS NOT NULL
    WHERE json_extract(r.plan,'$.identity.roomId')=? AND r.state IN ('verified','partial','pending')
      AND r.sentAt IS NOT NULL AND coalesce(s.gatewaySentAt,s.dispatchedAt,r.sentAt) BETWEEN ? AND ?
      AND r.requestId<>? AND json_extract(r.plan,'$.identity.startedAt')=?
      AND (s.state IS NULL OR s.state IN ('verified','pending','unknown'))`);
  const manual = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_activity_record'").get() &&
    db.prepare(`SELECT 1 FROM td_activity_record r JOIN td_activity_session s ON s.id=r.session
      WHERE s.roomId=? AND s.startedAt=? AND r.at BETWEEN ? AND ? AND json_extract(r.value,'$.source')='operator'
      AND json_extract(r.value,'$.scope')='room' LIMIT 1`);
  const save = db.prepare(`UPDATE td_control_receipt SET managedEffect=?
    WHERE requestId=? AND state='verified' AND managedEffect IS ?`);

  function read(view, room, account, at, target) {
    const rows = [];
    const {roomId, startedAt} = room;
    const records = receipts.all(account.accountId, roomId);
    if (!records.length) return rows;
    const linked = fingerprint(room);
    const basis = paired(view, room, at);
    for (const row of records) {
      const {requestId, sentAt, observedAt, step} = row;
      const plan = JSON.parse(row.plan);
      const {identity, observation, before: original} = plan;
      const {edition, id, projectId} = identity;
      if (target && (target.id !== id || target.edition !== edition)) continue;
      if (identity.company !== 'orgalpha' || identity.accountId !== account.accountId ||
          identity.awemeId !== room.awemeId || identity.startedAt !== startedAt || identity.anchorId !== room.anchorId ||
          !time(sentAt) || sentAt < startedAt || sentAt < row.createdAt || original?.projectId !== projectId ||
          !plan.target || Object.entries(plan.target).some(([key, value]) => identity[key] !== value)) continue;
      const [action, field] = adjustment(plan);
      const sameGroup = !observation || linked === observation.linked;
      const before = sameGroup ? observation?.sample ?? null : null;
      const entry = {roomId, startedAt, edition, id, projectId, action, from: original[field], to: plan.target[field],
        sentAt, before, directSwitch: observation?.directSwitch === true};
      if (row.state === 'pending') {
        rows.push({...entry, pending: true, covered: false, until: null, observedAt: null, missing: true, interference: true});
        continue;
      }
      if (!time(observedAt) || observedAt < sentAt || step !== 1 || plan.layers?.length !== step ||
          !matches(plan, step, JSON.parse(row.observed))) continue;
      const until = observedAt + observationMs(action, observation?.growth === true);
      const effect = JSON.parse(row.managedEffect);
      const saved = sameGroup && effect?.after;
      const legacy = field === 'rate' && !Object.hasOwn(original, 'parentBudgetMode');
      const {data, observed} = saved ? {} : adReading(view, account, legacy ? {...identity, legacyAmount: true} : identity, at);
      const after = saved || {...(data?.adAt > observedAt && data), ...(basis?.through > observedAt && basis)};
      const end = Math.min(at, Math.max(until, after.adAt ?? 0, after.through ?? 0));
      const overlap = other.get(roomId, sentAt, end, requestId, startedAt);
      const interference = !!effect?.interference || !!observation?.overlap || !sameGroup ||
        !saved && (room.status === 'PAUSE' || !!room.reportRegressed) ||
        !!overlap.confirmed || !!manual?.get(roomId, startedAt, sentAt, end) ||
        data?.settingsAt > observedAt && !matches(plan, step, observed);
      const result = outcome(before, after, until, at, interference);
      const sample = effect?.after ?? (result.covered && sameGroup ? after : null);
      if (sameGroup && (!effect?.after && sample || !effect?.interference && result.interference)) {
        save.run(JSON.stringify({after: sample, interference: result.interference}), requestId, row.managedEffect);
      }
      // 未决步骤仍可能被网关封存，先阻止归因，核实生效后才固化为干扰。
      if (overlap.pending) result.interference = true;
      rows.push({...entry, pending: false, observedAt, until, readDelayMs: observedAt - sentAt,
        attribution: row.attributable ? 'official' : 'unknown', ...result});
    }
    return rows;
  }

  function capture(summary, snapshot, at) {
    if (!summary?.health.directoryReady || !summary.rooms.length || summary.demo) return;
    const rooms = new Map(summary.rooms.map(room => [room.roomId, room]));
    const accounts = new Map(summary.accounts.map(row => [row.accountId, row]));
    const earliest = summary.rooms.reduce((first, room) => time(room.startedAt) ? Math.min(first, room.startedAt) : first, at);
    const done = new Set();
    for (const row of due.all(at - observationMs('budget'), earliest)) {
      const {roomId, accountId, startedAt} = row;
      const room = rooms.get(roomId);
      const key = roomId + '/' + accountId;
      const until = row.observedAt + observationMs(row.budget ? 'budget' : 'bid', row.growth === 1);
      if (done.has(key) || room?.startedAt !== startedAt || !room.accountIds.includes(accountId) ||
          !(accounts.get(accountId)?.detailAt >= until && room.observedAt >= until)) continue;
      done.add(key);
      const account = snapshot('orgalpha:observation', [accountId], accountId).accounts[0];
      if (account?.accountId === accountId) read(summary, room, account, at, null);
    }
  }

  function attach(view, managedIds, allowsPair, at) {
    if (view.demo || view.company !== 'orgalpha' || !view.health.directoryReady || !managedIds.size) return;
    const controlled = new Set(view.controlAccountIds);
    const accounts = new Map(view.accounts.filter(account => controlled.has(account.accountId) &&
      managedIds.has(account.accountId) && !account.detailOmitted).map(account => [account.accountId, account]));
    for (const room of view.rooms) {
      for (const id of room.accountIds) {
        const account = accounts.get(id);
        if (!account || allowsPair && !allowsPair(id, room.awemeId)) continue;
        const rows = read(view, room, account, at, null);
        if (rows.length) (account.managedObservations ??= []).push(...rows);
      }
    }
  }

  function assess(view, plan, {scope, grant}, goal, at) {
    const {target, identity} = plan;
    const account = view.accounts.find(row => row.accountId === target.accountId);
    const room = view.rooms.find(row => row.roomId === target.roomId);
    const direct = scope.roomLeaseId ? null : grant;
    const {data, ad} = adReading(view, account, identity, at);
    const rows = read(view, room, account, at, target);
    const limits = observationLimits(rows, room, goal, ad, direct, false);
    const allowed = target.enabled === true ? limits.enable : direction(plan) > 0 ? limits.increase : limits.reduce;
    if (plan.layers.length && !allowed) return null;
    return {linked: fingerprint(room), sample: {...data, ...paired(view, room, at)}, overlap: rows.some(row => !row.covered),
      ...(plan.growthAuthorization && direction(plan) > 0 && {growth: true}),
      directSwitch: direct?.enable === true && direct.pause === true};
  }

  return {assess, attach, capture};
}
