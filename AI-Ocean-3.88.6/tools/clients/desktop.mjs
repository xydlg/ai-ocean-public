import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [company, build, centerBuild, previous, destination] = process.argv.slice(2);
const load = path => import(pathToFileURL(resolve(path)));
const script = name => load('scripts/' + company + '-' + name + '.mjs');
const {readSources, desktopFiles, writeRelease} = await script('release-files');
const {buildOrder} = await script('upgrade');
const {specification} = await script('mac-build');
const {releaseBuild, releaseVersion, releaseProtocol} = await load('src/' + company + '/version.mjs');
const center = await load('src/' + company + '/center-version.mjs');
assert.ok(['orgbravo', 'orgalpha'].includes(company));
const display = build.slice(0, build.lastIndexOf('.'));
assert.equal(previous, '3.88.0');
assert.equal(build, '3.88.6');
assert.equal(centerBuild, build);
const name = company === 'orgbravo' ? '企业乙' : '企业甲';
assert.equal(releaseProtocol, '2.0');
assert.equal(releaseBuild, build);
assert.equal(releaseVersion, display);
assert.equal(center.releaseBuild, centerBuild);
assert.equal(center.releaseVersion, display);
assert.equal(center.releaseProtocol, '2.0');
assert.ok(buildOrder(build) > buildOrder(previous));
assert.ok(buildOrder(previous) > buildOrder('3.87.0'));

const mac = ['scripts/' + company + '-mac-session.mjs'];
if (company === 'orgbravo') mac.push('打开投放看板.command', '导入企业乙设备.command');
const sources = await readSources([]);
const entries = await desktopFiles(sources);
for (const file of mac) entries.push([file, await readFile(file)]);
await writeRelease(destination, entries);
const options = ['--out', destination + '-out'];
if (company === 'orgalpha') options.push('--desktop', destination);
const {application, plist} = specification([...options, '--version', build]);
assert.equal(specification(options).plist, plist);
assert.equal(application, name + '投放工作台 ' + display + '.app');
assert.ok(plist.includes('<key>CFBundleVersion</key><string>' + build + '</string>'));
assert.ok(plist.includes('<key>CFBundleShortVersionString</key><string>' + display + '</string>'));
assert.ok(plist.includes('Protocol</key><string>2.0</string>'));
if (company === 'orgalpha') assert.ok(plist.includes('<key>OrgalphaUpdateMode</key><string>manual</string>'));
for (const module of ['expert-call', 'expert-audit', 'expert-reference', 'expert-scope', 'knowledge-backup',
    'growth-authorization', 'growth-risk', 'room-modes', 'client-config',
    'knowledge-sync', 'control-evidence', 'control-capacity', 'control-queue', 'managed-limits', 'managed-observation',
    'managed-policy', 'managed', 'room-managed', 'room-plan', 'creation-client', 'creation-client-policy', 'strategy-windows', 'version',
    ...(company === 'orgalpha' ? ['ad-management', 'report-hold'] : [])]) {
  const file = 'src/' + company + '/' + module + '.mjs';
  const expected = sources.get(file).toString()
    .replaceAll(/from '\.\/(?:server-config|ocean-data)\.mjs'/gu, "from './client-validation.mjs'");
  assert.equal(await readFile(resolve(destination, file), 'utf8'), expected, file);
}
process.stdout.write(plist);
