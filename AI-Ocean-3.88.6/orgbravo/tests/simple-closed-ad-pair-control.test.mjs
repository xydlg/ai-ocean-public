import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdPairControl} from '../src/simple/closed-ad-pair-control.mjs';

const scope = {company:'orgbravo', accountId:'90000000000000001', edition:'marketing',
  projectId:'90000000000000002', promotionId:'90000000000000003'};
const operation = {...scope, anchorId:'anchor', sessionId:'live-1', frozenSessionId:'live-1',
  requestId:'created-1', purpose:'production', verifiedAt:100};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'closed-pair-'));
  const calls = [], snapshot = {...scope, projectBudgetFen:500, projectEnabled:false, promotionEnabled:false,
    childIds:[scope.promotionId], childrenComplete:true, observedAt:1000};
  let granted = true;
  const browser = {readPair:async () => structuredClone(snapshot), async setPairLayerEnabled(input) {
    assert.equal(await input.checkAllowed(), true);
    if (!await input.beforeClick(structuredClone(snapshot))) return {status:'skipped'};
    calls.push(input.layer);
    snapshot[input.layer + 'Enabled'] = input.enabled;
    return {status:'verified'};
  }};
  const open = () => createClosedAdPairControl({directory, clock:() => 1000, browser});
  let control = open();
  let second;
  t.after(async () => { await Promise.all([control.close(), second?.close()]); rmSync(directory,{recursive:true,force:true}); });
  return {browser,calls,snapshot, inspect:() => control.inspect({operation,checkAllowed:async () => granted}), revoke:() => {granted = false;},
    async restart() { await control.close(); control = open(); },
    openSecond:() => second ??= open(),
    run:(more = {}, connection = control) => connection.run({operation,action:'enable',budgetFen:500,remainingFen:600,
      decisionKey:'first',checkAllowed:async () => granted,shadow:false,...more})};
}

test('本场两个新 ID 按两层独立回读启停，同一决定重放不再点击', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).status,'verified');
  assert.deepEqual(f.calls,['promotion','project']);
  await f.restart();
  assert.equal((await f.run()).status,'verified');
  assert.equal((await f.run({decisionKey:'pause',action:'pause',remainingFen:0})).status,'verified');
  assert.deepEqual(f.calls,['promotion','project','project','promotion']);
  assert.equal((await f.run({decisionKey:'pause',action:'enable'})).status,'skipped');
});

test('测试、跨场、混入他人单元、过期、预算及影子条件均不会派发', async t => {
  const f = fixture(t);
  for (const options of [{operation:{...operation,purpose:'test'}},{operation:{...operation,frozenSessionId:'next'}},
    {remainingFen:499},{budgetFen:600},{checkAllowed:async () => false}]) {
    assert.equal((await f.run(options)).status,'skipped');
  }
  assert.equal((await f.run({shadow:undefined})).status,'shadow');
  f.snapshot.childIds.push('500');
  assert.equal((await f.run()).status,'skipped');
  f.snapshot.childIds.pop();
  f.snapshot.observedAt = -150_000;
  assert.equal((await f.run()).status,'skipped');
  assert.deepEqual(f.calls,[]);
});

test('最后许可发出后响应丢失且状态未证实时，重启和新决定都不再派发',async t => {
  const f=fixture(t);
  f.browser.setPairLayerEnabled=async input=>{
    if (await input.beforeClick(structuredClone(f.snapshot))) f.calls.push(input.layer);
    throw new Error('回执遗失');
  };
  assert.equal((await f.run()).status,'uncertain');
  await f.restart();
  assert.equal((await f.run()).status,'uncertain');
  assert.equal((await f.run({decisionKey:'new'})).status,'uncertain');
  assert.deepEqual(f.calls,['promotion']);
});

test('另一连接回读期间发出首层许可时，旧读数不能结案或再发许可', async t => {
  const f = fixture(t);
  const second = f.openSecond();
  const firstWaiting = Promise.withResolvers(), issue = Promise.withResolvers(), issued = Promise.withResolvers();
  const readWaiting = Promise.withResolvers(), releaseRead = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  let firstLayer = true;
  f.browser.setPairLayerEnabled = async input => {
    const original = firstLayer;
    firstLayer = false;
    if (original) {
      firstWaiting.resolve();
      await issue.promise;
    }
    if (await input.beforeClick(structuredClone(f.snapshot))) f.calls.push(input.layer);
    if (original) {
      issued.resolve();
      await releaseFirst.promise;
    }
    return {status: 'uncertain'};
  };
  const first = f.run();
  await firstWaiting.promise;
  const readPair = f.browser.readPair;
  f.browser.readPair = async () => {
    f.browser.readPair = readPair;
    const old = await readPair();
    readWaiting.resolve();
    await releaseRead.promise;
    return old;
  };
  const other = f.run({decisionKey: 'another'}, second);
  try {
    await readWaiting.promise;
    issue.resolve();
    await issued.promise;
    releaseRead.resolve();
    assert.equal((await other).status, 'uncertain');
  } finally {
    releaseFirst.resolve();
  }
  assert.equal((await first).status, 'uncertain');
  assert.equal((await f.run()).status, 'uncertain');
  assert.deepEqual(f.calls, ['promotion']);
});

test('未发出点击许可且读到两层已达目标时，记录现值而非本次执行成功', async t => {
  const f = fixture(t);
  f.browser.setPairLayerEnabled = async () => {
    f.snapshot.projectEnabled = f.snapshot.promotionEnabled = true;
    return {status: 'skipped'};
  };
  assert.equal((await f.run()).status, 'unchanged');
  assert.equal((await f.run()).status, 'unchanged');
  assert.deepEqual(f.calls, []);
});

test('中断后独立读到子开父关，只有下一笔明确授权才能完成第二层',async t=>{
  const f=fixture(t);
  const set=f.browser.setPairLayerEnabled;
  f.browser.setPairLayerEnabled=async input=>input.layer==='project' ? {status:'skipped'} : set(input);
  assert.equal((await f.run()).status,'uncertain');
  await f.restart();
  assert.deepEqual((await f.inspect()).partialReceipt,{decisionKey:'first',action:'enable',secondLayerSent:false});
  assert.equal((await f.run()).status,'partial');
  assert.deepEqual(f.calls,['promotion']);
  f.browser.setPairLayerEnabled=set;
  assert.equal((await f.run({decisionKey:'unconfirmed'})).status,'skipped');
  const verified = await f.inspect();
  assert.equal((await f.run({decisionKey:'second',expectedSwitches:{projectEnabled:false,promotionEnabled:true},
    partialReceipt:verified.partialReceipt})).status,'verified');
  assert.deepEqual(f.calls,['promotion','project']);
});

test('点击前户权限被撤回或父子开关遭外部更改，最后一次许可拒绝',async t=>{
  const f=fixture(t);
  f.browser.setPairLayerEnabled=async input=>{
    assert.equal(await input.beforeClick({...f.snapshot,projectEnabled:true}),false);
    f.revoke();
    assert.equal(await input.beforeClick(f.snapshot),false);
    return {status:'skipped'};
  };
  assert.equal((await f.run()).status,'skipped');
  assert.deepEqual(f.calls,[]);
});

test('未签发任何许可时，保留专用浏览器的只读权限原因', async t => {
  const f = fixture(t);
  f.browser.setPairLayerEnabled = async () => ({status:'skipped',note:'该户仅配置只读登录'});
  assert.deepEqual(await f.run(),{status:'skipped',note:'该户仅配置只读登录'});
  assert.deepEqual(f.calls,[]);
});
