import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {ControlError} from './control-evidence.mjs';
import {readEvidence} from './operations-evidence.mjs';
import {hasFields, isAccountId} from './server-config.mjs';

export const count = value => Number.isSafeInteger(value) && value >= 0;
export const positive = value => count(value) && value > 0;
export const duration = value => positive(value) && value <= 120;
export const reason = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= 160 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

export function fail(status, message) {
  throw Object.assign(new ControlError(message), {status, publicMessage: message});
}

export function invalid() {
  fail(400, '请核对安全操作的类型、完整编号、时长、金额和原因。');
}

export function denied() {
  fail(403, '当前设备没有此户的相应权限。');
}

export function pairAccess(allowsPair) {
  if (allowsPair == null) return () => true;
  if (typeof allowsPair !== 'function') fail(503, '调控授权暂不可用。');
  return (accountId, awemeId) => typeof awemeId === 'string' && !!awemeId && allowsPair(accountId, awemeId) === true;
}

export function checkRequest(body, required, optional) {
  if (!hasFields(body, ['action', ...required], optional) ||
      ['accountId', 'roomId', 'id', 'projectId', 'leaseId', 'requestId'].some(key =>
        required.includes(key) && !isAccountId(body[key])) ||
      required.includes('reason') && !reason(body.reason) ||
      required.includes('durationMinutes') && !duration(body.durationMinutes)) invalid();
}

export function earliestReview({sentAt, reviewAfter}, {target, route}) {
  const legacy = route === undefined && target.edition === 'standard';
  return Math.max(reviewAfter, sentAt + (legacy ? 4_000 : 10_000));
}

export function readyForReview(row, at) {
  return row?.state === 'pending' && /^(operations|safety):/u.test(row.owner) &&
    count(row.sentAt) && count(row.reviewAfter) && row.createdAt <= row.sentAt &&
    row.sentAt <= row.reviewAfter && earliestReview(row, JSON.parse(row.plan)) <= at;
}

export async function bounded(signal, ms, operation) {
  signal.throwIfAborted();
  if (!positive(ms)) fail(409, '本次授权已到期。');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  const {promise, reject} = Promise.withResolvers();
  const stop = () => reject(combined.reason);
  combined.addEventListener('abort', stop, {once: true});
  try {
    const result = await Promise.race([operation(combined), promise]);
    combined.throwIfAborted();
    return result;
  } finally {
    combined.removeEventListener('abort', stop);
  }
}

export async function independent({now, readDetail}, identity, since, signal) {
  const start = now(), day = beijingDay(start);
  if (!count(since) || start < since) fail(409, '请求时间异常，请重新核对。');
  const detail = await bounded(signal, 25_000, combined => readDetail(identity.accountId, day, identity, combined));
  const observedAt = now();
  if (!count(observedAt) || observedAt < start || observedAt - start >= 25_000 || beijingDay(observedAt) !== day ||
      detail?.observedAt !== undefined && (!count(detail.observedAt) ||
        detail.observedAt < start || detail.observedAt > observedAt)) fail(409, '独立回读的时点无效。');
  return {observedAt, value: readEvidence(detail, identity), detail};
}
