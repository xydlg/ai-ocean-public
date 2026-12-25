const legalEntities=new Map([
  ['示例甲企业有限公司','orgalpha'],
  ['示例乙企业有限公司','orgbravo'],
]);
const batchSize=100;
export const advertiserInfoPath='2/advertiser/info/';

// Use the platform's legal entity for the exact authorized account. Display
// names and authorization roles may be shared between unrelated businesses.
export async function classifyAdvertisers(client, directory, {includeName = false} = {}) {
  const owners = new Map();
  const names = new Map();
  const issues = {missing: 0, duplicate: 0, conflicting: 0, invalid_company: 0};
  const {advertisers} = directory;
  for (let offset = 0; offset < advertisers.length; offset += batchSize) {
    const ids = advertisers.slice(offset, offset + batchSize).map(account => account.advertiserId);
    const wanted = new Set(ids);
    const fields = includeName ? ['id', 'company', 'name'] : ['id', 'company'];
    const records = await client.get(advertiserInfoPath, {advertiser_ids: ids, fields});
    if (!Array.isArray(records)) throw new Error('开户主体查询缺少账户列表');

    const companies = new Map();
    for (const record of records) {
      const id = record?.id;
      if (typeof id !== 'string' || !wanted.has(id)) throw new Error('开户主体查询返回了范围外或无效户号');
      if (includeName) names.set(id, record.name);
      const row = companies.get(id);
      const company = typeof record.company === 'string' && record.company.trim() ? record.company : null;
      if (row) {
        row.duplicate = true;
        if (row.company !== company) row.conflicting = true;
        if (company === null) row.invalid = true;
      } else {
        companies.set(id, {company, duplicate: false, conflicting: false, invalid: company === null});
      }
    }
    for (const id of ids) {
      const row = companies.get(id);
      if (!row) {
        issues.missing++;
        continue;
      }
      if (row.duplicate) issues.duplicate++;
      if (row.conflicting) issues.conflicting++;
      if (row.invalid) issues.invalid_company++;
      if (!row.duplicate && !row.invalid) owners.set(id, legalEntities.get(row.company) ?? null);
    }
  }
  const classified = advertisers.map(account => ({...account, company: owners.get(account.advertiserId) ?? null,
    ...(includeName && {name: names.get(account.advertiserId) ?? null})}));
  return {directory: {...directory, advertisers: classified}, issues};
}
