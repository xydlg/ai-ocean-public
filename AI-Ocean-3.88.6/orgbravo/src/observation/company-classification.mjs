const legalEntities=new Map([
  ['示例甲企业有限公司','orgalpha'],
  ['示例乙企业有限公司','orgbravo'],
]);
const batchSize=100;
export const advertiserInfoPath='2/advertiser/info/';

// Use the platform's legal entity for the exact authorized account. Display
// names and authorization roles may be shared between unrelated businesses.
export async function classifyAdvertisers(client,directory) {
  const {advertisers}=directory;
  const owners=new Map();
  for (let offset=0;offset<advertisers.length;offset+=batchSize) {
    const ids=advertisers.slice(offset,offset+batchSize).map(a=>a.advertiserId);
    const wanted=new Set(ids);
    const records=await client.get(advertiserInfoPath,{advertiser_ids:ids,fields:['id','company']});
    if (!Array.isArray(records)) throw new Error('开户主体查询缺少账户列表');
    for (const record of records) {
      const id=record?.id;
      if (typeof id!=='string' || !wanted.has(id)) throw new Error('开户主体查询返回了范围外或无效户号');
      const company=legalEntities.get(record.company) ?? null;
      if (owners.has(id) && owners.get(id)!==company) owners.set(id,null);
      else owners.set(id,company);
    }
  }
  return {...directory,advertisers:advertisers.map(a=>({...a,company:owners.get(a.advertiserId) ?? null}))};
}
