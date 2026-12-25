import assert from 'node:assert/strict';
import test from 'node:test';
import { readLegacyRound } from '../scripts/read-legacy.mjs';
import { filteredUnitUrl } from '../scripts/legacy-list.mjs';

test('ego 的 Chromium 新标签实际地址会进入所选户的旧版筛选查询', async () => {
  const accountId = '9000000000000001';
  const navigations = [];
  const intercepted = new Error('测试在导航前拦截请求');
  const page = {
    url: async () => 'chrome://new-tab-page/',
    goto: async href => { navigations.push(href); throw intercepted; },
  };
  await assert.rejects(readLegacyRound(page, {accountId, timeZone:'Asia/Taipei'}), intercepted);
  assert.deepEqual(navigations, [filteredUnitUrl(accountId)]);
});

test('其他户、编辑页和智擎页在任何导航或点击前终止', async () => {
  const base = 'https://ad.oceanengine.com';
  const accountId = '9000000000000001';
  const context = { accountId, timeZone: 'Asia/Taipei' };
  for (const href of [
    base + '/promotion/promote-manage/ad?aadvid=9000000000000002',
    base + '/promotion/promote-manage/ad?aadvid=' + accountId + '&aadvid=' + accountId,
    base + '/ad/web/std/ad/update/7700000000000000001?aadvid=' + accountId,
    base + '/ad/web/std/manage?aadvid=' + accountId,
  ]) {
    const page = { url: async () => href };
    await assert.rejects(readLegacyRound(page, context), /所选户的旧版项目页、单元页/u);
  }
});

function roundPage({materialPayments = false, materialFailure} = {}) {
  const accountId = '9000000000000001';
  const regular = '9000000000000002', mismatch = '9000000000000003';
  const secondPending = '9000000000000004', last = '9000000000000005';
  const multiple = ['twoDeferred','onlyFirstEligible'].includes(materialFailure);
  const ids = materialFailure === 'twoDeferred' ? [mismatch,secondPending,regular] :
    materialFailure === 'onlyFirstEligible' ? [mismatch,regular,secondPending,last] : materialFailure ? [mismatch,regular] : [regular];
  const timeZone = 'Asia/Taipei';
  const day = new Intl.DateTimeFormat('sv-SE', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date());
  const url = filteredUnitUrl(accountId);
  const listing = {url, account:accountId, dates:[day,day], statuses:['不限','不限'], filter:true, updated:'06-26 16:48更新',
    page:1, pageSize:10, footerCount:ids.length,
    heads:['单元名称','项目ID','单元状态','项目预算','单元预算','项目出价','单元出价','消耗(元)','展示数','点击数'],
    summary:materialFailure ? ['总计 '+ids.length+' 项','','','','','','',((1732+24*(ids.length-1))/100).toFixed(2),
      String(4+3*(ids.length-1)),String(ids.length)] : ['总计 1 项','','','','','','','0.24','3','1'],
    rows:ids.map(id => ({cells:[`测试单元\nID: ${id}`,'4001','投放中','—','—','—','—',
      ...(id === mismatch ? ['17.32','4','1'] : ['0.24','3','1'])], enabled:true}))};
  const headers = ['素材名称和ID','素材状态','消耗(元)','展示数','点击数','付费次数'];
  let selected, drawer = false, pending = false;
  const currentUrl = () => {
    if (pending) return url+'#?drawer_type=ad&drawer_tab=detail&drawer_target_id='+selected;
    if (materialFailure === 'reloadToUnknownHash' && refreshedDetails.length) return url+'#unknown';
    return url;
  };
  const opened = [], refreshedDetails=[];
  const reloadsToList = ['reloadToList', 'retryStaysPending', 'retryStaysOnList', 'reloadToWrongAccount', 'reloadToUnknownHash'].includes(materialFailure);
  let listCheckedAfterReload = false, awaitingHeader = false;
  const page = {
    url: async () => currentUrl(),
    goto: async destination => { assert.equal(destination,url); assert.ok(pending); pending=false; },
    reload: async () => {
      assert.equal(drawer,false);
      if (pending) {
        refreshedDetails.push(currentUrl());
        if (reloadsToList || multiple) {
          pending=false;
          awaitingHeader=materialFailure==='reloadToList';
        }
        if (materialFailure==='reloadDetail') { pending=false; drawer=true; }
      }
    },
    async evaluate(fn, request) {
      if (fn.name === 'readListDom') {
        if (!request.scopeOnly) {
          assert.equal(request.includePayments, false);
          if (materialFailure === 'wrongAccountAtPageEnd' && opened.includes(regular)) return {...listing,account:'9000000000000011'};
        }
        if (reloadsToList && refreshedDetails.length && !drawer && !pending && request.scopeOnly) {
          listCheckedAfterReload = true;
          if (materialFailure === 'reloadToWrongAccount') return {...listing, account:'9000000000000011'};
        }
        return {...listing, drawer, url:currentUrl()};
      }
      if (fn.name === 'centerNameEntry') {
        selected = ids.find(id => request.includes('ID:' + id));
        return Boolean(selected);
      }
      assert.equal(fn.name, 'inspectMaterial');
      assert.equal(request.includeMaterialPayments, materialPayments);
      assert.equal(request.unitId, selected);
      if (awaitingHeader) {
        awaitingHeader=false;
        assert.equal(request.requireHeader,true);
        return {state:'loading',reason:'等待单元抽屉切换'};
      }
      if (pending) return {state:'loading',reason:'等待单元抽屉切换'};
      if (!drawer) return {state:'list'};
      if (!request.table) return {state:'drawer', canClose:true};
      if ((selected === mismatch && materialFailure === 'missingRows') || (selected === regular && materialFailure === 'noLaterDetails') ||
          (selected === last && materialFailure === 'onlyFirstEligible')) {
        return {state:'loading', pendingRows:true, reason:'等待明确空表或真实素材行'};
      }
      if (selected === mismatch && (materialFailure==='reloadDetail' || reloadsToList)) assert.equal(request.requireHeader,true);
      if (selected === mismatch) return {state:'table', headers, count:1, summary:['总计 1 条','',(materialFailure==='reloadDetail' || reloadsToList || multiple)?'17.32':'17.31','4','1','0'], pageNumber:1, hasNext:false,
        records:[{cells:['未对齐素材\nID: 5003','投放中','17.32','4','1','0'],enabled:true}]};
      return {state:'table', headers, count:2, summary:['总计 2 条','','0.24','3','1','3'], pageNumber:1, hasNext:false,
        records:[{cells:['视频一\nID: 5001','投放中','0.20','2','1','3'],enabled:true},
          {cells:['视频二\nID: 5002','已暂停','0.04','1','0','0'],enabled:false}]};
    },
    async click(selector) {
      if (drawer) assert.equal(selector, '.oc-drawer-close');
      else {
        assert.ok(selector.includes('ID:' + selected));
        if (reloadsToList && selected === mismatch && opened.includes(selected)) assert.equal(listCheckedAfterReload,true);
        const deferFirstOpen = multiple && [mismatch,secondPending].includes(selected) && !opened.includes(selected);
        opened.push(selected);
        if (deferFirstOpen) { pending=true; return; }
        if (selected === mismatch && materialFailure === 'retryStaysOnList' && refreshedDetails.length) return;
        if (reloadsToList && selected === mismatch && (!refreshedDetails.length || materialFailure === 'retryStaysPending')) {
          pending=true; return;
        }
        if (['unopened','reloadDetail','noLaterDetails','wrongAccountAtPageEnd'].includes(materialFailure) && selected===mismatch) { pending=true; return; }
      }
      drawer = !drawer;
    },
  };
  return {page, opened, refreshedDetails, regular, mismatch, secondPending, last, args:{accountId, timeZone, fullData:true, positiveSpendOnly:true, includeFunnel:false, includePayments:false}};
}

test('单元列表按基础指标采集，可单独开启素材付费并完整回传素材', async () => {
  for (const options of [{}, {includeMaterialPayments:true}]) {
    const materialPayments = options.includeMaterialPayments ?? false;
    const f = roundPage({materialPayments});
    const result = await readLegacyRound(f.page, {...f.args, ...options});
    const [unit] = result.units;
    assert.equal(Object.hasOwn(result.summary, 'paid'), false);
    assert.equal(Object.hasOwn(unit, 'paid'), false);
    assert.deepEqual(unit.material.rows.map(row => row.id), ['5001','5002']);
    assert.deepEqual(unit.material.allRows.map(row => row.paid), materialPayments ? [3,0] : [undefined,undefined]);
    assert.equal(Object.hasOwn(unit.material.summary, 'paid'), materialPayments);
  }
});

test('全量入选模式隔离已安全返回列表的一分素材差额，继续采集后续单元', async t => {
  let time = 0;
  t.mock.method(Date, 'now', () => time += 500);
  const f = roundPage({materialPayments:true, materialFailure:'mismatch'});
  const result = await readLegacyRound(f.page, {...f.args, includeMaterialPayments:true});
  assert.deepEqual(f.opened, [f.mismatch,f.mismatch,f.regular]);
  assert.deepEqual(result.units.map(unit => [unit.id,unit.spend]), [[f.mismatch,17.32],[f.regular,0.24]]);
  const [unverified, regular] = result.units.map(unit => unit.material);
  const {readAt, readMs, ...evidence} = unverified;
  assert.ok(Number.isFinite(Date.parse(readAt)) && Number.isFinite(readMs));
  assert.deepEqual(evidence, {kind:'unverified', totalCount:null, rows:[],
    issue:'旧版单元素材：素材消耗(元)合计与首页汇总不一致：明细 17.32，汇总 17.31，重读一次后仍未对齐'});
  assert.deepEqual(regular.allRows.map(row => [row.id,row.paid]), [['5001',3],['5002',0]]);

  const old = roundPage({materialFailure:'mismatch'});
  await assert.rejects(readLegacyRound(old.page, {...old.args,allowApproximateMaterials:true}), /明细 17\.32，汇总 17\.31，重读一次后仍未对齐/u);
  assert.deepEqual(old.opened, [old.mismatch,old.mismatch]);
});

test('1.01 显式允许参考素材后完整保留一分差额明细，其他单元仍是实测读数', async t => {
  let time = 0;
  t.mock.method(Date, 'now', () => time += 500);
  const f = roundPage({materialPayments:true, materialFailure:'mismatch'});
  const result = await readLegacyRound(f.page, {...f.args, includeMaterialPayments:true, allowApproximateMaterials:true});
  const [reference, regular] = result.units;
  assert.deepEqual(f.opened, [f.mismatch,f.mismatch,f.regular]);
  assert.equal(reference.spend,17.32);
  assert.equal(reference.material.kind,'table');
  assert.equal(reference.material.totalCount,1);
  assert.equal(reference.material.accuracy,'approximate');
  assert.equal(reference.material.summary.spend,17.31);
  assert.deepEqual(reference.material.allRows.map(row => [row.id,row.spend,row.paid]), [['5003',17.32,0]]);
  assert.match(reference.material.issue, /明细 17\.32，汇总 17\.31，重读一次后仍未对齐/u);
  assert.equal(Object.hasOwn(regular.material,'accuracy'),false);
  assert.equal(regular.material.allRows.length,2);
});

test('即使允许参考素材，已绑定素材表补读仍无明细也只保留未核实回执', async t => {
  let time = 0;
  t.mock.method(Date, 'now', () => time += 5000);
  const f = roundPage({materialPayments:true, materialFailure:'missingRows'});
  const result = await readLegacyRound(f.page, {...f.args, includeMaterialPayments:true, allowApproximateMaterials:true});
  assert.deepEqual(f.opened, [f.mismatch,f.mismatch,f.regular]);
  const [unverified, regular] = result.units;
  assert.equal(unverified.spend, 17.32);
  const {readAt, readMs, ...evidence} = unverified.material;
  assert.ok(Number.isFinite(Date.parse(readAt)) && Number.isFinite(readMs));
  assert.deepEqual(evidence, {kind:'unverified', totalCount:null, rows:[],
    issue:'旧版单元素材：等待明确空表或真实素材行超时，重读一次后仍未取得可核实素材'});
  assert.deepEqual(regular.material.allRows.map(row => row.id), ['5001','5002']);
});

test('标准版单元详情仅修改片段，原详情重载仍无抽屉时保留该单元消耗并读取后续素材', async t => {
  let clock = 0;
  t.mock.method(Date,'now',()=>clock+=5000);
  const f = roundPage({materialPayments:true,materialFailure:'unopened'});
  const report = await readLegacyRound(f.page,{...f.args,includeMaterialPayments:true});
  assert.deepEqual(f.opened,[f.mismatch,f.regular,f.mismatch]);
  assert.deepEqual(f.refreshedDetails,[filteredUnitUrl(f.args.accountId)+'#?drawer_type=ad&drawer_tab=detail&drawer_target_id='+f.mismatch]);
  const [partial,regular] = report.units;
  assert.equal(partial.spend,17.32);
  assert.equal(partial.material.kind,'unverified');
  assert.equal(partial.material.totalCount,null);
  assert.match(partial.material.issue,/页尾补采仍未取得素材/u);
  assert.deepEqual(regular.material.allRows.map(row=>row.id),['5001','5002']);
  assert.equal(new URL(await f.page.url()).hash,'');
});

test('真实三参数片段停在原列表时，重载同一个详情地址一次取到真实素材及付费',async t=>{
  let clock=0;
  t.mock.method(Date,'now',()=>clock+=5000);
  const f=roundPage({materialPayments:true,materialFailure:'reloadDetail'});
  const report=await readLegacyRound(f.page,{...f.args,includeMaterialPayments:true});
  assert.deepEqual(f.opened,[f.mismatch,f.regular]);
  assert.deepEqual(f.refreshedDetails,[filteredUnitUrl(f.args.accountId)+'#?drawer_type=ad&drawer_tab=detail&drawer_target_id='+f.mismatch]);
  assert.deepEqual(report.units.map(u=>u.material.allRows.map(row=>[row.id,row.spend,row.paid])),[
    [['5003',17.32,0]],[['5001',0.20,3],['5002',0.04,0]]]);
});

test('详情重载退回原列表后先读其他单元，页尾再点同一名称，复核失败只留缺口', async t => {
  let clock = 0;
  t.mock.method(Date,'now',()=>clock+=5000);
  for (const scenario of ['reloadToList','retryStaysPending','retryStaysOnList','reloadToWrongAccount','reloadToUnknownHash']) {
    const f = roundPage({materialPayments:true,materialFailure:scenario});
    const read = readLegacyRound(f.page,{...f.args,includeMaterialPayments:true});
    if (['reloadToWrongAccount','reloadToUnknownHash'].includes(scenario)) {
      await assert.rejects(read,scenario === 'reloadToWrongAccount' ? /顶栏户号/u : /列表地址片段/u);
      assert.deepEqual(f.opened,[f.mismatch]);
    } else {
      const report = await read;
      assert.deepEqual(f.opened,[f.mismatch,f.regular,f.mismatch]);
      const material = report.units[0].material;
      if (scenario === 'reloadToList') {
        assert.deepEqual(material.allRows.map(row=>[row.id,row.spend,row.paid]),[['5003',17.32,0]]);
      } else {
        assert.equal(material.kind,'unverified');
        assert.equal(material.totalCount,null);
        assert.match(material.issue,/已核实返回原列表/u);
      }
      assert.deepEqual(report.units[1].material.allRows.map(row=>row.id),['5001','5002']);
    }
    assert.equal(f.refreshedDetails.length,1);
  }
});

test('没有后续成功详情时不做页尾补采，补采前原页错户时中止', async t => {
  let clock = 0;
  t.mock.method(Date,'now',()=>clock+=5000);
  const f = roundPage({materialPayments:true,materialFailure:'noLaterDetails'});
  const result = await readLegacyRound(f.page,{...f.args,includeMaterialPayments:true});
  assert.equal(f.opened.filter(id => id===f.mismatch).length,1);
  assert.deepEqual(result.units.map(unit=>unit.material.kind),['unverified','unverified']);
  assert.ok(result.units.every(unit=>!Object.hasOwn(unit.material,'deferredOpening')));

  const wrong = roundPage({materialPayments:true,materialFailure:'wrongAccountAtPageEnd'});
  await assert.rejects(readLegacyRound(wrong.page,{...wrong.args,includeMaterialPayments:true}),/顶栏户号/u);
  assert.deepEqual(wrong.opened,[wrong.mismatch,wrong.regular]);
});

test('同页各个已归位的打开超时均保留一次补点，仅补其后确实有成功详情的单元', async t => {
  let clock = 0;
  t.mock.method(Date,'now',()=>clock+=5000);
  for (const scenario of ['twoDeferred','onlyFirstEligible']) {
    const f = roundPage({materialPayments:true,materialFailure:scenario});
    const report = await readLegacyRound(f.page,{...f.args,includeMaterialPayments:true});
    if (scenario === 'twoDeferred') {
      assert.deepEqual(f.opened,[f.mismatch,f.secondPending,f.regular,f.mismatch,f.secondPending]);
      assert.ok(report.units.every(unit=>unit.material.kind==='table'));
    } else {
      assert.deepEqual(f.opened,[f.mismatch,f.regular,f.secondPending,f.last,f.last,f.mismatch]);
      assert.equal(report.units.find(unit=>unit.id===f.mismatch).material.kind,'table');
      assert.equal(report.units.find(unit=>unit.id===f.secondPending).material.totalCount,null);
    }
    assert.equal(f.refreshedDetails.length,2);
  }
});
