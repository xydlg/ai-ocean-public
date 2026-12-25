import assert from 'node:assert/strict';
import test from 'node:test';
import {captureApiSample} from '../src/dashboard/api-sample.mjs';
import {analysisPrompt,apiAnalysisInstructions,eligibleEvidence,roundEvidence,summaryOnly,validateDecision} from '../src/dashboard/observations.mjs';

const at=Date.parse('2026-12-02T16:01:00Z');
const session={accountId:'123',reportEdition:'marketing',goal:'观察转化',firstOrderCostFen:4000};
const totals={spendFen:1250,impressions:150,clicks:5,conversions:2};
function page(level,total=1,index=1) {
  const idField=level==='ad'?'promotion_id':'material_id';
  const offset=(index-1)*20;
  const rows=Array.from({length:Math.min(total-offset,20)},(_,i)=>({
    id:String((level==='ad'?2000:3000)+offset+i),name:'业务名称',...totals,
  }));
  return {page:index,pageSize:20,total,rows,idField,idLabel:level==='ad'?'广告ID':'素材ID',
    dataTopic:level==='ad'?'BASIC_DATA':'MATERIAL_DATA',sortField:idField};
}
function reportClient(dailyRows=1,adTotal=32,materialTotal=1) {
  const calls=[];
  const client={
    async readReportRange(account,from,to,{edition}) {
      calls.push({account,from,to,edition});
      return {days:dailyRows?[{date:from,...totals}]:[],totals:dailyRows?totals:{spendFen:0,impressions:0,clicks:0,conversions:0}};
    },
    async readReportDetails(query) {calls.push(query);return page(query.level,query.level==='ad'?adTotal:materialTotal,query.page);},
  };
  return {client,calls};
}
test('同一北京时间自然日按户和版本采三份报表，包括第21条、分页覆盖及独立的转化口径',async()=>{
  const {client,calls}=reportClient();
  const sample=await captureApiSample(client,session,at);
  assert.deepEqual(calls[0],{account:'123',from:'2026-12-03',to:'2026-12-03',edition:'marketing'});
  assert.deepEqual(calls.slice(1),[['ad',1],['material',1],['ad',2]].map(([level,page])=>({
    advertiserId:'123',startDate:'2026-12-03',endDate:'2026-12-03',edition:'marketing',level,page,
  })));
  assert.equal(sample.source,'oceanengine-api');assert.equal(sample.sampledAt,at);
  assert.equal(sample.paid,null);assert.equal(sample.platformAt,null);assert.deepEqual(sample.projects,[]);
  assert.deepEqual(Object.fromEntries(Object.keys(totals).map(k=>[k,sample[k]])),totals);
  assert.equal(sample.collectionStatus,'ok');assert.equal(sample.apiReports.ad.total,32);
  const short=summaryOnly(sample);
  assert.equal(short.empty,false);assert.equal(short.source,sample.source);
  assert.equal(short.apiReports.ad.sampledRows,32);assert.equal(short.apiReports.ad.rows,undefined);
  assert.equal(short.apiReports.ad.pagesRead,2);assert.equal(short.apiReports.ad.complete,true);
  const model=roundEvidence(sample);
  assert.equal(model.editionReports.marketing.apiReports.ad.rows[20].id,'2020');
  assert.equal(model.editionReports.marketing.apiReports.material.rows.length,1);
  assert.equal(model.apiReports,undefined);
  assert(!JSON.stringify(model).includes('业务名称'));
  assert(!eligibleEvidence(session,sample,sample,at));
});

test('两类明细各自最多5页，报告最后的总数、截断及完整覆盖；模型证据不含名称',async()=>{
  const {client,calls}=reportClient(1,100,135);
  const frame=await captureApiSample(client,session,at);
  const {ad,material}=frame.apiReports;
  assert.equal(calls.length,11);
  for (const entry of [ad,material]) {
    assert.equal(entry.page,1);assert.equal(entry.pageSize,20);assert.equal(entry.pagesRead,5);
    assert.equal(entry.sampledRows,100);assert.equal(entry.rows.length,100);
  }
  assert.equal(ad.complete,true);assert.equal(material.complete,false);assert.equal(material.total,135);
  const input=analysisPrompt(session,frame,frame,[]);
  assert(Buffer.byteLength(input)<=220_000);assert(!input.includes('业务名称'));
  assert.equal(JSON.parse(input).current.editionReports.marketing.apiReports.material.rows[99].id,'3099');
  // Summaries and prompts created from single-page samples saved by the prior version.
  const {editionReports,...oldFrame}=frame;
  oldFrame.apiReports.ad=page('ad',55);
  const legacy=roundEvidence(oldFrame).apiReports.ad;
  assert.equal(legacy.pagesRead,1);assert.equal(legacy.sampledRows,20);assert.equal(legacy.complete,false);
});

test('全量报表跟随总数翻到新末页，遇到重复页仍取得其后有效行',async()=>{
  const {client}=reportClient();
  client.readReportDetails=async({level,page:index})=>{
    if (level==='ad') return page(level,index<6?105:126,index);
    const result=page(level,180,index);
    if (index===6) result.rows=page(level,180,5).rows;
    assert.ok(index<=9);
    return result;
  };
  const sample=await captureApiSample(client,session,at,undefined,{fullReport:true});
  const {ad,material}=sample.apiReports;
  assert.equal(ad.pagesRead,7);
  assert.equal(ad.sampledRows,126);
  assert.equal(ad.complete,false);
  assert.match(ad.coverageIssue,/105.*126/u);
  assert.equal(material.pagesRead,9);
  assert.equal(material.sampledRows,160);
  assert.equal(material.ambiguousIds.length,20);
  assert.equal(material.complete,false);
});

test('全量报表总数持续上移但页内没有新增明细时停止追页并给出重试原因',async()=>{
  const {client}=reportClient();
  client.readReportDetails=async({level,page:index})=>{
    if (level==='ad') return page(level,0,index);
    const result=page(level,20*(index+1),index);
    result.rows=page(level,40,1).rows;
    assert.ok(index<=2);
    return result;
  };
  const sample=await captureApiSample(client,session,at,undefined,{fullReport:true});
  assert.equal(sample.apiReports.material.pagesRead,2);
  assert.equal(sample.apiReports.material.sampledRows,20);
  assert.equal(sample.apiReports.material.complete,false);
  assert.match(sample.editionReports.marketing.errors.material,/第 2 页.*新的明细/u);
});

test('全量仅复核发生漂移的那份报表，从第一页取得一组一致的最新数据',async()=>{
  for (const cause of ['total','duplicate','order']) {
    const {client}=reportClient();
    const starts=new Map();
    let targetCalls=0;
    client.readReportDetails=async({edition,level,page:index})=>{
      const key=edition+'/'+level;
      if (index===1) starts.set(key,(starts.get(key)??0)+1);
      if (key!=='standard/material') return page(level,1,index);
      targetCalls++;
      const attempt=starts.get(key);
      const data=page(level,cause==='total' && attempt===1 && index===1 ? 107:108,index);
      data.rows.forEach(row=>{row.name='读取'+attempt;});
      if (index===6 && attempt===1) {
        if (cause==='duplicate') data.rows[0].id='3099';
        if (cause==='order') [data.rows[3],data.rows[4]]=[data.rows[4],data.rows[3]];
      }
      return data;
    };
    const frame=await captureApiSample(client,{...session,reportEdition:'both'},at,undefined,{fullReport:true});
    const report=frame.editionReports.standard.apiReports.material;
    assert.equal(report.complete,true);
    assert.equal(report.sampledRows,108);
    assert.equal(report.pagesRead,6);
    assert.equal(report.rechecked,true);
    assert.ok(report.rows.every(row=>row.name==='读取2'));
    assert.equal(targetCalls,12);
    assert.deepEqual(Object.fromEntries(starts),{'standard/ad':1,'standard/material':2,'marketing/ad':1,'marketing/material':1});
  }
});

test('复核在首页或后页限流时仍保留首轮的有效行、原读取时间和退避原因；撤权丢弃整轮',async()=>{
  for (const failurePage of [1,2]) {
    const {client}=reportClient();
    let attempt=0,now=at,denied=false;
    const message='巨量报表请求过于频繁，请在 300 秒后重试';
    client.readReportDetails=async({level,page:index})=>{
      if (level!=='material') return page(level,0,index);
      if (index===1) attempt++;
      if (attempt===2) {
        now=at+500;
        if (index===failurePage) throw Object.assign(new Error(message),{status:denied?403:429});
      }
      const data=page(level,108,index);
      if (index===6) data.rows[0].id='3099';
      for (const row of data.rows) row.name='读取'+attempt;
      return data;
    };
    const read=()=>captureApiSample(client,session,at,undefined,{fullReport:true,clock:()=>now});
    const frame=await read();
    const {material}=frame.apiReports;
    assert.equal(attempt,2);
    assert.equal(material.sampledRows,107);
    assert.equal(material.complete,false);
    assert.equal(material.rechecked,true);
    assert.ok(material.rows.every(row=>row.name==='读取1'));
    assert.equal(frame.editionReports.marketing.materialReadAt,at);
    assert.equal(frame.editionReports.marketing.errors.material,message);
    attempt=0;denied=true;
    await assert.rejects(read(),{status:403});
  }
});

test('首轮耗时已超过剩余预算时不对大表再走一遍',async t=>{
  let elapsed=0,starts=0;
  t.mock.method(performance,'now',()=>elapsed);
  const {client}=reportClient();
  client.readReportDetails=async({level,page:index})=>{
    if (level==='ad') return page(level,1,index);
    if (index===1) starts++;
    elapsed+=1000;
    const data=page(level,1600,index);
    if (index===80) data.rows[0].id='4579';
    return data;
  };
  const sample=await captureApiSample(client,session,at,undefined,{fullReport:true});
  const {material}=sample.apiReports;
  assert.equal(material.pagesRead,80);
  assert.equal(material.sampledRows,1599);
  assert.equal(material.complete,false);
  assert.equal(starts,1);
  assert.equal(material.rechecked,undefined);
});

test('翻页期间总数变化、重复记录或排序边界倒退时，保留去重后的对象并标记部分覆盖',async()=>{
  for (const drift of ['total','duplicate','order']) {
    const {client}=reportClient();
    client.readReportDetails=async({level,page:index})=>{
      const total=level==='material'?1:(drift==='total' && index===2?28:24);
      const result=page(level,total,index);
      if (index===2 && drift==='duplicate') result.rows[0].id='2019';
      if (index===2 && drift==='order') result.rows[0].id='1901';
      return result;
    };
    const {apiReports:{ad}}=await captureApiSample(client,session,at);
    assert.equal(ad.complete,false);assert.equal(ad.pagesRead,2);
    assert.equal(ad.total,drift==='total'?28:24);
    assert.equal(ad.sampledRows,ad.total-(drift==='duplicate'?1:0));
    assert.equal(new Set(ad.rows.map(r=>r.id)).size,ad.sampledRows);
  }
});

test('页内排序倒退时保留已读行，不能作为完整覆盖或稳定的续页依据',async()=>{
  for (const [total,badPage,sortById] of [[20,1,true],[105,3,false]]) {
    const {client}=reportClient();
    client.readReportDetails=async({level,page:index})=>{
      const report=page(level,level==='ad'?total:1,index);
      if (level==='ad') {
        if (!sortById) report.sortField='stat_cost';
        if (index===badPage) {
          if (sortById) [report.rows[2],report.rows[3]]=[report.rows[3],report.rows[2]];
          else report.rows[3].spendFen++;
        }
      }
      return report;
    };
    const {apiReports:{ad}}=await captureApiSample(client,session,at);
    assert.equal(ad.sampledRows,Math.min(total,100));
    assert.equal(ad.complete,false);
    if (total>100) assert.equal(ad.stablePages,false);
  }
});

test('后续页拒绝授权整轮失败；120秒预算保留成功部分并标记未完成的报表',async t=>{
  const {client}=reportClient();
  client.readReportDetails=async({level,page:index})=>{
    if (index>1) throw Object.assign(new Error('无权读取'),{status:403});
    return page(level,25);
  };
  await assert.rejects(captureApiSample(client,session,at),{status:403});
  const deadline=new AbortController();
  t.mock.method(AbortSignal,'timeout',ms=>{assert.equal(ms,120_000);return deadline.signal;});
  const signals=[];
  client.readReportRange=async(_id,_from,_to,options)=>{signals.push(options.signal);return {days:[],totals:{}};};
  client.readReportDetails=({level},{signal})=>new Promise((resolve,reject)=>{
    signals.push(signal);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    if (level==='material') deadline.abort();
  });
  const timedOut=await captureApiSample(client,session,at);
  assert.equal(timedOut.collectionStatus,'partial');assert.equal(timedOut.empty,true);
  assert.match(timedOut.editionReports.marketing.errors.ad,/120 秒/u);
  assert.equal(signals.length,3);assert(signals.every(signal=>signal.aborted));
});

test('无账户日记录保留广告或素材读数，全空禁止发给模型；已返回零数记录有别于无记录',async()=>{
  const partial=await captureApiSample(reportClient(0,0,1).client,session,at);
  assert.equal(partial.empty,false);assert.equal(partial.spendFen,null);assert.equal(partial.conversions,null);
  assert.equal(partial.apiReports.material.total,1);
  const empty=await captureApiSample(reportClient(0,0,0).client,session,at);
  assert.equal(empty.empty,true);assert.equal(empty.collectionStatus,'empty');
  assert.throws(()=>analysisPrompt(session,empty,null,[]),/暂无可分析数据/u);
  const {client}=reportClient(0,0,0);
  client.readReportRange=async()=>({days:[{date:'2026-12-03'}],totals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
  const zero=await captureApiSample(client,session,at);
  assert.equal(zero.empty,false);assert.equal(zero.spendFen,0);
});

test('公司或服务凭据授权失效时整轮失败，最多并发两项，取消同轮其他未完成请求',async()=>{
  for (const status of [401,403,503]) {
    const {client}=reportClient();
    let concurrent=0,peak=0,finishAd,materialAborted=false;
    client.readReportDetails=({level},{signal})=>new Promise((resolve,reject)=>{
      concurrent++;peak=Math.max(peak,concurrent);
      if (level==='ad') {
        finishAd=()=>{concurrent--;reject(Object.assign(new Error('报表请求失败'),{status,fatalAuth:status===503}));};
      } else {
        signal.addEventListener('abort',()=>{materialAborted=true;concurrent--;reject(signal.reason);},{once:true});
        finishAd();
      }
    });
    await assert.rejects(captureApiSample(client,session,at),{status});
    assert.equal(peak,2);assert.equal(materialAborted,true);assert.equal(concurrent,0);
  }
  const {client,calls}=reportClient();
  await assert.rejects(captureApiSample(client,session,at,AbortSignal.abort()),{name:'AbortError'});
  assert.equal(calls.length,0);
});

test('模型只获同日同版 API 证据，广告启停是当轮对象建议，素材、未知对象和草案被拒绝',async()=>{
  const frame=await captureApiSample(reportClient().client,session,at);
  const prompt=prior=>JSON.parse(analysisPrompt(session,frame,prior,[]));
  assert.equal(prompt(frame).previous.source,frame.source);
  for (const prior of [{...frame,statDate:'2026-12-02'},{...frame,source:'browser'},{...frame,reportEdition:'standard'}]) {
    assert.equal(prompt(prior).previous,null);
  }
  assert.equal(prompt(frame).current.paid,null);
  assert.match(apiAnalysisInstructions,/开关、预算、出价/u);
  const result={summary:'需核实广告状态和后续样本',decisions:[{action:'pause',projectId:'2000',reason:'待运营核对当前开关'}]};
  assert.deepEqual(validateDecision(result,frame),result);
  for (const id of ['3000','9999']) {
    assert.throws(()=>validateDecision({...result,decisions:[{...result.decisions[0],projectId:id}]},frame),/未知项目/u);
  }
  assert.throws(()=>validateDecision({...result,proposals:[{kind:'bid'}]},frame),/只接受广告建议/u);
});

test('两版分开保留查询结果、失败原因和已成功的页，双版不生成整户合计',async()=>{
  const {client}=reportClient();
  const calls=[];
  let inFlight=0,peak=0;
  const track=async(edition,level,run)=>{
    calls.push([edition,level]);peak=Math.max(peak,++inFlight);
    try {await new Promise(resolve=>setImmediate(resolve));return run();}
    finally {inFlight--;}
  };
  client.readReportRange=(_id,from,_to,{edition})=>track(edition,'daily',()=>{
    if (edition==='standard') throw new Error('标准日报暂不可用');
    return {days:[{date:from,...totals}],totals};
  });
  client.readReportDetails=({edition,level,page:index})=>track(edition,level,()=>{
    if (edition==='marketing' && level==='material') throw new Error('该版本未开放素材报表');
    if (index===2) throw new Error('翻页超时');
    return page(level,level==='ad'?24:0,index);
  });
  const frame=await captureApiSample(client,{...session,reportEdition:'both'},at);
  const {standard,marketing}=frame.editionReports;
  assert.equal(peak,2);assert.equal(calls.length,8);
  assert.equal(frame.collectionStatus,'partial');assert.equal(frame.empty,false);
  assert.equal(frame.spendFen,null);assert.deepEqual(frame.apiReports,{});
  assert.equal(standard.status,'partial');assert.equal(standard.totals,null);
  assert.equal(marketing.status,'partial');assert.deepEqual(marketing.totals,totals);
  assert.match(standard.errors.daily,/日报/u);assert.match(marketing.errors.material,/素材/u);
  assert.equal(marketing.apiReports.material,undefined);assert.equal(standard.apiReports.material.total,0);
  assert.equal(standard.apiReports.ad.sampledRows,20);assert.equal(standard.apiReports.ad.complete,false);
  assert.match(standard.errors.ad,/翻页/u);
  const short=summaryOnly(frame);assert.equal(short.editionReports.standard.apiReports.ad.rows,undefined);
  const prompt=JSON.parse(analysisPrompt(session,frame,null,[]));
  assert.equal(prompt.current.editionReports.marketing.apiReports.ad.rows.length,20);
  assert(!JSON.stringify(prompt).includes('业务名称'));
});

test('双版建议逐版核验同名 ID；旧标准场次的账户日报注明 BASIC_DATA 且不能与新标准日报对比',async()=>{
  const client=reportClient().client;
  const both=await captureApiSample(client,{...session,reportEdition:'both'},at);
  const item={projectId:'2000',action:'wait',reason:'等待更多样本'};
  const decision={summary:'分别复核两个版本',decisions:[{...item,edition:'standard'},{...item,edition:'marketing'}]};
  assert.deepEqual(validateDecision(decision,both),decision);
  for (const invalid of [item,{...item,edition:'both'},{...item,edition:'marketing',projectId:'3000'}]) {
    assert.throws(()=>validateDecision({summary:'复核',decisions:[invalid]},both),/未知项目/u);
  }
  const standard=await captureApiSample(client,{...session,reportEdition:'standard'},at);
  const {editionReports:oldGroups,...legacy}=standard;
  assert.equal(roundEvidence(legacy).legacyDailyDataTopic,'BASIC_DATA');
  assert.equal(JSON.parse(analysisPrompt(session,standard,legacy,[])).previous,null);
  assert.equal(JSON.parse(analysisPrompt(session,legacy,standard,[])).previous,null);
});

test('双版一版全失败或为空，另一版仍可读；任一版授权失效丢弃整轮',async()=>{
  const {client}=reportClient();
  let fatal=false;
  client.readReportRange=async(_id,from,_to,{edition})=>{
    if (edition==='standard') throw Object.assign(new Error('标准日报读取失败'),{status:503});
    return {days:[{date:from,...totals}],totals};
  };
  client.readReportDetails=async({edition,level})=>{
    if (edition==='standard') throw Object.assign(new Error('标准明细读取失败'),{status:fatal?403:503});
    return page(level,1);
  };
  const config={...session,reportEdition:'both'};
  const sample=await captureApiSample(client,config,at);
  assert.equal(sample.collectionStatus,'partial');assert.equal(sample.editionReports.standard.status,'error');
  assert.equal(sample.editionReports.marketing.status,'ok');assert.equal(sample.empty,false);
  fatal=true;await assert.rejects(captureApiSample(client,config,at),{status:403});
  const empty=await captureApiSample(reportClient(0,0,0).client,config,at);
  assert.equal(empty.empty,true);assert.equal(empty.editionReports.standard.status,'empty');
  assert.equal(empty.editionReports.marketing.status,'empty');
});

test('一版日报卡住至整轮超时，另一版可先取得两种明细的首页并完成5页；超100条属正常采样上限',async t=>{
  const deadline=new AbortController();
  t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
  const {client}=reportClient();
  const started=[];
  client.readReportRange=async(_id,_from,_to,{edition,signal})=>{
    if (edition==='marketing') return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return {days:[],totals:{},dataTopic:'STD_BASIC_DATA'};
  };
  client.readReportDetails=async({level,page:index,edition})=>{
    started.push([edition,level,index]);
    return page(level,125,index);
  };
  const pending=captureApiSample(client,{...session,reportEdition:'both'},at);
  await new Promise(resolve=>setImmediate(resolve));
  const inFlight=started.slice();deadline.abort();
  const {collectionStatus,editionReports}=await pending;
  assert.equal(collectionStatus,'partial');
  assert.equal(editionReports.standard.status,'ok');assert.equal(editionReports.standard.dailyDataTopic,'STD_BASIC_DATA');
  assert.equal(editionReports.marketing.status,'error');assert.equal(editionReports.marketing.dailyDataTopic,undefined);
  assert.equal(inFlight.length,10);
  assert.deepEqual(inFlight.slice(0,2),[['standard','ad',1],['standard','material',1]]);
  for (const report of Object.values(editionReports.standard.apiReports)) {
    assert.equal(report.pagesRead,5);assert.equal(report.total,125);
    assert.equal(report.sampledRows,100);assert.equal(report.complete,false);
  }
});

test('满载双版证据保留两轮各400个对象，超出输入预算时仅省略最早的历史参考',async()=>{
  const metrics=Object.fromEntries(Object.keys(totals).map(key=>[key,Number.MAX_SAFE_INTEGER]));
  const {client}=reportClient();
  client.readReportRange=async(_id,date)=>({days:[{date}],totals:metrics});
  client.readReportDetails=async({level,page:index})=>{
    const data=page(level,120,index);
    data.rows=data.rows.map((row,i)=>({...row,id:String(10000000000000000000n+BigInt(20*(index-1)+i)),...metrics}));
    return data;
  };
  const cfg={...session,reportEdition:'both',shareHistory:true};
  const frame=await captureApiSample(client,cfg,at);
  const text='中'+'\u0000'.repeat(599);
  const references=['最近','其次','最早'].map(sessionId=>({sessionId,
    aiPlanDraft:{nextPlan:Array(4).fill({action:text,condition:text,metric:text})}}));
  const input=analysisPrompt(cfg,frame,frame,[],references), evidence=JSON.parse(input);
  assert(Buffer.byteLength(input)<=220_000);assert.equal(evidence.historyReferencesOmitted,1);
  assert.equal(references.length,3);
  assert.deepEqual(evidence.openingReferences.map(r=>r.sessionId),['最近','其次']);
  for (const point of [evidence.current,evidence.previous]) {
    assert.equal(point.apiReports,undefined);
    for (const group of Object.values(point.editionReports)) {
      assert.equal(group.apiReports.ad.rows.length,100);assert.equal(group.apiReports.material.rows.length,100);
    }
  }
  assert.match(apiAnalysisInstructions,/standard＝智擎版（标准投放）/u);
  assert.match(apiAnalysisInstructions,/marketing＝标准版（原营销升级版）/u);
});
