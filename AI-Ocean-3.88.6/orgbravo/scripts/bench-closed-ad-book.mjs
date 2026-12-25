// node scripts/bench-closed-ad-book.mjs [baseline-checkout]
import assert from 'node:assert/strict';
import {copyFileSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';

const database = 'closed-ad-book.sqlite3';
const candidate = fileURLToPath(new URL('../', import.meta.url));
const roots = process.argv[2] ? [resolve(process.argv[2]), candidate] : [candidate];
const versions = await Promise.all(roots.map(async root => ({root,
  open: (await import(pathToFileURL(join(root, 'src/simple/closed-ad-book.mjs')))).createClosedAdBook,
  openCenter: (await import(pathToFileURL(join(root, 'src/simple/closed-ad-center.mjs')))).createClosedAdCenter})));
const target = {company: 'orgbravo', accountId: '1000000000000000001', edition: 'marketing'};
const session = {...target, anchorId: 'fixture-anchor', sessionId: 'fixture-session'};
const options = {checkAllowed: () => true};
const clock = () => 20_000;
const rounds = 7;
const workloads = [
  {name: 'typical', production: 320, cleanedTests: 12, failedTests: 12, peers: 36, reads: 120},
  {name: 'long-history', production: 120_000, cleanedTests: 24, failedTests: 60, peers: 18_000, reads: 15},
  {name: 'failed-history', production: 0, cleanedTests: 12, failedTests: 80_000, peers: 0, reads: 12},
  {name: 'dense-exclusions', production: 0, cleanedTests: 12_000, failedTests: 0, peers: 0, reads: 12},
];

function seed(directory, open, shape) {
  open({directory}).close();
  const db = new DatabaseSync(join(directory, database));
  const addOperation = db.prepare(`INSERT INTO closed_ad_operations
    (request_id,anchor_id,company,account_id,edition,template_id,template_revision,purpose,
     origin_session_id,source_ids,created_at,verified_at,cleanup_requested_at,cleaned_at,frozen_session_id)
    VALUES (?,?,?,?,?,'fixture-template','1',?,?,'[]',1,?,?,?,?)`);
  const addLayer = db.prepare(`INSERT INTO closed_ad_layers
    (operation_seq,layer,create_status,object_id,read_status,read_at,budget_fen,frozen_read_at,frozen_budget_fen,
     delete_status,deleted_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const exclusions = {projectIds: [], promotionIds: [], blocked: false};
  let operations = 0;
  function add(scope, purpose, state, frozen = null) {
    const seq = ++operations;
    const cleaned = state === 'cleaned', verified = state === 'verified', known = cleaned || verified;
    addOperation.run('seed-' + seq, session.anchorId, scope.company, scope.accountId, scope.edition, purpose,
      frozen, verified ? 1 : null, cleaned ? 2 : null, cleaned ? 2 : null, frozen);
    for (const [layer, code] of [['project', 1], ['promotion', 2]]) {
      const id = known ? String(800_000_000 + seq * 10 + code) : null;
      addLayer.run(seq, layer, known ? 'received' : layer === 'project' ? 'failed' : 'ready', id,
        verified ? 'disabled' : cleaned ? 'absent' : null, known ? 1 : null, verified ? 1_234 : null,
        frozen ? 1 : null, frozen ? 1_234 : null, cleaned ? 'verified' : 'ready', cleaned ? 2 : null);
      if (cleaned) exclusions[layer + 'Ids'].push(id);
    }
    return 'seed-' + seq;
  }
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    const frozenRequestId = add(target, 'production', 'verified', session.sessionId);
    for (let i = 0; i < shape.production; i++) add(target, 'production', 'verified', 'history-' + (i % 50));
    for (let i = 0; i < shape.cleanedTests; i++) add(target, 'test', 'cleaned');
    for (let i = 0; i < shape.failedTests; i++) add(target, 'test', 'failed');
    for (let i = 0; i < shape.peers; i++) {
      add({...target, accountId: '20000000000000000' + String(10 + i % 20)}, 'production', 'verified', session.sessionId);
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
    return {exclusions, frozenRequestId, operations, bytes: statSync(join(directory, database)).size};
  } finally {
    db.close();
  }
}

function simulatedPlatform() {
  let id = 9_000_000_000;
  const objects = new Map();
  return {
    prepare: intent => ({...intent, status: 'ready', closedOnCreate: true, readById: true, deleteById: true,
      reconcileByKey: true, layers: ['project', 'promotion'], sourceIds: []}),
    reconcileCreate: () => assert.fail('Benchmark unexpectedly reached receipt reconciliation'),
    async createLayer(request, {checkAllowed}) {
      assert.equal(request.enabled, false);
      assert.equal(await checkAllowed(), true);
      const key = String(++id);
      objects.set(key, request.parentId);
      return {...request, id: key, source: 'create_response', status: 'created'};
    },
    readLayer: request => ({...request, source: 'readback', status: objects.has(request.id) ? 'present' : 'absent',
      observedAt: clock(), complete: true, enabled: false, budgetFen: 1_234, childrenComplete: true,
      childIds: [...objects].filter(([, parent]) => parent === request.id).map(([key]) => key)}),
    async deleteLayer(request, {checkAllowed}) {
      assert.equal(await checkAllowed(), true);
      if (request.layer === 'project') {
        assert.equal(request.requireEmptyChildren, true);
        assert.equal([...objects.values()].includes(request.id), false);
      }
      assert.equal(objects.delete(request.id), true);
      return {...request, source: 'delete_response', status: 'accepted'};
    },
  };
}

const median = samples => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
function measureReads(sample, reads) {
  const {book, times} = sample;
  for (const [label, query] of [['testExclusions', () => book.testExclusions(target)],
    ['frozenForSession', () => book.frozenForSession(session)], ['takeoverEvidence', sample.evidence]]) {
    const start = performance.now();
    for (let i = 0; i < reads; i++) query();
    times[label].push((performance.now() - start) / reads);
  }
}

async function measureWrites(sample) {
  const {book, times} = sample;
  for (let i = 0; i < 3; i++) {
    const operation = {...session, purpose: 'test', templateId: 'fixture-template', templateRevision: 1,
      requestId: 'new-' + sample.creates++};
    const creating = performance.now();
    const created = await book.create(operation, options);
    times.create.push(performance.now() - creating);
    assert.equal(created.status, 'verified');
    const cleaning = performance.now();
    const cleaned = await book.cleanup(operation, options);
    times.cleanup.push(performance.now() - cleaning);
    assert.equal(cleaned.status, 'cleaned');
  }
}

for (const shape of workloads) {
  const fixtureDirectory = mkdtempSync(join(tmpdir(), 'closed-ad-book-fixture-'));
  const samples = [];
  try {
    const {operations, bytes, exclusions, frozenRequestId} = seed(fixtureDirectory, versions[0].open, shape);
    let initialProof, initialEvidence;
    for (const {root, open, openCenter} of versions) {
      const directory = mkdtempSync(join(tmpdir(), 'closed-ad-book-bench-'));
      const sample = {root, directory, creates: 0, times: {testExclusions: [], frozenForSession: [], takeoverEvidence: [], create: [], cleanup: []}};
      samples.push(sample);
      copyFileSync(join(fixtureDirectory, database), join(directory, database));
      const opening = performance.now();
      sample.book = open({directory, platform: simulatedPlatform(), clock});
      sample.firstOpenMs = performance.now() - opening;
      sample.center = openCenter({directory, platform: {}, clock, signal: new AbortController().signal});
      sample.evidence = () => sample.center.takeoverEvidence(session.anchorId, session.sessionId, [target]);
      const cold = performance.now();
      const evidence = sample.evidence();
      sample.firstEvidenceMs = performance.now() - cold;
      assert.deepEqual(evidence.map(row => row.requestId), [frozenRequestId]);
      initialEvidence ??= evidence;
      assert.deepEqual(evidence, initialEvidence);
      assert.deepEqual(sample.book.testExclusions(target), exclusions);
      const frozen = sample.book.frozenForSession(session);
      assert.deepEqual(frozen.map(row => row.requestId), [frozenRequestId]);
      assert.deepEqual(frozen[0].layers.map(layer => [layer.layer, layer.verifiedAt, layer.budgetFen]),
        [['project', 1, 1_234], ['promotion', 1, 1_234]]);
      initialProof ??= frozen;
      assert.deepEqual(frozen, initialProof);
    }
    for (let round = 0; round < rounds; round++) {
      for (let offset = 0; offset < samples.length; offset++) {
        measureReads(samples[(round + offset) % samples.length], shape.reads);
      }
    }
    for (let round = 0; round < rounds; round++) {
      for (let offset = 0; offset < samples.length; offset++) {
        await measureWrites(samples[(round + offset) % samples.length]);
      }
    }
    console.log(JSON.stringify({fixture: shape.name, operations, bytes, excludedIds: shape.cleanedTests * 2,
      readsPerRound: shape.reads, rounds, results: samples.map(({root, firstOpenMs, firstEvidenceMs, times}) => ({root,
        firstOpenMs: +firstOpenMs.toFixed(3), firstEvidenceMs: +firstEvidenceMs.toFixed(3), p50Ms: Object.fromEntries(Object.entries(times)
          .map(([key, values]) => [key, +median(values).toFixed(5)]))}))}));
  } finally {
    for (const {book, center, directory} of samples) {
      await center?.close();
      book?.close();
      rmSync(directory, {recursive: true, force: true});
    }
    rmSync(fixtureDirectory, {recursive: true, force: true});
  }
}
