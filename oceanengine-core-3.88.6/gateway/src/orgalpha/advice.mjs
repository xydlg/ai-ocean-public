import {createCipheriv, createDecipheriv, createHmac, randomBytes} from 'node:crypto';
import {hasFields} from './client-validation.mjs';

const actions = new Set(['hold', 'wait', 'enable', 'pause']);
const fields = ['alias', 'action', 'reason', 'recheck'];
const hidden = '［已隐藏］';

export const adviceInstructions = '同时返回 advice 数组，对当日广告明细中的每个智擎项目、标准单元、定向溢价任务逐条建议。'
  + '每个对象恰好一条，严格使用 {"alias":"原对象序号","action":"wait","reason":"本对象可核实的具体依据","recheck":"复查条件"}。'
  + '不得为素材、标准版父项目、广告户或未提供的对象生成建议。action 只能是 hold 保持、wait 观察、enable 建议开启或 pause 建议暂停。'
  + '仅对明确关闭的对象建议开启，仅对明确开启的对象建议暂停。开关未知、父项目状态未核实或依据不足时填写 wait 并说明缺口。'
  + 'reason 引用本对象的一项当日数据或开关状态，说明为何值得关注。付费次数必须注明当日，缺失不得写成零。'
  + '本轮核算、对应目标及达标情况仅供整体分析，不能分摊给单个对象，不能跨广告户引用对象。所有建议仅供预演。'
  + 'recheck 写明何时或哪个读数更新后，核对什么指标，何种变化会改变建议。不得只说继续观察、关注数据，也不要自定阈值。'
  + '两项各用一句简短中文，宜在 40 字内，最多 160 字。没有可分析对象时返回空数组。不得输出真实身份、编号、凭据或执行指令。';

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

export function verifiedJudgment(text, input) {
  if (text !== null && !missingOnly(text)) return text.replace(/\n\s*\n/gu, '\n');
  const data = JSON.parse(input);
  if (data.orderAnalysis?.source !== 'ad' || data.orderAnalysis.scope !== 'room') {
    const facts = Number.isSafeInteger(data.本场消耗分) ? `本场已记录消耗 ${yuan(data.本场消耗分)}。` : '';
    return '本机核对 · ' + facts + '先核对所选广告的当日消耗与开关，等待中心核实同期数据后再判断成本。';
  }
  const recent = data.本场最近核算时段?.[0];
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
const objectAlias = /(?:智擎项目|标准单元|标准项目|溢价任务|广告户|素材)\d+(?![\d条户项个元分次])/gu;

function matchesPaid(line, paid) {
  const quantities = /(\d+(?:\.\d+)?)次(?:广告)?(?:归因)?付费|付费(?:次数|数)?(?:为|共|有|达|累计|新增|当前|约|仅|达到|回传|[:=])*(\d+(?:\.\d+)?)/gu;
  for (const [, before, after] of line.matchAll(quantities)) {
    if (Number(before ?? after) !== paid) return false;
  }
  if (/(?:无|零|未有|没有)(?:广告)?(?:归因)?付费|付费(?:次数)?为零/u.test(line) && paid !== 0) return false;
  if (/付费(?:次数|数据)?(?:缺失|未知|未提供|待核实)/u.test(line) && paid != null) return false;
  return true;
}

function matchesSpend(line, spendFen) {
  const quoted = /(?:消耗|花费)(?:为|约|新增|达|已|合计|累计|是|等于|[:=])*(\d+)(?:\.(\d+))?(元|分(?!钟)|块)/gu;
  for (const [, integer, decimal = '', unit] of line.matchAll(quoted)) {
    const places = unit === '分' ? 0 : 2;
    if (spendFen == null || decimal.length > places || BigInt(integer + decimal.padEnd(places, '0')) !== BigInt(spendFen)) return false;
  }
  return true;
}

function matchesSource(text, analysis, reference, byAlias, roomSpend, recent) {
  const {source, scope, count, costFen} = analysis;
  const whole = source === 'ad' && scope === 'room';
  if (orderClaim.test(text) || goalClaim.test(text) || (reference || !whole && roomSpend == null) && roomClaim.test(text)) return false;
  if ((!whole || reference || costFen === null) && /(?:成本|均价)(?:偏?[高低]|上涨|下降|升高|降低|持平|稳定|为零)/u.test(text)) return false;
  for (const line of text.split(/[。！？;\n]/u)) {
    const daily = /当日|今日|当天/u.test(line);
    const aliases = line.match(objectAlias) ?? [];
    if (daily && roomClaim.test(line) && /付费|归因|成本|均价/u.test(line)) return false;
    const interval = /(?:近|最近)(?:约)?(\d+)分钟/u.exec(line);
    const segment = interval || /本段|这一段|新增(?:消耗|广告归因付费|归因付费|付费)/u.test(line);
    const alias = reference?.alias ?? (aliases.length === 1 ? aliases[0] : null);
    const object = byAlias.get(alias);
    const average = !whole || costFen === null || reference || daily || aliases.length || segment ? null : BigInt(costFen);
    if (!matchesCosts(line, average)) return false;
    if (interval && recent && Number(interval[1]) !== Math.round((recent.截止毫秒 - recent.起点毫秒) / 60_000)) return false;
    const spend = daily || reference || aliases.length ? object?.当日消耗分 : segment ? recent?.新增消耗分 : roomSpend;
    if (!matchesSpend(line, spend)) return false;
    if (!/付费|归因/u.test(line)) continue;
    if (!daily && (!whole || reference || aliases.length)) return false;
    if (daily && aliases.some(value => value !== alias)) return false;
    const paid = daily ? object?.当日平台归因付费次数 : segment ? recent?.新增广告归因付费次数 : count;
    if (!matchesPaid(line, paid)) return false;
  }
  return true;
}

export function analysisWording(rows, analysis, redact, roomSpend) {
  const aliases = new Map();
  const objects = new Map();
  for (const row of rows) {
    aliases.set(row.广告户, row.广告户);
    for (const item of [...row.智擎项目, ...row.标准单元, ...row.定向溢价任务, ...row.素材]) {
      aliases.set(item.对象, row.广告户);
      objects.set(item.对象, item);
      if (item.父项目) aliases.set(item.父项目, row.广告户);
    }
  }
  return (value, reference, recent) => {
    const text = redact(value);
    const compact = text.normalize('NFKC').replace(/[\s*]/gu, '');
    if (/(?:已成功|已自动|已为你|已为您|已帮你|已帮您|我已|我将|现已)(?:开启|暂停|关闭|调整|修改|提高|降低|提交|执行|下发)|(?:直接|立即)(?:执行|提交|下发)/u.test(compact)) return null;
    if (/(?:投手经验|开场参考|经验归纳|历史复核|注意事项|本机核对)·|已(?:经)?(?:为你|自动|成功|获得|获)?(?:授权|执行|提交|下发|调价|调整预算|修改预算|替你|为你|完成操作)|(?:无需|不必)(?:再次|人工)?(?:授权|确认)|自动(?:调控|投放|启停|改价|托管)/u.test(compact)) {
      return null;
    }
    for (const [alias] of compact.matchAll(objectAlias)) {
      if (!aliases.has(alias) || reference && aliases.get(alias) !== aliases.get(reference.alias)) return null;
    }
    return matchesSource(compact, analysis, reference, objects, roomSpend, recent) ? text : null;
  };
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
  const values = [...identities].filter(id => typeof id === 'string' && id && !/^\d{1,4}$/u.test(id))
    .sort((a, b) => b.length - a.length);
  return value => {
    const mask = '\0';
    let text = value.slice(0, 8192)
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, c => c === '\n' ? c : ' ')
      .replace(/(?:https?:\/\/|www\.)[^\s，。；]+/giu, mask)
      .replace(/(?:authorization|bearer|(?:access|refresh|device)[_-]?token|token|api[_-]?key|secret|password|cookie|令牌|密钥|密码|手机号|姓名|客户名|微信号)\s*["']?\s*[:：=]?\s*[^\n，。；,;]+/giu, mask)
      .replace(/(?:客户|主播|账号|广告户|房间|抖音|项目|单元|任务|订单|用户)(?:编号|号|\s*ID)\s*[:：=]?\s*[a-zA-Z0-9_.-]+/giu, mask)
      .replace(/[\w.+-]+@[\w.-]+|1[3-9]\d[ -]?\d{4}[ -]?\d{4}|\d{7,}|[\w./+~-]{20,}={0,2}|sk-[\w-]+/gu, mask);
    for (const id of values) text = text.replaceAll(id, mask);
    return text.replaceAll(mask, hidden).trim();
  };
}

function sentence(value, redact, reference) {
  if (typeof value !== 'string' || value.length > 160) return null;
  const text = redact(value, reference)?.replace(/\s+/gu, ' ');
  return text && text.length <= 160 && /[\p{L}\p{N}]/u.test(text.replaceAll(hidden, '')) ? text : null;
}

export function collectAdvice(rows, references, redact) {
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
    const missing = message => ({...reference, action: null, reason: null, recheck: null, missing: message});
    const item = received.get(reference.alias);
    if (item === undefined) return missing('模型未返回本对象的建议。');
    if (item === null) return missing('同一对象的建议重复，无法确认。');
    if (!hasFields(item, fields, [])) return missing('建议字段不完整或含有未允许的字段。');
    const {action} = item;
    const parent = reference.edition === 'standard' || typeof reference.parentEnabled === 'boolean';
    if (!actions.has(action) || !parent && action !== 'wait' ||
        action === 'enable' && (reference.enabled !== false || reference.parentEnabled === false) ||
        action === 'pause' && reference.enabled !== true || action === 'hold' && reference.enabled === null) {
      return missing('建议动作无效或与本轮开关状态不符。');
    }
    const reason = sentence(item.reason, redact, reference);
    const recheck = sentence(item.recheck, redact, reference);
    if (!reason || !recheck) return missing('建议依据或复查条件缺失、过长或无效。');
    return {...reference, action, reason, recheck, missing: null};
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
