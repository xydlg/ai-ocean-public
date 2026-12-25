import assert from 'node:assert/strict';
import test from 'node:test';
import {empty, openTeam, revoke} from './v3886-team-fixture.mjs';

function assertScope(row, expected) {
  for (const key of Object.keys(empty)) assert.deepEqual(row[key], expected[key]);
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 停监后普通改名保留隐藏户，全撤预检与审计一致，重选、重启均不恢复权限和旧租约', async t => {
    const f = await openTeam(t, company);
    const {a, b, c, live, ids, team, row, stored, preview, control} = f;
    const rename = {...revoke, revokeAll: false, name: '晚班', ...f.visible};
    const ordinary = await preview(rename);
    assert.partialDeepStrictEqual(ordinary, {revokeAll: false, hiddenCount: 1, retainedHiddenCount: 1});
    assertScope(ordinary.operator, f.visible);
    assert.ok(!JSON.stringify(ordinary).includes(a));
    const renamed = await team(rename);
    assert.partialDeepStrictEqual(renamed.audit[0], {action: 'save', hiddenCount: 1, retainedHiddenCount: 1});
    assert.equal(stored().bindings.length, 3);
    await f.toggle(true);
    assert.partialDeepStrictEqual(await row(), {name: '晚班', viewIds: ids, controlIds: ids, managedIds: ids, hiddenCount: 0});
    await f.toggle(false);
    const room = {roomId: live.roomId, accountIds: [b, c], leaseId: '388601'};
    const roomAction = request => control({action: 'workspace', domain: 'safety', request});
    await roomAction({...room, action: 'startRoom', targetCostFen: 5000, targetOrders: 100});
    const {detail} = (await f.detail(c)).accounts.find(item => item.accountId === c);
    const id = detail.standard.find(item => item.awemeId === live.awemeId).id;
    const lease = {roomId: live.roomId, accountId: c, leaseId: '388602'};
    await control({...lease, action: 'claimManaged', roomLeaseId: room.leaseId, durationMinutes: 2, maxActions: 1,
      targets: [{edition: 'standard', id, enable: false, pause: true}]});
    assert.equal((await f.list()).leases.length, 2);
    const clear = {...revoke, name: rename.name, version: 2};
    const check = await preview(clear);
    assert.partialDeepStrictEqual(check, {revokeAll: true, hiddenCount: 1, retainedHiddenCount: 0});
    assertScope(check.operator, empty);
    assert.ok(!JSON.stringify(check).includes(a));
    const saved = await team(clear);
    assert.equal(saved.version, 3);
    assert.deepEqual(saved.leases, []);
    assert.partialDeepStrictEqual(saved.audit[0], {version: 3, action: 'revokeAll', hiddenCount: 1, retainedHiddenCount: 0});
    const audit = f.center.db.prepare('SELECT changes FROM td_team_audit WHERE version=3').get();
    const [change] = JSON.parse(audit.changes);
    assert.equal(change.before.bindings.length, 3);
    assert.deepEqual(change.after, stored());
    assertScope(stored(), empty);
    assert.deepEqual(stored().bindings, []);
    assert.equal(f.center.db.prepare('SELECT count(*) n FROM td_safety_room_lease').get().n, 0);
    assert.equal(f.center.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE leaseId=?').get(lease.leaseId).leaseUntil, null);
    await f.toggle(true);
    for (const reload of [false, true]) {
      if (reload) await f.restart();
      assertScope(await row(), empty);
      assertScope(await f.overview(), empty);
      assert.deepEqual((await row()).bindings, []);
      assert.deepEqual((await f.list()).leases, []);
      await assert.rejects(control({...lease, action: 'renewManaged'}), {status: 403});
    }
    const regrant = {...rename, version: 3};
    await preview(regrant);
    await team(regrant);
    await assert.rejects(control({...lease, action: 'renewManaged'}), {status: 409});
    await assert.rejects(roomAction({...room, action: 'renewRoom'}), {status: 409});
  });

  test(company + ' 全撤终止未发调控和创建许可，已发未决保留原请求并禁止追加步骤', async t => {
    const f = await openTeam(t, company);
    const {controlStore} = await f.load('control-store');
    const {createCreationStore} = await f.load('creation-center-store');
    const {initializeLeases} = await f.load('operations-leases');
    initializeLeases(f.center.db);
    const store = controlStore(f.center.db);
    const creation = createCreationStore(f.center.db, f.now);
    const reserve = (accountId, host, requestId) => {
      const target = {accountId, roomId: host.roomId, edition: 'marketing'};
      const plan = {target, identity: {...target, awemeId: host.awemeId}, source: 'managed', grantId: 'grant-' + requestId,
        template: {budgetFen: 15000}, layers: ['project', 'promotion'], original: []};
      return creation.reserve(f.principal(), requestId, plan, f.now() + 60_000);
    };
    await f.toggle(true);
    const checking = reserve(f.a, f.hidden, '388603');
    assert.equal(checking.state, 'checking');
    const {detail} = (await f.detail(f.c)).accounts.find(item => item.accountId === f.c);
    const id = detail.standard.find(item => item.awemeId === f.live.awemeId).id;
    const target = {roomId: f.live.roomId, accountId: f.c, edition: 'standard', id, enabled: false};
    const manual = {action: 'prepare', requestId: '388604', source: 'manual', target};
    assert.equal((await f.control(manual)).state, 'prepared');
    await f.preview(revoke);
    assert.equal(store.get(checking.requestId).revokedAt, null);
    assert.equal(store.get(manual.requestId).state, 'granted');
    await f.team(revoke);
    for (const {requestId} of [manual, checking]) {
      const row = store.get(requestId);
      assert.equal(row.state, 'revoked');
      assert.equal(row.sentAt, null);
      assert.ok(row.revokedAt >= row.createdAt);
    }
    const grant = {...revoke, version: 2, revokeAll: false, viewIds: f.ids, controlIds: f.ids, managedIds: f.ids};
    await f.preview(grant);
    await f.team(grant);
    const commit = {action: 'commit', requestId: manual.requestId, confirmParentId: null};
    assert.equal((await f.control(commit)).state, 'cancelled');
    const pending = reserve(f.a, f.hidden, '388605');
    const sentAt = f.now();
    assert.ok(store.send(pending.requestId, pending.owner, 0, sentAt, sentAt + 60_000));
    await assert.rejects(f.toggle(false), {status: 409});
    const clear = {...revoke, version: 3};
    await f.preview(clear);
    await f.team(clear);
    const outstanding = store.get(pending.requestId);
    assert.equal(outstanding.state, 'pending');
    assert.equal(outstanding.sentAt, sentAt);
    assert.ok(outstanding.revokedAt >= sentAt);
    assert.equal(store.send(pending.requestId, pending.owner, 1, f.now(), sentAt + 60_000), false);
    assert.deepEqual((await f.list()).handoverPending.map(row => row.requestId), [pending.requestId]);
    await f.restart();
    assert.deepEqual((await f.list()).handoverPending.map(row => row.requestId), [pending.requestId]);
    const restored = {...grant, version: 4};
    await f.preview(restored);
    await f.team(restored);
    assert.equal((await f.control(commit)).state, 'cancelled');
  });

  test(company + ' 全撤拒绝混合授权、旧版含糊空列表和失效确认，换证后不能沿用原绑定', async t => {
    const f = await openTeam(t, company);
    const legacy = {...revoke};
    delete legacy.revokeAll;
    await assert.rejects(f.preview(legacy), {status: 409});
    await assert.rejects(f.team(legacy), {status: 409});
    for (const patch of [{viewIds: [f.b]}, {managedAwemeIds: [f.live.awemeId]}, {revokeAll: 1}]) {
      await assert.rejects(f.preview({...revoke, ...patch}), {status: 400});
      await assert.rejects(f.direct({...revoke, ...patch, action: 'preflight'}), {status: 400});
      await assert.rejects(f.direct({...revoke, ...patch}), {status: 400});
    }
    await assert.rejects(f.team(revoke), {status: 409});
    await f.preview(revoke);
    await assert.rejects(f.team({...revoke, revokeAll: false}), {status: 409});
    await f.toggle(true);
    await f.toggle(false);
    await assert.rejects(f.team(revoke), {status: 409});
    await f.preview(revoke);
    f.rotate();
    await assert.rejects(f.team(revoke), {status: 409});
    await assert.rejects(f.team({...legacy, ...f.visible}), {status: 409});
    await assert.rejects(f.overview(), {status: 401});
    assert.equal((await f.row()).needsApproval, true);
    const next = {...revoke, revokeAll: false, ...f.visible, name: '新投手'};
    const check = await f.preview(next);
    assert.equal(check.retainedHiddenCount, 0);
    const saved = await f.team(next);
    assert.equal(saved.version, 2);
    assert.equal(f.stored().principal, f.principal());
    await f.toggle(true);
    await f.restart();
    const current = await f.row();
    assertScope(current, f.visible);
    assert.deepEqual(current.bindings, []);
    assert.partialDeepStrictEqual(current, {name: '新投手', hiddenCount: 0});
  });

  test(company + ' 全部隐藏时仍可改名，全撤不重新启用已暂停投手', async t => {
    const f = await openTeam(t, company);
    await f.toggleLive(false);
    const rename = {...revoke, name: '晚班', revokeAll: false};
    const preview = await f.preview(rename);
    assert.partialDeepStrictEqual(preview, {hiddenCount: 3, retainedHiddenCount: 3});
    assertScope(preview.operator, empty);
    await f.team(rename);
    assert.equal(f.stored().bindings.length, 3);
    await f.team({action: 'suspend', deviceId: 'desk', version: 2});
    const clear = {...revoke, name: rename.name, version: 3};
    assert.equal((await f.preview(clear)).operator.status, 'suspended');
    await f.team(clear);
    await f.toggle(true);
    await f.toggleLive(true);
    await f.restart();
    const current = await f.row();
    assertScope(current, empty);
    assert.deepEqual(current.bindings, []);
    assert.partialDeepStrictEqual(current, {status: 'suspended', hiddenCount: 0});
    await f.team({action: 'resume', deviceId: 'desk', version: 4});
    assertScope(await f.overview(), empty);
  });
}
