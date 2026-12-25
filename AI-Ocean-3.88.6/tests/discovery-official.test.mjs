import assert from 'node:assert/strict';
import test from 'node:test';
import {decodePage} from '../discovery/official.mjs';

const account = '9007199254740993';
const bytes = value => Buffer.from(JSON.stringify(value));
const row = {auth_status: 'AUTHRIZED', aweme_id: '0012_x', aweme_name: '  主播  '};
const page = (list, count = list.length, index = 1) => ({code: 0, data: {advertiser_id: account,
  list, page_info: {page: index, page_size: 100, total_page: Math.ceil(count / 100), total_number: count}}});
const parse = (body, index = 1) => decodePage(bytes(body), {}, account, index);
const refused = error => error.reply?.reason === 'malformed';

test('抖音授权以企业上下文和完整户号校对，保留超过安全整数精度的户号', () => {
  const valid = page([row]);
  const binary = Buffer.from(JSON.stringify(valid).replace(JSON.stringify(account), account));
  const response = decodePage(binary, {}, account, 1);
  assert.deepEqual(response, {pages: 1, total: 1, rows: [{awemeId: row.aweme_id, name: '主播'}]});
  assert.throws(() => decodePage(binary, {}, '9007199254740992', 1), refused);
  assert.throws(() => parse(page([{...row, advertiser_id: '928'}])), refused);
  assert.throws(() => decodePage(Buffer.from([255]), {}, account, 1), refused);
});

test('未授权、未知状态及畸形字段不得解释为空授权', () => {
  for (const field of [{auth_status:'UNKNOWN'}, {auth_status: 'NOT_AUTHRIZED'}, {auth_status:null},
      {aweme_id:1}, {aweme_id:''}, {aweme_id:'x\ny'}, {aweme_name:'abc\0'}]) {
    assert.throws(() => parse(page([{...row,...field}])), refused);
  }
  assert.deepEqual(parse(page([])), {pages: 1, total: 0, rows: []});
});

test('中间页缺行、重复页和超过单户上限的列表均不能进入发布流程', () => {
  assert.throws(() => parse(page([row], 101)), refused);
  assert.throws(() => parse(page([row], 101, 2)), refused);
  assert.throws(() => parse(page([], 1201)), refused);
  assert.equal(parse(page([row], 101, 2), 2).rows.length, 1);
});

test('应用限流、开发者限流与撤权分别产生受控错误，保留上游要求的等待时间', () => {
  for (const [code, headers, wait] of [[429, {'retry-after': '600'}, 600],
      [40100, {'x-ratelimit-dimension':'developer_qpm'}, 300], [40130, {}, 60],
      [40110, {'x-ratelimit-retryin': '120.2'}, 121]]) {
    assert.throws(() => decodePage(bytes({code}), headers, account, 1), e =>
      e.reply.reason === 'limited' && e.reply.retrySeconds === wait);
  }
  for (const code of [401,403]) assert.throws(() => parse({code}), e=>e.reply.reason==='revoked');
});
