import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeLedger} from './orgbravo-operator-episodes-fixture.mjs';

const startedAt = Date.parse('2024-04-10T09:00:00+08:00');
const at = seconds => startedAt + (2400 + seconds) * 1000;
const project = {objectType: '项目', objectId: '92'};
const first = {...project, at: at(0), title: '修改项目出价', changes: ['修改 项目出价: 200 -> 220']};
const second = {...project, at: at(390), title: '修改', changes: ['修改 项目出价: 220 -> 240']};
const created = {...project, at: at(-510), title: '新建定向调控任务: 94(定向)', changes: []};
const linked = (seconds, id, from, to) => ({...project, at: at(seconds),
  title: '修改定向调控任务(系统联动修改): ' + id + '(定向)', changes: ['修改 出价: ' + from + ' -> ' + to]});
const interval = seconds => ({at: at(seconds), until: at(seconds + 1)});

test('两次提价各联动四个任务，新建和晚一秒的联动逐条对应原干扰，复盘序列化与原读取一致', t => {
  const group = (seconds, from, to) => [5, 10, 15, 35].map((rate, i) =>
    linked(seconds, 93 + i, from * (100 + rate) / 100, to * (100 + rate) / 100));
  const entries = [created, first, ...group(1, 200, 220), ...group(390, 220, 240), second];
  const ledger = episodeLedger(t, {startedAt, logs: [entries, []]});
  ledger.db.exec('PRAGMA query_only=ON');
  const {source, room, at: now} = ledger.read();
  const legacy = ledger.activity.read(room, new Set(room.accountIds), now);
  assert.equal(Object.hasOwn(legacy, 'sequenceMeta'), false);
  assert.deepEqual(source.interference, [interval(-510), ...Array(4).fill(interval(1))]);
  assert.deepEqual(source.events.map(e => [e.at, e.previous, e.next]), [[at(0), 20000, 22000], [at(390), 22000, 24000]]);
  assert.equal(JSON.stringify(source), JSON.stringify({...legacy, availableAt: source.availableAt}));
  assert.equal(Object.getOwnPropertyDescriptor(source, 'sequenceMeta')?.enumerable, false);
  const {byId, blocks} = source.sequenceMeta;
  const [a, b] = source.events;
  assert.equal(byId.size, 2);
  const {operator} = byId.get(a.id);
  assert.match(operator, /^[a-f0-9]{64}$/u);
  assert.deepEqual(byId.get(a.id), {operator, parent: '92', linked: 4});
  assert.deepEqual(byId.get(b.id), byId.get(a.id));
  assert.deepEqual(blocks, [{...interval(-510), type: 'created', eventId: a.id},
    ...Array(4).fill({...interval(1), type: 'linked', eventId: a.id})]);
  assert.deepEqual(ledger.read().source.sequenceMeta, source.sequenceMeta);
  assert.deepEqual(ledger.read([]).source.sequenceMeta, {byId: new Map(), blocks: []});
});

test('专用改价标题与普通修改独立核对前后溢价，旧联动计数不因重复记录增加', t => {
  const task = linked(0, 93, 230, 253);
  const entries = [first, task, {...task, at: at(1)}, second, linked(390, 93, 253, 276), linked(390, 94, 242, 265),
    {...linked(390, 95, 242, 264), changes: [null]}];
  const {source} = episodeLedger(t, {startedAt, logs: [entries, []]}).read();
  assert.equal(source.complete, true);
  assert.deepEqual(source.interference, [interval(1)]);
  assert.deepEqual(source.events.map(e => source.sequenceMeta.byId.get(e.id).linked), [1, 1]);
  assert.deepEqual(source.sequenceMeta.blocks, [{...interval(1), type: 'other'}]);
});

test('同户同项目同人且父调价唯一才标联动，时间、金额、任务号或归属存疑均保留普通干扰', t => {
  const task = linked(1, 93, 230, 253);
  const other = {operator: '另一投手'};
  const logs = [[first, {...task, ...other}, {...task, objectId: '90'}, {...task, at: at(2)},
    linked(1, 94, 230, 253.01), linked(1, 92, 230, 253), linked(1, 95, 230, 253), linked(1, 95, 230, 253),
    {...task, title: '修改定向调控任务: 93(定向)', changes: []},
    {...task, changes: [...task.changes, '修改 出价增幅: 5% -> 15%']},
    {...created, ...other}, {...created, objectId: '90'}, {...created, at: at(-601)},
    {...first, at: at(100)}, {...first, at: at(100)}, {...task, at: at(101)}], [task, created]];
  const {source} = episodeLedger(t, {startedAt, logs}).read();
  assert.equal(source.events.length, 3);
  assert.equal(source.interference.length, logs.flat().length - 3);
  assert.deepEqual(source.sequenceMeta.blocks, source.interference.map(row => ({...row, type: 'other'})));
  assert.ok([...source.sequenceMeta.byId.values()].every(meta => meta.linked === 0));
});

test('任务号与已登记的单元冲突时不认领，同操作人等距的多个候选不任选一条', t => {
  const entries = [first, linked(0, 91, 230, 253), linked(1, 91, 230, 253),
    {...created, title: '新建定向调控任务: 91'}, {...created, at: at(100)},
    ...['甲', '乙', '丙'].map(name => ({...second, at: at(100), objectName: name}))];
  const {source} = episodeLedger(t, {startedAt, logs: [entries, []]}).read();
  assert.equal(source.events.length, 4);
  assert.equal(source.interference.length, 3);
  assert.deepEqual(source.sequenceMeta.blocks, source.interference.map(row => ({...row, type: 'other'})));
  assert.ok([...source.sequenceMeta.byId.values()].every(meta => meta.linked === 0));
});

test('观察到的低溢价按分核验，跨秒候选只认领唯一金额相符的父项目出价', t => {
  const entries = [first, linked(1, 93, 208.00, 228.80), {...second, at: at(1), title: '修改项目出价'}];
  const {source} = episodeLedger(t, {startedAt, logs: [entries, []]}).read();
  assert.deepEqual(source.interference, [interval(1)]);
  assert.deepEqual(source.events.map(e => source.sequenceMeta.byId.get(e.id).linked), [1, 0]);
  assert.deepEqual(source.sequenceMeta.blocks, [{...interval(1), type: 'linked', eventId: source.events[0].id}]);
});

test('项目内任务继承父项目，操作人按人区分，已核验手动和托管回执保持来源与父项目', t => {
  const task = {...project, at: at(-744), title: '修改定向调控任务: 93(定向)',
    changes: ['修改 出价: 230 -> 270', '修改 出价增幅: 15% -> 35%']};
  const unknown = {...task, at: at(30), title: '修改定向调控任务: 94(定向)'};
  const controls = [{at: at(800), source: 'manual', delay: 1100}, {at: at(1100), source: 'managed', delay: 1100}];
  const logs = [[task, created, first, unknown, {...second, operator: '另一投手'}], []];
  const {source} = episodeLedger(t, {startedAt, logs, controls}).read();
  const {byId, blocks} = source.sequenceMeta;
  const [early, bid, unsure, next, manual, managed] = source.events.map(e => byId.get(e.id));
  assert.deepEqual([early.parent, bid.parent, unsure.parent, next.parent, manual.parent, managed.parent],
    ['92', '92', '92', '92', '90', '90']);
  assert.equal(early.operator, bid.operator);
  assert.notEqual(next.operator, bid.operator);
  assert.match(manual.operator, /^[a-f0-9]{64}$/u);
  assert.match(managed.operator, /^[a-f0-9]{64}$/u);
  assert.notEqual(manual.operator, managed.operator);
  assert.notEqual(manual.operator, bid.operator);
  assert.doesNotMatch(JSON.stringify([...byId.values()]), /投手|合成设备/u);
  assert.deepEqual(blocks, [{...interval(-510), type: 'created', eventId: source.events[0].id},
    {...interval(30), type: 'other'}]);
});
