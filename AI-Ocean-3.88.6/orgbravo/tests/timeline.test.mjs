import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { timelineSchema, writeOrderEvent, writeSegment, orderSummary, alignOrder, eventsForSegment } from '../src/timeline/timeline.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE sessions(id TEXT PRIMARY KEY);
    INSERT INTO sessions VALUES ('s1'), ('s2');
    ${timelineSchema}`);
  return db;
}
const base = 1795954800000;
const order = { sessionId:'s1', source:'shop1:oms', orderId:'o1', eventId:'p1', eventType:'paid',
  occurredAtMs:base+1000, amountFen:12900 };
const sentence = { sessionId:'s1', source:'audio', segmentId:'a', revision:1, isFinal:true,
  startMs:base, endMs:base+1000, text:'第一句' };
const lookup = {sessionId:'s1', source:'shop1:oms', orderId:'o1', eventType:'paid', transcriptSource:'audio'};
const reverse = {sessionId:'s1', source:'audio', segmentId:'a', orderSource:'shop1:oms', eventType:'paid'};

test('订单先到、录音稍后回补。点击与付款分别对齐，右边界属于下一句话', t => {
  const db = fixture(t);
  writeOrderEvent(db, order);
  writeOrderEvent(db, {...order,eventType:'click',eventId:'c1',occurredAtMs:base+900,amountFen:null});
  assert.equal(alignOrder(db,lookup).status, 'gap');
  writeSegment(db, sentence);
  writeSegment(db, {...sentence,segmentId:'b',startMs:base+1000,endMs:base+2000,text:'第二句'});
  assert.equal(alignOrder(db,{...lookup,eventType:'click'}).candidates[0].segmentId, 'a');
  const paid = alignOrder(db,lookup);
  assert.equal(paid.candidates[0].segmentId, 'b');
  assert.equal(paid.status,'matched');
  assert.equal(paid.relation,'time_overlap');
  assert.deepEqual(eventsForSegment(db,reverse).events,[]);
  assert.equal(eventsForSegment(db,{...reverse,segmentId:'b'}).events[0].eventId,'p1');
});

test('重复事件、跨场次事件冲突、退款/取消和多笔支付各自有明确语义', t => {
  const db = fixture(t);
  assert.equal(writeOrderEvent(db,order),'inserted');
  assert.equal(writeOrderEvent(db,{...order,receivedAtMs:base+100000}),'duplicate');
  assert.throws(()=>writeOrderEvent(db,{...order,amountFen:0}),/不同/);
  assert.throws(()=>writeOrderEvent(db,{...order,sessionId:'s2'}),/不同/);
  assert.throws(()=>writeOrderEvent(db,{...order,amountFen:1.123}),/amountFen/);
  for (const type of ['refunded','cancelled']) writeOrderEvent(db,{...order,eventId:type,eventType:type});
  writeOrderEvent(db,{...order,eventId:'p2'});
  writeSegment(db,{...sentence,endMs:base+3000});
  assert.equal(alignOrder(db,lookup).status,'ambiguous_event');
  assert.equal(alignOrder(db,{...lookup,eventId:'p2'}).status,'matched');
  assert.deepEqual(eventsForSegment(db,reverse).events.map(e=>e.eventId), ['p1','p2']);
  assert.equal(alignOrder(db,{...lookup,source:'shop2:oms'}).status,'event_not_found');
  assert.equal(alignOrder(db,{...lookup,sessionId:'s2'}).status,'event_not_found');
  assert.throws(()=>writeSegment(db,{...sentence,sessionId:'unknown'}),/FOREIGN KEY/);
});

test('商户内一单一场，迟到支付与退款归回原场；另一商户可独立复用编号', t => {
  const db = fixture(t);
  const refund = {...order, eventId:'refund1', eventType:'refunded', occurredAtMs:base+9000};
  writeOrderEvent(db,refund);
  for (const event of [order, {...refund,eventId:'refund2'}]) {
    assert.throws(()=>writeOrderEvent(db,{...event,sessionId:'s2'}), /不同归属场次/);
    assert.equal(writeOrderEvent(db,event),'inserted');
  }
  const other = {...order, source:'shop2:oms', sessionId:'s2'};
  assert.equal(writeOrderEvent(db,other),'inserted');
  assert.throws(()=>db.prepare('UPDATE timeline_order_events SET session_id=? WHERE source=? AND event_id=?')
    .run('s2',order.source,order.eventId), /归属不可修改/);
  const first = orderSummary(db,{sessionId:'s1',source:order.source});
  assert.deepEqual([first.eventCount,first.paidOrders,first.refundedOrders],[3,1,1]);
  assert.equal(orderSummary(db,{sessionId:'s2',source:order.source}).eventCount,0);
  assert.equal(orderSummary(db,{sessionId:'s2',source:other.source}).paidOrders,1);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT session_id FROM timeline_order_events WHERE source=? AND order_id=? LIMIT 1')
    .all(order.source,order.orderId);
  assert.ok(plan.some(p=>p.detail.includes('COVERING INDEX timeline_order_session')),JSON.stringify(plan));
});

test('临时稿、最终稿、迟到的旧修订、同修订内容冲突及重叠候选', t => {
  const db = fixture(t);
  const q = {...order,occurredAtMs:base};
  writeOrderEvent(db,q);
  writeSegment(db,{...sentence,revision:3,isFinal:false});
  assert.equal(alignOrder(db,lookup).status,'provisional');
  assert.equal(writeSegment(db,sentence),'inserted');
  assert.equal(writeSegment(db,sentence),'duplicate');
  assert.equal(alignOrder(db,lookup).status,'matched');
  assert.equal(alignOrder(db,lookup).candidates[0].revision,1);
  writeSegment(db,{...sentence,revision:4,startMs:base+10,text:'修正后'});
  assert.equal(alignOrder(db,lookup).status,'gap');
  writeSegment(db,{...sentence,revision:2,text:'迟到历史稿'});
  assert.equal(alignOrder(db,lookup).status,'gap');
  assert.throws(()=>writeSegment(db,{...sentence,revision:4,text:'冲突'}),/不同内容/);
  writeSegment(db,{...sentence,source:'another-mic'});
  writeSegment(db,{...sentence,sessionId:'s2'});
  assert.equal(alignOrder(db,lookup).status,'gap');
  writeSegment(db,{...sentence,revision:5});
  writeSegment(db,{...sentence,segmentId:'b'});
  assert.equal(alignOrder(db,lookup).status,'overlap');
  assert.deepEqual(alignOrder(db,lookup).candidates.map(s=>s.segmentId),['a','b']);
});

test('按话术反查使用时间与事件 ID 游标，同毫秒不丢单，修订或范围变化需重新分页', t => {
  const db = fixture(t);
  writeSegment(db,{...sentence,endMs:base+2000});
  for(const eventId of ['p2','p3','p1']) writeOrderEvent(db,{...order,eventId});
  const p1=eventsForSegment(db,{...reverse,limit:2});
  assert.deepEqual(p1.events.map(e=>e.eventId),['p1','p2']);
  const p2=eventsForSegment(db,{...reverse,limit:2,cursor:p1.nextCursor});
  assert.deepEqual(p2.events.map(e=>e.eventId),['p3']);
  assert.equal(p2.nextCursor,null);
  for (const cursor of [false,0,'']) assert.throws(()=>eventsForSegment(db,{...reverse,cursor}),/范围/);
  assert.throws(()=>eventsForSegment(db,{...reverse,eventType:'click',cursor:p1.nextCursor}),/范围/);
  writeSegment(db,{...sentence,revision:2});
  assert.throws(()=>eventsForSegment(db,{...reverse,cursor:p1.nextCursor}),/修订/);
});

test('真实查询计划通过范围索引定位事件与片段；时间空档和重叠输出有界', t => {
  const db = fixture(t);
  writeOrderEvent(db,{...order,occurredAtMs:base+400});
  for(let i=0;i<104;i++) writeSegment(db,{...sentence,segmentId:String(i)});
  writeSegment(db,{...sentence,segmentId:'long',startMs:base-120000});
  const plans=[];
  const probe={prepare(sql) {const query=db.prepare(sql);return {all(...args) {
    plans.push(...db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail));return query.all(...args);
  },get(...args){return query.get(...args);}};}};
  const result=alignOrder(probe,lookup);
  assert.equal(result.status,'overlap');
  assert.equal(result.truncated,true);
  assert.equal(result.candidates.length,100);
  eventsForSegment(probe,{...reverse,segmentId:'0'});
  assert.ok(plans.some(p=>p.includes('timeline_order_lookup')),plans.join('\n'));
  assert.ok(plans.some(p=>p.includes('timeline_longest_span') && p.includes('<expr>>')),plans.join('\n'));
  assert.ok(plans.some(p=>p.includes('timeline_segment_start') && p.includes('start_ms>') && p.includes('start_ms<')),plans.join('\n'));
  assert.ok(plans.some(p=>p.includes('timeline_event_window') && p.includes('(occurred_at_ms,event_id)>')),plans.join('\n'));
});

test('后台订单按场、来源、订单 ID 分类别去重，多支付与重复/多次退款不虚增单数', t => {
  const db = fixture(t);
  const scope = {sessionId:'s1', source:order.source};
  assert.equal(orderSummary(db,scope).eventCount,0);
  assert.throws(()=>orderSummary(db,{...scope,sessionId:'missing'}),/未知场次/);
  for(const [i,type] of ['click','click','paid','paid','refunded','refunded','cancelled'].entries()){
    const event={...order,eventId:String(i),eventType:type};
    writeOrderEvent(db,event);
    writeOrderEvent(db,event);
  }
  writeOrderEvent(db,{...order,eventId:'p9',orderId:'another'});
  writeOrderEvent(db,{...order,eventId:'c9',orderId:'abandoned',eventType:'click'});
  writeOrderEvent(db,{...order,eventId:'other-session',orderId:'third',sessionId:'s2'});
  writeOrderEvent(db,{...order,eventId:'other-source',orderId:'fourth',source:'shop2:oms'});
  const plans=[];
  const probe={prepare(sql){ const q=db.prepare(sql);return {get(...args){
    plans.push(...db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail));return q.get(...args);
  }};}};
  assert.deepEqual(orderSummary(probe,scope),{...scope,coverage:'recorded_events',
    eventCount:9,paidOrders:2,refundedOrders:1,cancelledOrders:1});
  assert.ok(plans.some(p=>p.includes('COVERING INDEX timeline_order_lookup')),plans.join('\n'));
  assert.ok(plans.every(p=>!p.includes('TEMP B-TREE')),plans.join('\n'));
});


test('长短片段分界、同刻截断和最终稿修订与逐条核对一致', t => {
  const db=fixture(t), at=base+1000;
  writeOrderEvent(db,order);
  const expected=new Map();
  function put(id,start,end,revision=1) {
    const segment={...sentence,segmentId:id,revision,startMs:start,endMs:end};
    writeSegment(db,segment);
    expected.set(id,segment);
  }
  function verify() {
    const matches=[...expected.values()].filter(s=>s.startMs<=at && s.endMs>at)
      .sort((a,b)=>a.startMs-b.startMs || (a.segmentId<b.segmentId?-1:1));
    const result=alignOrder(db,lookup);
    assert.equal(result.status,matches.length>1?'overlap':matches.length?'matched':'gap');
    assert.equal(result.truncated,matches.length>100);
    assert.deepEqual(result.candidates.map(s=>[s.segmentId,s.revision]),matches.slice(0,100).map(s=>[s.segmentId,s.revision]));
  }
  put('expired',at-90000,at); verify();
  put('at-cutoff',at-1000,at+1); put('short',at,at+1);
  writeSegment(db,{...sentence,sessionId:'s2',startMs:at-100000,endMs:at+1});
  writeSegment(db,{...sentence,source:'other',startMs:at-100000,endMs:at+1});
  verify();
  for (let i=0;i<120;i++) put(String(i).padStart(3,'0'),at-999,at+1);
  verify();
  for (let i=0;i<105;i++) put('long-'+String(i).padStart(3,'0'),at-100000-i,at+1);
  verify();
  put('long-104',at-100000,at,2);
  writeSegment(db,{...sentence,segmentId:'long-104',revision:3,isFinal:false,startMs:at-100000,endMs:at+1});
  verify();
  writeOrderEvent(db,{...order,eventId:'second'});
  assert.equal(alignOrder(db,lookup).status,'ambiguous_event');
});

test('只读旧库中选择查询路径后，其他连接补入或修订超长话术仍立即生效',t=>{
  const directory=mkdtempSync(join(tmpdir(),'timeline-readonly-')), file=join(directory,'timeline.sqlite');
  const writer=new DatabaseSync(file);
  let reader;
  t.after(()=>{reader?.close();writer.close();rmSync(directory,{recursive:true,force:true});});
  writer.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY);
    INSERT INTO sessions VALUES ('s1'); ${timelineSchema}`);
  writeOrderEvent(writer,order);
  writeSegment(writer,{...sentence,startMs:base+1000,endMs:base+2000});
  reader=new DatabaseSync(file,{readOnly:true});
  let afterEvent;
  const db={prepare(sql) {
    const query=reader.prepare(sql);
    return {all(...args) {
      const rows=query.all(...args);
      if (sql.includes('FROM timeline_order_events')) afterEvent();
      return rows;
    }};
  }};
  const long={...sentence,segmentId:'long',startMs:base-90000,endMs:base+2000};
  afterEvent=()=>writeSegment(writer,long);
  assert.deepEqual(alignOrder(db,lookup).candidates.map(s=>s.segmentId),['long','a']);
  afterEvent=()=>writeSegment(writer,{...long,revision:2,endMs:order.occurredAtMs});
  assert.deepEqual(alignOrder(db,lookup).candidates.map(s=>s.segmentId),['a']);
});

test('只读反查不能把旧稿时间段与另一个连接后补的事件拼在一起',t=>{
  const directory=mkdtempSync(join(tmpdir(),'timeline-reverse-race-')),file=join(directory,'timeline.sqlite');
  const writer=new DatabaseSync(file);
  let reader;
  t.after(()=>{reader?.close();writer.close();rmSync(directory,{recursive:true,force:true});});
  writer.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY);
    INSERT INTO sessions VALUES ('s1'); ${timelineSchema}`);
  writeSegment(writer,{...sentence,endMs:base+2000});
  writeOrderEvent(writer,order);
  writeOrderEvent(writer,{...order,eventId:'older',occurredAtMs:base+500});
  reader=new DatabaseSync(file,{readOnly:true});
  const first=eventsForSegment(reader,{...reverse,limit:1});
  assert.equal(first.segment.revision,1);assert.equal(first.nextCursor.revision,1);

  let committed=false;
  const update=()=>{
    if (committed) return;
    writer.exec('BEGIN IMMEDIATE');
    writeSegment(writer,{...sentence,revision:2,startMs:base+2000,endMs:base+3000,text:'更正后的话术区间'});
    writeOrderEvent(writer,{...order,eventId:'backfilled',occurredAtMs:base+1200});
    writeOrderEvent(writer,{...order,eventId:'inside-revised',occurredAtMs:base+2400});
    writer.exec('COMMIT');committed=true;
  };
  const racing={prepare(sql){
    const query=reader.prepare(sql);
    return {get(...params){const row=query.get(...params);update();return row;},all(...params){update();return query.all(...params);}};
  }};
  const result=eventsForSegment(racing,reverse);
  assert.equal(committed,true);
  const consistent={1:['older','p1'],2:['inside-revised']};
  assert.deepEqual(result.events.map(e=>e.eventId),consistent[result.segment.revision]);
  assert.throws(()=>eventsForSegment(reader,{...reverse,cursor:first.nextCursor}),/修订/);
});

test('反查在安全整数上限保持金额与时间，排除话术右端点并可继续分页',t=>{
  const db=fixture(t),max=Number.MAX_SAFE_INTEGER;
  writeSegment(db,{...sentence,startMs:max-2,endMs:max,text:'甲'.repeat(32768)});
  for(const [eventId,time] of [['at-start',max-2],['before-end',max-1],['at-end',max]]) {
    writeOrderEvent(db,{...order,eventId,occurredAtMs:time,receivedAtMs:max,amountFen:max});
  }
  const first=eventsForSegment(db,{...reverse,limit:1});
  assert.equal(first.segment.text.length,32768);
  assert.deepEqual(first.events.map(e=>[e.eventId,e.occurredAtMs,e.receivedAtMs,e.amountFen]),[['at-start',max-2,max,max]]);
  const second=eventsForSegment(db,{...reverse,limit:1,cursor:first.nextCursor});
  assert.deepEqual(second.events.map(e=>[e.eventId,e.occurredAtMs]),[['before-end',max-1]]);
  assert.equal(second.nextCursor,null);
});
