import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {lstat, mkdir, mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {createServer as createHttp} from 'node:http';
import {createServer as createUnix} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

const organization = '9600000000000000001';
const company = '示例乙企业有限公司';
const total = 304, planned = [10, 133, 461, 646];
const ids = Array.from({length: total}, (_, i) => String(9300000000000000000n + BigInt(i)));
const handles = new Map(ids.map((id, i) => [id, String(9310000000000000000n + BigInt(i % 61))]));
const raw = JSON.rawJSON;
const log = (label, data) => console.log('# ' + label + ' ' + JSON.stringify(data));

async function isolated() {
  if (process.argv.length !== 3 || process.argv[2] !== '--systemd-isolated') throw new Error('须指定 --systemd-isolated');
  if (process.platform !== 'linux') throw new Error('仅限 Linux systemd 隔离服务');
  assert.ok(process.getuid() === process.geteuid() && process.getuid() >= 61184 && process.getuid() <= 65519 &&
    process.getgid() === process.getuid() && process.getegid() === process.getgid(), '须使用非 root 的动态用户');
  assert.match(process.env.INVOCATION_ID ?? '', /^[0-9a-f]{32}$/u);
  assert.ok(!process.env.CREDENTIALS_DIRECTORY, '禁止加载宿主凭据');
  const status = await readFile('/proc/self/status', 'utf8');
  assert.match(status, /^NoNewPrivs:\s+1$/mu);
  assert.match(status, /^CapEff:\s+0+$/mu);
  assert.deepEqual(await readdir('/sys/class/net'), ['lo']);
  const links = (await readFile('/proc/net/dev', 'utf8')).split('\n').filter(line => line.includes(':'));
  assert.deepEqual(links.map(line => line.split(':')[0].trim()), ['lo']);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map(line => line.split(' '));
  const mounted = (path, mode) => mounts.findLast(fields => fields[4] === path && fields[5].split(',').includes(mode));
  const temporary = mounted('/tmp', 'rw'), run = mounted('/run', 'ro');
  assert.ok(temporary && (temporary[3] !== '/' || temporary[temporary.indexOf('-') + 1] === 'tmpfs'), '缺少独立临时挂载');
  assert.ok(run && run[run.indexOf('-') + 1] === 'tmpfs', '须使用只读 /run 临时文件系统');
  for (const path of ['/run/oe-delivery-orgbravo.sock', '/run/credentials/ai-ocean-orgbravo-v2.service/orgbravo-orders.token',
    '/etc/ai-ocean-orgbravo-v2/config.json', '/var/lib/ai-ocean-orgbravo-v2/orgbravo-v2.sqlite', '/opt/ai-ocean-orgbravo-v2/current']) {
    await assert.rejects(lstat(path), error => ['ENOENT', 'EACCES', 'EPERM'].includes(error.code), '企业乙宿主路径仍可见');
  }
}

function dataFor(kind, query) {
  if (kind === 'grants') return {list: [{account_name: company, account_id: raw(organization),
    account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true}]};
  if (kind === 'enterprise') {
    assert.equal(query.get('enterprise_organization_id'), organization);
    const offset = Number(query.get('cursor') ?? 0);
    assert.ok(offset >= 0 && offset < total && offset % 100 === 0);
    return {accounts: ids.slice(offset, offset + 100).map((id, i) => ({
      account_id: raw(id), account_type: 'AD', name: '合成广告户' + (offset + i),
    })), ...(offset + 100 < total && {cursor: String(offset + 100)})};
  }
  const page = list => ({list, page_info: {page: 1, page_size: Number(query.get('page_size')),
    total_page: list.length ? 1 : 0, total_number: list.length}});
  if (kind === 'advertiser' || kind === 'costs') {
    const batch = kind === 'advertiser' ? JSON.parse(query.get('advertiser_ids')) : query.get('account_ids').slice(1, -1).split(',');
    assert.ok(batch.length > 0 && batch.length <= 100 && new Set(batch).size === batch.length && batch.every(id => handles.has(id)));
    if (kind === 'advertiser') return batch.map(id => ({id: raw(id), company}));
    assert.equal(query.get('start_date'), query.get('end_date'));
    return page([]);
  }
  const id = query.get('advertiser_id'), handle = handles.get(id);
  assert.ok(handle);
  if (kind === 'awemes') return page([{advertiser_id: raw(id), aweme_id: handle,
    aweme_name: '合成主播' + handle.slice(-2), auth_status: 'AUTHRIZED'}]);
  assert.equal(kind, 'rooms');
  assert.deepEqual(JSON.parse(query.get('filtering')), {aweme_ids: [handle]});
  return page([]);
}

function observeRooms(ocean) {
  const reads = [], rooms = ocean.rooms;
  let order = 0;
  ocean.rooms = (id, ...args) => {
    const read = {id, startedAt: Date.now(), begin: ++order};
    const pending = rooms(id, ...args);
    const finish = issue => reads.push({...read, issue, at: Date.now(), end: ++order});
    pending.then(() => finish(null), error => finish(error.kind ?? 'failure'));
    return pending;
  };
  return reads;
}

function verifyReceipts(retryAt, reads, sent, saved, checks) {
  const receipts = [], broken = new Set();
  let index = 0, reset = 0, interrupted = 0, expired = 0, superseded = 0;
  for (const read of reads) {
    if (read.at < retryAt) continue;
    if (index === saved.length) break;
    if (read.issue) {
      assert.equal(read.issue, 'directoryChange', '恢复期间出现非目录复核导致的直播间读取失败');
      const next = checks.find(row => row.verifiedAt >= read.at);
      assert.ok(next, '中断的直播间读取须有对应的目录复核');
      broken.add(next.verifiedAt);
      interrupted++;
      reset = read.end;
      receipts.length = 0;
      continue;
    }
    const {id, at, verifiedAt, data} = saved[index++];
    assert.ok(read.id === id && read.at <= at, '成功的直播间读取须按完成顺序逐笔入库');
    assert.ok(sent.some(call => call.id === id && call.wall >= read.startedAt && call.wall <= read.at && call.ok),
      '直播间回执缺少对应的回环 HTTP 成功响应');
    const {awemes, rooms} = JSON.parse(data);
    assert.ok(rooms.at === at && !rooms.failures && !awemes.failures && awemes.at <= at && at - awemes.at < 1_800_000);
    assert.equal(rooms.day, new Date(at + 28_800_000).toISOString().slice(0, 10));
    if (at < verifiedAt || at - verifiedAt >= 60_000) {
      expired++;
      reset = read.end;
      receipts.length = 0;
      continue;
    }
    if (read.startedAt < retryAt || read.begin < reset) {
      superseded++;
      continue;
    }
    receipts.push(at);
    assert.ok(receipts.length < 8 || index === saved.length, '连续八笔成功后退避未及时清除');
  }
  log('回执复核', {冷却后入库数: saved.length, 有效入库数: saved.length - expired - superseded,
    重置次数: interrupted + expired, 读取中断数: interrupted, 已过目录有效期: expired, 旧序列在途: superseded,
    中断复核次数: broken.size, 正常复核次数: checks.length - broken.size, 连续有效回执毫秒: receipts.map(at => at - retryAt)});
  assert.equal(index, saved.length, '存在未匹配实际直播读取的入库记录');
  assert.equal(receipts.length, 8, '清除直播间退避时须已有八笔冷却后有效回执');
  return receipts;
}

function audit(db, ocean) {
  const reads = observeRooms(ocean);
  db.exec(`
    CREATE TEMP TABLE room_saved(checkedAt, id, at, verifiedAt, data);
    CREATE TEMP TABLE directory_checks(checkedAt, verifiedAt);
    CREATE TEMP TABLE recovery(checkedAt, retryAt, failures);
    CREATE TEMP TRIGGER room_saved_entry AFTER UPDATE OF data ON main.td_center_account
    WHEN EXISTS (SELECT 1 FROM td_center_read_throttle WHERE kind='rooms')
      AND json_extract(NEW.data,'$.rooms.at') IS NOT NULL
      AND json_extract(NEW.data,'$.rooms.at') IS NOT json_extract(OLD.data,'$.rooms.at')
    BEGIN
      INSERT INTO room_saved SELECT checkedAt, NEW.accountId, json_extract(NEW.data,'$.rooms.at'),
        (SELECT verifiedAt FROM td_center_directory), NEW.data FROM td_center_read_throttle WHERE kind='rooms';
    END;
    CREATE TEMP TRIGGER directory_checked AFTER INSERT ON main.td_center_directory
    BEGIN
      INSERT INTO directory_checks SELECT checkedAt, NEW.verifiedAt FROM td_center_read_throttle WHERE kind='rooms';
    END;
    CREATE TEMP TRIGGER room_recovered AFTER DELETE ON main.td_center_read_throttle WHEN OLD.kind='rooms'
    BEGIN
      INSERT INTO recovery VALUES(OLD.checkedAt,OLD.retryAt,OLD.failures);
    END;
  `);
  const current = db.prepare('SELECT kind,checkedAt,retryAt,failures FROM td_center_read_throttle');
  const history = db.prepare('SELECT * FROM recovery WHERE checkedAt=? ORDER BY rowid DESC LIMIT 1');
  const entries = db.prepare('SELECT * FROM room_saved WHERE checkedAt=? AND at>=? ORDER BY rowid');
  const directories = db.prepare('SELECT verifiedAt FROM directory_checks WHERE checkedAt=? AND verifiedAt>=? ORDER BY rowid');
  const saved = db.prepare("SELECT json_extract(data,'$.rooms.at') AS at FROM td_center_account WHERE accountId=?");
  return (event, late, sent) => {
    const rows = current.all();
    assert.ok(rows.length <= 1 && rows.every(row => row.kind === 'rooms'));
    if (!event || event.cleared) return assert.equal(rows.length, 0);
    if (rows.length) {
      const {checkedAt, retryAt, failures} = rows[0];
      assert.equal(failures, 1);
      assert.ok(checkedAt >= event.wall);
      if (event.waitMs > 30_000) assert.ok(retryAt >= event.wall + event.waitMs && retryAt <= checkedAt + event.waitMs + 250);
      else assert.equal(retryAt - checkedAt, 30_000);
      event.limit ??= {checkedAt, retryAt};
      assert.deepEqual(event.limit, {checkedAt, retryAt});
      if (late && !late.released) {
        late.released = true;
        late.reply();
      }
      return;
    }
    if (!event.limit) return;
    const row = history.get(event.limit.checkedAt);
    assert.ok(row && row.failures === 1 && row.retryAt === event.limit.retryAt, '直播间退避记录异常消失');
    const receipts = verifyReceipts(row.retryAt, reads, sent, entries.all(row.checkedAt, row.retryAt),
      directories.all(row.checkedAt, row.retryAt));
    if (event.planned === planned[0]) {
      const at = saved.get(late.id).at;
      assert.ok(at >= row.checkedAt && at < row.retryAt, '提前发出、冷却中送达的成功须独立保存');
    }
    event.cleared = receipts.at(-1);
    log('退避清除', {触发秒: event.planned, 连续受限次数: row.failures, 退避毫秒: row.retryAt - row.checkedAt,
      实际重试等待毫秒: Math.round(event.firstSent - event.at), 有效回执: receipts.length,
      首次成功等待毫秒: receipts[0] - row.retryAt, 恢复耗时毫秒: event.cleared - row.checkedAt});
  };
}

async function run(t) {
  const base = await mkdtemp('/tmp/td-room-');
  t.after(async () => {
    await rm(base, {recursive: true, force: true});
    await assert.rejects(lstat(base), {code: 'ENOENT'});
    log('临时目录清理', {剩余: 0});
  });
  const directory = join(base, 'center'), home = join(base, 'home');
  for (const path of [home, directory]) await mkdir(path, {mode: 0o700});
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {HOME: home, TMPDIR: base, LANG: 'C.UTF-8', TZ: 'UTC'});
  assert.equal(tmpdir(), base);
  const {createOceanTransport, createOrgbravoReadThrottle} = await import('../../../src/orgbravo/ocean-transport.mjs');
  const {orgbravoAppId: appId} = await import('../../../src/orgbravo/spi-protocol.mjs');
  const {createOcean} = await import('../../../src/orgbravo/ocean.mjs');
  const {oceanPaths: paths} = await import('../../../src/orgbravo/ocean-data.mjs');
  const {startCenter} = await import('../../../src/orgbravo/server.mjs');
  const {centerState} = await import('../../../src/orgbravo/client-center.mjs');
  const throttle = createOrgbravoReadThrottle();
  assert.equal(throttle.intervalMs(paths.rooms), 220);
  const names = new Map(Object.entries(paths).map(([key, path]) => ['/open_api/' + path, key]));
  const calls = {}, faults = [], issues = {}, sockets = new Set();
  const token = randomBytes(32).toString('hex'), socketPath = join(directory, 'grant.sock');
  const lifetime = new AbortController();
  let center, start, late, failure, grants = 0, writes = 0;
  const broker = createUnix(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    grants++;
    socket.end(JSON.stringify({app_id: raw(appId), access_token: token, access_token_expires_at: Date.now() + 60_000}));
  });
  const sends = channel('http.client.request.start');
  const sent = ({request}) => {
    if (!request.path.startsWith('/open_api/')) return;
    try {
      const {pathname, searchParams} = new URL(request.path, 'http://127.0.0.1');
      const kind = names.get(pathname), list = calls[kind] ??= [];
      const at = performance.now() - start;
      const gap = list.length ? at - list.at(-1).at : null;
      const interval = throttle.intervalMs(paths[kind]);
      assert.ok(gap === null || gap >= interval - 10, kind + ' 只读请求发送过早');
      if (kind !== 'rooms') assert.equal(interval, 220);
      const item = {at, gap, interval, wall: Date.now(), id: searchParams.get('advertiser_id')};
      list.push(item);
      const event = faults.at(-1);
      if (kind !== 'rooms' || !event) return;
      assert.ok(event.limit && item.wall >= event.limit.retryAt && at >= event.at + event.waitMs, '直播间提前重试');
      event.firstSent ??= at;
      if (event.successes < 8) assert.equal(interval, event.doubled);
      if (at - event.first < 60_000) assert.ok(interval >= 330);
      if (event.intervals.at(-1) !== interval) event.intervals.push(interval);
    } catch (error) { failure ??= error; }
  };
  const http = createHttp((req, res) => {
    try {
      const {pathname, searchParams: query} = new URL(req.url, 'http://127.0.0.1');
      const kind = names.get(pathname);
      if (req.method !== 'GET') writes++;
      assert.equal(req.method, 'GET');
      assert.equal(req.socket.remoteAddress, '127.0.0.1');
      if (kind === 'grants') assert.ok(query.get('access_token') === token && !req.headers['access-token']);
      else assert.ok(req.headers['access-token'] === token && !query.has('access_token'));
      const data = dataFor(kind, query);
      const reply = code => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({code, data}));
      if (kind !== 'rooms') return reply(0);
      const call = calls.rooms.at(-1);
      assert.equal(call.id, query.get('advertiser_id'));
      const at = performance.now() - start;
      if (!late && at >= 4000 && at < 10_000) {
        late = {id: call.id, reply: () => reply(0)};
        return;
      }
      const due = planned[faults.length];
      if (due !== undefined && at >= due * 1000) {
        assert.ok(late && (!faults.length || faults.at(-1).cleared));
        const waitMs = faults.length ? 15_000 : 40_000;
        faults.push({planned: due, at, wall: Date.now(), waitMs, successes: 0, intervals: [], doubled: Math.min(880, call.interval * 2)});
        log('直播间限流', {计划秒: due, 实际毫秒: Math.round(at), 错误码: 40110, 平台等待毫秒: waitMs});
        res.setHeader('X-RateLimit-RetryIn', String(waitMs / 1000));
        return reply(40110);
      }
      reply(0);
    } catch (error) {
      failure ??= error;
      res.writeHead(500).end();
    }
  });
  sends.subscribe(sent);
  try {
    broker.listen(socketPath);
    await once(broker, 'listening');
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const get = createOceanTransport({appId, socketPath, root: 'http://127.0.0.1:' + http.address().port + '/open_api/',
      apiTimeoutMs: 10_000, grantTimeoutMs: 2000, maxResponseBytes: 8 * 1024 * 1024, throttle,
      onIssue({path, category, code}) {
        issues[category] = (issues[category] ?? 0) + 1;
        if (category === 'directoryChange') return;
        if (path === paths.rooms && (category === 'business' && code === 40110 || category === 'cooldown' && code === 429)) return;
        failure ??= new Error('意外只读错误 ' + category + ' ' + code);
      }});
    const ocean = createOcean({async get(path, params, deadline) {
      const value = await get(path, params, AbortSignal.any([deadline, lifetime.signal]));
      if (path === paths.rooms) {
        const call = calls.rooms.findLast(item => item.id === params.advertiser_id);
        call.ok = true;
        const event = faults.at(-1);
        if (event && call.at > event.at) {
          event.first ??= performance.now() - start;
          event.successes++;
        }
      }
      return value;
    }});
    const deviceToken = randomBytes(32).toString('hex');
    const device = {id: 'rooms', accountIds: ids, tokenHash: createHash('sha256').update(deviceToken).digest('hex'),
      expiresAt: Date.now() + 1_300_000};
    start = performance.now();
    center = await startCenter({directory, ocean, devices: [device], adminDeviceIds: [device.id],
      collectionAccountIds: ids, requireManagedPolicy: true});
    const check = audit(center.db, ocean);
    const state = () => centerState({url: center.url, token: deviceToken}, t.signal, 'summary');
    let confirmed, complete, healthySince, worst = 0, maxCostAge = 0, next = 0;
    const offsets = {};
    for (;;) {
      await wait(1000, undefined, {signal: t.signal});
      const view = await state();
      if (failure) throw failure;
      const elapsed = Math.round(performance.now() - start), now = Date.now();
      const event = faults.at(-1);
      check(event, late, calls.rooms);
      assert.ok(!view.health.throttled && !view.health.collectorError);
      assert.equal(view.rooms.length + view.controlAccountIds.length + writes, 0);
      if (!view.health.directoryReady) {
        assert.ok(elapsed < 10_000 && !confirmed);
        continue;
      }
      assert.deepEqual(view.accounts.map(row => row.accountId), ids);
      const {rooms, awemes} = view.health.directory;
      const overdue = view.health.collection?.rooms?.pending ?? 0;
      worst = Math.max(worst, overdue);
      const seen = new Set();
      let costs = 0;
      for (const account of view.accounts) {
        assert.ok(account.costAt === null && account.costFen === null);
        if (Number.isSafeInteger(account.costQueriedAt)) {
          costs++;
          maxCostAge = Math.max(maxCostAge, now - account.costQueriedAt);
        }
        for (const row of account.awemes) {
          assert.equal(row.awemeId, handles.get(account.accountId));
          seen.add(row.awemeId);
        }
      }
      if (elapsed > 10_000 && (now + 28_800_000) % 86_400_000 > 10_000) assert.equal(costs, total);
      assert.ok(maxCostAge < 90_000, '直播间限流中消耗未持续复核');
      if (awemes === total && seen.size === 61) confirmed ??= elapsed;
      if (rooms === total) {
        complete ??= elapsed;
        if (event?.cleared) event.full ??= now - event.wall;
      }
      if (faults.length === planned.length && event.cleared && rooms === total && costs === total && !view.health.degraded) {
        healthySince ??= elapsed;
      } else healthySince = undefined;
      const final = elapsed >= 1_000_000 && healthySince !== undefined && elapsed - healthySince >= 300_000;
      if (elapsed >= next || final) {
        const intervals = {};
        for (const [kind, list] of Object.entries(calls)) {
          intervals[kind] = list.slice(offsets[kind] ?? 0).map(row => row.gap === null ? null : Math.round(row.gap));
          offsets[kind] = list.length;
        }
        log('采集进度', {毫秒: elapsed, 授权户: awemes, 抖音号: seen.size, 直播有效户: rooms, 超时户: overdue,
          日报无记录户: costs, 各接口相邻发送间隔毫秒: intervals});
        next += 60_000;
      }
      if (!final) continue;
      assert.ok(confirmed && complete && seen.size === 61 && !overdue);
      assert.equal(issues.business, planned.length);
      assert.equal(throttle.intervalMs(paths.rooms), 220);
      assert.ok(calls.rooms.some(row => row.interval === 330));
      assert.ok(grants >= Object.values(calls).reduce((n, list) => n + list.length, 0));
      assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_center_point').get().n, 0);
      assert.equal(center.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      log('验收汇总', {实测毫秒: elapsed, 设备: 1, 广告户: total, 抖音号: seen.size, 最初全量授权毫秒: confirmed,
        首次核齐直播毫秒: complete, 最差超时户: worst, 最后超时户: overdue, 最后直播有效户: rooms,
        连续核齐毫秒: elapsed - healthySince, 日报无记录户: costs, 最长消耗查询年龄毫秒: maxCostAge,
        限流后核齐毫秒: faults.map(row => row.full ?? null), 各轮发送间隔毫秒: faults.map(row => row.intervals),
        只读请求数: offsets, 传输诊断: issues, 广告写入: writes});
      break;
    }
  } finally {
    lifetime.abort();
    try {
      await center?.close();
      if (center) assert.equal(center.db.isOpen, false);
    } finally {
      sends.unsubscribe(sent);
      for (const socket of sockets) socket.destroy();
      http.closeAllConnections();
      await Promise.all([http, broker].map(server => new Promise(resolve => server.close(resolve))));
    }
  }
}

await isolated();
process.umask(0o077);
const reporter = '--test-reporter=tap';
if (process.execArgv.includes(reporter)) {
  await test('企业乙直播间共享限流与 304 户恢复', {timeout: 1_180_000}, run);
} else {
  const child = spawnSync(process.execPath, [reporter, ...process.argv.slice(1)], {
    env: {INVOCATION_ID: process.env.INVOCATION_ID}, stdio: 'inherit', timeout: 1_199_000, killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
