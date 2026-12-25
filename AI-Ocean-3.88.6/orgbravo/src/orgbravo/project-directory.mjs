import {request} from 'node:http';
import {checkProtected, checkRestoreAt, readProtected, tenant} from './project-policy.mjs';
import {hasFields, isAccountId, isFingerprint, parseServerJson} from './server-config.mjs';

async function local(options,payload,signal) {
  const body = payload && JSON.stringify(payload);
  const result = await new Promise((resolve,reject) => {
    const headers = {...options.headers};
    if (body) Object.assign(headers,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)});
    request({...options,agent:false,headers,signal},resolve).once('error',reject).end(body);
  });
  try {
    if (result.statusCode !== 200 || !/^application\/json\b/iu.test(result.headers['content-type'])) {
      throw new Error('本机服务校验未通过');
    }
    const parts = [];
    let size = 0;
    for await (const bytes of result) {
      size += bytes.length;
      if (size > 1024 * 1024) throw new Error('本机响应过大');
      parts.push(bytes);
    }
    if (!result.complete) throw new Error('响应不完整');
    try { return parseServerJson(Buffer.concat(parts,size)); }
    catch { throw new Error('本机响应格式无效'); }
  } finally { result.destroy(); }
}

export async function candidateDirectory(shadow) {
  const watched = new Map();
  const grant = readProtected('/etc/oceanengine-core/query/orgbravo-ai-directory-grant.json',[0],[0o400,0o600],watched);
  if (!hasFields(grant,['tenant','gateway_token'],[]) || grant.tenant !== tenant ||
      !isFingerprint(grant.gateway_token)) throw new Error('管理员目录身份无效');
  const signal = AbortSignal.timeout(30_000);
  const accounts = new Map();
  let root;
  for (let page=1; !root || accounts.size<root.total; page++) {
    checkProtected(watched);
    const result = await local({host:'127.0.0.1', port:shadow ? 18775 : 8788,
      path:'/internal/v2/orgbravo/directory',method:'POST',headers:{Authorization:'Bearer '+grant.gateway_token}},
      {page,pageSize:100,version:root?.version},signal);
    const {tenant:company,version,total,generatedAtMs,expiresAtMs} = result;
    const at = Date.now();
    if (!hasFields(result,['tenant','version','total','generatedAtMs','expiresAtMs','page','pageSize','accounts'],[]) ||
        company !== tenant || !isFingerprint(version) || !Number.isSafeInteger(total) || total < 1 ||
        result.page !== page || result.pageSize !== 100 || !Number.isSafeInteger(generatedAtMs) ||
        !Number.isSafeInteger(expiresAtMs) || generatedAtMs > at || expiresAtMs <= at ||
        expiresAtMs > generatedAtMs + 45*60_000 || !Array.isArray(result.accounts) ||
        result.accounts.length !== Math.min(100,total-accounts.size) ||
        root && Object.keys(root).some(key => root[key] !== result[key])) throw new Error('目录版本、时效或分页无效');
    root ??= {tenant,version,total,generatedAtMs,expiresAtMs};
    for (const row of result.accounts) {
      if (!hasFields(row,['advertiserId','name'],[]) || !isAccountId(row.advertiserId) ||
          typeof row.name !== 'string' || !row.name.trim() || accounts.has(row.advertiserId)) throw new Error('目录记录无效');
      accounts.set(row.advertiserId,row);
    }
  }
  checkProtected(watched);
  return {...root,accounts:[...accounts.values()]};
}

export async function checkSelected(policy,shadow) {
  if (policy.collectionPaused) return;
  const {accounts,expiresAtMs} = await candidateDirectory(shadow);
  const verified = new Set(accounts.map(row => row.advertiserId));
  if (expiresAtMs <= Date.now() || policy.collectionAccountIds.some(id => !verified.has(id))) {
    throw new Error('候选目录已过期或缺少项目所选账户');
  }
}

export async function requireDrained(version,config) {
  const state = await local({socketPath:'/run/ai-ocean-orgbravo-v2/operations.sock',method:'GET',path:'/status'},
    null,AbortSignal.timeout(3000));
  checkRestoreAt(state.restoredAt,config);
  if (state.healthy !== true || state.tenant !== tenant || state.policyVersion !== version ||
      state.draining !== true || state.idle !== true || state.writable !== 0 || state.scopeErrors !== 0 ||
      !Number.isSafeInteger(state.at) || state.at > Date.now() || state.at < Date.now()-3000) {
    throw new Error('运行中心尚未排空或版本不符');
  }
}
