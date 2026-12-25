import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function freshCenter(t, company, start, standalone) {
  const load = module => import('../' + company + '/src/' + company + '/' + module + '.mjs');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {startCenter} = await load('server');
  const {centerState, callCenter} = await load('client-center');
  const {centerConnection} = await load('client-config');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const directory = await mkdtemp(join(tmpdir(), 'v382-fresh-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
  let time = start;
  const now = () => time ?? Date.now();
  const source = await startDemoSources({now, openedAt: start - 600_000, standalone});
  assert.equal(new URL(source.url).hostname, '127.0.0.1');
  resources.defer(source.close);
  const ids = demoAccounts.map(row => row.accountId);
  const [a, b] = ids, {awemeId, roomId} = demoAccounts[0].host;
  const tokens = new Map(['admin', 'operator', 'reader'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...tokens].map(([id, token]) => ({id, accountIds: id === 'reader' ? [a] : ids,
    controlAccountIds: id === 'operator' ? ids : [], tokenHash: createHash('sha256').update(token).digest('hex')}));
  const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now,
    port: Number(new URL(source.url).port), socketPath: join(directory, 'disabled.sock')});
  const service = await startCenter({directory: join(directory, 'center'), now, devices, collectionAccountIds: ids,
    adminDeviceIds: ['admin'], liveSelection: true, ocean: source.ocean, write, intervalMs: 3_600_000,
    anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} :
      {adScope: 'account'})});
  resources.defer(service.close);
  assert.equal(new URL(service.url).hostname, '127.0.0.1');
  const connection = id => centerConnection(service.url, tokens.get(id));
  const admin = connection('admin'), operator = connection('operator'), reader = connection('reader');
  const signal = AbortSignal.timeout(60_000);
  const select = request => callCenter(admin, '/api/control', {action: 'workspace', domain: 'selection', request}, signal);
  const detail = accountId => centerState(operator, signal, accountId);
  const control = request => callCenter(operator, '/api/control', request, signal);
  await service.center.tick();
  await select({action: 'refresh', all: true});
  await service.center.tick();
  await select({action: 'save', version: 0, awemeId, enabled: true, accountIds: [a, b]});
  await service.center.tick();
  await callCenter(operator, '/api/watch', {accountIds: [a, b]}, signal);
  time = start + 10_000;
  await service.center.tick();
  await callCenter(operator, '/api/refresh', {accountIds: [b]}, signal);
  time = start + 15_000;
  await service.center.tick();
  const target = async accountId => {
    const view = await detail(accountId);
    const account = view.accounts.find(row => row.accountId === accountId);
    return {roomId, accountId, edition: 'standard', id: account.detail.standard[0].id, enabled: false};
  };
  const receipts = () => service.db.prepare('SELECT requestId, accountId, state, sentAt FROM td_control_receipt ORDER BY rowid').all();
  resources.defer(() => assert.ok(receipts().every(row => row.sentAt === null)));
  return {a, b, roomId, now, at: offset => { time = start + offset; }, directory, load, receipts, detail, target, control,
    restricted: () => centerState(reader, signal, 'summary'),
    async refresh() {
      await callCenter(operator, '/api/refresh', {accountIds: [a]}, signal);
      await service.center.tick();
    },
    async web() {
      time = null;
      const {startClient} = await load('client');
      const client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: service.url,
        token: tokens.get('operator'), gptSource: 'local'});
      resources.defer(client.close);
      return client.url;
    }};
}
