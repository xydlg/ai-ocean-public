import {setTimeout as delay} from 'node:timers/promises';

function unavailable() {
  return Object.assign(new Error('候选查询预算不足'), {status: 503, kind: 'unavailable'});
}

export function candidateWindow({intervalMs = 800, requests = 26, windowMs = 60_000, waitForWindow = false} = {}) {
  let active = false, nextAt = 0;
  const starts = [];
  return async function run(operation, signal) {
    if (active) throw unavailable();
    active = true;
    try {
      signal?.throwIfAborted();
      const availableAt = waitForWindow && starts.length >= requests ? starts[0] + windowMs : 0;
      if (availableAt > nextAt && availableAt > performance.now()) console.info('candidate_window_wait');
      const wait = Math.ceil(Math.max(nextAt, availableAt) - performance.now());
      if (wait > 0) await delay(wait, undefined, {signal});
      const now = performance.now();
      while (starts.length && now - starts[0] >= windowMs) starts.shift();
      if (starts.length >= requests) throw unavailable();
      starts.push(now);
      nextAt = now + intervalMs;
      return await operation();
    } finally {
      active = false;
    }
  };
}

export function candidateFetch() {
  const run = candidateWindow({waitForWindow:true});
  return (target, options) => {
    const url = new URL(target);
    if (options?.method !== 'GET' || options.redirect !== 'error' ||
        url.origin !== 'https://api.oceanengine.com' || !url.pathname.startsWith('/open_api/')) throw unavailable();
    return run(() => fetch(url, {...options,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])}), options.signal);
  };
}
