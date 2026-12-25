import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// This function runs inside Ego Lite's page.evaluate. It only observes rendered controls.
export function inspectForm({ account, level: expectedLevel }) {
  const url = new URL(location.href);
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password) throw Error('页面并非巨量引擎广告后台。');
  const path = url.pathname.replace(/\/$/, '');
  const smart = /^\/ad\/web\/std\/(?:ad|project)\/(?:update|edit|create|copy|new)(?:\/|$)/.test(path);
  const level = smart ? 'combined' : path === '/superior/create-project' ? 'project' : path === '/superior/ads' ? 'ad' : null;
  if (url.searchParams.get('is_select')==='1') throw Error('当前为已有父项目选择页，尚未进入单元表单。');
  if (!level) throw Error('请选择项目或单元的编辑、新建表单。当前路径为 ' + path);
  if (expectedLevel && expectedLevel !== level) throw Error('当前表单层级为 ' + level + '，与指定层级不符。');
  const accountId = url.searchParams.get('aadvid');
  if (url.searchParams.getAll('aadvid').length!==1 || !/^\d+$/.test(account || '') || accountId !== account) throw Error('表单账户与指定账户不符。');
  const shown = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const all = (el, selector) => Array.from(el.querySelectorAll(selector));
  const trim = s => (s ?? '').trim();
  const text = el => trim(el?.innerText);
  const lines = el => text(el).split(/\n+/).map(trim).filter(Boolean);
  const rowsel = '.oc-row,.b-row,.ovui-form-item,.byted-form-item,.ant-form-item,[role="group"][aria-label]';
  const labelsel = '.oc-row-title,[data-auto-id="b-row-title"],.ovui-form-item__label,.byted-form-item-label,.ant-form-item-label';
  const groups = all(document, rowsel).filter(shown);
  const fieldTitles = new Map();
  for (const group of groups) {
    const label = all(group, labelsel).find(e => e.closest(rowsel) === group);
    const name = trim(text(label) || group.getAttribute('aria-label')).replace(/[：:*＊\s]+$/, '');
    if (name && name.length <= 65) fieldTitles.set(group, name);
  }
  const nameSelectors = {
    project: 'textarea[placeholder*="项目名称"],input[placeholder*="项目名称"],[data-e2e="createproject_projectName"] textarea',
    ad: '[data-e2e="createad_adName"] textarea,textarea[placeholder*="单元名称"],input[placeholder*="单元名称"],textarea[placeholder*="广告名称"]',
  };
  const findInput = selector => all(document, selector).find(shown);
  const nameInput = findInput(nameSelectors[level === 'ad' ? 'ad' : 'project']);
  const body = document.body.innerText;
  if (fieldTitles.size < 2 || (!nameInput && !Array.from(fieldTitles.values()).some(s => /^(营销目的|投放方式|营销目标|优化目标|项目名称|单元名称|投放内容|添加素材)$/.test(s)))) {
    throw Error('尚未读到可辨识的投放表单。请检查是否已登录、页面是否加载完成。');
  }

  const source = {version: smart ? 'zhiqing' : 'legacy', level, accountId, formMode:'unknown'};
  const id = x => /^\d+$/.test(x ?? '') ? x : null;
  for (const key of ['project_id','promotion_id','is_update','is_create']) {
    if (url.searchParams.getAll(key).length > 1) throw Error('定位参数不唯一：'+key);
  }
  const accountButton='[data-e2e="ad__navigatorUser_dropdown_button_container"],[data-e2e="ad__navigatorUser"] button';
  // Prefer the account selector; material IDs and the IDs of other rows below it are not header evidence.
  const headerIds = content => [...content.matchAll(/^(?:[ \t]*(?:投放账户|账户|账号|广告主)?[ \t]*ID)[ \t]*[:：][ \t]*(\d+)[ \t]*$/gim)].map(m=>m[1]);
  let headerText=all(document,accountButton).filter(shown).map(text).join('\n');
  if (!headerIds(headerText).length) headerText=all(document,'header,[role="banner"]').filter(shown).map(text).join('\n');
  if (!headerIds(headerText).length) {
    const marker=/^(?:体验智擎版|返回旧版)$/m.exec(body);
    if (marker) headerText=body.slice(0,marker.index);
  }
  const idsInHeader=[...new Set(headerIds(headerText))];
  if (idsInHeader.some(visible=>visible!==accountId)) throw Error('URL 账户与页头回显的账户 ID 冲突，已中止采集。');
  source.accountIdVerified=idsInHeader.length===1;
  if (source.accountIdVerified) source.visibleAccountId=idsInHeader[0];
  const smartProject = path.match(/\/(?:update|edit)\/(\d+)$/)?.[1];
  const isLegacyEdit = url.searchParams.get('is_update') === '1';
  const isSmartEdit = smart && /\/(update|edit)(?:\/|$)/.test(path);
  if ((isSmartEdit || isLegacyEdit) && url.searchParams.get('is_create')==='1') throw Error('页面同时标记为新建和编辑。');
  if (isSmartEdit || isLegacyEdit) source.formMode='edit';
  else if (url.searchParams.get('is_create')==='1' || smart && /\/(?:create|new|copy)(?:\/|$)/.test(path)) source.formMode='create';
  if (isSmartEdit || isLegacyEdit || level === 'ad') source.projectId = id(smartProject || url.searchParams.get('project_id'));
  if (isSmartEdit || isLegacyEdit) source.promotionId = id(url.searchParams.get('promotion_id'));
  const cleanUrl = new URL(path, url.origin);
  for (const key of ['aadvid','project_id','promotion_id','is_update','is_create']) {
    const value = url.searchParams.get(key);
    if (id(value)) cleanUrl.searchParams.set(key, value);
  }
  source.url = cleanUrl.href;

  let visibleParentName='';
  if (level==='ad') {
    // Scope the relation to the explicitly labelled parent line, never to another asset or project ID.
    const parentLines=[...body.matchAll(/^所属项目[ \t]*[：:]?[ \t]*(?:\r?\n[ \t]*)?([^\n]*?)[（(][ \t]*(\d+)[ \t]*[）)][ \t]*$/gm)];
    const explicitIds=[...body.matchAll(/^所属项目[ \t]*(?:ID|编号)[ \t]*[:：][ \t]*(\d+)[ \t]*$/gmi)].map(m=>m[1]);
    const parents=[...new Set([...parentLines.map(m=>m[2]),...explicitIds])];
    if (parents.length>1 || (parents.length && source.projectId && parents[0]!==source.projectId)) {
      throw Error('所属项目的页面 ID 与 URL 或其他归属提示冲突，已中止单元采集。');
    }
    source.parentProjectIdVerified=Boolean(source.projectId && parents.length===1);
    if (parents.length===1) source.visibleParentProjectId=parents[0];
    if (source.parentProjectIdVerified && parentLines.length) visibleParentName=trim(parentLines[0][1]);
  }

  const sections = new Map();
  const unresolved = [];
  const add = (section, field, value, state = 'known', role = 'config', note) => {
    if (!sections.has(section)) sections.set(section, new Map());
    const rows = sections.get(section);
    const prior = rows.get(field);
    if (prior && prior.state !== 'unknown') {
      if (state !== 'unknown' && prior.value !== value) {
        rows.set(field, {field, state:'unknown', role, note:'同一字段出现多个不同的页面读数。'});
        unresolved.push(field);
      }
      return;
    }
    rows.set(field, {field, ...(value !== undefined ? {value} : {}), state, role, ...(note ? {note} : {})});
  };
  const base='项目、账户与投放目标', pricing='排期、预算与出价', targeting='基础定向';
  const cardsGroup='投放卡片与附加创意', assets='直播与自选素材', tracking='第三方监测链接';
  const trackNames = ['展示','有效触点','视频播放','视频播完','视频有效播放','点击监测链接','展示监测链接'];
  const sectionFor = field => {
    if (trackNames.includes(field)) return tracking;
    if (/定向|^地域|行政区域|^年龄|^性别|人群包|^行为兴趣|^过滤|^网络$|手机价格/.test(field)) return targeting;
    if (/预算|出价|时段|投放时间|时长|竞价策略|排期|投放日期/.test(field)) return pricing;
    if (/产品|行动号召|卡片|自定义抖音号昵称|设置组件/.test(field)) return cardsGroup;
    if (/评论管理|品牌名称|所属类别/.test(field)) return '评论与品牌';
    if (/素材|^标题/.test(field)) return assets;
    if (/名称$|营销|优化目标|身份|^抖音号$|项目类型/.test(field)) return base;
    return level === 'ad' ? '单元设置' : '项目设置';
  };
  const alias = {'日预算':'日预算（元）','出价':'出价（元）','每日投放时长':'每日投放时长（小时）','基础定向':'定向方式','选择身份':'投放身份'};
  const named = (field, value, options={}) => {
    const key=alias[field] || field;
    add(sectionFor(key),key,value,options.state,options.role,options.note);
  };
  add(base,'投放账户 ID',accountId,source.accountIdVerified?'known':'unknown','reference',
    source.accountIdVerified?undefined:'仅取得 URL 账户，页头未回显完整账户 ID。');
  for (const [key,label] of [['projectId','项目 ID'],['promotionId','广告 ID']]) {
    if (key==='projectId' && level==='ad' && !source.parentProjectIdVerified) {
      add(base,label,source.projectId || undefined,'unknown','reference','尚未同时核实 URL 和单元表单中的所属项目 ID。');
    } else if (source[key]) add(base,label,source[key],'known','reference');
  }
  const accountLine = headerText.split('\n').map(trim);
  const idx = accountLine.findIndex(s => /^ID\s*[:：]/.test(s) && s.match(/\d+/)?.[0] === accountId);
  if (idx > 0 && accountLine[idx-1]) add(base,'投放账户名称',accountLine[idx-1],'known','reference');
  const summaryText=body.split('当前投放标的\n')[1]?.split(/\n(?:受众预估|素材预览)/)[0];
  if (summaryText) {
    const pairs=summaryText.split('\n').map(trim).filter(Boolean);
    for (const key of ['项目类型','营销目的','营销场景','投放身份','优化目标']) {
      const k=pairs.indexOf(key);
      if (k>=0 && pairs[k+1]) add(base,key,pairs[k+1]);
    }
  }
  const getOwner = el => {
    for (let group=el.closest(rowsel);group;group=group.parentElement?.closest(rowsel)) {
      if (fieldTitles.has(group)) return group;
    }
    return null;
  };
  const choiceSelector = [
    '.oc-switch-card-item.active','.ovui-radio-item--checked','.ovui-checkbox-item--checked','.ovui-radio--checked',
    '.ovui-checkbox--checked','[role="radio"][aria-checked="true"]','[role="checkbox"][aria-checked="true"]',
    'input[type="radio"]:checked','input[type="checkbox"]:checked'
  ].join(',');
  const titleInputs = new Set();
  const selection = (el,group) => {
    if (el.matches('.oc-switch-card-item.active')) return lines(el)[0] || '';
    const wrapper = el.closest('.ovui-radio-item--checked,.ovui-checkbox-item--checked,label');
    if (wrapper && group.contains(wrapper)) return text(wrapper);
    return text(el) || el.getAttribute('aria-label') || '';
  };
  for (const [group,field] of fieldTitles) {
    if (field === '受众预估') continue;
    const owned = selector => all(group, selector).filter(el => shown(el) && getOwner(el)===group);
    const inputs = owned('input:not([type="hidden"]):not([type="password"]),textarea,select,[contenteditable="true"]');
    if (field === '标题' || field === '创意标题' || field === '广告标题') {
      for (const input of inputs) if (!/搜索/.test(input.placeholder || '')) titleInputs.add(input);
      continue;
    }
    if (field === '添加素材') {
      if (lines(group).includes('直播间画面') && lines(group).includes('必选')) add(assets,'直播间画面','必选');
      const checks=inputs.filter(e=>e.type==='checkbox');
      if (checks.length===1 && lines(group).includes('自选素材')) add(assets,'自选素材',checks[0].checked?'已勾选':'未勾选');
      continue;
    }
    if (field==='选择身份' || field==='投放身份' || field==='抖音号') {
      const raw = text(group);
      const match=raw.match(/抖音号是\s*[:：]\s*(\d+)/);
      if (match) add(base,'抖音号',match[1]);
      const auth=raw.match(/授权类型是\s*[:：]\s*([^，,\n]+)/);
      if (auth) add(base,'身份授权方式',trim(auth[1]));
      if(match && auth) {
        const nickname=lines(group)[1];
        if(nickname && !/[：:]/.test(nickname) && nickname!==auth[1]) add(base,'投放身份',nickname);
        continue;
      }
      if (summaryText && sections.get(base)?.has('投放身份')) continue;
    }
    if (field==='产品主图' || field==='设置组件') {
      const count=text(group).match(/已添加\s*[:：]\s*(\d+)\s*\/\s*(\d+)/);
      const key=field==='设置组件'?'附加创意素材 · 设置组件':field;
      const imageKeys=field==='产品主图' ? all(group,'.oc-create-product-img-list-item img').map(img=>{
        try {
          const imageUrl=new URL(img.currentSrc || img.src);
          const match=imageUrl.pathname.match(/^\/(tos-[\w-]+)\/([a-z0-9_-]{16,})(?:~|\.|$)/i);
          return match?match[1]+'/'+match[2]:null;
        } catch {return null;}
      }) : [];
      if (count && imageKeys.length===Number(count[1]) && imageKeys.length && imageKeys.every(Boolean)) {
        add(cardsGroup,key,imageKeys.join('、'),'known','config','已选主图 '+count[1]+' 张。标识来自页面缩略图，无签名或临时链接。');
      }
      else if (!count) add(cardsGroup,key,undefined,'unknown');
      else if (count[1]==='0') add(cardsGroup,key,'未添加','empty');
      else add(cardsGroup,key,undefined,'unknown','config','页面显示已添加 '+count[1]+'/'+count[2]+'。还需核对资产本身。');
      continue;
    }
    if (field==='产品卖点' || field==='行动号召') {
      const content=lines(group).filter(s=>s!==field && !/^\d+\s*\/\s*\d+$/.test(s));
      const counter=text(group).match(/(\d+)\s*\/\s*\d+\s*$/);
      if (counter && content.length===Number(counter[1])) {
        named(field,content.join(field==='产品卖点'?'\n':'、'),{state:content.length?'known':'empty'});
        continue;
      }
    }
    if (field==='评论管理') {
      const state=lines(group).filter(s=>/^(启用|关闭|禁用|开启)$/.test(s));
      if (state.length===1) { named(field,state[0]);continue; }
    }
    // Ignore picker search text, placeholders, all unselected options, and recommendations.
    const selected=[...new Set(owned(choiceSelector).map(el=>selection(el,group)).filter(Boolean))];
    const values=inputs.filter(e=>!['radio','checkbox','button','submit','file'].includes(e.type)
      && !/搜索|检索/.test(e.placeholder || '')).map(e=>e.tagName==='SELECT'
        ? [...e.selectedOptions].map(o=>text(o)).join('、') : trim(e.value ?? e.innerText));
    const nonempty=values.filter(Boolean);
    if (selected.length || nonempty.length) {
      const valuesRead=[...selected,...nonempty];
      const numeric=['日预算','出价','每日投放时长'].includes(field) && valuesRead.length===1 && /^\d+(?:\.\d+)?$/.test(valuesRead[0]);
      named(field,numeric ? Number(valuesRead[0]) : valuesRead.join('、'));
    } else if (values.length && (trackNames.includes(field) || inputs.length===1 && ['TEXTAREA','INPUT'].includes(inputs[0].tagName)
        && !inputs[0].readOnly && !inputs[0].disabled && !inputs[0].closest('[role="combobox"],.ovui-select,.ovui-cascader'))) {
      named(field,trackNames.includes(field)?'未填写':'',{state:'empty'});
    } else {
      const key=alias[field]||field;
      if (!sections.get(sectionFor(key))?.has(key)) named(field,undefined,{state:'unknown'});
    }
  }
  if (!smart && level==='project') {
    const goalInputs=[...fieldTitles].filter(([,field])=>field==='优化目标')
      .flatMap(([group])=>all(group,'input').filter(input=>shown(input) && getOwner(input)===group));
    const menus=all(document,'.ovui-select__popper.ovui-select__popper--show').filter(shown).filter(menu=>{
      const headings=all(menu,'.select-title > .select-title-item').filter(shown).map(text);
      return headings[0]==='优化目标名称' && headings[1]==='事件资产名称' && headings[2]==='事件资产类型';
    });
    const selected=menus.length===1
      ? all(menus[0],'[data-e2e="createproject_optimizetarget_wrapper"] .ovui-option--selected .select-option-item-wrapper').filter(shown)
      : [];
    const cells=selected.length===1?lines(selected[0]):[];
    const goal=goalInputs.length===1 && !goalInputs[0].disabled ? trim(goalInputs[0].value) : '';
    const expectedGoal=goal==='微信-添加企业微信'?'微信_添加企业微信':goal;
    if (expectedGoal && cells.length===3 && cells[0]===expectedGoal && cells[1]!=='-') {
      add(base,'事件资产名称',cells[1],'known','config','下拉已选行的优化目标「'+cells[0]+'」，事件资产类型「'+cells[2]+'」。');
    } else {
      add(base,'事件资产名称',undefined,'unknown','config','尚未从优化目标下拉的唯一已选行核实事件资产名称。');
    }
    sections.get(base).get('事件资产名称').key='eventAssetName';
  }
  let projectName=trim(findInput(nameSelectors.project)?.value);
  const adName=trim(findInput(nameSelectors.ad)?.value);
  if(level==='ad' && visibleParentName) projectName=visibleParentName;
  if (projectName) add(base,'项目名称',projectName,'known',level==='ad'?'reference':'config');
  if (adName) add(base,'单元名称',adName);
  if (!projectName && level!=='ad') projectName=trim(sections.get(base)?.get('项目名称')?.value);

  for (const entry of all(document,'.audience-summary-card .summary-item').filter(shown)) {
    const [field,...rest]=lines(entry), value=rest.join('、');
    if (!value || /…|\.\.\./.test(value)) continue;
    if (field==='地域') add(targeting,'已选行政区域（'+value.split('、').length+' 个）',value);
    else if (field) add(targeting,field,value);
  }
  const targetingDrawer=all(document,'.ovui-drawer').find(e=>shown(e)&&text(e).includes('设置定向'));
  if (targetingDrawer) {
    const rg=all(targetingDrawer,'.ovui-radio--checked').map(text).filter(t=>/地区.*用户/.test(t));
    if (rg.length===1) add(targeting,'地域类型',rg[0]);
  }

  for (const el of all(document,'input[placeholder*="5-55个字的标题"],[data-e2e*="creativeTitleGroup_title_input_component"] input').filter(shown)) titleInputs.add(el);
  const titles=[...titleInputs].map(e=>trim(e.value??e.innerText)).filter(Boolean);
  const titleGroup=[...fieldTitles].find(([,f])=>['标题','创意标题','广告标题'].includes(f))?.[0];
  const legacyTitleCount=body.split('文案素材\n').at(-1)?.split('点击添加')[0];
  const titleText=titleGroup?text(titleGroup):legacyTitleCount?.includes('批量添加')?legacyTitleCount:'';
  const expectedTitles=titleText.match(/已添加\s*[:：]\s*(\d+)\s*\//)?.[1];
  const countTab=name=>body.match(new RegExp('(?:^|\\n)'+name+'\\s*[（(]\\s*(\\d+)\\s*(?:个|/\\s*\\d+)?\\s*[）)](?:\\n|$)'))?.[1];
  const expectedVideos=countTab('视频');
  const expectedImages=countTab('图文');
  const nodes=all(document,'[data-e2e="Video__createMaterialSelected"],[data-e2e="createad_materialSelectedVideo__createMaterialSelected"]').filter(shown);
  const videos=[];
  for (const node of nodes) {
    const list=lines(node);
    const ids=list.map(l=>l.match(/^ID\s*[:：]\s*(\d+)$/)?.[1]).filter(Boolean);
    const name=trim(node.querySelector('.oc-create-material-card-horizontal-data-name,:scope > .oc-popover .oc-typography-value-int')?.textContent)
      || (ids.length===1?list[list.findIndex(l=>l.includes(ids[0]))-1]:null);
    const format=text(node.querySelector('.oc-create-material-card-top-tag'));
    const badges=all(node,'.oc-create-material-card-audit .oc-tip-tag-wrapper').map(text).filter(Boolean);
    const visibility=list.find(t=>['仅单次展示可见','主页始终可见'].includes(t));
    const duration=list.find(t=>/^\d{2}:\d{2}:\d{2}$/.test(t));
    const video={...(name?{name}:{}),...(format?{format}:{}),badges,...(visibility?{visibility}:{}),...(duration?{duration}:{})};
    videos.push({id:ids.length===1?ids[0]:null,...video});
  }
  const materialsApplicable=level!=='project' || expectedVideos!==undefined || !!titleGroup || videos.length>0;
  const coverage = {
    fields:'partial',
    titles:!materialsApplicable?'not_applicable':expectedTitles!==undefined && Number(expectedTitles)===titles.length?'complete':titleGroup||titles.length?'partial':'unknown',
    videos:!materialsApplicable?'not_applicable':expectedVideos!==undefined && Number(expectedVideos)===videos.length
      && videos.every(v=>v.id!==null) && videos.length===nodes.length && new Set(videos.map(v=>v.id)).size===videos.length?'complete':expectedVideos!==undefined||videos.length?'partial':'unknown'
  };
  if (expectedVideos!==undefined) add(assets,'视频素材（个）',Number(expectedVideos),'known','reference');
  if (expectedImages!==undefined) add(assets,'图文素材（个）',Number(expectedImages),'known','reference');
  if (expectedTitles!==undefined) add(assets,'文案标题（条）',Number(expectedTitles),'known','reference');
  if (coverage.videos==='complete') {
    add(assets,'审核不通过的视频（个）',videos.filter(v=>v.badges.includes('审核不通过')).length,'known','reference');
  }
  // The modification preview column may contain defaults different from all actual current values.
  const visibilityModal=all(document,'.ovui-modal').find(el=>shown(el)&&text(el).includes('当前主页可见性'));
  if (visibilityModal) {
    const rows=all(visibilityModal,'tr').map(tr=>all(tr,'td').map(text)).filter(c=>/^\d+$/.test(c[0]) && c.length>=4);
    if (rows.length===videos.length && rows.every((c,i)=>c[0]===String(i+1)&&c[1]===videos[i].name&&c[2])) {
      rows.forEach((c,i)=>videos[i].visibility=c[2]);
    }
  }
  const autoCover=body.match(/^自动更换高光封面\s*\n([^\n]+)$/m);
  if (autoCover && /当前账户/.test(autoCover[1])) add(assets,'自动更换高光封面',autoCover[1],'known','reference');
  const autoAction=all(document,'label').find(el=>shown(el) && text(el)==='开启智能生成' && el.querySelector('input[type=checkbox]'));
  if (autoAction) add(cardsGroup,'行动号召 · 开启智能生成',autoAction.querySelector('input').checked?'已勾选':'未勾选');
  const serialized=[...sections].map(([name,data])=>({name,rows:[...data.values()]}));
  return {projectName,entityName:level==='ad'?adName:projectName,capturedAt:new Date().toISOString(),source,sections:serialized,
    ...(coverage.titles!=='not_applicable'?{titles}:{}),...(coverage.videos!=='not_applicable'?{videos}:{}),coverage,
    problems:[...new Set([...unresolved,...serialized.flatMap(s=>s.rows.filter(r=>r.state==='unknown').map(r=>s.name+' / '+r.field))])]};
}

export async function readInSpace(api, request) {
  const entry=(await api.listTaskSpaces()).find(s=>s.id===request.spaceId);
  if (entry?.ownership!=='agent') throw Error('当前没有该 Ego Lite 工作区的控制权。');
  const task=await api.taskSpace(request.spaceId);
  const tab=(await task.tabs()).find(t=>t.label===request.page);
  if (!tab) throw Error('当前工作区没有指定的标签页。');
  if(request.level==='premium') {
    const {readPremiumTemplate}=await import('../../../src/dashboard/create-premium-page.mjs');
    return readPremiumTemplate(task.page(tab.label),{accountId:request.account,projectId:request.projectId,
      taskId:request.taskId,projectPage:request.projectPage});
  }
  const result=await task.page(tab.label).evaluate(inspectForm,{account:request.account,level:request.level});
  return result;
}

async function writeNew(file, data) {
  await mkdir(dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
  try { await link(tmp,file); } finally { await unlink(tmp); }
}
async function main() {
  const {values:o}=parseArgs({options:{'space-id':{type:'string'},page:{type:'string'},account:{type:'string'},
    out:{type:'string'},level:{type:'string'},'project-id':{type:'string'},'task-id':{type:'string'},'project-page':{type:'string'},help:{type:'boolean'}}});
  const usage='node read-form.mjs --space-id N --page pN --account ID --out 新文件.json [--level combined|project|ad|premium]。读取 premium 时须指定 --project-id ID --task-id ID，可加 --project-page 页码。';
  if(o.help){console.log(usage);return;}
  if(!/^[1-9]\d*$/.test(o['space-id']||'') || !Number.isSafeInteger(Number(o['space-id'])) ||
    !/^p[1-9]\d*$/.test(o.page||'') || !/^\d+$/.test(o.account||'') || !o.out ||
    (o.level&&!['combined','project','ad','premium'].includes(o.level))) throw Error(usage);
  const req={spaceId:Number(o['space-id']),page:o.page,account:o.account,level:o.level};
  if(o.level==='premium'){
    if(![o['project-id'],o['task-id']].every(v=>typeof v==='string' && /^\d{1,64}$/u.test(v)) ||
      o['project-page']!==undefined && !/^[1-9]\d{0,3}$/u.test(o['project-page']))throw Error(usage);
    Object.assign(req,{projectId:o['project-id'],taskId:o['task-id'],...(o['project-page'] && {projectPage:Number(o['project-page'])})});
  }else if(['project-id','task-id','project-page'].some(k=>o[k]!==undefined))throw Error(usage);
  const input='const { readInSpace } = await import('+JSON.stringify(import.meta.url)+');\n'
    +'console.log("OCEAN_CAPTURE="+JSON.stringify(await readInSpace({taskSpace,listTaskSpaces},'+JSON.stringify(req)+')));';
  const proc=spawnSync('ego-browser',['nodejs'],{input,encoding:'utf8',timeout:req.level==='premium'?90000:35000,maxBuffer:16*1024*1024});
  if(proc.error) throw proc.error;
  if(proc.status!==0) throw Error((proc.stderr||proc.stdout||'Ego Lite 未能读回表单。').trim().slice(0,1800));
  const line=(proc.stdout+'\n'+proc.stderr).split('\n').find(s=>s.startsWith('OCEAN_CAPTURE='));
  if(!line) throw Error('Ego Lite 未返回可识别的表单记录。');
  const record=JSON.parse(line.slice('OCEAN_CAPTURE='.length));
  await writeNew(resolve(o.out),record);
  console.log(JSON.stringify({file:resolve(o.out),source:record.source,coverage:record.coverage,
    fields:record.fields?.length??record.sections.reduce((n,s)=>n+s.rows.length,0),titles:record.titles?.length,videos:record.videos?.length}));
}
if (import.meta.main ?? (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url)) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
