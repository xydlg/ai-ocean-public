import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {fundCandidate, trialLimits as rules} from './fund-policy.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const moduleAt = (root, file) => import(pathToFileURL(join(root, file)));
const sources = ['manual', 'managed'];
const actions = ['enable', 'disable', 'budgetFen', 'bidFen', 'rate'];
const usage = '用法为 node verify-fund-replay.mjs <复核批次目录> <企业乙API回读JSON> <审查报告Markdown> <核对基准JSON，见 verify-fund-replay.example.json> [应用根目录] [网关根目录] [--previous <上一批次目录>]';
const beijingTime = value => Date.parse(value.replace(' ', 'T') + '+08:00');
const count = (rows, predicate) => rows.filter(predicate).length;
const total = (rows, value) => rows.reduce((sum, row) => {
  const n = value(row);
  assert.ok(Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(sum + n));
  return sum + n;
}, 0);
const matched = room => room.mature && !room.corrected && room.matched && room.sameSum &&
  room.centralMature === true && room.centralCorrected !== true;
const signature = (ref, c) => JSON.stringify([ref, c.at, c.source, c.edition, c.action, c.previous, c.next,
  c.compound, c.rateBefore, c.rateAfter]);

function historicalCap(file) {
  const bytes = readFileSync(file);
  const scope = bytes.toString('utf8').split('## 02')[1].split('## 03')[0];
  assert.match(scope, /两个项目策略文件均未配置.*固定 `managedLimits`/u);
  assert.match(scope, /两者都开放启停、预算、出价和调幅/u);
  const value = scope.match(/两份项目文件的 `maxBudgetFen` 和 `maxBidFen` 均为 ([\d,]+) 分/u);
  const fen = Number(value[1].replaceAll(',', ''));
  assert.ok(Number.isSafeInteger(fen) && fen > 0);
  return {cap: fen, digest: hash(bytes)};
}

async function engine(app, gateway, tenant, cap, db) {
  const dir = join(app, tenant, 'src', tenant);
  const center = await moduleAt(dir, 'managed-limits.mjs');
  const edge = await moduleAt(gateway, 'api/managed-limits.mjs');
  const {verifiedProjectPolicy, checkManagedCommand} = await moduleAt(gateway, 'api/control-project.mjs');
  const {isAmountFen, isTaskRate, checkedOperation} = await moduleAt(dir, 'operations-evidence.mjs');
  const {ControlError} = await moduleAt(dir, 'control-evidence.mjs');
  const {strategyEligible} = await moduleAt(dir, 'strategy-windows.mjs');
  const {beijingDay} = await moduleAt(dir, '../simple/today-live-rooms-time.mjs');
  const {policyBody} = await moduleAt(dir, 'project-policy.mjs');
  const {gradeDecision} = await moduleAt(dir, 'decision-grade.mjs');
  const {validOperatorEpisode, validOperatorChange, knownOperatorChange} = await moduleAt(dir, 'operator-reader.mjs');
  const {amountFen} = await moduleAt(dir, 'ocean-data.mjs');
  const {controlStore} = await moduleAt(dir, 'control-store.mjs');
  const {managedAmounts, ManagedLimitError} = await moduleAt(dir, 'managed-amounts.mjs');
  controlStore(db);
  function policy(options) {
    const fields = {tenant, actions, maxBudgetFen: cap, maxBidFen: cap, collectionPaused: false, ...options};
    const project = fields.controlAccountIds ? policyBody(fields) : fields;
    const local = {...project, policyVersion: hash(JSON.stringify(project))};
    const remote = verifiedProjectPolicy(tenant, isAmountFen, local);
    return {local, remote, amounts: managedAmounts(db, local)};
  }
  function checkCenter({amounts}, target, before, at, source) {
    try {
      const plan = {target, before, source};
      amounts.check(target, before, at, null, source);
      amounts.bind(plan);
      amounts.checkPlan(plan, at, null);
      return true;
    } catch (error) {
      if (!(error instanceof ManagedLimitError)) throw error;
      return false;
    }
  }
  function select({local, remote}, evidence, accountId) {
    const direct = center.limitsForSource(local, evidence.source);
    const selected = center.approvedLimits(local, evidence, accountId);
    const approved = edge.approvedLimits(remote, evidence, accountId);
    assert.deepEqual(selected.managedLimits, approved.managedLimits);
    assert.deepEqual(direct.managedLimits, evidence.source === 'manual' ? local.manualLimits : local.managedLimits);
    return {selected, approved};
  }
  function checkCommand({remote}, command, evidence, remaining) {
    try {
      checkManagedCommand(remote, {command, evidence, policyVersion: remote.policyVersion}, remaining);
      return true;
    } catch (error) {
      assert.equal(error.status, 403);
      assert.equal(error.kind, 'authorization');
      return false;
    }
  }
  function checkArchive(room, c) {
    assert.ok(!Object.hasOwn(room, 'accountIds') && !Object.hasOwn(room, 'growth') &&
      !Object.hasOwn(c, 'accountId') && !Object.hasOwn(c, 'id'));
    const field = c.compound ? 'rate' : typeof c.next === 'boolean' ? 'enabled' : c.action + 'Fen';
    const target = {roomId: room.roomId, edition: c.edition, [field]: c.compound ? c.rateAfter : c.next};
    const view = {company: tenant, rooms: [room]};
    for (const source of sources) {
      assert.throws(() => checkedOperation(view, target, source, c.at), e => e instanceof ControlError && e.status === 400);
    }
    if (c.next > c.previous && field !== 'enabled') {
      assert.equal(strategyEligible({view, room, target, at: c.at, growth: room.growth}), false);
    }
  }
  return {center, edge, policy, select, checkCenter, checkCommand, gradeDecision, amountFen, isTaskRate,
    checkArchive, beijingDay,
    validOperatorEpisode, validOperatorChange, knownOperatorChange};
}

function sessions(rooms, rows, metric, api) {
  const days = rooms.map(r => api.beijingDay(r.startedAt)).sort();
  const recorded = rooms.filter(r => r.sessionSpendFen !== null);
  const label = metric === 'orderCount' ? '主播实单' : '整场广告归因付费';
  for (const room of rooms) {
    const {sessionSpendFen: spend, costFen: cost} = room;
    assert.equal(spend === null, room[metric] === null);
    if (cost === null) continue;
    assert.ok(room[metric] > 0 && spend > 0);
    assert.equal(cost, Math.round(spend / room[metric]));
  }
  function subtotal(sample) {
    return {场次: sample.length, 消耗分: total(sample, r => r.sessionSpendFen), [label]: total(sample, r => r[metric])};
  }
  return {首个开播日: days[0], 末个开播日: days.at(-1), 开播日数: new Set(days).size,
    有平台动作场次: new Set(rows.map(row => row.room.roomId)).size,
    缺消耗场次: rooms.length - recorded.length, 明确零消耗场次: count(recorded, r => r.sessionSpendFen === 0),
    归档有读数: subtotal(recorded), 逐场成熟未订正且中心匹配并成熟: subtotal(rooms.filter(matched))};
}

function comparePrevious(dir, title, meta, rooms, rows, metric) {
  const bytes = readFileSync(join(dir, title + '-二审核查.json'));
  const prior = JSON.parse(bytes);
  assert.equal(prior.meta.company, meta.company);
  assert.ok(prior.meta.exact && prior.meta.stable && Number.isSafeInteger(prior.meta.postcut) &&
    beijingTime(prior.meta.through) < beijingTime(meta.start));
  assert.deepEqual(prior.meta.source, {platform: prior.meta.actions});
  assert.equal(prior.rooms.length, prior.meta.pages.sessionReviews.total);
  assert.equal(total(prior.sequences, s => s.changes.length), prior.meta.actions);
  const old = new Map(prior.rooms.map(r => [r.roomId, r]));
  assert.equal(old.size, prior.rooms.length);
  const common = rooms.filter(r => old.has(r.roomId));
  const prev = r => old.get(r.roomId);
  for (const r of common) {
    assert.ok(['startedAt', 'endedAt', 'group', 'households'].every(key => r[key] === prev(r)[key]));
  }
  const twice = common.filter(r => prev(r).sessionSpendFen > 0 && r.sessionSpendFen === 2 * prev(r).sessionSpendFen);
  const doubled = new Set(twice.map(r => r.roomId));
  const missing = common.filter(r => prev(r).sessionSpendFen !== null && r.sessionSpendFen === null);
  const current = new Set(rooms.map(r => r.roomId));
  const removed = prior.rooms.filter(r => !current.has(r.roomId));
  const lost = new Set([...removed, ...missing.map(prev)].map(r => r.ref));
  const absent = prior.sequences.filter(s => lost.has(s.ref));
  const lostActions = total(absent, s => s.changes.length);
  const addedActions = count(rows, row => !old.has(row.room.roomId));
  const visible = new Map();
  for (const {room, c} of rows) {
    if (!old.has(room.roomId)) continue;
    const key = signature(prev(room).ref, c);
    visible.set(key, (visible.get(key) ?? 0) + 1);
  }
  for (const seq of prior.sequences) {
    if (lost.has(seq.ref)) continue;
    for (const c of seq.changes) {
      const key = signature(seq.ref, c);
      assert.ok(visible.get(key) > 0);
      visible.set(key, visible.get(key) - 1);
    }
  }
  const retainedExtra = total([...visible.values()], n => n);
  assert.equal(prior.meta.actions - lostActions + addedActions + retainedExtra, rows.length);
  return {上批哈希: hash(bytes), 上批截止后标记数: prior.meta.postcut, 上批场次: old.size, 上批动作: prior.meta.actions,
    同场次: common.length, 新增场次: rooms.length - common.length, 目录不再可见场次: removed.length,
    消耗转缺失场次: missing.length, 缺失或不再可见场次原动作: lostActions, 新场动作: addedActions,
    旧场补入动作: retainedExtra, 消耗变化场次: count(common, r => r.sessionSpendFen !== prev(r).sessionSpendFen),
    消耗翻倍: {场次: twice.length, 上批消耗分: total(twice, r => prev(r).sessionSpendFen),
      本批消耗分: total(twice, r => r.sessionSpendFen), 指标: metric === 'orderCount' ? '主播实单' : '整场广告归因付费',
      上批次数: total(twice, r => prev(r)[metric]), 本批次数: total(twice, r => r[metric]),
      涉及本批上调: count(rows, ({room, c}) => doubled.has(room.roomId) && typeof c.next === 'number' && c.next > c.previous)}};
}

function loadBatch(dir, title, tenant, api, previous) {
  const bytes = readFileSync(join(dir, title + '-二审核查.json'));
  const {meta, rooms, sequences, episodes} = JSON.parse(bytes);
  assert.equal(meta.company, tenant);
  assert.ok(meta.exact && meta.stable && meta.missing === 0 && meta.postcut === 0 && meta.badRefs.every(n => n === 0));
  assert.deepEqual(meta.source, {platform: meta.actions});
  assert.equal(rooms.length, meta.pages.sessionReviews.total);
  assert.equal(sequences.length, meta.pages.sequences.total);
  assert.equal(episodes.length, meta.pages.episodes.total);
  const roster = new Map(rooms.map(room => [room.ref, room]));
  assert.equal(roster.size, rooms.length);
  assert.equal(new Set(rooms.map(room => room.roomId)).size, rooms.length);
  assert.ok(rooms.every(r => Number.isSafeInteger(r.startedAt) && r.startedAt > 0 &&
    Number.isSafeInteger(r.endedAt) && r.startedAt < r.endedAt && r.endedAt <= beijingTime(meta.through)));
  const actionsByObject = new Map(), rows = [];
  const key = (ref, object, at) => JSON.stringify([ref, object, at]);
  for (const seq of sequences) {
    const room = roster.get(seq.ref);
    assert.ok(api.validOperatorEpisode(seq, room, true));
    assert.equal(seq.objects.length, seq.changes.length);
    for (const [i, c] of seq.changes.entries()) {
      assert.ok(api.validOperatorChange(c) && c.source === 'platform');
      const id = key(seq.ref, seq.objects[i], c.at);
      assert.ok(!actionsByObject.has(id));
      actionsByObject.set(id, {c, seq, step: i + 1});
      rows.push({seq, room, c});
    }
  }
  assert.equal(rows.length, meta.actions);
  const short = episodes.flatMap(ep => {
    assert.ok(api.validOperatorEpisode(ep, roster.get(ep.ref), false));
    return ep.changes.map(c => signature(ep.ref, c));
  });
  assert.deepEqual(rows.map(({seq, c}) => signature(seq.ref, c)).sort(), short.sort());
  const audit = readFileSync(join(dir, title + '-逐笔与分窗复算.json'));
  const {company, actions: cross, summary, changeMultiset} = JSON.parse(audit);
  assert.equal(company, tenant);
  assert.equal(changeMultiset, true);
  const metric = tenant === 'orgbravo' ? 'orderCount' : 'payments';
  const audited = new Set(summary.map(s => s.ref));
  assert.equal(audited.size, summary.length);
  for (const sample of summary) {
    const room = roster.get(sample.ref);
    assert.ok(room && ['sessionSpendFen', metric, 'households', 'mature', 'corrected'].every(k => sample[k] === room[k]));
    assert.equal(sample.actions, count(rows, row => row.room === room));
    assert.equal(sample.actions, count(cross, change => change.ref === sample.ref));
  }
  const checked = new Set();
  for (const a of cross) {
    const id = key(a.ref, a.object, a.atMs);
    const {c, seq, step} = actionsByObject.get(id);
    assert.ok(audited.has(a.ref) && !checked.has(id) && seq.id === a.seq && a.step === step &&
      ['edition', 'action', 'source', 'previous', 'next', 'compound'].every(k => a[k] === c[k]));
    assert.ok(a.hasRawAuthorization === false && a.platformReceipt === null && a.remainingLimits === null &&
      a.preflight === null && a.aiVerified === false && a.autonomous === null && a.mode === null && a.allowBid === null &&
      a.proposal === null && a.modelChoice === null && a.target === null && a.versionAtAction === null && !a.followupVerified);
    checked.add(id);
  }
  const paired = cross.filter(a => a.twoIntervals !== null);
  const numeric = a => typeof a.next === 'number' && a.next > a.previous;
  for (const {twoIntervals} of paired) {
    assert.ok(twoIntervals.length === 2 && twoIntervals.every(w => w.length === 3 && w.every(Number.isSafeInteger)));
  }
  const evidence = {逐笔复算场次: summary.length, 可见两段增量: paired.length, 其中上调: count(paired, numeric),
    逐笔复算上调: count(cross, numeric), 已核实自动放量授权: count(cross, a => a.hasRawAuthorization && a.aiVerified)};
  return {rows, sessions: sessions(rooms, rows, metric, api), evidence,
    previous: previous && comparePrevious(previous, title, meta, rooms, rows, metric), coverage: {
    归档哈希: hash(bytes), 逐笔复算哈希: hash(audit), 场次: rooms.length, 操作组: sequences.length,
    短组: episodes.length, 平台动作: rows.length, 逐笔交叉核对且原授权缺失: checked.size,
    开启: rows.filter(({c}) => c.action === 'enable').length, 暂停: rows.filter(({c}) => c.action === 'pause').length,
  }};
}

function singleAmount(api, policy, empty, room, c, source, used) {
  const {previous, next, edition} = c;
  const field = c.action === 'budget' ? 'budgetFen' : 'bidFen';
  const action = c.compound ? 'rate' : field;
  const before = {[field]: previous}, command = {edition, [field]: next};
  const evidence = {source, roomId: room.roomId, before, managedLimits: rules[source]};
  const {selected, approved} = api.select(policy, evidence);
  const ceiling = api.center.managedCeiling(selected, action, previous);
  assert.equal(ceiling, api.edge.managedCeiling(approved, action, previous));
  const rule = rules[source][field], delta = next - previous;
  const fits = delta <= 0 || next <= rule.maxValueFen && delta <= rule.maxIncreaseFen &&
    delta <= rule.maxRoomIncreaseFen && delta <= rule.maxAccountIncreaseFen &&
    BigInt(delta) * 10000n <= BigInt(previous) * BigInt(rule.maxIncreaseBps);
  assert.equal(next <= ceiling, fits);
  if (edition !== 'standard') return {fits};
  assert.equal(api.checkCenter(policy, {...command, roomId: room.roomId}, before, c.at, source), fits);
  assert.equal(api.center.managedAllowed(selected, command, before), fits);
  assert.equal(api.checkCommand(policy, command, evidence), fits);
  assert.equal(api.checkCenter(empty, {...command, roomId: room.roomId}, before, c.at, source), delta < 0);
  assert.equal(api.checkCommand(empty, command, {source, roomId: room.roomId, before}), delta < 0);
  const left = Math.max(0, rule.maxRoomIncreaseFen - used[field]);
  const remaining = {[field]: left};
  const withinRoom = fits && delta <= left;
  assert.equal(api.center.managedAllowed(selected, command, before, remaining), withinRoom);
  assert.equal(api.checkCommand(policy, command, evidence, remaining), withinRoom);
  if (delta > 0) {
    const less = {[field]: delta - 1};
    assert.equal(api.center.managedAllowed(selected, command, before, less), false);
    assert.equal(api.checkCommand(policy, command, evidence, less), false);
    assert.equal(api.checkCommand(policy, command, {source, roomId: room.roomId, before}), false);
    const swapped = source === 'managed' ? rules.manual : rules.managed;
    assert.equal(api.checkCommand(policy, command, {...evidence, managedLimits: swapped}), false);
  }
  return {fits, withinRoom};
}

function replay(batch, api) {
  const project = api.policy({manualLimits: rules.manual, managedLimits: rules.managed});
  const empty = api.policy({});
  const summary = {...batch.coverage, 调额: 0, 上调: 0, 下调: 0, 预算上调: 0, 直接提价: 0, 任务溢价上调: 0,
    未对应工作台对象的上调: 0, 上调中复盘不完整或已订正: 0, 任务溢价下调: 0, 未对应工作台对象的下调: 0};
  const groups = {}, cleanSingle = {}, usedByRoom = new Map();
  const eligible = {上调: 0, 人工符合: 0, 托管符合: 0, 仅人工符合: 0, 复盘完整且未订正中人工符合: 0,
    复盘完整且未订正中托管符合: 0, 托管金额符合且复盘完整并与成熟中心匹配: 0, 下调: 0, 下调双端金额符合: 0,
    计入同场历史上调后人工符合: 0, 计入同场历史上调后托管符合: 0, 缺少放量授权无法核实自动执行: 0};
  const safety = {缺启用金额证据双端拒绝: 0, 其中对象类型可对应的开启: 0, 暂停双端金额符合: 0, 其中对象类型可对应的暂停: 0,
    未配置额度时智擎上调双端拒绝: 0,
    未配置额度时智擎下调双端金额符合: 0, 任务调幅目标超出范围: 0, 无完整投放标识无法生成操作计划: 0};
  const amounts = {};
  for (const {seq, room, c} of batch.rows.toSorted((a, b) => a.c.at - b.c.at)) {
    api.checkArchive(room, c);
    safety.无完整投放标识无法生成操作计划++;
    if (c.action === 'enable' || c.action === 'pause') {
      for (const source of sources) {
        const evidence = {source, before: {enabled: c.previous}, roomId: room.roomId};
        const command = {edition: c.edition, enabled: c.next};
        const {selected} = api.select(project, evidence);
        assert.equal(api.checkCenter(project, {...command, roomId: room.roomId}, evidence.before, c.at, source), !c.next);
        assert.equal(api.center.managedAllowed(selected, command, evidence.before), !c.next);
        assert.equal(api.checkCommand(project, command, evidence), !c.next);
        assert.equal(api.checkCenter(empty, {...command, roomId: room.roomId}, evidence.before, c.at, source), !c.next);
        assert.equal(api.checkCommand(empty, command, evidence), !c.next);
      }
      if (c.next) safety.缺启用金额证据双端拒绝++;
      else safety.暂停双端金额符合++;
      if (['standard', 'marketing', 'task'].includes(c.edition)) {
        if (c.next) safety.其中对象类型可对应的开启++;
        else safety.其中对象类型可对应的暂停++;
      }
      continue;
    }
    assert.ok(['bid', 'budget'].includes(c.action));
    assert.ok(['standard', 'task', 'marketingProject', 'project'].includes(c.edition));
    assert.equal(c.compound, c.edition === 'task');
    if (c.compound) {
      assert.equal(c.next > c.previous, c.rateAfter > c.rateBefore);
      assert.ok(api.knownOperatorChange(c));
      if (!api.isTaskRate(c.rateAfter)) safety.任务调幅目标超出范围++;
    }
    const used = usedByRoom.get(room.roomId) ?? {bidFen: 0, budgetFen: 0};
    const [human, auto] = sources.map(source => singleAmount(api, project, empty, room, c, source, used));
    const manual = human.fits, managed = auto.fits;
    const direct = c.edition === 'standard';
    const field = c.compound ? 'rate' : c.action + 'Fen';
    const delta = c.next - c.previous;
    if (direct) {
      const row = amounts[c.action === 'bid' ? '出价' : '预算'] ??= {上调分: 0, 下调分: 0, 人工符合上调分: 0, 托管符合上调分: 0};
      if (delta > 0) {
        used[field] += delta;
        usedByRoom.set(room.roomId, used);
        row.上调分 += delta;
        if (manual) row.人工符合上调分 += delta;
        if (managed) row.托管符合上调分 += delta;
      } else row.下调分 -= delta;
    }
    summary.调额++;
    if (c.next < c.previous) {
      summary.下调++;
      if (direct) {
        eligible.下调++;
        safety.未配置额度时智擎下调双端金额符合++;
        if (manual && managed) eligible.下调双端金额符合++;
      } else if (c.compound) summary.任务溢价下调++;
      else summary.未对应工作台对象的下调++;
      continue;
    }
    summary.上调++;
    const kind = c.compound ? '任务溢价上调' : c.action === 'bid' ? '直接提价' : '预算上调';
    summary[kind]++;
    const mapped = direct || c.compound;
    if (!mapped) summary.未对应工作台对象的上调++;
    const clean = seq.complete && !seq.corrected && !room.corrected;
    if (!clean) summary.上调中复盘不完整或已订正++;
    const label = direct ? '智擎项目' : c.compound ? '缺父项目及任务预算证据' : '未对应工作台对象';
    const row = groups[label + '·' + kind] ??= {笔数: 0, 人工金额符合: 0, 托管金额符合: 0, 完整未订正: 0};
    row.笔数++;
    if (manual) row.人工金额符合++;
    if (managed) row.托管金额符合++;
    if (clean) row.完整未订正++;
    assert.equal(api.center.managedCeiling(empty.local, field, c.previous), c.previous);
    assert.equal(api.edge.managedCeiling(empty.remote, field, c.previous), c.previous);
    if (clean && seq.changes.length === 1) {
      const {level} = api.gradeDecision(room, seq);
      const name = {negative: '走弱', positive: '改善', conflict: '窗口方向冲突', watch: '待观察',
        path: '仅记录过程', closing: '下播收尾', neutral: '无明显变化'}[level];
      assert.ok(name);
      cleanSingle[name] = (cleanSingle[name] ?? 0) + 1;
    }
    if (!direct) continue;
    safety.未配置额度时智擎上调双端拒绝++;
    eligible.上调++;
    if (human.withinRoom) eligible.计入同场历史上调后人工符合++;
    if (auto.withinRoom) eligible.计入同场历史上调后托管符合++;
    if (manual) eligible.人工符合++;
    if (managed) eligible.托管符合++;
    if (manual && !managed) eligible.仅人工符合++;
    if (clean && manual) eligible.复盘完整且未订正中人工符合++;
    if (clean && managed) eligible.复盘完整且未订正中托管符合++;
    if (clean && managed && matched(room)) eligible.托管金额符合且复盘完整并与成熟中心匹配++;
    if (managed && !room.growth) eligible.缺少放量授权无法核实自动执行++;
  }
  assert.equal(summary.调额 + summary.开启 + summary.暂停, summary.平台动作);
  assert.equal(summary.上调 + summary.下调, summary.调额);
  assert.equal(summary.上调, summary.预算上调 + summary.直接提价 + summary.任务溢价上调);
  assert.equal(summary.下调, eligible.下调 + summary.任务溢价下调 + summary.未对应工作台对象的下调);
  assert.equal(eligible.下调, eligible.下调双端金额符合);
  assert.equal(eligible.仅人工符合 + eligible.托管符合, eligible.人工符合);
  assert.equal(eligible.缺少放量授权无法核实自动执行, eligible.托管符合);
  return {归档: summary, 历史场次: batch.sessions, 上批对照: batch.previous, 逐笔证据: batch.evidence, 安全核验: safety,
    上调分类: groups, 智擎项目金额核验: eligible, 智擎调额增减: amounts, 完整未订正且独立单笔上调的窗口评价: cleanSingle};
}

function verifiedReadbacks(api, data, count) {
  const {initialState, finalIndependentRead: last, advertiser_id: accountId, verifiedActions} = data;
  assert.equal(data.timeZone, 'Asia/Shanghai');
  assert.equal(last.accountId, accountId);
  assert.deepEqual(initialState, last.final);
  assert.deepEqual(data.beforeReport, data.finalReport);
  assert.deepEqual(data.beforeReport, last.basic);
  assert.deepEqual(data.beforeReport, data.reportRecheck.financials);
  assert.ok(data.reportsAndReadbackMatch && [data.rooms, last.rooms].every(rooms =>
    rooms.length > 0 && rooms.every(room => room.allEnded && room.status === 'END')));
  assert.deepEqual([verifiedActions.length, data.successfulUpdates, data.successfulRestores], [count, count, count]);
  const receipts = new Set();
  for (const action of verifiedActions) {
    assert.ok(action.verified && action.requests.length === 2);
    assert.deepEqual(action.beforeRead, action.restoredRead);
    const [test, restore] = action.requests;
    const times = [test.at, test.readAt, restore.at, restore.readAt, last.checkedAt].map(beijingTime);
    assert.ok(times.every((time, i) => Number.isSafeInteger(time) && (!i || time >= times[i - 1])));
    const {edition, layer} = test.args;
    const parentPrice = edition === 'marketing' && layer === 'project';
    const independent = parentPrice ? last.price.project :
      last.final[{standard: 's', marketing: 'a', task: 't'}[edition]];
    assert.deepEqual(action.restoredRead, independent);
    for (const [request, state, stage] of [[test, action.testRead, 'test'], [restore, action.restoredRead, 'restore']]) {
      const {args, request_id: id} = request;
      assert.ok(id && !receipts.has(id) && request.stage === stage && request.code === 0 && args.accountId === accountId);
      receipts.add(id);
      assert.equal(args.edition, edition);
      assert.equal(args.layer, layer);
      assert.equal(args.projectId, action.projectId);
      assert.equal(state.project_id, action.projectId);
      assert.equal(args.id, parentPrice ? last.price.unit.promotion_id : action.objectId);
      if (parentPrice) assert.equal(last.price.unit.project_id, args.projectId);
      if (action.field === 'budget') {
        assert.equal(args.budgetMode, state.budget_mode);
        if (state.budget_mode === 'BUDGET_MODE_INFINITE') assert.equal(args.budgetFen, undefined);
        else assert.equal(args.budgetFen, api.amountFen(state.budget));
      } else if (action.field === 'cpa_bid') {
        assert.equal(args.bidFen, api.amountFen((state.setting ?? state).cpa_bid));
      } else if (action.field === 'cpa_bid_rate') {
        assert.ok(Math.abs(args.rate - state.setting.cpa_bid_rate) <= args.rate * Number.EPSILON);
      } else {
        assert.equal(action.field, 'opt_status');
        assert.equal(args.enabled, edition === 'task' ? !state.second_status.includes('DISABLE') : state.opt_status === 'ENABLE');
      }
    }
  }
  assert.equal(receipts.size, 2 * verifiedActions.length);
  return receipts.size;
}

function linkedPrices(api, data, bid, taskCount) {
  const {related} = data.finalIndependentRead.final;
  const [lower, raise] = bid.requests;
  const tasks = related.map(row => {
    assert.equal(row.first_status, 'UNADJUSTED');
    assert.equal(row.setting.setting_type, 'RATIO');
    assert.equal(row.project_id, raise.args.id);
    assert.ok(row.second_status.length && !row.second_status.includes('DISABLE_BY_QUOTA'));
    return {id: row.schedule_id, projectId: row.project_id, status: row.first_status, reasons: row.second_status,
      enabled: !row.second_status.includes('DISABLE'), settingType: row.setting.setting_type};
  });
  assert.equal(tasks.length, taskCount);
  for (const limits of [api.center, api.edge]) {
    assert.equal(limits.linkedBidAllowed({tasks}, raise.args, lower.args), false);
    assert.equal(limits.linkedBidAllowed({tasks}, lower.args, raise.args), true);
  }
  assert.equal(data.unitCount, data.finalIndependentRead.units);
  assert.equal(data.unitsWithStandalonePrice, data.finalIndependentRead.unitPriced);
  return {标准版单元: data.unitCount, 有独立出价单元: data.unitsWithStandalonePrice,
    智擎关联比例任务: tasks.length, 任务开关待核: count(tasks, task => !!api.center.taskStateIssue(task)),
    按最终关联状态试算提价: '拦截', 按最终关联状态试算降价: '关联检查通过'};
}

function inventoryTrial(api, file, expected) {
  const {date, verifiedActions: count, budgetFen, bidFen, testBudgetFen, testBidFen,
    promotionBudgetFen, testPromotionBudgetFen, taskCount} = expected;
  assert.equal(new Date(date).toISOString().slice(0, 10), date);
  assert.ok([count, budgetFen, bidFen, testBudgetFen, testBidFen, promotionBudgetFen, testPromotionBudgetFen, taskCount]
    .every(n => Number.isSafeInteger(n) && n > 0));
  assert.ok(testPromotionBudgetFen < promotionBudgetFen);
  const bidLimit = bidFen - testBidFen - 1;
  assert.ok(bidLimit > 0 && bidLimit < rules.managed.bidFen.maxIncreaseFen && testBudgetFen < budgetFen);
  const bytes = readFileSync(file);
  const data = JSON.parse(bytes);
  const {initialState, finalIndependentRead, advertiser_id: accountId, verifiedActions} = data;
  const verified = verifiedReadbacks(api, data, count);
  const ad = initialState.s;
  assert.equal(ad.advertiser_id, accountId);
  assert.equal(ad.opt_status, 'DISABLE');
  const activation = {budgetFen: api.amountFen(ad.budget), budgetMode: ad.budget_mode, bidFen: api.amountFen(ad.cpa_bid),
    bidField: 'cpa_bid', pricing: ad.pricing};
  assert.deepEqual([activation.budgetMode, activation.budgetFen, activation.bidFen], ['BUDGET_MODE_DAY', budgetFen, bidFen]);
  const command = {edition: 'standard', accountId, id: ad.project_id, projectId: ad.project_id, layer: 'project', enabled: true};
  const base = {controlAccountIds: [accountId], collectionAccountIds: [accountId],
    manualLimits: rules.manual, managedLimits: rules.managed};
  const at = beijingTime(finalIndependentRead.checkedAt);
  assert.ok(Number.isSafeInteger(at));
  const custom = {...rules.manual, budgetFen: {...rules.manual.budgetFen, maxValueFen: activation.budgetFen}};
  const regular = api.policy(base), raised = api.policy({...base, manualLimits: custom});
  const prior = api.policy({controlAccountIds: [accountId], collectionAccountIds: [accountId]}).local;
  const priceOnly = [{accountId, budget: false, bid: true}];
  function candidate(manual, managed) {
    const plan = fundCandidate({policy: prior, manual, managed});
    assert.equal(plan.previousPolicyVersion, prior.policyVersion);
    return api.policy(plan.policy);
  }
  const approved = [{accountId, budget: true, bid: true, approvedBudgetFen: activation.budgetFen}];
  const listed = candidate(approved, priceOnly);
  assert.deepEqual(listed.local.manualAccountLimits[accountId], custom);
  assert.throws(() => candidate([], approved));
  const unlisted = api.policy({...base, fundAccountMode: 'listed', manualLimits: custom});
  const restricted = api.policy({...base, manualLimits: custom,
    manualAccountLimits: {[accountId]: {budgetFen: rules.manual.budgetFen}},
    accountLimits: {[accountId]: {bidFen: {...rules.managed.bidFen, maxIncreaseFen: bidLimit}}}});
  function enable(policy, expected) {
    const results = sources.map(source => {
      const evidence = {source, before: {enabled: false, activation}};
      const {selected, approved} = api.select(policy, evidence, accountId);
      const local = api.center.managedAllowed(selected, command, evidence.before);
      assert.equal(api.checkCenter(policy, command, evidence.before, at, source), local);
      assert.equal(local, api.edge.managedAllowed(approved, command, evidence.before));
      assert.equal(local, api.checkCommand(policy, command, evidence));
      return local;
    });
    assert.deepEqual(results, expected);
    return {人工: results[0], 托管: results[1]};
  }
  function restore(policy, action, expected) {
    const [test, restored] = action.requests;
    const field = action.field === 'budget' ? 'budgetFen' : 'bidFen';
    const before = {[field]: api.amountFen(action.testRead[action.field])};
    assert.equal(before[field], test.args[field]);
    assert.equal(restored.args[field], api.amountFen(action.restoredRead[action.field]));
    const increase = restored.args[field] - before[field];
    assert.ok(increase > 0);
    const results = sources.map(source => {
      const {selected, approved} = api.select(policy, {source}, accountId);
      const local = api.center.managedAllowed(selected, restored.args, before);
      assert.equal(api.checkCenter(policy, restored.args, before, beijingTime(restored.at), source), local);
      assert.equal(local, api.edge.managedAllowed(approved, restored.args, before));
      assert.equal(api.checkCommand(policy, restored.args, {source, before}), false);
      const original = {[field]: restored.args[field]};
      assert.equal(api.checkCenter(policy, test.args, original, beijingTime(test.at), source), true);
      assert.equal(api.checkCommand(policy, test.args, {source, before: original}), true);
      const rule = selected.managedLimits[field];
      if (rule) {
        const usage = api.center.increaseUsage();
        usage.add(null, accountId, restored.args, before, true);
        const remaining = usage.remaining(selected.managedLimits, null, accountId);
        assert.equal(remaining[field], Math.min(rule.maxRoomIncreaseFen, Math.max(0, rule.maxAccountIncreaseFen - increase)));
      } else assert.equal(local, false);
      assert.equal(api.center.managedAllowed(selected, restored.args, before, {[field]: increase - 1}), false);
      assert.equal(api.edge.managedAllowed(approved, restored.args, before, {[field]: increase - 1}), false);
      return local;
    });
    assert.deepEqual(results, expected);
    return {人工: results[0], 托管: results[1]};
  }
  const standard = verifiedActions.filter(a => a.projectId === ad.project_id && a.requests[0].args.edition === 'standard');
  const budget = standard.find(a => a.field === 'budget'), bid = standard.find(a => a.field === 'cpa_bid');
  const promotion = verifiedActions.find(a => a.field === 'budget' && a.requests[0].args.edition === 'marketing');
  assert.deepEqual([promotion.changed, promotion.restored], [testPromotionBudgetFen / 100, promotionBudgetFen / 100]);
  assert.deepEqual([budget.changed, budget.restored, bid.changed, bid.restored],
    [testBudgetFen, budgetFen, testBidFen, bidFen].map(n => n / 100));
  const ratio = verifiedActions.find(a => a.field === 'cpa_bid_rate');
  const before = {bidFen: api.amountFen(ratio.testRead.setting.cpa_bid), budgetMode: ratio.testRead.budget_mode,
    parentBidFen: activation.bidFen, parentBudgetFen: activation.budgetFen, parentBudgetMode: activation.budgetMode,
    rate: ratio.requests[0].args.rate};
  const next = api.amountFen(ratio.restoredRead.setting.cpa_bid);
  assert.equal(before.budgetMode, 'BUDGET_MODE_INFINITE');
  assert.equal(api.center.equivalentBid(before.parentBidFen, before.rate, true), before.bidFen);
  assert.equal(api.center.equivalentBid(before.parentBidFen, ratio.requests[1].args.rate, false), next);
  assert.equal(api.center.taskBidAllowed(before, next), false);
  assert.equal(api.edge.taskBidAllowed(before, next), false);
  assert.equal(data.date, date);
  const regularBudget = rules.manual.budgetFen.maxValueFen / 100;
  assert.equal(regularBudget, rules.managed.budgetFen.maxValueFen / 100);
  const restoredBudget = budgetFen / 100;
  const bidRestore = `从${testBidFen / 100}恢复至${bidFen / 100}元`;
  return {归档哈希: hash(bytes), 归档日期: data.date, 原始核验及还原对数: verifiedActions.length, 请求与逐次回读一致: verified,
    口径: '该归档单列，企业乙当时已停播，智擎项目已停用。以下金额对照仅用于离线试算，调高的人工上限未发布。回放缺少场次信息，网关校验拒绝还原上调。最终关联状态单独核验，不能推定原操作时状态。',
    日预算元: restoredBudget, 出价元: bidFen / 100,
    最终独立回读: linkedPrices(api, data, bid, taskCount),
    启用金额门槛: {[`双方预算上限均为${regularBudget}元`]: enable(regular, [false, false]),
      [`仅人工预算上限为${restoredBudget}元`]: enable(raised, [true, false]),
      [`人工按户再收紧至${regularBudget}元`]: enable(restricted, [false, false]),
      按户模式下仅人工在该户配置两项额度: enable(listed, [true, false]),
      按户模式下双方均未列入该户: enable(unlisted, [false, false])},
    还原动作金额门槛: {[`人工预算上限${restoredBudget}元时从${testBudgetFen / 100}恢复至${restoredBudget}元`]: restore(raised, budget, [true, false]),
      [bidRestore]: restore(regular, bid, [true, true]),
      [`仅人工名单允许调价时${bidRestore}`]: restore(candidate(priceOnly, []), bid, [true, false]),
      [`仅托管名单允许调价时${bidRestore}`]: restore(candidate([], priceOnly), bid, [false, true]),
      [`标准版单元预算从${testPromotionBudgetFen / 100}恢复至${promotionBudgetFen / 100}元`]: restore(regular, promotion, [false, false]),
      [`按户模式下未列入该户${bidRestore}`]: restore(unlisted, bid, [false, false]),
      按户模式下托管只允许提价时恢复预算: restore(listed, budget, [true, false]),
      [`托管按户收紧至单次${bidLimit}分后${bidRestore}`]: restore(restricted, bid, [true, false]),
      无独立预算任务提高溢价的预算核验: '拦截'}};
}

async function main() {
  const {positionals, values: {previous}} = parseArgs({allowPositionals: true, options: {previous: {type: 'string'}}});
  const [dir, apiFile, reviewFile, baselineFile, app = resolve(import.meta.dirname, '..'),
    gateway = resolve(app, '..', 'oceanengine-core-3.88.6')] = positionals;
  if (!dir || !apiFile || !reviewFile || !baselineFile || positionals.length > 6 || previous === '') throw new Error(usage);
  const {batchAt, inventory, companies: expected, totals: expectedTotals,
    outOfRangeRates, evidence: expectedEvidence, amounts: expectedAmounts} = JSON.parse(readFileSync(baselineFile, 'utf8'));
  const batch = new Date(batchAt.replace(' ', 'T') + ':00Z');
  assert.equal(batch.toISOString().slice(0, 16).replace('T', ' '), batchAt);
  const {cap, digest} = historicalCap(reviewFile), companies = {};
  const tenants = new Map([['orgbravo', '企业乙'], ['orgalpha', '企业甲']]);
  assert.deepEqual(new Set(Object.keys(expected)), new Set(tenants.keys()));
  let sample;
  for (const [tenant, title] of tenants) {
    const db = new DatabaseSync(':memory:');
    let report;
    try {
      const api = await engine(app, gateway, tenant, cap, db);
      report = replay(loadBatch(dir, title, tenant, api, previous), api);
      if (tenant === 'orgbravo') sample = inventoryTrial(api, apiFile, inventory);
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    } finally { db.close(); }
    const {归档: r, 智擎项目金额核验: e} = report;
    const {场次, 平台动作, 逐笔交叉核对且原授权缺失, 上调, 下调, 预算上调, 直接提价, 任务溢价上调, 未对应工作台对象的上调} = r;
    assert.deepEqual({场次, 平台动作, 逐笔交叉核对且原授权缺失, 上调, 下调, 预算上调, 直接提价, 任务溢价上调,
      未对应工作台对象的上调, 智擎上调: e.上调, 人工符合: e.人工符合, 托管符合: e.托管符合}, expected[tenant]);
    companies[title] = report;
  }
  const sum = rows => rows.reduce((total, row) => {
    for (const [key, value] of Object.entries(row)) if (Number.isInteger(value)) total[key] = (total[key] ?? 0) + value;
    return total;
  }, {});
  const reports = Object.values(companies);
  const totals = sum(reports.map(r => r.归档));
  const direct = sum(reports.map(r => r.智擎项目金额核验));
  const safety = sum(reports.map(r => r.安全核验));
  const evidence = sum(reports.map(r => r.逐笔证据));
  const amounts = Object.fromEntries(['预算', '出价'].map(field => [field,
    sum(reports.map(r => r.智擎调额增减[field]).filter(Boolean))]));
  const combined = {};
  for (const label of new Set(reports.flatMap(r => Object.keys(r.上调分类)))) {
    combined[label] = sum(reports.map(r => r.上调分类[label]).filter(Boolean));
  }
  assert.equal(sum(Object.values(combined)).笔数, totals.上调);
  assert.equal(totals.上调, direct.上调 + totals.未对应工作台对象的上调 + totals.任务溢价上调);
  const {场次, 平台动作, 开启, 暂停, 上调, 下调} = totals;
  assert.deepEqual({场次, 平台动作, 开启, 暂停, 上调, 下调}, expectedTotals);
  assert.deepEqual([safety.无完整投放标识无法生成操作计划, safety.缺启用金额证据双端拒绝, safety.暂停双端金额符合,
    safety.未配置额度时智擎上调双端拒绝, safety.未配置额度时智擎下调双端金额符合, safety.任务调幅目标超出范围],
    [totals.平台动作, totals.开启, totals.暂停, direct.上调, direct.下调, outOfRangeRates]);
  assert.deepEqual(evidence, expectedEvidence);
  assert.deepEqual({预算上调分: amounts.预算.上调分, 预算下调分: amounts.预算.下调分,
    出价上调分: amounts.出价.上调分, 出价下调分: amounts.出价.下调分,
    出价人工符合上调分: amounts.出价.人工符合上调分, 出价托管符合上调分: amounts.出价.托管符合上调分}, expectedAmounts);
  const result = {口径: [
    `${batchAt} 批次。按同场、同对象序号、同一时刻检查重复。短组仅核对变更内容和次数。任务溢价与等效出价合计一笔。`,
    '按北京时间开播日统计。归档金额含订正记录，缺失不补零。另列逐场成熟未订正、与中心金额和次数相符且中心成熟的子集。企业乙实单与企业甲归因付费分别统计。',
    ...(previous ? ['上批仅用于识别缺失、订正与倍增。截止后标记单列，上批数据不并入样本，不据此推定真实结算金额。'] : []),
    '平台日志未指明人工或托管。按同一历史变更分别试算，中心使用空白内存 SQLite 账本。金额为分，比例为基点。调额增减仅汇总设置值差额，不能作为实际消耗。',
    '单笔假设余额充足。另按同场同字段逐笔扣减先前智擎上调，假设历史上调均由该来源执行，下调不返还。未推算跨场账户余额或在途额度。',
    '审查报告第 02 节的项目总上限用于对照。无固定限额时，两端均拒绝上调。以下限额是离线试算参数，未应用于实际项目。',
    '仅智擎项目可核对直接金额条件。任务缺父项目和任务预算，另两种项目日志无法对应工作台对象，均仅列金额比较。未补造广告户、对象或授权。',
    '日志缺启用所需预算与出价，启用金额检查未通过。暂停仅验证金额条件。日志缺原始户号和对象标识，无法直接生成操作计划。缺当场授权时自动放量检查拒绝上调，不能推断原始操作是否合规或当时能否执行。',
    '窗口评价来自现有复盘引擎，仅统计独立单笔且复盘完整未订正的上调。样本不能用于认定放量效果、授权或误拦率。',
  ], 审查对照: {报告哈希: digest, 项目预算和出价上限分: cap}, 试算限额: rules,
    总计: totals, 安全核验: safety, 逐笔证据: evidence, 智擎项目金额核验: direct,
    智擎调额增减: amounts, 上调分类: combined, 企业: companies, 企业乙存量项目对照: sample};
  console.log(JSON.stringify(result, null, 2));
}

try {
  await main();
} catch (error) {
  const line = error.stack?.match(/verify-fund-replay\.mjs:(\d+):\d+/u)?.[1];
  console.error(error.message === usage || error.code?.startsWith('ERR_PARSE_ARGS_') ? usage :
    `资金回放未通过。请检查输入和脚本第 ${line ?? '?'} 行，错误类型为 ${error.code ?? error.name}。`);
  process.exitCode = 1;
}
