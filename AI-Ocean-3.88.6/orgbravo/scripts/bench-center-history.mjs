// Run against a separate source tree by passing its directory as the first argument.
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + '/') : new URL('../', import.meta.url);
const {createAnchorLedger} = await import(new URL('src/simple/anchor-ledger.mjs', root));
const {serveSimple} = await import(new URL('src/simple/server.mjs', root));
const directory = await mkdtemp(join(tmpdir(), 'center-history-bench-'));
const accounts = Array.from({length: 24}, (_, i) => ({company: 'orgbravo', accountId: String(100000000 + i)}));
const ids = [];
const start = Date.UTC(2026, 10, 1);
let now = start, app, ledger, historyOrderReads = 0;
try {
  ledger = createAnchorLedger({directory, clock: () => now});
  for (const [i, account] of accounts.entries()) {
    now = start;
    let row = ledger.save({name: '主播' + i, accounts: [account]});
    now += 7 * 86_400_000;
    for (let j = 0; j < 5; j++) {
      const at = start + (j + 1) * 86_400_000;
      row = ledger.recordEndedSession({id: row.id, revision: row.revision, platformSessionId: 'session-' + i + '-' + j,
        startedAt: at, endedAt: at + 3_600_000});
    }
    ids.push(row.id);
  }
  ledger.close();
  ledger = null;
  const ai = {status: async () => ({connected: false}), close() {}};
  const unexpectedCapture = () => { throw new Error('远端夹具意外触发本机采集'); };
  const sources = {captureApi: unexpectedCapture, captureBrowser: unexpectedCapture, listAccounts: async () => ({accounts, errors: {}}), close() {}};
  const orders = {start() {}, close() {}, state(name, session) {
    if (session?.endedAt != null) historyOrderReads++;
    return {status: 'ready', count: 2};
  }};
  app = await serveSimple({directory, port: 0, clock: () => now, ai, sources, orders,
    bridgeFactory: () => ({setAccounts() {}, state: () => ({mode: 'remote'}), close() {}})});
  const base = app.url + '/api/state?view=center';
  async function measure(...urls) {
    const samples = [];
    let bytes, historyRows, firstTag, compactSupported;
    for (let i = -10; i < 60; i++) {
      if (i === 0) historyOrderReads = 0;
      const before = performance.now();
      bytes = historyRows = 0;
      for (const url of urls) {
        const response = await fetch(url);
        assert.equal(response.status, 200);
        const payload = await response.text();
        const state = JSON.parse(payload);
        if (Array.isArray(state.anchors)) {
          assert.equal(state.anchors.length, accounts.length);
          historyRows += state.anchors.reduce((n, row) => n + row.history.length, 0);
          compactSupported = state.anchors.every(row => row.historyDeferred === true);
          firstTag = response.headers.get('etag');
        } else if (state.anchor) {
          assert.equal(state.anchor.id, ids[0]);
          historyRows += state.anchor.history.length;
        } else {
          assert.equal(state.sessions.length, 5);
          historyRows += state.sessions.length;
        }
        bytes += Buffer.byteLength(payload);
      }
      if (i >= 0) samples.push(performance.now() - before);
    }
    const calls = historyOrderReads / samples.length;
    if (firstTag) {
      const unchanged = await fetch(urls[0], {headers: {'if-none-match': firstTag}});
      assert.equal(unchanged.status, 304);
    }
    samples.sort((a, b) => a - b);
    return {requests: urls.length, p50Ms: +samples[29].toFixed(3), p95Ms: +samples[56].toFixed(3), bytes, historyRows,
      historyOrderReads: calls, ...(compactSupported !== undefined && {compactSupported})};
  }
  const full = await measure(base);
  const summaryUrl = base + '&history=visible';
  const firstHistoryUrl = app.url + '/api/history?' + new URLSearchParams({id: ids[0]});
  const detailUrl = app.url + '/api/detail?' + new URLSearchParams({id: ids[0], history: 'visible'});
  const collapsed = await measure(summaryUrl);
  const anchorDetail = await measure(detailUrl);
  const firstHistory = await measure(firstHistoryUrl);
  const expanded = collapsed.compactSupported ? await measure(summaryUrl, firstHistoryUrl) : full;
  const openingFromCollapsed = await (collapsed.compactSupported ?
    measure(summaryUrl, detailUrl, firstHistoryUrl) : measure(base, detailUrl));
  assert.equal(full.historyRows, 120);
  if (collapsed.compactSupported) {
    assert.equal(collapsed.historyOrderReads, 0);
    assert.equal(expanded.historyOrderReads, 5);
  }
  console.log(JSON.stringify({node: process.version, anchors: accounts.length, warmup: 10, measured: 60, full, collapsed,
    anchorDetail, firstHistory, expanded, openingFromCollapsed}));
} finally {
  try { await app?.close(); ledger?.close(); } finally { await rm(directory, {force: true, recursive: true}); }
}
