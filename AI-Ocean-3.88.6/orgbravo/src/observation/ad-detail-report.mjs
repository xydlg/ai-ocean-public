import {basicReportTopics,dateValue,readMetrics,validReportId} from './api-daily.mjs';
import {adSwitchIdField} from './ad-switches.mjs';

const fields = ['stat_cost','show_cnt','click_cnt','convert_cnt'];
export const detailPageSize = 20;
const topics = {
  ad:basicReportTopics,
  material:{standard:'STD_MATERIAL_DATA',marketing:'MATERIAL_DATA'},
};
function reportTopics(level,edition) {
  if (typeof level !== 'string' || !Object.hasOwn(topics,level)) return [];
  if (edition === undefined) return Object.values(topics[level]);
  return typeof edition === 'string' && Object.hasOwn(topics[level],edition) ? [topics[level][edition]] : [];
}
export const detailTopicMatches = (level,topic,edition) => reportTopics(level,edition).includes(topic);
const keys = ['advertiserId','startDate','endDate','level','page'];
const badInput = () => Object.assign(new Error('明细查询需指定完整户号、1 至 7 天日期、广告或素材层级和 1 至 1000 的页码'),{status:400});
const unsupported = message => Object.assign(new Error(message),{status:422});

export function validateDetailParams(params) {
  const {advertiserId,startDate,endDate,level,page,edition,promotionId} = params ?? {};
  if (promotionId!==undefined && (edition!=='marketing' || level!=='material' || !validReportId(promotionId)))
    throw Object.assign(new Error('单元素材明细需要标准版、素材层级及完整单元 ID'),{status:400});
  if (!validReportId(advertiserId) ||
      !reportTopics(level,edition).length || !Number.isInteger(page) || page < 1 || page > 1000) throw badInput();
  let range;
  try { range = (dateValue(endDate)-dateValue(startDate))/86_400_000+1; }
  catch { throw badInput(); }
  if (range < 1 || range > 7) throw badInput();
  return {advertiserId,startDate,endDate,level,page,...(edition !== undefined && {edition}),...(promotionId!==undefined && {promotionId})};
}

export function parseDetailQuery(query) {
  const expected = [...keys];
  if (query.has('edition')) expected.push('edition');
  if (query.has('promotionId')) expected.push('promotionId');
  if (query.size !== expected.length || !expected.every(key=>query.has(key))) throw badInput();
  const params = Object.fromEntries(query);
  if (!/^[1-9]\d{0,3}$/u.test(params.page)) throw badInput();
  return validateDetailParams({...params,page:Number(params.page)});
}

// Topic configuration supplies the account-specific field keys. A project in the
// basic marketing report sits above a promotion; it cannot stand in for an ad.
function objectNames(topic,level) {
  if (level === 'material') return ['素材','素材库素材'];
  const names = ['广告','广告单元','推广单元','单元','广告计划','计划','推广'];
  return topic === 'STD_BASIC_DATA' ? [...names,'投放项目','项目'] : names;
}

const fieldName = item => String(item?.name ?? '').replace(/\s+/gu,'').toUpperCase();
export const validDetailField = field => typeof field === 'string' && /^[a-z][a-z0-9_]{0,95}$/u.test(field);
function compatible(dims,metrics) {
  const dimKeys = dims.map(d=>d.field);
  const metricKeys = metrics.map(m=>m.field);
  return dims.every(d=>!d.exclusion_dims?.some(key=>dimKeys.includes(key)) &&
    !d.exclusion_metrics?.some(key=>metricKeys.includes(key))) &&
    metrics.every(m=>!m.exclusion_dims?.some(key=>dimKeys.includes(key)));
}

function selectReport(data,level,candidates,edition,scopedMaterial) {
  if (!Array.isArray(data?.list)) throw new Error('报表配置缺少主题列表');
  for (const topic of candidates) {
    const config = data.list.find(item=>item?.data_topic===topic);
    if (!config) continue;
    if (!Array.isArray(config.dimensions) || !Array.isArray(config.metrics)) throw new Error('报表配置缺少维度或指标');
    const metrics = fields.map(key=>config.metrics.find(m=>m?.field===key));
    if (metrics.some(m=>!m)) continue;
    const dimensions=Map.groupBy(config.dimensions.filter(d=>validDetailField(d?.field)),fieldName);
    const ids=objectNames(topic,level).flatMap(object=>dimensions.get(object+'ID') ?? []);
    if (scopedMaterial) {
      const material=config.dimensions.filter(d=>d?.field==='material_id');
      if (material.length!==1) continue;
      for (const field of ['cdp_promotion_id','promotion_id']) {
        const parents=config.dimensions.filter(d=>d?.field===field);
        if (parents.length!==1 || parents[0].filter_able===false || !compatible([material[0],parents[0]],metrics)) continue;
        const name=dimensions.get('素材名称')?.find(d=>compatible([material[0],parents[0],d],metrics));
        return {topic,idField:'material_id',idLabel:'素材ID',parentField:field,nameField:name?.field,
          sortField:material[0].sort_able===true?'material_id':'stat_cost'};
      }
      continue;
    }
    if (edition && level==='ad') {
      const preferred=adSwitchIdField(edition);
      ids.sort((a,b)=>Number(b.field===preferred)-Number(a.field===preferred));
    }
    for (const id of ids) {
      if (!compatible([id],metrics)) continue;
      const object=fieldName(id).slice(0,-2);
      const candidate = dimensions.get(object+'名称')?.[0];
      const name = candidate && compatible([id,candidate],metrics) ? candidate : null;
      return {topic,idField:id.field,idLabel:fieldName(id),nameField:name?.field,
        sortField:id.sort_able===true?id.field:'stat_cost'};
    }
  }
  if (scopedMaterial) throw unsupported('该账户的标准版素材主题未提供可同时查询的单元、素材及指标');
  const label = level === 'ad' ? '广告' : '素材';
  throw unsupported('此账户的报表配置未提供可同时读取消耗、展示、点击、转化的'+label+' ID 维度');
}

async function resolveDetailPlan(client,{advertiserId,level,edition,promotionId}) {
  const candidates = reportTopics(level,edition);
  const config = await client.get('v3.0/report/custom/config/get/',{advertiser_id:advertiserId,data_topics:candidates});
  return selectReport(config,level,candidates,edition,promotionId!==undefined);
}

// Each HTTP page still reads live rows under the current upstream grant. Only the
// selected field names and sort order are reused, scoped to one reporting service.
export function createDetailPlanCache(clock=Date.now) {
  const plans=new Map();
  return async (client,params)=>{
    const key=JSON.stringify([params.advertiserId,params.level,params.edition??null,params.promotionId!==undefined]);
    const entry=plans.get(key);
    if (entry && entry.expiresAt>clock()) return entry.plan;
    plans.delete(key);
    const plan=await resolveDetailPlan(client,params);
    if (plans.size>=128) plans.delete(plans.keys().next().value);
    plans.set(key,{plan,expiresAt:clock()+120_000});
    return plan;
  };
}

export async function fetchDetailReport(client,input,planFor=resolveDetailPlan) {
  const params = validateDetailParams(input);
  const {advertiserId,startDate,endDate,level,page,promotionId} = params;
  const {topic,idField,idLabel,nameField,sortField,parentField}=await planFor(client,params);
  if (promotionId && (topic!=='MATERIAL_DATA' || idField!=='material_id' || !['cdp_promotion_id','promotion_id'].includes(parentField)))
    throw unsupported('单元与素材的组合维度尚未核实');
  const dimensions=[idField,...(promotionId?[parentField]:[]),...(nameField?[nameField]:[])];
  const data = await client.get('v3.0/report/custom/get/',{
    advertiser_id:advertiserId,data_topic:topic,dimensions,metrics:fields,
    filters:promotionId?[{field:parentField,type:2,operator:1,values:[promotionId]}]:[],start_time:startDate+' 00:00:00',end_time:endDate+' 23:59:59',
    order_by:[{field:sortField,type:sortField===idField ? 'ASC' : 'DESC'}],
    page,page_size:detailPageSize,
  });
  const info = data?.page_info, total = info?.total_number;
  if (!Number.isSafeInteger(total) || total < 0 || info.page_size !== detailPageSize || info.page !== page ||
      info.total_page !== Math.ceil(total/detailPageSize)) throw new Error('明细报表分页信息不一致');
  if (page > Math.max(1,info.total_page)) throw badInput();
  const records = total===0 && data.rows == null ? [] : data.rows;
  if (!Array.isArray(records) || records.length !== Math.min(detailPageSize,total-(page-1)*detailPageSize)) {
    throw new Error('明细报表行数与分页不一致');
  }
  const ids = new Set();
  const rows = records.map(record=>{
    const value = record?.dimensions?.[idField];
    if (promotionId && record?.dimensions?.[parentField]!==promotionId) throw new Error('素材报表返回的单元与所查范围不符');
    if (!validReportId(value) || ids.has(value)) {
      throw new Error('明细报表返回重复或无效的对象 ID');
    }
    ids.add(value);
    const label = nameField ? record.dimensions[nameField] ?? null : null;
    if (label!==null && (typeof label!=='string' || label.length>1024)) throw new Error('明细报表返回无效对象名称');
    return {id:value,name:label,...(promotionId && {promotionId}),...readMetrics(record.metrics)};
  });
  return {source:'oceanengine-api',advertiserId,startDate,endDate,level,page,pageSize:detailPageSize,total,rows,
    dataTopic:topic,idField,idLabel,sortField,...(promotionId && {promotionId,parentField})};
}
