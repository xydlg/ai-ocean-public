const customerPageSize = 100;
const customerLimit = 10_000; // 平台仅开放工作台前 10000 条。
const enterprisePageLimit = 1000;

function accountId(value) {
  if (typeof value === 'string' && /^[1-9]\d*$/u.test(value)) return value;
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  throw new TypeError('账户 ID 缺失或无法精确读取');
}

function rows(data, field) {
  if (!Array.isArray(data?.[field])) throw new TypeError(`账户接口缺少 ${field} 列表`);
  return data[field];
}

async function* customerPages(client, id) {
  let first;
  for (let page = 1; page * customerPageSize <= customerLimit; page++) {
    const data = await client.get('v3.0/customer_center/account/list/', {
      account_id: id, filter: {account_type: 'AD'}, page, page_size: customerPageSize,
    });
    const info = data?.page_info;
    if (info?.page !== page || !Number.isSafeInteger(info.total_page) || info.total_page < 0 ||
        !Number.isSafeInteger(info.total_number) || info.total_number < 0 ||
        !Number.isSafeInteger(info.page_size) || info.page_size < 1 ||
        (info.total_page === 0 ? page !== 1 : page > info.total_page)) {
      throw new Error('工作台账户分页信息缺失或矛盾');
    }
    if (info.total_number > customerLimit || info.total_page * customerPageSize > customerLimit) {
      throw new Error('工作台账户超出平台可查询的前 10000 条，无法完整列出');
    }
    const accounts = data.accounts == null && info.total_number === 0 && info.total_page === 0
      ? [] : rows(data, 'accounts');
    if (info.total_page !== Math.ceil(info.total_number / info.page_size) ||
        accounts.length !== Math.min(info.page_size, info.total_number - (page - 1) * info.page_size)) {
      throw new Error('工作台账户分页总数与明细行数矛盾');
    }
    if (first && (first.total_page !== info.total_page || first.total_number !== info.total_number ||
        first.page_size !== info.page_size)) throw new Error('翻页期间工作台账户分页发生变化');
    first ??= info;
    yield accounts;
    if (page >= info.total_page) return;
  }
}

async function* enterprisePages(client, id) {
  const params = {enterprise_organization_id: id, account_type: 'AD', query_type: 'TRAVERSE'};
  const seen = new Set();
  let cursor;
  for (;;) {
    const data = await client.get('v3.0/ebp/advertiser_all/list/', cursor ? {...params, cursor} : params);
    yield rows(data, 'accounts');
    if (data.cursor == null || data.cursor === '') return;
    if (typeof data.cursor !== 'string' || seen.has(data.cursor)) throw new Error('企业工作台账户游标无效或重复');
    if (seen.size + 1 >= enterprisePageLimit) throw new Error('企业工作台账户分页过多，无法完整列出');
    seen.add(data.cursor);
    cursor = data.cursor;
  }
}

export async function discoverAdvertisers(client) {
  const data = await client.get('oauth2/advertiser/get/', {});
  return expandAdvertisers(client, rows(data, 'list'));
}

export async function expandAdvertisers(client, grants) {
  const advertisers = new Map();
  const authorizations = [];
  const processed = new Set();
  for (const grant of grants) {
    const type = grant?.account_type;
    if (typeof type !== 'string' || !type || typeof grant.is_valid !== 'boolean') {
      throw new TypeError('授权账户缺少账户类型或有效性');
    }
    // 抖音号等非广告角色可能只有 account_string_id。只将明确的广告角色和下属广告账户用于取数。
    const id = grant.account_id == null ? null : accountId(grant.account_id);
    const key = JSON.stringify([type, id ?? grant.account_string_id, grant.is_valid]);
    if (processed.has(key)) continue;
    processed.add(key);
    const authorization = {accountId: id, accountType: type, isValid: grant.is_valid,
      status: 'invalid', advertiserCount: 0};
    authorizations.push(authorization);
    if (!grant.is_valid) continue;
    let pages;
    switch (type) {
      case 'ADVERTISER':
        authorization.status = 'direct';
        pages = [[grant]];
        break;
      case 'CUSTOMER_ADMIN':
      case 'CUSTOMER_OPERATOR':
        authorization.status = 'expanded';
        pages = customerPages(client, accountId(id));
        break;
      case 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN':
      case 'PLATFORM_ROLE_ENTERPRISE_BP_OPERATOR':
        authorization.status = 'expanded';
        pages = enterprisePages(client, accountId(id));
        break;
      default:
        authorization.status = 'unsupported';
        continue;
    }
    const seen = new Set();
    for await (const accounts of pages) {
      for (const account of accounts) {
        if (authorization.status === 'expanded' && account?.account_type != null && account.account_type !== 'AD') {
          throw new Error('工作台账户类型与巨量广告筛选条件不符');
        }
        const advertiserId = accountId(account?.account_id);
        if (seen.has(advertiserId)) throw new Error('同一授权列表出现重复广告主，无法确认完整账户范围');
        seen.add(advertiserId);
        const item = advertisers.get(advertiserId) ?? {advertiserId, name: null, authorizations: []};
        item.name ??= account.account_name ?? account.name ?? null;
        item.authorizations.push({accountId: id, accountType: type});
        advertisers.set(advertiserId, item);
      }
    }
    authorization.advertiserCount = seen.size;
  }
  return {advertisers: [...advertisers.values()], authorizations};
}
