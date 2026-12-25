import registry from '../config/applications.json' with {type: 'json'};

export const tenants = Object.freeze(['orgalpha', 'orgbravo']);
const applications = new Map();
for (const tenant of tenants) {
  const entry = registry[tenant];
  if (typeof entry?.appId !== 'string' || Object.keys(entry).sort().join(',') !== 'appId,callback' || !/^[1-9]\d{0,18}$/.test(entry.appId) ||
      entry.callback !== `https://center.example.invalid/api/oauth/oceanengine/${tenant}/callback/`) {
    throw new Error('巨量应用登记无效');
  }
  applications.set(tenant, Object.freeze({...entry}));
}
if (Object.keys(registry).length !== tenants.length ||
    new Set(tenants.map(tenant => applications.get(tenant).appId)).size !== tenants.length) {
  throw new Error('巨量应用登记冲突');
}

export function requireApplication(tenant, appId) {
  if (typeof appId !== 'string' || applications.get(tenant)?.appId !== appId) {
    throw new Error('巨量应用与企业不匹配');
  }
  return appId;
}

export function callbackUrl(tenant) {
  if (!applications.has(tenant)) throw new Error('未知企业');
  return applications.get(tenant).callback;
}
