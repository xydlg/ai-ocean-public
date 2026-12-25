import {isAccountId} from './client-validation.mjs';

const busy = () => Object.assign(new Error('本机浏览器正忙，请稍后重新核对。'), {status: 429});
const stopped = () => new Error('本机浏览器核对已停止。');
const sampleLimit = 128;

function durations() {
  const samples = [];
  let cursor = 0;
  function record(ms) {
    samples[cursor] = Math.floor(ms);
    cursor = (cursor + 1) % sampleLimit;
  }
  function p95() {
    if (!samples.length) return 0;
    return samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
  }
  return {record, p95};
}

export function createBrowserQueue({openBrowser}) {
  if (typeof openBrowser !== 'function') throw new TypeError('浏览器核对配置无效。');
  const lifetime = new AbortController();
  const runs = durations();
  let running, completed = 0, failed = 0, closing;

  function stats() {
    return {running: Number(!!running), queued: 0, capacity: 1, oldestWaitMs: 0,
      completed, failed, p95WaitMs: 0, p95RunMs: runs.p95()};
  }

  async function run(accountId, signal, work) {
    signal.throwIfAborted();
    const browser = await openBrowser({accountId, kind: 'inspect', signal});
    let value;
    try {
      signal.throwIfAborted();
      value = await work(browser, signal);
    } finally {
      await browser.close();
    }
    signal.throwIfAborted();
    return value;
  }

  async function submit({accountId, kind, signal}, work) {
    if (lifetime.signal.aborted) throw stopped();
    if (!isAccountId(accountId) || kind !== 'inspect' || typeof work !== 'function') {
      throw new TypeError('浏览器任务的户号或操作无效。');
    }
    signal?.throwIfAborted();
    if (running) throw busy();
    const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const start = performance.now();
    running = Promise.resolve().then(() => run(accountId, active, work));
    try {
      const value = await running;
      completed++;
      return value;
    } catch (error) {
      failed++;
      throw error;
    } finally {
      runs.record(performance.now() - start);
      running = undefined;
    }
  }

  function close() {
    if (closing) return closing;
    closing = Promise.allSettled([running]).then(() => {});
    lifetime.abort(stopped());
    return closing;
  }

  return {submit, stats, close};
}
