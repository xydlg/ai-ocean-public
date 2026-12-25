import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureFunnelColumns, formatFunnel, readFunnelRow } from '../scripts/funnel-columns.mjs';

const people = ['直播间曝光人数', '进入直播间人数', '商品曝光人数', '商品点击人数', '付款成交人数'];
const rates = ['进房率', '商品曝光率', '商品点击率', '点击支付率'];
const targets = [...people, ...rates];
const accountId = '9000000000000001';

function option(name, checked = false, disabled = false, section = '直播间数据') {
  return { id: ['互动指标', section, name].join('/'), name, checked, disabled };
}

// 模拟菜单草稿与应用后的表头分别更新。只有「确定」会提交已勾选的列。
function fixture({ version, headers, options = [], subMenu = false, onToggle, onApply }) {
  const context = { version, accountId };
  const identity = version === 'smart' ? '项目名称' : '单元名称';
  let heads = [identity, ...headers];
  let stage = 'closed';
  let draft;
  let pendingHeads;
  const clicks = [];
  const page = {
    async evaluate(fn, scope) {
      if (fn.name === 'readPage') {
        assert.equal(scope.accountId, accountId);
        assert.equal(scope.identity, identity);
        assert.equal(scope.path, version === 'smart' ? '/ad/web/std/manage' : '/promotion/promote-manage/ad');
        return [...heads];
      }
      assert.equal(fn.name, 'pickerState');
      return stage === 'picker' ? { stage, choices: structuredClone(draft) } : { stage };
    },
    async click(selector) {
      if (stage === 'closed') {
        assert.match(selector, version === 'smart' ? /custom_column_columnBtn/u : /morefilter__promotionMoreFilter/u);
        clicks.push('工具栏');
        draft = structuredClone(options);
        stage = subMenu ? 'menu' : 'picker';
      } else if (stage === 'menu') {
        assert.equal(selector, 'loc=role:button[name="自定义列"]');
        clicks.push('自定义列');
        stage = 'picker';
      } else {
        assert.match(selector, /oc-custom-column-modal-body/u);
        const name = /normalize-space\(\.\)='([^']+)'\]$/u.exec(selector)?.[1];
        assert.ok(name, selector);
        clicks.push(name);
        if (name === '确定') {
          const selected = draft.filter(item => item.checked).map(item => item.name);
          pendingHeads = onApply ? onApply(selected) : [identity, ...selected];
          stage = 'closed';
        } else if (name === '取消') {
          stage = 'closed';
        } else {
          assert.match(selector, /metric-item-checkbox.*label/u);
          const matches = draft.filter(item => item.name === name);
          assert.equal(matches.length, 1);
          assert.equal(matches[0].disabled, false);
          matches[0].checked = !matches[0].checked;
          onToggle?.(draft);
        }
      }
    },
    async waitForFunction() { assert.equal(stage, 'closed'); },
    async waitForTimeout() {
      if (pendingHeads) { heads = pendingHeads; pendingHeads = undefined; }
    },
  };
  return { read: () => ensureFunnelColumns(page, context), clicks };
}

test('两版已显示九项时跳过列设置', async () => {
  for (const version of ['legacy', 'smart']) {
    const list = fixture({ version, headers: [...targets].reverse() });
    const result = await list.read();
    assert.deepEqual(list.clicks, []);
    assert.deepEqual(result, { available: targets, missing: [], added: [], derivable: [] });
  }
});

test('只含次数、组件和订单近似项、或目标控件禁用时退出菜单，不提交', async () => {
  const similar = ['展示数', '直播间观看数', '商品购买', '组件点击率', '引流电商净成交订单数'];
  for (const [version, subMenu] of [['legacy', true], ['smart', false]]) {
    const list = fixture({ version, subMenu, headers: similar,
      options: [...similar.map(name => option(name, true)), option(people[0], false, true)] });
    const result = await list.read();
    assert.deepEqual(list.clicks, subMenu ? ['工具栏', '自定义列', '取消'] : ['工具栏', '取消']);
    assert.deepEqual(result, { available: [], added: [], missing: targets, derivable: [] });
    assert.ok(Object.values(readFunnelRow(similar, similar.map(() => '17'))).every(value => value === null));
  }
});

test('直接与二级菜单均仅补缺列，保留原选项，等待刷新后区分已补、可推算和缺失', async () => {
  for (const [version, subMenu] of [['legacy', false], ['smart', true]]) {
    const other = '项目预算';
    let submitted;
    const list = fixture({ version, subMenu, headers: [other, people[0]],
      options: [option(other, true), option(people[0], true), option('直播间进房人数'), option(rates[3]), option('组件点击率')],
      onApply(selected) {
        submitted = selected;
        return [version === 'smart' ? '项目名称' : '单元名称', ...selected].reverse();
      } });
    const result = await list.read();
    assert.deepEqual(list.clicks, ['工具栏', ...(subMenu ? ['自定义列'] : []), '直播间进房人数', rates[3], '确定']);
    assert.deepEqual(submitted, [other, people[0], '直播间进房人数', rates[3]]);
    assert.deepEqual(result.available, [people[0], people[1], rates[3]]);
    assert.deepEqual(result.added, [people[1], rates[3]]);
    assert.deepEqual(result.derivable, [rates[0]]);
    assert.deepEqual(result.missing, [...people.slice(2), ...rates.slice(0,3)]);
  }
});

test('平台取消了原勾选或同一指标出现两个候选时撤销草稿', async () => {
  const state = { version: 'smart', headers: ['展示数'], options: [option('展示数', true), option(people[0])] };
  const lost = fixture({ ...state, onToggle: choices => { choices[0].checked = false; } });
  await assert.rejects(lost.read(), /原选项/u);
  assert.deepEqual(lost.clicks, ['工具栏', people[0], '取消']);
  const ambiguous = fixture({ ...state, options: [...state.options, option('进入直播间人数'), option('进房人数')] });
  await assert.rejects(ambiguous.read(), /多个同名候选/u);
  assert.deepEqual(ambiguous.clicks, ['工具栏', people[0], '取消']);
});

test('提交后的新增列或任一原列未回显时报告失败，不重复提交', async () => {
  for (const after of [['项目名称','展示数'], ['项目名称', people[0]]]) {
    const list = fixture({ version: 'smart', headers: ['展示数'],
      options: [option('展示数', true), option(people[0])], onApply: () => after });
    await assert.rejects(list.read(), /尚未从广告表头核实/u);
    assert.deepEqual(list.clicks, ['工具栏', people[0], '确定']);
  }
});

test('分母为零、缺测和实测零分别处理，百分数保留直接读值', () => {
  const headers = [...people, rates[0], rates[1]];
  const row = readFunnelRow(headers, [['1,000'], '80', '40', '0', '--', ['7.8', '％'], '—']);
  assert.deepEqual(Object.values(row), [1000, 80, 40, 0, null, 0.078, null, 0, null]);
  assert.match(formatFunnel(row), /进房率 7\.80%/u);
  assert.match(formatFunnel(row), /商品点击率 0\.00%/u);
  assert.doesNotMatch(formatFunnel(row), /商品曝光率|点击支付率|付款成交人数/u);
  assert.deepEqual(Object.values(readFunnelRow(people, ['0', '0', '-', '', '0'])), [0, 0, null, null, 0, null, null, null, null]);
  assert.deepEqual(Object.values(readFunnelRow(people, ['1,000', '200', '100', '20', '2'])).slice(5), [0.2, 0.5, 0.2, 0.1]);
  assert.throws(() => readFunnelRow(['进房人数', '进入直播间人数'], ['2','3']), /匹配到多列/u);
});
