import assert from 'node:assert/strict';
import test from 'node:test';
import {createAnchorCapture} from '../src/simple/anchor-capture.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {createRoomBrowserReader} from '../src/simple/room-browser-read.mjs';

const statDate = '2026-12-10';
const at = Date.parse(`${statDate}T12:00:00+08:00`);
const scope = {company:'orgalpha',accountId:'9000000000000042'};
const other = {...scope,accountId:'9000000000000043'};
const anchorId = 'fixture-anchor';
const flush = () => new Promise(resolve => setImmediate(resolve));

test('五维开关按本场完整户号逐轮判断，开播前、其他户和 API 均不携带', async t => {
  const browserReads = [], apiReads = [], funnelScopes = [];
  let now = at, managed = true;
  const receipt = (type, {company,accountId}) => ({source:`oceanengine-${type}`,company,accountId,
    statDate,sampledAt:now,completedAt:now,collectionStatus:'ok'});
  const capture = createAnchorCapture({clock:()=>now,onFrame(){},
    wantsManagedFunnel(account) {
      funnelScopes.push(account);
      return managed && account.company === scope.company && account.accountId === scope.accountId;
    },
    sources:{
      captureApi(request) { apiReads.push(request); return receipt('api',request); },
      captureBrowser(request) { browserReads.push(request); return receipt('browser',request); },
    },
  });
  t.after(()=>capture.close());
  const selectedBinding = {...scope,anchorId}, otherBinding = {...other,anchorId};
  capture.setAccounts([{...selectedBinding,browserOpeningOnly:true},otherBinding]);
  await flush();
  assert.deepEqual(browserReads.map(({accountId,openingOnly})=>[accountId,openingOnly]),
    [[scope.accountId,true],[other.accountId,undefined]]);
  assert.deepEqual(funnelScopes,[other]);

  now++;
  capture.refresh(scope);
  await flush();
  assert.equal(browserReads.length,3);
  assert.equal(browserReads[2].recoverMissingSpace,true);
  assert.equal(browserReads[2].openingOnly,undefined);
  assert.deepEqual(funnelScopes,[other]);

  now++;
  capture.setAccounts([selectedBinding,otherBinding]);
  await flush();
  assert.equal(browserReads.length,4);
  assert.equal(browserReads[3].accountId,scope.accountId);
  assert.equal(browserReads[3].includeFunnel,true);

  managed = false;
  now++;
  capture.refresh();
  await flush();
  assert.equal(browserReads.length,6);
  assert.deepEqual(browserReads.filter(request=>Object.hasOwn(request,'includeFunnel')),[browserReads[3]]);
  assert.ok(apiReads.length > 0 && apiReads.every(request=>!Object.hasOwn(request,'includeFunnel')));
});

const funnels = {
  zhiqing:{直播间曝光人数:20,进入直播间人数:10,商品曝光人数:8,商品点击人数:4,付款成交人数:0,进房率:0.5,点击支付率:0},
  legacy:{直播间曝光人数:12,进入直播间人数:6,商品曝光人数:null,商品点击人数:2,付款成交人数:1,进房率:0.5,点击支付率:0.5},
};

function report(edition, includeFunnel) {
  const base = {...scope,fullData:true,spendFilterMinFen:10};
  const evidence = includeFunnel ? {funnel:funnels[edition]} : {};
  if (edition === 'zhiqing') {
    return {...base,day:statDate,projects:[{id:'101',name:'项目',spend:0.1,impr:3,clicks:1,pay:7,...evidence,
      materialCount:1,materials:[{id:'201',name:'项目素材',spend:0,impr:3,clicks:1,pay:1}]}]};
  }
  const totals = {spend:0.1,shows:3,clicks:1,paid:9};
  return {...base,edition:'旧版',date:statDate,totalCount:1,summary:totals,
    units:[{id:'102',projectId:'103',name:'单元',...totals,...evidence,
      material:{kind:'table',totalCount:1,rows:[],allRows:[{id:'202',name:'单元素材',spend:0,shows:3,clicks:1,paid:1}]}}]};
}

for (const roomRound of [true,false]) {
  test(`${roomRound?'房间双页':'逐版读取'}只在开启时汇总两版五维，保留缺失和真实零值`, async t => {
    const details = [], inventoryReads = [];
    const clock = () => at;
    function readEdition(edition, request) {
      details.push({edition,request});
      return report(edition,request.includeFunnel);
    }
    function readInventory(request) {
      inventoryReads.push(request);
      return {...scope,statDate,complete:true,projects:[]};
    }
    const platform = {captureInventory:readInventory};
    if (roomRound) {
      const room = {spaceId:1,profileId:'fixture',pageTargets:{smart:'smart-tab',legacy:'legacy-tab'},restoreBeforeLegacy:false};
      platform.captureRoomRound = createRoomBrowserReader({clock,withBrowser:(_request,run)=>run({}),
        captureSeparateInventory:readInventory,
        runProgram(_binding, request) {
          if (request.operation === 'prepare') return {...scope,statDate,room};
          return readEdition(request.operation === 'smart'?'zhiqing':request.operation,request);
        },
      }).captureRoomRound;
    } else {
      platform.capture = request => readEdition(request.browserEdition,request);
    }
    const clients = {[scope.company]:{checkSharedAccounts:async ids=>ids.length === 1 && ids[0] === scope.accountId}};
    const sources = createDataSources({clients,platform,clock,liveSessionFile:null});
    t.after(()=>sources.close());
    const input = {...scope,anchorId};

    for (const includeFunnel of [false,true]) {
      const frame = await sources.captureBrowser({...input,...(includeFunnel && {includeFunnel})});
      assert.equal(frame.collectionStatus,'ok');
      const editionReads = details.splice(0);
      assert.deepEqual(editionReads.map(read=>read.edition).sort(),['legacy','zhiqing']);
      for (const {request} of editionReads) {
        assert.equal(request.includeFunnel,includeFunnel);
        assert.equal(request.includePayments,false);
        assert.equal(request.includeMaterialPayments,true);
      }
      for (const [key, edition] of [['standard','zhiqing'],['marketing','legacy']]) {
        const group = frame.browserEditions[key], project = group.projects[0];
        assert.deepEqual(project.funnel,includeFunnel ? funnels[edition] : undefined);
        assert.ok(!Object.hasOwn(group,'paid') && !Object.hasOwn(project,'paid'));
        assert.equal(project.materials[0].paid,1);
      }
    }

    const opening = await sources.captureBrowser({...input,openingOnly:true,includeFunnel:true});
    assert.deepEqual(opening.browserEditions,{});
    assert.deepEqual(details,[]);
    assert.equal(inventoryReads.length,3);
    assert.equal(inventoryReads[2].openingOnly,true);
    assert.ok(!Object.hasOwn(inventoryReads[2],'includeFunnel'));
  });
}
