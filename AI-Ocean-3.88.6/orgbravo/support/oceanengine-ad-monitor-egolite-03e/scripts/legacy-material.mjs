import { setTimeout as delay } from 'node:timers/promises';
import { filteredUnitUrl, goToUnitPage, matchesLegacyList, readUnitScope, unfilteredUnits } from './legacy-list.mjs';
import { legacyDrawerUnitId, legacyMetricColumns, selectedLegacyMaterial } from './legacy-scope.mjs';

const drawer = '.info-drawer';
const firstPage = "xpath=//div[contains(concat(' ',normalize-space(@class),' '),' info-drawer ')]//li[contains(@class,'ovui-page-turner__item') and normalize-space(.)='1']";
const nextPage = drawer + ' .ovui-page-turner__next-icon';
const singlePageSettleMs = 1250;
const openingReason = '等待单元抽屉切换';

class MaterialOpeningTimeout extends Error {
  constructor() {
    super('旧版单元素材：' + openingReason + '超时');
  }
}

class MaterialRowsTimeout extends Error {
  constructor(reason) {
    super('旧版单元素材：' + reason + '超时');
  }
}

class MaterialTableMismatch extends Error {
  constructor(message, singlePage = false, candidate) {
    super('旧版单元素材：' + message);
    this.singlePage = singlePage;
    if (candidate) Object.defineProperty(this, 'candidate', {value:candidate});
  }
}

function fail(message) {
  throw new Error('旧版单元素材：' + message);
}

function xpathLiteral(value) {
  if (!value.includes("'")) return "'" + value + "'";
  if (!value.includes('"')) return '"' + value + '"';
  return 'concat(' + value.split("'").map(part => "'" + part + "'").join(',"\'",') + ')';
}

function nameEntry(id, name) {
  // 名称与完整 ID 必须属于同一个名称单元格。操作列中的「编辑」也可能与广告重名。
  const cell = "//tr/td[descendant-or-self::*[translate(normalize-space(.),'： ',':')='ID:" + id + "']]";
  return 'xpath=' + cell + '//span[not(*) and contains(@class,"oc-typography-value-int") and normalize-space(.)=' +
    xpathLiteral(name.trim().replace(/[ \t\r\n]+/gu, ' ')) + ']';
}

function centerNameEntry(xpath) {
  const matches = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
  if (matches.snapshotLength !== 1) return false;
  // 旧版窗口底边会拦截名称点击，先将同一名称滚到列表可点击区域。
  matches.snapshotItem(0).scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
  return true;
}

// ego 的 evaluate 在页面中执行，此函数仅依赖当前渲染的 DOM 和地址。
function inspectMaterial({ accountId, day, unitId, table, includeMaterialPayments = true, verifyReadOnly = false, requireHeader = false, afterClose = false }) {
  const visible = element => element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
  const text = element => element.innerText.trim();
  const lines = element => text(element).split('\n').map(line => line.trim());
  const dates = root => [...root.querySelectorAll('input')].filter(input => visible(input) &&
    ['请选择开始日期', '请选择结束日期'].includes(input.placeholder)).map(input => input.value);
  const loading = reason => ({ state: 'loading', reason });
  const pendingRows = reason => ({ state: 'loading', reason, pendingRows: true });
  const wrong = reason => ({ state: 'invalid', reason });
  const url = new URL(location.href);
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password ||
      !/^\/promotion\/promote-manage\/ad\/?$/u.test(url.pathname) ||
      url.searchParams.getAll('aadvid').length !== 1 || url.searchParams.get('aadvid') !== accountId) return wrong('当前网址或户号不匹配');
  const panels = [...document.querySelectorAll('.info-drawer')].filter(visible);
  const hash = new URLSearchParams(url.hash.replace(/^#\??/u, ''));
  const targetIds = hash.getAll('drawer_target_id');
  if (targetIds.length > 1 || (targetIds.length && targetIds[0] !== unitId)) return wrong('详情与所选单元 ID 不一致');
  if (requireHeader) {
    if (!document.body || document.readyState==='loading') return loading('等待单元抽屉切换');
    const checked = selector => [...document.querySelectorAll(selector)].filter(visible);
    const labels = checked('[data-e2e="ad__navigatorUser_dropdown_button_container"] .navigator-ocean-oc-typography-value-int');
    const exact = /(?:^|\s)ID\s*:\s*(\d+)(?=\s|$)/giu;
    const ids = elements => elements.flatMap(el=>[...text(el).normalize('NFKC').matchAll(exact)].map(item=>item[1]));
    const marked=ids(labels);
    const accounts=marked.length?marked:ids(checked('.navigator-ocean-navigator-user-account-info-description-default'));
    if (!accounts.length) return loading('等待单元抽屉切换');
    if (accounts.length!==1 || accounts[0]!==accountId) return wrong('详情重载后的顶栏户号不符');
  }
  if (verifyReadOnly) {
    const failure = /(?:无(?:查看|访问|查询)?权限|权限不足|未授权|请(?:重新)?登录|登录已过期|扫码登录|安全验证)/u;
    const editors = 'input[type="password"],.ovui-modal,[data-dirty="true"],[data-unsaved="true"],.edit-bid,.edit-budget,' +
      '.oriented-control,textarea:not([readonly]),[contenteditable="true"],.ovui-popover input,.ovui-popover button,' +
      'tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
    const blocked = Boolean(globalThis.onbeforeunload) || [...document.querySelectorAll(editors)].some(visible) ||
      [...document.querySelectorAll('.ovui-drawer,[role="dialog"],[aria-modal="true"]')]
        .some(el => visible(el) && !panels.some(panel => el===panel || el===panel.closest('.ovui-drawer')) &&
          !(afterClose && !panels.length && !url.hash && el.matches('.ovui-drawer')));
    if (blocked || failure.test(document.title)) return wrong('素材详情权限或页面状态无法核实');
    const messages = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = messages.nextNode(); node; node = messages.nextNode()) {
      const el = node.parentElement;
      if (failure.test(node.nodeValue) && el && !el.closest('script,style,tr') && visible(el)) return wrong('素材详情权限或页面状态无法核实');
    }
  }
  if (!panels.length) {
    if (targetIds.length) return loading('等待单元抽屉切换');
    // 这里只判断抽屉是否已退出。列表条件由 readUnitScope 限定在单元工具区另行核对。
    return { state: 'list' };
  }
  if (panels.length !== 1) return wrong('存在多个可见单元抽屉');
  const panel = panels[0], info = lines(panel);
  const id = info.map(line => /^单元ID\s*[:：]\s*(\d+)$/u.exec(line)).find(Boolean)?.[1];
  if (id && id !== unitId) return wrong('详情与所选单元 ID 不一致');
  if (id !== unitId) return loading('等待单元 ID 回显');
  const period = dates(panel);
  if (period.length !== 2 || period.some(date => date !== day)) return loading('等待单元详情起止日期均为目标日');
  if (!table) {
    const controls = [...document.querySelectorAll('.oc-drawer-close')].filter(visible);
    if (controls.length !== 1) return { state: 'drawer', canClose: false };
    const close = controls[0], box = close.getBoundingClientRect();
    return { state: 'drawer', canClose: close.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
  }
  if (!info.includes('素材详情')) return loading('等待素材详情');
  const tables = [...panel.querySelectorAll('table')].filter(t => visible(t) && t.rows.length);
  const normalize = str => str.normalize('NFKC').replace(/\s+/gu, '');
  const head = tables.find(t => [...t.rows[0].cells].some(c => normalize(text(c)) === '素材名称和ID'));
  if (!head) {
    const onlyLive = info.includes('单元素材设置') && !info.includes('基础素材数据') &&
      info.some((line, i) => line === '直播间画面' && info[i - 1] === '素材形式') &&
      !info.some(line => line.includes('自选素材'));
    return onlyLive ? { state: 'live' } : loading('等待基础素材数据或明确的直播间画面直投设置');
  }
  const scope = head.closest('.material-table-content') ?? head.parentElement.parentElement;
  if ([...scope.querySelectorAll('[aria-busy="true"],.ovui-table__loading')].some(visible)) return loading('素材表正在加载');
  const headers = [...head.rows[0].cells].map(c => normalize(text(c)));
  const nameIndex = headers.indexOf('素材名称和ID');
  const readCells = row => [...row.cells].map((cell, i) => !includeMaterialPayments && /付费|支付|成交/u.test(headers[i]) ? '' : text(cell));
  const summary = head.rows[1] && readCells(head.rows[1]);
  const total = /^总计\s*([\d,]+)\s*[条项]$/u.exec(summary?.[nameIndex] ?? '');
  if (!total) return loading('等待素材表汇总行');
  const count = Number(total[1].replaceAll(',', ''));
  if (!Number.isSafeInteger(count)) return wrong('素材总条数无效');
  const footerCounts = info.map(line => /^共\s*([\d,]+)\s*条记录$/u.exec(line))
    .filter(Boolean).map(match => Number(match[1].replaceAll(',', '')));
  if (footerCounts.some(value => value !== count)) return loading('等待素材汇总与本表分页一起更新');
  const empty = lines(scope).some(line => /^(?:暂无(?:素材|数据)|哎呀，暂无数据)$/u.test(line));
  // 首次加载会短暂出现「总计 0 条」和空指标，不能由此判定无素材。
  if (!count && !empty) return pendingRows('等待明确空表或真实素材行');
  const bodies = tables.filter(t => t !== head && scope.contains(t) &&
    [...t.rows].some(r => r.cells[nameIndex] && /(?:^|\n)\s*(?:素材)?ID\s*[:：]\s*\d+|直播间画面/u.test(text(r.cells[nameIndex]))));
  if (bodies.length > 1) return wrong('无法唯一确定素材明细表');
  if (count && !bodies.length) return pendingRows('等待素材明细行');
  const records = [...(bodies[0]?.rows ?? [])].filter(r => r.cells.length === headers.length)
    .map(r => {
      const sw = r.querySelector('.ovui-switch');
      return { cells: readCells(r), enabled: sw ? sw.classList.contains('ovui-switch--checked') : null };
    });
  const active = [...panel.querySelectorAll('li.ovui-page-turner__item--active')].filter(visible);
  const arrows = [...panel.querySelectorAll('.ovui-page-turner__next-icon')].filter(visible);
  if (active.length > 1 || arrows.length > 1) return wrong('素材分页不唯一');
  const pageNumber = active.length ? Number(text(active[0])) : 1;
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) return wrong('素材页码无效');
  return { state: 'table', headers, summary, count, records, pageNumber,
    emptyFooter: count === 0 && footerCounts.includes(0), hasNext: arrows.length > 0 &&
    !arrows[0].closest('li')?.classList.contains('ovui-page-turner__item--disabled') };
}

function spendFen(value) {
  const [yuan, fraction = ''] = String(value).split('.');
  return Number(yuan + fraction.padEnd(2, '0'));
}

function formatFen(value) {
  const digits = String(value).padStart(3, '0');
  return digits.slice(0, -2) + '.' + digits.slice(-2);
}

function metric(value, money) {
  const s = value?.normalize('NFKC').trim();
  if (!s || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(s)) return null;
  const decimal = s.replaceAll(',', '');
  const n = Number(decimal);
  if (!money) return Number.isSafeInteger(n) ? n : null;
  const fen = spendFen(decimal);
  return Number.isSafeInteger(fen) && spendFen(n) === fen ? n : null;
}

function parseTable(view, {includeMaterialPayments, allowApproximateMaterials}) {
  const index = name => {
    const position = view.headers.indexOf(name);
    if (position < 0 || position !== view.headers.lastIndexOf(name)) fail('素材表字段缺失或重复：' + name);
    return position;
  };
  const title = index('素材名称和ID'), state = index('素材状态');
  const positions = Object.entries(legacyMetricColumns).filter(([key]) => includeMaterialPayments !== false || key !== 'paid').map(([key, name]) => [key, index(name)]);
  const read = cells => Object.fromEntries(positions.map(([key, position]) => [key, metric(cells[position], key === 'spend')]));
  const summary = read(view.summary);
  const values = Object.values(summary);
  if (!view.count) {
    if (view.records.length || values.some(v => v !== null && v !== 0)) fail('空表与素材汇总不一致');
    // 汇总空白时还需素材区域的明确空态（由 DOM 检查）及本抽屉的零记录分页。
    if (values.includes(null) && !view.emptyFooter) return null;
    return { ...view, summary: values.every(v => v === null) ? null : summary, rows: [] };
  }
  if (values.includes(null)) return null;
  const rows = [];
  for (const { cells, enabled } of view.records) {
    const labels = cells[title].split('\n').map(line => line.trim()).filter(Boolean);
    const ids = labels.flatMap(line => /^(?:素材)?ID\s*[:：]\s*(\d+)$/u.exec(line)?.slice(1) ?? []);
    if (allowApproximateMaterials && new Set(ids).size > 1) fail('素材明细出现多个素材 ID');
    const id = ids[0] ?? null;
    const name = labels.find(line => !/^(?:素材)?ID\s*[:：]\s*\d+$/u.test(line) && !/^(?:首发|优质)$/u.test(line));
    if (!name || (!id && name !== '直播间画面')) fail('素材明细缺少可识别的名称或完整 ID');
    const values = read(cells);
    if (Object.values(values).includes(null)) fail('素材指标缺数，未将其记为零：' + (id || name));
    rows.push({ id, name, status: cells[state] || null, enabled, ...values });
  }
  return { ...view, summary, rows };
}

async function observe(page, binding, { table = false, opening = false, accept, timeout = 10000, allowTimeout = false }) {
  const start = Date.now();
  let reason = opening && (binding.requireHeader || binding.pageEnd) ? openingReason : '等待单元视图切换';
  let emptySince = null;
  let pendingRows = false;
  do {
    let view = await page.evaluate(inspectMaterial, { ...binding, table });
    if (view.state === 'invalid') fail(view.reason);
    if (view.state === 'table') view = parseTable(view, binding) ?? { state: 'loading', reason: '等待读入素材表汇总指标' };
    if (view.state === 'table' && view.count === 0) {
      // 打开或刷新时表格可能短暂同时画出空态与零记录；只对空表做短暂的稳定性复核。
      const now = Date.now();
      emptySince ??= now;
      if (now - emptySince < 300) view = {state: 'loading', reason: '等待素材空态稳定'};
    } else emptySince = null;
    if (accept(view)) return view;
    pendingRows = view.state === 'loading' && view.pendingRows === true;
    reason = view.reason ?? reason;
    await delay(100);
  } while (Date.now() - start < timeout);
  if (allowTimeout) return null;
  if (opening && reason === openingReason) throw new MaterialOpeningTimeout();
  if (pendingRows) throw new MaterialRowsTimeout(reason);
  fail(reason + '超时');
}

function safeReturnUrl(href, accountId) {
  const u = new URL(href);
  if (u.hash || !matchesLegacyList(u, accountId)) fail('不能确认原单元列表网址');
  const saved = new URL(u.pathname, u.origin);
  saved.searchParams.set('aadvid', accountId);
  try {
    const cost = JSON.parse(decodeURIComponent(u.searchParams.get('filter_stat_cost') ?? ''));
    if (cost?.field !== 'stat_cost' || !/^0+\.10*$/u.test(String(cost.lower)) || cost.upper !== '') return null;
    for (const key of ['filter_project_status', 'filter_promotion_status']) {
      if (!u.searchParams.has(key)) continue;
      const statuses = JSON.parse(decodeURIComponent(u.searchParams.get(key)));
      if (!Array.isArray(statuses) || statuses.length !== 1 || statuses[0] !== -1) return null;
    }
  } catch { return null; }
  for (const key of ['filter_stat_cost', 'filter_project_status', 'filter_promotion_status']) {
    if (u.searchParams.getAll(key).length > 1) return null;
    if (u.searchParams.getAll(key).length === 1) saved.searchParams.set(key, u.searchParams.get(key));
  }
  return saved.searchParams.has('filter_stat_cost') ? saved.href : null;
}

async function verifiedList(page, binding) {
  const started = Date.now();
  do {
    const scope = await readUnitScope(page, binding);
    if (scope.ready) {
      if (binding.pageEnd && new URL(scope.url).hash) fail('页尾补采前原单元列表地址片段未核实');
      return scope.url;
    }
    await delay(100);
  } while (Date.now() - started < 10000);
  fail('单元列表的户号、日期、状态或消耗筛选未核实');
}

async function closeDrawer(page, binding, returnUrl) {
  const ready = await observe(page, binding, { accept: v => v.state === 'list' || (v.state === 'drawer' && v.canClose), timeout: 1800, allowTimeout: true });
  if (ready?.state === 'list') {
    await verifiedList(page, binding);
    return false;
  }
  if (ready?.canClose) {
    await page.click('.oc-drawer-close', { label: '返回单元筛选结果' });
    // 内容先卸载，外层仍可能在退场。列表门禁会等外壳退出并再次核实可操作状态。
    if (await observe(page, {...binding, afterClose:true}, { accept: v => v.state === 'list', timeout: 1800, allowTimeout: true })) {
      await verifiedList(page, binding);
      return false;
    }
  }
  const view = await page.evaluate(inspectMaterial, { ...binding, table: false });
  if (view.state !== 'drawer' || !returnUrl) fail('未能确认关闭抽屉或安全返回原筛选列表');
  await page.goto(returnUrl, { timeout: 15000 });
  await verifiedList(page, binding);
  return true;
}

async function recoverOpening(page, binding, returnUrl, timeoutError, {reloadDetail = false} = {}) {
  const view = await page.evaluate(inspectMaterial, {...binding, table:false});
  if (view.state === 'invalid') fail(view.reason);
  // 身份和日期已经回显的迟到抽屉可以继续读，无须将它关掉再点名称。
  if (view.state === 'drawer') return 'drawer';
  if (view.state !== 'list' && view.reason !== openingReason) throw timeoutError;
  const scope = await readUnitScope(page, binding, {pendingUnitId:binding.unitId});
  if (!scope.ready) throw timeoutError;
  const url = new URL(scope.url);
  if (!url.hash) return 'list';
  const hash = new URLSearchParams(url.hash.replace(/^#\??/u, ''));
  if (reloadDetail && view.reason === openingReason && hash.size === 3 &&
      matchesLegacyList(url, binding.accountId) && legacyDrawerUnitId(url.hash) === binding.unitId) {
    if (await page.url() !== scope.url) throw timeoutError;
    await page.reload({timeout:15000});
    return 'reloaded';
  }
  if (!returnUrl) throw timeoutError;
  await page.goto(returnUrl, {timeout:5000});
  return 'returned';
}

async function closeDisputedMaterial(page, binding, error, retain, pageEnd = false) {
  const readAt = new Date().toISOString();
  const pending = error instanceof MaterialRowsTimeout;
  const candidate = pageEnd ? null : error.candidate;
  if (pageEnd) error.message += '，页尾补采未能核实素材';
  else error.message += pending ? '，重读一次后仍未取得可核实素材' : '，重读一次后仍未对齐';
  try {
    await closeDrawer(page, pageEnd || pending || candidate ? {...binding, verifyReadOnly:true} : binding, null);
  } catch (cause) {
    error.message += '，未能核实已返回单元列表';
    error.cause = cause;
    throw error;
  }
  if (!retain) throw error;
  if (candidate) return {...tableData(binding, candidate, true), accuracy:'approximate', issue:error.message, readAt};
  return {kind:'unverified', totalCount:null, rows:[], issue:error.message, readAt};
}

const identity = row => row.id ?? '@直播间画面';

function tableMismatch(rows, summary, checkedFields) {
  const mismatches = [];
  for (const [key, name] of checkedFields) {
    const money = key === 'spend';
    const actual = rows.reduce((sum, row) => sum + (money ? spendFen(row[key]) : row[key]), 0);
    const expected = money ? spendFen(summary[key]) : summary[key];
    if (!Number.isSafeInteger(actual)) fail('素材' + name + '合计超出可核对范围');
    if (actual === expected) continue;
    const print = money ? formatFen : String;
    mismatches.push(`素材${name}合计与首页汇总不一致：明细 ${print(actual)}，汇总 ${print(expected)}`);
  }
  return mismatches.join('。');
}

function tableData(binding, {allRows, summary, pages}, includeAllMaterials) {
  const legacySelection = binding.includePayments !== false && binding.includeMaterialPayments !== false;
  const rows = allRows.filter(row => !legacySelection || selectedLegacyMaterial(row)).sort((a, b) => b.spend - a.spend);
  return {kind:'table', totalCount:allRows.length, rows, summary, pages, note:'', ...(includeAllMaterials && {allRows})};
}

async function settleSinglePage(page, binding, identities, checkedFields, mismatch) {
  const expectedIds = identities.sort().join('|');
  let signature, candidate;
  const verified = await observe(page, binding, {table:true, timeout:singlePageSettleMs, allowTimeout:true, accept:view => {
    candidate = undefined;
    if (view.state === 'list' || view.state === 'live') fail('复核期间原单元素材表已离开');
    if (view.state !== 'table' || view.pageNumber !== 1 || view.hasNext || view.count !== identities.length ||
        view.rows.map(identity).sort().join('|') !== expectedIds) {
      signature = undefined;
      return false;
    }
    const issue = tableMismatch(view.rows, view.summary, checkedFields);
    if (issue) {
      mismatch = issue;
      if (binding.allowApproximateMaterials) candidate = {allRows:view.rows, summary:view.summary, pages:1};
      signature = undefined;
      return false;
    }
    // 表头和明细可能分批替换，连续两次完整相符才收下本页新快照。
    const current = JSON.stringify([view.summary, view.rows]);
    if (current === signature) return true;
    signature = current;
    return false;
  }});
  if (!verified) throw new MaterialTableMismatch(mismatch, true, candidate);
  return verified;
}

async function readPages(page, binding, reopen, includeAllMaterials) {
  const read = (accept, opening = false) => observe(page, binding, { table: true, opening, accept });
  const ready = v => v.state === 'live' || v.state === 'table';
  let openingSeen = false;
  let view = await read(v => {
    // 首次进入单元页时平台可能补发 UUID，把刚打开的详情退回列表。
    if (v.state === 'loading' && v.reason === openingReason) openingSeen = true;
    // 详情重载后也可能直接回到无片段的列表，顶栏、列表范围会在补点前重新核实。
    return ready(v) || ((openingSeen || (binding.requireHeader && !binding.pageEnd)) && v.state === 'list');
  }, true);
  if (view.state === 'list') {
    const address = await verifiedList(page, binding);
    if (binding.requireHeader && new URL(address).hash) fail('详情重载后出现未核实的列表地址片段');
    await reopen();
    view = await read(ready, true);
  }
  if (view.state === 'live') return { kind: 'live', totalCount: null, rows: [], note: '平台仅显示素材形式「直播间画面」，素材级指标未记录。' };
  if (!view.count) return { kind: 'empty', totalCount: 0, rows: [], summary: view.summary, pages: 1, note: '平台明确显示素材表为空。' };
  if (view.pageNumber !== 1) {
    const originalCount = view.count;
    const prior = view.rows.map(identity).join('|');
    await page.click(firstPage, { label: '回到素材第一页' });
    view = await read(v => v.state === 'table' && v.pageNumber === 1 && v.rows.map(identity).join('|') !== prior);
    if (view.count !== originalCount) fail('回到首页时素材总条数变化，请重新读取');
  }
  const { summary, count } = view, seen = new Map();
  const checkedFields = Object.entries(legacyMetricColumns).filter(([key]) => binding.includeMaterialPayments !== false || key !== 'paid');
  for (let number = 1; number <= count + 1; number++) {
    if (view.count !== count) fail('读取期间素材总条数变化，请从首页重新读取');
    if (number > 1) {
      const changed = checkedFields.filter(([key]) => view.summary[key] !== summary[key]);
      if (changed.length) {
        const details = changed.map(([key, name]) => {
          const print = value => key === 'spend' ? formatFen(spendFen(value)) : String(value);
          return `${name}首页 ${print(summary[key])}，第 ${number} 页 ${print(view.summary[key])}`;
        });
        throw new MaterialTableMismatch('分页期间素材汇总变化：' + details.join('。'));
      }
    }
    const before = seen.size;
    const pageIds = new Set();
    for (const row of view.rows) {
      const key = identity(row);
      if (binding.allowApproximateMaterials && (pageIds.has(key) || (row.id !== null && seen.has(key)))) {
        fail('素材明细 ID 重复，无法核实完整列表');
      }
      pageIds.add(key);
      seen.set(key, { ...row, enabled: row.enabled ?? seen.get(key)?.enabled ?? null });
    }
    if (seen.size === before && view.hasNext) fail('素材翻页没有读取到新的明细');
    if (!view.hasNext) {
      if (seen.size !== count) fail('素材列表未收齐，实际读取 ' + seen.size + '/' + count + ' 条');
      let all = [...seen.values()], materialSummary = summary;
      const mismatch = tableMismatch(all, materialSummary, checkedFields);
      if (mismatch) {
        if (number !== 1) {
          const candidate = binding.allowApproximateMaterials ? {allRows:all, summary, pages:number} : undefined;
          throw new MaterialTableMismatch(mismatch, false, candidate);
        }
        const settled = await settleSinglePage(page, binding, [...seen.keys()], checkedFields, mismatch);
        all = settled.rows;
        materialSummary = settled.summary;
      }
      return tableData(binding, {allRows:all, summary:materialSummary, pages:number}, includeAllMaterials);
    }
    const prior = view.rows.map(identity).join('|');
    await page.click(nextPage, { label: '读取下一页素材' });
    view = await read(v => v.state === 'table' && v.pageNumber === number + 1 && v.rows.map(identity).join('|') !== prior);
  }
  fail('素材分页超过首次回显的条数，无法确认末页');
}

export async function readUnitMaterials(page, { accountId, day, unit, listPage = 1, includeAllMaterials = false, fullData = false,
  positiveSpendOnly = false, includePayments = true, includeMaterialPayments = includePayments, retainMaterialMismatch = false,
  allowApproximateMaterials = false, openingRetry = 'immediate' }) {
  if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId) || typeof unit?.id !== 'string' || !/^\d+$/u.test(unit.id) ||
      typeof unit.name !== 'string' || !unit.name.trim() || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
    fail('需要完整数字户号、单元 ID、单元名称和统计日');
  }
  const pageEnd = openingRetry === 'pageEnd';
  const binding = { accountId, day, unitId: unit.id, ...(pageEnd && {pageEnd:true,requireHeader:true,verifyReadOnly:true}), fullData, positiveSpendOnly, includePayments, includeMaterialPayments,
    allowApproximateMaterials: retainMaterialMismatch === true && allowApproximateMaterials === true };
  const original = await verifiedList(page, binding);
  const returnUrl = fullData ? filteredUnitUrl(accountId,{unfiltered:unfilteredUnits(binding)}) : safeReturnUrl(original, accountId);
  const selector = nameEntry(unit.id, unit.name);
  const open = async () => {
    if (!await page.evaluate(centerNameEntry, selector.slice('xpath='.length))) fail('未能唯一定位本单元的名称');
    await page.click(selector, {label:'查看单元名称下的素材'});
  };
  let readBinding = binding;
  let reopened = false;
  const reopen = async () => {
    if (retainMaterialMismatch && reopened) throw new MaterialOpeningTimeout();
    reopened = true;
    if (readBinding.requireHeader && listPage > 1) await goToUnitPage(page, listPage, readBinding);
    await open();
  };
  const retryOpening = openingRetry === 'immediate' ? reopen : async () => { throw new MaterialOpeningTimeout(); };
  const read = () => readPages(page, readBinding, retryOpening, includeAllMaterials);
  const finishUnopened = async (error, recovered) => {
    // A slow detail can appear just after the bounded second opening wait.
    // Read that same confirmed unit without dispatching another name click.
    const recovery = recovered ?? await recoverOpening(page, readBinding, returnUrl, error);
    if (recovery === 'drawer') {
      const checked={...readBinding,verifyReadOnly:true};
      const data=await readPages(page,checked,async()=>{throw error;},includeAllMaterials);
      const readAt=new Date().toISOString();
      await closeDrawer(page,checked,returnUrl);
      return {...data,readAt};
    }
    await verifiedList(page, binding);
    let retry = reopened ? '重开一次' : '复核迟到的详情';
    if (readBinding.requireHeader) retry = reopened ? '详情重载并补点名称一次' : '详情重载一次';
    const deferredOpening = openingRetry === 'deferred' && !reopened;
    let issue = retry+'后仍未取得素材';
    if (deferredOpening) issue = readBinding.requireHeader ? '详情重载后仍未取得素材' : '尚未取得素材';
    if (pageEnd) issue = '页尾补采仍未取得素材';
    return {kind:'unverified', totalCount:null, rows:[], issue:error.message+'，'+issue+'，已核实返回原列表',
      ...(deferredOpening && {deferredOpening:true}), readAt:new Date().toISOString()};
  };
  await open();
  let data;
  try {
    data = await read();
  } catch (error) {
    const rowsPending = retainMaterialMismatch === true && error instanceof MaterialRowsTimeout;
    const mismatch = error instanceof MaterialTableMismatch;
    const openingTimeout = retainMaterialMismatch && error instanceof MaterialOpeningTimeout;
    const recovery = openingTimeout ? await recoverOpening(page, binding, returnUrl, error, {reloadDetail:!pageEnd}) : null;
    const readDetail = recovery === 'drawer' || recovery === 'reloaded';
    if (openingTimeout && !readDetail && openingRetry !== 'immediate') return finishUnopened(error, recovery);
    if (pageEnd && (rowsPending || mismatch)) return closeDisputedMaterial(page, binding, error, true, true);
    if (retainMaterialMismatch && reopened && !readDetail) {
      if (openingTimeout) return finishUnopened(error, recovery);
      if (rowsPending || (mismatch && error.candidate)) return closeDisputedMaterial(page, binding, error, true);
      throw error;
    }
    if (readDetail) {
      readBinding = {...binding, verifyReadOnly:true, requireHeader:recovery === 'reloaded'};
    } else if (openingTimeout) {
      if (recovery === 'returned' || listPage > 1) await goToUnitPage(page, listPage, binding);
      await reopen();
    } else {
      if (!mismatch && !rowsPending) throw error;
      // 同一素材表暂缺行或单页差额未稳定时，刷新已核实列表再重开，避免沿用抽屉缓存。
      const navigated = await closeDrawer(page, rowsPending ? {...binding, verifyReadOnly:true} : binding, rowsPending ? null : returnUrl);
      const reload = (rowsPending || error.singlePage) && !navigated;
      if (reload) await page.reload({timeout:5000});
      if (listPage > 1 || reload) await goToUnitPage(page, listPage, binding);
      await reopen();
    }
    try {
      data = await read();
    } catch (retryError) {
      if (retainMaterialMismatch && retryError instanceof MaterialOpeningTimeout) return finishUnopened(retryError);
      if (retainMaterialMismatch === true && retryError instanceof MaterialRowsTimeout) return closeDisputedMaterial(page, readBinding, retryError, true, pageEnd);
      if (retryError instanceof MaterialTableMismatch && (pageEnd || mismatch || retryError.candidate)) {
        return closeDisputedMaterial(page, readBinding, retryError, retainMaterialMismatch === true, pageEnd);
      }
      throw retryError;
    }
    if (mismatch && data.kind !== 'table') fail('重读时素材表范围变化，无法复核汇总指标');
  }
  const readAt = new Date().toISOString();
  await closeDrawer(page, readBinding, returnUrl);
  return { ...data, readAt };
}
