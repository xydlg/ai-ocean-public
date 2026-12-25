import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAutonomousSwitch} from '../src/simple/autonomous-switch.mjs';
import {createAutonomousSwitchBrowser,waitForAutonomousBrowser} from '../src/simple/autonomous-switch-browser.mjs';

const selected = {anchorId:'anchor',sessionId:'session',company:'orgalpha',accountId:'101',
  roomBrowser:{anchorId:'anchor',company:'orgalpha',accountId:'101',anchor:'主播'}};
function setup(t, edition = 'marketing') {
  const directory = mkdtempSync(join(tmpdir(),'autonomous-switch-'));
  const controllers = [];
  t.after(async () => { await Promise.all(controllers.map(r=>r.close())); rmSync(directory,{recursive:true,force:true}); });
  const state = {now:10_000,projectEnabled:false,promotionEnabled:false,siblingsOff:true,allowed:true,failedRead:false,clicked:[]};
  const scope = {company:selected.company,accountId:selected.accountId,edition};
  const smart = edition === 'standard', adId = smart ? '301' : '305';
  function snapshot() {
    return {...scope,projectId:'301',projectEnabled:state.projectEnabled,observedAt:state.now,...(smart ? {} :
      {promotionId:adId,promotionEnabled:state.promotionEnabled,siblingsOff:state.siblingsOff,
        childIds:[adId,'306'],childrenComplete:true})};
  }
  const browser = {
    async list() { return {...scope,complete:true,readAt:state.now,ads:[{id:adId,...(!smart && {projectId:'301'}),
      enabled:state.projectEnabled && (smart || state.promotionEnabled)}]}; },
    async inspect() { if (state.failedRead) throw new Error('中断'); return snapshot(); },
    async apply(input) {
      if (state.beforePermit) await state.beforePermit(input);
      if (!await input.checkAllowed() || !await input.beforeClick(snapshot())) return {status:'skipped'};
      state[input.layer+'Enabled'] = input.enabled;
      state.clicked.push(input.layer);
      if (state.afterClick) await state.afterClick(input);
      return {status:'verified'};
    }
  };
  const instance = () => { const controller = createAutonomousSwitch({directory,browser,clock:()=>state.now}); controllers.push(controller); return controller; };
  const controller = instance();
  const input = {...selected,edition,adId,decisionKey:'round-1',action:'enable',expected:false,checkAllowed:()=>state.allowed};
  return {input,state,controller,instance};
}

test('标准版关闭父子按顺序开启，暂停只改单元，原键重放和错户跳过',async t => {
  const {input,state,controller:c} = setup(t);
  assert.deepEqual((await c.list(input)).ads,[{id:'305',projectId:'301',enabled:false}]);
  assert.equal((await c.run(input)).status,'verified');
  assert.deepEqual(state.clicked,['promotion','project']);
  assert.equal((await c.run(input)).status,'verified');
  assert.equal((await c.run({...input,action:'pause'})).status,'skipped');
  assert.equal((await c.run({...input,decisionKey:'round-2',action:'pause',expected:true})).status,'verified');
  assert.deepEqual(state.clicked,['promotion','project','promotion']);
  assert.equal(state.projectEnabled,true);
  assert.equal((await c.run({...input,accountId:'999',decisionKey:'other'})).status,'skipped');
  assert.equal(state.clicked.length,3);
});

test('同父开启单元冲突、点击前撤权、有效开关实际变化均不发出额外许可',async t => {
  const {input,state,controller:c} = setup(t);
  state.siblingsOff = false;
  assert.equal((await c.run(input)).status,'skipped');
  assert.equal(state.clicked.length,0);
  state.projectEnabled = true;
  assert.equal((await c.run({...input,decisionKey:'enable-when-parent-on'})).status,'verified');
  assert.deepEqual(state.clicked,['promotion']);
  state.beforePermit = () => { state.allowed = false; };
  assert.equal((await c.run({...input,decisionKey:'later',action:'pause',expected:true})).status,'skipped');
  assert.deepEqual(state.clicked,['promotion']);
});

test('同户账本串行，智擎新项目按原键跨实例回读，不重复提交',async t => {
  const {input,state,controller:first,instance} = setup(t,'standard');
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  state.beforePermit = async () => { entered.resolve(); await gate.promise; };
  state.afterClick = () => { state.failedRead = true; throw new Error('回执丢失'); };
  const work = first.run(input);
  await entered.promise;
  const second = instance();
  assert.equal((await second.run({...input,decisionKey:'other'})).status,'pending');
  gate.resolve();
  assert.equal((await work).status,'uncertain');
  state.failedRead = false;
  assert.equal((await second.reconcile(input)).status,'uncertain');
  state.now += 9000;
  assert.equal((await second.reconcile(input)).status,'verified');
  assert.equal(await second.reconcile(input),null);
  assert.equal((await second.run(input)).status,'verified');
  assert.deepEqual(state.clicked,['project']);
});

test('独立回读确认仅第一层提交后，新点击须再次核对权限与兄弟开关',async t => {
  const {input,state,controller:c} = setup(t);
  state.afterClick = () => { state.siblingsOff = false; };
  assert.equal((await c.run(input)).status,'skipped');
  assert.deepEqual(state.clicked,['promotion']);
  assert.equal(state.projectEnabled,false);
});

test('智擎盘点包含未消耗的关闭项目，用同一户和完整 ID 就绪提交后单独刷新',async t => {
  const directory = mkdtempSync(join(tmpdir(),'autonomous-smart-'));
  let enabled = false;
  const operations = [];
  const browser = createAutonomousSwitchBrowser({
    inventory:async input => {
      assert.equal(input.openingOnly,true);
      assert.equal(input.accountId,selected.accountId);
      return {accountId:input.accountId,projectComplete:true,readAt:Date.now(),projectSwitches:{rows:[{id:'301',enabled}]}};
    },
    smart:async (input,work) => {
      assert.deepEqual(input.roomBrowser,selected.roomBrowser);
      const read = async (op,fields) => {
        assert.equal(op,'read');
        assert.equal(fields.projectId,'301');
        operations.push('read');
        return {observed:enabled,disabled:false};
      };
      const gate = async (fields,commit) => {
        assert.equal(input.reconcileOnly,undefined);
        assert.deepEqual(fields,{projectId:'301',expected:false});
        await commit((_deadline,ms) => { assert.ok(ms>0); enabled=true; operations.push('click'); },input.signal);
        return {clicked:enabled};
      };
      return work(read,gate);
    },
  });
  const control = createAutonomousSwitch({directory,browser});
  t.after(async()=>{await control.close();rmSync(directory,{recursive:true,force:true});});
  const input = {...selected,adId:'301',edition:'standard',checkAllowed:()=>true,decisionKey:'round-smart',action:'enable',expected:false};
  assert.deepEqual((await control.list(input)).ads,[{id:'301',enabled:false}]);
  assert.equal((await control.run(input)).status,'verified');
  assert.deepEqual(operations,['read','read','click','read']);
});

test('只在采集仍占用房间且尚未开始操作时等锁，进入执行后的异常不重派',async () => {
  const busy = () => Object.assign(new Error('户正在取数'),{code:'EGO_ACCOUNT_BUSY'});
  let attempts = 0, calls = 0;
  const value = await waitForAutonomousBrowser(async (_input,work) => {
    if (++attempts === 1) throw busy();
    return work();
  }, {}, () => ++calls, {retryMs:1,timeoutMs:1000});
  assert.equal(value,1);
  assert.equal(attempts,2);
  await assert.rejects(waitForAutonomousBrowser((_input,work)=>work(),{},()=> {
    calls++; throw busy();
  },{retryMs:1,timeoutMs:1000}), {code:'EGO_ACCOUNT_BUSY'});
  assert.equal(calls,2);
});

test('标准版暂停意外只关父项目时持续待核，原单元开关独立关闭后才能结案',async t => {
  const {input,state,controller:c} = setup(t);
  state.projectEnabled = state.promotionEnabled = true;
  state.afterClick = () => {
    // Simulate no effective switch on the unit and a concurrent human pause of the parent.
    state.promotionEnabled = true;
    state.projectEnabled = false;
  };
  const request = {...input,action:'pause',expected:true};
  assert.equal((await c.run(request)).status,'uncertain');
  state.now += 9000;
  const read = {...selected,checkAllowed:()=>true};
  const outstanding = await c.reconcile(read);
  assert.equal(outstanding.action,'readback');
  assert.equal(outstanding.adId,input.adId);
  assert.equal(outstanding.status,'uncertain');
  const another = {...read,anchorId:'other-anchor',roomBrowser:{...selected.roomBrowser,anchorId:'other-anchor'}};
  const hidden = await c.reconcile(another);
  assert.deepEqual(Object.keys(hidden).sort(),['action','note','status']);
  assert.equal(hidden.status,'uncertain');
  state.promotionEnabled = false;
  assert.equal((await c.reconcile(read)).status,'verified');
  assert.equal(await c.reconcile(read),null);
  assert.deepEqual(state.clicked,['promotion']);
});

test('原请求开过父项目且发现兄弟单元开启时，目标已分层开启仍保留待核',async t => {
  const {input,state,controller:c} = setup(t);
  state.afterClick = ({layer}) => { if (layer === 'project') state.siblingsOff = false; };
  assert.equal((await c.run(input)).status,'uncertain');
  state.now += 9000;
  assert.equal((await c.reconcile(input)).status,'uncertain');
  state.siblingsOff = true;
  assert.equal((await c.reconcile(input)).status,'verified');
  assert.deepEqual(state.clicked,['promotion','project']);
});

test('父已关而单元仍开时，明确暂停只关单元，不以有效状态假定单元已关',async t => {
  const {input,state,controller:c} = setup(t);
  state.promotionEnabled = true;
  assert.equal((await c.run({...input,action:'pause',expected:false})).status,'verified');
  assert.deepEqual(state.clicked,['promotion']);
  assert.equal(state.promotionEnabled,false);
});
