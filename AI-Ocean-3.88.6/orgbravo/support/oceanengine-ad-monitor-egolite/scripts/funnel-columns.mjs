const people = ['直播间曝光人数', '进入直播间人数', '商品曝光人数', '商品点击人数', '付款成交人数'];
const rates = ['进房率', '商品曝光率', '商品点击率', '点击支付率'];
const targets = [...people, ...rates];
// Names must describe the same stage and unit. 广告展示数、直播间观看数、商品购买等是其他统计口径。
const spellings = {
  进入直播间人数: ['进入直播间人数', '直播间进入人数', '直播间进房人数', '进房人数'],
  商品曝光人数: ['商品曝光人数', '直播间商品曝光人数'],
  商品点击人数: ['商品点击人数', '直播间商品点击人数'],
  付款成交人数: ['付款成交人数', '直播间付款成交人数'],
  进房率: ['进房率', '直播间进房率'],
  商品曝光率: ['商品曝光率', '直播间商品曝光率'],
  商品点击率: ['商品点击率', '直播间商品点击率'],
  点击支付率: ['点击支付率', '直播间点击支付率'],
};
const variants = name => spellings[name] ?? [name];
const normalized = value => (Array.isArray(value) ? value.join('') : String(value ?? '')).normalize('NFKC').replace(/\s/gu, '');
const fieldByTitle = new Map(targets.flatMap(name => variants(name).map(title => [title, name])));

function columnsIn(heads) {
  const positions = new Map();
  heads.forEach((head, index) => {
    const name = fieldByTitle.get(normalized(head));
    if (name) positions.set(name, positions.has(name) ? -2 : index);
  });
  return name => {
    const index = positions.get(name);
    if (index === -2) throw new Error('漏斗字段匹配到多列，请核对口径：' + name);
    return index ?? -1;
  };
}
function coverage(heads, added = []) {
  const position = columnsIn(heads);
  const available = targets.filter(name => position(name) >= 0);
  const missing = targets.filter(name => !available.includes(name));
  const derivable = rates.filter((name, i) => missing.includes(name) && available.includes(people[i]) && available.includes(people[i+1]));
  return { available, missing, added, derivable };
}

function readRow(position, cells) {
  const row = {};
  for (const name of targets) {
    const raw = normalized(cells[position(name)]);
    const isRate = rates.includes(name);
    const pattern = isRate ? /^(?:\d+(?:\.\d+)?)%$/u : /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u;
    const num = pattern.test(raw) ? Number(raw.replace(/[,%]/gu, '')) : NaN;
    row[name] = (isRate ? Number.isFinite(num) : Number.isSafeInteger(num)) ? (isRate ? num/100 : num) : null;
  }
  rates.forEach((name, i) => {
    if (position(name) >= 0) return; // 保留平台原值，包括「--」。
    const numerator = row[people[i+1]], denominator = row[people[i]];
    if (denominator > 0 && numerator !== null) row[name] = numerator/denominator;
  });
  return row;
}

export const pageFunnelReader = heads => readRow.bind(null, columnsIn(heads));
export const readFunnelRow = (heads, cells) => pageFunnelReader(heads)(cells);

export function formatFunnel(row, columns) {
  const values = [];
  for (const name of targets) {
    const direct = columns?.available.includes(name);
    const derived = columns?.derivable?.includes(name);
    const value = row?.[name];
    if (!Number.isFinite(value)) {
      if (direct || derived) values.push(name + ' 未记录');
      continue;
    }
    if (rates.includes(name)) {
      const source = direct ? '（平台列）' : derived ? '（按人数计算）' : '';
      values.push(name + ' ' + (value * 100).toFixed(2) + '%' + source);
    } else {
      values.push(name + ' ' + value.toLocaleString('zh-CN') + ' 人');
    }
  }
  return values.length ? values.join(' · ') : '五维四率暂无可用数值';
}

const versions = {
  smart: { path: '/ad/web/std/manage', identity: '项目名称', button: '[data-e2e="custom_column_columnBtn"] .custom-column-btn button' },
  legacy: { path: '/promotion/promote-manage/ad', identity: '单元名称', button: "xpath=//div[@data-e2e='morefilter__promotionMoreFilter']/ancestor::*[.//div[contains(concat(' ',normalize-space(@class),' '),' custom-column-btn ')]][1]//div[contains(concat(' ',normalize-space(@class),' '),' custom-column-btn ')]//button" },
};
const modal = "//div[contains(concat(' ',normalize-space(@class),' '),' ovui-modal ')][.//div[contains(@class,'oc-custom-column-modal-body')]]";
const action = name => 'xpath=' + modal + "//button[normalize-space(.)='" + name + "']";
const waitOptions = { timeout: 9000 };

function readPage({path, identity, accountId, allowLoading = false}) {
  const url = new URL(location.href);
  const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  if (url.origin !== 'https://ad.oceanengine.com' || url.pathname !== path || url.searchParams.getAll('aadvid').join(',') !== accountId ||
      ![...document.querySelectorAll('button.navigator-dropdown-button')].some(el => visible(el) && el.innerText.split('\n').some(line => line.trim().normalize('NFKC') === 'ID:' + accountId))) {
    throw new Error('漏斗列检查时页面或账户与本轮不符');
  }
  const headRows = [...document.querySelectorAll('table')].filter(el => visible(el) && !el.closest('.info-drawer,.ovui-modal'))
    .map(table => [...(table.rows[0]?.cells ?? [])].map(cell => cell.innerText.trim())).filter(heads => heads.includes(identity));
  if (headRows.length === 0 && allowLoading) return [];
  if (headRows.length !== 1) throw new Error('未定位到本轮唯一广告列表表头');
  return headRows[0];
}

function pickerState() {
  const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const modals = [...document.querySelectorAll('.ovui-modal')].filter(visible);
  const dialogs = modals.filter(m => m.querySelector('.oc-custom-column-modal-body'));
  if (modals.length > 1 || (modals.length && dialogs.length !== 1)) throw new Error('有其他弹窗，请先回到广告列表');
  if (!dialogs.length) {
    const menu = [...document.querySelectorAll('button')].some(b => visible(b) && b.innerText.trim() === '自定义列');
    return {stage:menu ? 'menu' : 'closed'};
  }
  const choices = [...dialogs[0].querySelectorAll('.metric-select-area .select-item .metric-item-checkbox label')];
  if (!choices.length) return {stage:'loading'};
  return {stage:'picker', choices:choices.map(label => {
    const input = label.querySelector('input[type="checkbox"]');
    if (!input) throw new Error('自定义列未找到复选框');
    const name = label.innerText.trim();
    const group = label.closest('.metric-select-area').querySelector('.first-title').innerText.trim();
    const section = label.closest('.select-item').querySelector('.second-title').innerText.trim();
    return {name, id:[group,section,name].join('/'), checked:input.checked, disabled:input.disabled};
  })};
}
async function waitPicker(page, stages) {
  for (let i = 0; i < 50; i++) {
    const state = await page.evaluate(pickerState);
    if (stages.includes(state.stage)) return state;
    if (i < 49) await page.waitForTimeout(120);
  }
  throw new Error('自定义列面板状态未就绪：' + stages.join('/'));
}

export async function ensureFunnelColumns(page, {version, accountId, visibleOnly = false}) {
  const view = versions[version];
  if (!view || typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) throw new Error('漏斗列检查需要版本和完整户号');
  const scope = {path:view.path, identity:view.identity, accountId};
  const heads = await page.evaluate(readPage, scope);
  const initial = coverage(heads);
  if (visibleOnly || !initial.missing.length) return initial;
  if ((await page.evaluate(pickerState)).stage !== 'closed') throw new Error('请从已关闭自定义列的广告列表开始检查');
  await page.click(view.button, {label:'打开广告列表自定义列'});
  let dialog = await waitPicker(page, ['menu','picker']);
  if (dialog.stage === 'menu') {
    await page.click('loc=role:button[name="自定义列"]', {label:'打开指标选择面板'});
    dialog = await waitPicker(page, ['picker']);
  }
  const selected = new Set(dialog.choices.filter(c => c.checked).map(c => c.id));
  const added = [];
  let applying = false;
  try {
    for (const name of initial.missing) {
      const options = dialog.choices.filter(c => variants(name).includes(normalized(c.name)));
      if (options.length > 1) throw new Error('自定义列有多个同名候选：' + name);
      const option = options[0];
      if (!option || option.disabled) continue;
      if (option.checked) throw new Error('自定义列已勾选但广告表头没有对应字段：' + name);
      // All matched names are from the fixed allowlist.
      const xpath = 'xpath=' + modal + "//div[contains(concat(' ',normalize-space(@class),' '),' metric-item-checkbox ')]/label[normalize-space(.)='" + option.name + "']";
      await page.click(xpath, {label:'勾选缺少的漏斗列'});
      selected.add(option.id);
      added.push(name);
    }
    if (added.length) {
      const current = await page.evaluate(pickerState);
      const checked = current.choices?.filter(c => c.checked);
      if (!checked || checked.length !== selected.size || checked.some(c => !selected.has(c.id))) throw new Error('所选列未与原选项及补选字段一致');
      await page.evaluate(readPage, scope);
      applying = true;
      await page.click(action('确定'), {label:'应用已核对的列设置'});
    } else {
      await page.click(action('取消'), {label:'关闭已核对的列设置'});
    }
  } catch (error) {
    if (!applying && (await page.evaluate(pickerState)).stage === 'picker') await page.click(action('取消'), {label:'撤销未提交的列选择'});
    throw error;
  }
  await page.waitForFunction(() => ![...document.querySelectorAll('.oc-custom-column-modal-body')].some(el=>el.getBoundingClientRect().width), undefined, waitOptions);
  if (!added.length) return coverage(await page.evaluate(readPage, scope));
  for (let i = 0; i < 50; i++) {
    const after = await page.evaluate(readPage, {...scope, allowLoading:true});
    const position = columnsIn(after);
    if (heads.filter(Boolean).every(name => after.includes(name)) && added.every(name => position(name) >= 0)) return coverage(after, added);
    if (i < 49) await page.waitForTimeout(120);
  }
  throw new Error('自定义列已提交，尚未从广告表头核实新增列及原有列');
}
