import {accountKey, counter, failure} from './collector-protocol.mjs';
import {validateTodayLiveSnapshot} from './official-live-rooms.mjs';

const invalid = () => failure(502, '今日直播场次回执与本轮授权账户不符');
const companyAccountSegments = 8;

export function interleaveCompanyAccounts(accounts) {
  if (accounts.length <= companyAccountSegments) return accounts.slice();
  const segments = Array.from({length: companyAccountSegments}, (_, index) => accounts.slice(
    Math.floor(index * accounts.length / companyAccountSegments),
    Math.floor((index + 1) * accounts.length / companyAccountSegments),
  ));
  const ordered = [];
  for (let offset = 0; offset < Math.ceil(accounts.length / companyAccountSegments); offset++) {
    for (const segment of segments) {
      if (offset < segment.length) ordered.push(segment[offset]);
    }
  }
  return ordered;
}

// Keep the room overview independent from the durable report bindings and replay cursor.
export async function readTodayLiveRooms(accounts, request, signal, batchSize = 128) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('今日场次批大小须为正整数');
  const snapshots = [], nicknames = new Map();
  let failed = 0;
  async function batch(scopes) {
    signal.throwIfAborted();
    let result;
    try { result = await request(scopes, signal); }
    catch (error) {
      if (error.status !== 413 || scopes.length < 2) throw error;
      const middle = Math.ceil(scopes.length / 2);
      await batch(scopes.slice(0, middle));
      return batch(scopes.slice(middle));
    }
    signal.throwIfAborted();
    if (!result || !Array.isArray(result.snapshots) || !Array.isArray(result.names) ||
        result.total !== scopes.length || !counter(result.failed) || !counter(result.pending) ||
        result.snapshots.length + result.failed + result.pending !== scopes.length) throw invalid();
    const expected = new Map(scopes.map(scope => [accountKey(scope), scope]));
    const roomNames = new Set();
    for (const raw of result.snapshots) {
      const scope = raw && expected.get(accountKey(raw));
      const snapshot = scope && validateTodayLiveSnapshot(raw, scope);
      if (!snapshot || snapshot.status !== 'ok') throw invalid();
      expected.delete(accountKey(scope));
      for (const room of snapshot.rooms) roomNames.add(accountKey(scope) + '/ocean-anchor:' + room.anchorId);
      snapshots.push(snapshot);
    }
    for (const row of result.names) {
      if (!row || typeof row.anchorId !== 'string' || typeof row.nickname !== 'string' ||
          !row.nickname || row.nickname !== row.nickname.trim() || [...row.nickname].length > 128 ||
          /\p{C}/u.test(row.nickname)) throw invalid();
      const key = accountKey(row) + '/ocean-anchor:' + row.anchorId;
      if (!roomNames.delete(key)) throw invalid();
      nicknames.set(key, row.nickname);
    }
    failed += result.failed;
  }
  for (let at = 0; at < accounts.length; at += batchSize) await batch(accounts.slice(at, at + batchSize));
  return {snapshots, nicknames, failed};
}
