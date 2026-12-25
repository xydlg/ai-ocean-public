import test from 'node:test';
import assert from 'node:assert/strict';

for (const company of ['orgbravo','orgalpha']) {
  const {recordExpert, expertEvents, clearExpertEvents} = await import('../' + company + '/src/' + company + '/expert-audit.mjs');
  test(company + ' 托管决策只展示已核验结果和请求尾号，不能从模型自报推断执行', t => {
    clearExpertEvents();
    t.after(clearExpertEvents);
    const item = {token: 'a1'.repeat(8), code: 'scale', status: 'used', basis: 'pace'};
    const row = {kind: 'managed', at: Date.now(), action: 'bid', phase: 'returned', outcome: 'verified',
      usage: {version: 'f'.repeat(64), items: [item]}};
    recordExpert(row);
    assert.equal(expertEvents().events[0].outcome, 'unconfirmed');
    clearExpertEvents();
    const requestId = '123456789012345678901234567890';
    recordExpert({...row, requestId});
    recordExpert({...row, requestId});
    assert.equal(expertEvents().events.length, 1);
    const [result] = expertEvents().events;
    assert.equal(result.outcome, 'verified');
    assert.equal(result.requestTail, '34567890');
    assert.ok(!JSON.stringify(result).includes(requestId));
    recordExpert({...row, phase:'failed', outcome:'verified', requestId});
    assert.equal(expertEvents().events[0].outcome, undefined);
    recordExpert({...row, phase:'skipped', outcome:'skipped', requestId:'不能带出原文'});
    assert.equal(expertEvents().events[0].requestTail, undefined);
    assert.equal(expertEvents().events[0].outcome, 'skipped');
  });
}
