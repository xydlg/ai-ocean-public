import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute;
const startedAt = Date.parse('2026-12-10T08:00:00+08:00'), endedAt = startedAt + 45 * minute;
const accountIds = ['381701', '381702'], roomId = '381703', awemeId = 'publication_test';
const entry = id => ({id, checks: ['delay', 'cost'], stage: 'opening', condition: 'zero', level: 'risk'});
const status = {action: 'expertStatus'};
const publish = (base, entries) => ({action: 'expertPublish', base, entries});

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const load = part => import(`../${company}/src/${company}/${part}.mjs`);
  const {createCenterStore} = await load('center-store');
  const {controlStore} = await load('control-store');
  const {createRoster} = await load('roster');
  const {createTeam} = await load('team');
  const {normalizeDevices} = await load('server-config');
  const {createSessionArchive} = await load('archive');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {dispatchWorkspace} = await load('workspace');

  function setup(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let at = endedAt + 16 * minute, rooms = [];
    const now = () => at;
    const td = company === 'orgbravo', scope = new Set(accountIds);
    const names = {[awemeId]: '测试主播'};
    const accounts = accountIds.map(accountId => ({company, accountId, name: null, awemes: [{awemeId, name: names[awemeId]}]}));
    const summary = () => ({company, version: '2.0', accounts, rooms, asOf: at, health: {directoryReady: true,
      directoryAt: at, ordersEnabled: td, directory: {accounts: 2, rooms: 2, awemes: 2}}});
    createCenterStore(db).directory(accounts, at);
    controlStore(db);
    const roster = createRoster({db, now, ...(td && {orderNames: names, anchorLabels: names})});
    const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    const ads = !td && createAdArchive(db);
    const team = createTeam({db, now, collection: scope, label: roster.label});
    const devices = normalizeDevices(['owner', 'other', 'reader'].map(id => ({
      id, accountIds, tokenHash: randomBytes(32).toString('hex'), expiresAt: at + 30 * day})), true);
    const configure = admins => team.configure(devices, admins, summary(), []);
    configure(['owner', 'other']);
    const center = createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
    const describe = (device, ids = accountIds) => center.describe(team.byId(device), scope, ids);
    const send = (request, device = 'owner', allowedIds = accountIds, ready = true) => dispatchWorkspace({
      body: {action: 'workspace', domain: 'knowledge', request}, grant: team.byId(device), team, scope, allowedIds,
      active: true, available: true, summary, knowledge: context => center.dispatch({...context, ready})});

    function record(count) {
      const room = {company, roomId, anchorId: '381704', awemeId, accountIds, startedAt, endedAt,
        status: 'END', observedAt: at};
      rooms = [room];
      if (td) {
        Object.assign(room, {partial: false, ordersAt: at, sessionSpendFen: 4000, orderCount: count,
          orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
          spendByAccount: accountIds.map(accountId => ({accountId, at, fen: 2000})),
          costBasis: {firstAt: endedAt, through: endedAt, spendFen: 4000, orderCount: count, unmatchedSpendFen: 0}});
        archive.record(summary());
      } else {
        Object.assign(room, {adEligible: true, partial: true, dataIssue: 'binding',
          adSamples: accountIds.map(accountId => ({accountId, at, fen: 2000, paid: count}))});
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 20}, at);
        ads.record(rooms, at);
      }
      center.record(summary());
    }
    record(5);

    async function submit(device = 'owner', kind = 'experience', action = 'observe') {
      const event = {id: randomUUID(), kind, action, roomId, accountIds, at, model: '复核测试', reason: '仅供审核的经验原文'};
      const receipt = await send({action: 'agentSubmit', event}, device);
      assert.deepEqual(receipt, {accepted: true, duplicate: false, id: event.id, receivedAt: at});
      return event.id;
    }
    async function grant(ids) {
      const {version, operators} = await send({action: 'permissions'});
      const {deviceId, confirmation} = operators.find(row => row.deviceId === 'reader');
      await send({action: 'grant', deviceId, confirmation, version, accountIds: ids});
      assert.deepEqual(describe(deviceId).knowledgeAccountIds, ids);
    }
    return {send, submit, describe, grant, configure, resample(count) { at += minute; record(count); },
      advance(ms) { at += ms; }};
  }

  test(name + ' 管理员发布后仅下发匿名核对项，同日重试不换版，全量替换和撤回立即生效', async t => {
    const {send, submit, describe} = setup(t);
    assert.deepEqual(await send(status), {company, version: '', entries: []});
    assert.equal(describe('owner').expert, undefined);
    const source = entry(await submit());
    const release = await send(publish('', [source]));
    const {version} = release;
    assert.match(version, /^[0-9a-f]{64}$/u);
    assert.deepEqual(release, {company, version, entries: [source]});
    assert.deepEqual(await send(status), release);
    assert.deepEqual(await send(publish(version, [source])), release);
    const {expert} = describe('owner');
    const tokens = expert.items.map(item => item.origins[0].token);
    assert.equal(new Set(tokens).size, 2);
    for (const token of tokens) assert.match(token, /^[0-9a-f]{16}$/u);
    const {stage, condition, level} = source;
    assert.deepEqual(expert, expertSnapshot(company, version, {anchorId: '381704', awemeId, accountIds},
      source.checks.map((code, i) => ({code, token: tokens[i], stage, condition, level})), accountIds));
    const replacement = {...source, checks: ['speed'], level: 'check'};
    const next = await send(publish(version, [replacement]));
    assert.notEqual(next.version, version);
    assert.deepEqual(describe('owner').expert.items.map(item => item.code), ['speed']);
    await assert.rejects(send(publish(version, [])), {status: 409});
    assert.deepEqual(await send(status), next);
    const withdrawn = await send(publish(next.version, []), 'owner', accountIds, false);
    assert.notEqual(withdrawn.version, next.version);
    assert.match(withdrawn.version, /^[0-9a-f]{64}$/u);
    assert.deepEqual(await send(status), {company, version: withdrawn.version, entries: []});
    assert.equal(describe('owner').expert, undefined);
  });

  test(name + ' 完整知识授权才可见，读者不能管理发布，收回读者或发布人权限立即隐藏', async t => {
    const {send, submit, describe, grant, configure} = setup(t);
    const source = entry(await submit());
    const {version} = await send(publish('', [source]));
    const partial = accountIds.slice(0, 1);
    assert.equal(describe('reader').expert, undefined);
    await grant(partial);
    assert.equal(describe('reader').read, true);
    assert.equal(describe('reader').expert, undefined);
    assert.deepEqual(await send(status, 'owner', partial), {company, version, entries: []});
    await assert.rejects(send(publish(version, [source]), 'owner', partial), {status: 409});
    await grant(accountIds);
    const snapshot = describe('owner').expert;
    assert.equal(snapshot.version, version);
    assert.deepEqual(describe('reader').expert, snapshot);
    for (const request of [status, publish(version, [source]), publish(version, [])]) {
      await assert.rejects(send(request, 'reader'), {status: 403});
    }
    await grant([]);
    assert.equal(describe('reader').expert, undefined);
    await grant(accountIds);
    assert.deepEqual(describe('reader').expert, snapshot);
    configure(['other']);
    assert.equal(describe('reader').read, true);
    assert.equal(describe('reader').expert, undefined);
  });

  test(name + ' 整批拒绝他人经验、复盘事件、非观察动作、未入库编号及附带原文的发布', async t => {
    const {send, submit, describe} = setup(t);
    const source = entry(await submit());
    const foreign = await submit('other');
    const review = await submit('owner', 'review');
    const hold = await submit('owner', 'experience', 'hold');
    for (const id of [foreign, review, hold, randomUUID()]) {
      await assert.rejects(send(publish('', [source, entry(id)])), {status: 409});
    }
    await assert.rejects(send(publish('', [source, source])), {status: 400});
    for (const invalid of [{reason: '仅供审核的经验原文'}, {checks: []}, {checks: ['delay', 'delay']},
      {checks: ['unknown']}, {checks: ['cost', 'delay', 'scale', 'speed']},
      {stage: 'unknown'}, {condition: 'unknown'}, {level: 'unknown'}]) {
      await assert.rejects(send(publish('', [{...source, ...invalid}])), {status: 400});
    }
    await assert.rejects(send(publish('', [source]), 'owner', accountIds, false), {status: 503});
    assert.deepEqual(await send(status), {company, version: '', entries: []});
    assert.equal(describe('owner').expert, undefined);
  });

  test(name + ' 下播后再次归档触发订正，原观察经验只能作为核对项发布', async t => {
    const {send, submit, describe, resample} = setup(t);
    const id = await submit();
    assert.equal((await send({action: 'agentResult', id})).row.outcome, null);
    resample(6);
    assert.equal((await send({action: 'agentResult', id})).row.outcome.status, 'corrected');
    await assert.rejects(send(publish('', [entry(id)])), {status: 409});
    const check = {...entry(id), level: 'check'};
    const release = await send(publish('', [check]));
    assert.deepEqual(await send(status), {company, version: release.version, entries: [check]});
    assert.deepEqual(describe('owner').expert.items.map(item => item.level), ['check', 'check']);
  });

  test(name + ' 发布后来源发生订正，已授权读者不能继续收到旧风险项', async t => {
    const {send, submit, grant, describe, resample} = setup(t);
    const id = await submit();
    await grant(accountIds);
    const {version} = await send(publish('', [entry(id)]));
    const risks = () => describe('reader').expert?.items.filter(item => item.level === 'risk').map(item => item.code) ?? [];
    assert.deepEqual(risks(), ['delay', 'cost']);
    resample(6);
    const afterCorrection = risks();
    assert.equal((await send({action: 'agentResult', id})).row.outcome.status, 'corrected');
    await assert.rejects(send(publish(version, [entry(id)])), {status: 409});
    assert.deepEqual({afterCorrection, afterRetry: risks()}, {afterCorrection: [], afterRetry: []});
  });

  test(name + ' 只更新采样时间且归档数据未订正，首次读取仍能获得原发布', async t => {
    const {send, submit, grant, describe, resample} = setup(t);
    const id = await submit();
    await grant(accountIds);
    const {version} = await send(publish('', [entry(id)]));
    resample(5);
    assert.equal((await send({action: 'agentResult', id})).row.outcome, null);
    const {expert} = describe('reader');
    assert.equal(expert?.version, version);
    assert.deepEqual(expert.items.map(item => item.level), ['risk', 'risk']);
  });

  test(name + ' 第三十三种经验条件仍可无损匹配，授权撤回后不下发', async t => {
    const {send,submit,describe,grant}=setup(t);
    const entries=[];
    for(const stage of ['any','opening','steady','late']) for(const condition of ['any','zero','positive']) {
      entries.push({id:await submit(),checks:['cost','delay','scale'],stage,condition,level:'check'});
    }
    await grant(accountIds);
    await send(publish('',entries));
    const {items}=describe('reader').expert;
    assert.equal(items.length,3);
    const sources=items.flatMap(row=>Object.values(row.slots)).flat();
    assert.equal(new Set(sources.map(row=>row.token)).size,36);
    assert.equal(new Set(sources.map(row=>row.origin)).size,1);
    await grant([]);
    assert.equal(describe('reader').expert,undefined);
  });

  test(name + ' 已缓存发布超过七天后停止下发，管理员仍可查看发布版本', async t => {
    const {send, submit, describe, advance} = setup(t);
    const release = await send(publish('', [entry(await submit())]));
    assert.equal(describe('owner').expert.version, release.version);
    advance(7 * day + 1);
    assert.equal(describe('owner').expert, undefined);
    assert.deepEqual(await send(status), release);
  });
}
