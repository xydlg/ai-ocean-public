const completionMs = 200;
const sampleLifetimeMs = 120_000;
const maxSamples = 16_384;

export function isEmergencyControl({command, evidence}) {
  return command?.enabled === false || Boolean(command &&
    ['bidFen', 'budgetFen', 'rate'].some(field => command[field] < evidence?.before?.[field]));
}

function unavailable() {
  throw Object.assign(new Error('写前核验读取容量不足，请立即到巨量引擎平台人工核对并接管。'),
    {kind: 'capacity', status: 409});
}

export function createControlCapacity(paths, readTiming, recheckAccount) {
  const sizes = new Map([[paths.standard, 100], [paths.marketing, 20], [paths.parents, 100], [paths.audience, 100]]);
  const samples = new Map();
  const key = (revision, account, path, filter) => JSON.stringify([revision, account, path, filter]);

  function observe({path, params, data, startedAt, revision}) {
    const size = sizes.get(path);
    if (!size || path !== paths.audience && Object.hasOwn(params, 'filtering')) return;
    const paging = path === paths.audience ? params.page_info : params;
    const info = data?.page_info;
    const total = info?.total_number;
    if (paging?.page !== 1 || paging.page_size !== size || info?.page !== 1 || info.page_size !== size ||
        !Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(info.total_page) ||
        (total ? info.total_page !== Math.ceil(total / size) : ![0, 1].includes(info.total_page))) return;
    const id = key(revision, params.advertiser_id, path, params.filtering);
    if (samples.get(id)?.startedAt > startedAt) return;
    samples.delete(id);
    samples.set(id, {startedAt, pages: Math.max(1, info.total_page), latency: Math.max(0, Date.now() - startedAt)});
    if (samples.size > maxSamples) samples.delete(samples.keys().next().value);
  }

  function admit({get, command, deadlineAt, revision}) {
    const {accountId, edition, projectId} = command;
    const selected = edition === 'marketing' ? [paths.marketing, paths.parents] : [paths.standard, paths.audience];
    const filter = '{"project_id":' + projectId + ',"first_status":"ALL_INCLUDE_DELETED"}';
    function budget(path, pages, latency) {
      const grants = recheckAccount && readTiming(paths.grants);
      if (grants?.retryAfterMs) unavailable();
      const left = deadlineAt - Date.now() - completionMs - (grants?.intervalMs ?? 0);
      if (left <= (grants?.nextStartMs ?? 0)) unavailable();
      if (!pages) return left;
      const {intervalMs, nextStartMs, retryAfterMs} = readTiming(path, accountId);
      if (retryAfterMs || nextStartMs + (pages - 1) * Math.max(intervalMs, latency) + latency >= left) unavailable();
      return left;
    }

    const at = Date.now();
    const filtering = path => path === paths.audience ? filter : undefined;
    let left;
    for (const path of selected) {
      const sample = samples.get(key(revision, accountId, path, filtering(path)));
      const recent = sample && at >= sample.startedAt && at - sample.startedAt < sampleLifetimeMs;
      left = budget(path, recent ? sample.pages : 1, recent ? sample.latency : 0);
    }
    const cutoff = AbortSignal.timeout(left);
    return async (path, params, signal) => {
      if (!selected.includes(path) || params.advertiser_id !== accountId || params.filtering !== filtering(path)) unavailable();
      const limit = AbortSignal.any([signal, cutoff]);
      const startedAt = Date.now();
      const wait = readTiming(path, accountId).nextStartMs;
      let data;
      try {
        data = await get(path, params, limit);
      } catch (error) {
        if (cutoff.aborted && !signal.aborted) unavailable();
        throw error;
      }
      if (cutoff.aborted) unavailable();
      const info = data?.page_info;
      if (info?.page === 1) observe({path, params, data, startedAt: Math.min(Date.now(), startedAt + wait), revision});
      budget(path, Math.max(0, info?.total_page - info?.page), Math.max(0, Date.now() - startedAt - wait));
      return data;
    };
  }

  return {observe, admit};
}
