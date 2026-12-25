import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createAccountScope} from '../api/scope.mjs';

const publisher = fileURLToPath(new URL('../deploy/scope.py', import.meta.url));
const longId = '10000000000000000001';

function roster(t) {
  const root = mkdtempSync(join(tmpdir(), 'report-scope-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const snapshotPath = join(root, 'accounts.json');
  const orgalpha = join(root, 'orgalpha-accounts.json');
  const orgbravo = join(root, 'orgbravo-accounts.json');
  const exclusions = join(root, 'orgalpha-accounts.exclusions.json');
  const database = join(root, 'reports.sqlite3');
  writeFileSync(orgalpha, JSON.stringify([{id: longId}, {id: '2'}, {id: '4'}]));
  writeFileSync(orgbravo, JSON.stringify([{id: '3'}, {id: '4'}]));
  const db = new DatabaseSync(database);
  try {
    db.exec(`
      CREATE TABLE orgbravo_roster_changes(version INTEGER PRIMARY KEY, effective_from TEXT, account_id TEXT, name TEXT);
      INSERT INTO orgbravo_roster_changes VALUES (1, '2026-06-02', '3', NULL), (2, '2026-06-04', '3', '恢复');
    `);
  } finally {
    db.close();
  }
  function publish(entries) {
    writeFileSync(exclusions, JSON.stringify(entries));
    execFileSync('python3.12', ['-ISB', publisher, '--orgalpha-accounts', orgalpha,
      '--orgbravo-accounts', orgbravo, '--db', database, '--output', snapshotPath], {timeout: 10_000});
    return JSON.parse(readFileSync(snapshotPath, 'utf8'));
  }
  return {snapshotPath, publish};
}

test('企业甲按北京时间生效，已停采账户不能在线补查此前业务日', async t => {
  const {snapshotPath, publish} = roster(t);
  const snapshot = publish([{id: longId, effectiveFrom: '2026-06-02'}]);
  const midnight = Date.parse('2026-06-01T16:00:00Z');
  snapshot.generatedAtMs = midnight - 1;
  writeFileSync(snapshotPath, JSON.stringify(snapshot));
  const before = createAccountScope({snapshotPath, now: () => midnight - 1});
  assert.equal(await before.allowAccount('orgalpha', BigInt(longId)), true);
  assert.equal(await before.allowAccount('orgalpha', longId, '2026-06-02'), false);
  assert.equal(await before.allowRange('orgalpha', longId, '2026-05-31', '2026-06-01'), true);
  assert.equal(await before.allowRange('orgalpha', longId, '2026-06-01', '2026-06-02'), false);
  const after = createAccountScope({snapshotPath, now: () => midnight});
  assert.equal(await after.allowAccount('orgalpha', longId), false);
  assert.equal(await after.allowAccount('orgalpha', longId, '2026-06-01'), false);
  assert.equal(await after.allowRange('orgalpha', longId, '2026-05-31', '2026-06-01'), false);
  assert.equal(await after.allowAccount('orgalpha', 2), true);
  assert.equal(await after.allowAccount('orgbravo', '3'), false);
  assert.equal(await after.allowAccount('orgbravo', '3', '2026-06-01'), true);
  assert.equal(await after.allowAccount('orgbravo', '3', '2026-06-04'), true);
  assert.equal(await after.allowRange('orgbravo', '3', '2026-06-01', '2026-06-04'), false);
});

test('重发后立即读取新名单，拒绝两家冲突户，保留企业乙正常查询', async t => {
  const {snapshotPath, publish} = roster(t);
  const scope = createAccountScope({snapshotPath});
  publish([]);
  assert.equal(await scope.allowAccount('orgalpha', longId), true);
  assert.equal(await scope.allowAccount('orgalpha', '4'), false);
  assert.equal(await scope.allowAccount('orgbravo', '4'), false);
  publish([{id: longId, effectiveFrom: '2020-01-01'}, {id: '4', effectiveFrom: '2020-01-01'}]);
  assert.equal(await scope.allowAccount('orgalpha', longId), false);
  assert.equal(await scope.allowAccount('orgbravo', '4'), false);
  assert.equal(await scope.allowAccount('orgbravo', '3', '2026-06-01'), true);
  publish([]);
  assert.equal(await scope.allowAccount('orgalpha', longId), true);
  rmSync(snapshotPath);
  assert.equal(await scope.allowAccount('orgalpha', longId), false);
});

test('快照仅在发布后 90 秒内有效，按日校验查询区间', async t => {
  const {snapshotPath, publish} = roster(t);
  const {generatedAtMs} = publish([]);
  const at = age => createAccountScope({snapshotPath, now: () => generatedAtMs + age});
  assert.equal(await at(-1).allowAccount('orgalpha', '2'), false);
  assert.equal(await at(89_999).allowAccount('orgalpha', '2'), true);
  assert.equal(await at(90_000).allowAccount('orgalpha', '2'), false);
  assert.equal(await at(90_000).allowAccount('orgbravo', '3', '2026-06-01'), false);
  assert.equal(await at(0).allowRange('orgalpha', '2', '2024-01-01', '2024-12-31'), true);
  assert.equal(await at(0).allowRange('orgalpha', '2', '2024-01-01', '2025-01-01'), false);
  assert.equal(await at(0).allowRange('orgalpha', '2', '2026-02-28', '2026-02-29'), false);
});
