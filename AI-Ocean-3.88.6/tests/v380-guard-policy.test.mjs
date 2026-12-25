import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const ids = ['9007199254740993011', '9007199254740993012'];
const [accountId, other] = ids;
const base = {collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
  actions: ['enable', 'disable', 'budgetFen'], maxBudgetFen: 60_000, maxBidFen: 0};
const stopLossAccountIds = [accountId];
const coldTrial = {accountIds: stopLossAccountIds, maxBudgetFen: 20_000, maxDurationMinutes: 15};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const source = new URL('../' + tenant + '/src/' + tenant + '/', import.meta.url);
  const load = name => import(new URL(name + '.mjs', source));
  const {prepareProject, publishProject} = await load('project-admin');
  const {loadProject, policyBody, validateProject} = await load('project-policy');
  const {devicePrincipal} = await load('server-config');
  const {applyProject, operationCounts} = await load('project-runtime');
  const {openPrivateDb} = await load('../runtime/private-db');
  const {safetyStore} = await load('safety-store');
  const {createOrgbravoCore, createOrgalphaCore} = await load('ocean-core');

  function setup(t) {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'independent-'));
    const db = openPrivateDb(directory, 'center.sqlite');
    t.after(() => {
      db.close();
      rmSync(directory, {recursive: true, force: true});
    });
    const device = {id: 'desk', tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
      accountIds: ids, controlAccountIds: ids, expiresAt: Date.now() + 3_600_000};
    const config = {directory, devices: [device], port: 4382, collectionAccountIds: ids};
    const legacyDir = join(directory, 'legacy');
    mkdirSync(legacyDir, {mode: 0o700});
    const save = (folder, file, value) => writeFileSync(join(folder, file), JSON.stringify(value), {mode: 0o600});
    save(directory, 'config.json', config);
    const {collectionPaused, collectionAccountIds, ...control} = base;
    if (tenant === 'orgbravo') save(legacyDir, 'policy.json', {collectionAccountIds, ...control});
    else {
      save(directory, 'collection.json', {collectionAccountIds});
      save(legacyDir, 'collection.json', {collectionAccountIds});
      save(legacyDir, 'control.json', control);
    }
    function release(candidate) {
      const plan = prepareProject({configDir: directory, legacyDir, candidate, actor: 'admin', at: Date.now()});
      publishProject(plan, plan.preview.previewDigest, lstatSync(directory));
      const {projectPolicy, parsed} = loadProject(plan.path);
      applyProject(db, projectPolicy, parsed.adminManagedGrants, Date.now());
      return {projectPolicy, preview: plan.preview, path: plan.path};
    }
    return {db, device, config, release};
  }

  test(tenant + ' 真实发布默认关闭，名单双向核对，独立暂停与试投分开增加、撤销并通过中心启动检查', t => {
    const {db, config, release} = setup(t);
    const policy = {tenant, ...base};
    const initial = release();
    assert.equal(initial.projectPolicy.stopLossAccountIds, undefined);
    assert.equal(initial.projectPolicy.coldTrial, undefined);
    const pauseOnly = {policy: {...policy, stopLossAccountIds}, config: {...config, stopLossAccountIds},
      previousPolicyVersion: initial.projectPolicy.policyVersion};
    assert.throws(() => release({...pauseOnly, config}));
    assert.throws(() => release({...pauseOnly, policy}));
    assert.equal(initial.projectPolicy.current(), true);
    const pause = release(pauseOnly);
    assert.equal(initial.projectPolicy.current(), false);
    assert.deepEqual(pause.preview.stopLoss, {added: stopLossAccountIds, removed: []});
    assert.deepEqual(pause.preview.devices[0].permissions.stopLoss, pause.preview.stopLoss);
    assert.deepEqual(pause.preview.devices[0].permissions.coldTrial, {added: [], removed: []});
    assert.equal(pause.preview.coldTrial, null);
    const trial = release({...pauseOnly, policy: {...pauseOnly.policy, coldTrial},
      previousPolicyVersion: pause.projectPolicy.policyVersion});
    assert.equal(pause.projectPolicy.current(), false);
    assert.deepEqual(trial.preview.coldTrial, coldTrial);
    assert.deepEqual(trial.preview.devices[0].permissions.coldTrial, {added: stopLossAccountIds, removed: []});
    assert.ok(Object.isFrozen(trial.projectPolicy.coldTrial.accountIds));
    const server = fileURLToPath(new URL('server.mjs', source));
    assert.match(execFileSync(process.execPath, [server, '--check-config', trial.path], {encoding: 'utf8'}), /配置校验通过/u);
    const core = (createOrgbravoCore ?? createOrgalphaCore)({
      projectPolicy: trial.projectPolicy, socketPath: join(config.directory, 'unconnected.sock')});
    const rights = {operatorId: 'desk', accountIds: ids, controlAccountIds: ids, managedAccountIds: ids,
      stopLossAccountIds: ids};
    const permissions = new Map([
      ['desk', rights], ['expired', {...rights, expiresAt: Date.now()}],
      ['managedOnly', {...rights, managedOnly: true}], ['manualOnly', {...rights, managedAccountIds: []}],
      ['other', {...rights, controlAccountIds: [other]}],
    ]);
    const parameters = {db, now: Date.now, scopeFor: permissions.get.bind(permissions), write: core.write,
      trialWrite: core.write, reconciliation: core.reconciliation, projectPolicy: trial.projectPolicy};
    const store = safetyStore(parameters);
    assert.deepEqual(store.scope('desk').trialAccountIds, stopLossAccountIds);
    assert.deepEqual(store.scope('desk').stopLossAccountIds, stopLossAccountIds);
    assert.equal(store.access('desk', accountId, 'trial'), true);
    assert.equal(store.access('desk', other, 'safety'), false);
    for (const key of ['other', 'managedOnly', 'manualOnly', 'expired']) {
      assert.equal(store.access(key, accountId, 'safety'), false);
      assert.equal(store.access(key, accountId, 'trial'), false);
    }
    assert.equal(safetyStore({...parameters, trialWrite: null}).scope('desk').trialEnabled, false);
    assert.equal(safetyStore({...parameters, reconciliation: null}).scope('desk').stopLossEnabled, false);
    for (const key of ['lookup', 'cancel', 'verify']) {
      const reconciliation = {...parameters.reconciliation};
      delete reconciliation[key];
      const access = safetyStore({...parameters, reconciliation}).scope('desk');
      assert.ok(!access.stopLossEnabled && !access.trialEnabled);
    }
    const off = release({previousPolicyVersion: trial.projectPolicy.policyVersion, config, policy});
    assert.deepEqual(off.preview.stopLoss.removed, stopLossAccountIds);
    assert.deepEqual(off.preview.devices[0].permissions.coldTrial, {added: [], removed: stopLossAccountIds});
    assert.deepEqual(off.preview.previousColdTrial, coldTrial);
    assert.equal(off.preview.coldTrial, null);
    assert.equal(store.access('desk', accountId, 'safety'), false);
    assert.equal(store.access('desk', accountId, 'trial'), false);
    assert.equal(Object.values(operationCounts(db, Date.now())).some(Boolean), false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(tenant + ' 缺少设备手动权限或项目开关动作、越户、越额和期限异常均不能发布', t => {
    const {device, config} = setup(t);
    const policy = {tenant, ...base, stopLossAccountIds, coldTrial};
    for (const patch of [{actions: ['enable', 'budgetFen']}, {actions: ['disable', 'budgetFen']},
      {controlAccountIds: [other]}, {stopLossAccountIds: []}, {stopLossAccountIds: [accountId, accountId]},
      {stopLossAccountIds: null}, {coldTrial: null}, {coldTrial: {}}, {coldTrial: {...coldTrial, enabled: true}},
      {coldTrial: {...coldTrial, accountIds: [other]}}, {coldTrial: {...coldTrial, accountIds: []}}]) {
      assert.throws(() => policyBody({...policy, ...patch}));
    }
    for (const maxDurationMinutes of [0, 1, 121, 1.5, '10']) {
      assert.throws(() => policyBody({...policy, coldTrial: {...coldTrial, maxDurationMinutes}}));
    }
    for (const maxBudgetFen of [0, -1, 1.01, '100', base.maxBudgetFen + 1]) {
      assert.throws(() => policyBody({...policy, coldTrial: {...coldTrial, maxBudgetFen}}));
    }
    const controller = {...device, controlAccountIds: []};
    const admin = {deviceId: controller.id, devicePrincipal: devicePrincipal(controller), accountIds: ids};
    const restricted = {...config, devices: [controller], adminDeviceIds: [controller.id],
      adminManagedGrants: [admin], stopLossAccountIds};
    assert.throws(() => validateProject(policy, restricted, Date.now()), /独立暂停/u);
    assert.throws(() => validateProject(policy, {...restricted, devices: [device]}, Date.now()), /独立暂停/u);
    const manual = {...restricted, adminManagedGrants: [{...admin, manualAccountIds: ids}]};
    assert.deepEqual(validateProject(policy, manual, Date.now()).stopLossAccountIds, stopLossAccountIds);
  });
}
