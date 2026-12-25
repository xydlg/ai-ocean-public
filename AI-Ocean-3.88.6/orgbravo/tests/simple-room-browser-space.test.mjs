import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {confirmRoomRetirement, openRoomBrowser, readRoomBrowserBinding, releaseRoomBrowser, resolveRoomBrowserProfile,
  retireRoomBrowser, withRoomBrowser} from '../src/simple/room-browser-space.mjs';

const roomModule = new URL('../src/simple/room-browser-space.mjs', import.meta.url).href;
const execute = promisify(execFile);
const base = {anchorId: 'anchor-1', anchor: '主播甲', company: 'orgalpha', accountId: '90071992547409931'};
const second = {...base, company: 'orgbravo', accountId: '90071992547409932'};
const third = {...base, accountId: '90071992547409933'};
const smart = account => `https://ad.oceanengine.com/ad/web/std/manage?aadvid=${account}`;
const legacy = account => `https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=${account}`;
const parent = account => `https://ad.oceanengine.com/promotion/promote-manage/project?aadvid=${account}`;

async function tempHome(t) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-room-space-'));
  const keys = ['CODEX_HOME', 'AI_OCEAN_READ_PROFILE_BINDINGS', 'AI_OCEAN_MANAGED_PROFILE_BINDINGS'];
  const original = new Map(keys.map(key => [key, process.env[key]]));
  process.env.CODEX_HOME = directory;
  for (const key of keys.slice(1)) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, {recursive: true, force: true});
  });
}

function browser() {
  const entries = new Map(), events = [];
  const options = {};
  let nextId = 10;
  function pageFor(spaceId, label) {
    return {spaceId, label, targetId: `${spaceId}-${label}`, openedBy: 'agent', address: 'chrome://newtab/',
      async url() {
        options.pageUrl?.(this);
        return this.address === 'chrome://newtab/' ? 'chrome://new-tab-page/' : this.address;
      },
      async goto(url) { this.address = url; },
      async evaluate(callback, {url}) {
        assert.equal(callback.name, 'cleanDocument');
        assert.equal(url, this.address);
        options.inspect?.(this);
        return !this.editing;
      }};
  }
  function add(name, fields = {}) {
    const id = nextId++;
    const entry = {id, name, ownership: 'agent', createdBy: 'agent', profileId: options.defaultProfile ?? 'default-profile', ...fields};
    const tabs = [pageFor(id, 'p1')];
    if (options.initialAddress) tabs[0].address = options.initialAddress;
    const task = {
      spaceId: id, get name() { return entry.name; }, get ownership() { return entry.ownership; },
      get profileId() { return entry.profileId; },
      page() { assert.fail('必须使用 tabs[].page'); },
      tabs: () => tabs.map(page => ({label: page.label, targetId: page.targetId, openedBy: page.openedBy,
        url: page.directoryUrl ?? page.address, page})),
      newPage() {
        events.push(['newPage', id]);
        if (options.missNewPage) throw new Error('未收到标签创建响应');
        const page = pageFor(id, 'p2');
        tabs.push(page);
        if (options.loseNewPage) throw new Error('未收到标签创建响应');
        return {label: page.label};
      },
      finish(options) {
        assert.deepEqual(options, {keep: []});
        events.push(['finish', id]);
        entries.delete(id);
      }
    };
    const item = {entry, task, tabs};
    entries.set(id, item);
    return item;
  }
  const api = {
    listTaskSpaces: () => [...entries.values()].map(({entry}) => ({...entry})),
    taskSpace(key, profile) {
      events.push(['taskSpace', key, profile]);
      if (typeof key === 'number') return entries.get(key)?.task;
      const found = [...entries.values()].find(({entry}) => entry.name === key);
      if (found) return found.task;
      const made = add(key, profile);
      if (options.loseSpace) throw new Error('未收到空间创建响应');
      return made.task;
    }
  };
  return {api, add, entries, events, options};
}

const run = (fake, scope, fn = room => room, options) => withRoomBrowser(scope, async binding => {
  const wire = JSON.parse(JSON.stringify(binding));
  return fn(await openRoomBrowser(fake.api, wire), wire);
}, options);

const retire = (fake, scope, extra) => releaseRoomBrowser(scope, {
  ...extra, invoke: binding => retireRoomBrowser(fake.api, JSON.parse(JSON.stringify(binding)))
});

async function navigate(room, role, url) {
  const state = await room.beginAccountNavigation(role);
  await state.page.goto(url);
  return room.commitPageAccount(role, {listUrl: url});
}

test('同一主播按稳定 ID 重用双页，保留逐版逐户验证与原列表', async t => {
  await tempHome(t);
  const fake = browser();
  const id = await run(fake, base, async room => {
    assert.equal(room.entry.name, '主播甲-直播间');
    assert.deepEqual(room.previousAccountIds, {smart: null, legacy: null});
    assert.equal(room.pages.smart, room.tabs.smart.page);
    assert.equal(room.pages.legacy, room.tabs.legacy.page);
    assert.equal((await room.checkPage('smart')).freshBlank, true);
    await Promise.all([navigate(room, 'smart', smart(base.accountId)), navigate(room, 'legacy', legacy(base.accountId))]);
    return room.entry.id;
  });
  const first = await readRoomBrowserBinding(base);
  assert.deepEqual([first.pages.smart.label, first.pages.legacy.label], ['p1', 'p2']);
  assert.equal(first.pages.smart.targetId, undefined);
  for (const page of fake.entries.get(id).tabs) page.targetId += '-restored-renderer';
  await run(fake, {...second, anchor: '主播改名'}, async room => {
    assert.equal(room.entry.id, id);
    const before = await room.checkPage('smart');
    assert.equal(before.previousAccountId, base.accountId);
    assert.equal(before.targetPreviouslyVerified, false);
    assert.equal(before.previousListUrl, smart(base.accountId));
    await navigate(room, 'smart', smart(second.accountId));
    assert.equal((await room.checkPage('legacy')).accountId, base.accountId);
  });
  await run(fake, base, async room => {
    const before = await room.checkPage('smart');
    assert.equal(before.accountId, second.accountId);
    assert.equal(before.targetPreviouslyVerified, true);
    assert.equal(before.lastListUrl, smart(base.accountId));
    await navigate(room, 'smart', smart(base.accountId));
  });
  assert.deepEqual(fake.events.filter(event => event[0] === 'newPage'), [['newPage', id]]);
  assert.equal(fake.entries.size, 1);
});

test('同名窗口不被收编，原编号确认消失后按原真实 profile 重新登记', async t => {
  await tempHome(t);
  const fake = browser();
  const unrelated = fake.add('主播甲-直播间', {ownership:'user', createdBy:'user'});
  const one = await run(fake, base);
  assert.notEqual(one.entry.id, unrelated.entry.id);
  assert.match(one.entry.name, /^主播甲-直播间（[0-9a-f]{8}）$/u);
  fake.entries.delete(one.entry.id);
  fake.options.defaultProfile = 'other-default';
  const newer = await run(fake, base);
  assert.equal(newer.entry.name, one.entry.name);
  assert.notEqual(newer.entry.id, one.entry.id);
  const proof = await readRoomBrowserBinding(base);
  assert.equal(proof.previousSpaceId, one.entry.id);
  assert.equal(proof.profileId, one.entry.profileId);
  assert.ok(fake.entries.has(unrelated.entry.id));
});

test('首个空间调用丢回执时不重新提交或按同名认领', async t => {
  await tempHome(t);
  const fake = browser();
  fake.options.loseSpace = true;
  await assert.rejects(run(fake, base), /未收到空间创建响应/u);
  assert.equal((await readRoomBrowserBinding(base)).spaceId, null);
  await assert.rejects(run(fake, base), {code: 'EGO_ROOM_CREATION_UNCERTAIN'});
  assert.deepEqual(await retire(fake, base), {status: 'protected', reason: 'EGO_ROOM_CREATION_UNCERTAIN'});
  assert.deepEqual(fake.events, [['taskSpace', '主播甲-直播间', undefined]]);
});

test('p2 丢回执只接续已核实的净空双标签，缺少 p2 时保护且不再创建', async t => {
  await tempHome(t);
  const delivered = browser();
  delivered.options.loseNewPage = true;
  await assert.rejects(run(delivered, base), /未收到标签创建响应/u);
  assert.equal((await readRoomBrowserBinding(base)).addingLegacy, true);
  const recovered = await run(delivered, base);
  assert.deepEqual([recovered.tabs.smart.label, recovered.tabs.legacy.label], ['p1', 'p2']);
  assert.equal((await readRoomBrowserBinding(base)).addingLegacy, false);
  assert.equal(delivered.events.filter(event => event[0] === 'newPage').length, 1);

  const scope = {...base, anchorId: 'missing-page'};
  const dropped = browser();
  dropped.options.missNewPage = true;
  await assert.rejects(run(dropped, scope), /未收到标签创建响应/u);
  await assert.rejects(run(dropped, scope), {code: 'EGO_ROOM_CREATION_UNCERTAIN'});
  assert.equal(dropped.events.filter(event => event[0] === 'newPage').length, 1);
  assert.equal((await retire(dropped, scope)).status, 'protected');
});

test('读取和调控选择同一 profile，拒绝错误绑定、写入探测和持锁外回放', async t => {
  await tempHome(t);
  const fake = browser();
  assert.equal(resolveRoomBrowserProfile({}, {managed:'managed'}), 'managed');
  assert.equal(resolveRoomBrowserProfile({}, {read:'read', managed:'managed'}), 'read');
  assert.equal(resolveRoomBrowserProfile({write:true}, {read:'both', managed:'both'}), 'both');
  assert.throws(() => resolveRoomBrowserProfile({write:true}, {read:'read'}), {code:'EGO_ROOM_PROFILE_MISMATCH'});
  await assert.rejects(run(fake, base, undefined, {write:true}), {code:'EGO_ROOM_NOT_READY'});
  assert.equal(fake.entries.size, 0);
  const explicit = {...base, profileId:'room-profile'};
  const serial = await run(fake, explicit, async (room, binding) => {
    await assert.rejects(openRoomBrowser(fake.api, {...binding, write:true}), {code:'EGO_ROOM_LOCK_LOST'});
    return binding;
  });
  await assert.rejects(run(fake, base), {code:'EGO_ROOM_PROFILE_MISMATCH'});
  await assert.rejects(run(fake, {...explicit, profileId:'other'}), {code:'EGO_ROOM_PROFILE_MISMATCH'});
  await assert.rejects(openRoomBrowser(fake.api, serial), {code:'EGO_ROOM_LOCK_LOST'});
  assert.equal(fake.entries.size, 1);
});

test('真实户锁和稳定房间锁跨进程生效，不同房间可并行', async t => {
  await tempHome(t);
  const lease = await openAccountSpace(base.accountId);
  try { await assert.rejects(withRoomBrowser(base, () => assert.fail()), {code: 'EGO_ACCOUNT_BUSY'}); }
  finally { await lease.release(); }
  const child = scope => execute(process.execPath, ['--input-type=module', '-e',
    `import {withRoomBrowser} from ${JSON.stringify(roomModule)}; console.log(await withRoomBrowser(${JSON.stringify(scope)},` +
    ' () => "acquired").catch(error => error.code));']);
  await withRoomBrowser(base, async () => {
    assert.equal((await child(second)).stdout.trim(), 'EGO_ROOM_BUSY');
    assert.equal((await child({...second, anchorId: 'other-room'})).stdout.trim(), 'acquired');
  });
  assert.equal((await child(second)).stdout.trim(), 'acquired');
});

test('切户中断后只允许复核登记的目标户，同轮更换 renderer 会中止', async t => {
  await tempHome(t);
  const fake = browser();
  const id = await run(fake, base, async room => {
    await navigate(room, 'smart', smart(base.accountId));
    return room.entry.id;
  });
  await run(fake, second, async room => {
    await room.beginAccountNavigation('smart');
    await room.pages.smart.goto(smart(second.accountId));
  });
  await run(fake, third, async room => {
    const view = await room.checkPage('smart');
    assert.equal(view.pendingAccountId, second.accountId);
    assert.equal(view.previousAccountId, base.accountId);
    await assert.rejects(room.beginAccountNavigation('smart'), {code: 'EGO_ROOM_NAVIGATION_PENDING'});
  });
  await run(fake, second, async room => {
    await room.commitPageAccount('smart', {listUrl: smart(second.accountId)});
    fake.entries.get(id).tabs[0].targetId = 'changed-during-browser-invocation';
    await assert.rejects(room.checkPage('smart'), {code: 'EGO_ROOM_PROTECTED'});
  });
  fake.entries.get(id).tabs[0].address = smart(third.accountId);
  await assert.rejects(run(fake, second), {code: 'EGO_ROOM_PAGE_SCOPE'});
});

test('刷新后的同户 UUID 与目录短暂不同可以回读，异户地址立即保护', async t => {
  await tempHome(t);
  const fake = browser(), retained = smart(base.accountId) + '&filter=%7B%7D';
  const updated = retained + '&uuid=00000000-0000-4000-8000-000000007024';
  await run(fake, base, async room => {
    await navigate(room, 'smart', retained);
    const page = room.pages.smart;
    page.address = updated;
    page.directoryUrl = retained;
    fake.options.pageUrl = page => { delete page.directoryUrl; };
    assert.equal((await room.checkPage('smart', {clean:true})).tab.url, updated);
    await room.commitPageAccount('smart', {listUrl:retained});
    assert.equal((await room.checkPage('smart')).lastListUrl, updated);
    page.address = smart(second.accountId);
    page.directoryUrl = updated;
    await assert.rejects(room.checkPage('smart'), {code:'EGO_ROOM_PAGE_SCOPE'});
  });
});

test('标准版父项目借位持久登记，恢复其他户本轮读之前验证旧原页', async t => {
  await tempHome(t);
  const fake = browser(), tracked = smart(base.accountId) + '&filter=%7B%7D';
  await run(fake, base, async room => {
    await navigate(room, 'smart', tracked);
    await navigate(room, 'legacy', legacy(base.accountId));
    const borrowed = await room.beginLegacyProject();
    assert.equal(borrowed.restoreUrl, tracked);
    await room.pages.smart.goto(parent(base.accountId));
    await assert.rejects(room.checkPage('smart'), {code: 'EGO_ROOM_PAGE_SCOPE'});
  });
  await run(fake, second, async room => {
    const loan = await room.checkPage('smart', {allowLegacyProject:true, clean:true});
    assert.equal(loan.route, 'legacyProject');
    assert.equal(loan.temporary.accountId, base.accountId);
    await assert.rejects(room.beginAccountNavigation('legacy'), {code:'EGO_ROOM_NAVIGATION_PENDING'});
    await loan.page.goto(tracked.replace('%7B%7D', '%7B%22changed%22%3Atrue%7D'));
    await assert.rejects(room.endLegacyProject(), {code:'EGO_ROOM_PROTECTED'});
    await loan.page.goto(loan.temporary.restoreUrl + '&uuid=00000000-0000-4000-8000-000000007024');
    await room.endLegacyProject();
    await navigate(room, 'smart', smart(second.accountId));
  });
  assert.equal((await readRoomBrowserBinding(base)).temporary, null);
});

test('回收只结束当轮再次证实两页干净的登记空间，保护人工接管、抽屉和编辑', async t => {
  await tempHome(t);
  const fake = browser();
  assert.deepEqual(await retire(fake, base), {status: 'absent'});
  const id = await run(fake, base, async room => {
    await navigate(room, 'smart', smart(base.accountId));
    await navigate(room, 'legacy', legacy(base.accountId));
    return room.entry.id;
  });
  const {entry, tabs} = fake.entries.get(id);
  assert.deepEqual(await retire(fake, base, {canRelease:() => false}), {status:'protected', reason:'EGO_ROOM_STILL_REQUIRED'});
  tabs[1].address += '#drawer_target_id=123456';
  await run(fake, base, async room => {
    assert.equal((await room.checkPage('legacy')).route, 'legacyDrawer');
    await assert.rejects(room.checkPage('legacy', {clean:true}), {code:'EGO_ROOM_PAGE_DIRTY'});
  });
  assert.equal((await retire(fake, base)).status, 'protected');
  tabs[1].address = legacy(base.accountId);
  tabs[0].editing = true;
  assert.equal((await retire(fake, base)).status, 'protected');
  tabs[0].editing = false;
  fake.options.inspect = () => { entry.ownership = 'agentDelegatedToUser'; };
  assert.equal((await retire(fake, base)).status, 'protected');
  assert.ok(fake.entries.has(id));
  assert.equal(fake.events.filter(event => event[0] === 'finish').length, 0);
  delete fake.options.inspect;
  entry.ownership = 'agent';
  assert.deepEqual(await retire(fake, base), {status: 'finished', spaceId: id});
  assert.deepEqual(await retire(fake, base), {status: 'gone', spaceId: id});
});

test('回收等待目录移除原编号，丢回执时也只发送一次关闭', async t => {
  await tempHome(t);
  const fake = browser();
  const {entry, task} = await run(fake, base);
  const finish = task.finish, list = fake.api.listTaskSpaces;
  let laggingPolls = 0;
  task.finish = options => {
    finish(options);
    throw new Error('关闭回执丢失');
  };
  fake.api.listTaskSpaces = () => {
    const spaces = list();
    return spaces.some(item => item.id === entry.id) || laggingPolls++ >= 2 ? spaces : [...spaces, entry];
  };
  assert.deepEqual(await retire(fake, base), {status: 'gone', spaceId: entry.id});
  assert.equal(laggingPolls, 3);
  assert.deepEqual(fake.events.filter(event => event[0] === 'finish'), [['finish', entry.id]]);
});

test('关闭后目录先显示控制权变化、随后移除原编号时只读确认消失', async t => {
  await tempHome(t);
  const fake = browser();
  const {entry} = await run(fake, base);
  const list = fake.api.listTaskSpaces;
  let laggingPolls = 0;
  fake.api.listTaskSpaces = () => {
    const spaces = list();
    return spaces.some(item => item.id === entry.id) || laggingPolls++ >= 2 ? spaces : [...spaces, {...entry, ownership:'user'}];
  };
  assert.deepEqual(await retire(fake, base), {status:'gone', spaceId:entry.id});
  assert.equal(laggingPolls, 3);
  assert.deepEqual(fake.events.filter(event => event[0] === 'finish'), [['finish', entry.id]]);
  assert.deepEqual(fake.events.at(-1), ['finish', entry.id]);
});

test('回收后原编号转为人工控制且仍在目录时返回保护阶段', async t => {
  await tempHome(t);
  const fake = browser();
  const {entry, task} = await run(fake, base);
  const finish = task.finish;
  task.finish = options => {
    finish(options);
    fake.entries.set(entry.id, {entry: {...entry, ownership: 'agentDelegatedToUser'}});
  };
  const verify = (binding, spaceId) => confirmRoomRetirement(fake.api, binding, spaceId);
  assert.deepEqual(await retire(fake, base, {verify}), {status:'protected', spaceId:entry.id, reason:'EGO_ROOM_PROTECTED',
    stage:'回收后目录控制权或保留状态'});
  assert.deepEqual(fake.events.filter(event => event[0] === 'finish'), [['finish', entry.id]]);
  assert.deepEqual(fake.events.at(-1), ['finish', entry.id]);
});

test('关闭回执成功但原 worker 仍能看到编号时，在房间锁内另行只读确认', async t => {
  await tempHome(t);
  const fake = browser();
  const {entry, task} = await run(fake, base);
  const finish = task.finish;
  task.finish = options => {
    finish(options);
    fake.entries.set(entry.id, {entry: {...entry, ownership: 'user'}});
  };
  let checks = 0;
  const verify = async (binding, spaceId) => {
    checks++;
    await assert.rejects(withRoomBrowser(second, () => assert.fail()), {code:'EGO_ROOM_BUSY'});
    fake.entries.delete(entry.id);
    return confirmRoomRetirement({listTaskSpaces:fake.api.listTaskSpaces}, binding, spaceId);
  };
  assert.deepEqual(await retire(fake, base, {verify}), {status:'gone', spaceId:entry.id});
  assert.equal(checks, 1);
  assert.deepEqual(fake.events.filter(event => event[0] === 'finish'), [['finish', entry.id]]);
  assert.deepEqual(fake.events.at(-1), ['finish', entry.id]);
});
