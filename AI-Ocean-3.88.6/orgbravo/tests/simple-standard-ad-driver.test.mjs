import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdCenter} from '../src/simple/closed-ad-center.mjs';

const scope = {company: 'orgalpha', accountId: '900719925474099333', edition: 'standard'};
const anchor = {id: 'offline-anchor', revision: 1, ...scope};
const sessionId = 'offline-session';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'simple-standard-ad-'));
  const moduleDir = join(dir, 'closed-ad-drivers');
  await mkdir(moduleDir, {mode: 0o700});
  const filename = join(moduleDir, scope.company + '-' + scope.accountId + '-standard.mjs');
  const saved = join(dir, 'offline-platform-ids');
  const source = `
    import {appendFile, readFile} from 'node:fs/promises';
    const scope = ${JSON.stringify(scope)};
    const saved = ${JSON.stringify(saved)};
    export async function run(request, {checkAllowed}) {
      if (request.action === 'catalog') return {capabilities: {...scope, canCreate: true, readById: true,
        deleteById: false, closedOnCreate: true, evidence: 'offline-platform', verifiedAt: '2020-01-01',
        expiresAt: '2099-01-01'}, templates: [{...scope, id: 'one', name: '离线模板', ready: true,
        revision: 'rev', budgetFen: 2200, bidFen: 700, materialCount: 2}]};
      if (request.action === 'prepare') return {...request, status: 'ready', layers: ['project'], sourceIds: [],
        closedOnCreate: true, readById: true, deleteById: false, reconcileByKey: true};
      if (request.action === 'createLayer') {
        if (!await checkAllowed()) return {...request, status: 'not_sent', source: 'create_response'};
        const history = await readFile(saved, 'utf8').catch(() => '');
        const id = String(900719925474099300n + BigInt(history.trim().length));
        await appendFile(saved, JSON.stringify({key: request.requestKey, id}) + '\\n');
        return {...request, id, status:'created', source:'create_response'};
      }
      if (request.action === 'readLayer') {
        const history = await readFile(saved, 'utf8');
        const exists = history.trim().split('\\n').map(line => JSON.parse(line)).some(row => row.id === request.id);
        return {...request, source: 'readback', enabled: false, complete: true, budgetFen: 2200, observedAt: Date.now(),
          status: exists ? 'present' : 'absent'};
      }
      throw new Error('unexpected method');
    }`;
  await writeFile(filename, source, {mode: 0o600});
  const config = {version: 1, mode: 'execute', accounts: [{...scope, verifiedDriver: {sha256: hash('sha256', source)}}]};
  const configure = () => writeFile(join(dir, 'closed-ad-platform.json'), JSON.stringify(config), {mode: 0o600});
  await configure();
  t.after(() => rm(dir, {recursive: true, force: true}));
  const center = createClosedAdCenter({directory: dir, clock: Date.now, signal: new AbortController().signal,
    checkAccess: () => true, requireScope: () => ({activeSession: {id: sessionId}})});
  t.after(() => center.close());
  return {center, filename, saved, config, configure};
}

test('私有智擎驱动经真实子进程按当前户读模板、闭态创建、独立回读，禁用或摘要变化立即阻止派发', async t => {
  const {center, filename, saved, config, configure} = await fixture(t);
  const grant = await center.autonomousCatalog(anchor, {});
  assert.equal(grant.capabilities.canCreate, true);
  assert.equal(grant.capabilities.canDelete, false);
  assert.equal(grant.templates[0].budgetFen, 2200);
  const request = {...anchor, sessionId, templateId: 'one', templateRevision: 'rev', evidenceKey: 'first-data'};
  const created = await center.createAutonomous(request, {});
  assert.equal(created.status, 'verified');
  assert.equal(created.frozenSessionId, sessionId);
  assert.equal(created.layers.length, 1);
  assert.equal(created.budgetFen, 2200);
  assert.equal((await center.createAutonomous(request, {})).requestId, created.requestId);
  assert.equal((await readFile(saved, 'utf8')).trim().split('\n').length, 1);
  config.mode = 'read';
  await configure();
  assert.equal((await center.autonomousCatalog(anchor, {})).capabilities.canCreate, false);
  await assert.rejects(center.createAutonomous({...request, evidenceKey: 'second-data'}, {}), {status: 403});
  config.mode = 'execute';
  await configure();
  await writeFile(filename, 'throw new Error("unapproved")');
  assert.equal((await center.autonomousCatalog(anchor, {})).capabilities.canCreate, false);
  assert.equal((await center.autonomousCatalog({...anchor, company:'orgbravo'}, {})).capabilities.canCreate, false);
  assert.equal((await readFile(saved, 'utf8')).trim().split('\n').length, 1);
});
