import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {captureDayDetail, linkedAccount} from './client-analysis-detail.mjs';
import {inspectManaged, intervalMs} from './managed-policy.mjs';
import {handle, label} from './client-validation.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './client-validation.mjs';

const fields = ['roomId', 'accountId', 'edition'];
const ref = ['templateId', 'fingerprint'];
const terms = [...ref, 'budgetFen', 'bidFen', 'awemeId'];
const receiptFields = ['ok', ...fields, ...terms, 'requestId', 'createdAt', 'sentAt', 'observedAt',
  'state', 'projectId', 'promotionId', 'enabled', 'message'];
const operations = new Map([
  ['list', []], ['preview', [...ref, 'model', 'targetCostFen', 'targetOrders']],
  ['start', ['requestId', 'confirm']], ['status', ['requestId']], ['review', ['requestId']], ['stop', ['requestId']],
]);
const positive = value => Number.isSafeInteger(value) && value > 0;
export const timestamp = value => positive(value) && value <= 8_640_000_000_000_000;
export const validTemplateRef = ({templateId, fingerprint}) => typeof templateId === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(templateId)
  && typeof fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(fingerprint);
const validTerms = row => validTemplateRef(row) && positive(row.budgetFen) && (row.bidFen === null || positive(row.bidFen)) && !!handle(row.awemeId);
const invalid = () => clientError(502, '中心未能核实原模板、广告户或创建回执，请按原请求复核。');
const changed = () => clientError(409, '本场直播、授权、消耗或归因付费证据已变化，请刷新后重新预览。');
export const scopeOf = ({roomId, accountId, edition}) => ({roomId, accountId, edition});
export const sameScope = (a, b) => fields.every(key => a[key] === b[key]);

export function creationRequest(body) {
  const extra = operations.get(body?.action);
  if (!extra || !hasFields(body, ['action', ...fields, ...extra], []) || !isAccountId(body.accountId)
      || !isAccountId(body.roomId) || !['standard', 'marketing'].includes(body.edition)
      || extra.includes('requestId') && !isAccountId(body.requestId) || body.action === 'start' && body.confirm !== true) {
    throw clientError(400, '请核对本场房间号、广告户、版本、请求号和单次创建确认。');
  }
  if (body.action === 'preview') {
    const {model, targetCostFen, targetOrders} = body;
    if (!validTemplateRef(body) || typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(model)
        || !positive(targetCostFen) || !positive(targetOrders) || !positive(targetCostFen * targetOrders)) {
      throw clientError(400, '请核对模板修订、模型、目标归因付费成本分和目标付费次数。');
    }
  }
  return {...body};
}

export function creationRoom(view, {roomId, accountId}, at, needsControl) {
  const {health, asOf} = view;
  if (view.company !== 'orgalpha' || view.version !== '2.0' || view.demo || !isAccountList(view.controlAccountIds)
      || needsControl && !view.controlAccountIds.includes(accountId) || !Array.isArray(view.rooms) || !Array.isArray(view.accounts)) {
    throw clientError(403, '所选企业甲广告户未获授权，仅可查看已开放的数据。');
  }
  const [room, other] = view.rooms.filter(row => row?.roomId === roomId);
  const accounts = view.accounts.filter(row => row?.accountId === accountId);
  if (health?.directoryReady !== true || !timestamp(asOf) || asOf > at || at - asOf >= 300_000
      || !timestamp(health.directoryAt) || health.directoryAt > asOf || at - health.directoryAt >= 300_000
      || !room || other || !isAccountId(room.anchorId) || !handle(room.awemeId) || !isAccountList(room.accountIds)
      || !room.accountIds.includes(accountId) || accounts.length !== 1 || !timestamp(room.startedAt) || room.startedAt > asOf
      || room.company !== undefined && room.company !== 'orgalpha' || !linkedAccount(accounts[0], room.awemeId)) {
    throw changed();
  }
  return room;
}

export function writableCreationRoom(view, input, at) {
  if (view.health?.managedOnly === true) throw clientError(403, '当前设备仅限按场托管，不可新建广告。');
  return creationRoom(view, input, at, true);
}

export function inspectCreation(view, grant, at, previous) {
  const room = writableCreationRoom(view, grant, at);
  const {accountId, edition, budgetFen, bidFen} = grant;
  const account = view.accounts.find(row => row.accountId === accountId);
  const {baseline, input, totals} = inspectManaged(view, {...grant, targets: []}, at, previous?.baseline);
  const basis = baseline.basis;
  if (room.awemeId !== grant.awemeId || !basis || !positive(basis.count) || !baseline.canIncrease || basis.source !== 'ad' || basis.scope !== 'room'
      || view.health.collectorError || account.detailOmitted || account.detailPartial || account.detail?.partial !== false
      || account.detail.company !== undefined && account.detail.company !== 'orgalpha'
      || account.detail.accountId !== undefined && account.detail.accountId !== accountId
      || baseline.detailAt > view.asOf || at - view.asOf >= intervalMs
      || [...baseline.dailyReports.values()].some(row => row.costAt > view.asOf || row.detailAt > view.asOf)) {
    throw clientError(409, '请先核实本场在播状态、同一时段的企业甲归因付费与消耗，以及本户广告明细。');
  }
  const detail = captureDayDetail([account], room.awemeId, stamp => stamp === baseline.detailAt);
  if (detail.incomplete) throw changed();
  const ads = detail.rows.map(({智擎项目, 标准单元}) => ({智擎项目, 标准单元}));
  const evidence = {totals, ads, references: detail.references, truncated: detail.truncated};
  if (previous && (baseline.identity !== previous.baseline.identity
      || ['asOf', 'directoryAt', 'detailAt', 'paidAt', 'observedAt', 'spendAt'].some(key => baseline[key] < previous.baseline[key])
      || previous.evidence && !isDeepStrictEqual(evidence, previous.evidence))) throw changed();
  const data = JSON.parse(input);
  delete data.当日授权对象;
  return {baseline, evidence, input: JSON.stringify({...data, 本户当日广告: ads, 明细已截断: detail.truncated,
    已授权模板: [{序号: 1, 版本: edition === 'standard' ? '智擎版' : '标准版', 日预算分: budgetFen,
      出价分: bidFen, 自动出价: bidFen === null, 发布时开启: false}]})};
}

export const creationInstructions = '根据本场企业甲归因付费、消耗、目标归因付费成本和目标付费次数，判断是否有必要用唯一已授权模板备一份关闭广告。'
  + '本场归因付费与消耗覆盖全部关联户，不得归因到单个户或广告。成本只用核算截止时刻配对的核算消耗与归因付费次数。'
  + '本户广告为北京时间当日累计，不得用单户日报替代本场核算。金额单位为分。新广告保持关闭，不会立即产生投放。'
  + '证据不足或无需备单时维持。不可改变模板、预算、出价、数量、开关或其他字段。'
  + '仅返回 JSON 对象，唯一字段 text 为 JSON 字符串。维持返回 ' + JSON.stringify({text: '{"action":"hold"}'})
  + '，按唯一授权模板创建一次关闭广告返回 ' + JSON.stringify({text: '{"action":"create","index":1}'}) + '。';

export function creationDecision(result) {
  const rejected = () => clientError(409, '模型判断超出单次创建授权，本次未提交。');
  if (!hasFields(result, ['text'], []) || typeof result.text !== 'string' || result.text.length > 256) throw rejected();
  let choice;
  try { choice = parseServerJson(Buffer.from(result.text)); }
  catch { throw rejected(); }
  if (hasFields(choice, ['action'], []) && choice.action === 'hold') return 'hold';
  if (hasFields(choice, ['action', 'index'], []) && choice.action === 'create' && choice.index === 1) return 'create';
  throw rejected();
}

export const pendingMessage = '本次创建结果尚未核实，请仅按原请求复核，避免重复创建。';
const unsafe = '高风险，独立回读发现新广告开启，请立即按新 ID 人工核查并暂停，勿重复提交。';

export function creationReceipt(row, expected, at) {
  if (!hasFields(row, receiptFields, []) || row.ok !== true || !sameScope(row, expected) || !isAccountId(row.requestId)
      || !validTerms(row) || ['requestId', ...terms].some(key => Object.hasOwn(expected, key) && row[key] !== expected[key])
      || !timestamp(row.createdAt) || row.createdAt > at || !['verified', 'projectOnly', 'pending', 'failed'].includes(row.state)
      || typeof row.message !== 'string' || row.message.length > 512) throw invalid();
  const {sentAt, observedAt, enabled, projectId, promotionId, state} = row;
  if (sentAt !== null && (!timestamp(sentAt) || sentAt < row.createdAt || sentAt > at)
      || observedAt !== null && (!timestamp(observedAt) || sentAt === null || observedAt < sentAt || observedAt > at)
      || projectId !== null && !isAccountId(projectId)
      || promotionId !== null && (row.edition !== 'marketing' || !isAccountId(promotionId) || !projectId || promotionId === projectId)
      || sentAt === null && projectId !== null
      || state === 'failed' && (enabled !== null || projectId !== null || (sentAt === null) !== (observedAt === null))
      || enabled === true && (state !== 'pending' || !observedAt || !projectId)
      || state === 'pending' && enabled !== true && (enabled !== null || observedAt !== null)
      || state === 'projectOnly' && (row.edition !== 'marketing' || enabled !== false || !observedAt || !projectId || promotionId !== null)
      || state === 'verified' && (enabled !== false || !observedAt || !projectId || row.edition === 'marketing' && !promotionId)) {
    throw invalid();
  }
  return {...row, message: enabled === true ? unsafe : state === 'verified' ? '已按新 ID 独立回读，确认广告关闭。'
    : state === 'projectOnly' ? '仅创建了关闭的父项目，已独立核实项目下无单元，单元未提交，原请求已结案。'
    : state === 'failed' && sentAt !== null ? '中心确认本次创建失败，未生成新项目，原授权已失效。'
    : state === 'failed' ? '中心确认本次未提交创建。' : pendingMessage};
}

export function creationDirectory(result, expected, at) {
  if (!hasFields(result, ['ok', 'templates', 'rows'], []) || result.ok !== true || !Array.isArray(result.templates)
      || !Array.isArray(result.rows) || result.templates.length > 100 || result.rows.length > 100) throw invalid();
  const templates = result.templates.map(row => {
    if (!hasFields(row, [...terms, 'name', 'expiresAt'], []) || !validTerms(row) || row.awemeId !== expected.awemeId
        || !label(row.name) || row.name.length > 128 || label(row.name) !== row.name || !timestamp(row.expiresAt)) throw invalid();
    return {...row};
  });
  const rows = result.rows.map(row => creationReceipt(row, expected, at));
  if (new Set(templates.map(row => row.templateId)).size !== templates.length
      || new Set(rows.map(row => row.requestId)).size !== rows.length) throw invalid();
  return {rows, templates: templates.filter(row => row.expiresAt > at)};
}
