import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {rememberCreatedWorkspace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {acquireSqliteOwner} from '../src/dashboard/dashboard-owner.mjs';
import {matchesDatedProjectList, matchesWorkspacePage, projectListAddress} from '../src/orgalpha/desktop-address.mjs';
import {createDesktopBrowser} from '../src/orgalpha/desktop-browser.mjs';
import {checkWorkspace, workspaceGone} from '../src/orgalpha/desktop-browser-worker.mjs';
import {cancelPendingInspection, checkPendingInspection, checkRetirement, desktopRecovery, inspectionPrefix, readPrivateRecord} from '../src/orgalpha/desktop-recovery.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {testOutput} from './test-output.mjs';

const root = resolve(import.meta.dirname, '..');
const results = join(testOutput, '09');
const accountId = '150';
const profileId = '企业甲独立档案';
const day = beijingDay(Date.now());
const scope = {accountId, day, projectId: '700', id: '701', edition: 'task'};
const address = projectListAddress(accountId, day);

function fixture(t) {
  mkdirSync(results, {recursive: true, mode: 0o700});
  const dataDirectory = realpathSync(mkdtempSync(join(results, '浏览器-')));
  t.after(() => rmSync(dataDirectory, {recursive: true}));
  const slots = join(dataDirectory, 'orgalpha-browser');
  mkdirSync(slots, {mode: 0o700});
  const options = {dataDirectory, slots, accountId, profileId};
  const journal = desktopRecovery({...options, create: true});
  const workspace = {profileId, accountId, path: journal.path, spaceName: inspectionPrefix + randomUUID()};
  const entry = {id: 8, name: workspace.spaceName, profileId, ownership: 'agent', createdBy: 'agent', pinned: false};
  const tab = {openedBy: 'agent', targetId: randomUUID(), label: 'p1', url: 'about:blank'};
  return {options, journal, workspace, entry, tab};
}

test('仅承认有日期和完整广告户的列表地址，任务页限定所属项目', () => {
  assert.equal(matchesDatedProjectList(address, accountId, day), true);
  assert.equal(matchesWorkspacePage(address, scope), true);
  assert.equal(matchesWorkspacePage(address + '&uuid=' + randomUUID(), scope), true);
  assert.throws(() => projectListAddress('0150', day));
  assert.throws(() => projectListAddress(accountId, '2020-01-01'));
  for (const invalid of [address.replace('.com/', '.com.invalid/'), address + '#', address.replace('https:', 'http:'),
    address + '&aadvid=' + accountId, address.replace('aadvid=150', 'aadvid=151'), address.split('&st=')[0],
    address.replace(day, '2020-01-01'), address + '&next=other', address.replace('//', '//other@')]) {
    assert.equal(matchesWorkspacePage(invalid, scope), false);
  }
  const drawer = address.replace('/manage?', '/manage/std-drawer/control/700/17/audience?');
  assert.equal(matchesWorkspacePage(drawer, {...scope, inspection: true}), true);
  assert.equal(matchesWorkspacePage(drawer, {...scope, inspection: false}), false);
  assert.equal(matchesWorkspacePage(drawer, {...scope, projectId: '705', inspection: true}), false);
  assert.equal(matchesWorkspacePage(drawer, {...scope, edition: 'standard', inspection: true}), false);
});

test('读取真实工作区记录，拒绝外部工作区、档案冲突、附加页面及账户变化', async t => {
  const {workspace, entry, tab} = fixture(t);
  await rememberCreatedWorkspace(workspace.path, {spaceId: entry.id}, entry, tab);
  const proof = readPrivateRecord(workspace.path);
  const current = {...scope, ...workspace, inspection: true};
  const page = {...tab, url: address};
  checkWorkspace([entry], [tab], proof, current, true);
  checkWorkspace([entry], [page], proof, current, false);
  assert.equal(workspaceGone([entry], proof), false);
  assert.equal(workspaceGone([], proof), true);
  for (const changed of [{pinned: true}, {profileId: '其他'}, {createdBy: 'user'}, {ownership: 'user'}, {id: 9}]) {
    assert.throws(() => checkWorkspace([{...entry, ...changed}], [page], proof, current, false));
    assert.throws(() => workspaceGone([{...entry, ...changed}], proof));
  }
  for (const changed of [{targetId: 'other'}, {openedBy: 'user'}, {label: 'p2'}, {url: projectListAddress('151', day)}]) {
    assert.throws(() => checkWorkspace([entry], [{...page, ...changed}], proof, current, false));
  }
  assert.throws(() => checkWorkspace([entry], [page, page], proof, current, false));
  const foreign = {...entry, id: 9, name: '另一企业只读核对 · ' + randomUUID()};
  assert.throws(() => checkWorkspace([entry, foreign], [page], proof, current, false));
  checkWorkspace([entry, {...foreign, profileId: '其他'}], [page], proof, current, false);
  const externalProof = {...proof, spaceId: foreign.id, spaceName: foreign.name};
  assert.throws(() => checkWorkspace([foreign], [page], externalProof, scope, false));
  assert.throws(() => workspaceGone([], externalProof));
});

test('本机独立进程写入和回收只读工作区，范围、绑定、执行状态和原始地址均须一致', async t => {
  const {options, journal, workspace, entry, tab} = fixture(t);
  const worker = () => {
    const child = spawn(process.execPath, ['--input-type=module'], {cwd: root, stdio: ['pipe', 'ignore', 'inherit']});
    const closed = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null) child.stdin.end();
      await closed;
    });
    return {child, closed};
  };
  const {child, closed} = worker();
  assert.throws(() => journal.start(child.pid, {...workspace, profileId: '其他'}, scope));
  assert.throws(() => journal.start(child.pid, {...workspace, spaceName: '企业甲智擎 · ' + randomUUID()}, scope));
  journal.start(child.pid, workspace, scope);
  const request = {...workspace, ...scope};
  checkPendingInspection(request, journal.binding);
  assert.throws(() => cancelPendingInspection({...request, profileId: '其他'}, journal.binding));
  cancelPendingInspection(request, journal.binding);
  assert.equal(journal.current(), null);
  journal.start(child.pid, workspace, scope);
  for (const change of [{accountId: '151'}, {profileId: '其他'}, {id: '702'}, {spaceName: inspectionPrefix + randomUUID()}]) {
    assert.throws(() => checkPendingInspection({...request, ...change}, journal.binding));
  }
  assert.throws(() => checkPendingInspection(request, randomUUID()));
  await rememberCreatedWorkspace(workspace.path, {spaceId: entry.id}, entry, tab);
  const proof = readPrivateRecord(workspace.path);
  assert.throws(() => cancelPendingInspection(request, journal.binding));
  child.stdin.end(`import {trackWorkspace, readPrivateRecord} from './src/orgalpha/desktop-recovery.mjs';
    const path = ${JSON.stringify(workspace.path)};
    const track = trackWorkspace(path, readPrivateRecord(path), ${JSON.stringify(journal.binding)});
    track('about:blank');
    track(${JSON.stringify(address)});`);
  assert.equal((await closed)[0], 0);
  const previous = journal.current();
  assert.equal(previous.running, false);
  assert.deepEqual(previous.proof, proof);
  assert.throws(() => desktopRecovery({...options, profileId: '其他', create: false}).current());
  const cleanup = worker();
  const record = journal.closing(cleanup.child.pid, previous);
  const watch = {record, parentPid: process.pid, deadline: Date.now() + 15_000};
  checkRetirement(workspace.path, proof, watch, address);
  assert.throws(() => checkRetirement(workspace.path, proof, watch, 'about:blank'));
  assert.throws(() => checkRetirement(workspace.path, proof, {...watch, deadline: 1}, address));
  assert.throws(() => journal.clear(previous));
  cleanup.child.stdin.end();
  assert.equal((await cleanup.closed)[0], 0);
  journal.clear(previous);
  assert.equal(journal.current(), null);
});

test('本地 SQLite 锁与恢复目录均独立，未绑定档案或锁冲突时停止', async t => {
  const {options} = fixture(t);
  const {dataDirectory, slots} = options;
  const busy = acquireSqliteOwner(join(slots, 'orgalpha-inspection.lock'), '锁文件无效');
  const browser = createDesktopBrowser({now: Date.now, profileId, dataDirectory});
  const none = createDesktopBrowser({now: Date.now, profileId: null, dataDirectory});
  const denied = AbortSignal.abort();
  const input = {...scope, signal: new AbortController().signal, recheck: denied.throwIfAborted.bind(denied)};
  try {
    await assert.rejects(none.inspect(input), {status: 403});
    await assert.rejects(browser.inspect(input), {status: 429});
    assert.equal(existsSync(join(dataDirectory, 'desktop-recovery')), true);
    const link = join(dataDirectory, 'alias');
    symlinkSync(slots, link);
    assert.throws(() => desktopRecovery({...options, slots: link, create: false}));
  } finally {
    busy();
    await browser.close();
    await none.close();
  }
  acquireSqliteOwner(join(slots, 'orgalpha-inspection.lock'), '锁文件无效')();
});
