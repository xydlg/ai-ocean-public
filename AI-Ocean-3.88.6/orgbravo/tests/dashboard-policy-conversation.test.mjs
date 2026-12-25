import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard} from '../src/dashboard/store.mjs';
import {conversation} from '../src/dashboard/conversation.mjs';

test('逐户咨询只发送本户原始模型判断，整场金额、缺户、锁清单和本地风险快照不进入任何层',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'policy-consult-')),{db,close}=openDashboard(dir,{company:'orgbravo'});
  t.after(()=>{close();rmSync(dir,{recursive:true,force:true});});
  const now=Date.now(),s={id:'sid-a',accountId:'001',goal:'观察本户',mode:'auto',sampleSource:'browser',projectIds:['007'],shareHistory:false,
    policyV1:{lockedProjects:[{accountId:'other-account-b',projectId:'77333'}]}};
  db.prepare("INSERT INTO shows(id,created,config,status,mode,next_at) VALUES(?,?,'{}','running','auto',?)").run(s.id,now,now);
  const p={accountId:'001',company:'orgbravo',statDate:'2026-12-07',projects:[],projectCount:0,deltaSpendFen:2700};
  const privateData={observedSpendFen:987654321,gaps:['other-account-b 断流！']};
  const original={projectId:'007',action:'hold',reason:'本户平台时钟未推进',edition:'standard'};
  const result={businessFactsVersion:1,usedOpeningHistory:false,summary:'等待本户新证据',decisions:[{...original,permission:{reason:'内部',evidence:privateData},arbitrary:privateData}],
    proposals:[{kind:'budget',projectId:'007',target:'本户草案',reason:'待复核',reviewWhen:'下次采样',other:privateData}],
    projectWarnings:[{reason:'other-account-b'}],policyStatus:privateData};
  db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES('r-a',?,?,1,?,?,'done',?)")
    .run(s.id,now,JSON.stringify(p),JSON.stringify(p),JSON.stringify(result));
  const mixed={...p,accountId:'other-account-b',deltaSpendFen:987654321};
  db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES('wrong-account',?,?,1,?,?,'done',?)")
    .run(s.id,now+1,JSON.stringify(mixed),JSON.stringify(mixed),JSON.stringify({summary:'other-account-b',decisions:[]}));
  let sent;
  const chat=conversation({db,engine:{need:()=>s,model:()=>'offline',reasoningEffort:()=>'',reviews:{knowledge:()=>null,state:()=>null}},
    checkModel:async()=>{},ai:{status:async()=>({connected:true,sharing:true}),analyze:async req=>{sent=req;return {answer:'本户仍需补证'};}}});
  await chat.ask({sessionId:s.id,key:'local-question',question:'本户当前依据是什么？',consent:true});
  assert.doesNotMatch(sent.input,/987654321|other-account-b|77333|policyStatus|projectWarnings|permission/);
  const {facts}=JSON.parse(sent.input);
  assert.deepEqual(facts.latestDecision.decisions,[original]);
  assert.equal(facts.latestDecision.proposals[0].target,'本户草案');
  assert.equal(facts.rounds[0].data.deltaSpendFen,2700);
  assert.match(sent.instructions,/智擎账本基线/);
});
