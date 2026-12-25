import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const a = '930000000000001001', b = '930000000000001002', c = '930000000000001003';
const ids = [a, b, c], now = Date.now;
const first = 'first', second = 'second';
const save = {action: 'save', deviceId: 'desk', version: 0, name: '甲班', expiresAt: null,
  viewIds: ids, controlIds: [a, b], managedIds: [a]};

async function setup(t, tenant) {
  const path = '../' + tenant + '/src/' + tenant + '/';
  const [{createTeam}, {createSelection}, {createCenterStore}, {createCenter, updateAccount}, {createRoster},
    {controlStore}, {initializeLeases}, config] = await Promise.all(['team', 'selection', 'center-store', 'center',
    'roster', 'control-store', 'operations-leases', 'server-config'].map(file => import(path + file + '.mjs')));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const receipts = controlStore(db);
  initializeLeases(db);
  const grants = config.normalizeDevices(['admin', 'desk', 'peer'].map(id => ({id, accountIds: ids,
    controlAccountIds: id === 'admin' ? [] : id === 'peer' ? [a] : [a, b],
    tokenHash: createHash('sha256').update(id).digest('hex'), expiresAt: now() + 86_400_000})), true);
  const admins = config.normalizeAdminDevices(['admin'], grants, ids);
  const managed = config.normalizeAdminManagedGrants([{deviceId: 'admin', accountIds: ids,
    devicePrincipal: config.devicePrincipal(grants.byId.get('admin'))}], grants, admins, ids, now());
  const collection = new Set(ids);
  const selection = createSelection({db, now, collectionAccountIds: ids, changed() {
    center.selectionChanged();
    team.refreshControls();
  }});
  const roster = createRoster({db, now});
  const center = createCenter({db, now, selection, roster});
  const store = createCenterStore(db);
  store.directory(ids.map(accountId => ({accountId, name: accountId})), now());
  const summary = {rooms: [], health: {directoryReady: true, directory: {accounts: ids.length, awemes: ids.length}}};
  function directory(handles) {
    summary.accounts = store.accounts().map(account => {
      const {accountId, name} = account;
      const awemes = handles[ids.indexOf(accountId)].map(awemeId => ({awemeId}));
      updateAccount(store, account, 'awemes', awemes, now(), '2026-12-18');
      store.save(account, 0);
      return {accountId, name, awemes};
    });
  }
  directory([[first], [second], [second]]);
  let team;
  const reload = dynamic => {
    team = createTeam({db, now, collection, label: roster.label, requireManagedPolicy: false,
      businessPairs: dynamic ? selection.pairs : undefined, controlPairs: dynamic ? selection.controlPairs : undefined, changed() {
        center.replaceGrants([...grants.byId.keys()].map(id => team.byId(id)).filter(row => !row.suspended));
      }});
    team.configure(grants, admins, summary, managed);
  };
  reload(true);
  const admin = () => team.byId('admin');
  const dispatch = request => team.dispatch(admin(), request, summary);
  const list = () => dispatch({action: 'list'});
  const row = id => list().operators.find(item => item.deviceId === id);
  const select = (awemeId, accountIds, options) => selection.dispatch({
    deviceId: 'admin', summary, center, authorize: () => team.admin(admin(), collection),
    request: {action: 'save', awemeId, version: selection.version(), enabled: true, accountIds, ...options},
  });
  return {db, receipts, get team() { return team; }, row, list, dispatch, select, reload, directory, summary, collection};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 工作区分离管理员选户目录和业务名册，空名单仍能选户与查看中心维护状态', async t => {
    const path = '../' + tenant + '/src/' + tenant + '/';
    const [{createTeam}, {createSelection}, {createCenter}, {createRoster}, {controlStore}, {dispatchWorkspace},
      {createMaintenance}, {normalizeDevices}] = await Promise.all(['team', 'selection', 'center', 'roster',
      'control-store', 'workspace', 'maintenance', 'server-config'].map(file => import(path + file + '.mjs')));
    const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'ocean-team-')));
    const db = new DatabaseSync(join(directory, 'center.sqlite'));
    const at = Date.parse('2026-12-12T10:00:00+08:00'), clock = () => at;
    const source = await startDemoSources({now: clock, openedAt: at - 600_000, standalone: true});
    const signal = new AbortController().signal;
    const maintenance = createMaintenance({db, directory, now: clock, signal});
    const roster = createRoster({db, now: clock});
    const accountIds = demoAccounts.map(row => row.accountId);
    const [one, two] = accountIds, {awemeId} = demoAccounts[0].host;
    const scope = new Set(accountIds);
    const grants = normalizeDevices(['admin', 'desk'].map(id => ({id, accountIds, controlAccountIds: [],
      tokenHash: createHash('sha256').update(id).digest('hex'), expiresAt: at + 86_400_000})), true);
    controlStore(db);
    const selection = createSelection({db, now: clock, changed() {
      center.selectionChanged();
      team.refreshControls();
    }});
    const center = createCenter({db, now: clock, selection, roster, ocean: source.ocean});
    t.after(async () => {
      await maintenance.close();
      await center.close();
      await source.close();
      db.close();
      await rm(directory, {recursive: true, force: true});
    });
    const team = createTeam({db, now: clock, collection: scope, label: roster.label, requireManagedPolicy: true,
      businessPairs: selection.pairs, controlPairs: selection.controlPairs,
      changed: () => center.replaceGrants([...grants.byId.keys()].map(id => ({id, accountIds: team.viewIds(team.byId(id))})))});
    team.configure(grants, ['admin'], null, []);
    const summary = ids => center.snapshot(tenant + ':timeline', [...ids], 'summary');
    const run = (id, domain, request) => {
      const grant = team.byId(id);
      return dispatchWorkspace({grant, body: {action: 'workspace', domain, request}, summary, scope,
        team, roster, selection, center, maintenance, active: true, available: center.health().directoryReady,
        allowedIds: team.viewIds(grant), authorize: () => team.admin(grant, scope), signal});
    };
    const admin = (domain, request) => run('admin', domain, request);
    await center.tick();
    await maintenance.tick(summary(scope));
    assert.equal((await admin('overview', {action: 'read'})).admin, true);
    assert.deepEqual((await admin('roster', {action: 'list'})).awemes, []);
    assert.ok((await admin('maintenance', {action: 'list'})).resources);
    await assert.rejects(run('desk', 'selection', {action: 'catalog'}), {status: 403});
    await admin('selection', {action: 'refresh', all: true});
    await center.tick();
    assert.equal((await admin('selection', {action: 'catalog'})).accounts.length, accountIds.length);
    await admin('selection', {action: 'save', version: 0, awemeId, enabled: true, accountIds: [one]});
    await center.tick();
    await maintenance.tick(summary(team.businessIds()));
    const list = await admin('roster', {action: 'list'});
    assert.deepEqual(list.awemes.map(row => [row.awemeId, row.accountIds]), [[awemeId, [one]]]);
    assert.ok(!JSON.stringify(list).includes(two));
    assert.ok((await admin('maintenance', {action: 'list'})).resources);
    assert.deepEqual((await admin('team', {action: 'list'})).accounts.map(item => item.accountId), [one]);
    assert.deepEqual((await run('desk', 'overview', {action: 'read'})).operator.viewIds, [one]);
    const binding = {action: 'save', confirmed: true, version: list.version, anchorName: '主播甲', orderName: '主播甲',
      orderAnchorId: demoAccounts[0].host.anchorId, awemeIds: [awemeId], accountIds: [one], effectiveAt: at};
    await assert.rejects(admin('roster', {...binding, accountIds: [one, two]}), {status: 403});
    const saved = await admin('roster', binding);
    assert.deepEqual(saved.entries[0].accountIds, [one]);
    await admin('selection', {action: 'save', version: 1, awemeId, enabled: true, accountIds: [two]});
    const changed = await admin('roster', {action: 'list'});
    assert.deepEqual(changed.inactiveEntries, []);
    assert.deepEqual(changed.entries, []);
    await assert.rejects(admin('roster', {action: 'remove', version: changed.version, id: saved.entries[0].id,
      effectiveAt: at, confirmed: true}), {status: 403});
  });

  test(tenant + ' 选户即时收缩调控上限，保留目录、设备权限、管理员模式和无关场次租约', async t => {
    const lab = await setup(t, tenant);
    const {db, team, row, select, dispatch, list, collection} = lab;
    const admin = team.byId('admin'), desk = team.byId('desk'), peer = team.byId('peer');
    assert.deepEqual(row('admin').maxControlIds, []);
    assert.equal(admin.managedOnly, true);
    assert.deepEqual(row('desk').viewIds, []);
    assert.deepEqual(row('desk').maxViewIds, []);
    assert.deepEqual(team.overview(admin, collection, ids).operator.viewIds, []);
    assert.ok(team.overview(admin, collection, []).admin);
    assert.deepEqual(admin.accountIds, ids);
    assert.deepEqual(list().accounts, []);
    assert.deepEqual(list().anchors, []);
    assert.throws(() => dispatch(save), {status: 403});
    select(first, [a]);
    select(second, [b, c]);
    assert.deepEqual(row('admin').managedIds, ids);
    assert.deepEqual(row('desk').maxControlIds, [a, b]);
    assert.deepEqual(row('peer').maxControlIds, [a]);
    assert.throws(() => dispatch({...save, controlIds: ids}), {status: 403});
    const at = now();
    db.prepare('INSERT INTO td_managed_lease VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('101', '1', 'operations:1', peer.principal, '202', a, JSON.stringify({awemeId: first}),
        1, at, at + 60000, at + 60000);
    select(second, [b, c], {enabled: false});
    assert.equal(team.byId('admin'), admin);
    assert.equal(team.byId('peer'), peer);
    assert.equal(team.byPrincipal(desk.principal), desk);
    assert.deepEqual(list().leases.map(item => item.accountId), [a]);
    assert.deepEqual(row('desk').maxControlIds, [a]);
    assert.deepEqual(row('admin').controlIds, [a]);
    assert.deepEqual(team.overview(desk, collection, ids).operator.managedIds, [a]);
    assert.deepEqual(row('admin').viewIds, [a]);
    assert.deepEqual(row('desk').maxViewIds, [a]);
    assert.deepEqual(team.viewIds(desk), [a]);
    assert.deepEqual(list().accounts.map(row => row.accountId), [a]);
    assert.deepEqual(list().anchors.map(row => row.awemeId), [first]);
    assert.ok(!JSON.stringify(list()).includes(b));
    assert.equal(row('admin').managedOnly, true);
    assert.deepEqual(list().audit, []);
    assert.throws(() => dispatch({...save, action: 'preflight'}), {status: 403});
    select(second, [b, c]);
    assert.deepEqual(row('desk').controlIds, [a, b]);
    assert.equal(list().leases[0].deviceId, 'peer');
  });

  test(tenant + ' 保存与预检按实际范围复核，暂时停用不覆盖个人授权，明确收回后不复活', async t => {
    const lab = await setup(t, tenant);
    const {dispatch, select, row, reload, list} = lab;
    select(first, [a]);
    select(second, [b, c]);
    dispatch({...save, action: 'preflight'});
    select(second, [b, c], {enabled: false});
    select(second, [b, c]);
    assert.throws(() => dispatch(save), {status: 409});
    dispatch({...save, action: 'preflight'});
    dispatch(save);
    select(second, [b, c], {enabled: false});
    const edit = {...save, version: 1, name: '早班', viewIds: [a], controlIds: [a]};
    assert.deepEqual(dispatch({...edit, action: 'preflight'}).operator.controlIds, [a]);
    dispatch(edit);
    reload(true);
    assert.deepEqual(row('desk').controlIds, [a]);
    select(second, [b, c]);
    assert.deepEqual(row('desk').controlIds, [a, b]);
    assert.deepEqual(row('desk').managedIds, [a]);
    assert.deepEqual(row('desk').viewIds, ids);
    dispatch({...edit, version: 2, viewIds: ids, controlIds: [], managedIds: []});
    select(second, [b, c], {enabled: false});
    select(second, [b, c]);
    assert.deepEqual(row('desk').controlIds, []);
    assert.equal(list().audit.length, 3);
  });

  test(tenant + ' 初次明确分配仅包含勾选户，后续扩大项目选户不自动追加至个人授权', async t => {
    const {dispatch, select, row, reload} = await setup(t, tenant);
    select(first, [a]);
    const one = {...save, viewIds: [a], controlIds: [a]};
    assert.throws(() => dispatch({...one, viewIds: ids}), {status: 403});
    dispatch({...one, action: 'preflight'});
    dispatch(one);
    select(second, [b, c]);
    reload(true);
    assert.deepEqual(row('desk').viewIds, [a]);
    assert.deepEqual(row('desk').maxViewIds, ids);
    assert.deepEqual(row('desk').maxControlIds, [a, b]);
    assert.deepEqual(row('desk').controlIds, [a]);
    assert.deepEqual(row('desk').managedIds, [a]);
  });

  test(tenant + ' 按主播分配的投手只操作唯一归属的选户，交接仅转入本次实际权限', async t => {
    const lab = await setup(t, tenant);
    const {dispatch, select, row, directory, summary, team} = lab;
    select(first, [a]);
    select(second, [b, c]);
    const linked = {...save, controlIds: [b], managedIds: [], controlAwemeIds: [first], managedAwemeIds: [first]};
    assert.deepEqual(dispatch({...linked, action: 'preflight'}).operator.managedIds, [a]);
    dispatch(linked);
    assert.ok(team.validBindings(team.byId('desk')));
    directory([[first, second], [second], [second]]);
    select(second, ids);
    assert.deepEqual(row('desk').controlIds, [b]);
    assert.deepEqual(row('desk').maxControlIds, [b]);
    assert.deepEqual(row('desk').viewIds, ids);
    assert.deepEqual(row('peer').controlIds, [a]);
    select(first, [a], {enabled: false});
    assert.deepEqual(row('desk').managedIds, []);
    team.refresh(summary);
    assert.deepEqual(row('desk').controlIds, [b]);
    select(second, ids, {enabled: false});
    directory([[first], [second], [second]]);
    team.refresh(summary);
    assert.deepEqual(row('desk').controlIds, []);
    select(first, [a]);
    const handover = {action: 'handover', version: 1, deviceId: 'desk', toDeviceId: 'peer'};
    assert.throws(() => dispatch(handover), {status: 409});
    assert.deepEqual(row('desk').managedIds, [a]);
    dispatch(handover);
    assert.deepEqual(row('peer').bindings.map(item => item.awemeId), [first, first]);
    select(second, [b, c]);
    assert.deepEqual(row('peer').controlIds, [a]);
    assert.deepEqual(row('peer').viewIds, [a]);
    assert.equal(row('desk').status, 'suspended');
    dispatch({action: 'resume', version: 2, deviceId: 'desk'});
    assert.deepEqual(row('desk').controlIds.toSorted(), [a, b]);
  });

  test(tenant + ' 旧策略的隐藏户、主播绑定及知识库权限在编辑其他户后仍留存', async t => {
    const {createKnowledgeAccess} = await import('../' + tenant + '/src/' + tenant + '/knowledge-access.mjs');
    const lab = await setup(t, tenant);
    const {dispatch, select, row, team, db, collection, summary} = lab;
    const access = createKnowledgeAccess({db, now, team});
    const admin = team.byId('admin');
    const manage = (request, full = summary) => access.dispatch(admin, collection, request, full);
    function grant(accountIds) {
      const {version, operators} = manage({action: 'permissions'});
      const {confirmation} = operators.find(item => item.deviceId === 'desk');
      return manage({action: 'grant', deviceId: 'desk', accountIds, version, confirmation});
    }
    select(first, [a]);
    select(second, [b, c]);
    const linked = {...save, viewIds: [b, c], controlIds: [b], managedIds: [],
      viewAwemeIds: [first], controlAwemeIds: [first], managedAwemeIds: [first]};
    dispatch({...linked, action: 'preflight'});
    dispatch(linked);
    grant([a, b]);
    select(first, [a], {enabled: false});
    const visible = manage({action: 'permissions'}, {...summary, accounts: summary.accounts.slice(1)});
    assert.ok(!JSON.stringify(visible).includes(a));
    assert.throws(() => grant([a]), {status: 403});
    assert.deepEqual(access.scope(admin, collection, ids).accountIds, [b, c]);
    grant([c]);
    dispatch({...save, version: 1, viewIds: [c], controlIds: [], managedIds: []});
    assert.deepEqual(row('desk').viewIds, [c]);
    assert.deepEqual(row('desk').bindings, []);
    select(first, [a]);
    assert.deepEqual(row('desk').viewIds.toSorted(), [a, c]);
    assert.deepEqual(row('desk').controlIds, [a]);
    assert.deepEqual(row('desk').managedIds, [a]);
    assert.equal(row('desk').bindings.length, 3);
    assert.deepEqual(access.scope(team.byId('desk'), collection, ids).accountIds, [a, c]);
    lab.reload(true);
    assert.deepEqual(row('desk').viewIds.toSorted(), [a, c]);
    assert.deepEqual(row('desk').managedIds, [a]);
  });

  test(tenant + ' 共用户只列一次，兼有手选关联时不会沿用按主播分配的资格', async t => {
    const {team, select, row, list, dispatch, directory, summary, receipts} = await setup(t, tenant);
    select(first, [a]);
    const linked = {...save, viewIds: [], controlIds: [], managedIds: [],
      viewAwemeIds: [first], controlAwemeIds: [first], managedAwemeIds: [first]};
    dispatch({...linked, action: 'preflight'});
    team.refresh(summary);
    dispatch(linked);
    const at = now(), owner = 'operations:peer';
    receipts.reserve('100', team.byId('peer').principal, owner,
      {identity: {accountId: a, awemeId: first, roomId: '200'}, source: 'manual'}, at, at + 5000);
    assert.ok(receipts.claim('100', owner, at));
    assert.ok(receipts.settle('100', 0, 'skipped', null));
    assert.deepEqual(list().history.map(item => item.requestId), ['100']);
    select(second, [a, b], {manualAccountIds: [a]});
    assert.deepEqual(list().accounts.map(row => row.accountId), [a, b]);
    assert.deepEqual(row('desk').viewIds, []);
    assert.deepEqual(team.viewIds(team.byId('desk')), []);
    assert.deepEqual(row('desk').managedIds, []);
    assert.deepEqual(row('peer').controlIds, [a]);
    assert.throws(() => dispatch({...linked, version: 1, action: 'preflight'}), {status: 409});
    select(second, [b]);
    assert.deepEqual(row('desk').viewIds, [a]);
    select(first, [a], {enabled: false});
    directory([[first, second], [second], [second]]);
    select(second, [a, b]);
    team.refresh(summary);
    assert.deepEqual(row('desk').viewIds, []);
    assert.deepEqual(row('peer').controlIds, [a]);
    assert.deepEqual(list().anchors.map(r => r.awemeId), [second]);
    assert.deepEqual(list().history, []);
    assert.equal(receipts.get('100').state, 'skipped');
    assert.throws(() => dispatch({...linked, version: 1, action: 'preflight', viewAwemeIds: [second]}), {status: 409});
  });

  test(tenant + ' 未启用选户限制的中心沿用原调控上限和按户保存方式', async t => {
    const lab = await setup(t, tenant);
    const {reload, row, select, dispatch} = lab;
    reload(false);
    assert.deepEqual(row('desk').maxControlIds, [a, b]);
    dispatch(save);
    select(first, [a], {enabled: false});
    assert.deepEqual(row('desk').controlIds, [a, b]);
    assert.deepEqual(row('desk').managedIds, [a]);
    assert.deepEqual(row('admin').managedIds, ids);
  });
}
