import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { controlledEgoTask, egoModuleScript, egoPageOptions, runEgoMain, runEgoScript } from '../../ego-cli.mjs';

// Project routes were verified live. Legacy ad creation also requires positive
// creation and parent-project evidence at runtime; its edit form shares the path.
const legacyProject = {
  path: '/superior/create-project', version: 'legacy', layer: 'project', requiresCreateFlag: true,
  headings: ['新建项目'], footers: ['保存并新建单元', '保存并关闭'],
  fields: {
    projectName: '[data-e2e="createproject_projectname"]',
    budget: '[data-e2e="createproject_adbudget_input_component"]',
    bid: '[data-e2e="createproject_adBid"]',
    dailyDuration: '.oc-row',
  },
};
const combinedProject = {
  path: '/ad/web/std/ad/create', version: 'zhiqing', layer: 'combined', headings: ['新建项目'],
  footers: ['发布项目'], fields: {
    ...legacyProject.fields,
    projectName: 'textarea[placeholder="请输入项目名称"]',
    titles: 'input[placeholder="请输入5-55个字的标题或输入关键词后选择推荐标题"]',
    productName: '[data-e2e$="adProductName_input_component"]',
  },
};
const legacyAd = {
  path: '/superior/ads', version: 'legacy', layer: 'ad', requiresCreateFlag: true,
  headings: ['新建单元'], footers: ['保存并关闭'],
  fields: {
    adName: '[data-e2e="createad_adName"]',
    titles: '[data-e2e="createad_creativeTitles__creativeTitleGroup_title_input_component"]',
    productName: '[data-e2e="createad_productName_input_component"]',
  },
};
const routes = [legacyProject, combinedProject, legacyAd];

const fieldNames = new Set(['projectName', 'adName', 'budget', 'bid', 'dailyDuration', 'productName', 'titles']);
const amountFields = new Set(['budget', 'bid', 'dailyDuration']);

function toFieldValue(key, value) {
  if (!fieldNames.has(key)) throw Error('回填器不支持此字段：' + key);
  if (key === 'titles') {
    if (!Array.isArray(value) || !value.length || value.length > 100
        || !value.every(x => typeof x === 'string' && x.trim() && x.length <= 1024 && !/[\r\n]/.test(x))) {
      throw Error('titles 需为非空标题字符串数组。');
    }
    return value;
  }
  if (amountFields.has(key)) {
    if (!['number', 'string'].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value))
        || Number(value) <= 0 || !Number.isFinite(Number(value))) throw Error(key + ' 需为正数，最多两位小数。');
    return String(value);
  }
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\r\n]/.test(value)) {
    throw Error(key + ' 需为非空单行文本。');
  }
  return value;
}

function templateLayer(options) {
  if (Boolean(options.template) !== Boolean(options.fields)) throw Error('--template 与 --fields 配合使用。');
  if (!options.template) return null;
  const template = JSON.parse(readFileSync(options.template, 'utf8'));
  if (template.schema !== 'oceanengine-ad-template/v1') throw Error('请先用 template.py 保存标准模板。');
  const layers = template.layers?.filter(layer => layer.key === options.layer) || [];
  if (layers.length !== 1) throw Error('模板未找到唯一的来源层：' + options.layer);
  const layer = layers[0];
  if (!['zhiqing', 'legacy'].includes(layer.source?.version) || layer.source.level !== layer.key) {
    throw Error('模板来源版本或所属层级尚未核实。');
  }
  return layer;
}

export function selectValues(options, layer = templateLayer(options)) {
  const values = {};
  if (layer) {
    for (const key of options.fields.split(',')) {
      if (Object.hasOwn(values, key)) throw Error('重复字段：' + key);
      if (key === 'titles') {
        if (layer.coverage?.titles !== 'complete') throw Error('来源模板的标题尚未读全。');
        values[key] = toFieldValue(key, layer.titles);
        continue;
      }
      const entries = layer.fields.filter(field => field.key === key);
      if (entries.length !== 1 || entries[0].state !== 'known' || entries[0].role !== 'config') {
        throw Error('来源层缺少唯一、已核实且可回填的配置：' + key);
      }
      values[key] = toFieldValue(key, entries[0].value);
    }
  }
  const overridden = new Set();
  for (const setting of options.set || []) {
    const split = setting.indexOf('=');
    if (split <= 0) throw Error('--set 格式应为 field=value。');
    const key = setting.slice(0, split);
    if (overridden.has(key)) throw Error('重复覆盖字段：' + key);
    const value = setting.slice(split + 1);
    values[key] = toFieldValue(key, key === 'titles' ? JSON.parse(value) : value);
    overridden.add(key);
  }
  if (!Object.keys(values).length) throw Error('请使用 --template 和 --fields，或至少给一个 --set。');
  return values;
}

// This function runs in the page. Recheck all guards and resolve elements in the same
// DOM turn as writing the individual value; a navigation cannot substitute an edit form.
export function inspectOrFill({ account, routes, expected, binding, parentProject, samePage, step }) {
  const fail = reason => { throw Error(reason); };
  const url = new URL(location.href);
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password
      || url.searchParams.getAll('aadvid').length !== 1 || url.searchParams.get('aadvid') !== account) {
    fail('域名或目标投放账户不匹配。');
  }
  const route = routes.find(x => x.path === url.pathname && (!x.requiresCreateFlag
    || (url.searchParams.getAll('is_create').length === 1 && url.searchParams.get('is_create') === '1')));
  if (!route || ['is_update', 'is_edit', 'edit', 'is_select', 'promotion_id', 'ad_id'].some(key => url.searchParams.has(key))
      || (route.layer !== 'ad' && url.searchParams.has('project_id'))) {
    fail('仅支持已核实的新建表单路由。');
  }
  if (binding && (route.layer !== binding.layer || (binding.version && route.version !== binding.version))) {
    fail('模板来源版本或层级与目标新建页不一致。');
  }
  if (samePage && url.href !== samePage) fail('原新建标签已经导航，请重新读取。');
  const lines = document.body.innerText.split('\n').map(x => x.trim()).filter(Boolean);
  if ([document.title.trim(), ...lines.slice(0, 60)].some(t => ['编辑单元', '编辑项目', '编辑广告'].includes(t))) {
    fail('已识别为编辑现有广告的页面。');
  }
  const idPattern = new RegExp('(?:^|\\s)(?:账户|账号)?ID\\s*[:：]\\s*' + account + '(?![0-9])', 'i');
  if (!lines.slice(0, 60).some(line => idPattern.test(line))) fail('页面顶部未回显目标账户 ID。');
  if (!route.headings.some(t => lines.includes(t) || document.title.trim() === t)
      || !route.footers.some(t => lines.includes(t))) fail('未同时读到新建页标题和表单操作区。');
  if (route.layer === 'ad') {
    if (!parentProject || url.searchParams.getAll('project_id').length !== 1 ||
        url.searchParams.get('project_id') !== parentProject || !lines.slice(0,80).includes('新建单元')) {
      fail('旧版新建单元须核对 --parent-project、URL 唯一 project_id 和可见的新建单元页头。');
    }
    const owners = lines.slice(0,100).map((line, i) => ({line,i})).filter(x => x.line.startsWith('所属项目'));
    if (owners.length !== 1) fail('无法唯一确定页面所属项目。');
    const owner = owners[0];
    const label = lines.slice(owner.i, owner.i+3).join(' ');
    const ids = [...label.matchAll(/(?<!\d)\d{12,24}(?!\d)/g)].map(m => m[0]);
    if (ids.length !== 1 || ids[0] !== parentProject) fail('页面所属项目的完整 ID 与指定父项目不一致。');
  } else if (parentProject) fail('--parent-project 仅用于旧版新建单元。');
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  if ([...document.querySelectorAll('[role="dialog"],.ovui-modal,.ovui-drawer')].some(visible)) {
    fail('当前有打开的弹窗，请先完成或关闭弹窗，再核对新建表单。');
  }
  const numeric = key => ['bid', 'budget', 'dailyDuration'].includes(key);
  const matches = (key, actual, wanted) => actual === wanted || (numeric(key)
    && actual.trim() !== '' && Number.isFinite(Number(actual)) && Number(actual) === Number(wanted));
  const validation = (el, key) => {
    const messages = new Set();
    const nativeValid = el.willValidate === false ? null : el.validity?.valid ?? null;
    if (nativeValid === false) messages.add(el.validationMessage || '输入值不符合控件的原生约束');
    const ids = ['aria-describedby', 'aria-errormessage'].flatMap(attr =>
      (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean));
    const ariaInvalid = !!el.closest('[aria-invalid=true],[aria-invalid=grammar],[aria-invalid=spelling]');
    const platformInvalid = !!el.closest('.ovui-input__wrapper--error,.ovui-textarea__wrapper--error,.ovui-input-number--error,.ovui-form-item--error');
    const regionSet = new Set(ids.map(id => document.getElementById(id)).filter(visible));
    let local = el;
    // The nearest wrappers may contain the amount control and a sibling validation message.
    // Stop before controls for the next setting so its errors never attach to this field.
    for (let parent = el.parentElement, depth = 0; parent && depth < 12; parent = parent.parentElement, depth++) {
      if (parent === document.body || parent.tagName === 'FORM' || (parent.innerText || '').length > 1800) break;
      const others = [...parent.querySelectorAll('input,textarea')].filter(x => x !== el && visible(x));
      if (others.length) break;
      local = parent;
    }
    regionSet.add(local);
    if (key === 'budget') {
      const budgetRegion = el.closest('.ad-budget-wrap') || el.closest('.oc-row.ad-budget');
      if (budgetRegion) regionSet.add(budgetRegion);
    }
    const explicitErrors = '[role=alert],.oc-msg-error,.oc-msg-danger,.ovui-form-item__error,[class*="error-message"],'
      + '[class*="errorMessage"],[class*="form-error"],[class*="msg-error"],[class*="validation-error"],[class*="validate-error"]';
    for (const region of regionSet) {
      const texts = [region, ...region.querySelectorAll(explicitErrors)].filter(e => visible(e)
        && (e.matches(explicitErrors) || (ids.includes(e.id) && (ariaInvalid || el.getAttribute('aria-errormessage') === e.id))));
      for (const e of texts) {
        const message = e.innerText?.trim();
        if (message) messages.add(message);
      }
      if (platformInvalid) {
        for (const line of (region.innerText || '').split('\n').map(x => x.trim())) {
          if (/不能|不得|不支持|不可用|不符合|无效|错误|请正确|请填写|不能为空|超过.*上限/.test(line)) messages.add(line);
        }
      }
    }
    if (ariaInvalid && !messages.size) messages.add('控件标记 aria-invalid');
    if (key === 'budget') {
      // This business constraint may be rendered outside the nested budget input wrapper.
      // Its text explicitly names the budget maximum. A neutral limit hint alone is not an error.
      for (const line of lines) {
        const match = /当前账户.*不能超过建议预算上限\s*([\d,]+(?:\.\d+)?)\s*元/.exec(line);
        if (match && Number(el.value) > Number(match[1].replace(/,/g, ''))) messages.add(line);
      }
    }
    if (platformInvalid && !messages.size) messages.add('平台输入组件显示错误状态');
    return { nativeValid, ariaInvalid, platformInvalid, errors: [...messages] };
  };
  const fields = {};
  const found = new Map();
  for (const [key, wanted] of Object.entries(expected)) {
    const selector = route.fields[key];
    if (!selector) fail('本新建页尚未核实这个字段：' + key);
    const controls = new Set();
    for (const wrapper of document.querySelectorAll(selector)) {
      if (key === 'dailyDuration' && wrapper.querySelector(':scope > .oc-row-title')?.innerText.trim() !== '每日投放时长') continue;
      const elements = wrapper.matches('input,textarea') ? [wrapper] : wrapper.querySelectorAll('input,textarea');
      for (const el of elements) {
        if (visible(el) && !el.disabled && !el.readOnly && !el.closest('[inert],[aria-disabled="true"]')
            && (el.tagName === 'TEXTAREA' || ['text', 'number', ''].includes(el.type))) controls.add(el);
      }
    }
    const entries = [...controls];
    const desired = Array.isArray(wanted) ? wanted : [wanted];
    if (entries.length !== desired.length) fail(key + ' 的可写输入框数量为 ' + entries.length + '，期望 ' + desired.length + '。');
    for (let index = 0; index < entries.length; index++) {
      const el = entries[index];
      if (found.has(el)) fail('不同配置匹配到了同一输入框。');
      found.set(el, { key, index, desired: desired[index] });
      if (el.maxLength >= 0 && desired[index].length > el.maxLength) fail(key + ' 超出页面字数限制。');
    }
    fields[key] = entries.map((el, index) => ({
      actual: el.value, expected: desired[index], matches: matches(key, el.value, desired[index]),
      validation: validation(el, key),
    }));
  }
  if (step) {
    const entry = [...found].find(([, id]) => id.key === step.key && id.index === step.index);
    if (!entry) fail('找不到当前回填项。');
    const [el, id] = entry;
    if (!matches(id.key, el.value, id.desired)) {
      if (el.value !== step.before) fail('输入框的值已改变，请重新读取后再执行。');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, id.desired);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  return { layer: route.layer, version: route.version, pageUrl: url.href, fields };
}

export async function fillInSpace(api, req) {
  const task = await controlledEgoTask(api, req.space, '所选 Ego Lite 空间未处于当前任务的控制下。');
  if (!(await task.pages()).some(p => p.label === req.page)) throw Error('所选标签页未纳入当前任务。');
  const page = task.page(req.page);
  const args = { account: req.account, expected: req.expected, binding: req.binding, parentProject:req.parentProject, routes };
  const initial = await page.evaluate(inspectOrFill, args);
  args.samePage = initial.pageUrl;
  const changes = Object.entries(initial.fields).flatMap(([key, items]) => items
    .map((item, index) => ({ ...item, key, index })).filter(item => !item.matches));
  const validationScope = '本轮指定输入框的值、原生 validity、aria-invalid、可见字段错误和页面明示的预算上限。发布审核仅在平台后续流程中进行。';
  const checked = result => {
    const inputs = Object.values(result.fields).flat();
    return { textMatches: inputs.every(x => x.matches),
      noVisibleFieldErrors: inputs.every(x => x.validation.errors.length === 0), validationScope };
  };
  if (!req.apply) return { mode: 'preview', layer: initial.layer, fields: initial.fields, ...checked(initial) };
  const attempted = [];
  try {
    for (const change of changes) {
      attempted.push({ key: change.key, index: change.index });
      await page.evaluate(inspectOrFill, { ...args, step: { key: change.key, index: change.index, before: change.actual } });
    }
    const after = await page.evaluate(inspectOrFill, args);
    const status = checked(after);
    return { mode: 'draft', ok: status.textMatches && status.noVisibleFieldErrors,
      ...status, layer: after.layer, attempted, fields: after.fields };
  } catch (error) {
    throw Error('回填中止，请回读草稿。已尝试 ' + JSON.stringify(attempted) + '。' + error.message);
  }
}

const helpText = 'node fill-draft.mjs --space-id N --page pN --account ID '
  + '[--template 文件 --layer combined|project|ad --fields projectName,budget] '
  + "[--parent-project 旧版单元所属项目ID] [--set 'projectName=新名称'] [--apply]\n默认回读并预览。--apply 仅填写并回读当前新建表单中的指定输入框。";

function main() {
  const { values } = parseArgs({ options: {
    ...egoPageOptions,
    template: { type: 'string' }, layer: { type: 'string' }, fields: { type: 'string' }, 'parent-project': {type:'string'},
    set: { type: 'string', multiple: true }, apply: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(helpText);
  const space = Number(values['space-id']);
  if (!Number.isSafeInteger(space) || space < 1 || !/^p[1-9]\d*$/.test(values.page || '')
      || !/^\d{1,24}$/.test(values.account || '')) throw Error(helpText);
  if (values['parent-project'] !== undefined && !/^\d{12,24}$/.test(values['parent-project'])) throw Error(helpText);
  const source = templateLayer(values);
  const binding = source ? { layer: source.key, version: source.source.version }
    : values.layer ? { layer: values.layer } : undefined;
  const req = { space, page: values.page, account: values.account, binding, parentProject: values['parent-project'],
    expected: selectValues(values, source), apply: !!values.apply };
  const script = egoModuleScript(import.meta.url, 'fillInSpace', req)
    + 'console.log(JSON.stringify(result));if(result.ok===false)throw Error("草稿字段值或平台字段校验未通过");';
  runEgoScript(script, {timeout:55_000, maxBuffer:1024*1024});
}

runEgoMain(import.meta, main);
