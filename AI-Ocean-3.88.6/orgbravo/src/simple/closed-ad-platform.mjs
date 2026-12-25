import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {companies} from '../dashboard/company-accounts.mjs';
import {isMarketingNumericId as exactId, isMarketingReference as reference} from '../marketing/identifiers.mjs';
import {isPrivateFile} from '../runtime/private-db.mjs';
import {positiveFen, readMarketingUploadBatch} from './marketing-batch-preview.mjs';
import {marketingSourcePreviewMode, readMarketingSourcePreview} from './marketing-source-preview.mjs';
import {learnedAdTemplates} from './learned-ad-templates.mjs';
import {callClosedAdRelay} from './closed-ad-relay.mjs';
import {createStandardAdDriver} from './standard-ad-driver.mjs';

/**
 * createClosedAdPlatform({directory?, configFile?, clock?, fetchImpl?})
 * capabilities({company, accountId, edition}, {signal}?) -> {canCreate, canTest, canRead, canDelete, code, reason, layers}
 * listTemplates({company, accountId, edition}, {signal}?) -> {templates: [{id, revision, name, ready, reason}], capabilities}
 * prepare({company, accountId, edition, templateId, templateRevision, purpose, enabled: false, signal?}) -> frozen plan.
 * createLayer/reconcileCreate/readLayer/deleteLayer take the book's {company, accountId, edition,
 *   layer, id?, parentId?, requestKey?, enabled?, signal?}.
 * The book supplies a synchronous recordCreateReceipt callback to persist a confirmed create before returning.
 * `marketing` uses one project and one promotion. `standard` uses one project in the workbench.
 * The payload comes from an Ocean Watch preview or an explicitly reviewed pair of official list receipts.
 * The workbench looks for `closed-ad-platform.json` in `directory`. `AI_OCEAN_CLOSED_AD_CONFIG`
 * can point to an absolute path. The private file (0600, process owner) contains:
 * {version: 1, mode: 'read'|'plan'|'execute', accounts: [{company, accountId, edition: 'marketing', tokenEnv,
 *   authorization: {evidence, verifiedAt, expiresAt, permissions}, templates: [{id, name, reviewedRevision, preview}]}]}.
 * `tokenEnv` names an already authorized credential (`AI_OCEAN_CLOSED_AD_*_TOKEN`) issued for this connection.
 * `permissions` lists only same-account methods/paths verified against that app and role, e.g.
 * `GET /open_api/v3.0/project/list/`. `evidence` is the platform authorization record reference.
 * A server-backed account uses relay: {host, user, appId} in place of tokenEnv and local authorization.
 * The remote forced command verifies the credential and returns capabilities, official envelopes or saved create receipts.
 * `reviewedRevision` pins the approved payloads and, for a source preview, its evidence.
 * Locally learned edit-page templates can also be viewed under
 * directory/learned-ad-templates/<company>/<accountId>/<edition>/*.json. They never supply write payloads.
 * Verify create and read permissions on the host. Cleanup requires separate delete permissions.
 * `canCreate` applies to authorized production operations. A relay with `createReceiptByKey` can recover
 * a saved official response by its original key. Live test creation requires recovery even when the native API response
 * never reaches the relay.
 */

const origin = 'https://api.oceanengine.com';
const path = (layer, action) => `/open_api/v3.0/${layer}/${action}/`;
const layers = Object.freeze({standard: Object.freeze(['project']), marketing: Object.freeze(['project', 'promotion'])});
const readPermissions = layers.marketing.map(layer => `GET ${path(layer, 'list')}`);
const createPermissions = layers.marketing.map(layer => `POST ${path(layer, 'create')}`);
const deletePermissions = layers.marketing.map(layer => `POST ${path(layer, 'delete')}`);
const maxDocumentBytes = 2 * 1024 * 1024;
const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const validRequestId = value => typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value);
const requestId = envelope => validRequestId(envelope?.request_id) ? envelope.request_id : null;

const messages = {
  not_configured: '尚未配置巨量引擎营销版正式连接',
  invalid_config: '巨量引擎营销版连接配置无效',
  unsupported_edition: '智擎版尚未证实关闭发布、精确回读与删除的完整路径',
  authorization_unverified: '本户联机授权缺失、未生效或已过期',
  policy_denied: '本户连接的运行策略没有允许写入',
  read_unverified: '本户项目和单元的精确列表读权限未核实',
  cleanup_unverified: '本户项目和单元的删除权限未核实',
  create_unverified: '本户两层关闭创建所需权限未核实',
  template_missing: '未找到本户同版的指定模板',
  template_unreviewed: '模板尚未审核，或其配置在审核后发生变化',
  template_incomplete: '模板缺少完整的同户联机预检和两层关闭载荷',
  read_unavailable: '同户同版列表无法证实该对象的状态',
  relay_unavailable: '无法核实服务器连接的同户营销应用，请检查受限连接。',
  relay_read_only: '服务器已接通本户查询，正式建单和按新 ID 回收的权限仍待核实。',
  relay_plan_only: '服务器授权已覆盖项目和单元的查询、创建、删除接口。当前连接仅用于预检，正式建单尚未放行。',
  request_reconciliation_unavailable: '标准版连接在未收到平台创建回执时无法按原请求找回新 ID，无法保证测试广告可回收',
};

function fail(code, message = messages[code]) {
  return Object.assign(new Error(message), {code});
}

function scopeOf(input) {
  const {company, accountId, edition} = input ?? {};
  if (!companies.includes(company) || !exactId(accountId) || typeof edition !== 'string' || !Object.hasOwn(layers, edition)) {
    throw new TypeError('需要完整户号、企业和明确的广告版别');
  }
  return {company, accountId, edition};
}

const sameScope = (scope, value) => value?.company === scope.company && value?.accountId === scope.accountId &&
  value?.edition === scope.edition;

function rawNumbers(json) {
  return JSON.parse(json, (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value);
}

function numberToken(value) {
  return JSON.isRawJSON(value) ? value.rawJSON : value;
}

function canonicalJSON(value) {
  return JSON.stringify(value, (_key, entry) => {
    if (record(entry) && !JSON.isRawJSON(entry)) {
      return Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]));
    }
    return entry;
  });
}

async function privateConfig(filename, signal, decode) {
  if (!isAbsolute(filename)) throw fail('invalid_config');
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fail('invalid_config');
  }
  try {
    const info = await handle.stat();
    if (info.size > maxDocumentBytes || !isPrivateFile(filename, info, {singleLink: false})) {
      throw fail('invalid_config');
    }
    signal?.throwIfAborted();
    const buffer = Buffer.alloc(info.size + 1);
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw fail('invalid_config');
    return decode(buffer.subarray(0, bytesRead));
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'invalid_config') throw error;
    throw fail('invalid_config');
  } finally {
    await handle.close();
  }
}

/** Approve an original single preview, explicit upload group, or same-account source read. */
export function marketingPreviewRevision(input, templateId, previewJSON, {groupIndex} = {}) {
  const scope = scopeOf(input);
  if (scope.edition !== 'marketing' || !reference(templateId) || typeof previewJSON !== 'string' ||
      Buffer.byteLength(previewJSON) > maxDocumentBytes) throw fail('template_incomplete');
  return previewPlan(scope, templateId, rawNumbers(previewJSON), groupIndex).revision;
}

function singlePreview(scope, templateId, preview) {
  const selected = preview?.selected_plan_template;
  // Go serializes an empty missing_fields slice as null.
  if (preview?.mode !== 'dry_run' || Object.hasOwn(preview, 'accounts') || Object.hasOwn(preview, 'account_templates') ||
      numberToken(preview.advertiser_id) !== scope.accountId ||
      selected?.name !== templateId || selected.bindings?.channel !== 'marketing' ||
      numberToken(selected.bindings?.advertiser_id) !== scope.accountId ||
      preview.project_endpoint !== '/v3.0/project/create/' || preview.promotion_endpoint !== '/v3.0/promotion/create/' ||
      preview.preflight_summary?.online_material_snapshot !== true ||
      (preview.missing_fields !== null && (!Array.isArray(preview.missing_fields) || preview.missing_fields.length !== 0))) {
    throw fail('template_incomplete');
  }
  return {project: preview.project_payload, promotion: preview.promotion_payload};
}

function matchesSummaryAmount(observed, payloadAmount) {
  if (observed === undefined) return true;
  if (observed === null) return payloadAmount == null;
  const fen = positiveFen(observed);
  return fen !== null && fen === positiveFen(payloadAmount);
}

function checkSingleSummary(summary, project, promotion, videoCount) {
  const text = {project_name: project.name, promotion_name: promotion.name, operation: project.operation};
  const {budget, cpa_bid: bid} = project.delivery_setting ?? {};
  if (Object.entries(text).some(([key, value]) => Object.hasOwn(summary, key) && summary[key] !== value) ||
      Object.hasOwn(summary, 'advertiser_id') && numberToken(summary.advertiser_id) !== numberToken(project.advertiser_id) ||
      Object.hasOwn(summary, 'video_count') && safeCount(summary.video_count) !== videoCount ||
      !matchesSummaryAmount(summary.budget, budget) || !matchesSummaryAmount(summary.cpa_bid, bid)) {
    throw fail('template_incomplete');
  }
}

function previewPlan(scope, templateId, preview, groupIndex) {
  let payloads, sourceReview;
  const fromSource = preview?.mode === marketingSourcePreviewMode;
  if (fromSource) {
    if (groupIndex !== undefined) throw fail('template_incomplete');
    payloads = readMarketingSourcePreview(preview, {accountId: scope.accountId, templateId});
    sourceReview = [marketingSourcePreviewMode, digest(canonicalJSON(preview))];
  } else if (groupIndex === undefined) {
    payloads = singlePreview(scope, templateId, preview);
  } else {
    const index = JSON.isRawJSON(groupIndex) ? safeCount(groupIndex) : groupIndex;
    if (!Number.isSafeInteger(index) || index < 1) throw fail('template_incomplete');
    try {
      payloads = readMarketingUploadBatch(preview, {accountId: scope.accountId, templateId, groupIndex: index});
    } catch {
      throw fail('template_incomplete');
    }
    sourceReview = ['batch-upload', index, digest(canonicalJSON(preview))];
  }
  const {project, promotion, sourceAppId} = payloads;
  const videos = promotion?.promotion_materials?.video_material_list;
  if (!record(project) || !record(promotion) || Object.hasOwn(project, 'project_id') ||
      Object.hasOwn(promotion, 'promotion_id') || promotion.project_id !== '{{project_id}}' ||
      !Array.isArray(videos) || !videos.length || videos.some(video => !reference(video?.video_id))) throw fail('template_incomplete');

  for (const payload of [project, promotion]) {
    if (payload.operation !== 'DISABLE' || !reference(payload.name) ||
        numberToken(payload.advertiser_id) !== scope.accountId) throw fail('template_incomplete');
  }
  const {budget_mode: budgetMode, bid_type: bidType, budget, cpa_bid: bid} = project.delivery_setting ?? {};
  const amountFen = positiveFen(budget);
  const bidFen = positiveFen(bid);
  if ((budgetMode === 'BUDGET_MODE_DAY' || budget != null) && amountFen === null ||
      (bidType === 'CUSTOM' || bid != null) && bidFen === null) throw fail('template_incomplete');
  if (!sourceReview) checkSingleSummary(preview.preflight_summary, project, promotion, videos.length);

  const projectBody = canonicalJSON({...project, advertiser_id: JSON.rawJSON(scope.accountId)});
  const promotionBody = canonicalJSON({...promotion, advertiser_id: JSON.rawJSON(scope.accountId)});
  const budgetFen = budgetMode === 'BUDGET_MODE_DAY' ? amountFen : null;
  const reviewed = [scope, templateId, projectBody, promotionBody];
  if (sourceReview) reviewed.push(sourceReview);
  return {...scope, templateId, revision: digest(JSON.stringify(reviewed)),
    ...(fromSource && {sourceAppId, sourceProject: numberToken(preview.source_project_id),
      sourcePromotion: numberToken(preview.source_promotion_id)}),
    projectBody, promotionBody, budgetFen, budgetMode: typeof budgetMode === 'string' ? budgetMode : null,
    bidFen, materialCount: videos.length};
}

function templateRows(scope, account) {
  const rows = account?.templates ?? [];
  if (!Array.isArray(rows)) throw fail('invalid_config');
  const ids = new Set();
  return rows.map(row => {
    if (!reference(row?.id) || !reference(row?.name) || ids.has(row.id)) throw fail('invalid_config');
    ids.add(row.id);
    const summary = {...scope, id: row.id, name: row.name};
    try {
      const plan = previewPlan(scope, row.id, row.preview, row.batchGroupIndex);
      const matchingApp = !plan.sourceAppId || plan.sourceAppId === account.relay?.appId;
      const ready = matchingApp && plan.revision === row.reviewedRevision;
      return {summary: {...summary, revision: plan.revision, ready,
        budgetFen: plan.budgetFen, budgetMode: plan.budgetMode, bidFen: plan.bidFen, materialCount: plan.materialCount,
        reason: ready ? null : messages.template_unreviewed}, plan: ready ? plan : null};
    } catch (error) {
      if (error.code !== 'template_incomplete') throw error;
      const details = error.sourceGaps?.slice(0, 3).join('。');
      const reason = details?.slice(0, 256).toWellFormed() || messages.template_incomplete;
      return {summary: {...summary, revision: null, ready: false, reason}, plan: null};
    }
  });
}

function connectionStatus(scope, config, account, now, credentialAvailable, grant = account?.authorization) {
  const data = {...scope, layers: layers[scope.edition], available: false, canCreate: false,
    canRead: false, canDelete: false, canTest: false};
  const unavailable = code => ({...data, code, reason: messages[code], testReason: messages[code]});
  if (scope.edition === 'standard') return unavailable('unsupported_edition');
  if (!account) return unavailable('not_configured');
  if (!['read', 'plan', 'execute'].includes(config.mode)) return unavailable('invalid_config');

  const checkedAt = Date.parse(grant?.verifiedAt);
  const expiresAt = Date.parse(grant?.expiresAt);
  if (!reference(grant?.evidence) || !(checkedAt <= now && now < expiresAt) ||
      !Array.isArray(grant?.permissions) || !credentialAvailable) {
    return unavailable('authorization_unverified');
  }
  const permissions = new Set(grant.permissions);
  data.canRead = readPermissions.every(permission => permissions.has(permission));
  if (!data.canRead) return unavailable('read_unverified');
  if (account.relay && grant.createReceiptByKey === true) data.createReceiptByKey = true;
  if (account.relay) data.autonomousCreateByKey = grant.autonomousCreateByKey === true;
  if (grant.mode === 'read' && account.relay) {
    return unavailable(grant.appApiCoverage === 'closed_pair' ? 'relay_plan_only' : 'relay_read_only');
  }
  if (config.mode !== 'execute') return unavailable('policy_denied');
  data.canDelete = deletePermissions.every(permission => permissions.has(permission));
  if (!createPermissions.every(permission => permissions.has(permission))) return unavailable('create_unverified');
  data.canCreate = true;
  return {...data, available: true, code: 'available', reason: null,
    testCode: 'request_reconciliation_unavailable', testReason: messages.request_reconciliation_unavailable};
}

async function officialRequest(fetchImpl, token, method, endpoint, {query, body, signal} = {}) {
  const url = new URL(endpoint, origin);
  for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetchImpl(url, {method, redirect: 'error', body,
    headers: {'Access-Token': token, Accept: 'application/json', 'Cache-Control': 'no-cache',
      ...(body && {'Content-Type': 'application/json'})},
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout});
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxDocumentBytes) throw fail('read_unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxDocumentBytes) throw fail('read_unavailable');
    chunks.push(chunk);
  }
  return rawNumbers(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)));
}

const opts = Object.freeze({
  project: Object.freeze({pageSize: 100, deletedStatus: 'PROJECT_STATUS_DELETE', deletedStatusFirst: 'PROJECT_STATUS_DELETE',
    allFilter: {status: 'PROJECT_STATUS_ALL'}}),
  promotion: Object.freeze({pageSize: 20, deletedStatus: 'DELETED', deletedStatusFirst: 'PROMOTION_STATUS_DELETED',
    allFilter: {status_first: 'PROMOTION_STATUS_ALL'},
    activeFilter: {status_first: 'PROMOTION_STATUS_NOT_DELETE'}}),
});

function targetOf(scope, input, needId = true) {
  const {layer, id = null, parentId = null} = input;
  if (!layers[scope.edition].includes(layer) || (needId ? !exactId(id) : id !== null) ||
      (layer === 'project' ? parentId !== null : !exactId(parentId) || parentId === id)) {
    throw new TypeError('需要同版层级、完整对象 ID 和对应父项目 ID');
  }
  return {...scope, layer, id, parentId};
}

function checkOwner(value, scope) {
  return record(value) && (!Object.hasOwn(value, 'advertiser_id') || numberToken(value.advertiser_id) === scope.accountId);
}

function checkReceiptScope(envelope, target) {
  return [envelope, envelope?.data].every(value => checkOwner(value, target) &&
    (target.parentId === null || !Object.hasOwn(value, 'project_id') || numberToken(value.project_id) === target.parentId));
}

function safeCount(value) {
  const token = numberToken(value);
  return typeof token === 'string' && /^\d+$/u.test(token) && Number.isSafeInteger(Number(token)) ? Number(token) : null;
}

async function listPage(request, scope, layer, filtering, signal) {
  const idKey = `${layer}_id`;
  const {pageSize} = opts[layer];
  const envelope = await request('GET', path(layer, 'list'), {signal, query: {
    advertiser_id: scope.accountId, filtering: JSON.stringify(filtering), page: '1', page_size: String(pageSize),
    fields: JSON.stringify(['advertiser_id', idKey, 'status_first', 'status', 'opt_status',
      layer === 'promotion' ? 'project_id' : 'delivery_setting']),
  }});
  const data = envelope?.data;
  const page = data?.page_info;
  const total = safeCount(page?.total_number);
  const pages = safeCount(page?.total_page);
  const rows = data?.list;
  if (numberToken(envelope?.code) !== '0' || !checkOwner(envelope, scope) || !checkOwner(data, scope) ||
      safeCount(page?.page) !== 1 || safeCount(page?.page_size) !== pageSize || total === null || pages === null ||
      !Array.isArray(rows) || rows.length !== Math.min(total, pageSize) ||
      (pages !== Math.ceil(total / pageSize) && !(total === 0 && pages === 1))) throw fail('read_unavailable');
  const seen = new Set();
  for (const row of rows) {
    const rowId = numberToken(row?.[idKey]);
    if (!exactId(rowId) || seen.has(rowId) || numberToken(row.advertiser_id) !== scope.accountId ||
        (layer === 'promotion' && !exactId(numberToken(row.project_id)))) throw fail('read_unavailable');
    seen.add(rowId);
  }
  return {rows, total};
}

function isDeleted(row, options) {
  const {status_first: primary, status} = row;
  if ((primary == null && status == null) || (primary != null && !reference(primary)) ||
      (status != null && !reference(status))) throw fail('read_unavailable');
  const primaryDeleted = primary === options.deletedStatusFirst;
  const legacyDeleted = status === options.deletedStatus;
  if (primary != null && status != null && primaryDeleted !== legacyDeleted) throw fail('read_unavailable');
  return primaryDeleted || legacyDeleted;
}

async function readTarget(request, target, signal) {
  const {layer, id, parentId} = target;
  const options = opts[layer];
  const filtering = {...options.allFilter, ids: [JSON.rawJSON(id)], ...(parentId && {project_id: JSON.rawJSON(parentId)})};
  const {rows: [row], total} = await listPage(request, target, layer, filtering, signal);
  if (total > 1 || (row && (numberToken(row[`${layer}_id`]) !== id ||
      (parentId !== null && numberToken(row.project_id) !== parentId)))) throw fail('read_unavailable');
  if (!row || isDeleted(row, options)) return {status: 'absent', enabled: null, deleted: !!row, budgetFen: null};

  const optStatus = row.opt_status ?? null;
  const enabled = optStatus === 'DISABLE' ? false : optStatus === 'ENABLE' ? true : null;
  const delivery = layer === 'project' ? row.delivery_setting : null;
  const budgetFen = delivery?.budget_mode === 'BUDGET_MODE_DAY' ? positiveFen(delivery.budget) : null;
  return {status: 'present', enabled, budgetFen, optStatus};
}

function writeReceipt(target, input, source, status, platformRequestId = null, id = target.id) {
  return {...target, id, source, status, requestKey: input.requestKey, platformRequestId};
}

async function readChildren(request, target, signal) {
  const page = await listPage(request, target, 'promotion',
    {...opts.promotion.activeFilter, project_id: JSON.rawJSON(target.id)}, signal);
  if (page.rows.some(row => numberToken(row.project_id) !== target.id || isDeleted(row, opts.promotion))) {
    throw fail('read_unavailable');
  }
  return {childrenComplete: page.total === page.rows.length, childIds: page.rows.map(row => numberToken(row.promotion_id))};
}

async function readClosedProject(request, target, signal) {
  const parent = await readTarget(request, target, signal);
  return parent.status === 'present' && parent.enabled === false;
}

async function readDeletableTarget(request, target, signal) {
  const current = await readTarget(request, target, signal);
  if (current.status !== 'present' || typeof current.enabled !== 'boolean') return false;
  if (target.layer !== 'project') return true;
  const {childrenComplete, childIds} = await readChildren(request, target, signal);
  return childrenComplete && childIds.length === 0;
}

async function verifyReadPath(connection, scope, layer, plan, signal) {
  let id = layer === 'project' ? plan.sourceProject : plan.sourcePromotion;
  let parentId = layer === 'promotion' ? plan.sourceProject : null;
  if (!id) {
    const {rows: [sample]} = await listPage(connection.request, scope, layer, opts[layer].activeFilter ?? {}, signal);
    if (!sample) return;
    id = numberToken(sample[`${layer}_id`]);
    parentId = layer === 'promotion' ? numberToken(sample.project_id) : null;
  }
  const current = await readTarget(connection.request, {...scope, layer, id, parentId}, signal);
  const unavailable = current.enabled === null && !(layer === 'promotion' && ['DISABLE_BY_QUOTA', 'FROZEN'].includes(current.optStatus));
  if (current.status !== 'present' || unavailable) throw fail('read_unavailable');
}

function requireCapability(connection, name) {
  if (connection.capability[name] !== true) throw fail(connection.capability.code);
}

function blocked(error) {
  const code = Object.hasOwn(messages, error?.code) ? error.code : 'read_unavailable';
  return {code, reason: messages[code]};
}

/** The platform adapter never retries a POST. The book alone owns persistent dispatch claims. */
export function createClosedAdPlatform({directory = join(homedir(), '.local/share/ai-ocean-public/1.01'),
  configFile = process.env.AI_OCEAN_CLOSED_AD_CONFIG || join(directory, 'closed-ad-platform.json'),
  env = process.env, clock = Date.now, fetchImpl = fetch, callRelay = callClosedAdRelay} = {}) {
  let previousBytes, previousConfig;
  const templatesByAccount = new WeakMap();
  function decode(bytes) {
    // The file is reopened and checked on every call. Reuse only an exact copy of its bytes.
    if (previousBytes?.equals(bytes)) return previousConfig;
    const config = rawNumbers(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    if (numberToken(config?.version) !== '1' || !Array.isArray(config.accounts)) throw fail('invalid_config');
    previousBytes = bytes;
    previousConfig = config;
    return config;
  }

  function reviewedTemplates(scope, account) {
    if (!account) return [];
    let rows = templatesByAccount.get(account);
    if (!rows) {
      rows = templateRows(scope, account);
      templatesByAccount.set(account, rows);
    }
    return rows;
  }

  function approvedPlan(connection, scope, {templateId, templateRevision}) {
    const selected = reviewedTemplates(scope, connection.account).find(({summary}) => summary.id === templateId);
    if (!selected) throw fail('template_missing');
    if (selected.summary.revision === null) throw fail('template_incomplete');
    if (!selected.plan || selected.plan.revision !== templateRevision) throw fail('template_unreviewed');
    return selected.plan;
  }

  async function connect(scope, signal) {
    signal?.throwIfAborted();
    let config, account;
    if (scope.edition === 'marketing') {
      config = await privateConfig(configFile, signal, decode);
      const matches = config?.accounts.filter(row => sameScope(scope, row)) ?? [];
      if (matches.length > 1) throw fail('invalid_config');
      [account] = matches;
    }
    if (account?.relay) {
      if (account.tokenEnv || !exactId(account.relay.appId)) throw fail('invalid_config');
      const send = (message, signal) => callRelay(directory, scope, account.relay, message, signal);
      let grant;
      try { grant = (await send({action: 'status'}, signal)).capability; }
      catch { signal?.throwIfAborted(); }
      if (!sameScope(scope, grant) || grant.appId !== account.relay.appId ||
          !['read', 'execute'].includes(grant.mode)) {
        const issue = blocked(fail('relay_unavailable'));
        return {account, capability: {...connectionStatus(scope, config, account, clock(), false, null),
          ...issue, testReason: issue.reason}};
      }
      const capability = connectionStatus(scope, config, account, clock(), true, grant);
      return {capability, account, identity: canonicalJSON(account.relay),
        checkTemplate: (plan, signal) => send({action: 'template_check', ...scope,
          projectBody: plan.projectBody, promotionBody: plan.promotionBody}, signal),
        createReceipt: (request, signal) => send({action: 'create_receipt', ...request}, signal),
        request: async (method, path, {query, body, requestKey, autonomousRequest, signal} = {}) => {
          const result = await send({action: 'request', method, path, query, body, ...(requestKey && {requestKey}),
            ...(autonomousRequest && {autonomousRequest})}, signal);
          if (typeof result.envelopeText !== 'string' || Buffer.byteLength(result.envelopeText) > maxDocumentBytes) {
            throw fail('read_unavailable');
          }
          return rawNumbers(result.envelopeText);
        }};
    }
    const token = /^AI_OCEAN_CLOSED_AD_[A-Z0-9_]+_TOKEN$/u.test(account?.tokenEnv ?? '') ? env[account.tokenEnv] : null;
    const capability = connectionStatus(scope, config, account, clock(), typeof token === 'string' && /^[!-~]{1,4096}$/u.test(token));
    return {capability, account, identity: token, request: (method, endpoint, options) => officialRequest(fetchImpl, token, method, endpoint, options)};
  }

  async function confirmDispatch(target, connection, capability, signal) {
    // A final read only applies to the connection that made it.
    const current = await connect(target, signal);
    requireCapability(current, capability);
    if (current.identity !== connection.identity) throw fail('authorization_unverified');
    return current;
  }

  async function reviewedCatalog(input, {signal = input?.signal, confirmRelayTemplates = false} = {}) {
    const scope = scopeOf(input);
    try {
      const connection = await connect(scope, signal);
      const templates = [];
      for (const {summary, plan} of reviewedTemplates(scope, connection.account)) {
        let template = {...summary};
        if (confirmRelayTemplates && plan && connection.capability.autonomousCreateByKey === true) {
          const receipt = await connection.checkTemplate(plan, signal);
          if (!sameScope(scope, receipt) || receipt.matches !== true) {
            template = {...template, ready: false, reason: '本户中继配置与模板的项目或单元载荷不一致'};
          }
        }
        templates.push(template);
      }
      return {templates, capabilities: connection.capability};
    } catch (error) {
      signal?.throwIfAborted();
      const unavailable = blocked(error);
      return {templates: [], capabilities: {...scope, layers: layers[scope.edition], available: false,
        canCreate: false, canRead: false, canDelete: false, canTest: false, ...unavailable, testReason: unavailable.reason}};
    }
  }

  async function listTemplates(input, {signal = input?.signal} = {}) {
    const scope = scopeOf(input);
    const catalog = await reviewedCatalog(scope, {signal, confirmRelayTemplates: true});
    const existing = new Set(catalog.templates.map(template => template.id));
    for (const template of await learnedAdTemplates(directory, scope, signal)) {
      if (!existing.has(template.id)) {
        catalog.templates.push(template);
        existing.add(template.id);
      }
    }
    return catalog;
  }

  async function prepare(input) {
    const scope = scopeOf(input);
    const {templateId, templateRevision, purpose, signal} = input;
    const identity = {...scope, templateId, templateRevision, purpose};
    if (input.enabled !== false || !['test', 'production'].includes(purpose)) throw new TypeError('创建必须明确用途和关闭状态');
    try {
      const connection = await connect(scope, signal);
      requireCapability(connection, 'canCreate');
      const plan = approvedPlan(connection, scope, identity);
      if (purpose === 'test') throw fail('request_reconciliation_unavailable');
      const samples = await Promise.allSettled(layers.marketing.map(layer => verifyReadPath(connection, scope, layer, plan, signal)));
      signal?.throwIfAborted();
      if (samples.some(result => result.status !== 'fulfilled')) throw fail('read_unavailable');
      // The book must never adopt or clean up an existing object returned in a creation receipt.
      return {...identity, status: 'ready', closedOnCreate: true, readById: true, deleteById: connection.capability.canDelete,
        reconcileByKey: false, layers: layers.marketing,
        sourceIds: plan.sourceProject ? [plan.sourceProject, plan.sourcePromotion] : [], budgetFen: plan.budgetFen};
    } catch (error) {
      signal?.throwIfAborted();
      return {...identity, status: 'blocked', ...blocked(error)};
    }
  }

  async function createLayer(input) {
    const scope = scopeOf(input);
    const target = targetOf(scope, input, false);
    const {layer, parentId} = target;
    const {checkAllowed, prepared, recordCreateReceipt, signal} = input;
    const receipt = (status, auditId, id) => writeReceipt(target, input, 'create_response', status, auditId, id);
    const parent = parentId === null ? null : {...target, layer: 'project', id: parentId, parentId: null};
    let dispatch, body;
    try {
      if (input.purpose !== 'production' || input.enabled !== false || !reference(input.requestKey) ||
          typeof checkAllowed !== 'function' || prepared?.status !== 'ready' || prepared.purpose !== input.purpose ||
          !sameScope(scope, prepared) || prepared.templateId !== input.templateId ||
          prepared.templateRevision !== input.templateRevision) return receipt('not_sent');
      if (await checkAllowed() !== true) return receipt('not_sent');
      dispatch = await connect(target, signal);
      requireCapability(dispatch, 'canCreate');
      if (input.requestId?.startsWith('auto-create-') && dispatch.capability.autonomousCreateByKey === false) {
        return receipt('not_sent');
      }
      const plan = approvedPlan(dispatch, scope, input);
      body = parent ? canonicalJSON({
        ...rawNumbers(plan.promotionBody), project_id: JSON.rawJSON(parentId),
      }) : plan.projectBody;
      if (parent) {
        if (!await readClosedProject(dispatch.request, parent, signal)) return receipt('not_sent');
        if (await checkAllowed() !== true) return receipt('not_sent');
        dispatch = await confirmDispatch(target, dispatch, 'canCreate', signal);
        approvedPlan(dispatch, scope, input);
      }
      signal?.throwIfAborted();
    } catch {
      return receipt('not_sent');
    }
    try {
      const envelope = await dispatch.request('POST', path(layer, 'create'), {body, signal,
        ...(dispatch.capability.createReceiptByKey === true && {requestKey: input.requestKey}),
        ...(dispatch.capability.autonomousCreateByKey === true && input.requestId?.startsWith('auto-create-') &&
          {autonomousRequest: input.requestId})});
      const auditId = requestId(envelope);
      const id = numberToken(envelope?.data?.[`${layer}_id`]);
      if (numberToken(envelope?.code) === '0' && checkReceiptScope(envelope, target) && exactId(id) && id !== parentId) {
        const created = receipt('created', auditId, id);
        try { recordCreateReceipt?.(created); }
        catch { /* Keep the confirmed receipt available for the caller's normal save. */ }
        return created;
      }
      return receipt('unknown', auditId);
    } catch {
      return receipt('unknown');
    }
  }

  async function reconcileCreate(input) {
    const scope = scopeOf(input);
    const target = targetOf(scope, input, false);
    const {layer, parentId} = target;
    const {requestKey, checkAllowed, signal} = input;
    const unknown = writeReceipt(target, input, 'receipt_unavailable', 'unknown', input.platformRequestId);
    if (!reference(requestKey) || typeof checkAllowed !== 'function') return unknown;
    try {
      if (await checkAllowed() !== true) return unknown;
      const connection = await connect(scope, signal);
      if (connection.capability.createReceiptByKey !== true || await checkAllowed() !== true) return unknown;
      signal?.throwIfAborted();
      const result = await connection.createReceipt({...scope, layer, parentId, requestKey}, signal);
      if (await checkAllowed() !== true) return unknown;
      signal?.throwIfAborted();
      const reply = result?.receipt;
      if (result?.ok !== true || !record(reply) || reply.source !== 'request_receipt' || !sameScope(scope, reply) ||
          reply.layer !== layer || reply.parentId !== parentId || reply.requestKey !== requestKey) return unknown;
      const auditId = reply.platformRequestId ?? null;
      if ((auditId !== null && !validRequestId(auditId)) ||
          (input.platformRequestId != null && input.platformRequestId !== auditId)) return unknown;
      if (reply.status === 'created' && exactId(reply.id) && reply.id !== parentId) {
        return writeReceipt(target, input, reply.source, 'created', auditId, reply.id);
      }
      if (reply.status === 'unknown' && !Object.hasOwn(reply, 'id')) {
        return writeReceipt(target, input, reply.source, 'unknown', auditId);
      }
    } catch {
      // Recovery can be repeated with the original key on a later read.
    }
    return unknown;
  }

  async function readLayer(input) {
    const target = targetOf(scopeOf(input), input);
    const {signal} = input;
    const connection = await connect(target, signal);
    requireCapability(connection, 'canRead');
    const object = await readTarget(connection.request, target, signal);
    let children = {};
    if (object.status === 'present' && target.layer === 'project') {
      try { children = await readChildren(connection.request, target, signal); }
      catch { signal?.throwIfAborted(); children = {childrenComplete: false, childIds: []}; }
    }
    signal?.throwIfAborted();
    return {...target, ...object, ...children, source: 'readback', complete: true, observedAt: clock()};
  }

  async function deleteLayer(input) {
    const target = targetOf(scopeOf(input), input);
    const {layer, id} = target;
    const {checkAllowed, signal} = input;
    const receipt = (status, auditId) => writeReceipt(target, input, 'delete_response', status, auditId);
    let dispatch;
    const idKey = `${layer}_ids`;
    const body = JSON.stringify({advertiser_id: JSON.rawJSON(target.accountId), [idKey]: [JSON.rawJSON(id)]});
    try {
      if (!reference(input.requestKey) || typeof checkAllowed !== 'function' ||
          layer === 'project' && input.requireEmptyChildren !== true) return receipt('not_sent');
      if (await checkAllowed() !== true) return receipt('not_sent');
      dispatch = await connect(target, signal);
      requireCapability(dispatch, 'canDelete');
      if (!await readDeletableTarget(dispatch.request, target, signal)) return receipt('not_sent');
      if (await checkAllowed() !== true) return receipt('not_sent');
      dispatch = await confirmDispatch(target, dispatch, 'canDelete', signal);
      signal?.throwIfAborted();
    } catch {
      return receipt('not_sent');
    }
    try {
      const envelope = await dispatch.request('POST', path(layer, 'delete'), {body, signal});
      const auditId = requestId(envelope);
      const deleted = envelope?.data?.[idKey];
      const errors = envelope?.data?.errors;
      const acknowledged = numberToken(envelope?.code) === '0' && checkReceiptScope(envelope, target) &&
        Array.isArray(deleted) && deleted.length === 1 &&
        numberToken(deleted[0]) === id && (errors == null || Array.isArray(errors) && errors.length === 0);
      return receipt(acknowledged ? 'acknowledged' : 'unknown', auditId);
    } catch {
      return receipt('unknown');
    }
  }

  const marketing = {capabilities: async (input, options) => (await reviewedCatalog(input, options)).capabilities,
    listTemplates, prepare, createLayer, reconcileCreate, readLayer, deleteLayer};
  const standard = createStandardAdDriver({directory, env, clock, learned: learnedAdTemplates, readPrivate: privateConfig,
    loadConfig: signal => privateConfig(configFile, signal, decode)});
  return Object.fromEntries(Object.keys(marketing).map(method => [method, (input, options = {}) => {
    const scope = scopeOf(input);
    return (scope.edition === 'standard' ? standard : marketing)[method](input, options);
  }]));
}
