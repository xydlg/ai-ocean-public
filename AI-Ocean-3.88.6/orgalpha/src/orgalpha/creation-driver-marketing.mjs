import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {createClosedAdPlatform} from '../simple/closed-ad-platform.mjs';
import {awemeMatches, creationCredential, deliveryMatches, exactJSON, requireCreation, tokenKey} from './creation-driver-config.mjs';
import {readBounded} from './ocean-transport.mjs';

const maxBytes = 2 * 1024 * 1024;

function verifyPayload(body, layer, request) {
  const payload = exactJSON(body);
  requireCreation(request.layer === layer && payload.advertiser_id === request.accountId &&
    request.enabled === false && payload.operation === 'DISABLE' && !Object.hasOwn(payload, 'opt_status') &&
    (payload.native_setting === undefined || awemeMatches(payload, request.awemeId)));
  if (layer === 'project') {
    requireCreation(request.parentId === null && !Object.hasOwn(payload, 'project_id') && deliveryMatches(payload, request));
  } else {
    requireCreation(payload.project_id === request.parentId && !Object.hasOwn(payload, 'promotion_id') &&
      awemeMatches(payload, request.awemeId));
  }
}

function verifyResponse(bytes, layer, write, request, url) {
  const data = exactJSON(bytes);
  if (write) {
    requireCreation(typeof data.request_id === 'string' && /^[\w.-]{1,128}$/u.test(data.request_id));
    return;
  }
  if (!request.layer || !JSON.parse(url.searchParams.get('filtering')).ids) return;
  for (const row of data.data?.list ?? []) {
    if (row.opt_status !== 'DISABLE') continue;
    if (layer === 'project') {
      requireCreation(deliveryMatches(row, request) && (row.native_setting == null || awemeMatches(row, request.awemeId)));
    } else requireCreation(awemeMatches(row, request.awemeId));
  }
}

export async function marketingConnection(approval, now, signal, loopback) {
  const {scope, account, directory, configFile} = approval;
  const {verifiedAt, expiresAt, evidence, permissions} = account.authorization;
  const authorized = () => Date.parse(verifiedAt) <= now() && Date.parse(expiresAt) > now();
  requireCreation(authorized() && typeof evidence === 'string' && evidence.trim() && Array.isArray(permissions) &&
    ['project', 'promotion'].every(layer => permissions.includes('GET /open_api/v3.0/' + layer + '/list/') &&
      (approval.mode === 'read' || permissions.includes('POST /open_api/v3.0/' + layer + '/create/'))));
  const credential = await creationCredential(loopback, now, signal);
  const valid = () => credential.valid() && authorized();
  requireCreation(valid());
  const send = loopback ? httpRequest : httpsRequest;
  function platform(request, permit) {
    async function fetchImpl(url, {method, headers, body, signal}) {
      const pattern = /^\/open_api\/v3\.0\/(project|promotion)\/(list|create)\/$/u;
      const [, layer, operation] = pattern.exec(url.pathname) ?? [];
      const write = method === 'POST';
      requireCreation(url.origin === 'https://api.oceanengine.com' && request &&
        headers['Access-Token'] === credential.value && valid() &&
        (write ? operation === 'create' && permit : operation === 'list' && method === 'GET'));
      if (write) verifyPayload(body, layer, request);
      else {
        requireCreation(url.searchParams.get('advertiser_id') === scope.accountId);
        const fields = JSON.parse(url.searchParams.get('fields'));
        url.searchParams.set('fields', JSON.stringify([...fields, 'native_setting']));
      }
      if (loopback) url = new URL(url.pathname + url.search, 'http://127.0.0.1:' + loopback.port);
      headers['Accept-Encoding'] = 'identity';
      if (write) headers['Content-Length'] = String(Buffer.byteLength(body));
      const options = {method, headers, signal, agent: false, rejectUnauthorized: true};
      if (write) requireCreation(await permit() === true);
      signal.throwIfAborted();
      requireCreation(valid());
      const response = await new Promise((resolve, reject) => {
        send(url, options, resolve).once('error', reject).end(body);
      });
      try {
        requireCreation(response.statusCode === 200 && !(Number(response.headers['content-length']) > maxBytes) &&
          (!response.headers['content-encoding'] || response.headers['content-encoding'] === 'identity'));
        const bytes = await readBounded(response, maxBytes);
        requireCreation(response.complete);
        verifyResponse(bytes, layer, write, request, url);
        return new Response(bytes);
      } finally { response.destroy(); }
    }
    return createClosedAdPlatform({directory, configFile, env: {[tokenKey]: credential.value}, clock: now, fetchImpl,
      callRelay: () => { throw new Error('企业甲关闭创建禁止中继'); }});
  }
  const catalog = await platform().listTemplates(scope, {signal});
  return {catalog, prepare: request => platform(request).prepare(request),
    createLayer: (request, permit) => platform(request, permit).createLayer(request),
    readLayer: request => platform(request).readLayer(request),
    reconcileCreate: request => platform(request).reconcileCreate(request)};
}
