import test from 'node:test';
import assert from 'node:assert/strict';
import {createAnchorCapture} from '../src/simple/anchor-capture.mjs';

const at = Date.parse('2026-12-08T12:00:00+08:00');
const hot = {company: 'orgalpha', accountId: '300000000000000001'};
const failing = {company: 'orgbravo', accountId: '300000000000000002'};
const healthy = {company: 'orgalpha', accountId: '300000000000000003'};
const rawStandard = Symbol.for('ai-ocean.simple.rawStandard');
const date = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const flush = () => new Promise(resolve => setImmediate(resolve));
const idle = {data: null, error: null, loading: false, updatedAt: null};

function receipt(kind, {company, accountId}, {
  sampledAt = Date.now(), completedAt = Date.now(), ...fields
} = {}) {
  return {source: 'oceanengine-' + kind, company, accountId, statDate: date.format(sampledAt),
    sampledAt, completedAt, collectionStatus: 'ok', ...fields};
}

async function untilReleased(promise, signal) {
  let cancel;
  const aborted = new Promise((resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, {once: true});
  });
  try {
    signal.throwIfAborted();
    await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function fixture(t, {sources, onFrame, now = at, ...options} = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now});
  const accepted = [];
  const capture = createAnchorCapture({
    sources: {captureApi: target => receipt('api', target), captureBrowser: target => receipt('browser', target), ...sources},
    onFrame: onFrame ?? (frame => accepted.push(frame)), ...options,
  });
  t.after(() => capture.close());
  return {capture, accepted, advance: async ms => { t.mock.timers.tick(ms); await flush(); }};
}

test('改主播名只更新后续浏览器取数参数并保留原采集状态，API 请求不携带主播名',async t=>{
  const names=[],apiScopes=[];
  const {capture,advance}=fixture(t,{intervals:{api:10,browser:10},sources:{
    captureApi(target) { apiScopes.push(target);return receipt('api',target); },
    captureBrowser(target) { names.push(target.anchorName);return receipt('browser',target); },
  }});
  const grant={...hot,bindingGeneration:'same-anchor'};
  capture.setAccounts([{...grant,anchorName:' 旧主播 '}]);
  await flush();
  const previous=capture.read(hot);
  capture.setAccounts([{...grant,anchorName:'新主播'}]);
  assert.deepEqual(capture.read(hot),previous);
  await advance(10);
  assert.deepEqual(names,[' 旧主播 ','新主播']);
  assert.equal(apiScopes.length,2);
  assert.ok(apiScopes.every(scope=>!Object.hasOwn(scope,'anchorName') && !Object.hasOwn(scope,'bindingGeneration')));
});

test('智擎版分步回执仅显示给工作台，撤销采集后结束展示',async t=>{
  const running=Promise.withResolvers();
  let report;
  const {capture,accepted}=fixture(t,{apiEnabled:false,sources:{
    async captureBrowser({onSmartRead,signal}){
      report=onSmartRead;
      return untilReleased(running.promise,signal);
    },
  }});
  const binding={...hot,anchorId:'room-a'};
  capture.setAccounts([binding]);
  await flush();
  const frame=receipt('browser',hot,{pendingEdition:'marketing',browserEditions:{standard:{projectCount:1}}});
  report({...frame,accountId:failing.accountId});
  assert.equal(capture.read(hot,{includeProgress:true}).browser.data,null);
  report(frame);
  assert.equal(capture.read(hot,{includeProgress:true}).browser.data,frame);
  assert.equal(capture.read(hot).browser.data,null);
  assert.deepEqual(accepted,[]);
  capture.setAccounts([{...binding,browserEnabled:false}]);
  report(frame);
  assert.equal(capture.read(hot,{includeProgress:true}).browser.data,null);
});

test('标准版占满轮次时限仍展示已读取的智擎数据并标明超时',async t=>{
  const pending=Promise.withResolvers();
  const {capture,advance,accepted}=fixture(t,{apiEnabled:false,timeouts:{browser:50},sources:{
    async captureBrowser({onSmartRead,signal}){
      onSmartRead(receipt('browser',hot,{pendingEdition:'marketing',browserEditions:{standard:{projectCount:2}}}));
      return untilReleased(pending.promise,signal);
    },
  }});
  capture.setAccounts([{...hot,anchorId:'room-a'}]);
  await flush();
  await advance(50);
  const reading=capture.read(hot,{includeProgress:true}).browser;
  assert.equal(reading.loading,false);
  assert.match(reading.error,/时限/u);
  assert.equal(reading.data.browserEditions.standard.projectCount,2);
  assert.equal(reading.data.browserEditions.marketing.status,'error');
  assert.equal(reading.data.pendingEdition,undefined);
  assert.deepEqual(accepted,[]);
});

test('同主播两户共用稳定工作区，另一户仍在采集时仅允许清理旧户空间', async t => {
  const releases = [], reads = [], api = [];
  const {capture} = fixture(t, {sources: {
    captureApi(target) { api.push(target); return receipt('api', target); },
    captureBrowser(target) { reads.push(target); return receipt('browser', target); },
    releaseBrowser(input) { releases.push(input); },
  }});
  const room = {anchorId: 'room-a', anchorName: '主播甲', browserSessionManaged: true};
  capture.setAccounts([{...hot, ...room}, {...healthy, ...room}]);
  await flush();
  assert.deepEqual(reads.map(s => s.anchorId), ['room-a', 'room-a']);
  assert.ok(api.every(s => !Object.hasOwn(s, 'anchorId')));
  capture.setAccounts([{...healthy, ...room}]);
  await flush();
  assert.deepEqual(releases.map(s => [s.anchorId, s.releaseRoom, s.releaseLegacy]), [['room-a', false, true]]);
  // Moving the last account preserves its live account lease and retires the old room.
  capture.setAccounts([{...healthy, ...room, anchorId: 'room-b', anchorName: '主播乙'}]);
  await flush();
  assert.equal(releases.at(-1).releaseLegacy, false);
  assert.equal(releases.at(-1).releaseRoom, true);
  assert.equal(releases.at(-1).anchorId, 'room-a');
  assert.equal(reads.at(-1).anchorId, 'room-b');
});

test('提高浏览器并发后，同房间两户依次取数，另一房间同时取数', async t => {
  const first = Promise.withResolvers(), reads = [];
  const {capture} = fixture(t, {browserConcurrency: 2, sources: {
    async captureBrowser(target) {
      reads.push(target.accountId);
      if (target.accountId === hot.accountId) await first.promise;
      return receipt('browser', target);
    },
  }});
  try {
    capture.setAccounts([{...hot, anchorId: 'a'}, {...healthy, anchorId: 'a'}, {...failing, anchorId: 'b'}]);
    await flush();
    assert.deepEqual(reads, [hot.accountId, failing.accountId]);
    first.resolve();
    await flush();
    assert.deepEqual(reads, [hot.accountId, failing.accountId, healthy.accountId]);
  } finally { first.resolve(); }
});

test('回收期间手动刷新会撤销关闭许可，等原回收退出才读同房间', async t => {
  const settled = Promise.withResolvers(), events = [];
  let first;
  const {capture} = fixture(t, {sources: {
    captureBrowser(target) { events.push('read'); return receipt('browser', target); },
    async releaseBrowser(input) { events.push('release'); if (!first) { first = input; await settled.promise; } },
  }});
  try {
    capture.setAccounts([{...hot, anchorId: 'a', anchorName: '主播', browserSessionManaged: true, browserEnabled: false}]);
    await flush();
    assert.equal(first.canReleaseRoom(), true);
    capture.refresh(hot);
    assert.equal(first.signal.aborted, true);
    assert.equal(first.canReleaseRoom(), false);
    assert.equal(first.canReleaseLegacy(), false);
    assert.deepEqual(events, ['release']);
    settled.resolve();
    await flush();
    assert.deepEqual(events, ['release', 'read', 'release']);
  } finally { settled.resolve(); }
});

test('同一服务内 API 与浏览器独立限并发，热点手动刷新不插队，故障户不拖住其他户', async t => {
  const apiHot = Promise.withResolvers(), browserHot = Promise.withResolvers(), browserFailure = Promise.withResolvers();
  let apiActive = 0, maxApi = 0, browserActive = 0, maxBrowser = 0;
  const apiStarts = [], browserStarts = [];
  const {capture, advance} = fixture(t, {sources: {
    async captureApi(target) {
      apiStarts.push(target.accountId);
      maxApi = Math.max(maxApi, ++apiActive);
      try {
        if (target.accountId === hot.accountId) await untilReleased(apiHot.promise, target.signal);
        return receipt('api', target);
      } finally { apiActive--; }
    },
    async captureBrowser(target) {
      browserStarts.push(target.accountId);
      maxBrowser = Math.max(maxBrowser, ++browserActive);
      try {
        if (target.accountId === hot.accountId && browserStarts.length === 1) {
          await untilReleased(browserHot.promise, target.signal);
        } else if (target.accountId === failing.accountId) {
          await untilReleased(browserFailure.promise, target.signal);
        }
        return receipt('browser', target);
      } finally { browserActive--; }
    },
  }});
  capture.setAccounts([hot, failing, healthy]);
  for (let i = 0; i < 5; i++) capture.refresh(hot);
  await flush();
  const ids = [hot.accountId, failing.accountId, healthy.accountId];
  assert.deepEqual(apiStarts, ids);
  assert.deepEqual(browserStarts, ids.slice(0, 1));
  assert.equal(maxApi, 2);
  assert.equal(capture.read(hot).api.loading, true);
  assert.equal(capture.read(healthy).api.data.accountId, healthy.accountId);
  assert.deepEqual(capture.read(healthy).browser, idle);

  browserHot.resolve();
  await advance(1);
  for (let i = 0; i < 5; i++) capture.refresh(hot);
  await flush();
  assert.deepEqual(browserStarts, ids.slice(0, 2));
  browserFailure.reject(new Error('浏览器连接断开'));
  await flush();
  assert.deepEqual(browserStarts, [...ids, hot.accountId]);
  assert.equal(maxBrowser, 1);
  assert.match(capture.read(failing).browser.error, /连接断开/u);
  assert.equal(capture.read(healthy).browser.data.accountId, healthy.accountId);
  assert.equal(capture.read(failing).api.error, null);
  apiHot.resolve();
});

test('在途轮询之后，同户明确刷新合并为一次恢复意图，API 和全体刷新保持普通读', async t => {
  const background = Promise.withResolvers(), manual = Promise.withResolvers();
  const reads = [], apiFlags = [];
  const {capture, advance} = fixture(t, {intervals: {api: 20, browser: 20}, sources: {
    captureApi(target) {
      apiFlags.push(target.recoverMissingSpace);
      return receipt('api', target);
    },
    async captureBrowser(target) {
      reads.push([target.accountId, target.recoverMissingSpace]);
      if (reads.length === 1) await untilReleased(background.promise, target.signal);
      if (target.recoverMissingSpace) await untilReleased(manual.promise, target.signal);
      return receipt('browser', target);
    },
  }});
  capture.setAccounts([hot, healthy]);
  await flush();
  capture.refresh();
  capture.refresh({...healthy, company: 'orgbravo'});
  capture.refresh(hot);
  capture.refresh(hot);
  assert.deepEqual(reads, [[hot.accountId, undefined]]);
  await advance(1);
  background.resolve();
  await flush();
  assert.deepEqual(reads, [[hot.accountId, undefined], [healthy.accountId, undefined], [hot.accountId, true]]);
  capture.refresh(hot);
  await advance(1);
  manual.resolve();
  await flush();
  await advance(20);
  assert.equal(reads.filter(([, recover]) => recover).length, 1);
  assert.deepEqual(reads.slice(3), [[healthy.accountId, undefined], [hot.accountId, undefined]]);
  assert.ok(apiFlags.length >= 2 && apiFlags.every(value => value === undefined));
});

test('报表分项的 Retry-After 约束全局 API 队列，普通断网只延后故障户且手动刷新遵守退避', async t => {
  const apiStarts = [], browsers = [];
  const {capture, advance} = fixture(t, {apiConcurrency: 1, intervals: {api: 10, browser: 5}, sources: {
    captureApi(target) {
      apiStarts.push(target.accountId);
      if (apiStarts.length === 1) return receipt('api', target, {collectionStatus: 'partial',
        editionReports: {marketing: {errors: {ad: '巨量报表请求过于频繁，请在 2 秒后重试'}}}});
      if (apiStarts.length === 2) throw new Error('网络断开');
      return receipt('api', target);
    },
    captureBrowser(target) {
      browsers.push(target.accountId);
      return receipt('browser', target);
    },
  }});
  capture.setAccounts([hot, failing]);
  await flush();
  assert.equal(capture.read(hot).api.data.collectionStatus, 'partial');
  assert.match(capture.read(hot).api.error, /过于频繁/u);
  assert.deepEqual(apiStarts, [hot.accountId]);
  assert.deepEqual(browsers, [hot.accountId, failing.accountId]);

  await advance(1999);
  capture.refresh();
  await flush();
  assert.deepEqual(apiStarts, [hot.accountId]);
  assert.ok(browsers.length > 2);
  await advance(1);
  assert.deepEqual(apiStarts, [hot.accountId, failing.accountId, hot.accountId]);
  assert.match(capture.read(failing).api.error, /网络断开/u);
  assert.equal(capture.read(hot).api.error, null);
  await advance(19);
  capture.refresh(failing);
  await flush();
  assert.equal(apiStarts.filter(id => id === failing.accountId).length, 1);
  await advance(1);
  assert.equal(apiStarts.filter(id => id === failing.accountId).length, 2);
});

test('两路部分读数自动重采，区分在途断线、全失败回执和同日历史，成功后清除故障', async t => {
  const counts = {api: 0, browser: 0};
  const gaps = [];
  function source(kind, target) {
    const n = ++counts[kind];
    if (n === 2) throw new Error('采集连接断开');
    const report = {rows: [], sampledRows: 0, total: 0, complete: true};
    const apiGroup = n === 3 ? {status: 'error', totals: null, apiReports: {},
      errors: {daily: '日报读取失败', ad: '广告读取失败', material: '素材读取失败'}} : {
      status: n === 1 ? 'partial' : 'ok', totals: {spendFen: 100, impressions: 20, clicks: 2, conversions: 0},
      apiReports: n === 1 ? {ad: report} : {ad: report, material: report}, errors: n === 1 ? {material: '素材读取失败'} : {}};
    const browserGroup = n === 3 ? {status: 'error', projects: [], projectCount: null, error: '列表读取失败'} :
      {status: 'ok', projects: [{id: '12345', spendFen: 100}], projectCount: 1};
    const inventory = n < 4 ? {complete: false, projects: [], error: '盘点失败'} : {complete: true,
      projectCount: 1, targetTaskCount: 0, projects: [{id: '12345', tasks: []}]};
    return receipt(kind, target, {collectionStatus: n === 1 ? 'partial' : n === 3 ? 'error' : 'ok',
      ...(kind === 'api' ? {editionReports: {standard: apiGroup, marketing: apiGroup}} :
        {browserEditions: {standard: browserGroup, marketing: browserGroup}, inventory})});
  }
  const {capture, accepted, advance} = fixture(t, {intervals: {api: 10, browser: 10},
    onApiGap: (scope, when) => gaps.push([scope, when]), sources: {
    captureApi: target => source('api', target), captureBrowser: target => source('browser', target)}});
  capture.setAccounts([hot]);
  await flush();
  for (const lane of Object.values(capture.read(hot))) assert.equal(lane.data.collectionStatus, 'partial');
  await advance(10);
  for (const lane of Object.values(capture.read(hot))) {
    assert.equal(lane.stale, true);
    assert.equal(lane.data.sampledAt, at);
    assert.equal(lane.updatedAt, at);
    assert.match(lane.error, /断开/);
  }
  await advance(20);
  for (const lane of Object.values(capture.read(hot))) {
    assert.equal(lane.data.collectionStatus, 'error');
    assert.equal(lane.stale, undefined);
    assert.equal(lane.updatedAt, at + 30);
    assert.equal(lane.lastAvailable.updatedAt, at);
    assert.equal(lane.lastAvailable.data.collectionStatus, 'partial');
  }
  assert.deepEqual(accepted.map(v => v.collectionStatus), ['partial', 'partial', 'error', 'error']);
  await advance(40);
  for (const lane of Object.values(capture.read(hot))) {
    assert.equal(lane.data.collectionStatus, 'ok');
    assert.equal(lane.lastAvailable, undefined);
    assert.equal(lane.stale, undefined);
    assert.equal(lane.error, null);
  }
  assert.deepEqual(counts, {api: 4, browser: 4});
  assert.deepEqual(gaps, [[hot, at], [hot, at + 10]], '新采集期和无帧 API 失败分别切断连续区间，有帧错误由账本逐版处理');
  capture.setAccounts([]);
  assert.deepEqual(gaps.at(-1), [hot, at + 70]);
});

test('全失败后的历史可用回执随授权作废，跨北京时间日期也不得回显', async t => {
  const midnight = Date.parse('2026-12-09T00:00:00+08:00');
  const {capture, advance} = fixture(t, {now: midnight - 4, apiEnabled: false});
  capture.setAccounts([hot, healthy]);
  async function ingestBoth(failed) {
    const group = failed ? {status: 'error', errors: {daily: '请求失败', ad: '请求失败', material: '请求失败'}} :
      {status: 'partial', totals: {spendFen: 40}, errors: {ad: '请求失败', material: '请求失败'}};
    for (const target of [hot, healthy]) {
      await capture.ingest(receipt('api', target, {collectionStatus: group.status,
        editionReports: {standard: group, marketing: group}}));
    }
  }
  await ingestBoth(false);
  await advance(1);
  await ingestBoth(true);
  assert.equal(capture.read(hot).api.lastAvailable.updatedAt, midnight - 4);
  capture.setAccounts([healthy]);
  capture.setAccounts([hot, healthy]);
  assert.deepEqual(capture.read(hot).api, idle);
  assert.equal(capture.read(healthy).api.lastAvailable.updatedAt, midnight - 4);
  await advance(3);
  assert.equal(capture.read(healthy).api.lastAvailable, undefined);
  assert.equal(capture.read(healthy).api.data, null);
  await ingestBoth(true);
  assert.equal(capture.read(healthy).api.data.statDate, '2026-12-09');
  assert.equal(capture.read(healthy).api.lastAvailable, undefined);
});

test('同户换绑及解绑重加丢弃旧轮次，浏览器保留原始 Symbol 及已提供的直播场次', async t => {
  const pending = [Promise.withResolvers(), Promise.withResolvers()];
  const raw = {accountId: hot.accountId, spaceId: 8};
  const liveSession = {platformSessionId: '900000000000000001', startedAt: at - 100, endedAt: null};
  const browserSignals = [];
  const {capture, accepted, advance} = fixture(t, {sources: {
    async captureBrowser(target) {
      const index = browserSignals.push(target.signal) - 1;
      if (index < pending.length) return pending[index].promise;
      const frame = receipt('browser', target, {liveSession});
      Object.defineProperty(frame, rawStandard, {value: raw});
      return frame;
    },
  }, closeTimeoutMs: 5});
  try {
    capture.setAccounts([{...hot, bindingGeneration: 'first'}]);
    await flush();
    const oldApi = capture.read(hot).api.data;
    capture.setAccounts([{...hot, bindingGeneration: 'first'}]);
    assert.equal(capture.read(hot).api.data, oldApi);

    await advance(1);
    capture.setAccounts([{...hot, bindingGeneration: 'second'}]);
    assert.deepEqual(capture.read(hot).browser, idle);
    assert.equal(capture.read(hot).api.data, null);
    assert.equal(browserSignals[0].aborted, true);
    pending[0].resolve(receipt('browser', hot, {sampledAt: at, marker: 'first'}));
    await flush();
    assert.equal(browserSignals.length, 2);

    capture.setAccounts([]);
    assert.deepEqual(capture.read(hot), {api: idle, browser: idle});
    assert.equal(browserSignals[1].aborted, true);
    await advance(1);
    capture.setAccounts([{...hot, bindingGeneration: 'third'}]);
    pending[1].resolve(receipt('browser', hot, {sampledAt: at + 1, marker: 'second'}));
    await flush();
    const current = capture.read(hot).browser.data;
    assert.equal(accepted.filter(frame => frame.source === 'oceanengine-browser').length, 1);
    assert.equal(accepted.at(-1), current);
    assert.equal(current[rawStandard], raw);
    assert.equal(Object.getOwnPropertyDescriptor(current, rawStandard).enumerable, false);
    assert.ok(!JSON.stringify(current).includes('spaceId'));
    assert.equal(current.liveSession, liveSession);
  } finally {
    for (const reply of pending) reply.resolve(null);
  }
});

test('确认 403 后先清空两源并中止另一轮，再通知失权；刷新需等待授权目录重新确认', async t => {
  const api = Promise.withResolvers(), browser = Promise.withResolvers();
  let apiCalls = 0, browserCalls = 0, browserSignal;
  const deniedEvents = [];
  const {capture, accepted, advance} = fixture(t, {
    onDenied(target) { deniedEvents.push({target, view: capture.read(target)}); },
    sources: {
      async captureApi(target) {
        if (++apiCalls === 2) await untilReleased(api.promise, target.signal);
        return receipt('api', target);
      },
      async captureBrowser(target) {
        if (++browserCalls === 2) {
          browserSignal = target.signal;
          await untilReleased(browser.promise, target.signal);
        }
        return receipt('browser', target);
      },
    },
  });
  capture.setAccounts([hot]);
  await flush();
  assert.ok(capture.read(hot).api.data);
  assert.ok(capture.read(hot).browser.data);
  await advance(1);
  capture.refresh(hot);
  await flush();
  api.reject(Object.assign(new Error('目录已撤权'), {status: 403}));
  await flush();
  assert.equal(browserSignal.aborted, true);
  assert.deepEqual(deniedEvents, [{target: hot, view: {
    api: {...idle, error: '目录已撤权'}, browser: {...idle, error: '目录已撤权'},
  }}]);
  assert.equal(accepted.length, 2);
  await advance(120_000);
  capture.refresh(hot);
  await flush();
  assert.equal(apiCalls, 2);
  assert.equal(browserCalls, 2);
  capture.setAccounts([hot]);
  await flush();
  assert.equal(capture.read(hot).api.error, null);
  assert.equal(capture.read(hot).browser.error, null);
  assert.equal(accepted.length, 4);
});

test('目录暂不可用时缓存失效并按期重试，失权通知保留给已确认的拒绝', async t => {
  let calls = 0, revoked = 0;
  const {capture, advance} = fixture(t, {intervals: {api: 10, browser: 10},
    onDenied() { revoked++; },
    sources: {captureApi(target) {
      if (++calls === 2) throw Object.assign(new Error('授权目录暂时离线'), {status: 503, fatalAuth: true});
      return receipt('api', target);
    }},
  });
  capture.setAccounts([hot]);
  await flush();
  assert.ok(capture.read(hot).browser.data);
  await advance(10);
  assert.equal(capture.read(hot).api.data, null);
  assert.equal(capture.read(hot).browser.data, null);
  assert.match(capture.read(hot).api.error, /授权目录/u);
  capture.setAccounts([hot]);
  capture.refresh();
  await advance(19);
  assert.equal(calls, 2);
  await advance(1);
  assert.equal(calls, 3);
  assert.equal(capture.read(hot).api.error, null);
  assert.ok(capture.read(hot).browser.data);
  assert.equal(revoked, 0);
});

test('日期、来源及完整户号不匹配的读数不入账，跨北京时间午夜不显示昨日缓存', async t => {
  const midnight = Date.parse('2026-12-09T00:00:00+08:00');
  const replies = [
    {source: 'oceanengine-browser'},
    {accountId: '000' + hot.accountId},
    {company: 'orgbravo'},
    {statDate: '2026-12-01'},
    {},
    {sampledAt: midnight - 1},
    {},
  ];
  const {capture, accepted, advance} = fixture(t, {
    now: midnight - 10,
    intervals: {api: 1, browser: 10_000},
    maxBackoffMs: 1,
    sources: {captureApi(target) { return receipt('api', target, replies.shift()); }},
  });
  capture.setAccounts([hot]);
  await flush();
  for (let i = 0; i < 4; i++) {
    const view = capture.read(hot).api;
    assert.equal(view.data, null);
    assert.ok(view.error);
    assert.ok(accepted.every(frame => frame.source !== 'oceanengine-api'));
    await advance(1);
  }
  assert.equal(capture.read(hot).api.data.statDate, '2026-12-08');
  await advance(6);
  assert.equal(capture.read(hot).api.data, null);
  assert.equal(capture.read(hot).api.updatedAt, null);
  assert.match(capture.read(hot).api.error, /统计日/u);
  assert.equal(capture.read(hot).browser.data, null);
  await advance(1);
  assert.equal(capture.read(hot).api.data.statDate, '2026-12-09');
});

test('远端模式只停本地 API，接入当前授权当天的 API 帧并等待入账，旧帧及跨日帧不能覆盖缓存', async t => {
  const saved = Promise.withResolvers();
  let localApi = 0, checks = 0, attempts = 0, remoteAllowed = true;
  const deniedEvents = [];
  const {capture, advance} = fixture(t, {apiEnabled: false, onDenied: target => deniedEvents.push(target),
    sources: {
      captureApi() { localApi++; },
      checkAccess() { checks++; return remoteAllowed; },
    },
    async onFrame(frame) {
      if (frame.source !== 'oceanengine-api') return;
      if (++attempts === 1) await saved.promise;
      if (frame.marker === 'retry' && attempts === 2) throw new Error('暂时无法写入账本');
    },
  });
  const accepted = receipt('api', hot, {sampledAt: at - 200, completedAt: at - 100});
  try {
    capture.setAccounts([{...hot, bindingGeneration: 1, boundAt: at - 1000}]);
    await flush();
    assert.ok(capture.read(hot).browser.data);
    assert.equal(localApi, 0);
    assert.equal(await capture.ingest(receipt('api', failing)), false);
    assert.equal(await capture.ingest(receipt('browser', hot)), false);
    assert.equal(await capture.ingest(receipt('api', hot, {sampledAt: at - 86_400_000})), false);
    assert.equal(await capture.ingest(receipt('api', hot, {liveSession: {}})), false);
    assert.equal(await capture.ingest(receipt('api', hot, {completedAt: at + 5001})), false);
    assert.equal(await capture.ingest(receipt('api', hot, {sampledAt: at - 1001})), false);
    assert.equal(checks, 0);

    const incoming = capture.ingest(accepted);
    await flush();
    assert.deepEqual(capture.read(hot).api, {...idle, loading: true});
    await assert.rejects(capture.ingest(accepted), {status: 503});
    saved.resolve();
    assert.equal(await incoming, true);
    assert.equal(capture.read(hot).api.updatedAt, at - 100);
    assert.equal(await capture.ingest(accepted), false);
    const retry = receipt('api', hot, {marker: 'retry'});
    await assert.rejects(capture.ingest(retry), /无法写入账本/u);
    assert.equal(capture.read(hot).api.data, accepted);
    assert.equal(await capture.ingest(retry), true);
    assert.equal(capture.read(hot).api.error, null);
    assert.equal(await capture.ingest(accepted), false);
    await advance(1);
    capture.setAccounts([{...hot, bindingGeneration: 2, boundAt: at}]);
    assert.equal(await capture.ingest(retry), false);
    assert.deepEqual(capture.read(hot).api, idle);
    await advance(1);
    assert.equal(await capture.ingest(receipt('api', hot)), true);
    capture.refresh();
    assert.equal(localApi, 0);

    remoteAllowed = false;
    await advance(1);
    assert.equal(await capture.ingest(receipt('api', hot)), false);
    assert.deepEqual(deniedEvents, [hot]);
    assert.equal(capture.read(hot).browser.data, null);
    assert.equal(capture.read(hot).api.data, null);
  } finally {
    saved.resolve();
  }
});

test('远端模式中只有明确兜底的旧选户本机轮询，解绑恢复后拒收旧绑定的在途回执', async t => {
  const local = new Set([healthy.accountId]), polling = [], observed = [];
  const saving = Promise.withResolvers(), scopeBefore = {...hot, bindingGeneration: 1, boundAt: at - 1000};
  let publishingSignal;
  const {capture, advance} = fixture(t, {apiEnabled: false, useLocalApi: ({accountId}) => local.has(accountId),
    sources: {captureApi(target) { polling.push(target.accountId); return receipt('api', target); }},
    async onFrame(frame, {signal}) {
      if (frame.marker === 'in-flight') {
        publishingSignal = signal;
        await untilReleased(saving.promise, signal);
      }
      observed.push(frame);
    },
  });
  capture.setAccounts([scopeBefore, healthy]);
  await flush();
  assert.deepEqual(polling, [healthy.accountId]);
  assert.ok(capture.read(hot).browser.data);
  assert.ok(capture.read(healthy).browser.data);
  assert.equal(await capture.ingest(receipt('api', healthy)), false);
  const inFlight = receipt('api', hot, {marker: 'in-flight'});
  const ingesting = capture.ingest(inFlight);
  await flush();
  assert.equal(capture.read(hot).api.loading, true);

  capture.setAccounts([healthy]);
  capture.setAccounts([{...scopeBefore, bindingGeneration: 2}, healthy]);
  assert.equal(publishingSignal.aborted, true);
  assert.equal(await ingesting, false);
  assert.equal(await capture.ingest(inFlight), false);
  assert.ok(observed.every(frame => frame !== inFlight));
  assert.deepEqual(capture.read(hot).api, idle);
  await advance(1);
  const newFrame = receipt('api', hot);
  assert.equal(await capture.ingest(newFrame), true);
  assert.equal(capture.read(hot).api.data, newFrame);
  assert.deepEqual(polling, [healthy.accountId]);

  local.delete(healthy.accountId);
  local.add(hot.accountId);
  capture.setAccounts([{...scopeBefore, bindingGeneration: 2}, healthy]);
  capture.refresh();
  await flush();
  assert.deepEqual(polling, [healthy.accountId, hot.accountId]);
  assert.ok(capture.read(hot).api.data);
  assert.deepEqual(capture.read(healthy).api, idle);
});

test('浏览器达到时限就中止协作读取，等待释放后继续健康户，异常关闭有上限', async t => {
  const blocked = Promise.withResolvers();
  let calls = 0, sourceCloses = 0, signal;
  const {capture, accepted, advance} = fixture(t, {timeouts: {browser: 5}, closeTimeoutMs: 7, sources: {
    async captureBrowser(target) {
      if (++calls === 1) await untilReleased(blocked.promise, target.signal);
      if (calls === 3) {
        signal = target.signal;
        await blocked.promise;
      }
      return receipt('browser', target);
    },
    close() { sourceCloses++; },
  }});
  try {
    capture.setAccounts([hot, healthy]);
    await flush();
    assert.equal(calls, 1);
    await advance(5);
    assert.match(capture.read(hot).browser.error, /时限/u);
    assert.equal(capture.read(healthy).browser.data.accountId, healthy.accountId);
    capture.refresh(healthy);
    await flush();
    assert.equal(calls, 3);
    const acceptedCount = accepted.length;
    const closing = capture.close();
    assert.equal(capture.close(), closing);
    assert.equal(signal.aborted, true);
    assert.deepEqual(capture.read(healthy), {api: idle, browser: idle});
    await advance(7);
    await closing;
    assert.equal(sourceCloses, 1);
    blocked.resolve();
    await flush();
    assert.equal(accepted.length, acceptedCount);
    assert.equal(calls, 3);
  } finally {
    blocked.resolve();
  }
});

test('待播户没有周期浏览器读取，启用立即取数，停用保留上次回执并允许一次手动读取', async t => {
  const apiReads = [], browserReads = [], apiGaps = [];
  const {capture, advance} = fixture(t, {intervals: {api: 20, browser: 10}, onApiGap: target => apiGaps.push(target),
    sources: {
      captureApi(target) {
        apiReads.push(target.accountId);
        return receipt('api', target);
      },
      captureBrowser(target) {
        browserReads.push([target.accountId, target.recoverMissingSpace]);
        return receipt('browser', target);
      },
    }});
  const standby = {...hot, bindingGeneration: 'same-anchor', browserEnabled: false};
  capture.setAccounts([standby, healthy]);
  capture.refresh();
  capture.refresh({...hot, company: 'orgbravo'});
  await flush();
  await advance(20);
  assert.equal(apiReads.filter(id => id === hot.accountId).length, 2);
  assert.deepEqual(browserReads, [[healthy.accountId, undefined], [healthy.accountId, undefined]]);
  assert.deepEqual(capture.read(hot).browser, idle);
  const apiFrame = capture.read(hot).api.data;
  const browserOfOtherAccount = capture.read(healthy).browser.data;

  capture.setAccounts([{...standby, browserEnabled: true}, healthy]);
  await flush();
  assert.deepEqual(browserReads.at(-1), [hot.accountId, undefined]);
  assert.equal(capture.read(hot).api.data, apiFrame);
  assert.equal(capture.read(healthy).browser.data, browserOfOtherAccount);
  const openingFrame = capture.read(hot).browser.data;

  capture.setAccounts([standby, healthy]);
  await advance(1);
  assert.equal(capture.read(hot).browser.data, openingFrame);
  capture.refresh(hot);
  capture.refresh(hot);
  await flush();
  assert.deepEqual(browserReads.at(-1), [hot.accountId, true]);
  const manualFrame = capture.read(hot).browser.data;
  assert.notEqual(manualFrame, openingFrame);
  for (let i = 0; i < 4; i++) await advance(20);
  capture.refresh();
  await flush();
  assert.deepEqual(browserReads.filter(([id]) => id === hot.accountId), [[hot.accountId, undefined], [hot.accountId, true]]);
  assert.equal(capture.read(hot).browser.data, manualFrame);
  assert.deepEqual(apiGaps, [hot, healthy]);
});

test('准备开播与正式开播切换时取消旧模式，等候释放并发位后仅准新回执入账', async t => {
  const pending = Promise.withResolvers(), reads = [];
  const {capture, accepted, advance} = fixture(t, {intervals: {browser: 20}, sources: {
    async captureBrowser(target) {
      reads.push(target);
      if (reads.length === 1) return pending.promise;
      return receipt('browser', target, {openingOnly: target.openingOnly});
    },
  }});
  const preparing = {...hot, browserOpeningOnly: true};
  try {
    capture.setAccounts([preparing, healthy]);
    await flush();
    const apiFrame = capture.read(hot).api.data;
    assert.equal(reads.length, 1);
    assert.equal(reads[0].openingOnly, true);
    capture.setAccounts([preparing, healthy]);
    assert.equal(reads[0].signal.aborted, false, '同状态探测不会取消读取');

    await advance(1);
    capture.setAccounts([hot, healthy]);
    assert.equal(reads[0].signal.aborted, true);
    assert.equal(capture.read(hot).browser.loading, false);
    assert.equal(capture.read(hot).api.data, apiFrame);
    await flush();
    assert.equal(reads.length, 1, '旧请求释放后才并发开始下一次');
    pending.resolve(receipt('browser', hot, {sampledAt: at, marker: 'expired-opening'}));
    await flush();
    assert.deepEqual(reads.slice(1).map(target => [target.accountId, target.openingOnly]),
      [[healthy.accountId, undefined], [hot.accountId, undefined]]);
    assert.ok(accepted.every(frame => frame.marker !== 'expired-opening'));
    assert.equal(capture.read(hot).browser.data.openingOnly, undefined);

    await advance(1);
    capture.setAccounts([preparing, healthy]);
    await flush();
    assert.equal(capture.read(hot).browser.data.openingOnly, true);
    await advance(1);
    capture.refresh(hot);
    await flush();
    assert.equal(reads.at(-1).recoverMissingSpace, true);
    assert.equal(reads.at(-1).openingOnly, undefined);
    await advance(20);
    assert.equal(reads.filter(read => read.accountId === hot.accountId).at(-1).openingOnly, true);
  } finally {
    pending.resolve(null);
  }
});

test('停止轮询也取消仍待入账的浏览器回执，停用后的单次采集遵守失权规则', async t => {
  const pending = Promise.withResolvers(), written = [], revocations = [];
  let publishingSignal, browserReads = 0;
  const {capture, advance} = fixture(t, {
    onDenied: target => revocations.push(target),
    sources: {captureBrowser(target) {
      if (++browserReads === 2) throw Object.assign(new Error('本户授权已撤销'), {status: 403});
      return receipt('browser', target);
    }},
    async onFrame(frame, {signal}) {
      if (frame.source === 'oceanengine-browser') {
        publishingSignal = signal;
        await pending.promise;
        signal.throwIfAborted();
      }
      written.push(frame);
    },
  });
  const standby = {...hot, browserEnabled: false};
  try {
    capture.setAccounts([hot]);
    await flush();
    assert.equal(capture.read(hot).browser.loading, true);
    capture.setAccounts([standby]);
    assert.equal(publishingSignal.aborted, true);
    assert.equal(capture.read(hot).browser.loading, false);
    await advance(1);
    capture.refresh(hot);
    assert.equal(browserReads, 1);
    pending.resolve();
    await flush();
    assert.equal(browserReads, 2);
    assert.deepEqual(revocations, [hot]);
    assert.ok(written.every(frame => frame.source === 'oceanengine-api'));
    assert.equal(capture.read(hot).api.data, null);
    assert.match(capture.read(hot).browser.error, /授权已撤销/u);
    await advance(120_000);
    capture.refresh(hot);
    await flush();
    assert.equal(browserReads, 2);
  } finally {
    pending.resolve();
  }
});

test('场次下播和空闲手动采集收回本户工作区，重开等旧回收退出且旧版户照常采集', async t => {
  const firstRetirement = Promise.withResolvers();
  const events = [];
  let retirements = 0;
  const {capture, advance} = fixture(t, {sources: {
    captureBrowser(target) {
      events.push(['read', target.accountId, target.sessionManaged, target.recoverMissingSpace]);
      return receipt('browser', target);
    },
    async releaseBrowser({accountId}) {
      events.push(['retire', accountId]);
      if (++retirements === 1) await firstRetirement.promise;
    },
  }});
  const live = {...hot, browserSessionManaged: true};
  const idle = {...live, browserEnabled: false};
  try {
    capture.setAccounts([live, healthy]);
    await flush();
    assert.deepEqual(events, [
      ['read', hot.accountId, true, undefined], ['read', healthy.accountId, undefined, undefined],
    ]);
    capture.setAccounts([idle, healthy]);
    await flush();
    assert.deepEqual(events.at(-1), ['retire', hot.accountId]);

    await advance(1);
    capture.setAccounts([live, healthy]);
    await flush();
    assert.equal(events.length, 3);
    firstRetirement.resolve();
    await flush();
    assert.deepEqual(events.at(-1), ['read', hot.accountId, true, undefined]);

    capture.setAccounts([idle, healthy]);
    await flush();
    assert.equal(retirements, 2);
    await advance(1);
    capture.refresh(hot);
    await flush();
    assert.deepEqual(events.slice(-2), [
      ['read', hot.accountId, true, true], ['retire', hot.accountId],
    ]);
    capture.setAccounts([idle, healthy]);
    await advance(10_000);
    assert.equal(retirements, 3, '待播没有新的浏览器轮询或回收循环');
    assert.deepEqual(events.at(-1), ['read', healthy.accountId, undefined, undefined]);
  } finally {
    firstRetirement.resolve();
  }
});
