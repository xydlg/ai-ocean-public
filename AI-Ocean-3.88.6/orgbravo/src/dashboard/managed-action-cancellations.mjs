// A company-side revoke takes effect synchronously. Its original ledger key is
// cancelled separately, including after crashes and before a late authorization.
const concurrency=4,pageSize=32,timeoutMs=4_000,maxBackoff=60_000,strictBudgetMs=8_000;
async function eachLimit(rows,fn) {
  let i=0;
  await Promise.all(Array.from({length:Math.min(concurrency,rows.length)},async()=>{
    while(i<rows.length) await fn(rows[i++]);
  }));
}
export class ManagedCancellations {
  constructor(engine) {this.engine=engine;this.db=engine.db;this.active=new Map();this.background=null;}
  async one(row,force=false) {
    if (!this.db.isOpen) return;
    if (this.active.has(row.id)) return this.active.get(row.id);
    const now=this.engine.clock();
    const bound=force?'':' AND (cancel_after<=? OR cancel_after>?)';
    const claim=this.db.prepare(`UPDATE managed_actions SET cancel_attempt=cancel_attempt+1,cancel_after=?
      WHERE id=? AND cancel_book=1`+bound+' RETURNING cancel_attempt').get(now+timeoutMs,row.id,...(force?[]:[now,now+maxBackoff+timeoutMs]));
    if (!claim) return;
    const {cancel_attempt:attempt}=claim;
    const work=(async()=>{
      const signal=AbortSignal.timeout(timeoutMs);
      let abort;
      try {
        const cancel=this.engine.ledger?.cancelManaged;
        if (typeof cancel!=='function') throw Error('账本注销服务不可用');
        const cancelled=await Promise.race([Promise.resolve().then(()=>cancel.call(this.engine.ledger,JSON.parse(row.book),signal)),
          new Promise((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});})]);
        if(cancelled===false) throw Error('账本未取消此许可');
        if(this.db.isOpen) this.db.prepare('UPDATE managed_actions SET cancel_book=0,cancel_after=0 WHERE id=?').run(row.id);
      }catch{
        // An older error cannot undo a successful cancellation or postpone a newer attempt.
        const delay=Math.min(maxBackoff,500*2**Math.min(attempt-1,7));
        if (this.db.isOpen) this.db.prepare('UPDATE managed_actions SET cancel_after=? WHERE id=? AND cancel_book=1 AND cancel_attempt=?')
          .run(this.engine.clock()+delay,row.id,attempt);
      }finally{if(abort)signal.removeEventListener('abort',abort);}
    })();
    this.active.set(row.id,work);
    try{await work;}finally{if(this.active.get(row.id)===work)this.active.delete(row.id);}
  }
  kick(accountId) {
    if(this.background || !this.db.isOpen)return;
    const now=this.engine.clock(),scope=accountId===null?'':' AND account_id=?';
    const rows=this.db.prepare(`SELECT id,book FROM managed_actions WHERE cancel_book=1
      AND (cancel_after<=? OR cancel_after>?)`+scope+' ORDER BY cancel_attempt,cancel_after,at,rowid LIMIT ?')
      .all(now,now+maxBackoff+timeoutMs,...(accountId===null?[]:[accountId]),pageSize);
    if(!rows.length)return;
    this.background=eachLimit(rows,r=>this.one(r)).catch(()=>{}).finally(()=>{this.background=null;});
  }
  async flush(accountId) {
    // Walk the original rowids even if early cancellations fail. A busy or
    // unavailable ledger produces an explicit outstanding count. No false success.
    const until=performance.now()+strictBudgetMs,scope=accountId===null?'':' AND account_id=?',args=accountId===null?[]:[accountId];
    const read=this.db.prepare('SELECT rowid AS seq,id,book FROM managed_actions WHERE cancel_book=1'+scope+' AND rowid>? ORDER BY rowid LIMIT ?');
    let cursor=0;
    for(let page=0;page<16 && performance.now()<until;page++){
      const rows=read.all(...args,cursor,pageSize);
      if(!rows.length)break;
      await eachLimit(rows,r=>performance.now()<until?this.one(r,true):undefined);
      cursor=rows.at(-1).seq;
      if(rows.length<pageSize)break;
    }
    const {n}=this.db.prepare('SELECT count(*) AS n FROM managed_actions WHERE cancel_book=1'+scope).get(...args);
    if(n)throw Object.assign(Error('还有 '+n+' 笔原键账本许可待注销核实，已保留自动重试'),{status:503});
  }
}

