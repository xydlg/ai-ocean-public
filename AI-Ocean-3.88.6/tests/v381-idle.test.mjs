import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const now = () => Date.UTC(2026, 11, 22, 4);
const token = () => randomBytes(32).toString('base64url');

for (const company of ['orgbravo', 'orgalpha']) {
  const source = name => import(`../${company}/src/${company}/${name}.mjs`);
  const script = name => import(`../${company}/scripts/${company}-${name}.mjs`);
  const {clientBuild, inspectClient, existingClient} = await source('client-config');
  const {legacyClientStatus} = await source('update-idle');
  const {startClient} = await source('client');
  const {startCenter} = await source('server');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await script('demo-data');
  const {desktopFiles, readSources, writeRelease} = await script('release-files');
  const {specification} = await script('mac-build');

  async function desktop(root, build, files) {
    const contents = join(root, build, 'Contents');
    const resources = join(contents, 'Resources');
    const directory = join(resources, 'Desktop');
    await mkdir(resources, {recursive: true});
    await writeRelease(directory, files);
    const args = ['--version', build, '--out', join(root, 'out')];
    if (company === 'orgalpha') args.push('--desktop', directory);
    await writeFile(join(contents, 'Info.plist'), specification(args).plist);
    const load = name => import(pathToFileURL(join(directory, 'src', company, name + '.mjs')));
    const config = await load('client-config');
    assert.equal(config.clientBuild, build);
    return {startClient: (await load('client')).startClient, inspectClient: config.inspectClient};
  }

  const oldBuilds = ['3.80.0', '3.81.0', '3.82.0', '3.83.0', '3.83.1', '3.84.0', '3.84.1', '3.85.0', '3.85.1', '3.86.0', '3.87.0'];
  for (const oldBuild of oldBuilds) test(company + ' 3.88 核实 ' + oldBuild + ' 旧服务与设备空闲状态，旧服务退出后才复用同版', async t => {
    const cleanup = new AsyncDisposableStack();
    t.after(() => cleanup.disposeAsync());
    const root = await realpath(await mkdtemp(join(tmpdir(), 'v381-idle-')));
    cleanup.defer(() => rm(root, {recursive: true, force: true}));
    const files = await desktopFiles(await readSources([]));
    const previous = await desktop(root, oldBuild, files);
    const sources = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
    cleanup.defer(sources.close);
    const tokens = [token(), token()];
    const devices = tokens.map((value, i) => ({id: 'idle-' + i, accountIds: [demoAccounts[i * 2].accountId],
      tokenHash: createHash('sha256').update(value).digest('hex')}));
    const center = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port: 0, now, devices,
      collectionAccountIds: demoAccounts.map(row => row.accountId), intervalMs: 3_600_000, ocean: sources.ocean,
      anchorLabels: demoAnchorLabels, adScope: 'account', orders: sources.orders});
    cleanup.defer(center.close);
    await center.center.tick();
    const config = i => ({directory: join(root, devices[i].id), port: 0, centerUrl: center.url, token: tokens[i], now});
    const live = await previous.startClient(config(0));
    cleanup.defer(live.close);
    const ended = await previous.startClient(config(1));
    cleanup.defer(ended.close);
    const running = {...config(1), port: Number(new URL(ended.url).port)};
    assert.equal(clientBuild, '3.88.6');
    assert.deepEqual(await previous.inspectClient(running), {build: oldBuild, url: ended.url});
    assert.deepEqual(await inspectClient(running), {build: oldBuild, url: null});
    assert.equal(await existingClient(running), null);
    for (const change of [{token: tokens[0]}, {directory: config(0).directory}, {profileId: 'other'}, {port: 65536}]) {
      assert.equal(await inspectClient({...running, ...change}), null);
    }
    const busy = await legacyClientStatus(live.url, now);
    assert.equal(busy.live, true);
    assert.equal(busy.idle, false);
    assert.equal(await live.prepareUpdate(), false);
    assert.deepEqual(await legacyClientStatus(ended.url, now),
      {idle: true, live: false, automatic: false, operations: false, unknown: false});
    assert.equal((await legacyClientStatus('http://127.0.0.1:0' + running.port, now)).unknown, true);
    const stale = await legacyClientStatus(ended.url, () => now() + 300_000);
    assert.equal(stale.unknown, true);
    assert.equal(stale.idle, false);
    assert.equal(await ended.prepareUpdate(), true);
    await ended.close();
    for (const build of ['3.80.1', '3.83.2', '3.85.2', '3.86.1', '3.87.1']) {
      const other = await desktop(root, build, files);
      const unlisted = await other.startClient(running);
      cleanup.defer(unlisted.close);
      assert.deepEqual(await other.inspectClient(running), {build, url: unlisted.url});
      assert.equal(await inspectClient(running), null);
      await unlisted.close();
    }
    const current = await startClient(running);
    cleanup.defer(current.close);
    assert.equal(current.url, ended.url);
    assert.deepEqual(await inspectClient(running), {build: clientBuild, url: current.url});
    assert.equal(await existingClient(running), current.url);
    await center.close();
    assert.equal((await legacyClientStatus(current.url, now)).unknown, true);
    assert.equal(await current.prepareUpdate(), false);
  });
}
