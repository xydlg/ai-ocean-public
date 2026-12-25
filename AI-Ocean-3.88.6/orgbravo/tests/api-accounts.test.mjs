import assert from 'node:assert/strict';
import test from 'node:test';
import {discoverAdvertisers} from '../src/observation/api-accounts.mjs';

const grants = 'oauth2/advertiser/get/';
const customer = 'v3.0/customer_center/account/list/';
const enterprise = 'v3.0/ebp/advertiser_all/list/';
const largeId = '999999999999999999';
const grant = (account_id, account_type, is_valid = true) => ({account_id, account_type, is_valid});

function fixture(steps) {
  const calls = [];
  return {
    calls,
    async get(path, params) {
      const step = steps[calls.length];
      assert.ok(step, '出现额外请求');
      calls.push({path, params});
      assert.equal(path, step[0]);
      if (step[1] instanceof Error) throw step[1];
      return step[1];
    },
  };
}

test('跨直接授权、工作台页码、企业组织游标去重，保留精确户号和每条授权来源', async () => {
  const firstPage = Array.from({length: 100}, (_, i) => ({account_id: i + 1000, account_type: 'AD'}));
  const client = fixture([
    [grants, {list: [
      grant(largeId, 'ADVERTISER'), grant('100', 'CUSTOMER_ADMIN'), grant('200', 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN'),
      grant('100', 'CUSTOMER_ADMIN'), grant('300', 'CUSTOMER_OPERATOR'), grant('400', 'CHILD_AGENT'),
      grant('500', 'ADVERTISER', false), grant('600', 'FUTURE_ROLE'),
    ]}],
    [customer, {accounts: firstPage, page_info: {page: 1, page_size: 100, total_page: 2, total_number: 101}}],
    [customer, {accounts: [{account_id: largeId, account_name: '样例广告户'}],
      page_info: {page: 2, page_size: 100, total_page: 2, total_number: 101}}],
    [enterprise, {accounts: [{account_id: largeId, name: '样例广告户'}], cursor: 'page-2'}],
    [enterprise, {accounts: [{account_id: '800', name: '样例新户'}]}],
    [customer, {accounts: [], page_info: {page: 1, page_size: 100, total_page: 0, total_number: 0}}],
  ]);
  const result = await discoverAdvertisers(client);
  assert.equal(result.advertisers.length, 102);
  const shared = result.advertisers.find(item => item.advertiserId === largeId);
  assert.deepEqual(shared, {advertiserId: largeId, name: '样例广告户', authorizations: [
    {accountId: largeId, accountType: 'ADVERTISER'}, {accountId: '100', accountType: 'CUSTOMER_ADMIN'},
    {accountId: '200', accountType: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN'},
  ]});
  assert.deepEqual(result.authorizations.map(item => [item.status, item.advertiserCount]),
    [['direct', 1], ['expanded', 101], ['expanded', 2], ['expanded', 0], ['unsupported', 0], ['invalid', 0], ['unsupported', 0]]);
  assert.deepEqual(client.calls.map(call => call.params), [
    {}, {account_id: '100', filter: {account_type: 'AD'}, page: 1, page_size: 100},
    {account_id: '100', filter: {account_type: 'AD'}, page: 2, page_size: 100},
    {enterprise_organization_id: '200', account_type: 'AD', query_type: 'TRAVERSE'},
    {enterprise_organization_id: '200', account_type: 'AD', query_type: 'TRAVERSE', cursor: 'page-2'},
    {account_id: '300', filter: {account_type: 'AD'}, page: 1, page_size: 100},
  ]);
});

test('企业组织可返回空的 accounts，客户中心翻页失败或缺失元数据时不能返回部分结果', async () => {
  const empty = fixture([[grants, {list: [grant('10', 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN')]}], [enterprise, {accounts: []}]]);
  assert.deepEqual((await discoverAdvertisers(empty)).advertisers, []);
  for (const [data, err] of [
    [{accounts: []}, /分页/],
    [{accounts: [{account_id: '9'}], page_info: {page: 2, total_page: 2}}, /分页/],
    [{accounts: [{account_id: '9'}], page_info: {page: 1, page_size: 100, total_page: 1, total_number: 2}}, /行数/],
    [{accounts: [{account_id: '9'}], page_info: {page: 1, page_size: 100, total_number: 10001, total_page: 101}}, /10000/],
    [{accounts: [{account_id: '9', account_type: 'LOCAL'}],
      page_info: {page: 1, page_size: 100, total_number: 1, total_page: 1}}, /筛选/],
    [new Error('API 请求被拒绝'), /请求被拒绝/],
  ]) {
    const client = fixture([[grants, {list: [grant('1', 'ADVERTISER'), grant('2', 'CUSTOMER_OPERATOR')]}], [customer, data]]);
    await assert.rejects(discoverAdvertisers(client), err);
  }
  const first = {accounts: [{account_id: '11'}], cursor: 'unchanged'};
  const loop = fixture([[grants, {list: [grant('2', 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN')]}], [enterprise, first],
    [enterprise, {...first, accounts: [{account_id: '12'}]}]]);
  await assert.rejects(discoverAdvertisers(loop), /游标/);
});

test('同一授权跨页重复或中途分页数量变化时拒绝不完整结果', async () => {
  const first = {accounts: [{account_id: '11'}], page_info: {page: 1, page_size: 1, total_page: 2, total_number: 2}};
  for (const [second, reason] of [
    [{accounts: [{account_id: '11'}], page_info: {...first.page_info, page: 2}}, /重复/],
    [{accounts: [{account_id: '12'}], page_info: {...first.page_info, page: 2, total_page: 3, total_number: 3}}, /分页发生变化/],
  ]) {
    const client = fixture([[grants, {list: [grant('1', 'CUSTOMER_ADMIN')]}], [customer, first], [customer, second]]);
    await assert.rejects(discoverAdvertisers(client), reason);
  }
});

test('缺失有效性、无精确 ID、错误结构不能冒充有效广告主；空授权列表允许', async () => {
  for (const entry of [grant(null, 'ADVERTISER'), grant(Number.MAX_SAFE_INTEGER + 1, 'ADVERTISER'),
    {account_id: '1', account_type: 'ADVERTISER'}, {account_id: '2', is_valid: true}]) {
    await assert.rejects(discoverAdvertisers(fixture([[grants, {list: [entry]}]])), TypeError);
  }
  await assert.rejects(discoverAdvertisers(fixture([[grants, {}]])), /列表/);
  assert.deepEqual(await discoverAdvertisers(fixture([[grants, {list: []}]])), {advertisers: [], authorizations: []});
});
