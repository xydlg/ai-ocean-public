import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const companies = ['orgbravo', 'orgalpha'];
const file = (company, path) => new URL('../' + company + '/src/' + company + '/' + path, import.meta.url);
const load = (company, module) => import(file(company, module + '.mjs'));
const fields = (company, path, regex) => new Set(Array.from(readFileSync(file(company, path), 'utf8').matchAll(regex), m => m[1]));

test('两端版本一致，企业乙每个工作台入口和客户端接口在企业甲均保留', async () => {
  for (const company of companies) {
    const version = await load(company, 'version');
    const config = await load(company, 'client-config');
    assert.equal(version.releaseBuild, '3.88.6');
    assert.equal(version.releaseVersion, '3.88');
    assert.equal(version.releaseProtocol, '2.0');
    assert.equal(config.clientVersion, version.releaseVersion);
    const center = await load(company, 'center-version');
    assert.deepEqual({...center}, {...version});
    assert.equal(config.clientBuild, version.releaseBuild);
    assert.equal(config.clientProtocol, version.releaseProtocol);
    const name = company === 'orgbravo' ? '企业乙' : '企业甲';
    const html = readFileSync(file(company, 'web/index.html'), 'utf8');
    const title = company === 'orgbravo' ? `企业乙 ${version.releaseVersion} 投放工作台` : `企业甲投放工作台 · ${version.releaseVersion}`;
    assert.ok(html.includes(`<title>${title}</title>`));
    assert.ok(html.includes(`<span class="brand-name">${name} <span>${version.releaseVersion}</span></span>`));
    assert.ok(new URL(config.productionCenter).pathname.endsWith('/' + company + '/v2/'));
  }
  for (const [path,regex] of [['web/index.html',/\bid="([^"]+)"/gu],
    ['web/index.html',/data-page="([^"]+)"/gu],['client.mjs',/['"](\/api\/[a-z/-]+)['"]/gu]]) {
    const [a,b] = companies.map(company => fields(company,path,regex));
    assert.ok(a.size >= 15 && a.isSubsetOf(b), path);
  }
});

test('同一份随机凭据在两个工作台生成不同本机数据域，生产地址不可跨公司复用', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'release-'));
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    rmSync(home, {recursive: true, force: true});
  });
  process.env[key] = home;
  assert.equal(homedir(), home);
  const [a,b] = await Promise.all(companies.map(co => load(co, 'client-config')));
  const token = randomBytes(32).toString('base64url');
  assert.notEqual(a.defaultPort, b.defaultPort);
  assert.equal(a.orgbravoSessionDirectory(), null);
  assert.equal(b.orgalphaSessionDirectory(), null);
  const root = join(home, '.local/share/ai-ocean-public');
  const paths = [join(root, 'dashboard/companies/orgbravo'), join(root, 'orgalpha/2.0/orgalpha-gpt')];
  for (const [index, company] of companies.entries()) {
    const directory = paths[index];
    const {createChatGPT} = await load(company, '../dashboard/chatgpt');
    createChatGPT({directory}).close();
    const db = new DatabaseSync(join(directory, 'chatgpt/session.sqlite'));
    try {
      db.prepare("INSERT INTO registrations(client,subject,email,session) VALUES(?,?,'','{}')").run(company, company);
      db.prepare('UPDATE local_host SET selected=? WHERE id=1').run(company);
    } finally { db.close(); }
  }
  assert.equal(a.orgbravoSessionDirectory(), paths[0]);
  assert.equal(b.orgalphaSessionDirectory(), paths[1]);
  assert.notEqual(a.orgbravoSessionDirectory(), b.orgalphaSessionDirectory());
  assert.throws(() => a.centerConnection(b.productionCenter, token));
  assert.throws(() => b.centerConnection(a.productionCenter, token));
  for (const purpose of ['learning','advice']) {
    assert.notEqual(a.deviceScope(a.centerConnection(a.productionCenter,token),purpose),
      b.deviceScope(b.centerConnection(b.productionCenter,token),purpose));
  }
});

for (const company of companies) test(company + ' 仅有效设备且企业明确授权时可兼任管理员和投手，撤回、过期与换证即收权', async t => {
  const {normalizeDevices, devicePrincipal, normalizeAdminManagedGrants} = await load(company, 'server-config');
  const {createTeam} = await load(company, 'team');
  const {createRoster} = await load(company, 'roster');
  const now = Date.now, at = now();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accounts = ['1001','1002'], device = {id:'current',tokenHash:randomBytes(32).toString('hex'),
    accountIds:accounts,expiresAt:at+3600000};
  const roster = createRoster({db,now,orderNames:{},orderAnchorIds:{},anchorLabels:{}});
  const scope = new Set(accounts), admins = [device.id], devices = normalizeDevices([device],false);
  const team = createTeam({db,now,collection:scope,label:roster.label,requireManagedPolicy:true});
  const base = {deviceId:device.id,devicePrincipal:devicePrincipal(device),accountIds:accounts};
  const manual = {...base,manualAccountIds:accounts.toReversed()};
  const normalize = (grant,ts=at) => normalizeAdminManagedGrants([grant],devices,admins,accounts,ts);
  function configure(grants) {
    team.configure(devices,admins,null,grants);
    const current = team.byId(device.id);
    assert.equal(team.admin(current,scope),true);
    return current;
  }
  assert.equal(configure([]).controlAccountIds.length,0);
  assert.equal(configure(normalize(base)).managedOnly,true);
  const combined = configure(normalize(manual));
  assert.equal(combined.managedOnly,false);
  assert.deepEqual(combined.controlAccountIds,accounts);
  assert.deepEqual(combined.managedAccountIds,accounts);
  assert.equal(combined.requiresPolicy,true);
  assert.equal(configure(normalize(base)).managedOnly,true);
  assert.equal(team.admin(combined,scope),false);
  assert.equal(configure(normalize(manual,device.expiresAt)).controlAccountIds.length,0);
  assert.equal(configure(normalize({...manual,restoredAt:at})).controlAccountIds.length,0);
  for (const ids of [['1001'],['1001','1001'],['1001','1003']]) {
    assert.throws(() => normalize({...manual,manualAccountIds:ids}));
  }
  assert.throws(() => normalize({...manual,devicePrincipal:randomBytes(32).toString('hex')}));
  assert.throws(() => normalizeAdminManagedGrants([manual],devices,admins,accounts.slice(0,1),at));
});
