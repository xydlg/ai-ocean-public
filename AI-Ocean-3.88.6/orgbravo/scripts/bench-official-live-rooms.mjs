// node scripts/bench-official-live-rooms.mjs [baseline-checkout]
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [baseline, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('最多传入一个优化前源码目录');
const warmup = 5, measured = 21;
const boundAt = Date.parse('2026-12-09T15:00:00+08:00');
const now = boundAt + 20 * 60_000;

async function load(root) {
  const source = root ? pathToFileURL(resolve(root) + '/') : new URL('../', import.meta.url);
  const [{createAnchorLedger}, {serveSimple}, {validateOfficialLiveSnapshot}] = await Promise.all([
    import(new URL('src/simple/anchor-ledger.mjs', source)),
    import(new URL('src/simple/server.mjs', source)),
    import(new URL('src/simple/official-live-rooms.mjs', source)),
  ]);
  return {createAnchorLedger, serveSimple, validateOfficialLiveSnapshot};
}

function fixture(anchorCount, accountsPerAnchor, rowsPerAccount) {
  const anchors = [], snapshots = [];
  for (let i = 0; i < anchorCount; i++) {
    const identities = Array.from({length: rowsPerAccount}, (_, j) => ({
      handle: `bench_actor_${i}_${j}`, anchorId: String(746_000_000 + i * rowsPerAccount + j)}));
    const rooms = identities.map(({handle, anchorId}, j) => ({handle, anchorId, state: 'END',
      roomId: String(748_000_000 + i * rowsPerAccount + j), startedAt: boundAt + 3000, endedAt: now - 7 * 60_000}));
    const accounts = Array.from({length: accountsPerAnchor}, (_, j) => ({
      company: j % 2 ? 'orgalpha' : 'orgbravo', accountId: String(100_000_000 + i * accountsPerAnchor + j)}));
    anchors.push({name: '离线主播 ' + i, platformAnchorId: 'aweme:' + identities[0].handle, accounts});
    for (const account of accounts) snapshots.push({version: 1, ...account, observedAt: now, status: 'ok',
      identities: [...identities].reverse(), rooms: [...rooms].reverse()});
  }
  return {anchors, snapshots, accounts: anchors.flatMap(anchor => anchor.accounts)};
}

async function open({createAnchorLedger, serveSimple, validateOfficialLiveSnapshot}, {anchors, accounts, snapshots}) {
  const directory = await mkdtemp(join(tmpdir(), 'oe-official-room-bench-'));
  let ledger, app, deliver, at = boundAt, localCaptures = 0;
  async function close() {
    try { await app?.close(); ledger?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  }
  const unexpected = () => { localCaptures++; throw new Error('官方场次基准不运行本机采集'); };
  const sources = {listAccounts: async () => ({accounts, errors: {}}), checkAccess: async () => true,
    captureApi: unexpected, captureBrowser: unexpected, close() {}};
  function accept(snapshot) {
    at = snapshot.observedAt;
    const checked = validateOfficialLiveSnapshot(snapshot, snapshot);
    assert(checked);
    deliver(snapshot, checked);
  }
  try {
    ledger = createAnchorLedger({directory, clock: () => at});
    for (const anchor of anchors) ledger.save(anchor);
    ledger.close();
    ledger = null;
    at = now;
    app = await serveSimple({directory, port: 0, clock: () => at, sources, closedAdPlatform: {},
      preferences: {read: () => ({}), close() {}}, ai: {status: async () => ({connected: false}), close() {}},
      bridgeFactory: ({onLiveRooms}) => {
        deliver = onLiveRooms;
        return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
      }});
    const url = app.url + '/api/state?view=center&history=visible';
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).accounts.length, accounts.length);
    for (const snapshot of snapshots) accept(snapshot);
    return {url, close, accept, verifyNoCaptures() { assert.equal(localCaptures, 0); }};
  } catch (error) {
    await close();
    throw error;
  }
}

function stats(samples) {
  samples.sort((a, b) => a - b);
  return {p50Ms: +samples[Math.floor(samples.length / 2)].toFixed(3),
    p95Ms: +samples[Math.ceil(samples.length * 0.95) - 1].toFixed(3)};
}

function comparisonDigest({csrf, anchors, ...state}) {
  const stable = {...state, anchors: anchors.map(({id, ...row}) => row)};
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

const versions = await Promise.all((baseline ? [baseline, undefined] : [undefined]).map(async (root) => ({
  name: root ? 'before' : 'current', api: await load(root)})));
for (const [anchorCount, accountsPerAnchor, rowsPerAccount] of [[12, 2, 3], [24, 3, 64], [48, 3, 128]]) {
  const data = fixture(anchorCount, accountsPerAnchor, rowsPerAccount);
  const runs = [];
  try {
    for (const {name, api} of versions) runs.push({name, ...await open(api, data), receipt: [], http200: [], http304: []});
    let bytes;
    for (let i = -warmup; i < measured; i++) {
      const index = i + warmup;
      const snapshot = {...data.snapshots[index % data.snapshots.length], observedAt: now + index + 1};
      const ordered = index % 2 ? runs.slice().reverse() : runs;
      let digest;
      for (const run of ordered) {
        let before = performance.now();
        run.accept(snapshot);
        const receipt = performance.now() - before;

        before = performance.now();
        const response = await fetch(run.url);
        const payload = await response.text();
        const state = JSON.parse(payload);
        const http200 = performance.now() - before;
        assert.equal(response.status, 200);
        const tag = response.headers.get('etag');
        assert(tag);
        assert.equal(state.anchors.length, anchorCount);
        assert(state.anchors.every(row => row.liveRoomMonitor.state === 'idle' &&
          row.liveRoomMonitor.candidates.length === rowsPerAccount &&
          row.liveRoomMonitor.candidates.every(candidate => candidate.accounts.length === accountsPerAnchor)));

        before = performance.now();
        const conditional = await fetch(run.url, {headers: {'If-None-Match': tag}});
        const http304 = performance.now() - before;
        assert.equal(conditional.status, 304);

        if (i >= 0) {
          run.receipt.push(receipt);
          run.http200.push(http200);
          run.http304.push(http304);
        }
        if (i === 0 || i === measured - 1) {
          const actual = comparisonDigest(state);
          assert.equal(actual, digest ?? actual);
          digest = actual;
          bytes = Buffer.byteLength(payload);
        }
      }
    }
    for (const run of runs) run.verifyNoCaptures();
    console.log(JSON.stringify({node: process.version, anchorCount, accountsPerAnchor, rowsPerAccount, warmup, measured, bytes,
      results: Object.fromEntries(runs.map(({name, receipt, http200, http304}) => [name,
        {receipt: stats(receipt), http200: stats(http200), http304: stats(http304)}]))}));
  } finally {
    await Promise.all(runs.map(run => run.close()));
  }
}
