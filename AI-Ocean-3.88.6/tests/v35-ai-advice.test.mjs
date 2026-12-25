import assert from 'node:assert/strict';
import test from 'node:test';

const at = Date.UTC(2026, 11, 18, 5);
const room = {roomId: '1001', awemeId: 'live-a', accountIds: ['2001', '2002']};
const accounts = parent => room.accountIds.map((accountId, index) => {
  const projectId = String(3001 + index);
  const ad = {awemeId: room.awemeId, projectId, id: projectId, enabled: parent, spendFen: 520, paid: index ? null : 0};
  return {accountId, awemes: [{awemeId: room.awemeId}], detailAt: at, stale: false, detail: {
    partial: false, standard: [ad], materials: [],
    marketing: [{...ad, id: String(4001 + index), projectId: String(5001 + index), enabled: false, parentEnabled: parent}],
    tasks: [{...ad, id: String(6001 + index), enabled: false, rate: 10}],
  }};
});

for (const company of ['orgbravo', 'orgalpha']) {
  const {captureAnalysisDetail} = await import(`../${company}/src/${company}/client-analysis-detail.mjs`);
  const {analysisWording, analysisRedactor, collectAdvice, verifiedJudgment} = await import(`../${company}/src/${company}/advice.mjs`);
  const analysis = company === 'orgbravo' ? {核算消耗分: 1200, 核算实单数: 1} : {source: 'ad', scope: 'room', costFen: 1200, count: 1};
  function evidence(parent) {
    const source = accounts(parent);
    const {rows, names, references} = captureAnalysisDetail(source, room.awemeId, time => time === at);
    const wording = analysisWording(rows, analysis, analysisRedactor(room, source, references, names), 1200);
    function advise(alias, action, reason, recheck = '下一轮复核当日消耗。') {
      const {advice} = collectAdvice([{alias, action, reason, recheck}], references, wording);
      return advice.find(row => row.alias === alias);
    }
    return {wording, advise};
  }

  test(company + ' 大量名称脱敏优先隐藏完整名称，连续出现、同名和短读数均正确处理', () => {
    const names = Array.from({length: 20000}, (_, i) => '离线素材' + i);
    const redact = analysisRedactor(room, accounts(true), [], names);
    assert.equal(redact('离线素材19999离线素材19998、离线素材19999，消耗 2001 分。'),
      '［已隐藏］［已隐藏］、［已隐藏］，消耗 2001 分。');
    assert.equal(redact('核对智擎项目1和离线素材5。'), '核对智擎项目1和［已隐藏］。');
    assert.equal(redact('离线素材999，密码 abcdefg。'), '［已隐藏］，［已隐藏］。');
  });

  test(company + ' 逐条建议不得引用其他户的对象或把缺失的当日付费写成零，正文可比较多户', () => {
    const {wording, advise} = evidence(true);
    const compare = '同时核对智擎项目1和智擎项目2。';
    assert.equal(wording(compare), compare);
    assert.equal(advise('智擎项目1', 'pause', '当日消耗5.20元，付费0次。').action, 'pause');
    assert.equal(advise('智擎项目2', 'wait', '当日付费数据缺失。').action, 'wait');
    assert.equal(advise('智擎项目2', 'wait', '当日无平台归因付费数据。', '下次核对当日有无付费。').action, 'wait');
    for (const invalid of [
      advise('智擎项目1', 'pause', '智擎项目２已开启。'),
      advise('智擎项目1', 'pause', '当日消耗5.21元。'),
      advise('智擎项目1', 'pause', '当日付费1次。'),
      advise('智擎项目1', 'pause', '当日消耗5.20元。', '下一轮核对标准项目2的开关。'),
      advise('智擎项目2', 'pause', '当日付费0次。'),
      advise('智擎项目2', 'pause', '付费0次。'),
      advise('智擎项目2', 'pause', '当日无平台归因付费。'),
    ]) {
      assert.equal(invalid.action, null);
      assert.ok(invalid.missing && !invalid.reason && !invalid.recheck);
    }
  });

  test(company + ' 未回传的付费不能写作没有付费，空泛复查提示补上时点与读数', () => {
    const {advise, wording} = evidence(true);
    for (const phrase of ['尚未产生付费', '没有产生广告归因付费', '未产生平台归因付费', '还没有付费']) {
      assert.equal(advise('智擎项目2', 'pause', '当日消耗5.20元，' + phrase + '。').action, null, phrase);
      assert.equal(advise('智擎项目1', 'wait', '当日' + phrase + '。').action, 'wait', phrase);
    }
    assert.equal(wording('智擎项目2当日付费0次。'), null);
    assert.equal(wording('智擎项目1当日付费0次。'), '智擎项目1当日付费0次。');
    const missing = advise('智擎项目2', 'wait', '当日平台归因付费数据尚未回传。', '继续观察。');
    assert.equal(missing.action, 'wait');
    assert.match(missing.recheck, /明细更新.*消耗.*付费/u);
    assert.doesNotMatch(missing.recheck, /零|0次/u);
    const zero = advise('智擎项目1', 'wait', '当日尚未产生付费。', '稍后再看。');
    assert.match(zero.recheck, /明细更新.*付费/u);
    assert.equal(advise('智擎项目1', 'wait', '当日付费0次。', '下一轮复核当日消耗。').recheck, '下一轮复核当日消耗。');
  });

  if (company === 'orgbravo') test('企业乙按最终输入核对同期、最新与分段，整场成本不能单独决定对象启停', () => {
    const data = {本场实单数: 5, 本场消耗分: 4500, 核算实单数: 3, 核算消耗分: 3600, 核算后新增消耗分: 900};
    const {advise, wording} = evidence(true);
    const check = text => verifiedJudgment(wording(text), JSON.stringify(data));
    for (const line of ['同期消耗36元，实单3单。', '本场消耗45元，实单5单。', '核算后新增消耗9元已计入本场。']) {
      assert.equal(check(line), line);
    }
    for (const line of ['同期消耗45元，实单3单。', '同期消耗36元，实单5单。', '本场消耗36元，实单5单。', '最近10分钟新增消耗99元，新增实单8单。']) {
      assert.match(check(line), /^本机核对 · .*36\.00 元.*3 单/u, line);
    }
    data.本场最近核算时段 = [{起点毫秒: at - 600000, 截止毫秒: at, 新增消耗分: 400, 新增实单数: 0}];
    const correct = '最近10分钟新增消耗4元，新增实单0单。';
    assert.equal(check(correct), correct);
    for (const line of [correct.replace('10分钟','5分钟'), correct.replace('0单','2单')]) assert.match(check(line), /^本机核对 · /u);
    assert.equal(advise('智擎项目2', 'pause', '实单成本约12元。').action, null);
    assert.equal(advise('智擎项目2', 'wait', '实单成本约12元。').action, 'wait');
    assert.equal(advise('智擎项目2', 'pause', '当日消耗5.20元，整场实单成本约12元。').action, 'pause');
  });

  test(company + ' 仅父项目明确开启时才采纳子对象开启建议，观察始终可用', () => {
    for (const parent of [null, false, true]) {
      const {advise} = evidence(parent);
      for (const alias of ['标准单元1', '溢价任务1']) {
        assert.equal(advise(alias, 'enable', '当前关闭。').action, parent ? 'enable' : null);
        assert.equal(advise(alias, 'wait', '当前关闭。').action, 'wait');
        assert.equal(advise(alias, 'hold', '当前关闭。').action, parent === null ? null : 'hold');
      }
    }
  });

  test(company + ' 只读模型不能冒充执行回执或本机核算，保留真实开关描述', () => {
    const {wording, advise} = evidence(true);
    const state = '智擎项目1已开启，请复核当日消耗。';
    assert.equal(wording(state), state);
    for (const invalid of ['已成功暂停广告。', '已经成功暂停广告。', '我已开启智擎项目1。', '已**执行**。', '本机核对 · 模型判断。', '本机提示 · 虚构建议。', '已为您调整预算。']) {
      assert.equal(wording(invalid), null, invalid);
      assert.match(verifiedJudgment(wording(invalid), JSON.stringify({orderAnalysis: analysis})), /^本机核对 · /u);
      assert.equal(advise('智擎项目1', 'pause', invalid).action, null);
    }
  });
}
