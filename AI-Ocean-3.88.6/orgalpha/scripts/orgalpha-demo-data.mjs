import {once} from 'node:events';
import {createServer} from 'node:http';
import {beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createOcean} from '../src/orgalpha/ocean.mjs';
import {oceanPaths} from '../src/orgalpha/ocean-data.mjs';

const company = '示例甲企业有限公司';
const minute = 60_000;
const hour = 60 * minute;
const workbenchId = '999101000000000001';

const hosts = [
  {name: '演示主播·春禾', awemeId: 'demo_chunhe', anchorId: '999103000000000001', roomId: '999104000000000001'},
  {name: '演示主播·云帆', awemeId: 'demo_yunfan', anchorId: '999103000000000002', roomId: '999104000000000002'},
  {name: '演示主播·秋月', awemeId: 'demo_qiuyue', anchorId: '999103000000000003', roomId: '999104000000000003'},
];
export const demoAnchorLabels = Object.freeze(Object.fromEntries(hosts.map(({awemeId, name}) => [awemeId, name])));
export const demoAccounts = [
  {accountId: '999102000000000001', name: '企业甲演示账户·春禾主投', host: hosts[0], sampleFen: 86_240},
  {accountId: '999102000000000002', name: '企业甲演示账户·春禾协投', host: hosts[0], sampleFen: 37_030},
  {accountId: '999102000000000003', name: '企业甲演示账户·云帆', host: hosts[1], sampleFen: 15_810},
];

function chinaTime(at) {
  return new Date(at + 8 * hour).toISOString().slice(0, 19).replace('T', ' ');
}

function yuan(fen) {
  return Math.trunc(fen / 100) + '.' + String(fen % 100).padStart(2, '0');
}

function page(rows, params, field = 'list') {
  const {page, page_size} = params.page_info ?? params;
  const offset = (page - 1) * page_size;
  return {
    [field]: rows.slice(offset, offset + page_size),
    page_info: {page, page_size, total_page: Math.ceil(rows.length / page_size), total_number: rows.length},
  };
}

function readIds(value) {
  return Array.isArray(value) ? value : value.slice(1, -1).split(',').map(id => id.replace(/^"|"$/gu, ''));
}

function roomRow(host, at, endedAt, status) {
  return {
    room_id: host.roomId, anchor_id: host.anchorId, aweme_id: host.awemeId,
    anchor_nick: host.name + '（ID：' + host.awemeId + '）',
    room_status: status,
    room_create_time: chinaTime(at),
    room_finish_time: endedAt === null ? null : chinaTime(endedAt),
  };
}

function entities(account) {
  const suffix = account.accountId.slice(-2);
  return Object.fromEntries(Object.entries({
    standard: '105', spare: '108', parent: '106', marketing: '107', task: '109',
    standardMaterial: '110', marketingMaterial: '111',
  }).map(([key, type]) => [key, '999' + type + '0000000000' + suffix]));
}

export function demoActivity(room) {
  const [primary, secondary] = demoAccounts;
  if (room.roomId !== primary.host.roomId) return {records: []};
  const records = [
    [29, 'analysis', 'observe', 'observed', null, 'room', null, null, '实单持续增加，近两段消耗速度放缓。建议先保持投放节奏，继续观察实单成本。'],
    [25, 'managed', 'adjust', 'verified', primary, 'task', 20, 25, '本场实单持续增加，在授权范围内上调主投户的定向溢价。'],
    [21, 'manual', 'enable', 'verified', secondary, 'standard', false, true, '已按原请求核实。'],
    [17, 'managed', 'enable', 'unconfirmed', secondary, 'marketing', false, true, '回执待核实，暂不评价。'],
    [12, 'analysis', 'observe', 'observed', null, 'room', null, null, '协投户消耗占比较低，建议检查智擎项目的投放状态。'],
    [8, 'managed', 'hold', 'hold', primary, 'standard', null, null, '当前样本较少，暂时维持原有设置。'],
    [3, 'manual', 'enable', 'verified', primary, 'standard', false, true, '已按原请求核实。'],
  ].map(([offset, kind, action, phase, account, edition, previous, next, reason]) => {
    const at = room.startedAt + offset * minute;
    const request = ['verified', 'unconfirmed'].includes(phase);
    return {id: 'demo-' + offset, kind, action, phase, accountId: account?.accountId ?? null, edition, previous, next, reason,
      targetId: request ? entities(account)[edition] : null, requestId: request ? String(99910000 + offset) : null,
      at, decidedAt: at, sentAt: request ? at + 1000 : null, receivedAt: phase === 'verified' ? at + 4000 : null,
      recordedAt: at + 4000};
  });
  return {records: records.filter(row => row.recordedAt <= room.observedAt)};
}

function ad(account, projectId, name, awemeId) {
  return {
    advertiser_id: account.accountId, project_id: projectId, name, native_setting: {aweme_id: awemeId},
    opt_status: 'ENABLE', status: 'DELIVERY_OK', budget: '1500.00', cpa_bid: '38.00',
  };
}

function reportRow(dimensions, fen) {
  return {
    dimensions, metrics: {
      stat_cost: yuan(fen), show_cnt: Math.floor(fen / 4), click_cnt: Math.floor(fen / 55),
      convert_cnt: Math.floor(fen / 1100), game_pay_count: Math.floor(fen / 3200),
    },
  };
}

function reports(ids, params, mainSpend, spareSpend) {
  const standard = Math.floor(mainSpend * 0.63);
  const marketing = mainSpend - standard;
  switch (params.data_topic) {
    case 'STD_BASIC_DATA':
      if (params.dimensions.includes('audience_adjustment_id')) return [
        reportRow({cdp_project_id: ids.standard, audience_adjustment_id: ids.task}, Math.floor(standard * 0.28)),
      ];
      return [
        reportRow({cdp_project_id: ids.standard}, standard),
        ...(spareSpend === null ? [] : [reportRow({cdp_project_id: ids.spare}, spareSpend)]),
      ];
    case 'BASIC_DATA':
      return [reportRow({cdp_promotion_id: ids.marketing}, marketing)];
    case 'STD_MATERIAL_DATA':
      return [reportRow({cdp_project_id: ids.standard, material_id: ids.standardMaterial}, Math.floor(standard * 0.63))];
    case 'MATERIAL_DATA':
      return [reportRow({cdp_promotion_id: ids.marketing, material_id: ids.marketingMaterial}, Math.floor(marketing * 0.57))];
    default:
      throw new Error('演示数据源不支持此报表');
  }
}

function detail(path, params, account, daily) {
  const ids = entities(account);
  const {awemeId} = account.host;
  const shared = account === demoAccounts[0];
  switch (path) {
    case oceanPaths.standard:
      return page([
        ad(account, ids.standard, '演示智擎项目·直播推广', awemeId),
        ...(shared ? [ad(account, ids.spare, '演示智擎项目·秋月', hosts[2].awemeId)] : []),
      ], params);
    case oceanPaths.marketing:
      return page([{
        ...ad(account, ids.parent, '演示标准版单元·直播推广', awemeId), promotion_id: ids.marketing,
      }], params);
    case oceanPaths.parents:
      return page([ad(account, ids.parent, '演示标准版项目', awemeId)], params);
    case oceanPaths.audience: {
      const projectId = /"project_id":(\d+)/u.exec(params.filtering)?.[1];
      return page(projectId === ids.standard ? [{
        schedule_id: ids.task, project_id: ids.standard, name: '演示溢价任务·年龄',
        first_status: 'ADJUSTING', second_status: [], delivery_setting: {cpa_bid_rate: '25%', cpa_bid: '47.50'},
        budget: '280.00', budget_mode: 'BUDGET_MODE_DAY', audience_type: 'AGE', age_audience: ['AGE_25_34'],
      }] : [], params);
    }
    case oceanPaths.tools:
      return {project_adjust_info: readIds(params.project_ids).map(project_id => ({project_id}))};
    case oceanPaths.report: {
      const {main, spare} = daily(account, params.start_time.slice(0, 10));
      return page(reports(ids, params, main, spare), params, 'rows');
    }
    default:
      throw new Error('演示数据源不支持此请求');
  }
}

function sessionData(openedAt, closedAt) {
  const shares = [0, 8, 23, 47, 68, 86, 100];
  const spare = demoAccounts[0].sampleFen - Math.floor(demoAccounts[0].sampleFen * 0.8);
  const fixed = (total, ratio) => Math.round(total * Math.max(0, Math.min(1, ratio)));
  function cumulative(account, host, at) {
    if (host === hosts[1]) return fixed(account.sampleFen, 1 + (at - closedAt) / hour);
    if (host === hosts[2]) return fixed(spare, 1 + (at - openedAt) / (7 * minute));
    const total = account === demoAccounts[0] ? account.sampleFen - spare : account.sampleFen;
    const elapsed = Math.max(0, (at - openedAt) / (5 * minute));
    const step = Math.min(shares.length - 2, Math.floor(elapsed));
    const progress = shares[step] + (elapsed - step) * (shares[step + 1] - shares[step]);
    return Math.round(total * progress / 100);
  }
  function daily(account, day, at) {
    const from = beijingMidnight(day);
    const to = Math.max(from, Math.min(at, from + 24 * hour));
    const amount = host => cumulative(account, host, to) - cumulative(account, host, from);
    const main = amount(account.host);
    const other = account === demoAccounts[0] ? amount(hosts[2]) : null;
    return {main, spare: other, total: main + (other ?? 0)};
  }
  return {cumulative, daily};
}

const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;

function checkBatch(queries, cutoffs) {
  if (!Array.isArray(queries) || cutoffs !== undefined &&
      (!Array.isArray(cutoffs) || cutoffs.length !== queries.length)) throw new Error('演示订单查询无效');
}

function orderQuery(query) {
  const {name, from, to} = query ?? {};
  if (typeof name !== 'string' || !name || !timestamp(from) || to !== null && (!timestamp(to) || to < from) ||
      Object.keys(query).length !== 3 || !['name', 'from', 'to'].every(key => Object.hasOwn(query, key))) {
    throw new Error('演示订单查询无效');
  }
  return {name, from, to};
}

function orderSnapshot(queries, cutoffs, orderTimes, asOf) {
  checkBatch(queries, cutoffs);
  if (!timestamp(asOf)) throw new Error('演示订单时间无效');
  const rows = queries.map((query, index) => {
    const {name, from, to} = orderQuery(query);
    if ((to ?? from) > asOf) throw new Error('演示订单时段无效');
    const through = cutoffs?.[index];
    const times = orderTimes.get(name);
    const paired = times && to === null && timestamp(through) && from <= through && through <= asOf;
    let count = 0, before = 0;
    for (const at of times ?? []) {
      if (at < from || at >= (to ?? asOf)) continue;
      count++;
      if (paired && at < through) before++;
    }
    const row = {name, from, to, count, partial: false};
    if (paired) row.basis = {through, count: before};
    return row;
  });
  return {asOf, partial: false, rows};
}

export async function startDemoSources({now, openedAt, spendFen, observe, standalone = false}) {
  const accountById = new Map(demoAccounts.map(account => [account.accountId, account]));
  const spend = spendFen ?? (({sampleFen}) => sampleFen + Math.floor(Math.max(0, now() - openedAt) / minute) * 830);
  const closedAt = openedAt - 14 * minute;
  const sessions = standalone ? sessionData(openedAt, closedAt) : null;
  const sampledAt = () => openedAt + Math.floor((now() - openedAt) / minute) * minute;
  const orderTimes = new Map([
    [hosts[0].name, Array.from({length: 64}, (_, index) => openedAt + (index + 1) * 43_000)],
    [hosts[1].name, Array.from({length: 21}, (_, index) => closedAt - (index + 1) * 71_000)],
  ]);
  if (sessions) {
    const intervals = [96, 107, 64, 42, 29, 38, 33, 27, 36, 51, 90, 101, 83, 78, 65, 84, 93, 73, 57, 31];
    let paidAt = openedAt;
    orderTimes.set(hosts[0].name, Array.from({length: 128}, (_, index) => {
      paidAt += intervals[index % intervals.length] * 1000;
      return paidAt;
    }));
    orderTimes.set(hosts[2].name, [1, 2, 4, 6].map(minutes => openedAt - minutes * minute));
  }

  function daily(account, day) {
    if (sessions) return sessions.daily(account, day, sampledAt());
    const total = spend(account, day);
    const shared = account === demoAccounts[0];
    const main = shared ? Math.floor((total ?? 0) * 0.8) : total ?? 0;
    return {main, spare: shared ? (total ?? 0) - main : null, total};
  }

  function platform(path, params) {
    const account = accountById.get(params.advertiser_id);
    switch (path) {
      case oceanPaths.grants:
        return {list: [{account_name: company, account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN',
          account_id: workbenchId, is_valid: true}]};
      case oceanPaths.enterprise:
        if (params.enterprise_organization_id === workbenchId) {
          return {accounts: demoAccounts.map(({accountId, name}) => ({
            account_id: accountId, account_name: name, account_type: 'AD',
          }))};
        }
        break;
      case oceanPaths.advertiser:
        return readIds(params.advertiser_ids).filter(id => accountById.has(id)).map(id => ({id, company}));
      case oceanPaths.costs:
        return page(readIds(params.account_ids).flatMap(id => {
          const record = accountById.get(id);
          const fen = record && daily(record, params.start_date).total;
          return fen == null ? [] : [{account_id: id, date: params.start_date, cost: yuan(fen)}];
        }), params);
      case oceanPaths.awemes:
        if (account) {
          const authorized = account === demoAccounts[0] ? [account.host, hosts[2]] : [account.host];
          return page(authorized.map(({awemeId: aweme_id, name: aweme_name}) => ({
            aweme_id, aweme_name, auth_status: 'AUTHRIZED',
          })), params);
        }
        break;
      case oceanPaths.rooms:
        if (account) {
          const authorized = account === demoAccounts[0] ? [account.host, hosts[2]] : [account.host];
          const rooms = authorized.filter(host => params.filtering.aweme_ids.includes(host.awemeId)).map(host => {
            const room = host === hosts[2] ? roomRow(host, openedAt - 7 * minute, null, 'PAUSE') :
              host === hosts[1] ? roomRow(host, closedAt - hour, closedAt, 'END') :
              roomRow(host, openedAt, null, now() < openedAt ? 'PREPARING' : 'LIVING');
            if (sessions) {
              const amount = sessions.cumulative(account, host, sampledAt());
              room.fields = {std_ad_cost_amount_td: yuan(amount), std_app_game_pay_cnt_td: Math.floor(amount / 3200)};
            }
            return room;
          });
          return page(rooms, params);
        }
        break;
      default:
        if (account) return detail(path, params, account, daily);
    }
    throw new Error('演示数据源不支持此请求');
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method !== 'GET') throw new Error();
      const params = JSON.parse(url.searchParams.get('params'));
      const path = url.pathname.slice(1);
      observe?.(path, params);
      const cutoffs = url.searchParams.has('cutoffs') ? JSON.parse(url.searchParams.get('cutoffs')) : undefined;
      const result = path === 'demo-orders' ? orderSnapshot(params, cutoffs, orderTimes, now()) : platform(path, params);
      res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(400, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: '演示数据请求无效'}));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL('http://127.0.0.1:' + server.address().port);
  async function get(path, params, signal, cutoffs) {
    signal?.throwIfAborted();
    const endpoint = new URL(url);
    endpoint.pathname = '/' + path;
    endpoint.searchParams.set('params', JSON.stringify(params));
    if (cutoffs !== undefined) endpoint.searchParams.set('cutoffs', JSON.stringify(cutoffs));
    const timeout = AbortSignal.timeout(3000);
    const response = await fetch(endpoint, {signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error'});
    if (!response.ok) throw new Error('演示采集请求失败（HTTP ' + response.status + '）');
    return response.json();
  }
  return {
    url: url.origin,
    ocean: createOcean({get}),
    async orders(queries, signal, cutoffs) {
      checkBatch(queries, cutoffs);
      const times = cutoffs === undefined ? undefined : Array.from({length: queries.length}, (_, index) => {
        const value = Object.getOwnPropertyDescriptor(cutoffs, index)?.value;
        return timestamp(value) ? value : null;
      });
      return get('demo-orders', Array.from(queries, orderQuery), signal, times);
    },
    close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
  };
}
