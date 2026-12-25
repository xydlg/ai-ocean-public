import assert from 'node:assert/strict';
import test from 'node:test';
import { runRounds } from '../scripts/round.mjs';

const accountIds = ['101', '202'];
const config = { sessionId: 'test', active: true, anchor: '测试', accountIds, timeZone: 'Asia/Taipei' };

function harness({ readError, failingAccount = '202', finishError, recordError } = {}) {
  const events = [];
  const reads = [];
  const returned = [];
  const packets = [];
  let readers = 0;
  const options = {
    sessionId: config.sessionId,
    emit: event => events.push(event),
    state: async (command, id, packet) => {
      assert.equal(id, config.sessionId);
      if (command === 'get') return config;
      assert.equal(command, 'record');
      if (recordError) throw recordError;
      packets.push(packet);
      return { decisionReady: false };
    },
    makeReader: () => {
      readers++;
      let id;
      return {
        async readRound(request) {
          assert.equal(request.timeZone, 'Asia/Taipei');
          assert.equal(request.anchor, config.anchor);
          if (id) assert.equal(request.accountId, id);
          id = request.accountId;
          reads.push(id);
          if (id === failingAccount && readError) throw readError;
          return { accountId: id, day: '2025-06-25', updated: '06-25 14:44更新', projects: [],
            workspace: { spaceId: Number(id) } };
        },
        async finish() {
          returned.push(id);
          if (id === '101' && finishError) throw finishError;
        },
      };
    },
  };
  return { options, reads, returned, packets, events, readers: () => readers };
}

test('one read records all selected accounts and returns both spaces', async () => {
  const fixture = harness();
  assert.equal(await runRounds(fixture.options), 0);
  assert.deepEqual(fixture.reads, accountIds);
  assert.deepEqual(fixture.returned, accountIds);
  const packet = fixture.packets[0];
  assert.deepEqual(packet.reports.map(r => r.accountId), accountIds);
  assert.ok(packet.reports.every(r => Number.isFinite(Date.parse(r.capturedAt))));
  assert.deepEqual(fixture.events.map(e => e.type), ['round', 'finished']);
});

test('interactive next reuses each account reader, finish stops without another capture', async () => {
  const fixture = harness();
  const commands = (async function* () {
    assert.deepEqual(fixture.returned, []);
    yield 'next';
    assert.deepEqual(fixture.returned, []);
    yield 'finish';
    throw new Error('finish did not stop');
  })();
  assert.equal(await runRounds({ ...fixture.options, commands }), 0);
  assert.equal(fixture.readers(), 2);
  assert.deepEqual(fixture.reads, [...accountIds, ...accountIds]);
  assert.deepEqual(fixture.returned, accountIds);
  assert.notEqual(fixture.packets[0].roundId, fixture.packets[1].roundId);
});

test('an account login challenge records partial numbers and stops for a handback', async () => {
  const readError = Object.assign(new Error('login'), { code: 'EGO_LOGIN_REQUIRED', spaceId: 17 });
  const fixture = harness({ readError });
  const commands = (async function* () { throw new Error('retried before handback'); })();
  assert.equal(await runRounds({ ...fixture.options, commands }), 2);
  assert.deepEqual(fixture.returned, ['101']);
  assert.deepEqual(fixture.packets[0].reports.map(r => r.accountId), ['101']);
  assert.deepEqual(fixture.packets[0].errors, [{ accountId: '202', code: 'EGO_LOGIN_REQUIRED', error: 'login', spaceId: 17 }]);
});

test('a manual handoff on the first account does not open another account over the login screen', async () => {
  const readError = Object.assign(new Error('login'), { code: 'EGO_LOGIN_REQUIRED' });
  const fixture = harness({ readError, failingAccount: '101' });
  assert.equal(await runRounds(fixture.options), 2);
  assert.deepEqual(fixture.reads, ['101']);
  assert.deepEqual(fixture.packets[0].reports, []);
  assert.deepEqual(fixture.packets[0].errors.map(e => e.code), ['EGO_LOGIN_REQUIRED', 'NOT_READ']);
});

test('a refused space cleanup preserves the collected result and returns the other space', async () => {
  const finishError = Object.assign(new Error('extra tab'), { code: 'EGO_PAGE_AMBIGUOUS', spaceId: 5 });
  const fixture = harness({ finishError });
  assert.equal(await runRounds(fixture.options), 2);
  assert.equal(fixture.events[0].snapshots.length, 2);
  assert.deepEqual(fixture.events.at(-1).returned, ['202']);
  assert.equal(fixture.events.at(-1).errors[0].spaceId, 5);
});

test('a storage failure emits the original replayable packet then releases the spaces', async () => {
  const fixture = harness({ recordError: new Error('storage unavailable') });
  await assert.rejects(runRounds(fixture.options), /storage unavailable/u);
  assert.equal(fixture.events[0].type, 'unrecorded');
  assert.deepEqual(fixture.events[0].packet.reports.map(r => r.accountId), accountIds);
  assert.ok(fixture.events[0].packet.roundId);
  assert.deepEqual(fixture.returned, accountIds);
});

test('rejects restoring a space for an account outside the selected session', async () => {
  const fixture = harness();
  await assert.rejects(runRounds({ ...fixture.options, binding: { accountId: '303', spaceId: 18 } }), /所选户号/u);
  assert.equal(fixture.readers(), 0);
});
