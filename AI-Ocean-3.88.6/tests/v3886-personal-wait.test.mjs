import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {managedWorkspace} from './v384-managed-workspace.mjs';

async function session(t, company) {
  const {createPersonal} = await import(`../${company}/src/${company}/personal.mjs`);
  const {requestAnalysis, markAnalysisError} = await import(`../${company}/src/${company}/client-analysis.mjs`);
  const {createChatGPT} = await import(`../${company}/src/dashboard/chatgpt.mjs`);
  const {now, view, collect} = await managedWorkspace(t, company, {initial: {issue: 'marketingOwner'}});
  const {roomId, accountIds} = view().rooms[0];
  const directory = await mkdtemp(join(tmpdir(), 'personal-wait-'));
  const chat = createChatGPT({directory, now});
  const db = new DatabaseSync(':memory:');
  const submissions = [];
  const personal = createPersonal({db, now, lifetime: t.signal, scope: '3'.repeat(64), readState: view,
    async submitAnalysis(input, signal, evidence) {
      submissions.push({at: now(), input});
      try { return await requestAnalysis(chat, input.model, evidence, signal, null, view); }
      catch (error) { throw markAnalysisError(error, error); }
    }});
  t.after(async () => {
    await personal.close();
    chat.close();
    db.close();
    await rm(directory, {recursive: true, force: true});
  });
  const start = {action: 'start', roomId, accountIds, durationMinutes: 10, model: 'offline', goal: '核对本场消耗'};
  const dispatch = body => personal.dispatch({roomId, ...body}, t.signal);
  return {view, now, collect, personal, submissions, start, dispatch};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 定时分析只等待本场广告明细，恢复后按原节拍复核，模型授权无效不重试', {timeout: 10000}, async t => {
    const {view, now, collect, personal, submissions, start, dispatch} = await session(t, company);
    const {roomId, accountIds} = start;
    const {anchorId, awemeId, startedAt} = view().rooms[0];
    const expiresAt = now() + 600_000;
    const started = await dispatch(start);
    assert.partialDeepStrictEqual(started.monitor, {state: 'running', waiting: true, nextAt: now() + 120_000, expiresAt});
    assert.deepEqual(personal.activeRooms(), [{roomId, accountIds, expiresAt, waiting: true}]);
    assert.deepEqual(personal.roomSelection(roomId), {anchorId, awemeId, startedAt, accountIds});
    await assert.rejects(dispatch(start), {status: 409});
    collect(120_000, {issue: 'materialsLimit'});
    await delay(650);
    const pending = await dispatch({action: 'get'});
    assert.partialDeepStrictEqual(pending.monitor, {state: 'running', waiting: true, nextAt: now() + 120_000, expiresAt});
    assert.deepEqual(pending.records, []);
    collect(239_999);
    await delay(650);
    assert.deepEqual(submissions, []);
    collect(240_000);
    while (!submissions.length) await delay(25, null, {signal: t.signal});
    const denied = await dispatch({action: 'get'});
    assert.partialDeepStrictEqual(denied.monitor, {state: 'error', needsConfirmation: true, nextAt: null, expiresAt});
    assert.match(denied.monitor.message, /ChatGPT.*授权/u);
    assert.deepEqual(personal.activeRooms(), []);
    collect(360_000);
    await delay(650);
    assert.equal(submissions.length, 1);
    assert.partialDeepStrictEqual(submissions[0], {at: expiresAt - 360_000,
      input: {roomId, accountIds, model: start.model, goal: start.goal}});
  });

  test(company + ' 分析等待期间撤权、换场、下播、主动停止和到期均作废原授权', {timeout: 10000}, async t => {
    const {view, collect, personal, submissions, start, dispatch} = await session(t, company);
    const {roomId} = start;
    for (const action of ['撤权', '换场', '下播', '停止', '到期']) {
      const {monitor} = await dispatch({...start, durationMinutes: 1});
      assert.equal(monitor.waiting, true);
      const selection = personal.roomSelection(roomId);
      const state = view();
      if (action === '撤权') personal.observe()(null, {status: 401});
      if (action === '换场') state.rooms[0].startedAt++;
      if (action === '下播') state.rooms[0].status = 'END';
      if (action === '停止') await dispatch({action: 'stop'});
      if (action === '到期') collect(60_000);
      assert.deepEqual(personal.activeRooms(state), [], action);
      const result = await dispatch({action: 'get'});
      const expired = ['撤权', '换场', '到期'].includes(action);
      assert.equal(result.monitor.needsConfirmation, expired ? true : undefined, action);
      assert.equal(result.monitor.nextAt, null, action);
      assert.equal(result.monitor.waiting, undefined, action);
      assert.deepEqual(personal.activeRooms(view()), [], action);
      assert.deepEqual(personal.roomSelection(roomId), expired ? selection : null, action);
    }
    collect(120_000);
    await delay(650);
    assert.deepEqual(submissions, []);
  });
}
