import * as api from './report-client.mjs';
import {validateAdSwitchParams} from '../observation/ad-switches.mjs';
import {cachedAccountList,companies} from './company-accounts.mjs';

function batchDirectoryReads(load) {
  let queued;
  return ({signal})=>{
    signal.throwIfAborted();
    if (!queued) {
      const batch={controller:new AbortController(),waiters:0};
      queued=batch;
      batch.work=Promise.resolve().then(()=>{
        // Callers arriving after dispatch need a new request for fresh authorization.
        if (queued===batch) queued=undefined;
        const upstreamSignal=batch.controller.signal;
        upstreamSignal.throwIfAborted();
        return load({signal:upstreamSignal});
      });
    }
    const batch=queued;
    batch.waiters++;
    const cancelled=Promise.withResolvers();
    let waiting=true;
    function release() {
      if (!waiting) return;
      waiting=false;
      signal.removeEventListener('abort',abort);
      batch.waiters--;
    }
    function abort() {
      release();
      if (!batch.waiters) {
        if (queued===batch) queued=undefined;
        batch.controller.abort(signal.reason);
      }
      cancelled.reject(signal.reason);
    }
    signal.addEventListener('abort',abort,{once:true});
    return Promise.race([batch.work,cancelled.promise]).finally(release);
  };
}

export function createCompanyReportClients(upstream=api,clock=Date.now) {
  const shutdown=new AbortController();
  const scoped=typeof upstream.createCompanyReportClient==='function';
  function reportOptions(options) {
    if (scoped || options==null) return options;
    const {company,tenant,...legacyOptions}=options;
    return legacyOptions;
  }
  async function readLegacyDirectory(options) {
    const {advertisers,unclassifiedAdvertiserIds}=await upstream.listClassifiedReportAccounts(options);
    const owners=new Map();
    for (const {advertiserId,company} of advertisers) {
      owners.set(advertiserId,!owners.has(advertiserId) && companies.includes(company)?company:null);
    }
    for (const id of unclassifiedAdvertiserIds ?? []) owners.set(id,null);
    return {advertisers:advertisers.filter(row=>owners.get(row.advertiserId)),owners,
      complete:Array.isArray(unclassifiedAdvertiserIds)};
  }
  // Keep the last successful observation per company. Directory expiry or a
  // failed refresh supplies no evidence that a previously listed member left.
  const catalogs=new Map(),knownDirectories=new Map(),legacyKey=Symbol();
  const observers=new Map(companies.map(company=>[company,new Set()]));
  const conflictObservers=new Map(companies.map(company=>[company,new Set()]));
  let sharedSnapshot,largestDirectory=0;
  const latestDirectory=company=>knownDirectories.get(scoped?company:legacyKey);
  const observationFailure=cause=>Object.assign(new Error('当前公司目录归属暂未保存',{cause}),{status:503,fatalAuth:true});
  function hasPendingObservation(active) {
    for (const observer of active) if (observer.pending || observer.deferred) return true;
    return false;
  }
  function requireSavedObservation(company) {
    if (hasPendingObservation(observers.get(company))) throw observationFailure();
  }
  function subscribe(active,current,notify) {
    shutdown.signal.throwIfAborted();
    if (current) notify(current);
    const observer={notify,pending:null};
    active.add(observer);
    return ()=>{active.delete(observer);};
  }
  function saveObservation(observer) {
    if (!observer.pending) return;
    observer.notify(observer.pending);
    observer.pending=null;
  }
  function saveObservations(recipients) {
    const failures=[];
    for (const company of recipients) for (const observer of observers.get(company)) {
      try {saveObservation(observer);}
      catch (error) {failures.push(error);}
    }
    if (failures.length) throw observationFailure(failures[0]);
  }
  function publishSharedConflicts(observedAt) {
    const [left,right]=companies.map(company=>latestDirectory(company)?.owners);
    const conflictFor=id=>{
      const a=left?.has(id),b=right?.has(id);
      return a===false || b===false?false:a && b?true:null;
    };
    sharedSnapshot={conflictFor,observedAt};
    largestDirectory=Math.max(largestDirectory,left?.size??0,right?.size??0);
    const deferred=[];
    for (const active of conflictObservers.values()) for (const observer of active) {
      try {
        saveObservation(observer);
        if (observer.deferred) {
          const {ids,at}=observer.deferred;
          observer.notify({conflictFor:id=>ids===null || ids.has(id)?true:null,observedAt:at});
          observer.deferred=null;
        }
        observer.pending=sharedSnapshot;
        saveObservation(observer);
      } catch {
        // Ordinary directories can advance while this subscriber retries its
        // earlier snapshot. Keep evidence of intervening overlaps as well.
        if (observer.pending!==sharedSnapshot) deferred.push(observer);
      }
    }
    if (!deferred.length || !left || !right) return;
    const [smaller,larger]=left.size<=right.size?[left,right]:[right,left];
    const overlaps=[...smaller.keys()].filter(id=>larger.has(id));
    if (!overlaps.length) return;
    for (const observer of deferred) {
      const proof=observer.deferred??={ids:new Set(),at:observedAt};
      if (proof.ids===null) continue;
      for (const id of overlaps) {
        proof.ids.add(id);
        if (proof.ids.size>largestDirectory) {
          // If directory churn exceeds one observed directory, invalidate all
          // affected plans before applying the current pair's exact status.
          proof.ids=null;
          break;
        }
      }
    }
  }
  function trackDirectory(key,load) {
    const recipients=key===legacyKey?companies:[key];
    let requestSequence=0,latestResponse=0;
    return async options=>{
      const sequence=++requestSequence;
      const directory=await load(options);
      options.signal.throwIfAborted();
      const latest=knownDirectories.get(key);
      // A newer response takes precedence even while persistence prevents adoption.
      if (latestResponse>sequence) return latest;
      latestResponse=sequence;
      // A failed absence must reach its subscriber before a later directory can
      // restore the account. Keep just the current unapplied snapshot per subscriber.
      saveObservations(recipients);
      options.signal.throwIfAborted();
      const restorations=new Map(),at=clock();
      // Keep continuity only for accounts currently listed. A newly observed
      // authorization cannot validate reads from before an observed gap.
      if (latest) for (const [id,owner] of directory.owners) {
        if (!owner) continue;
        const restored=latest.owners.get(id)===owner?latest.restorations.get(id):{at};
        if (restored) restorations.set(id,restored);
      }
      const current={...directory,restorations,observedAt:at};
      knownDirectories.set(key,current);
      for (const company of recipients) {
        for (const observer of observers.get(company)) observer.pending=current;
      }
      try {saveObservations(recipients);}
      finally {if (scoped) publishSharedConflicts(at);}
      return current;
    };
  }
  const readLegacy=scoped?null:trackDirectory(legacyKey,readLegacyDirectory);
  const readSharedLegacy=readLegacy && batchDirectoryReads(readLegacy);
  const legacyCatalog=readLegacy && cachedAccountList(readLegacy,shutdown.signal,clock);
  async function accounts(company) {
    if (!companies.includes(company)) throw Object.assign(new Error('未知公司'),{status:400});
    await catalogs.get(company)();
    requireSavedObservation(company);
    const {advertisers,owners}=latestDirectory(company);
    return {advertisers:advertisers.filter(({advertiserId})=>owners.get(advertiserId)===company)
      .map(({advertiserId,name})=>({advertiserId,name}))};
  }
  async function refreshDirectory(company,signal) {
    signal?.throwIfAborted();
    try {await catalogs.get(company)();}
    catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(new Error('授权账户目录暂时无法核实'),{status:error?.status ?? 503,
        retryAfter:error?.retryAfter,fatalAuth:true});
    }
    signal?.throwIfAborted();
  }
  function accountAccess(company,id) {
    requireSavedObservation(company);
    const directory=latestDirectory(company);
    const owner=directory.owners.get(id);
    if (owner===company) return 'authorized';
    if (owner || (directory.complete && !directory.owners.has(id))) return 'revoked';
    return 'unverified';
  }
  function denyAccount(access) {
    throw Object.assign(new Error('当前公司没有已核实的该户报表权限'),{status:403,
      code:access==='revoked'?'ACCOUNT_NOT_AUTHORIZED':'ACCOUNT_SCOPE_UNVERIFIED'});
  }
  function requireAccount(company,id) {
    const access=accountAccess(company,id);
    if (access!=='authorized') denyAccount(access);
    return latestDirectory(company).restorations.get(id);
  }
  async function readAuthorized(company,id,signal,read) {
    await refreshDirectory(company,signal);
    signal?.throwIfAborted();
    const restoration=requireAccount(company,id);
    const result=await read();
    await refreshDirectory(company,signal);
    signal?.throwIfAborted();
    if (restoration!==requireAccount(company,id)) denyAccount('unverified');
    return result;
  }
  const clients={};
  for (const company of companies) {
    const source=scoped ? upstream.createCompanyReportClient(company) : upstream;
    const readDirectory=scoped ? trackDirectory(company,async options=>{
      const {advertisers}=await source.listReportAccounts(options);
      const owners=new Map(advertisers.map(({advertiserId})=>[advertiserId,company]));
      // A scoped list proves the members it returned. An absent ID may be unclassified upstream.
      return {advertisers,owners,complete:false};
    }) : readLegacy;
    const readSharedDirectory=readSharedLegacy ?? batchDirectoryReads(readDirectory);
    catalogs.set(company,legacyCatalog ?? cachedAccountList(readDirectory,shutdown.signal,clock));
    function hasKnownAccountConflict(ids) {
      return sharedSnapshot!=null && Array.isArray(ids) && ids.some(id=>sharedSnapshot.conflictFor(id)===true);
    }
    function knownSharedAccountScope(ids) {
      if (hasPendingObservation(conflictObservers.get(company))) return {blocked:true,restoredAt:null};
      const own=latestDirectory(company);
      if (!own) return null;
      if (hasPendingObservation(observers.get(company)) || ids.some(id=>own.owners.get(id)!==company) || hasKnownAccountConflict(ids))
        return {blocked:true,restoredAt:null};
      const restoredAt=new Map();
      for (const id of ids) {
        const restored=own.restorations.get(id);
        if (restored) restoredAt.set(id,restored.at);
      }
      return {blocked:false,restoredAt};
    }
    async function checkAccounts(ids,{signal}={},rejectConflicts=false) {
      const active=signal ? AbortSignal.any([signal,shutdown.signal]) : shutdown.signal;
      active.throwIfAborted();
      if (!Array.isArray(ids) || !ids.length || ids.length>100 || new Set(ids).size!==ids.length ||
          ids.some(id=>typeof id!=='string' || !/^\d{1,64}$/u.test(id))) return false;
      const members=[...ids];
      try {await (rejectConflicts ? readSharedDirectory : readDirectory)({signal:active});}
      catch (error) {
        active.throwIfAborted();
        throw Object.assign(new Error('当前账户归属无法重新核实'),{status:error?.status??503,retryAfter:error?.retryAfter,fatalAuth:true,
          directoryServiceUnavailable:!error?.fatalAuth && [503,504].includes(error?.status)});
      }
      active.throwIfAborted();
      requireSavedObservation(company);
      if (rejectConflicts && hasPendingObservation(conflictObservers.get(company))) throw observationFailure();
      const current=latestDirectory(company);
      return members.every(id=>current.owners.get(id)===company) && (!rejectConflicts || !hasKnownAccountConflict(members));
    }
    clients[company]={
      listReportAccounts:()=>accounts(company),
      observeDirectory(listener) {
        if (typeof listener!=='function') throw new TypeError('目录观察回调须为函数');
        const notify=({owners,observedAt})=>listener(id=>owners.get(id)===company,observedAt);
        return subscribe(observers.get(company),latestDirectory(company),notify);
      },
      async accountAccess(id,{signal}={}) {
        await refreshDirectory(company,signal);
        signal?.throwIfAborted();
        return accountAccess(company,id);
      },
      checkReadAccounts:(ids,options)=>checkAccounts(ids,options),
      checkSharedAccounts:(ids,options)=>checkAccounts(ids,options,true),
      knownSharedAccountScope,
      ...(scoped && {hasKnownAccountConflict,observeSharedConflicts(listener) {
        if (typeof listener!=='function') throw new TypeError('目录冲突观察回调须为函数');
        return subscribe(conflictObservers.get(company),sharedSnapshot,({conflictFor,observedAt})=>listener(conflictFor,observedAt));
      }}),
      async readReportRange(id,from,to,options) {
        const request=reportOptions(options);
        return readAuthorized(company,id,request?.signal,()=>source.readReportRange(id,from,to,request));
      },
      async readReportDetails(params,options) {
        const {company:ignoredCompany,tenant,...query}=params ?? {};
        const request=reportOptions(options);
        return readAuthorized(company,query.advertiserId,request?.signal,()=>source.readReportDetails(query,request));
      },
      async readAdSwitches(params,options) {
        const query=validateAdSwitchParams(params);
        const request=reportOptions(options);
        return readAuthorized(company,query.advertiserId,request?.signal,()=>{
          if (typeof source.readAdSwitches!=='function') throw Object.assign(new Error('当前公司报表服务未提供广告开关读数'),{status:422});
          return source.readAdSwitches(query,request);
        });
      },
    };
  }
  return {...clients,directory:{accounts,async hasAccount(company,id) {
    if (!companies.includes(company)) return false;
    await catalogs.get(company)();
    requireSavedObservation(company);
    return latestDirectory(company).owners.get(id)===company;
  },close(){
    shutdown.abort();
    for (const active of [...observers.values(),...conflictObservers.values()]) active.clear();
  }}};
}
