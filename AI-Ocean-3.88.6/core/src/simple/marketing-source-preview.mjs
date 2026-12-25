import {isMarketingNumericId as exactId, isMarketingReference as reference} from '../marketing/identifiers.mjs';
import {positiveFen} from './marketing-batch-preview.mjs';

export const marketingSourcePreviewMode = 'source_read_preflight';

const wecom = 'AD_CONVERT_TYPE_WECHAT_WECOM_ADD';
const record = value => value != null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);
const token = value => JSON.isRawJSON(value) ? value.rawJSON : value;
const id = value => exactId(token(value)) ? token(value) : null;
const blank = value => value == null || Array.isArray(value) && value.length === 0 || record(value) && Object.keys(value).length === 0;
const text = value => typeof value === 'string' && value.length > 0 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value)
  ? value : undefined;
const choice = (...values) => value => values.includes(value) ? value : undefined;
const switchValue = choice('OFF', 'ON');
const object = value => record(value) ? value : undefined;
const numericId = value => {
  const exact = id(value);
  if (exact) return JSON.rawJSON(exact);
};
const positiveAmount = value => {
  const raw = token(value);
  if (typeof raw === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(raw) && positiveFen(value) !== null) {
    return JSON.rawJSON(raw);
  }
};
const liveDuration = value => {
  const fen = positiveFen(value);
  if (fen >= 50 && fen <= 2_400 && fen % 10 === 0) return positiveAmount(value);
};
const count = value => /^(?:0|[1-9]\d*)$/u.test(String(token(value))) && Number.isSafeInteger(Number(token(value)))
  ? Number(token(value)) : null;
const schedule = value => typeof value === 'string' && /^[01]{336}$/u.test(value) ? value : undefined;
const fullSchedule = value => typeof value === 'string' && /^(?:0{336}|1{336})$/u.test(value);
const wallTime = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u.test(value) &&
  Number.isFinite(Date.parse(value.replace(' ', 'T') + '+08:00')) ? value : undefined;

function arrayOf(convert) {
  return value => {
    if (!Array.isArray(value)) return;
    const converted = value.map(convert);
    return converted.every(item => item !== undefined) ? converted : undefined;
  };
}

const strings = arrayOf(text);
const ids = arrayOf(numericId);

// API v3 create fields in SDK v1.1.92 for the reviewed LINK/LIVE/WeCom business.
const projectFields = {
  ad_type: choice('ALL'), asset_type: choice('THIRDPARTY'), delivery_mode: choice('PROCEDURAL'),
  delivery_type: choice('NORMAL'), landing_type: choice('LINK'), marketing_goal: choice('LIVE'),
  budget_group_id: numericId, open_url: text, open_url_params: text, open_url_type: choice('CUSTOM', 'NONE'),
};
const productFields = {
  unique_product_id: numericId, product_platform_id: numericId,
  product_id: value => reference(value) ? text(value) : undefined,
};
const audienceFields = {
  age: strings, city: ids, district: choice('REGION'), region_version: text,
  location_type: choice('ALL', 'CURRENT', 'HOME', 'TRAVEL'), interest_action_mode: choice('RECOMMEND', 'UNLIMITED', 'CUSTOM'),
  hide_if_converted: choice('NO_EXCLUDE'), smart_extend: switchValue,
  android_osv: choice('NONE'), harmony_osv: choice('NONE'), ios_osv: choice('NONE'),
  action_categories: ids, action_words: ids, interest_categories: ids, interest_words: ids,
  audience_package_id: numericId, flow_package: ids, exclude_flow_package: ids,
  retargeting_tags_include: ids, retargeting_tags_exclude: ids,
};
const deliveryFields = {
  budget: positiveAmount, budget_mode: choice('BUDGET_MODE_DAY'), bid_type: choice('CUSTOM'), cpa_bid: positiveAmount,
  schedule_type: choice('SCHEDULE_FROM_NOW'), schedule_time: schedule, live_duration: liveDuration,
  layer_roi_switch: choice('OFF'), budget_optimize_switch: switchValue, filter_night_switch: switchValue,
};
const classifyFields = {
  classify: choice('CLASSIFY_APPORTION', 'CLASSIFY_EXCHANGE', 'CLASSIFY_INTERNAL', 'CLASSIFY_SALE', 'CLASSIFY_SUPPLEMENT'),
  advertising_volume: numericId, item_number: text,
};
const trackingFields = {
  track_url: strings, action_track_url: strings, active_track_url: strings, video_play_done_track_url: strings,
  video_play_effective_track_url: strings, video_play_first_track_url: strings, send_type: choice('CLIENT_SEND', 'SERVER_SEND'),
};
const promotionFields = {
  ad_download_status: switchValue, auto_extend_traffic: switchValue, is_comment_disable: switchValue,
  materials_type: choice('PROMOTION_MATERIALS'), source: text, creative_auto_generate_switch: switchValue,
};
const promotionNativeFields = {
  aweme_id: text, aweme_ids: strings, aweme_setting_type: choice('ALL', 'MULTIPLE', 'SINGLE'),
  anchor_related_type: choice('AUTO', 'OFF', 'SELECT'), is_feed_and_fav_see: switchValue,
};
const materialFields = {
  dynamic_creative_switch: switchValue, call_to_action_buttons: strings, product_info: object,
  video_material_list: arrayOf(object), title_material_list: arrayOf(object), external_url_material_list: strings,
  web_url_material_list: strings, open_url: text, open_urls: strings, ulink: text, ulink_type: choice('UNIVERSAL_LINK', 'APPLINK'),
};
const productInfoFields = {image_ids: strings, selling_points: strings, titles: strings};
const videoFields = {
  video_id: text, video_cover_id: text, item_id: numericId, guide_video_id: text,
  image_mode: choice('CREATIVE_IMAGE_MODE_VIDEO', 'CREATIVE_IMAGE_MODE_VIDEO_VERTICAL'),
  video_hp_visibility: choice('ALWAYS_VISIBLE', 'HIDE_VIDEO_ON_HP'),
};
const titleFields = {title: text, word_list: ids};

function fields(source, path, schema, report, {required = [], ignored = []} = {}) {
  const result = {};
  if (!record(source)) {
    report(path, '缺少官方列表字段');
    return result;
  }
  for (const [key, value] of Object.entries(source)) {
    if (ignored.includes(key) || blank(value)) continue;
    const location = `${path}.${key}`;
    if (!Object.hasOwn(schema, key)) {
      report(location, '缺少已核实的创建字段映射');
      continue;
    }
    const converted = schema[key](value);
    if (converted === undefined) report(location, '值或类型不受本业务的创建字段支持');
    else result[key] = converted;
  }
  for (const key of required) {
    if (blank(source[key])) report(`${path}.${key}`, '缺少必须保留的源设置');
  }
  return result;
}

function sourceRow(read, layer, accountId, sourceId, parentId, report) {
  const data = read?.data;
  const page = data?.page_info;
  const row = data?.list?.[0];
  if (count(read?.code) !== 0 || !reference(read?.request_id) || !Array.isArray(data?.list) || data.list.length !== 1 ||
      count(page?.page) !== 1 || !(count(page?.page_size) > 0) || count(page?.total_number) !== 1 || count(page?.total_page) !== 1) {
    report(`${layer}_read`, '正式列表回执缺少成功请求 ID 或精确单行分页');
    return null;
  }
  if ([read, data].some(value => Object.hasOwn(value, 'advertiser_id') && id(value.advertiser_id) !== accountId) ||
      !record(row) || id(row.advertiser_id) !== accountId || id(row[`${layer}_id`]) !== sourceId ||
      parentId && id(row.project_id) !== parentId) {
    report(`${layer}_read.data.list`, '广告户、对象 ID 或父子归属不符');
    return null;
  }
  if (!['ENABLE', 'DISABLE'].includes(row.opt_status) || [row.status, row.status_first].some(value => /DELET/u.test(value ?? ''))) {
    report(`${layer}_read.data.list.opt_status`, '源对象的在册状态无法核实');
    return null;
  }
  return row;
}

function projectRelatedProduct(source, report) {
  const path = 'project.related_product';
  const {product_setting: setting, ...flat} = fields(source, path, {
    product_setting: choice('SINGLE', 'NO_MAP'), ...productFields,
  }, report, {required: ['product_setting'], ignored: ['products']});
  if (setting === 'NO_MAP') {
    report(`${path}.products`, '线索自动投放创建必须关联产品，源项目无关联产品');
  }
  if (setting !== 'SINGLE') return;

  // The project list can report identity in both places. LINK + PROCEDURAL create takes products only.
  const {products} = source;
  let product = flat;
  if (products != null && !(Array.isArray(products) && products.length === 0)) {
    if (!Array.isArray(products) || products.length !== 1) {
      report(`${path}.products`, '源项目须明确回读一个关联商品');
      return;
    }
    product = fields(products[0], `${path}.products[0]`, productFields, report);
    if (Object.entries(flat).some(([key, value]) => token(value) !== token(product[key]))) {
      report(`${path}.products`, '项目列表的两处商品回读不一致');
    }
  }
  const {unique_product_id: uniqueId, product_platform_id: platformId, product_id: productId} = product;
  if (uniqueId ? platformId || productId : !platformId || !productId) {
    report(`${path}.products`, '须核实一个升级版商品 ID，或一组通用版商品库与商品 ID');
    return;
  }
  return {product_setting: setting, products: [product]};
}

function projectPayload(source, authorization, report) {
  const project = fields(source, 'project', projectFields, report, {
    required: ['ad_type', 'asset_type', 'delivery_mode', 'delivery_type', 'landing_type', 'marketing_goal'],
    ignored: ['advertiser_id', 'project_id', 'name', 'opt_status', 'status', 'status_first', 'status_second',
      'project_create_time', 'project_modify_time', 'audience', 'blue_flow_package', 'delivery_range', 'delivery_setting',
      'delivery_medium', 'delivery_product', 'duration_count', 'internal_advertiser_info', 'pricing', 'optimize_goal',
      'native_setting', 'related_product', 'track_url_setting', 'yuntu_5a_brand_name', 'yuntu_5a_industry_name'],
  });
  if (!blank(source.delivery_medium) && source.delivery_medium !== project.asset_type) {
    report('project.delivery_medium', '与创建可承载的资产类型不一致');
  }
  project.related_product = projectRelatedProduct(source.related_product, report);
  const deliveryProduct = project.related_product ? 'PRODUCT' : 'NONE';
  if (!blank(source.delivery_product) && source.delivery_product !== deliveryProduct) {
    report('project.delivery_product', '源项目的营销产品与关联产品设置不一致');
  }
  project.audience = fields(source.audience, 'project.audience', audienceFields, report, {
    required: ['age', 'city', 'district', 'region_version', 'location_type', 'interest_action_mode', 'hide_if_converted', 'smart_extend'],
  });
  project.delivery_range = fields(source.delivery_range, 'project.delivery_range', {
    inventory_catalog: choice('UNIVERSAL_SMART'),
  }, report, {required: ['inventory_catalog'], ignored: ['inventory_type']});
  // INVENTORY_UNIVERSAL is the list representation of automatic placement. The create inventory_type is for MANUAL.
  const inventory = source.delivery_range?.inventory_type;
  if (!blank(inventory) && (!Array.isArray(inventory) || inventory.length !== 1 || inventory[0] !== 'INVENTORY_UNIVERSAL')) {
    report('project.delivery_range.inventory_type', '无法核实通投智能广告位的等值创建设置');
  }

  project.delivery_setting = fields(source.delivery_setting, 'project.delivery_setting', deliveryFields, report, {
    required: ['budget', 'budget_mode', 'bid_type', 'cpa_bid', 'schedule_type', 'schedule_time'],
    ignored: ['already_delivery_duration', 'start_time', 'end_time'],
  });
  if (!blank(source.delivery_setting?.live_duration) && !reference(authorization?.live_duration_evidence)) {
    report('project.delivery_setting.live_duration', '保留直播每日投放时长需要核实 ubl_live_set_duration 白名单');
  }
  if (source.pricing !== 'PRICING_OCPM') report('project.pricing', '缺少可核实的 OCPM 计费设置');
  else project.delivery_setting.pricing = source.pricing;
  // The list returns computed bounds for SCHEDULE_FROM_NOW. The create request uses dates only for a fixed schedule.
  const {start_time: start, end_time: end} = source.delivery_setting ?? {};
  if ((start != null || end != null) && (!wallTime(start) || !wallTime(end) || start >= end)) {
    report('project.delivery_setting.start_time/end_time', '源排期回读不完整');
  }

  project.optimize_goal = fields(source.optimize_goal, 'project.optimize_goal', {
    asset_ids: ids, external_action: choice(wecom),
  }, report, {required: ['asset_ids', 'external_action'], ignored: ['external_actions']});
  // The official conversion-goal enumeration defines 386 as AD_CONVERT_TYPE_WECHAT_WECOM_ADD.
  const actions = source.optimize_goal?.external_actions;
  if (!blank(actions) && (!Array.isArray(actions) || actions.length !== 1 || count(actions[0]) !== 386)) {
    report('project.optimize_goal.external_actions', '无法把数值目标核对为同一个企业微信目标');
  }
  if (!blank(source.native_setting)) project.native_setting = fields(source.native_setting, 'project.native_setting', {aweme_id: text}, report);
  if (!blank(source.blue_flow_package)) project.blue_flow_package = fields(source.blue_flow_package, 'project.blue_flow_package', {
    blue_flow_package_setting: choice('OFF'),
  }, report, {required: ['blue_flow_package_setting']});
  if (!blank(source.track_url_setting)) {
    project.track_url_setting = fields(source.track_url_setting, 'project.track_url_setting', trackingFields, report);
  }
  if (!blank(source.internal_advertiser_info)) {
    Object.assign(project, fields(source.internal_advertiser_info, 'project.internal_advertiser_info', classifyFields, report));
  }
  return project;
}

function reviewPromotionProduct(source, projectProduct, report) {
  if (source == null || Array.isArray(source) && source.length === 0) return;
  const path = 'promotion.promotion_related_product';
  const projectProductId = id(projectProduct?.products[0].unique_product_id);
  if (!Array.isArray(source) || source.length !== 1 || !record(source[0])) {
    report(path, '无法核实单元回读的关联商品');
  } else if (!projectProductId || id(source[0].unique_product_id) !== projectProductId) {
    report(`${path}[0].unique_product_id`, '源单元与父项目的关联商品不一致或无法核实');
  } else {
    // The unit field carries UBP multi-product settings. A SINGLE creation cannot carry those settings.
    report(path, '源单元含 UBP 多品商品设置，单品创建无法保留');
  }
}

function promotionPayload(source, project, report) {
  const promotion = fields(source, 'promotion', promotionFields, report, {
    required: ['materials_type'],
    ignored: ['advertiser_id', 'project_id', 'promotion_id', 'promotion_name', 'opt_status', 'status', 'status_first', 'status_second',
      'promotion_create_time', 'promotion_modify_time', 'learning_phase', 'native_setting', 'promotion_materials',
      'star_auto_delivery_switch', 'schedule_time', 'promotion_related_product'],
  });
  reviewPromotionProduct(source.promotion_related_product, project.related_product, report);
  if (!blank(source.star_auto_delivery_switch) && source.star_auto_delivery_switch !== 'OFF') {
    report('promotion.star_auto_delivery_switch', '单元创建接口无法保留已开启的星广联投');
  }
  const projectSchedule = project.delivery_setting?.schedule_time;
  if (source.schedule_time !== projectSchedule && !(fullSchedule(source.schedule_time) && fullSchedule(projectSchedule))) {
    report('promotion.schedule_time', '创建接口无法独立复刻与父项目不同的时段');
  }
  promotion.native_setting = fields(source.native_setting, 'promotion.native_setting', promotionNativeFields, report,
    {required: ['aweme_id', 'anchor_related_type', 'is_feed_and_fav_see']});
  const path = 'promotion.promotion_materials';
  const material = fields(source.promotion_materials, path, materialFields, report, {
    required: ['video_material_list', 'title_material_list', 'product_info', 'dynamic_creative_switch', 'call_to_action_buttons'],
  });
  material.product_info = fields(material.product_info, `${path}.product_info`, productInfoFields, report,
    {required: ['image_ids', 'selling_points', 'titles']});
  const seenVideos = new Set();
  material.video_material_list = (material.video_material_list ?? []).map((item, index) => {
    const location = `${path}.video_material_list[${index}]`;
    const video = fields(item, location, videoFields, report, {
      required: ['video_id', 'video_cover_id', 'image_mode', 'video_hp_visibility'],
      ignored: ['material_id', 'create_time', 'auto_material_source', 'material_opt_status', 'material_status',
        'material_status_first', 'material_status_second'],
    });
    if (seenVideos.has(video.video_id)) report(`${location}.video_id`, '同一来源单元有重复视频');
    seenVideos.add(video.video_id);
    if (item.material_opt_status !== 'ENABLE' || item.auto_material_source !== 'MANUAL_ADD') {
      report(`${location}.material_opt_status/auto_material_source`, '无法保留源素材的关闭状态或自动素材关系');
    }
    if (!['MATERIAL_STATUS_OK', 'MATERIAL_STATUS_PROMOTION_DISABLE', 'MATERIAL_STATUS_PROJECT_DISABLE',
      'MATERIAL_STATUS_LIVE_ROOM_OFF', 'MATERIAL_STATUS_NO_SCHEDULE'].includes(item.material_status)) {
      report(`${location}.material_status`, '视频状态无法作为新单元可用素材的来源证据');
    }
    return video;
  });
  material.title_material_list = (material.title_material_list ?? []).map((item, index) =>
    fields(item, `${path}.title_material_list[${index}]`, titleFields, report, {required: ['title'], ignored: ['material_id']}));
  promotion.promotion_materials = material;
  return promotion;
}

/** Review exact same-account project/list and promotion/list receipts from a trusted official read.
 * Receipts must be decoded losslessly. Authorization evidence references belong to the same app and advertiser.
 */
export function readMarketingSourcePreview(preview, {accountId, templateId} = {}) {
  const gaps = [];
  const report = (path, reason) => gaps.push(`${path} ${reason}`);
  const fail = () => {
    throw Object.assign(new Error(gaps.join('。')), {code: 'template_incomplete', sourceGaps: gaps});
  };
  const projectId = id(preview?.source_project_id);
  const promotionId = id(preview?.source_promotion_id);
  if (preview?.mode !== marketingSourcePreviewMode || !exactId(accountId) || id(preview.advertiser_id) !== accountId ||
      !reference(templateId) || preview.template_id !== templateId || !projectId || !promotionId || projectId === promotionId) {
    report('source_read_preflight', '预检类型、广告户、模板或源父子 ID 不符');
    fail();
  }
  if (!reference(preview.project_name) || !reference(preview.promotion_name)) {
    report('project_name/promotion_name', '须明确新父项目与单元名称');
  }
  const authorization = preview.procedural_authorization;
  const sourceAppId = id(authorization?.app_id);
  if (!sourceAppId || id(authorization?.advertiser_id) !== accountId || !reference(authorization?.evidence)) {
    report('procedural_authorization', '缺少同应用同户的智能投放创建授权证据');
  }
  const projectRow = sourceRow(preview.project_read, 'project', accountId, projectId, null, report);
  const promotionRow = sourceRow(preview.promotion_read, 'promotion', accountId, promotionId, projectId, report);
  if (!projectRow || !promotionRow) fail();
  if (preview.project_read.request_id === preview.promotion_read.request_id) {
    report('project_read/promotion_read.request_id', '父子须来自独立的官方列表回执');
  }
  const project = projectPayload(projectRow, authorization, report);
  const promotion = promotionPayload(promotionRow, project, report);
  if (gaps.length) fail();

  const closed = {advertiser_id: JSON.rawJSON(accountId), operation: 'DISABLE'};
  return {project: {...project, ...closed, name: preview.project_name},
    promotion: {...promotion, ...closed, name: preview.promotion_name, project_id: '{{project_id}}'}, sourceAppId};
}
