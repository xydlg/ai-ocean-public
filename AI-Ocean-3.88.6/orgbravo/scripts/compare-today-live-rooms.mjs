// Compare independently recorded, same-scope observations. This command never requests a platform read.
import {readFile, stat, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../src/dashboard/company-accounts.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';

const validId = id => typeof id === 'string' && /^[1-9]\d{0,19}$/u.test(id);
const states = new Set(['PREPARING', 'LIVING', 'PAUSE', 'END', 'UNKNOWN']);

function observations(series) {
  const {company, date, accountIds, samples} = series;
  if (!companies.includes(company) || !Array.isArray(accountIds) || !accountIds.length ||
      !accountIds.every(validId) || new Set(accountIds).size !== accountIds.length || !Array.isArray(samples) || !samples.length) {
    throw new Error('对照需要本企业唯一的完整户号、北京时间统计日及采样记录');
  }
  const allowed = new Set(accountIds), first = new Map(), changes = new Map(), latest = new Map();
  let lastAt = 0;
  for (const {at, rooms} of samples) {
    if (!Number.isSafeInteger(at) || at <= lastAt || beijingDay(at) !== date || !Array.isArray(rooms)) {
      throw new Error('采样必须在同一统计日内按实际取得回执的时间递增');
    }
    const seen = new Set();
    for (const {roomId, state, accounts, endedAt} of rooms) {
      if (!validId(roomId) || !states.has(state) || seen.has(roomId) || !Array.isArray(accounts) || !accounts.length ||
          accounts.some(scope => scope.company !== company || !allowed.has(scope.accountId))) throw new Error('场次身份、状态或来源超出本次对照范围');
      seen.add(roomId);
      latest.set(roomId, {state, endedAt: endedAt ?? null,
        accounts: [...new Set(accounts.map(scope => scope.accountId))].sort()});
      if (!first.has(roomId)) first.set(roomId, at);
      const key = roomId + '/' + state;
      if (!changes.has(key)) changes.set(key, at);
    }
    lastAt = at;
  }
  return {first, changes, latest, lastAt, startAt: samples[0].at, scope: JSON.stringify([company, date, [...allowed].sort()])};
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  return values.length ? {samples: values.length, p50: values[Math.ceil(values.length * 0.50) - 1],
    p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1)} : {samples: 0};
}

export function compareTodayRoomObservations(reference, candidate) {
  const left = observations(reference), right = observations(candidate);
  if (left.scope !== right.scope) throw new Error('两份采样的企业、日期和授权户集合必须一致');
  const begin = Math.max(left.startAt, right.startAt), end = Math.min(left.lastAt, right.lastAt);
  if (begin > end) throw new Error('两份采样没有重叠观测时间');
  // Both sources may start with an already populated page. Only changes first seen after
  // both have started yield a discovery interval; report rooms in the common window separately.
  const within = series => {
    const samples = series.samples.filter(row => row.at >= begin && row.at <= end);
    if (!samples.length) throw new Error('重叠时段内缺少实际采样');
    return observations({...series, samples});
  };
  const a = within(reference), b = within(candidate);
  const timing = (ref, view) => {
    const values = [];
    for (const [id, at] of ref) {
      const found = view.get(id);
      if (found !== undefined && Math.min(at, found) > begin && Math.max(at, found) <= end) values.push(found - at);
    }
    return percentiles(values);
  };
  const latestDifferences = [];
  for (const [roomId, last] of a.latest) {
    const seen = b.latest.get(roomId);
    if (!seen) continue;
    const differences = ['state', 'endedAt', 'accounts'].filter(key => JSON.stringify(last[key]) !== JSON.stringify(seen[key]));
    if (differences.length) latestDifferences.push({roomId, differences});
  }
  return {company: reference.company, date: reference.date, from: begin, through: end,
    referenceRooms: a.first.size, candidateRooms: b.first.size, latestDifferences,
    referenceOnly: [...a.first.keys()].filter(id => !b.first.has(id)).sort(),
    candidateOnly: [...b.first.keys()].filter(id => !a.first.has(id)).sort(),
    firstRoomDifferenceMs: timing(left.first, right.first), firstStateDifferenceMs: timing(left.changes, right.changes)};
}

async function load(path) {
  if ((await stat(path)).size > 64 * 1024 * 1024) throw new Error('单份对照采样最多 64 MiB');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function record(company, port, seconds) {
  if (!companies.includes(company) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('采样需要有效企业、本机端口和 1–3600 秒时长');
  async function get(path) {
    const response = await fetch('http://127.0.0.1:' + port + path, {signal: AbortSignal.timeout(10_000), redirect: 'error'});
    if (!response.ok) throw new Error('看板读取失败 HTTP ' + response.status);
    return response.json();
  }
  const until = Date.now() + seconds * 1000, date = beijingDay(Date.now()), samples = [];
  let accountIds, generation, bytes = 0;
  do {
    const view = await get('/api/today-live-rooms?company=' + company);
    const at = Date.now(), state = await get('/api/state?view=center&history=visible');
    if (view.company !== company || view.date !== date || view.scope !== 'authorized' || beijingDay(at) !== date) {
      throw new Error('统计日或企业已变化，请另起采样');
    }
    if (!state.directory?.loading && !state.directory?.errors?.directory && !state.directory?.errors?.[company] &&
        !view.directoryPending && !view.directoryIncomplete) {
      const ids = state.accounts.filter(row => row.company === company).map(row => row.accountId).sort();
      if (view.coverage?.total !== ids.length || (accountIds && JSON.stringify(ids) !== JSON.stringify(accountIds)) ||
          (generation && generation !== view.authorizationGeneration) ||
          (view.authorizationGeneration && view.authorizationGeneration !== state.directory.todayRoomGenerations?.[company])) {
        throw new Error('采样期间授权范围已变化，请另起采样');
      }
      accountIds = ids;
      generation = view.authorizationGeneration;
      const sample = {at, rooms: view.rooms, coverage: view.coverage};
      bytes += Buffer.byteLength(JSON.stringify(sample));
      if (bytes > 60 * 1024 * 1024) throw new Error('采样超过容量，请缩短时长');
      samples.push(sample);
    }
    if (Date.now() < until) await delay(Math.min(3000, until - Date.now()));
  } while (Date.now() < until);
  const series = {company, date, accountIds, samples};
  observations(series);
  return series;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--record' && args.length === 5) {
    const [, company, port, seconds, output] = args;
    const series = await record(company, Number(port), Number(seconds));
    await writeFile(output, JSON.stringify(series), {flag: 'wx', mode: 0o600});
  } else if (args.length === 2) {
    const [reference, candidate] = await Promise.all(args.map(load));
    console.log(JSON.stringify(compareTodayRoomObservations(reference, candidate), null, 2));
  } else {
    throw new Error('参数应为“参照文件 看板文件”或“--record 企业 本机端口 秒数 新文件”');
  }
}
