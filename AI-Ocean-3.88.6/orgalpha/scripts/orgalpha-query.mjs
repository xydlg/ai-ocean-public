import {parseArgs} from 'node:util';
import {createCenterClock} from '../src/orgalpha/center-time.mjs';
import {businessId} from '../src/orgalpha/client-analysis.mjs';
import {queryArchive, queryReport} from '../src/orgalpha/agent-query.mjs';
import {centerConnection, clientBuild, clientVersion, readClientConfig} from '../src/orgalpha/client-config.mjs';

const usage = `企业甲投放 ${clientVersion} 只读查询
node scripts/orgalpha-query.mjs [--config <私有客户端配置>] [--account <户ID> | --day <下播日>] [--room <房间ID>] [--json]

默认使用本机 ${clientVersion} 客户端配置，读取当前授权的广告户日报和直播场次概要。
--config   指定仅当前用户可读的客户端配置文件，也可设置 AI_OCEAN_ORGALPHA_20_CONFIG
--account  只查询该广告户和关联场次，附带该户当日广告明细
--room     只查询该场次，配合 --account 时按该场抖音号筛选当日广告明细
--day      按北京时间下播日查询最近 30 天的归档，格式 YYYY-MM-DD，可配合 --room
--json     以 JSON 输出，金额为分，时间为毫秒，缺失值为 null
--version  显示构建号
--help     显示帮助

户号和房间 ID 须为完整十进制字符串。以中心 orderAnalysis 为准，crm 为企业实单，ad 为广告归因付费次数。
window 仅表示观测期新增归因付费。单户当日明细和观测期增量均不能代替整场核算，零单或零次不计算均价。
实时查询最多列出 50 条广告户日报、20 场直播，每场最多列出 50 个关联户号。
中文显示最近 3 个趋势点，JSON 保留最近 12 个。每类明细按消耗降序列出前 20 条。`;

const statuses = new Map([['LIVING', '在播'], ['PAUSE', '暂停'], ['PREPARING', '准备中'], ['END', '已下播']]);
const categories = new Map([['standard', '智擎项目'], ['marketing', '标准版单元'], ['tasks', '定向溢价任务'], ['materials', '素材']]);
const invalid = () => new QueryError('查询参数无效，请使用 --help 查看用法。');

class QueryError extends Error {}

function options(args) {
  const string = {type: 'string'};
  let parsed;
  try {
    parsed = parseArgs({args, tokens: true, options: {config: string, account: string, room: string, day: string, json: {type: 'boolean'}}});
  } catch {
    throw invalid();
  }
  const {tokens, values} = parsed;
  if (tokens.some(token => token.kind !== 'option') || tokens.length !== Object.keys(values).length ||
      values.config !== undefined && (!values.config.trim() || /[\p{C}\p{Zl}\p{Zp}]/u.test(values.config)) ||
      values.account !== undefined && !businessId(values.account) ||
      values.day !== undefined && (values.account !== undefined || !/^\d{4}-\d{2}-\d{2}$/u.test(values.day)) ||
      values.room !== undefined && !businessId(values.room)) throw invalid();
  return values;
}

function connection(config) {
  let result;
  try {
    const {centerUrl, token, storageBinding} = readClientConfig(config ?? process.env.AI_OCEAN_ORGALPHA_20_CONFIG);
    result = centerConnection(centerUrl, token, storageBinding);
  } catch {
    throw new QueryError(`企业甲 ${clientVersion} 客户端配置无效，请检查文件内容和访问权限。`);
  }
  if (!result) throw new QueryError(`未找到企业甲 ${clientVersion} 客户端配置，请使用 --config 指定私有配置文件。`);
  return result;
}

const unknown = '未记录';
const money = fen => fen === null ? unknown : `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, '0')} 元`;
const beijingTime = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const timestamp = value => value === null ? unknown : beijingTime.format(value);
const orders = row => row.orderCount === null ? unknown : row.orderCount + ' 单';
const switchText = value => value === null ? unknown : value ? '开启' : '关闭';

function detailLine(kind, row) {
  const parts = [categories.get(kind), row.id];
  if (row.awemeId) parts.push('抖音号', row.awemeId);
  if (kind !== 'standard') parts.push('项目', row.projectId);
  if (kind === 'materials' && row.edition === 'marketing') parts.push('单元', row.adId);
  if (kind !== 'materials') parts.push(switchText(row.enabled), '预算', money(row.budgetFen), '出价', money(row.bidFen));
  if (kind === 'marketing') parts.push('父项目', switchText(row.parentEnabled));
  if (kind === 'tasks') parts.push('溢价', row.rate === null ? unknown : row.rate + '%');
  parts.push('消耗', money(row.spendFen), '展示', row.shows ?? unknown, '点击', row.clicks ?? unknown,
    '当日广告归因付费', row.paid === null ? unknown : row.paid + ' 次');
  return parts.join(' ');
}

function analysisLine(value) {
  if (!value) return '  中心核算数据不可用';
  const {source, mode, scope, count, from, through, covered, total, reason, spendFen, costFen, targetCostFen, targetCount} = value;
  const setting = {auto: '自动选择', ad: '仅广告归因', crm: '仅企业实单'}[mode];
  const parts = [setting, `覆盖 ${covered}/${total} 户`];
  if (source === 'none') return '  ' + [...parts, '暂无可用指标', reason].join('  ');
  const unit = source === 'ad' ? '次' : '单';
  const label = source === 'crm' ? '本场企业实单' : scope === 'window' ? '观测期新增归因付费' : '本场广告归因付费';
  parts.push(`${timestamp(from)} 至 ${timestamp(through)}`, `${label} ${count} ${unit}`, '同期消耗 ' + money(spendFen),
    costFen === null ? '暂无平均成本' : `平均成本 ${money(costFen)}/${unit}`);
  if (scope === 'room' && targetCostFen !== null) parts.push(`目标成本 ${money(targetCostFen)}/${unit}`);
  if (scope === 'room' && targetCount !== null) parts.push(`目标量 ${targetCount} ${unit}`);
  return '  ' + [...parts, reason].join('  ');
}

function format(result) {
  const lines = [`企业甲投放 ${clientVersion}${result.demo ? '（演示）' : ''}  北京时间 ${timestamp(result.asOf)}`];
  const rooms = result.rows ?? result.rooms;
  if (result.day) lines.push(`场次归档  北京时间下播日 ${result.day}`);
  if (!rooms.length) lines.push('当前范围内暂无直播场次。');
  for (const room of rooms) {
    const status = result.day ? '下播于 ' + timestamp(room.endedAt) : statuses.get(room.status);
    lines.push(`房间 ${room.roomId}  抖音号 ${room.awemeId ?? unknown}  ${status}`,
      `  关联广告户共 ${room.accountCount ?? room.accountIds.length} 户  本次列出 ${room.accountIds.join('、')}`,
      analysisLine(room.orderAnalysis),
      `  场次记录  消耗 ${money(room.sessionSpendFen)}  企业实单 ${orders(room)}` + (room.partial ? '（记录不完整）' : ''));
    const basis = room.costBasis;
    if (basis) {
      lines.push(`  实单核算截止 ${timestamp(basis.through)}  同期消耗 ${money(basis.spendFen)}  企业实单 ${orders(basis)}` +
        `  核算后新增消耗 ${money(basis.unmatchedSpendFen)}`);
    }
    if (!room.trend?.length) continue;
    const points = room.trend.slice(-3).map(point =>
      `${timestamp(point.at)} ${money(point.sessionSpendFen)} / ${orders(point)}${point.partial ? '（部分）' : ''}`);
    lines.push('  累计趋势（消耗 / 实单） ' + (points.join(' → ') || unknown));
  }
  for (const row of result.accounts ?? []) {
    lines.push(`广告户 ${row.accountId}  当日消耗 ${money(row.costFen)}${row.stale ? '  数据待核实' : ''}`);
    if (row.detail === undefined) continue;
    if (!row.detail) {
      lines.push('  当日广告明细未记录');
      continue;
    }
    lines.push('  当日广告明细 ' + timestamp(row.detailAt) + (row.detail.partial ? '  数据不完整' : ''));
    for (const kind of categories.keys()) {
      for (const ad of row.detail[kind]) lines.push('  ' + detailLine(kind, ad));
    }
  }
  if (result.truncated) lines.push('结果已截取，请按广告户或房间缩小查询范围。');
  return lines.join('\n');
}

async function main(args) {
  if (args.length === 1 && args[0] === '--version') { console.log(clientBuild); return; }
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const query = options(args);
  const client = connection(query.config);
  client.clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  const {day, account, room} = query;
  const signal = new AbortController().signal;
  const result = day ? await queryArchive(client, {day, room}, signal) : await queryReport(client, {account, room}, signal);
  console.log(query.json ? JSON.stringify(result) : format(result));
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof QueryError || Number.isInteger(error.status) ? error.message : '企业甲中心查询失败，请稍后重试。');
    process.exitCode = 1;
  });
}
