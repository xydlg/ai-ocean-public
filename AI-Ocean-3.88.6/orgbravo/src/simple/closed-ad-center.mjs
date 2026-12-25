import {hash} from 'node:crypto';
import {companies} from '../dashboard/company-accounts.mjs';
import {fail, fields, isId, isKey} from '../dashboard/managed-action-policy.mjs';
import {takeoverRequestId} from './anchor-takeover.mjs';
import {accountKey} from './center-sessions.mjs';
import {createClosedAdBook} from './closed-ad-book.mjs';
import {createClosedAdPlatform} from './closed-ad-platform.mjs';

const editions = ['standard', 'marketing'];
const scopeFields = ['id', 'revision', 'company', 'accountId', 'edition'];
const sameEdition = (a, b) => a.company === b.company && a.accountId === b.accountId && a.edition === b.edition;
const unchecked = {templates: [], capabilities: {available: false, canCreate: false, canRead: false, canDelete: false, canTest: false,
  code: 'unchecked', layers: [],
  reason: '请先读取本户本版的 Ocean 模板和操作能力'}};
const summaryText = value => typeof value === 'string' && value.length <= 256 && value.trim() === value &&
  value.length > 0 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
const templateRevision = value => summaryText(value) || Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const platformScope = ({company, accountId, edition}) => ({company, accountId, edition});

function inScope(scope, entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry) &&
    Object.entries(scope).every(([key, value]) => entry[key] === undefined || entry[key] === value);
}

function scopeOf(input) {
  const {id, revision, company, accountId, edition} = input;
  if (!isKey(id) || !Number.isSafeInteger(revision) || revision < 1) fail('需要当前主播和版本');
  if (!companies.includes(company) || !isId(accountId) || !editions.includes(edition)) fail('请选择企业、完整户号及投放版别');
  return {id, revision, company, accountId, edition};
}

function capabilityView(scope, data) {
  if (!inScope(scope, data)) fail('本户本版操作能力回执范围不符', 502);
  const canRead = data.canRead === true, canDelete = data.canDelete === true;
  const canCreate = data.available === true && data.canCreate === true && canRead;
  const canTest = canCreate && canDelete && data.canTest === true;
  return {...scope, available: canCreate, canCreate, canRead, canDelete, canTest,
    ...(typeof data.autonomousCreateByKey === 'boolean' && {autonomousCreateByKey: data.autonomousCreateByKey}),
    code: isKey(data.code) ? data.code : canCreate ? 'available' : 'unverified',
    reason: summaryText(data.reason) ? data.reason : canCreate ? null : '本户本版关闭创建及回读能力待核',
    testReason: summaryText(data.testReason) ? data.testReason : canTest ? null : '本户本版按原请求核对与回收测试广告的能力待核',
    layers: Array.isArray(data.layers) ? data.layers.filter(layer => ['project', 'promotion'].includes(layer)) : []};
}

function templateViews(scope, rows, canCreate) {
  if (!Array.isArray(rows)) fail('本户本版模板回执无效', 502);
  const ids = new Set();
  return rows.map(row => {
    if (!inScope(scope, row) || !summaryText(row.id) || ids.has(row.id)) fail('本户本版模板范围或标识无法核实', 502);
    ids.add(row.id);
    const revision = templateRevision(row.revision) ? row.revision : null;
    const learned = isId(row.sourceProjectId);
    const ready = !learned && row.ready === true && revision !== null;
    return {...scope, id: row.id, name: summaryText(row.name) ? row.name : row.id, revision, ready,
      ...(learned && {sourceProjectId: row.sourceProjectId,
        ...(scope.edition === 'marketing' && isId(row.sourcePromotionId) && {sourcePromotionId: row.sourcePromotionId}),
        ...(summaryText(row.sourceName) && {sourceName: row.sourceName})}),
      canCreate: canCreate && ready, reason: summaryText(row.reason) ? row.reason : null,
      budgetFen: nonnegative(row.budgetFen), budgetMode: summaryText(row.budgetMode) ? row.budgetMode : null,
      bidFen: nonnegative(row.bidFen), materialCount: nonnegative(row.materialCount)};
  });
}

export function createClosedAdCenter({directory, clock, platform = createClosedAdPlatform({directory, clock}), signal: lifetime,
  checkAccess, requireScope}) {
  const book = createClosedAdBook({directory, platform, clock});
  const accounts = new Map();
  const running = new Set();
  const testCreates = new Map();

  function revokeScope(account) {
    const state = accounts.get(accountKey(account));
    if (!state) return;
    const authority = state.authority;
    state.authority = new AbortController();
    authority.abort();
  }

  function forgetAccount(account) {
    const key = accountKey(account);
    accounts.get(key)?.authority.abort();
    accounts.delete(key);
  }

  async function withScope(scope, work, {signal, stillAllowed = () => true, authorize = () => true} = {}) {
    requireScope(scope);
    const key = accountKey(scope);
    let account = accounts.get(key);
    if (!account) {
      account = {authority: new AbortController(), catalogs: new Map()};
      accounts.set(key, account);
    }
    const active = AbortSignal.any([lifetime, account.authority.signal, ...(signal ? [signal] : [])]);
    function requireCurrent() {
      if (active.aborted || !stillAllowed()) fail('原授权或场次已变化，请按当前范围重新核对', 409);
      return requireScope(scope);
    }
    async function verify() {
      requireCurrent();
      if (await checkAccess({company: scope.company, accountId: scope.accountId, signal: active}, scope.id) !== true) {
        fail('当前企业的授权目录无法核实该户归属', 403);
      }
      requireCurrent();
    }
    async function checkAllowed(context) {
      if (context && (!sameEdition(context, scope) || context.anchorId !== undefined && context.anchorId !== scope.id)) return false;
      try {
        await verify();
        if (await authorize(context) !== true) return false;
        requireCurrent();
        return true;
      } catch { return false; }
    }
    const task = (async () => {
      await verify();
      const result = await work({signal: active, checkAllowed}, account);
      requireCurrent();
      return result;
    })();
    running.add(task);
    try { return await task; }
    finally { running.delete(task); }
  }

  function detail(anchorId, bindings) {
    const keys = new Set(bindings.map(accountKey));
    return {accounts: bindings.flatMap(({company, accountId}) => editions.map(edition => {
      const scope = {company, accountId, edition};
      return {...scope, ...(accounts.get(accountKey(scope))?.catalogs.get(edition) ?? unchecked)};
    })), operations: book.list({anchorId}).filter(item => keys.has(accountKey(item)))};
  }

  async function capabilities(scope, options, account) {
    let value;
    const target = platformScope(scope);
    try { value = capabilityView(target, await platform.capabilities(target, options)); }
    catch (error) {
      account.catalogs.delete(target.edition);
      throw error;
    }
    options.signal.throwIfAborted();
    const previous = account.catalogs.get(target.edition) ?? unchecked;
    account.catalogs.set(target.edition, {...previous, capabilities: value, templates: previous.templates.map(template =>
      ({...template, canCreate: template.ready && value.canCreate}))});
    return value;
  }

  async function catalogFor(scope, options, account) {
    const target = platformScope(scope);
    try {
      const data = await platform.listTemplates(target, options);
      if (!await options.checkAllowed(target)) fail('当前企业的授权目录无法核实该户归属', 403);
      const capability = Array.isArray(data) ? await capabilities(scope, options, account) : capabilityView(target, data?.capabilities);
      const templates = templateViews(target, Array.isArray(data) ? data : data.templates, capability.canCreate);
      options.signal.throwIfAborted();
      const catalog = {templates, capabilities: capability};
      account.catalogs.set(scope.edition, catalog);
      return catalog;
    } catch (error) {
      account.catalogs.delete(target.edition);
      throw error;
    }
  }

  function operationFor(scope) {
    try { return book.get(scope); }
    catch (error) {
      if (error.status !== 404) throw error;
      return null;
    }
  }

  function stage(scope, intent) {
    return withScope(scope, async (authority, account) => {
      const existing = operationFor(intent);
      if (existing && (existing.purpose !== 'production' || existing.sessionId != null || existing.templateId !== intent.templateId ||
          existing.templateRevision !== intent.templateRevision)) {
        fail('原请求已绑定其他用途、场次或模板', 409);
      }
      const active = requireScope(scope).activeSession;
      if (existing && (active || existing.frozenSessionId != null ||
          !['blocked', 'ready', 'uncertain', 'awaiting_readback'].includes(existing.status))) return {operation: existing};
      if (active) fail('请在开播前准备关闭的正式广告', 409);
      const {capabilities: capability, templates} = await catalogFor(scope, authority, account);
      if (!capability.canCreate) fail(capability.reason, 403);
      const selected = templates.find(row => row.ready && row.id === intent.templateId && row.revision === intent.templateRevision);
      if (!selected) fail('请选择本户本版当前已审核的模板和固定版本', 409);
      if (!(selected.budgetFen > 0) || (selected.budgetMode && selected.budgetMode !== 'BUDGET_MODE_DAY')) {
        fail('正式备单的模板须有已核实的项目日预算', 409);
      }
      const options = {...authority, checkAllowed: async context => await authority.checkAllowed(context) &&
        !requireScope(scope).activeSession};
      return {operation: await book.create(intent, options)};
    });
  }

  async function command(action, input) {
    const isCatalog = action === 'ad-templates';
    const isStage = action === 'ad-stage';
    const isCreate = isStage || action === 'ad-create';
    fields(input, [...scopeFields, ...(isCatalog ? [] : ['requestId']),
      ...(isCreate ? ['templateId', 'templateRevision', 'purpose'] : [])]);
    const scope = scopeOf(input);
    const {company, accountId, edition} = scope;
    if (isCatalog) return withScope(scope, (options, account) => catalogFor(scope, options, account));
    if (!isKey(input.requestId)) fail('需要原建单请求编号');
    const operation = {anchorId: scope.id, company, accountId, edition, requestId: input.requestId};
    if (isCreate) {
      const purpose = isStage ? 'production' : 'test';
      if (input.purpose !== purpose) fail(isStage ? '开播前备广告须明确选择正式用途' : '此入口仅接受测试用途', 403);
      if (!summaryText(input.templateId) || !templateRevision(input.templateRevision)) fail('需要有效的模板及版本');
      const intent = {...operation, purpose, templateId: input.templateId, templateRevision: input.templateRevision};
      if (isStage) return stage(scope, intent);
      // Keep the first observation for matching requests until their authorized ledger entry takes over.
      const key = JSON.stringify(intent);
      let pending = testCreates.get(key);
      if (!pending) {
        pending = {generation: book.testCleanupGeneration(scope), requests: 0};
        testCreates.set(key, pending);
      }
      pending.requests += 1;
      try {
        return await withScope(scope, async (options, account) => {
          const capability = await capabilities(scope, options, account);
          if (!capability.canTest) fail(capability.reason ?? capability.testReason, 403);
          return {operation: await book.create(intent, {...options, expectedTestCleanupGeneration: pending.generation})};
        });
      } finally {
        pending.requests -= 1;
        if (pending.requests === 0) testCreates.delete(key);
      }
    }
    return withScope(scope, async (options, account) => {
      const original = book.get(operation);
      const cleanup = action === 'ad-cleanup';
      if (cleanup && original.purpose !== 'test') fail('只有测试广告可按原请求清理', 403);
      if (original.status === 'cleaned') return {operation: original};
      const capability = await capabilities(scope, options, account);
      if (!capability.canRead || cleanup && !capability.canDelete) fail(capability.reason ?? '本户本版回读或删除权限待核', 403);
      return {operation: await (cleanup ? book.cleanup(operation, options) : book.inspect(operation, options))};
    });
  }

  function verifyManagedGrant(input, options) {
    const scope = scopeOf(input);
    return withScope(scope, async (authority, account) => {
      const {capabilities: capability, templates} = await catalogFor(scope, authority, account);
      if (!capability.canCreate) fail(capability.reason, 403);
      const selected = templates.find(row => row.id === input.templateId && row.revision === input.templateRevision && row.ready);
      if (!selected) {
        fail('请选择本户本版当前已审核的模板和固定版本', 409);
      }
      if (input.takeoverBudgetFen !== undefined && selected.budgetFen !== input.takeoverBudgetFen) {
        fail('本场授权日预算须与已审核模板核对一致', 409);
      }
    }, options);
  }

  function autonomousCatalog(input, permission) {
    const scope = scopeOf(input);
    return withScope(scope, async (authority, account) => {
      const catalog = await catalogFor(scope, authority, account);
      const {templates} = catalog;
      const capabilities = catalog.capabilities.canCreate && catalog.capabilities.autonomousCreateByKey === false ?
        {...catalog.capabilities, canCreate: false, available: false, code: 'relay_needs_update',
          reason: '请更新本户受限中继以支持按原请求核实多笔自主建单'} :
        catalog.capabilities;
      const active = requireScope(scope).activeSession?.id;
      const pending = book.pendingAutonomous({...scope, anchorId: scope.id});
      const usable = capabilities.canCreate ? templates.filter(template => template.canCreate) : [];
      if (!pending) return {capabilities, templates: usable};
      const original = capabilities.canRead ? await book.inspect(pending, authority) : pending;
      if (original.status === 'verified') {
        if (original.sessionId === active && original.budgetFen > 0) {
          await book.freezeForSession({...original, expectedBudgetFen: original.budgetFen}, authority);
        }
        return {capabilities, templates: usable};
      }
      const canResume = original.sessionId === active && original.status === 'awaiting_readback' &&
        original.layers.some(layer => layer.createStatus === 'ready');
      const remaining = canResume ? usable.filter(template => template.id === original.templateId &&
        template.revision === original.templateRevision) : [];
      const reason = '本户本版建单 ' + original.requestId + ' 尚待按原请求核实';
      return {capabilities: {...capabilities, available: remaining.length > 0, canCreate: remaining.length > 0,
        code: 'pending_creation', reason},
        templates: remaining, pendingRequestId: original.requestId};
    }, permission);
  }

  function createAutonomous(input, permission) {
    const scope = scopeOf(input);
    const {sessionId, templateId, templateRevision: revision, evidenceKey} = input;
    if (!summaryText(sessionId) || !summaryText(evidenceKey) || !summaryText(templateId) || !templateRevision(revision)) {
      fail('需要本场、已核实的模板版本和本轮投放依据', 409);
    }
    const target = platformScope(scope);
    const requestId = 'auto-create-' + hash('sha256', JSON.stringify([scope.id, sessionId, scope.company,
      scope.accountId, scope.edition, templateId, revision, evidenceKey]));
    const operation = {...target, anchorId: scope.id, requestId, sessionId};
    return withScope(scope, async (authority, account) => {
      if (requireScope(scope).activeSession?.id !== sessionId) fail('本场已结束或已变化', 409);
      const options = {...authority, checkAllowed: async context => await authority.checkAllowed(context) &&
        requireScope(scope).activeSession?.id === sessionId};
      const previous = operationFor(operation);
      if (previous?.frozenSessionId === sessionId) return previous;
      const pending = book.pendingAutonomous(operation);
      if (pending && pending.requestId !== requestId) {
        let original = await book.inspect(pending, options);
        if (original.sessionId === sessionId && original.templateId === templateId && original.templateRevision === revision &&
            original.status === 'awaiting_readback' && original.layers.some(layer => layer.createStatus === 'ready')) {
          // Complete a known, still-unsent child under the original request key.
          const {templates} = await catalogFor(scope, options, account);
          if (templates.some(template => template.canCreate && template.id === templateId && template.revision === revision)) {
            original = await book.create(original, options);
          }
        }
        if (original.status === 'verified' && original.sessionId === sessionId && original.budgetFen > 0) {
          original = await book.freezeForSession({...pending, expectedBudgetFen: original.budgetFen}, options);
        }
        if (original.status === 'verified' && original.sessionId === sessionId && original.templateId === templateId &&
            original.templateRevision === revision) {
          return {...original, note: '已按上一笔原请求核实创建结果'};
        }
        fail(original.status === 'verified' ? '已按上一笔原请求核实创建结果，请按下一轮数据重新判断' :
          '本户本版的原建单请求待核实：' + original.requestId, 409);
      }
      const {capabilities, templates} = await catalogFor(scope, options, account);
      if (!capabilities.canCreate) fail(capabilities.reason, 403);
      if (capabilities.autonomousCreateByKey === false) fail('本户受限中继尚未支持按原请求核实多笔自主建单', 409);
      const selected = templates.find(template => template.canCreate && template.id === templateId && template.revision === revision);
      if (!selected) fail('所选模板当前不属于本户本版或修订已变化', 409);
      const created = await book.create({...operation, purpose: 'production', templateId, templateRevision: revision}, options);
      if (created.status !== 'verified' || !created.budgetFen) return created;
      return book.freezeForSession({...operation, expectedBudgetFen: selected.budgetFen ?? created.budgetFen}, options);
    }, permission);
  }

  function createProduction(input, permission) {
    const scope = scopeOf(input);
    const target = platformScope(scope);
    const {sessionId, templateId, templateRevision} = input;
    const requestId = takeoverRequestId(scope.id, sessionId, 'create_closed');
    if (requestId !== input.requestId) fail('原请求键与本场关闭建单授权不符', 409);
    const operation = {...target, anchorId: scope.id, requestId, sessionId};
    return withScope(scope, async (authority, account) => {
      const capability = await capabilities(scope, authority, account);
      if (!capability.canCreate) fail(capability.reason, 403);
      const created = await book.create({...operation, purpose: 'production', templateId, templateRevision}, authority);
      if (input.takeoverBudgetFen === undefined || created.status !== 'verified' || created.frozenSessionId === sessionId) return created;
      return book.freezeForSession({...operation, expectedBudgetFen: input.takeoverBudgetFen}, authority);
    }, permission);
  }

  function freezeTakeover(input, permission) {
    const scope = scopeOf(input);
    const {sessionId, requestId, projectId, promotionId, budgetFen} = input;
    const request = {...platformScope(scope), anchorId: scope.id, requestId, sessionId};
    return withScope(scope, async authority => {
      const operation = operationFor(request);
      const conflict = book.testObjectConflict(scope, projectId, promotionId);
      if (conflict === 'pending') fail('请先核对本户同版的测试请求', 409);
      if (conflict) {
        fail('原请求属于测试用途，本场接管需要已核实的正式广告', 409);
      }
      if (!operation || operation.purpose !== 'production' || operation.projectId !== projectId || operation.promotionId !== promotionId ||
          operation.sessionId != null && operation.sessionId !== sessionId ||
          operation.frozenSessionId != null && operation.frozenSessionId !== sessionId) {
        fail('本场只能接管按原请求核实的正式新广告，完整父子 ID 须一致', 409);
      }
      if (!operation.frozenSessionId && (operation.status !== 'verified' || operation.budgetFen !== budgetFen)) {
        fail('请先核实父子广告关闭状态和实际日预算', 409);
      }
      const frozen = await book.freezeForSession({...request, expectedBudgetFen: budgetFen}, authority);
      if (frozen.frozenSessionId !== sessionId || frozen.budgetFen !== budgetFen) fail('本场授权日预算与独立回读不符', 409);
      return frozen;
    }, permission);
  }

  function testExclusions(bindings) {
    return bindings.map(({company, accountId}) => ({company, accountId,
      standard: book.testExclusions({company, accountId, edition: 'standard'}),
      marketing: book.testExclusions({company, accountId, edition: 'marketing'})}));
  }

  function openingProjects(entries, testScope) {
    const exclusions = testScope && new Map(testScope.map(account => [accountKey(account), account.standard]));
    return entries.map(entry => {
      const {blocked, projectIds} = exclusions?.get(accountKey(entry)) ?? book.testExclusions({...entry, edition: 'standard'});
      if (blocked) return {...entry, projectIds: []};
      if (!projectIds.length) return entry;
      const excluded = new Set(projectIds);
      return {...entry, projectIds: entry.projectIds.filter(id => !excluded.has(id))};
    });
  }

  function takeoverEvidence(anchorId, sessionId, bindings) {
    if (!sessionId) return [];
    return bindings.flatMap(({company, accountId}) => book.frozenForSession({anchorId, company, accountId, sessionId})
      .flatMap(operation => {
        const {edition, requestId, projectId, promotionId, budgetFen, verifiedAt, purpose, layers} = operation;
        if (purpose !== 'production' || operation.status !== 'verified' || operation.frozenSessionId !== sessionId ||
            !Number.isSafeInteger(budgetFen) || budgetFen <= 0 || !Number.isSafeInteger(verifiedAt) || !isId(projectId) ||
            !layers.length || !layers.every(layer => layer.enabled === false)) return [];
        if (book.testObjectConflict({company, accountId, edition}, projectId, promotionId)) return [];
        return [{company, accountId, edition, sessionId, requestId, projectId, ...(promotionId && {promotionId}),
          budgetFen, verifiedAt, enabled: false, testing: false}];
      }));
  }

  function controlProduction(input, permission, runControl) {
    const scope = scopeOf(input);
    const {sessionId, requestId} = input;
    return withScope(scope, async authority => {
      const operation = book.frozenForSession({anchorId: scope.id, company: scope.company,
        accountId: scope.accountId, sessionId}).find(row => row.requestId === requestId && row.edition === scope.edition);
      if (!operation) fail('未找到本场已核实的正式新广告', 409);
      if (!await authority.checkAllowed(platformScope(scope))) fail('本场接管授权或投放证据已变化', 409);
      return runControl({...operation, originSessionId: operation.sessionId, sessionId}, {signal: authority.signal,
        checkAllowed: () => authority.checkAllowed(platformScope(scope))});
    }, permission);
  }

  return {command, detail, forgetAccount, revokeScope, verifyManagedGrant, autonomousCatalog, createAutonomous,
    createProduction, freezeTakeover, controlProduction,
    openingProjects, takeoverEvidence, testExclusions, async close() {
    for (const {authority} of accounts.values()) authority.abort();
    await Promise.allSettled([...running]);
    book.close();
  }};
}
