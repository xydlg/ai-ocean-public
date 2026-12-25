import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const {createSubmissionInbox} = await import('../' + tenant + '/src/' + tenant + '/client.mjs');
  test(tenant + ' 本机调控回执在客户端重启后保留，按设备和实际控制权限隔离，未决对象不可重复发起', t => {
    const directory = mkdtempSync(join(tmpdir(), 'submission-inbox-'));
    const active = new Set();
    const open = device => {
      const inbox = createSubmissionInbox(directory, device, Date.now);
      active.add(inbox);
      return inbox;
    };
    t.after(() => {
      for (const inbox of active) inbox.close();
      rmSync(directory, {recursive: true, force: true});
    });
    const target = {roomId: '3038', accountId: '3855', edition: 'standard', id: '3872', budgetFen: 8500};
    const receipt = {target, requestId: '1683', source: 'manual', state: 'prepared'};
    const view = {health: {directoryReady: true}, controlAccountIds: [target.accountId]};
    const first = open('operator-a');
    assert.deepEqual(first.list(view), []);
    first.begin(receipt);
    assert.equal(first.list(view)[0].state, 'submitting');
    assert.equal(first.unresolved(target), true);
    assert.throws(() => first.acknowledge(receipt, view), {status: 409});
    first.close();
    active.delete(first);
    const file = join(directory, 'control-inbox.sqlite');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    const db = new DatabaseSync(file, {readOnly: true});
    try {
      assert.deepEqual(db.prepare('PRAGMA table_info(submissions)').all().map(row => row.name),
        ['scope', 'requestId', 'accountId', 'roomId', 'edition', 'id', 'at', 'state']);
    } finally { db.close(); }
    const second = open('operator-a');
    assert.deepEqual(open('operator-b').list(view), []);
    assert.equal(second.list(view)[0].state, 'unknown');
    assert.equal(second.unresolved(target), true);
    assert.equal(second.unresolved({...target, id: '3873'}), false);
    assert.deepEqual(second.list({...view, controlAccountIds: ['3856']}), []);
    assert.deepEqual(second.list({...view, health: {directoryReady: false}}), []);
    assert.deepEqual(second.list({...view, health: {...view.health, managedOnly: true}}), []);
    const pending = {...receipt, state: 'pending'};
    const terminal = {...receipt, state: 'verified'};
    second.update(pending);
    second.update({...terminal, target: {...target, id: '3873'}});
    second.update({...terminal, source: 'managed'});
    assert.equal(second.list(view)[0].state, 'pending');
    assert.throws(() => second.acknowledge(pending, view), {status: 409});
    second.update(terminal);
    second.update(pending);
    assert.equal(second.unresolved(target), false);
    assert.equal(second.list(view)[0].state, 'verified');
    assert.throws(() => second.acknowledge(terminal, {...view, controlAccountIds: []}), {status: 409});
    assert.deepEqual(second.acknowledge(terminal, view), {ok: true, requestId: receipt.requestId});
    assert.deepEqual(second.list(view), []);
  });
}
