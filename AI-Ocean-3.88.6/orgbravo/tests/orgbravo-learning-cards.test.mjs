import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {goal, operatorStudy, roomNumber} from './orgbravo-learning-operator-history-fixture.mjs';

const {openNotebook, view} = operatorStudy({start: Date.UTC(2026, 10, 1), accountIds: ['10123456', '10123457'],
  awemeId: '来源复核', anchorId: '500001', anchorName: '来源复核', learningKey: randomBytes(32).toString('hex')});

async function notebook(t) {
  const dir = await mkdtemp(join(tmpdir(), 'td-learning-cards-'));
  const f = openNotebook({dir, scope: randomBytes(32).toString('hex')});
  t.after(async () => {
    f.closeDb();
    await rm(dir, {recursive: true, force: true});
  });
  return f;
}

function finish(f, n, observation) {
  f.open(n);
  return f.close(n, 3, false, observation);
}

const read = async (f, operator) => (await f.request('overview')).cards.filter(card => !!card.operator === operator);

test('迟到日志排除普通观察，后续同条件新场重新提炼，原卡停止计票且保留旧版证据', async t => {
  const f = await notebook(t);
  const first = finish(f, 1, true);
  const [{id}] = await read(f, false);
  for (let n = 2; n <= 4; n++) {
    const api = finish(f, n, true);
    assert.ok(api.apply(api.data({events: []})));
  }
  const [before] = await read(f, false);
  assert.deepEqual([before.eligible, before.support], [true, 3]);
  f.observe(view(4, 56, 8500, 10));
  assert.ok(first.apply(first.data({})));
  const [invalid] = await read(f, false);
  assert.deepEqual([invalid.id, invalid.version, invalid.status, invalid.sourceInvalid], [id, 2, 'paused', true]);
  const original = await f.request('versions', {id, version: 1});
  assert.equal(original.lifecycle.events.at(-1).windowCount, 1);
  assert.equal(original.versions[1].score, before.score);
  f.restart();
  for (let n = 5; n <= 8; n++) {
    const api = finish(f, n, true);
    assert.ok(api.apply(api.data({events: []})));
    const cards = await read(f, false);
    assert.equal(cards.length, 2);
    const old = cards.find(row => row.id === id), next = cards.find(row => row.id !== id);
    assert.deepEqual([old.version, old.status, old.supersededBy, old.score, old.independent, old.eligible],
      [3, 'archived', next.id, null, 0, false]);
    assert.deepEqual([next.sourceRoomId, next.version, next.independent, next.support, next.eligible],
      [roomNumber(5), 1, n - 5, n - 5, n === 8]);
    const {contributions} = await f.detail(n);
    assert.deepEqual(contributions.map(row => [row.id, row.role]), [[next.id, n === 5 ? 'source' : 'support']]);
    if (n === 5) {
      assert.equal(next.score, null);
      assert.equal(contributions[0].evidence.length, 1);
      for (const action of ['restore', 'pause', 'archive']) {
        await assert.rejects(f.request(action, {id, version: 3}), {status: 409, message: /重新提炼/u});
      }
      await assert.rejects(f.request('edit', {id, version: 3, text: '尝试修改旧判断。', condition: old.condition,
        stance: old.stance}), {status: 409, message: /重新提炼/u});
    }
  }
  const {versions, lifecycle} = await f.request('versions', {id, version: 1});
  assert.deepEqual(lifecycle, original.lifecycle);
  assert.deepEqual(versions.map(row => row.status), ['archived', 'paused', 'active']);
  assert.deepEqual((await f.detail(2)).contributions.map(row => [row.id, row.role, row.score]), [[id, 'previous', before.score]]);
  assert.equal((await f.request('versions', {id})).lifecycle.total, 1);
});

test('每场都在下播后收到调价日志时不重复建错卡，完整日志排除干扰才允许新来源', async t => {
  const f = await notebook(t);
  let original;
  for (let n = 1; n <= 5; n++) {
    const api = finish(f, n, true);
    const before = await read(f, false);
    original ??= before[0].id;
    assert.deepEqual(before.map(card => card.id), [original]);
    if (n === 5) {
      assert.ok(api.apply(api.data({events: [], complete: false})));
      assert.deepEqual((await read(f, false)).map(card => card.id), [original]);
      assert.ok(api.apply(api.data({events: []})));
      break;
    }
    assert.ok(api.apply(api.data({})));
    assert.deepEqual((await read(f, false)).map(card => [card.id, card.version, card.status]),
      [[original, 2, 'paused']]);
    f.restart();
  }
  const cards = await read(f, false);
  assert.equal(cards.length, 2);
  const next = cards.find(row => row.id !== original);
  assert.deepEqual([next.sourceRoomId, next.independent, next.status], [roomNumber(5), 0, 'candidate']);
  assert.equal(cards.find(row => row.id === original).supersededBy, next.id);
});

test('同场重核或其他目标的候选不会替代原判断，替代后再次失效也只保留一个可验证版本', async t => {
  const f = await notebook(t);
  const first = finish(f, 1, true);
  const [{id}] = await read(f, false);
  assert.ok(first.apply(first.data({})));
  assert.ok(first.apply(first.data({events: []})));
  assert.deepEqual((await read(f, false)).map(row => [row.id, row.status]), [[id, 'paused']]);
  f.open(2);
  f.service.saveGoal(roomNumber(2), {...goal, targetCostFen: 1200});
  const other = f.close(2, 3, false, true);
  assert.ok(other.apply(other.data({events: []})));
  const cards = await read(f, false);
  assert.equal(cards.find(row => row.id === id).supersededBy, undefined);
  assert.equal(cards.find(row => row.id !== id).condition.targetCostFen, 1200);
  const third = finish(f, 3, true);
  assert.ok(third.apply(third.data({events: []})));
  const next = (await read(f, false)).find(row => row.id === id).supersededBy;
  assert.ok(next);
  assert.ok(third.apply(third.data({})));
  const fourth = finish(f, 4, true);
  assert.ok(fourth.apply(fourth.data({events: []})));
  const chain = (await read(f, false)).filter(row => row.condition.targetCostFen === goal.targetCostFen);
  assert.equal(chain.length, 3);
  const current = chain.find(row => row.sourceRoomId === roomNumber(4));
  assert.deepEqual(chain.filter(row => row.mode === 'auto').map(row => row.id), [current.id]);
  assert.equal(chain.find(row => row.id === next).supersededBy, current.id);
  assert.equal(chain.find(row => row.id === id).supersededBy, next);
});

test('操作暂缺只等待，补齐后确认失效才可由之后开播的其他场次重新提炼', async t => {
  const f = await notebook(t);
  const first = finish(f, 1, false);
  assert.ok(first.apply(first.data({})));
  const [{id}] = await read(f, true);
  f.observe(view(1, 56, 8500, 10));
  assert.ok(first.apply({...first.data({}), rooms: []}));
  const second = finish(f, 2, false);
  assert.ok(second.apply(second.data({})));
  const waiting = await read(f, true);
  assert.deepEqual(waiting.map(c => [c.id, c.awaitingEvidence, c.sourceInvalid]), [[id, true, undefined]]);
  assert.ok(first.apply(first.data({events: []})));
  const [invalid] = await read(f, true);
  assert.deepEqual([invalid.id, invalid.awaitingEvidence, invalid.sourceInvalid], [id, undefined, true]);
  f.restart();
  f.observe(view(2, 58, 8500, 10));
  assert.ok(second.apply(second.data({})));
  assert.deepEqual((await read(f, true)).map(row => row.id), [id]);
  const third = finish(f, 3, false);
  assert.ok(third.apply(third.data({})));
  const cards = await read(f, true);
  const current = cards.find(row => row.id !== id);
  assert.deepEqual([cards.length, current.sourceRoomId, current.status, current.independent],
    [2, roomNumber(3), 'candidate', 0]);
  assert.equal(cards.find(row => row.id === id).supersededBy, current.id);
});

test('尚未替代的自动暂停允许人工恢复，再次确认来源失效后仍按新场验证', async t => {
  const f = await notebook(t);
  const first = finish(f, 1, false);
  assert.ok(first.apply(first.data({})));
  f.observe(view(1, 56, 8500, 10));
  assert.ok(first.apply(first.data({events: []})));
  const [{id, version, sourceInvalid}] = await read(f, true);
  assert.equal(sourceInvalid, true);
  await f.request('restore', {id, version});
  const [restored] = await read(f, true);
  assert.deepEqual([restored.id, restored.sourceInvalid, restored.status], [id, undefined, 'candidate']);
  f.restart();
  f.observe(view(1, 58, 8500, 10));
  assert.ok(first.apply(first.data({events: []})));
  const [paused] = await read(f, true);
  assert.deepEqual([paused.id, paused.version, paused.sourceInvalid], [id, version + 2, true]);
  const second = finish(f, 2, false);
  assert.ok(second.apply(second.data({})));
  assert.equal((await read(f, true)).find(row => row.id !== id).sourceRoomId, roomNumber(2));
});

test('来源实单订正可由新场重新举证，人工暂停、归档、干预标记及原因不明的旧暂停卡不自动替代', async t => {
  for (const action of ['correction', 'pause', 'archive', 'mark', 'legacy']) {
    const f = await notebook(t);
    const first = finish(f, 1, false);
    assert.ok(first.apply(first.data({})));
    const [{id, version}] = await read(f, true);
    if (action === 'pause') await f.request('pause', {id, version});
    if (action === 'mark') {
      const {session} = await f.detail(1);
      await f.request('annotate', {roomId: session.roomId, roomToken: session.roomToken, ...goal,
        updatedAt: session.updatedAt, manual: true, product: '', promotion: false, note: ''});
    }
    if (action === 'legacy') {
      const card = f.store.get('card', id);
      f.store.transaction(() => f.store.append('card', id, {...card, version: 2, mode: 'paused',
        changeReason: '来源场次发生订正或干扰，原证据已不足，等待重新验证。'}, card.updatedAt));
    }
    if (action !== 'mark') f.observe(view(1, 56, 8500, 11));
    if (action === 'archive') await f.request('archive', {id, version: 2});
    const [prior] = await read(f, true);
    assert.equal(!!prior.sourceInvalid, action === 'correction', action);
    const next = finish(f, 2, false);
    assert.ok(next.apply(next.data({})));
    const cards = await read(f, true);
    assert.equal(cards.length, action === 'correction' ? 2 : 1, action);
    if (action === 'correction') assert.equal(cards.find(row => row.id !== id).sourceRoomId, roomNumber(2));
    else assert.deepEqual([cards[0].id, cards[0].version, cards[0].mode], [id, prior.version, prior.mode], action);
  }
});
