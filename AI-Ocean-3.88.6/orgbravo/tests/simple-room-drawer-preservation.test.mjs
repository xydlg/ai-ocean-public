import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {describe,test} from 'node:test';
import {restoreRoomReadDrawer} from '../src/simple/room-browser-read-page.mjs';

const require=createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM}=require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code!=='MODULE_NOT_FOUND') throw error; }

const origin='https://ad.oceanengine.com';
const accountId='9001', projectId='71001', statDate='2026-12-09';
const listPath='/ad/web/std/manage', query='?aadvid='+accountId+'&filter=%7B%7D';
const listUrl=origin+listPath+query;
const materialUrl=origin+listPath+'/std-drawer/material/'+projectId+'/8001/video'+query;
const changedList=origin+listPath+'?aadvid='+accountId+'&filter=%7B%22status%22%3A1%7D';

function fixture(t,{drawerExtra='',projectSearch='',editInput=false,afterClose=listUrl,afterCloseInput=''}={}) {
  const html='<header class="navigator-ocean-navigator-user-account-info-description-default">ID: '+accountId+'</header>'+
    '<section class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索" value="'+projectSearch+'">'+
    '<table><tbody><tr><td><span class="oc-promotion-product-adinfo-id-wrap">ID: '+projectId+'</span></td></tr></tbody></table></section>'+
    '<aside class="ovui-drawer" role="dialog"><span class="tag-text-info__text">项目 ID: '+projectId+'</span>'+
    '<div class="tab--active" data-e2e="project_detail_tab_material">素材</div>'+
    '<input placeholder="请选择开始日期" value="'+statDate+'"><input placeholder="请选择结束日期" value="'+statDate+'">'+
    '<button id="std-drawer-add-material-btn">添加素材</button>'+
    '<button data-auto-id="drawer-close-btn">关闭</button>'+drawerExtra+'</aside>';
  const dom=new JSDOM(html,{url:materialUrl,runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const {window}=dom, {document}=window;
  Object.defineProperty(document,'readyState',{value:'complete'});
  Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  window.HTMLElement.prototype.getBoundingClientRect=function() {
    const visible=window.getComputedStyle(this).display!=='none';
    return {x:0,y:0,width:visible?20:0,height:visible?20:0};
  };
  if (editInput) document.querySelector('#draft').value='人工填写';
  const close=document.querySelector('[data-auto-id="drawer-close-btn"]');
  document.elementFromPoint=()=>close;
  const actions=[];
  close.addEventListener('click',()=>{
    actions.push('close');
    close.closest('aside').remove();
    document.querySelector('input[placeholder="输入项目ID或名称后回车搜索"]').value=afterCloseInput;
    dom.reconfigure({url:afterClose});
  });
  const page={
    async url(){ return window.location.href; },
    async evaluate(fn,args){ return window.eval('('+fn.toString()+')')(args); },
    async goto(address){ actions.push('goto'); dom.reconfigure({url:address}); },
  };
  const room={
    async checkPage(role) {
      assert.equal(role,'smart');
      const url=await page.url();
      return {tab:{url,targetId:'fixture'},page,accountId,pendingAccountId:null,currentTargetVerified:true,
        lastListUrl:listUrl,route:url===materialUrl?'smartDrawer':'smartList'};
    },
  };
  return {actions,page,run:()=>restoreRoomReadDrawer(room,{accountId,statDate})};
}

describe('直播间遗留智擎素材抽屉恢复保护',{skip:!JSDOM && '设置 LEGACY_TEST_JSDOM 运行 DOM 保护测试'},()=>{
  test('经核实的纯只读素材页仅点击关闭并回读原列表',async t=>{
    const {actions,page,run}=fixture(t,{drawerExtra:
      '<input type="checkbox"><input placeholder="输入素材名称或ID后回车搜索">'+
      '<div class="ovui-pagination"><span class="ovui-page-turner__item--active">1</span>'+
      '<label class="ovui-page-jumper"><input value="1"></label></div>'});
    await run();
    assert.deepEqual(actions,['close']);
    assert.equal(await page.url(),listUrl);
  });

  for (const [name,options,message] of [
    ['原生素材复选框',{drawerExtra:'<input type="checkbox" checked>'},/已勾选/u],
    ['自定义素材复选框',{drawerExtra:'<span role="checkbox" aria-checked="true">已选素材</span>'},/已勾选/u],
    ['原生复选框由可见标签呈现',{drawerExtra:'<label><input type="checkbox" style="display:none" checked>已选素材</label>'},/已勾选/u],
    ['素材搜索',{drawerExtra:'<input placeholder="输入素材名称或ID后回车搜索" value="人工筛选">'},/搜索框已有输入/u],
    ['底层项目搜索',{projectSearch:'人工筛选'},/搜索框已有输入/u],
    ['人工填写的字段',{drawerExtra:'<input id="draft">',editInput:true},/待提交/u],
    ['待跳转页码',{drawerExtra:'<div class="ovui-pagination"><span class="ovui-page-turner__item--active">1</span>'+
      '<label class="ovui-page-jumper"><input value="3"></label></div>'},/待提交/u],
    ['待保存表单',{drawerExtra:'<button>保存</button>'},/待确认/u],
    ['未保存标记',{drawerExtra:'<div hidden data-unsaved="true"></div>'},/未保存编辑/u],
  ]) {
    test('保留'+name+'现场并停止关闭',async t=>{
      const {actions,page,run}=fixture(t,options);
      await assert.rejects(run,message);
      assert.deepEqual(actions,[]);
      assert.equal(await page.url(),materialUrl);
    });
  }

  test('关闭后若落在另一张同户筛选列表，保留新地址',async t=>{
    const {actions,page,run}=fixture(t,{afterClose:changedList});
    await assert.rejects(run,/未回到已登记的本户筛选列表/u);
    assert.deepEqual(actions,['close']);
    assert.equal(await page.url(),changedList);
  });

  test('关闭后若原列表中已有搜索输入，保留该页并停止采集',async t=>{
    const {actions,page,run}=fixture(t,{afterCloseInput:'人工筛选'});
    await assert.rejects(run,/搜索框已有输入/u);
    assert.deepEqual(actions,['close']);
    assert.equal(await page.url(),listUrl);
  });
});
