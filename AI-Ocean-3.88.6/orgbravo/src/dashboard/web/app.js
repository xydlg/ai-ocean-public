import {mountApiReports} from './api-reports.mjs';
import * as liveWall from './live-wall.mjs';

const page = document.querySelector('#page');
const dialog = document.querySelector('#dialog');
const dialogBody = document.querySelector('#dialog-body');
const notice = document.querySelector('#notice');
const networkError = document.querySelector('#network-error');
const navTitles = { overview: '投放总览', 'new-delivery': '新建投放', 'live-plans': '直播投流台', projects: '项目与素材', activity: '判断与操作', history: '场次历史', settings: '连接与设置', 'api-reports': '报表查询' };
const companies = {orgbravo:'企业乙', orgalpha:'企业甲'};
const connectionRoutes = new Set(['/api/settings','/api/models','/api/connect','/api/disconnect']);
const pathCompany = () => /^\/company\/(orgbravo|orgalpha)\/?$/u.exec(location.pathname)?.[1] || '';
let company = pathCompany() || 'orgalpha';
const snapshots = new Map();
const pageRequests = new AbortController();
let routeReads = new AbortController();
let lastRoute = '';
const planDrafts = new Map();
let savedPlanList = null;
const reportDrafts = new Map();
const initialCursors = () => Object.fromEntries(Object.keys(companies).map(owner=>[owner,'']));
function objectUrl(owner,hash) {
  const url=new URL('/company/'+owner+'/',location.origin);
  const source=selectedSource();
  if (source) url.searchParams.set('source',source);
  url.hash=hash;
  return url;
}
function planHref(plan) {
  return objectUrl(plan.company,'live-plans/'+encodeURIComponent(plan.id)).href;
}
const deliveryTools={opening:'开场核验',insights:'整场判断',actions:'逐笔动作',templates:'模板与创建',business:'经营复盘',shutdown:'下播关停'};
const modeTitles = { auto: '托管', suggest: '监控', observe: '关闭' };
const sessionTitles = { running: '进行中', stopped: '已交回人工', closing: '正在关停', ending: '正在交接', closed: '已结束' };
const statusTitles = { off:'未启用', none:'未记录分析', prepared:'已准备', dispatched:'已派发', pending:'待分析', running:'处理中', done:'已分析', failed:'分析失败', skipped:'已跳过', queued:'排队中', verified:'回读已核实', unchanged:'原值已符合', uncertain:'待核实' };
const decisionTitles = { hold: '维持', wait: '等待数据', enable: '开启', pause: '暂停' };
let state = null;
let connectionSettings = null;
let currentId = '';
let screen = 'overview';
let livePlanId = '';
let liveView = null;
let overviewBatch = null;
let closeReports = null;
let closeContextReport = null;
let liveCursors = [initialCursors()];
let livePageIndex = 0;
let metric = 'spendFen';
let displayedEdition='both';
let viewedRound = null;
let modelDraft = null;
const effortDrafts = new Map();
let catalog = {key:'',status:'idle',models:[],efforts:{},error:''};
let renderedSettings = '';
let detailedRound = null;
let noticeTimer;
let version = 0;
let stamped = '';
let uiBusy = false;
let polling = false;
let chartObserver = null;
const expandedProjects = new Set();
const moneyFormat = new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const integerFormat = new Intl.NumberFormat('zh-CN');
const chartNumber = new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
const dateFormats = new Map();
const clockOptions = {hour:'2-digit',minute:'2-digit',hour12:false};
const dateStyles = {
  time:['zh-CN',clockOptions],
  full:['zh-CN',{month:'2-digit',day:'2-digit',...clockOptions}],
  day:['sv-SE',{year:'numeric',month:'2-digit',day:'2-digit'}],
};
const es = (value) => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const real = value => typeof value === 'number' && Number.isFinite(value);
const money = n => real(n) ? '¥' + moneyFormat.format(n/100) : '—';
const count = n => real(n) ? integerFormat.format(n) : '—';
const display = value => value === null || value === undefined || value === '' ? '—' : String(value);
const session = () => state?.session;
const rounds = () => state?.rounds || [];
const latestGood = () => rounds().find(r => !r.error && r.at);
const latestForDisplay = s => s?.browserEdition==='both'?rounds()[0]:latestGood();
const apiSession = s => s?.sampleSource==='api';
const editionLabels={both:'两版同读',standard:'智擎版',marketing:'标准版'};
const editionText=value=>editionLabels[value] || '未记录版本';
function editionSelect(name,selected) {
  const options=Object.entries(editionLabels).map(([key,label])=>{
    const title=name==='displayedEdition' && key==='both'?'全部已采版本':label;
    return '<option value="'+key+'"'+(key===selected?' selected':'')+'>'+title+'</option>';
  });
  return '<select name="'+name+'">'+options.join('')+'</select>';
}
function displayControl(s) {
  return apiSession(s) || s?.browserEdition==='both'?'<label class="inline-form">显示版本 '+editionSelect('displayedEdition',displayedEdition)+'</label>':'';
}
function shownVersions(round) {
  const groups=round?.editionReports ?? round?.browserEditions ?? {};
  return ['standard','marketing'].filter(edition=>groups[edition] && (displayedEdition==='both' || displayedEdition===edition))
    .map(edition=>[edition,groups[edition]]);
}
const readStatus={ok:'已采样',partial:'部分读取',empty:'平台未返回数据',error:'读取失败'};
const sourceText = s => s?.dualSource?'API 报表与浏览器自动化 · 两版同读':apiSession(s)?'巨量 API · '+editionText(s.reportEdition):
  '浏览器自动化 · '+(s?.browserEdition==='both'
    ? '标准版和智擎版'+(s.projectIds?.length?' · 已登记智擎项目':' · 双版只读') : '智擎通投');
const active = s => s?.status === 'running';
const canModify = (s, projectId) => !apiSession(s) && active(s) && !s.planAiMember && !s.blocked && (s.projectIds || []).includes(String(projectId));
const usableAI = () => Boolean(state?.connection?.connected && state.connection.sharing);
const canAnalyze = () => usableAI() && Boolean(state.settings?.model);
const currentAiMode = s => s.aiOff===true?'observe':s.mode==='observe'?'':s.mode;
const modeTitle = s => s.historical?'历史回看':modeTitles[currentAiMode(s)] || (s.mode==='observe'?'只读采样':s.mode);
const automaticProjects = s => s.automaticProjectIds ?? s.projectIds ?? [];
const hasOperationGrant = s => Boolean(automaticProjects(s).length && (s.allowEnable || s.allowPause));
function detail(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(detail).filter(Boolean).join('、');
  return String(value.message || value.reason || value.error || value.code || '查看记录以核对原因');
}
function dateText(ms,zone,style,fallback) {
  try {
    const key=style+'/'+(zone || '');
    if (!dateFormats.has(key)) {
      const [locale,options]=dateStyles[style];
      dateFormats.set(key,new Intl.DateTimeFormat(locale,{...options,timeZone:zone || undefined}));
    }
    return dateFormats.get(key).format(ms);
  } catch {return fallback;}
}
function time(ms, full = false, zone = session()?.timeZone) {
  return real(ms) && ms>0 ? dateText(ms,zone,full?'full':'time','—') : '—';
}
function statDay(ms, zone = session()?.timeZone) {
  return real(ms) ? dateText(ms,zone,'day','') : '';
}
function pill(value, tone = '') { return `<span class="badge ${tone}">${es(value)}</span>`; }
function sessionPill(s) { if (s?.historical) return pill(s.ledgerActive?'旧账本未结束':'历史场次'); return s ? pill(apiSession(s) && s.status==='stopped'?'已结束监控':sessionTitles[s.status] || s.status, s.status === 'running' ? 'green' : s.status === 'closing' ? 'amber' : '') : ''; }
function statusPill(key) { return pill(statusTitles[key] || key || '—', ['verified','done','unchanged'].includes(key) ? 'green' : ['failed','uncertain'].includes(key) ? 'red' : ['queued','running','pending'].includes(key) ? 'amber' : ''); }
function empty(title, description = '', button = '') {
  return `<div class="empty"><strong>${es(title)}</strong>${description ? `<p>${es(description)}</p>` : ''}${button}</div>`;
}
function button(label, action, extra = '', type = '', disabled = false) {
  return `<button type="button" class="btn ${type}" data-ui="${action}" ${extra} ${disabled?'disabled':''}>${es(label)}</button>`;
}
function heading(title, sub, actions = '') {
  return `<div class="heading"><div><h1>${es(title)}</h1><p>${es(sub)}</p></div><div class="tools">${actions}</div></div>`;
}
function section(title, subtitle, content, tools = '') {
  return `<section class="card panel"><div class="section-head"><div><h2>${es(title)}</h2>${subtitle?`<p class="meta">${es(subtitle)}</p>`:''}</div>${tools}</div>${content}</section>`;
}
function fields(entries) {
  return `<dl class="scope">${entries.map(([label,val])=>`<dt>${es(label)}</dt><dd>${es(display(val))}</dd>`).join('')}</dl>`;
}
function message(text, error = false) {
  notice.textContent = String(text);
  notice.hidden = false;
  notice.classList.toggle('error', error);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(()=>{ notice.hidden = true; }, error ? 9000 : 4500);
}
async function request(path, payload, signal, owner=company) {
  const shared=connectionRoutes.has(path);
  if (!shared && !Object.hasOwn(companies,owner)) throw new Error('请选择对象的归属公司');
  const options = {cache:'no-store',headers:{Accept:'application/json'},
    signal:AbortSignal.any([pageRequests.signal, ...(signal?[signal]:[]), ...(payload===undefined?[routeReads.signal]:[])])};
  if (payload !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.headers['X-CSRF-Token'] = shared
      ? connectionSettings?.csrf || (await request('/api/settings',undefined,signal)).csrf
      : snapshots.get(owner)?.csrf || (await request(path.startsWith('/api/live-plans/')?'/api/state?tokenOnly=1':'/api/state',undefined,signal,owner)).csrf;
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(shared || path==='/api/health' || path.startsWith('/api/reports/') ? path : '/company/'+owner+path, options);
  let value;
  try { value = await response.json(); } catch {
    options.signal.throwIfAborted();
    if (response.ok) throw new Error(`服务返回了无法读取的响应（${response.status}）`);
  }
  if (!response.ok) {
    const retry=response.headers.get('Retry-After');
    const retryAt=retry && (/^\d+$/u.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry));
    throw Object.assign(new Error(detail(value?.error || value?.message || `请求失败（${response.status}）`)),{
      status:response.status,fatalAuth:value?.fatalAuth===true,retryAt:Number.isSafeInteger(retryAt)?retryAt:0,
    });
  }
  return value;
}
function modelConnection(data) {
  const c=data?.connection;
  if (!c?.connected || !c.sharing || c.pending) return '';
  return JSON.stringify([data.csrf,c.account || '']);
}
function validCatalog(models) {
  return Array.isArray(models) && models.every(id=>typeof id==='string' && id.trim());
}
function catalogCapabilities(models, metadata) {
  const known=models.filter(model=>metadata && Object.hasOwn(metadata,model) && validCatalog(metadata[model]));
  return Object.fromEntries(known.map(model=>[model,[...new Set(metadata[model])]]));
}
function clearModelDraft() {
  modelDraft=null;
  effortDrafts.clear();
}
function checkModelConnection(previous, data) {
  const key=modelConnection(data);
  if (key!==catalog.key) {
    catalog={key,status:'idle',models:[],efforts:{},error:''};
    clearModelDraft();
    // On a known account change, request a fresh directory for the new connection.
    if (previous && key) return true;
  }
  if (!key || !validCatalog(data.models) || catalog.status==='loading') return false;
  // Another tab may have refreshed the directory or cleared it by reconnecting.
  const serverChanged=previous && modelConnection(previous)===key && validCatalog(previous.models)
    && (JSON.stringify(previous.models)!==JSON.stringify(data.models) ||
        JSON.stringify(previous.modelEfforts)!==JSON.stringify(data.modelEfforts));
  if (serverChanged && !data.models.length && catalog.models.length) {
    catalog={key,status:'idle',models:[],efforts:{},error:''};
    clearModelDraft();
    return true;
  }
  const efforts=catalogCapabilities(data.models,data.modelEfforts);
  const revised=serverChanged && (JSON.stringify(catalog.models)!==JSON.stringify(data.models) ||
    JSON.stringify(catalog.efforts)!==JSON.stringify(efforts));
  if (data.models.length && (catalog.status==='idle' || revised)) {
    catalog.models=[...new Set(data.models)];
    catalog.efforts=efforts;
    // Older cached catalogs have model IDs only. Keep them usable while fetching capabilities once.
    const complete=data.models.every(m=>data.modelEfforts && Object.hasOwn(data.modelEfforts,m) && validCatalog(data.modelEfforts[m]));
    catalog.status=complete?'ready':'idle';
    catalog.error='';
  }
  return false;
}
async function loadCatalog(retry=false) {
  if (!catalog.key || catalog.status==='loading' || (!retry && catalog.status!=='idle')) return;
  // Ignore a late response if the operator disconnects or switches accounts mid-request.
  const activeCatalog=catalog;
  activeCatalog.status='loading';
  activeCatalog.error='';
  if (screen==='settings') render();
  try {
    const result=await request('/api/models',{});
    if (catalog!==activeCatalog) return;
    if (!validCatalog(result.models)) {
      throw new Error('模型目录格式异常，请重试。');
    }
    activeCatalog.models=[...new Set(result.models)];
    activeCatalog.efforts=catalogCapabilities(activeCatalog.models,result.modelEfforts);
    activeCatalog.status='ready';
  } catch (error) {
    if (catalog!==activeCatalog) return;
    activeCatalog.status='failed';
    activeCatalog.error=error.message;
  }
  if (screen==='settings') render();
}
function modelStatus() {
  const {connection}=connectionSettings;
  if (connection.pending) return '请在 ChatGPT 页面完成授权。';
  if (!connection.connected) return '连接 ChatGPT 后可读取可用模型。';
  if (!connection.sharing) return '请先授权看板使用 ChatGPT 套餐额度。';
  if (catalog.status==='failed') {
    const fallback=catalog.models.length ? ' 显示上次成功读取的 '+catalog.models.length+' 个模型，可继续选择。' : '';
    return '读取失败。'+catalog.error+fallback;
  }
  if (catalog.status==='loading' && catalog.models.length) return '正在刷新，显示上次成功读取的模型。';
  if (catalog.status==='loading' || catalog.status==='idle') return '正在读取可用模型…';
  if (!catalog.models.length) return '已成功读取，当前账户未返回可用模型。';
  return `已读取 ${catalog.models.length} 个可用模型。`;
}
const navToggle = document.querySelector('.nav-toggle');
const navigation = document.querySelector('#navigation');
navToggle.addEventListener('click', () => {
  navToggle.setAttribute('aria-expanded', String(navToggle.getAttribute('aria-expanded') !== 'true'));
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && navToggle.getAttribute('aria-expanded') === 'true') {
    navToggle.setAttribute('aria-expanded', 'false');
    navToggle.focus();
  }
});
document.addEventListener('click', event => {
  if (navToggle.getAttribute('aria-expanded') !== 'true' || navToggle.contains(event.target)) return;
  if (navigation.contains(event.target)) document.querySelector('#main').focus();
  navToggle.setAttribute('aria-expanded', 'false');
});
document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  document.querySelector('#main').focus();
});
function selectedSource() {
  const value=new URLSearchParams(location.search).get('source');
  return ['api','browser'].includes(value)?value:'';
}
function syncNav() {
  const route = location.hash.substring(1);
  const reportsOpen = route==='api-reports';
  if (closeReports && !reportsOpen) {
    closeReports();
    closeReports=null;
  }
  const detailRoute = /^live-plans\/([^/]+)$/u.exec(route);
  livePlanId = detailRoute?.[1].toLowerCase() || '';
  screen = reportsOpen ? 'api-reports' : livePlanId ? 'live-plans' : Object.hasOwn(navTitles,route) ? route : 'overview';
  document.querySelector('#connection-button').hidden=reportsOpen || screen==='overview';
  const title = livePlanId ? '大屏详情' : screen==='projects' && apiSession(session())?'广告与素材':navTitles[screen];
  document.title = title+' · AI-Ocean';
  document.body.classList.toggle('monitor-wall',Boolean(livePlanId));
  if (reportsOpen) networkError.hidden=true;
  if (liveView && (liveView.route!==routeReads.signal || screen!=='live-plans' || liveView.id!==livePlanId || (livePlanId && liveView.company!==company))) {
    liveView.controller?.abort();
    clearTimeout(liveView.refreshTimer);
    liveView=null;
    if (screen!=='live-plans' && screen!=='api-reports') {
      livePageIndex=0;
      liveCursors=[initialCursors()];
    }
  }
  navigation.querySelectorAll('a').forEach(a=>{
    if (a.hash === '#' + screen) a.setAttribute('aria-current','page');
    else a.removeAttribute('aria-current');
  });
}
function stateOwners() {
  const explicit=pathCompany();
  return (!explicit || ['projects','history'].includes(screen))?Object.keys(companies):[explicit];
}
function removeUnverifiedHistory(owner,fresh) {
  const cached=snapshots.get(owner);
  if (!cached) return;
  const selectedLost=owner===company && session()?.historical && session().id!==fresh?.session?.id;
  const visible=new Set((fresh?.sessions || []).map(s=>s.id));
  if (!selectedLost && !cached.sessions?.some(s=>s.historical && !visible.has(s.id))) return;
  // A slower sibling workspace must not keep already denied rows or details on screen.
  if (fresh) snapshots.set(owner,fresh);
  else snapshots.delete(owner);
  if (owner===company) {
    if (state?.session?.id!==fresh?.session?.id) {
      selectSession(currentId);
      if (dialog.open) dialog.close();
    }
    state=fresh ?? null;
  }
  stamped='';
  render();
}
async function readWorkspaceState(owner,token) {
  const id=owner===company?currentId:'';
  let data;
  try {
    data=await request('/api/state'+(id?'?sessionId='+encodeURIComponent(id):''),undefined,undefined,owner);
  } catch (error) {
    if (token!==version || error.name==='AbortError') throw error;
    if (id.startsWith('legacy:')) {
      // Drop the denied selection before fetching a fresh default view and company token.
      snapshots.delete(owner);
      const url=new URL(location.href);
      url.pathname='/company/'+owner+'/';
      url.searchParams.delete('sessionId');
      history.replaceState(history.state,'',url);
      routeChanged();
      message('无法读取所选历史场次，已返回'+companies[owner]+'工作区。');
    } else removeUnverifiedHistory(owner,null);
    throw error;
  }
  if (token===version) removeUnverifiedHistory(owner,data);
  return data;
}
async function refresh(force=false) {
  if (screen==='api-reports' || (polling && !force)) return;
  const token=++version;
  polling=true;
  try {
    if (screen==='settings') {
      const data=await request('/api/settings');
      if (token!==version || (!force && connectionSettings && (uiBusy || dialog.open))) return;
      checkModelConnection(connectionSettings,data);
      connectionSettings=data;
      networkError.hidden=true;
      render();
      void loadCatalog();
      return;
    }
    const explicit=pathCompany();
    const owners=stateOwners();
    const overviewRead=screen==='overview' && !currentId?planBatch('/api/live-plans?overview=1',
      Object.fromEntries(owners.map(owner=>[owner,''])),{previous:overviewBatch,onDenied(owner){
        if (token!==version || !overviewBatch) return;
        overviewBatch={...overviewBatch,plans:overviewBatch.plans.filter(plan=>plan.company!==owner)};
        render();
      }}):null;
    const [results,newOverview]=await Promise.all([Promise.allSettled(owners.map(owner=>readWorkspaceState(owner,token))),overviewRead]);
    if (token!==version || (!force && state && (uiBusy || dialog.open))) return;
    if (newOverview) overviewBatch=newOverview;
    const available=[],errors=[];
    results.forEach((result,i)=>{
      const owner=owners[i];
      if (result.status==='fulfilled') {
        snapshots.set(owner,result.value);
        available.push(owner);
      } else {
        snapshots.delete(owner);
        errors.push(companies[owner]+'：'+result.reason.message);
      }
    });
    networkError.hidden=!errors.length;
    networkError.textContent=errors.join('；');
    if (!available.length || ((explicit || currentId) && !available.includes(company))) {
      selectSession(currentId);
      state=null;
      stamped='';
      throw new Error(errors.join('；'));
    }
    const previousOwner=company;
    if (!explicit && !currentId && (!state || !available.includes(company))) {
      const rank=owner=>{
        const s=snapshots.get(owner)?.session;
        return [s && ['running','ending','closing'].includes(s.status)?1:0,s?.createdAt || 0];
      };
      company=available.sort((a,b)=>rank(b)[0]-rank(a)[0] || rank(b)[1]-rank(a)[1] || Number(b===company)-Number(a===company))[0];
    }
    const data=snapshots.get(company);
    if (previousOwner!==company || state?.session?.id!==data.session?.id) selectSession(currentId);
    // The selected company's history is already in data. Sort and label rows only when rendering a list.
    const otherHistories=owners.filter(owner=>owner!==company).map(owner=>{
      const other=snapshots.get(owner);
      return [owner,other?.sessions,other?.historyUnavailable];
    });
    const signature=JSON.stringify([company,data,otherHistories,newOverview]);
    state=data;
    if (force || signature!==stamped) {
      stamped=signature;
      render();
    }
  } catch (error) {
    if (token !== version) return;
    networkError.hidden = false;
    networkError.textContent = (screen==='settings'?'无法读取本机连接设置。':'无法读取本机投放数据。') + error.message;
    if (screen==='overview' && overviewBatch?.plans.length && !currentId) render();
    else if (!(screen==='settings'?connectionSettings:state) && !['new-delivery','live-plans'].includes(screen)) page.innerHTML = empty('工作台未连接','检查后台服务后重新读取。',button('重新读取','refresh'));
  } finally {
    if (token === version) polling = false;
  }
}
function selectSession(id) {
  currentId = id || '';
  displayedEdition='both';
  viewedRound = null;
  detailedRound = null;
  expandedProjects.clear();
}
function authorized(s) {
  if (apiSession(s)) return '账户、广告及素材报表 · 只读';
  const dirs = [s.allowEnable && '开启',s.allowPause && '暂停'].filter(Boolean).join('、');
  const total=s.projectIds?.length || 0;
  return `${total} 个项目${hasOperationGrant(s) ? ` · ${automaticProjects(s).length} 个项目授权 AI ${dirs}` : ' · AI 无开关权限'}`;
}
function lastTime(r) {
  if (!r) return '—';
  return r.platformTime || (r.platformAt ? time(r.platformAt,true) : '未提供');
}
function sessionDeltas(r) {
  const cost=real(r?.deltaPaid) && r.deltaPaid>0 && real(r?.deltaSpendFen)?r.deltaSpendFen/r.deltaPaid:null;
  return [
    ['本场新增消耗',money(r?.deltaSpendFen),'从本场首个可比基线起'],
    ['本场新增付费',count(r?.deltaPaid),'平台归因付费次数'],
    ['本场每单成本',money(cost),'新增消耗 ÷ 新增付费'],
  ];
}
function metricStrip(data,style='') {
  return `<dl class="overview-metrics ${style}" aria-label="关键投放指标">${data.map(([label,value,sub])=>
    `<div class="overview-metric"><dt>${es(label)}</dt><dd><strong>${es(value)}</strong><small>${es(sub)}</small></dd></div>`
  ).join('')}</dl>`;
}
function kpis(s, r) {
  if (!r && s?.browserEdition==='both') return empty('等待标准版和智擎版读数');
  if (r?.browserEditions) {
    const groups=shownVersions(r).map(([edition,group])=>
      section(editionText(edition)+(edition==='standard'?' · 入选项目当日累计':' · 入选单元当日累计'),
        [group.statDate,readStatus[group.status],...(group.collectionNotes || [])].filter(Boolean).join(' · '),
        group.status==='error'?empty(group.error):group.status==='empty'?empty('本版没有符合筛选条件的记录'):
          dailyFigures(group,'归因付费次数',group.paid)));
    if (s?.projectIds?.length && r.metricsEdition==='standard' && !r.error && r.browserEditions.standard?.status==='ok' && displayedEdition!=='marketing') {
      const ledger=r.collectionStatus;
      const label={baseline:'已建立基线',ok:'已采样',unchanged:'平台读数未更新',discontinuity:'累计读数不连续',error:'读取失败'};
      groups.push(section('智擎版 · 本场增量',label[ledger] || '',metricStrip(sessionDeltas(r))));
    }
    return '<div class="edition-totals">'+groups.join('')+'</div>';
  }
  if (r?.editionReports) {
    const versions=shownVersions(r);
    if (!versions.length) return empty('本轮未采集所选版本');
    return '<div class="edition-totals">'+versions.map(([edition,v])=>section(editionText(edition)+' · 账户当日累计',
      (r.statDate || '')+' · '+(readStatus[v.status] || '状态未知'),
      v.totals?dailyFigures(v.totals,'平台转化数',v.totals.conversions):empty(v.errors?.daily?detail(v.errors.daily):'本版未取得账户日报'))).join('')+'</div>';
  }
  if (apiSession(s) && r) {
    if (r.error) return section('账户日报','',empty(detail(r.error)));
    if (displayedEdition==='standard') return empty('此历史轮次仅保存了标准版账户日报（BASIC_DATA）');
    return '<div class="edition-totals">'+section('标准版 · 历史账户日报',
      display(r.statDate)+' · BASIC_DATA',dailyFigures(r,'平台转化数',r.conversions))+'</div>';
  }
  const info = s && r ? `采集于 ${time(r.at,true)}` : '等待有效采样';
  const data = apiSession(s) ? [
    ['账户累计消耗',money(r?.spendFen),r?.statDate || '待采样'],
    ['账户展示数',count(r?.impressions),'平台当日累计'],
    ['账户点击数',count(r?.clicks),'平台当日累计'],
    ['平台转化数',count(r?.conversions),'巨量引擎 convert_cnt']
  ] : [
    ...sessionDeltas(r),
    [s?.historical || (r && (r.statDate || statDay(r.at)) !== statDay(Date.now())) ? '采样当日累计消耗':'今日累计消耗',money(r?.spendFen),info]
  ];
  return metricStrip(data);
}
function trendRows(edition) {
  return rounds().slice().reverse().map(r=>{
    if (!edition) return r;
    const totals=r.browserEditions?r.browserEditions[edition]:r.editionReports?r.editionReports[edition]?.totals:edition==='marketing'?r:null;
    return {at:r.at,statDate:r.statDate,error:r.browserEditions?totals?.error:r.error,...totals};
  });
}
function chartControls() {
  const alternate=apiSession(session())?['conversions','转化']:['paid','付费'];
  return `<div class="chart-tabs" role="group" aria-label="趋势指标">${[['spendFen','消耗'],alternate].map(([k,name])=>`<button type="button" data-ui="metric" data-value="${k}" aria-pressed="${metric===k}">${name}</button>`).join('')}</div>`;
}
function trend(edition) {
  if (!edition && (apiSession(session()) || session()?.browserEdition==='both') && rounds().length) {
    const versions=displayedEdition==='both'?['standard','marketing'].filter(key=>rounds().some(r=>r.browserEditions?.[key] || (r.editionReports?r.editionReports[key]:key==='marketing'))):[displayedEdition];
    return '<div class="stack">'+versions.map(key=>trend(key)).join('')+'</div>';
  }
  if (metric!=='spendFen' && metric!==(apiSession(session())?'conversions':'paid')) metric='spendFen';
  const rows = trendRows(edition).filter(row => !row.error && real(row[metric]) && real(row.at));
  const name=metric==='spendFen'?'消耗':metric==='conversions'?'平台转化':'付费';
  const caption='每轮采样的当日累计'+name+'。';
  const unit=name+(metric==='spendFen'?'（元）':'（次）');
  const chart = rows.length < 2
    ? `<div class="overview-chart-idle"><span class="meta">${unit}</span><div class="overview-plot">${empty(rows.length?'等待第二次有效采样':'暂无趋势数据','至少两轮有效采样后显示曲线。')}</div><span class="meta">采集时间</span></div>`
    : `<div class="chart-box"><canvas data-trend="${edition || ''}" role="img" aria-label="${es(caption+' 从 '+time(rows[0].at,true)+' 到 '+time(rows.at(-1).at,true))}"></canvas></div><p class="meta">${es(caption)}</p>`;
  return section((edition?editionText(edition)+' · ':'')+'采样趋势','最近 120 轮 · 按采集时间排列',chart,chartControls());
}
function dualSourceSummary(s) {
  if (!s?.dualSource) return '';
  const labels={waiting:'等待读取',reading:'正在读取',ok:'已读取',partial:'部分读取',empty:'平台未返回数据',error:'读取失败',stale:'读数已过期'};
  const summaries=[['api','API 报表'],['browser','浏览器实测']].map(([key,label])=>{
    const source=state?.dualSourceStatus?.[key];
    const status=labels[source?.status] || labels.waiting;
    const at=source?.completedAt ?? source?.sampledAt;
    const editions=Object.entries(source?.editionReports || {}).filter(([edition])=>Object.hasOwn(editionLabels,edition))
      .map(([edition,row])=>`${editionText(edition)} · ${real(row?.totals?.spendFen)?'消耗 '+money(row.totals.spendFen):labels[row?.status] || '等待读取'}`);
    return [label,[status,at && time(at,true),...editions,detail(source?.note)].filter(Boolean).join(' · ')];
  });
  return fields(summaries);
}
function overviewSession(s) {
  if (!s) return section('采样状态','',empty('暂无场次采样记录'));
  return section('采样状态','',fields([['采样来源',sourceText(s)],['AI 模式',modeTitle(s)],
    ['采样间隔',s.dualSource?'API 每 60 秒，浏览器每轮结束后等 10 秒':real(s.intervalSec)?`${s.intervalSec} 秒`:'未记录'],
    ['下次采样',active(s)?time(s.nextAt):'—']])+dualSourceSummary(s),sessionPill(s));
}
function quality(s,{readOnly=false}={}) {
  const latest = rounds()[0];
  const notes=[];
  if (s?.blocked) notes.push(`<div class="alert">后台处理暂停。${es(detail(s.blocked))} ${!readOnly && !s.historical && !s.unlistedProjectIds?.length && ['running','closing','ending'].includes(s.status) ? button('恢复后台处理','resume','','small') : ''}</div>`);
  if (latest?.error && !latest.browserEditions) notes.push(`<div class="alert">最近一轮采集失败（${es(time(latest.at,true))}）。${es(detail(latest.error))}。指标保留最近成功的一轮。</div>`);
  if (active(s) && s.mode !== 'observe' && !usableAI()) notes.push(`<div class="alert">此场次已启用 AI，正在等待模型连接。${readOnly?'':' '+button('连接与设置','settings','','small')}</div>`);
  return notes.join('');
}
function overviewPlans() {
  const plans=overviewBatch?.plans ?? [];
  const sorted=plans.slice().sort((a,b)=>Date.parse(a.startsAt)-Date.parse(b.startsAt));
  const collecting=plan=>plan.status==='live' || plan.scheduledCapture?.accounts?.some(account=>account.adAvailability?.status==='enabled');
  return sorted.filter(plan=>plan.status==='live' || plan.status==='upcoming').sort((a,b)=>Number(Boolean(collecting(b)))-Number(Boolean(collecting(a))));
}
function overviewPlan(plan) {
  const rows=liveSummaryRows(plan),report=liveWall.liveTodayReport?.(plan)?.total;
  const totals=rows.total;
  const known=[report?.spendFen,report?.impressions,report?.clicks,totals.orders].some(real);
  const rate=totals.spendRateFenPerMinute;
  const evidence=plan.evidence;
  const metrics=[['今日账户消耗',money(evidence?evidence.todaySpendFen:report?.spendFen),'北京时间当日报表累计'],
    ['本场观测增量',money(evidence?.observedSpendFen),evidenceStart(evidence?.from,'观测起算')],
    ['AI 接管以来增量',money(evidence?.managedSpendFen),evidenceStart(evidence?.managedFrom,'接管时间')],
    ['展示数',count(report?.impressions),'两版当日报表汇总'],['点击数',count(report?.clicks),'两版当日报表汇总'],
    ['本场新增付费',count(totals.orders),'平台归因付费次数'],['每单成本',money(totals.costPerOrderFen),'同一可比采样窗口'],
    ['消耗速率',real(rate)?(liveWall.liveRateText?.(rate) || moneyFormat.format(rate/100))+' 元/分钟':'—','最近可比采样窗口']];
  const status=liveSampleNote(plan) || (known?'已取得采样数据':'等待有效采样');
  const mode=plan.aiMode?.partial?'各户 AI 状态请逐户核对':modeTitles[plan.aiMode?.mode] && 'AI '+modeTitles[plan.aiMode.mode];
  const sub=[companies[plan.company],'抖音号 '+plan.douyinId,'投放户 '+plan.accountIds.join('、'),mode].filter(Boolean).join(' · ');
  return section(plan.anchor,sub,`<p class="meta">${liveSchedule(plan)} · ${es(status)}</p>`+liveAdAvailability(plan)+coverageNote(evidence)+metricStrip(metrics,'schedule-metrics'),liveStatus(plan));
}
function overview(plans) {
  if (plans.length) {
    const live=plans.some(plan=>plan.status==='live'),upcoming=plans.some(plan=>plan.status==='upcoming');
    const label=live && upcoming?'当前和即将开播的排期':live?'当前直播排期':'即将开播的排期';
    const issues=(overviewBatch?.errors || []).map(error=>`<p class="meta" role="status">${es(error)}</p>`).join('');
    return heading('投放总览',label)+`<div class="stack overview-content">${issues}${plans.map(overviewPlan).join('')}</div>`;
  }
  const s = session(),r=latestForDisplay(s);
  return heading('投放总览',s?`${s.anchor} · ${sourceText(s)} · ${s.accountId} · ${s.goal || '未填写经营目标'}`:'本地直播投放工作台',displayControl(s))+
    `<div class="stack overview-content">${quality(s,{readOnly:true})}${kpis(s,r)}<div class="overview-grid">${trend()}${overviewSession(s)}</div></div>`;
}
function browserRoundTables(s,round) {
  if (!round) return empty('等待双版浏览器采样');
  return shownVersions(round).map(([edition,group])=>{
    const entity=edition==='marketing'?'单元':'项目';
    const controlled=edition==='standard' && Boolean(s?.projectIds?.length) && round.metricsEdition==='standard' && round.source!=='oceanengine-browser';
    const records=controlled?(round.projects || []):(group.projects || []);
    const editable=controlled && !viewedRound && !round.error && group.status==='ok';
    const missing=editable?missingSwitches(s,records):'';
    const content=missing+(group.status==='error'?empty(group.error || '本版读取失败'):
      records.length?records.map(p=>projectDetails(p,s,editable,edition)).join(''):
        empty('本版没有符合筛选条件的记录'));
    return section(editionText(edition)+' · '+entity+'与素材',
      [group.statDate,lastTime(group),readStatus[group.status]].filter(Boolean).join(' · '),content);
  }).join('');
}
function switchLabel(enabled) { return enabled === true ? pill('已开启','green') : enabled === false ? pill('已暂停') : pill('未记录'); }
function renderChart() {
  if (chartObserver) { chartObserver.disconnect(); chartObserver=null; }
  const canvases=document.querySelectorAll('canvas[data-trend]');
  if (!canvases.length) return;
  function draw(canvas) {
    const rect = canvas.getBoundingClientRect(), scale = Math.min(window.devicePixelRatio || 1,3);
    const w=rect.width,h=rect.height;
    if (!w || !h) return;
    canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
    const ctx=canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(scale,scale);
    const rows=trendRows(canvas.dataset.trend);
    const points = rows.map(r=>!r.error && real(r[metric]) && real(r.at) ? {at:r.at,day:r.statDate || statDay(r.at),y:metric==='spendFen'?r[metric]/100:r[metric]} : null);
    const good=points.filter(Boolean);
    if (good.length<2) return;
    const minX=good[0].at,maxX=good.at(-1).at;
    const maxY=Math.max(1,...good.map(p=>p.y));
    const left=48,right=w-18,top=12,bottom=h-27;
    const x=p=>left+(p.at-minX)/Math.max(1,maxX-minX)*(right-left);
    const y=p=>bottom-p.y/maxY*(bottom-top);
    const style = getComputedStyle(canvas);
    const gridColor = style.getPropertyValue('--line').trim();
    const labelColor = style.getPropertyValue('--muted').trim();
    const seriesColor = style.getPropertyValue('--accent').trim();
    ctx.font='11px system-ui,sans-serif';
    for (let i=0;i<4;i++) {
      const v=maxY*i/3,yy=bottom-i/3*(bottom-top);
      ctx.strokeStyle=gridColor;ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(right,yy);ctx.stroke();
      ctx.fillStyle=labelColor;ctx.textAlign='right';
      ctx.fillText(chartNumber.format(v),left-7,yy+4);
    }
    ctx.lineWidth=2.3;ctx.strokeStyle=seriesColor;ctx.fillStyle=seriesColor;
    let prior=null;
    for (const p of points) {
      if (!p) { prior=null; continue; }
      if (prior && p.y>=prior.y && prior.day===p.day) {
        ctx.beginPath();ctx.moveTo(x(prior),y(prior));ctx.lineTo(x(p),y(p));ctx.stroke();
      }
      if (good.length<=24 || p===good.at(-1) || !prior) { ctx.beginPath();ctx.arc(x(p),y(p),2.7,0,Math.PI*2);ctx.fill(); }
      prior=p;
    }
    ctx.fillStyle=labelColor;ctx.textAlign='left';ctx.fillText(time(minX),left,bottom+19);
    ctx.textAlign='right';ctx.fillText(time(maxX),right,bottom+19);
  }
  chartObserver=new ResizeObserver(entries=>{for (const {target} of entries) draw(target.querySelector('canvas'));});
  for (const canvas of canvases) {draw(canvas);chartObserver.observe(canvas.parentElement);}
}
function projectDetails(p, s, live, edition) {
  const id=String(p.id);
  const unit=edition==='marketing';
  const detailsKey=edition?edition+'/'+id:id;
  const material = Array.isArray(p.materials) ? p.materials : [];
  const unrecorded=p.materialsRecorded===false || p.materialCoverage==='live_only';
  const switchButton = live && !s?.historical && active(s) && typeof p.enabled === 'boolean' && canModify(s,id)
    ? button(p.enabled ? '暂停项目' : '开启项目','switch',`data-project="${es(id)}" data-expected="${p.enabled}"`,'small') : '';
  return `<article class="card panel"><div class="project-heading"><div><h2>${es(p.name || '未记录名称')}</h2><p class="meta">${es(p.accountId ? '账户 '+p.accountId+' · ' : '')}${unit?'单元':'项目'} <span class="project-id">${es(id)}</span>${unit?' · 所属项目 '+es(p.projectId):''}</p></div><div class="tools">${switchLabel(p.enabled)}${switchButton}</div></div>`+
    fields([['今日消耗',money(p.spendFen)],['付费 / 展示 / 点击',`${count(p.paid)} / ${count(p.impressions)} / ${count(p.clicks)}`],[unit?'单元预算 / 出价':'预算 / 出价',`${display(p.budget)} / ${display(p.bid)}`],
      ...(unit?[['项目预算 / 出价',`${display(p.projectBudget)} / ${display(p.projectBid)}`]]:[])])+
    `${p.funnel && Object.keys(p.funnel).length ? `<details><summary>五维四率</summary>${fields(Object.entries(p.funnel).map(([k,v])=>[k,real(v)?(k.endsWith('率')?(v*100).toFixed(2)+'%':count(v)):'未记录']))}</details>` : ''}<details data-materials="${es(detailsKey)}" ${expandedProjects.has(detailsKey)?'open':''}><summary>素材明细${unrecorded?'（未记录）':'（'+count(material.length)+'）'}</summary>${material.length?
    `<div class="table-wrap"><table><thead><tr><th>素材名称 / ID</th><th>开关</th><th class="num">消耗</th><th class="num">付费次数</th><th class="num">展示数</th><th class="num">点击数</th></tr></thead><tbody>${material.map(m=>`<tr><td class="cell-name">${es(m.name || '未记录名称')}<span class="meta">${es(m.id||'—')}</span></td><td>${typeof m.enabled==='boolean'?switchLabel(m.enabled):es(display(m.status))}</td><td class="num">${money(m.spendFen)}</td><td class="num">${count(m.paid)}</td><td class="num">${count(m.impressions)}</td><td class="num">${count(m.clicks)}</td></tr>`).join('')}</tbody></table></div>`:
    empty(p.materialCoverage==='live_only'?'平台仅显示直播间画面，未提供素材明细':p.materialsRecorded===false?'历史账本未保存本轮素材明细':'本轮未收录素材')} </details></article>`;
}
function missingSwitches(s, projects) {
  if (!active(s) || s.historical || s.planAiMember || s.blocked || viewedRound) return '';
  const known=new Map(projects.map(p=>[String(p.id),p]));
  const missing=(s.projectIds || []).filter(id=>typeof known.get(id)?.enabled!=='boolean');
  if (!missing.length) return '';
  return section('待核开关的授权项目','这些项目未入本轮业绩表或未采到开关。执行前将按项目 ID 在平台读取现值。',
    missing.map(id=>`<div class="setting-row"><div><strong>${es(known.get(id)?.name || id)}</strong><p class="meta">开关未采到${known.get(id)?.name?' · '+es(id):''}</p></div><div class="tools">${button('开启项目','switch',`data-project="${es(id)}" data-expected="false"`,'small')}${button('暂停项目','switch',`data-project="${es(id)}" data-expected="true"`,'small')}</div></div>`).join(''));
}
function roundOption(row) {
  return `<option value="${es(row.id)}"${viewedRound===row.id?' selected':''}>${es(time(row.at,true))}${row.browserCollectionStatus==='partial'?' · 部分读取':row.error?' · 采集失败':''}</option>`;
}
function sessionReportControl(s) {
  if (!s) return '';
  const ids=s.accountIds || [s.accountId];
  const picker=ids.length>1?`<label class="inline-form">报表户号<select id="session-report-account">${ids.map(id=>`<option>${es(id)}</option>`).join('')}</select></label>`:'';
  return picker+button('API 取数','session-report',`data-session="${es(s.id)}"`,'small');
}
function apiRoundTables(round) {
  if (!round) return section('API 明细','',empty('等待成功采样','后台将按场次间隔读取本户报表。'));
  const context='报表日期 '+display(round.statDate)+'（北京时区） · 本机读取 '+(real(round.sampledAt ?? round.at)?dailyTime.format(round.sampledAt ?? round.at):'—')+(round.empty?' · 本轮无报表数据':'');
  if (round.editionReports) return shownVersions(round).map(([edition,view])=>editionTables(view,context,edition)).join('');
  if (round.error) return section('本轮读取失败',context,empty(detail(round.error)));
  if (displayedEdition!=='both' && round.reportEdition!==displayedEdition) return '';
  return editionTables(round,context,round.reportEdition);
}
function editionTables(view,context,edition) {
  return ['ad','material'].map(level=>{
    const report=view.apiReports?.[level];
    const title=(edition?editionText(edition)+' · ':'')+(level==='ad'?'广告明细':'素材明细');
    if (!report) return section(title,context,empty(view.errors?.[level]?detail(view.errors[level]):'本轮未取得此报表'));
    const rows=Array.isArray(report.rows)?report.rows:[];
    const idLabel=report.idLabel || (level==='ad'?'广告 ID':'素材 ID');
    const first=report.page || 1, last=first+(report.pagesRead || 1)-1;
    const pages=first===last?count(first):count(first)+'–'+count(last);
    const coverage='第 '+pages+' 页 · 本轮收录 '+count(rows.length)+' / '+count(report.total)+' 条'+(report.complete===false?' · 部分覆盖，每类每轮最多 5 页 / 100 条':'');
    const body=rows.length?`<div class="table-wrap"><table><thead><tr><th>名称 / ${es(idLabel)}</th><th class="num">消耗</th><th class="num">展示数</th><th class="num">点击数</th><th class="num">平台转化数</th></tr></thead><tbody>${rows.map(row=>`<tr><td class="cell-name">${es(row.name || '未提供名称')}<span class="meta project-id">${es(row.id)}</span></td><td class="num">${money(row.spendFen)}</td><td class="num">${count(row.impressions)}</td><td class="num">${count(row.clicks)}</td><td class="num">${count(row.conversions)}</td></tr>`).join('')}</tbody></table></div>`:empty('平台未返回本轮明细');
    const issue=view.errors?.[level];
    return section(title,context+' · '+coverage,(issue?`<p class="alert">${es(detail(issue))}</p>`:'')+body);
  }).join('');
}
function projectScreen() {
  const s=session();
  const row=viewedRound ? detailedRound : latestForDisplay(s);
  const picker=rounds().length ? `<label class="inline-form"><span class="meta">采样轮次</span><select id="round-choice"><option value="">${s?.browserEdition==='both'?'最近一轮':'最近成功一轮'}</option>${rounds().map(roundOption).join('')}</select></label>` : '';
  if (apiSession(s)) return heading('广告与素材',s.anchor+' · '+s.accountId+' · '+sourceText(s),displayControl(s)+picker+sessionReportControl(s))+
    '<div class="stack">'+quality(s)+kpis(s,row)+apiRoundTables(row)+'</div>';
  if (s?.browserEdition==='both') return heading('项目、单元与素材',s.anchor+' · '+s.accountId+' · '+sourceText(s),displayControl(s)+picker+sessionReportControl(s))+
    '<div class="stack">'+quality(s)+kpis(s,row)+browserRoundTables(s,row)+'</div>';
  const projects=Array.isArray(row?.projects)?row.projects:[];
  return heading('项目与素材',s?`${s.anchor} · ${s.accountId} · 按所选轮次展示平台现值`:'智擎项目及项目下收录的素材',picker+sessionReportControl(s))+
    `<div class="stack">${quality(s)}${missingSwitches(s,projects)}${row?.error?`<div class="alert">${es(detail(row.error))}</div>`:''}${row?`<p class="meta">采集 ${es(time(row.at,true))} · 平台更新 ${es(lastTime(row))} · ${count(projects.length)} 个项目</p>`:''}${projects.length?
    projects.map(p=>projectDetails(p,s,!viewedRound)).join(''):`<div class="card">${empty('暂无项目明细',row?.error?'此轮未取得完整项目数据。':'成功采集并存储项目后，这里会显示对应轮次的明细。')}</div>`}</div>`;
}
function decisionList() {
  const decisions=state?.decisions || [];
  const objectLabel=apiSession(session())?'广告 ID':session()?.browserEdition==='both'
    ? (session().projectIds?.length?'智擎项目 ID':'项目 / 单元 ID'):'项目 ID';
  const labels=apiSession(session())?{...decisionTitles,enable:'建议开启',pause:'建议暂停'}:decisionTitles;
  if (!decisions.length) return empty('暂无 AI 判断', apiSession(session())?'连接 ChatGPT 并启用 AI 建议后，后台会分析后续 API 采样。':'连接 ChatGPT 并切换到“AI 建议”或“AI 自动调控”后，后台会分析后续轮次。');
  return decisions.map(d=>`<article class="item"><div class="item-top"><strong>${es(time(d.at,true))}</strong><small class="meta">轮次 ${es(d.roundId || '—')}</small></div><p>${es(d.summary || '此轮未记录摘要')}</p>${(d.decisions || []).length?
    `<div class="table-wrap"><table><thead><tr><th>${objectLabel}</th><th>判断</th><th>理由</th></tr></thead><tbody>${d.decisions.map(p=>`<tr><td>${es(p.projectId)}${p.edition?'<small class="meta">'+es(editionText(p.edition))+'</small>':''}</td><td>${pill(labels[p.action]||p.action)}</td><td class="cell-name">${es(p.reason || '—')}</td></tr>`).join('')}</tbody></table></div>`:''}${proposalList(d.proposals)}</article>`).join('');
}
function proposalList(items=[]) {
  const labels={budget:'预算',bid:'出价',create:'建投'};
  return items.map(p=>`<div class="item"><strong>${es(labels[p.kind])}草案 · ${es(p.projectId || '拟建广告')}</strong><p>${es(p.target)}</p><p class="meta">${es(p.reason)} · 复查条件 ${es(p.reviewWhen)}</p></div>`).join('');
}
function aiReviewPanel(review) {
  if (!review) return '';
  const labels={armed:'已预约收场后生成',pending:'等待模型分析',running:'正在生成',done:'已归档',cancelled:'已撤回',failed:'生成失败',interrupted:'分析中断'};
  const result=review.result, cancellable=!session()?.planAiMember && ['armed','pending','running'].includes(review.status);
  const refs=ids=>ids.map(id=>typeof id==='string' && id.startsWith('action-review:') && session()?.planId?
    button('查看追评 '+id,'review-evidence',`data-ref="${es(id)}"`,'small'):es(id)).join('、');
  const items=result?`<h3>本场结论</h3><p>${es(result.summary)}</p>${result.findings.map(f=>`<p>${es(f.text)}<small class="meta">依据 · ${refs(f.evidenceIds)}</small></p>`).join('')}
    ${result.gaps.length?`<h3>证据缺口</h3><ul>${result.gaps.map(g=>`<li>${es(g)}</li>`).join('')}</ul>`:''}
    <h3>下场计划草案</h3>${result.nextPlan.map(p=>`<p><b>${es(p.action)}</b><br>条件 · ${es(p.condition)}<br>观察指标 · ${es(p.metric)}</p>`).join('')}`:'';
  return section('AI 收场复盘',labels[review.status] || review.status,
    `<p class="meta">${es(review.model || '')} ${es(review.note || '')}</p>`+items+(liveWall.archivedReviews?.(review.actionReviews) || ''),
    cancellable?button('撤回收场复盘','cancel-review','','small'):'');
}
function knowledgePanel(knowledge) {
  if (!knowledge) return '';
  const review=(r)=>`<article class="item"><strong>${es(r.sessionId)} · 版本 ${es(r.revision)}</strong>
    ${(r.lessons || []).map(l=>`<p><b>${es(l.title)}</b> ${es(l.finding)}</p><p class="meta">下次核对 · ${es(l.nextCheck)}</p>`).join('')}
    ${r.aiPlanDraft?.nextPlan?.length?`<h4>上场 AI 留给本场的待验证计划</h4>${r.aiPlanDraft.nextPlan.map(p=>`<p>${es(p.action)} · 条件 ${es(p.condition)} · 指标 ${es(p.metric)}</p>`).join('')}`:''}
    ${(r.coverageNotes || []).map(note=>`<p class="meta">${es(note)}</p>`).join('')}${liveWall.archivedReviews?.(r.actionReviews) || ''}</article>`;
  return section('场次复盘与开场参考','来自场次账本，可按来源场次与版本回查。',
    (knowledge.review?'<h3>本场复盘</h3>'+review(knowledge.review):'') +
    (knowledge.references?.length?'<h3>开场参考</h3>'+knowledge.references.map(review).join(''):'') ||
    empty(knowledge.status==='ready'?'暂无可引用的复盘':'等待知识库同步'));
}
async function openReviewEvidence(ref) {
  const s=session(),owner=company,route=routeReads;
  if (!s?.planId || !state.aiReview?.result?.findings?.some(f=>f.evidenceIds.includes(ref))) throw new Error('此复盘没有指定的追评引用。');
  const result=await request(planPart({id:s.planId},'activity?evidenceId='+encodeURIComponent(ref)),undefined,undefined,owner);
  if (route!==routeReads || owner!==company || session()?.id!==s.id) return;
  const item=result?.items?.find(i=>i.review?.evidenceId===ref && i.accountId===s.accountId && i.sid===s.id);
  if (!item) throw new Error('未能在本场找回归档引用的追评版本。');
  openDialog('复盘引用的追评',`<p class="meta">${es(companies[owner])} · 本场归档时引用的修订</p><ol class="managed-activity-history">${liveWall.decisionRecords({items:[{...item,canFeedback:false}]},[s.accountId])}</ol>`);
}
function actionList() {
  const items=state.actions || [];
  const valueLabel=v=>v===true?'开启':v===false?'暂停':display(v);
  const sources={manual:'人工',user:'人工',operator:'人工',historical:'历史收据',auto:'AI',ai:'AI',model:'AI',close:'收场',closing:'收场',shutdown:'收场'};
  if (!items.length) return empty('暂无操作收据','实际申请的项目开关、回读与待核实结果会保存在这里。');
  return `<div class="table-wrap"><table><thead><tr><th>提交时间</th><th>项目 / 字段</th><th>原值 → 目标</th><th>平台回读</th><th>来源</th><th>结果</th><th>说明</th></tr></thead><tbody>${items.map(a=>`<tr><td>${es(time(a.at,true))}</td><td>${es(a.projectId)}<span class="meta">${es(a.fieldLabel || '项目开关')}${a.targetId?' · '+es(a.targetId):''}</span></td><td>${es(valueLabel(a.expected ?? a.oldValue))} → ${es(valueLabel(a.desired ?? a.newValue))}</td><td>${es(valueLabel(a.observed ?? a.observedValue))}</td><td>${es(sources[a.source] || a.source || '—')}</td><td>${statusPill(a.status)}</td><td class="cell-name">${es(a.note || '—')}${a.status==='uncertain' && !session()?.historical ? ` ${button('重新回读','reconcile',`data-key="${es(a.id)}"`,'small')}`:''}</td></tr>`).join('')}</tbody></table></div>`;
}
function roundList() {
  const items=rounds();
  if (!items.length) return empty('暂无采样轮次');
  return `<div class="table-wrap"><table><thead><tr><th>本机读取时间</th><th>${apiSession(session())?'报表日期':'平台更新'}</th><th>采集</th><th>AI 分析</th><th>说明</th></tr></thead><tbody>${items.map(r=>`<tr><td>${es(time(r.sampledAt ?? r.at,true))}</td><td>${es(apiSession(session())?display(r.statDate):lastTime(r))}</td><td>${(r.browserCollectionStatus??r.collectionStatus)==='partial'?pill('部分读取','amber'):r.error?pill('失败','red'):r.browserCollectionStatus==='empty'?pill('无入选对象'):r.empty?pill('空报表'):pill('已采集','green')}</td><td>${statusPill(r.analysisStatus)}</td><td class="cell-name">${es([detail(r.error),...(Array.isArray(r.collectionNotes)?r.collectionNotes.map(detail):[]),r.analysisText].filter(Boolean).join(' · ') || '—')}</td></tr>`).join('')}</tbody></table></div>`;
}
function closeStatus(s) {
  if (s?.status!=='closing') return '';
  const others=s.unlistedProjectIds || [];
  return `<div class="card panel"><div class="section-head"><h2>收场关停进度</h2>${sessionPill(s)}</div>${others.length?`<p>全量盘点发现清单外项目。请核对以下 ID 的场次归属。</p><p class="mono">${others.map(es).join('、')}</p>`:
    '<p>后台按授权清单核对项目开关。未得到独立回读的项目保留待核状态。</p>'}<div class="tools">${others.length?button('核对清单外项目','scope','','small'):''}${button('交回人工','stop','','small')}</div></div>`;
}
function activityScreen() {
  const s=session();
  const ask=conversationButton(s,'与本场 AI 投手对话','primary');
  const control=s?.planId && s.planAiMember?'<a class="btn small" href="'+es(planHref({company,id:s.planId}))+'">本场大屏与逐笔动作</a>':active(s) && !s.planAiMember?button('场次控制','manage','','small'):'';
  return heading('判断与操作',s?`${s.anchor} · ${s.accountId} · 按时间从近到远`:'逐轮查看 AI 理由、采样情况和平台回读',ask+control)+
    `<div class="stack">${quality(s)}${closeStatus(s)}${aiReviewPanel(state.aiReview)}${knowledgePanel(state?.knowledge)}${section('AI 判断','每轮模型给出的方案与理由',decisionList())}${apiSession(s)?'':section('操作收据','按项目记录期望状态和执行结果',actionList())}${section('采样与分析状态','最近 120 轮',roundList())}</div>`;
}
function workspaceSessions() {
  return stateOwners().flatMap(owner=>(snapshots.get(owner)?.sessions || []).map(s=>({...s,company:owner}))).sort((a,b)=>(b.createdAt || 0)-(a.createdAt || 0));
}
function historyScreen() {
  const list=workspaceSessions();
  const content=list.length?`<div class="table-wrap"><table><thead><tr><th>开始时间</th><th>主播 / 账户</th><th>经营目标</th><th>采样来源</th><th>模式</th><th>状态</th><th>记录</th></tr></thead><tbody>${list.map(s=>`<tr><td>${es(time(s.createdAt,true,s.timeZone))}${s.createdAtSource==='first_capture'?'<span class="meta">首次采样</span>':''}</td><td class="cell-name">${es(s.anchor)}<span class="meta">${es(companies[s.company])} · ${es(s.accountId)}</span></td><td class="cell-name">${es(s.goal || '—')}</td><td>${es(sourceText(s))}</td><td>${es(modeTitle(s) || '—')}</td><td>${sessionPill(s)}</td><td>${button('查看场次','select-session',`data-company="${es(s.company)}" data-id="${es(s.id)}"`,'small')}</td></tr>`).join('')}</tbody></table></div>`:empty('尚无场次历史','开始一场监控，采样和操作记录将按场次保留。');
  return heading('场次历史','回看过往场次的经营目标、采样和执行结果',button('开始新场次','new','','primary'))+section('场次记录',`共 ${list.length} 场`,content);
}
function planAccountRow(id='') {
  return `<div class="plan-account-row"><input name="accountId" aria-label="投放户 ID" value="${es(id)}" placeholder="输入完整投放户 ID" required inputmode="numeric" pattern="[0-9]+" maxlength="64" list="known-plan-accounts" autocomplete="off">
    <button type="button" class="btn small" data-ui="plan-remove" aria-label="移除此投放户">移除</button></div>`;
}
function syncAccountRows(form) {
  const rows=form.querySelectorAll('.plan-account-row');
  rows.forEach((row,i)=>{
    row.querySelector('input').setAttribute('aria-label','投放户 '+(i+1)+' ID');
    const remove=row.querySelector('button');
    remove.hidden=rows.length===1;
    remove.setAttribute('aria-label','移除投放户 '+(i+1));
  });
  form.querySelector('[data-ui="plan-add"]').hidden=rows.length>=100;
}
const planZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
function automaticEndDay(day,start,end) {
  if (!day || !start || !end || end >= start) return day;
  const next = new Date(day + 'T12:00');
  next.setDate(next.getDate() + 1);
  return statDay(next.getTime(), planZone);
}
function planClock(instant) {
  return [instant.getHours(),instant.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':');
}
function planInstant(day,clock,original) {
  if (original) {
    const saved=new Date(original);
    // The form shows minutes. Keep the exact saved instant, including during a DST overlap.
    if (day===statDay(saved.getTime(),planZone) && clock===planClock(saved)) return saved;
  }
  return new Date(day+'T'+clock);
}
function updatePlanTime(form) {
  const fields = form.elements, date = fields.endDay;
  const custom = fields.customEnd.checked, day = fields.planDay.value;
  const startClock = fields.startClock.value, endClock = fields.endClock.value;
  const automatic = automaticEndDay(day,startClock,endClock);
  if (date.disabled && custom) date.value = automatic;
  date.disabled = !custom;
  date.parentElement.hidden = !custom;
  date.min = day;
  const endDay = custom ? date.value : automatic;
  const start = planInstant(day,startClock,form.editingPlan?.startsAt);
  const end = planInstant(endDay,endClock,form.editingPlan?.endsAt);
  const status = form.querySelector('.plan-time-status');
  let error = '';
  let hint = '结束时刻早于开播时，自动按次日计算。';
  if (custom) hint = '按指定的结束日期计算。';
  if (day && startClock && endDay && endClock) {
    const minutes = Math.round((end - start) / 60000);
    const matchesClock = (instant, clock) => instant.getHours() === Number(clock.slice(0,2)) && instant.getMinutes() === Number(clock.slice(3,5));
    if (!Number.isFinite(minutes) || !matchesClock(start,startClock) || !matchesClock(end,endClock)) {
      error = '所选时刻在本机时区无效，请调整直播时间。';
    } else if (end <= start) {
      error = '结束时间须晚于开播时间。跨日同一时刻结束时，请指定结束日期。';
    } else {
      const hours = Math.floor(minutes / 60), rest = minutes % 60;
      const duration = [hours && hours+' 小时', rest && rest+' 分钟'].filter(Boolean).join(' ') || '不足 1 分钟';
      const dayLabel = endDay === day ? '当天结束' : custom ? endDay + ' 结束' : '次日结束（' + endDay + '）';
      hint = dayLabel + ' · 共 ' + duration;
    }
  }
  fields.endClock.setCustomValidity(error);
  status.textContent = error || hint;
  status.classList.toggle('invalid', Boolean(error));
  return {start, end};
}
function planForm(plan) {
  const start=plan?new Date(plan.startsAt):new Date(),day=statDay(start.getTime(),planZone);
  const end=plan?new Date(plan.endsAt):null,endDay=end?statDay(end.getTime(),planZone):'';
  const startClock=plan?planClock(start):'',endClock=end?planClock(end):'';
  const customEnd=plan && endDay!==automaticEndDay(day,startClock,endClock);
  return `<form id="plan-form" data-id="${es(plan?.id ?? crypto.randomUUID())}">
    <fieldset class="plan-fields"><legend class="plan-legend">${plan?'编辑直播排期':'直播排期'}</legend>
      <div class="plan-columns">
        <label class="field">主播<input name="anchor" value="${es(plan?.anchor)}" maxlength="80" required></label>
        <label class="field">抖音号<input name="douyinId" value="${es(plan?.douyinId)}" maxlength="80" required></label>
        <label class="field">归属公司<select name="company" required ${plan?'disabled':''}><option value="">请选择</option>${companyOptions(plan?.company ?? pathCompany())}</select></label>
        <div class="plan-time">
          <div class="plan-time-range">
            <label>直播日期<input type="date" name="planDay" value="${es(day)}" max="9999-12-31" required></label>
            <label>开播时刻<input type="time" name="startClock" value="${startClock}" required></label>
            <label>结束时刻<input type="time" name="endClock" value="${endClock}" aria-describedby="plan-time-hint" required></label>
          </div>
          <div class="plan-time-options"><label class="check"><input type="checkbox" name="customEnd" ${customEnd?'checked':''}>指定结束日期</label>
            <span class="meta plan-time-status" id="plan-time-hint" aria-live="polite"></span></div>
          <label class="field plan-end-date" ${customEnd?'':'hidden'}>结束日期<input type="date" name="endDay" value="${es(endDay)}" max="9999-12-31" ${customEnd?'':'disabled'} required></label>
        </div>
        <div class="plan-accounts"><span class="field">投放户号</span>
          <div class="plan-account-list">${(plan?.accountIds ?? ['']).map(planAccountRow).join('')}</div>${button('＋ 添加投放户','plan-add','','small')}
          <datalist id="known-plan-accounts"></datalist>
        </div>
        <div class="plan-actions"><button class="btn primary" type="submit">${plan?'保存修改':'保存场次'}</button>
          ${plan?button('取消编辑','plan-cancel','','small'):''}</div>
      </div>
    </fieldset><p class="dialog-error" role="alert" hidden></p>
    </form>`;
}
function planScreen() {
  return heading('新建投放','直播排期使用本机时间（'+planZone+'）。')+
    '<div class="stack"><section id="plan-panel" class="card panel">'+planForm()+'</section>'+
    section('已配置场次','各公司按创建时间从近到远排列','<div id="plan-list"><div class="plan-rows"></div><div class="plan-list-status" aria-live="polite"></div></div>')+'</div>';
}
function companyOptions(selected) {
  return Object.entries(companies).map(([key,label])=>`<option value="${key}" ${key===selected?'selected':''}>${label}</option>`).join('');
}
function suggestAccounts(form) {
  const owner=form.elements.company.value;
  const ids=new Set((snapshots.get(owner)?.sessions || []).map(s=>s.accountId).filter(Boolean));
  form.querySelector('datalist').innerHTML=[...ids].map(id=>`<option value="${es(id)}"></option>`).join('');
}
const planTime=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function planRow(plan) {
  return `<tr data-company="${es(plan.company)}" data-id="${es(plan.id)}"><td class="cell-name"><a href="${es(planHref(plan))}">${es(plan.anchor)}</a></td><td>${es(companies[plan.company])}</td><td>${es(plan.douyinId)}</td>
    <td>${plan.accountIds.map(id=>`<div class="mono">${es(id)}</div>`).join('')}</td>
    <td>${es(planTime.format(new Date(plan.startsAt)))}<br>至 ${es(planTime.format(new Date(plan.endsAt)))}</td>
    <td><div class="tools">${button('编辑','plan-edit','','small')}${button('删除','plan-delete','','small danger')}</div></td></tr>`;
}
function findPlanRow(list,plan) {
  return list?.querySelector(`tr[data-company="${CSS.escape(plan.company)}"][data-id="${CSS.escape(plan.id)}"]`);
}
const deniedPlanRead=error=>error?.fatalAuth===true || error?.status===401 || error?.status===403;
async function planBatch(path,cursors,{signal,previous,onDenied}={}) {
  const owners=Object.keys(cursors);
  const results=await Promise.allSettled(owners.map(owner=>{
    const before=cursors[owner];
    const query=before?(path.includes('?')?'&':'?')+'before='+encodeURIComponent(before):'';
    return request(path+query,undefined,signal,owner).catch(error=>{
      if (deniedPlanRead(error)) onDenied?.(owner);
      throw error;
    });
  }));
  const plans=[],next={},errors=[],failedOwners=[],deniedOwners=[];
  results.forEach((result,i)=>{
    const owner=owners[i];
    if (result.status==='rejected') {
      failedOwners.push(owner);
      errors.push(companies[owner]+'：'+result.reason.message);
      const denied=deniedPlanRead(result.reason);
      if (denied) deniedOwners.push(owner);
      else if (previous) {
        plans.push(...previous.plans.filter(plan=>plan.company===owner));
        if (previous.nextBefore?.[owner]!=null) next[owner]=previous.nextBefore[owner];
      }
      if (path==='/api/plans') next[owner]=denied?'':cursors[owner];
      return;
    }
    plans.push(...result.value.plans.map(plan=>({...plan,company:owner})));
    if (result.value.nextBefore!=null) next[owner]=result.value.nextBefore;
  });
  return {plans,nextBefore:Object.keys(next).length?next:null,errors,failedOwners,deniedOwners};
}
async function loadPlans(list,more=false) {
  const footer=list.querySelector('.plan-list-status'),rows=list.querySelector('.plan-rows');
  const loading=document.createElement('p');
  loading.className='meta'; loading.textContent='正在读取场次…';
  list.setAttribute('aria-busy','true');
  footer.replaceChildren(loading);
  const result=await planBatch('/api/plans',more?list.nextBefore:initialCursors(),{onDenied(owner) {
    if (!loading.isConnected) return;
    for (const row of rows.querySelectorAll('tr[data-company]')) {
      if (row.dataset.company===owner) row.remove();
    }
    discardPlanEdits(plan=>plan.company===owner);
  }});
  if (!loading.isConnected) return;
  list.removeAttribute('aria-busy');
  if (!more || !rows.querySelector('tbody')) rows.innerHTML='<div class="table-wrap"><table><thead><tr><th>主播</th><th>归属公司</th><th>抖音号</th><th>投放户</th><th>直播时间</th><th>操作</th></tr></thead><tbody></tbody></table></div>';
  rows.querySelector('tbody').insertAdjacentHTML('beforeend',result.plans.map(planRow).join(''));
  if (!rows.querySelector('tbody tr')) rows.innerHTML=empty(result.errors.length?'尚未取得场次':'暂无已配置场次');
  list.nextBefore=result.nextBefore;
  footer.innerHTML=result.errors.map(msg=>'<span class="dialog-error">'+es(msg)+'</span>').join('')+
    (result.nextBefore?button('继续读取场次','plan-list','','small'):'');
}
async function selectedPlan(control) {
  const {company:owner,id}=control.closest('tr').dataset;
  let plan;
  try {
    ({plan}=await request('/api/plans/'+encodeURIComponent(id),undefined,undefined,owner));
  } catch (error) {
    if (error.status===404 && error.message==='直播场次不存在') removePlanFromPage({id,company:owner});
    throw error;
  }
  if (!control.isConnected) return null;
  if (plan.id!==id || plan.company!==owner) throw new Error('返回的场次与所选记录不一致，请刷新后重试。');
  return plan;
}
async function editPlan(control) {
  const current=page.querySelector('#plan-form');
  if (current.editingPlan) {
    current.elements.anchor.focus();
    message('请先保存或取消当前编辑。');
    return;
  }
  const plan=await selectedPlan(control);
  if (!plan || !current.isConnected) return;
  current.insertAdjacentHTML('afterend',planForm(plan));
  const form=current.nextElementSibling;
  current.remove();
  form.newPlanDraft=current;
  form.editingPlan=plan;
  syncAccountRows(form);
  suggestAccounts(form);
  updatePlanTime(form);
  form.elements.anchor.focus();
}
function finishPlanEdit(form,updated) {
  form.replaceWith(form.newPlanDraft);
  const list=page.querySelector('#plan-list') ?? savedPlanList?.list;
  const row=findPlanRow(list,form.editingPlan);
  if (row && updated) row.outerHTML=planRow(updated);
  if (form.newPlanDraft.isConnected) findPlanRow(list,form.editingPlan)?.querySelector('[data-ui="plan-edit"]').focus();
}
async function confirmPlanDelete(control) {
  const plan=await selectedPlan(control);
  if (!plan) return;
  const summary=fields([['归属公司',companies[plan.company]],['主播',plan.anchor],['抖音号',plan.douyinId],
    ['直播时间',planTime.format(new Date(plan.startsAt))+' 至 '+planTime.format(new Date(plan.endsAt))],['投放户',plan.accountIds.join('、')]]);
  confirmAction('plan-delete-form','删除场次配置',summary+
    '<p>确认后，此场次将从已配置场次和直播投流台移除，并停止排期采样。已采集的历史记录将保留。</p>','确认删除',true);
  dialogBody.querySelector('#plan-delete-form').plan=plan;
}
async function deletePlan(form) {
  const {plan}=form;
  await request('/api/plans/'+encodeURIComponent(plan.id)+'/delete',{company:plan.company,revision:plan.revision},undefined,plan.company);
  if (dialog.open && dialogBody.contains(form)) dialog.close();
  removePlanFromPage(plan);
  message('场次配置已删除');
}
function discardPlanEdits(matches) {
  for (const panel of new Set([page.querySelector('#plan-panel'),...planDrafts.values()])) {
    const editor=panel?.querySelector('#plan-form');
    if (editor?.editingPlan && matches(editor.editingPlan)) editor.replaceWith(editor.newPlanDraft);
  }
}
function removePlanFromPage(plan) {
  discardPlanEdits(edit=>edit.id===plan.id && edit.company===plan.company);
  for (const list of new Set([page.querySelector('#plan-list'),savedPlanList?.list])) {
    const row=findPlanRow(list,plan);
    if (!row) continue;
    const adjacent=row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    if (!list.querySelector('tbody tr')) list.querySelector('.plan-rows').innerHTML=empty('暂无已配置场次');
    if (list.isConnected) (adjacent?.querySelector('button') ?? page.querySelector('#plan-form input[name="anchor"]'))?.focus();
  }
}
async function savePlan(form,data) {
  const accountIds=data.getAll('accountId');
  if (new Set(accountIds).size!==accountIds.length) throw new Error('同一场直播的投放户不能重复。');
  const {start,end}=updatePlanTime(form);
  if (!form.reportValidity()) return;
  const fields=form.querySelector('fieldset');
  fields.disabled=true;
  try {
    const editing=form.editingPlan,owner=editing?.company ?? data.get('company');
    const path=editing?'/api/plans/'+encodeURIComponent(editing.id):'/api/plans';
    const {plan}=await request(path,{company:owner,id:form.dataset.id,...(editing?{revision:editing.revision}:{autoCollect:true,capturePolicy:'scheduled'}),
      anchor:data.get('anchor').trim(),douyinId:data.get('douyinId').trim(),
      accountIds,startsAt:start.toISOString(),endsAt:end.toISOString()},undefined,owner);
    if (editing) {
      finishPlanEdit(form,plan);
      message('直播场次已更新');
      return;
    }
    form.reset();
    form.elements.company.value=owner;
    suggestAccounts(form);
    updatePlanTime(form);
    form.dataset.id=crypto.randomUUID();
    form.querySelector('.plan-account-list').innerHTML=planAccountRow();
    syncAccountRows(form);
    message('直播场次已保存，按排期自动采集。');
    const list=document.querySelector('#plan-list');
    if (list) await loadPlans(list);
  } finally { fields.disabled=false; }
}
const broadcastLabels = liveWall.broadcastLabels ?? {upcoming:'待开播',live:'开播中'};
function liveStatus(plan) {
  const {status,label,note}=liveWall.liveBroadcast?.(plan) ?? {status:plan.status,label:broadcastLabels[plan.status]};
  const badge=label?pill(label,status==='live'?'green':'amber'):'';
  return badge+(note?`<span class="meta live-broadcast-source">${es(note)}</span>`:'');
}
function liveUnits(value) {
  return real(value)?count(value):'待盘点';
}
function liveSchedule(plan) {
  const start=planTime.format(new Date(plan.startsAt)), end=planTime.format(new Date(plan.endsAt));
  return `<time datetime="${es(plan.startsAt)}">${es(start)}</time><span class="meta">至 <time datetime="${es(plan.endsAt)}">${es(end)}</time>${plan.status==='ended'?' · 排期已结束':''}</span>`;
}
function liveMonitor(plan,accountId=plan.accountIds[0]) {
  return snapshots.get(plan.company || company)?.sessions.find(s=>s.planId===plan.id && s.accountId===accountId);
}
function liveAdAvailability(plan) {
  if (!['enabledAds','scheduled'].includes(plan.capturePolicy)) return '';
  const accountState=new Map((plan.scheduledCapture?.accounts ?? []).map(row=>[row.accountId,row]));
  const labels={enabled:'有开启广告',disabled:'广告均未开启',unknown:'广告开关待核实'};
  const entries=plan.accountIds.map(id=>{
    const row=accountState.get(id),checks=row?.adAvailability;
    const label=labels[checks?.status] ?? labels.unknown;
    const readAt=real(checks?.readAt)?` · ${dailyTime.format(checks.readAt)} 检查`:' · 等待首次检查';
    return `<li${checks?.reason?` title="${es(checks.reason)}"`:''}><b>户号 ${es(id)}</b> · ${es(row?.collectionConflict?'归属冲突，已暂停读取':label+readAt)}</li>`;
  });
  if (entries.length===1) return `<ul class="live-availability meta" aria-label="投放户广告开关">${entries[0]}</ul>`;
  const enabled=plan.accountIds.filter(id=>accountState.get(id)?.adAvailability?.status==='enabled').length;
  const disabled=plan.accountIds.filter(id=>accountState.get(id)?.adAvailability?.status==='disabled').length;
  const unknown=entries.length-enabled-disabled;
  const summary=[enabled && enabled+' 户有开启广告',disabled && disabled+' 户广告均未开启',unknown && unknown+' 户待核实'].filter(Boolean).join(' · ');
  return `<details class="live-availability meta"><summary>${es(summary)}</summary><ul aria-label="投放户广告开关">${entries.join('')}</ul></details>`;
}
function liveSampleNote(plan) {
  const account=plan.accounts?.length===1?plan.accounts[0]:plan;
  if (plan.status==='upcoming' && !['enabledAds','scheduled'].includes(plan.capturePolicy)) return plan.scheduledCapture?.enabled?
    (plan.adActivity?'等待排期或已核实的广告活动':'开播后自动采样'):'';
  if (plan.scheduledCapture?.enabled) {
    const accounts=plan.scheduledCapture.accounts.filter(row=>!account.accountId || row.accountId===account.accountId);
    const statuses={pending:'等待读取',reading:'正在读取',missed:'排期内未采集',ok:'已采样',partial:'部分读取',empty:'平台无数据',
      error:'读取失败',forbidden:'账户授权失效',unverified:'报表授权待复核',conflict:'归属冲突，已暂停读取'};
    const counts=new Map();
    let retryAt=Infinity;
    for (const row of accounts) {
      let status=row.status;
      if (row.authorizationStatus==='unverified') {
        status='unverified';
        if (real(row.nextAt) && row.nextAt>Date.now()) retryAt=Math.min(retryAt,row.nextAt);
      } else if (row.collectionConflict && status!=='forbidden') status='conflict';
      counts.set(status,(counts.get(status) ?? 0)+1);
    }
    const result=[...counts].map(([key,n])=>(statuses[key] ?? '状态未知')+(accounts.length>1?' '+n+' 户':'')).join('、');
    const label=plan.capturePolicy==='enabledAds'?'按广告状态自动采样':
      plan.capturePolicy==='scheduled' && Date.now()<Date.parse(plan.startsAt)?'排期开播前检查广告开关':'排期自动采样';
    const retry=Number.isFinite(retryAt)?' · 下次复核 '+dailyTime.format(retryAt):'';
    return `${label} · ${result || '暂无记录'}${retry}`;
  }
  const measured=real(account.spendFen) && real(account.orders);
  if (plan.accountIds.length>1 && !account.accountId) return measured?'各户监控增量合计':'各户可比数据尚不齐全';
  const monitor=liveMonitor(plan,account.accountId);
  if (account.apiReading?.status==='error') return '本轮 API 读取失败，请查看投放总览';
  if (account.apiReading?.status==='partial') return '本轮 API 部分读取成功，请在投放总览查看各版及缺失的报表';
  if (account.apiReading?.status==='empty') return '本轮 API 报表无数据';
  if (account.apiReading?.status==='ok') return '已取得 API 账户、广告及素材报表';
  if (apiSession(monitor)) return 'API '+(monitor.blocked?'采样已阻塞':active(monitor)?'采样中':'监控已结束')+' · 在投放总览查看报表';
  if (monitor?.blocked) return '监控已阻塞，请查看投放总览';
  const status=account.collectionStatus ?? plan.collectionStatus ?? (account.projectDaily ?? plan.projectDaily)?.collectionStatus;
  const problem=status && !['baseline','unchanged','ok'].includes(status);
  if (active(monitor)) {
    const interval=real(monitor.intervalSec)?` · 每 ${count(monitor.intervalSec)} 秒`:'';
    const note=plan.status==='ended'?'排期后数据不计入本场':problem?'采样异常，请查看投放总览':
      !measured?'等待可比采样':!real(account.spendRateFenPerMinute)?'等待可比速率':'';
    return `监控中${interval}${note?' · '+note:''}`;
  }
  if (monitor?.status==='closing' || monitor?.status==='ending') return sessionTitles[monitor.status];
  if (problem) return '采样异常，请查看投放总览';
  if (monitor) return status==='baseline'?'监控已停止 · 仅基线，无可比增量':
    measured?'监控已停止 · 历史增量':'监控已停止 · 缺少可比采样';
  if (measured || plan.projectDaily) return '已存采样 · 监控状态待核实';
  return plan.status==='live' && state?'未开始本场监控':'暂无本场可比采样';
}
const dailyTime = new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function dailyFigures(data,lastLabel,lastValue) {
  const metrics=[['消耗',money(data?.spendFen)],['展示数',count(data?.impressions)],
    ['点击数',count(data?.clicks)],[lastLabel,count(lastValue)]];
  return `<dl>${metrics.map(([label,value])=>`<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}
function liveSummaryRows(plan) {
  if (plan.unitInventoryVersion===3 && plan.aggregationRows) return plan.aggregationRows;
  if (liveWall.inventoryNotes && liveWall.livePlanRows) return liveWall.livePlanRows(plan);
  // During a static asset update the previous wall module can still be cached.
  const unknown={unitLabel:'待核实',statusText:'暂无分版数据'};
  const old=plan.aggregationRows ?? {};
  const total={...plan,...old.total,accountCount:plan.accountIds.length,
    unitLabel:plan.unitInventoryVersion===3?liveUnits(plan.unitCount):'待核实'};
  return {total,marketing:old.marketing ?? unknown,standard:{...old.standard,...unknown}};
}
function liveUnitText(row) {
  return row.unitLabel || count(row.unitCount);
}
const todaySpendHint='北京时间今天 0 点起的当日报表累计消耗，以最近一次采样为准。';
const costPerOrderHint='按同一数据来源、同一可比采样窗口的新增消耗和新增归因付费次数计算。';
function evidenceStart(at,label) {
  return label+' '+(real(at)?dailyTime.format(at):'待核');
}
function coverageNote(evidence,compact=false) {
  if (!evidence) return '';
  const text=liveWall.coverageText?.(evidence) || (evidence.complete===true?'覆盖完整':'部分覆盖');
  const gaps=(evidence.gaps || []).map(g=>es(g).replace(/\d{6,}/gu,id=>`<bdi class="live-evidence-id">${id}</bdi>`));
  const info=es(evidenceStart(evidence.asOf,'读数截至'))+(gaps.length?'<br>'+gaps.join('<br>'):'');
  if (compact) {
    const summary=evidence.complete!==true?(evidence.complete===false?'部分覆盖':'覆盖待核')+' · 限制放量':evidence.fresh!==true?'时效待核 · 限制放量':'覆盖完整 · 查看依据';
    return `<details class="meta live-coverage"><summary>${summary}</summary><p>${es(text)}${gaps.length?' · '+gaps.length+' 项缺口':''}<br>${info}</p></details>`;
  }
  return `<p class="meta live-evidence-note">${es(text)} · ${info}</p>`;
}
function handoffSummary(plan) {
  const s=plan.handoffSummary;
  if (!s) return '';
  const facts=[s.latestAt && '最近交接 '+time(s.latestAt,true),s.pendingCount && '未决指令 '+count(s.pendingCount)+' 笔',
    s.blockedCount && '后台阻塞 '+count(s.blockedCount)+' 户'].filter(Boolean);
  return facts.length?`<p class="meta live-evidence-note">${es(facts.join(' · '))}</p>`:'';
}
function liveMetricCells(row,todaySpend,planStatus,edition,evidence,hasEvidence) {
  const rate=row.spendRateFenPerMinute;
  const inventory=liveWall.inventoryNotes?.(row);
  const detail=[inventory?.counts,inventory?.sources].filter(Boolean).join('。');
  const measured=real(rate) && rate>=0;
  let rateText;
  if (measured) {
    rateText=liveWall.liveRateText?.(rate) ?? (rate>0 && rate<1?'<0.01':moneyFormat.format(rate/100));
  } else {
    rateText=liveWall.liveRateHint?.(row,planStatus) || row.rateReason ||
      (['baseline','pending','reading'].includes(row.statusKey)?'等待两次可比采样':'暂无可比读数');
  }
  const start=(at,label)=>evidence?`<span class="meta live-baseline">${es(evidenceStart(at,label))}</span>`:'';
  return `<td class="num" title="${todaySpendHint}">${money(hasEvidence?evidence?.todaySpendFen:todaySpend)}</td>
    <td class="num">${money(evidence?.observedSpendFen)}${start(evidence?.from,'观测起算')}</td>
    <td class="num">${money(evidence?.managedSpendFen)}${start(evidence?.managedFrom,'接管')}</td>
    <td class="num live-rate${measured?'':' muted'}">${es(rateText)}</td><td class="num">${count(row.orders)}</td>
    <td class="num" title="${costPerOrderHint}">${money(row.costPerOrderFen)}</td><td class="num">${count(row.accountCount)}</td>
    <td class="num live-inventory"${detail?` title="${es(detail)}"`:''}>${es(liveUnitText(row))}${edition==='standard' && row.inventoryIssue?`<span class="meta">${es(row.inventoryIssue)}</span>`:''}${edition==='standard' && inventory?.counts?`<details class="meta live-inventory-detail"><summary>盘点明细</summary><span>${es(inventory.counts)}</span></details>`:''}</td>`;
}
function withManualMonitorRate(plan) {
  const owner=plan.company;
  return liveWall.liveManualRateFallback?.(plan,snapshots.get(owner),owner) ?? plan;
}
function livePlanModes(plan) {
  const ai=plan.aiMode;
  if (!Object.hasOwn(modeTitles,ai?.mode) || typeof ai.revision!=='string') return '<span class="meta live-mode-help">当前后台未提供排期 AI 模式。</span>';
  const scope=`data-company="${es(plan.company)}" data-plan="${es(plan.id)}"`;
  const partial=ai.scheduledClosing===true?'预约关停处理中，可关闭 AI 停止后续点击':'本场 AI 状态或预约须逐户核对。';
  return `<div class="live-mode"><div class="mode-choices" role="group" aria-label="本场 AI 模式">${['observe','suggest','auto'].map(mode=>
    button(modeTitles[mode],'plan-mode',`${scope} data-value="${mode}" aria-pressed="${!ai.partial && ai.mode===mode}"`,'small',
      mode==='observe'?ai.mode==='observe' && !ai.partial:!ai.canConfigure)).join('')}</div>${ai.partial?`<span class="meta live-mode-help">${partial}</span>`:''}</div>`;
}
function livePlanGroup(plan) {
  plan=withManualMonitorRate(plan);
  const rows=liveSummaryRows(plan),note=liveSampleNote(plan);
  const today=liveWall.liveTodaySpend?.(plan);
  const editions=['marketing','standard'].map(edition=>{
    const row=rows[edition],label=editionLabels[edition];
    const reading=row.statusText && row.statusKey!=='upcoming'
      ? `<span class="meta" data-status="${es(row.statusKey)}">${es(row.statusText)}</span>`:'';
    return `<tr class="live-edition"><th scope="row">${es(label)}${reading}</th><td></td><td></td>
      ${liveMetricCells(row,today?.[edition],plan.status,edition,plan.evidence?.versions?.[edition],Boolean(plan.evidence))}</tr>`;
  });
  return `<tbody aria-label="${es(companies[plan.company])} · ${es(plan.anchor)} · ${es(plan.douyinId)}">
    <tr class="live-total"><th scope="row" class="cell-name"><div class="live-identity">${es(plan.anchor)}<span class="meta">${es(companies[plan.company])} · <b>合计</b></span></div>
    <div class="live-mode-controls">${livePlanModes(plan)}${handoffSummary(plan)}</div></th>
    <td class="live-handle">${es(plan.douyinId)}</td><td class="live-period">${liveSchedule(plan)}${note?`<span class="meta live-sample-note">${es(note)}</span>`:''}${liveAdAvailability(plan)}${coverageNote(plan.evidence,true)}</td>
    <td class="live-status" rowspan="3">${liveStatus(plan) || '—'}</td>${liveMetricCells(rows.total,today?.total,plan.status,null,plan.evidence,Boolean(plan.evidence))}
    <td class="live-action" rowspan="3"><a class="btn small" href="${es(planHref(plan))}" aria-label="${es(plan.anchor)}的大屏详情">大屏详情</a></td></tr>
    ${editions.join('')}</tbody>`;
}
function liveRows(plans) {
  if (!plans.length) return empty('暂无直播场次','在「新建投放」保存直播排期后，即可在这里查看。','<a class="btn" href="#new-delivery">新建投放</a>');
  return `<p class="meta live-swipe-note">左右滑动表格查看消耗、分版指标和大屏入口。</p><div class="table-wrap live-list" role="region" aria-label="直播排期分版指标" tabindex="0">
    <table class="live-table" aria-label="直播投流台分版指标"><thead><tr>
    <th scope="col">主播 / 版本</th><th scope="col">抖音号</th><th scope="col">直播排期</th><th scope="col">状态</th>
    <th scope="col" class="num" title="${todaySpendHint}">今日账户消耗</th><th scope="col" class="num">本场观测增量</th><th scope="col" class="num">AI 接管以来增量</th>
    <th scope="col" class="num">消耗速率 <span class="th-unit">元/分钟</span></th><th scope="col" class="num">本场新增付费</th>
    <th scope="col" class="num" title="${costPerOrderHint}">每单成本</th><th scope="col" class="num">投放户</th><th scope="col" class="num">投放单元</th><th scope="col" class="live-action">操作</th>
    </tr></thead>${plans.map(livePlanGroup).join('')}</table></div>
    <p class="meta scroll-note">今日账户消耗从北京时间今天 0 点累计。本场观测增量从保存排期后的首个有效基线起算，可包含预定开播前的消耗。AI 接管以来增量单独起算。每单成本使用同一来源、同一可比窗口的新增消耗和归因付费。缺数或零付费时，成本显示 —。</p>`;
}
function liveDetail(plan) {
  return liveWall.renderLiveWall(withManualMonitorRate(plan),{fullscreen:document.fullscreenEnabled,
    ...liveView?.managedDetail,controls:'<div class="live-wall-controls">'+livePlanModes(plan)+
      (plan.evidence?button('查看本场授权','plan-permissions','','small')+button('结束托管','plan-handoff','','small'):'')+liveAdAvailability(plan)+'</div>'+
      (plan.managedDeliveryFull===true?'<div class="delivery-toolbar" role="group" aria-label="本场运营">'+Object.entries(deliveryTools)
        .filter(([key])=>key!=='opening' || plan.openingReadiness===true).map(([key,title])=>button(title,'plan-delivery','data-tool="'+key+'"','small')).join('')+'</div>':'')});
}
function renderLiveView() {
  if (liveView?.root.isConnected) {
    if (liveView.plan && updateLiveHtml(liveView.root.querySelector('.live-content'),liveDetail(liveView.plan))) {
      syncLiveRefreshControl(liveView);
    }
    return;
  }
  const refreshButton=button('刷新数据','live-refresh','','small');
  const head=livePlanId?'':heading('直播投流台','排期时间按本机时区显示。开播状态旁标有排期或广告活动依据。',
      refreshButton+'<a class="btn primary" href="#new-delivery">新建投放</a>');
  page.innerHTML=`${head}<div id="live-plan-view" class="${livePlanId?'':'card panel'}">
    <div class="live-content"></div><div class="live-pagination tools"></div>
    <div class="live-feedback" role="status" aria-live="polite">正在读取直播场次…</div></div>`;
  const status=document.createElement('span');
  status.className='live-refresh-status';
  status.id='live-refresh-status';
  status.setAttribute('role','status');
  status.setAttribute('aria-live','polite');
  status.setAttribute('aria-atomic','true');
  liveView={id:livePlanId,company,route:routeReads.signal,root:page.querySelector('#live-plan-view'),plan:null,status,pending:false};
  syncLiveRefreshControl(liveView);
  renderChart();
  void loadLiveView();
}
// The supplementary reads only change these two panels. Keep the header in the DOM
// so an arriving read cannot detach the operator's button between press and release.
function updateManagedDetail(element,html) {
  if(!element.querySelector('.delivery-toolbar'))return updateLiveHtml(element,html);
  const next=document.createElement('template');next.innerHTML=html;
  const pairs=['.lw-center','.lw-logs'].map(sel=>[element.querySelector(sel),next.content.querySelector(sel)]);
  if(pairs.some(([old,row])=>!old||!row))return updateLiveHtml(element,html);
  let changed=false;
  for(const [old,row] of pairs) if(old._liveHtml!==row.innerHTML)changed=updateLiveHtml(old,row.innerHTML)||changed;
  element._liveHtml=html;return changed;
}
function updateLiveHtml(element,html) {
  if (element._liveHtml===html) return false;
  const scrollables='.table-wrap,.lw-scroll';
  const scrollers=[...element.querySelectorAll(scrollables)];
  const offsets=scrollers.map(el=>[el.scrollLeft,el.scrollTop]);
  const {scrollX,scrollY}=window;
  const focused=element.contains(document.activeElement)?document.activeElement:null;
  const expanded=element.querySelector('details.live-availability')?.open;
  const openDetails=new Set([...element.querySelectorAll('details[data-preserve][open]')].map(d=>d.dataset.preserve));
  const scrollerIndex=scrollers.indexOf(focused);
  element.innerHTML=html;
  if (expanded) element.querySelector('details.live-availability')?.setAttribute('open','');
  for (const d of element.querySelectorAll('details[data-preserve]')) if (openDetails.has(d.dataset.preserve)) d.open=true;
  element._liveHtml=html;
  const updated=element.querySelectorAll(scrollables);
  updated.forEach((el,i)=>{
    if (offsets[i]) el.scrollTo(...offsets[i]);
  });
  if (focused) {
    let match=updated[scrollerIndex];
    if (focused.matches('button[data-ui]')) {
      match=[...element.querySelectorAll('button[data-ui]')].find(el=>
        Object.entries(focused.dataset).every(([key,value])=>el.dataset[key]===value));
    } else if (focused.matches('a[href]')) {
      const links=[...element.querySelectorAll('a[href]')].filter(el=>el.href===focused.href);
      match=links.find(el=>el.getAttribute('aria-label')===focused.getAttribute('aria-label')) ?? links[0];
    } else if (focused.matches('details[data-preserve] > summary')) {
      match=[...element.querySelectorAll('details[data-preserve]')].find(d=>d.dataset.preserve===focused.parentElement?.dataset.preserve)?.querySelector('summary');
    }
    match?.focus({preventScroll:true});
  }
  if (window.scrollX!==scrollX || window.scrollY!==scrollY) window.scrollTo(scrollX,scrollY);
  return true;
}
function syncLiveRefreshControl(view) {
  const control=page.querySelector('button[data-ui="live-refresh"]');
  if (!control) {
    if (!view.status.isConnected) view.root.prepend(view.status);
    return;
  }
  if (control.nextElementSibling!==view.status) control.after(view.status);
  control.setAttribute('aria-describedby',view.status.id);
  const busy=view.status.dataset.phase==='busy';
  control.setAttribute('aria-busy',String(busy));
  control.setAttribute('aria-disabled',String(busy));
}
function liveRefreshStatus(view,phase,text) {
  view.status.dataset.phase=phase;
  view.status.textContent=text;
  syncLiveRefreshControl(view);
}
function updateLiveList(element,html) {
  if (element._liveHtml===html) return false;
  const table=element.querySelector('.live-table');
  if (!table) return updateLiveHtml(element,html);
  const incoming=document.createElement('template');
  incoming.innerHTML=html;
  const next=incoming.content.querySelector('.live-table');
  if (!next) return updateLiveHtml(element,html);
  // Preserve a plan's link (including focus and an in-progress pointer press)
  // when new sampling evidence changes its cells or another company adds a row.
  const planLink=group=>group.querySelector('.live-action a');
  const existing=new Map([...table.tBodies].map(group=>[planLink(group).getAttribute('href'),group]));
  for (const [index,group] of Array.from(next.tBodies).entries()) {
    const link=planLink(group),key=link.getAttribute('href');
    let current=existing.get(key);
    if (current) {
      existing.delete(key);
      current.setAttribute('aria-label',group.getAttribute('aria-label'));
      for (const [rowIndex,row] of Array.from(group.rows).entries()) {
        for (const [column,cell] of Array.from(row.cells).entries()) {
          const old=current.rows[rowIndex].cells[column];
          if (cell.classList.contains('live-action')) {
            planLink(current).setAttribute('aria-label',link.getAttribute('aria-label'));
          } else if (cell.classList.contains('cell-name')) {
            const identity=cell.querySelector('.live-identity'),oldIdentity=old.querySelector('.live-identity');
            if (!oldIdentity.isEqualNode(identity)) oldIdentity.replaceWith(identity);
            updateLiveHtml(old.querySelector('.live-mode-controls'),cell.querySelector('.live-mode-controls').innerHTML);
          } else {
            for (const d of old.querySelectorAll('details[open]')) {
              for (const candidate of cell.querySelectorAll('details')) if (candidate.className===d.className) candidate.open=true;
            }
            if (!old.isEqualNode(cell)) old.replaceWith(cell);
          }
        }
      }
    } else current=group;
    const before=table.tBodies[index] ?? null;
    if (before!==current) {
      if (current.parentNode===table && table.moveBefore) table.moveBefore(current,before);
      else table.insertBefore(current,before);
    }
  }
  for (const group of existing.values()) group.remove();
  element._liveHtml=html;
  return true;
}
function displayLiveBatch(view,index,batch) {
  view.listIndex=livePageIndex=index;
  view.batch=batch;
  liveCursors=liveCursors.slice(0,index+1);
  if (batch.nextBefore!=null) liveCursors.push(batch.nextBefore);
  const pager=index>0 || batch.nextBefore!=null
    ? button('上一页','live-page',`data-index="${index-1}"`,'small',index===0)+
      `<span class="meta">第 ${index+1} 页</span>`+button('下一页','live-page',`data-index="${index+1}"`,'small',batch.nextBefore==null)
    : '';
  const html=!batch.plans.length && batch.errors.length?empty('本页尚无可显示的数据'):liveRows(batch.plans);
  const changed=updateLiveList(view.root.querySelector('.live-content'),html);
  return updateLiveHtml(view.root.querySelector('.live-pagination'),pager) || changed;
}
async function loadLiveView(index=livePageIndex,manual=false) {
  const view=liveView;
  if (!view || !view.root.isConnected || (!view.id && liveCursors[index]===undefined)) return;
  const busy=view.status.dataset.phase==='busy';
  if (manual && busy) return;
  const report=manual || (busy && view.targetIndex===index);
  view.controller?.abort();
  clearTimeout(view.refreshTimer);
  const controller=new AbortController(), routeSignal=routeReads.signal, feedback=view.root.querySelector('.live-feedback');
  const current=()=>view===liveView && view.root.isConnected && view.controller===controller && !routeSignal.aborted;
  view.controller=controller;
  if (manual) {
    view.clickedAt=performance.now();
    liveRefreshStatus(view,'busy','正在刷新…');
  } else if (view.targetIndex!==index) liveRefreshStatus(view,'','');
  view.targetIndex=index;
  view.pending=true;
  function completed(phase,label,note='') {
    if (!report) {
      if (phase!=='success' && view.status.textContent) liveRefreshStatus(view,'','');
      return;
    }
    const text=label+' · '+dailyTime.format(Date.now())+(note?' · '+note:'');
    // Apply the response immediately. Only the visual loading cue has a minimum duration.
    const publish=()=>{if (current()) liveRefreshStatus(view,phase,text);};
    const remaining=320-(performance.now()-view.clickedAt);
    if (remaining>0) view.refreshTimer=setTimeout(publish,remaining);
    else publish();
  }
  try {
    if (view.id && !pathCompany()) {
      const owners=Object.keys(companies);
      const results=await Promise.allSettled(owners.map(owner=>request('/api/live-plans/'+encodeURIComponent(view.id),undefined,controller.signal,owner)));
      if (!current()) return;
      const matching=owners.filter((owner,i)=>results[i].status==='fulfilled' && results[i].value.plan?.id===view.id);
      const unavailable=results.find(result=>result.status==='rejected' && result.reason.status!==404);
      if (matching.length===1 && !unavailable) {
        history.replaceState(history.state,'',planHref({company:matching[0],id:view.id}));
        liveView=null;
        routeChanged();
        return;
      }
      if (!matching.length) throw new Error(unavailable?.reason.message || '两家公司均未找到此排期');
      feedback.innerHTML='请按归属打开排期。 '+matching.map(owner=>`<a class="btn small" href="${es(planHref({company:owner,id:view.id}))}">${es(companies[owner])}</a>`).join(' ');
      completed('warning','待确认排期归属',unavailable?'部分公司读取失败':'请选择公司');
      return;
    }
    const previous=view.listIndex===index?view.batch:undefined;
    const cursors=liveCursors[index];
    const result=view.id
      ? await request('/api/live-plans/'+encodeURIComponent(view.id),undefined,controller.signal,view.company)
      : await planBatch('/api/live-plans',cursors,{signal:controller.signal,previous,onDenied(owner){
          if (!current() || !view.batch) return;
          // Remove this company's records as soon as access is denied, even while the other company is still reading.
          const next={...view.batch.nextBefore};
          delete next[owner];
          const warning=companies[owner]+'的排期访问权限已失效';
          displayLiveBatch(view,view.listIndex,{...view.batch,plans:view.batch.plans.filter(plan=>plan.company!==owner),
            nextBefore:Object.keys(next).length?next:null,errors:[warning]});
          feedback.textContent=warning;
        }});
    if (!current()) return;
    let changed;
    if (view.id) {
      if (result.plan?.id!==view.id) throw new Error('返回的直播场次与当前大屏不一致');
      if (!result.plan.evidence || JSON.stringify(result.plan.accountIds)!==JSON.stringify(view.plan?.accountIds)) view.managedDetail=null;
      view.plan={...result.plan,company:view.company};
      changed=updateLiveHtml(view.root.querySelector('.live-content'),liveDetail(view.plan));
      if (view.plan.evidence) {
        const plan=view.plan,read=part=>request(planPart(plan,part),undefined,controller.signal,plan.company);
        const [activity,handoff]=await Promise.allSettled([read('activity'),read('handoff')]);
        if (!current() || view.plan!==plan) return;
        const extra={};
        for (const [key,item] of [['activity',activity],['handoff',handoff]]) {
          if (item.status==='rejected') extra[key+'Error']=item.reason.message;
          else if (key==='activity'?validActivity(item.value,plan):validHandoff(item.value,plan)) extra[key]=item.value;
          else extra[key+'Error']='返回的排期或数据范围不符，请刷新核对';
        }
        view.managedDetail=extra;
        changed=updateManagedDetail(view.root.querySelector('.live-content'),liveDetail(plan)) || changed;
        result.errors=[extra.activityError,extra.handoffError].filter(Boolean);
      }
    } else {
      if (result.failedOwners.length===Object.keys(cursors).length ||
          (view.batch && !previous && result.errors.length && !result.deniedOwners.length)) {
        throw new Error(result.errors.join('；'));
      }
      changed=displayLiveBatch(view,index,result);
    }
    syncLiveRefreshControl(view);
    feedback.textContent=(result.errors || []).join('；');
    if (result.errors?.length) completed('warning','部分刷新',view.id?result.errors.join('；'):result.failedOwners.map(owner=>companies[owner]).join('、')+'读取失败');
    else completed('success','已刷新',changed?'':'当前页数据无变化');
  } catch (error) {
    if (current()) {
      if (view.id && (deniedPlanRead(error) || error.status===404)) {
        view.plan=null;
        view.managedDetail=null;
        if (dialog.open) dialog.close();
        updateLiveHtml(view.root.querySelector('.live-content'),'');
        syncLiveRefreshControl(view);
      }
      const back=view.id?'<a class="btn small" href="#live-plans">返回直播投流台</a> ':'';
      feedback.innerHTML=`${back}<span class="dialog-error">读取失败。${es(error.message)}</span> ${button('重试','live-retry',`data-index="${index}"`,'small')}`;
      completed('error','刷新失败',error.message);
    }
  } finally {
    if (view.controller===controller) view.pending=false;
  }
}
function effortLevels(model) {
  return Object.hasOwn(catalog.efforts,model) ? catalog.efforts[model] : [];
}
function canSaveModel(model) {
  if (!catalog.key || !catalog.models.includes(model)) return false;
  const unconfirmedSavedEffort=connectionSettings.settings?.model===model && connectionSettings.settings.reasoningEffort && !Object.hasOwn(catalog.efforts,model);
  return !unconfirmedSavedEffort;
}
function chosenEffort(model) {
  const saved=connectionSettings.settings?.model===model ? connectionSettings.settings.reasoningEffort || '' : '';
  const choice=effortDrafts.has(model) ? effortDrafts.get(model) : saved;
  return effortLevels(model).includes(choice) ? choice : '';
}
function effortOptions(model) {
  const chosen=chosenEffort(model);
  return '<option value="">模型默认</option>'+effortLevels(model).map(level=>
    `<option value="${es(level)}" ${level===chosen?'selected':''}>${es(level)}</option>`).join('');
}
function configureModelChoice(select) {
  const model=select.value, form=select.form, effort=form.elements.reasoningEffort;
  const levels=effortLevels(model);
  if (effortDrafts.has(model) && !levels.includes(effortDrafts.get(model))) {
    effortDrafts.set(model,'');
  } else if (model && model!==connectionSettings.settings?.model && !effortDrafts.has(model)) {
    effortDrafts.set(model,levels.includes(effort.value)?effort.value:'');
  }
  modelDraft=model;
  effort.innerHTML=effortOptions(model);
  effort.disabled=!levels.length;
  form.querySelector('[type="submit"]').disabled=!canSaveModel(model);
}
function settingsScreen() {
  const {connection,settings}=connectionSettings, current=settings.model;
  const models=catalog.models;
  const requested=modelDraft ?? current;
  const selection=models.includes(requested)?requested:'';
  const canSelect=Boolean(catalog.key && models.length);
  const account=typeof connection.account === 'string' ? connection.account : connection.account?.email || connection.account?.name || '';
  const authButton=connection.connected && !connection.sharing ? button('重新授权套餐使用权限','connect','','primary') + button('断开连接','disconnect','','small danger') : connection.connected ? button('断开连接','disconnect','','small danger') : button('使用 ChatGPT 继续','connect','','primary');
  const levels=effortLevels(selection);
  const selected=`<form id="model-form" class="inline-form model-settings">
    <label class="field">模型<select name="model" aria-label="分析模型" required ${!canSelect?'disabled':''}>
      <option value="">选择模型</option>${models.map(m=>`<option value="${es(m)}" ${m===selection?'selected':''}>${es(m)}</option>`).join('')}</select></label>
    <label class="field">推理强度<select name="reasoningEffort" ${!canSelect || !levels.length?'disabled':''}>${effortOptions(selection)}</select></label>
    <button type="submit" class="btn small" ${!canSaveModel(selection)?'disabled':''}>保存设置</button></form>`;
  const dataInfo=connection.sharing===true ? '已开启' : connection.sharing===false ? '已关闭' : '';
  return heading('连接与设置','本机工作台共用一个 ChatGPT 连接和默认分析模型')+
    `<div class="stack">${section('ChatGPT 连接','',`<div class="setting-row"><div><h3>${connection.connected?'ChatGPT 已连接':'连接 ChatGPT 账户'}</h3><p class="muted">${es(account || '后台分析使用此处连接的账户。')}</p></div><div class="tools">${authButton}</div></div><div class="setting-row"><div><h3>ChatGPT 用量</h3><p class="meta">进入 ChatGPT 设置后选择「用量」。</p></div><a href="https://chatgpt.com/#settings" target="_blank" rel="noopener noreferrer" class="btn small">查看 ChatGPT 用量 ↗</a></div>${connection.error?`<p class="alert">${es(detail(connection.error))}</p>`:''}`)}
    ${section('分析模型','模型用于有授权场次的后台分析',`<div class="setting-row"><div><h3>默认模型</h3><p class="meta">当前保存 ${es(current ? current+' · '+(settings.reasoningEffort || '模型默认') : '尚未设置')}</p></div>${selected}</div><div class="setting-row"><span class="${catalog.status==='failed'?'alert':'muted'}" role="status" aria-live="polite">${es(modelStatus())}</span>${button(catalog.status==='failed'?'重试读取模型':'刷新可用模型','models','','small',!catalog.key || catalog.status==='loading')}</div>`)}
    ${section('后台数据使用','',`<p>启用监控或托管时，后台按采样轮次发送场次目标、采集指标和必要的项目标识。API 场次使用账户累计与广告、素材报表。排期的 AI 授权在直播投流台管理。</p>${dataInfo?`<p class="meta">ChatGPT 套餐使用权限 ${dataInfo}</p>`:''}`)}</div>`;
}
function renderProjects(html) {
  const selector='.heading > .tools > [data-ui="session-report"]';
  const current=lastRoute===location.href?page.querySelector(selector):null;
  if (!current) {
    page.innerHTML=html;
    return;
  }
  const next=document.createElement('template');
  next.innerHTML=html;
  const replacement=next.content.querySelector(selector);
  if (!replacement || replacement.dataset.session!==current.dataset.session) {
    page.replaceChildren(next.content);
    return;
  }
  // Keep the report button in place while a same-scene refresh replaces its
  // surroundings. Removing it between pointerdown and pointerup loses the click.
  const header=current.closest('.heading'),newHeader=replacement.closest('.heading');
  const title=header.firstElementChild,newTitle=newHeader.firstElementChild;
  if (title.innerHTML!==newTitle.innerHTML) title.replaceWith(newTitle);
  let nextControl=current;
  for (const control of [...replacement.parentElement.children].slice(0,-1).reverse()) {
    const previous=nextControl.previousElementSibling;
    if (previous?.outerHTML===control.outerHTML) nextControl=previous;
    else {
      nextControl.before(control);
      nextControl=control;
    }
  }
  while (nextControl.previousElementSibling) nextControl.previousElementSibling.remove();
  newHeader.remove();
  for (const child of [...page.children]) if (child!==header) child.remove();
  page.append(next.content);
}
function render() {
  // Reuse formatters across rows while picking up system time-zone changes on each render.
  dateFormats.clear();
  syncNav();
  if (screen==='api-reports') {
    if (!closeReports) {
      renderedSettings='';
      const owner=pathCompany();
      const back=history.state?.returnHash;
      const returnLink=back?`<a class="btn" href="#${es(back)}">返回上一页</a>`:'';
      const header=heading('报表查询',owner?companies[owner]+' · 巨量引擎广告报表':'巨量引擎广告报表',returnLink+button('进入 AI 投手','api-operator','','primary'));
      if (!reportDrafts.has(owner)) reportDrafts.set(owner,{});
      closeReports=mountApiReports(page,{request,header,company:owner,section,money,count,es,editionLabels,draft:reportDrafts.get(owner)});
    }
    return;
  }
  const data=screen==='settings'?connectionSettings:state;
  if (!data && screen!=='new-delivery' && !(screen==='overview' && !currentId && overviewBatch?.plans.length)) {
    if (screen==='live-plans') renderLiveView();
    else page.innerHTML='<p class="muted">正在读取本机工作台…</p>';
    return;
  }
  const conn=document.querySelector('#connection-button');
  conn.classList.toggle('is-on',Boolean(data?.connection?.connected));
  conn.innerHTML=`<span class="status-dot"></span>${data?.connection?.connected?'ChatGPT 已连接':'连接 ChatGPT'}`;
  if (screen==='settings') {
    const signature=JSON.stringify([data.connection,data.settings,catalog]);
    if (signature===renderedSettings && page.querySelector('#model-form')) return;
    renderedSettings=signature;
  } else {
    renderedSettings='';
  }
  if (screen==='live-plans') return renderLiveView();
  // Keep unsaved fields and keyboard focus intact during dashboard polling.
  if (screen==='new-delivery' && page.querySelector('#plan-form')) {
    suggestAccounts(page.querySelector('#plan-form'));
    return;
  }
  const focusedMode=page.contains(document.activeElement) && document.activeElement?.matches('button[data-ui="mode"]')
    ? document.activeElement.dataset : null;
  const plans=screen==='overview'?overviewPlans():[];
  if (screen==='projects') renderProjects(projectScreen());
  else page.innerHTML=screen==='overview'?overview(currentId?[]:plans):
    ({'new-delivery':planScreen,activity:activityScreen,history:historyScreen,settings:settingsScreen})[screen]();
  if (focusedMode) [...page.querySelectorAll('button[data-ui="mode"]')].find(control=>
    control.dataset.value===focusedMode.value && control.dataset.session===focusedMode.session)?.focus({preventScroll:true});
  if (screen==='new-delivery') {
    const old=planDrafts.get(pathCompany());
    if (old) page.querySelector('#plan-panel').replaceWith(old);
    const form=page.querySelector('#plan-form');
    syncAccountRows(form);
    suggestAccounts(form);
    updatePlanTime(form);
    const list=page.querySelector('#plan-list');
    if (savedPlanList?.owner===pathCompany()) list.replaceWith(savedPlanList.list);
    else void loadPlans(list);
    savedPlanList=null;
  }
  if (['overview','projects','activity'].includes(screen)) {
    const items=workspaceSessions();
    if (items.length && (items.length>1 || !session() || plans.length)) {
      const selectedId=plans.length?currentId:session()?.id;
      const options=items.map(s=>{
        const url=objectUrl(s.company,screen);
        url.searchParams.set('sessionId',s.id);
        const selected=s.company===company && s.id===selectedId;
        return `<option value="${es(url.href)}" ${selected?'selected':''}>${es(companies[s.company])} · ${es(s.anchor)} · ${es(s.accountId)} · ${es(time(s.createdAt,true,s.timeZone))}</option>`;
      });
      const root=new URL(location.href);
      root.searchParams.delete('sessionId');
      const prompt=screen==='overview'?`<option value="${es(root.href)}">当前排期</option>`:session()?'':'<option value="">请选择场次</option>';
      page.querySelector('.heading .tools').insertAdjacentHTML('afterbegin',`<label class="inline-form">查看场次<select name="workspaceSession">${prompt}${options.join('')}</select></label>`);
    }
  }
  if (['overview','projects','activity','history'].includes(screen)) {
    const notes=stateOwners().flatMap(owner=>{
      const reason=snapshots.get(owner)?.historyUnavailable;
      return reason?['<p class="meta" role="status">'+es(companies[owner]+' · '+reason)+'</p>']:[];
    });
    if (notes.length) page.querySelector('.heading').insertAdjacentHTML('afterend',notes.join(''));
  }
  if (session()?.historical && ['overview','projects','activity'].includes(screen) && (currentId || !plans.length)) {
    page.querySelector('.heading h1').insertAdjacentHTML('afterend','<span class="archive-status">历史场次 · 只读查看</span>');
  }
  renderChart();
}
function openDialog(title, body) {
  closeContextReport?.();
  closeContextReport=null;
  dialogBody.activityPage=null;
  document.querySelector('#dialog-title').textContent=title;
  dialogBody.innerHTML=body;
  if (!dialog.open) dialog.showModal();
}
async function openContextReport(anchor,context) {
  openDialog('场次 API 取数',`<p class="meta">${es(companies[company])} · ${es(anchor)} · 户号 ${es(context.advertiserId)} · 北京时间自然日报表</p><div data-context-report></div>`);
  const host=dialogBody.querySelector('[data-context-report]');
  closeContextReport=mountApiReports(host,{request,header:'',company,section,money,count,es,editionLabels,context});
}
dialog.addEventListener('close',()=>{
  if (!dialog.open && dialogBody.querySelector('[data-context-report]')) {
    closeContextReport?.();
    closeContextReport=null;
    dialogBody.replaceChildren();
  }
});
function form(id, contents, submit, danger=false) {
  return `<form id="${id}" class="form">${contents}<p class="dialog-error" role="alert" hidden></p><div class="dialog-actions">${button('取消','dismiss')}<button type="submit" class="btn ${danger?'danger':'primary'}">${es(submit)}</button></div></form>`;
}
function openSessionForm(accountId='') {
  const tz=Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const contents=`<label class="field">账户归属<select name="company" required><option value="">请选择</option>${companyOptions(pathCompany())}</select></label>`+
    '<label class="field">主播名称<input name="anchor" required maxlength="80" autocomplete="off"></label>'+
    `<label class="field">投放账户 ID<input name="accountId" required inputmode="numeric" pattern="[0-9]+" maxlength="64" autocomplete="off" value="${es(accountId)}"></label>`+
    '<p class="meta">API 每 60 秒读取两版报表；浏览器每轮结束后等 10 秒再采集智擎项目、标准版单元及素材。</p>'+
    `<label class="field">经营目标<input name="goal" required maxlength="180" placeholder="例如降低转化成本"></label>`+
    `<div class="form-pair"><label class="field">场次时区<input name="timeZone" value="${es(tz)}" required></label><label class="field">首单成本目标（元，可选）<input name="firstOrderCost" type="number" min="0.01" step="0.01" placeholder="未设置"></label></div>`+
    '<input type="hidden" name="mode" value="observe">'+modeButtons('observe',false,'start-mode')+
    '<p class="meta" data-mode-help></p>'+
    '<div class="mode-authorization">'+
    '<label class="field"><span data-project-label></span><textarea name="projectIds" rows="2" placeholder="每行一个，或用逗号分隔"></textarea></label>'+
    '<p class="meta" data-project-help></p><fieldset class="mode-directions" data-operation-grant hidden><legend>允许 AI 自动操作的方向</legend>'+
    operationDirections()+'</fieldset></div>'+
    consentField(false);
  openDialog('开始新场次',form('start-form',contents,'开始监控'));
  syncStartMode(dialogBody.querySelector('#start-form'));
}
function syncStartMode(start) {
  syncStartGrant(start);
  const owner=start.elements.company.value;
  const workspace=snapshots.get(owner);
  const ready=Boolean(workspace?.connection?.connected && workspace.connection.sharing && workspace.settings?.model);
  if (!ready) start.elements.mode.value='observe';
  const chosen=start.elements.mode.value;
  for (const control of start.querySelectorAll('button[data-ui="start-mode"]')) {
    control.setAttribute('aria-pressed',String(control.dataset.value===chosen));
    control.disabled=control.dataset.value!=='observe' && !ready;
  }
  start.querySelector('[data-mode-help]').textContent=!owner?'选择账户归属后可设置 AI 模式。':
    ready?modeDescriptions[chosen]:'持续采集。连接 ChatGPT 并选择模型后可启用监控或托管。';
  start.querySelector('[data-project-label]').textContent=chosen==='auto'?'授权操作的项目 ID':'人工管理的项目 ID（可选）';
  start.querySelector('[data-project-help]').textContent=chosen==='auto'?'填写已核实属于本户的智擎通投项目 ID。':'留空可采集全户数据。填写后可人工管理登记的智擎通投项目。';
  const grant=start.querySelector('[data-operation-grant]');
  grant.hidden=grant.disabled=chosen!=='auto';
  start.elements.projectIds.required=chosen==='auto';
  updateConsent();
}
function syncStartGrant(start) {
  const {company:owner,accountId,projectIds}=start.elements;
  const scope=JSON.stringify([owner.value,accountId.value.trim()]);
  const previous=start.dataset.grantScope;
  if (previous===scope) return false;
  start.dataset.grantScope=scope;
  start.dataset.grantRevision=String(Number(start.dataset.grantRevision ?? -1)+1);
  if (previous===undefined) return false;
  const checks=['allowEnable','allowPause','backgroundConsent','shareHistory','reviewConsent'].map(name=>start.elements[name]);
  const cleared=Boolean(projectIds.value || checks.some(input=>input.checked));
  projectIds.value='';
  for (const input of checks) input.checked=false;
  return cleared;
}
function conversationButton(s, label, style='') {
  if (!s || s.historical) return '';
  return button(s.aiOff===true?'查看本场问答记录':label,'ask','',s.aiOff===true?'':style);
}
function conversationTurn(turn) {
  const status=turn.status==='pending'?'正在分析…':'请求未完成，可重新发送问题。';
  return `<article class="item"><div class="item-top"><strong>${es(turn.question)}</strong><small>${es(time(turn.at,true))}</small></div>
    <p class="conversation-answer">${es(turn.answer || status)}</p><small class="meta">${es(turn.model)} · ${turn.roundId?'采样轮次 '+es(turn.roundId):'提问时暂无采样'}</small></article>`;
}
async function openConversation(s) {
  const {turns}=await request('/api/conversation?'+new URLSearchParams({sessionId:s.id}));
  const draft=['stopped','closed'].includes(s.status)?'请复盘本场，区分已验证的结果与仍需验证的假设，并拟定下场计划及复查条件。':'';
  const closed=s.aiOff===true;
  openDialog(closed?'本场问答记录':'与本场 AI 投手对话',`<p class="meta">${es(s.anchor)} · ${es(s.accountId)} · ${es(s.goal)}</p>
    <div class="conversation-log" aria-live="polite">${turns.map(conversationTurn).join('')}</div>
    ${closed?empty('本场 AI 已关闭',turns.length?'':'暂无已保存的问答。'):canAnalyze()?`<form class="form" id="conversation-form" data-sid="${es(s.id)}" data-history="${s.shareHistory===true}">
    <label class="field">想和投手讨论什么？<textarea name="question" maxlength="1600" required rows="3" placeholder="例如：这轮应该等转化回传，还是调整出价？">${es(draft)}</textarea></label>
    <p class="meta">发送将使用所连 ChatGPT 额度，并提供本次提问、近四轮对话、本场目标、最近两轮${apiSession(s)?' API 账户、广告与素材报表':'采样'}、最近判断${apiSession(s)?'':'与操作收据'}、本场复盘${s.shareHistory?'及已同意分享的历史复盘摘要':''}。答复仅作建议。</p>
    <p role="status" class="conversation-status"></p><div class="dialog-actions"><button class="btn primary" type="submit">发送给投手</button></div></form>`:
    empty('连接 ChatGPT 并选择模型后可提问','已保存的问答可继续查看。',button('连接与设置','settings'))}`);
  dialogBody.querySelector('.conversation-log')?.lastElementChild?.scrollIntoView({block:'nearest'});
}
async function sendQuestion(formElement) {
  const submit=formElement.querySelector('button[type="submit"]'), status=formElement.querySelector('.conversation-status');
  if (submit.disabled) return;
  const field=formElement.elements.question, question=field.value.trim();
  if (!question) {field.focus();return;}
  if (formElement.dataset.question!==question) {
    formElement.dataset.key=crypto.randomUUID();
    formElement.dataset.question=question;
  }
  submit.disabled=true;
  field.readOnly=true;
  status.textContent='投手正在读取本场证据…';
  try {
    const turn=await request('/api/conversation',{sessionId:formElement.dataset.sid,key:formElement.dataset.key,question,consent:true,includeHistory:formElement.dataset.history==='true'});
    if (!formElement.isConnected) return;
    const log=dialogBody.querySelector('.conversation-log');
    log.insertAdjacentHTML('beforeend',conversationTurn(turn));
    log.lastElementChild.scrollIntoView({block:'nearest'});
    field.value='';delete formElement.dataset.question;status.textContent='';
  } catch (error) {
    status.textContent=error.message;
    if (error.status) delete formElement.dataset.question;
  } finally {submit.disabled=false;field.readOnly=false;}
}
const modeDescriptions = {
  auto:'AI 分析本场数据，并按授权启停智擎项目。',
  suggest:'AI 分析本场数据并给出建议。',
  observe:'关闭本场 AI 分析、自动调控和提问，继续采集。',
};
function modeButtons(current, available, action, s=null) {
  return `<div class="mode-choices" role="group" aria-label="本场 AI 模式">${Object.entries(modeTitles).map(([id,label])=>button(label,action,
    `data-value="${id}" ${s?`data-session="${es(s.id)}"`:''} aria-pressed="${current===id}"`,'small',
    (id!=='observe' && !available) || (id==='auto' && apiSession(s)))).join('')}</div>`;
}
function sessionModePicker(s) {
  const help=apiSession(s)?'纯 API 场次支持监控和关闭。':!canAnalyze()?'连接 ChatGPT 并选择模型后可启用监控或托管。':'';
  return `<div class="session-modes">${modeButtons(currentAiMode(s),canAnalyze(),'mode',s)}${help?`<p class="meta">${es(help)}</p>`:''}</div>`;
}
function operationDirections() {
  return '<div class="tools"><label class="check"><input type="checkbox" name="allowEnable">允许开启</label><label class="check"><input type="checkbox" name="allowPause">允许暂停</label></div>';
}
function consentField(shareHistory,reviewConsent=false,backgroundConsent=false) {
  return '<label class="check" data-consent hidden><input type="checkbox" name="backgroundConsent" '+(backgroundConsent?'checked':'')+'><span></span></label>' +
    '<label class="check" data-history hidden><input type="checkbox" name="shareHistory" '+(shareHistory?'checked':'')+'><span>同时向模型提供同主播、同经营目标、同投放户的历史复盘摘要和版本。</span></label>' +
    '<label class="check" data-review hidden><input type="checkbox" name="reviewConsent" '+(reviewConsent?'checked':'')+'><span></span></label>';
}
function updateConsent({scheduled=false}={}) {
  const node=dialogBody.querySelector('[data-consent]');
  if (!node) return;
  const show=dialogBody.querySelector('[name=mode]')?.value !== 'observe';
  const start=dialogBody.querySelector('#start-form');
  const api=!start && !scheduled && apiSession(session());
  const dual=Boolean(scheduled || start || session()?.dualSource);
  const scope=start?'标准版和智擎版':editionText(session()?.reportEdition);
  node.querySelector('span').textContent=dual?'同意后台向所连 ChatGPT 账户发送本场经营目标、API 与浏览器的两版报表、项目、单元及素材标识、设置现值、指标和近期操作，供模型分析。':api?'同意后台向所连 ChatGPT 账户发送本场目标、'+scope+'的账户累计和广告与素材报表（含标识及指标），供模型逐轮分析。':'同意在后台向所连 ChatGPT 账户发送本场经营目标、采集范围内的项目、单元及素材标识、预算出价现值、指标和近期操作，供模型分析。';
  dialogBody.querySelector('[data-review] span').textContent=scheduled?'收场后，允许使用所选模型和 ChatGPT 额度分析本场采样、判断及收据，归档复盘和下场计划。':api?'收场后，允许使用所选模型和 ChatGPT 额度分析本场 API 采样与判断，归档一次复盘和下场计划。可在「判断与操作」撤回。':'收场入账后，允许使用所选模型和 ChatGPT 额度分析本场采样、判断及收据，归档一次复盘和下场计划。可在「判断与操作」撤回。';
  node.hidden=!show;
  dialogBody.querySelector('[data-history]').hidden=!show;
  dialogBody.querySelector('[data-review]').hidden=!show;
  node.querySelector('input').required=show;
  if (!show) node.querySelector('input').checked=false;
}
function modeDialog(s, mode) {
  const sameMode=currentAiMode(s)===mode;
  const grant=mode==='auto' && !hasOperationGrant(s);
  const candidates=state.managedCandidates || [];
  const title=sameMode?'本场'+modeTitles[mode]+'授权设置':'开启本场'+modeTitles[mode];
  const identity=`<p class="meta">${es(companies[company])} · ${es(s.anchor)} · 户号 ${es(s.accountId)}</p>`;
  if (grant && !candidates.length) {
    openDialog(title,identity+empty('等待本户智擎项目采样','完成有效采样后，可在这里勾选已核实的项目及允许的启停方向。',button('立即采样','sample','','small',Boolean(s.blocked))));
    dialog.querySelector('.close-button')?.focus();
    return;
  }
  const projectLabel=(id,name)=>name?`${name} · ${id}`:id;
  let permissions='';
  if (grant) {
    permissions=`<fieldset class="mode-authorization"><legend>授权本户已核实的智擎项目</legend><div class="mode-projects">${candidates.map(({id,name})=>
      `<label class="check"><input type="checkbox" name="projectIds" value="${es(id)}"><span>${es(projectLabel(id,name))}</span></label>`).join('')}</div>
      <fieldset class="mode-directions"><legend>允许 AI 自动操作的方向</legend>${operationDirections()}</fieldset></fieldset>`;
  } else if (mode==='auto') {
    const names=new Map(candidates.map(({id,name})=>[id,name]));
    permissions=`<div class="mode-authorization"><p class="meta">${es(authorized(s))}</p><ul class="mode-projects">${automaticProjects(s).map(id=>
      `<li>${es(projectLabel(id,names.get(id)))}</li>`).join('')}</ul></div>`;
  }
  openDialog(title,form('mode-form',identity+`<p>${es(modeDescriptions[mode])}</p><input type="hidden" name="mode" value="${mode}">`+
    permissions+consentField(s.shareHistory===true,state.aiReview?.status==='armed',sameMode && !grant),sameMode?'保存授权设置':'确认'+modeTitles[mode]));
  Object.assign(dialogBody.querySelector('#mode-form').dataset,{session:s.id,revision:s.revision,owner:company,grant:String(grant)});
  updateConsent();
  dialogBody.querySelector('input[type="checkbox"]')?.focus();
}
function manage(s) {
  const api=apiSession(s);
  const scope=[['主播',s.anchor],['投放账户',s.accountId],['采样来源',sourceText(s)],['AI 模式',modeTitle(s)]];
  if (!api) scope.push(['授权范围',authorized(s)],['智擎空间编号',s.spaceId]);
  openDialog('场次控制',`<div class="stack" data-session-manage>${fields(scope)}${sessionModePicker(s)}
    <p class="dialog-error" role="alert" hidden></p>
    <div class="tools">${button('立即采样','sample','','small',Boolean(s.blocked))}</div>
    <div class="setting-row"><div><h3>结束监控</h3><p class="meta">${api?'停止本场后续 API 采样和 AI 分析。':'停止后续采样和调控，将广告当前状态交回人工。'}</p></div>${button('结束监控','stop','','small')}</div>
    ${api?'':`<div class="setting-row"><div><h3>下播关停</h3><p class="meta">按本场授权清单逐项关闭并核实平台状态。</p></div>${button('下播关停','close-projects','','small danger', !s.projectIds?.length)}</div>`}</div>`);
}
async function dashboardHealth() {
  return request('/api/health').catch(error=>{
    if (error.status===404) return null;
    throw error;
  });
}
const unsupportedModes='当前看板后台尚未支持本场 AI 模式切换，请重启本机看板并刷新页面。';
const planModePath=id=>'/api/live-plans/'+encodeURIComponent(id)+'/mode';
const planPart=(plan,part)=>'/api/live-plans/'+encodeURIComponent(plan.id)+'/'+part;
const validActivity=(value,plan)=>value && (!value.planId || value.planId===plan.id) && Array.isArray(value.items) &&
  value.items.every(item=>item && plan.accountIds.includes(item.accountId));
function validHandoff(value,plan) {
  if (value?.planId!==plan.id || typeof value.revision!=='string' || !Array.isArray(value.members)) return false;
  const bound=new Set(plan.accountIds),seen=new Set();
  for (const m of value.members) {
    if (!m || typeof m.accountId!=='string' || !m.accountId || seen.has(m.accountId) || (m.planId!=null && m.planId!==plan.id)) return false;
    if (bound.has(m.accountId)?m.bound===false:m.bound!==false) return false;
    seen.add(m.accountId);
  }
  return plan.accountIds.every(id=>seen.has(id));
}
const planScope=plan=>es(companies[plan.company])+' · '+es(plan.anchor);
function liveDialogCurrent(form) {
  return dialog.open && form.isConnected && form.view===liveView && form.plan.id===liveView?.plan?.id &&
    form.plan.company===liveView.plan.company;
}
async function openHandoff(view) {
  const {plan}=view;
  const preview=await request(planPart(plan,'handoff'),undefined,undefined,plan.company);
  if (view!==liveView || !view.root.isConnected) return;
  if (!validHandoff(preview,view.plan)) throw new Error('交接清单与本场投放户不一致，请刷新后核实。');
  const unfinished=status=>['armed','pending','running'].includes(status);
  const existing=preview.members.some(m=>Array.isArray(m.reviews)?m.reviews.some(r=>r.inScope===true && unfinished(r.status)):unfinished(m.reviewStatus)) ||
    (preview.members.every(m=>!Array.isArray(m.reviews)) && plan.aiMode?.pendingReviews>0);
  const choices=existing?`<fieldset><legend>已有预约复盘</legend><label class="check"><input type="radio" name="keepReview" value="yes" required>保留已有预约复盘</label>
    <label class="check"><input type="radio" name="keepReview" value="no" required>撤回已有预约复盘</label><p class="meta">以上选择仅适用于清单中标注本场范围内的预约。范围外的预约请到原场次核对。</p></fieldset>`:'<p class="meta">未列出本次交接可撤回的预约。交接不会新增预约。</p>';
  const stop=plan.aiMode?.mode && (plan.aiMode.mode!=='observe' || plan.aiMode.partial)?
    button('只关 AI','plan-mode',`data-company="${es(plan.company)}" data-plan="${es(plan.id)}" data-value="observe"`,'small'):'';
  openDialog('结束托管',form('plan-handoff-form',`<p class="meta">${planScope(plan)} · 清单生成于 ${time(preview.asOf,true)}</p>
    <p>只关 AI 会停止分析和自动调控、撤回本场范围内的预约复盘，继续按排期采集。${stop}</p>
    <p>交接人工会撤回本场 AI 执行权限并保存逐户清单。正在投放的项目仍可能消耗。</p>
    <p>关停指定项目为人工待办，请逐项核对平台状态。</p>
    ${liveWall.handoffRecords(preview,{preview:true})}${choices}`,'确认交接人工'));
  const f=dialogBody.querySelector('form');
  Object.assign(f,{plan,view,preview,requestKey:crypto.randomUUID()});
}
async function submitHandoff(f) {
  if (!liveDialogCurrent(f)) throw new Error('排期已变化，请重新预览。');
  const {plan,preview}=f;
  const payload=f.handoffPayload ?? {expectedRevision:preview.revision,requestKey:f.requestKey,keepReview:new FormData(f).get('keepReview')==='yes'};
  f.handoffPayload=payload;
  for (const field of f.querySelectorAll('[name="keepReview"]')) field.disabled=true;
  let result;
  try {result=await request(planPart(plan,'handoff'),payload,undefined,plan.company);}
  catch (error) {
    if (liveDialogCurrent(f) && [403,404,409].includes(error.status)) {
      dialog.close();await loadLiveView();throw new Error('交接未确认，请重新预览。'+error.message);
    }
    throw new Error('未取得交接回执，保留原请求键。可以再次确认以核对同一笔交接。'+error.message);
  }
  if (!liveDialogCurrent(f)) return;
  if (!validHandoff(result,liveView.plan) || result.close?.requestKey!==f.requestKey) throw new Error('交接回执不完整，请使用原请求重试。');
  dialog.close();message('已登记逐户人工交接。请按清单核对广告现状。');await loadLiveView();
}
function openDecisionFeedback(view,item) {
  if (!item?.canFeedback || item.feedback || item.action==='warning') throw new Error('此判断当前不可登记意见，请刷新核对。');
  openDialog('记录人工意见',form('plan-feedback-form',`<p class="meta">${planScope(view.plan)} · 户号 ${es(item.accountId)} · ${es(item.projectId || '无指定项目')}</p>
    <p>${es(item.reason)}</p><p class="meta">此处记录人工处理意见，不会提交广告操作。</p>
    <label class="field">处理意见<select name="outcome" required><option value="">请选择</option><option value="adopted">采纳</option><option value="rejected">否决</option></select></label>
    <label class="field">原因<input name="reason" maxlength="600" required></label>`,'保存意见'));
  Object.assign(dialogBody.querySelector('form'),{view,plan:view.plan,decisionId:item.decisionId});
}
async function submitDecisionFeedback(f) {
  if (!liveDialogCurrent(f)) throw new Error('排期已变化，请重新打开此判断。');
  const outcome=f.elements.outcome.value,reason=f.elements.reason.value.trim();
  if (!reason || !['adopted','rejected'].includes(outcome)) throw new Error('请选择处理意见并填写原因。');
  const result=await request(planPart(f.plan,'feedback'),{decisionId:f.decisionId,outcome,reason},undefined,f.plan.company);
  if (!liveDialogCurrent(f)) return;
  if (result.decisionId!==f.decisionId || result.feedback?.outcome!==outcome) throw new Error('未取得这条判断的反馈回执，请刷新后核对。');
  dialog.close();message('人工意见已记录。');await loadLiveView();
}
async function earlierDecisions(view,cursor) {
  if (typeof cursor!=='string' || !cursor) return;
  const {plan}=view,result=await request(planPart(plan,'activity?cursor='+encodeURIComponent(cursor)),undefined,undefined,plan.company);
  if (liveView!==view || !view.root.isConnected) return;
  if (!validActivity(result,view.plan)) throw new Error('返回的判断与本场投放户不符。');
  openDialog('更早的判断',`<p class="meta">${planScope(plan)}</p><ol class="managed-activity-history">${liveWall.decisionRecords(result,plan.accountIds)}</ol>
    ${result.nextCursor?button('查看更早判断','plan-activity-more','','small'):''}`);
  dialogBody.activityPage=result;
}
async function handleManagedAction(action,el) {
  const view=liveView,plan=view?.plan;
  if (!view?.id || !view.root.isConnected || !plan?.evidence) throw new Error('请在本场大屏核对最新记录。');
  if (action==='plan-handoff') return openHandoff(view);
  if (action==='plan-permissions') return openPlanPermissions(view);
  const history=dialog.open && dialogBody.contains(el)?dialogBody.activityPage:null;
  const activity=history || view.managedDetail?.activity;
  if (action==='plan-activity-more') return earlierDecisions(view,activity?.nextCursor);
  if (action==='plan-feedback') return openDecisionFeedback(view,activity?.items?.find(item=>item.decisionId===el.dataset.decision));
  if (action==='plan-alert-ack') {
    const alert=view.managedDetail?.handoff?.alerts?.find(a=>a.key===el.dataset.alert && !a.readAt);
    if (!alert) throw new Error('提醒已变化，请刷新核对。');
    const result=await request(planPart(plan,'handoff/ack'),{alertKey:alert.key},undefined,plan.company);
    if (view!==liveView) return;
    if (!validHandoff(result,plan)) throw new Error('没有取得本场的已读回执，请刷新核对。');
    message('已标记为已读，未决指令保留。');return loadLiveView();
  }
  if (action==='plan-reconcile') {
    const member=view.managedDetail?.handoff?.members?.find(m=>m.accountId===el.dataset.account);
    const pending=member?.pending?.find(op=>op.sid===el.dataset.sid && op.operationKey===el.dataset.key && op.status==='uncertain' &&
      (!op.planId||op.planId===plan.id) && (op.queue??'switch')===el.dataset.queue);
    if(!pending || !['managed','switch'].includes(el.dataset.queue))throw new Error('未找到本场待核原指令，请刷新核对。');
    if(el.dataset.queue==='managed'){
      const key=pending.operationKey;
      if(typeof key!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/u.test(key))throw new Error('逐笔动作原键无效，请核对记录。');
      const receipt=await request(planPart(plan,'actions/'+encodeURIComponent(key)+'/reconcile'),{},undefined,plan.company);
      if(receipt.planId!==plan.id||receipt.requestKey!==key||receipt.accountId!==member.accountId||receipt.projectId!==pending.projectId)throw new Error('未取得本场原动作的复核回执。');
    }else await request('/api/reconcile',{sessionId:pending.sid,key:pending.operationKey},undefined,plan.company);
    if (view===liveView) {message('已请求按原指令只读复核。');await loadLiveView();}
  }
}
function visibleModePlan(owner,id) {
  const view=liveView;
  if (!view?.root.isConnected || screen!=='live-plans') return;
  if (view.id) return view.plan?.id===id && view.plan.company===owner?view.plan:undefined;
  return view.batch?.plans.find(plan=>plan.company===owner && plan.id===id);
}
function planModeAccount(account) {
  const {accountId,supportsManaged,managedCandidates=[],automaticProjectIds=[],allowEnable,allowPause}=account;
  const candidates=new Map(managedCandidates.map(({id,name})=>[id,name]));
  for (const id of automaticProjectIds) if (!candidates.has(id)) candidates.set(id,id);
  const legend=`<legend>户号 ${es(accountId)}</legend>`;
  if (!supportsManaged || !candidates.size) {
    const reason=supportsManaged?'暂无已核实的智擎项目。':'本户当前仅支持采集与 AI 分析。';
    return `<fieldset class="mode-authorization" data-grant-account="${es(accountId)}">${legend}<p class="meta">${es(reason)}本户持续监测，具备条件后可补授权。</p></fieldset>`;
  }
  const projects=[...candidates].map(([id,name])=>`<label class="check"><input type="checkbox" name="projectIds" value="${es(id)}" ${automaticProjectIds.includes(id)?'checked':''}><span>${es(name && name!==id?`${name} · ${id}`:id)}</span></label>`).join('');
  return `<fieldset class="mode-authorization" data-grant-account="${es(accountId)}">${legend}
    <p class="meta">${automaticProjectIds.length?'本户已有授权。':'勾选项目和启停方向后，本户可执行调控。留空时本户继续监测。'}</p>
    <div class="mode-projects">${projects}</div>
    <fieldset class="mode-directions"><legend>允许 AI 自动操作的方向</legend><div class="tools">
      <label class="check"><input type="checkbox" name="allowEnable" ${allowEnable?'checked':''}>允许开启</label>
      <label class="check"><input type="checkbox" name="allowPause" ${allowPause?'checked':''}>允许暂停</label></div></fieldset></fieldset>`;
}
const policyLimits={
  minSamples:['最小有效样本数',2,20],consecutiveWindows:['连续窗口数',1,19],enableCooldownSec:['开启冷却（秒）',0,86400],
  windowSec:['观察窗口（秒）',60,86400],lagSec:['回传延迟（秒）',0,604800],
};
const policyMoneyFields={spendAlertFen:'本场消耗警戒线（元）',zeroPaidSpendFen:'零付费消耗提醒（元）',
  targetCostFen:'目标每单成本（元）'};
const policyObjectives={controlAttributedCost:'平台归因付费成本'};
const shareSummaryActive=current=>current.sharePlanSummaryActive===true;
function shareField(current) {
  return `<label class="check"><input type="checkbox" name="sharePlanSummary" ${shareSummaryActive(current)?'checked':''}>
    允许本场已核实的同主体户分享脱敏摘要</label><p class="meta">只在本场既有逐户请求中附加共同证据。可以单独撤回，继续逐户监控。</p>`;
}
function legacyObjectiveName(policy) {
  if (policy?.objective==='netPayment' || policy?.targetNetPaymentFen!=null) return '旧净成交';
  return policy?.objective==='controlFirstOrderCost'?'旧首单成本':'';
}
const option=(key,label,selected)=>`<option value="${es(key)}"${key===selected?' selected':''}>${es(label)}</option>`;
const decimalYuan=fen=>Number.isSafeInteger(fen) && fen>0?String(fen).padStart(3,'0').slice(0,-2)+'.'+String(fen).padStart(2,'0').slice(-2):'';
function policyStatusText(current) {
  const p=current.policyStatus;
  if (!p) return '';
  return `<div class="alert"><strong>${p.allowed===true?'整场放量约束已通过，仍须逐户核验':'暂不可放量'}</strong>
    <p>${es(p.reason)} · 最新有效数据 ${time(p.asOf,true)} · 许可截止 ${time(p.expiresAt,true)}</p>
    ${p.resumeWhen?'<p>恢复条件 · '+es(p.resumeWhen)+'</p>':''}${p.warnings?.length?'<p>'+es(p.warnings.join('、'))+'</p>':''}</div>`;
}
async function openPlanPermissions(view) {
  const {plan}=view;
  // The suggest projection reads local permissions without fetching live project candidates.
  const c=await request(planModePath(plan.id)+'?mode=suggest',undefined,undefined,plan.company);
  if (view!==liveView || !view.root.isConnected) return;
  if (!validModeDetail(c,view.plan)) throw new Error('排期或投放户已变化，请刷新核对。');
  const p=c.policyV1,legacyObjective=legacyObjectiveName(p);
  const from=p?.allowFrom==='scheduledStart'?Math.max(Date.parse(plan.startsAt),c.policyConfirmedAt ?? 0):c.policyConfirmedAt;
  const constraints=p?fields([['策略版本',c.policyGeneration],['策略确认',time(c.policyConfirmedAt,true)],['允许执行的起点',time(from,true)],
    ['授权截止',time(Date.parse(plan.endsAt),true)],['经营指标',legacyObjective?legacyObjective+'目标暂不可用，继续限制放量':policyObjectives[p.objective] || '未指定'],
    ...Object.entries(policyMoneyFields).filter(([k])=>p[k]!=null).map(([k,label])=>[label,money(p[k])]),
    ...Object.entries(policyLimits).filter(([k])=>(p.review?.[k] ?? p[k])!=null).map(([k,[label]])=>[label,p.review?.[k] ?? p[k]]),
    ...(p.review && p.review.lagSec===null?[['回传延迟','未知']]:[])]):'<p class="meta">本场未启用额外约束。排期允许提前托管时，已有的逐户授权可在预定开播前生效。</p>';
  const extras=plan.managedDeliveryFull===true?(await import('./delivery-grants.mjs')).grantSummary(p,c):'';
  if(view!==liveView || !view.root.isConnected)return;
  openDialog('本场授权与约束',`<p class="meta">${planScope(plan)} · ${c.partial?'本场 AI 状态或预约须逐户核对':'AI '+es(modeTitles[c.mode] || '模式待核')}</p>
    ${constraints}${extras}${plan.managedDeliveryFull===true?'<p class="note">即时关停单独授权，可在「下播关停」撤回原批次。预约关停需要本场托管持续有效。退出托管后，预约将停止新的点击。</p>':''}${policyStatusText(c)}${c.accounts.map(a=>{
      const directions=[a.allowEnable && '开启',a.allowPause && '暂停'].filter(Boolean).join('、');
      const modeKnown=Object.hasOwn(a,'mode') && typeof a.aiOff==='boolean' && (a.mode===null || Object.hasOwn(modeTitles,a.mode));
      const executable=modeKnown && !a.aiOff && a.mode==='auto' && a.supportsManaged && directions && a.automaticProjectIds?.length;
      const locks=(p?.lockedProjects || []).filter(l=>l.accountId===a.accountId).map(l=>l.projectId);
      const status=!modeKnown?'本户运行模式待核':a.mode===null?'无运行中的本场 AI':a.aiOff?'AI 已关闭，按排期采集':
        a.mode==='observe'?'仅采集':executable?'已授权智擎项目 '+es(a.automaticProjectIds.join('、'))+' · 允许'+directions:'仅建议，未授权自动启停';
      return `<div class="item"><strong>户号 ${es(a.accountId)}</strong><p>${status}。</p>
        ${locks.length?'<p>人工锁定 · '+es(locks.join('、'))+'</p>':''}${a.blocked?'<p>后台阻塞 · '+es(detail(a.blocked))+'</p>':''}</div>`;
    }).join('')}<p class="meta">标准版单元只读。已授权智擎项目的每次提交仍须通过本轮证据与许可检查。</p>`);
}
function policyForm(plan,current,grantsUI) {
  if (!Object.hasOwn(current,'policyV1')) return '';
  const p=current.policyV1 || {},review=p.review || {},legacyObjective=legacyObjectiveName(p);
  const num=(key,value)=>{const [label,min,max]=policyLimits[key];return `<label class="field">${label}<input name="${key}" type="number" step="${key==='windowSec'?60:1}" min="${min}" max="${max}" value="${es(value ?? '')}" placeholder="可留空"></label>`;};
  const amount=key=>{
    const target=key==='targetCostFen';
    return `<label class="field"${target?` data-policy-target="${key}"`:''}>${policyMoneyFields[key]}<input name="${key}" type="text" inputmode="decimal" maxlength="21" value="${decimalYuan(target && legacyObjective?null:p[key])}" placeholder="可留空"></label>`;
  };
  const locks=current.accounts.flatMap(account=>{
    const selected=(p.lockedProjects || []).filter(lock=>lock.accountId===account.accountId).map(lock=>lock.projectId);
    const ids=new Set([...(account.managedCandidates || []).map(row=>row.id),...(account.automaticProjectIds || []),...selected]);
    return [...ids].map(id=>`<label class="check"><input type="checkbox" name="lockedProject" data-account="${es(account.accountId)}" value="${es(id)}" ${selected.includes(id)?'checked':''}>人工锁定 ${es(account.accountId)} / ${es(id)}</label>`);
  }).join('');
  return `<section class="mode-authorization"><h3>本场托管约束</h3>${policyStatusText(current)}
    <p class="meta">策略版本 ${es(current.policyGeneration ?? '—')} · 最近确认 ${time(current.policyConfirmedAt,true)}。本场授权最晚到 ${time(Date.parse(plan.endsAt),true)}。</p>
    <label class="check"><input type="checkbox" name="policyEnabled" ${current.policyV1?'checked':''} ${legacyObjective?'disabled':''}>启用本场额外约束</label>
    <p class="meta">${legacyObjective?'本场继续保留原约束。':current.policyV1?'取消勾选并保存会移除本场额外约束。':'未启用额外约束时，已有逐户授权可在预定开播前生效。'}阈值用于限制放量和提醒。暂停仍需 AI 判断、该户项目的暂停授权及有效证据。标准版单元和未授权项目仅建议。</p>
    ${legacyObjective?`<div class="alert"><strong>${legacyObjective}目标暂不可用，继续限制放量。</strong><p>保存其他设置会保留原约束。</p><label class="check"><input type="checkbox" name="replaceLegacyObjective">明确替换${legacyObjective}约束并重新核对放量权限</label></div>`:''}
    <fieldset class="managed-policy-fields" ${current.policyV1?'':'disabled hidden'}><legend>执行时间与经营约束</legend>
      <label class="field">允许执行的起点<select name="allowFrom">${option('scheduledStart','排期开始与本次确认两者取较晚',p.allowFrom || 'scheduledStart')}${option('confirmation','本次确认起，可早于预定开播',p.allowFrom)}</select></label>
      <p class="meta">预定开播 ${time(Date.parse(plan.startsAt),true)}。保存排期后的可比采集可早于执行起点。</p>
      <label class="field">经营指标<select name="objective" ${legacyObjective?'disabled':''}>${option('','不指定',p.objective || '')}${Object.entries(policyObjectives).map(([k,v])=>option(k,v,p.objective)).join('')}</select></label>
      <div class="policy-grid">${amount('targetCostFen')}${amount('spendAlertFen')}${amount('zeroPaidSpendFen')}
      ${['minSamples','consecutiveWindows','enableCooldownSec'].map(k=>num(k,p[k])).join('')}</div>
      <p class="meta">放量使用同一观察窗口内的消耗与平台归因付费增量。</p>
      <div class="policy-grid">${num('windowSec',review.windowSec)}${num('lagSec',review.lagSec)}</div>
      <p class="meta">平台按分钟提供项目时间。观察窗口须为 60 秒的倍数，最长一天。回传延迟以秒计，留空表示未知。</p>
      ${locks?`<fieldset><legend>锁定项目的自动启停</legend>${locks}</fieldset>`:''}
      ${grantsUI?grantsUI.grantFields(plan,current):''}
    </fieldset></section>`;
}
function syncPolicyFields(form) {
  const body=form?.querySelector('.managed-policy-fields');
  if (!body) return;
  if (legacyObjectiveName(form.previousPolicy)) {
    const preserve=!form.elements.replaceLegacyObjective?.checked;
    form.elements.policyEnabled.disabled=true;form.elements.policyEnabled.checked=true;form.elements.objective.disabled=preserve;form.elements.objective.required=!preserve;
  }
  body.hidden=body.disabled=!form.elements.policyEnabled.checked;
  const objective=form.elements.objective.value;
  for (const field of body.querySelectorAll('[data-policy-target]')) {
    const applicable=Boolean(objective) && !form.elements.objective.disabled;
    field.hidden=!applicable;field.querySelector('input').disabled=!applicable;
  }
}
function readPolicy(form,data) {
  const enabled=form.elements.policyEnabled,prior=form.previousPolicy;
  if (!enabled) return {};
  if (!enabled.checked) return prior?{policyV1:null}:{};
  const p={allowFrom:data.get('allowFrom')},objective=data.get('objective');
  const legacyObjective=legacyObjectiveName(prior),replace=legacyObjective && form.elements.replaceLegacyObjective?.checked;
  if (replace && objective!=='controlAttributedCost') throw new Error('请为新目标选择平台归因付费成本。');
  if (objective) p.objective=objective;
  for (const [key,label] of Object.entries(policyMoneyFields)) {
    const raw=String(data.get(key) ?? '').trim();
    if (!raw) continue;
    if (!/^\d+(?:\.\d{1,2})?$/u.test(raw)) throw new Error(label+'请填写正数，最多保留两位小数。');
    const [yuan,frac='']=raw.split('.');
    const fen=Number(yuan+frac.padEnd(2,'0'));
    if (!Number.isSafeInteger(fen) || fen<=0) throw new Error(label+'超出有效金额范围。');
    p[key]=fen;
  }
  const n={};
  for (const [key,[label,min,max]] of Object.entries(policyLimits)) {
    const raw=String(data.get(key) ?? '').trim();
    if (!raw) continue;
    const v=Number(raw);
    if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(v) || v<min || v>max) throw new Error(`${label}须为 ${min} 至 ${max} 的整数。`);
    if (key==='windowSec' && v%60!==0) throw new Error('观察窗口须为 60 秒的整倍数。');
    n[key]=v;
  }
  if (n.windowSec!=null) p.review={windowSec:n.windowSec,lagSec:n.lagSec ?? null};
  else if (n.lagSec!=null) throw new Error('填写回传延迟时还需设置观察窗口。');
  for (const key of ['minSamples','consecutiveWindows','enableCooldownSec']) if (n[key]!=null) p[key]=n[key];
  const locks=[...form.querySelectorAll('[name="lockedProject"]:checked')].map(el=>({accountId:el.dataset.account,projectId:el.value}));
  if (locks.length || prior?.lockedProjects) p.lockedProjects=locks;
  if (legacyObjective && !replace) {
    p.objective=prior.objective;
    if (prior.targetCostFen!=null) p.targetCostFen=prior.targetCostFen;
    if (prior.targetNetPaymentFen!=null) p.targetNetPaymentFen=prior.targetNetPaymentFen;
  }
  if(form.grantsUI) form.grantsUI.readGrantFields(form,form.plan,p);
  else {
    if(prior?.sharePlanSummary!=null)p.sharePlanSummary=prior.sharePlanSummary;
    if(Array.isArray(prior?.extraGrants))p.extraGrants=prior.extraGrants;
    if(prior?.budgetAllocation)p.budgetAllocation=prior.budgetAllocation;
  }
  return {policyV1:p};
}
const guidanceLabels={condition:'什么时候适用',advice:'你会怎样判断',exception:'哪些情况例外',review:'何时复查、看什么'};
function guidanceFields(accounts) {
  const supported=accounts.filter(a=>Object.hasOwn(a,'operatorGuidance'));
  if (!supported.length) return '';
  return '<details><summary>逐户投手经验</summary><p class="meta">保存后，分析模型会在本场读取对应户的经验。请只填写可交给该户模型的业务判断。清空四项可撤回。更换经营目标时，未重新编辑的旧经验会自动撤回。</p>'+
    supported.map(({accountId,operatorGuidance:g})=>`<fieldset data-guidance-account="${es(accountId)}"><legend>户号 ${es(accountId)}${g?' · 经验版本 '+es(g.version):''}</legend>`+
      Object.entries(guidanceLabels).map(([k,title])=>`<label class="field">${title}<input data-guidance-field="${k}" maxlength="240" value="${es(g?.[k])}"></label>`).join('')+'</fieldset>').join('')+'</details>';
}
function readGuidance(form) {
  const edits=[];
  for (const group of form.querySelectorAll('[data-guidance-account]')) {
    const accountId=group.dataset.guidanceAccount,card={};
    let changed=false;
    for (const input of group.querySelectorAll('[data-guidance-field]')) {
      const value=input.value.trim();
      card[input.dataset.guidanceField]=value;
      if (value!==input.defaultValue) changed=true;
    }
    if (!changed) continue;
    const filled=Object.values(card).filter(Boolean).length;
    if (filled && filled!==Object.keys(guidanceLabels).length) throw new Error('请完整填写户号 '+accountId+' 的四项投手经验，或全部清空后撤回。');
    edits.push({accountId,card:filled?card:null});
  }
  return edits;
}
function openPlanModeDialog(plan,mode,current,grantsUI) {
  const sameMode=current.mode===mode;
  const title=sameMode?'本场'+modeTitles[mode]+'授权设置':'开启本场'+modeTitles[mode];
  const scope=`<p class="meta">${es(companies[plan.company])} · ${es(plan.anchor)} · 投放户 ${es(plan.accountIds.join('、'))}</p>`;
  const accountFields=mode==='auto'?current.accounts.map(planModeAccount).join(''):'';
  const canGrant=current.accounts.some(account=>account.supportsManaged && (account.managedCandidates?.length || account.automaticProjectIds?.length));
  if (mode==='auto' && !canGrant && !current.policyV1?.extraGrants?.length) {
    openDialog(title,scope+`<p>当前暂无可授权的智擎项目。取得本场投放户的有效采样后，可重新打开托管授权。</p>${accountFields}`);
    return;
  }
  openDialog(title,form('plan-mode-form',scope+`<p>${es(modeDescriptions[mode])} 模式适用于本场全部投放户。</p>
    <input type="hidden" name="mode" value="${mode}">
    <label class="field">本场经营目标<input name="goal" value="${es(current.goal)}" maxlength="180" required placeholder="例如降低转化成本"></label>`+
    guidanceFields(current.accounts)+accountFields+(mode==='auto'?policyForm(plan,current,grantsUI):policyStatusText(current)+(plan.managedDeliveryFull===true?shareField(current):''))+consentField(current.shareHistory===true,current.reviewConsent===true),sameMode?'保存授权设置':'确认'+modeTitles[mode]));
  const modeForm=dialogBody.querySelector('#plan-mode-form');
  modeForm.plan=plan;
  modeForm.expectedRevision=current.revision;
  modeForm.previousPolicy=current.policyV1;modeForm.grantsUI=grantsUI;modeForm.shareActive=shareSummaryActive(current);
  if(mode==='auto'&&modeForm.elements.sharePlanSummary)modeForm.elements.sharePlanSummary.checked=shareSummaryActive(current);
  grantsUI?.bindGrantFields(modeForm,plan,current);
  syncPolicyFields(modeForm);
  updateConsent({scheduled:true});
}
async function writePlanMode(plan,mode,expectedRevision,options={},formElement=null) {
  const route=routeReads,view=liveView;
  const path=planModePath(plan.id);
  let updated;
  try { updated=await request(path,{mode,expectedRevision,...options},undefined,plan.company); }
  catch (error) {
    if (route===routeReads && error.status===409) {
      const draft=formElement?.id==='plan-mode-form' && formElement.isConnected;
      if (draft) {
        formElement.dataset.stale='true';
        for (const el of formElement.querySelectorAll('input,select,textarea,button[type="submit"]')) el.disabled=true;
      } else if (formElement?.isConnected) dialog.close();
      await loadLiveView();
      if (draft && dialog.open) {
        const latest=visibleModePlan(plan.company,plan.id);
        if (!latest || latest.accountIds.length!==plan.accountIds.length || !latest.accountIds.every(id=>plan.accountIds.includes(id))) {
          dialog.close();dialogBody.replaceChildren();
        } else throw new Error('授权版本已变化。当前草稿未提交，可核对后关闭并重新打开最新授权。'+error.message);
      }
    }
    throw error;
  }
  if (route!==routeReads || view!==liveView) return;
  if (updated.planId!==plan.id || updated.mode!==mode || typeof updated.revision!=='string') throw new Error('本机服务尚未确认排期模式，请刷新后核对。');
  const current=visibleModePlan(plan.company,plan.id);
  if (current) {
    current.aiMode={mode:updated.mode,revision:updated.revision,canConfigure:updated.canConfigure};
    if (view.id) renderLiveView();
    else displayLiveBatch(view,view.listIndex,view.batch);
  }
  if (formElement?.isConnected) dialog.close();
  message(mode==='observe'?'本场 AI 已关闭，自动采集继续。':`已保存本场 AI ${modeTitles[mode]}，适用于本场所有投放户。`);
  void loadLiveView();
}
async function choosePlanMode(control) {
  const {company:owner,plan:id,value:mode}=control.dataset;
  const plan=visibleModePlan(owner,id),route=routeReads;
  if (!plan || !Object.hasOwn(modeTitles,mode)) throw new Error('本场排期已变化，请刷新后重试。');
  if (mode==='observe') {
    const form=control.closest('#plan-handoff-form');
    return writePlanMode(plan,mode,form?.preview.revision || plan.aiMode.revision,{},form);
  }
  const current=await request(planModePath(id)+(mode==='suggest'?'?mode=suggest':''),undefined,undefined,owner);
  if (route!==routeReads) return;
  const latest=visibleModePlan(owner,id);
  if (!validModeDetail(current,latest)) throw new Error('排期或投放户已变化，请刷新后重新确认。');
  if (!current.canConfigure) throw new Error('当前排期暂不可启用 AI，请刷新后核对排期与投放户。');
  const grantsUI=mode==='auto' && latest.managedDeliveryFull===true?await import('./delivery-grants.mjs'):null;
  if(route===routeReads && visibleModePlan(owner,id)?.aiMode?.revision===latest.aiMode?.revision)openPlanModeDialog(latest,mode,current,grantsUI);
}
function validModeDetail(current,plan) {
  return plan && current?.planId===plan.id && typeof current.revision==='string' && Array.isArray(current.accounts) &&
    Object.hasOwn(modeTitles,current.mode) && current.accounts.length===plan.accountIds.length &&
    new Set(current.accounts.map(a=>a.accountId)).size===plan.accountIds.length && current.accounts.every(a=>plan.accountIds.includes(a.accountId));
}
async function changeMode(s, mode, options={}) {
  const route=routeReads, owner=company;
  const managing=dialog.open && Boolean(dialogBody.querySelector('[data-session-manage]'));
  const formElement=dialog.open && dialogBody.querySelector('#mode-form');
  if ((await dashboardHealth())?.aiModeSwitching!==true) throw new Error(unsupportedModes);
  if (route!==routeReads || (formElement && (!dialog.open || !formElement.isConnected))) return;
  const payload={sessionId:s.id,expectedRevision:s.revision,mode,...(mode==='observe'?{aiOff:true}:options)};
  let failure;
  try { await request('/api/mode',payload,undefined,owner); }
  catch (error) { failure=error; }
  if (route!==routeReads) return;
  await refresh(true);
  if (route!==routeReads) return;
  const updated=session()?.id===s.id?session():null;
  if (managing && dialog.open) {
    if (active(updated)) {
      manage(updated);
      dialogBody.querySelector('button[data-ui="mode"][aria-pressed="true"]')?.focus();
    } else dialog.close();
  }
  if (failure) {
    if (formElement && dialog.open && (failure.status===409 || !active(updated) || updated.revision!==s.revision)) dialog.close();
    throw failure;
  }
  if (updated && !active(updated)) {
    if (formElement && dialog.open) dialog.close();
    throw new Error('场次已退出运行中状态，请查看最新场次记录。');
  }
  if (!updated || currentAiMode(updated)!==mode) throw new Error('本机服务尚未确认模式已更新，请重新读取场次状态。');
  if (formElement && dialog.open && formElement.isConnected) dialog.close();
  message(mode==='observe'?'本场 AI 已关闭，采集继续。':currentAiMode(s)===mode?'已保存本场授权设置。':`已开启本场 AI ${modeTitles[mode]}。`);
}
function confirmAction(id,title,contents,submit,danger=false) { openDialog(title,form(id,contents,submit,danger)); }
function projectSwitch(el) {
  const s=session(),id=el.dataset.project,expected=el.dataset.expected==='true',project=latestGood()?.projects?.find(p=>String(p.id)===id);
  if (viewedRound || !canModify(s,id) || (typeof project?.enabled==='boolean' && project.enabled!==expected)) throw new Error('该项目的状态或授权已变化，请刷新后核对。');
  const key=crypto.randomUUID();
  confirmAction('switch-form',expected?'暂停项目':'开启项目',fields([['账户',s.accountId],['项目',`${project?.name || ''} ${id}`],['实测开关',typeof project?.enabled==='boolean'?(expected?'已开启':'已暂停'):'当前开关未采到，执行前将读取平台'],['目标开关',expected?'暂停':'开启']])+
    `<input type="hidden" name="projectId" value="${es(id)}"><input type="hidden" name="expected" value="${expected}"><input type="hidden" name="key" value="${key}"><p class="note">提交后会核对原值、操作平台并刷新回读。结果保存在操作收据中。</p>`,'确认'+(expected?'暂停':'开启'),true);
}
async function applyAction(el) {
  const action=el.dataset.ui,s=session();
  if (['overview','projects','activity','history','settings'].includes(action)) {
    if (dialog.open) dialog.close();
    location.hash=action;
    return;
  }
  if (action==='dismiss') return dialog.close();
  if (action==='refresh') return refresh(true);
  if (action==='live-page') return loadLiveView(Number(el.dataset.index));
  if (action==='api-operator') {
    const field=page.querySelector('#report-query')?.elements.advertiserId;
    const option=field?.selectedOptions[0], accountId=option?.dataset.account || field?.value;
    const owner=option?.dataset.company || pathCompany();
    if (!accountId || !owner || field.disabled || option.disabled) throw new Error('请先选择已授权的广告账户。');
    const latest=await request('/api/state',undefined,undefined,owner);
    if (!field.isConnected || field.selectedOptions[0]!==option) return;
    const active=latest.sessions.filter(s=>!s.historical && ['running','ending','closing'].includes(s.status));
    const matching=active.filter(s=>s.accountId===accountId);
    snapshots.set(owner,latest);
    if (owner===company) state=latest;
    const plans=[...new Set(matching.filter(s=>s.planAiMember && s.planId).map(s=>s.planId))];
    if (plans.length) {
      navigateSession(owner,null,plans.length===1?'live-plans/'+encodeURIComponent(plans[0]):'live-plans');
      return;
    }
    const current=matching[0];
    if (!current && active.length) throw new Error(companies[owner]+'已有其他账户正在监控，请先核对当前场次。');
    navigateSession(owner,current?.id,'activity');
    if (!current) openSessionForm(accountId);
    return;
  }
  if (action==='plan-delivery') {
    const view=liveView,plan=view?.plan,tool=el.dataset.tool;
    if (!plan?.managedDeliveryFull || !view.root.contains(el) || !Object.hasOwn(deliveryTools,tool) ||
        (tool==='opening' && plan.openingReadiness!==true)) throw new Error('请重新打开此排期的大屏。');
    const {startDelivery}=await import('./delivery-ui.mjs');
    return startDelivery(tool,{plan,companyName:companies[plan.company],call:(part,data)=>request(planPart(plan,part),data,undefined,plan.company),
      openDialog,body:dialogBody,isCurrent:()=>view===liveView && view.root.isConnected && view.plan?.id===plan.id && view.plan?.company===plan.company &&
        view.plan.managedDeliveryFull===true && (tool!=='opening' || view.plan.openingReadiness===true) &&
        JSON.stringify(view.plan.accountIds)===JSON.stringify(plan.accountIds)});
  }
  if (action==='plan-mode') return choosePlanMode(el);
  if (action==='review-evidence') return openReviewEvidence(el.dataset.ref);
  if (['plan-handoff','plan-permissions','plan-alert-ack','plan-feedback','plan-activity-more','plan-reconcile'].includes(action)) return handleManagedAction(action,el);
  if (action==='start-mode') {
    const start=el.form;
    if (start?.id!=='start-form' || !Object.hasOwn(modeTitles,el.dataset.value)) return;
    start.elements.mode.value=el.dataset.value;
    return syncStartMode(start);
  }
  if (!state && !action.startsWith('plan-')) return;
  if (action==='session-report') {
    const advertiserId=document.querySelector('#session-report-account')?.value || s?.accountId;
    if (!s || s.id!==el.dataset.session || !(s.accountIds || [s.accountId]).includes(advertiserId)) throw new Error('请重新选择本场投放户。');
    const selected=screen==='projects' && viewedRound?detailedRound:null;
    const round=selected || (!active(s)?latestGood():null);
    const date=round?.statDate || statDay(round?.at,'Asia/Shanghai') || (!active(s)?statDay(s.createdAt,'Asia/Shanghai'):'');
    if (!date && !active(s)) throw new Error('该历史场次缺少可核实的日期，请在报表查询中选择日期。');
    return openContextReport(s.anchor,{advertiserId,date:date || undefined,level:screen==='projects'?'ad':'daily'});
  }
  if (action==='live-fullscreen') {
    if (document.fullscreenElement) return document.exitFullscreen();
    return liveView.root.requestFullscreen();
  }
  if (action==='plan-list') return loadPlans(page.querySelector('#plan-list'),true);
  if (action==='plan-edit') return editPlan(el);
  if (action==='plan-delete') return confirmPlanDelete(el);
  if (action==='plan-cancel') return finishPlanEdit(el.form);
  if (action==='plan-add' || action==='plan-remove') {
    const form=el.form, list=form.querySelector('.plan-account-list');
    if (action==='plan-add') {
      if (list.children.length>=100) return;
      list.insertAdjacentHTML('beforeend',planAccountRow());
      list.lastElementChild.querySelector('input').focus();
    } else if (list.children.length>1) {
      const row=el.closest('.plan-account-row'), adjacent=row.nextElementSibling || row.previousElementSibling;
      row.remove();
      adjacent.querySelector('input').focus();
    }
    syncAccountRows(form);return;
  }
  if (action==='monitor-activity' || action==='select-session') {
    navigateSession(el.dataset.company || company,el.dataset.id,action==='monitor-activity'?'activity':'overview');
    return;
  }
  if (action==='metric') { metric=el.dataset.value; render(); return; }
  if (action==='new') return openSessionForm();
  if (action==='connect') {
    const popup=window.open('about:blank','_blank');
    if (popup) popup.opener=null;
    try {
      const auth=await request('/api/connect',{});
      const link=new URL(auth.url);
      if (link.protocol!=='https:') throw new Error('登录地址无效');
      if (popup) popup.location.replace(link.href);
      else window.location.assign(link.href);
      await refresh(true);
      message('在 ChatGPT 页面完成连接后，返回此工作台。');
    } catch (error) { popup?.close(); throw error; }
    return;
  }
  if (action==='disconnect') return confirmAction('disconnect-form','断开 ChatGPT 连接','<p>断开后，本机所有进行中的 AI 场次都会转为只读采样。</p>','断开连接',true);
  if (action==='models') return loadCatalog(true);
  if (!s) throw new Error('请先选择场次');
  if (s.historical) throw new Error('历史场次只允许查看');
  if (action==='ask') return openConversation(s);
  if (action==='cancel-review') {
    await request('/api/review/cancel',{sessionId:s.id});await refresh(true);return;
  }
  if (action==='mode') {
    const mode=el.dataset.value;
    if (!active(s) || s.id!==el.dataset.session) throw new Error('当前场次已变化，请核对后重试。');
    if (!Object.hasOwn(modeTitles,mode) || (mode==='auto' && apiSession(s))) return;
    if (mode==='observe') return changeMode(s,mode);
    if (!canAnalyze()) throw new Error('请连接 ChatGPT 并选择模型后重试。');
    return modeDialog(s,mode);
  }
  if (action==='manage') return manage(s);
  if (action==='sample') {
    await request('/api/sample',{sessionId:s.id});
    if (dialog.open) dialog.close();
    await refresh(true);message('已请求立即采样');return;
  }
  if (action==='resume' && s.status==='ending') {
    return confirmAction('resume-form','重试本地交接',fields([['场次',s.anchor],['账户',s.accountId],['上次交接',s.blocked]]),'继续交接');
  }
  if (apiSession(s)) {
    if (action==='stop') return confirmAction('stop-form','结束 API 监控',`<p>结束 ${es(s.anchor)} 的场次，并停止后续 API 采样与逐轮分析。</p>`,'结束监控');
    if (action==='resume') return confirmAction('resume-form','恢复 API 采样',`<p>${es(detail(s.blocked))}</p>${fields([['投放账户',s.accountId],['采样来源',sourceText(s)]])}`,'恢复本户采样');
    if (['close-projects','scope','switch','reconcile'].includes(action)) throw new Error('API 场次仅支持报表读取与 AI 分析。');
  }
  if (action==='stop') return confirmAction('stop-form','结束监控并交回人工',`<p>结束 ${es(s.anchor)} 的场次，让人工接管当前广告。后台将停止后续采样和调控。</p>`,'结束并交回人工');
  if (action==='close-projects') return confirmAction('close-form','下播并关停已授权项目',
    `<p>即将在账户 <strong>${es(s.accountId)}</strong> 关闭本场授权清单内仍开启的项目。后台逐个刷新核验结果。</p>${fields([['项目清单',(s.projectIds || []).join('、')]])}`,'关停清单内项目',true);
  if (action==='scope') return confirmAction('scope-form','核对清单外项目',`<p>请在确认以下项目均属于其他场次后继续核对。</p><p class="mono">${(s.unlistedProjectIds || []).map(es).join('、')}</p><input type="hidden" name="otherProjectIds" value="${es(JSON.stringify(s.unlistedProjectIds||[]))}"><label class="check"><input name="confirmed" type="checkbox" required>我已确认所列项目均属场外。</label>`,'确认并继续核对');
  if (action==='switch') return projectSwitch(el);
  if (action==='resume') return confirmAction('resume-form','恢复采样',`<p>${es(detail(s.blocked))}</p>${fields([['账户',s.accountId],['原空间编号',s.spaceId]])}<label class="field">重新绑定的空间编号（可选）<input type="number" min="1" step="1" name="spaceId" placeholder="沿用现有空间"></label><label class="check"><input type="checkbox" required>该账户已恢复登录，我已交回此浏览器空间。</label>`,'恢复本户采样');
  if (action==='reconcile') {
    await request('/api/reconcile',{sessionId:s.id,key:el.dataset.key});
    await refresh(true);message('已请求重新回读项目现值');return;
  }
}
function ids(value) {
  const found=String(value || '').trim().split(/[\s,，、;；]+/u).filter(Boolean);
  if (found.some(id=>!/^\d{1,64}$/u.test(id))) throw new Error('项目 ID 应为完整数字，可按行或逗号分隔。');
  if (new Set(found).size!==found.length) throw new Error('清单中包含重复的项目 ID。');
  return found;
}
async function submitForm(formElement) {
  if (formElement.id==='start-form' && syncStartGrant(formElement)) throw new Error('投放账户已变化，请重新确认本场授权。');
  const data=new FormData(formElement),val=k=>String(data.get(k) || '').trim(), has=k=>data.get(k)!==null;
  const sid=session()?.id,formRoute=routeReads;
  if (formElement.id==='plan-form') return savePlan(formElement,data);
  if (formElement.id==='plan-delete-form') return deletePlan(formElement);
  if (formElement.id==='plan-handoff-form') return submitHandoff(formElement);
  if (formElement.id==='plan-feedback-form') return submitDecisionFeedback(formElement);
  if (formElement.id==='model-form') {
    const model=val('model'),reasoningEffort=val('reasoningEffort');
    if (!canSaveModel(model) || (reasoningEffort && !effortLevels(model).includes(reasoningEffort))) {
      throw new Error('可用模型或推理强度已变化，请重新选择。');
    }
    await request('/api/settings',{model,reasoningEffort});
    if (formElement.elements.model.value===model && formElement.elements.reasoningEffort.value===reasoningEffort) clearModelDraft();
    await refresh(true);
    message('已保存分析模型和推理强度');
    return;
  }
  const agreed=has('backgroundConsent'),mode=val('mode');
  if (formElement.id==='plan-mode-form') {
    if (formElement.dataset.stale) throw new Error('请关闭旧草稿并重新打开本场授权。');
    const {plan,expectedRevision}=formElement;
    const current=visibleModePlan(plan.company,plan.id);
    if (!current || !current.accountIds.every(accountId=>plan.accountIds.includes(accountId)) || current.accountIds.length!==plan.accountIds.length) {
      throw new Error('本场投放户已变化，请刷新后重新确认。');
    }
    const options={goal:val('goal'),backgroundConsent:agreed,shareHistory:agreed && has('shareHistory'),reviewConsent:agreed && has('reviewConsent')};
    const operatorGuidance=readGuidance(formElement);
    if (operatorGuidance.length) options.operatorGuidance=operatorGuidance;
    // A monitor can withdraw shared context locally without granting any platform action.
    if(mode==='suggest' && formElement.elements.sharePlanSummary){
      const share=has('sharePlanSummary'),prior=formElement.previousPolicy;
      if(share || prior?.sharePlanSummary===true)options.policyV1={...(prior??{}),sharePlanSummary:share};
    }
    if (mode==='auto') {
      Object.assign(options,readPolicy(formElement,data));
      options.grants=[...formElement.querySelectorAll('[data-grant-account]')].map(fieldset=>{
        const {grantAccount:accountId}=fieldset.dataset;
        const projectIds=[...fieldset.querySelectorAll('[name="projectIds"]:checked')].map(input=>input.value);
        const allowEnable=Boolean(fieldset.querySelector('[name="allowEnable"]:checked'));
        const allowPause=Boolean(fieldset.querySelector('[name="allowPause"]:checked'));
        if (Boolean(projectIds.length)!==(allowEnable || allowPause)) throw new Error(`户号 ${accountId} 需同时选择项目和启停方向。`);
        return {accountId,projectIds,allowEnable,allowPause};
      });
      const hasSwitchGrant=options.grants.some(grant=>grant.projectIds.length);
      const hasActionGrant=formElement.grantsUI && options.policyV1?.extraGrants?.length;
      if (!hasSwitchGrant && !hasActionGrant) {
        throw new Error(formElement.grantsUI
          ?'托管需至少为一个投放户选择已核实项目和一个启停方向，或授予一项具体动作权限。'
          :'托管需至少为一个投放户选择已核实项目和一个启停方向。');
      }
    }
    return writePlanMode(plan,mode,expectedRevision,options,formElement);
  }
  if (formElement.id==='start-form') {
    const grantRevision=formElement.dataset.grantRevision;
    const projectIds=ids(val('projectIds'));
    const allowEnable=mode==='auto' && has('allowEnable'),allowPause=mode==='auto' && has('allowPause');
    if (mode==='auto' && (!projectIds.length || !(allowEnable || allowPause))) throw new Error('托管需要至少一个项目 ID 和一个允许的开关方向。');
    const requestBody={anchor:val('anchor'),accountId:val('accountId'),goal:val('goal'),intervalSec:10,
      sampleSource:'browser',dualSource:true,timeZone:val('timeZone'),mode,...(mode==='observe' && {aiOff:true}),
      shareHistory:agreed && has('shareHistory'),reviewConsent:agreed && has('reviewConsent'),backgroundConsent:agreed,projectIds,allowEnable,allowPause};
    if (val('firstOrderCost')) requestBody.firstOrderCostFen=Math.round(Number(val('firstOrderCost'))*100);
    const owner=val('company');
    const health=await dashboardHealth();
    if (health?.dualSourceSessions!==true) throw new Error('当前看板后台尚未支持双源采集，请重启本机看板并刷新页面后再开场。');
    if (health?.aiModeSwitching!==true) throw new Error(unsupportedModes);
    if (!dialog.open || !formElement.isConnected || routeReads!==formRoute) return;
    syncStartGrant(formElement);
    if (formElement.dataset.grantRevision!==grantRevision) throw new Error('投放账户已变化，请核对后重新开场。');
    const result=await request('/api/start',requestBody,undefined,owner);
    if (formRoute!==routeReads) return;
    dialog.close();
    navigateSession(owner,result.sessionId,'overview');
    message('场次已开始采集');
    return;
  } else if (formElement.id==='mode-form') {
    const current=session();
    if (!active(current) || current.id!==formElement.dataset.session || company!==formElement.dataset.owner ||
        String(current.revision)!==formElement.dataset.revision) throw new Error('场次已变化，请重新选择 AI 模式并确认。');
    const options={shareHistory:agreed && has('shareHistory'),reviewConsent:agreed && has('reviewConsent'),backgroundConsent:agreed};
    if (formElement.dataset.grant==='true') {
      const projectIds=data.getAll('projectIds').map(String),allowEnable=has('allowEnable'),allowPause=has('allowPause');
      if (!projectIds.length || !(allowEnable || allowPause)) throw new Error('请选择至少一个已核实项目和一个允许的开关方向。');
      Object.assign(options,{projectIds,allowEnable,allowPause});
    }
    return changeMode(current,mode,options);
  } else if (formElement.id==='switch-form') {
    const expected=val('expected')==='true';
    await request('/api/switch',{sessionId:sid,projectId:val('projectId'),enabled:!expected,expected,key:val('key')});
  } else if (formElement.id==='stop-form' || formElement.id==='close-form') {
    await request('/api/stop',{sessionId:sid,closeProjects:formElement.id==='close-form'});
  } else if (formElement.id==='disconnect-form') {
    await request('/api/disconnect',{});clearModelDraft();
  } else if (formElement.id==='resume-form') {
    const spaceId=val('spaceId');
    await request('/api/resume',{sessionId:sid,...(spaceId ? {spaceId:Number(spaceId)} : {})});
  } else if (formElement.id==='scope-form') {
    await request('/api/close-scope',{sessionId:sid,otherProjectIds:JSON.parse(val('otherProjectIds'))});
  } else {
    throw new Error('未知表单操作');
  }
  if (formRoute!==routeReads) return;
  dialog.close();
  if (['stop-form','close-form','switch-form'].includes(formElement.id)) navigateSession(company,sid,'activity');
  if (formRoute===routeReads) await refresh(true);
  message(({ 'switch-form':'已登记项目操作，请查看回读结果。','stop-form':'结束监控请求已登记','close-form':'已启动下播关停，请查看核对进度。','disconnect-form':'已断开 ChatGPT 连接','resume-form':'已恢复采样','scope-form':'归属确认已登记' })[formElement.id]);
}
async function guarded(work, control, formElement=null) {
  if (uiBusy) return;
  uiBusy=true;
  const disabled=control?.disabled;
  if (control) control.disabled=true;
  const managing=Boolean(control?.closest('[data-session-manage]'));
  const findError=()=>formElement?.querySelector('.dialog-error') ??
    (managing ? dialogBody.querySelector('[data-session-manage] .dialog-error') : null);
  const errorElement=findError();
  if (errorElement) errorElement.hidden=true;
  try { await work(); }
  catch (error) {
    if (error.name==='AbortError') return;
    const visibleError=findError();
    if (visibleError?.isConnected && !visibleError.closest('dialog:not([open])')) {visibleError.hidden=false;visibleError.textContent=error.message;}
    else message(error.message,true);
  } finally {
    if (control) control.disabled=Boolean(disabled || (control.type==='submit' && formElement?.dataset.stale));
    uiBusy=false;
  }
}
document.addEventListener('click', event=>{
  const control=event.target.closest('button[data-ui]');
  if (control && (control.dataset.ui==='live-refresh' || control.dataset.ui==='live-retry')) {
    const index=control.dataset.index!==undefined?Number(control.dataset.index):liveView?.pending?liveView.targetIndex:livePageIndex;
    void loadLiveView(index,true);
    return;
  }
  if (control && !control.disabled) guarded(()=>applyAction(control),control);
});
document.addEventListener('submit', event=>{
  const formElement=event.target;
  if (formElement.tagName!=='FORM') return;
  event.preventDefault();
  if (formElement.id==='conversation-form') { void sendQuestion(formElement); return; }
  guarded(()=>submitForm(formElement),event.submitter,formElement);
});
page.addEventListener('input', event=>{
  if (event.target.closest('.plan-time')) updatePlanTime(event.target.form);
});
dialog.addEventListener('input', event=>{
  if (event.target.name==='accountId' && event.target.form?.id==='start-form') syncStartGrant(event.target.form);
});
document.addEventListener('change', async event=>{
  if (['policyEnabled','objective','replaceLegacyObjective'].includes(event.target.name) && event.target.form?.id==='plan-mode-form') syncPolicyFields(event.target.form);
  if (event.target.name==='company' && event.target.form?.id==='plan-form') suggestAccounts(event.target.form);
  if (event.target.name==='accountId' && event.target.form?.id==='start-form') syncStartGrant(event.target.form);
  if (event.target.name==='company' && event.target.form?.id==='start-form') {
    const form=event.target.form,owner=event.target.value;
    syncStartMode(form);
    if (owner && !snapshots.has(owner)) {
      try {
        const snapshot=await request('/api/state',undefined,undefined,owner);
        if (form.isConnected && form.elements.company.value===owner) {
          snapshots.set(owner,snapshot);
          syncStartMode(form);
        }
      } catch(error) {if (error.name!=='AbortError') message(error.message,true);}
    }
  }
  if (event.target.name==='workspaceSession' && event.target.value) navigate(new URL(event.target.value));
  if (event.target.name==='displayedEdition') {displayedEdition=event.target.value;render();return;}
  if (event.target.form?.id==='model-form') {
    if (event.target.name==='model') configureModelChoice(event.target);
    if (event.target.name==='reasoningEffort') effortDrafts.set(event.target.form.elements.model.value,event.target.value);
  }
  if (event.target.id==='round-choice') {
    const id=event.target.value, sid=session()?.id, owner=company, route=routeReads;
    // Polling may replace the select while its detail request is in flight.
    viewedRound=id || null;
    detailedRound=null;
    if (!id) {render();return;}
    try {
      const data=await request('/api/round?'+new URLSearchParams({sessionId:sid,id}),undefined,undefined,owner);
      if (route!==routeReads || company!==owner || session()?.id!==sid || viewedRound!==id) return;
      detailedRound=data.round ?? data;render();
    } catch (error) {
      if (error.name==='AbortError' || route!==routeReads || company!==owner || session()?.id!==sid || viewedRound!==id) return;
      viewedRound=null;
      if (session().historical) {
        snapshots.delete(company);
        selectSession(currentId);
        state=null;
        stamped='';
        render();
        await refresh(true);
      } else render();
      message(error.message,true);
    }
  }
});
page.addEventListener('toggle',event=>{
  const el=event.target;
  if (el.tagName==='DETAILS' && el.dataset.materials) {
    if (el.open) expandedProjects.add(el.dataset.materials);
    else expandedProjects.delete(el.dataset.materials);
  }
},true);
function navigate(url,entry={}) {
  if (url.href===location.href) return;
  history.pushState(entry,'',url);
  routeChanged();
}
function navigateSession(owner,id,route) {
  const url=objectUrl(owner,route);
  if (id) url.searchParams.set('sessionId',id);
  navigate(url);
}
function routeChanged() {
  const hash=location.hash.replace(/^#live-plans\/([^/]+)\/accounts$/iu,'#live-plans/$1')
    .replace(/^#live-plans\/demo$/iu,'#live-plans');
  if (hash!==location.hash) history.replaceState(history.state,'',hash);
  if (lastRoute===location.href) return;
  const old=lastRoute?new URL(lastRoute):null;
  if (old && old.pathname===location.pathname && old.hash===location.hash &&
      old.searchParams.get('sessionId')===new URLSearchParams(location.search).get('sessionId')) {
    syncNav();
    lastRoute=location.href;
    return;
  }
  const oldPanel=page.querySelector('#plan-panel');
  if (oldPanel && old) {
    const owner=/^\/company\/(orgbravo|orgalpha)/u.exec(old.pathname)?.[1] || '';
    planDrafts.set(owner,oldPanel);
    const list=page.querySelector('#plan-list');
    savedPlanList=location.hash==='#api-reports' && list && !list.hasAttribute('aria-busy')?{owner,list}:null;
  } else if (location.hash!=='#new-delivery') savedPlanList=null;
  if (dialog.open) dialog.close();
  routeReads.abort();
  if (!detailedRound) viewedRound=null;
  routeReads=new AbortController();
  version++;
  polling=false;
  const owner=pathCompany() || company;
  if (old?.pathname!==location.pathname) overviewBatch=null;
  const id=new URLSearchParams(location.search).get('sessionId') || '';
  if (owner!==company || id!==currentId) {
    selectSession(id);
    company=owner;
    state=snapshots.get(owner) || null;
    if (state?.session?.historical || (id && state?.session?.id!==id)) state=null;
    stamped='';
  }
  if (closeReports && (old?.pathname!==location.pathname || location.hash!=='#api-reports')) {
    closeReports();
    closeReports=null;
  }
  if (old?.pathname!==location.pathname && oldPanel) oldPanel.remove();
  render();
  lastRoute=location.href;
  if (screen!=='api-reports') void refresh(!state);
  window.scrollTo(0,0);
}
document.addEventListener('click',event=>{
  const link=event.target.closest('a[href]');
  if (!link || link.target || event.defaultPrevented || event.button!==0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const url=new URL(link.href);
  if (url.origin!==location.origin || !/^\/(?:company\/(?:orgbravo|orgalpha)\/?)?$/u.test(url.pathname) || !url.hash) return;
  event.preventDefault();
  const entry=url.hash==='#api-reports'?{returnHash:screen==='api-reports'?history.state?.returnHash:location.hash.slice(1)}:{};
  navigate(url,entry);
});
window.addEventListener('hashchange',routeChanged);
window.addEventListener('popstate',routeChanged);
routeChanged();
function refreshVisible(force=false) {
  if (document.hidden || uiBusy || dialog.open) return;
  void refresh(force);
  if (screen==='live-plans' && liveView && !liveView.pending && liveView.status.dataset.phase!=='busy') void loadLiveView();
}
setInterval(refreshVisible,5000);
document.addEventListener('visibilitychange',()=>refreshVisible(true));
window.addEventListener('pagehide',()=>{
  pageRequests.abort();
  closeReports?.();
  closeContextReport?.();
});
window.addEventListener('pageshow',event=>{if (event.persisted) location.reload();});
