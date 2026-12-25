import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync} from 'node:fs';
import {runBrowserModule} from '../src/dashboard/platform.mjs';
import {readRoomBrowserBinding, releaseRoomBrowser, withRoomBrowser} from '../src/simple/room-browser-space.mjs';

// The existing macOS source sandbox intentionally omits Ubuntu deployment
// files. A missing adapter in a normal checkout is always a test failure.
const runtime = new URL('../deploy/ubuntu-center/browser/test-runtime.mjs', import.meta.url);
const excluded = Boolean(process.env.OCEANENGINE_TEST_PROJECT_DIR && !existsSync(runtime)) && 'Mac 沙箱未打包 Ubuntu 部署文件';
const {hasTestBrowser, startTestBrowser} = excluded ? {} : await import(runtime);
const noBrowser = excluded || (!hasTestBrowser && '请设置 AI_OCEAN_BROWSER_PLAYWRIGHT 运行真实 Chromium 离线测试');

const roomModule = new URL('../src/simple/room-browser-space.mjs', import.meta.url).href;
const scope = {anchorId: 'offline-room', anchor: '离线双页', company: 'orgbravo', accountId: '90071992547409939'};
const open = (binding, options) => runBrowserModule(roomModule, 'openRoomBrowser', [binding, options], undefined,
  {label: '离线核实双页', timeout: 15_000, maxBuffer: 64 * 1024});
const prepare = binding => open(binding, {prepareOnly: true});

test('Linux 房间跨进程并行读双页，按原编号回收，重启后保护未核实的工作区', {skip:noBrowser}, async t => {
  const {run, restart} = await startTestBrowser(t);
  const directory = async () => JSON.parse(await run('console.log(JSON.stringify(await listTaskSpaces()))'));
  const round = first => withRoomBrowser(scope, async binding => {
    const prepared = await prepare(binding);
    assert.notEqual(prepared.pageTargets.smart, prepared.pageTargets.legacy);
    const reads = await Promise.all(['smart', 'legacy'].map(async readRole => JSON.parse(await run(`
      const {openRoomBrowser} = await import(${JSON.stringify(roomModule)});
      const options = ${JSON.stringify({readRole, prepared})};
      const room = await openRoomBrowser({listTaskSpaces, taskSpace}, ${JSON.stringify(binding)}, options);
      const {page} = await room.checkPage(options.readRole);
      const marker = await page.evaluate(({first, role}) => {
        if (first) document.body.textContent = role;
        return document.body.textContent;
      }, {first: ${first}, role: options.readRole});
      console.log(JSON.stringify([page.label, page.targetId, await page.url(), marker]));
    `))));
    assert.deepEqual(reads, [
      ['p1', prepared.pageTargets.smart, 'about:blank', 'smart'],
      ['p2', prepared.pageTargets.legacy, 'about:blank', 'legacy']
    ]);
    return prepared;
  });

  const first = await round(true);
  assert.deepEqual(await round(false), first);
  // The same worker bindings used by the real switch paths must reject an
  // unverified blank room. Neither edition may navigate or issue a click.
  await withRoomBrowser(scope, async roomBinding => {
    const api = ['listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace'];
    const invoke = (url, method, operation) => runBrowserModule(new URL(url, import.meta.url).href, method, [{
      ...scope, roomBinding, operation, projectId:'7111', promotionId:'7222', edition:'marketing'
    }], undefined, {api, label:'离线核对授权', timeout:10_000, maxBuffer:64 * 1024});
    await assert.rejects(invoke('../src/dashboard/platform-page.mjs','browserStep','click'),
      {code:'EGO_ROOM_CONTROL_UNAVAILABLE'});
    await assert.rejects(invoke('../src/simple/marketing-pair-browser.mjs','runMarketingPairBrowser','managedCommit'),
      {code:'EGO_MARKETING_PAIR_UNAVAILABLE'});
  });
  await withRoomBrowser({...scope, write:true}, async roomBinding => {
    await assert.rejects(runBrowserModule(new URL('../src/simple/room-browser-control.mjs', import.meta.url).href,
      'openRoomSwitchPage', [{roomBinding, accountId:scope.accountId, operation:'click'}], undefined,
      {label:'离线核对前置读取', timeout:10_000, maxBuffer:64 * 1024}), {code:'EGO_ROOM_READ_SCOPE'});
  });
  assert.deepEqual(await round(false), first);
  assert.deepEqual(await releaseRoomBrowser(scope), {status: 'finished', spaceId: first.spaceId});
  assert.deepEqual(await directory(), []);

  const next = await withRoomBrowser(scope, prepare);
  assert.notEqual(next.spaceId, first.spaceId);
  await assert.rejects(withRoomBrowser(scope, binding => open(binding, {readRole: 'smart', prepared: first})),
    {code: 'EGO_ROOM_PROTECTED'});
  const saved = await readRoomBrowserBinding(scope);
  await restart();
  const locked = await directory();
  assert.equal(locked.length, 1);
  const [{id, name, ownership, pinned}] = locked;
  assert.deepEqual([id, name, ownership, pinned], [next.spaceId, saved.spaceName, 'unknown', true]);
  assert.deepEqual(JSON.parse(await run(`
    const lookups = await Promise.allSettled(${JSON.stringify([id, name])}.map(key => taskSpace(key)));
    console.log(JSON.stringify(lookups.map(item => item.status)));
  `)), ['rejected', 'rejected']);
  await assert.rejects(withRoomBrowser(scope, prepare), {code: 'EGO_ROOM_PROTECTED'});
  assert.equal((await releaseRoomBrowser(scope)).status, 'protected');
  assert.deepEqual(await directory(), locked);
  assert.deepEqual(await readRoomBrowserBinding(scope), saved);
});
