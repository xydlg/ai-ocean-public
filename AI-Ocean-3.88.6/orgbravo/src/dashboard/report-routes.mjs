import {parseDailyQuery} from '../observation/api-daily.mjs';
import {parseDetailQuery} from '../observation/ad-detail-report.mjs';
import {companyAccounts} from './company-accounts.mjs';
import {createCompanyReportClients} from './classified-report-clients.mjs';

const failure = (status,message) => Object.assign(new Error(message),{status});

export function dashboardReports(clients=createCompanyReportClients(),directory=companyAccounts(clients)) {
  const shutdown = new AbortController();
  const active = new Map();
  // Injected legacy directories may only implement accounts(company).
  const hasAccount = directory.hasAccount?.bind(directory) ?? (async (company,id) =>
    (await directory.accounts(company)).advertisers.some(account=>account.advertiserId===id));

  async function read(req,res,url) {
    const route=/^\/api\/reports\/(orgalpha|orgbravo)\/(accounts|daily|details)$/u.exec(url.pathname);
    if (!route) throw failure(404,'请选择企业乙或企业甲的报表入口');
    const [,company,resource]=route;
    if (req.method!=='GET') {
      res.setHeader('Allow','GET');
      throw failure(405,'报表接口仅支持 GET');
    }
    const query=url.searchParams;
    if (resource==='accounts') {
      if (query.size) throw failure(400,'授权账户列表无需查询参数');
      return directory.accounts(company);
    }
    const params=resource==='details'?parseDetailQuery(query):parseDailyQuery(query);
    const client=clients[company];
    if (!client || typeof client[resource==='details'?'readReportDetails':'readReportRange']!=='function') {
      throw failure(503,'所选公司的这项报表接口尚未配置');
    }
    if ((active.get(company)??0)>=2) throw Object.assign(failure(429,'已有报表正在查询，请稍后再试'),{retryAfter:3});
    const connection=new AbortController();
    const disconnect=()=>connection.abort();
    const signal=AbortSignal.any([connection.signal,shutdown.signal]);
    res.once('close',disconnect);
    active.set(company,(active.get(company)??0)+1);
    try {
      const authorized=await hasAccount(company,params.advertiserId);
      signal.throwIfAborted();
      if (!authorized) throw failure(403,'当前公司没有该广告户的报表权限');
      if (resource==='details') return await client.readReportDetails(params,{signal});
      return await client.readReportRange(params.advertiserId,params.startDate,params.endDate,{signal,...(params.edition && {edition:params.edition})});
    } finally {
      active.set(company,active.get(company)-1);
      res.off('close',disconnect);
    }
  }

  return {read,close(){shutdown.abort();directory.close();}};
}
