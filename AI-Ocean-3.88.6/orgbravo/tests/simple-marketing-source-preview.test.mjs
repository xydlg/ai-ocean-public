import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdPlatform, marketingPreviewRevision} from '../src/simple/closed-ad-platform.mjs';
import {marketingSourcePreviewMode, readMarketingSourcePreview} from '../src/simple/marketing-source-preview.mjs';

const scope = {company: 'orgbravo', accountId: '9007199254740993', edition: 'marketing'};
const projectId = '9007199254740991991';
const promotionId = '9007199254740991992';
const assetId = '9007199254740991993';
const appId = '9007199254740991994';
const productId = '9007199254740991995';
const catalogId = '9007199254740991996';
const templateId = 'offline-wecom-live';
const timeMask = '1'.repeat(336);
const now = '2026-06-02 00:00:00';
const number = JSON.rawJSON;

function listReceipt(layer, row) {
  return {code: 0, request_id: `official-fixture-${layer}`,
    data: {list: [row], page_info: {page: 1, page_size: 1, total_number: 1, total_page: 1}}};
}

function preview() {
  const project = {
    advertiser_id: number(scope.accountId), project_id: number(projectId), name: 'offline source project',
    opt_status: 'ENABLE', status_first: 'PROJECT_STATUS_ENABLE', ad_type: 'ALL', asset_type: 'THIRDPARTY',
    delivery_mode: 'PROCEDURAL', delivery_type: 'NORMAL', delivery_medium: 'THIRDPARTY', delivery_product: 'PRODUCT',
    landing_type: 'LINK', marketing_goal: 'LIVE', pricing: 'PRICING_OCPM',
    audience: {age: ['AGE_BETWEEN_31_40', 'AGE_ABOVE_50'], city: [number('10000'), number('20000')], district: 'REGION',
      region_version: '3.1.1', location_type: 'ALL', interest_action_mode: 'RECOMMEND', hide_if_converted: 'NO_EXCLUDE',
      smart_extend: 'OFF', android_osv: 'NONE', harmony_osv: 'NONE', ios_osv: 'NONE', reactivation_switch: null},
    delivery_range: {inventory_catalog: 'UNIVERSAL_SMART', inventory_type: ['INVENTORY_UNIVERSAL']},
    delivery_setting: {budget: number('10000.00'), cpa_bid: number('400.00'), budget_mode: 'BUDGET_MODE_DAY', bid_type: 'CUSTOM',
      live_duration: number('6.0'), layer_roi_switch: 'OFF', schedule_type: 'SCHEDULE_FROM_NOW', schedule_time: timeMask,
      start_time: now, end_time: '2036-06-02 00:00:00', already_delivery_duration: 0},
    internal_advertiser_info: {classify: 'CLASSIFY_SALE'},
    related_product: {product_setting: 'SINGLE', products: [{unique_product_id: number(productId)}]},
    optimize_goal: {asset_ids: [number(assetId)], external_action: 'AD_CONVERT_TYPE_WECHAT_WECOM_ADD', external_actions: [386]},
    blue_flow_package: {blue_flow_package_setting: 'OFF', blue_flow_keyword_name: []},
    track_url_setting: {send_type: 'SERVER_SEND', track_url: null},
  };
  const promotion = {
    advertiser_id: number(scope.accountId), project_id: number(projectId), promotion_id: number(promotionId),
    promotion_name: 'offline source promotion', opt_status: 'DISABLE', status_first: 'PROMOTION_STATUS_DISABLE',
    schedule_time: timeMask, ad_download_status: 'OFF', is_comment_disable: 'ON', star_auto_delivery_switch: 'OFF',
    materials_type: 'PROMOTION_MATERIALS', native_setting: {aweme_id: '12345678909', anchor_related_type: 'OFF',
      is_feed_and_fav_see: 'ON'}, source: 'offline source', promotion_materials: {
      dynamic_creative_switch: 'OFF', call_to_action_buttons: ['立即咨询'],
      product_info: {image_ids: ['offline-business-card'], selling_points: ['offline selling point'], titles: ['offline title'],
        echo_image_ids: [], echo_titles: []},
      video_material_list: Array.from({length: 10}, (_, index) => ({video_id: `offline-video-${index + 1}`,
        video_cover_id: `offline-cover-${index + 1}`, image_mode: 'CREATIVE_IMAGE_MODE_VIDEO_VERTICAL',
        video_hp_visibility: 'HIDE_VIDEO_ON_HP', auto_material_source: 'MANUAL_ADD', material_opt_status: 'ENABLE',
        material_status: 'MATERIAL_STATUS_PROMOTION_DISABLE', material_id: number('9007199254741999001')})),
      title_material_list: Array.from({length: 6}, (_, index) => ({title: `合成标题 ${index + 1}`,
        material_id: number('9007199254740991999'), word_list: null})),
    },
  };
  return {mode: marketingSourcePreviewMode, advertiser_id: scope.accountId, template_id: templateId,
    source_project_id: projectId, source_promotion_id: promotionId, project_name: 'offline closed project',
    promotion_name: 'offline closed promotion', procedural_authorization: {advertiser_id: scope.accountId, app_id: appId,
      evidence: 'offline own application scope', live_duration_evidence: 'offline live-duration whitelist'},
    project_read: listReceipt('project', project), promotion_read: listReceipt('promotion', promotion)};
}

const revisionFor = value => marketingPreviewRevision(scope, templateId, JSON.stringify(value));
const withRawNumbers = value => JSON.parse(JSON.stringify(value), (_key, field, context) =>
  typeof field === 'number' ? JSON.rawJSON(context.source) : field);

test('projects the exact reviewed LINK/LIVE/WeCom source into two closed SDK create payloads', () => {
  const original = preview();
  const {project, promotion, sourceAppId} = readMarketingSourcePreview(withRawNumbers(original), {accountId: scope.accountId, templateId});
  assert.equal(sourceAppId, appId);
  assert.equal(project.operation, 'DISABLE');
  assert.equal(promotion.operation, 'DISABLE');
  assert.equal(project.name, original.project_name);
  assert.equal(promotion.name, original.promotion_name);
  assert.equal(project.advertiser_id.rawJSON, scope.accountId);
  assert.equal(project.optimize_goal.asset_ids[0].rawJSON, assetId);
  assert.equal(project.optimize_goal.external_action, 'AD_CONVERT_TYPE_WECHAT_WECOM_ADD');
  assert.equal(Object.hasOwn(project.optimize_goal, 'external_actions'), false);
  assert.deepEqual(project.delivery_range, {inventory_catalog: 'UNIVERSAL_SMART'});
  assert.equal(project.delivery_setting.pricing, 'PRICING_OCPM');
  assert.equal(project.delivery_setting.budget.rawJSON, '10000.00');
  assert.equal(project.delivery_setting.cpa_bid.rawJSON, '400.00');
  assert.equal(project.delivery_setting.live_duration.rawJSON, '6.0');
  assert.equal(project.delivery_setting.schedule_time, timeMask);
  assert.equal(Object.hasOwn(project.delivery_setting, 'start_time'), false);
  assert.equal(Object.hasOwn(project.delivery_setting, 'end_time'), false);
  assert.equal(project.classify, 'CLASSIFY_SALE');
  assert.equal(project.audience.city[0].rawJSON, '10000');
  assert.equal(JSON.stringify(project.related_product), `{"product_setting":"SINGLE","products":[{"unique_product_id":${productId}}]}`);
  assert.deepEqual(project.track_url_setting, {send_type: 'SERVER_SEND'});
  assert.equal(Object.hasOwn(project, 'project_id'), false);
  assert.equal(Object.hasOwn(promotion, 'promotion_id'), false);
  assert.equal(Object.hasOwn(promotion, 'promotion_related_product'), false);
  assert.equal(promotion.project_id, '{{project_id}}');
  assert.equal(promotion.native_setting.aweme_id, '12345678909');
  const materials = promotion.promotion_materials;
  assert.deepEqual(materials.product_info, {image_ids: ['offline-business-card'], selling_points: ['offline selling point'], titles: ['offline title']});
  assert.deepEqual(materials.video_material_list, Array.from({length: 10}, (_, index) => ({video_id: `offline-video-${index + 1}`,
    video_cover_id: `offline-cover-${index + 1}`, image_mode: 'CREATIVE_IMAGE_MODE_VIDEO_VERTICAL', video_hp_visibility: 'HIDE_VIDEO_ON_HP'})));
  assert.deepEqual(materials.title_material_list, Array.from({length: 6}, (_, index) => ({title: `合成标题 ${index + 1}`})));
});

test('projects a flat list identity to the same nested single-product create schema', () => {
  const input = preview();
  input.project_read.data.list[0].related_product = {product_setting: 'SINGLE', unique_product_id: number(productId)};
  input.promotion_read.data.list[0].promotion_related_product = [];
  const {project, promotion} = readMarketingSourcePreview(withRawNumbers(input), {accountId: scope.accountId, templateId});
  assert.equal(JSON.stringify(project.related_product), `{"product_setting":"SINGLE","products":[{"unique_product_id":${productId}}]}`);
  assert.equal(Object.hasOwn(promotion, 'promotion_related_product'), false);
});

test('keeps a common product ID as a string and its matching catalog ID as a lossless integer', () => {
  const input = preview();
  const identity = {product_id: productId, product_platform_id: number(catalogId)};
  input.project_read.data.list[0].related_product = {product_setting: 'SINGLE', products: [identity], ...identity};
  const {project} = readMarketingSourcePreview(withRawNumbers(input), {accountId: scope.accountId, templateId});
  assert.equal(JSON.stringify(project.related_product),
    `{"product_setting":"SINGLE","products":[{"product_id":"${productId}","product_platform_id":${catalogId}}]}`);
});

test('refuses a JavaScript number that cannot carry the source integer exactly', () => {
  const input = withRawNumbers(preview());
  input.project_read.data.list[0].related_product.products[0].unique_product_id = Number(productId);
  assert.throws(() => readMarketingSourcePreview(input, {accountId: scope.accountId, templateId}),
    error => error.code === 'template_incomplete' && error.sourceGaps.some(gap => /products\[0\]\.unique_product_id/u.test(gap)));
});

for (const [label, alter, missing] of [
  ['cross-account project', (root, project) => { project.advertiser_id = number('9007199254740995'); }, /project_read\.data\.list/u],
  ['rounded source project ID', (root, project) => { project.project_id = Number(projectId); }, /project_read\.data\.list/u],
  ['promotion bound to a different project', (root, project, promotion) => { promotion.project_id = number(promotionId); }, /promotion_read\.data\.list/u],
  ['incomplete exact lookup', root => { root.promotion_read.data.page_info.total_number = 2; }, /promotion_read/u],
  ['missing request ID', root => { delete root.promotion_read.request_id; }, /promotion_read/u],
  ['same request ID', root => { root.promotion_read.request_id = root.project_read.request_id; }, /request_id/u],
  ['invalid authorization', root => { delete root.procedural_authorization; }, /procedural_authorization/u],
  ['no evidence to retain the live-duration value', root => { delete root.procedural_authorization.live_duration_evidence; }, /live_duration.*白名单/u],
  ['an unmapped LINK source', (_root, project) => {
    project.delivery_product = 'NONE';
    project.related_product = {product_setting: 'NO_MAP', product_id: null};
  }, /related_product\.products.*源项目无关联产品/u],
  ['a missing product identity', (_root, project) => { project.related_product.products = []; }, /related_product\.products/u],
  ['a product list with no valid array shape', (_root, project) => { project.related_product.products = {}; }, /related_product\.products/u],
  ['more than one product in a SINGLE source', (_root, project) => {
    project.related_product.products.push({unique_product_id: number(catalogId)});
  }, /related_product\.products/u],
  ['a MULTI_PRODUCTS parent', (_root, project) => { project.related_product.product_setting = 'MULTI_PRODUCTS'; }, /related_product\.product_setting/u],
  ['a common product with no catalog', (_root, project) => { project.related_product.products = [{product_id: productId}]; }, /related_product\.products/u],
  ['both product types in one item', (_root, project) => { project.related_product.products[0].product_id = productId; }, /related_product\.products/u],
  ['a numeric token for a string product ID', (_root, project) => {
    project.related_product.products = [{product_id: number(productId), product_platform_id: number(catalogId)}];
  }, /products\[0\]\.product_id/u],
  ['an ID larger than a signed 64-bit integer', (_root, project) => {
    project.related_product.products[0].unique_product_id = number('9223372036854775808');
  }, /products\[0\]\.unique_product_id/u],
  ['a product condition with no verified SDK create mapping', (_root, project) => {
    project.related_product.products[0].asset_id = number(assetId);
  }, /products\[0\]\.asset_id/u],
  ['a different flat product ID', (_root, project) => { project.related_product.unique_product_id = number(catalogId); }, /related_product\.products.*两处/u],
  ['a different child product ID', (_root, _project, promotion) => {
    promotion.promotion_related_product = [{unique_product_id: number(catalogId)}];
  }, /promotion_related_product\[0\]\.unique_product_id/u],
  ['UBP settings on the unit with the same product ID', (_root, _project, promotion) => {
    promotion.promotion_related_product = [{unique_product_id: number(productId), anchor_related_type: 'SELECT'}];
  }, /promotion_related_product.*单品创建无法保留/u],
  ['an inconsistent delivery product summary', (_root, project) => { project.delivery_product = 'NONE'; }, /project\.delivery_product/u],
  ['other business', (root, project) => { project.landing_type = 'DPA'; }, /project\.landing_type/u],
  ['unknown audience behavior', (root, project) => { project.audience.reactivation_switch = 'ON'; }, /project\.audience\.reactivation_switch/u],
  ['the wrong secondary conversion goal', (root, project) => { project.optimize_goal.external_actions = [385]; }, /optimize_goal\.external_actions/u],
  ['a fixed source schedule', (root, project) => { project.delivery_setting.schedule_type = 'SCHEDULE_START_END'; }, /delivery_setting\.schedule_type/u],
  ['a mismatched child schedule', (root, project, promotion) => { promotion.schedule_time = '01'.repeat(168); }, /promotion\.schedule_time/u],
  ['a budget with a sub-fen component', (root, project) => { project.delivery_setting.budget = number('10000.001'); }, /delivery_setting\.budget/u],
  ['a manually disabled video', (root, project, promotion) => { promotion.promotion_materials.video_material_list[0].material_opt_status = 'DISABLE'; }, /video_material_list\[0\].material_opt_status/u],
  ['a deleted source video', (root, project, promotion) => { promotion.promotion_materials.video_material_list[0].material_status = 'MATERIAL_STATUS_DELETE'; }, /video_material_list\[0\].material_status/u],
  ['a missing cover', (root, project, promotion) => { delete promotion.promotion_materials.video_material_list[0].video_cover_id; }, /video_material_list\[0\].video_cover_id/u],
]) {
  test(`reports the exact source preflight gap for ${label}`, () => {
    const input = preview();
    alter(input, input.project_read.data.list[0], input.promotion_read.data.list[0]);
    assert.throws(() => revisionFor(input), error => error.code === 'template_incomplete' &&
      error.sourceGaps.some(gap => missing.test(gap)));
  });
}

test('preserves the parent time mask when the child reports another full-time representation', () => {
  const input = preview();
  input.promotion_read.data.list[0].schedule_time = '0'.repeat(336);
  const {project} = readMarketingSourcePreview(withRawNumbers(input), {accountId: scope.accountId, templateId});
  assert.equal(project.delivery_setting.schedule_time, timeMask);
});

test('the adapter approves and pins source evidence separately from Ocean Watch previews', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marketing-source-preview-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const configFile = join(directory, 'closed-ad-platform.json');
  const platform = createClosedAdPlatform({directory, configFile, env: {}, clock: () => Date.parse('2026-06-02T00:00:00Z'),
    fetchImpl: () => assert.fail('inspecting a local source preview must never contact the platform'),
    callRelay: async (_directory, target, relay, message) => {
      assert.deepEqual(target, scope);
      assert.deepEqual(message, {action: 'status'});
      return {capability: {...scope, appId: relay.appId, mode: 'read', evidence: 'offline relay grant',
        verifiedAt: '2026-06-01T00:00:00Z', expiresAt: '2026-06-03T00:00:00Z',
        permissions: ['GET /open_api/v3.0/project/list/', 'GET /open_api/v3.0/promotion/list/']}};
    }});
  const original = preview();
  const reviewedRevision = revisionFor(original);
  assert.match(reviewedRevision, /^[a-f0-9]{64}$/u);
  assert.throws(() => marketingPreviewRevision(scope, templateId, JSON.stringify(original), {groupIndex: 1}),
    {code: 'template_incomplete'});

  async function catalog(selected, relayAppId = appId) {
    const templates = [{id: templateId, name: 'Offline WeCom source', reviewedRevision, preview: selected}];
    const account = {...scope, relay: {appId: relayAppId}, templates};
    await writeFile(configFile, JSON.stringify({version: 1, mode: 'plan', accounts: [account]}), {mode: 0o600});
    const result = await platform.listTemplates(scope);
    assert.equal(result.capabilities.canCreate, false);
    return result.templates[0];
  }

  const approved = await catalog(original);
  assert.equal(approved.ready, true);
  assert.equal(approved.budgetFen, 1_000_000);
  assert.equal(approved.bidFen, 40_000);
  assert.equal(approved.materialCount, 10);
  assert.equal((await catalog(original, '9007199254740991995')).ready, false);
  const unmapped = preview();
  unmapped.project_read.data.list[0].related_product = {product_setting: 'NO_MAP'};
  unmapped.project_read.data.list[0].delivery_product = 'NONE';
  unmapped.procedural_authorization.unmapped_product_evidence = 'offline unmapped products exception';
  const productRequired = await catalog(unmapped);
  assert.equal(productRequired.ready, false);
  assert.match(productRequired.reason, /related_product\.products.*源项目无关联产品/u);
  original.project_read.request_id = 'another-official-fixture-project';
  assert.equal((await catalog(original)).ready, false);
  delete original.procedural_authorization.live_duration_evidence;
  const incomplete = await catalog(original);
  assert.equal(incomplete.ready, false);
  assert.match(incomplete.reason, /live_duration.*白名单/u);
});

test('an executable source preview checks only the exact existing parent and unit IDs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marketing-source-prepare-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const configFile = join(directory, 'closed-ad-platform.json');
  const original = preview();
  const templateRevision = revisionFor(original);
  const templates = [{id: templateId, name: 'Offline approved source', reviewedRevision: templateRevision, preview: original}];
  const account = {...scope, relay: {appId}, templates};
  await writeFile(configFile, JSON.stringify({version: 1, mode: 'execute', accounts: [account]}), {mode: 0o600});

  const projectPath = '/open_api/v3.0/project/list/';
  const promotionPath = '/open_api/v3.0/promotion/list/';
  const permissions = [`GET ${projectPath}`, `GET ${promotionPath}`,
    'POST /open_api/v3.0/project/create/', 'POST /open_api/v3.0/promotion/create/',
    'POST /open_api/v3.0/project/delete/', 'POST /open_api/v3.0/promotion/delete/'];
  const requests = [];
  const roundedId = String(Number(projectId));
  assert.notEqual(roundedId, projectId);
  let returnRoundedId = false;
  const platform = createClosedAdPlatform({directory, configFile, env: {}, clock: () => Date.parse('2026-06-02T00:00:00Z'),
    fetchImpl: () => assert.fail('same-source preflight should use only the configured relay'),
    callRelay: async (_directory, target, relay, message) => {
      assert.deepEqual(target, scope);
      assert.equal(relay.appId, appId);
      if (message.action === 'status') return {capability: {...scope, appId, mode: 'execute', permissions,
        evidence: 'offline full grant', verifiedAt: '2026-06-01T00:00:00Z', expiresAt: '2026-06-03T00:00:00Z'}};
      const {path, query} = message;
      assert.equal(message.action, 'request');
      assert.equal(message.method, 'GET');
      assert.equal(message.body, undefined);
      assert.equal(query.advertiser_id, scope.accountId);
      requests.push(path);
      const checkNumericId = (_key, value, context) => typeof value === 'number' ? context.source : value;
      const filter = JSON.parse(query.filtering, checkNumericId);
      let response;
      if (path === projectPath) {
        assert.deepEqual(filter, {status: 'PROJECT_STATUS_ALL', ids: [projectId]});
        assert.ok(query.filtering.includes(`"ids":[${projectId}]`));
        const row = {...original.project_read.data.list[0], ...(returnRoundedId && {project_id: number(roundedId)})};
        response = listReceipt('project', row);
      } else {
        assert.equal(path, promotionPath);
        assert.deepEqual(filter, {status_first: 'PROMOTION_STATUS_ALL', ids: [promotionId], project_id: projectId});
        assert.ok(query.filtering.includes(`"ids":[${promotionId}]`));
        assert.ok(query.filtering.includes(`"project_id":${projectId}`));
        response = listReceipt('promotion', original.promotion_read.data.list[0]);
      }
      response.data.page_info.page_size = Number(query.page_size);
      return {envelopeText: JSON.stringify(response)};
    }});

  const input = {...scope, templateId, templateRevision, purpose: 'production', enabled: false};
  const prepared = await platform.prepare(input);
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.closedOnCreate, true);
  assert.deepEqual(prepared.sourceIds, [projectId, promotionId]);
  assert.deepEqual(requests.splice(0).sort(), [projectPath, promotionPath].sort());

  returnRoundedId = true;
  const blocked = await platform.prepare(input);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.code, 'read_unavailable');
  assert.deepEqual(requests.sort(), [projectPath, promotionPath].sort());
});
