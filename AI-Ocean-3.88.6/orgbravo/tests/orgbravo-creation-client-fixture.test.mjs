import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {issuer, resource, shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {startClient} from '../src/orgbravo/client.mjs';

export async function startCreationDevice(t, {centerUrl, token, now, model = 'local-creation'}) {
  assert.match(centerUrl, /^http:\/\/127\.0\.0\.1:\d+\/?$/u);
  const directory = await mkdtemp(join(tmpdir(), 'td-create-client-'));
  const inputs = [], errors = [], gates = new Set();
  const refresh = randomUUID(), waits = new Map();
  let access = randomUUID();
  let decision = 'hold', client;
  const server = createServer((req, res) => serve(req, res).catch(error => {
    errors.push(error);
    res.destroy();
  })).listen(0, '127.0.0.1');
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    for (const gate of waits.values()) gate.resume.resolve();
    await client?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  function pause(path) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    waits.set(path, {entered, resume});
    return {entered: entered.promise, release: () => { waits.delete(path); resume.resolve(); }};
  }
  function pauseRenewal() {
    const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
    try {
      db.prepare("UPDATE registrations SET session=json_set(session,'$.expires',?,'$.refresh',?)")
        .run(now() + 10_000, refresh);
    } finally { db.close(); }
    return pause('/api/accounts/oauth/token');
  }
  async function serve(req, res) {
    const gate = waits.get(req.url);
    if (gate) {
      gate.entered.resolve();
      await gate.resume.promise;
    }
    if (req.url === '/api/accounts/oauth/token') {
      assert.equal(req.method, 'POST');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), refresh);
      access = randomUUID();
      return res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        access_token: access, refresh_token: randomUUID(), token_type: 'bearer', expires_in: 3600, scope: shareScope}));
    }
    assert.equal(req.headers.authorization, 'Bearer ' + access);
    if (req.url === '/v1/models' && req.method === 'GET') {
      return res.writeHead(200, {'Content-Type': 'application/json'})
        .end(JSON.stringify({models: [{slug: model, visibility: 'list'}]}));
    }
    assert.equal(req.url, '/v1/responses');
    assert.equal(req.method, 'POST');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.model, model);
    assert.equal(body.input.length, 1);
    assert.equal(body.input[0].role, 'user');
    inputs.push(JSON.parse(body.input[0].content));
    const output = ['hold', 'create'].includes(decision)
      ? {text: JSON.stringify({action: decision, ...(decision === 'create' && {index: 1})})} : decision;
    await Promise.all([...gates].map(gate => gate.promise));
    const event = item => 'data: ' + JSON.stringify(item) + '\n\n';
    res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(
      event({type: 'response.output_text.delta', delta: JSON.stringify(output)}) + event({type: 'response.completed'}));
  }
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  function chatFetch(address, options) {
    const endpoint = new URL(address);
    assert.ok([resource + '/models', resource + '/responses', issuer + '/api/accounts/oauth/token'].includes(endpoint.href));
    return fetch(url + endpoint.pathname, {...options, redirect: 'error'});
  }
  const login = createChatGPT({directory, now, fetch: chatFetch});
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  try {
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)').run('local', 'local',
      'local@example.invalid', JSON.stringify({access, refresh: null, scopes: [shareScope], expires: now() + 3_600_000}));
    db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('local');
  } finally {
    db.close();
    login.close();
  }

  const open = () => startClient({directory, centerUrl, token, port: 0, now, chatFetch});
  async function restart() {
    await client?.close();
    client = await open();
  }

  async function post(body, expected = 200, path = '/api/creation', origin = client.url) {
    const response = await fetch(origin + path, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {Origin: origin, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const text = await response.text();
    assert.ok(!text.includes(access) && !text.includes(token));
    assert.equal(response.status, expected, text.slice(0, 256));
    return JSON.parse(text);
  }

  function pauseDecision() {
    const gate = Promise.withResolvers();
    gates.add(gate);
    return () => { gates.delete(gate); gate.resolve(); };
  }

  async function waitForDecision(count = 1) {
    const deadline = Date.now() + 5000;
    while (inputs.length < count) {
      if (Date.now() > deadline) assert.fail('等待本机模型请求超时');
      await delay(10);
    }
    return inputs[count - 1];
  }

  await restart();
  return {get client() { return client; }, post, inputs, directory, model, restart, pauseDecision, waitForDecision, chatFetch,
    open, pauseRenewal, pauseCatalog: () => pause('/v1/models'),
    setDecision(value) { decision = value; }};
}
