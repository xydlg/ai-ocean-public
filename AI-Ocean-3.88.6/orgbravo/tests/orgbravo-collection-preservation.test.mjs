import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {createCenterSelection} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const a = '9200000000000000011', b = '9200000000000000012', c = '9200000000000000013';
const shared = {awemeId: '001', enabled: true, accountIds: [a, b]};
const other = {awemeId: '002', enabled: true, accountIds: [a]};
const paused = {awemeId: '003', enabled: false, accountIds: [b, c]};
const original = {version: 4, entries: [shared, other, paused]};
const at = Date.parse('2026-12-15T09:00:00+08:00');

function records(db) {
  return {
    entries: db.prepare('SELECT * FROM td_selection ORDER BY awemeId').all(),
    stamps: db.prepare('SELECT * FROM td_selection_account ORDER BY accountId').all(),
    audit: db.prepare('SELECT * FROM td_selection_audit ORDER BY version').all(),
  };
}

function writeLegacy(file) {
  using db = new DatabaseSync(file);
  db.exec(`CREATE TABLE td_selection (
    awemeId TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), accountIds TEXT NOT NULL
  ) STRICT;
  CREATE TABLE td_selection_account (accountId TEXT PRIMARY KEY, changedAt INTEGER NOT NULL) STRICT;
  CREATE TABLE td_selection_audit (
    version INTEGER PRIMARY KEY, at INTEGER NOT NULL, actorId TEXT NOT NULL, awemeId TEXT NOT NULL,
    previous TEXT, current TEXT
  ) STRICT;`);
  const save = db.prepare('INSERT INTO td_selection VALUES(?,?,?)');
  for (const row of original.entries) save.run(row.awemeId, Number(row.enabled), JSON.stringify(row.accountIds));
  const before = {...paused, enabled: true};
  const audit = db.prepare('INSERT INTO td_selection_audit VALUES(?,?,?,?,?,?)');
  for (const [i, row] of [shared, other, before, paused].entries()) {
    audit.run(i + 1, at - 4 + i, 'legacy', row.awemeId, row === paused ? JSON.stringify(before) : null, JSON.stringify(row));
  }
  db.prepare('INSERT INTO td_selection_account VALUES(?,?),(?,?),(?,?)').run(a, at - 3, b, at - 1, c, at - 1);
  return records(db);
}

function open(db) {
  const store = createCenterStore(db);
  const selection = createSelection({db, now: () => at});
  const scope = createCenterSelection(selection, retainLimit);
  function refresh(links) {
    store.directory(Object.keys(links).map(accountId => ({accountId, name: null})), at);
    for (const row of store.accounts()) {
      const rows = links[row.accountId].map(awemeId => ({awemeId}));
      updateAccount(store, row, 'awemes', rows, at, beijingDay(at), true);
      store.save(row, 0);
    }
  }
  function dispatch(request) {
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
    return selection.dispatch({deviceId: 'admin', request, summary: {accounts, rooms: []},
      authorize: () => store.verifiedAt() === at});
  }
  const active = () => scope.accounts(store.snapshotAccounts(), at)
    .map(row => [row.accountId, [...row.selectedAwemes].sort()]);
  return {refresh, dispatch, active};
}

test('旧库升级后目录缺户、缺号或清空均保留原设置与历史，重启补齐目录后恢复原采集范围', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'td-selection-upgrade-'));
  const file = join(root.path, 'orgbravo-v2.sqlite');
  const old = writeLegacy(file);
  const full = {[a]: ['001', '002'], [b]: ['001', '003'], [c]: ['001', '003']};
  const enabled = [[a, ['001', '002']], [b, ['001']], [c, []]];
  {
    using db = new DatabaseSync(file);
    const {refresh, dispatch, active} = open(db);
    refresh(full);
    assert.deepEqual(active(), enabled);
    refresh({[a]: ['002'], [c]: ['003']});
    assert.deepEqual(active(), [[a, ['002']], [c, []]]);
    assert.deepEqual(dispatch({action: 'list'}), original);
    refresh({});
    assert.deepEqual(active(), []);
    assert.deepEqual(records(db), old);
  }
  using db = new DatabaseSync(file);
  const {refresh, dispatch, active} = open(db);
  refresh(full);
  assert.deepEqual(active(), enabled);
  assert.deepEqual(dispatch({action: 'list'}), original);
  assert.deepEqual(records(db), old);
});

test('旧库目录缺户时只停用另一个号，重启后保留未改动的关联、时间戳和审计', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'td-selection-edit-'));
  const file = join(root.path, 'orgbravo-v2.sqlite');
  const old = writeLegacy(file);
  const stopped = {...other, enabled: false};
  const expected = {version: 5, entries: [shared, stopped, paused]};
  {
    using db = new DatabaseSync(file);
    const {refresh, dispatch} = open(db);
    refresh({[a]: ['001', '002']});
    assert.deepEqual(dispatch({action: 'save', version: 4, ...stopped}), expected);
    assert.throws(() => dispatch({action: 'save', version: 4, ...shared, accountIds: [a]}), {status: 409});
  }
  using db = new DatabaseSync(file);
  const {dispatch, active} = open(db);
  assert.deepEqual(dispatch({action: 'list'}), expected);
  assert.deepEqual(active(), [[a, ['001']]]);
  const {audit, stamps} = records(db);
  assert.deepEqual(stamps.slice(1), old.stamps.slice(1));
  assert.equal(stamps[0].changedAt, at);
  assert.deepEqual(audit.slice(0, -1), old.audit);
  assert.deepEqual(JSON.parse(audit.at(-1).previous), other);
  assert.deepEqual(JSON.parse(audit.at(-1).current), stopped);
});
