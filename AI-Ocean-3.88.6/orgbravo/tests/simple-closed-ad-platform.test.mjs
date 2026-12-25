import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdBook} from '../src/simple/closed-ad-book.mjs';
import {createClosedAdPlatform, marketingPreviewRevision} from '../src/simple/closed-ad-platform.mjs';

const clock = () => Date.parse('2026-12-09T02:00:00Z');
const scope = {company: 'orgbravo', accountId: '987654321098765432', edition: 'marketing'};
const projectId = '987654321098765433';
const promotionId = '987654321098765434';
const existingId = '987654321098765435';
const templateId = 'offline-template';
const origin = 'https://api.oceanengine.com';
const tokenEnv = 'AI_OCEAN_CLOSED_AD_TEST_TOKEN';
const number = JSON.rawJSON;
const exact = text => JSON.parse(text, (_key, value, context) => typeof value === 'number' ? context.source : value);
const path = (layer, action) => `/open_api/v3.0/${layer}/${action}/`;
const permissions = ['project', 'promotion'].flatMap(layer => [
  `GET ${path(layer, 'list')}`, `POST ${path(layer, 'create')}`, `POST ${path(layer, 'delete')}`,
]);

function preview() {
  return {mode: 'dry_run', advertiser_id: scope.accountId, project_endpoint: '/v3.0/project/create/',
    promotion_endpoint: '/v3.0/promotion/create/', missing_fields: null, preflight_summary: {online_material_snapshot: true},
    selected_plan_template: {name: templateId, bindings: {advertiser_id: number(scope.accountId), channel: 'marketing'}},
    project_payload: {advertiser_id: number(scope.accountId), operation: 'DISABLE', name: 'offline project',
      delivery_setting: {budget_mode: 'BUDGET_MODE_DAY', budget: number('345.67'), cpa_bid: number('15.20')},
      track_url_setting: {track_url: ['https://example.invalid/?value=__MACRO__']}},
    promotion_payload: {advertiser_id: number(scope.accountId), operation: 'DISABLE', name: 'offline promotion',
      project_id: '{{project_id}}', native_setting: {aweme_id: number('987654321098765439')},
      promotion_materials: {video_material_list: [{video_id: 'offline-video', video_cover_id: 'offline-cover',
        item_id: number('987654321098765438')}]}}};
}

const ok = (data, requestId = 'offline-read') => Response.json({code: 0, data, request_id: requestId});
function page(list, pageSize) {
  return ok({list: list.slice(0, pageSize), page_info: {page: 1, page_size: pageSize,
    total_page: Math.ceil(list.length / pageSize), total_number: list.length}});
}

function project(id) {
  return {advertiser_id: number(scope.accountId), project_id: number(id), status_first: 'PROJECT_STATUS_DISABLE', opt_status: 'DISABLE',
    delivery_setting: {budget_mode: 'BUDGET_MODE_DAY', budget: number('345.67')}};
}

function promotion(id, parentId) {
  return {advertiser_id: number(scope.accountId), project_id: number(parentId), promotion_id: number(id),
    status_first: 'PROMOTION_STATUS_DISABLE', opt_status: 'DISABLE'};
}

function fakeAPI() {
  const rows = {project: new Map([[existingId, project(existingId)]]), promotion: new Map()};
  const calls = [];
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, origin);
    assert.equal(options.headers['Access-Token'], 'offline-token');
    assert.equal(options.redirect, 'error');
    const [, layer, action] = /^\/open_api\/v3\.0\/(project|promotion)\/(list|create|delete)\/$/u.exec(url.pathname);
    const idKey = `${layer}_id`;
    const body = options.body && exact(options.body);
    const filter = url.searchParams.has('filtering') ? exact(url.searchParams.get('filtering')) : null;
    const pageSize = layer === 'promotion' ? 20 : 100;
    calls.push({layer, action, method: options.method, filter, body, page: url.searchParams.get('page')});
    if (options.method === 'GET') {
      assert.equal(url.searchParams.get('advertiser_id'), scope.accountId);
      if (url.searchParams.get('page_size') !== String(pageSize)) {
        return Response.json({code: 40000, message: 'page_size exceeds endpoint limit'});
      }
      const fields = JSON.parse(url.searchParams.get('fields'));
      assert.ok(fields.includes('advertiser_id') && fields.includes('status_first') && fields.includes('opt_status'));
      assert.ok(fields.includes(layer === 'promotion' ? 'project_id' : 'delivery_setting'));
      if (filter.ids) {
        assert.equal(filter.ids.length, 1);
        assert.ok(url.searchParams.get('filtering').includes(`"ids":[${filter.ids[0]}]`));
      }
      if (filter.project_id) {
        assert.ok(url.searchParams.get('filtering').includes(`"project_id":${filter.project_id}`));
      }
      const visible = [...rows[layer].entries()].filter(([id, row]) =>
        (!filter.ids || filter.ids.includes(id)) && (!filter.project_id || row.project_id.rawJSON === filter.project_id));
      return page(visible.map(([, row]) => row), pageSize);
    }
    assert.equal(body.advertiser_id, scope.accountId);
    if (action === 'create') {
      assert.equal(Object.hasOwn(body, 'requestKey'), false);
      assert.equal(body.operation, 'DISABLE');
      if (layer === 'project') {
        assert.equal(body.delivery_setting.cpa_bid, '15.20');
        assert.equal(body.track_url_setting.track_url[0], 'https://example.invalid/?value=__MACRO__');
        rows.project.set(projectId, project(projectId));
      } else {
        assert.equal(body.project_id, projectId);
        assert.equal(body.native_setting.aweme_id, '987654321098765439');
        assert.equal(body.promotion_materials.video_material_list[0].item_id, '987654321098765438');
        rows.promotion.set(promotionId, promotion(promotionId, projectId));
      }
      return ok({[idKey]: number(layer === 'project' ? projectId : promotionId)}, `offline-create-${layer}`);
    }
    const newId = layer === 'project' ? projectId : promotionId;
    assert.deepEqual(body[`${layer}_ids`], [newId]);
    assert.ok(rows[layer].delete(newId));
    return ok({[`${layer}_ids`]: [number(newId)]}, `offline-delete-${layer}`);
  };
  return {rows, calls, fetchImpl};
}

async function setup(t, {fetchImpl = () => assert.fail('不应发起 HTTP 请求'), now = clock, callRelay} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'closed-ad-platform-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const configFile = join(directory, 'closed-ad-platform.json');
  const approved = preview();
  const revision = marketingPreviewRevision(scope, templateId, JSON.stringify(approved));
  const account = {...scope, tokenEnv, authorization: {evidence: 'offline-app-scope-and-account-role',
    verifiedAt: '2026-12-09T00:00:00Z', expiresAt: '2026-12-09T04:00:00Z', permissions: [...permissions]},
    templates: [{id: templateId, name: 'Offline template', reviewedRevision: revision, preview: approved}]};
  const config = {version: 1, mode: 'execute', accounts: [account]};
  const save = () => writeFile(configFile, JSON.stringify(config), {mode: 0o600});
  const env = {[tokenEnv]: 'offline-token'};
  const platform = createClosedAdPlatform({directory, configFile, env, clock: now, fetchImpl, callRelay});
  return {directory, config, account, save, platform, revision, env};
}

async function setupRelay(t, handle) {
  const received = [];
  const relay = {appId: '987654321098765436'};
  let capability;
  const fixture = await setup(t, {callRelay: async (_directory, {company, accountId, edition}, selected, message) => {
    assert.deepEqual({company, accountId, edition}, scope);
    assert.deepEqual(selected, relay);
    received.push(message);
    if (message.action === 'status') return {ok: true, capability};
    return handle(message);
  }});
  capability = {...scope, ...fixture.account.authorization, ...relay, mode: 'execute', createReceiptByKey: true};
  delete fixture.account.authorization;
  delete fixture.account.tokenEnv;
  fixture.account.relay = relay;
  await fixture.save();
  return {...fixture, received, capability};
}

async function relayEnvelope(fetchImpl, {method, path: endpoint, query, body}) {
  const url = new URL(endpoint, origin);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  const result = await fetchImpl(url, {method, body, redirect: 'error', headers: {'Access-Token': 'offline-token'}});
  return {ok: true, envelopeText: await result.text()};
}

function learnedForm(edition) {
  const field = (key, label, value, role = 'config') => ({key, field: label, value, role, state: 'known', section: ''});
  const combined = edition === 'standard';
  const accountId = scope.accountId;
  const site = 'https://ad.oceanengine.com';
  const query = '?aadvid=' + accountId + '&is_update=1&project_id=' + projectId;
  const source = {accountId, visibleAccountId: accountId, accountIdVerified: true, projectId, formMode: 'edit',
    capturedAt: '2026-12-09T01:00:00Z', version: combined ? 'zhiqing' : 'legacy'};
  const level = combined ? 'combined' : 'project';
  const layer = {key: level, source: {...source, level, projectName: '离线项目',
    url: combined ? site + '/ad/web/std/ad/update/' + projectId + '?aadvid=' + accountId : site + '/superior/create-project' + query},
    fields: [field('projectName', '项目名称', '离线项目'), field('budget', '日预算（元）', '345.67'), field('bid', '出价（元）', '15.20')],
    coverage: {fields: 'partial', titles: 'not_applicable', videos: combined ? 'partial' : 'not_applicable'}};
  const layers = [layer];
  if (combined) {
    layer.fields.push(field('videoCount', '视频素材（个）', 3, 'reference'));
  } else {
    layers.push({key: 'ad', source: {...source, level: 'ad', entityName: '离线单元', promotionId,
      visibleParentProjectId: projectId, parentProjectIdVerified: true,
      url: site + '/superior/ads' + query + '&promotion_id=' + promotionId},
      fields: [field('adName', '单元名称', '离线单元')], videos: [{id: '987654321098765438'}],
      coverage: {fields: 'partial', titles: 'partial', videos: 'complete'}});
  }
  return {schema: 'oceanengine-ad-template/v1', name: combined ? '智擎表单' : '标准表单', layers};
}

async function learnedDirectory(directory, target) {
  const folder = join(directory, 'learned-ad-templates', target.company, target.accountId, target.edition);
  await mkdir(folder, {recursive: true, mode: 0o700});
  return folder;
}

test('同户两版的已学习表单均可查看，来源、金额与视频数来自对应层，只有正式预检模板可建单', async t => {
  const {platform, directory, save, revision} = await setup(t);
  for (const edition of ['standard', 'marketing']) {
    const target = {...scope, edition};
    const form = learnedForm(edition);
    const file = join(await learnedDirectory(directory, target), 'original.json');
    await writeFile(file, JSON.stringify(form), {mode: 0o600});
    const {templates, capabilities} = await platform.listTemplates(target);
    assert.equal(capabilities.canCreate, false);
    assert.equal(templates.length, 1);
    const [row] = templates;
    assert.equal(row.name, form.name);
    assert.match(row.id, /^learned-[a-f0-9]{64}$/u);
    assert.match(row.revision, /^[a-f0-9]{64}$/u);
    assert.equal(row.sourceProjectId, projectId);
    assert.equal(row.sourcePromotionId ?? null, edition === 'marketing' ? promotionId : null);
    assert.equal(row.sourceName, edition === 'marketing' ? '离线单元' : '离线项目');
    assert.equal(row.budgetFen, 34567);
    assert.equal(row.bidFen, 1520);
    assert.equal(row.materialCount, edition === 'marketing' ? 1 : 3);
    assert.equal(row.ready, false);
    assert.match(row.reason, /仅供查看/u);
    assert.equal((await platform.listTemplates({...target, accountId: existingId})).templates.length, 0);
    assert.equal((await platform.listTemplates({...target, company: 'orgalpha'})).templates.length, 0);
  }
  await save();
  const {templates, capabilities} = await platform.listTemplates(scope);
  assert.equal(capabilities.canCreate, true);
  assert.equal(templates.length, 2);
  assert.equal(templates.find(row => row.id === templateId).revision, revision);
  const learned = templates.find(row => row.id !== templateId);
  const preparation = await platform.prepare({...scope, templateId: learned.id, templateRevision: learned.revision,
    enabled: false, purpose: 'production'});
  assert.equal(preparation.status, 'blocked');
});

test('跨户、跨版和矛盾来源以及不可信文件均不进入模板目录，正常正式模板仍可读取', async t => {
  const {platform, directory, save, revision} = await setup(t);
  await save();
  const folder = await learnedDirectory(directory, scope);
  const original = learnedForm('marketing');
  const add = (name, doc) => writeFile(join(folder, name), JSON.stringify(doc), {mode: 0o600});
  const changes = {
    account: d => { d.layers[0].source.visibleAccountId = existingId; },
    company: d => { d.layers[0].source.company = 'orgalpha'; },
    unverified: d => { d.layers[0].source.accountIdVerified = false; },
    parent: d => { d.layers[1].source.visibleParentProjectId = existingId; },
    form: d => { d.layers[0].source.formMode = 'create'; },
    url: d => { d.layers[1].source.url = d.layers[1].source.url.replace(promotionId, existingId); },
    field: d => { d.layers[0].fields.push({key: 'accountId', field: '投放账户 ID', role: 'reference', state: 'known', value: existingId}); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const doc = structuredClone(original);
    change(doc);
    await add(name + '.json', doc);
  }
  await add('wrong-edition.json', learnedForm('standard'));
  await writeFile(join(folder, 'invalid.json'), '{', {mode: 0o600});
  await add('oversized.json', {...original, evidence: 'x'.repeat(8 * 1024 * 1024)});
  await add('unsafe-mode.json', original);
  await chmod(join(folder, 'unsafe-mode.json'), 0o644);
  const outside = join(directory, 'outside.json');
  await writeFile(outside, JSON.stringify(original), {mode: 0o600});
  await symlink(outside, join(folder, 'link.json'));
  const catalog = await platform.listTemplates(scope);
  assert.deepEqual(catalog.templates.map(row => [row.id, row.revision, row.ready]), [[templateId, revision, true]]);
  await add('valid.json', original);
  assert.equal((await platform.listTemplates(scope)).templates.length, 2);
  await chmod(folder, 0o755);
  assert.deepEqual((await platform.listTemplates(scope)).templates.map(row => row.id), [templateId]);
  const other = {...scope, company: 'orgalpha'};
  const otherDirectory = await learnedDirectory(directory, other);
  await rm(otherDirectory, {recursive: true});
  await symlink(folder, otherDirectory);
  await chmod(folder, 0o700);
  assert.equal((await platform.listTemplates(other)).templates.length, 0);
});

test('distinguishes missing configuration and read-only policy, and allows production with create and read permissions', async t => {
  const {fetchImpl} = fakeAPI();
  const {platform, config, account, save, revision} = await setup(t, {fetchImpl});
  assert.equal((await platform.capabilities(scope)).code, 'not_configured');
  assert.equal((await platform.capabilities({...scope, edition: 'standard'})).code, 'unsupported_edition');
  config.mode = 'plan';
  await save();
  const catalog = await platform.listTemplates(scope);
  assert.equal(catalog.capabilities.code, 'policy_denied');
  assert.equal(catalog.capabilities.canRead, true);
  assert.equal(catalog.capabilities.canCreate, false);
  assert.equal(catalog.templates[0].revision, revision);
  assert.equal(Object.hasOwn(catalog.templates[0], 'preview'), false);
  assert.equal((await platform.listTemplates({...scope, company: 'orgalpha'})).templates.length, 0);
  config.mode = 'execute';
  account.authorization.permissions = permissions.filter(item => item !== `POST ${path('promotion', 'delete')}`);
  await save();
  const granted = await platform.capabilities(scope);
  assert.equal(granted.canCreate, true);
  assert.equal(granted.canDelete, false);
  assert.equal(granted.canTest, false);
  const prepared = await platform.prepare({...scope, templateId, templateRevision: revision, enabled: false, purpose: 'production'});
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.deleteById, false);
});

test('template reuse preserves independent summaries and still checks current credential and grant expiry', async t => {
  let at = clock();
  const {platform, save, env, account, revision} = await setup(t, {now: () => at});
  await save();
  const first = await platform.listTemplates(scope);
  first.templates[0].revision = 'changed outside the adapter';
  assert.equal((await platform.listTemplates(scope)).templates[0].revision, revision);
  delete env[tokenEnv];
  assert.equal((await platform.capabilities(scope)).code, 'authorization_unverified');
  env[tokenEnv] = 'offline-rotated-token';
  assert.equal((await platform.capabilities(scope)).canCreate, true);
  at = Date.parse(account.authorization.expiresAt);
  assert.equal((await platform.capabilities(scope)).code, 'authorization_unverified');
});

test('blocks changed or cross-account previews and requires a closed operation in each payload', async t => {
  const {platform, account, save, revision} = await setup(t);
  const approved = account.templates[0].preview;
  approved.project_payload.delivery_setting.budget = number('345.68');
  await save();
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, false);
  const input = {...scope, templateId, templateRevision: revision, enabled: false, purpose: 'production'};
  assert.equal((await platform.prepare(input)).code, 'template_unreviewed');
  approved.promotion_payload.operation = 'ENABLE';
  await save();
  assert.equal((await platform.prepare(input)).code, 'template_incomplete');
  approved.promotion_payload.operation = 'DISABLE';
  approved.selected_plan_template.bindings.advertiser_id = number(existingId);
  await save();
  assert.equal((await platform.prepare(input)).code, 'template_incomplete');
});

test('a matching single preview summary preserves the revision approved before those fields existed', async t => {
  const {platform, account, save, revision} = await setup(t);
  await save();
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, true);
  const [{preview: approved}] = account.templates;
  Object.assign(approved.preflight_summary, {advertiser_id: number(scope.accountId), operation: 'DISABLE',
    project_name: approved.project_payload.name, promotion_name: approved.promotion_payload.name,
    video_count: 1, budget: number('345.670'), cpa_bid: number('1.52e1')});
  assert.equal(marketingPreviewRevision(scope, templateId, JSON.stringify(approved)), revision);
  await save();
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, true);

  approved.preflight_summary.budget = number('345.68');
  await save();
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, false);
  assert.equal((await platform.prepare({...scope, templateId, templateRevision: revision, purpose: 'production',
    enabled: false})).code, 'template_incomplete');
});

test('rejects contradictory or malformed single preview summary fields', () => {
  const cases = {
    advertiser_id: [number(existingId), null],
    project_name: ['a different project', 42], promotion_name: ['a different promotion', null],
    video_count: [2, null, true, number('1.5')], operation: ['ENABLE', null],
    budget: [number('345.68'), null, number('345.671'), 'invalid'],
    cpa_bid: [number('15.21'), null, number('0'), 'invalid'],
  };
  for (const [key, values] of Object.entries(cases)) {
    for (const value of values) {
      const input = preview();
      input.preflight_summary[key] = value;
      assert.throws(() => marketingPreviewRevision(scope, templateId, JSON.stringify(input)),
        {code: 'template_incomplete'}, `${key}: ${JSON.stringify(value)}`);
    }
  }
});

test('a null bid summary matches an omitted non-custom bid but an invalid amount does not', () => {
  const input = preview();
  const delivery = input.project_payload.delivery_setting;
  delivery.bid_type = 'NO_BID';
  delete delivery.cpa_bid;
  input.preflight_summary.cpa_bid = null;
  const revise = () => marketingPreviewRevision(scope, templateId, JSON.stringify(input));
  assert.match(revise(), /^[a-f0-9]{64}$/u);
  for (const value of ['invalid', false, number('0.00'), number('12.34')]) {
    input.preflight_summary.cpa_bid = value;
    assert.throws(revise, {code: 'template_incomplete'});
  }
});

test('keeps exact whole-fen budget and bid in previews and platform readback', async t => {
  const {rows, fetchImpl} = fakeAPI();
  rows.project.set(projectId, project(projectId));
  rows.project.get(projectId).delivery_setting.budget = number('1.2e2');
  const {platform, account, save} = await setup(t, {fetchImpl});
  const [template] = account.templates;
  template.preview.project_payload.delivery_setting = {budget_mode: 'BUDGET_MODE_DAY', budget: number('1.2e2'),
    bid_type: 'CUSTOM', cpa_bid: number('21.200')};
  template.reviewedRevision = marketingPreviewRevision(scope, templateId, JSON.stringify(template.preview));
  await save();
  const {templates: [summary]} = await platform.listTemplates(scope);
  assert.equal(summary.ready, true);
  assert.equal(summary.budgetFen, 12000);
  assert.equal(summary.bidFen, 2120);
  assert.equal((await platform.readLayer({...scope, layer: 'project', id: projectId})).budgetFen, 12000);
});

test('rejects invalid day budgets, invalid CUSTOM bids and batch previews without a selected group', () => {
  function revisionFor(delivery, markers) {
    const input = preview();
    Object.assign(input.project_payload.delivery_setting, delivery);
    Object.assign(input, markers);
    return marketingPreviewRevision(scope, templateId, JSON.stringify(input));
  }
  for (const amount of [undefined, null, number('0.00'), number('-12'), number('1e-3')]) {
    assert.throws(() => revisionFor({budget: amount}), {code: 'template_incomplete'});
    assert.throws(() => revisionFor({bid_type: 'CUSTOM', cpa_bid: amount}), {code: 'template_incomplete'});
  }
  assert.match(revisionFor({bid_type: 'NO_BID', cpa_bid: undefined}), /^[a-f0-9]{64}$/u);
  for (const markers of [{accounts: []}, {account_templates: []}]) {
    assert.throws(() => revisionFor({}, markers), {code: 'template_incomplete'});
  }
});

test('offers the verified native production connection while blocking test creation before HTTP dispatch', async t => {
  const {platform, save, revision} = await setup(t);
  await save();
  const capabilities = await platform.capabilities(scope);
  assert.equal(capabilities.canCreate, true);
  assert.equal(capabilities.canTest, false);
  assert.equal(Object.hasOwn(capabilities, 'createReceiptByKey'), false);
  assert.equal(capabilities.testCode, 'request_reconciliation_unavailable');
  const result = await platform.prepare({...scope, templateId, templateRevision: revision, purpose: 'test', enabled: false});
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, capabilities.testCode);
});

test('works through the real book with exact paused creation, a separate budget read and child-first verified cleanup', async t => {
  const {rows, calls, fetchImpl} = fakeAPI();
  const {directory, platform, save, revision} = await setup(t, {fetchImpl});
  await save();
  const book = createClosedAdBook({directory, platform, clock});
  t.after(() => book.close());
  const intent = {...scope, templateId, templateRevision: revision, requestId: 'offline-create', anchorId: 'offline-anchor',
    purpose: 'production', sessionId: 'offline-session'};
  const approval = {checkAllowed: async () => true};
  const operation = await book.create(intent, approval);
  assert.equal(operation.status, 'verified');
  assert.equal(operation.projectId, projectId);
  assert.equal(operation.promotionId, promotionId);
  assert.deepEqual(operation.layers.map(item => item.enabled), [false, false]);
  assert.deepEqual(operation.layers.map(item => item.platformRequestId), ['offline-create-project', 'offline-create-promotion']);
  const frozen = await book.freezeForSession(intent, approval);
  assert.equal(frozen.frozenSessionId, intent.sessionId);
  assert.equal(frozen.budgetFen, 34567);
  const read = await platform.readLayer({...scope, layer: 'project', id: projectId});
  assert.equal(read.source, 'readback');
  assert.equal(read.budgetFen, 34567);
  rows.project.get(projectId).delivery_setting.budget_mode = 'BUDGET_MODE_INFINITE';
  assert.equal((await platform.readLayer({...scope, layer: 'project', id: projectId})).budgetFen, null);
  assert.equal(book.frozenForSession({...scope, anchorId: intent.anchorId, sessionId: intent.sessionId})[0].budgetFen, 34567);
  const cleaned = await book.cleanup(intent, approval);
  assert.equal(cleaned.status, 'cleaned');
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => [call.layer, call.action]),
    [['project', 'create'], ['promotion', 'create'], ['promotion', 'delete'], ['project', 'delete']]);
  assert.ok(calls.some(call => call.filter?.status === 'PROJECT_STATUS_ALL' && call.filter.ids[0] === projectId));
  assert.ok(calls.some(call => call.filter?.status_first === 'PROMOTION_STATUS_ALL' && call.filter.ids[0] === promotionId));
  assert.deepEqual([...rows.project.keys()], [existingId]);
  assert.equal(rows.promotion.size, 0);
});

test('a confirmed native receipt survives losing the adapter return and reopening the book', async t => {
  for (const [layer, id] of [['project', projectId], ['promotion', promotionId]]) {
    await t.test(layer, async child => {
      const {calls, fetchImpl} = fakeAPI();
      const {directory, platform, save, revision} = await setup(child, {fetchImpl});
      await save();
      const intent = {...scope, templateId, templateRevision: revision, requestId: `offline-lost-${layer}-return`,
        anchorId: 'offline-anchor', purpose: 'production'};
      const approval = {checkAllowed: () => true};
      const interrupted = new AbortController();
      let lostReceipt;
      const original = createClosedAdBook({directory, clock, platform: {...platform, async createLayer(input) {
        const reply = await platform.createLayer(input);
        if (input.layer !== layer) return reply;
        lostReceipt = reply;
        interrupted.abort();
        throw new Error('offline interruption before the book receives the return');
      }}});
      try {
        await assert.rejects(original.create(intent, {...approval, signal: interrupted.signal}), {name: 'AbortError'});
      } finally {
        original.close();
      }
      assert.equal(lostReceipt?.status, 'created');
      assert.equal(lostReceipt.id, id);

      const reopened = createClosedAdBook({directory, platform, clock});
      child.after(() => reopened.close());
      const pending = reopened.get(intent);
      assert.equal(pending.status, 'awaiting_readback');
      assert.equal(pending.verifiedAt, null);
      assert.deepEqual(pending.layers.find(stage => stage.layer === layer), {
        layer, id, createStatus: 'received', deleteStatus: 'ready', enabled: null, verifiedAt: null,
        deletedAt: null, budgetFen: null, requestKey: lostReceipt.requestKey,
        platformRequestId: `offline-create-${layer}`, deleteRequestKey: null, deletePlatformRequestId: null,
      });
      const inspected = await reopened.inspect(intent, approval);
      assert.equal(inspected.layers.find(stage => stage.layer === layer).enabled, false);
      assert.equal((await reopened.create(intent, approval)).status, 'verified');
      assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => [call.layer, call.action]),
        [['project', 'create'], ['promotion', 'create']]);
    });
  }
});

test('autonomous relay publishes both layers with their original pair and exposes only matching templates', async t => {
  const {fetchImpl} = fakeAPI();
  let matches = false;
  const {directory, platform, received, revision, capability} = await setupRelay(t, message => {
    if (message.action === 'template_check') return {ok: true, ...scope, matches};
    return relayEnvelope(fetchImpl, message);
  });
  capability.autonomousCreateByKey = true;
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, false);
  matches = true;
  assert.equal((await platform.listTemplates(scope)).templates[0].ready, true);
  const book = createClosedAdBook({directory, platform, clock});
  t.after(() => book.close());
  const requestId = 'auto-create-' + 'a'.repeat(64);
  const intent = {...scope, templateId, templateRevision: revision, requestId, anchorId: 'offline-anchor',
    purpose: 'production', sessionId: 'offline-session'};
  const receipt = await book.create(intent, {checkAllowed: () => true});
  assert.equal(receipt.status, 'verified');
  assert.deepEqual(received.filter(message => message.method === 'POST').map(message =>
    [message.autonomousRequest, message.requestKey]), receipt.layers.map(layer => [requestId, layer.requestKey]));
});

test('a saved relay receipt survives losing each create response and reopening the book', async t => {
  for (const [lostLayer, lostId, parentId] of [['project', projectId, null], ['promotion', promotionId, projectId]]) {
    await t.test(lostLayer, async child => {
      const {calls, fetchImpl} = fakeAPI();
      const receipts = new Map();
      const {directory, platform, received, revision} = await setupRelay(child, async message => {
        if (message.action === 'create_receipt') return {ok: true, receipt: receipts.get(message.requestKey)};
        assert.equal(message.action, 'request');
        const result = await relayEnvelope(fetchImpl, message);
        const [, layer, operation] = /^\/open_api\/v3\.0\/(project|promotion)\/(list|create|delete)\/$/u.exec(message.path);
        if (operation === 'create') {
          const body = exact(message.body);
          const {requestKey} = message;
          assert.match(requestKey, /^[a-f0-9]{64}$/u);
          const envelope = exact(result.envelopeText);
          receipts.set(requestKey, {...scope, layer, parentId: body.project_id ?? null, requestKey,
            source: 'request_receipt', status: 'created', id: envelope.data[`${layer}_id`], platformRequestId: envelope.request_id});
          if (layer === lostLayer) throw new Error('offline loss after the relay persisted the official response');
        }
        return result;
      });
      const capabilities = await platform.capabilities(scope);
      assert.equal(capabilities.createReceiptByKey, true);
      assert.equal(capabilities.canTest, false);
      const intent = {...scope, templateId, templateRevision: revision, requestId: `offline-lost-relay-${lostLayer}`,
        anchorId: 'offline-anchor', purpose: 'production'};
      const approval = {checkAllowed: () => true};
      const original = createClosedAdBook({directory, platform, clock});
      let requestKey;
      try {
        const pending = await original.create(intent, approval);
        const layer = pending.layers.find(stage => stage.layer === lostLayer);
        assert.equal(layer.createStatus, 'submitting');
        assert.equal(layer.id, null);
        requestKey = layer.requestKey;
        assert.equal(receipts.get(requestKey)?.id, lostId);
      } finally {
        original.close();
      }

      const reopened = createClosedAdBook({directory, platform, clock});
      child.after(() => reopened.close());
      const beforeLookup = received.length;
      const inspected = await reopened.inspect(intent, approval);
      const stage = inspected.layers.find(item => item.layer === lostLayer);
      assert.equal(stage.id, lostId);
      assert.equal(stage.enabled, false);
      assert.equal(stage.platformRequestId, `offline-create-${lostLayer}`);
      const inspectedCalls = received.slice(beforeLookup);
      const lookupIndex = inspectedCalls.findIndex(message => message.action === 'create_receipt');
      assert.deepEqual(inspectedCalls[lookupIndex], {action: 'create_receipt', requestKey, layer: lostLayer, parentId, ...scope});
      assert.ok(inspectedCalls.slice(lookupIndex + 1).some(message => message.method === 'GET' &&
        message.path === path(lostLayer, 'list') && exact(message.query.filtering).ids?.[0] === lostId));
      assert.ok(inspectedCalls.every(message => message.method !== 'POST'));
      assert.equal((await reopened.create(intent, approval)).status, 'verified');
      assert.equal((await reopened.create(intent, approval)).status, 'verified');
      assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => [call.layer, call.action]),
        [['project', 'create'], ['promotion', 'create']]);
      assert.ok(received.filter(message => message.method === 'GET').every(message => !Object.hasOwn(message, 'requestKey')));
      assert.equal((await platform.prepare({...intent, purpose: 'test', enabled: false})).code, 'request_reconciliation_unavailable');
    });
  }
});

test('receipt lookup ignores missing, mismatched, malformed and unproven results', async t => {
  let reply;
  const {platform, received} = await setupRelay(t, message => {
    assert.equal(message.action, 'create_receipt');
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const target = {...scope, layer: 'promotion', parentId: projectId, requestKey: 'offline-original-key'};
  const input = {...target, checkAllowed: () => true};
  const resultWithoutAudit = {...target, source: 'request_receipt', status: 'created', id: promotionId};
  const platformRequestId = 'offline-create-promotion';
  const valid = {...resultWithoutAudit, platformRequestId};
  const mismatches = {
    'wrong company': {company: 'orgalpha'}, 'wrong account': {accountId: existingId}, 'wrong edition': {edition: 'standard'},
    'wrong layer': {layer: 'project'}, 'wrong parent': {parentId: existingId}, 'wrong key': {requestKey: 'other-key'},
    'wrong source': {source: 'readback'}, 'wrong status': {status: 'not_sent'}, 'unknown with object': {status: 'unknown'},
    'parent used as child': {id: projectId}, 'unsafe numeric ID': {id: Number(promotionId)}, 'padded ID': {id: `0${promotionId}`},
    'null ID': {id: null}, 'malformed audit ID': {platformRequestId: 'unsafe\nrequest ID'},
  };
  async function expectUnknown(label, response) {
    reply = response;
    const result = await platform.reconcileCreate(input);
    assert.equal(result.status, 'unknown', label);
    assert.equal(result.id, null, label);
    assert.equal(result.platformRequestId, null, label);
  }
  for (const [label, change] of Object.entries(mismatches)) {
    await expectUnknown(label, {ok: true, receipt: {...valid, ...change}});
  }
  await expectUnknown('no response', undefined);
  await expectUnknown('no receipt', {ok: true});
  await expectUnknown('refused', {ok: false, receipt: valid});
  await expectUnknown('transport failure', new Error('offline relay unavailable'));
  reply = {ok: true, receipt: {...target, source: 'request_receipt', status: 'unknown'}};
  assert.equal((await platform.reconcileCreate(input)).status, 'unknown');
  reply = {ok: true, receipt: valid};
  assert.equal((await platform.reconcileCreate({...input, platformRequestId: 'offline-other-audit'})).status, 'unknown');
  assert.deepEqual(await platform.reconcileCreate({...input, platformRequestId}), valid);
  assert.deepEqual(await platform.reconcileCreate(input), valid);
  for (const receipt of [resultWithoutAudit, {...resultWithoutAudit, platformRequestId: null}]) {
    reply = {ok: true, receipt};
    assert.equal((await platform.reconcileCreate({...input, platformRequestId})).status, 'unknown');
    assert.equal((await platform.reconcileCreate(input)).status, 'created');
  }
  assert.ok(received.every(message => ['status', 'create_receipt'].includes(message.action)));
});

test('receipt lookup stops for unauthorized grants and rejects a receipt after authorization is revoked', async t => {
  const target = {...scope, layer: 'project', parentId: null, requestKey: 'offline-original-key'};
  let allowed = false;
  const input = {...target, checkAllowed: () => allowed};
  const {platform, received, capability} = await setupRelay(t, message => {
    assert.equal(message.action, 'create_receipt');
    allowed = false;
    return {ok: true, receipt: {...target, source: 'request_receipt', status: 'created', id: projectId}};
  });
  assert.equal((await platform.reconcileCreate(input)).status, 'unknown');
  assert.deepEqual(received, []);
  allowed = true;
  const originalGrant = {...capability};
  for (const patch of [{accountId: existingId}, {appId: existingId}, {expiresAt: '2026-12-09T01:00:00Z'},
    {permissions: []}, {createReceiptByKey: 'true'}]) {
    Object.assign(capability, originalGrant, patch);
    assert.equal((await platform.reconcileCreate(input)).status, 'unknown');
  }
  assert.ok(received.every(message => message.action === 'status'));
  Object.assign(capability, originalGrant);
  assert.equal((await platform.reconcileCreate(input)).status, 'unknown');
  assert.equal(received.at(-1).action, 'create_receipt');
});

test('old relays receive compatible create messages and an unknown response never causes another POST', async t => {
  const {fetchImpl} = fakeAPI();
  const {directory, platform, revision, received, capability} = await setupRelay(t, async message => {
    assert.equal(message.action, 'request');
    const result = await relayEnvelope(fetchImpl, message);
    if (message.method === 'POST') throw new Error('offline missing legacy relay response');
    return result;
  });
  delete capability.createReceiptByKey;
  const book = createClosedAdBook({directory, platform, clock});
  t.after(() => book.close());
  const intent = {...scope, templateId, templateRevision: revision, requestId: 'offline-old-relay', anchorId: 'offline-anchor',
    purpose: 'production'};
  const approval = {checkAllowed: () => true};
  for (const action of ['create', 'inspect', 'create']) {
    const operation = await book[action](intent, approval);
    assert.equal(operation.status, 'uncertain');
    assert.equal(operation.projectId, null);
    assert.equal(operation.promotionId, null);
  }
  const writes = received.filter(message => message.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, path('project', 'create'));
  assert.equal(Object.hasOwn(writes[0], 'requestKey'), false);
  assert.ok(received.every(message => message.action !== 'create_receipt'));
});

test('returns the confirmed receipt to the book for a normal save after an early write fails', async t => {
  const {fetchImpl} = fakeAPI();
  const {directory, platform, save, revision} = await setup(t, {fetchImpl});
  await save();
  const attempted = [];
  const book = createClosedAdBook({directory, clock, platform: {...platform, createLayer(input) {
    return platform.createLayer({...input, recordCreateReceipt(reply) {
      attempted.push([reply.layer, reply.id]);
      throw new Error('offline interruption in the early receipt write');
    }});
  }}});
  t.after(() => book.close());
  const operation = await book.create({...scope, templateId, templateRevision: revision, requestId: 'offline-receipt-fallback',
    anchorId: 'offline-anchor', purpose: 'production'}, {checkAllowed: () => true});
  assert.deepEqual(attempted, [['project', projectId], ['promotion', promotionId]]);
  assert.equal(operation.status, 'verified');
});

test('the book retains unknown creation on the original request and the adapter never guesses an ID', async t => {
  const {calls, fetchImpl} = fakeAPI();
  let sent = 0;
  const uncertainAPI = (url, options) => {
    if (options.method === 'GET') return fetchImpl(url, options);
    sent++;
    throw new Error('offline deadline after dispatch');
  };
  const {directory, platform, save, revision} = await setup(t, {fetchImpl: uncertainAPI});
  await save();
  const book = createClosedAdBook({directory, platform, clock});
  t.after(() => book.close());
  const request = {...scope, templateId, templateRevision: revision, requestId: 'offline-timeout', anchorId: 'offline-anchor',
    purpose: 'production', sessionId: 'offline-session'};
  const approval = {checkAllowed: () => true};
  for (const action of ['create', 'inspect', 'create', 'cleanup']) {
    const operation = await book[action](request, approval);
    assert.equal(operation.projectId, null);
    assert.equal(operation.promotionId, null);
    assert.ok(['uncertain', 'cleanup_pending'].includes(operation.status));
  }
  assert.equal(sent, 1);
  assert.ok(calls.every(call => !Object.hasOwn(call.filter ?? {}, 'name')));
});

test('a grant revoked during the late scope check prevents dispatch', async t => {
  const {calls, fetchImpl} = fakeAPI();
  const {platform, config, save, revision} = await setup(t, {fetchImpl});
  await save();
  const input = {...scope, templateId, templateRevision: revision, purpose: 'production', enabled: false};
  const prepared = await platform.prepare(input);
  assert.equal(prepared.status, 'ready');
  const reply = await platform.createLayer({...input, prepared, layer: 'project', id: null, parentId: null,
    requestKey: 'offline-key', checkAllowed: async () => {
      config.mode = 'plan';
      await save();
      return true;
    }});
  assert.equal(reply.status, 'not_sent');
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('a promotion stays unsent when its project is enabled during authorization', async t => {
  const {rows, calls, fetchImpl} = fakeAPI();
  rows.project.set(projectId, project(projectId));
  const {platform, save, revision} = await setup(t, {fetchImpl});
  await save();
  const input = {...scope, templateId, templateRevision: revision, purpose: 'production', enabled: false};
  const prepared = await platform.prepare(input);
  assert.equal(prepared.status, 'ready');
  const reply = await platform.createLayer({...input, prepared, layer: 'promotion', parentId: projectId,
    requestKey: 'offline-late-create', checkAllowed: async () => {
      rows.project.get(projectId).opt_status = 'ENABLE';
      return true;
    }});
  assert.equal(reply.status, 'not_sent');
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('deletion checks the owner, parent and complete child list after authorization', async t => {
  const cases = [
    ['project acquires a child', 'project', rows => rows.promotion.set(promotionId, promotion(promotionId, projectId))],
    ['project owner changes', 'project', rows => { rows.project.get(projectId).advertiser_id = number(existingId); }],
    ['promotion moves to another parent', 'promotion', rows => { rows.promotion.get(promotionId).project_id = number(projectId); }],
  ];
  for (const [name, layer, change] of cases) {
    await t.test(name, async child => {
      const {rows, calls, fetchImpl} = fakeAPI();
      rows.project.set(projectId, project(projectId));
      if (layer === 'promotion') rows.promotion.set(promotionId, promotion(promotionId, existingId));
      const {platform, save} = await setup(child, {fetchImpl});
      await save();
      const target = layer === 'project' ? {id: projectId, parentId: null} : {id: promotionId, parentId: existingId};
      const reply = await platform.deleteLayer({...scope, ...target, layer, requireEmptyChildren: layer === 'project',
        requestKey: 'offline-late-delete', checkAllowed: async () => {
          change(rows);
          return true;
        }});
      assert.equal(reply.status, 'not_sent');
      assert.ok(calls.every(call => call.method === 'GET'));
    });
  }
});

test('parent deletion still stops for a revoked scope, changed connection or cancellation during the last read', async t => {
  for (const change of ['scope', 'policy', 'token', 'signal']) {
    await t.test(change, async child => {
      const {rows, calls, fetchImpl} = fakeAPI();
      rows.project.set(projectId, project(projectId));
      const authority = new AbortController();
      let allowed = true, approvals = 0;
      const {platform, config, env, save} = await setup(child, {fetchImpl: async (url, options) => {
        const reply = await fetchImpl(url, options);
        if (approvals === 1 && url.pathname === path('promotion', 'list')) {
          if (change === 'scope') allowed = false;
          if (change === 'policy') {
            config.mode = 'plan';
            await save();
          }
          if (change === 'token') env[tokenEnv] = 'rotated-offline-token';
          if (change === 'signal') authority.abort();
        }
        return reply;
      }});
      await save();
      const reply = await platform.deleteLayer({...scope, layer: 'project', id: projectId, requireEmptyChildren: true,
        requestKey: 'offline-late-revocation', signal: authority.signal, checkAllowed: () => {
          approvals++;
          return allowed;
        }});
      assert.equal(reply.status, 'not_sent');
      assert.equal(calls.filter(call => call.layer === 'promotion' && call.action === 'list').length, 1);
      assert.ok(calls.every(call => call.method === 'GET'));
      assert.equal(rows.project.has(projectId), true);
    });
  }
});

test('a foreign owner, incomplete page or unknown child blocks verification and parent deletion', async t => {
  const {rows, calls, fetchImpl} = fakeAPI();
  rows.project.set(projectId, project(projectId));
  rows.promotion.set(promotionId, promotion(promotionId, projectId));
  const {platform, save} = await setup(t, {fetchImpl});
  await save();
  const parent = {...scope, layer: 'project', id: projectId, parentId: null};
  const read = await platform.readLayer(parent);
  assert.equal(read.childrenComplete, true);
  assert.deepEqual(read.childIds, [promotionId]);
  assert.equal((await platform.deleteLayer({...parent, requestKey: 'unsafe-parent-delete', requireEmptyChildren: true,
    checkAllowed: () => true})).status, 'not_sent');
  assert.ok(calls.every(call => call.method === 'GET'));
  rows.project.get(projectId).advertiser_id = number(existingId);
  await assert.rejects(platform.readLayer(parent), {code: 'read_unavailable'});
  const incomplete = await setup(t, {fetchImpl: () => ok({list: [], page_info: {page: 1, page_size: 100, total_page: 2, total_number: 101}})});
  await incomplete.save();
  await assert.rejects(incomplete.platform.readLayer(parent), {code: 'read_unavailable'});
});

test('a capped promotion page does not authorize deletion of a project with children', async t => {
  const {rows, calls, fetchImpl} = fakeAPI();
  rows.project.set(projectId, project(projectId));
  const childIds = Array.from({length: 21}, (_, index) => String(BigInt(promotionId) + BigInt(index) * 10n));
  for (const id of childIds) rows.promotion.set(id, promotion(id, projectId));
  const {platform, save} = await setup(t, {fetchImpl});
  await save();
  const input = {...scope, layer: 'project', id: projectId, parentId: null};
  const read = await platform.readLayer(input);
  assert.equal(read.childrenComplete, false);
  assert.deepEqual(read.childIds, childIds.slice(0, 20));
  const reply = await platform.deleteLayer({...input, requestKey: 'offline-parent-delete', requireEmptyChildren: true,
    checkAllowed: () => true});
  assert.equal(reply.status, 'not_sent');
  assert.ok(calls.every(call => call.method === 'GET' && call.page === '1'));
});

test('parent deletion requires an explicit empty promotion list', async t => {
  for (const [name, data, empty] of [['missing list', {}, false], ['null list', {list: null}, false],
    ['empty list', {list: []}, true]]) {
    await t.test(name, async child => {
      const {rows, calls, fetchImpl} = fakeAPI();
      rows.project.set(projectId, project(projectId));
      const {platform, save} = await setup(child, {fetchImpl: (url, options) => {
        if (options.method === 'GET' && url.pathname === path('promotion', 'list')) {
          const filtering = exact(url.searchParams.get('filtering'));
          assert.deepEqual(filtering, {status_first: 'PROMOTION_STATUS_NOT_DELETE', project_id: projectId});
          return ok({...data, page_info: {page: 1, page_size: 20, total_page: 0, total_number: 0}});
        }
        return fetchImpl(url, options);
      }});
      await save();
      const input = {...scope, layer: 'project', id: projectId, parentId: null};
      const read = await platform.readLayer(input);
      const reply = await platform.deleteLayer({...input, requestKey: 'offline-delete-empty-parent', requireEmptyChildren: true,
        checkAllowed: () => true});
      assert.equal(reply.status, empty ? 'acknowledged' : 'not_sent');
      assert.equal(read.childrenComplete, empty);
      assert.deepEqual(read.childIds, []);
      assert.equal(calls.filter(call => call.method === 'POST').length, empty ? 1 : 0);
    });
  }
});

test('an exact tombstone is distinct from a missing row', async t => {
  const {rows, fetchImpl} = fakeAPI();
  const {platform, save} = await setup(t, {fetchImpl});
  await save();
  const input = {...scope, layer: 'promotion', id: promotionId, parentId: projectId};
  const row = promotion(promotionId, projectId);
  for (const patch of [{status_first: 'PROMOTION_STATUS_DELETED'}, {status_first: undefined, status: 'DELETED'}]) {
    rows.promotion.set(promotionId, {...row, ...patch});
    const tombstone = await platform.readLayer(input);
    assert.equal(tombstone.status, 'absent');
    assert.equal(tombstone.deleted, true);
  }
  rows.promotion.set(promotionId, {...row, status: 'DELETED'});
  await assert.rejects(platform.readLayer(input), {code: 'read_unavailable'});
  rows.promotion.delete(promotionId);
  const missing = await platform.readLayer(input);
  assert.equal(missing.status, 'absent');
  assert.equal(missing.deleted, false);
});

test('project and promotion switches are read from opt_status independently of delivery status', async t => {
  const {rows, fetchImpl} = fakeAPI();
  rows.project.set(projectId, {...project(projectId), opt_status: 'ENABLE'});
  rows.promotion.set(promotionId, {...promotion(promotionId, projectId), opt_status: 'DISABLE_BY_QUOTA'});
  const {platform, save} = await setup(t, {fetchImpl});
  await save();
  const parent = {...scope, layer: 'project', id: projectId, parentId: null};
  assert.equal((await platform.readLayer(parent)).enabled, true);
  const child = {...scope, layer: 'promotion', id: promotionId, parentId: projectId};
  assert.equal((await platform.readLayer(child)).enabled, null);
  rows.project.set(projectId, {...project(projectId), status_first: 'PROJECT_STATUS_DELETE'});
  const tombstone = await platform.readLayer(parent);
  assert.equal(tombstone.status, 'absent');
  assert.equal(tombstone.deleted, true);
});

test('delete needs the exact successful ID without row errors in either layer', async t => {
  const {rows, fetchImpl} = fakeAPI();
  rows.project.set(projectId, project(projectId));
  rows.promotion.set(promotionId, promotion(promotionId, existingId));
  let deleteReply;
  const {platform, save} = await setup(t, {fetchImpl: (url, options) =>
    options.method === 'POST' ? ok(deleteReply, 'offline-delete-reply') : fetchImpl(url, options)});
  await save();
  for (const [layer, id, parentId] of [['project', projectId, null], ['promotion', promotionId, existingId]]) {
    const input = {...scope, layer, id, parentId, requestKey: 'offline-delete-receipt', requireEmptyChildren: true,
      checkAllowed: () => true};
    const partialReplies = [{}, {[`${layer}_ids`]: [number(existingId)]},
      {[`${layer}_ids`]: [number(id)], errors: [{[`${layer}_id`]: number(id), error_message: 'offline failure'}]}];
    if (layer === 'promotion') partialReplies.push({promotion_ids: [number(id)], project_id: number(projectId), errors: []});
    for (const partial of partialReplies) {
      deleteReply = partial;
      assert.equal((await platform.deleteLayer(input)).status, 'unknown');
    }
    deleteReply = {[`${layer}_ids`]: [number(id)], errors: []};
    assert.equal((await platform.deleteLayer(input)).status, 'acknowledged');
  }
});

test('a conflicting parent in the delete receipt leaves an absent promotion and its project pending', async t => {
  const {rows, calls, fetchImpl} = fakeAPI();
  let submittedDeletes = 0;
  const {directory, platform, save, revision} = await setup(t, {fetchImpl: (url, options) => {
    if (options.method === 'POST' && url.pathname === path('promotion', 'delete')) {
      submittedDeletes++;
      assert.deepEqual(exact(options.body).promotion_ids, [promotionId]);
      rows.promotion.get(promotionId).project_id = number(existingId);
      return Response.json({code: 0, project_id: number(existingId),
        data: {promotion_ids: [number(promotionId)]}, request_id: 'offline-conflicting-parent'});
    }
    return fetchImpl(url, options);
  }});
  await save();
  const book = createClosedAdBook({directory, platform, clock});
  t.after(() => book.close());
  const request = {...scope, templateId, templateRevision: revision, requestId: 'offline-conflicting-delete',
    anchorId: 'offline-anchor', purpose: 'production'};
  const approval = {checkAllowed: () => true};
  assert.equal((await book.create(request, approval)).status, 'verified');
  for (const action of ['cleanup', 'inspect', 'cleanup']) {
    const operation = await book[action](request, approval);
    assert.equal(operation.status, 'cleanup_pending');
    assert.equal(operation.layers[1].deleteStatus, 'submitting');
    assert.equal(operation.layers[1].deletePlatformRequestId, 'offline-conflicting-parent');
  }
  assert.equal(submittedDeletes, 1);
  assert.ok(calls.every(call => call.action !== 'delete'));
  assert.equal(rows.project.has(projectId), true);
  assert.equal(rows.promotion.get(promotionId).project_id.rawJSON, existingId);
});
