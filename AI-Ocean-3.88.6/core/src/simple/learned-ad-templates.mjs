import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, opendir} from 'node:fs/promises';
import {join} from 'node:path';
import {isMarketingNumericId as exactId} from '../marketing/identifiers.mjs';
import {isPrivateFile, privateDirectory} from '../runtime/private-db.mjs';
import {positiveFen} from './marketing-batch-preview.mjs';

const maxEntries = 64;
const maxFileBytes = 2 * 1024 * 1024;
const maxCatalogBytes = 8 * 1024 * 1024;
const safeName = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= 256 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);

function verifiedLayer(layer, scope) {
  const source = layer?.source;
  if (!source || !safeName(layer.key) ||
      ['combined', 'project', 'ad', 'premium'].includes(layer.key) && layer.key !== source.level ||
      !Array.isArray(layer.fields) || layer.fields.some(field => !field || typeof field.key !== 'string') ||
      source.company !== undefined && source.company !== scope.company ||
      source.accountId !== scope.accountId || source.accountIdVerified !== true || source.visibleAccountId !== scope.accountId ||
      source.formMode !== 'edit' || !exactId(source.projectId)) return false;
  const url = URL.parse(source.url);
  if (!url || url.origin !== 'https://ad.oceanengine.com' || url.username || url.password) return false;
  const query = url.searchParams;
  const keys = ['aadvid', 'project_id', 'promotion_id', 'is_create', 'is_update', 'is_select'];
  if (keys.some(key => query.getAll(key).length > 1) || query.get('aadvid') !== scope.accountId ||
      query.get('is_create') === '1' || query.get('is_select') === '1') return false;
  const identityFields = {accountId: source.accountId, projectId: source.projectId, promotionId: source.promotionId};
  if (layer.fields.some(field => field.state === 'known' && Object.hasOwn(identityFields, field.key) &&
      field.value !== identityFields[field.key])) return false;

  const path = url.pathname.replace(/\/$/u, '');
  if (scope.edition === 'standard') {
    const route = /^\/ad\/web\/std\/(?:ad|project)\/(?:update|edit)(?:\/(\d+))?$/u.exec(path);
    return source.version === 'zhiqing' && source.level === 'combined' && route &&
      (route[1] ?? query.get('project_id')) === source.projectId &&
      (!query.has('project_id') || query.get('project_id') === source.projectId);
  }
  if (source.version !== 'legacy' || query.get('is_update') !== '1' ||
      query.get('project_id') !== source.projectId) return false;
  if (source.level === 'project') return path === '/superior/create-project' && !query.has('promotion_id');
  return source.level === 'ad' && path === '/superior/ads' && exactId(source.promotionId) &&
    query.get('promotion_id') === source.promotionId && source.parentProjectIdVerified === true &&
    source.visibleParentProjectId === source.projectId;
}

function fieldValue(layer, key, role) {
  const rows = layer?.fields.filter(field => field.key === key) ?? [];
  const row = rows[0];
  return rows.length === 1 && row.state === 'known' && (!role || row.role === role) ? row.value : null;
}

function moneyField(layer, key) {
  const value = fieldValue(layer, key, 'config');
  return typeof value === 'string' || typeof value === 'number' ? positiveFen(String(value)) : null;
}

function videoCount(layer) {
  const value = fieldValue(layer, 'videoCount');
  const observed = typeof value === 'number' || typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : null;
  const count = Number.isSafeInteger(observed) && observed >= 0 ? observed : null;
  if (layer?.coverage?.videos !== 'complete' || !Array.isArray(layer.videos)) return count;
  return count === null || count === layer.videos.length ? layer.videos.length : null;
}

function learnedSummary(buffer, scope) {
  const doc = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer));
  if (doc?.schema !== 'oceanengine-ad-template/v1' || !safeName(doc.name) ||
      !Array.isArray(doc.layers) || !doc.layers.length || doc.layers.length > 2 ||
      !doc.layers.every(layer => verifiedLayer(layer, scope))) return null;
  const byLevel = new Map(doc.layers.map(layer => [layer.source.level, layer]));
  const sourceProjectId = doc.layers[0].source.projectId;
  if (byLevel.size !== doc.layers.length || doc.layers.some(layer => layer.source.projectId !== sourceProjectId)) return null;
  const project = byLevel.get('combined') ?? byLevel.get('project');
  const creative = byLevel.get('combined') ?? byLevel.get('ad');
  const source = (creative ?? project).source;
  const sourceName = [source.entityName, source.projectName, project?.source.projectName].find(safeName);
  const revision = createHash('sha256').update(buffer).digest('hex');
  const budgetFen = moneyField(project, 'budget');
  return {...scope, id: 'learned-' + revision, name: doc.name, revision, ready: false,
    reason: '已从本户广告编辑页学习，仅供查看。正式建单须使用已审核的关闭发布模板。',
    sourceProjectId, ...(byLevel.has('ad') && {sourcePromotionId: source.promotionId}), ...(sourceName && {sourceName}),
    budgetFen, budgetMode: budgetFen !== null ? 'BUDGET_MODE_DAY' : null, bidFen: moneyField(project, 'bid'),
    materialCount: videoCount(creative)};
}

/** Only explicit account/edition imports are scanned. Capture attachments and URLs never leave the service. */
export async function learnedAdTemplates(directory, scope, signal) {
  const templates = [];
  let remaining = maxCatalogBytes;
  try {
    if (!privateDirectory(directory)) return [];
    let path = directory;
    for (const child of ['learned-ad-templates', scope.company, scope.accountId, scope.edition]) {
      path = join(path, child);
      if (!privateDirectory(path)) return [];
    }
    const entries = await opendir(path);
    let seen = 0;
    for await (const entry of entries) {
      signal?.throwIfAborted();
      if (++seen > maxEntries || remaining <= 0) break;
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      let file;
      try {
        const filename = join(path, entry.name);
        file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await file.stat();
        if (stat.size > Math.min(remaining, maxFileBytes) || stat.size === 0 || !isPrivateFile(filename, stat)) continue;
        remaining -= stat.size;
        const buffer = Buffer.alloc(stat.size + 1);
        const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== stat.size) continue;
        const row = learnedSummary(buffer.subarray(0, bytesRead), scope);
        if (row) templates.push(row);
      } catch {
        signal?.throwIfAborted();
      } finally {
        await file?.close();
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
}
