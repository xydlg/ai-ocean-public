import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {desktopFiles, readSources, writeRelease} from '../scripts/orgbravo-release-files.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';

const isolated = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const accountId = '91000000000000000101', projectId = '91000000000000000102', taskId = '91000000000000000103';
const otherTask = taskId + '9';
const day = beijingDay(Date.now());
const midnight = beijingMidnight(day);
const previousDay = beijingDay(midnight - 1), nextDay = beijingDay(midnight + 86_400_000);
const timezoneId = 'America/Chicago';
const project = {accountId, projectId, day, edition: 'standard', id: projectId};
const task = {...project, edition: 'task', id: taskId};
const noPrices = {rate: null, parentBidFen: null, taskBidFen: null};
const projectList = '/ad/web/std/manage?aadvid=' + accountId + '&filter=%7B%7D' +
  '&st=%2522' + day + '%2522&et=%2522' + day + '%2522';

const uuid = '12345678-1234-4abc-8000-111111111111';
const otherUuid = '12345678-1234-4abc-8000-222222222222';
const marked = projectList + '&uuid=' + uuid;
const controlQuery = '?uuid=' + uuid + '&aadvid=' + accountId + '&filter={}' +
  '&st=%2522' + day + '%2522&et=%2522' + day + '%2522';
const controlList = '/ad/web/std/manage' + controlQuery;
const controlDrawer = '/ad/web/std/manage/std-drawer/control/' + projectId + '/2/audience' + controlQuery;
const invalidDrawers = {
  定向抽屉替换标识: controlDrawer.replace(uuid, otherUuid),
  定向抽屉重复标识: controlDrawer + '&uuid=' + uuid,
  定向抽屉更换账户: controlDrawer.replace(accountId, accountId + '9'),
  定向抽屉更换日期: controlDrawer.replaceAll(day, previousDay),
  定向抽屉只调整顺序: controlDrawer.replace('{}', '%7B%7D'),
  定向抽屉额外参数: controlDrawer + '&source=test',
  定向抽屉更换项目: controlDrawer.replace(projectId, projectId + '9'),
  定向抽屉路径非数字: controlDrawer.replace('/2/', '/a/'),
  其他路径重排查询串: controlDrawer.replace('/control/', '/adjust/'),
};
const controlReturns = {
  定向抽屉保留新查询串: controlList,
  定向抽屉返回后更换标识: controlList.replace(uuid, otherUuid),
  定向抽屉返回后恢复旧查询串: marked,
  定向抽屉返回后父开关变化: controlList,
  定向抽屉返回后项目列表变化: controlList,
};
const earlyUuid = ['加载中替换标识', '翻页替换标识', '抽屉替换标识', '抽屉移除标识', '返回时移除标识',
  ...Object.keys(invalidDrawers), ...Object.keys(controlReturns)];
const delayedUuid = ['首屏补标识后读取项目', '首屏补标识后读取任务', '首次读表后挂载账户和项目'];
const invalidList = {
  重复标识: marked + '&uuid=' + uuid,
  无效标识: projectList + '&uuid=invalid',
  额外参数: marked + '&source=test',
  删除日期: marked.replace(/&st=[^&]+&et=[^&]+/u, ''),
  变更日期: marked.replaceAll(day, previousDay),
  变更户号: marked.replace(accountId, accountId + '1'),
  调整参数顺序: marked.replace('aadvid=' + accountId + '&filter=%7B%7D', 'filter=%7B%7D&aadvid=' + accountId),
};

function tlsIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const der = (tag, ...fields) => {
    const value = Buffer.concat(fields), n = value.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), value]);
  };
  const seq = (...fields) => der(0x30, ...fields);
  const time = offset => der(0x18, Buffer.from(new Date(Date.now() + offset).toISOString().slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = seq(der(0x31, seq(der(6, Buffer.from('550403', 'hex')), der(12, Buffer.from('127.0.0.1')))));
  const algorithm = seq(der(6, Buffer.from('2a8648ce3d040302', 'hex')));
  const data = seq(der(2, Buffer.from([1])), algorithm, name, seq(time(-60_000), time(3_600_000)), name,
    publicKey.export({format: 'der', type: 'spki'}));
  const cert = seq(data, algorithm, der(3, Buffer.from([0]), sign('sha256', data, privateKey)));
  return {cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/gu).join('\n') +
    '\n-----END CERTIFICATE-----\n', key: privateKey.export({type: 'pkcs8', format: 'pem'})};
}

function dates(start, end) {
  return `<input readonly placeholder="请选择开始日期" value="${start}">
    <input readonly placeholder="请选择结束日期" value="${end}">`;
}

function toggle(on) {
  return `<td class="td-switch"><div data-auto-id="oc-switch">
    <button data-event="开关" class="ovui-switch ${on ? 'ovui-switch--checked' : ''}" data-e2e="switch">
      ${on ? '开启' : '<span class="ovui-switch__thumb--to-unchecked">关闭</span>'}
    </button></div></td>`;
}

function pager(name) {
  return `<div class="ovui-pagination"><span class="ovui-page-total">共 2 条记录</span>
    <span class="ovui-page-select"><input readonly value="1 条/页"></span><ul class="ovui-page-turner">
      <li data-event="${name}首页" class="ovui-page-turner__item--active">1</li><li>2</li>
      <li data-event="${name}下页"><span class="ovui-page-turner__next-icon">下一页</span></li>
    </ul></div>`;
}

function formHtml(mode) {
  const absolute = mode === '绝对价';
  const radio = (name, active) => `<span class="ovui-radio-item ${active ? 'ovui-radio-item--checked' : ''}">${name}</span>`;
  const field = (value, unit) => `<div class="oc-row-input-number"><input type="text" value="${value}">${unit}</div>`;
  const price = mode === '缺任务价' ? '—' : '24.00 元';
  return `<form class="oriented-control"><span>项目ID：${projectId}</span>
    <span>任务ID：${mode === '错表单' ? otherTask : taskId}</span>
    <div><h3>任务名称</h3><textarea>选定任务</textarea></div>
    <div><h3>调控出价</h3><div role="radiogroup">${radio('按百分比', !absolute)}${radio('按绝对值', absolute)}</div>
    <div class="control-table">
      <div class="table-header"><div>当前项目设置</div><div>调控修改规则</div><div>调控任务设置</div></div>
      <div class="table-row"><div class="table-col">出价：${mode === '缺父价' ? '—' : mode === '父价冲突' ? '21.00元' : '20.00元'}</div>
        <div class="table-col">${absolute ? '按绝对值' : '增幅' + field(mode === '缺比例' ? '' : '20.00', '%')}</div>
        <div class="table-col">${absolute ? field('22.35', '元') : price}</div></div></div></div>
    <label><input type="checkbox" checked>地域</label><input value="300.01" aria-label="预算">
    <button data-event="取消" type="button">取消</button><button data-event="确定" type="submit">确定</button>
  </form>`;
}

function drawerHtml(mode, start, end) {
  return `<aside class="ovui-drawer" role="dialog">
    <button data-auto-id="drawer-close-btn" data-event="关闭">关闭</button>
    <span class="tag-text-info__text">项目ID：${mode === '错项目' ? projectId + '1' : projectId}</span>
    <div class="ovui-tabs__tab--active"><span data-e2e="project_detail_tab_control">调控</span></div>
    <div class="tab-content"><div role="radiogroup"><span class="ovui-radio-item">素材起量</span>
      <span class="ovui-radio-item ovui-radio-item--checked">定向溢价</span></div>
      <div class="adjustTask">${dates(start, mode === '错任务日期' ? '2001-01-01' : end)}
        <input placeholder="输入任务名称或ID"><input readonly aria-label="任务状态" value="全部">
        <table><thead><tr><th>开关</th><th>任务名称</th><th>任务ID</th><th>任务状态</th><th>操作</th></tr></thead>
          <tbody></tbody></table>${pager('任务')}</div></div>
  </aside>`;
}

function projectHtml(mode, start, end) {
  const drawer = Object.hasOwn(controlReturns, mode) ? controlDrawer : invalidDrawers[mode];
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>合成项目</title>
    <header class="navigator-ocean-navigator-user-account-info-description-default">ID：${mode === '错户' ? accountId + '7' : accountId}</header>
    ${mode === '限流' ? '<div role="alert">请求过于频繁</div>' : ''}
    <div class="oc-promotion-tool-bar">${dates(mode === '项目开始日不符' ? previousDay : start, mode === '项目结束日不符' ? nextDay : end)}</div>
    <section class="common-table-root">
      <input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>
      <div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>
      <div class="ovui-table__head-wrapper"><table><thead><tr>
        <th class="ovui-th">项目名称</th><th class="ovui-th">开关</th></tr></thead></table></div>
      <div class="ovui-table__body-wrapper"><table><tbody><tr>
        <td><div class="oc-promotion-product-adinfo-id-wrap">ID：${projectId}9</div>
          <span class="oc-promotion-product-adinfo-more-info-text" data-event="素材">素材</span>
          <div class="setting-item"><span>出价</span><span>20.00 元</span></div></td>
        ${toggle(mode !== '项目已关闭')}
      </tr></tbody></table></div>${pager('项目')}
    </section>
    <script>
      const mode = ${JSON.stringify(mode)}, select = selector => document.querySelector(selector);
      const sessions = {events: [], changes: [], edits: [], before: null, after: null};
      const calendar = new Intl.DateTimeFormat('sv-SE');
      sessions.timeZone = calendar.resolvedOptions().timeZone;
      sessions.localDay = calendar.format(${midnight});
      sessions.projectDates = [...document.querySelectorAll('.oc-promotion-tool-bar input')].map(input => input.value);
      window.audit = sessions;
      const navigate = url => history.replaceState({}, '', url);
      sessions.initialOrigin = performance.timeOrigin;
      if (${earlyUuid.includes(mode)}) navigate('${marked}');
      if (${Object.hasOwn(invalidList, mode)}) navigate(${JSON.stringify(invalidList[mode] ?? '')});
      sessions.refreshed = performance.getEntriesByType('navigation')[0].type === 'reload';
      if (${delayedUuid.includes(mode)} || mode === '加载中替换标识' || mode === '首屏刷新' && !sessions.refreshed) {
        const header = select('header'), table = select('section');
        header.hidden = table.hidden = true;
        if (mode === '首次读表后挂载账户和项目') {
          header.remove();
          table.remove();
        }
        document.addEventListener('fixture-ready', () => {
          sessions.initialAddress = location.pathname + location.search;
          if (mode === '首屏刷新') return location.reload();
          navigate(mode === '加载中替换标识' ? '${marked.replace(uuid, otherUuid)}' : '${marked}');
          sessions.updatedOrigin = performance.timeOrigin;
          if (mode === '首次读表后挂载账户和项目') {
            sessions.unmounted = !header.isConnected && !table.isConnected;
            sessions.beforeMount = [...document.querySelectorAll('.common-table-root tbody tr')].map(row => row.innerText);
            document.body.prepend(header);
            document.body.append(table);
          }
          header.hidden = table.hidden = false;
        }, {once: true});
      }
      function values() {
        return [...select('form').querySelectorAll('input,textarea,.ovui-radio-item')]
          .map(el => [el.value, el.checked, el.className]);
      }
      for (const name of ['input', 'change', 'beforeinput', 'submit']) {
        document.addEventListener(name, event => {
          sessions.changes.push(name);
          event.preventDefault();
        }, true);
      }
      function changePage(root, second) {
        const [first, last, next] = root.querySelectorAll('li');
        first.classList.toggle('ovui-page-turner__item--active', !second);
        last.classList.toggle('ovui-page-turner__item--active', second);
        next.classList.toggle('ovui-page-turner__item--disabled', second);
      }
      function tasks(second) {
        const root = select('.adjustTask');
        changePage(root, second);
        const selected = mode === '回首页' ? !second : second;
        const id = selected || mode === '重复编号' ? '${taskId}' : '${otherTask}';
        const name = selected || mode === '同名' ? '选定任务' : '其他任务';
        const entry = mode === '无设置' ? '' : '<button data-event="编辑" class="oc-promotion-operation-action-item">编辑</button>';
        root.querySelector('tbody').innerHTML = '<tr>' + (selected ? ${JSON.stringify(toggle(false))} : ${JSON.stringify(toggle(true))}) +
          '<td>' + name + '</td><td>' + id + '</td><td>未生效</td><td>' + entry +
          '<button data-event="删除" class="oc-promotion-operation-action-item">删除</button></td></tr>';
      }
      document.addEventListener('click', event => {
        const action = event.target.closest('[data-event]')?.dataset.event;
        sessions.events.push(action || '未知');
        if (action === '项目下页') {
          if (mode === '翻页追加标识') navigate('${marked}');
          if (mode === '翻页替换标识') navigate('${marked.replace(uuid, otherUuid)}');
          changePage(select('section'), true);
          select('.oc-promotion-product-adinfo-id-wrap').textContent = 'ID：${projectId}';
        } else if (action === '素材') {
          sessions.list = location.pathname + location.search;
          const search = mode === '抽屉替换标识' ? location.search.replace('${uuid}', '${otherUuid}') :
            mode === '抽屉移除标识' ? location.search.replace('&uuid=${uuid}', '') : location.search;
          navigate(${JSON.stringify(drawer ?? null)} ?? '/ad/web/std/manage/std-drawer/adjust/${projectId}/2/tasks' + search);
          sessions.drawer = location.pathname + location.search;
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(drawerHtml(mode, start, end))});
          sessions.drawerQuery = location.search;
          sessions.drawerDates = [...document.querySelectorAll('.adjustTask input[placeholder^="请选择"]')].map(input => input.value);
          tasks(false);
        } else if (action === '任务下页' || action === '任务首页') {
          tasks(action === '任务下页');
          if (mode === '抽屉跨日') history.replaceState({}, '', location.href.replaceAll('${day}', '${nextDay}'));
          if (mode === '改总数') select('.adjustTask .ovui-page-total').textContent = '共 3 条记录';
        } else if (action === '编辑') {
          sessions.edits.push(event.target.closest('tr').cells[2].innerText);
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(formHtml(mode))});
          sessions.before = values();
        } else if (action === '取消') {
          sessions.after = values();
          if (mode !== '取消失效') select('form').remove();
          if (mode === '改开关') select('.adjustTask .td-switch').outerHTML = ${JSON.stringify(toggle(true))};
          if (mode === '改父开关') select('section .td-switch').outerHTML = ${JSON.stringify(toggle(false))};
          if (mode === '改列表') select('.adjustTask .ovui-page-total').textContent = '共 1 条记录';
          if (mode === '跳转') history.replaceState({}, '', location.pathname + location.search + '&aadvid=${accountId}');
        } else if (action === '关闭') {
          select('aside').remove();
          if (mode === '列表跨日') select('.oc-promotion-tool-bar').innerHTML = ${JSON.stringify(dates(nextDay, nextDay))};
          if (mode === '定向抽屉返回后父开关变化') select('section .td-switch').outerHTML = ${JSON.stringify(toggle(false))};
          if (mode === '定向抽屉返回后项目列表变化') select('section .ovui-page-total').textContent = '共 3 条记录';
          navigate(${JSON.stringify(controlReturns[mode] ?? null)} ?? (mode === '返回时移除标识' ? '${projectList}' : sessions.list));
        } else fetch('/mutation', {method: 'POST'});
      });
    </script></html>`;
}

function jsonPage(page, onRead) {
  return {
    url: page.url.bind(page),
    goto: page.goto.bind(page),
    click: page.click.bind(page),
    async evaluate(...args) {
      assert.equal(typeof args[0], 'function');
      assert.ok(args.length === 1 || args.length === 2);
      if (args.length === 2) {
        const encoded = JSON.stringify(args[1]);
        if (encoded === undefined) throw new TypeError('页面参数必须可序列化为 JSON');
        const transmitted = JSON.parse(encoded);
        assert.deepEqual(transmitted, args[1], '页面参数经过 JSON 序列化后必须完整');
        args[1] = transmitted;
      }
      const result = await page.evaluate(...args);
      if (onRead && await onRead(result)) onRead = null;
      return result;
    },
  };
}

function inspectionDiagnostics() {
  const started = performance.now(), cases = new Map(), events = [];
  const elapsed = () => Math.round((performance.now() - started) * 1000) / 1000;
  const disconnected = () => events.push([elapsed(), 'browser.disconnected']);
  function begin(number, first) {
    const stages = [], listeners = [];
    const stage = name => stages.push([elapsed(), name]);
    const detach = () => { for (const remove of listeners.splice(0)) remove(); };
    function listen(target, event, handler) {
      if (!cases.has(number)) return;
      target.on(event, handler);
      listeners.push(() => target.off(event, handler));
    }
    const record = name => () => events.push([elapsed(), number, name, stages.at(-1)[1]]);
    cases.set(number, {stages, detach});
    stage(first);
    return {stage, listen,
      context: value => listen(value, 'close', record('context.close')),
      page(value) {
        listen(value, 'crash', record('page.crash'));
        listen(value, 'close', record('page.close'));
      },
      closing(name) { detach(); stage(name); },
      done() { cases.delete(number); },
    };
  }
  function finish(t, browser, networkFailure) {
    browser?.off('disconnected', disconnected);
    for (const entry of cases.values()) entry.detach();
    if (t.passed === false || cases.size || networkFailure) {
      const stages = Array.from(cases, ([number, entry]) => [number, entry.stages]);
      t.diagnostic(JSON.stringify({清理开始毫秒: elapsed(), 场景阶段: stages, 意外事件: events}));
    }
    cases.clear();
  }
  return {begin, disconnected, finish};
}

test('隔离 Chrome 核对智擎项目和任务，只允许列表导航、打开原设置和取消', {
  skip: !isolated && '请在提供 Playwright 的离线沙箱内运行', timeout: 150_000, concurrency: 3,
}, async t => {
  const diagnostics = inspectionDiagnostics();
  const directory = await mkdtemp(join(tmpdir(), 'td-inspection-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const release = join(directory, '临时桌面端');
  await writeRelease(release, await desktopFiles(await readSources([])));
  const module = await import(pathToFileURL(join(release, 'src/orgbravo/desktop-inspection.mjs')).href);
  assert.deepEqual(Object.keys(module), ['runInspectionPage']);
  const {runInspectionPage} = module;
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE requests (caseId TEXT, method TEXT, path TEXT)');
  const network = [], pages = new Map();
  const server = createServer(tlsIdentity(), (req, res) => {
    const caseId = req.headers['x-case-id'];
    try {
      assert.equal(req.socket.remoteAddress, '127.0.0.1');
      assert.equal(req.headers.host, 'ad.oceanengine.com');
      assert.equal(req.method, 'GET');
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      db.prepare('INSERT INTO requests VALUES (?,?,?)').run(caseId, req.method, req.url);
      assert.equal(req.url, projectList);
      const query = new URL(req.url, 'https://127.0.0.1').searchParams;
      const [start, end] = ['st', 'et'].map(key => {
        assert.deepEqual(query.getAll(key), ['%22' + day + '%22']);
        return JSON.parse(decodeURIComponent(query.get(key)));
      });
      assert.ok(pages.has(caseId));
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'"});
      res.end(projectHtml(pages.get(caseId), start, end));
    } catch (error) {
      network.push(error);
      res.writeHead(403).end();
    }
  });
  let browser;
  t.after(async () => {
    diagnostics.finish(t, browser, network.length > 0);
    try { await browser?.close(); }
    finally {
      const closing = new Promise(done => server.close(done));
      server.closeAllConnections();
      await closing;
      db.close();
    }
    assert.deepEqual(network, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic', '--no-proxy-server',
    '--host-resolver-rules=MAP ad.oceanengine.com 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  browser.on('disconnected', diagnostics.disconnected);
  const tests = [];
  tests.push(t.test('真实 Chrome 的 JSON 参数传输区分省略参数和显式 undefined', async () => {
    const trace = diagnostics.begin(1, 'browser.newPage');
    const page = await browser.newPage({timezoneId});
    try {
      trace.page(page);
      trace.stage('JSON 参数');
      const channel = jsonPage(page, null);
      assert.equal(await channel.evaluate(() => location.href), 'about:blank');
      await assert.rejects(channel.evaluate(() => location.href, undefined), /页面参数必须可序列化为 JSON/u);
      await assert.rejects(channel.evaluate(value => value, {number: undefined}), /序列化后必须完整/u);
      assert.deepEqual(await channel.evaluate(value => value, {id: taskId, enabled: false}), {id: taskId, enabled: false});
    } finally {
      trace.closing('page.close');
      await page.close();
      trace.stage('已关闭');
    }
    trace.done();
  }));
  tests.push(t.test('北京换日后拒绝芝加哥前一日和下一统计日，页面保持空白', async () => {
    const trace = diagnostics.begin(2, 'browser.newPage');
    const page = await browser.newPage({timezoneId});
    try {
      trace.page(page);
      trace.stage('统计日');
      const localDay = await page.evaluate(at => new Intl.DateTimeFormat('sv-SE').format(at), midnight);
      assert.equal(localDay, previousDay);
      for (const scope of [project, task]) {
        for (const otherDay of [localDay, nextDay]) {
          await assert.rejects(runInspectionPage(page, {...scope, day: otherDay}), /本机页面/u);
          assert.equal(page.url(), 'about:blank');
        }
      }
    } finally {
      trace.closing('page.close');
      await page.close();
      trace.stage('已关闭');
    }
    trace.done();
  }));
  tests.push(t.test('校验完整 ID、统计日、版本和空白标签，拒绝复用已打开的页面', async () => {
    const trace = diagnostics.begin(3, 'browser.newPage');
    const page = await browser.newPage();
    try {
      trace.page(page);
      trace.stage('核对范围');
      for (const fields of [{accountId: 123}, {projectId: '0'}, {id: projectId}, {day: '2001-01-01'},
        {edition: 'standard'}, {edition: 'marketing'}, {id: '1'.repeat(33)}, {id: '01'}, {url: 'about:blank'}, {script: 'invalid'}, {rate: 25}, {channel: null}]) {
        await assert.rejects(runInspectionPage(page, {...task, ...fields}), /本机页面/u);
        assert.equal(page.url(), 'about:blank');
      }
      await page.goto('data:text/html,<title>local</title>');
      await assert.rejects(runInspectionPage(page, task), /本机页面/u);
      assert.equal(await page.title(), 'local');
    } finally {
      trace.closing('page.close');
      await page.close();
      trace.stage('已关闭');
    }
    trace.done();
  }));
  function scenario(mode, scope, expected, events) {
    const caseId = String(pages.size + 1);
    const number = tests.length + 1;
    pages.set(caseId, mode);
    tests.push(t.test(mode, {timeout: 80_000}, async () => {
      const trace = diagnostics.begin(number, 'browser.newContext');
      const context = await browser.newContext({timezoneId, ignoreHTTPSErrors: true, serviceWorkers: 'block',
        extraHTTPHeaders: {'x-case-id': caseId}});
      try {
        trace.context(context);
        trace.stage('context.route');
        const errors = [];
        await context.route('**/*', route => {
          if (new URL(route.request().url()).origin === 'https://ad.oceanengine.com') return route.continue();
          errors.push('访问测试范围以外的地址');
          return route.abort();
        });
        trace.stage('context.newPage');
        const page = await context.newPage();
        trace.page(page);
        trace.listen(page, 'pageerror', error => errors.push(error));
        page.setDefaultTimeout(5000);
        const loading = delayedUuid.includes(mode) || mode === '加载中替换标识' || mode === '首屏刷新';
        let firstRead, initialTable;
        const ready = async result => {
          firstRead ??= result;
          if (mode === '首次读表后挂载账户和项目') {
            if (result?.address !== undefined) return false;
            initialTable = result;
          }
          await page.evaluate(() => document.dispatchEvent(new window.Event('fixture-ready')));
          return true;
        };
        trace.stage('runInspectionPage');
        const read = runInspectionPage(jsonPage(page, loading ? ready : null), scope);
        if (expected) assert.deepEqual(await read, expected);
        else await assert.rejects(read, {message: '本机页面的归属、开关或任务设置未核实，请检查登录和页面状态。'});
        if (mode === '首屏刷新') {
          trace.stage('page.waitForFunction');
          await page.waitForFunction(() => window.audit?.refreshed);
        }
        trace.stage('读取审计');
        const audit = await page.evaluate(() => window.audit);
        trace.stage('核对审计');
        const list = earlyUuid.includes(mode) || delayedUuid.includes(mode) ? marked : projectList;
        if (loading && mode !== '首屏刷新') {
          assert.equal(audit.initialAddress, mode === '加载中替换标识' ? marked : projectList);
          assert.equal(firstRead.address, 'https://ad.oceanengine.com' + audit.initialAddress);
          assert.equal(firstRead.origin, audit.initialOrigin);
          assert.equal(audit.updatedOrigin, audit.initialOrigin);
          if (mode === '首次读表后挂载账户和项目') {
            assert.equal(audit.unmounted, true);
            assert.deepEqual(audit.beforeMount, []);
            assert.equal(initialTable.pending, true);
            assert.ok(typeof initialTable.reason === 'string' && initialTable.reason.length);
          }
        }
        assert.deepEqual(errors, []);
        assert.equal(audit.timeZone, timezoneId);
        assert.equal(audit.localDay, previousDay);
        if (expected) {
          assert.deepEqual(audit.projectDates, [day, day]);
          assert.equal(page.url(), 'https://ad.oceanengine.com' + (controlReturns[mode] ?? list));
        }
        if (events.includes('素材')) {
          const expectedDrawer = controlReturns[mode] ? controlDrawer : invalidDrawers[mode];
          const drawerList = expectedDrawer ?? (mode === '抽屉替换标识' ? marked.replace(uuid, otherUuid) :
            mode === '抽屉移除标识' ? projectList : list);
          if (expectedDrawer) assert.equal(audit.drawer, expectedDrawer);
          if (controlReturns[mode]) assert.equal(page.url(), 'https://ad.oceanengine.com' + controlReturns[mode]);
          assert.equal(audit.list, list);
          assert.equal(audit.drawerQuery, drawerList.slice(drawerList.indexOf('?')));
          assert.deepEqual(audit.drawerDates, [day, mode === '错任务日期' ? '2001-01-01' : day]);
        }
        assert.deepEqual(audit.events, events);
        assert.deepEqual(audit.changes, []);
        assert.deepEqual(audit.edits, events.includes('编辑') ? [taskId] : []);
        if (events.includes('取消')) {
          assert.ok(audit.before.length >= 5);
          assert.deepEqual(audit.after, audit.before);
        }
        assert.deepEqual(db.prepare('SELECT method,path FROM requests WHERE caseId=?').all(caseId)
          .map(({method, path}) => [method, path]), mode === '首屏刷新'
            ? [['GET', projectList], ['GET', projectList]] : [['GET', projectList]]);
      } finally {
        trace.closing('context.close');
        await context.close();
        trace.stage('已关闭');
      }
      trace.done();
    }));
  }
  const drawer = ['项目下页', '素材'], second = [...drawer, '任务下页'];
  const reading = [...second, '编辑', '取消'], complete = [...reading, '关闭'];
  const percent = {enabled: false, rate: 20, parentBidFen: 2000, taskBidFen: 2400};
  scenario(delayedUuid[2], task, percent, complete);
  for (const mode of Object.keys(controlReturns)) {
    scenario(mode, task, mode === '定向抽屉保留新查询串' ? percent : null, complete);
  }
  for (const mode of Object.keys(invalidDrawers)) scenario(mode, task, null, drawer);
  scenario(delayedUuid[0], project, {enabled: true, ...noPrices}, ['项目下页']);
  scenario(delayedUuid[1], task, percent, complete);
  for (const mode of Object.keys(invalidList)) scenario(mode, project, null, []);
  scenario('加载中替换标识', project, null, []);
  scenario('首屏刷新', project, null, []);
  scenario('翻页追加标识', project, null, ['项目下页']);
  scenario('翻页替换标识', task, null, ['项目下页']);
  scenario('抽屉替换标识', task, null, drawer);
  scenario('抽屉移除标识', task, null, drawer);
  scenario('返回时移除标识', task, null, complete);
  scenario('第二页项目', project, {enabled: true, ...noPrices}, ['项目下页']);
  scenario('项目已关闭', project, {enabled: false, ...noPrices}, ['项目下页']);
  scenario('百分比', task, percent, complete);
  scenario('绝对价', task, {enabled: false, rate: null, parentBidFen: 2000, taskBidFen: 2235}, complete);
  scenario('回首页', task, percent, [...second, '任务首页', '编辑', '取消', '关闭']);
  scenario('无设置', task, {enabled: false, ...noPrices}, [...second, '关闭']);
  scenario('缺任务价', task, {...percent, taskBidFen: null}, complete);
  scenario('缺父价', task, {...percent, parentBidFen: null}, complete);
  scenario('缺比例', task, {...percent, rate: null}, complete);
  scenario('父价冲突', task, null, complete);
  scenario('缺少目标任务', {...task, id: taskId + '1'}, null, [...second, '关闭']);
  scenario('错户', project, null, []);
  scenario('限流', task, null, []);
  scenario('错项目', task, null, drawer);
  scenario('项目开始日不符', project, null, []);
  scenario('项目结束日不符', task, null, []);
  scenario('错任务日期', task, null, [...drawer, '关闭']);
  scenario('抽屉跨日', task, null, second);
  scenario('列表跨日', task, null, complete);
  scenario('同名', task, null, [...second, '关闭']);
  scenario('改总数', task, null, [...second, '关闭']);
  scenario('重复编号', task, null, [...second, '关闭']);
  scenario('改开关', task, null, [...reading, '关闭']);
  scenario('改父开关', task, null, [...reading, '关闭']);
  scenario('改列表', task, null, [...reading, '关闭']);
  scenario('跳转', task, null, reading);
  scenario('错表单', task, null, [...second, '编辑']);
  scenario('取消失效', task, null, reading);
  await Promise.all(tests);
});
