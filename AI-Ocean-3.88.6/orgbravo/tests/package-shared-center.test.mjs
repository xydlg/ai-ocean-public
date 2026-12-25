import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';

const script = fileURLToPath(new URL('../scripts/package-shared-center.py', import.meta.url));
const entryNames = ['AI-Ocean.webloc', 'AI-Ocean.url', 'Open AI-Ocean.html', 'README.txt'];
const desktopEntry = '打开投放中台.html';
const desktopOrigin = 'https://gateway.example.test';
const deviceBase = desktopOrigin + '/ai-ocean-share/device';
const web = ['--web', '--origin', 'https://share.example.test:44318'];
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shared-center-package-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function python(cwd, args, input) {
  const result = spawnSync('python3', ['-ISB', ...args], {cwd, input, encoding: 'utf8', timeout: 18000});
  assert.equal(result.error?.code, undefined, 'Python 打包或验证进程未正常结束');
  return result;
}

function desktopFixture(t, label) {
  const directory = fixture(t);
  const state = join(directory, '合成中台数据');
  const output = join(directory, '离线桌面邀请.zip');
  const file = join(directory, desktopEntry);
  const make = python(directory, [script, '--desktop', '--output', output, '--origin', desktopOrigin,
    '--directory', state, '--operator', label, '--confirm-full-workspace']);
  assert.equal(make.status, 0, '应从合成授权库签发并打包');
  const extract = 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z: z.extract(sys.argv[2], sys.argv[3])';
  assert.equal(python(directory, ['-c', extract, output, desktopEntry, directory]).status, 0);
  const access = openSharedAccess(state);
  t.after(() => access.close());
  return {directory, file, url: pathToFileURL(file).href, access};
}

const inspectArchive = `
from html.parser import HTMLParser
import json, os, plistlib, stat, sys, zipfile

class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.found = []
    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.found.append(dict(attrs).get('href'))

archive_path = sys.argv[1]
with zipfile.ZipFile(archive_path) as archive:
    assert archive.testzip() is None
    html = archive.read('Open AI-Ocean.html').decode('utf-8')
    links = Links()
    links.feed(html)
    result = {
        'entries': [[info.filename, info.create_system, info.external_attr >> 16, list(info.date_time)]
                    for info in archive.infolist()],
        'mode': stat.S_IMODE(os.stat(archive_path).st_mode),
        'mac': plistlib.loads(archive.read('AI-Ocean.webloc')),
        'windows': archive.read('AI-Ocean.url').decode('ascii'),
        'links': links.found,
        'referrerProtected': 'name="referrer" content="no-referrer"' in html,
        'readme': archive.read('README.txt').decode('utf-8'),
        'commentEmpty': not archive.comment,
    }
    print(json.dumps(result))
`;

function archiveAt(cwd, output) {
  const result = python(cwd, ['-c', inspectArchive, output]);
  assert.equal(result.status, 0, 'ZIP 应可完整解码');
  try {
    return JSON.parse(result.stdout);
  } catch {
    assert.fail('ZIP 结构检查结果无法解码');
  }
}

function checkEntries(archive, url, root) {
  assert.deepEqual(archive.entries, entryNames.map(name => [name, 3, 0o100600, [1980, 1, 1, 0, 0, 0]]));
  assert.equal(archive.mode, 0o600);
  assert.equal(archive.commentEmpty, true);
  assert.equal(Object.keys(archive.mac).length, 1);
  assert.ok(archive.mac.URL === url, 'Mac plist URL 应与预期入口一致');
  assert.ok(archive.windows === `[InternetShortcut]\r\nURL=${url}\r\n`, 'Windows URL 须使用标准节名和 CRLF');
  assert.ok(archive.links.length === 1 && archive.links[0] === url, 'HTML 后备入口应匹配快捷方式');
  assert.ok(archive.referrerProtected);
  assert.ok(archive.readme.includes(root));
  assert.ok(archive.readme.includes('整个共享中台'));
  assert.ok(!archive.readme.includes('#invite='));
}

function checkNoStagingFiles(directory) {
  assert.ok(readdirSync(directory).every(name => !name.startsWith('.ai-ocean-package-')));
}

test('显式 Web 普通 ZIP 不签发邀请，重复出包内容和元数据一致，三种入口指向自带域', t => {
  const directory = fixture(t);
  const first = '第一个 入口 $(exit 9).zip';
  const second = '第二个入口.zip';
  for (const output of [first, second]) {
    const result = python(directory, [script, ...web, '--output', output]);
    assert.equal(result.status, 0);
    assert.ok(result.stdout.includes('普通浏览器入口'));
    assert.ok(!result.stdout.includes('#invite='));
  }
  const root = 'https://share.example.test:44318/';
  checkEntries(archiveAt(directory, first), root, root);
  assert.ok(readFileSync(join(directory, first)).equals(readFileSync(join(directory, second))));
  assert.deepEqual(readdirSync(directory).sort(), [first, second].sort());
});

test('替换入口限定为独立 HTTPS Origin，拒绝换行、查询、路径、用户信息和现有文件', t => {
  const directory = fixture(t);
  const output = join(directory, 'input.zip');
  const invalid = [
    'http://example.test:4318', 'https://user@example.test', 'https://example.test/not-root',
    'https://example.test/?', 'https://example.test/#invite=synthetic-not-a-real-token',
    'https://example.test\r\nURL=https://other.test', 'https://example.test\\@other.test',
    'https://example.test:65536', 'https://center.example.invalid:0443', 'https://center.example.invalid:44318',
    'https://127.1', 'https://[::1]extra',
  ];
  for (const origin of invalid) {
    const rejected = python(directory, [script, '--web', '--output', output, '--origin', origin]);
    assert.equal(rejected.status, 2);
    assert.ok(!rejected.stderr.includes('synthetic-not-a-real-token'));
    assert.equal(existsSync(output), false);
  }
  assert.equal(python(directory, [script, '--web', '--output', output]).status, 2);
  for (const origin of ['https://www.center.example.invalid', 'https://center.example.invalid.',
    'https://center.example.invalid:4443', 'https://example.org']) {
    for (const mode of ['--desktop', '--web']) {
      assert.equal(python(directory, [script, mode, '--output', output, '--origin', origin]).status, 2);
      assert.equal(existsSync(output), false);
    }
  }
  const accepted = python(directory, [script, '--web', '--output', output, '--origin', 'HTTPS://Example.Test:0443/']);
  assert.equal(accepted.status, 0);
  checkEntries(archiveAt(directory, output), 'https://example.test/', 'https://example.test/');
  const before = readFileSync(output);
  const state = join(directory, 'confirmed state');
  const invitation = ['--directory', state, '--operator', '合成操作员', '--confirm-full-workspace'];
  assert.equal(python(directory, [script, '--output', output, ...invitation]).status, 1);
  assert.ok(before.equals(readFileSync(output)));
  const dangling = join(directory, '已有链接.zip');
  const untouched = join(directory, '未创建.zip');
  symlinkSync(untouched, dangling);
  assert.equal(python(directory, [script, '--output', dangling, ...invitation]).status, 1);
  assert.equal(existsSync(untouched), false);
  assert.equal(existsSync(state), false);
  assert.equal(python(directory, [script, '--output', untouched, ...invitation.slice(0, -1)]).status, 2);
  assert.equal(existsSync(state), false);
  assert.equal(existsSync(untouched), false);
  checkNoStagingFiles(directory);
});

test('个性化 ZIP 通过真实 access 签发，在合成目录单次激活，并可执行回执中的撤销命令', t => {
  const directory = fixture(t);
  const state = join(directory, "运营者 O'Brien $(exit 9) 数据");
  const label = "-合成 O'Brien $(exit 9) 操作员";
  const output = '主播邀请 01.zip';
  const root = 'https://share.example.test:44318/';
  const result = python(directory, [script, ...web, '--output', output,
    '--directory', state, '--operator=' + label, '--confirm-full-workspace']);
  assert.equal(result.status, 0, '打包工具应通过管道完成实际签发');
  const archive = archiveAt(directory, output);
  const url = archive.mac.URL;
  const prefix = root + 'join#invite=';
  assert.ok(typeof url === 'string' && url.startsWith(prefix));
  const token = url.slice(prefix.length);
  assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(token));
  checkEntries(archive, url, root);
  assert.ok(archive.readme.includes('只在要开通的设备和浏览器激活一次'));
  assert.ok(!archive.readme.includes(token));
  assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
  assert.ok(!result.stdout.includes('#invite=') && !result.stderr.includes('#invite='));
  assert.ok(result.stdout.includes('整个共享中台的业务数据与现有账户操作'));
  const access = openSharedAccess(state);
  try {
    const [grant] = access.list();
    assert.equal(access.list().length, 1);
    assert.equal(grant.label, label);
    assert.ok(result.stdout.includes(`授权编号 ${grant.id}`));
    assert.ok(result.stdout.includes(new Date(grant.expiresAt).toISOString()));
    const activated = access.redeem(token);
    assert.ok(activated, '邀请须由真实 access 验证并兑换');
    assert.deepEqual(access.authorize(activated.session), {id: grant.id, label});
    assert.ok(access.redeem(token) === null, '邀请只能兑换一次');
    const command = result.stdout.split('撤销此授权的命令\n')[1];
    assert.ok(command);
    const revoked = python(directory, ['-c', 'import shlex, subprocess, sys\n'
      + 'sys.exit(subprocess.run(shlex.split(sys.stdin.read()), env={}).returncode)'], command);
    assert.equal(revoked.status, 0);
    assert.deepEqual(JSON.parse(revoked.stdout), {revoked: true});
    assert.equal(access.authorize(activated.session), null);
  } finally {
    access.close();
  }
  checkNoStagingFiles(directory);
});

test('默认和显式桌面普通包一致，单页内联界面和严格 CSP 指向 443 设备入口', t => {
  const directory = fixture(t);
  const first = '默认入口.zip';
  const explicit = '显式桌面入口.zip';
  assert.equal(python(directory, [script, '--output', first]).status, 0);
  assert.equal(python(directory, [script, '--desktop', '--output', explicit]).status, 0);
  assert.ok(readFileSync(join(directory, first)).equals(readFileSync(join(directory, explicit))));
  const check = `
from base64 import b64encode
from hashlib import sha256
from html import unescape
import os, re, stat, sys, zipfile

assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode) == 0o600
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.namelist() == ['打开投放中台.html', 'README.txt']
    assert archive.testzip() is None
    assert all(info.external_attr >> 16 == 0o100600 for info in archive.infolist())
    page = archive.read('打开投放中台.html').decode('utf-8')
    readme = archive.read('README.txt').decode('utf-8')
    assert 'data-base="https://center.example.invalid/ai-ocean-share/device"' in page
    assert 'data-grant="" data-invitation="" data-invitation-expiry=""' in page
    assert ':44318' not in page and ':44318' not in readme
    assert 'src="/app.js"' not in page and 'href="/style.css"' not in page
    assert '<a href="" aria-current="page">' in page
    assert '<meta name="referrer" content="no-referrer">' in page
    assert '<span id="connect" class="meta" role="status">' in page
    assert "mutate('connect'" not in page
    assert 'Mac 和 Windows' in readme and '接收方只需浏览器' in readme
    policy = unescape(re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', page)[1])
    assert "default-src 'none'" in policy and "connect-src https://center.example.invalid;" in policy
    assert 'unsafe-inline' not in policy and 'unsafe-eval' not in policy
    for directive, tag in [('script-src', '<script type="module">'), ('style-src', '<style>')]:
        code = page.split(tag, 1)[1].split('</' + directive.split('-')[0] + '>', 1)[0]
        hash = b64encode(sha256(code.encode('utf-8')).digest()).decode('ascii')
        assert f"{directive} 'sha256-{hash}'" in policy
`;
  assert.equal(python(directory, ['-c', check, first]).status, 0, '默认桌面 ZIP、内联资源和 CSP 应自洽');
  assert.deepEqual(readdirSync(directory).sort(), [first, explicit].sort());
});

test('实际桌面邀请在存储或解密预检失败时发出零次兑换请求', {
  skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线 Chromium 验收', timeout: 60_000,
}, async t => {
  const {url, access} = desktopFixture(t, '合成存储受限操作员');
  const browser = await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  t.after(() => browser.close());
  for (const fault of ['storage', 'decrypt']) {
    const page = await browser.newPage();
    await page.addInitScript(current => {
      if (current === 'storage') {
        Storage.prototype.setItem = () => { throw new DOMException('Fixture: blocked storage', 'QuotaExceededError'); };
      } else {
        SubtleCrypto.prototype.decrypt = async () => { throw new DOMException('Fixture: blocked decrypt', 'OperationError'); };
      }
    }, fault);
    let remoteRequests = 0;
    await page.route('**/*', route => {
      if (route.request().url() === url) return route.continue();
      remoteRequests++;
      return route.abort();
    });
    await page.goto(url);
    await page.getByText(/浏览器无法保存此文件的会话/u).waitFor();
    await page.getByRole('button', {name: '重试激活'}).click();
    await page.getByText(/浏览器无法保存此文件的会话/u).waitFor();
    assert.equal(remoteRequests, 0);
    assert.equal(await page.locator('#desktop-workbench').isVisible(), false);
    assert.equal(access.list()[0].redeemedAt, null);
    await page.close();
  }
});

test('实际桌面包可手动重试兑换，密封会话拒绝篡改与文件迁移，ChatGPT 连接只读', {
  skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线 Chromium 验收', timeout: 75_000,
}, async t => {
  const {directory, file, url, access} = desktopFixture(t, '合成离线桌面操作员');
  const copy = join(directory, '另一份打开投放中台.html');
  writeFileSync(copy, readFileSync(file));
  const copyUrl = pathToFileURL(copy).href;
  const browser = await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  t.after(() => browser.close());
  const cors = {'Access-Control-Allow-Origin': 'null'};
  let redemptions = 0;
  let apiRequests = 0;
  let connectionRequests = 0;
  let invitation, exchange;
  async function openPage() {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => {
      const request = route.request();
      const address = request.url();
      if (address === url || address === copyUrl) return route.continue();
      if (address === deviceBase + '/redeem' && request.method() === 'POST') {
        if (++redemptions === 1) return route.abort();
        invitation = request.postDataJSON()?.token;
        exchange = access.redeem(invitation);
        return route.fulfill({status: exchange ? 200 : 401, headers: cors, json: exchange ?? {}});
      }
      if (address.startsWith(deviceBase + '/api/')) {
        apiRequests++;
        if (new URL(address).pathname.endsWith('/connect')) connectionRequests++;
        if (new URL(address).pathname === '/ai-ocean-share/device/api/state') {
          const session = request.headers().authorization?.slice('Bearer '.length);
          const authorized = access.authorize(session);
          const json = {anchors: [], accounts: [], csrf: '合成 CSRF', connection: {connected: false, sharing: false}};
          return route.fulfill({status: authorized ? 200 : 401, headers: cors, json: authorized ? json : {}});
        }
      }
      return route.abort();
    });
    return page;
  }

  const page = await openPage();
  await page.addInitScript(() => {
    let prerendering = true;
    Object.defineProperty(document, 'prerendering', {get: () => prerendering});
    window.finishPrerenderFixture = () => {
      prerendering = false;
      document.dispatchEvent(new Event('prerenderingchange'));
    };
    window.fixtureWrites = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      window.fixtureWrites.push([key, value]);
      return setItem.call(this, key, value);
    };
  });
  await page.goto(url);
  await page.getByText(/工作台将在显示时打开/u).waitFor();
  assert.equal(redemptions, 0, '预呈现期间不应发出请求');
  await page.evaluate(() => window.finishPrerenderFixture());
  await page.getByText(/连接恢复后可手动重试激活/u).waitFor();
  assert.equal(redemptions, 1);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('button', {name: '重试激活'}).click();
  const connect = page.getByRole('status').filter({hasText: '请在中台 Mac 登录 ChatGPT'});
  await connect.waitFor();
  assert.equal(await page.getByRole('button', {name: /ChatGPT/u}).count(), 0);
  await connect.dispatchEvent('click');
  assert.equal(page.context().pages().length, 1);
  assert.equal(connectionRequests, 0);
  assert.equal(redemptions, 2, '网络故障后仅在点击时重试一次');

  const {stored, writes} = await page.evaluate(() => ({stored: Object.entries(localStorage), writes: window.fixtureWrites}));
  assert.equal(stored.length, 1);
  assert.ok(exchange, '真实离线授权库已完成一次性兑换');
  const [[key, value]] = stored;
  assert.ok(key.includes(access.list()[0].id));
  const ivs = [];
  for (const [writtenKey, writtenValue] of writes) {
    assert.ok([invitation, exchange.session].every(credential => !writtenKey.includes(credential) && !writtenValue.includes(credential)),
      '本地存储及预检均不应写入明文凭据');
    const sealed = JSON.parse(writtenValue);
    assert.deepEqual(Object.keys(sealed).sort(), ['ciphertext', 'iv', 'version']);
    assert.equal(sealed.version, 1);
    assert.equal(sealed.iv.length, 16);
    ivs.push(sealed.iv);
  }
  assert.equal(ivs.length, 3, '首次尝试和手动重试各预检一次，成功后写入会话');
  assert.equal(new Set(ivs).size, ivs.length, '每次加密使用不同 IV');
  await page.close();

  const modified = JSON.parse(value);
  modified.ciphertext = (modified.ciphertext.startsWith('A') ? 'B' : 'A') + modified.ciphertext.slice(1);
  const previousRequests = apiRequests;
  for (const [target, record] of [[url, JSON.stringify(modified)], [copyUrl, value]]) {
    const rejected = await openPage();
    // Reproduce a browser partition that shares storage between different file: paths.
    await rejected.addInitScript(({key, record}) => localStorage.setItem(key, record), {key, record});
    await rejected.goto(target);
    await rejected.getByText(/无法验证本地会话/u).waitFor();
    assert.equal(await rejected.locator('#desktop-workbench').isVisible(), false);
    await rejected.close();
  }
  assert.equal(apiRequests, previousRequests, '任一来源的密文无效时不应发出 API 请求');
  assert.equal(redemptions, 2, '本地密文验证失败时不应再次兑换邀请');
});

test('个性化 ZIP 发布遇到同名竞争时保留获胜文件，仅撤销本次签发', t => {
  const directory = fixture(t);
  const state = join(directory, '合成中台');
  const output = join(directory, '并发输出.zip');
  const label = '同名合成操作员';
  const access = openSharedAccess(state);
  try {
    const other = access.issue(label);
    const race = `
import os, runpy, sys
publish = os.link
def concurrent_link(source, target, **options):
    with open(target, 'xb') as winner:
        winner.write(b'other process')
    return publish(source, target, **options)
os.link = concurrent_link
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
`;
    const result = python(directory, ['-c', race, script, '--output', output,
      '--directory', state, '--operator', label, '--confirm-full-workspace']);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(output, 'utf8'), 'other process');
    const own = access.list().filter(grant => grant.id !== other.id);
    assert.equal(own.length, 1);
    assert.ok(own[0].revokedAt);
    assert.ok(result.stderr.includes(`已撤销本次授权 ${own[0].id}`));
    assert.ok(!result.stderr.includes('#invite='));
    assert.ok(access.redeem(other.token), '同标签的其他邀请仍应可激活');
    checkNoStagingFiles(directory);
  } finally {
    access.close();
  }
});

test('签发进程异常回执包含合成凭据时，只使用其中唯一授权编号回滚', t => {
  const directory = fixture(t);
  const state = join(directory, '异常回执状态');
  const output = join(directory, '异常回执.zip');
  const malformed = `
import json, runpy, subprocess, sys
run = subprocess.run
sys.argv.pop(0)
other_id = sys.argv.pop(1)
def unexpected_output(command, *args, **options):
    result = run(command, *args, **options)
    if command[2] == 'issue':
        invitation = json.loads(result.stdout)
        result.stdout += (json.dumps({'id': other_id}) + '\\n').encode('ascii')
        result.stdout += ('/join#invite=' + invitation['token'] + '\\n').encode('ascii')
        result.returncode = 1
    return result
subprocess.run = unexpected_output
runpy.run_path(sys.argv[0], run_name='__main__')
`;
  const access = openSharedAccess(state);
  try {
    const other = access.issue('已存在的合成操作员');
    const result = python(directory, ['-c', malformed, script, other.id, '--output', output,
      '--directory', state, '--operator', '异常合成操作员', '--confirm-full-workspace']);
    assert.equal(result.status, 1);
    assert.equal(existsSync(output), false);
    assert.ok(!result.stdout, '异常退出时标准输出应为空');
    assert.ok(!result.stderr.includes('#invite=') && !/[A-Za-z0-9_-]{43}/u.test(result.stderr));
    const own = access.list().filter(grant => grant.id !== other.id);
    assert.equal(own.length, 1);
    assert.ok(own[0].revokedAt);
    assert.ok(result.stderr.includes(`已撤销本次授权 ${own[0].id}`));
    assert.ok(access.redeem(other.token), '诊断行中出现的其他授权仍应可激活');
  } finally {
    access.close();
  }
  checkNoStagingFiles(directory);
});
