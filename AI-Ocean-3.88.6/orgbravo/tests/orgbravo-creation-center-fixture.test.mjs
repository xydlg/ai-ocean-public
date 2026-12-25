import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {installCreationFixture} from './orgbravo-creation-driver-fixture.test.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const {accountId, host: {roomId, awemeId, name}} = demoAccounts[1];
const accountIds = [accountId];

export async function startCreationCenter(t, options = {}) {
  let clock = options.at ?? Date.UTC(2026, 11, 12, 2);
  const began = Date.now();
  const now = () => clock + (options.realTime ? Date.now() - began : 0);
  const directory = await mkdtemp(join(tmpdir(), 'td-create-center-'));
  const token = randomUUID(), admin = randomUUID(), deviceId = 'operator';
  const devices = [{id: deviceId, tokenHash: digest(token), accountIds, controlAccountIds: accountIds},
    {id: 'admin', tokenHash: digest(admin), accountIds}];
  const sources = await startDemoSources({now, openedAt: clock - (options.elapsedMs ?? 600_000), standalone: true});
  let app;
  t.after(async () => {
    await app?.close();
    await sources.close();
    await rm(directory, {recursive: true, force: true});
  });
  const fixture = await installCreationFixture(t, {directory: join(directory, 'creation'), accountId, awemeId, now,
    ...options.driver});
  const {template, state, rows} = fixture;
  const grant = {grantId: randomUUID(), deviceId, devicePrincipal: digest(deviceId + ':' + devices[0].tokenHash),
    roomId, accountId, edition: options.driver?.edition ?? 'standard', awemeId, templateId: template.templateId,
    fingerprint: template.fingerprint, maxBudgetFen: template.budgetFen, maxBidFen: template.bidFen,
    issuedAt: now(), expiresAt: now() + 900_000, ...options.grant};
  const settings = {directory, now, devices, adminDeviceIds: ['admin'], collectionAccountIds: accountIds,
    write: createLoopbackWriter({appId: orgbravoAppId, now, socketPath: join(directory, 'delivery.sock'),
      port: Number(new URL(sources.url).port)}),
    ocean: sources.ocean, orders: sources.orders, orderNames: {[awemeId]: name}, intervalMs: 3_600_000,
    requireManagedPolicy: true, creationGrants: options.disabled ? [] : [grant]};
  async function restart() {
    await app?.close();
    app = await startCenter(settings);
    await app.center.tick();
  }
  async function control(body, expected = 200, authorization = token) {
    const result = await fetch(app.url + '/api/control', {method: 'POST', redirect: 'error',
      headers: {Authorization: 'Bearer ' + authorization, 'Content-Type': 'application/json'},
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000)});
    const raw = await result.text();
    assert.equal(result.status, expected, raw.slice(0, 256));
    for (const value of [admin, token, digest(admin), digest(token), grant.grantId, grant.devicePrincipal]) {
      assert.ok(!raw.includes(value));
    }
    return JSON.parse(raw);
  }
  await restart();
  const team = {action: 'save', version: 0, name: '测试投手', deviceId, expiresAt: null,
    viewIds: accountIds, controlIds: accountIds, managedIds: options.unmanaged ? [] : accountIds};
  await control({action: 'workspace', domain: 'team', request: team}, 200, admin);
  const policy = {action: 'configure', accountId, roomId, roomLimitFen: 500_000, accountLimitFen: 400_000,
    maxCostFen: 100_000, noOrderMinutes: 10, durationMinutes: 30, ...options.policy};
  if (!options.unmanaged && options.policy !== false) {
    await control({action: 'workspace', domain: 'safety', request: policy});
  }
  return {get app() { return app; }, get url() { return app.url; }, settings, devices, token, admin, now,
    accountId, deviceId, roomId, awemeId, grant, template, directory, state, rows, restart, control,
    setEnabled(enabled) { fixture.db.prepare('UPDATE projects SET enabled=?').run(Number(enabled)); },
    advance(ms) { clock += ms; }};
}
