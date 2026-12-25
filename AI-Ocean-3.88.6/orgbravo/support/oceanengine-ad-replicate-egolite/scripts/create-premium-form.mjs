// Evaluated on the controlled platform page. Selectors are fixed here. The opaque token
// links the exact menu, form and button nodes across separate browser calls.
export function premiumFormUI({op,accountId,projectId,intentId,params,token,grant,task,stage,prior}) {
  let clickStarted=false;
  try {
  const ok=(v,msg)=>{if(!v)throw Error(msg);return v;};
  const visible=el=>!!el && !el.closest('[hidden],[aria-hidden="true"]') && el.getClientRects().length>0 && getComputedStyle(el).visibility!=='hidden';
  const nodes=(root,sel)=>root?[...root.querySelectorAll(sel)].filter(visible):[];
  const only=(xs,msg)=>ok(xs.length===1 && xs[0],msg);
  const text=el=>(el?.innerText??el?.textContent??'').trim();
  const clean=s=>s.normalize('NFKC').replace(/\s+/gu,'').replace(/[:*]$/u,'');
  const disabled=el=>!!(el?.disabled||el?.closest('[disabled],[aria-disabled="true"],.ovui-radio-item--disabled,.ovui-checkbox--disabled,.ovui-button--disabled'));
  const exact=(root,sel,s)=>nodes(root,sel).filter(x=>clean(text(x))===clean(s));
  const leaves=(root,s)=>nodes(root,'*').filter(el=>clean(text(el))===clean(s) && ![...el.children].some(x=>visible(x)&&clean(text(x))===clean(s)));
  const money=value=>{
    const m=/^(?:[¥￥]\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?\s*(?:元(?:\/天|\/日)?|\/天)?$/u.exec(value.trim());
    if(!m)return null;const n=Number(m[1].replaceAll(',','')+(m[2]??'').padEnd(2,'0'));return Number.isSafeInteger(n)?n:null;
  };
  const rate=v=>/^\d+(?:\.\d+)?$/u.test(v)?v.replace(/^0+(?=\d)/u,'').replace(/(\.\d*?)0+$/u,'$1').replace(/\.$/u,''):null;
  const identical=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const url=new URL(location.href),isList=/^\/ad\/web\/std\/manage\/?$/u.test(url.pathname);
  const route=/^\/ad\/web\/std\/manage\/std-drawer\/[^/]+\/(\d+)(?:\/[^/]+)*\/?$/u.exec(url.pathname);
  ok(url.origin==='https://ad.oceanengine.com' && !url.hash && !url.username && !url.password && (isList || route?.[1]===projectId) &&
    url.searchParams.getAll('aadvid').join(',')===accountId && [...url.searchParams.keys()].every(k=>['aadvid','filter'].includes(k)) &&
    url.searchParams.getAll('filter').length<=1,'平台地址、户号或项目不符');
  const account=only(nodes(document,'.navigator-ocean-navigator-user-account-info-description-default'),'顶栏户号缺失或不唯一');
  ok(/^ID\s*[:：]\s*(\d+)$/iu.exec(text(account))?.[1]===accountId,'平台顶栏户号不符');
  const symbol=Symbol.for('AI-Ocean.ownedPremiumForm.v1'),state=window[symbol],forms=nodes(document,'.oriented-control');
  const overlay='.ovui-modal,[role="dialog"],[role="alertdialog"],[aria-modal="true"],.ovui-drawer';
  const other=(allowed=[])=>nodes(document,overlay).some(el=>!allowed.some(a=>el===a || el.contains(a)));
  const scripted=(holder,fn)=>{holder.ownTurn=true;try{return fn();}finally{holder.ownTurn=false;}};
  const warning=form=>{
    const sel='.ovui-form-item__message,.ovui-form-item__error,[role=alert],.ovui-message,[class*="error-message"]';
    const messages=nodes(form,sel).filter(el=>!nodes(el,sel).length).map(text)
      .filter(s=>/(?:填写的)?(?:调控信息|控价信息)[^\n]{0,100}(?:调控任务|已有任务)[^\n]{0,100}重复/u.test(s));
    if(!messages.length)return null;
    const id=messages.length===1 && /(?:调控任务|已有任务)\s*[[【(（]\s*(\d{1,64})\s*[\]】)）][^\n]{0,30}重复/u.exec(messages[0])?.[1];
    return {duplicateDetected:true,...(id && {duplicateId:id})};
  };
  // The first visible form and its controls must come from the original open operation.
  // A matching title, value or ID after an intervening replacement cannot establish ownership.
  const watch=holder=>{
    const events=new AbortController();
    const bind=(key,xs)=>{
      if(xs.length>1 || xs.length && holder[key] && holder[key]!==xs[0])holder.lost=true;
      else if(xs.length)holder[key]=xs[0];
    };
    const inspect=records=>{
      if(holder.firstForm && !holder.cancelRequested && !holder.submitted && !visible(holder.firstForm))holder.lost=true;
      for(const record of records??[])for(const removed of record.removedNodes){
        if(removed.nodeType!==1)continue;
        const removedForm=removed.matches('.oriented-control') || removed.querySelector('.oriented-control');
        if(!holder.cancelRequested && !holder.submitted && (removedForm ||
          [holder.firstForm,holder.firstConfirm,holder.firstCancel,holder.firstName].some(n=>n && removed.contains(n))))holder.lost=true;
        if(holder.firstDiscard && removed.contains(holder.firstDiscard) && !holder.discarded)holder.lost=true;
      }
      const fs=nodes(document,'.oriented-control');
      bind('firstForm',fs);
      if(fs.length===1 && fs[0]===holder.firstForm){
        bind('firstConfirm',exact(fs[0],'button,[role=button]','确定'));
        bind('firstCancel',exact(fs[0],'button,[role=button]','取消'));
        bind('firstName',nodes(fs[0],'textarea'));
        if(holder.submitted && !holder.cancelRequested && !holder.touched && !holder.lost && holder.signature()===holder.sealed){
          const w=warning(fs[0]);
          if(w){
            if(holder.warning?.duplicateId && w.duplicateId && holder.warning.duplicateId!==w.duplicateId)holder.lost=true;
            else if(!holder.warning || w.duplicateId)holder.warning=w;
          }
        }
      }
      if(holder.cancelRequested){
        const ms=nodes(document,'.ovui-modal,[role=alertdialog]').filter(el=>!el.contains(holder.firstForm) &&
          /关闭后未保存的设置将不会保留|放弃未保存的设置|确定要放弃(?:本次)?(?:修改|设置)/u.test(text(el)));
        bind('firstDiscard',ms);
        if(ms.length===1)bind('firstDiscardButton',exact(ms[0],'button,[role=button]','确认关闭'));
      }
    };
    const observer=new MutationObserver(inspect);
    observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden','aria-hidden','style','class']});
    // A second operator may open an identically named editor from outside the form,
    // including while the first asynchronous render or discard confirmation is pending.
    const takeover=e=>{if(e.isTrusted && !holder.ownTurn)holder.touched=true;};
    for(const e of ['pointerdown','mousedown','keydown','beforeinput','input','change','click','paste','drop'])
      document.addEventListener(e,takeover,{capture:true,signal:events.signal});
    holder.sync=()=>inspect(observer.takeRecords());
    holder.dispose=()=>{observer.disconnect();events.abort();};
  };
  const parentRow=()=>{
    const root=only(nodes(document,'.common-table-root:has(input[placeholder="输入项目ID或名称后回车搜索"])'),'项目列表不唯一');
    return only(nodes(root,'tr .oc-promotion-product-adinfo-id-wrap').filter(el=>/^ID\s*[:：]\s*(\d+)$/iu.exec(text(el))?.[1]===projectId),'父项目行不唯一').closest('tr');
  };
  const parentPrice=()=>{
    const row=parentRow();
    ok(!/次日生效|明日生效|待生效|共享预算|不限预算/u.test(text(row)),'父项目存在未生效或非固定预算');
    const field=labels=>{
      const a=only(nodes(row,'.setting-item').filter(e=>labels.includes(clean(text(e.children[0])))),'父项目金额字段不唯一');
      const f=money(text(a.children[1]));return ok(f,'父项目金额或单位无法核实');
    };
    return {parentBidFen:field(['出价']),parentBudgetFen:field(['预算','日预算'])};
  };
  const subject=()=>state && state.intentId===intentId && state.accountId===accountId && state.projectId===projectId &&
    (!token || token===state.token) && state.url===url.href;
  const owned=()=>subject() && !state.touched && !state.lost;
  state?.sync?.();
  if(op==='readScope') {
    ok(!forms.length && !nodes(document,'.edit-budget,.edit-bid,[data-dirty="true"],[data-unsaved="true"],[contenteditable="true"],textarea:not([readonly]),tr td input:not([readonly]):is([type=text],[type=number],:not([type]))').length &&
      !other(route?nodes(document,'.ovui-drawer'):[]),'现场有编辑或其他弹层，不能刷新或占用');
    return {isList};
  }
  if(op==='duplicate') {
    // Remember only a platform validation on this submitted form. A later takeover
    // can prevent dismissal but cannot erase a warning that was already attributable.
    if(subject() && state.warning){
      const canDismiss=owned() && forms.length===1 && state.form===forms[0] && state.signature()===state.sealed &&
        !!state.warning.duplicateId && warning(forms[0])?.duplicateId===state.warning.duplicateId;
      return {...state.warning,formPresent:forms.length>0,canDismiss,...(canDismiss && {token:state.token})};
    }
    if(!forms.length)return null;
    ok(owned() && state.form===forms[0] && forms.length===1 && state.submitted && state.signature()===state.sealed &&
      state.firstConfirm===state.confirm && state.firstCancel===state.cancel && state.confirm.isConnected && state.cancel.isConnected,'现场存在不可归属的编辑，请人工核对');
    return {token:state.token};
  }
  if(op==='prices')return parentPrice();
  if(op==='row' || op==='menu' || op==='open') {
    ok(isList && !forms.length && !other() && !nodes(document,'[data-dirty="true"],[data-unsaved="true"],.edit-budget,.edit-bid').length,'创建入口有其他表单或编辑');
    const row=parentRow(),mark=(el,target)=>{el.setAttribute('data-oe-premium-hover',target);};
    if(op==='row'){
      ok(!state?.form?.isConnected || !visible(state.form),'本页仍有其他任务草稿');
      state?.dispose?.();
      const oldMenus=exact(document,'button,[role=menuitem],a,li','新建任务');
      window[symbol]={accountId,projectId,intentId,token,url:url.href,row,oldMenus,mode:'create'};
      mark(row,token);return true;
    }
    ok(owned() && state.row===row,'项目行在定位时已变化');
    let found=exact(row,'button[data-auto-id="OCDropdownButton"]','定向溢价');
    if(!found.length) {
      const next=row.nextElementSibling;
      ok(next?.matches('tr') && !nodes(next,'.oc-promotion-product-adinfo-id-wrap').length,'项目操作行缺少归属');
      const edit=only(exact(next,'a[href]','编辑'),'相邻操作行缺少唯一编辑链接'),link=new URL(edit.href);
      const pathId=/\/(?:edit|update)\/(\d+)\/?$/u.exec(link.pathname)?.[1],queryId=link.searchParams.get('project_id');
      ok(link.origin===url.origin && (!queryId || queryId===projectId) && (!pathId || pathId===projectId) && (pathId||queryId)===projectId &&
        (!link.searchParams.has('aadvid') || link.searchParams.getAll('aadvid').join(',')===accountId),'相邻操作行不属于本项目');
      found=exact(next,'button[data-auto-id="OCDropdownButton"]','定向溢价');
    }
    const button=only(found,'项目定向溢价菜单不唯一');ok(!disabled(button),'项目定向溢价菜单不可用');
    if(op==='menu'){state.button=button;mark(button,token+'-menu');return true;}
    ok(button===state.button,'菜单按钮已变化');
    const label='新建任务',direct=[button.parentElement,...['aria-controls','aria-describedby'].flatMap(key=>(button.getAttribute(key)||'').split(/\s+/u).filter(Boolean).map(id=>document.getElementById(id)))].filter(Boolean);
    const choices=leaves(document,label).map(el=>el.closest('button,[role=menuitem],a,li,.ovui-dropdown-menu__item')??el);
    const entry=only([...new Set(choices)],'新建任务入口不唯一');
    const portal=entry.closest('[role=menu],.ovui-dropdown-menu,.ovui-popover');
    ok(direct.some(el=>el.contains(entry)) || (portal && !state.oldMenus.some(el=>el===entry || el.contains(entry)) &&
      button.matches(':hover') && leaves(portal,'查看数据').length===1),'未核实悬停菜单归属');
    ok(!state.opened && !disabled(entry),'创建表单已打开或入口不可用');
    state.opened=true;watch(state);scripted(state,()=>entry.click());state.sync();return true;
  }
  const drawer=route?nodes(document,'.ovui-drawer')[0]:null;
  if(op==='edit') {
    ok(route && drawer && !forms.length && !other([drawer]) && !nodes(document,'[data-dirty="true"],[data-unsaved="true"]').length,'无法独立读取任务编辑详情');
    const pid=only(nodes(drawer,'.tag-text-info__text').filter(el=>/^项目\s*ID\s*[:：]/iu.test(text(el))),'抽屉项目不唯一');
    ok(/^项目\s*ID\s*[:：]\s*(\d+)$/iu.exec(text(pid))?.[1]===projectId &&
      nodes(drawer,'.ovui-tabs__tab--active [data-e2e="project_detail_tab_control"],[aria-selected=true] [data-e2e="project_detail_tab_control"]').length===1 &&
      exact(drawer,'.ovui-radio-item--checked','定向溢价').length===1,'任务表的父项目或类型不符');
    const root=only(nodes(drawer,'.adjustTask'),'缺少唯一任务表'),splitHead=nodes(root,'.ovui-table__head-wrapper thead tr');
    const head=only((splitHead.length?splitHead:nodes(root,'thead tr')).filter(h=>[...h.cells].some(c=>clean(text(c))==='任务状态')),'无法唯一定位任务表头');
    const titles=[...head.cells].map(c=>clean(text(c))),idx=pat=>titles.filter(s=>pat.test(s)).length===1?titles.findIndex(s=>pat.test(s)):-1;
    const nameIx=idx(/^任务名称(?:[和与及、/(]?ID\)?)?$/iu),idIx=idx(/^(?:任务)?ID$/iu);
    const bodies=nodes(root,'.ovui-table__body-wrapper table > tbody'),body=only(bodies.length?bodies:[...(head.closest('table')?.tBodies??[])],'无法唯一定位任务表体');
    ok(nameIx>=0 && !titles.some(s=>/调控素材|调控时长/u.test(s)),'任务表列类型已变化');
    const rows=[...body.rows].filter(visible).filter(r=>{
      const offset=r.cells.length-titles.length,cell=i=>offset>=0 && i>=0?r.cells[offset+i]:null,field=cell(nameIx);
      const name=text(field),separate=/^(?:(?:任务\s*)?ID\s*[:：]\s*)?(\d+)$/iu.exec(text(cell(idIx)))?.[1];
      const labelled=/^(?:任务\s*)?ID\s*[:：]\s*(\d+)$/iu;
      const labels=nodes(field,'*').filter(n=>labelled.test(text(n)) && ![...n.children].some(c=>labelled.test(text(c)))).map(text);
      if(!labels.length)labels.push(...name.split('\n').map(v=>v.trim()).filter(v=>labelled.test(v)));
      if(labels.length)return labels.length===1 && labelled.exec(labels[0])[1]===task.id && (idIx<0 || separate===task.id) && name.replace(labels[0],'').trim()===task.name;
      if(idIx>=0)return separate===task.id && name===task.name;
      const pair=/^(.*?)\n\s*(\d+)\s*$/su.exec(name);return /ID/iu.test(titles[nameIx]) && pair?.[2]===task.id && pair[1].trim()===task.name;
    });
    const row=only(rows,'未能按完整任务 ID 和名称唯一定位');
    const button=only(exact(row,'.oc-promotion-operation-action-item','编辑'),'请人工核实任务详情入口');
    ok(!disabled(button),'任务详情不可读');
    state?.dispose?.();
    const holder=window[symbol]={token,intentId,accountId,projectId,url:url.href,mode:'edit',taskId:task.id,opened:true};
    watch(holder);scripted(holder,()=>button.click());holder.sync();return true;
  }
  if(op==='closed'){
    ok(owned() && state.cancelRequested && !forms.length && !other(drawer?[drawer]:[]),'未能确认原表单已安全退出');state.dispose();return true;
  }
  if(op==='discard') {
    ok(owned() && state.cancelRequested,'无本次草稿取消记录');
    const dialogs=nodes(document,'.ovui-modal,[role=alertdialog]').filter(el=>!el.contains(state.firstForm)),modal=only(dialogs,'放弃草稿提示不唯一');
    ok(/关闭后未保存的设置将不会保留|放弃未保存的设置|确定要放弃(?:本次)?(?:修改|设置)/u.test(text(modal)) &&
      !other([modal,state.form,...(drawer?[drawer]:[])]),'放弃草稿提示内容未核实');
    const button=only(exact(modal,'button,[role=button]','确认关闭'),'缺少放弃草稿的专用确认');ok(!disabled(button),'不能关闭草稿');
    ok(modal===state.firstDiscard && button===state.firstDiscardButton && !state.discarded,'放弃草稿提示已被替换');
    state.discarded=true;scripted(state,()=>button.click());return true;
  }
  const root=only(forms,'定向任务表单不唯一');
  ok(owned() && state.opened && state.firstForm===root && (!state.form || state.form===root) && !other([root,...(drawer?[drawer]:[])]),'表单归属已变化');
  const expectedTitle=state.mode==='create'?'新建定向溢价调控任务':'编辑定向溢价调控任务';
  ok(leaves(root,expectedTitle).length===1 || state.mode==='edit' && leaves(root,'编辑定向溢价任务').length===1,'任务表单模式或标题未核实');
  const ids=[...text(root).matchAll(/项目\s*ID\s*[:：]?\s*(\d{1,64})(?!\d)/giu)].map(m=>m[1]);
  ok(ids.length===1 && ids[0]===projectId,'表单父项目 ID 不符');
  const controls=(el,s)=>nodes(el,s).length>0;
  const area=(host,label,needed)=>{
    const byAria=nodes(host,'[aria-label]').filter(e=>e.getAttribute('aria-label')===label && controls(e,needed));
    if(byAria.length)return only(byAria,'字段分组不唯一：'+label);
    const headers=leaves(host,label).filter(e=>!e.closest('label,.ovui-radio-item,.ovui-checkbox'));
    const header=only(headers,'字段标题不唯一：'+label);
    for(let p=header.parentElement;p && p!==host;p=p.parentElement) if(controls(p,needed))return p;
    throw Error('无法限定字段区域：'+label);
  };
  const nameArea=area(root,'任务名称','textarea'),name=only(nodes(nameArea,'textarea'),'名称输入框不唯一');
  const bid=area(root,'调控出价','.table-row,tr'),budget=area(root,'调控日预算','.ovui-radio-item,input[type=radio]'),audience=area(root,'调控定向','input[type=checkbox]');
  const priceRow=only(nodes(bid,'.table-row,tr').filter(r=>nodes(r,'input:not([type=radio])').length && /^出价(?:\(元\))?$/u.test(clean(text(r.children[0])))),'调控出价设置行不唯一');
  let header=only(leaves(bid,'当前项目设置'),'出价列标题不唯一').parentElement;
  const names=['当前项目设置','调控修改规则','调控任务设置'];
  while(header && bid.contains(header) && !names.every(n=>[...header.children].filter(c=>clean(text(c))===n).length===1))header=header.parentElement;
  ok(header && bid.contains(header),'不能独立识别基价、调控规则与任务出价列');
  const titles=[...header.children].map(c=>clean(text(c))),cols=[...priceRow.children],offset=cols.length-titles.length;
  ok(offset===0 || offset===1,'出价表头与数据列不符');
  const [baseCell,ruleCell,taskCell]=names.map(n=>cols[offset+titles.indexOf(n)]);
  const unitInTitle=clean(text(cols[0]))==='出价(元)';
  const choices=(el,labels)=>nodes(el,'.ovui-radio-item,label:has(input[type=radio])').filter(c=>labels.includes(text(c)) &&
    !c.parentElement.closest('.ovui-radio-item,label:has(input[type=radio])'));
  const selected=(el,labels)=>only(choices(el,labels).filter(c=>c.classList.contains('ovui-radio-item--checked') || c.querySelector('input[type=radio]')?.checked),'当前单选设置未核实');
  const bidNames=['按百分比','按绝对值'],budgetNames=['不限','设置预算'];
  const radio=(el,labels,want)=>{if(text(selected(el,labels))===want)return false;
    const c=only(choices(el,labels).filter(x=>text(x)===want),'目标单选不唯一');ok(!disabled(c),'目标单选已禁用');scripted(state,()=>c.click());return true;};
  const checkboxes=(el)=>nodes(el,'label,.ovui-checkbox-item,.ovui-checkbox,.ovui-radio-item').filter(c=>
    !!c.querySelector('input[type=checkbox],input[type=radio]') && !nodes(c,'label,.ovui-checkbox-item,.ovui-checkbox,.ovui-radio-item').some(n=>n.querySelector('input')));
  const entry=(el,k)=>only(checkboxes(el).filter(c=>text(c)===k),'无法唯一核实选项：'+k);
  const inputOf=c=>only([...c.querySelectorAll('input[type=checkbox],input[type=radio]')],'选项状态不唯一');
  const toggle=(c,want)=>{const i=inputOf(c);if(i.checked===want)return false;ok(!i.disabled && !disabled(c),'选项不可修改');scripted(state,()=>c.click());return true;};
  const dimensions=[['regions','地域'],['genders','性别'],['ages','年龄']];
  const valueFor=(el,part,readOnly)=>{
    if(part==='regions') {
      const heading=label=>{
        const matches=n=>new RegExp('^'+label+'(?:\\(?\\d+\\)?)?$','u').test(clean(text(n)));
        const hs=nodes(el,'*').filter(n=>matches(n) && ![...n.children].some(c=>visible(c) && matches(c)));
        return only(hs.length?hs:nodes(el,'[aria-label]').filter(n=>n.getAttribute('aria-label')===label),'地域分栏标题不唯一：'+label);
      };
      const left=heading('项目已选地域'),right=heading('调控地域列表');
      const pane=(title,other,has)=>{
        for(let p=title;p && p!==el && !p.contains(other);p=p.parentElement)if(has(p))return p;
        throw Error('不能在独立分栏内核实地域控件');
      };
      const itemSelector='li,[role=listitem],.ovui-tag,.oc-tag,[role=treeitem],.ovui-tree-node__label';
      const emptyMessage=s=>/^(?:暂无(?:已选|调控)?地域|未选择地域|未添加地域|尚未选择|暂无数据|暂无已选项)$/u.test(s);
      const src=pane(left,right,p=>checkboxes(p).length>0),dest=pane(right,left,p=>nodes(p,itemSelector+',ul,ol,[role=list],[role=tree],.ovui-empty').length>0 ||
        nodes(p,'*').some(n=>emptyMessage(text(n))));
      ok(!src.contains(dest) && !dest.contains(src) && !nodes(dest,'input[type=checkbox],input[type=radio]').length &&
        !nodes(dest,'[aria-busy=true],.ovui-loading-mask,.ovui-skeleton').length,'地域左右栏未隔离或清单仍在加载');
      const entries=nodes(dest,itemSelector),picked=entries.filter(n=>!entries.some(c=>c!==n && n.contains(c)) && !emptyMessage(text(n)));
      const items=checkboxes(src),labels=items.map(text);
      const active=picked.map(n=>text(n).replace(/\s*[×✕]\s*$/u,'').trim()).sort();
      const checked=items.filter(c=>inputOf(c).checked).map(text).sort();
      ok(items.length && new Set(labels).size===labels.length && items.every(c=>!inputOf(c).indeterminate) &&
        active.every(v=>v && !/加载|请选择|清空|全选|暂无|\n/u.test(v)) && new Set(active).size===active.length &&
        identical(active,checked),'地域右栏已选清单与左栏实际勾选不符');
      return {items,active};
    }
    const group=area(el,part==='genders'?'性别':'年龄','input[type=checkbox],input[type=radio]');
    const items=checkboxes(group);ok(items.length>0 && items.every(x=>!['地域','性别','年龄'].includes(text(x))),'人群选项尚未展开或混入维度开关');
    return {items,active:items.filter(c=>inputOf(c).checked).map(text).sort()};
  };
  const prices=parentPrice();
  ok(prices.parentBidFen===params.parentBidFen && prices.parentBudgetFen===params.parentBudgetFen,'父项目基价或预算已变化');
  const read=()=>{
    const bidMode=text(selected(bid,bidNames))==='按百分比'?'percent':'absolute',budgetMode=text(selected(budget,budgetNames))==='不限'?'unlimited':'limited';
    const r={name:name.value,regions:[],genders:[],ages:[],bidMode,budgetMode,...prices};
    for(const [part,title] of dimensions) if(inputOf(entry(audience,title)).checked)r[part]=valueFor(root,part,true).active;
    const field=only(nodes(priceRow,'.oc-row-input-number input,input[type=number],input[type=text],input:not([type])').filter(i=>!['checkbox','radio'].includes(i.type)),'任务出价输入不唯一');
    const cent=el=>(unitInTitle || /元|[¥￥]/u.test(text(el)))?money(text(el)):null;
    ok(cent(baseCell)===prices.parentBidFen,'表单中的父项目基价或单位不符');
    let computed;
    if(bidMode==='percent'){
      ok(ruleCell.contains(field) && /%|％/u.test(text(ruleCell)) && !/元/u.test(text(ruleCell)),'调控规则列或增幅百分比单位不符');
      r.rate=rate(field.value);computed=cent(taskCell);
    } else {
      ok(taskCell.contains(field) && !/%|％/u.test(text(taskCell)) && (/元/u.test(text(taskCell)) || unitInTitle),'未核实调控任务设置列或固定出价单位');
      r.bidFen=money(field.value);computed=r.bidFen;
    }
    const bInput=budgetMode==='limited'?only(nodes(budget,'.ad-budget__input input'),'任务预算框不唯一'):null;
    if(bInput)r.budgetFen=money(bInput.value);
    const errors=nodes(root,'[role=alert],[aria-invalid=true],.ovui-form-item__message,.ovui-form-item__error,[class*="error-message"],[class*="error-msg"]')
      .map(el=>text(el)||'字段无效').filter(Boolean);
    if(nodes(root,'input,textarea').some(i=>i.validity?.valid===false))errors.push('字段未通过平台校验');
    return {params:r,taskBidFen:computed,field,bInput,errors};
  };
  const snap=()=>{const r=read();return {params:r.params,taskBidFen:r.taskBidFen,errors:r.errors};};
  const signature=()=>JSON.stringify(nodes(root,'input,textarea,select').map(el=>[el.type,el.value,el.checked??null]).concat(
    nodes(root,'.ovui-radio-item--checked,.ovui-tag,.oc-tag').map(el=>text(el))));
  const button=(k)=>only(exact(root,'button,[role=button]',k),'表单按钮不唯一：'+k);
  if(op==='attach') {
    ok(!state.form && !state.submitted && state.firstConfirm===button('确定') && state.firstCancel===button('取消') && state.firstName===name,'初次显示的表单或按钮已变化');
    state.form=root;state.confirm=state.firstConfirm;state.cancel=state.firstCancel;state.signature=signature;state.last=signature();
    if(state.mode==='edit')ok(task?.id===state.taskId && name.value===task.name,'编辑详情与唯一新任务名称不符');return true;
  }
  ok(state.form===root && state.confirm===button('确定') && state.cancel===button('取消') && state.firstName===name,'表单或确认节点已替换');
  if(op==='read' || op==='seal') {
    const view=snap();if(op==='seal'){ok(state.last===signature(),'试填结束后表单被人工修改');state.sealed=signature();}return view;
  }
  if(op==='cancel') {
    ok(signature()===(state.sealed??state.last) && !state.cancelRequested && !disabled(state.cancel),'表单已被修改或取消状态未知，保留现场');
    state.cancelRequested=true;scripted(state,()=>state.cancel.click());state.sync();return true;
  }
  if(op==='commit') {
    const snapNow=snap(),p=snapNow.params;
    const keys=Object.keys(params);
    ok(state.mode==='create' && !state.submitted && !state.cancelRequested && !disabled(state.confirm) && state.sealed===signature() &&
      keys.length===Object.keys(p).length && keys.every(k=>identical(p[k],params[k])) && prior===snapNow.taskBidFen && !snapNow.errors.length &&
      !nodes(root,'[aria-busy=true],.ovui-loading-mask,.ovui-skeleton').length,'当前表单、金额或校验已改变');
    const elapsed=performance.now()-grant?.pageClock?.start;
    ok(Number.isSafeInteger(grant?.expiresAt) && Date.now()<grant.expiresAt && Number.isSafeInteger(grant.validForMs) && grant.validForMs>0 &&
      performance.timeOrigin===grant.pageClock.origin && elapsed>=0 && elapsed<grant.validForMs,'提交许可已到期');
    state.submitted=true;clickStarted=true;scripted(state,()=>state.confirm.click());state.sync();return {clicked:true};
  }
  ok(op==='fill' && state.mode==='create' && !state.submitted && !state.sealed && !state.cancelRequested && state.last===signature(),'试填中表单发生变化，保留草稿');
  const inputValue=(el,v)=>{
    if(el.value===v)return false;ok(!el.readOnly && !disabled(el),'字段不可编辑');
    const descriptor=Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value');
    scripted(state,()=>{descriptor.set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));el.blur();});return true;
  };
  let changed=false,done=true;
  if(stage==='dimensions') {
    for(const [part,title] of dimensions)if(toggle(entry(audience,title),params[part].length>0)){changed=true;done=false;break;}
  } else if(dimensions.some(([part])=>part===stage)){
    const want=params[stage];if(want.length) {
      const {active,items}=valueFor(root,stage,false);
      if(!identical(active,want)){
        const label=active.find(v=>!want.includes(v))??want.find(v=>!active.includes(v));
        const target=only(items.filter(x=>text(x)===label),'目标人群控件不可唯一定位：'+label);
        changed=toggle(target,want.includes(label));ok(changed,'人群清单与勾选状态不一致');done=false;
      }
    }
  } else if(stage==='bidMode') changed=radio(bid,bidNames,params.bidMode==='percent'?'按百分比':'按绝对值');
  else if(stage==='budgetMode') changed=radio(budget,budgetNames,params.budgetMode==='limited'?'设置预算':'不限');
  else if(stage==='name') changed=inputValue(name,params.name);
  else if(stage==='price'||stage==='budget') {
    const r=read();const yuan=fen=>(BigInt(fen)/100n).toString()+'.'+(BigInt(fen)%100n).toString().padStart(2,'0');
    if(stage==='price')changed=inputValue(r.field,params.bidMode==='percent'?params.rate:yuan(params.bidFen));
    else if(params.budgetMode==='limited')changed=inputValue(r.bInput,yuan(params.budgetFen));
  } else throw Error('未知试填步骤');
  state.last=signature();return {changed,done};
  } catch(error){
    if(op==='commit' && !clickStarted)return {clicked:false,note:error.message};
    throw error;
  }
}
