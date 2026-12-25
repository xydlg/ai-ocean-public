import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {libraryUI, selectInSpace} from '../scripts/select-videos.mjs';

const ids = ['101', '202'];

// Model the drawer and the outer draft separately. A checkbox never changes the draft.
async function run({inForm = [], inDrawer = [], cards = ids, disabled = [], blocked = [], followup = {modal:false}} = {}) {
  const actions = [];
  let form = [...inForm];
  const checked = new Set([...form, ...inDrawer]);
  const page = {
    label: 'p1', waitForFunction: async () => true,
    async evaluate(fn, {op, id, countBefore, expectedFormIds}) {
      assert.equal(fn, libraryUI);
      actions.push(op);
      switch (op) {
        case 'form': return {ids: [...form], pageUrl: 'draft'};
        case 'list': return {
          active: 1, count: checked.size, canNext: false, total: cards.length,
          rows: cards.map(id => ({id, selected: checked.has(id), disabled: disabled.includes(id)})),
        };
        case 'select':
          assert.equal(countBefore, checked.size);
          if (blocked.includes(id)) return {reason:'可选区域被遮挡'};
          checked.add(id);
          return {attempted:true};
        case 'accept-library':
          assert.deepEqual(expectedFormIds, form);
          form = [...checked];
          return;
        case 'after-library': return followup;
        default: throw Error('未授权的模拟动作 ' + op);
      }
    },
  };
  const api = {listTaskSpaces: async () => [{id:7,ownership:'agent'}],
    taskSpace: async () => ({pages: async () => [page],page: () => page})};
  const receipt = await selectInSpace(api, {space:7,page:'p1',account:'42',ids,apply:true,maxPages:5});
  return {confirmations:actions.filter(op => op === 'accept-library').length, actions, form, receipt};
}

for (const [name, input, field, expected] of [
  ['素材库缺少一条', {cards:['101']}, 'missingFromLibrary', ['202']],
  ['存在禁用的素材', {disabled:['202']}, 'disabled', ['202']],
  ['素材无法勾选', {blocked:['202']}, 'notSelectable', [{id:'202',reason:'可选区域被遮挡'}]],
  ['原草稿含模板外视频', {inForm:['303'],cards:[...ids,'303']}, 'extraInForm', ['303']],
  ['抽屉已勾选其他视频', {inDrawer:['303'],cards:[...ids,'303']}, 'unrelatedChecked', ['303']],
]) {
  test(name + '时保留抽屉，局部确认次数为零', async () => {
    const {confirmations, actions, form, receipt} = await run(input);
    assert.equal(confirmations, 0);
    assert.equal(receipt.libraryConfirmClicked, false);
    assert.equal(receipt.blocked.kind, 'video-set-mismatch');
    assert.deepEqual(receipt[field], expected);
    assert.deepEqual(form, input.inForm || []);
    assert.deepEqual(receipt.formIds, form);
    if (input.inForm?.length) assert.ok(!actions.includes('select'));
  });
}

test('精确匹配全部 ID 后仅局部确认一次，并按草稿 ID 回读', async () => {
  const {confirmations,receipt} = await run();
  assert.equal(confirmations, 1);
  assert.equal(receipt.sameSet, true);
  assert.deepEqual(receipt.formIds, ids);
});

test('素材库确认后出现额外弹窗，即使表单已显示全部 ID 也保留阻塞回执', async () => {
  const followup = {modal:true, reason:'额外确认'};
  const {receipt} = await run({followup});
  assert.deepEqual(receipt.blocked, followup);
  assert.equal(receipt.libraryAccepted, false);
  assert.equal(receipt.sameSet, false);
  assert.deepEqual(receipt.formIds, ids);
  assert.deepEqual(receipt.missingFromForm, []);
  assert.deepEqual(receipt.extraInForm, []);
});

test('混入编辑和选择上下文参数的 URL 在读取/点击页面元素前拒绝', () => {
  for (const param of ['project_id','promotion_id','ad_id','is_select','is_update','is_edit','edit']) {
    const url = 'https://ad.oceanengine.com/ad/web/std/ad/create?aadvid=42&' + param + '=0';
    assert.throws(() => vm.runInNewContext('(' + libraryUI.toString() + ')(req)', {
      req:{account:'42',op:'accept-library'}, URL,location:{href:url},
    }), /目标已离开智擎版新建表单/);
  }
});

test('程序化入口拒绝重复 ID 或非字符串 ID，连浏览器读取也不开始',async()=>{
  for (const targets of [['101','101'],['101',202],[],['123x']]) {
    let reads=0;
    const api={async listTaskSpaces(){reads++;return [];}};
    const result=await selectInSpace(api,{space:7,page:'p1',account:'42',ids:targets,apply:true,maxPages:5});
    assert.equal(reads,0);
    assert.match(result.error,/ID/);
    assert.equal(result.libraryConfirmClicked,false);
  }
});
