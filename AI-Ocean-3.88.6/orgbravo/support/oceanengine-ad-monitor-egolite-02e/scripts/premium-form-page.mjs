// This function runs as a single synchronous evaluation in the verified account tab.
// A preparation retains DOM node references inside this document. A replacement
// editor, swapped row, new document or another operator's input invalidates it.
export function premiumDOM({ op, scope, task, token, mode, action, grant, deadline, pricingOnly = false, roomReadSpaceId }) {
  let dispatching = false;
  try { return evaluateTask(); } catch (error) {
    // A validation failure is a definite non-click. Transport errors and
    // failures during dispatch must reach the bridge as uncertain outcomes.
    if (!dispatching && ['save', 'switch', 'releaseSwitch'].includes(op)) return { clicked: false, note: error.message };
    throw error;
  }

  function evaluateTask() {
    const fail = message => { throw new Error(message); };
    const shown = el => !!el?.isConnected && !el.closest('[hidden],[aria-hidden="true"]') &&
      el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
    const all = (root, sel) => root ? [...root.querySelectorAll(sel)].filter(shown) : [];
    const only = items => items?.length === 1 ? items[0] : null;
    const one = (root, sel) => only(all(root, sel));
    const txt = el => (el?.innerText ?? el?.textContent ?? '').trim();
    const norm = s => s.normalize('NFKC').replace(/\s+/gu, '');
    const usable = el => shown(el) && !el.closest(
      '[disabled],[aria-disabled="true"],[inert],[aria-busy="true"],.ovui-button--disabled,.ovui-switch--disabled,.ovui-switch--loading,.ovui-loading-mask'
      );
    const check = (yes, message) => { if (!yes) fail(message); };
    const idLabel = (txt, label) => new RegExp('^' + label + '\\s*ID\\s*[:：]\\s*(\\d{1,180})$', 'iu').exec(txt)?.[1];
    const named = (root, sel, name) => only(all(root, sel).filter(el => txt(el) === name));
    const leaves = (root, pattern) => all(root, '*').filter(el => pattern.test(norm(txt(el))) &&
      ![...el.children].some(child => shown(child) && pattern.test(norm(txt(child)))));
    const key = Symbol.for('ai-ocean.premium-task-editor.v1');
    let owned = window[key];
    const recovering = op === 'identifyRead';
    if (recovering) {
      if (!owned) return null;
      if (roomReadSpaceId!==undefined) {
        if (!Number.isSafeInteger(roomReadSpaceId) || roomReadSpaceId<=0 || owned.roomReadSpaceId!==roomReadSpaceId ||
            owned.readDay!==scope.day || owned.pricingOnly!==true) return null;
        check(Number.isSafeInteger(owned.readUntil) && owned.readUntil>0 && !window.onbeforeunload &&
          !all(document,'[data-dirty="true"],[data-unsaved="true"],.ovui-modal').length,
          '任务表单有未核实的读取时限、编辑或确认状态，已保留现场。');
      }
      check(mode === 'read' && owned.mode === 'read' && !owned.intervened && owned.doc === document &&
        owned.url === location.href && owned.accountId === scope.accountId && owned.form?.isConnected &&
        (!owned.readUntil || Date.now() >= owned.readUntil), '已有其他人或尚未结束的表单操作，保留现场。');
      token = owned.token;
      scope = {...scope, projectId: owned.projectId};
      pricingOnly = owned.pricingOnly === true;
    }
    const drop = () => {
      if (window[key] !== owned) return;
      owned.listener?.abort();
      owned.mount?.disconnect();
      delete window[key];
    };
    const marker = Symbol.for('ai-ocean.premium-task-refresh.v1');
    if (op === 'fresh') {
      check(document[marker] !== token, '刷新后仍是原文档，不能把本地回显视作独立回读。');
      return { fresh: true };
    }
    const overlays = '.ovui-modal,.ovui-drawer,[role="dialog"],[aria-modal="true"],.ovui-popover:has(input,textarea,button)';
    const editors =
      '.oriented-control,.edit-budget,.edit-bid,[data-dirty="true"],[data-unsaved="true"],textarea:not([readonly]),[contenteditable="true"],input[type="password"],tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
    const url = new URL(location.href),
      route = /^\/ad\/web\/std\/manage\/std-drawer\/[^/]+\/(\d+)(?:\/[^/]+)*\/?$/u.exec(url.pathname);
    const filters = url.searchParams.getAll('filter'),
      headers = all(document, '.navigator-ocean-navigator-user-account-info-description-default');
    const datesInUrl = ['st','et'].map(key=>url.searchParams.getAll(key));
    const uuids = url.searchParams.getAll('uuid');
    const readQuery = mode === 'read' && (datesInUrl.every(values=>values.length===0) ||
      datesInUrl.every(values=>values.length===1 && values[0]==='%22'+scope.day+'%22'));
    const allowedQuery = readQuery && (uuids.length===0 || (uuids.length===1 &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(uuids[0]))) ?
      ['aadvid','filter','uuid','st','et'] : ['aadvid','filter'];
    const accounts = [...txt(only(headers)).matchAll(/ID\s*[:：]\s*(\d+)(?=\s|$)/giu)];
    check(url.origin === 'https://ad.oceanengine.com' && !url.username && !url.password && !url.hash &&
      (/^\/ad\/web\/std\/manage\/?$/u.test(url.pathname) || route?.[1] === scope.projectId) &&
      url.searchParams.getAll('aadvid').length === 1 && url.searchParams.get('aadvid') === scope.accountId && [...url.searchParams.keys()].every(k=>allowedQuery.includes(k)) && filters.length <= 1 &&
      (op === 'markList' || !filters.length || ['{}', '%7B%7D'].includes(filters[0])) && accounts.length === 1 && accounts[0][1] ===
      scope.accountId,
      '当前管理页地址、顶栏与已核实的账户及父项目不一致。');
    const deny = /无权|权限不足|没有.{0,8}权限|未授权|访问受限|请(?:重新)?登录|登录已过期|加载失败|请求失败|网络异常/u;
    check(!deny.test(document.title) && !all(document, '[role="alert"],[aria-live="assertive"]').some(el => deny.test(txt(el))),
      '页面提示权限、连接或加载异常。');
    if (op === 'markList') { document[marker] = token; return true; }
    if (mode === 'commit' || mode === 'draft') {
      check(new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(
          Date.now()) === scope.day,
        '任务调控已跨北京时间统计日。');
    }
    const drawers = all(document, '.ovui-drawer').filter(el => all(el, '.adjustTask').length);
    const drawer = only(drawers),
      table = one(drawer, '.adjustTask');
    const tags = all(drawer, '.tag-text-info__text').map(txt).filter(v => /^项目\s*ID\s*[:：]/iu.test(v));
    const control = named(drawer, '[data-e2e="project_detail_tab_control"]', '调控');
    const radio = named(drawer, '.ovui-radio-item', '定向溢价');
    const group = radio?.closest('[role="radiogroup"],[data-auto-id="oc-radio-group"],.ovui-radio-group') ?? drawer;
    const checked = only(all(group, '.ovui-radio-item--checked').filter(el => !el.closest('.oriented-control')));
    check(drawer && table && tags.length === 1 && idLabel(tags[0], '项目') === scope.projectId &&
      control?.closest('.ovui-tabs__tab--active,[role="tab"][aria-selected="true"]') && radio && checked === radio,
      '当前父项目抽屉、调控页签或定向溢价入口不唯一。');
    const report = table.closest('.tab-content') ?? table;
    check(!all(report, '[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton').length && !report.matches('[aria-busy="true"]'),
      '任务明细正在加载。');
    const dateInputs = 'input[placeholder="请选择开始日期"],input[placeholder="请选择结束日期"]';
    let dates = all(table,dateInputs).length ? table : report;
    if (mode==='read' && !all(dates,dateInputs).length && report.matches('.tab-content')) {
      const tabs=report.parentElement, inner=tabs?.parentElement;
      if (tabs?.matches('.drawer-tabs') && inner?.matches('.drawer-content-inner') && inner.closest('.ovui-drawer')===drawer) {
        dates=one(inner,':scope > .promotion-data-overview > .oc-promotion-data-overview[data-e2e="indicator_card"] > .custom-std-control-bar');
      }
    }
    const start = one(dates, 'input[placeholder="请选择开始日期"]'),
      end = one(dates, 'input[placeholder="请选择结束日期"]');
    const isFormChild = el => !!el.closest('.oriented-control');
    const fields = all(report, 'input:not([type="hidden"]),select,[role="combobox"]').filter(el => el !== start && el !== end && !
      isFormChild(el) &&
      !el.closest('tbody,thead,.ovui-pagination,.ovui-radio-item') && (el.matches('input,select') || !el.querySelector(
        'input,select')));
    const clue = el => [el.placeholder, el.getAttribute('aria-label'), ...[...(el.labels ?? [])].map(txt)].filter(Boolean).join(' ');
    const search = only(fields.filter(el => el.matches('input') && /任务名|名称/u.test(clue(el)) && /ID/iu.test(clue(el))));
    const statusControl = only(fields.filter(el => {
      if (el === search) return false;
      const wrap = el.closest('[data-auto-id="oc-select"],.oc-row-cascader,.ovui-select,[role="combobox"]') ?? el;
      return /任务状态/u.test(clue(el)) || [el, wrap, wrap.parentElement].some(n => /^任务状态[:：]?$/u.test(norm(txt(n
        ?.previousElementSibling))));
    }));
    const statusValue = statusControl?.tagName === 'SELECT' ? txt(statusControl.selectedOptions[0]) :
      String(statusControl?.value || statusControl?.getAttribute('aria-valuetext') || txt(statusControl?.closest(
        '.ovui-select,[data-auto-id="oc-select"],[role="combobox"]') ?? statusControl));
    check(fields.length === 2 && search?.value === '' && start?.value === scope.day && end?.value === scope.day && statusControl &&
      /^(?:(?:任务)?状态[:：]?)?(?:不限|全部(?:任务)?(?:状态)?)$/u.test(norm(statusValue)) &&
      !all(report, '.oc-filter-echo-item').length, '任务的日期、无筛选状态或搜索范围已变化。');
    let pager = one(table, '.ovui-pagination');
    if (!pager && !all(table, '.ovui-pagination').length) {
      for (let el = table.parentElement; el && report.contains(el); el = el.parentElement) {
        if (all(el, 'table').some(t => !table.contains(t))) break;
        const p = all(el, '.ovui-pagination');
        if (p.length) { pager = only(p); break; }
      }
    }
    const pageNumber = txt(one(pager, '.ovui-page-turner__item--active'));
    if (recovering) task = {id: owned.id, page: Number(pageNumber)};
    check(pager && /^[1-9]\d*$/u.test(pageNumber) && pageNumber === String(task.page), '当前任务分页与原任务行不符。');
    const heads = all(table, '.ovui-table__head-wrapper thead tr');
    const head = only((heads.length ? heads : all(table, 'thead tr')).filter(el => [...el.cells].some(th => norm(txt(th)) === '任务状态')));
    const titles = [...(head?.cells ?? [])].map(th => norm(txt(th)));
    const col = regex => titles.filter(x => regex.test(x)).length === 1 ? titles.findIndex(x => regex.test(x)) : -1;
    const ni = col(/^任务名称(?:[和与及、/（(]?ID[）)]?)?$/iu),
      ii = col(/^(?:任务)?ID$/iu),
      si = col(/^任务状态$/u);
    const bodies = all(table, '.ovui-table__body-wrapper').flatMap(root => [...root.querySelectorAll('table>tbody')]);
    const body = only(bodies.length ? bodies : [...(head?.closest('table')?.tBodies ?? [])]);
    check(ni >= 0 && si >= 0 && body && !titles.some(t => /调控素材|调控时长/u.test(t)), '未找到原定向任务表及唯一的任务名称、状态列。');

    function identity(row) {
      if (row.matches('.ovui-t-summary')) return {};
      const offset = row.cells.length - titles.length;
      if (offset < 0) return {};
      const cell = row.cells[offset + ni],
        nameText = txt(cell),
        label = /^(?:任务\s*)?ID\s*[:：]\s*(\d{1,180})$/iu;
      const idText = ii < 0 ? '' : txt(row.cells[offset + ii]),
        separate = /^(?:(?:任务\s*)?ID\s*[:：]\s*)?(\d{1,180})$/iu.exec(idText)?.[1];
      let labels = all(cell, '*').filter(el => label.test(txt(el)) && ![...el.children].some(k => label.test(txt(k)))).map(txt);
      if (!labels.length) labels = nameText.split('\n').map(v => v.trim()).filter(v => label.test(v));
      let id = separate,
        name = nameText;
      if (labels.length) {
        const oneId = label.exec(only(labels) ?? '')?.[1];
        id = oneId && (ii < 0 || oneId === separate) ? oneId : null;
        if (id) name = nameText.replace(labels[0], '').trim();
      } else if (ii < 0 && /ID/iu.test(titles[ni])) {
        const pair = /^(.*?)\n\s*(\d{1,180})\s*$/su.exec(nameText);
        if (pair) { name = pair[1].trim();
          id = pair[2]; }
      }
      return { row, id, name, status: txt(row.cells[offset + si]) };
    }
    const match = only([...body.rows].filter(shown).map(identity).filter(r => r.id === task.id));
    const row = match?.row;
    const toggle = one(row, 'td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]');
    const on = toggle?.classList.contains('ovui-switch--checked'),
      off = !!toggle?.querySelector('.ovui-switch__thumb--to-unchecked');
    if (recovering) Object.assign(task, {name:match?.name,status:match?.status,enabled:on});
    const statusText=s=>mode==='read' && pricingOnly ? s?.split('\n').filter(line=>line.trim()!=='保').join('\n') : s;
    check(match && match.name === task.name && statusText(match.status) === statusText(task.status) && toggle && !toggle.closest(
        '[aria-busy="true"],.ovui-switch--loading') &&
      on !== off && on === task.enabled, '目标任务 ID、名称、任务状态或同行开关已变化。');
    const edit = named(row, '.oc-promotion-operation-action-item', '编辑');

    function assertClean(form = null, prompt = null) {
      const foreign = all(document, overlays).some(el => el !== drawer &&
        !(el.contains(drawer) && !el.matches('.oriented-control')) &&
        !(form && (el === form || el.contains(form))) && !(prompt && (el === prompt || el.contains(prompt) || prompt.contains(el))));
      const other = all(document, editors).some(el => !form || (el !== form && !form.contains(el)));
      const selected = all(document, 'input[type="checkbox"]:checked').some(el => !form?.contains(el));
      check(!foreign && !other && !selected, '页面存在其他弹窗、选中项或人工未保存的编辑，已保留现场。');
    }
    const belongs = () => owned?.token === token && owned.doc === document && owned.url === url.href && owned.drawer === drawer &&
      owned.row === row && owned.toggle === toggle && owned.edit === edit && owned.id === task.id && owned.projectId === scope.projectId && owned.accountId === scope.accountId;
    const noManual = () => check(!owned.intervened, '本次表单已有人工操作，已保留现场。');

    function clock() {
      const e = performance.now() - grant?.pageClock?.start;
      return Number.isSafeInteger(grant?.expiresAt) && Date.now() < grant.expiresAt &&
        Number.isSafeInteger(grant?.validForMs) && grant.validForMs > 0 && Number.isFinite(grant?.pageClock?.start) &&
        Number.isFinite(grant?.pageClock?.origin) && performance.timeOrigin === grant.pageClock.origin && Number.isFinite(e) && e >=
        0 && e < grant.validForMs;
    }
    const inTime = () => check(!deadline || Date.now() < deadline, '任务页面核对已超过本次读取时限。');

    function amountFen(value, unitInHeader = false) {
      let s = norm(String(value));
      if (s.endsWith('元')) s = s.slice(0, -1);
      else if (!unitInHeader) return null;
      if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(s) || s.length > 28) return null;
      const [n, f = ''] = s.replaceAll(',', '').split('.');
      const x = BigInt(n) * 100n + BigInt(f.padEnd(2, '0'));
      return x > 0n && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : null;
    }

    function parentInList() {
      const roots = all(document, '.common-table-root').filter(r => r.querySelector('input[placeholder="输入项目ID或名称后回车搜索"]'));
      const markers = all(only(roots), '.oc-promotion-product-adinfo-id-wrap').filter(el => idLabel(txt(el), '') === scope.projectId);
      check(roots.length <= 1 && markers.length <= 1, '原项目列表或父项目行不唯一。');
      const parent = only(markers)?.closest('tr');
      if (!parent) return null;
      const lines = all(parent, '.setting-item').filter(el => txt(el.firstElementChild) === '出价');
      if (!lines.length) return null;
      const spans = [...(only(lines)?.children ?? [])];
      const readIcon=mode==='read' && spans.length===3 && spans[0].matches('span') && spans[1].matches('span') &&
        spans[2].matches('iconpark-icon') && !txt(spans[2]);
      const value = spans.length === 2 || readIcon ? amountFen(txt(spans[1])) : null;
      check(value !== null, '原项目行的出价或单位不唯一。');
      return value;
    }
    if (op === 'guardRefresh') {
      assertClean();
      document[marker] = token;
      return { safe: true };
    }
    if (op === 'open') {
      assertClean();
      check(!owned, '已有未清理的任务准备状态。');
      check(usable(edit), '目标任务的编辑入口缺失、禁用或不唯一。');
      const listener = new AbortController();
      owned = { token, mode, doc: document, url: url.href, drawer, row, toggle, edit, id: task.id, projectId: scope.projectId,
        accountId: scope.accountId, listener, ...(mode === 'read' ? {readUntil:deadline,pricingOnly} : {}) };
      if (mode==='read' && pricingOnly && Number.isSafeInteger(roomReadSpaceId) && roomReadSpaceId>0) {
        owned.roomReadSpaceId=roomReadSpaceId;
        owned.readDay=scope.day;
      }
      // Our own DOM input/click events are synthetic. Any real user input while
      // this task owns a form is a handoff, including during async mounting.
      const manual = ev => { if (ev.isTrusted) owned.intervened = true; };
      for (const type of ['pointerdown', 'keydown', 'beforeinput', 'paste']) document.addEventListener(type, manual, { capture: true,
        signal: listener.signal });
      // Capture the very first mounted editor, including an asynchronous mount.
      // A later editor with an identical name is not ours to close.
      const remember = () => {
        const forms = all(document, '.oriented-control');
        if (forms.length > 1) owned.intervened = true;
        if (forms.length && !owned.form) owned.form = only(forms);
        if (owned.form && forms.some(el => el !== owned.form)) owned.intervened = true;
      };
      owned.mount = new MutationObserver(remember);
      owned.mount.observe(document.documentElement, { subtree: true, childList: true });
      window[key] = owned;
      inTime();
      edit.click();
      remember();
      return { opened: true };
    }
    check(belongs(), '原任务行、受控文档或准备状态已被替换。');
    noManual();
    if (recovering) {
      if (roomReadSpaceId!==undefined) assertClean(owned.form);
      return {scope,task,token,mode,pricingOnly,alreadyCancelling:owned.cancelling === true};
    }
    if (op === 'switch' || op === 'finishSwitch') {
      assertClean();
      check(owned.stage === 'switch', '尚未在同一任务行准备开关。');
      if (op === 'finishSwitch') { drop(); return { cleaned: true }; }
      check(owned.mode === 'commit' && !owned.attempted && owned.action === JSON.stringify(action) && usable(toggle) &&
        parentInList() === owned.before.parentBidFen, '任务开关、原价或本次授权动作已变化。');
      check(clock(), '本次任务开关的提交许可已过期。');
      owned.attempted = true;
      drop();
      dispatching = true;
      toggle.click();
      return { clicked: true };
    }
    const forms = all(document, '.oriented-control');
    const form = only(forms);
    if (op === 'afterCancel' && forms.length === 0) {
      if (mode==='read' && owned.cancelling && shown(owned.shell)) return {pending:true};
      assertClean();
      if (owned.keepSwitch) {
        check(parentInList() === owned.before.parentBidFen, '原项目行未能独立核实已冻结的父出价。');
        owned.form = null;
        owned.stage = 'switch';
        return { cleaned: true };
      }
      drop();
      return { cleaned: true };
    }
    if (!forms.length && !owned.form && op === 'detail') return { pending: true };
    check(form && (!owned.form || form === owned.form), '所打开的任务表单不再唯一或已被替换。');
    const priceDetail = op === 'detail' && mode === 'read' && pricingOnly;
    function readEditorFooter() {
      const editorDrawer = form.closest('.ovui-drawer'), wrap = form.closest('.oc-drawer-body-wrap');
      if (editorDrawer && editorDrawer !== drawer && only(all(editorDrawer,'.oriented-control')) === form &&
          wrap?.closest('.ovui-drawer') === editorDrawer) {
        return {editorDrawer, footer:one(wrap,':scope > .oc-drawer-footer > .custom-footer')};
      }
      return null;
    }
    const failedReadText = '数据加载失败，请关闭后重试';
    const failedRead = mode === 'read' && pricingOnly && owned.mode === 'read' && owned.pricingOnly === true &&
      form === owned.form && form.children.length === 1 && form.firstElementChild.matches('div.emptyBox') &&
      shown(form.firstElementChild) && txt(form) === failedReadText && txt(form.firstElementChild) === failedReadText;
    if (op === 'afterCancel' && mode === 'read' && pricingOnly && owned.failedReadCancellation) {
      check(form === owned.form && form.closest('.ovui-drawer') === owned.shell, '任务编辑抽屉已被替换。');
      assertClean(form); // An unexpected discard prompt is outside the empty editor.
      return {pending:true};
    }
    if (failedRead && op === 'detail') fail('定向溢价任务表单提示数据加载失败。');
    if (failedRead && op === 'cancel') {
      // This failed mount has no form identity or price to read. The original
      // same-document edit, task row and account are still bound above.
      const layout = readEditorFooter();
      const buttons = all(layout?.footer, 'button,[role="button"]');
      const cancel = named(layout?.footer, 'button,[role="button"]', '取消');
      const ok = named(layout?.footer, 'button,[role="button"]', '确定');
      const unsafe = 'input,textarea,select,[contenteditable],[data-dirty="true"],[data-unsaved="true"],' +
        '[aria-busy="true"],[role="alert"],[aria-live="assertive"],.ovui-loading-mask,.ovui-skeleton';
      check(layout?.footer && shown(layout.editorDrawer) && buttons.length === 2 && usable(cancel) && ok &&
        (!owned.shell || owned.shell === layout.editorDrawer) && (!owned.cancel || owned.cancel === cancel) &&
        (!owned.ok || owned.ok === ok) && !owned.cancelling && !layout.editorDrawer.matches(unsafe) &&
        !layout.editorDrawer.querySelector(unsafe) && !form.querySelector('button,[role="button"]'),
      '加载失败的任务编辑抽屉仍有表单内容、未保存状态或取消入口待核，已保留现场。');
      assertClean(form);
      owned.shell = layout.editorDrawer;
      owned.cancelling = owned.failedReadCancellation = true;
      cancel.click();
      return {pending:true};
    }
    // A cancelled read-only drawer clears its fields before its exit animation ends.
    // Wait without acting unless the platform actually opens a confirmation prompt.
    if (op==='afterCancel' && mode==='read' && pricingOnly && owned.shell && owned.cancelling && owned.form===form &&
        !all(document,'.ovui-modal,[role="dialog"],[aria-modal="true"]').some(el=>
          el!==drawer && !el.contains(form) && leaves(el,/^关闭后未保存的设置将不会保留[,，]确定要关闭吗[?？]$/u).length)) {
      return {pending:true};
    }
    if (op === 'detail' && (form.matches('[aria-busy="true"]') || all(form, '[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton')
        .length)) return { pending: true };
    const projectLabels = leaves(form, /^项目ID:?\d{1,180}$/iu);
    const projectId = /^项目ID:?(\d{1,180})$/iu.exec(norm(txt(only(projectLabels))))?.[1];
    const taskIds = leaves(form, /^任务ID:?\d{1,180}$/iu);
    const nameAreas = leaves(form, /^\*?任务名称\*?$/u);

    function areaWith(label, predicate) {
      for (let r = label?.parentElement; r && form.contains(r); r = r.parentElement) {
        if (predicate(r)) return r;
      }
      return null;
    }
    const nameArea = areaWith(only(nameAreas), el => all(el, 'textarea').length === 1);
    const name = one(nameArea, 'textarea');
    if (op === 'detail' && (!projectLabels.length || !name?.value)) return { pending: true };
    const formTaskId = /^任务ID:?(\d{1,180})$/iu.exec(norm(txt(only(taskIds))))?.[1];
    const mismatch = projectId!==scope.projectId ? '表单中的父项目 ID 与原项目不符。' :
      name?.value!==task.name ? '表单中的任务名称与原任务行不符。' :
      taskIds.length && formTaskId!==task.id ? '表单中的任务 ID 与原任务行不符。' : null;
    if (mismatch && priceDetail) return {pending:true,note:mismatch};
    check(!mismatch,mismatch);
    let buttonScope = form;
    if (mode === 'read' && !all(form, 'button,[role="button"]').some(el=>['取消','确定'].includes(txt(el)))) {
      const layout = readEditorFooter();
      if (layout) {
        buttonScope = layout.footer;
        if (owned.shell && owned.shell!==layout.editorDrawer) fail('任务编辑抽屉已被替换。');
        owned.shell=layout.editorDrawer;
      }
    }
    const cancel = named(buttonScope, 'button,[role="button"]', '取消'),
      ok = named(buttonScope, 'button,[role="button"]', '确定');
    check(cancel && ok && (!owned.cancel || cancel === owned.cancel) && (!owned.ok || ok === owned.ok), '任务表单取消或确定控件缺失或被替换。');
    if (op === 'afterCancel') {
      const dialogs = all(document, '.ovui-modal,[role="dialog"],[aria-modal="true"]').filter(el => el !== drawer && el !== form && !el.contains(form) &&
        leaves(el, /^关闭后未保存的设置将不会保留[,，]确定要关闭吗[?？]$/u).length === 1);
      const prompt = only(dialogs.filter(el => !dialogs.some(other => other !== el && el.contains(other))));
      if (!prompt) { assertClean(form); return { pending: true }; }
      assertClean(form, prompt);
      const discard = named(prompt, 'button,[role="button"]', '确认关闭');
      if (owned.discarded === prompt) return { pending: true };
      check(owned.cancelling && usable(discard) && !owned.discarded, '未能确认是本表单取消后出现的放弃编辑提示。');
      owned.discarded = prompt;
      discard.click();
      return { pending: true };
    }
    assertClean(form);
    owned.form = form;
    owned.cancel = cancel;
    owned.ok = ok;
    if (op === 'cancel') {
      check(!owned.cancelling && usable(cancel), '取消按钮不可用或已点击。');
      if (owned.stage === 'typed') {
        // Never discard another edit to an otherwise unchanged form.
        check(owned.draftInput?.value === owned.draftValue && unchangedInputs(owned.draftInput) === owned.otherInputs,
          '任务表单已有其他修改，已保留现场。');
      }
      if (owned.stage === 'switchDetail') check(unchangedInputs() === owned.otherInputs, '任务表单已有其他修改，保留现场。');
      owned.cancelling = true;
      cancel.click();
      return { pending: true };
    }

    function unchangedInputs(except = null) {
      return JSON.stringify([...form.querySelectorAll(
        'input:not([type="hidden"],[type="password"],[type="file"]),select,textarea,[role="switch"],.ovui-radio-item')].filter(el =>
        el !== except).map(el => [el.tagName, el.type || null, el.getAttribute('name'), el.getAttribute('aria-label'), el.value ??
        null,
        el.checked ?? null, el.getAttribute('aria-checked'), el.classList.contains('ovui-radio-item--checked')]));
    }

    function wrapName(input) {
      const label = input.closest('label,.ovui-checkbox,.ovui-checkbox-item,.ovui-radio-item,[role="checkbox"],[role="radio"]') ?? input.parentElement;
      return String(input.getAttribute('aria-label') || txt(input.labels?.[0]) || txt(label)).trim();
    }

    function readAudience() {
      const title = only(leaves(form, /^调控(?:定向|人群)[*＊]?$/u));
      const boxes = area => [...(area?.querySelectorAll('input[type="checkbox"]') ?? [])].filter(el => shown(el) || shown(el.parentElement));
      const dims = ['地域', '性别', '年龄'];
      const settings = areaWith(title, r => dims.every(n => boxes(r).some(el => wrapName(el) === n)));
      check(settings, '未核实当前调控人群的地域、性别和年龄维度。');
      // A dimension may be a sibling block of the top selectors.
      const selected = (pat, allowed) => {
        const head = only(leaves(form, pat).filter(n => !n.closest('label,.ovui-checkbox,[role="checkbox"]')));
        const group = areaWith(head, r => r !== form && [...r.querySelectorAll(
            'input[type="checkbox"],input[type="radio"],.ovui-radio-item,[role="option"]')].some(el => allowed.test(wrapName(el)) || allowed.test(txt(el))));
        check(group, '未定位到已选维度的调控选项分组。');
        const native = [...group.querySelectorAll('input[type="checkbox"],input[type="radio"]')].filter(el => (shown(el) || shown(el.parentElement)) && el.checked).map(wrapName);
        const styled = all(group, '.ovui-radio-item--checked,[role="option"][aria-selected="true"]').map(txt);
        const values = [...new Set([...native, ...styled])].filter(Boolean).sort();
        check(values.length && values.length <= 80 && values.every(v => allowed.test(v)), '无法核实任务实际选中的人群。');
        return values;
      };
      const result = { regions: [], genders: [], ages: [] };
      for (const [i, n] of dims.entries()) {
        const box = only(boxes(settings).filter(el => wrapName(el) === n));
        check(box && !box.indeterminate, '调控人群维度的选择不唯一。');
        if (!box.checked) continue;
        if (i === 0) {
          const head = only(leaves(form, /^调控地域列表(?:[（(]?\d+[）)]?)?$/u));
          const regionNodes = r => all(r, 'li,[role="listitem"],.ovui-tag,.ovui-tree-node__label,[role="treeitem"]').filter(el => !el.contains(head));
          const area = areaWith(head, r => r !== form && regionNodes(r).length && !leaves(r, /^项目已选地域/u).length);
          const nodes = regionNodes(area),
            items = nodes.filter(el => !nodes.some(k => k !== el && el.contains(k)));
          const names = items.map(el => txt(el).trim());
          check(names.length && names.length <= 256 && new Set(names).size === names.length && names.every(s => s.length > 0 && s.length <= 80 &&
            !/请选择|加载|暂无|全选|清空|删除|调控地域|项目已选|\n/u.test(s)), '无法唯一读取调控地域列表中的已选地域。');
          result.regions = names.sort();
        } else if (i === 1) result.genders = selected(/^(?:调控)?性别[*＊]?$/u, /^(?:不限|全部|男|女|男性|女性)$/u);
        else result.ages = selected(/^(?:调控)?年龄[*＊]?$/u, /^(?:不限|全部|\d{1,3}(?:岁)?(?:[-～~至]\d{1,3}岁?|岁?(?:及)?(?:以上|以下)|\+岁?))$/u);
      }
      return result;
    }
    const groupFor = (head, options) => areaWith(only(leaves(form, head)), r => options.every(n => all(r, '.ovui-radio-item').some(el =>
      txt(el) === n)));
    const choice = (r, options) => only(all(r, '.ovui-radio-item--checked').filter(el => options.includes(txt(el))));
    const modes = ['按百分比', '按绝对值'],
      bidGroup = groupFor(/^调控出价[*＊]?$/u, modes);
    const selectedMode = txt(choice(bidGroup, modes));
    check(modes.includes(selectedMode), '未核实既有任务的计价方式。');
    const percent = selectedMode === '按百分比';
    let rowPrice = null,
      cells = [],
      titlesPrice = [];
    // Match the displayed column order. Some builds insert a blank leading
    // field-name column; others render that column only in the data row.
    for (const r of all(form, '.table-row,tr')) {
      if (mode === 'read' && r.matches('.control-table > .table-row') && r.children.length===3 &&
          [...r.children].every(el=>el.matches('.table-col')) && /^出价[:：]/u.test(norm(txt(r.firstElementChild)))) {
        const header=one(r.parentElement,':scope > .table-header');
        const columns=[...(header?.children ?? [])].map(el=>norm(txt(el)));
        if (columns.length===3 && columns.join('|')==='当前项目设置|调控修改规则|调控任务设置') {
          check(!rowPrice,'表单出现多个可匹配的出价行。');
          rowPrice=r; cells=[...r.children]; titlesPrice=columns;
          continue;
        }
      }
      if (![...r.children].some(cell => /^出价(?:\(元\)|（元）)?$/u.test(norm(txt(cell))))) continue;
      for (let wrap = r.parentElement; wrap && form.contains(wrap); wrap = wrap.parentElement) {
        const head = only(leaves(wrap, /^当前项目设置$/u));
        if (!head) continue;
        let band = head.parentElement;
        while (band && wrap.contains(band) && !['当前项目设置', '调控修改规则', '调控任务设置'].every(n => [...band.children].filter(k => norm(txt(k)) ===
            n).length === 1)) band = band.parentElement;
        if (!band) continue;
        const titles = [...band.children].map(k => norm(txt(k))),
          cols = [...r.children];
        if (cols.length < titles.length || cols.length - titles.length > 1) continue;
        if (rowPrice) fail('表单出现多个可匹配的出价行。');
        rowPrice = r;
        cells = cols;
        titlesPrice = titles;
        break;
      }
    }
    const priceCell = title => cells[cells.length - titlesPrice.length + titlesPrice.indexOf(title)];
    check(rowPrice, '调控出价的原项目、修改规则与任务设置三列不明确。');
    const base = priceCell('当前项目设置'),
      rule = priceCell('调控修改规则'),
      quote = priceCell('调控任务设置');
    const unitInTitle = norm(txt(rowPrice.firstElementChild)) === '出价(元)';
    const baseAmount = mode === 'read' && base===rowPrice.firstElementChild ? norm(txt(base)).replace(/^出价[:：]/u,'') : txt(base);
    const parentBidFen = amountFen(baseAmount, unitInTitle),
      listBid = parentInList();
    check(parentBidFen !== null && (listBid === null || listBid === parentBidFen), '父项目行与任务表单的当前出价或单位不符。');
    const rateInput = one(rule, '.oc-row-input-number input'),
      absInput = one(quote, '.oc-row-input-number input');
    const canonical = s => {
      if (!/^\d{1,14}(?:\.\d{1,14})?$/u.test(s)) return null;
      const [w, f = ''] = s.split('.'), rest = f.replace(/0+$/u, '');
      return w.replace(/^0+(?=\d)/u, '') + (rest ? '.' + rest : '');
    };
    const suffix = (input, unit) => {
      const wrap = input?.closest('.oc-row-input-number');
      const label=norm(txt(wrap));
      return wrap && (label === unit || (mode==='read' && unit==='%' && label==='增幅%'));
    };
    const rate = percent && rateInput ? canonical(rateInput.value) : null;
    check(percent ? rate !== null && !absInput && /增幅/u.test(txt(rule)) && suffix(rateInput, '%') :
      !rateInput && absInput && (suffix(absInput, '元') || (unitInTitle && norm(txt(absInput.closest('.oc-row-input-number'))) ===
      '')),
      '无法核实增幅的百分比单位或绝对价的元单位。');
    const taskBidFen = percent ? amountFen(txt(quote), unitInTitle) : amountFen(absInput.value, true);
    const quoteIssue = '调控任务设置的出价没有明确金额或单位。';
    if (priceDetail && taskBidFen === null) return { pending: true, note: quoteIssue };
    check(taskBidFen !== null, quoteIssue);
    if (percent) {
      const [n, f = ''] = rate.split('.'), den = 100n * (10n ** BigInt(f.length)), v = BigInt(parentBidFen) * (den + BigInt(n + f));
      // Only a cent value consistent with the current displayed percentage can confirm a quote.
      const note = '任务的元金额与当前父出价和增幅不一致。';
      const consistent = BigInt(taskBidFen) === (v + den / 2n) / den;
      if (!consistent && (op === 'preview' || priceDetail)) return { pending: true, note };
      check(consistent, note);
    }
    function readBudget() {
      const budgets = ['不限', '设置预算'], group = groupFor(/^调控日预算[*＊]?$/u, budgets);
      const budgetMode = txt(choice(group, budgets));
      let amount = null;
      if (budgetMode === '设置预算') {
        const input = one(group, '.ad-budget__input input') ?? one(form, '.ad-budget__input input');
        amount = input ? amountFen(input.value, true) : null;
        check(amount !== null && /元/u.test(txt(input.closest('.ad-budget__input'))), '任务日预算金额或单位不明确。');
      }
      check(budgets.includes(budgetMode), '任务日预算方式不明确。');
      return {mode: amount === null ? 'unlimited' : 'limited', amountFen: amount};
    }
    const data = {
      accountId: scope.accountId,
      projectId: scope.projectId,
      taskId: task.id,
      name: task.name,
      status: priceDetail ? task.status : match.status,
      enabled: on,
      pricingMode: percent ? 'percent' : 'absolute',
      rate,
      parentBidFen,
      taskBidFen
    };
    if (priceDetail) {
      // Read the already open editor once. An unfamiliar control must not hold up a verified quote.
      try { data.audience = readAudience(); } catch {}
      try {
        const budget = readBudget();
        if (budget.mode === 'unlimited' || budget.amountFen > 0) data.budget = budget;
      } catch {}
      return data;
    }
    const audience = readAudience();
    data.audience = audience;
    data.budget = readBudget();
    if (op === 'detail') return data;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const sameAudience = (a, b) => a && b && ['regions', 'genders', 'ages'].every(k => Array.isArray(a[k]) && Array.isArray(b[k]) &&
      same(a[k], b[k]));
    const evidence = action?.assetEvidence;
    check(evidence?.projectId === scope.projectId && evidence.accountId === scope.accountId && evidence.taskId === task.id &&
      (!evidence.name || evidence.name === task.name) && evidence.status === data.status && evidence.enabled === data.enabled &&
      evidence.pricingMode === data.pricingMode && evidence.parentBidFen === parentBidFen && sameAudience(evidence.audience,
      audience) &&
      (!evidence.budget || (evidence.budget.mode === data.budget.mode && evidence.budget.amountFen === data.budget.amountFen)),
      '任务的父价、平台状态、人群、预算或计价方式已偏离原始证据。');
    const validForm = () => ['text', 'number'].includes(rateInput?.type) && !rateInput.readOnly && usable(rateInput) && rateInput.validity.valid &&
      rateInput.getAttribute('aria-invalid') !== 'true' &&
      !all(form, '[aria-invalid="true"],[role="alert"],.ovui-form-item__message,[class*="error-message"],[class*="error-msg"]').some(
        el =>
        el.matches('[aria-invalid="true"]') || txt(el));
    if (op === 'stage') {
      check(owned.mode === mode && ['draft', 'commit'].includes(mode) && !owned.before, '任务已有其他未结束的准备。');
      check(evidence.rate === rate && evidence.taskBidFen === taskBidFen, '任务旧增幅或有效出价已变化。');
      owned.before = data;
      owned.action = JSON.stringify(action);
      owned.listBid = listBid;
      if (action.kind === 'premiumSwitch') {
        check(on === action.expectedEnabled && usable(toggle) && parentInList() === parentBidFen, '未核实可用的任务开关或父项目现价。');
        owned.stage = 'switchDetail';
        owned.otherInputs = unchangedInputs();
        return { switchReady: true };
      }
      check(action.kind === 'premiumRate' && percent && action.expectedRate === rate && action.targetRate !== rate && validForm(),
        '当前任务并非可编辑的已有百分比任务，或原值、控件校验不符。');
      owned.otherInputs = unchangedInputs(rateInput);
      owned.draftInput = rateInput;
      owned.draftValue = action.targetRate;
      owned.stage = 'typed';
      // Use the actual bound input and the native property setter for frameworks
      // with value tracking. No page-level selector, command or target is user-controlled.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      check(setter, '百分比输入控件不可编辑。');
      inTime();
      rateInput.focus();
      check(rateInput.isConnected && form.contains(rateInput) && usable(rateInput) && !owned.intervened, '增幅输入框已失去归属。');
      setter.call(rateInput, action.targetRate);
      rateInput.dispatchEvent(new Event('input', { bubbles: true }));
      rateInput.dispatchEvent(new Event('change', { bubbles: true }));
      rateInput.blur();
      return { typed: true };
    }
    if (op === 'releaseSwitch') {
      check(owned.mode === 'commit' && owned.action === JSON.stringify(action) && owned.stage === 'switchDetail' &&
        same(data, owned.before) && unchangedInputs() === owned.otherInputs && parentInList() === parentBidFen && usable(toggle) &&
        usable(cancel) && clock(),
        '原任务配置、父出价、开关或许可已变化，未点击任务开关。');
      owned.keepSwitch = true;
      owned.cancelling = true;
      cancel.click();
      return { released: true };
    }
    check(owned.action === JSON.stringify(action) && owned.stage === 'typed' && owned.before && rateInput === owned.draftInput &&
      rate === owned.draftValue && owned.listBid === listBid && same(data.budget, owned.before.budget) &&
      unchangedInputs(rateInput) === owned.otherInputs && validForm() && usable(ok),
      '草稿未通过平台校验、其他表单项发生变化或原输入框已被替换。');
    if (op === 'preview') return data;
    check(op === 'save' && owned.mode === 'commit' && !owned.attempted && clock(), '本次任务的提交许可无效或已过期。');
    owned.attempted = true;
    drop();
    dispatching = true;
    ok.click();
    return { clicked: true };
  }
}
