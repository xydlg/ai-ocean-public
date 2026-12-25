import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runRounds } from '../scripts/round.mjs';

test('the real session CLI and round collector include spend from a zero-order account', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'ego-session-test-'));
  const originalDirectory = process.env.CODEX_HOME;
  process.env.CODEX_HOME = temporary;
  try {
    const now = new Date();
    const timeZone = now.getUTCHours() < 6 ? 'Etc/GMT-12' : 'UTC';
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const clock = new Intl.DateTimeFormat('sv-SE', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    // Both reports belong to the same local day and precede the real time at which the collector records them.
    const platformMinutes = [11, 1].map(minutes => new Date(now.getTime() - minutes * 60_000));
    const session = fileURLToPath(new URL('../scripts/session.py', import.meta.url));
    const config = JSON.parse(execFileSync('python3', [session, 'start', '--anchor', '离线主播',
      '--accounts', '101，202', '--time-zone', timeZone, '--first-order-yuan', '1000']));
    const events = [];
    const makeReader = () => {
      let index = 0;
      return {
        async readRound({ accountId }) {
          const minute = platformMinutes[index];
          const [spend, pay] = accountId === '101' ? [[150, 1], [450, 1]][index] : [[900, 3], [1400, 7]][index];
          index++;
          const day = date.format(minute);
          return { accountId, day, updated: day.slice(5) + ' ' + clock.format(minute) + '更新',
            projects: [{ id: '93', name: '离线计划', spend, pay, switchOn: true, impr: 1000, clicks: 80, materials: [] }] };
        },
        async finish() {},
      };
    };
    assert.equal(await runRounds({ sessionId: config.sessionId, commands: ['next', 'finish'], makeReader,
      emit: event => events.push(event) }), 0);
    const [baseline, sample] = events.filter(e => e.type === 'round');
    assert.equal(baseline.summary.totals.orders, null);
    assert.equal(baseline.summary.dayTotals.orders, 4);
    assert.equal(sample.summary.totals.orders, 4);
    assert.equal(sample.summary.totals.spendYuan, 800);
    assert.equal(sample.summary.totals.costPerOrderYuan, 200);
    assert.equal(sample.summary.accounts[0].totals.costPerOrderYuan, null);
    assert.equal(sample.summary.recent.spendPerMinute, 80);
    const latest = JSON.parse(execFileSync('python3', [session, 'latest', '--session', config.sessionId]));
    assert.deepEqual(latest.totals, sample.summary.totals);
  } finally {
    if (originalDirectory === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalDirectory;
    await rm(temporary, { recursive: true, force: true });
  }
});
