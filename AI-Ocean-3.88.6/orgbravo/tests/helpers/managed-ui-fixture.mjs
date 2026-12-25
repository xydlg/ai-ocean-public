import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}
const now=Date.parse('2026-12-07T09:30:00+08:00'),from=now-45*60000,managedFrom=now-22*60000,effectAt=now-17*60000;
const accountIds=['009007199254740991','009007199254740992'],[a,b]=accountIds,projectId='009001';
const ev={todaySpendFen:500000,observedSpendFen:200000,managedSpendFen:5000,from,managedFrom,asOf:now,
  complete:false,fresh:false,gaps:[b+' 标准版缺少基线'],source:'排期日报',scope:'账户',refs:['round:e1'],platformAt:now-1000,receivedAt:now,comparable:true};
const versions={standard:ev,marketing:{...ev,todaySpendFen:0,observedSpendFen:0,managedSpendFen:null}};
const plan={id:'00000000-0000-4000-8000-000000007015',company:'orgbravo',anchor:'早场测试',douyinId:'offline',status:'live',
  startsAt:new Date(now-60000).toISOString(),endsAt:new Date(now+3600000).toISOString(),accountIds,accounts:accountIds.map(accountId=>({accountId})),
  evidence:{...ev,versions,accounts:[{...ev,accountId:a,versions},{accountId:b,gaps:['尚无新读数'],versions:{}}]},
  aiMode:{mode:'auto',revision:'rev-9',canConfigure:true},wall:{activity:[]}};
const decision={decisionId:'decision:1',sid:'local',roundId:'r:1',accountId:a,projectId,edition:'standard',action:'pause',reason:'两轮付费读数可比',
  at:effectAt-3000,evidenceRefs:['round:e1'],expectedEffect:'观察迟到回传',reviewWhen:'十五分钟后复查',missing:[],permission:{allowed:true,reason:'已授权暂停',revision:5,policyGeneration:9},
  operation:{id:'op:001',source:'auto',status:'verified',desired:false,observed:false,clicked:true,readbackAt:effectAt,note:''},
  review:{evidenceId:'review:1:2',status:'comparable',reason:'同长窗口',windowSec:900,lagSec:120,effectiveAt:effectAt,timeBasis:'readback',observedUntil:effectAt+900000,dueAt:now,revision:2,
    before:{from:effectAt-900000,to:effectAt,spendFen:20000,paid:2,costFen:10000,spendFenPerMin:1333},after:{from:effectAt,to:effectAt+900000,spendFen:0,paid:0,costFen:null,spendFenPerMin:0},evidenceRefs:['window:verified']},
  feedback:null,canFeedback:false};
const suggestion={...decision,decisionId:'decision:2',accountId:b,sid:'local-b',roundId:'r:2',evidenceRefs:['round:e2'],operation:null,review:null,reason:'需要人工复核',permission:{allowed:false,reason:'本户无暂停授权，请人工核查',revision:3},canFeedback:true};
const preview={planId:plan.id,revision:'rev-9',asOf:now,latest:null,notice:'本机休眠或离线时无法保证定时动作',
  members:accountIds.map((id,i)=>({accountId:id,sid:i?null:'local',asOf:now,enabledProjectIds:i?[]:[projectId],lockedProjectIds:i?[]:[projectId],outOfScopeProjectIds:i?[]:['9003'],
    pending:i?[]:[{operationKey:'op:pending',projectId,status:'uncertain',source:'auto'}],uncovered:!!i,gaps:i?['缺少 B 户盘点']:[],reviewStatus:i?null:'armed'})),
  alerts:[{key:'pending:a',accountId:a,message:'原指令回读待核',readAt:null}]};
const options={skip:!playwright && '设置 PLAYWRIGHT_PATH 运行离线浏览器验收',timeout:30000};
async function fixture(t,extra,sharedBrowser) {
  const browser=sharedBrowser || await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  if(!sharedBrowser)t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:900},timezoneId:'Asia/Shanghai'});
  if(sharedBrowser)t.after(()=>page.context().close());
  page.setDefaultTimeout(3500);
  await page.clock.setFixedTime(new Date(now));
  const origin='http://127.0.0.1:44988', files=new URL('../../src/dashboard/web/',import.meta.url);
  const assets=new Set(['index.html','app.js','api-reports.mjs','live-wall.mjs','style.css','live-wall.css',...['ui','grants','shutdown','actions','business','templates'].map(k=>'delivery-'+k+'.mjs')]);
  const writes=[],errors=[],reads=[],queries=[];
  const p=structuredClone(plan),handoff=structuredClone(preview),items=structuredClone([decision,suggestion]);
  const mode={planId:p.id,...p.aiMode,policyV1:null,goal:'本场成本',policyGeneration:9,policyStatus:null,
    accounts:accountIds.map((accountId,i)=>({accountId,mode:'auto',aiOff:false,supportsManaged:true,managedCandidates:i?[]:[{id:projectId,name:'项目甲'}],automaticProjectIds:i?[]:[projectId],allowPause:!i,allowEnable:false}))};
  const flags={failHandoff:false,staleMode:false,deny:false,activityFailure:false};
  const state={session:null,sessions:[],rounds:[],decisions:[],actions:[],settings:{},connection:{}};
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),asset=url.pathname.endsWith('/')?'index.html':url.pathname.slice(1);
    if (url.origin!==origin) return route.abort();
    if (assets.has(asset)) return route.fulfill({contentType:asset.endsWith('.html')?'text/html':asset.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(new URL(asset,files))});
    const owner=url.pathname.split('/')[2],path=url.pathname.replace('/company/'+owner+'/api/','');
    const post=req.method()==='POST',data=post?req.postDataJSON():null;
    if (post) writes.push({path,owner,csrf:req.headers()['x-csrf-token'],data});else {reads.push(path);queries.push(url.search);}
    const ok=json=>route.fulfill({json});
    if (path==='state') return ok({...state,csrf:'local-'+owner});
    if (path==='live-plans') return ok({plans:owner==='orgbravo'?[{...p,accounts:undefined,evidence:{...p.evidence,accounts:undefined}}]:[],nextBefore:null});
    if (owner!=='orgbravo') return route.fulfill({status:404,json:{error:'查无排期'}});
    const stem='live-plans/'+p.id;
    if (flags.deny && path.startsWith(stem)) return route.fulfill({status:403,json:{error:'排期权限失效'}});
    if (path===stem) return ok({plan:p});
    if (extra && path.startsWith(stem+'/') && await extra({part:path.slice(stem.length+1),post,data,ok,route,url})) return;
    if (path===stem+'/activity') {
      if (flags.activityFailure) return route.fulfill({status:503,json:{error:'模拟判断服务未就绪'}});
      const eid=url.searchParams.get('evidenceId');
      return ok({planId:p.id,items:eid?items.filter(i=>i.review?.evidenceId===eid):items,nextCursor:null});
    }
    if (path===stem+'/feedback') {
      const item=items.find(item=>item.decisionId===data.decisionId);
      item.feedback={outcome:data.outcome,reason:data.reason,at:now};item.canFeedback=false;
      return ok({decisionId:item.decisionId,feedback:item.feedback});
    }
    if (path===stem+'/handoff/ack') {handoff.alerts[0].readAt=now;return ok(handoff);}
    if (path===stem+'/handoff') {
      if (!post) return ok(handoff);
      if (flags.failHandoff) {flags.failHandoff=false;return route.abort('failed');}
      handoff.latest={id:'close:1',requestKey:data.requestKey,at:now,keepReview:data.keepReview,members:handoff.members};
      p.aiMode={...p.aiMode,mode:'observe',revision:'rev-next'};handoff.revision='rev-next';
      return ok({...handoff,close:handoff.latest});
    }
    if (path===stem+'/mode') {
      if (!post) return ok(mode);
      if (flags.staleMode) return route.fulfill({status:409,json:{error:'排期授权已变化'}});
      if (Object.hasOwn(data,'policyV1')) mode.policyV1=data.policyV1;
      mode.sharePlanSummaryActive=data.mode!=='observe' && mode.policyV1?.sharePlanSummary===true;mode.mode=data.mode;mode.revision+='x';p.aiMode={mode:mode.mode,revision:mode.revision,canConfigure:true};
      return ok(mode);
    }
    return route.fulfill({status:404,json:{error:'离线夹具不支持此请求'}});
  });
  return {page,writes,reads,errors,p,items,mode,handoff,flags,state,queries,goto:hash=>page.goto(origin+'/company/orgbravo/#'+hash)};
}
export {fixture,options,plan,now,from,managedFrom,effectAt,accountIds,a,b,projectId,decision,suggestion,preview};
export {playwright};
