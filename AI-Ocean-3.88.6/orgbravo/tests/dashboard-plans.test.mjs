import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import { serve } from '../src/dashboard/server.mjs';

function planInput() {
  return {
    id: randomUUID(), anchor: '测试主播', douyinId: 'host_01',
    accountIds: ['90071992547409920', '90071992547409921'],
    startsAt: '2026-12-01T23:30:00+08:00', endsAt: '2026-12-02T01:00:00+08:00'
  };
}

async function fixture(t,{worker=true}={}) {
  const directory = await mkdtemp(join(tmpdir(), 'ocean-dashboard-plans-'));
  const external = t.mock.fn(() => { throw new Error('配置场次时调用了投放服务'); });
  const options = {
    port: 0, directory, includeHistory: false, worker,
    reportClients:{orgalpha:{async listReportAccounts(){
      return {advertisers:[...planInput().accountIds,'1234567','7654321'].map(advertiserId=>({advertiserId,name:null}))};
    }}},
    platform: { capture: external, setEnabled: external, verifyStopped: external },
    ledger: { configure: external, record: external, closing: external, proof: external, end: external },
    ai: { status: async () => ({ connected: false, sharing: false }), analyze: external, close() {} }
  };
  let app, csrf;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  async function restart() {
    await app?.close();
    app = await serve(options);
    csrf = (await get('/api/state')).csrf;
  }
  const request = (path, params) => fetch(app.url + "/company/orgalpha" + path, params);
  async function get(path) {
    const response = await request(path);
    assert.equal(response.status, 200);
    return response.json();
  }
  const post = (data, headers = {}, path='/api/plans') => request(path, {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf, ...headers},
    body: JSON.stringify(data)
  });
  await restart();
  const edit=(id,data,headers)=>post(data,headers,'/api/plans/'+id);
  return {get, post, edit, request, restart, external, directory};
}

test('跨日直播的多个投放户完整保存，重启后仍可读，保存配置不会启动投放', async t => {
  const f = await fixture(t);
  const input = planInput();
  const saved = await f.post({...input,company:'orgalpha'});
  const {plan} = await saved.json();
  assert.equal(saved.status, 200);
  assert.equal(plan.company,'orgalpha');
  for (const key of ['id', 'anchor', 'douyinId', 'accountIds']) assert.deepEqual(plan[key], input[key]);
  for (const key of ['startsAt', 'endsAt']) assert.equal(Date.parse(plan[key]), Date.parse(input[key]));
  await f.restart();
  assert.deepEqual((await f.get('/api/plans')).plans, [plan]);
  const state = await f.get('/api/state');
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.actions, []);
  assert.equal(f.external.mock.callCount(), 0);
});

test('同一配置并发重试只新增一场，不同配置不能覆盖已用请求键', async t => {
  const f = await fixture(t);
  const input = {...planInput(), accountIds: ['1234567']};
  const responses = await Promise.all([f.post(input), f.post(input)]);
  assert.ok(responses.every(response => response.ok));
  const [first, second] = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(second.plan, first.plan);
  const changed = await f.post({...input, accountIds: ['7654321']});
  assert.equal(changed.status, 409);
  assert.deepEqual((await f.get('/api/plans')).plans, [first.plan]);
});

test('错误的场次字段、投放户及直播时间均被拒绝且不留下部分配置', async t => {
  const f = await fixture(t);
  const input = planInput();
  for (const patch of [
    {id: 'invalid'}, {anchor: '  '}, {douyinId: ''}, {accountIds: []},
    {accountIds: '12345'}, {accountIds: [12345]}, {accountIds: ['12345', 'abc']},
    {accountIds: ['12345', '12345']}, {startsAt: '2026-02-30T12:00:00Z'},
    {startsAt: '2026-12-01T23:30:00'}, {endsAt: input.startsAt}, {endsAt: '2026-12-01T06:00:00Z'}
  ]) {
    const response = await f.post({...input, ...patch});
    assert.equal(response.status, 400, JSON.stringify(patch));
    assert.ok((await response.json()).error);
  }
  assert.deepEqual((await f.get('/api/plans')).plans, []);
});

test('场次配置读取沿用看板同源保护，写入还需要有效令牌', async t => {
  const f = await fixture(t);
  const externalOrigin = {Origin: 'https://example.invalid'};
  assert.equal((await f.post({...planInput(),company:'orgbravo'})).status,403);
  assert.equal((await f.request('/api/plans', {headers: externalOrigin})).status, 403);
  for (const headers of [externalOrigin, {'X-CSRF-Token': ''}]) {
    assert.equal((await f.post(planInput(), headers)).status, 403);
  }
  assert.deepEqual((await f.get('/api/plans')).plans, []);
});

test('翻页期间新增场次，较早页面依然返回原有记录且没有重复', async t => {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < 51; i++) {
    const input = planInput();
    assert.equal((await f.post(input)).status, 200);
    ids.unshift(input.id);
  }
  const first = await f.get('/api/plans');
  assert.equal(first.plans.length, 50);
  assert.ok(Number.isSafeInteger(first.nextBefore));
  assert.equal((await f.post(planInput())).status, 200);
  const last = await f.get('/api/plans?before=' + first.nextBefore);
  assert.equal(last.nextBefore, null);
  assert.deepEqual([...first.plans, ...last.plans].map(plan => plan.id), ids);
});


test('按原编号编辑使用公司校验和版本控制，重试幂等且重启后仍为同一场次',async t=>{
  const f=await fixture(t);
  const a=planInput(),b=planInput();
  const {plan:original}=await (await f.post(a)).json();
  await f.post(b);
  const path='/api/plans/'+a.id;
  assert.deepEqual(await f.get(path),{plan:original});
  const changed={...original,anchor:'调整主播',douyinId:'next',accountIds:['7654321'],
    startsAt:'2026-12-02T00:01:00+08:00',endsAt:'2026-12-02T01:02:00+08:00'};
  for (const [patch,status] of [[{company:'orgbravo'},403],[{accountIds:['111111']},403],
    [{endsAt:changed.startsAt},400],[{id:b.id},400],[{revision:0},400],[{autoCollect:false},409]]) {
    assert.equal((await f.edit(a.id,{...changed,...patch})).status,status);
  }
  assert.equal((await f.edit(a.id,changed,{'X-CSRF-Token':''})).status,403);
  assert.equal((await f.edit(randomUUID(),{...changed,id:undefined})).status,404);
  assert.deepEqual(await f.get(path),{plan:original});
  const replies=await Promise.all([f.edit(a.id,changed),f.edit(a.id,{...changed,anchor:'另一窗口'})]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  const {plan:saved}=await replies.find(r=>r.ok).json();
  assert.equal(saved.revision,2);
  assert.equal(saved.id,a.id);
  assert.equal(saved.douyinId,'next');
  assert.deepEqual(saved.accountIds,['7654321']);
  assert.equal(Date.parse(saved.startsAt),Date.parse(changed.startsAt));
  assert.equal(Date.parse(saved.endsAt),Date.parse(changed.endsAt));
  assert.deepEqual(await (await f.edit(a.id,{...changed,anchor:saved.anchor})).json(),{plan:saved});
  assert.equal((await f.post(a)).status,409);
  await f.restart();
  const {plans}=await f.get('/api/plans');
  assert.deepEqual(plans.map(p=>p.id),[b.id,a.id]);
  assert.deepEqual(plans[1],saved);
  assert.equal(f.external.mock.callCount(),0);
});

test('跨午夜场次缩短后加回已移除的投放户，必须先恢复包含该户已采样时刻的时间窗',async t=>{
  const f=await fixture(t,{worker:false}),input=planInput();
  const created=await f.post(input);assert.equal(created.status,200);
  const {plan}=await created.json(),[a,b]=plan.accountIds;
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3'));t.after(()=>db.close());
  const baseline=Date.parse('2026-12-02T00:01:00+08:00'),last=Date.parse('2026-12-02T00:25:00+08:00');
  db.prepare(`UPDATE plan_capture_jobs SET status='ok',attempted_at=?,summary=? WHERE plan_id=? AND account_id=?`)
    .run(last,JSON.stringify({status:'ok',readAt:last}),plan.id,a);
  db.prepare(`INSERT INTO plan_capture_day_metrics(plan_id,account_id,edition,stat_date,baseline_at,baseline_fen,latest_at,latest_fen,measured_from)
    VALUES(?,?,'standard','2026-12-02',?,100,?,300,?)`).run(plan.id,a,baseline,last,baseline);

  const edit=async(data)=>{
    const response=await f.edit(plan.id,data);
    assert.equal(response.status,200);
    return (await response.json()).plan;
  };
  const removed=await edit({...plan,accountIds:[b]});
  const shorter=await edit({...removed,endsAt:'2026-12-02T00:10:00+08:00'});
  const denied=await f.edit(plan.id,{...shorter,accountIds:[a,b]});
  assert.equal(denied.status,409);
  assert.match((await denied.json()).error,/已有采样记录/u);
  assert.deepEqual((await f.get('/api/plans/'+plan.id)).plan,shorter);
  assert.equal(db.prepare('SELECT next_at FROM plan_capture_jobs WHERE plan_id=? AND account_id=?').get(plan.id,a).next_at,null);

  const restored=await edit({...shorter,endsAt:'2026-12-02T00:36:00+08:00',accountIds:[a,b]});
  assert.deepEqual(restored.accountIds,[a,b]);
  assert.deepEqual({...db.prepare('SELECT latest_at,latest_fen FROM plan_capture_day_metrics WHERE plan_id=? AND account_id=?').get(plan.id,a)},
    {latest_at:last,latest_fen:300});
});

test('删除核对公司、令牌与版本，重试和旧创建请求不能复活场次',async t=>{
  const f=await fixture(t),input=planInput(),other=planInput();
  await f.post(input);
  await f.post(other);
  const path='/api/plans/'+input.id;
  const remove=(data,headers)=>f.post(data,headers,path+'/delete');
  const data={company:'orgalpha',revision:1};
  for (const [body,headers,status] of [
    [{revision:1},{},403],[{...data,company:'orgbravo'},{},403],[{...data,revision:'1'},{},400],
    [data,{'X-CSRF-Token':''},403],[data,{Origin:'https://invalid.example'},403],
  ]) assert.equal((await remove(body,headers)).status,status);
  const {plan:updated}=await (await f.edit(input.id,{...input,revision:1,anchor:'另一窗口已更新'})).json();
  assert.equal((await remove(data)).status,409);
  assert.deepEqual((await f.get(path)).plan,updated);
  const request={...data,revision:updated.revision};
  for (const response of await Promise.all([remove(request),remove(request)])) {
    assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
  }
  await f.restart();
  assert.equal((await remove(request)).status,200);
  assert.equal((await f.post(input)).status,409);
  assert.equal((await f.edit(input.id,updated)).status,404);
  for (const list of ['/api/plans','/api/live-plans']) {
    assert.equal((await f.request(list+'/'+input.id)).status,404);
    assert.deepEqual((await f.get(list)).plans.map(p=>p.id),[other.id]);
  }
  assert.equal((await f.post(request,{},'/api/plans/'+randomUUID()+'/delete')).status,404);
  assert.equal(f.external.mock.callCount(),0);
});

test('交接后未决原键仍可查时禁止移除其户或删除排期，其他户可移除，核清后可删除',async t=>{
  const f=await fixture(t),input=planInput();
  const saved=await f.post(input);assert.equal(saved.status,200);
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3'));t.after(()=>db.close());
  db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('handed',?,1,'stopped','observe',0)").run(JSON.stringify({planId:input.id,accountId:input.accountIds[0]}));
  db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('original','handed',1,1,'12',0,'auto','uncertain','回读丢失')").run();
  const remove=revision=>f.post({revision,company:'orgalpha'},{},`/api/plans/${input.id}/delete`);
  const denied=await f.edit(input.id,{...input,revision:1,accountIds:[input.accountIds[1]]});assert.equal(denied.status,409);assert.match((await denied.json()).error,/未决|待核/u);
  assert.equal((await remove(1)).status,409);
  const keep=await f.edit(input.id,{...input,revision:1,accountIds:[input.accountIds[0]]});assert.equal(keep.status,200);
  const plan=await f.get('/api/live-plans/'+input.id+'/handoff');assert.equal(plan.members[0].pending[0].operationKey,'original');
  db.prepare("UPDATE operations SET status='verified',observed=0 WHERE id='original'").run();assert.equal((await remove(2)).status,200);
});

test('结束场次后仍可撤回整场复盘的排期不可删除，独立预约仍通过原监控处置',async t=>{
  const f=await fixture(t,{worker:false}),input=planInput();assert.equal((await f.post(input)).status,200);
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3'));t.after(()=>db.close());
  const add=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,1,'stopped','observe',0)");
  for (const [sid,member] of [['managed-review',true],['standalone-review',false]]) {
    add.run(sid,JSON.stringify({planId:input.id,accountId:input.accountIds[0],planAiMember:member}));
    db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES(?,'offline','armed')").run(sid);
  }
  const del=()=>f.post({company:'orgalpha',revision:1},{},`/api/plans/${input.id}/delete`);
  for (const state of ['armed','pending','running']) {
    db.prepare("UPDATE ai_reviews SET status=? WHERE sid='managed-review'").run(state);
    const r=await del();assert.equal(r.status,409);assert.match((await r.json()).error,/复盘/u);
  }
  db.exec("UPDATE ai_reviews SET status='cancelled' WHERE sid='managed-review'");assert.equal((await del()).status,200);
  assert.equal(db.prepare("SELECT status FROM ai_reviews WHERE sid='standalone-review'").get().status,'armed');
});

test('已撤本场 AI 权限但仍在等待交接收据时，不能编辑或删除排期',async t=>{
  const f=await fixture(t,{worker:false}),input={...planInput(),autoCollect:false};
  assert.equal((await f.post(input)).status,200);
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3'));
  try {
    db.prepare('INSERT INTO plan_closes(id,plan_id,request_key,expected_revision,generation,at,keep_review) VALUES(?,?,?,?,1,1,0)')
      .run('in-flight',input.id,'key','version');
    assert.equal((await f.post({revision:1,company:'orgalpha'}, {}, '/api/plans/'+input.id+'/delete')).status,409);
    assert.equal((await f.edit(input.id,{...input,revision:1,anchor:'变更主播'})).status,409);
    db.prepare('UPDATE plan_closes SET finished_at=2 WHERE id=?').run('in-flight');
    assert.equal((await f.post({revision:1,company:'orgalpha'}, {}, '/api/plans/'+input.id+'/delete')).status,200);
  } finally { db.close(); }
});

test('已结束的本户有撤权待同步到账本时，排期和原户仍可查且不能删除',async t=>{
  const f=await fixture(t,{worker:false}),input={...planInput(),autoCollect:false};
  assert.equal((await f.post(input)).status,200);
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3')),aid=input.accountIds[0];
  try {
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('member',?,1,'stopped','observe',0)")
      .run(JSON.stringify({planId:input.id,accountId:aid}));
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES('round','member',1,1,'{}','{}','done')").run();
    db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,at,
      expires_at,expected_revision,digest,action,evidence) VALUES('proposal',?,'member',?,'1','bid','increase','round',1,1,2,'v','d','{}','{}')`).run(input.id,aid);
    db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,
      request_digest,source,at,updated_at,status,book,delta_fen,cancel_book) VALUES('op',?,'member',?,'1','bid','increase','',
      'proposal','original','d','confirmed',1,2,'cancelled','{}',0,1)`).run(input.id,aid);
    const drop=()=>f.post({revision:1,company:'orgalpha'}, {}, '/api/plans/'+input.id+'/delete');
    assert.equal((await drop()).status,409);
    assert.equal((await f.edit(input.id,{...input,revision:1,accountIds:input.accountIds.slice(1)})).status,409);
    assert.equal((await f.get('/api/plans/'+input.id)).plan.id,input.id);
    db.prepare("UPDATE managed_actions SET cancel_book=0 WHERE id='op'").run();
    assert.equal((await drop()).status,200);
  } finally {db.close();}
});
