import {businessResult,measureRead} from './outbound.mjs';
import {parseBody} from './query-json.mjs';
export {parseBody} from './query-json.mjs';
import {createHash,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {validateMaterial,sanitizeMaterial} from './material.mjs';
import {createReportHandler,createScopedDirectory,createTargetDirectory,createProjectDaily,platformBusinessRetrySeconds,platformRetrySeconds} from './ai/report-service.mjs';
import {createOceanEngineClient} from './ai/oceanengine-api.mjs';
import {dateValue,parseDailyQuery} from './ai/api-daily.mjs';
import {readDirectoryPage} from './directory/snapshot.mjs';
import {candidateWindow} from './candidate.mjs';
import {authorizedRoute,directoryPage,policyVersion,queryRoles,verificationIds} from './query-policy.mjs';

const limit=2*1024*1024, bodyLimit=32768;
const digest=s=>createHash('sha256').update(s).digest();
const fail=status=>{throw Object.assign(new Error('request rejected'),{status})};
const requireValue=(condition,status=400)=>{if(!condition)fail(status)};

export function isRetiredQueryPath(url) {
  return /^\/(?:internal\/)?v1(?:[/?]|$)/.test(url);
}

function reply(res,status,body=JSON.stringify({code:-1,error:'查询未完成'}),delay,version){
  if(res.destroyed||res.writableEnded)return;
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store',
    ...(status===429?{'Retry-After':String(delay||2)}:{}),
    ...(status===410&&{Connection:'close'}),
    ...(version&&status===200&&{'X-OE-Authorization-Version':version})});
  res.end(body);
}
async function bytes(stream,max,tooLarge=502){
  const parts=[];let size=0;
  for await(const chunk of stream){size+=chunk.length;requireValue(size<=max,tooLarge);parts.push(chunk)}
  return Buffer.concat(parts,size);
}
const decode=buf=>new TextDecoder('utf-8',{fatal:true}).decode(buf);
export async function privateText(path,credential=false,maxBytes=16384){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=await file.stat(),mode=s.mode&0o7777;
    const managed=credential&&s.uid===0&&mode===0o440&&/^\/run\/credentials\/[^/]+\.service\/[^/]+$/.test(path);
    requireValue(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=maxBytes&&(managed||([0o400,0o600].includes(mode)&&[0,process.getuid()].includes(s.uid))),503);
    return decode(await file.readFile());
  }finally{await file.close()}
}
export async function readDelivery(path,app){
  return parseDelivery(await privateText(path),app);
}
export function parseProjection(text,app){
  const d=parseBody(text);
  requireValue(Object.keys(d).sort().join(',')==='access_token,access_token_expires_at,app_id'&&String(d.app_id)===app&&
    Number.isSafeInteger(d.access_token_expires_at)&&d.access_token_expires_at>Date.now()+30000&&typeof d.access_token==='string'&&/^[!-~]{10,1024}$/.test(d.access_token),503);
  return d;
}
export function parseDelivery(text,app){
  return parseProjection(text,app).access_token;
}

const refusedCodes = new Set([40101,40102,40103,40104,40105,40107,40113,40115,40118,40119]);

async function material(fetchImpl,access,checked,invalidate,candidate) {
  const response=await fetchImpl('https://api.oceanengine.com'+checked.path,{
    method:'GET',redirect:'error',signal:AbortSignal.timeout(candidate?76000:14000),
    headers:{'Access-Token':access.token,Accept:'application/json'}});
  if(response.status!==200){
    await response.body?.cancel();
    if(response.status===429){
      const retry=response.headers.get('retry-after');
      return [429,undefined,/^\d{1,5}$/u.test(retry)?Math.max(1,Number(retry)):platformRetrySeconds];
    }
    fail(502);
  }
  let body;
  try{body=sanitizeMaterial(decode(await bytes(response.body,limit)),checked)}catch{fail(502)}
  requireValue(Buffer.byteLength(body)<=limit,502);
  const code=Number(/^\{"code":(\d{5})\}$/u.exec(body)?.[1]);
  if(refusedCodes.has(code))invalidate(access);
  const retryAfter=platformBusinessRetrySeconds(code);
  businessResult(code,retryAfter);
  if(retryAfter!==undefined)return [429,body,retryAfter];
  return [200,body];
}

async function internalData(req,operation) {
  const [contentType]=req.headersDistinct['content-type']??[];
  requireValue(req.headersDistinct['content-type']?.length===1&&/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType),415);
  requireValue(Number(req.headers['content-length']||0)<=bodyLimit,413);
  const raw=await bytes(req,bodyLimit,413);
  try{return parseBody(decode(raw),operation!=='query')}catch{fail(400)}
}

function readQuery(route,data,tenant) {
  try {
    if(route.operation==='daily'){
      const daily=parseDailyQuery(new URLSearchParams(route.suffix));
      requireValue(!route.policy||daily.startDate===route.policy.day);
      return {daily,accountId:daily.advertiserId};
    }
    requireValue(Object.keys(data).sort().join(',')==='day,params,route');
    const {day,params}=data;
    dateValue(day);
    requireValue(!route.policy||route.policy.day===day);
    const checked=validateMaterial({route:data.route,params},tenant);
    for(const key of ['start_date','end_date','start_time','end_time']){
      if(Object.hasOwn(params,key))requireValue(params[key].slice(0,10)===day);
    }
    const live=['project/list/','promotion/list/','std_project/list/'].includes(data.route);
    return {checked,accountId:checked.accountId,day,live};
  } catch { fail(400); }
}

function authenticate(keys){
  const roles=Object.keys(keys);
  requireValue(Object.hasOwn(keys,'report')&&roles.every(role=>queryRoles.includes(role)&&
    typeof keys[role]==='string'&&/^[a-fA-F0-9]{64}$/u.test(keys[role]))&&
    new Set(Object.values(keys)).size===roles.length);
  const expected=roles.map(role=>[role,digest(keys[role])]);
  return req=>{
    const auth=req.headers.authorization||'';
    requireValue(req.headersDistinct.authorization?.length===1&&/^Bearer [!-~]{32,512}$/iu.test(auth),401);
    const actual=digest(auth.slice(7));
    let role;
    for(const [key,hash] of expected)if(timingSafeEqual(hash,actual))role=key;
    requireValue(role,401);
    return role;
  };
}

export function gateway({tenant,keys,grant,allowAccount,allowRange,inventory,directoryRoot,
  candidate=false,fetchImpl=fetch,clock=()=>performance.now()}){
  requireValue(['orgalpha','orgbravo'].includes(tenant)&&typeof inventory==='function');
  const roleFor=authenticate(keys);
  const run=candidate?candidateWindow({waitForWindow:true}):operation=>operation();
  const dailyRead=createProjectDaily({clock,candidate});
  let authorization,reading,active=0,recent=[];
  function invalidate(access){
    if(access===authorization)authorization=undefined;
  }
  function transport(access,guard,requestSignal){
    return async(target,options)=>{
      const url=new URL(target);
      requireValue(options.method==='GET'&&options.redirect==='error'&&
        url.origin==='https://api.oceanengine.com'&&url.pathname.startsWith('/open_api/'),503);
      const signal=requestSignal?AbortSignal.any([options.signal,requestSignal]):options.signal;
      return run(async()=>{
        guard?.();
        requireValue(await readAuthorization()===access,503);
        guard?.();
        signal.throwIfAborted();
        const response=await fetchImpl(url,{...options,
          signal:candidate?AbortSignal.any([signal,AbortSignal.timeout(15000)]):signal});
        if(response.status===401||response.status===403)invalidate(access);
        return response;
      },signal);
    };
  }
  function apiClient(access,send){
    const client=createOceanEngineClient({accessToken:access.token,fetchImpl:send,timeoutMs:candidate?76000:15000});
    return {get(path,params){return measureRead(async()=>{
      try{return await client.get(path,params)}
      catch(error){
        const code=Number(/^API 业务错误（code=(\d+)）$/u.exec(error?.message)?.[1]);
        if(refusedCodes.has(code))invalidate(access);
        businessResult(code,platformBusinessRetrySeconds(code));
        throw error;
      }
    })}};
  }
  async function refresh(){
    const value=await grant();
    const {token,version}=typeof value==='string'
      ? {token:value,version:digest(JSON.stringify([tenant,value])).toString('hex')}:value;
    requireValue(typeof version==='string'&&policyVersion.test(version),503);
    if(!authorization||authorization.token!==token||authorization.version!==version){
      const access={token,version};
      const client=apiClient(access,transport(access));
      const scopedDirectory=createScopedDirectory(tenant,{clock,inventory,candidate});
      const handler=createReportHandler({clientToken:keys.report,tenant,scopedDirectory,clock,candidate,getClient:()=>client});
      const targets=createTargetDirectory(tenant,{clock,candidate,grantVersion:version});
      authorization=Object.assign(access,{client,scopedDirectory,handler,targets});
    }
    return authorization;
  }
  async function readAuthorization(){
    reading??=refresh().catch(error=>{authorization=undefined;throw error}).finally(()=>{reading=undefined});
    return reading;
  }

  async function legacy(req,res,query){
    const {daily,accountId,day,live,checked}=query;
    const allowed=daily?()=>allowRange(tenant,accountId,daily.startDate,daily.endDate)
      :async()=>await allowAccount(tenant,accountId,day)&&(!live||await allowAccount(tenant,accountId));
    requireValue(await allowed(),403);
    const access=await readAuthorization();
    if(!daily){
      const scope=await access.scopedDirectory.load(access.client);
      const guard=()=>requireValue(!res.destroyed&&access===authorization&&scope===access.scopedDirectory.current(),503);
      guard();
      requireValue(scope.ids.has(accountId)&&await allowed(),403);
      const result=await measureRead(()=>material(transport(access,guard),access,checked,invalidate,candidate));
      requireValue(await allowed(),403);
      requireValue(await readAuthorization()===access&&scope===access.scopedDirectory.current(),503);
      return reply(res,...result);
    }
    let status=200,headers={},body,scope;
    await access.handler(req,{
      get destroyed(){return res.destroyed},
      writeHead(code,fields){
        status=code;headers=fields;
        if(code===200)scope=access.scopedDirectory.current();
      },
      end(value){body=value}
    });
    if(res.destroyed)return;
    requireValue(body!==undefined,503);
    requireValue(await allowed(),403);
    requireValue(await readAuthorization()===access,503);
    if(status===200)requireValue(scope&&scope===access.scopedDirectory.current(),503);
    res.writeHead(status,headers);res.end(body);
  }

  async function project(res,route,data){
    const verifying=route.operation==='verify';
    const query=verifying?undefined:readQuery(route,data,tenant);
    const ids=verifying?verificationIds(data):[query.accountId];
    const {deadline}=route.policy;
    const remaining=deadline-Date.now();
    requireValue(remaining>0,504);
    const closed=new AbortController();
    const abort=()=>closed.abort();
    const signal=AbortSignal.any([closed.signal,AbortSignal.timeout(remaining)]);
    const access=await readAuthorization();
    let scope;
    function guard(){
      requireValue(!signal.aborted&&Date.now()<deadline&&!res.destroyed,504);
      requireValue(authorization===access&&(!scope||access.targets.current()===scope),503);
    }
    const send=transport(access,guard,signal);
    const client=apiClient(access,send);
    res.once('close',abort);
    try {
      guard();
      scope=await access.targets.verify(client,ids);
      guard();
      let result;
      if(verifying){
        result=[200,JSON.stringify({tenant,accountIds:ids,verifiedAtMs:scope.verifiedAtMs,expiresAtMs:scope.expiresAtMs})];
      }else if(query.daily){
        result=[200,JSON.stringify(await dailyRead(client,res,query.daily))];
      }else{
        result=await material(send,access,query.checked,invalidate,candidate);
      }
      requireValue(await readAuthorization()===access,503);
      guard();
      return reply(res,result[0],result[1],result[2],scope.version);
    }catch(error){
      guard();
      throw error;
    }finally{res.off('close',abort)}
  }

  return async(req,res)=>{
    if(isRetiredQueryPath(req.url))return reply(res,410);
    let slot;
    try{
      const role=roleFor(req);
      const route=authorizedRoute(req,{tenant,role});
      const now=clock();
      recent=recent.filter(t=>now-t<60000);
      if(recent.length>=360)return reply(res,429,undefined,Math.max(1,Math.ceil((recent[0]+60000-now)/1000)));
      requireValue(active<12,429);
      recent.push(now);slot=true;active++;
      const data=route.internal?await internalData(req,route.operation):undefined;
      if(route.operation==='directory'){
        const page=directoryPage(data);
        const access=await readAuthorization();
        const answer=await readDirectoryPage(directoryRoot,tenant,page,access.version);
        requireValue(await readAuthorization()===access&&Date.now()<answer.expiresAtMs,503);
        return reply(res,200,JSON.stringify(answer));
      }
      if(role==='project')return await project(res,route,data);
      return await legacy(req,res,readQuery(route,data,tenant));
    }catch(error){
      const status=[400,401,403,404,405,409,413,415,429,502,503,504].includes(error?.status)?error.status:503;
      reply(res,status,undefined,error?.retryAfter);
    }finally{if(slot)active--}
  };
}
