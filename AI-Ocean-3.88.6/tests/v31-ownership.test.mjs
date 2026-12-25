import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000;
const time = str => Date.parse('2026-12-18T' + str + '+08:00');
const accountId = '73001', second = '73002';
const room = {roomId: '74001', accountIds: [accountId], anchorId: '7000000000000001', awemeId: 'host_one',
  startedAt: time('15:28:54'), endedAt: time('16:32:15'), status: 'END', mature: true, identified: true};
const other = {...room, roomId: '74002', anchorId: '7000000000000002', awemeId: 'host_two',
  startedAt: time('15:56:59'), endedAt: time('16:57:41')};
const foreign = {...other, roomId: '74003', anchorId: '7000000000000003', awemeId: 'host_three'};
const when = time('17:20:00');
const unit = {objectType: '单元', operator: '甲', title: '修改', changes: ['修改 操作状态: 正常 -> 暂停']};
const own = {...unit, at: time('15:47:13'), objectId: '77001', changes: ['修改 操作状态: 暂停 -> 正常']};
const copy = {objectType: '项目', objectId: '76001', objectName: '相同名称', operator: '乙', title: '复制',
  at: time('15:42:28'), changes: ['项目名称: 相同名称', '项目预算: 1000']};
const created = {...unit, at: time('15:42:46'), operator: '乙', title: '新建', objectName: '相同名称',
  objectId: '77002', changes: ['抖音UID: ' + foreign.anchorId, '广告名称: 相同名称']};
const audit = {...created, at: time('15:42:57'), operator: '系统审核', title: '审核', changes: ['广告审核状态: 通过']};
const shared = {...unit, at: time('16:13:25'), operator: '乙', objectId: '77003'};
const later = {...shared, at: time('16:32:50'), objectId: '77004'};
const enabled = {...own, at: time('16:44:15'), objectId: '77005'};
const blocks = result => result.interference.map(x => x.at);
const live = session => ({...session, endedAt: null, status: 'LIVING'});
const check = ({endedAt}) => ({status: 'ok', through: endedAt - 1, reconciled: endedAt + 5 * minute, last: endedAt + 5 * minute});
const ads = (session, ...ids) => ({marketing: ids.map(id => ({id, awemeId: session.awemeId, projectId: '79001'}))});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createActivityStore} = await load('center-activity-store');
  const {createCenterStore} = await load('center-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {buildOperatorSequences} = await load('operator-sequences');

  function setup(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    createCenterStore(db).directory([accountId, second].map(accountId => ({accountId, name: null})), room.startedAt);
    const store = createActivityStore(db), history = createKnowledgeActivity({db});
    function save(session, detail, entries, patch = {}) {
      const [id] = session.accountIds;
      store.remember(live(session), id, detail, session.startedAt + 1000);
      store.save(session, id, entries, {...check(session), ...patch});
    }
    const read = (session, at = when) => history.decisions({...session, company}, new Set(session.accountIds), at);
    return {db, save, store, history, read};
  }

  test(company + ' 同户新建单元的明确外部 UID 只排除该单元及它的审核，名称、时间和投手相同不证明父项目', t => {
    const {db, save, history, read} = setup(t);
    save(room, ads(room, own.objectId), [own, copy, created, audit, shared]);
    db.exec('PRAGMA query_only=ON');
    const result = read(room);
    assert.equal(result.complete, true);
    assert.deepEqual(result.events.map(e => e.targetId), [own.objectId]);
    assert.deepEqual(blocks(result), [copy.at, shared.at]);
    assert.deepEqual(result.sequenceMeta.blocks.map(x => x.at), blocks(result));
    assert.deepEqual(blocks(history.read(room, new Set([accountId]), when)), [copy.at, created.at, audit.at, shared.at]);
    assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 5);
    assert.doesNotMatch(JSON.stringify(result), /相同名称|7000000000000003|77002|抖音UID|乙/u);
  });

  test(company + ' 当前 UID、冲突、多个 UID、修改记录、名称内 UID 和非数字都保留干扰', t => {
    const values = [['抖音UID：' + room.anchorId], [...created.changes, '抖音UID：' + room.anchorId],
      ['抖音UID: 0001'], ['抖音UID: 1234***'], ['广告名称: 抖音UID: ' + foreign.anchorId],
      ['抖音UID: ' + room.anchorId + ' -> ' + foreign.anchorId]];
    for (const changes of values) {
      const {save, read} = setup(t);
      save(room, ads(room, own.objectId), [own, {...created, changes}, audit]);
      assert.deepEqual(blocks(read(room)), [created.at, audit.at]);
    }
    for (const extra of [{...created, title: '修改'}, {...created, objectType: '素材'}]) {
      const {save, read} = setup(t);
      save(room, ads(room, own.objectId), [own, extra, audit]);
      assert.deepEqual(blocks(read(room)), [created.at, audit.at]);
    }
  });

  test(company + ' 同户重复日志及十余次历史归属不能单独排除本场干扰，同名异户和不覆盖该笔的快照也不能补证', t => {
    const {save, read} = setup(t);
    save(room, ads(room, own.objectId), [own, shared]);
    save(other, {}, [shared, later, enabled]);
    for (let i = 1; i <= 15; i++) {
      const shift = i * 86_400_000;
      const prior = {...foreign, roomId: String(80000 + i), startedAt: foreign.startedAt - shift, endedAt: foreign.endedAt - shift};
      save(prior, ads(foreign, shared.objectId, later.objectId, enabled.objectId), []);
    }
    save({...foreign, accountIds: [second]}, ads(foreign, shared.objectId), [shared]);
    save({...foreign, startedAt: enabled.at + 1000}, ads(foreign, shared.objectId, later.objectId, enabled.objectId), []);
    assert.deepEqual(blocks(read(room)), [shared.at]);
    assert.deepEqual(blocks(read(other)), [shared.at, later.at, enabled.at]);
  });

  test(company + ' 另一直播间同户同期归属且核对到同笔日志后才排除，保留同秒其他干扰和可用时间', t => {
    const {db, save, read} = setup(t);
    const sameSecond = {...shared, objectId: '77006'};
    save(room, ads(room, own.objectId), [own, shared, sameSecond]);
    save(other, {}, [shared]);
    save(foreign, ads(foreign, shared.objectId), [shared]);
    const available = check(foreign).last;
    assert.deepEqual(blocks(read(room, available - 1)), [shared.at, shared.at]);
    const result = read(room, available);
    assert.deepEqual(blocks(result), [shared.at]);
    assert.equal(result.availableAt, available);
    assert.equal(result.sequenceMeta.blocks.length, 1);
    assert.deepEqual(blocks(read(other)), []);
    assert.deepEqual(read(foreign).events.map(e => e.targetId), [shared.objectId]);
    assert.deepEqual(read(room), result);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });

  test(company + ' 撤权、未核完、同行内容不符、类型冲突、归属冲突或同户另一方缺记录时不能豁免', t => {
    for (const fault of ['denied', 'partial', 'mismatch', 'type', 'conflict', 'missing', 'bytes', 'identity']) {
      const {save, read, db} = setup(t);
      save(room, ads(room, own.objectId), [own, shared]);
      const detail = fault === 'type' ? {standard: [{id: shared.objectId, awemeId: foreign.awemeId}]} : ads(foreign, shared.objectId);
      save(foreign, detail, fault === 'missing' ? [] : [shared], {complete: fault !== 'partial'});
      const update = sql => db.prepare('UPDATE td_activity_session SET ' + sql + ' WHERE roomId=?').run(foreign.roomId);
      if (fault === 'denied') update('deniedUntil=' + (when + minute));
      if (fault === 'conflict') save(other, ads(other, shared.objectId), [shared]);
      if (fault === 'bytes') update('bytes=bytes+1');
      if (fault === 'identity') update("identity=json_set(identity,'$[1]','74004')");
      if (fault === 'mismatch') db.prepare("UPDATE td_activity_record SET value=replace(value,'暂停','正常') WHERE session IN " +
        '(SELECT id FROM td_activity_session WHERE roomId=?)').run(foreign.roomId);
      const result = read(room);
      if (fault === 'denied') assert.equal(result.complete, false);
      else assert.deepEqual(blocks(result), [shared.at], fault);
    }
  });

  test(company + ' 已知标准版父项目和智擎项目分开，名称与单独的项目操作标题不能为旧快照补版别', t => {
    const {db, save, read} = setup(t);
    const ad = ads(room, own.objectId);
    const project = {...copy, title: '修改项目出价', changes: ['修改 项目出价: 100 -> 120']};
    save(room, {...ad, standard: [{id: copy.objectId, awemeId: room.awemeId}]}, [project, {...project, objectId: '79001', at: own.at}]);
    assert.deepEqual(read(room).events.map(row => row.edition), ['standard', 'marketingProject']);
    const rows = JSON.parse(db.prepare('SELECT owners FROM td_activity_session').get().owners);
    db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify(rows.map(r => r.slice(0, 2))));
    assert.deepEqual(read(room).events.map(row => row.edition), ['project', 'project']);
  });

  test(company + ' 旧项目仅在当场核实同主播的定向任务及完整父项目关系时识别为智擎', t => {
    const {db, save, read} = setup(t);
    const project = {...copy, title: '修改项目出价', changes: ['修改 项目出价: 100 -> 120']};
    const edit = {...copy, title: '修改定向调控任务: 83001', changes: ['修改 启停状态: 暂停 -> 启用'], at: own.at};
    save(room, {standard: [{id: copy.objectId, awemeId: room.awemeId}], tasks: [{id: '83001', projectId: copy.objectId}]},
      [project, edit]);
    const update = db.prepare('UPDATE td_activity_session SET owners=?');
    const untyped = [copy.objectId, room.awemeId];
    const task = ['83001', room.awemeId, 'task'];
    update.run(JSON.stringify([untyped, task]));
    assert.deepEqual(read(room).events.map(row => row.edition), ['standard', 'task']);
    assert.deepEqual(blocks(read(room)), []);
    for (const owners of [[untyped, task.slice(0, 2)], [untyped, [task[0], other.awemeId, 'task']],
      [untyped, task, ['77002', room.awemeId, 'marketing', copy.objectId]],
      [untyped, [...task, '76002']]]) {
      update.run(JSON.stringify(owners));
      assert.equal(read(room).events[0].edition, 'project');
      assert.deepEqual(blocks(read(room)), [edit.at]);
    }
    update.run(JSON.stringify([[...untyped, 'marketingProject'], task]));
    assert.equal(read(room).events[0].edition, 'marketingProject');
    assert.deepEqual(blocks(read(room)), [edit.at]);
  });

  test(company + ' 仅从其他场次找到营销项目时保留历史归属限制和待核标记', t => {
    const {save, read} = setup(t);
    const prior = {...room, roomId: '74005', startedAt: room.startedAt - 86_400_000, endedAt: room.endedAt - 86_400_000};
    save(prior, ads(room, own.objectId), []);
    save(room, {}, [{...copy, objectId: '79001', title: '修改项目出价', changes: ['修改 项目出价: 100 -> 120']}]);
    const observed = read(room);
    assert.equal(observed.complete, false);
    assert.equal(observed.ownerEvidence, 'historical');
    assert.deepEqual(observed.events.map(row => row.edition), ['project']);
  });

  test(company + ' 另一户仅有不相干的历史对象时本场已有明确证据的操作保持完整', t => {
    const {save, read} = setup(t);
    save(room, ads(room, own.objectId), [own]);
    save({...room, accountIds: [second]}, {}, [shared]);
    const prior = {...room, startedAt: room.startedAt - 86_400_000, endedAt: room.endedAt - 86_400_000,
      accountIds: [second], roomId: '74005'};
    save(prior, ads(room, '99999'), []);
    const result = read({...room, accountIds: [accountId, second]});
    assert.equal(result.events.length, 1);
    assert.equal(result.complete, true);
    assert.equal(result.ownerEvidence, undefined);
    assert.deepEqual(blocks(result), [shared.at]);
  });

  test(company + ' 单元 UID 变更、重复复制或已知归属发生冲突时不排除审核', t => {
    for (const extra of [{...created, title: '修改', changes: ['修改 抖音UID: ' + foreign.anchorId + ' -> ' + room.anchorId]},
      {...created, title: '复制'}, {...created, title: '修改', changes: ['修改 推广身份: 甲 -> 乙']}]) {
      const {save, read} = setup(t);
      save(room, ads(room, own.objectId), [created, {...extra, at: created.at + 1000}, audit]);
      assert.deepEqual(blocks(read(room)), [created.at, created.at + 1000, audit.at]);
    }
    const {save, read} = setup(t);
    save(room, ads(room, created.objectId), [created, audit]);
    assert.deepEqual(blocks(read(room)), [created.at, audit.at]);
  });

  test(company + ' 核验后的干扰范围同时用于操作组和单次操作的十分钟窗口', t => {
    const start = time('15:00:00');
    const log = {...own, at: start + 40 * minute};
    const outside = {...created, at: start + 37 * minute};
    const review = {...audit, at: start + 38 * minute};
    let input;
    if (company === 'orgbravo') {
      input = episodeLedger(t, {startedAt: start, logs: [[{...log, objectId: '91'}, outside, review], []]}).read();
    } else {
      const {save, read} = setup(t);
      const session = {...room, startedAt: start, company, binding: 'known', evidenceAt: when,
        orderAnalysis: {source: 'ad', scope: 'room', targetCostFen: 5000, targetCount: 3}};
      save(session, ads(room, own.objectId), [log, outside, review]);
      const facts = Array.from({length: 80}, (_, i) => ({through: start + i * minute, evidenceAt: start + i * minute,
        spendFen: 1000 * i, payments: Math.floor(i / 20)}));
      input = {room: session, source: read(session), facts, at: when};
    }
    for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
      const [episode] = build(input);
      assert.equal(episode.windows.find(w => w.minutes === 10).status, 'ready');
    }
  });
}
