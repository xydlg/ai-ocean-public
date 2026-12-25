import {isDeepStrictEqual} from 'node:util';
import {ambiguousCentYuan} from '../observation/api-daily.mjs';
import {isMarketingNumericId as exactId} from './identifiers.mjs';

// Matches the Ocean Watch SDK adapter at 897b377ef25f16299dd1cbcd58e79d1ffe95be99.
const api = '/open_api/v3.0/';
const operations = {
  project_status: {objectType:'project', route:'status', field:'opt_status', unit:'status'},
  promotion_status: {objectType:'promotion', route:'status', field:'opt_status', unit:'status'},
  promotion_budget: {objectType:'promotion', route:'budget', field:'budget', unit:'yuan'},
  promotion_bid: {objectType:'promotion', route:'bid', field:'bid', unit:'yuan'},
  project_roi: {objectType:'project', route:'roigoal', field:'roi_goal', readField:'delivery_setting', unit:'ratio'},
};
const wireNumbers = new Set(['advertiser_id','project_id','promotion_id','budget','bid','roi_goal']);
const intentFields = new Set(['channel','edition','kind','advertiserId','unit','rows','read','write']);
const objectFields = new Set(['channel','edition','advertiserId','objectType','objectId','expected','target']);
const pageSize = 100;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const switchValue = value => value === 'ENABLE' || value === 'DISABLE';
const knownFields = (value, fields) => Reflect.ownKeys(value).every(key => fields.has(key));
const marketingEdition = value => (value.channel === undefined || value.channel === 'marketing') &&
  (value.edition === undefined || value.edition === 'marketing');

function requireValue(condition, message) {
  if (!condition) throw new TypeError(message);
}

function normalizedDecimal(whole, fraction) {
  const integer = whole.replace(/^0+(?=\d)/u,'');
  const fractional = fraction.replace(/0+$/u,'');
  return fractional ? integer+'.'+fractional : integer;
}

function inputValue(value, kind, operation, target) {
  if (operation.unit === 'status') {
    requireValue(switchValue(value), '巨量营销开关值须为 ENABLE 或 DISABLE');
    return value;
  }
  const match = typeof value === 'string' && /^(\d{1,14})(?:\.(\d{1,2}))?$/u.exec(value);
  requireValue(match, '巨量营销金额或 ROI 须为最多两位小数的十进制字符串');
  const decimal = normalizedDecimal(match[1],match[2] ?? '');
  if (target) {
    requireValue(decimal !== '0' && Number(decimal) < ambiguousCentYuan,
      '巨量营销目标值须大于零且能分辨相邻百分位');
    if (kind === 'promotion_bid') requireValue(Number(decimal) <= 10000, '巨量营销单元出价须在 0.01 至 10000 元之间');
  }
  return decimal;
}

function readValue(value, operation) {
  if (operation.unit === 'status') return switchValue(value) ? value : null;
  const match = typeof value === 'string' && value.length <= 80 &&
    /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/u.exec(value);
  if (!match || !Number.isFinite(Number(value))) return null;
  const exponent = Number(match[3] ?? 0);
  if (Math.abs(exponent) > 324) return null;
  const digits = match[1]+(match[2] ?? '');
  const decimalPoint = match[1].length+exponent;
  return decimalPoint < 1
    ? normalizedDecimal('0','0'.repeat(-decimalPoint)+digits)
    : normalizedDecimal(digits.slice(0,decimalPoint).padEnd(decimalPoint,'0'),digits.slice(decimalPoint));
}

function readRequest(advertiserId, operation, rows) {
  const {objectType, field, readField = field} = operation;
  return Object.freeze({method:'GET', path:api+objectType+'/list/', query:Object.freeze({
    advertiser_id:advertiserId,
    fields:JSON.stringify(['advertiser_id',objectType+'_id',readField]),
    filtering:JSON.stringify({ids:rows.map(({objectId}) => JSON.rawJSON(objectId))}),
    page:'1', page_size:String(pageSize),
  })});
}

function writeRequest(advertiserId, operation, rows) {
  const {objectType, route, field, unit} = operation;
  return Object.freeze({method:'POST', path:api+objectType+'/'+route+'/update/', body:JSON.stringify({
    advertiser_id:JSON.rawJSON(advertiserId),
    data:rows.map(({objectId,target}) => ({
      [objectType+'_id']:JSON.rawJSON(objectId),
      [field]:unit === 'status' ? target : JSON.rawJSON(target),
    })),
  })});
}

/** Prepare a Marketing mutation using the original decimal string IDs and explicit input unit. */
export function buildMarketingMutation(input) {
  requireValue(record(input) && input.channel === 'marketing' && marketingEdition(input), '此接口仅支持巨量营销版');
  requireValue(knownFields(input,intentFields),'巨量营销意图含未识别字段');
  const {channel, kind, advertiserId, unit, rows} = input;
  requireValue(typeof kind === 'string' && Object.hasOwn(operations,kind), '此巨量营销设置尚未接入官方 API');
  const operation = operations[kind];
  requireValue(exactId(advertiserId) && unit === operation.unit, '需要完整户号及与动作一致的明确单位');
  requireValue(Array.isArray(rows) && rows.length >= 1 && rows.length <= 10, '巨量营销动作须包含 1 至 10 条同户对象');
  const ids = new Set();
  const normalized = Array.from(rows,row => {
    requireValue(record(row) && row.advertiserId === advertiserId && row.objectType === operation.objectType &&
      marketingEdition(row) && exactId(row.objectId), '巨量营销对象须为同户同版且具有正确对象类型与完整 ID');
    requireValue(knownFields(row,objectFields),'巨量营销对象含未识别字段');
    requireValue(!ids.has(row.objectId), '巨量营销动作包含重复对象 ID');
    ids.add(row.objectId);
    return Object.freeze({advertiserId, objectType:operation.objectType, objectId:row.objectId,
      expected:inputValue(row.expected,kind,operation,false), target:inputValue(row.target,kind,operation,true)});
  });
  const read = readRequest(advertiserId,operation,normalized);
  const write = writeRequest(advertiserId,operation,normalized);
  if (Object.hasOwn(input,'read') || Object.hasOwn(input,'write')) {
    requireValue(isDeepStrictEqual(input.read,read) && isDeepStrictEqual(input.write,write),
      '巨量营销请求描述须与原始意图生成的请求一致');
  }
  return Object.freeze({channel, kind, advertiserId, unit, rows:Object.freeze(normalized),read,write});
}

const scope = ({channel,kind,advertiserId,unit}) => ({channel,kind,advertiserId,unit});
const requestId = envelope => typeof envelope.request_id === 'string' && /^[\w.-]{1,128}$/u.test(envelope.request_id)
  ? envelope.request_id : null;
const ownerMatches = (value, advertiserId) => !Object.hasOwn(value,'advertiser_id') || value.advertiser_id === advertiserId;
const clientMatchesScope = (client,advertiserId) => client?.advertiserId === advertiserId && marketingEdition(client);
const readError = (code,message) => Object.assign(new Error(message),{code});

function envelopeFrom(response) {
  requireValue(Number.isInteger(response?.status) && response.status >= 200 && response.status < 300 &&
    typeof response.body === 'string' && response.body.length <= 1_000_000, '巨量营销响应不可用');
  // The SDK models IDs as int64. Keep the original numeric token before JavaScript rounds it.
  const envelope = JSON.parse(response.body,function(key,value,context) {
    return typeof value === 'number' && (wireNumbers.has(key) || Array.isArray(this)) ? context.source : value;
  });
  requireValue(record(envelope) && Number.isSafeInteger(envelope.code), '巨量营销响应缺少有效业务代码');
  return envelope;
}

function readRows(envelope, mutation, operation) {
  const {advertiserId, rows} = mutation;
  const data = envelope.data;
  const page = data?.page_info;
  const list = data?.list ?? [];
  requireValue(record(data) && ownerMatches(envelope,advertiserId) && ownerMatches(data,advertiserId) &&
    page?.page === 1 && page.page_size === pageSize && Array.isArray(list) && list.length <= rows.length &&
    page.total_number === list.length && (page.total_page === 1 || (!list.length && page.total_page === 0)),
  '巨量营销读回的广告户或分页范围无效');
  const snapshots = new Map(rows.map(({objectId}) => [objectId,null]));
  const {objectType, field, readField} = operation;
  for (const item of list) {
    const objectId = item?.[objectType+'_id'];
    requireValue(record(item) && snapshots.has(objectId) && snapshots.get(objectId) === null && item.advertiser_id === advertiserId,
      '巨量营销读回的对象归属、ID 或唯一性无法核实');
    const value = readValue(readField ? item[readField]?.[field] : item[field],operation);
    snapshots.set(objectId,{value,...(value === null && {reason:'value_unavailable'})});
  }
  return rows.map(({objectId}) => ({advertiserId, objectType, objectId,
    ...(snapshots.get(objectId) ?? {value:null,reason:'object_not_returned'}),
  }));
}

async function readScopedMutation(client, mutation, signal) {
  const {advertiserId, kind} = mutation;
  if (!clientMatchesScope(client,advertiserId) || typeof client.read !== 'function') {
    throw readError('read_capability_missing','需要与意图同户的巨量营销 API 只读连接');
  }
  signal?.throwIfAborted();
  let response;
  try { response = await client.read(mutation.read,{signal}); }
  catch { throw readError('read_transport_failed','巨量营销 API 读取失败'); }
  signal?.throwIfAborted();
  try {
    const envelope = envelopeFrom(response);
    if (envelope.code === 0) return {...scope(mutation), requestId:requestId(envelope),
      rows:readRows(envelope,mutation,operations[kind])};
  } catch {
    throw readError('invalid_read_response','巨量营销 API 读回的范围、对象或响应无法核实');
  }
  throw readError('platform_read_rejected','巨量营销 API 拒绝了该读取请求');
}

/** The injected client fetches current values for one advertiser and returns {status, body} with unparsed JSON text. */
export async function readMarketingMutation(client, input, {signal} = {}) {
  return readScopedMutation(client,buildMarketingMutation(input),signal);
}

function parseReceipt(response, mutation, rows) {
  const unverified = {dispatchState:'unknown', requestId:null, platformCode:null, outcomes:new Map()};
  try {
    const envelope = envelopeFrom(response);
    const {advertiserId, kind} = mutation;
    const {objectType} = operations[kind];
    const data = envelope.data;
    requireValue(ownerMatches(envelope,advertiserId) && (!record(data) || ownerMatches(data,advertiserId)),
      '巨量营销回执广告户不符');
    unverified.requestId = requestId(envelope);
    unverified.platformCode = envelope.code;
    // An overall business error is insufficient evidence about individual writes.
    if (envelope.code !== 0 && data == null) return {...unverified, dispatchState:'acknowledged'};

    const ids = data?.[objectType+'_ids'] ?? [];
    const errors = data?.errors ?? [];
    requireValue(record(data) && Array.isArray(ids) && Array.isArray(errors) &&
      ids.length+errors.length <= rows.length, '巨量营销分项回执无效');
    const outcomes = new Map(rows.map(({objectId}) => [objectId,null]));
    function addOutcome(objectId, outcome) {
      requireValue(outcomes.get(objectId) === null, '巨量营销分项回执包含重复或未提交的对象');
      outcomes.set(objectId,outcome);
    }
    for (const objectId of ids) addOutcome(objectId,'accepted');
    for (const error of errors) {
      requireValue(record(error) && ownerMatches(error,advertiserId), '巨量营销分项回执广告户不符');
      addOutcome(error[objectType+'_id'],'rejected');
    }
    return {...unverified, dispatchState:'acknowledged', outcomes};
  } catch {
    return unverified;
  }
}

const blocked = (row,reason) => ({...row,status:'blocked',reason});
const result = (mutation,status,rows,{
  dispatchState = 'not_sent', requestId = null, platformCode = null, preflightRequestId = null, readbackRequestId = null,
} = {}) => ({...scope(mutation),status,dispatchState,requestId,platformCode,preflightRequestId,readbackRequestId,rows});

function failedPreflight(mutation, reason, preflightRequestId) {
  const rows = mutation.rows.map(row => blocked({...row,observed:null},reason));
  return result(mutation,'blocked',rows,{preflightRequestId});
}

function preflightRows(rows, snapshots) {
  return rows.map((row,index) => {
    const {value, reason} = snapshots[index];
    const observed = {...row,observed:value};
    if (value === null) return blocked(observed,reason);
    if (value === row.target) return {...observed,status:'noop',reason:'target_already_observed'};
    if (value !== row.expected) return blocked(observed,'expected_value_changed');
    return {...observed,status:'ready'};
  });
}

async function readIfAvailable(client, mutation, signal) {
  try { return await readScopedMutation(client,mutation,signal); }
  catch { return null; }
}

function evaluatedRow(row, snapshot, outcome) {
  const observed = snapshot?.value ?? null;
  const evidence = {...row,observed,...(outcome && {platformOutcome:outcome})};
  if (outcome === 'rejected') return {...evidence,status:'failed',reason:'platform_rejected'};
  if (observed === row.target) return outcome === 'accepted'
    ? {...evidence,status:'completed',reason:'target_confirmed'}
    : {...evidence,status:'reconciled',reason:'target_observed'};
  return {...evidence,status:'unknown',
    reason:observed === null ? 'readback_unavailable' : 'target_unconfirmed'};
}

function resultStatus(rows) {
  const attempted = rows.filter(row => row.status !== 'noop');
  const observed = attempted.filter(row => row.status === 'completed' || row.status === 'reconciled');
  if (observed.length === attempted.length) return observed.some(row => row.status === 'reconciled') ? 'reconciled' : 'completed';
  if (observed.length) return 'partial';
  return attempted.every(row => row.status === 'failed') ? 'failed' : 'unknown';
}

/**
 * The caller's beforeWrite must atomically claim its durable original dispatch key and return true.
 * That key stays the same if the preflight eliminates rows that already match the target.
 * The caller serializes overlapping mutations across the final scope/originals check and POST.
 * The client sends the raw JSON body in one POST attempt with redirects and retries disabled.
 */
export async function submitMarketingMutation(client, input, {signal,beforeWrite} = {}) {
  const mutation = buildMarketingMutation(input);
  const preflight = await readIfAvailable(client,mutation,signal);
  if (!preflight) return failedPreflight(mutation,'preflight_read_failed');

  let preflightRequestId = preflight.requestId;
  const initialRows = preflightRows(mutation.rows,preflight.rows);
  let rows = initialRows;
  const stop = reason => result(mutation,'blocked',rows.map(row => row.status === 'ready' ? blocked(row,reason) : row),{preflightRequestId});
  if (rows.some(row => row.status === 'blocked')) return stop('batch_preflight_blocked');
  const pending = rows.filter(row => row.status === 'ready');
  if (!pending.length) return result(mutation,'noop',rows,{preflightRequestId});
  if (typeof client.write !== 'function' || typeof beforeWrite !== 'function') return stop('write_capability_missing');
  if (signal?.aborted) return stop('submission_cancelled');

  const operation = operations[mutation.kind];
  const outbound = Object.freeze(pending.map(row => Object.freeze(row)));
  const request = writeRequest(mutation.advertiserId,operation,outbound);
  const approval = Object.freeze({...scope(mutation),rows:outbound,request});
  let permitted;
  try { permitted = await beforeWrite(approval); }
  catch { permitted = false; }
  if (signal?.aborted) return stop('submission_cancelled');
  if (permitted !== true) return stop('write_permission_denied');
  if (!clientMatchesScope(client,mutation.advertiserId)) return stop('write_capability_missing');

  // The claim can wait on I/O. Recheck the entire batch before sending the approved payload.
  const confirmed = await readIfAvailable(client,mutation,signal);
  if (signal?.aborted) return stop('submission_cancelled');
  if (!confirmed) return failedPreflight(mutation,'preflight_recheck_failed',preflightRequestId);
  preflightRequestId = confirmed.requestId;
  rows = preflightRows(mutation.rows,confirmed.rows);
  if (rows.some(row => row.status === 'blocked')) return stop('batch_preflight_blocked');
  if (rows.every(row => row.status === 'noop')) return result(mutation,'noop',rows,{preflightRequestId});
  if (rows.some((row,index) => row.status !== initialRows[index].status)) return stop('preflight_write_set_changed');
  const write = client.write;
  if (!clientMatchesScope(client,mutation.advertiserId) || typeof write !== 'function') return stop('write_capability_missing');

  let response;
  try { response = await write.call(client,request,{signal}); }
  catch { /* A transport failure after invocation leaves dispatch uncertain. */ }
  const receipt = parseReceipt(response,mutation,outbound);
  const readback = await readIfAvailable(client,{...mutation,rows:outbound,
    read:readRequest(mutation.advertiserId,operation,outbound)},signal);
  const byId = new Map((readback?.rows ?? []).map(row => [row.objectId,row]));
  const verified = rows.map(row => row.status === 'noop' ? row :
    evaluatedRow(row,byId.get(row.objectId),receipt.outcomes.get(row.objectId)));
  return result(mutation,resultStatus(verified),verified,{...receipt,preflightRequestId,readbackRequestId:readback?.requestId});
}

/** Read the current target after an uncertain dispatch. */
export async function reconcileMarketingMutation(client, input, {signal} = {}) {
  const mutation = buildMarketingMutation(input);
  const readback = await readIfAvailable(client,mutation,signal);
  const rows = mutation.rows.map((row,index) => evaluatedRow(row,readback?.rows[index]));
  return result(mutation,resultStatus(rows),rows,{dispatchState:'unknown',readbackRequestId:readback?.requestId});
}
