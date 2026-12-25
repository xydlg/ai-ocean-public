import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const instant = Date.parse('2026-12-12T10:00:00+08:00');
const load = (company, module) => import('../' + company + '/src/' + company + '/' + module + '.mjs');

for (const company of ['orgbravo', 'orgalpha']) {
  const {createSelection, restrictSelection, suspendSelection} = await load(company, 'selection');
  const {createCenter} = await load(company, 'center');
  const {controlStore} = await load(company, 'control-store');
  const {initializeLeases} = await load(company, 'operations-leases');
  const {demoAccounts, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const ids = demoAccounts.map(row => row.accountId);
  const [a, b, c] = ids;
  const {awemeId: first, roomId} = demoAccounts[0].host;
  const other = 'demo_qiuyue';

  async function fixture(t) {
    const db = new DatabaseSync(':memory:');
    let at = instant;
    const now = () => at;
    const source = await startDemoSources({now, openedAt: instant - 600_000, standalone: true});
    const events = [];
    const selection = createSelection({db, now,
      beforeChange() { events.push(['before', db.isTransaction, selection.version()]); },
      changed() {
        events.push(['after', db.isTransaction, selection.version()]);
        center.selectionChanged();
      }});
    const center = createCenter({db, now, selection, ocean: source.ocean});
    t.after(async () => {
      await center.close();
      await source.close();
      db.close();
    });
    const summary = () => center.snapshot('admin', ids, 'summary');
    const dispatch = request => selection.dispatch({deviceId: 'admin', request, center, summary: summary(),
      authorize: () => center.health().directoryReady});
    const save = (awemeId, accountIds, options) => dispatch({action: 'save', version: selection.version(),
      awemeId, enabled: true, accountIds, ...options});
    await center.tick();
    dispatch({action: 'refresh', all: true});
    await center.tick();
    assert.equal(center.awemeRefreshStatus().succeeded, ids.length);
    return {db, center, selection, now, dispatch, save, events, summary, advance(ms) { at += ms; },
      controls: () => dispatch({action: 'controls'})};
  }

  test(company + ' 空名单即停采，有官方目录和项目户也不自动选入', async t => {
    const {db, now, selection, summary} = await fixture(t);
    assert.ok(summary().accounts.every(row => row.awemes.length > 0));
    const opened = createSelection({db, now, collectionAccountIds: ids});
    assert.deepEqual(opened.pairs(), new Map());
    assert.deepEqual(opened.controlPairs(), new Map());
    assert.equal(selection.version(), 0);
  });

  test(company + ' 旧库按启用的官方关联派生，不改历史审计，不沿用旧调控子集', async t => {
    const {db, now, controls, save, selection, dispatch} = await fixture(t);
    const legacy = [
      {awemeId: first, enabled: true, accountIds: [a, c], manualAccountIds: [c], controlAccountIds: []},
      {awemeId: other, enabled: false, accountIds: [a]},
    ];
    for (const [i, row] of legacy.entries()) {
      db.prepare('INSERT INTO td_selection VALUES(?,?,?)').run(row.awemeId, Number(row.enabled), JSON.stringify(row.accountIds));
      db.prepare('INSERT INTO td_selection_audit VALUES(?,?,?,?,?,?)').run(i + 1, instant, 'legacy', row.awemeId, null, JSON.stringify(row));
    }
    const previous = db.prepare('SELECT * FROM td_selection_audit ORDER BY version').all();
    const reopened = createSelection({db, now});
    assert.deepEqual(reopened.controlPairs(), new Map([[a, new Set([first])]]));
    assert.deepEqual(reopened.pairs(), new Map([[a, new Set([first])], [c, new Set([first])]]));
    assert.throws(controls, {status: 400});
    assert.deepEqual(dispatch({action: 'list'}), {version: 2, entries: [
      {awemeId: first, enabled: true, accountIds: [a, c], manualAccountIds: [c]}, legacy[1]]});
    assert.deepEqual(db.prepare('SELECT * FROM td_selection_audit ORDER BY version').all(), previous);
    save(first, [b, a, c]);
    save(other, [a]);
    const enabled = new Map([[a, new Set([first, other])], [b, new Set([first])]]);
    assert.deepEqual(selection.controlPairs(), enabled);
    save(first, [b, c]);
    assert.deepEqual(selection.controlPairs().get(a), new Set([other]));
    save(first, [a, b, c]);
    assert.deepEqual(reopened.controlPairs(), enabled);
    assert.deepEqual(reopened.manualPairs(), new Map([[c, new Set([first])]]));
    for (const row of db.prepare('SELECT previous,current FROM td_selection_audit WHERE version>2').iterate()) {
      assert.doesNotMatch(row.previous + row.current, /controlAccountIds/u);
    }
  });

  test(company + ' 旧客户端调控字段只校验格式，不改变选户、审计版本和连续性', async t => {
    const {save, dispatch, controls, selection, events, center, summary, db, now} = await fixture(t);
    const entry = {awemeId: first, enabled: true, accountIds: [a, b, c], manualAccountIds: [c]};
    const initial = save(first, [c, b, a], {manualAccountIds: [c]});
    assert.deepEqual(initial, {version: 1, entries: [entry]});
    assert.throws(controls, {status: 400});
    assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first])], [b, new Set([first])]]));
    await center.tick();
    const rooms = summary().rooms;
    assert.ok(rooms.some(room => room.roomId === roomId));
    const stamp = selection.since(a);
    for (const controlAccountIds of [[b, a], [b], [], [a, b]]) {
      assert.deepEqual(save(first, ids, {controlAccountIds}), initial);
    }
    assert.deepEqual(dispatch({action: 'list'}), initial);
    assert.deepEqual(dispatch({action: 'catalog'}).entries, initial.entries);
    assert.deepEqual(save(first, ids), initial);
    assert.deepEqual(events, [['before', true, 0], ['after', false, 1]]);
    assert.equal(selection.since(a), stamp);
    assert.deepEqual(summary().rooms, rooms);
    save(other, [a], {controlAccountIds: []});
    const reopened = createSelection({db, now});
    assert.equal(reopened.since(a), stamp + 1);
    assert.deepEqual(reopened.continuous(a, stamp, stamp + 1, new Set([first, other])), new Set([first]));
    assert.deepEqual(reopened.controlPairs(), new Map([[a, new Set([first, other])], [b, new Set([first])]]));
  });

  test(company + ' 禁止手选、停用、未选和未关联户获权，过期关联只定向核验新增和恢复的户', async t => {
    const {save, dispatch, advance, center, selection, events} = await fixture(t);
    save(first, [a, c], {manualAccountIds: [c], controlAccountIds: []});
    for (const controlAccountIds of [null, a, [a, a], [c], ['0'], [123], ['456']]) {
      assert.throws(() => save(first, ids, {controlAccountIds}), {status: 400});
    }
    assert.throws(() => save(first, [a], {enabled: false, controlAccountIds: [a]}), {status: 400});
    assert.throws(() => save(other, [b], {controlAccountIds: [b]}), {status: 403});
    assert.throws(() => save(first, ids, {manualAccountIds: []}), {status: 403});
    assert.throws(() => save(first, [a], {manualAccountIds: [a]}), {status: 403});
    assert.throws(() => dispatch({action: 'controls', version: 1}), {status: 400});
    advance(60_000);
    assert.throws(() => save(first, ids), {status: 409});
    assert.equal(center.awemeRefreshStatus().pending, 1);
    assert.equal(events.length, 2);
    assert.equal(selection.version(), 1);
    await center.tick();
    save(first, ids, {controlAccountIds: [a]});
    assert.deepEqual([...selection.controlPairs().keys()], [a, b]);
    advance(60_000);
    save(first, ids, {enabled: false});
    assert.equal(center.awemeRefreshStatus().pending, 0);
    assert.equal(selection.controlPairs().size, 0);
    assert.throws(() => save(first, ids), {status: 409});
    assert.equal(center.awemeRefreshStatus().pending, 2);
    await center.tick();
    save(first, ids);
    assert.deepEqual([...selection.controlPairs().keys()], [a, b]);
  });

  test(company + ' 暂停、清除、项目缩户和备份恢复先收权，明确重新启用后同步生效', async t => {
    const {db, save, now, selection} = await fixture(t);
    const enable = () => save(first, ids, {manualAccountIds: [c]});
    const active = new Map([[a, new Set([first])], [b, new Set([first])]]);
    enable();
    assert.equal(restrictSelection(db, new Set([a, c]), now()), 1);
    assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first])]]));
    save(first, ids);
    assert.deepEqual(selection.controlPairs(), active);
    assert.deepEqual(selection.manualPairs(), new Map([[c, new Set([first])]]));
    for (const stop of [
      () => save(first, ids, {enabled: false}),
      () => assert.equal(suspendSelection(db, now()), 1),
      () => save(first, [], {enabled: false}),
      () => assert.equal(restrictSelection(db, new Set(), now()), 1),
    ]) {
      enable();
      stop();
      assert.deepEqual(selection.controlPairs(), new Map());
      assert.deepEqual(selection.pairs(), new Map());
      enable();
      assert.deepEqual(selection.controlPairs(), active);
      assert.deepEqual(createSelection({db, now}).controlPairs(), active);
    }
  });

  test(company + ' 共用户正在托管或存在未决回执时禁止改选，兼容字段不影响原授权', async t => {
    const {db, save, now, selection} = await fixture(t);
    save(first, [a]);
    save(other, [a]);
    const store = controlStore(db);
    initializeLeases(db);
    db.prepare('INSERT INTO td_managed_lease VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      '1', 'session', 'owner', 'operator', roomId, a, JSON.stringify({awemeId: first}), 1, now(), now() + 1000, now() + 1000);
    const revoke = id => save(id, [a], {enabled: false});
    assert.throws(() => revoke(first), {status: 409});
    assert.throws(() => revoke(other), {status: 409});
    assert.equal(save(other, [a], {controlAccountIds: []}).version, 2);
    assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first, other])]]));
    assert.deepEqual(selection.activeAccountIds(now()), new Set([a]));
    db.exec('UPDATE td_managed_lease SET leaseUntil=NULL');
    revoke(other);
    assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first])]]));
    const plan = {identity: {accountId: a, awemeId: first, roomId}};
    store.reserve('101', 'operator', 'owner', plan, now(), now() + 1000);
    assert.equal(store.claim('101', 'owner', now()), true);
    assert.equal(store.send('101', 'owner', 0, now(), now() + 1000), true);
    assert.equal(store.revoke(now(), 'operator', '101'), true);
    assert.throws(() => revoke(first), {status: 409});
    assert.equal(selection.version(), 3);
    assert.equal(store.settle('101', 1, 'verified', null), true);
    revoke(first);
    assert.equal(selection.controlPairs().size, 0);
  });

  test(company + ' 写库失败保留原权限，旧调控字段不能放大权限，选户审计损坏时拒绝读取', async t => {
    const {db, save, events, selection, dispatch} = await fixture(t);
    save(first, [a]);
    db.exec('CREATE UNIQUE INDEX one_change ON td_selection_audit(actorId)');
    assert.throws(() => save(first, [a, b]), /UNIQUE/u);
    assert.deepEqual(events, [['before', true, 0], ['after', false, 1], ['before', true, 1]]);
    const current = {version: 1, entries: [{awemeId: first, enabled: true, accountIds: [a]}]};
    assert.deepEqual(dispatch({action: 'list'}), current);
    db.prepare("UPDATE td_selection_audit SET current=json_set(current,'$.controlAccountIds',json_array(?))").run(b);
    assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first])]]));
    assert.deepEqual(dispatch({action: 'list'}), current);
    db.prepare("UPDATE td_selection_audit SET current=json_set(current,'$.manualAccountIds',json_array(?))").run(b);
    assert.throws(() => selection.controlPairs(), /手动选户/u);
    assert.throws(() => dispatch({action: 'list'}), /手动选户/u);
    db.exec('UPDATE td_selection_audit SET current=NULL');
    assert.throws(() => selection.controlPairs(), /采集范围/u);
    assert.throws(() => selection.pairs(), /采集范围/u);
  });
}
