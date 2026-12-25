import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, at = Date.parse('2026-12-22T10:00:00+08:00');
const local = {roomId: '38230101', anchorId: '38230201', awemeId: 'local_382', accountIds: ['38230301', '38230302']};
const other = {roomId: '38230102', anchorId: '38230202', awemeId: 'other_382', accountIds: ['38230303']};
const ids = [...local.accountIds, ...other.accountIds];
const names = {[local.awemeId]: '本场主播', [other.awemeId]: '其他主播'};
const settings = {mode: 'ad', adScope: 'room', ordersEnabled: false, targetCostFen: 1000, targetCount: 20};
const reason = '历史事件中的原始分析和具体对象不能进入本轮请求';
const common = {checks: ['cost'], stage: 'any', condition: 'any', level: 'check'};

for (const [company, label] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const td = company === 'orgbravo';
  const load = part => import(`../${company}/src/${company}/${part}.mjs`);
  const {createCenterStore} = await load('center-store');
  const {controlStore} = await load('control-store');
  const {createRoster} = await load('roster');
  const {createTeam} = await load('team');
  const {normalizeDevices} = await load('server-config');
  const {createSessionArchive} = await load('archive');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {dispatchWorkspace} = await load('workspace');
  const {expertReference, expertCurrent} = await load('expert-reference');

  function sample(source, startedAt, endedAt, observedAt, count) {
    const spendByAccount = source.accountIds.map(accountId => ({accountId, at: observedAt, fen: 1600}));
    const spendFen = 1600 * spendByAccount.length, through = endedAt ?? observedAt;
    const room = {...source, company, startedAt, endedAt, observedAt, status: endedAt ? 'END' : 'LIVING',
      spendByAccount, sessionSpendFen: spendFen, partial: !td};
    if (td) return {...room, ordersAt: observedAt, orderCount: count,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through, through, spendFen, orderCount: count, unmatchedSpendFen: 0}};
    const adSamples = spendByAccount.map(row => ({...row, paid: count, fen: spendFen}));
    Object.assign(room, {dataIssue: 'binding', adEligible: true});
    room.orderAnalysis = resolveOrderAnalysis({...room, adSamples}, settings, observedAt);
    assert.equal(room.orderAnalysis.count, count);
    return room;
  }

  function directory(sources) {
    return sources.flatMap(({accountIds, awemeId}) => accountIds.map(accountId =>
      ({company, accountId, name: null, awemes: [{awemeId, name: names[awemeId]}]})));
  }

  function setup(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let observedAt = at;
    const now = () => observedAt, scope = new Set(ids), sources = [local, other];
    const rooms = sources.map(source => sample(source, at - 70 * minute, at - 20 * minute, at, 2));
    const accounts = directory(sources);
    const summary = () => ({company, version: '2.0', asOf: observedAt, accounts, rooms,
      health: {directoryReady: true, directoryAt: observedAt, ordersEnabled: td, directory: {accounts: 3, rooms: 3, awemes: 3}}});
    createCenterStore(db).directory(accounts, at);
    controlStore(db);
    const roster = createRoster({db, now, ...(td && {orderNames: names, anchorLabels: names})});
    const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    const team = createTeam({db, now, collection: scope, label: roster.label});
    team.configure(normalizeDevices([{id: 'admin', accountIds: ids, tokenHash: randomBytes(32).toString('hex'),
      expiresAt: at + 86_400_000}], true), ['admin'], summary(), []);
    const grant = team.byId('admin');
    const createCenter = () => createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
    const center = createCenter();
    const ads = !td && createAdArchive(db);
    function record() {
      if (td) archive.record(summary());
      else ads.record(rooms, observedAt);
      center.record(summary());
    }
    function revise(source, count) {
      observedAt += minute;
      rooms[0] = sample(source, at - 70 * minute, at - 20 * minute, observedAt, count);
      record();
    }
    record();
    const send = request => dispatchWorkspace({body: {action: 'workspace', domain: 'knowledge', request},
      grant, team, scope, allowedIds: ids, active: true, available: true, summary,
      knowledge: context => center.dispatch({...context, ready: true})});
    async function entry({roomId, accountIds}, fields) {
      const id = randomUUID();
      const event = {id, kind: 'experience', action: 'observe', roomId, accountIds, at, model: '离线复核', reason};
      assert.equal((await send({action: 'agentSubmit', event})).accepted, true);
      return {id, ...fields};
    }
    async function publish(entries) {
      const {version: base} = await send({action: 'expertStatus'});
      const release = await send({action: 'expertPublish', base, entries});
      assert.deepEqual(await send({action: 'expertStatus'}), release);
      return release;
    }
    function read(reader, allowedIds) {
      const {knowledgeAccountIds, expert, admin, read, revision} = reader.describe(grant, scope, allowedIds);
      return {knowledgeAccountIds, expert, knowledge: {admin, read, revision, local: true}};
    }
    function view(source, elapsed, count) {
      const asOf = at + elapsed;
      const room = sample({...source, roomId: '38230401'}, at, null, asOf, count);
      const linked = directory([source]);
      return {...summary(), asOf, rooms: [room], accounts: [...linked, ...accounts.filter(a => !source.accountIds.includes(a.accountId))],
        health: {...summary().health, directoryAt: asOf, ...read(center, ids)}};
    }
    return {db, entry, publish, view, read, center, createCenter, revise};
  }

  function request(view, crossAccount, kind) {
    return expertReference({view, room: view.rooms[0], input: '{}', instructions: '仅核对本场证据。',
      kind, now: view.asOf, crossAccount});
  }

  for (const level of ['check', 'risk']) {
    test(label + ' ' + level + ' 的既有发布重启后按主播、抖音号和完整户组核对来源，跨户须显式授权', async t => {
      const {db, entry, publish, view, read, createCenter, center} = setup(t);
      const chosen = await entry(local, {...common, level});
      const release = await publish([chosen]);
      const [stored] = JSON.parse(db.prepare('SELECT entries FROM td_expert_release').get().entries);
      assert.deepEqual(Object.keys(stored).sort(), level === 'risk' ? ['entry', 'ids', 'marker', 'roomId'] : ['entry', 'ids']);
      assert.deepEqual(stored.ids, local.accountIds);
      const restored = read(createCenter(), ids);
      assert.deepEqual(restored.expert, read(center, ids).expert);
      assert.equal(restored.expert.version, release.version);
      assert.equal(read(center, [local.accountIds[0], ...other.accountIds]).expert, undefined);
      const same = view({...local, accountIds: local.accountIds.toReversed()}, 15 * minute, 1);
      Object.assign(same.health, restored);
      const own = request(same, false, 'analysis');
      assert.ok(own);
      assert.equal(expertCurrent(own, same, false), true);
      assert.equal(restored.expert.items[0].token, undefined);
      for (const target of [other, {...local, anchorId: other.anchorId}, {...local, awemeId: other.awemeId},
        {...local, accountIds: other.accountIds}, {...local, accountIds: local.accountIds.slice(0, 1)}]) {
        const state = view(target, 15 * minute, 1);
        for (const flag of [undefined, false, 1, 'true']) assert.equal(request(state, flag, 'analysis'), null);
        const cross = request(state, true, 'managed');
        assert.ok(cross);
        assert.equal(expertCurrent(cross, state, true), true);
        assert.equal(expertCurrent(cross, state, false), false);
        assert.equal(expertCurrent(cross, state), false);
        const [item] = JSON.parse(cross.input).专家复核项;
        assert.deepEqual(Object.keys(item).sort(), ['level', 'token', '核对']);
        for (const secret of [chosen.id, local.anchorId, local.awemeId, local.roomId, ...ids, reason, release.version,
          restored.expert.audience, cross.items[0].source, cross.items[0].origin]) {
          assert.ok(!(cross.input + cross.instructions).includes(secret));
        }
      }
      const next = view(other, 15 * minute, 1);
      const accepted = request(next, true, 'analysis');
      next.health.knowledgeAccountIds = other.accountIds;
      assert.equal(expertCurrent(accepted, next, true), false);
      assert.equal(request(next, true, 'analysis'), null);
    });
  }

  test(label + ' 未携带来源的旧快照、损坏来源与同版替换的来源均无法复用', async t => {
    const {entry, publish, view} = setup(t);
    await publish([await entry(local, common)]);
    const state = view(local, minute, 1);
    const own = request(state, false, 'creation');
    const original = state.health.expert;
    const [{token}] = original.items[0].origins;
    for (const item of [{token}, {slots: {0: token}}, {origins: []}, {origins: [{token}]}, {origins: [{token, origin: 'BAD'}]}]) {
      state.health.expert = {...original, items: [{...original.items[0], origins: undefined, ...item}]};
      for (const cross of [false, true]) assert.equal(request(state, cross, 'managed'), null);
      assert.equal(expertCurrent(own, state, false), false);
    }
    state.health.expert = original;
    const cross = request(state, true, 'analysis');
    original.items[0].origins[0].origin = 'c'.repeat(32);
    assert.equal(expertCurrent(cross, state, true), false);
    assert.equal(expertCurrent(own, state, false), false);
  });

  test(label + ' 同户组归档订正后只保留核对项，主播被替换后原来源不能转给新主播', async t => {
    const {entry, publish, view, read, center, createCenter, revise} = setup(t);
    await publish([await entry(local, common), await entry(local, {...common, level: 'risk', checks: ['speed']})]);
    const before = request(view(local, 5 * minute, 2), false, 'managed');
    assert.deepEqual(before.items.map(item => item.level), ['risk', 'check']);
    revise(local, 3);
    const next = view(local, 6 * minute, 2);
    assert.equal(expertCurrent(before, next, false), false);
    assert.deepEqual(request(next, false, 'managed').items.map(item => item.level), ['check']);
    assert.deepEqual(read(createCenter(), ids).expert, read(center, ids).expert);
    revise({...local, anchorId: '38230203'}, 4);
    assert.equal(read(center, ids).expert, undefined);
    assert.equal(read(createCenter(), ids).expert, undefined);
  });

  for (const compact of [false, true]) {
    test(label + (compact ? ' 压缩' : ' 普通') + '发布同一条件多来源时保留同户项，隐藏未获授权来源', async t => {
      const {entry, publish, view, center, read} = setup(t);
      const entries = [];
      for (const source of [local, other]) {
        for (const stage of compact ? ['any', 'opening', 'steady', 'late'] : ['any']) {
          for (const condition of compact ? ['any', 'zero', 'positive'] : ['any']) {
            entries.push(await entry(source, {checks: ['cost', 'delay', 'speed'], level: 'check', stage, condition}));
          }
        }
      }
      await publish(entries);
      const records = read(center, ids).expert.items;
      assert.equal(records.length, 3);
      assert.equal(!!records[0].slots, compact);
      if (compact) assert.ok(Object.values(records[0].slots).every(list => list.length === 2));
      const a = request(view(local, 15 * minute, 0), false, 'analysis');
      const b = request(view(other, 15 * minute, 0), false, 'analysis');
      assert.equal(a.items.length, 3);
      assert.equal(b.items.length, 3);
      const foreign = b.items.map(row => row.source);
      assert.ok(a.items.every(row => !foreign.includes(row.source)));
      const state = view(local, 15 * minute, 0);
      Object.assign(state.health, read(center, local.accountIds));
      const localOnly = request(state, false, 'analysis');
      assert.deepEqual(localOnly.items.map(row => row.source), a.items.map(row => row.source));
      for (const token of foreign) assert.ok(!JSON.stringify(state.health.expert).includes(token));
    });
  }

  test(label + ' 通用条件也须重验实际阶段和零转化状态，跨界后新请求仍可命中', async t => {
    const {entry, publish, view} = setup(t);
    await publish([await entry(local, common)]);
    for (const kind of ['analysis', 'managed', 'creation']) {
      for (const boundary of [30 * minute, 120 * minute]) {
        const state = view(local, boundary - 1, 1);
        const first = request(state, false, kind);
        assert.ok(first);
        assert.equal(expertCurrent(first, state, false, state.asOf + 1), false);
        assert.equal(expertCurrent(first, state, false, state.asOf - 1), false);
        assert.equal(expertCurrent(first, view(local, boundary - 1, 2), false), true);
        const latest = view(local, boundary, 2);
        assert.equal(expertCurrent(first, latest, false), false);
        assert.ok(request(latest, false, kind));
      }
      const zero = request(view(local, minute, 0), false, kind);
      const positive = view(local, 2 * minute, 1);
      assert.ok(zero);
      assert.equal(expertCurrent(zero, view(local, minute, 0), false, at + 3 * minute), false);
      assert.equal(expertCurrent(zero, view(local, minute - 1, 0), false), false);
      assert.equal(expertCurrent(zero, positive, false), false);
      const current = request(positive, false, kind);
      assert.ok(current);
      assert.equal(expertCurrent(current, view(local, 3 * minute, 0), false), false);
      const broken = view(local, 3 * minute, 1);
      if (td) broken.rooms[0].orderCount = null;
      else broken.rooms[0].orderAnalysis.count = null;
      assert.equal(expertCurrent(current, broken, false), false);
    }
  });
}
