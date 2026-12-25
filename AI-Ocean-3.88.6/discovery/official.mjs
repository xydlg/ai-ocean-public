import {createHash} from 'node:crypto';
import {get} from 'node:https';

const pageSize = 100, maxPages = 12;
const denied = new Set([401, 403, 40101, 40102, 40103, 40104, 40105, 40107, 40113, 40115, 40118, 40119]);

class Failure extends Error {
  constructor(reason, retrySeconds, category, code) {
    super();
    this.reply = {ok: false, reason, retrySeconds};
    if (category) this.reply.category = category;
    if (Number.isSafeInteger(code) && code > 0 && code <= 99_999_999) this.reply.code = code;
  }
}

function check(condition) {
  if (!condition) throw new Failure('malformed', 0);
}

export function checkCode(code, success, headers) {
  check(Number.isSafeInteger(code));
  if (code === success) return;
  const category = success === 200 ? 'http' : 'business';
  if (denied.has(code)) throw new Failure('revoked', 0, category, code);
  const timeout = category === 'http' && [408, 504].includes(code);
  const temporary = category === 'http' ? [500, 502, 503].includes(code) : [50000, 51010].includes(code);
  if (!temporary && !timeout && ![429, 40100, 40110, 40130].includes(code)) {
    throw new Failure('unavailable', 0, category, code);
  }
  const after = headers['retry-after'];
  const delay = value => {
    const seconds = /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
    return Number.isSafeInteger(Math.ceil(seconds)) ? Math.ceil(seconds) : 0;
  };
  const minimum = headers['x-ratelimit-dimension']?.toLowerCase() === 'developer_qpm' ? 300 : code === 40130 ? 60 : 3;
  throw new Failure(timeout ? 'timeout' : temporary ? 'temporary' : 'limited',
    Math.max(minimum, delay(after), delay(headers['x-ratelimit-retryin'])), category, code);
}

export function decodePage(bytes, headers, accountId, page) {
  let body;
  try {
    const json = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    body = JSON.parse(json, (key, value, context) =>
      key === 'advertiser_id' && typeof value === 'number' ? context.source : value);
  } catch { throw new Failure('malformed', 0); }
  checkCode(body?.code, 0, headers);
  const data = body.data, info = data?.page_info;
  const total = info?.total_number, pages = info?.total_page;
  check(data && (data.advertiser_id === undefined || data.advertiser_id === accountId));
  check(info?.page === page && info.page_size === pageSize && Number.isSafeInteger(total) &&
    total >= 0 && total <= maxPages * pageSize && (pages === Math.ceil(total / pageSize) || total === 0 && pages === 1) &&
    page <= Math.max(1, pages));
  const list = data.list ?? (total === 0 ? [] : null);
  check(Array.isArray(list) && list.length === Math.min(pageSize, total - (page - 1) * pageSize));
  const rows = [];
  for (const row of list) {
    check(typeof row?.auth_status === 'string' && row.auth_status.trim() &&
      (row.advertiser_id === undefined || row.advertiser_id === accountId));
    check(row.auth_status === 'AUTHRIZED');
    const {aweme_id: awemeId, aweme_name: name} = row;
    check(typeof awemeId === 'string' && /^.{1,128}$/u.test(awemeId) && !/[\s\p{C}]/u.test(awemeId));
    check(name == null || typeof name === 'string' && name.length <= 1024 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(name));
    rows.push({awemeId, name: name?.trim() || awemeId});
  }
  return {pages: Math.max(1, pages), total, rows};
}

async function readOfficial(token, accountId, page) {
  const url = new URL('https://api.oceanengine.com/open_api/2/tools/aweme_auth_list/');
  url.search = new URLSearchParams({advertiser_id: accountId, page, page_size: pageSize,
    filtering: JSON.stringify({auth_status:['AUTHRIZED']})});
  const signal = AbortSignal.timeout(15_000);
  const request = get(url, {agent: false, rejectUnauthorized: true, signal,
    headers: {'Access-Token': token, Accept: 'application/json'}});
  try {
    const response = await new Promise((resolve, reject) => request.once('response', resolve).on('error', reject));
    checkCode(response.statusCode, 200, response.headers);
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      check(size <= 2 * 1024 * 1024);
      chunks.push(chunk);
    }
    return decodePage(Buffer.concat(chunks, size), response.headers, accountId, page);
  } catch (error) {
    if (error instanceof Failure) {
      error.reply.category ??= 'response';
      throw error;
    }
    if (error.code === 'ETIMEDOUT' || signal.aborted && error.code === 'ABORT_ERR') throw new Failure('timeout', 0, 'transport');
    if (['ECONNRESET', 'EPIPE', 'EAI_AGAIN'].includes(error.code)) throw new Failure('temporary', 0, 'transport');
    throw new Failure('unavailable', 0, 'transport');
  } finally { request.destroy(); }
}

export function confirmPage(first, part, location, accountId, at) {
  if (part.tenant !== first.tenant || part.version !== first.version || part.generatedAtMs !== first.generatedAtMs ||
      part.expiresAtMs !== first.expiresAtMs || part.total !== first.total || part.page !== location ||
      part.pageSize !== pageSize || !(first.generatedAtMs <= at && at < first.expiresAtMs)) throw new Failure('changed', 0);
  if (!part.accounts.some(row => row.advertiserId === accountId)) throw new Failure('revoked', 0);
}

async function run(args) {
  const [tenant, mode, accountId, pageText, stamp, location, expectedAuthority, expectedVersion, expiry] = args;
  const page = Number(pageText);
  check(['orgalpha', 'orgbravo'].includes(tenant));
  check(mode === 'directory' && args.length === 2 || mode === 'read' && args.length === 9 && /^[1-9]\d?$/u.test(location) && Number(location) <= 41 &&
    /^[1-9]\d{0,19}$/u.test(accountId) && /^[1-9]\d?$/u.test(pageText) && page <= maxPages &&
    /^[1-9]\d{0,15}$/u.test(stamp) && Number.isSafeInteger(Number(stamp)));
  const core = process.cwd();
  if (!/^\/opt\/oceanengine-core\/enterprise-releases\/oe-query-[\w.-]+\/core$/u.test(core) || !process.getuid()) {
    throw new Failure('unavailable', 0);
  }
  const {readQueryGrant} = await import(core + '/api/query-grant.mjs');
  const {readDirectoryPage} = await import(core + '/api/directory/snapshot.mjs');
  const {default: applications} = await import(core + '/config/applications.json', {with: {type: 'json'}});
  const grant = () => readQueryGrant(tenant, applications[tenant].appId);
  const {token, version: grantVersion} = await grant();
  const root = '/var/lib/oe-directory-' + tenant;
  const lookup = (page, version) => readDirectoryPage(root, tenant, {page, pageSize, version}, grantVersion);
  const first = await lookup(1);
  const {version, generatedAtMs: generatedAt, expiresAtMs: expiresAt, total} = first;
  if (mode === 'read' && generatedAt !== Number(stamp)) throw new Failure('changed', 0);
  const accounts = [];
  check(total > 0 && total <= 4096);
  const from = mode === 'read' ? Number(location) : 1;
  const to = mode === 'read' ? from : Math.ceil(total / pageSize);
  for (let i = from; i <= to; i++) {
    const part = i === 1 ? first : await lookup(i, version);
    if (mode === 'read') confirmPage(first, part, from, accountId, Date.now());
    else for (const {advertiserId, name} of part.accounts) accounts.push({accountId: advertiserId, name});
  }
  if (mode === 'directory') check(accounts.length === total);
  async function revalidate() {
    if ((await grant()).version !== grantVersion || Date.now() >= expiresAt) throw new Failure('changed', 0);
  }
  await revalidate();
  const authority = createHash('sha256').update('discovery\0' + tenant + '\0' + grantVersion).digest('hex');
  const proof = {tenant, generatedAt, expiresAt, authority, directoryVersion: version};
  if (mode === 'directory') return {ok: true, ...proof, accounts};
  if (authority !== expectedAuthority || version !== expectedVersion || expiresAt !== Number(expiry)) {
    throw new Failure('changed', 0);
  }
  let result;
  try {
    result = await readOfficial(token, accountId, page);
  } catch (error) {
    if (!(error instanceof Failure) || !['temporary', 'limited', 'timeout'].includes(error.reply.reason)) throw error;
    result = error.reply;
  }
  try {
    const current = await lookup(from, version);
    await revalidate();
    confirmPage(first, current, from, accountId, Date.now());
  } catch (error) {
    const reason = error instanceof Failure ? error.reply.reason : error?.status === 409 ? 'changed' : 'unavailable';
    throw new Failure(reason, result.retrySeconds ?? 0, 'recheck', result.code);
  }
  return {ok: result.ok !== false, ...proof, accountId, page, ...result};
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2)).catch(error => error instanceof Failure ? error.reply :
    {ok: false, reason: error?.status === 409 ? 'changed' : 'unavailable', retrySeconds: 0});
  process.stdout.write(JSON.stringify(result) + '\n');
}
