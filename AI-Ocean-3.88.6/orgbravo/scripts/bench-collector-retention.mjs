import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const root = resolve(process.argv[2] ?? '.');
const {openCollectorStore} = await import(pathToFileURL(join(root, 'src/simple/collector-store.mjs')));
const minute = 60_000, retentionMs = 7 * 24 * 60 * minute;
const now = Date.UTC(2026, 0, 8), maxBytes = 512 * 1024 * 1024;
const statDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
function frame({company, accountId}, at) {
  return {company, accountId, source: 'oceanengine-api', sampledAt: at, completedAt: at,
    statDate: statDay.format(at), editionReports: {}};
}

for (const [accounts, depth] of [[1, 60], [24, 10080]]) {
  const directory = mkdtempSync(join(tmpdir(), 'collector-retention-'));
  const store = openCollectorStore(directory, {retentionMs, maxBytes});
  try {
    store.replace('fixture', {storeId: store.storeId, revision: 0, accounts: Array.from({length: accounts},
      (_, i) => ({company: 'orgalpha', accountId: String(i + 1)}))});
    const bindings = store.list();
    // Seed through the actual schema and size triggers outside the timed path.
    const db = new DatabaseSync(join(directory, 'collector.sqlite3'));
    try {
      const add = db.prepare('INSERT INTO frames(bindingId,sequence,storedAt,bytes,payload) VALUES(?,?,?,?,?)');
      db.exec('BEGIN');
      for (let seq = 1; seq <= depth; seq++) {
        const at = now - (depth - seq) * minute;
        for (const b of bindings) {
          const json = JSON.stringify(frame(b, at));
          add.run(b.bindingId, seq, at, Buffer.byteLength(json), json);
        }
      }
      db.prepare("UPDATE bindings SET latestSequence=?,lastSampleAt=?,access='authorized'").run(depth, now);
      db.exec('COMMIT');
    } finally { db.close(); }
    const [binding] = bindings;
    for (const steadyExpiry of [false, true]) {
      const times = [];
      for (let round = 1; round <= 21; round++) {
        const at = now + (steadyExpiry ? round * minute : 0);
        const value = frame(binding, at);
        const start = performance.now();
        store.save(binding, value, at);
        if (round > 2) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      const expectedPrefix = Math.max(0, depth + (steadyExpiry ? 21 : 0) - retentionMs / minute);
      for (const b of bindings) assert.equal(store.get(b.bindingId).prunedThrough, expectedPrefix);
      const expectedSeq = depth + (steadyExpiry ? 42 : 21);
      assert.equal(store.get(binding.bindingId).latestSequence, expectedSeq);
      assert.equal(store.page(binding.bindingId, expectedSeq - 1)[0].sequence, expectedSeq);
      console.log(JSON.stringify({accounts, depth, steadyExpiry, samples: times.length, p50Ms: +times[9].toFixed(4)}));
    }
    const started = performance.now();
    store.expire(now + retentionMs + 22 * minute);
    const expiredInMs = performance.now() - started;
    for (const b of bindings) assert.equal(store.get(b.bindingId).prunedThrough, store.get(b.bindingId).latestSequence);
    console.log(JSON.stringify({accounts, depth, expireAllMs: +expiredInMs.toFixed(2)}));
  } finally {
    try { store.close(); } finally { rmSync(directory, {recursive: true, force: true}); }
  }
}
