import {createCipheriv, createDecipheriv, createHmac, randomBytes} from 'node:crypto';
import {hasFields} from './client-validation.mjs';

const actions = new Set(['hold', 'wait', 'enable', 'pause']);
const fields = ['alias', 'action', 'reason', 'recheck'];
const hidden = '［已隐藏］';

export const adviceInstructions = '同时返回 advice 数组，当日广告明细中的智擎项目、标准单元、定向溢价任务各一条，其他对象不返回，无对象返回 []。'
  + '格式 {"alias":"原对象序号","action":"wait","facts":["spend","paid"],"reason":"delivery","recheck":"metrics"}。'
  + 'action 限 hold 保持、wait 观察、enable 建议开启、pause 建议暂停。仅对关闭对象且父项目（如有）已开时建议开启，仅对开启对象建议暂停。开关、父项目状态未知或依据不足用 wait。'
  + 'facts 仅选本对象的字段名，spend 当日消耗、paid 当日平台归因付费、shows 展示、clicks 点击、state 开关、parent 父项目开关、budget 预算、bid 出价、rate 增幅。'
  + 'reason 仅选 delivery（消耗与付费）、noPaid（有消耗且付费明确为零）、traffic（展示或点击）、switch（开关）、parent（父项目）、settings（预算、出价或增幅）、missing（所选读数缺失）。'
  + 'recheck 仅选 metrics（复查消耗与付费）、traffic（展示与点击）、switch（开关）、settings（设置）。'
  + '不填写数值、名称、状态或回执。本机按对象读取事实并展示。正文使用对象序号，比较时逐一明确对象。逐条建议禁止跨户引用，付费缺失不作零。'
  + '本轮核算、目标和达标情况仅供整体分析，不得分摊到对象。'
  + '不得输出真实身份、编号、凭据、执行指令或声称已操作、已回读。';

export function yuan(fen) {
  const value = BigInt(fen);
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')} 元`;
}

export function averageFen(spendFen, orders) {
  if (!(spendFen > 0 && orders > 0)) return null;
  const count = BigInt(orders);
  return (BigInt(spendFen) + count / 2n) / count;
}

function compareCost(spendFen, count, rounded, targetCostFen) {
  const target = BigInt(targetCostFen);
  const delta = BigInt(spendFen) - target * BigInt(count);
  if (delta === 0n) return '与目标持平';
  const distance = rounded > target ? rounded - target : target - rounded;
  return `比目标${delta > 0n ? '高' : '低'}${distance ? ' ' + yuan(distance) : '不足 0.01 元'}`;
}

function compareCount(count, target, unit) {
  const remaining = target - count;
  return remaining > 0 ? `还差 ${remaining} ${unit}` : remaining === 0 ? '已达标' : `超过目标 ${-remaining} ${unit}`;
}

export function goalProgress(goal, latestCount, spendFen, pairedCount, period) {
  const parts = [];
  const rounded = averageFen(spendFen, pairedCount);
  if (rounded !== null && goal?.targetCostFen > 0) {
    const comparison = compareCost(spendFen, pairedCount, rounded, goal.targetCostFen);
    parts.push(`${period}广告归因付费成本约 ${yuan(rounded)}/次，${comparison}`);
  }
  if (Number.isSafeInteger(latestCount) && latestCount >= 0 && goal?.targetOrders > 0) {
    parts.push(`本场广告归因付费 ${latestCount}/${goal.targetOrders} 次，${compareCount(latestCount, goal.targetOrders, '次')}`);
  }
  return parts.length ? parts.join('。') + '。' : '';
}

const stamp = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});

export function orderSummary(analysis) {
  if (analysis?.source !== 'ad' || analysis.scope !== 'room') return {summary: '', goal: null, progress: ''};
  const {through, count, spendFen, costFen, targetCostFen, targetCount, covered, total} = analysis;
  const cost = costFen === null ? '' : `，广告归因付费成本约 ${yuan(costFen)}/次`;
  const summary = `本场核算至 ${stamp.format(through)}，广告归因付费 ${count} 次，同期消耗 ${yuan(spendFen)}${cost}，覆盖 ${covered}/${total} 户。`;
  const goals = [], comparisons = [];
  if (targetCostFen !== null) {
    goals.push(`目标广告归因付费成本 ${yuan(targetCostFen)}/次`);
    if (costFen !== null) comparisons.push(`广告归因付费成本${compareCost(spendFen, count, BigInt(costFen), targetCostFen)}`);
  }
  if (targetCount !== null) {
    goals.push(`目标广告归因付费次数 ${targetCount} 次`);
    comparisons.push(`广告归因付费 ${count}/${targetCount} 次，${compareCount(count, targetCount, '次')}`);
  }
  return {summary, goal: goals.length ? goals.join('，') + '。' : null,
    progress: comparisons.length ? comparisons.join('。') + '。' : ''};
}

export function nextCostCheck(goal, basis = goal) {
  if (basis?.source !== 'ad' || basis.scope !== 'room' || !goal?.targetCostFen || !basis.count || !basis.spendFen) return '';
  const target = BigInt(goal.targetCostFen), spent = BigInt(basis.spendFen), paid = BigInt(basis.count);
  const gap = target * paid - spent;
  if (gap < 0n) {
    const needed = (spent + target - 1n) / target - paid;
    return '按当前消耗不变计算，至少还需 ' + needed + ' 次广告归因付费才能满足成本目标。';
  }
  if (gap === 0n) return '若归因付费次数不增加，继续产生消耗就会超出成本目标，请立即核对回传。';
  return '若归因付费次数不增加，再消耗超过 ' + yuan(gap) + '（累计超过 ' + yuan(target * paid) + '）就会超标，请立即核对回传。';
}

function missingOnly(text) {
  const value = text.normalize('NFKC').replace(/\s+/gu, '');
  if (!/(?:数据|明细|信息|证据).{0,8}(?:不足|缺失|不全|不完整|缺少|未提供)|(?:缺少|缺乏|暂无|没有|未提供).{0,8}(?:数据|明细|信息|证据)/u.test(value)) return false;
  if (/\d(?:元|单(?!元)|笔|次付费|次转化|%)/u.test(value)) return false;
  const metric = /消耗|成本|付费|预算|出价|开关|回传|平台归因|开启|关闭/u;
  return !value.split(/[。！？]/u).some(line => metric.test(line) &&
    /核对|核实|复核|复查|检查|对比|比对|增加|上升|下降|超过|达到|仍为|已开|已关/u.test(line));
}

function measuredPeriod(interval, recent, trends) {
  if (!interval) return recent;
  const matches = row => Number(interval[1]) === Math.round((row.截止毫秒 - row.起点毫秒) / 60_000);
  return trends?.find(matches) ?? (recent && matches(recent) ? recent : null);
}


export function verifiedJudgment(text, input) {
  const data = JSON.parse(input);
  const recent = data.本场最近核算时段?.[0];
  const analysis = data.orderAnalysis ?? {};
  if (typeof text === 'string' && text.trim() && !missingOnly(text)) {
    const objects = indexObjects(data.当日广告明细 ?? []);
    const checked = inspectWording(text, null, null, objects, analysis, data.本场消耗分, recent, data.本场同截止增量窗口);
    if (checked) return checked.replace(/\n\s*\n/gu, '\n');
  }
  if (data.orderAnalysis?.source !== 'ad' || data.orderAnalysis.scope !== 'room') {
    const facts = Number.isSafeInteger(data.本场消耗分) ? `本场已记录消耗 ${yuan(data.本场消耗分)}。` : '';
    return '本机核对 · ' + facts + '先核对所选广告的当日消耗与开关，等待中心核实同期数据后再判断成本。';
  }
  const facts = recent ? `最近约 ${Math.round((recent.截止毫秒 - recent.起点毫秒) / 60_000)} 分钟整场新增消耗 ${yuan(recent.新增消耗分)}、广告归因付费 ${recent.新增广告归因付费次数} 次。` : '';
  const check = data.直播状态 === '已下播' ? '待平台补记后，按下播时点复核本场消耗和归因付费次数。' :
    data.直播状态 === '暂停' ? '复播后从新的完整时段开始，单独核对新增消耗和归因付费次数。' :
    !data.orderAnalysis.count ? '下一次归因回传后核对付费次数，仍为零时复查回传延迟。' :
    '下一次核算时，若消耗增加而归因付费次数未增加，优先核对平台回传和当日广告明细。';
  return '本机核对 · ' + facts + check;
}

function matchesCosts(text, average) {
  if (/\/单/u.test(text)) return false;
  const quoted = text.replace(/([+-]?\d[\d.,]*)(元|分|块)?\/(?:单|次)/gu, '成本$1$2');
  const prices = /(?:成本|均价|每单|每次付费|每次归因付费|每次)(?:当前|目前|大约|等于|[为是约:=≈在仅达])*(人民币|CNY|RMB|\p{Sc})?([+-]?\d+(?:,\d+)*)(?:\.(\d+))?(元|分(?!钟)|块|\/单|\/次)?/giu;
  for (const [, currency, integer, decimal = '', unit] of quoted.matchAll(prices)) {
    if (average === null || !currency && !unit) return false;
    if (currency && (unit === '分' || !/^(?:人民币|CNY|RMB|¥)$/iu.test(currency))) return false;
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(integer)) return false;
    const places = unit === '分' ? 0 : 2;
    if (decimal.length > places || BigInt(integer.replaceAll(',', '') + decimal.padEnd(places, '0')) !== average) return false;
  }
  return true;
}

const goalClaim = /目标|达标|超标|超出预期|高于预期|未达预期|还差\d|完成率/u;
const orderClaim = /crm|实单|订单|出单|下单|成交|每单|[零〇无\d/]单(?!元)|付款人数|付费人数|支付人数|付费用户|付费人次|付费笔数|付费\d+[人笔]|(?:付款|支付)\d+[人笔]|[零〇无一二两三四五六七八九十百千万]单(?!元)/iu;
const roomClaim = /本场|整场|全场|全程|开播以来|直播间累计|场次累计/u;
const objectAlias = /(?:智擎项目|标准单元|标准项目|溢价任务|广告户|素材)\d+/gu;
const subject = /(?:智擎项目|标准单元|标准项目|溢价任务|广告户|素材)\d+|父项目(?!智擎项目|标准项目)|本(?:对象|项目|单元|任务|广告)/gu;
const day = /当日|今日|当天|今天/u;
const compactText = text => text.normalize('NFKC').replace(/[^\S\n]|[*_\x60~\p{Cf}]/gu, '');

export function claimsOperation(text) {
  const value = text.normalize('NFKC').replace(/[^\p{L}\p{N},。;!?]/gu, '');
  return /授权|回读|回执(?:显示|确认|成功)|写入|执行|已提交|已下发|已生效|已将|已把|已替|已为[你您]|已帮|自动(?:调控|投放|启停|改价|托管)|(?:无需|不必)(?:再次|人工)?确认|免确认|(?:直接|立即)(?:提交|下发)/u.test(value) ||
    /(?:我|自动|已经|现已|刚刚?|系统|平台(?!归因)|成功|完成)[^,。;!?]{0,14}(?:开启|暂停|关闭|启用|停用|关停|调整|修改|调价|提高|降低|提交|下发|改为|操作)/u.test(value) ||
    /(?:开启|暂停|关闭|启用|停用|关停|调价|调整|修改|操作|提交|下发)[^,。;!?]{0,12}(?:成功|完成|生效|完毕|确认无误|已核验|好了)|已(?:经)?(?:调价|调整|修改|完成|成功|操作|改为|改成|提高|降低|启停|提价|降价|调高|调低|撤下|关掉|停掉)|(?:已|完成)(?:暂停|关闭|开启)(?:了|广告|项目|单元|任务|智擎|标准|溢价)/u.test(value) ||
    /停掉|关掉|撤下|关了|停了|已停投|已关闭了|已开通|开好了|已处理|已暂停投放|已停止投放|广告已暂停|暂停了|生效了|已落实|已经操作|已操作|操作完|已调至|提交完|收到指令/u.test(value);
}

const money = /(?:当日|今日|当天|今天)?(消耗|花费|支出|已花|日预算|预算|出价)(?:金额|总额|当前|目前|合计|累计|等于|共计|达到|[为约达已共是:=≈仅])*(人民币|CNY|RMB|¥)?(\d+(?:,\d{3})*)(?:\.(\d+))?(元|分(?!钟)|块)?/giu;
const quantity = /(展示|展现|点击|付费|增幅|溢价比例)(?:次数|数|共计|合计|累计|当前|达到|回传|[为共有达约仅:=])*(\d+(?:\.\d+)?)(次|%|个)?/gu;
const zeroPaid = /(?<!有)(?:无|零|未有|没有|(?:没有|未)(?:产生|获得|带来))(?:平台|广告)?(?:归因)?付费(?!数据|明细)|付费(?:次数)?(?:仍|依然)?为?零/u;
const unknownPaid = /(?<!有)(?:无|没有|暂无|缺少)(?:平台|广告)?(?:归因)?付费数据|付费(?:次数|数据)?(?:缺失|未知|未提供|待核实|尚?未回传)/u;

function matchesPaid(line, paid) {
  const quantities = /(\d+(?:\.\d+)?)次(?:平台|广告)?(?:归因)?付费|付费(?:次数|数)?(?:为|共|有|达|累计|新增|当前|约|仅|达到|回传|[:=])*(\d+(?:\.\d+)?)/gu;
  for (const [, before, after] of line.matchAll(quantities)) {
    if (Number(before ?? after) !== paid) return false;
  }
  return !(zeroPaid.test(line) && paid !== 0 || unknownPaid.test(line) && paid != null);
}

function sameAmount(value, currency, integer, decimal = '', unit) {
  if (!Number.isSafeInteger(value) || !currency && !unit || currency && unit === '分') return false;
  const places = unit === '分' ? 0 : 2;
  return decimal.length <= places && BigInt(integer.replaceAll(',', '') + decimal.padEnd(places, '0')) === BigInt(value);
}

function matchesSpend(line, spendFen) {
  for (const [, metric, ...amount] of line.matchAll(money)) {
    if (/预算|出价/u.test(metric) || !sameAmount(spendFen, ...amount)) return false;
  }
  return true;
}

function indexObjects(rows) {
  const objects = new Map();
  for (const row of rows) {
    const owner = row.广告户;
    objects.set(owner, {alias: owner, owner, edition: 'account'});
    for (const [edition, items] of [['standard', row.智擎项目], ['marketing', row.标准单元],
      ['task', row.定向溢价任务], ['material', row.素材]]) {
      for (const item of items) {
        const alias = item.对象, parent = item.父项目 ?? item.所属广告;
        if (edition === 'marketing') {
          const known = objects.get(parent);
          const enabled = known && known.enabled !== item.父项目开启 ? null : item.父项目开启;
          objects.set(parent, {alias: parent, owner, edition: 'parent', enabled});
        }
        objects.set(alias, {alias, owner, edition, parent, enabled: item.开启,
          parentEnabled: edition === 'marketing' ? item.父项目开启 : objects.get(parent)?.enabled,
          spendFen: item.当日消耗分,
          paid: item.当日平台归因付费次数,
          shows: item.当日展示数, clicks: item.当日点击数, budgetFen: item.预算分, bidFen: item.出价分, rate: item.增幅百分比});
      }
    }
  }
  return objects;
}

const readings = {
  spend: ['当日消耗', 'spendFen'], paid: ['当日平台归因付费', 'paid'], shows: ['当日展示', 'shows'],
  clicks: ['当日点击', 'clicks'], state: ['开关', 'enabled'], parent: ['父项目', 'parentEnabled'],
  budget: ['预算', 'budgetFen'], bid: ['出价', 'bidFen'], rate: ['增幅', 'rate'],
};
const stateText = enabled => enabled == null ? '未核实' : enabled ? '已开启' : '已关闭';

function factText(object, key) {
  const [label, field] = readings[key];
  const value = object[field];
  if (key === 'state') return '开关' + stateText(value);
  if (key === 'parent') return object.parent + stateText(value);
  if (value == null) return label + '未提供';
  if (field.endsWith('Fen')) return label + ' ' + yuan(value);
  return label + ' ' + value + (key === 'rate' ? '%' : ' 次');
}

const unboundNumber = /\p{N}|\p{Sc}|人民币|[零〇一二两三四五六七八九十百千万亿点壹贰叁肆伍陆柒捌玖拾佰仟](?:元|块|圆|分(?!钟)|角|毛|单(?!元)|笔)|(?:付费|点击|展示|展现)(?:次数|数)?(?:为|有|约)?[一二两三四五六七八九十百千万]+次|%/u;

function objectReadings(part, object, action, daily) {
  const fields = new Set();
  if (!matchesPaid(part, object.paid)) return null;
  if (!daily && /付费|归因/u.test(part)) return null;
  let valid = true;
  let rest = part.replace(money, (_, metric, ...args) => {
    const key = /预算/u.test(metric) ? 'budget' : metric === '出价' ? 'bid' : 'spend';
    if (!sameAmount(object[readings[key][1]], ...args)) valid = false;
    fields.add(key);
    return '';
  });
  rest = rest.replace(/(\d+)次(?:平台|广告)?(?:归因)?付费/gu, '付费$1次')
    .replace(quantity, (_, metric, number, unit) => {
      const key = metric === '付费' ? 'paid' : metric === '点击' ? 'clicks' : /展示|展现/u.test(metric) ? 'shows' : 'rate';
      if (Number(number) !== object[readings[key][1]] || (key === 'rate') !== (unit === '%')) valid = false;
      fields.add(key);
      return '';
    });
  if (zeroPaid.test(part) || unknownPaid.test(part)) fields.add('paid');
  rest = rest.replace(/(?:建议|考虑|可考虑|可以|拟|暂不建议)(?:先|暂时)?(暂停|开启|关闭|启用|停用)/gu, (_, verb) => {
    const expected = /开启|启用/u.test(verb) ? 'enable' : 'pause';
    if (action && action !== expected || object.enabled !== (expected === 'pause') ||
        expected === 'enable' && object.parent && object.parentEnabled !== true) valid = false;
    return '';
  });
  rest = rest.replace(/(?:开关|状态)(?:为|:|是)?(?:未知|未核实|待核实|不明)/gu, () => {
    if (object.enabled !== null) valid = false;
    fields.add('state');
    return '';
  }).replace(/(?:开关|状态)(?:为|:|是)?([开关])(?=[,。;]|$)/gu, (_, state) => state === '开' ? '开启' : '关闭')
    .replace(/开关|开播|开场|关联|关注|相关|关闭前|开启前/gu, '')
    .replace(/未开启|未启用|未打开|未关闭|开启|关闭|暂停|关停|启用|停用|停投|运行中|投放中|在投|开着|关着|打开|已开|已关/gu, state => {
      if (object.enabled !== /^(?:开启|启用|未关闭|运行中|投放中|在投|开着|打开|已开)$/u.test(state)) valid = false;
      fields.add('state');
      return '';
    });
  if (!valid || /(?:有|产生)(?:平台|广告)?(?:归因)?付费/u.test(rest) && !zeroPaid.test(rest) && !unknownPaid.test(rest) &&
      !/有无|是否|若|如果|没有/u.test(rest) && !(object.paid > 0)) return null;
  if (/(?:开关|当前|状态)(?:为|是|:)?(?:正常|异常|生效|未生效|关|开|停|在线|离线)|正在投放|投放正常|仍在运行|暂停中/u.test(rest)) return null;
  if (/无消耗|零消耗|消耗为零|没有消耗|未产生消耗/u.test(rest) && object.spendFen !== 0) return null;
  if (/有消耗|仍在消耗/u.test(rest) && !/没有消耗|是否|若|如果/u.test(rest) && !(object.spendFen > 0)) return null;
  if (/消耗(?:数据)?(?:缺失|未知|未提供|尚?未回传)/u.test(rest) && object.spendFen != null) return null;
  if (/当日新增|今日新增|较昨日|实时消耗|本场(?:消耗|付费)|新增(?:消耗|付费)\d/u.test(part) && fields.size) return null;
  const residue = rest.replace(/\d+(?:分钟|小时|秒)后/gu, '');
  if (unboundNumber.test(residue)) return null;
  return fields;
}

const paired = /((?:智擎项目|标准单元|标准项目|溢价任务|素材)\d+)(?:和|与|、|及)((?:智擎项目|标准单元|标准项目|溢价任务|素材)\d+)的?((?:当日|今日|当天|今天)?(?:消耗|花费|预算|出价|展示|点击|(?:平台|广告)?(?:归因)?付费)?)分别(?:为|是|:)?(\d+(?:\.\d+)?)(元|分|次)?(?:、|和|与|,)(\d+(?:\.\d+)?)(元|分|次)/gu;

function objectSentence(line, selected, objects, action) {
  const ordered = line.replace(/(建议|可考虑|考虑|可以|拟)(暂停|开启|关闭|启用|停用)((?:智擎项目|标准单元|溢价任务)\d+)/gu, '$3$1$2');
  const expanded = ordered.replace(paired, (_, a, b, key, x, unit, y, last) =>
    a + key + x + (unit ?? last) + ',' + b + key + y + last);
  const matches = [...expanded.matchAll(subject)];
  const related = new Map();
  const used = new Map();
  const daily = day.test(line);
  let current = selected, start = 0, prior;
  for (const match of [...matches, null]) {
    let part = expanded.slice(start, match?.index);
    if (current) {
      if (prior && /(?:高于|低于|等于|多于|少于)$/u.test(prior.part)) {
        const key = [...prior.fields].at(-1);
        if (!key) return null;
        const field = readings[key][1];
        const left = prior.object[field], right = current[field];
        if (left == null || right == null || !(/(?:高于|多于)$/u.test(prior.part) ? left > right :
          /(?:低于|少于)$/u.test(prior.part) ? left < right : left === right)) return null;
        part = part.replace(/^的?(?=[¥\d])/u, readings[key][0]);
      }
      if (prior?.fields.size === 1 && /^(?:的)?(?:为|是|=|:)\d/u.test(part)) {
        const key = [...prior.fields][0];
        part = readings[key][0] + part.replace(/^的/u, '');
      }
      const fields = objectReadings(part, current, action, daily);
      if (!fields) return null;
      if (prior && /^(?:与|和|及|、)$/u.test(prior.part) && fields.size) {
        if (!/均|都/u.test(part) || !objectReadings(part, prior.object, action, daily)) return null;
        used.set(prior.object, fields);
      }
      if (fields.size) used.set(current, new Set([...(used.get(current) ?? []), ...fields]));
      prior = {object: current, fields, part};
    } else if (/\d|\p{Sc}|已开|已关|当前关闭|已暂停/u.test(part)) return null;
    if (!match) break;
    const token = match[0];
    const previous = current;
    current = token.startsWith('本') ? selected : token === '父项目' ? objects.get(previous?.parent) : objects.get(token);
    if (!current || selected && current.owner !== selected.owner) return null;
    if (/父项目(?:是|为|:)?$/u.test(part) && previous && current.alias !== previous.parent) return null;
    if (previous && /^(?:的|所属|的所属|下的)$/u.test(part) && previous.edition !== 'account' &&
        current.parent !== previous.alias && previous.parent !== current.alias) return null;
    if (previous?.edition === 'account' && current.owner !== previous.alias && !/对比|相比|比较|核对/u.test(line)) return null;
    if (token.startsWith('本') && !['本对象', '本广告'].includes(token) && !current.alias.includes(token.slice(1))) return null;
    related.set(current.alias, current);
    start = match.index + token.length;
  }
  if (selected) for (const candidate of related.values()) {
    if (candidate.alias === selected.alias || candidate.alias === selected.parent || candidate.parent === selected.alias ||
        candidate.alias === selected.owner && related.has(selected.alias)) continue;
    if (candidate.edition !== selected.edition || !related.has(selected.alias) ||
        !(used.has(selected) && used.has(candidate) || /对比|比较|相比|比对|相较/u.test(line))) return null;
  }
  return used;
}

function untrustedClaim(value) {
  if (claimsOperation(value)) return true;
  if (/(?:投手经验|开场参考|经验归纳|历史复核|注意事项|本机核对|本机提示)·|名称|名为|名字|叫作|叫做|名叫|项目名|单元名|广告名|任务名|素材名|[「」“”《》]|(?:项目|单元|广告|任务|素材)[A-Za-z]/u.test(value)) return true;
  if (/(?:系统|平台)?(?:已经?|已将|已把|现已|刚刚?|我|我们|帮您|为您)(?:确认)?(?:被|做完|完成|切换|停投|关掉|更改|变更|撤销|设为|处理|下调|上调)|操作|回执|已开了|已关了|已停|已安排|已关停|已调整|已调低|已调高|已更新预算|已同步|已暂停了|已下线|成功|已生效|写回|提交|发出指令|关完|处理完|关掉|撤下|停掉|我已|我将|确认关停|独立验证/u.test(value)) return true;
  if (/(?:智擎项目|标准单元|标准项目|溢价任务|广告户|素材)\d+[(【"'《]|(?:项目|单元|广告|计划|素材|任务)(?:是|叫)[^\d]|[A-Za-z](?:计划|项目|广告)|(?:广告|项目|单元|任务)处于/u.test(value)) return true;
  const rest = value.replace(objectAlias, '');
  return /(?:项目|单元|广告户|广告|任务|素材)(?:编号|序号|第|#|:|-)?[一二两三四五六七八九十\d]|[一二两三四五六七八九十\d]号(?:项目|单元|广告|任务|素材)/u.test(rest);
}

const timeToCheck = /(?:最近|近)约?\d+分钟|\d+(?:分钟|小时|秒)后/gu;
const liveState = /开关(?:为|是|:)?[开关]|已开|已关|已暂停|关闭|停投|停用|启用|投放中|运行中|在投|当前开启|开关为|状态为|状态正常|开启了/u;
function roomReadings(line, analysis, roomSpend, recent, trends) {
  const {source, scope, count, costFen} = analysis;
  const whole = source === 'ad' && scope === 'room';
  const daily = day.test(line);
  if (liveState.test(line) || !whole && roomSpend == null && roomClaim.test(line)) return false;
  if ((!whole || costFen === null) && /(?:成本|均价)(?:偏?[高低]|上涨|下降|升高|降低|持平|稳定|为零)/u.test(line)) return false;
  const interval = /(?:近|最近)(?:约)?(\d+)分钟/u.exec(line);
  const segment = interval || /本段|这一段|新增(?:消耗|广告归因付费|归因付费|付费)/u.test(line);
  const period = measuredPeriod(interval, recent, trends);
  if (interval && !period && (recent || trends)) return false;
  if (!matchesCosts(line, !whole || costFen == null || daily || segment ? null : BigInt(costFen))) return false;
  if (!matchesSpend(line, daily ? null : segment ? period?.新增消耗分 : roomSpend)) return false;
  const rest = line.replace(timeToCheck, '').replace(money, '')
    .replace(/(?:成本|均价|每次付费|每次归因付费|每次)(?:当前|目前|大约|等于|[为是约:=≈在仅达])*(?:人民币|CNY|RMB|¥)?\d+(?:,\d{3})*(?:\.\d+)?(?:元|分|块)?(?:\/次)?/giu, '')
    .replace(/付费(?:次数|数)?(?:为|共|有|达|累计|新增|当前|约|仅|达到|回传|[:=])*\d+次?|\d+次(?:平台|广告)?(?:归因)?付费/gu, '');
  if (unboundNumber.test(rest)) return false;
  if (!/付费|归因/u.test(line)) return true;
  if (daily) return !roomClaim.test(line) && !/\d|未回传|缺失|未知/u.test(line) && !zeroPaid.test(line);
  return whole && matchesPaid(line, segment ? period?.新增广告归因付费次数 : count);
}

function inspectWording(text, selected, action, objects, analysis, roomSpend, recent, trends) {
  const compact = compactText(text);
  if (untrustedClaim(compact)) return null;
  if (orderClaim.test(compact) || goalClaim.test(compact.replace(objectAlias, '')) || selected && roomClaim.test(compact)) return null;
  const rendered = [];
  for (const sentence of text.split(/(?<=[。！？!?；;\n])/u)) {
    let line = compactText(sentence).replace(/[。!?;\n]$/u, '');
    if (!selected && !line.match(objectAlias)) {
      if (!roomReadings(line, analysis, roomSpend, recent, trends)) return null;
      rendered.push(sentence);
      continue;
    }
    if (!matchesCosts(line, null) || /(?:成本|均价)(?:偏?[高低]|上涨|下降|升高|降低|持平|稳定|为零)/u.test(line)) return null;
    const costFact = '';
    const used = objectSentence(line, selected, objects, action);
    if (!used) return null;
    if (!used.size && !costFact) {
      rendered.push(sentence);
      continue;
    }
    for (const [object, keys] of used) {
      const ordered = [...keys].sort((a, b) => Number(b === 'state') - Number(a === 'state'));
      rendered.push(object.alias + ordered.map(key => factText(object, key)).join('，') + '。');
    }
    if (costFact) rendered.push(costFact);
    for (const clause of sentence.split(/[，,。！？!?；;\n]/u)) {
      if (/核对|复核|复查|核实|观察|留意/u.test(clause) &&
          !/[\p{N}\p{Sc}]|已|关闭|开启|暂停|付费为零|缺失|无付费/u.test(clause)) rendered.push(clause + '。');
    }
  }
  return rendered.join('');
}

export function analysisWording(rows, analysis, redact, roomSpend, references) {
  const objects = indexObjects(rows);
  const identities = new Map(references?.map(reference => [reference.alias, {...reference}]));
  function lookup(reference) {
    const item = objects.get(reference.alias);
    const expected = identities.get(reference.alias);
    if (!item || item.edition !== reference.edition || item.enabled !== reference.enabled ||
        references && (!expected || !Object.keys(expected).every(key => expected[key] === reference[key]))) return null;
    return item;
  }
  function read(value, reference, recent, trends, render) {
    const selected = reference && lookup(reference);
    if (reference && !selected) return null;
    if (selected?.parent && reference.action !== 'wait' &&
        (typeof selected.parentEnabled !== 'boolean' || reference.action === 'enable' && !selected.parentEnabled)) return null;
    const text = redact(value);
    const result = inspectWording(text, selected, reference?.action, objects, analysis, roomSpend, recent, trends);
    return result === null || render ? result : text;
  }
  const wording = (value, reference, recent, trends) => read(value, reference, recent, trends, false);
  wording.render = (value, reference, recent, trends) => read(value, reference, recent, trends, true);
  wording.facts = reference => {
    const object = lookup(reference);
    if (!object) return null;
    const {alias, enabled, spendFen, paid, shows, clicks, budgetFen, bidFen, parent, parentEnabled, rate} = object;
    return {alias, enabled, spendFen, paid, shows, clicks, budgetFen, bidFen, ...(parent && {parent, parentEnabled}),
      ...(rate !== undefined && {rate})};
  };
  return wording;
}

export function analysisRedactor(room, accounts, references, names) {
  const identities = new Set([room.name, room.anchorName, room.roomId, room.anchorId, room.awemeId, ...room.accountIds, ...names]);
  for (const account of accounts) {
    identities.add(account.name);
    if (Array.isArray(account.awemes)) identities.add(account.awemes.find(row => row?.awemeId === room.awemeId)?.name);
  }
  for (const row of references) {
    identities.add(row.id);
    identities.add(row.projectId);
  }
  const byLength = new Map();
  for (const id of identities) {
    if (typeof id !== 'string' || !id || /^\d{1,4}$/u.test(id)) continue;
    if (!byLength.has(id.length)) byLength.set(id.length, new Set());
    byLength.get(id.length).add(id);
  }
  const lengths = [...byLength.keys()].sort((a, b) => b - a);
  return value => {
    const mask = '\0';
    let text = value.slice(0, 8192)
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, c => c === '\n' ? c : ' ')
      .replace(/(?:https?:\/\/|www\.)[^\s，。；]+/giu, mask)
      .replace(/(?:authorization|bearer|(?:access|refresh|device)[_-]?token|token|api[_-]?key|secret|password|cookie|令牌|密钥|密码|手机号|姓名|客户名|微信号)\s*["']?\s*[:：=]?\s*[^\n，。；,;]+/giu, mask)
      .replace(/(?:客户|主播|账号|广告户|房间|抖音|项目|单元|任务|订单|用户)(?:编号|号|\s*ID)\s*[:：=]?\s*[a-zA-Z0-9_.-]+/giu, mask)
      .replace(/[\w.+-]+@[\w.-]+|1[3-9]\d[ -]?\d{4}[ -]?\d{4}|\d{7,}|[\w./+~-]{20,}={0,2}|sk-[\w-]+/gu, mask);
    for (const size of lengths) {
      if (size > text.length) continue;
      const ids = byLength.get(size);
      if (ids.size <= text.length) {
        for (const id of ids) text = text.replaceAll(id, mask);
        continue;
      }
      for (let i = 0; i + size <= text.length; i++) {
        const id = text.slice(i, i + size);
        if (ids.has(id)) text = text.replaceAll(id, mask);
      }
    }
    return text.replaceAll(mask, hidden).trim();
  };
}

function sentence(value, redact, reference) {
  if (typeof value !== 'string' || value.length > 160) return null;
  const text = redact(value, reference)?.replace(/\s+/gu, ' ');
  return text && text.length <= 160 && /[\p{L}\p{N}]/u.test(text.replaceAll(hidden, '')) ? text : null;
}

const reasons = {
  delivery: '结合当日消耗和归因付费判断投放表现。',
  noPaid: '当日有消耗，平台归因付费仍为零，需核实回传延迟。',
  traffic: '核对展示和点击能否支持继续投放。',
  switch: '根据当前开关判断是否需要调整。',
  parent: '子对象的投放受父项目开关影响。',
  settings: '结合当前设置核对投放条件。',
  missing: '所选读数不完整，暂缓判断。',
};
const reviews = {
  metrics: '下次明细更新时，若当日消耗增加而平台归因付费未增加，先核实回传是否完整。',
  traffic: '下次明细更新时，若展示增加而点击未增加，复查素材表现。',
  switch: '下次设置更新时，若开关发生变化，重新核对投放条件。',
  settings: '下次设置更新时，若预算、出价或增幅变化，重新核对消耗。',
};

function structuredAdvice({facts: keys, reason, recheck, action}, facts) {
  if (!facts || !Object.hasOwn(reasons, reason) || !Object.hasOwn(reviews, recheck) ||
      typeof reason !== 'string' || typeof recheck !== 'string' || !Array.isArray(keys) || !keys.length ||
      keys.length > Object.keys(readings).length || new Set(keys).size !== keys.length ||
      !keys.every(key => typeof key === 'string' && Object.hasOwn(readings, key) && Object.hasOwn(facts, readings[key][1]))) return null;
  const has = key => keys.includes(key);
  const missing = keys.some(key => facts[readings[key][1]] == null);
  if (missing !== (reason === 'missing') || missing && action !== 'wait') return null;
  if ((reason === 'delivery' || reason === 'noPaid') && !(has('spend') && has('paid')) ||
      reason === 'noPaid' && !(facts.spendFen > 0 && facts.paid === 0) ||
      reason === 'switch' && !has('state') || reason === 'parent' && !has('parent') ||
      reason === 'traffic' && !has('shows') && !has('clicks') ||
      reason === 'settings' && !has('budget') && !has('bid') && !has('rate')) return null;
  return {reason: reasons[reason], recheck: reviews[recheck], basis: keys};
}

export function collectAdvice(rows, references, wording) {
  const expected = new Set(references.map(row => row.alias));
  const received = new Map();
  let unknown = 0;
  if (Array.isArray(rows)) {
    for (const item of rows) {
      if (!expected.has(item?.alias)) {
        unknown++;
        continue;
      }
      received.set(item.alias, received.has(item.alias) ? null : item);
    }
  }
  const advice = references.map(reference => {
    const facts = wording.facts?.(reference);
    const base = facts ? {...reference, facts} : reference;
    const missing = message => ({...base, action: null, reason: null, recheck: null, missing: message});
    const item = received.get(reference.alias);
    if (item === undefined) return missing('模型未返回本对象的建议。');
    if (item === null) return missing('同一对象的建议重复，无法确认。');
    if (!hasFields(item, fields, ['facts'])) return missing('建议字段不完整或含有未允许的字段。');
    const {action} = item;
    const parent = facts ? facts.parentEnabled : reference.parentEnabled;
    if (wording.facts && !facts || !actions.has(action) ||
        reference.edition !== 'standard' && (facts || Object.hasOwn(reference, 'parentEnabled')) &&
          typeof parent !== 'boolean' && action !== 'wait' ||
        action === 'enable' && (wording.allowEnable === false || reference.enabled !== false || parent === false) ||
        action === 'pause' && reference.enabled !== true || action === 'hold' && reference.enabled === null) {
      return missing('建议动作无效或与本轮开关状态不符。');
    }
    if (Object.hasOwn(item, 'facts')) {
      const checked = structuredAdvice(item, facts);
      return checked ? {...base, action, ...checked, missing: null} : missing('建议依据或复查条件与本轮事实不符。');
    }
    const proposal = {...reference, action};
    const render = wording.render ?? wording;
    const reason = sentence(item.reason, render, proposal);
    let recheck = sentence(item.recheck, render, proposal);
    if (!reason || !recheck || claimsOperation(reason) || claimsOperation(recheck) ||
        !facts && (untrustedClaim(reason + recheck) || /[\d\p{Sc}]|已开|已关|已暂停/u.test(reason + recheck))) {
      return missing('建议依据或复查条件缺失、过长或无效。');
    }
    if (/^(?:继续观察|稍后再看|稍后复查|保持观察|先观察)[。！!]?$/u.test(recheck)) {
      recheck = '本机提示 · ' + reviews.metrics;
    }
    return {...base, action, reason, recheck, missing: null};
  });
  return {advice, unknown};
}

export function adviceStorage(scope) {
  const key = createHmac('sha256', scope).update('orgalpha/personal/advice/v1').digest();
  const binding = (access, at) => Buffer.from(JSON.stringify([access, at]));
  return {
    seal(access, at, payload) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(binding(access, at));
      const data = cipher.update(JSON.stringify(payload), 'utf8');
      return Buffer.concat([nonce, data, cipher.final(), cipher.getAuthTag()]);
    },
    open(access, at, data) {
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(binding(access, at));
      cipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
    },
  };
}
