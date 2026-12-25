import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {buildActionEvidence} from '../src/orgbravo/experience-actions.mjs';
import {buildExperiencePatterns} from '../src/orgbravo/experience-patterns.mjs';
import {buildSessionReview} from '../src/orgbravo/experience-review.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-07T09:00:00+08:00');
const hosts = ['甲', '乙', '丙', '丁'].map((name, i) => ({
  anchorName: '主播' + name, anchorId: String(9911111000 + i), awemeId: 'private_handle_' + i,
  accountIds: [String(9922222000 + i * 2), String(9922222001 + i * 2)],
}));
const accounts = hosts.flatMap(({awemeId, accountIds}) =>
  accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '私有昵称'}]})));
const allowed = accounts.map(row => row.accountId);
const accountCount = accounts.length;
const health = {directoryReady: true, ordersEnabled: true, directory: {accounts: accountCount, rooms: accountCount, awemes: accountCount}};
const stats = row => [row.support, row.against, row.days, row.anchors, row.tier];
const find = (rows, kind, host) => rows.find(row => row.kind === kind && row.anchorName === (host === null ? '团队' : hosts[host].anchorName));

function center(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start, sequence = 9933333000;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const orderNames = Object.fromEntries(hosts.map(row => [row.awemeId, '业务' + row.anchorName]));
  const anchorLabels = Object.fromEntries(hosts.map(row => [row.awemeId, row.anchorName]));
  const {orderBinding, label} = createRoster({db, now, orderNames, anchorLabels});
  const archive = createSessionArchive({db, now, orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  const activity = createActivityStore(db);
  const logs = createKnowledgeActivity({db});
  const full = rooms => ({company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms, health: {...health, directoryAt: at}});

  function store(host, startedAt, duration, spend, orders, options = {}) {
    const {awemeId, anchorId} = hosts[host];
    const roomId = String(++sequence);
    const accountIds = options.subset ? hosts[host].accountIds.slice(0, 1) : hosts[host].accountIds;
    const room = {roomId, awemeId, anchorId, startedAt, accountIds};
    function record(elapsed, spendFen, orderCount, delay, status) {
      const through = startedAt + elapsed * minute;
      at = through + delay * minute;
      const endedAt = status === 'END' ? through : null;
      const view = full([{...room, status, endedAt, observedAt: at, ordersAt: at, partial: false,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        sessionSpendFen: spendFen, orderCount,
        spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: i ? 0 : spendFen})),
        costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}}]);
      archive.record(view);
      library.record(view);
    }
    for (const [elapsed, amount, count] of options.points ?? []) record(elapsed, amount, count, 0, 'LIVING');
    if (options.logs) {
      const endedAt = startedAt + duration * minute;
      const objectId = '9944444001';
      const changes = options.logs.map(([elapsed, change]) => ({at: startedAt + elapsed * minute,
        operator: '私有投手', objectName: '私有计划', objectType: '单元', objectId, title: '修改', changes: [change]}));
      const last = endedAt + 5 * minute;
      const checkpoint = {through: endedAt - 1, last, reconciled: last, status: 'ok', complete: true};
      activity.remember({...room, endedAt: null, status: 'LIVING'}, accountIds[0],
        {marketing: [{id: objectId, awemeId}]}, startedAt + minute);
      for (const [i, id] of accountIds.entries()) {
        activity.save({...room, status: 'END', endedAt}, id, i ? [] : changes, checkpoint);
      }
    }
    record(duration, spend, orders, options.delay ?? 15, 'END');
    if (options.correction) record(duration, ...options.correction, 16, 'END');
    return roomId;
  }

  function read() {
    at += day;
    const {sessions, facts} = library.reviewSessions(full([]), allowed);
    assert.equal(sessions.length, sequence - 9933333000);
    const rows = sessions.toReversed().map(room => {
      const source = logs.read({...room, orderBinding: orderBinding(room)}, new Set(room.accountIds), at);
      const actions = buildActionEvidence({room, source, facts: library.history(room), complete: source.complete, at});
      const review = buildSessionReview({room: {...room, facts}, at});
      return {...room, ...review, actions};
    });
    return {sessions: rows, reference: null, at};
  }
  return {read, store};
}

test('同一主播只汇总各完整户组内部比较，跨主播保留反向结果、限制等级并可追到每一对房间', t => {
  const {store, read} = center(t);
  for (let d = 0; d < 3; d++) {
    for (let h = 0; h < 4; h++) {
      const opening = start + d * day + h * 150 * minute;
      const options = {subset: h === 0 && d === 2};
      store(h, opening, 60, 9000, 3, options);
      store(h, opening + 75 * minute, 60, 9000, h === 1 && d > 0 ? 2 : 4, options);
    }
  }
  const data = read(), original = structuredClone(data);
  const cards = buildExperiencePatterns(data);
  for (const kind of ['adjacentCost', 'adjacentPace']) {
    const team = find(cards, kind, null);
    assert.deepEqual(stats(team), [10, 2, 3, 4, 'reference']);
    assert.match(team.caution, /1 位主播.*反例多于支持/u);
    assert.equal(team.evidence.length, 12);
    assert.equal(team.evidence.filter(row => !row.support).length, 2);
    assert.ok(team.evidence.every(row => row.roomIds.length === 2));
    assert.deepEqual(stats(find(cards, kind, 0)), [3, 0, 3, 1, 'reference']);
    assert.match(find(cards, kind, 0).caution, /2 个不同绑定户组/u);
    assert.deepEqual(stats(find(cards, kind, 1)), [1, 2, 3, 1, 'disputed']);
  }
  assert.ok(cards.every(row => /^[0-9a-f]{64}$/u.test(row.id)));
  assert.equal(new Set(cards.map(row => row.id)).size, cards.length);
  assert.doesNotMatch(JSON.stringify(cards), /私有|private|业务|991111100|992222200|binding|anchorId|accountIds/u);
  const {sessions} = data;
  const duplicate = {...sessions[0], accountIds: sessions[0].accountIds.toReversed()};
  assert.deepEqual(buildExperiencePatterns({...data, sessions: [duplicate, ...sessions.toReversed()]}), cards);
  assert.deepEqual(data, original);

  const reference = {...sessions[0], startedAt: data.at, roomId: '9'};
  const context = buildExperiencePatterns({...data, reference});
  assert.ok(context.every(row => row.scope === 'team' || row.anchorName === hosts[0].anchorName));
  assert.match(find(context, 'adjacentCost', 0).caution, /其中 2 对与本场/u);
  assert.equal(find(context, 'adjacentPace', 0).id, find(cards, 'adjacentPace', 0).id);
  assert.deepEqual(find(context, 'adjacentCost', null), find(cards, 'adjacentCost', null));
  const changed = buildExperiencePatterns({...data, reference: {...reference, awemeId: 'other'}});
  assert.ok(changed.length && changed.every(row => row.scope === 'team'));
  const single = buildExperiencePatterns({...data, sessions: sessions.filter(row => row.anchorId === hosts[0].anchorId)});
  assert.ok(single.every(row => row.scope === 'personal'));
});

test('重开时间含十五分钟边界，成本按未舍入分值判断，时长、零单恢复与迟到确认各自处理', t => {
  const {store, read} = center(t);
  const a = store(0, start, 30, 201, 2);
  const b = store(0, start + 45 * minute, 60, 301, 3);
  const c = store(0, start + day, 60, 5000, 0);
  const d = store(0, start + day + 65 * minute, 60, 6000, 3);
  store(0, start + 2 * day, 60, 3000, 0);
  store(0, start + 2 * day + 75 * minute + 1, 60, 3500, 1);
  const data = read(), cards = buildExperiencePatterns(data);
  const cost = find(cards, 'adjacentCost', 0), pace = find(cards, 'adjacentPace', 0);
  assert.deepEqual(stats(cost), [1, 0, 1, 1, 'single']);
  assert.deepEqual(cost.evidence[0].roomIds, [a, b]);
  assert.match(cost.evidence[0].detail, /15.00 分钟.*每单 1.01 元.*每单 1.00 元/u);
  assert.deepEqual(stats(pace), [1, 1, 2, 1, 'disputed']);
  assert.deepEqual(pace.evidence.map(row => [row.roomIds, row.support]), [[[c, d], true], [[a, b], false]]);
  const recovery = find(cards, 'recovery', 0);
  assert.deepEqual(recovery.evidence[0].roomIds, [c, d]);
  assert.doesNotMatch(recovery.evidence[0].detail, /每单|NaN|Infinity/u);
  const [first, second] = data.sessions;
  const ref = {...first, roomId: '9', startedAt: second.ordersAt};
  assert.deepEqual(buildExperiencePatterns({...data, reference: ref}), []);
  const after = buildExperiencePatterns({...data, reference: {...ref, startedAt: ref.startedAt + 1}});
  assert.deepEqual(stats(find(after, 'adjacentCost', 0)), stats(cost));
  assert.deepEqual(buildExperiencePatterns({...data, at: second.ordersAt - 1}), []);
  assert.deepEqual(buildExperiencePatterns({...data, at: NaN}), []);
});

test('同一房间只使用截止时最新一致双回执，待核和重叠场阻隔比较，禁止跨绑定或不完整户组配对', t => {
  const {store, read} = center(t);
  store(0, start, 60, 4000, 2);
  store(0, start + 75 * minute, 60, 4000, 3);
  const data = read();
  const [a, b] = data.sessions;
  const cards = sessions => buildExperiencePatterns({...data, sessions});
  const good = cards([a, b]);
  assert.equal(good.length, 2);
  for (const change of [{awemeId: 'other'}, {anchorId: '123'}, {binding: 'different'}, {accountIds: [b.accountIds[0]]},
    {accountIds: [b.accountIds[0], b.accountIds[0]]}, {company: 'other'}, {source: 'live'}, {demo: true}, {status: 'PAUSE'},
    {ordersAt: b.ordersAt - 1}, {observedAt: b.endedAt - 1}, {identified: false}, {mature: false}, {complete: false},
    {partial: true}, {incomplete: true}, {conflict: true}, {mixed: true}, {reportRegressed: true}, {ordersPartial: true},
    {orderCount: null}, {orderCount: -1}, {paired: null}, {paired: {...b.paired, unmatchedSpendFen: 5}},
    {sessionSpendFen: 0, paired: {...b.paired, spendFen: 0}}, {dataIssue: 'overlap'}, {evidenceAt: data.at + 1}]) {
    assert.deepEqual(cards([a, {...b, ...change}]), [], JSON.stringify(change));
  }
  const pending = {roomId: '7', awemeId: a.awemeId, accountIds: a.accountIds, binding: 'pending', status: 'END',
    startedAt: a.endedAt + minute, endedAt: b.startedAt - minute, mature: false, identified: false, complete: false,
    observedAt: null, ordersAt: null};
  assert.deepEqual(cards([a, b, pending]), []);
  assert.deepEqual(cards([a, b, {...a, roomId: '8'}]), []);
  const conflict = {...b, orderCount: 1, paired: {...b.paired, orderCount: 1}};
  assert.deepEqual(cards([a, b, conflict]), []);
  const revised = {...conflict, ordersAt: b.ordersAt + 1, evidenceAt: b.evidenceAt + 1, corrected: true};
  assert.deepEqual(buildExperiencePatterns({sessions: [revised, a, b], reference: null, at: b.evidenceAt}), good);
  const after = cards([b, a, revised]);
  assert.ok(after.every(row => row.support === 0 && row.against === 1));
  assert.deepEqual(after.map(row => row.id), good.map(row => row.id));
  assert.deepEqual(cards([a, b, {...revised, complete: false}]), []);
});

test('同主播同日多次重开只计一份，方向冲突计反例，按北京时间识别跨日和多次复用的房间', t => {
  const {store, read} = center(t);
  const first = start + 13 * 60 * minute;
  store(0, first, 45, 4000, 1);
  store(0, first + 45 * minute, 45, 4000, 3);
  store(0, first + 90 * minute, 30, 4000, 4);
  store(0, first + 125 * minute, 30, 4000, 2);
  const cards = buildExperiencePatterns(read());
  for (const kind of ['adjacentCost', 'adjacentPace']) {
    const pattern = find(cards, kind, 0);
    assert.deepEqual(stats(pattern), [0, 1, 1, 1, 'disputed']);
    assert.deepEqual(pattern.evidence.map(item => item.support), [false, true, true]);
    assert.match(pattern.caution, /开播日.*计为反例/u);
  }
});

test('同开播时段按日合并且时长加权，待核日不当作整日，不能复用中间日期累计独立证据', t => {
  const {store, read} = center(t);
  const evening = start + 9 * 60 * minute;
  const a = store(0, evening, 60, 4000, 6);
  const b = store(0, evening + 70 * minute, 120, 6000, 3);
  const c = store(0, evening + day, 120, 12000, 5);
  const d = store(0, evening + day + 130 * minute, 60, 8000, 1);
  const e = store(0, evening + 2 * day, 60, 9000, 7);
  store(0, start + 3 * day, 60, 11000, 1);
  store(0, evening + 4 * day, 60, 13000, 2, {subset: true});
  store(0, evening + 5 * day, 60, 15000, 1);
  const data = read();
  const daily = sessions => find(buildExperiencePatterns({...data, sessions}), 'spendPace', 0);
  const card = daily(data.sessions);
  assert.deepEqual(stats(card), [0, 1, 1, 1, 'disputed']);
  assert.deepEqual(card.evidence.map(item => [item.roomIds, item.support]), [[[c, d, e], false], [[a, b, c, d], true]]);
  assert.match(card.evidence[1].detail, /18 至 24 时.*33.33 元、3.00 单.*66.67 元、2.00 单/u);
  const pending = {roomId: '8', ...hosts[0], binding: 'pending', status: 'END', startedAt: evening + day + 200 * minute,
    endedAt: evening + day + 220 * minute, mature: false, complete: false, identified: false, observedAt: null, ordersAt: null};
  delete pending.anchorId;
  assert.equal(daily([pending, ...data.sessions]), undefined);
  assert.deepEqual(daily([{...pending, accountIds: pending.accountIds.slice(0, 1)}, ...data.sessions]), card);
  const delayed = {...data.sessions[3], ordersAt: data.at + 1};
  assert.equal(daily(data.sessions.with(3, delayed)), undefined);
});

test('开场、中段、尾段按实际边界核算，缺口与零单不计成本，订正只保留可信整场比较', t => {
  const {store, read} = center(t);
  const points = [[29, 3000, 1], [31, 3100, 1], [119, 6100, 4], [121, 6200, 4]];
  const first = store(0, start, 150, 8200, 5, {points});
  store(0, start + day, 150, 8200, 4, {points});
  store(0, start + 2 * day, 150, 8200, 5, {points, correction: [8500, 6]});
  store(0, start + 2 * day + 160 * minute, 60, 3000, 3);
  const data = read(), cards = buildExperiencePatterns(data);
  const opening = find(cards, 'openingCost', 0);
  assert.deepEqual(stats(opening), [2, 0, 2, 1, 'emerging']);
  assert.match(opening.evidence[0].detail, /开场 29.00 分钟.*每单 30.00 元.*中段 88.00 分钟.*每单 10.00 元/u);
  const late = find(cards, 'lateCost', 0);
  assert.deepEqual(stats(late), [0, 1, 1, 1, 'single']);
  assert.deepEqual(late.evidence[0].roomIds, [first]);
  assert.equal(data.sessions[2].corrected, true);
  assert.deepEqual(stats(find(cards, 'adjacentCost', 0)), [1, 0, 1, 1, 'single']);
  const [original] = data.sessions;
  const [a, b] = original.hypothesis.stages;
  const classify = room => buildExperiencePatterns({...data, sessions: [room]});
  for (const stages of [[], [a], [a, b, a], [a, {...b, orders: 5}], [a, {...b, durationMs: 85 * minute}],
    [{...a, spendFen: 0}, b], [a, {...b, spendFen: 7000}]]) {
    assert.deepEqual(classify({...original, hypothesis: {stages}}), []);
  }
  assert.deepEqual(classify({...original, corrected: true}), []);
});

test('实际平台日志按调价方向及 10、20、30 分钟分别比较，操作干扰和终值订正不计票', t => {
  const {store, read} = center(t);
  const points = [[10, 1000, 1], [20, 2000, 2], [30, 3000, 3], [40, 4000, 4],
    [41, 4100, 4], [51, 4600, 5], [61, 5000, 7], [71, 5500, 8]];
  const lower = [40, '修改 出价: 380.00 -> 360.00'];
  const higher = [40, '修改 出价: 360.00 -> 380.00'];
  const first = store(0, start, 90, 10000, 10, {points, logs: [lower]});
  store(0, start + day, 90, 10000, 10, {points, logs: [higher]});
  store(0, start + 2 * day, 90, 10000, 10, {points, logs: [lower, [45, '日预算: 500 -> 600']]});
  store(0, start + 3 * day, 90, 10000, 10, {points, logs: [lower], correction: [10000, 11]});
  const data = read();
  assert.deepEqual(data.sessions.map(room => room.actions.length), [3, 3, 0, 0]);
  const cards = buildExperiencePatterns(data).filter(row => row.action);
  assert.equal(cards.length, 12);
  assert.equal(new Set(cards.map(row => row.id)).size, 12);
  assert.ok(cards.every(row => row.action === 'bid' && row.edition === 'marketing' && row.tier === 'single'));
  for (const direction of ['increase', 'decrease']) {
    for (const minutes of [10, 20, 30]) {
      const selected = cards.filter(row => row.direction === direction && row.minutes === minutes);
      assert.equal(selected.length, 2);
      assert.equal(find(selected, 'actionCost', 0).support, 1);
      assert.equal(find(selected, 'actionPace', 0).support, Number(minutes > 10));
      if (direction === 'decrease') assert.deepEqual(selected[0].evidence[0].roomIds, [first]);
    }
  }
  const [room] = data.sessions;
  const [action] = room.actions;
  const classify = actions => buildExperiencePatterns({...data, sessions: [{...room, actions}]}).filter(row => row.action);
  assert.equal(classify([action, action]).length, 2);
  assert.deepEqual(classify([action, {...action, direction: 'increase'}]), []);
  for (const change of [{source: 'managed'}, {at: room.startedAt}, {at: room.endedAt}, {minutes: 11},
    {action: 'create'}, {after: {...action.after, spendFen: 0}}, {before: {...action.before, durationMs: 9 * minute}}]) {
    assert.deepEqual(classify([{...action, ...change}]), []);
  }
  assert.doesNotMatch(JSON.stringify(cards), /私有|380.00|9944444001/u);
});

test('独立支持率边界和证据上限，多数支持仍保留较早反例', t => {
  const {store, read} = center(t);
  for (let d = 0; d < 23; d++) {
    store(0, start + d * day, 60, 3000, 3);
    store(0, start + d * day + 61 * minute, 60, 3000, d === 0 ? 1 : 4);
  }
  const data = read();
  const get = n => find(buildExperiencePatterns({...data, sessions: data.sessions.slice(0, n * 2)}), 'adjacentCost', 0);
  assert.deepEqual(stats(get(1)), [0, 1, 1, 1, 'single']);
  assert.deepEqual(stats(get(2)), [1, 1, 2, 1, 'disputed']);
  assert.deepEqual(stats(get(3)), [2, 1, 3, 1, 'emerging']);
  assert.deepEqual(stats(get(4)), [3, 1, 4, 1, 'reference']);
  assert.deepEqual(stats(get(5)), [4, 1, 5, 1, 'stable']);
  const all = get(23);
  assert.deepEqual(stats(all), [22, 1, 23, 1, 'stable']);
  assert.equal(all.evidence.length, 20);
  assert.equal(all.evidence.at(-1).support, false);
  assert.equal(all.lastAt, all.evidence[0].at);
  assert.ok(all.evidence.every((item, i, list) => !i || list[i - 1].at >= item.at));
});
