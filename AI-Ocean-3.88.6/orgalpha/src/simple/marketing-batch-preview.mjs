import {isMarketingNumericId as exactId, isMarketingReference as reference} from '../marketing/identifiers.mjs';

const maxFenDigits = String(Number.MAX_SAFE_INTEGER).length;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);
const token = value => JSON.isRawJSON(value) ? value.rawJSON : value;
const requestIds = values => Array.isArray(values) && values.length > 0 && values.every(reference);

function count(value) {
  const result = JSON.isRawJSON(value) && /^(0|[1-9]\d*)$/u.test(value.rawJSON) ? Number(value.rawJSON) : value;
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}

/** Convert a decimal amount to whole fen without rounding its JSON number. */
export function positiveFen(value) {
  const amount = token(value);
  const parts = typeof amount === 'string' && /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(amount);
  if (!parts) return null;
  const [, whole, fraction = '', exponent = '0'] = parts;
  const coefficient = (whole + fraction).replace(/^0+/u, '');
  if (!coefficient) return null;

  let end = coefficient.length;
  while (coefficient[end - 1] === '0') end--;
  const scale = Number(exponent) + 2 - fraction.length + coefficient.length - end;
  if (!Number.isSafeInteger(scale) || scale < 0 || end + scale > maxFenDigits) return null;
  const fen = Number(coefficient.slice(0, end) + '0'.repeat(scale));
  return Number.isSafeInteger(fen) ? fen : null;
}

function requireEvidence(condition) {
  if (!condition) throw Object.assign(new Error('上传素材预检的范围、载荷或联机证据不完整'), {code: 'template_incomplete'});
}

function matchesValues(evidence, actual) {
  return Array.isArray(evidence) && evidence.length > 0 && Array.isArray(actual) && actual.length === evidence.length &&
    evidence.every((value, index) => reference(token(value)) && token(value) === token(actual[index]));
}

function verifyProduct(template, project, promotion) {
  const productId = token(template.bindings.product_id);
  const related = project.related_product;
  requireEvidence(reference(productId) && record(related) && related.product_setting === 'SINGLE');
  const branches = ['unique_product_id', 'products', 'product_id'].filter(key => Object.hasOwn(related, key));
  requireEvidence(branches.length === 1);
  const [branch] = branches;
  if (branch === 'unique_product_id') {
    const promoted = promotion.promotion_related_product;
    requireEvidence(!Object.hasOwn(related, 'product_platform_id') && token(related.unique_product_id) === productId &&
      Array.isArray(promoted) && promoted.length === 1 && record(promoted[0]) && Object.keys(promoted[0]).length === 1 &&
      token(promoted[0].unique_product_id) === productId);
    return;
  }

  requireEvidence(!Object.hasOwn(promotion, 'promotion_related_product'));
  if (branch === 'products') {
    const platformId = token(related.product_platform_id);
    const product = related.products?.[0];
    requireEvidence(Array.isArray(related.products) && related.products.length === 1 && record(product) &&
      !Object.hasOwn(product, 'unique_product_id') && token(product.product_id) === productId &&
      reference(platformId) && token(product.product_platform_id) === platformId);
    return;
  }
  requireEvidence(!Object.hasOwn(related, 'product_platform_id') && token(related.product_id) === productId);
}

function verifyAmount(payload, summary, override, required) {
  if (payload == null) {
    requireEvidence(!required && summary === null && override == null);
    return;
  }
  const fen = positiveFen(payload);
  requireEvidence(fen !== null && positiveFen(summary) === fen && (override == null || positiveFen(override) === fen));
}

function verifyResolvedAssets(assets, project, promotion) {
  const event = assets?.event_asset;
  const creative = assets?.product_creative;
  const goal = project.optimize_goal;
  const productInfo = promotion.promotion_materials?.product_info;
  requireEvidence(record(event) && record(creative) && record(goal) && record(productInfo) &&
    count(assets.reference_project_count) !== null && Array.isArray(assets.project_request_ids) &&
    assets.project_request_ids.every(reference));

  if (event.status === 'not_required') {
    requireEvidence(!Object.hasOwn(goal, 'external_action'));
  } else {
    const configured = event.status === 'configured' && event.source === 'template';
    const resolved = event.status === 'resolved' && ['matching_project', 'event_asset_list'].includes(event.source) &&
      requestIds(event.request_ids);
    requireEvidence((configured || resolved) && reference(goal.external_action) && matchesValues(event.asset_ids, goal.asset_ids));
  }

  if (creative.source === 'dpa_product_fields') {
    requireEvidence(creative.status === 'validated' && reference(creative.request_id) &&
      productInfo.product_image_type === 'DPA' && matchesValues(creative.fields, productInfo.product_image_fields));
    return;
  }
  const custom = creative.source === 'template_custom' && creative.status === 'not_required' && productInfo.product_image_type !== 'DPA';
  const resolved = creative.status === 'resolved' && productInfo.product_image_type === 'CUSTOM' &&
    (creative.source === 'template_image_ids' || creative.source === 'matching_promotion' &&
      exactId(creative.reference_project_id) && exactId(creative.reference_promotion_id) && requestIds(creative.request_ids));
  const images = productInfo.image_ids;
  requireEvidence((custom || resolved) && Array.isArray(images) && images.length > 0 &&
    images.length === count(creative.image_count) && images.every(image => reference(token(image))));
}

function verifyMaterials(account, settings, totals, accountId, selected) {
  const library = account.video_query;
  const page = library?.page_info;
  const lastPage = count(page?.total_page);
  requireEvidence(settings?.validate_ad_get === true && library?.endpoint === '/2/file/video/get/' &&
    token(library.params?.advertiser_id) === accountId && count(library.response_code) === 0 &&
    lastPage > 0 && count(page.page) === lastPage && requestIds(library.request_ids) && requestIds(account.ad_get_request_ids));

  const perGroup = count(settings.videos_per_unit);
  const libraryCount = count(account.library_video_count);
  const deduped = count(account.deduped_video_count);
  const limit = Object.hasOwn(account, 'limited_to_video_count') ? count(account.limited_to_video_count) : deduped;
  const validated = count(account.validated_video_count);
  const covered = count(account.cover_ready_video_count);
  requireEvidence(perGroup > 0 && perGroup <= 5 && covered > 0 && validated >= covered && limit >= validated &&
    deduped >= limit && libraryCount >= deduped && count(page.total_number) >= libraryCount &&
    count(totals.qualified_video_count) === covered && account.groups.length === Math.ceil(covered / perGroup));

  const videos = new Set();
  for (const group of account.groups) {
    const start = (count(group.group_index) - 1) * perGroup;
    requireEvidence(Array.isArray(group.videos) && group.videos.length === Math.min(perGroup, covered - start));
    for (const item of group.videos) {
      requireEvidence(reference(item?.video_id) && reference(item.video_cover_id) && !videos.has(item.video_id));
      videos.add(item.video_id);
    }
  }
  const skipped = account.skipped_videos;
  requireEvidence(videos.size === covered && Array.isArray(skipped) && skipped.length === count(totals.skipped_video_count));
  const skippedCounts = {missing_video_id: 0, duplicate_video_id: 0, not_returned_by_ad_get: 0, missing_video_cover: 0};
  const unavailable = new Set();
  for (const item of skipped) {
    requireEvidence(record(item) && typeof item.reason === 'string' && Object.hasOwn(skippedCounts, item.reason));
    const {reason, video_id: id} = item;
    skippedCounts[reason]++;
    if (reason === 'missing_video_id') {
      requireEvidence(!Object.hasOwn(item, 'video_id'));
      continue;
    }
    requireEvidence(reference(id));
    if (reason === 'duplicate_video_id') continue;
    requireEvidence(!videos.has(id) && !unavailable.has(id));
    unavailable.add(id);
  }
  requireEvidence(libraryCount - deduped === skippedCounts.missing_video_id + skippedCounts.duplicate_video_id &&
    limit - validated === skippedCounts.not_returned_by_ad_get && validated - covered === skippedCounts.missing_video_cover &&
    (skippedCounts.missing_video_cover === 0 || settings.skip_missing_cover === true));

  const inputs = selected.promotion_payload?.promotion_materials?.video_material_list;
  requireEvidence(Array.isArray(inputs) && inputs.length === selected.videos.length &&
    selected.videos.every((item, index) => inputs[index]?.video_id === item.video_id &&
      inputs[index].video_cover_id === item.video_cover_id));
}

function planned(group) {
  const missing = group.missing_fields;
  return group.status === 'planned' && group.planned_operation === 'create_project_and_promotion' &&
    !group.error && !group.failure_stage && !group.last_response && !group.reconciliation &&
    !Object.hasOwn(group, 'project_id') && !Object.hasOwn(group, 'promotion_id') &&
    (missing === null || Array.isArray(missing) && missing.length === 0);
}

/** Read the selected group of a trusted, single-account Ocean Watch batch-upload dry-run document. */
export function readMarketingUploadBatch(preview, {accountId, templateId, groupIndex} = {}) {
  const selectedIndex = count(groupIndex);
  requireEvidence(exactId(accountId) && reference(templateId) && selectedIndex > 0 && preview?.mode === 'dry_run' &&
    Array.isArray(preview.accounts) && preview.accounts.length === 1 &&
    Array.isArray(preview.account_templates) && preview.account_templates.length === 1);

  const [mapping] = preview.account_templates;
  const [account] = preview.accounts;
  const template = account?.plan_template;
  const totals = preview.totals;
  requireEvidence(mapping?.advertiser_id === accountId && mapping.plan_template === templateId &&
    account?.advertiser_id === accountId && account.status === 'planned' && !account.error && !account.error_code &&
    reference(template?.display_name) && template.name === templateId && template.bindings?.channel === 'marketing' &&
    token(template.bindings.advertiser_id) === accountId && template.material_strategy?.source_type === 'ACCOUNT_UPLOAD' &&
    record(totals) && count(totals.account_count) === 1 && count(totals.blocked_group_count) === 0 &&
    count(totals.failed_group_count) === 0 && count(totals.created_project_count) === 0 && count(totals.created_promotion_count) === 0);

  const groups = account.groups;
  requireEvidence(Array.isArray(groups) && groups.length === count(account.group_count) && groups.length === count(totals.group_count));
  const byIndex = new Map();
  for (const group of groups) {
    const index = count(group?.group_index);
    requireEvidence(index > 0 && index <= groups.length && !byIndex.has(index) && planned(group));
    byIndex.set(index, group);
  }
  const selected = byIndex.get(selectedIndex);
  requireEvidence(selected);

  const {project_payload: project, promotion_payload: promotion, preflight_summary: summary} = selected;
  requireEvidence(record(project) && record(promotion) && !Object.hasOwn(project, 'project_id') &&
    !Object.hasOwn(promotion, 'promotion_id') && promotion.project_id === '{{project_id}}' &&
    token(project.advertiser_id) === accountId && token(promotion.advertiser_id) === accountId &&
    project.operation === 'DISABLE' && promotion.operation === 'DISABLE' && reference(project.name) && reference(promotion.name) &&
    token(summary?.advertiser_id) === accountId && summary.operation === 'DISABLE' &&
    summary.project_name === project.name && summary.promotion_name === promotion.name);

  verifyMaterials(account, preview.settings, totals, accountId, selected);
  requireEvidence(count(summary.video_count) === selected.videos.length);
  const delivery = project.delivery_setting;
  requireEvidence(record(delivery));
  verifyAmount(delivery.budget, summary.budget, preview.settings.budget, delivery.budget_mode === 'BUDGET_MODE_DAY');
  verifyAmount(delivery.cpa_bid, summary.cpa_bid, preview.settings.bid, delivery.bid_type === 'CUSTOM');
  verifyProduct(template, project, promotion);
  verifyResolvedAssets(account.runtime_asset_resolution, project, promotion);
  return {project, promotion};
}
