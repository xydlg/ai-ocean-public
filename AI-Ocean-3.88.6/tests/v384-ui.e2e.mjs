import assert from 'node:assert/strict';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const minute = 60_000, day = 1_440 * minute;
const load = (company, name) => import('../' + company + '/src/' + company + '/' + name + '.mjs');
const button = (frame, name) => frame.getByRole('button', {name, exact: true});
const hex = size => randomBytes(size).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const requestId = '234567891234567890123456789';
const reason = '完整分析、投放账户和原始事件编号不得出现在专家经验面板';

async function publish(company, root, stack) {
  const {startCenter} = await load(company, 'server');
  const {centerConnection} = await load(company, 'client-config');
  const {callCenter, centerState} = await load(company, 'client-center');
  const {startDemoSources, demoAccounts, demoAnchorLabels} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  let offset = -6 * day;
  const now = () => Date.now() + offset;
  const source = await startDemoSources({now, standalone: true, openedAt: now() - 30 * minute});
  stack.defer(() => source.close());
  const ids = demoAccounts.map(row => row.accountId);
  const tokens = {admin: randomUUID(), operator: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: digest(token), accountIds: ids,
    controlAccountIds: id === 'operator' ? ids : []}));
  const center = await startCenter({directory: join(root, 'center'), detailDirectory: root, now, port: 0, host: '127.0.0.1',
    devices, adminDeviceIds: ['admin'], collectionAccountIds: ids, ocean: source.ocean, intervalMs: 3_600_000,
    anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} :
      {adScope: 'account'})});
  stack.defer(() => center.close());
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  await center.center.tick();
  center.center.watch('admin', ids, ids);
  await center.center.tick();
  const connection = centerConnection(center.url, tokens.admin);
  const send = async request => (await callCenter(connection, '/api/control',
    {action: 'workspace', domain: 'knowledge', request}, AbortSignal.timeout(12_000))).data;
  const state = () => centerState(connection, AbortSignal.timeout(12_000), 'summary');
  const {roomId, accountIds} = (await state()).rooms.find(row => row.status === 'END');
  const event = {id: randomUUID(), kind: 'experience', action: 'observe', at: now(), roomId, accountIds, model: '复核', reason};
  assert.equal((await send({action: 'agentSubmit', event})).accepted, true);
  const entry = {id: event.id, checks: ['cost', 'delay', 'budget'], level: 'check', stage: 'any', condition: 'positive'};
  const {version} = await send({action: 'expertPublish', base: '', entries: [entry]});
  const detail = {grade: 'observe', scene: 'idle', context: ['spent'], facts: [{metric: 'sessions', n: 4}], limits: ['natural']};
  await writeFile(join(root, 'expert-details.json'), JSON.stringify({company, version, schema: 1,
    entries: [{...entry, detail}]}), {mode: 0o600});
  offset = 0;
  await center.center.tick();
  await center.center.tick();
  const view = await state();
  assert.equal(view.health.expert.version, version);
  const {ref} = view.health.expert.catalog[0];
  return {center, tokens, connection, view, event, ref, version, send, entry};
}

async function history(company, directory, {connection, view, ref, version, event}) {
  const {deviceScope} = await load(company, 'client-config');
  const {openPrivateDb, privateDirectory} = await load(company, '../runtime/private-db');
  const {createLearningStore} = await load(company, 'learning-store');
  const {createExpertAudit, expertAuditAccess} = await load(company, 'expert-audit');
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'learning.sqlite');
  try {
    const store = createLearningStore({db, scope: deviceScope(connection, 'learning')});
    const audit = createExpertAudit({store, access: expertAuditAccess(view)});
    let at = Date.now() - 30 * minute;
    const record = data => audit.record({at: at += minute, roomId: event.roomId, round: hex(8), ...data});
    for (let i = 0; i < 19; i++) record({kind: 'analysis', phase: 'skipped', usage: null,
      model: 'not_sent', reason: 'history_off'});
    record({kind: 'creation', phase: 'skipped', outcome: 'blocked', usage: null, model: 'not_sent', reason: 'control'});
    const items = [['cost', 'used', 'cost'], ['delay', 'ignored', 'none'], ['budget', 'conflict', 'risk']]
      .map(([code, status, basis]) => ({token: hex(8), source: ref, code, status, basis}));
    record({kind: 'analysis', phase: 'returned', reason: 'referenced', model: 'returned', usage: {version, items}});
    record({kind: 'managed', phase: 'skipped', outcome: 'blocked', reason: 'reference_changed', model: 'returned',
      usage: {version, items, proof: hex(32)}});
    record({kind: 'managed', phase: 'returned', action: 'pause', outcome: 'verified', requestId, reason: 'referenced',
      model: 'returned', usage: {version, items, proof: hex(32)}});
    const {events, storage} = audit.read();
    assert.equal(storage, 'local');
    assert.equal(events.length, 23);
    return events;
  } finally { db.close(); }
}

async function open(company, directory, centerUrl, token, browser, stack) {
  const {startClient} = await load(company, 'client');
  const client = await startClient({directory, port: 0, centerUrl, token, gptSource: 'local'});
  stack.defer(() => client.close());
  const page = await browser.newPage({viewport: {width: 1366, height: 940}, locale: 'zh-CN', serviceWorkers: 'block'});
  stack.defer(() => page.close());
  page.setDefaultTimeout(18_000);
  const errors = [], reads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== client.url) errors.push('非本机请求');
    if (pathname === '/api/learning') reads.push(request.postDataJSON().action);
    if (['/api/operation', '/api/analyze', '/api/gpt/login'].includes(pathname) ||
        pathname === '/api/managed' && request.postDataJSON().action !== 'status') errors.push(pathname);
  });
  const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
  async function request(action, trigger) {
    const [response] = await Promise.all([page.waitForResponse(reply => reply.url() === client.url + '/api/learning' &&
      reply.request().postDataJSON().action === action), trigger.click()]);
    const data = await response.json();
    assert.equal(response.status(), 200, data.error);
    await dialog.locator('#learning-content[data-ready="true"][aria-busy="false"]').waitFor();
    return data;
  }
  await page.goto(client.url);
  await page.locator('#open-learning:enabled').click();
  await dialog.locator('#learning-content[data-ready="true"][aria-busy="false"]').waitFor();
  if (await button(dialog, '本机').count()) await request('overview', button(dialog, '本机'));
  await dialog.getByRole('tab', {name: '更多', exact: true}).click();
  return {page, errors, reads, dialog, panel, request};
}

async function layout(page, panel) {
  for (const width of [320, 390, 768, 920, 1440]) {
    await page.setViewportSize({width, height: 920});
    const overflow = await panel.evaluate(root => [root, ...root.querySelectorAll('button, dt, dd, label, th, td, summary, table, progress')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => [node.tagName, node.className]));
    assert.deepEqual(overflow, [], '页面宽度 ' + width);
  }
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 管理员可追溯同版来源，分别核对送达、自报、回读和备份，投手无审计入口', async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'v384-ui-'));
    const stack = new AsyncDisposableStack();
    t.after(() => stack.disposeAsync());
    stack.defer(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const f = await publish(company, root, stack);
    const directory = join(root, 'client');
    const events = await history(company, directory, f);
    const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ]});
    stack.defer(() => browser.close());
    const {page, errors, reads, panel, dialog, request} = await open(company, directory, f.center.url, f.tokens.admin, browser, stack);
    const data = await request('expertAudit', button(panel, '专家经验'));
    assert.deepEqual(data.events, events);
    assert.equal(data.catalog[0].ref, f.ref);
    const view = panel.locator('.learning-expert');
    const table = view.getByRole('table', {name: '本机专家经验记录'});
    assert.match(await view.innerText(), /48 小时内到期/u);
    assert.match(await view.innerText(), /自动备份/u);
    const metrics = await view.locator('.learning-metrics dd').allTextContents();
    assert.deepEqual(metrics, ['23', '2', '20', '1', '1', '1', '1', '0']);
    const latest = table.locator('tbody tr').first();
    assert.match(await latest.innerText(), /确认送达.*自报采纳.*自报忽略.*自报冲突.*回读已核实/su);
    assert.ok((await latest.innerText()).includes(requestId.slice(-8)));
    assert.equal(await table.locator('tbody tr').count(), 20);
    assert.match(await table.innerText(), /送达待核.*对照组或试验未分入辅助组.*历史辅助未开启/su);
    await latest.locator('summary').first().click();
    assert.ok((await latest.innerText()).includes(data.catalog[0].detail));
    await view.locator('summary').filter({hasText: '已发布目录'}).click();
    const catalog = view.getByRole('table', {name: '已发布目录'});
    assert.ok((await catalog.innerText()).includes(f.ref));
    assert.match(await catalog.innerText(), company === 'orgbravo' ? /已有实单/u : /已有归因付费/u);
    for (const secret of [f.event.id, f.event.roomId, ...f.event.accountIds, requestId, reason, events[0].usage.proof,
      ...events[0].usage.items.map(row => row.token)]) assert.ok(!(await view.textContent()).includes(secret));
    await layout(page, panel);
    await button(view, '下一页').click();
    assert.equal(await table.locator('tbody tr').count(), 3);
    const search = view.getByRole('searchbox', {name: '搜索核对记录'});
    await search.fill(f.ref);
    assert.equal(await table.locator('tbody tr').count(), 3);
    await view.getByRole('combobox', {name: '送达状态'}).selectOption('sent');
    assert.equal(await table.locator('tbody tr').count(), 2);
    await search.fill(events[0].round);
    assert.equal(await table.locator('tbody tr').count(), 1);
    assert.equal(reads.filter(action => action === 'expertAudit').length, 1);
    const central = await request('central', button(dialog, '中心只读'));
    assert.equal(central.admin, true);
    assert.ok(central.backup.total >= events.length);
    assert.match(await panel.locator('.learning-backup').innerText(), /自动备份.*条记录.*共享经验卡/su);
    await layout(page, panel);
    const next = await f.send({action: 'expertPublish', base: f.version, entries: [{...f.entry, checks: ['speed']}]});
    const changed = await request('expertAudit', button(panel, '本机专家经验'));
    assert.equal(changed.version, next.version);
    assert.notEqual(changed.version, data.version);
    assert.doesNotMatch(await view.innerText(), /48 小时内到期/u);
    assert.match(await latest.innerText(), /当前目录无法核对/u);
    assert.equal(await latest.locator('summary').count(), 0);
    assert.ok(!(await view.textContent()).includes(data.catalog[0].detail));
    await f.send({action: 'expertPublish', base: next.version, entries: []});
    const removed = await request('expertAudit', button(dialog, '刷新'));
    assert.equal(removed.version, null);
    assert.match(await view.innerText(), /暂无可用的专家经验目录/u);
    assert.match(await latest.innerText(), /自报采纳/u);
    const second = await open(company, join(root, 'empty'), f.center.url, f.tokens.admin, browser, stack);
    const conflict = await second.request('expertAudit', button(second.panel, '专家经验'));
    assert.equal(conflict.backup.error, 'conflict');
    assert.ok(conflict.backup.stalledSince > 0);
    assert.match(await second.panel.innerText(), /备份失败.*版本冲突.*重试/su);
    assert.doesNotMatch(await second.panel.innerText(), /分钟没有进展/u);
    assert.match(await second.panel.innerText(), /暂无专家经验记录/u);
    const warnings = await second.page.evaluate(async ({pending, current}) => {
      const {backupReminder} = await import('./learning.js');
      const read = (row, elapsed) => {
        const notice = backupReminder(row, pending.stalledSince + elapsed);
        return notice && [notice.textContent, notice.dataset.tone ?? ''];
      };
      return [read(pending, 899_999), read(pending, 900_000), read(pending, 1_799_999),
        read(pending, 1_800_000), read(current, 86_400_000)];
    }, {pending: conflict.backup, current: central.backup});
    assert.equal(warnings[0], null);
    assert.match(warnings[1][0], /15 分钟没有进展/u);
    assert.equal(warnings[2][1], '');
    assert.match(warnings[3][0], /30 分钟没有进展。请尽快核查/u);
    assert.equal(warnings[3][1], 'bad');
    assert.equal(warnings[4], null);
    const member = await open(company, join(root, 'operator'), f.center.url, f.tokens.operator, browser, stack);
    assert.equal(await button(member.panel, '专家经验').count(), 0);
    assert.equal(await member.panel.locator('.learning-backup').count(), 0);
    assert.deepEqual(errors.concat(second.errors, member.errors), []);
    assert.equal(f.center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });
}
