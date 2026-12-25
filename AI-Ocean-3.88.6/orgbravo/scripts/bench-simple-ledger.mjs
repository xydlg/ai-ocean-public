// node scripts/bench-simple-ledger.mjs [baseline-checkout [candidate-checkout]]
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {Agent, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';

const database = 'anchor-ledger.sqlite3';
const minute = 60_000, dayMs = 1_440 * minute;
const first = Date.parse('2026-10-27T08:00:00+08:00');
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const editions = ['standard', 'marketing'];
const rounds = 3, polls = 9;
const workloads = [
  {name: 'multi-anchor', anchors: 12, accountsPerAnchor: 2, endedDays: 8, liveDays: 1, samplesPerDay: 120},
  {name: 'month-spanning', anchors: 1, accountsPerAnchor: 24, endedDays: 7, liveDays: 34, samplesPerDay: 240},
];
const atDay = index => first + index * dayMs;
const spent = (seq, sample, edition) => (seq + Number(edition === 'marketing')) * (50 + sample);
const accountKey = ({company, accountId}) => company + '/' + accountId;

async function load(root) {
  const {createAnchorLedger} = await import(pathToFileURL(join(root, 'src/simple/anchor-ledger.mjs')));
  const {serveSimple} = await import(pathToFileURL(join(root, 'src/simple/server.mjs')));
  return {root, createAnchorLedger, serveSimple};
}

function seed(directory, {createAnchorLedger}, shape) {
  createAnchorLedger({directory, includeAttribution: false}).close();
  const db = new DatabaseSync(join(directory, database));
  const {anchors, accountsPerAnchor, endedDays, liveDays, samplesPerDay} = shape;
  const days = endedDays + liveDays, accounts = [];
  const last = atDay(days - 1) + (samplesPerDay - 1) * minute, asOf = last + 1;
  const addAnchor = db.prepare('INSERT INTO anchors(id,name,revision) VALUES(?,?,?)');
  const addBinding = db.prepare('INSERT INTO anchor_bindings VALUES(?,?,?,?,?,NULL,0)');
  const addSession = db.prepare(`INSERT INTO anchor_sessions
    (id,anchor_id,started_at,ended_at,start_revision,end_revision,opening_projects,order_anchor_name)
    VALUES(?,?,?,?,?,?,'[]',?)`);
  const link = db.prepare('INSERT INTO anchor_session_bindings VALUES(?,?)');
  const point = db.prepare(`INSERT INTO anchor_points(binding_id,edition,kind,at,stat_date,read_from,read_to,
    spend_fen,rows,complete,dimension,spend_step) VALUES(?,?,?,?,?,?,?,?,?,1,?,?)`);
  let points = 0;
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    for (let host = 1; host <= anchors; host++) {
      const id = 'anchor-' + host, name = '合成主播 ' + host;
      const bindings = [];
      addAnchor.run(id, name, 2 * endedDays + 2);
      for (let i = 0; i < accountsPerAnchor; i++) {
        const seq = accounts.length + 1;
        const company = seq % 2 ? 'orgalpha' : 'orgbravo', accountId = String(1_000 + seq);
        accounts.push({company, accountId, name: '合成账户 ' + seq, seq});
        bindings.push(seq);
        addBinding.run(seq, id, company, accountId, first - minute);
      }
      for (let d = 0; d <= endedDays; d++) {
        const sessionId = id + '-' + d, endedAt = d < endedDays ? atDay(d) + samplesPerDay * minute : null;
        addSession.run(sessionId, id, atDay(d), endedAt, 2 * d + 1, endedAt === null ? null : 2 * d + 2, name);
        for (const seq of bindings) link.run(sessionId, seq);
      }
      for (let d = 0; d < days; d++) {
        const start = atDay(d), date = calendar.format(start);
        for (const seq of bindings) {
          for (const edition of editions) {
            const adId = String(90_000 + seq);
            for (let sample = 0; sample < samplesPerDay; sample++) {
              const at = start + sample * minute, spend = spent(seq, sample, edition);
              point.run(seq, edition, 'api-daily', at, date, at, at, spend, null, null, Number(sample > 0));
              points++;
              if (sample % 5 !== 0) continue;
              // A concurrent browser lane contributes periodic project counters.
              point.run(seq, edition, 'browser', at, date, at, at, spend,
                JSON.stringify([[adId, null, spend, null]]), null, Number(sample > 0));
              points++;
            }
          }
        }
      }
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  const id = 'anchor-' + anchors;
  const liveSamples = Math.min(liveDays, 31) * (samplesPerDay - 1);
  const increments = Array.from({length: anchors}, (_, index) => {
    const bindings = accounts.slice(index * accountsPerAnchor, (index + 1) * accountsPerAnchor);
    return bindings.reduce((sum, {seq}) => sum + 2 * seq + 1, 0);
  });
  return {accounts, asOf, firstToday: atDay(days - 1), expected: increments.map(n => n * liveSamples),
    appended: increments.map(n => n * (liveSamples + 1)), points,
    bytes: statSync(join(directory, database)).size,
    historyPath: '/api/history?id=' + id + '&before=' + id + '-' + (endedDays - 5),
    sessionPath: '/api/session?id=' + id + '&sessionId=' + id + '-1'};
}

function apiFrame(account, at, sample, adjustment = 0) {
  return {...account, source: 'oceanengine-api', statDate: calendar.format(at), sampledAt: at, completedAt: at,
    editionReports: Object.fromEntries(editions.map(edition => [edition, {status: 'ok',
      totals: {spendFen: spent(account.seq, sample, edition) + adjustment}}]))};
}

function read(url, path, agent) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, url), {agent}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => {
        try {
          assert.equal(res.statusCode, 200, path);
          const {csrf, ...body} = JSON.parse(Buffer.concat(chunks).toString());
          resolve(body);
        } catch (error) { reject(error); }
      });
    });
    req.once('error', reject);
    req.setTimeout(20_000, () => req.destroy(new Error(path + ' 读取超时')));
    req.end();
  });
}

async function sample(tree, fixtureFile, shape, fixture, times, digest) {
  const directory = mkdtempSync(join(tmpdir(), 'simple-ledger-bench-'));
  const agent = new Agent({keepAlive: true});
  let app, submit, now = fixture.asOf;
  const allowed = new Set(fixture.accounts.map(accountKey));
  const offlineBrowser = async () => { throw new Error('合成数据仅回放账户日报'); };
  const get = path => read(app.url, path, agent);
  const homepage = () => get('/api/state?view=center');
  const history = () => get(fixture.historyPath);
  async function measure(label, work) {
    const start = performance.now();
    const value = await work();
    (times[label] ??= []).push(performance.now() - start);
    return value;
  }
  async function open() {
    app = await tree.serveSimple({directory, port: 0, clock: () => now,
      sources: {listAccounts: async () => ({accounts: fixture.accounts, errors: {}}),
        checkAccess: async account => allowed.has(accountKey(account)), captureApi: offlineBrowser, captureBrowser: offlineBrowser, close() {}},
      ai: {status: async () => ({connected: false}), close() {}},
      preferences: {read: () => ({}), close() {}}, closedAdPlatform: {},
      bridgeFactory({onFrame}) { submit = onFrame; return {setAccounts() {}, state: () => ({mode: 'fixture'}), close() {}}; }});
    await setImmediate();
    await get('/api/health');
  }
  try {
    copyFileSync(fixtureFile, join(directory, database));
    await open();
    const page = await measure('historyCold', history);
    assert.equal(page.sessions.length, shape.endedDays - 5);
    digest(page);
    for (let i = 0; i < polls; i++) digest(await measure('historyWarm', history));
    const detail = await measure('sessionDetail', () => get(fixture.sessionPath));
    assert.equal(detail.session.accounts.length, shape.accountsPerAnchor);
    digest(detail);
    await app.close();
    await open();
    const state = await measure('homeCold', homepage);
    assert.equal(state.accounts.length, fixture.accounts.length);
    assert.deepEqual(state.anchors.map(anchor => anchor.metrics.sessionSpendFen), fixture.expected);
    digest(state);
    for (let i = 0; i < polls; i++) {
      now += 250;
      digest(await measure('homeWarm', homepage));
    }
    now = fixture.firstToday + shape.samplesPerDay * minute;
    for (const account of fixture.accounts) {
      const frame = apiFrame(account, now, shape.samplesPerDay);
      await measure('appendApiFrame', () => submit(frame));
    }
    const appended = await measure('homeAfterAppend', homepage);
    assert.deepEqual(appended.anchors.map(anchor => anchor.metrics.sessionSpendFen), fixture.appended);
    digest(appended);
    const account = fixture.accounts[0];
    const old = apiFrame(account, fixture.firstToday + 15 * minute, 15, 1);
    await measure('lateApiConflict', () => submit(old));
    const revised = await measure('homeAfterConflict', homepage);
    const removed = (2 * account.seq + 1) * (shape.samplesPerDay - 14);
    assert.equal(revised.anchors[0].metrics.sessionSpendFen, fixture.appended[0] - removed);
    digest(revised);
  } finally {
    agent.destroy();
    try { await app?.close(); }
    finally { rmSync(directory, {recursive: true, force: true}); }
  }
}

const stats = times => Object.fromEntries(Object.entries(times).map(([key, values]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const q = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
  return [key, {samples: sorted.length, p50Ms: q(0.5), p95Ms: q(0.95)}];
}));

assert.ok(process.argv.length <= 4, 'node scripts/bench-simple-ledger.mjs [baseline-checkout [candidate-checkout]]');
const candidate = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL('../', import.meta.url));
const roots = process.argv[2] ? [resolve(process.argv[2]), candidate] : [candidate];
const trees = await Promise.all(roots.map(load));
const results = [];
for (const shape of workloads) {
  const directory = mkdtempSync(join(tmpdir(), 'simple-ledger-fixture-'));
  try {
    const fixture = seed(directory, trees[0], shape);
    const totals = trees.map(() => ({}));
    let expectedHash;
    for (let i = 0; i < rounds; i++) {
      const order = i % 2 ? trees.map((_, j) => j).reverse() : trees.map((_, j) => j);
      for (const j of order) {
        const hash = createHash('sha256');
        await sample(trees[j], join(directory, database), shape, fixture, totals[j], value => {
          // The integrated app adds a per-process marker for the displayed frame.
          hash.update(JSON.stringify(value, (key, field) => key === 'dataVersion' ? undefined : field));
        });
        const sha256 = hash.digest('hex');
        expectedHash ??= sha256;
        assert.equal(sha256, expectedHash, shape.name + ' HTTP payloads differ');
      }
    }
    results.push({shape, points: fixture.points, fixtureBytes: fixture.bytes, sha256: expectedHash,
      revisions: trees.map(({root}, i) => ({root, timings: stats(totals[i])}))});
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}
console.log(JSON.stringify({node: process.version, rounds, polls, results}, null, 2));
