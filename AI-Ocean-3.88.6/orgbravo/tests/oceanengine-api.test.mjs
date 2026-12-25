import assert from 'node:assert/strict';
import test from 'node:test';
import { createOceanEngineClient } from '../src/observation/oceanengine-api.mjs';
import { readMetrics } from '../src/observation/api-daily.mjs';

const accessToken = 'test-A+B/==';
const advertiserPath = 'oauth2/advertiser/get/';
const v3Paths = ['v3.0/customer_center/account/list/', 'v3.0/ebp/advertiser_all/list/', 'v3.0/report/custom/config/get/', 'v3.0/report/custom/get/'];
const client = (fetchImpl, options) => createOceanEngineClient({ accessToken, fetchImpl, ...options });

test('固定只读接口在正确位置携带令牌，复杂参数使用 JSON 编码', async () => {
  const params = { fields: ['stat_cost', 'show_cnt'], filtering: { ids: ['9012345678901234567'] }, page: 2 };
  for (const path of [advertiserPath, ...v3Paths]) {
    const api = client(async (url, request) => {
      assert.equal(url.origin, 'https://api.oceanengine.com');
      assert.equal(url.pathname, '/open_api/' + path);
      assert.equal(request.method, 'GET');
      assert.equal(request.redirect, 'error');
      assert.equal(url.searchParams.get('access_token'), path === advertiserPath ? accessToken : null);
      const headers = new Headers(request.headers);
      assert.equal(headers.get('Access-Token'), path === advertiserPath ? null : accessToken);
      assert.deepEqual(JSON.parse(url.searchParams.get('fields')), params.fields);
      assert.deepEqual(JSON.parse(url.searchParams.get('filtering')), params.filtering);
      assert.equal(url.searchParams.get('page'), '2');
      return Response.json({ code: 0, data: { list: [] } });
    });
    assert.deepEqual(await api.get(path, params), { list: [] });
  }
});

test('长数字 ID 按平台原文精确返回，计数和小数保留；无法解释的数字 ID 拒收', async () => {
  const api = client(async () => new Response(
    '{"code":0,"data":{"id":6,"advertiser_id":9012345678901234567,"advertiser_ids":[4,9012345678901234568],"rows":[{"account_id":"003","count":4,"spend":1.56}]}}',
  ));
  const hasSource = JSON.parse('1', (_key, _value, context) => context?.source === '1');
  if (hasSource) {
    assert.deepEqual(await api.get(advertiserPath), {
      id: '6', advertiser_id: '9012345678901234567', advertiser_ids: ['4', '9012345678901234568'],
      rows: [{ account_id: '003', count: 4, spend: 1.56 }],
    });
  } else {
    await assert.rejects(api.get(advertiserPath), /精确/);
  }
  for (const raw of ['1.1', '9.012345678901234567e18', '-1']) {
    const malformed = client(async () => new Response(`{"code":0,"data":{"advertiser_id":${raw}}}`));
    await assert.rejects(malformed.get(advertiserPath), /精确/);
  }
});

test('旧版 JSON reviver 无原文时接受安全整数和字符串 ID，拒绝已失精度的裸数', async () => {
  const parse = JSON.parse;
  JSON.parse = (text, revive) => revive
    ? parse(text, function (key, value) { return revive.call(this, key, value); })
    : parse(text);
  try {
    const get = raw => client(async () => new Response('{"code":0,"data":' + raw + '}')).get(advertiserPath);
    const safe = await get('{"id":6,"account_id":9007199254740991,"advertiser_ids":[4,"9012345678901234568"]}');
    assert.deepEqual(safe, { id: '6', account_id: '9007199254740991', advertiser_ids: ['4', '9012345678901234568'] });
    assert.equal((await get('{"stat_cost":0.29}')).stat_cost,0.29);
    assert.equal((await get('{"stat_cost":"90071992547409.01"}')).stat_cost,'90071992547409.01');
    await assert.rejects(get('{"stat_cost":90071992547409.01}'),/精确/);
    for (const raw of ['{"id":9007199254740993}', '{"account_id":9012345678901234567}',
      '{"advertiser_ids":[9012345678901234568]}', '{"id":1.5}', '{"id":-1}']) {
      await assert.rejects(get(raw), /精确/);
    }
  } finally {
    JSON.parse = parse;
  }
});

test('按 HTTP 原文读取报表金额，科学计数保留分值，已失原文的高额数字和不足一分的尾差拒收',async()=>{
  async function cents(token) {
    const body='{"code":0,"data":{"show_cnt":0,"click_cnt":0,"convert_cnt":0,"stat_cost":'+token+'}}';
    const data=await client(async()=>new Response(body)).get('v3.0/report/custom/get/');
    return readMetrics(data).spendFen;
  }
  for (const [raw,expected] of [['90071992547409.01',9007199254740901],['90071992547409.02',9007199254740902],
    ['"90071992547409.91"',Number.MAX_SAFE_INTEGER],['9.007199254740901e13',9007199254740901],
    ['2.90e-1',29],['0.2900',29],['-0.00',0],['0e-9999',0]]) {
    assert.equal(await cents(raw),expected);
  }
  for (const raw of ['90071992547409.011','90071992547409.92','0.29000000000000001','1e-1000','-1e-1000']) {
    await assert.rejects(cents(raw),/stat_cost/);
  }
  assert.throws(()=>readMetrics({stat_cost:Number('90071992547409.01')}),/金额原文/);
});

test('请求发送前拒绝未知目标、查询鉴权覆盖与丢失精度的请求参数', async () => {
  let calls = 0;
  const api = client(async () => { calls++; });
  for (const path of ['https://example.invalid/', '/open_api/' + advertiserPath,
    'v3.0/../oauth2/advertiser/get/', 'v3.0/report/custom/get/?a=1', 'v3.0/project/update/']) {
    await assert.rejects(api.get(path), /路径/);
  }
  for (const path of [advertiserPath, ...v3Paths]) {
    for (const key of ['access_token', 'Access-Token']) {
      await assert.rejects(api.get(path, { [key]: 'override' }), /不能覆盖鉴权/);
    }
  }
  await assert.rejects(api.get(v3Paths[0], { filter: { ids: [2 ** 53] } }), /长整数 ID/);
  assert.throws(() => createOceanEngineClient({ accessToken: ' ' }), /访问令牌/);
  assert.equal(calls, 0);
});

test('网络、HTTP、业务与格式错误仅返回本地错误和数字状态', async () => {
  const secret = 'https://example.invalid/?access_token=' + accessToken;
  const cases = [
    [async () => { throw new Error(secret); }, /API 请求失败/],
    [async () => new Response(secret, { status: 403 }), /HTTP.*403/],
    [async () => Response.json({ code: 40002, message: secret }), /业务.*40002/],
    [async () => new Response(secret), /JSON/],
    [async () => Response.json({ code: secret, data: {} }), /业务码/],
    [async () => Response.json({ code: 0 }), /缺少 data/],
    [async () => new Response(new ReadableStream({ start(c) { c.error(new Error(secret)); } })), /响应读取失败/],
  ];
  for (const [fetchImpl, message] of cases) {
    await assert.rejects(client(fetchImpl).get(advertiserPath), error => {
      assert.match(error.message, message);
      assert.ok(!error.stack.includes(accessToken) && !error.stack.includes('example.invalid'));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('超时取消待处理的请求，声明长度与流式读取均有大小上限', async () => {
  const waitForAbort = (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(accessToken)), { once: true });
  });
  await assert.rejects(client(waitForAbort, { timeoutMs: 10 }).get(advertiserPath), /超时/);
  const bytes = new TextEncoder().encode('12345678');
  for (const headers of [{ 'content-length': '99' }, {}]) {
    const api = client(async () => new Response(new ReadableStream({
      start(c) { c.enqueue(bytes); c.enqueue(bytes); c.close(); },
    }), { headers }), { maxResponseBytes: 10 });
    await assert.rejects(api.get(advertiserPath), /大小上限/);
  }
});
