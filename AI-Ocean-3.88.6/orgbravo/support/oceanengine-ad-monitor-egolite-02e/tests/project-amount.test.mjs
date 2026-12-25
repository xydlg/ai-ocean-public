import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { draftProjectAmount } from '../scripts/project-amount.mjs';

const accountId = '0011';
const projectId = '7'.repeat(18) + '1';
const options = { accountId, projectId, field: 'budget', expectedOld: '1500.00', value: '1509.00' };

// 沿用可选 PNG 渲染器的本机 Playwright 和 Chrome。PLAYWRIGHT_PATH 可指向已有的包。
const require = createRequire(import.meta.url);
let renderer;
try {
  renderer = require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright');
} catch (error) {
  if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('拒绝不完整的 ID、未知字段和无效金额，校验发生在读取账户前', async () => {
  const page = { evaluate() { assert.fail('参数无效时仍尝试读取页面'); } };
  for (const invalid of [{ accountId: '' }, { projectId: 77 }, { field: 'spend' }]) {
    await assert.rejects(draftProjectAmount(page, { ...options, ...invalid }), /户号|项目 ID|字段/u);
  }
  for (const invalid of [{ expectedOld: '1.234' }, { value: -1 }, { value: '2e3' }]) {
    await assert.rejects(draftProjectAmount(page, { ...options, ...invalid }), /金额/u);
  }
});

function renderFixture({ account, target, risk, duplicate, existing, effective = '立即生效', budgetMode = '指定预算' }) {
  const definitions = { budget: ['预算', '1500.00'], bid: ['出价', '45.00'] };
  window.actions = [];
  const root = document.querySelector('.common-table-root');
  document.querySelector('aside').onclick = () => window.actions.push('other-control');
  document.querySelector('.navigator-ocean-navigator-user-account-info-description-default').textContent = 'ID：' + account;
  for (const id of [target + '0', target.slice(0, -1) + '2', target]) {
    const tr = root.querySelector('tbody').insertRow();
    tr.insertCell().innerHTML = '<span class="oc-promotion-product-adinfo-id-wrap">ID：' + id + '</span>';
    const settings = document.createElement('div');
    settings.className = 'delivery-setting';
    tr.insertCell().append(settings);
    for (const [key, [label, amount]] of Object.entries(definitions)) {
      const line = document.createElement('div');
      line.className = 'setting-item';
      line.innerHTML = '<span>' + label + '</span><span>' + amount + ' 元</span><iconpark-icon name="blue-edit">✎</iconpark-icon>';
      settings.append(line);
      line.lastElementChild.onclick = () => {
        window.actions.push('open:' + id + ':' + key);
        if (key === 'bid' && risk) {
          const dialog = document.createElement('div');
          dialog.className = 'ovui-modal';
          dialog.role = 'dialog';
          dialog.innerHTML = '<div>修改出价风险提示</div><label><input type="checkbox">下次不再提醒</label><button>取消</button><button>我知道了</button>';
          dialog.querySelector('input').onchange = () => window.actions.push('disable-warning');
          dialog.querySelector('button').onclick = () => window.actions.push('cancel-warning');
          dialog.lastElementChild.onclick = () => { window.actions.push('ack'); dialog.remove(); open(key); };
          document.body.append(dialog);
        } else open(key);
      };
    }
  }

  function open(key) {
    const panel = document.createElement('div');
    panel.className = 'edit-' + key;
    const budget = key === 'budget';
    function radioGroup(labels, current) {
      return '<div data-e2e="project_budget_effective_method" data-auto-id="oc-radio-group">' +
        labels.map(label => '<span role="radio" class="ovui-radio-item' + (label === current ? ' ovui-radio-item--checked' : '') + '">' +
          label + '</span>').join('') + '</div>';
    }
    const titles = budget
      ? '<div class="oc-title">修改项目预算</div>' + radioGroup(['立即生效', '次日生效'], effective) +
        radioGroup(['不限预算', '指定预算'], budgetMode) + '<div class="oc-title">项目日预算</div>'
      : '<div class="oc-title">项目出价</div>';
    panel.innerHTML = titles + '<div data-e2e="project_' + key + '_input"><input placeholder="请输入" value="' + definitions[key][1] + '"></div><div role="alert" class="oc-input-hint"></div><button>取消</button><button>确定</button>';
    const input = panel.querySelector('input');
    for (const radio of panel.querySelectorAll('[role="radio"]')) radio.onclick = () => window.actions.push('change-budget-mode');
    const [cancel, confirm] = panel.querySelectorAll('button');
    if (duplicate === 'input') input.parentElement.append(input.cloneNode());
    if (duplicate === 'confirm') panel.append(confirm.cloneNode(true));
    input.oninput = () => {
      window.actions.push('fill:' + key);
      setTimeout(() => {
        confirm.disabled = budget && Math.abs(Number(input.value) - 1500) < 7;
        panel.querySelector('[role="alert"]').innerText = confirm.disabled ? '本项目单次调整不能低于7元' : '';
      }, 80);
    };
    confirm.onclick = () => window.actions.push('submit:' + key);
    cancel.onclick = () => window.actions.push('discard:' + key);
    const portal = document.querySelector('#project-popover-tel');
    portal.innerHTML = '<div class="ovui-popover"></div>';
    portal.firstElementChild.append(panel);
  }
  if (existing) {
    open('bid');
    document.querySelector('.edit-bid input').value = '39.75';
  }
}

describe('项目金额编辑（离线浏览器）', { skip: !renderer && '请设置 PLAYWRIGHT_PATH 或使用已安装的 playwright' }, () => {
  let browser;
  before(async () => {
    browser = await require(renderer).chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  });
  after(async () => { await browser?.close(); });

  async function fixture(t, overrides = {}) {
    const url = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + accountId;
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    t.after(() => context.close());
    // 线上同源验证也走正式代码，所有请求仅由这个离线夹具处理。
    await context.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
          <style>iconpark-icon{visibility:hidden;cursor:pointer}.setting-item:hover iconpark-icon{visibility:visible}</style>
          <div class="navigator-ocean-navigator-user-account-info-description-default"></div>
          <div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"><div class="ovui-table__body-wrapper"><table><tbody></tbody></table></div></div>
          <div id="project-popover-tel"></div><aside><input placeholder="请输入" value="99"><button>确定</button><button>我知道了</button></aside>` })
      : route.abort());
    const tab = await context.newPage();
    // Playwright waits for two rendered frames before a pointer operation.
    // This is the offline renderer's deadline, independent of any action permit.
    tab.setDefaultTimeout(15000);
    await tab.goto(url);
    await tab.evaluate(renderFixture, { account: accountId, target: projectId, risk: false, ...overrides });
    const selectorFor = selector => selector.replace(/^loc=css:/u, '');
    const locate = selector => tab.locator(selectorFor(selector));
    const page = {
      evaluate: (fn, arg) => tab.evaluate(fn, arg),
      hover: selector => locate(selector).hover(),
      click: selector => locate(selector).click(),
      fill: (selector, value) => locate(selector).fill(value),
    };
    const actions = () => tab.evaluate(() => window.actions);
    return { page, tab, locate, actions };
  }

  test('按精确项目 ID 改预算草稿，确认选择器仅指该弹窗', async t => {
    const { page, tab, locate, actions } = await fixture(t);
    const result = await draftProjectAmount(page, options);
    assert.equal(result.oldValue, '1500.00');
    assert.equal(result.draftValue, options.value);
    assert.equal(result.fieldLabel, '项目日预算');
    assert.equal(result.budgetMode, '指定预算');
    assert.equal(result.effectiveMode, '立即生效');
    assert.equal(result.confirmEnabled, true);
    assert.equal(await locate(result.confirmSelector).innerText(), '确定');
    assert.equal(await locate(result.confirmSelector).evaluate(el => el.closest('.edit-budget') !== null), true);
    assert.equal(await tab.locator('aside input').inputValue(), '99');
    assert.deepEqual(await actions(), ['open:' + projectId + ':budget', 'fill:budget']);
  });

  test('按当前项目的校验提示返回无效草稿，保留实际输入', async t => {
    const { page, tab, actions } = await fixture(t);
    const result = await draftProjectAmount(page, { ...options, value: '1502.00' });
    assert.equal(result.confirmEnabled, false);
    assert.equal(result.confirmSelector, null);
    assert.match(result.validationMessage, /7元/u);
    assert.equal(await tab.locator('.edit-budget input').inputValue(), '1502.00');
    assert.deepEqual(await actions(), ['open:' + projectId + ':budget', 'fill:budget']);
  });

  for (const risk of [true, false]) {
    test('出价草稿' + (risk ? '仅回应本次风险提示' : '直接使用已打开的金额框'), async t => {
      const { page, locate, actions } = await fixture(t, { risk });
      const result = await draftProjectAmount(page, { ...options, field: 'bid', expectedOld: '45', value: '46' });
      assert.equal(result.oldValue, '45.00');
      assert.equal(result.draftValue, '46.00');
      assert.equal(result.fieldLabel, '项目出价');
      assert.equal(result.confirmEnabled, true);
      assert.equal(await locate(result.confirmSelector).evaluate(el => el.closest('.edit-bid') !== null), true);
      assert.deepEqual(await actions(), ['open:' + projectId + ':bid', ...(risk ? ['ack'] : []), 'fill:bid']);
    });
  }

  test('顶栏户号与链接不符时终止，保留原页面', async t => {
    const { page, actions } = await fixture(t, { account: '0099' });
    await assert.rejects(draftProjectAmount(page, options));
    assert.deepEqual(await actions(), []);
  });

  test('页面已有另一笔出价草稿时保留输入和原控件', async t => {
    const { page, tab, actions } = await fixture(t, { existing: true });
    await assert.rejects(draftProjectAmount(page, options));
    assert.equal(await tab.locator('.edit-bid input').inputValue(), '39.75');
    assert.deepEqual(await actions(), []);
  });

  for (const [element, label] of [['input', '金额框'], ['confirm', '确定按钮']]) {
    test('同一弹窗出现两个' + label + '时不代选', async t => {
      const { page, tab, actions } = await fixture(t, { duplicate: element });
      await assert.rejects(draftProjectAmount(page, options));
      assert.equal(await tab.locator('.edit-budget input').first().inputValue(), '1500.00');
      assert.deepEqual(await actions(), ['open:' + projectId + ':budget']);
    });
  }

  test('不限预算时保留项目原有设置', async t => {
    const { page, actions } = await fixture(t, { budgetMode: '不限预算' });
    await assert.rejects(draftProjectAmount(page, options));
    assert.deepEqual(await actions(), ['open:' + projectId + ':budget']);
  });

  test('当前原值和决策的原值不同，不填写新金额', async t => {
    const { page, actions } = await fixture(t);
    await assert.rejects(draftProjectAmount(page, { ...options, expectedOld: '1600' }));
    assert.equal((await actions()).some(a => /^(?:fill|submit|discard):/u.test(a)), false);
  });

  test('只打开编辑框时可核对原金额与次日生效方式', async t => {
    const { page, actions } = await fixture(t, { effective: '次日生效' });
    const result = await draftProjectAmount(page, { ...options, expectedOld: undefined, value: undefined });
    assert.equal(result.oldValue, '1500.00');
    assert.equal(result.draftValue, '1500.00');
    assert.equal(result.effectiveMode, '次日生效');
    assert.equal(result.confirmSelector, null);
    assert.deepEqual(await actions(), ['open:' + projectId + ':budget']);
  });
});
