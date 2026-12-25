import {observeOutbound, upstreamHandler} from '../outbound.mjs';
import {createHash, timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {requireApplication} from '../applications.mjs';
import {readProjected} from '../delivery.mjs';
import {readQueryGrant} from '../query-grant.mjs';
import {parseBody, privateText} from '../gateway.mjs';
import {directoryRoot, fields, materialAccess, projectAccess, requireMaterial} from './policy.mjs';
import {createReadCooldown, createReportPacer, materialReportRate, readMaterial, retrySeconds} from './read.mjs';
import {readRegistry} from './registry.mjs';
import {createUploadHandler} from './upload.mjs';

const prefix = '/internal/v2/orgalpha/material';
const receiptPrefix = prefix + '/uploads/';
const uploadAccount = '2/advertiser/info/';
const uploadVideo = '2/file/video/get/';
const registryScope = {route: 'registry'};
const bodyLimit = 32 * 1024;
const digest = value => createHash('sha256').update(value).digest();
const failure = JSON.stringify({code: -1, data: null});

function reply(res, status, body, retryAfter) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    ...(status !== 200 && {Connection: 'close'}),
    // Java 仅接受 1 至 5 秒，真实截止时间由服务端保留。
    ...(status === 429 && {'Retry-After': String(Math.min(5, Math.max(1, Math.ceil(retryAfter || 3))))}),
  });
  res.end(body);
}

function credentials({project, client, policy}) {
  const managed = project !== undefined;
  if (managed) requireMaterial(client === undefined && policy === undefined && fields(project, ['reader', 'worker']), 503);
  const keys = Object.entries(managed ? project : {legacy: client});
  requireMaterial(keys.every(([, key]) => typeof key === 'string' && /^[!-~]{32,512}$/u.test(key)) &&
    new Set(keys.map(([, key]) => key)).size === keys.length, 503);
  return keys.map(([role, key]) => [role, digest(key)]);
}

function verifyBearer(req, credentials) {
  const header = req.headers.authorization;
  requireMaterial(req.headersDistinct.authorization?.length === 1 && /^Bearer [!-~]{32,512}$/iu.test(header), 401);
  const actual = digest(header.slice(7));
  const matches = credentials.filter(([, expected]) => timingSafeEqual(expected, actual));
  requireMaterial(matches.length === 1, 401);
  return matches[0][0];
}

async function readBody(req, limit) {
  requireMaterial(req.headersDistinct['content-type']?.length === 1 && !req.headers['content-encoding'] &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(req.headers['content-type']), 415);
  requireMaterial(Number(req.headers['content-length'] || 0) <= limit, 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    requireMaterial(size <= limit, 413);
    chunks.push(chunk);
  }
  try {
    return parseBody(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)));
  } catch {
    throw Object.assign(new Error('素材查询格式无效'), {status: 400});
  }
}

function quota() {
  let active = 0;
  const recent = [];
  return {
    acquire() {
      const now = performance.now();
      while (recent.length && now - recent[0] >= 60_000) recent.shift();
      const next = Math.max(recent.length >= 360 ? recent[0] + 60_000 : 0,
        recent.length >= 8 ? recent.at(-8) + 1000 : 0);
      if (active >= 4 || now < next) {
        throw Object.assign(new Error('素材库请求过于频繁'), {status: 429, retryAfter: Math.max(1, Math.ceil((next - now) / 1000))});
      }
      active++;
      recent.push(now);
    },
    release() { active--; },
  };
}

function requestToken(appId) {
  let version;
  return async () => {
    const grant = await readQueryGrant('orgalpha', appId);
    version ??= grant.version;
    requireMaterial(version === grant.version, 503);
    return grant.token;
  };
}

async function registryRead(body, options, cooldown) {
  cooldown.check(registryScope);
  let delay;
  async function fetchImpl(target, init) {
    delay = undefined;
    cooldown.check(registryScope);
    const response = await fetch(target, init);
    delay = retrySeconds(response.headers, 429);
    return response;
  }
  try {
    return await readRegistry(body, {...options, fetchImpl});
  } catch (error) {
    if (error.status !== 429) throw error;
    if (delay === undefined) cooldown.check(registryScope);
    else {
      error.retryAfter = Math.max(delay, error.retryAfter ?? 0);
      cooldown.limited(registryScope, 429, error.retryAfter);
    }
    throw error;
  }
}

export async function createMaterialServer(config, legacyToken = () => readProjected('orgalpha', config.appId)) {
  const {policy, stateDir, appId, directory, cooldown = createReadCooldown()} = config;
  requireApplication('orgalpha', appId);
  const expected = credentials(config);
  const project = config.project !== undefined;
  const access = project ? projectAccess(directory) : materialAccess(policy, directory);
  let uploading = false;
  const operations = quota();
  const local = quota();
  const pace = createReportPacer(materialReportRate.intervalMs, materialReportRate.peak, cooldown);
  const totals = {daily: 0, hourly: 0, other: 0};
  let summary;
  let reports = 0, lastLog = -Infinity;
  const scheduleReport = (signal, launch) => pace(signal, async checkReport => {
    const request = await launch(checkReport);
    const {data_topic, dimensions} = request.query.params;
    if (data_topic !== 'MATERIAL_DATA') totals.other++;
    else if (dimensions[0] === 'stat_time_day') totals.daily++;
    else totals.hourly++;
    if (summary) summary.refresh();
    else summary = setTimeout(() => {
      summary = undefined;
      console.info('素材库报表分项累计', JSON.stringify(totals));
    }, 20_000).unref();
    reports++;
    const now = performance.now();
    if (now - lastLog >= 60_000) {
      lastLog = now;
      console.info('素材库自定义报表累计发起次数', reports);
    }
    return request;
  });

  async function handle(req, res) {
    let slot, report;
    try {
      const role = verifyBearer(req, expected);
      const getToken = project ? requestToken(appId) : legacyToken;
      const path = req.url;
      const status = path === prefix + '/status';
      const receipt = path.startsWith(receiptPrefix) && /^[a-zA-Z0-9_-]{1,96}$/u.test(path.slice(receiptPrefix.length));
      const query = path === prefix + '/query';
      const uploadQuery = path === prefix + '/upload-query';
      const registry = path === prefix + '/registry';
      const preflight = path === prefix + '/access';
      requireMaterial(status || receipt || query || uploadQuery || registry || preflight || path === prefix + '/upload', 404);
      requireMaterial(req.method === (status || receipt ? 'GET' : 'POST'), 405);
      if (role === 'reader') requireMaterial(status || preflight || query || registry || uploadQuery, 403);
      if (role === 'worker') requireMaterial(!query && !registry, 403);
      if (project && (query || registry)) {
        requireMaterial(req.headersDistinct['x-policy-version']?.length === 1 &&
          /^[a-f0-9]{64}$/u.test(req.headers['x-policy-version']), 400);
      }
      if (status || receipt) requireMaterial(!req.headers['transfer-encoding'] && !Number(req.headers['content-length']), 400);
      const bucket = status ? local : operations;
      bucket.acquire();
      slot = bucket;
      if (status) {
        // Existing diagnostic clients can still inspect directory health independently of OAuth.
        if (req.headers['x-require-grant'] === '1') await getToken();
        const data = await access.status();
        if (role === 'worker') data.readEnabled = false;
        return reply(res, 200, JSON.stringify({code: 0, data}));
      }
      if (receipt || path === prefix + '/upload') {
        const upload = createUploadHandler({stateDir, authorize: access.authorize, getToken, project});
        if (receipt || !project) return await upload(req, res);
        requireMaterial(!uploading, 429);
        uploading = true;
        try { return await upload(req, res); } finally { uploading = false; }
      }
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const timeout = setTimeout(() => req.destroy(), 10_000);
      let body;
      try { body = await readBody(req, registry && project ? 512 * 1024 : bodyLimit); } finally { clearTimeout(timeout); }
      if (preflight) {
        const data = await access.access(body);
        await getToken();
        return reply(res, 200, JSON.stringify({code: 0, data}));
      }
      if (registry) {
        const data = await registryRead(body, {project, policy, directory, getToken, signal: controller.signal}, cooldown);
        return reply(res, 200, JSON.stringify({code: 0, data}));
      }
      if (uploadQuery) {
        requireMaterial(body?.route === uploadAccount || body?.route === uploadVideo, 400);
        requireMaterial(role === 'legacy' || body.route === (role === 'worker' ? uploadVideo : uploadAccount), 403);
      }
      const authorizeRead = uploadQuery ? access.authorizeTarget : access.authorizeRead;
      report = body?.route === 'v3.0/report/custom/get/';
      const result = await readMaterial(body, {authorizeRead, getToken, uploadQuery, scheduleReport, cooldown,
        signal: controller.signal});
      if (report && result.retryAfter) {
        const {code} = JSON.parse(result.json);
        console.info('素材库自定义报表受限', JSON.stringify({code, reports, retryAfter: result.retryAfter}));
      }
      reply(res, result.retryAfter ? 429 : 200, result.json, result.retryAfter);
    } catch (error) {
      const status = [400, 401, 403, 404, 405, 409, 413, 415, 429, 502, 503].includes(error?.status) ? error.status : 503;
      if (report && status === 429 && !error.cooling) {
        console.info('素材库自定义报表受限', JSON.stringify({code: 429, reports, retryAfter: error.retryAfter}));
      }
      reply(res, status, failure, error?.retryAfter);
    } finally {
      slot?.release();
    }
  }

  const server = createServer({maxHeaderSize: 8192, headersTimeout: 8000, requestTimeout: 180_000,
    connectionsCheckingInterval: 2000}, upstreamHandler('orgalpha', 'material', handle));
  server.maxConnections = 64;
  server.keepAliveTimeout = 5000;
  server.setTimeout(540_000, socket => socket.destroy());
  return server;
}

async function start(env) {
  requireMaterial(env.OE_TENANT === 'orgalpha' && env.STATE_DIRECTORY === '/var/lib/oe-material-orgalpha', 503);
  const credential = (name, limit) => privateText(join(env.CREDENTIALS_DIRECTORY, name), true, limit);
  const project = env.OE_MATERIAL_MODE === 'project';
  requireMaterial(project || env.OE_MATERIAL_MODE === undefined || env.OE_MATERIAL_MODE === 'legacy', 503);
  const identity = project ? {project: {
    reader: (await credential('project-reader', 1024)).trim(),
    worker: (await credential('project-worker', 1024)).trim(),
  }} : {
    client: (await credential('client', 1024)).trim(),
    policy: parseBody(await credential('policy', 512 * 1024)),
  };
  const server = await createMaterialServer({
    ...identity,
    stateDir: env.STATE_DIRECTORY, appId: env.OE_APP_ID, directory: directoryRoot,
  });
  server.on('error', () => { console.error('素材库监听失败'); process.exit(1); });
  observeOutbound(server, 'orgalpha', 'material');
  server.listen(project ? 18799 : 18798, '127.0.0.1');
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) {
  start(process.env).catch(() => { console.error('素材库配置或依赖无效'); process.exit(1); });
}
