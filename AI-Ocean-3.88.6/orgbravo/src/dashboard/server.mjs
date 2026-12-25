import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {openDashboard} from './store.mjs';
import {acquireDashboardOwner} from './dashboard-owner.mjs';
import {openSharedSettings} from './shared-settings.mjs';
import {transaction} from '../runtime/store.mjs';
import {deletePlan,getPlan,listPlans,savePlan,updatePlan} from './plans.mjs';
import {attachLivePlanRows,enrichLivePlans} from './live-metrics.mjs';
import {attachPlanEvidence} from './plan-evidence.mjs';
import {planActivity,saveDecisionFeedback} from './action-review.mjs';
import {PlanClose} from './plan-close.mjs';
import {buildPlanInsights} from './plan-insights.mjs';
import {buildAllocationPreview} from './allocation-preview.mjs';
import {planOpeningReadiness} from './plan-opening.mjs';
import {BusinessFeedback} from './business-feedback.mjs';
import {planDaily} from './plan-daily.mjs';
import {planCapture} from './plan-capture.mjs';
import {dashboardReports} from './report-routes.mjs';
import {companyAccounts,companies} from './company-accounts.mjs';
import {createCompanyReportClients} from './classified-report-clients.mjs';
import {trackDirectoryContinuity} from './directory-continuity.mjs';
import {importCompanyHistory} from './company-history.mjs';
import {saveUnitCounts} from './live-units.mjs';
import {conversation,recentTurns} from './conversation.mjs';
import {planGrants} from './plan-ai.mjs';
import {Dashboard} from './engine.mjs';
import {createChatGPT} from './chatgpt.mjs';
import {historicalSessions,historicalState,historicalRound} from './history.mjs';
import {ledger as defaultLedger} from './ledger.mjs';
import * as defaultPlatform from './platform.mjs';

const assets=new Map([['/',['index.html','text/html']],['/index.html',['index.html','text/html']],
  ['/app.js',['app.js','text/javascript']],['/style.css',['style.css','text/css']],
  ['/api-reports.mjs',['api-reports.mjs','text/javascript']],
  ['/live-wall.mjs',['live-wall.mjs','text/javascript']],['/live-wall.css',['live-wall.css','text/css']]]);
for (const name of ['delivery-ui','delivery-grants','delivery-shutdown','delivery-actions','delivery-business','delivery-templates','delivery-opening']) {
  assets.set('/'+name+'.mjs',[name+'.mjs','text/javascript']);
}
const failure=(status,message)=>Object.assign(new Error(message),{status});
const connectionRoutes=new Set(['/api/settings','/api/models','/api/connect','/api/disconnect']);
const sessionAccountRoutes=new Set(['/api/stop','/api/mode','/api/switch','/api/reconcile','/api/close-scope',
  '/api/resume','/api/sample','/api/report-edition','/api/conversation']);
const normalBodyLimit=32*1024, closeScopeBodyLimit=1024*1024;

// Only these method/path pairs can reach a managed-delivery service. Query fields are
// whitelisted per view; identity, policy and credentials never come from URL parameters.
const managedRoutes=new Map([
  ['GET opening',['accountId','projectId','trigger']],
  ['GET insights/allocation-preview',[]],['POST insights/allocation-preview',[]],
  ['POST close-schedule',[]],['GET close-schedules/{key}',[]],['POST close-schedules/{key}/revoke',[]],
  ['GET insights',[]],['GET close-preview',[]],['POST close',[]],['GET closes/{key}',[]],
  ...['recheck','scope','handoff','revoke'].map(action=>['POST closes/{key}/'+action,[]]),
  ['GET actions',['limit','cursor']],['GET actions/{key}/preview',[]],
  ...['draft','confirm','reconcile','cancel'].map(action=>['POST actions/{key}/'+action,[]]),
  ['GET templates',['limit','cursor']],['POST templates/learn',[]],['POST templates/diff',[]],
  ['GET create-intents',['limit','cursor']],['GET create-intents/{key}',[]],['POST create-intents/preview',[]],
  ...['confirm','recheck','revoke'].map(action=>['POST create-intents/{key}/'+action,[]]),
  ['GET business',['accountId','phase','basis']],
  ['GET business/history',['accountId','phase','basis','anchor','goal','limit']],
  ['GET business/replay',['accountId','phase','basis','asOf']],
  ['GET business/evaluation',['accountId','phase','basis','referencePlanId']],['POST business/archive',[]],
]);
const managedRoots=new Set([...managedRoutes.keys()].map(key=>key.split(' ')[1].split('/')[0]));
const planIdPattern=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const resourceKey=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u;

function managedRoute(method,url) {
  const match=/^\/api\/live-plans\/([^/]+)\/(.+)$/u.exec(url.pathname);
  if (!match) return;
  const parts=match[2].split('/'),root=parts[0];
  if (!managedRoots.has(root)) return;
  if (!planIdPattern.test(match[1])) throw failure(400,'排期编号格式无效');
  let key;
  if (parts.length>1 && ['actions','closes','close-schedules','create-intents'].includes(root) &&
      !(method==='POST' && root==='create-intents' && parts.length===2 && parts[1]==='preview')) {
    try {key=decodeURIComponent(parts[1]);} catch {throw failure(400,'资源编号无效');}
    if (!resourceKey.test(key)) throw failure(400,'资源编号无效');
    parts[1]='{key}';
  }
  const name=parts.join('/'),allowed=managedRoutes.get(method+' '+name);
  if (!allowed) throw failure(404,'入口不存在');
  const query={};
  for (const [k,v] of url.searchParams) {
    if (!allowed.includes(k) || Object.hasOwn(query,k) || !v || v.length>512) throw failure(400,'查询参数无效或重复');
    if (k==='limit') {
      const max=root==='business'?50:100;
      if (!/^[1-9]\d{0,2}$/u.test(v) || Number(v)>max) throw failure(400,'分页数量无效');
      query[k]=Number(v);
    } else {
      if (k==='accountId' && !/^\d{1,64}$/u.test(v) || k==='referencePlanId' && !planIdPattern.test(v) ||
          k==='asOf' && (!/^\d{1,16}$/u.test(v) || !Number.isSafeInteger(Number(v)))) throw failure(400,'查询参数格式无效');
      query[k]=v;
    }
  }
  return {id:match[1].toLowerCase(),name,root,key,query};
}

async function body(req,limit=normalBodyLimit) {
  if (req.headers['content-type']?.split(';')[0]!=='application/json') throw failure(415,'需要 application/json');
  if (Number(req.headers['content-length'])>limit) throw failure(413,'请求内容过大');
  const chunks=[]; let size=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length;
    if (size>limit) {req.resume();throw failure(413,'请求内容过大');}
    chunks.push(chunk);
  }
  let value;
  try { value=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw failure(400,'无效 JSON'); }
  if (!value || typeof value!=='object' || Array.isArray(value)) throw failure(400,'需要 JSON 对象');
  return value;
}
function reply(res,code,value) {
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(value));
}

async function dashboardConnection(ai,preferences,spaces) {
  const csrf=randomBytes(32).toString('base64url');
  function readEfforts(list) {
    const available=ai.modelEfforts?.() ?? {};
    return Object.fromEntries(list.filter(model=>Object.hasOwn(available,model)).map(model=>[model,available[model]]));
  }
  let models=await ai.cachedModels?.() ?? [];
  let modelEfforts=readEfforts(models);
  let pendingCatalog,generation=0;
  const changed=()=>failure(409,'连接已变更，请在新连接下刷新模型');
  function refreshCatalog() {
    if (pendingCatalog) return pendingCatalog;
    const request=ai.models().then(list=>{
      if (pendingCatalog!==request) throw changed();
      modelEfforts=readEfforts(list);
      models=list;
      return list;
    }).finally(()=>{
      if (pendingCatalog===request) pendingCatalog=undefined;
    });
    pendingCatalog=request;
    return request;
  }
  async function checkModel(model,effort='',status=409) {
    if (typeof model!=='string' || !model.trim() || model.length>180) throw failure(status,'请在连接与设置中选择模型');
    if (typeof effort!=='string' || (effort && !/^[a-z0-9_-]{1,32}$/.test(effort))) throw failure(status,'推理强度无效');
    if (!models.includes(model) || (effort && !Object.hasOwn(modelEfforts,model))) await refreshCatalog();
    if (!models.includes(model)) throw failure(status,'请为当前 ChatGPT 账户重新选择可用模型');
    if (effort && !modelEfforts[model]?.includes(effort)) throw failure(status,'所选模型不支持该推理强度，请重新选择');
  }
  async function requireAI(mode) {
    if (mode!=='suggest' && mode!=='auto') return;
    const before=generation;
    const connection=await ai.status();
    if (!connection.connected || !connection.sharing || connection.pending) throw failure(409,'请先连接 ChatGPT 并授权使用订阅额度');
    const {model,reasoningEffort}=preferences.read();
    await checkModel(model,reasoningEffort);
    if (generation!==before) throw changed();
  }
  async function state() {
    return {connection:await ai.status(),settings:preferences.read(),models,modelEfforts};
  }
  const waitForRevokedSubmissions=async()=>{
    const results=await Promise.allSettled(Array.from(spaces.values(),space=>Promise.resolve().then(()=>space.engine.waitForRevokedSubmission())));
    const failed=results.find(r=>r.status==='rejected');if (failed) throw failed.reason;
  };
  async function handle(req,res,path,token=csrf,company) {
    if (req.method==='GET' && path==='/api/settings') return reply(res,200,{...await state(),csrf:token});
    if (req.method!=='POST') throw failure(404,'入口不存在');
    if (req.headers['x-csrf-token']!==token) throw failure(403,'请刷新看板后重试');
    const data=await body(req);
    if (company && Object.hasOwn(data,'company') && data.company!==company) throw failure(403,'请求中的公司与当前工作区不一致');
    if (path==='/api/models') return reply(res,200,{models:await refreshCatalog(),modelEfforts});
    if (path==='/api/settings') {
      const before=generation,previous=preferences.read();
      const effort=Object.hasOwn(data,'reasoningEffort')?data.reasoningEffort:data.model===previous.model?previous.reasoningEffort:'';
      await checkModel(data.model,effort,400);
      if (generation!==before) throw changed();
      const current=preferences.read();
      try {
        if (current.model!==data.model || current.reasoningEffort!==effort) {
          // Invalidate old work in every queue before committing the one shared choice.
          for (const space of spaces.values()) space.engine.invalidateModel();
          preferences.save(data.model,effort);
        }
      } finally {await waitForRevokedSubmissions();}
      return reply(res,200,{ok:true});
    }
    let result;
    try {
      for (const space of spaces.values()) space.pauseAI();
      generation++;
      models=[];
      modelEfforts={};
      pendingCatalog=undefined;
      result=path==='/api/connect'?await ai.begin():await ai.disconnect();
    } finally {await waitForRevokedSubmissions();}
    return reply(res,200,result);
  }
  return {handle,state,checkModel,requireAI,generation:()=>generation};
}

async function openWorkspace({directory,company,platform,ledger,ai,connection,preferences,client,accounts,owners,busyElsewhere,worker,includeHistory}) {
  const owned=openDashboard(join(directory,'companies',company),{company});
  const accountScope=async()=>({accountIds:(await accounts(company)).advertisers.map(a=>a.advertiserId)});
  async function checkAccounts(ids,{signal,fresh=false,forWrite=false}={}) {
    if (!Array.isArray(ids) || !ids.length || ids.length>100 || new Set(ids).size!==ids.length || ids.some(id=>typeof id!=='string' || !/^\d{1,64}$/u.test(id))) throw failure(400,'请填写完整广告户号');
    signal?.throwIfAborted();
    const verify=forWrite?client?.checkSharedAccounts:(client?.checkReadAccounts??client?.checkSharedAccounts);
    if (fresh && typeof verify==='function') {
      if (await verify.call(client,ids,{signal})!==true) throw failure(403,'当前公司的最新授权目录无法核实该户归属');
      signal?.throwIfAborted();return;
    }
    if (fresh && typeof client?.listReportAccounts==='function') {
      // Separate company clients are already bound to their business directory. Read it directly to bypass the list cache.
      const list=await client.listReportAccounts({signal});signal?.throwIfAborted();
      const wanted=new Set(ids),seen=new Set();
      for (const row of list?.advertisers??[]) if (wanted.has(row.advertiserId)) {
        if (seen.has(row.advertiserId) || row.company!=null && row.company!==company) throw failure(403,'最新账户目录的公司归属不唯一');
        seen.add(row.advertiserId);
      }
      if (seen.size!==wanted.size) throw failure(403,'当前公司的最新授权目录无法核实该户归属');
      return;
    }
    const cancelled=Promise.withResolvers(),abort=()=>cancelled.reject(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    try {
      // Other readers share the directory request. A cancelled plan releases
      // its own wait without stopping those readers.
      const scope=await (signal?Promise.race([accountScope(),cancelled.promise]):accountScope());
      const allowed=new Set(scope.accountIds);
      if (ids.some(id=>!allowed.has(id))) throw failure(403,'广告户不属于当前公司或尚无已核实的 API 归属');
    } finally {signal?.removeEventListener('abort',abort);}
  }
  const storedConflict=owned.db.prepare(`SELECT 1 FROM plan_directory_conflicts
    WHERE account_id IN (SELECT value FROM json_each(?)) LIMIT 1`);
  async function checkWriterAccounts(ids,options={}) {
    await checkAccounts(ids,{...options,fresh:true,forWrite:true});
    if (storedConflict.get(JSON.stringify(ids))) throw failure(403,'当前公司的账户归属冲突尚未解除');
  }
  const boundSession=owned.db.prepare("SELECT config->>'$.accountId' AS account,config->>'$.planId' AS plan FROM shows WHERE id=?");
  function requireBinding(request) {
    const row=typeof request.sessionId==='string' && boundSession.get(request.sessionId);
    if (!row || row.account!==request.accountId || request.planId!=null && request.planId!==row.plan ||
        request.company!=null && request.company!==company) throw failure(403,'平台请求与本公司登记的场次、账户或排期不符');
  }
  const checkedWriter=(request,signal)=>checkWriterAccounts([request.accountId],{signal}).then(()=>true);
  const scopedPlatform={};
  for (const method of ['capture','setEnabled','verifyStopped']) {
    scopedPlatform[method]=async request=>{
      try {
        if (method==='setEnabled' && !request.reconcileOnly && typeof request.checkReportAccess==='function') {
          // The engine already obtained the fresh dispatch decision. The same domain callback will
          // run again at the page boundary and includes all accounts used by a shared round.
          requireBinding(request);
        } else if (method==='setEnabled' || request.closeGrant) {
          await checkWriterAccounts([request.accountId],{signal:request.signal});
        } else await checkAccounts([request.accountId],{signal:request.signal});
        request.signal?.throwIfAborted();
      } catch (error) {
        if (method!=='setEnabled') throw error;
        // Only the company check has run. A new switch was never handed to
        // the platform. A retry still has its original outstanding receipt.
        const reason=request.signal?.aborted?'本次读取已取消':'本次未能核实广告户的公司归属';
        return request.reconcileOnly
          ? {status:'uncertain',note:reason+'，原指令的回读仍待核实。'}
          : {status:'skipped',note:reason+'，项目开关指令未发给浏览器。'};
      }
      if (method==='setEnabled' && !request.reconcileOnly && typeof request.checkReportAccess!=='function') {
        return platform.setEnabled({...request,checkReportAccess:signal=>checkedWriter(request,signal)});
      }
      return platform[method](request);
    };
  }
  // An injected platform owns all its capabilities. A report-only installation
  // must never acquire a browser from the default platform behind its back.
  const captureInventory=typeof platform.captureInventory==='function'
    ? request=>platform.captureInventory(request) : undefined;
  const readAdAvailability=typeof platform.readAdAvailability==='function'
    ? (...args)=>platform.readAdAvailability(...args) : undefined;
  if (captureInventory) scopedPlatform.captureInventory=async request=>{
    await checkWriterAccounts([request.accountId],request);
    const result=await captureInventory(request);
    await checkWriterAccounts([request.accountId],request);
    return result;
  };
  for (const method of ['draftManagedAction','executeManagedAction']) {
    if (typeof platform[method]!=='function') continue;
    scopedPlatform[method]=async request=>{
      // The managed action service checks the whole frozen scope at dispatch. Bind the actual lease
      // to its company-local SID here. Reuse its fresh final check instead of re-reading the same directory twice.
      const hasCheck=typeof request.checkReportAccess==='function';
      try {
        requireBinding(request);
        if (request.action?.accountId!==request.accountId || request.action?.projectId!==request.projectId) throw failure(403,'托管对象与当前项目或账户不一致');
        request.signal?.throwIfAborted();
        if (!hasCheck || request.reconcileOnly) await checkedWriter(request,request.signal);
      } catch (error) {
        if (method==='draftManagedAction') throw error;
        return {status:request.reconcileOnly?'uncertain':'skipped',clicked:request.reconcileOnly?null:false,
          note:request.reconcileOnly?'本次不能核实原账户，沿原收据待核。':'本次不能核实账户归属，未向平台派发。'};
      }
      return platform[method](hasCheck?request:{...request,checkReportAccess:signal=>checkedWriter(request,signal)});
    };
  }
  let scheduled,engine,daily,closes,stopTracking;
  try {
    stopTracking=trackDirectoryContinuity(owned.db,client);
    scheduled=planCapture(owned.db,client,checkAccounts,Date.now,{captureInventory,readAdAvailability});
    engine=new Dashboard({db:owned.db,ai,ledger,platform:scopedPlatform,reportClient:client,checkAccounts:checkWriterAccounts,readSettings:preferences.read,
      planCandidateReader:(planId,accountId,at)=>scheduled.managedCandidates?.(planId,accountId,at)??[],
      accountCaptureAllowed:(planId,accountId,at)=>scheduled.accountCaptureAllowed(planId,accountId,at),
      accountReadAllowed:(planId,accountId,at)=>scheduled.accountReadAllowed(planId,accountId,at),
      latestApi:(scope,at,options)=>scheduled.latestApi({...scope,company:scope.company ?? company},at,options)});
    engine.checkAccounts=checkWriterAccounts;
    engine.businessFeedback=new BusinessFeedback(engine);
    closes=new PlanClose(engine);
    const old=owned.db.prepare('SELECT model,reasoning_effort,shared_connection FROM settings WHERE id=1').get();
    if (!old.shared_connection) transaction(owned.db,()=>{
      const shared=preferences.read();
      if (preferences.credentialDirectory!==resolve(directory,'companies',company)) engine.pauseAnalysis();
      else if (old.model!==shared.model || old.reasoning_effort!==shared.reasoningEffort) engine.invalidateModel();
      owned.db.prepare('UPDATE settings SET shared_connection=1 WHERE id=1').run();
    });
    daily=planDaily(owned.db,async(id,date,options)=>{
      await checkAccounts([id],options);
      options.signal.throwIfAborted();
      const report=await client.readReportRange(id,date,date,options);
      return report.days.length ? report.totals : null;
    });
  } catch (error) {
    stopTracking?.();
    await Promise.allSettled([scheduled?.close(),engine?.stopWorker()]);
    owned.close();
    throw error;
  }
  let importing;
  let ready=!existsSync(join(directory,'dashboard.sqlite3')) ||
    !!owned.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='company_history_import'").get();
  async function prepare() {
    if (!ready) {
      importing??=owners().then(mapping=>{
        importCompanyHistory(owned.db,{sourceDirectory:directory,company,owners:mapping});
        ready=true;
      }).finally(()=>{importing=null;});
      await importing;
    }
  }
  const livePlans=(plans,detail=false)=>{
    const now=Date.now();
    const measured=enrichLivePlans(owned.db,plans,now,{detail});
    const contexts=engine.planAI.contexts(plans);
    const collected=scheduled.enrich(daily.enrich(measured),now);
    const summaries=closes.summaries(plans);
    return attachPlanEvidence(owned.db,collected,now,{detail}).map(plan=>({...attachLivePlanRows(plan,{now}),
      managedDeliveryFull:true,openingReadiness:true,aiMode:engine.planAI.visibleMode(plan.id,contexts.get(plan.id).summary),handoffSummary:summaries.get(plan.id)}));
  };
  const pollDaily=async()=>{
    try { await daily.tick(); }
    catch { console.error('本机账户日报存储失败，请检查数据目录与可用空间'); }
  };
  const pollScheduled=async()=>{
    try { await scheduled.tick(); }
    catch { console.error('本机排期采集存储失败，请检查数据目录与可用空间'); }
  };
  async function pollBrowser() {
    if (!captureInventory) return;
    // The scheduler owns per-account reservations. A slow account must leave
    // the remaining browser slots available on subsequent wakes.
    try {await scheduled.tickBrowser();}
    catch {console.error('本机浏览器盘点存储失败，请检查数据目录与可用空间');}
  }
  function wakeCollectors() {
    if (!worker || !ready) return;
    void pollScheduled();
    pollBrowser();
  }
  const chat=conversation({db:owned.db,ai,engine,checkModel:connection.checkModel});
  engine.onPlanAiChange=id=>chat.cancel(id);
  let modeReleases=0;
  const csrf=randomBytes(32).toString('base64url');
  async function workspaceState(id) {
    const requestedLegacy=id?.startsWith('legacy:');
    if (requestedLegacy && !includeHistory) throw failure(404,'历史场次不存在');
    let scope,historyUnavailable;
    try {
      await prepare();
      if (includeHistory) scope=await accountScope();
    } catch (error) {
      if (requestedLegacy) throw error;
      historyUnavailable=ready || error?.status
        ? '广告账户目录暂时无法核实归属，已隐藏待核的旧历史。'
        : '旧看板的归属迁移尚未完成，当前仅显示本公司已保存的场次。';
    }
    const local=requestedLegacy?{sessions:engine.sessions()}:engine.state(id);
    // An omitted accountIds would read the entire pre-split ledger.
    const legacy=scope?historicalSessions({limit:60,...scope}):[];
    const selected=id??local.session?.id??legacy[0]?.id;
    let view=local;
    if (selected?.startsWith('legacy:')) {
      view=scope && historicalState(selected,scope);
      if (!view) throw failure(404,'历史场次不存在');
    }
    return {managedCandidates:[],...view,sessions:[...local.sessions,...legacy],...await connection.state(),csrf,...(historyUnavailable && {historyUnavailable})};
  }
  let timer,dailyTimer,browserTimer,handoff,recovering,retryRecoveryAt=0;
  function recoverHandoffs() {
    if (recovering || engine.shutdown.signal.aborted || Date.now()<retryRecoveryAt) return;
    recovering=Promise.resolve().then(()=>closes.recover()).catch(()=>{
      retryRecoveryAt=Date.now()+10_000;
      console.error('本机交接收据尚未核清，保留原批次并延后重试。');
    }).finally(()=>{recovering=null;});
  }
  function tick() {
    if (!worker || engine.shutdown.signal.aborted) return;
    recoverHandoffs();
    if (handoff) return;
    if (ready) return engine.tick();
    // Before the first verified import, only finish a handoff in the owned company DB.
    // The ending branch flushes its local ledger and never dispatches platform or model work.
    const row=owned.db.prepare("SELECT * FROM shows WHERE status='ending' AND blocked IS NULL ORDER BY created,id LIMIT 1").get();
    if (!row) return;
    handoff=engine.browserStep(engine.shutdown.signal,row).catch(error=>{
      if (!engine.shutdown.signal.aborted) engine.block(row,error);
    }).finally(()=>{handoff=null;});
  }
  async function managedRequest(req,res,route) {
    const {id,name,root,key,query}=route,isPost=req.method==='POST';
    let data;
    if (isPost) {
      if (req.headers['x-csrf-token']!==csrf) throw failure(403,'请刷新看板后重试');
      const received=await body(req,root==='templates' || name==='close' || name==='close-schedule' || name==='closes/{key}/scope'?closeScopeBodyLimit:normalBodyLimit);
      if (Object.hasOwn(received,'company') && received.company!==company) throw failure(403,'请求中的公司与当前工作区不一致');
      const {company:discarded,...fields}=received;
      data=fields;
    }
    // A local receipt stays readable during account directory, model or importer outages.
    const stop=engine.shutdownPlans,acts=engine.managedActions,create=engine.createIntents;
    // Frozen receipts remain addressable in their original company after the
    // operator removes the schedule. They cannot authorize a new submission.
    if (name==='close-schedules/{key}' || name==='close-schedules/{key}/revoke') {
      const receipt=isPost?await stop.scheduled.revoke(id,key,data):stop.scheduled.detail(id,key);
      if (!res.destroyed) reply(res,200,receipt);
      return;
    }
    const plan=engine.planAI.need(id);
    const biz=engine.businessFeedback;
    let result;
    switch (name) {
      case 'opening': result=planOpeningReadiness(engine,id,query); break;
      case 'insights/allocation-preview':
        result=buildAllocationPreview(owned.db,plan,data,engine.clock(),ids=>
          client?.knownSharedAccountScope?.(ids) ?? (client?.hasKnownAccountConflict?.(ids)===true));
        break;
      case 'close-schedule': result=await stop.scheduled.submit(id,data); break;
      case 'insights': result=buildPlanInsights(owned.db,plan,engine.clock()); break;
      case 'close-preview': result=await stop.preview(id); break;
      case 'close': result=await stop.submit(id,data); break;
      case 'closes/{key}': result=stop.detail(id,key); break;
      case 'closes/{key}/recheck': result=await stop.recheck(id,key,data); break;
      case 'closes/{key}/scope': result=await stop.scope(id,key,data); break;
      case 'closes/{key}/revoke': result=await stop.revoke(id,key,data); break;
      case 'closes/{key}/handoff': result=await stop.handoff(id,key,data); break;
      case 'actions': result=acts.list(id,query); break;
      case 'actions/{key}/preview': result=acts.preview(id,key); break;
      case 'actions/{key}/draft': {
        const cancel=new AbortController();
        const abort=()=>cancel.abort();
        res.once('close',abort);
        try { result=await acts.draft(id,key,data,{signal:AbortSignal.any([cancel.signal,engine.shutdown.signal])}); }
        finally {res.off('close',abort);}
        break;
      }
      case 'actions/{key}/confirm': result=await acts.confirm(id,key,data); break;
      case 'actions/{key}/reconcile':
      case 'actions/{key}/cancel':
        if (Object.keys(data).length) throw failure(400,'按原请求键操作时不能提交新的目标或参数');
        result=name.endsWith('/cancel')?await acts.cancel(id,key):await acts.reconcile(id,key);
        if (name.endsWith('/cancel')) await engine.waitForRevokedSubmission(result.accountId);
        break;
      case 'templates': result=create.templates(id,query); break;
      case 'templates/learn': result=await create.learn(id,data); break;
      case 'templates/diff': result=await create.diff(id,data); break;
      case 'create-intents': result=create.list(id,query); break;
      case 'create-intents/preview': result=await create.preview(id,data); break;
      case 'create-intents/{key}': result=create.detail(id,key); break;
      case 'create-intents/{key}/confirm': result=await create.confirm(id,key,data); break;
      case 'create-intents/{key}/recheck': result=await create.recheck(id,key,data); break;
      case 'create-intents/{key}/revoke':
        result=await create.revoke(id,key,data);
        await engine.waitForRevokedSubmission(result.accountId);
        break;
      case 'business': result=biz.summary(id,query); break;
      case 'business/history': result=biz.history(id,query); break;
      case 'business/replay': result=biz.replay(id,query); break;
      case 'business/evaluation': result=biz.evaluate(id,query); break;
      case 'business/archive': result=biz.archive(id,data); break;
      default: throw failure(404,'入口不存在');
    }
    if (isPost && (root==='close' || root==='closes' || root==='close-schedule' || name.endsWith('/confirm') || name.endsWith('/reconcile') || name.endsWith('/recheck'))) tick();
    if (!res.destroyed) return reply(res,200,result);
  }
  async function handle(req,res,url) {
    const route=managedRoute(req.method,url);
    if (route) return managedRequest(req,res,route);
    const id=url.searchParams.get('sessionId');
    if (req.method==='GET' && url.pathname==='/api/state') {
      if (url.searchParams.get('tokenOnly')==='1') return reply(res,200,{csrf});
      return reply(res,200,await workspaceState(id));
    }
    if (req.method==='GET' && (url.pathname==='/api/conversation' || (url.pathname==='/api/round' && !id?.startsWith('legacy:')))) {
      if (!ready && id && !engine.row(id)) {
        // A bookmarked pre-split row is readable only after a successful import.
        try {await prepare();} catch {throw failure(404,'当前公司工作区没有此场次');}
      }
      const s=engine.need(id);
      return reply(res,200,url.pathname==='/api/conversation'?{turns:recentTurns(owned.db,s.id)}:engine.detail(s.id,url.searchParams.get('id')));
    }
    const livePlanRoute=/^\/api\/live-plans\/([^/]+)(?:\/(units|daily|mode|activity|feedback|handoff(?:\/ack)?))?$/u.exec(url.pathname);
    if (req.method==='GET' && livePlanRoute?.[2]==='mode' && url.searchParams.get('mode')==='suggest') {
      const plan=engine.planAI.need(livePlanRoute[1]);
      return reply(res,200,engine.planAI.visibleMode(plan.id,engine.planAI.detail(plan)));
    }
    if (req.method==='GET' && !ready) {
      const localList=url.pathname==='/api/live-plans' && owned.db.prepare('SELECT 1 FROM delivery_plans LIMIT 1').get();
      const localPlan=livePlanRoute && getPlan(owned.db,livePlanRoute[1]);
      if (!localList && !localPlan) await prepare();
    }
    const planRoute=/^\/api\/plans\/([^/]+)(?:\/(delete))?$/u.exec(url.pathname);
    if (req.method==='GET' && planRoute && !planRoute[2]) {
      const plan=getPlan(owned.db,planRoute[1]);
      if (!plan) throw failure(404,'直播场次不存在');
      return reply(res,200,{plan});
    }
    if (req.method==='GET' && url.pathname==='/api/plans') {
      return reply(res,200,listPlans(owned.db,url.searchParams.get('before')));
    }
    if (req.method==='GET' && url.pathname==='/api/live-plans') {
      const {plans,nextBefore}=listPlans(owned.db,url.searchParams.get('before'),
        url.searchParams.get('overview')==='1'?{overviewAt:Date.now()}:{});
      const summaries=livePlans(plans).map(({accounts,...summary})=>summary);
      return reply(res,200,{plans:summaries,nextBefore});
    }
    if (req.method==='GET' && livePlanRoute?.[2]==='handoff') return reply(res,200,closes.view(livePlanRoute[1]));
    if (req.method==='GET' && livePlanRoute?.[2]==='activity') {
      const plan=engine.planAI.need(livePlanRoute[1]),limit=url.searchParams.get('limit'),cursor=url.searchParams.get('cursor'),evidenceId=url.searchParams.get('evidenceId');
      if (limit!==null && (!/^[1-9]\d{0,2}$/u.test(limit) || Number(limit)>100)) throw failure(400,'活动记录分页数量无效');
      return reply(res,200,planActivity(owned.db,plan,Date.now(),{...(limit!==null && {limit:Number(limit)}),...(cursor!==null && {cursor}),...(evidenceId!==null && {evidenceId})}));
    }
    if (req.method==='GET' && livePlanRoute?.[2]==='mode') {
      const plan=engine.planAI.need(livePlanRoute[1]),context=engine.planAI.contexts([plan]).get(plan.id);
      let candidates;
      if (engine.planAI.visibleMode(plan.id,context.summary).canConfigure) {
        try {
          await checkAccounts(plan.accountIds);
          candidates=await engine.planAI.candidates(plan,context);
        } catch {
          // Local permissions are still available for withdrawal during an outage.
        }
      }
      const current=engine.planAI.need(plan.id),after=engine.planAI.contexts([current]).get(current.id);
      return reply(res,200,engine.planAI.visibleMode(current.id,engine.planAI.detail(current,after,after.summary.revision===context.summary.revision?candidates:undefined)));
    }
    if (req.method==='GET' && livePlanRoute && !livePlanRoute[2]) {
      const plan=getPlan(owned.db,livePlanRoute[1]);
      if (!plan) throw failure(404,'直播场次不存在');
      return reply(res,200,{plan:livePlans([plan],true)[0]});
    }
    if (req.method==='GET' && url.pathname==='/api/round') {
      const round=includeHistory && historicalRound(id,url.searchParams.get('id'),await accountScope());
      if (!round) throw failure(404,'采样记录不存在'); return reply(res,200,round);
    }
    if (req.method!=='POST' || !url.pathname.startsWith('/api/')) throw failure(404,'入口不存在');
    if (req.headers['x-csrf-token']!==csrf) throw failure(403,'请刷新看板后重试');
    const data=await body(req,url.pathname==='/api/close-scope' || livePlanRoute?.[2]==='mode'?closeScopeBodyLimit:normalBodyLimit);
    if (Object.hasOwn(data,'company') && data.company!==company) throw failure(403,'请求中的公司与当前工作区不一致');
    // All three writes affect only this company's local records. Handoff must work
    // even when the account directory, legacy importer or model is unavailable.
    if (livePlanRoute?.[2]==='handoff') {
      const result=await closes.handoff(livePlanRoute[1],data);
      tick();
      return reply(res,200,result);
    }
    if (livePlanRoute?.[2]==='handoff/ack') return reply(res,200,closes.acknowledge(livePlanRoute[1],data));
    if (livePlanRoute?.[2]==='feedback') return reply(res,200,saveDecisionFeedback(owned.db,engine.planAI.need(livePlanRoute[1]),data,Date.now()));
    if (livePlanRoute?.[2]==='mode') {
      const plan=engine.planAI.need(livePlanRoute[1]),context=engine.planAI.contexts([plan]).get(plan.id);
      engine.planAI.assertRevision(context,data);
      if (data.mode!=='observe' && engine.shutdownPlans.scheduled.active(plan.id)) throw failure(409,'预约关停处理中，可关闭 AI 停止后续点击');
      const grants=planGrants(data,plan);
      let candidates;
      if (data.mode!=='observe' && !engine.planAI.isLocalDowngrade(context,data)) {
        if (!context.summary.canConfigure) throw failure(409,'本场 AI 授权尚未开放或已到排期结束时间');
        if (!['suggest','auto'].includes(data.mode) || data.backgroundConsent!==true) throw failure(400,'请确认本场全部投放户的后台分析授权');
        const generation=connection.generation();
        await prepare();
        await checkWriterAccounts(plan.accountIds);
        if (data.mode==='auto') candidates=await engine.planAI.candidates(plan,context,grants);
        await connection.requireAI(data.mode);
        if (generation!==connection.generation()) throw failure(409,'模型连接已变更，请刷新后重新授权本场');
      }
      const result=engine.planAI.apply(plan.id,data,candidates);
      const ids=new Set([...plan.accountIds,...context.shows.keys(),...context.reviews.map(r=>engine.need(r.id).accountId)]).values();
      let pendingError;
      const waitMembers=async()=>{for (const aid of ids) {
        try {await engine.waitForRevokedSubmission(aid);} catch(error) {pendingError??=error;}
      }};
      await Promise.all([waitMembers(),waitMembers(),waitMembers()]);
      if (pendingError) throw pendingError;
      tick();
      return reply(res,200,result);
    }
    const modeSession=url.pathname==='/api/mode'?engine.need(data.sessionId):null;
    const observedRelease=modeReleases;
    if (modeSession && data.mode==='auto' && modeSession.sampleSource==='api') throw failure(400,'API 场次仅支持采集与 AI 建议');
    const expandsSharing=modeSession && (data.shareHistory===true && modeSession.shareHistory!==true ||
      data.reviewConsent===true && engine.reviews.state(modeSession.id)?.status!=='armed');
    const downgrade=modeSession && (data.mode==='observe' || (modeSession.mode==='auto' && data.mode==='suggest' && !expandsSharing));
    const conversationSession=url.pathname==='/api/conversation'?engine.need(data.sessionId):null;
    if (conversationSession?.aiOff===true) throw failure(409,'本场已关闭 AI 问答');
    const localRelease=url.pathname==='/api/review/cancel' || (url.pathname==='/api/stop' && data.closeProjects===false) ||
      downgrade || (url.pathname==='/api/resume' && engine.need(data.sessionId).status==='ending');
    if (!localRelease) {
      await prepare();
      if (sessionAccountRoutes.has(url.pathname)) await checkAccounts([engine.need(data.sessionId).accountId]);
    }
    if (['/api/mode','/api/stop','/api/switch','/api/review/cancel','/api/report-edition','/api/close-scope'].includes(url.pathname) &&
        engine.need(data.sessionId).planAiMember) throw failure(409,'请在直播投流台调整本场全部投放户的权限');
    if (livePlanRoute?.[2]==='daily') {
      daily.toggle(livePlanRoute[1],data.enabled);
      if (worker) void pollDaily();
      return reply(res,200,{ok:true});
    }
    if (livePlanRoute?.[2]==='units') {
      return reply(res,200,{inventory:saveUnitCounts(owned.db,livePlanRoute[1],data)});
    }
    if (planRoute) {
      if (planRoute[2]==='delete') {
        if (data.company!==company) throw failure(403,'请核对场次归属公司');
        deletePlan(owned.db,planRoute[1],data);
        scheduled.cancelUnusedRead();
        daily.cancelRead(planRoute[1].toLowerCase());
        return reply(res,200,{ok:true});
      }
      await checkAccounts(data.accountIds);
      const plan=updatePlan(owned.db,planRoute[1],data);
      scheduled.cancelUnusedRead();
      wakeCollectors();
      return reply(res,200,{plan});
    }
    let result;
    switch (url.pathname) {
      case '/api/review/cancel': engine.reviews.cancel(data.sessionId); break;
      case '/api/conversation': return reply(res,200,await chat.ask(data,conversationSession.aiOffRevision??0));
      case '/api/plans': {
        await checkAccounts(data.accountIds);
        const plan=savePlan(owned.db,data);
        wakeCollectors();
        return reply(res,200,{plan});
      }
      case '/api/start':
        await checkAccounts([data.accountId]);
        await connection.requireAI(data.mode);
        if (data.sampleSource!=='api' && busyElsewhere(company)) throw failure(409,'另一个工作区正在使用浏览器监控，请先结束原场次');
        result=engine.start(data); break;
      case '/api/report-edition': engine.changeReportEdition(data); break;
      case '/api/mode':
        if (!downgrade) {
          await connection.requireAI(data.mode);
          if (observedRelease!==modeReleases) throw failure(409,'场次已关闭 AI，请刷新后重新授权');
        }
        engine.mode(data,{receivedRevision:modeSession.revision});
        // A replay from an already superseded revision acknowledges the old close.
        // A close made against the current revision still revokes pending requests.
        if (data.aiOff===true && data.expectedRevision===modeSession.revision) {
          modeReleases++;
          chat.cancel(data.sessionId);
        }
        break;
      case '/api/stop': engine.stop(data); break;
      case '/api/sample': engine.sampleNow(data.sessionId); break;
      case '/api/resume': engine.resume(data); break;
      case '/api/close-scope': engine.confirmOther(data); break;
      case '/api/switch': result=engine.manual(data); break;
      case '/api/reconcile': engine.reconcile(data); break;
      default: throw failure(404,'入口不存在');
    }
    if (['/api/mode','/api/stop','/api/review/cancel'].includes(url.pathname)) await engine.waitForRevokedSubmission(engine.need(data.sessionId).accountId);
    reply(res,200,result??{ok:true});
    tick();
  }
  function startWorkers() {
    recoverHandoffs();
    if (!worker) return;
    timer=setInterval(tick,750);timer.unref();
    const pollReports=()=>{if (ready) {void pollDaily();void pollScheduled();}};
    dailyTimer=setInterval(pollReports,5000);dailyTimer.unref();
    if (captureInventory) {
      browserTimer=setInterval(()=>{if (ready) pollBrowser();},1000);browserTimer.unref();
      if (ready) pollBrowser();
    }
    tick();pollReports();
  }
  function stopReportWorkers() {
    clearInterval(dailyTimer);clearInterval(browserTimer);
    return Promise.allSettled([daily.close(),scheduled.close()]);
  }
  function pauseAI() {
    chat.cancel();
    engine.pauseAnalysis();
  }
  const activeBrowser=owned.db.prepare(`SELECT 1 FROM shows WHERE status IN ('running','ending','closing')
    AND json_extract(config,'$.sampleSource') IS NOT 'api' LIMIT 1`);
  return {handle,engine,csrf,pauseAI,startWorkers,stopReportWorkers,hasBrowserMonitor:()=>!!activeBrowser.get(),async close(){
    chat.cancel();clearInterval(timer);
    await Promise.allSettled([engine.stopWorker(),stopReportWorkers(),importing,handoff,recovering]);
    stopTracking();
    owned.close();
  }};
}

export async function serve({port=4317,directory=join(homedir(),'.local','share','ai-ocean-public','dashboard'),
  platform=defaultPlatform,ledger=defaultLedger,ai,reportClients=createCompanyReportClients(),worker=true,includeHistory=true}={}) {
  const catalog=companyAccounts(reportClients);
  const reports=dashboardReports(reportClients,catalog);
  const spaces=new Map();
  let closing,preferences,connection,releaseOwner;
  let accepting=false;
  const owners=async()=>{
    const mapping=new Map();
    const lists=await Promise.all(companies.map(company=>catalog.accounts(company)));
    for (const [index,list] of lists.entries()) for (const account of list.advertisers) {
      const id=account.advertiserId;
      mapping.set(id,mapping.has(id)?null:companies[index]);
    }
    return mapping;
  };
  const busyElsewhere=company=>companies.some(key=>key!==company && spaces.get(key)?.hasBrowserMonitor());
  async function closeStorage() {
    try {
      const closed=await Promise.allSettled([...spaces.values()].map(space=>space.close()));
      const failed=closed.find(item=>item.status==='rejected');
      if (failed) throw failed.reason;
    } finally {
      try {await ai?.close();} finally {preferences?.close();}
    }
  }
  async function handle(req,res) {
    const expectedPort=server.address()?.port;
    const hosts=['127.0.0.1:'+expectedPort,'localhost:'+expectedPort];
    if (!hosts.includes(req.headers.host) || (req.headers.origin && req.headers.origin!=='http://'+req.headers.host) ||
        req.headers['sec-fetch-site']==='cross-site') throw failure(403,'仅接受本机同源请求');
    res.setHeader('Cache-Control','no-store');
    if (!accepting) throw failure(503,'看板正在启动或退出');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url=new URL(req.url,'http://'+req.headers.host);
    if (url.pathname.startsWith('/api/reports/')) {
      const data=await reports.read(req,res,url);
      if (!res.destroyed) reply(res,200,data);
      return;
    }
    if (url.pathname==='/api/health' && req.method==='GET') return reply(res,200,{application:'AI-Ocean Dashboard',dualSourceSessions:true,aiModeSwitching:true,livePlanAiModes:true,managedDeliveryM1:true,managedDeliveryFull:true,attributedCostGate:true,sharedEvidenceDeadline:true});
    if (req.method==='GET' && /^\/company\/(orgalpha|orgbravo)\/?$/u.test(url.pathname)) url.pathname='/';
    if (assets.has(url.pathname) && req.method==='GET') {
      const [file,type]=assets.get(url.pathname);
      const path=new URL('./web/'+file,import.meta.url);
      const content=await readFile(path);
      res.writeHead(200,{'Content-Type':type.startsWith('text/')?type+'; charset=utf-8':type});res.end(content);return;
    }
    if (url.pathname==='/favicon.ico' && req.method==='GET') {res.writeHead(204);res.end();return;}
    if (connectionRoutes.has(url.pathname)) return connection.handle(req,res,url.pathname);
    const route=/^\/company\/(orgalpha|orgbravo)(\/api\/.*)$/u.exec(url.pathname);
    if (!route) throw failure(404,'请选择公司工作区');
    url.pathname=route[2];
    const workspace=spaces.get(route[1]);
    if (connectionRoutes.has(url.pathname)) return connection.handle(req,res,url.pathname,workspace.csrf,route[1]);
    return workspace.handle(req,res,url);
  }
  const server=createServer({requestTimeout:15_000,headersTimeout:10_000,maxHeaderSize:8192},
    (req,res)=>{handle(req,res).catch(e=>{
      if (res.destroyed) return;
      if (e.status===429 && Number.isSafeInteger(e.retryAfter)) res.setHeader('Retry-After',String(e.retryAfter));
      if (!res.headersSent) reply(res,e.status??400,{error:String(e.message||'请求失败').slice(0,650),...(e.fatalAuth===true && {fatalAuth:true})});
      else res.end();
    });});
  try {
    // Reserve the port before opening a ledger. An older server might own the
    // port without participating in the directory lock.
    await new Promise((ok,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',ok);});
    releaseOwner=acquireDashboardOwner(directory);
    preferences=openSharedSettings(directory);
    ai??=createChatGPT({directory:preferences.credentialDirectory});
    connection=await dashboardConnection(ai,preferences,spaces);
    for (const company of companies) {
      spaces.set(company,await openWorkspace({directory,company,platform,ledger,ai,connection,preferences,
        client:reportClients[company],accounts:catalog.accounts,owners,busyElsewhere,worker,includeHistory}));
    }
    for (const space of spaces.values()) space.startWorkers();
    accepting=true;
  } catch (error) {
    if (server.listening) await new Promise(done=>server.close(done));
    reports.close();
    if (releaseOwner) {
      try {await closeStorage();} finally {releaseOwner();}
    }
    throw error;
  }
  async function close() {
    accepting=false;
    const drained=new Promise(ok=>server.close(ok));
    // Cancel readers before closing the shared account directory, including the
    // membership check between their final HTTP response and SQLite commit.
    const stopped=Array.from(spaces.values(),space=>space.stopReportWorkers());
    reports.close();
    try {
      const results=await Promise.allSettled([drained,...stopped]);
      await closeStorage();
      const failed=results.find(item=>item.status==='rejected');
      if (failed) throw failed.reason;
    } finally {releaseOwner();}
  }
  return {url:'http://127.0.0.1:'+server.address().port,close:()=>closing??=close()};
}

if (import.meta.main) {
  const {launch} = await import('../simple/server.mjs');
  await launch();
}
