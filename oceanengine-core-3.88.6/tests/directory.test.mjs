import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod, link, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {checkPage, failureStatus, grantKeys, readOfficialIds, selectGrants, verifiedIds} from '../api/directory/official.mjs';
import {maxAgeMs, publish, readVerified, recordFailure} from '../api/directory/snapshot.mjs';

const tenant = 'orgbravo';
const other = 'orgalpha';
const longId = '10000000000000000001';
const workspace = {account_type: 'CUSTOMER_ADMIN', account_id: '51',
  account_name: '示例乙企业有限公司', is_valid: true};
const unrelated = {...workspace, account_id: '13', account_name: '示例甲企业有限公司'};
const direct = {account_type: 'ADVERTISER', account_id: longId, is_valid: true};
const enterprise = {...workspace, account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_OPERATOR'};
const issues = {missing: 0, duplicate: 0, conflicting: 0, invalid_company: 0};
const directory = {advertisers: [
  {advertiserId: longId, company: tenant}, {advertiserId: '12', company: other}, {advertiserId: '7', company: null},
]};

async function state(t) {
  const root = await mkdtemp(join(tmpdir(), 'oe-directory-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

test('按企业选择工作台，同一接口同一工作台只展开一次，保留直授权广告户', () => {
  const list = [workspace, {...workspace, account_type: 'CUSTOMER_OPERATOR'}, unrelated,
    enterprise, {...enterprise, account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN'}, direct, direct,
    {account_type: 'DOUYIN', account_string_id: 'ignored', is_valid: true}];
  const result = selectGrants(tenant, {list});
  assert.deepEqual(result.list.map(x => x.account_id), ['51', '51', longId]);
  assert.deepEqual(selectGrants(other, {list}).list, [unrelated, direct]);
  assert.deepEqual(selectGrants(tenant, {list: [direct]}).list, [direct]);
});

test('带别名的工作台按有效授权展开，最终名单只收录开户主体已核实的本企业广告户', () => {
  const alias = {...workspace, account_name: '投放工作台'};
  assert.deepEqual(selectGrants(tenant, {list: [alias, unrelated]}).list, [alias]);
  assert.deepEqual(verifiedIds(tenant, {directory, issues}), [longId]);
  assert.throws(() => selectGrants(tenant, {list: [{...alias, is_valid: false}]}), {status: 'revoked'});
  assert.throws(() => verifiedIds(tenant, {directory, issues: {...issues, conflicting: 1}}));
});

test('拒绝已撤销、不完整、失精和不受支持的授权，禁止把截断分页视为完整目录', () => {
  for (const data of [{}, {list: []}, {list: [unrelated]}, {list: [direct], has_more: true},
    {list: [direct], page_info: {page: 1, total_page: 2, total_number: 4}},
    {list: [direct, {...workspace, is_valid: false}]}, {list: [workspace, {...direct, is_valid: false}]},
    {list: [{...direct, account_id: Number(longId)}]}, {list: [{...direct, account_id: '0'}]},
    {list: [{...workspace, account_name: ''}]}, {list: [workspace, {}]}]) {
    assert.throws(() => selectGrants(tenant, data));
  }
  assert.throws(() => selectGrants('other', {list: [direct]}));
});

test('同步前后授权范围按角色和 ID 比较，忽略顺序，识别撤销和工作台降权', () => {
  const operator = {...workspace, account_type: 'CUSTOMER_OPERATOR'};
  assert.equal(grantKeys([workspace, direct]), grantKeys([direct, workspace]));
  assert.equal(grantKeys(selectGrants(tenant, {list: [operator, workspace]}).list),
    grantKeys(selectGrants(tenant, {list: [workspace, operator]}).list));
  assert.notEqual(grantKeys([workspace, direct]), grantKeys([direct]));
  assert.notEqual(grantKeys([workspace]), grantKeys([operator]));
  assert.notEqual(grantKeys([workspace]), grantKeys([enterprise]));
  assert.notEqual(grantKeys([direct]), grantKeys([{...direct, account_id: '10000000000000000002'}]));
});

test('工作台分页标志必须一致，每页广告户均须有效，拒绝提前结束和空页续翻', () => {
  const account = {account_id: longId, account_type: 'AD'};
  const page = {page_info: {page: 1, page_size: 100, total_page: 1, total_number: 1}, accounts: [account]};
  assert.equal(checkPage(page, false), page);
  assert.throws(() => checkPage({...page, has_more: true}, false));
  assert.throws(() => checkPage({...page, cursor: 'invalid'}, false));
  assert.throws(() => checkPage({...page, has_more: false, page_info: {...page.page_info, total_page: 2}}, false));
  assert.throws(() => checkPage({...page, accounts: [{...account, is_valid: false}]}, false), {status: 'revoked'});
  assert.throws(() => checkPage({...page, accounts: [{...account, account_id: Number(longId)}]}, false));
  assert.throws(() => checkPage({accounts: [], cursor: 'again'}, true));
  assert.throws(() => checkPage({accounts: [direct], has_more: true}, true));
  assert.throws(() => checkPage({accounts: [direct], has_more: false, cursor: 'again'}, true));
  assert.throws(() => checkPage({accounts: [direct], cursor: ' '}, true));
  assert.deepEqual(checkPage({accounts: [direct], cursor: 'next'}, true).accounts, [direct]);
});

test('开户主体严格隔离，缺失、重复、冲突、空主体和整批无匹配均失败', () => {
  assert.deepEqual(verifiedIds(tenant, {directory, issues}), [longId]);
  assert.deepEqual(verifiedIds(other, {directory, issues}), ['12']);
  assert.throws(() => verifiedIds(tenant, {directory: {advertisers: directory.advertisers.slice(1)}, issues}));
  for (const key of Object.keys(issues)) {
    assert.throws(() => verifiedIds(tenant, {directory, issues: {...issues, [key]: 1}}));
  }
  for (const id of [longId, Number(longId), '', '012', '1'.repeat(21)]) {
    const advertisers = [...directory.advertisers, {advertiserId: id, company: tenant}];
    assert.throws(() => verifiedIds(tenant, {directory: {advertisers}, issues}));
  }
});

test('平台错误仅归类为固定状态，限频、拒绝与其他故障分开处理', () => {
  for (const code of [40100, 40110, 40130]) {
    assert.equal(failureStatus(new Error('API 业务错误（code=' + code + '）')), 'throttled');
  }
  assert.equal(failureStatus(new Error('API HTTP 错误（429）')), 'throttled');
  assert.equal(failureStatus(new Error('API 业务错误（code=40102）')), 'denied');
  assert.equal(failureStatus(new Error('API HTTP 错误（403）')), 'denied');
  assert.equal(failureStatus(new Error('API HTTP 错误（503）')), 'unavailable');
  assert.equal(failureStatus(new Error('内部信息')), 'unavailable');
});

test('授权投影依赖在不匹配的应用打开套接字之前拒绝同步', async () => {
  await assert.rejects(readOfficialIds(tenant, 'unregistered'), {status: 'grant_unavailable'});
});

test('真实文件发布仅包含已核验的最小名单，校验摘要、权限、企业、到期边界和未来时间', async t => {
  const root = await state(t);
  const ids = [longId, '3'];
  const health = await publish(root, tenant, ids);
  assert.deepEqual((await readdir(root)).sort(), ['accounts.json', 'health.json']);
  for (const name of await readdir(root)) assert.equal((await stat(join(root, name))).mode & 0o777, 0o600);
  const text = await readFile(join(root, 'accounts.json'), 'utf8');
  const {generatedAtMs} = health;
  assert.deepEqual(JSON.parse(text), {version: 1, tenant, generatedAtMs, accountIds: ids});
  assert.deepEqual(JSON.parse(await readFile(join(root, 'health.json'), 'utf8')), {
    version: 1, status: 'complete', tenant, generatedAtMs, expiresAtMs: generatedAtMs + maxAgeMs,
    accountCount: 2, sha256: createHash('sha256').update(text).digest('hex'),
  });
  assert.deepEqual(await readVerified(root, tenant), {accountIds: ids, health});
  await assert.rejects(readVerified(root, other));
  await assert.rejects(readVerified(root, tenant, () => generatedAtMs - 1));
  await readVerified(root, tenant, () => generatedAtMs + maxAgeMs - 1);
  await assert.rejects(readVerified(root, tenant, () => generatedAtMs + maxAgeMs));
});

test('无效输出与同步失败保持最近成功名单原样，失败状态阻止继续使用，成功重发后移除已撤销户', async t => {
  const root = await state(t);
  const path = join(root, 'accounts.json');
  await publish(root, tenant, [longId, '3']);
  const before = await readFile(path);
  for (const ids of [[], ['01'], [11], ['1', '1'], ['1'.repeat(21)], [{id: '1'}]]) {
    await assert.rejects(publish(root, tenant, ids));
  }
  for (const status of ['revoked', 'denied', 'empty', 'incomplete', 'grant_unavailable', 'grant_changed',
    'throttled', 'unavailable']) {
    await recordFailure(root, tenant, status);
    assert.equal(JSON.parse(await readFile(join(root, 'health.json'))).status, status);
    assert.deepEqual(await readFile(path), before);
    await assert.rejects(readVerified(root, tenant));
  }
  await assert.rejects(recordFailure(root, tenant, '自定义错误'));
  await publish(root, tenant, ['3']);
  assert.deepEqual((await readVerified(root, tenant)).accountIds, ['3']);
});

test('读端拒绝跨代混用、篡改、不安全权限及软硬链接，写端原子替换不跟随链接', async t => {
  const root = await state(t);
  const path = join(root, 'accounts.json');
  const saved = join(root, 'saved');
  await publish(root, tenant, ['1']);
  const health = await readFile(join(root, 'health.json'));
  await publish(root, tenant, ['2']);
  await writeFile(join(root, 'health.json'), health);
  await assert.rejects(readVerified(root, tenant));
  await publish(root, tenant, ['2']);
  await rename(path, saved);
  await symlink(saved, path);
  await assert.rejects(readVerified(root, tenant));
  await publish(root, tenant, ['3']);
  assert.deepEqual(JSON.parse(await readFile(saved)).accountIds, ['2']);
  await link(path, join(root, 'hard'));
  await assert.rejects(readVerified(root, tenant));
  await rm(join(root, 'hard'));
  await chmod(path, 0o644);
  await assert.rejects(readVerified(root, tenant));
  await chmod(path, 0o600);
  await writeFile(path, (await readFile(path, 'utf8')).replace('"3"', '"4"'));
  await assert.rejects(readVerified(root, tenant));
  await chmod(root, 0o755);
  await assert.rejects(publish(root, tenant, ['5']));
  await assert.rejects(readVerified(root, tenant));
});

test('首次失败只发布失败状态，两家独立目录互不覆盖', async t => {
  const [left, right] = await Promise.all([state(t), state(t)]);
  await Promise.all([publish(left, tenant, [longId]), recordFailure(right, other, 'throttled')]);
  assert.deepEqual(await readdir(right), ['health.json']);
  await assert.rejects(readVerified(right, other));
  assert.deepEqual((await readVerified(left, tenant)).accountIds, [longId]);
});

test('真实进程校验实例及环境后才允许读取授权', () => {
  const script = fileURLToPath(new URL('../api/directory/sync.mjs', import.meta.url));
  for (const args of [[], ['unknown'], [tenant], [other, '--other']]) {
    const result = spawnSync(process.execPath, [script, ...args],
      {env: {OE_TENANT: other, STATE_DIRECTORY: '/tmp'}, encoding: 'utf8', timeout: 5000});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'directory_unavailable\n');
  }
});
