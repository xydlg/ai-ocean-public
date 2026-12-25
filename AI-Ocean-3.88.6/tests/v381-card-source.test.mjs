import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000, day = 1440 * minute, start = Date.UTC(2026, 11, 1);
const roomId = '38101', accountId = '38102', binding = '同主播同户组';
const goal = {product: '套装', promotion: false, targetCostFen: 1100, targetOrders: 10};
const endedAt = start + 45 * minute, at = endedAt + 15 * minute;
const archive = {...goal, roomId, binding, awemeId: '主播甲', anchorId: '38103', accountIds: [accountId],
  startedAt: start, endedAt, status: 'END',
  identified: true, complete: true, mature: true, manual: false, observedAt: at, ordersAt: at,
  sessionSpendFen: 6000, orderCount: 10, paired: {firstAt: endedAt, through: endedAt, spendFen: 6000, orderCount: 10, unmatchedSpendFen: 0}};

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const measurement = company === 'orgbravo' ?
    {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'} : {};
  const session = {...archive, ...measurement};

  function sample(n) {
    const shift = n * day, through = start + shift + 5 * minute;
    return {...goal, ...measurement, binding, roomId: n ? String(38200 + n) : roomId, id: '窗口' + n, accountId, edition: 'task',
      action: 'adjust', rateDelta: 2, stage: 'opening', band: 'within', startedAt: start + shift, endedAt: endedAt + shift,
      at: through, through, durationMs: 10 * minute, spendFen: 5000, orders: 0, availableAt: at + shift,
      mature: true, confounded: false};
  }

  const load = part => import('../' + company + '/src/' + company + '/learning-' + part + '.mjs');
  const {createLearningStore} = await load('store');
  const {changeCard, deriveCards, recheckInterruptedSources, recheckSavedSources} = await load('cards');
  const {scoreCard, rankCards} = await load('policy');

  function setup(db, source = sample(0)) {
    const store = createLearningStore({db, scope: '3'.repeat(64)});
    const derive = (samples, time, options) => store.transaction(() =>
      deriveCards({store, session, samples, at: time, ...options}));
    store.transaction(() => store.append('session', roomId, session, at));
    derive([source], at);
    const [original] = store.list('card');
    const current = () => store.get('card', original.id);
    const sessionFor = id => store.get('session', id);
    function change(action, card, time, text, patch = {}, stance = card.stance) {
      const {binding, ...condition} = card.condition;
      const body = {action, ...(action === 'create' ? {roomId} : {id: card.id, version: card.version}),
        ...(text && {text, stance, condition: {...condition, ...patch}})};
      return store.transaction(() => changeCard({store, body, sessionFor, writeSession: row => sessionFor(row.roomId),
        controls: new Set([accountId]), cardAccess: row => row.condition.binding === session.binding, at: time}));
    }
    return {store, derive, original, current, change};
  }

  test(name + ' 自动卡编辑后重新验证，来源翻转撤回已生效版本，保留历史与同场手工卡', () => {
    using db = new DatabaseSync(':memory:');
    const {store, original, current, derive, change} = setup(db);
    const samples = Array.from({length: 7}, (_, n) => sample(n));
    const editAt = at + 3 * day, now = at + 6 * day;
    const score = time => scoreCard({card: current(), samples, at: time});
    assert.equal(score(editAt).eligible, true);
    const manual = change('create', original, editAt, '独立手工记录');
    const edited = change('edit', original, editAt, '人工判断需要另行验证');
    assert.equal(edited.origin, 'manual');
    assert.equal(edited.sourceRoomId, roomId);
    assert.equal(score(editAt).independent, 0);
    assert.equal(score(editAt).eligible, false);
    derive([{...sample(0), orders: 2}], editAt + 1);
    assert.deepEqual(current(), edited);
    assert.equal(score(now).eligible, true);
    const correction = [{...sample(0), orders: 6, availableAt: now + 1}];
    derive(correction, now + 1, {session: {...session, corrected: true}});
    derive(correction, now + 2, {session: {...session, corrected: true}});
    assert.partialDeepStrictEqual(current(), {mode: 'paused', sourceInvalid: true, text: edited.text, origin: 'manual'});
    assert.partialDeepStrictEqual(score(now + 2), {eligible: false, independent: 0});
    const cards = store.list('card', {id: original.id, versions: true});
    assert.deepEqual(cards, [current(), edited, original]);
    assert.deepEqual(rankCards({cards, samples, context: sample(7), at: sample(7).at}), []);
    assert.deepEqual(store.get('card', manual.id), manual);
    assert.equal(scoreCard({card: manual, samples, at: now + 2}).eligible, true);
  });

  for (const reason of ['人工干预', '中断窗口', '成本订正']) {
    test(name + ' 多次修改条件和方向仍按原始窗口撤回，保留拆分卡及人工正文 · ' + reason, () => {
      using db = new DatabaseSync(':memory:');
      const {store, original, current, derive, change} = setup(db);
      const split = change('split', original, at + 1, '拆分条件独立验证', {rateDelta: 3});
      const first = change('edit', original, at + 2, '调整方向', {rateDelta: 4}, 'within');
      const edited = change('edit', first, at + 3, '继续观察', {stage: 'steady'});
      const samples = [sample(0)];
      derive(samples, at + 4);
      assert.equal(store.list('card').length, 2);
      assert.deepEqual(current(), edited);
      const data = {store, session, samples, at: at + 5};
      if (reason === '人工干预') derive(samples, data.at, {session: {...session, manual: true, manualMark: true}});
      if (reason === '中断窗口') store.transaction(() => recheckInterruptedSources({...data, remaining: []}));
      if (reason === '成本订正') store.transaction(() => recheckSavedSources({...data, samples: [], invalid: samples}));
      assert.partialDeepStrictEqual(current(), {mode: 'paused', sourceInvalid: true, text: edited.text, origin: 'manual'});
      assert.deepEqual(store.get('card', split.id), split);
      const paused = current();
      derive(samples, at + 6);
      assert.deepEqual(current(), paused);
      const restored = change('restore', paused, at + 7);
      assert.partialDeepStrictEqual(scoreCard({card: restored, samples, at: at + 7}), {eligible: false, independent: 0});
    });
  }

  test(name + ' 旧库按同卡历史找回自动来源，重复编辑过的手工卡保持独立', () => {
    using db = new DatabaseSync(':memory:');
    const {store, original, current, change, derive} = setup(db);
    const manual = change('create', original, at + 1, '手工登记');
    const legacy = card => ({...card, origin: 'manual', updatedAt: at + 2, version: 2,
      text: '人工修订', condition: {...card.condition, rateDelta: 4}});
    store.transaction(() => {
      for (const card of [original, manual]) store.append('card', card.id, legacy(card), at + 2);
    });
    derive([sample(0)], at + 3);
    assert.deepEqual(current(), legacy(original));
    assert.equal(store.list('card').length, 2);
    derive([], at + 4, {session: {...session, manual: true}});
    assert.partialDeepStrictEqual(current(), {mode: 'paused', sourceInvalid: true, text: '人工修订'});
    assert.deepEqual(store.get('card', manual.id), legacy(manual));
  });

  test(name + ' 投手来源缺日志时等待，补齐后保留人工文本，原窗口消失时撤回', () => {
    using db = new DatabaseSync(':memory:');
    const source = {...sample(0), operator: true};
    const {original, current, derive, change} = setup(db, source);
    const edited = change('edit', original, at + 1, '操作后核实');
    derive([], at + 2, {includeOperators: false});
    assert.deepEqual(current(), edited);
    derive([], at + 3, {coverage: 'incomplete'});
    assert.equal(current().awaitingEvidence, true);
    const pending = change('edit', current(), at + 3, '操作记录待复核');
    assert.equal(pending.awaitingEvidence, true);
    assert.throws(() => change('restore', pending, at + 3), /待补齐/u);
    derive([source], at + 4, {coverage: 'complete'});
    assert.partialDeepStrictEqual(current(), {text: pending.text, origin: 'manual', mode: 'auto'});
    assert.equal(current().validationStart, undefined);
    derive([], at + 5, {coverage: 'complete'});
    assert.partialDeepStrictEqual(current(), {sourceInvalid: true, mode: 'paused', operator: true});
    const revised = change('edit', current(), at + 6, '无完整依据，保留原判断');
    assert.partialDeepStrictEqual(revised, {mode: 'paused', sourceInvalid: true});
  });
}
