import {createModes, sameAccount} from './modes.mjs';

const periods = {api: 60_000, browser: 10_000};
const newReading = () => ({loading: false, error: null, updatedAt: null, data: null});
const failure = (status, message) => Object.assign(new Error(message), {status});

export function createWorkspace({sources, ai, preferences, directory, selection, clock = Date.now}) {
  let account = null, accounts = [], errors = {}, activeDirectory, closed = false;
  let generation = 0, modeRequest = 0, model = '', directoryTimer, controller, selecting = false;
  let readings = {api: newReading(), browser: newReading()};
  const timers = new Map();
  const pending = new Set();
  const latest = key => readings[key].error ? null : readings[key].data;
  const modes = createModes({ai, directory, clock, getModel: () => model,
    getData: () => ({company: account?.company, accountId: account?.accountId, api: latest('api'), browser: latest('browser')}),
    checkAccess: request => sources.checkAccess(request)});

  function stopCollection() {
    controller?.abort();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  function capture(key) {
    if (closed || !account || readings[key].loading) return;
    clearTimeout(timers.get(key));
    const reading = readings[key], {signal} = controller, target = account;
    reading.loading = true;
    let interval = periods[key];
    const work = (async () => {
      try {
        const options = {company: target.company, accountId: target.accountId, signal};
        const result = await (key === 'api' ? sources.captureApi(options) : sources.captureBrowser(options));
        if (signal.aborted) return;
        if (!sameAccount(result, target)) throw new Error('返回的数据与所选账户不符');
        reading.data = result;
        reading.updatedAt = clock();
        reading.error = null;
      } catch (error) {
        if (signal.aborted) return;
        reading.error = error?.message || '读取失败';
        interval = Math.max(periods.api, Math.min(3600, Number(error?.retryAfter) || 0) * 1000);
        if (error?.status === 403 || error?.fatalAuth) {
          reading.data = null;
          reading.updatedAt = null;
          void refreshAccounts();
        }
      } finally {
        reading.loading = false;
        if (!closed && !signal.aborted) timers.set(key, setTimeout(() => capture(key), interval));
      }
    })();
    pending.add(work);
    work.finally(() => pending.delete(work));
  }

  function collect() {
    capture('api');
    capture('browser');
  }

  async function select(target) {
    if (sameAccount(account, target)) return;
    const ticket = ++generation;
    ++modeRequest;
    stopCollection();
    account = null;
    readings = {api: newReading(), browser: newReading()};
    selecting = true;
    try {
      await modes.reset();
      if (closed || ticket !== generation || !target || !accounts.some(item => sameAccount(item, target))) return;
      selection.save(target);
      account = target;
      controller = new AbortController();
      collect();
    } finally {
      if (ticket === generation) selecting = false;
    }
  }

  function refreshAccounts() {
    if (closed || activeDirectory) return activeDirectory;
    clearTimeout(directoryTimer);
    const work = Promise.resolve().then(() => sources.listAccounts()).then(async result => {
      if (closed) return;
      accounts = result.accounts;
      errors = result.errors;
      if (account && !accounts.some(item => sameAccount(item, account))) {
        await select(null);
      } else if (!account && !selecting) {
        const saved = selection.read();
        const previous = accounts.find(item => sameAccount(item, saved));
        if (previous) await select(previous);
      }
    }).catch(async error => {
      if (closed) return;
      errors = {directory: error.message || '读取授权账户失败'};
      accounts = [];
      if (account) await select(null);
    }).finally(() => {
      activeDirectory = undefined;
      if (!closed) directoryTimer = setTimeout(refreshAccounts, 60_000);
    });
    activeDirectory = work;
    return work;
  }

  function requireAccount(target) {
    if (!sameAccount(account, target)) throw failure(409, '所选账户已变化，请刷新看板');
  }

  async function changeMode(input) {
    requireAccount(input);
    if (!['off','analysis','managed'].includes(input.mode)) throw failure(400, '未知的 AI 状态');
    const ticket = ++modeRequest;
    if (input.mode !== 'off') {
      const {signal} = controller;
      if (input.mode === 'analysis' && modes.state().mode === 'managed') {
        await modes.setMode({mode: 'off'});
      }
      const status = await ai.status();
      if (!status.connected || !status.sharing || status.pending) {
        throw failure(409, '请先连接 ChatGPT 并授权使用订阅额度');
      }
      const cached = ai.cachedModels();
      const list = cached.length ? cached : await ai.models({signal});
      if (!list.length) throw failure(409, '当前连接没有可用的分析模型');
      if (closed || signal.aborted || ticket !== modeRequest) throw failure(409, '状态已变化，请刷新看板');
      const preference = preferences.read().model;
      model = list.includes(preference) ? preference : list[0];
    }
    await modes.setMode({mode: input.mode, scope: input.scope});
  }

  return {
    start: refreshAccounts,
    async state() {
      const status = await ai.status();
      const {connected, sharing, pending, error} = status;
      return {version: '1.01', accounts, account, directory: {loading: Boolean(activeDirectory), errors},
        collection: readings, ai: modes.state(), connection: {connected, sharing, pending, error}};
    },
    async command(path, input) {
      if (closed) throw failure(503, '正在退出看板');
      switch (path) {
        case 'accounts': void refreshAccounts(); break;
        case 'account': {
          const target = accounts.find(item => sameAccount(item, input));
          if (!target) throw failure(403, '请从当前已授权账户中选择');
          await select(target);
          break;
        }
        case 'collect': requireAccount(input); collect(); break;
        case 'mode': await changeMode(input); break;
        case 'connect':
          if (modes.state().mode !== 'off') throw failure(409, '请先切回「监控」，再更换连接');
          ++modeRequest;
          return ai.begin();
        default: throw failure(404, '入口不存在');
      }
    },
    async close() {
      closed = true;
      ++generation;
      ++modeRequest;
      stopCollection();
      clearTimeout(directoryTimer);
      const stop = modes.close();
      await sources.close();
      await Promise.allSettled([...pending, activeDirectory]);
      await stop;
    }
  };
}
