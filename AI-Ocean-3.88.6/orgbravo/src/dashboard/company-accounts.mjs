export const companies = ['orgalpha','orgbravo'];
const directoryLifetime = 30_000;

export function cachedAccountList(load,signal,clock=Date.now) {
  let value,expiresAt=0,pending;
  return function read() {
    signal.throwIfAborted();
    if (value && clock()<expiresAt) return Promise.resolve(value);
    if (!pending) {
      pending=Promise.resolve().then(()=>load({signal})).then(result=>{
        signal.throwIfAborted();
        value=result;
        expiresAt=clock()+directoryLifetime;
        return value;
      }).finally(()=>{pending=null;});
    }
    return pending;
  };
}

export function companyAccounts(clients) {
  if (clients?.directory) return clients.directory;
  const shutdown = new AbortController();
  const directories = new Map();
  for (const company of companies) {
    const client = clients?.[company];
    if (typeof client?.listReportAccounts==='function') {
      directories.set(company,cachedAccountList(options=>client.listReportAccounts(options),shutdown.signal));
    }
  }
  function accounts(company) {
    const read=directories.get(company);
    if (!read) throw Object.assign(new Error('所选公司的广告账户接口尚未配置'),{status:503});
    return read();
  }
  return {accounts,close(){shutdown.abort();}};
}
