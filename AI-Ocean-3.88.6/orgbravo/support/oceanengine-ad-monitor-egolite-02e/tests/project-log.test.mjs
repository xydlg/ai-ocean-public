import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { readProjectLogPage } from '../scripts/project-log.mjs';

const require = createRequire(import.meta.url);
let renderer;
try { renderer = require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const accountId = '00121';
const projectId = '9'.repeat(18) + '1';
const entries = [
  { time: '2025-01-02 15:21:03', operator: '测试人员', action: '修改', result: '修改 启停状态: 暂停 -> 启用' },
  { time: '2025-01-02 15:20:17', operator: '测试人员', action: '修改调控任务: 1234567890000000001', result: '修改 启停状态: 启用 -> 暂停' },
];
const base = 'https://ad.oceanengine.com/ad/web/std/manage/std-drawer/';
const listUrl = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + accountId;
const materialUrl = base + 'material/' + projectId + '/2/video?aadvid=' + accountId;
const logUrl = base + 'log/' + projectId + '/2/material?aadvid=' + accountId;
const tabKinds = { material: '素材', data: '数据', control: '调控', diagnosis: '诊断', log: '日志', detail: '详情' };

describe('项目操作日志（离线 DOM）', { skip: !renderer && '请设置 PLAYWRIGHT_PATH 或安装已有项目使用的 playwright' }, () => {
  let browser;
  before(async () => { browser = await require(renderer).chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] }); });
  after(async () => { await browser?.close(); });

  async function fixture(t, { header = accountId, shownProject = projectId, fromList = false, alreadyOpen = false, empty = false } = {}) {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    t.after(() => context.close());
    const url = fromList ? listUrl : (alreadyOpen ? logUrl : materialUrl);
    const html = '<meta charset="utf-8"><div class="navigator-ocean-navigator-user-account-info-description-default">ID：' + header + '</div>'
      + '<div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"><table><tbody>'
      + [projectId + '9', projectId].map(id => '<tr data-project="' + id + '"><td><div class="oc-promotion-product-adinfo-id-wrap">ID：' + id
        + '</div><span class="oc-promotion-product-adinfo-more-info-text">素材</span></td></tr>').join('') + '</tbody></table></div>'
      + '<aside><button>日志</button></aside><div class="ovui-drawer" role="dialog"' + (fromList ? ' hidden' : '') + '><span class="tag-text-info__text">项目ID：' + shownProject + '</span>'
      + '<div class="ovui-tabs">' + Object.entries(tabKinds).map(([kind, label]) =>
        '<div class="ovui-tabs__tab"><div class="ovui-tabs__tab-btn"><div class="row" data-e2e="project_detail_tab_'
        + kind + '"><div class="drawer-tab">' + label + '</div></div></div></div>').join('') + '</div>'
      + '<div class="tab-content"><button id="std-drawer-add-material-btn">添加素材</button></div></div>';
    await context.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }) : route.abort());
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.evaluate(({ alreadyOpen, empty, materialUrl, logUrl, entries }) => {
      window.logClicks = [];
      const panel = document.querySelector('.tab-content');
      const tabs = [...document.querySelectorAll('.ovui-tabs__tab')];
      function selectTab(name) {
        for (const button of tabs) button.classList.toggle('ovui-tabs__tab--active', button.textContent === name);
      }
      function openLog() {
        history.replaceState(null, '', logUrl);
        selectTab('日志');
        panel.innerHTML = '<div class="oc-table-wrapper"><div class="ovui-table__container" aria-busy="true"><table class="ovui-table"><thead><tr>'
          + ['操作时间', '操作人', '操作动作', '操作结果'].map(s => '<th>' + s + '</th>').join('') + '</tr></thead><tbody></tbody></table></div></div>'
          + '<div class="ovui-pagination"><ul><li class="ovui-page-turner__item ovui-page-turner__item--disabled">‹</li>'
          + '<li class="ovui-page-turner__item ovui-page-turner__item--active">1</li><li class="ovui-page-turner__item'
          + (empty ? ' ovui-page-turner__item--disabled' : '') + '"><span class="ovui-page-turner__next-icon">›</span></li></ul></div>';
        const tbody = panel.querySelector('tbody');
        // 导航和表头先就绪，明细或平台明确的空态稍后到达。
        setTimeout(() => {
          if (empty) tbody.innerHTML = '<tr><td colspan="4"><div class="ovui-empty">暂无数据</div></td></tr>';
          else for (const entry of entries) {
            const row = tbody.insertRow();
            for (const text of Object.values(entry)) row.insertCell().textContent = text;
          }
          panel.querySelector('.ovui-table__container').setAttribute('aria-busy', 'false');
        }, 180);
      }
      document.querySelector('aside button').onclick = () => window.logClicks.push('抽屉外的日志');
      for (const link of document.querySelectorAll('.oc-promotion-product-adinfo-more-info-text')) link.onclick = () => {
        window.logClicks.push('素材 ' + link.closest('tr').dataset.project);
        history.replaceState(null, '', materialUrl);
        document.querySelector('.ovui-drawer').hidden = false;
      };
      for (const button of tabs) button.onclick = () => {
        window.logClicks.push(button.textContent);
        if (button.textContent === '日志') openLog();
      };
      if (alreadyOpen) openLog();
      else selectTab('素材');
    }, { alreadyOpen, empty, materialUrl, logUrl, entries });
    const page = {
      url: () => tab.url(), evaluate: (fn, args) => tab.evaluate(fn, args),
      click: selector => tab.locator(selector.replace(/^loc=css:/u, '')).click({ timeout: 1500 }),
      waitForFunction: (...args) => tab.waitForFunction(...args),
      waitForSelector: (...args) => tab.waitForSelector(...args),
    };
    return { tab, read: () => readProjectLogPage(page, { accountId, projectId }), clicks: () => tab.evaluate(() => window.logClicks) };
  }

  test('点本项目抽屉里的日志，等待明细，重复读取沿用当前页', async t => {
    const { read, clicks } = await fixture(t);
    const first = await read();
    assert.deepEqual(first.entries, entries);
    assert.equal(first.pageNumber, 1);
    assert.equal(first.hasNext, true);
    assert.deepEqual((await read()).entries, entries);
    assert.deepEqual(await clicks(), ['日志']);
  });

  test('从通投列表只点指定项目行的素材，再点抽屉中的日志', async t => {
    const { read, clicks } = await fixture(t, { fromList: true });
    assert.deepEqual((await read()).entries, entries);
    assert.deepEqual(await clicks(), ['素材 ' + projectId, '日志']);
  });

  test('已在日志页时等到平台明确显示空表，无点击', async t => {
    const { tab, read, clicks } = await fixture(t, { alreadyOpen: true, empty: true });
    const result = await read();
    assert.deepEqual(result.entries, []);
    assert.equal(result.hasNext, false);
    assert.equal(await tab.locator('.ovui-empty').isVisible(), true);
    assert.deepEqual(await clicks(), []);
  });

  for (const [label, options] of [['顶栏户号不符', { header: accountId + '9' }], ['抽屉项目不符', { shownProject: projectId + '0' }]]) {
    test(label + '时保留原页面', async t => {
      const { read, clicks } = await fixture(t, options);
      await assert.rejects(read());
      assert.deepEqual(await clicks(), []);
    });
  }
});
