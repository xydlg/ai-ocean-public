import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import {createServer as socketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {marketingPreviewRevision} from '../src/simple/closed-ad-platform.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createCreationStore} from '../src/orgbravo/creation-center-store.mjs';
import {openCreationStore} from '../src/orgbravo/creation-client-store.mjs';
import {creationReceipt} from '../src/orgbravo/creation-client-policy.mjs';
import {createLoopbackCreationDriver} from '../src/orgbravo/creation-driver.mjs';
import {initializeLeases, operationExclusion} from '../src/orgbravo/operations-leases.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {localRecordsIdle} from '../src/orgbravo/update-idle.mjs';

const accountId = '9223372036854775791';
const projectId = '9223372036854775792';
const promotionId = '9223372036854775793';
const awemeId = '9223372036854775794';
const scope = {company: 'orgbravo', accountId, edition: 'marketing'};
const raw = JSON.rawJSON;
const parse = body => JSON.parse(body, (_, value, ctx) => typeof value === 'number' ? ctx.source : value);
const permissions = ['project', 'promotion'].flatMap(layer =>
  ['GET /open_api/v3.0/' + layer + '/list/', 'POST /open_api/v3.0/' + layer + '/create/']);

function template() {
  const id = 'dual';
  const preview = {mode: 'dry_run', advertiser_id: raw(accountId), project_endpoint: '/v3.0/project/create/',
    promotion_endpoint: '/v3.0/promotion/create/', missing_fields: [], preflight_summary: {online_material_snapshot: true},
    selected_plan_template: {name: id, bindings: {advertiser_id: raw(accountId), channel: 'marketing'}},
    project_payload: {advertiser_id: raw(accountId), operation: 'DISABLE', name: '离线父项目',
      delivery_setting: {budget_mode: 'BUDGET_MODE_DAY', budget: raw('280.01'), bid_type: 'CUSTOM', cpa_bid: raw('10.15')}},
    promotion_payload: {advertiser_id: raw(accountId), operation: 'DISABLE', name: '离线单元',
      project_id: '{{project_id}}', native_setting: {aweme_id: raw(awemeId)},
      promotion_materials: {video_material_list: [{video_id: 'isolated-video'}]}}};
  const reviewedRevision = marketingPreviewRevision(scope, id, JSON.stringify(preview));
  return {id, name: '企业乙双层', preview, reviewedRevision, awemeId, budgetFen: 28001, bidFen: 1015};
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-pair-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const socketPath = join(directory, 'grant.sock');
  const token = randomBytes(24).toString('hex');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE ads (id TEXT PRIMARY KEY, layer TEXT, advertiser TEXT, parent TEXT, payload TEXT) STRICT');
  db.exec('CREATE TABLE grants (layer TEXT PRIMARY KEY, parent TEXT, request TEXT) STRICT');
  const save = db.prepare('INSERT INTO ads VALUES (?,?,?,?,?)');
  const rows = () => db.prepare('SELECT * FROM ads ORDER BY rowid').all();
  const get = db.prepare('SELECT * FROM ads WHERE layer=? AND advertiser=? AND (? IS NULL OR id=?) AND (? IS NULL OR parent=?)');
  const state = {grants: 0, writes: [], reads: [], errors: [],
    grant: {app_id: raw(orgbravoAppId), access_token: token, access_token_expires_at: Date.now() + 120_000}};
  const broker = socketServer(socket => {
    state.grants++;
    socket.end(JSON.stringify(state.grant));
  });
  const api = httpServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const [, layer, action] = /^\/open_api\/v3\.0\/(project|promotion)\/(create|list)\/$/u.exec(url.pathname);
      const key = layer + '_id';
      assert.ok(request.headers['access-token'] === token);
      assert.equal(request.headers['accept-encoding'], 'identity');
      const send = data => response.end(JSON.stringify({code: 0, data, request_id: 'trace-' + layer}));
      if (action === 'create') {
        assert.equal(request.method, 'POST');
        let body = '';
        for await (const chunk of request) body += chunk;
        assert.equal(Number(request.headers['content-length']), Buffer.byteLength(body));
        const payload = parse(body);
        assert.equal(payload.advertiser_id, accountId);
        assert.equal(payload.operation, 'DISABLE');
        assert.equal(payload[key], undefined);
        const id = layer === 'promotion' ? promotionId : projectId;
        const parent = payload.project_id ?? null;
        assert.equal(parent, layer === 'promotion' ? projectId : null);
        if (parent) assert.equal(payload.native_setting.aweme_id, awemeId);
        else assert.equal(payload.delivery_setting.budget, '280.01');
        const authorized = db.prepare('SELECT * FROM grants WHERE layer=?').get(layer);
        assert.equal(authorized.parent, parent);
        state.writes.push(layer);
        save.run(id, layer, accountId, parent, body);
        if (state.disconnect === layer) return response.destroy();
        return send({advertiser_id: raw(accountId), [key]: raw(id), ...(parent && {project_id: raw(parent)})});
      }
      assert.equal(request.method, 'GET');
      assert.equal(url.searchParams.get('advertiser_id'), accountId);
      const fields = JSON.parse(url.searchParams.get('fields'));
      assert.ok(fields.includes('native_setting') && fields.includes('opt_status') && fields.includes(key));
      const {ids, project_id: parent = null} = parse(url.searchParams.get('filtering'));
      const id = ids?.[0] ?? null;
      const size = Number(url.searchParams.get('page_size'));
      state.reads.push({layer, id, parent});
      if (state.disconnectChildren && parent && !id) return response.destroy();
      const list = get.all(layer, accountId, id, id, parent, parent).map(row => {
        const payload = parse(row.payload);
        return {advertiser_id: raw(row.advertiser), [key]: raw(row.id),
          opt_status: payload.operation, status_first: 'DISABLED',
          ...(row.parent && {project_id: raw(row.parent)}), native_setting: payload.native_setting,
          delivery_setting: payload.delivery_setting};
      });
      return send({list, page_info: {page: 1, total_page: list.length ? 1 : 0, page_size: size, total_number: list.length}});
    } catch (error) {
      state.errors.push(error);
      response.destroy();
    }
  });
  for (const [server, ...args] of [[broker, socketPath], [api, 0, '127.0.0.1']]) {
    await new Promise((resolve, reject) => server.once('error', reject).listen(...args, resolve));
  }
  t.after(async () => {
    api.closeAllConnections();
    await Promise.all([api, broker].map(server => new Promise(resolve => server.close(resolve))));
    db.close();
    assert.deepEqual(state.errors, []);
  });
  const authorization = {appId: orgbravoAppId, permissions, verifiedAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 120_000), evidence: 'local-review'};
  const account = {...scope, templates: [template()], authorization, tokenEnv: 'AI_OCEAN_CLOSED_AD_ORGBRAVO_TOKEN'};
  const config = {version: 1, mode: 'execute', accounts: [account]};
  const configure = () => writeFile(join(directory, 'creation.json'), JSON.stringify(config), {mode: 0o600});
  await configure();
  const options = {directory, now: Date.now, socketPath, port: api.address().port};
  const driver = createLoopbackCreationDriver(options);
  const [card] = await driver.list({...scope, awemeId});
  assert.ok(card);
  const request = {...scope, awemeId, ...card, requestId: '2345', anchorId: '100', roomId: '200'};
  const beforeSubmit = ({layer, parentId, requestId}) =>
    db.prepare('INSERT OR IGNORE INTO grants VALUES (?,?,?)').run(layer, parentId, requestId).changes === 1;
  return {db, options, driver, config, configure, account, request, state, rows, input: {...request, beforeSubmit}};
}

test('标准版只逐层发布关闭对象，按新完整 ID 分别回读原户项目、单元、日预算、出价和抖音号', async t => {
  const {driver, input, request, state, options, rows} = await fixture(t);
  const issued = await driver.execute(input);
  assert.deepEqual(state.writes, ['project', 'promotion']);
  assert.equal(issued.state, 'verified');
  assert.equal(issued.projectId, projectId);
  assert.equal(issued.promotionId, promotionId);
  assert.equal(issued.enabled, false);
  assert.deepEqual(issued.layers.map(item => item.enabled), [false, false]);
  assert.equal(issued.layers[0].budgetFen, 28001);
  assert.deepEqual(rows().map(row => row.id), [projectId, promotionId]);
  assert.ok(state.reads.some(item => item.layer === 'project' && item.id === projectId));
  assert.ok(state.reads.some(item => item.layer === 'promotion' && item.id === promotionId && item.parent === projectId));
  const reopened = createLoopbackCreationDriver(options);
  assert.deepEqual(await reopened.execute(input), issued);
  assert.equal((await reopened.review(request)).state, 'verified');
  assert.equal(state.writes.length, 2);
});

test('不完整审核、非企业乙应用、出价与载荷不匹配、混合抖音号或缺少任一层授权都不能执行', async t => {
  const {driver, input, account, state, configure} = await fixture(t);
  const listed = () => driver.list({...scope, awemeId});
  const approved = template();
  for (const fields of [{budgetFen: 3}, {bidFen: null}, {reviewedRevision: 'a'.repeat(64)}, {awemeId: 'other'}]) {
    account.templates = [{...approved, ...fields}];
    await configure();
    assert.deepEqual(await listed(), []);
  }
  const mismatched = template();
  mismatched.preview.project_payload.native_setting = {aweme_id: 'other'};
  mismatched.reviewedRevision = marketingPreviewRevision(scope, mismatched.id, JSON.stringify(mismatched.preview));
  account.templates = [mismatched];
  await configure();
  assert.deepEqual(await listed(), []);
  const enabled = template();
  enabled.preview.promotion_payload.operation = 'ENABLE';
  account.templates = [enabled];
  await configure();
  assert.deepEqual(await listed(), []);
  account.templates = [approved];
  account.authorization.permissions = permissions.slice(0, -1);
  await configure();
  assert.deepEqual(await listed(), []);
  assert.equal((await driver.execute(input)).state, 'failed');
  account.authorization.permissions = permissions;
  await configure();
  state.grant.app_id = '1';
  assert.deepEqual(await listed(), []);
  state.grant.app_id = raw(orgbravoAppId);
  state.grant.access_token_expires_at = Date.now() - 1;
  assert.deepEqual(await listed(), []);
  assert.equal(state.writes.length, 0);
  assert.equal(state.reads.length, 0);
});

test('父项目开启、日预算或出价改变都拦截单元，复核与重放不再提交', async t => {
  for (const [key, value] of [['operation', 'ENABLE'], ['delivery_setting.budget', 9], ['delivery_setting.cpa_bid', 3]]) {
    const {driver, db, input, request, state} = await fixture(t);
    db.exec("CREATE TRIGGER alter_parent AFTER INSERT ON ads WHEN NEW.layer='project' BEGIN " +
      "UPDATE ads SET payload=json_set(payload,'$." + key + "','" + value + "') WHERE id=NEW.id; END");
    const created = await driver.execute(input);
    assert.equal(created.state, 'pending');
    assert.equal(created.projectId, projectId);
    assert.equal(created.promotionId, null);
    assert.equal((await driver.execute(input)).state, 'pending');
    assert.equal((await driver.review(request)).state, 'pending');
    assert.deepEqual(state.writes, ['project']);
  }
});

test('单元最终许可被拒、回执断开或抖音号变更时保留原项目 ID 和所有已知回执', async t => {
  for (const event of ['denied', 'lost', 'aweme']) {
    const {driver, db, input, request, state, rows} = await fixture(t);
    if (event === 'lost') state.disconnect = 'promotion';
    if (event === 'aweme') db.exec("CREATE TRIGGER alter_unit AFTER INSERT ON ads WHEN NEW.layer='promotion' BEGIN " +
      "UPDATE ads SET payload=json_set(payload,'$.native_setting.aweme_id','other') WHERE id=NEW.id; END");
    const result = await driver.execute({...input, beforeSubmit: data =>
      (data.layer === 'project' || event !== 'denied') && input.beforeSubmit(data)});
    assert.equal(result.state, 'pending');
    assert.equal(result.projectId, projectId);
    assert.equal(result.promotionId, event === 'aweme' ? promotionId : null);
    assert.equal((await driver.execute(input)).state, 'pending');
    assert.equal((await driver.review(request)).state, 'pending');
    assert.equal(rows().length, event === 'denied' ? 1 : 2);
    assert.deepEqual(state.writes, event === 'denied' ? ['project'] : ['project', 'promotion']);
  }
});

test('标准版复核发现同一父项目多出其他单元时不能证实原层级完整', async t => {
  const {driver, db, input, request, state} = await fixture(t);
  assert.equal((await driver.execute(input)).state, 'verified');
  db.prepare('INSERT INTO ads SELECT ?,layer,advertiser,parent,payload FROM ads WHERE layer=?')
    .run('9223372036854775789', 'promotion');
  const response = await driver.review(request);
  assert.equal(response.state, 'pending');
  assert.equal(response.projectId, projectId);
  assert.equal(response.promotionId, promotionId);
  assert.deepEqual(state.writes, ['project', 'promotion']);
});

async function partialRequest(t, sendChild) {
  const f = await fixture(t);
  const {options, driver, input, request} = f;
  const {roomId, requestId, edition, templateId, fingerprint, budgetFen, bidFen} = request;
  const target = {roomId, accountId, edition};
  const template = {templateId, awemeId, fingerprint, budgetFen, bidFen};
  const plan = {target, template, source: 'managed', grantId: 'one', identity: {...target, company: 'orgbravo',
    awemeId, anchorId: request.anchorId, startedAt: Date.now() - 60000}, layers: ['project', 'promotion'], original: []};
  const center = new DatabaseSync(':memory:');
  t.after(() => center.close());
  controlStore(center);
  initializeLeases(center);
  const store = createCreationStore(center, Date.now);
  const exclusion = operationExclusion(center);
  const connection = centerConnection('http://127.0.0.1/', randomBytes(24).toString('hex'));
  const localOptions = {dataDirectory: options.directory, scope: deviceScope(connection, 'creation'), now: Date.now};
  let local = openCreationStore(localOptions);
  t.after(() => local.close());
  const grant = {...target, ...template, requestId, model: 'local', approvedAt: Date.now(), targetOrders: 20, targetCostFen: 5000};
  local.begin(grant);
  local.markPending(grant);
  const row = store.reserve('operator', requestId, plan, Date.now() + 90000);
  if (sendChild) f.state.disconnect = 'promotion';
  const issued = await driver.execute({...input, beforeSubmit: event =>
    (event.layer === 'project' || sendChild) && store.permit(row, plan, event, () => assert.ok(input.beforeSubmit(event)))});
  store.finish(requestId, plan, issued, false, false);
  const pending = store.ticket(requestId);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.projectId, projectId);
  local.accept(pending, grant);
  const idle = () => localRecordsIdle(options.directory, connection, Date.now());
  assert.equal(idle(), false);
  assert.throws(() => exclusion.free(target), {status: 409});
  const restored = createCreationStore(center, Date.now);
  const original = restored.lookup({principal: 'operator'}, {...target, requestId, operation: 'review'});
  const review = async () => {
    const result = await createLoopbackCreationDriver(options).review({...request,
      confirmProjectOnly: (...args) => restored.confirmProjectOnly(original, plan, ...args)});
    restored.finish(requestId, plan, result, false, true);
    const receipt = restored.ticket(requestId);
    local.accept(receipt, grant);
    return receipt;
  };
  function reopen() {
    local.close();
    local = openCreationStore(localOptions);
    return local.get(grant);
  }
  return {...f, plan, target, pending, review, idle, reopen, restored, exclusion};
}

test('历史父项目独立回读关闭、无子单元且中心未许可第二层才结案，原键和原授权不重用', async t => {
  const {db, request, options, input, state, review, idle, reopen, plan, target, restored, exclusion, pending} =
    await partialRequest(t, false);
  const path = join(options.directory, 'closed-ad-book.sqlite3');
  const oldBook = new DatabaseSync(path);
  oldBook.exec('DROP TABLE closed_ad_project_only');
  oldBook.close();
  state.disconnectChildren = true;
  assert.equal((await review()).state, 'pending');
  state.disconnectChildren = false;
  db.prepare("INSERT INTO ads VALUES (?,'promotion',?,?,?)").run(promotionId, accountId, projectId, '{"operation":"DISABLE"}');
  assert.equal((await review()).state, 'pending');
  db.prepare('DELETE FROM ads WHERE id=?').run(promotionId);
  db.exec("UPDATE ads SET payload=json_set(payload,'$.operation','ENABLE')");
  assert.equal((await review()).enabled, true);
  assert.throws(() => exclusion.free(target), {status: 409});
  assert.equal(idle(), false);
  db.exec("UPDATE ads SET payload=json_set(payload,'$.operation','DISABLE')");
  const receipt = await review();
  assert.equal(receipt.state, 'projectOnly');
  assert.equal(receipt.enabled, false);
  assert.equal(receipt.projectId, projectId);
  assert.equal(receipt.promotionId, null);
  assert.equal(receipt.sentAt, pending.sentAt);
  assert.equal(reopen().state, 'projectOnly');
  assert.equal(idle(), true);
  exclusion.free(target);
  assert.equal(restored.available(plan), false);
  assert.deepEqual(restored.rows({principal: 'operator', administrator: false}, target), [receipt]);
  for (const patch of [{edition: 'standard'}, {enabled: true}, {promotionId}, {observedAt: null}, {projectId: null}]) {
    assert.throws(() => creationReceipt({...receipt, ...patch}, {...target, edition: patch.edition ?? target.edition}, Date.now()));
  }
  const driver = createLoopbackCreationDriver(options);
  await driver.execute(input);
  const attempts = [];
  await driver.execute({...request, requestId: '2346', beforeSubmit: event => {
    attempts.push(event.layer);
    return input.beforeSubmit(event);
  }});
  assert.deepEqual(attempts, ['project']);
  assert.deepEqual(state.writes, ['project']);
});

test('第二层已获许可但提交回执断开，即使项目下暂时为空也保留未决锁', async t => {
  const {db, review, idle, exclusion, target, state, restored, request} = await partialRequest(t, true);
  db.prepare('DELETE FROM ads WHERE id=?').run(promotionId);
  assert.equal((await review()).state, 'pending');
  assert.equal(restored.ticket(request.requestId).promotionId, null);
  assert.throws(() => exclusion.free(target), {status: 409});
  assert.equal(idle(), false);
  assert.deepEqual(state.writes, ['project', 'promotion']);
});

test('单元提交瞬间父项目被独立开启，最终回读保留两层 ID 和高危提示', async t => {
  const {driver, db, input, request, state} = await fixture(t);
  db.exec("CREATE TRIGGER changed AFTER INSERT ON ads WHEN NEW.layer='promotion' BEGIN " +
    "UPDATE ads SET payload=json_set(payload,'$.operation','ENABLE') WHERE id=NEW.parent; END");
  const response = await driver.execute(input);
  assert.equal(response.state, 'pending');
  assert.equal(response.enabled, true);
  assert.equal(response.projectId, projectId);
  assert.equal(response.promotionId, promotionId);
  db.exec("UPDATE ads SET payload=json_set(payload,'$.operation','DISABLE') WHERE layer='project'");
  assert.equal((await driver.review(request)).state, 'verified');
  assert.deepEqual(state.writes, ['project', 'promotion']);
});
