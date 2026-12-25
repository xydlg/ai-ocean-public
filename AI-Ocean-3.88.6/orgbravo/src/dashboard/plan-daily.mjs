import {getPlan} from './plans.mjs';
import {fetchDaily} from './account-daily.mjs';

const interval = 60_000;
const dates = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const within = (plan,at) => at >= Date.parse(plan.startsAt) && at < Date.parse(plan.endsAt);
const blank = (accountId,at) => ({accountId,date:dates.format(at),totals:null,readAt:null,status:'loading'});

// This feed holds account daily totals only. It never creates a show, an
// advertising operation, or a sample for the session-increment calculator.
export function planDaily(db, read=fetchDaily, clock=Date.now) {
  const active = db.prepare('SELECT * FROM plan_daily WHERE enabled=1');
  const find = db.prepare('SELECT * FROM plan_daily WHERE plan_id=?');
  const list = db.prepare('SELECT * FROM plan_daily WHERE plan_id IN (SELECT value FROM json_each(?))');
  const save = db.prepare(`INSERT INTO plan_daily(plan_id,enabled,next_at,failures,snapshot)
    VALUES (?,?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET enabled=excluded.enabled,
    next_at=excluded.next_at,failures=excluded.failures,snapshot=excluded.snapshot`);
  let pending, controller, readingPlanId, closed=false;

  function disable(row,status) {
    controller?.abort();
    const snapshot=JSON.parse(row.snapshot);
    save.run(row.plan_id,0,row.next_at,row.failures,JSON.stringify({...snapshot,status}));
  }
  function current(at) {
    const row=active.get();
    if (!row) return null;
    const plan=getPlan(db,row.plan_id);
    if (!plan || !within(plan,at)) {
      disable(row,'ended');
      return null;
    }
    return {row,plan};
  }
  function toggle(id,enabled) {
    const at=clock(), plan=getPlan(db,id);
    if (!plan) throw Object.assign(new Error('直播场次不存在'),{status:404});
    if (typeof enabled!=='boolean') throw new Error('请明确选择是否启用账户日报');
    const reading=current(at);
    if (!enabled) {
      if (reading?.plan.id===plan.id) disable(reading.row,'paused');
      return;
    }
    if (!within(plan,at) || plan.accountIds.length!==1 || !/^[1-9]\d{0,19}$/u.test(plan.accountIds[0])) {
      throw new Error('账户日报需要排期内的单户场次和有效广告户号');
    }
    if (reading?.plan.id===plan.id) return;
    if (reading) throw Object.assign(new Error('已有场次接通账户日报，请先暂停原场次的日报'),{status:409});
    const prev=find.get(plan.id);
    const snapshot=prev && JSON.parse(prev.snapshot);
    const first=blank(plan.accountIds[0],at);
    if (snapshot?.date===first.date && snapshot.accountId===first.accountId) {
      first.totals=snapshot.totals;
      first.readAt=snapshot.readAt;
    }
    save.run(plan.id,1,Math.min(prev?.next_at??at,at+interval),0,JSON.stringify(first));
  }
  function enrich(plans) {
    const rows=list.all(JSON.stringify(plans.map(p=>p.id)));
    const byId=new Map(rows.map(row=>[row.plan_id,row]));
    const at=clock();
    return plans.map(plan=>{
      const row=byId.get(plan.id);
      if (!row) return plan;
      let daily=JSON.parse(row.snapshot);
      if (plan.accountIds.length!==1 || daily.accountId!==plan.accountIds[0]) return plan;
      const enabled=!!row.enabled && within(plan,at);
      if (enabled && daily.date!==dates.format(at)) daily=blank(daily.accountId,at);
      if (at>=Date.parse(plan.endsAt)) daily.status='ended';
      return {...plan,daily:{...daily,enabled}};
    });
  }
  async function collect({row,plan},at,signal) {
    let snapshot=JSON.parse(row.snapshot);
    const account=plan.accountIds[0];
    if (plan.accountIds.length!==1 || account!==snapshot.accountId) {
      disable(row,'error');
      return;
    }
    if (snapshot.date!==dates.format(at)) snapshot=blank(account,at);
    let failures=0;
    // Reserve the next read before I/O so toggling or restarting cannot duplicate it.
    save.run(plan.id,1,at+interval,row.failures,JSON.stringify(snapshot));
    try {
      const totals=await read(account,snapshot.date,{signal});
      snapshot={...snapshot,totals,status:totals?'ok':'empty',readAt:clock()};
    } catch {
      failures=row.failures+1;
      snapshot.status='error';
    }
    if (signal.aborted || current(clock())?.plan.id!==plan.id || dates.format(clock())!==snapshot.date) return;
    const delay=failures>1?2*interval:interval;
    save.run(plan.id,Number(failures<3),at+delay,failures,JSON.stringify(snapshot));
  }
  function tick() {
    if (closed || pending) return pending;
    const at=clock(), reading=current(at);
    if (!reading || at<reading.row.next_at) return;
    controller=new AbortController();
    readingPlanId=reading.plan.id;
    pending=collect(reading,at,controller.signal).finally(()=>{pending=null;controller=null;readingPlanId=null;});
    return pending;
  }
  return {toggle,enrich,tick,cancelRead(id){if (readingPlanId===id) controller.abort();},
    async close(){closed=true;controller?.abort();await pending;}};
}
