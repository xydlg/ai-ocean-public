// Only attribution facts and reviewed business text may leave the local accounting store.
// Source-specific projections below are the primary boundary. This last pass also
// handles old JSON extensions and free text in previously saved AI suggestions.
const accounting=/refund|charge[\s_-]*back|net[\s_-]*(?:gmv|revenue|income|profit|orders?|sales|settlement|paid|payment|proceeds|receipts?)|retur[nn]ed[\s_-]*(?:amount|order|goods)|(?:已|扣|累[计計]|共|又|被|[剔扣]除)\s*退|退\s*(?:[了回掉出还還]|[0-9零一二三四五六七八九十两兩百千万萬亿億.,\s]+\s*(?:单|單|笔|筆|件|元|款))|退[款費费货貨單单订訂赔賠]|冲[正销銷]|沖[正銷]|售[后後]|拒付|实[退收]|實[退收]|[净淨]\s*(?:成交|[单單](?:量|数|數)?|付款|回款|收入|收益|实收|實收|支付|销售|銷售|利[润潤]|GMV|额|額)/iu;
const opaqueKey=/^(?:raworders?|orders?(?:ledger|events?|summary|counts|coverage|cursor|watermark)|orderid|ordercount|totalorders|orderscount|(?:last|latest|recent|mostrecent)order(?:event)?(?:id|key|reference|ref|at|time|timestamp|atms)?|paidordercount|eventid|merchant(?:ledger|book|events?|orders?|payments?|paid(?:fen|count)?|ordercounts?)|transactionid|accounting(?:ledger|events?)?|paymentid|lastorder(?:id|at|event)|paidorders|cancelledorders|eventcount|transactions?|rawpacket|browserpermit|managedpermit|authorizationtoken|access(?:token|secret)|clientsecret)$/iu;
const opaqueKinds=new Set(['orders','order_coverage','order.event','accounting','payment','refund','refunded','paid','placed','cancelled','transcripts']);
const cleanText=s=>!accounting.test(s.normalize('NFKC').replace(/[\p{Cf}\u200B-\u200D]/gu,''));
export const permittedBusinessText=s=>typeof s==='string' && cleanText(s);

const DROP=Symbol('private');
function project(value,depth) {
  if (depth>64) return DROP;
  if (typeof value==='string') return cleanText(value)?value:DROP;
  if (value===null || typeof value!=='object') return value;
  if (Array.isArray(value)) {
    const result=[];
    for (const item of value) {const clean=project(item,depth+1);if (clean!==DROP) result.push(clean);}
    return result;
  }
  if ([value.kind,value.topic,value.eventType,value.type].some(v=>typeof v==='string' && (opaqueKinds.has(v) || !cleanText(v))) ||
      (value.orderId!==undefined && (value.eventId!==undefined || value.amountFen!==undefined))) return DROP;
  // Remove an entire model instruction or historical finding if it was justified by
  // forbidden accounting. Dropping the metric alone would retain a derived action.
  if (['reason','finding','condition','metric','action','text','expectedEffect','reviewWhen'].some(k=>
    typeof value[k]==='string' && !cleanText(value[k]))) return DROP;
  const entries=[];
  for (const [k,v] of Object.entries(value)) {
    const norm=k.normalize('NFKC').replace(/[\s_\-.\p{Cf}]/gu,'');
    if (!cleanText(norm) || opaqueKey.test(norm) || (norm==='orders' && v!==null && typeof v==='object') ||
        ['__proto__','constructor','prototype'].includes(k)) continue;
    const clean=project(v,depth+1);if (clean!==DROP) entries.push([k,clean]);
  }
  return Object.fromEntries(entries);
}
export function safeBusinessInput(value) {
  const result=project(value,0);return result===DROP?null:result;
}

export const publicTopics=['live_result','live_action','ad_observation','material','stop_loss','paid_window','amount_action'];
const topicFacts={
  live_result:['实盘广告归因观测','本场有平台采集轮次。','用新场同户同版的归因窗口复核。',['live-rounds']],
  live_action:['实盘调控回读','本场有已回读的操作收据。','对照接管范围和后续归因窗口，单笔回读不能证明收益。',['live-actions','observations','ads','materials']],
  ad_observation:['广告列表观测','本场有广告层级累计读数。','按同一户、同一层级和窗口重新采样。',['ads']],
  material:['素材列表观测','本场有归属于原广告的素材观测。','核对父广告和素材，再用本场观测复查。',['materials']],
  stop_loss:['模拟暂停记录','模拟策略记录了暂停决定。','复核本场窗口成熟时间及新的平台付费。',['decisions','observations','actions']],
  paid_window:['模拟归因窗口','模拟策略记录了新增平台付费。','结合新场独立窗口复查归因成本。',['decisions','observations','actions']],
  amount_action:['模拟金额变更','模拟账本记录了金额调整。','用本场已核实的配置和归因数据复核。',['actions','ads','observations']]
};
const adNotes=new Set(['广告采样按日累计，跨轮重复的广告或素材金额不能相加。','部分登记账户缺少广告采样。',
  '部分广告采样未记录五维四率字段或列覆盖。','部分采样的广告列表汇总缺失或与明细不符。']);
const number=n=>typeof n==='number' && Number.isFinite(n) && n>=0;
const keys=['kind','accountId','edition','entityId','materialId','planKey','roundKey','sampleKey','actionKey','receiptSessionId'];
const pick=(o,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(o??{},k)).map(k=>[k,o[k]]));
export function sharingDocument(raw) {
  const {summary:s={}}=raw;
  // Legacy documents can contain free prose from an unknown source. Build the
  // published wording from typed ad evidence. Private-only revisions must be identical.
  const lessons=(raw.lessons??[]).filter(x=>publicTopics.includes(x?.topic)).flatMap(x=>{
    const [title,base,nextCheck,kinds]=topicFacts[x.topic];
    const evidence=(x.evidence??[]).filter(e=>kinds.includes(e?.kind)).map(e=>Object.fromEntries(
      keys.filter(k=>typeof e[k]==='string' && e[k].length<=256 && permittedBusinessText(e[k])).map(k=>[k,e[k]])));
    if(!evidence.length || !evidence.some(e=>e.kind===kinds[0]))return [];
    const c=x.comparison;
    const comparison=c && ['beforePlatformMs','afterPlatformMs','deltaSpendFen','deltaPaidCount'].every(k=>Number.isSafeInteger(c[k]) && c[k]>=0) ?
      {...Object.fromEntries(['entityId','beforeSampleKey','afterSampleKey','clockSource'].filter(k=>typeof c[k]==='string' && c[k].length<=256).map(k=>[k,c[k]])),
        ...pick(c,['beforePlatformMs','afterPlatformMs','deltaSpendFen','deltaPaidCount'])}:null;
    let finding=base;
    const end=s.liveLedger?.lastRound;
    if(x.topic==='live_result' && end?.roundKey===evidence[0].roundKey && number(end.totals?.spendYuan) && number(end.totals?.orders)) {
      finding='末轮已覆盖接管区间消耗 '+end.totals.spendYuan+' 元，平台归因付费 '+end.totals.orders+' 次。';
    }else if(comparison) {
      finding+='观测之间新增消耗 '+(comparison.deltaSpendFen/100).toFixed(2)+' 元，平台归因付费增加 '+comparison.deltaPaidCount+' 次。';
    }else if(x.topic==='live_action') {
      if(evidence.length===3 && evidence[1].kind==='observations' && ['ads','materials'].includes(evidence[2].kind))
        finding+='动作前缺少同对象可比观测。';
      else finding+='两侧缺少同口径且时间独立的完整窗口。';
    }
    return [{topic:x.topic,title,finding,nextCheck,evidence,...(comparison && {comparison})}];
  });
  const summary={...pick(s,['startedAtMs','status','accountCount','observationCount','funnelObservationCount','observedAccountCount',
    'inconsistentObservationCount','decisionCount','receiptCount']),coverageNotes:(s.coverageNotes??[]).filter(n=>adNotes.has(n))};
  if(s.liveLedger) {
    const l=s.liveLedger,publicCounts=pick(l,['source','clockSource','roomSource','closeClockSource','actionCount','roundCount']);
    publicCounts.actionsByStatus=pick(l.actionsByStatus,['prepared','dispatched','verified','uncertain','skipped','unchanged','failed']);
    if(l.lastRound)publicCounts.lastRound={roundKey:l.lastRound.roundKey,totals:pick(l.lastRound.totals,['orders','spendYuan'])};
    summary.liveLedger=publicCounts;
  }
  return safeBusinessInput({anchor:raw.anchor,goal:raw.goal,mode:raw.mode,summary,lessons});
}
