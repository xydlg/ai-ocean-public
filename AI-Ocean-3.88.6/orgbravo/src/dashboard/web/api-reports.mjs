const refreshPeriod = 60_000;
const platformDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
});
const readTime = new Intl.DateTimeFormat('zh-CN', {
  month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
});
const dayMs = 86_400_000;
const utcDay = date => Date.parse(date+'T00:00:00Z');
const reports = {
  daily:{title:'账户日报',limit:366},
  ad:{title:'广告明细',object:'广告',limit:7},
  material:{title:'素材明细',object:'素材',limit:7},
  promotionMaterial:{title:'标准版单元素材',object:'素材',limit:7},
};
const companyNames={orgalpha:'企业甲',orgbravo:'企业乙'};

export function mountApiReports(page, {request, header='', company, section, money, count, es, editionLabels, context, draft}) {
  const scope=context?.company || company;
  if ((scope && !Object.hasOwn(companyNames,scope)) || (company && context?.company && company!==context.company)) {
    throw new Error('场次归属与报表工作区不一致');
  }
  const directories=scope?[scope]:Object.keys(companyNames);
  const owners=new Map();
  const conflicts=new Set();
  const scopedContext=Boolean(context && scope);
  const accountField=context
    ? '<label class="field report-account">场次投放户<input name="advertiserId" readonly></label>'
    : '<label class="field report-account">授权广告账户<select name="advertiserId" required disabled><option value="">正在读取账户…</option></select></label>';
  const metrics = [
    ['spendFen','消耗',money], ['impressions','展示数',count],
    ['clicks','点击数',count], ['conversions','平台转化数',count],
  ];
  const costLabel='平台每转化成本';
  const noCost='暂无';
  const hasCostInputs=row=>Number.isSafeInteger(row?.spendFen) && row.spendFen>=0 &&
    Number.isSafeInteger(row.conversions) && row.conversions>=0;
  function conversionCost(row) {
    if (!hasCostInputs(row) || row.conversions===0) return noCost;
    const conversions=BigInt(row.conversions);
    const fen=(BigInt(row.spendFen)+conversions/2n)/conversions;
    return '¥'+count(Number(fen/100n))+'.'+String(fen%100n).padStart(2,'0');
  }
  const metricHeaders=metrics.map(([,label])=>`<th class="num">${label}</th>`).join('')+
    `<th class="num" title="同一报表范围的消耗 ÷ 平台转化数（convert_cnt）">${costLabel}</th>`;
  const metricCells=row=>metrics.map(([key,,format])=>`<td class="num">${format(row[key])}</td>`).join('')+
    `<td class="num">${conversionCost(row)}</td>`;
  page.innerHTML=header+
    '<div class="stack">'+section('查询条件','按授权账户和北京时间自然日，分别读取智擎版与标准版。',`
      <form id="report-query" class="form">
        <div class="report-filters">
          <label class="field">报表类型<select name="level"><option value="daily">账户日报</option><option value="ad">广告明细</option><option value="material">素材明细</option><option value="promotionMaterial">标准版单元素材</option></select></label>
          ${accountField}
          <label class="field" hidden>标准版单元 ID<input name="promotionId" inputmode="numeric" maxlength="20" pattern="[1-9][0-9]{0,19}" disabled></label>
          <label class="field">开始日期<input type="date" name="startDate" required></label>
          <label class="field">结束日期<input type="date" name="endDate" required></label>
        </div>
        <p class="meta" data-report-limit>账户日报单次最多查询 366 天。</p>
        <div class="report-tools"><div class="tools">
          <button type="submit" class="btn primary" disabled>查询报表</button>
          <button type="button" class="btn" name="today">今天</button>
          ${scopedContext?'':'<button type="button" class="btn text" name="reloadAccounts">刷新账户列表</button>'}
        </div><label class="check"><input type="checkbox" name="auto" disabled>每 60 秒自动刷新</label></div>
        <p class="meta" data-account-status role="status" hidden></p>
        <p class="meta" data-report-status role="status">${context?'正在准备场次报表…':'正在读取授权广告账户…'}</p>
      </form>`)+
    '<div data-report-result class="stack"></div></div>';
  const form=page.querySelector('#report-query');
  const {level, advertiserId, promotionId, startDate, endDate, today, reloadAccounts, auto}=form.elements;
  const submit=form.querySelector('button[type="submit"]');
  const status=form.querySelector('[data-report-status]');
  const directoryNote=form.querySelector('[data-account-status]');
  const output=page.querySelector('[data-report-result]');
  const limitText=form.querySelector('[data-report-limit]');
  let directory=null, reportRequest=null, timer, failuresInARow=0, nextRefresh=0, retryAt=0;
  const pages={standard:1,marketing:1};
  let initialQuery=Boolean(context);
  let accountsLoaded=false, followsToday=true, closed=false;
  const reportCompany=()=>scopedContext?scope:owners.get(context?.advertiserId ?? advertiserId.value);
  const usable=()=>!closed && !document.hidden && form.isConnected;
  const say=(message,error=false)=>{
    status.textContent=message;
    status.classList.toggle('report-error',error);
  };
  function setToday() {
    startDate.value=endDate.value=platformDate.format(Date.now());
    followsToday=true;
  }
  function controls() {
    output.setAttribute('aria-busy',String(Boolean(reportRequest)));
    for (const pager of output.querySelectorAll('[data-page-controls]')) pager.disabled=!!reportRequest;
    submit.disabled=!reportCompany() || !!reportRequest || !!directory;
    auto.disabled=!reportCompany() || !!directory;
    if (reloadAccounts) reloadAccounts.disabled=!!directory;
  }
  function stopReport() {
    clearTimeout(timer);
    reportRequest?.abort();
    reportRequest=null;
    controls();
  }
  function scheduleRefresh() {
    clearTimeout(timer);
    if (!auto.checked || !usable()) return;
    const wait=Math.max(0,Math.max(nextRefresh,retryAt)-Date.now());
    timer=setTimeout(()=>void query(),Math.min(wait,2_147_483_647));
  }
  function resetQuery() {
    stopReport();
    auto.checked=false;
    failuresInARow=0;
    nextRefresh=0;
    output.replaceChildren();
    pages.standard=pages.marketing=1;
    const type=reports[level.value];
    promotionId.disabled=level.value!=='promotionMaterial';
    promotionId.required=!promotionId.disabled;
    promotionId.closest('label').hidden=promotionId.disabled;
    const details=level.value!=='daily';
    limitText.textContent=details?type.title+'单次最多查询 7 天，每页 20 条。':'账户日报单次最多查询 366 天。';
    endDate.setCustomValidity('');
    say(advertiserId.value?'可查询所选账户的'+type.title+'。':'请选择授权广告账户。');
  }
  async function loadAccounts() {
    if (!usable() || directory) return;
    const previous=accountsLoaded?advertiserId.value:draft?.advertiserId;
    const previousOwner=accountsLoaded?owners.get(previous):draft?.company;
    owners.clear();
    resetQuery();
    const controller=new AbortController();
    directory=controller;
    advertiserId.disabled=true;
    controls();
    say('正在读取授权广告账户…');
    try {
      const results=await Promise.allSettled(directories.map(async key=>{
        const data=await request('/api/reports/'+key+'/accounts',undefined,controller.signal,key);
        if (!Array.isArray(data?.advertisers) || !data.advertisers.every(item=>typeof item?.advertiserId==='string' && /^\d{1,64}$/u.test(item.advertiserId))) {
          throw new Error('授权账户目录格式无效');
        }
        return data.advertisers;
      }));
      if (!usable() || controller.signal.aborted) return;
      const options=new Map(),issues=[];
      // Only a complete directory refresh can resolve a previously observed conflict.
      if (results.every(result=>result.status==='fulfilled')) conflicts.clear();
      for (const [i,result] of results.entries()) {
        const key=directories[i];
        if (result.status==='rejected') {
          issues.push(companyNames[key]+'账户目录读取失败。'+(result.reason?.message || '请重试。'));
          continue;
        }
        for (const item of result.value) {
          const id=item.advertiserId;
          if (owners.has(id) && owners.get(id)!==key) conflicts.add(id);
          if (conflicts.has(id)) {
            owners.delete(id);
            const conflict=new Option(id+' · 账户归属冲突',id);
            conflict.disabled=true;
            options.set(id,conflict);
          } else {
            owners.set(id,key);
            const label=[scope?null:companyNames[key],item.name,id].filter(Boolean).join(' · ');
            const option=new Option(label,id);
            option.dataset.company=key;
            options.set(id,option);
          }
        }
      }
      directoryNote.hidden=!issues.length;
      directoryNote.textContent=issues.join(' ');
      directoryNote.classList.toggle('report-error',Boolean(issues.length));
      if (!context) {
        advertiserId.replaceChildren(new Option(options.size?'请选择广告账户':'没有可查询的授权账户',''),...options.values());
        const verified=previous && owners.get(previous)===previousOwner && owners.has(previous);
        if (!verified) promotionId.value='';
        advertiserId.value=verified?previous:!previous && owners.size===1?owners.keys().next().value:'';
        advertiserId.disabled=!options.size;
      } else {
        advertiserId.disabled=false;
      }
      accountsLoaded=true;
      say(context && !reportCompany()?'无法核实场次投放户的唯一归属。':owners.size?'已读取 '+count(owners.size)+' 个可查询的授权账户。':'没有可查询的授权账户。');
    } finally {
      if (directory===controller) {
        directory=null;
        controls();
        if (initialQuery && reportCompany()) void query();
      }
    }
  }
  function renderDaily(report, readAt) {
    const {startDate:from,endDate:to,days,totals}=report;
    const rows=new Map(days.map(row=>[row.date,row]));
    const first=utcDay(from), last=utcDay(to);
    const length=(last-first)/dayMs+1;
    let complete=days.length===length;
    let details='<div class="empty"><strong>平台未返回所选日期的数据</strong></div>';
    if (days.length) {
      let body='';
      for (let stamp=last;stamp>=first;stamp-=dayMs) {
        const date=new Date(stamp).toISOString().slice(0,10), row=rows.get(date);
        complete &&= hasCostInputs(row);
        const values=row?metricCells(row):`<td colspan="${metrics.length}" class="muted">平台未返回</td><td class="num">${noCost}</td>`;
        body+=`<tr><td>${es(date)}</td>${values}</tr>`;
      }
      details=`<div class="table-wrap"><table aria-label="逐日账户指标"><thead><tr><th>平台日期</th>${metricHeaders}</tr></thead><tbody>${body}</tbody></table></div>`;
    }
    const periodMetrics=metrics.map(([key,label,format])=>[label,format(days.length?totals?.[key]:null)]);
    periodMetrics.push([costLabel,conversionCost(complete?totals:null)]);
    const summary='<dl class="overview-metrics">'+periodMetrics.map(([label,value])=>
      `<div class="overview-metric"><dt>${label}</dt><dd><strong>${value}</strong></dd></div>`).join('')+'</dl>';
    const scope=`户号 ${report.advertiserId} · ${from} 至 ${to} · 已返回 ${days.length} / ${length} 天 · 读取于 ${readAt}`;
    return section('区间合计',scope,summary)+section('逐日明细','平台转化数采用巨量引擎 convert_cnt 口径。',details);
  }
  function renderDetails(report, readAt) {
    const {rows,total,page:current,pageSize,dataTopic,idField,idLabel}=report;
    const project=report.level==='ad' && (/(?:^|_)project_id(?:_v\d+)?$/u.test(idField) || /项目\s*ID$/iu.test(idLabel || ''));
    const object=project?'投放项目':reports[report.level].object;
    const title=object+'明细';
    const pages=Math.max(1,Math.ceil(total/pageSize));
    const lastPage=Math.min(1000,pages);
    const promotionRows=report.level==='ad' && dataTopic==='BASIC_DATA' && ['cdp_promotion_id','promotion_id'].includes(idField);
    const body=rows.map(row=>{
      const inspect=promotionRows && /^[1-9]\d{0,19}$/u.test(row.id)
        ? `<button type="button" class="btn small" data-report-promotion="${es(row.id)}">查看单元素材</button>` : '';
      return `<tr><td class="report-object">${es(row.name || '名称未返回')}<span class="meta">${es(row.id)}</span>${inspect}</td>${metricCells(row)}</tr>`;
    }).join('');
    const table=rows.length?`<div class="table-wrap"><table aria-label="${title}"><thead><tr><th>名称 / ${es(idLabel || object+'ID')} <span class="meta">${es(idField)}</span></th>${metricHeaders}</tr></thead><tbody>${body}</tbody></table></div>`:
      '<div class="empty"><strong>'+(total?'此页暂无记录':'平台未返回所选日期的'+title)+'</strong></div>';
    const sort=report.sortField===idField?'按对象 ID 升序。':report.sortField==='stat_cost'?'按消耗降序。':'';
    const nav=total>pageSize || current>1?`<div class="report-pagination"><div class="meta"><p>第 ${current} 页 · 共 ${pages} 页${pages>lastPage?' · 可读取前 1000 页':''}</p>
      <p>${sort}翻页期间平台数据可能更新。</p></div><fieldset class="tools" data-page-controls aria-label="报表分页" disabled>
      <button type="button" class="btn small" data-report-page="${Math.min(current-1,lastPage)}" ${current<=1?'disabled':''}>上一页</button>
      <button type="button" class="btn small" data-report-page="${current+1}" ${current>=lastPage?'disabled':''}>下一页</button></fieldset></div>`:'';
    const scope=`报表主题 ${dataTopic} · 户号 ${report.advertiserId}${report.promotionId?' · 标准版单元 '+report.promotionId:''} · ${report.startDate} 至 ${report.endDate} · ${count(total)} 条记录 · 读取于 ${readAt}`;
    return section(title,scope,table+nav);
  }
  async function query(onlyEdition) {
    const key=reportCompany();
    if (!usable() || reportRequest || directory || !key) return;
    const base='/api/reports/'+key+'/';
    if (Date.now()<retryAt) {
      say('报表服务要求稍后再查，可于 '+readTime.format(retryAt)+' 重试。',true);
      scheduleRefresh();
      return;
    }
    initialQuery=false;
    clearTimeout(timer);
    if (followsToday) setToday();
    const span=(utcDay(endDate.value)-utcDay(startDate.value))/dayMs+1;
    const type=reports[level.value], details=level.value!=='daily';
    endDate.setCustomValidity(span<1?'结束日期须等于或晚于开始日期':span>type.limit?type.title+'最多查询 '+type.limit+' 天':'');
    if (!form.reportValidity()) {auto.checked=false;return;}
    const scopedMaterial=level.value==='promotionMaterial';
    const editions=scopedMaterial?['marketing']:onlyEdition?[onlyEdition]:Object.keys(pages);
    const controller=new AbortController();
    reportRequest=controller;
    controls();
    say('正在读取'+type.title+'…');
    let failures=0,permanentError=false;
    try {
      await Promise.all(editions.map(async edition=>{
        const params=new URLSearchParams({advertiserId:context?.advertiserId??advertiserId.value,
          startDate:startDate.value,endDate:endDate.value,edition});
        if (details) {params.set('level',scopedMaterial?'material':level.value);params.set('page',String(pages[edition]));}
        if (scopedMaterial) params.set('promotionId',promotionId.value);
        let panel=output.querySelector('[data-edition="'+edition+'"]');
        if (!panel) {
          panel=document.createElement('section');
          panel.dataset.edition=edition;
          panel.className='stack edition-report';
          panel.setAttribute('aria-label',editionLabels[edition]);
          panel.innerHTML='<h2>'+es(editionLabels[edition])+'</h2><p class="meta" data-edition-status></p><div class="stack" data-edition-result></div>';
          output.append(panel);
        }
        const result=panel.querySelector('[data-edition-result]'),note=panel.querySelector('[data-edition-status]');
        note.textContent='正在读取…';note.classList.remove('report-error');
        try {
          const report=await request(base+(details?'details':'daily')+'?'+params,undefined,controller.signal,key);
          if (!usable() || controller.signal.aborted) return;
          if (scopedMaterial && (report?.promotionId!==promotionId.value || report.idField!=='material_id' ||
              report.dataTopic!=='MATERIAL_DATA' || !['cdp_promotion_id','promotion_id'].includes(report.parentField) ||
              !Array.isArray(report.rows) || !report.rows.every(r=>r.promotionId===promotionId.value)))
            throw new Error('无法核实素材的单元归属，请核对报表服务版本。');
          const readAt=readTime.format(new Date());
          result.innerHTML=details?renderDetails(report,readAt):renderDaily(report,readAt);
          note.textContent='';
        } catch (error) {
          if (!usable() || controller.signal.aborted) return;
          if (error.status===403 || error.status===401 || error.fatalAuth) {
            // An authorization failure invalidates every edition, including responses still in flight.
            controller.abort();
            output.replaceChildren();
            auto.checked=false;
            say('报表授权不可用，已清除当前结果。'+error.message,true);
            return;
          }
          failures++;
          if (error.status>=400 && error.status<500 && ![408,429].includes(error.status)) permanentError=true;
          retryAt=Math.max(retryAt,error.retryAt || 0);
          note.textContent='读取失败。'+error.message+(result.childElementCount?' 当前显示上次成功结果。':'');
          note.classList.add('report-error');
        }
      }));
      if (!usable() || controller.signal.aborted) return;
      if (failures) {
        failuresInARow=Math.min(failuresInARow+1,4);
        nextRefresh=Date.now()+Math.min(5,2**(failuresInARow-1))*refreshPeriod;
        let message=type.title+'有 '+failures+' 个版本读取失败。';
        if (auto.checked && permanentError) {auto.checked=false;message+='请调整查询条件后重新查询。';}
        if (auto.checked) message+='将在 '+readTime.format(Math.max(retryAt,nextRefresh))+' 自动重试。';
        say(message,true);
      } else {
        failuresInARow=0;
        nextRefresh=Date.now()+refreshPeriod;
        say((onlyEdition?editionLabels[onlyEdition]+' · ':'')+type.title+(auto.checked?'已更新，自动刷新中。':'已更新。'));
      }
    } finally {
      if (reportRequest===controller) {
        reportRequest=null;
        controls();
        scheduleRefresh();
      }
    }
  }
  form.addEventListener('submit',event=>{event.preventDefault();event.stopPropagation();void query();});
  output.addEventListener('click',event=>{
    const parent=event.target.closest('button[data-report-promotion]');
    if (parent && parent.closest('[data-edition]')?.dataset.edition==='marketing') {
      level.value='promotionMaterial';
      promotionId.value=parent.dataset.reportPromotion;
      resetQuery();
      void query();
      return;
    }
    const button=event.target.closest('button[data-report-page]');
    if (!button || button.disabled) return;
    const edition=button.closest('[data-edition]')?.dataset.edition;
    if (reportRequest || !Object.hasOwn(pages,edition)) return;
    pages[edition]=Number(button.dataset.reportPage);
    void query(edition);
  });
  for (const eventName of ['input','change']) {
    form.addEventListener(eventName,event=>{
      if (![level,advertiserId,promotionId,startDate,endDate].includes(event.target)) return;
      if (event.target===advertiserId) promotionId.value='';
      if ([startDate,endDate].includes(event.target)) followsToday=false;
      resetQuery();
    });
  }
  today.addEventListener('click',()=>{setToday();resetQuery();void query();});
  reloadAccounts?.addEventListener('click',()=>void loadAccounts());
  auto.addEventListener('change',()=>{
    if (auto.checked) void query();
    else {stopReport();say('自动刷新已停止。');}
  });
  function pause() {
    const interrupted=Boolean(reportRequest);
    stopReport();
    if (directory) {directory.abort();directory=null;accountsLoaded=false;controls();}
    if (auto.checked) say('标签页隐藏期间暂停自动刷新。');
    else if (interrupted) say('报表读取已中断，可重新查询。');
  }
  function resume() {
    if (!usable()) return;
    if (!scopedContext && !accountsLoaded) void loadAccounts();
    else if (initialQuery) void query();
    else if (auto.checked) scheduleRefresh();
  }
  const visibility=()=>document.hidden?pause():resume();
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('pagehide',pause);
  window.addEventListener('pageshow',resume);
  setToday();
  if (draft && !context) {
    if (Object.hasOwn(reports,draft.level)) level.value=draft.level;
    if (level.value==='promotionMaterial') promotionId.value=draft.promotionId??'';
    if (draft.followsToday===false) {
      startDate.value=draft.startDate;
      endDate.value=draft.endDate;
      followsToday=false;
    }
  }
  if (context) {
    advertiserId.value=context.advertiserId;
    if (context.date) {
      startDate.value=endDate.value=context.date;
      followsToday=false;
    }
    if (Object.hasOwn(reports,context.level)) level.value=context.level;
    resetQuery();
  }
  resume();
  return ()=>{
    if (draft && !context) {
      Object.assign(draft,{level:level.value,promotionId:promotionId.value,startDate:startDate.value,endDate:endDate.value,followsToday});
      if (accountsLoaded && !directory) Object.assign(draft,{advertiserId:advertiserId.value,company:reportCompany()});
    }
    closed=true;
    clearTimeout(timer);
    directory?.abort();
    reportRequest?.abort();
    document.removeEventListener('visibilitychange',visibility);
    window.removeEventListener('pagehide',pause);
    window.removeEventListener('pageshow',resume);
  };
}
