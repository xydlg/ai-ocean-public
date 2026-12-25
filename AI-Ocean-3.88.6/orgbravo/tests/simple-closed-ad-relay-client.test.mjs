import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createClosedAdPlatform} from '../src/simple/closed-ad-platform.mjs';

const scope = {company: 'orgbravo', accountId: '9007199254740993', edition: 'marketing'};
const relay = {host: '127.0.0.1', user: 'sample', appId: '9007199254741991'};
const permissions = ['project', 'promotion'].map(layer => 'GET /open_api/v3.0/' + layer + '/list/');
const grant = {...scope, appId: relay.appId, mode: 'read', evidence: 'offline fixture', permissions,
  verifiedAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-03T00:00:00Z'};

async function fixture(t, callRelay) {
  const directory = await mkdtemp(join(tmpdir(), 'closed-ad-relay-client-'));
  t.after(() => rm(directory, {force: true, recursive: true}));
  await writeFile(join(directory, 'closed-ad-platform.json'), JSON.stringify({version: 1, mode: 'execute',
    accounts: [{...scope, relay, templates: [{id: 'sample', name: 'Incomplete source', preview: {}}]}]}), {mode: 0o600});
  return createClosedAdPlatform({directory, env: {}, clock: () => Date.parse('2026-01-02T00:00:00Z'), callRelay,
    fetchImpl: () => assert.fail('server-backed scope must use its dedicated transport')});
}

test('server-backed read returns exact IDs, blocks staging and isolates other scopes', async t => {
  const projectId = '9007199254740991981', promotionId = '9007199254740991982';
  const seen = [];
  const platform = await fixture(t, async (_directory, target, config, message) => {
    assert.equal(target.accountId, scope.accountId);
    assert.deepEqual(config, relay);
    seen.push(message.action);
    if (message.action === 'status') return {capability: grant};
    assert.equal(message.method, 'GET');
    assert.equal(message.path, '/open_api/v3.0/promotion/list/');
    assert.equal(message.query.advertiser_id, scope.accountId);
    assert.ok(message.query.filtering.includes(promotionId));
    return {envelopeText: JSON.stringify({code: 0, data: {page_info: {page: 1, page_size: 20, total_page: 1,
      total_number: 1}, list: [{advertiser_id: JSON.rawJSON(scope.accountId), promotion_id: JSON.rawJSON(promotionId),
      project_id: JSON.rawJSON(projectId), status_first: 'PROMOTION_STATUS_DISABLE', opt_status: 'DISABLE'}]}})};
  });
  assert.equal((await platform.capabilities({...scope, company: 'orgalpha'})).canRead, false);
  const row = await platform.readLayer({...scope, layer: 'promotion', id: promotionId, parentId: projectId});
  assert.equal(row.id, promotionId);
  assert.equal(row.enabled, false);
  const result = await platform.prepare({...scope, templateId: 'sample', purpose: 'production', enabled: false});
  assert.equal(result.code, 'relay_read_only');
  assert.deepEqual(seen, ['status', 'request', 'status']);
});

for (const [issue, reply, code] of [
  ['transport interruption', null, 'relay_unavailable'],
  ['a different application', {...grant, appId: scope.accountId}, 'relay_unavailable'],
  ['a different advertiser', {...grant, accountId: relay.appId}, 'relay_unavailable'],
  ['expired permission', {...grant, expiresAt: grant.verifiedAt}, 'authorization_unverified'],
]) {
  test(issue + ' keeps local template diagnostics visible and prevents reads and writes', async t => {
    const platform = await fixture(t, async (_directory, _scope, _relay, message) => {
      assert.deepEqual(message, {action: 'status'});
      if (!reply) throw new Error('offline');
      return {capability: reply};
    });
    const {templates, capabilities} = await platform.listTemplates(scope);
    assert.equal(capabilities.code, code);
    assert.equal(capabilities.canRead, false);
    assert.equal(capabilities.canCreate, false);
    assert.equal(templates[0].id, 'sample');
    assert.equal(templates[0].ready, false);
  });
}
