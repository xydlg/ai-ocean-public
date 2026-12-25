import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync, constants} from 'node:sqlite';
import test from 'node:test';
import {createCenter, updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {createCenterStore, flags, freshMs} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createOcean} from '../orgalpha/src/orgalpha/ocean.mjs';
import {createCoreRead} from '../orgalpha/src/orgalpha/ocean-transport.mjs';
import {beijingDay} from '../orgalpha/src/simple/today-live-rooms-time.mjs';

const ids = ['388501', '388502'], awemeId = 'anchor_3885';
const start = Date.parse('2026-12-23T23:57:00+08:00');
const room = {roomId: '388503', anchorId: '388504', awemeId, startedAt: start - 60_000};
const timeline = 'orgalpha:timeline';

async function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ocean-window-'));
  const file = join(dir, 'center.sqlite');
  const db = new DatabaseSync(file);
  const store = createCenterStore(db);
  let at = start;
  store.directory(ids.map(accountId => ({accountId, name: accountId})), at - 1000);
  function collect(ms, {multiple, closed, missing, materialAge} = {}) {
    at = start + ms;
    const day = beijingDay(at);
    store.atomic(() => {
      for (const row of store.accounts()) {
        const hosts = [{awemeId}];
        if (multiple && row.accountId === ids[1]) hosts.push({awemeId: 'other_3885'});
        const spendFen = 1000 + ms, paid = 2 + ms;
        updateAccount(store, row, 'awemes', hosts, at, day);
        updateAccount(store, row, 'rooms', [{...room, reportedSpendFen: spendFen,
          status: closed ? 'END' : 'LIVING', endedAt: closed ? at : null}], at, day, false);
        updateAccount(store, row, 'cost', spendFen, at, day);
        row.liveAwemes = new Set([awemeId]);
        const project = {id: '388505', projectId: '388505', awemeId, spendFen, paid, shows: 100, clicks: 10, enabled: true};
        updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [],
          partial: !!missing, issues: missing ? ['materialsMarketing'] : [], settingsAt: at,
          materialsAt: missing ? null : at - (materialAge ?? 0)}, at, day);
        store.save(row, flags.cost | flags.rooms | flags.detail | flags.awemes);
      }
    });
  }
  collect(0);
  const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
  const center = createCenter({db, ocean, now: () => at, adScope: 'account'});
  t.after(async () => {
    await center.close();
    db.close();
    rmSync(dir, {recursive: true, force: true});
    assert.ok(Object.values(ocean.readStats().paths).every(item => item.requests === 0));
  });
  await center.tick();
  const snapshot = () => center.snapshot(timeline, ids, 'summary', {sampleAds: true});
  const sample = () => snapshot().rooms[0].orderAnalysis;
  const window = () => JSON.parse(db.prepare('SELECT data FROM dd_ad_window WHERE roomId=?').get(room.roomId).data);
  return {center, db, file, collect, sample, snapshot, window, advance: delta => { at += delta; }};
}

function checkDetailRead(db, expected, sample) {
  let read = false;
  db.setAuthorizer((code, table, field) => {
    if (code === constants.SQLITE_READ && table === 'td_center_detail' && field === 'detail') read = true;
    return constants.SQLITE_OK;
  });
  try {
    const value = sample();
    assert.equal(read, expected);
    return value;
  } finally {
    db.setAuthorizer(null);
  }
}

test('企业甲同房末户多号时整场免读明细，仍中断窗口，恢复后重建基线，下播按原时段结算', async t => {
  const {db, sample, collect, window} = await open(t);
  assert.equal(checkDetailRead(db, true, sample).scope, 'none');
  collect(10_000);
  assert.partialDeepStrictEqual(sample(), {scope: 'window', from: start, through: start + 10_000, count: 20_000});
  collect(20_000, {multiple: true});
  assert.equal(checkDetailRead(db, false, sample).scope, 'none');
  assert.partialDeepStrictEqual(window(), {opening: null, closing: null, blockedAt: start + 20_000});
  collect(30_000);
  assert.equal(sample().scope, 'none');
  collect(40_000, {missing: true});
  const recovered = sample();
  assert.partialDeepStrictEqual(recovered, {scope: 'window', from: start + 30_000, through: start + 40_000, count: 20_000});
  collect(50_000, {closed: true, multiple: true});
  assert.deepEqual(checkDetailRead(db, false, sample), recovered);
});

test('企业甲连续采样复用明细，普通回包独立，另一连接或事务内同时间改写须重新核验', async t => {
  const {db, file, center, sample, collect, snapshot, window} = await open(t);
  sample();
  collect(10_000);
  const expected = checkDetailRead(db, true, snapshot);
  assert.equal(expected.rooms[0].orderAnalysis.scope, 'window');
  assert.ok(expected.accounts.every(row => row.detail === null && row.detailOmitted));
  const full = () => center.snapshot('viewer', ids, ids[0]).accounts[0].detail;
  full().standard[0].paid = 0;
  assert.equal(full().standard[0].paid, 10_002);
  assert.deepEqual(checkDetailRead(db, false, snapshot), expected);
  const change = "UPDATE td_center_detail SET detail=json_set(detail,'$.standard[0].paid',42) WHERE accountId=?";
  db.exec('BEGIN');
  db.prepare(change).run(ids[1]);
  assert.equal(sample().scope, 'none');
  db.exec('ROLLBACK');
  assert.deepEqual(snapshot(), expected);
  using other = new DatabaseSync(file);
  other.prepare(change).run(ids[1]);
  assert.equal(checkDetailRead(db, true, sample).scope, 'none');
  assert.equal(window().blockedAt, start + 10_000);
});

test('企业甲仅复用广告明细，素材到期和北京零点继续按原时刻失效', async t => {
  const {db, collect, sample, advance, window} = await open(t);
  sample();
  collect(10_000, {materialAge: freshMs - 1});
  assert.equal(sample().scope, 'window');
  advance(1);
  assert.equal(checkDetailRead(db, false, sample).scope, 'none');
  assert.equal(window().blockedAt, start + 10_001);
  collect(150_000);
  assert.equal(sample().scope, 'none');
  collect(160_000);
  assert.equal(sample().scope, 'window');
  collect(180_000);
  assert.equal(sample().scope, 'none');
  collect(190_000);
  assert.partialDeepStrictEqual(sample(), {scope: 'window', from: start + 180_000, through: start + 190_000});
});
