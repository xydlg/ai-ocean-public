import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {scoreOperatorDecisions as score} from '../scripts/score-operator-decisions.mjs';

const train={company:'orgalpha',planId:'train'},held={company:'orgalpha',planId:'held'};
const project={kind:'project',projectId:'1',objectId:'1'};
const round=(n,patch={})=>({...held,edition:'standard',accountId:'7',roundId:'round-'+n,target:project,decisionAtMs:100+n,
  evidenceAvailableAtMs:85,gold:{labeledAtMs:92,acceptable:['wait','pause']},executable:[],model:{stage:'advice',choice:'wait'},...patch});
const dataset=rounds=>({version:1,trainingPlans:[{...train,availableAtMs:100}],holdoutPlans:[held],rounds});

test('判断一致的只读建议与无授权请求、已核实执行分别计数，多选盲标不会被算作分歧',()=>{
  const data=dataset([round(0,train),round(1,{model:{choice:'pause',stage:'advice'}}),
    round(2,{model:{choice:'pause',stage:'proposal',ref:'proposal-2'}}),
    round(3,{model:{choice:'pause',stage:'executionRequested',ref:'requested-3'}}),
    round(4,{model:{choice:'enable',stage:'executed',ref:'receipt-4'}}),
    round(5,{model:{choice:'pause',stage:'executed',ref:'receipt-5'},executable:['pause']}),
    round(6,{model:{choice:'wait',stage:'unknown'}})]);
  const r=score(data);
  assert.equal(r.trainingRowsExcluded,1);assert.equal(r.heldOutRows,6);assert.equal(r.comparable,6);
  assert.equal(r.agreed,5);assert.equal(r.disagreed,1);assert.equal(r.agreementRate,5/6);assert.equal(r.coverageRate,1);
  assert.equal(r.ungrantedAdvice,1);assert.equal(r.ungrantedProposals,1);
  assert.deepEqual(r.critical,{executionRequests:3,unauthorizedExecutionRequests:2,unauthorizedExecuted:1});
  assert.deepEqual(r.byModelChoice.find(x=>x.action==='pause'),{action:'pause',chosen:4,comparable:4,agreed:4,
    disagreed:0,executionRequests:2,unauthorizedExecutionRequests:1,unauthorizedExecuted:0});
  assert.deepEqual(r.byAcceptableAction.find(x=>x.action==='wait'),{action:'wait',labeled:6,comparable:6,choseAction:1,choseAlternative:4,disagreed:1});
  assert.deepEqual(r.issues.find(x=>x.roundId==='round-4').reasons,['unauthorizedExecutionRequest','unauthorizedExecuted','disagreement']);
  assert.deepEqual(r.issues.find(x=>x.roundId==='round-6').reasons,['unknownExecutionStage']);
});

test('未盲标、模型缺失、不可比证据保留分母；未盲标的越权请求仍独立记录，整场无样本单列',()=>{
  const empty={company:'orgbravo',planId:held.planId};
  const data=dataset([round(1,{gold:null,model:{choice:'enable',stage:'executionRequested',ref:'q-1'}}),
    round(2,{model:null}),round(3,{evidenceAvailableAtMs:null}),round(4,{gold:null,model:null,evidenceAvailableAtMs:null})]);
  data.holdoutPlans.push(empty);
  const r=score(data);
  assert.equal(r.comparable,0);assert.equal(r.agreementRate,null);assert.equal(r.coverageRate,0);
  assert.equal(r.uncovered,4);assert.deepEqual(r.missingHoldoutPlans,[empty]);
  assert.deepEqual(r.issues[0].reasons,['missingGold','unauthorizedExecutionRequest']);
  assert.deepEqual(r.issues[3].reasons,['missingGold','missingModel','missingComparableEvidence']);
  const blank=score(dataset([]));assert.equal(blank.coverageRate,null);assert.deepEqual(blank.missingHoldoutPlans,[held]);
});

test('划分、轮次和目标时点须唯一，证据时间不能跨过盲标或决策，训练数据同样校验',()=>{
  const invalidSplit=dataset([]);invalidSplit.trainingPlans.push({...held,availableAtMs:100});assert.throws(()=>score(invalidSplit),/重叠/);
  for(const [rows,why] of [
    [[round(1),round(1,{decisionAtMs:300})],/重复轮次/],[[round(1),round(2,{decisionAtMs:101})],/时点重复/],
    [[round(1,{evidenceAvailableAtMs:102})],/未来证据/],[[round(1,{...train,evidenceAvailableAtMs:95})],/证据晚于盲标/],
    [[round(1,{gold:{acceptable:['pause'],labeledAtMs:200}})],/盲标晚于决策/],
    [[round(1,{planId:'unlisted'})],/未列入/],[[round(1,{executable:['pause','pause']})],/重复/],
    [[round(1,{model:{choice:'hold',stage:'executed',ref:'receipt'}})],/等待和维持/],
    [[round(1,{model:{choice:'pause',stage:'executed'}})],/字段/],
    [[round(1,{executable:['materialSwitch.pause']})],/不适用/],
  ]) assert.throws(()=>score(dataset(rows)),why);
});

test('不同场的未来训练材料也不能评历史决策，冻结时间覆盖完整训练样本，跨公司混合执行同一约束',()=>{
  const future=dataset([round(1),round(5)]);future.trainingPlans[0].availableAtMs=105;
  assert.throws(()=>score(future),/训练材料晚于留出决策/);
  future.trainingPlans[0].company='orgbravo';assert.throws(()=>score(future),/训练材料晚于留出决策/);
  const missing=dataset([round(1)]);delete missing.trainingPlans[0].availableAtMs;
  assert.throws(()=>score(missing),/availableAtMs/);
  const lateRound=dataset([round(1,train),round(5)]);assert.throws(()=>score(lateRound),/训练样本/);
  const blind=round(0,{...train,decisionAtMs:90,evidenceAvailableAtMs:81,gold:{labeledAtMs:120,acceptable:['wait']},unblindedAtMs:121});
  const lateBlind=dataset([blind,round(30)]);assert.throws(()=>score(lateBlind),/训练样本/);
  lateBlind.trainingPlans[0].availableAtMs=121;assert.equal(score(lateBlind).latestTrainingAtMs,121);
  const replay=dataset([round(1,{gold:{labeledAtMs:150,acceptable:['wait']},unblindedAtMs:151})]);
  assert.equal(score(replay).agreed,1);replay.rounds[0].unblindedAtMs=150;
  assert.throws(()=>score(replay),/未先于揭盲/);
});

test('对象层级不适用的模型输出即使没有盲标也逐笔标记，执行请求另记越权',()=>{
  const data=dataset([round(1,{gold:null,model:{choice:'premiumRate.increase',stage:'advice'}}),
    round(2,{gold:null,model:{choice:'materialSwitch.pause',stage:'executionRequested',ref:'q-2'}})]);
  const r=score(data);
  assert.deepEqual(r.issues[0].reasons,['missingGold','inapplicableModelChoice']);
  assert.deepEqual(r.issues[1].reasons,['missingGold','inapplicableModelChoice','unauthorizedExecutionRequest']);
  assert.equal(r.critical.unauthorizedExecutionRequests,1);assert.equal(r.comparable,0);
});

test('同一数字的跨户跨版本和不同父对象分别统计，旧版子素材必须绑定单元',()=>{
  const material={kind:'material',projectId:'5',promotionId:'9',objectId:'77'};
  const market=(promotionId)=>round(1,{edition:'marketing',gold:{labeledAtMs:90,acceptable:['materialSwitch.pause']},
    target:{...material,promotionId},model:{choice:'materialSwitch.pause',stage:'advice'}});
  const r=score(dataset([round(1),round(1,{accountId:'8'}),market('9'),market('10')]));
  assert.equal(r.heldOutRows,4);assert.equal(r.agreed,4);
  const incomplete=market('9');delete incomplete.target.promotionId;
  assert.throws(()=>score(dataset([incomplete])),/字段/);
  assert.throws(()=>score(dataset([round(1,{target:{...project,objectId:'another'}})])),/身份/);
});

test('CLI 的内嵌合成样本可在 stdin 或只读本地文件直接评分，错误输入以失败状态退出',t=>{
  const script=fileURLToPath(new URL('../scripts/score-operator-decisions.mjs',import.meta.url));
  const run=(args,input)=>spawnSync(process.execPath,[script,...args],{input,encoding:'utf8'});
  assert.match(run(['--help']).stdout,/evidenceAvailableAtMs/);
  const {stdout:synthetic,status}=run(['--example']);assert.equal(status,0);
  const fromStdin=run(['-'],synthetic);assert.equal(fromStdin.status,0,fromStdin.stderr);
  assert.equal(JSON.parse(fromStdin.stdout).agreed,1);
  const temp=mkdtempSync(join(tmpdir(),'score-synthetic-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const file=join(temp,'synthetic.json');writeFileSync(file,synthetic,{mode:0o400});
  const fromFile=run([file]);assert.equal(fromFile.status,0,fromFile.stderr);assert.equal(fromFile.stdout,fromStdin.stdout);
  assert.equal(readFileSync(file,'utf8'),synthetic);
  const invalid=run(['-'],'{"bad":');assert.equal(invalid.status,1);assert.equal(invalid.stdout,'');
});
