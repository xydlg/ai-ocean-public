import {createHash} from 'node:crypto';
import {mkdtemp, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export async function openDiscovery(t, tenant) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createTeam} = await load('team');
  const {createSelection} = await load('selection');
  const {createCenter, updateAccount} = await load('center');
  const {hasAwemes} = await load('center-rooms');
  const {createCenterStore, flags} = await load('center-store');
  const {createRoster} = await load('roster');
  const {controlStore} = await load('control-store');
  const {initializeLeases} = await load('operations-leases');
  const {normalizeAdminDevices, normalizeDevices} = await load('server-config');
  const {dispatchWorkspace} = await load('workspace');
  const {beijingDay} = await import('../' + tenant + '/src/simple/today-live-rooms-time.mjs');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'discovery-' + tenant + '-')));
  const db = new DatabaseSync(join(directory, 'center.sqlite'));
  let center;
  t.after(async () => {
    await center?.close();
    db.close();
    await rm(directory, {recursive: true, force: true});
  });
  const at = Date.now(), now = Date.now;
  const ids = ['930000000000001001', '930000000000001002', '930000000000001003', '930000000000001004'];
  const scope = new Set(ids);
  const store = createCenterStore(db);
  controlStore(db);
  initializeLeases(db);
  const grants = normalizeDevices(['admin', 'operator'].map(id => ({id, accountIds: ids, expiresAt: at + 86_400_000,
    tokenHash: createHash('sha256').update(id).digest('hex')})), true);
  const selection = createSelection({db, now, changed() {
    center.selectionChanged();
    team.refreshControls();
  }});
  const roster = createRoster({db, now});
  center = createCenter({db, now, selection, roster});
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: false,
    businessPairs: selection.pairs, controlPairs: selection.controlPairs,
    changed: () => center.replaceGrants([...grants.byId.keys()].map(id => team.byId(id)))});
  const configure = admins => team.configure(grants, normalizeAdminDevices(admins, grants, ids), null, []);
  configure(['admin']);
  store.directory(ids.map((accountId, index) => ({accountId, name: '项目户' + index})), at - 7_200_000);
  function verify(accountId, time, awemes) {
    const account = store.accounts().find(row => row.accountId === accountId);
    updateAccount(store, account, 'awemes', awemes, time, beijingDay(time));
    store.save(account, flags.awemes);
  }
  verify(ids[0], at, [{awemeId: 'current', name: null}]);
  verify(ids[1], at - 2_000_000, [{awemeId: 'history', name: '历史昵称'}]);
  verify(ids[2], at - 300_000, [{awemeId: 'previous', name: '旧昵称'}]);
  function summary(allowed) {
    const accounts = store.snapshotAccounts().filter(row => allowed.has(row.accountId)).map(({accountId, name, data}) =>
      ({accountId, name, awemes: hasAwemes(data, now()) && !data.awemes.limited ? data.awemes.rows : []}));
    return accounts.length === allowed.size ? {accounts, rooms: []} : null;
  }
  function run(request, id = 'admin', discoveryDirectory = directory) {
    const grant = team.byId(id);
    const checked = new Set(scope);
    return dispatchWorkspace({grant, body: {action: 'workspace', domain: 'selection', request},
      scope: checked, summary, team, selection, center, discoveryDirectory, active: !grant.suspended, available: !!store.verifiedAt(),
      authorize: () => !t.signal.aborted && team.admin(grant, checked) && checked.size === scope.size && checked.isSubsetOf(scope)});
  }
  const path = join(directory, 'catalog.json');
  async function publish(value) {
    await writeFile(path + '.next', JSON.stringify(value), {mode: 0o640});
    await rename(path + '.next', path);
  }
  const accounts = Array.from({length: 51}, (_, index) => ({
    accountId: index < 3 ? ids[index] : String(100_000 + index), name: '中台户' + index,
    previousName: null, changedAt: null, verifiedAt: null, failed: false, awemes: [],
  }));
  Object.assign(accounts[0], {previousName: '更名前', changedAt: at - 120_000, verifiedAt: at - 60_000,
    failed: true, awemes: [{awemeId: 'old', name: '旧关联'}]});
  Object.assign(accounts[2], {verifiedAt: at - 50_000, failed: true, awemes: [{awemeId: 'new', name: '最新昵称'}]});
  Object.assign(accounts[3], {verifiedAt: at - 50_000, awemes: [{awemeId: 'outside', name: ''}]});
  const catalog = {tenant, generatedAt: at - 120_000, expiresAt: at + 1_200_000, accounts};
  await publish(catalog);
  return {run, publish, catalog, directory, path, db, ids, scope, team, selection, center, configure, verify};
}
