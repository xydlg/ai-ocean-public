import {accountKey, counter, failure} from './collector-protocol.mjs';
import {parseOfficialAnchorIdentity} from './official-live-rooms.mjs';

const pageSize = 128;
const invalid = () => failure(502, '抖音号目录回执与当前授权账户不一致，请重新读取');

function checkedPage(value, accounts, now) {
  if (!value || !Array.isArray(value.rows) || value.total !== accounts.length ||
      !counter(value.pending) || !counter(value.failed) || value.rows.length + value.pending + value.failed !== value.total) throw invalid();
  const remaining = new Set(accounts.map(accountKey));
  const rows = value.rows.map(row => {
    if (!row || typeof row.company !== 'string' || typeof row.accountId !== 'string' || !remaining.delete(accountKey(row)) ||
        !Number.isSafeInteger(row.observedAt) || row.observedAt <= 0 || row.observedAt > now + 60_000 ||
        !Array.isArray(row.identities) || row.identities.length > 1200) throw invalid();
    const handles = new Set();
    const identities = row.identities.map(entry => {
      const {handle, nickname} = entry ?? {};
      if (typeof handle !== 'string' || !parseOfficialAnchorIdentity('aweme:' + handle) || handles.has(handle) ||
          (nickname !== null && (typeof nickname !== 'string' || !nickname || nickname.trim() !== nickname ||
            [...nickname].length > 128 || /\p{C}/u.test(nickname)))) throw invalid();
      handles.add(handle);
      return {handle, nickname};
    });
    return {company: row.company, accountId: row.accountId, observedAt: row.observedAt, identities};
  });
  return {rows, pending: value.pending, failed: value.failed, total: value.total};
}

// Keep large advertiser directories separate from report replay and split unusually large responses.
export async function readAwemeDirectory(accounts, {request, clock, signal}) {
  const directory = {rows: [], pending: 0, failed: 0, total: accounts.length};
  async function read(batch) {
    signal.throwIfAborted();
    let reply;
    try { reply = await request(batch, signal); }
    catch (error) {
      if (error.status !== 413 || batch.length < 2) throw error;
      const middle = Math.ceil(batch.length / 2);
      await read(batch.slice(0, middle));
      await read(batch.slice(middle));
      return;
    }
    const result = checkedPage(reply, batch, clock());
    directory.rows.push(...result.rows);
    directory.pending += result.pending;
    directory.failed += result.failed;
  }
  for (let i = 0; i < accounts.length; i += pageSize) await read(accounts.slice(i, i + pageSize));
  return directory;
}
