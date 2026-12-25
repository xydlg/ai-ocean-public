import { createPublicKey, verify } from 'node:crypto';

export const issuer = 'https://auth.openai.com';
export const resource = 'https://api.openai.com/v1';
export const shareScope = 'chatgpt.tokens.use.direct';
export const oauthScopes = 'openid profile email offline_access resource.invoke ' + shareScope;

export async function boundedText(response, limit) {
  const chunks = [];
  let count = 0;
  for await (const chunk of response.body ?? []) {
    count += chunk.byteLength;
    if (count > limit) {
      const unit = limit % (1024 * 1024) === 0 ? (limit / (1024 * 1024)) + ' MiB' : (limit / 1024) + ' KiB';
      throw Object.assign(new Error('OpenAI 返回的数据超过大小限制（' + unit + '）'),{code:'RESPONSE_TOO_LARGE'});
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const timeoutNetworkCodes = new Set(['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT']);
const transientNetworkCodes = new Set(['ECONNRESET','EPIPE','EAI_AGAIN','ENETDOWN','ENETUNREACH',
  'EHOSTUNREACH','UND_ERR_SOCKET',...timeoutNetworkCodes]);

export function normalizeAnalysisError(error, signal) {
  const aborted = error?.name === 'AbortError';
  const deadlineExpired = signal.reason?.name === 'TimeoutError';
  if (error?.status || ((signal.aborted || aborted) && !deadlineExpired)) return error;

  const code = error?.cause?.code ?? error?.code;
  const connectionFailed = transientNetworkCodes.has(code);
  if (error?.name === 'TimeoutError' || timeoutNetworkCodes.has(code) || (deadlineExpired && (aborted || connectionFailed))) {
    return new Error('ChatGPT 分析请求超时，本轮分析未完成');
  }
  if (connectionFailed) return new Error('ChatGPT 网络连接中断，本轮分析未完成');
  return error;
}

export async function requestJson(send, url, options = {}, maxBytes = 512 * 1024, timeoutMs = 15_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout,options.signal]) : timeout;
  let body;
  try {
    const response = await send(url, { ...options, signal, redirect: 'error' });
    if (!response.ok) {
      const error = Object.assign(new Error('OpenAI 请求失败（HTTP ' + response.status + '）'),{status:response.status});
      // Never include upstream messages, credentials, or request content in logs/UI.
      try {
        const detail = JSON.parse(await boundedText(response, 32_768)).error;
        if (detail === 'invalid_grant' || detail?.code === 'invalid_grant') error.oauth = 'invalid_grant';
      } catch { /* HTTP status still describes the failure. */ }
      throw error;
    }
    body = await boundedText(response,maxBytes);
  } catch (error) {
    if (error.status || error.code === 'RESPONSE_TOO_LARGE') throw error;
    if (options.signal?.aborted) throw new Error('OpenAI 请求已取消');
    if (timeout.aborted || error.name === 'TimeoutError') {
      throw Object.assign(new Error('请求 OpenAI 超时，请稍后重试'),{status:504,retryableTransport:true});
    }
    if (signal.aborted || error.name === 'AbortError') throw new Error('OpenAI 请求已取消');
    const code = error.cause?.code ?? error.code;
    const retryableTransport = code ? transientNetworkCodes.has(code) : error instanceof TypeError;
    throw Object.assign(new Error('无法完成与 OpenAI 的网络连接，请检查网络后重试'),{status:502,retryableTransport});
  }
  try { return JSON.parse(body); } catch { throw new Error('OpenAI 返回了无效的 JSON 数据'); }
}

export async function verifyIdentity(token, { client, nonce, subject, now, send }) {
  const reject = () => { throw new Error('ChatGPT 身份令牌校验失败'); };
  if (typeof token !== 'string' || token.length > 32768) reject();
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(item => /^[A-Za-z0-9_-]+$/.test(item))) reject();
  let header, claims;
  try {
    [header, claims] = parts.slice(0, 2).map(item => JSON.parse(Buffer.from(item, 'base64url').toString()));
  } catch { reject(); }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit) reject();
  const keyset = await requestJson(send, issuer + '/.well-known/jwks.json');
  const keys = keyset.keys?.filter(key => key.kid === header.kid && key.kty === 'RSA'
    && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig')
    && (!key.key_ops || key.key_ops.includes('verify')));
  if (keys?.length !== 1) reject();
  let valid;
  try {
    valid = verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
      createPublicKey({ key: keys[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  } catch { reject(); }
  const seconds = Math.floor(now() / 1000);
  const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (!valid || claims?.iss !== issuer || !audience.includes(client)
      || (audience.length > 1 || claims.azp !== undefined) && claims.azp !== client
      || !Number.isSafeInteger(claims.exp) || claims.exp <= seconds
      || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds + 60))
      || typeof claims.sub !== 'string' || !claims.sub || (subject && claims.sub !== subject)
      || (nonce !== undefined && claims.nonce !== nonce)) reject();
  return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : '' };
}

const inferenceErrors = new Map([
  ['subscription_sharing_usage_limit_exceeded',429], ['subscription_sharing_user_not_eligible',403],
  ['subscription_sharing_usage_unavailable',503], ['chatpass_v2_scope_not_authorized',403],
  ['chatpass_v2_invalid_authorization_context',403]
]);

function analysisJson(json) {
  const value = JSON.parse(json);
  const containers = [];
  const tokens = /("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/gu;
  for (const [token, key] of json.matchAll(tokens)) {
    if (key !== undefined) {
      const keys = containers.at(-1);
      const name = JSON.parse(key);
      if (keys.has(name)) throw new Error('JSON 字段重复');
      keys.add(name);
    } else if (token === '{' || token === '[') {
      if (containers.length >= 64) throw new Error('JSON 嵌套层数超出上限');
      containers.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      containers.pop();
    }
  }
  return value;
}

const unfinished = 'ChatGPT 未完成本轮分析';
const invalidOutput = () => new Error('分析结果格式异常');
const validIndex = value => Number.isSafeInteger(value) && value >= 0;

function matchId(previous, value) {
  if (value === undefined) return previous;
  if (typeof value !== 'string' || !value.trim() || previous !== undefined && previous !== value) throw invalidOutput();
  return value;
}

function outputText(part) {
  if (part?.type === 'refusal') throw new Error(unfinished);
  if (part?.type !== 'output_text' || typeof part.text !== 'string') throw invalidOutput();
  return part.text;
}

function analysisOutput() {
  const parts = [], otherItems = new Set();
  let itemId, outputIndex, itemAdded = false, itemDone = false, length = 0;

  function bind(index, id) {
    if (index !== undefined && (!validIndex(index) || outputIndex !== undefined && outputIndex !== index)) throw invalidOutput();
    outputIndex ??= index;
    itemId = matchId(itemId, id);
    if (otherItems.has(itemId) || otherItems.has(outputIndex)) throw invalidOutput();
  }

  // 同一段的增量只拼接一次。后续各层完成事件都必须逐字相符。
  function append(part, value) {
    if (typeof value !== 'string') throw invalidOutput();
    length += value.length;
    if (length > 256 * 1024) throw new Error('分析结果超过大小限制');
    part.text = (part.text ?? '') + value;
  }

  function confirm(part, text) {
    if (part.text === undefined) append(part, text);
    else if (part.text !== text) throw invalidOutput();
  }

  function content(event) {
    const {type, content_index: index = 0} = event;
    bind(event.output_index, event.item_id);
    if (itemDone || !validIndex(index) || index > parts.length || index < parts.length - 1) throw invalidOutput();
    const part = parts[index] ??= {};
    if (part.done || part.textDone && type !== 'response.content_part.done') throw invalidOutput();
    if (type === 'response.content_part.added') {
      if (part.added || part.text !== undefined || outputText(event.part) !== '') throw invalidOutput();
      part.added = true;
    } else if (type === 'response.output_text.delta') {
      append(part, event.delta);
      part.delta = true;
    } else if (type === 'response.output_text.done') {
      confirm(part, event.text);
      part.textDone = true;
    } else {
      confirm(part, outputText(event.part));
      part.done = true;
    }
  }

  function item(value, index, id, stage) {
    if (typeof value?.type !== 'string' || index !== undefined && !validIndex(index)) throw invalidOutput();
    if (value.type === 'refusal' || ['failed', 'incomplete', 'cancelled'].includes(value.status)) throw new Error(unfinished);
    id = matchId(id, value.id);
    if (value.type !== 'message') {
      if (index !== undefined) otherItems.add(index);
      if (id !== undefined) otherItems.add(id);
      if (otherItems.has(itemId) || otherItems.has(outputIndex)) throw invalidOutput();
      return;
    }
    bind(index, id);
    if (value.role !== undefined && value.role !== 'assistant') throw invalidOutput();
    if (stage === 'added') {
      if (itemAdded || itemDone || parts.length || value.content !== undefined &&
          (!Array.isArray(value.content) || value.content.length)) throw invalidOutput();
      itemAdded = true;
      return;
    }
    if (value.status !== undefined && value.status !== 'completed') throw new Error(unfinished);
    if (stage === 'done' && itemDone || !Array.isArray(value.content) || !value.content.length) throw invalidOutput();
    const texts = value.content.map(outputText);
    if (parts.length && parts.length !== texts.length) throw invalidOutput();
    texts.forEach((text, i) => confirm(parts[i] ??= {}, text));
    itemDone = true;
  }

  function finish(response) {
    const items = response?.output;
    if (items !== undefined && !Array.isArray(items)) throw invalidOutput();
    if (items?.length) {
      if (items.filter(value => value?.type === 'message').length !== 1) throw invalidOutput();
      items.forEach((value, i) => item(value, i, undefined, 'completed'));
    }
    // done 事件只核对正文，不能单独补出未收到的增量或最终输出。
    if ((!items?.length || parts.some(part => part.delta)) && !parts.every(part => part.delta)) throw invalidOutput();
    const text = parts.map(part => part.text).join('');
    if (response?.output_text !== undefined && response.output_text !== text) throw invalidOutput();
    return text;
  }
  return {content, item, finish};
}

export async function readAnalysis(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('ChatGPT 分析请求失败（HTTP ' + response.status + '）'), {status: response.status});
  }
  const contentType = response.headers.get('content-type');
  const missingContentType = contentType === null;
  const invalidFormat = 'ChatGPT 返回了无法识别的响应格式';
  if (!response.body || (!missingContentType && !/^text\/event-stream(?:\s*;|$)/i.test(contentType))) {
    await response.body?.cancel();
    throw new Error(invalidFormat);
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const resultText = analysisOutput();
  let pending = '', bytes = 0, splitCRLF = false;
  let output, responseId, sequence = -1, started = false, ended = false;
  function event(block) {
    const lines = block.split('\n');
    // With no MIME header, verify the SSE framing and the matching Responses event name.
    if (missingContentType && lines.some(line => line && !/^(?::|(?:event|data|id|retry):)/.test(line))) {
      throw new Error(invalidFormat);
    }
    const data = lines.filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    if (ended) throw invalidOutput();
    if (data === '[DONE]') {
      ended = true;
      return;
    }
    let message;
    try { message = analysisJson(data); } catch { throw new SyntaxError('ChatGPT 返回了无效的 JSON 事件'); }
    const name = lines.findLast(line => line.startsWith('event:'))?.slice(6).replace(/^ /, '');
    if (typeof message?.type !== 'string' || name !== undefined && name !== message.type ||
        missingContentType && !name?.startsWith('response.') && name !== 'error') throw new Error(invalidFormat);
    const { type } = message;
    if (['error','response.error','response.failed','response.incomplete','response.cancelled',
      'response.refusal.delta','response.refusal.done'].includes(type) || message.error != null ||
        message.response?.error != null || message.response?.incomplete_details != null) {
      const code = message.response?.error?.code ?? message.error?.code ?? message.code;
      const status = inferenceErrors.get(code);
      throw Object.assign(new Error(unfinished), status ? {status, oauth:code} : {});
    }
    if (output !== undefined || type === 'response.created' && started) throw invalidOutput();
    started ||= type.startsWith('response.');
    if (['failed','incomplete','cancelled'].includes(message.status) ||
        type !== 'response.completed' && ['failed','incomplete','cancelled'].includes(message.response?.status)) {
      throw new Error(unfinished);
    }
    responseId = matchId(matchId(responseId, message.response_id), message.response?.id);
    if (message.sequence_number !== undefined) {
      if (!validIndex(message.sequence_number) || message.sequence_number <= sequence) throw invalidOutput();
      sequence = message.sequence_number;
    }
    if (['response.output_text.delta','response.output_text.done','response.content_part.added','response.content_part.done'].includes(type)) {
      resultText.content(message);
    } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      resultText.item(message.item, message.output_index, message.item_id, type === 'response.output_item.added' ? 'added' : 'done');
    } else if (type === 'response.completed') {
      const completedResponse = message.response;
      const status = completedResponse?.status;
      if ((missingContentType || status !== undefined) && status !== 'completed') throw new Error('分析未完成');
      const items = completedResponse?.output;
      if (missingContentType && (completedResponse.object !== 'response' || !Array.isArray(items))) {
        throw new Error(invalidFormat);
      }
      if (message.output !== undefined || message.output_text !== undefined || message.status !== undefined ||
          completedResponse !== undefined && (!completedResponse || typeof completedResponse !== 'object' ||
          Array.isArray(completedResponse) || completedResponse.object !== undefined &&
          completedResponse.object !== 'response')) throw invalidOutput();
      output = resultText.finish(completedResponse);
    }
  }
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 4 * 1024 * 1024) throw new Error('分析响应超过大小限制');
    const text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    const start = splitCRLF && text.startsWith('\n') ? 1 : 0;
    splitCRLF = text.endsWith('\r');
    pending += text.slice(start).replace(/\r\n?/gu, '\n');
    const blocks = pending.split('\n\n');
    pending = blocks.pop();
    for (const block of blocks) event(block);
  }
  pending += decoder.decode();
  if (pending.trim()) event(pending);
  if (output === undefined) throw new Error('ChatGPT 分析中断，未收到完成事件');
  let result;
  try { result = analysisJson(output); } catch { throw new Error('ChatGPT 未返回有效的 JSON 分析结果'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('分析结果应为 JSON 对象');
  return result;
}
