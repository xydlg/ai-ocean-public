import timers from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {validReportId} from '../observation/api-daily.mjs';
import {createDataSources} from '../simple/data.mjs';
import {accountKey, bindingAccounts, checkApiFrame, maxBindings} from '../simple/collector-protocol.mjs';
import {validateOfficialLiveSnapshot} from '../simple/official-live-rooms.mjs';
import {readAwemeDirectory} from '../simple/aweme-directory-client.mjs';
import {readCompanyTodayOverview} from '../simple/today-live-overview-client.mjs';
import {interleaveCompanyAccounts, readTodayLiveRooms} from '../simple/today-live-rooms-client.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';

const scope = ({company, accountId}) => ({company, accountId});
const invalid = () => Object.assign(new Error('只读服务返回的数据与请求不符'), {status: 502});
const maxOverviewClockLeadMs = 250;

// Only determine whether a short wait can help. The shared validator still checks the untouched reply with the local clock.
function overviewClockLead(reply, {company, accounts}, now) {
  if (reply?.company !== company || reply.date !== beijingDay(now) || typeof reply.authorizationGeneration !== 'string' ||
      !Array.isArray(reply.accounts) || reply.accounts.length !== accounts.length || !Array.isArray(reply.sources)) return 0;
  const expected = new Set(accounts.map(row => row.accountId)), authorized = new Map();
  let latest = now;
  for (const row of reply.accounts) {
    if (!expected.delete(row?.accountId)) return 0;
    if (row.status === 'denied' || row.status === 'unverified') {
      if (row.observedAt !== null || row.authorizedSince !== undefined) return 0;
      continue;
    }
    const since = row.authorizedSince ?? 0;
    if (!['ready', 'pending', 'failed'].includes(row.status) || !Number.isSafeInteger(since) ||
        (row.observedAt !== null && (!Number.isSafeInteger(row.observedAt) || row.observedAt < since))) return 0;
    authorized.set(row.accountId, since);
    latest = Math.max(latest, row.observedAt ?? 0, since);
  }
  for (const row of reply.sources) {
    const since = authorized.get(row?.accountId);
    if (since === undefined || !Number.isSafeInteger(row.observedAt) || row.observedAt < since ||
        row.firstActivityAt !== null && row.firstActivityAt < since) return 0;
    latest = Math.max(latest, row.observedAt);
  }
  return latest - now;
}

export function createStandaloneSources({call, clock = Date.now, platform}) {
  const stop = new AbortController();
  const denied = new Map();
  const active = signal => signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  async function checkAccess(input) {
    const signal = active(input.signal);
    const result = await call('access', scope(input), signal);
    signal.throwIfAborted();
    if (typeof result.allowed !== 'boolean') throw invalid();
    if (!result.allowed) denied.set(accountKey(input), clock());
    return result.allowed;
  }
  const clients = Object.fromEntries(companies.map(company => [company, {
    checkSharedAccounts: ([accountId], {signal}) => checkAccess({company, accountId, signal}),
    knownSharedAccountScope([accountId]) {
      return {restoredAt: new Map([[accountId, denied.get(accountKey({company, accountId})) ?? 0]])};
    },
  }]));
  const browser = createDataSources({clients, clock, platform, liveSessionFile: null});
  return {
    checkAccess, captureBrowser: browser.captureBrowser, releaseBrowser: browser.releaseBrowser,
    async listAccounts({signal} = {}) {
      const result = await call('accounts', {}, active(signal));
      if (!Array.isArray(result.accounts)) throw invalid();
      const ids = new Set();
      const accounts = result.accounts.map(({company, accountId, name}) => {
        if (!companies.includes(company) || !validReportId(accountId) || ids.has(accountId) || typeof name !== 'string') throw invalid();
        ids.add(accountId);
        return {company, accountId, name};
      });
      return {accounts, errors: result.errors ?? {}};
    },
    async captureApi(input) {
      const signal = active(input.signal);
      const frame = await call('report', scope(input), signal);
      signal.throwIfAborted();
      return checkApiFrame(frame, input);
    },
    close() { stop.abort(); browser.close(); },
  };
}

// Keep bindings and polling local. Removing a binding invalidates its in-flight
// receipt even when the same account is immediately bound to another anchor.
export function createStandaloneBridge({call, clock = Date.now, onLiveRooms, onBindingAccess}) {
  const life = new AbortController(), bindings = new Map();
  const active = signal => signal ? AbortSignal.any([life.signal, signal]) : life.signal;
  let running;
  async function poll(entry) {
    const {account, controller} = entry;
    const signal = controller.signal;
    try {
      const reply = await call('rooms', account, signal);
      signal.throwIfAborted();
      const snapshot = validateOfficialLiveSnapshot(reply.snapshot, account);
      if (!snapshot || snapshot.observedAt > clock()) throw invalid();
      onBindingAccess?.({...account, access: 'authorized'});
      await onLiveRooms(account, snapshot);
    } catch (error) {
      if (signal.aborted) return;
      if ([401, 403].includes(error.status)) onBindingAccess?.({...account, access: 'revoked'});
      await onLiveRooms(account, null);
    }
  }
  function schedule() {
    if (running || life.signal.aborted || !bindings.size) return;
    const next = Math.min(...Array.from(bindings.values(), row => row.due));
    clearTimeout(timer);
    timer = setTimeout(() => {
      running = (async () => {
        while (!life.signal.aborted) {
          const now = clock();
          let entry;
          for (const row of bindings.values()) {
            if (row.due <= now && (!entry || row.due < entry.due)) entry = row;
          }
          if (!entry) return;
          try { await poll(entry); } catch { /* A failed local receipt cannot stop other bindings. */ }
          entry.due = clock() + 30_000;
        }
      })().finally(() => { running = null; schedule(); });
    }, Math.max(0, next - clock()));
    timer.unref();
  }
  let timer;
  return {
    localApi: true, roomAvailability: () => true, state: () => ({mode: 'local'}),
    setAccounts(input) {
      life.signal.throwIfAborted();
      const accounts = bindingAccounts(input), keys = new Set(accounts.map(accountKey));
      for (const [key, entry] of bindings) if (!keys.has(key)) {
        entry.controller.abort();
        bindings.delete(key);
      }
      for (const account of accounts) if (!bindings.has(accountKey(account))) {
        bindings.set(accountKey(account), {account, due: 0, controller: new AbortController()});
      }
      schedule();
    },
    todayLiveOverview(accounts, signal, company, priorityAccountIds) {
      return readCompanyTodayOverview({company, accounts: accounts.map(scope), priorityAccountIds, signal: active(signal), clock,
        async request(body, stop) {
          const reply = await call('overview', body, stop);
          stop.throwIfAborted();
          const lead = overviewClockLead(reply, body, clock());
          if (lead > 0 && lead <= maxOverviewClockLeadMs) {
            await timers.setTimeout(Math.min(lead + 1, maxOverviewClockLeadMs), undefined, {signal: stop});
          }
          return reply;
        }});
    },
    todayLiveRooms(accounts, signal, company) {
      const rows = accounts.map(scope);
      return company === undefined ?
        readTodayLiveRooms(rows, (accounts, stop) => call('today', {accounts}, stop), active(signal)) :
        readTodayLiveRooms(interleaveCompanyAccounts(rows), (accounts, stop) =>
          call('company-today', {company, accounts}, stop), active(signal), maxBindings);
    },
    awemeDirectory(accounts, signal, refreshId) {
      return readAwemeDirectory(accounts.map(scope), {clock, signal: active(signal), request: (accounts, stop) =>
        call('directory', {accounts, ...(refreshId !== undefined && {refreshId})}, stop)});
    },
    close() {
      life.abort();
      clearTimeout(timer);
      for (const entry of bindings.values()) entry.controller.abort();
      bindings.clear();
      return running;
    },
  };
}
