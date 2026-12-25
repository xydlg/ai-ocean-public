import test from 'node:test';
import assert from 'node:assert/strict';
import {safeBusinessInput} from '../src/dashboard/business-privacy.mjs';
test('模型输入剔除旧账务对象、退款衍生及含相关资料的自由文本，保留平台实测零',()=>{
  const raw={goal:'归因付费',paid:0,note:'有效采样',history:[{refund_count:731,netGmvFen:991,merchantLedger:{internalId:'PRIVATE'},
    summary:'退款金额 12346 元',reason:'退款后要停户',notes:['有效采样','净实收 2900'],
    facts:[{kind:'orders',eventId:'old-private'},{eventType:'refunded',id:'private-id',amountFen:198765}],
    coverage:{orders:{paidOrders:98763,eventCount:445},readAt:23}}]};
  const copy=JSON.stringify(raw),clean=safeBusinessInput(raw),sent=JSON.stringify(clean);
  assert.doesNotMatch(sent,/731|991|PRIVATE|12346|198765|98763|445|2900|private|退款|净实收|refund|netGmv/iu);
  assert.match(sent,/有效采样/);assert.equal(clean.paid,0);assert.equal(JSON.stringify(raw),copy);
});

test('多种退款表述、旧自由文本及报表扩展字段均不得进入模型',()=>{
  for(const phrase of ['已退 8 单','扣退后净单量 439','淨單 9 筆','退了6笔','退回8单','退回款项','扣除退货后的 GMV','net paid orders','charge-back amount']){
    assert.equal(safeBusinessInput(phrase),null,phrase);
  }
  const evidence=safeBusinessInput({paid:4,orderCount:9823,totalOrders:9823,latestOrderAt:9823,merchantPaidFen:9823,lastOrderEventAt:9823});
  assert.deepEqual(evidence,{paid:4});
});
