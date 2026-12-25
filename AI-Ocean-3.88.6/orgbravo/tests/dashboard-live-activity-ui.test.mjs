import assert from 'node:assert/strict';
import test from 'node:test';
import {renderLiveWall} from '../src/dashboard/web/live-wall.mjs';

const at=Date.parse('2026-12-01T10:05:00Z');
const scope={at,accountId:'001',sessionId:'desk-simulated-show',collectionSource:'browser'};
const plan={id:'simulated-plan',company:'orgbravo',anchor:'测试主播',douyinId:'测试直播间',status:'ended',
  startsAt:new Date(at-60_000).toISOString(),endsAt:new Date(at+30_000).toISOString(),
  accountIds:[scope.accountId],accounts:[{accountId:scope.accountId}]};
function logs(wall,extra={}) {
  const html=renderLiveWall({...plan,wall,...extra},{now:at+75_000});
  const panel=html.match(/<section class="lw-panel lw-logs">([\s\S]*?)<\/section>/u);
  assert.ok(panel,'大屏显示本场记录栏');
  return panel[1];
}

test('同一指令一条记录，按原键列出实际点击、未核实回执和排期结束后的独立回读',()=>{
  const reason='对照两轮 <b>新增花费</b> 与付费',note='按原项目复核';
  const operation={...scope,kind:'operation',id:'ai-local-key',source:'auto',roundId:'round-b',
    edition:'standard',projectId:'00901',expected:true,oldObserved:true,desired:false,observed:false,
    status:'verified',browserClick:'clicked',readbackObserved:false,readbackAt:at+65_000,updatedAt:at+66_000,reason,note,events:[
      {phase:'queued',at,status:'queued',note:reason},
      {phase:'precheck',at:at+1000,status:'observed',observed:true},
      {phase:'dispatched',at:at+2000,status:'dispatched'},
      {phase:'browser',at:at+3000,status:'clicked'},
      {phase:'result',at:at+4000,status:'uncertain',observed:null,note:'独立读数暂缺'},
      {phase:'recheck',at:at+60_000,status:'running'},
      {phase:'readback',at:at+65_000,status:'observed',observed:false},
      {phase:'recheck',at:at+66_000,status:'verified',observed:false,note},
    ]};
  const html=logs({activity:[operation],actions:[{...operation,note:'兼容字段里的同一指令'}]});
  assert.equal((html.match(/class="lw-action"/gu) || []).length,1);
  assert.match(html,/AI 调控指令/u);
  assert.match(html,/户号 001 · 智擎版 项目 00901/u);
  assert.match(html,/实页原值 开启 → 目标 关闭 · 独立回读 关闭/u);
  assert.match(html,/请求键 ai-local-key/u);
  assert.ok(html.includes('最近更新 <time datetime="'+new Date(operation.updatedAt).toISOString()+'"'));
  assert.ok(html.includes('登记 <time datetime="'+new Date(at).toISOString()+'"'));
  assert.match(html,/原因 对照两轮 &lt;b&gt;新增花费&lt;\/b&gt; 与付费/u);
  assert.match(html,/data-company="orgbravo" data-id="desk-simulated-show"/u);
  assert.doesNotMatch(html,/<b>新增花费|兼容字段里的同一指令/u);
  assert.equal((html.match(/按原项目复核/gu) || []).length,1);
  const events=html.slice(html.indexOf('class="lw-receipts"'));
  const labels=['实页原值 开启','提交许可已签发','浏览器已点击','操作回执 · 待核实 · 回执记录值 未记录',
    '开始只读复核','独立刷新回读 关闭','后续复核回执 · 目标值已核实 · 回执记录值 关闭'];
  let last=-1;
  for (const label of labels) {
    const next=events.indexOf(label);
    assert.ok(next>last,label);
    last=next;
  }
  assert.ok(events.includes(new Date(at+66_000).toISOString()));
});

test('独立回读、签发许可、提交前原值变化或旧回执都不能作为已点击的证据',()=>{
  const action={...scope,kind:'operation',id:'manual-key',source:'manual',edition:'standard',projectId:'00901',
    expected:true,desired:false,reason:'当场指令',status:'verified',observed:false};
  const verified=logs({activity:[{...action,events:[
    {phase:'dispatched',status:'dispatched',at},
    {phase:'result',status:'verified',observed:false,at:null},
  ]}]});
  assert.match(verified,/提交许可已签发/u);
  assert.match(verified,/期望原值 开启 → 目标 关闭 · 回执记录值 关闭/u);
  assert.match(verified,/时间未记录 · 操作回执 · 目标值已核实/u);
  assert.doesNotMatch(verified,/浏览器已点击|独立回读|独立刷新回读/u);

  const skipped=logs({activity:[{...action,status:'skipped',oldObserved:false,browserClick:'not_clicked',
    events:[{phase:'browser',status:'not_clicked',at}],note:'旧值已变化'}]});
  assert.match(skipped,/浏览器确认未点击 · 已跳过/u);
  assert.match(skipped,/实页原值 关闭 → 目标 关闭 · 回执记录值 关闭 · 期望原值 开启/u);
  assert.doesNotMatch(skipped,/浏览器已点击|独立刷新回读/u);
  const unchanged=logs({activity:[{...action,status:'unchanged',oldObserved:true,browserClick:'not_clicked',
    readbackObserved:false,events:[{phase:'result',status:'unchanged',at,observed:false}]}]});
  assert.match(unchanged,/浏览器确认未点击 · 已是目标值/u);
  assert.match(unchanged,/实页原值 开启 → 目标 关闭 · 独立回读 关闭/u);
  assert.match(unchanged,/操作回执 · 已是目标值 · 回执记录值 关闭/u);
  assert.doesNotMatch(unchanged,/原值已符合|浏览器已点击/u);
  const queued=logs({activity:[{...action,status:'queued',observed:null,events:[]}]});
  assert.match(queued,/项目开关 · 排队中/u);
  assert.doesNotMatch(queued,/浏览器已点击|提交许可已签发|class="lw-receipts"/u);
});

test('同 ID 两个版本的建议、金额草案和未分析轮次均保持非执行语义',()=>{
  const row={...scope,kind:'decision',source:'ai',projectId:'00901'};
  const html=logs({activity:[
    {...row,edition:'marketing',objectLabel:'单元 ID',collectionSource:'api',action:'pause',status:'suggested',reason:'等待回传'},
    {...row,edition:'standard',action:'hold',status:'no_action',reason:'维持当前开关'},
    {...row,kind:'proposal',edition:'standard',action:'budget',expected:'0 元',target:'50 元',
      reason:'小额测试',reviewWhen:'再采两轮'},
    {...row,kind:'proposal',projectId:null,action:'create',target:'测试广告组',reason:'有待复查'},
    {...scope,kind:'analysis',source:'api',collectionSource:'api',status:'off',reason:'本轮仅采集报表'},
    {...scope,kind:'analysis',source:'ai',status:'skipped',reason:'读数未更新'},
    {...scope,kind:'analysis',source:'ai',status:'failed',reason:'模拟模型超时'},
    {...scope,kind:'analysis',source:'ai',status:'no_action',reason:'本轮暂不调整'},
    {...scope,kind:'analysis',source:'ai',status:'unknown'},
  ]});
  for (const text of ['标准版 单元 ID 00901','智擎版 项目 00901','暂停 · 未执行','采样原值 未记录 → 建议目标 关闭',
    '维持现状 · 无操作','预算草案 · 未执行','采样原值 0 元 → 草案目标 50 元','复查条件 再采两轮',
    '拟建广告','拟用配置 测试广告组','本轮未启动后台分析','已跳过分析','读数未更新','分析失败','模拟模型超时',
    '本轮无操作','分析状态未知']) assert.ok(html.includes(text),text);
  assert.doesNotMatch(html,/请求键|调控指令|浏览器已点击|提交许可已签发|class="lw-receipts"/u);
});

test('新版空时间线不混入兼容字段，只有旧服务回到已有操作记录',()=>{
  const old={...scope,id:'manual-old',projectId:'0012',source:'manual',status:'uncertain',
    expected:null,desired:false,observed:null,note:'旧操作待核'};
  const scheduled=logs({activity:[],actions:[old]},{autoCollect:true});
  assert.match(scheduled,/暂无本场 AI 判断或广告操作记录/u);
  assert.match(scheduled,/排期自动采样只读取投放数据/u);
  assert.doesNotMatch(scheduled,/旧操作待核/u);
  const legacy=logs({actions:[old]});
  assert.match(legacy,/人工操作/u);
  assert.match(legacy,/旧操作待核/u);
  assert.match(legacy,/回读 未记录/u);
  assert.match(logs(undefined),/服务升级后刷新/u);
});

test('只有实际关联分钟分析的条目展示双源证据时间，缺源记录单独说明',()=>{
  const item={...scope,source:'ai',kind:'decision',edition:'standard',projectId:'9001',
    action:'pause',status:'suggested',reason:'对照两源的新数据'};
  const fused=logs({activity:[{...item,analysisSource:'fusion',apiSampledAt:at-31_000,browserSampledAt:at}]});
  assert.ok(fused.includes('本分钟分析依据 · API 报表采样 <time datetime="'+new Date(at-31_000).toISOString()+'"'));
  assert.ok(fused.includes('浏览器采样 <time datetime="'+new Date(at).toISOString()+'"'));
  assert.match(fused,/仅建议暂停 · 未执行/u);
  assert.doesNotMatch(logs({activity:[item]}),/本分钟分析依据/u);
  const missing=logs({activity:[{...scope,source:'fusion',collectionSource:'fusion',kind:'analysis',
    status:'missing_evidence',reason:'等待该户本分钟的 API 报表'}]});
  for (const label of ['API 与浏览器','本分钟未分析','记录 <time','等待该户本分钟的 API 报表']) {
    assert.ok(missing.includes(label),label);
  }
  assert.doesNotMatch(missing,/AI 建议|本分钟分析依据|浏览器已点击|请求键/u);
});
