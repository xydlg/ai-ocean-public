import {hash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {join} from 'node:path';
import {isMarketingNumericId as exactId} from '../marketing/identifiers.mjs';
import {isPrivateFile, privateDirectory} from '../runtime/private-db.mjs';
import {positiveFen} from '../simple/marketing-batch-preview.mjs';
import {handle} from './ocean-data.mjs';
import {readBounded, socketTarget, validOceanGrant} from './ocean-transport.mjs';
import {hasFields, isAccountId, isFingerprint, isTemplateId, parseServerJson} from './server-config.mjs';
import {orgbravoAppId} from './spi-protocol.mjs';

export const tokenKey = 'AI_OCEAN_CLOSED_AD_ORGBRAVO_TOKEN';
export const deliverySocket = '/run/oe-delivery-orgbravo.sock';
const maxBytes = 2 * 1024 * 1024;
const positive = value => Number.isSafeInteger(value) && value > 0;
const validMoney = item => positive(item.budgetFen) && (item.bidFen === null || positive(item.bidFen));
const sameMoney = (item, other) => item.budgetFen === other.budgetFen && item.bidFen === other.bidFen;
const scopeKeys = ['company', 'accountId', 'edition'];
export const matchesScope = (input, scope) => scopeKeys.every(key => input?.[key] === scope[key]);
export const digest = values => hash('sha256', JSON.stringify(values));

export function requireCreation(ok) {
  if (!ok) throw new Error('企业乙关闭创建的范围、模板或平台能力未核实');
}

export async function creationCredential(loopback, now, deadline) {
  const path = await socketTarget(loopback?.socketPath ?? deliverySocket);
  requireCreation(loopback === null || path !== deliverySocket);
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2000)]);
  const socket = createConnection({path, signal});
  try {
    const bytes = await readBounded(socket, 16384);
    const grant = parseServerJson(bytes);
    if (typeof grant.app_id === 'number') grant.app_id = exactJSON(bytes).app_id;
    const valid = () => validOceanGrant(grant, orgbravoAppId, now());
    requireCreation(valid());
    return {value: grant.access_token, valid};
  } finally { socket.destroy(); }
}

export function scopeOf(input) {
  const {company = 'orgbravo', accountId, edition, awemeId} = input;
  requireCreation(company === 'orgbravo' && exactId(accountId) && ['standard', 'marketing'].includes(edition) && handle(awemeId));
  return {company, accountId, edition};
}

export function intentOf(input) {
  const scope = scopeOf(input);
  const {requestId, roomId, anchorId, awemeId, templateId, fingerprint, budgetFen, bidFen} = input;
  requireCreation([requestId, roomId, anchorId].every(isAccountId) && isTemplateId(templateId) &&
    isFingerprint(fingerprint) && validMoney(input) && (input.enabled === undefined || input.enabled === false));
  return {...scope, requestId, roomId, anchorId, awemeId, templateId, fingerprint, budgetFen, bidFen};
}

async function privateBytes(filename, signal) {
  signal.throwIfAborted();
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    requireCreation(isPrivateFile(filename, before) && before.size > 0 && before.size <= maxBytes && !(before.mode & 0o111));
    const bytes = Buffer.alloc(before.size + 1);
    const {bytesRead} = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    requireCreation(bytesRead === before.size && before.ctimeMs === after.ctimeMs && before.size === after.size);
    signal.throwIfAborted();
    return bytes.subarray(0, bytesRead);
  } finally { await file.close(); }
}

export function exactJSON(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  parseServerJson(data);
  return JSON.parse(data.toString('utf8'), (_, value, ctx) => typeof value === 'number' ? ctx.source : value);
}

export function awemeMatches(object, expected) {
  const native = object?.native_setting;
  return native?.aweme_id === expected &&
    (native.aweme_setting_type === undefined || native.aweme_setting_type === 'SINGLE') &&
    (native.aweme_ids === undefined || Array.isArray(native.aweme_ids) && native.aweme_ids.length === 1 &&
      native.aweme_ids[0] === expected);
}

export function deliveryMatches(object, expected) {
  const settings = object?.delivery_setting;
  if (settings?.budget_mode !== 'BUDGET_MODE_DAY' || positiveFen(settings.budget) !== expected.budgetFen) return false;
  return expected.bidFen === null ? settings.bid_type === 'NO_BID' && settings.cpa_bid == null :
    [undefined, 'CUSTOM'].includes(settings.bid_type) && positiveFen(settings.cpa_bid) === expected.bidFen;
}

function reviewedPair(row, accountId) {
  const {project_payload: project, promotion_payload: promotion, selected_plan_template: selected} = row.preview ?? {};
  if (row.preview?.mode !== 'dry_run' || !deliveryMatches(project, row) || !awemeMatches(promotion, row.awemeId) ||
      promotion.delivery_setting !== undefined ||
      selected?.bindings?.aweme_id !== undefined && selected.bindings.aweme_id !== row.awemeId) return false;
  const allowed = ['budget_mode', 'budget', 'budget_optimize_switch', 'bid_type', 'cpa_bid'];
  if (Object.keys(project.delivery_setting).some(key => /bid|budget/u.test(key) && !allowed.includes(key))) return false;
  return [project, promotion].every(item => item.advertiser_id === accountId && item.operation === 'DISABLE' &&
    (item.native_setting === undefined || awemeMatches(item, row.awemeId)) && !Object.hasOwn(item, 'opt_status') &&
    !Object.hasOwn(item, 'enabled') && (item.aweme_id === undefined || item.aweme_id === row.awemeId));
}

function validAccount(account) {
  const fields = account?.edition === 'standard' ? ['verifiedDriver'] : ['tokenEnv', 'authorization'];
  if (!hasFields(account, [...scopeKeys, 'templates', ...fields], []) || account.company !== 'orgbravo' ||
      !exactId(account.accountId) || !Array.isArray(account.templates) || account.templates.length > 256) return false;
  if (account.edition === 'standard') {
    const driver = account.verifiedDriver;
    return isFingerprint(driver?.sha256) && (hasFields(driver, ['sha256'], []) ||
      hasFields(driver, ['sha256', 'appId', 'tokenEnv'], []) && driver.appId === orgbravoAppId &&
      [tokenKey, 'AI_OCEAN_CLOSED_AD_STANDARD_TOKEN'].includes(driver.tokenEnv));
  }
  return account.edition === 'marketing' && account.tokenEnv === tokenKey &&
    hasFields(account.authorization, ['appId', 'verifiedAt', 'expiresAt', 'permissions', 'evidence'], []) &&
    account.authorization.appId === orgbravoAppId;
}

export async function loadApproval(directory, scope, signal) {
  requireCreation(privateDirectory(directory));
  const configFile = join(directory, 'creation.json');
  const bytes = await privateBytes(configFile, signal);
  const config = parseServerJson(bytes);
  requireCreation(hasFields(config, ['version', 'mode', 'accounts'], []) && config.version === 1 &&
    ['execute', 'read'].includes(config.mode) && Array.isArray(config.accounts) && config.accounts.length <= 1024 &&
    config.accounts.every(validAccount));
  const matches = config.accounts.filter(item => matchesScope(item, scope));
  requireCreation(matches.length === 1);
  const account = matches[0];
  const marketing = scope.edition === 'marketing';
  const fields = ['id', 'awemeId', 'budgetFen', 'bidFen', 'reviewedRevision'];
  if (marketing) fields.push('name', 'preview');
  const previews = marketing && exactJSON(bytes).accounts[config.accounts.indexOf(account)].templates;
  const templates = new Map();
  for (const [index, item] of account.templates.entries()) {
    requireCreation(hasFields(item, fields, []) && isTemplateId(item.id) && !templates.has(item.id) &&
      handle(item.awemeId) && validMoney(item) && isFingerprint(item.reviewedRevision));
    if (marketing && !reviewedPair({...item, preview: previews[index].preview}, scope.accountId)) continue;
    templates.set(item.id, item);
  }
  let source;
  async function readDriver() {
    const folder = join(directory, 'closed-ad-drivers');
    requireCreation(privateDirectory(folder));
    const code = await privateBytes(join(folder, 'orgbravo-' + scope.accountId + '-standard.mjs'), signal);
    requireCreation(hash('sha256', code) === account.verifiedDriver.sha256);
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(code);
  }
  if (!marketing) source = await readDriver();
  const confirm = async () => {
    requireCreation(privateDirectory(directory) && bytes.equals(await privateBytes(configFile, signal)));
    if (!marketing) requireCreation(source === await readDriver());
  };
  return {scope, account, templates, directory, configFile, mode: config.mode, source, confirm};
}

export function templateFingerprint({scope, account}, {templateId, awemeId, budgetFen, bidFen}, revision) {
  const driver = account.verifiedDriver;
  return digest([scope, templateId, awemeId, revision, budgetFen, bidFen, driver?.sha256 ?? null, driver?.tokenEnv ?? null]);
}

export function approvedCards(approval, catalog, awemeId) {
  const {scope, templates, mode} = approval;
  const {capabilities, templates: candidates} = catalog;
  requireCreation(mode === 'execute' && matchesScope(capabilities, scope) && capabilities.canCreate === true &&
    capabilities.canRead === true && Array.isArray(candidates) && candidates.length <= 320);
  const seen = new Set();
  const cards = [];
  for (const row of candidates) {
    requireCreation(matchesScope(row, scope) && !seen.has(row.id));
    seen.add(row.id);
    const item = templates.get(row.id);
    if (!item || item.awemeId !== awemeId || row.ready !== true || row.revision !== item.reviewedRevision ||
        !sameMoney(item, row) || row.budgetMode !== 'BUDGET_MODE_DAY' ||
        scope.edition === 'standard' && row.awemeId !== awemeId ||
        typeof row.name !== 'string' || !row.name.trim() || row.name.length > 128 || /[\p{C}]/u.test(row.name)) continue;
    const {id: templateId, name, budgetFen, bidFen} = row;
    const fingerprint = templateFingerprint(approval, {templateId, awemeId, budgetFen, bidFen}, item.reviewedRevision);
    cards.push({templateId, name, fingerprint, budgetFen, bidFen});
  }
  return cards;
}
