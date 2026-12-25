import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {releaseBrowserWorkspaces} from '../src/simple/browser-workspaces.mjs';
import {readLegacySpace} from '../src/dashboard/readonly-browser-space.mjs';
import {readInventorySpace} from '../src/dashboard/target-inventory.mjs';
import {rememberCreatedWorkspace, retireCreatedWorkspaces} from
  '../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';

const accountId = '90071992547409931';
const company = 'orgalpha';
const pageUrl = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + accountId;
const scope = id => ({id, name: '本轮专用窗口 ' + id, profileId: 'fixture-profile', ownership: 'agent',
  createdBy: 'agent', pinned: false});
const tabFor = id => ({url: pageUrl, label: 'p1', targetId: 'target-' + id, openedBy: 'agent'});
const proofFor = id => ({spaceId: id, spaceName: scope(id).name, profileId: scope(id).profileId,
  label: 'p1', targetId: tabFor(id).targetId});

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), 'simple-retire-fixture-'));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

test('按首次空白标签留下完整回执，不接管旧编号、用户页或置顶窗口', async t => {
  const directory = await temp(t);
  const path = join(directory, 'receipt.json');
  const task = {spaceId: 7};
  const entry = scope(7);
  const blank = {...tabFor(7), url: 'chrome://newtab/'};
  for (const [candidate, tab] of [
    [{...entry, createdBy: 'user'}, blank],
    [{...entry, pinned: true}, blank],
    [entry, {...blank, openedBy: 'unknown'}],
    [entry, {...blank, targetId: ''}],
    [entry, {...blank, url: pageUrl}],
  ]) await rememberCreatedWorkspace(path, task, candidate, tab);
  await assert.rejects(readFile(path, 'utf8'), {code: 'ENOENT'});
  await rememberCreatedWorkspace(path, task, entry, blank);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), proofFor(7));
});

test('回收使用编号和原标签，两次核对账户、窗口所有权与页面编辑状态', async () => {
  const entries = new Map([1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => [id, scope(id)]));
  entries.set(2, {...scope(2), ownership: 'user'});
  entries.set(7, {...scope(7), pinned: true});
  entries.set(9, {...scope(9), profileId: 'some-other-profile'});
  const opened = [], closed = [];
  const api = {
    listTaskSpaces: () => [...entries.values()],
    taskSpace(id) {
      assert.equal(typeof id, 'number');
      opened.push(id);
      const {name, ownership} = entries.get(id);
      const tab = tabFor(id);
      return {
        spaceId: id, name, ownership,
        tabs: () => id === 3 ? [{...tab, targetId: 'other-target'}] :
          id === 5 ? [{...tab, url: pageUrl + '1'}] :
          id === 8 ? [tab, {...tab, label: 'other', openedBy: 'unknown'}] : [tab],
        page(label) {
          assert.equal(label, 'p1');
          return {evaluate(_check, expected) {
            assert.equal(expected.url, pageUrl);
            if (id === 6) entries.set(id, {...scope(id), ownership: 'agentDelegatedToUser'});
            return id !== 4;
          }};
        },
        finish(options) {
          assert.deepEqual(options, {keep: []});
          assert.equal(entries.get(id).ownership, 'agent');
          closed.push(id);
        },
      };
    },
  };
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    const result = await retireCreatedWorkspaces(api, accountId, [{role: 'zhiqing', proof: proofFor(id)}]);
    assert.deepEqual(result, [{role: 'zhiqing', status: id === 1 ? 'finished' : id === 10 ? 'gone' : 'protected'}]);
  }
  assert.deepEqual(opened, [1, 3, 4, 5, 6, 8]);
  assert.deepEqual(closed, [1]);
});

test('关闭旧工作区后只释放同一 read-only 智擎登记，保留人工登记并支持下次重建', async t => {
  const dir = await temp(t);
  const pathname = role => join(dir, role + '.json');
  const saved = [];
  let opened = 0, released = 0, retirements = 0;
  const oneAccount = {company, accountId};
  const options = {
    async openSpace(id) {
      assert.equal(id, accountId);
      opened++;
      return {record: {spaceId: 1, spaceName: scope(1).name, retained: opened === 2},
        save: value => saved.push(value), creationPath: pathname('creating'), release: () => { released++; }};
    },
    pathFor: ({role}) => pathname(role),
    async invoke(id, receipts) {
      retirements++;
      assert.equal(id, accountId);
      assert.deepEqual(receipts, [{role: 'zhiqing', proof: proofFor(1)}]);
      return [{role: 'zhiqing', status: 'finished'}];
    },
  };
  for (let i = 0; i < 2; i++) {
    await writeFile(pathname('zhiqing'), JSON.stringify(proofFor(1)));
    await releaseBrowserWorkspaces(oneAccount, options);
    await assert.rejects(readFile(pathname('zhiqing'), 'utf8'), {code: 'ENOENT'});
  }
  assert.deepEqual(saved, [{spaceId: null, spaceName: scope(1).name, preferredName: undefined, retained: false}]);
  assert.equal(released, 2);
  assert.equal(retirements, 1, '已保留给用户的登记不调用 Ego 回收');
});

test('旧标准版和盘点空间只在成功读取前后同一干净标签时接续回执', async t => {
  const directory = await temp(t);
  const statDate = '2026-12-09';
  const validReads = {
    legacy: {accountId, edition: '旧版', fullData: true, spendFilterMinFen: 10, units: [], totalCount: 0},
    inventory: {accountId, statDate, projects: [], projectEvidence: {complete: true, total: 0}},
  };
  for (const [role, reader, label] of [
    ['legacy', readLegacySpace, '标准版只读'], ['inventory', readInventorySpace, '智擎定向任务盘点'],
  ]) {
    const entry = scope(12);
    const tab = {...tabFor(entry.id), url: role === 'legacy' ?
      'https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=' + accountId : pageUrl};
    const bindingPath = join(directory, role + '.binding.json');
    const path = join(directory, role + '.receipt.json');
    const fingerprint = label + ' · ' + accountId + ' · aaaaaaaa-0000-0000-0000-000000000000';
    const request = {accountId, statDate, spaceName: fingerprint, spaceBinding: {path: bindingPath, names: [entry.name]},
      workspaceReceiptPath: path};
    const saved = {fingerprint, spaceId: entry.id, spaceName: entry.name, profileId: entry.profileId};
    const read = validReads[role];
    let count = 0, scopeId = tab.targetId, editing = false;
    const task = {spaceId: entry.id, name: entry.name, ownership: 'agent', tabs: () => [{...tab, targetId: scopeId}],
      page: () => ({evaluate: (_, {url, listOnly}) => url === tab.url && listOnly && !editing})};
    const api = {listTaskSpaces: () => [entry], taskSpace(id) {
      assert.equal(id, entry.id, '只用私有绑定中的数字编号');
      return task;
    }};
    async function attempt(run = () => read) {
      return reader(api, request, async () => {
        count++;
        await assert.rejects(readFile(path), {code: 'ENOENT'});
        return run();
      });
    }
    await writeFile(bindingPath, JSON.stringify(saved));
    await assert.rejects(attempt(() => { throw new Error('只读失败'); }), /只读失败/u);
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    await attempt(() => { scopeId = 'changed-target'; return read; });
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    scopeId = tab.targetId;
    await attempt(() => { editing = true; return read; });
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    editing = false;
    await writeFile(bindingPath, JSON.stringify({...saved, profileId: null}));
    await attempt();
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    await writeFile(bindingPath, JSON.stringify(saved));
    await attempt();
    assert.equal(count, 5);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), proofFor(12));
  }
});
