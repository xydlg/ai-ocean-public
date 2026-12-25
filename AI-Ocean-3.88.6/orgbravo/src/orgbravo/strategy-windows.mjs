import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {deductibleSpend, spendAtReport} from './growth-risk.mjs';
import {strategySignals, validGrowthObservation} from './strategy-signals.mjs';
import {activeManagedTask, managedReadings, managedOptions, withinAdjustment} from './operations-evidence.mjs';
import {comparableCostBasis} from './cost-basis.mjs';

const minimum = 300_000;
const maximum = 360_000;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const validTime = value => metric(value) && value > 0 && value <= 8.64e15;

export function strategyObject(accountId, {row, parent, edition, parentEnabled, activeTask}, index) {
  return {index, accountId, id: row.id, projectId: row.projectId, edition, enabled: row.enabled, parentEnabled, activeTask,
    spendFen: row.spendFen, budgetMode: row.budgetMode, budgetFen: row.budgetFen, bidFen: row.bidFen, rate: row.rate,
    parentBidFen: parent?.bidFen, parentBudgetFen: parent?.budgetFen, parentSpendFen: parent?.spendFen,
    parentBudgetMode: parent?.budgetMode};
}

function source(view, room, at, autonomous) {
  const fresh = stamp => validTime(stamp) && stamp >= room.startedAt && stamp <= view.asOf &&
    at - stamp < 120_000 && beijingDay(stamp) === beijingDay(at);
  if (!validTime(at) || !validTime(view?.asOf) || view.asOf > at || !fresh(view.asOf) || view.demo ||
      view.company !== 'orgbravo' || view.health?.directoryReady !== true || view.health.collectorError ||
      view.health.throttled || view.health.detailTruncated || room.status !== 'LIVING' || room.endedAt !== null ||
      room.reportRegressed || room.corrected || room.ordersPartial || room.overlap || !Array.isArray(room.accountIds) ||
      !Array.isArray(view.accounts) || !Array.isArray(view.controlAccountIds)) return;
  if (room.spendCoverage !== 'confirmed' || view.health.ordersEnabled !== true || !fresh(room.ordersAt)) return;
  const basis = comparableCostBasis(room, at);
  if (!basis) return;
  const waiting = basis.unmatchedSpendFen !== 0 || basis.orderCount !== room.orderCount;
  const count = basis.orderCount;
  const binding = room.anchorId;
  if (!fresh(basis.firstAt) || !fresh(basis.through) || !fresh(room.observedAt)) return;
  const {firstAt, through, spendFen} = basis;
  const accounts = new Map(view.accounts.map(account => [account?.accountId, account]));
  if (accounts.size !== view.accounts.length) return;
  const ads = [], rows = [], states = [];
  for (const accountId of room.accountIds.toSorted()) {
    const account = accounts.get(accountId);
    const detail = account?.detail;
    const adAt = account?.metricsAt ?? account?.detailAt;
    if (!view.controlAccountIds.includes(accountId) || account?.stale !== false || account.budgetCoverage !== 'confirmed' ||
        account.detailPartial || account.detailOmitted ||
        !fresh(account.detailAt) || !fresh(account.costAt) || !metric(account.costFen) || !fresh(adAt) || adAt < account.detailAt ||
        detail?.partial !== false || detail.truncated ||
        !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key]))) return;
    const seen = new Set();
    const projects = new Map(detail.standard.map(row => [row?.id, row]));
    const tasks = new Set(detail.tasks.filter(row => row && activeManagedTask(row)).map(row => row.projectId));
    for (const edition of ['standard', 'marketing', 'task']) {
      for (const row of detail[edition === 'task' ? 'tasks' : edition]) {
        if (!row || typeof row.enabled !== 'boolean' || seen.has(edition + '/' + row.id) ||
            row.accountId != null && row.accountId !== accountId || row.company != null && row.company !== view.company) return;
        seen.add(edition + '/' + row.id);
        const parent = edition === 'task' ? projects.get(row.projectId) : null;
        if (edition === 'task' && (!parent || row.awemeId != null && row.awemeId !== parent.awemeId)) return;
        if ((row.awemeId ?? parent?.awemeId) !== room.awemeId) continue;
        const parentEnabled = edition === 'standard' ? null : parent ? parent.enabled : row.parentEnabled;
        const object = {row, parent, edition, parentEnabled, activeTask: edition === 'standard' && tasks.has(row.id)};
        const ad = strategyObject(accountId, object, ads.length + 1);
        ads.push(ad);
        rows.push(object);
        if (!ad.enabled || parentEnabled === false) continue;
        const spent = deductibleSpend(row);
        if (spent === null) return;
        states.push({accountId, edition, id: row.id, adAt, spendFen: row.spendFen,
          ...(spent < row.spendFen && {deductibleSpendFen: spent}),
          ...(autonomous && {paid: metric(row.paid) ? row.paid : null}), shows: metric(row.shows) ? row.shows : null,
          settings: managedReadings(object).settings});
      }
    }
  }
  const single = states.filter(row => row.edition !== 'task').length === 1 && states.length <= 2;
  const objects = (autonomous ? states.length <= 8 : single) ? states : [];
  const identity = digest([view.company, beijingDay(at), room.roomId, room.startedAt, room.anchorId, room.awemeId,
    room.accountIds.toSorted(), binding, objects.map(({accountId, settings}) => [accountId, settings])]);
  return {ads, rows, waiting, sample: {identity, firstAt, through, count, spendFen, objects}};
}

function consistent(prior, next) {
  if (!prior || !next || !Array.isArray(next.objects) || prior.identity !== next.identity ||
      !validTime(prior.firstAt) || !validTime(prior.through) ||
      prior.firstAt > prior.through || prior.through > next.through || prior.firstAt > next.firstAt ||
      !metric(prior.spendFen) || !metric(prior.count) || next.spendFen < prior.spendFen || next.count < prior.count ||
      prior.through === next.through && (next.spendFen !== prior.spendFen || next.count !== prior.count) ||
      !Array.isArray(prior.objects) || prior.objects.length !== next.objects.length) return false;
  return next.objects.every((entry, i) => {
    const item = prior.objects[i];
    return item && entry && ['accountId', 'edition', 'id', 'settings'].every(key => item[key] === entry[key]) &&
      validTime(item.adAt) && entry.adAt >= item.adAt && deductibleSpend(item) !== null && entry.spendFen >= item.spendFen &&
      (item.shows === null || metric(item.shows) && metric(entry.shows) && entry.shows >= item.shows) &&
      (entry.paid == null ? entry.paid === item.paid : metric(item.paid) && metric(entry.paid) && entry.paid >= item.paid) &&
      (entry.adAt > item.adAt || entry.spendFen === item.spendFen && deductibleSpend(entry) === deductibleSpend(item) &&
        entry.shows === item.shows && entry.paid === item.paid);
  });
}

function collect(history, sample, view, room) {
  if (!sample) return [];
  if (!compatible(history, sample)) return [sample];
  for (const [i, item] of sample.objects.entries()) {
    if (item.edition === 'task') continue;
    const {adAt, accountId} = item;
    const spendFen = deductibleSpend(item);
    const {at} = room.spendByAccount.find(row => row.accountId === accountId);
    const {costAt} = view.accounts.find(row => row.accountId === accountId);
    const prior = history.at(-1).objects[i];
    if (adAt > at) item.coveredSpendFen = spendAtReport(adAt, spendFen, at, prior, prior.coveredSpendFen);
    if (adAt > costAt) item.costSpendFen = spendAtReport(adAt, spendFen, costAt, prior, prior.costSpendFen);
  }
  const points = history.filter(row => sample.through - row.through <= maximum * 2 && row.through < sample.through);
  if (points.length > 1 && sample.through - points.at(-2).through < 30_000) points.pop();
  return [...points.slice(-29), sample];
}

function compatible(history, sample) {
  return Array.isArray(history) && history.length > 0 && history.length <= 30 &&
    history.every((row, index) => consistent(row, history[index + 1] ?? sample));
}

export function strategyHistory({view, room, history, at, autonomous}) {
  const data = source(view, room, at, autonomous === true);
  if (!data?.waiting) return collect(history, data?.sample, view, room);
  if (!compatible(history, data.sample)) return [];
  return history.filter(row => at - row.through <= maximum * 2);
}

function interval(before, after) {
  const objects = [];
  for (const [i, entry] of after.objects.entries()) {
    const prior = before.objects[i];
    const elapsed = entry.adAt - prior.adAt;
    if (elapsed < minimum - 60_000 || elapsed > maximum + 60_000) continue;
    objects.push({accountId: entry.accountId, edition: entry.edition, id: entry.id, spendFen: entry.spendFen - prior.spendFen,
      ...(metric(entry.paid) && metric(prior.paid) && {paid: entry.paid - prior.paid}),
      shows: [entry.shows, prior.shows].every(metric) ? entry.shows - prior.shows : null, elapsed});
  }
  return {from: before.through, through: after.through, firstAt: after.firstAt, spendFen: after.spendFen - before.spendFen,
    count: after.count - before.count, objects};
}

function paired(points) {
  const end = points.at(-1);
  const within = duration => minimum <= duration && duration <= maximum;
  for (let i = points.length - 2; i >= 1; i--) {
    const middle = points[i];
    if (!within(end.through - middle.through)) continue;
    for (let j = i - 1; j >= 0; j--) {
      const start = points[j];
      if (within(middle.through - start.through)) return [interval(start, middle), interval(middle, end)];
    }
  }
  return [];
}

export function strategyWindows({view, room, history, at, autonomous}) {
  const data = source(view, room, at, autonomous === true);
  return data && !data.waiting ? paired(collect(history, data.sample, view, room)) : [];
}

export function observedGrowth({view, room, growth, at, usedBudgetIncreases}) {
  if (!metric(usedBudgetIncreases)) return '未能核对本场已上调预算次数。';
  if (!usedBudgetIncreases) return null;
  if (growth.mode === 'first') return '本场首次提预算额度已使用。';
  const adjustments = view.accounts.flatMap(account => account.managedObservations ?? [])
    .filter(row => row.roomId === room.roomId && row.startedAt === room.startedAt && row.action === 'budget' && row.to > row.from);
  const last = adjustments.sort((a, b) => b.sentAt - a.sentAt)[0];
  if (adjustments.length !== usedBudgetIncreases || !validGrowthObservation(last, at)) {
    return '上次提预算尚缺回读后第 10 至 12 分钟的完整无干扰观察。';
  }
  return null;
}

export function strategyEligible({view, room, history, at, target, targetCostFen, targetOrders, growth, approved, usedBudgetIncreases}) {
  if (target?.roomId !== room?.roomId || !growth || at >= growth.expiresAt || at >= growth.plannedEndAt ||
      !['manual', 'first', 'continuous'].includes(growth.mode) || growth.mode === 'manual' && !approved) return false;
  const autonomous = growth.autonomous === true;
  if (autonomous && (growth.mode !== 'continuous' || approved || growth.allowRate || growth.allowEnable)) return false;
  const data = source(view, room, at, autonomous);
  if (!data || data.waiting || observedGrowth({view, room, growth, at, usedBudgetIncreases})) return false;
  const {sample, ads, rows} = data;
  const windows = paired(collect(history, sample, view, room));
  const context = {view, room, objects: ads, canIncrease: true};
  const grant = {roomId: room.roomId, accountIds: room.accountIds, targetCostFen, targetOrders, growth};
  const signals = strategySignals({context, grant, settings: growth, now: at, windows, history});
  const ad = ads.find(row => row.id === target.id && row.edition === target.edition && row.accountId === target.accountId);
  if (!ad || !signals.canIncrease ||
      (autonomous ? !signals.activeIndexes.includes(ad.index) : signals.activeIndexes.length !== 1)) return false;
  const {options} = managedOptions(rows[ad.index - 1], true);
  if (!options) return false;
  const limit = Math.min(signals.remainingSpendFen, growth.maxIncreaseFen, growth.maxRoomIncreaseFen,
    growth.maxAccountIncreaseFen, growth.maxAccountRiskFen);
  if (Object.hasOwn(target, 'budgetFen')) {
    return growth.allowBudget !== false && signals.nearBudgetIndexes.includes(ad.index) && ad.budgetMode === 'BUDGET_MODE_DAY' && !ad.activeTask &&
      ad.edition !== 'task' && target.budgetFen > ad.budgetFen &&
      target.budgetFen - ad.budgetFen <= Math.min(Math.floor(ad.budgetFen / (autonomous ? 10 : 20)), limit) &&
      withinAdjustment(options, 'budgetFen', target.budgetFen);
  }
  if ((!approved && !autonomous) || !['manual', 'continuous'].includes(growth.mode)) return false;
  if (Object.hasOwn(target, 'bidFen')) {
    return growth.allowBid === true && signals.bidIndexes.includes(ad.index) &&
      target.bidFen > ad.bidFen && target.bidFen - ad.bidFen <= Math.min(Math.floor(ad.bidFen / 50), limit) &&
      withinAdjustment(options, 'bidFen', target.bidFen);
  }
  if (!growth.allowRate || !signals.rateIndexes.includes(ad.index) || !withinAdjustment(options, 'rate', target.rate)) return false;
  const price = ad.parentBidFen * (100 + target.rate);
  return target.rate > ad.rate && target.rate - ad.rate <= 2 && Number.isSafeInteger(price) &&
    price % 100 === 0 && price / 100 > ad.bidFen && price / 100 - ad.bidFen <= limit;
}
