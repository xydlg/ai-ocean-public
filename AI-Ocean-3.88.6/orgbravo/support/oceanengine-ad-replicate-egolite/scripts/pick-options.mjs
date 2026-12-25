import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { controlledEgoTask, egoModuleScript, egoPageOptions, runEgoMain, runEgoScript } from '../../ego-cli.mjs';

const usage = 'node scripts/pick-options.mjs --space-id N --page pN --account ID --template 模板.json --layer project|combined --fields marketingPurpose,marketingScene [--apply]';
const fieldLabels = {
  optimizationGoal:'优化目标', marketingPurpose:'营销目的', marketingScene:'营销场景', marketingProduct:'营销产品', deliveryCarrier:'投放载体',
  bidStrategy:'竞价策略', schedule:'投放时间', timeSlots:'投放时段', interests:'行为兴趣', gender:'性别',
  customAudience:'自定义人群', followerFilter:'过滤自己粉丝', targetingExpansion:'智能定向拓展', devicePrice:'手机价格',
};

// Runs inside the live page. Only option cards and the two named local reset dialogs can receive clicks.
function choose({layer,account,key,label,value,asset,operation}) {
  const url = new URL(location.href);
  const legacy = layer === 'project';
  const has = text => document.body.innerText.split('\n').some(line => line.trim() === text);
  if (url.origin !== 'https://ad.oceanengine.com' || url.searchParams.getAll('aadvid').join() !== account
      || url.pathname !== (legacy ? '/superior/create-project' : '/ad/web/std/ad/create')
      || (legacy && (url.searchParams.getAll('is_create').join() !== '1' || url.searchParams.has('is_select')))
      || ['project_id','promotion_id','is_update','is_edit'].some(k => url.searchParams.has(k))
      || (!has('新建项目') && document.title !== '新建项目')
      || !has(legacy ? '保存并新建单元' : '发布项目')
      || !document.body.innerText.split('\n').slice(0,45).some(line => line.trim().replace(/\s/g,'') === 'ID：'+account || line.trim().replace(/\s/g,'') === 'ID:'+account)) {
    throw Error('当前页面、投放账户或项目新建上下文不匹配。');
  }
  const visible = e => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden';
  const active = e => e.matches('.active,.ovui-radio-item--checked');
  const modal = [...document.querySelectorAll('.ovui-modal,.ovui-drawer,[role=dialog]')].filter(visible);
  const reset = key === 'marketingPurpose' || key === 'marketingScene';
  if (operation === 'observe' && modal.length) return {status:'dialog'};
  if (operation === 'local-dialog' && !modal.length) return {status:'no-dialog'};
  if (modal.length) {
    const messages = key === 'marketingPurpose'
      ? ['切换营销目的将会清空您已填写的所有内容，是否继续切换？','切换营销目的将会清空您已填写的内容，是否继续切换？']
      : ['切换营销场景将会清空部分您已经填写的内容，是否继续切换？'];
    const lines = modal[0].innerText.split('\n').map(x=>x.trim()).filter(Boolean);
    if (operation !== 'local-dialog' || !reset || modal.length !== 1 ||
        !lines.some(x=>messages.includes(x)) || lines.some(x=>!['提示','确认','确定','取消',...messages].includes(x))) {
      throw Error('其他弹层已打开，停止回填。');
    }
    const ok = [...modal[0].querySelectorAll('button[type=button]')].filter(e => visible(e) && !e.disabled && ['确认','确定'].includes(e.innerText.trim()));
    if (ok.length !== 1) throw Error('找不到唯一的切换选项确认控件。');
    ok[0].click(); return {status:'local-dialog-closed'};
  }
  if (key === 'optimizationGoal') {
    if (!legacy || !asset) throw Error('需要旧版项目模板中已核实的事件资产名称。');
    const fields=[...document.querySelectorAll('[data-e2e="createproject_optimizetarget"] input[readonly]')].filter(visible);
    if(fields.length!==1 || fields[0].disabled) throw Error('优化目标控件不可用。');
    const expected=value==='微信-添加企业微信' ? '微信_添加企业微信' : value;
    const menus=[...document.querySelectorAll('.ovui-select__popper--show')].filter(e=>visible(e)&&e.querySelector('[data-e2e="createproject_optimizetarget_wrapper"]')
      && [...e.querySelectorAll('.select-title > .select-title-item')].map(h=>h.innerText.trim()).join('|')==='优化目标名称|事件资产名称|事件资产类型');
    if(menus.length>1) throw Error('多个优化目标弹层');
    if(operation==='open-menu'){
      if(!menus.length) fields[0].click();
      return {status:'menu'};
    }
    if(operation==='close-menu'){
      if(menus.length) fields[0].click();
      return {status:'closed'};
    }
    if(menus.length!==1) return {status:'unresolved',reason:'尚未看到目标及事件资产表头'};
    const options=[...menus[0].querySelectorAll('[data-e2e="createproject_optimizetarget_wrapper"] .ovui-option .select-option-item-wrapper')].filter(visible);
    const matched=options.filter(e=>{const cells=e.innerText.trim().split(/\n+/).map(x=>x.trim());return cells[0]===expected && cells[1]===asset;});
    if(matched.length!==1) return {status:'unresolved',reason:'同时匹配目标和事件资产的选项数量 '+matched.length};
    const row=matched[0].closest('.ovui-option');
    if(row.classList.contains('ovui-option--selected')) return {status:'matched',asset,display:expected};
    if(row.matches('.ovui-option--disabled,[aria-disabled="true"]')) return {status:'blocked',reason:'事件资产被禁用'};
    if(operation!=='apply') return {status:'different'};
    matched[0].click();return {status:'clicked'};
  }
  const rows = key === 'deliveryCarrier' && legacy ? [...document.querySelectorAll('[data-e2e="createproject_assetType"]')]
    : [...document.querySelectorAll('.oc-row')].filter(e=>e.querySelector(':scope > .oc-row-title')?.innerText.trim()===label);
  const matches = [...new Set(rows.filter(visible).flatMap(row=>[...row.querySelectorAll('.oc-switch-card-item,.ovui-radio-item')]
    .filter(e=>visible(e) && e.innerText.trim().split('\n')[0].trim()===value)))];
  if(matches.length!==1) return {status:'unresolved',reason:'目标选项数量 '+matches.length};
  const e=matches[0];
  if(active(e)) return {status:'matched'};
  if(e.matches('.disabled,[aria-disabled=true],[class*="--disabled"]') || e.closest('[inert]')) return {status:'blocked',reason:'平台禁用该选项'};
  if(operation !== 'apply') return {status:'different'};
  if(reset && [...document.querySelectorAll('.oc-creative-title-group input,[data-e2e="createproject_adbudget_input_component"] input,[data-e2e="createproject_adBid"] input')].some(x=>visible(x)&&x.value.trim())) {
    return {status:'blocked',reason:'切换上游选项会清空已填写的草稿，请使用空白新建表单'};
  }
  e.click(); return {status:'clicked'};
}

export async function pickInSpace(api, req) {
  const task = await controlledEgoTask(api, req.space, 'Ego Lite 空间未受当前任务控制');
  const page = (await task.pages()).find(tab => tab.label === req.page);
  if (!page) throw Error('标签不在当前空间');
  for (const item of req.selections) {
    const call = operation => page.evaluate(choose, {...item, operation});
    if (item.key === 'optimizationGoal') {
      const open = async () => {
        await call('open-menu');
        await page.waitForFunction(() => [...document.querySelectorAll('.select-option-item-wrapper')]
          .some(el => el.getBoundingClientRect().width > 0), undefined, {timeout:5000});
      };
      await open();
      let result = await call(req.apply ? 'apply' : 'inspect');
      if (result.status === 'clicked') {
        await page.waitForFunction(() => ![...document.querySelectorAll('.select-option-item-wrapper')]
          .some(el => el.getBoundingClientRect().width > 0), undefined, {timeout:5000});
        await open();
        result = await call('inspect');
      }
      await call('close-menu');
      console.log(JSON.stringify({field:item.key, ...result}));
      if (result.status !== 'matched' && (req.apply || result.status !== 'different')) throw Error('事件资产尚未匹配');
      continue;
    }
    let result = await call('inspect');
    const readyBy = Date.now() + 3500;
    while (result.status === 'unresolved' && Date.now() < readyBy) {
      await delay(180);
      result = await call('inspect');
    }
    if (req.apply && result.status === 'different') result = await call('apply');
    if (result.status === 'clicked') {
      const deadline = Date.now() + 12000;
      let localConfirmed = false;
      do {
        result = await call('observe');
        if (result.status === 'matched') break;
        if (result.status === 'dialog' && !localConfirmed) {
          await call('local-dialog');
          localConfirmed = true;
        }
        await delay(180);
      } while (Date.now() < deadline);
    }
    console.log(JSON.stringify({field:item.key, expected:item.value, ...result}));
    if ((req.apply && result.status !== 'matched') || result.status === 'blocked' || result.status === 'unresolved') {
      throw Error(item.label + ' 尚未匹配');
    }
  }
}

function main() {
  const { values: options } = parseArgs({options: {
    ...egoPageOptions,
    template:{type:'string'}, layer:{type:'string'}, fields:{type:'string'}, apply:{type:'boolean'},
    help:{type:'boolean'},
  }});
  if (options.help) return console.log(usage);
  if (!/^\d+$/.test(options['space-id']||'') || !/^p\d+$/.test(options.page||'') || !/^\d+$/.test(options.account||'')
      || !['combined','project'].includes(options.layer)||!options.template||!options.fields) throw Error(usage);
  const template=JSON.parse(readFileSync(options.template,'utf8'));
  const layer=template.layers?.find(l=>l.key===options.layer);
  if(template.schema!=='oceanengine-ad-template/v1'||!layer||layer.source?.version!==(layer.key==='combined'?'zhiqing':'legacy')) throw Error('模板或来源层不匹配。');
  const selections=options.fields.split(',').map(key => {
    if(!Object.hasOwn(fieldLabels,key)) throw Error('暂不支持的选项 '+key);
    const entries=layer.fields.filter(f=>f.key===key && f.role==='config' && f.state==='known' && typeof f.value==='string');
    if(entries.length!==1) throw Error('源模板未提供唯一可用的 '+key);
    const item={key,label:fieldLabels[key],value:entries[0].value,layer:layer.key,account:options.account};
    if(key==='optimizationGoal'){
      const assets=layer.fields.filter(f=>f.key==='eventAssetName'&&f.role==='config'&&f.state==='known');
      if(layer.key!=='project'||assets.length!==1||typeof assets[0].value!=='string'||!assets[0].value.trim()) throw Error('旧版优化目标须同时确认事件资产名称。');
      item.asset=assets[0].value;
    }
    return item;
  });
  const req={space:Number(options['space-id']),page:options.page,selections,apply:Boolean(options.apply)};
  const script = egoModuleScript(import.meta.url, 'pickInSpace', req);
  runEgoScript(script, {timeout:55_000, maxBuffer:1024*1024});
}
runEgoMain(import.meta, main);
