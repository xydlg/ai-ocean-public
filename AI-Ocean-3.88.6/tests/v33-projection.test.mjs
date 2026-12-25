import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const shared = '9007199254740993123', excluded = '9007199254740993124', separate = '9007199254740993125';
const ids = [shared, excluded, separate];
const first = 'anchor_A', second = 'anchor_B';
const ceiling = {actions: ['disable', 'budgetFen', 'bidFen'], maxBudgetFen: 50_000, maxBidFen: 500};
for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {prepareProject, publishProject} = await load('project-admin');
  const {loadProject} = await load('project-policy');
  const {createSelection} = await load('selection');
  const {selectedControls} = await load('selection-control');
  const other = tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo';
  const {selectedControls: foreignControls} = await import('../' + other + '/src/' + other + '/selection-control.mjs');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {beijingDay} = await load('../simple/today-live-rooms-time');

  function fixture(t) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'v33-controls-' + tenant + '-'));
    const db = new DatabaseSync(join(root, 'center.sqlite'));
    t.after(() => {
      db.close();
      rmSync(root, {recursive: true, force: true});
    });
    const config = {directory: root, devices: [], collectionAccountIds: ids, port: 4328};
    const baseline = {collectionAccountIds: ids, controlAccountIds: [shared, separate], ...ceiling};
    const legacyDir = join(root, 'legacy');
    mkdirSync(legacyDir, {mode: 0o700});
    const seed = (dir, file, data) => writeFileSync(join(dir, file), JSON.stringify(data), {mode: 0o600});
    seed(root, 'config.json', config);
    if (tenant === 'orgbravo') seed(legacyDir, 'policy.json', baseline);
    else {
      const {collectionAccountIds, ...control} = baseline;
      seed(root, 'collection.json', {collectionAccountIds});
      seed(legacyDir, 'collection.json', {collectionAccountIds});
      seed(legacyDir, 'control.json', control);
    }
    function release(candidate) {
      const plan = prepareProject({configDir: root, legacyDir, candidate, actor: 'admin', at: Date.now()});
      publishProject(plan, plan.preview.previewDigest, lstatSync(root));
      return loadProject(plan.path).projectPolicy;
    }
    const policy = release();
    const directory = join(root, 'controls');
    mkdirSync(directory, {mode: 0o700});
    const file = join(directory, 'active.json');
    const selection = createSelection({db, now: Date.now});
    const controls = selectedControls(selection, policy);
    assert.deepEqual(controls.pairs(), new Map());
    assert.equal(controls.allowsPair(shared, first), false);
    const store = createCenterStore(db);
    const at = Date.now();
    store.directory(ids.map(accountId => ({accountId, name: accountId})), at);
    const accounts = store.accounts().map(account => {
      const {accountId, name} = account;
      const handles = accountId === shared ? [first, second] : [accountId === excluded ? first : second];
      updateAccount(store, account, 'awemes', handles.map(awemeId => ({awemeId})), at, beijingDay(at), true);
      store.save(account, 0);
      return {accountId, name, awemes: account.data.awemes.rows};
    });
    function save(awemeId, accountIds, options) {
      return selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []},
        authorize: () => policy.current() && ids.every(store.exists),
        request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds, ...options}});
    }
    return {db, directory, file, policy, controls, selection, save, release, config, baseline};
  }

  test(tenant + ' 共用户按主播实时核验，启停和移除不改变另一主播范围，不再写入网关文件', t => {
    const {file, directory, policy, controls, selection, save} = fixture(t);
    assert.equal(lstatSync(directory).mode & 0o7777, 0o700);
    assert.equal(existsSync(file), false);
    save(first, ids, {manualAccountIds: [separate]});
    assert.deepEqual(selection.pairs().get(separate), new Set([first]));
    assert.deepEqual(controls.pairs(), new Map([[shared, new Set([first])], [excluded, new Set([first])]]));
    assert.equal(controls.allowsPair(excluded, first), true);
    assert.equal(controls.allowsPair(shared, first), true);
    const snapshot = controls.pairs();
    snapshot.get(shared).add(second);
    snapshot.set(separate, new Set([first]));
    assert.equal(controls.allowsPair(shared, second), false);
    assert.equal(controls.allowsPair(separate, first), false);
    save(second, [shared, separate]);
    assert.equal(controls.allowsPair(shared, first), true);
    assert.equal(controls.allowsPair(shared, second), true);
    assert.equal(controls.allowsPair(separate, second), true);
    assert.deepEqual(controls.pairs().get(separate), new Set([second]));
    assert.deepEqual(selection.pairs().get(separate), new Set([first, second]));
    save(first, ids, {enabled: false});
    assert.equal(controls.allowsPair(shared, first), false);
    assert.equal(controls.allowsPair(shared, second), true);
    assert.equal(controls.allowsPair(separate, second), true);
    save(first, ids);
    assert.equal(controls.allowsPair(shared, first), true);
    assert.equal(controls.allowsPair(separate, first), false);
    save(first, [excluded]);
    assert.equal(controls.allowsPair(shared, first), false);
    assert.equal(controls.allowsPair(shared, second), true);
    save(first, [], {enabled: false});
    assert.equal(controls.allowsPair(excluded, first), false);
    assert.equal(controls.allowsPair(shared, second), true);
    save(second, [separate]);
    assert.equal(controls.allowsPair(shared, second), false);
    assert.equal(controls.allowsPair(separate, second), true);
    assert.deepEqual(controls.pairs(), new Map([[separate, new Set([second])]]));
    save(second, [separate], {enabled: false});
    assert.equal(controls.allowsPair(separate, second), false);
    assert.deepEqual(controls.pairs(), new Map());
    assert.deepEqual(policy.collectionAccountIds, ids);
    assert.equal(selection.pairs().size, 0);
    assert.equal(existsSync(file), false);
  });

  test(tenant + ' 审计回滚保留已提交的唯一名单，重开可用，旧文件无法授权或撤权', t => {
    const {db, file, directory, policy, selection, controls, save} = fixture(t);
    save(first, [shared]);
    assert.equal(controls.allowsPair(shared, first), true);
    db.exec('CREATE UNIQUE INDEX one_change ON td_selection_audit(actorId)');
    assert.throws(() => save(first, [excluded]), /UNIQUE/u);
    assert.equal(selection.version(), 1);
    assert.equal(controls.version(), 1);
    assert.deepEqual(selection.controlPairs(), new Map([[shared, new Set([first])]]));
    assert.equal(controls.allowsPair(shared, first), true);
    assert.equal(controls.allowsPair(excluded, first), false);
    assert.equal(existsSync(file), false);
    const wrong = foreignControls(selection, policy);
    assert.deepEqual(wrong.pairs(), new Map());
    assert.equal(wrong.allowsPair(shared, first), false);
    const legacy = JSON.stringify({tenant: other, pairs: [[excluded, second]]});
    writeFileSync(file, legacy, {mode: 0o600});
    const reopened = selectedControls(createSelection({db, now: Date.now}), policy);
    assert.equal(reopened.allowsPair(excluded, second), false);
    assert.equal(reopened.allowsPair(shared, first), true);
    db.exec('DROP INDEX one_change');
    save(first, [shared], {enabled: false});
    assert.equal(reopened.allowsPair(shared, first), false);
    assert.deepEqual(controls.pairs(), new Map());
    assert.equal(readFileSync(file, 'utf8'), legacy);
    assert.equal(lstatSync(directory).mode & 0o7777, 0o700);
    assert.equal(lstatSync(file).mode & 0o7777, 0o600);
  });

  test(tenant + ' 旧策略失效和暂停项目均即时拒绝，恢复后按当前项目目录取交集', t => {
    const {policy, config, baseline, save, selection, controls, file, release} = fixture(t);
    save(second, [shared, separate]);
    assert.equal(controls.allowsPair(shared, second), true);
    const paused = release({previousPolicyVersion: policy.policyVersion, config,
      policy: {tenant, collectionPaused: true, ...baseline}});
    assert.equal(policy.current(), false);
    assert.equal(controls.allowsPair(shared, second), false);
    assert.deepEqual(controls.pairs(), new Map());
    assert.deepEqual(selectedControls(selection, paused).pairs(), new Map());
    assert.equal(existsSync(file), false);
    const collectionAccountIds = [separate];
    const current = release({previousPolicyVersion: paused.policyVersion, config: {...config, collectionAccountIds},
      policy: {tenant, collectionPaused: false, collectionAccountIds, ...ceiling, controlAccountIds: [separate]}});
    const resumed = selectedControls(selection, current);
    assert.deepEqual(resumed.pairs(), new Map([[separate, new Set([second])]]));
    assert.equal(resumed.allowsPair(shared, second), false);
    assert.equal(resumed.allowsPair(separate, second), true);
    assert.equal(controls.allowsPair(separate, second), false);
    assert.equal(selection.pairs().get(shared).has(second), true);
    assert.equal(existsSync(file), false);
  });
}
