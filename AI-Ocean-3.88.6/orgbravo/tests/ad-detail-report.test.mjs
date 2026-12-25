import assert from 'node:assert/strict';
import test from 'node:test';
import {createDetailPlanCache,fetchDetailReport,parseDetailQuery,validateDetailParams} from '../src/observation/ad-detail-report.mjs';

const req = {advertiserId:'99001234567890123456',startDate:'2024-02-28',endDate:'2024-03-05',level:'ad',page:1};
const metrics = ['stat_cost','show_cnt','click_cnt','convert_cnt'].map(field=>({field}));
const topic = (data_topic,dimensions) => ({data_topic,dimensions,metrics});
const dimension = (field,name,extra) => ({field,name,sort_able:true,...extra});
const ad = dimension('ad_key','广告ID');
const title = dimension('ad_name','广告名称');
const asset = dimension('asset_key','素材ID');
const readings = {stat_cost:'0.29',show_cnt:'11',click_cnt:2,convert_cnt:'1.0'};
const row = (field,id,name) => ({dimensions:{[field]:id,...name},metrics:readings});
function pageData(rows,page=1,total=rows.length) {
  return {rows,page_info:{page,page_size:20,total_number:total,total_page:Math.ceil(total/20)}};
}
function client(list,page,calls=[]) {
  return {get:async(path,params)=>{
    calls.push({path,params});
    if (path==='v3.0/report/custom/config/get/') return {list};
    assert.equal(path,'v3.0/report/custom/get/');
    return page;
  }};
}

test('入参、闰日和严格五个查询键先校验；越范围不查询平台', async ()=>{
  assert.deepEqual(parseDetailQuery(new URLSearchParams(req)),req);
  for (const change of [{level:'creative'},{page:0},{page:1001},{page:'1'},
    {startDate:'2024-02-27'},{endDate:'2024-02-30'},{advertiserId:'01'},{advertiserId:2}]) {
    assert.throws(()=>validateDetailParams({...req,...change}),{status:400});
  }
  for (const extra of ['&page=2','&unrelated=1']) {
    assert.throws(()=>parseDetailQuery(new URLSearchParams(new URLSearchParams(req)+extra)),{status:400});
  }
  for (const page of ['01',' 1','1e0','1.0']) {
    assert.throws(()=>parseDetailQuery(new URLSearchParams({...req,page})),{status:400});
  }
  let calls=0;
  await assert.rejects(fetchDetailReport({get(){calls++;}},{...req,level:'constructor'}),{status:400});
  assert.equal(calls,0);
});

test('优先标准主题，只查询当前账户真实声明的字段，20 位 ID 和金额保持精确',async()=>{
  const calls=[],id='99001234567890123456';
  const list=[topic('BASIC_DATA',[ad]),topic('STD_BASIC_DATA',[title,ad])];
  const result=await fetchDetailReport(client(list,pageData([row(ad.field,id,{[title.field]:'广告甲'})]),calls),req);
  assert.deepEqual(result,{source:'oceanengine-api',...req,pageSize:20,total:1,dataTopic:'STD_BASIC_DATA',idField:ad.field,idLabel:'广告ID',sortField:ad.field,
    rows:[{id,name:'广告甲',spendFen:29,impressions:11,clicks:2,conversions:1}]});
  assert.deepEqual(calls.map(call=>call.path),['v3.0/report/custom/config/get/','v3.0/report/custom/get/']);
  assert.deepEqual(calls[0].params,{advertiser_id:req.advertiserId,data_topics:['STD_BASIC_DATA','BASIC_DATA']});
  assert.deepEqual(calls[1].params,{advertiser_id:req.advertiserId,data_topic:'STD_BASIC_DATA',dimensions:[ad.field,title.field],
    metrics:metrics.map(m=>m.field),filters:[],start_time:'2024-02-28 00:00:00',end_time:'2024-03-05 23:59:59',
    order_by:[{field:ad.field,type:'ASC'}],page:1,page_size:20});
});

test('素材主题用素材而非广告或项目 ID；可选名称与指标互斥时保留 ID',async()=>{
  const list=[topic('STD_MATERIAL_DATA',[ad,asset,dimension('asset_name','素材名称',{exclusion_dims:[asset.field]})])];
  const calls=[],input={...req,level:'material',page:2};
  const result=await fetchDetailReport(client(list,pageData([row(asset.field,'47')],2,21),calls),input);
  assert.deepEqual(calls[1].params.dimensions,[asset.field]);
  assert.deepEqual(result.rows[0],{id:'47',name:null,spendFen:29,impressions:11,clicks:2,conversions:1});
  assert.equal(result.total,21);
  assert.equal(result.page,2);
  assert.equal(calls.length,2);
});

test('主题或指标未开放以及 ID 与指标互斥时明确返回能力不足，不发出明细查询',async()=>{
  for (const [level,list] of [
    ['ad',[]],['ad',[topic('BASIC_DATA',[dimension('project_id','项目ID')])]],
    ['ad',[{...topic('BASIC_DATA',[ad]),metrics:metrics.slice(0,-1)}]],
    ['ad',[topic('STD_BASIC_DATA',[{...ad,exclusion_metrics:['show_cnt']}])]],
    ['ad',[{...topic('STD_BASIC_DATA',[ad]),metrics:metrics.map(m=>({...m,exclusion_dims:[ad.field]}))}]],
    ['material',[topic('STD_MATERIAL_DATA',[ad,dimension('creative_id','创意ID')])]],
  ]) {
    const calls=[];
    await assert.rejects(fetchDetailReport(client(list,null,calls),{...req,level}),{status:422});
    assert.equal(calls.length,1);
  }
});

test('空报表、重复 ID、不完整指标、分页冲突及按消耗排序的多页结果',async()=>{
  const list=[topic('BASIC_DATA',[ad])], item=row(ad.field,'12');
  const empty=await fetchDetailReport(client(list,pageData([],1,0)),req);
  assert.equal(empty.total,0);
  assert.deepEqual(empty.rows,[]);
  for (const body of [
    pageData([item,item]),
    pageData([{...item,metrics:{...readings,convert_cnt:undefined}}]),
    pageData([row(ad.field,12)]),
    pageData([item],1,2),
    {rows:[],page_info:{page:1,page_size:20,total_number:0,total_page:1}},
  ]) await assert.rejects(fetchDetailReport(client(list,body),req));
  const unsorted=[topic('BASIC_DATA',[{...ad,sort_able:false}])];
  const rows=Array.from({length:20},(_,i)=>row(ad.field,String(i+1)));
  const calls=[];
  const first=await fetchDetailReport(client(unsorted,pageData(rows,1,21),calls),req);
  assert.equal(first.sortField,'stat_cost');
  assert.equal(first.rows.length,20);
  const last=await fetchDetailReport(client(unsorted,pageData([item],2,21)),{...req,page:2});
  assert.equal(last.rows.length,1);
  assert.deepEqual(calls[1].params.order_by,[{field:'stat_cost',type:'DESC'}]);
});

test('版本选项接受唯一键；四个实测主题逐一绑定项目、单元和素材',async()=>{
  const project=dimension('cdp_project_id','项目ID');
  const promotion=dimension('cdp_promotion_id','单元ID');
  const material=dimension('material_id','素材ID');
  const list=[
    topic('STD_BASIC_DATA',[project]),topic('BASIC_DATA',[project,promotion]),
    topic('STD_MATERIAL_DATA',[material]),topic('MATERIAL_DATA',[material]),
  ];
  for (const [edition,level,dataTopic,id] of [
    ['standard','ad','STD_BASIC_DATA',project],['marketing','ad','BASIC_DATA',promotion],
    ['standard','material','STD_MATERIAL_DATA',material],['marketing','material','MATERIAL_DATA',material],
  ]) {
    const input={...req,edition,level},calls=[];
    assert.deepEqual(parseDetailQuery(new URLSearchParams(input)),input);
    const result=await fetchDetailReport(client(list,pageData([row(id.field,'123')]),calls),input);
    assert.deepEqual(calls[0].params.data_topics,[dataTopic]);
    assert.equal(calls[1].params.data_topic,dataTopic);
    assert.equal(result.dataTopic,dataTopic);
    assert.equal(result.idField,id.field);
    assert.equal(result.idLabel,id.name);
    assert.equal(result.sortField,id.field);
    const other=list.filter(config=>config.data_topic!==dataTopic),forbidden=[];
    await assert.rejects(fetchDetailReport(client(other,null,forbidden),input),{status:422});
    assert.equal(forbidden.length,1);
    assert.deepEqual(forbidden[0].params.data_topics,[dataTopic]);
  }
  for (const extra of ['&edition=x','&edition=standard&edition=marketing','&edition=standard&unrelated=1']) {
    assert.throws(()=>parseDetailQuery(new URLSearchParams(new URLSearchParams(req)+extra)),{status:400});
  }
});

test('同一素材在两个标准版单元各自计量，复用字段配置时保持单元过滤独立',async()=>{
  const input={...req,edition:'marketing',level:'material'},cache=createDetailPlanCache();
  const asset=dimension('material_id','素材ID'),parent=dimension('cdp_promotion_id','单元ID');
  const config=topic('MATERIAL_DATA',[asset,parent]),calls=[];
  const scoped=async(promotionId,cost)=>{
    const data=row(asset.field,'9876',{[parent.field]:promotionId});
    data.metrics={...data.metrics,stat_cost:cost};
    return fetchDetailReport(client([config],pageData([data]),calls),{...input,promotionId},cache);
  };
  for (const [id,cost,fen] of [['90071992547409931','0.12',12],['90071992547409932','51.19',5119]]) {
    const result=await scoped(id,cost);
    assert.equal(result.promotionId,id);
    assert.equal(result.parentField,parent.field);
    assert.deepEqual(result.rows[0],{id:'9876',name:null,promotionId:id,spendFen:fen,impressions:11,clicks:2,conversions:1});
    assert.deepEqual(calls.at(-1).params.filters,[{field:parent.field,type:2,operator:1,values:[id]}]);
    assert.deepEqual(calls.at(-1).params.dimensions,[asset.field,parent.field]);
  }
  const legacy=await fetchDetailReport(client([config],pageData([row(asset.field,'9876')]),calls),input,cache);
  assert.equal(Object.hasOwn(legacy,'promotionId'),false);
  assert.deepEqual(calls.at(-1).params.filters,[]);
  assert.equal(calls.filter(c=>c.path.includes('config')).length,2);
});

test('单元素材遇到错误父级、互斥维度、无过滤能力或不适用版本时不交付结果',async()=>{
  const input={...req,edition:'marketing',level:'material',promotionId:'312'};
  const asset=dimension('material_id','素材ID'),parent=dimension('promotion_id','单元ID');
  for (const fields of [[asset],[asset,{...parent,filter_able:false}],[asset,{...parent,exclusion_dims:[asset.field]}],[asset,parent,parent]]) {
    const calls=[];
    await assert.rejects(fetchDetailReport(client([topic('MATERIAL_DATA',fields)],null,calls),input),{status:422});
    assert.equal(calls.length,1);
  }
  const config=topic('MATERIAL_DATA',[asset,parent]);
  for (const dimensions of [{},{promotion_id:'8'},{promotion_id:312}]) {
    await assert.rejects(fetchDetailReport(client([config],pageData([row(asset.field,'6',dimensions)])),input),/单元/u);
  }
  for (const change of [{edition:undefined},{edition:'standard'},{level:'ad'},{promotionId:'00312'},{promotionId:312}]) {
    await assert.rejects(fetchDetailReport(client([],null),{...input,...change}),{status:400});
  }
  const duplicate=new URLSearchParams(input);
  duplicate.append('promotionId','456');
  assert.throws(()=>parseDetailQuery(duplicate),{status:400});
  assert.deepEqual(parseDetailQuery(new URLSearchParams(input)),input);
  assert.deepEqual(parseDetailQuery(new URLSearchParams(req)),req);
});

test('显式版本优先使用可与开关一一对齐的广告维度，缺少或互斥时保留原明细',async()=>{
  for (const [edition,name,topicName,field] of [['standard','项目ID','STD_BASIC_DATA','cdp_project_id'],
    ['marketing','单元ID','BASIC_DATA','cdp_promotion_id']]) {
    const canonical=dimension(field,name),input={...req,edition};
    for (const [dimensions,expected] of [[[ad,canonical],canonical],[[ad,{...canonical,exclusion_metrics:['stat_cost']}],ad],
      [[ad],ad]]) {
      const list=[topic(topicName,dimensions)],data=pageData([row(expected.field,'1')]);
      assert.equal((await fetchDetailReport(client(list,data),input)).idField,expected.field);
    }
    const list=[topic(topicName,[ad,canonical])];
    assert.equal((await fetchDetailReport(client(list,pageData([row(ad.field,'1')])),req)).idField,ad.field);
  }
});
