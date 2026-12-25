import {request} from 'node:http';
import timers from 'node:timers/promises';
import {failure, loopback, maxFrameBytes, maxRequestBytes, readCollectorJson, readCollectorKey} from '../simple/collector-protocol.mjs';
import {readCompanyTodayOverview} from '../simple/today-live-overview-client.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';

const path = '/v1/company-today-live-overview';
const clientId = '00000000-0000-4000-8000-000000004321';
const overviewTimeoutMs = 15_000;
// The collector reuses its authorization result for five seconds.
const authorizationRecheckMs = 5100;
const unavailable = '场次采集器暂不可用';
const invalid = '场次采集器回执与本次查询不符';

export function createCollectorOverviewSource({keyFile, port = 4319, timeoutMs = overviewTimeoutMs}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('场次采集器配置无效');
  const key = readCollectorKey(keyFile);
  return async (body, signal) => {
    signal.throwIfAborted();
    const payload = JSON.stringify(body), bytes = Buffer.byteLength(payload);
    if (bytes > maxRequestBytes) throw failure(413, '场次查询范围过大');
    const deadline = AbortSignal.timeout(timeoutMs);
    const stop = AbortSignal.any([signal, deadline]);
    const req = request({hostname: loopback, port, method: 'POST', path, agent: false, signal: stop,
      headers: {Host: `${loopback}:${port}`, Authorization: 'Bearer ' + key, 'X-Collector-Client': clientId,
        'Content-Type': 'application/json', 'Content-Length': bytes}});
    try {
      const response = await new Promise((resolve, reject) => {
        req.once('response', resolve);
        req.once('error', reject);
        req.end(payload);
      });
      if (response.statusCode !== 200) {
        const status = [409, 413, 429, 502, 503, 504].includes(response.statusCode) ? response.statusCode : 503;
        throw failure(status, unavailable);
      }
      if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers['content-type'] ?? '') ||
          response.headers['content-encoding'] !== undefined) throw failure(409, invalid);
      return await readCollectorJson(response, maxFrameBytes);
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw failure(504, unavailable);
      if (error.status === 400) throw failure(409, invalid);
      throw failure(error.status ?? 503, unavailable);
    } finally { req.destroy(); }
  };
}

export async function readVerifiedCollectorOverview(input, source, signal, clock) {
  const {company, accounts, priorityAccountIds} = input;
  const date = beijingDay(clock()), started = performance.now();
  const body = {company, accounts, ...(priorityAccountIds && {priorityAccountIds})};

  async function readOnce(stop) {
    stop.throwIfAborted();
    if (date !== beijingDay(clock())) throw failure(409, '场次查询跨越北京时间统计日');
    const reply = await source(body, stop);
    stop.throwIfAborted();
    if (date !== beijingDay(clock())) throw failure(409, '场次查询跨越北京时间统计日');
    if (!Array.isArray(reply?.accounts) ||
        reply.accounts.some(row => ['ready', 'pending', 'failed'].includes(row?.status) && !Object.hasOwn(row, 'authorizedSince'))) {
      throw failure(409, invalid);
    }
    try {
      return await readCompanyTodayOverview({company, accounts, priorityAccountIds, signal: stop, clock, request: () => reply});
    } catch (error) {
      if (error.authorizationUncertain === true) throw failure(409, invalid);
      throw error;
    }
  }

  const first = await readOnce(signal);
  if (!first.accounts.length || first.sources.length || first.accounts.some(row => row.status !== 'unverified')) return first;
  const remaining = Math.floor(overviewTimeoutMs - (performance.now() - started));
  if (remaining <= authorizationRecheckMs) return first;
  const recheck = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  try {
    await timers.setTimeout(authorizationRecheckMs, undefined, {signal: recheck});
    return await readOnce(recheck);
  } catch {
    signal.throwIfAborted();
    // The first complete reply already established uncertainty. Propagate it across the device boundary.
    throw failure(409, invalid);
  }
}
