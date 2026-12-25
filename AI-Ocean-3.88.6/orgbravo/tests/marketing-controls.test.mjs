import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMarketingMutation, readMarketingMutation, reconcileMarketingMutation, submitMarketingMutation,
} from '../src/marketing/controls.mjs';

const advertiserId = '9007199254740997';
const projectId = '9007199254740999';
const promotionId = '9007199254740993';
const secondId = '9007199254740994';
const thirdId = '9007199254740995';
const wire = value => JSON.rawJSON(value);
const envelope = (data,requestId = 'read-fixture',code = 0) => ({
  status:200, body:JSON.stringify({code,request_id:requestId,data}),
});
const page = list => ({list,page_info:{page:1,page_size:100,total_page:list.length ? 1 : 0,total_number:list.length}});
const row = (objectId = promotionId,expected = '100',target = '500.25',objectType = 'promotion') =>
  ({advertiserId,objectType,objectId,expected,target});
const budget = (...rows) => ({channel:'marketing',kind:'promotion_budget',advertiserId,unit:'yuan',
  rows:rows.length ? rows : [row()]});
const budgetRow = (objectId,value) => ({advertiser_id:wire(advertiserId),promotion_id:wire(objectId),budget:wire(value)});

const cases = [
  {kind:'project_status',objectType:'project',objectId:projectId,unit:'status',expected:'ENABLE',target:'DISABLE',
    field:'opt_status',path:'/open_api/v3.0/project/status/update/',readPath:'/open_api/v3.0/project/list/'},
  {kind:'promotion_status',objectType:'promotion',objectId:promotionId,unit:'status',expected:'DISABLE',target:'ENABLE',
    field:'opt_status',path:'/open_api/v3.0/promotion/status/update/',readPath:'/open_api/v3.0/promotion/list/'},
  {kind:'promotion_budget',objectType:'promotion',objectId:promotionId,unit:'yuan',expected:'100',target:'500.25',
    field:'budget',path:'/open_api/v3.0/promotion/budget/update/',readPath:'/open_api/v3.0/promotion/list/'},
  {kind:'promotion_bid',objectType:'promotion',objectId:promotionId,unit:'yuan',expected:'2',target:'2.35',
    field:'bid',path:'/open_api/v3.0/promotion/bid/update/',readPath:'/open_api/v3.0/promotion/list/'},
  {kind:'project_roi',objectType:'project',objectId:projectId,unit:'ratio',expected:'1.5',target:'1.7',
    field:'roi_goal',readField:'delivery_setting',path:'/open_api/v3.0/project/roigoal/update/',readPath:'/open_api/v3.0/project/list/'},
];

for (const entry of cases) {
  test(`${entry.kind} uses the official fields, exact IDs and an independent readback`,async () => {
    const {kind,objectType,objectId,unit,expected,target,field,readField = field,path,readPath} = entry;
    const objectField = objectType+'_id';
    const input = {channel:'marketing',kind,advertiserId,unit,rows:[row(objectId,expected,target,objectType)]};
    const mutation = buildMarketingMutation(input);
    const wireValue = value => unit === 'status' ? value : wire(value);
    const calls = [];
    let value = expected;
    const client = {advertiserId,
      read: async request => {
        calls.push('read');
        assert.deepEqual(request,{method:'GET',path:readPath,query:{advertiser_id:advertiserId,
          fields:JSON.stringify(['advertiser_id',objectField,readField]),filtering:`{"ids":[${objectId}]}`,page:'1',page_size:'100'}});
        const fieldValue = readField === field ? wireValue(value) : {[field]:wireValue(value)};
        return envelope(page([{[objectField]:wire(objectId),[readField]:fieldValue,advertiser_id:wire(advertiserId)}]),
          value === expected ? 'before-fixture' : 'after-fixture');
      },
      write: async request => {
        calls.push('write');
        assert.deepEqual(request,{method:'POST',path,
          body:`{"advertiser_id":${advertiserId},"data":[{"${objectField}":${objectId},"${field}":${unit === 'status' ? JSON.stringify(target) : target}}]}`});
        value = target;
        return envelope({[objectField+'s']:[wire(objectId)],errors:[]},'write-fixture');
      },
    };
    const result = await submitMarketingMutation(client,mutation,{beforeWrite: async approval => {
      calls.push('approve');
      assert.deepEqual(approval.request,mutation.write);
      assert.deepEqual(approval.rows.map(({advertiserId,objectId,observed}) => [advertiserId,objectId,observed]),
        [[input.advertiserId,objectId,expected]]);
      assert.ok(Object.isFrozen(approval) && Object.isFrozen(approval.rows[0]));
      return true;
    }});
    assert.deepEqual(calls,['read','approve','read','write','read']);
    assert.equal(result.status,'completed');
    assert.equal(result.dispatchState,'acknowledged');
    assert.equal(result.requestId,'write-fixture');
    assert.equal(result.preflightRequestId,'before-fixture');
    assert.equal(result.readbackRequestId,'after-fixture');
    assert.deepEqual(result.rows,[{...input.rows[0],observed:target,platformOutcome:'accepted',
      status:'completed',reason:'target_confirmed'}]);
  });
}

test('rejects cross-edition, cross-advertiser, unsupported operations, invalid IDs and duplicate rows',() => {
  for (const input of [
    {...budget(),channel:'standard'}, {...budget(),edition:'standard'}, budget({...row(),channel:'standard'}),
    budget({...row(),advertiserId:secondId}), budget({...row(),objectType:'project'}),
    {...budget(),kind:'project_budget'}, {...budget(),kind:'project_bid'}, {...budget(),kind:'promotion_roi'},
    {...budget(),kind:'material_status'}, {...budget(),kind:'constructor'},
    budget(row(Number(promotionId))), budget(row('0'+promotionId)), budget(row('9223372036854775808')),
    {...budget(),rows:[]}, {...budget(),rows:new Array(1)},
    budget(row(),row(promotionId,'100','501')), budget(...Array.from({length:11},(_,index) => row(String(index+1)))),
  ]) assert.throws(() => buildMarketingMutation(input),TypeError);
  assert.equal(buildMarketingMutation(budget(row('9223372036854775807'))).rows[0].objectId,'9223372036854775807');
});

test('rejects intent and object fields with unsupported business meaning',() => {
  for (const input of [
    {...budget(),action:'delete'}, {...budget(),mode:'submit'}, {...budget(),effective:'tomorrow'},
    {...budget(),targetFen:50025}, budget({...row(),targetFen:50025}), budget({...row(),parentProjectId:projectId}),
    budget({...row(),action:'pause'}), budget({...row(),edition:'standard'}),
  ]) assert.throws(() => buildMarketingMutation(input),TypeError);
  assert.equal(buildMarketingMutation({...budget({...row(),channel:'marketing'}),edition:'marketing'}).channel,'marketing');
});

test('requires canonical amounts and distinguishes adjacent decimals at the API boundary',async () => {
  for (const target of ['500.251','5e2','500 元',500,'0','-0.01','70368744177664','70368744177664.01']) {
    assert.throws(() => buildMarketingMutation(budget(row(promotionId,'0',target))),TypeError);
  }
  assert.throws(() => buildMarketingMutation({...budget(),unit:'fen'}),TypeError);
  assert.throws(() => buildMarketingMutation({...budget(row(promotionId,'2','10000.01')),kind:'promotion_bid'}),TypeError);
  assert.equal(buildMarketingMutation({...budget(row(promotionId,'0','0.01')),kind:'promotion_bid'}).rows[0].target,'0.01');
  const intent = budget(row(promotionId,'500.00','500.01'));
  let wrote = false;
  const client = {advertiserId,
    read: async () => wrote ? envelope(page([budgetRow(promotionId,'500.01000000001')])) :
      envelope(page([budgetRow(promotionId,'5e2')])),
    write: async () => {
      wrote = true;
      return envelope({promotion_ids:[wire(promotionId)]});
    },
  };
  const submitted = await submitMarketingMutation(client,intent,{beforeWrite:() => true});
  assert.equal(submitted.rows[0].expected,'500');
  assert.equal(submitted.rows[0].observed,'500.01000000001');
  assert.equal(submitted.status,'unknown');
  assert.equal(submitted.dispatchState,'acknowledged');
});

test('accepts regenerated plans and rejects tampered requests and out-of-scope read evidence',async () => {
  const intent = budget(row(),row(secondId));
  const plan = JSON.parse(JSON.stringify(buildMarketingMutation(intent)));
  const forged = {...plan,read:{method:'POST',path:'/unexpected',body:'unexpected'}};
  assert.throws(() => buildMarketingMutation(forged),/请求描述须与原始意图/);
  assert.throws(() => buildMarketingMutation({...plan,write:{...plan.write,body:'{}'}}),/请求描述须与原始意图/);
  await assert.rejects(readMarketingMutation({advertiserId,read: () => assert.fail('tampered request read')},forged),TypeError);
  const read = async request => {
    assert.equal(request.path,'/open_api/v3.0/promotion/list/');
    assert.equal(request.method,'GET');
    return envelope(page([budgetRow(promotionId,'100.00'),{promotion_id:wire(secondId),advertiser_id:wire(advertiserId)}]));
  };
  const snapshot = await readMarketingMutation({advertiserId,read},plan);
  assert.deepEqual(snapshot.rows.map(({objectId,value,reason}) => [objectId,value,reason]),
    [[promotionId,'100',undefined],[secondId,null,'value_unavailable']]);
  await assert.rejects(readMarketingMutation({advertiserId:secondId,read: () => assert.fail('cross-advertiser GET')},intent),
    {code:'read_capability_missing'});
  await assert.rejects(readMarketingMutation({advertiserId,channel:'standard',read: () => assert.fail('cross-edition GET')},intent),
    {code:'read_capability_missing'});

  const invalid = [
    page([budgetRow(promotionId,'100'),budgetRow(promotionId,'100')]),
    page([budgetRow('9007199254740992','100')]),
    page([{project_id:wire(promotionId),advertiser_id:wire(advertiserId),budget:100}]),
    page([{promotion_id:wire(promotionId),budget:100}]),
    page([{...budgetRow(promotionId,'100'),advertiser_id:wire(secondId)}]),
    {...page([{promotion_id:wire(promotionId),budget:100}]),advertiser_id:wire(advertiserId)},
    {...page([budgetRow(promotionId,'100')]),advertiser_id:wire(secondId)},
    {...page([]),page_info:{page:1,page_size:100,total_page:2,total_number:0}},
  ];
  for (const data of invalid) {
    const calls = [];
    const client = {advertiserId,read:() => envelope(data),write:() => calls.push('write')};
    await assert.rejects(readMarketingMutation(client,intent),{code:'invalid_read_response'});
    const blocked = await submitMarketingMutation(client,intent,{beforeWrite:() => { calls.push('approve'); return true; }});
    assert.equal(blocked.status,'blocked');
    assert.equal(blocked.dispatchState,'not_sent');
    assert.deepEqual(calls,[]);
  }
});

test('blocks the batch on changed or missing originals and skips licensing a no-op',async () => {
  const calls = [];
  const client = {advertiserId,write:() => calls.push('write'),
    read:() => envelope(page([budgetRow(promotionId,'101'),budgetRow(secondId,'100')]))};
  const beforeWrite = () => { calls.push('approve'); return true; };
  const blocked = await submitMarketingMutation(client,budget(row(),row(secondId),row(thirdId)),{beforeWrite});
  assert.deepEqual(blocked.rows.map(({status,reason,observed}) => [status,reason,observed]),[
    ['blocked','expected_value_changed','101'], ['blocked','batch_preflight_blocked','100'], ['blocked','object_not_returned',null],
  ]);
  const noop = await submitMarketingMutation({...client,read:() => envelope(page([budgetRow(promotionId,'101')]))},
    budget(row(promotionId,'100','101.00')),{beforeWrite});
  assert.equal(noop.status,'noop');
  assert.equal(noop.dispatchState,'not_sent');
  assert.equal(noop.rows[0].reason,'target_already_observed');
  assert.deepEqual(calls,[]);
});

test('requires a grant and a scoped writing capability for changed settings',async () => {
  const read = () => envelope(page([budgetRow(promotionId,'100')]));
  const calls = [];
  const write = () => calls.push('write');
  for (const [client,beforeWrite] of [
    [{advertiserId,read},() => { calls.push('approve_read_only'); return true; }],
    [{advertiserId,read,write},undefined],
    [{advertiserId,read,write},() => false],
    [{advertiserId,read,write},async () => undefined],
    [{advertiserId,read,write},async () => { throw new Error('synthetic ledger failure'); }],
  ]) {
    const result = await submitMarketingMutation(client,budget(),{beforeWrite});
    assert.equal(result.status,'blocked');
    assert.equal(result.dispatchState,'not_sent');
  }
  const abort = new AbortController();
  const cancelled = await submitMarketingMutation({advertiserId,read,write},budget(),{
    signal:abort.signal,beforeWrite:() => { abort.abort(); return true; },
  });
  assert.equal(cancelled.rows[0].reason,'submission_cancelled');
  assert.equal(cancelled.dispatchState,'not_sent');
  assert.deepEqual(calls,[]);
});

test('rechecks the originals and the approved set after the claim',async () => {
  const intent = budget(row(),row(secondId));
  for (const {values,expected,status = 'blocked'} of [
    {values:['101','500.25'],expected:[['blocked','expected_value_changed','101'],['noop','target_already_observed','500.25']]},
    {values:['500.25','100'],expected:[['noop','target_already_observed','500.25'],['blocked','preflight_write_set_changed','100']]},
    {values:['500.25','500.25'],status:'noop',expected:[['noop','target_already_observed','500.25'],['noop','target_already_observed','500.25']]},
  ]) {
    let current = ['100','500.25'];
    let reads = 0;
    let claims = 0;
    let posts = 0;
    const client = {advertiserId,
      read: () => envelope(page([budgetRow(promotionId,current[0]),budgetRow(secondId,current[1])]),`preflight-${++reads}`),
      write: () => { posts++; },
    };
    const result = await submitMarketingMutation(client,intent,{beforeWrite: async ({rows}) => {
      claims++;
      assert.deepEqual(rows.map(({objectId}) => objectId),[promotionId]);
      await Promise.resolve();
      current = values;
      return true;
    }});
    assert.equal(result.status,status);
    assert.equal(result.dispatchState,'not_sent');
    assert.equal(result.preflightRequestId,'preflight-2');
    assert.deepEqual(result.rows.map(({status,reason,observed}) => [status,reason,observed]),expected);
    assert.deepEqual({reads,claims,posts},{reads:2,claims:1,posts:0});
  }
});

test('does not invoke a writer revoked while the claim was pending',async () => {
  let posts = 0;
  const client = {advertiserId,
    read: () => envelope(page([budgetRow(promotionId,'100')])),
    write: () => { posts++; },
  };
  const result = await submitMarketingMutation(client,budget(),{beforeWrite: async () => {
    await Promise.resolve();
    delete client.write;
    return true;
  }});
  assert.equal(result.status,'blocked');
  assert.equal(result.dispatchState,'not_sent');
  assert.equal(result.rows[0].reason,'write_capability_missing');
  assert.equal(posts,0);
});

test('blocks a granted dispatch when the fresh preflight belongs to another advertiser',async () => {
  let claimed = false;
  let posts = 0;
  const client = {advertiserId,
    read: () => {
      const snapshot = budgetRow(promotionId,'100');
      if (claimed) snapshot.advertiser_id = wire(secondId);
      return envelope(page([snapshot]),claimed ? 'other-advertiser' : 'initial-read');
    },
    write: () => { posts++; },
  };
  const result = await submitMarketingMutation(client,budget(),{beforeWrite:() => { claimed = true; return true; }});
  assert.equal(posts,0);
  assert.equal(result.status,'blocked');
  assert.equal(result.dispatchState,'not_sent');
  assert.equal(result.preflightRequestId,'initial-read');
  assert.equal(result.rows[0].observed,null);
  assert.equal(result.rows[0].reason,'preflight_recheck_failed');
});

test('reports partial platform rejection alongside observed success and excludes no-op rows from the POST',async () => {
  const intent = budget(row(),row(secondId),row(thirdId));
  let wrote = false;
  const privateText = 'synthetic private response text';
  const client = {advertiserId,
    read: async request => {
      assert.equal(request.query.filtering,wrote ? `{"ids":[${promotionId},${secondId}]}` :
        `{"ids":[${promotionId},${secondId},${thirdId}]}`);
      return envelope(page(wrote ? [budgetRow(promotionId,'500.25'),budgetRow(secondId,'500.25')] :
        [budgetRow(promotionId,'100'),budgetRow(secondId,'100'),budgetRow(thirdId,'500.25')]));
    },
    write: async request => {
      wrote = true;
      assert.equal(request.body,`{"advertiser_id":${advertiserId},"data":[{"promotion_id":${promotionId},"budget":500.25},{"promotion_id":${secondId},"budget":500.25}]}`);
      return envelope({promotion_ids:[wire(promotionId)],errors:[{promotion_id:wire(secondId),error_message:privateText}]},'partially-applied',40001);
    },
  };
  const result = await submitMarketingMutation(client,intent,{beforeWrite: ({rows}) => {
    assert.deepEqual(rows.map(item => item.objectId),[promotionId,secondId]);
    return true;
  }});
  assert.equal(result.status,'partial');
  assert.equal(result.requestId,'partially-applied');
  assert.equal(result.platformCode,40001);
  assert.deepEqual(result.rows.map(({status,observed,platformOutcome}) => [status,observed,platformOutcome]),[
    ['completed','500.25','accepted'], ['failed','500.25','rejected'], ['noop','500.25',undefined],
  ]);
  assert.ok(!JSON.stringify(result).includes(privateText));
});

test('distinguishes empty and partial success receipts from current values by object ID',async () => {
  for (const data of [{},{promotion_ids:[wire(promotionId)]}]) {
    let posts = 0;
    const client = {advertiserId,
      read: () => envelope(page([budgetRow(secondId,posts ? '500.25' : '100'),budgetRow(promotionId,'100')])),
      write: () => { posts++; return envelope(data,'write-fixture'); },
    };
    const result = await submitMarketingMutation(client,budget(row(),row(secondId)),{beforeWrite:() => true});
    assert.equal(posts,1);
    assert.equal(result.status,'partial');
    assert.equal(result.dispatchState,'acknowledged');
    assert.deepEqual(result.rows.map(({objectId,status,observed,platformOutcome}) => [objectId,status,observed,platformOutcome]),[
      [promotionId,'unknown','100',data.promotion_ids ? 'accepted' : undefined],
      [secondId,'reconciled','500.25',undefined],
    ]);
  }
});

test('an overall business error without row evidence leaves the actual outcome uncertain',async () => {
  const client = {advertiserId,
    read: async () => envelope(page([budgetRow(promotionId,'100')])),
    write: async () => envelope(null,'business-error',40001),
  };
  const result = await submitMarketingMutation(client,budget(),{beforeWrite:() => true});
  assert.equal(result.dispatchState,'acknowledged');
  assert.equal(result.platformCode,40001);
  assert.equal(result.rows[0].status,'unknown');
  assert.equal(result.rows[0].observed,'100');
});

test('reconciles an ambiguous send by reading, and an atomic original-key claim prevents a concurrent resend',async () => {
  let posts = 0;
  const intent = budget(row(),row(secondId));
  const current = new Map([[promotionId,'100'],[secondId,'100']]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = {advertiserId,
    read: async request => envelope(page([...current].filter(([id]) => request.query.filtering.includes(id))
      .map(([id,value]) => budgetRow(id,value))),'confirmed-current'),
    write: async () => {
      posts++;
      entered.resolve();
      await release.promise;
      throw new Error('synthetic connection loss');
    },
  };
  const claims = new Set();
  const originalKey = 'synthetic-original-ledger-key';
  const offeredIds = [];
  const claimOriginalKey = async ({rows}) => {
    offeredIds.push(rows.map(item => item.objectId));
    if (claims.has(originalKey)) return false;
    claims.add(originalKey);
    return true;
  };
  const initial = submitMarketingMutation(client,intent,{beforeWrite:claimOriginalKey});
  await entered.promise;
  try {
    const duplicate = await submitMarketingMutation({...client},structuredClone(intent),{beforeWrite:claimOriginalKey});
    assert.equal(duplicate.status,'blocked');
    assert.equal(duplicate.rows[0].reason,'write_permission_denied');
  } finally {
    release.resolve();
  }
  const uncertain = await initial;
  assert.equal(uncertain.status,'unknown');
  assert.equal(uncertain.dispatchState,'unknown');
  current.set(promotionId,'500.25');
  const rebuilt = buildMarketingMutation(JSON.parse(JSON.stringify(intent)));
  const reducedRetry = await submitMarketingMutation({...client},rebuilt,{beforeWrite:claimOriginalKey});
  assert.equal(reducedRetry.status,'blocked');
  assert.deepEqual(offeredIds,[[promotionId,secondId],[promotionId,secondId],[secondId]]);
  current.set(secondId,'500.25');
  const recovered = await reconcileMarketingMutation(client,rebuilt);
  assert.equal(recovered.status,'reconciled');
  assert.equal(recovered.dispatchState,'unknown');
  assert.equal(recovered.readbackRequestId,'confirmed-current');
  assert.equal(recovered.rows[0].reason,'target_observed');
  assert.equal(posts,1);
});

test('a timeout during POST leaves the write outcome unknown until a fresh read can reconcile it',async () => {
  const timeout = new AbortController();
  const recovery = new AbortController();
  const calls = [];
  let current = '100';
  const client = {advertiserId,
    read: (_request,{signal}) => {
      calls.push(['GET',signal]);
      return envelope(page([budgetRow(promotionId,current)]));
    },
    write: (_request,{signal}) => {
      calls.push(['POST',signal]);
      current = '500.25';
      timeout.abort(new DOMException('synthetic timeout','TimeoutError'));
      signal.throwIfAborted();
    },
  };
  const pending = await submitMarketingMutation(client,budget(),{beforeWrite:() => true,signal:timeout.signal});
  assert.equal(pending.status,'unknown');
  assert.equal(pending.dispatchState,'unknown');
  assert.equal(pending.rows[0].reason,'readback_unavailable');
  assert.equal(pending.readbackRequestId,null);
  assert.deepEqual(calls,[['GET',timeout.signal],['GET',timeout.signal],['POST',timeout.signal]]);

  const reconciled = await reconcileMarketingMutation(client,budget(),{signal:recovery.signal});
  assert.equal(reconciled.status,'reconciled');
  assert.equal(reconciled.dispatchState,'unknown');
  assert.equal(reconciled.rows[0].observed,'500.25');
  assert.equal(reconciled.rows[0].platformOutcome,undefined);
  assert.deepEqual(calls.slice(3),[['GET',recovery.signal]]);
});

test('requires the project advertiser on the independent readback and recovery',async () => {
  const intent = {channel:'marketing',kind:'project_status',advertiserId,unit:'status',
    rows:[row(projectId,'ENABLE','DISABLE','project')]};
  let readOwner = wire(advertiserId);
  let wrote = false;
  const client = {advertiserId,
    read: async () => envelope(page([{project_id:wire(projectId),advertiser_id:readOwner,opt_status:wrote ? 'DISABLE' : 'ENABLE'}])),
    write: async () => {
      wrote = true;
      readOwner = undefined;
      return envelope({project_ids:[wire(projectId)]});
    },
  };
  const submitted = await submitMarketingMutation(client,intent,{beforeWrite:() => true});
  assert.equal(submitted.dispatchState,'acknowledged');
  assert.equal(submitted.status,'unknown');
  assert.equal(submitted.rows[0].observed,null);
  readOwner = wire(secondId);
  const recovered = await reconcileMarketingMutation(client,intent);
  assert.equal(recovered.status,'unknown');
  assert.equal(recovered.rows[0].reason,'readback_unavailable');
});

test('requires readback after a successful acknowledgement and preserves a missing receipt as uncertain',async () => {
  let wrote = false;
  const client = {advertiserId,
    read: async () => {
      if (wrote) throw new Error('synthetic read outage');
      return envelope(page([budgetRow(promotionId,'100')]));
    },
    write: async () => {
      wrote = true;
      return envelope({promotion_ids:[wire(promotionId)]},'acknowledged');
    },
  };
  const acknowledged = await submitMarketingMutation(client,budget(),{beforeWrite:() => true});
  assert.equal(acknowledged.status,'unknown');
  assert.equal(acknowledged.dispatchState,'acknowledged');
  assert.equal(acknowledged.readbackRequestId,null);
  assert.equal(acknowledged.rows[0].platformOutcome,'accepted');
  assert.equal(acknowledged.rows[0].reason,'readback_unavailable');
  assert.equal((await reconcileMarketingMutation(client,budget())).status,'unknown');

  wrote = false;
  const malformed = await submitMarketingMutation({...client,
    read: async () => envelope(page([budgetRow(promotionId,wrote ? '500.25' : '100')])),
    write: async () => {
      wrote = true;
      return envelope({promotion_ids:[wire(promotionId),wire(promotionId)]},'duplicated-receipt');
    },
  },budget(),{beforeWrite:() => true});
  assert.equal(malformed.status,'reconciled');
  assert.equal(malformed.dispatchState,'unknown');
  assert.equal(malformed.rows[0].reason,'target_observed');
});
