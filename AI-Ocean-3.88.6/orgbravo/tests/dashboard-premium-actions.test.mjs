import assert from 'node:assert/strict';
import test from 'node:test';
import {premiumEvidenceFromFrames,premiumImpactFromFrame} from '../src/dashboard/premium-actions.mjs';

const now=Date.parse('2026-12-05T05:10:00Z'), accountId='00042', projectId='00012', taskId='00077';
const scope={planId:'p',accountId,projectId,now};
const action={edition:'standard',accountId,projectId,taskId,kind:'premiumRate',expectedRate:'5',targetRate:'7.25'};
const detail={pricingMode:'percent',rate:'5',parentBidFen:10000,taskBidFen:10500,
  audience:{regions:['华东'],genders:['不限'],ages:['不限']}};
const task={id:taskId,projectId,name:'同名人群',status:'未生效',enabled:false,page:1,detail};
const frame=(end,tasks=[task])=>({accountId,startedAt:end-1000,readAt:end,statDate:'2026-12-05',complete:true,projectComplete:true,
  projects:[{id:projectId,page:1,targetTaskComplete:true,targetTaskCount:tasks.length,targetTasks:tasks}]});
const pair=(a,b)=>[frame(now-40_000,a),frame(now-10_000,b)];

test('溢价百分数规范保留原值，任务状态与开关独立，同名仅按原任务 ID 归属',()=>{
  const e=premiumEvidenceFromFrames(pair([task,{...task,id:taskId+'0'}],[task,{...task,id:taskId+'0'}]),scope,action);
  assert.equal(e.kind,'premiumRate');assert.equal(e.observed,'5');assert.equal(e.enabled,false);
  assert.equal(e.status,'未生效');assert.equal(e.parentBidFen,10000);assert.equal(e.taskBidFen,10500);
  assert.equal(e.taskId,taskId);assert.equal(e.refs.length,2);assert.equal(e.materialId,undefined);
  const switched=premiumEvidenceFromFrames(pair(),scope,{kind:'premiumSwitch',edition:'standard',accountId,projectId,taskId,
    expectedEnabled:false,targetEnabled:true});
  assert.equal(switched.observed,false);
});

test('任务归属、计价、父价、开关和人群必须稳定，不混用素材 ID 或绝对价',()=>{
  const other={...task,projectId:'0012'};
  for(const previous of [[other],[],[{...task,id:taskId+'9'}],[task,task],[{...task,enabled:true}],
    [{...task,detail:{...detail,parentBidFen:9999}}],[{...task,detail:{...detail,rate:'50'}}],
    [{...task,detail:{...detail,audience:{...detail.audience,regions:['华南']}}}]]) {
    assert.throws(()=>premiumEvidenceFromFrames(pair(previous,[task]),scope,action));
  }
  for(const update of [{materialId:taskId},{edition:'marketing'},{targetRate:7.25},{expectedRate:'0.05'},
    {targetRate:'007.0'},{accountId:'42'}]) {
    assert.throws(()=>premiumEvidenceFromFrames(pair(),scope,{...action,...update}));
  }
  const abs={...task,detail:{...detail,rate:null,pricingMode:'absolute'}};
  assert.throws(()=>premiumEvidenceFromFrames(pair([abs],[abs]),scope,action),/百分比|计价/u);
  assert.throws(()=>premiumEvidenceFromFrames([frame(now-10_000),frame(now-10_000)],scope,action));
});

test('出价联动检查只接受近期完整父项目清单和逐任务详情，真零与未知分开',()=>{
  const current=frame(now-10_000);
  assert.equal(premiumImpactFromFrame(current,scope,10000).complete,true);
  const zero=premiumImpactFromFrame(frame(now-10_000,[]),scope,10000);
  assert.equal(zero.complete,true);assert.deepEqual(zero.tasks,[]);
  for(const bad of [{...current,accountId:'42'},frame(now-10_000,[{...task,detail:null}]),
    {...current,startedAt:now-70_000},{...current,projects:[{...current.projects[0],targetTaskComplete:false}]}]) {
    assert.equal(premiumImpactFromFrame(bad,scope,10000).complete,false);
  }
  assert.equal(premiumImpactFromFrame(current,scope,9999).complete,false);
});

test('连续未变的父项目配置沿用原证据起点，不能把断链或未来时刻当作连续',()=>{
  const frames=pair();
  for(const f of frames) f.projects[0].continuityFrom=now-180_000;
  assert.equal(premiumImpactFromFrame(frames[1],scope,10000).continuityFrom,now-180_000);
  assert.equal(premiumEvidenceFromFrames(frames,scope,action).continuityFrom,now-180_000);
  frames[1].projects[0].continuityFrom=now+1;
  assert.equal(premiumImpactFromFrame(frames[1],scope,10000).complete,false);
});

test('平台显示的任务价与百分数、父价矛盾时不能向模型或出价调控声称证据齐全',()=>{
  const wrong={...task,detail:{...detail,taskBidFen:10005}};
  assert.throws(()=>premiumEvidenceFromFrames(pair([wrong],[wrong]),scope,action),/任务价|计价/u);
  assert.equal(premiumImpactFromFrame(frame(now-1000,[wrong]),scope,10000).complete,false);
});

test('任务状态占位或全空人群不支持确认，父出价影响也必须注明缺证',()=>{
  for (const row of [{...task,status:'未知'},{...task,status:'—'},
    {...task,detail:{...detail,audience:{regions:[],genders:[],ages:[]}}}]) {
    assert.throws(()=>premiumEvidenceFromFrames(pair([row],[row]),scope,action),/状态|人群/u);
    assert.equal(premiumImpactFromFrame(frame(now-1000,[row]),scope,10000).complete,false);
  }
});

test('调幅确认前展示按已核实父价计算的目标任务价和差额，半分按分舍入，超安全整数不予确认',()=>{
  const r={...task,detail:{...detail,parentBidFen:10,taskBidFen:11}};
  const e=premiumEvidenceFromFrames(pair([r],[r]),scope,{...action,targetRate:'15'});
  assert.deepEqual([e.taskBidFen,e.projectedTaskBidFen,e.deltaTaskBidFen,e.enabled],[11,12,1,false]);
  const down=premiumEvidenceFromFrames(pair(),scope,{...action,targetRate:'1.5'});
  assert.deepEqual([down.projectedTaskBidFen,down.deltaTaskBidFen],[10150,-350]);
  assert.throws(()=>premiumEvidenceFromFrames(pair(),scope,{...action,targetRate:'99999999999999'}),/上限|安全范围/u);
});
