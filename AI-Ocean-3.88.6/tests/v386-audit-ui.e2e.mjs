import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import {createExpertAudit} from '../core/src/company/expert-audit.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const at = Date.UTC(2026, 11, 23), requestId = '386009001234567890';
const version = 'f'.repeat(64), token = 'b'.repeat(16);
const items = [{token, code: 'speed', status: 'used', basis: 'pace'}];

function records() {
  const log = createExpertAudit({access: 'local', store: null});
  const event = {kind: 'managed', model: 'returned', reason: 'referenced', phase: 'returned', round: 'a'.repeat(16)};
  log.record({...event, at: at - 1, action: 'hold', outcome: 'hold', usage: {version, items}});
  log.record({...event, at, usage: null, reason: 'control', model: 'not_sent', phase: 'skipped', outcome: 'blocked'});
  log.record({...event, at: at + 1, action: 'pause', outcome: 'verified', requestId,
    usage: {version, items, proof: 'c'.repeat(64)},
    impact: {rules: ['object'], outcome: 'checked', initial: 'pause', final: 'pause'}});
  log.record({...event, at: at + 2, action: 'adjust', phase: 'failed', outcome: 'unconfirmed', requestId,
    usage: {version, items: [{...items[0], status: 'ignored'}], proof: 'e'.repeat(64)},
    impact: {rules: ['cost', 'delay'], outcome: 'review', initial: 'adjust', final: 'adjust'}});
  log.record({...event, at: at + 3, action: 'hold', outcome: 'hold', usage: {version, items, proof: 'd'.repeat(64)},
    impact: {rules: ['pace', 'budget'], outcome: 'blocked', initial: 'enable', final: 'hold'}});
  return {ok: true, count: 0, version: null, catalog: [], ...log.read()};
}

async function render(page, tenant) {
  const base = new URL('../' + tenant + '/src/' + tenant + '/web/', import.meta.url);
  const read = path => readFileSync(new URL(path, base), 'utf8');
  const html = read('index.html');
  const dialogs = html.match(/<dialog id="(?:learning|archive)-dialog"[^>]*>.*?<\/dialog>/gsu);
  const button = html.match(/<button [^>]*id="open-archive"[^>]*>.*?<\/button>/su)[0];
  await page.setContent('<!doctype html>' + button + dialogs.join(''));
  for (const path of ['style.css', 'learning.css']) await page.addStyleTag({content: read(path)});
  const files = ['../directory-coverage.mjs', './insights.js', './archive.js', './experiment-view.js', './learning.js'];
  return page.evaluate(async ({files, data, at}) => {
    const urls = new Map();
    for (const [path, source] of files) {
      let text = source.replace(/from '(\.[^']+)'/gu, (_, name) => "from '" + urls.get(name) + "'");
      if (path === './learning.js') text += '\nexport {validExpertAudit, expertPanel, cardList};';
      urls.set(path, URL.createObjectURL(new Blob([text], {type: 'text/javascript'})));
    }
    const {validExpertAudit, expertPanel, cardList} = await import(urls.get('./learning.js'));
    for (const url of urls.values()) URL.revokeObjectURL(url);
    const [first, ...others] = data.events;
    const validate = change => validExpertAudit({...data, events: [{...first, ...change}, ...others]});
    const invalid = [{kind: 'analysis'}, {model: 'not_sent'}, {outcome: 'verified'}, {impact: null},
      ...[{rules: []}, {rules: ['speed']}, {rules: ['pace', 'pace']}, {rules: ['__proto__']}, {raw: '私密文字'},
        {outcome: 'verified'}, {initial: 'bid'}, {final: 'budget'}].map(change => ({impact: {...first.impact, ...change}}))];
    const stamp = value => new Date(value).toLocaleTimeString('zh-CN');
    document.getElementById('learning-content').append(expertPanel(data, stamp, at + 4, 0));
    document.getElementById('learning-dialog').showModal();
    const cards = central => cardList({cards: [], rooms: [], sessions: []}, {text: '', values: [], page: 0}, {}, central);
    return {modules: [...urls.values()], valid: validExpertAudit(data), acceptsInvalid: invalid.some(validate),
      local: cards(false).textContent, shared: cards(true).textContent,
      populated: expertPanel(data, stamp, at + 4, 2).textContent};
  }, {files: files.map(path => [path, read(path)]), data: records(), at});
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 离线核对模型回执、规则影响、旧记录和执行状态，经验卡为空时解释提取条件', async t => {
    const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND']});
    t.after(() => browser.close());
    const page = await browser.newPage({offline: true, locale: 'zh-CN', serviceWorkers: 'block'});
    const errors = [], requests = [];
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(error.message));
    const result = await render(page, tenant);
    assert.equal(result.valid, true);
    assert.equal(result.acceptsInvalid, false);
    assert.match(result.local, /本机经验卡为 0.*学习漏斗/u);
    assert.match(result.shared, /共享经验卡为 0.*专家目录/u);
    assert.doesNotMatch(result.populated, /本机经验卡为 0/u);
    const panel = page.locator('#learning-content');
    const rows = panel.getByRole('table', {name: '本机专家经验记录'}).locator('tbody tr');
    assert.match(await panel.innerText(), /本机经验卡为 0.*专家目录单独发布/u);
    assert.deepEqual(await panel.locator('.learning-metrics dd').allTextContents(),
      ['5', '3', '1', '1', '2', '1', '0', '0', '3', '1', '1', '1']);
    assert.match(await rows.nth(0).innerText(), /确认送达.*自报采纳.*原动作 · 开启.*实际拦截.*消耗与转化速度、预算余量.*核对后动作 · 维持.*维持投放/su);
    assert.match(await rows.nth(1).innerText(), /确认送达.*自报忽略.*提示复核.*成本口径、回传延迟.*操作待核/su);
    assert.match(await rows.nth(2).innerText(), /已核对.*回读已核实.*请求尾号 34567890/su);
    assert.match(await rows.nth(3).innerText(), /未引用.*规则影响未记录.*规则或授权拦截/su);
    assert.match(await rows.nth(4).innerText(), /送达待核.*规则影响未记录.*建议动作 · 维持/su);
    for (const secret of [requestId, token, ...records().events.map(row => row.usage?.proof).filter(Boolean)]) {
      assert.ok(!(await panel.textContent()).includes(secret));
    }
    for (const width of [320, 390, 768, 920, 1440]) {
      await page.setViewportSize({width, height: 920});
      const overflow = await panel.evaluate(root => [root, ...root.querySelectorAll('button, dt, dd, th, td, table')]
        .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => node.tagName));
      assert.deepEqual(overflow, [], '页面宽度 ' + width);
    }
    const filter = panel.getByRole('combobox', {name: '规则影响'});
    await filter.selectOption('blocked');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /实际拦截/u);
    await filter.selectOption('');
    await panel.getByRole('searchbox', {name: '搜索核对记录'}).fill('回传延迟');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /提示复核/u);
    assert.deepEqual(requests.sort(), result.modules.sort());
    assert.deepEqual(errors, []);
  });
}
