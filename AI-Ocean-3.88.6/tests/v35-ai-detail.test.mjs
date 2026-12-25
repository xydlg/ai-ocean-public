import assert from 'node:assert/strict';
import test from 'node:test';

const now = Date.parse('2026-12-17T11:00:00+08:00');
const roomId = '77100001', awemeId = 'local_detail_35';
const stats = {enabled: true, budgetFen: 50000, bidFen: 900, spendFen: 2300, shows: 800, clicks: 46, paid: 0};
const fresh = at => at === now;

function report(size) {
  const rows = (base, label) => Array.from({length: size}, (_, i) => ({
    ...stats, id: String(base + i), name: label + i, spendFen: stats.spendFen - i,
  }));
  const standard = rows(78100000, '内部甲组').map(row => ({...row, projectId: row.id, awemeId}));
  const marketing = rows(78200000, '内部乙组').map(row => ({...row, projectId: '78300000', parentEnabled: false, awemeId}));
  const tasks = rows(78400000, '内部丙组').map(row => ({...row, projectId: standard[0].id, rate: 25}));
  const materials = rows(78500000, '内部丁组').map((row, i) => {
    const ad = i % 2 ? marketing[0] : standard[0];
    return {...row, id: String(78500000 + Math.floor(i / 2)), edition: i % 2 ? 'marketing' : 'standard',
      adId: ad.id, projectId: ad.projectId};
  });
  return {partial: false, standard, marketing, tasks, materials};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {analysisRequest, analysisRequestContent, buildAnalysis} = await load('client-analysis');
  const {captureAnalysisDetail, captureDayDetail, detailEligible} = await load('client-analysis-detail');
  const {detailRows} = await load('center-reports');
  const paid = company === 'orgbravo' ? '当日平台归因付费数' : '当日平台归因付费次数';

  function sample(count, size) {
    const accounts = Array.from({length: count}, (_, index) => {
      const accountId = String(77200000 + index);
      const detail = detailRows({...report(size), settingsAt: now, materialsAt: now, issues: []}, accountId, now);
      return {accountId, awemes: [{awemeId}], detail, detailAt: now, metricsAt: now, materialsAt: now,
        detailIssues: [], stale: false, detailPartial: false, costFen: 50000, costAt: now};
    });
    const accountIds = accounts.map(row => row.accountId);
    const room = {roomId, accountIds, awemeId, anchorId: '77300000', status: 'LIVING', partial: false,
      startedAt: now - 3600000, endedAt: null, observedAt: now};
    const state = {company, accounts, rooms: [room], version: '2.0', asOf: now,
      health: {directoryReady: true, directoryAt: now, ordersEnabled: false}};
    const build = goal => buildAnalysis(state, analysisRequest({roomId, accountIds, model: 'local', goal}), now);
    return {accounts, build};
  }

  test(company + ' 按户和类别截取，保留匿名父子关系、开关、分项时间与归因零值', t => {
    const {build} = sample(12, 9);
    const evidence = build('');
    const {input} = analysisRequestContent(evidence);
    const {当日广告明细: rows, 证据提示: warnings} = JSON.parse(input);
    t.diagnostic(JSON.stringify({detailBytes: Buffer.byteLength(JSON.stringify(rows)), inputBytes: Buffer.byteLength(input),
      references: evidence.references.length, materials: rows.flatMap(row => row.素材).length}));
    assert.equal(rows.length, 12);
    assert.equal(evidence.sample.incomplete, false);
    assert.equal(evidence.sample.truncated, true);
    assert.match(warnings.join(' '), /达到分析上限/u);
    assert.doesNotMatch(input, /内部|local_detail|77200000|78100000|78300000|78500000/u);
    const aliases = new Set();
    for (const [i, row] of rows.entries()) {
      assert.equal(row.广告户, '广告户' + (i + 1));
      assert.deepEqual([row.广告设置采集时间毫秒, row.广告指标采集时间毫秒, row.素材采集时间毫秒], [now, now, now]);
      for (const group of [row.智擎项目, row.标准单元, row.定向溢价任务, row.素材]) {
        assert.deepEqual(group.map(item => item.当日消耗分), [2300, 2299, 2298, 2297, 2296, 2295, 2294, 2293]);
        for (const item of group) {
          aliases.add(item.对象);
          assert.deepEqual([item.当日展示数, item.当日点击数, item[paid]], [800, 46, 0]);
        }
      }
      assert.ok(row.定向溢价任务.every(item => item.父项目 === row.智擎项目[0].对象 && item.增幅百分比 === 25));
      assert.ok(row.标准单元.every(item => item.父项目 === '标准项目' + (i + 1) && item.父项目开启 === false));
      assert.deepEqual(row.素材.slice(0, 2).map(item => item.所属广告), [row.智擎项目[0].对象, row.标准单元[0].对象]);
    }
    assert.equal(aliases.size, 384);
    assert.equal(evidence.references.length, 288);
    assert.ok(evidence.references.every(row => aliases.has(row.alias)));
  });

  test(company + ' 被截掉的广告名称仍参与经营目标与文案脱敏，不能成为建议对象', () => {
    const {accounts, build} = sample(13, 9);
    accounts[12].detail.standard[0].name = '限额外专属名称';
    accounts[0].detail.materials[8].id = '85236';
    const evidence = build('');
    assert.equal(evidence.references.length, 288);
    assert.ok(evidence.references.every(row => row.accountId !== accounts[12].accountId));
    for (const name of ['内部甲组8', '内部乙组8', '内部丙组8', '限额外专属名称', '85236']) {
      assert.equal(evidence.redact(name), '［已隐藏］');
      assert.throws(() => build('请核实' + name), {status: 400});
    }
  });

  test(company + ' 先核验父项目再截断，排除开关冲突的单元及其素材、与父项目同号的任务', t => {
    const {accounts, build} = sample(1, 1);
    const {detail} = accounts[0];
    const [unit] = detail.marketing;
    detail.marketing.push(...Array.from({length: 7}, (_, i) =>
      ({...unit, id: String(78200010 + i), projectId: '78300001'})));
    detail.marketing.push({...unit, id: '78200009', parentEnabled: true, spendFen: 1});
    detail.materials.push({...detail.materials[0], edition: 'marketing', adId: unit.id, projectId: unit.projectId});
    detail.tasks.push({...detail.tasks[0], id: detail.standard[0].id});
    const evidence = build('');
    const {当日广告明细: rows, 证据提示: warnings} = JSON.parse(evidence.input);
    t.diagnostic(JSON.stringify({detailBytes: Buffer.byteLength(JSON.stringify(rows)), inputBytes: Buffer.byteLength(evidence.input),
      references: evidence.references.length, materials: rows[0].素材.length, incomplete: evidence.sample.incomplete}));
    assert.equal(evidence.sample.incomplete, true);
    assert.match(warnings.join(' '), /无法核实归属/u);
    assert.equal(evidence.sample.truncated, false);
    assert.equal(rows[0].标准单元.length, 7);
    assert.equal(rows[0].定向溢价任务.length, 1);
    assert.equal(rows[0].素材.length, 1);
    assert.equal(evidence.references.length, 9);
    assert.ok(evidence.references.every(row => row.projectId !== unit.projectId && (row.edition !== 'task' || row.id !== row.projectId)));
    assert.equal(captureDayDetail(accounts, awemeId, fresh).incomplete, true);
  });

  test(company + ' 重复明细整组作废并提示，其他广告的同号素材和其他户的同号任务仍可引用', () => {
    for (const key of ['tasks', 'materials']) {
      const {accounts, build} = sample(2, 2);
      const rows = accounts[0].detail[key];
      rows.push({...rows[0], spendFen: 99991});
      const evidence = build('');
      const [first, second] = JSON.parse(evidence.input).当日广告明细;
      assert.equal(evidence.sample.incomplete, true);
      assert.equal(evidence.sample.truncated, false);
      assert.doesNotMatch(evidence.input, /99991/u);
      assert.equal(second.定向溢价任务.length, 2);
      assert.equal(second.素材.length, 2);
      if (key === 'tasks') assert.deepEqual(first.定向溢价任务.map(item => item.当日消耗分), [2299]);
      else assert.deepEqual(first.素材.map(item => item.所属广告), [first.标准单元[0].对象]);
    }
  });

  test(company + ' 其他户、企业或主播的同号父项目不影响本户开关，也不引入额外对象', () => {
    const {accounts, build} = sample(2, 1);
    const {marketing} = accounts[0].detail;
    const other = company === 'orgbravo' ? 'orgalpha' : 'orgbravo';
    for (const scope of [{accountId: accounts[1].accountId}, {company: other}, {awemeId: 'other_host'}]) {
      marketing.push({...marketing[0], ...scope, id: String(78600000 + marketing.length), parentEnabled: true});
    }
    marketing.push({...marketing.at(-1)});
    accounts[1].detail.marketing[0].parentEnabled = true;
    const evidence = build('');
    const rows = JSON.parse(evidence.input).当日广告明细;
    assert.equal(evidence.sample.incomplete, false);
    assert.deepEqual(rows.flatMap(row => row.标准单元.map(item => item.父项目开启)), [false, true]);
    assert.equal(evidence.references.length, 6);
  });

  test(company + ' 同一对象号与其他主播冲突时仍剔除并提示，重复行顺序不影响结果', () => {
    for (const reverse of [false, true]) {
      const {accounts, build} = sample(1, 1);
      const {marketing} = accounts[0].detail;
      marketing.push({...marketing[0], awemeId: 'other_host'});
      if (reverse) marketing.reverse();
      const evidence = build('');
      assert.equal(evidence.sample.incomplete, true);
      assert.equal(JSON.parse(evidence.input).当日广告明细[0].标准单元.length, 0);
    }
  });

  test(company + ' 已失效账户或主播关联不得进入分析明细，其他有效户照常保留', () => {
    for (const field of ['account', 'link']) {
      const {accounts} = sample(2, 1);
      const [first, second] = accounts;
      (field === 'account' ? first : first.awemes[0]).valid = false;
      second.awemes.push({awemeId: 'other_host', valid: false});
      assert.equal(detailEligible(first, awemeId, fresh), false);
      for (const capture of [captureDayDetail, captureAnalysisDetail]) {
        const detail = capture(accounts, awemeId, fresh);
        assert.equal(detail.incomplete, true);
        assert.deepEqual(detail.rows.map(row => row.广告户), ['广告户2']);
        assert.deepEqual([...new Set(detail.references.map(row => row.accountId))], [second.accountId]);
      }
    }
  });

  test(company + ' 旧快照已截断或声称省略却携带明细时不引用，合法摘要仍可申请分户明细', () => {
    const row = {accountId: '77200000', awemes: [{awemeId}], detailAt: now, stale: false, detail: report(1)};
    assert.equal(detailEligible({...row, detailOmitted: true, detail: null}, awemeId, fresh), true);
    for (const bad of [{...row, detail: {...row.detail, truncated: true}}, {...row, detailOmitted: true}]) {
      assert.equal(detailEligible(bad, awemeId, fresh), false);
      for (const capture of [captureDayDetail, captureAnalysisDetail]) {
        const result = capture([bad], awemeId, fresh);
        assert.equal(result.incomplete, true);
        assert.deepEqual(result.references, []);
      }
    }
  });
}
