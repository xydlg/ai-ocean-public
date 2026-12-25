import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {after, before, describe, test} from 'node:test';
import {readPremiumTaskDetail, recoverPremiumRead} from '../scripts/premium-action-page.mjs';
import {premiumDOM} from '../scripts/premium-form-page.mjs';
import {restoreRoomReadDrawer} from '../../../src/simple/room-browser-read-page.mjs';

const require = createRequire(import.meta.url);
let renderer;
try { renderer = require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const day = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai'}).format(new Date());
const scope = {accountId:'00019', projectId:'000800000000000000009', day};
const task = {id:'000900000000000000003', name:'离线定向任务', status:'未生效', page:1, enabled:false};
const url = 'https://ad.oceanengine.com/ad/web/std/manage/std-drawer/control/' +
  scope.projectId + '/0008/audience?aadvid=' + scope.accountId;
const html = `<meta charset="utf-8">
  <header class="navigator-ocean-navigator-user-account-info-description-default">ID：${scope.accountId}</header>
  <aside class="ovui-drawer no-maskable" role="dialog">
    <div class="tag-text-info__text">项目ID：${scope.projectId}</div>
    <div class="ovui-tabs__tab--active"><div data-e2e="project_detail_tab_control">调控</div></div>
    <div class="tab-content">
      <div role="radiogroup"><span class="ovui-radio-item ovui-radio-item--checked">定向溢价</span></div>
      <div class="adjustTask">
        <input readonly placeholder="请选择开始日期" value="${day}">
        <input readonly placeholder="请选择结束日期" value="${day}">
        <input placeholder="请输入任务名称或ID">
        <label><span>任务状态</span><select><option>不限</option></select></label>
        <table>
          <thead><tr><th>开关</th><th>任务名称</th><th>任务状态</th><th>操作</th></tr></thead>
          <tbody><tr>
            <td class="td-switch"><div data-auto-id="oc-switch"><div class="ovui-switch" data-e2e="switch">
              <span class="ovui-switch__thumb--to-unchecked">关闭</span></div></div></td>
            <td><div>${task.name}</div><span>任务ID：${task.id}</span></td><td>${task.status}</td>
            <td><button class="oc-promotion-operation-action-item">编辑</button></td>
          </tr></tbody>
        </table>
        <div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span>
          <label class="ovui-page-select"><input readonly value="10 条/页"></label>
          <ul><li class="ovui-page-turner__item--active">1</li></ul></div>
      </div>
    </div>
  </aside>`;

describe('定向溢价只读盘点的加载失败抽屉', {skip:!renderer && '请为离线入口提供 Playwright'}, () => {
  let browser;
  before(async () => {
    browser = await require(renderer).chromium.launch({channel:'chrome', args:['--disable-background-networking']});
  });
  after(async () => browser?.close());

  async function fixture(t, variant = 'empty') {
    const context = await browser.newContext({offline:true, serviceWorkers:'block'});
    t.after(() => context.close());
    await context.route('**/*', route => route.request().url() === url
      ? route.fulfill({contentType:'text/html; charset=utf-8', body:html}) : route.abort());
    const page = await context.newPage();
    await page.goto(url);
    await page.evaluate(({variant, projectId}) => {
      window.clicks = [];
      document.querySelector('.oc-promotion-operation-action-item').onclick = () => {
        window.clicks.push('编辑');
        document.body.insertAdjacentHTML('beforeend', `<aside class="ovui-drawer editor" role="dialog">
          <div class="oc-drawer-body-wrap">
            <div class="oriented-control"><div class="emptyBox">数据加载失败，请关闭后重试</div></div>
            <div class="oc-drawer-footer"><div class="custom-footer"><button>取消</button><button>确定</button></div></div>
          </div></aside>`);
        const drawer = document.querySelector('.editor');
        const form = drawer.querySelector('.oriented-control');
        if (variant === 'hidden input') {
          const input = document.createElement('input');
          input.type = 'hidden';
          form.firstElementChild.append(input);
        }
        if (variant === 'dirty') form.dataset.dirty = 'true';
        if (variant === 'wrong ID') {
          form.insertAdjacentHTML('afterbegin', '<span>项目ID：' + projectId + '9</span><h3>任务名称</h3><textarea>离线定向任务</textarea>');
        }
        const [cancel, ok] = drawer.querySelectorAll('button');
        cancel.onclick = () => {
          window.clicks.push('取消');
          if (variant === 'prompt') {
            document.body.insertAdjacentHTML('beforeend', '<div class="ovui-modal" role="dialog">' +
              '<p>关闭后未保存的设置将不会保留，确定要关闭吗？</p><button>确认关闭</button></div>');
            document.querySelector('.ovui-modal button').onclick = () => window.clicks.push('确认关闭');
          } else setTimeout(() => drawer.remove(), 130);
        };
        ok.onclick = () => window.clicks.push('确定');
      };
    }, {variant, projectId:scope.projectId});
    return {page, clicks:() => page.evaluate(() => window.clicks)};
  }

  async function recover(page, pricingOnly = true) {
    await page.evaluate(premiumDOM, {op:'open', mode:'read', pricingOnly, scope, task,
      token:'离线原任务', deadline:Date.now()+5000});
    await page.evaluate(() => { window[Symbol.for('ai-ocean.premium-task-editor.v1')].readUntil = Date.now()-1; });
    return recoverPremiumRead(page, {accountId:scope.accountId, day});
  }

  test('失败回执不含价格，清场仅点击自有编辑抽屉的取消', async t => {
    const {page, clicks} = await fixture(t);
    await assert.rejects(() => readPremiumTaskDetail(page, scope, task, {pricingOnly:true}), /任务表单提示数据加载失败/u);
    assert.deepEqual(await clicks(), ['编辑', '取消']);
    assert.equal(await page.locator('.ovui-drawer').count(), 1);
  });

  async function roomFixture(t) {
    const f=await fixture(t);
    await f.page.evaluate(()=>{
      document.body.insertAdjacentHTML('afterbegin','<div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"></div>');
      const parent=document.querySelector('aside');
      parent.insertAdjacentHTML('afterbegin','<button data-auto-id="drawer-close-btn">关闭项目</button>');
      parent.querySelector('button').onclick=()=>{
        window.clicks.push('关闭项目');
        parent.remove();
        history.replaceState(null,'','/ad/web/std/manage'+location.search);
      };
    });
    const room={entry:{id:32},checkPage:async()=>({page:f.page,tab:{targetId:'p1',url:f.page.url()},
      currentTargetVerified:true,accountId:scope.accountId,pendingAccountId:null,
      route:f.page.url()===url?'smartDrawer':'smartList'})};
    return {...f,run:()=>restoreRoomReadDrawer(room,{accountId:scope.accountId,statDate:day})};
  }

  test('直播间恢复原采集打开的定向编辑和项目抽屉并回读本户列表', async t=>{
    const {page,clicks,run}=await roomFixture(t);
    await page.evaluate(premiumDOM,{op:'open',mode:'read',pricingOnly:true,roomReadSpaceId:32,scope,task,token:'原盘点',deadline:Date.now()+5000});
    await page.evaluate(()=>{window[Symbol.for('ai-ocean.premium-task-editor.v1')].readUntil=Date.now()-1;});
    await run();
    assert.deepEqual(await clicks(),['编辑','取消','关闭项目']);
    assert.equal(new URL(page.url()).pathname,'/ad/web/std/manage');
  });

  for (const variant of ['未登记','人工介入','未保存','其他用途','旧版只读标记','其他房间','其他日期','确认弹窗','原请求未结束']) test('直播间保留定向编辑 · '+variant, async t=>{
    const {page,clicks,run}=await roomFixture(t);
    if (variant==='未登记') await page.getByText('编辑',{exact:true}).click();
    else {
      const roomReadSpaceId=variant==='其他房间'?33:32;
      const options=variant==='旧版只读标记'?{}:{roomReadSpaceId};
      await page.evaluate(premiumDOM,{op:'open',mode:'read',scope,task,token:'原盘点',deadline:Date.now()+60_000,
        pricingOnly:variant!=='其他用途',...options});
      await page.evaluate(v=>{
        const owner=window[Symbol.for('ai-ocean.premium-task-editor.v1')];
        if (v!=='原请求未结束') owner.readUntil=Date.now()-1;
        if (v==='人工介入') owner.intervened=true;
        if (v==='未保存') owner.form.dataset.dirty='true';
        if (v==='其他日期') owner.readDay='2000-01-01';
        if (v==='确认弹窗') document.body.insertAdjacentHTML('beforeend','<div role="dialog"><button>确认关闭</button></div>');
      },variant);
    }
    await assert.rejects(run,{code:'EGO_ROOM_PAGE_DIRTY',message:/核对当前表单并返回项目列表/u});
    assert.deepEqual(await clicks(),['编辑']);
    assert.equal(page.url(),url);
  });

  test('下一轮恢复已过期且所属行仍一致的失败抽屉', async t => {
    const {page, clicks} = await fixture(t);
    await recover(page);
    await recoverPremiumRead(page, {accountId:scope.accountId, day});
    assert.deepEqual(await clicks(), ['编辑', '取消']);
    assert.equal(await page.locator('.editor').count(), 0);
  });

  for (const [variant, pricingOnly, problem] of [
    ['hidden input', true, /表单内容/u],
    ['dirty', true, /未保存状态/u],
    ['wrong ID', true, /父项目 ID 与原项目不符/u],
    ['empty', false, /父项目 ID 与原项目不符/u],
  ]) test('保留身份、输入或模式待核的现场 · ' + variant + '/' + pricingOnly, async t => {
    const {page, clicks} = await fixture(t, variant);
    await assert.rejects(() => recover(page, pricingOnly), problem);
    assert.deepEqual(await clicks(), ['编辑']);
    assert.equal(await page.locator('.editor').count(), 1);
  });

  test('空抽屉意外弹出未保存确认时保留现场', async t => {
    const {page, clicks} = await fixture(t, 'prompt');
    await assert.rejects(() => recover(page), /其他弹窗/u);
    assert.deepEqual(await clicks(), ['编辑', '取消']);
    assert.equal(await page.locator('.ovui-modal').count(), 1);
  });
});
