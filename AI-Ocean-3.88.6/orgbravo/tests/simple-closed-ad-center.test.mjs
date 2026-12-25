import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {takeoverRequestId} from '../src/simple/anchor-takeover.mjs';
import {createClosedAdCenter} from '../src/simple/closed-ad-center.mjs';

const target = {company: 'orgbravo', accountId: '90000000000000001', edition: 'marketing'};
const scope = {id: 'offline-anchor', revision: 1, ...target};
const intent = {...scope, requestId: 'offline-staging', purpose: 'production', templateId: 'offline', templateRevision: 1};
const layers = ['project', 'promotion'];
const ids = {project: '90000000000000002', promotion: '90000000000000003'};

async function fixture(t, {budgetFen = 500, noSendPromotion = false, learnedSource, checkAccess = () => true,
  activeSession = null, uniqueProduction = false, loseReceipt = false, reconcile} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'closed-ad-center-'));
  const submitted = [], testObjects = new Map(), clock = () => 1000;
  let nextTestId = BigInt(ids.project);
  const capabilities = {...target, available: true, canRead: true, canCreate: true, canDelete: true, canTest: true, layers};
  const platform = {
    capabilities: () => capabilities,
    listTemplates: () => ({capabilities, templates: [{...target, id: intent.templateId, revision: intent.templateRevision,
      ready: true, budgetFen, ...learnedSource}]}),
    prepare: request => ({...request, status: 'ready', closedOnCreate: true, readById: true, deleteById: true,
      reconcileByKey: true, sourceIds: [], layers}),
    async createLayer(request) {
      const reply = {...request, source: 'create_response'};
      if (!await request.checkAllowed()) return {...reply, status: 'not_sent'};
      if (request.layer === 'promotion' && noSendPromotion) {
        noSendPromotion = false;
        return {...reply, status: 'not_sent'};
      }
      submitted.push(request.layer);
      const id = request.purpose === 'test' || uniqueProduction ? String(nextTestId++) : ids[request.layer];
      if (request.purpose === 'test') testObjects.set(id, request.parentId);
      if (loseReceipt) return null;
      return {...reply, id, status: 'created'};
    },
    reconcileCreate: reconcile ?? (() => null),
    readLayer(request) {
      const present = request.purpose !== 'test' || testObjects.has(request.id);
      return {...request, status: present ? 'present' : 'absent', source: 'readback', observedAt: clock(),
        complete: true, enabled: false, budgetFen, childrenComplete: true,
        childIds: [...testObjects].filter(([, parent]) => parent === request.id).map(([id]) => id)};
    },
    async deleteLayer(request) {
      assert.equal(request.purpose, 'test');
      assert.equal(await request.checkAllowed(), true);
      testObjects.delete(request.id);
      return {...request, status: 'accepted', source: 'delete_response'};
    },
  };
  const center = createClosedAdCenter({directory, platform, clock, signal: new AbortController().signal,
    checkAccess, requireScope: () => ({activeSession})});
  t.after(async () => {
    await center.close();
    await rm(directory, {recursive: true, force: true});
  });
  return {center, submitted};
}

test('控制台授权等待期间完成测试回收，同键读取原回执而另一旧键不再提交', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let blockedChecks = 2;
  const {center, submitted} = await fixture(t, {async checkAccess() {
    if (blockedChecks > 0) {
      blockedChecks -= 1;
      if (blockedChecks === 0) entered.resolve();
      await release.promise;
    }
    return true;
  }});
  const original = {...intent, purpose: 'test', requestId: 'test-create-and-clean'};
  const stale = {...original, requestId: 'delayed-other-test'};
  const sameKey = center.command('ad-create', original);
  const otherKey = assert.rejects(center.command('ad-create', stale), {status: 409, message: /同版.*测试.*回收/u});
  const resumed = Promise.all([sameKey, otherKey]);
  let cleaned;
  try {
    await entered.promise;
    assert.equal((await center.command('ad-create', original)).operation.status, 'verified');
    ({operation: cleaned} = await center.command('ad-cleanup', {...scope, requestId: original.requestId}));
    assert.equal(cleaned.status, 'cleaned');
  } finally {
    release.resolve();
    const [replayed] = await resumed;
    assert.deepEqual(replayed.operation, cleaned);
  }
  assert.deepEqual(submitted, layers);
});

test('首个测试请求待验权时，同键重发沿用首次进入控制台时的回收版本', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let firstCheck = true;
  const {center, submitted} = await fixture(t, {async checkAccess() {
    if (firstCheck) {
      firstCheck = false;
      entered.resolve();
      await release.promise;
    }
    return true;
  }});
  const original = {...intent, purpose: 'test', requestId: 'delayed-first-access'};
  const other = {...original, requestId: 'create-and-clean-during-access'};
  const pending = center.command('ad-create', original);
  try {
    await entered.promise;
    assert.deepEqual(center.detail(scope.id, [target]).operations, []);
    assert.equal((await center.command('ad-create', other)).operation.status, 'verified');
    const {operation} = await center.command('ad-cleanup', {...scope, requestId: other.requestId});
    assert.equal(operation.status, 'cleaned');
    await assert.rejects(center.command('ad-create', original), {status: 409, message: /同版.*测试.*回收/u});
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal((await pending).operation.status, 'failed');
  assert.deepEqual(submitted, layers);
});

test('验权拒绝的测试请求释放在途记录，随后获授权可正常登记', async t => {
  let allowed = false;
  const {center, submitted} = await fixture(t, {checkAccess: () => allowed});
  const original = {...intent, purpose: 'test', requestId: 'previously-denied'};
  const other = {...original, requestId: 'confirmed-and-cleaned'};
  await assert.rejects(center.command('ad-create', original), {status: 403});
  assert.deepEqual(center.detail(scope.id, [target]).operations, []);
  allowed = true;
  const {operation: verified} = await center.command('ad-create', other);
  assert.equal(verified.status, 'verified');
  const {operation: cleaned} = await center.command('ad-cleanup', {...scope, requestId: other.requestId});
  assert.equal(cleaned.status, 'cleaned');
  const {operation: retried} = await center.command('ad-create', original);
  assert.equal(retried.status, 'verified');
  assert.notEqual(retried.projectId, verified.projectId);
  assert.deepEqual(submitted, [...layers, ...layers]);
});

test('已学习模板将来源带回同户详情，即使连接能创建也不能授权备单', async t => {
  const learnedSource = {sourceProjectId: ids.project, sourcePromotionId: ids.promotion, sourceName: '离线来源'};
  const {center, submitted} = await fixture(t, {learnedSource});
  const {templates: [row]} = await center.command('ad-templates', scope);
  assert.equal(row.sourceProjectId, ids.project);
  assert.equal(row.sourcePromotionId, ids.promotion);
  assert.equal(row.sourceName, learnedSource.sourceName);
  assert.equal(row.ready, false);
  assert.equal(row.canCreate, false);
  const cached = center.detail(scope.id, [target]).accounts.find(account => account.edition === target.edition);
  assert.deepEqual(cached.templates, [row]);
  await assert.rejects(center.command('ad-stage', intent), {status: 409});
  assert.deepEqual(submitted, []);
});

test('正式备单可按原键补发明确未提交的单元，核对操作仍然只读', async t => {
  const {center, submitted} = await fixture(t, {noSendPromotion: true});
  const first = (await center.command('ad-stage', intent)).operation;
  assert.equal(first.projectId, ids.project);
  assert.equal(first.promotionId, null);
  const lookedUp = (await center.command('ad-reconcile', {...scope, requestId: intent.requestId})).operation;
  assert.equal(lookedUp.promotionId, null);
  assert.deepEqual(submitted, ['project']);
  const resumed = (await center.command('ad-stage', intent)).operation;
  assert.equal(resumed.status, 'verified');
  assert.equal(resumed.projectId, first.projectId);
  assert.equal(resumed.promotionId, ids.promotion);
  assert.deepEqual(resumed.layers.map(layer => layer.requestKey), first.layers.map(layer => layer.requestKey));
  assert.deepEqual(submitted, ['project', 'promotion']);
  assert.deepEqual((await center.command('ad-stage', intent)).operation, resumed);
});

test('正式备单在服务器端要求已审核模板有明确的日预算', async t => {
  const {center, submitted} = await fixture(t, {budgetFen: null});
  await assert.rejects(center.command('ad-stage', intent), {status: 409, message: /日预算/});
  assert.deepEqual(submitted, []);
});

test('只授权本场关闭建单时，原回执在未授权接管预算的情况下仍能结账', async t => {
  const {center, submitted} = await fixture(t, {budgetFen: null});
  const sessionId = 'offline-session';
  const requestId = takeoverRequestId(scope.id, sessionId, 'create_closed');
  const {templateId, templateRevision} = intent;
  const operation = await center.createProduction({...scope, requestId, sessionId, templateId, templateRevision}, {});
  assert.equal(operation.status, 'verified');
  assert.equal(operation.frozenSessionId, null);
  assert.equal(operation.budgetFen, null);
  assert.deepEqual(submitted, layers);
});

test('自主托管按同户模板与实际观测去重，新观测可在同场再创建并冻结', async t => {
  const sessionId = 'autonomous-session';
  const {center, submitted} = await fixture(t, {activeSession: {id: sessionId}, uniqueProduction: true});
  const command = {...scope, sessionId, templateId: intent.templateId, templateRevision: 1, evidenceKey: 'account-observation-1'};
  const catalog = await center.autonomousCatalog(scope, {});
  assert.equal(catalog.templates[0].budgetFen, 500);
  assert.equal(catalog.capabilities.canCreate, true);
  await assert.rejects(center.createAutonomous({...command, templateRevision: 2}, {}), /修订/u);
  await assert.rejects(center.createAutonomous({...command, sessionId: 'another-session'}, {}), /场/u);
  const first = await center.createAutonomous(command, {});
  assert.equal(first.frozenSessionId, sessionId);
  assert.deepEqual((await center.createAutonomous(command, {})).requestId, first.requestId);
  assert.deepEqual(submitted, layers);
  const second = await center.createAutonomous({...command, evidenceKey: 'account-observation-2'}, {});
  assert.notEqual(first.projectId, second.projectId);
  assert.notEqual(first.requestId, second.requestId);
  assert.equal(center.takeoverEvidence(scope.id, sessionId, [target]).length, 2);
  assert.deepEqual(submitted, [...layers, ...layers]);
});

test('自主建单回包丢失后本轮重送、换轮决策均不会重复投递', async t => {
  const sessionId = 'autonomous-lost';
  const {center, submitted} = await fixture(t, {activeSession: {id: sessionId}, loseReceipt: true});
  const command = {...scope, sessionId, templateId: intent.templateId, templateRevision: 1, evidenceKey: 'same-data'};
  const first = await center.createAutonomous(command, {});
  assert.equal(first.status, 'uncertain');
  assert.equal((await center.autonomousCatalog(scope, {})).pendingRequestId, first.requestId);
  assert.equal((await center.autonomousCatalog(scope, {})).capabilities.canCreate, false);
  assert.equal((await center.createAutonomous(command, {})).requestId, first.requestId);
  await assert.rejects(center.createAutonomous({...command, evidenceKey: 'new-data'}, {}), /待核实/u);
  assert.deepEqual(submitted, ['project']);
});

test('自主托管每轮按原键读回丢失的项目 ID，只读核实不补发下一层', async t => {
  const sessionId = 'autonomous-recovery';
  let ready = false;
  const keys = [];
  const {center, submitted} = await fixture(t, {activeSession: {id: sessionId}, loseReceipt: true, reconcile(request) {
    keys.push(request.requestKey);
    return ready ? {...request, source: 'request_receipt', status: 'created', id: ids[request.layer]} : null;
  }});
  const command = {...scope, sessionId, templateId: intent.templateId, templateRevision: 1, evidenceKey: 'data'};
  const first = await center.createAutonomous(command, {});
  assert.equal((await center.autonomousCatalog(scope, {})).templates.length, 0);
  ready = true;
  const recovered = await center.autonomousCatalog(scope, {});
  assert.equal(recovered.pendingRequestId, first.requestId);
  assert.deepEqual(keys, [first.layers[0].requestKey, first.layers[0].requestKey]);
  assert.deepEqual(submitted, ['project']);
  assert.equal(center.detail(scope.id, [target]).operations[0].projectId, ids.project);
});
