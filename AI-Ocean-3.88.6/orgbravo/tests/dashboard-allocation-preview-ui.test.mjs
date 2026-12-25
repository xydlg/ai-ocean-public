import assert from 'node:assert/strict';
import test from 'node:test';
import {a,b,fixture,now,options as browserOptions,plan} from './helpers/managed-ui-fixture.mjs';

const path='insights/allocation-preview';
const signed={planId:plan.id,company:plan.company,simulation:true,asOf:now,expiresAt:now+60000,
  status:'ready',commonWindow:{from:now-120000,to:now-60000,source:'oceanengine-browser',edition:'standard',lagSec:60},
  budget:{authorizedFen:60000,configuredFen:55000,unallocatedFen:5000,reservedDeltaFen:400},targetCostFen:1200,
  accounts:[
    {accountId:a,configuredFen:35000,occupiedProjectFen:25000,heldAllocationFen:27000,pendingBudgetCount:1,pendingIncreaseFen:400,
      retainedFloorFen:27000,transferableFen:8000,observedSpendFen:4231,window:{spendFen:2600,paid:2,costFen:1300,refs:['round:a']}},
    {accountId:b,configuredFen:20000,occupiedProjectFen:12000,heldAllocationFen:0,pendingBudgetCount:0,pendingIncreaseFen:0,
      retainedFloorFen:12000,transferableFen:8000,observedSpendFen:2542,window:{spendFen:2000,paid:2,costFen:1000,refs:['round:b']}},
  ],blockers:[],candidates:[],scenario:null};

test('整场判断可打开跨户模拟，在手机上选择候选并查看保留额，撤权后清除试算与分户字段',
  {...browserOptions,timeout:60000},async t=>{
    let active=true;
    const f=await fixture(t,async({part,data,post,ok})=>{
      if (part==='insights') {await ok({planId:plan.id,asOf:now,disposition:'maintain',accounts:[]});return true;}
      if (part!==path) return false;
      if (!active) {
        await ok({...signed,status:'blocked',accounts:[],budget:null,commonWindow:null,expiresAt:null,
          blockers:[{code:'sharing',message:'当前缺少双方分享授权。'}]});
      } else if (!post) await ok(signed);
      else if (!data.toAccountId) await ok({...signed,status:'choose',candidates:[b]});
      else await ok({...signed,status:'simulated',candidates:[b],scenario:{...data,accounts:[
        {accountId:a,beforeFen:35000,afterFen:35000-data.amountFen},
        {accountId:b,beforeFen:20000,afterFen:20000+data.amountFen},
      ]}});
      return true;
    });
    f.p.managedDeliveryFull=true;
    await f.page.setViewportSize({width:390,height:844});
    await f.goto('live-plans/'+plan.id);
    await f.page.getByRole('button',{name:'整场判断',exact:true}).click();
    const dialog=f.page.getByRole('dialog');
    await dialog.getByRole('button',{name:'跨户额度试算'}).click();
    assert.deepEqual(f.writes,[]);
    await dialog.getByText(/真实调整须另行授权/u).waitFor();
    assert.equal(await dialog.getByLabel('接收户',{exact:true}).inputValue(),'');
    await dialog.getByLabel('转出户',{exact:true}).selectOption(a);
    await dialog.getByLabel('转移配置额度（元）').fill('35.05');
    await dialog.getByRole('button',{name:'运行模拟'}).click();
    await dialog.getByRole('heading',{name:'合格接收户'}).waitFor();
    assert.equal(await dialog.getByRole('heading',{name:'模拟结果'}).count(),0);
    await dialog.getByRole('button',{name:'选 '+b+' 试算',exact:true}).click();
    const result=dialog.locator('[data-allocation-result]');
    await result.getByRole('heading',{name:'模拟结果'}).waitFor();
    assert.match(await result.innerText(),/转出户模拟后保留\s*¥314\.95/u);
    assert.match(await result.innerText(),/接收户模拟后额度\s*¥235\.05/u);
    await dialog.getByText('分户配置、预占与实耗',{exact:true}).click();
    assert.match(await dialog.innerText(),/整户本场观测实耗增量\s*¥42\.31/u);
    assert.match(await dialog.innerText(),/未决上调预占额\s*¥4\.00/u);
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await dialog.getByLabel('转移配置额度（元）').fill('1');
    assert.equal(await result.getByRole('heading',{name:'模拟结果'}).count(),0);

    active=false;
    await dialog.getByRole('button',{name:'更新试算依据'}).click();
    await dialog.getByText('当前缺少双方分享授权。',{exact:true}).waitFor();
    assert.equal(await dialog.getByLabel('转出户',{exact:true}).count(),0);
    assert.doesNotMatch(await dialog.innerText(),new RegExp(a+'|'+b,'u'));
    await dialog.getByRole('button',{name:'返回整场判断'}).click();
    await dialog.getByRole('button',{name:'跨户额度试算'}).waitFor();
    assert.deepEqual(f.writes.map(call=>[call.path,call.csrf,call.data]),[
      ['live-plans/'+plan.id+'/'+path,'local-orgbravo',{fromAccountId:a,amountFen:3505}],
      ['live-plans/'+plan.id+'/'+path,'local-orgbravo',{fromAccountId:a,toAccountId:b,amountFen:3505}],
    ]);
    assert.deepEqual(f.errors,[]);
  });
