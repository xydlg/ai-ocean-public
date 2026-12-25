import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBody } from '../api/gateway.mjs';
import { sanitizeMaterial, validateMaterial } from '../api/material.mjs';

const account = '9007199254740993001';
const topics = ['STD_MATERIAL_DATA', 'MATERIAL_DATA'];
const base = ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt'];
const payment = ['game_pay_count', 'stat_cost'];
const costOrder = { field: 'stat_cost', type: 'DESC' };

function report(data_topic, dimensions, metrics, order) {
  return { route: 'report/custom/get/', params: {
    advertiser_id: account, data_topic, dimensions, metrics, filters: [],
    start_time: '2026-12-15 00:00:00', end_time: '2026-12-15 23:59:59',
    order_by: [order], page: 1, page_size: 100,
  } };
}

function checkQuery(input, tenant) {
  const request = validateMaterial(input, tenant);
  assert.equal(request.accountId, account);
  const [path, query] = request.path.split('?');
  assert.equal(path, '/open_api/v3.0/' + input.route);
  const expected = Object.entries(input.params).map(([key, value]) =>
    [key, typeof value === 'string' ? value : JSON.stringify(value)]);
  assert.deepEqual([...new URLSearchParams(query)], expected);
  return request;
}

test('两家直播间按日汇总和素材付费明细分别使用各版的维度', () => {
  for (const tenant of ['orgbravo', 'orgalpha']) {
    for (const [topic, dimensions] of [
      ['BASIC_DATA', ['stat_time_day']],
      ['STD_BASIC_DATA', ['stat_time_day']],
      ['MATERIAL_DATA', ['material_id', 'stat_time_day', 'cdp_project_id', 'cdp_promotion_id']],
      ['STD_MATERIAL_DATA', ['material_id', 'stat_time_day']],
    ]) {
      checkQuery(report(topic, dimensions, payment, costOrder), tenant);
      const extra = report(topic, [...dimensions, 'image_mode'], payment, costOrder);
      assert.throws(() => validateMaterial(extra, tenant), /Invalid material query/);
    }
  }
  const daily = checkQuery(report('BASIC_DATA', ['stat_time_day'], payment, costOrder), 'orgalpha');
  const raw = '{"code":0,"data":{"rows":[{"dimensions":{"stat_time_day":"2026-12-15","material_id":1},' +
    '"metrics":{"game_pay_count":8,"stat_cost":18.90,"show_cnt":20}}],"total_metrics":{"game_pay_count":8,"stat_cost":18.90,"show_cnt":20}}}';
  assert.equal(sanitizeMaterial(raw, daily), raw.replace(',"material_id":1', '').replaceAll(',"show_cnt":20', ''));
});

test('两版标准素材兼容四项基础指标、可选付费指标及可选的末尾素材类型', () => {
  for (const topic of topics) {
    for (const keys of [['material_id'], ['material_id', 'material_name'], ['material_id', 'ad_platform_material_name']]) {
      for (const metrics of [base, [...base, 'game_pay_count']]) {
        checkQuery(report(topic, keys, metrics, costOrder), 'orgbravo');
        const typed = report(topic, [...keys, 'image_mode'], metrics, { field: 'material_id', type: 'ASC' });
        checkQuery(typed, 'orgalpha');
      }
    }
  }
  const raw = '{"code":0,"data":{"rows":[{"dimensions":{"material_id":9007199254740993003,"image_mode":"竖版视频"},' +
    '"metrics":{"stat_cost":123456789012345.67,"show_cnt":16,"click_cnt":9,"convert_cnt":4,"game_pay_count":3}}]}}';
  const typed = report('STD_MATERIAL_DATA', ['material_id', 'image_mode'], [...base, 'game_pay_count'], costOrder);
  const plain = report('STD_MATERIAL_DATA', ['material_id'], base, costOrder);
  assert.equal(sanitizeMaterial(raw, checkQuery(typed, 'orgbravo')), raw);
  assert.equal(sanitizeMaterial(raw, checkQuery(plain, 'orgbravo')),
    raw.replace(',"image_mode":"竖版视频"', '').replace(',"game_pay_count":3', ''));
});

test('素材配置保留类型和互斥约束，动态字段按所属企业、账户和主题生效', () => {
  const request = checkQuery({ route: 'report/custom/config/get/', params: { advertiser_id: account, data_topics: topics } }, 'orgalpha');
  const id = { field: 'library_id', name: '素材库素材 ID', sort_able: true };
  const title = { field: 'library_name', name: '素材库素材名称' };
  const mode = { field: 'image_mode', name: '素材类型', exclusion_metrics: ['game_pay_count'] };
  const metrics = base.map(field => ({ field }));
  const data = { list: [{ data_topic: 'MATERIAL_DATA',
    dimensions: [id, title, { ...mode, description: '类型说明' }, { field: 'city', name: '城市' }],
    metrics: [...metrics, { field: 'game_pay_count', exclusion_dims: ['image_mode', 'city'] }, { field: 'ctr' }],
  }] };
  const result = sanitizeMaterial(JSON.stringify({ code: 0, data }), request);
  assert.deepEqual(JSON.parse(result).data.list, [{
    data_topic: 'MATERIAL_DATA', dimensions: [id, title, mode],
    metrics: [...metrics, { field: 'game_pay_count', exclusion_dims: ['image_mode'] }],
  }]);
  const query = report('MATERIAL_DATA', ['library_id', 'library_name', 'image_mode'], base, { field: 'library_id', type: 'ASC' });
  const raw = '{"code":0,"data":{"rows":[{"dimensions":{"library_id":9007199254740993005,"library_name":"样例","image_mode":"标题"}}]}}';
  assert.equal(sanitizeMaterial(raw, checkQuery(query, 'orgalpha')), raw);
  assert.throws(() => validateMaterial(query, 'orgbravo'), /Invalid material query/);
  for (const change of [{ data_topic: 'STD_MATERIAL_DATA' }, { advertiser_id: '123' }]) {
    assert.throws(() => validateMaterial({ ...query, params: { ...query.params, ...change } }, 'orgalpha'), /Invalid material query/);
  }
});

test('付费汇总要求单日和固定排序，素材类型只可在标准素材维度末尾出现一次', () => {
  const daily = report('BASIC_DATA', ['stat_time_day'], payment, costOrder);
  for (const change of [
    { dimensions: ['material_id', 'stat_time_day'] }, { metrics: ['stat_cost', 'game_pay_count'] },
    { metrics: base }, { end_time: '2026-12-16 23:59:59' }, { order_by: [{ field: 'stat_time_day', type: 'ASC' }] },
    { filters: [{ field: 'image_mode' }] }, { page_size: 20 },
  ]) {
    assert.throws(() => validateMaterial({ ...daily, params: { ...daily.params, ...change } }), /Invalid material query/);
  }
  for (const dimensions of [
    ['image_mode'], ['image_mode', 'material_id'], ['material_id', 'image_mode', 'material_name'],
    ['material_id', 'image_mode', 'image_mode'], ['material_id', 'city', 'image_mode'],
  ]) {
    assert.throws(() => validateMaterial(report('MATERIAL_DATA', dimensions, base, costOrder)), /Invalid material query/);
  }
  const order = { field: 'image_mode', type: 'ASC' };
  assert.throws(() => validateMaterial(report('MATERIAL_DATA', ['material_id', 'image_mode'], base, order)), /Invalid material query/);
});

test('项目查询保留长整数编号及出价金额原文', () => {
  const input = parseBody('{"route":"project/list/","params":{"advertiser_id":9007199254740993001,' +
    '"filtering":{"ids":[9007199254740993003,9007199254740993005]},' +
    '"fields":["project_id","delivery_setting","delivery_mode","marketing_goal","pricing"],"page":1,"page_size":20}}');
  const request = validateMaterial(input, 'orgbravo');
  const query = new URLSearchParams(request.path.split('?')[1]);
  assert.equal(query.get('advertiser_id'), account);
  assert.equal(query.get('filtering'), '{"ids":[9007199254740993003,9007199254740993005]}');
  const raw = '{"code":0,"data":{"list":[{"project_id":9007199254740993003,"delivery_setting":{"cpa_bid":9.90}}]}}';
  assert.equal(sanitizeMaterial(raw, request), raw);
});
