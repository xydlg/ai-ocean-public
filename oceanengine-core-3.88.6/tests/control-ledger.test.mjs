import {strict as assert} from 'node:assert';
import {execFile} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {openControlLedger} from '../api/control-ledger.mjs';

const requestId = '12345678901234567890123456789012';
const command = {
  accountId: '9007199254740993000', edition: 'marketing', projectId: '9007199254740993001',
  id: '9007199254740993002', layer: 'promotion', enabled: true,
};
const input = {requestId, step: 1, command, now: 1_800_000_000_000};
const next = {...input, step: 2, command: {...command, layer: 'project'}, now: input.now + 10};
const conflict = {status: 409};
const run = promisify(execFile);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'oe-control-'));
  const path = join(root, 'ledger.sqlite3');
  const ledgers = [];
  t.after(() => {
    for (const ledger of ledgers) ledger.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {path, open() {
    const ledger = openControlLedger(path);
    ledgers.push(ledger);
    return ledger;
  }};
}

async function reserveInProcess(path, mode) {
  const source = `
    const {openControlLedger} = await import(process.argv[1]);
    const ledger = openControlLedger(process.argv[2]);
    const result = ledger.reserve(JSON.parse(process.argv[3]));
    if (process.argv[4] === 'interrupt' && result.fresh) process.kill(process.pid, 'SIGKILL');
    console.log(JSON.stringify(result));
    ledger.close();
  `;
  const module = new URL('../api/control-ledger.mjs', import.meta.url);
  const {stdout} = await run(process.execPath, ['--input-type=module', '-e', source,
    module.href, path, JSON.stringify(input), mode], {timeout: 15_000});
  return JSON.parse(stdout);
}

test('发送前提交记录，多进程同时申请同一步仅有一次可以发送', async t => {
  const {path, open} = fixture(t);
  const results = await Promise.all(Array.from({length: 8}, () => reserveInProcess(path, 'normal')));
  assert.equal(results.filter(result => result.fresh).length, 1);
  assert.ok(results.every(result => result.state === 'pending'));
  assert.deepEqual(open().reserve(input), {fresh: false, state: 'pending'});
});

test('发送方异常终止后仍须复核，重启和时间推移都不重新发放发送许可', async t => {
  const {path, open} = fixture(t);
  await assert.rejects(reserveInProcess(path, 'interrupt'), {signal: 'SIGKILL'});
  const ledger = open();
  const later = {...input, now: input.now + 86_400_000};
  assert.deepEqual(ledger.reserve(later), {fresh: false, state: 'pending'});
  assert.throws(() => ledger.reserve(next), conflict);
  ledger.settle({...later, state: 'verified'});
  ledger.close();
  assert.deepEqual(open().reserve(later), {fresh: false, state: 'verified'});
});

test('命令按字段稳定生成摘要，长 ID 和参数须精确一致，账本不保存原文', t => {
  const {path, open} = fixture(t);
  const ledger = open();
  assert.equal(ledger.lookup(input), null);
  assert.throws(() => ledger.settle({...input, state: 'accepted'}), conflict);
  assert.deepEqual(ledger.reserve(input), {fresh: true, state: 'pending'});
  const reversed = Object.fromEntries(Object.entries(command).reverse());
  assert.deepEqual(ledger.reserve({...input, command: reversed}), {fresh: false, state: 'pending'});
  for (const change of [{accountId: command.id}, {projectId: command.id}, {id: '9007199254740993003'},
    {layer: 'project'}, {enabled: false}, {edition: 'task'}]) {
    const changed = {...input, command: {...command, ...change}};
    assert.throws(() => ledger.reserve(changed), conflict);
    assert.throws(() => ledger.settle({...changed, state: 'verified'}), conflict);
  }
  assert.deepEqual(ledger.lookup(input), {state: 'pending', createdAt: input.now, updatedAt: input.now});
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    const row = db.prepare('SELECT * FROM control_receipt').get();
    assert.deepEqual(Object.keys(row).sort(), ['commandHash', 'createdAt', 'requestId', 'state', 'step', 'updatedAt']);
    assert.match(row.commandHash, /^[a-f0-9]{64}$/u);
  } finally {
    db.close();
  }
  const bytes = readFileSync(path);
  for (const field of [command.accountId, command.id, command.projectId, command.layer]) assert.ok(!bytes.includes(field));
});

test('营销双层开启须先复核单元，再允许相同户号、单元和父项目的第二步', t => {
  const ledger = fixture(t).open();
  assert.throws(() => ledger.reserve(next), conflict);
  ledger.reserve(input);
  ledger.settle({...input, state: 'accepted'});
  assert.throws(() => ledger.reserve(next), conflict);
  ledger.settle({...input, state: 'verified', now: input.now + 1});
  for (const change of [{id: '4'}, {accountId: '5'}, {projectId: '6'}, {enabled: false}, {layer: 'promotion'}]) {
    assert.throws(() => ledger.reserve({...next, command: {...next.command, ...change}}), conflict);
  }
  assert.deepEqual(ledger.reserve(next), {fresh: true, state: 'pending'});
  ledger.settle({...next, state: 'accepted'});
  assert.deepEqual(ledger.reserve(next), {fresh: false, state: 'accepted'});
  assert.deepEqual(ledger.reserve(input), {fresh: false, state: 'verified'});
  const parentOnly = {...next, step: 1, requestId: '2'};
  assert.equal(ledger.reserve(parentOnly).fresh, true);
  ledger.settle({...parentOnly, state: 'verified'});
  assert.throws(() => ledger.reserve({...next, requestId: '2'}), conflict);
});

test('企业按文件隔离相同请求号，第二步不得替换第一步的证据摘要', t => {
  const first = fixture(t).open(), other = fixture(t).open();
  const evidenceHash = 'a'.repeat(64);
  const original = {...input, command: {...command, evidenceHash}};
  const changed = {...input, command: {...command, evidenceHash: 'b'.repeat(64)}};
  assert.equal(first.reserve(original).fresh, true);
  assert.equal(other.reserve(changed).fresh, true);
  assert.throws(() => first.reserve(changed), conflict);
  first.settle({...original, state: 'verified'});
  assert.equal(other.lookup(input).state, 'pending');
  assert.throws(() => first.reserve({...next, command: {...next.command, evidenceHash: changed.command.evidenceHash}}),
    conflict);
  assert.equal(first.reserve({...next, command: {...next.command, evidenceHash}}).fresh, true);
});

test('受理与未知都须独立复核，明确拒绝和核实成功均不能被迟到的回执覆盖', t => {
  const {open} = fixture(t);
  const first = open(), second = open();
  for (const [index, state] of ['accepted', 'uncertain', 'rejected'].entries()) {
    const operation = {...input, requestId: String(index + 1)};
    first.reserve(operation);
    const now = input.now + 1;
    first.settle({...operation, state, now});
    second.settle({...operation, state, now: now + 1});
    assert.deepEqual(first.lookup(operation), {state, createdAt: input.now, updatedAt: now});
    assert.deepEqual(second.reserve(operation), {fresh: false, state});
    assert.throws(() => second.reserve({...next, requestId: operation.requestId}), conflict);
    const review = {...operation, state: 'verified', now: now + 2};
    if (state === 'rejected') {
      assert.throws(() => second.settle(review), conflict);
      assert.equal(first.lookup(operation).state, 'rejected');
      continue;
    }
    assert.throws(() => second.settle({...review, now: input.now}), conflict);
    second.settle(review);
    assert.throws(() => first.settle({...operation, state, now: now + 3}), conflict);
    assert.deepEqual(first.reserve(operation), {fresh: false, state: 'verified'});
  }
});

test('拒绝临时账本、非法请求号、错误步骤和无法稳定序列化的命令', t => {
  for (const path of ['', ':memory:', 'file::memory:']) assert.throws(() => openControlLedger(path), TypeError);
  const ledger = fixture(t).open();
  for (const bad of [{requestId: 1}, {requestId: '01'}, {requestId: requestId + '1'},
    {step: 0}, {step: 3}, {step: '1'}, {now: -1}, {now: NaN}, {command: {}},
    {command: {...command, enabled: undefined}}, {command: {...command, signal: new AbortController().signal}}]) {
    assert.throws(() => ledger.reserve({...input, ...bad}), TypeError);
  }
  assert.equal(ledger.lookup(input), null);
  ledger.reserve(input);
  assert.throws(() => ledger.settle({...input, state: 'pending'}), TypeError);
  assert.equal(ledger.lookup(input).state, 'pending');
});
