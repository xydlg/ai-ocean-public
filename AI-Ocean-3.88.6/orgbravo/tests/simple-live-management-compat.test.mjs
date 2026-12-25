import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {evidenceLifetimeMs} from '../src/dashboard/analysis-evidence.mjs';
import {createCenterWorkspace} from '../src/simple/center-workspace.mjs';

const first = {company: 'orgbravo', accountId: '1876543210123456789'};
const second = {company: 'orgalpha', accountId: '1876543210123456790'};
const identity = {handle: '主播-01', anchorId: '7451234567890123456'};
const roomId = '7654321234567890123';
const clockStart = Date.parse('2026-12-09T23:58:00+08:00');
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const managed = row => ({id: row.id, revision: row.revision,
  mode: 'managed', sessionId: row.activeSession.id, modeVersion: row.ai.version});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'official-live-management-'));
  let bridge, workspace, now = clockStart;
  t.after(async () => {
    try { await workspace?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  workspace = createCenterWorkspace({directory, clock: () => now,
    sources: {
      listAccounts: async () => ({accounts: [first, second]}),
      checkAccess: async () => true,
      captureApi: async () => { assert.fail('已绑定户的日报来自远端'); },
      captureBrowser: async ({company, accountId}) => ({company, accountId, source: 'oceanengine-browser',
        statDate: calendar.format(now), sampledAt: now, completedAt: now, browserEditions: {}}),
    },
    ai: {status: async () => ({connected: true, sharing: true}), cachedModels: () => ['fixture'],
      analyze: async () => ({summary: '夹具', decisions: []})},
    controlFactory: () => ({release: async () => {}, close() {}}),
    preferences: {read: () => ({})}, selection: {read: () => null}, goals: {get: () => null},
    bridgeFactory: hooks => {
      bridge = hooks;
      return {setAccounts() {}, roomAvailability: () => true, state: () => ({mode: 'remote'}), close() {}};
    },
  });
  await workspace.start();
  return {
    command: workspace.command,
    get: id => workspace.detail(id).anchor,
    async add(name, account, platformAnchorId) {
      await workspace.command('anchor', {name, accounts: [account], platformAnchorId});
      return (await workspace.state()).anchors.find(row => row.name === name).id;
    },
    advance(ms = 1000) { now += ms; return now; },
    living(account, startedAt, id = roomId) {
      bridge.onLiveRooms(account, {version: 1, ...account, status: 'ok', observedAt: now,
        identities: [identity], rooms: [{...identity, roomId: id, state: 'LIVING', startedAt, endedAt: null}]});
    },
  };
}

test('两个官方别名在确权前保存，首个绑定户回执证实冲突时两方均保持待核', async t => {
  const f = await fixture(t);
  const byHandle = await f.add('按抖音号', first, 'aweme:' + identity.handle);
  const byId = await f.add('按数字 ID', second, 'ocean-anchor:' + identity.anchorId);
  f.living(second, f.advance());
  for (const id of [byHandle, byId]) {
    const row = f.get(id);
    assert.equal(row.activeSession, null);
    assert.equal(row.liveRoomMonitor.state, 'unknown');
    assert.match(row.liveRoomMonitor.reason, /同一官方直播身份对应多位主播/u);
  }
});

test('省略策略的旧托管随官方回执到期失效，人工下播后复报旧房间仍按新场重新授权', async t => {
  const f = await fixture(t);
  const id = await f.add('旧客户端托管', first, 'aweme:' + identity.handle);
  const startedAt = f.advance();
  f.living(first, startedAt);
  const active = f.get(id).activeSession;
  await f.command('mode', managed(f.get(id)));
  assert.equal(f.get(id).ai.mode, 'managed');
  const beforeExpiry = managed(f.get(id));

  f.advance(evidenceLifetimeMs + 1);
  let row = f.get(id);
  assert.equal(row.liveRoomMonitor.state, 'unknown');
  assert.equal(row.activeSession.id, active.id);
  assert.equal(row.ai.mode, 'off');
  await assert.rejects(f.command('mode', managed(row)), {status: 409});

  f.living(first, startedAt);
  row = f.get(id);
  assert.equal(row.ai.mode, 'off');
  await assert.rejects(f.command('mode', beforeExpiry), {status: 409});
  await f.command('mode', managed(row));
  const previous = managed(f.get(id));
  const manualEnd = f.advance();
  await f.command('end', {id, revision: previous.revision, sessionId: previous.sessionId});
  f.advance();
  f.living(first, startedAt);
  assert.equal(f.get(id).activeSession, null);
  assert.equal(f.get(id).history[0].endedAt, manualEnd);

  const nextRoom = '7654321234567890124';
  f.living(first, f.advance(), nextRoom);
  row = f.get(id);
  assert.equal(row.activeSession.platformSessionId, nextRoom);
  assert.equal(row.ai.mode, 'off');
  await assert.rejects(f.command('mode', previous), {status: 409});
});
