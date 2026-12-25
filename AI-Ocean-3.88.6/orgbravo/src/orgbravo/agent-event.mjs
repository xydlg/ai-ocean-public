import {hasFields, isAccountId, isAccountList, maxAccounts} from './server-config.mjs';

const required = ['id', 'kind', 'roomId', 'accountIds', 'at', 'model', 'action', 'reason'];
const kinds = ['decision', 'experience', 'review'];
const actions = ['observe', 'hold', 'enable', 'pause', 'adjust', 'budget', 'bid', 'create'];
const sources = ['mcp', 'desktop'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const request = /^[a-zA-Z0-9._:-]{1,128}$/u;
const modelName = /^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff ._:/@+-]*$/u;
const reasonText = /^(?=\s*\S)[^\r\n\t\u2028\u2029]+$/u;
const link = /:\/\/|https?:|www\.|\b(?:mailto|javascript|data):|[\w-]+\.(?:com|cn|org|net|io|ai|me|cc|co|xyz|top|test|invalid|[a-z]{2,}(?=[/?#]))\b/iu;
const credential = /authorization|bearer|(?:api|private|access)[ _-]?key|secret|password|passwd|cookie|session[_-]?id|令牌|密钥|密码|口令|私钥/iu;
const token = /(?:access|refresh|device|auth|session)[ _-]?token|token(?:["']?\s*[:=：]|[ _-]+[a-z0-9])/iu;
const keyValue = /\b(?:sk-[\w-]+|gh[pousr]_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+|AKIA[A-Z0-9]{16})/iu;

const eventId = {type: 'string', pattern: uuid.source};
const businessId = {type: 'string', pattern: '^[1-9][0-9]{0,31}$'};
const integer = minimum => ({type: 'integer', minimum, maximum: Number.MAX_SAFE_INTEGER});
const measures = {targetCostFen: 1, targetOrders: 1, expectedSpendFen: 0, expectedOrders: 0};
const optional = [...Object.keys(measures), 'subjectId', 'requestId', 'referenceId', 'source'];

export const eventSchema = {
  type: 'object', additionalProperties: false, required: [...required],
  properties: {
    id: eventId,
    kind: {type: 'string', enum: [...kinds]},
    roomId: businessId,
    accountIds: {type: 'array', items: businessId, minItems: 1, maxItems: maxAccounts, uniqueItems: true,
      description: '本场所有广告户的完整户号。'},
    at: {...integer(1), description: '事件发生时间，Unix 时间戳，单位为毫秒。'},
    model: {type: 'string', pattern: modelName.source, minLength: 1, maxLength: 80, description: '模型名称，不含凭据或链接。'},
    action: {type: 'string', enum: [...actions]},
    reason: {type: 'string', pattern: reasonText.source, minLength: 1, maxLength: 500,
      description: '供复盘的简要判断依据，不含凭据、链接或控制字符。'},
    ...Object.fromEntries(Object.entries(measures).map(([name, minimum]) => [name, integer(minimum)])),
    subjectId: businessId,
    requestId: {type: 'string', pattern: request.source, minLength: 1, maxLength: 128},
    referenceId: eventId,
    source: {type: 'string', enum: [...sources], default: 'mcp'},
  },
};

function invalid(message) {
  throw Object.assign(new Error(message), {status: 400});
}

function validText(value, pattern, limit) {
  if (typeof value !== 'string' || value.length > limit * 2 || [...value].length > limit || !pattern.test(value)) return false;
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return false;
  const text = value.normalize('NFKC');
  return !link.test(text) && !credential.test(text) && !token.test(text) && !keyValue.test(text);
}

export function normalizeEvent(value) {
  if (!hasFields(value, required, optional) || Reflect.ownKeys(value).length !== Object.keys(value).length) {
    invalid('事件字段缺失或包含多余字段。');
  }
  const {id, kind, roomId, accountIds, at, model, action, reason} = value;
  const source = Object.hasOwn(value, 'source') ? value.source : 'mcp';
  if (typeof id !== 'string' || !uuid.test(id) || Object.hasOwn(value, 'referenceId') &&
      (typeof value.referenceId !== 'string' || !uuid.test(value.referenceId))) invalid('事件编号须为小写 UUID v4。');
  if (!kinds.includes(kind) || !actions.includes(action) || !sources.includes(source)) invalid('事件类型、动作或来源无效。');
  if (!isAccountId(roomId) || !isAccountList(accountIds) || !accountIds.length ||
      Object.hasOwn(value, 'subjectId') && !isAccountId(value.subjectId)) invalid('请核对房间号、广告户列表和对象编号。');
  if (!Number.isSafeInteger(at) || at <= 0) invalid('事件时间须为正整数毫秒。');
  if (!validText(model, modelName, 80)) invalid('模型名称须为 1 至 80 个字符，不能包含凭据或链接。');
  if (!validText(reason, reasonText, 500)) invalid('判断依据须为 1 至 500 个字符，不能包含凭据、链接或控制字符。');
  if (Object.hasOwn(value, 'requestId') && (typeof value.requestId !== 'string' || !request.test(value.requestId))) {
    invalid('业务请求编号格式无效。');
  }
  const event = {id, kind, roomId, accountIds: accountIds.toSorted(), at, model: model.trim(), action, reason: reason.trim()};
  for (const [field, minimum] of Object.entries(measures)) {
    if (!Object.hasOwn(value, field)) continue;
    const number = value[field];
    if (!Number.isSafeInteger(number) || number < minimum) invalid('目标须为正整数，预期值须为非负整数。');
    event[field] = number;
  }
  for (const field of ['subjectId', 'requestId', 'referenceId']) {
    if (Object.hasOwn(value, field)) event[field] = value[field];
  }
  event.source = source;
  return event;
}
