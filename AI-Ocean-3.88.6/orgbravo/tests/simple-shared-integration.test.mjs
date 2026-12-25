import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, generateKeyPairSync, sign, X509Certificate} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {createServer as createHttpsServer, request as httpsRequest} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {serveSimple} from '../src/simple/server.mjs';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';
import {serveSharedGateway} from '../src/simple/shared-center-gateway.mjs';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const account = {company: 'orgalpha', accountId: '900000000000000321'};
const statePath = '/api/state?view=center';
const joinPath = '/join/redeem';
const devicePrefix = '/ai-ocean-share';
const desktopEntry = '打开投放中台.html';
const run = promisify(execFile);

function createLoopbackServer(handler) {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  function der(tag, ...fields) {
    const body = Buffer.concat(fields);
    const n = body.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  }
  const seq = (...fields) => der(0x30, ...fields);
  const oid = value => der(6, Buffer.from(value, 'hex'));
  const time = offset => der(0x18, Buffer.from(new Date(Date.now() + offset).toISOString()
    .slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = seq(der(0x31, seq(oid('550403'), der(12, Buffer.from('127.0.0.1')))));
  const algorithm = seq(oid('2a8648ce3d040302'));
  const san = seq(oid('551d11'), der(4, seq(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const data = seq(der(0xa0, der(2, Buffer.from([2]))), der(2, Buffer.from([1])), algorithm, name,
    seq(time(-60_000), time(3_600_000)), name, publicKey.export({format: 'der', type: 'spki'}), der(0xa3, seq(san)));
  const cert = seq(data, algorithm, der(3, Buffer.from([0]), sign('sha256', data, privateKey)));
  const key = Buffer.from(privateKey.export({type: 'pkcs8', format: 'pem'}));
  try {
    return createHttpsServer({cert: new X509Certificate(cert).toString(), key}, handler);
  } finally {
    key.fill(0);
  }
}

function httpsCall(origin, path, {headers, input} = {}) {
  const options = {method: input === undefined ? 'GET' : 'POST', headers, agent: false, rejectUnauthorized: false};
  return new Promise((resolve, reject) => {
    const http = httpsRequest(new URL(path, origin), options, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({status: response.statusCode, headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8')}));
    });
    http.once('error', reject);
    http.setTimeout(5_000, () => http.destroy(new Error('本地 HTTPS 请求超时')));
    http.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

const ok = response => {
  assert.ok(response.status >= 200 && response.status < 300, `预计请求成功，收到 HTTP ${response.status}`);
  return response;
};
const denied = ({status, body}) => {
  assert.ok(status >= 400 && status < 500, `预计请求被拒，收到 HTTP ${status}`);
  assert.ok(!body.includes(account.accountId), '错误正文不应包含中台账号');
};
const json = response => JSON.parse(ok(response).body);
const requestHeaders = origin => ({Origin: origin, 'Content-Type': 'application/json'});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-shared-integration-'));
  const accessDirectory = join(directory, 'access');
  const deviceRequests = [];
  let access, app, gateway, https, connectCalls = 0;
  t.after(async () => {
    try {
      if (https?.listening) {
        const closed = new Promise(resolve => https.close(resolve));
        https.closeAllConnections();
        await closed;
      }
      await gateway?.close();
    } finally {
      try { await app?.close(); }
      finally {
        access?.close();
        await rm(directory, {recursive: true, force: true});
      }
    }
  });
  app = await serveSimple({
    port: 0, directory: join(directory, 'center'), bridgeFactory: () => null, closedAdPlatform: {},
    sources: {
      listAccounts: async () => ({accounts: [{...account, name: '共享验收账户'}], errors: {}}),
      checkAccess: async scope => scope.company === account.company && scope.accountId === account.accountId,
      captureApi: async () => null,
      captureBrowser: async () => null,
      close() {},
    },
    ai: {
      status: async () => ({connected: false, sharing: false}),
      async begin() { connectCalls++; return {pending: true}; },
      close() {},
    },
    preferences: {read: () => ({}), close() {}},
  });
  access = openSharedAccess(accessDirectory);
  // Model the local HTTP hop from the TLS terminator. Chromium negotiates HTTPS
  // itself and handles Secure cookies, redirects, Origin and Fetch Metadata.
  https = createLoopbackServer((req, res) => {
    const device = req.url.startsWith(devicePrefix + '/device/');
    const target = device ? req.url.slice(devicePrefix.length) : req.url;
    const headers = req.headers;
    let observation;
    if (device) {
      const auth = headers.authorization;
      const bearer = typeof auth === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/u.test(auth) ?
        createHash('sha256').update(auth).digest('hex') : null;
      observation = {method: req.method, path: target.split('?')[0], bearer, origin: headers.origin,
        client: headers['x-ai-ocean-client'], cookie: headers.cookie !== undefined,
        conditional: headers['if-none-match'] !== undefined,
        requestMethod: headers['access-control-request-method'],
        requestHeaders: headers['access-control-request-headers']?.split(',').map(header => header.trim()) ?? []};
      deviceRequests.push(observation);
    }
    const upstream = httpRequest({hostname: '127.0.0.1', port: new URL(gateway.url).port,
      path: target, method: req.method, headers}, reply => {
      if (observation) Object.assign(observation, {
        status: reply.statusCode, setCookie: reply.headers['set-cookie'] !== undefined,
        allowOrigin: reply.headers['access-control-allow-origin'],
        allowCredentials: reply.headers['access-control-allow-credentials'],
        exposed: reply.headers['access-control-expose-headers'] ?? '',
      });
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.once('error', error => res.destroy(error));
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => {
    https.once('error', reject);
    https.listen(0, '127.0.0.1', resolve);
  });
  const origin = `https://127.0.0.1:${https.address().port}`;
  gateway = await serveSharedGateway({directory: accessDirectory, origin, port: 0,
    upstreamPort: Number(new URL(app.url).port)});
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(app.url + statePath, {signal: AbortSignal.timeout(5_000)});
    const state = await response.json();
    if (response.ok && !state.directory.loading && state.accounts.some(row => row.accountId === account.accountId)) {
      return {
        origin, access, accessDirectory, directory, deviceRequests, localUrl: app.url, connectCalls: () => connectCalls,
        call: (path, options) => httpsCall(origin, path, options),
      };
    }
    await delay(20);
  }
  assert.fail('本机中台未加载合成账户');
}

function operate(f, cookie) {
  return {
    state: async () => json(await f.call(statePath, {headers: {Cookie: cookie}})),
    call: (path, {input, csrf, headers} = {}) => f.call(path, {input, headers: {
      Cookie: cookie, ...(input !== undefined && requestHeaders(f.origin)),
      ...(csrf && {'X-CSRF-Token': csrf}), ...headers,
    }}),
  };
}

async function redeem(f, grant) {
  const response = ok(await f.call(joinPath, {input: {token: grant.token}, headers: requestHeaders(f.origin)}));
  assert.equal(response.headers['set-cookie']?.length, 1);
  const [cookie, ...attributes] = response.headers['set-cookie'][0].split(/;\s*/u);
  assert.match(cookie, /^__Host-[^=]+=[A-Za-z0-9_-]+$/u);
  for (const expected of ['secure', 'httponly', 'samesite=strict', 'path=/']) {
    assert.ok(attributes.some(attribute => attribute.toLowerCase() === expected), `会话 Cookie 缺少 ${expected}`);
  }
  assert.ok(attributes.every(attribute => !/^domain=/iu.test(attribute)));
  return cookie;
}

test('两个邀请共用同一中台账本，匿名、跨站和撤销会话无法读取或写入', {timeout: 20_000}, async t => {
  const f = await fixture(t);
  const grantA = f.access.issue('离线操作员甲');
  const grantB = f.access.issue('离线操作员乙');
  denied(await f.call(statePath));
  denied(await f.call('/api/anchor', {input: {name: '匿名写入', accounts: [account]}, headers: requestHeaders(f.origin)}));

  denied(await f.call(joinPath, {input: {token: grantA.token}, headers: requestHeaders('https://outside.example.invalid')}));
  const cookieA = await redeem(f, grantA);
  const replay = await f.call(joinPath, {input: {token: grantA.token}, headers: requestHeaders(f.origin)});
  denied(replay);
  assert.equal(replay.headers['set-cookie'], undefined);
  const cookieB = await redeem(f, grantB);
  assert.ok(cookieA !== cookieB, '不同操作员应有独立会话');
  const a = operate(f, cookieA);
  const b = operate(f, cookieB);
  const alice = await a.state();
  assert.deepEqual(alice.anchors, []);
  const input = {name: '甲在共享中台登记的主播', accounts: [account]};
  denied(await a.call('/api/anchor', {input}));
  denied(await a.call('/api/anchor', {input, csrf: alice.csrf, headers: {Origin: 'https://outside.example.invalid'}}));
  denied(await a.call('/api/anchor', {input, csrf: alice.csrf, headers: {'Sec-Fetch-Site': 'cross-site'}}));
  assert.deepEqual((await b.state()).anchors, []);

  const saved = json(await a.call('/api/anchor', {input, csrf: alice.csrf})).anchors[0];
  assert.equal(saved.name, input.name);
  assert.deepEqual(saved.accounts, [account]);
  const bob = await b.state();
  assert.equal(bob.anchors[0].id, saved.id);
  const edited = {id: saved.id, revision: saved.revision, name: '乙更新的共享主播', accounts: [account]};
  denied(await b.call('/api/anchor', {input: edited, csrf: alice.csrf}));
  ok(await b.call('/api/anchor', {input: edited, csrf: bob.csrf}));
  const detail = '/api/detail?' + new URLSearchParams({id: saved.id});
  assert.equal(json(await a.call(detail)).anchor.name, edited.name);

  denied(await a.call('/api/connect', {input: {}, csrf: (await a.state()).csrf}));
  assert.equal(f.connectCalls(), 0);
  const localState = await (await fetch(f.localUrl + statePath)).json();
  const localConnect = await fetch(f.localUrl + '/api/connect', {method: 'POST',
    headers: {...requestHeaders(f.localUrl), 'X-CSRF-Token': localState.csrf}, body: '{}'});
  assert.equal(localConnect.status, 200);
  assert.equal(f.connectCalls(), 1, '应证明相同动作在本机中台仍可触发合成连接');

  assert.equal(f.access.revoke(grantA.id), true);
  denied(await a.call(statePath));
  denied(await a.call('/api/anchor', {input, csrf: alice.csrf}));
  const after = await b.state();
  assert.equal(after.anchors[0].name, edited.name);
  ok(await b.call('/api/anchor', {input: {...edited, revision: after.anchors[0].revision, name: '乙在甲撤权后仍可保存'},
    csrf: after.csrf}));
  assert.equal(json(await b.call(detail)).anchor.name, '乙在甲撤权后仍可保存');
});

async function extractDesktopFile(archive, folder) {
  await mkdir(folder);
  await run('python3', ['-ISB', '-c', 'from sys import argv\nfrom zipfile import ZipFile\n' +
    'with ZipFile(argv[1]) as zip_file:\n    assert zip_file.namelist() == [argv[3], "README.txt"]\n' +
    '    zip_file.extractall(argv[2])', archive, folder, desktopEntry], {timeout: 10_000});
  return join(folder, desktopEntry);
}

async function issueDesktopFile(f, operator, folderName) {
  const archive = join(f.directory, folderName + '.zip');
  await run('python3', ['-ISB', fileURLToPath(new URL('../scripts/package-shared-center.py', import.meta.url)),
    '--desktop', '--origin', f.origin, '--output', archive, '--directory', f.accessDirectory,
    '--operator', operator, '--confirm-full-workspace'], {timeout: 10_000});
  const grant = f.access.list().find(item => item.label === operator);
  assert.ok(grant?.id, '打包时应创建该操作员自己的邀请');
  assert.equal(grant.redeemedAt, null);
  return {archive, grant, file: await extractDesktopFile(archive, join(f.directory, folderName))};
}

const deviceRedeem = '/device/redeem';
const deviceState = '/device/api/state';
const deviceAnchor = '/device/api/anchor';

test('可见顶层桌面包从 file: 自动激活，刷新续用、拒绝复制邀请并响应撤权', {
  skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线 Chromium 验收', timeout: 75_000,
}, async t => {
  const f = await fixture(t);
  const alice = await issueDesktopFile(f, '桌面操作员甲', '操作员甲 中文目录');
  const bob = await issueDesktopFile(f, '桌面操作员乙', '操作员乙 中文目录');
  assert.notEqual(alice.grant.id, bob.grant.id);
  const copiedArchive = join(f.directory, '复制的邀请包 三.zip');
  await copyFile(alice.archive, copiedArchive);
  const copied = await extractDesktopFile(copiedArchive, join(f.directory, '复制的邀请包 三'));
  const frameHost = join(dirname(alice.file), '内嵌预览.html');
  await writeFile(frameHost, '<!doctype html><meta charset="utf-8">' +
    '<iframe title="桌面包预览" src="' + encodeURIComponent(desktopEntry) + '"></iframe>');
  const localFiles = new Set([alice.file, bob.file, copied, frameHost].map(file => pathToFileURL(file).href));

  const browser = await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  t.after(() => browser.close());
  const errors = [];
  let unexpectedRequests = 0;
  async function device() {
    const context = await browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'});
    // Playwright routing handles Chromium's OPTIONS itself. Observe requests
    // without interception so the real browser and loopback gateway run CORS.
    context.on('request', request => {
      const address = request.url();
      if (!localFiles.has(address) && new URL(address).origin !== f.origin) unexpectedRequests++;
    });
    return context;
  }
  async function pageIn(context) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(12_000);
    return page;
  }
  function reply(page, route, method, status) {
    return page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === f.origin && url.pathname === devicePrefix + route &&
        response.request().method() === method && response.status() === status;
    });
  }
  async function openFile(page, file) {
    await page.bringToFront();
    await page.goto(pathToFileURL(file).href);
    assert.equal(page.url(), pathToFileURL(file).href);
  }
  const accepted = (path, method) => f.deviceRequests.filter(item => item.path === path && item.method === method &&
    item.status >= 200 && item.status < 300);
  const redeemed = () => f.deviceRequests.filter(item => item.path === deviceRedeem && item.method === 'POST');
  const grantState = grant => f.access.list().find(item => item.id === grant.id);
  const getLocalRecord = (page, grant) => page.evaluate(id =>
    Object.entries(localStorage).find(([key]) => key.includes(id)), grant.id);

  async function assertSealedSession(page, response, grant) {
    const {session} = await response.json();
    const {token} = response.request().postDataJSON();
    assert.ok(typeof session === 'string' && session.length === 43);
    assert.ok(typeof token === 'string' && token.length === 43);
    assert.deepEqual(f.access.authorize(session), {id: grant.id, label: grant.label});
    const entries = await page.evaluate(() => ({local: Object.entries(localStorage), tab: Object.entries(sessionStorage)}));
    assert.equal(entries.local.filter(([key]) => key.includes(grant.id)).length, 1,
      '浏览器应保存此邀请对应的会话记录');
    assert.ok([...entries.local, ...entries.tab].flat().every(value => !value.includes(session) && !value.includes(token)),
      '浏览器存储的所有键和值都不应包含 Bearer 或一次性邀请明文');
    return createHash('sha256').update('Bearer ' + session).digest('hex');
  }

  async function openInvitation(page, invitation) {
    const [exchange] = await Promise.all([
      reply(page, deviceRedeem, 'POST', 200), reply(page, deviceState, 'GET', 200), openFile(page, invitation.file),
    ]);
    assert.deepEqual(await page.evaluate(() => ({topLevel: window.top === window,
      protocol: location.protocol, visibility: document.visibilityState})),
    {topLevel: true, protocol: 'file:', visibility: 'visible'});
    await page.getByRole('tab', {name: '主播消耗中台'}).waitFor();
    assert.ok(grantState(invitation.grant).redeemedAt);
    return assertSealedSession(page, exchange, invitation.grant);
  }

  const deviceA = await device();
  const preview = await pageIn(deviceA);
  await openFile(preview, frameHost);
  const embedded = preview.frameLocator('iframe');
  await embedded.locator('#desktop-status').waitFor();
  await embedded.locator('#desktop-workbench').waitFor({state: 'hidden'});
  await embedded.locator('#desktop-config').waitFor({state: 'detached'});
  assert.equal(f.deviceRequests.length, 0, '嵌入预览不应发出兑换请求或预检');
  assert.equal(grantState(alice.grant).redeemedAt, null);
  await preview.close();

  // Headless tab visibility varies by window manager. Use a hidden document
  // fixture here and leave the actual top-level activation unmodified.
  const hidden = await pageIn(deviceA);
  await hidden.addInitScript(() => {
    Object.defineProperties(document, {
      visibilityState: {get: () => 'hidden'},
      hidden: {get: () => true},
    });
  });
  await openFile(hidden, alice.file);
  await hidden.locator('#desktop-config').waitFor({state: 'detached'});
  await hidden.locator('#desktop-workbench').waitFor({state: 'hidden'});
  assert.equal(f.deviceRequests.length, 0, '隐藏文档不应发出兑换请求或预检');
  assert.equal(grantState(alice.grant).redeemedAt, null);
  await hidden.close();

  const a = await pageIn(deviceA);
  const sessionA = await openInvitation(a, alice);
  const [, recordA] = await getLocalRecord(a, alice.grant);
  await a.getByText('请在中台 Mac 登录 ChatGPT', {exact: true}).waitFor();
  assert.equal(await a.getByRole('button', {name: '连接 ChatGPT', exact: true}).count(), 0);
  await a.getByRole('button', {name: '绑定广告户', exact: true}).click();
  const name = '桌面包保存的离线主播';
  async function displayedId(page, anchorName = name) {
    const button = page.getByRole('button', {name: anchorName, exact: true});
    await button.waitFor();
    return button.evaluate(element => element.closest('[data-anchor]').dataset.anchor);
  }
  const aliceEditor = a.locator('#anchor-form');
  await aliceEditor.getByLabel('主播名称', {exact: true}).fill(name);
  await aliceEditor.getByRole('checkbox', {name: new RegExp(account.accountId, 'u')}).check();
  await Promise.all([reply(a, deviceAnchor, 'POST', 200), aliceEditor.getByRole('button', {name: '保存', exact: true}).click()]);
  await a.getByRole('button', {name: '编辑 ' + name}).waitFor();
  const [saved] = accepted(deviceAnchor, 'POST');
  assert.equal(saved?.bearer, sessionA, '保存应经过甲的桌面 Bearer 会话');
  assert.equal(redeemed().length, 1);

  await a.reload();
  const id = await displayedId(a);
  assert.ok(id, '刷新后应保留原来保存的主播');
  await a.close();
  const reopened = await pageIn(deviceA);
  await openFile(reopened, alice.file);
  assert.equal(await displayedId(reopened), id);
  assert.ok(accepted(deviceState, 'GET').every(item => item.bearer === sessionA), '刷新和重开同一文件应沿用原会话');
  assert.equal(redeemed().length, 1, '刷新和重开不应重新兑换');
  await reopened.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === f.origin && url.pathname === devicePrefix + deviceState &&
      [200, 304].includes(response.status()) && response.request().headers()['if-none-match'];
  });
  assert.ok(f.deviceRequests.some(item => item.path === deviceState && item.conditional && [200, 304].includes(item.status)),
    '桌面应用应能使用跨源响应中的 ETag 轮询');

  const copyContext = await device();
  const copiedPage = await pageIn(copyContext);
  await Promise.all([reply(copiedPage, deviceRedeem, 'POST', 401), openFile(copiedPage, copied)]);
  await copiedPage.getByText(/邀请已过期、已使用或已撤销/u).waitFor();
  await copiedPage.locator('#desktop-workbench').waitFor({state: 'hidden'});
  assert.equal(redeemed().filter(item => item.status === 200).length, 1);
  assert.deepEqual(await copyContext.cookies(f.origin), []);
  await copyContext.close();

  const deviceB = await device();
  const b = await pageIn(deviceB);
  const sessionB = await openInvitation(b, bob);
  assert.notEqual(sessionA, sessionB, '第二份桌面包应获得独立的 Bearer 会话');
  assert.equal(await displayedId(b), id);

  await reopened.bringToFront();
  const nextRead = reply(reopened, deviceState, 'GET', 401);
  assert.equal(f.access.revoke(alice.grant.id), true);
  await nextRead;
  const expiredNotice = reopened.getByText(/会话已到期或被撤销/u);
  await expiredNotice.waitFor();
  await reopened.locator('#desktop-workbench').waitFor({state: 'hidden'});
  await reopened.reload();
  await expiredNotice.waitFor();
  assert.equal(redeemed().length, 3, '撤权后重开不应重新兑换');
  assert.ok(grantState(alice.grant).revokedAt);
  assert.equal(grantState(bob.grant).revokedAt, null);
  await b.bringToFront();
  await b.reload();
  assert.equal(await displayedId(b), id);
  await b.getByRole('tab', {name: '主播与广告户'}).click();
  await b.getByRole('button', {name: '编辑 ' + name}).click();
  const editedName = '甲撤权后乙更新的离线主播';
  const bobEditor = b.locator('#anchor-form');
  await bobEditor.getByLabel('主播名称', {exact: true}).fill(editedName);
  await Promise.all([reply(b, deviceAnchor, 'POST', 200), bobEditor.getByRole('button', {name: '保存', exact: true}).click()]);
  await b.getByRole('tab', {name: '主播消耗中台'}).click();
  assert.equal(await displayedId(b, editedName), id);
  assert.equal(redeemed().length, 3, '刷新第二份文件也不应重新兑换');
  assert.deepEqual(f.deviceRequests.filter(item => item.path === deviceAnchor && item.method === 'POST')
    .map(item => item.bearer), [sessionA, sessionB], '两次显式保存应分别使用对应授权的独立会话');

  const [keyB, recordB] = await getLocalRecord(b, bob.grant);
  const invalidNotice = b.getByText(/无法验证本地会话/u);
  async function rejectModifiedRecord(record) {
    const requestCount = f.deviceRequests.length;
    await b.evaluate(([key, value]) => localStorage.setItem(key, value), [keyB, record]);
    await b.reload();
    await invalidNotice.waitFor();
    await b.locator('#desktop-workbench').waitFor({state: 'hidden'});
    assert.equal(f.deviceRequests.length, requestCount, '本地验证失败时不能发出会话或兑换请求');
  }
  await rejectModifiedRecord(recordA);
  const tampered = JSON.parse(recordB);
  const firstCharacter = tampered.ciphertext[0] === 'A' ? 'B' : 'A';
  tampered.ciphertext = firstCharacter + tampered.ciphertext.slice(1);
  await rejectModifiedRecord(JSON.stringify(tampered));
  await b.evaluate(([key, value]) => localStorage.setItem(key, value), [keyB, recordB]);
  await b.reload();
  assert.equal(await displayedId(b, editedName), id);

  const preflights = f.deviceRequests.filter(item => item.method === 'OPTIONS');
  assert.ok(preflights.some(item => item.status === 204 && item.path === deviceAnchor && item.requestMethod === 'POST' &&
    ['authorization', 'x-ai-ocean-client', 'x-csrf-token'].every(header => item.requestHeaders.includes(header))),
    'Chrome 应实际发出有效的跨源保存预检。已观察到 ' + JSON.stringify(preflights.map(item =>
      [item.path, item.status, item.requestMethod, item.requestHeaders])));
  assert.ok(accepted(deviceState, 'GET').some(item => /\betag\b/iu.test(item.exposed)));
  assert.ok(f.deviceRequests.every(item => item.origin === 'null' && !item.cookie),
    '桌面请求应从 file: 发出且不携带 Cookie');
  assert.ok(f.deviceRequests.filter(item => item.status !== undefined).every(item => !item.setCookie &&
    item.allowOrigin === 'null' && item.allowCredentials === undefined), '设备响应应授权 file: CORS，并禁止携带凭据');
  assert.ok(f.deviceRequests.filter(item => item.method !== 'OPTIONS').every(item => item.client === 'desktop-v1'));
  assert.deepEqual(await deviceA.cookies(f.origin), []);
  assert.deepEqual(await deviceB.cookies(f.origin), []);
  assert.equal(unexpectedRequests, 0, '桌面包应只读取本地入口并访问合成 HTTPS 网关');
  assert.deepEqual(errors, []);
});

test('Chromium 使用真实本地 HTTPS 激活，快捷方式重开、刷新和双端可见性', {
  skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线 Chromium 验收', timeout: 60_000,
}, async t => {
  const f = await fixture(t);
  const browser = await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  t.after(() => browser.close());
  const pageErrors = [];
  async function separateDevice() {
    const context = await browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'});
    await context.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
    return context;
  }
  async function openPage(context) {
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
    return page;
  }
  const a = await openPage(await separateDevice());
  const deviceB = await separateDevice();
  const grantA = f.access.issue('浏览器操作员甲');
  const grantB = f.access.issue('浏览器操作员乙');
  const invite = grant => f.origin + '/join#invite=' + grant.token;
  const dashboard = page => page.getByRole('tab', {name: '主播消耗中台'});
  const redeemResponse = page => page.waitForResponse(response => new URL(response.url()).pathname === joinPath &&
    response.request().method() === 'POST');
  const readState = page => page.evaluate(async path => {
    const result = await fetch(path);
    return {status: result.status, value: await result.json()};
  }, statePath);

  const hashes = [];
  await a.route('**' + joinPath, async route => {
    hashes.push(await a.evaluate(() => location.hash));
    await route.continue();
  });
  const activationA = redeemResponse(a);
  await a.goto(invite(grantA));
  assert.ok((await activationA).ok());
  await dashboard(a).waitFor();
  assert.equal(a.url(), f.origin + '/');
  assert.deepEqual(hashes, [''], '发送兑换 POST 时地址栏应已清除邀请');
  const [sessionA] = await a.context().cookies(f.origin);
  assert.match(sessionA.name, /^__Host-/u);
  assert.ok(sessionA.secure && sessionA.httpOnly && sessionA.sameSite === 'Strict' && sessionA.path === '/');
  assert.ok(!(await a.evaluate(() => document.cookie)).includes(sessionA.name));

  await a.goto(invite(grantA));
  await dashboard(a).waitFor();
  assert.equal(a.url(), f.origin + '/');
  assert.ok((await a.context().cookies(f.origin)).some(cookie => cookie.name === sessionA.name &&
    cookie.value === sessionA.value), '重开原快捷方式应继续使用原会话');
  await a.reload();
  await dashboard(a).waitFor();
  assert.equal((await readState(a)).status, 200);

  const replayPage = await openPage(deviceB);
  const replayB = redeemResponse(replayPage);
  await replayPage.goto(invite(grantA));
  assert.ok(!(await replayB).ok());
  assert.equal(new URL(replayPage.url()).hash, '');
  assert.deepEqual(await deviceB.cookies(f.origin), []);
  assert.ok((await readState(replayPage)).status >= 400);
  await replayPage.close();

  const b = await openPage(deviceB);
  const activationB = redeemResponse(b);
  await b.goto(invite(grantB));
  assert.ok((await activationB).ok());
  await dashboard(b).waitFor();
  const [sessionB] = await b.context().cookies(f.origin);
  assert.ok(sessionA.value !== sessionB.value, '两个浏览器上下文应得到不同的会话');

  const name = '从甲浏览器保存的离线主播';
  await a.getByRole('button', {name: '绑定广告户', exact: true}).click();
  await a.getByLabel('主播名称').fill(name);
  await a.getByRole('checkbox', {name: new RegExp(account.accountId, 'u')}).check();
  await a.getByRole('button', {name: '保存', exact: true}).click();
  await a.getByRole('button', {name: '编辑 ' + name}).waitFor();
  await b.reload();
  await b.getByRole('button', {name, exact: true}).waitFor();
  const seenByA = (await readState(a)).value.anchors[0];
  const seenByB = (await readState(b)).value.anchors[0];
  assert.equal(seenByB.name, name);
  assert.equal(seenByB.id, seenByA.id);

  assert.equal(f.access.revoke(grantA.id), true);
  assert.ok((await readState(a)).status >= 400);
  assert.equal((await readState(b)).status, 200);
  assert.deepEqual(pageErrors, []);
});
