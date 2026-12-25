import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,options,plan,now,a,b,projectId} from './helpers/managed-ui-fixture.mjs';

test('下播关停中显式预约，丢回执按原键重试，登记与关停核验分开显示',{...options,timeout:60000},async t=>{
  const expiresBy=Date.parse(plan.endsAt),earliestAt=Date.parse('2026-12-07T09:36:00+08:00');
  const preview={planId:plan.id,revision:'rev-9',digest:'f'.repeat(64),enabled:true,asOf:now,latest:null,
    scheduling:{available:true,earliestAt,expiresBy,latest:null},members:[
      {accountId:a,sid:'scheduled-fixture-a',canClose:true,projectIds:[projectId],ledgerProjectIds:[projectId],uncoveredEditions:['marketing']},
      {accountId:b,sid:'scheduled-fixture-b',canClose:false,projectIds:[],ledgerProjectIds:[],uncoveredEditions:['marketing']},
    ]};
  let stored,abortFirst=true;
  const f=await fixture(t,async({part,post,data,route,ok})=>{
    if (part==='close-preview' && !post) {await ok(preview);return true;}
    if (part==='close-schedule' && post) {
      stored={planId:plan.id,requestKey:data.requestKey,runAt:data.runAt,expiresAt:data.expiresAt,at:now,
        members:data.members,keepReview:data.keepReview,status:'scheduled',batch:null};
      if (abortFirst) {abortFirst=false;await route.abort('failed');} else await ok(stored);
      return true;
    }
    if (stored && part==='close-schedules/'+stored.requestKey && !post) {await ok(stored);return true;}
    return false;
  });
  f.p.managedDeliveryFull=true;f.page.setDefaultTimeout(8000);
  await f.goto('live-plans/'+plan.id);
  await f.page.getByRole('button',{name:'下播关停',exact:true}).click();
  const dialog=f.page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('预约执行时刻').count(),0);
  await dialog.getByRole('button',{name:'预约到点关停'}).click();
  await dialog.getByText(/到达授权截止/u).waitFor();
  await dialog.getByText('最早可执行',{exact:true}).waitFor();
  assert.equal(await dialog.getByLabel('预约执行时刻').inputValue(),'');
  assert.equal(await dialog.getByLabel('预约执行时刻').getAttribute('min'),'2026-12-07T09:36:00');
  assert.equal(await dialog.locator('[value=close]:checked').count(),0);
  assert.equal(f.writes.length,0);
  await dialog.locator(`[data-close-account="${a}"]`).getByLabel('关停本户清单').check();
  await dialog.getByLabel('预约执行时刻').fill('2026-12-07T09:35');
  assert.equal(await dialog.getByLabel('预约执行时刻').evaluate(el=>el.validity.rangeUnderflow),true);
  await dialog.getByLabel('预约执行时刻').fill('2026-12-07T09:38');
  await dialog.getByLabel('关停授权截止').fill('2026-12-07T09:39');
  await dialog.getByLabel('保留已有预约复盘').check();
  await dialog.getByLabel('已逐户核对完整清单并授权按预约时刻关停').check();
  const submit=dialog.getByRole('button',{name:'确认预约关停'});
  await submit.click();await dialog.getByRole('alert').filter({hasText:/保留原请求键/u}).waitFor();
  await submit.click();await dialog.getByRole('heading',{name:/等待预约时刻/u}).waitFor();
  const [first,retry]=f.writes;
  assert.deepEqual(first,retry);
  assert.equal(first.csrf,'local-orgbravo');assert.equal(first.path,'live-plans/'+plan.id+'/close-schedule');
  assert.equal(first.data.runAt,Date.parse('2026-12-07T09:38:00+08:00'));
  assert.equal(first.data.expiresAt,Date.parse('2026-12-07T09:39:00+08:00'));
  assert.deepEqual(first.data.members,[{accountId:a,intent:'close',projectIds:[projectId]},{accountId:b,intent:'handoff',projectIds:[]}]);
  assert.equal(await dialog.getByRole('button',{name:'查看关停批次与回读'}).count(),0);
  stored={...stored,retryAt:stored.runAt+1000,reason:'授权目录暂时不可用'};
  await dialog.getByRole('button',{name:'刷新原预约'}).click();
  await dialog.getByRole('heading',{name:/等待重新核对/u}).waitFor();
  await dialog.getByText('授权目录暂时不可用',{exact:true}).waitFor();
  stored={...stored,status:'launched',batch:{planId:plan.id,requestKey:stored.requestKey,id:'fixture-batch',at:stored.runAt,
    expiresAt:stored.expiresAt,finishedAt:null,status:'processing',verifiedStopped:false,members:[
      {...stored.members[0],sid:'scheduled-fixture-a',status:'blocked',reason:'平台回读尚缺'},
      {...stored.members[1],sid:'scheduled-fixture-b',status:'handedOff'},
    ]}};
  await dialog.getByRole('button',{name:'刷新原预约'}).click();
  await dialog.getByRole('button',{name:'查看关停批次与回读'}).click();
  await dialog.getByText('平台回读尚缺',{exact:true}).waitFor();
  assert.match(await dialog.innerText(),/尚不能确认指定范围全部关停/u);
  f.p.aiMode={mode:'observe',revision:'rev-closing',canConfigure:false,partial:true,scheduledClosing:true};
  Object.assign(f.mode,{mode:'observe',revision:'rev-closing',canConfigure:false});
  await f.page.reload();
  await f.page.getByText('预约关停处理中，可关闭 AI 停止后续点击',{exact:true}).waitFor();
  const off=f.page.getByRole('button',{name:'关闭',exact:true});
  assert.equal(await off.isEnabled(),true);
  await off.click();
  await f.page.getByText('本场 AI 已关闭，自动采集继续。',{exact:true}).waitFor();
  assert.equal(f.writes.at(-1).path,'live-plans/'+plan.id+'/mode');
  assert.deepEqual(f.writes.at(-1).data,{mode:'observe',expectedRevision:'rev-closing'});
  assert.deepEqual(f.errors,[]);
});
