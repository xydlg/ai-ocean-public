import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {detailPageSize,detailTopicMatches,validDetailField,validateDetailParams} from '../observation/ad-detail-report.mjs';
import {checkedAdSwitches,validateAdSwitchParams} from '../observation/ad-switches.mjs';
import {basicReportTopics,dateValue,validReportId,validateReportRange} from '../observation/api-daily.mjs';
import {companies} from './company-accounts.mjs';

export {validateReportRange};

const root = 'https://center.example.invalid/bridge/public/api/oceanengine';
const base = root+'/v2';
const retiredBase = root+'/orgalpha/v1';
const directoryMaxBytes = 16*1024*1024;
const metrics = ['spendFen','impressions','clicks','conversions'];
const limit = 16384;

async function readToken(path) {
  if (!isAbsolute(path)) throw new Error();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        ![0o400,0o600].includes(stat.mode & 0o7777) || stat.size > limit) throw new Error();
    const {buffer, bytesRead} = await file.read(Buffer.alloc(stat.size+1));
    if (bytesRead !== stat.size) throw new Error();
    const lines = buffer.toString('utf8',0,bytesRead).split(/\r?\n/u);
    const value = key => {
      const matches = lines.filter(line => line.startsWith(key+'='));
      if (matches.length !== 1) throw new Error();
      return matches[0].slice(key.length+1);
    };
    const token = value('ORGALPHA_REPORT_TOKEN');
    const configuredBase = value('ORGALPHA_REPORT_BASE_URL').replace(/\/$/u,'');
    if (![base,retiredBase].includes(configuredBase) || !/^[!-~]{32,512}$/u.test(token)) throw new Error();
    return token;
  } finally { await file.close(); }
}

async function readJson(response,maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes)));
}

const failure = (status,message) => Object.assign(new Error(message),{status});

function httpError(response,label,path) {
  if (response.status === 429) {
    const header = response.headers.get('retry-after') ?? '';
    const retryAfter = /^\d{1,5}$/u.test(header) ? Math.max(1,Number(header)) : 30;
    return Object.assign(failure(429,'巨量报表请求过于频繁，请在 '+retryAfter+' 秒后重试'),{retryAfter});
  }
  if (response.status === 401 || response.status === 403) return Object.assign(failure(503,'请检查本机巨量报表凭据和服务端授权'),{fatalAuth:true});
  if (response.status === 503) return failure(503,'巨量报表数据服务暂不可用，请稍后再试');
  if (path === 'ad-switches' && [404,422].includes(response.status)) {
    return failure(response.status,'当前报表服务未提供所选广告的开关读数（HTTP '+response.status+'）');
  }
  if (path === 'details') {
    if (response.status === 400) return failure(400,'巨量报表拒绝了明细查询，请核对版本、日期与页码后重试');
    if (response.status === 404) return failure(503,'巨量报表服务未提供明细接口（HTTP 404），请核对服务版本和路由');
    if (response.status === 422) return failure(422,'当前广告户的报表维度、指标或分页排序能力无法提供所选明细');
  }
  if (response.status === 400) return failure(400,'巨量报表拒绝了报表查询参数');
  return failure(502,'巨量报表'+label+'请求失败（HTTP '+response.status+'）');
}

async function reportRequest(path,query,{label,maxBytes,timeoutMs,validate},{
  company, signal, configPath = join(homedir(),'.config/ai-ocean-public/orgalpha-report.env'), fetchImpl = fetch,
} = {}) {
  if (!companies.includes(company)) throw failure(400,'报表公司须为 orgalpha 或 orgbravo');
  const timeout = AbortSignal.timeout(timeoutMs);
  const request = signal ? AbortSignal.any([signal,timeout]) : timeout;
  let response;
  let error = Object.assign(failure(503,'请检查本机巨量报表配置及文件权限'),{fatalAuth:true});
  try {
    request.throwIfAborted();
    const token = await readToken(configPath);
    request.throwIfAborted();
    error = failure(502,'巨量报表'+label+'请求失败');
    const url = new URL(base+'/'+company+'/'+path);
    url.search = new URLSearchParams(query).toString();
    response = await fetchImpl(url,{method:'GET',signal:request,redirect:'error',headers:{Authorization:'Bearer '+token}});
    if (response.status !== 200 || response.redirected) {
      if (!response.redirected) error = httpError(response,label,path);
      throw error;
    }
    error = failure(502,'巨量报表'+label+'响应无效或核对失败');
    const data = await readJson(response,maxBytes);
    if (!companyMatches(data,company)) throw new Error();
    const result = validate(data);
    request.throwIfAborted();
    return result;
  } catch {
    if (signal?.aborted) throw new DOMException(label+'请求已取消','AbortError');
    throw timeout.aborted ? failure(504,'巨量报表'+label+'请求超时') : error;
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(()=>{});
  }
}

const validAuthorizationId = value => typeof value === 'string' && /^[1-9]\d*$/u.test(value);

function authorizationSource({accountId,accountType}) {
  if ((accountId !== null && !validAuthorizationId(accountId)) || typeof accountType !== 'string' || !accountType) throw new Error();
  return {accountId,accountType};
}

function authorizationSummary(row) {
  const {isValid,status,advertiserCount} = row;
  if (typeof isValid !== 'boolean' || typeof status !== 'string' ||
      !Number.isSafeInteger(advertiserCount) || advertiserCount < 0) throw new Error();
  return {...authorizationSource(row),isValid,status,advertiserCount};
}

function companyMatches({company:reported,tenant},company) {
  return (reported===undefined || reported===company) && (tenant===undefined || tenant===company);
}

function accountList(data,{classified=false,includeAuthorizations=false,scopedCompany}) {
  if (!Array.isArray(data?.advertisers)) throw new Error();
  const entries = new Map();
  const validId = includeAuthorizations ? validAuthorizationId : validReportId;
  for (const row of data.advertisers) {
    const {advertiserId,name,company,authorizations} = row;
    if (!validId(advertiserId) || (name !== null && typeof name !== 'string')) throw new Error();
    const matches = companyMatches(row,scopedCompany);
    if (entries.has(advertiserId) || !matches || (classified && company!==scopedCompany)) {
      if (!classified) throw new Error();
      // Keep ambiguous IDs visible to the lookup so another directory cannot claim them alone.
      entries.set(advertiserId,null);
    } else {
      const entry = {advertiserId,name,...(classified && {company})};
      if (includeAuthorizations) {
        if (!Array.isArray(authorizations)) throw new Error();
        entry.authorizations = authorizations.map(authorizationSource);
      }
      entries.set(advertiserId,entry);
    }
  }
  const result = {advertisers:[...entries.values()].filter(Boolean)};
  if (classified) result.unclassifiedAdvertiserIds = [...entries].filter(([,row])=>!row).map(([id])=>id);
  if (includeAuthorizations) {
    if (!Array.isArray(data.authorizations)) throw new Error();
    result.authorizations = data.authorizations.map(authorizationSummary);
  }
  return result;
}

function requestAccountList(directoryOptions,options,timeoutMs=65_000) {
  return reportRequest('accounts',directoryOptions.classified ? {includeCompany:'1'} : {},{
    label:'授权账户',maxBytes:directoryMaxBytes,timeoutMs,
    validate:data=>accountList(data,{...directoryOptions,scopedCompany:options.company}),
  },options);
}

const directoryFailure = () => failure(503,'授权账户目录暂时无法核实');

async function companyDirectories(options,includeAuthorizations,timeoutMs) {
  const results = await Promise.allSettled(companies.map(async company=>({company,
    ...await requestAccountList({classified:true,includeAuthorizations},{...options,company},timeoutMs),
  })));
  if (options?.signal?.aborted) throw new DOMException('授权账户请求已取消','AbortError');
  return results;
}

function requireCompleteDirectory(results) {
  const errors = results.filter(result=>result.status==='rejected').map(result=>result.reason);
  if (!errors.length) return;
  const limited = errors.filter(error=>error.status===429).sort((a,b)=>b.retryAfter-a.retryAfter)[0];
  if (limited) throw limited;
  if (errors.length===companies.length && errors.every(error=>error.message===errors[0].message)) throw errors[0];
  throw directoryFailure();
}

const authorizationKey = ({accountId,accountType}) => JSON.stringify([accountType,accountId]);

function normalizeAuthorizations(directory) {
  const summaries = new Map(), active = new Map();
  for (const summary of directory.authorizations) {
    const {accountId,isValid,status,advertiserCount} = summary;
    const source = authorizationKey(summary), key = JSON.stringify([source,isValid,status]);
    const expanded = isValid && accountId!==null && (status==='direct' || status==='expanded');
    const inactive = advertiserCount===0 && ((status==='invalid' && !isValid) || (status==='unsupported' && isValid));
    if (!expanded && !inactive) throw directoryFailure();
    if (summaries.has(key)) {
      if (summaries.get(key).advertiserCount!==advertiserCount) throw directoryFailure();
      continue;
    }
    summaries.set(key,summary);
    if (expanded) {
      if (active.has(source)) throw directoryFailure();
      active.set(source,{expected:advertiserCount,count:0});
    }
  }
  const advertisers = directory.advertisers.map(({authorizations,...row})=>{
    const sources = new Map(authorizations.map(source=>[authorizationKey(source),source]));
    if (!sources.size) throw directoryFailure();
    for (const source of sources.keys()) {
      const coverage = active.get(source);
      if (!coverage) throw directoryFailure();
      coverage.count++;
    }
    return {...row,authorizations:[...sources.values()]};
  });
  if ([...active.values()].some(({expected,count})=>expected!==count)) throw directoryFailure();
  return {...directory,advertisers,authorizations:[...summaries.values()]};
}

function mergeAuthorizations(directories) {
  const normalized = directories.map(normalizeAuthorizations);
  const appSources = new Map(normalized.map(({company,authorizations})=>[
    company,new Set(authorizations.map(authorizationKey)),
  ]));
  const tag = (source,company) => companies.some(other=>other!==company && appSources.get(other).has(authorizationKey(source)))
    ? {...source,appTenant:company} : source;
  const advertisers = normalized.flatMap(({company,advertisers})=>advertisers.map(({advertiserId,name,authorizations})=>
    ({advertiserId,name,authorizations:authorizations.map(source=>tag(source,company))})));
  const authorizations = normalized.flatMap(({company,authorizations})=>authorizations.map(source=>tag(source,company)));
  return {advertisers,authorizations};
}

async function listAccounts(directoryOptions,options) {
  if (options?.company!==undefined) return requestAccountList(directoryOptions,options);
  const {classified,includeAuthorizations} = directoryOptions;
  const results = await companyDirectories(options,includeAuthorizations);
  requireCompleteDirectory(results);
  const directories = results.map(result=>result.value);
  const advertisers = directories.flatMap(directory=>directory.advertisers);
  if (directories.some(directory=>directory.unclassifiedAdvertiserIds.length) ||
      new Set(advertisers.map(({advertiserId})=>advertiserId)).size!==advertisers.length) throw directoryFailure();
  const combined = includeAuthorizations ? mergeAuthorizations(directories) :
    {advertisers:classified ? advertisers : advertisers.map(({advertiserId,name})=>({advertiserId,name}))};
  if (Buffer.byteLength(JSON.stringify(combined))>directoryMaxBytes) throw directoryFailure();
  return combined;
}

export function listReportAccounts(options) {
  return listAccounts({},options);
}

export function listClassifiedReportAccounts(options) {
  return listAccounts({classified:true},options);
}

export function listReportAccountsWithAuthorizations(options) {
  return listAccounts({includeAuthorizations:true},options);
}

async function accountOptions(advertiserId,options,timeoutMs=24_000) {
  if (options?.company!==undefined) return options;
  const results = await companyDirectories(options,false,timeoutMs);
  const directories = results.filter(result=>result.status==='fulfilled').map(result=>result.value);
  const matches = directories.filter(({advertisers})=>advertisers.some(row=>row.advertiserId===advertiserId));
  const unresolved = directories.some(({unclassifiedAdvertiserIds})=>unclassifiedAdvertiserIds.includes(advertiserId));
  if (!matches.length && !unresolved) requireCompleteDirectory(results);
  if (matches.length!==1 || unresolved) throw failure(403,'无法确认该广告户的唯一企业报表权限');
  // The company endpoint rechecks the selected account's authorization before delivery.
  return {...options,company:matches[0].company};
}

function checkedReport(data,query,rangeDays) {
  const {advertiserId,startDate,endDate,edition} = query;
  if (edition !== undefined && (data?.edition !== edition || data?.dataTopic !== basicReportTopics[edition])) throw new Error();
  if (data?.source !== 'oceanengine-api' || data.advertiserId !== advertiserId ||
      data.startDate !== startDate || data.endDate !== endDate || !Array.isArray(data.days) ||
      data.days.length > rangeDays) throw new Error();
  const totals = {spendFen:0,impressions:0,clicks:0,conversions:0};
  const dates = new Set();
  const days = data.days.map(row => {
    const date = row?.date;
    dateValue(date);
    if (date < startDate || date > endDate || dates.has(date)) throw new Error();
    dates.add(date);
    const day = {date};
    for (const key of metrics) {
      if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new Error();
      day[key] = row[key];
      totals[key] += day[key];
      if (!Number.isSafeInteger(totals[key])) throw new Error();
    }
    return day;
  }).sort((a,b)=>a.date.localeCompare(b.date));
  if (metrics.some(key=>data.totals?.[key] !== totals[key])) throw new Error();
  return {source:'oceanengine-api',advertiserId,startDate,endDate,...(edition !== undefined && {edition,dataTopic:data.dataTopic}),days,totals};
}

export async function readReportRange(advertiserId,startDate,endDate,options) {
  const edition=options?.edition;
  const rangeDays = validateReportRange(advertiserId,startDate,endDate,edition);
  const query = {advertiserId,startDate,endDate,...(edition !== undefined && {edition})};
  return reportRequest('daily',query,{
    label:'账户日报',maxBytes:rangeDays===1 ? limit : 128*1024,timeoutMs:rangeDays===1 ? 15_000 : 65_000,
    validate:data=>checkedReport(data,query,rangeDays),
  },await accountOptions(advertiserId,options,rangeDays===1 ? 8_000 : undefined));
}

function checkedDetails(data,query) {
  const {advertiserId,startDate,endDate,level,page,promotionId} = query;
  if (data?.promotionId!==promotionId || (promotionId && (data.idField!=='material_id' ||
      !['cdp_promotion_id','promotion_id'].includes(data.parentField)))) throw new Error('明细范围不符');
  if (data?.source !== 'oceanengine-api' || data.advertiserId !== advertiserId ||
      data.startDate !== startDate || data.endDate !== endDate || data.level !== level ||
      data.page !== page || data.pageSize !== detailPageSize || !Number.isSafeInteger(data.total) || data.total < 0 ||
      page > Math.max(1,Math.ceil(data.total/detailPageSize)) || !Array.isArray(data.rows) ||
      data.rows.length !== Math.min(detailPageSize,data.total-(page-1)*detailPageSize) || !detailTopicMatches(level,data.dataTopic,query.edition) ||
      !validDetailField(data.idField) ||
      typeof data.idLabel !== 'string' || !data.idLabel.trim() || data.idLabel.length > 96 ||
      ![data.idField,'stat_cost'].includes(data.sortField)) throw new Error();
  const seen = new Set();
  const rows = data.rows.map(row=>{
    if (!validReportId(row?.id) || seen.has(row.id) || row.promotionId!==promotionId ||
        (row.name !== null && (typeof row.name !== 'string' || row.name.length > 1024))) throw new Error();
    seen.add(row.id);
    const item = {id:row.id,name:row.name,...(promotionId && {promotionId})};
    for (const key of metrics) {
      if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new Error();
      item[key] = row[key];
    }
    return item;
  });
  return {source:'oceanengine-api',advertiserId,startDate,endDate,level,
    dataTopic:data.dataTopic,idField:data.idField,idLabel:data.idLabel,sortField:data.sortField,
    page,pageSize:detailPageSize,total:data.total,rows,...(promotionId && {promotionId,parentField:data.parentField})};
}

export async function readReportDetails(params,options) {
  const query = validateDetailParams(params);
  return reportRequest('details',query,{
    label:query.level === 'ad' ? '广告明细' : '素材明细',maxBytes:128*1024,timeoutMs:65_000,
    validate:data=>checkedDetails(data,query),
  },await accountOptions(query.advertiserId,options));
}

export async function readAdSwitches(params,options) {
  const query=validateAdSwitchParams(params);
  return reportRequest('ad-switches',{...query,ids:query.ids.join(',')},{
    label:'广告开关',maxBytes:16*1024,timeoutMs:65_000,validate:data=>checkedAdSwitches(data,query),
  },await accountOptions(query.advertiserId,options));
}

export function createCompanyReportClient(company,transport) {
  if (!companies.includes(company)) throw failure(400,'报表公司须为 orgalpha 或 orgbravo');
  const scoped = ({signal,edition} = {})=>({...transport,company,signal,edition});
  return {
    listReportAccounts: options=>listReportAccounts(scoped(options)),
    readReportRange: (id,from,to,options)=>readReportRange(id,from,to,scoped(options)),
    readReportDetails: (params,options)=>readReportDetails(params,scoped(options)),
    readAdSwitches: (params,options)=>readAdSwitches(params,scoped(options)),
  };
}
