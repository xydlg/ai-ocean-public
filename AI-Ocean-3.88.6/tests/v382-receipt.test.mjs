import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const created = Date.parse('2026-12-22T10:00:00+08:00');
const first = created + 2000, second = created + 4000, readAt = created + 5000;
const accountId = '9007199254740993', roomId = '38201', requestId = '38202', device = 'operator';
const projectId = '9007199254740995', promotionId = '9007199254740997', budgetFen = 20000;
const template = {templateId: 'one', fingerprint: 'a'.repeat(64), awemeId: 'host382', budgetFen, bidFen: 1200};
const project = {layer: 'project', id: projectId, createStatus: 'received', enabled: false, verifiedAt: first, budgetFen};
const promotion = {layer: 'promotion', id: promotionId, createStatus: 'received', enabled: false, verifiedAt: second, budgetFen: null};
const failed = {layer: 'project', id: null, createStatus: 'failed', enabled: null, verifiedAt: null, budgetFen: null};
const single = {state: 'verified', projectId, promotionId: null, enabled: false, layers: [project]};
const pair = {...single, promotionId, layers: [project, promotion]};
const partial = {...single, state: 'projectOnly', layers: [project, {...failed, layer: 'promotion'}]};
const allowance = {roomRemaining: 50000, accountRemaining: 40000};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {controlStore} = await load('control-store');
  const {initializeLeases} = await load('operations-leases');
  const {createCreationStore} = await load('creation-center-store');
  const {openCreationStore} = await load('creation-client-store');

  function ledger(t, edition) {
    const directory = mkdtempSync(join(tmpdir(), 'receipt382-'));
    const target = {roomId, accountId, edition};
    const plan = {source: 'managed', target, template, grantId: 'once', original: ['38203'],
      identity: {company, ...target, anchorId: '38204', startedAt: created - 600000, awemeId: template.awemeId},
      layers: edition === 'standard' ? ['project'] : ['project', 'promotion']};
    const grant = {...target, ...template, requestId, approvedAt: created, model: 'local', targetCostFen: 1000, targetOrders: 20};
    let db, control, store, client, at = created;
    t.after(() => {
      db?.close();
      client?.close();
      rmSync(directory, {recursive: true, force: true});
    });
    function open() {
      db?.close();
      client?.close();
      db = new DatabaseSync(join(directory, 'center.sqlite'));
      control = controlStore(db);
      initializeLeases(db);
      store = createCreationStore(db, () => at);
      client = openCreationStore({dataDirectory: directory, scope: 'c'.repeat(64), now: () => at});
    }
    open();
    client.begin(grant);
    client.markPending(grant);
    const row = store.reserve(device, requestId, plan, created + 90000);
    const guard = () => assert.equal(store.remaining(target, allowance, requestId), 40000);
    at = first;
    assert.equal(store.permit(row, plan, {requestId, layer: 'project', parentId: null}, guard), true);
    function sendPromotion() {
      at = Math.max(at, second);
      return store.permit(row, plan, {requestId, layer: 'promotion', parentId: projectId}, guard);
    }
    function finish(result, interrupted, reviewing) {
      at = Math.max(at, readAt);
      store.finish(requestId, plan, result, interrupted, reviewing);
      const ticket = store.ticket(requestId);
      assert.equal(client.accept(ticket, grant).state, ticket.state);
      assert.equal(ticket.sentAt, first);
      assert.equal(store.available(plan), false);
      return ticket;
    }
    function pending(result) {
      const ticket = finish(result, false, true);
      assert.equal(ticket.state, 'pending', JSON.stringify(result));
      assert.equal(control.active(accountId).requestId, requestId);
      assert.equal(client.activeRequest(target), requestId);
      assert.throws(() => store.remaining(target, allowance), {status: 409});
      return ticket;
    }
    function recover(result, state) {
      at = created + 130000;
      open();
      assert.equal(store.ticket(requestId).state, 'pending');
      assert.equal(client.activeRequest(target), requestId);
      const ticket = finish(result, false, true);
      assert.equal(ticket.state, state);
      assert.equal(ticket.enabled, state === 'failed' ? null : false);
      assert.equal(control.active(accountId), undefined);
      assert.equal(client.activeRequest(target), undefined);
      assert.equal(store.remaining(target, allowance), state === 'failed' ? 40000 : 40000 - budgetFen);
      open();
      assert.equal(client.get(grant).state, state);
      assert.deepEqual(finish(null, false, true), ticket);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    }
    return {store, plan, sendPromotion, finish, pending, recover, advance: ms => { at += ms; }};
  }

  test(company + ' 智擎创建须有原请求、已收回执、派发后关闭回读和原模板预算', t => {
    const {plan, store, pending, recover} = ledger(t, 'standard');
    const altered = {...plan, template: {...template, budgetFen: budgetFen + 1}};
    store.finish(requestId, altered, {...single, layers: [{...project, budgetFen: budgetFen + 1}]}, false, true);
    assert.equal(store.ticket(requestId).state, 'pending');
    const legacy = {layer: 'project', id: projectId, enabled: false, verifiedAt: readAt};
    for (const layer of [legacy, {...legacy, budgetFen}, {...legacy, createStatus: 'received'},
      ...[{verifiedAt: first - 1}, {verifiedAt: readAt + 1}, {verifiedAt: String(first)}, {budgetFen: budgetFen + 1},
        {budgetFen: null}, {budgetFen: String(budgetFen)}, {createStatus: 'failed'}, {createStatus: 'submitting'},
        {id: '38203'}, {enabled: null}].map(patch => ({...project, ...patch}))]) {
      assert.equal(pending({...single, layers: [layer]}).observedAt, null);
    }
    for (const layers of [null, {}, [], [null], [project, promotion]]) pending({...single, layers});
    pending({...single, promotionId: undefined});
    recover(single, 'verified');
  });

  test(company + ' 标准版按层核对两次派发和父子 ID，单元不含项目预算', t => {
    const {sendPromotion, pending, recover} = ledger(t, 'marketing');
    assert.equal(sendPromotion(), true);
    pending(partial);
    pending({...pair, projectId: '38205', layers: [{...project, id: '38205'}, promotion]});
    for (const layers of [[{...project, verifiedAt: first - 1}, promotion], [project, {...promotion, verifiedAt: second - 1}],
      [{...project, verifiedAt: readAt}, promotion], [project, {...promotion, createStatus: 'failed'}],
      [{...project, budgetFen: budgetFen - 1}, promotion], [project, {...promotion, budgetFen}],
      [project, {...promotion, id: projectId}], [promotion, project], [project], [project, null]]) {
      pending({...pair, layers});
    }
    recover(pair, 'verified');
  });

  test(company + ' 任一层开启时保留高风险告警，旧回读不能消除告警', t => {
    const {sendPromotion, pending, recover, advance} = ledger(t, 'marketing');
    assert.equal(sendPromotion(), true);
    const enabled = {...pair, layers: [project, {...promotion, enabled: true, verifiedAt: null}]};
    const alert = pending(enabled);
    assert.equal(alert.enabled, true);
    assert.equal(alert.observedAt, readAt);
    assert.deepEqual(pending(pair), alert);
    advance(2);
    const latest = pending(enabled);
    assert.equal(latest.observedAt, readAt + 2);
    const closed = verifiedAt => ({...pair, layers: pair.layers.map(layer => ({...layer, verifiedAt}))});
    assert.deepEqual(pending(closed(readAt + 1)), latest);
    recover(closed(readAt + 2), 'verified');
  });

  test(company + ' 仅父项目结案须经复核，单元失败明细不得含回读时间或金额', t => {
    const {finish, pending, recover, sendPromotion} = ledger(t, 'marketing');
    assert.equal(finish(partial, false, false).state, 'pending');
    assert.equal(sendPromotion(), false);
    for (const patch of [{verifiedAt: readAt}, {budgetFen}, {enabled: false}, {createStatus: 'ready'}]) {
      pending({...partial, layers: [project, {...partial.layers[1], ...patch}]});
    }
    recover(partial, 'projectOnly');
  });

  for (const edition of ['standard', 'marketing']) {
    test(company + ' ' + edition + ' 确认项目未创建且后续层未发送才释放额度', t => {
      const {finish, pending, recover} = ledger(t, edition);
      const layers = edition === 'standard' ? [failed] : [failed, {...failed, layer: 'promotion', createStatus: 'ready'}];
      const result = {state: 'failed', enabled: null, projectId: null, promotionId: null, layers};
      assert.equal(finish(result, true, false).state, 'pending');
      pending({...result, layers: []});
      pending({...result, layers: [{...failed, budgetFen}, ...layers.slice(1)]});
      if (edition === 'marketing') pending({...result, layers: [failed, partial.layers[1]]});
      recover(result, 'failed');
    });
  }
}
