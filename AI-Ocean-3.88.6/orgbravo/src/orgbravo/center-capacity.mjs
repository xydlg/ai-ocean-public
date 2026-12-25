import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {evidenceNotice, samplingNotice} from './directory-coverage.mjs';
import {oceanPaths} from './ocean-data.mjs';

const windowMs = 60_000;
const paths = ['report', 'standard', 'marketing', 'parents', 'rooms', 'costs', 'awemes', 'audience', 'tools'];

function planFor(load, id) {
  const plan = load.readPlans?.get(id);
  const projects = plan?.projects ?? load.projectCounts?.get(id) ?? 1;
  const basic = plan?.basic ?? 2, tasks = plan?.tasks ?? 1, materials = plan?.materials ?? 2;
  return {basic, tasks, materials, report: basic + tasks + materials,
    standard: plan?.standard ?? Math.max(1, Math.ceil(projects / 100)),
    marketing: plan?.marketing ?? 1, parents: plan?.parents ?? 1,
    rooms: 3 * (load.roomPages?.get(id) ?? 1), costs: 1, awemes: load.awemePages?.get(id) ?? 0,
    audience: plan?.audience ?? projects, tools: plan?.tools ?? Math.ceil(projects / 20)};
}

function pace(stats, name, id, at) {
  const rate = stats.paths[oceanPaths[name]];
  if (!rate || stats.globalRetryAt > at || !(rate.intervalMs > 0)) return;
  const shared = Object.hasOwn(rate, 'pathRetryAt') ? rate.pathRetryAt : rate.retryAt;
  const account = rate.account?.(id);
  if (shared > at || account?.retryAt > at) return;
  const interval = Math.max(rate.intervalMs, account?.intervalMs ?? rate.baseAccountIntervalMs ?? rate.accountIntervalMs);
  if (!(interval > 0)) return;
  const ready = Math.max(account?.nextStartMs ?? 0, rate.nextStartMs + (rate.queued ?? 0) * rate.intervalMs);
  return {ready, interval, shared: rate.intervalMs};
}

function schedule(plan, rates, slots, deadline) {
  const clocks = new Map();
  const zero = Array(slots).fill(0);
  function latest(...groups) {
    return zero.map((_, index) => Math.max(...groups.map(group => group[index])));
  }
  function last(name, pages, after) {
    if (!pages) return after;
    const {ready, interval, shared} = rates[name];
    const clock = clocks.get(name) ?? {path: ready, accounts: [...zero]};
    const starts = [...after];
    for (let page = 0; page < pages; page++) {
      for (let slot = 0; slot < slots; slot++) {
        const at = Math.max(clock.path, clock.accounts[slot], starts[slot]);
        clock.path = at + shared;
        clock.accounts[slot] = at + interval;
        starts[slot] = at;
      }
    }
    clocks.set(name, clock);
    return starts;
  }
  const authorized = last('awemes', plan.awemes, zero);
  const base = last('report', plan.basic, authorized);
  const lists = ['standard', 'marketing', 'parents'].map(name => last(name, plan[name], authorized));
  const tasks = last('report', plan.tasks, latest(base, ...lists));
  const core = latest(last('audience', plan.audience, tasks), last('tools', plan.tools, tasks));
  const coreMs = Math.max(...core);
  const fullMs = Math.max(...last('report', plan.materials, core));
  return {coreMs, fullMs, coreFits: coreMs < deadline, fullFits: fullMs < deadline - 1_000};
}

function estimate(load, stats, at, id, plan) {
  const rates = {};
  for (const name of paths) {
    if (!plan[name]) continue;
    const rate = pace(stats, name, id, at);
    if (!rate || rate.interval * plan[name] > windowMs) return;
    rates[name] = rate;
  }
  const single = schedule(plan, rates, 1, load.detailBudgetMs);
  const paired = load.detailConcurrency === 1 ? single : schedule(plan, rates, load.detailConcurrency, load.detailBudgetMs);
  return {single, paired, rates};
}

export function detailReadSchedule(load, stats, at, id) {
  const plan = planFor(load, id);
  return estimate(load, stats, at, id, plan)?.single;
}

function availableReads(stats, plans, active, newcomers, window) {
  let remaining = Infinity;
  for (const name of paths) {
    const weight = id => plans.get(id)[name];
    const reserved = [...active].reduce((sum, id) => sum + weight(id), 0);
    const batch = [...newcomers].map(weight).sort((a, b) => b - a);
    if (!batch[0] && !reserved) continue;
    const rate = stats.paths[oceanPaths[name]];
    if (!(rate?.intervalMs > 0)) return 0;
    const ceiling = Math.floor((window - rate.nextStartMs) / rate.intervalMs);
    const spare = ceiling - Math.max(reserved, rate.requestsLastMinute) - (rate.queued ?? 0);
    if (spare < 0) return 0;
    if (!batch[0]) continue;
    let used = 0;
    const excess = batch.findIndex(n => (used += n) > spare);
    const capacity = excess >= 0 ? excess : batch.length + Math.floor((spare - used) / batch[0]);
    remaining = Math.min(remaining, capacity);
  }
  return Math.max(0, remaining);
}

function p95(samples, at, day, ids) {
  const durations = samples.filter(row => row.day === day && at >= row.at && at - row.at < 300_000 &&
    (!row.accountId || !ids || ids.has(row.accountId))).map(row => row.duration).sort((a, b) => a - b);
  return durations.length ? durations[Math.ceil(durations.length * 0.95) - 1] : 0;
}

export function managedCapacity(load, stats, at, ids) {
  const {active, busy, samples, verificationMs, detailConcurrency, detailBudgetMs} = load;
  const newcomers = new Set(ids).union(load.projected ?? new Set()).difference(active);
  const requested = newcomers.size;
  if (!requested) return {requested, accepted: true};
  const blocked = {requested, accepted: false, available: 0};
  if (load.coverage?.insufficient) return {...blocked, notice: samplingNotice};
  if (load.coverage?.degraded || load.retryAt > at || stats.globalRetryAt > at) return blocked;
  const day = beijingDay(at), all = active.union(newcomers);
  const plans = new Map([...all].map(id => [id, planFor(load, id)]));
  const orderMs = p95(load.orders ?? [], at, day);
  const window = Math.max(0, windowMs - Math.max(10_000, verificationMs + 2_000) - orderMs);
  const available = availableReads(stats, plans, active, newcomers, window);
  if (!available) return blocked;
  let slots = detailConcurrency, duration = Math.max(5_000, p95(samples, at, day, newcomers)), pairedMs = 0;
  for (const id of newcomers) {
    const plan = plans.get(id), result = estimate(load, stats, at, id, plan);
    if (!result?.single.fullFits) return result?.single.coreFits ? {...blocked, notice: evidenceNotice} : blocked;
    if (paths.some(name => plan[name] && result.rates[name].interval * plan[name] > window)) return blocked;
    const last = samples.findLast(row => row.accountId === id && row.day === day && at >= row.at && at - row.at < 300_000);
    if (last?.timeout) return blocked;
    duration = Math.max(duration, result.single.fullMs);
    pairedMs = Math.max(pairedMs, result.paired.fullMs);
    if (!result.paired.fullFits) slots = 1;
  }
  if (load.unverified) return blocked;
  const wave = Math.max(duration, slots > 1 ? pairedMs : 0) + 1_000;
  const free = Math.max(0, Math.floor(window / wave) * slots - active.size - busy);
  const limit = wave >= detailBudgetMs ? 0 : Math.min(free, available);
  return {requested, accepted: requested <= limit, available: limit};
}
