import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {createServer as createHttp} from 'node:http';
import {createServer as createUnix} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {AsyncLocalStorage} from 'node:async_hooks';
import {channel} from 'node:diagnostics_channel';

function setting(name, fallback, min, max) {
  const value = process.env[name] ?? String(fallback);
  if (!/^(?:0|[1-9][0-9]{0,4})$/u.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(name + ' 须为 ' + min + ' 至 ' + max + ' 的十进制整数');
  }
  return Number(value);
}

const total = setting('TD_TOTAL_SCALE', 2000, 4, 4096);
const live = setting('TD_LIVE_SCALE', 100, 1, Math.min(total - 1, 1023));
const managed = setting('TD_MANAGED_SCALE', 0, 0, live);
const crmEnabled = setting('TD_CRM_SCALE', 0, 0, 1);
const policyEnabled = setting('TD_POLICY_SCALE', 0, 0, 1);
const duration = setting('TD_DURATION_SEC', 780, 10, 3600);
const deviceCount = setting('TD_DEVICE_SCALE', Math.min(20, total - 1), 2, Math.min(64, total - 1));
if (policyEnabled) {
  assert.ok(crmEnabled && managed && deviceCount >= 3, '正式权限验收须启用合成 CRM、托管户和至少三台设备');
  assert.ok(total <= 304 && live <= 30 && deviceCount <= 20 && duration <= 480, '正式权限验收超出指定规模');
}
assert.ok(Math.ceil((total - 1) / deviceCount) < 1024, '请增加设备数量，每台设备最多授权 1024 户');
const entry = 'deploy/orgbravo-v2/acceptance/transport-scale.test.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const company = '示例乙企业有限公司';
const organization = '9600000000000000001';
const id = (prefix, index) => prefix + String(index).padStart(15, '0');
const sorted = list => [...list].sort();
const unique = list => new Set(list).size;
const raw = value => JSON.rawJSON(value);
const beijing = at => new Date(at + 28_800_000).toISOString().slice(0, 19).replace('T', ' ');
const round = value => Math.round(value * 10) / 10;
const p95 = times => round([...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]);

function isolated() {
  const program = String.raw`
from pathlib import Path
import runpy, shutil, socket, subprocess, sys

runner = runpy.run_path('scripts/test-offline.py')
node, python = Path(sys.argv[1]).resolve(), Path(sys.executable).resolve()
entry = Path(sys.argv[2])
with runner['test_directory']() as base:
    env, fixtures = runner['setup'](base, node, python)
    source, outside, audit = base/'src', base/'host-fixture', base/'guard.log'
    (source/entry).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(entry, source/entry)
    prefix = runner['sandbox_command'](base, node, python, (), False)
    def invoke(*args, output=None):
        return subprocess.run([*prefix, str(node), *args], env=env, cwd=source,
                              stdin=subprocess.DEVNULL, stdout=output).returncode
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as ipc:
        ipc.bind(str(outside/'ipc'))
        ipc.listen(1)
        status = invoke('scripts/check-offline.mjs', str(outside), str(base/'run'), output=subprocess.DEVNULL)
    if status or audit.read_text() != 'blocked ego-browser\n':
        raise SystemExit('离线沙箱自检失败')
    audit.write_text('')
    env.update(dict(zip(('TD_TOTAL_SCALE','TD_LIVE_SCALE','TD_DURATION_SEC','TD_DEVICE_SCALE','TD_MANAGED_SCALE','TD_CRM_SCALE','TD_POLICY_SCALE'), sys.argv[3:])))
    status = invoke(str(entry), '--isolated')
    if audit.stat().st_size or any((outside/key).read_text() != value for key,value in fixtures.items()):
        raise SystemExit('检测到宿主访问')
if base.exists():
    raise SystemExit('临时隔离目录清理失败')
raise SystemExit(status if status >= 0 else 128-status)
`;
  const result = spawnSync('python3', ['-ISB', '-c', program, process.execPath, entry,
    ...[total, live, duration, deviceCount, managed, crmEnabled, policyEnabled].map(String)], {
    cwd: root, stdio: 'inherit', env: {PATH: process.env.PATH, LANG: 'en_US.UTF-8'},
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function systemdIsolated() {
  if (process.platform !== 'linux') throw new Error('--systemd-isolated 仅适用于 Linux');
  if (process.getuid() === 0 || process.geteuid() === 0) throw new Error('隔离验收禁止使用 root');
  if (!/^[0-9a-f]{32}$/u.test(process.env.INVOCATION_ID ?? '')) {
    throw new Error('缺少有效的 systemd 服务调用标识');
  }
  const interfaces = await readdir('/sys/class/net');
  if (interfaces.length !== 1 || interfaces[0] !== 'lo') throw new Error('隔离网络只能包含回环接口 lo');
  const status = await readFile('/proc/self/status', 'utf8');
  if (!/^NoNewPrivs:[ \t]+1[ \t]*$/mu.test(status)) throw new Error('隔离验收须启用 NoNewPrivileges');

  process.umask(0o077);
  const base = await mkdtemp('/tmp/td-transport-');
  try {
    const home = join(base, 'home');
    const temporary = join(base, 'tmp');
    for (const directory of [base, home, temporary]) {
      if (directory !== base) await mkdir(directory, {mode: 0o700});
      const info = await stat(directory);
      assert.ok(info.isDirectory() && info.uid === process.geteuid() && (info.mode & 0o777) === 0o700);
    }
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, {HOME: home, TMPDIR: temporary, TZ: 'UTC', LANG: 'C.UTF-8',
      OCEANENGINE_TEST_PROJECT_DIR: resolve(root)});
    assert.equal(tmpdir(), temporary);
    assert.deepEqual(await readdir(home), []);
    assert.deepEqual(await readdir(temporary), []);
    await test('企业乙真实时钟传输层持续验收', {timeout: (duration + 90) * 1000}, run);
    assert.deepEqual(await readdir(temporary), []);
    assert.deepEqual(await readdir(home), []);
  } finally {
    await rm(base, {recursive: true, force: true});
    await assert.rejects(stat(base), {code: 'ENOENT'});
  }
}

function makeData(started) {
  const peers = Math.min(total - live, 1024 - live, 7, Math.ceil(live / 2));
  const accounts = Array.from({length: total}, (_, i) => {
    const paying = i >= total - live;
    const linked = i < peers;
    const anchor = linked ? total - live + i % live : i;
    return {index: i, accountId: id('930', i), name: '企业乙合成户' + i, paying, linked, anchor,
      aweme: id('931', anchor), roomId: id('932', anchor), anchorId: id('933', anchor),
      host: '合成主播' + anchor, project: id('934', i), parent: id('935', i), unit: id('936', i),
      task: id('937', i), standardMaterial: id('938', i), marketingMaterial: id('939', i),
      fen: paying ? 1500 + i : 0,
      get current() { return paying ? this.fen + Math.floor((Date.now() - started) / 60_000) * 10_000 : 0; }};
  });
  const shared = accounts.at(-1);
  const related = accounts.filter(row => row.paying || row.linked);
  const roomAccounts = Map.groupBy(related, row => row.roomId);
  const required = new Set(related);
  const extra = Math.max(0, total - 1 - (deviceCount - 1) * 1023);
  const reserved = [...related, ...accounts.filter(row => !required.has(row))]
    .filter(row => row !== shared).slice(0, extra);
  const owner = new Set([...related, ...reserved]);
  const exclusive = new Set(reserved);
  const distributed = accounts.filter(row => row !== shared && !exclusive.has(row));
  // 同号户分给不同设备，防止等距分配恰好把两户分在一起，遗漏部分授权校验。
  for (const peer of related.filter(row => row.linked)) {
    const left = distributed.indexOf(peer);
    const right = distributed.indexOf(accounts[peer.anchor]);
    if (left < 0 || right < 0 || left % (deviceCount - 1) !== right % (deviceCount - 1)) continue;
    const other = distributed.findIndex((row, index) => !required.has(row) && index % (deviceCount - 1) !== right % (deviceCount - 1));
    if (other >= 0) [distributed[left], distributed[other]] = [distributed[other], distributed[left]];
  }
  const devices = Array.from({length: deviceCount}, (_, i) => {
    const token = randomBytes(32).toString('hex');
    let assigned = i === 0 ? [...owner] :
      [...distributed.filter((_, index) => index % (deviceCount - 1) === i - 1), shared];
    if (policyEnabled && i === deviceCount - 1) assigned = accounts;
    if (policyEnabled && i === 1) assigned = roomAccounts.get(shared.roomId);
    const accountIds = assigned.map(row => row.accountId);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const scope = new Set(accountIds);
    assert.equal(accountIds.length, scope.size);
    assert.ok(scope.size <= 1024);
    const denied = accounts.find(row => !scope.has(row.accountId))?.accountId ?? id('930', total);
    const focus = assigned.find(row => row.paying).accountId;
    return {token, scope, denied, focus, grant: {id: 'transport-' + i, accountIds, tokenHash}};
  });
  assert.equal(unique(devices.flatMap(d => d.grant.accountIds)), total);
  assert.ok(related.every(row => devices[0].scope.has(row.accountId)));
  if (managed) {
    devices[0].grant.controlAccountIds = accounts.slice(total - managed).map(row => row.accountId);
    devices[0].focus = devices[0].grant.controlAccountIds[0];
  }
  if (policyEnabled) {
    devices[1].grant.controlAccountIds = [shared.accountId];
    for (const device of devices) device.grant.expiresAt = started + (duration + 300) * 1000;
  }
  return {accounts, devices, roomAccounts, byId: new Map(accounts.map(row => [row.accountId, row])),
    hosts: new Map(accounts.filter(row => row.paying).map(row => [row.host, row]))};
}

function page(query, field, rows) {
  const {page, page_size} = query.has('page_info') ? JSON.parse(query.get('page_info')) :
    {page: Number(query.get('page')), page_size: Number(query.get('page_size'))};
  assert.ok(Number.isInteger(page_size) && page_size > 0 && page_size <= 100);
  const total_page = Math.ceil(rows.length / page_size);
  assert.ok(Number.isInteger(page) && page >= 1 && page <= Math.max(1, total_page));
  return {page_info: {page, page_size, total_page, total_number: rows.length},
    [field]: rows.slice((page - 1) * page_size, page * page_size)};
}

const amount = fen => raw((fen / 100).toFixed(2));

function checkSpend(row, value) {
  assert.ok(Number.isSafeInteger(value) && value >= row.fen && value <= row.current);
  assert.equal((value - row.fen) % 10_000, 0);
}

function orderReply(query, data, started) {
  const queries = JSON.parse(query.get('rows'));
  const cutoffs = query.has('cutoffs') ? JSON.parse(query.get('cutoffs')) : undefined;
  assert.ok(Array.isArray(queries) && queries.length > 0 && queries.length <= 64);
  assert.ok(cutoffs === undefined || Array.isArray(cutoffs) && cutoffs.length === queries.length);
  const asOf = Date.now();
  const rows = queries.map((item, index) => {
    const row = data.hosts.get(item.name);
    assert.ok(row);
    assert.deepEqual(item, {name: row.host, from: started, to: null});
    const through = cutoffs?.[index] ?? null;
    assert.ok(through === null || Number.isSafeInteger(through) && through >= started && through <= asOf);
    // 首次快照将末单放在截止边界，后续扫描仍沿用同一批业务时间。
    row.lastOrderAt ??= Math.min(through ?? asOf, asOf - 1);
    let count = 0, matched = 0;
    for (let i = 0; i <= row.index; i++) {
      const at = started + Math.floor(i * (row.lastOrderAt - started) / row.index);
      if (at < item.from || at >= asOf) continue;
      count++;
      if (through !== null && at < through) matched++;
    }
    assert.equal(count, row.index + 1);
    return {...item, partial: false, count, ...(through !== null && {basis: {through, count: matched}})};
  });
  return {rows, asOf, partial: false};
}

function orderSample(data, accounts, host, from) {
  const entries = data.roomAccounts.get(host.roomId).map(row => {
    const {rooms} = accounts.get(row.accountId);
    const sample = rooms.rows.find(item => item.roomId === host.roomId);
    if (crmEnabled && (!sample || rooms.failures)) return null;
    assert.ok(sample);
    assert.equal(sample.startedAt, from);
    assert.equal(sample.observedAt, rooms.at);
    checkSpend(row, sample.reportedSpendFen);
    return sample;
  });
  if (entries.some(item => !item)) return null;
  const firstAt = Math.min(...entries.map(item => item.observedAt));
  const through = Math.max(...entries.map(item => item.observedAt));
  const spendFen = entries.reduce((sum, item) => sum + item.reportedSpendFen, 0);
  return through - firstAt > 60_000 ? null : {firstAt, through, spendFen};
}

const crmPath = '/api/example/orders/orgbravo-data/query';
const products = ['SN00000001-001', 'SN00000001-002'];
const dayStart = at => Date.parse(beijing(at).slice(0, 10) + 'T00:00:00+08:00');

function payments(data, started) {
  const hosts = new Map(), orderNames = {}, orderAnchorIds = {};
  const events = [];
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const interval = Math.max(20_000, Math.ceil((duration + 2) * 1000 / 88));
  for (const host of data.hosts.values()) {
    const name = '企业乙合成业务主播' + host.index;
    const anchor = id('940', host.index);
    orderNames[host.aweme] = name;
    orderAnchorIds[anchor] = name;
    hosts.set(name, host);
    const binding = digest(['td-order-binding-v1', false, true, name, anchor]);
    host.orderKey = digest(['td-room-orders-v2', host.roomId, host.aweme, host.anchorId, started,
      sorted(data.roomAccounts.get(host.roomId).map(row => row.accountId)), JSON.stringify([name, started, null]), binding]);
    host.payments = [];
    for (let i = 0; i <= 88; i++) {
      const at = started + i * interval - (i ? host.index % 20 * 500 : 0);
      if (at > started + (duration + 2) * 1000) break;
      const received = at + (i % 5 === 1 ? 85_000 : i ? host.index % 7 * 500 : 0);
      const item = {at, received, name, anchor, number: host.index + '-' + i, product: products[i % 2]};
      host.payments.push(item);
      events.push(item);
      if (i === 0) events.push({...item, received: received + 500, duplicate: true});
    }
  }
  assert.ok(events.length <= 100_000);
  events.sort((a, b) => b.received - a.received);
  return {hosts, orderNames, orderAnchorIds, events};
}

function paymentRow({at, received, anchor, name, number, product, duplicate}) {
  return {id: 'event-' + number + (duplicate ? '-copy' : ''), source_system: 'orgbravo_crm',
    product_sn: product, business_status: 0,
    external_user_id: 'user-' + anchor, order_no: 'order-' + number,
    order_time: new Date(at).toISOString(), received_at: new Date(received).toISOString(),
    order_detail: {operation: {anchorId: raw(anchor), anchorName: name}}};
}

function paid(host, from, through, asOf) {
  let count = 0;
  for (const item of host.payments) {
    if (item.received < asOf && item.at >= from && item.at < through) count++;
  }
  return count;
}

async function localCrm(data, started, directory, address) {
  const {createServerOrders} = await import('../../../src/orgbravo/server-orders.mjs');
  const {hosts, orderNames, orderAnchorIds, events} = payments(data, started);
  const tokenFile = join(directory, 'synthetic-order.token');
  const token = randomBytes(32).toString('hex');
  await writeFile(tokenFile, token + '\n', {mode: 0o400, flag: 'wx'});
  const info = await stat(tokenFile);
  assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid() && (info.mode & 0o777) === 0o400);
  const scans = new Map();
  let peak = 0, pages = 0, historyPages = 0, histories = 0, restored = 0, unavailable = 0;
  let range;
  async function serve(req, res) {
    assert.equal(req.method, 'POST');
    assert.equal(req.socket.remoteAddress, '127.0.0.1');
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    const {page, page_size} = body;
    const from = Date.parse(body.received_from), asOf = Date.parse(body.received_to);
    const today = dayStart(asOf), history = from < today;
    assert.ok(asOf > started && asOf <= Date.now());
    assert.equal(from, history ? dayStart(started) : today);
    assert.deepEqual(body, {page, page_size: 100, received_from: new Date(from).toISOString(),
      received_to: new Date(asOf).toISOString(), product_sns: products});
    if (!scans.has(asOf)) {
      assert.equal(history, false);
      scans.set(asOf, {batches: 0, repeats: 0, names: new Set()});
      peak = Math.max(peak, [...scans.keys()].filter(value => asOf - value < 600_000).length);
      assert.ok(peak <= 8, '任意 600 秒内发起的 CRM 扫描超过 8 次');
    }
    const scan = scans.get(asOf);
    if (!range || range.from !== from || range.asOf !== asOf) {
      const key = history ? 'history' : 'today';
      assert.ok(!scan[key], '同一 CRM 收件窗口被重新扫描');
      if (history) histories++;
      const rows = events.filter(item => item.received >= from && item.received < asOf);
      const size = Math.max(1, Math.ceil(rows.length / page_size));
      range = {from, asOf, rows, size, pages: 0, expected: size > 1 ? 2 * size : size};
      scan[key] = range;
    }
    assert.equal(page, range.pages % range.size + 1);
    assert.ok(++range.pages <= range.expected, '同一 CRM 收件窗口出现多余分页请求');
    pages++;
    if (history) historyPages++;
    const items = range.rows.slice((page - 1) * page_size, page * page_size).map(paymentRow);
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({success: true, data: {
      page, page_size, total: range.rows.length, has_more: page * page_size < range.rows.length, items}}));
    if (range.pages === range.expected) range.rows = null;
  }
  function fetchImpl(target, init) {
    const endpoint = new URL(target);
    assert.equal(endpoint.pathname, crmPath);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    return fetch(address + crmPath, init);
  }
  const source = createServerOrders({tokenFile, now: Date.now, fetchImpl, orderAnchorIds});

  async function read(queries, signal, cutoffs, accounts) {
    assert.ok(queries.length > 0 && queries.length <= 64);
    const samples = new Map([...hosts].map(([name, host]) => [name, orderSample(data, accounts, host, started)]));
    const result = await source.read(queries, signal, cutoffs);
    const {asOf, rows} = result, scan = scans.get(asOf);
    assert.equal(result.refreshAt, asOf + 80_000);
    assert.ok(scan && !result.partial);
    assert.equal(rows.length, queries.length);
    for (const part of [scan.today, scan.history].filter(Boolean)) assert.equal(part.pages, part.expected);
    scan.samples ??= samples;
    if (queries.some(query => !scan.names.has(query.name))) scan.batches++;
    else scan.repeats++;
    for (const [index, row] of rows.entries()) {
      const host = hosts.get(row.name);
      assert.ok(host);
      assert.deepEqual(queries[index], {name: row.name, from: started, to: null});
      const repeated = scan.names.has(row.name);
      scan.names.add(row.name);
      const latest = samples.get(row.name);
      const late = latest?.through > asOf;
      const sample = late && !repeated ? scan.samples.get(row.name) : latest;
      const through = sample?.through ?? latest?.through ?? null;
      assert.equal(cutoffs?.[index] ?? null, through,
        `CRM 第 ${scan.batches} 批合成户 ${host.index} 截止点有误，快照 ${asOf}，最新采样 ${latest?.through}，快照前采样 ${sample?.through}`);
      if (late && !repeated && sample) restored++;
      if (late && !repeated && !sample) unavailable++;
      assert.deepEqual(row, {...queries[index], count: paid(host, started, asOf, asOf), partial: false,
        ...(sample && through <= asOf && {basis: {through, count: paid(host, started, through, asOf)}})});
      host.samples ??= new Map();
      if (late && repeated) {
        assert.ok(host.samples.has(asOf), '同一快照复查缺少原始采样记录');
      } else {
        host.samples.set(asOf, sample);
      }
    }
    return result;
  }
  function summary() {
    const all = [...scans.values()];
    return {CRM实际扫描次数: scans.size, CRM分页请求数: pages, CRM跨日扫描次数: histories, CRM跨日分页请求数: historyPages,
      CRM每600秒最多扫描次数: peak, CRM多批共享快照数: all.filter(scan => scan.batches > 1).length,
      CRM同快照最多批次: Math.max(0, ...all.map(scan => scan.batches)), CRM同快照最多场次: Math.max(0, ...all.map(scan => scan.names.size)),
      CRM重复核对批次: all.reduce((sum, scan) => sum + scan.repeats, 0),
      CRM后批复用原采样场次: restored, CRM快照前缺采样场次: unavailable};
  }
  function verify() {
    const result = summary();
    assert.ok(result.CRM实际扫描次数 > 0, '未取得真实订单适配器的扫描结果');
    assert.equal(result.CRM同快照最多场次, live, '未在同一份 CRM 快照覆盖全部在播场次');
    assert.ok(result.CRM同快照最多批次 >= Math.ceil(live / 64));
    return result;
  }
  return {serve, read, close: source.close, summary, verify, options: {nextOrderScanAt: source.nextScanAt, orderNames, orderAnchorIds}};
}

function report(query, row, counters) {
  const topic = query.get('data_topic');
  const dimensions = JSON.parse(query.get('dimensions'));
  const standard = topic === 'STD_BASIC_DATA' || topic === 'STD_MATERIAL_DATA';
  const material = topic === 'STD_MATERIAL_DATA' || topic === 'MATERIAL_DATA';
  const task = dimensions.includes('audience_adjustment_id');
  assert.ok(['STD_BASIC_DATA', 'BASIC_DATA', 'STD_MATERIAL_DATA', 'MATERIAL_DATA'].includes(topic));
  const owner = standard ? 'cdp_project_id' : 'cdp_promotion_id';
  const fields = material ? ['material_id', owner] : task ? [owner, 'audience_adjustment_id'] : [owner];
  assert.deepEqual(dimensions, fields);
  const values = {[owner]: raw(standard ? row.project : row.unit)};
  if (task) values.audience_adjustment_id = raw(row.task);
  if (material) values.material_id = raw(standard ? row.standardMaterial : row.marketingMaterial);
  const key = task ? '溢价报表' : topic;
  counters[key] = (counters[key] ?? 0) + 1;
  const fen = row.paying ? (task ? 123 : standard ? row.current - 500 : 500) : 0;
  return page(query, 'rows', [{dimensions: values, metrics: {
    stat_cost: amount(fen), show_cnt: 600, click_cnt: 30, convert_cnt: 5, game_pay_count: 3,
  }}]);
}

function responseFor(kind, query, data, counters, started) {
  const {accounts, byId} = data;
  if (kind === 'grants') return {list: [{account_name: company, account_id: raw(organization),
    account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true}]};
  if (kind === 'enterprise') {
    assert.equal(query.get('enterprise_organization_id'), organization);
    assert.equal(query.get('account_type'), 'AD');
    assert.equal(query.get('query_type'), 'TRAVERSE');
    const offset = Number(query.get('cursor') ?? 0);
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset < total && offset % 100 === 0);
    return {accounts: accounts.slice(offset, offset + 100).map(row => ({
      account_id: raw(row.accountId), name: row.name, account_type: 'AD',
    })), ...(offset + 100 < total && {cursor: String(offset + 100)})};
  }
  if (kind === 'advertiser' || kind === 'costs') {
    const requested = kind === 'costs' ? query.get('account_ids').slice(1, -1).split(',') :
      JSON.parse(query.get('advertiser_ids'));
    assert.ok(requested.length > 0 && requested.length <= 100 && unique(requested) === requested.length);
    assert.ok(requested.every(key => byId.has(key)), '读取范围外广告户');
    if (kind === 'advertiser') {
      assert.deepEqual(JSON.parse(query.get('fields')), ['id', 'company']);
      return requested.map(key => ({id: raw(key), company}));
    }
    const date = query.get('start_date');
    assert.equal(date, query.get('end_date'));
    assert.ok([beijing(Date.now()), beijing(Date.now() - 24_000)].some(time => time.startsWith(date)));
    return page(query, 'list', requested.map(key => ({
      account_id: raw(key), cost: amount(byId.get(key).current), date,
    })));
  }
  const row = byId.get(query.get('advertiser_id'));
  assert.ok(row, '未授权广告户');
  const advertiser_id = raw(row.accountId);
  if (kind === 'awemes') {
    assert.deepEqual(JSON.parse(query.get('filtering')), {auth_status: ['AUTHRIZED']});
    return page(query, 'list', [{advertiser_id, aweme_id: row.aweme, aweme_name: row.host, auth_status: 'AUTHRIZED'}]);
  }
  if (kind === 'rooms') {
    assert.deepEqual(JSON.parse(query.get('filtering')), {aweme_ids: [row.aweme]});
    return page(query, 'list', row.paying || row.linked ? [{advertiser_id, aweme_id: row.aweme,
      anchor_id: raw(row.anchorId), room_id: raw(row.roomId), anchor_nick: row.host, room_status: 'LIVING',
      room_create_time: beijing(started), fields: {std_ad_cost_amount_td: amount(row.current)}}] : []);
  }
  const ad = {advertiser_id, aweme_id: row.aweme, opt_status: 'ENABLE', budget: amount(100000), cpa_bid: amount(2000)};
  if (kind === 'standard') return page(query, 'list', [{...ad, project_id: raw(row.project),
    name: '合成智擎项目' + row.index, status_first: 'PROJECT_STATUS_DELIVERY_OK'}]);
  if (kind === 'parents') return page(query, 'list', [{...ad, project_id: raw(row.parent)}]);
  if (kind === 'marketing') return page(query, 'list', [{...ad, project_id: raw(row.parent),
    promotion_id: raw(row.unit), promotion_name: '合成标准版单元' + row.index, status_first: 'PROMOTION_STATUS_DELIVERY_OK'}]);
  if (kind === 'tools') {
    assert.equal(query.get('project_ids'), '[' + row.project + ']');
    return {advertiser_id, project_adjust_info: [{project_id: raw(row.project),
      audience_adjust_info: {if_audience: true, quota: 1}}]};
  }
  if (kind === 'audience') {
    assert.equal(query.get('filtering'), '{"project_id":' + row.project + ',"first_status":"ALL_INCLUDE_DELETED"}');
    return page(query, 'list', [{advertiser_id, project_id: raw(row.project), schedule_id: raw(row.task),
      name: '合成溢价任务' + row.index, first_status: 'ADJUSTING', second_status: [],
      delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 25, cpa_bid: amount(2500)},
      audience_type: 'AGE', age_audience: ['AGE_18_23'], budget_mode: 'BUDGET_MODE_SET', budget: amount(50000)}]);
  }
  if (kind === 'report') return report(query, row, counters);
  assert.fail('出现额外接口');
}

function reportTiming({flight, reports, ready, end}) {
  const spans = [0, 0, 0], delayed = [0, 0, 0], gaps = [];
  const first = reports.find(at => at >= ready), last = reports.at(-1);
  let tailIdle = 0, longest = 0, extra = 0, index = 0;
  for (let i = 0; i < flight.length; i++) {
    const {at, count} = flight[i];
    const until = flight[i + 1]?.at ?? end;
    const ms = Math.max(0, until - Math.max(ready, at));
    spans[count] += ms;
    if (count === 2) longest = Math.max(longest, ms);
    if (count === 0 && last !== undefined) tailIdle += Math.max(0, until - Math.max(last, at));
  }
  for (let i = 1; i < reports.length; i++) {
    const previous = reports[i - 1];
    const gap = reports[i] - previous;
    gaps.push(gap);
    extra += Math.max(0, gap - 450);
    if (gap <= 650) continue;
    while (flight[index + 1]?.at <= previous + 650) index++;
    delayed[flight[index].count]++;
  }
  const distribution = values => ({无在途: values[0], 单项: values[1], 双项: values[2]});
  return {目录完成至首报毫秒: first === undefined ? null : round(first - ready),
    末报至下轮目录毫秒: last === undefined ? null : round(end - last),
    末报后无在途明细毫秒: last === undefined ? null : round(tailIdle),
    报表数: reports.length, 报表间隔P95毫秒: gaps.length ? p95(gaps) : null,
    报表最大间隔毫秒: gaps.length ? round(Math.max(...gaps)) : null,
    报表间隔超450毫秒合计毫秒: round(extra), 超650毫秒间隔在第650毫秒的明细数分布: distribution(delayed),
    目录完成后明细在途毫秒: distribution(spans.map(round)), 最长连续双项毫秒: round(longest)};
}

function directoryCycles(leased, byId) {
  const finished = [], latest = new Map();
  const leases = new Map(), reading = new Map();
  let current, sequence = 0, count = 0;
  function lease(id, at, until) {
    leases.set(id, {from: leases.get(id)?.from ?? at, until});
  }
  function begin(time) {
    const at = performance.now();
    if (current) {
      current.end = at;
      current.until = time;
      current.held = new Set(leased);
      finished.push(current);
    }
    current = {sequence: ++sequence, time, at, ready: null, flight: [{at, count}], reports: [],
      updates: [], starts: 0, ends: 0, reads: [...reading.values()]};
  }
  function detail(change, id) {
    count += change;
    if (change > 0) {
      current.starts++;
      const task = {id, begin: Date.now(), end: null};
      reading.set(id, task);
      current.reads.push(task);
    } else {
      current.ends++;
      reading.get(id).end = Date.now();
      reading.delete(id);
    }
    current.flight.push({at: performance.now(), count});
  }
  function published(id, at) {
    // 两秒采样可能跨过目录起点，按落库时刻归入上一周期。
    const cycle = at < current.time ? finished.at(-1) : current;
    cycle.updates.push({id, at, managed: leased.has(id)});
  }
  function refreshes(cycle, start) {
    const order = [], overdue = [];
    let first = 0, managed = 0, ordinary = 0, expired = 0, stale = 0, maxAge = 0;
    function age(id, last, until, completed) {
      maxAge = Math.max(maxAge, until - last);
      const deadline = last + 300_000;
      if (deadline < cycle.time || deadline >= cycle.until || deadline > until) return;
      expired++;
      const task = cycle.reads.find(row => row.id === id && row.begin <= deadline && (row.end === null || deadline < row.end));
      overdue.push([byId.get(id).index, last - start, deadline - start, task ? task.begin - start : null,
        completed ? until - start : null, until - start]);
    }
    for (const {id, at, managed: held} of cycle.updates) {
      const last = latest.get(id);
      // 预刷新可能在本轮采样前已经获准，按落库时点单独标记，保留原有采样统计。
      const grant = leases.get(id);
      order.push([byId.get(id).index, last === undefined ? null : last - start, at - start,
        !!grant && grant.from < at && at < grant.until]);
      if (last === undefined) first++;
      else if (held) managed++;
      else {
        ordinary++;
        age(id, last, at, true);
      }
      latest.set(id, at);
    }
    for (const [id, last] of latest) {
      if (cycle.held.has(id)) continue;
      age(id, last, cycle.until, false);
      if (cycle.until - last >= 300_000) stale++;
    }
    const byTime = (a, b) => a[2] - b[2] || a[0] - b[0];
    console.log('明细顺序', JSON.stringify([cycle.sequence, order.sort(byTime)]));
    if (overdue.length) console.log('普通户明细到期', JSON.stringify([cycle.sequence, overdue.sort(byTime)]));
    return {周期末有效托管数: cycle.held.size, 主投首次明细数: first, 主投托管刷新数: managed,
      主投普通刷新数: ordinary, 普通明细满300秒户次: expired, 周期末普通明细过期户数: stale,
      普通明细最大年龄毫秒: maxAge || null};
  }
  function flush(start) {
    for (const cycle of finished) {
      console.log('目录周期', JSON.stringify({序号: cycle.sequence, 起始秒: round((cycle.time - start) / 1000),
        结束秒: round((cycle.until - start) / 1000), 目录耗时毫秒: round(cycle.ready - cycle.at),
        ...reportTiming(cycle), 周期初在途明细数: cycle.flight[0].count, 发起明细数: cycle.starts,
        结束明细数含中断: cycle.ends, 周期末在途明细数: cycle.flight.at(-1).count, ...refreshes(cycle, start)}));
    }
    finished.length = 0;
  }
  return {begin, ready() { current.ready = performance.now(); }, detail, lease,
    report() { current.reports.push(performance.now()); }, published, flush};
}

function refreshAudit(flags, data, failures) {
  const sources = ['cost', 'rooms', 'detail'];
  const mask = flags.cost | flags.rooms | flags.detail;
  const preparing = new Map(), accepted = new Map();
  function observe(request, response, db) {
    const parts = [];
    request.on('data', chunk => parts.push(chunk));
    response.once('finish', () => {
      try {
        const owner = data.devices[0];
        assert.ok(managed && request.method === 'POST' && request.headers.authorization === 'Bearer ' + owner.token);
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        const [id] = body.accountIds;
        assert.deepEqual(body, {accountIds: [id]});
        const job = preparing.get(id);
        assert.ok(job && owner.grant.controlAccountIds.includes(id) && !job.sent, '刷新超出预检范围或重复发送');
        job.sent = true;
        assert.equal(response.statusCode, 200);
        const row = db.prepare('SELECT revision,pending FROM td_center_account WHERE accountId=?').get(id);
        assert.deepEqual({...row}, {revision: 1, pending: mask});
        accepted.set(id, {pending: mask, startedAt: job.startedAt});
      } catch (error) { failures.push(error); }
    });
  }
  function verify({accountId, revision, pending}, value) {
    const previous = accepted.get(accountId);
    if (!previous) {
      assert.equal(revision, 0);
      assert.equal(pending, 0);
      return;
    }
    assert.equal(revision, 1);
    assert.equal(pending & previous.pending, pending);
    if (pending) assert.ok(preparing.has(accountId));
    for (const source of sources) {
      if (!(pending & flags[source])) {
        assert.ok(value[source].at >= previous.startedAt, '刷新标记已清除，实际采样仍早于本次预检');
      }
    }
    previous.pending = pending;
  }
  return {preparing, accepted, observe, verify};
}

function readAudit(data, paths, time) {
  const names = new Map(Object.entries(paths).map(([kind, path]) => [path, kind]));
  const pending = new Map(), details = new Map(), errors = [], attempts = [];
  const current = new AsyncLocalStorage();
  const report = (topic, dimensions) => dimensions?.includes('audience_adjustment_id') ? '溢价报表' : topic;
  const key = (kind, id, topic) => [kind, id, topic].join('/');

  function track(id, read) {
    const batch = {开始毫秒: time(), 子请求: []};
    details.set(id, [...(details.get(id) ?? []).slice(-1), batch]);
    const work = current.run({batch}, read);
    work.then(result => {
      batch.完成毫秒 = time();
      batch.partial = result.partial;
    }, () => { batch.中断毫秒 = time(); });
    return work;
  }

  function request(get, path, params, signal) {
    const kind = names.get(path);
    const id = params.advertiser_id;
    const topic = report(params.data_topic, params.dimensions);
    const name = key(kind, id, topic);
    const item = {合成户序号: data.byId.get(id)?.index, 接口: kind, 报表: topic, 排队毫秒: time(), 阶段: '发送前'};
    current.getStore()?.batch?.子请求.push(item);
    pending.set(name, item);
    const work = current.run({item}, get, path, params, signal);
    const finish = () => {
      item.结束毫秒 = time();
      if (pending.get(name) === item) pending.delete(name);
    };
    work.then(() => { item.阶段 = '成功'; finish(); }, finish);
    return work;
  }

  function sent(request) {
    if (!request.path.startsWith('/open_api/')) return;
    const {pathname, searchParams: query} = new URL(request.path, 'http://127.0.0.1');
    const kind = names.get(pathname.slice('/open_api/'.length));
    const topic = report(query.get('data_topic'), query.get('dimensions'));
    const item = pending.get(key(kind, query.get('advertiser_id'), topic));
    if (!item) return;
    item.发出毫秒 = time();
    item.复用连接 = request.reusedSocket;
    item.阶段 = '等待响应头';
    const failed = error => {
      if (/^[A-Z_]{2,32}$/u.test(error.code)) item.连接错误 = error.code;
    };
    request.once('error', failed);
    request.once('response', response => {
      item.状态码 = response.statusCode;
      item.阶段 = '读取响应体';
      response.once('error', failed);
      response.once('end', () => { item.阶段 = '校验响应'; });
    });
  }

  function issue({category, code, path}) {
    const item = current.getStore()?.item ?? {接口: names.get(path)};
    Object.assign(item, {失败毫秒: time(), 失败阶段: item.阶段, 分类: category, 错误码: code});
    errors.push(item);
    if (errors.length > 64) errors.shift();
  }

  function transportIssue({path, topic, category, stage, transportCode, headersReceived, reusedSocket, attempt, retrying}) {
    const read = current.getStore()?.item;
    const item = {失败毫秒: time(), 合成户序号: read?.合成户序号, 接口: names.get(path), 报表: read?.报表 ?? topic,
      分类: category, 失败阶段: stage, 传输错误: transportCode,
      收到响应头: headersReceived, 复用连接: reusedSocket, 尝试序号: attempt, 将重试: retrying};
    if (read) (read.失败尝试 ??= []).push(item);
    attempts.push(item);
    if (attempts.length > 64) attempts.shift();
    console.log('只读传输失败', JSON.stringify(item));
  }

  return {track, request, sent, issue, transportIssue, errors, attempts, details, close: () => current.disable()};
}

async function startLocal(t, data, started) {
  const {createOceanTransport, createOrgbravoReadThrottle} = await import('../../../src/orgbravo/ocean-transport.mjs');
  const {orgbravoAppId: appId} = await import('../../../src/orgbravo/spi-protocol.mjs');
  const {createOcean} = await import('../../../src/orgbravo/ocean.mjs');
  const {oceanPaths: paths} = await import('../../../src/orgbravo/ocean-data.mjs');
  const {startCenter} = await import('../../../src/orgbravo/server.mjs');
  const {createLoopbackWriter} = await import('../../../src/orgbravo/writer.mjs');
  const {hasAwemes} = await import('../../../src/orgbravo/center-rooms.mjs');
  const {flags} = await import('../../../src/orgbravo/center-store.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'tds-'));
  const socketPath = join(directory, 't.sock');
  const token = randomBytes(32).toString('hex');
  const counters = {}, issues = {}, failures = [], pending = new Set(), sockets = new Set();
  const stats = {peak: 0, grants: 0, blocked: 0, initialDenied: 0, active: 0, duplicates: 0, writes: 0, requests: 0};
  const activity = {directoryAt: null, finishedAt: null, interruptedAt: null};
  const pathsByName = new Map(Object.entries(paths).map(([kind, path]) => ['/open_api/' + path, kind]));
  const requests = channel('http.server.request.start');
  const context = new AsyncLocalStorage();
  const audit = managed ? readAudit(data, paths, () => Date.now() - start) : null;
  const ownerReads = new Map(), leased = new Set();
  const refresh = refreshAudit(flags, data, failures);
  const cycles = directoryCycles(leased, data.byId);
  const sends = channel('http.client.request.start');
  const reportPath = '/open_api/' + paths.report + '?';
  const sent = ({request}) => {
    if (request.path.startsWith(reportPath)) cycles.report();
    audit?.sent(request);
    if (request.path !== '/api/state' || !managed) return;
    const trace = context.getStore();
    if (!trace?.ownerRead) return;
    ownerReads.set(request, trace);
    request.once('close', () => ownerReads.delete(request));
  };
  const windows = {复核中完整快照次数: 0, 复核中概要次数: 0, 复核中未托管单户次数: 0, 复核中托管单户次数: 0, 复核中托管单户最长毫秒: null};
  let directoryRead;
  const mark = ({request, response}) => {
    if (request.url.startsWith('/api/state') || managed && request.url === '/api/control') context.enterWith('snapshot');
    if (request.url === '/api/refresh') refresh.observe(request, response, center.db);
    if (!managed || request.url !== '/api/state') return;
    const owner = request.headers.authorization === 'Bearer ' + data.devices[0].token;
    if (!owner && !(policyEnabled && request.headers.authorization === 'Bearer ' + data.devices[1].token)) return;
    const scope = request.headers['x-orgbravo-detail'];
    // 同户预检轮询可与工作台读取重叠，按本次回环连接配对。
    for (const [outgoing, trace] of ownerReads) {
      if (outgoing.socket.localPort !== request.socket.remotePort) continue;
      trace.observed = {checking: directoryRead, held: owner && leased.has(scope), scope};
      break;
    }
  };
  requests.subscribe(mark);
  sends.subscribe(sent);
  let center, crm;
  const broker = createUnix(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    stats.grants++;
    socket.end(JSON.stringify({app_id: raw(appId), access_token: token, access_token_expires_at: Date.now() + 60_000}));
  });
  const service = createHttp(async (req, res) => {
    try {
      const {pathname, searchParams: query} = new URL(req.url, 'http://127.0.0.1');
      assert.equal(req.headers.host, '127.0.0.1:' + service.address().port);
      if (crm && req.url === crmPath) {
        await crm.serve(req, res);
        return;
      }
      if (req.method !== 'GET') stats.writes++;
      assert.equal(req.method, 'GET');
      if (pathname === '/orders') {
        assert.equal(crmEnabled, 0, 'CRM 验收禁止调用即时合成汇总接口');
        const result = orderReply(query, data, started);
        counters.orders = (counters.orders ?? 0) + 1;
        res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(result));
        return;
      }
      const kind = pathsByName.get(pathname);
      assert.ok(kind, '出现非只读路径');
      if (kind === 'grants') assert.ok(query.get('access_token') === token && !req.headers['access-token']);
      else assert.ok(req.headers['access-token'] === token && !query.has('access_token'));
      counters[kind] = (counters[kind] ?? 0) + 1;
      stats.requests++;
      const body = responseFor(kind, query, data, counters, started);
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({code: 0, data: body}));
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  const lifetime = new AbortController();
  t.after(async () => {
    try {
      lifetime.abort();
      const stopped = await Promise.allSettled([crm, center].map(async item => item?.close()));
      for (const item of stopped) if (item.status === 'rejected') failures.push(item.reason);
      if (center) {
        assert.equal(center.db.isOpen, false);
        cycles.flush(start);
      }
      while (pending.size) await Promise.allSettled([...pending]);
      if (managed && center) {
        const {DatabaseSync} = await import('node:sqlite');
        const saved = new DatabaseSync(join(directory, 'orgbravo-v2.sqlite'), {readOnly: true});
        try {
          const present = saved.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_managed_lease'").get();
          const remaining = present ? saved.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n : 0;
          const receipts = saved.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
          console.log('关闭后只读核验', JSON.stringify({有效租约数: remaining, 广告操作预留数: receipts, 写入: stats.writes}));
          assert.equal(remaining, 0);
          assert.equal(receipts, 0);
          assert.equal(stats.writes, 0);
        } finally {
          saved.close();
        }
      }
    } finally {
      requests.unsubscribe(mark);
      sends.unsubscribe(sent);
      context.disable();
      audit?.close();
      for (const socket of sockets) socket.destroy();
      service.closeAllConnections();
      await Promise.all([service, broker].map(server => new Promise(done => server.close(done))));
      await rm(directory, {recursive: true, force: true});
      await assert.rejects(stat(directory), {code: 'ENOENT'});
      if (managed || crmEnabled) console.log('隔离服务已关闭，临时数据库和合成凭据目录已删除');
    }
    if (failures.length) throw failures[0];
  });
  broker.listen(socketPath);
  await once(broker, 'listening');
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const address = 'http://127.0.0.1:' + service.address().port;
  if (crmEnabled) crm = await localCrm(data, started, directory, address);
  const throttle = createOrgbravoReadThrottle();
  for (const path of Object.values(paths)) {
    if (path !== paths.report && path !== paths.standard) assert.equal(throttle.intervalMs(path), 220);
  }
  assert.equal(throttle.intervalMs(paths.standard), 550);
  assert.equal(throttle.intervalMs(paths.report), 450);
  assert.equal(throttle.intervalMs(paths.report, data.accounts[0].accountId), 650);
  let oceanExpiresAt;
  const get = createOceanTransport({appId, socketPath, root: address + '/open_api/',
    onTransportIssue: audit?.transportIssue,
    ...(policyEnabled && {onGrantExpiry(at) { oceanExpiresAt = at; }}),
    apiTimeoutMs: 10_000, grantTimeoutMs: 2000, maxResponseBytes: 8 * 1024 * 1024, throttle,
    onIssue(issue) {
      const {category} = issue;
      audit?.issue(issue);
      issues[category] = (issues[category] ?? 0) + 1;
      if (category === 'directoryChange') activity.interruptedAt = Date.now();
    }});
  const collectionAccountIds = data.accounts.map(row => row.accountId);
  const ocean = createOcean({collectionAccountIds, get(path, params, deadline) {
    const signal = AbortSignal.any([lifetime.signal, deadline]);
    return audit ? audit.request(get, path, params, signal) : get(path, params, signal);
  }});
  const running = new Set();
  function track(kind, keys, read) {
    if (context.getStore() === 'snapshot') stats.duplicates++;
    const ids = keys.map(key => kind + '/' + key);
    for (const key of ids) {
      if (running.has(key)) stats.duplicates++;
      running.add(key);
    }
    stats.peak = Math.max(stats.peak, ++stats.active);
    if (kind === 'detail') cycles.detail(1, keys[0]);
    const work = audit && kind === 'detail' ? audit.track(keys[0], read) : read();
    const job = work.finally(() => {
      if (kind === 'directory') {
        directoryRead.finished = Date.now();
        activity.finishedAt = directoryRead.finished;
        cycles.ready();
        directoryRead = undefined;
      }
      if (kind === 'detail') cycles.detail(-1, keys[0]);
      stats.active--;
      for (const key of ids) running.delete(key);
      pending.delete(job);
    });
    if (kind === 'directory') {
      activity.directoryAt = Date.now();
      cycles.begin(activity.directoryAt);
      directoryRead = {finished: null};
    }
    pending.add(job);
    return job;
  }
  const controlDetail = ocean.controlDetail;
  for (const kind of ['directory', 'costs', 'awemes', 'rooms', 'detail']) {
    const read = ocean[kind].bind(ocean);
    ocean[kind] = (...args) => track(kind, kind === 'costs' ? args[0] : [args[0]], () => read(...args));
  }
  assert.equal(typeof controlDetail, 'function');
  assert.equal(ocean.controlDetail, controlDetail);
  const orders = (queries, signal, cutoffs) => track('orders', queries.map(item => item.name), async () => {
    const all = center.db.prepare('SELECT accountId, data FROM td_center_account').all();
    const now = Date.now();
    const accounts = new Map(all.map(row => [row.accountId, JSON.parse(row.data)]));
    if (all.length !== total || ![...accounts.values()].every(value => hasAwemes(value, now))) {
      const failure = new Error('中心尚未核齐抖音号授权便请求整场订单');
      failures.push(failure);
      throw failure;
    }
    try {
      if (crm) {
        const result = await crm.read(queries, signal, cutoffs, accounts);
        counters.orders = (counters.orders ?? 0) + 1;
        return result;
      }
      const samples = queries.map(query => orderSample(data, accounts, data.hosts.get(query.name), query.from));
      assert.deepEqual(cutoffs ?? queries.map(() => null), samples.map(item => item?.through ?? null));
      const url = new URL('/orders', address);
      url.searchParams.set('rows', JSON.stringify(queries));
      if (cutoffs !== undefined) url.searchParams.set('cutoffs', JSON.stringify(cutoffs));
      const signals = [lifetime.signal, AbortSignal.timeout(10_000)];
      if (signal !== undefined) signals.push(signal);
      const res = await fetch(url, {signal: AbortSignal.any(signals)});
      assert.equal(res.status, 200);
      const result = await res.json();
      for (const [index, row] of result.rows.entries()) {
        const host = data.hosts.get(row.name);
        host.samples ??= new Map();
        host.samples.set(result.asOf, samples[index]);
      }
      return result;
    } catch (error) {
      if (!lifetime.signal.aborted) failures.push(error);
      throw error;
    }
  });
  const start = Date.now();
  const write = managed ? createLoopbackWriter({appId, socketPath, port: service.address().port, now: Date.now}) : null;
  center = await startCenter({directory, devices: data.devices.map(row => row.grant), ocean, orders, write, ...crm?.options,
    collectionAccountIds,
    ...(policyEnabled && {adminDeviceIds: [data.devices.at(-1).grant.id],
      requireManagedPolicy: true, maintenanceEnabled: true, readOceanExpiry: () => oceanExpiresAt})});
  for (const device of data.devices) device.connection = {url: center.url, token: device.token};
  function check() {
    if (failures.length) throw failures[0];
    assert.ok(stats.peak <= 4);
    assert.equal(stats.duplicates, 0);
    assert.equal(stats.writes, 0);
  }
  return {center, directory, start, stats, counters, issues, audit, activity, check, hasAwemes, windows, context, leased, crm, cycles, refresh,
    directoryRead: () => directoryRead};
}

function verifyDetail(row, detail) {
  const {standard, marketing, tasks, materials} = detail;
  assert.deepEqual(standard.map(ad => ad.id), [row.project]);
  assert.equal(standard[0].awemeId, row.aweme);
  assert.deepEqual(marketing.map(ad => ad.id), [row.unit]);
  assert.equal(marketing[0].projectId, row.parent);
  assert.equal(marketing[0].awemeId, row.aweme);
  assert.deepEqual(tasks.map(task => task.id), [row.task]);
  assert.equal(tasks[0].projectId, row.project);
  assert.equal(tasks[0].rate, 25);
  assert.equal(tasks[0].settingType, 'RATIO');
  assert.deepEqual(materials.map(item => [item.edition, item.id, item.projectId, item.adId]), [
    ['standard', row.standardMaterial, row.project, row.project],
    ['marketing', row.marketingMaterial, row.parent, row.unit],
  ]);
  checkSpend(row, standard[0].spendFen + marketing[0].spendFen);
  assert.equal(tasks[0].spendFen, row.paying ? 123 : 0);
}

function checkBasis(host, room, requestedAt) {
  assert.ok(host.samples.has(room.ordersAt));
  const sample = host.samples.get(room.ordersAt);
  const points = room.spendByAccount.map(item => item.at);
  const allowed = sample && !room.partial && points.length === room.accountIds.length &&
    Math.max(...points) - Math.min(...points) <= 60_000;
  if (!allowed || requestedAt - sample.firstAt >= 300_000) {
    assert.ok(room.costBasis == null, '无有效整场消耗采样时返回了核算数据');
    return;
  }
  if (room.costBasis == null && Date.now() - sample.firstAt >= 300_000) return;
  const {firstAt, through, spendFen} = sample;
  const elapsed = through - room.startedAt;
  const span = host.lastOrderAt - room.startedAt;
  const orderCount = crmEnabled ? paid(host, room.startedAt, through, room.ordersAt)
    : elapsed > span ? host.index + 1 : span === 0 ? 0 : Math.ceil(elapsed * host.index / span);
  assert.deepEqual(room.costBasis, {firstAt, through, spendFen, orderCount,
    unmatchedSpendFen: room.sessionSpendFen - spendFen});
  assert.ok(Object.values(room.costBasis).every(value => Number.isSafeInteger(value) && value >= 0));
  assert.ok(room.startedAt <= firstAt && firstAt <= through && through - firstAt <= 60_000);
  assert.ok(through <= room.ordersAt && through <= room.observedAt);
  assert.ok(orderCount <= room.orderCount);
}

function checkCurrentReports(data, room, accounts) {
  const host = data.hosts.get(room.name);
  const reports = data.roomAccounts.get(room.roomId).map(({accountId}) => {
    const entry = accounts.get(accountId).rooms.rows.find(item => item.roomId === room.roomId);
    assert.equal(entry.orders.key, host.orderKey, '订单绑定与合成业务姓名、编号不一致');
    assert.equal(entry.orders.asOf, room.ordersAt);
    return {accountId, at: entry.observedAt, fen: entry.reportedSpendFen};
  });
  const byId = (a, b) => a.accountId.localeCompare(b.accountId);
  assert.deepEqual(room.spendByAccount.toSorted(byId), reports.sort(byId));
  const totalFen = reports.reduce((sum, entry) => sum + entry.fen, 0);
  assert.equal(room.sessionSpendFen, totalFen);
  if (room.costBasis) {
    const original = host.samples.get(room.ordersAt);
    assert.equal(room.costBasis.unmatchedSpendFen, totalFen - original.spendFen);
  }
}

function checkOrderScope(data, room, device, requestedAt) {
  const required = data.roomAccounts.get(room.roomId).map(row => row.accountId);
  const full = required.every(key => device.scope.has(key));
  if (!full) {
    assert.equal(room.orderCount, null);
    assert.equal(room.ordersAt, null);
    assert.ok(!room.trend || room.trend.every(point => point.orderCount === null && point.costBasis == null));
  }
  if (!full || room.orderCount === null) assert.ok(room.costBasis == null, '部分授权或订单未核实时泄漏了整场核算数据');
  if (room.orderCount !== null) {
    assert.deepEqual(sorted(room.accountIds), sorted(required));
    assert.ok(Number.isSafeInteger(room.ordersAt));
    const owner = data.hosts.get(room.name);
    const expected = crmEnabled ? paid(owner, room.startedAt, room.ordersAt, room.ordersAt) : owner.index + 1;
    assert.equal(room.orderCount, expected);
    assert.equal(room.roomId, owner.roomId);
    checkBasis(owner, room, requestedAt);
  }
  return full;
}

function checkControls(device, state, fixture, scope, elapsed, trace) {
  const expected = device.grant.controlAccountIds ?? [];
  if (!expected.length) return assert.deepEqual(state.controlAccountIds, []);
  const {windows} = fixture;
  assert.ok(trace.observed);
  assert.equal(trace.observed.scope, scope);
  const {checking, held} = trace.observed;
  if (checking && !held) {
    if (scope === 'summary') windows.复核中概要次数++;
    else if (scope === undefined) windows.复核中完整快照次数++;
    else windows.复核中未托管单户次数++;
    return assert.deepEqual(state.controlAccountIds, [], '目录复核中的概览、完整快照或未托管单户返回了控制授权');
  }
  if (checking) {
    windows.复核中托管单户次数++;
    windows.复核中托管单户最长毫秒 = Math.max(windows.复核中托管单户最长毫秒 ?? 0, round(elapsed));
    assert.ok(checking.finished !== null && state.health.directoryReady, '目录复核结束前托管单户请求提前返回');
  }
  if (!state.health.directoryReady) return assert.deepEqual(state.controlAccountIds, []);
  assert.deepEqual(sorted(state.controlAccountIds), sorted(expected));
}

async function inspectClients(t, data, fixture, monitor, times, probe, mode) {
  const {centerState} = await import('../../../src/orgbravo/client-center.mjs');
  const before = monitor.orders();
  const requestedAt = Date.now();
  const results = await Promise.all(data.devices.map(async device => {
    const scope = mode === 'account' ? device.focus : mode;
    if (mode === 'account') assert.ok(device.scope.has(scope));
    const trace = {ownerRead: managed && (device === data.devices[0] || policyEnabled && device === data.devices[1])};
    const firstDirectory = mode === 'account' && fixture.activity.finishedAt === null && fixture.directoryRead();
    const read = () => trace.ownerRead ? fixture.context.run(trace, centerState, device.connection, t.signal, scope)
      : centerState(device.connection, t.signal, scope);
    const start = performance.now();
    let state;
    try { state = await read(); }
    catch (error) {
      // 首次目录尚未发布时，设备名单内的单户也无读取权限。保留该轮延时和全部成功样本。
      if (!firstDirectory || error.status !== 403) throw error;
      fixture.stats.initialDenied++;
      while (firstDirectory.finished === null) await wait(25, undefined, {signal: t.signal});
      assert.ok(fixture.center.center.health().directoryReady, '首次目录核验未通过');
      state = await read();
    }
    const elapsed = performance.now() - start;
    times.push(elapsed);
    checkControls(device, state, fixture, scope, elapsed, trace);
    if (probe) {
      await assert.rejects(centerState(device.connection, t.signal, device.denied), {status: 403});
      fixture.stats.blocked++;
    }
    return {state, device, scope};
  }));
  const after = monitor.orders();
  const visible = new Set(), complete = new Set(), ownerOrders = new Set(), otherOrders = new Set();
  const ownerBasis = new Set();
  let alerts = 0, limited = 0;
  for (const {state, device, scope} of results) {
    assert.deepEqual(state.watch, []);
    if (policyEnabled) {
      assert.equal(state.health.safetyEnabled, true);
      assert.equal(state.health.maintenanceError, undefined);
    }
    if (!state.health.directoryReady) {
      assert.deepEqual(state.accounts, []);
      assert.deepEqual(state.rooms, []);
      continue;
    }
    assert.equal(state.health.collectorError, undefined);
    assert.equal(state.health.directory.accounts, device.scope.size);
    assert.deepEqual(sorted(state.accounts.map(row => row.accountId)), sorted(device.scope));
    if (mode !== undefined) assert.equal(state.health.detailTruncated, false);
    alerts += state.health.collection?.rooms?.pending ?? 0;
    for (const record of state.accounts) {
      const row = data.byId.get(record.accountId);
      assert.equal(record.name, row.name);
      if (mode !== undefined) {
        const selected = scope === row.accountId;
        assert.equal(record.detailOmitted, !selected && record.detailAt !== null);
        if (!selected) assert.equal(record.detail, null, '设备收到了请求范围外的广告明细');
        else assert.equal(record.detail !== null, record.detailAt !== null);
      }
      if (record.costAt) checkSpend(row, record.costFen);
      if (record.awemes.length) assert.deepEqual(record.awemes.map(item => item.awemeId), [row.aweme]);
      if (!record.detail) continue;
      assert.ok(row.paying || row.linked, '空闲户产生额外明细');
      if (!record.detail.partial) {
        verifyDetail(row, record.detail);
        if (row.paying && !record.stale) complete.add(row.accountId);
      }
    }
    assert.equal(unique(state.rooms.map(room => room.roomId)), state.rooms.length);
    for (const room of state.rooms) {
      assert.ok(room.accountIds.length);
      assert.equal(room.status, 'LIVING');
      let sum = 0;
      for (const key of room.accountIds) {
        assert.ok(device.scope.has(key));
        const row = data.byId.get(key);
        assert.ok(row.paying || row.linked);
        assert.equal(room.roomId, row.roomId);
        assert.equal(room.awemeId, row.aweme);
        assert.equal(room.anchorId, row.anchorId);
        if (row.paying) visible.add(key);
      }
      assert.deepEqual(sorted(room.spendByAccount.map(item => item.accountId)), sorted(room.accountIds));
      for (const item of room.spendByAccount) {
        assert.ok(room.accountIds.includes(item.accountId));
        assert.ok(Number.isSafeInteger(item.at) && item.at >= room.startedAt && item.at <= room.observedAt);
        checkSpend(data.byId.get(item.accountId), item.fen);
        sum += item.fen;
      }
      assert.equal(room.sessionSpendFen, sum);
      const full = checkOrderScope(data, room, device, requestedAt);
      if (!full) limited++;
      if (room.costBasis != null && device === data.devices[0]) ownerBasis.add(room.roomId);
      if (room.orderCount !== null) {
        assert.ok(before.has(room.roomId) || after.has(room.roomId), '设备读取到了未核实的整场订单');
        const observed = device === data.devices[0] ? ownerOrders : otherOrders;
        observed.add(room.roomId);
      }
    }
  }
  for (const key of before.keys()) {
    if (after.has(key)) assert.ok(ownerOrders.has(key), '整场责任设备缺少中心已核实订单');
    if (before.get(key).paired && after.get(key)?.paired) {
      assert.ok(ownerBasis.has(key), '整场责任设备缺少中心已核实核算数据');
    }
  }
  if (before.size === after.size && [...before.keys()].every(key => after.has(key))) {
    assert.deepEqual(sorted(ownerOrders), sorted(after.keys()));
  }
  fixture.check();
  return {可见主投房间: visible.size, 可用明细: complete.size, 责任设备订单场次: ownerOrders.size,
    责任设备核算场次: ownerBasis.size,
    分户设备可见订单去重场次: otherOrders.size, 部分授权隐藏次数: limited, 设备告警合计: alerts};
}

function observe(data, fixture) {
  const {center, start} = fixture;
  const rows = center.db.prepare('SELECT accountId, data, revision, pending FROM td_center_account');
  const detail = center.db.prepare('SELECT detail FROM td_center_detail WHERE accountId=?');
  const series = {场次: new Map(), 明细: new Map(), 订单: new Map()};
  if (crmEnabled) series.核算 = new Map();
  const authorized = new Map();
  let verifiedAt = null;
  const samples = [];
  function orders() {
    const owner = data.devices[0];
    const requestedAt = Date.now();
    const state = center.center.snapshot(owner.grant.id, owner.grant.accountIds, 'summary');
    const available = new Map();
    for (const room of state.rooms) {
      const full = checkOrderScope(data, room, owner, requestedAt);
      if (room.orderCount === null) continue;
      assert.ok(full);
      available.set(room.roomId, {at: room.ordersAt, paired: room.costBasis != null});
    }
    if (available.size) {
      const now = Date.now();
      const all = rows.all();
      assert.equal(all.length, total);
      const accounts = new Map();
      for (const row of all) {
        const value = JSON.parse(row.data);
        assert.ok(fixture.hasAwemes(value, now), '抖音号授权尚未核齐时返回订单');
        if (crmEnabled && value.rooms.rows.length) accounts.set(row.accountId, value);
      }
      if (crmEnabled) for (const room of state.rooms) {
        if (available.has(room.roomId)) checkCurrentReports(data, room, accounts);
      }
    }
    return available;
  }
  function record(kind, id, at) {
    if (!at) return false;
    const point = series[kind].get(id) ?? {first: at, last: 0, count: 0, gap: 0};
    if (at === point.last) return false;
    assert.ok(at > point.last);
    if (point.last) point.gap = Math.max(point.gap, at - point.last);
    point.count++;
    point.last = at;
    series[kind].set(id, point);
    return true;
  }
  function measure() {
    fixture.check();
    const all = rows.all();
    assert.ok(all.length === 0 || all.length === total);
    const now = Date.now();
    const day = beijing(now).slice(0, 10);
    const fresh = value => value.day === day && !value.failures && now - value.at < 300_000;
    const handles = new Set();
    let verified = 0;
    let room = 0, complete = 0, cost = 0, idle = 0, idleSeen = 0, linked = 0, partial = 0, retries = 0;
    for (const item of all) {
      const row = data.byId.get(item.accountId);
      assert.ok(row);
      const value = JSON.parse(item.data);
      fixture.refresh.verify(item, value);
      if (fixture.hasAwemes(value, now)) {
        assert.deepEqual(value.awemes.rows.map(identity => identity.awemeId), [row.aweme]);
        handles.add(row.aweme);
        if (!authorized.has(item.accountId)) authorized.set(item.accountId, value.awemes.at);
        verified++;
      }
      if (Object.values(value).some(source => source.failures)) retries++;
      if (!row.paying) {
        if (fresh(value.rooms)) idle++;
        if (value.rooms.at) idleSeen++;
        if (row.linked && fresh(value.rooms)) linked++;
        continue;
      }
      const current = value.rooms.rows[0];
      if (fresh(value.cost)) cost++;
      if (current) {
        assert.equal(current.roomId, row.roomId);
        assert.equal(current.awemeId, row.aweme);
        checkSpend(row, current.reportedSpendFen);
        record('场次', item.accountId, current.observedAt);
        if (fresh(value.rooms)) room++;
      }
      if (value.detail.partial) partial++;
      if (value.detail.partial === false && record('明细', item.accountId, value.detail.at)) {
        verifyDetail(row, JSON.parse(detail.get(item.accountId).detail));
        fixture.cycles.published(item.accountId, value.detail.at);
      }
      if (fresh(value.detail) && value.detail.partial === false && fresh(value.rooms) && fresh(value.cost)) complete++;
    }
    if (verified === total && verifiedAt === null) verifiedAt = Math.max(...authorized.values());
    const confirmed = orders();
    if (verified < total) assert.equal(confirmed.size, 0);
    let paired = 0;
    for (const [key, {at, paired: available}] of confirmed) {
      record('订单', key, at);
      if (crmEnabled && available) {
        record('核算', key, at);
        paired++;
      }
    }
    const point = {秒: round((now - start) / 1000), 已核实授权户: verified, 已核实抖音号去重数: handles.size,
      全户抖音号首次核齐秒: verifiedAt === null ? null : round((verifiedAt - start) / 1000),
      中心有效整场订单场次: confirmed.size, ...(crmEnabled && {中心有效核算场次: paired}),
      主投消耗: cost, 有效场次: room, 完整可用明细: complete,
      部分明细: partial, 关联户已查: linked, 零消耗未查: total - live - idleSeen,
      零消耗待补: total - live - idle, 重试户: retries};
    samples.push(point);
    fixture.cycles.flush(start);
    return point;
  }
  function summary() {
    const result = {已核实授权户: authorized.size, 未核实授权户: total - authorized.size,
      全户抖音号首次核齐秒: verifiedAt === null ? null : round((verifiedAt - start) / 1000)};
    const now = Date.now();
    for (const [kind, values] of Object.entries(series)) {
      const all = [...values.values()];
      result[kind] = {已查: values.size, 从未查到: live - values.size,
        首次全部秒: values.size === live ? round((Math.max(...all.map(row => row.first)) - start) / 1000) : null,
        最大间隔含末次等待秒: round(Math.max(0, ...all.map(row => Math.max(row.gap, now - row.last))) / 1000),
        超300秒未更新: all.filter(row => now - row.last >= 300_000).length,
        最少次数: values.size === live ? Math.min(...all.map(row => row.count)) : 0,
        最多次数: Math.max(0, ...all.map(row => row.count))};
    }
    const steady = samples.filter(point => point.秒 >= Math.min(300, duration / 2));
    const fields = ['有效场次', '完整可用明细', '中心有效整场订单场次'];
    if (crmEnabled) {
      fields.push('中心有效核算场次');
      assert.equal(series.核算.size, live, '存在未取得有效核算数据的场次');
      result.中心有效整场订单场次 = samples.at(-1).中心有效整场订单场次;
      result.中心有效核算场次 = samples.at(-1).中心有效核算场次;
    }
    for (const field of fields) {
      result[field + '稳态均值百分比'] = round(steady.reduce((sum, row) => sum + row[field], 0) * 100 / live / steady.length);
      result[field + '稳态最低户数'] = Math.min(...steady.map(row => row[field]));
    }
    return result;
  }
  return {measure, summary, orders, details: series.明细};
}

async function verifyMaintenance(fixture, workspace, admin, owner, signal) {
  const {db} = fixture.center;
  const alert = db.prepare("SELECT * FROM td_maintenance_alert WHERE code='ocean_expiring' AND resolvedAt IS NULL");
  const raised = alert.get();
  assert.ok(raised && raised.at >= fixture.start && raised.acknowledgedAt === null, '中心未主动记录合成授权到期告警');
  const status = await workspace(admin, 'maintenance', {action: 'list'});
  assert.ok(status.oceanExpiresAt > status.asOf && status.oceanExpiresAt <= status.asOf + 60_000);
  const row = status.alerts.find(item => item.id === raised.id);
  assert.equal(row.code, 'ocean_expiring');
  assert.deepEqual(row.accountIds, []);
  assert.equal(row.acknowledged, false);
  const visible = await workspace(owner, 'maintenance', {action: 'list'});
  assert.deepEqual(sorted(Object.keys(visible)), ['alerts', 'asOf']);
  assert.ok(visible.alerts.every(item => item.accountIds.length && item.accountIds.every(id => owner.scope.has(id))));
  const ack = {action: 'ack', id: row.id};
  await assert.rejects(workspace(owner, 'maintenance', ack), {status: 403});
  assert.equal(alert.get().acknowledgedAt, null);
  const confirmed = await workspace(admin, 'maintenance', ack);
  assert.equal(confirmed.alerts.find(item => item.id === row.id).acknowledged, true);
  assert.equal(alert.get().acknowledgedBy, admin.grant.id);
  const {at, verifiedAt, count, error} = status.backup;
  assert.equal(error, null);
  assert.equal(count, 1);
  assert.ok(at >= fixture.start && verifiedAt >= at && verifiedAt <= Date.now());
  const {digest} = db.prepare('SELECT digest FROM td_maintenance_backup WHERE at=? AND verifiedAt=? AND failed=0').get(at, verifiedAt);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  const path = join(fixture.directory, 'backups', 'orgbravo-' + at + '-' + digest + '.sqlite');
  const {checkDatabase, checksum} = await import('../../../src/orgbravo/maintenance-backup.mjs');
  checkDatabase(path);
  assert.equal(await checksum(path, signal), digest);
  console.log('中心维护', JSON.stringify({主动告警: row.code, 确认设备: admin.grant.id, 已核验备份: count}));
}

async function checkContention(connection, lease, claim, signal) {
  const code = `
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {callCenter} from './src/orgbravo/client-center.mjs';
    const {connection, lease, claim} = JSON.parse(readFileSync(0, 'utf8'));
    assert.equal(new URL(connection.url).hostname, '127.0.0.1');
    const send = body => callCenter(connection, '/api/control', body, AbortSignal.timeout(5000));
    const {data} = await send({action: 'workspace', domain: 'overview', request: {action: 'read'}});
    assert.equal(data.admin, false);
    assert.deepEqual(data.operator.managedIds, [lease.accountId]);
    await assert.rejects(send(claim), {status: 409});
    await assert.rejects(send({action: 'renewManaged', ...lease}), {status: 409});
    await assert.rejects(send({action: 'releaseManaged', ...lease}), {status: 409});
  `;
  const job = promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {cwd: root, timeout: 15_000, signal});
  job.child.stdin.end(JSON.stringify({connection, lease, claim}));
  await job;
}

function policyChecks(data, fixture, callCenter, signal, minutes) {
  const [owner, peer] = data.devices;
  const admin = data.devices.at(-1);
  const {db} = fixture.center;
  const shared = data.accounts.at(-1);
  const limits = {durationMinutes: minutes, roomLimitFen: 100_000, accountLimitFen: 95_000,
    maxCostFen: 20_000, noOrderMinutes: 3, noOrderSpendFen: 30_000};
  const list = {action: 'list'};
  const configure = ({accountId, roomId}) => ({action: 'configure', accountId, roomId, ...limits});
  const counters = {已分配投手: 0, 风控配置户: 0, 同户锁核验: 0, 安全审计户: 0};

  async function workspace(device, domain, request) {
    const body = {action: 'workspace', domain, request};
    const {data} = await callCenter(device.connection, '/api/control', body, signal);
    return data;
  }

  async function assign() {
    const overview = device => workspace(device, 'overview', {action: 'read'});
    const team = request => workspace(admin, 'team', request);
    const first = await team(list);
    assert.equal(first.version, 0);
    assert.deepEqual(first.operators.filter(row => row.admin).map(row => row.deviceId), [admin.grant.id]);
    assert.deepEqual(sorted(first.accounts.map(row => row.accountId)), sorted(data.byId.keys()));
    assert.equal(first.operators.length, deviceCount);
    assert.ok(first.operators.every(row => row.requiresPolicy && !row.managedIds.length));
    await assert.rejects(workspace(owner, 'team', list), {status: 403});
    await assert.rejects(workspace(owner, 'safety', configure(shared)), {status: 403});
    for (const device of [owner, peer]) {
      const {id: deviceId, accountIds: viewIds, controlAccountIds: controlIds} = device.grant;
      const fields = {version: counters.已分配投手, deviceId, name: '合成投手' + deviceId,
        expiresAt: fixture.start + (duration + 180) * 1000, viewIds, controlIds, managedIds: controlIds};
      const preview = await team({action: 'preflight', ...fields});
      const gaps = controlIds.flatMap(id => {
        const {roomId} = data.byId.get(id);
        const linked = data.roomAccounts.get(roomId).filter(row => row.linked).map(row => row.accountId);
        return linked.length ? [{roomId, viewIds: [], controlIds: linked, managedIds: linked}] : [];
      });
      assert.equal(preview.ok, !gaps.length);
      assert.deepEqual(preview.missing.toSorted((a, b) => a.roomId.localeCompare(b.roomId)), gaps);
      const saved = await team({action: 'save', ...fields});
      assert.equal(saved.version, ++counters.已分配投手);
      assert.equal(saved.audit[0].actorId, admin.grant.id);
      assert.equal(saved.audit[0].deviceId, deviceId);
      const {release, admin: elevated, operator} = await overview(device);
      assert.equal(release, '2.1');
      assert.equal(elevated, false);
      assert.deepEqual(operator, preview.operator);
      assert.equal(operator.status, 'active');
      assert.equal(operator.requiresPolicy, true);
      for (const key of ['viewIds', 'controlIds', 'managedIds']) assert.deepEqual(operator[key], fields[key]);
    }
    await verifyMaintenance(fixture, workspace, admin, owner, signal);
  }

  async function beforeClaim(row) {
    const state = await workspace(owner, 'safety', configure(row));
    assert.deepEqual(state.permissions.managedAccountIds, owner.grant.controlAccountIds);
    assert.deepEqual(state.permissions.adminAccountIds, []);
    assert.deepEqual(state.alerts, []);
    const policy = state.policies.find(item => item.accountId === row.accountId);
    assert.equal(policy.status, 'active');
    assert.equal(policy.deviceId, owner.grant.id);
    assert.equal(policy.roomId, row.roomId);
    assert.equal(policy.expiresAt, policy.createdAt + minutes * 60_000);
    assert.equal(policy.effectiveRoomLimitFen, limits.roomLimitFen);
    for (const [key, value] of Object.entries(limits)) assert.equal(policy[key], value);
    counters.风控配置户++;
  }

  async function contention(lease, body, original) {
    if (lease.accountId !== shared.accountId) return;
    const claim = {...body, leaseId: id('941', shared.index)};
    await assert.rejects(callCenter(owner.connection, '/api/control', claim, signal), {status: 409});
    await checkContention(peer.connection, lease, claim, signal);
    assert.deepEqual(db.prepare('SELECT * FROM td_managed_lease WHERE accountId=?').all(lease.accountId), [original]);
    counters.同户锁核验++;
  }

  async function audit(active) {
    const team = await workspace(admin, 'team', list);
    assert.deepEqual(team.history, []);
    assert.deepEqual(sorted(team.leases.map(row => row.accountId)), sorted(active.keys()));
    const state = await workspace(admin, 'safety', list);
    for (const key of ['alerts', 'pending', 'grants']) assert.deepEqual(state[key], []);
    assert.deepEqual(sorted(state.policies.map(row => row.accountId)), sorted(active.keys()));
    assert.equal(state.audit.length, managed * 2);
    for (const {deviceId, accountId, roomId, leaseUntil} of team.leases) {
      const {lease} = active.get(accountId);
      assert.equal(deviceId, owner.grant.id);
      assert.equal(roomId, lease.roomId);
      assert.ok(leaseUntil > team.asOf && leaseUntil <= team.asOf + 90_000);
      const policy = state.policies.find(row => row.accountId === accountId);
      assert.equal(policy.status, 'active');
      assert.equal(policy.deviceId, deviceId);
      assert.equal(policy.roomId, roomId);
      const events = state.audit.filter(row => row.accountId === accountId);
      assert.deepEqual(events.map(row => row.action), ['claimManaged', 'configure']);
      assert.ok(events.every(row => row.deviceId === deviceId && row.roomId === roomId && row.requestId === null));
      counters.安全审计户++;
    }
    const other = await workspace(peer, 'safety', list);
    for (const key of ['policies', 'audit', 'grants', 'alerts', 'pending']) assert.deepEqual(other[key], []);
  }

  function verify() {
    assert.deepEqual(counters, {已分配投手: 2, 风控配置户: managed, 同户锁核验: 1, 安全审计户: managed});
    const rows = db.prepare(`SELECT l.accountId,l.leaseUntil,p.sample,w.baseline FROM td_managed_lease l
      JOIN td_safety_policy p USING(accountId,roomId,deviceId)
      JOIN td_safety_watch w USING(leaseId)`).all();
    assert.deepEqual(sorted(rows.map(row => row.accountId)), sorted(owner.grant.controlAccountIds));
    for (const row of rows) {
      assert.equal(row.leaseUntil, null);
      const {counters, day, at} = JSON.parse(row.sample);
      const {detailAt, rows: objects} = JSON.parse(row.baseline);
      assert.equal(day, beijing(at).slice(0, 10));
      assert.equal(detailAt, counters.detailAt);
      assert.equal(objects.length, 1);
      assert.equal(objects[0].id, data.byId.get(row.accountId).project);
      assert.equal(objects[0].before.enabled, true);
    }
    for (const table of ['block', 'room_block', 'flight', 'grant', 'review']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_safety_' + table).get().n, 0, table);
    }
  }

  return {assign, beforeClaim, contention, counters, audit, verify};
}

async function leaseChecks(t, data, fixture, monitor) {
  const {callCenter, centerState, preflightManaged} = await import('../../../src/orgbravo/client-center.mjs');
  const {operationPlan} = await import('../../../src/orgbravo/operations-evidence.mjs');
  assert.equal(typeof preflightManaged, 'function');
  const {center: {db, url}, start} = fixture;
  const [owner] = data.devices;
  assert.equal(owner.connection.url, url);
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const selected = new Set(owner.grant.controlAccountIds);
  assert.equal(selected.size, managed);
  const active = new Map(), {preparing, accepted} = fixture.refresh;
  const stop = new AbortController();
  const signal = AbortSignal.any([t.signal, stop.signal]);
  let sampledAt = Date.now(), renewalError, preparationError;
  const minutes = Math.ceil(duration / 60) + 2;
  const policy = policyEnabled ? policyChecks(data, fixture, callCenter, signal, minutes) : null;
  const counters = {申请次数: 0, 续租成功: 0, 续租拒绝: 0, 续租最长毫秒: null,
    复核中续租次数: 0, 复核中续租最长毫秒: null, 释放回读户数: 0};
  const controlRows = db.prepare('SELECT count(*) AS n FROM td_control_receipt');
  const read = id => db.prepare('SELECT * FROM td_managed_lease WHERE accountId=?').get(id);
  const stored = db.prepare('SELECT accountId,revision,pending,data FROM td_center_account WHERE accountId=?');
  const refusals = [];
  const delta = (later, earlier) => Number.isSafeInteger(later) && Number.isSafeInteger(earlier) ? later - earlier : null;

  function sampling(accountId, room, at) {
    const orders = room?.orders;
    const sample = data.byId.get(accountId).samples?.get(orders?.asOf);
    return {订单年龄毫秒: delta(at, orders?.asOf), 场次与订单差毫秒: delta(room?.observedAt, orders?.asOf),
      订单距核算截止毫秒: delta(orders?.asOf, sample?.through), 核算采样跨度毫秒: delta(sample?.through, sample?.firstAt),
      最早核算采样年龄毫秒: delta(at, sample?.firstAt), 订单部分数据: orders?.partial, 已配对: !!orders?.basis};
  }

  function rejection(row, action, sent, prior, error) {
    const {accountId, roomId, project} = row;
    const at = Date.now();
    const record = stored.get(accountId);
    const value = record && JSON.parse(record.data);
    const room = value?.rooms.rows.find(item => item.roomId === roomId);
    let reason = null;
    try {
      const view = fixture.center.center.snapshot(owner.grant.id, [accountId], accountId);
      operationPlan(view, {accountId, roomId, edition: 'standard', id: project, enabled: false}, 'managed', at);
    } catch (cause) {
      reason = /^[\p{Script=Han}，。！？、：；（）“”\d ]{1,128}$/u.test(cause.message) ? cause.message : '复核异常';
    }
    const block = policy && db.prepare('SELECT code,at FROM td_safety_block WHERE accountId=?').get(accountId);
    return {合成户序号: row.index, 操作: action, 发出毫秒: sent - start, 拒绝毫秒: at - start, 状态码: error.status,
      操作只读复核: reason, 风控原因: block?.code, 风控触发毫秒: delta(block?.at, start),
      请求前明细毫秒: delta(prior?.at, start), 请求前部分明细: prior?.partial,
      拒绝时明细毫秒: delta(value?.detail.at, start), 拒绝时部分明细: value?.detail.partial,
      明细读取失败次数: value?.detail.failures ?? 0, 待刷新: record?.pending,
      最近完整明细毫秒: delta(monitor.details.get(accountId)?.last, start),
      ...sampling(accountId, room, at), 最近明细请求: fixture.audit.details.get(accountId)};
  }

  function completeAt(accountId) {
    const record = stored.get(accountId);
    const value = JSON.parse(record.data);
    fixture.refresh.verify(record, value);
    assert.equal(record.pending, 0, '租约生效前须完成本户全部刷新项');
    assert.equal(value.detail.partial, false);
    assert.equal(value.detail.failures, undefined);
    assert.equal(value.detail.checkedAt, value.detail.at);
    return value.detail.at;
  }

  async function send(action, lease) {
    assert.ok(['claimManaged', 'renewManaged', 'releaseManaged'].includes(action));
    const {accountId, roomId} = lease;
    const row = data.byId.get(accountId);
    assert.ok(selected.has(accountId) && row.paying && roomId === row.roomId);
    const body = {action, ...lease};
    if (action === 'claimManaged') {
      counters.申请次数++;
      Object.assign(body, {durationMinutes: minutes, maxActions: 1,
        targets: [{edition: 'standard', id: row.project, enable: false, pause: true}]});
    }
    const checking = fixture.directoryRead();
    const original = stored.get(accountId);
    const prior = original && JSON.parse(original.data).detail;
    const sent = Date.now(), begun = performance.now();
    let result;
    try {
      const caller = action === 'releaseManaged' ? AbortSignal.timeout(15_000) : t.signal;
      result = await callCenter(owner.connection, '/api/control', body, caller);
    } catch (error) {
      if (action === 'renewManaged') counters.续租拒绝++;
      refusals.push(rejection(row, action, sent, prior, error));
      const age = sent - monitor.details.get(accountId).last;
      throw new Error(`合成户 ${row.index} 在第 ${round((sent - start) / 1000)} 秒 ${action} 失败，状态 ${error.status}，` +
        `耗时 ${round(performance.now() - begun)} 毫秒，最近完整明细已过 ${age} 毫秒，目录更新中 ${!!checking}，续租拒绝 ${counters.续租拒绝}`, {cause: error});
    }
    const elapsed = round(performance.now() - begun);
    const saved = read(accountId);
    assert.ok(saved.leaseId === lease.leaseId && saved.roomId === roomId && saved.maxActions === 1);
    assert.deepEqual(result, {ok: true, ...lease, leaseUntil: saved.leaseUntil});
    assert.equal(controlRows.get().n, 0, '出现了广告操作预留或提交');
    if (action === 'releaseManaged') {
      assert.equal(saved.leaseUntil, null);
      fixture.leased.delete(accountId);
      counters.释放回读户数++;
      return;
    }
    assert.ok(saved.renewedAt >= sent && saved.renewedAt <= Date.now());
    assert.equal(saved.leaseUntil, saved.renewedAt + 90_000);
    if (policy && action === 'claimManaged') {
      assert.deepEqual(JSON.parse(saved.scope).targets, [{...body.targets[0], projectId: row.project}]);
      await policy.contention(lease, body, saved);
    }
    if (action === 'renewManaged') {
      const current = active.get(accountId);
      counters.续租最长毫秒 = Math.max(counters.续租最长毫秒 ?? 0, elapsed);
      if (checking) {
        assert.ok(checking.finished !== null && saved.renewedAt >= checking.finished, '目录复核完成前发生续租');
        counters.复核中续租次数++;
        counters.复核中续租最长毫秒 = Math.max(counters.复核中续租最长毫秒 ?? 0, elapsed);
      }
      assert.equal(saved.expiresAt, current.expiresAt);
      assert.ok(saved.renewedAt < current.until);
      current.until = saved.leaseUntil;
      current.renewals++;
      counters.续租成功++;
    }
    fixture.cycles.lease(accountId, saved.renewedAt, saved.leaseUntil);
    return saved;
  }

  async function load(scope) {
    const trace = {ownerRead: true};
    const at = performance.now();
    const view = await fixture.context.run(trace, centerState, owner.connection, signal, scope);
    checkControls(owner, view, fixture, scope, performance.now() - at, trace);
    return view;
  }

  function readyAccount(view, row) {
    const {roomId, accountId} = row;
    const account = view.accounts.find(item => item.accountId === accountId);
    const room = view.rooms.find(item => item.roomId === roomId);
    const now = Date.now();
    const timely = at => Number.isSafeInteger(at) && at >= room.startedAt && at <= view.asOf && now - at < 120_000;
    const {directoryReady, directoryAt, collectorError, ordersEnabled, throttled, detailTruncated} = view.health;
    if (!directoryReady || !ordersEnabled || collectorError || throttled || detailTruncated ||
        !Number.isSafeInteger(directoryAt) || directoryAt > view.asOf || now - directoryAt >= 300_000 ||
        !Number.isSafeInteger(view.asOf) || view.asOf > now || !view.controlAccountIds.includes(accountId) ||
        account?.stale !== false || account.detail?.partial !== false ||
        room?.status !== 'LIVING' || room.partial !== false || room.endedAt !== null || !room.costBasis ||
        ![account.costAt, account.detailAt, room.observedAt, room.ordersAt, room.costBasis.firstAt].every(timely)) return null;
    assert.ok(checkOrderScope(data, room, owner, now));
    verifyDetail(row, account.detail);
    assert.equal(account.detail.standard[0].enabled, true);
    assert.equal(room.awemeId, row.aweme);
    assert.equal(room.anchorId, row.anchorId);
    return {account, room, directoryAt, asOf: view.asOf};
  }

  async function prepare(row, initial, job) {
    const {accountId, roomId, index} = row;
    const previous = initial.account.detailAt;
    const before = job.startedAt - previous;
    const work = preflightManaged(owner.connection, accountId, previous, Date.now, signal);
    const atCall = Date.now();
    const refreshed = await work;
    signal.throwIfAborted();
    fixture.check();
    assert.equal(refreshed, accepted.has(accountId));
    assert.equal(refreshed, job.sent);
    assert.ok(refreshed ? atCall - previous >= 80_000 : before < 80_000);
    let current = initial;
    if (refreshed) {
      assert.ok(Date.now() - job.startedAt < 25_000);
      current = readyAccount(await load(accountId), row);
      assert.ok(current, '预检刷新后本场授权、订单、核算或本户明细未通过复核');
      assert.ok(current.asOf >= initial.asOf && current.directoryAt >= initial.directoryAt);
      assert.equal(current.room.startedAt, initial.room.startedAt);
      assert.deepEqual(sorted(current.room.accountIds), sorted(initial.room.accountIds));
      for (const field of ['ordersAt', 'observedAt', 'orderCount', 'sessionSpendFen']) {
        assert.ok(current.room[field] >= initial.room[field], '预检刷新后场次数据回退');
      }
      for (const field of ['firstAt', 'through', 'orderCount', 'spendFen']) {
        assert.ok(current.room.costBasis[field] >= initial.room.costBasis[field], '预检刷新后核算数据回退');
      }
      assert.ok(current.account.detailAt > previous && Date.now() - current.account.detailAt < 80_000);
    }
    signal.throwIfAborted();
    if (policy) await policy.beforeClaim(row);
    signal.throwIfAborted();
    const checkedAt = completeAt(accountId);
    assert.ok(checkedAt >= current.account.detailAt);
    const preparedAt = Date.now();
    const lease = {accountId, roomId, leaseId: (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString()};
    const saved = await send('claimManaged', lease);
    const receivedAt = completeAt(accountId);
    const detailAt = receivedAt <= saved.renewedAt ? receivedAt : checkedAt;
    const age = saved.renewedAt - detailAt;
    assert.ok(age >= 0 && age < 90_000, `合成户 ${index} 租约生效时明细已过 ${age} 毫秒`);
    fixture.leased.add(accountId);
    const next = Math.floor((saved.renewedAt - start) / 2000) * 2000 + 30_000;
    active.set(accountId, {lease, at: saved.renewedAt, until: saved.leaseUntil, expiresAt: saved.expiresAt,
      next, last: detailAt, count: 0, renewals: 0, gap: 0, age});
    console.log('租约生效', JSON.stringify({合成户序号: index, 秒: round((saved.renewedAt - start) / 1000),
      初始明细年龄毫秒: age, 预检刷新: refreshed, 准备耗时毫秒: preparedAt - job.startedAt,
      预检前明细年龄毫秒: before, 预检后明细年龄毫秒: preparedAt - current.account.detailAt}));
  }

  async function claim(point) {
    if (active.size === managed || point.已核实授权户 !== total || point.中心有效整场订单场次 !== live) return;
    const ready = [...selected].filter(id => !active.has(id) && !preparing.has(id) &&
      Date.now() - monitor.details.get(id)?.last < 120_000);
    if (fixture.directoryRead() || !ready.length) return;
    if (policy && !policy.counters.已分配投手) await policy.assign();
    const view = await load(undefined);
    for (const accountId of ready) {
      const row = data.byId.get(accountId);
      const initial = readyAccount(view, row);
      if (!initial) continue;
      const job = {startedAt: Date.now(), sent: false};
      preparing.set(accountId, job);
      job.work = prepare(row, initial, job).catch(error => {
        preparationError ??= new Error(`合成户 ${row.index} 托管准备失败，已发刷新 ${job.sent}，` +
          `耗时 ${Date.now() - job.startedAt} 毫秒，目录复核中 ${!!fixture.directoryRead()}`, {cause: error});
      }).finally(() => preparing.delete(accountId));
    }
  }

  async function tick(point, offset, final) {
    if (preparationError) throw preparationError;
    if (renewalError) throw renewalError;
    sampledAt = Date.now();
    for (const [id, job] of active) {
      const latest = monitor.details.get(id).last;
      const saved = read(id);
      const valid = sampledAt < job.until && saved?.leaseUntil > sampledAt && saved.leaseId === job.lease.leaseId &&
        (saved.leaseUntil === job.until || job.renewal);
      if (!valid) refusals.push(rejection(data.byId.get(id), '核对租约', sampledAt, null, {}));
      assert.ok(valid, '合成户 ' + data.byId.get(id).index + ' 租约失效');
      if (latest > job.last) {
        if (latest > job.at) {
          job.firstWait ??= latest - job.at;
          job.gap = Math.max(job.gap, latest - Math.max(job.last, job.at));
          job.age = Math.max(job.age, latest - job.last);
          job.count++;
        }
        job.last = latest;
      }
      job.age = Math.max(job.age, sampledAt - job.last);
      if (!final && offset >= job.next) {
        assert.ok(!job.renewal, '上一轮续租未完成');
        job.renewal = send('renewManaged', job.lease).catch(error => {
          renewalError ??= error;
        }).finally(() => { job.renewal = null; });
        job.next += 30_000;
      }
      assert.ok(job.age < 120_000, `合成户 ${data.byId.get(id).index} 托管期间明细最长已过 ${job.age} 毫秒`);
    }
    if (!final) await claim(point);
    if (policy && !policy.counters.安全审计户 && active.size === managed && !fixture.directoryRead()) await policy.audit(active);
  }

  function summary() {
    const jobs = [...active.values()];
    const regular = [...monitor.details].filter(([id]) => !selected.has(id)).map(([, value]) => value);
    return {托管预选户: managed, 租约生效户: active.size, ...counters, ...fixture.windows, ...policy?.counters,
      激活后最少更新次数: active.size === managed ? Math.min(...jobs.map(job => job.count)) : 0,
      激活后首轮最长等待毫秒: jobs.length && jobs.every(job => job.count) ? Math.max(...jobs.map(job => job.firstWait)) : null,
      激活后最长明细间隔毫秒: jobs.length ? Math.max(...jobs.map(job => Math.max(job.gap, sampledAt - Math.max(job.at, job.last)))) : null,
      托管期间最大明细年龄毫秒: jobs.length ? Math.max(...jobs.map(job => job.age)) : null,
      普通户最长明细间隔毫秒: regular.length ? Math.max(...regular.map(row => Math.max(row.gap, sampledAt - row.last))) : null,
      广告操作预留数: controlRows.get().n};
  }

  function diagnostics() {
    const at = Date.now();
    const {activity, issues} = fixture;
    const seconds = stamp => stamp == null ? null : round((stamp - start) / 1000);
    const details = [];
    for (const [accountId, job] of active) {
      const saved = read(accountId);
      const current = db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountId);
      const values = current && JSON.parse(current.data);
      const room = values?.rooms.rows.find(row => row.roomId === job.lease.roomId);
      details.push({合成户序号: data.byId.get(accountId).index, 生效秒: seconds(job.at), 最近续租秒: seconds(saved?.renewedAt),
        原回执到期秒: seconds(job.until), 库内到期秒: seconds(saved?.leaseUntil), 授权截止秒: seconds(saved?.expiresAt),
        下次续租秒: round(job.next / 1000), 续租中: !!job.renewal, 续租成功: job.renewals,
        明细采样秒: seconds(values?.detail.at), 明细部分数据: values?.detail.partial, 场次采样秒: seconds(room?.observedAt),
        订单快照秒: seconds(room?.orders?.asOf), ...sampling(accountId, room, at)});
    }
    return {秒: seconds(at), 目录就绪: fixture.center.center.health().directoryReady,
      目录复核中: !!fixture.directoryRead(), 最近目录开始秒: seconds(activity.directoryAt),
      最近目录完成秒: seconds(activity.finishedAt), 最近目录切换中断秒: seconds(activity.interruptedAt),
      传输异常: {...issues}, ...fixture.crm?.summary(), ...summary(), 释放前租约: details,
      操作拒绝: refusals, 请求异常: fixture.audit.errors, 传输尝试异常: fixture.audit.attempts,
      ...(policy && counters.申请次数 && {风控记录: db.prepare("SELECT action,accountId,at,reason FROM td_safety_event WHERE action NOT IN ('claimManaged','configure')").all()}),
      预检中户数: preparing.size, 预检已刷新户数: accepted.size};
  }

  async function release() {
    stop.abort();
    await Promise.all([...preparing.values()].map(job => job.work));
    if (!counters.申请次数) {
      if (preparationError) throw preparationError;
      return;
    }
    await Promise.all([...active.values()].map(job => job.renewal));
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_managed_lease'").get()) return;
    const held = db.prepare('SELECT accountId, roomId, leaseId FROM td_managed_lease WHERE leaseUntil IS NOT NULL').all();
    const results = await Promise.allSettled(held.map(lease => send('releaseManaged', lease)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    counters.释放后有效租约数 = db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n;
    assert.equal(counters.释放后有效租约数, 0);
    assert.equal(controlRows.get().n, 0);
    console.log('租约清理', JSON.stringify({...counters, 广告操作预留数: controlRows.get().n, 写入: fixture.stats.writes}));
    if (preparationError) throw preparationError;
    if (renewalError) throw renewalError;
  }

  function verify() {
    const result = summary();
    assert.equal(active.size, managed, '授权、订单、场次或明细未全部就绪，租约未全部生效');
    assert.equal(preparing.size, 0);
    for (const [id, entry] of accepted) {
      assert.ok(active.has(id));
      assert.equal(entry.pending, 0);
    }
    assert.equal(counters.申请次数, managed);
    policy?.verify();
    assert.equal(counters.续租拒绝, 0);
    assert.ok([...active.values()].every(job => job.renewals > 0), '实际观测时长不足以逐户验证续租');
    assert.equal(counters.释放回读户数, managed);
    assert.equal(fixture.leased.size, 0);
    assert.ok(result.激活后最少更新次数 >= 2, '须在每户租约生效后观察至少两轮明细更新');
    assert.ok(result.托管期间最大明细年龄毫秒 < 120_000);
    return result;
  }
  return {tick, summary, release, verify, diagnostics};
}

async function run(t) {
  assert.equal(resolve(process.env.OCEANENGINE_TEST_PROJECT_DIR), resolve(root));
  assert.equal(resolve(tmpdir(), '..', 'home'), process.env.HOME);
  if (process.platform === 'linux') assert.match(tmpdir(), /^\/tmp\/td-transport-[^/]+\/tmp$/u);
  else assert.match(tmpdir(), /^\/private\/tmp\/oe-test-[^/]+\/run\/tmp$/u);
  const started = Math.floor(Date.now() / 1000) * 1000;
  const data = makeData(started);
  const fixture = await startLocal(t, data, started);
  const monitor = observe(data, fixture);
  const leases = managed ? await leaseChecks(t, data, fixture, monitor) : null;
  const times = [], overview = [], focused = [];
  const {start, counters, issues, stats, center} = fixture;
  console.log('启动', JSON.stringify({总户: total, 主投: live, 设备: deviceCount, 实测秒: duration,
    ...(policyEnabled && {正式权限: '2.1', 管理员: data.devices.at(-1).grant.id, 托管投手: data.devices[0].grant.id}),
    ...(managed && {托管预选户: managed}), ...(crmEnabled && {订单来源: '本地合成 CRM 分页与真实订单适配器'}),
    关联户: data.accounts.filter(row => row.linked).length, 责任设备授权户: data.devices[0].scope.size,
    单机最多户: Math.max(...data.devices.map(device => device.scope.size)), 频控毫秒: [220, 450, 650], 智擎项目间隔毫秒: 550}));
  const end = duration * 1000;
  let active, failure, lastState, leaseResult;
  const errors = new Set();
  async function production(offset) {
    for (const [delay, mode, samples] of [[3000, 'summary', overview], [7000, 'account', focused]]) {
      if (offset + delay + 2000 > end) break;
      await wait(Math.max(0, start + offset + delay - Date.now()), undefined, {signal: t.signal});
      await inspectClients(t, data, fixture, monitor, samples, false, mode);
    }
  }
  function productionStats() {
    return {概要样本数: overview.length, 概要P95毫秒: p95(overview), 单户样本数: focused.length, 单户P95毫秒: p95(focused),
      ...(managed && {单户最长毫秒: round(Math.max(...focused))})};
  }
  try {
    for (let offset = 0; ; offset = Math.min(offset + 2000, end)) {
      await wait(Math.max(0, start + offset - Date.now()), undefined, {signal: t.signal});
      if (failure) throw failure;
      const point = monitor.measure();
      const final = offset === end;
      const progress = final || offset > 0 && offset % 60_000 === 0;
      if (leases) await leases.tick(point, offset, final);
      if (offset % 15_000 === 0 || progress || offset === 10_000) {
        await active;
        if (failure) throw failure;
        lastState = await inspectClients(t, data, fixture, monitor, times, offset === 0 || final, undefined);
        if (progress) console.log('进度', JSON.stringify({...point, ...lastState, 快照次数: times.length, P95毫秒: p95(times),
          ...productionStats(), ...leases?.summary(), ...fixture.crm?.summary(),
          只读请求: stats.requests, 报表: counters.report ?? 0, 目录轮次: counters.grants, 异常: issues}));
        if (!final && offset % 30_000 === 0) active = production(offset).catch(error => { failure = error; });
      }
      if (final) break;
    }
  } catch (error) {
    errors.add(error);
  }
  if (leases) {
    let evidence;
    try { evidence = leases.diagnostics(); }
    catch (error) { errors.add(error); }
    try {
      await leases.release();
      if (!errors.size) leaseResult = leases.verify();
    } catch (error) {
      errors.add(error);
    }
    if (errors.size) console.log('托管异常', JSON.stringify(evidence));
  }
  if (errors.size > 1) throw new AggregateError([...errors], '验收或租约清理异常');
  if (errors.size) throw [...errors][0];
  fixture.check();
  assert.equal(overview.length, deviceCount * (1 + Math.floor((end - 5000) / 30_000)));
  assert.equal(focused.length, deviceCount * (1 + Math.floor((end - 9000) / 30_000)));
  assert.equal(stats.blocked, deviceCount * 2);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_center_watch').get().n, 0);
  assert.equal(center.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.ok(stats.grants >= stats.requests && stats.requests > 0);
  console.log('汇总', JSON.stringify({...monitor.summary(), 分组: counters, 传输异常: issues,
    中心峰值并发: stats.peak, 首次目录核齐前单户拒绝: stats.initialDenied, 越权拒绝: stats.blocked, 越权返回: 0, 写入: stats.writes,
    重复触发: stats.duplicates, 设备快照次数: times.length, 快照P95毫秒: p95(times),
    ...productionStats(), 责任设备核算场次: lastState.责任设备核算场次, ...leaseResult, ...fixture.crm?.verify()}));
}

if (process.argv.length > 3) throw new Error('仅接受单个隔离入口参数');
if (process.argv[2] === '--systemd-isolated') {
  await systemdIsolated();
} else if (process.platform !== 'darwin') {
  throw new Error('Linux 验收须在隔离的 systemd 服务内指定 --systemd-isolated');
} else if (process.argv[2] === '--isolated') {
  test('企业乙真实时钟传输层持续验收', {timeout: (duration + 90) * 1000}, run);
} else if (process.argv.length === 2) {
  isolated();
} else {
  throw new Error('未知验收入口参数');
}
