import {validReportId} from './api-daily.mjs';

// These management IDs correspond to one precise dimension in each ad report.
const editions={
  standard:{path:'v3.0/std_project/list/',filter:'project_ids',id:'project_id',reportId:'cdp_project_id',batch:100},
  marketing:{path:'v3.0/promotion/list/',filter:'ids',id:'promotion_id',reportId:'cdp_promotion_id',batch:20},
};
export const adSwitchPaths=Object.values(editions).map(edition=>edition.path);
export const adSwitchIdField=edition=>editions[edition]?.reportId;
const invalid=()=>Object.assign(new Error('广告开关查询需要完整户号、版本及 1 至 100 个互异的对象 ID'),{status:400});

export function validateAdSwitchParams(input) {
  const {advertiserId,edition,ids}=input ?? {};
  if (!validReportId(advertiserId) || typeof edition!=='string' || !Object.hasOwn(editions,edition) ||
      !Array.isArray(ids) || ids.length<1 || ids.length>100 || new Set(ids).size!==ids.length ||
      !Array.from(ids).every(validReportId)) throw invalid();
  return {advertiserId,edition,ids:[...ids]};
}

export function parseAdSwitchQuery(query) {
  if (query.size!==3 || !['advertiserId','edition','ids'].every(key=>query.has(key))) throw invalid();
  return validateAdSwitchParams({advertiserId:query.get('advertiserId'),edition:query.get('edition'),ids:query.get('ids').split(',')});
}

export function checkedAdSwitches(result,{advertiserId,edition,ids}) {
  const idField=editions[edition].reportId;
  if (result?.source!=='oceanengine-api' || result.advertiserId!==advertiserId || result.edition!==edition ||
      result.idField!==idField || !Array.isArray(result.rows) || result.rows.length>ids.length) {
    throw new Error('广告开关响应的来源、户号、版本或维度不符');
  }
  const wanted=new Set(ids);
  const rows=result.rows.map(row=>{
    if (!wanted.delete(row?.id) || typeof row.enabled!=='boolean') throw new Error('广告开关返回重复、越界或无效的对象状态');
    return {id:row.id,enabled:row.enabled};
  });
  return {source:'oceanengine-api',advertiserId,edition,idField,rows};
}

export async function fetchAdSwitches(client,input) {
  const {advertiserId,edition,ids}=validateAdSwitchParams(input);
  const spec=editions[edition];
  const rows=[];
  for (let offset=0;offset<ids.length;offset+=spec.batch) {
    const batch=ids.slice(offset,offset+spec.batch);
    // The documented filter accepts JSON numbers. Joining validated decimal
    // tokens preserves the platform's full integer IDs on Node 22 as well.
    const filtering='{"'+spec.filter+'":['+batch.join(',')+']}';
    const data=await client.get(spec.path,{advertiser_id:advertiserId,filtering,page:1,page_size:spec.batch,
      ...(edition==='marketing' && {fields:['advertiser_id',spec.id,'opt_status']})});
    const page=data?.page_info,total=page?.total_number;
    const records=total===0 && data?.list==null?[]:data?.list;
    if (page?.page!==1 || page.page_size!==spec.batch || !Number.isSafeInteger(total) || total<0 || total>batch.length ||
        !(page.total_page===1 || (total===0 && page.total_page===0)) || !Array.isArray(records) || records.length!==total) {
      throw new Error('广告管理列表分页或行数与请求不符');
    }
    const wanted=new Set(batch);
    for (const record of records) {
      const id=record?.[spec.id];
      if (record?.advertiser_id!==advertiserId || !wanted.delete(id)) throw new Error('广告管理列表返回越界户号、对象或重复行');
      const state=record.opt_status;
      if (state==='ENABLE') rows.push({id,enabled:true});
      if (state==='DISABLE' || (edition==='marketing' && state==='DISABLE_BY_QUOTA')) rows.push({id,enabled:false});
    }
  }
  return {source:'oceanengine-api',advertiserId,edition,idField:spec.reportId,rows};
}
