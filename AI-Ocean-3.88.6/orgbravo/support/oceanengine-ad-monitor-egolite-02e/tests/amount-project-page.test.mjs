import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { positionAmountProject } from '../scripts/amount-project-page.mjs';

const require = createRequire(import.meta.url);
let renderer;
try { renderer = require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const accountId = '001100';
const projectId = '7'.repeat(18) + '1';
const manage = 'https://ad.oceanengine.com/ad/web/std/manage';
const query = '?aadvid=' + accountId;
const search = '输入项目ID或名称后回车搜索';
const marker = id => '<span class="oc-promotion-product-adinfo-id-wrap">ID：' + id + '</span>';

describe('金额入口的项目分页（离线 DOM）', { skip: !renderer && '请设置 PLAYWRIGHT_PATH 或安装已有项目使用的 playwright' }, () => {
  let browser;
  before(async () => { browser = await require(renderer).chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
  after(async () => { await browser?.close(); });

  async function fixture(t, { first = 1, drawer, draft = '', header = accountId, routeDrawer = drawer, origin = manage } = {}) {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    t.after(() => context.close());
    const url = origin + (routeDrawer ? '/std-drawer/material/' + routeDrawer + '/1/video' : '') + query;
    const html = '<div class="navigator-ocean-navigator-user-account-info-description-default">ID：' + header + '</div>'
      + '<div class="common-table-root"><input placeholder="' + search + '" value="保留原项目筛选"><table><tbody><tr><td>'
      + marker(first === 1 ? projectId + '0' : projectId) + '</td></tr></tbody></table>'
      + '<div class="ovui-pagination"><ul><li class="ovui-page-turner__item">1</li><li class="ovui-page-turner__item">2</li></ul>'
      + '<label class="ovui-page-jumper">跳转<span class="ovui-page-jumper__input"><input></span></label></div></div>'
      + '<aside><div class="ovui-pagination"><button class="ovui-page-turner__item">2</button><span class="ovui-page-jumper__input"><input></span></div></aside>'
      + (drawer ? '<div class="ovui-drawer" role="dialog"><button id="std-drawer-add-material-btn">添加素材</button>'
        + '<span class="tag-text-info__text">项目 ID：' + drawer + '</span><button data-auto-id="drawer-close-btn">×</button>'
        + '<input placeholder="输入素材名称或ID后回车搜索"><input type="checkbox"></div>' : '') + draft;
    await context.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }) : route.abort());
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.evaluate(({ first, projectId, query }) => {
      window.actions = [];
      const root = document.querySelector('.common-table-root');
      const activeClass = 'ovui-page-turner__item--active';
      root.querySelectorAll('li')[first - 1].classList.add(activeClass);
      function turn(number) {
        const old = root.querySelector('.' + activeClass);
        old.classList.remove(activeClass);
        let item = [...root.querySelectorAll('li')].find(li => li.textContent === number);
        if (!item) {
          item = document.createElement('li');
          item.className = 'ovui-page-turner__item';
          item.innerText = number;
          root.querySelector('ul').append(item);
        }
        item.classList.add(activeClass);
        // 平台先改页码，稍后才把目标项目放进表体。
        setTimeout(() => { root.querySelector('td span').innerText = 'ID：' + projectId; }, 180);
      }
      for (const item of root.querySelectorAll('li')) item.onclick = () => { window.actions.push('page:' + item.innerText); turn(item.innerText); };
      const jump = root.querySelector('.ovui-page-jumper input');
      jump.onkeydown = e => { if (e.key === 'Enter') { window.actions.push('jump:' + jump.value); turn(jump.value); } };
      document.querySelector('aside').onclick = () => window.actions.push('other-pager');
      const close = document.querySelector('[data-auto-id="drawer-close-btn"]');
      if (close) close.onclick = () => {
        window.actions.push('close');
        close.closest('.ovui-drawer').remove();
        history.replaceState(null, '', '/ad/web/std/manage' + query);
      };
    }, { first, projectId, query });
    const page = { evaluate: (fn, args) => tab.evaluate(fn, args), click: s => tab.locator(s).click(),
      fill: (s, v) => tab.locator(s).fill(v), press: (s, key) => tab.locator(s).press(key) };
    return { tab, position: projectPage => positionAmountProject(page, { accountId, projectId, projectPage }),
      actions: () => tab.evaluate(() => window.actions) };
  }

  test('从上次采集留下的其他项目素材抽屉返回，按完整目标 ID 复核第二页', async t => {
    const { tab, position, actions } = await fixture(t, { drawer: projectId + '0' });
    assert.deepEqual(await position(2), { projectPage: 2, closedDrawer: true, changedPage: true });
    assert.deepEqual(await actions(), ['close', 'page:2']);
    assert.equal(await tab.locator('input[placeholder="' + search + '"]').inputValue(), '保留原项目筛选');
  });

  test('目标已在当前页时忽略失效的页码提示', async t => {
    const { position, actions } = await fixture(t, { first: 2 });
    assert.deepEqual(await position(9), { projectPage: 2, closedDrawer: false, changedPage: false });
    assert.deepEqual(await actions(), []);
  });

  test('目标页按钮未展示时，只使用项目表自己的跳转框', async t => {
    const { position, actions } = await fixture(t);
    assert.deepEqual(await position(9), { projectPage: 9, closedDrawer: false, changedPage: true });
    assert.deepEqual(await actions(), ['jump:9']);
  });

  test('旧快照无页码、当前页不含目标或指向不存在的一页时保留列表', async t => {
    const { tab, position, actions } = await fixture(t);
    await assert.rejects(position(), /页码/u);
    await assert.rejects(position(1), /未找到该项目/u);
    await tab.locator('.common-table-root .ovui-pagination').evaluate(el =>
      el.insertAdjacentHTML('beforeend', '<span class="ovui-page-total">共 11 条记录</span><span class="ovui-page-select"><input value="10条/页" readonly></span>'));
    await assert.rejects(position(3), /未找到该项目/u);
    assert.deepEqual(await actions(), []);
  });

  for (const [name, options, expected] of [
    ['顶栏户号不符', { drawer: projectId, header: accountId + '0' }, /本户/u],
    ['站点不符', { drawer: projectId, origin: 'https://example.invalid/ad/web/std/manage' }, /本户/u],
    ['抽屉的 ID 与地址不符', { drawer: projectId, routeDrawer: projectId + '9' }, /ID 与地址/u],
    ['已有预算草稿', { drawer: projectId, draft: '<div id="project-popover-tel"><section class="edit-budget"><input value="188"></section></div>' }, /编辑/u],
    ['已有无关弹窗', { draft: '<div role="dialog"><button>确定</button></div>' }, /弹窗/u],
  ]) {
    test(name + '时没有关闭或翻页动作', async t => {
      const { position, actions } = await fixture(t, options);
      await assert.rejects(position(2), expected);
      assert.deepEqual(await actions(), []);
    });
  }
  test('保留素材抽屉中已选的素材和已开始的编辑', async t => {
    const { tab, position, actions } = await fixture(t, { drawer: projectId });
    const checkbox = tab.locator('.ovui-drawer input[type="checkbox"]');
    await checkbox.check();
    await assert.rejects(position(2), /待保存/u);
    await checkbox.uncheck();
    await tab.locator('.ovui-drawer').evaluate(el => el.insertAdjacentHTML('beforeend', '<textarea>素材更名草稿</textarea>'));
    await assert.rejects(position(2), /待保存/u);
    assert.deepEqual(await actions(), []);
  });
});
