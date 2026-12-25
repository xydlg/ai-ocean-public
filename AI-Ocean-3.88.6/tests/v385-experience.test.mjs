import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const now = Date.parse('2026-12-22T14:00:00+08:00');
const version = 'a'.repeat(64), revision = 'b'.repeat(64);
const accountIds = ['810018001', '810018002'], roomId = '710018001', awemeId = 'local_expert_18';
const input = JSON.stringify({本场: {时段: '开场'}, 授权对象: [{序号: 1, 允许暂停: true}]});
const instructions = '依据本场证据判断，仅返回 JSON。';
const item = (code, n, stage = 'any', condition = 'any', level = 'check') =>
  ({code, token: n.toString(16).padStart(16, '0'), stage, condition, level});

for (const company of ['orgbravo', 'orgalpha']) {
  const td = company === 'orgbravo';
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {expertReference, expertCurrent, managedExpertKey} = await load('expert-reference');
  const {expertResult, expertFeedbackComplete} = await load('expert-use');

  function snapshot(minutes = 15, count = 0, items = [item('delay', 1)]) {
    const room = {company, roomId, accountIds: [...accountIds], awemeId, anchorId: '910018001', anchorName: '本地测试主播',
      startedAt: now - minutes * 60_000, observedAt: now, endedAt: null, status: 'LIVING', partial: false,
      spendByAccount: accountIds.map(accountId => ({accountId, at: now, fen: 1600}))};
    if (td) {
      Object.assign(room, {ordersAt: now, orderCount: count, ordersPartial: false, sessionSpendFen: 3200,
        costBasis: {firstAt: now, through: now, spendFen: 3200, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = room.spendByAccount.map(row => ({...row, paid: count}));
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', ordersEnabled: false}, now);
      assert.equal(room.orderAnalysis.count, count);
    }
    return {company, asOf: now, version: '2.0', rooms: [room],
      accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId}], costAt: now, costFen: 1600, stale: false})),
      health: {directoryReady: true, directoryAt: now, ordersEnabled: td, knowledgeAccountIds: [...accountIds],
        knowledge: {admin: false, read: true, local: false, revision}, expert: expertSnapshot(company, version, room, items, accountIds)}};
  }

  const reference = (view, options) => expertReference({
    view, room: view.rooms[0], input, instructions, kind: 'analysis', now, ...options,
  });

  test(company + ' 整场只读户仅在无日报回执和分户零消耗均有效时保留经验，变化后作废', () => {
    const view = snapshot();
    const [room] = view.rooms;
    const [a] = view.accounts;
    const readOnly = [a.accountId];
    Object.assign(a,{costFen:null,costAt:null,costQueriedAt:now,stale:true,detailPartial:false,detailIssues:[]});
    room.spendByAccount[0].fen = 0;
    room.sessionSpendFen = 1600;
    if (td) room.costBasis.spendFen = 1600;
    else {
      assert.ok(room.adSamples.every(sample=>sample.fen===room.sessionSpendFen));
      room.orderAnalysis = resolveOrderAnalysis(room, {mode:'ad',adScope:'room',ordersEnabled:false}, now);
    }
    const grant = {kind:'managed',readOnly,crossAccount:true};
    assert.equal(reference(view,{kind:'managed',crossAccount:true}),null);
    assert.equal(reference(view,{readOnly,crossAccount:true}),null);
    const match = reference(view,grant);
    assert.ok(match && expertCurrent(match,view,true,now));
    assert.equal(expertCurrent(match,view,false,now), false);
    assert.equal(reference(view,{...grant,readOnly:room.accountIds}),null);
    for (const update of [
      v=>v.accounts[0].costQueriedAt=now-120000,
      v=>v.accounts[0].costQueriedAt=now+1,
      v=>v.accounts[0].costFen=1,
      v=>v.accounts[0].awemes=[],
      v=>v.accounts[0].detailPartial=true,
      v=>v.accounts[0].detailIssues=['tasksReport'],
      v=>v.accounts[1].stale=true,
      v=>v.health.knowledgeAccountIds.pop(),
      v=>v.rooms[0].spendByAccount[0].fen=1,
      v=>v.rooms[0].spendByAccount[0].at=now-120000,
      v=>v.rooms[0].spendByAccount.push({...room.spendByAccount[0]}),
      v=>v.rooms[0].liveByAccount=[],
      v=>v.rooms[0].reportRegressed=true,
    ]) {
      const stale = structuredClone(view);
      update(stale);
      assert.equal(reference(stale,grant),null,String(update));
      assert.equal(expertCurrent(match,stale,true,now),false,String(update));
    }
  });

  test(company + ' 同场相同读数下仅轮换请求编号时复用判断，经验换版、来源或授权变化时重算', () => {
    const view = snapshot();
    const room = view.rooms[0];
    const key = () => managedExpertKey(view, room, now, false);
    const original = key();
    const first = reference(view, {kind:'managed'});
    assert.ok(original && first);
    assert.notEqual(first.items[0].token, reference(view, {kind:'managed'}).items[0].token);
    assert.equal(key(), original);
    view.health.knowledge.revision = 'c'.repeat(64);
    assert.notEqual(key(), original);
    view.health.knowledge.revision = revision;
    view.health.expert = expertSnapshot(company,version,room,[item('cost',2)],accountIds);
    assert.notEqual(key(), original);
    assert.equal(expertCurrent(first,view,false,now),false);
    view.health.expert = expertSnapshot(company,'d'.repeat(64),room,[item('delay',1)],accountIds);
    assert.notEqual(key(), original);
    view.health.expert.published = now - 8 * 86_400_000;
    assert.equal(key(), null);
  });

  test(company + ' 本场核对按同口径数量、目标和核算后新增消耗生成，保留格式和长度限制', () => {
    for (const count of [0,1,2]) {
      const body = td ? {核算消耗分:3200,核算实单数:count,目标实单成本分:1600,目标订单量:2,核算后新增消耗分:400} :
        {本场消耗分:3200,本场归因付费次数:count,目标付费成本分:1600,目标付费次数:2};
      const view = snapshot(15,count);
      const p = reference(view, {kind:'managed',input:JSON.stringify(body),instructions:'外层仅含 text 和 assessment。'});
      assert.match(p.instructions, count === 0 ? /零转化，不能计算均价/u : count === 1 ? /同期成本超过/u : /同期成本未超/u);
      assert.match(p.instructions,/已达本次目标总额，禁止放量/u);
      assert.equal(p.instructions.includes('不能计入同期成本'),td);
      assert.match(p.instructions,/外层仅含 text、assessment 和 expertUse/u);
      assert.ok(p.instructions.length <= 16384);
      assert.equal(reference(view, {kind:'managed',instructions:'x'.repeat(16384)}),null);
      assert.doesNotMatch(reference(view,{kind:'analysis',input:JSON.stringify(body)}).instructions,/已达本次目标总额/u);
    }
  });

  test(company + ' 回执必须逐项对应，有发送摘要且无冲突，接受有依据的采纳及明确忽略', () => {
    const expert = reference(snapshot(15,0,[item('delay',1),item('cost',2)]), {kind:'managed'});
    const rows = expert.items.map(({token},i) => ({token,status:i?'ignored':'used',basis:i?'none':'delay'}));
    const digest = 'f'.repeat(64);
    function check(expertUse,proof) {
      const raw = {text:'{}',expertUse,[Symbol.for('ai-ocean.expert-proof')]:proof};
      const {usage} = expertResult(raw,expert);
      return expertFeedbackComplete(usage,expert);
    }
    assert.ok(check(rows.toReversed(),digest));
    assert.equal(check(rows),false);
    for (const sample of [null,[],rows.slice(1),[rows[0],rows[0]], [{...rows[0],basis:'none'},rows[1]],
      [{...rows[0],status:'conflict'},rows[1]],[{...rows[0],other:true},rows[1]]]) {
      assert.equal(check(sample,digest),false);
    }
    assert.equal(expertFeedbackComplete(null,expert), false);
  });
}
