import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function managedSettingsFixture(tenant) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createManagedSettings} = await load('managed-settings');
  const {validLimitReply} = await load('client-workspace');
  const {operationCounts} = await load('project-runtime');
  const {digest, loadProject, projectFilename, releaseVersion, versionDirectory} = await load('project-policy');

  return function open(t, {db, now, accountIds}, controls) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-settings-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const actor = 'admin';
    const config = {directory: join(root, 'center'), port: 4328, collectionAccountIds: accountIds, adminDeviceIds: [actor],
      devices: [{id: actor, accountIds, tokenHash: digest(tenant + actor), expiresAt: Date.now() + 3600000}]};
    const policy = {tenant, collectionPaused: false, collectionAccountIds: accountIds, controlAccountIds: accountIds, ...controls};
    const publication = {actor, publishedAt: now() - 1, previousPolicyVersion: null, previewDigest: digest(JSON.stringify(policy))};
    const policyVersion = releaseVersion(policy, config, publication);
    const file = join(root, projectFilename), folder = versionDirectory(file, policyVersion);
    mkdirSync(folder, {recursive: true, mode: 0o700});
    for (const [path, body] of [[file, {...policy, policyVersion}], [join(folder, 'publication.json'), publication],
      [join(folder, 'config.json'), config]]) writeFileSync(path, JSON.stringify(body), {mode: 0o400});
    const {projectPolicy: project, parsed} = loadProject(file);
    const store = createManagedSettings({db, now, project, accounts: () => project.collectionAccountIds,
      busy: at => Object.values(operationCounts(db, at)).some(Boolean)});
    function send(request) {
      const reply = store.dispatch(actor, request, () => parsed.adminDeviceIds.includes(actor));
      assert.ok(validLimitReply(reply, request));
      assert.equal(store.version(), reply.version);
      assert.deepEqual(store.effective() ?? {}, reply.effective);
      return reply;
    }
    return {db, project, store, send,
      read: () => send({action: 'read'}), save: (version, manual) => send({action: 'save', version, manual})};
  };
}
