import {permittedBusinessText} from '../dashboard/business-privacy.mjs';

const credential = /(?:cookie|authorization|bearer|password|secret|token|api[_ -]?key|csrf)["']?\s*(?:[:=]|\s+\S{8})|-----BEGIN .*KEY-----/iu;
export const textOk = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value.trim().length > 0 && value.isWellFormed() && !credential.test(value.normalize('NFKC')) && permittedBusinessText(value);
const privateDetail = /(?:https?|file):\/\/|\/(?:Users|home|private|var|tmp)\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\bbearer\s+\S+|(?:order[_ -]?id|trade[_ -]?no|订单(?:号|编号)|身份证号|手机号)["']?\s*[:=：]|[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/iu;
export const businessText = (value, limit) => textOk(value, limit) && !privateDetail.test(value.normalize('NFKC'));
const identifier = value => businessText(value, 256) && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const amount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const sources = new Set(['manual', 'automatic']);
const actions = new Set(['enable', 'pause', 'create_closed']);
const statuses = new Set(['verified', 'unchanged', 'skipped', 'failed', 'pending', 'uncertain', 'awaiting_readback']);

function cardView(card, sessionId) {
  if (!identifier(card?.id) || !positive(card.version) || !businessText(card.text, 6000) || card.sourceSessionId === sessionId ||
      card.active !== undefined && card.active !== true) return null;
  return {id: card.id, version: card.version, text: card.text, source: sources.has(card.source) ? card.source : null,
    ...(card.source === 'automatic' && identifier(card.sourceCaseId) && identifier(card.sourceSessionId) && {
      sourceCaseId: card.sourceCaseId, sourceSessionId: card.sourceSessionId,
      ...(positive(card.sourceObservation) && {sourceObservation: card.sourceObservation})})};
}

function evidenceView(evidence) {
  const asOf = amount(evidence?.asOf), spendFen = amount(evidence?.spendFen), orders = amount(evidence?.orders);
  return {asOf, spendFen, orders, scope: 'anchor_live_session', from: amount(evidence?.from),
    controlledSpendFen: amount(evidence?.controlledSpendFen), otherSpendFen: amount(evidence?.otherSpendFen),
    orderScanAsOf: amount(evidence?.orderScanAsOf),
    ...(['provisional','lag_elapsed','pending','unknown'].includes(evidence?.orderMaturity) && {orderMaturity: evidence.orderMaturity}),
    complete: evidence?.complete === true && [asOf, spendFen, orders].every(v => v !== null),
    note: businessText(evidence?.note, 500) ? evidence.note : '主播整场消耗与企业乙实单观察'};
}

function caseView(row, sessionId) {
  const review = row?.review;
  if (!identifier(row?.id) || !identifier(row.sessionId) || row.sessionId === sessionId ||
      !businessText(row.summary, 6000) || review?.status !== 'observed' ||
      !Number.isSafeInteger(review.deltaSpendFen) || !Number.isSafeInteger(review.deltaOrders)) return null;
  const planned = [];
  for (const item of Array.isArray(row.actions) ? row.actions : []) {
    if (!['standard', 'marketing'].includes(item?.edition) || !actions.has(item.action)) continue;
    const status = item.outcome?.status ?? item.status;
    planned.push({edition: item.edition, action: item.action, ...(statuses.has(status) && {status}),
      ...(item.edition === 'marketing' && status === 'skipped' && {note: '父项目与单元的分层提交情况须查原回执。'})});
    if (planned.length === 20) break;
  }
  let forecast;
  try { forecast = readForecast(row.forecast, 'orderRange'); } catch { /* Prior records can predate forecast validation. */ }
  return {id: row.id, sessionId: row.sessionId, at: amount(row.at), summary: row.summary, actions: planned,
    ...(amount(row.actionCount) !== null && row.actionCount >= planned.length && {actionCount: row.actionCount}),
    ...(forecast && {forecast}),
    evidence: evidenceView(row.evidence), review: {status: 'observed', deltaSpendFen: review.deltaSpendFen,
      deltaOrders: review.deltaOrders, ...(review.overlap === true && {overlap: true}), note: '同一主播场次的观察差额，不能单独归因于此动作。'}};
}

// Keep whole card versions intact so a reference always denotes exactly the text sent.
function projectRows(rows, project, byteLimit) {
  const result = [], seen = new Set();
  let bytes = 0;
  for (const row of rows) {
    const item = project(row);
    if (!item || seen.has(item.id)) continue;
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > byteLimit) continue;
    result.push(item);
    seen.add(item.id);
    bytes += size;
    if (result.length === 12) break;
  }
  return result;
}

export function managedRoundContext(context, evidence, sessionId) {
  if (!Array.isArray(context?.cards) || !Array.isArray(context.cases)) throw new Error('本轮经验与案例读取不完整');
  return {cards: projectRows(context.cards, card => cardView(card, sessionId), 24_000),
    cases: projectRows(context.cases, row => caseView(row, sessionId), 24_000), evidence: evidenceView(evidence)};
}

export function usedExperiences(result, cards) {
  if (!Object.hasOwn(result, 'usedExperiences')) return [];
  const refs = result.usedExperiences;
  const invalid = () => new Error('模型经验引用须匹配本轮已发送的卡号和版本，且不得重复');
  if (!Array.isArray(refs) || refs.length > cards.length) throw invalid();
  const versions = new Map(cards.map(card => [card.id, card.version])), seen = new Set();
  return refs.map(ref => {
    if (!ref || typeof ref !== 'object' || Object.keys(ref).length !== 2 || !Object.hasOwn(ref, 'id') ||
        !Object.hasOwn(ref, 'version') || !positive(ref.version) || versions.get(ref.id) !== ref.version || seen.has(ref.id)) throw invalid();
    seen.add(ref.id);
    return {id: ref.id, version: ref.version};
  });
}

const fieldsOnly = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Object.keys(value).every(key => fields.includes(key));

// The shared model serializer suppresses object-valued "orders" (raw order data).
// Expose only the validated historical bounds under "orderRange" in the model view.
function readForecast(raw, orderRangeKey) {
  if (raw === undefined || raw === null) return null;
  const invalid = () => new Error('模型预测需使用同一展望时长、有效消耗与实单区间及业务复查条件');
  if (!fieldsOnly(raw, ['horizonMinutes', 'hold', 'proposed', 'reviewWhen'])) throw invalid();
  const {horizonMinutes, reviewWhen} = raw;
  if (!positive(horizonMinutes) || !businessText(reviewWhen, 1000)) throw invalid();
  const forecast = {horizonMinutes, reviewWhen: reviewWhen.trim()};
  for (const scenario of ['hold', 'proposed']) {
    const branch = raw[scenario];
    if (branch == null) {
      forecast[scenario] = null;
      continue;
    }
    if (!fieldsOnly(branch, ['spendFen', 'orders'])) throw invalid();
    const ranges = {};
    for (const metric of ['spendFen', 'orders']) {
      const range = branch[metric];
      const field = metric === 'orders' ? orderRangeKey : metric;
      if (range == null) {
        ranges[field] = null;
        continue;
      }
      if (!Array.isArray(range) || range.length !== 2 ||
          amount(range[0]) === null || amount(range[1]) === null || range[0] > range[1]) throw invalid();
      ranges[field] = [range[0], range[1]];
    }
    forecast[scenario] = ranges;
  }
  return forecast;
}

export function managedForecast(result) {
  return readForecast(result.forecast, 'orders');
}
