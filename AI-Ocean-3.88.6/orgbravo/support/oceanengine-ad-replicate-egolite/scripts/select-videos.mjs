import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { egoModuleScript, egoPageOptions, runEgoMain, runEgoScript } from '../../ego-cli.mjs';

// Each action resolves the intended UI and rechecks the draft, account and drawer in one DOM turn.
export function libraryUI({ account, op, id, pageNumber, countBefore, samePage, expectedFormIds }) {
  const stop = reason => { throw Error(reason); };
  const url = new URL(location.href);
  if (url.origin !== 'https://ad.oceanengine.com' || url.pathname !== '/ad/web/std/ad/create'
      || url.searchParams.getAll('aadvid').length !== 1 || url.searchParams.get('aadvid') !== account
      || ['project_id','promotion_id','ad_id','is_update','is_edit','edit','is_select'].some(key => url.searchParams.has(key))
      || document.title !== '新建项目' || (samePage && samePage !== url.href)) stop('目标已离开智擎版新建表单。');
  const accountPattern = new RegExp('(?:^|\\s)(?:账户|账号)?ID\\s*[:：]\\s*' + account + '(?![0-9])', 'i');
  if (!document.body.innerText.split('\n').slice(0, 60).some(line => accountPattern.test(line))) stop('页面账户不符。');
  const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
  const unique = (els, description) => {
    const list = [...els].filter(visible);
    if (list.length !== 1) stop(description + '匹配数量为 ' + list.length);
    return list[0];
  };
  const materialId = e => {
    const found = [...e.innerText.matchAll(/(?:^|\n)\s*ID\s*[:：]\s*([0-9]+)\s*(?=\n|$)/g)];
    if (found.length !== 1) stop('素材卡片未回显唯一完整 ID。');
    return found[0][1];
  };
  const existingIds = () => [...document.querySelectorAll('[data-e2e="Video__createMaterialSelected"]')]
    .filter(visible).map(materialId);
  if (op === 'form') return { ids: existingIds(), pageUrl: url.href };
  const modals = [...document.querySelectorAll('.ovui-modal')].filter(visible);
  const cropWarning = '裁剪确认后封面将作为对应视频的通用封面，在当前账户内生效';
  if (op === 'after-library') {
    if (!modals.length) return { modal: false };
    const modal = unique(modals, '新增的素材弹窗');
    if (!modal.closest('[data-e2e="coverCrop__createMaterialCrop"]') || !modal.innerText.includes(cropWarning)) {
      return { modal: true, reason: modal.innerText.slice(0,300) };
    }
    const cancel = unique(modal.querySelectorAll('[data-e2e="coverCrop__createMaterialCrop_close"] button'), '账户级裁剪的取消');
    if (cancel.innerText.trim() !== '取消' || cancel.disabled) stop('裁剪取消按钮不明确。');
    cancel.click();
    return { modal: true, reason: cropWarning, cancelledAccountCoverChange: true };
  }
  if (modals.length) stop('素材库上方还有弹窗，请复查。');
  const root = unique(document.querySelectorAll('.std-video-lib-drawer[data-e2e="createad_videoLib"] .ovui-drawer'), '视频选择抽屉');
  const footer = unique(root.querySelectorAll('[data-e2e="createad_videoLib_footer"]'), '视频选择底栏');
  const paginator = unique(root.querySelectorAll('[data-e2e="createad_myVideo__createMaterialList_pagination_group"]'), '我的视频分页');
  const active = Number(paginator.querySelector('.ovui-page-turner__item--active')?.innerText?.trim());
  if (!Number.isInteger(active) || active < 1 || (pageNumber != null && pageNumber !== active)) stop('列表页码不匹配。');
  const counter = /已选择\s*(\d+)\s*\/\s*(\d+)/.exec(footer.innerText);
  if (!counter) stop('无法核对已选计数。');
  const count = Number(counter[1]), maximum = Number(counter[2]);
  if (countBefore != null && countBefore !== count) stop('素材勾选数已改变。');
  const controls = [...root.querySelectorAll('.oc-create-material-card-wrapper[data-e2e="createad_myVideo__createMaterialList"]')].filter(visible);
  const rows = controls.map(c => {
    const content = c.querySelector(':scope > .oc-create-material-card-content');
    if (!content) stop('素材卡片结构已改变。');
    return {
      id: materialId(c), selected: content.classList.contains('oc-create-material-card-selected'),
      disabled: /disabled|forbidden/.test(c.className + ' ' + content.className) || content.getAttribute('aria-disabled') === 'true'
        || !!c.querySelector('[class*="card-disabled"]') || getComputedStyle(content).pointerEvents === 'none',
      content,
    };
  });
  if (new Set(rows.map(r => r.id)).size !== rows.length) stop('本页有重复素材 ID。');
  const next = paginator.querySelector('.ovui-page-turner__next-icon')?.closest('li');
  const canNext = !!next && !next.classList.contains('ovui-page-turner__item--disabled');
  if (op === 'list') {
    const total = Number(/共\s*(\d+)\s*条记录/.exec(paginator.innerText)?.[1]);
    if (!Number.isInteger(total)) stop('未读到素材库记录数。');
    return { active, count, maximum, canNext, total, rows: rows.map(({content,...r}) => r), pageUrl: url.href };
  }
  if (op === 'select') {
    const row = rows.find(item => item.id === id);
    if (!row) stop('当前页未找到指定 ID。');
    if (row.selected || row.disabled) return { selected: row.selected, disabled: row.disabled };
    if (count >= maximum) return { reason: '已达素材上限' };
    const e = row.content;
    if (!e.classList.contains('oc-create-material-card-select')) return { reason: '未显示勾选控件' };
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rect = e.getBoundingClientRect();
    // Select in the image area and avoid the central preview control and bottom badges.
    const points = [[.8,.3],[.2,.3],[.75,.65],[.25,.65]];
    for (const [x,y] of points) {
      const hit = document.elementFromPoint(rect.x + rect.width*x, rect.y + rect.height*y);
      if (!hit || !e.contains(hit) || !(hit instanceof HTMLElement)
          || hit.closest('button,a,input,label,video,iconpark-icon,[role=button],.oc-create-material-card-audit,.oc-video-player-wrapper')) continue;
      hit.click();
      return { attempted: true };
    }
    return { reason: '可选区域被遮挡' };
  }
  if (op === 'first' || op === 'next') {
    const dest = op === 'first'
      ? [...paginator.querySelectorAll('li.ovui-page-turner__item')].find(e => e.innerText.trim() === '1')
      : canNext && next;
    if (!dest || !visible(dest)) stop('素材库翻页按钮不可用。');
    dest.click();
    return;
  }
  if (op === 'accept-library') {
    const current = existingIds(), initial = new Set(expectedFormIds);
    if (current.length !== initial.size || new Set(current).size !== initial.size || current.some(x => !initial.has(x))) {
      stop('草稿视频在盘点期间发生变化，请重新核对。');
    }
    const button = unique(footer.querySelectorAll('[data-e2e="createad_videoLib__createMaterialSubmitBar_submit"] button'), '素材库局部确定');
    if (button.innerText.trim() !== '确定' || button.disabled || button.closest('[aria-disabled=true]')) stop('局部确定不可用。');
    button.click();
    return;
  }
  stop('未知素材库操作。');
}

export function templateIds(file) {
  const tpl = JSON.parse(readFileSync(file, 'utf8'));
  const layers = tpl.layers?.filter(x => x.key === 'combined' && x.source?.version === 'zhiqing' && x.source.level === 'combined');
  if (tpl.schema !== 'oceanengine-ad-template/v1' || layers?.length !== 1 || layers[0].coverage?.videos !== 'complete'
      || !Array.isArray(layers[0].videos)) throw Error('需要已读全视频的智擎版 combined 模板。');
  const ids = layers[0].videos.map(v => v.id);
  return checkedIds(ids);
}

function checkedIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 800 || !ids.every(x => typeof x === 'string' && /^\d{1,24}$/.test(x))
      || new Set(ids).size !== ids.length) throw Error('需要 1 至 800 条唯一的完整视频 ID。');
  return ids;
}

export async function selectInSpace(api, req) {
  const receipt = { state: '未写入表单', requested: req.ids, alreadySelected: [], stageSelected: [], disabled: [],
    notSelectable: [], missingFromLibrary: [], unrelatedChecked: [], pages: 0, scanned: 0,
    libraryConfirmClicked: false, libraryAccepted: false };
  try {
    checkedIds(req.ids);
    if (!Number.isSafeInteger(req.maxPages) || req.maxPages < 1 || req.maxPages > 1000) throw Error('分页上限须为 1 至 1000。');
    if (!(await api.listTaskSpaces()).some(s => s.id === req.space && s.ownership === 'agent')) throw Error('空间未受控。');
    const t = await api.taskSpace(req.space);
    if (!(await t.pages()).some(p => p.label === req.page)) throw Error('标签页未受控。');
    const p = t.page(req.page);
    let samePage;
    const ui = (op, extra={}) => p.evaluate(libraryUI, { account: req.account, samePage, op, ...extra });
    const form = await ui('form');
    samePage = form.pageUrl;
    receipt.beforeFormIds = form.ids;
    const baseline = new Set(form.ids), wanted = new Set(req.ids), seen = new Set(), checked = new Set();
    async function readFormSelection() {
      const {ids} = await ui('form');
      const actual = new Set(ids);
      receipt.formIds = ids;
      receipt.missingFromForm = req.ids.filter(id => !actual.has(id));
      receipt.extraInForm = ids.filter(id => !wanted.has(id));
      receipt.sameSet = actual.size === ids.length && !receipt.missingFromForm.length && !receipt.extraInForm.length;
      return actual;
    }
    receipt.extraInForm = form.ids.filter(id => !wanted.has(id));
    const stage = req.apply && !receipt.extraInForm.length;
    let info = await ui('list');
    const waitPage = async number => {
      const oldFirst = info.rows[0]?.id;
      await p.waitForFunction(({ number, oldFirst }) => {
        const root = document.querySelector('.std-video-lib-drawer .ovui-drawer');
        const nav = root?.querySelector('[data-e2e="createad_myVideo__createMaterialList_pagination_group"]');
        const card = root?.querySelector('.oc-create-material-card-wrapper[data-e2e=createad_myVideo__createMaterialList]');
        return nav?.querySelector('.ovui-page-turner__item--active')?.innerText.trim() === String(number)
          && !!card && !card.innerText.split('\n').some(x => x.trim() === 'ID: '+oldFirst);
      }, { number, oldFirst }, { timeout: 10000 });
    };
    if (info.active !== 1) {
      await ui('first', { pageNumber: info.active }); await waitPage(1); info = await ui('list', {pageNumber:1});
    }
    const initialCount = info.count;
    receipt.initialDrawerCount = initialCount;
    const total = info.total;
    for (;;) {
      receipt.pages++;
      if (receipt.pages > req.maxPages) throw Error('已达分页读取上限；保留抽屉，尚未接受选择。');
      if (info.total !== total || info.rows.some(r => seen.has(r.id))) throw Error('分页的数据重叠或记录数变化，请重新盘点。');
      let count = info.count;
      for (const row of info.rows) {
        seen.add(row.id);
        if (row.selected) {
          checked.add(row.id);
          if (wanted.has(row.id)) receipt.alreadySelected.push(row.id);
          else if (!baseline.has(row.id)) receipt.unrelatedChecked.push(row.id);
        } else if (wanted.has(row.id) && row.disabled) {
          receipt.disabled.push(row.id);
        } else if (wanted.has(row.id) && !baseline.has(row.id) && stage) {
          const action = await ui('select', { id: row.id, pageNumber: info.active, countBefore: count });
          if (action.reason || action.disabled) { receipt.notSelectable.push({id:row.id, reason:action.reason || '已禁用'}); continue; }
          const verify = await ui('list', {pageNumber:info.active});
          const isChecked = verify.rows.find(x => x.id === row.id)?.selected;
          if (verify.count === count && !isChecked) { receipt.notSelectable.push({id:row.id,reason:'页面未接受勾选'}); continue; }
          if (!isChecked || verify.count !== count+1) throw Error('素材勾选与计数的回读不一致：' + row.id);
          count = verify.count; checked.add(row.id); receipt.stageSelected.push(row.id);
        }
      }
      receipt.scanned = seen.size;
      if (!info.canNext) break;
      const next = info.active + 1;
      await ui('next', {pageNumber:info.active, countBefore:count}); await waitPage(next);
      info = await ui('list', {pageNumber:next});
    }
    receipt.missingFromLibrary = req.ids.filter(id => !seen.has(id) && !baseline.has(id));
    receipt.matchedInLibrary = req.ids.filter(id => seen.has(id));
    receipt.checkedInDrawer = [...checked];
    if (seen.size !== total) throw Error('翻页后的唯一 ID 数与素材库总数不符。');
    if (!req.apply) { receipt.state='已盘点'; return receipt; }
    receipt.missingFromSelection = req.ids.filter(id => !baseline.has(id) && !checked.has(id));
    if (receipt.extraInForm.length || receipt.unrelatedChecked.length || receipt.missingFromLibrary.length
        || receipt.disabled.length || receipt.notSelectable.length || receipt.missingFromSelection.length) {
      await readFormSelection();
      receipt.blocked = { kind:'video-set-mismatch', reason:'库内缺项、无法勾选或存在额外素材。' };
      receipt.state = '已保留当前勾选，素材组合与目标不符，未点击素材库确定';
      return receipt;
    }
    const end = await ui('list');
    const addedCount = [...checked].filter(id => !baseline.has(id)).length;
    if (end.count !== initialCount + receipt.stageSelected.length || addedCount + baseline.size !== end.count) {
      throw Error('发现无法归属到原表单或指定模板的素材勾选，未接受抽屉。');
    }
    if (addedCount) {
      await ui('accept-library', { pageNumber:end.active, countBefore:end.count, expectedFormIds:form.ids });
      receipt.libraryConfirmClicked = true;
      await p.waitForFunction(() => {
        const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
        return [...document.querySelectorAll('.ovui-modal')].some(visible)
          || ![...document.querySelectorAll('.std-video-lib-drawer .ovui-drawer')].some(visible);
      }, undefined, {timeout:9000});
      const followup = await ui('after-library');
      if (followup.modal) {
        receipt.blocked = followup;
        await readFormSelection();
        receipt.sameSet = false;
        receipt.state = followup.cancelledAccountCoverChange ? '已取消账户级封面裁剪，素材尚待加入草稿' : '出现额外确认，已停止';
        return receipt;
      }
      receipt.libraryAccepted = true;
    }
    const actual = await readFormSelection();
    const expected = new Set([...baseline,...checked]);
    if (actual.size !== receipt.formIds.length || actual.size !== expected.size || [...expected].some(id => !actual.has(id))) {
      throw Error('素材库选择与新建表单的完整 ID 回读不符。');
    }
    if (!receipt.sameSet) throw Error('草稿视频 ID 集合与模板不符。');
    receipt.state = '草稿已包含全部模板视频';
  } catch (error) {
    receipt.error = String(error.message || error);
    receipt.state = receipt.libraryConfirmClicked ? '局部确定已点击，表单结果待核实' : '流程中止，请复查素材抽屉';
  }
  return receipt;
}

function main() {
  const { values } = parseArgs({options: {
    ...egoPageOptions, template: {type:'string'},
    out: {type:'string'}, 'max-pages': {type:'string'}, apply: {type:'boolean'}, help: {type:'boolean'},
  }});
  const help = 'node select-videos.mjs --space-id N --page pN --account ID --template 模板.json --out 新回执.json [--apply] [--max-pages 100]';
  if (values.help) return console.log(help);
  const space = Number(values['space-id']);
  const maxPages = Number(values['max-pages'] ?? 100);
  if (!Number.isSafeInteger(space) || space < 1 || !/^p[1-9]\d*$/.test(values.page || '') || !/^\d{1,24}$/.test(values.account || '')
      || !Number.isSafeInteger(maxPages) || maxPages < 1 || !values.template || !values.out) throw Error(help);
  const out = resolve(values.out);
  if (existsSync(out)) throw Error('回执文件已存在，请指定新路径。');
  const req = {space, page:values.page, account:values.account, ids:templateIds(values.template), apply:!!values.apply, maxPages};
  const script = egoModuleScript(import.meta.url, 'selectInSpace', req)
    + 'const fs=await import("node:fs/promises");await fs.writeFile(' + JSON.stringify(out)
    + ',JSON.stringify(result,null,2),{flag:"wx",mode:0o600});'
    + 'console.log(JSON.stringify({state:result.state,pages:result.pages,scanned:result.scanned,matched:result.matchedInLibrary?.length,'
    + 'formCount:result.formIds?.length,missing:result.missingFromForm?.length,error:result.error}));'
    + 'if(result.error||result.blocked||result.sameSet===false)throw Error(result.error||result.state);';
  runEgoScript(script, {timeout:300_000, maxBuffer:2*1024*1024});
}
runEgoMain(import.meta, main);
