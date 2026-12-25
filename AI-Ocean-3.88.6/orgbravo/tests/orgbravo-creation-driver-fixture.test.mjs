import {hash, randomBytes} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createCreationDriver} from '../src/orgbravo/creation-driver.mjs';

export async function installCreationFixture(t, {directory, accountId, awemeId, budgetFen = 20000, bidFen = 5000,
  edition = 'standard', templateId = 'one', now = Date.now, budgetLimitFen = Infinity, bidLimitFen = Infinity}) {
  if (edition !== 'standard') throw new Error('隔离智擎驱动仅接受智擎项目');
  const modules = join(directory, 'closed-ad-drivers');
  await mkdir(modules, {mode: 0o700, recursive: true});
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE projects (
    id INTEGER PRIMARY KEY, operation TEXT UNIQUE, account TEXT, aweme TEXT, budget INTEGER, bid INTEGER, enabled INTEGER
  ) STRICT;
  CREATE TABLE rejections (operation TEXT PRIMARY KEY, account TEXT NOT NULL) STRICT`);
  const insert = db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?,0)');
  const reject = db.prepare('INSERT INTO rejections VALUES (?,?)');
  const rejected = db.prepare('SELECT 1 FROM rejections WHERE operation=? AND account=?');
  const byId = db.prepare('SELECT * FROM projects WHERE id=? AND account=?');
  const byKey = db.prepare('SELECT * FROM projects WHERE operation=? AND account=?');
  const rows = () => db.prepare('SELECT CAST(id AS TEXT) id,operation,account,aweme,budget,bid,enabled FROM projects ORDER BY id').all();
  for (const statement of [byId, byKey]) statement.setReadBigInts(true);
  const scope = {company: 'orgbravo', accountId, edition};
  const state = {pending: false, lostReceipt: false, calls: []};
  const approval = {id: templateId, awemeId, budgetFen, bidFen};
  const revision = hash('sha256', JSON.stringify([scope, approval]));
  const card = {...scope, ...approval, name: '企业乙隔离模板', revision, ready: true, budgetMode: 'BUDGET_MODE_DAY'};
  const token = randomBytes(24).toString('hex');
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.headers.authorization !== token) return response.writeHead(403).end();
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      const {action, requestKey, layer, id, parentId} = input;
      if (Object.keys(scope).some(key => scope[key] !== input[key])) return response.writeHead(403).end();
      state.calls.push(action);
      const send = value => response.end(JSON.stringify(value));
      if (action === 'catalog') return send({capabilities: {...scope, evidence: 'local-sqlite',
        verifiedAt: new Date(now() - 1000), expiresAt: new Date(now() + 60_000),
        canCreate: true, readById: true, reconcileByKey: true, closedOnCreate: true}, templates: [card]});
      if (input.templateId !== templateId || input.templateRevision !== revision) return response.writeHead(409).end();
      if (action === 'prepare') await state.prepareWait;
      if (action === 'prepare') return send({...scope, templateId, templateRevision: revision, awemeId, budgetFen,
        bidFen, enabled: false, status: 'ready', layers: ['project'], sourceIds: [], closedOnCreate: true,
        readById: true, reconcileByKey: true});
      if (layer !== 'project' || parentId !== null) return response.writeHead(409).end();
      const target = {...scope, layer, parentId};
      if (action === 'readLayer') {
        await state.readWait;
        const row = byId.get(id, accountId);
        if (state.pending || !row) return response.writeHead(503).end();
        return send({...target, id: String(row.id), status: 'present', source: 'readback', complete: true,
          observedAt: now(), enabled: !!row.enabled, awemeId: row.aweme, budgetFen: Number(row.budget),
          bidFen: row.bid === null ? null : Number(row.bid), budgetMode: 'BUDGET_MODE_DAY'});
      }
      if (action === 'createLayer') {
        if (input.enabled !== false || input.awemeId !== awemeId || input.budgetFen !== budgetFen ||
            input.bidFen !== bidFen) return response.writeHead(409).end();
        if (budgetFen > budgetLimitFen) reject.run(requestKey, accountId);
        else insert.run(900719925474199300n + BigInt(rows().length), requestKey, accountId, awemeId, budgetFen, bidFen);
        if (state.unexpectedEnabled) db.prepare('UPDATE projects SET enabled=1 WHERE operation=?').run(requestKey);
        if (state.lostReceipt) return response.destroy();
      } else if (action !== 'reconcileCreate' || state.lostReceipt) return response.writeHead(503).end();
      const source = action === 'createLayer' ? 'create_response' : 'request_receipt';
      if (rejected.get(requestKey, accountId)) return send({...target, requestKey, status: 'rejected', source});
      const row = byKey.get(requestKey, accountId);
      if (!row) return response.writeHead(404).end();
      return send({...target, requestKey, id: String(row.id), status: 'created', platformRequestId: 'trace-' + row.id, source});
    } catch { response.writeHead(409).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const source = `
    export async function run(input, {checkAllowed}) {
      if (input.action === 'createLayer' && (!await checkAllowed() || input.bidFen > ${bidLimitFen})) {
        return {...input, source:'create_response', status:'not_sent'};
      }
      const reply = await fetch('http://127.0.0.1:${server.address().port}/', {method:'POST', redirect:'error',
        headers:{authorization:'${token}'}, body:JSON.stringify(input)});
      if (!reply.ok) throw new Error();
      return reply.json();
    }`;
  const filename = join(modules, 'orgbravo-' + accountId + '-standard.mjs');
  await writeFile(filename, source, {mode: 0o600});
  const config = {version: 1, mode: 'execute', accounts: [{...scope, verifiedDriver: {sha256: hash('sha256', source)},
    templates: [{...approval, reviewedRevision: revision}]}]};
  const configure = () => writeFile(join(directory, 'creation.json'), JSON.stringify(config), {mode: 0o600});
  await configure();
  const driver = createCreationDriver({directory, now});
  const [template] = await driver.list({accountId, awemeId, edition});
  if (!template) throw new Error('隔离智擎模板未通过审核校验');
  return {driver, template, state, rows, db, config, configure, filename, card};
}
