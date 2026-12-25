import {failure, maxBindings, maxReplayBytes} from './collector-protocol.mjs';
import {beijingDay} from './today-live-rooms-time.mjs';
import {validateTodayLiveOverviewAccount, validateTodayLiveRoomSource} from './today-live-rooms.mjs';

const invalid = () => Object.assign(failure(502, '今日场次清单与本企业本轮授权范围不符'), {authorizationUncertain: true});

// One account read can cover several handles. Only the collector supplies evidence of actual rooms.
export function preferredTodayRoomAccounts(rows) {
  const owners = new Map(), choices = [];
  for (const {accountId, identities} of rows) {
    const handles = new Set(identities.map(row => row.handle));
    if (!handles.size) continue;
    const choice = {accountId, handles, remaining: handles.size};
    choices.push(choice);
    for (const handle of handles) {
      if (!owners.has(handle)) owners.set(handle, []);
      owners.get(handle).push(choice);
    }
  }
  choices.sort((a, b) => a.accountId.localeCompare(b.accountId));
  const selected = [];
  while (owners.size) {
    let best;
    for (const choice of choices) if (!best || choice.remaining > best.remaining) best = choice;
    selected.push(best.accountId);
    for (const handle of best.handles) {
      const sharing = owners.get(handle);
      if (!sharing) continue;
      for (const choice of sharing) choice.remaining--;
      owners.delete(handle);
    }
  }
  return selected;
}

export async function readCompanyTodayOverview({company, accounts, priorityAccountIds, signal, request, clock}) {
  if (accounts.some(scope => scope.company !== company) ||
      new Set(accounts.map(scope => scope.accountId)).size !== accounts.length) throw invalid();
  const date = beijingDay(clock());
  const overview = {company, date, authorizationGeneration: null, accounts: [], sources: []};
  const priority = new Set(priorityAccountIds);
  let bytes = 0;
  async function read(scopes) {
    signal.throwIfAborted();
    let reply;
    try {
      const hints = scopes.filter(scope => priority.has(scope.accountId)).map(scope => scope.accountId);
      reply = await request({company, accounts: scopes, ...(hints.length && {priorityAccountIds: hints})}, signal);
    } catch (error) {
      if (error.status !== 413 || scopes.length < 2) throw error;
      const middle = Math.ceil(scopes.length / 2);
      await read(scopes.slice(0, middle));
      return read(scopes.slice(middle));
    }
    signal.throwIfAborted();
    const now = clock(), generation = reply?.authorizationGeneration;
    if (reply?.company !== company || !Array.isArray(reply.accounts) || reply.accounts.length !== scopes.length ||
        !Array.isArray(reply.sources) || typeof generation !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(generation)) throw invalid();
    if (date !== beijingDay(now) || reply.date !== date || overview.authorizationGeneration &&
        overview.authorizationGeneration !== generation) throw failure(409, '日期或账户授权已变化，请重新读取');
    bytes += Buffer.byteLength(JSON.stringify(reply));
    if (bytes > 8 * maxReplayBytes) throw failure(413, '企业今日场次清单超过本机读取上限');
    overview.authorizationGeneration = generation;
    const expected = new Set(scopes.map(row => row.accountId)), authorized = new Map(), seen = new Set();
    for (const raw of reply.accounts) {
      const row = validateTodayLiveOverviewAccount(raw, {date, now});
      if (!row || !expected.delete(row.accountId)) throw invalid();
      if (['ready', 'pending', 'failed'].includes(row.status)) authorized.set(row.accountId, row.authorizedSince ?? 0);
      overview.accounts.push(row);
    }
    for (const raw of reply.sources) {
      const row = validateTodayLiveRoomSource(raw, {date, now});
      if (!row || !authorized.has(row.accountId)) throw invalid();
      const floor = authorized.get(row.accountId);
      if (row.observedAt < floor || row.firstActivityAt !== null && row.firstActivityAt < floor) throw invalid();
      const key = row.accountId + '/' + row.roomId;
      if (seen.has(key)) throw invalid();
      seen.add(key);
      overview.sources.push(row);
    }
  }
  if (!accounts.length) await read([]);
  for (let start = 0; start < accounts.length; start += maxBindings) {
    await read(accounts.slice(start, start + maxBindings));
  }
  return overview;
}
