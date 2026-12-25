import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {check,createId,createInventoryLifetimeMs,digestOf,exact,inventoryList,paramKeys,premiumParams} from './create-premium-model.mjs';

const run=promisify(execFile),script=fileURLToPath(new URL('../../support/oceanengine-ad-replicate-egolite/scripts/template.py',import.meta.url));
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const hash=s=>typeof s==='string' && /^[\da-f]{64}$/u.test(s);
const key=s=>typeof s==='string' && /^[a-zA-Z\d][a-zA-Z\d_-]{0,127}$/u.test(s);
const queryLimit=q=>{exact(q,['limit','cursor']);const n=Number(q.limit??30);
  check(Number.isSafeInteger(n) && n>0 && n<=100 && (q.cursor===undefined || typeof q.cursor==='string' && /^\d{1,15}$/u.test(q.cursor)),'无效分页');
  return [q.cursor===undefined?Number.MAX_SAFE_INTEGER:Number(q.cursor),n];};
const isDigest=v=>check(hash(v),'模板版本摘要格式无效');
const perPacket=900_000;
let pythonWorkers=0;
async function packet(input) {
  const data=JSON.stringify(input);check(Buffer.byteLength(data)<=2*1024*1024,'表单记录过大',413);
  check(pythonWorkers<4,'模板比对正在忙，请稍后重试',429);pythonWorkers++;
  try {
    const child=run('python3',['-ISB',script,'packet'],{timeout:10_000,maxBuffer:4*1024*1024});
    child.child.stdin.on('error',()=>{});child.child.stdin.end(data);
    return JSON.parse((await child).stdout);
  } catch(e) {throw Object.assign(new Error(e.stderr?.trim().slice(-420)||'模板处理失败或超出资源限制'),{status:400});}
  finally {pythonWorkers--;}
}

function captures(input) {
  check(Array.isArray(input) && input.length>0 && input.length<=16 && Buffer.byteLength(JSON.stringify(input))<=perPacket,'需要有界的内联表单记录');
}
function scopeOf(plan,id) {
  check(createId(id) && plan.accountIds.includes(id),'广告账户不属于本排期',403);
}
function missingFields(t) {
  const missing=[];
  for (const l of t.layers) {
    for (const f of l.fields) if(f.state==='unknown') missing.push(l.key+'/'+f.key);
    for(const [group,v] of Object.entries(l.coverage)) if(!['complete','not_applicable'].includes(v)) missing.push(l.key+'/'+group);
    for(const p of [...(l.problems??[]),...(l.coverageIssues??[])]) missing.push(l.key+'/'+String(p).slice(0,120));
    if(l.key==='premium') {
      const map=new Map(l.fields.map(f=>[f.key,f]));
      const needed=['name','regions','ages','genders','bidMode','budgetMode','parentBidFen','parentBudgetFen',
        ...(map.get('bidMode')?.value==='percent'?['rate']:map.get('bidMode')?.value==='absolute'?['bidFen']:[]),
        ...(map.get('budgetMode')?.value==='limited'?['budgetFen']:[])];
      for(const k of needed) if(map.get(k)?.state!=='known') missing.push('premium/'+k);
    }
  }
  return [...new Set(missing)].slice(0,200);
}
function normalizedPremium(template,overrides) {
  exact(overrides,['premium']);
  const layer=template.layers.find(l=>l.key==='premium' && l.source.version==='zhiqing' && l.source.level==='premium');
  check(layer && layer.coverage.fields==='complete' && !layer.problems?.length && !layer.unmapped?.length && !layer.coverageIssues?.length,'缺少已读全的智擎溢价任务设置',409);
  const raw={},changes=overrides.premium??{};exact(changes,paramKeys);
  const seen=new Set();
  for(const f of layer.fields) {
    if(f.role==='reference')continue;
    check(paramKeys.includes(f.key) && !seen.has(f.key),'模板含未知或重复配置：'+f.key);seen.add(f.key);
    if(Object.hasOwn(changes,f.key)) raw[f.key]=changes[f.key];
    else if(f.state==='known') raw[f.key]=f.value;
    else check(f.state==='not_applicable','设置未核实：'+f.key,409);
  }
  check(Object.keys(changes).every(k=>seen.has(k)),'只接受模板中唯一配置项的覆盖值');
  return premiumParams(raw);
}

export function initCreateIntents(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS create_templates (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id), digest TEXT NOT NULL, account_id TEXT NOT NULL,
    name TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL, summary TEXT NOT NULL CHECK(json_valid(summary)),
    template TEXT NOT NULL CHECK(json_valid(template)),PRIMARY KEY(plan_id,digest),UNIQUE(plan_id,account_id,name,version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS create_intents (
    id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES delivery_plans(id),intent_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,template_digest TEXT NOT NULL,at INTEGER NOT NULL,revision TEXT NOT NULL,
    digest TEXT NOT NULL,frozen TEXT NOT NULL CHECK(json_valid(frozen)),status TEXT NOT NULL CHECK(status IN ('preview','queued','cancelled')),
    request_key TEXT,proposal_id TEXT,UNIQUE(plan_id,intent_key),UNIQUE(plan_id,request_key),
    FOREIGN KEY(plan_id,template_digest) REFERENCES create_templates(plan_id,digest)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS create_intents_by_plan ON create_intents(plan_id,at DESC);
  CREATE TABLE IF NOT EXISTS create_legacy_parents (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id),intent_key TEXT NOT NULL,account_id TEXT NOT NULL,
    template_digest TEXT NOT NULL,parent_id TEXT NOT NULL,overrides_digest TEXT NOT NULL,at INTEGER NOT NULL,
    PRIMARY KEY(plan_id,intent_key),FOREIGN KEY(plan_id,template_digest) REFERENCES create_templates(plan_id,digest)
  ) STRICT;`);
}
export class CreateIntents {
  constructor(engine){this.engine=engine;this.db=engine.db;this.inventories=new Map();}
  plan(id){return this.engine.planAI.need(id);}
  context(plan){return this.engine.planAI.contexts([plan]).get(plan.id);}
  async account(ids){check(typeof this.engine.checkAccounts==='function','公司账户归属核实接口不可用',503);
    check(await this.engine.checkAccounts([...new Set(ids)])!==false,'本公司账户归属未获核实',403);}
  templateRow(id,digest){isDigest(digest);const row=this.db.prepare('SELECT * FROM create_templates WHERE plan_id=? AND digest=?').get(id,digest);
    check(row,'本排期无此模板版本',404);return row;}
  templates(id,query={}) {
    this.plan(id);const [cursor,n]=queryLimit(query);
    const rows=this.db.prepare('SELECT rowid,summary FROM create_templates WHERE plan_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?').all(id,cursor,n+1);
    return {templates:rows.slice(0,n).map(r=>JSON.parse(r.summary)),nextCursor:rows.length>n?String(rows[n-1].rowid):null};
  }
  async learn(id,data) {
    exact(data,['accountId','name','captures']);captures(data.captures);
    const plan=this.plan(id);scopeOf(plan,data.accountId);
    check(typeof data.name==='string' && data.name.trim()===data.name && data.name.length>0 && data.name.length<=100,'模板需要名称');
    await this.account([data.accountId]);
    const template=await packet({operation:'learn',captures:data.captures,name:data.name});
    check(template.layers.length<=16 && template.layers.every(l=>l.source.accountId===data.accountId &&
      (!l.source.visibleAccountId || l.source.visibleAccountId===data.accountId) && ['zhiqing','legacy'].includes(l.source.version)),
      '模板来源户号、页面可见户号或版别与本次学习不符',403);
    // Re-reading identical settings at a new timestamp is the same template version.
    const content=structuredClone(template);for(const l of content.layers) delete l.source.capturedAt;
    const digest=digestOf({company:plan.company,accountId:data.accountId,template:content});
    return transaction(this.db,()=>{
      scopeOf(this.plan(id),data.accountId);
      const existing=this.db.prepare('SELECT summary FROM create_templates WHERE plan_id=? AND digest=?').get(id,digest);
      if(existing)return JSON.parse(existing.summary);
      const version=this.db.prepare('SELECT coalesce(max(version),0)+1 AS n FROM create_templates WHERE plan_id=? AND account_id=? AND name=?')
        .get(id,data.accountId,data.name).n;
      const at=this.engine.clock(),summary={templateDigest:digest,version,name:data.name,accountId:data.accountId,createdAt:at,
        layers:template.layers.map(l=>l.key),editions:[...new Set(template.layers.map(l=>l.source.version))],missing:missingFields(template)};
      this.db.prepare('INSERT INTO create_templates(plan_id,digest,account_id,name,version,at,summary,template) VALUES(?,?,?,?,?,?,?,?)')
        .run(id,digest,data.accountId,data.name,version,at,JSON.stringify(summary),JSON.stringify(template));return summary;
    });
  }
  async diff(id,data) {
    exact(data,['templateDigest','captures','overrides','contentOnly','targetParentId','legacyIntentKey']);
    const plan=this.plan(id),row=this.templateRow(id,data.templateDigest);
    captures(data.captures);check(data.contentOnly===undefined || typeof data.contentOnly==='boolean','contentOnly 须为布尔值');
    if(data.targetParentId!==undefined)check(createId(data.targetParentId),'父项目 ID 无效');
    if(data.legacyIntentKey!==undefined)check(key(data.legacyIntentKey),'旧版恢复须指定一次业务意图键');
    const expected=JSON.parse(row.template);
    if(data.targetParentId!==undefined || data.legacyIntentKey!==undefined)check(expected.layers.some(l=>l.source.version==='legacy' && l.source.level==='ad'),'只有旧版单元可以关联父项目');
    let parentLayer;
    if(data.legacyIntentKey) {
      const parents=expected.layers.filter(l=>l.source.level==='project' && l.source.version==='legacy');
      check(parents.length===1,'需要唯一旧版父项目模板');
      [parentLayer]=parents;
    }
    const actual=await packet({operation:'inspect',captures:data.captures}); // Normalize IDs from both source and URL before checking ownership.
    const ids=[...new Set(actual.layers.map(l=>l.source.accountId))];check(ids.length===1,'回读包含不同目标户号');
    const accounts=[row.account_id,...ids];
    for(const a of accounts)scopeOf(plan,a);await this.account(accounts);
    check(actual.layers.every(l=>!l.source.visibleAccountId || l.source.visibleAccountId===ids[0]),'回读页面可见户号与定位冲突',403);
    const saved=data.legacyIntentKey?this.db.prepare('SELECT * FROM create_legacy_parents WHERE plan_id=? AND intent_key=?').get(id,data.legacyIntentKey):null;
    const overrides=data.overrides??{},overrideHash=digestOf(overrides);
    if(saved)check(saved.template_digest===row.digest && saved.account_id===ids[0] && saved.overrides_digest===overrideHash &&
      (!data.targetParentId || data.targetParentId===saved.parent_id),'该业务意图已绑定另一父项目、模板或目标设置',409);
    const targetParentId=saved?.parent_id??data.targetParentId;
    const {legacyParentStatus,...report}=await packet({operation:'diff',template:expected,captures:data.captures,overrides,
      contentOnly:data.contentOnly??false,targetParentId,...(parentLayer && {legacyParentKey:parentLayer.key})});
    const current=this.plan(id);
    for(const a of accounts)scopeOf(current,a);
    const recovery=parentLayer && this.legacy(id,data,{parentLayer,actual,targetParentId,overrideHash,saved,legacyParentStatus,accounts});
    return {...report,templateDigest:row.digest,...(recovery && {legacyRecovery:recovery})};
  }
  legacy(id,data,{parentLayer,actual,targetParentId:target,overrideHash,saved,legacyParentStatus,accounts}) {
    const parent=actual.layers.find(l=>l.key===parentLayer.key);
    if(parent) {
      const s=parent.source,u=typeof s.url==='string' && URL.canParse(s.url)?new URL(s.url):null;
      check(s.version==='legacy' && s.level==='project' && s.formMode==='edit' && s.accountIdVerified===true && s.accountId===s.visibleAccountId &&
        createId(target) && s.projectId===target && s.projectId!==parentLayer.source.projectId &&
        u?.origin==='https://ad.oceanengine.com' && u.pathname==='/superior/create-project' &&
        u.searchParams.getAll('is_update').join(',')==='1' && u.searchParams.getAll('aadvid').join(',')===s.accountId &&
        u.searchParams.getAll('project_id').join(',')===target,'须从明确指定的已保存目标父项目编辑页复核，草稿或来源项目不能当作已建父项目',409);
      check(legacyParentStatus==='matched','目标父项目的模板配置尚未完整核实',409);
      transaction(this.db,()=>{
        const plan=this.plan(id);
        for(const a of accounts)scopeOf(plan,a);
        this.db.prepare('INSERT INTO create_legacy_parents VALUES(?,?,?,?,?,?,?) ON CONFLICT(plan_id,intent_key) DO NOTHING')
          .run(id,data.legacyIntentKey,s.accountId,data.templateDigest,target,overrideHash,this.engine.clock());
        const r=this.db.prepare('SELECT * FROM create_legacy_parents WHERE plan_id=? AND intent_key=?').get(id,data.legacyIntentKey);
        check(r.template_digest===data.templateDigest && r.parent_id===target && r.account_id===s.accountId && r.overrides_digest===overrideHash,'并发恢复的父项目或模板不符',409);
      });
    } else check(saved,'未取得这一意图的目标父项目回读，请人工核对',409);
    for(const {source:s} of actual.layers.filter(l=>l.source.level==='ad')) {
      check(s.version==='legacy' && s.projectId===target && s.parentProjectIdVerified===true && s.visibleParentProjectId===target &&
        s.accountIdVerified===true && s.visibleAccountId===s.accountId,'子单元所属父项目、账户或版别未核实',409);
    }
    return {intentKey:data.legacyIntentKey,parentProjectId:target,next:'childDraftOnly',parentCreationAllowed:false,
      platformWrite:false,source:'operator-imported-readback',note:'已保留运营导入的父项目回读，可在该父项目下继续核对子单元草稿。'};
  }
  async preview(id,data) {
    exact(data,['intentKey','accountId','projectId','templateDigest','overrides']);
    const plan=this.plan(id);scopeOf(plan,data.accountId);isDigest(data.templateDigest);
    check(key(data.intentKey) && createId(data.projectId),'业务意图键或完整项目 ID 无效');
    const row=this.templateRow(id,data.templateDigest),overrides=data.overrides??{},template=JSON.parse(row.template);
    const params=normalizedPremium(template,overrides);
    const requestDigest=digestOf({id,company:plan.company,accountId:data.accountId,projectId:data.projectId,templateDigest:row.digest,params});
    const byKey=()=>this.db.prepare('SELECT * FROM create_intents WHERE plan_id=? AND intent_key=?').get(id,data.intentKey);
    const replay=old=>{check(old.request_digest===requestDigest,'该意图键已绑定不同创建内容',409);return this.view(old);};
    const old=byKey();if(old)return replay(old);
    const flightKey=id+'/'+data.intentKey,pending=this.inventories.get(flightKey);
    if(pending){check(pending.digest===requestDigest,'该意图键正用于其他内容',409);return pending.wait;}
    check(this.inventories.size<4,'创建预览在读取清单，请稍后再试',429);
    const build=async()=>{
      await this.account([row.account_id,data.accountId]);
      const started=this.engine.clock(),revision=this.context(plan).summary.revision;
      check(typeof this.engine.platform?.captureInventory==='function','本户缺少只读任务清单接口',503);
      const raw=await this.engine.platform.captureInventory({accountId:data.accountId,statDate:day.format(started),signal:this.engine.shutdown?.signal});
      const at=this.engine.clock();check(raw?.statDate===day.format(at),'清单跨统计日',409);
      const before=inventoryList(raw,{accountId:data.accountId,projectId:data.projectId,company:plan.company,planId:id},started,at),paramsDigest=digestOf(params),intentId=randomUUID();
      const frozen={kind:'createPremium',edition:'standard',company:plan.company,planId:id,intentId,accountId:data.accountId,projectId:data.projectId,
        templateDigest:row.digest,templateVersion:row.version,params,paramsDigest,before,authorityInherited:false,
        checklist:['核对公司、账户和已有父项目','核对模板版本、覆盖项、实际人群、出价和日预算','核实全部既有任务 ID，按同一意图最多提交一次','提交后回读唯一新 ID 和设置，新对象需独立授权'],
        overrides};
      const digest=digestOf({revision,...frozen});
      return transaction(this.db,()=>{
        const previous=byKey();if(previous)return replay(previous);
        const nowPlan=this.plan(id);scopeOf(nowPlan,data.accountId);scopeOf(nowPlan,row.account_id);
        check(this.context(nowPlan).summary.revision===revision,'排期版本已变化，请重新预览',409);
        this.db.prepare("INSERT INTO create_intents(id,plan_id,intent_key,request_digest,template_digest,at,revision,digest,frozen,status) VALUES(?,?,?,?,?,?,?,?,?,'preview')")
          .run(intentId,id,data.intentKey,requestDigest,row.digest,at,revision,digest,JSON.stringify(frozen));return this.view(byKey());
      });
    };
    const wait=build();this.inventories.set(flightKey,{digest:requestDigest,wait});
    try{return await wait;}finally{this.inventories.delete(flightKey);}
  }
  entry(id,intentId) {
    this.plan(id);const row=this.db.prepare('SELECT * FROM create_intents WHERE plan_id=? AND id=?').get(id,intentId);
    check(row,'创建意图不在本排期',404);return row;
  }
  view(row) {
    const frozen=JSON.parse(row.frozen);
    const action=row.request_key?this.engine.managedActions?.detail?.(row.plan_id,row.request_key):null;
    const inventoryExpiresAt=frozen.before.readAt+createInventoryLifetimeMs;
    const status=action?.status??(row.status==='preview' && this.engine.clock()>=inventoryExpiresAt?'expired':row.status);
    return {...frozen,intentKey:row.intent_key,createdAt:row.at,expectedRevision:row.revision,digest:row.digest,inventoryExpiresAt,
      status,...(row.proposal_id && {proposalId:row.proposal_id}),
      ...(row.request_key && {requestKey:row.request_key}),...(action && {action,createdId:action.status==='verified'?action.createdId??action.observed:null})};
  }
  detail(id,intentId){return this.view(this.entry(id,intentId));}
  list(id,q={}) {this.plan(id);const [cursor,n]=queryLimit(q);
    const rows=this.db.prepare('SELECT rowid,* FROM create_intents WHERE plan_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?').all(id,cursor,n+1);
    return {intents:rows.slice(0,n).map(row=>{const {before,...v}=this.view(row);return {...v,before:{accountId:before.accountId,projectId:before.projectId,readAt:before.readAt,count:before.ids.length,complete:true}};}),nextCursor:rows.length>n?String(rows[n-1].rowid):null};}
  confirm(id,intentId,data) {
    exact(data,['requestKey','digest','expectedRevision']);check(key(data.requestKey) && hash(data.digest) && typeof data.expectedRevision==='string','确认参数无效');
    return transaction(this.db,()=>{
      const row=this.entry(id,intentId);check(row.digest===data.digest && row.revision===data.expectedRevision,'创建摘要或授权版本与原意图不符',409);
      if(row.request_key){check(row.request_key===data.requestKey,'本意图已有确认，须使用原请求键',409);return this.view(row);}
      check(row.status==='preview','该意图已撤销',409);
      check(!this.db.prepare('SELECT 1 FROM create_intents WHERE plan_id=? AND request_key=?').get(id,data.requestKey),'请求键已用于另一意图',409);
      const f=JSON.parse(row.frozen),plan=this.plan(id),ctx=this.context(plan);
      check(ctx.summary.revision===row.revision,'排期或授权版本已改变，原预览不能提交',409);scopeOf(plan,f.accountId);
      const now=this.engine.clock();
      check(f.before.readAt<=now && now<f.before.readAt+createInventoryLifetimeMs,'创建前清单已过期或读取时间异常，请重新冻结清单',409);
      const session=ctx.shows.get(f.accountId),actions=this.engine.managedActions;
      check(session && actions?.recordCreation,'本户没有可用的授权场次或提交保护',409);
      // Later ten-second reads can be display-only. Bind the last completed analysis claim,
      // retaining its own deadline. ManagedActions.collectEvidence and the final dispatch
      // recheck that the latest physical read still agrees with that specific claim.
      const current=this.db.prepare(`SELECT r.id FROM managed_model_minutes m JOIN samples r ON r.id=m.round_id
        WHERE m.sid=? AND m.rev=? AND m.minute BETWEEN ? AND ? AND m.api_at>? AND m.api_at<=? AND
          r.sid=m.sid AND r.rev=m.rev AND r.packet IS NULL AND r.analysis='done' AND r.at>? AND r.at<=?
        ORDER BY m.minute DESC LIMIT 1`).get(session.id,session.revision,Math.floor((now-60000)/60000),Math.floor(now/60000),now-60000,now,now-60000,now);
      check(current,'缺少本户本授权版本近期已完成的双源分析轮',409);
      const {kind,edition,accountId,projectId,params,paramsDigest,before,templateDigest}=f;
      const proposalId=actions.recordCreation(session,current,{kind,edition,accountId,projectId,params,paramsDigest,before,templateDigest,intentId,
        company:f.company,planId:id,direction:'create',reason:'运营逐笔确认创建溢价任务',reviewWhen:'提交后刷新同父项目的全部任务并核对新 ID 和设置'});
      const p=actions.preview(id,proposalId);check(p.kind==='createPremium' && p.accountId===f.accountId && p.projectId===f.projectId,'创建提案与冻结对象不符',409);
      const a=actions.confirm(id,proposalId,{requestKey:data.requestKey,digest:p.digest,expectedRevision:p.expectedRevision});
      check(a && typeof a.then!=='function','创建须与共享动作同步入队',503);
      this.db.prepare("UPDATE create_intents SET status='queued',request_key=?,proposal_id=? WHERE id=?").run(data.requestKey,proposalId,intentId);
      return this.detail(id,intentId);
    });
  }
  recheck(id,intentId,data={}) {exact(data,[]);const row=this.entry(id,intentId);check(row.request_key,'没有可按原键复核的创建提交',409);
    this.engine.managedActions.reconcile(id,row.request_key);return this.detail(id,intentId);}
  revoke(id,intentId,data={}) {exact(data,[]);return transaction(this.db,()=>{
    const row=this.entry(id,intentId);
    if(row.request_key)this.engine.managedActions.cancel(id,row.request_key);
    else this.db.prepare("UPDATE create_intents SET status='cancelled' WHERE id=? AND status='preview'").run(row.id);
    return this.detail(id,intentId);
  });}
}
