import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { historicalSessions, historicalState, historicalRound } from '../src/dashboard/history.mjs';

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'desk-history-'));
  const original=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  t.after(()=>{
    if (original===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=original;
    rmSync(home,{recursive:true,force:true});
  });
  const dir=join(home,'oceanengine-ad-monitor-public','0.2e'), path=join(dir,'sessions.sqlite3');
  const open=()=>{ mkdirSync(dir,{recursive:true}); return new DatabaseSync(path); };
  return {dir,path,open};
}

test('首次使用只读历史接口不会创建旧库或目录',t=>{
  const {dir}=fixture(t);
  assert.deepEqual(historicalSessions(),[]);
  assert.equal(historicalState('legacy:missing'),null);
  assert.equal(historicalRound('legacy:missing','r'),null);
  assert.equal(existsSync(dir),false);
});

test('缺少新版表或列仍能查看历史，跳过新看板/单笔场次和排除项',t=>{
  const {open}=fixture(t);
  const db=open();
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('seen'),('other'),('desk-running'),('control-once-123')");
  db.close();
  assert.deepEqual(historicalSessions({excludeIds:['legacy:other']}).map(s=>s.id),['legacy:seen']);
  assert.deepEqual(historicalSessions({limit:1}).map(s=>s.id),['legacy:other']);
  assert.deepEqual(historicalState('legacy:seen').rounds,[]);
  assert.equal(historicalState('legacy:seen').session.createdAt,null);
  assert.equal(historicalState('legacy:desk-running'),null);
  assert.equal(historicalState('legacy:control-once-123'),null);
  assert.equal(historicalState('seen'),null);
});

test('多户历史按账本口径显示基线及当日，按户匹配相同项目 ID 并裁剪隐私字段',t=>{
  const {open,path}=fixture(t);
  const db=open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,anchor TEXT,accounts TEXT,zone TEXT,active INTEGER);
    INSERT INTO sessions VALUES('old','主播','["101","102"]','Asia/Taipei',1);
    CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT,PRIMARY KEY(session_id,round_id));
    CREATE TABLE knowledge_packets(session_id TEXT,round_id TEXT,reports_json TEXT,PRIMARY KEY(session_id,round_id));
    CREATE TABLE actions(sessionId TEXT,accountId TEXT,projectId TEXT,field TEXT,status TEXT,oldValue TEXT,newValue TEXT,
      observed TEXT,updatedAt TEXT,reason TEXT,note TEXT,actionKey TEXT);
    INSERT INTO actions VALUES('old','101','123','project-switch','verified','on','off','off','2026-11-28T07:10:11Z','sensitive','sensitive','secret');
    INSERT INTO actions VALUES('old','999','123','project-switch','verified','on','off','off','2026-11-28T07:10:11Z','','','');
  `);
  const total = (spendYuan,orders)=>({spendYuan,orders,impressions:20,clicks:4});
  function packet(at) {
    return {dayTotals:total(12.56,3),totals:total(1.21,1),recent:total(0.99,0),accounts:['101','102'].map((accountId,i)=>({
      accountId,day:'2026-11-28',capturedAt:at,updatedAt:'2026-11-28T15:08:00+08:00',status:'ok',
      projects:[{id:'123',name:'计划'+accountId,switchOn:i===0,dayTotals:total(i?7.33:5.23,i?2:1)}]}))};
  }
  const insert=db.prepare('INSERT INTO rounds VALUES(?,?,?)');
  insert.run('old','round1',JSON.stringify(packet('2026-11-28T07:09:00Z')));
  insert.run('old','round2',JSON.stringify(packet('2026-11-28T07:10:00Z')));
  insert.run('old','bad',JSON.stringify({accounts:[],dayTotals:null}));
  db.prepare('INSERT INTO knowledge_packets VALUES(?,?,?)').run('old','round2',JSON.stringify([
    {accountId:'102',workspace:{secret:'sensitive'},projects:[{id:'123',funnel:{'进房率':0.1,secret:'sensitive'},materials:[
      {id:'55',name:'素材',spend:2.34,impr:5,pay:0,clicks:0,switchOn:false},
      {id:'55',name:'sensitive',accountId:'999'}],materialCount:8}]}]));
  db.close();
  const hash = ()=>createHash('sha256').update(readFileSync(path)).digest('hex');
  const before=hash();
  const result = historicalState('legacy:old');
  assert.equal(result.session.status,'stopped');
  assert.equal(result.session.ledgerActive,true);
  assert.equal(result.session.createdAt,Date.parse('2026-11-28T07:09:00Z'));
  assert.equal(result.session.accountIds.length,2);
  assert.equal(result.rounds[0].id,'bad'); assert.ok(result.rounds[0].error);
  const [a,b]=result.rounds[1].projects;
  assert.equal(a.accountId,'101'); assert.equal(b.accountId,'102');
  assert.equal(a.spendFen,523); assert.equal(a.materialsRecorded,false);
  assert.equal(b.materials.length,1); assert.equal(b.materials[0].spendFen,234); assert.equal(b.materials[0].paid,0);
  assert.deepEqual(b.funnel,{'进房率':0.1});
  assert.equal(result.rounds[1].spendFen,1256); assert.equal(result.rounds[1].deltaSpendFen,121); assert.equal(result.rounds[1].deltaPaid,1);
  assert.equal(result.rounds[2].projects,undefined);
  assert.equal(result.actions.length,1); assert.equal(result.actions[0].observed,false);
  assert.doesNotMatch(JSON.stringify(result),/sensitive|secret/);
  assert.equal(historicalRound('legacy:old','round1').projects.length,2);
  assert.equal(historicalRound('legacy:old','absent'),null);
  assert.equal(hash(),before);
});

test('历史汇总混入场外户或重复账户时，金额和归因次数显示缺失',t=>{
  const db=fixture(t).open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, accounts TEXT); INSERT INTO sessions VALUES('old','["1","2"]');
    CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT,PRIMARY KEY(session_id,round_id))`);
  for (const [key,ids] of [['foreign',['1','2','3']],['duplicate',['1','1']]]) {
    db.prepare('INSERT INTO rounds VALUES(?,?,?)').run('old',key,JSON.stringify({
      accounts:ids.map(accountId=>({accountId})),dayTotals:{spendYuan:10000},totals:{orders:9}
    }));
  }
  db.close();
  for (const key of ['foreign','duplicate']) {
    const result=historicalRound('legacy:old',key);
    assert.ok(result.error);
    assert.equal(result.spendFen,null);
    assert.equal(result.deltaPaid,null);
  }
});

test('旧场次回退到采样时间时标注来源，同一平台时刻的两种时区表示可合并',t=>{
  const db=fixture(t).open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,accounts TEXT);
    INSERT INTO sessions VALUES('old','["1","2"]');
    CREATE TABLE knowledge_session_meta(session_id TEXT,started_ms INTEGER);
    INSERT INTO knowledge_session_meta VALUES('old',-1);
    CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT)`);
  const first='2026-12-01T02:00:00.123450Z',second='2026-12-01T10:00:00.12345+08:00';
  const accounts=[first,second].map((updatedAt,i)=>({accountId:String(i+1),updatedAt,capturedAt:first}));
  db.prepare('INSERT INTO rounds VALUES(?,?,?)').run('old','clock',JSON.stringify({accounts,dayTotals:{spendYuan:0}}));
  db.close();
  const {session,rounds:[round]}=historicalState('legacy:old');
  assert.equal(session.createdAt,Date.parse(first));
  assert.equal(session.createdAtSource,'first_capture');
  assert.equal(round.platformAt,Date.parse(first));
  assert.equal(round.platformTime,first);
});

test('旧报表的坏日期、缺时刻或漏户不能确定整场平台时间，微秒不同仍显示时间范围',t=>{
  const db=fixture(t).open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,accounts TEXT);
    INSERT INTO sessions VALUES('old','["1","2"]');
    CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT)`);
  const later='2026-03-02T02:00:00.123402Z',earlier='2026-03-02T10:00:00.123401+08:00';
  const rows={invalid:['2026-02-30T02:00:00.123402Z',later],missing:[later,null],absent:[later],different:[later,earlier]};
  for (const [id,times] of Object.entries(rows)) {
    const accounts=times.map((updatedAt,i)=>({accountId:String(i+1),updatedAt}));
    db.prepare('INSERT INTO rounds VALUES(?,?,?)').run('old',id,JSON.stringify({accounts,dayTotals:{spendYuan:0}}));
  }
  db.close();
  for (const id of Object.keys(rows)) {
    const round=historicalRound('legacy:old',id);
    assert.equal(round.platformAt,null,id);
    assert.equal(round.platformTime,id==='different'?earlier+' 至 '+later:null,id);
  }
});

test('整场统计日需要每户同一有效日期，明确跨日不合计，老库未记录日期时保留已存金额',t=>{
  const db=fixture(t).open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,accounts TEXT); INSERT INTO sessions VALUES('old','["1","2"]');
    CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT)`);
  const day='2024-02-29',bad='2026-02-30';
  const cases=[
    [[day,day],day,true],[[day,null],null,true],[[bad,bad],null,true],[[null,null],null,true],
    [[day],null,false],[[day,'2024-03-01'],null,false],
  ];
  for (const [index,[days]] of cases.entries()) {
    const accounts=days.map((day,i)=>({accountId:String(i+1),...(day && {day})}));
    db.prepare('INSERT INTO rounds VALUES(?,?,?)').run('old',String(index),JSON.stringify({accounts,
      dayTotals:{spendYuan:12,orders:2},totals:{spendYuan:6,orders:1}}));
  }
  db.close();
  for (const [index,[,expectedDay,known]] of cases.entries()) {
    const row=historicalRound('legacy:old',String(index));
    assert.equal(row.statDate,expectedDay);
    assert.deepEqual([row.spendFen,row.paid,row.deltaSpendFen,row.deltaPaid],known?[1200,2,600,1]:[null,null,null,null]);
  }
});

test('按公司读取旧账本列表和详情，同一场的全部户号均需归属，名单过滤先于分页',t=>{
  const db=fixture(t).open();
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,accounts TEXT); CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT)");
  const add=db.prepare('INSERT INTO sessions VALUES(?,?)');
  for(const [id,scope] of [['own','["21","23"]'],['cross','["21","31"]'],['foreign','["31"]'],['missing','[]'],['bad','["21",null]'],['malformed','?']]) {
    add.run(id,scope);
    db.prepare('INSERT INTO rounds VALUES(?,?,?)').run(id,'round','{}');
  }
  db.close();
  const accountIds=new Set(['21','23']);
  assert.deepEqual(historicalSessions({limit:1,accountIds}).map(s=>s.id),['legacy:own']);
  assert.equal(historicalState('legacy:own',{accountIds}).session.id,'legacy:own');
  assert.equal(historicalRound('legacy:own','round',{accountIds}).id,'round');
  for(const sid of ['cross','foreign','missing','bad','malformed']) {
    assert.equal(historicalState('legacy:'+sid,{accountIds}),null);
    assert.equal(historicalRound('legacy:'+sid,'round',{accountIds}),null);
  }
  assert.deepEqual(historicalSessions({accountIds:[]}),[]);
});

test('旧账本操作列表从本场可展示的收据中取最新 120 条',t=>{
  const db=fixture(t).open();
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,accounts TEXT);
    INSERT INTO sessions VALUES('old','["101"]');
    CREATE TABLE actions(sessionId TEXT,accountId TEXT,projectId TEXT,field TEXT,status TEXT)`);
  const insert=db.prepare("INSERT INTO actions VALUES('old',?,?,?,'verified')");
  for (let i=1;i<=125;i++) insert.run('101',String(i),'project-switch');
  for (let i=0;i<55;i++) {
    insert.run('999','1','project-switch');
    insert.run('101','1','unknown');
    insert.run('101','bad','project-switch');
  }
  db.close();
  const {actions}=historicalState('legacy:old',{accountIds:['101']});
  assert.deepEqual(actions.map(a=>a.projectId),Array.from({length:120},(_,i)=>String(125-i)));
});
