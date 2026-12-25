import assert from 'node:assert/strict';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {updateAccount} from '../src/orgbravo/center.mjs';
import {recordDetail} from '../src/orgbravo/center-reports.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {accounts, day, fixture, now, options, selectionRequest} from './orgbravo-directory-web-fixture.mjs';

const [shared, single] = accounts;
const time = at => new Date(at + 28_800_000).toISOString().slice(11, 19);
const tab = (page, name) => page.getByRole('tab', {name, exact: true}).click();
const row = (page, id) => page.locator('#detail-data tbody tr').filter({hasText: id});
const control = page => page.locator('#detail-data').getByRole('button', {name: /正式启停|修改比例|页面核对/u});
const currency = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol'});
const amount = fen => currency.format(fen / 100);

async function versionRows(page, id, expected) {
  const first = row(page, id);
  await first.locator('td.table-edition .tag').waitFor();
  const rows = await first.evaluate(start => {
    const all = start.closest('table').rows;
    return Array.from({length: start.cells[0].rowSpan}, (_, index) => {
      const line = all[start.rowIndex + index];
      const amounts = [...line.querySelectorAll('td.table-num')];
      return {
        versions: [...line.querySelectorAll('td.table-edition .tag')].map(tag => tag.innerText),
        daily: amounts.at(-1).innerText,
        session: amounts.length === 2 ? amounts[0].innerText : null,
        span: amounts.length === 2 ? amounts[0].rowSpan : null,
      };
    });
  });
  assert.deepEqual(rows.map(item => item.versions), expected.map(label => [label]));
  return rows;
}

function save(store, id, detail) {
  const account = store.accounts().find(item => item.accountId === id);
  const meta = account.data.detail;
  const {settingsAt, materialsAt, issues, partial} = detail;
  const size = recordDetail(store, account, meta.day, meta.at, detail);
  Object.assign(meta, size, {settingsAt, materialsAt, issues, partial});
  store.save(account, 0);
}

function roomReporter(center) {
  const store = createCenterStore(center.db);
  return (accountId, fen) => {
    const account = store.accounts().find(item => item.accountId === accountId);
    const room = account.data.rooms.rows.find(item => item.status === 'LIVING');
    if (fen === null) delete room.reportedSpendFen;
    else room.reportedSpendFen = fen;
    store.save(account, 0);
  };
}

test('场次关联户按本场消耗降序，全部授权户按当日累计降序，刷新时重新排序', options, async t => {
  const {center, open} = await fixture(t);
  const report = roomReporter(center);
  report(shared, 1);
  report(single, 10_000);
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const table = page.getByRole('table', {name: '广告户列表'});
  const sorted = table.locator('th[aria-sort="descending"]');
  const ids = () => table.locator('tbody tr td:first-child .entity-id').allTextContents();
  assert.equal(await sorted.innerText(), '本场消耗');
  assert.deepEqual(await table.locator('th').allInnerTexts(), ['广告户', '本场消耗', '版本', '当日累计']);
  assert.deepEqual(await ids(), [single, shared]);
  assert.equal(await table.locator('tbody tr').count(), 4);
  for (const [id, total] of [[single, '¥100.00'], [shared, '¥0.01']]) {
    const [first, second] = await versionRows(page, id, ['标准版', '智擎版']);
    assert.equal(first.span, 2);
    assert.ok(first.session.includes('合计 ' + total), first.session);
    assert.match(first.session, /分版报表与本场暂未对齐/u);
    assert.equal(second.session, null);
  }
  const search = page.locator('#account-search');
  await search.fill(shared);
  assert.deepEqual(await ids(), [shared]);
  assert.equal(await table.locator('tbody tr').count(), 2);
  await versionRows(page, shared, ['标准版', '智擎版']);
  assert.equal(await page.locator('#account-matches').innerText(), '1 / 2 户');
  await search.clear();
  await page.locator('#all-accounts').click();
  assert.equal(await sorted.innerText(), '当日累计');
  assert.deepEqual(await ids(), accounts);
  await page.locator('#room-accounts').click();
  assert.deepEqual(await ids(), [single, shared]);
  report(shared, 50_000);
  await page.locator('#refresh').click();
  await row(page, shared).locator('td.table-num[rowspan="2"]').filter({hasText: '合计 ¥500.00'}).waitFor();
  assert.deepEqual(await ids(), [shared, single]);
  report(single, 0);
  await page.locator('#refresh').click();
  await row(page, single).waitFor({state: 'detached'});
  assert.deepEqual(await ids(), [shared]);
  assert.equal(await table.locator('tbody tr').count(), 2);
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  assert.ok(await page.locator('#account-matches').isHidden());
  assert.equal(await page.locator('#account-coverage').innerText(), '关联 2 户 · 本场有消耗 1 户');
  report(shared, 0);
  await page.locator('#refresh').click();
  await page.locator('#detail-empty').filter({hasText: '本场暂无已核实的消耗记录'}).waitFor();
  assert.deepEqual(await ids(), []);
  assert.equal(await table.locator('tbody tr').count(), 0);
  assert.ok(await page.locator('#account-coverage').isHidden());
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  await page.locator('#all-accounts').click();
  assert.deepEqual(await ids(), accounts);
});

for (const empty of [true, false]) {
  test('手选户官方目录' + (empty ? '为空' : '仅有其他号') + '时按本场实报展示分户和分版金额', options, async t => {
    const {center, open, clock: now} = await fixture(t, {liveSelection: true});
    const store = createCenterStore(center.db);
    const id = accounts[2], {host} = demoAccounts[0], {awemeId} = host;
    const snapshot = () => center.center.snapshot('morning', accounts, 'summary');
    const {page: admin} = await open('admin', 1280);
    const entry = {awemeId, enabled: true, accountIds: [id], manualAccountIds: [id]};
    const saved = await selectionRequest(admin, {action: 'save', version: 0, ...entry}, 200);
    assert.deepEqual(saved, {version: 1, entries: [entry]});
    const selection = createSelection({db: center.db, now});
    await center.center.tick();
    const at = now(), date = day(at);
    const account = store.accounts().find(row => row.accountId === id);
    const {selection: stamp} = account.data.rooms;
    account.selectedAwemes = selection.pairs().get(id);
    account.manualAwemeIds = selection.manualPairs().get(id);
    if (empty) updateAccount(store, account, 'awemes', [], at, date);
    updateAccount(store, account, 'rooms', [{...host, startedAt: at - 60_000, endedAt: null, status: 'LIVING',
      reportedSpendFen: 713}], at, date);
    account.data.rooms.selection = stamp;
    account.liveAwemes = new Set(account.data.rooms.rows.map(room => room.awemeId));
    updateAccount(store, account, 'cost', 10_000, at, date);
    updateAccount(store, account, 'detail', {partial: false, tasks: [], materials: [],
      standard: [{id: '11', projectId: '11', awemeId, spendFen: 125}],
      marketing: [{id: '12', projectId: '13', awemeId, spendFen: 55}]}, at, date);
    store.save(account, 0);
    const state = snapshot();
    const selected = state.accounts.find(row => row.accountId === id);
    assert.deepEqual(selected.awemes.map(row => row.awemeId), empty ? [] : ['demo_yunfan']);
    assert.deepEqual(state.rooms.map(room => [room.awemeId, room.accountIds, room.sessionSpendFen]), [[awemeId, [id], 713]]);
    assert.deepEqual(selected.editionDailySpend, [{awemeId, marketing: 55, standard: 125}]);
    const report = roomReporter(center);
    const {page} = await open('morning', 1280);
    await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
    assert.deepEqual(await page.locator('#detail-data td.table-account .entity-id').allTextContents(), [id]);
    assert.deepEqual(await page.locator('#allocation-list .allocation-share').allInnerTexts(), ['100.0%']);
    assert.ok(await page.locator('#desk-room [data-room-mode="managed"]').isDisabled());
    for (const scope of ['room', 'all']) {
      if (scope === 'all') await page.locator('#all-accounts').click();
      const [first, second] = await versionRows(page, id, ['标准版', '智擎版']);
      assert.match(first.session, /合计 ¥7\.13/u);
      assert.equal(second.session, null);
      assert.deepEqual([first.daily, second.daily], ['¥0.55', '¥1.25']);
    }
    await page.locator('#room-accounts').click();
    report(id, null);
    await page.locator('#refresh').click();
    await row(page, id).waitFor({state: 'detached'});
    assert.equal(await page.locator('#allocation-list progress').count(), 0);
    await page.locator('#account-spend-toggle').click();
    const [first] = await versionRows(page, id, ['标准版', '智擎版']);
    assert.equal(first.session, '未知');
    assert.equal(first.daily, '¥0.55');
  });
}

test('订单待核时仍显示核实完整的分户占比，缺报后收起占比并可展开零消耗与未知户', options, async t => {
  const {center, open} = await fixture(t);
  const report = roomReporter(center);
  report(shared, 300);
  report(single, 100);
  const living = () => center.center.snapshot('morning', accounts, 'summary').rooms.find(room => room.status === 'LIVING');
  const room = living();
  assert.equal(room.partial, true);
  assert.equal(room.spendComplete, true);
  assert.equal(room.orderCount, null);
  assert.equal(room.costBasis, null);
  const {page} = await open('morning', 375);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const allocation = page.locator('#allocation-list');
  await allocation.getByText('75.0%', {exact: true}).waitFor();
  assert.deepEqual(await allocation.locator('.allocation-share').allInnerTexts(), ['75.0%', '25.0%']);
  assert.equal(await page.locator('#desk-room .desk-rate-value').innerText(), '—');
  report(shared, null);
  report(single, 0);
  assert.equal(living().spendComplete, undefined);
  await page.locator('#refresh').click();
  await allocation.getByText(/分户数据待核实/u).waitFor();
  assert.equal(await allocation.locator('progress').count(), 0);
  const toggle = page.locator('#account-spend-toggle');
  const ids = () => page.locator('#detail-data td.table-account .entity-id').allTextContents();
  assert.deepEqual(await ids(), []);
  assert.match(await toggle.innerText(), /零消耗 1 户、消耗未知 1 户/u);
  const search = page.locator('#account-search');
  await search.fill(shared);
  assert.match(await page.locator('#detail-empty').innerText(), /匹配.*展开/u);
  assert.match(await toggle.innerText(), /消耗未知 1 户/u);
  assert.doesNotMatch(await toggle.innerText(), /零消耗/u);
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await ids(), [shared]);
  assert.equal(await row(page, shared).locator('td.table-num').first().innerText(), '未知');
  await search.clear();
  assert.deepEqual(await ids(), [single, shared]);
  assert.equal(await row(page, single).locator('td.table-num').first().innerText(), '¥0.00');
  assert.ok(await page.locator('html').evaluate(node => node.scrollWidth <= node.clientWidth));
  report(shared, 200);
  await page.locator('#refresh').click();
  await allocation.getByText('100.0%', {exact: true}).waitFor();
  assert.deepEqual(await ids(), [shared, single]);
  await toggle.click();
  assert.deepEqual(await ids(), [shared]);
  await search.fill('无此广告户');
  assert.ok(await toggle.isHidden());
  assert.match(await page.locator('#detail-empty').innerText(), /没有符合筛选条件/u);
  await search.clear();
  await toggle.click();
  await page.locator('#all-accounts').click();
  await page.locator('#room-accounts').click();
  assert.deepEqual(await ids(), [shared]);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
});

test('同户按抖音号分版汇总当日金额，仅在本场与当日可核对且无其他场次时分列本场消耗', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const account = store.accounts().find(item => item.accountId === shared);
  const main = account.data.rooms.rows.find(item => item.status === 'LIVING');
  const other = account.data.rooms.rows.find(item => item.status === 'PAUSE');
  main.reportedSpendFen = 12_345;
  other.reportedSpendFen = 789;
  account.data.cost.value = 13_134;
  store.save(account, 0);
  const detail = store.detail(shared);
  detail.marketing[0].spendFen = 3812;
  const project = detail.standard.find(item => item.awemeId === main.awemeId);
  project.spendFen = 7000;
  const additional = '999105000000000009';
  detail.standard.push({...project, id: additional, projectId: additional, spendFen: 1533});
  detail.standard.find(item => item.awemeId === other.awemeId).spendFen = 789;
  save(store, shared, detail);
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const first = row(page, shared);
  assert.equal(await first.locator('td:first-child').getAttribute('rowspan'), '2');
  assert.equal(await first.locator('td:first-child button').count(), 1);
  const split = await versionRows(page, shared, ['标准版', '智擎版']);
  assert.deepEqual(split.map(item => [item.session, item.daily, item.span]), [
    ['¥38.12', '¥38.12', 1], ['¥85.33', '¥85.33', 1],
  ]);
  await page.locator('#desk-switch').selectOption(other.roomId);
  const [only] = await versionRows(page, shared, ['智擎版']);
  assert.deepEqual([only.session, only.daily, only.span], ['¥7.89', '¥7.89', 1]);
  assert.equal(await page.locator('#detail-data tbody tr').count(), 1);
  await page.locator('#desk-switch').selectOption(main.roomId);
  const changed = store.accounts().find(item => item.accountId === shared);
  const prior = {...main, roomId: '999104000000000009', status: 'END', startedAt: main.startedAt - 600_000,
    endedAt: main.startedAt - 120_000, reportedSpendFen: 0, orders: null};
  changed.data.rooms.rows.push(prior);
  store.save(changed, 0);
  await page.locator('#refresh').click();
  await page.locator(`#desk-switch option[value="${prior.roomId}"]`).waitFor({state: 'attached'});
  const [merged, second] = await versionRows(page, shared, ['标准版', '智擎版']);
  assert.equal(merged.span, 2);
  assert.equal(second.session, null);
  assert.match(merged.session, /合计 ¥123\.45/u);
  assert.match(merged.session, /缺少开播分版读数/u);
  assert.deepEqual([merged.daily, second.daily], ['¥38.12', '¥85.33']);
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({width, height: 850});
    const layout = await first.evaluate(line => {
      const box = cell => cell.getBoundingClientRect();
      const spend = box(line.querySelector('td.table-num'));
      const versions = [line, line.nextElementSibling];
      const scroll = line.closest('#detail-data');
      return {
        fits: scroll.scrollWidth <= scroll.clientWidth + 1,
        aligned: versions.every(version => {
          const badge = box(version.querySelector('td.table-edition'));
          const daily = box(version.lastElementChild);
          return spend.right <= badge.left && badge.right <= daily.left &&
            Math.abs(badge.top - daily.top) < 1 && Math.abs(badge.bottom - daily.bottom) < 1 &&
            spend.top <= badge.top && spend.bottom >= badge.bottom;
        }),
      };
    });
    assert.deepEqual(layout, {fits: true, aligned: true}, '视口宽度 ' + width);
  }
});

test('分版本场使用已核对的开播后增量，两行各自保留当日累计', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const startedAt = store.data(single).detail.at;
  const detail = store.detail(single);
  detail.marketing[0].spendFen += 317;
  detail.standard[0].spendFen += 945;
  const at = now();
  assert.ok(at > startedAt);
  for (const account of store.accounts().filter(item => [shared, single].includes(item.accountId))) {
    const room = account.data.rooms.rows.find(item => item.status === 'LIVING');
    room.startedAt = startedAt;
    if (account.accountId === single) {
      room.reportedSpendFen = 1262;
      room.observedAt = account.data.rooms.at = account.data.detail.at = at;
      account.data.cost.value += 1262;
    }
    store.save(account, 0);
  }
  save(store, single, detail);
  const snapshot = center.center.snapshot('morning', accounts, 'summary');
  const room = snapshot.rooms.find(item => item.status === 'LIVING');
  assert.deepEqual(room.editionSpendByAccount?.find(item => item.accountId === single),
    {accountId: single, marketing: 317, standard: 945});
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const lines = await versionRows(page, single, ['标准版', '智擎版']);
  assert.deepEqual(lines.map(item => [item.session, item.daily]), [
    ['¥3.17', amount(detail.marketing[0].spendFen)], ['¥9.45', amount(detail.standard[0].spendFen)],
  ]);
});

test('同户绑定多个抖音号时仅展示所选号有消耗的版本，切换场次不串户', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const detail = store.detail(shared);
  const {rows} = store.data(shared).rooms;
  const main = rows.find(item => item.status === 'LIVING');
  const other = rows.find(item => item.status === 'PAUSE');
  const project = detail.standard.find(item => item.awemeId === main.awemeId);
  project.spendFen = 0;
  save(store, shared, detail);
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const table = page.getByRole('table', {name: '广告户列表'});
  const versions = row(page, shared).locator('td.table-edition');
  const [marketing] = await versionRows(page, shared, ['标准版']);
  assert.equal(marketing.daily, amount(detail.marketing[0].spendFen));
  assert.doesNotMatch(await table.innerText(), /秋月|云帆|demo_/u);
  assert.equal(await page.locator('#room-context').count(), 0);
  await page.locator('#desk-switch').selectOption(other.roomId);
  const [standard] = await versionRows(page, shared, ['智擎版']);
  assert.equal(standard.daily, amount(detail.standard.find(item => item.awemeId === other.awemeId).spendFen));
  assert.deepEqual(await table.locator('tbody tr td:first-child .entity-id').allTextContents(), [shared]);
  await page.locator('#desk-switch').selectOption(main.roomId);
  assert.equal(await versions.innerText(), '标准版');
  detail.marketing[0].spendFen = null;
  save(store, shared, detail);
  await page.locator('#refresh').click();
  await versions.getByText('待核实', {exact: true}).waitFor();
  await page.setViewportSize({width: 390, height: 850});
  assert.ok(await page.locator('#detail-data').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.setViewportSize({width: 320, height: 850});
  assert.deepEqual(await page.locator('html,.detail,#detail-panel').evaluateAll(nodes =>
    nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.tagName)), []);
  const account = store.accounts().find(item => item.accountId === shared);
  account.data.awemes.rows.find(item => item.awemeId === main.awemeId).valid = false;
  store.save(account, 0);
  await page.locator('#refresh').click();
  await row(page, shared).waitFor({state: 'detached'});
  assert.deepEqual(await table.locator('tbody tr td:first-child .entity-id').allTextContents(), [single]);
});

test('旧中心缺少版本标记时从已存明细核实各户版本，切换抖音号和返回列表仍按所选号展示', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const {rows} = store.data(shared).rooms;
  const main = rows.find(item => item.status === 'LIVING');
  const other = rows.find(item => item.status === 'PAUSE');
  for (const id of [shared, single]) {
    const at = store.data(id).detail.at;
    const detail = store.detail(id);
    if (id === single) {
      // 在独立的旧版快照中建立单一版本，避免沿用演示账户的当日消耗峰值。
      const seed = store.accounts().find(item => item.accountId === id);
      delete seed.data.detailPeaks;
      store.save(seed, 0);
      for (const project of detail.standard) project.spendFen = 0;
    }
    save(store, id, {...detail, settingsAt: at, materialsAt: at, issues: [], partial: false});
    const account = store.accounts().find(item => item.accountId === id);
    assert.ok(account.data.detail.spendEditions);
    delete account.data.detail.spendEditions;
    delete account.data.detail.editionDailySpend;
    store.save(account, 0);
    assert.equal(Object.hasOwn(store.data(id).detail, 'spendEditions'), false);
    assert.equal(Object.hasOwn(store.data(id).detail, 'editionDailySpend'), false);
  }
  roomReporter(center)(single, store.detail(single).marketing[0].spendFen);
  const initial = center.center.snapshot('morning', accounts, 'summary');
  for (const id of [shared, single]) {
    const account = initial.accounts.find(item => item.accountId === id);
    const at = store.data(id).detail.at;
    assert.equal(account.detailAt, at);
    assert.equal(account.metricsAt, at);
    assert.equal(account.materialsAt, at);
    assert.deepEqual(account.detailIssues, []);
    assert.equal(account.detailPartial, false);
    assert.equal(account.detailOmitted, true);
    assert.equal(account.detail, null);
    assert.equal(Object.hasOwn(account, 'spendEditions'), false);
    assert.equal(Object.hasOwn(account, 'editionDailySpend'), false);
  }
  const {page} = await open('morning', 1280);
  const picker = page.locator('#desk-switch');
  const reads = [];
  page.on('request', request => {
    const scope = request.headers()['x-orgbravo-detail'];
    if (request.url().endsWith('/api/state') && scope && scope !== 'summary') reads.push(scope);
  });
  const mainDetail = store.detail(shared);
  const marketing = amount(mainDetail.marketing[0].spendFen);
  const standard = amount(mainDetail.standard.find(item => item.awemeId === main.awemeId).spendFen);
  const spare = amount(mainDetail.standard.find(item => item.awemeId === other.awemeId).spendFen);
  const singleDaily = amount(store.detail(single).marketing[0].spendFen);
  const checkMain = async () => {
    assert.equal(await picker.inputValue(), main.roomId);
    const rows = await versionRows(page, shared, ['标准版', '智擎版']);
    assert.deepEqual(rows.map(item => [item.session, item.daily]), [[marketing, marketing], [standard, standard]]);
    const [only] = await versionRows(page, single, ['标准版']);
    assert.equal(only.daily, singleDaily);
  };
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  await checkMain();
  await picker.selectOption(other.roomId);
  const [otherVersion] = await versionRows(page, shared, ['智擎版']);
  assert.deepEqual([otherVersion.session, otherVersion.daily], [spare, spare]);
  assert.equal(await row(page, single).count(), 0);
  await picker.selectOption(main.roomId);
  await checkMain();
  assert.deepEqual([...reads].sort(), [shared, single].sort());
  await row(page, shared).getByRole('button').click();
  await page.getByRole('table', {name: '智擎项目', exact: true}).getByText('演示智擎项目·直播推广', {exact: true}).waitFor();
  assert.equal(await page.locator('#detail-account').inputValue(), shared);
  const summary = page.waitForResponse(response => response.url().endsWith('/api/state') &&
    response.request().headers()['x-orgbravo-detail'] === 'summary');
  await tab(page, '广告户列表');
  const account = (await (await summary).json()).accounts.find(item => item.accountId === shared);
  assert.equal(account.detailOmitted, true);
  assert.equal(account.detail, null);
  await checkMain();
  assert.deepEqual(reads.slice(2), [shared]);
});

test('仅有明细时间的早期快照复用已读版本，更新明细后不再沿用', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const account = store.accounts().find(item => item.accountId === shared);
  delete account.data.detail.spendEditions;
  delete account.data.detail.editionDailySpend;
  store.save(account, 0);
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const cell = row(page, shared).locator('td.table-edition');
  await cell.getByText('待核实', {exact: true}).waitFor();
  await row(page, shared).getByRole('button').click();
  await page.getByRole('table', {name: '智擎项目', exact: true}).getByText('演示智擎项目·直播推广', {exact: true}).waitFor();
  const summary = page.waitForResponse(response => response.url().endsWith('/api/state') &&
    response.request().headers()['x-orgbravo-detail'] === 'summary');
  await tab(page, '广告户列表');
  await (await summary).finished();
  const newer = store.accounts().find(item => item.accountId === shared);
  const detail = store.detail(shared);
  const main = newer.data.rooms.rows.find(item => item.status === 'LIVING');
  const project = detail.standard.find(item => item.awemeId === main.awemeId);
  const cached = await versionRows(page, shared, ['标准版', '智擎版']);
  assert.deepEqual(cached.map(item => item.daily), [amount(detail.marketing[0].spendFen), amount(project.spendFen)]);
  delete newer.data.detail.spendEditions;
  delete newer.data.detail.editionDailySpend;
  newer.data.detail.at = now();
  project.spendFen = 0;
  detail.marketing[0].spendFen = 973;
  store.setDetail(shared, newer.data.detail.at, JSON.stringify(detail));
  store.save(newer, 0);
  await page.locator('#refresh').click();
  await cell.getByText('待核实', {exact: true}).waitFor();
  await row(page, shared).getByRole('button').click();
  await tab(page, '标准版单元');
  await page.locator('#detail-data').getByText(detail.marketing[0].id, {exact: true}).waitFor();
  await tab(page, '广告户列表');
  const [updated] = await versionRows(page, shared, ['标准版']);
  assert.equal(updated.daily, '¥9.73');
});

test('工作台分户显示设置、报表和素材的北京时间，素材限流时保留核心数据且不开放调控', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const at = store.data(single).detail.at;
  const settingsAt = at - 23_000;
  const detail = {...store.detail(single), settingsAt, materialsAt: null, materials: [], partial: true,
    issues: ['materialsStandard', 'materialsMarketing', 'materialsLimit']};
  save(store, single, detail);
  const {page} = await open('morning', 1280);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  const account = row(page, single);
  const notice = '智擎版素材、标准版素材未更新，素材采集限流，仅供只读分析，暂不可调控';
  await versionRows(page, single, ['标准版', '智擎版']);
  assert.equal(await account.locator('.detail-times,.detail-notice').count(), 0);
  assert.doesNotMatch(await row(page, shared).innerText(), /素材采集限流|仅供只读分析/u);
  await account.getByRole('button').click();
  const context = page.locator('#table-context');
  await page.locator('#detail-data').getByText(detail.standard[0].id, {exact: true}).waitFor();
  assert.deepEqual(await context.locator('.detail-times span').allInnerTexts(),
    ['设置更新 ' + time(settingsAt), '报表更新 ' + time(at), '素材更新 未记录']);
  await context.getByText(notice, {exact: true}).waitFor();
  assert.equal(await control(page).count(), 0);
  await tab(page, '素材');
  assert.match(await page.locator('#detail-empty').innerText(), /尚未读取到素材记录/u);
  await page.setViewportSize({width: 320, height: 850});
  assert.deepEqual(await page.locator('html,.detail,#table-context').evaluateAll(nodes =>
    nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.tagName)), []);
  await page.locator('#detail-account').selectOption(shared);
  await page.getByRole('table', {name: '素材', exact: true}).waitFor();
  assert.doesNotMatch(await context.innerText(), /部分明细|素材采集限流|仅供只读分析/u);
});

test('明细未更新项与局部限流范围分别提示，缺失指标和实测零值分开显示', options, async t => {
  const {center, open} = await fixture(t);
  const store = createCenterStore(center.db);
  const at = store.data(single).detail.at;
  const detail = {...store.detail(single), partial: true, settingsAt: at - 18_000, materialsAt: at - 36_000,
    issues: ['marketingParents', 'tasksReport', 'materialsMarketing', 'materialsChanged']};
  Object.assign(detail.tasks[0], {spendFen: null, clicks: null, shows: 0, paid: 0});
  detail.marketing[0].parentEnabled = null;
  detail.materials = detail.materials.filter(item => item.edition === 'standard');
  save(store, single, detail);
  const account = store.accounts().find(item => item.accountId === single);
  Object.assign(account.data.detail, {checkedAt: now(), limited: true, retryAt: now() + 60_000});
  store.save(account, 0);
  const {page, nav, root} = await open('morning', 1280);
  const warning = '局部限流（投放明细 1 户）';
  const summary = page.locator('#workspace-summary');
  await summary.filter({hasText: warning}).waitFor();
  assert.doesNotMatch(await summary.innerText(), /全局限流|采集服务异常/u);
  await page.locator('#room-grid .room-card').filter({hasText: '春禾'}).click();
  await row(page, single).getByRole('button').click();
  const context = page.locator('#table-context');
  await context.getByText('素材更新 ' + time(detail.materialsAt), {exact: true}).waitFor();
  assert.match(await context.innerText(), /标准版项目开关、定向溢价报表、标准版素材未更新，素材总数变化/u);
  assert.doesNotMatch(await context.innerText(), /仅供只读分析/u);
  const task = row(page, detail.tasks[0].id);
  await page.locator('#detail-data').getByText(detail.standard[0].id, {exact: true}).waitFor();
  const toggle = page.locator('#detail-spend-toggle');
  assert.ok(await toggle.isVisible());
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.match(await toggle.innerText(), /消耗未知\s*1\s*条/u);
  assert.doesNotMatch(await toggle.innerText(), /零消耗/u);
  assert.ok(await task.isHidden());
  await toggle.click();
  await task.waitFor();
  const fields = await task.locator('.task-field').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.firstElementChild.textContent, node.lastElementChild.textContent])));
  assert.equal(fields.当日消耗, '未记录');
  assert.deepEqual([fields.展示数, fields.点击数, fields.付费次数], ['0', '未记录', '0']);
  assert.equal(await control(page).count(), 0);
  await page.locator('#open-health').click();
  await page.locator('#health-center').getByText('采集进度 / 投放明细采集 / 受限户数', {exact: true}).waitFor();
  await page.locator('#health-dialog').getByRole('button', {name: '关闭'}).click();
  await nav.getByRole('button', {name: '值班中心'}).click();
  await page.locator('#workspace-subnav').getByRole('button', {name: '服务状态'}).click();
  await root.getByText(warning, {exact: true}).waitFor();
});
