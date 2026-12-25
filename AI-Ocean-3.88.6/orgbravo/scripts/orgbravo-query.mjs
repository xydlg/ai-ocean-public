import {parseArgs} from 'node:util';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {businessId} from '../src/orgbravo/client-analysis.mjs';
import {queryReport} from '../src/orgbravo/agent-query.mjs';
import {centerConnection, clientVersion, readClientConfig} from '../src/orgbravo/client-config.mjs';

const usage = `企业乙投放 ${clientVersion} 只读查询
node scripts/orgbravo-query.mjs [--config <私有客户端配置>] [--account <户ID>] [--room <房间ID>] [--json]

默认使用本机 ${clientVersion} 客户端配置，读取当前授权的广告户日报和直播场次概要。
--config   指定仅当前用户可读的客户端配置文件
--account  只查询该广告户和关联场次，附带该户当日广告明细
--room     只查询该场次，配合 --account 时按该场抖音号筛选当日广告明细
--json     以 JSON 输出，金额为分，时间为毫秒，缺失值为 null
--help     显示帮助

户号和房间 ID 须为完整十进制字符串。场次实单和消耗保留中心的整场统计范围。
核算数据完整时，按开播至核算截止前的消耗和实单计算实单成本，四舍五入到分。消耗为零时成本待核，零单不计算均价。
最多列出 50 条广告户日报、20 场直播，每场最多列出 50 个关联户号。
中文显示最近 3 个趋势点，JSON 保留最近 12 个。每类明细按消耗降序列出前 20 条。`;

const statuses = new Map([['LIVING', '在播'], ['PAUSE', '暂停'], ['PREPARING', '准备中'], ['END', '已下播']]);
const categories = new Map([['standard', '智擎项目'], ['marketing', '标准版单元'], ['tasks', '定向溢价任务'], ['materials', '素材']]);
const invalid = () => new QueryError('查询参数无效，请使用 --help 查看用法。');

class QueryError extends Error {}

function options(args) {
  const string = {type: 'string'};
  let parsed;
  try {
    parsed = parseArgs({args, tokens: true, options: {config: string, account: string, room: string, json: {type: 'boolean'}}});
  } catch {
    throw invalid();
  }
  const {tokens, values} = parsed;
  if (tokens.some(token => token.kind !== 'option') || tokens.length !== Object.keys(values).length ||
      values.config !== undefined && (!values.config.trim() || /[\p{C}\p{Zl}\p{Zp}]/u.test(values.config)) ||
      values.account !== undefined && !businessId(values.account) ||
      values.room !== undefined && !businessId(values.room)) throw invalid();
  return values;
}

function connection(config) {
  let result;
  try {
    const {centerUrl, token} = readClientConfig(config);
    result = centerConnection(centerUrl, token);
  } catch {
    throw new QueryError(`企业乙 ${clientVersion} 客户端配置无效，请检查文件内容和访问权限。`);
  }
  if (!result) throw new QueryError(`未找到企业乙 ${clientVersion} 客户端配置，请使用 --config 指定私有配置文件。`);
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
  parts.push('消耗', money(row.spendFen), '展示', row.shows ?? unknown, '点击', row.clicks ?? unknown, '付费', row.paid ?? unknown);
  return parts.join(' ');
}

function format(result) {
  const lines = [`企业乙投放 ${clientVersion}${result.demo ? '（演示）' : ''}  北京时间 ${timestamp(result.asOf)}`];
  if (!result.rooms.length) lines.push('当前范围内暂无直播场次。');
  for (const room of result.rooms) {
    lines.push(`房间 ${room.roomId}  抖音号 ${room.awemeId}  ${statuses.get(room.status)}  整场消耗 ${money(room.sessionSpendFen)}  实单 ${orders(room)}` +
      (room.partial ? '  数据不完整' : ''), `  关联广告户共 ${room.accountCount} 户  本次列出 ${room.accountIds.join('、')}`);
    const basis = room.costBasis;
    if (basis) {
      const average = room.costPerOrderFen === null ? '暂无' : money(room.costPerOrderFen) + '/单';
      lines.push(`  核算截止 ${timestamp(basis.through)}  核算消耗 ${money(basis.spendFen)}  核算实单 ${orders(basis)}` +
        `  实单成本 ${average}  核算后新增消耗 ${money(basis.unmatchedSpendFen)}`);
    }
    const points = room.trend.slice(-3).map(point =>
      `${timestamp(point.at)} ${money(point.sessionSpendFen)} / ${orders(point)}${point.partial ? '（部分）' : ''}`);
    lines.push('  累计趋势（消耗 / 实单） ' + (points.join(' → ') || unknown));
  }
  for (const row of result.accounts) {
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
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const query = options(args);
  const client = connection(query.config);
  client.clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  const result = await queryReport(client, {account: query.account, room: query.room}, new AbortController().signal);
  console.log(query.json ? JSON.stringify(result) : format(result));
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof QueryError || Number.isInteger(error.status) ? error.message : '企业乙中心查询失败，请稍后重试。');
    process.exitCode = 1;
  });
}
