import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {compareTodayRoomObservations} from '../scripts/compare-today-live-rooms.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';

const company = 'orgalpha', date = '2026-12-09', base = Date.parse(date + 'T11:00:00+08:00');
const scope = {company, accountId: '11'};
const room = (roomId, state = 'LIVING') => ({roomId, state, accounts:[scope]});
const record = samples => ({company, date, accountIds:[scope.accountId],
  samples:samples.map(([offset, rooms]) => ({at:base + offset, rooms}))});

test('独立观测在同企同日同一授权范围对账，区分领先、漏项和状态差异', () => {
  const first = room('101'), second = room('102'), onlyReference = room('103'), onlyView = room('104');
  const reference = record([[0, [first]], [100, [second]], [300, [room('102','END'), onlyReference]]]);
  const candidate = record([[0, [first]], [60, [second]], [300, [second, onlyView]]]);
  const comparison = compareTodayRoomObservations(reference,candidate);
  assert.deepEqual(comparison.referenceOnly, ['103']);
  assert.deepEqual(comparison.candidateOnly, ['104']);
  assert.deepEqual(comparison.latestDifferences, [{roomId:'102',differences:['state']}]);
  assert.equal(comparison.firstRoomDifferenceMs.p95, -40);
  assert.equal(comparison.firstRoomDifferenceMs.samples, 1);
  assert.throws(() => compareTodayRoomObservations(reference,{...candidate,accountIds:['12']}), /对照范围/);
});

test('采样 CLI 从回环夹具读取清单，保存私有文件，再运行对照', async t => {
  const today = beijingDay(Date.now());
  const view = {company, date: today, scope: 'authorized', authorizationGeneration:'test',
    coverage:{total:1, ready:1, pending:0, failed:0}, rooms:[room('101')]};
  const state = {directory:{loading:false, errors:{}, todayRoomGenerations:{[company]:'test'}}, accounts:[scope]};
  const dir = await mkdtemp(join(tmpdir(),'today-room-comparison-'));
  const server = createServer((req,res) => {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/state?') ? state : view));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive:true, force:true});
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const command = (...args) => promisify(execFile)(process.execPath, ['scripts/compare-today-live-rooms.mjs', ...args]);
  const file = join(dir,'readings.json');
  await command('--record', company, String(server.address().port), '1', file);
  const series = JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(series.samples[0].rooms, view.rooms);
  assert.equal((await stat(file)).mode & 0o077, 0);
  const {stdout} = await command(file, file);
  assert.deepEqual(JSON.parse(stdout).referenceOnly, []);
});
