import { setTimeout as delay } from 'node:timers/promises';
import { matchesAccount } from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';

const fields = {
  budget: { label: '预算', fieldLabel: '项目日预算', title: '修改项目预算' },
  bid: { label: '出价', fieldLabel: '项目出价', title: '项目出价' },
};
const accountHeader = '.navigator-ocean-navigator-user-account-info-description-default';
const knownEditors = '#project-popover-tel .edit-budget, #project-popover-tel .edit-bid';
const warningPath = '//*[not(*) and normalize-space(.)="修改出价风险提示"]/ancestor::*'
  + '[.//button[normalize-space(.)="我知道了"] and .//button[normalize-space(.)="取消"]][1]';

function amount(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error('金额须为非负数字，最多两位小数。');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(String(raw));
  if (!match) throw new Error('金额须为非负数字，最多两位小数。');
  return match[1].replace(/^0+(?=\d)/u, '') + '.' + (match[2] || '').padEnd(2, '0');
}

function pathsFor(projectId, field) {
  const hasClass = name => `contains(concat(" ",normalize-space(@class)," "), " ${name} ")`;
  const table = `//*[${hasClass('common-table-root')} and .//input[@placeholder="输入项目ID或名称后回车搜索"]]`;
  const row = `${table}//tr[.//*[${hasClass('oc-promotion-product-adinfo-id-wrap')}`
    + ' and normalize-space(substring-before(translate(.,"：",":"),":"))="ID"'
    + ` and normalize-space(substring-after(translate(.,"：",":"),":"))="${projectId}"]]`;
  const line = `${row}//*[${hasClass('setting-item')} and span[1][normalize-space(.)="${fields[field].label}"]]`;
  const panel = `#project-popover-tel .ovui-popover .edit-${field}`;
  const input = `${panel} [data-e2e="project_${field}_input"] input[placeholder="请输入"]`;
  const panelPath = `//*[@id="project-popover-tel"]//*[${hasClass('ovui-popover')}]//*[${hasClass('edit-' + field)}]`;
  return { row, line, panel, input, confirm: `xpath=${panelPath}//button[normalize-space(.)="确定"]` };
}

// Runs inside the Page. Numeric project IDs are compared as full strings, including leading zeroes.
function readSurface({ paths, field, title, fieldLabel, accountHeader, knownEditors, warningPath, managed }) {
  const shown = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    && getComputedStyle(el).visibility !== 'hidden';
  const nodes = xpath => {
    const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i));
  };
  const visible = (selector, root = document) => [...root.querySelectorAll(selector)].filter(shown);
  const headers = visible(accountHeader);
  const rows = nodes(paths.row);
  const lines = nodes(paths.line);
  const line = lines.length === 1 ? lines[0] : null;
  const spans = line ? [...line.children].filter(el => el.tagName === 'SPAN') : [];
  const pencils = line?.querySelectorAll('iconpark-icon[name="blue-edit"]') ?? [];
  const editors = visible(knownEditors);
  const warnings = nodes(warningPath).filter(el => el !== document.body && el !== document.documentElement && shown(el));
  const editor = editors.length === 1 && editors[0].matches(paths.panel) ? editors[0] : null;
  const warning = warnings.length === 1 ? warnings[0] : null;
  const overlays = visible('.ovui-modal, [role="dialog"], .ovui-drawer, .ovui-popover');
  const related = (a, b) => b && (a.contains(b) || b.contains(a));
  const foreign = overlays.some(box => !related(box, editor) && !related(box, warning)
    && (box.matches('.ovui-modal, [role="dialog"], .ovui-drawer') || visible('input, textarea, button', box).length > 0));
  const state = {
    url: location.href, account: headers.length === 1 ? headers[0].innerText.trim().match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1] : null,
    rows: rows.length, lines: lines.length, rowAmount: spans.length === 2 ? spans[1].innerText.trim() : '',
    pencils: pencils.length, pencilVisible: pencils.length === 1 && shown(pencils[0]),
    editors: editors.length, warnings: warnings.length, foreign, panel: null,
  };
  if (warning) {
    const buttons = visible('button', warning).map(el => el.innerText.trim());
    state.warningReady = buttons.length === 2 && buttons.includes('我知道了') && buttons.includes('取消')
      && !visible('input:not([type="checkbox"]), textarea', warning).length;
  }
  let input, ok, cancelButton;
  // Managed operations use a private lease in this document. A fresh selector can
  // find a *replacement* editor; only the original DOM nodes may be saved or closed.
  // All final observations and the one click run in this single JS turn.
  function finish() {
    if (!managed) return state;
    const {op,accountId,projectId,token,mode,expected,target,grant}=managed;
    const key=Symbol.for('ai-ocean.project-amount.editor.v1');
    const holder=document[key];
    const result=(ok,more={})=>({...state,ok,...more});
    const decimal=s=>{
      const m=typeof s==='string' && /^(\d{1,14})(?:\.(\d{1,2}))?$/u.exec(s);
      return m?m[1].replace(/^0+(?=\d)/u,'')+'.'+(m[2]??'').padEnd(2,'0'):null;
    };
    const yuan=s=>{
      const m=/^(\d{1,14}|\d{1,3}(?:,\d{3}){1,4})(\.\d{1,2})?\s*元$/u.exec(s??'');
      return m && decimal(m[1].replaceAll(',','')+(m[2]??''));
    };
    const url=new URL(location.href);
    const row=rows.length===1 && rows[0], pencil=pencils.length===1 && pencils[0];
    const markers=row?visible('.oc-promotion-product-adinfo-id-wrap',row):[];
    const rowId=markers.length===1 && /^ID\s*[:：]\s*(\d+)$/iu.exec(markers[0].innerText.trim())?.[1];
    const saved=holder && holder.token===token && holder.projectId===projectId && holder.accountId===accountId &&
      holder.mode===mode && holder.field===field && holder.expected===expected && holder.target===target;
    const scoped=url.origin==='https://ad.oceanengine.com' && !url.username && !url.password && !url.hash &&
      /^\/ad\/web\/std\/manage\/?$/u.test(url.pathname) && url.searchParams.getAll('aadvid').length===1 &&
      url.searchParams.get('aadvid')===accountId && state.account===accountId && rowId===projectId && row && shown(row) && line && shown(line) && (pencil || op==='read' || op==='refresh') &&
      !visible('[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton',row.closest('.common-table-root')).length;
    const dirty=visible('[data-dirty="true"],[data-unsaved="true"],textarea:not([readonly]),[contenteditable="true"],tr td input:not([readonly]):is([type="number"],[type="text"],:not([type]))')
      .some(el=>!editor?.contains(el));
    if(!scoped || state.foreign || dirty || editors.length>1 || warnings.length>1 || editors.length && !editor ||
       warnings.length && editors.length)return result(false);
    const old=yuan(state.rowAmount);
    if(!old || (expected!==undefined && old!==expected))return result(false);
    const values=label=>[...row.querySelectorAll('.setting-item')].filter(shown)
      .filter(item=>item.children[0]?.innerText.trim()===label)
      .map(item=>item.children[1]?.innerText.trim()??'');
    // OVUI can split header and body into separate tables. Bind the right-aligned
    // column map to the complete ID in the project's own name cell first.
    const root=row.closest('.common-table-root');
    const heads=field==='bid'?visible('thead tr',root).filter(tr=>tr.closest('.common-table-root')===root &&
      [...tr.cells].some(cell=>cell.innerText.trim()==='项目名称') &&
      [...tr.cells].some(cell=>cell.innerText.trim()==='投放设置')):[];
    const titles=heads.length===1?[...heads[0].cells].map(c=>c.innerText.trim()):[];
    const offset=row.cells.length-titles.length, nameIndex=titles.indexOf('项目名称');
    const bound=offset>=0 && nameIndex>=0 && nameIndex===titles.lastIndexOf('项目名称') &&
      [...row.cells[offset+nameIndex].querySelectorAll('.oc-promotion-product-adinfo-id-wrap')].filter(shown)
        .some(m=>/^ID\s*[:：]\s*(\d+)$/iu.exec(m.innerText.trim())?.[1]===projectId);
    const setting=labels=>{
      const inline=labels.flatMap(values), columns=bound?titles.flatMap((t,i)=>labels.includes(t)?[row.cells[offset+i].innerText.trim()]:[]):[];
      if(inline.length>1 || columns.length>1 || heads.length>1)return null;
      const matches=[...new Set([...inline,...columns])];
      return matches.length===1 && matches[0].length<=80 ? matches[0] : null;
    };
    const step=setting(['出价步长']), formStep=input?.getAttribute('step'), min=input?.getAttribute('min');
    const rowStep=step && yuan(step), editorStep=formStep && decimal(formStep);
    const pricingBasis=setting(['出价方式','出价口径','计价口径']);
    const optimizationGoal=setting(['优化目标','优化事件']);
    const restricted=/(?:次日生效|明日生效|待生效|未生效的(?:预算|出价)|将在.{0,12}生效)/u.test(row.innerText) ||
      (field==='budget' && /共享预算|不限预算|总预算|按周期预算/u.test(row.innerText));
    const terms=field==='bid'?{optimizationGoal,pricingBasis,stepYuan:formStep && (!editorStep || rowStep && rowStep!==editorStep)
      ? null : (editorStep||rowStep||null),baseYuan:min?decimal(min):'0.00'}:null;
    const nextDay=field==='budget' && (/(?:次日|明日)生效/u.test(line.innerText) ||
      /(?:项目日预算|日预算|项目预算)[^。；\n]{0,30}(?:次日|明日)生效/u.test(line.closest('td')?.innerText??''));
    state.facts={oldYuan:old,restricted,terms,...(nextDay && {deferred:'nextBeijingDay'})};
    if(editor && input && state.panel) {
      // A row in yuan does not establish what the editor accepts. OVUI also
      // renders warnings as ordinary text, outside role=alert. Inspect visible
      // instructions, excluding unselected options (e.g. the next-day radio).
      const box=input.closest('[data-e2e="project_'+field+'_input"]'), text=[], nearby=[], suffixes=[];
      let size=0,count=0,visited=0;
      const tree=document.createTreeWalker(editor.closest('.ovui-popover')??editor,NodeFilter.SHOW_TEXT);
      for(let node=tree.nextNode();node;node=tree.nextNode()){
        if(++visited>1800)break;
        const el=node.parentElement,w=node.textContent.trim();
        if(!el || !w || !shown(el) || el.closest('[hidden],[aria-hidden="true"],script,style,template,datalist'))continue;
        const radio=el.closest('.ovui-radio-item,[role="radio"],label:has(input[type="radio"])');
        if(radio && !radio.matches('.ovui-radio-item--checked,[aria-checked="true"]') && !radio.querySelector('input:checked'))continue;
        if(++count>500 || (size+=w.length)>16000)break;
        text.push(w);
        if(box?.contains(el)){
          nearby.push(w);
          if(el.closest('.unit,[class*="suffix"],[class*="input-unit"]') || /^(?:分|角|[％%]|[万千百美欧港澳台]元|[A-Z]{3})$/u.test(w))suffixes.push(w);
        }
      }
      const words=text.join(' ').replace(/\s+/gu,' '), compact=text.join('').replace(/\s+/gu,'');
      const declared=labels=>{
        const label=new RegExp('^(?:'+labels+')$','u');
        const pairs=text.flatMap((w,i)=>label.test(w) && i+1<text.length && !/^[:：=]/u.test(text[i+1])?[text[i+1]]:[]);
        return [...words.matchAll(new RegExp('(?:'+labels+')\\s*(?:[:：=]|为|是)\\s*([^，。；;、（）()\\s]+)','gu'))].map(m=>m[1]).concat(pairs);
      };
      const explicit=declared('输入单位|金额单位|出价单位|预算单位');
      const standalone=[...words.matchAll(/(?:^|\s|[（(])单位\s*[:：=]\s*([^，。；;、（）()\s]+)/gu)].map(m=>m[1]);
      const isYuan=s=>s==='元'||s==='人民币元';
      const amountLabel=(input.getAttribute('aria-label')??'')+' '+headings.join(' ');
      const labelUnits=[...amountLabel.matchAll(/(?:项目日预算|项目出价|输入金额)[（(]([^（）()]+)[)）]/gu)].map(m=>m[1]);
      const units=[...explicit,...standalone,...suffixes,...labelUnits];
      const unit=nearby.some(isYuan) || units.some(isYuan);
      const badUnit=units.some(s=>!isYuan(s)) || /(?:万|千|百|港|美|欧|澳)元|[美港台]币|人民币分|(?:以|按)(?:分|角)为?单位|以分(?:输入|填写)|元[/／]|(?:填写|输入|单位)(?:为|是|[:：])?(?:百分比|[％%])/u.test(compact);
      const local=s=>/^(?:仅限|仅为|仅|只)?(?:本项目|当前项目)$/u.test(s);
      const shared=declared('影响范围|适用范围|作用范围|生效范围').some(s=>!local(s)) ||
        /(?:共享|共用|预算池|其他项目|同组.{0,12}项目|全部项目|多个项目|跨项目|总预算|按周期预算)/u.test(compact);
      const timings=declared('生效方式|生效时间|执行时间');
      const nowText=s=>/^(?:立即|即时|实时)(?:生效|执行)?$/u.test(s);
      // A positive radio cannot override a separate notice. Accept known,
      // unconditional "effective now" statements; leave other timing text for review.
      const instantStatement=s=>/^(?:(?:生效方式|生效时间|执行时间)\s*(?:[:：=]|为|是)?\s*)?(?:(?:本次|本项目)?(?:预算|出价)?(?:调整|变更|修改|确认|保存|提交)?(?:后|将)?)?(?:立即|即时|实时)(?:生效|执行)$/u.test(s);
      const timingUnknown=text.some(w=>w.split(/[，。；;！？\n]/u).map(s=>s.trim()).some(s=>
        s.includes('生效') && !/^(?:生效方式|生效时间)\s*[:：=]?$/u.test(s) && !instantStatement(s)));
      const delayed=timingUnknown || timings.some(s=>!nowText(s)) ||
        /(?:次[日月]|明[日天]|翌日|稍后|延[迟时后]|定时|指定时间|预计|排期|[分钟小时天日]后).{0,20}(?:生效|执行)|(?:生效|执行)(?:时间)?.{0,4}(?:待定|待核|未知|延迟|以.{0,8}为准)|(?:不能|不会|不|并非|不保证|不一定)(?:立即|即时|实时)生效|\d{4}[-年/].{0,20}生效/u.test(compact);
      const instant=field==='budget'?state.panel.effectiveMode==='立即生效':timings.some(nowText) ||
        text.some(s=>/^(?:(?:本次|本项目)(?:出价)?(?:调整|修改)?(?:将)?)?(?:立即|即时|实时)生效[。！]?$/u.test(s));
      const frozen=managed.bidTerms;
      let panelConflict=false;
      if(field==='bid'){
        for(const [keyName,labels] of [['optimizationGoal','优化目标|优化事件'],['pricingBasis','计价口径|出价口径|出价方式']]){
          const values=[...new Set(declared(labels))];
          if(values.length>1 || values.some(v=>terms[keyName] && terms[keyName]!==v))panelConflict=true;
          if(mode==='draft' && !terms[keyName] && values.length===1)terms[keyName]=values[0];
        }
        const sizes=[...words.matchAll(/出价步长(?:\s*(?:[:：=]|为|是)\s*|\s+)(\d+(?:\.\d+)?)\s*(元|分)(?=\s|[，。；;、（）()]|$)/gu)];
        const stepValues=sizes.map(m=>m[2]==='元'?decimal(m[1]):/^\d{1,14}$/u.test(m[1])?String(Math.floor(Number(m[1])/100))+'.'+m[1].slice(-2).padStart(2,'0'):null);
        if(declared('出价步长').length!==stepValues.length || new Set(stepValues).size>1 ||
          stepValues.some(v=>!v || terms.stepYuan && terms.stepYuan!==v))panelConflict=true;
        if(mode==='draft' && !terms.stepYuan && stepValues.length===1)terms.stepYuan=stepValues[0];
      }
      const sameBid=field!=='bid' || mode!=='commit' ||
        frozen && frozen.optimizationGoal===terms.optimizationGoal && frozen.pricingBasis===terms.pricingBasis &&
        terms.stepYuan && frozen.stepFen===Number(terms.stepYuan.replace('.',''));
      const issue=count>500 || size>16000 || visited>1800?'编辑器显示内容过多，影响范围待核。':
        !unit || badUnit?'编辑器金额输入单位未明确为元或存在其他计价单位。':
        shared?'编辑器说明影响共享预算或其他项目。':!instant || delayed?'编辑器未明确立即生效或存在延时说明。':
        panelConflict || !sameBid?'编辑器的优化目标、出价口径或步长与原确认不符。':null;
      Object.assign(state.panel,{editorUnit:unit && !badUnit?'元':null,managedIssue:issue});
      if(field==='bid')state.panel.effectiveMode=instant && !delayed?'立即生效':null;
    }
    if(op==='read'){
      if(managed.needRound){
        const bars=visible('.oc-promotion-tool-bar'), bar=bars.length===1 && bars[0];
        const date=label=>{const ds=bar && visible('input[placeholder="'+label+'"]',bar);return ds?.length===1?ds[0].value:null;};
        const times=bar?.innerText?.match(/\d{2}-\d{2}\s+\d{2}:\d{2}更新/gu)??[];
        state.facts.round={start:date('请选择开始日期'),end:date('请选择结束日期'),updated:times.length===1?times[0]:null};
      }
      return result(!editors.length && !warnings.length);
    }
    if(op==='refresh') {
      if(editors.length || warnings.length)return result(false);
      document[Symbol.for('ai-ocean.project-amount.refresh')]=token;
      location.reload();
      return result(true);
    }
    function clean() {
      holder?.watch?.abort();
      if(document[key]===holder)delete document[key];
    }
    if(op==='open') {
      if(editors.length || warnings.length || !shown(pencil) || !['draft','commit'].includes(mode) || !token ||
          pencil.closest('[aria-disabled="true"],[disabled]'))return result(false);
      if(holder)clean(); // No editor or warning from the old document lease remains.
      const watch=new AbortController();
      const openedAt=Date.now(), day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(openedAt);
      const endsAt=Date.parse(day+'T00:00:00+08:00')+86400000;
      const me={token,mode,accountId,projectId,field,expected,target,row,line,pencil,watch,openedAt,endsAt,touched:false,ourEvent:false};
      for(const name of ['pointerdown','keydown','input','change','click']) {
        document.addEventListener(name,()=>{if(!me.ourEvent)me.touched=true;},{capture:true,signal:watch.signal});
      }
      document[key]=me;
      me.ourEvent=true;try{pencil.click();}finally{me.ourEvent=false;}
      return result(true);
    }
    if(!saved || holder.touched || row!==holder.row || line!==holder.line || pencil!==holder.pencil)return result(false);
    if(op==='check')return result(true);
    if(op==='ack') {
      const yes=warning && visible('button',warning).filter(el=>el.innerText.trim()==='我知道了');
      if(field!=='bid' || !state.warningReady || yes?.length!==1 || yes[0].disabled || holder.acked)return result(false);
      holder.acked=true;holder.ourEvent=true;try{yes[0].click();}finally{holder.ourEvent=false;}
      return result(true);
    }
    if(!editor || !input || !ok || !cancelButton || warnings.length)return result(false);
    const panel=state.panel;
    const settings=JSON.stringify([panel.budgetMode,panel.effectiveMode,panel.editorUnit,panel.managedIssue,restricted,terms]);
    if(op==='bind') {
      if(holder.editor || decimal(input.value)!==old)return result(false);
      Object.assign(holder,{editor,input,confirm:ok,cancel:cancelButton,settings,value:input.value});
      return result(true);
    }
    if(editor!==holder.editor || input!==holder.input || ok!==holder.confirm || cancelButton!==holder.cancel ||
       settings!==holder.settings || input.value!==holder.value)return result(false);
    const immediate=(field!=='budget' || panel.budgetMode==='指定预算' && panel.effectiveMode==='立即生效') && !restricted && !panel.managedIssue;
    if(op==='fill') {
      if(!panel.editable || !immediate || decimal(holder.value)!==old || !decimal(target) || holder.filled)return result(false);
      // Like a browser fill, notify the real form. Keep the verified input node in
      // hand throughout; an operator cannot replace it between validation and fill.
      holder.filled=true;holder.ourEvent=true;
      try {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,target);
        holder.value=input.value;
        input.dispatchEvent(new Event('input',{bubbles:true}));
      } finally {holder.ourEvent=false;}
      return result(true);
    }
    if(op==='inspect')return result(true);
    if(op==='cancel') {
      if(cancelButton.disabled || cancelButton.closest('[disabled],[aria-disabled="true"]'))return result(false);
      clean();cancelButton.click();return result(true);
    }
    if(op!=='commit' || mode!=='commit' || !holder.filled || !immediate || !panel.editable || !panel.enabled || panel.message ||
       decimal(input.value)!==target || expected===target || !grant || !Number.isSafeInteger(grant.expiresAt) ||
       !Number.isSafeInteger(grant.validForMs) || grant.validForMs<=0 || grant.validForMs>8000 ||
       !Number.isFinite(grant.pageClock?.start) || grant.pageClock.origin!==performance.timeOrigin)return result(false);
    const elapsed=performance.now()-grant.pageClock.start;
    const wall=Date.now();
    if(elapsed<0 || elapsed>=grant.validForMs || wall<holder.openedAt || wall>=holder.endsAt || wall>=grant.expiresAt ||
       (field==='bid' && (!Number.isSafeInteger(managed.impactExpiresAt) || wall>=managed.impactExpiresAt)))return result(false);
    clean();ok.click();return result(true);
  }
  if (!editor) return finish();
  const headings = visible('.oc-title', editor).map(el => el.innerText.replace(/[\s*＊]/gu, ''));
  const titleMatches = headings.filter(text => text === title).length === 1
    && headings.filter(text => text.startsWith(fieldLabel)).length === 1;
  const inputs = visible(paths.input);
  const buttons = visible('button', editor);
  const accept = buttons.filter(el => el.innerText.trim() === '确定');
  const cancel = buttons.filter(el => el.innerText.trim() === '取消');
  if (!titleMatches || inputs.length !== 1 || !editor.contains(inputs[0]) || accept.length !== 1 || cancel.length !== 1) {
    if (managed) return { ...state, ok: false };
    throw new Error('金额弹窗的标题、输入框或独立确定与取消按钮不唯一，保留现场。');
  }
  input = inputs[0]; ok = accept[0]; cancelButton = cancel[0];
  const disabled = ok.disabled || ok.getAttribute('aria-disabled') === 'true' || !!ok.closest('[disabled], [aria-disabled="true"], [aria-busy="true"], .ovui-button--disabled, .ovui-button--loading');
  const errorText = visible('[role="alert"], .ovui-form-item__message, [class*="error-message"], [class*="error-msg"]', editor)
    .map(el => el.innerText.trim()).filter(Boolean);
  const message = errorText[0] || editor.innerText.split('\n').find(text => /不能低于|不能高于|不得|不可超过|超出范围|请输入|请填写/u.test(text));
  const checked = visible('[data-auto-id="oc-radio-group"] .ovui-radio-item--checked', editor).map(el => el.innerText.trim());
  const selected = (...choices) => {
    const matches = checked.filter(s => choices.includes(s));
    return matches.length === 1 ? matches[0] : null;
  };
  state.panel = {
    draft: input.value, editable: !input.disabled && !input.readOnly && !input.closest('[aria-disabled="true"], [aria-readonly="true"]')
      && ['text', 'number'].includes(input.type),
    enabled: !disabled && input.getAttribute('aria-invalid') !== 'true' && input.validity.valid,
    message: message || null,
    budgetMode: field === 'budget' ? selected('指定预算', '不限预算') : null,
    effectiveMode: field === 'budget' ? selected('立即生效', '次日生效') : null,
  };
  return finish();
}

// This table's sticky horizontal bar can cover a row even after ego has scrolled it into view.
function centerIfCovered(xpath) {
  const el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
  if (!el) return false;
  const b = el.getBoundingClientRect();
  const covering = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
  if (!covering?.closest('.ovui-sticky-bar')) return false;
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  return true;
}

async function waitFor(check, description) {
  const until = performance.now() + 4500;
  do {
    const result = await check();
    if (result) return result;
    await delay(65);
  } while (performance.now() < until);
  throw new Error('等待' + description + '超时，请核对当前页面。');
}

/** Opens the verified numeric editor and optionally fills a draft. Submission belongs to the live-action receipt flow. */
export async function draftProjectAmount(page, { accountId, projectId, field, expectedOld, value }, managed) {
  const started = performance.now();
  if (![accountId, projectId].every(id => typeof id === 'string' && /^\d+$/u.test(id)) || !Object.hasOwn(fields, field)) {
    throw new Error('需要完整数字户号、项目 ID 和 budget 或 bid 字段。');
  }
  const expected = expectedOld === undefined ? undefined : amount(expectedOld);
  const target = value === undefined ? undefined : amount(value);
  const paths = pathsFor(projectId, field);
  const { label, title, fieldLabel } = fields[field];
  const args = { paths, field, title, fieldLabel, accountHeader, knownEditors, warningPath };
  if(managed)return managedDraft(page,args,{...managed,accountId,projectId,expected,target});
  let oldValue = expected;
  async function observe() {
    const s = await page.evaluate(readSurface, args);
    if (!matchesAccount(s.url, accountId) || !/^\/ad\/web\/std\/manage\/?$/u.test(new URL(s.url).pathname) || s.account !== accountId) {
      throw new Error('管理页与顶栏户号未同时匹配本户。');
    }
    if (s.rows !== 1 || s.lines !== 1 || s.pencils !== 1) throw new Error('当前页未找到唯一的项目行及' + label + '铅笔。');
    const parsed = /^(\d+|\d{1,3}(?:,\d{3})+)(\.\d{1,2})?\s*元$/u.exec(s.rowAmount);
    if (!parsed) throw new Error('项目行未显示可核实的' + label + '金额（元），请核对项目设置。');
    const observed = amount(parsed[1].replaceAll(',', '') + (parsed[2] || ''));
    oldValue ??= observed;
    if (oldValue !== observed) throw new Error('项目行当前' + label + '与预期原值不一致。');
    if (s.foreign || s.editors > 1 || s.warnings > 1 || (s.editors && !s.panel) || (s.editors && s.warnings)) {
      throw new Error('出现其他编辑面板或多个弹窗，保留现场。');
    }
    return s;
  }

  const initial = await observe();
  if (initial.editors || initial.warnings) throw new Error('页面已有编辑弹窗，保留原草稿。');
  await page.evaluate(centerIfCovered, paths.line);
  const hover = () => page.hover('xpath=' + paths.line, { label: '显示项目' + label + '编辑入口' });
  try { await hover(); } catch (error) {
    if (!(await page.evaluate(centerIfCovered, paths.line))) throw error;
    await hover();
  }
  const hovered = await observe();
  if (!hovered.pencilVisible || hovered.editors || hovered.warnings) throw new Error('目标铅笔或页面状态已变化。');
  await page.click('xpath=' + paths.line + '//iconpark-icon[@name="blue-edit"]', { label: '打开项目' + label });
  let s = await waitFor(async () => { const view = await observe(); return (view.panel || view.warnings) && view; }, '金额编辑框');
  if (s.warnings) {
    if (field !== 'bid' || !s.warningReady) throw new Error('请核对当前风险提示，保留现场。');
    await page.click('xpath=' + warningPath + '//button[normalize-space(.)="我知道了"]', { label: '进入项目出价编辑' });
    s = await waitFor(async () => { const view = await observe(); return view.panel && view; }, '项目出价编辑框');
  }
  const original = s.panel;
  if (!original.editable || amount(original.draft) !== oldValue || (field === 'budget' && (original.budgetMode !== '指定预算' || !original.effectiveMode))) {
    throw new Error('弹窗原值、可写状态或预算方式未核实，保留当前设置。');
  }
  let current = original;
  if (target !== undefined && target !== oldValue) {
    await page.fill(paths.input, target);
    // The amount changes before the form's inline validation finishes.
    let signature, stableSince;
    current = await waitFor(async () => {
      const { panel } = await observe();
      if (!panel || !panel.editable || panel.budgetMode !== original.budgetMode || panel.effectiveMode !== original.effectiveMode) {
        throw new Error('填写后的编辑框或预算方式已变化，请核对现场。');
      }
      const next = JSON.stringify([panel.draft, panel.enabled, panel.message]);
      if (signature !== next) { signature = next; stableSince = performance.now(); }
      return performance.now() - stableSince >= 500 && panel;
    }, '平台校验草稿');
  }
  const draftValue = amount(current.draft);
  if (target !== undefined && draftValue !== target) throw new Error('页面草稿与请求的目标金额不符。');
  const confirmEnabled = current.enabled && !current.message;
  return { field, fieldLabel, oldValue, draftValue, budgetMode: current.budgetMode, effectiveMode: current.effectiveMode,
    confirmEnabled, validationMessage: current.message || (!current.enabled && target !== undefined ? '当前确定按钮不可用。' : null),
    confirmSelector: confirmEnabled && target !== undefined && draftValue !== oldValue ? paths.confirm : null,
    elapsedMs: Math.round(performance.now() - started) };
}

// Unlike the manual amount-draft CLI, the dashboard must release its own
// popover after a trial. Opaque handles live only in the current browser worker.
const owned=new WeakMap();
function amountArgs(projectId, field) {
  if(typeof projectId!=='string' || !/^\d{1,180}$/u.test(projectId) || !Object.hasOwn(fields,field))throw new Error('金额项目或字段无效。');
  return {paths:pathsFor(projectId,field),field,...fields[field],accountHeader,knownEditors,warningPath};
}
const surface=(page,args,managed)=>page.evaluate(readSurface,{...args,managed});
export async function readAmountFacts(page,{accountId,projectId,field,needRound=false}) {
  const args=amountArgs(projectId,field);
  const s=await surface(page,args,{accountId,projectId,needRound,op:'read'});
  if(!s.ok)throw new Error('目标户、项目、字段、元单位或编辑状态无法核实，已保留现场。');
  return s.facts;
}

/** Refresh only a clean, verified list, then prove that the original document is gone. */
export async function refreshAmountList(page,{accountId,projectId,field},token) {
  const args=amountArgs(projectId,field);
  const s=await surface(page,args,{accountId,projectId,token,op:'refresh'});
  if(!s.ok)throw new Error('无法安全刷新现有页面，保留人工现场。');
  await waitFor(async()=>{
    try {
      return await page.evaluate(t=>document.readyState!=='loading' && document[Symbol.for('ai-ocean.project-amount.refresh')]!==t,token);
    } catch(error) {
      if(!/navigat|context.*destroy|execution context/iu.test(error.message))throw error;
      return false;
    }
  },'独立刷新项目页面');
}

async function managedDraft(page,args,scope) {
  if(!['draft','commit'].includes(scope.mode) || !scope.expected || !scope.target || typeof scope.token!=='string' ||
     !/^[0-9a-f-]{36}$/u.test(scope.token))throw new Error('缺少本次金额草稿的所有权或精确原值。');
  const see=op=>surface(page,args,{...scope,op});
  const checked=async op=>{
    const s=await see(op);
    if(!s.ok)throw new Error('项目、编辑器或原值已变化，未继续填写或提交，请人工核对。');
    return s;
  };
  await checked('read');
  await page.evaluate(centerIfCovered,args.paths.line);
  const selector='xpath='+args.paths.line;
  const hover=()=>page.hover(selector,{label:'显示已核实项目的金额入口'});
  try {await hover();} catch(error) {
    if(!await page.evaluate(centerIfCovered,args.paths.line))throw error;
    await hover();
  }
  await checked('open');
  let s=await waitFor(async()=>{const v=await checked('check');return (v.panel||v.warnings) && v;},'本次金额编辑框');
  if(s.warnings){
    await checked('ack');
    await waitFor(async()=>{const v=await checked('check');return v.panel && v;},'本次出价编辑框');
  }
  s=await checked('bind');
  const initial=s.panel;
  const allowed=initial.editable && !s.facts.restricted && !initial.managedIssue &&
    (args.field!=='budget' || initial.effectiveMode==='立即生效' && initial.budgetMode==='指定预算');
  if(allowed && scope.expected!==scope.target) {
    await checked('fill');
    let signature,since;
    s=await waitFor(async()=>{
      const v=await checked('inspect'),next=JSON.stringify(v.panel);
      if(signature!==next){signature=next;since=performance.now();}
      return performance.now()-since>=500 && v;
    },'本次草稿的平台校验');
  }
  const handle=Object.freeze({});
  owned.set(handle,{page,args,scope:Object.freeze({...scope})});
  const draftValue=amount(s.panel.draft), confirmEnabled=allowed && s.panel.enabled && !s.panel.message && draftValue===scope.target;
  const note=s.panel.managedIssue || s.panel.message || (s.facts.restricted?'项目行显示预算共享、非立即生效或待核设置。':
    !allowed?'当前生效方式、预算方式或编辑状态不允许该项调整。':!confirmEnabled?'金额或平台校验未通过。':null);
  return {field:args.field,fieldLabel:args.fieldLabel,oldValue:s.facts.oldYuan,draftValue,budgetMode:s.panel.budgetMode,
    effectiveMode:s.panel.effectiveMode,editorUnit:s.panel.editorUnit,confirmEnabled,validationMessage:note,terms:s.facts.terms,handle};
}
export async function finishOwnedAmount(page,handle,operation,grant,impactExpiresAt) {
  const hold=owned.get(handle);
  if(!hold || hold.page!==page || !['commit','cancel'].includes(operation) || operation==='commit' && hold.scope.mode!=='commit')return false;
  const s=await surface(page,hold.args,{...hold.scope,op:operation,grant,impactExpiresAt});
  if(!s.ok)return false;
  owned.delete(handle);
  if(operation==='cancel') {
    try {await waitFor(async()=>{
      const after=await surface(page,hold.args,{...hold.scope,op:'read'});
      return after.ok;
    },'本次草稿退出');}catch{return false;}
  }
  return true;
}
