import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';

const a = {company: 'orgalpha', accountId: '123456789123456789'};
const b = {company: 'orgbravo', accountId: '123456789123456780'};
const adId = '987654321987654321';
const time = (hhmm, date = '2026-12-08') => Date.parse(`${date}T${hhmm}:00+08:00`);
const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const minute = 60_000;
const browser = 'oceanengine-browser', api = 'oceanengine-api';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-ledger-'));
  let now = time('08:55');
  const connections = new Set();
  const open = (includeAttribution = true) => {
    const ledger = createAnchorLedger({directory, clock: () => now, includeAttribution});
    connections.add(ledger);
    return ledger;
  };
  const ledger = open();
  const close = value => { value.close(); connections.delete(value); };
  t.after(() => {
    for (const value of connections) value.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {directory, ledger, open, close, go(at) { now = at; }};
}

function apiFrame(account, at, spendFen, {sampledAt = at, completedAt = at, marketing = 0, conversions = 900} = {}) {
  const standard = {status: 'ok', dailyReadAt: at, adReadAt: at, totals: {spendFen, conversions},
    apiReports: {ad: {rows: [{id: adId, spendFen, conversions}], complete: true, total: 1,
      idField: 'cdp_project_id', dataTopic: 'STD_BASIC_DATA'}}};
  return {...account, source: api, statDate: day.format(sampledAt), sampledAt, completedAt,
    editionReports: {standard, ...(marketing !== null && {marketing: {status: 'ok', dailyReadAt: at, totals: {spendFen: marketing, conversions}}})}};
}

function browserFrame(account, at, spendFen, paid, {sampledAt = at, capturedAt = at, platformAt = at, marketing = true} = {}) {
  const statDate = day.format(sampledAt);
  const standard = {status: 'ok', statDate, platformAt, capturedAt, spendFen, paid, projectCount: 1,
    projects: [{id: adId, spendFen, paid}]};
  return {...account, source: browser, statDate, sampledAt, completedAt: capturedAt,
    browserEditions: {standard, ...(marketing && {marketing: {status: 'empty', statDate, platformAt, capturedAt,
      spendFen: null, paid: null, projectCount: 0, projects: []}})}};
}

function both(ledger, account, at, spend, paid) {
  assert.equal(ledger.record(apiFrame(account, at, spend)), true);
  assert.equal(ledger.record(browserFrame(account, at, spend, paid)), true);
}

function closeSession(ledger, anchor) {
  return ledger.end({id: anchor.id, revision: anchor.revision, sessionId: anchor.activeSession.id});
}

const spendStartFor = id => ({spendStart: {id, opening: () => []}});

test('错户、错日、错版或错来源日报不计账或开场，同帧合格的另一版照常入账', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '分版日报归属', accounts: [a]});
  const options = spendStartFor(id), from = time('09:00');
  go(from);
  const first = apiFrame(a, from, 100, {marketing: 20});
  first.editionReports.standard.edition = 'zhiqing';
  first.editionReports.standard.totals.version = 'zhiqing';
  first.editionReports.marketing.version = 'legacy';
  first.editionReports.marketing.totals.edition = 'legacy';
  assert.equal(ledger.record(first, options), true);
  assert.equal(ledger.get(id).metrics.todaySpendFen, 120);

  const conflicts = [
    ['日报广告户', 'totals', {advertiserId: b.accountId}],
    ['日报日期', 'totals', {endDate: '2026-12-07'}],
    ['日报版别', 'totals', {edition: 'marketing'}],
    ['日报来源', 'totals', {source: browser}],
    ['日报企业', 'totals', {company: b.company}],
    ['日报主题', 'totals', {dataTopic: 'BASIC_DATA'}],
    ['分版账户', 'standard', {accountId: b.accountId}],
    ['分版日期', 'standard', {statDate: '2026-12-07'}],
    ['分版版别', 'standard', {version: 'legacy'}],
    ['分版来源', 'standard', {source: browser}],
    ['分版日报主题', 'standard', {dailyDataTopic: 'BASIC_DATA'}],
    ['帧所选报表版别', 'frame', {reportEdition: 'marketing'}],
  ];
  for (const [index, [name, location, conflict]] of conflicts.entries()) {
    const at = from + (index + 1) * 1000;
    go(at);
    const value = apiFrame(a, at, 9000, {marketing: 20});
    const standard = value.editionReports.standard;
    Object.assign(location === 'frame' ? value : location === 'standard' ? standard : standard.totals, conflict);
    assert.equal(ledger.record(value, options), true, name);
    const reading = ledger.get(id);
    assert.equal(reading.activeSession, null, name);
    assert.equal(reading.metrics.todaySpendFen, 120, name);
  }

  const at = from + minute;
  go(at);
  const next = apiFrame(a, at, 9000, {marketing: 57});
  next.editionReports.standard.totals.accountId = b.accountId;
  assert.equal(ledger.record(next, options), true);
  const reading = ledger.get(id);
  assert.equal(reading.activeSession.startSource, 'spend');
  assert.equal(reading.metrics.todaySpendFen, 157);
  assert.equal(reading.metrics.sessionSpendFen, 37);
});

test('广告明细组或行的归属冲突不写入区间，日报和后到的合法明细继续计账', t => {
  const {ledger, go} = fixture(t);
  const {id, revision} = ledger.save({name: '广告明细归属', accounts: [a]});
  const from = time('09:00');
  go(from);
  const {activeSession} = ledger.start({id, revision});
  const scope = {id, sessionId: activeSession.id, ...a, edition: 'standard', source: api, adId};
  assert.equal(ledger.record(apiFrame(a, from, 100)), true);
  const at = from + minute;
  go(at);
  for (const [location, conflict] of [
    ['group', {advertiserId: b.accountId}], ['group', {startDate: '2026-12-07'}],
    ['group', {edition: 'marketing'}], ['group', {dataTopic: 'BASIC_DATA'}],
    ['group', {source: browser}], ['group', {level: 'material'}],
    ['row', {endDate: '2026-12-07'}], ['row', {source: browser}],
    ['row', {version: 'legacy'}], ['row', {accountId: null}],
  ]) {
    const value = apiFrame(a, at, 9000);
    const {totals, apiReports: {ad}} = value.editionReports.standard;
    totals.spendFen = 110;
    Object.assign(location === 'group' ? ad : ad.rows[0], conflict);
    ledger.record(value);
    assert.deepEqual(ledger.intervals(scope).intervals, [], [location, JSON.stringify(conflict)].join(' '));
    assert.equal(ledger.get(id).metrics.todaySpendFen, 110);
  }
  const value = apiFrame(a, at, 125);
  value.editionReports.standard.totals.spendFen = 110;
  assert.equal(ledger.record(value), true);
  assert.deepEqual(ledger.intervals(scope).intervals.map(interval => interval.spendFen), [25]);
});

test('浏览器投放组和行核对归属并兼容两版已有的版别与统计日字段', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '浏览器版别归属', accounts: [a]});
  const from = time('09:00');
  const dualBrowser = (at, smartSpend, legacySpend) => {
    const value = browserFrame(a, at, smartSpend, 1, {marketing: false});
    const smart = value.browserEditions.standard;
    Object.assign(smart, {edition: '智擎版', version: 'zhiqing', day: value.statDate});
    smart.projects[0].edition = 'zhiqing';
    const legacy = browserFrame(a, at, legacySpend, 1, {marketing: false}).browserEditions.standard;
    Object.assign(legacy, {edition: '旧版', version: 'legacy', date: value.statDate});
    legacy.projects[0].edition = 'legacy';
    value.browserEditions.marketing = legacy;
    return value;
  };
  go(from);
  assert.equal(ledger.record(dualBrowser(from, 100, 200)), true);
  assert.equal(ledger.get(id).metrics.todaySpendFen, 300);

  const at = from + minute;
  go(at);
  for (const [location, conflict] of [
    ['group', {company: b.company}], ['group', {accountId: b.accountId}], ['group', {edition: 'legacy'}],
    ['group', {source: api}], ['group', {day: '2026-12-07'}], ['group', {statDate: null}],
    ['row', {advertiserId: b.accountId}], ['row', {source: api}], ['row', {version: 'legacy'}],
    ['row', {date: '2026-12-07'}], ['row', {edition: null}],
  ]) {
    const value = dualBrowser(at, 9000, 205);
    const group = value.browserEditions.standard;
    Object.assign(location === 'group' ? group : group.projects[0], conflict);
    ledger.record(value);
    assert.equal(ledger.get(id).metrics.todaySpendFen, 305, [location, JSON.stringify(conflict)].join(' '));
  }
  assert.equal(ledger.record(dualBrowser(at, 105, 205)), true);
  assert.equal(ledger.get(id).metrics.todaySpendFen, 310);
});

test('协议版本字符串兼容入账，专用投放版别字段继续校验', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '协议版本', accounts: [a]});
  const options = spendStartFor(id);
  const from = time('09:00');
  const sample = (at, spendFen) => {
    go(at);
    const value = apiFrame(a, at, spendFen, {marketing: 20});
    const {standard} = value.editionReports;
    const {ad} = standard.apiReports;
    value.version = '1.01';
    standard.version = '2';
    standard.totals.version = '2.0';
    ad.version = 'v3';
    ad.rows[0].version = '3';
    return value;
  };
  assert.equal(ledger.record(sample(from, 100), options), true);
  const wrongEdition = sample(from + minute, 900);
  wrongEdition.editionReports.standard.edition = '1.01';
  assert.equal(ledger.record(wrongEdition, options), true);
  assert.equal(ledger.get(id).metrics.todaySpendFen, 120);
  assert.equal(ledger.get(id).activeSession, null);

  assert.equal(ledger.record(sample(from + 2 * minute, 130), options), true);
  const reading = ledger.get(id);
  assert.equal(reading.metrics.todaySpendFen, 150);
  assert.equal(reading.metrics.sessionSpendFen, 30);
  const scope = {id, sessionId: reading.activeSession.id, ...a, edition: 'standard', source: api, adId};
  assert.deepEqual(ledger.intervals(scope).intervals.map(interval => interval.spendFen), [30]);
});

test('整轮失败回执不计残留的正数也不开场，部分成功仍采用合格日报', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '失败回执', accounts: [a]});
  const other = ledger.save({name: '浏览器失败回执', accounts: [b]});
  const options = spendStartFor(id);
  const from = time('09:00');
  go(from);
  assert.equal(ledger.record(apiFrame(a, from, 100, {marketing: 20}), options), true);

  const failedAt = from + minute;
  go(failedAt);
  const failed = {...apiFrame(a, failedAt, 900, {marketing: 200}), collectionStatus: 'error', error: '夹具整轮失败'};
  assert.equal(ledger.record(failed, options), false);
  assert.equal(ledger.get(id).activeSession, null);
  assert.equal(ledger.get(id).metrics.todaySpendFen, 120);
  assert.equal(ledger.record({...browserFrame(b, failedAt, 900, 8), collectionStatus: 'error'}), false);
  assert.equal(ledger.get(other.id).metrics.todaySpendFen, null);

  const partialAt = from + 2 * minute;
  go(partialAt);
  const partial = {...apiFrame(a, partialAt, 900, {marketing: 57}), collectionStatus: 'partial', error: '夹具智擎版失败'};
  partial.editionReports.standard.status = 'error';
  assert.equal(ledger.record(partial, options), true);
  const reading = ledger.get(id);
  assert.equal(reading.activeSession.startSource, 'spend');
  assert.equal(reading.metrics.todaySpendFen, 157);
  assert.equal(reading.metrics.sessionSpendFen, 37);
});

test('整轮失败记录持久打断十分钟停耗证据，恢复后重新开始累计', t => {
  const {ledger, go, open} = fixture(t);
  const {id, revision} = ledger.save({name: '整轮失败打断停耗', accounts: [a]});
  const options = spendStartFor(id);
  const from = time('09:00');
  go(from);
  ledger.start({id, revision});
  function take(offset, collectionStatus = 'ok') {
    const at = from + offset * minute;
    go(at);
    return ledger.record({...apiFrame(a, at, 100), collectionStatus}, options);
  }
  for (let m = 0; m <= 10; m++) take(m);
  assert.equal(ledger.get(id).activeSession.spendIdle.from, from);

  assert.equal(take(11, 'error'), false);
  const reopened = open(false);
  assert.equal(reopened.get(id).activeSession.spendIdle, null);
  for (let m = 12; m <= 21; m++) take(m);
  assert.equal(reopened.get(id).activeSession.spendIdle, null);
  take(22);
  assert.deepEqual(reopened.get(id).activeSession.spendIdle,
    {status: 'pending_end', from: from + 12 * minute, through: from + 22 * minute});
});

test('消耗开场日报按同轮基线计账，回退低于峰值时提示，追平后恢复完整', t => {
  const {open, go} = fixture(t);
  const ledger = open(false);
  const {id} = ledger.save({name: '日报回补', accounts: [a]});
  const from = time('09:00');
  function take(m, spend, marketing) {
    const sampledAt = from + m * minute;
    go(sampledAt + 325);
    ledger.record(apiFrame(a, sampledAt + 325, spend, {sampledAt, marketing}), spendStartFor(id));
    return ledger.get(id);
  }
  take(0, 5000, 200);
  const first = take(1, 5500, 300);
  assert.equal(first.activeSession.startedAt, from);
  assert.equal(first.metrics.sessionSpendFen, 600);
  assert.deepEqual(first.metrics.issues, []);
  assert.deepEqual(take(2, 5400, 300).metrics.issues, ['counter_rollback']);
  assert.equal(take(3, 5450, 300).metrics.sessionSpendFen, 600);
  assert.deepEqual(take(4, 5500, 310).metrics.issues, []);
  const result = take(5, 5630, 310);
  assert.equal(result.metrics.sessionSpendFen, 740);
  assert.equal(result.metrics.sessionPartial, false);
  go(from + 15 * minute);
  assert.ok(ledger.get(id).metrics.issues.includes('unobserved_boundary'));
  assert.ok(take(16, 5700, 310).metrics.issues.includes('observation_gap'));
});

test('官方开播两侧的同值日报能核对期初余额，跨边界增长或回退保留缺口', t => {
  const {open, go} = fixture(t);
  const ledger = open(false);
  const {id, revision} = ledger.save({name: '官方边界', accounts: [a, b]});
  const from = time('09:00');
  go(from);
  ledger.record(apiFrame(a, from - minute / 2, 800, {marketing: 0}));
  ledger.record(apiFrame(b, from - minute / 2, 200, {marketing: 150}));
  const {activeSession} = ledger.start({id, revision, platformSessionId: 'official-room', startedAt: from});
  go(from + 2 * minute);
  for (const [m, spendA, spendB, marketingB] of [[1, 800, 260, 100], [2, 830, 280, 165]]) {
    ledger.record(apiFrame(a, from + m * minute, spendA));
    ledger.record(apiFrame(b, from + m * minute, spendB, {marketing: marketingB}));
  }
  const detail = ledger.getSession({id, sessionId: activeSession.id});
  assert.equal(detail.accounts[0].metrics.sessionPartial, false);
  assert.equal(detail.accounts[0].metrics.sessionSpendFen, 30);
  assert.equal(detail.accounts[1].metrics.sessionSpendFen, 35);
  assert.ok(detail.accounts[1].metrics.issues.includes('unobserved_boundary'));
  assert.ok(detail.accounts[1].metrics.issues.includes('counter_rollback'));
});

test('确认迟绑定首场逐户逐版取最新日报，保持下播截止和后续场次增量', t => {
  const {ledger, go, open} = fixture(t);
  const serving = open(false);
  const {id, revision} = ledger.save({name: '确认首场', accounts: [a, b]});
  const at = time('09:00');
  go(at);
  ledger.record(apiFrame(a, at, 2_000, {marketing: 10}));
  ledger.record(apiFrame(b, at, 700, {marketing: 3}));
  go(at + minute);
  const active = ledger.start({id, revision});
  const request = {id, sessionId: active.activeSession.id, revision: active.revision};
  assert.equal(active.activeSession.canConfirmFirstDaySpend, true);
  assert.equal(active.activeSession.firstDaySpendConfirmed, false);
  assert.throws(() => ledger.confirmFirstDaySpend({...request, revision}), {status: 409});
  const corrected = ledger.confirmFirstDaySpend(request);
  assert.equal(corrected.activeSession.startedAt, at + minute);
  assert.equal(corrected.activeSession.firstDaySpendConfirmed, true);
  assert.equal(corrected.activeSession.canConfirmFirstDaySpend, false);
  assert.equal(corrected.metrics.sessionSpendFen, 2713);
  assert.equal(corrected.metrics.costPerOrderFen, null);
  assert.equal(serving.confirmFirstDaySpend(request).revision, corrected.revision);
  assert.equal(serving.get(id).metrics.sessionPartial, false);
  go(at + 2 * minute);
  ledger.record(apiFrame(a, at + 2 * minute, 1_930, {marketing: 15}));
  assert.equal(serving.get(id).metrics.sessionSpendFen, 2648);
  const ended = closeSession(ledger, corrected);
  go(at + 3 * minute);
  ledger.record(apiFrame(b, at + 3 * minute, 740, {marketing: 3}));
  assert.equal(serving.get(id).history[0].metrics.sessionSpendFen, 2648);
  const next = ledger.start({id, revision: ended.revision});
  assert.equal(next.activeSession.canConfirmFirstDaySpend, false);
  assert.throws(() => ledger.confirmFirstDaySpend({id, sessionId: next.activeSession.id, revision: next.revision}), {status: 409});
  assert.throws(() => ledger.confirmFirstDaySpend(request), {status: 409});
  go(at + 4 * minute);
  ledger.record(apiFrame(b, at + 4 * minute, 752, {marketing: 3}));
  assert.equal(serving.get(id).metrics.sessionSpendFen, 12);
});

test('已补入日报的首场在十分钟停耗后冻结，恢复首笔完整计入第二场', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '确认后的分场', accounts: [a]});
  const from = time('09:00');
  function take(m, amount) {
    go(from + m * minute);
    ledger.record(apiFrame(a, from + m * minute, amount), spendStartFor(id));
  }
  take(0, 1_000);
  take(1, 1_020);
  const row = ledger.get(id);
  const first = row.activeSession.id;
  assert.equal(row.metrics.sessionSpendFen, 20);
  ledger.confirmFirstDaySpend({id, revision: row.revision, sessionId: first});
  for (let m = 2; m <= 11; m++) take(m, 1_020);
  take(12, 1_027);
  const next = ledger.get(id);
  assert.equal(next.history[0].id, first);
  assert.equal(next.history[0].metrics.sessionSpendFen, 1_020);
  assert.equal(next.metrics.sessionSpendFen, 7);
  assert.equal(next.activeSession.canConfirmFirstDaySpend, false);
  assert.equal(next.activeSession.firstDaySpendConfirmed, false);
});

test('停耗满十分钟即时待确认，共用账本视图，首笔恢复消耗仍计入下一场', t => {
  const {ledger, go, open, close} = fixture(t);
  const {id} = ledger.save({name: '待确认下播', accounts: [a]});
  const from = time('09:00'), quietSince = from + minute;
  function take(at, spend) {
    go(at);
    ledger.record(apiFrame(a, at, spend), spendStartFor(id));
  }
  take(from, 1000);
  take(quietSince, 1010);
  const initial = ledger.get(id);
  for (let m = 1; m <= 9; m++) take(quietSince + m * minute, 1010);
  const tenMinutes = quietSince + 10 * minute;
  take(tenMinutes - 1000, 1010);
  assert.equal(ledger.get(id).activeSession.spendIdle, null);
  go(tenMinutes);
  assert.equal(ledger.get(id).activeSession.spendIdle, null);

  take(tenMinutes, 1010);
  const pending = {status: 'pending_end', from: quietSince, through: tenMinutes};
  const view = ledger.get(id);
  assert.equal(view.activeSession.id, initial.activeSession.id);
  assert.equal(view.activeSession.endedAt, null);
  assert.equal(view.revision, initial.revision);
  assert.equal(view.metrics.sessionSpendFen, initial.metrics.sessionSpendFen);
  assert.deepEqual(view.history, []);
  assert.deepEqual(view.activeSession.spendIdle, pending);
  assert.deepEqual(ledger.get(id, {historyLimit: 0}).activeSession.spendIdle, pending);
  assert.deepEqual(ledger.list({historyLimit: 0})[0].activeSession.spendIdle, pending);
  assert.deepEqual(ledger.roster()[0].activeSession.spendIdle, pending);

  close(ledger);
  const reopened = open(false);
  assert.deepEqual(reopened.get(id).activeSession.spendIdle, pending);
  go(tenMinutes + 6 * minute + 1);
  assert.equal(reopened.get(id).activeSession.spendIdle, null);
  assert.deepEqual(reopened.history({id}).sessions, []);
  const resumedAt = tenMinutes + 7 * minute;
  go(resumedAt);
  reopened.record(apiFrame(a, resumedAt, 1017), spendStartFor(id));
  const next = reopened.get(id);
  assert.equal(next.activeSession.spendIdle, null);
  assert.equal(next.metrics.sessionSpendFen, 7);
  assert.deepEqual(next.history.map(show => [show.id, show.endedAt, show.metrics.sessionSpendFen]),
    [[initial.activeSession.id, quietSince, 10]]);
  assert.equal(Object.hasOwn(next.history[0], 'spendIdle'), false);
});

test('待确认使用多户两版日报的共同观测时点，单版缺数和漏轮后重新累计', t => {
  const {ledger, go} = fixture(t);
  const {id, revision} = ledger.save({name: '错开轮询', accounts: [a, b]});
  const from = time('09:00');
  go(from);
  const started = ledger.start({id, revision});
  function take(account, m, {missing = false} = {}) {
    const sampledAt = from + m * minute + (account === a ? 0 : 10_000);
    const firstAt = sampledAt + (account === a ? 1000 : 3000);
    const secondAt = sampledAt + (account === a ? 5000 : 8000);
    const completedAt = secondAt + 4000;
    const frame = apiFrame(account, firstAt, 1000, {sampledAt, completedAt, marketing: missing ? null : 2000});
    if (frame.editionReports.marketing) frame.editionReports.marketing.dailyReadAt = secondAt;
    go(completedAt);
    ledger.record(frame, spendStartFor(id));
  }
  const status = () => ledger.get(id, {historyLimit: 0}).activeSession.spendIdle;
  for (let m = 0; m <= 10; m++) { take(a, m); take(b, m); }
  assert.equal(status(), null);
  take(a, 11);
  assert.equal(status(), null);
  take(b, 11);
  assert.deepEqual(status(), {status: 'pending_end', from: from + 18_000, through: from + 11 * minute + 1000});

  take(a, 12);
  take(b, 12, {missing: true});
  assert.equal(status(), null);
  for (let m = 13; m <= 23; m++) { take(a, m); take(b, m); }
  assert.equal(status(), null);
  take(a, 24);
  take(b, 24);
  assert.equal(status().from, from + 13 * minute + 18_000);

  take(a, 25);
  take(a, 26);
  take(b, 26);
  assert.equal(status(), null);
  const view = ledger.get(id);
  assert.equal(view.activeSession.id, started.activeSession.id);
  assert.deepEqual(view.history, []);
});

test('断采通知、日报冲突与北京时间换日撤回待确认，人工下播保留点击边界', t => {
  const {ledger, go, open} = fixture(t);
  const reader = open(false);
  const {id, revision} = ledger.save({name: '采样中断', accounts: [a]});
  const from = time('23:20');
  go(from);
  const started = ledger.start({id, revision});
  function take(m, spend = 1000, monitored = true) {
    const at = from + m * minute;
    ledger.record(apiFrame(a, at, spend), monitored ? spendStartFor(id) : undefined);
  }
  function plateau(first, last) {
    for (let m = first; m <= last; m++) {
      go(from + m * minute);
      take(m);
    }
  }
  const status = () => reader.roster()[0].activeSession.spendIdle;
  plateau(0, 10);
  assert.equal(status().from, from);
  ledger.recordApiGap(a, from + 10 * minute);
  assert.equal(status(), null);
  plateau(11, 21);
  assert.equal(status().from, from + 11 * minute);

  take(16, 1001, false);
  assert.equal(status(), null);
  plateau(22, 39);
  assert.equal(status().through, time('23:59'));
  const midnight = time('00:00', '2026-12-09');
  go(midnight);
  assert.equal(status(), null);
  take(40, 0);
  assert.equal(status(), null);
  const ended = closeSession(ledger, ledger.get(id));
  assert.equal(ended.activeSession, null);
  assert.deepEqual(ended.history.map(show => [show.id, show.endedAt]), [[started.activeSession.id, midnight]]);
});

test('首场确认尊重 API 缺失、同戳冲突和跨日边界', t => {
  const {ledger, go, open} = fixture(t);
  const serving = open(false);
  const {id, revision} = ledger.save({name: '跨日首场', accounts: [a]});
  const at = time('23:57');
  go(at);
  const active = ledger.start({id, revision});
  ledger.record(browserFrame(a, at, 2_000, 9));
  const confirmed = serving.confirmFirstDaySpend({id, revision: active.revision, sessionId: active.activeSession.id});
  assert.equal(confirmed.metrics.sessionSpendFen, null);
  go(at + minute);
  ledger.record(browserFrame(a, at + minute, 2_230, 11));
  ledger.record(apiFrame(a, at + minute, 1_200, {marketing: null}));
  const partial = serving.get(id).metrics;
  assert.equal(partial.sessionSpendFen, 1200);
  assert.ok(partial.issues.includes('missing_spend'));
  go(at + 2 * minute);
  ledger.record(apiFrame(a, at + 2 * minute, 1_210, {marketing: null}));
  ledger.record(apiFrame(a, at + 2 * minute, 1_212, {marketing: null}));
  assert.equal(serving.get(id).metrics.sessionSpendFen, 1200);
  assert.ok(serving.get(id).metrics.issues.includes('conflicting_observation'));
  go(at + 3 * minute);
  ledger.record(apiFrame(a, at + 3 * minute, 20));
  go(at + 4 * minute);
  ledger.record(apiFrame(a, at + 4 * minute, 25));
  assert.equal(serving.get(id).metrics.sessionSpendFen, 1205);
});

test('同日跨主播换绑或事后发现前场时不归入整日消耗', t => {
  const {ledger, go} = fixture(t);
  const old = ledger.save({name: '原主播', accounts: [a, b]});
  go(time('09:00'));
  ledger.save({id: old.id, revision: old.revision, name: old.name, accounts: [b]});
  const row = ledger.save({name: '新主播', accounts: [a]});
  const active = ledger.start({id: row.id, revision: row.revision});
  assert.equal(active.activeSession.canConfirmFirstDaySpend, false);
  assert.throws(() => ledger.confirmFirstDaySpend({id: row.id, revision: active.revision, sessionId: active.activeSession.id}), {status: 409});
  const other = ledger.start({id: old.id, revision: ledger.get(old.id).revision});
  const confirmed = ledger.confirmFirstDaySpend({id: old.id, sessionId: other.activeSession.id, revision: other.revision});
  go(time('09:01'));
  ledger.record(apiFrame(b, time('09:01'), 500));
  assert.equal(ledger.get(old.id).metrics.sessionSpendFen, 500);
  const revised = ledger.recordEndedSession({id: old.id, revision: confirmed.revision, platformSessionId: 'earlier-show',
    startedAt: time('08:56'), endedAt: time('08:58')});
  assert.equal(revised.activeSession.firstDaySpendConfirmed, false);
  assert.equal(revised.activeSession.canConfirmFirstDaySpend, false);
  assert.equal(revised.metrics.sessionSpendFen, null);
});

test('采集连续性标识变化会重新计时，已证实的停耗能接住长断档后的首差', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '重启与缺数', accounts: [a]});
  const option = spendStartFor(id), from = time('09:00');
  const take = (m, total, epoch) => {
    const at = from + m * minute;
    go(at);
    return ledger.record({...apiFrame(a, at, total),
      collector: {storeId: 'fixture', bindingId: 'same-binding', sequence: m + 1},
      captureContinuityId: epoch}, option);
  };
  take(0, 100, 'before');
  for (let m = 1; m <= 12; m++) take(m, 110, m < 7 ? 'before' : 'after');
  take(13, 112, 'after');
  assert.equal(ledger.get(id).history.length, 0);
  for (let m = 14; m <= 23; m++) take(m, 112, 'after');
  ledger.recordApiGap(a, from + 23 * minute);
  // The gap starts after the valid 23rd-minute reading. Its receipt must survive.
  take(180, 119, 'recovered');
  const result = ledger.get(id);
  assert.deepEqual(result.history.map(s => s.metrics.sessionSpendFen), [12]);
  assert.equal(result.metrics.sessionSpendFen, 7);
  assert.ok(result.metrics.issues.includes('observation_gap'));
});

test('历史回放里的同戳冲突撤销该户尚未用于分场的停耗证据', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '更正停耗', accounts: [a, b]});
  const option = spendStartFor(id), from = time('09:00');
  go(from + 15 * minute);
  for (let m = 0; m <= 14; m++) ledger.record(apiFrame(a, from + m * minute, m ? 110 : 100), option);
  ledger.record(apiFrame(a, from + 6 * minute, 111));
  for (let m = 0; m <= 14; m++) ledger.record(apiFrame(b, from + m * minute, m === 14 ? 101 : 100), option);
  assert.equal(ledger.get(id).history.length, 0);
});

test('日报当日回调后可以重新确认停耗，反弹部分不会计进下一场', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '日报回补', accounts: [a]});
  const option = spendStartFor(id), from = time('09:00');
  function take(m, spend) {
    go(from + m * minute);
    ledger.record(apiFrame(a, from + m * minute, spend), option);
  }
  take(0, 490);
  take(1, 500);
  const first = ledger.get(id).activeSession.id;
  take(2, 400);
  for (let m = 3; m <= 13; m++) take(m, 400);
  take(14, 499);
  assert.equal(ledger.get(id).activeSession.id, first);
  take(15, 507);
  const next = ledger.get(id);
  assert.equal(next.history[0].id, first);
  assert.equal(next.metrics.sessionSpendFen, 7);
  assert.equal(ledger.intervals({id, sessionId: next.activeSession.id, ...a, edition: 'standard', source: api}).intervals[0].spendFen, 7);
});

test('消耗开场包含耗时采样的首段差额，重送和跨下播读数不会再开一场', t => {
  const {ledger, open, go} = fixture(t);
  const {id} = ledger.save({name: '两场', accounts: [a], platformAnchorId: 'room-two-shows'});
  const options = spendStartFor(id), at = time('09:00');
  function capture(offset, spend) {
    const sampledAt = at + offset * minute;
    go(sampledAt + 15_000);
    const frame = apiFrame(a, sampledAt + 5_000, spend, {sampledAt, completedAt: sampledAt + 15_000});
    assert.equal(ledger.record(frame, options), true);
    return frame;
  }
  capture(0, 11_000);
  assert.equal(ledger.get(id).activeSession, null);
  const trigger = capture(1, 11_025);
  const live = ledger.get(id);
  assert.equal(live.metrics.sessionSpendFen, 25);
  const peer = open();
  assert.equal(peer.record(trigger, options), false);
  assert.equal(peer.get(id).activeSession.id, live.activeSession.id);
  go(at + minute + 30_000);
  closeSession(ledger, live);
  capture(2, 11_200);
  assert.equal(ledger.get(id).activeSession, null);
  capture(3, 11_240);
  const next = ledger.get(id);
  assert.notEqual(next.activeSession.id, live.activeSession.id);
  assert.equal(next.metrics.sessionSpendFen, 40);
  assert.equal(next.history[0].metrics.sessionSpendFen, 25);
});

test('消耗开场逐版比较北京时间当日累计，前一日和另一版都不能作基线', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '午夜', accounts: [a]});
  const options = spendStartFor(id), at = time('23:59');
  go(at);
  ledger.record(apiFrame(a, at, 8, {marketing: null}), options);
  go(at + minute);
  ledger.record(apiFrame(a, at + minute, 20, {marketing: null}), options);
  go(at + 2 * minute);
  ledger.record(apiFrame(a, at + 2 * minute, 20, {marketing: 500}), options);
  assert.equal(ledger.get(id).activeSession, null);
  go(at + 3 * minute);
  ledger.record(apiFrame(a, at + 3 * minute, 20, {marketing: 501}), options);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 1);
});

test('下播后两版同时增长，跨场的一版不阻止另一版的有效增量开场', t => {
  const {ledger, go} = fixture(t);
  const anchor = ledger.save({name: '轮换', accounts: [a]});
  const options = spendStartFor(anchor.id), at = time('10:00');
  go(at);
  const live = ledger.start({id: anchor.id, revision: anchor.revision});
  ledger.record(apiFrame(a, at, 400, {marketing: 900}), options);
  go(at + 30_000);
  closeSession(ledger, live);
  go(at + minute);
  ledger.record(apiFrame(a, at + minute, null, {marketing: 905}), options);
  go(at + 2 * minute);
  ledger.record(apiFrame(a, at + 2 * minute, 430, {marketing: 913}), options);
  assert.equal(ledger.get(anchor.id).metrics.sessionSpendFen, 8);
});

test('消耗开场排除累计回退后的反弹以及同戳冲突，乱序补入历史增长仅用于记账', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '更正', accounts: [a, b]});
  const options = spendStartFor(id);
  const at = time('09:00');
  go(at + 4 * minute);
  for (const [offset, spend] of [[0, 500], [1, 400], [2, 500]]) {
    ledger.record(apiFrame(a, at + offset * minute, spend), options);
  }
  // The latest reading arrived first. An older observation cannot start a live session.
  for (const [offset, spend] of [[3, 500], [0, 100], [1, 200], [3, 510], [4, 550]]) {
    ledger.record(apiFrame(b, at + offset * minute, spend), options);
  }
  assert.equal(ledger.get(id).activeSession, null);
});

test('改绑后只用新主播自己的基线，解绑前的延迟帧不得为任何一方开场', t => {
  const {ledger, go} = fixture(t);
  const former = ledger.save({name: '上一位', accounts: [a]});
  const next = ledger.save({name: '接班', accounts: []});
  const options = spendStartFor(next.id), at = time('10:00');
  go(at);
  ledger.record(apiFrame(a, at, 150), spendStartFor(former.id));
  go(at + 2 * minute);
  ledger.save({...former, accounts: []});
  ledger.save({...next, accounts: [a]});
  ledger.record(apiFrame(a, at + minute, 240), options);
  go(at + 3 * minute);
  ledger.record(apiFrame(a, at + 3 * minute, 370), options);
  assert.equal(ledger.get(former.id).activeSession, null);
  assert.equal(ledger.get(next.id).activeSession, null);
  go(at + 4 * minute);
  ledger.record(apiFrame(a, at + 4 * minute, 420), options);
  assert.equal(ledger.get(next.id).metrics.sessionSpendFen, 50);
});

test('消耗筛选仅累计同口径已见的项目，空名单保留未知，场次消耗优先使用账户日报', t => {
  const {ledger, go} = fixture(t);
  let anchor = ledger.save({name: '甲', accounts: [a]});
  const at = time('09:00');
  go(at);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  const scope = {id: anchor.id, sessionId: anchor.activeSession.id, ...a};
  ledger.record(browserFrame(a, at, 100, 3));
  function filtered(offset, spend, paid) {
    const when = at + offset * minute;
    go(when);
    const frame = browserFrame(a, when, spend, paid);
    for (const group of Object.values(frame.browserEditions)) group.spendFilterMinFen = 10;
    return ledger.record(frame);
  }
  assert.equal(filtered(0, 100, 3), false); // The platform timestamp stayed the same across the scope change.
  filtered(1, 200, 4);
  assert.equal(ledger.get(anchor.id).metrics.sessionPaid, null);
  ledger.record(apiFrame(a, at + minute, 800));
  filtered(2, 240, 6);
  ledger.record(apiFrame(a, at + 2 * minute, 920));
  const metrics = ledger.get(anchor.id).metrics;
  assert.equal(metrics.sessionSpendFen, 120);
  assert.equal(metrics.sessionPaid, 2);
  assert.equal(metrics.costPerOrderFen, null);
  assert.equal(metrics.sessionPartial, true);
  assert.ok(metrics.issues.includes('filtered_browser_list'));
  assert.ok(!metrics.issues.includes('conflicting_observation'));
  for (const adIdOrAll of [undefined, adId]) {
    const rows = ledger.intervals({...scope, edition: 'standard', adId: adIdOrAll}).intervals;
    assert.deepEqual(rows.map(r => [r.spendFen, r.paid, r.partial]), [[40, 2, true], [null, null, true]]);
  }
  const empty = ledger.intervals({...scope, edition: 'marketing'}).intervals;
  assert.ok(empty.length);
  assert.ok(empty.every(r => r.spendFen === null && r.paid === null && r.partial));
  const [observed] = ledger.getSession(scope).accounts[0].ads;
  assert.deepEqual([observed.spendFen, observed.paid, observed.partial], [40, 2, true]);
});

test('达到 10 分的首次浏览器观察可见，原列表的零值不会跨筛选口径推算起点', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '甲', accounts: [a]});
  const at = time('09:00');
  go(at);
  ledger.record(browserFrame(a, at, 0, 0));
  go(at + minute);
  const frame = browserFrame(a, at + minute, 10, 0);
  frame.browserEditions.standard.spendFilterMinFen = 10;
  ledger.record(frame);
  assert.deepEqual(ledger.get(id, {spendActivity: true}).spendActivity,
    [{...a, observedAt: at + minute, previousZeroAt: null, edition: 'standard', source: browser}]);
});

test('同广告上下午复用，场间消耗只进今日，待核归因不会变成第二场的订单', t => {
  const {ledger, go} = fixture(t);
  let anchor = ledger.save({name: '甲', accounts: [a]});
  const morning = time('09:00'), afternoon = time('14:00');
  go(morning);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  const morningId = anchor.activeSession.id;
  both(ledger, a, morning, 50_000, 4);
  go(morning + minute);
  both(ledger, a, morning + minute, 90_000, 8);
  anchor = closeSession(ledger, anchor);
  assert.equal(anchor.history[0].metrics.sessionSpendFen, 40_000);
  assert.equal(anchor.history[0].metrics.sessionPaid, 4);
  assert.equal(anchor.history[0].metrics.costPerOrderFen, 10_000);
  assert.deepEqual(anchor.history[0].accounts, [a]);
  go(afternoon);
  both(ledger, a, afternoon, 100_000, 9);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  const afternoonId = anchor.activeSession.id;
  go(afternoon + minute);
  both(ledger, a, afternoon + minute, 145_000, 13);
  anchor = closeSession(ledger, anchor);
  assert.equal(anchor.metrics.todaySpendFen, 145_000);
  assert.deepEqual(anchor.metrics.sources.todaySpend, [api]);
  assert.equal(anchor.history[0].metrics.sessionSpendFen, 45_000);
  assert.equal(anchor.history[0].metrics.sessionPaid, null);
  assert.equal(anchor.history[0].metrics.pendingPaid, 4);
  assert.equal(anchor.history[0].metrics.costPerOrderFen, null);
  assert.equal(anchor.history[0].metrics.observedPaid, 4);
  assert.equal(anchor.history[0].metrics.windowSpendFen, 45_000);
  assert.equal(anchor.history[0].metrics.windowCostPerOrderFen, 11_250);
  assert.ok(anchor.history[0].metrics.issues.includes('unassigned_paid'));
  assert.equal(anchor.history[1].id, morningId);
  assert.equal(anchor.history[1].metrics.sessionSpendFen, 40_000);
  const detail = ledger.getSession({id: anchor.id, sessionId: afternoonId});
  const [ad] = detail.accounts[0].ads;
  assert.equal(ad.id, adId);
  assert.equal(ad.spendFen, 45_000);
  assert.equal(ad.paid, null);
  assert.equal(ad.pendingPaid, 4);
  assert.equal(ad.observedPaid, 4);
  assert.equal(detail.accounts[0].metrics.sessionSpendFen, 45_000);
  const params = {id: anchor.id, sessionId: afternoonId, ...a, edition: 'standard', adId};
  assert.deepEqual(ledger.intervals(params).intervals.map(i => [i.spendFen, i.paid, i.observedPaid]), [[45_000, null, 4]]);
  assert.deepEqual(ledger.intervals({...params, source: api}).intervals.map(i => [i.spendFen, i.paid]), [[45_000, null]]);
});

test('多户先汇总分子和分母，缺户成本留空，实测零与缺失区分', t => {
  const {ledger, go} = fixture(t);
  const start = time('11:00');
  let anchor = ledger.save({name: '多户', accounts: [a, b]});
  go(start);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  both(ledger, a, start, 1000, 10);
  go(start + minute);
  both(ledger, a, start + minute, 1099, 10);
  const missing = ledger.get(anchor.id).metrics;
  assert.equal(missing.sessionPaid, null);
  assert.equal(missing.costPerOrderFen, null);
  assert.equal(missing.observedPaid, null);
  assert.equal(missing.windowCostPerOrderFen, null);
  assert.equal(missing.sessionSpendFen, 99);
  assert.equal(missing.partial, true);
  both(ledger, b, start, 2000, 20);
  both(ledger, b, start + minute, 2000, 20);
  const zero = ledger.get(anchor.id).metrics;
  assert.equal(zero.sessionPaid, 0);
  assert.equal(zero.costPerOrderFen, null);
  go(start + 2 * minute);
  both(ledger, a, start + 2 * minute, 1300, 11);
  both(ledger, b, start + 2 * minute, 2500, 23);
  const total = ledger.get(anchor.id).metrics;
  assert.equal(total.sessionSpendFen, 800);
  assert.equal(total.sessionPaid, 4);
  assert.equal(total.costPerOrderFen, 200);
  assert.equal(total.todaySpendFen, 3800);
  assert.deepEqual(total.sources.sessionPaid, [browser]);
  assert.deepEqual(total.sources.sessionSpend, [browser]);
});

test('可信下播迟到时按真实时间切边，跨开播采集、跨下播延迟、乱序重放均独立处理', t => {
  const {ledger, go} = fixture(t);
  const from = time('09:30');
  let anchor = ledger.save({name: '有可信场次', accounts: [a], platformAnchorId: 'room-x'});
  go(from + 3 * minute);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision, startedAt: from, platformSessionId: 'live-1',
    openingProjects: [{...a, projectIds: [adId]}]});
  const sid = anchor.activeSession.id;
  const before = browserFrame(a, from + 1, 0, 0, {sampledAt: from - 1, capturedAt: from + 1000});
  const usable = browserFrame(a, from + 30_000, 1000, 3);
  const endReading = browserFrame(a, from + minute, 1200, 4);
  const after = browserFrame(a, from + 2 * minute, 9500, 30, {sampledAt: from + minute, capturedAt: from + 3 * minute});
  for (const frame of [before, usable, after]) assert.equal(ledger.record(frame), true);
  assert.equal(ledger.get(anchor.id).metrics.sessionSpendFen, 8500);
  anchor = ledger.end({id: anchor.id, sessionId: sid, revision: anchor.revision, platformSessionId: 'live-1', endedAt: from + minute});
  assert.equal(anchor.history[0].metrics.sessionSpendFen, null);
  assert.equal(ledger.record(endReading), true);
  assert.equal(ledger.record(endReading), false);
  assert.equal(ledger.get(anchor.id).history[0].metrics.sessionSpendFen, 200);
  assert.equal(ledger.get(anchor.id).history[0].metrics.sessionPaid, 1);
  assert.equal(ledger.get(anchor.id).history[0].metrics.partial, true);
  assert.deepEqual(ledger.getOpening(anchor.id), []);
  assert.equal(ledger.start({id: anchor.id, revision: anchor.revision, startedAt: from, platformSessionId: 'live-1'}).activeSession, null);
});

test('补登下播按实际边界记账，校验身份及时间，跨连接只接受原请求重送', t => {
  const {ledger, open, go} = fixture(t);
  const {id, revision} = ledger.save({name: '补登下播', accounts: [a]});
  const other = ledger.save({name: '其他主播', accounts: [b]});
  const from = time('09:30'), manualEndedAt = from + minute, clickedAt = from + 3 * minute;
  go(from);
  const live = ledger.start({id, revision});
  go(clickedAt);
  both(ledger, a, from, 500, 1);
  both(ledger, a, manualEndedAt, 575, 2);
  both(ledger, a, from + 2 * minute, 720, 4);
  const command = {id, revision: live.revision, sessionId: live.activeSession.id};
  const request = {...command, manualEndedAt};
  for (const invalid of [from - 1, clickedAt + 1, null, String(manualEndedAt), manualEndedAt + 0.5]) {
    assert.throws(() => ledger.end({...request, manualEndedAt: invalid}), {status: 400});
  }
  assert.throws(() => ledger.end({...request, revision}), {status: 409});
  assert.throws(() => ledger.end({...request, id: other.id, revision: other.revision}), {status: 404});
  assert.throws(() => ledger.end({...request, endedAt: manualEndedAt}), {status: 400});
  assert.throws(() => ledger.end({...request, platformSessionId: null}), {status: 400});
  assert.throws(() => ledger.end({...request, endedAt: manualEndedAt, platformSessionId: 'live-1'}), {status: 400});
  assert.throws(() => ledger.end({...command, endedAt: manualEndedAt}), {status: 400});
  assert.throws(() => ledger.end({...command, platformSessionId: 'live-1'}), {status: 400});
  assert.equal(ledger.get(id).activeSession.id, command.sessionId);

  const ended = ledger.end(request);
  assert.equal(ended.activeSession, null);
  assert.equal(ended.history[0].id, command.sessionId);
  assert.equal(ended.history[0].endedAt, manualEndedAt);
  assert.equal(ended.history[0].metrics.sessionSpendFen, 75);
  assert.equal(ended.metrics.todaySpendFen, 720);
  const peer = open();
  assert.equal(peer.end(request).revision, ended.revision);
  assert.throws(() => peer.end({...request, manualEndedAt: manualEndedAt + 1}), {status: 409});
  assert.throws(() => peer.end(command), {status: 409});

  const next = peer.start({id, revision: ended.revision});
  go(clickedAt + minute);
  assert.equal(ledger.end(request).activeSession.id, next.activeSession.id);
  assert.equal(ledger.get(id).revision, next.revision);
  const nextEnded = peer.end({id, revision: next.revision, sessionId: next.activeSession.id});
  assert.equal(nextEnded.history[0].endedAt, clickedAt + minute);
});

test('平台可以修正已关联场次的补登时间，重送仍按最初提交的时间核对', t => {
  const {ledger, open, close, go} = fixture(t);
  const {id, revision} = ledger.save({name: '平台修正补登时间', accounts: [a], platformAnchorId: 'room-x'});
  const from = time('09:30'), platformSessionId = 'already-linked-live';
  go(from + 3 * minute);
  const live = ledger.start({id, revision, startedAt: from, platformSessionId});
  const request = {id, revision: live.revision, sessionId: live.activeSession.id, manualEndedAt: from + minute};
  const manuallyEnded = ledger.end(request);
  const platformEnd = {id, revision: manuallyEnded.revision, platformSessionId, startedAt: from, endedAt: from + 2 * minute};
  const confirmed = ledger.recordEndedSession(platformEnd);
  assert.equal(confirmed.history[0].endedAt, platformEnd.endedAt);
  assert.equal(confirmed.history[0].id, request.sessionId);
  assert.equal(confirmed.history[0].metrics.issues.includes('conflicting_live_boundary'), false);

  close(ledger);
  const reopened = open();
  assert.equal(reopened.end(request).history[0].endedAt, platformEnd.endedAt);
  assert.throws(() => reopened.end({...request, manualEndedAt: platformEnd.endedAt}), {status: 409});
  const conflict = reopened.recordEndedSession({...platformEnd, endedAt: platformEnd.endedAt + 1});
  assert.equal(conflict.history[0].endedAt, platformEnd.endedAt);
  assert.ok(conflict.history[0].metrics.issues.includes('conflicting_live_boundary'));
});

test('旧账本升级后保留按点击时间下播的历史和重送规则', t => {
  const {directory, ledger, close, open, go} = fixture(t);
  const {id, revision} = ledger.save({name: '历史人工下播', accounts: [a]});
  const from = time('09:30');
  go(from);
  const live = ledger.start({id, revision});
  go(from + minute);
  const ended = closeSession(ledger, live);
  close(ledger);
  const oldDb = new DatabaseSync(join(directory, 'anchor-ledger.sqlite3'));
  try { oldDb.exec('ALTER TABLE anchor_sessions DROP COLUMN manual_ended_at'); }
  finally { oldDb.close(); }

  const migrated = open();
  const retry = {id, revision: live.revision, sessionId: live.activeSession.id};
  assert.equal(migrated.end(retry).revision, ended.revision);
  assert.equal(migrated.get(id).history[0].endedAt, from + minute);
  assert.throws(() => migrated.end({...retry, manualEndedAt: from + minute}), {status: 409});
  const next = migrated.start({id, revision: ended.revision});
  go(from + 2 * minute);
  const updated = migrated.end({id, revision: next.revision, sessionId: next.activeSession.id, manualEndedAt: next.activeSession.startedAt});
  assert.equal(updated.history[0].endedAt, next.activeSession.startedAt);
});

test('旧账本中已改名的在播场次补用新订单名，已下播场次保留历史名', t => {
  const {ledger, directory, open, go} = fixture(t);
  const anchor = ledger.save({name: '开播名', accounts: [a]});
  const first = ledger.start(anchor);
  go(time('09:00'));
  const ended = closeSession(ledger, first);
  const second = ledger.start(ended);
  const db = new DatabaseSync(join(directory, 'anchor-ledger.sqlite3'));
  try {
    // Simulate a roster rename already committed by the previous version.
    db.exec('DROP TRIGGER IF EXISTS sync_live_order_anchor_name');
    db.prepare('UPDATE anchors SET name=? WHERE id=?').run('订单名', anchor.id);
  } finally { db.close(); }
  assert.equal(ledger.get(anchor.id).activeSession.orderAnchorName, '开播名');
  const migrated = open().get(anchor.id);
  assert.deepEqual(migrated.activeSession, {...second.activeSession, orderAnchorName: '订单名'});
  assert.equal(migrated.history[0].orderAnchorName, '开播名');
  assert.equal(ledger.get(anchor.id).activeSession.orderAnchorName, '订单名');
});

test('账户归属唯一、开播限制与防重在两个 SQLite 连接间持久生效', t => {
  const {ledger, open, close, go} = fixture(t);
  const peer = open();
  const anchor = ledger.save({name: '原主播', accounts: [a], platformAnchorId: 'platform-1'});
  const next = ledger.save({name: '新主播', accounts: []});
  assert.throws(() => peer.save({...next, accounts: [{...a, company: 'orgbravo'}]}), {status: 409});
  assert.throws(() => peer.save({...next, platformAnchorId: 'platform-1'}), {status: 409});
  assert.deepEqual(ledger.roster()[0].bindings, [{...a, boundAt: time('08:55')}]);
  const at = time('10:00');
  go(at);
  const startInput = {id: anchor.id, revision: anchor.revision, openingProjects: [{...a, projectIds: [adId]}]};
  const live = ledger.start(startInput);
  assert.equal(peer.start(startInput).activeSession.id, live.activeSession.id);
  assert.throws(() => peer.save({...live, accounts: [], name: live.name}), {status: 409});
  assert.throws(() => peer.save({...live, platformAnchorId: null}), {status: 409});
  const renamed = peer.save({...live, name: '更新主播名'});
  assert.throws(() => ledger.save({...live, name: '旧版本编辑'}), {status: 409});
  assert.throws(() => ledger.start({id: next.id, revision: next.revision}), {status: 409});
  both(ledger, a, at, 300, 1);
  go(at + minute);
  both(ledger, a, at + minute, 500, 2);
  const endInput = {id: anchor.id, revision: renamed.revision, sessionId: live.activeSession.id};
  const ended = closeSession(ledger, renamed);
  assert.equal(peer.end(endInput).revision, ended.revision);
  assert.equal(peer.start(startInput).activeSession, null);
  go(at + 2 * minute);
  ledger.save({...ended, accounts: []});
  const rebound = peer.save({...next, accounts: [a]});
  assert.equal(rebound.metrics.todaySpendFen, null);
  const oldFrame = browserFrame(a, at + 30_000, 400, 1);
  assert.equal(peer.record(oldFrame), true);
  assert.equal(peer.record(browserFrame(a, at + 90_000, 601, 5, {capturedAt: at + 2 * minute})), false);
  assert.equal(ledger.get(anchor.id).history[0].metrics.sessionSpendFen, 200);
  assert.equal(ledger.get(next.id).metrics.todaySpendFen, null);
  go(at + 3 * minute);
  both(peer, a, at + 3 * minute, 700, 2);
  go(at + 4 * minute);
  both(peer, a, at + 4 * minute, 800, 2);
  close(peer);
  close(ledger);
  const reopened = open();
  assert.deepEqual(reopened.sessionAccounts({id: anchor.id, sessionId: live.activeSession.id}), [a]);
  assert.equal(reopened.get(next.id).metrics.todaySpendFen, 100);
  assert.deepEqual(reopened.roster().map(row => row.platformAnchorId), ['platform-1', null]);
  assert.throws(() => reopened.getSession({id: next.id, sessionId: live.activeSession.id}), {status: 404});
});

test('新增主播 UUID 跨连接和重启幂等，无户、排序归一、同键冲突各自处理', t => {
  const {ledger, open, close} = fixture(t);
  const peer = open();
  const requestId = '00000000-0000-4000-8000-000000007020';
  const input = {requestId, name: '同一主播', accounts: []};
  const anchor = ledger.save(input);
  assert.equal(peer.save({...input, name: ` ${input.name} `, requestId: requestId.toUpperCase()}).id, anchor.id);
  assert.equal(ledger.list().length, 1);
  assert.throws(() => peer.save({...input, name: '名称不同'}), {status: 409});
  assert.throws(() => peer.save({...input, requestId: 'invalid'}), {status: 400});
  const other = {requestId: '00000000-0000-4000-8000-000000007021', name: '两户主播', accounts: [a, b]};
  const second = ledger.save(other);
  assert.equal(peer.save({...other, accounts: [b, a]}).id, second.id);
  assert.throws(() => peer.save({...other, accounts: [a]}), {status: 409});
  peer.save({...second, name: '后来改名'});
  close(peer);
  close(ledger);
  const reopened = open();
  assert.equal(reopened.save(other).name, '后来改名');
  assert.equal(reopened.save(input).id, anchor.id);
  assert.equal(reopened.list().length, 2);
});

test('两个同时写入的工作线程对同一新增请求只提交一位主播', async t => {
  const {directory, ledger} = fixture(t);
  const input = {requestId: '00000000-0000-4000-8000-000000007022', name: '并发主播', accounts: [a]};
  const workerConfig = {directory, input, moduleUrl: new URL('../src/simple/anchor-ledger.mjs', import.meta.url).href};
  const workers = Array.from({length: 2}, () => new Worker(`
    const {parentPort, workerData} = require('node:worker_threads');
    import(workerData.moduleUrl).then(({createAnchorLedger}) => {
      const ledger = createAnchorLedger({directory: workerData.directory});
      parentPort.once('message', () => {
        const id = ledger.save(workerData.input).id;
        ledger.close();
        parentPort.postMessage(id);
      });
      parentPort.postMessage('ready');
    });`, {eval: true, workerData: workerConfig}));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const outcomes = workers.map(worker => once(worker, 'message'));
    for (const worker of workers) worker.postMessage('write');
    const [[first], [second]] = await Promise.all(outcomes);
    assert.equal(first, second);
    assert.deepEqual(ledger.roster().map(row => row.id), [first]);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

test('同日回退和同戳冲突停止计该口径，跨北京时间午夜重新起算', t => {
  const {ledger, go} = fixture(t);
  const from = time('23:56');
  let anchor = ledger.save({name: '跨日', accounts: [a]});
  go(from);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  go(from + 5 * minute);
  for (const [i, spend, paid] of [[0, 2000, 20], [1, 2500, 21], [2, 2400, 19], [3, 2600, 22], [4, 10, 1], [5, 40, 2]]) {
    both(ledger, a, from + i * minute, spend, paid);
  }
  let result = ledger.get(anchor.id).metrics;
  assert.equal(result.sessionSpendFen, 530);
  assert.equal(result.sessionPaid, 2);
  assert.equal(result.costPerOrderFen, null);
  assert.equal(result.todaySpendFen, 40);
  assert.ok(result.issues.includes('counter_rollback'));
  assert.equal(ledger.record(browserFrame(a, from + 5 * minute, 0, 1)), true);
  assert.equal(ledger.record(browserFrame(a, from + 5 * minute, 0, 1)), false);
  result = ledger.get(anchor.id).metrics;
  assert.equal(result.sessionSpendFen, 530);
  assert.equal(result.sessionPaid, 1);
  assert.ok(result.issues.includes('conflicting_observation'));
});

test('仅日报回放时拒绝跨日请求和未来帧，平台转化始终不参与归因分母', t => {
  const {ledger, go} = fixture(t);
  const from = time('23:59');
  let anchor = ledger.save({name: '日报', accounts: [a]});
  go(from);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  assert.equal(ledger.record(apiFrame(a, from + minute, 400)), false);
  go(from + 3 * minute);
  assert.equal(ledger.record(apiFrame(a, from + minute, 400, {sampledAt: from})), false);
  assert.equal(ledger.record(apiFrame(a, from + minute, 0)), true);
  assert.equal(ledger.record(apiFrame(a, from + 2 * minute, 100)), true);
  const result = ledger.get(anchor.id).metrics;
  assert.equal(result.todaySpendFen, 100);
  assert.equal(result.sessionSpendFen, 100);
  assert.equal(result.sessionPaid, null);
  assert.equal(result.costPerOrderFen, null);
});

test('场前已见同日计数回退时，回升的累计值不污染场内消耗或观测归因', t => {
  const {ledger, go} = fixture(t);
  const at = time('13:00');
  let anchor = ledger.save({name: '晚到更正', accounts: [a]});
  go(at);
  both(ledger, a, at - 2 * minute, 1100, 19);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  both(ledger, a, at, 1100, 19);
  go(at + minute);
  both(ledger, a, at + minute, 1300, 21);
  assert.equal(ledger.get(anchor.id).metrics.sessionSpendFen, 200);
  both(ledger, a, at - minute, 400, 5);
  const snapshot = ledger.get(anchor.id).metrics;
  assert.equal(snapshot.todaySpendFen, 1300);
  assert.equal(snapshot.sessionSpendFen, null);
  assert.equal(snapshot.observedPaid, null);
  assert.ok(snapshot.issues.includes('counter_rollback'));
  const scope = {id: anchor.id, sessionId: anchor.activeSession.id, ...a, edition: 'standard', adId};
  assert.equal(ledger.intervals(scope).intervals[0].spendFen, null);
  assert.equal(ledger.getSession(scope).accounts[0].ads[0].spendFen, null);
});

test('广告区间按稳定游标翻页，平台时点缺失的列表只支撑今日读数', t => {
  const {ledger, go} = fixture(t);
  const at = time('15:00');
  let anchor = ledger.save({name: '区间查询', accounts: [a]});
  go(at);
  anchor = ledger.start({id: anchor.id, revision: anchor.revision});
  const scope = {id: anchor.id, sessionId: anchor.activeSession.id, ...a, edition: 'standard', adId, limit: 1};
  for (const offset of [0, 1, 2]) {
    go(at + offset * minute);
    const frame = browserFrame(a, at + offset * minute, 4000 + offset * 100, offset);
    assert.equal(ledger.record(frame), true);
  }
  const first = ledger.intervals(scope);
  assert.deepEqual(first.intervals.map(i => [i.from, i.to, i.spendFen]), [[at + minute, at + 2 * minute, 100]]);
  const second = ledger.intervals({...scope, before: first.nextBefore});
  assert.deepEqual(second.intervals.map(i => [i.from, i.to, i.spendFen]), [[at, at + minute, 100]]);
  assert.equal(second.nextBefore, null);
  go(at + 3 * minute);
  assert.equal(ledger.record(browserFrame(a, at + 3 * minute, 10_000, 100, {platformAt: null})), true);
  assert.equal(ledger.get(anchor.id).metrics.todaySpendFen, 10_000);
  assert.equal(ledger.get(anchor.id).metrics.sessionSpendFen, 200);
  assert.equal(ledger.get(anchor.id).metrics.observedPaid, 2);
});

test('可信历史只用当时有效绑定、不会开托管，并按真实开播时间分页', t => {
  const {ledger, go} = fixture(t);
  let anchor = ledger.save({name: '历史', accounts: [a], platformAnchorId: 'history-room'});
  const from = time('11:00');
  go(from + 10 * minute);
  const events = [3, 0, 6].map(offset => ({id: anchor.id, platformSessionId: `ph-${offset}`,
    startedAt: from + offset * minute, endedAt: from + (offset + 1) * minute}));
  for (const event of events) anchor = ledger.recordEndedSession({...event, revision: anchor.revision});
  assert.equal(anchor.activeSession, null);
  assert.deepEqual(ledger.getOpening(anchor.id), []);
  assert.equal(ledger.recordEndedSession({...events[0], revision: 1}).revision, anchor.revision);
  assert.equal(ledger.start({...events[0], revision: 1}).activeSession, null);
  assert.deepEqual(anchor.history.map(s => s.platformSessionId), ['ph-6', 'ph-3', 'ph-0']);
  const page = ledger.history({id: anchor.id, limit: 2});
  assert.deepEqual(page.sessions.map(s => s.platformSessionId), ['ph-6', 'ph-3']);
  assert.deepEqual(ledger.history({id: anchor.id, before: page.nextBefore}).sessions.map(s => s.platformSessionId), ['ph-0']);
  assert.deepEqual(ledger.get(anchor.id, {historyLimit: 0}).history, []);
  assert.throws(() => ledger.recordEndedSession({...events[0], revision: anchor.revision, platformSessionId: 'collides'}), {status: 409});
  const later = ledger.start({id: anchor.id, revision: anchor.revision, platformSessionId: 'current', startedAt: from + 8 * minute});
  const old = anchor.history[1];
  const afterRetry = ledger.end({id: anchor.id, sessionId: old.id, revision: later.revision,
    platformSessionId: old.platformSessionId, endedAt: old.endedAt});
  assert.equal(afterRetry.activeSession.id, later.activeSession.id);
});

test('首笔正消耗按原观察时间处理休眠后的历史回放，并只用同源同版的零值', t => {
  const {ledger, open, close, go} = fixture(t);
  const {id} = ledger.save({name: '观察回放', accounts: [a, b]});
  const activity = value => value.get(id, {historyLimit: 0, spendActivity: true}).spendActivity;
  const at = time('09:00');
  go(time('13:00'));
  assert.equal(ledger.record(apiFrame(a, time('12:00'), 5000)), true);
  assert.equal(ledger.record(apiFrame(b, at, 0, {marketing: null})), true);
  assert.equal(ledger.record(browserFrame(b, at, 0, 0)), true);
  assert.equal(ledger.record(apiFrame(b, at + minute, 0, {marketing: 500})), true);
  assert.deepEqual(activity(ledger), [
    {...a, observedAt: time('12:00'), previousZeroAt: null, edition: 'standard', source: api},
    {...b, observedAt: at + minute, previousZeroAt: null, edition: 'marketing', source: api},
  ]);
  // The API kept sampling while the workstation was off. Replaying newest
  // first must not replace receipt timestamps with the import time.
  close(ledger);
  const restarted = open();
  assert.equal(restarted.record(apiFrame(a, at + 2 * minute, 400)), true);
  assert.equal(restarted.record(apiFrame(a, at, 0)), true);
  assert.equal(restarted.record(apiFrame(a, at + minute, 0)), true);
  assert.equal(restarted.record(apiFrame(a, at + 2 * minute, 400)), false);
  assert.deepEqual(activity(restarted)[0], {...a, observedAt: at + 2 * minute, previousZeroAt: at + minute,
    edition: 'standard', source: api});
  assert.equal(restarted.get(id).activeSession, null);
  assert.ok(!Object.hasOwn(restarted.get(id), 'spendActivity'));
  assert.ok(!Object.hasOwn(restarted.list()[0], 'spendActivity'));
  assert.ok(!Object.hasOwn(restarted.roster()[0], 'spendActivity'));
});

test('首笔正消耗按当前绑定与北京时间当天切断，首帧累计只记录观察时点', t => {
  const {ledger, go} = fixture(t);
  const former = ledger.save({name: '前绑定', accounts: [a]});
  const current = ledger.save({name: '新绑定', accounts: []});
  const at = time('09:00');
  const activity = (id = current.id) => ledger.get(id, {spendActivity: true}).spendActivity;
  go(at + minute);
  assert.equal(ledger.record(apiFrame(a, at, 0)), true);
  assert.equal(ledger.record(apiFrame(a, at + minute, 100)), true);
  go(at + 2 * minute);
  ledger.save({...former, accounts: []});
  ledger.save({...current, accounts: [a]});
  assert.deepEqual(activity(former.id), []);
  assert.deepEqual(activity(), []);
  go(at + 4 * minute);
  assert.equal(ledger.record(apiFrame(a, at + minute + 1, 150)), true);
  assert.equal(ledger.record(browserFrame(a, at + minute, 100, 1, {sampledAt: at + 3 * minute, capturedAt: at + 4 * minute})), false);
  assert.deepEqual(activity(), []);
  const observedAt = at + 3 * minute;
  assert.equal(ledger.record(browserFrame(a, observedAt, 260, 1, {capturedAt: at + 4 * minute})), true);
  assert.deepEqual(activity(), [{...a, observedAt, previousZeroAt: null, edition: 'standard', source: browser}]);
  go(observedAt);
  assert.deepEqual(activity(), [], '采集完成时间尚晚于当前时钟');
  go(time('00:00', '2026-12-09'));
  assert.deepEqual(activity(), []);
  const newDay = time('00:01', '2026-12-09');
  go(newDay);
  assert.equal(ledger.record(apiFrame(a, newDay, 15)), true);
  assert.deepEqual(activity(), [{...a, observedAt: newDay, previousZeroAt: null, edition: 'standard', source: api}]);
});

test('账本排除同戳冲突，无法确认为同口径零值时仍保留正消耗读数', t => {
  const {ledger, go} = fixture(t);
  const {id} = ledger.save({name: '冲突观测', accounts: [a, b]});
  const at = time('10:00');
  go(at + 6 * minute);
  assert.equal(ledger.record(apiFrame(a, at, 0)), true);
  assert.equal(ledger.record(apiFrame(a, at + minute, 110)), true);
  assert.equal(ledger.record(apiFrame(a, at + minute, 115)), true);
  assert.equal(ledger.record(apiFrame(a, at + 2 * minute, 150)), true);
  assert.equal(ledger.record(browserFrame(b, at, 0, 0)), true);
  assert.equal(ledger.record(browserFrame(b, at + 3 * minute, 160, 3, {platformAt: null})), true);
  assert.deepEqual(ledger.get(id, {spendActivity: true}).spendActivity, [
    {...a, observedAt: at + 2 * minute, previousZeroAt: null, edition: 'standard', source: api},
    {...b, observedAt: at + 3 * minute, previousZeroAt: null, edition: 'standard', source: browser},
  ]);
});

test('跨月汇总滚动 31 天，热读仍反映乱序更正、回拨和另一连接的写入', t => {
  const {open, go} = fixture(t);
  const ledger = open(false), peer = open(false);
  const first = time('08:55', '2026-11-01'), dayMs = 24 * 60 * minute;
  const startOf = index => first + index * dayMs;
  go(first);
  const {id, revision} = ledger.save({name: '跨月场', accounts: [a]});
  const active = ledger.start({id, revision});
  for (let i = 0; i < 32; i++) {
    const at = startOf(i);
    go(at + minute);
    assert.equal(ledger.record(apiFrame(a, at, 10)), true);
    assert.equal(ledger.record(apiFrame(a, at + minute, 20)), true);
    const {metrics} = ledger.get(id);
    assert.equal(metrics.sessionSpendFen, Math.min(i + 1, 31) * 10);
    assert.equal(metrics.issues.includes('day_limit'), i === 31);
  }

  const last = startOf(31) + minute;
  go(startOf(30) + minute / 2);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 300);
  go(last);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 310);

  assert.equal(ledger.record(apiFrame(a, first, 11)), true);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 310);
  assert.equal(ledger.record(apiFrame(a, startOf(10) + minute, 19)), true);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 300);
  assert.equal(peer.record(apiFrame(a, startOf(11) + 2 * minute, 24)), true);
  assert.equal(ledger.get(id).metrics.sessionSpendFen, 304);

  const ended = closeSession(ledger, active).history[0];
  assert.equal(ended.metrics.sessionSpendFen, 304);
  assert.equal(peer.record(apiFrame(a, startOf(12) + 2 * minute, 23)), true);
  assert.equal(ledger.history({id}).sessions[0].metrics.sessionSpendFen, 307);
  assert.equal(ledger.getSession({id, sessionId: ended.id}).metrics.sessionSpendFen, 307);
});

test('12 主播各 2 户各 250 轮双源读数后，热刷新、追加和晚到更正保持一致', t => {
  const {ledger, go} = fixture(t);
  const hosts = Array.from({length: 12}, (_, i) => ledger.save({name: `主播 ${i + 1}`,
    accounts: [a, b].map(({company}, j) => ({company, accountId: `${i + 10}${j}123456789123456`}))}));
  const from = time('08:55');
  const accounts = hosts.flatMap(anchor => {
    ledger.start({id: anchor.id, revision: anchor.revision});
    return anchor.accounts;
  });
  for (let i = 0; i < 250; i++) {
    const at = from + i * minute;
    go(at);
    for (const account of accounts) both(ledger, account, at, i * 40, i);
  }
  const at = from + 249 * minute;
  const coldStarted = performance.now();
  assert.equal(ledger.list()[0].metrics.sessionSpendFen, 249 * 80);
  const coldMs = performance.now() - coldStarted;
  const listMs = [], getMs = [];
  for (let i = 0; i < 30; i++) {
    go(at + i);
    const started = performance.now();
    assert.equal(ledger.list().at(-1).metrics.costPerOrderFen, 40);
    listMs.push(performance.now() - started);
    const oneStarted = performance.now();
    assert.equal(ledger.get(hosts[0].id, {historyLimit: 0}).metrics.sessionPaid, 498);
    getMs.push(performance.now() - oneStarted);
  }
  const appendAt = at + minute;
  go(appendAt);
  for (const account of accounts) both(ledger, account, appendAt, 250 * 40, 250);
  const appendedStarted = performance.now();
  assert.equal(ledger.list().at(-1).metrics.sessionSpendFen, 20_000);
  const appendedMs = performance.now() - appendedStarted;
  const olderAt = from + 40 * minute;
  assert.equal(ledger.record(browserFrame(accounts[0], olderAt, 1599, 40)), true);
  const changed = ledger.get(hosts[0].id, {historyLimit: 0});
  assert.ok(changed.metrics.issues.includes('conflicting_observation'));
  assert.equal(changed.metrics.costPerOrderFen, null);
  assert.equal(ledger.get(hosts[1].id, {historyLimit: 0}).metrics.costPerOrderFen, 40);
  const median = values => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)].toFixed(2);
  t.diagnostic(`12 主播 / 24 户 / 12,000 初始采集帧 / 30 次热读中位数：首次 list ${coldMs.toFixed(2)}ms，` +
    `热 list ${median(listMs)}ms，热 get ${median(getMs)}ms，全户各追加两路一帧后 list ${appendedMs.toFixed(2)}ms`);
});
