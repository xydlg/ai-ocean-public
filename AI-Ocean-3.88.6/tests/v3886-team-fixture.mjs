import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const hash = token => createHash('sha256').update(token).digest('hex');
export const empty = {viewIds: [], controlIds: [], managedIds: []};
export const revoke = {action: 'save', deviceId: 'desk', version: 1, name: '早班', expiresAt: null, revokeAll: true, ...empty};

export async function openTeam(t, company) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {demoAccounts, startDemoSources, demoAnchorLabels} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {preferenceWorkspace} = await import('../' + company + '/scripts/' + company + '-preferences.mjs');
  const {startCenter} = await load('server');
  const {centerConnection} = await load('client-config');
  const {callCenter, centerState} = await load('client-center');
  const {createLoopbackWriter} = await load('writer');
  const {devicePrincipal} = await load('server-config');
  const protocol = await load('spi-protocol');
  const directory = await mkdtemp(join(tmpdir(), 'team3886-'));
  const token = randomUUID(), desk = randomUUID();
  const ids = demoAccounts.map(row => row.accountId);
  const [b, c, a] = ids, {host: hidden} = demoAccounts[2], {host: live} = demoAccounts[0];
  const devices = [{id: 'admin', accountIds: ids, tokenHash: hash(token)},
    {id: 'desk', accountIds: ids, controlAccountIds: ids, tokenHash: hash(desk)}];
  const now = Date.now;
  let source, center, workspace;
  t.after(async () => {
    await center?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
  });
  source = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
  assert.equal(new URL(source.url).hostname, '127.0.0.1');
  const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now,
    port: Number(new URL(source.url).port), socketPath: join(directory, 'disabled.sock')});
  async function restart() {
    await center?.close();
    center = await startCenter({directory: join(directory, 'center'), devices, adminDeviceIds: ['admin'],
      collectionAccountIds: ids, liveSelection: true, now, intervalMs: 3_600_000, ocean: source.ocean, write,
      anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} :
        {adScope: 'account'})});
    assert.equal(new URL(center.url).hostname, '127.0.0.1');
    workspace = preferenceWorkspace({directory, token, centerUrl: center.url});
    await center.center.tick();
  }
  const connection = () => centerConnection(center.url, desk);
  const control = body => callCenter(connection(), '/api/control', body, t.signal);
  const direct = request => callCenter(centerConnection(center.url, token), '/api/control',
    {action: 'workspace', domain: 'team', request}, t.signal);
  const call = async (domain, request) => (await workspace.dispatch({domain, request}, t.signal, {})).data;
  const team = request => call('team', request);
  const preview = request => team({...request, action: 'preflight'});
  const list = () => team({action: 'list'});
  const row = async () => (await list()).operators.find(op => op.deviceId === 'desk');
  const stored = () => JSON.parse(center.db.prepare("SELECT policy FROM td_team_operator WHERE deviceId='desk'").get().policy);
  const overview = async () => (await control({action: 'workspace', domain: 'overview', request: {action: 'read'}})).data.operator;
  function rotate() {
    devices[1].tokenHash = hash(randomUUID());
    center.replaceDevices(devices, write, {adminDeviceIds: ['admin'], stopLossAccountIds: []});
  }
  async function select(host, accountIds, enabled) {
    const {version} = await call('selection', {action: 'list'});
    await call('selection', {action: 'save', awemeId: host.awemeId, version, enabled, accountIds});
    await center.center.tick();
  }
  const toggle = enabled => select(hidden, [a], enabled);
  const toggleLive = enabled => select(live, [b, c], enabled);
  const visible = {viewIds: [b, c], controlIds: [b, c], managedIds: [b, c]};
  const linked = {...revoke, version: 0, revokeAll: false, ...visible,
    viewAwemeIds: [hidden.awemeId], controlAwemeIds: [hidden.awemeId], managedAwemeIds: [hidden.awemeId]};
  await restart();
  await call('selection', {action: 'refresh', all: true});
  await center.center.tick();
  await toggle(true);
  await toggleLive(true);
  await preview(linked);
  await team(linked);
  assert.equal((await row()).bindings.length, 3);
  await toggle(false);
  assert.deepEqual((await row()).viewIds, visible.viewIds);
  return {a, b, c, visible, live, hidden, now, token, directory, ids, load, list, row, stored, team, preview, direct, control, overview,
    toggle, toggleLive, restart, rotate, principal: () => devicePrincipal(devices[1]), get center() { return center; },
    detail: id => centerState(connection(), t.signal, id)};
}
