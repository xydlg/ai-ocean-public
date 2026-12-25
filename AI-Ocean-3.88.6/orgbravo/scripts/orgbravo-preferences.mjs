import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createCenterClock } from '../src/orgbravo/center-time.mjs';
import { centerState } from '../src/orgbravo/client-center.mjs';
import { centerConnection, clientHost, clientVersion, readClientConfig } from '../src/orgbravo/client-config.mjs';
import { createClientWorkspace } from '../src/orgbravo/client-workspace.mjs';
import { readJson, secureHeaders } from '../src/orgbravo/client.mjs';
import { clientError } from '../src/orgbravo/client-analysis.mjs';

const home = port => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>主播配置 · 企业乙投放工作台</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/workspace.css">
<link rel="stylesheet" href="/preferences.css">
<script type="module" src="/main.js"></script>
</head>
<body>
<header class="topbar pref-topbar"><div class="topbar-inner">
<div class="brand"><span class="brand-mark" aria-hidden="true">乙</span>
<span class="brand-name">企业乙 <span>${clientVersion}</span></span><span class="brand-product">投放工作台</span></div>
<a href="http://127.0.0.1:${port}/">返回工作台</a></div></header>
<main class="workspace"><section class="panel wb-page"><div id="preferences"></div></section></main>
</body></html>`;

const main = `import { mount } from '/preferences.js';
const signal = new AbortController().signal;
async function request(domain, request) {
  const reply = await fetch('/api/workspace', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', 'x-orgbravo': '2.0' }, body: JSON.stringify({ domain, request }) });
  const response = await reply.json();
  if (!reply.ok || response.ok !== true) throw Object.assign(new Error(response.error || '请重新读取配置。'), { status: reply.status });
  return response.data;
}
mount(document.getElementById('preferences'), { signal, request });`;

export function preferenceWorkspace({ centerUrl, token, directory, storageBinding }) {
  const connection = centerConnection(centerUrl, token, storageBinding);
  if (!connection) throw new Error('请先配置本机工作台。');
  connection.clock = createCenterClock({ localNow: Date.now, monotonicNow: () => performance.now() });
  const readState = (scope, signal) => centerState(connection, signal, scope);
  return createClientWorkspace({ connection, directory, readState });
}

export async function startPreferences(config, port) {
  const workspace = preferenceWorkspace(config);
  const resources = new Map([['/', ['text/html', home(config.port)]], ['/main.js', ['text/javascript', main]]]);
  resources.set('/directory-coverage.mjs', ['text/javascript', await readFile(new URL('../src/orgbravo/directory-coverage.mjs', import.meta.url))]);
  for (const file of ['style.css', 'workspace.css', 'preferences.css', 'preferences.js']) {
    const type = file.endsWith('.css') ? 'text/css' : 'text/javascript';
    resources.set('/' + file, [type, await readFile(new URL('../src/orgbravo/web/' + file, import.meta.url))]);
  }
  let origin;
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000 }, async (req, res) => {
    secureHeaders(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      if (!origin || req.headersDistinct.host?.length !== 1 || 'http://' + req.headers.host !== origin) {
        throw clientError(403, '请使用本机地址。');
      }
      if (req.method === 'GET' && resources.has(req.url)) {
        const [type, content] = resources.get(req.url);
        return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(content);
      }
      if (req.method !== 'POST' || req.url !== '/api/workspace') throw clientError(404, '页面不存在。');
      const body = await readJson(req, res, origin);
      if (body.domain !== 'preferences') throw clientError(403, '仅支持主播配置。');
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
      const result = await workspace.dispatch(body, signal, req.headersDistinct);
      res.end(JSON.stringify(result));
    } catch (error) {
      const status = error.status || 500;
      res.writeHead(status).end(JSON.stringify({ error: status === 500 ? '请重新读取并核对配置。' : error.message }));
    }
  });
  server.maxConnections = 32;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, clientHost, resolve);
  });
  origin = 'http://' + clientHost + ':' + server.address().port;
  return { server, origin };
}

if (import.meta.main) {
  process.umask(0o077);
  if (process.argv.length > 2) throw new Error('请直接启动主播配置。');
  const config = readClientConfig(process.env.AI_OCEAN_PUBLIC_20_CONFIG);
  const { origin } = await startPreferences(config, 4338);
  console.log(origin);
}
