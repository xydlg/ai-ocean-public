import assert from 'node:assert/strict';
import test from 'node:test';
import {createDataSources} from '../src/simple/data.mjs';
import {normalizeSnapshot} from '../src/observation/normalize-snapshot.mjs';
import {browserEditionView,browserReferenceUsable,collectionHealth} from '../src/simple/collection-health.mjs';

const company='orgalpha',accountId='123456789123456789',scope={company,accountId};
const at=Date.parse('2026-12-08T12:30:00+08:00'),statDate='2026-12-08';
const counts={spend:0,shows:0,clicks:0,paid:0};
const raw={accountId,day:statDate,fullData:true,spendFilterMinFen:10,projects:[{id:'301',name:'恰好达到门槛',
  switchOn:false,spend:0.10,impr:0,clicks:0,pay:0,materialCount:1,materials:[{id:'401',name:'零消耗有付费',spend:0,impr:2,clicks:1,pay:1}]}]};
const old={accountId,date:statDate,fullData:true,spendFilterMinFen:10,edition:'旧版',summary:{...counts,spend:0.10},totalCount:1,units:[{
  id:'201',projectId:'501',...counts,spend:0.10,material:{kind:'table',totalCount:1,rows:[],
    allRows:[{id:'601',name:'低消耗有付费',...counts,paid:1}]}}]};
const inventory={accountId,statDate,complete:true,projectCount:1,targetTaskCount:0,projects:[]};
const metrics={spendFen:0,impressions:0,clicks:0,conversions:0};

function fixture(t, clock=()=>at) {
  const client={
    listReportAccounts:async()=>({advertisers:[{advertiserId:accountId,name:'测试户'}]}),
    checkSharedAccounts:async ids=>ids.length===1 && ids[0]===accountId,
    readReportRange:async()=>({days:[{date:statDate,...metrics}],totals:metrics}),
    readReportDetails:async({level,page})=>({level,page,pageSize:20,total:1,rows:[{id:'11',name:'明细',...metrics}],
      idField:'id',sortField:'id',idLabel:'ID',dataTopic:'TEST'}),
  };
  const directoryError=new Error('目录读取失败');
  const clients={[company]:client,orgbravo:{listReportAccounts:async()=>{throw directoryError;}}};
  const platform={captureInventory:async({readPartialDetails})=>{
    assert.equal(readPartialDetails,true);return inventory;
  },capture:async({accountId:id,fullData,positiveSpendOnly,includeFunnel,includePayments,includeMaterialPayments,browserEdition})=>{
    assert.equal(id,accountId);assert.equal(fullData,true);assert.equal(positiveSpendOnly,true);assert.equal(includeFunnel,false);assert.equal(includePayments,false);
    assert.equal(includeMaterialPayments,true);
    return browserEdition==='legacy'?old:raw;
  }};
  const service=createDataSources({clients,platform,clock});
  t.after(()=>service.close());
  return {client,clients,platform,service};
}

test('按企业列出目录，报表与浏览器分别保留零值和完整的广告、素材层级',async t=>{
  const {service}=fixture(t);
  const catalog=await service.listAccounts();
  assert.deepEqual(catalog.accounts,[{...scope,name:'测试户'}]);
  assert.match(catalog.errors.orgbravo,/目录读取失败/);
  const [api,browser]=await Promise.all([service.captureApi(scope),service.captureBrowser(scope)]);
  assert.equal(api.collectionStatus,'ok');
  assert.equal(api.editionReports.standard.totals.spendFen,0);
  assert.deepEqual(api.editionReports.standard.skippedReports,['material']);
  assert.equal(api.editionReports.standard.apiReports.material,undefined);
  assert.equal(api.editionReports.marketing.apiReports.material.rows[0].name,'明细');
  assert.equal(browser.collectionStatus,'ok');
  for (const group of Object.values(browser.browserEditions)) {
    assert.ok(!Object.hasOwn(group,'paid') && !Object.hasOwn(group,'deltaPaid'));
    assert.ok(!Object.hasOwn(group.projects[0],'paid'));
    assert.equal(group.projects[0].materials[0].paid,1);
  }
  assert.equal(browser.browserEditions.marketing.listReconciliation, 'matched');
  assert.equal(browser.browserEditions.marketing.projects[0].materials[0].id,'601');
  assert.equal(browser.browserEditions.standard.projects[0].spendFen,10);
  assert.equal(browser.browserEditions.standard.spendFilterMinFen,10);
  assert.equal(browser.browserEditions.marketing.spendFilterMinFen,10);
  assert.equal(browser.inventory.targetTaskCount,0);
  assert.equal(browser[Symbol.for('ai-ocean.simple.rawStandard')],raw);
  assert.ok(!JSON.stringify(browser).includes('switchOn'));
});

test('把主播名传给两版和独立盘点，巨量报表与授权请求只携带原范围',async t=>{
  const {service,client,platform}=fixture(t), names=[];
  const checked=(fn,validate)=>(...args)=>{ validate(...args);return fn(...args); };
  client.checkSharedAccounts=checked(client.checkSharedAccounts,(ids,options)=>{
    assert.deepEqual(ids,[accountId]);
    assert.deepEqual(Object.keys(options),['signal']);
  });
  for (const method of ['readReportRange','readReportDetails']) {
    client[method]=checked(client[method],params=>assert.ok(!JSON.stringify(params).includes('仅浏览器主播')));
  }
  platform.captureInventory=checked(platform.captureInventory,scope=>names.push(['inventory',scope.anchor]));
  platform.capture=checked(platform.capture,scope=>names.push([scope.browserEdition,scope.anchor]));
  const input={...scope,anchorName:'仅浏览器主播'};
 const [api,browser]=await Promise.all([service.captureApi(input),service.captureBrowser(input)]);
  assert.deepEqual(names,[['inventory',input.anchorName],['legacy',input.anchorName],['zhiqing',input.anchorName]]);
  assert.ok(!JSON.stringify(api).includes(input.anchorName));
  assert.ok(!JSON.stringify(browser).includes(input.anchorName));
});

test('两版均从对账后的当日素材中取消耗超过十元或平台付费至少一次的行',async t=>{
  const {service,platform}=fixture(t);
  const cases=[[10,0],[10.01,0],[0,1],[10,1],[11,2],[9.99,0]];
  const rows=cases.map(([spend,paid],i)=>({id:String(700+i),name:'素材'+i,spend,paid,shows:0,clicks:0}));
  platform.capture=async({browserEdition})=>browserEdition==='legacy' ?
    {...old,units:[{...old.units[0],material:{kind:'table',totalCount:rows.length,rows,allRows:rows}}]} :
    {...raw,projects:[{...raw.projects[0],materialCount:rows.length,
      materials:rows.map(({paid,shows,...r})=>({...r,pay:paid,impr:shows}))}]};
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'ok');
  for (const g of Object.values(frame.browserEditions)) {
    const project=g.projects[0];
    assert.equal(project.materialCount,6);
    assert.deepEqual(project.materialSelection,{minSpendExclusiveFen:1000,minPaidCount:1,scannedCount:6,selectedCount:4});
    assert.deepEqual(project.materials.map(m=>[m.id,m.paid]),[['701',0],['702',1],['703',1],['704',2]]);
  }
});

test('同户同日的单元素材持续差一分，仅隔离其素材，保留已核实的其他单元',async t=>{
  const {service,platform}=fixture(t);
  const issue='素材消耗合计与首页汇总不一致：明细 17.32，汇总 17.31，重读一次后仍未对齐';
  const receipt={kind:'unverified',totalCount:null,rows:[],readAt:new Date(at).toISOString(),issue};
  const second={...old.units[0],id:'202',name:'待核实单元',material:receipt};
  const group={...old,units:[old.units[0],second],totalCount:2,summary:{...old.summary,spend:0.20}};
  platform.capture=async({browserEdition})=>browserEdition==='legacy'?group:raw;
  const frame=await service.captureBrowser(scope), legacy=frame.browserEditions.marketing;
  assert.equal(frame.collectionStatus,'partial');
  assert.equal(legacy.projectCount,2);
  assert.equal(legacy.listReconciliation,'matched');
  assert.equal(legacy.spendFen,20);
  assert.deepEqual(legacy.projects[0].materials.map(m=>m.id),['601']);
  const disputed=legacy.projects[1];
  assert.equal(disputed.materialCount,null);
  assert.equal(disputed.materialCoverage,'unverified');
  assert.equal(disputed.materialSelection,undefined);
  assert.deepEqual(disputed.materials,[]);
  assert.equal(disputed.materialIssue,issue);
  assert.match(collectionHealth(frame).issues.join(' '),/待核实单元.*17.32.*17.31/);
  const options={edition:'legacy',accountId,timeZone:'Asia/Shanghai',observedAt:receipt.readAt};
  assert.throws(()=>normalizeSnapshot(group,options),/未知的旧版素材类型/);
  const normal=()=>normalizeSnapshot(group,{...options,includePayments:false,includeMaterialPayments:true});
  second.accountId='99';
  assert.throws(normal,/广告归属/);
  delete second.accountId;
  receipt.rows=[old.units[0].material.allRows[0]];
  assert.throws(normal,/未核实的素材回执与数据范围冲突/);
});

test('允许参考读数时仅保留身份和行数完整的素材，首页参考资格与严格结果分开',async t=>{
  const {service,platform}=fixture(t);
  const issue='素材消耗合计未对齐，明细 12.00 元，平台 12.01 元';
  const material={...old.units[0].material,accuracy:'approximate',issue,
    allRows:[{...old.units[0].material.allRows[0],spend:12}],summary:{...counts,spend:12.01,paid:1}};
  const legacy={...old,units:[{...old.units[0],material}]};
  const smart={...raw,projects:[{...raw.projects[0],materialAccuracy:'approximate',materialIssue:issue}]};
  platform.capture=async({browserEdition,allowApproximateMaterials})=>{
    assert.equal(allowApproximateMaterials,true);
    return browserEdition==='legacy'?legacy:smart;
  };
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'partial');
  assert.equal(browserReferenceUsable(frame),true);
  assert.equal(frame[Symbol.for('ai-ocean.simple.rawStandard')],smart);
  for(const group of Object.values(frame.browserEditions)) {
    assert.equal(group.projects[0].materialAccuracy,'approximate');
    assert.equal(group.projects[0].materialSelection.selectedCount,1);
  }
  const rawOptions={accountId,edition:'legacy',timeZone:'Asia/Shanghai',observedAt:new Date(at).toISOString(),
    includePayments:false,includeMaterialPayments:true};
  assert.throws(()=>normalizeSnapshot(legacy,rawOptions),/缺少.*参考回执/);
  material.totalCount=2;
  assert.throws(()=>normalizeSnapshot(legacy,{...rawOptions,allowApproximateMaterials:true}),/参考回执/);
  assert.equal(browserReferenceUsable(frame,{status:'partial',issues:['标准版 · 广告采集 · 素材表日期不符']}),false);
  assert.equal(browserReferenceUsable(frame,{status:'partial',issues:['智擎版 · 广告采集 · 当前户授权待核']}),false);
  assert.equal(browserReferenceUsable({browserEditions:{},inventory:{}},{status:'partial',issues:['素材页超时']}),false);
});

test('素材全部未入选仍是完整读取，缺失付费次数不能当作零',async t=>{
  const {service,platform}=fixture(t);
  const low={...raw.projects[0].materials[0],spend:10,pay:0};
  platform.capture=async({browserEdition})=>browserEdition==='legacy' ? old :
    {...raw,projects:[{...raw.projects[0],materials:[low]}]};
  const complete=await service.captureBrowser(scope);
  assert.equal(complete.collectionStatus,'ok');
  const project=complete.browserEditions.standard.projects[0];
  assert.equal(project.materialSelection.scannedCount,1);
  assert.equal(project.materialSelection.selectedCount,0);
  assert.deepEqual(project.materials,[]);
  low.pay=null;
  const incomplete=await service.captureBrowser(scope);
  assert.equal(incomplete.collectionStatus,'partial');
  assert.match(collectionHealth(incomplete).issues.join(' '),/缺少平台付费次数/);
});

test('1.01 各版广告、素材分别按平台实际总数翻页，最后一页不足 20 条也计入结果',async t=>{
  const {client,service}=fixture(t);
  const totals={standard:{ad:120,material:108},marketing:{ad:0,material:23}};
  const calls=new Map();
  client.readReportDetails=async({edition,level,page})=>{
    const key=edition+'/'+level,total=totals[edition][level];
    if (!calls.has(key)) calls.set(key,[]);
    calls.get(key).push(page);
    const offset=(page-1)*20;
    assert.ok(page<=Math.max(1,Math.ceil(total/20)));
    const rows=Array.from({length:Math.min(20,total-offset)},(_,i)=>({id:String(1000+offset+i),...metrics}));
    return {page,pageSize:20,total,rows,idField:'id',sortField:'id',idLabel:'ID',dataTopic:'TEST'};
  };
  const frame=await service.captureApi(scope);
  assert.equal(frame.collectionStatus,'ok');
  for (const [edition,levels] of Object.entries(totals)) for (const [level,total] of Object.entries(levels)) {
    const report=frame.editionReports[edition].apiReports[level];
    if (edition==='standard' && level==='material') {
      assert.equal(calls.has(edition+'/'+level),false);
      assert.equal(report,undefined);
      continue;
    }
    const pages=Math.max(1,Math.ceil(total/20));
    assert.deepEqual(calls.get(edition+'/'+level),Array.from({length:pages},(_,i)=>i+1));
    assert.equal(report.pagesRead,pages);
    assert.equal(report.rows.length,total);
    assert.equal(report.complete,true);
  }
});

test('缺少筛选回执或读到低于门槛的广告时，不发布这一版的业绩',async t=>{
  const {platform,service}=fixture(t);
  platform.capture=async({browserEdition})=>browserEdition==='legacy'?{...old,spendFilterMinFen:undefined}:
    {...raw,projects:[{...raw.projects[0],spend:0.09}]};
  const {browserEditions}=await service.captureBrowser(scope);
  assert.match(browserEditions.marketing.error,/未核实消耗/);
  assert.match(browserEditions.standard.error,/消耗不符合本轮筛选范围/);
});

test('某版浏览器回执错误或上游报表维度失败，其他版的有效数据照常展示',async t=>{
  const {client,platform,service}=fixture(t);
  platform.capture=async({browserEdition})=>browserEdition==='legacy'?{...old,accountId:'99'}:raw;
  client.readReportRange=async(id,a,b,{edition})=>{
    if (edition==='marketing') throw new Error('测试接口限流');
    return {days:[],totals:{}};
  };
  const api=await service.captureApi(scope),browser=await service.captureBrowser(scope);
  assert.equal(api.collectionStatus,'partial');
  assert.equal(api.editionReports.standard.totals,null);
  assert.match(api.editionReports.marketing.errors.daily,/限流/);
  assert.equal(browser.collectionStatus,'partial');
  assert.equal(browser.browserEditions.marketing.status,'error');
  assert.equal(browser.browserEditions.marketing.projectCount,null);
  assert.equal(browser.browserEditions.standard.projectCount,1);
});

test('直播间标准版等待期间已交付同轮智擎回读，标准版失败不会覆盖它',async t=>{
  const {platform,service}=fixture(t);
  const legacy=Promise.withResolvers(), started=Promise.withResolvers();
  const read=platform.capture;
  platform.capture=async input=>{
    if (input.browserEdition!=='legacy') return read(input);
    started.resolve();
    return legacy.promise;
  };
  let progress;
  const round=service.captureBrowser({...scope,anchorId:'live-room',onSmartRead:value=>{progress=value;}});
  await started.promise;
  assert.equal(progress.browserEditions.standard.projectCount,1);
  assert.equal(progress.pendingEdition,'marketing');
  assert.equal(progress.browserEditions.marketing,undefined);
  assert.deepEqual(collectionHealth(progress).issues,[]);
  legacy.reject(new Error('标准版详情未返回'));
  const final=await round;
  assert.equal(final.browserEditions.standard,progress.browserEditions.standard);
  assert.equal(final.browserEditions.marketing.status,'error');
  assert.equal(final.pendingEdition,undefined);
});

test('工作台显示采样失败原因，省略浏览器脚本栈和表单表达式',async t=>{
  const {platform,service}=fixture(t);
  platform.captureInventory=async()=>{throw new Error('项目身份待核。\n    at evaluateTask (<anonymous>:12:7); expression: function premiumDOM() {}');};
  platform.capture=async({browserEdition})=>{
    if (browserEdition==='legacy') throw new Error('page.evaluate on Page p1 timed out and the Page is still unresponsive, even after Page.stopLoading');
    return raw;
  };
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.inventory.error,'项目身份待核。');
  assert.equal(frame.browserEditions.marketing.error,'只读页面未响应，本轮未取得该版数据。');
  assert.equal(frame.browserEditions.standard.projectCount,1);
});

test('浏览器在采集中撤权后丢弃数据，无法越过目录核验',async t=>{
  const {client,platform,service}=fixture(t);
  let active=true;
  client.checkSharedAccounts=async()=>active;
  platform.capture=async({browserEdition})=>{
    if (browserEdition==='zhiqing') active=false;
    return browserEdition==='zhiqing'?raw:old;
  };
  await assert.rejects(service.captureBrowser(scope),{status:403});
  assert.equal(await service.checkAccess(scope),false);
});

test('开播前数据源只请求智擎全项目开关，跳过两版业绩和素材',async t=>{
  const {client,platform,service}=fixture(t),calls=[];
  client.checkSharedAccounts=async ids=>{
    assert.deepEqual(ids,[accountId]);
    calls.push('授权');
    return true;
  };
  const receipt={...inventory,complete:false,projectComplete:true,targetTaskComplete:false,targetTaskCount:null,
    projects:[{id:'301',targetTasks:[]}],projectSwitches:{listReadAt:at,rows:[{id:'301',enabled:true,readAt:at}]}};
  platform.captureInventory=async ({signal,...request})=>{
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(request,{...scope,statDate,anchor:'待开播主播',openingOnly:true});
    calls.push('项目开关');
    return receipt;
  };
  platform.capture=async ({browserEdition})=>{calls.push(browserEdition);return browserEdition==='legacy'?old:raw;};
  const frame=await service.captureBrowser({...scope,anchorName:'待开播主播',openingOnly:true});
  assert.deepEqual(calls,['授权','项目开关','授权']);
  assert.deepEqual(frame.inventory,receipt);
  assert.deepEqual(frame.browserEditions,{});
  assert.equal(frame[Symbol.for('ai-ocean.simple.rawStandard')],undefined);
});

test('主播采集三项操作共用同一房间身份，房间回执不混入对外报表',async t=>{
  const {platform,service}=fixture(t), calls=[];
  platform.captureInventory=async request=>{calls.push(request);return inventory;};
  platform.capture=async request=>{calls.push(request);return request.browserEdition==='legacy'?old:raw;};
  const frame=await service.captureBrowser({...scope,anchorId:'room-a',anchorName:'主播甲',sessionManaged:true});
  assert.deepEqual(calls.map(r=>r.browserEdition??'inventory'),['inventory','legacy','zhiqing']);
  assert.ok(calls.every(r=>r.company===scope.company && r.accountId===scope.accountId &&
    r.anchorId==='room-a' && r.anchor==='主播甲' && !Object.hasOwn(r,'workspaceReceiptPath')));
  assert.ok(!Object.hasOwn(frame,'anchorId') && !Object.hasOwn(frame,'workspaceReceiptPath'));
});

test('开播前开关盘点在采集中撤权或跨北京时间自然日时拒绝发布',async t=>{
  const lastMs=Date.parse('2026-12-08T23:59:59.999+08:00');
  for (const [name,issue] of [['撤权',{status:403,fatalAuth:true}],['跨日',/跨越北京时间自然日/u]]) {
    await t.test(name,async child=>{
      let now=lastMs,allowed=true;
      const {client,platform,service}=fixture(child,()=>now),calls=[];
      client.checkSharedAccounts=async()=>{calls.push('授权');return allowed;};
      platform.captureInventory=async ({openingOnly})=>{
        assert.equal(openingOnly,true);
        calls.push('项目开关');
        if (name==='撤权') allowed=false;
        else now++;
        return inventory;
      };
      platform.capture=async ({browserEdition})=>{calls.push(browserEdition);return browserEdition==='legacy'?old:raw;};
      await assert.rejects(service.captureBrowser({...scope,openingOnly:true}),issue);
      assert.deepEqual(calls,['授权','项目开关','授权']);
    });
  }
});

test('API 采样中途撤权又恢复时拒绝旧轮次，保留恢复后开始的读数',async t=>{
  let now=at, restoredAt;
  const {client,service}=fixture(t,()=>now);
  const readRange=client.readReportRange;
  client.knownSharedAccountScope=()=>({restoredAt:new Map([[accountId,restoredAt]])});
  client.readReportRange=(...args)=>{
    restoredAt=now=at+1;
    return readRange(...args);
  };
  await assert.rejects(service.captureApi(scope),{status:403,fatalAuth:true});
  assert.equal(await service.checkAccess(scope),true);
  client.readReportRange=readRange;
  const frame=await service.captureApi(scope);
  assert.equal(frame.sampledAt,restoredAt);
  assert.equal(frame.collectionStatus,'ok');
});

test('兼容远端既有分页回执，逐维度显示重复、数量及已成功的日报',async t=>{
  const {service}=fixture(t);
  const frame=structuredClone(await service.captureApi(scope));
  delete frame.editionReports.standard.skippedReports;
  const material=frame.editionReports.standard.apiReports.material={};
  Object.assign(material,{complete:false,total:85,sampledRows:84,ambiguousIds:['611'],coverageIssue:'翻页期间平台总数由 84 变为 85',
    rows:Array.from({length:84},(_,index)=>({id:String(600+index),...metrics}))});
  frame.editionReports.marketing.errors.daily='日报超时';
  const {status,issues}=collectionHealth(frame);
  assert.equal(status,'partial');
  assert(issues.some(s=>/智擎版.*素材明细.*84 变为 85.*重复 ID.*84 \/ 85/.test(s)));
  assert(issues.some(s=>/标准版.*账户日报.*超时/.test(s)));
  assert.equal(issues.length,2);
  assert.deepEqual(collectionHealth(null),{status:null,issues:[]});
});

test('API 区分有效零值、已核实无记录及各项完全失败，并保存已成功的空报表',async t=>{
  const {client,service}=fixture(t);
  client.readReportDetails=async()=>({rows:[],total:0,page:1,pageSize:20});
  assert.equal((await service.captureApi(scope)).collectionStatus,'ok'); // 零消耗日报仍是数据。
  client.readReportRange=async()=>({days:[],totals:{}});
  assert.equal((await service.captureApi(scope)).collectionStatus,'empty');
  client.readReportDetails=async()=>{throw new Error('明细服务超时');};
  assert.equal((await service.captureApi(scope)).collectionStatus,'partial');
  client.readReportRange=async()=>{throw new Error('日报服务超时');};
  const failed=await service.captureApi(scope);
  assert.equal(failed.collectionStatus,'error');
  assert.equal(collectionHealth(failed).issues.length,5);
  client.readReportDetails=async({page})=>{
    if (page===1) return {rows:[],total:21,page,pageSize:20};
    throw new Error('后续明细服务超时');
  };
  const incomplete=await service.captureApi(scope);
  assert.equal(incomplete.collectionStatus,'error');
  assert.equal(incomplete.editionReports.standard.status,'error');
  assert.equal(incomplete.editionReports.standard.apiReports.ad.complete,false);
});

test('旧 API 回执缺日报、明细行或总数时不冒充已核实的空报表',()=>{
  const group={status:'ok',totals:null,apiReports:{
    ad:{complete:true,rows:[],total:0},material:{complete:true,total:0}}};
  const health=g=>collectionHealth({source:'oceanengine-api',reportEdition:'standard',editionReports:{standard:g}});
  assert.deepEqual(health(group),{status:'partial',issues:[
    '智擎版 · 账户日报 · 未取得可核实的日报回执','智擎版 · 素材明细 · 未取得明细行或平台总数回执']});
  assert.equal(health({...group,apiReports:{ad:{rows:[],total:0},material:{complete:true}}}).status,'error');
  assert.equal(health({...group,dailyReadAt:at,apiReports:{ad:group.apiReports.ad,material:group.apiReports.ad}}).status,'empty');
});

test('浏览器两版均失败时，仍按真实盘点证据区分部分可用和完全失败',async t=>{
  const {service,platform}=fixture(t);
  platform.capture=async()=>{throw new Error('素材超时 cookie=test-secret; extra-test=more');};
  platform.captureInventory=async()=>({...inventory,complete:false,projectCount:1,projects:[
    {id:'600',name:'项目甲',targetTaskEvidence:{issue:'无法确定任务表体'}}],evidence:{issue:'无法确定任务表体'}});
  const partial=await service.captureBrowser(scope);
  const health=collectionHealth(partial);
  assert.equal(partial.collectionStatus,'partial');
  assert(health.issues.some(s=>/定向溢价任务盘点.*项目甲.*600.*任务表体/.test(s)));
  assert.equal(health.issues.length,3);
  assert(!JSON.stringify(health).includes('test-secret'));
  platform.captureInventory=async()=>{throw new Error('盘点超时');};
  const failed=await service.captureBrowser(scope);
  assert.equal(failed.collectionStatus,'error');
  assert(collectionHealth(failed).issues.some(s=>/盘点.*超时/.test(s)));
});

test('两版基础数据齐全时忽略可选漏斗缺列，并兼容历史的部分可用标记',async t=>{
  const {service,platform}=fixture(t);
  platform.capture=async({browserEdition})=>browserEdition==='legacy'?old:
    {...raw,funnelColumns:{missing:['进房率','商品点击人数'],derivable:['进房率']}};
  const frame=await service.captureBrowser(scope);
  assert.equal(frame.collectionStatus,'ok');
  for (const g of Object.values(frame.browserEditions)) assert.equal(g.status,'ok');
  const previous=structuredClone(frame);
  const group=previous.browserEditions.standard;
  delete group.projects[0].materialSelection;
  Object.assign(group,{status:'partial',collectionNotes:['平台缺少部分直播漏斗列'],funnelColumns:{missing:['商品点击人数']}});
  assert.deepEqual(collectionHealth(previous),{status:'ok',issues:[]});
  assert.equal(browserEditionView(group).status,'ok');
  assert.deepEqual(browserEditionView(group).collectionNotes,[]);
  assert.equal(group.status,'partial');
  const missing=structuredClone(previous);
  missing.browserEditions.standard.projects[0].materials[0].impressions=null;
  const incomplete=collectionHealth(missing);
  assert.equal(incomplete.status,'partial');
  assert.equal(incomplete.issues.length,1);
  assert.match(incomplete.issues[0],/智擎版.*301.*素材缺少展示数/);
  const withoutMaterials=structuredClone(previous);
  delete withoutMaterials.browserEditions.standard.projects[0].materials;
  assert.match(collectionHealth(withoutMaterials).issues[0],/智擎版.*301.*未核实素材列表/);
  platform.capture=async({browserEdition})=>browserEdition==='legacy'?{...old,units:[{...old.units[0],
    material:{kind:'live',totalCount:null,rows:[]}}]}:raw;
  assert.equal((await service.captureBrowser(scope)).collectionStatus,'ok');
});

test('定向溢价按每项实际定价核实，已盘点零任务以及零百分比均可用',async t=>{
  const {service,platform}=fixture(t);
  const project={id:'301',name:'智擎项目',targetTaskCount:3,targetTasks:[
    {id:'701',detail:{pricingMode:'percent',rate:'0'}},
    {id:'702',detail:{pricingMode:'absolute',rate:null,taskBidFen:120}},
    {id:'703',detail:null,detailIssue:'任务没有显示溢价详情入口'}
  ]};
  platform.captureInventory=async()=>({...inventory,targetTaskCount:3,projects:[project]});
  const partial=await service.captureBrowser(scope);
  assert.equal(partial.collectionStatus,'partial');
  assert.equal(collectionHealth(partial).issues.length,1);
  assert.match(collectionHealth(partial).issues[0],/定向溢价.*301.*1 个任务.*703.*没有显示溢价详情入口/);
  project.targetTasks[2].pricing={pricingMode:'percent',rate:'12.5',parentBidFen:800,taskBidFen:900};
  assert.equal((await service.captureBrowser(scope)).collectionStatus,'ok');
  platform.captureInventory=async()=>({...inventory,targetTaskCount:0,projects:[{...project,targetTaskCount:0,targetTasks:[]}]});
  assert.equal((await service.captureBrowser(scope)).collectionStatus,'ok');
});

test('并行整轮分支保留单页真实采样时间，先到的智擎只作预览，最后才交付完整回执',async t=>{
  const stamp=at+1000;
  let now=at;
  const {platform,service}=fixture(t,()=>now);
  const release=Promise.withResolvers(), ready=Promise.withResolvers();
  const ok=value=>({status:'fulfilled',value});
  let preview;
  platform.captureRoomRound=async(request,{beforeSmart,onSmartRead})=>{
    assert.equal(request.accountId,scope.accountId);
    assert.equal(request.readPartialDetails,true);
    assert.equal(request.positiveSpendOnly,true);
    await beforeSmart();
    const result={inventory:ok(inventory),smart:ok({...raw,capturedAt:new Date(stamp).toISOString()}),
      legacy:ok({...old,capturedAt:new Date(stamp+2500).toISOString()})};
    now=stamp+1000;
    await onSmartRead(result);
    ready.resolve();
    await release.promise;
    now=stamp+4000;
    return result;
  };
  platform.capture=platform.captureInventory=()=>assert.fail('并行整轮意外重复启动了旧采集');
  const pending=service.captureBrowser({...scope,anchorId:'room',anchorName:'主播',onSmartRead:value=>{preview=value;}});
  try {
    await ready.promise;
    assert.equal(preview.browserEditions.standard.capturedAt,stamp);
    assert.equal(preview.pendingEdition,'marketing');
    release.resolve();
    const frame=await pending;
    assert.equal(frame.browserEditions.standard,preview.browserEditions.standard);
    assert.equal(frame.browserEditions.marketing.capturedAt,stamp+2500);
    assert.equal(frame.completedAt,stamp+4000);
    assert.equal(frame.browserEditions.marketing.projectCount,1);
  } finally {release.resolve();}
});

test('并行整轮盘点或其中一版失败保留另一版，撤权后不得发布预览或结论',async t=>{
  const {platform,service,client}=fixture(t);
  const ok=value=>({status:'fulfilled',value});
  const bad={status:'rejected',reason:new Error('页面仍有未确认的选择')};
  platform.captureRoomRound=async()=>({inventory:bad,smart:bad,legacy:ok(old)});
  const frame=await service.captureBrowser({...scope,anchorId:'room'});
  assert.equal(frame.collectionStatus,'partial');
  assert.equal(frame.inventory.complete,false);
  assert.equal(frame.browserEditions.standard.status,'error');
  assert.equal(frame.browserEditions.marketing.projectCount,1);
  let allowed=true, count=0;
  client.checkSharedAccounts=async()=>allowed;
  platform.captureRoomRound=async(request,{beforeSmart,onSmartRead})=>{
    await beforeSmart();
    allowed=false;
    const result={inventory:ok(inventory),smart:ok(raw),legacy:ok(old)};
    await onSmartRead(result);
    return result;
  };
  await assert.rejects(service.captureBrowser({...scope,anchorId:'room',onSmartRead:()=>count++}),{status:403});
  assert.equal(count,0);
});
