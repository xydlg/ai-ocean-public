import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdPlatform, marketingPreviewRevision} from '../src/simple/closed-ad-platform.mjs';
import {positiveFen, readMarketingUploadBatch} from '../src/simple/marketing-batch-preview.mjs';

const accountId = '9007199254740993';
const productId = '9007199254740997';
const assetId = '9007199254740999';
const templateId = '上传素材关闭模板';
const scope = {company: 'orgbravo', accountId, edition: 'marketing'};
const request = {accountId, templateId, groupIndex: 1};
const raw = JSON.rawJSON;
const rawNumbers = json => JSON.parse(json, (_key, value, context) => typeof value === 'number' ? raw(context.source) : value);

// Mirror Ocean Watch UploadBatchResult/UploadBatchAccount/UploadBatchGroup. The preview contains no submit receipt.
function batch() {
  const groups = [1, 2].map(index => ({
    group_index: index, status: 'planned', planned_operation: 'create_project_and_promotion', missing_fields: null,
    videos: [{video_id: `video-${index}`, video_cover_id: `cover-${index}`, material_id: `1000${index}`}],
    preflight_summary: {advertiser_id: raw(accountId), operation: 'DISABLE',
      project_name: `项目 ${index}`, promotion_name: `单元 ${index}`, video_count: 1,
      budget: raw('120.00'), cpa_bid: raw('21.20')},
    project_payload: {advertiser_id: raw(accountId), name: `项目 ${index}`, operation: 'DISABLE',
      related_product: {product_setting: 'SINGLE', unique_product_id: raw(productId)},
      optimize_goal: {external_action: 'AD_CONVERT_TYPE_PAY', asset_ids: [raw(assetId)]},
      delivery_setting: {budget_mode: 'BUDGET_MODE_DAY', budget: raw('120.00'), bid_type: 'CUSTOM', cpa_bid: raw('21.20')}},
    promotion_payload: {advertiser_id: raw(accountId), project_id: '{{project_id}}', name: `单元 ${index}`, operation: 'DISABLE',
      promotion_related_product: [{unique_product_id: raw(productId)}], promotion_materials: {
        product_info: {product_image_type: 'DPA', product_image_fields: ['images_url']},
        video_material_list: [{video_id: `video-${index}`, video_cover_id: `cover-${index}`}],
      }},
  }));
  return {
    mode: 'dry_run', generated_at: '2026-12-09T03:00:00', config: '/fixture/config.json',
    account_templates: [{advertiser_id: accountId, plan_template: templateId}],
    settings: {videos_per_unit: 1, validate_ad_get: true, skip_missing_cover: true, budget: null, bid: null},
    accounts: [{
      advertiser_id: accountId, status: 'planned', group_count: 2, groups,
      plan_template: {name: templateId, display_name: templateId, bindings: {channel: 'marketing', advertiser_id: accountId,
        product_id: productId, product_name: '测试商品', platform: '抖音', traffic_source: '测试来源'},
        material_strategy: {source_type: 'ACCOUNT_UPLOAD'}},
      runtime_asset_resolution: {reference_project_count: 0, project_request_ids: [],
        event_asset: {status: 'configured', source: 'template', asset_ids: [assetId]},
        product_creative: {status: 'validated', source: 'dpa_product_fields', fields: ['images_url'], request_id: 'product-request'}},
      video_query: {endpoint: '/2/file/video/get/', params: {advertiser_id: accountId, page: 1, page_size: 100},
        response_code: 0, page_info: {page: 1, page_size: 100, total_page: 1, total_number: 3}, request_ids: ['library-request']},
      library_video_count: 3, deduped_video_count: 3, limited_to_video_count: 2, ad_get_request_ids: ['ad-get-request'],
      validated_video_count: 2, cover_ready_video_count: 2, skipped_videos: [],
    }],
    totals: {account_count: 1, qualified_video_count: 2, skipped_video_count: 0, group_count: 2, created_project_count: 0,
      created_promotion_count: 0, failed_group_count: 0, blocked_group_count: 0},
  };
}

function usePlatformProduct(group) {
  const platform = raw('9007199254741003');
  group.project_payload.related_product = {product_setting: 'SINGLE', product_platform_id: platform,
    products: [{product_id: productId, product_platform_id: platform}]};
  delete group.promotion_payload.promotion_related_product;
}

test('converts exact whole fen with exponent notation and trailing zeros', () => {
  assert.equal(positiveFen(raw('1.2e2')), 12_000);
  assert.equal(positiveFen(raw('21.200')), 2_120);
  assert.equal(positiveFen(raw('1E-2')), 1);
  assert.equal(positiveFen('000.0100'), 1);
  assert.equal(positiveFen(raw('90071992547409.91')), Number.MAX_SAFE_INTEGER);
  for (const invalid of [raw('0'), raw('-1'), raw('0.01001'), raw('90071992547409.92'), raw('1e-300'), raw('1e309'), '12 yuan', null]) {
    assert.equal(positiveFen(invalid), null);
  }
});

test('selects the requested group and keeps both payloads and all numeric tokens intact', () => {
  const preview = rawNumbers(JSON.stringify(batch()));
  const selected = preview.accounts[0].groups[1];
  const {project, promotion} = readMarketingUploadBatch(preview, {...request, groupIndex: raw('2')});
  assert.equal(project, selected.project_payload);
  assert.equal(promotion, selected.promotion_payload);
  assert.equal(project.advertiser_id.rawJSON, accountId);
  assert.equal(project.related_product.unique_product_id.rawJSON, productId);
  assert.equal(project.optimize_goal.asset_ids[0].rawJSON, assetId);
  assert.equal(project.delivery_setting.budget.rawJSON, '120.00');
  assert.equal(promotion.project_id, '{{project_id}}');
});

test('accepts equivalent Go amounts in the payload, group summary and explicit settings', () => {
  const preview = batch();
  const {project_payload: project, preflight_summary: summary} = preview.accounts[0].groups[0];
  project.delivery_setting.budget = raw('1.2e2');
  project.delivery_setting.cpa_bid = raw('21.200');
  summary.budget = raw('120');
  preview.settings.budget = raw('120.000');
  preview.settings.bid = raw('212e-1');
  const {project: selected} = readMarketingUploadBatch(rawNumbers(JSON.stringify(preview)), request);
  assert.equal(selected.delivery_setting.budget.rawJSON, '1.2e2');
  assert.equal(selected.delivery_setting.cpa_bid.rawJSON, '21.200');
});

test('accepts a Go platform product and an omitted non-custom bid', () => {
  const preview = batch();
  const group = preview.accounts[0].groups[0];
  usePlatformProduct(group);
  group.project_payload.delivery_setting.bid_type = 'NO_BID';
  delete group.project_payload.delivery_setting.cpa_bid;
  group.preflight_summary.cpa_bid = null;
  const {project, promotion} = readMarketingUploadBatch(rawNumbers(JSON.stringify(preview)), request);
  assert.equal(project.related_product.products[0].product_id, productId);
  assert.equal(project.related_product.products[0].product_platform_id.rawJSON, '9007199254741003');
  assert.equal(Object.hasOwn(promotion, 'promotion_related_product'), false);
  assert.equal(Object.hasOwn(project.delivery_setting, 'cpa_bid'), false);
});

test('accepts the upstream custom image and resolved event asset evidence', () => {
  const preview = batch();
  const account = preview.accounts[0];
  account.runtime_asset_resolution.event_asset = {status: 'resolved', source: 'event_asset_list',
    asset_ids: [assetId], request_ids: ['event-list-request', 'goal-request']};
  account.runtime_asset_resolution.product_creative = {status: 'not_required', source: 'template_custom', image_count: 1};
  const {promotion_payload: promotion} = account.groups[0];
  promotion.promotion_materials.product_info = {product_image_type: 'CUSTOM', image_ids: [raw('9007199254741001')]};
  assert.equal(readMarketingUploadBatch(preview, request).promotion, promotion);
});

test('allows unrelated videos that the batch reported as skipped', () => {
  const preview = batch();
  const account = preview.accounts[0];
  delete account.limited_to_video_count;
  account.skipped_videos.push({reason: 'not_returned_by_ad_get', video_id: 'video-3'});
  preview.totals.skipped_video_count = 1;
  assert.equal(readMarketingUploadBatch(preview, request).promotion, account.groups[0].promotion_payload);
});

test('reconciles library, ad-get and cover counts, and accepts a smaller final group', () => {
  const preview = batch();
  const account = preview.accounts[0];
  const [first, last] = account.groups;
  preview.settings.videos_per_unit = 2;
  first.videos.push({video_id: 'video-3', video_cover_id: 'cover-3'});
  first.promotion_payload.promotion_materials.video_material_list.push(first.videos[1]);
  first.preflight_summary.video_count = 2;
  account.video_query.page_info.total_number = account.library_video_count = 8;
  account.deduped_video_count = 6;
  account.limited_to_video_count = 5;
  account.validated_video_count = 4;
  account.cover_ready_video_count = preview.totals.qualified_video_count = 3;
  account.skipped_videos = [{reason: 'missing_video_id'}, {reason: 'duplicate_video_id', video_id: 'video-1'},
    {reason: 'not_returned_by_ad_get', video_id: 'video-4'}, {reason: 'missing_video_cover', video_id: 'video-5'}];
  preview.totals.skipped_video_count = 4;
  assert.equal(readMarketingUploadBatch(preview, {...request, groupIndex: 2}).promotion, last.promotion_payload);
});

test('requires an explicit valid group index without falling back to another group', () => {
  const preview = rawNumbers(JSON.stringify(batch()));
  for (const groupIndex of [undefined, 0, 3, '1', raw('1e0')]) {
    assert.throws(() => readMarketingUploadBatch(preview, {...request, groupIndex}), {code: 'template_incomplete'});
  }
});

const rejected = [
  ['submitted mode', preview => { preview.mode = 'submit'; }],
  ['multiple accounts', preview => { preview.accounts.push(preview.accounts[0]); }],
  ['wrong mapping account', preview => { preview.account_templates[0].advertiser_id = '9007199254740992'; }],
  ['wrong mapped template', preview => { preview.account_templates[0].plan_template = '别的模板'; }],
  ['wrong bound account', (_preview, account) => { account.plan_template.bindings.advertiser_id = '9007199254740992'; }],
  ['wrong account field', (_preview, account) => { account.advertiser_id = '9007199254740992'; }],
  ['wrong channel', (_preview, account) => { account.plan_template.bindings.channel = 'qianchuan'; }],
  ['creator material', (_preview, account) => { account.plan_template.material_strategy.source_type = 'CREATOR_AUTHORIZED'; }],
  ['wrong resolved template', (_preview, account) => { account.plan_template.name = '别的模板'; }],
  ['duplicate group index', (_preview, account) => { account.groups[1].group_index = 1; }],
  ['incomplete groups', (_preview, account) => { account.groups.pop(); }],
  ['blocked group', (_preview, _account, group) => { group.status = 'blocked'; }],
  ['unselected group shows a submission', (_preview, account) => { account.groups[1].promotion_id = '9007199254741005'; }],
  ['unknown missing fields', (_preview, _account, group) => { delete group.missing_fields; }],
  ['required fields missing', (_preview, _account, group) => { group.missing_fields = ['materials.video_ids']; }],
  ['existing parent', (_preview, _account, group) => { group.promotion_payload.project_id = raw('9007199254741003'); }],
  ['existing promotion', (_preview, _account, group) => { group.promotion_payload.promotion_id = raw('9007199254741005'); }],
  ['existing project', (_preview, _account, group) => { group.project_payload.project_id = raw('9007199254741003'); }],
  ['platform receipt', (_preview, _account, group) => { group.project_id = '9007199254741003'; }],
  ['project enabled', (_preview, _account, group) => { group.project_payload.operation = 'ENABLE'; }],
  ['unit enabled', (_preview, _account, group) => { group.promotion_payload.operation = 'ENABLE'; }],
  ['project overwrite by nearby rounded ID', (_preview, _account, group) => { group.project_payload.advertiser_id = raw('9007199254740992'); }],
  ['wrong unit advertiser', (_preview, _account, group) => { group.promotion_payload.advertiser_id = raw('9007199254740992'); }],
  ['missing budget summary', (_preview, _account, group) => { delete group.preflight_summary.budget; }],
  ['different budget summary', (_preview, _account, group) => { group.preflight_summary.budget = raw('119.00'); }],
  ['different bid summary', (_preview, _account, group) => { group.preflight_summary.cpa_bid = raw('16.20'); }],
  ['different explicit budget', preview => { preview.settings.budget = raw('120.01'); }],
  ['negative daily budget', (_preview, _account, group) => {
    group.project_payload.delivery_setting.budget = group.preflight_summary.budget = raw('-120.00');
  }],
  ['custom bid missing', (_preview, _account, group) => {
    delete group.project_payload.delivery_setting.cpa_bid;
    group.preflight_summary.cpa_bid = null;
  }],
  ['a sub-fen bid', (_preview, _account, group) => {
    group.project_payload.delivery_setting.cpa_bid = group.preflight_summary.cpa_bid = raw('21.201');
  }],
  ['disabled ad-get', preview => { preview.settings.validate_ad_get = false; }],
  ['missing ad-get receipt', (_preview, account) => { account.ad_get_request_ids = null; }],
  ['wrong video lookup account', (_preview, account) => { account.video_query.params.advertiser_id = '9007199254740992'; }],
  ['unsuccessful video lookup', (_preview, account) => { account.video_query.response_code = 500; }],
  ['incomplete video lookup pagination', (_preview, account) => { account.video_query.page_info.total_page = 2; }],
  ['insufficient ad-get coverage', (_preview, account) => { account.validated_video_count = 1; }],
  ['unexplained ad-get exclusions', (_preview, account) => { delete account.limited_to_video_count; }],
  ['a malformed skipped-video reason', (preview, account) => {
    delete account.limited_to_video_count;
    account.skipped_videos.push({reason: raw('123'), video_id: 'video-3'});
    preview.totals.skipped_video_count = 1;
  }],
  ['group size inconsistent with settings', preview => { preview.settings.videos_per_unit = 2; }],
  ['a missing cover with skipping disabled', (preview, account) => {
    preview.settings.skip_missing_cover = false;
    delete account.limited_to_video_count;
    account.validated_video_count = 3;
    account.skipped_videos.push({reason: 'missing_video_cover', video_id: 'video-3'});
    preview.totals.skipped_video_count = 1;
  }],
  ['duplicate video across groups', (_preview, account, group) => { account.groups[1].videos = group.videos; }],
  ['selected video reported as unavailable', (preview, account) => {
    account.skipped_videos.push({reason: 'not_returned_by_ad_get', video_id: 'video-1'});
    preview.totals.skipped_video_count = 1;
  }],
  ['different video in payload', (_preview, _account, group) => { group.promotion_payload.promotion_materials.video_material_list[0].video_id = 'another-video'; }],
  ['different cover in payload', (_preview, _account, group) => { group.promotion_payload.promotion_materials.video_material_list[0].video_cover_id = 'another-cover'; }],
  ['missing asset resolution', (_preview, account) => { delete account.runtime_asset_resolution; }],
  ['different event asset', (_preview, account) => { account.runtime_asset_resolution.event_asset.asset_ids = ['9007199254741004']; }],
  ['missing product lookup receipt', (_preview, account) => { delete account.runtime_asset_resolution.product_creative.request_id; }],
  ['different bound product', (_preview, account) => { account.plan_template.bindings.product_id = '9007199254741006'; }],
  ['a multi-product project', (_preview, _account, group) => { group.project_payload.related_product.product_setting = 'MULTIPLE'; }],
  ['conflicting product branches', (_preview, _account, group) => {
    group.project_payload.related_product.products = [{product_id: '9007199254741006', product_platform_id: '1001'}];
  }],
  ['different platform product in the promotion', (_preview, _account, group) => {
    usePlatformProduct(group);
    group.promotion_payload.promotion_related_product = [{unique_product_id: raw('9007199254741006')}];
  }],
  ['conflicting product platform IDs', (_preview, _account, group) => {
    usePlatformProduct(group);
    group.project_payload.related_product.products[0].product_platform_id = raw('9007199254741002');
  }],
];

for (const [description, change] of rejected) {
  test(`blocks ${description}`, () => {
    const preview = batch();
    change(preview, preview.accounts[0], preview.accounts[0].groups[0]);
    assert.throws(() => readMarketingUploadBatch(rawNumbers(JSON.stringify(preview)), request), {code: 'template_incomplete'});
  });
}

test('the private template catalog pins the explicitly approved batch group', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marketing-batch-preview-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const configFile = join(directory, 'closed-ad-platform.json');
  const rawBatch = rawNumbers(JSON.stringify(batch()));
  const rawBatchJSON = JSON.stringify(rawBatch);
  const reviewedRevision = marketingPreviewRevision(scope, templateId, rawBatchJSON, {groupIndex: 1});
  assert.notEqual(reviewedRevision, marketingPreviewRevision(scope, templateId, rawBatchJSON, {groupIndex: 2}));
  const platform = createClosedAdPlatform({directory, configFile, env: {},
    fetchImpl: () => assert.fail('template catalog must never access the platform')});

  async function catalog(batchGroupIndex) {
    const templates = [{id: templateId, name: templateId, reviewedRevision, batchGroupIndex, preview: rawBatch}];
    const config = {version: 1, mode: 'plan', accounts: [{...scope, templates}]};
    await writeFile(configFile, JSON.stringify(config), {mode: 0o600});
    return platform.listTemplates(scope);
  }

  const approved = await catalog(1);
  assert.equal(approved.templates[0].ready, true);
  assert.equal(approved.templates[0].revision, reviewedRevision);
  assert.equal(approved.templates[0].budgetFen, 12_000);
  assert.equal(approved.capabilities.canCreate, false);
  const changed = await catalog(2);
  assert.equal(changed.templates[0].ready, false);
  assert.notEqual(changed.templates[0].revision, reviewedRevision);
  const implicit = await catalog(undefined);
  assert.equal(implicit.templates[0].ready, false);
  assert.equal(implicit.templates[0].revision, null);
});
