import {createHash, randomUUID} from 'node:crypto';
import {open, statfs, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createOceanEngineClient} from '../ai/oceanengine-api.mjs';
import {verifySelectedAccounts} from '../control-accounts.mjs';
import {openReceipts} from './upload-receipts.mjs';
import {lookupVideo, sendVideo} from './upload-platform.mjs';

const prefix = '/internal/v2/orgalpha/material';
const requestIdPattern = /^[a-zA-Z0-9_-]{1,96}$/;
const idPattern = /^[1-9]\d{0,19}$/;
const types = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v', 'application/octet-stream']);
const maxBytes = 10 * 1024 ** 3;
const platform = 'https://api.oceanengine.com';

function requireValue(condition, status) {
  if (!condition) throw Object.assign(new Error('上传请求未通过校验'), {status});
}

function header(req, name) {
  const values = req.headersDistinct[name];
  requireValue(values?.length === 1, 400);
  return values[0];
}

function metadata(req) {
  const requestId = header(req, 'x-request-id');
  const jobId = header(req, 'x-job-id');
  const advertiserId = header(req, 'x-advertiser-id');
  const md5 = header(req, 'x-file-md5').toLowerCase();
  const length = header(req, 'content-length');
  const contentType = header(req, 'content-type').toLowerCase();
  requireValue(requestIdPattern.test(requestId) && idPattern.test(jobId) && idPattern.test(advertiserId), 400);
  requireValue(/^[a-f0-9]{32}$/.test(md5) && /^[1-9]\d*$/.test(length), 400);
  requireValue(Number(length) <= maxBytes, 413);
  requireValue(types.has(contentType) && !('content-encoding' in req.headers), 415);
  const encoded = header(req, 'x-file-name');
  requireValue(/^[!-~]+$/.test(encoded), 400);
  let filename;
  try { filename = decodeURIComponent(encoded); } catch { requireValue(false, 400); }
  requireValue(filename.trim() && !['.', '..'].includes(filename) && Buffer.byteLength(filename) <= 255 &&
    !/[\p{Cc}"/\\]/u.test(filename), 400);
  return {requestId, jobId, advertiserId, md5, size: Number(length), contentType, filename, createdAt: Date.now()};
}

function current(proof) {
  const remaining = proof.approvalExpiresAt - Date.now();
  requireValue(remaining > 0 && remaining <= 3_600_000, 403);
}

function approval(req, input) {
  requireValue(input.requestId === 'dd-video-' + input.jobId, 403);
  const mediaId = header(req, 'x-media-id');
  const mediaVersion = header(req, 'x-media-version');
  const approvalSha256 = header(req, 'x-approval-sha256');
  const expiry = header(req, 'x-approval-expires-at');
  requireValue(idPattern.test(mediaId) && requestIdPattern.test(mediaVersion) &&
    /^[a-f0-9]{64}$/u.test(approvalSha256) && /^[1-9]\d{12}$/u.test(expiry), 400);
  const proof = {mediaId, mediaVersion, approvalSha256, approvalExpiresAt: Number(expiry)};
  current(proof);
  return proof;
}

async function verifyTarget(token, input, ensure) {
  const client = createOceanEngineClient({accessToken: token});
  let requests = 0;
  const deadline = Math.min(input.proof.approvalExpiresAt, Date.now() + 60_000);
  await verifySelectedAccounts({async get(path, params) {
    await ensure();
    requireValue(++requests <= 220 && Date.now() < deadline, 503);
    return client.get(path, params);
  }}, 'orgalpha', [input.advertiserId]);
  requireValue(Date.now() < deadline, 503);
}

function reply(res, http, status, ids) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(http, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store'});
  res.end(JSON.stringify({code: status === 'SUCCEEDED' ? 0 : -1, data: {status, ...ids}}));
}

async function receive(req, dir, {size, md5, proof, filename, contentType}) {
  const {bavail, bsize} = await statfs(dir);
  requireValue(size + (proof ? 512 * 1024 ** 2 : 0) < bavail * bsize, 503);
  const path = join(dir, randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    // 立即解除目录项，进程异常退出也不会留下视频。
    await unlink(path);
    const hash = createHash('md5');
    const content = proof && createHash('sha256').update(JSON.stringify([filename, contentType]));
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      requireValue(bytes <= size, 400);
      hash.update(chunk);
      content?.update(chunk);
      await file.writeFile(chunk);
    }
    requireValue(req.complete && bytes === size && hash.digest('hex') === md5, 400);
    if (proof) proof.contentSha256 = content.digest('hex');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function createUploadHandler({stateDir, authorize, getToken, project = false, origin = platform, timeoutMs = 420_000}) {
  requireValue(origin === platform || typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin), 503);

  async function check({advertiserId, jobId, md5}) {
    requireValue(idPattern.test(jobId) && idPattern.test(advertiserId) && /^[a-f0-9]{32}$/.test(md5), 403);
    let allowed;
    try { allowed = await authorize(advertiserId, jobId); }
    catch (error) { requireValue(false, error?.status === 503 ? 503 : 403); }
    requireValue(allowed === true, 403);
  }

  async function execute(req, res) {
    let ledger, file, uncertain = false;
    try {
      const post = req.url === prefix + '/upload';
      requireValue(post || req.url.startsWith(prefix + '/uploads/'), 404);
      requireValue(req.method === (post ? 'POST' : 'GET'), 405);
      const input = post ? metadata(req) : null;
      const id = post ? input.requestId : req.url.slice((prefix + '/uploads/').length);
      requireValue(requestIdPattern.test(id), 400);
      if (post && project) input.proof = approval(req, input);
      if (post) await check(input);
      ledger = openReceipts(stateDir);
      let row;
      if (!post) {
        row = ledger.find(id);
        requireValue(row, 404);
        for (const [key, expected] of [['x-job-id', row.jobId], ['x-advertiser-id', row.advertiserId],
          ['x-request-id', id], ['x-file-md5', row.md5]]) {
          if (!project && !(key in req.headers)) continue;
          const value = header(req, key);
          requireValue((key === 'x-file-md5' ? value.toLowerCase() : value) === expected, 403);
        }
        await check(row);
      } else {
        file = await receive(req, ledger.dir, input);
        row = ledger.existing(input);
        if (project && !row) current(input.proof);
      }
      uncertain = row?.status === 'UNCERTAIN';
      if (row?.status !== 'SUCCEEDED') {
        const task = row ?? input;
        const token = await getToken();
        await check(task);
        async function ensure() {
          requireValue(!res.destroyed && token === await getToken(), 503);
          if (!row) current(input.proof);
        }
        let match;
        try { match = await lookupVideo(origin, token, task, project ? ensure : undefined); }
        catch { return [502, uncertain ? 'UNCERTAIN' : 'FAILED']; }
        if (project) await ensure();
        if (!row) {
          if (project && !match) await verifyTarget(token, input, ensure);
          await check(input);
          const writeToken = match ? null : await getToken();
          if (project) {
            requireValue(match || writeToken === token, 503);
            current(input.proof);
          }
          if (res.destroyed) return;
          // 唯一约束和同步提交保证只有首次占用回执的请求能够发出写入。
          const fresh = ledger.reserve(input);
          row = ledger.existing(input);
          uncertain = row.status === 'UNCERTAIN';
          if (fresh && !match) {
            if (project) current(input.proof);
            match = await sendVideo(origin, writeToken, file, input, timeoutMs);
          }
        }
        if (match) row = ledger.confirm(id, match);
      }
      await check(row);
      if (row.status !== 'SUCCEEDED') return [202, 'UNCERTAIN'];
      return [200, 'SUCCEEDED', {
        advertiser_id: row.advertiserId, material_id: row.material_id, video_id: row.video_id,
        source: row.confirmed_at === null ? 'MATCHED' : 'UPLOADED', confirmed_at: row.confirmed_at,
      }];
    } catch (error) {
      if (!req.complete) req.resume();
      const status = [400, 403, 404, 405, 409, 413, 415, 503].includes(error?.status) ? error.status : 503;
      if (uncertain && status === 503) return [202, 'UNCERTAIN'];
      return [status, 'FAILED'];
    } finally {
      ledger?.close();
      await file?.close();
    }
  }

  return async function upload(req, res) {
    const result = await execute(req, res);
    if (result) reply(res, ...result);
  };
}
