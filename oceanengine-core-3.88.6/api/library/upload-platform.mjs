import {randomUUID} from 'node:crypto';
import {videoSignature} from './video-signature.mjs';

const day = ms => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'}).format(ms);
const maxResponse = 2 * 1024 * 1024;

function check(condition) {
  if (!condition) throw new Error('无法核实素材回执');
}

async function request(url, token, options) {
  check(typeof token === 'string' && /^[!-~]+$/.test(token));
  const response = await fetch(url, {
    ...options, redirect: 'error',
    headers: {'Access-Token': token, Accept: 'application/json', ...options.headers},
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error('素材接口无可用回执');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= maxResponse);
    parts.push(chunk);
  }
  const raw = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(parts));
  const result = JSON.parse(raw, (_, value, ctx) =>
    typeof value === 'number' && !Number.isSafeInteger(value) ? ctx.source : value);
  check(result?.code === 0 && result.data && typeof result.data === 'object');
  return result.data;
}

function id(value) {
  check(typeof value === 'string' || Number.isSafeInteger(value));
  return String(value);
}

function scope(item, advertiserId) {
  check(item && typeof item === 'object' && !Array.isArray(item));
  check(item.advertiser_id == null || id(item.advertiser_id) === advertiserId);
}

function signatureMatches(item, md5) {
  const signature = videoSignature(item);
  return signature === null ? null : signature === md5;
}

function fields(item, advertiserId, md5) {
  scope(item, advertiserId);
  const material_id = id(item.material_id);
  const video_id = id(item.video_id ?? item.id ?? '');
  check(/^[1-9]\d{0,19}$/.test(material_id) && /^[a-zA-Z0-9_-]{0,256}$/.test(video_id));
  return {ids: {material_id, video_id}, matches: signatureMatches(item, md5)};
}

export async function lookupVideo(origin, token, {advertiserId, md5, createdAt}, beforePage) {
  const end = Math.min(Date.now(), createdAt + 86400000);
  const filtering = JSON.stringify({start_time: day(end - 7 * 86400000), end_time: day(end)});
  const seen = new Set();
  const signal = AbortSignal.timeout(60_000);
  let pages, count, match;
  for (let page = 1; page <= 100; page++) {
    await beforePage?.();
    const query = new URLSearchParams({advertiser_id: advertiserId, page, page_size: 100, filtering});
    const data = await request(origin + '/open_api/2/file/video/get/?' + query, token, {signal});
    scope(data, advertiserId);
    const rows = data.video_list ?? data.list;
    const info = data.page_info;
    const total = info?.total_page;
    check(Array.isArray(rows) && rows.length <= 100 && Number.isSafeInteger(total) && total >= 0 && total <= 100);
    check((info.page == null || info.page === page) && (pages == null || pages === total));
    check(total === 0 ? rows.length === 0 : total === 1 || rows.length > 0);
    check(info.total_number == null || (Number.isSafeInteger(info.total_number) &&
      (count == null || count === info.total_number)));
    count ??= info.total_number;
    pages = total;
    for (const row of rows) {
      const {ids, matches} = fields(row, advertiserId, md5);
      check(!seen.has(ids.material_id) && matches !== null);
      seen.add(ids.material_id);
      if (!matches) continue;
      check(!match);
      match = ids;
    }
    if (page >= total) {
      check(count == null || count === seen.size);
      return match;
    }
  }
  throw new Error('无法完整核对分页');
}

export async function sendVideo(origin, token, file, {advertiserId, md5, filename, contentType, size}, timeoutMs) {
  const boundary = '----' + randomUUID();
  const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const head = Buffer.from(part('advertiser_id', advertiserId) + part('upload_type', 'UPLOAD_BY_FILE') +
    part('video_signature', md5) + `--${boundary}\r\nContent-Disposition: form-data; name="video_file"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const signal = AbortSignal.timeout(timeoutMs);
  async function* multipart() {
    yield head;
    yield* file.createReadStream({start: 0, autoClose: false, signal});
    yield tail;
  }
  const data = await request(origin + '/open_api/2/file/video/ad/', token, {
    method: 'POST', signal, body: multipart(), duplex: 'half',
    headers: {'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': String(head.length + size + tail.length)},
  });
  scope(data, advertiserId);
  if (data.material != null) {
    scope(data.material, advertiserId);
    check(signatureMatches(data, md5) !== false);
    if (data.material_id != null && data.material.material_id != null) {
      check(id(data.material_id) === id(data.material.material_id));
    }
  }
  const result = fields({...data, ...data.material}, advertiserId, md5);
  check(result.matches === true);
  // 只有平台直接确认本次写入时才记录时间，查重命中无法推断上传时间。
  return {...result.ids, confirmed_at: new Date().toISOString()};
}
