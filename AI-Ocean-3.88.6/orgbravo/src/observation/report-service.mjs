import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { discoverAdvertisers } from './api-accounts.mjs';
import { classifyAdvertisers } from './company-classification.mjs';
import { createDetailPlanCache, fetchDetailReport, parseDetailQuery } from './ad-detail-report.mjs';
import {adSwitchPaths,fetchAdSwitches,parseAdSwitchQuery} from './ad-switches.mjs';
import { fetchDailyReport, parseDailyQuery } from './api-daily.mjs';
import { orgalphaAccessToken } from './orgalpha-grant.mjs';
import { createOceanEngineClient } from './oceanengine-api.mjs';

function validToken(token) {
  return typeof token === 'string' && /^[!-~]{32,512}$/u.test(token);
}

export function validTokenFileMode(stat, path, credentialsDirectory) {
  const mode = stat.mode & 0o7777;
  if (mode === 0o400 || mode === 0o600) return true;
  // LoadCredential can expose an ACL-readable root-owned 0440 file to the service.
  return mode === 0o440 && stat.uid === 0 && stat.gid === 0
    && typeof credentialsDirectory === 'string' && isAbsolute(credentialsDirectory)
    && path === join(credentialsDirectory, 'bearer');
}

async function readClientToken(path) {
  if (!path || !isAbsolute(path)) throw new Error('需要项目令牌文件的绝对路径');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !validTokenFileMode(stat, path, process.env.CREDENTIALS_DIRECTORY)
        || stat.size > 1024) throw new Error('项目令牌文件无效');
    return (await file.readFile('utf8')).replace(/\r?\n$/u, '');
  } finally {
    await file.close();
  }
}

function replyJson(res, status, json, headers = {}) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(json);
}
const reply=(res,status,data,headers)=>replyJson(res,status,JSON.stringify(data),headers);

class ReadBudgetExceeded extends Error {}

const directoryTTL=120_000;
const byteLimit=16*1024*1024;
const upstreamTimeoutMs=15_000;
const upstreamRetryDelayMs=1100;
const apiPaths=new Set(['oauth2/advertiser/get/','v3.0/customer_center/account/list/',
  'v3.0/ebp/advertiser_all/list/','2/advertiser/info/','v3.0/report/custom/config/get/','v3.0/report/custom/get/',...adSwitchPaths]);
function diagnoseUpstream(path,error,log) {
  const endpoint=apiPaths.has(path)?path:'unknown';
  const code=/^API 业务错误（code=(\d{1,8})）$/u.exec(error?.message);
  const http=/^API HTTP 错误（([1-5]\d{2})）$/u.exec(error?.message);
  const kind=code?'business='+code[1]:http?'http='+http[1]:'class=request_or_response';
  log('report_upstream_failure endpoint='+endpoint+' '+kind);
}

// A single accounts query can span multiple role trees. Bound the work across the whole request.
function boundedClient(client, res, clock, log) {
  const deadline = clock() + 60_000;
  let pages = 0;
  let bytes = 0;
  let retried = false;
  async function read(path,params) {
    if (res.destroyed || clock() >= deadline || ++pages > 200) throw new ReadBudgetExceeded();
    try { return await client.get(path,params); }
    catch (error) { diagnoseUpstream(path,error,log); throw error; }
  }
  return {
    async get(path, params) {
      let data;
      try { data=await read(path,params); }
      catch (error) {
        const limitedDirectory=path==='v3.0/customer_center/account/list/' && error?.message==='API 业务错误（code=40110）';
        const limitedConfig=path==='v3.0/report/custom/config/get/' && error?.message==='API 业务错误（code=40100）';
        if (retried || !(limitedDirectory || limitedConfig)) throw error;
        // Platform per-second developer and endpoint QPS limits. Reserve time for one complete attempt.
        if (res.destroyed || pages>=200 || clock()+upstreamRetryDelayMs+upstreamTimeoutMs>=deadline) throw new ReadBudgetExceeded();
        retried=true;
        await delay(upstreamRetryDelayMs);
        if (clock()+upstreamTimeoutMs>=deadline) throw new ReadBudgetExceeded();
        data=await read(path,params);
      }
      bytes += Buffer.byteLength(JSON.stringify(data));
      if (res.destroyed || clock() >= deadline || bytes > byteLimit) throw new ReadBudgetExceeded();
      return data;
    },
  };
}

const digest = value => createHash('sha256').update(value).digest();
const productionClient = async () => createOceanEngineClient({ accessToken: await orgalphaAccessToken(),timeoutMs:upstreamTimeoutMs });

export function createReportHandler({ clientToken, getClient = productionClient, maxConcurrent = 4,
  clock=()=>performance.now(), log=console.error } = {}) {
  if (!validToken(clientToken) || typeof getClient !== 'function' || !Number.isSafeInteger(maxConcurrent)
      || maxConcurrent < 1) throw new TypeError('报表服务配置无效');
  const expected = digest(clientToken);
  const detailPlan=createDetailPlanCache(clock);
  const recent = [];
  let active = 0;
  let accountsActive = false;
  let lastAccounts = -Infinity;
  let classified;

  return async function handle(req, res) {
    const bearer = /^Bearer ([!-~]{1,512})$/iu.exec(req.headers.authorization || '');
    if (!bearer || !timingSafeEqual(digest(bearer[1]), expected)) {
      return reply(res, 401, { error: '需要有效的项目令牌' }, { 'WWW-Authenticate': 'Bearer realm="report"' });
    }
    if (req.method !== 'GET') return reply(res, 405, { error: '仅支持 GET' }, { Allow: 'GET' });
    const switches=req.url.startsWith('/v1/ad-switches?');
    if (req.url.length > (switches?2600:2048) || req.headers['transfer-encoding']
        || Number(req.headers['content-length'] || 0) !== 0) return reply(res, 400, { error: '请求参数无效' });
    const separator = req.url.indexOf('?');
    const path = separator < 0 ? req.url : req.url.slice(0, separator);
    const accounts = path === '/v1/accounts';
    const details = path === '/v1/details';
    if (!accounts && !details && path !== '/v1/daily' && path !== '/v1/ad-switches') return reply(res, 404, { error: '接口不存在' });
    const query = new URLSearchParams(separator < 0 ? '' : req.url.slice(separator + 1));
    const includeCompany=accounts && query.size===1 && query.get('includeCompany')==='1';
    let params;
    if (path === '/v1/ad-switches') {
      try { params=parseAdSwitchQuery(query); }
      catch { return reply(res,400,{error:'广告开关需要完整户号、版本及 1 至 100 个互异的对象 ID'}); }
    } else if (details) {
      try {
        params = parseDetailQuery(query);
      } catch {
        return reply(res, 400, { error: '明细需要完整户号、连续 1 至 7 天、有效层级及页码。可选版本为 standard 或 marketing，各字段限一次' });
      }
    } else if (!accounts) {
      try { params = parseDailyQuery(query); }
      catch { return reply(res, 400, { error: '请求参数无效' }); }
    }
    if (accounts && query.size>0 && !includeCompany) return reply(res, 400, { error: '请求参数无效' });

    const now = clock();
    if (classified && classified.expiresAt<=now) classified=undefined;
    const cached=includeCompany && classified;
    while (recent.length && now - recent[0] >= 60_000) recent.shift();
    if (active >= maxConcurrent || recent.length >= 60 || (accounts && !cached && (accountsActive || now - lastAccounts < 30_000))) {
      return reply(res, 429, { error: '请求过于频繁，请稍后再试' }, { 'Retry-After': '30' });
    }
    recent.push(now);
    if (cached) return replyJson(res,200,cached.json);
    active++;
    if (accounts) { accountsActive = true; lastAccounts = now; }
    try {
      let client;
      try {
        client = await getClient();
      } catch {
        return reply(res, 503, { error: '数据服务暂不可用' });
      }
      const bounded = boundedClient(client,res,clock,log);
      let result;
      if (accounts) {
        result = await discoverAdvertisers(bounded);
        if (includeCompany) {
          const classifiedResult=await classifyAdvertisers(bounded,result);
          const json=JSON.stringify(classifiedResult);
          if (Buffer.byteLength(json)>byteLimit) throw new ReadBudgetExceeded();
          classified={json,expiresAt:clock()+directoryTTL};
          return replyJson(res,200,json);
        }
      }
      else if (switches) result=await fetchAdSwitches(bounded,params);
      else if (details) result = await fetchDetailReport(bounded, params,detailPlan);
      else result = await fetchDailyReport(bounded, params);
      reply(res, 200, result);
    } catch (error) {
      if (error instanceof ReadBudgetExceeded) return reply(res, 503, { error: '查询超出服务处理上限' });
      if (switches && ['API HTTP 错误（429）','API 业务错误（code=40100）','API 业务错误（code=40110）'].includes(error?.message)) {
        return reply(res,429,{error:'广告管理列表读取限频，请稍后重试'},{'Retry-After':'60'});
      }
      if (details && error?.status === 400) return reply(res, 400, { error: '明细页码超出当前查询范围，请返回首页重新查询' });
      if (details && error?.status === 422) {
        return reply(res, 422, { error: '当前广告户的报表维度、指标或分页排序能力无法提供所选明细' });
      }
      reply(res, 502, { error: '上游数据读取失败' });
    } finally {
      active--;
      if (accounts) accountsActive = false;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = Number(process.env.OE_REPORT_PORT || 8788);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error();
    const clientToken = await readClientToken(process.env.OE_REPORT_CLIENT_TOKEN_FILE);
    const server = createServer({ maxHeaderSize: 8192, headersTimeout: 8000, requestTimeout: 15000 },
      createReportHandler({ clientToken }));
    server.keepAliveTimeout = 5000;
    server.maxConnections = 64;
    server.on('error', () => { console.error('报表服务监听失败'); process.exitCode = 1; });
    server.listen(port, '127.0.0.1');
  } catch {
    console.error('报表服务启动失败，请核对端口和项目令牌文件');
    process.exitCode = 1;
  }
}
