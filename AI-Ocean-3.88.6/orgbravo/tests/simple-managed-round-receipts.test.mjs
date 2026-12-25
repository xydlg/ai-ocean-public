import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAutonomousSwitch} from '../src/simple/autonomous-switch.mjs';
import {createClosedAdBook} from '../src/simple/closed-ad-book.mjs';
import {readManagedReceiptFacts, readManagedReceipts} from '../src/simple/managed-round-receipts.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';

const scope = {company: 'orgalpha', accountId: '91002', anchorId: 'fixture-anchor'};
const sessionId = 'previous-session', id = 'old-decision';
const creationKey = 'auto-create-' + 'e'.repeat(64);
const switchAction = {key: 'a'.repeat(64), action: 'pause', edition: 'standard', projectId: '704', adId: '704'};
const createAction = {key: creationKey, action: 'create_closed', edition: 'marketing',
  templateId: 'fixture-template', templateRevision: 2};
const pending = action => ({id, sessionId, action});
const noFacts = {absent: [], receipts: []};

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'round-receipt-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function rejectOtherScopes(directory, action) {
  for (const different of [{anchorId: 'other-anchor'}, {accountId: '91003'}, {company: 'orgbravo'}]) {
    assert.deepEqual(readManagedReceiptFacts(directory, {...scope, ...different}, [pending(action)]), noFacts);
  }
  assert.deepEqual(readManagedReceiptFacts(directory, scope, [{...pending(action), sessionId: 'new-session'}]), noFacts);
}

test('缺少原账本时只读查询不创建目录或库', t => {
  const directory = temporaryDirectory(t);
  const records = [pending(switchAction), pending(createAction)];
  assert.deepEqual(readManagedReceiptFacts(join(directory, 'missing'), scope, records), noFacts);
  assert.deepEqual(readManagedReceiptFacts(directory, scope, records), noFacts);
  assert.deepEqual(readdirSync(directory), []);
});

test('上一场开关的待核回执只在原账本确认后按本户、场次、对象、方向和原键补录', async t => {
  const directory = temporaryDirectory(t);
  let now = 10_000, enabled = true, unavailable = false, clicks = 0;
  const snapshot = () => ({company: scope.company, accountId: scope.accountId, edition: 'standard',
    observedAt: now, projectId: switchAction.projectId, projectEnabled: enabled});
  const switches = createAutonomousSwitch({directory, clock: () => now, browser: {
    async inspect() { if (unavailable) throw new Error('模拟回读中断'); return snapshot(); },
    async apply(input) {
      assert.equal(await input.beforeClick(snapshot()), true);
      clicks++;
      enabled = false;
      unavailable = true;
      throw new Error('模拟点击后丢失回包');
    },
  }});
  try {
    const input = {...scope, sessionId, ...switchAction, decisionKey: switchAction.key,
      roomBrowser: scope, expected: true, checkAllowed: () => true};
    assert.equal((await switches.run(input)).status, 'uncertain');
    assert.deepEqual(readManagedReceiptFacts(directory, scope, [pending(switchAction)]), noFacts);
    unavailable = false;
    now += 10_000;
    assert.equal((await switches.reconcile(input)).status, 'verified');
    assert.deepEqual(readManagedReceipts(directory, scope, [pending(switchAction)]),
      [{id, key: switchAction.key, status: 'verified', projectId: switchAction.projectId}]);
    const {projectId, ...archived} = switchAction;
    assert.deepEqual(readManagedReceipts(directory, scope, [pending(archived)]),
      [{id, key: switchAction.key, status: 'verified', projectId}]);
    rejectOtherScopes(directory, switchAction);
    for (const different of [{key: 'other'}, {action: 'enable'}, {projectId: '705', adId: '705'}, {edition: 'marketing'}]) {
      assert.deepEqual(readManagedReceiptFacts(directory, scope, [pending({...switchAction, ...different})]), noFacts);
    }
    assert.equal(clicks, 1);
  } finally { await switches.close(); }
});

test('标准版仅开启了子单元时按原键保留部分执行与父子 ID', async t => {
  const directory = temporaryDirectory(t);
  const action = {key: 'partial-switch', edition: 'marketing', action: 'enable', projectId: '703', adId: '704'};
  let promotionEnabled = false;
  const snapshot = () => ({...scope, edition: action.edition, projectId: action.projectId, projectEnabled: false,
    observedAt: 10_000, promotionEnabled, promotionId: action.adId, siblingsOff: !promotionEnabled,
    childrenComplete: true, childIds: [action.adId, '705']});
  const switches = createAutonomousSwitch({directory, clock: () => 10_000, browser: {
    inspect: snapshot,
    async apply(input) {
      assert.equal(input.layer, 'promotion');
      assert.equal(await input.beforeClick(snapshot()), true);
      promotionEnabled = true;
      return {status: 'verified'};
    },
  }});
  try {
    const result = await switches.run({...scope, sessionId, ...action, decisionKey: action.key, roomBrowser: scope,
      expected: false, checkAllowed: () => true});
    assert.equal(result.status, 'skipped');
    assert.deepEqual(readManagedReceipts(directory, scope, [pending(action)]), [{
      id, key: action.key, status: 'skipped', projectId: action.projectId, promotionId: action.adId,
      partial: true, note: '单元已开启，父项目未开启，该广告仍未投放。',
    }]);
    assert.deepEqual(readManagedReceipts(directory, scope, [pending({...action, projectId: undefined})]), []);
  } finally { await switches.close(); }
});

test('关闭建单的子层回包丢失或明确失败，按原键及同版模板补录，保留各层已知 ID', async t => {
  for (const rejected of [false, true]) await t.test(rejected ? '子层被拒绝' : '按原键找回子层回执', async t => {
    const directory = temporaryDirectory(t);
    const creates = [], returnedId = {project: '41000000000000001', promotion: '41000000000000002'};
    const clock = () => 10_000;
    const book = createClosedAdBook({directory, clock, platform: {
      prepare: request => ({...request, status: 'ready', closedOnCreate: true, readById: true,
        layers: ['project', 'promotion'], sourceIds: []}),
      createLayer(request) {
        creates.push(request.layer);
        if (request.layer === 'promotion') return rejected ? {...request, source: 'create_response', status: 'rejected'} : null;
        return {...request, source: 'create_response', status: 'created', id: returnedId[request.layer]};
      },
      reconcileCreate: request => ({...request, source: 'request_receipt', status: 'created', id: returnedId[request.layer]}),
      readLayer: request => ({...request, status: 'present', source: 'readback', complete: true, observedAt: clock(),
        enabled: false, budgetFen: 400}),
    }});
    try {
      const {templateId, templateRevision, edition} = createAction;
      const intent = {...scope, sessionId, purpose: 'production', requestId: creationKey, templateId, templateRevision, edition};
      const options = {checkAllowed: () => true};
      assert.equal((await book.create(intent, options)).status, rejected ? 'failed' : 'uncertain');
      if (!rejected) {
        assert.deepEqual(readManagedReceiptFacts(directory, scope, [pending(createAction)]), noFacts);
        assert.equal((await book.inspect(intent, options)).status, 'verified');
      }
      assert.deepEqual(readManagedReceipts(directory, scope, [pending(createAction)]),
        [{id, key: creationKey, requestId: creationKey, status: rejected ? 'failed' : 'verified', projectId: returnedId.project,
          ...(!rejected && {promotionId: returnedId.promotion})}]);
      rejectOtherScopes(directory, createAction);
      for (const different of [{edition: 'standard'}, {templateId: 'other'},
        {templateRevision: '2'}, {templateRevision: undefined}, {projectId: '300'}, {requestId: 'prior-request'}]) {
        assert.deepEqual(readManagedReceiptFacts(directory, scope, [pending({...createAction, ...different})]), noFacts);
      }
      assert.deepEqual(creates, ['project', 'promotion']);
    } finally { book.close(); }
  });
});

test('只有可信原账本中的完整缺键与合法原意图可以释放派发中锁', async t => {
  const directory = temporaryDirectory(t);
  const switches = createAutonomousSwitch({directory, browser: {}});
  const book = createClosedAdBook({directory, platform: {}});
  try {
    const batch = [pending(switchAction), pending(createAction)];
    assert.deepEqual(readManagedReceiptFacts(directory, scope, batch), {receipts: [],
      absent: batch.map(({id, action}) => ({id, key: action.key}))});
    for (const different of [{anchorId: ''}, {company: 'other'}, {accountId: 1}]) {
      assert.deepEqual(readManagedReceiptFacts(directory, {...scope, ...different}, batch), noFacts);
    }
    for (const action of [
      {...switchAction, key: 'human-key'}, {...switchAction, action: 'hold'}, {...switchAction, adId: ''},
      {...switchAction, edition: 'marketing'}, {...switchAction, requestId: 'other'},
      {...createAction, templateId: ''}, {...createAction, templateRevision: undefined},
      {...createAction, templateRevision: -1}, {...createAction, key: 'other'},
      {...createAction, projectId: '499'}, {...createAction, requestId: 'different-key'},
    ]) assert.deepEqual(readManagedReceiptFacts(directory, scope, [pending(action)]), noFacts);
  } finally { book.close(); await switches.close(); }
});

test('损坏的文件、不完整表或字段错误均不提供缺键证据，其他可信账本仍可核实', async t => {
  const directory = temporaryDirectory(t), records = [pending(switchAction), pending(createAction)];
  writeFileSync(join(directory, 'autonomous-switches.sqlite3'), 'corrupt sqlite fixture', {mode: 0o600});
  const book = createClosedAdBook({directory, platform: {}});
  book.close();
  assert.deepEqual(readManagedReceiptFacts(directory, scope, records), {receipts: [], absent: [{id, key: creationKey}]});
  const db = openPrivateDb(directory, 'closed-ad-book.sqlite3');
  try {
    chmodSync(join(directory, 'closed-ad-book.sqlite3'), 0o644);
    assert.deepEqual(readManagedReceiptFacts(directory, scope, records), noFacts);
    chmodSync(join(directory, 'closed-ad-book.sqlite3'), 0o600);
    db.exec('ALTER TABLE closed_ad_operations RENAME COLUMN verified_at TO wrong_field');
    assert.deepEqual(readManagedReceiptFacts(directory, scope, records), noFacts);
    db.exec('ALTER TABLE closed_ad_operations RENAME COLUMN wrong_field TO verified_at');
    db.exec('DROP TABLE closed_ad_layers');
    assert.deepEqual(readManagedReceiptFacts(directory, scope, records), noFacts);
  } finally { db.close(); }
});

test('一批建单原键使用同一个源快照，期间另一连接新增的请求在下次查询才可见', t => {
  const directory = temporaryDirectory(t);
  const book = createClosedAdBook({directory, platform: {}});
  const writer = openPrivateDb(directory, 'closed-ad-book.sqlite3');
  try {
    const other = pending({...createAction, key: 'auto-create-' + 'f'.repeat(64)});
    const insert = writer.prepare(`INSERT INTO closed_ad_operations
      (request_id, anchor_id, company, account_id, edition, template_id, template_revision, purpose, origin_session_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const first = pending(createAction);
    let reads = 0;
    Object.defineProperty(first, 'id', {get() {
      // First read validates the entry. The second starts processing it under the read transaction.
      if (++reads === 2) insert.run(other.action.key, scope.anchorId, scope.company, scope.accountId, 'marketing',
        createAction.templateId, JSON.stringify(createAction.templateRevision), 'production', sessionId, 10_000);
      return id;
    }});
    assert.deepEqual(readManagedReceiptFacts(directory, scope, [first, other]), {receipts: [], absent: [
      {id, key: creationKey}, {id, key: other.action.key},
    ]});
    assert.deepEqual(readManagedReceiptFacts(directory, scope, [other]), noFacts);
  } finally { writer.close(); book.close(); }
});
